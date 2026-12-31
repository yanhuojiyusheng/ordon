import { reviveDepartment, TeamError } from "./team.ts";
import type { OrdonPaths } from "../project/paths.js";
import type { OrdonLanguage } from "../i18n/index.js";
import { actingSuperiorOfDepartmentLike, activeManagerOfDepartmentLike } from "./dept-tree.ts";
import { poolsInScope } from "./pool.ts";
import { DEFAULT_CONFIG, RESERVED_TARGET_KEYWORDS, type Department, type Member, type PoolRole, type Role, type Team } from "./types.ts";

/**
 * Departments: who works where and who reports to whom.
 *
 * Three hard rules (all gated here; the runtime only calls in):
 *  1) **A department must have a manager**. A department without one is an unclaimed signboard: member reports go into thin air
 *     (in the old implementation `upOf()` bounced the person straight to boss when `manager === ""`, breaking the hierarchy in the data).
 *     So creating a department must name a manager; after the manager leaves it enters a "vacant, awaiting replacement" state and reports are persisted first (see handover.ts).
 *  2) **Only boss can create departments or change managers**. A manager's authority covers only its own department and cannot conjure departments to expand its power.
 *  3) **Not being in any department = reporting directly to boss**. The old code used "general" as a fallback department, making "everyone belongs to
 *     general" indistinguishable from "nobody belongs", and the prompt's first line could only say "a member of the general department".
 *     Now an empty string means "reports directly to boss", and no fictional department exists.
 */

/** How "reports directly to boss" is written in the data. */
export const DIRECT = "";

/** The old fallback department name: now only used to migrate old data cleanly. */
const LEGACY_DIRECT = new Set(["general", "全局", "默认"]);

/**
 * Names reserved to mean "boss direct" by move targets (`runtime-roster` treats the English `direct` keyword and its Chinese alias as boss-direct).
 *
 * New departments must not take them, but old data may already hold a department with such a name: keeping them out of
 * `LEGACY_DIRECT` means `migrateDirect()` neither deletes nor rewrites those existing departments on load.
 */
const RESERVED_DIRECT = new Set(["direct", "直属"]);

/**
 * Keys on the JavaScript prototype (a fixed table, not the prototype-chain-dependent check like `name in {}`).
 *
 * Why it must be blocked: department names are used as dictionary keys (`departments`, `vacated` in `handover.json`),
 * where on a plain object `box["__proto__"] = x` changes the prototype instead of creating a key and `box["constructor"]` yields the
 * inherited function — the user sees `TypeError: Cannot read properties of undefined (reading 'push')`.
 * These names are also meaningless in the domain, so the entry rejects them outright and leaves "who is who" to the allowlist.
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

/**
 * Target prefix (`dept:<name>` / `department:<name>`, case-insensitive) stripped by `stripDepartmentPrefix()`.
 * Department names may still contain these forms; target resolution matches an exact existing department name first.
 */
const DEPARTMENT_TARGET_PREFIX_RE = /^(?:dept|department):/i;

/** A member's department name (empty string = reports directly to boss). */
export function departmentOf(member: Pick<Member, "department">): string {
	return (member.department ?? "").trim();
}

/** Whether the member reports directly to boss. */
export function isDirect(member: Pick<Member, "department">): boolean {
	return departmentOf(member) === DIRECT;
}

/** Human-facing placement description (shared by the prompt's first line, the panel and the status line). `lang` defaults to `zh`, so existing callers' output is unchanged. */
export function departmentLabel(member: Pick<Member, "department">, lang: OrdonLanguage = "zh"): string {
	const dept = departmentOf(member);
	if (lang !== "zh") return dept ? `Member of "${dept}"` : "Boss direct";
	return dept ? `「${dept}」部门` : "boss 直属";
}

/** Group by the roster's existing order, keeping member order inside each department. */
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

/** Roster display and numeric switching use the same grouping and order (an optional tree-ordered department name list may be passed in). */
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

/** Find a department by exact name. */
export function departmentBy(team: Team, name: string): Department | undefined {
	if (!name) return undefined;
	return team.departments.find((d) => d.name === name);
}

/** Find a department by exact name first, falling back to a unique case-insensitive match (fail-closed on ambiguity). */
export function locateDepartment(team: Team, rawName: string): Department | undefined {
	const name = rawName.trim();
	if (!name) return undefined;
	const exact = team.departments.find((d) => d.name === name);
	if (exact) return exact;
	const lowered = name.toLowerCase();
	const ciMatches = team.departments.filter((d) => d.name.trim().toLowerCase() === lowered);
	return ciMatches.length === 1 ? ciMatches[0] : undefined;
}

