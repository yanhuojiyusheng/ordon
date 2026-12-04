import { reviveDepartment, TeamError } from "./team.js";
import type { StewardPaths } from "../project/paths.js";
import type { Department, Member, Role, Team } from "./types.js";

/**
 * 部门：谁在哪个口子上干活、归谁管。
 *
 * 三条硬规则（都由这里把关，runtime 只负责调用）：
 *  1) **部门必须有部长**。没有部长的部门是一块没人认领的招牌：成员上报会投给空气
 *     （旧实现里 `manager === ""` 时 `upOf()` 直接把人弹给 boss，层级在数据上就断了）。
 *     所以建部必须同时指定部长；部长离任后部门进入「空缺待补任」状态，报告先落盘（见 handover.ts）。
 *  2) **只有 boss 能建部、换部长**。部长的管理权只覆盖自己部门，不能凭空造部门来扩权。
 *  3) **不在任何部门里 = 直属 boss**。旧代码用 "general" 当兜底部门，于是「人人都属于
 *     general」和「谁都不属于」分不清，提示词首行也只能写「general 部门的员工」。
 *     现在空字符串就是「直属 boss」，不再有虚构部门。
 */

/** 「直属 boss」在数据里的写法。 */
export const DIRECT = "";

/** 旧的兜底部门名：现在只用来把老数据迁移干净。 */
const LEGACY_DIRECT = new Set(["general", "全局", "默认"]);

/**
 * JavaScript 原型上的键（固定表，不用 `name in {}` 那种随原型链变化的判据）。
 *
 * 为什么必须挡：部门名会被拿去当字典键（`handover.json` 的 `departments`、`vacated`），
 * 普通对象上 `box["__proto__"] = x` 改的是原型而不是建键、`box["constructor"]` 拿到的是
 * 继承来的函数 —— 用户看到的是 `TypeError: Cannot read properties of undefined (reading 'push')`。
 * 这些名字在业务上也没有任何意义，入口直接拒掉，同时把「谁是谁」留给白名单。
 */
const PROTOTYPE_KEYS = new Set([
	"__proto__",
	"prototype",
	"constructor",
	"toString",
	"toLocaleString",
	"valueOf",
	"hasOwnProperty",
	"isPrototypeOf",
	"propertyIsEnumerable",
	"__defineGetter__",
	"__defineSetter__",
	"__lookupGetter__",
	"__lookupSetter__",
]);

/** 成员的部门名（空串 = 直属 boss）。 */
export function departmentOf(member: Pick<Member, "department">): string {
	return (member.department ?? "").trim();
}

/** 是否直属 boss。 */
export function isDirect(member: Pick<Member, "department">): boolean {
	return departmentOf(member) === DIRECT;
}

/** 给人看的归属描述（提示词首行、面板、状态行共用）。 */
export function departmentLabel(member: Pick<Member, "department">): string {
	const dept = departmentOf(member);
	return dept ? `「${dept}」部门` : "boss 直属";
}

/** 按名单的既有顺序分组，部门内保留成员顺序。 */
function groupByDepartment<T extends Pick<Member, "department">>(rows: readonly T[]): Map<string, T[]> {
	const groups = new Map<string, T[]>();
	for (const row of rows) {
		const key = departmentOf(row);
		const group = groups.get(key);
		if (group) group.push(row);
		else groups.set(key, [row]);
	}
	return groups;
}

/** 名单展示与数字切换使用相同的分组和顺序。 */
export function numberedRoster<T extends Pick<Member, "department">>(rows: readonly T[]): Map<string, Array<{ member: T; number: number }>> {
	let number = 0;
	return new Map([...groupByDepartment(rows)].map(([department, group]) => [
		department,
		group.map((member) => ({ member, number: ++number })),
	]));
}

/** 找部门。 */
export function departmentBy(team: Team, name: string): Department | undefined {
	if (!name) return undefined;
	return team.departments.find((d) => d.name === name);
}

/** 某部门的成员（按名字排序，输出稳定）。 */
export function membersOf(team: Team, name: string): Member[] {
	return Object.values(team.members)
		.filter((m) => departmentOf(m) === name)
		.sort((a, b) => a.name.localeCompare(b.name));
}

/** 部长空缺的部门名（补任与交接都要用）。 */
export function vacancies(team: Team): string[] {
	return team.departments.filter((d) => !d.manager || !team.members[d.manager]).map((d) => d.name);
}

