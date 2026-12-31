import { withStateLock } from "../project/lock.js";
import { reportFile } from "../project/paths.js";
import { upOf } from "../prompts/roles.js";
import {
	roleLabel,
	type HireDepartmentExistingMove,
	type HirePoolAttachment,
	type RoleDistillSpec,
} from "../rack/rack-protocol.js";
import type { HireApplicant, HireRequest } from "../team/approval.js";
import { authorize, locate } from "../team/authz.js";
import {
	actingSuperiorOfDepartment,
	ancestorManagersOf,
	appointManager,
	childDepartments,
	createDepartment as createDepartmentEntry,
	departmentAncestors,
	departmentBy,
	departmentDepth,
	departmentLabel,
	departmentOf,
	isDescendantDepartment,
	isSameOrDirectChildDepartment,
	membersOf,
	moveInto,
	moveMemberToDirect,
	parentOf,
} from "../team/department.js";
import {
	alignPools,
	poolBy,
	resolvePoolInScope,
	validateMemberForPool,
	validateNewPoolName,
} from "../team/pool.js";
import { loadTeam, revivePool, saveTeamNow } from "../team/team.js";
import { isPoolRole, type Member, type MemberPool, type PoolRole, type Team } from "../team/types.js";
import { isUserDirectDispatch } from "./user-origin.js";
import { poolContextPolicyLabel } from "./wf-snapshot.js";
import {
	acknowledgeHandover,
	backlog as handoverBacklog,
	clearDepartmentHandover,
	clearOrphanedDepartmentHandovers,
	departmentOfVacated,
	loadHandover,
	push as pushHandover,
	readHandover,
	renderHandover,
	vacate as vacateDepartment,
	type HandoverItem,
} from "./handover.js";
import {
	transferToDepartmentForHost,
	type DepartmentTransferRequest,
	type DepartmentTransferResult,
} from "./roster/transfer.js";
import {
	applyDirectSpanCheck,
	approveHireForHost,
	hireForHost,
	pendingApprovalForHost,
	rejectHireForHost,
	reviewHireApprovalForHost,
	type HiringHooks,
} from "./roster/hiring.js";
import {
	clearStoppedLedgerForHost,
	collectArchiveForHost,
	commitRosterChangeForHost,
	compactWorkForHost,
	dissolveEmptyDepartmentForHost,
	fireForHost,
	flushArchivesForHost,
	flushStoppedTaskHistoryForHost,
	recallForHost,
	recallsForHost,
	stopMemberWorkForHost,
	stopWorkForHost,
	suspendDepartmentForHost,
	type RecallHooks,
	type StoppedAssigned,
	type StoppedTargetIdentity,
} from "./roster/recall.js";
import {
	autoDissolveTemporaryDepartmentForHost,
	autoReleaseTemporaryMemberForHost,
	clearAutoReleasePendingForHost,
	releaseTemporaryAfterTaskForHost,
	scheduleTemporaryDepartmentReleaseSweep,
	sweepDeferredTemporaryReleasesForHost,
	type TemporaryReleaseHooks,
	type TemporaryReleaseResult,
} from "./roster/temporary-release.js";
import type { HireInput, HireResult, RuntimeHost } from "./runtime-types.js";
import {
	isNotificationStillValid,
	type NotificationWorkflowStateView,
	type QueuedFollowUp,
} from "./followup-batch.js";
import { readWorkflowLedgerStrict } from "./graph-store.js";
import { readTaskLedger, type UnifiedTaskRecord } from "./task-store.js";
import { assertPoolLastMemberGuard } from "./tasks/pool-scheduler.js";

export type { StoppedAssigned, StoppedTargetIdentity };

/** Historical alias department names: they are not real departments; writing to their handover book only creates a black hole nobody replays. */
const LEGACY_DIRECT_NAMES = new Set(["general", "全局", "默认"]);

/**
 * Controller for team staffing, approvals, pause/recall and department handover.
 */
