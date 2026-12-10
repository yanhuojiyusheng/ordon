import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { withStateLock } from "../project/lock.js";
import { assertSafeName, memberSessionFile, reportFile } from "../project/paths.js";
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
import { isStaffRole, type Member, type Team } from "../team/types.js";
import {
	extractCloneKnowledge,
	parseSessionJsonlEntries,
	writeCloneSeedSessionFile,
	type CloneSeedMeta,
} from "./clone-seed.js";
import {
	acknowledgeHandover,
	backlog as handoverBacklog,
	departmentOfVacated,
	loadHandover,
	push as pushHandover,
	readHandover,
	renderHandover,
	vacate as vacateDepartment,
	type HandoverItem,
} from "./handover.js";
import { messageFrom, type HireInput, type HireResult, type QueuedTask, type RuntimeHost } from "./runtime-types.js";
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
import { readTasks, type PendingTask } from "./task-journal.js";
import type { UnifiedTaskRecord } from "./task-store.js";
import { inspectWorktreeValidity, type WorktreeRecord } from "./worktree.js";

/** 历史别名部门名：它们不是真部门，落地交接簿只会变成没人回放的黑洞。 */
const LEGACY_DIRECT_NAMES = new Set(["general", "全局", "默认"]);

/** hire 入册时被新部长改变绑定的留守成员；publishHireResult 同步返回后再异步重绑。 */
const pendingHireRebinds = new WeakMap<HireResult, string[]>();

/** 本次停活实际解析出的成员身份：`name` + 停活前那一刻的代次。 */
export interface StoppedTargetIdentity {
	name: string;
	generation: number;
}

/**
 * 停活前的「派活账本身份快照」。
 *
 * 旧账本里可能只有 assigned 记录、没有 journal（重启后还能结单的那批），`readTasks` 看不到它们，
 * 所以停活前单独抓一份身份；删的时候逐字段比对，停活窗口里被改写过的记录一律不删。
 */
interface StoppedAssigned {
	id: string;
	target: string;
	text: string;
	createdAt: number;
	assigner: string;
}

/**
 * 团队编制、审批、暂离/召回与部门交接控制器。
 */
export class RosterController {
	/** `preserveFollowUps` 只允许在停机时落盘一次。 */
	private followUpsPreserved = false;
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
	 * 组织调整后的统一收尾（不额外唤醒 LLM、不打断在途任务）：
	 * 1. 对闲置成员立即 `rebind`（刷新角色/工具/系统提示词），在跑成员标记待重绑；
	 * 2. 强制刷新受影响成员的 `[STEWARD ACTIVE]` 注入块；
	 * 3. 通过静默 `pool.say`（`spawn: false`）往活跃会话追加组织调整通知；
	 * 4. 向全员推送最新编制上下文快照。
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

	/** 静默重绑上级发生变化的下属/子部长（刷新静态 `{{up}}` / `parentDepartment` 闭包，不发多余通知打断运行）。 */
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

	/** 绑定元组：直属上级 + 部门父级；任一变化都意味着静态身份闭包需要刷新。 */
	private bindingSignature(team: Team, member: Member): string {
		const parent = member.department ? (parentOf(team, member.department) ?? "") : "";
		return `${upOf(team, member)}\u0000${parent}`;
	}

	/** 权威花名册变更前角色快照：用于识别跨角色切换并触发克隆式历史蒸馏。 */
	private teamRoleMap(team: Team): Map<string, string> {
		const roles = new Map<string, string>();
		for (const member of Object.values(team.members)) roles.set(member.name, member.role);
		return roles;
	}

	/** 权威花名册变更前快照：只用于比较绑定元组，避免为身份闭包没变的会话做多余重连。 */
	private teamBindingMap(team: Team): Map<string, string> {
		const bindings = new Map<string, string>();
		for (const member of Object.values(team.members)) bindings.set(member.name, this.bindingSignature(team, member));
		return bindings;
	}

