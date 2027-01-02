/**
 * Homogeneous `MemberPool` lifecycle operations, shared FIFO work-queue scheduling,
 * idle-claim draining, and temporary-pool auto-dissolution.
 */

import { withStateLock } from "../../project/lock.js";
import { assertSafeName, reportFile, type OrdonPaths } from "../../project/paths.js";
import { parseContextModeStrict, type ContextMode } from "../../rack/rack-protocol.js";
import { authorize, locate, verifyActorGeneration } from "../../team/authz.js";
import { departmentAncestors, departmentBy, departmentOf } from "../../team/department.js";
import {
	alignPools,
	poolBy,
	poolsInScope,
	resolvePoolInScope,
	validateMemberForPool,
	validateNewPoolName,
} from "../../team/pool.js";
import { dissolvePoolRecord, loadTeam, revivePool, saveTeamNow } from "../../team/team.js";
import { isPoolRole, type MemberPool, type Team } from "../../team/types.js";
import type { PoolToolParams } from "../../tools/pool-schema.js";
import { makeStoredBrief, resolveTaskGoal, toTaskContract, type TaskBrief, type WriteScopeEntry } from "../brief.js";
import { updateNodeAttemptExecutor, type GraphWorkflowRecord } from "../graph-model.js";
import { mutateWorkflowLedger, ownNode, ownWorkflow, readWorkflowLedgerDegraded, readWorkflowLedgerStrict } from "../graph-store.js";
import {
	extractModulesFromPaths,
	extractPathMentionsFromText,
	readMemberProfiles,
	scoreModuleFamiliarity,
} from "../member-profile.js";
import { makeTaskId } from "../report.js";
import { buildDependencyHistoryMap, notifyDependencyBlockedForHost, type DependencyBlockedNotice } from "./dependencies.js";
import type { AssignedTaskRecord, QueuedTask, RuntimeHost, TalkResult } from "../runtime-types.js";
import {
	evaluateTaskDependencies,
	normalizeTaskDependenciesStrict,
	type TaskDependency,
	type TaskDispatchSpec,
} from "../task-deps.js";
import { readTasks, type StoredTask } from "../task-journal.js";
import { bumpTaskStateRevision, readTaskLedger } from "../task-store.js";
import {
	buildPoolSnapshot,
	findTemporaryDepartmentAncestor,
	formatPoolDetailCard,
	poolContextPolicyLabel,
} from "../wf-snapshot.js";
import {
	isDepartmentWorktree,
	isScratchWorktree,
	isSnapshotWorktree,
	listIndexedWorktrees,
	type WorktreeRecord,
} from "../worktree.js";
import { resolveTaskLineageForHost, validateTaskDependencyLinks, type DependencyHistoryMap } from "./dispatch.js";
import type { MutateAssignedTasksFn } from "./shared.js";

export interface PoolActionResult {
	ok: boolean;
	name?: string;
	members?: string[];
	message: string;
}

export interface PoolSchedulerHooks {
	reloadAssignedTasks(): Map<string, AssignedTaskRecord>;
	mutateAssignedTasks: MutateAssignedTasksFn;
	newPendingTask(
		target: string,
		text: string,
		assigner?: string,
		sender?: string,
		isolate?: boolean,
		files?: string[],
		readOnly?: boolean,
		writeScope?: WriteScopeEntry[],
	): QueuedTask;
	queueTask(taskId: string, pending: QueuedTask, reportPath?: string): Promise<void>;
	fireMembers(
		names: string[],
		options?: { actor?: string; archive?: boolean; note?: string; beforeCommit?: (disk: Team) => void },
	): Promise<{ ok: boolean; message: string }>;
	syncMemberContext(member: string, force?: boolean): Promise<void>;
	onChange(): void;
}

function workflowParticipants(wf: GraphWorkflowRecord): Set<string> {
	const participants = new Set<string>();
	for (const name of wf.contributors) {
		if (name) participants.add(name);
	}
	for (const node of Object.values(wf.nodes)) {
		if (node.assignedMember) participants.add(node.assignedMember);
	}
	for (const round of wf.roundsHistory ?? []) {
		for (const ns of round.nodeSummary) {
			if (ns.assignedMember) participants.add(ns.assignedMember);
		}
	}
	for (const name of Object.values(wf.poolRoutes ?? {})) {
		if (name) participants.add(name);
	}
	return participants;
}

/** Record a pool routing entry on `wf.poolRoutes` so inner fail-loops and rework rounds return to the actual claimer. */
export function recordWorkflowPoolRoute(
	wf: GraphWorkflowRecord,
	poolName: string,
	nodeId: string | undefined,
	memberName: string,
): void {
	const cleanPool = poolName.trim();
	const cleanMember = memberName.trim();
	if (!cleanPool || !cleanMember) return;
	if (!wf.poolRoutes) wf.poolRoutes = Object.create(null) as Record<string, string>;
	wf.poolRoutes[cleanPool] = cleanMember;
	const cleanNode = nodeId?.trim();
	if (cleanNode) {
		wf.poolRoutes[`${cleanPool}:${cleanNode}`] = cleanMember;
	}
}

/**
 * Resolve the pinned original claimer for a pool dispatch on an existing workflow (inner fail-loop or rework round N+1).
 * Priority:
 * 1) Exact `wf.poolRoutes["<pool>:<nodeId>"]` (any round: covers inner fail-loops and same-nodeId reworks);
 * 2) Exact same-nodeId match in `wf.roundsHistory` (rework rounds when a legacy ledger lacked `poolRoutes`);
 * 3) Workflow-wide fallback (`wf.poolRoutes["<pool>"]`, then `wf.roundsHistory` / `wf.contributors`) — ONLY when
 *    `wf.round >= 2` and at most one node in the current round targets this pool (handles Round N+1 reshaping the
 *    node id, e.g. single-node shortcut `"step"`, without ever serializing parallel same-round pool shards onto one member).
 *
 * Returns `undefined` for brand-new workflows, parallel same-round shards, `independent: true` clean-room runs,
 * or when the previous owner has left the pool / been fired / is excluded (allowing graceful fallback without deadlock).
 */
export function resolvePinnedPoolMember(
	host: RuntimeHost,
	pool: MemberPool,
	options: {
		workflowId?: string;
		workflowNodeId?: string;
		independent?: boolean;
		excludeTargets?: readonly string[];
	} = {},
): string | undefined {
	if (options.independent === true || !options.workflowId) return undefined;
	const wfRead = readWorkflowLedgerDegraded(host.paths);
	const wf = wfRead.ok ? ownWorkflow(wfRead.ledger, options.workflowId) : undefined;
	if (!wf) return undefined;

	const isEligible = (name: string | undefined): name is string => {
		const clean = name?.trim();
		if (!clean) return false;
		if (!pool.members.includes(clean)) return false;
		if (options.excludeTargets?.includes(clean)) return false;
		const member = host.team.members[clean];
		if (!member || member.sessionFileUnavailable) return false;
		return true;
	};

	const routes = wf.poolRoutes;
	const nodeKey = options.workflowNodeId ? `${pool.name}:${options.workflowNodeId}` : undefined;
	// 1) Exact `(pool, nodeId)` route always applies (inner fail-loops + same-nodeId rework rounds).
	if (routes && nodeKey && Object.hasOwn(routes, nodeKey) && isEligible(routes[nodeKey])) {
		return routes[nodeKey]!.trim();
	}

	// 2) Same-nodeId match in previous rounds (handles legacy workflows without `poolRoutes`).
	if (wf.roundsHistory?.length && options.workflowNodeId) {
		for (let i = wf.roundsHistory.length - 1; i >= 0; i -= 1) {
			const sameNode = wf.roundsHistory[i]!.nodeSummary.find(
				(ns) => ns.id === options.workflowNodeId && isEligible(ns.assignedMember),
			);
			if (sameNode?.assignedMember) return sameNode.assignedMember.trim();
		}
	}

	// 3) Workflow-wide fallback is strictly for Round N+1 rework topology reshapes (e.g. `{ fix }` -> `{ step }`).
	// Never apply it during Round 1 or when multiple nodes in the current round share the same pool, or parallel
	// shards (`p1 -> s`, `p2 -> s`, `p3 -> s`) would serialize onto the first shard's claimer while peers sit idle.
	let nodesTargetingThisPool = 0;
	for (const node of Object.values(wf.nodes)) {
		if (node.kind !== "agent" || !node.target?.trim()) continue;
		const resolved = resolvePoolInScope(host.team, node.target, wf.ownerDepartment);
		if (resolved?.name === pool.name) nodesTargetingThisPool += 1;
	}
	const allowWorkflowWideFallback = wf.round >= 2 && nodesTargetingThisPool <= 1;
	if (!allowWorkflowWideFallback) return undefined;

	if (routes && Object.hasOwn(routes, pool.name) && isEligible(routes[pool.name])) {
		return routes[pool.name]!.trim();
	}

	if (wf.roundsHistory?.length) {
		for (let i = wf.roundsHistory.length - 1; i >= 0; i -= 1) {
			const summary = wf.roundsHistory[i]!.nodeSummary;
			for (let j = summary.length - 1; j >= 0; j -= 1) {
				if (isEligible(summary[j]!.assignedMember)) return summary[j]!.assignedMember!.trim();
			}
		}
	}
	for (let i = wf.contributors.length - 1; i >= 0; i -= 1) {
		if (isEligible(wf.contributors[i])) return wf.contributors[i]!.trim();
	}
	return undefined;
}

