import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, relative } from "node:path";
import { withStateLock } from "../project/lock.js";
import { assertSafeName, memberSessionFile, reportFile, reportFileIfInside } from "../project/paths.js";
import { upOf, writeMemberPersona } from "../prompts/roles.js";
import { roleLabel, type RoleDistillSpec } from "../rack/rack-protocol.js";
import {
	isEmptyTeam,
	reconcileApproval,
	saveApproval,
	type HireApplicant,
	type HireRequest,
	type HireRequestMember,
} from "../team/approval.js";
import { applyHire, authorize, locate } from "../team/authz.js";
import {
	actingSuperiorOfDepartment,
	ancestorManagersOf,
	appointManager,
	checkDepartments,
	childDepartments,
	createDepartment as createDepartmentEntry,
	departmentAncestors,
	departmentBy,
	departmentDepth,
	departmentLabel,
	departmentOf,
	directReportsOf,
	isSameOrDirectChildDepartment,
	membersOf,
	moveInto,
	moveMemberToDirect,
	parentOf,
} from "../team/department.js";
import { evaluateHire } from "../team/hire.js";
import {
	addRecall,
	cloneTeam,
	dissolveDepartment,
	expireRecalls,
	fireMembers,
	hireMembers,
	RECALL_WINDOW_MS,
	recallsOf,
	loadTeam,
	readDepartmentBoardResult,
	removeDepartmentBoard,
	restoreMember,
	reviveDepartment,
	saveTeam,
	saveTeamNow,
	validateHireMembers,
	writeDepartmentBoard,
} from "../team/team.js";
import { isStaffRole, type Department, type Member, type Team } from "../team/types.js";
import { isUserDirectDispatch } from "./user-origin.js";
import {
	extractCloneKnowledge,
	parseSessionJsonlEntries,
	writeCloneSeedSessionFile,
	type CloneSeedMeta,
} from "./clone-seed.js";
import {
	acknowledgeHandover,
	backlog as handoverBacklog,
	clearDepartmentHandover,
	departmentOfVacated,
	loadHandover,
	push as pushHandover,
	readHandover,
	renderHandover,
	vacate as vacateDepartment,
	type HandoverItem,
} from "./handover.js";
import { messageFrom, type HireInput, type HireResult, type QueuedTask, type RuntimeHost } from "./runtime-types.js";
import { isNotificationStillValid, type QueuedFollowUp } from "./followup-batch.js";
import {
	type ArchiveFile,
	type ArchiveTask,
	readReportDigest,
	removeDepartmentBoardSnapshot,
	saveDepartmentBoardSnapshot,
	takeDepartmentBoardSnapshot,
	writeArchive,
	writeDepartmentArchive,
} from "./suspend.js";
import { appendTaskMetric } from "./metrics.js";
import { appendTaskHistory } from "./task-history.js";
import { readTasks } from "./task-journal.js";
import { readTaskLedger, type UnifiedTaskRecord } from "./task-store.js";
import { inspectWorktreeValidity, isDepartmentWorktree, isScratchWorktree, type WorktreeRecord } from "./worktree.js";

/** Historical alias department names: they are not real departments; writing to their handover book only creates a black hole nobody replays. */
const LEGACY_DIRECT_NAMES = new Set(["general", "全局", "默认"]);

/** Retained members whose binding is changed by the new manager during hire intake; async rebind happens after publishHireResult returns synchronously. */
const pendingHireRebinds = new WeakMap<HireResult, string[]>();

/** Member identities actually resolved by this stop: `name` + the generation at the moment before the stop. */
export interface StoppedTargetIdentity {
	name: string;
	generation: number;
}

/**
 * "Assignment ledger identity snapshot" taken before the stop.
 *
 * Old ledgers may hold only `assigned` records and no journal (the batch that could still finish after a restart); `readTasks` does not see them,
 * so the identity is captured separately before stopping; deletion compares field by field and never removes records rewritten inside the stop window.
 */
interface StoppedAssigned {
	id: string;
	target: string;
	text: string;
	createdAt: number;
	assigner: string;
}

/**
 * Controller for team staffing, approvals, pause/recall and department handover.
 */
export class RosterController {
	/** `preserveFollowUps` may persist only once, at shutdown. */
	private followUpsPreserved = false;
	/** Reentrancy guard for concurrent auto-release / auto-dissolve checks (`m:<name>` / `d:<dept>`). */
	private readonly releasingTempTargets = new Set<string>();
	private readonly host: RuntimeHost;

	constructor(host: RuntimeHost) {
		this.host = host;
	}

	private formatMemberReportingChain(team: Team, member: Member): string {
		const ancestors = ancestorManagersOf(team, member);
		const parts = ancestors.map((item) =>
			item.manager
				? `${item.manager.codename}(${item.manager.name})/${item.department}`
				: `(vacant)/${item.department}`,
		);
		parts.push("boss");
		return parts.join(" → ");
	}

	/**
	 * Unified wrap-up after an org change (no extra LLM wake-up, no interrupting in-flight tasks):
	 * 1. Immediately `rebind` idle members (refresh role/tools/system prompt) and mark running ones for rebind;
	 * 2. Force-refresh the `[STEWARD ACTIVE]` injected block of affected members;
	 * 3. Append the org-change notice to live sessions via silent `pool.say` (`spawn: false`);
	 * 4. Push the latest staffing context snapshot to everyone.
	 */
	private async syncRestructuredMembers(
		names: readonly string[],
		reasonFor: (member: Member) => string,
		beforeRoles?: ReadonlyMap<string, string>,
	): Promise<{ warnings: string[]; rebindFailed: Set<string> }> {
		const unique = [...new Set(names.filter(Boolean))];
		const warnings: string[] = [];
		const rebindFailed = new Set<string>();
		for (const name of unique) {
			const member = this.host.team.members[name];
			if (!member) continue;
			const prevRole = beforeRoles?.get(name);
			const roleDistill: RoleDistillSpec | undefined =
				prevRole && prevRole !== member.role
					? {
							fromRole: prevRole,
							toRole: member.role,
							inlineTokenLimit: this.host.config.cloneInlineTokenLimit,
						}
					: undefined;
			const running = this.host.tracker.get(name)?.state === "running";
			if (running) {
				this.host.wire(member);
				if (typeof this.host.pool.markRoleDirty === "function") {
					this.host.pool.markRoleDirty(name, roleDistill);
				}
				warnings.push(
					roleDistill
						? `(${member.codename} is running a task; identity, tools and distilled history switch after this round settles)`
						: `(${member.codename} is running a task; identity and tools switch after this round settles)`,
				);
			} else {
				const warning = await this.host.rebind(name, roleDistill);
				if (warning) {
					warnings.push(warning);
					rebindFailed.add(name);
				}
			}
			await this.host.syncMemberContext(name, true).catch(() => {});
			const up = upOf(this.host.team, member);
			const upMember = up !== "boss" ? this.host.team.members[up] : undefined;
			const upLabel = up === "boss" ? "boss" : upMember ? `${upMember.codename}(${upMember.name})` : up;
			const chain = this.formatMemberReportingChain(this.host.team, member);
			const notice = `[steward] Org change notice: ${reasonFor(member)}. Current identity: ${roleLabel(member.role, "en")} (${member.role}), affiliation: ${departmentLabel(member, "en")}, direct lead: ${upLabel}, chain: ${chain}. Your [STEWARD ACTIVE] roster block has been updated; continue current work and follow the new structure for collaboration and reports.`;
			if (typeof this.host.pool.say === "function") {
				await this.host.pool.say(name, notice, { spawn: false }).catch(() => {});
			}
		}
		this.host.broadcastMemberContexts(false);
		return { warnings, rebindFailed };
	}

	/** Silently rebind subordinates/sub-managers whose superior changed (refresh the static `{{up}}` / `parentDepartment` closure, without extra notices interrupting them). */
	private async refreshSubordinateBindings(names: readonly string[]): Promise<void> {
		const unique = [...new Set(names.filter(Boolean))];
		for (const name of unique) {
			const member = this.host.team.members[name];
			if (!member) continue;
			const running = this.host.tracker.get(name)?.state === "running";
			if (running) {
				this.host.wire(member);
				if (typeof this.host.pool.markRoleDirty === "function") {
					this.host.pool.markRoleDirty(name);
				}
			} else {
				await this.host.rebind(name).catch(() => {});
			}
		}
	}

	/** Binding tuple: direct superior + department parent; any change means the static identity closure must be refreshed. */
	private bindingSignature(team: Team, member: Member): string {
		const parent = member.department ? (parentOf(team, member.department) ?? "") : "";
		return `${upOf(team, member)}\u0000${parent}`;
	}

	/** Role snapshot before the authoritative roster change: used to detect cross-role switches and trigger clone-style history distillation. */
	private teamRoleMap(team: Team): Map<string, string> {
		const roles = new Map<string, string>();
		for (const member of Object.values(team.members)) roles.set(member.name, member.role);
		return roles;
	}

	/** Snapshot before the authoritative roster change: only for comparing binding tuples, avoiding pointless reconnects for sessions whose identity closure did not change. */
	private teamBindingMap(team: Team): Map<string, string> {
		const bindings = new Map<string, string>();
		for (const member of Object.values(team.members)) bindings.set(member.name, this.bindingSignature(team, member));
		return bindings;
	}

	/** Across several department subtrees, members (including ordinary members under vacant sub-departments) whose binding tuple changed versus the pre-change snapshot. */
	private changedBindingNames(
		departments: readonly string[],
		beforeBindings: ReadonlyMap<string, string>,
		exclude: readonly (string | undefined)[] = [],
	): string[] {
		const excluded = new Set(exclude.filter((name): name is string => Boolean(name)));
		const names = new Set<string>();
		const seen = new Set<string>();
		const pending = [...departments];
		while (pending.length > 0) {
			const current = pending.pop()!;
			if (seen.has(current) || !this.host.team.departments.some((entry) => entry.name === current)) continue;
			seen.add(current);
			for (const member of membersOf(this.host.team, current)) {
				if (!excluded.has(member.name)) names.add(member.name);
			}
			// When an intermediate department is vacant, ordinary members at every level below it are directly stewarded by a higher manager; looking at the incumbent child.manager alone is not enough.
			for (const child of childDepartments(this.host.team, current)) pending.push(child.name);
		}
		return [...names].filter((name) => {
			const member = this.host.team.members[name];
			return Boolean(member && beforeBindings.get(name) !== this.bindingSignature(this.host.team, member));
		});
	}

	/** After dissolving a parent department, refresh every member in attached sub-departments whose binding actually changed, using the in-lock pre-change snapshot. */
	private async refreshDissolvedChildDepartments(
		children: readonly string[],
		beforeBindings: ReadonlyMap<string, string>,
	): Promise<void> {
		await this.refreshSubordinateBindings(this.changedBindingNames(children, beforeBindings));
	}

	/** Pull undelivered buffered entries of this department left in the departing/transferring manager's `followUpBatcher` into the handover book; foreign entries go back in their original order. */
	private drainManagerFollowUpsToHandover(managerName: string, deptName: string): void {
		const flushed = this.host.followUpBatcher.flush(managerName);
		if (!flushed) return;
		const keep: typeof flushed.items = [];
		for (const entry of flushed.items) {
			const rec = entry.taskId ? this.host.assignedTasks.get(entry.taskId) : undefined;
			const belongsToDept = entry.department === deptName || rec?.assignerDepartment === deptName;
			if (belongsToDept) {
				try {
					pushHandover(this.host.paths, deptName, {
						kind: entry.kind ?? "receipt",
						from: entry.from ?? "?",
						to: managerName,
						...(entry.taskId ? { taskId: entry.taskId } : {}),
						text: entry.text,
					});
				} catch {
					keep.push(entry);
				}
			} else {
				keep.push(entry);
			}
		}
		for (const item of keep) {
			this.host.followUpBatcher.enqueue(managerName, item, { allowSteer: false });
		}
	}

	async createDepartment(
		name: string,
		manager: string,
		options: { parent?: string; members?: string[]; actor?: string; temporary?: boolean } = {},
	): Promise<{ ok: boolean; message: string; messageZh?: string; department?: string }> {
		this.host.reload();
		try {
			const paths = this.host.paths;
			const actor = options.actor ?? "boss";
			const maxDepth = this.host.config.maxDepartmentDepth;
			let deptName = "";
			let deptManager = "";
			let deptParent: string | undefined;
			let deptTemporary = false;
			const movedNames: string[] = [];
			const vacatedDepartments: Array<{ department: string; manager: string }> = [];
			const transferredToNew: Array<{
				taskId: string;
				target: string;
				state: UnifiedTaskRecord["state"];
				previousAssigner: string;
			}> = [];
			let beforeBindings = new Map<string, string>();
			let beforeRoles = new Map<string, string>();
			// Re-read the latest roster inside the lock before creating the department: never write the intent into memory and let `save()` take `mergeTeam`'s stale merge
			// (the newer copy on disk would overwrite the freshly created department roles/members).
			const transferErr = this.commitRosterChange(
				(disk) => {
					beforeBindings = this.teamBindingMap(disk);
					beforeRoles = this.teamRoleMap(disk);
					let effectiveParent = (options.parent ?? "").trim() || undefined;
					let actorDept = "";
					if (actor !== "boss") {
						const verdict = authorize(disk, { from: actor, action: "dept" });
						if (!verdict.ok) throw new Error(verdict.reason ?? "no permission to create departments");
						const actorMember = disk.members[actor];
						actorDept = actorMember ? departmentOf(actorMember) : "";
						if (!actorDept) throw new Error("Cannot find your department; cannot create a sub-department");
						if (effectiveParent && effectiveParent !== actorDept) {
							throw new Error(`A manager can only create a direct sub-department under "${actorDept}" (cannot set parent department "${effectiveParent}")`);
						}
						effectiveParent = actorDept;
					}
					const resolvedManager = locate(disk, manager);
					if (!resolvedManager) {
						throw new Error(`No member "${manager}": creating a department requires naming an active manager first`);
					}
					if (actor !== "boss") {
						if (resolvedManager.name === actor) throw new Error("You cannot appoint yourself as a sub-department manager");
						if (departmentOf(resolvedManager) !== actorDept || resolvedManager.role === "manager") {
							throw new Error(`A manager can only appoint managers among direct non-manager members of "${actorDept}" (${resolvedManager.codename} is out of range)`);
						}
					}
					const extraMembers: Member[] = [];
					const seenExtra = new Set<string>([resolvedManager.name]);
					for (const raw of options.members ?? []) {
						const token = raw.trim();
						if (!token) continue;
						const m = locate(disk, token);
						if (!m) throw new Error(`No member "${token}"`);
						if (m.name === "boss" || m.role === "boss") throw new Error("boss cannot be moved into a department");
						if (seenExtra.has(m.name)) continue;
						if (actor !== "boss") {
							if (m.name === actor) throw new Error("You cannot move yourself into a sub-department");
							if (departmentOf(m) !== actorDept || m.role === "manager") {
								throw new Error(`A manager can only move direct non-manager members of "${actorDept}" into a sub-department (${m.codename} is out of range)`);
							}
						}
						seenExtra.add(m.name);
						extraMembers.push(m);
					}
					const managerFrom = departmentOf(resolvedManager);
					const managerOldDept = managerFrom ? departmentBy(disk, managerFrom) : undefined;
					if (managerOldDept && managerOldDept.manager === resolvedManager.name) {
						vacatedDepartments.push({ department: managerOldDept.name, manager: resolvedManager.name });
					}
					const dept = createDepartmentEntry(disk, paths, {
						name,
						manager: resolvedManager.name,
						parent: effectiveParent,
						maxDepth,
						...(options.temporary !== undefined ? { temporary: options.temporary } : {}),
					});
					for (const m of extraMembers) {
						const extraFrom = departmentOf(m);
						const extraOldDept = extraFrom ? departmentBy(disk, extraFrom) : undefined;
						if (extraOldDept && extraOldDept.manager === m.name) {
							vacatedDepartments.push({ department: extraOldDept.name, manager: m.name });
						}
						moveInto(disk, dept, m, m.role === "manager" ? "worker" : undefined);
						movedNames.push(m.name);
					}
					deptName = dept.name;
					deptManager = dept.manager;
					deptParent = dept.parent;
					deptTemporary = dept.temporary === true;
				},
				(disk) => {
					const vacatedManagerSet = new Set(vacatedDepartments.map(({ manager: m }) => m));
					this.transferIncomingMemberTasks(
						disk,
						deptName,
						deptManager,
						movedNames,
						actor,
						vacatedManagerSet,
						transferredToNew,
					);
				},
			);
			const affected = [deptManager, ...movedNames];
			// Department created and persisted: migrate the usage buckets of the new manager and moved members that are still running (or reported and awaiting settlement) to the new department, so metrics.jsonl does not record the old affiliation.
			for (const affectedName of affected) {
				this.host.usageTracker.reassignDepartment(affectedName, this.host.team.members[affectedName]?.department ?? "");
			}
			// Buffered receipts of the old assigner corresponding to the transferred tasks go into the new department's handover book; old wait barriers are settled so they do not idle forever on handed-over tasks.
			const drainedTransferred = this.drainTransferredFollowUpsAndBarriers(deptName, transferredToNew, actor);
			for (const vacated of vacatedDepartments) {
				this.host.handoverWaitBarrier(vacated.manager, vacated.department);
				this.drainManagerFollowUpsToHandover(vacated.manager, vacated.department);
				try {
					vacateDepartment(this.host.paths, vacated.department, vacated.manager);
				} catch {
					// A failing vacancy registration in the handover book does not block the already effective department creation.
				}
			}
			const transferNoticeForNew = this.formatTransferredNoticeForManager(transferredToNew);
			const newMgrCodename = this.host.codenameOf(deptManager);
			const { warnings, rebindFailed } = await this.syncRestructuredMembers(
				affected,
				(member) => {
					if (member.name === deptManager) {
						return `You have been appointed manager of ${deptParent ? `sub-department "${deptParent}"` : "the new department"} "${deptName}"${transferNoticeForNew}`;
					}
					const memberTasks = transferredToNew.filter((item) => item.target === member.name).map((item) => item.taskId);
					const memberTaskNote =
						memberTasks.length > 0
							? `; your open task(s) ${memberTasks.join(", ")} have been handed over to the new manager ${newMgrCodename} for acceptance and closure; report progress and submit results to the new manager from now on`
							: "";
					return `You have been moved into ${deptParent ? `sub-department "${deptParent}"` : "department"} "${deptName}"${memberTaskNote}`;
				},
				beforeRoles,
			);
			await this.refreshSubordinateBindings(
				this.changedBindingNames(
					vacatedDepartments.map(({ department }) => department),
					beforeBindings,
					affected,
				),
			);
			if (transferErr) {
				warnings.push(`(department creation task hand-over not fully persisted: ${transferErr.message})`);
			}
			if (drainedTransferred > 0 && !rebindFailed.has(deptManager)) {
				await this.deliverHandover(deptName);
			}
			if (actor !== "boss") this.host.markBossExternalStateChange();
			this.host.onChange();
			const parentNote = deptParent ? ` (under "${deptParent}")` : "";
			const zhParentNote = deptParent ? `（隶属「${deptParent}」）` : "";
			const movedNote = movedNames.length > 0
				? `, joined ${movedNames.map((n) => `${this.host.codenameOf(n)}(${n})`).join(", ")}`
				: "";
			const zhMovedNote = movedNames.length > 0
				? `，同步调入 ${movedNames.map((n) => `${this.host.codenameOf(n)}(${n})`).join("、")}`
				: "";
			const transferNote =
				transferredToNew.length > 0
					? `Handed over ${transferredToNew.length} open task(s) to the new manager for closure (${transferredToNew.map((t) => t.taskId).join(", ")}).`
					: "";
			const zhTransferNote =
				transferredToNew.length > 0
					? `已将 ${transferredToNew.length} 条未结单工单移交给新部长收口（${transferredToNew.map((t) => t.taskId).join("、")}）。`
					: "";
			const kindEn = deptTemporary ? "temporary department" : "department";
			const kindZh = deptTemporary ? "临时部门" : "部门";
			return {
				ok: true,
				message: `Created ${kindEn} "${deptName}"${parentNote}, manager ${newMgrCodename}(${deptManager})${movedNote}.${transferNote}${warnings.join("")}`,
				messageZh: `已建${kindZh}「${deptName}」${zhParentNote}，部长 ${newMgrCodename}(${deptManager})${zhMovedNote}。${zhTransferNote}${warnings.join("")}`,
				department: deptName,
			};
		} catch (error) {
			return { ok: false, message: (error as Error).message };
		}
	}