export class RosterController {
	/** `preserveFollowUps` may persist only once, at shutdown. */
	private followUpsPreserved = false;
	/** Reentrancy guard for concurrent auto-release / auto-dissolve checks (`m:<name>` / `d:<dept>`). */
	private readonly releasingTempTargets = new Map<string, Promise<TemporaryReleaseResult>>();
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
	 * 2. Force-refresh the `[ORDON ACTIVE]` injected block of affected members;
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
			const notice = `[ordon] Org change notice: ${reasonFor(member)}. Current identity: ${roleLabel(member.role, "en")} (${member.role}), affiliation: ${departmentLabel(member, "en")}, direct lead: ${upLabel}, chain: ${chain}. Your [ORDON ACTIVE] roster block has been updated; continue current work and follow the new structure for collaboration and reports.`;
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
			// When an intermediate department is vacant, ordinary members at every level below it are directly managed by a higher manager; looking at the incumbent child.manager alone is not enough.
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
						...(entry.receiptVersion !== undefined ? { receiptVersion: entry.receiptVersion } : {}),
						...(entry.receiptsDone?.length ? { receiptsDone: [...entry.receiptsDone] } : {}),
						...(entry.guard ? { guard: entry.guard } : {}),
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
			let revivedDissolvedDepartment = false;
			const vacatedDepartments: Array<{ department: string; manager: string }> = [];
			// Temporary departments that lose their manager by this creation: their staff carry the departure marker, but no
			// event fires until some task/bg_task/worktree settles, so schedule the release sweep for the live session.
			const vacatedTempDepartments = new Set<string>();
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
						throw new Error(
							`No member "${manager}": dept only organizes seated members; to hire a new manager into a new department, use hire({ departments: [{ name: "${name.trim()}", manager: { name: "${manager.trim()}" }, existingMembers: [...] }] })`,
						);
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
						if (!m) {
							throw new Error(
								`No member "${token}": dept only organizes seated members; to hire new members into a department, use hire({ departments: [{ name: "${name.trim()}", ... }] })`,
							);
						}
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
					const managerVacatedOldDept =
						managerOldDept && managerOldDept.manager === resolvedManager.name ? managerOldDept : undefined;
					if (managerVacatedOldDept) {
						vacatedDepartments.push({ department: managerVacatedOldDept.name, manager: resolvedManager.name });
					}
					revivedDissolvedDepartment = Boolean(disk.dissolvedDep && Object.hasOwn(disk.dissolvedDep, name.trim()));
					const removedMembers = new Set<string>([
						resolvedManager.name,
						...extraMembers
							.filter((m) => departmentOf(m) !== name.trim())
							.map((m) => m.name),
					]);
					assertPoolLastMemberGuard(disk, removedMembers, () => readTaskLedger(paths));
					const dept = createDepartmentEntry(disk, paths, {
						name,
						manager: resolvedManager.name,
						parent: effectiveParent,
						maxDepth,
						...(options.temporary !== undefined ? { temporary: options.temporary } : {}),
					});
					// Moving a temporary department's manager into one of its own (new) sub-departments keeps the manager inside
					// the original temporary subtree; releasing the vacated parent would dissolve that fresh child and fire it.
					if (
						managerVacatedOldDept &&
						managerVacatedOldDept.temporary === true &&
						!isDescendantDepartment(disk, dept.name, managerVacatedOldDept.name)
					) {
						vacatedTempDepartments.add(managerVacatedOldDept.name);
					}
					for (const m of extraMembers) {
						const extraFrom = departmentOf(m);
						const extraOldDept = extraFrom ? departmentBy(disk, extraFrom) : undefined;
						const extraVacatedOldDept = extraOldDept && extraOldDept.manager === m.name ? extraOldDept : undefined;
						if (extraVacatedOldDept) {
							vacatedDepartments.push({ department: extraVacatedOldDept.name, manager: m.name });
							if (
								extraVacatedOldDept.temporary === true &&
								!isDescendantDepartment(disk, dept.name, extraVacatedOldDept.name)
							) {
								vacatedTempDepartments.add(extraVacatedOldDept.name);
							}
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
			// A same-name department rebuilt over a dissolved one must never inherit the old department's handover inbox.
			if (revivedDissolvedDepartment) {
				try {
					clearDepartmentHandover(paths, deptName);
				} catch {
					// Best-effort cleanup; the periodic/startup orphan sweep retries it.
				}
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
			if (vacatedTempDepartments.size > 0) {
				scheduleTemporaryDepartmentReleaseSweep(this.host, actor, [...vacatedTempDepartments]);
			}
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

	/**
	 * Pre-flight validate department creation / existing-member moves BEFORE any `hire` runs so a typo,
	 * scope violation, duplicate target, or temporary/standing mismatch fails atomically without leaving
	 * behind an orphaned newly hired manager or staff member.
	 */
	validateExistingDepartmentMoves(
		specs: ReadonlyArray<{
			department: string;
			parent?: string;
			temporary?: boolean;
			members: readonly string[];
			creatingDept?: boolean;
		}>,
		actor = "boss",
		plannedNewDepartments?: ReadonlyMap<string, { parent?: string; temporary?: boolean }>,
		replenishedPoolNames?: ReadonlySet<string>,
	): { ok: true } | { ok: false; message: string } {
		const disk = this.host.reload();
		const maxDepth = this.host.config.maxDepartmentDepth;
		let actorDept = "";
		if (actor !== "boss") {
			const verdict = authorize(disk, { from: actor, action: "dept" });
			if (!verdict.ok) return { ok: false, message: verdict.reason ?? "no permission to reorganize departments" };
			const actorMember = disk.members[actor];
			actorDept = actorMember ? departmentOf(actorMember) : "";
			if (!actorDept) return { ok: false, message: "Cannot find your department; cannot reorganize sub-departments" };
		}

		const assignedAcrossBatch = new Map<string, string>();
		for (const spec of specs) {
			const deptName = spec.department.trim();
			if (!deptName) return { ok: false, message: "department name cannot be empty" };
			if (deptName.length > 24) {
				return { ok: false, message: `Department name "${deptName}" exceeds 24 characters` };
			}
			const existingDept = departmentBy(disk, deptName);
			if (spec.creatingDept && existingDept) {
				return { ok: false, message: `Department "${deptName}" already exists` };
			}
			if (!spec.creatingDept && !existingDept && !plannedNewDepartments?.has(deptName)) {
				return { ok: false, message: `No department "${deptName}"` };
			}
			let effectiveParent = (spec.parent ?? existingDept?.parent ?? (!existingDept ? plannedNewDepartments?.get(deptName)?.parent : undefined) ?? "").trim() || undefined;
			if (actor !== "boss") {
				if (effectiveParent && effectiveParent !== actorDept) {
					return {
						ok: false,
						message: `A manager can only organize direct sub-departments under "${actorDept}" (cannot set parent "${effectiveParent}")`,
					};
				}
				if (existingDept && existingDept.name !== actorDept && existingDept.parent !== actorDept) {
					return {
						ok: false,
						message: `Department "${deptName}" is not a direct sub-department of "${actorDept}"`,
					};
				}
				if (!existingDept) effectiveParent = actorDept;
			}
			let parentTemporary = false;
			if (effectiveParent) {
				const liveParent = departmentBy(disk, effectiveParent);
				const plannedParent = plannedNewDepartments?.get(effectiveParent);
				if (!liveParent && !plannedParent) {
					return { ok: false, message: `Parent department "${effectiveParent}" does not exist` };
				}
				parentTemporary =
					Boolean(
						liveParent &&
							(liveParent.temporary === true ||
								departmentAncestors(disk, liveParent.name).some((ancestor) => ancestor.temporary === true)),
					) || plannedParent?.temporary === true;
				const parentDepth = liveParent ? departmentDepth(disk, liveParent.name) : 1;
				if (!existingDept && parentDepth + 1 > maxDepth) {
					return {
						ok: false,
						message: `Department "${deptName}" under "${effectiveParent}" exceeds maxDepartmentDepth (${maxDepth})`,
					};
				}
			} else if (!existingDept && maxDepth < 1) {
				return { ok: false, message: `Departments are disabled (maxDepartmentDepth=${maxDepth})` };
			}
			if (parentTemporary && spec.temporary === false) {
				return {
					ok: false,
					message: `Sub-department "${deptName}" under temporary parent "${effectiveParent}" must also be temporary`,
				};
			}
			const plannedTemporary = !existingDept && plannedNewDepartments?.get(deptName)?.temporary === true;
			const effectiveTemporary =
				spec.temporary === true ||
				existingDept?.temporary === true ||
				plannedTemporary ||
				parentTemporary;

			const seenInDept = new Set<string>();
			for (const raw of spec.members) {
				const token = raw.trim();
				if (!token) continue;
				const m = locate(disk, token);
				if (!m) return { ok: false, message: `No member "${token}"` };
				if (m.name === "boss" || m.role === "boss") {
					return { ok: false, message: "boss cannot be moved into a department" };
				}
				if (seenInDept.has(m.name)) continue;
				seenInDept.add(m.name);
				const prevTarget = assignedAcrossBatch.get(m.name);
				if (prevTarget && prevTarget !== deptName) {
					return {
						ok: false,
						message: `Member "${m.codename}(${m.name})" cannot be moved into both "${prevTarget}" and "${deptName}" in the same batch`,
					};
				}
				assignedAcrossBatch.set(m.name, deptName);
				if (effectiveTemporary && !m.temporary) {
					return {
						ok: false,
						message: `Temporary department "${deptName}" cannot accept non-temporary member "${m.codename}(${m.name})"`,
					};
				}
				if (actor !== "boss") {
					if (m.name === actor) {
						return { ok: false, message: "You cannot move yourself into a sub-department" };
					}
					if (departmentOf(m) !== actorDept || m.role === "manager") {
						return {
							ok: false,
							message: `A manager can only move direct non-manager members of "${actorDept}" into a sub-department (${m.codename} is out of range)`,
						};
					}
				}
			}
		}

		// Preflight the pool last-member guard across the whole batch so a rejected existing-member move never
		// leaves orphan hires behind; same-department moves are no-ops and never count as removals.
		const removedMembers = new Set<string>();
		for (const [memberName, targetDept] of assignedAcrossBatch) {
			const member = disk.members[memberName];
			if (member && departmentOf(member) !== targetDept) removedMembers.add(memberName);
		}
		const poolGuardTeam: Pick<Team, "pools"> =
			replenishedPoolNames && replenishedPoolNames.size > 0
				? { pools: (disk.pools ?? []).filter((pool) => !replenishedPoolNames.has(pool.name)) }
				: disk;
		try {
			assertPoolLastMemberGuard(poolGuardTeam, removedMembers, () => readTaskLedger(this.host.paths));
		} catch (error) {
			return { ok: false, message: (error as Error).message };
		}

		return { ok: true };
	}

	/**
	 * Run a `hire(...)` batch followed immediately by moving pre-validated `existingMembers` into their
	 * target departments (`hire({ departments: [{ ..., existingMembers }] })`) and/or creating/expanding
	 * same-tier homogeneous pools (`hire({ pools: [{ name, role, temporary?, members, existingMembers? }] })`).
	 * All department moves and pool attachments are preflight-validated BEFORE hiring commits (zero orphan hires).
	 */
	async hireWithExistingMoves(
		inputs: HireInput[],
		existingMoves: readonly HireDepartmentExistingMove[],
		applicant?: { name: string; generation: number; department: string },
		options?: { notifyDirectSpan?: boolean; nonBlockingApproval?: boolean },
		poolAttachments: readonly HirePoolAttachment[] = [],
	): Promise<HireResult> {
		const cleanedMoves = existingMoves
			.map((m) => ({
				department: m.department.trim(),
				...(m.parent?.trim() ? { parent: m.parent.trim() } : {}),
				...(m.temporary !== undefined ? { temporary: m.temporary } : {}),
				members: m.members.map((x) => x.trim()).filter(Boolean),
			}))
			.filter((m) => m.department && m.members.length > 0);

		const actor = applicant?.name ?? "boss";
		const scopeDept = applicant?.department ?? "";
		const effectiveInputs = inputs.map((inp) => ({ ...inp }));

		type PlannedPoolSpec = {
			name: string;
			role: PoolRole;
			temporary: boolean;
			isNew: boolean;
			hiredMembers: string[];
			existingMembers: string[];
		};
		const plannedPools: PlannedPoolSpec[] = [];
		const pooledHiredNames = new Set<string>();
		const replenishedPoolNames = new Set<string>();
		let persistPoolsBeforeMoves = false;

		if (poolAttachments.length > 0) {
			const disk = this.host.reload();
			const poolAuth = authorize(disk, { from: actor, action: "pool", department: scopeDept || undefined });
			if (!poolAuth.ok) {
				return { ok: false, status: "error", members: [], message: poolAuth.reason ?? "Refused: pool action unauthorized." };
			}
			const deptObj = scopeDept ? departmentBy(disk, scopeDept) : undefined;
			const inTempDept = Boolean(
				deptObj &&
					(deptObj.temporary === true ||
						departmentAncestors(disk, deptObj.name).some((anc) => anc.temporary === true)),
			);
			const movedExistingSet = new Set<string>();
			const movedOut = new Set<string>();
			for (const mv of cleanedMoves) {
				for (const raw of mv.members) {
					const found = locate(disk, raw);
					if (!found) continue;
					movedExistingSet.add(found.name);
					if (departmentOf(found) !== mv.department) movedOut.add(found.name);
				}
			}
			const batchHireIdentities = new Set<string>();
			for (const item of effectiveInputs) {
				const cleanName = item.name.trim().toLowerCase();
				if (cleanName) batchHireIdentities.add(cleanName);
				const cleanCodename = item.codename?.trim().toLowerCase();
				if (cleanCodename) batchHireIdentities.add(cleanCodename);
			}
			const batchDeptNames = new Set(
				effectiveInputs
					.map((i) => i.department?.trim().toLowerCase())
					.filter((v): v is string => Boolean(v)),
			);
			const seenPools = new Set<string>();
			const assignedPoolMembers = new Set<string>();

			for (const rawPool of poolAttachments) {
				const rawName = rawPool.name.trim();
				if (!rawName) {
					return { ok: false, status: "error", members: [], message: "pool entry requires a non-empty name." };
				}
				const existingPool = resolvePoolInScope(disk, rawName, scopeDept);
				const anywhere = existingPool ?? poolBy(disk, rawName);
				if (!existingPool && anywhere) {
					const where = anywhere.department ? `department "${anywhere.department}"` : "boss direct tier";
					return {
						ok: false,
						status: "error",
						members: [],
						message: `Refused: pool "${anywhere.name}" belongs to ${where}, outside your tier.`,
					};
				}

				let poolName: string;
				let role: PoolRole;
				let temporary: boolean;
				const isNew = !existingPool;

				if (existingPool) {
					poolName = existingPool.name;
					if (rawPool.role !== undefined && rawPool.role !== existingPool.role) {
						return {
							ok: false,
							status: "error",
							members: [],
							message: `Refused: pool "${poolName}" has role "${existingPool.role}" and cannot hire role "${rawPool.role}".`,
						};
					}
					if (rawPool.temporary !== undefined && rawPool.temporary !== Boolean(existingPool.temporary)) {
						return {
							ok: false,
							status: "error",
							members: [],
							message: `Refused: pool "${poolName}" is ${existingPool.temporary ? "temporary" : "standing"}; temporary setting cannot conflict.`,
						};
					}
					role = existingPool.role;
					temporary = Boolean(existingPool.temporary);
				} else {
					const nameCheck = validateNewPoolName(disk, rawName);
					if (!nameCheck.ok) {
						return { ok: false, status: "error", members: [], message: nameCheck.reason };
					}
					poolName = nameCheck.name;
					const poolKey = poolName.toLowerCase();
					if (batchHireIdentities.has(poolKey) || batchDeptNames.has(poolKey)) {
						return {
							ok: false,
							status: "error",
							members: [],
							message: `Refused: pool name "${poolName}" collides with a member or department in the same hire batch.`,
						};
					}
					if (!isPoolRole(rawPool.role)) {
						return {
							ok: false,
							status: "error",
							members: [],
							message: `pool "${poolName}" does not exist yet; specify role: "worker", "reviewer", or "explorer".`,
						};
					}
					if (inTempDept && rawPool.temporary === false) {
						return {
							ok: false,
							status: "error",
							members: [],
							message: `Refused: temporary department "${scopeDept}" only allows temporary pools (set temporary: true or omit it).`,
						};
					}
					role = rawPool.role;
					temporary = rawPool.temporary === true || inTempDept;
				}

				if (seenPools.has(poolName)) {
					return {
						ok: false,
						status: "error",
						members: [],
						message: `Refused: duplicate pool "${poolName}" in the same hire batch.`,
					};
				}
				seenPools.add(poolName);

				const resolvedExisting: string[] = [];
				for (const ref of [...new Set((rawPool.existingMembers ?? []).map((m) => m.trim()).filter(Boolean))]) {
					const found = locate(disk, ref);
					if (!found) {
						return { ok: false, status: "error", members: [], message: `Refused: unknown member "${ref}" for pool "${poolName}".` };
					}
					if (movedExistingSet.has(found.name)) {
						return {
							ok: false,
							status: "error",
							members: [],
							message: `Refused: member "${found.codename}(${found.name})" cannot be moved to another department and added to pool "${poolName}" in the same batch.`,
						};
					}
					const check = validateMemberForPool(found, { poolName, role, department: scopeDept, temporary });
					if (!check.ok) {
						return { ok: false, status: "error", members: [], message: check.reason };
					}
					if (assignedPoolMembers.has(found.name)) {
						return {
							ok: false,
							status: "error",
							members: [],
							message: `Refused: member "${found.codename}(${found.name})" cannot be assigned to multiple pools in the same batch.`,
						};
					}
					assignedPoolMembers.add(found.name);
					resolvedExisting.push(found.name);
				}

				const hiredMembers: string[] = [];
				for (const rawMemberName of [...new Set(rawPool.hiredMembers.map((m) => m.trim()).filter(Boolean))]) {
					if (rawMemberName === poolName) {
						return {
							ok: false,
							status: "error",
							members: [],
							message: `Refused: hired member name "${rawMemberName}" cannot equal pool name "${poolName}".`,
						};
					}
					if (assignedPoolMembers.has(rawMemberName)) {
						return {
							ok: false,
							status: "error",
							members: [],
							message: `Refused: member "${rawMemberName}" cannot be assigned to multiple pools in the same batch.`,
						};
					}
					const inputMatch = effectiveInputs.find((i) => i.name.trim() === rawMemberName);
					if (!inputMatch) {
						return {
							ok: false,
							status: "error",
							members: [],
							message: `Refused: pool "${poolName}" references unhired member "${rawMemberName}".`,
						};
					}
					// Inherit authoritative role, department, and temporary flag from the target pool before hiring commits.
					inputMatch.role = role;
					if (scopeDept) inputMatch.department = scopeDept;
					else delete inputMatch.department;
					if (temporary) inputMatch.temporary = true;
					else delete inputMatch.temporary;

					assignedPoolMembers.add(rawMemberName);
					pooledHiredNames.add(rawMemberName);
					hiredMembers.push(rawMemberName);
				}

				if (hiredMembers.length === 0 && resolvedExisting.length === 0) {
					return {
						ok: false,
						status: "error",
						members: [],
						message: `pool "${poolName}" requires at least one member.`,
					};
				}
				plannedPools.push({ name: poolName, role, temporary, isNew, hiredMembers, existingMembers: resolvedExisting });
			}

			for (const spec of plannedPools) {
				if (spec.isNew) continue;
				const existingPool = disk.pools?.find((pool) => pool.name === spec.name);
				if (!existingPool || existingPool.members.length === 0) continue;
				if (!existingPool.members.every((name) => movedOut.has(name))) continue;
				const additions = [...spec.existingMembers, ...spec.hiredMembers];
				if (additions.some((name) => !existingPool.members.includes(name) && !movedOut.has(name))) {
					replenishedPoolNames.add(spec.name);
				}
			}
		}

		if (cleanedMoves.length > 0) {
			const planned = new Map<string, { parent?: string; temporary?: boolean }>();
			const explicitTemporary = new Map<string, boolean | undefined>();
			const temporaryManagers = new Set<string>();
			for (const inp of effectiveInputs) {
				const d = inp.department?.trim();
				if (!d) continue;
				const prev = planned.get(d);
				if (inp.departmentTemporary !== undefined && !explicitTemporary.has(d)) {
					explicitTemporary.set(d, inp.departmentTemporary);
				}
				if (inp.role === "manager" && inp.temporary === true) temporaryManagers.add(d);
				planned.set(d, {
					parent: prev?.parent ?? inp.parentDepartment?.trim() ?? (applicant?.department || undefined),
				});
			}
			for (const [d, entry] of planned) {
				const explicit = explicitTemporary.get(d);
				// Same implicit rule as `checkDepartments()` / `hireMembers()`: an unspecified department with a temporary manager is temporary.
				const implicitTemporary = temporaryManagers.has(d) && explicit !== false;
				planned.set(d, { ...entry, temporary: explicit === true || implicitTemporary });
			}
			const preflight = this.validateExistingDepartmentMoves(cleanedMoves, actor, planned, replenishedPoolNames);
			if (!preflight.ok) {
				return { ok: false, status: "error", members: [], message: preflight.message };
			}
			persistPoolsBeforeMoves = replenishedPoolNames.size > 0;
		}

		// Defer the direct-span check whenever pools are attached OR existing members are moved into departments,
		// so newly pooled members and moved-out direct members are never miscounted as ungrouped direct staff.
		const deferDirectSpan = plannedPools.length > 0 || cleanedMoves.length > 0;
		const hireOpts = deferDirectSpan ? { ...options, suppressDirectSpanCheck: true } : options;

		const hireRes = await this.host.hire(effectiveInputs, applicant, hireOpts);
		if (!hireRes.ok || hireRes.status !== "admitted" || (cleanedMoves.length === 0 && plannedPools.length === 0)) {
			if (hireRes.status === "pending" && (cleanedMoves.length > 0 || plannedPools.length > 0)) {
				const notes: string[] = [];
				if (cleanedMoves.length > 0) {
					const pendingList = cleanedMoves.map((m) => `${m.department}: ${m.members.join(", ")}`).join("; ");
					notes.push(`Existing members (${pendingList}) were validated and will need dept({ action: "move" }) after approval.`);
				}
				if (plannedPools.length > 0) {
					const poolList = plannedPools.map((p) => p.name).join(", ");
					notes.push(`Pools (${poolList}) were validated and will need pool({ action: "create" | "add" }) after approval.`);
				}
				return { ...hireRes, message: `${hireRes.message} ${notes.join(" ")}` };
			}
			return hireRes;
		}

		const extraMessages: string[] = [];
		const appliedMoves: string[] = [];
		const poolMessages: string[] = [];
		const phases: Array<"pools" | "moves"> =
			plannedPools.length === 0 ? ["moves"] : persistPoolsBeforeMoves ? ["pools", "moves"] : ["moves", "pools"];
		for (const phase of phases) {
			if (phase === "moves") {
				for (const mv of cleanedMoves) {
					const moveRes = await this.moveMembers(mv.department, mv.members, { actor });
					if (!moveRes.ok) {
						const appliedNote = appliedMoves.length > 0 ? ` Moves already applied: ${appliedMoves.join("; ")}.` : "";
						return {
							...hireRes,
							ok: false,
							status: "error",
							message: `${hireRes.message}\nERROR: Failed to move existing members into "${mv.department}": ${moveRes.message}${appliedNote}`,
						};
					}
					extraMessages.push(moveRes.message);
					appliedMoves.push(`${mv.department}: ${mv.members.join(", ")}`);
				}
				continue;
			}
			const hiredLookup = new Map(hireRes.members.map((m) => [m.name.toLowerCase(), m.name]));
			let persistErr: string | undefined;
			const createdOrUpdated: Array<{ name: string; isNew: boolean; role: PoolRole; temporary: boolean; members: string[] }> = [];
			withStateLock(this.host.paths, () => {
				const disk = loadTeam(this.host.paths);
				for (const spec of plannedPools) {
					const resolvedHired = spec.hiredMembers.map((n) => hiredLookup.get(n.toLowerCase()) ?? n);
					const combined = [...new Set([...spec.existingMembers, ...resolvedHired])];
					if (spec.isNew) {
						const recheck = validateNewPoolName(disk, spec.name);
						if (!recheck.ok) {
							persistErr = recheck.reason;
							return;
						}
						for (const mName of combined) {
							const liveM = disk.members[mName];
							if (!liveM) {
								persistErr = `Member "${mName}" is no longer on the roster.`;
								return;
							}
							const mc = validateMemberForPool(liveM, {
								poolName: spec.name,
								role: spec.role,
								department: scopeDept,
								temporary: spec.temporary,
							});
							if (!mc.ok) {
								persistErr = mc.reason;
								return;
							}
						}
						revivePool(disk, spec.name);
						const poolRec: MemberPool = {
							name: spec.name,
							role: spec.role,
							department: scopeDept,
							members: combined,
							...(spec.temporary ? { temporary: true } : {}),
							createdAt: new Date().toISOString(),
						};
						disk.pools = [...(disk.pools ?? []), poolRec];
						createdOrUpdated.push({ name: spec.name, isNew: true, role: spec.role, temporary: spec.temporary, members: combined });
					} else {
						const livePool = resolvePoolInScope(disk, spec.name, scopeDept);
						if (!livePool) {
							persistErr = `Pool "${spec.name}" no longer exists.`;
							return;
						}
						const added: string[] = [];
						for (const mName of combined) {
							const liveM = disk.members[mName];
							if (!liveM) {
								persistErr = `Member "${mName}" is no longer on the roster.`;
								return;
							}
							const mc = validateMemberForPool(liveM, {
								poolName: livePool.name,
								role: livePool.role,
								department: livePool.department,
								temporary: livePool.temporary,
							});
							if (!mc.ok) {
								persistErr = mc.reason;
								return;
							}
							if (!livePool.members.includes(mName)) {
								livePool.members.push(mName);
								added.push(mName);
							}
						}
						createdOrUpdated.push({ name: livePool.name, isNew: false, role: livePool.role, temporary: Boolean(livePool.temporary), members: added });
					}
				}
				alignPools(disk);
				saveTeamNow(this.host.paths, disk);
			});
			if (persistErr) {
				return {
					...hireRes,
					ok: false,
					status: "error",
					message: `${hireRes.message}\nERROR: Failed to persist pool attachment(s): ${persistErr}`,
				};
			}
			this.host.reload();
			this.host.onChange();
			for (const entry of createdOrUpdated) {
				const list = entry.members.map((m) => `${this.host.codenameOf(m)}(${m})`).join(", ");
				if (entry.isNew) {
					const lifecycleLabel = entry.temporary ? "temporary" : "standing";
					poolMessages.push(
						`Created ${entry.temporary ? "temporary " : ""}${entry.role} pool "${entry.name}" (lifecycle: ${lifecycleLabel} · context: ${poolContextPolicyLabel(entry.role)} · ${entry.members.length} member(s): ${list}). Dispatch tasks directly with target: "${entry.name}".`,
					);
				} else {
					const drained = this.host.drainPoolQueue(entry.name);
					const drainNote = drained.claimed.length > 0 ? ` Auto-claimed ${drained.claimed.length} queued task(s).` : "";
					poolMessages.push(`Added ${entry.members.length} member(s) to pool "${entry.name}" (${list}).${drainNote}`);
				}
			}
		}
		extraMessages.push(...poolMessages);

		const extra = extraMessages.join("\n");
		let finalMessage = extra ? `${hireRes.message}\n${extra}` : hireRes.message;
		if (deferDirectSpan) {
			const hiredUnpooledPermanent = effectiveInputs.some(
				(i) => i.temporary !== true && !pooledHiredNames.has(i.name.trim()),
			);
			const hiredStandingDirectPool = plannedPools.some((p) => !p.temporary && p.hiredMembers.length > 0);
			if (hiredUnpooledPermanent || hiredStandingDirectPool) {
				finalMessage = applyDirectSpanCheck(this.host, actor, finalMessage, options);
			}
		}
		return {
			...hireRes,
			message: finalMessage,
		};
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
			// Temporary departments that lose their manager by this move: schedule the release sweep for the live session
			// (no other event would otherwise resolve the vacancy/staff departure markers).
			const vacatedTempDepartments = new Set<string>();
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
					const removedMembers = new Set<string>();
					for (const member of targets) {
						const curDept = departmentOf(member);
						if (toDirect ? Boolean(curDept) : Boolean(targetDept && curDept !== targetDept.name)) {
							removedMembers.add(member.name);
						}
					}
					assertPoolLastMemberGuard(disk, removedMembers, () => readTaskLedger(this.host.paths));
					for (const member of targets) {
						const curDept = departmentOf(member);
						const prevDeptRec = curDept ? departmentBy(disk, curDept) : undefined;
						const wasDeptHead = Boolean(prevDeptRec && prevDeptRec.manager === member.name);
						if (toDirect) {
							if (!curDept) continue;
							moveMemberToDirect(disk, member);
							if (wasDeptHead) {
								vacatedManagers.push({ department: curDept, manager: member.name });
								if (prevDeptRec?.temporary === true) vacatedTempDepartments.add(curDept);
							}
							moved.push(member.name);
						} else if (targetDept) {
							if (curDept === targetDept.name) continue;
							moveInto(disk, targetDept, member, member.role === "manager" ? "worker" : undefined);
							if (wasDeptHead) {
								vacatedManagers.push({ department: curDept, manager: member.name });
								if (prevDeptRec?.temporary === true) vacatedTempDepartments.add(curDept);
							}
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
				const mgrNotice = `[ordon] Org change notice: members moved into department "${targetName}"${this.formatTransferredNoticeForManager(transferredToNew)}。`;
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
			if (vacatedTempDepartments.size > 0) {
				scheduleTemporaryDepartmentReleaseSweep(this.host, actor, [...vacatedTempDepartments]);
			}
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

	async transferToDepartment(request: DepartmentTransferRequest): Promise<DepartmentTransferResult> {
		return transferToDepartmentForHost(
			this.host,
			{
				teamBindingMap: (team) => this.teamBindingMap(team),
				teamRoleMap: (team) => this.teamRoleMap(team),
				changedBindingNames: (depts, before, exclude) => this.changedBindingNames(depts, before, exclude),
				syncRestructuredMembers: (names, reasonFor, beforeRoles) =>
					this.syncRestructuredMembers(names, reasonFor, beforeRoles),
				refreshSubordinateBindings: (names) => this.refreshSubordinateBindings(names),
				deliverHandover: (dept) => this.deliverHandover(dept),
				drainManagerFollowUpsToHandover: (mgr, dept) => this.drainManagerFollowUpsToHandover(mgr, dept),
			},
			request,
		);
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
			// Temporary departments whose manager this appointment moves out: they stay vacant with departure-marked staff,
			// so schedule the release sweep for the live session (no other event would resolve the vacancy).
			const vacatedTempDepartments = new Set<string>();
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
					const targetDeptName = departmentBy(disk, department)?.name ?? department;
					const sourceMember = disk.members[resolvedManager];
					const sourceDept = sourceMember ? departmentOf(sourceMember) : "";
					const sourceOldDept = sourceDept ? departmentBy(disk, sourceDept) : undefined;
					if (sourceOldDept && sourceOldDept.manager === resolvedManager && sourceOldDept.name !== targetDeptName) {
						vacatedDepartments.push({ department: sourceOldDept.name, manager: resolvedManager });
						// Appointing the temporary parent's manager into its own sub-department keeps the manager inside the
						// original temporary subtree; releasing the vacated parent would dissolve that child and fire it.
						if (
							sourceOldDept.temporary === true &&
							!isDescendantDepartment(disk, targetDeptName, sourceOldDept.name)
						) {
							vacatedTempDepartments.add(sourceOldDept.name);
						}
					}
					assertPoolLastMemberGuard(disk, new Set([resolvedManager]), () => readTaskLedger(paths));
					const result = appointManager(disk, paths, department, resolvedManager);
					deptName = result.dept.name;
					deptManager = result.dept.manager;
					previous = result.previous;
				},
				(disk) => {
					this.transferDepartmentTasks(disk, deptName, deptManager, previous, transferredToNew, transferredToSuperior);
				},
			);
			// A cross-department transfer leaves the source department without a manager: park its in-flight notices in that department's handover book (and
			// register the vacancy) exactly like department creation and member moves do, so they reach the next manager instead of following this one.
			for (const vacated of vacatedDepartments) {
				this.host.handoverWaitBarrier(vacated.manager, vacated.department);
				this.drainManagerFollowUpsToHandover(vacated.manager, vacated.department);
				try {
					vacateDepartment(this.host.paths, vacated.department, vacated.manager);
				} catch {
					// A failing vacancy registration in the handover book does not block the already effective appointment.
				}
			}
			const affected = [deptManager, previous].filter((name): name is string => Boolean(name));
			const transferNoticeForNew =
				transferredToNew.length > 0
					? `, and has taken over ${transferredToNew.length} open task(s) of this department (${transferredToNew.join(", ")}); use get_wf to view them and own acceptance/rework/closure`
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
			if (deptManager) this.host.reconcileDependentTasks();
			if (actor !== "boss") this.host.markBossExternalStateChange();
			this.host.onChange();
			if (vacatedTempDepartments.size > 0) {
				scheduleTemporaryDepartmentReleaseSweep(this.host, actor, [...vacatedTempDepartments]);
			}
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
					rec.reportPath = reportFile(this.host.paths, rec.taskId, newManagerName, newMgrGen, newMgr.sessionFile);
					// The previous owner's deliverable pointers/files belong to the old member directory; reset them so the new
					// manager starts a clean delivery history under the recomputed reportPath instead of pointing at the predecessor's file.
					delete rec.deliverablePath;
					delete rec.deliverableVersion;
					delete rec.deliverableDigest;
					delete rec.deliverableFileHash;
					delete rec.deliverableReceiptPending;
					delete rec.deliverableDiffStat;
					delete rec.deliverableTouchedFiles;
					delete rec.deliverableVerifySummary;
					delete rec.deliverableDecision;
					delete rec.deliverableVerdict;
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
								...(buffered.receiptVersion !== undefined ? { receiptVersion: buffered.receiptVersion } : {}),
								...(buffered.guard ? { guard: buffered.guard } : {}),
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
	 * - User-direct (`/ordon focus`) tasks stay as they are, never hijacked;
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
	 *    A released entry goes through the shared barrier-release path (guard filtering + versioned marker settlement); the org-change actor itself is
	 *    never woken mid-turn, but the markers its dropped batch carried still settle so a startup recovery cannot re-announce them.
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
							...(entry.receiptVersion !== undefined ? { receiptVersion: entry.receiptVersion } : {}),
							...(entry.receiptsDone?.length ? { receiptsDone: [...entry.receiptsDone] } : {}),
							...(entry.guard ? { guard: entry.guard } : {}),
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
			// The task id this barrier itself just collected: a batch can carry ends from different assigners, so a caller-supplied id could mislabel the
			// receipt metadata and the durable handover entry (same convention as `notifyWaitersTaskEnded`).
			const taskId = entry.collected.at(-1)?.taskId ?? "";
			if (skipWakeOwner && entry.owner === skipWakeOwner) {
				const isWaiting =
					entry.owner === "boss"
						? this.host.bossState === "waiting"
						: this.host.tracker.get(entry.owner)?.state === "waiting";
				if (!isWaiting) {
					// The org-change actor is mid-turn, so its released text must not interrupt them; but the batch is gone for good, so every versioned
					// marker it carried settles here — otherwise a restart would re-announce a notice that was deliberately suppressed (a stale
					// copy settles too, so no ledger marker can dangle).
					const markers: QueuedFollowUp[] = [];
					for (const receipt of entry.collected) {
						if (receipt.taskId && receipt.receiptVersion !== undefined) {
							markers.push({ text: receipt.text, taskId: receipt.taskId, receiptVersion: receipt.receiptVersion });
						}
					}
					if (markers.length > 0) this.host.settleReceiptMarkers?.(markers);
					continue;
				}
			}
			// Shared barrier-release helper: it drops stale guards, merges the surviving batch, carries receiptVersion/receiptsDone/guard through a real
			// routing point (session insert or the durable handover book) and settles each marker only once the text really left this process.
			this.host.deliverBarrierRelease(entry, taskId);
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
		return `, and has taken over ${transferred.length} open task(s) from the moved-in members (${items.join(", ")}); use get_wf to view them and own acceptance/rework/closure${wtHint}`;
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
				// Boss follow-ups must never trigger the steer upgrade here: the returned outcome is ignored, so reaching the threshold
				// would clear the queue and drop every buffered item before `persistBossBuffer` can take it.
				for (const item of followUps) this.host.followUpBatcher.enqueue(owner, item, { allowSteer: false });
				continue;
			}
			const items = [
				...steers.map((item) => ({ item, steer: true })),
				...followUps.map((item) => ({ item, steer: false })),
			];
			const department =
				this.host.team.members[owner]?.department?.trim() ||
				items[0]?.item.department?.trim() ||
				(book ? departmentOfVacated(book, owner)?.trim() : undefined);
			// Persist only real departments: members directly under boss / historical aliases like `general` have no handover book to write,
			// and writing there only creates a black hole nobody ever replays. Hand their items back to the source batchers instead of
			// dropping them: `persistLeftoverMemberBuffers` (runtime stop) parks them durably for replay at the next startup.
			if (!department || LEGACY_DIRECT_NAMES.has(department)) {
				for (const { item, steer } of items) {
					if (steer) this.host.steerBatcher.enqueue(owner, item);
					else this.host.followUpBatcher.enqueue(owner, item, { allowSteer: false });
				}
				continue;
			}
			for (const { item, steer } of items) {
				const entry = {
					kind: item.kind ?? "receipt",
					from: item.from ?? "?",
					to: owner,
					...(item.taskId ? { taskId: item.taskId } : {}),
					text: item.text,
					...(item.receiptVersion !== undefined ? { receiptVersion: item.receiptVersion } : {}),
					...(item.receiptsDone?.length ? { receiptsDone: [...item.receiptsDone] } : {}),
					...(item.guard ? { guard: item.guard } : {}),
				};
				try {
					pushHandover(this.host.paths, department, entry);
					// The book is durable now, so the versioned markers this receipt carried are settled exactly here (once per item, never before the write).
					this.host.settleReceiptMarkers?.([item]);
				} catch (error) {
					// A failed write keeps the marker set and hands the item back to its original buffer (steer stays steer,
					// follow-up stays follow-up, guard included), so nothing is silently dropped if the process survives.
					if (steer) this.host.steerBatcher.enqueue(owner, item);
					else this.host.followUpBatcher.enqueue(owner, item, { allowSteer: false });
					this.host.onWarning(`failed to save pending handover messages of "${department}" while stopping: ${(error as Error).message}`);
				}
			}
		}
	}

	/** Versioned receipt markers carried by a handover item (its own version plus the aggregated batch pairs); they settle after the ack, never before. */
	private handoverReceiptMarkers(
		item: Pick<HandoverItem, "text" | "taskId" | "receiptVersion" | "receiptsDone">,
	): QueuedFollowUp[] {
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
						let liveWorkflows: Map<string, NotificationWorkflowStateView> | undefined;
						try {
							const wfLedger = readWorkflowLedgerStrict(this.host.paths);
							liveWorkflows = new Map<string, NotificationWorkflowStateView>();
							for (const [wfId, wf] of Object.entries(wfLedger.workflows)) {
								if (!Object.hasOwn(wfLedger.workflows, wfId) || !wf) continue;
								liveWorkflows.set(wfId, { status: wf.status, round: wf.round, activitySeq: wf.activitySeq });
							}
						} catch {
							// Fail-open when workflows.json is temporarily unreadable: never drop handover items blindly.
						}
						const valid = isNotificationStillValid(item.guard, this.host.assignedTasks, {
							acknowledgedBgTasks: this.host.acknowledgedBgTasks,
							...(liveWorkflows ? { workflows: liveWorkflows } : {}),
						});
						if (this.host.taskStore.readFault === undefined && !valid) {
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
	 * Fallback sink when the handover book cannot take the item (no department, or the write failed): the receipt text itself is announced to
	 * boss with the same versioned settlement metadata as any durable receipt, so the durable boss queue/file carries it too. Only a real
	 * hand-out counts as routed (`true`): an in-memory park keeps the marker set, and the next startup recovers it exactly once.
	 */
	private announceHandoverFallback(item: Omit<HandoverItem, "id" | "at">, text: string): boolean {
		const delivered = this.host.announceToBoss(text, false, {
			...(item.taskId ? { taskId: item.taskId } : {}),
			...(item.receiptVersion !== undefined ? { receiptVersion: item.receiptVersion } : {}),
			...(item.guard ? { guard: item.guard } : {}),
			// Closeout-style receipt: a boss wait barrier may batch it like any other routine delivery.
			deferrable: true,
		});
		if (!delivered) return false;
		// `announceToBoss` settles the item's own task+version pair at its durable sink; aggregated batch pairs travel only on `receiptsDone`,
		// so settle them here now that the text really left the process (idempotent with the caller's own mark).
		const markers = this.handoverReceiptMarkers(item);
		if (markers.length > 0) this.host.settleReceiptMarkers?.(markers);
		return true;
	}

	/**
	 * Persist one handover item. The return value reports whether the item is durably routed (`false` = no department, closing/stopped, a
	 * failed write in silent mode, or a boss fallback that was only parked in memory): callers settle a durable receipt marker only on `true`,
	 * and silent callers must keep or re-enqueue the item on `false`.
	 */
	queueHandover(
		department: string | undefined,
		item: Omit<HandoverItem, "id" | "at">,
		options?: { silent?: boolean },
	): boolean {
		if (this.host.closing || this.host.stopped) return false;
		const cleanDepartment = department?.trim() || undefined;
		const silent = options?.silent === true;
		let saved: ReturnType<typeof pushHandover>;
		try {
			saved = cleanDepartment ? pushHandover(this.host.paths, cleanDepartment, item) : undefined;
		} catch (error) {
			if (silent) return false;
			return this.announceHandoverFallback(
				item,
				`${item.text}\n\n[handover] The handover box of "${cleanDepartment}" is temporarily unavailable (${(error as Error).message}); this message is passed to you first.`,
			);
		}
		if (silent) {
			// Silent storage while paused or switching teams: never wake boss (prevents cross-team leakage), and never `deliverHandover` immediately to a manager being paused.
			// On false the caller keeps/re-enqueues the item in the member's own buffer; never copy it into the boss replay queue.
			return Boolean(saved);
		}
		this.host.emitViz({
			kind: "message",
			from: "system",
			to: "boss",
			messageKind: "system",
			department: cleanDepartment,
			summary: saved
				? `handover stored "${cleanDepartment}" (${saved.id}): ${item.from}`
				: `recipient unavailable; handover fallback to boss: ${item.from}`,
		});
		if (!saved) {
			// No department book can hold it (or the book normalizes to an empty key): the boss fallback is the sink, carrying the receipt's
			// settlement metadata so its durable delivery clears the marker instead of replaying a duplicate on the next startup.
			return this.announceHandoverFallback(
				item,
				`${item.text}\n\n[handover] Recipient currently unavailable; this message is passed to you.`,
			);
		}
		const actingSuperior = cleanDepartment && saved ? actingSuperiorOfDepartment(this.host.team, cleanDepartment) : undefined;
		const bossHint = actingSuperior === "boss" ? " (while vacant you can appoint a new manager via dept(lead), or handle it directly)" : "";
		this.host.announceToBoss(`${item.text}\n\n[handover] Message saved to "${cleanDepartment}" (${saved.id}) and will be delivered to the current manager${bossHint}.`);
		if (
			cleanDepartment &&
			saved &&
			actingSuperior &&
			actingSuperior !== "boss" &&
			!this.host.stoppingMembers.has(actingSuperior) &&
			!this.host.pausedTarget(actingSuperior) &&
			this.host.team.members[actingSuperior]
		) {
			const notice = `[vacant-department handover reminder · "${cleanDepartment}"] Sub-department "${cleanDepartment}" currently has no manager; a message from ${item.from}${item.taskId ? ` (task ${item.taskId})` : ""} was received and stored in the handover book (${saved.id}). As acting supervisor you can appoint a new manager via dept({ action: "lead", department: "${cleanDepartment}", manager }), or handle it yourself with get_wf / finish_wf / create_wf.\n${item.text}`;
			void this.host.pool.insert(actingSuperior, notice).catch(() => {});
		}
		if (cleanDepartment && saved) void this.deliverHandover(cleanDepartment);
		return Boolean(saved);
	}

	private hiringHooks(): HiringHooks {
		return {
			teamBindingMap: (team) => this.teamBindingMap(team),
			changedBindingNames: (departments, beforeBindings, exclude) =>
				this.changedBindingNames(departments, beforeBindings, exclude),
			refreshSubordinateBindings: (names) => this.refreshSubordinateBindings(names),
		};
	}

	hire(
		inputs: HireInput[],
		applicant?: HireApplicant,
		options?: { notifyDirectSpan?: boolean; nonBlockingApproval?: boolean; suppressDirectSpanCheck?: boolean },
	): Promise<HireResult> {
		return hireForHost(this.host, this.hiringHooks(), inputs, applicant, options);
	}

	reviewHireApproval(
		requestId?: string,
		options?: { notifyDirectSpan?: boolean },
	): Promise<HireResult | undefined> {
		return reviewHireApprovalForHost(this.host, this.hiringHooks(), requestId, options);
	}

	pendingApproval(): HireRequest | undefined {
		return pendingApprovalForHost(this.host);
	}

	approveHire(requestId?: string, options?: { notifyDirectSpan?: boolean }): Promise<HireResult> {
		return approveHireForHost(this.host, this.hiringHooks(), requestId, options);
	}

	rejectHire(note = "user rejected", requestId?: string): { ok: boolean; message: string } {
		return rejectHireForHost(this.host, note, requestId);
	}

	private commitRosterChange(apply: (disk: Team) => void, afterSave?: (disk: Team) => void): Error | undefined {
		return commitRosterChangeForHost(this.host, apply, afterSave);
	}

	private recallHooks(): RecallHooks {
		return {
			teamBindingMap: (team) => this.teamBindingMap(team),
			changedBindingNames: (departments, beforeBindings, exclude) =>
				this.changedBindingNames(departments, beforeBindings, exclude),
			refreshSubordinateBindings: (names) => this.refreshSubordinateBindings(names),
			refreshDissolvedChildDepartments: (childDeptNames, beforeBindings) =>
				this.refreshDissolvedChildDepartments(childDeptNames, beforeBindings),
			deliverHandover: (department) => this.deliverHandover(department),
			handoverSummary: (department, delivered) => this.handoverSummary(department, delivered),
		};
	}

	stopWork(target: string): Promise<{
		ok: boolean;
		message: string;
		/** The pre-migration Chinese original of the receipt (CLI human-visible side only). */
		messageZh?: string;
		targets?: readonly StoppedTargetIdentity[];
	}> {
		return stopWorkForHost(this.host, target);
	}

	compactWork(target: string, instructions?: string): Promise<{ ok: boolean; message: string; messageZh?: string }> {
		return compactWorkForHost(this.host, target, instructions);
	}

	fire(names: string[], actor = "boss"): Promise<{
		ok: boolean;
		message: string;
		targets?: readonly StoppedTargetIdentity[];
	}> {
		return fireForHost(this.host, this.recallHooks(), names, actor);
	}

	recalls(): Array<{ name: string; codename: string; department: string; deadline: number; reason: "fire" | "suspend" }> {
		return recallsForHost(this.host);
	}

	dissolveEmptyDepartment(
		rawDepartment: string,
		options: { actor?: string } = {},
	): Promise<{ ok: boolean; message: string; messageZh?: string; department?: string }> {
		return dissolveEmptyDepartmentForHost(this.host, rawDepartment, options);
	}

	suspendDepartment(department: string, note = ""): Promise<{
		ok: boolean;
		message: string;
		messageZh?: string;
		archive?: string;
		targets?: readonly StoppedTargetIdentity[];
	}> {
		return suspendDepartmentForHost(this.host, this.recallHooks(), department, note);
	}

	recall(target: string, options: { department?: boolean } = {}): Promise<{
		ok: boolean;
		message: string;
		messageZh?: string;
	}> {
		return recallForHost(this.host, this.recallHooks(), target, options).then((result) => {
			// A recall attempt may archive overdue department recalls; clean their stale handover inboxes right away.
			this.cleanupOrphanedHandovers();
			return result;
		});
	}

	/** Remove handover inboxes whose dissolved department's recall window has passed and that no live department/recall references. */
	cleanupOrphanedHandovers(): string[] {
		try {
			const removed = clearOrphanedDepartmentHandovers(this.host.paths);
			if (removed.length > 0) this.host.onChange();
			return removed;
		} catch (error) {
			this.host.onWarning(`failed to clean archived department handover inboxes: ${(error as Error).message}`);
			return [];
		}
	}

	private temporaryReleaseHooks(): TemporaryReleaseHooks {
		return {
			releasingTempTargets: this.releasingTempTargets,
			commitRosterChange: (apply, afterSave) => commitRosterChangeForHost(this.host, apply, afterSave),
			collectArchive: (member, reason, firedAt, deadline, note) =>
				collectArchiveForHost(this.host, member, reason, firedAt, deadline, note),
			flushArchives: (files) => flushArchivesForHost(this.host, files),
			stopMemberWork: (names, finish) => stopMemberWorkForHost(this.host, names, finish),
			clearStoppedLedger: (stopped, assigned) => clearStoppedLedgerForHost(this.host, stopped, assigned),
			flushStoppedTaskHistory: (removed, reason) => flushStoppedTaskHistoryForHost(this.host, removed, reason),
		};
	}

	clearAutoReleasePending(target: string): void {
		clearAutoReleasePendingForHost(this.host, this.temporaryReleaseHooks(), target);
	}

	autoReleaseTemporaryMember(
		name: string,
		options: { actor?: string; triggeredByTaskId?: string } = {},
	): Promise<{ released: boolean; deferred?: boolean; note?: string }> {
		return autoReleaseTemporaryMemberForHost(this.host, this.temporaryReleaseHooks(), name, options);
	}

	autoDissolveTemporaryDepartment(
		deptName: string,
		options: { actor?: string; triggeredByTaskId?: string } = {},
	): Promise<{ released: boolean; deferred?: boolean; note?: string }> {
		return autoDissolveTemporaryDepartmentForHost(this.host, this.temporaryReleaseHooks(), deptName, options);
	}

	releaseTemporaryAfterTask(
		target: string,
		options: { actor?: string; triggeredByTaskId?: string } = {},
	): Promise<{ released: boolean; deferred?: boolean; note?: string }> {
		return releaseTemporaryAfterTaskForHost(this.host, this.temporaryReleaseHooks(), target, options);
	}

	sweepDeferredTemporaryReleases(
		options: { actor?: string; members?: readonly string[]; departments?: readonly string[] } = {},
	): Promise<string[]> {
		return sweepDeferredTemporaryReleasesForHost(this.host, this.temporaryReleaseHooks(), options);
	}
}