/**
 * Default context mode when a `worker` pool member claims a workflow step without an explicit `contextMode`:
 * - Brand-new `wfId` Round 1 first activation defaults to `"distilled"`, cutting off unrelated prior task history
 *   while preserving verified project knowledge.
 * - Same-`wfId` inner loop re-entry (`node.activations > 1`) and `create_wf({ wfId })` rework rounds (`wf.round > 1`)
 *   keep `"continue"` affinity for the claiming member (while a different member stepping into a workflow for the first
 *   time still distills away their unrelated prior history).
 * - Explicit `contextMode`, non-worker pools (`reviewer` / `explorer`), and non-workflow tasks keep their original mode.
 */
export function resolveDefaultWorkerPoolContextMode(
	host: RuntimeHost,
	pool: Pick<MemberPool, "role">,
	memberName: string,
	explicitContextMode: ContextMode | undefined,
	workflowId: string | undefined,
	workflowNodeId?: string,
): ContextMode | undefined {
	if (explicitContextMode !== undefined) return explicitContextMode;
	if (pool.role !== "worker" || !workflowId) return undefined;
	const wfRead = readWorkflowLedgerDegraded(host.paths);
	const wf = wfRead.ok ? ownWorkflow(wfRead.ledger, workflowId) : undefined;
	if (!wf) return "distilled";
	const participants = workflowParticipants(wf);
	if (participants.has(memberName)) return "continue";
	const isReworkOrLoop =
		wf.round > 1 ||
		(wf.roundsHistory?.length ?? 0) > 0 ||
		(workflowNodeId ? (wf.nodes[workflowNodeId]?.activations ?? 1) > 1 : false);
	if (isReworkOrLoop && participants.size === 0) return "continue";
	return "distilled";
}

/** Check whether a pool member is genuinely idle and eligible to claim the next queued pool task. */
export function isPoolMemberIdle(
	host: RuntimeHost,
	memberName: string,
	options: {
		excludeTargets?: readonly string[];
		busyTargets?: ReadonlySet<string>;
		journalTasks?: readonly StoredTask[];
	} = {},
): boolean {
	if (options.excludeTargets?.includes(memberName)) return false;
	if (host.stoppingMembers.has(memberName)) return false;
	const member = host.team.members[memberName];
	if (!member || member.sessionFileUnavailable) return false;
	if (options.busyTargets) {
		if (options.busyTargets.has(memberName)) return false;
	} else {
		for (const job of host.pending.values()) {
			if (job.target === memberName) return false;
		}
		for (const rec of host.assignedTasks.values()) {
			if (rec.target !== memberName) continue;
			if (rec.waitingDependency || rec.waitingPool) continue;
			if ((rec.state === "active" || rec.state === "queued") && rec.reportedDone !== true) return false;
		}
	}
	if (host.pausedTarget(memberName, options.journalTasks)) return false;
	const trackerState = host.tracker.get(memberName)?.state;
	if (trackerState === "running" || trackerState === "waiting" || trackerState === "stuck") return false;
	// Note: do NOT reject solely on `host.taskQueues.has(memberName)` once `pending`, `assignedTasks`, and `tracker`
	// are all clear — the just-settled task's post-settlement tail still holds `taskQueues` while emitting its
	// completion notification, and `queueTaskForHost` safely chains the newly claimed task behind that tail so pool
	// re-allocation is immediately reflected in the same notification's `[Capacity]` / `[ORG]` footer.
	return true;
}

function scopePathsOf(files?: readonly string[], writeScope?: readonly WriteScopeEntry[]): string[] {
	const out: string[] = [];
	if (files?.length) out.push(...files);
	if (writeScope?.length) {
		for (const entry of writeScope) {
			if (typeof entry === "string") out.push(entry);
			else if (entry.file) out.push(entry.file);
			else if (entry.dir) out.push(entry.dir);
			else if (entry.path) out.push(entry.path);
		}
	}
	return out;
}

/**
 * Pick the best idle member in `pool` deterministically:
 * 1) Highest familiarity score on task `files` / `writeScope` (or path mentions in `goal` when scope paths are omitted)
 *    from `member-profiles.json`, weighting exact 2-level submodule matches above parent-domain matches;
 * 2) Least recently active (`lastEventAt` ascending) so work spreads evenly;
 * 3) Alphabetical member name tie-break.
 */
export function pickBestIdlePoolMember(
	host: RuntimeHost,
	pool: MemberPool,
	options: {
		files?: readonly string[];
		writeScope?: readonly WriteScopeEntry[];
		goal?: string;
		excludeTargets?: readonly string[];
	} = {},
): string | undefined {
	if (pool.members.length === 0) return undefined;
	const excludeSet = options.excludeTargets?.length ? new Set(options.excludeTargets) : undefined;
	const busyTargets = new Set<string>();
	for (const job of host.pending.values()) {
		busyTargets.add(job.target);
	}
	for (const rec of host.assignedTasks.values()) {
		if (rec.waitingDependency || rec.waitingPool) continue;
		if ((rec.state === "active" || rec.state === "queued") && rec.reportedDone !== true) {
			busyTargets.add(rec.target);
		}
	}
	let journalTasks: readonly StoredTask[] | undefined;
	const getJournalTasks = (): readonly StoredTask[] => {
		if (journalTasks === undefined) {
			try {
				journalTasks = readTasks(host.paths);
			} catch (error) {
				host.options.onWarning?.(
					`Task ledger unreadable; treating it as no formal tasks: ${(error as Error).message}`,
				);
				journalTasks = [];
			}
		}
		return journalTasks;
	};

	const idleCandidates: Array<{ name: string; lastEventAt: number }> = [];
	for (const memberName of pool.members) {
		if (excludeSet?.has(memberName)) continue;
		if (busyTargets.has(memberName)) continue;
		if (host.stoppingMembers.has(memberName)) continue;
		const member = host.team.members[memberName];
		if (!member || member.sessionFileUnavailable) continue;
		if (host.pausedTarget(memberName, getJournalTasks())) continue;
		const status = host.tracker.get(memberName);
		const trackerState = status?.state;
		if (trackerState === "running" || trackerState === "waiting" || trackerState === "stuck") continue;
		idleCandidates.push({ name: memberName, lastEventAt: status?.lastEventAt ?? 0 });
	}
	if (idleCandidates.length === 0) return undefined;
	if (idleCandidates.length === 1) return idleCandidates[0]!.name;

	let modules = extractModulesFromPaths(scopePathsOf(options.files, options.writeScope));
	if (modules.length === 0 && options.goal) {
		modules = extractModulesFromPaths(extractPathMentionsFromText(options.goal));
	}
	let profiles: ReturnType<typeof readMemberProfiles> | undefined;
	if (modules.length > 0) {
		try {
			profiles = readMemberProfiles(host.paths.memberProfiles);
		} catch {
			profiles = undefined;
		}
	}

	const familiarityOf = (name: string): number => {
		if (!profiles || modules.length === 0) return 0;
		const gen = host.team.members[name]?.generation ?? 1;
		const p = profiles.profiles[`${name}#${gen}`];
		return scoreModuleFamiliarity(p?.modules, modules);
	};

	let best = idleCandidates[0]!;
	let bestFam = familiarityOf(best.name);
	for (let i = 1; i < idleCandidates.length; i += 1) {
		const cur = idleCandidates[i]!;
		const curFam = familiarityOf(cur.name);
		if (curFam !== bestFam) {
			if (curFam > bestFam) {
				best = cur;
				bestFam = curFam;
			}
			continue;
		}
		if (cur.lastEventAt !== best.lastEventAt) {
			if (cur.lastEventAt < best.lastEventAt) {
				best = cur;
				bestFam = curFam;
			}
			continue;
		}
		if (cur.name.localeCompare(best.name) < 0) {
			best = cur;
			bestFam = curFam;
		}
	}
	return best.name;
}

/** Resolve caller's owning scope department (`""` for boss, manager's department for a sitting manager). */
function callerScopeDepartment(team: Team, actor: string): { ok: true; department: string } | { ok: false; reason: string } {
	if (actor === "boss") return { ok: true, department: "" };
	const m = team.members[actor];
	const dept = m ? departmentOf(m) : "";
	if (!m || m.role !== "manager" || !dept || departmentBy(team, dept)?.manager !== actor) {
		return { ok: false, reason: "Refused: only boss or a sitting department manager can manage pools." };
	}
	return { ok: true, department: dept };
}

/** Minimal ledger row shape needed to count queued pool tickets (kept structural so pure callers need no full record). */
export type WaitingPoolTaskRow = Pick<AssignedTaskRecord, "waitingPool" | "pool">;

/** Count currently waiting (unclaimed) pool tasks for a pool name. */
export function countWaitingPoolTasks(tasks: ReadonlyMap<string, WaitingPoolTaskRow>, poolName: string): number {
	let count = 0;
	for (const rec of tasks.values()) {
		if (rec.waitingPool === true && rec.pool === poolName) count += 1;
	}
	return count;
}

/**
 * Refuse a roster mutation (department move / creation / manager appointment) that would remove every member of
 * a pool while it still has queued unclaimed tasks, matching `pool remove`'s last-member guard. `loadTeam` has
 * already aligned pools; the task ledger is read lazily only when a non-empty pool is actually emptied.
 */