	async moveMembers(
		department: string,
		members: string[],
		options: { actor?: string } = {},
	): Promise<{ ok: boolean; message: string; messageZh?: string; moved?: string[] }> {
		this.host.reload();
		try {
			const actor = options.actor ?? "boss";
			const tokens = members.map((m) => m.trim()).filter(Boolean);
			if (tokens.length === 0) {
				return { ok: false, message: "Specify at least one member to move" };
			}
			const rawTarget = department.trim();
			const toDirect = rawTarget === "" || rawTarget === "direct" || rawTarget === "直属";
			let targetName = "";
			let targetManager = "";
			const moved: string[] = [];
			const vacatedManagers: Array<{ department: string; manager: string }> = [];
			const transferredToNew: Array<{
				taskId: string;
				target: string;
				state: UnifiedTaskRecord["state"];
				previousAssigner: string;
			}> = [];
			let beforeBindings = new Map<string, string>();
			let beforeRoles = new Map<string, string>();
			const transferErr = this.commitRosterChange(
				(disk) => {
					beforeBindings = this.teamBindingMap(disk);
					beforeRoles = this.teamRoleMap(disk);
					let actorDept = "";
					if (actor !== "boss") {
						const verdict = authorize(disk, { from: actor, action: "dept" });
						if (!verdict.ok) throw new Error(verdict.reason ?? "no permission to move members");
						const actorMember = disk.members[actor];
						actorDept = actorMember ? departmentOf(actorMember) : "";
						if (!actorDept) throw new Error("Cannot find your department; cannot move members");
						if (toDirect) throw new Error("A manager cannot move members out of its department tree (only boss can make a member boss-direct)");
					}
					const targetDept = toDirect ? undefined : departmentBy(disk, rawTarget);
					if (!toDirect && !targetDept) {
						throw new Error(`No department "${rawTarget}"`);
					}
					if (actor !== "boss" && targetDept && !isSameOrDirectChildDepartment(disk, targetDept.name, actorDept)) {
						throw new Error(`A manager can only move members between "${actorDept}" and its direct sub-departments (target "${targetDept.name}" is out of range)`);
					}
					targetName = targetDept ? targetDept.name : "";
					const seen = new Set<string>();
					const targets: Member[] = [];
					for (const token of tokens) {
						const member = locate(disk, token);
						if (!member) throw new Error(`No member "${token}"`);
						if (member.name === "boss" || member.role === "boss") throw new Error("boss cannot be moved");
						if (seen.has(member.name)) continue;
						if (actor !== "boss") {
							if (member.name === actor) throw new Error("You cannot move yourself");
							if (member.role === "manager") {
								throw new Error(`"${member.codename}" is a department manager; use dept(action="lead") to replace the manager`);
							}
							const curDept = departmentOf(member);
							if (!curDept || !isSameOrDirectChildDepartment(disk, curDept, actorDept)) {
								throw new Error(`"${member.codename}" is not under "${actorDept}" or its direct sub-departments; cannot move`);
							}
						}
						seen.add(member.name);
						targets.push(member);
					}
					for (const member of targets) {
						const curDept = departmentOf(member);
						const prevDeptRec = curDept ? departmentBy(disk, curDept) : undefined;
						const wasDeptHead = Boolean(prevDeptRec && prevDeptRec.manager === member.name);
						if (toDirect) {
							if (!curDept) continue;
							moveMemberToDirect(disk, member);
							if (wasDeptHead) vacatedManagers.push({ department: curDept, manager: member.name });
							moved.push(member.name);
						} else if (targetDept) {
							if (curDept === targetDept.name) continue;
							moveInto(disk, targetDept, member, member.role === "manager" ? "worker" : undefined);
							if (wasDeptHead) vacatedManagers.push({ department: curDept, manager: member.name });
							moved.push(member.name);
						}
					}
					targetManager = targetDept?.manager ?? "";
				},
				(disk) => {
					if (!toDirect && targetName && targetManager && moved.length > 0) {
						const vacatedManagerSet = new Set(vacatedManagers.map(({ manager: m }) => m));
						this.transferIncomingMemberTasks(
							disk,
							targetName,
							targetManager,
							moved,
							actor,
							vacatedManagerSet,
							transferredToNew,
						);
					}
				},
			);
			if (moved.length === 0) {
				return { ok: true, message: "Selected members are already in the target affiliation; nothing to do.", messageZh: "所选成员已在目标归属中，无需调整。", moved: [] };
			}
			// Transfer persisted: migrate the member's usage bucket if still running (or reported and awaiting settlement) to the new department.
			// The bucket's `meta.department` is a snapshot from task activation; without migration, settlement writes consumption to the old department in metrics.jsonl.
			for (const name of moved) {
				this.host.usageTracker.reassignDepartment(name, this.host.team.members[name]?.department ?? "");
			}
			const drainedTransferred = targetName
				? this.drainTransferredFollowUpsAndBarriers(targetName, transferredToNew, actor)
				: 0;
			for (const vacated of vacatedManagers) {
				this.host.handoverWaitBarrier(vacated.manager, vacated.department);
				this.drainManagerFollowUpsToHandover(vacated.manager, vacated.department);
				try {
					vacateDepartment(this.host.paths, vacated.department, vacated.manager);
				} catch {
					// A failing vacancy registration in the handover book does not block the already effective transfer.
				}
			}
			const targetMgrCodename = targetManager ? this.host.codenameOf(targetManager) : "";
			const { warnings } = await this.syncRestructuredMembers(
				moved,
				(member) => {
					if (!targetName) return "You are back to boss direct (no department)";
					const memberTasks = transferredToNew.filter((item) => item.target === member.name).map((item) => item.taskId);
					const memberTaskNote =
						memberTasks.length > 0 && targetMgrCodename
							? `; your open task(s) ${memberTasks.join(", ")} have been handed over to manager ${targetMgrCodename} for acceptance and closure; report progress and submit results to the new manager from now on`
							: "";
					return `You have been moved into department "${targetName}"${memberTaskNote}`;
				},
				beforeRoles,
			);
			if (transferredToNew.length > 0 && targetName && targetManager) {
				await this.host.syncMemberContext(targetManager, true).catch(() => {});
				const mgrNotice = `[steward] Org change notice: members moved into department "${targetName}"${this.formatTransferredNoticeForManager(transferredToNew)}。`;
				if (typeof this.host.pool.say === "function") {
					await this.host.pool.say(targetManager, mgrNotice, { spawn: false }).catch(() => {});
				}
				if (drainedTransferred > 0) {
					await this.deliverHandover(targetName);
				}
			}
			if (transferErr) {
				warnings.push(`(member move task hand-over not fully persisted: ${transferErr.message})`);
			}
			await this.refreshSubordinateBindings(
				this.changedBindingNames(vacatedManagers.map(({ department }) => department), beforeBindings, moved),
			);
			if (actor !== "boss") this.host.markBossExternalStateChange();
			this.host.onChange();
			const who = moved.map((n) => `${this.host.codenameOf(n)}(${n})`).join(", ");
			const whoZh = moved.map((n) => `${this.host.codenameOf(n)}(${n})`).join("、");
			const dest = targetName ? `department "${targetName}"` : "boss direct";
			const destZh = targetName ? `部门「${targetName}」` : "直属 boss";
			const transferNote =
				transferredToNew.length > 0
					? `Handed over ${transferredToNew.length} open task(s) to the manager for closure (${transferredToNew.map((t) => t.taskId).join(", ")}).`
					: "";
			const zhTransferNote =
				transferredToNew.length > 0
					? `已将 ${transferredToNew.length} 条未结单工单移交给部长收口（${transferredToNew.map((t) => t.taskId).join("、")}）。`
					: "";
			return {
				ok: true,
				message: `Moved ${who} to ${dest}. ${transferNote}${warnings.join("")}`,
				messageZh: `已将 ${whoZh} 调至 ${destZh}。${zhTransferNote}${warnings.join("")}`,
				moved,
			};
		} catch (error) {
			return { ok: false, message: (error as Error).message };
		}
	}

	async appointManager(
		department: string,
		manager: string,
		options: { actor?: string } = {},
	): Promise<{ ok: boolean; message: string; messageZh?: string }> {
		this.host.reload();
		try {
			const paths = this.host.paths;
			const actor = options.actor ?? "boss";
			let deptName = "";
			let deptManager = "";
			let previous: string | undefined;
			const transferredToNew: string[] = [];
			const vacatedDepartments: Array<{ department: string; manager: string }> = [];
			const transferredToSuperior: Array<{ taskId: string; to: string }> = [];
			let beforeBindings = new Map<string, string>();
			let beforeRoles = new Map<string, string>();
			// Same as department creation: replacing the manager must also run inside the lock against the latest roster, otherwise the old and new roles get overwritten in reverse by a stale merge.
			const transferErr = this.commitRosterChange(
				(disk) => {
					beforeBindings = this.teamBindingMap(disk);
					beforeRoles = this.teamRoleMap(disk);
					if (actor !== "boss") {
						const verdict = authorize(disk, { from: actor, action: "dept" });
						if (!verdict.ok) throw new Error(verdict.reason ?? "no permission to appoint managers");
						const actorMember = disk.members[actor];
						const actorDept = actorMember ? departmentOf(actorMember) : "";
						const targetDept = departmentBy(disk, department);
						if (!targetDept) throw new Error(`No department "${department || "(empty)"}"`);
						const canAppointTarget = Boolean(
							actorDept &&
								(parentOf(disk, targetDept.name) === actorDept || actingSuperiorOfDepartment(disk, targetDept.name) === actor),
						);
						if (!canAppointTarget) {
							throw new Error(`A manager can only appoint managers for "${actorDept}" direct or acting-managed sub-departments ("${targetDept.name}" is out of your scope)`);
						}
						const cand = locate(disk, manager);
						if (!cand) throw new Error(`No member "${manager}"`);
						if (cand.name === actor) throw new Error("You cannot appoint yourself as a sub-department manager");
						const candDept = departmentOf(cand);
						const candAllowed =
							candDept === actorDept ||
							candDept === targetDept.name ||
							Boolean(candDept && actingSuperiorOfDepartment(disk, candDept) === actor);
						if (!candAllowed) {
							throw new Error(`Managers can only be appointed from members of "${actorDept}", "${targetDept.name}", or acting-managed sub-departments (${cand.codename} is out of range)`);
						}
						if (cand.role === "manager" && candDept !== targetDept.name) {
							throw new Error(`"${cand.codename}" is already another department manager and cannot be cross-appointed by a manager`);
						}
					}
					const resolvedManager = locate(disk, manager)?.name ?? manager;
					const sourceMember = disk.members[resolvedManager];
					const sourceDept = sourceMember ? departmentOf(sourceMember) : "";
					const sourceOldDept = sourceDept ? departmentBy(disk, sourceDept) : undefined;
					if (sourceOldDept && sourceOldDept.manager === resolvedManager && sourceOldDept.name !== department) {
						vacatedDepartments.push({ department: sourceOldDept.name, manager: resolvedManager });
					}
					const result = appointManager(disk, paths, department, resolvedManager);
					deptName = result.dept.name;
					deptManager = result.dept.manager;
					previous = result.previous;
				},
				(disk) => {
					this.transferDepartmentTasks(disk, deptName, deptManager, previous, transferredToNew, transferredToSuperior);
				},
			);
			const affected = [deptManager, previous].filter((name): name is string => Boolean(name));
			const transferNoticeForNew =
				transferredToNew.length > 0
					? `, and has taken over ${transferredToNew.length} open task(s) of this department (${transferredToNew.join(", ")}); use get_task to view them and own acceptance/rework/closure`
					: "";
			const { warnings, rebindFailed } = await this.syncRestructuredMembers(
				affected,
				(member) =>
					member.name === deptManager
						? `You have been appointed manager of department "${deptName}"${transferNoticeForNew}`
						: `Department "${deptName}" has a new manager; your role has been adjusted to ${roleLabel(member.role, "en")}`,
				beforeRoles,
			);
			const subordinateNames = this.changedBindingNames(
				[deptName, ...vacatedDepartments.map(({ department }) => department)],
				beforeBindings,
				[deptManager, previous],
			);
			await this.refreshSubordinateBindings(subordinateNames);
			if (transferErr) {
				warnings.push(`(manager transfer task hand-over not fully persisted: ${transferErr.message})`);
			}
			// Skip replay only when the new manager's own rebind fails; hints produced while the old manager is still running must never keep the new manager from receiving the handover book!
			const delivered = rebindFailed.has(deptManager) ? 0 : await this.deliverHandover(deptName);
			const summary = this.handoverSummary(deptName, delivered);
			const transferParts: string[] = [];
			const transferPartsZh: string[] = [];
			if (transferredToNew.length > 0) {
				transferParts.push(`Handed over ${transferredToNew.length} open task(s) to the new manager (${transferredToNew.join(", ")}).`);
				transferPartsZh.push(`已过户 ${transferredToNew.length} 条未结单工单给新部长（${transferredToNew.join("、")}）。`);
			}
			if (transferredToSuperior.length > 0) {
				transferParts.push(
					`New manager's own ${transferredToSuperior.length} task(s) from the former department were moved to the superior for acceptance (${transferredToSuperior.map((x) => `${x.taskId}→${x.to}`).join(", ")}).`,
				);
				transferPartsZh.push(
					`新部长本人名下 ${transferredToSuperior.length} 条原部门工单已转归上级验收（${transferredToSuperior.map((x) => `${x.taskId}→${x.to}`).join("、")}）。`,
				);
			}
			if (actor !== "boss") this.host.markBossExternalStateChange();
			this.host.onChange();
			return {
				ok: true,
				message: `Manager of "${deptName}" is now ${this.host.codenameOf(deptManager)}(${deptManager}).${transferParts.join("")}${warnings.join("")}${summary}`,
				messageZh: `「${deptName}」的部长已换成 ${this.host.codenameOf(deptManager)}(${deptManager})。${transferPartsZh.join("")}${warnings.join("")}${summary}`,
			};
		} catch (error) {
			return { ok: false, message: (error as Error).message };
		}
	}

	/**
	 * After replacing or filling in a department manager, atomically transfer to the new manager the unfinished tasks the former manager (including the one who left before the vacancy) assigned by office:
	 * - Regular subordinate tasks: transfer to the new manager (update assigner / assignerLabel / assignerGeneration and the in-memory pending);
	 * - Tasks whose target is exactly the new manager: to avoid self-acceptance, auto-transfer to the nearest incumbent ancestor manager (or to boss if none);
	 * - A demoted former manager holding a `wait(mode="all")` barrier buffer is released and merged into the department handover book; the following `deliverHandover` replays it to the new manager at once.
	 */
	private transferDepartmentTasks(
		disk: Team,
		deptName: string,
		newManagerName: string,
		previousManager: string | undefined,
		transferredToNew: string[],
		transferredToSuperior: Array<{ taskId: string; to: string }>,
	): void {
		const newMgr = disk.members[newManagerName];
		if (!newMgr) return;
		const newMgrGen = newMgr.generation ?? 1;
		const fallbackAncestor = ancestorManagersOf(disk, newMgr).find((item) => item.manager);
		const fallbackAssigner = fallbackAncestor?.manager?.name ?? "boss";
		const fallbackLabel = fallbackAncestor?.manager?.codename ?? "boss";
		const fallbackDept = fallbackAncestor?.department;
		const fallbackGen = fallbackAncestor?.manager?.generation;

		this.host.mutateAssignedTasks((tasks, markDirty) => {
			// First collect the parent task IDs referenced by this department's child tasks, for use below to detect idle upper-department container tasks held by the former manager.
			const deptParentTaskIds = new Set<string>();
			for (const rec of tasks.values()) {
				if (rec.assignerDepartment === deptName && rec.parentTaskId) {
					deptParentTaskIds.add(rec.parentTaskId);
				}
			}
			for (const rec of tasks.values()) {
				if (
					previousManager &&
					previousManager !== newManagerName &&
					rec.target === previousManager &&
					rec.state === "active" &&
					!this.host.pending.has(rec.taskId) &&
					deptParentTaskIds.has(rec.taskId)
				) {
					rec.target = newManagerName;
					rec.generation = newMgrGen;
					transferredToNew.push(rec.taskId);
					markDirty();
					continue;
				}
				if (rec.assignerDepartment !== deptName) continue;
				if (rec.assigner === "boss" || rec.assigner === "user" || rec.assigner === newManagerName) continue;
				if (rec.target === newManagerName) {
					rec.assigner = fallbackAssigner;
					rec.assignerLabel = fallbackLabel;
					if (fallbackDept !== undefined) rec.assignerDepartment = fallbackDept;
					else delete rec.assignerDepartment;
					if (fallbackGen !== undefined) rec.assignerGeneration = fallbackGen;
					else delete rec.assignerGeneration;
					if (rec.run) rec.run.sender = fallbackLabel;
					this.host.rebindPendingAssigner(rec.taskId, {
						assigner: fallbackAssigner === "boss" ? undefined : fallbackAssigner,
						sender: fallbackLabel,
						assignerDepartment: fallbackDept,
						assignerGeneration: fallbackGen,
					});
					transferredToSuperior.push({ taskId: rec.taskId, to: fallbackLabel });
					markDirty();
					continue;
				}
				rec.assigner = newManagerName;
				rec.assignerLabel = newMgr.codename;
				rec.assignerGeneration = newMgrGen;
				if (rec.run) rec.run.sender = newMgr.codename;
				this.host.rebindPendingAssigner(rec.taskId, {
					assigner: newManagerName,
					sender: newMgr.codename,
					assignerDepartment: deptName,
					assignerGeneration: newMgrGen,
				});
				transferredToNew.push(rec.taskId);
				markDirty();
			}
		}, { strict: true });

		if (previousManager && previousManager !== newManagerName) {
			if (this.host.waitBarriers.has(previousManager)) {
				const released = this.host.waitBarriers.release(previousManager, "interrupted");
				if (released && released.collected.length > 0) {
					for (const buffered of released.collected) {
						try {
							pushHandover(this.host.paths, deptName, {
								kind: "receipt",
								from: buffered.from ?? "?",
								to: previousManager,
								...(buffered.taskId ? { taskId: buffered.taskId } : {}),
								text: buffered.text,
							});
						} catch {
							// A failing handover-book write does not block the manager-replacement commit.
						}
					}
				}
			}
			this.drainManagerFollowUpsToHandover(previousManager, deptName);
		}
	}

