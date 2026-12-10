/**
 * 授权：谁能对谁做什么。
 *
 * 为什么单独一个模块（而不是散在 runtime.handleDelegate 里）：
 * 报告 H2 指出前台缺统一授权——manager 的 hire/fire/note/talk 各自校验，
 * 有空子（能给别的部门招人、能解雇别的部门的人、能给越级成员写笔记）。
 * 现在所有管理动作都先过 `authorize()`，一处定义、一处测试。
 *
 * 规则（有意保守：拿不准就拒绝）：
 *  - boss / 前台：`authorize()` 层拥有全局兜底权限；但 Boss 模型侧工具（`create_task`/`talk`）额外经 `checkBossDirectCommandGate()` 守卫直属指挥链（部门有在任部长时默认拦截越级直派/直聊，仅部长空缺自动放行或显式 `overrideManager: true` 紧急越级）。
 *  - manager：只能操作本部门与直属子部门（`dept` 支持建子部、调动非部长成员、换子部长及 `dissolve` 解散空壳直属子部）；招人一律进本部门；不能开除自己。
 *  - worker / reviewer / planner：不能做管理动作。
 *  - 找不到调用者（已被解雇）：一律拒绝，别让幽灵成员继续发号施令。
 */

import type { Member, Role, Team, ThinkingLevel } from "./types.js";
import { TeamError } from "./team.js";
import type { StewardPaths } from "../project/paths.js";
import {
	actingSuperiorOfDepartment,
	actingSuperiorOfMember,
	alignDepartments,
	ancestorManagersOf,
	checkDepartments,
	departmentBy,
	departmentOf,
	isDescendantDepartment,
	isSameOrDirectChildDepartment,
	locateMember,
	parentOf,
} from "./department.js";

/** 动作种类：管理类（hire/fire/note/board/dept/create_task/update_task/rework_task/finish_task/worktree）与对话类（talk）统一走授权。 */
export type Action = "hire" | "fire" | "note" | "board" | "dept" | "create_task" | "update_task" | "rework_task" | "finish_task" | "worktree" | "talk";

export interface Request {
	/** 发起者的成员名（前台发起时用 `"boss"`）。 */
	from: string;
	action: Action;
	/** 被作用的对象：hire 时是新成员要进的部门，其余是目标成员名或 `"boss"`。 */
	target?: string;
	/** hire / worktree / dept / board 时目标部门名。 */
	department?: string;
	/** board 动作的读写模式（默认 `"read"`）。 */
	boardMode?: "read" | "write";
	/** finish_task / update_task / rework_task 时该任务的原派活人（只有原派活人、空缺期代理上级或 boss 可操作）。 */
	assigner?: string;
	/** 原派活人所属部门（用于原部长空缺时判定代理上级接管权限）。 */
	assignerDepartment?: string;
}

export interface Verdict {
	ok: boolean;
	/** 拒绝原因（直接回给发起者，所以要说人话）。 */
	reason?: string;
}

/** 找人：先按 name，再按 codename（模型爱用代号称呼人）。 */
export function locate(team: Team, who: string): Member | undefined {
	return locateMember(team, who);
}

function isCurrentManager(team: Team, member: Member): boolean {
	const dept = departmentOf(member);
	return Boolean(dept && member.role === "manager" && departmentBy(team, dept)?.manager === member.name);
}

/**
 * 判断 `from` 是否为 `target` 的上级（沿部门树祖先链判定）：
 * - `boss` / `user` 是所有团队成员的上级；
 * - 现任部门部长是本部门及全部下属子部门成员的上级；
 * - 同级（含同父部门兄弟部长）或下级对上级均返回 false。
 */
export function isSuperiorOf(team: Team, from: string, target: Member): boolean {
	if (from === "boss" || from === "user") return target.role !== "boss";
	const sender = team.members[from];
	if (!sender || sender.name === target.name) return false;
	if (!isCurrentManager(team, sender)) return false;
	const senderDept = departmentOf(sender);
	const targetDept = departmentOf(target);
	return targetDept === senderDept || isDescendantDepartment(team, targetDept, senderDept);
}

function isDirectReportOfManager(team: Team, managerDept: string, target: Member): boolean {
	const targetDept = departmentOf(target);
	if (targetDept === managerDept) return true;
	return isCurrentManager(team, target) && parentOf(team, targetDept) === managerDept;
}