/** 校验部门名：短、单行、不是兜底名。 */
export function assertDepartmentName(raw: string | undefined): string {
	const name = (raw ?? "").trim();
	if (!name) throw new TeamError("部门名不能是空的（不需要部门的成员留空，表示直属 boss）", "");
	if (/[\r\n\t]/.test(name)) throw new TeamError(`部门名不能包含换行或制表符: ${JSON.stringify(name)}`, "");
	if (PROTOTYPE_KEYS.has(name)) {
		throw new TeamError(`部门名不能是 JavaScript 原型上的键：${name}`, "");
	}
	if (name.length > 24) throw new TeamError(`部门名太长（≤24 字符）: ${name}`, "");
	if (LEGACY_DIRECT.has(name)) {
		throw new TeamError(`「${name}」不是部门名：不需要部门的成员留空，直属 boss`, "");
	}
	return name;
}

/** 按名字或代号找人。 */
export function locateMember(team: Team, who: string): Member | undefined {
	// 必须先问 `Object.hasOwn`：`team.members` 是普通对象，`team.members["constructor"]`
	// 拿到的是原型上的函数，`team.members["__proto__"]` 拿到的是原型对象 —— 当 Member 用
	// 会把真部长降成 worker、把 lead 写成 `[object Object]`。只认自己表里的键。
	if (Object.hasOwn(team.members, who)) {
		const own = team.members[who];
		if (own) return own;
	}
	return Object.values(team.members).find((m) => m.codename === who);
}

/**
 * 把成员放进部门（迁出原部门），并保证部门的 members 数组与成员表一致。
 *
 * `role` 传了就一并改（建部/补任即任命，任命就是升职）。
 */
export function moveInto(team: Team, department: Department, member: Member, role?: Role): void {
	// 部门对象必须已在 team.departments 里：先 push 再 move 是常见写法（本文件里就有一处），
	// 但忘了 push 就会得到「人挂在部门上、部门却不存在」的幽灵状态。
	if (!team.departments.includes(department)) team.departments.push(department);
	const from = departmentOf(member);
	if (from && from !== department.name) {
		const old = departmentBy(team, from);
		if (old) {
			old.members = old.members.filter((n) => n !== member.name);
			// 原部门主管被调走：部门留着但暂时空缺，等 boss 补任或解散。
			if (old.manager === member.name) old.manager = "";
		}
	}
	member.department = department.name;
	if (role) member.role = role;
	if (!department.members.includes(member.name)) department.members.push(member.name);
}

/**
 * 建部：boss 指定部门名与部长。
 *
 * 部长必须是已在岗的成员（会被任命为 manager 并迁进这个部门）。不能是 boss 自己——
 * boss 不挂在部门里，它是用户这一侧的负责人。
 */
export function createDepartment(
	team: Team,
	paths: StewardPaths,
	input: { name: string; manager: string },
): Department {
	const name = assertDepartmentName(input.name);
	if (departmentBy(team, name)) throw new TeamError(`部门已存在：${name}`, paths.team);
	const member = locateMember(team, input.manager);
	if (!member) {
		throw new TeamError(`没有成员「${input.manager}」：建部要先招募一名部长，部长必须是已在岗的成员`, paths.team);
	}
	if (member.name === "boss" || member.role === "boss") throw new TeamError("boss 不能担任部门部长", paths.team);
	const dept: Department = { name, manager: member.name, members: [] };
	reviveDepartment(team, name);
	moveInto(team, dept, member, "manager");
	return dept;
}

/**
 * 补任部长：部门还在、部长空缺（原部长离任）时由 boss 指定一位。
 *
 * 原部长若还留在部门里（降职而非离任），降回 worker —— 一个部门只能有一个部长，
 * 两个 manager 会让 `upOf()` 的结果取决于数组顺序。
 */
export function appointManager(
	team: Team,
	paths: StewardPaths,
	department: string,
	manager: string,
): { dept: Department; previous?: string } {
	const dept = departmentBy(team, department);
	if (!dept) throw new TeamError(`没有部门「${department || "(空)"}」`, paths.team);
	const member = locateMember(team, manager);
	if (!member) throw new TeamError(`没有成员「${manager}」`, paths.team);
	if (member.name === "boss" || member.role === "boss") throw new TeamError("boss 不能担任部门部长", paths.team);
	const incumbent = team.members[dept.manager];
	const previous = incumbent && departmentOf(incumbent) === dept.name ? incumbent : undefined;
	if (previous && previous.name !== member.name && previous.role === "manager") previous.role = "worker";
	moveInto(team, dept, member, "manager");
	dept.manager = member.name;
	// 把被降回 worker 的旧部长也报上去：调用方要重绑它的会话身份，
	// 否则它还挂着 manager 的工具集与旧的上报线（审计实测过这个洞）。
	return { dept, ...(previous && previous.name !== member.name ? { previous: previous.name } : {}) };
}

