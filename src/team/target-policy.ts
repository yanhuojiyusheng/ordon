/**
 * Pure, zero-I/O, strip-types-safe dispatch target resolution and direct-command-chain policy.
 *
 * Single source of truth shared by:
 * - Host authorization gates (`src/team/authz.ts` -> `create_wf` / `update_wf` / `create_task`)
 * - Host & Rack workflow template availability checks (`src/workflow/wf-query-core.ts`)
 * - Department management transfer preflight (`src/workflow/roster/transfer.ts`)
 *
 * Accepts any `TeamLike` roster (full Host `Team` or Rack `team.json` disk snapshot) so Host
 * and Rack always evaluate identical target reachability and direct-chain gate semantics.
 */

import {
	actingSuperiorOfDepartmentLike,
	activeManagerOfDepartmentLike,
	isDescendantDepartmentLike,
	normalizeDepts,
	type CanonicalDept,
	type MemberLike,
	type PoolLike,
	type TeamLike,
} from "./dept-tree.ts";
import { stripPoolPrefix } from "./pool.ts";

const DEPT_TARGET_PREFIX_RE = /^dept:\s*/i;

export type DispatchTargetDenyCode =
	| "empty_target"
	| "ambiguous_pool_member"
	| "ambiguous_dept_member"
	| "pool_missing"
	| "pool_out_of_scope"
	| "dept_vacant"
	| "member_missing"
	| "self_target"
	| "boss_target"
	| "direct_chain_gated"
	| "out_of_scope";

export interface DirectGateBlocker {
	department: string;
	manager: string;
	codename?: string;
}

export type DispatchTargetPolicyResult =
	| {
			ok: true;
			kind: "pool" | "department" | "member";
			canonical: string;
			role: string;
			readOnlyRole: boolean;
			department: string;
	  }
	| {
			ok: false;
			code: DispatchTargetDenyCode;
			responsible?: DirectGateBlocker;
			message: string;
	  };

function buildDeptMap(team: TeamLike): Map<string, CanonicalDept> {
	return new Map(normalizeDepts(team).map((d) => [d.name, d] as const));
}

/** Locate a member in any `TeamLike` roster by exact ID/codename, falling back to unique case-insensitive ID/codename. */
export function locateMemberLike(
	team: TeamLike,
	raw: string,
): { name: string; member: MemberLike } | undefined {
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	const members = team.members ?? {};
	if (Object.hasOwn(members, trimmed) && members[trimmed]) {
		return { name: trimmed, member: members[trimmed]! };
	}
	const entries = Object.entries(members).filter(([id, m]) => Object.hasOwn(members, id) && Boolean(m)) as Array<[string, MemberLike]>;
	const exactCodename = entries.find(([, m]) => typeof m.codename === "string" && m.codename === trimmed);
	if (exactCodename) return { name: exactCodename[0], member: exactCodename[1] };

	const lowered = trimmed.toLowerCase();
	const ciById = entries.filter(([id]) => id.trim().toLowerCase() === lowered);
	if (ciById.length === 1) return { name: ciById[0]![0], member: ciById[0]![1] };
	if (ciById.length > 1) return undefined;

	const ciByCodename = entries.filter(([, m]) => typeof m.codename === "string" && m.codename.trim().toLowerCase() === lowered);
	if (ciByCodename.length === 1) return { name: ciByCodename[0]![0], member: ciByCodename[0]![1] };
	return undefined;
}

function findPoolLike(
	team: TeamLike,
	raw: string,
): { pool?: PoolLike; name: string; explicitPrefix: boolean } {
	const { name, explicitPrefix } = stripPoolPrefix(raw);
	if (!name) return { name: "", explicitPrefix };
	const pools = Array.isArray(team.pools) ? team.pools : [];
	const exact = pools.find((p) => typeof p?.name === "string" && p.name.trim() === name);
	if (exact) return { pool: exact, name: exact.name!.trim(), explicitPrefix };
	const lowered = name.toLowerCase();
	const ciMatches = pools.filter((p) => typeof p?.name === "string" && p.name.trim().toLowerCase() === lowered);
	if (ciMatches.length === 1) return { pool: ciMatches[0], name: ciMatches[0]!.name!.trim(), explicitPrefix };
	return { pool: undefined, name, explicitPrefix };
}

function findDeptLike(deptMap: ReadonlyMap<string, CanonicalDept>, rawName: string): CanonicalDept | undefined {
	const name = rawName.trim();
	if (!name) return undefined;
	const exact = deptMap.get(name);
	if (exact) return exact;
	const lowered = name.toLowerCase();
	const matches: CanonicalDept[] = [];
	for (const rec of deptMap.values()) {
		if (rec.name.trim().toLowerCase() === lowered) matches.push(rec);
	}
	return matches.length === 1 ? matches[0] : undefined;
}