export function assertPoolLastMemberGuard(
	team: Pick<Team, "pools">,
	removedMembers: ReadonlySet<string>,
	getTasks: () => ReadonlyMap<string, WaitingPoolTaskRow>,
): void {
	if (removedMembers.size === 0) return;
	const emptied = (team.pools ?? []).filter(
		(pool) => pool.members.length > 0 && pool.members.every((name) => removedMembers.has(name)),
	);
	if (emptied.length === 0) return;
	const tasks = getTasks();
	const blocked: Array<{ pool: string; queued: number }> = [];
	for (const pool of emptied) {
		const queued = countWaitingPoolTasks(tasks, pool.name);
		if (queued > 0) blocked.push({ pool: pool.name, queued });
	}
	if (blocked.length === 0) return;
	const detail = blocked
		.map((item) => `pool "${item.pool}" still has ${item.queued} queued unclaimed task(s)`)
		.join("; ");
	throw new Error(`Refused: ${detail}; cancel or transfer them before removing its last member.`);
}

export interface QueuedPoolTasksInDepartment {
	pool: string;
	count: number;
}

/**
 * Queued (unclaimed) pool tasks for every pool owned by one of `departments` (`""` = boss-direct tier).
 *
 * Dissolving a department also dissolves its pools; callers that delete a department/pool must refuse while any of
 * its pools still has queued unclaimed tickets, matching the `pool dissolve` refusal semantics.
 */
export function queuedPoolTasksInDepartments(
	tasks: ReadonlyMap<string, WaitingPoolTaskRow>,
	team: Pick<Team, "pools">,
	departments: readonly string[],
): QueuedPoolTasksInDepartment[] {
	const scopes = new Set(departments.map((name) => name.trim()));
	const blocked: QueuedPoolTasksInDepartment[] = [];
	for (const pool of team.pools ?? []) {
		if (!scopes.has((pool.department ?? "").trim())) continue;
		const count = countWaitingPoolTasks(tasks, pool.name);
		if (count > 0) blocked.push({ pool: pool.name, count });
	}
	return blocked;
}

/**
 * Execute a `pool` tool action (`create` | `add` | `remove` | `dissolve` | `list`) for Boss or a sitting Manager.
 */
