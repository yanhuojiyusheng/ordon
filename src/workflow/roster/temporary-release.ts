import { assertSafeName, type OrdonPaths } from "../../project/paths.js";
import { locate } from "../../team/authz.js";
import {
	childDepartments,
	departmentAncestors,
	departmentBy,
	departmentDepth,
	departmentHasActiveManager,
	departmentOf,
	isTemporaryDepartmentShieldedByActiveDescendant,
	membersOf,
} from "../../team/department.js";
import { alignPools, poolBy, stripPoolPrefix } from "../../team/pool.js";
import {
	dissolveDepartment,
	dissolvePoolRecord,
	fireMembers,
	readDepartmentBoardResult,
	removeDepartmentBoard,
} from "../../team/team.js";
import { formatMemberRef, type Department, type Member, type Team } from "../../team/types.js";
import type { GraphWorkflowRecord } from "../graph-model.js";
import { readWorkflowLedgerStrict } from "../graph-store.js";
import { clearDepartmentHandover } from "../handover.js";
import { reclaimMemberSandboxCache } from "../readonly.js";
import type { StoppedAssigned, StoppedTargetIdentity } from "../runtime-roster.js";
import type { RuntimeHost } from "../runtime-types.js";
import {
	type ArchiveFile,
	writeDepartmentArchive,
} from "../suspend.js";
import { readTaskLedger, type UnifiedTaskRecord } from "../task-store.js";
import { isPoolInsideTemporaryDepartment, queuedPoolTasksInDepartments } from "../tasks/pool-scheduler.js";
import {
	inspectWorktreeValidity,
	isDepartmentWorktree,
	isScratchWorktree,
	isSnapshotWorktree,
	type WorktreeRecord,
} from "../worktree.js";

export type TemporaryReleaseResult = { released: boolean; deferred?: boolean; note?: string };

export type TemporaryArchiveHooks = Omit<TemporaryReleaseHooks, "releasingTempTargets">;

export interface TemporaryReleaseHooks {
	readonly releasingTempTargets: Map<string, Promise<TemporaryReleaseResult>>;
	commitRosterChange(apply: (disk: Team) => void, afterSave?: (disk: Team) => void): Error | undefined;
	collectArchive(
		member: Member,
		reason: "fire" | "dissolve",
		firedAt: number,
		note?: string,
	): ArchiveFile;
	flushArchives(files: ArchiveFile[]): Array<{ file: ArchiveFile; path: string }>;
	stopMemberWork<T>(
		names: string[],
		finish: (
			stopped: ReadonlySet<string>,
			assigned: readonly StoppedAssigned[],
			targets: readonly StoppedTargetIdentity[],
			markCommitted: () => void,
		) => T,
	): Promise<T>;
	clearStoppedLedger(stopped: ReadonlySet<string>, assigned: readonly StoppedAssigned[]): UnifiedTaskRecord[];
	flushStoppedTaskHistory(removed: readonly UnifiedTaskRecord[], reason?: string): void;
}

/**
 * Remove `names` from `disk` and stamp them directly in `disk.archived` (no 30-min recall entry).
 * Must run inside `commitRosterChange`'s synchronous state lock.
 */
function archiveFiredMembersOnDisk(
	disk: Team,
	paths: OrdonPaths,
	names: string[],
	now: number,
): Member[] {
	const fired = fireMembers(disk, paths, names);
	const archivedMap = Object.assign(Object.create(null) as Record<string, number>, disk.archived);
	for (const member of fired) archivedMap[member.name] = now;
	disk.archived = archivedMap;
	return fired;
}

/**
 * Shared post-commit teardown after archive-firing members (temporary auto-release, temporary department
 * auto-dissolve, and temporary pool archive-fire): clears barriers/snapshots/pool/tracker/scratch worktrees,
 * emits the roster event, updates Boss external revision when needed, and broadcasts updated contexts.
 */
function finalizeArchivedMemberTeardown(
	host: RuntimeHost,
	fired: readonly Member[],
	options: {
		actor: string;
		actorLabel: string;
		note: string;
		markBossExternal: boolean;
	},
): void {
	for (const member of fired) {
		host.handoverWaitBarrier(member.name, member.department);
		host.memberSnapshots.delete(member.name);
		host.wfChangesTracker?.reset(member.name);
		host.pool.forget(member.name);
		host.tracker.drop(member.name);
	}
	const firedNames = new Set(fired.map((m) => m.name));
	host.worktrees.cleanupScratchWorktrees((entry) => Boolean(entry.owner && firedNames.has(entry.owner)));
	for (const member of fired) {
		reclaimMemberSandboxCache(host.cwd, member.name, host.paths.teamName);
	}
	host.emitViz({
		kind: "roster_event",
		action: "fired",
		names: [...firedNames],
		actor: options.actor,
		actorLabel: options.actorLabel,
		details: fired.map((m) => ({ name: m.name, codename: m.codename, role: m.role, department: m.department })),
		note: options.note,
	});
	if (options.markBossExternal) host.markBossExternalStateChange();
	host.broadcastMemberContexts(false);
	// The wait-stall sweep runs in stopMemberWorkForHost once waiters are notified, so a mode="all" barrier settles before being inspected.
	host.onChange();
}

/**
 * Fire members with temporary-release archive semantics (temporary pool auto-dissolution and `pool dissolve releaseMembers`):
 * runs the same generation-checked two-phase stop + in-lock roster commit + archive flush + teardown as temporary auto-release,
 * recording members in `disk.archived` instead of a 30-min `recall` entry so they cannot be recalled back.
 */