function isSiblingManager(team: Team, callerDept: string, target: Member): boolean {
	if (!isCurrentManager(team, target)) return false;
	const targetDept = departmentOf(target);
	if (targetDept === callerDept) return false;
	return parentOf(team, targetDept) === parentOf(team, callerDept);
}

/**
 * 成员在分形组织树中所属的直属上级作用域（同一父作用域下的直属员工与直属子部门部长互为同级）：
 * - 现任部门部长 → 其父部门名（一级部长为 undefined，即归属 boss 顶层）；
 * - 普通成员 → 其所在部门名（无部门直属成员为 undefined，即归属 boss 顶层）。
 */
function parentGroupOf(team: Team, member: Member): string | undefined {
	const mDept = departmentOf(member);
	if (isCurrentManager(team, member)) return parentOf(team, mDept);
	return mDept || undefined;
}

function isFractalPeer(team: Team, caller: Member, target: Member): boolean {
	return caller.name !== target.name && parentGroupOf(team, caller) === parentGroupOf(team, target);
}

/**
 * 判断一次管理或协作动作是否被允许。
 *
 * 纯函数：不读写文件、不改状态，所以单测里可以随便构造花名册。
 *
 * 规则：
 * - `boss`：全权；
 * - `talk`（纯对话，全员可用）：
 *   - 现任部长 → `boss`、本部门全员、其他所有现任部长；
 *   - 直属 boss 成员（无部门）→ `boss`、其他直属 boss 成员、所有现任部长；
 *   - 部门内普通成员 → 本部门同事与本部门部长（严禁直接 `talk` boss）；
 * - `create_task`（正式派活）：仅 `boss` 与现任部长；部长可派给本部门成员或其他现任部长；
 * - `finish_task`（验收结单）：仅 `boss` 或该任务的原派活部长；
 * - `hire` / `fire` / `note`：仅 `boss` 与现任部长（限定本部门，note 允许联系其他现任部长）。
 */