export async function handlePoolActionForHost(
	host: RuntimeHost,
	hooks: PoolSchedulerHooks,
	actor: string,
	params: PoolToolParams,
	options: { actorGeneration?: number } = {},
): Promise<PoolActionResult> {
	const actorGeneration = options.actorGeneration;
	if ((params as Record<string, unknown>).hire !== undefined) {
		return {
			ok: false,
			message:
				'Refused: pool only manages seated members and no longer accepts "hire"; use hire({ pools: [{ name, role, temporary?, members: [...], existingMembers?: [...] }] }) to hire and bind a pool atomically.',
		};
	}
	const team0 = host.reload();
	hooks.reloadAssignedTasks();
	// Lock-free first line of defence against a same-name rehire; the authoritative check runs against the roster read inside each lock below.
	const entryGeneration = verifyActorGeneration(team0, actor, actorGeneration);
	if (!entryGeneration.ok) return { ok: false, message: entryGeneration.reason ?? "Refused: pool action unauthorized." };
	const scopeRes = callerScopeDepartment(team0, actor);
	if (!scopeRes.ok) return { ok: false, message: scopeRes.reason };
	const scopeDept = scopeRes.department;

	const auth = authorize(team0, { from: actor, action: "pool", department: scopeDept || undefined });
	if (!auth.ok) return { ok: false, message: auth.reason ?? "Refused: pool action unauthorized." };

	if (params.action === "list") {
		const filterName = params.name?.trim() || "";
		let scoped = poolsInScope(team0, scopeDept);
		if (filterName) {
			const matched = resolvePoolInScope(team0, filterName, scopeDept);
			if (!matched) {
				const anywhere = poolBy(team0, filterName);
				if (anywhere) {
					const where = anywhere.department ? `department "${anywhere.department}"` : "boss direct tier";
					return { ok: false, message: `Refused: pool "${anywhere.name}" belongs to ${where}, outside your tier.` };
				}
				return { ok: false, message: `Pool "${filterName}" not found in your tier.` };
			}
			scoped = [matched];
		}
		if (scoped.length === 0) {
			return {
				ok: true,
				message: scopeDept
					? `No pools in department "${scopeDept}".`
					: "No pools in the boss direct tier.",
			};
		}
		const liveWorkflowsRead = readWorkflowLedgerDegraded(host.paths);
		const liveWorkflows = Object.values(liveWorkflowsRead.ledger.workflows);
		const allWorktrees = scoped.some((p) => p.temporary === true) ? host.worktreeList() : [];
		const cards = scoped.map((p) => {
			const liveMembers = p.members.filter(
				(m) => Boolean(team0.members[m]) && !host.stoppingMembers.has(m) && !host.pausedTarget(m),
			);
			const idle = liveMembers.filter((m) => isPoolMemberIdle(host, m));
			const busy = liveMembers.length - idle.length;
			const queued = countWaitingPoolTasks(host.assignedTasks, p.name);
			const memberSet = new Set(p.members);
			const openMemberTasks = [...host.assignedTasks.values()].filter(
				(t) => t.waitingPool !== true && memberSet.has(t.target),
			).length;
			const unmergedWorktrees = p.temporary
				? allWorktrees.filter((wt) => isBlockingPoolMemberWorktree(wt, memberSet)).length
				: 0;
			const runningBgTasks = p.temporary
				? p.members.reduce((sum, m) => sum + host.runningBgTasksOf(m).length, 0)
				: 0;
			const tempDept = p.temporary
				? findTemporaryDepartmentAncestor(team0.departments, p.department)
				: undefined;
			const snap = buildPoolSnapshot({
				name: p.name,
				role: p.role,
				department: p.department,
				temporary: p.temporary === true,
				autoReleasePending: p.autoReleasePending === true,
				allMembers: p.members,
				liveMembers,
				active: busy,
				queued,
				liveWorkflows,
				openMemberTasks,
				unmergedWorktrees,
				runningBgTasks,
				...(tempDept ? { temporaryDepartment: tempDept } : {}),
				teamPaused: host.isPaused === true,
			});
			return formatPoolDetailCard(snap, (m) => `${host.codenameOf(m)}(${m})`);
		});
		return { ok: true, ...(scoped.length === 1 && filterName ? { name: scoped[0]!.name } : {}), message: cards.join("\n") };
	}

	const rawName = params.name?.trim() ?? "";
	if (!rawName) return { ok: false, message: `pool ${params.action} requires a non-empty pool name.` };

	if (params.action === "create") {
		const role = params.role;
		if (!isPoolRole(role)) {
			return { ok: false, message: 'pool create requires role: "worker", "reviewer", or "explorer".' };
		}
		const nameCheck = validateNewPoolName(team0, rawName);
		if (!nameCheck.ok) return { ok: false, message: nameCheck.reason };
		const poolName = nameCheck.name;

		const deptObj = scopeDept ? departmentBy(team0, scopeDept) : undefined;
		const inTempDept = Boolean(
			deptObj &&
				(deptObj.temporary === true ||
					departmentAncestors(team0, deptObj.name).some((anc) => anc.temporary === true)),
		);
		if (inTempDept && params.temporary === false) {
			return {
				ok: false,
				message: `Refused: temporary department "${scopeDept}" only allows temporary pools (set temporary: true or omit it).`,
			};
		}
		const temporary = params.temporary === true || inTempDept;

		// Validate ALL existing member specs (pool only attaches seated members; new hires go through hire({ pools })).
		const existingRefs = [...new Set((params.members ?? []).map((m) => m.trim()).filter(Boolean))];
		const resolvedExisting: string[] = [];
		for (const ref of existingRefs) {
			const found = locate(team0, ref);
			if (!found) {
				return {
					ok: false,
					message: `Refused: unknown member "${ref}". pool only attaches seated members; to hire new members into pool "${poolName}", use hire({ pools: [{ name: "${poolName}", role: "${role}", members: [...] }] }).`,
				};
			}
			const check = validateMemberForPool(found, { poolName, role, department: scopeDept, temporary });
			if (!check.ok) return { ok: false, message: check.reason };
			if (!resolvedExisting.includes(found.name)) resolvedExisting.push(found.name);
		}
		if (resolvedExisting.length === 0) {
			return {
				ok: false,
				message: `pool create "${poolName}" requires at least one seated member in members[] (to hire and create a pool in one call, use hire({ pools: [{ name: "${poolName}", role: "${role}", temporary: ${temporary}, members: [...] }] })).`,
			};
		}

		const allMembers = [...new Set(resolvedExisting)];
		let createdPool: MemberPool | undefined;
		let persistErr: string | undefined;
		withStateLock(host.paths, () => {
			const disk = loadTeam(host.paths);
			const liveGeneration = verifyActorGeneration(disk, actor, actorGeneration);
			if (!liveGeneration.ok) {
				persistErr = liveGeneration.reason ?? "Refused: pool action unauthorized.";
				return;
			}
			const recheck = validateNewPoolName(disk, poolName);
			if (!recheck.ok) {
				persistErr = recheck.reason;
				return;
			}
			for (const mName of allMembers) {
				const liveM = disk.members[mName];
				if (!liveM) {
					persistErr = `Member "${mName}" is no longer on the roster.`;
					return;
				}
				const mc = validateMemberForPool(liveM, { poolName, role, department: scopeDept, temporary });
				if (!mc.ok) {
					persistErr = mc.reason;
					return;
				}
			}
			revivePool(disk, poolName);
			createdPool = {
				name: poolName,
				role,
				department: scopeDept,
				members: allMembers,
				...(temporary ? { temporary: true } : {}),
				createdAt: new Date().toISOString(),
			};
			disk.pools = [...(disk.pools ?? []), createdPool];
			alignPools(disk);
			saveTeamNow(host.paths, disk);
		});
		if (persistErr || !createdPool) {
			return { ok: false, message: persistErr ?? `Failed to persist pool "${poolName}".` };
		}
		host.reload();
		hooks.onChange();
		const memberList = allMembers.map((m) => `${host.codenameOf(m)}(${m})`).join(", ");
		const lifecycleLabel = temporary ? "temporary" : "standing";
		return {
			ok: true,
			name: poolName,
			members: allMembers,
			message: `Created ${temporary ? "temporary " : ""}${role} pool "${poolName}" (lifecycle: ${lifecycleLabel} · context: ${poolContextPolicyLabel(role)} · ${allMembers.length} member(s): ${memberList}). Dispatch tasks directly with target: "${poolName}".`,
		};
	}

	const existingPool = resolvePoolInScope(team0, rawName, scopeDept);
	if (!existingPool) {
		const anywhere = poolBy(team0, rawName);
		if (anywhere) {
			const where = anywhere.department ? `department "${anywhere.department}"` : "boss direct tier";
			return { ok: false, message: `Refused: pool "${anywhere.name}" belongs to ${where}, outside your tier.` };
		}
		return { ok: false, message: `Pool "${rawName}" not found in your tier.` };
	}

	if (params.action === "add") {
		const existingRefs = [...new Set((params.members ?? []).map((m) => m.trim()).filter(Boolean))];
		const resolvedExisting: string[] = [];
		for (const ref of existingRefs) {
			const found = locate(team0, ref);
			if (!found) {
				return {
					ok: false,
					message: `Refused: unknown member "${ref}". pool only attaches seated members; to hire new members into pool "${existingPool.name}", use hire({ pools: [{ name: "${existingPool.name}", members: [...] }] }).`,
				};
			}
			const check = validateMemberForPool(found, {
				poolName: existingPool.name,
				role: existingPool.role,
				department: existingPool.department,
				temporary: existingPool.temporary,
			});
			if (!check.ok) return { ok: false, message: check.reason };
			if (!resolvedExisting.includes(found.name)) resolvedExisting.push(found.name);
		}
		if (resolvedExisting.length === 0) {
			return {
				ok: false,
				message: `pool add "${existingPool.name}" requires seated members[] (to hire new members into it, use hire({ pools: [{ name: "${existingPool.name}", members: [...] }] })).`,
			};
		}

		const toAdd = [...new Set(resolvedExisting)];
		const addedMembers: string[] = [];
		let persistErr: string | undefined;
		withStateLock(host.paths, () => {
			const disk = loadTeam(host.paths);
			const liveGeneration = verifyActorGeneration(disk, actor, actorGeneration);
			if (!liveGeneration.ok) {
				persistErr = liveGeneration.reason ?? "Refused: pool action unauthorized.";
				return;
			}
			const livePool = resolvePoolInScope(disk, existingPool.name, scopeDept);
			if (!livePool) {
				persistErr = `Pool "${existingPool.name}" no longer exists.`;
				return;
			}
			for (const mName of toAdd) {
				const liveM = disk.members[mName];
				if (!liveM) {
					persistErr = `Member "${mName}" is no longer on the roster.`;
					return;
				}
				const check = validateMemberForPool(liveM, {
					poolName: livePool.name,
					role: livePool.role,
					department: livePool.department,
					temporary: livePool.temporary,
				});
				if (!check.ok) {
					persistErr = check.reason;
					return;
				}
				if (!livePool.members.includes(mName)) {
					livePool.members.push(mName);
					addedMembers.push(mName);
				}
			}
			delete livePool.autoReleasePending;
			alignPools(disk);
			saveTeamNow(host.paths, disk);
		});
		if (persistErr) return { ok: false, message: persistErr };
		host.reload();
		const drained = drainPoolQueueForHost(host, hooks, existingPool.name);
		hooks.onChange();
		const claimNote =
			drained.claimed.length > 0
				? ` Immediately claimed ${drained.claimed.length} queued task(s): ${drained.claimed.map((c) => `${c.taskId}->${c.member}`).join(", ")}.`
				: "";
		return {
			ok: true,
			name: existingPool.name,
			members: addedMembers,
			message: `Added ${addedMembers.length} member(s) to pool "${existingPool.name}": ${addedMembers.map((m) => `${host.codenameOf(m)}(${m})`).join(", ") || "(already present)"}.${claimNote}`,
		};
	}

	if (params.action === "remove") {
		const refs = (params.members ?? []).map((m) => m.trim()).filter(Boolean);
		if (refs.length === 0) return { ok: false, message: `pool remove "${existingPool.name}" requires members[].` };
		const toRemove: string[] = [];
		for (const ref of refs) {
			const found = locate(team0, ref);
			if (!found || !existingPool.members.includes(found.name)) {
				return { ok: false, message: `Refused: "${ref}" is not a member of pool "${existingPool.name}".` };
			}
			if (!toRemove.includes(found.name)) toRemove.push(found.name);
		}
		let removeErr: string | undefined;
		let autoDissolvedEmptyPool = false;
		withStateLock(host.paths, () => {
			const disk = loadTeam(host.paths);
			const liveGeneration = verifyActorGeneration(disk, actor, actorGeneration);
			if (!liveGeneration.ok) {
				removeErr = liveGeneration.reason ?? "Refused: pool action unauthorized.";
				return;
			}
			const livePool = resolvePoolInScope(disk, existingPool.name, scopeDept);
			if (!livePool) {
				removeErr = `Pool "${existingPool.name}" no longer exists.`;
				return;
			}
			const remaining = livePool.members.filter((m) => !toRemove.includes(m));
			if (remaining.length === 0) {
				const queuedCount = countWaitingPoolTasks(readTaskLedger(host.paths), livePool.name);
				if (queuedCount > 0) {
					removeErr = `Refused: pool "${livePool.name}" still has ${queuedCount} queued unclaimed task(s); cancel or transfer them before removing its last member.`;
					return;
				}
			}
			livePool.members = remaining;
			for (const mName of toRemove) {
				const m = disk.members[mName];
				if (m && m.pool === livePool.name) delete m.pool;
			}
			if (remaining.length === 0) {
				const dissolved = autoDissolveEmptyPools(disk, host.paths, new Set([livePool.name]));
				autoDissolvedEmptyPool = dissolved.includes(livePool.name);
			}
			alignPools(disk);
			saveTeamNow(host.paths, disk);
		});
		host.reload();
		if (removeErr) return { ok: false, message: removeErr };
		// Removing a member can invalidate a queued row pinned to them; re-drain so an idle peer claims it immediately.
		const drained = autoDissolvedEmptyPool
			? { claimed: [] }
			: drainPoolQueueForHost(host, hooks, existingPool.name);
		hooks.onChange();
		const claimNote =
			drained.claimed.length > 0
				? ` Immediately claimed ${drained.claimed.length} queued task(s): ${drained.claimed.map((c) => `${c.taskId}->${c.member}`).join(", ")}.`
				: "";
		const dissolveNote = autoDissolvedEmptyPool
			? existingPool.temporary === true
				? ` Temporary pool "${existingPool.name}" is now empty and auto-dissolved.`
				: ` Pool "${existingPool.name}" is now empty and auto-dissolved.`
			: "";
		return {
			ok: true,
			name: existingPool.name,
			members: toRemove,
			message: `Removed ${toRemove.length} member(s) from pool "${existingPool.name}" back to direct individuals: ${toRemove.join(", ")}.${claimNote}${dissolveNote}`,
		};
	}

	// action === "dissolve"
	const queuedCount = countWaitingPoolTasks(host.assignedTasks, existingPool.name);
	if (queuedCount > 0) {
		return {
			ok: false,
			message: `Refused: pool "${existingPool.name}" still has ${queuedCount} queued unclaimed task(s). Cancel or settle them before dissolving.`,
		};
	}
	const prevMembers = [...existingPool.members];
	let dissolveErr: string | undefined;
	withStateLock(host.paths, () => {
		const disk = loadTeam(host.paths);
		const liveGeneration = verifyActorGeneration(disk, actor, actorGeneration);
		if (!liveGeneration.ok) {
			dissolveErr = liveGeneration.reason ?? "Refused: pool action unauthorized.";
			return;
		}
		const livePool = resolvePoolInScope(disk, existingPool.name, scopeDept);
		if (!livePool) {
			dissolveErr = `Refused: pool "${existingPool.name}" no longer exists.`;
			return;
		}
		const queuedCount = countWaitingPoolTasks(readTaskLedger(host.paths), livePool.name);
		if (queuedCount > 0) {
			dissolveErr = `Refused: pool "${livePool.name}" still has ${queuedCount} queued unclaimed task(s). Cancel or settle them before dissolving.`;
			return;
		}
		dissolvePoolRecord(disk, livePool.name);
		alignPools(disk);
		saveTeamNow(host.paths, disk);
	});
	host.reload();
	if (dissolveErr) return { ok: false, message: dissolveErr };

	let releaseNote = "";
	if (params.releaseMembers === true && existingPool.temporary === true && prevMembers.length > 0) {
		const worktrees = host.worktreeList();
		const releasable = prevMembers.filter((mName) => {
			if (!host.team.members[mName]) return false;
			if (!isPoolMemberIdle(host, mName)) return false;
			const hasOpen = [...host.assignedTasks.values()].some((t) => t.target === mName);
			if (hasOpen) return false;
			const hasWt = worktrees.some((wt) => isBlockingPoolMemberWorktree(wt, new Set([mName])));
			if (hasWt) return false;
			if (host.runningBgTasksOf(mName).length > 0) return false;
			return true;
		});
		if (releasable.length > 0) {
			const fired = await hooks.fireMembers(releasable, { actor, archive: true });
			releaseNote = fired.ok
				? ` Released ${releasable.length} idle temporary member(s): ${releasable.join(", ")}.`
				: ` Warning: member release incomplete (${fired.message}).`;
		}
	}
	hooks.onChange();
	return {
		ok: true,
		name: existingPool.name,
		members: prevMembers,
		message: `Dissolved pool "${existingPool.name}" (${prevMembers.length} member(s) returned to direct tier).${releaseNote}`,
	};
}