/** Return a department's effective parent name (undefined for a first-level department or when the parent does not exist). */
export function parentOf(team: Team, deptName: string): string | undefined {
	const dept = departmentBy(team, deptName);
	const parent = dept?.parent?.trim();
	if (!parent || parent === deptName) return undefined;
	return departmentBy(team, parent) ? parent : undefined;
}

/** Compute a department's nesting depth: first-level = 1, second-level sub-department = 2, missing = 0 (cycle protection). */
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

/** List the direct sub-departments of a given parent (`parentName` empty returns all first-level departments), sorted by name. */
export function childDepartments(team: Team, parentName?: string): Department[] {
	const targetParent = (parentName ?? "").trim();
	return team.departments
		.filter((d) => (parentOf(team, d.name) ?? "") === targetParent)
		.sort((a, b) => a.name.localeCompare(b.name));
}

/** Whether `candidate` is a strict descendant department of `ancestor` (cycle protection). */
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

/** Whether a department's manager seat is filled by a current on-duty manager member. */
export function departmentHasActiveManager(team: Team, dept: Department): boolean {
	const manager = dept.manager ? team.members[dept.manager] : undefined;
	return Boolean(manager && manager.role === "manager" && departmentOf(manager) === dept.name);
}

/** Whether any strict descendant department of `deptName` currently has an active manager of its own. */
export function departmentSubtreeHasActiveDescendantManager(team: Team, deptName: string): boolean {
	const queue = childDepartments(team, deptName);
	const seen = new Set<string>();
	while (queue.length > 0) {
		const dept = queue.shift()!;
		if (seen.has(dept.name)) continue;
		seen.add(dept.name);
		if (departmentHasActiveManager(team, dept)) return true;
		queue.push(...childDepartments(team, dept.name));
	}
	return false;
}

/**
 * Whether a managerless temporary department is shielded from release because its own subtree still contains an
 * active descendant manager (e.g. its manager moved into one of its own sub-departments).
 */
export function isTemporaryDepartmentShieldedByActiveDescendant(team: Team, dept: Department): boolean {
	return (
		dept.temporary === true &&
		!departmentHasActiveManager(team, dept) &&
		departmentSubtreeHasActiveDescendantManager(team, dept.name)
	);
}

/** Whether `candidate` equals `deptName` or is one of its direct sub-departments (the two-level management scope). */
export function isSameOrDirectChildDepartment(team: Team, candidate: string, deptName: string): boolean {
	if (!candidate || !deptName) return false;
	return candidate === deptName || parentOf(team, candidate) === deptName;
}

/** Return `deptName`'s ancestors from the direct parent up to the first-level root (excluding itself, cycle-safe). */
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

/** Output all departments in department-tree preorder (for indented human UI, guaranteeing that a parent's sub-departments follow it immediately). */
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
	// Fallback: if any orphan department failed to attach to the tree, still append it at the end so nobody is lost.
	for (const dept of team.departments) {
		if (!visited.has(dept.name)) {
			visited.add(dept.name);
			out.push({ dept, depth: 1, path: [dept.name] });
		}
	}
	return out;
}

/**
 * Return the **first-level direct subordinates** of a given leader (`"boss"` or the current department manager):
 * - `boss`: direct members outside departments + every current first-level department manager;
 * - `the current manager of department D`: non-manager direct members of D + the current managers of all D's direct sub-departments;
 * - any other role: an empty array.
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
 * Return a member's **line-of-report department chain** (from the direct superior department all the way up to the first level, excluding `boss` itself):
 * - an ordinary member: starts from its own department and goes up (own manager → parent department manager → …);
 * - the current manager: starts from the parent department and goes up (parent manager → grandparent manager → …);
 * - a member reporting directly to boss, or a first-level manager: an empty array (the direct superior is boss).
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
 * If a department currently has a **vacant manager**, return its temporary acting superior (the nearest on-duty manager along the ancestor chain, or `"boss"` when all are vacant or it is first-level);
 * if the department already has a valid on-duty manager (not vacant), return `undefined` (no acting penetration is triggered).
 */
/** Return the sitting manager of `deptName` (verifying `role === "manager"` and current department match), or `undefined` if vacant. */
export function activeManagerOfDepartment(team: Team, deptName: string): string | undefined {
	return activeManagerOfDepartmentLike(team, deptName);
}

export function actingSuperiorOfDepartment(team: Team, deptName: string): string | undefined {
	return actingSuperiorOfDepartmentLike(team, deptName);
}

/**
 * If a member's **direct superior post is currently vacant**, return its temporary acting superior (the nearest on-duty ancestor manager or `"boss"`);
 * if the direct superior is on duty (or the member reports directly to boss), return `undefined`.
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

/** Weight applied to standing (non-temporary) direct pool members when computing effective direct span (80%, rounded up, min 1). */
export const DIRECT_POOL_SPAN_WEIGHT = 0.8;

