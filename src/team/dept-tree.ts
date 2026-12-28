/**
 * Pure, zero-dependency, strip-types-safe department tree and vacancy-acting helpers.
 *
 * Accepts a minimal structural `TeamLike` shape satisfied by both Host `Team` objects and
 * Rack `team.json` disk snapshots so organization visibility and vacant-department backstop
 * rules have exactly one implementation across both processes.
 */

export interface DeptLike {
	name?: string;
	parent?: string;
	manager?: string;
	temporary?: boolean;
}

export interface MemberLike {
	name?: string;
	codename?: string;
	role?: string;
	department?: string;
	pool?: string;
}

export interface PoolLike {
	name?: string;
	role?: "worker" | "reviewer" | "explorer";
	department?: string;
	temporary?: boolean;
	members?: string[];
}

export interface TeamLike {
	members?: Record<string, MemberLike | undefined>;
	departments?: readonly DeptLike[];
	pools?: readonly PoolLike[];
}

export interface CanonicalDept {
	name: string;
	parent: string;
	manager: string;
	temporary: boolean;
}

/** Canonicalize department entries (trimming legacy padded `name`/`parent`/`manager` fields). */
export function normalizeDepts(team: TeamLike): CanonicalDept[] {
	const raw = Array.isArray(team.departments) ? team.departments : [];
	const out: CanonicalDept[] = [];
	for (const d of raw) {
		const name = typeof d?.name === "string" ? d.name.trim() : "";
		if (!name) continue;
		out.push({
			name,
			parent: typeof d.parent === "string" ? d.parent.trim() : "",
			manager: typeof d.manager === "string" ? d.manager.trim() : "",
			temporary: d.temporary === true,
		});
	}
	return out;
}

function activeManagerInMap(
	deptMap: ReadonlyMap<string, CanonicalDept>,
	members: Record<string, MemberLike | undefined>,
	deptName: string,
): string | undefined {
	const dept = deptMap.get(deptName);
	if (!dept?.manager) return undefined;
	const lead = members[dept.manager];
	return lead && lead.role === "manager" && (lead.department ?? "").trim() === deptName ? dept.manager : undefined;
}

/** Return the on-duty manager name heading `deptName` (`role === "manager"` and `department === deptName`), or `undefined` if vacant. */
export function activeManagerOfDepartmentLike(team: TeamLike, deptName: string): string | undefined {
	const clean = deptName.trim();
	if (!clean) return undefined;
	const deptMap = new Map(normalizeDepts(team).map((d) => [d.name, d] as const));
	return activeManagerInMap(deptMap, team.members ?? {}, clean);
}

/**
 * If a department currently has a vacant manager seat, return its temporary acting superior
 * (the nearest on-duty manager along the ancestor chain, or `"boss"` when all ancestors are vacant
 * or the department is first-level). Returns `undefined` when the department has an active manager
 * or does not exist.
 */
export function actingSuperiorOfDepartmentLike(team: TeamLike, deptName: string): string | undefined {
	const clean = deptName.trim();
	if (!clean) return undefined;
	const depts = normalizeDepts(team);
	const deptMap = new Map(depts.map((d) => [d.name, d] as const));
	const dept = deptMap.get(clean);
	if (!dept) return undefined;
	const members = team.members ?? {};
	if (activeManagerInMap(deptMap, members, clean)) return undefined;
	const seen = new Set<string>([clean]);
	let cursor = dept.parent;
	while (cursor && !seen.has(cursor) && deptMap.has(cursor)) {
		seen.add(cursor);
		const mgr = activeManagerInMap(deptMap, members, cursor);
		if (mgr) return mgr;
		cursor = deptMap.get(cursor)?.parent ?? "";
	}
	return "boss";
}

/**
 * Compute every vacant descendant department currently backstopped by an on-duty manager
 * (multi-level vacancy chains included). Non-managers always receive an empty set.
 */
export function actingVacantDeptsOfActor(team: TeamLike, actorName: string, actorRole: string | undefined): Set<string> {
	const actingVacantDepts = new Set<string>();
	if (actorRole !== "manager" || !actorName) return actingVacantDepts;
	const depts = normalizeDepts(team);
	const deptMap = new Map(depts.map((d) => [d.name, d] as const));
	const members = team.members ?? {};
	for (const d of depts) {
		if (activeManagerInMap(deptMap, members, d.name)) continue;
		const seen = new Set<string>([d.name]);
		let cursor = d.parent;
		let acting = "boss";
		while (cursor && !seen.has(cursor) && deptMap.has(cursor)) {
			seen.add(cursor);
			const mgr = activeManagerInMap(deptMap, members, cursor);
			if (mgr) {
				acting = mgr;
				break;
			}
			cursor = deptMap.get(cursor)?.parent ?? "";
		}
		if (acting === actorName) actingVacantDepts.add(d.name);
	}
	return actingVacantDepts;
}

/** List direct sub-departments of `parentName` (`""` / omitted = first-level departments), sorted by name. */
export function childDepartmentsLike(team: TeamLike, parentName?: string): CanonicalDept[] {
	const targetParent = (parentName ?? "").trim();
	return normalizeDepts(team)
		.filter((d) => d.parent === targetParent)
		.sort((a, b) => a.name.localeCompare(b.name));
}

/** Whether `candidate` is a strict descendant department of `ancestor` (cycle-safe). */
export function isDescendantDepartmentLike(team: TeamLike, candidate: string, ancestor: string): boolean {
	const cleanCand = candidate.trim();
	const cleanAnc = ancestor.trim();
	if (!cleanCand || !cleanAnc || cleanCand === cleanAnc) return false;
	const depts = normalizeDepts(team);
	const deptMap = new Map(depts.map((d) => [d.name, d] as const));
	const seen = new Set<string>([cleanCand]);
	let cur = deptMap.get(cleanCand)?.parent ?? "";
	while (cur && !seen.has(cur)) {
		if (cur === cleanAnc) return true;
		seen.add(cur);
		cur = deptMap.get(cur)?.parent ?? "";
	}
	return false;
}

/** Whether `candidate` equals `root` or descends from `root` (cycle-safe). */
export function isSameOrDescendantDepartmentLike(team: TeamLike, candidate: string, root: string): boolean {
	const cleanCand = candidate.trim();
	const cleanRoot = root.trim();
	if (!cleanCand || !cleanRoot) return false;
	return cleanCand === cleanRoot || isDescendantDepartmentLike(team, cleanCand, cleanRoot);
}

/** Names of sitting managers heading direct child departments of `deptName`. */
export function directSubManagerNamesLike(team: TeamLike, deptName: string): Set<string> {
	const out = new Set<string>();
	const members = team.members ?? {};
	for (const d of childDepartmentsLike(team, deptName)) {
		if (!d.manager) continue;
		const lead = members[d.manager];
		if (lead && lead.role === "manager" && (lead.department ?? "").trim() === d.name) {
			out.add(d.manager);
		}
	}
	return out;
}