	/**
	 * After creating a department or moving members into one that has an incumbent manager, transfer directly to the target department manager the unfinished tasks
	 * that the initiator of this operation (or the former department manager departing in the same batch) assigned to the new members:
	 * - Tasks in the new manager's own name are never transferred to itself (keep acceptance by the original superior);
	 * - User-direct (`/steward focus`) tasks stay as they are, never hijacked;
	 * - Tasks originally assigned by the target manager update `assignerDepartment` in sync, so report routing is not misjudged as the old department's predecessor.
	 */
	private transferIncomingMemberTasks(
		disk: Team,
		deptName: string,
		targetManagerName: string,
		movedNames: readonly string[],
		actor: string,
		vacatedManagers: ReadonlySet<string>,
		transferredToNew: Array<{
			taskId: string;
			target: string;
			state: UnifiedTaskRecord["state"];
			previousAssigner: string;
		}>,
	): void {
		if (!deptName || !targetManagerName || movedNames.length === 0) return;
		const newMgr = disk.members[targetManagerName];
		if (!newMgr || newMgr.role !== "manager" || departmentOf(newMgr) !== deptName) return;
		const newMgrGen = newMgr.generation ?? 1;
		const movedSet = new Set(movedNames);

		this.host.mutateAssignedTasks((tasks, markDirty) => {
			for (const rec of tasks.values()) {
				if (!movedSet.has(rec.target) || rec.target === targetManagerName) continue;
				const isUserDirect = isUserDirectDispatch(rec);
				if (isUserDirect) continue;
				if (rec.assigner === targetManagerName) {
					const changed =
						rec.assignerDepartment !== deptName ||
						rec.assignerLabel !== newMgr.codename ||
						rec.assignerGeneration !== newMgrGen ||
						(rec.run !== undefined && rec.run.sender !== newMgr.codename);
					if (changed) {
						rec.assignerLabel = newMgr.codename;
						rec.assignerDepartment = deptName;
						rec.assignerGeneration = newMgrGen;
						if (rec.run) rec.run.sender = newMgr.codename;
						this.host.rebindPendingAssigner(rec.taskId, {
							assigner: targetManagerName,
							sender: newMgr.codename,
							assignerDepartment: deptName,
							assignerGeneration: newMgrGen,
						});
						markDirty();
					}
					continue;
				}
				if (rec.assigner !== actor && !vacatedManagers.has(rec.assigner)) continue;
				const previousAssigner = rec.assigner;
				rec.assigner = targetManagerName;
				rec.assignerLabel = newMgr.codename;
				rec.assignerDepartment = deptName;
				rec.assignerGeneration = newMgrGen;
				if (rec.run) rec.run.sender = newMgr.codename;
				this.host.rebindPendingAssigner(rec.taskId, {
					assigner: targetManagerName,
					sender: newMgr.codename,
					assignerDepartment: deptName,
					assignerGeneration: newMgrGen,
				});
				transferredToNew.push({
					taskId: rec.taskId,
					target: rec.target,
					state: rec.state,
					previousAssigner,
				});
				markDirty();
			}
		}, { strict: true });
	}

	/**
	 * After department creation/transfer hands unfinished tasks to the target department manager:
	 * 1. Move undelivered buffered receipts for the transferred tasks in the old assigner's `followUpBatcher` into the target department's handover book;
	 * 2. Settle entries in the old assigner's `waitBarriers` that watch this batch of transferred tasks, so the old barrier does not idle forever on receipts that no longer come back to it.
	 */
	private drainTransferredFollowUpsAndBarriers(
		deptName: string,
		transferred: ReadonlyArray<{ taskId: string; previousAssigner: string }>,
		skipWakeOwner?: string,
	): number {
		if (transferred.length === 0) return 0;
		const transferredIds = new Set(transferred.map((item) => item.taskId));
		const previousOwners = new Set(transferred.map((item) => item.previousAssigner));
		let drained = 0;
		for (const owner of previousOwners) {
			const flushed = this.host.followUpBatcher.flush(owner);
			if (!flushed) continue;
			const keep: typeof flushed.items = [];
			for (const entry of flushed.items) {
				if (entry.taskId && transferredIds.has(entry.taskId)) {
					try {
						pushHandover(this.host.paths, deptName, {
							kind: entry.kind ?? "receipt",
							from: entry.from ?? "?",
							to: owner,
							taskId: entry.taskId,
							text: entry.text,
						});
						drained += 1;
					} catch {
						keep.push(entry);
					}
				} else {
					keep.push(entry);
				}
			}
			for (const item of keep) {
				this.host.followUpBatcher.enqueue(owner, item, { allowSteer: false });
			}
		}
		for (const entry of this.host.waitBarriers.settle(transferredIds, "transferred")) {
			if (skipWakeOwner && entry.owner === skipWakeOwner) {
				const isWaiting =
					entry.owner === "boss"
						? this.host.bossState === "waiting"
						: this.host.tracker.get(entry.owner)?.state === "waiting";
				if (!isWaiting) continue;
			}
			if (entry.owner === "boss") {
				this.host.announceToBoss(entry.text, false);
			} else {
				const dept = this.host.team.members[entry.owner]?.department;
				this.host.deliverMemberDirect(entry.owner, entry.text, { department: dept });
			}
		}
		return drained;
	}

	/** Formats the handover description for the target manager (with the pending-acceptance mark and a note for isolated worktrees already opened before the department creation). */
	private formatTransferredNoticeForManager(
		transferred: ReadonlyArray<{ taskId: string; state: UnifiedTaskRecord["state"] }>,
	): string {
		if (transferred.length === 0) return "";
		const items = transferred.map((item) => (item.state === "pending_review" ? `${item.taskId}(pending review)` : item.taskId));
		const wtTasks = transferred.filter((item) => Boolean(this.host.worktreeOf(item.taskId))).map((item) => item.taskId);
		const wtHint =
			wtTasks.length > 0
				? `(${wtTasks.join(", ")} of them are isolated worktrees opened before the move; use worktree show to inspect and own acceptance/rework/closure, while the final merge stays with the original baseline owner)`
				: "";
		return `, and has taken over ${transferred.length} open task(s) from the moved-in members (${items.join(", ")}); use get_task to view them and own acceptance/rework/closure${wtHint}`;
	}

	private handoverSummary(department: string, delivered: number): string {
		const remaining = readHandover(this.host.paths, department).length;
		return `${delivered ? `Handed over ${delivered} item(s). ` : ""}${remaining ? `${remaining} item(s) still pending handover.` : ""}`;
	}

	private handoverManager(department: string): Member | undefined {
		const team = this.host.reload();
		const name = team.departments.find((dept) => dept.name === department)?.manager;
		return name && !this.host.stoppingMembers.has(name) ? team.members[name] : undefined;
	}

	/**
	 * Before shutdown, persist undelivered buffered follow-ups, **storage only, triggering no delivery**.
	 *
	 * Boundary: this only works on the "storage" side — it does not call `queueHandover` (which starts with `if (closing || stopped) return`,
	 * always a no-op during shutdown) or `announceToBoss` / `emitViz` / `deliverHandover` (nobody may be woken once the gate is closed).
	 * Replay is left to the incumbent manager's `deliverHandover` at the next startup.
	 */
	preserveFollowUps(): void {
		// Reentrancy guard: a second call after `stop()` must not persist twice.
		if (this.followUpsPreserved) return;
		this.followUpsPreserved = true;
		const book = (() => {
			try {
				return loadHandover(this.host.paths);
			} catch {
				return undefined;
			}
		})();
		// Steer batches go through the same storage path: an idle manager's urgent message lives there while the coalesce timer runs,
		// and the timer dies with the runtime, so a steer left out here would be lost on shutdown / reload / team switch.
		const owners = new Set([...this.host.followUpBatcher.owners(), ...this.host.steerBatcher.owners()]);
		for (const owner of owners) {
			const steers = this.host.steerBatcher.take(owner);
			const followUps = this.host.followUpBatcher.take(owner);
			if (steers.length === 0 && followUps.length === 0) continue;
			// Boss buffers have a dedicated channel (cwd + sessionId exact match for reload handoff) and are not persisted here.
			if (owner === "boss") {
				for (const item of steers) this.host.steerBatcher.enqueue(owner, item);
				for (const item of followUps) this.host.followUpBatcher.enqueue(owner, item);
				continue;
			}
			const items = [...steers, ...followUps];
			const department = this.host.team.members[owner]?.department
				|| items[0]?.department
				|| (book ? departmentOfVacated(book, owner) : undefined);
			// Persist only real departments: members directly under boss / historical aliases like `general` have no handover book to write,
			// and writing there only creates a black hole nobody ever replays.
			if (!department || LEGACY_DIRECT_NAMES.has(department)) continue;
			for (const item of items) {
				const entry = {
					kind: item.kind ?? "receipt",
					from: item.from ?? "?",
					to: owner,
					...(item.taskId ? { taskId: item.taskId } : {}),
					text: item.text,
					...(item.receiptVersion !== undefined ? { receiptVersion: item.receiptVersion } : {}),
					...(item.receiptsDone?.length ? { receiptsDone: [...item.receiptsDone] } : {}),
				};
				try {
					pushHandover(this.host.paths, department, entry);
					// The book is durable now, so the versioned markers this receipt carried are settled exactly here (once per item, never before the write).
					this.host.settleReceiptMarkers?.([item]);
				} catch (error) {
					// A failed write keeps the marker set and hands the item back to its buffer, so nothing is silently dropped if the process survives.
					this.host.steerBatcher.enqueue(owner, item);
					this.host.onWarning(`failed to save pending handover messages of "${department}" while stopping: ${(error as Error).message}`);
				}
			}
		}
	}

	/** Versioned receipt markers carried by a handover item (its own version plus the aggregated batch pairs); they settle after the ack, never before. */
	private handoverReceiptMarkers(item: HandoverItem): QueuedFollowUp[] {
		const markers: QueuedFollowUp[] = [];
		if (item.taskId && item.receiptVersion !== undefined) {
			markers.push({ text: item.text, taskId: item.taskId, receiptVersion: item.receiptVersion });
		}
		for (const done of item.receiptsDone ?? []) {
			markers.push({ text: item.text, taskId: done.taskId, receiptVersion: done.version });
		}
		return markers;
	}

	/** Task ids waiting in the durable handover book: their delivery settles the versioned markers by itself, so a startup recovery must skip them. */
	handoverTaskIds(): ReadonlySet<string> {
		const ids = new Set<string>();
		for (const inbox of Object.values(loadHandover(this.host.paths).departments)) {
			for (const item of inbox.items) {
				if (item.taskId) ids.add(item.taskId);
			}
		}
		return ids;
	}

	replayHandovers(): void {
		let entries: ReturnType<RosterController["handoverBacklog"]>;
		try {
			entries = this.handoverBacklog();
		} catch (error) {
			this.host.onWarning(`handover book unreadable; original file kept: ${(error as Error).message}`);
			return;
		}
		for (const { department, count } of entries) {
			if (count > 0) void this.deliverHandover(department);
		}
	}

	deliverHandover(department: string): Promise<number> {
		const current = this.host.sendingHandovers.get(department);
		if (current) return current;
		const deliver = async () => {
			let delivered = 0;
			while (!this.host.stopped && !this.host.closing) {
				let item: HandoverItem | undefined;
				try {
					[item] = readHandover(this.host.paths, department);
				} catch (error) {
					this.host.onWarning(`handover book unreadable; original file kept: ${(error as Error).message}`);
					break;
				}
				if (!item) break;
				const manager = this.handoverManager(department);
				if (!manager) break;
				try {
					if (this.host.pausedTarget(manager.name)) break;
					if (item.guard) {
						this.host.reloadAssignedTasks();
						if (this.host.taskStore.readFault === undefined && !isNotificationStillValid(item.guard, this.host.assignedTasks)) {
							if (!acknowledgeHandover(this.host.paths, department, item.id)) break;
							const markers = this.handoverReceiptMarkers(item);
							if (markers.length > 0) this.host.settleReceiptMarkers?.(markers);
							continue;
						}
					}
					await this.host.pool.insert(manager.name, renderHandover(item), `${department}:${item.id}`);
					const stillCurrent = this.handoverManager(department);
					if (this.host.stopped || this.host.closing) break;
					if (stillCurrent?.name !== manager.name || stillCurrent.generation !== manager.generation) continue;
					if (!acknowledgeHandover(this.host.paths, department, item.id)) break;
					// The book item is gone and the receipt really landed in the manager's session: only now do its versioned markers settle (a crash between
					// `insert` and this ack leaves the item in the book, whose replay settles them instead — never silently lost).
					const markers = this.handoverReceiptMarkers(item);
					if (markers.length > 0) this.host.settleReceiptMarkers?.(markers);
					this.host.emitViz({
						kind: "message",
						from: `dept:${department}`,
						fromLabel: `${department} inbox`,
						to: manager.name,
						toLabel: manager.codename,
						messageKind: "handover",
						taskId: item.taskId,
						department,
						summary: item.text,
					});
					delivered += 1;
				} catch {
					break;
				}
			}
			if (delivered) this.host.onChange();
			return delivered;
		};
		const running = Promise.resolve().then(deliver).finally(() => this.host.sendingHandovers.delete(department));
		this.host.sendingHandovers.set(department, running);
		return running;
	}

	handoverBacklog(): Array<{ department: string; count: number; vacated: string[] }> {
		return handoverBacklog(this.host.paths).filter((entry) =>
			entry.count > 0 || this.host.team.departments.some((dept) => dept.name === entry.department && !dept.manager),
		);
	}

	/**
	 * Persist one handover item. The return value reports whether it really landed in the durable handover book (`false` = no department, or the write fell back
	 * to boss after closing/failure): callers settle a durable receipt marker only on `true`.
	 */
	queueHandover(
		department: string | undefined,
		item: Omit<HandoverItem, "id" | "at">,
		options?: { silent?: boolean },
	): boolean {
		if (this.host.closing || this.host.stopped) return false;
		const silent = options?.silent === true;
		let saved: ReturnType<typeof pushHandover>;
		try {
			saved = department ? pushHandover(this.host.paths, department, item) : undefined;
		} catch (error) {
			if (silent) {
				this.host.restoreReplayedBoss([
					{ text: item.text, kind: item.kind, from: item.from, taskId: item.taskId, department },
				]);
				return false;
			}
			this.host.announceToBoss(`${item.text}\n\n[handover] The handover box of "${department}" is temporarily unavailable (${(error as Error).message}); this message is passed to you first.`);
			return false;
		}
		if (silent) {
			// Silent storage while paused or switching teams: never wake boss (prevents cross-team leakage), and never `deliverHandover` immediately to a manager being paused.
			if (!saved) {
				this.host.restoreReplayedBoss([
					{ text: item.text, kind: item.kind, from: item.from, taskId: item.taskId, department },
				]);
			}
			return Boolean(saved);
		}
		this.host.emitViz({
			kind: "message",
			from: "system",
			to: "boss",
			messageKind: "system",
			department,
			summary: saved
				? `handover stored "${department}" (${saved.id}): ${item.from}`
				: `recipient unavailable; handover fallback to boss: ${item.from}`,
		});
		const actingSuperior = department && saved ? actingSuperiorOfDepartment(this.host.team, department) : undefined;
		const bossHint = actingSuperior === "boss" ? " (while vacant you can appoint a new manager via dept(lead), or handle it directly)" : "";
		this.host.announceToBoss(saved
			? `${item.text}\n\n[handover] Message saved to "${department}" (${saved.id}) and will be delivered to the current manager${bossHint}.`
			: `${item.text}\n\n[handover] Recipient currently unavailable; this message is passed to you.`);
		if (
			department &&
			saved &&
			actingSuperior &&
			actingSuperior !== "boss" &&
			!this.host.stoppingMembers.has(actingSuperior) &&
			!this.host.pausedTarget(actingSuperior) &&
			this.host.team.members[actingSuperior]
		) {
			const notice = `[vacant-department handover reminder · "${department}"] Sub-department "${department}" currently has no manager; a message from ${item.from}${item.taskId ? ` (task ${item.taskId})` : ""} was received and stored in the handover book (${saved.id}). As acting supervisor you can appoint a new manager via dept({ action: "lead", department: "${department}", manager }), or handle it yourself with get_task / finish_task / rework_task.\n${item.text}`;
			void this.host.pool.insert(actingSuperior, notice).catch(() => {});
		}
		if (department && saved) void this.deliverHandover(department);
		return Boolean(saved);
	}

	async hire(
		inputs: HireInput[],
		applicant?: HireApplicant,
		options?: { notifyDirectSpan?: boolean; nonBlockingApproval?: boolean },
	): Promise<HireResult> {
		let staged: HireResult | HireRequest;
		try {
			staged = withStateLock(this.host.paths, () => this.stageHire(inputs, applicant));
		} catch (error) {
			return { ok: false, status: "error", message: (error as Error).message, members: [] };
		}
		if ("ok" in staged) return this.publishHireResult(staged, applicant, options);
		this.host.onChange();
		const pendingResult: HireResult = {
			ok: false,
			status: "pending",
			requestId: staged.id,
			message: `Hire request submitted, waiting for user approval (request ID ${staged.id}). Saved at ${this.host.paths.approval}; reopen the approval box with /steward status; the result comes back to your session once the user decides.`,
			members: [],
		};
		if (options?.nonBlockingApproval) {
			void this.reviewHireApproval(staged.id, options)
				.then((decided) => {
					if (decided && applicant) {
						void this.host.replyToManager(applicant, decided.message);
					}
				})
				.catch(() => {});
			return pendingResult;
		}
		return (await this.reviewHireApproval(staged.id, options)) ?? pendingResult;
	}

	private resolveCloneSource(rawCloneFrom: string | undefined, applicant?: HireApplicant): string | undefined {
		const raw = rawCloneFrom?.trim();
		if (!raw) return undefined;
		const lower = raw.toLowerCase();
		if (!applicant) {
			if (lower === "boss" || lower === "self" || lower === "me") return "boss";
			const source = locate(this.host.team, raw);
			if (!source) {
				throw new Error(`Clone source "${raw}" does not exist or is not on the roster (cloneFrom must be "boss" or an active member)`);
			}
			return source.name;
		}
		if (lower === "self" || lower === "me" || raw === applicant.name) {
			const selfMember = this.host.team.members[applicant.name];
			if (!selfMember) throw new Error(`Clone source "${applicant.name}" does not exist or has left`);
			return selfMember.name;
		}
		if (lower === "boss") {
			throw new Error("Rejected: a manager can only clone itself or active members of its own/direct sub-departments, not boss");
		}
		const source = locate(this.host.team, raw);
		if (!source) {
			throw new Error(`Clone source "${raw}" does not exist or is not on the roster`);
		}
		const sourceDept = departmentOf(source);
		const inScope = Boolean(
			sourceDept &&
			(sourceDept === applicant.department ||
				departmentAncestors(this.host.team, sourceDept).some((anc) => anc.name === applicant.department)),
		);
		if (!inScope) {
			throw new Error(`Rejected: a manager can only clone itself or active members of its own/direct sub-departments (${source.codename} is not under "${applicant.department}")`);
		}
		return source.name;
	}