export function authorize(team: Team, request: Request): Verdict {
	const from = request.from;
	if (from === "boss") {
		if (request.action === "talk" && request.target?.trim() === "boss") {
			return { ok: false, reason: "Refused: you cannot talk to yourself" };
		}
		if (request.action === "board" && request.department?.trim()) {
			const targetDept = request.department.trim();
			if (request.boardMode === "write") {
				return { ok: false, reason: `Refused: the board of department "${targetDept}" is maintained by that department manager; boss maintains only the root board and reads direct departments' boards` };
			}
			const deptRec = departmentBy(team, targetDept);
			if (!deptRec) {
				return { ok: false, reason: `Refused: department "${targetDept}" does not exist` };
			}
			if (parentOf(team, deptRec.name) && actingSuperiorOfDepartment(team, deptRec.name) !== "boss") {
				return { ok: false, reason: `Refused: "${deptRec.name}" is a sub-department; boss only reads boards of direct top-level departments (or sub-departments managed on their behalf)` };
			}
		}
		return { ok: true };
	}

	const caller = team.members[from];
	if (!caller || caller.name !== from) return { ok: false, reason: `Refused: cannot find the sender "${from}" (maybe fired)` };
	const dept = departmentOf(caller);
	const callerIsManager = isCurrentManager(team, caller);
	const callerParent = dept ? parentOf(team, dept) : undefined;

	if (request.action === "talk") {
		const rawTarget = request.target?.trim();
		if (!rawTarget) return { ok: false, reason: "Refused: no talk target given" };
		if (rawTarget === "boss") {
			if (!dept || (callerIsManager && !callerParent) || actingSuperiorOfMember(team, caller) === "boss") {
				return { ok: true };
			}
			if (callerIsManager && callerParent) {
				return {
					ok: false,
					reason: `Refused: as manager of "${dept}" (under "${callerParent}"), use talk to reach your direct superior manager "${callerParent}" for routine matters, and report for major or urgent ones`,
				};
			}
			return {
				ok: false,
				reason: `Refused: department members may not talk to boss directly; for routine matters reach the "${dept}" manager, and use report for major or urgent ones`,
			};
		}
		const target = locate(team, rawTarget);
		if (!target) return { ok: false, reason: `Refused: no member "${rawTarget}"` };
		if (target.name === caller.name) return { ok: false, reason: "Refused: you cannot talk to yourself" };
		if (target.role === "boss") {
			if (!dept || (callerIsManager && !callerParent) || actingSuperiorOfMember(team, caller) === "boss") {
				return { ok: true };
			}
			return {
				ok: false,
				reason: `Refused: skipping levels to talk to boss is forbidden; contact your direct superior first, and use report for major or urgent matters`,
			};
		}
		const targetDept = departmentOf(target);
		const targetIsManager = isCurrentManager(team, target);
		const peer = isFractalPeer(team, caller, target);
		const targetOwnerDesc = !targetDept
			? `${target.codename} is a Boss direct report`
			: targetIsManager
				? `${target.codename} is the manager of "${targetDept}"`
				: `${target.codename} belongs to "${targetDept}"`;
		if (callerIsManager) {
			const isDirectSuperior = Boolean(callerParent && targetIsManager && targetDept === callerParent);
			const isActingUp = actingSuperiorOfMember(team, caller) === target.name;
			const isActingDown = actingSuperiorOfMember(team, target) === caller.name;
			if (
				isDirectReportOfManager(team, dept, target) ||
				isDirectSuperior ||
				isSiblingManager(team, dept, target) ||
				peer ||
				isActingUp ||
				isActingDown
			) {
				return { ok: true };
			}
			const scopeDesc = callerParent
				? `the direct superior manager "${callerParent}", your own direct reports (including direct sub-department managers), peers that also report to "${callerParent}", or sibling managers`
				: "boss, Boss direct reports, your own direct reports (including direct sub-department managers), or serving managers of other top-level departments";
			return {
				ok: false,
				reason: `Refused: as manager of "${dept}" you may only talk to ${scopeDesc}, never skip levels or cross branches to reach ${target.codename} (${targetOwnerDesc})`,
			};
		}
		if (!dept) {
			// 直属 boss 成员：可与 boss、一级部门现任部长、其他 Boss 直属成员对话。
			if (peer) return { ok: true };
			return {
				ok: false,
				reason: `Refused: as a Boss direct report you may only talk to boss, serving managers of top-level departments, or other direct peers, not members of "${targetDept}" such as ${target.codename} (${targetOwnerDesc})`,
			};
		}
		// 部门内普通成员：本部门部长、本部门同事、本部门直接子部门现任部长（同级）；若本部门部长空缺，允许临时 talk 代理上级（父部长/boss）。
		if (targetDept === dept || peer || actingSuperiorOfMember(team, caller) === target.name) return { ok: true };
		return {
			ok: false,
			reason: `Refused: as a member of "${dept}" you may only talk to this department manager, department peers, or managers of this department sub-departments, not ${target.codename} (${targetOwnerDesc}; coordinate via the "${dept}" manager or your superior)`,
		};
	}

	if (request.action === "finish_task" || request.action === "update_task" || request.action === "rework_task") {
		const actionLabel =
			request.action === "update_task"
				? "update the task with update_task"
				: request.action === "rework_task"
					? "send it back with rework_task"
					: "close it with finish_task";
		if (!callerIsManager) {
			return { ok: false, reason: `Refused: ${caller.codename} is not the serving department manager; only the assigner or boss may ${actionLabel}` };
		}
		if (request.assigner && request.assigner !== caller.name) {
			const actingForVacantDept = Boolean(
				request.assignerDepartment && actingSuperiorOfDepartment(team, request.assignerDepartment) === caller.name,
			);
			if (!actingForVacantDept) {
				return { ok: false, reason: `Refused: this task was assigned by ${request.assigner}; only the original assigner or boss may ${actionLabel}` };
			}
		}
		return { ok: true };
	}

	if (!callerIsManager) {
		return { ok: false, reason: `Refused: ${caller.codename} is not the serving department manager and holds no management permission` };
	}

	if (request.action === "hire") {
		const wanted = (request.department ?? dept).trim();
		if (wanted !== dept) {
			return { ok: false, reason: `Refused: you manage only "${dept}" and cannot hire into department "${wanted}"` };
		}
		return { ok: true };
	}

	if (request.action === "worktree") {
		if (request.department === undefined) {
			return { ok: false, reason: "Refused: cannot tell which department owns this worktree; cross-department isolated directories are never deleted (ask boss to handle it)" };
		}
		if (
			!isSameOrDirectChildDepartment(team, request.department, dept) &&
			actingSuperiorOfDepartment(team, request.department) !== caller.name
		) {
			const where = request.department ? `department "${request.department}"` : "boss direct reports";
			return { ok: false, reason: `Refused: this worktree belongs to ${where}; as manager of "${dept}" you may only view or clean worktrees of your own department and its direct or vacancy-managed sub-departments` };
		}
		return { ok: true };
	}

	if (request.action === "dept") {
		const targetDept = request.department?.trim();
		if (
			targetDept &&
			!isSameOrDirectChildDepartment(team, targetDept, dept) &&
			actingSuperiorOfDepartment(team, targetDept) !== caller.name
		) {
			return { ok: false, reason: `Refused: as manager of "${dept}" you may only restructure within "${dept}" and its direct or vacancy-managed sub-departments, not "${targetDept}"` };
		}
		return { ok: true };
	}

	if (request.action === "board") {
		const targetDept = (request.department ?? dept).trim();
		if (!targetDept) {
			return { ok: false, reason: "Refused: managers cannot rewrite the root board; omit department to read and write your own department board" };
		}
		if (request.boardMode === "write") {
			if (targetDept !== dept) {
				return { ok: false, reason: `Refused: as manager of "${dept}" you may only modify your own department board, not the board of "${targetDept}"` };
			}
			return { ok: true };
		}
		const deptRec = departmentBy(team, targetDept);
		if (!deptRec) {
			return { ok: false, reason: `Refused: department "${targetDept}" does not exist` };
		}
		if (
			!isSameOrDirectChildDepartment(team, deptRec.name, dept) &&
			actingSuperiorOfDepartment(team, deptRec.name) !== caller.name
		) {
			return { ok: false, reason: `Refused: as manager of "${dept}" you may only view boards of your own department and its direct or vacancy-managed sub-departments, not "${deptRec.name}"` };
		}
		return { ok: true };
	}

	if (!request.target) return { ok: false, reason: "Refused: no target given" };
	if (request.target.trim() === "boss") {
		return { ok: false, reason: "Refused: this action cannot target boss; use report to escalate and talk for routine matters" };
	}
	const target = locate(team, request.target);
	if (!target) return { ok: false, reason: `Refused: no member "${request.target}"` };

	if (request.action === "fire") {
		if (target.name === caller.name) {
			return { ok: false, reason: "Refused: you cannot fire yourself (let boss handle it)" };
		}
		if (departmentOf(target) !== dept) {
			return { ok: false, reason: `Refused: ${target.codename} ${departmentOf(target) ? `is in "${departmentOf(target)}"` : "is a boss direct report"}, not in your "${dept}"` };
		}
		// 不能开除上级/同级主管：那是组织的层级，不是同事之间的私事。
		if (target.role === "boss" || target.role === "manager") {
			return { ok: false, reason: `Refused: ${target.codename} is ${target.role}; only boss can move people` };
		}
		return { ok: true };
	}

	if (request.action === "create_task") {
		if (target.name === caller.name) return { ok: false, reason: "Refused: you cannot create_task for yourself" };
		if (target.role === "boss") return { ok: false, reason: "Refused: you cannot create tasks for boss; use report to escalate" };
		if (
			isDirectReportOfManager(team, dept, target) ||
			isFractalPeer(team, caller, target) ||
			actingSuperiorOfMember(team, target) === caller.name
		) {
			return { ok: true };
		}
		return {
			ok: false,
			reason: `Refused: ${target.codename} ${departmentOf(target) ? `is in "${departmentOf(target)}"` : "is a boss direct report"}; a manager may only create_task for own direct reports (including direct sub-department managers) or peers (direct reports of the same parent and sibling managers), never skip levels or cross branches`,
		};
	}

	// `note`：部长可给本部门直属下属（含直接子部门部长）、同级成员（同父级直属成员与兄弟部长）或空缺下属子部门直属成员留笔记；与上级沟通走 talk/report。
	if (target.role === "boss") return { ok: false, reason: "Refused: use talk or report to communicate with boss" };
	if (
		isDirectReportOfManager(team, dept, target) ||
		isFractalPeer(team, caller, target) ||
		actingSuperiorOfMember(team, target) === caller.name
	) {
		return { ok: true };
	}
	return {
		ok: false,
		reason: `Refused: ${target.codename} ${departmentOf(target) ? `is in "${departmentOf(target)}"` : "is a boss direct report"}; you may only leave notes for your own direct reports or peers (direct reports of the same parent and sibling managers)`,
	};
}