export async function fireArchivedMembersForHost(
	host: RuntimeHost,
	hooks: TemporaryArchiveHooks,
	names: string[],
	options: { actor?: string; note?: string; beforeCommit?: (disk: Team) => void } = {},
): Promise<{ ok: true; targets: readonly StoppedTargetIdentity[]; message: string } | { ok: false; message: string }> {
	const actor = options.actor ?? "boss";
	host.reload();
	if (names.length === 0) return { ok: false, message: "fire needs at least one name" };
	const unique = [...new Set(names.map((raw) => locate(host.team, raw)?.name ?? raw))];
	for (const name of unique) {
		assertSafeName(name, "member name");
		if (!host.team.members[name]) return { ok: false, message: `unknown member: ${name}` };
	}
	const now = Date.now();
	const generations = unique.map((name) => ({ name, generation: host.team.members[name]?.generation ?? 1 }));
	const archives = unique.map((name) => {
		const member = host.team.members[name];
		if (!member) throw new Error(`unknown member: ${name}`);
		return hooks.collectArchive(
			member,
			"fire",
			now,
			`Temporary pool released ${formatMemberRef(member.codename, member.name)}; archived.`,
		);
	});
	return hooks.stopMemberWork(unique, (stopped, assigned, targets, markCommitted) => {
		let fired: Member[] = [];
		let removedStopped: UnifiedTaskRecord[] = [];
		const cleanup = hooks.commitRosterChange((disk) => {
			for (const target of generations) {
				const live = disk.members[target.name];
				if (!live || (live.generation ?? 1) !== target.generation) {
					throw new Error(`Roster changed: ${target.name} is now a different generation; temporary release was not executed`);
				}
			}
			options.beforeCommit?.(disk);
			fired = archiveFiredMembersOnDisk(disk, host.paths, unique, now);
		}, () => {
			removedStopped = hooks.clearStoppedLedger(stopped, assigned);
		});
		markCommitted();
		hooks.flushStoppedTaskHistory(removedStopped, "member released with temporary pool; task stopped");
		const postCommitWarnings: string[] = [];
		let archived: Array<{ file: ArchiveFile; path: string }> = [];
		try {
			archived = hooks.flushArchives(archives);
		} catch (error) {
			// Post-commit archive write failure is a wrap-up warning: the roster is already final, so teardown and waiter notification must still run.
			postCommitWarnings.push(`failed to write member archive: ${(error as Error).message}`);
		}
		const actorLabel = actor === "system" ? "⚙ ordon" : actor === "boss" ? "boss" : host.codenameOf(actor);
		finalizeArchivedMemberTeardown(host, fired, {
			actor,
			actorLabel,
			note: options.note ?? (actor === "system" ? "temporary pool auto-dissolved" : "temporary pool release"),
			markBossExternal: actor !== "boss" && actor !== "system",
		});
		const list = fired.map((member) => formatMemberRef(member.codename, member.name)).join(", ");
		return {
			ok: true as const,
			targets,
			message: [
				`Released ${list} (stopped running work${stopped.size ? `, cancelled ${stopped.size} task(s)` : ""})`,
				...(archived.length > 0 ? [`Archived: ${archived.map((entry) => entry.path).join(", ")}`] : []),
				...(cleanup ? [`⚠ Ledger cleanup incomplete (roster already applied; late/stale tasks may still sit in the ledger): ${cleanup.message}`] : []),
				...postCommitWarnings.map((w) => `⚠ ${w}`),
			].join("\n"),
		};
	}).catch((error: Error) => ({ ok: false as const, message: error.message }));
}

/** Collect a department and all its descendant departments in post-order (deepest children first, `rootDeptName` last). */
function collectTemporarySubtreePostOrder(team: Team, rootDeptName: string): Department[] {
	const out: Department[] = [];
	const visited = new Set<string>();
	const visit = (name: string): void => {
		if (visited.has(name)) return;
		visited.add(name);
		const dept = departmentBy(team, name);
		if (!dept) return;
		for (const child of childDepartments(team, name)) {
			visit(child.name);
		}
		out.push(dept);
	};
	visit(rootDeptName);
	return out;
}

function setMemberAutoReleasePending(
	host: RuntimeHost,
	hooks: Pick<TemporaryReleaseHooks, "commitRosterChange">,
	name: string,
	pending: boolean,
): void {
	const current = host.team.members[name];
	if (!current || Boolean(current.autoReleasePending) === pending) return;
	try {
		hooks.commitRosterChange((disk) => {
			const live = disk.members[name];
			if (!live || !live.temporary) return;
			if (pending) live.autoReleasePending = true;
			else delete live.autoReleasePending;
		});
	} catch {
		// Best-effort marker update; must not break the surrounding settlement.
	}
}

function setDepartmentAutoReleasePending(
	host: RuntimeHost,
	hooks: Pick<TemporaryReleaseHooks, "commitRosterChange">,
	deptName: string,
	pending: boolean,
): void {
	const current = departmentBy(host.team, deptName);
	if (!current) return;
	// A vacant temporary department is held by its departure-marked staff (or an empty roster), never by a
	// department-level hold: persisting it while the seat is vacant would let the next sweep dissolve the
	// department under the replacement manager.
	if (pending) {
		if (!departmentHasActiveManager(host.team, current)) return;
		// The hold is bound to the manager who settled via their member marker: a later `appointManager` (dept lead)
		// demotes that manager and leaves a replacement without the marker, so the old hold is no longer honored.
		const currentManager = host.team.members[current.manager];
		if (current.autoReleasePending === true && currentManager?.autoReleasePending === true) return;
	} else if (current.autoReleasePending !== true) return;
	try {
		hooks.commitRosterChange((disk) => {
			const live = departmentBy(disk, deptName);
			if (!live || !live.temporary) return;
			if (pending) {
				if (!departmentHasActiveManager(disk, live)) return;
				live.autoReleasePending = true;
				const liveManager = disk.members[live.manager];
				if (liveManager?.temporary) liveManager.autoReleasePending = true;
				for (const memberName of live.members) {
					if (memberName === live.manager) continue;
					const staff = disk.members[memberName];
					// Drop stale manager-departure markers from staff so only the settled manager owns this hold.
					if (staff?.temporary && staff.autoReleasePending) staff.autoReleasePending = false;
				}
			} else delete live.autoReleasePending;
		});
	} catch {
		// Best-effort marker update; must not break the surrounding settlement.
	}
}

/**
 * A temporary department is due for the release gate when held after its manager settled, or when its manager
 * seat is vacant and every remaining member was marked by that departure (or nobody is left).
 * A recalled managerless department has no departure markers, so a later sweep keeps it alive for the new manager.
 */
function temporaryDepartmentNeedsRelease(team: Team, dept: Department): boolean {
	if (dept.temporary !== true) return false;
	// A managerless temporary parent whose active manager lives in a descendant temporary department is shielded:
	// releasing it would also dissolve that descendant subtree and fire its in-charge manager.
	if (isTemporaryDepartmentShieldedByActiveDescendant(team, dept)) return false;
	if (departmentHasActiveManager(team, dept)) {
		// The hold belongs to the manager who settled: after a replacement appointment the new manager carries no
		// hold marker, so a stale department flag must not dissolve the department and fire the replacement.
		return dept.autoReleasePending === true && team.members[dept.manager]?.autoReleasePending === true;
	}
	if (dept.autoReleasePending === true) return true;
	const members = membersOf(team, dept.name);
	return members.length === 0 || members.every((member) => member.temporary === true && member.autoReleasePending === true);
}

/**
 * Clear any deferred auto-release marker when new work is dispatched to a temporary member or to a temporary department's manager.
 * Dispatching to subordinate staff must keep the department marker: the manager already finished, so that staff task is the work the hold is waiting on.
 */