	private stageHire(inputs: HireInput[], applicant?: HireApplicant): HireResult | HireRequest {
		if (this.host.stopped) return { ok: false, status: "error", message: "steward is closed", members: [] };
		this.host.reload();
		if (inputs.length === 0) return { ok: false, status: "error", message: "hire needs at least one member", members: [] };
		const existing = this.host.pendingHireBlock();
		if (existing) return { ok: false, status: "error", message: existing, members: [] };

		let pending: HireRequestMember[];
		try {
			pending = inputs.map((input) => {
				const cloneFrom = this.resolveCloneSource(input.cloneFrom, applicant);
				const cloneFocus = input.cloneFocus?.trim() ? input.cloneFocus.trim().slice(0, 300) : undefined;
				const parentDepartment = input.parentDepartment?.trim() || undefined;
				return {
					...input,
					role: input.role ?? ("worker" as const),
					department: (input.department ?? "").trim(),
					...(parentDepartment ? { parentDepartment } : { parentDepartment: undefined }),
					...(cloneFrom ? { cloneFrom } : { cloneFrom: undefined }),
					...(cloneFocus ? { cloneFocus } : { cloneFocus: undefined }),
					...(input.temporary === true ? { temporary: true } : { temporary: undefined }),
					...(typeof input.departmentTemporary === "boolean" ? { departmentTemporary: input.departmentTemporary } : { departmentTemporary: undefined }),
				};
			});
			validateHireMembers(this.host.team, this.host.paths, pending);
		} catch (error) {
			return { ok: false, status: "error", message: (error as Error).message, members: [] };
		}

		const permission = applicant && this.managedHireBlock(applicant, pending);
		if (permission) return { ok: false, status: "error", message: permission, members: [] };

		const guard = checkDepartments(this.host.team, pending, { maxDepth: this.host.config.maxDepartmentDepth });
		if (!guard.ok) return { ok: false, status: "error", message: guard.reason, members: [] };

		const temporaryCount = pending.filter((p) => p.temporary === true).length;
		const verdict = evaluateHire(this.host.team, this.host.config, pending.length, { temporaryCount });
		if (!verdict.allowed) return { ok: false, status: "error", message: `hire refused: ${verdict.reason}`, members: [] };

		if (!verdict.needsApproval) {
			this.host.lastApproval = {
				kind: "hire",
				member: pending.map((p) => p.name).join(", "),
				batch: pending.map((p) => p.name),
				requestedAt: Date.now(),
				outcome: "auto-approved",
				detail: verdict.reason,
			};
			return this.admit(pending, verdict.reason);
		}

		return this.raiseRequest(pending, verdict.reason, applicant);
	}

	async reviewHireApproval(
		requestId?: string,
		options?: { notifyDirectSpan?: boolean },
	): Promise<HireResult | undefined> {
		const request = this.pendingApproval();
		const prompt = this.host.options.requestHireApproval;
		if (!request || (requestId && request.id !== requestId) || !prompt || this.host.approvalDialog || this.host.closing || this.host.stopped) {
			return undefined;
		}
		const dialog = new AbortController();
		this.host.approvalDialog = dialog;
		try {
			const decision = await prompt(request, dialog.signal);
			if (decision === undefined || dialog.signal.aborted || this.host.closing) return undefined;
			if (decision) return await this.approveHire(request.id, options);
			const rejected = this.rejectHire("user rejected", request.id);
			return { ...rejected, ok: false, status: rejected.ok ? "rejected" : "error", requestId: request.id, members: [] };
		} finally {
			this.host.approvalDialog = undefined;
		}
	}

	private managedHireBlock(applicant: HireApplicant, members: HireRequestMember[]): string | undefined {
		const member = this.host.team.members[applicant.name];
		if (!member || member.name === "boss" || (member.generation ?? 1) !== applicant.generation) {
			return "Rejected: the original applicant has left or changed identity";
		}
		const verdict = authorize(this.host.team, { from: member.name, action: "hire", department: applicant.department });
		if (!verdict.ok) return verdict.reason ?? "Rejected: the original applicant has no hiring permission";
		for (const entry of members) {
			const targetDept = (entry.department ?? "").trim();
			const parentDept = (entry.parentDepartment ?? "").trim();
			if (targetDept === applicant.department) {
				if (parentDept) {
					return `Rejected: direct hiring in department "${applicant.department}" cannot specify parentDepartment`;
				}
				if (!isStaffRole(entry.role)) {
					return "Rejected: an incumbent manager can only hire worker, reviewer or explorer for its own department";
				}
				continue;
			}
			if (!targetDept) {
				return `Rejected: an incumbent manager can only hire for its own department "${applicant.department}" or direct sub-departments`;
			}
			const existingSub = departmentBy(this.host.team, targetDept);
			if (existingSub) {
				if ((existingSub.parent ?? "") !== applicant.department) {
					return `Rejected: an incumbent manager can only hire for its own department "${applicant.department}" or direct sub-departments ("${targetDept}" is not your direct sub-department)`;
				}
				if (parentDept && parentDept !== applicant.department) {
					return `Rejected: direct sub-department "${targetDept}" must have "${applicant.department}" as its parent`;
				}
				if (!isStaffRole(entry.role) && entry.role !== "manager") {
					return "Rejected: sub-departments can only hire manager, worker, reviewer or explorer";
				}
				continue;
			}
			if (parentDept !== applicant.department) {
				return `Rejected: a sub-department "${targetDept}" created by an incumbent manager must hang under its own department "${applicant.department}"`;
			}
			if (!isStaffRole(entry.role) && entry.role !== "manager") {
				return "Rejected: sub-departments can only hire manager, worker, reviewer or explorer";
			}
		}
		return undefined;
	}

	private raiseRequest(members: HireRequestMember[], reason: string, applicant?: HireApplicant): HireRequest {
		const request: HireRequest = {
			version: 1,
			id: `hire-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`,
			kind: "hire",
			status: "pending",
			requestedAt: Date.now(),
			reason,
			first: isEmptyTeam(Object.keys(this.host.team.members).length),
			members,
			...(applicant ? { applicant } : {}),
		};
		saveApproval(this.host.paths, request);
		this.host.approval = request;
		return request;
	}

	pendingApproval(): HireRequest | undefined {
		this.host.approval = reconcileApproval(this.host.paths, this.host.config);
		return this.host.approval?.status === "pending" ? this.host.approval : undefined;
	}

	async approveHire(requestId?: string, options?: { notifyDirectSpan?: boolean }): Promise<HireResult> {
		let result: HireResult;
		let applicant: HireApplicant | undefined;
		try {
			result = withStateLock(this.host.paths, () => {
				this.host.reload();
				const request = this.pendingApproval();
				if (!request || (requestId && request.id !== requestId)) {
					return { ok: false, status: "error", message: "This hire request is no longer pending; use /steward status to check the latest state.", members: [] };
				}
				applicant = request.applicant;
				const permission = request.applicant && this.managedHireBlock(request.applicant, request.members);
				if (permission) return this.rejectRequest(request, permission);
				const temporaryCount = request.members.filter((m) => m.temporary === true).length;
				const recheck = evaluateHire(this.host.team, this.host.config, request.members.length, { temporaryCount });
				if (!recheck.allowed) return this.rejectRequest(request, recheck.reason);
				return this.admit(request.members, recheck.reason, { ...request, reason: recheck.reason });
			});
		} catch (error) {
			return { ok: false, status: "error", message: (error as Error).message, members: [] };
		}
		return this.publishHireResult(result, applicant, options);
	}

	rejectHire(note = "user rejected", requestId?: string): { ok: boolean; message: string } {
		let result: { ok: boolean; message: string };
		try {
			result = withStateLock(this.host.paths, () => {
				const request = this.pendingApproval();
				if (!request || (requestId && request.id !== requestId)) {
					return { ok: false, message: "This hire request is no longer pending; use /steward status to check the latest state." };
				}
				this.rejectRequest(request, note, "user");
				return { ok: true, message: `Rejected ${request.id}: ${note}. No members from this batch were added.` };
			});
		} catch (error) {
			return { ok: false, message: (error as Error).message };
		}
		this.host.onChange();
		return result;
	}

	private rejectRequest(
		request: HireRequest,
		note: string,
		decidedBy: "user" | "recheck" = "recheck",
	): HireResult {
		const rejected: HireRequest = { ...request, status: "rejected", decidedAt: Date.now(), decidedBy, note };
		saveApproval(this.host.paths, rejected);
		this.host.approval = rejected;
		return { ok: false, status: "rejected", requestId: request.id, message: `Request ${request.id} was not approved: ${note}`, members: [] };
	}

	private admit(pending: HireRequestMember[], detail: string, request?: HireRequest): HireResult {
		// Not a bare `structuredClone`: staging the batch on a deep copy must keep every name-keyed table null-prototype, or a prototype-key
		// member name reads as an inherited function and the validator rejects a whole batch as "member already exists".
		const team = cloneTeam(this.host.team);
		const beforeBindings = this.teamBindingMap(team);
		const warnings: string[] = [];
		let added: Member[];
		try {
			added = applyHire(team, this.host.paths, pending, hireMembers, { maxDepth: this.host.config.maxDepartmentDepth, warnings });
		} catch (error) {
			const reason = (error as Error).message;
			return request ? this.rejectRequest(request, reason) : { ok: false, status: "error", message: reason, members: [] };
		}
		// A vacant seat left unseated (manager-role member without an explicit appointment) is reported, not filled silently.
		for (const warning of warnings) this.host.onWarning(warning);
		if (request) for (const member of added) member.hireRequestId = request.id;
		try {
			saveTeam(this.host.paths, team, { requireCurrent: true });
		} catch (error) {
			return { ok: false, status: "error", message: (error as Error).message, members: [] };
		}
		this.host.team = team;
		const rebindNames = this.changedBindingNames(
			team.departments.map((dept) => dept.name),
			beforeBindings,
			added.map((member) => member.name),
		);
		const hired = added.map(({ name }) => team.members[name]!);
		if (request) {
			const approved: HireRequest = { ...request, status: "approved", decidedAt: Date.now(), decidedBy: "user" };
			saveApproval(this.host.paths, approved);
			this.host.approval = approved;
			const batch = hired.map((member) => member.name);
			this.host.lastApproval = { kind: "hire", member: batch.join(", "), batch, requestedAt: request.requestedAt, outcome: "approved", detail };
		}
		const personas = new Map(pending.map((p) => [p.name, p.persona?.trim()]));
		const pendingByName = new Map(pending.map((p) => [p.name, p]));
		const cloneNotes: string[] = [];
		for (const member of hired) {
			const persona = personas.get(member.name);
			if (persona) writeMemberPersona(this.host.paths, member.name, persona);
			const reqItem = pendingByName.get(member.name);
			if (reqItem?.cloneFrom) {
				const note = this.seedClonedMemberSession(team, member, reqItem.cloneFrom, reqItem.cloneFocus);
				if (note) cloneNotes.push(note);
			}
		}
		const who = hired.map((m) => `${m.codename}(${m.name})`).join(", ");
		// The model-facing receipt (hire's message) must be English: `departmentLabel` defaults to zh, so "en" is passed explicitly.
		const deptLabels = [...new Set(pending.map((p) => departmentLabel({ department: p.department ?? "" }, "en")))];
		const targetSummary = deptLabels.join(" / ");
		const cloneSuffix = cloneNotes.length > 0 ? `\n${cloneNotes.join("\n")}` : "";
		const result: HireResult = {
			ok: true,
			status: "admitted",
			requestId: request?.id,
			message: `hired ${hired.length}: ${who} → ${targetSummary} (${detail})${cloneSuffix}`,
			members: hired,
		};
		if (rebindNames.length > 0) pendingHireRebinds.set(result, rebindNames);
		return result;
	}

	private seedClonedMemberSession(
		team: Team,
		member: Member,
		cloneFrom: string,
		cloneFocus?: string,
	): string | undefined {
		let sourceEntries: readonly unknown[];
		let parentSession: string | undefined;
		let meta: CloneSeedMeta;
		let sourceLabel: string;

		if (cloneFrom === "boss") {
			sourceEntries = this.host.options.getBossSessionEntries?.() ?? [];
			parentSession = this.host.options.getBossSessionFile?.();
			sourceLabel = "boss";
			meta = {
				sourceName: "boss",
				sourceCodename: "boss",
				sourceRole: "boss",
				targetName: member.name,
				targetCodename: member.codename,
				targetRole: member.role,
				...(cloneFocus ? { cloneFocus } : {}),
			};
		} else {
			const sourceMember = team.members[cloneFrom];
			if (!sourceMember) {
				return `[clone hint] Clone source ${cloneFrom} of ${member.codename}(${member.name}) has left; created as a fresh blank session.`;
			}
			sourceEntries = parseSessionJsonlEntries(sourceMember.sessionFile);
			parentSession = sourceMember.sessionFile;
			sourceLabel = `${sourceMember.codename}(${sourceMember.name})`;
			meta = {
				sourceName: sourceMember.name,
				sourceCodename: sourceMember.codename,
				sourceRole: sourceMember.role,
				targetName: member.name,
				targetCodename: member.codename,
				targetRole: member.role,
				...(cloneFocus ? { cloneFocus } : {}),
			};
		}

		try {
			const knowledge = extractCloneKnowledge(sourceEntries, meta, {
				inlineTokenLimit: this.host.config.cloneInlineTokenLimit,
			});
			if (knowledge.empty) {
				return `[clone hint] ${member.codename}(${member.name}): source ${sourceLabel} has no inherit-able read-only research yet; created as a fresh session.`;
			}
			writeCloneSeedSessionFile(member.sessionFile, this.host.cwd, parentSession, knowledge, meta);
			const summaryParts: string[] = [];
			if (knowledge.readCount > 0) summaryParts.push(`${knowledge.readCount} read-only record(s)`);
			if (knowledge.conclusionCount > 0) summaryParts.push(`${knowledge.conclusionCount} recent conclusion(s)`);
			if (summaryParts.length === 0) summaryParts.push("inherited knowledge");
			if (knowledge.needsCompaction) {
				return `[clone inherit] ${member.codename}(${member.name}) distilled knowledge from ${sourceLabel} (${summaryParts.join(" + ")}, ~${knowledge.estimatedTokens} tokens > 50k; compressed by its own model via Pi on first start).`;
			}
			return `[clone inherit] ${member.codename}(${member.name}) inherited knowledge from ${sourceLabel} (${summaryParts.join(" + ")}, ~${knowledge.estimatedTokens} tokens).`;
		} catch (error) {
			return `[clone warning] Failed to write cloned knowledge for ${member.codename}(${member.name}); degraded to a blank session: ${(error as Error).message}`;
		}
	}

	private publishHireResult(
		result: HireResult,
		applicant?: HireApplicant,
		options?: { notifyDirectSpan?: boolean },
	): HireResult {
		for (const member of result.members) {
			this.host.wire(member);
			this.host.tracker.markAlive(member.name);
		}
		const rebindNames = pendingHireRebinds.get(result) ?? [];
		pendingHireRebinds.delete(result);
		// Intake must return synchronously: write the retained members' static bindings into the pool first, then reconnect sessions in the background.
		for (const name of rebindNames) {
			const member = this.host.team.members[name];
			if (member) this.host.wire(member);
		}
		if (rebindNames.length > 0) void this.refreshSubordinateBindings(rebindNames);
		if (result.members.length > 0) {
			const actor = applicant?.name ?? "boss";
			const actorLabel = actor === "boss" ? "boss" : this.host.codenameOf(actor);
			this.host.emitViz({
				kind: "roster_event",
				action: "hired",
				names: result.members.map((m) => m.name),
				actor,
				actorLabel,
				details: result.members.map((m) => ({ name: m.name, codename: m.codename, role: m.role, department: m.department })),
			});
			if (actor !== "boss") this.host.markBossExternalStateChange();
			this.host.broadcastMemberContexts(false);
			if (result.ok && result.status === "admitted") {
				const hiredPermanent = result.members.some((m) => !m.temporary);
				const directCount = directReportsOf(this.host.team, actor).filter((m) => !m.temporary).length;
				const maxDepth = this.host.config.maxDepartmentDepth;
				const remindThreshold = this.host.config.directSpanRemindThreshold;
				if (hiredPermanent && remindThreshold > 0 && directCount >= remindThreshold) {
					if (actor === "boss" && maxDepth >= 1) {
						result = {
							...result,
							message: `${result.message}\n[org suggestion] You now have ${directCount} direct members (≥${remindThreshold}); Before dispatch, group idle staff by function via dept({ action: "create", name, manager, members }) (or hiring by department directly via hire({ departments: [...] })), letting each manager coordinate its own department.`,
						};
					} else if (actor !== "boss") {
						const actorMember = this.host.team.members[actor];
						const actorDept = actorMember ? departmentOf(actorMember) : "";
						if (actorDept && departmentDepth(this.host.team, actorDept) < maxDepth) {
							result = {
								...result,
								message: `${result.message}\n[org suggestion] You now have ${directCount} direct reports (≥${remindThreshold}); Before dispatch, group idle staff within "${actorDept}" into sub-departments by function via dept({ action: "create", name, manager, members }) (or create sub-departments directly with hire({ departments: [...] })) to reduce your span of control.`,
							};
						}
					}
					if (options?.notifyDirectSpan !== false) {
						this.notifyDirectSpanOverflow(actor, directCount, maxDepth, remindThreshold);
					}
				}
			}
		}
		this.host.onChange();
		return result;
	}

	/**
	 * When some lead (boss or a manager not yet at the hierarchy limit) reaches the configured threshold of direct subordinates after hire and still has direct members not placed in any department,
	 * deliver a department-splitting reminder to that model as the steward system (prefer placing all in departments and keeping some direct subordinates only when really necessary).
	 */
	private notifyDirectSpanOverflow(actor: string, directCount: number, maxDepth: number, remindThreshold: number): void {
		if (this.host.stopped || this.host.closing) return;
		const thresholdLabel = remindThreshold >= 2 ? `more than ${remindThreshold - 1} member(s)` : "reached 1 member";
		if (actor === "boss") {
			if (maxDepth < 1) return;
			const unassignedDirect = membersOf(this.host.team, "").filter((m) => !m.temporary);
			if (unassignedDirect.length === 0) return;
			const directList = unassignedDirect.map((m) => `${m.codename}(${m.name}, ${m.role})`).join(", ");
			const prompt =
				`[span reminder] After this hire you have ${thresholdLabel} reporting directly to you (${directCount} in total; ${unassignedDirect.length} not assigned to any department: ${directList}). ` +
				`Before dispatch, group idle staff into departments by function (use dept({ action: "create", name, manager, members }) to create a department and appoint a manager, or dept({ action: "move", ... }) to consolidate into existing departments; do not use code module names as department names). ` +
				`Route new work through managers. Let in-flight tasks finish before moving their owners.`;
			this.host.emitViz({
				kind: "message",
				from: "system",
				to: "boss",
				messageKind: "system",
				summary: `Direct reports ${thresholdLabel} (${directCount}); suggest department split`,
			});
			this.host.deliverBossDirect(messageFrom("steward", prompt), true);
			return;
		}
		const actorMember = this.host.team.members[actor];
		const actorDept = actorMember ? departmentOf(actorMember) : "";
		if (!actorDept || departmentDepth(this.host.team, actorDept) >= maxDepth) return;
		if (this.host.stoppingMembers.has(actor) || this.host.pausedTarget(actor)) return;
		const unassignedDirect = membersOf(this.host.team, actorDept).filter((m) => m.name !== actor && !m.temporary);
		if (unassignedDirect.length === 0) return;
		const directList = unassignedDirect.map((m) => `${m.codename}(${m.name}, ${m.role})`).join(", ");
		const prompt =
			`[span reminder] After this hire you have ${thresholdLabel} reporting directly to you in "${actorDept}" (${directCount} in total; ${unassignedDirect.length} not assigned to sub-departments: ${directList}). ` +
			`Before dispatch, group idle staff into sub-departments by function (use dept({ action: "create", name, manager, members }) to create a sub-department and appoint a sub-manager, or dept({ action: "move", ... }) to consolidate into existing sub-departments). ` +
			`Route new work through managers. Let in-flight tasks finish before moving their owners.`;
		this.host.emitViz({
			kind: "message",
			from: "system",
			to: actor,
			messageKind: "system",
			department: actorDept,
			summary: `Direct reports of "${actorDept}" ${thresholdLabel} (${directCount}); suggest sub-department split`,
		});
		void this.host.pool.insert(actor, messageFrom("steward", prompt), undefined, "steer").catch(() => {});
	}