/**
 * Boss 模型工具层（`boss/create-task.ts`、`boss/talk.ts`）的直属指挥门禁：
 * - 未入部门直属成员、一级部门现任部长、以及上级部长空缺期间由 Boss 临时代理直管的成员直接放行；
 * - 目标成员上方有在任部长管辖且未显式声明 `overrideManager: true` 时拒绝越级穿透，并指路负责该分支的在任部长；
 * - 人类前台命令（`/steward switch`）与底层编程接口（`runtime.createTask`）不走此门禁。
 */
export function checkBossDirectCommandGate(
	team: Team,
	targetRaw: string,
	action: "create_task" | "talk",
	overrideManager?: boolean,
): string | undefined {
	if (overrideManager === true) return undefined;
	const clean = targetRaw.trim();
	if (!clean || clean === "boss") return undefined;
	const target = locate(team, clean);
	if (!target || target.role === "boss") return undefined;
	const deptName = departmentOf(target);
	if (!deptName) return undefined;
	const dept = departmentBy(team, deptName);
	if (!dept) return undefined;
	const isDeptHead = target.role === "manager" && dept.manager === target.name;
	if (isDeptHead && !parentOf(team, dept.name)) return undefined;
	if (actingSuperiorOfMember(team, target) === "boss") return undefined;

	const ancestors = ancestorManagersOf(team, target);
	const responsible = [...ancestors].reverse().find((item) => Boolean(item.manager));
	if (!responsible?.manager) return undefined;
	const lead = responsible.manager;
	const actionHint =
		action === "create_task"
			? `assign the task to the manager ${lead.codename}(${lead.name}) of "${responsible.department}" and let them coordinate the breakdown`
			: `contact the manager ${lead.codename}(${lead.name}) of "${responsible.department}" directly (check progress with get_task(); no need to wake subordinates)`;
	return `Refused to skip levels (${action === "create_task" ? "assign work" : "talk"}): ${target.codename}(${target.name}) belongs to "${dept.name}", which has a serving manager. ${actionHint}; only when that manager is unreachable or for urgent damage control may you pass overrideManager: true to intervene explicitly.`;
}