/**
 * Enqueue a task onto a `MemberPool`'s shared waiting queue (when all eligible pool members are busy).
 * Persists a `waitingPool: true` row in `tasks.json` so it survives restarts and is claimed FIFO as soon as any member frees up.
 */
export function enqueueWaitingPoolTaskForHost(
	host: RuntimeHost,
	hooks: PoolSchedulerHooks,
	input: {
		taskId?: string;
		pool: MemberPool;
		text: string;
		payload: string;
		assigner?: string;
		sender: string;
		brief?: TaskBrief;
		actorGeneration?: number;
		reviewOfVersion?: number;
		excludeTargets?: readonly string[];
		pinnedMember?: string;
		worktreeId?: string;
		workflowId?: string;
		workflowNodeId?: string;
		workflowNodeKind?: "work" | "gate" | "eval";
		requireVerdict?: boolean;
		vizSource?: { from: string; fromLabel: string; summaryPrefix?: string };
	},
): TalkResult {
	const taskId = assertSafeName(input.taskId ?? makeTaskId(), "task id");
	const now = Date.now();
	const assigner = input.assigner ?? "boss";
	const assignerMember = assigner !== "boss" ? host.team.members[assigner] : undefined;
	const assignerDepartment = assignerMember ? departmentOf(assignerMember) : "";
	const checkedContextMode = parseContextModeStrict(input.brief?.contextMode);
	if (!checkedContextMode.ok) {
		throw new Error(checkedContextMode.message);
	}
	const normalizedContextMode = checkedContextMode.mode;
	const reviewOf = input.brief?.reviewOf?.trim() || undefined;
	const storedBrief = makeStoredBrief(input.text, input.brief);
	const normalizedDeps = normalizeTaskDependenciesStrict(input.brief?.dependsOn);
	const excludedReason = excludedPoolBlockReason(input.pool, input.excludeTargets);
	const historyLookup: DependencyHistoryMap | undefined =
		normalizedDeps && normalizedDeps.length > 0 ? buildDependencyHistoryMap(host) : undefined;
	const effectiveReadOnly =
		input.pool.role === "reviewer" ||
		input.pool.role === "explorer" ||
		input.brief?.readOnly === true ||
		input.brief?.independent === true ||
		Boolean(reviewOf);
	const effectiveIsolate = effectiveReadOnly ? false : input.brief?.isolate;
	const dispatchSpec: TaskDispatchSpec = {
		sender: input.sender,
		...(effectiveIsolate !== undefined ? { isolate: effectiveIsolate } : {}),
		...(effectiveReadOnly ? { readOnly: true } : {}),
		...(input.brief?.independent ? { independent: true } : {}),
		...(normalizedContextMode ? { contextMode: normalizedContextMode } : {}),
		...(input.brief?.files?.length ? { files: [...input.brief.files] } : {}),
		...(input.brief?.writeScope?.length ? { writeScope: [...input.brief.writeScope] } : {}),
	};

	const record: AssignedTaskRecord = {
		taskId,
		target: `pool:${input.pool.name}`,
		pool: input.pool.name,
		waitingPool: true,
		...(normalizedDeps?.length ? { dependsOn: normalizedDeps } : {}),
		...(input.excludeTargets?.length ? { excludeTargets: [...input.excludeTargets] } : {}),
		...(input.pinnedMember?.trim() ? { pinnedMember: input.pinnedMember.trim() } : {}),
		...(excludedReason ? { lastBlockerText: excludedReason, lastBlockerAt: now } : {}),
		assigner,
		assignerLabel: input.sender,
		...(assignerDepartment ? { assignerDepartment } : {}),
		...(input.actorGeneration !== undefined ? { assignerGeneration: input.actorGeneration } : {}),
		...(input.brief?.title !== undefined ? { title: input.brief.title } : {}),
		...(reviewOf ? { reviewOf } : {}),
		...(input.reviewOfVersion !== undefined ? { reviewOfVersion: input.reviewOfVersion } : {}),
		...(input.brief?.followUpOf ? { followUpOf: input.brief.followUpOf } : {}),
		...(input.brief?.findingRef ? { findingRef: input.brief.findingRef } : {}),
		...(effectiveReadOnly ? { readOnly: true } : {}),
		...(input.brief?.independent ? { independent: true } : {}),
		...(normalizedContextMode ? { contextMode: normalizedContextMode } : {}),
		...(storedBrief?.goal ? { goal: storedBrief.goal } : {}),
		...(toTaskContract(storedBrief) ? { contract: toTaskContract(storedBrief) } : {}),
		...(storedBrief ? { brief: storedBrief } : {}),
		dispatchSpec,
		text: input.payload,
		reportPath: "",
		state: "queued",
		stateRevision: 1,
		createdAt: now,
		...(input.worktreeId ? { worktreeId: input.worktreeId } : {}),
		...(input.workflowId ? { workflowId: input.workflowId } : {}),
		...(input.workflowNodeId ? { workflowNodeId: input.workflowNodeId } : {}),
		...(input.workflowNodeKind ? { workflowNodeKind: input.workflowNodeKind } : {}),
		...(input.requireVerdict ? { requireVerdict: true } : {}),
	};

	let queuePos = 1;
	hooks.mutateAssignedTasks(
		(tasks, markDirty) => {
			const lineage = resolveTaskLineageForHost(
				host,
				taskId,
				assigner,
				input.sender === "user" && !input.assigner,
				input.brief?.parentTaskId,
				tasks,
			);
			if (lineage.parentTaskId) record.parentTaskId = lineage.parentTaskId;
			record.rootTaskId = lineage.rootTaskId;
			if (normalizedDeps && normalizedDeps.length > 0) {
				const depCheck = validateTaskDependencyLinks({
					taskId,
					deps: normalizedDeps,
					openTasks: tasks,
					historyById: historyLookup ?? new Map(),
					...(input.assigner !== undefined ? { assigner: input.assigner } : {}),
					assignerDept: assignerDepartment,
					team: host.team,
					hasLiveWorktree: (id) => Boolean(host.worktreeOf(id)),
				});
				if (!depCheck.waiting) {
					record.dependenciesSatisfiedAt = now;
				}
			}
			if (reviewOf) {
				const liveSubject = tasks.get(reviewOf);
				if (!liveSubject) {
					throw new Error(`Refused: reviewOf task "${reviewOf}" is no longer open.`);
				}
				if (liveSubject.state !== "pending_review") {
					throw new Error(`Refused: reviewOf task "${reviewOf}" is now ${liveSubject.state} (no longer pending_review).`);
				}
				liveSubject.reviewStartedAt = Date.now();
				delete liveSubject.reviewFinishedAt;
			}
			queuePos = countWaitingPoolTasks(tasks, input.pool.name) + 1;
			tasks.set(taskId, record);
			markDirty();
		},
		{ strict: true },
	);
	if (excludedReason) {
		const warnMap = orphanPoolWarnMapOf(host);
		if (warnMap.get(taskId) !== excludedReason) {
			warnMap.set(taskId, excludedReason);
			host.onWarning(excludedPoolBlockWarning(taskId, input.pool.name, excludedReason));
		}
		setWorkflowNodeBlockReason(
			host,
			{ taskId, workflowId: input.workflowId, workflowNodeId: input.workflowNodeId },
			excludedReason,
		);
	}
	const isUserDirect = input.sender === "user" && !input.assigner;
	const fromId = input.vizSource?.from ?? (isUserDirect ? "user" : assigner);
	const fromLabel =
		input.vizSource?.fromLabel ?? (isUserDirect ? "you" : assigner === "boss" ? "boss" : host.codenameOf(assigner));
	const goalSummary = input.brief?.title ?? resolveTaskGoal({ brief: storedBrief, text: input.text });
	const queueSummary =
		normalizedDeps && normalizedDeps.length > 0
			? `Queued in pool "${input.pool.name}" (waiting on dependencies): ${goalSummary}`
			: `Queued in pool "${input.pool.name}" (#${queuePos}): ${goalSummary}`;
	host.emitViz({
		kind: "message",
		from: fromId,
		fromLabel,
		to: `pool:${input.pool.name}`,
		toLabel: `⊞ ${input.pool.name}`,
		messageKind: isUserDirect && !input.vizSource ? "user" : "assign",
		taskId,
		summary: `${input.vizSource?.summaryPrefix ?? ""}${queueSummary}`,
		...(input.pool.department ? { department: input.pool.department } : {}),
	});
	hooks.onChange();

	return {
		taskId,
		target: `pool:${input.pool.name}`,
		pool: input.pool.name,
		waitingPool: true,
		poolQueuePosition: queuePos,
		reply: "",
		reportPath: "",
		...(reviewOf ? { reviewOf } : {}),
		...(input.reviewOfVersion !== undefined ? { reviewOfVersion: input.reviewOfVersion } : {}),
		...(input.brief?.followUpOf ? { followUpOf: input.brief.followUpOf } : {}),
		...(input.brief?.findingRef ? { findingRef: input.brief.findingRef } : {}),
	};
}