	/**
	 * Only **computes** the archive content, never persists: writing files must wait for roster re-validation (see `flushArchives`).
	 * Writing early leaves an orphan archive nobody can recall if the re-validation fails.
	 */
	private collectArchive(
		member: Member,
		reason: "fire" | "suspend",
		firedAt: number,
		deadline: number,
		customSummary?: string,
	): ArchiveFile {
		const tasks: ArchiveTask[] = [];
		const reports: string[] = [];
		const status = this.host.tracker.get(member.name);
		const assigned = new Map<string, { target: string; text: string }>();
		for (const task of readTasks(this.host.paths, { onWarning: (message) => this.host.onWarning(message) })) {
			if (this.host.isCurrentTask(task)) assigned.set(task.taskId, task);
		}
		for (const [id, task] of this.host.pending) assigned.set(id, task);
		for (const [id, rec] of this.host.assignedTasks) {
			if (rec.target === member.name && !assigned.has(id)) {
				assigned.set(id, { target: rec.target, text: rec.text });
			}
		}
		for (const [taskId, pending] of assigned) {
			if (pending.target !== member.name) continue;
			const ledgerRec = this.host.assignedTasks.get(taskId);
			// Read-side degradation: an archive is a handover record, not a write, so an escaped member directory falls back to
			// the team-level file (and the member still leaves the roster) instead of aborting the firing.
			const reportPath =
				ledgerRec?.reportPath ??
				ledgerRec?.deliverablePath ??
				reportFileIfInside(this.host.paths, taskId, member.name, member.generation ?? 1, member.sessionFile) ??
				reportFile(this.host.paths, taskId);
			const hasReport = existsSync(reportPath);
			const digest = hasReport ? readReportDigest(reportPath) : {};
			const running = status?.taskId === taskId && (status.state === "running" || status.state === "stuck" || status.state === "waiting");
			const relReport = hasReport
				? (relative(this.host.paths.root, reportPath).replace(/\\/g, "/") || basename(reportPath))
				: undefined;
			tasks.push({
				taskId,
				target: pending.target,
				text: pending.text,
				status: running ? "running" : digest.status === "done" || ledgerRec?.reportedDone === true ? "done" : digest.status === "failed" ? "failed" : "queued",
				...(relReport ? { report: relReport } : {}),
				...(digest.result ? { note: digest.result.slice(0, 300) } : {}),
			});
			if (hasReport) reports.push(basename(reportPath));
		}
		const file: ArchiveFile = {
			version: 1,
			name: member.name,
			codename: member.codename,
			role: member.role,
			department: member.department ?? "",
			reason,
			firedAt,
			deadline,
			sessionFile: member.sessionFile,
			tasks,
			reports,
			summary:
				customSummary ??
				(reason === "suspend"
					? `Department dissolved; ${member.codename} left along with the department.`
					: `${member.codename} was fired (temporary leave); can be recalled within ${Math.round((deadline - firedAt) / 60000)} min.`),
		};
		return file;
	}

	/** Strictly persist after re-validation passes: return entries with real paths (fire's receipt must report the path). */
	private flushArchives(files: ArchiveFile[]): Array<{ file: ArchiveFile; path: string }> {
		return files.map((file) => ({ file, path: writeArchive(this.host.paths, file) }));
	}

	/**
	 * The single commit primitive for "apply this change to the latest roster" (used by fire / whole-department pause).
	 *
	 * `withStateLock` is wrapped **exactly once** here: re-read the latest roster on disk inside the lock, verify the generation, apply
	 * this change on the latest state, and write with `saveTeamNow()` directly. Inside the lock nothing is inferred from timestamps ("which deletion belongs to this call"), so concurrent
	 * recalls/re-hires by others are not replayed by mistake; a generation mismatch throws for the whole call, persisting not a single byte.
	 *
	 * It does not rely on `withStateLock` being reentrant (that silently breaks with an out-of-process lock); outside the lock only memory and the stat cache are updated.
	 * Errors thrown by `apply` are rethrown as-is (`stopMemberWork(...).catch` hands the message to the user).
	 */
	private commitRosterChange(apply: (disk: Team) => void, afterSave?: (disk: Team) => void): Error | undefined {
		const paths = this.host.paths;
		let cleanupError: Error | undefined;
		const next = withStateLock(paths, () => {
			// Must read from disk inside the lock, not the stat cache: `this.host.team` outside may already be a stale snapshot.
			const disk = loadTeam(paths);
			apply(disk);
			saveTeamNow(paths, disk);
			// Actions after "roster committed successfully" (irreversible ledger cleanup) hang here: still inside this lock,
			// but strictly after `saveTeamNow`. Doing it outside the lock would reopen a window between verification and cleanup.
			//
			// Cleanup failure **must not** be thrown out of the lock: the roster is already persisted, throwing would skip the in-memory sync below,
			// leaving a permanent fork of "members paused on disk but still on duty in memory" (recall, archive and assignment all follow memory).
			// So only record the error; the caller attaches it to the receipt as a warning and the memory sync still runs.
			try {
				afterSave?.(disk);
			} catch (error) {
				cleanupError = error instanceof Error ? error : new Error(String(error));
			}
			return disk;
		});
		// Keep the same in-memory reference: every reader (session prompts, rack, UI) takes `this.host.team` directly.
		Object.assign(this.host.team, next);
		this.host.markRosterSaved();
		return cleanupError;
	}

	/**
	 * Late phase (after re-validation and the in-lock commit), removes the pending entries of this batch of tasks.
	 *
	 * Deletes precisely by **taskId**, not `cancelTasks(targets)`: the latter matches by `task.target` (member name)
	 * (`runtime-tasks.ts:153-166`) and would also remove pending entries registered by a new generation of the same name inside the stop window.
	 * The signal was already aborted in the early phase (`quiesceTasks`); this only clears in-memory registrations.
	 */
	private dropPendingStopped(stopped: ReadonlySet<string>): void {
		for (const taskId of stopped) {
			this.host.dropTaskTracking(taskId);
		}
	}

	/**
	 * The three ledger steps: cut in-memory pending first, then delete tasks.json, and finally delete from the assignment ledger precisely by taskId.
	 *
	 * **Only call this inside `commitRosterChange`'s lock, after `saveTeamNow` succeeded** (in the `finish` callback): that is the only moment
	 * "the roster is final"; no earlier re-read can stop concurrent rewrites between the two steps, and ledger cleanup is irreversible.
	 *
	 * Deletion matches precisely by `stopped`: it is exactly "the taskId set filtered by generation before the stop" (the same generation gate as
	 * `readTasks`' `ownsTarget` + `pending`), so it deletes neither by target name nor by any generation field in the record
	 * (`AssignedTaskRecord` has no generation writer; writing one would never take effect).
	 */
	private clearStoppedLedger(stopped: ReadonlySet<string>, assigned: readonly StoppedAssigned[]): UnifiedTaskRecord[] {
		if (stopped.size === 0 && assigned.length === 0) return [];
		// In-memory registration is only removed here (the early phase just aborts signals; task identity must live until the re-validation result); still precise by id.
		this.dropPendingStopped(stopped);
		// Single source of truth (tasks.json v2): clear the old ledger records plus journal/pending side records by full identity inside the same state lock.
		const mutation = this.host.mutateAssignedTasks((tasks, markDirty): UnifiedTaskRecord[] => {
			const batch: UnifiedTaskRecord[] = [];
			for (const snap of assigned) {
				const live = tasks.get(snap.id);
				if (!live) continue;
				if (live.target !== snap.target || live.text !== snap.text || live.createdAt !== snap.createdAt || live.assigner !== snap.assigner) continue;
				batch.push({ ...live });
				tasks.delete(snap.id);
				markDirty();
			}
			for (const id of stopped) {
				const live = tasks.get(id);
				if (live) batch.push({ ...live });
				if (tasks.delete(id)) markDirty();
			}
			return batch;
		}, { strict: true });
		const removed = mutation.applied ? mutation.value : [];

		const seenCancelledIds = new Set<string>();
		for (const rec of removed) {
			if (seenCancelledIds.has(rec.taskId)) continue;
			seenCancelledIds.add(rec.taskId);
			const gen = rec.generation ?? this.host.team.members[rec.target]?.generation ?? 1;
			// Settle unsettled buckets before deleting them: the ledger row disappears right after, so only now can this round's usage reach metrics.
			this.settleMetricOnStop(rec);
			this.host.usageTracker.cancelTask(rec.target, gen, rec.taskId, this.host.usageOf(rec.target));
		}
		return removed;
	}

	/**
	 * Before clearing the ledger on stop/fire/suspend, persist unsettled round usage into `metrics.jsonl`:
	 * - `reportedDone === true`: consume only the `reported` bucket and record it as `done` (preserving its submitted status);
	 * - otherwise (in-flight `active` or crash-rehydrated `suspended` work): consume the bucket and record non-zero usage as
	 *   `cancelled` so long-running rounds interrupted by `/steward stop`, `fire`, or department dissolve do not vanish from metrics.
	 */
	private settleMetricOnStop(rec: UnifiedTaskRecord): void {
		if (rec.target === "boss" || this.host.closing) return;
		const member = this.host.team.members[rec.target];
		const gen = rec.generation ?? member?.generation ?? 1;
		const finishedAt = Date.now();
		const isReported = rec.reportedDone === true;
		let settled: ReturnType<RuntimeHost["usageTracker"]["consumeTask"]>;
		try {
			settled = isReported
				? this.host.usageTracker.consumeReportedTask(rec.target, gen, rec.taskId, finishedAt)
				: this.host.usageTracker.consumeTask(rec.target, gen, rec.taskId, this.host.usageOf(rec.target), finishedAt);
		} catch {
			// An internal meter exception must not block the stop/fire; the bucket stays in memory for later cleanup.
			return;
		}
		if (!settled || (settled.usage.total <= 0 && settled.cost <= 0)) return;
		const startedAt = Math.min(settled.meta.startedAt, finishedAt);
		const round = Math.max(1, (rec.reworkCount ?? 0) + 1);
		try {
			appendTaskMetric(this.host.paths, {
				version: 1,
				taskId: rec.taskId,
				member: rec.target,
				codename: this.host.codenameOf(rec.target),
				role: settled.meta.role,
				department: settled.meta.department,
				status: isReported ? "done" : "cancelled",
				startedAt,
				finishedAt,
				durationMs: settled.durationMs ?? Math.max(0, finishedAt - startedAt),
				usage: settled.usage,
				cost: settled.cost,
				worktree: settled.meta.worktree,
				retries: 0,
				round,
				...(round >= 2 ? { rework: true } : {}),
				...(settled.meta.model ? { model: settled.meta.model } : {}),
				...(rec.title ? { title: rec.title } : {}),
				...(rec.parentTaskId ? { parentTaskId: rec.parentTaskId } : {}),
				...(rec.rootTaskId ? { rootTaskId: rec.rootTaskId } : {}),
			});
		} catch {
			// A failing metrics write does not block the stop/fire: ledger cleanup and the roster commit must still proceed.
		}
	}

	/** After stop/pause/dissolve, append task history outside the main state lock, so `task-history.sqlite` never spins and blocks `state.sqlite`. */
	private flushStoppedTaskHistory(removed: readonly UnifiedTaskRecord[], reason = "stopped"): void {
		if (this.host.closing || removed.length === 0) return;
		const now = Date.now();
		const seen = new Set<string>();
		for (const rec of removed) {
			if (seen.has(rec.taskId)) continue;
			seen.add(rec.taskId);
			try {
				const assignerLabel =
					rec.assigner === "boss"
						? "boss"
						: rec.assigner === "user"
							? "user"
							: this.host.team.members[rec.assigner]
								? this.host.codenameOf(rec.assigner)
								: rec.assignerLabel || rec.assigner;
				appendTaskHistory(this.host.paths, {
					version: 1,
					taskId: rec.taskId,
					assigner: rec.assigner,
					assignerLabel,
					target: rec.target,
					targetLabel: this.host.codenameOf(rec.target),
					department: this.host.team.members[rec.target]?.department ?? rec.assignerDepartment ?? "",
					...(rec.title ? { title: rec.title } : {}),
					...(rec.parentTaskId ? { parentTaskId: rec.parentTaskId } : {}),
					...(rec.rootTaskId ? { rootTaskId: rec.rootTaskId } : {}),
					text: rec.text,
					outcome: "stopped",
					createdAt: rec.createdAt,
					finishedAt: now,
					durationMs: Math.max(0, now - rec.createdAt),
					closedBy: "steward",
					closedByLabel: "steward",
					...(rec.worktreeBranch ? { worktreeBranch: rec.worktreeBranch } : {}),
					...(rec.reportPath ? { reportPath: rec.reportPath } : {}),
					summary: reason,
				}, {
					// History from a shutdown/dissolve must also be visible to the user, not only land in process stderr.
					onUnpersisted: (message) => this.host.onWarning(message),
				});
			} catch {
				// A failing task-history write does not block the stop and cleanup.
			}
		}
	}

	/** `finish`'s third argument is the member identity actually resolved by this stop (`name` + that generation): who is stopped is judged by this snapshot. */
	private async stopMemberWork<T>(
		names: string[],
		finish: (
			stopped: ReadonlySet<string>,
			assigned: readonly StoppedAssigned[],
			targets: readonly StoppedTargetIdentity[],
		) => T,
	): Promise<T> {
		const snapshots = names.map((name) => {
			this.host.assertOpen(name);
			const member = this.host.team.members[name];
			if (!member) throw new Error(`unknown member: ${name}`);
			return member;
		});
		for (const name of names) {
			this.host.stoppingMembers.add(name);
			this.host.cancelBgTasksOf(name, "member suspended");
		}
		// taskIds to handle in this stop: shared by the early phase (abort) and the late phase (in-lock ledger deletion), so they must survive across awaits.
		const stopped = new Set<string>();
		try {
			const targets = new Set(names);
			const targetGeneration = new Map(snapshots.map((snapshot) => [snapshot.name, snapshot.generation]));
			// "Tasks of this generation" = work whose metering generation matches the snapshot. After a same-name member is re-hired as a new generation, the new generation's work
			// sits under the same target but has a different generation, and must never be counted into this stop's deletion scope.
			const ownsTarget = (task: { target: string; generation?: number }) => targets.has(task.target)
				&& (task.generation === undefined || task.generation === (targetGeneration.get(task.target) ?? 1));
			const paused = readTasks(this.host.paths).filter((task) => ownsTarget(task) && !this.host.pending.has(task.taskId));
			// Old ledgers may hold only assigned records and no journal (the batch that could still finish after a restart); `readTasks` does not see them,
			// so capture an identity snapshot separately through the same generation gate (`AssignedTaskRecord` has no generation field; use the "missing generation" rule).
			const assignedSnapshot: StoppedAssigned[] = [...this.host.assignedTasks]
				.filter(([, rec]) => ownsTarget(rec) && (rec.state === "active" || rec.state === "queued"))
				.map(([id, rec]) => ({ id, target: rec.target, text: rec.text, createdAt: rec.createdAt, assigner: rec.assigner }));
			// The pause-session lock covers "stop → re-validation → ledger deletion → roster persist" as a whole; every exit must release it (releasing early loses the lock).
			const release = this.host.lockPausedSessions(paused);
			// The taskIds to handle must be snapshotted before stopping: `pool.abort` winds down running turns,
			// clearing pending, so counting afterwards misses "the ones still running" and /steward stop would not clean up fully.
			for (const { taskId } of paused) stopped.add(taskId);
			for (const [id, task] of this.host.pending) if (ownsTarget(task)) stopped.add(id);
			// Snapshot references to "the entries to stop" before stopping: once the abort succeeds, turn wind-down removes them from pending
			// (`queueTask`'s finally), so on re-validation failure this snapshot must put them back into the map — taskIds alone cannot be restored.
			const quiesced = new Map<string, QueuedTask>();
			for (const [id, task] of this.host.pending) if (stopped.has(id)) quiesced.set(id, task);
			// `release()`'s try/finally wraps "stop + re-validation + in-lock commit + ledger cleanup" as a whole: the abort itself counts as the stop,
			// and releasing early would let others' pause/recall slip through the lock in the meantime.
			try {
				// Early phase (stop): **only cut the result channel** (`cancellation.abort()` + cancellation notice), precisely by taskId,
				// and **do not remove pending** — task identity must live until the re-validation verdict (same-generation tasks must keep being handleable on failure).
				// It must run before `pool.abort`: a cancelled turn still delivers a reply after `release()`,
				// and with the signal not yet cut, a late reply could settle (write a report + send a receipt to boss).
				// `executeTaskBody`'s `active()` (`!stopped && !cancellation.signal.aborted &&
				// pending.get(taskId) === pending`) then turns false, and a late result is dropped at `if (!active()) return;`.
				// The ledger (tasks.json / assigned) is not touched by a single byte — that is the late phase's job.
				this.host.quiesceTasks(stopped);
				const results = await Promise.allSettled(names.map(async (name) => {
					await this.host.pool.abort(name);
					if (this.host.stopped) return;
					await this.host.releaseWorktree(name);
					const state = this.host.tracker.get(name)?.state;
					if (state === "running" || state === "stuck" || state === "waiting") this.host.tracker.finish(name, "stopped", true);
					await this.host.syncMemberContext(name, true).catch(() => {});
				}));
				if (this.host.stopped) throw new Error("steward is closed");
				const failures = results.flatMap((result, index) => result.status === "rejected"
					? [`${names[index]}：${(result.reason as Error).message}`] : []);
				if (failures.length) throw new Error(`Could not confirm all stopped: ${failures.join(", ")}`);
				const team = this.host.reload();
				for (const snapshot of snapshots) {
					const member = team.members[snapshot.name];
					if (!member || member.generation !== snapshot.generation || member.department !== snapshot.department || member.role !== snapshot.role) {
						throw new Error(`Roster changed for ${snapshot.name}; please re-confirm the member list`);
					}
				}
				// Ledger cleanup is **irreversible** (a deleted tasks.json / assigned ledger cannot be restored), so it cannot happen here:
				// this re-validation is only one disk read; the roster's real final verification runs inside `commitRosterChange`'s lock in the finish callback.
				// If someone changes the roster in the window between the two steps, the ledger would already be wiped — all three ledger steps
				// are left to finish, after the in-lock commit (`clearStoppedLedger`). Here only the "taskIds that really belonged to this generation before the stop" are handed over.
				// The handed-over `targets` trust only the pre-stop roster snapshot: the request says a codename, and even if that codename was reassigned to someone else meanwhile,
				// this remains "the one actually stopped and which generation it was then"; the caller need not guess afterwards via `locate`.
				return finish(
					stopped,
					assignedSnapshot,
					snapshots.map((snapshot) => ({ name: snapshot.name, generation: snapshot.generation ?? 1 })),
				);
			} catch (error) {
				// Stop/re-validation failure: the member is still on duty and not a byte of disk ledger changed, so same-generation tasks must be able to continue in this process;
				// a new generation never takes over. The generation is **read from disk right now**: in the stop window a member may have been re-hired as a new generation / paused / moved department,
				// and restoring from the pre-stop snapshot would resurrect work others have already invalidated. If the disk read fails, fall back to the in-memory team.
				let latest: Team;
				try {
					latest = this.host.reload();
				} catch {
					latest = this.host.team;
				}
				const latestGeneration = new Map<string, number>();
				for (const name of targets) {
					const member = latest.members[name];
					if (member) latestGeneration.set(name, member.generation ?? 1);
				}
				// `quiesced` may contain work "not of the snapshot generation but equal to the latest generation" (registered after being re-hired as a new generation inside the stop window);
				// the generation assertion looks only at the latest roster: such new-generation work must not stay aborted (that would make them never settleable).
				for (const [id, task] of this.host.pending) if (stopped.has(id)) quiesced.set(id, task);
				this.host.recoverQuiesced(quiesced, latestGeneration);
				throw error;
			} finally {
				release();
			}
		} finally {
			for (const name of names) this.host.stoppingMembers.delete(name);
		}
	}

