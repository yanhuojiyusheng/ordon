/**
 * 授权：谁能对谁做什么。
 *
 * 为什么单独一个模块（而不是散在 runtime.handleDelegate 里）：
 * 报告 H2 指出前台缺统一授权——manager 的 hire/fire/note/talk 各自校验，
 * 有空子（能给别的部门招人、能解雇别的部门的人、能给越级成员写笔记）。
 * 现在所有管理动作都先过 `authorize()`，一处定义、一处测试。
 *
 * 规则（有意保守：拿不准就拒绝）：
 *  - boss / 前台：全权（它本来就是用户的代理）。
 *  - manager：只能对自己部门；招人一律进自己部门；不能开除自己（保留给 boss）。
 *  - worker / reviewer / planner：不能做管理动作。
 *  - 找不到调用者（已被解雇）：一律拒绝，别让幽灵成员继续发号施令。
 */

import type { Member, Role, Team, ThinkingLevel } from "./types.js";
import { TeamError } from "./team.js";
import type { StewardPaths } from "../project/paths.js";
import { alignDepartments, checkDepartments, departmentBy, departmentOf, locateMember } from "./department.js";

/** 管理动作的种类。`note` 与 `talk` 都要过，因为它们都能影响别人的上下文。 */
export type Action = "hire" | "fire" | "note" | "talk";

export interface Request {
	/** 发起者的成员名（前台发起时用 `"boss"`）。 */
	from: string;
	action: Action;
	/** 被作用的对象：hire 时是新成员要进的部门，其余是目标成员名。 */
	target?: string;
	/** hire 时新成员要进的部门（显式给出，便于在提交前就拒绝）。 */
	department?: string;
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

/**
 * 判断一次管理动作是否被允许。
 *
 * 纯函数：不读写文件、不改状态，所以单测里可以随便构造花名册。
 */
export function authorize(team: Team, request: Request): Verdict {
	const from = request.from;
	if (from === "boss") return { ok: true };

	const caller = team.members[from];
	if (!caller || caller.name !== from) return { ok: false, reason: `拒绝：找不到发起者 "${from}"（可能已被解雇）` };
	const dept = departmentOf(caller);
	if (caller.role !== "manager" || departmentBy(team, dept)?.manager !== caller.name) {
		return { ok: false, reason: `拒绝：${caller.codename} 不是现任部门主管，没有管理权限` };
	}

	if (request.action === "hire") {
		const wanted = (request.department ?? dept).trim();
		if (wanted !== dept) {
			return { ok: false, reason: `拒绝：你只管「${dept}」，不能往「${wanted}」部门招人` };
		}
		return { ok: true };
	}

	if (!request.target) return { ok: false, reason: "拒绝：没指明对象" };
	const target = locate(team, request.target);
	if (!target) return { ok: false, reason: `拒绝：没有成员 "${request.target}"` };

	if (request.action === "fire") {
		if (target.name === caller.name) {
			return { ok: false, reason: "拒绝：不能开除自己（让 boss 处理）" };
		}
		if (departmentOf(target) !== dept) {
			return { ok: false, reason: `拒绝：${target.codename} ${departmentOf(target) ? `在「${departmentOf(target)}」` : "直属 boss"}，不是你管的「${dept}」` };
		}
		// 不能开除上级/同级主管：那是组织的层级，不是同事之间的私事。
		if (target.role === "boss" || target.role === "manager") {
			return { ok: false, reason: `拒绝：${target.codename} 是 ${target.role}，只有 boss 能动人` };
		}
		return { ok: true };
	}

	// 部长可联系同级；其他成员仍按部门授权。与 boss 沟通走 report。
	if (target.role === "boss") return { ok: false, reason: "拒绝：与 boss 沟通请用 report" };
	if (target.role === "manager" && departmentBy(team, departmentOf(target))?.manager === target.name) return { ok: true };
	if (departmentOf(target) !== dept) {
		return { ok: false, reason: `拒绝：${target.codename} ${departmentOf(target) ? `在「${departmentOf(target)}」` : "直属 boss"}，不是你管的「${dept}」` };
	}
	return { ok: true };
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
	inputs: Array<{ name: string; codename?: string; role: Role; department: string; manager?: string; model?: string; thinkingLevel?: ThinkingLevel }>,
	hired: (t: Team, p: StewardPaths, i: typeof inputs) => Member[],
): Member[] {
	// 落人之前先确认这批不会造出没部长的部门（在这之后抛错会留下半批人）。
	// 调用方（runtime）通常已经先查过一次，这里兜住直接调用 applyHire 的场景。
	const guard = checkDepartments(team, inputs);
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
