/**
 * Pure homogeneous `MemberPool` helpers: lookup, validation, bidirectional alignment, and scope filtering.
 *
 * Zero non-`node:*` runtime dependencies so both host modules and strip-types rack modules can import it safely.
 */

import { isPoolRole, RESERVED_TARGET_KEYWORDS, USER_ORIGIN_LABELS, type Member, type MemberPool, type PoolRole, type Team } from "./types.ts";

/** Pool names: stable ASCII identifiers, up to 32 chars, no `:` or `#` (reserved by target/edge shorthands). */
export const POOL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

const RESERVED_POOL_NAMES = new Set(["boss", "direct", "self", "me", "owner", "auto", "all", "none", "default"]);

/** Strip optional `"pool:"` prefix from a target string and trim whitespace. */
export function stripPoolPrefix(raw: string): { name: string; explicitPrefix: boolean } {
	const trimmed = raw.trim();
	if (/^pool:/i.test(trimmed)) {
		return { name: trimmed.slice(5).trim(), explicitPrefix: true };
	}
	return { name: trimmed, explicitPrefix: false };
}

/** Find a pool by exact name first, falling back to a unique case-insensitive match (accepting optional `"pool:"` prefix). */
export function poolBy(team: Team, rawName: string): MemberPool | undefined {
	const { name } = stripPoolPrefix(rawName);
	if (!name) return undefined;
	const exact = team.pools?.find((p) => p.name === name);
	if (exact) return exact;
	const lowered = name.toLowerCase();
	const ciMatches = (team.pools ?? []).filter((p) => p.name.trim().toLowerCase() === lowered);
	return ciMatches.length === 1 ? ciMatches[0] : undefined;
}

/** List all pools belonging to a tier (`""` = boss direct tier; non-empty = department name). */
export function poolsInScope(team: Team, department: string): MemberPool[] {
	const scope = department.trim();
	return (team.pools ?? []).filter((p) => p.department.trim() === scope);
}

/** Resolve a target string to a pool within `scopeDepartment` (returns `undefined` if not a pool in that scope). */
export function resolvePoolInScope(team: Team, rawTarget: string, scopeDepartment: string): MemberPool | undefined {
	const pool = poolBy(team, rawTarget);
	if (!pool) return undefined;
	return pool.department.trim() === scopeDepartment.trim() ? pool : undefined;
}

/**
 * Find a pool whose name collides with `label` (trimmed, case-insensitive): member ids/codenames and pool names share
 * one lookup namespace, so a dispatch target must never match both a member and a pool.
 */
export function poolNameCollision(team: Team, label: string): MemberPool | undefined {
	const lowered = label.trim().toLowerCase();
	if (!lowered) return undefined;
	return team.pools?.find((p) => p.name.trim().toLowerCase() === lowered);
}

/** Validate a new pool name against syntax rules, reserved keywords, existing members, departments, and pools. */
export function validateNewPoolName(team: Team, rawName: string): { ok: true; name: string } | { ok: false; reason: string } {
	const name = rawName.trim();
	if (!name) return { ok: false, reason: "Pool name cannot be empty." };
	if (!POOL_NAME_RE.test(name)) {
		return {
			ok: false,
			reason: `Invalid pool name "${name}" (use 1–32 ASCII letters, digits, or . _ -, starting with a letter or digit).`,
		};
	}
	const lowered = name.toLowerCase();
	if (RESERVED_POOL_NAMES.has(lowered) || RESERVED_TARGET_KEYWORDS.has(lowered) || USER_ORIGIN_LABELS.has(lowered)) {
		return { ok: false, reason: `Pool name "${name}" is reserved; choose another name.` };
	}
	if (team.pools?.some((p) => p.name === name)) {
		return { ok: false, reason: `Pool "${name}" already exists.` };
	}
	if (team.departments.some((d) => d.name === name)) {
		return { ok: false, reason: `Pool name "${name}" collides with existing department "${name}".` };
	}
	const memberIdHolder = Object.keys(team.members).find((id) => id.trim().toLowerCase() === lowered);
	if (memberIdHolder) {
		return { ok: false, reason: `Pool name "${name}" collides with existing member "${memberIdHolder}".` };
	}
	for (const m of Object.values(team.members)) {
		if (m.codename.trim().toLowerCase() === lowered) {
			return { ok: false, reason: `Pool name "${name}" collides with member codename "${m.codename}".` };
		}
	}
	return { ok: true, name };
}