	async stopWork(target: string): Promise<{
		ok: boolean;
		message: string;
		/** On success carries the identities actually stopped (the pre-stop roster snapshot, not an after-the-fact `locate`); nothing on failure. */
		targets?: readonly StoppedTargetIdentity[];
	}> {
		this.host.reload();
		const all = target === "all";
		const selected = all ? undefined : this.host.memberTarget(target, "stop");
		if (selected && "message" in selected) return { ok: false, message: selected.message };
		const names = selected ? [selected.member.name] : Object.keys(this.host.team.members).filter((name) => name !== "boss");
		if (!names.length) return { ok: true, message: "no member tasks to stop" };
		const who = selected ? selected.member.codename : "all members";
		return this.stopMemberWork(names, (stopped, assigned, targets) => {
			// Existing semantics of `/steward stop`: a real shutdown with the member still on the roster, so nothing more must be committed after the ledger cleanup.
			const removed = this.clearStoppedLedger(stopped, assigned);
			this.flushStoppedTaskHistory(removed, "task stopped manually");
			return { ok: true, message: `Stopped work of ${who} (cancelled ${stopped.size} task(s))`, targets };
		})
			.catch((error: Error) => ({ ok: false, message: error.message }));
	}

	async compactWork(target: string, instructions?: string): Promise<{ ok: boolean; message: string }> {
		this.host.reload();
		const all = target === "all";
		const selected = all ? undefined : this.host.memberTarget(target, "compact");
		if (selected && "message" in selected) return { ok: false, message: selected.message };
		const names = selected ? [selected.member.name] : Object.keys(this.host.team.members).filter((name) => name !== "boss");
		if (!names.length) return { ok: true, message: "team is empty; no member sessions to compress" };

		const results: string[] = [];
		let failures = 0;
		for (const name of names) {
			const who = `${this.host.codenameOf(name)}(${name})`;
			const state = this.host.tracker.get(name)?.state;
			if (state === "running" || state === "waiting" || state === "stuck") {
				failures += 1;
				results.push(`${who}: currently ${state}; wait for completion or run /steward stop ${name} first`);
				continue;
			}
			try {
				const out = await this.host.pool.compact(name, instructions);
				this.host.memberSnapshots.delete(name);
				const before = typeof out.tokensBefore === "number" ? ` (before ${out.tokensBefore} tok)` : "";
				results.push(`${who}: compressed${before}`);
			} catch (error) {
				failures += 1;
				results.push(`${who}: compression failed (${(error as Error).message})`);
			}
		}
		return { ok: failures === 0, message: results.join("\n") };
	}

	async fire(names: string[], actor = "boss"): Promise<{
		ok: boolean;
		message: string;
		/** On success carries **the ones actually removed from the roster** (`name` + the generation at the moment before the stop); nothing on failure. */
		targets?: readonly StoppedTargetIdentity[];
	}> {
		this.host.reload();
		if (names.length === 0) return { ok: false, message: "fire needs at least one name" };
		const unique = [...new Set([...new Set(names)].map((raw) => locate(this.host.team, raw)?.name ?? raw))];
		for (const name of unique) {
			assertSafeName(name, "member name");
			if (!this.host.team.members[name]) return { ok: false, message: `unknown member: ${name}` };
		}
		if (actor !== "boss") {
			this.host.reloadAssignedTasks(true);
			const conflicts: string[] = [];
			for (const name of unique) {
				const gen = this.host.team.members[name]?.generation ?? 1;
				const seen = new Set<string>();
				for (const task of this.host.assignedTasksOf(name)) {
					if (task.generation !== undefined && task.generation !== gen) continue;
					const assigner = task.assigner ?? "boss";
					if (assigner === actor) continue;
					seen.add(task.taskId);
					const assignerLabel =
						assigner === "boss"
							? "boss"
							: assigner === "user"
								? "user"
								: this.host.team.members[assigner]
									? this.host.codenameOf(assigner)
									: task.assignerLabel || assigner;
					conflicts.push(`- ${this.host.codenameOf(name)}(${name}): ${task.taskId} (state ${task.state}, assigner ${assignerLabel})`);
				}
				for (const task of readTasks(this.host.paths)) {
					if (task.target !== name || seen.has(task.taskId)) continue;
					if (task.generation !== undefined && task.generation !== gen) continue;
					const assigner = task.assigner ?? "boss";
					if (assigner === actor) continue;
					const assignerLabel =
						assigner === "boss"
							? "boss"
							: assigner === "user"
								? "user"
								: this.host.team.members[assigner]
									? this.host.codenameOf(assigner)
									: assigner;
					conflicts.push(`- ${this.host.codenameOf(name)}(${name}): ${task.taskId} (state active, assigner ${assignerLabel})`);
				}
			}
			if (conflicts.length > 0) {
				return {
					ok: false,
					message: `Temporary leave rejected: the following members still hold open tasks not dispatched by you and cannot be fired directly:\n${conflicts.join("\n")}\nWait for those tasks to settle, or contact the respective assigner / boss.`,
				};
			}
		}
		const firedAt = Date.now();
		const deadline = firedAt + RECALL_WINDOW_MS;
		// Stopping is async (abort / wind-down can take a long time) and the roster may change meanwhile. Record the generation of this moment first,
		// then re-validate against the latest roster inside the lock when persisting: a generation mismatch fails the whole call, and people are never removed based on stale memory.
		const generations = unique.map((name) => ({ name, generation: this.host.team.members[name]?.generation ?? 1 }));
		const archives = unique.map((name) => {
			const member = this.host.team.members[name];
			if (!member) throw new Error(`unknown member: ${name}`);
			// Compute only, never write: persisting is deferred to the finish callback (roster re-validated by then).
			return this.collectArchive(member, "fire", firedAt, deadline);
		});
		let rebindNames: string[] = [];
		let beforeBindings = new Map<string, string>();
		const out = await this.stopMemberWork(unique, (stopped, assigned, targets) => {
			let fired: Member[] = [];
			let vacated: Array<{ name: string; manager: string }> = [];
			let removedStopped: UnifiedTaskRecord[] = [];
			const cleanup = this.commitRosterChange((disk) => {
				beforeBindings = this.teamBindingMap(disk);
				for (const target of generations) {
					const live = disk.members[target.name];
					if (!live || (live.generation ?? 1) !== target.generation) {
						throw new Error(`Roster changed: ${target.name} is now a different generation; temporary leave was not executed`);
					}
				}
				// Irreversible ledger cleanup does not happen here: see afterSave below (in-lock, after `saveTeamNow`).
				vacated = disk.departments
					.filter((dept) => unique.includes(dept.manager))
					.map(({ name, manager }) => ({ name, manager }));
				fired = fireMembers(disk, this.host.paths, unique);
				for (const member of fired) addRecall(disk, member, "fire", { now: firedAt, windowMs: RECALL_WINDOW_MS });
			}, () => {
				// In-lock, after `saveTeamNow`: the ledger is only touched once the roster is final. Ledger deletion is irreversible and one step early may delete others' work.
				removedStopped = this.clearStoppedLedger(stopped, assigned);
			});
			this.flushStoppedTaskHistory(removedStopped, "member on temporary leave; task stopped");
			const archived = this.flushArchives(archives);
			const postCommitWarnings: string[] = [];
			for (const dept of vacated) {
				try {
					vacateDepartment(this.host.paths, dept.name, dept.manager);
				} catch (error) {
					postCommitWarnings.push(`failed to register vacancy of "${dept.name}" in the handover book: ${(error as Error).message}`);
				}
			}
			rebindNames = this.changedBindingNames(
				vacated.map(({ name }) => name),
				beforeBindings,
			);
			for (const member of fired) {
				this.host.handoverWaitBarrier(member.name, member.department);
				this.host.memberSnapshots.delete(member.name);
				this.host.pool.forget(member.name);
				this.host.tracker.drop(member.name);
			}
			const firedNames = new Set(fired.map((m) => m.name));
			// Reclaim any experimental scratch worktrees left behind by members leaving the active roster.
			this.host.worktrees.cleanupScratchWorktrees((entry) => Boolean(entry.owner && firedNames.has(entry.owner)));
			const actorLabel = actor === "boss" ? "boss" : this.host.codenameOf(actor);
			this.host.emitViz({
				kind: "roster_event",
				action: "fired",
				names: [...firedNames],
				actor,
				actorLabel,
				details: fired.map((m) => ({ name: m.name, codename: m.codename, role: m.role, department: m.department })),
			});
			// Ledger cleanup happens only in `clearStoppedLedger` (in-lock, after the roster commit, precisely by snapshot identity):
			// rescanning by target name here would unconditionally wipe records rewritten inside the stop window (and wipe others' new work).
			if (actor !== "boss") this.host.markBossExternalStateChange();
			this.host.broadcastMemberContexts(false);
			this.host.checkWaitStalls();
			this.host.onChange();
			const list = fired.map((member) => `${member.codename}(${member.name})`).join(", ");
			// Hand the identities back so the caller can remove pause snapshots: the caller must not guess via `locate` — these are the ones
			// actually hit on the post-`reload()`, pre-stop roster, and two lookups diverge inside the codename-reassignment window.
			return {
				ok: true,
				targets,
				message: [
					`Put ${list} on temporary leave (stopped running work${stopped.size ? `, cancelled ${stopped.size} task(s)` : ""})`,
					`Archived: ${archived.map((entry) => entry.path).join(", ")}`,
					`Can be recalled within ${Math.round(RECALL_WINDOW_MS / 60000)} min: ${fired.map((member) => `/steward recall ${member.name}`).join(", ")}; otherwise they leave automatically.`,
					// Roster persisted but ledger cleanup or handover registration failed: boss must see "members paused but the wrap-up has warnings"; never report failure falsely or skip the memory cleanup.
					...(cleanup ? [`⚠ Ledger cleanup incomplete (roster already applied; late/stale tasks may still sit in the ledger): ${cleanup.message}`] : []),
					...postCommitWarnings.map((w) => `⚠ ${w}`),
				].join("\n"),
			};
		}).catch((error: Error) => ({ ok: false, message: error.message }));
		if (out.ok) await this.refreshSubordinateBindings(rebindNames);
		return out;
	}

	recalls(): Array<{ name: string; codename: string; department: string; deadline: number; reason: "fire" | "suspend" }> {
		this.host.reload();
		return recallsOf(this.host.team).map((entry) => ({
			name: entry.name,
			codename: entry.member.codename,
			department: entry.member.department ?? "",
			deadline: entry.deadline,
			reason: entry.reason,
		}));
	}

	/**
	 * Dissolving a department does not auto-merge or delete its main-branch worktree (which may hold unmerged results).
	 * If that department still has a main branch, return a hint: where the scene is kept, the downstream worktrees based on it, and that boss should wrap it up.
	 */
	private dissolvedWorktreeNotice(department: string): string | undefined {
		let record: WorktreeRecord | undefined;
		let dependents: WorktreeRecord[] = [];
		try {
			record = this.host.departmentWorktreeOf(department);
			if (!record) return undefined;
			const target = record;
			dependents = this.host.worktreeList().filter(
				(entry) => entry.taskId !== target.taskId && (entry.parentTaskId === target.taskId || entry.parentPath === target.path),
			);
		} catch {
			return undefined;
		}
		const dependentNote = dependents.length > 0
			? `; ${dependents.length} child worktree(s) still use it as baseline (${dependents.map((entry) => entry.taskId).join(", ")}); merge or drop them first`
			: "";
		return `Department main-branch worktree ${record.taskId} of "${department}" (branch ${record.branch}, dir ${record.path}) is kept as is; dissolving does not auto-merge or delete it${dependentNote}; boss should verify with worktree show, then merge or drop.`;
	}

	/**
	 * Dissolves only "empty shell departments" (for the model's `dept({ action: "dissolve" })` to safely retire historical empty departments):
	 * must satisfy all of ① 0 members on duty, ② 0 sub-departments, ③ no backlog messages in handover.json,
	 * ④ if a main-branch worktree exists, no downstream dependencies and no unmerged changes (an empty department's worktree is cleaned automatically).
	 */
	async dissolveEmptyDepartment(
		rawDepartment: string,
		options: { actor?: string } = {},
	): Promise<{ ok: boolean; message: string; messageZh?: string; department?: string }> {
		this.host.reload();
		const wanted = rawDepartment.trim();
		if (!wanted) {
			return { ok: false, message: "dept dissolve needs the target department name" };
		}
		const actor = options.actor ?? "boss";
		const snapDept = departmentBy(this.host.team, wanted);
		if (!snapDept) {
			return { ok: false, message: `No department "${wanted}"` };
		}
		const department = snapDept.name;
		if (actor !== "boss") {
			const verdict = authorize(this.host.team, { from: actor, action: "dept", department });
			if (!verdict.ok) {
				return { ok: false, message: verdict.reason ?? "no permission to dissolve departments" };
			}
			const actorMember = this.host.team.members[actor];
			const actorDept = actorMember ? departmentOf(actorMember) : "";
			if (!actorDept || department === actorDept) {
				return { ok: false, message: `Dissolve rejected: cannot dissolve your own department "${department}"` };
			}
		}

		const snapMembers = membersOf(this.host.team, department);
		if (snapMembers.length > 0) {
			const who = snapMembers.map((m) => `${m.codename}(${m.name})`).join("、");
			return {
				ok: false,
				message: `Dissolve rejected: department "${department}" still has ${snapMembers.length} active member(s) (${who}). dept dissolve only allows dissolving empty shells; move members out first with dept({ action: "move", ... }) (or put them on temporary leave with fire); to put the whole department on leave, use /steward dept suspend ${department}.`,
			};
		}
		const snapChildren = childDepartments(this.host.team, department);
		if (snapChildren.length > 0) {
			return {
				ok: false,
				message: `Dissolve rejected: department "${department}" still has ${snapChildren.length} sub-department(s) (${snapChildren.map((c) => c.name).join(", ")}); dissolve or handle them first.`,
			};
		}
		let snapBacklogCount = 0;
		try {
			snapBacklogCount = readHandover(this.host.paths, department).length;
		} catch (error) {
			return { ok: false, message: `Dissolve rejected: cannot read the handover book of "${department}" (${(error as Error).message})` };
		}
		if (snapBacklogCount > 0) {
			return {
				ok: false,
				message: `Dissolve rejected: department "${department}" still has ${snapBacklogCount} undelivered handover message(s) in handover.json; appoint a manager via dept({ action: "lead", department: "${department}", manager }) to handle them first.`,
			};
		}

		let cleanedWorktreeId: string | undefined;
		const deptWt = this.host.departmentWorktreeOf(department);
		if (deptWt) {
			const dependents = this.host.worktreeList().filter(
				(entry) => entry.taskId !== deptWt.taskId && (entry.parentTaskId === deptWt.taskId || entry.parentPath === deptWt.path),
			);
			if (dependents.length > 0) {
				return {
					ok: false,
					message: `Dissolve rejected: main-branch worktree ${deptWt.taskId} of "${department}" still has ${dependents.length} child worktree(s) (${dependents.map((d) => d.taskId).join(", ")}); merge or drop them first.`,
				};
			}
			const validity = inspectWorktreeValidity(deptWt);
			if (validity.valid) {
				return {
					ok: false,
					message: `Dissolve rejected: main-branch worktree ${deptWt.taskId} (${deptWt.branch}) of "${department}" still has unmerged content (${validity.reason}). Verify with worktree show and run worktree merge or drop before dissolving.`,
				};
			}
			const dropped = await this.host.settleWorktree(deptWt.taskId, "drop");
			if (!dropped.ok) {
				return {
					ok: false,
					message: `Dissolve rejected: failed to auto-clean the empty-department worktree ${deptWt.taskId}: ${dropped.message}`,
				};
			}
			cleanedWorktreeId = deptWt.taskId;
		}

		try {
			this.commitRosterChange((disk) => {
				const target = departmentBy(disk, department);
				if (!target) {
					throw new Error(`No department "${department}"`);
				}
				if (actor !== "boss") {
					const verdict = authorize(disk, { from: actor, action: "dept", department: target.name });
					if (!verdict.ok) throw new Error(verdict.reason ?? "no permission to dissolve departments");
					const actorMember = disk.members[actor];
					const actorDept = actorMember ? departmentOf(actorMember) : "";
					if (!actorDept || target.name === actorDept) {
						throw new Error(`Dissolve rejected: cannot dissolve your own department "${target.name}"`);
					}
				}
				const liveMembers = membersOf(disk, target.name);
				if (liveMembers.length > 0) {
					throw new Error(`Dissolve rejected: department "${target.name}" just received active members (${liveMembers.map((m) => m.codename).join(", ")}); dissolve aborted`);
				}
				const liveChildren = childDepartments(disk, target.name);
				if (liveChildren.length > 0) {
					throw new Error(`Dissolve rejected: department "${target.name}" still has sub-departments (${liveChildren.map((c) => c.name).join(", ")})`);
				}
				if (readHandover(this.host.paths, target.name).length > 0) {
					throw new Error(`Dissolve rejected: department "${target.name}" has undelivered handover messages; appoint a manager to handle them first`);
				}
				dissolveDepartment(disk, target.name);
			});
		} catch (error) {
			return { ok: false, message: (error as Error).message };
		}

		removeDepartmentBoard(this.host.paths, department);
		removeDepartmentBoardSnapshot(this.host.paths, department);
		if (actor !== "boss") this.host.markBossExternalStateChange();
		this.host.broadcastMemberContexts(false);
		this.host.onChange();
		const wtSuffix = cleanedWorktreeId ? ` (and auto-cleaned the empty-department worktree ${cleanedWorktreeId})` : "";
		const zhWtSuffix = cleanedWorktreeId ? `（并已自动清理空部门工作树 ${cleanedWorktreeId}）` : "";
		return {
			ok: true,
			department,
			message: `Dissolved empty department "${department}"${wtSuffix}.`,
			messageZh: `已解散空部门「${department}」${zhWtSuffix}。`,
		};
	}