function isSittingManagerLike(
	team: TeamLike,
	deptMap: ReadonlyMap<string, CanonicalDept>,
	memberName: string,
	member: MemberLike,
): boolean {
	const deptName = (member.department ?? "").trim();
	if (!deptName || member.role !== "manager") return false;
	const dept = deptMap.get(deptName);
	return Boolean(dept && dept.manager === memberName && activeManagerOfDepartmentLike(team, deptName) === memberName);
}

function parentGroupOfLike(
	team: TeamLike,
	deptMap: ReadonlyMap<string, CanonicalDept>,
	memberName: string,
	member: MemberLike,
): string | undefined {
	const deptName = (member.department ?? "").trim();
	if (isSittingManagerLike(team, deptMap, memberName, member)) {
		return deptMap.get(deptName)?.parent || undefined;
	}
	return deptName || undefined;
}

/**
 * Resolve the temporary acting superior of a member in `TeamLike` when their own direct manager seat
 * (or parent manager seat, for a sitting sub-department manager) is vacant.
 */
export function actingSuperiorOfMemberLike(team: TeamLike, memberName: string): string | undefined {
	const members = team.members ?? {};
	const member = Object.hasOwn(members, memberName) ? members[memberName] : undefined;
	if (!member || member.role === "boss") return undefined;
	const deptName = (member.department ?? "").trim();
	if (!deptName) return undefined;
	const deptMap = buildDeptMap(team);
	const dept = deptMap.get(deptName);
	if (!dept) return undefined;
	if (isSittingManagerLike(team, deptMap, memberName, member)) {
		return dept.parent ? actingSuperiorOfDepartmentLike(team, dept.parent) : undefined;
	}
	return actingSuperiorOfDepartmentLike(team, deptName);
}

/**
 * Nearest responsible sitting manager blocking Boss from directly commanding `memberName` without
 * `overrideManager: true`. Returns `undefined` when Boss has direct authority (root direct reports,
 * first-level sitting managers, or members whose entire superior chain is vacant).
 */
export function findBossDirectGateBlockerLike(
	team: TeamLike,
	memberName: string,
): DirectGateBlocker | undefined {
	const members = team.members ?? {};
	const target = Object.hasOwn(members, memberName) ? members[memberName] : undefined;
	if (!target || target.role === "boss") return undefined;
	const deptName = (target.department ?? "").trim();
	if (!deptName) return undefined;
	const deptMap = buildDeptMap(team);
	const dept = deptMap.get(deptName);
	if (!dept) return undefined;
	const isHead = isSittingManagerLike(team, deptMap, memberName, target);
	if (isHead && !dept.parent) return undefined;
	if (actingSuperiorOfMemberLike(team, memberName) === "boss") return undefined;

	// Walk near-first: own department (skipped when target itself heads it), then parent ancestors.
	const seen = new Set<string>();
	let cursor: string | undefined = isHead ? dept.parent || undefined : dept.name;
	while (cursor && !seen.has(cursor)) {
		seen.add(cursor);
		const curDept = deptMap.get(cursor);
		if (!curDept) break;
		const leadName = activeManagerOfDepartmentLike(team, curDept.name);
		if (leadName && leadName !== memberName) {
			const lead = members[leadName];
			return {
				department: curDept.name,
				manager: leadName,
				...(typeof lead?.codename === "string" && lead.codename.trim() ? { codename: lead.codename.trim() } : {}),
			};
		}
		cursor = curDept.parent || undefined;
	}
	return undefined;
}

/**
 * Nearest responsible sitting manager blocking Boss from directly dispatching to a department-scoped pool
 * without `overrideManager: true`. Returns `undefined` for root pools or vacant ancestor chains.
 */
export function findBossPoolGateBlockerLike(
	team: TeamLike,
	pool: Pick<PoolLike, "department">,
): DirectGateBlocker | undefined {
	const deptName = (pool.department ?? "").trim();
	if (!deptName) return undefined;
	const deptMap = buildDeptMap(team);
	const members = team.members ?? {};
	const seen = new Set<string>();
	let cursor: string | undefined = deptName;
	while (cursor && !seen.has(cursor)) {
		seen.add(cursor);
		const curDept = deptMap.get(cursor);
		if (!curDept) break;
		const leadName = activeManagerOfDepartmentLike(team, curDept.name);
		if (leadName) {
			const lead = members[leadName];
			return {
				department: curDept.name,
				manager: leadName,
				...(typeof lead?.codename === "string" && lead.codename.trim() ? { codename: lead.codename.trim() } : {}),
			};
		}
		cursor = curDept.parent || undefined;
	}
	return undefined;
}