/** Deduplicate repeated waiting-pool blocker warnings per `(host, taskId)` until the block reason changes or resolves. */
const warnedOrphanPoolTasks = new WeakMap<RuntimeHost, Map<string, string>>();

function orphanPoolWarnMapOf(host: RuntimeHost): Map<string, string> {
	let map = warnedOrphanPoolTasks.get(host);
	if (!map) {
		map = new Map();
		warnedOrphanPoolTasks.set(host, map);
	}
	return map;
}

/** Non-empty block reason when every member of a pool is excluded (e.g. a read-only eval excluding the only writer). */
function excludedPoolBlockReason(
	pool: Pick<MemberPool, "name" | "members">,
	excludeTargets: readonly string[] | undefined,
): string | undefined {
	if (!excludeTargets?.length || pool.members.length === 0) return undefined;
	if (pool.members.some((m) => !excludeTargets.includes(m))) return undefined;
	return `pool "${pool.name}" has no eligible member: all ${pool.members.length} member(s) excluded (${pool.members.join(", ")})`;
}

function excludedPoolBlockWarning(taskId: string, poolName: string, reason: string): string {
	return `Queued pool task ${taskId} is blocked: ${reason}. Add an eligible member to pool "${poolName}" or clear the exclusion; it will claim automatically once one is available.`;
}

function setWorkflowNodeBlockReason(
	host: RuntimeHost,
	row: Pick<AssignedTaskRecord, "taskId" | "workflowId" | "workflowNodeId">,
	reason: string,
): boolean {
	if (!row.workflowId || !row.workflowNodeId) return false;
	let changed = false;
	try {
		mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
			const liveWf = ownWorkflow(ledger, row.workflowId!);
			if (!liveWf) return;
			const cur = ownNode(liveWf, row.workflowNodeId!);
			if (!cur || (cur.taskId && cur.taskId !== row.taskId)) return;
			if (cur.blockReason === reason) return;
			cur.blockReason = reason;
			cur.updatedAt = Date.now();
			markDirty();
			changed = true;
		});
	} catch {
		// Best-effort workflow blocker surfacing; the task row blocker still stands.
	}
	return changed;
}

function clearWorkflowNodeBlockReason(
	host: RuntimeHost,
	row: Pick<AssignedTaskRecord, "taskId" | "workflowId" | "workflowNodeId">,
	reason: string,
): boolean {
	if (!row.workflowId || !row.workflowNodeId) return false;
	let changed = false;
	try {
		mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
			const liveWf = ownWorkflow(ledger, row.workflowId!);
			if (!liveWf) return;
			const cur = ownNode(liveWf, row.workflowNodeId!);
			if (!cur || (cur.taskId && cur.taskId !== row.taskId) || cur.blockReason !== reason) return;
			delete cur.blockReason;
			cur.updatedAt = Date.now();
			markDirty();
			changed = true;
		});
	} catch {
		// Best-effort workflow blocker clear.
	}
	return changed;
}

/** Persist (or clear) a waiting-pool blocker on the task row and its owning workflow node; returns whether anything changed. */
function persistWaitingPoolBlocker(
	host: RuntimeHost,
	hooks: PoolSchedulerHooks,
	row: AssignedTaskRecord,
	reason: string | undefined,
): boolean {
	const previous = row.lastBlockerText;
	let changed = false;
	if (reason !== previous) {
		let persisted = false;
		try {
			hooks.mutateAssignedTasks((tasks, markDirty) => {
				const live = tasks.get(row.taskId);
				if (!live || live.waitingPool !== true) return;
				if (reason) {
					if (live.lastBlockerText === reason) return;
					live.lastBlockerText = reason;
					live.lastBlockerAt = Date.now();
				} else {
					if (!live.lastBlockerText) return;
					delete live.lastBlockerText;
					delete live.lastBlockerAt;
				}
				bumpTaskStateRevision(live);
				markDirty();
				persisted = true;
			});
		} catch {
			// Best-effort blocker persistence.
		}
		if (persisted) {
			if (reason) {
				row.lastBlockerText = reason;
				row.lastBlockerAt = Date.now();
			} else {
				delete row.lastBlockerText;
				delete row.lastBlockerAt;
			}
			changed = true;
		}
	}
	if (reason) {
		if (setWorkflowNodeBlockReason(host, row, reason)) changed = true;
	} else if (previous) {
		if (clearWorkflowNodeBlockReason(host, row, previous)) changed = true;
	}
	return changed;
}

/**
 * Drain FIFO waiting pool tasks into any currently idle eligible members of `poolName` (or all pools when omitted).
 * Safe to invoke after `deliver`, `finish_task`, `pool add`, or runtime startup/resume.
 */