/**
 * 校验一批招聘不会造出「没有部长的部门」。
 *
 * 规则：要进一个**还不存在**的部门，这一批里必须带该部门的 manager；
 * 例外是「这一批只有一个人」——先招一个干活的、再由 boss 补任部长是正常路径，
 * 而这个部门在 boss 补任前没人管，正好对应「部长空缺」这个显式状态（`vacancies()`）。
 * 已存在的部门即使部长空缺也可以进人：那是离任待补任的部门，不是新建。
 */
export function checkDepartments(
	team: Team,
	pending: ReadonlyArray<{ name: string; role: Role; department?: string }>,
): { ok: true } | { ok: false; reason: string } {
	const fresh = new Map<string, boolean>();
	for (const entry of pending) {
		const raw = (entry.department ?? "").trim();
		if (!raw) continue;
		// 入册入口（runtime-roster / authz）只走这里，必须和建部共用同一套名字校验：
		// 原型键会当字典键破坏 handover 数据；换行会截断 rolePrompt 身份行、把面板一行撑成两行。
		let dept: string;
		try {
			dept = assertDepartmentName(raw);
		} catch (error) {
			if (!(error instanceof TeamError)) throw error;
			return { ok: false, reason: error.message.replace(/ \(\)$/, "") };
		}
		if (departmentBy(team, dept)) continue;
		const hasManager = pending.some((p) => (p.department ?? "").trim() === dept && p.role === "manager");
		// 整批只招一个人、且它是工人：允许（他成为这个部门的第一位成员，部长等 boss 补任）。
		// 为什么不用「必须同批带部长」一刀切：boss 常见的路径就是先招一个干活的人，
		// 再招/任命部长；一刀切会把「先招工人」这条路堵死，却没换来任何安全——
		// 建部本来就已经强制有部长（`createDepartment()`），这里只是允许先有人。
		const solo = pending.length === 1;
		fresh.set(dept, (fresh.get(dept) ?? false) || hasManager || solo);
	}
	for (const [dept] of fresh) {
		if (!fresh.get(dept)) {
			return {
				ok: false,
				reason: `新建部门「${dept}」必须同批带一名部长（role: "manager"）：没有部长的部门收不了汇报，也没人管它的事。或者先把 department 留空，让他直属 boss`,
			};
		}
	}
	return { ok: true };
}

/**
 * 让 `department.members` 与成员表对齐（每次落盘前跑一次）。
 *
 * 为什么不手维护：add/remove 散落在招人、解雇、召回、调岗四处，只要有一处忘了同步，
 * `members` 就会永远留着幽灵名字或漏掉真人。以成员身上的 `department` 字段为准
 * （那是唯一真相），数组只是索引。
 *
 * 主管被解雇/调走 → `manager` 置空，部门留着等 boss 补任或解散（任务 3 的交接靠它认路）。
 */
export function alignDepartments(team: Team): void {
	const distinct = new Map<string, Department>();
	for (const dept of team.departments) {
		const lead = team.members[dept.manager];
		const manager = lead?.role === "manager" && lead.name !== "boss" && departmentOf(lead) === dept.name ? lead.name : "";
		const previous = distinct.get(dept.name);
		if (previous) previous.manager ||= manager;
		else {
			dept.manager = manager;
			distinct.set(dept.name, dept);
		}
	}
	team.departments = [...distinct.values()];
	for (const dept of team.departments) {
		const members = membersOf(team, dept.name);
		dept.members = members.map((member) => member.name);
		if (dept.manager) continue;
		const leads = members.filter((member) => member.role === "manager" && member.name !== "boss");
		if (leads.length === 1) dept.manager = leads[0]!.name;
	}
}

/**
 * 把老数据里的兜底部门改成「直属 boss」。
 *
 * 老版本所有成员都挂在 "general" 上，于是 `upOf()` 把 general 的 manager 当上级；
 * 但 general 从来不是真部门（没人建过它）。迁移后这些人直属 boss，行为不会更差，
 * 却让「直属」这件事在数据上成立。
 */
export function migrateDirect(team: Team): boolean {
	let changed = false;
	for (const member of Object.values(team.members)) {
		if (LEGACY_DIRECT.has((member.department ?? "").trim())) {
			member.department = DIRECT;
			changed = true;
		}
	}
	const before = team.departments.length;
	team.departments = team.departments.filter((d) => !LEGACY_DIRECT.has(d.name));
	if (team.departments.length !== before) changed = true;
	if (changed) alignDepartments(team);
	return changed;
}