	async suspendDepartment(department: string, note = ""): Promise<{
		ok: boolean;
		message: string;
		/** The original Chinese receipt text before migration (CLI human-visible side only; the model side strips it via `stripMessageZh`). */
		messageZh?: string;
		archive?: string;
		/** On success carries **the ones actually removed from the roster** (`name` + the generation at the moment before the stop); nothing on failure. */
		targets?: readonly StoppedTargetIdentity[];
	}> {
		this.host.reload();
		const dept = this.host.team.departments.find((d) => d.name === department);
		if (!dept) return { ok: false, message: `No department "${department}"` };
		const names = membersOf(this.host.team, department).map((member) => member.name);
		if (names.length === 0) {
			// This outer "is it empty" judgement comes from the snapshot at `reload()`. Concurrently someone may have just put people into this department,
			// created or dissolved it — a direct `save()` is judged stale by `mergeTeam` and overwritten with the disk version (the department comes back
			// together with its `dissolvedDep` mark) while the receipt still reports success. So re-read and re-confirm emptiness inside the lock.
			let beforeBindings = new Map<string, string>();
			let promotedChildDepartments: string[] = [];
			try {
				this.commitRosterChange((disk) => {
					beforeBindings = this.teamBindingMap(disk);
					if (!disk.departments.some((entry) => entry.name === department)) {
						throw new Error(`No department "${department}"; the roster was just changed concurrently, so this dissolve did not run`);
					}
					if (membersOf(disk, department).length !== 0) {
						throw new Error(`Roster of "${department}" was just changed concurrently (it already has members); this dissolve did not run, please re-confirm the roster`);
					}
					promotedChildDepartments = childDepartments(disk, department).map((child) => child.name);
					dissolveDepartment(disk, department);
				});
			} catch (error) {
				return { ok: false, message: (error as Error).message };
			}
			await this.refreshDissolvedChildDepartments(promotedChildDepartments, beforeBindings);
			removeDepartmentBoard(this.host.paths, department);
			removeDepartmentBoardSnapshot(this.host.paths, department);
			this.host.onChange();
			const worktreeNotice = this.dissolvedWorktreeNotice(department);
			return {
				ok: true,
				message: `Dissolved empty department "${department}"${worktreeNotice ? `\n⚠ ${worktreeNotice}` : ""}`,
				messageZh: `已解散空部门「${department}」${worktreeNotice ? `\n⚠ ${worktreeNotice}` : ""}`,
			};
		}
		const firedAt = Date.now();
		const deadline = firedAt + RECALL_WINDOW_MS;
		// Like fire: concurrent changes during the stop are all stopped by "in-lock re-read + generation re-validation".
		const generations = names.map((name) => ({ name, generation: this.host.team.members[name]?.generation ?? 1 }));
		const archives = names.map((name) => {
			const member = this.host.team.members[name];
			if (!member) throw new Error(`unknown member: ${name}`);
			// Compute only, never write: as with fire, persisting happens in the finish callback.
			return this.collectArchive(member, "suspend", firedAt, deadline);
		});
		let beforeBindings = new Map<string, string>();
		let promotedChildDepartments: string[] = [];
		const out = await this.stopMemberWork(names, (stopped, assigned, targets) => {
			let fired: Member[] = [];
			let manager: string | undefined;
			let removedStopped: UnifiedTaskRecord[] = [];
			const cleanup = this.commitRosterChange((disk) => {
				beforeBindings = this.teamBindingMap(disk);
				const current = membersOf(disk, department);
				if (current.length !== names.length || current.some((member) => !names.includes(member.name))) {
					throw new Error(`Roster of "${department}" changed; please re-confirm the dissolve list`);
				}
				for (const target of generations) {
					const live = disk.members[target.name];
					if (!live || (live.generation ?? 1) !== target.generation) {
						throw new Error(`Roster changed: ${target.name} is now a different generation; this dissolve did not run`);
					}
				}
				// Like fire: ledger cleanup happens in afterSave (in-lock, after `saveTeamNow`).
				const deptRec = disk.departments.find((entry) => entry.name === department);
				manager = deptRec?.manager;
				const deptTemp = deptRec?.temporary === true;
				promotedChildDepartments = childDepartments(disk, department).map((child) => child.name);
				fired = fireMembers(disk, this.host.paths, names);
				for (const member of fired) {
					addRecall(disk, member, "suspend", {
						now: firedAt,
						windowMs: RECALL_WINDOW_MS,
						...(deptTemp ? { departmentTemporary: true } : {}),
					});
				}
				dissolveDepartment(disk, department);
			}, () => {
				removedStopped = this.clearStoppedLedger(stopped, assigned);
			});
			this.flushStoppedTaskHistory(removedStopped, "department dissolved; task stopped");
			const boardRead = readDepartmentBoardResult(this.host.paths, department);
			const boardContent = boardRead.warning ? "" : boardRead.text;
			const archive = writeDepartmentArchive(
				this.host.paths,
				department,
				this.flushArchives(archives),
				note || "department dissolved; all members on temporary leave",
				{ board: boardRead.warning ?? boardContent },
			);
			if (boardContent.trim()) {
				saveDepartmentBoardSnapshot(this.host.paths, department, boardContent, deadline);
			} else {
				removeDepartmentBoardSnapshot(this.host.paths, department);
			}
			const postCommitWarnings: string[] = [];
			if (boardRead.warning) {
				// When the board is unreadable (permission denied / error placeholder), never store the warning text as the recall snapshot, and never delete the original file and lose manual recovery.
				postCommitWarnings.push(boardRead.warning);
			} else {
				removeDepartmentBoard(this.host.paths, department);
			}
			const worktreeNotice = this.dissolvedWorktreeNotice(department);
			if (worktreeNotice) postCommitWarnings.push(worktreeNotice);
			if (manager) {
				try {
					vacateDepartment(this.host.paths, department, manager);
				} catch (error) {
					postCommitWarnings.push(`failed to register vacancy of "${department}" in the handover book: ${(error as Error).message}`);
				}
			}
			for (const member of fired) {
				this.host.handoverWaitBarrier(member.name, member.department);
				this.host.memberSnapshots.delete(member.name);
				this.host.pool.forget(member.name);
				this.host.tracker.drop(member.name);
			}
			const firedNames = new Set(fired.map((m) => m.name));
			// Reclaim any experimental scratch worktrees left behind by members leaving the active roster.
			this.host.worktrees.cleanupScratchWorktrees((entry) => Boolean(entry.owner && firedNames.has(entry.owner)));
			this.host.emitViz({
				kind: "roster_event",
				action: "fired",
				names: [...firedNames],
				actor: "boss",
				actorLabel: "boss",
				details: fired.map((m) => ({ name: m.name, codename: m.codename, role: m.role, department: m.department })),
				note: `dissolve "${department}"`,
			});
			// Ledger cleanup happens only in `clearStoppedLedger` (in-lock, after the roster commit, precisely by snapshot identity):
			// rescanning by target name here would unconditionally wipe records rewritten inside the stop window (and wipe others' new work).
			this.host.broadcastMemberContexts(false);
			this.host.checkWaitStalls();
			this.host.onChange();
			const list = fired.map((member) => `${member.codename}(${member.name})`).join(", ");
			// Like fire: hand the identities back so the caller can remove pause snapshots. The third point is "the ones actually hit on the pre-stop roster":
			// if the caller looked them up by department name via `locate`, the two lookups would diverge in the codename-reassignment window and remove others' entries.
			return {
				ok: true,
				targets,
				message: [
					`Dissolved "${department}"; ${list} put on temporary leave together (stopped running work${stopped.size ? `, cancelled ${stopped.size} task(s)` : ""})`,
					`Archived: ${archive}`,
					`Whole department can be recalled within ${Math.round(RECALL_WINDOW_MS / 60000)} min: /steward recall --dept ${department}; otherwise members leave automatically.`,
					...(cleanup ? [`⚠ Ledger cleanup incomplete (roster already applied; late/stale tasks may still sit in the ledger): ${cleanup.message}`] : []),
					...postCommitWarnings.map((w) => `⚠ ${w}`),
				].join("\n"),
					messageZh: [
						`已解散「${department}」，${list} 一起暂离（停掉在跑的活${stopped.size ? `，取消 ${stopped.size} 条任务` : ""}）`,
						`归档：${archive}`,
						`${Math.round(RECALL_WINDOW_MS / 60000)} 分钟内可整部门召回：/steward recall --dept ${department}；逾期自动离职。`,
						...(cleanup ? [`⚠ 账本清理未完成（花名册已生效，晚到/残留的工单可能仍挂在账本里）：${cleanup.message}`] : []),
						...postCommitWarnings.map((w) => `⚠ ${w}`),
					].join("\n"),
				archive,
			};
		}).catch((error: Error) => ({ ok: false, message: error.message }));
		if (out.ok) await this.refreshDissolvedChildDepartments(promotedChildDepartments, beforeBindings);
		return out;
	}

	/**
	 * `recall()`'s in-lock commit: isomorphic to `commitRosterChange` (re-read the latest roster inside the lock, sync memory outside it),
	 * but the **persist timing is left to `apply`**.
	 *
	 * Two kinds of recall outcome must be persisted together with the same disk copy read: really putting members back, and "the recall did not succeed
	 * but an overdue record was cleaned". So it cannot reuse `commitRosterChange`'s unconditional `saveTeamNow` after `apply`,
	 * nor can overdue cleanup be left outside the lock for a separate `save()` — that is exactly the window swallowed in reverse by `mergeTeam`'s stale merge.
	 *
	 * An `apply` error abandons the whole call (nothing written inside the lock); memory is not synced outside it; **only** synchronous code may run inside the lock.
	 */
	private commitRecall(apply: (disk: Team) => void): void {
		const paths = this.host.paths;
		const next = withStateLock(paths, () => {
			const disk = loadTeam(paths);
			apply(disk);
			return disk;
		});
		Object.assign(this.host.team, next);
		this.host.markRosterSaved();
	}

	async recall(target: string, options: { department?: boolean } = {}): Promise<{
		ok: boolean;
		message: string;
		/** The original Chinese receipt text before migration (CLI human-visible side only; the model side strips it via `stripMessageZh`). */
		messageZh?: string;
	}> {
		this.host.reload();
		const paths = this.host.paths;
		const maxTeamSize = this.host.config.maxTeamSize;
		let failure: string | undefined;
		const restored: Member[] = [];
		const revivedDepartments: string[] = [];
		const recallStartedAt = Date.now();
		let beforeBindings = new Map<string, string>();
		try {
			this.commitRecall((disk) => {
				// Overdue cleanup, budget check, putting members back, session-file recompute and persisting are all done inside the same lock against the same latest roster:
				// changing memory and then `save()` would take the stale merge, and the tombstone on disk would delete just-recalled members in reverse.
				const expired = expireRecalls(disk);
				const wanted = options.department
					? recallsOf(disk).filter((entry) => (entry.member.department ?? "") === target)
					: recallsOf(disk).filter((entry) => entry.name === target || entry.member.codename === target);
				if (wanted.length === 0) {
					const why =
						expired.length > 0
							? ` (the ${Math.round(RECALL_WINDOW_MS / 60000)} min recall window has passed for ${expired.map((e) => e.name).join(", ")}; they left automatically)`
							: "";
					failure = `No member to recall "${target}"${why}`;
					// Overdue archiving is itself a real change: it must be persisted even when this recall failed (existing behavior).
					if (expired.length > 0) saveTeamNow(paths, disk);
					return;
				}
				const active = Object.keys(disk.members).length;
				if (active + wanted.length > maxTeamSize) {
					failure = `Recall would exceed the hard active limit ${maxTeamSize} (currently ${active}, recalling ${wanted.length})`;
					if (expired.length > 0) saveTeamNow(paths, disk);
					return;
				}
				if (options.department) {
					const names = [...new Set(wanted.map((entry) => entry.member.department ?? "").filter(Boolean))];
					for (const name of names) {
						reviveDepartment(disk, name);
						if (!disk.departments.some((dept) => dept.name === name)) {
							const isTempDept = wanted.some(
								(entry) => (entry.member.department ?? "") === name && entry.departmentTemporary === true,
							);
							disk.departments.push({ name, manager: "", members: [], ...(isTempDept ? { temporary: true } : {}) });
							revivedDepartments.push(name);
						}
					}
				}
				beforeBindings = this.teamBindingMap(disk);
				const ordered = [...wanted].sort((a, b) => Number(b.member.role === "manager") - Number(a.member.role === "manager"));
				for (const entry of ordered) {
					restored.push(restoreMember(disk, entry));
				}
				// A manual recall revives the member/department explicitly: a stale hold marker from before the leave must not purge it on the next sweep.
				for (const member of restored) {
					delete member.autoReleasePending;
					const dept = member.department ? departmentBy(disk, member.department) : undefined;
					if (dept?.autoReleasePending) delete dept.autoReleasePending;
				}
				// The restore turn and the post-restart load must use the same session file: `restoreMember()` inherits the sessionFile from the recall entry at fire time
				// as-is (old flat layout), while a restart goes through `loadTeam()` → `normalizeSessionFiles()` and recomputes affiliation from the current roster.
				// Without recomputing here by the same rule, the history written in the restore turn lands in the old flat file while a restart points to the split directory.
				// It must apply to disk (the copy about to be written), otherwise session-file affiliation is wrong after a restart.
				for (const member of restored) {
					member.sessionFile = memberSessionFile(paths, disk, member.name, member.generation ?? 1, member.sessionFile || undefined);
				}
				saveTeamNow(paths, disk);
			});
		} catch (error) {
			return { ok: false, message: (error as Error).message };
		}
		if (failure) return { ok: false, message: failure };
		// For whole-department recall of a department just restored, restore the original department board from the pause snapshot (before wire / broadcastMemberContexts, so members see it immediately).
		for (const name of revivedDepartments) {
			const existingBoard = readDepartmentBoardResult(paths, name);
			if (existingBoard.warning || existingBoard.text.trim()) continue;
			const snapshot = takeDepartmentBoardSnapshot(paths, name, recallStartedAt);
			if (snapshot !== undefined) writeDepartmentBoard(paths, name, snapshot);
		}
		for (const member of restored) {
			this.host.wire(member);
			this.host.tracker.markAlive(member.name);
			this.host.tracker.hydrateMember(member);
		}
		if (restored.length > 0) {
			this.host.emitViz({
				kind: "roster_event",
				action: "recalled",
				names: restored.map((m) => m.name),
				actor: "boss",
				actorLabel: "boss",
				details: restored.map((m) => ({ name: m.name, codename: m.codename, role: m.role, department: m.department })),
			});
			this.host.broadcastMemberContexts(false);
		}
		this.host.onChange();
		const who = restored.map((m) => `${m.codename}(${m.name})`).join("、");
		const direct = restored.filter((m) => !m.department).map((m) => m.codename);
		const depts = [...new Set(restored.map((m) => m.department).filter(Boolean))] as string[];
		const hints: string[] = [];
		const hintsZh: string[] = [];
		for (const name of depts) {
			const dept = this.host.team.departments.find((d) => d.name === name);
			if (dept && !dept.manager) {
				hints.push(`"${name}" has no manager yet: /steward dept lead ${name} <member>`);
				hintsZh.push(`「${name}」还没有部长：/steward dept lead ${name} <成员>`);
			}
		}
		const head =
			direct.length > 0
				? `Recalled ${who} (original codename and session; original department not restored, now boss direct)`
				: `Recalled ${who} (original department, codename and session restored)`;
		const headZh =
			direct.length > 0
				? `已召回 ${who}（原代号、原会话；原部门未恢复，现在直属 boss）`
				: `已召回 ${who}（恢复原部门、原代号、原会话）`;
		for (const member of restored) {
			if (member.role !== "manager" || !member.department) continue;
			const dept = this.host.team.departments.find((d) => d.name === member.department);
			if (!dept || dept.manager !== member.name) continue;
			await this.host.reconcileHomeBinding(member.name);
			const delivered = await this.deliverHandover(dept.name);
			const summary = this.handoverSummary(dept.name, delivered);
			if (summary) {
				hints.push(`「${dept.name}」${summary}`);
				hintsZh.push(`「${dept.name}」${summary}`);
			}
		}
		if (restored.length > 0) {
			const recalledDepartments = [...new Set(restored.map((member) => member.department).filter(Boolean))] as string[];
			await this.refreshSubordinateBindings(
				this.changedBindingNames(
					recalledDepartments,
					beforeBindings,
					restored.map((member) => member.name),
				),
			);
		}
		return { ok: true, message: [head, ...hints].join("\n"), messageZh: [headZh, ...hintsZh].join("\n") };
	}