/** Check whether an existing member can belong to a pool with the given `(role, department, temporary)` constraints. */
export function validateMemberForPool(
	member: Member,
	spec: { poolName: string; role: PoolRole; department: string; temporary?: boolean },
): { ok: true } | { ok: false; reason: string } {
	if (!isPoolRole(member.role)) {
		return {
			ok: false,
			reason: `Refused: ${member.codename}(${member.name}) has role "${member.role}"; pools only accept homogeneous leaf roles ("worker", "reviewer", or "explorer"), never managers.`,
		};
	}
	if (member.role !== spec.role) {
		return {
			ok: false,
			reason: `Refused: ${member.codename}(${member.name}) is a "${member.role}", which does not match pool "${spec.poolName}" role "${spec.role}".`,
		};
	}
	const mDept = (member.department ?? "").trim();
	const pDept = spec.department.trim();
	if (mDept !== pDept) {
		const where = mDept ? `department "${mDept}"` : "boss direct tier";
		const targetWhere = pDept ? `department "${pDept}"` : "boss direct tier";
		return {
			ok: false,
			reason: `Refused: ${member.codename}(${member.name}) belongs to ${where}, not ${targetWhere}; pools cannot cross department boundaries.`,
		};
	}
	if (spec.temporary && member.temporary !== true) {
		return {
			ok: false,
			reason: `Refused: temporary pool "${spec.poolName}" only accepts temporary members (${member.codename} is a permanent member).`,
		};
	}
	if (member.pool && member.pool !== spec.poolName) {
		return {
			ok: false,
			reason: `Refused: ${member.codename}(${member.name}) already belongs to pool "${member.pool}"; remove them from "${member.pool}" first.`,
		};
	}
	return { ok: true };
}

/**
 * Recompute bidirectional consistency between `team.pools[].members` and `team.members[].pool`:
 * - Drops missing, retired, wrong-role, wrong-department, or non-temporary (for temporary pools) members from pools;
 * - Syncs `member.pool` from surviving pool membership (a member belongs to at most one pool);
 * - Clears dangling `member.pool` pointers.
 */
export function alignPools(team: Team, warnings?: string[]): void {
	const pools = team.pools;
	if (!pools || pools.length === 0) {
		for (const m of Object.values(team.members)) {
			if (m.pool) delete m.pool;
		}
		// Keep the key present as `undefined` (omitted from JSON) so an `Object.assign(host.team, next)` sync clears
		// stale in-memory pool records instead of retaining the old array.
		if (pools && pools.length === 0) team.pools = undefined;
		return;
	}

	const claimedByPool = new Map<string, string>();
	const validPools: MemberPool[] = [];
	const seenPoolNames = new Set<string>();

	for (const pool of pools) {
		const name = pool.name.trim();
		if (!name || !POOL_NAME_RE.test(name) || !isPoolRole(pool.role)) {
			warnings?.push(`invalid pool record ${JSON.stringify(pool.name)}, dropped`);
			continue;
		}
		if (seenPoolNames.has(name)) {
			warnings?.push(`duplicate pool "${name}", keeping first entry`);
			continue;
		}
		seenPoolNames.add(name);
		const dept = pool.department.trim();
		const cleanMembers: string[] = [];
		const seenMembers = new Set<string>();

		// 1) Collect explicitly listed members first, then any member whose `member.pool === name`.
		const candidateNames = [
			...pool.members,
			...Object.values(team.members)
				.filter((m) => m.pool === name)
				.map((m) => m.name),
		];
		for (const rawM of candidateNames) {
			const mName = rawM.trim();
			if (!mName || seenMembers.has(mName)) continue;
			const member = team.members[mName];
			if (!member) continue;
			if (member.role !== pool.role) continue;
			if ((member.department ?? "").trim() !== dept) continue;
			if (pool.temporary === true && member.temporary !== true) continue;
			const prevOwner = claimedByPool.get(mName);
			if (prevOwner && prevOwner !== name) continue;
			seenMembers.add(mName);
			claimedByPool.set(mName, name);
			cleanMembers.push(mName);
		}

		validPools.push({
			name,
			role: pool.role,
			department: dept,
			members: cleanMembers,
			...(pool.temporary === true ? { temporary: true } : {}),
			...(pool.autoReleasePending === true ? { autoReleasePending: true } : {}),
			createdAt: pool.createdAt || new Date().toISOString(),
		});
	}

	for (const m of Object.values(team.members)) {
		const owner = claimedByPool.get(m.name);
		if (owner) m.pool = owner;
		else if (m.pool !== undefined) delete m.pool;
	}

	// Same reason as above: `undefined` keeps the own key for `Object.assign` sync while staying absent from JSON.
	if (validPools.length > 0) team.pools = validPools;
	else team.pools = undefined;
}
