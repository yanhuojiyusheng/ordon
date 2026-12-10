import { reviveDepartment, TeamError } from "./team.js";
import type { StewardPaths } from "../project/paths.js";
import type { StewardLanguage } from "../i18n/index.js";
import { DEFAULT_CONFIG, type Department, type Member, type Role, type Team } from "./types.js";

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

/** 给人看的归属描述（提示词首行、面板、状态行共用）。`lang` 默认 `zh`，现有调用方输出不变。 */
export function departmentLabel(member: Pick<Member, "department">, lang: StewardLanguage = "zh"): string {
	const dept = departmentOf(member);
	if (lang !== "zh") return dept ? `Member of "${dept}"` : "Boss direct";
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

/** 名单展示与数字切换使用相同的分组和顺序（可选传入树序部门名列表）。 */
export function numberedRoster<T extends Pick<Member, "department">>(
	rows: readonly T[],
	departmentOrder?: readonly string[],
): Map<string, Array<{ member: T; number: number }>> {
	const groups = groupByDepartment(rows);
	let entries: Array<[string, T[]]>;
	if (departmentOrder && departmentOrder.length > 0) {
		const ordered: Array<[string, T[]]> = [];
		const added = new Set<string>();
		const pushKey = (key: string) => {
			if (added.has(key)) return;
			const group = groups.get(key);
			if (!group) return;
			added.add(key);
			ordered.push([key, group]);
		};
		pushKey("");
		for (const name of departmentOrder) pushKey(name);
		for (const key of groups.keys()) pushKey(key);
		entries = ordered;
	} else {
		entries = [...groups];
	}
	let number = 0;
	return new Map(entries.map(([department, group]) => [
		department,
		group.map((member) => ({ member, number: ++number })),
	]));
}

/** 找部门。 */
export function departmentBy(team: Team, name: string): Department | undefined {
	if (!name) return undefined;
	return team.departments.find((d) => d.name === name);
}

/** 返回部门的有效父部门名（一级部门或父部门不存在时返回 undefined）。 */
export function parentOf(team: Team, deptName: string): string | undefined {
	const dept = departmentBy(team, deptName);
	const parent = dept?.parent?.trim();
	if (!parent || parent === deptName) return undefined;
	return departmentBy(team, parent) ? parent : undefined;
}

/** 计算部门嵌套深度：一级部门 = 1，二级子部门 = 2，不存在 = 0（防环保护）。 */
export function departmentDepth(team: Team, deptName: string): number {
	if (!departmentBy(team, deptName)) return 0;
	let depth = 1;
	const seen = new Set<string>([deptName]);
	let cur = parentOf(team, deptName);
	while (cur && !seen.has(cur)) {
		seen.add(cur);
		depth += 1;
		cur = parentOf(team, cur);
	}
	return depth;
}

/** 列出指定父部门下的直接子部门（`parentName` 为空时返回所有一级部门），按名称排序。 */
export function childDepartments(team: Team, parentName?: string): Department[] {
	const targetParent = (parentName ?? "").trim();
	return team.departments
		.filter((d) => (parentOf(team, d.name) ?? "") === targetParent)
		.sort((a, b) => a.name.localeCompare(b.name));
}

/** 判断 `candidate` 是否是 `ancestor` 的严格子孙部门（防环保护）。 */
export function isDescendantDepartment(team: Team, candidate: string, ancestor: string): boolean {
	if (!candidate || !ancestor || candidate === ancestor) return false;
	const seen = new Set<string>([candidate]);
	let cur = parentOf(team, candidate);
	while (cur && !seen.has(cur)) {
		if (cur === ancestor) return true;
		seen.add(cur);
		cur = parentOf(team, cur);
	}
	return false;
}

/** 判断 `candidate` 是否等于 `deptName` 或其直接子部门（两级管理范围）。 */
export function isSameOrDirectChildDepartment(team: Team, candidate: string, deptName: string): boolean {
	if (!candidate || !deptName) return false;
	return candidate === deptName || parentOf(team, candidate) === deptName;
}

/** 返回 `deptName` 从直属父部门一路到一级根部门的祖先列表（不含自身，防环）。 */
export function departmentAncestors(team: Team, deptName: string): Department[] {
	const out: Department[] = [];
	const seen = new Set<string>([deptName]);
	let cur = parentOf(team, deptName);
	while (cur && !seen.has(cur)) {
		seen.add(cur);
		const dept = departmentBy(team, cur);
		if (!dept) break;
		out.push(dept);
		cur = parentOf(team, cur);
	}
	return out;
}

/** 按部门树前序遍历输出全部部门（供人类 UI 缩进展示，保证同一父部下的子部门紧随其后）。 */
export function departmentTreeOrder(team: Team): Array<{ dept: Department; depth: number; path: string[] }> {
	const out: Array<{ dept: Department; depth: number; path: string[] }> = [];
	const visited = new Set<string>();
	const visit = (parentName: string | undefined, depth: number, prefix: string[]): void => {
		for (const dept of childDepartments(team, parentName)) {
			if (visited.has(dept.name)) continue;
			visited.add(dept.name);
			const path = [...prefix, dept.name];
			out.push({ dept, depth, path });
			visit(dept.name, depth + 1, path);
		}
	};
	visit(undefined, 1, []);
	// 兜底：若有异常未挂到树上的孤立部门，仍补在尾部保证不丢人。
	for (const dept of team.departments) {
		if (!visited.has(dept.name)) {
			visited.add(dept.name);
			out.push({ dept, depth: 1, path: [dept.name] });
		}
	}
	return out;
}

/**
 * 返回指定领导（`"boss"` 或现任部门部长）的**第一级直属下属**：
 * - `boss`：未进部门的直属成员 + 所有一级部门现任部长；
 * - `部门 D 的现任部长`：D 内非部长直属成员 + D 下所有直接子部门的现任部长；
 * - 其他角色：空数组。
 */
export function directReportsOf(team: Team, leaderName: string): Member[] {
	if (leaderName === "boss") {
		const directStaff = Object.values(team.members).filter((m) => !departmentOf(m));
		const l1Managers = childDepartments(team, undefined)
			.map((d) => (d.manager ? team.members[d.manager] : undefined))
			.filter((m): m is Member => Boolean(m && m.role === "manager" && departmentOf(m) === dManagerDept(team, m)));
		return dedupeSortMembers([...directStaff, ...l1Managers]);
	}
	const leader = team.members[leaderName];
	if (!leader || leader.role !== "manager") return [];
	const deptName = departmentOf(leader);
	const dept = departmentBy(team, deptName);
	if (!dept || dept.manager !== leader.name) return [];
	const ownStaff = membersOf(team, deptName).filter((m) => m.name !== leader.name);
	const childManagers = childDepartments(team, deptName)
		.map((child) => (child.manager ? team.members[child.manager] : undefined))
		.filter((m): m is Member => Boolean(m && m.role === "manager" && departmentOf(m) === dManagerDept(team, m)));
	return dedupeSortMembers([...ownStaff, ...childManagers]);
}

function dManagerDept(team: Team, member: Member): string {
	const dept = departmentOf(member);
	return departmentBy(team, dept)?.manager === member.name ? dept : "";
}

function dedupeSortMembers(list: readonly Member[]): Member[] {
	const byName = new Map<string, Member>();
	for (const m of list) byName.set(m.name, m);
	return [...byName.values()].sort((a, b) => {
		const rankA = a.role === "manager" ? 0 : 1;
		const rankB = b.role === "manager" ? 0 : 1;
		return rankA - rankB || a.name.localeCompare(b.name);
	});
}

/**
 * 返回成员的**直线上级部门链**（从直属上级部门一路向上到一级部门，不含 `boss` 本身）：
 * - 普通成员：从本部门开始向上（本部门部长 → 父部门部长 → …）；
 * - 现任部长：从父部门开始向上（父部门部长 → 祖父部门部长 → …）；
 * - 直属 boss 成员或一级部长：返回空数组（直属上级即为 boss）。
 */
export function ancestorManagersOf(
	team: Team,
	member: Member,
): Array<{ department: string; manager?: Member }> {
	const deptName = departmentOf(member);
	if (!deptName) return [];
	const dept = departmentBy(team, deptName);
	if (!dept) return [];
	const isHead = member.role === "manager" && dept.manager === member.name;
	const chainDepts = isHead ? departmentAncestors(team, deptName) : [dept, ...departmentAncestors(team, deptName)];
	return chainDepts.map((d) => {
		const lead = d.manager ? team.members[d.manager] : undefined;
		const validLead = lead && lead.role === "manager" && departmentOf(lead) === d.name ? lead : undefined;
		return { department: d.name, ...(validLead ? { manager: validLead } : {}) };
	});
}

/**
 * 若某部门当前**部长空缺**，返回其临时代理上级（沿祖先链最近在岗部长，全空缺或一级部则返回 `"boss"`）；
 * 若该部门已有在岗有效部长（未空缺），返回 `undefined`（不触发任何代理穿透）。
 */
export function actingSuperiorOfDepartment(team: Team, deptName: string): string | undefined {
	const clean = deptName.trim();
	if (!clean) return undefined;
	const dept = departmentBy(team, clean);
	if (!dept) return undefined;
	const lead = dept.manager ? team.members[dept.manager] : undefined;
	if (lead && lead.role === "manager" && departmentOf(lead) === dept.name) return undefined;
	for (const ancestor of departmentAncestors(team, dept.name)) {
		const ancestorLead = ancestor.manager ? team.members[ancestor.manager] : undefined;
		if (ancestorLead && ancestorLead.role === "manager" && departmentOf(ancestorLead) === ancestor.name) {
			return ancestorLead.name;
		}
	}
	return "boss";
}

/**
 * 若某成员的**直属上级岗位当前空缺**，返回其临时代理上级（最近在岗祖先部长或 `"boss"`）；
 * 若直属上级在岗（或该成员直属 boss），返回 `undefined`。
 */
export function actingSuperiorOfMember(team: Team, member: Member): string | undefined {
	if (member.role === "boss") return undefined;
	const deptName = departmentOf(member);
	if (!deptName) return undefined;
	const dept = departmentBy(team, deptName);
	if (!dept) return undefined;
	const isHead = member.role === "manager" && dept.manager === member.name;
	if (!isHead) return actingSuperiorOfDepartment(team, deptName);
	const parent = parentOf(team, deptName);
	return parent ? actingSuperiorOfDepartment(team, parent) : undefined;
}

/** 返回现任部长的**同父部门兄弟部门现任部长**（树形同级隔离，不含自己，不含跨分支部门部长）。 */
export function siblingManagersOf(team: Team, member: Member): Member[] {
	const deptName = departmentOf(member);
	if (!deptName || member.role !== "manager") return [];
	const dept = departmentBy(team, deptName);
	if (!dept || dept.manager !== member.name) return [];
	const parent = parentOf(team, deptName);
	return childDepartments(team, parent)
		.filter((d) => d.name !== deptName)
		.map((d) => (d.manager ? team.members[d.manager] : undefined))
		.filter((m): m is Member => Boolean(m && m.name !== member.name && m.role === "manager" && departmentOf(m) === dManagerDept(team, m)))
		.sort((a, b) => a.name.localeCompare(b.name));
}

/** 将成员迁出原部门并调回直属 boss（若原为部长，原部门留空缺且该成员降为 worker）。 */
export function moveMemberToDirect(team: Team, member: Member): void {
	const from = departmentOf(member);
	if (from) {
		const old = departmentBy(team, from);
		if (old) {
			old.members = old.members.filter((n) => n !== member.name);
			if (old.manager === member.name) old.manager = "";
		}
	}
	member.department = DIRECT;
	if (member.role === "manager") member.role = "worker";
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
	if (!name) throw new TeamError("department name cannot be empty (leave it blank for a boss direct report)", "");
	if (/[\r\n\t]/.test(name)) throw new TeamError(`department name cannot contain newlines or tabs: ${JSON.stringify(name)}`, "");
	if (PROTOTYPE_KEYS.has(name)) {
		throw new TeamError(`department name cannot be a JavaScript prototype key: ${name}`, "");
	}
	if (name.length > 24) throw new TeamError(`department name too long (≤24 characters): ${name}`, "");
	if (LEGACY_DIRECT.has(name)) {
		throw new TeamError(`"${name}" is not a department name: leave it blank for a boss direct report`, "");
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
 * 建部：指定部门名、部长与可选父部门（留空 = 一级部门，非空 = 子部门）。
 *
 * 部长必须是已在岗的成员（会被任命为 manager 并迁进这个部门）。不能是 boss 自己——
 * boss 不挂在部门里，它是用户这一侧的负责人。
 */
export function createDepartment(
	team: Team,
	paths: StewardPaths,
	input: { name: string; manager: string; parent?: string; maxDepth?: number },
): Department {
	const name = assertDepartmentName(input.name);
	if (departmentBy(team, name)) throw new TeamError(`department already exists: ${name}`, paths.team);
	const rawParent = (input.parent ?? "").trim();
	let parent: string | undefined;
	const maxDepth = Math.max(1, Math.floor(input.maxDepth ?? DEFAULT_CONFIG.maxDepartmentDepth));
	if (rawParent) {
		const parentDept = departmentBy(team, rawParent);
		if (!parentDept) throw new TeamError(`parent department does not exist: ${rawParent}`, paths.team);
		const nextDepth = departmentDepth(team, parentDept.name) + 1;
		if (nextDepth > maxDepth) {
			throw new TeamError(
				`department nesting exceeds the limit: at most ${maxDepth} department levels (${maxDepth + 1} management levels including boss); cannot nest a sub-department under "${parentDept.name}"`,
				paths.team,
			);
		}
		parent = parentDept.name;
	}
	const member = locateMember(team, input.manager);
	if (!member) {
		throw new TeamError(`no member "${input.manager}": create the department after hiring a manager, and the manager must already be on duty`, paths.team);
	}
	if (member.name === "boss" || member.role === "boss") throw new TeamError("boss cannot serve as a department manager", paths.team);
	const dept: Department = {
		name,
		manager: member.name,
		members: [],
		...(parent ? { parent } : {}),
	};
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
	if (!dept) throw new TeamError(`no department "${department || "(empty)"}"`, paths.team);
	const member = locateMember(team, manager);
	if (!member) throw new TeamError(`no member "${manager}"`, paths.team);
	if (member.name === "boss" || member.role === "boss") throw new TeamError("boss cannot serve as a department manager", paths.team);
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
	pending: ReadonlyArray<{ name: string; role: Role; department?: string; parentDepartment?: string }>,
	options?: { maxDepth?: number },
): { ok: true } | { ok: false; reason: string } {
	const maxDepth = Math.max(1, Math.floor(options?.maxDepth ?? DEFAULT_CONFIG.maxDepartmentDepth));
	const fresh = new Map<string, boolean>();
	const freshParents = new Map<string, string | undefined>();
	const batchManagersByDept = new Map<string, number>();

	for (const entry of pending) {
		const raw = (entry.department ?? "").trim();
		const rawParent = (entry.parentDepartment ?? "").trim();
		if (!raw) {
			if (rawParent) {
				return { ok: false, reason: "Refused: parentDepartment cannot be set without department" };
			}
			continue;
		}
		// 入册入口（runtime-roster / authz）只走这里，必须和建部共用同一套名字校验：
		// 原型键会当字典键破坏 handover 数据；换行会截断 rolePrompt 身份行、把面板一行撑成两行。
		let dept: string;
		try {
			dept = assertDepartmentName(raw);
		} catch (error) {
			if (!(error instanceof TeamError)) throw error;
			return { ok: false, reason: error.message.replace(/ \(\)$/, "") };
		}
		if (entry.role === "manager") {
			const count = (batchManagersByDept.get(dept) ?? 0) + 1;
			if (count > 1) {
				return { ok: false, reason: `department "${dept}" may only have one manager (role: "manager")` };
			}
			batchManagersByDept.set(dept, count);
		}

		const existing = departmentBy(team, dept);
		if (existing) {
			if (rawParent && rawParent !== (existing.parent ?? "")) {
				return {
					ok: false,
					reason: `department "${dept}" already exists and belongs to "${existing.parent ?? "boss direct reports"}"; it cannot be re-parented to "${rawParent}" in hire`,
				};
			}
			if (entry.role === "manager" && existing.manager && team.members[existing.manager]) {
				return {
					ok: false,
					reason: `department "${dept}" already has a serving manager (${existing.manager}); no new manager may be hired into it; use dept({ action: "lead" }) to change the manager`,
				};
			}
			continue;
		}

		if (rawParent) {
			let parentName: string;
			try {
				parentName = assertDepartmentName(rawParent);
			} catch (error) {
				if (!(error instanceof TeamError)) throw error;
				return { ok: false, reason: error.message.replace(/ \(\)$/, "") };
			}
			if (parentName === dept) {
				return { ok: false, reason: `department "${dept}" cannot be its own parent department` };
			}
			if (freshParents.has(dept) && freshParents.get(dept) !== parentName) {
				return { ok: false, reason: `the parent of department "${dept}" differs within the same batch` };
			}
			freshParents.set(dept, parentName);
		} else if (!freshParents.has(dept)) {
			freshParents.set(dept, undefined);
		}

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
				reason: `new department "${dept}" must include a manager (role: "manager") in the same batch: a department without a manager cannot receive reports and nobody runs it; alternatively leave department blank so the member reports directly to boss`,
			};
		}
	}
	// 校验新建子部门的父部门存在性、无环与最大层级深度。
	for (const [dept, parentName] of freshParents) {
		if (!parentName) continue;
		const seen = new Set<string>([dept]);
		let depth = 1;
		let cur: string | undefined = parentName;
		while (cur) {
			if (seen.has(cur)) {
				return { ok: false, reason: `department hierarchy has a cycle: ${dept} → ${cur}` };
			}
			seen.add(cur);
			const existingParent = departmentBy(team, cur);
			if (existingParent) {
				depth += departmentDepth(team, existingParent.name);
				break;
			}
			if (freshParents.has(cur)) {
				depth += 1;
				cur = freshParents.get(cur);
				continue;
			}
			return { ok: false, reason: `parent department does not exist: ${cur} (when creating sub-department "${dept}" the parent must already exist or be created in the same batch)` };
		}
		if (depth > maxDepth) {
			return {
				ok: false,
				reason: `department nesting exceeds the limit: at most ${maxDepth} department levels (${maxDepth + 1} management levels including boss); cannot nest sub-department "${dept}" under "${parentName}"`,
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
		const parent = typeof dept.parent === "string" && dept.parent.trim() ? dept.parent.trim() : undefined;
		const previous = distinct.get(dept.name);
		if (previous) {
			previous.manager ||= manager;
			if (!previous.parent && parent) previous.parent = parent;
		} else {
			dept.manager = manager;
			if (parent) dept.parent = parent;
			else delete dept.parent;
			distinct.set(dept.name, dept);
		}
	}
	team.departments = [...distinct.values()];
	// 清理失效或成环的 parent 指针，确保部门树严格无环。
	for (const dept of team.departments) {
		if (!dept.parent) continue;
		if (dept.parent === dept.name || !distinct.has(dept.parent)) {
			delete dept.parent;
			continue;
		}
		const seen = new Set<string>([dept.name]);
		let cur: string | undefined = dept.parent;
		let cyclic = false;
		while (cur) {
			if (seen.has(cur)) {
				cyclic = true;
				break;
			}
			seen.add(cur);
			cur = distinct.get(cur)?.parent;
		}
		if (cyclic) delete dept.parent;
	}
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