export function clearAutoReleasePendingForHost(
	host: RuntimeHost,
	hooks: Pick<TemporaryReleaseHooks, "commitRosterChange">,
	target: string,
): void {
	if (!target || target === "boss" || host.stopped || host.closing) return;
	host.reload();
	const member = host.team.members[target];
	if (!member) return;
	const dept = departmentBy(host.team, departmentOf(member));
	// A member marker inside a temporary department is the manager-departure signal for that department,
	// not a standalone hold: new staff work must keep it until the department is released.
	const memberNeedsClear = member.autoReleasePending === true && !dept?.temporary;
	const deptNeedsClear = Boolean(
		dept?.temporary &&
			dept.manager === target &&
			(dept.autoReleasePending === true || member.autoReleasePending === true),
	);
	if (!memberNeedsClear && !deptNeedsClear) return;
	try {
		hooks.commitRosterChange((disk) => {
			const liveMember = disk.members[target];
			if (!liveMember) return;
			const liveDept = departmentBy(disk, departmentOf(liveMember));
			if (liveMember.autoReleasePending && !liveDept?.temporary) delete liveMember.autoReleasePending;
			if (liveDept?.temporary && liveDept.manager === target) {
				if (liveDept.autoReleasePending) delete liveDept.autoReleasePending;
				if (liveMember.autoReleasePending) delete liveMember.autoReleasePending;
			}
		});
	} catch {
		// Best-effort marker clear; never block task creation.
	}
}

/** Pool names whose member roster intersects `memberNames` (queued pool tasks target `pool:<name>`). */
function poolsForMemberSet(team: Team, memberNames: ReadonlySet<string>): Set<string> {
	const poolNames = new Set<string>();
	for (const pool of team.pools ?? []) {
		if (pool.members.some((name) => memberNames.has(name))) poolNames.add(pool.name);
	}
	return poolNames;
}

/**
 * Whether a task row belongs to any target member directly, or is an unclaimed waiting task in a pool those members
 * belong to. Tasks already claimed by another member of a shared pool must NOT match (their `target` is that peer,
 * with `waitingPool` cleared).
 */
function recordTargetsMemberSet(
	rec: { target: string; pool?: string; waitingPool?: boolean },
	memberNames: ReadonlySet<string>,
	poolNames: ReadonlySet<string>,
): boolean {
	if (memberNames.has(rec.target)) return true;
	if (rec.target.startsWith("pool:")) return poolNames.has(rec.target.slice(5).trim());
	if (rec.waitingPool === true && rec.pool && poolNames.has(rec.pool)) return true;
	return false;
}

function openTasksForTargets(
	host: RuntimeHost,
	memberNames: ReadonlySet<string>,
	memberGenerations: ReadonlyMap<string, number>,
	ignoreTaskId?: string,
): Array<{ taskId: string; target: string }> {
	const poolNames = poolsForMemberSet(host.team, memberNames);
	const found = new Map<string, { taskId: string; target: string }>();
	for (const [taskId, rec] of host.assignedTasks) {
		if (
			ignoreTaskId &&
			(taskId === ignoreTaskId ||
				(rec.workflowId === ignoreTaskId && rec.reportedDone === true && !host.pending.has(taskId)))
		) {
			continue;
		}
		if (!recordTargetsMemberSet(rec, memberNames, poolNames)) continue;
		if (memberNames.has(rec.target)) {
			const expectedGen = memberGenerations.get(rec.target) ?? 1;
			if (rec.generation !== undefined && rec.generation !== expectedGen) continue;
		}
		found.set(taskId, { taskId, target: rec.target });
	}
	for (const [taskId, job] of host.pending) {
		if (ignoreTaskId && taskId === ignoreTaskId) continue;
		if (!recordTargetsMemberSet(job, memberNames, poolNames) || found.has(taskId)) continue;
		if (memberNames.has(job.target)) {
			const expectedGen = memberGenerations.get(job.target) ?? 1;
			if (job.generation !== undefined && job.generation !== expectedGen) continue;
		}
		found.set(taskId, { taskId, target: job.target });
	}
	return [...found.values()];
}

function workflowExecutesMember(wf: GraphWorkflowRecord, memberName: string): boolean {
	if (wf.contributors.includes(memberName)) return true;
	for (const node of Object.values(wf.nodes)) {
		if (node.assignedMember === memberName) return true;
		if (node.kind === "agent" && node.target === memberName) return true;
	}
	return false;
}

function workflowReferencesAnyMember(
	wf: GraphWorkflowRecord,
	memberNames: ReadonlySet<string>,
	poolNames?: ReadonlySet<string>,
): boolean {
	if (memberNames.has(wf.owner)) return true;
	for (const c of wf.contributors) {
		if (memberNames.has(c)) return true;
	}
	for (const node of Object.values(wf.nodes)) {
		if (node.assignedMember && memberNames.has(node.assignedMember)) return true;
		if (node.kind === "agent" && node.target) {
			if (memberNames.has(node.target)) return true;
			if (poolNames && poolNames.size > 0) {
				const cleanPool = stripPoolPrefix(node.target).name;
				if (cleanPool && poolNames.has(cleanPool)) return true;
			}
		}
	}
	return false;
}