/** Effective direct-span units contributed by a standing (non-temporary) direct pool. */
export function directPoolSpanUnits(livePermanentMemberCount: number): number {
	return Math.max(1, Math.ceil((livePermanentMemberCount * Math.round(DIRECT_POOL_SPAN_WEIGHT * 100)) / 100));
}

export interface PermanentDirectPoolSpan {
	name: string;
	role: PoolRole;
	memberCount: number;
	spanUnits: number;
}

export interface PermanentDirectSpan {
	spanCount: number;
	ungrouped: Member[];
	standingPoolsCount: number;
	poolSpanUnits: number;
	poolMemberCount: number;
	standingPools: PermanentDirectPoolSpan[];
	oversizedDirectPools: PermanentDirectPoolSpan[];
}

/**
 * Effective permanent direct span for a tier (`""` = boss direct; non-empty = department):
 * - each unpooled permanent direct staff member counts as 1;
 * - each permanent child-department manager in `reports` counts as 1;
 * - each standing (non-temporary) pool in this tier counts at 80% of its live permanent members (rounded up, min 1).
 * Temporary members, temporary pools, and pooled members are never counted as ungrouped direct staff.
 */
export function permanentDirectSpan(
	team: Team,
	dept: string,
	reports: readonly Member[],
): PermanentDirectSpan {
	const scope = dept.trim();
	const ungrouped: Member[] = [];
	let childManagers = 0;
	for (const m of reports) {
		if (m.temporary) continue;
		if (departmentOf(m) === scope) {
			if (!m.pool) ungrouped.push(m);
		} else {
			childManagers += 1;
		}
	}
	const standingPools: PermanentDirectPoolSpan[] = [];
	let poolSpanUnits = 0;
	let poolMemberCount = 0;
	for (const pool of poolsInScope(team, scope)) {
		if (pool.temporary) continue;
		const memberCount = pool.members.filter((name) => {
			const member = team.members[name];
			return member !== undefined && !member.temporary;
		}).length;
		const spanUnits = directPoolSpanUnits(memberCount);
		poolSpanUnits += spanUnits;
		poolMemberCount += memberCount;
		standingPools.push({ name: pool.name, role: pool.role, memberCount, spanUnits });
	}
	const oversizedDirectPools = standingPools.filter((p) => p.spanUnits >= 2);
	return {
		spanCount: ungrouped.length + childManagers + poolSpanUnits,
		ungrouped,
		standingPoolsCount: standingPools.length,
		poolSpanUnits,
		poolMemberCount,
		standingPools,
		oversizedDirectPools,
	};
}

/**
 * Single-source direct-span overflow warning shared by `hire` receipts and `[ORDON ACTIVE]`.
 * Cause-agnostic: emits one unified `[org span warning]` line without branching on ungrouped vs pool-only composition.
 */
export function formatDirectSpanWarning(spanCount: number, threshold: number, scopeDept = ""): string {
	const scope = scopeDept.trim();
	if (scope) {
		return `[org span warning] You are managing too many direct reports in "${scope}" (${spanCount}, limit ${threshold}). Please consider using your current project knowledge to build sub-departments via dept or hire({ departments }) to help you.`;
	}
	return `[org span warning] You are managing too many direct reports (${spanCount}, limit ${threshold}). Please consider using your current project knowledge to build departments via dept or hire({ departments }) to help you.`;
}

/** Strip optional `"dept:"` or `"department:"` prefix from a target string and trim whitespace. */
export function stripDepartmentPrefix(raw: string): { name: string; explicitPrefix: boolean } {
	const trimmed = raw.trim();
	const match = DEPARTMENT_TARGET_PREFIX_RE.exec(trimmed);
	if (match) {
		return { name: trimmed.slice(match[0].length).trim(), explicitPrefix: true };
	}
	return { name: trimmed, explicitPrefix: false };
}

export type ResolvedDepartmentTarget =
	| { ok: true; department: string; manager: Member; explicitPrefix: boolean }
	| { ok: false; department: string; vacant?: boolean; explicitPrefix: boolean; reason: string };

/**
 * Resolve a target string naming a department (`"<dept>"` or `"dept:<dept>"`) to its sitting manager.
 * Returns `undefined` when a bare target does not match any department name (so callers fall through to member lookup).
 * Returns `{ ok: false, ... }` when an explicit `dept:` prefix misses or when a matched department has a vacant manager seat.
 *
 * An exact existing department name wins over the `dept:`/`department:` prefix syntax: a roster may hold a department
 * literally named `dept:eng`, and that department stays addressable under its own name (the prefix still resolves
 * `dept:<name>` for every department whose exact name does not exist).
 */