export function drainPoolQueueForHost(
	host: RuntimeHost,
	hooks: PoolSchedulerHooks,
	poolName?: string,
): { claimed: Array<{ taskId: string; pool: string; member: string }> } {
	const claimed: Array<{ taskId: string; pool: string; member: string }> = [];
	if (host.closing || host.stopped || host.isPaused) return { claimed };
	host.reload();
	hooks.reloadAssignedTasks();
	if (host.taskStore.readFault !== undefined) return { claimed };

	const orphanWarned = orphanPoolWarnMapOf(host);
	for (const taskId of orphanWarned.keys()) {
		const row = host.assignedTasks.get(taskId);
		if (!row || row.waitingPool !== true) orphanWarned.delete(taskId);
	}

	const waitingRows = [...host.assignedTasks.values()]
		.filter((r) => r.waitingPool === true && r.pool && (!poolName || r.pool === poolName))
		.sort((a, b) => a.createdAt - b.createdAt);
	if (waitingRows.length === 0) return { claimed };

	const { sessionId } = host.options;
	let dependencyHistory: DependencyHistoryMap | undefined;
	const pendingNotices: DependencyBlockedNotice[] = [];
	let dependencyChanged = false;
	let blockerChanged = false;
	for (const row of waitingRows) {
		const pName = row.pool!;
		const priorBlocker = row.lastBlockerText;
		const pool = poolBy(host.team, pName);
		if (!pool || pool.members.length === 0) {
			const reason = !pool ? `pool "${pName}" no longer exists` : `pool "${pName}" has no members`;
			if (orphanWarned.get(row.taskId) !== reason) {
				orphanWarned.set(row.taskId, reason);
				host.onWarning(
					`Queued pool task ${row.taskId} is blocked: ${reason}. Cancel it with outcome: "cancelled" or add a member to the pool.`,
				);
			}
			if (persistWaitingPoolBlocker(host, hooks, row, reason)) blockerChanged = true;
			continue;
		}
		const excludedReason = excludedPoolBlockReason(pool, row.excludeTargets);
		if (excludedReason) {
			if (orphanWarned.get(row.taskId) !== excludedReason) {
				orphanWarned.set(row.taskId, excludedReason);
				host.onWarning(excludedPoolBlockWarning(row.taskId, pName, excludedReason));
			}
			if (persistWaitingPoolBlocker(host, hooks, row, excludedReason)) blockerChanged = true;
			continue;
		}
		orphanWarned.delete(row.taskId);
		if (persistWaitingPoolBlocker(host, hooks, row, undefined)) blockerChanged = true;

		const rowDeps: readonly TaskDependency[] | undefined = row.dependsOn;
		if (rowDeps && rowDeps.length > 0) {
			dependencyHistory ??= buildDependencyHistoryMap(host);
			const depEval = evaluateTaskDependencies(rowDeps, {
				openTasks: host.assignedTasks,
				historyById: dependencyHistory!,
				hasLiveWorktree: (id) => Boolean(host.worktreeOf(id)),
			});
			if (depEval.status === "blocked") {
				const prevReason = row.dependencyBlock?.reason;
				if (prevReason !== depEval.block.reason) {
					let persisted = false;
					try {
						hooks.mutateAssignedTasks((tasks, markDirty) => {
							const live = tasks.get(row.taskId);
							if (!live || live.waitingPool !== true) return;
							live.dependencyBlock = depEval.block;
							bumpTaskStateRevision(live);
							markDirty();
						});
						persisted = true;
					} catch {
						// Best-effort block persist.
					}
					if (persisted) {
						pendingNotices.push({
							taskId: row.taskId,
							assigner: row.assigner,
							assignerDepartment: row.assignerDepartment,
							assignerGeneration: row.assignerGeneration,
							target: row.target,
							reason: depEval.block.reason,
						});
						dependencyChanged = true;
					}
				}
				continue;
			}
			if (depEval.status !== "satisfied") {
				// Waiting: clear a stale block if the upstream recovered (e.g. reworked back to active).
				if (row.dependencyBlock) {
					try {
						hooks.mutateAssignedTasks((tasks, markDirty) => {
							const live = tasks.get(row.taskId);
							if (!live || live.waitingPool !== true || !live.dependencyBlock) return;
							delete live.dependencyBlock;
							bumpTaskStateRevision(live);
							markDirty();
						});
						dependencyChanged = true;
					} catch {
						// Best-effort clear.
					}
				}
				continue;
			}
			if (row.dependenciesSatisfiedAt === undefined) {
				const satisfiedAt = Date.now();
				try {
					hooks.mutateAssignedTasks((tasks, markDirty) => {
						const live = tasks.get(row.taskId);
						if (!live || live.waitingPool !== true || live.dependenciesSatisfiedAt !== undefined) return;
						live.dependenciesSatisfiedAt = satisfiedAt;
						delete live.dependencyBlock;
						bumpTaskStateRevision(live);
						markDirty();
					});
					row.dependenciesSatisfiedAt = satisfiedAt;
				} catch {
					// Best-effort timestamp persist.
				}
			}
		}

		const pinnedCandidate =
			row.pinnedMember?.trim() ||
			resolvePinnedPoolMember(host, pool, {
				workflowId: row.workflowId,
				workflowNodeId: row.workflowNodeId,
				independent: row.independent,
				excludeTargets: row.excludeTargets,
			});
		const pinnedStillValid =
			Boolean(pinnedCandidate) &&
			pool.members.includes(pinnedCandidate!) &&
			!row.excludeTargets?.includes(pinnedCandidate!) &&
			Boolean(host.team.members[pinnedCandidate!]) &&
			!host.team.members[pinnedCandidate!]!.sessionFileUnavailable;

		let memberName: string | undefined;
		if (pinnedStillValid) {
			// Strict rework affinity: wait for the original claimer to become idle rather than reassigning to another
			// pool member (unpinned FIFO items behind this row can still be claimed by other idle members).
			if (!isPoolMemberIdle(host, pinnedCandidate!, { excludeTargets: row.excludeTargets })) {
				continue;
			}
			memberName = pinnedCandidate!;
		} else {
			memberName = pickBestIdlePoolMember(host, pool, {
				files: row.dispatchSpec?.files ?? row.brief?.files,
				writeScope: row.dispatchSpec?.writeScope ?? row.brief?.writeScope,
				goal: row.text,
				excludeTargets: row.excludeTargets,
			});
		}
		if (!memberName) continue;

		const spec = row.dispatchSpec;
		const assignerForPending = row.assigner === "boss" || row.assigner === "user" ? undefined : row.assigner;
		const pendingTask = hooks.newPendingTask(
			memberName,
			row.text,
			assignerForPending,
			spec?.sender ?? row.assignerLabel,
			spec?.isolate,
			spec?.files ?? row.brief?.files,
			spec?.readOnly ?? row.readOnly,
			spec?.writeScope ?? row.brief?.writeScope,
		);
		const explicitContextMode: ContextMode | undefined = spec?.contextMode ?? row.contextMode;
		const effectiveContextMode = resolveDefaultWorkerPoolContextMode(
			host,
			pool,
			memberName,
			explicitContextMode,
			row.workflowId,
			row.workflowNodeId,
		);
		if (effectiveContextMode) pendingTask.contextMode = effectiveContextMode;
		if (row.worktreeId) pendingTask.worktreeId = row.worktreeId;

		const claimedMember = host.team.members[memberName];
		const claimedReportPath = reportFile(
			host.paths,
			row.taskId,
			memberName,
			pendingTask.generation,
			claimedMember?.sessionFile,
		);
		let didClaim = false;
		try {
			hooks.mutateAssignedTasks(
				(tasks, markDirty) => {
					const live = tasks.get(row.taskId);
					if (!live || live.waitingPool !== true) return;
					delete live.waitingPool;
					delete live.pinnedMember;
					delete live.dependencyBlock;
					delete live.dispatchSpec;
					delete live.lastBlockerText;
					delete live.lastBlockerAt;
					live.target = memberName;
					live.reportPath = claimedReportPath;
					live.state = "active";
					live.generation = pendingTask.generation;
					if (effectiveContextMode) live.contextMode = effectiveContextMode;
					if (sessionId) {
						live.run = {
							sessionId,
							sender: pendingTask.sender,
							generation: pendingTask.generation,
							acceptedAt: pendingTask.acceptedAt,
							...(pendingTask.isolate !== undefined ? { isolate: pendingTask.isolate } : {}),
							...(pendingTask.worktreeId ? { worktreeId: pendingTask.worktreeId } : {}),
							...(pendingTask.readOnly ? { readOnly: true } : {}),
							...(pendingTask.contextMode ? { contextMode: pendingTask.contextMode } : {}),
							...(pendingTask.files?.length ? { files: [...pendingTask.files] } : {}),
							...(pendingTask.writeScope?.length ? { writeScope: [...pendingTask.writeScope] } : {}),
						};
					}
					bumpTaskStateRevision(live);
					didClaim = true;
					markDirty();
				},
				{ strict: true },
			);
		} catch (error) {
			didClaim = false;
			host.onWarning(`Failed to claim pool task ${row.taskId} for ${memberName}: ${(error as Error).message}`);
		}
		if (!didClaim) continue;

		if (row.workflowId) {
			try {
				mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
					const liveWf = ownWorkflow(ledger, row.workflowId!);
					if (!liveWf) return;
					if (row.workflowNodeId) {
						const cur = ownNode(liveWf, row.workflowNodeId);
						if (cur && cur.taskId === row.taskId) {
							cur.assignedMember = memberName;
							if (priorBlocker && cur.blockReason === priorBlocker) delete cur.blockReason;
							updateNodeAttemptExecutor(cur, row.taskId, memberName);
							cur.updatedAt = Date.now();
						}
					}
					recordWorkflowPoolRoute(liveWf, pName, row.workflowNodeId, memberName);
					markDirty();
				});
			} catch {
				// Best-effort route persistence; delivery will also record the binding.
			}
		}

		try {
			host.pending.set(row.taskId, pendingTask);
			const running = hooks.queueTask(row.taskId, pendingTask, claimedReportPath);
			void running.catch(() => {});
			host.clearAutoReleasePending(memberName);
			claimed.push({ taskId: row.taskId, pool: pName, member: memberName });
			host.emitViz({
				kind: "message",
				from: `pool:${pName}`,
				fromLabel: `⊞ ${pName}`,
				to: memberName,
				toLabel: host.codenameOf(memberName),
				messageKind: "assign",
				taskId: row.taskId,
				summary: row.title ?? resolveTaskGoal(row),
				...(pool.department ? { department: pool.department } : {}),
			});
			void hooks.syncMemberContext(memberName, true).catch(() => {});
		} catch (error) {
			host.onWarning(`Failed to launch claimed pool task ${row.taskId} on ${memberName}: ${(error as Error).message}`);
		}
	}
	for (const notice of pendingNotices) {
		notifyDependencyBlockedForHost(host, notice);
	}
	if (pendingNotices.length > 0) host.armTailAlertWake();
	if (claimed.length > 0 || dependencyChanged || blockerChanged) hooks.onChange();
	return { claimed };
}

const sweepingTempPools = new Set<string>();

/**
 * Whether `wt` is an unmerged task/pipeline worktree that must hold back temporary-pool dissolution.
 * Personal scratch worktrees are cleaned up automatically by `cleanupScratchWorktrees` after member archival,
 * and snapshots/department branches do not belong to a temporary pool member's release gate.
 */
function isBlockingPoolMemberWorktree(wt: WorktreeRecord, memberSet: ReadonlySet<string>): boolean {
	return Boolean(
		wt.owner &&
			memberSet.has(wt.owner) &&
			!isScratchWorktree(wt) &&
			!isSnapshotWorktree(wt) &&
			!isDepartmentWorktree(wt),
	);
}

/** True when a pool belongs to a temporary department (or nested inside one); such pools follow the temporary department lifecycle instead of dissolving between waves. */
export function isPoolInsideTemporaryDepartment(team: Team, pool: MemberPool): boolean {
	const dept = (pool.department ?? "").trim();
	if (!dept) return false;
	if (departmentBy(team, dept)?.temporary === true) return true;
	return departmentAncestors(team, dept).some((anc) => anc.temporary === true);
}

/**
 * Auto-dissolve any pool (standing or temporary) that now has zero live members, provided:
 * - it is not inside a temporary department (which manages its own lifecycle on dept dissolve),
 * - it has no queued unclaimed tasks in the task ledger, and
 * - no live workflow (`running` / `awaiting_settlement` / `blocked`) still has an agent node targeting it.
 */
export function autoDissolveEmptyPools(
	disk: Team,
	paths: OrdonPaths,
	candidateNames?: ReadonlySet<string>,
): string[] {
	const pools = disk.pools ?? [];
	if (pools.length === 0) return [];
	const emptyCandidates = pools.filter((pool) => {
		if (candidateNames && !candidateNames.has(pool.name)) return false;
		if (isPoolInsideTemporaryDepartment(disk, pool)) return false;
		return !pool.members.some((m) => Boolean(disk.members[m]));
	});
	if (emptyCandidates.length === 0) return [];

	let liveLedger: ReturnType<typeof readTaskLedger>;
	try {
		liveLedger = readTaskLedger(paths);
	} catch {
		return [];
	}
	let liveWorkflows: Record<string, GraphWorkflowRecord>;
	try {
		liveWorkflows = readWorkflowLedgerStrict(paths).workflows;
	} catch {
		return [];
	}

	const dissolved: string[] = [];
	for (const pool of emptyCandidates) {
		if (countWaitingPoolTasks(liveLedger, pool.name) > 0) continue;
		const referencedByLiveWf = Object.values(liveWorkflows).some(
			(wf) =>
				(wf.status === "running" || wf.status === "awaiting_settlement" || wf.status === "blocked") &&
				Object.values(wf.nodes).some(
					(n) => n.kind === "agent" && n.target && poolBy(disk, n.target)?.name === pool.name,
				),
		);
		if (referencedByLiveWf) continue;
		dissolvePoolRecord(disk, pool.name);
		dissolved.push(pool.name);
	}
	return dissolved;
}