/**
 * Pure member-dispatch authorization check for a non-boss caller (`create_wf` / `create_task`),
 * matching `authorize()` in `src/team/authz.ts`.
 */
export function canManagerDispatchMemberLike(
	team: TeamLike,
	callerName: string,
	targetName: string,
): { ok: true } | { ok: false; code: "self_target" | "boss_target" | "direct_chain_gated" | "out_of_scope" } {
	const members = team.members ?? {};
	const caller = Object.hasOwn(members, callerName) ? members[callerName] : undefined;
	const target = Object.hasOwn(members, targetName) ? members[targetName] : undefined;
	if (!caller || !target) return { ok: false, code: "out_of_scope" };
	if (targetName === callerName) return { ok: false, code: "self_target" };
	if (target.role === "boss") return { ok: false, code: "boss_target" };

	const deptMap = buildDeptMap(team);
	if (!isSittingManagerLike(team, deptMap, callerName, caller)) {
		return { ok: false, code: "out_of_scope" };
	}
	const callerDept = (caller.department ?? "").trim();
	const targetDept = (target.department ?? "").trim();
	const targetIsMgr = isSittingManagerLike(team, deptMap, targetName, target);

	// 1) Direct report in caller's department, or sitting manager of a direct child sub-department.
	if (!targetIsMgr && targetDept === callerDept) return { ok: true };
	if (targetIsMgr && targetDept && deptMap.get(targetDept)?.parent === callerDept) return { ok: true };

	// 2) Fractal peer (same parent group: sibling managers or co-direct reports).
	if (parentGroupOfLike(team, deptMap, callerName, caller) === parentGroupOfLike(team, deptMap, targetName, target)) {
		return { ok: true };
	}

	// 3) Acting superior for a vacant descendant department.
	if (actingSuperiorOfMemberLike(team, targetName) === callerName) return { ok: true };

	if (targetDept && isDescendantDepartmentLike(team, targetDept, callerDept)) {
		return { ok: false, code: "direct_chain_gated" };
	}
	return { ok: false, code: "out_of_scope" };
}

/**
 * Single authoritative target-resolution and dispatch-gate check shared across Host and Rack.
 * Mirrors `resolveTargetInScope` (`create_wf`) + `checkBossDirectCommandGate` + `authorize(create_task)`.
 */