export function resolveDepartmentManagerTarget(
	team: Team,
	rawTarget: string,
): ResolvedDepartmentTarget | undefined {
	const trimmed = rawTarget.trim();
	const { name, explicitPrefix } = locateDepartment(team, trimmed)
		? { name: trimmed, explicitPrefix: false }
		: stripDepartmentPrefix(rawTarget);
	if (!name) {
		return explicitPrefix
			? { ok: false, department: "", explicitPrefix: true, reason: "Refused: department target name cannot be empty." }
			: undefined;
	}
	const dept = locateDepartment(team, name);
	if (!dept) {
		return explicitPrefix
			? { ok: false, department: name, explicitPrefix: true, reason: `Department "${name}" not found.` }
			: undefined;
	}
	const mgr = dept.manager ? team.members[dept.manager] : undefined;
	if (!mgr || mgr.role !== "manager" || departmentOf(mgr) !== dept.name) {
		return {
			ok: false,
			department: dept.name,
			vacant: true,
			explicitPrefix,
			reason: `Refused: department "${dept.name}" currently has no sitting manager (vacant); appoint a manager via dept({ action: "lead", department: "${dept.name}", manager: "..." }) or dispatch directly to its staff.`,
		};
	}
	return { ok: true, department: dept.name, manager: mgr, explicitPrefix };
}

/** Return the current managers of the **sibling departments under the same parent** of the current manager (tree-level isolation: not itself, not managers of cross-branch departments). */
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

/**
 * A temporary department loses its manager: the department stays vacant for now, and its remaining temporary staff
 * carry the manager-departure marker so the release gate dissolves the department once their work settles.
 * Seating a replacement manager naturally ends the vacancy without a department-level flag.
 */
export function markTemporaryDepartmentManagerDeparture(team: Team, dept: Department): void {
	if (dept.temporary !== true) return;
	delete dept.autoReleasePending;
	for (const memberName of dept.members) {
		const staff = team.members[memberName];
		if (staff?.temporary) staff.autoReleasePending = true;
	}
}

/** Move a member out of its department and back under boss's direct command (if it was the manager, the department is left vacant and the member is demoted to worker). */
export function moveMemberToDirect(team: Team, member: Member): void {
	const from = departmentOf(member);
	if (from) {
		const old = departmentBy(team, from);
		if (old) {
			old.members = old.members.filter((n) => n !== member.name);
			if (old.manager === member.name) {
				old.manager = "";
				markTemporaryDepartmentManagerDeparture(team, old);
			}
		}
	}
	member.department = DIRECT;
	if (member.role === "manager") member.role = "worker";
}

/** Members of a department (sorted by name, stable output). */
export function membersOf(team: Team, name: string): Member[] {
	return Object.values(team.members)
		.filter((m) => departmentOf(m) === name)
		.sort((a, b) => a.name.localeCompare(b.name));
}

/** Names of departments whose manager post is vacant (needed by both appointment and handover). */
export function vacancies(team: Team): string[] {
	return team.departments
		.filter((d) => {
			const lead = d.manager ? team.members[d.manager] : undefined;
			return !lead || lead.role !== "manager" || departmentOf(lead) !== d.name;
		})
		.map((d) => d.name);
}

/** Validate a department name: short, single-line, not a fallback name. */
export function assertDepartmentName(raw: string | undefined): string {
	const name = (raw ?? "").trim();
	if (!name) throw new TeamError("department name cannot be empty (leave it blank for a boss direct report)", "");
	if (/[\r\n\t]/.test(name)) throw new TeamError(`department name cannot contain newlines or tabs: ${JSON.stringify(name)}`, "");
	// C0 (\u0000-\u001f) and C1 (\u007f-\u009f) controls, matching `assertCodename`: department names are spliced into
	// terminal notices/boards, so an ESC/OSC/C1 payload must never pass through.
	if (/[\u0000-\u001f\u007f-\u009f]/.test(name)) {
		throw new TeamError(`department name cannot contain control characters (ESC/OSC/C0/C1): ${JSON.stringify(name)}`, "");
	}
	if (PROTOTYPE_KEYS.has(name)) {
		throw new TeamError(`department name cannot be a JavaScript prototype key: ${name}`, "");
	}
	if (name.length > 24) throw new TeamError(`department name too long (≤24 characters): ${name}`, "");
	const lowered = name.toLowerCase();
	if (RESERVED_TARGET_KEYWORDS.has(lowered)) {
		throw new TeamError(`"${name}" is a reserved workflow target keyword and cannot be a department name`, "");
	}
	if (RESERVED_DIRECT.has(name)) {
		throw new TeamError(`"${name}" is reserved for boss direct reports: leave the department name blank for a boss direct report`, "");
	}
	if (LEGACY_DIRECT.has(name)) {
		throw new TeamError(`"${name}" is not a department name: leave it blank for a boss direct report`, "");
	}
	return name;
}