/**
 * Auto-dissolve standalone temporary pools when they become empty (zero live members) or once an armed pool's
 * tasks are all settled, zero waiting tasks remain, and no pool member holds an unmerged worktree or active
 * background command.
 *
 * Individual temporary members inside a standalone temporary pool auto-release per task via
 * `autoReleaseTemporaryMemberForHost` (which also dissolves the pool atomically when its last live member leaves).
 * Pools inside a temporary department stay warm across waves and dissolve atomically with their temporary
 * department when its mission finishes.
 */
export async function sweepTemporaryPoolsForHost(
	host: RuntimeHost,
	hooks: PoolSchedulerHooks,
): Promise<{ dissolved: string[] }> {
	const dissolved: string[] = [];
	if (host.closing || host.stopped || host.isPaused) return { dissolved };
	const team = host.reload();
	hooks.reloadAssignedTasks();
	const tempPools = (team.pools ?? []).filter(
		(p) =>
			p.temporary === true &&
			!isPoolInsideTemporaryDepartment(team, p) &&
			(p.autoReleasePending === true || !p.members.some((m) => Boolean(team.members[m]))),
	);
	if (tempPools.length === 0) return { dissolved };

	for (const pool of tempPools) {
		const sweepKey = `${host.paths.root}\0${pool.name}`;
		if (sweepingTempPools.has(sweepKey)) continue;
		sweepingTempPools.add(sweepKey);
		try {
			const freshTeam = host.reload();
			hooks.reloadAssignedTasks();
			const currentPool = poolBy(freshTeam, pool.name);
			const isEmptyPool = Boolean(currentPool && !currentPool.members.some((m) => Boolean(freshTeam.members[m])));
			if (
				!currentPool ||
				currentPool.temporary !== true ||
				(currentPool.autoReleasePending !== true && !isEmptyPool) ||
				isPoolInsideTemporaryDepartment(freshTeam, currentPool)
			) {
				continue;
			}
			if (countWaitingPoolTasks(host.assignedTasks, currentPool.name) > 0) continue;
			const memberSet = new Set(currentPool.members);
			const hasOpenTask = [...host.assignedTasks.values()].some((t) => memberSet.has(t.target));
			if (hasOpenTask) continue;
			const hasPending = [...host.pending.values()].some((j) => memberSet.has(j.target));
			if (hasPending) continue;
			const hasWorktree = host.worktreeList().some((wt) => isBlockingPoolMemberWorktree(wt, memberSet));
			if (hasWorktree) continue;
			const hasBg = currentPool.members.some((m) => host.runningBgTasksOf(m).length > 0);
			if (hasBg) continue;
			const poolInLiveWorkflow = (
				wfList: ReturnType<typeof readWorkflowLedgerStrict>["workflows"],
				checkTeam: typeof team,
				checkMemberSet: ReadonlySet<string>,
			): boolean =>
				Object.values(wfList).some((wf) => {
					if (wf.status !== "running" && wf.status !== "awaiting_settlement" && wf.status !== "blocked") return false;
					if (checkMemberSet.has(wf.owner)) return true;
					if (wf.contributors.some((c) => checkMemberSet.has(c))) return true;
					return Object.values(wf.nodes).some(
						(n) =>
							(n.assignedMember && checkMemberSet.has(n.assignedMember)) ||
							(n.kind === "agent" &&
								n.target &&
								(poolBy(checkTeam, n.target)?.name === currentPool.name || checkMemberSet.has(n.target))),
					);
				});
			let liveWorkflowsForCheck: ReturnType<typeof readWorkflowLedgerStrict>["workflows"];
			try {
				liveWorkflowsForCheck = readWorkflowLedgerStrict(host.paths).workflows;
			} catch {
				// Fail closed: never dissolve a temporary pool while workflows.json is unreadable.
				continue;
			}
			if (poolInLiveWorkflow(liveWorkflowsForCheck, freshTeam, memberSet)) continue;

			const candidateMembers = currentPool.members.filter((m) => Boolean(freshTeam.members[m]));
			if (candidateMembers.length === 0) {
				let dissolvedNow = false;
				withStateLock(host.paths, () => {
					if (host.closing || host.stopped || host.isPaused) return;
					const disk = loadTeam(host.paths);
					const livePool = poolBy(disk, currentPool.name);
					if (
						!livePool ||
						livePool.temporary !== true ||
						isPoolInsideTemporaryDepartment(disk, livePool)
					) {
						return;
					}
					if (livePool.members.some((m) => Boolean(disk.members[m]))) return;
					const liveLedger = readTaskLedger(host.paths);
					if (countWaitingPoolTasks(liveLedger, livePool.name) > 0) return;
					const liveMemberSet = new Set(livePool.members);
					try {
						if (poolInLiveWorkflow(readWorkflowLedgerStrict(host.paths).workflows, disk, liveMemberSet)) {
							return;
						}
					} catch {
						// Fail closed inside the lock when workflows.json cannot be read.
						return;
					}
					dissolvePoolRecord(disk, livePool.name);
					alignPools(disk);
					saveTeamNow(host.paths, disk);
					dissolvedNow = true;
				});
				if (!dissolvedNow) continue;
				host.reload();
				dissolved.push(currentPool.name);
				continue;
			}

			const candidateSet = new Set(candidateMembers);
			const res = await hooks.fireMembers(candidateMembers, {
				actor: "system",
				archive: true,
				note: `temporary pool "${currentPool.name}" auto-dissolved`,
				beforeCommit: (disk) => {
					if (host.closing || host.stopped || host.isPaused) {
						throw new Error("runtime closed or paused; temporary pool auto-dissolve skipped");
					}
					const livePool = poolBy(disk, currentPool.name);
					if (
						!livePool ||
						livePool.temporary !== true ||
						livePool.autoReleasePending !== true ||
						isPoolInsideTemporaryDepartment(disk, livePool)
					) {
						throw new Error(`temporary pool "${currentPool.name}" changed concurrently; auto-dissolve skipped`);
					}
					const liveMembers = livePool.members.filter((m) => Boolean(disk.members[m]));
					if (
						liveMembers.length !== candidateMembers.length ||
						liveMembers.some((m) => !candidateSet.has(m))
					) {
						throw new Error(`temporary pool "${currentPool.name}" membership changed concurrently; auto-dissolve skipped`);
					}
					const liveLedger = readTaskLedger(host.paths);
					if (countWaitingPoolTasks(liveLedger, livePool.name) > 0) {
						throw new Error(`temporary pool "${currentPool.name}" received queued task(s); auto-dissolve skipped`);
					}
					const liveMemberSet = new Set(livePool.members);
					if ([...liveLedger.values()].some((t) => liveMemberSet.has(t.target))) {
						throw new Error(`temporary pool "${currentPool.name}" member received open task(s); auto-dissolve skipped`);
					}
					if (poolInLiveWorkflow(readWorkflowLedgerStrict(host.paths).workflows, disk, liveMemberSet)) {
						throw new Error(`temporary pool "${currentPool.name}" referenced by live workflow; auto-dissolve skipped`);
					}
					// Never spawn `git worktree list` inside `withStateLock`; read persisted `worktree-index/*.json` directly.
					if (listIndexedWorktrees(host.cwd, host.paths.teamName).some((wt) => isBlockingPoolMemberWorktree(wt, liveMemberSet))) {
						throw new Error(`temporary pool "${currentPool.name}" member holds an unmerged worktree; auto-dissolve skipped`);
					}
					if (liveMembers.some((m) => host.runningBgTasksOf(m).length > 0)) {
						throw new Error(`temporary pool "${currentPool.name}" member has active bg_task(s); auto-dissolve skipped`);
					}
					dissolvePoolRecord(disk, livePool.name);
					alignPools(disk);
				},
			});
			if (res.ok) {
				dissolved.push(currentPool.name);
			} else {
				// If a concurrent pool task arrived while members were temporarily in `stoppingMembers` and aborted
				// dissolution, immediately drain the queue now that the members are back open so the task does not wait.
				drainPoolQueueForHost(host, hooks, currentPool.name);
			}
		} finally {
			sweepingTempPools.delete(sweepKey);
		}
	}
	if (dissolved.length > 0) hooks.onChange();
	return { dissolved };
}

/** Mark a standalone temporary pool as ready for auto-dissolve once one of its tasks finishes. */
export function markTemporaryPoolAutoReleasePending(host: RuntimeHost, poolName: string): void {
	withStateLock(host.paths, () => {
		const disk = loadTeam(host.paths);
		const pool = poolBy(disk, poolName);
		if (
			!pool ||
			pool.temporary !== true ||
			pool.autoReleasePending === true ||
			isPoolInsideTemporaryDepartment(disk, pool)
		) {
			return;
		}
		pool.autoReleasePending = true;
		saveTeamNow(host.paths, disk);
	});
	host.reload();
}