	/** Collect a department and all its descendant departments in post-order (deepest children first, `rootDeptName` last). */
	private collectTemporarySubtreePostOrder(team: Team, rootDeptName: string): Department[] {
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

	private setMemberAutoReleasePending(name: string, pending: boolean): void {
		const current = this.host.team.members[name];
		if (!current || Boolean(current.autoReleasePending) === pending) return;
		try {
			this.commitRosterChange((disk) => {
				const live = disk.members[name];
				if (!live || !live.temporary) return;
				if (pending) live.autoReleasePending = true;
				else delete live.autoReleasePending;
			});
		} catch {
			// Best-effort marker update; must not break the surrounding settlement.
		}
	}

	private setDepartmentAutoReleasePending(deptName: string, pending: boolean): void {
		const current = departmentBy(this.host.team, deptName);
		if (!current || Boolean(current.autoReleasePending) === pending) return;
		try {
			this.commitRosterChange((disk) => {
				const live = departmentBy(disk, deptName);
				if (!live || !live.temporary) return;
				if (pending) live.autoReleasePending = true;
				else delete live.autoReleasePending;
			});
		} catch {
			// Best-effort marker update; must not break the surrounding settlement.
		}
	}

	/**
	 * Clear any deferred auto-release marker when new work is dispatched to a temporary member or to a temporary department's manager.
	 * Dispatching to subordinate staff must keep the department marker: the manager already finished, so that staff task is the work the hold is waiting on.
	 */
	clearAutoReleasePending(target: string): void {
		if (!target || target === "boss" || this.host.stopped || this.host.closing) return;
		this.host.reload();
		const member = this.host.team.members[target];
		if (!member) return;
		const dept = departmentBy(this.host.team, departmentOf(member));
		const memberNeedsClear = member.autoReleasePending === true;
		const deptNeedsClear = Boolean(dept?.temporary && dept.autoReleasePending === true && dept.manager === target);
		if (!memberNeedsClear && !deptNeedsClear) return;
		try {
			this.commitRosterChange((disk) => {
				const liveMember = disk.members[target];
				if (liveMember?.autoReleasePending) delete liveMember.autoReleasePending;
				const liveDept = liveMember ? departmentBy(disk, departmentOf(liveMember)) : undefined;
				if (liveDept?.temporary && liveDept.autoReleasePending && liveDept.manager === target) {
					delete liveDept.autoReleasePending;
				}
			});
		} catch {
			// Best-effort marker clear; never block task creation.
		}
	}

	private openTasksForTargets(
		memberNames: ReadonlySet<string>,
		memberGenerations: ReadonlyMap<string, number>,
		ignoreTaskId?: string,
	): Array<{ taskId: string; target: string }> {
		const found = new Map<string, { taskId: string; target: string }>();
		for (const [taskId, rec] of this.host.assignedTasks) {
			if (ignoreTaskId && taskId === ignoreTaskId) continue;
			if (!memberNames.has(rec.target)) continue;
			const expectedGen = memberGenerations.get(rec.target) ?? 1;
			if (rec.generation !== undefined && rec.generation !== expectedGen) continue;
			found.set(taskId, { taskId, target: rec.target });
		}
		for (const [taskId, job] of this.host.pending) {
			if (ignoreTaskId && taskId === ignoreTaskId) continue;
			if (!memberNames.has(job.target) || found.has(taskId)) continue;
			const expectedGen = memberGenerations.get(job.target) ?? 1;
			if (job.generation !== undefined && job.generation !== expectedGen) continue;
			found.set(taskId, { taskId, target: job.target });
		}
		return [...found.values()];
	}

	/**
	 * Automatically release a standalone temporary member (`member.temporary === true` and not inside a temporary department)
	 * once all of their assigned tasks are settled and no unmerged worktrees or running `bg_task`s remain.
	 * Preserves deliverables, archives, task history, metrics, and session logs without adding 30-min recall clutter.
	 */
	async autoReleaseTemporaryMember(
		name: string,
		options: { actor?: string; triggeredByTaskId?: string } = {},
	): Promise<{ released: boolean; deferred?: boolean; note?: string }> {
		if (this.host.stopped || this.host.closing) return { released: false };
		const lockKey = `m:${name}`;
		if (this.releasingTempTargets.has(lockKey)) return { released: false };
		this.releasingTempTargets.add(lockKey);
		try {
			this.host.reload();
			this.host.reloadAssignedTasks();
			const member = this.host.team.members[name];
			if (!member || member.name === "boss" || !member.temporary) return { released: false };
			const dept = departmentBy(this.host.team, departmentOf(member));
			if (dept?.temporary) {
				// Staff inside a temporary department follow the department lifecycle, not individual release.
				return { released: false };
			}
			const gen = member.generation ?? 1;
			const openTasks = this.openTasksForTargets(new Set([name]), new Map([[name, gen]]), options.triggeredByTaskId);
			if (openTasks.length > 0) return { released: false };

			if (this.host.hasRunningBgTasks(name)) {
				this.setMemberAutoReleasePending(name, true);
				return {
					released: false,
					deferred: true,
					note: `[temp hold] Temporary member ${member.codename}(${name}) still has running bg_task(s); auto-release deferred until they finish.`,
				};
			}

			const memberWorktrees = this.host
				.worktreeList()
				.filter(
					(wt) =>
						!isScratchWorktree(wt) &&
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
				this.setMemberAutoReleasePending(name, true);
				const list = unmerged.map((wt) => `${wt.taskId} (${wt.branch || wt.path})`).join(", ");
				return {
					released: false,
					deferred: true,
					note: `[temp hold] Temporary member ${member.codename}(${name}) still has unmerged worktree(s): ${list}; merge or drop them first and the member will be released automatically.`,
				};
			}
			// Persist the hold before the first await so a stop landing mid-settlement still leaves a durable marker for restart.
			this.setMemberAutoReleasePending(name, true);
			for (const wt of emptyWorktrees) {
				if (this.host.stopped || this.host.closing) return { released: false };
				const dropped = await this.host.settleWorktree(wt.taskId, "drop", { skipTempSweep: true });
				if (!dropped.ok) {
					this.setMemberAutoReleasePending(name, true);
					return {
						released: false,
						deferred: true,
						note: `[temp hold] Temporary member ${member.codename}(${name}) auto-release deferred: could not clean empty worktree ${wt.taskId} (${dropped.message}).`,
					};
				}
			}

			if (this.host.stopped || this.host.closing) return { released: false };
			const now = Date.now();
			const archive = this.collectArchive(
				member,
				"fire",
				now,
				now,
				`Temporary member ${member.codename} completed assigned work and was released automatically.`,
			);
			const actor = options.actor ?? "boss";
			const actorLabel = actor === "boss" ? "boss" : this.host.codenameOf(actor);
			const out = await this.stopMemberWork([name], (stopped, assigned) => {
				let fired: Member[] = [];
				let removedStopped: UnifiedTaskRecord[] = [];
				this.commitRosterChange((disk) => {
					if (this.host.stopped || this.host.closing) {
						throw new Error("runtime stopped; temporary auto-release skipped");
					}
					const live = disk.members[name];
					if (!live || (live.generation ?? 1) !== gen || !live.temporary) {
						throw new Error(`temporary member ${name} changed concurrently; auto-release skipped`);
					}
					if (departmentBy(disk, departmentOf(live))?.temporary) {
						throw new Error(`temporary member ${name} moved into a temporary department; auto-release skipped`);
					}
					const liveLedger = readTaskLedger(this.host.paths);
					for (const rec of liveLedger.values()) {
						if (rec.target !== name) continue;
						if (rec.generation !== undefined && rec.generation !== gen) continue;
						throw new Error(`temporary member ${name} received a new task (${rec.taskId}); auto-release skipped`);
					}
					fired = fireMembers(disk, this.host.paths, [name]);
					const archivedMap = Object.assign(Object.create(null) as Record<string, number>, disk.archived);
					for (const m of fired) archivedMap[m.name] = now;
					disk.archived = archivedMap;
				}, () => {
					removedStopped = this.clearStoppedLedger(stopped, assigned);
				});
				this.flushStoppedTaskHistory(removedStopped, "temporary member auto-released");
				this.flushArchives([archive]);
				for (const m of fired) {
					this.host.handoverWaitBarrier(m.name, m.department);
					this.host.memberSnapshots.delete(m.name);
					this.host.pool.forget(m.name);
					this.host.tracker.drop(m.name);
				}
				const firedNames = new Set(fired.map((m) => m.name));
				this.host.worktrees.cleanupScratchWorktrees((entry) => Boolean(entry.owner && firedNames.has(entry.owner)));
				this.host.emitViz({
					kind: "roster_event",
					action: "fired",
					names: [...firedNames],
					actor,
					actorLabel,
					details: fired.map((m) => ({ name: m.name, codename: m.codename, role: m.role, department: m.department })),
					note: "temporary auto-release",
				});
				if (actor !== "boss") this.host.markBossExternalStateChange();
				this.host.broadcastMemberContexts(false);
				this.host.checkWaitStalls();
				this.host.onChange();
				return {
					released: true,
					note: `[temp released] Auto-released temporary member ${member.codename}(${member.name}) (deliverables and history preserved).`,
				};
			}).catch(() => ({ released: false as const }));
			return out;
		} finally {
			this.releasingTempTargets.delete(lockKey);
		}
	}

	/**
	 * Automatically dissolve a temporary department (and any nested temporary sub-departments) once its manager's tasks are settled
	 * and no open subordinate tasks, running `bg_task`s, or unmerged worktrees remain.
	 * Preserves deliverables, archives, task history, metrics, and session logs without adding 30-min recall clutter.
	 */
	async autoDissolveTemporaryDepartment(
		deptName: string,
		options: { actor?: string; triggeredByTaskId?: string } = {},
	): Promise<{ released: boolean; deferred?: boolean; note?: string }> {
		if (this.host.stopped || this.host.closing) return { released: false };
		const lockKey = `d:${deptName}`;
		if (this.releasingTempTargets.has(lockKey)) return { released: false };
		this.releasingTempTargets.add(lockKey);
		try {
			this.host.reload();
			this.host.reloadAssignedTasks();
			const rootDept = departmentBy(this.host.team, deptName);
			if (!rootDept || !rootDept.temporary) return { released: false };

			const subtreeDepts = this.collectTemporarySubtreePostOrder(this.host.team, deptName);
			if (subtreeDepts.some((d) => !d.temporary)) return { released: false };
			const subtreeDeptNames = new Set(subtreeDepts.map((d) => d.name));
			const subtreeMembers: Member[] = [];
			for (const d of subtreeDepts) {
				for (const m of membersOf(this.host.team, d.name)) {
					subtreeMembers.push(m);
				}
			}
			const memberNames = subtreeMembers.map((m) => m.name);
			const memberNameSet = new Set(memberNames);
			const memberGenerations = new Map(subtreeMembers.map((m) => [m.name, m.generation ?? 1]));

			const openTasks = this.openTasksForTargets(memberNameSet, memberGenerations, options.triggeredByTaskId);
			if (openTasks.length > 0) {
				const managerStillBusy = Boolean(rootDept.manager && openTasks.some((t) => t.target === rootDept.manager));
				if (managerStillBusy) {
					// The temporary manager still holds another open mission; do not dissolve or mark deferred yet.
					return { released: false };
				}
				this.setDepartmentAutoReleasePending(deptName, true);
				const taskList = openTasks.slice(0, 5).map((t) => `${t.taskId}(${this.host.codenameOf(t.target)})`).join(", ");
				return {
					released: false,
					deferred: true,
					note: `[temp hold] Temporary department "${deptName}" still has ${openTasks.length} open subordinate task(s) (${taskList}${openTasks.length > 5 ? "…" : ""}); auto-dissolve deferred until settled.`,
				};
			}

			const runningBgOwners = memberNames.filter((n) => this.host.hasRunningBgTasks(n));
			if (runningBgOwners.length > 0) {
				this.setDepartmentAutoReleasePending(deptName, true);
				const owners = runningBgOwners.map((n) => `${this.host.codenameOf(n)}(${n})`).join(", ");
				return {
					released: false,
					deferred: true,
					note: `[temp hold] Temporary department "${deptName}" still has running bg_task(s) (${owners}); auto-dissolve deferred until they finish.`,
				};
			}

			const allWorktrees = this.host.worktreeList();
			const deptWorktrees: WorktreeRecord[] = [];
			for (const d of subtreeDepts) {
				const wt = this.host.departmentWorktreeOf(d.name);
				if (wt) deptWorktrees.push(wt);
			}
			const deptWtIds = new Set(deptWorktrees.map((wt) => wt.taskId));
			const deptWtPaths = new Set(deptWorktrees.map((wt) => wt.path));
			const childWorktrees = allWorktrees.filter(
				(wt) =>
					!isScratchWorktree(wt) &&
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
				this.setDepartmentAutoReleasePending(deptName, true);
				const list = unmerged.map((wt) => `${wt.taskId} (${wt.branch || wt.path})`).join(", ");
				return {
					released: false,
					deferred: true,
					note: `[temp hold] Temporary department "${deptName}" still has unmerged worktree(s): ${list}; merge or drop them first and the temporary department will dissolve automatically.`,
				};
			}
			// Persist the hold before the first await so a stop landing mid-settlement still leaves a durable marker for restart.
			this.setDepartmentAutoReleasePending(deptName, true);
			// Drop empty child worktrees before empty department worktrees (children first, deepest dept first).
			for (const wt of [...emptyChildWts, ...emptyDeptWts]) {
				if (this.host.stopped || this.host.closing) return { released: false };
				const dropped = await this.host.settleWorktree(wt.taskId, "drop", { skipTempSweep: true });
				if (!dropped.ok) {
					this.setDepartmentAutoReleasePending(deptName, true);
					return {
						released: false,
						deferred: true,
						note: `[temp hold] Temporary department "${deptName}" auto-dissolve deferred: could not clean empty worktree ${wt.taskId} (${dropped.message}).`,
					};
				}
			}

			if (this.host.stopped || this.host.closing) return { released: false };
			const now = Date.now();
			const actor = options.actor ?? "boss";
			const actorLabel = actor === "boss" ? "boss" : this.host.codenameOf(actor);
			const finalizeBoardsAndHandover = (
				flushedByDept: ReadonlyMap<string, Array<{ file: ArchiveFile; path: string }>>,
			): void => {
				for (const d of subtreeDepts) {
					const boardRead = readDepartmentBoardResult(this.host.paths, d.name);
					const boardContent = boardRead.warning ? "" : boardRead.text;
					const deptArchives = flushedByDept.get(d.name) ?? [];
					if (deptArchives.length > 0 || boardContent.trim()) {
						try {
							writeDepartmentArchive(
								this.host.paths,
								d.name,
								deptArchives,
								`Temporary department "${d.name}" completed its mission and dissolved automatically.`,
								{ board: boardRead.warning ?? boardContent },
							);
						} catch {
							// Best-effort department archive; individual deliverables and task-history remain intact.
						}
					}
					if (!boardRead.warning) removeDepartmentBoard(this.host.paths, d.name);
					removeDepartmentBoardSnapshot(this.host.paths, d.name);
					try {
						clearDepartmentHandover(this.host.paths, d.name);
					} catch {
						// Best-effort handover cleanup.
					}
				}
			};

			if (memberNames.length === 0) {
				try {
					this.commitRosterChange((disk) => {
						if (this.host.stopped || this.host.closing) {
							throw new Error("runtime stopped; temporary department auto-dissolve skipped");
						}
						const liveRoot = departmentBy(disk, deptName);
						if (!liveRoot || !liveRoot.temporary) {
							throw new Error(`temporary department "${deptName}" no longer exists`);
						}
						for (const d of subtreeDepts) {
							if (membersOf(disk, d.name).length > 0) {
								throw new Error(`temporary department "${d.name}" received members concurrently`);
							}
						}
						for (const d of subtreeDepts) {
							if (departmentBy(disk, d.name)) dissolveDepartment(disk, d.name, now);
						}
					});
				} catch {
					return { released: false };
				}
				finalizeBoardsAndHandover(new Map());
				if (actor !== "boss") this.host.markBossExternalStateChange();
				this.host.broadcastMemberContexts(false);
				this.host.onChange();
				return {
					released: true,
					note: `[temp released] Temporary department "${deptName}" auto-dissolved (deliverables, archives, and history preserved).`,
				};
			}

			const archives = subtreeMembers.map((m) =>
				this.collectArchive(
					m,
					"suspend",
					now,
					now,
					`Temporary department "${deptName}" completed its mission and dissolved automatically.`,
				),
			);

			const out = await this.stopMemberWork(memberNames, (stopped, assigned) => {
				let fired: Member[] = [];
				let removedStopped: UnifiedTaskRecord[] = [];
				this.commitRosterChange((disk) => {
					if (this.host.stopped || this.host.closing) {
						throw new Error("runtime stopped; temporary department auto-dissolve skipped");
					}
					const liveRoot = departmentBy(disk, deptName);
					if (!liveRoot || !liveRoot.temporary) {
						throw new Error(`temporary department "${deptName}" changed concurrently; auto-dissolve skipped`);
					}
					const liveSubtree = this.collectTemporarySubtreePostOrder(disk, deptName);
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
					const liveLedger = readTaskLedger(this.host.paths);
					for (const rec of liveLedger.values()) {
						if (!memberNameSet.has(rec.target)) continue;
						const expectedGen = memberGenerations.get(rec.target) ?? 1;
						if (rec.generation !== undefined && rec.generation !== expectedGen) continue;
						throw new Error(`temporary department "${deptName}" has new open task ${rec.taskId}; auto-dissolve skipped`);
					}
					fired = fireMembers(disk, this.host.paths, memberNames);
					const archivedMap = Object.assign(Object.create(null) as Record<string, number>, disk.archived);
					for (const m of fired) archivedMap[m.name] = now;
					disk.archived = archivedMap;
					for (const d of subtreeDepts) {
						if (departmentBy(disk, d.name)) dissolveDepartment(disk, d.name, now);
					}
				}, () => {
					removedStopped = this.clearStoppedLedger(stopped, assigned);
				});
				this.flushStoppedTaskHistory(removedStopped, `temporary department "${deptName}" auto-dissolved`);
				const flushedArchives = this.flushArchives(archives);
				const flushedByDept = new Map<string, Array<{ file: ArchiveFile; path: string }>>();
				for (const item of flushedArchives) {
					const dName = item.file.department || deptName;
					const list = flushedByDept.get(dName);
					if (list) list.push(item);
					else flushedByDept.set(dName, [item]);
				}
				finalizeBoardsAndHandover(flushedByDept);
				for (const m of fired) {
					this.host.handoverWaitBarrier(m.name, m.department);
					this.host.memberSnapshots.delete(m.name);
					this.host.pool.forget(m.name);
					this.host.tracker.drop(m.name);
				}
				const firedNames = new Set(fired.map((m) => m.name));
				this.host.worktrees.cleanupScratchWorktrees((entry) => Boolean(entry.owner && firedNames.has(entry.owner)));
				this.host.emitViz({
					kind: "roster_event",
					action: "fired",
					names: [...firedNames],
					actor,
					actorLabel,
					details: fired.map((m) => ({ name: m.name, codename: m.codename, role: m.role, department: m.department })),
					note: `temporary department "${deptName}" auto-dissolved`,
				});
				if (actor !== "boss") this.host.markBossExternalStateChange();
				this.host.broadcastMemberContexts(false);
				this.host.checkWaitStalls();
				this.host.onChange();
				const who = fired.map((m) => `${m.codename}(${m.name})`).join(", ");
				const subDepts = subtreeDepts.filter((d) => d.name !== deptName).map((d) => d.name);
				const subNote = subDepts.length > 0 ? ` (including sub-department(s): ${subDepts.join(", ")})` : "";
				return {
					released: true,
					note: `[temp released] Temporary department "${deptName}"${subNote} auto-dissolved (${who}; deliverables, archives, and history preserved).`,
				};
			}).catch(() => ({ released: false as const }));
			return out;
		} finally {
			this.releasingTempTargets.delete(lockKey);
		}
	}

	/** Unified post-settlement hook (`finish_task(done)` & explorer auto-close) for temporary members and temporary departments. */
	async releaseTemporaryAfterTask(
		target: string,
		options: { actor?: string; triggeredByTaskId?: string } = {},
	): Promise<{ released: boolean; deferred?: boolean; note?: string }> {
		if (!target || target === "boss" || this.host.stopped || this.host.closing) return { released: false };
		this.host.reload();
		const member = this.host.team.members[target];
		if (!member) return { released: false };
		const deptName = departmentOf(member);
		const dept = deptName ? departmentBy(this.host.team, deptName) : undefined;
		if (dept?.temporary) {
			if (member.role === "manager" && dept.manager === member.name) {
				const parentTempPending = departmentAncestors(this.host.team, dept.name)
					.filter((d) => d.temporary === true && d.autoReleasePending === true)
					.map((d) => d.name);
				const res = await this.autoDissolveTemporaryDepartment(dept.name, options);
				if (res.released && parentTempPending.length > 0) {
					const extraNotes = await this.sweepDeferredTemporaryReleases({
						actor: options.actor,
						departments: parentTempPending,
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
			// Non-manager staff inside a temporary department stay warm until the temporary department's manager finishes.
			// If this temporary department (or a temporary ancestor) was already waiting for subordinate tasks to settle, re-check it now.
			const pendingDepts = [dept, ...departmentAncestors(this.host.team, dept.name)].filter(
				(d) => d.temporary === true && d.autoReleasePending === true,
			);
			if (pendingDepts.length > 0) {
				const notes = await this.sweepDeferredTemporaryReleases({
					actor: options.actor,
					departments: pendingDepts.map((d) => d.name),
				});
				if (notes.length > 0) {
					return { released: true, note: notes.join("\n") };
				}
			}
			return { released: false };
		}
		if (member.temporary) {
			return this.autoReleaseTemporaryMember(member.name, options);
		}
		return { released: false };
	}

	/** Re-check all deferred (`autoReleasePending`) temporary departments and members after a worktree settles or a `bg_task` finishes. */
	async sweepDeferredTemporaryReleases(
		options: { actor?: string; members?: readonly string[]; departments?: readonly string[] } = {},
	): Promise<string[]> {
		if (this.host.stopped || this.host.closing) return [];
		this.host.reload();
		const notes: string[] = [];
		const deptFilter = options.departments ? new Set(options.departments) : undefined;
		const memberFilter = options.members ? new Set(options.members) : undefined;
		const pendingDepts = this.host.team.departments
			.filter((d) => d.temporary === true && d.autoReleasePending === true && (!deptFilter || deptFilter.has(d.name)))
			.sort((a, b) => departmentDepth(this.host.team, b.name) - departmentDepth(this.host.team, a.name));
		for (const dept of pendingDepts) {
			const res = await this.autoDissolveTemporaryDepartment(dept.name, { actor: options.actor });
			if (res.released && res.note) notes.push(res.note);
		}
		this.host.reload();
		const pendingMembers = Object.values(this.host.team.members).filter(
			(m) =>
				m.temporary === true &&
				m.autoReleasePending === true &&
				!departmentBy(this.host.team, departmentOf(m))?.temporary &&
				(!memberFilter || memberFilter.has(m.name)),
		);
		for (const member of pendingMembers) {
			const res = await this.autoReleaseTemporaryMember(member.name, { actor: options.actor });
			if (res.released && res.note) notes.push(res.note);
		}
		return notes;
	}
}