/** Find a person by exact name/codename, falling back to a unique case-insensitive match (fail-closed on ambiguity). */
export function locateMember(team: Team, who: string): Member | undefined {
	// `Object.hasOwn` must be asked first: `team.members` is a plain object, `team.members["constructor"]`
	// yields the function on the prototype and `team.members["__proto__"]` the prototype object — used as a Member it
	// would demote a real manager to worker and write lead as `[object Object]`. Only keys in our own table count.
	if (Object.hasOwn(team.members, who)) {
		const own = team.members[who];
		if (own) return own;
	}
	const trimmed = who.trim();
	if (!trimmed) return undefined;
	if (trimmed !== who && Object.hasOwn(team.members, trimmed)) {
		const own = team.members[trimmed];
		if (own) return own;
	}
	const allMembers = Object.values(team.members);
	const exactCodename = allMembers.find((m) => m.codename === trimmed);
	if (exactCodename) return exactCodename;

	const lowered = trimmed.toLowerCase();
	const ciById = Object.entries(team.members)
		.filter(([id, m]) => Object.hasOwn(team.members, id) && Boolean(m) && id.trim().toLowerCase() === lowered)
		.map(([, m]) => m);
	if (ciById.length === 1) return ciById[0];
	if (ciById.length > 1) return undefined;

	const ciByCodename = allMembers.filter((m) => m.codename.trim().toLowerCase() === lowered);
	return ciByCodename.length === 1 ? ciByCodename[0] : undefined;
}

/**
 * Put a member into a department (moving them out of the old one) and keep the department's members array consistent with the member table.
 *
 * When `role` is passed it changes too (creating a department / filling a vacancy is an appointment, and an appointment is a promotion).
 */
export function moveInto(team: Team, department: Department, member: Member, role?: Role): void {
	const effectiveRole = role ?? member.role;
	if (department.temporary && !member.temporary) {
		throw new TeamError(
			`temporary department "${department.name}" cannot accept non-temporary member "${member.codename}" (${member.name})`,
			"",
		);
	}
	if (!department.temporary && effectiveRole === "manager" && member.temporary) {
		throw new TeamError(
			`standing department "${department.name}" cannot have temporary member "${member.codename}" (${member.name}) as manager`,
			"",
		);
	}
	// The department object must already be in team.departments: pushing to it before moving is a common pattern (used once in this file),
	// but forgetting the push produces a ghost state where "the person hangs on a department that does not exist".
	if (!team.departments.includes(department)) team.departments.push(department);
	const from = departmentOf(member);
	if (from && from !== department.name) {
		const old = departmentBy(team, from);
		if (old) {
			old.members = old.members.filter((n) => n !== member.name);
			// The previous department's manager was moved away: the department stays but is vacant for now, awaiting boss to fill or dissolve it.
			if (old.manager === member.name) {
				old.manager = "";
				markTemporaryDepartmentManagerDeparture(team, old);
			}
		}
	}
	member.department = department.name;
	if (role) member.role = role;
	if (!department.members.includes(member.name)) department.members.push(member.name);
	// Seating a manager in a temporary department is fresh work: clear any deferred-release hold and stale
	// manager-departure markers on the department and every seated member (same invariant as `hire` seating), so a
	// replacement manager does not inherit the previous manager's hold and get released by the next sweep.
	if (department.temporary === true && effectiveRole === "manager") {
		clearTemporaryDepartmentReleaseHolds(team, department);
	}
}

/** Drop a temporary department's deferred-release hold and stale member departure markers (manager seating). */
function clearTemporaryDepartmentReleaseHolds(team: Team, dept: Department): void {
	delete dept.autoReleasePending;
	for (const memberName of dept.members) {
		const seated = team.members[memberName];
		// Explicit `false` mirrors hire seating: a merge save must not resurrect a stale `true` from disk.
		if (seated?.temporary && seated.autoReleasePending) seated.autoReleasePending = false;
	}
}

/**
 * Create a department: name, manager and an optional parent (empty = first-level, non-empty = sub-department).
 *
 * The manager must be an existing on-duty member (appointed as manager and moved into this department). It cannot be boss itself —
 * boss does not sit in a department; it is the owner on the user's side.
 */