/** 把一个 hire 请求的部门定下来（缺省 = 发起者的部门）。 */
export function hireDepartment(team: Team, from: string, requested: string | undefined): string {
	return (requested ?? team.members[from]?.department ?? "").trim();
}

/**
 * 一批人真正上花名册（H2/M8 的落地点）。
 *
 * 部门归属与部长由 `src/team/department.ts` 掌管，这里只做两件事：
 * 先落人，再把部门的 `members` 索引与「部长是否还在岗」对齐。
 * runtime 与单测调的是同一个函数，所以「招了人却没进部门」这类回归会被单测抓住。
 */
export function applyHire(
	team: Team,
	paths: StewardPaths,
	inputs: Array<{
		name: string;
		codename?: string;
		role: Role;
		department: string;
		parentDepartment?: string;
		manager?: string;
		model?: string;
		thinkingLevel?: ThinkingLevel;
	}>,
	hired: (t: Team, p: StewardPaths, i: typeof inputs) => Member[],
	options?: { maxDepth?: number },
): Member[] {
	// 落人之前先确认这批不会造出没部长的部门（在这之后抛错会留下半批人）。
	// 调用方（runtime）通常已经先查过一次，这里兜住直接调用 applyHire 的场景。
	const guard = checkDepartments(team, inputs, options);
	if (!guard.ok) throw new TeamError(guard.reason, paths.team);
	const added = hired(team, paths, inputs);
	// 同一批里带了部长就就地任命：再要求 boss 走一次 /steward dept lead 是多余的一步，
	// 而漏任命会让这个部门的汇报没人接（部长空缺）。
	for (const dept of team.departments) {
		if (dept.manager) continue;
		const lead = dept.members.map((n) => team.members[n]).find((m) => m?.role === "manager");
		if (lead) dept.manager = lead.name;
	}
	alignDepartments(team);
	return added;
}
