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

import type { Member, Role, Team } from "./types.js";
import type { StewardPaths } from "../project/paths.js";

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
	return team.members[who] ?? Object.values(team.members).find((m) => m.codename === who);
}

/**
 * 判断一次管理动作是否被允许。
 *
 * 纯函数：不读写文件、不改状态，所以单测里可以随便构造花名册。
 */
export function authorize(team: Team, request: Request): Verdict {
	const from = request.from;
	// 前台/boss 就是用户本人，不做限制。
	if (from === "boss" || from === "") return { ok: true };

	const caller = locate(team, from);
	if (!caller) return { ok: false, reason: `拒绝：找不到发起者 "${from}"（可能已被解雇）` };

	const privileged = caller.role === "boss" || caller.role === "manager";
	if (!privileged) {
		return { ok: false, reason: `拒绝：${caller.codename} 是 ${caller.role}，没有管理权限` };
	}
	// boss 角色（模型层面的裁决者）本身全权；前台 boss 已在上面放行。
	if (caller.role === "boss") return { ok: true };

	const dept = caller.department || "general";

	if (request.action === "hire") {
		// 招人：只能往自己部门招。没写部门就默认自己部门（模型常省略）。
		const wanted = request.department ?? dept;
		if (wanted !== dept) {
			return { ok: false, reason: `拒绝：你只管 ${dept}，不能往 ${wanted} 部门招人` };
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
		if ((target.department || "general") !== dept) {
			return { ok: false, reason: `拒绝：${target.codename} 在 ${target.department || "general"}，不是你管的 ${dept}` };
		}
		// 不能开除上级/同级主管：那是组织的层级，不是同事之间的私事。
		if (target.role === "boss" || target.role === "manager") {
			return { ok: false, reason: `拒绝：${target.codename} 是 ${target.role}，只有 boss 能动人` };
		}
		return { ok: true };
	}

	// note / talk：也限本部门。
	// 为什么不像「跨部门喊话」那样放开：写笔记会直接进对方上下文，派活会让别的部门
	// 的人替你干活——两者都能绕过层级（报告 H2 就是这么指出来的）。
	// 真需要跨部门协作就 report 给 boss，让 boss 去派。
	if (target.role === "boss") return { ok: false, reason: "拒绝：不能直接给 boss 派活或写笔记（用 report 上报）" };
	if ((target.department || "general") !== dept) {
		return { ok: false, reason: `拒绝：${target.codename} 在 ${target.department || "general"}，不是你管的 ${dept}` };
	}
	return { ok: true };
}

/** 把一个 hire 请求的部门定下来（缺省 = 发起者的部门）。 */
export function hireDepartment(team: Team, from: string, requested: string | undefined): string {
	if (from === "boss" || from === "") return requested ?? "general";
	const caller = locate(team, from);
	return requested ?? caller?.department ?? "general";
}

/**
 * 改任部门主管（报告 M8）。
 *
 * 为什么单独一个函数：部门主管是按 `departments[].manager` 记的，招人时如果
 * 「部门不存在就建、以首个成员为主管」，那先招来的工人就成了主管，后招的
 * 正式 manager 反倒挂不上去 —— 成员上报会投给错误的人。
 */
export function reassignManager(team: Team, department: string, member: string | undefined): string | undefined {
	const dept = team.departments.find((d) => d.name === department);
	if (!dept) return undefined;
	if (member === undefined) return dept.manager || undefined;
	const target = team.members[member];
	if (!target) return dept.manager || undefined;
	// 只在目标真在部门里时才改：否则会出现「主管不在此部门」的坏状态。
	if (!dept.members.includes(target.name)) return dept.manager || undefined;
	dept.manager = member;
	return member;
}

/**
 * 招人之后重算部门主管（M8 的落地形式）。
 *
 * `hireMember` 已经按「首个成员当主管」建部门，这里在整批落盘后修正一次：
 * 批里若有 manager，就以它为主管；否则沿用现状（只有一个普通成员时它兼着，
 * 等真正的 manager 进门再换）。
 */
export function settleDepartmentManager(team: Team, department: string, hired: readonly string[]): void {
	const dept = team.departments.find((d) => d.members.length > 0 && d.name === department);
	if (!dept) return;
	const managerName = hired.find((name) => team.members[name]?.role === "manager");
	if (managerName) {
		dept.manager = managerName;
		return;
	}
	// 现有主管已经不在部门里（被解雇/调走）就退回到首个成员，别留一个空主管。
	if (!dept.members.includes(dept.manager)) dept.manager = dept.members[0] ?? "";
}

/**
 * 一批人真正上花名册（H2/M8 的落地点）。
 *
 * 把 hire + 主管重算放在一处：runtime 与单测调的是同一个函数，
 * 这样「招了 manager 却没换主管」这种回归会被单测抓住（单测自己拼一份
 * team 再调它，不需要起 rack）。
 */
export function applyHire(
	team: Team,
	paths: StewardPaths,
	inputs: Array<{ name: string; codename?: string; role: Role; department: string; manager?: string }>,
	hired: (t: Team, p: StewardPaths, i: typeof inputs) => Member[],
): Member[] {
	const added = hired(team, paths, inputs);
	for (const department of new Set(added.map((m) => m.department))) {
		settleDepartmentManager(
			team,
			department,
			added.filter((m) => m.department === department).map((m) => m.name),
		);
	}
	return added;
}