export function createDepartment(
	team: Team,
	paths: OrdonPaths,
	input: { name: string; manager: string; parent?: string; maxDepth?: number; temporary?: boolean },
): Department {
	const name = assertDepartmentName(input.name);
	if (team.pools?.some((pool) => pool.name === name)) {
		throw new TeamError(
			`department name "${name}" collides with existing pool "${name}"; choose another name or dissolve the pool first`,
			paths.team,
		);
	}
	if (departmentBy(team, name)) throw new TeamError(`department already exists: ${name}`, paths.team);
	const rawParent = (input.parent ?? "").trim();
	let parent: string | undefined;
	const maxDepth = Math.max(1, Math.floor(input.maxDepth ?? DEFAULT_CONFIG.maxDepartmentDepth));
	const isTemporary = input.temporary === true;
	if (rawParent) {
		const parentDept = departmentBy(team, rawParent);
		if (!parentDept) throw new TeamError(`parent department does not exist: ${rawParent}`, paths.team);
		const tempAncestor = parentDept.temporary
			? parentDept
			: departmentAncestors(team, parentDept.name).find((anc) => anc.temporary === true);
		if (tempAncestor && !isTemporary) {
			throw new TeamError(
				`sub-department "${name}" under temporary department "${tempAncestor.name}" must also be temporary (pass temporary: true)`,
				paths.team,
			);
		}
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
	if (isTemporary && !member.temporary) {
		throw new TeamError(
			`temporary department "${name}" cannot appoint non-temporary member "${member.codename}" (${member.name}) as manager`,
			paths.team,
		);
	}
	if (!isTemporary && member.temporary) {
		throw new TeamError(
			`standing department "${name}" cannot appoint temporary member "${member.codename}" (${member.name}) as manager`,
			paths.team,
		);
	}
	const dept: Department = {
		name,
		manager: member.name,
		members: [],
		...(parent ? { parent } : {}),
		...(isTemporary ? { temporary: true } : {}),
	};
	reviveDepartment(team, name);
	moveInto(team, dept, member, "manager");
	return dept;
}

/**
 * Fill a manager vacancy: when the department still exists but the manager post is vacant (the previous manager left), boss names one.
 *
 * If the previous manager is still in the department (demoted rather than departed), demote it back to worker — a department has exactly one manager,
 * and two managers would make `upOf()` depend on array order.
 */
export function appointManager(
	team: Team,
	paths: OrdonPaths,
	department: string,
	manager: string,
): { dept: Department; previous?: string } {
	const dept = departmentBy(team, department);
	if (!dept) throw new TeamError(`no department "${department || "(empty)"}"`, paths.team);
	const member = locateMember(team, manager);
	if (!member) throw new TeamError(`no member "${manager}"`, paths.team);
	if (member.name === "boss" || member.role === "boss") throw new TeamError("boss cannot serve as a department manager", paths.team);
	if (dept.temporary && !member.temporary) {
		throw new TeamError(
			`temporary department "${dept.name}" cannot appoint non-temporary member "${member.codename}" (${member.name}) as manager`,
			paths.team,
		);
	}
	if (!dept.temporary && member.temporary) {
		throw new TeamError(
			`standing department "${dept.name}" cannot appoint temporary member "${member.codename}" (${member.name}) as manager`,
			paths.team,
		);
	}
	const incumbent = team.members[dept.manager];
	const previous = incumbent && departmentOf(incumbent) === dept.name ? incumbent : undefined;
	if (previous && previous.name !== member.name && previous.role === "manager") previous.role = "worker";
	moveInto(team, dept, member, "manager");
	dept.manager = member.name;
	// Report the old manager demoted back to worker as well: the caller must rebind its session identity,
	// otherwise it still carries the manager tool set and the old reporting line (the audit measured this hole).
	return { dept, ...(previous && previous.name !== member.name ? { previous: previous.name } : {}) };
}

/**
 * Validate that a batch hire does not create "a department without a manager".
 *
 * Rule: to join a department that **does not exist yet**, the batch must include that department's manager;
 * the exception is "this batch has a single member" — hiring a worker first and having boss fill the manager post afterwards is a normal path,
 * and that department has nobody in charge until boss fills it, which is exactly the explicit "manager vacant" state (`vacancies()`).
 * An existing department may receive people even with a vacant manager: that is a department awaiting a replacement, not a new one.
 */
export function checkDepartments(
	team: Team,
	pending: ReadonlyArray<{
		name: string;
		role: Role;
		department?: string;
		parentDepartment?: string;
		temporary?: boolean;
		departmentTemporary?: boolean;
	}>,
	options?: { maxDepth?: number },
): { ok: true } | { ok: false; reason: string } {
	const maxDepth = Math.max(1, Math.floor(options?.maxDepth ?? DEFAULT_CONFIG.maxDepartmentDepth));
	const freshEntriesByDept = new Map<string, Array<(typeof pending)[number]>>();
	const freshParents = new Map<string, string | undefined>();
	const freshExplicitTemp = new Map<string, boolean>();
	const batchManagersByDept = new Map<string, number>();

	for (const entry of pending) {
		const raw = (entry.department ?? "").trim();
		const rawParent = (entry.parentDepartment ?? "").trim();
		if (!raw) {
			if (rawParent) {
				return { ok: false, reason: "Refused: parentDepartment cannot be set without department" };
			}
			if (entry.role === "manager") {
				return {
					ok: false,
					reason: `member "${entry.name}" has role "manager" without a department; create a department in one call via hire({ departments: [{ name, manager: { name: "${entry.name}", cloneFrom: "boss" }, members: [...] }] }).`,
				};
			}
			continue;
		}
		// Entry points (runtime-roster / authz) only go through here, so they must share the same name validation as department creation:
		// prototype keys corrupt handover data as dictionary keys, and newlines truncate the rolePrompt identity line and split a panel row in two.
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
			if (existing.temporary) {
				if (entry.departmentTemporary === false) {
					return { ok: false, reason: `department "${dept}" is already a temporary department` };
				}
				if (entry.temporary !== true) {
					return {
						ok: false,
						reason: `temporary department "${dept}" cannot hire non-temporary member "${entry.name}" (set temporary: true)`,
					};
				}
			} else {
				if (entry.departmentTemporary === true) {
					return {
						ok: false,
						reason: `department "${dept}" is already a standing department; to add temporary staff, set temporary: true on individual members instead of marking the department temporary`,
					};
				}
				if (entry.role === "manager" && entry.temporary === true) {
					return {
						ok: false,
						reason: `standing department "${dept}" cannot hire temporary member "${entry.name}" as manager`,
					};
				}
			}
			continue;
		}

		if (team.pools?.some((pool) => pool.name === dept)) {
			return {
				ok: false,
				reason: `department name "${dept}" collides with existing pool "${dept}"; choose another name or dissolve the pool first`,
			};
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
			// An omitted parentDepartment (common on ordinary members) is unspecified, not a conflict with the manager's explicit parent.
			const specifiedParent = freshParents.get(dept);
			if (specifiedParent && specifiedParent !== parentName) {
				return { ok: false, reason: `the parent of department "${dept}" differs within the same batch` };
			}
			freshParents.set(dept, parentName);
		} else if (!freshParents.has(dept)) {
			freshParents.set(dept, undefined);
		}

		if (entry.departmentTemporary !== undefined) {
			if (freshExplicitTemp.has(dept) && freshExplicitTemp.get(dept) !== entry.departmentTemporary) {
				return { ok: false, reason: `the temporary setting of department "${dept}" differs within the same batch` };
			}
			freshExplicitTemp.set(dept, entry.departmentTemporary);
		}

		const list = freshEntriesByDept.get(dept);
		if (list) list.push(entry);
		else freshEntriesByDept.set(dept, [entry]);
	}

	const freshIsTemp = new Map<string, boolean>();
	for (const [dept, entries] of freshEntriesByDept) {
		const explicit = freshExplicitTemp.get(dept);
		const managerEntry = entries.find((e) => e.role === "manager");
		if (explicit === false && managerEntry?.temporary === true) {
			return {
				ok: false,
				reason: `standing department "${dept}" cannot hire temporary member "${managerEntry.name}" as manager`,
			};
		}
		const isTemp = explicit === true || (explicit === undefined && managerEntry?.temporary === true);
		freshIsTemp.set(dept, isTemp);
	}

	// Validate the parent's existence, acyclicity, temporary inheritance, and maximum depth for a newly created sub-department.
	for (const [dept, parentName] of freshParents) {
		if (!parentName) continue;
		const seen = new Set<string>([dept]);
		let depth = 1;
		let cur: string | undefined = parentName;
		let tempAncestorName: string | undefined;
		while (cur) {
			if (seen.has(cur)) {
				return { ok: false, reason: `department hierarchy has a cycle: ${dept} → ${cur}` };
			}
			seen.add(cur);
			const existingParent = departmentBy(team, cur);
			if (existingParent) {
				if (!tempAncestorName) {
					const foundTemp = existingParent.temporary
						? existingParent
						: departmentAncestors(team, existingParent.name).find((anc) => anc.temporary === true);
					if (foundTemp) tempAncestorName = foundTemp.name;
				}
				depth += departmentDepth(team, existingParent.name);
				break;
			}
			if (freshParents.has(cur)) {
				if (!tempAncestorName && freshIsTemp.get(cur) === true) tempAncestorName = cur;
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
		if (tempAncestorName && freshIsTemp.get(dept) !== true) {
			return {
				ok: false,
				reason: `sub-department "${dept}" under temporary department "${tempAncestorName}" must also be temporary (set temporary: true)`,
			};
		}
	}

	for (const [dept, entries] of freshEntriesByDept) {
		const isTemp = freshIsTemp.get(dept) === true;
		const hasManager = entries.some((p) => p.role === "manager");
		if (isTemp) {
			const nonTemp = entries.find((e) => e.temporary !== true);
			if (nonTemp) {
				return {
					ok: false,
					reason: `temporary department "${dept}" cannot hire non-temporary member "${nonTemp.name}" (set temporary: true)`,
				};
			}
			if (!hasManager) {
				return {
					ok: false,
					reason: `new temporary department "${dept}" must include a manager (role: "manager") in the same batch: temporary departments dissolve automatically when their manager's task finishes`,
				};
			}
			continue;
		}
		if (!hasManager) {
			return {
				ok: false,
				reason: `new department "${dept}" must include a manager (role: "manager") in the same batch: a department without a manager cannot receive reports and nobody runs it; use hire({ departments: [{ name: "${dept}", manager: { name, cloneFrom: "boss" }, members: [...] }] }), or leave department blank so the member reports directly to boss`,
			};
		}
	}
	return { ok: true };
}

/**
 * Align `department.members` with the member table (run once before every save).
 *
 * Why not maintain it by hand: add/remove is scattered across hiring, firing, recall and transfer, and one missed sync
 * would leave `members` forever holding ghost names or missing real people. The member's own `department` field is authoritative
 * (the single source of truth); the array is only an index.
 *
 * A manager fired/moved away → `manager` emptied and the department kept, awaiting boss to fill or dissolve it (task 3's handover relies on this for routing).
 *
 * Two anomalies are fixed here instead of being left to look healthy (`warnings` is optional: save paths pass nothing, the load path reports them):
 * - a member whose department card no longer exists is detached to boss-direct; nothing else in the record is touched;
 * - a vacant department with exactly one manager-role member is **not** self-appointed: that would bypass `appointManager()`'s
 *   previous-manager demotion, session rebind and notification, so the post stays vacant and the warning names the person to re-appoint.
 */
export function alignDepartments(team: Team, warnings?: string[]): void {
	const distinct = new Map<string, Department>();
	for (const dept of team.departments) {
		const lead = team.members[dept.manager];
		const manager = lead?.role === "manager" && lead.name !== "boss" && departmentOf(lead) === dept.name ? lead.name : "";
		const parent = typeof dept.parent === "string" && dept.parent.trim() ? dept.parent.trim() : undefined;
		const previous = distinct.get(dept.name);
		if (previous) {
			previous.manager ||= manager;
			if (!previous.parent && parent) previous.parent = parent;
			if (dept.temporary === true) previous.temporary = true;
			if (dept.autoReleasePending === true) previous.autoReleasePending = true;
		} else {
			dept.manager = manager;
			if (parent) dept.parent = parent;
			else delete dept.parent;
			if (dept.temporary === true) dept.temporary = true;
			else delete dept.temporary;
			if (dept.autoReleasePending === true) dept.autoReleasePending = true;
			else delete dept.autoReleasePending;
			distinct.set(dept.name, dept);
		}
	}
	team.departments = [...distinct.values()];
	// A member on a dropped department (invalid/duplicate roster card) would be neither boss-direct nor in any department:
	// `directReportsOf(boss)` skips it, `upOf()` falls back to boss while `talk` to boss is denied, so it is effectively unreachable.
	const kept = new Set(team.departments.map((dept) => dept.name));
	for (const member of Object.values(team.members)) {
		const deptName = departmentOf(member);
		if (!deptName || kept.has(deptName)) continue;
		warnings?.push(`roster member "${member.name}" points at missing department "${deptName}"; detached to boss direct`);
		member.department = DIRECT;
	}
	// Clean invalid or cyclic parent pointers so the department tree stays strictly acyclic.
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
		if (leads.length === 1) {
			warnings?.push(
				`department "${dept.name}": "${leads[0]!.name}" has the manager role but no seated manager; the post stays vacant instead of being self-appointed (re-appoint through the lead chain)`,
			);
		}
	}
}

/**
 * Turn old data's fallback department into "reports directly to boss".
 *
 * In older versions every member hung on "general", so `upOf()` treated general's manager as the superior;
 * but general was never a real department (nobody created it). After the migration these people report directly to boss, which is no worse behavior-wise,
 * and makes "reports directly" true in the data.
 */
export function migrateDirect(team: Team): boolean {
	let changed = false;
	for (const member of Object.values(team.members)) {
		if (LEGACY_DIRECT.has((member.department ?? "").trim())) {
			member.department = DIRECT;
			changed = true;
		}
	}
	// Recall snapshots carry the member's pre-leave department: clear the legacy fallback there too so a recall
	// cannot resurrect the fake department either.
	for (const entry of team.recalls ?? []) {
		if (LEGACY_DIRECT.has((entry.member?.department ?? "").trim())) {
			entry.member.department = DIRECT;
			if (entry.member.role === "manager") entry.member.role = "worker";
			changed = true;
		}
	}
	const before = team.departments.length;
	team.departments = team.departments.filter((d) => !LEGACY_DIRECT.has(d.name));
	if (team.departments.length !== before) changed = true;
	if (changed) alignDepartments(team);
	return changed;
}