export function evaluateDispatchTargetPolicy(
	team: TeamLike,
	input: {
		actor: string;
		ownerDepartment: string;
		rawTarget: string;
		overrideManager?: boolean;
	},
): DispatchTargetPolicyResult {
	const trimmed = input.rawTarget.trim();
	if (!trimmed) {
		return { ok: false, code: "empty_target", message: "Workflow node target must be non-empty." };
	}
	const isBoss = input.actor === "boss";
	const ownerDept = input.ownerDepartment.trim();
	const override = input.overrideManager === true;

	const poolHit = findPoolLike(team, trimmed);
	const memberHit = locateMemberLike(team, trimmed);
	const poolInScope =
		poolHit.pool && (poolHit.pool.department ?? "").trim() === ownerDept ? poolHit.pool : undefined;

	// 1) Pool in caller's own tier (matches `resolvePoolInScope` precedence in `resolveTargetInScope`).
	if (poolInScope && memberHit && !poolHit.explicitPrefix) {
		return {
			ok: false,
			code: "ambiguous_pool_member",
			message: `Target "${trimmed}" matches both member "${memberHit.name}" and pool "${poolHit.name}".`,
		};
	}
	if (poolInScope) {
		const memberCount = Array.isArray(poolInScope.members) ? poolInScope.members.length : 0;
		if (memberCount === 0) {
			return { ok: false, code: "pool_missing", message: `Pool "${poolHit.name}" has no active members.` };
		}
		if (isBoss && !override) {
			const blocker = findBossPoolGateBlockerLike(team, poolInScope);
			if (blocker) {
				return {
					ok: false,
					code: "direct_chain_gated",
					responsible: blocker,
					message: `Pool "${poolHit.name}" is managed by ${blocker.manager} (${blocker.department}).`,
				};
			}
		}
		const role = poolInScope.role ?? "worker";
		return {
			ok: true,
			kind: "pool",
			canonical: poolHit.explicitPrefix ? `pool:${poolHit.name}` : poolHit.name,
			role,
			readOnlyRole: role === "reviewer" || role === "explorer",
			department: ownerDept,
		};
	}

	// Explicit `pool:` prefix or pool belonging to a different tier.
	if (poolHit.explicitPrefix || (poolHit.pool && !memberHit)) {
		if (!poolHit.pool || !Array.isArray(poolHit.pool.members) || poolHit.pool.members.length === 0) {
			return { ok: false, code: "pool_missing", message: `Pool "${poolHit.name || trimmed}" does not exist or is empty.` };
		}
		if (isBoss && !override) {
			const blocker = findBossPoolGateBlockerLike(team, poolHit.pool);
			if (blocker) {
				return {
					ok: false,
					code: "direct_chain_gated",
					responsible: blocker,
					message: `Pool "${poolHit.name}" belongs to "${poolHit.pool.department ?? ""}" managed by ${blocker.manager}.`,
				};
			}
		}
		return {
			ok: false,
			code: "pool_out_of_scope",
			message: `Pool "${poolHit.name}" is outside tier "${ownerDept || "root"}".`,
		};
	}

	// 2) Department target (`dept:<name>` or bare department name).
	const deptMap = buildDeptMap(team);
	const bareDept = findDeptLike(deptMap, trimmed);
	const explicitDept = !bareDept && DEPT_TARGET_PREFIX_RE.test(trimmed);
	const deptName = explicitDept ? trimmed.replace(DEPT_TARGET_PREFIX_RE, "").trim() : trimmed;
	const deptRec = bareDept ?? (deptName ? findDeptLike(deptMap, deptName) : undefined);
	if (explicitDept || deptRec) {
		if (!deptRec) {
			return { ok: false, code: "dept_vacant", message: `Department "${deptName}" does not exist.` };
		}
		const mgrName = activeManagerOfDepartmentLike(team, deptRec.name);
		if (!explicitDept && memberHit && (!mgrName || mgrName !== memberHit.name)) {
			return {
				ok: false,
				code: "ambiguous_dept_member",
				message: `Target "${trimmed}" matches both member "${memberHit.name}" and department "${deptRec.name}".`,
			};
		}
		if (!mgrName) {
			return { ok: false, code: "dept_vacant", message: `Department "${deptRec.name}" has no sitting manager.` };
		}
		if (isBoss) {
			if (!override) {
				const blocker = findBossDirectGateBlockerLike(team, mgrName);
				if (blocker) {
					return {
						ok: false,
						code: "direct_chain_gated",
						responsible: blocker,
						message: `Department "${deptRec.name}" sits under "${blocker.department}" managed by ${blocker.manager}.`,
					};
				}
			}
		} else {
			const check = canManagerDispatchMemberLike(team, input.actor, mgrName);
			if (!check.ok) {
				return {
					ok: false,
					code: check.code,
					message:
						check.code === "self_target"
							? `Manager "${input.actor}" cannot dispatch a workflow to itself (via department "${deptRec.name}").`
							: `Cannot target department "${deptRec.name}" (${mgrName}) from ${input.actor}.`,
				};
			}
		}
		return {
			ok: true,
			kind: "department",
			canonical: mgrName,
			role: "manager",
			readOnlyRole: false,
			department: deptRec.name,
		};
	}

	// 3) Direct member target.
	if (!memberHit) {
		return { ok: false, code: "member_missing", message: `Workflow target "${trimmed}" not found.` };
	}
	if (isBoss) {
		if (!override) {
			const blocker = findBossDirectGateBlockerLike(team, memberHit.name);
			if (blocker) {
				return {
					ok: false,
					code: "direct_chain_gated",
					responsible: blocker,
					message: `Member "${memberHit.name}" belongs to "${(memberHit.member.department ?? "").trim()}" managed by ${blocker.manager}.`,
				};
			}
		}
	} else {
		const check = canManagerDispatchMemberLike(team, input.actor, memberHit.name);
		if (!check.ok) {
			return {
				ok: false,
				code: check.code,
				message:
					check.code === "self_target"
						? `Manager "${input.actor}" cannot dispatch a workflow to itself.`
						: `Cannot target "${memberHit.name}" from ${input.actor}.`,
			};
		}
	}
	const role = memberHit.member.role ?? "worker";
	return {
		ok: true,
		kind: "member",
		canonical: memberHit.name,
		role,
		readOnlyRole: role === "reviewer" || role === "explorer",
		department: (memberHit.member.department ?? "").trim(),
	};
}