	/** 多个部门子树中，绑定元组相比变更前快照发生变化的成员（含空缺子部门里的普通成员）。 */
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
			// 中间部门空缺时，下面各级普通成员也会直接代管到更上层的部长；不能只看现任 child.manager。
			for (const child of childDepartments(this.host.team, current)) pending.push(child.name);
		}
		return [...names].filter((name) => {
			const member = this.host.team.members[name];
			return Boolean(member && beforeBindings.get(name) !== this.bindingSignature(this.host.team, member));
		});
	}

	/** 解散父部门后，统一按锁内变更前快照刷新上挂子部门里实际绑定变化的成员。 */
	private async refreshDissolvedChildDepartments(
		children: readonly string[],
		beforeBindings: ReadonlyMap<string, string>,
	): Promise<void> {
		await this.refreshSubordinateBindings(this.changedBindingNames(children, beforeBindings));
	}

	/** 抽取卸任/调离部长在 `followUpBatcher` 中尚未投出的本部门缓冲条目转入交接簿，非本部门条目原序放回。 */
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
		options: { parent?: string; members?: string[]; actor?: string } = {},
	): Promise<{ ok: boolean; message: string; messageZh?: string; department?: string }> {
		this.host.reload();
		try {
			const paths = this.host.paths;
			const actor = options.actor ?? "boss";
			const maxDepth = this.host.config.maxDepartmentDepth;
			let deptName = "";
			let deptManager = "";
			let deptParent: string | undefined;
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
			// 锁内重读最新花名册再建部：不能把意图写进内存后交给 `save()` 走 `mergeTeam` 的陈旧合并
			// （盘上更新的那份会把刚建好的部门角色/成员盖回去）。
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
			// 建部已落盘：把新部长与调入成员仍在跑（或已交卷待结单）的用量桶迁到新部门，避免 metrics.jsonl 记到旧归属。
			for (const affectedName of affected) {
				this.host.usageTracker.reassignDepartment(affectedName, this.host.team.members[affectedName]?.department ?? "");
			}
			// 移交工单对应的旧派活人缓冲回执转入新部门交接簿，并结算旧等待屏障，避免屏障空等已转交工单。
			const drainedTransferred = this.drainTransferredFollowUpsAndBarriers(deptName, transferredToNew, actor);
			for (const vacated of vacatedDepartments) {
				this.host.handoverWaitBarrier(vacated.manager, vacated.department);
				this.drainManagerFollowUpsToHandover(vacated.manager, vacated.department);
				try {
					vacateDepartment(this.host.paths, vacated.department, vacated.manager);
				} catch {
					// 交接簿空缺登记失败不阻断已生效的建部操作。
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
			return {
				ok: true,
				message: `Created department "${deptName}"${parentNote}, manager ${newMgrCodename}(${deptManager})${movedNote}.${transferNote}${warnings.join("")}`,
				messageZh: `已建部门「${deptName}」${zhParentNote}，部长 ${newMgrCodename}(${deptManager})${zhMovedNote}。${zhTransferNote}${warnings.join("")}`,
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
			// 调动已落盘：把该成员仍在跑（或已交卷待结单）的用量桶迁到新部门。
			// 桶的 `meta.department` 是任务激活时的快照，不迁移会让结单写进 metrics.jsonl 的消耗记到旧部门。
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
					// 交接簿空缺登记失败不阻断已生效的人员调动。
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
			// 同建部：换部长也要在锁内基于最新花名册执行，否则新旧角色会被 stale 合并反向盖回。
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
			// 仅当新部长自身重绑失败时跳过回放；旧部长仍在跑产生的提示不得阻止新部长接收交接簿！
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
	 * 换任或补任部长后，把本部门前任（含空缺前离任）部长以职务派出的未结单工单原子过户给新部长：
	 * - 常规下属工单：过户给新部长（更新 assigner / assignerLabel / assignerGeneration 与内存 pending）；
	 * - 目标恰好是新部长本人的工单：避免自己验收自己，自动转归最近在岗祖先部长（无则转给 boss）；
	 * - 被降职前部长若正持 `wait(mode="all")` 屏障缓冲，释放并并入该部门交接簿，随后的 `deliverHandover` 立即回放给新部长。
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
			// 先收集本部门子工单引用的父任务 ID，供下方识别前部长承接的闲置上级部门容器单。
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
							// 交接簿写失败不阻断换任提交。
						}
					}
				}
			}
			this.drainManagerFollowUpsToHandover(previousManager, deptName);
		}
	}

	/**
	 * 建部或调入成员到有在任部长的部门后，把由本次操作发起人（或同批卸任的原部门部长）派给新入部成员的
	 * 未结单工单直接过户给目标部门部长收口：
	 * - 新部长本人名下工单绝不过户给自己（保持原上级验收）；
	 * - 用户直派（`/steward focus`）工单保持原样，不劫持；
	 * - 原本就由目标部长派出的工单同步更新 `assignerDepartment`，防止汇报路由误判为旧部门前任。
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
				const isUserDirect =
					rec.assigner === "user" ||
					rec.assignerLabel === "你" ||
					rec.assignerLabel === "用户" ||
					rec.assignerLabel === "user";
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
	 * 建部/调动把未结单工单移交给目标部门部长后：
	 * 1. 将旧派活人 `followUpBatcher` 中尚未投出的、对应已移交工单的缓冲回执转入目标部门交接簿；
	 * 2. 结算旧派活人 `waitBarriers` 中关注这批已移交工单的条目，避免旧屏障永远空等不再回流给自己的回执。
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

	/** 格式化给目标部长的移交工单说明（含待验收标记与建部前已开启隔离工作树的提示）。 */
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
	 * 停机前把缓冲里尚未投出的 follow-up 落盘，**只入库、不触发任何投递**。
	 *
	 * 分界线：这段只在「存储」侧工作——不调 `queueHandover`（它开头就 `if (closing || stopped) return`，
	 * 停机中一定白做）、不调 `announceToBoss` / `emitViz` / `deliverHandover`（关闸后不得再唤醒任何人）。
	 * 回放留给下次启动时的现任部长侧 `deliverHandover`。
	 */
	preserveFollowUps(): void {
		// 重入保护：`stop()` 之后再被调一次不应该二次落盘。
		if (this.followUpsPreserved) return;
		this.followUpsPreserved = true;
		const book = (() => {
			try {
				return loadHandover(this.host.paths);
			} catch {
				return undefined;
			}
		})();
		for (const owner of this.host.followUpBatcher.owners()) {
			const items = this.host.followUpBatcher.take(owner);
			if (items.length === 0) continue;
			// boss 的缓冲有专用通道（reload handoff 的 cwd+sessionId 精确匹配），不在这里落盘。
			if (owner === "boss") {
				for (const item of items) this.host.followUpBatcher.enqueue(owner, item);
				continue;
			}
			const department = this.host.team.members[owner]?.department
				|| items[0]?.department
				|| (book ? departmentOfVacated(book, owner) : undefined);
			// 只对真部门落盘：直属 boss 的成员 / `general` 这类历史别名没有交接簿可写，
			// 写进去只会变成永远没人回放的黑洞。
			if (!department || LEGACY_DIRECT_NAMES.has(department)) continue;
			for (const item of items) {
				try {
					pushHandover(this.host.paths, department, {
						kind: item.kind ?? "receipt",
						from: item.from ?? "?",
						to: owner,
						...(item.taskId ? { taskId: item.taskId } : {}),
						text: item.text,
					});
				} catch (error) {
					this.host.onWarning(`failed to save pending handover messages of "${department}" while stopping: ${(error as Error).message}`);
				}
			}
		}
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
					await this.host.pool.insert(manager.name, renderHandover(item), `${department}:${item.id}`);
					const stillCurrent = this.handoverManager(department);
					if (this.host.stopped || this.host.closing) break;
					if (stillCurrent?.name !== manager.name || stillCurrent.generation !== manager.generation) continue;
					if (!acknowledgeHandover(this.host.paths, department, item.id)) break;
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

	queueHandover(
		department: string | undefined,
		item: Omit<HandoverItem, "id" | "at">,
		options?: { silent?: boolean },
	): void {
		if (this.host.closing || this.host.stopped) return;
		const silent = options?.silent === true;
		let saved: ReturnType<typeof pushHandover>;
		try {
			saved = department ? pushHandover(this.host.paths, department, item) : undefined;
		} catch (error) {
			if (silent) {
				this.host.restoreReplayedBoss([
					{ text: item.text, kind: item.kind, from: item.from, taskId: item.taskId, department },
				]);
				return;
			}
			this.host.announceToBoss(`${item.text}\n\n[handover] The handover box of "${department}" is temporarily unavailable (${(error as Error).message}); this message is passed to you first.`);
			return;
		}
		if (silent) {
			// 暂停或切团队期间静默入库：绝不唤醒 Boss（防串团队泄漏），也绝不立刻 deliverHandover 唤醒正在暂停的部长。
			if (!saved) {
				this.host.restoreReplayedBoss([
					{ text: item.text, kind: item.kind, from: item.from, taskId: item.taskId, department },
				]);
			}
			return;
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

		const verdict = evaluateHire(this.host.team, this.host.config, pending.length);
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
					return "Rejected: an incumbent manager can only hire worker, reviewer or planner for its own department";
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
					return "Rejected: sub-departments can only hire manager, worker, reviewer or planner";
				}
				continue;
			}
			if (parentDept !== applicant.department) {
				return `Rejected: a sub-department "${targetDept}" created by an incumbent manager must hang under its own department "${applicant.department}"`;
			}
			if (!isStaffRole(entry.role) && entry.role !== "manager") {
				return "Rejected: sub-departments can only hire manager, worker, reviewer or planner";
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
				const recheck = evaluateHire(this.host.team, this.host.config, request.members.length);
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
		const team = structuredClone(this.host.team);
		const beforeBindings = this.teamBindingMap(team);
		let added: Member[];
		try {
			added = applyHire(team, this.host.paths, pending, hireMembers, { maxDepth: this.host.config.maxDepartmentDepth });
		} catch (error) {
			const reason = (error as Error).message;
			return request ? this.rejectRequest(request, reason) : { ok: false, status: "error", message: reason, members: [] };
		}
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
		// 入册必须同步返回：先把留守成员的静态绑定写入 pool，再在后台重连会话。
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
				const directCount = directReportsOf(this.host.team, actor).length;
				const maxDepth = this.host.config.maxDepartmentDepth;
				const remindThreshold = this.host.config.directSpanRemindThreshold;
				if (remindThreshold > 0 && directCount >= remindThreshold) {
					if (actor === "boss" && maxDepth >= 1) {
						result = {
							...result,
							message: `${result.message}\n[org suggestion] You now have ${directCount} direct members (≥${remindThreshold}); consider splitting departments by function via dept({ action: "create", name, manager, members }) (or hiring by department directly via hire({ departments: [...] })), letting each manager coordinate its own department.`,
						};
					} else if (actor !== "boss") {
						const actorMember = this.host.team.members[actor];
						const actorDept = actorMember ? departmentOf(actorMember) : "";
						if (actorDept && departmentDepth(this.host.team, actorDept) < maxDepth) {
							result = {
								...result,
								message: `${result.message}\n[org suggestion] You now have ${directCount} direct reports (≥${remindThreshold}); within "${actorDept}" you can split sub-departments via dept({ action: "create", name, manager, members }) (or create sub-departments directly with hire({ departments: [...] })) to reduce your span of control.`,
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
	 * 当某负责人（boss 或尚未触达层级上限的部长）经 hire 后直属下属达到配置阈值（默认 7 人）且存在未划入部门的直属成员时，
	 * 以 steward 系统身份直接向该模型投递划分部门提醒（最好全部纳入部门，如非必要才保留部分直属下属）。
	 */
	private notifyDirectSpanOverflow(actor: string, directCount: number, maxDepth: number, remindThreshold: number): void {
		if (this.host.stopped || this.host.closing) return;
		const thresholdLabel = remindThreshold >= 2 ? `more than ${remindThreshold - 1} member(s)` : "reached 1 member";
		if (actor === "boss") {
			if (maxDepth < 1) return;
			const unassignedDirect = membersOf(this.host.team, "");
			if (unassignedDirect.length === 0) return;
			const directList = unassignedDirect.map((m) => `${m.codename}(${m.name}, ${m.role})`).join(", ");
			const prompt =
				`[span reminder] After this hire your direct reports ${thresholdLabel} (${directCount} in total; ${unassignedDirect.length} not assigned to any department: ${directList}).` +
				`Consider grouping members into departments by permanent function now (use dept({ action: "create", name, manager, members }) to create a department and appoint a manager, or dept({ action: "move", ... }) to consolidate into existing departments; do not use code module names as department names):` +
				`Preferably bring all members into their departments; keep direct reports only when truly necessary.`;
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
		const unassignedDirect = membersOf(this.host.team, actorDept).filter((m) => m.name !== actor);
		if (unassignedDirect.length === 0) return;
		const directList = unassignedDirect.map((m) => `${m.codename}(${m.name}, ${m.role})`).join(", ");
		const prompt =
			`[span reminder] After this hire your direct reports in "${actorDept}" ${thresholdLabel} (${directCount} in total; ${unassignedDirect.length} not assigned to sub-departments: ${directList}).` +
			`Consider splitting sub-departments by function now (use dept({ action: "create", name, manager, members }) to create a sub-department and appoint a sub-manager, or dept({ action: "move", ... }) to consolidate into existing sub-departments):` +
			`Preferably bring all members into their sub-departments; keep direct reports only when truly necessary.`;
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
	 * 只**算**归档内容，不落盘：写文件必须等花名册复核通过之后（见 `flushArchives`）。
	 * 早写会在复核失败时留下一份谁都召不回来的孤儿归档。
	 */
	private collectArchive(member: Member, reason: "fire" | "suspend", firedAt: number, deadline: number): ArchiveFile {
		const tasks: ArchiveTask[] = [];
		const reports: string[] = [];
		const status = this.host.tracker.get(member.name);
		const assigned = new Map<string, PendingTask>();
		for (const task of readTasks(this.host.paths)) {
			if (this.host.isCurrentTask(task)) assigned.set(task.taskId, task);
		}
		for (const [id, task] of this.host.pending) assigned.set(id, task);
		for (const [taskId, pending] of assigned) {
			if (pending.target !== member.name) continue;
			const reportPath = reportFile(this.host.paths, taskId);
			const digest = existsSync(reportPath) ? readReportDigest(reportPath) : {};
			const running = status?.taskId === taskId && (status.state === "running" || status.state === "stuck" || status.state === "waiting");
			tasks.push({
				taskId,
				target: pending.target,
				text: pending.text,
				status: running ? "running" : digest.status === "done" ? "done" : digest.status === "failed" ? "failed" : "queued",
				...(existsSync(reportPath) ? { report: `reports/${basename(reportPath)}` } : {}),
				...(digest.result ? { note: digest.result.slice(0, 300) } : {}),
			});
			if (existsSync(reportPath)) reports.push(basename(reportPath));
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
				reason === "suspend"
					? `Department dissolved; ${member.codename} left along with the department.`
					: `${member.codename} was fired (temporary leave); can be recalled within ${Math.round((deadline - firedAt) / 60000)} min.`,
		};
		return file;
	}

	/** 复核通过后真正落盘：返回带真实 path 的条目（fire 的回执要报路径）。 */
	private flushArchives(files: ArchiveFile[]): Array<{ file: ArchiveFile; path: string }> {
		return files.map((file) => ({ file, path: writeArchive(this.host.paths, file) }));
	}

	/**
	 * 「按最新花名册执行本次变更」的唯一提交原语（fire / 部门整批暂离用）。
	 *
	 * 只在这里套**一层** `withStateLock`：锁内重读磁盘上最新的花名册、校验代次、在最新态上执行
	 * 本次变更、用 `saveTeamNow()` 直接写盘。锁内不靠时间戳推断「哪个删除是本次的」，所以并发
	 * 期间别人做的召回/重招不会被误重放；代次对不上就整次抛错、一个字都不落盘。
	 *
	 * 不依赖 `withStateLock` 的可重入（换成进程外锁就会静默失效），锁外落到内存与 stat 缓存。
	 * `apply` 抛出的错误原样向上抛（`stopMemberWork(...).catch` 会把 message 交给用户）。
	 */
	private commitRosterChange(apply: (disk: Team) => void, afterSave?: (disk: Team) => void): Error | undefined {
		const paths = this.host.paths;
		let cleanupError: Error | undefined;
		const next = withStateLock(paths, () => {
			// 锁内必读盘，不用 stat 缓存：外面那一刻的 this.host.team 可能已经是旧快照。
			const disk = loadTeam(paths);
			apply(disk);
			saveTeamNow(paths, disk);
			// 「花名册已成功提交」之后的动作（不可逆的账本清理）挂在这里：仍在这把锁内，
			// 但一定晚于 `saveTeamNow`。放锁外就等于在校验与清理之间重新开了一个窗口。
			//
			// 清理失败**不能**从锁里抛出去：花名册已经落盘了，抛出去就会跳过下面的内存同步，
			// 变成「盘上成员已暂离、内存里还在岗」的永久分叉（召回、归档、派活全按内存走）。
			// 所以这里只记下错误，由调用方作为告警附在回执里，内存同步照旧执行。
			try {
				afterSave?.(disk);
			} catch (error) {
				cleanupError = error instanceof Error ? error : new Error(String(error));
			}
			return disk;
		});
		// 保持内存里的同一引用：全仓读者（会话提示词、rack、UI）都直接拿 this.host.team。
		Object.assign(this.host.team, next);
		this.host.markRosterSaved();
		return cleanupError;
	}

	/**
	 * 晚段（复核通过、锁内提交之后）摘掉这批任务的 pending 条目。
	 *
	 * 按 **taskId** 精确删，不用 `cancelTasks(targets)`：后者按 `task.target`（成员名）匹配
	 * （`runtime-tasks.ts:153-166`），会把停活窗口里同名新代已经登记的 pending 一起摘掉。
	 * 信号在早段已经 abort 过（`quiesceTasks`），这里只清理内存登记。
	 */
	private dropPendingStopped(stopped: ReadonlySet<string>): void {
		for (const taskId of stopped) {
			this.host.dropTaskTracking(taskId);
		}
	}

	/**
	 * 账本三步：先掐内存 pending、再删 tasks.json、最后按 taskId 精确删派活账本。
	 *
	 * **只在 `commitRosterChange` 的锁内、`saveTeamNow` 成功之后调用**（`finish` 回调里）：这是唯一
	 * 「花名册已定稿」的时刻，此前的任何读盘复核都拦不住两步之间的并发改写，而账本清理不可逆。
	 *
	 * 删除只按 `stopped` 精确匹配：它就是「停活前按代次过滤出来的 taskId 集合」（`readTasks` 的
	 * `ownsTarget` + `pending` 的同一道代次闸），所以不按 target 名字删、也不看记录里的任何代次字段
	 * （`AssignedTaskRecord` 没有 generation 写入端，写了也永远不生效）。
	 */
	private clearStoppedLedger(stopped: ReadonlySet<string>, assigned: readonly StoppedAssigned[]): UnifiedTaskRecord[] {
		if (stopped.size === 0 && assigned.length === 0) return [];
		// 内存登记留到这一步才摘（早段只 abort 信号，任务身份要活到复核结果出来）；仍按 id 精确。
		this.dropPendingStopped(stopped);
		// 单一真相源（tasks.json v2）：在同一次状态锁内按完整身份清理旧账本记录及 journal/pending 侧记录。
		const removed: UnifiedTaskRecord[] = [];
		this.host.mutateAssignedTasks((tasks, markDirty) => {
			for (const snap of assigned) {
				const live = tasks.get(snap.id);
				if (!live) continue;
				if (live.target !== snap.target || live.text !== snap.text || live.createdAt !== snap.createdAt || live.assigner !== snap.assigner) continue;
				removed.push({ ...live });
				tasks.delete(snap.id);
				markDirty();
			}
			for (const id of stopped) {
				const live = tasks.get(id);
				if (live) removed.push({ ...live });
				if (tasks.delete(id)) markDirty();
			}
		}, { strict: true });

		const seenCancelledIds = new Set<string>();
		for (const rec of removed) {
			if (seenCancelledIds.has(rec.taskId)) continue;
			seenCancelledIds.add(rec.taskId);
			const gen = rec.generation ?? this.host.team.members[rec.target]?.generation ?? 1;
			// 先按 done 结算已交卷桶，再删桶：账本行马上要没了，这一轮用量只有此刻还能落 metrics。
			this.settleReportedMetricOnStop(rec);
			this.host.usageTracker.cancelTask(rec.target, gen, rec.taskId, this.host.usageOf(rec.target));
		}
		return removed;
	}

	/**
	 * 停活/解雇清账前把「report(done) 已登记、还没 finish」的那一轮用量按 done 落 metrics。
	 *
	 * 这批工单的账本行在 `clearStoppedLedger` 里被删除后，`finish_task` 与 `settleDeliveredReport`
	 * 都不可能再结算它（前者无行可结，后者以 `reportedDone` 行存在为门）；只删桶不落指标，
	 * 这一轮用量和它的 done 语义就一起永久丢失。只结算 `reported` 桶，仍在 `active` 的活不按 done 记账。
	 */
	private settleReportedMetricOnStop(rec: UnifiedTaskRecord): void {
		if (rec.reportedDone !== true || rec.target === "boss") return;
		const member = this.host.team.members[rec.target];
		const gen = rec.generation ?? member?.generation ?? 1;
		let settled: ReturnType<RuntimeHost["usageTracker"]["consumeReportedTask"]>;
		try {
			settled = this.host.usageTracker.consumeReportedTask(rec.target, gen, rec.taskId);
		} catch {
			// 记账器内部异常不得阻断停活/解雇，桶已留在内存等待后续清理。
			return;
		}
		if (!settled || (settled.usage.total <= 0 && settled.cost <= 0)) return;
		const finishedAt = Date.now();
		const startedAt = Math.min(settled.meta.startedAt, finishedAt);
		try {
			appendTaskMetric(this.host.paths, {
				version: 1,
				taskId: rec.taskId,
				member: rec.target,
				codename: this.host.codenameOf(rec.target),
				role: settled.meta.role,
				department: settled.meta.department,
				status: "done",
				startedAt,
				finishedAt,
				durationMs: settled.durationMs ?? Math.max(0, finishedAt - startedAt),
				usage: settled.usage,
				cost: settled.cost,
				worktree: settled.meta.worktree,
				retries: 0,
				...(settled.meta.model ? { model: settled.meta.model } : {}),
				...(rec.title ? { title: rec.title } : {}),
				...(rec.parentTaskId ? { parentTaskId: rec.parentTaskId } : {}),
				...(rec.rootTaskId ? { rootTaskId: rec.rootTaskId } : {}),
			});
		} catch {
			// 指标落盘失败不阻断停活/解雇：账本清理与花名册提交还要继续。
		}
	}

	/** 停活/暂离/解散后在主状态锁之外追加任务历史，避免 `task-history.sqlite` 自旋阻塞 `state.sqlite`。 */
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
					// 停机/解散时的历史同样要能被用户看见，不能只落在进程 stderr。
					onUnpersisted: (message) => this.host.onWarning(message),
				});
			} catch {
				// 任务历史落盘失败不阻断停活与清理。
			}
		}
	}

	/** `finish` 的第三个参数是本次停活实际解析出的成员身份（`name` + 该代次）：停谁以这份快照为准。 */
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
		for (const name of names) this.host.stoppingMembers.add(name);
		// 本次停活要处理的 taskId：早段（abort）与晚段（锁内删账本）共用，必须跨 await 存活。
		const stopped = new Set<string>();
		try {
			const targets = new Set(names);
			const targetGeneration = new Map(snapshots.map((snapshot) => [snapshot.name, snapshot.generation]));
			// 「本代次的任务」= 记账时代次与快照一致的活。同名成员被重招成新代后，新代的活
			// 虽然在同一个 target 名下，但代次不同，绝不能算进本次停活要删的范围。
			const ownsTarget = (task: { target: string; generation?: number }) => targets.has(task.target)
				&& (task.generation === undefined || task.generation === (targetGeneration.get(task.target) ?? 1));
			const paused = readTasks(this.host.paths).filter((task) => ownsTarget(task) && !this.host.pending.has(task.taskId));
			// 旧账本里可能只有 assigned 记录、没有 journal（重启后还能结单的那批），`readTasks` 看不到它们，
			// 这里按同一道代次闸单独抓一份身份快照（`AssignedTaskRecord` 没有 generation 字段，走「缺代次」口径）。
			const assignedSnapshot: StoppedAssigned[] = [...this.host.assignedTasks]
				.filter(([, rec]) => ownsTarget(rec) && (rec.state === "active" || rec.state === "queued"))
				.map(([id, rec]) => ({ id, target: rec.target, text: rec.text, createdAt: rec.createdAt, assigner: rec.assigner }));
			// 暂停会话锁覆盖「停活 → 复核 → 删账本 → 落花名册」整段，任何出口都必须释放（早放会漏锁）。
			const release = this.host.lockPausedSessions(paused);
			// 本次停活要处理的 taskId 必须在停活之前拍快照：`pool.abort` 会让在跑任务的回合收尾，
			// pending 随之清空，之后再数一遍就漏掉「正在跑的那几条」，/steward stop 就删不干净。
			for (const { taskId } of paused) stopped.add(taskId);
			for (const [id, task] of this.host.pending) if (ownsTarget(task)) stopped.add(id);
			// 停活前把「这次要停的条目」的引用抓一份快照：abort 成功后回合收尾会把条目从 pending 摘掉
			// （`queueTask` 的 finally），复核失败时必须靠这份快照把它们放回 map —— 只有 taskId 放不回去。
			const quiesced = new Map<string, QueuedTask>();
			for (const [id, task] of this.host.pending) if (stopped.has(id)) quiesced.set(id, task);
			// `release()` 的 try/finally 罩住「停活 + 复核 + 锁内提交 + 账本清理」整段：abort 这一步也算停活，
			// 早放锁会让这期间别人的暂离/召回漏锁。
			try {
				// 早段（停活）：**只掐结果通道**（`cancellation.abort()` + 取消通知），按 taskId 精确，
				// **不摘 pending** —— 任务身份要留到复核结论出来（复核失败时同代任务得能继续处理）。
				// 它必须排在 `pool.abort` 之前：被叫停的回合在 `release()` 之后仍会交答复，
				// 早段没掐掉信号，晚到答复就能结算（写报告 + 给 boss 发回执）。
				// `executeTaskBody` 的 `active()`（`!stopped && !cancellation.signal.aborted &&
				// pending.get(taskId) === pending`）随即变假，晚到结果只在 `if (!active()) return;` 处被丢掉。
				// 账本（tasks.json / assigned）一个字节都不动 —— 那是晚段的事。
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
				// 账本清理是**不可逆**的（tasks.json / assigned 账本删了就补不回来），所以它不能在这里做：
				// 这里的复核只是一次读盘，花名册真正的最终校验在 finish 回调里 `commitRosterChange` 的锁内。
				// 两步之间的窗口里别人一改花名册，账本就已经被删光了 —— 账本三步全部交给 finish 在锁内提交之后执行
				// （`clearStoppedLedger`）。这里只把「停活前确属本代次的 taskId」交出去。
				// 交出去的 `targets` 只认停活前那份花名册快照：请求里写的是代号、调用窗口里代号被改派给别人时，
				// 这里仍是「本次真正被停的那一位、它当时是哪一代」，调用方不必再靠事后 `locate` 猜。
				return finish(
					stopped,
					assignedSnapshot,
					snapshots.map((snapshot) => ({ name: snapshot.name, generation: snapshot.generation ?? 1 })),
				);
			} catch (error) {
				// 停活/复核失败：成员还在岗、盘上账本一个字没改，必须让同代任务在当前进程可继续，
				// 新代一律不接管。代次**现读盘**：停活窗口里成员可能已被重招成新代 / 暂离 / 改部门，
				// 按停活前的快照恢复等于复活别人已经作废的活。读盘失败就退回内存里的团队。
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
				// `quiesced` 里可能有「不在快照代次、但等于最新代次」的活（停活窗口里被重招成新代后登记的那批），
				// 代次断言只看最新花名册：这类新代的活不能留成 aborted（那会让它们永远结算不了）。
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
		/** 成功时带上本次实际被停的成员身份（停活前那份花名册快照，不是事后 `locate`）；失败时没有。 */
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
			// `/steward stop` 的既有语义：真停机，成员仍在册，所以删完账本后什么都不用再提交。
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
		/** 成功时带上**本次实际被摘出花名册**的那几位（`name` + 停活前那一刻的代次）；失败时没有。 */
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
		// 停活是异步的（abort / 收工可能很久），期间花名册可能被人改。先记下这一刻的代次，
		// 落盘时在锁内从最新花名册复核：代次变了就整次失败，绝不按旧内存态去删人。
		const generations = unique.map((name) => ({ name, generation: this.host.team.members[name]?.generation ?? 1 }));
		const archives = unique.map((name) => {
			const member = this.host.team.members[name];
			if (!member) throw new Error(`unknown member: ${name}`);
			// 只算不写：落盘挪到 finish 回调里（那时花名册已复核通过）。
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
				// 不可逆的账本清理不在这里：见下面的 afterSave（锁内、`saveTeamNow` 之后）。
				vacated = disk.departments
					.filter((dept) => unique.includes(dept.manager))
					.map(({ name, manager }) => ({ name, manager }));
				fired = fireMembers(disk, this.host.paths, unique);
				for (const member of fired) addRecall(disk, member, "fire", { now: firedAt, windowMs: RECALL_WINDOW_MS });
			}, () => {
				// 锁内、`saveTeamNow` 之后：花名册已定稿才动账本。删账本不可逆，早一步都可能删掉别人的活。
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
			const actorLabel = actor === "boss" ? "boss" : this.host.codenameOf(actor);
			this.host.emitViz({
				kind: "roster_event",
				action: "fired",
				names: [...firedNames],
				actor,
				actorLabel,
				details: fired.map((m) => ({ name: m.name, codename: m.codename, role: m.role, department: m.department })),
			});
			// 账本清理只在 `clearStoppedLedger` 里做（锁内、花名册提交之后、按快照 identity 精确删）：
			// 这里若再按 target 名字扫一遍，停活窗口里被改写过的记录会被无条件抹掉（抹掉的还是别人的新活）。
			if (actor !== "boss") this.host.markBossExternalStateChange();
			this.host.broadcastMemberContexts(false);
			this.host.checkWaitStalls();
			this.host.onChange();
			const list = fired.map((member) => `${member.codename}(${member.name})`).join(", ");
			// 回交身份给调用方去摘暂停快照：调用方不能自己 `locate` 猜 —— 这里用的是 `reload()` 之后、
			// 停活前那份花名册上真正下手的几位，两次定位在代号改派窗口里会分叉。
			return {
				ok: true,
				targets,
				message: [
					`Put ${list} on temporary leave (stopped running work${stopped.size ? `, cancelled ${stopped.size} task(s)` : ""})`,
					`Archived: ${archived.map((entry) => entry.path).join(", ")}`,
					`Can be recalled within ${Math.round(RECALL_WINDOW_MS / 60000)} min: ${fired.map((member) => `/steward recall ${member.name}`).join(", ")}; otherwise they leave automatically.`,
					// 花名册已落盘、账本清理或交接簿登记失败：必须让 boss 看见「人已暂离但善后有告警」，不能谎报失败或跳过内存清理。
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
	 * 解散部门不会自动合并或删除部门主分支工作树（其中可能有未合入成果）。
	 * 若该部门仍有部门主分支，返回一句提示：保留现场的位置、以它为基线的下级工作树，以及应由 boss 收尾。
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
	 * 仅解散「空壳部门」（供模型 `dept({ action: "dissolve" })` 安全收拢历史空部门）：
	 * 必须同时满足 ① 0 名在岗成员、② 0 个子部门、③ handover.json 无积压消息、
	 * ④ 若存在部门主分支 worktree 则无下级依赖且无未合入改动（空部门工作树自动清理）。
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
		/** 迁移前中文回执原文（仅供 CLI 人类可见面；模型侧经 `stripMessageZh` 剥离）。 */
		messageZh?: string;
		archive?: string;
		/** 成功时带上**本次实际被摘出花名册**的那几位（`name` + 停活前那一刻的代次）；失败时没有。 */
		targets?: readonly StoppedTargetIdentity[];
	}> {
		this.host.reload();
		const dept = this.host.team.departments.find((d) => d.name === department);
		if (!dept) return { ok: false, message: `No department "${department}"` };
		const names = membersOf(this.host.team, department).map((member) => member.name);
		if (names.length === 0) {
			// 外面这份「空着」的判断来自 `reload()` 那一刻的快照。并发窗口里别人可能刚把人塞进这个部门、
			// 刚建/刚解散它 —— 直接 `save()` 会被 `mergeTeam` 判 stale 后拿盘上版本盖回（部门连同
			// `dissolvedDep` 记号一起回来），回执照样报成功。所以锁内重读最新花名册再确认一次空着。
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
		// 同 fire：停活期间的并发改动一律靠「锁内重读 + 代次复核」拦住。
		const generations = names.map((name) => ({ name, generation: this.host.team.members[name]?.generation ?? 1 }));
		const archives = names.map((name) => {
			const member = this.host.team.members[name];
			if (!member) throw new Error(`unknown member: ${name}`);
			// 只算不写：同 fire，落盘在 finish 回调里。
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
				// 同 fire：账本清理在 afterSave 里（锁内、`saveTeamNow` 之后）。
				manager = disk.departments.find((entry) => entry.name === department)?.manager;
				promotedChildDepartments = childDepartments(disk, department).map((child) => child.name);
				fired = fireMembers(disk, this.host.paths, names);
				for (const member of fired) addRecall(disk, member, "suspend", { now: firedAt, windowMs: RECALL_WINDOW_MS });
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
				// 看板不可读（权限拒绝/异常占位）时绝不把告警文本存成召回快照，也不误删原文件以便手工恢复。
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
			this.host.emitViz({
				kind: "roster_event",
				action: "fired",
				names: [...firedNames],
				actor: "boss",
				actorLabel: "boss",
				details: fired.map((m) => ({ name: m.name, codename: m.codename, role: m.role, department: m.department })),
				note: `dissolve "${department}"`,
			});
			// 账本清理只在 `clearStoppedLedger` 里做（锁内、花名册提交之后、按快照 identity 精确删）：
			// 这里若再按 target 名字扫一遍，停活窗口里被改写过的记录会被无条件抹掉（抹掉的还是别人的新活）。
			this.host.broadcastMemberContexts(false);
			this.host.checkWaitStalls();
			this.host.onChange();
			const list = fired.map((member) => `${member.codename}(${member.name})`).join(", ");
			// 同 fire：回交身份给调用方去摘暂停快照。三是「停活前那一份花名册上真正下手的几位」，
			// 调用方若自己按部门名去 `locate`，两次定位在代号改派窗口里会分叉、摘掉别人的条目。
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
	 * `recall()` 的锁内提交：与 `commitRosterChange` 同构（锁内重读最新花名册、锁外同步内存），
	 * 但**写盘时机交给 `apply`**。
	 *
	 * 召回有两类结局都要与读到的同一份 disk 一起落盘：真的把成员放回去，以及「这次没召回成功、
	 * 但逾期记录被清理了」。所以不能套用 `commitRosterChange` 的「apply 之后无条件 saveTeamNow」，
	 * 也不能把逾期清理留在锁外再单独 `save()` —— 那正是被 `mergeTeam` stale 合并反向吞掉的窗口。
	 *
	 * `apply` 抛错即整次放弃（锁内尚未写盘），锁外不同步内存；锁内**必须**只调同步代码。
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
		/** 迁移前中文回执原文（仅供 CLI 人类可见面；模型侧经 `stripMessageZh` 剥离）。 */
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
				// 逾期清理、预算校验、放回成员、会话文件重算、写盘全在同一把锁内对同一份最新花名册完成：
				// 先改内存再 `save()` 会走 stale 合并，盘上的 tombstone 会把刚召回的人反向删掉。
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
					// 逾期归档本身是真实变更：这次召回没成功也要落盘（原有行为）。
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
							disk.departments.push({ name, manager: "", members: [] });
							revivedDepartments.push(name);
						}
					}
				}
				beforeBindings = this.teamBindingMap(disk);
				const ordered = [...wanted].sort((a, b) => Number(b.member.role === "manager") - Number(a.member.role === "manager"));
				for (const entry of ordered) {
					restored.push(restoreMember(disk, entry));
				}
				// 恢复当轮与重启后必须经同一个会话文件：`restoreMember()` 原样继承召回条目里 fire 那一刻的
				// sessionFile（旧扁平布局），而重启走 `loadTeam()` → `normalizeSessionFiles()` 按现在的花名册重算
				// 归属。这里不先按同一判定重算一次，恢复当轮写的历史就落在旧扁平文件里，重启后却指向分目录。
				// 必须对 disk（即将写盘的那份）生效，否则重启后会话文件归属错。
				for (const member of restored) {
					member.sessionFile = memberSessionFile(paths, disk, member.name, member.generation ?? 1, member.sessionFile || undefined);
				}
				saveTeamNow(paths, disk);
			});
		} catch (error) {
			return { ok: false, message: (error as Error).message };
		}
		if (failure) return { ok: false, message: failure };
		// 整部门召回且该部门刚被恢复时，从暂离快照恢复原部门看板（在 wire / broadcastMemberContexts 之前，让成员立刻看到）。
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
}