function openWorkflowsForTargets(
	host: RuntimeHost,
	memberNames: ReadonlySet<string>,
	ignoreWfId?: string,
): { ok: true; workflows: GraphWorkflowRecord[] } | { ok: false; reason: string } {
	const poolNames = poolsForMemberSet(host.team, memberNames);
	let workflows: ReturnType<typeof readWorkflowLedgerStrict>["workflows"];
	try {
		workflows = readWorkflowLedgerStrict(host.paths).workflows;
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
	const found: GraphWorkflowRecord[] = [];
	for (const wf of Object.values(workflows)) {
		if (ignoreWfId && wf.id === ignoreWfId) continue;
		if (wf.status !== "running" && wf.status !== "awaiting_settlement" && wf.status !== "blocked") continue;
		if (workflowReferencesAnyMember(wf, memberNames, poolNames)) found.push(wf);
	}
	return { ok: true, workflows: found };
}

/**
 * Whether a live workflow still needs a specific temporary member to stay seated.
 *
 * Unlike whole-department dissolution (`workflowReferencesAnyMember`), a peer's already-claimed node inside the same
 * pool does NOT block releasing an idle temporary member. Releasing a pooled member is only held by a pool-targeted
 * node when that node is still unassigned/waiting/blocked AND this member is the last live member left in the pool.
 */
function workflowBlocksSingleMemberRelease(
	team: Team,
	wf: GraphWorkflowRecord,
	memberName: string,
): boolean {
	if (wf.owner === memberName) return true;
	if (wf.drainingTasks?.some((d) => d.member === memberName)) return true;
	const memberPoolName = team.members[memberName]?.pool;
	const memberPool = memberPoolName ? poolBy(team, memberPoolName) : undefined;
	const hasOtherLivePoolMember = Boolean(
		memberPool && memberPool.members.some((m) => m !== memberName && Boolean(team.members[m])),
	);
	for (const node of Object.values(wf.nodes)) {
		if (node.assignedMember === memberName) return true;
		if (node.kind === "agent" && node.target) {
			if (node.target === memberName) return true;
			if (memberPool && !hasOtherLivePoolMember) {
				const cleanPool = stripPoolPrefix(node.target).name;
				if (cleanPool === memberPool.name) {
					if (
						node.state === "waiting" ||
						node.state === "blocked" ||
						(node.state === "running" && !node.assignedMember)
					) {
						return true;
					}
				}
			}
		}
	}
	return false;
}

function openWorkflowsForSingleMember(
	host: RuntimeHost,
	memberName: string,
	ignoreWfId?: string,
): { ok: true; workflows: GraphWorkflowRecord[] } | { ok: false; reason: string } {
	let workflows: ReturnType<typeof readWorkflowLedgerStrict>["workflows"];
	try {
		workflows = readWorkflowLedgerStrict(host.paths).workflows;
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
	const found: GraphWorkflowRecord[] = [];
	for (const wf of Object.values(workflows)) {
		if (ignoreWfId && wf.id === ignoreWfId) continue;
		if (wf.status !== "running" && wf.status !== "awaiting_settlement" && wf.status !== "blocked") continue;
		if (workflowBlocksSingleMemberRelease(host.team, wf, memberName)) found.push(wf);
	}
	return { ok: true, workflows: found };
}

/**
 * Automatically release a standalone temporary member (`member.temporary === true` and not inside a temporary department)
 * once all of their assigned tasks are settled and no unmerged worktrees or active `bg_task`s remain.
 * Temporary members inside a standalone temporary pool release individually when idle; if releasing them leaves the
 * temporary pool empty, the pool record auto-dissolves atomically in the same roster transaction.
 * Preserves deliverables, archives, task history, metrics, and session logs without adding 30-min recall clutter.
 */
export async function autoReleaseTemporaryMemberForHost(
	host: RuntimeHost,
	hooks: TemporaryReleaseHooks,
	name: string,
	options: { actor?: string; triggeredByTaskId?: string } = {},
): Promise<TemporaryReleaseResult> {
	if (host.stopped || host.closing) return { released: false };
	const lockKey = `m:${name}`;
	const inflight = hooks.releasingTempTargets.get(lockKey);
	if (inflight) return await inflight;
	let settled = false;
	const run = (async (): Promise<TemporaryReleaseResult> => {
	try {
		host.reload();
		host.reloadAssignedTasks();
		const member = host.team.members[name];
		if (!member || member.name === "boss" || !member.temporary) return { released: false };
		const dept = departmentBy(host.team, departmentOf(member));
		if (dept?.temporary) {
			// Staff inside a temporary department follow the department lifecycle, not individual release.
			return { released: false };
		}
		const memberPoolName = member.pool;
		if (memberPoolName && !host.isPaused) {
			// Give any eligible queued pool task a chance to claim this idle member before releasing them.
			host.drainPoolQueue(memberPoolName);
			host.reloadAssignedTasks();
		}
		const gen = member.generation ?? 1;
		const memberSet = new Set([name]);
		const openTasks = openTasksForTargets(host, memberSet, new Map([[name, gen]]), options.triggeredByTaskId);
		if (openTasks.length > 0) return { released: false };
		const openWorkflowsRes = openWorkflowsForSingleMember(host, name, options.triggeredByTaskId);
		if (!openWorkflowsRes.ok) {
			setMemberAutoReleasePending(host, hooks, name, true);
			return {
				released: false,
				deferred: true,
				note: `[temp hold] Temporary member ${formatMemberRef(member.codename, name)} auto-release deferred because workflows.json is unreadable (${openWorkflowsRes.reason}).`,
			};
		}
		if (openWorkflowsRes.workflows.length > 0) {
			// Persist a durable hold so that once the open workflow settles, cancels, or re-targets away from this
			// temporary member in a rework/update_wf round, `sweepDeferredTemporaryReleases` releases them deterministically.
			setMemberAutoReleasePending(host, hooks, name, true);
			return { released: false, deferred: true };
		}

		if (host.isPaused) {
			// Pause freezes releases: persist the durable hold and let resume's `retryDeferredTemporaryReleases` release it.
			setMemberAutoReleasePending(host, hooks, name, true);
			return {
				released: false,
				deferred: true,
				note: `[temp hold] Temporary member ${formatMemberRef(member.codename, name)} auto-release deferred while the team is paused.`,
			};
		}

		if (host.hasRunningBgTasks(name)) {
			setMemberAutoReleasePending(host, hooks, name, true);
			return {
				released: false,
				deferred: true,
				note: `[temp hold] Temporary member ${formatMemberRef(member.codename, name)} still has active bg_task(s); auto-release deferred until they finish.`,
			};
		}

		const memberWorktrees = host
			.worktreeList()
			.filter(
				(wt) =>
					!isScratchWorktree(wt) &&
					!isSnapshotWorktree(wt) &&
					!isDepartmentWorktree(wt) &&
					((wt.owner === name && (wt.ownerGeneration === undefined || wt.ownerGeneration === gen)) ||
						(options.triggeredByTaskId !== undefined && wt.taskId === options.triggeredByTaskId)),
			);
		const unmerged: WorktreeRecord[] = [];
		const emptyWorktrees: WorktreeRecord[] = [];
		for (const wt of memberWorktrees) {
			if (inspectWorktreeValidity(wt).valid) unmerged.push(wt);
			else emptyWorktrees.push(wt);
		}
		if (unmerged.length > 0) {
			setMemberAutoReleasePending(host, hooks, name, true);
			const list = unmerged.map((wt) => `${wt.taskId} (${wt.branch || wt.path})`).join(", ");
			return {
				released: false,
				deferred: true,
				note: `[temp hold] Temporary member ${formatMemberRef(member.codename, name)} still has unmerged worktree(s): ${list}; merge or drop them first and the member will be released automatically.`,
			};
		}
		// Persist the hold before the first await so a stop landing mid-settlement still leaves a durable marker for restart.
		setMemberAutoReleasePending(host, hooks, name, true);
		for (const wt of emptyWorktrees) {
			if (host.stopped || host.closing || host.isPaused) return { released: false };
			const dropped = await host.settleWorktree(wt.taskId, "drop", { skipTempSweep: true });
			if (!dropped.ok) {
				setMemberAutoReleasePending(host, hooks, name, true);
				return {
					released: false,
					deferred: true,
					note: `[temp hold] Temporary member ${formatMemberRef(member.codename, name)} auto-release deferred: could not clean empty worktree ${wt.taskId} (${dropped.message}).`,
				};
			}
		}

		if (host.stopped || host.closing || host.isPaused) return { released: false };
		const now = Date.now();
		const archive = hooks.collectArchive(
			member,
			"fire",
			now,
			`Temporary member ${member.codename} completed assigned work and was released automatically.`,
		);
		const triggerActor = options.actor ?? "boss";
		const out = await hooks.stopMemberWork([name], (stopped, assigned, _targets, markCommitted) => {
			let fired: Member[] = [];
			let removedStopped: UnifiedTaskRecord[] = [];
			let dissolvedPoolName: string | undefined;
			hooks.commitRosterChange((disk) => {
				if (host.stopped || host.closing || host.isPaused) {
					throw new Error(
						host.isPaused ? "team paused; temporary auto-release skipped" : "runtime stopped; temporary auto-release skipped",
					);
				}
				const live = disk.members[name];
				if (!live || (live.generation ?? 1) !== gen || !live.temporary) {
					throw new Error(`temporary member ${name} changed concurrently; auto-release skipped`);
				}
				if (departmentBy(disk, departmentOf(live))?.temporary) {
					throw new Error(`temporary member ${name} moved into a temporary department; auto-release skipped`);
				}
				const livePoolName = live.pool;
				const livePools = poolsForMemberSet(disk, memberSet);
				const liveLedger = readTaskLedger(host.paths);
				for (const rec of liveLedger.values()) {
					if (!recordTargetsMemberSet(rec, memberSet, livePools)) continue;
					if (memberSet.has(rec.target) && rec.generation !== undefined && rec.generation !== gen) continue;
					throw new Error(`temporary member ${name} received a new task (${rec.taskId}); auto-release skipped`);
				}
				for (const liveWf of Object.values(readWorkflowLedgerStrict(host.paths).workflows)) {
					if (liveWf.status !== "running" && liveWf.status !== "awaiting_settlement" && liveWf.status !== "blocked") {
						continue;
					}
					if (workflowBlocksSingleMemberRelease(disk, liveWf, name)) {
						throw new Error(`temporary member ${name} is still part of workflow (${liveWf.id}); auto-release skipped`);
					}
				}
				fired = archiveFiredMembersOnDisk(disk, host.paths, [name], now);
				if (livePoolName) {
					const livePool = poolBy(disk, livePoolName);
					if (
						livePool &&
						livePool.temporary === true &&
						!isPoolInsideTemporaryDepartment(disk, livePool) &&
						!livePool.members.some((m) => Boolean(disk.members[m]))
					) {
						dissolvePoolRecord(disk, livePool.name);
						alignPools(disk);
						dissolvedPoolName = livePool.name;
					}
				}
			}, () => {
				removedStopped = hooks.clearStoppedLedger(stopped, assigned);
			});
			markCommitted();
			hooks.flushStoppedTaskHistory(removedStopped, "temporary member auto-released");
			const postCommitWarnings: string[] = [];
			try {
				hooks.flushArchives([archive]);
			} catch (error) {
				const message = `failed to write member archive: ${(error as Error).message}`;
				postCommitWarnings.push(message);
				host.onWarning(`Temporary release of ${member.name}: ${message}`);
			}
			finalizeArchivedMemberTeardown(host, fired, {
				actor: "system",
				actorLabel: "⚙ ordon",
				note: dissolvedPoolName ? `temporary pool "${dissolvedPoolName}" auto-dissolved` : "temporary auto-release",
				markBossExternal: triggerActor !== "boss",
			});
			const headline = dissolvedPoolName
				? `[temp released] Auto-released temporary member ${formatMemberRef(member.codename, member.name)} and auto-dissolved empty temporary pool "${dissolvedPoolName}" (deliverables and history preserved).`
				: `[temp released] Auto-released temporary member ${formatMemberRef(member.codename, member.name)} (deliverables and history preserved).`;
			return {
				released: true,
				note: [headline, ...postCommitWarnings.map((w) => `⚠ ${w}`)].join("\n"),
			};
		}).catch(() => {
			if (memberPoolName && !host.isPaused) {
				// If a concurrent pool task arrived while this member was stopping and aborted auto-release, drain now.
				host.drainPoolQueue(memberPoolName);
			}
			return { released: false as const };
		});
		return out;
	} finally {
		settled = true;
		hooks.releasingTempTargets.delete(lockKey);
	}
	})();
	if (!settled) hooks.releasingTempTargets.set(lockKey, run);
	return await run;
}

/**
 * Automatically dissolve a temporary department (and any nested temporary sub-departments) once its manager's tasks are settled
 * and no open subordinate tasks, active `bg_task`s, or unmerged worktrees remain.
 * Preserves deliverables, archives, task history, metrics, and session logs without adding 30-min recall clutter.
 */
export async function autoDissolveTemporaryDepartmentForHost(
	host: RuntimeHost,
	hooks: TemporaryReleaseHooks,
	deptName: string,
	options: { actor?: string; triggeredByTaskId?: string } = {},
): Promise<TemporaryReleaseResult> {
	if (host.stopped || host.closing) return { released: false };
	const lockKey = `d:${deptName}`;
	const inflight = hooks.releasingTempTargets.get(lockKey);
	if (inflight) return await inflight;
	let settled = false;
	const run = (async (): Promise<TemporaryReleaseResult> => {
	try {
		host.reload();
		host.reloadAssignedTasks();
		const rootDept = departmentBy(host.team, deptName);
		if (!rootDept || !rootDept.temporary) return { released: false };
		if (isTemporaryDepartmentShieldedByActiveDescendant(host.team, rootDept)) return { released: false };

		const subtreeDepts = collectTemporarySubtreePostOrder(host.team, deptName);
		if (subtreeDepts.some((d) => !d.temporary)) return { released: false };
		const subtreeDeptNames = new Set(subtreeDepts.map((d) => d.name));
		const subtreeMembers: Member[] = [];
		for (const d of subtreeDepts) {
			for (const m of membersOf(host.team, d.name)) {
				subtreeMembers.push(m);
			}
		}
		const memberNames = subtreeMembers.map((m) => m.name);
		const memberNameSet = new Set(memberNames);
		const memberGenerations = new Map(subtreeMembers.map((m) => [m.name, m.generation ?? 1]));

		const openTasks = openTasksForTargets(host, memberNameSet, memberGenerations, options.triggeredByTaskId);
		if (openTasks.length > 0) {
			const managerStillBusy = Boolean(rootDept.manager && openTasks.some((t) => t.target === rootDept.manager));
			if (managerStillBusy) {
				// The temporary manager still holds another open mission; do not dissolve or mark deferred yet.
				return { released: false };
			}
			setDepartmentAutoReleasePending(host, hooks, deptName, true);
			const taskList = openTasks.slice(0, 5).map((t) => `${t.taskId}(${host.codenameOf(t.target)})`).join(", ");
			return {
				released: false,
				deferred: true,
				note: `[temp hold] Temporary department "${deptName}" still has ${openTasks.length} open subordinate task(s) (${taskList}${openTasks.length > 5 ? "…" : ""}); auto-dissolve deferred until settled.`,
			};
		}

		const openWorkflowsRes = openWorkflowsForTargets(host, memberNameSet, options.triggeredByTaskId);
		if (!openWorkflowsRes.ok) {
			setDepartmentAutoReleasePending(host, hooks, deptName, true);
			return {
				released: false,
				deferred: true,
				note: `[temp hold] Temporary department "${deptName}" auto-dissolve deferred because workflows.json is unreadable (${openWorkflowsRes.reason}).`,
			};
		}
		const openWorkflows = openWorkflowsRes.workflows;
		if (openWorkflows.length > 0) {
			const managerStillBusy = Boolean(
				rootDept.manager && openWorkflows.some((wf) => workflowExecutesMember(wf, rootDept.manager)),
			);
			if (managerStillBusy) {
				return { released: false };
			}
			setDepartmentAutoReleasePending(host, hooks, deptName, true);
			const wfList = openWorkflows.slice(0, 5).map((wf) => `${wf.id}(${wf.status})`).join(", ");
			return {
				released: false,
				deferred: true,
				note: `[temp hold] Temporary department "${deptName}" still has ${openWorkflows.length} open workflow(s) (${wfList}${openWorkflows.length > 5 ? "…" : ""}); auto-dissolve deferred until settled.`,
			};
		}

		if (host.isPaused) {
			// Pause freezes releases: persist the durable hold and let resume's `retryDeferredTemporaryReleases` dissolve it.
			setDepartmentAutoReleasePending(host, hooks, deptName, true);
			return {
				released: false,
				deferred: true,
				note: `[temp hold] Temporary department "${deptName}" auto-dissolve deferred while the team is paused.`,
			};
		}

		// Queued unclaimed pool tickets of this subtree's pools (even an empty pool) must settle first: dissolving the
		// department also dissolves its pools, which would orphan those queued rows.
		let queuedPools: ReturnType<typeof queuedPoolTasksInDepartments>;
		try {
			queuedPools = queuedPoolTasksInDepartments(readTaskLedger(host.paths), host.team, [...subtreeDeptNames]);
		} catch {
			// An unreadable ledger is fail-closed: keep the department alive instead of risk orphaning queued pool rows.
			return { released: false };
		}
		if (queuedPools.length > 0) {
			setDepartmentAutoReleasePending(host, hooks, deptName, true);
			const total = queuedPools.reduce((sum, item) => sum + item.count, 0);
			const detail = queuedPools.map((item) => `${item.pool}: ${item.count}`).join(", ");
			return {
				released: false,
				deferred: true,
				note: `[temp hold] Temporary department "${deptName}" still has ${total} queued unclaimed pool task(s) (${detail}); auto-dissolve deferred until they settle.`,
			};
		}

		const runningBgOwners = memberNames.filter((n) => host.hasRunningBgTasks(n));
		if (runningBgOwners.length > 0) {
			setDepartmentAutoReleasePending(host, hooks, deptName, true);
			const owners = runningBgOwners.map((n) => `${host.codenameOf(n)}(${n})`).join(", ");
			return {
				released: false,
				deferred: true,
				note: `[temp hold] Temporary department "${deptName}" still has active bg_task(s) (${owners}); auto-dissolve deferred until they finish.`,
			};
		}

		const allWorktrees = host.worktreeList();
		const deptWorktrees: WorktreeRecord[] = [];
		for (const d of subtreeDepts) {
			const wt = host.departmentWorktreeOf(d.name);
			if (wt) deptWorktrees.push(wt);
		}
		const deptWtIds = new Set(deptWorktrees.map((wt) => wt.taskId));
		const deptWtPaths = new Set(deptWorktrees.map((wt) => wt.path));
		const childWorktrees = allWorktrees.filter(
			(wt) =>
				!isScratchWorktree(wt) &&
				!isSnapshotWorktree(wt) &&
				!isDepartmentWorktree(wt) &&
				((wt.owner !== undefined &&
					memberNameSet.has(wt.owner) &&
					(wt.ownerGeneration === undefined || wt.ownerGeneration === (memberGenerations.get(wt.owner) ?? 1))) ||
					(wt.parentTaskId !== undefined && deptWtIds.has(wt.parentTaskId)) ||
					(wt.parentPath !== undefined && deptWtPaths.has(wt.parentPath))),
		);

		const unmerged: WorktreeRecord[] = [];
		const emptyChildWts: WorktreeRecord[] = [];
		const emptyDeptWts: WorktreeRecord[] = [];
		for (const wt of childWorktrees) {
			if (inspectWorktreeValidity(wt).valid) unmerged.push(wt);
			else emptyChildWts.push(wt);
		}
		for (const wt of deptWorktrees) {
			if (inspectWorktreeValidity(wt).valid) unmerged.push(wt);
			else emptyDeptWts.push(wt);
		}
		if (unmerged.length > 0) {
			setDepartmentAutoReleasePending(host, hooks, deptName, true);
			const list = unmerged.map((wt) => `${wt.taskId} (${wt.branch || wt.path})`).join(", ");
			return {
				released: false,
				deferred: true,
				note: `[temp hold] Temporary department "${deptName}" still has unmerged worktree(s): ${list}; merge or drop them first and the temporary department will dissolve automatically.`,
			};
		}
		// Persist the hold before the first await so a stop landing mid-settlement still leaves a durable marker for restart.
		setDepartmentAutoReleasePending(host, hooks, deptName, true);
		// Drop empty child worktrees before empty department worktrees (children first, deepest dept first).
		for (const wt of [...emptyChildWts, ...emptyDeptWts]) {
			if (host.stopped || host.closing || host.isPaused) return { released: false };
			const dropped = await host.settleWorktree(wt.taskId, "drop", { skipTempSweep: true });
			if (!dropped.ok) {
				setDepartmentAutoReleasePending(host, hooks, deptName, true);
				return {
					released: false,
					deferred: true,
					note: `[temp hold] Temporary department "${deptName}" auto-dissolve deferred: could not clean empty worktree ${wt.taskId} (${dropped.message}).`,
				};
			}
		}

		if (host.stopped || host.closing || host.isPaused) return { released: false };
		const now = Date.now();
		const triggerActor = options.actor ?? "boss";
		const finalizeBoardsAndHandover = (
			flushedByDept: ReadonlyMap<string, Array<{ file: ArchiveFile; path: string }>>,
		): void => {
			for (const d of subtreeDepts) {
				const boardRead = readDepartmentBoardResult(host.paths, d.name);
				const boardContent = boardRead.warning ? "" : boardRead.text;
				const deptArchives = flushedByDept.get(d.name) ?? [];
				if (deptArchives.length > 0 || boardContent.trim()) {
					try {
						writeDepartmentArchive(
							host.paths,
							d.name,
							deptArchives,
							`Temporary department "${d.name}" completed its mission and dissolved automatically.`,
							{ board: boardRead.warning ?? boardContent },
						);
					} catch {
						// Best-effort department archive; individual deliverables and task-history remain intact.
					}
				}
				if (!boardRead.warning) removeDepartmentBoard(host.paths, d.name);
				try {
					clearDepartmentHandover(host.paths, d.name);
				} catch {
					// Best-effort handover cleanup.
				}
			}
		};

		if (memberNames.length === 0) {
			try {
				hooks.commitRosterChange((disk) => {
					if (host.stopped || host.closing || host.isPaused) {
						throw new Error(
							host.isPaused
								? "team paused; temporary department auto-dissolve skipped"
								: "runtime stopped; temporary department auto-dissolve skipped",
						);
					}
					const liveRoot = departmentBy(disk, deptName);
					if (!liveRoot || !liveRoot.temporary) {
						throw new Error(`temporary department "${deptName}" no longer exists`);
					}
					if (isTemporaryDepartmentShieldedByActiveDescendant(disk, liveRoot)) {
						throw new Error(`temporary department "${deptName}" is shielded by an active descendant manager; auto-dissolve skipped`);
					}
					for (const d of subtreeDepts) {
						if (membersOf(disk, d.name).length > 0) {
							throw new Error(`temporary department "${d.name}" received members concurrently`);
						}
					}
					if (queuedPoolTasksInDepartments(readTaskLedger(host.paths), disk, [...subtreeDeptNames]).length > 0) {
						throw new Error(`temporary department "${deptName}" still has queued pool task(s); auto-dissolve skipped`);
					}
					for (const d of subtreeDepts) {
						if (departmentBy(disk, d.name)) dissolveDepartment(disk, d.name, now);
					}
				});
			} catch {
				return { released: false };
			}
			finalizeBoardsAndHandover(new Map());
			if (triggerActor !== "boss") host.markBossExternalStateChange();
			host.broadcastMemberContexts(false);
			host.onChange();
			return {
				released: true,
				note: `[temp released] Temporary department "${deptName}" auto-dissolved (deliverables, archives, and history preserved).`,
			};
		}

		const archives = subtreeMembers.map((m) =>
			hooks.collectArchive(
				m,
				"dissolve",
				now,
				`Temporary department "${deptName}" completed its mission and dissolved automatically.`,
			),
		);

		const out = await hooks.stopMemberWork(memberNames, (stopped, assigned, _targets, markCommitted) => {
			let fired: Member[] = [];
			let removedStopped: UnifiedTaskRecord[] = [];
			hooks.commitRosterChange((disk) => {
				if (host.stopped || host.closing || host.isPaused) {
					throw new Error(
						host.isPaused
							? "team paused; temporary department auto-dissolve skipped"
							: "runtime stopped; temporary department auto-dissolve skipped",
					);
				}
				const liveRoot = departmentBy(disk, deptName);
				if (!liveRoot || !liveRoot.temporary) {
					throw new Error(`temporary department "${deptName}" changed concurrently; auto-dissolve skipped`);
				}
				if (isTemporaryDepartmentShieldedByActiveDescendant(disk, liveRoot)) {
					throw new Error(`temporary department "${deptName}" is shielded by an active descendant manager; auto-dissolve skipped`);
				}
				const liveSubtree = collectTemporarySubtreePostOrder(disk, deptName);
				const liveSubtreeNames = new Set(liveSubtree.map((d) => d.name));
				if (
					liveSubtree.some((d) => !d.temporary || !subtreeDeptNames.has(d.name)) ||
					liveSubtreeNames.size !== subtreeDeptNames.size
				) {
					throw new Error(`temporary department "${deptName}" subtree changed concurrently; auto-dissolve skipped`);
				}
				const liveMembers = liveSubtree.flatMap((d) => membersOf(disk, d.name));
				if (liveMembers.length !== memberNames.length || liveMembers.some((m) => !memberNameSet.has(m.name))) {
					throw new Error(`temporary department "${deptName}" roster changed concurrently; auto-dissolve skipped`);
				}
				for (const [mName, expectedGen] of memberGenerations) {
					const live = disk.members[mName];
					if (!live || (live.generation ?? 1) !== expectedGen || !live.temporary) {
						throw new Error(`temporary member ${mName} changed concurrently; auto-dissolve skipped`);
					}
				}
				const livePools = poolsForMemberSet(disk, memberNameSet);
				const liveLedger = readTaskLedger(host.paths);
				for (const rec of liveLedger.values()) {
					if (!recordTargetsMemberSet(rec, memberNameSet, livePools)) continue;
					if (memberNameSet.has(rec.target)) {
						const expectedGen = memberGenerations.get(rec.target) ?? 1;
						if (rec.generation !== undefined && rec.generation !== expectedGen) continue;
					}
					throw new Error(`temporary department "${deptName}" has new open task ${rec.taskId}; auto-dissolve skipped`);
				}
				if (queuedPoolTasksInDepartments(liveLedger, disk, [...liveSubtreeNames]).length > 0) {
					throw new Error(`temporary department "${deptName}" still has queued pool task(s); auto-dissolve skipped`);
				}
				for (const liveWf of Object.values(readWorkflowLedgerStrict(host.paths).workflows)) {
					if (liveWf.status !== "running" && liveWf.status !== "awaiting_settlement" && liveWf.status !== "blocked") {
						continue;
					}
					if (workflowReferencesAnyMember(liveWf, memberNameSet, livePools)) {
						throw new Error(`temporary department "${deptName}" still has open workflow ${liveWf.id}; auto-dissolve skipped`);
					}
				}
				fired = archiveFiredMembersOnDisk(disk, host.paths, memberNames, now);
				for (const d of subtreeDepts) {
					if (departmentBy(disk, d.name)) dissolveDepartment(disk, d.name, now);
				}
			}, () => {
				removedStopped = hooks.clearStoppedLedger(stopped, assigned);
			});
			markCommitted();
			hooks.flushStoppedTaskHistory(removedStopped, `temporary department "${deptName}" auto-dissolved`);
			const postCommitWarnings: string[] = [];
			let flushedArchives: Array<{ file: ArchiveFile; path: string }> = [];
			try {
				flushedArchives = hooks.flushArchives(archives);
			} catch (error) {
				const message = `failed to write member archive: ${(error as Error).message}`;
				postCommitWarnings.push(message);
				host.onWarning(`Temporary department dissolve of "${deptName}": ${message}`);
			}
			const flushedByDept = new Map<string, Array<{ file: ArchiveFile; path: string }>>();
			for (const item of flushedArchives) {
				const dName = item.file.department || deptName;
				const list = flushedByDept.get(dName);
				if (list) list.push(item);
				else flushedByDept.set(dName, [item]);
			}
			finalizeBoardsAndHandover(flushedByDept);
			finalizeArchivedMemberTeardown(host, fired, {
				actor: "system",
				actorLabel: "⚙ ordon",
				note: `temporary department "${deptName}" auto-dissolved`,
				markBossExternal: triggerActor !== "boss",
			});
			const who = fired.map((m) => formatMemberRef(m.codename, m.name)).join(", ");
			const subDepts = subtreeDepts.filter((d) => d.name !== deptName).map((d) => d.name);
			const subNote = subDepts.length > 0 ? ` (including sub-department(s): ${subDepts.join(", ")})` : "";
			return {
				released: true,
				note: [
					`[temp released] Temporary department "${deptName}"${subNote} auto-dissolved (${who}; deliverables, archives, and history preserved).`,
					...postCommitWarnings.map((w) => `⚠ ${w}`),
				].join("\n"),
			};
		}).catch(() => ({ released: false as const }));
		return out;
	} finally {
		settled = true;
		hooks.releasingTempTargets.delete(lockKey);
	}
	})();
	if (!settled) hooks.releasingTempTargets.set(lockKey, run);
	return await run;
}

/** Unified post-settlement hook (`finish_task(done)` & explorer auto-close) for temporary members and temporary departments. */
export async function releaseTemporaryAfterTaskForHost(
	host: RuntimeHost,
	hooks: TemporaryReleaseHooks,
	target: string,
	options: { actor?: string; triggeredByTaskId?: string } = {},
): Promise<{ released: boolean; deferred?: boolean; note?: string }> {
	if (!target || target === "boss" || host.stopped || host.closing) return { released: false };
	host.reload();
	const member = host.team.members[target];
	if (!member) return { released: false };
	const deptName = departmentOf(member);
	const dept = deptName ? departmentBy(host.team, deptName) : undefined;
	if (dept?.temporary) {
		const managerFinished = member.role === "manager" && dept.manager === member.name;
		if (managerFinished || temporaryDepartmentNeedsRelease(host.team, dept)) {
			const ancestorTempNames = departmentAncestors(host.team, dept.name)
				.filter((d) => d.temporary === true)
				.map((d) => d.name);
			const res = await autoDissolveTemporaryDepartmentForHost(host, hooks, dept.name, options);
			// After the child releases, re-evaluate the ancestor chain in the same trigger so a now-unshielded
			// managerless temporary parent releases immediately instead of waiting for a second sweep/restart.
			if (res.released && ancestorTempNames.length > 0) {
				const extraNotes = await sweepDeferredTemporaryReleasesForHost(host, hooks, {
					actor: options.actor,
					departments: ancestorTempNames,
				});
				if (extraNotes.length > 0) {
					return {
						...res,
						note: [res.note, ...extraNotes].filter(Boolean).join("\n"),
					};
				}
			}
			return res;
		}
		// Non-manager staff inside a temporary department stay warm until the temporary department's manager finishes,
		// or until a manager departure left the department due for release. Re-evaluate the lineage; the sweep itself
		// skips shielded ancestors and re-checks ancestors once a descendant releases in the same pass loop.
		const lineageTempNames = [dept, ...departmentAncestors(host.team, dept.name)]
			.filter((d) => d.temporary === true)
			.map((d) => d.name);
		if (lineageTempNames.length > 0) {
			const notes = await sweepDeferredTemporaryReleasesForHost(host, hooks, {
				actor: options.actor,
				departments: lineageTempNames,
			});
			if (notes.length > 0) {
				return { released: true, note: notes.join("\n") };
			}
		}
		return { released: false };
	}
	if (member.temporary) {
		return autoReleaseTemporaryMemberForHost(host, hooks, member.name, options);
	}
	return { released: false };
}

/**
 * Schedule a deferred release sweep for temporary departments that just lost their manager through a fire or a member
 * move. The sweep runs on the next macrotask instead of synchronously so the caller can still appoint or hire a
 * replacement manager in the vacancy window, while a live session resolves an orphan department/staff hold without
 * waiting for an unrelated sweep or a restart. Failures are swallowed (the startup sweep remains the fallback).
 */
export function scheduleTemporaryDepartmentReleaseSweep(
	host: RuntimeHost,
	actor: string,
	departments: readonly string[],
): void {
	const names = [...new Set(departments.filter(Boolean))];
	if (names.length === 0) return;
	const timer = setTimeout(() => {
		if (host.stopped || host.closing || host.isPaused) return;
		void host.sweepDeferredTemporaryReleases({ actor, departments: names }).catch(() => []);
	}, 0);
	timer.unref?.();
}

/** Expand a filtered sweep's department scope to its temporary ancestors so a released child can unshield/release them in the same sweep. */
function expandTemporaryDepartmentFilter(team: Team, requested: ReadonlySet<string>): Set<string> {
	const expanded = new Set(requested);
	for (const name of requested) {
		for (const ancestor of departmentAncestors(team, name)) {
			if (ancestor.temporary === true) expanded.add(ancestor.name);
		}
	}
	return expanded;
}

/** Re-check all held or manager-departure-marked temporary departments and deferred members after a worktree settles or a `bg_task` finishes. */
export async function sweepDeferredTemporaryReleasesForHost(
	host: RuntimeHost,
	hooks: TemporaryReleaseHooks,
	options: { actor?: string; members?: readonly string[]; departments?: readonly string[] } = {},
): Promise<string[]> {
	if (host.stopped || host.closing || host.isPaused) return [];
	host.reload();
	const notes: string[] = [];
	const requestedDeptFilter = options.departments ? new Set(options.departments) : undefined;
	const memberFilter = options.members ? new Set(options.members) : undefined;
	// Re-evaluate until stable: releasing a shielded child can unshield its temporary parent, which must release in
	// the same sweep/retry instead of waiting for a second event.
	const maxPasses = Math.max(1, host.team.departments.length + 2);
	for (let pass = 0; pass < maxPasses; pass += 1) {
		host.reload();
		const deptFilter = requestedDeptFilter ? expandTemporaryDepartmentFilter(host.team, requestedDeptFilter) : undefined;
		const pendingDepts = host.team.departments
			.filter((d) => temporaryDepartmentNeedsRelease(host.team, d) && (!deptFilter || deptFilter.has(d.name)))
			.sort((a, b) => departmentDepth(host.team, b.name) - departmentDepth(host.team, a.name));
		if (pendingDepts.length === 0) break;
		let releasedAny = false;
		for (const dept of pendingDepts) {
			const res = await autoDissolveTemporaryDepartmentForHost(host, hooks, dept.name, { actor: options.actor });
			if (res.released) {
				releasedAny = true;
				if (res.note) notes.push(res.note);
			}
		}
		if (!releasedAny) break;
	}
	host.reload();
	const pendingMembers = Object.values(host.team.members).filter((m) => {
		if (m.temporary !== true) return false;
		if (departmentBy(host.team, departmentOf(m))?.temporary) return false;
		if (memberFilter && !memberFilter.has(m.name)) return false;
		if (m.autoReleasePending === true) return true;
		if (m.pool) {
			const pool = poolBy(host.team, m.pool);
			if (
				pool?.temporary === true &&
				pool.autoReleasePending === true &&
				!isPoolInsideTemporaryDepartment(host.team, pool)
			) {
				return true;
			}
		}
		return false;
	});
	for (const member of pendingMembers) {
		const res = await autoReleaseTemporaryMemberForHost(host, hooks, member.name, { actor: options.actor });
		if (res.released && res.note) notes.push(res.note);
	}
	return notes;
}
