import { chmodSync, closeSync, constants, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { stewardPaths, memberSessionFile, recordedMemberDirName, statusFile, boardFile, departmentBoardFile, legacySessionRecord, assertSafeName, rosterStampRevision, MemberPathEscapeError, type StewardPaths } from "../project/paths.ts";
import { type NotPromise, withPathLock, withStateLock } from "../project/lock.ts";
import { replaceFileAtomic, writeFileAtomicIfAbsent } from "../project/atomic-file.ts";
import { STANDING_EXPLORER_CAP_HINT, alignDepartments, departmentBy, departmentOf, markTemporaryDepartmentManagerDeparture, migrateDirect } from "./department.ts";
import { alignPools, POOL_NAME_RE, poolNameCollision } from "./pool.ts";
import { redactCommandSecrets } from "../workflow/report.ts";
import { readRegularFileDetailedSync, readRegularFileSync } from "../workflow/safe-read-file.ts";
import { isPoolRole, type MemberPool } from "./types.ts";
import { isRole, isStaffRole, ROLES, isThinkingLevel, maxUsage, THINKING_LEVELS, USER_ORIGIN_LABELS, type Department, type Member, type MemberStatus, type MemberUsage, type RecallEntry, type Role, type Team, type ThinkingLevel } from "./types.ts";

/** Thrown when the team.json structure is invalid. */
export class TeamError extends Error {
	readonly path: string;

	constructor(message: string, path: string) {
		super(`${message} (${path})`);
		this.name = "TeamError";
		this.path = path;
	}
}

/** The three states of a shared blackboard path: missing / usable regular file (including an old symlink pointing at a regular file) / anomalous placeholder. */
type BoardPathState = { kind: "missing" } | { kind: "file" } | { kind: "abnormal"; reason: string };

/**
 * Health check of the shared blackboard path: a single `lstat` gives the three-state verdict "missing / valid / anomalous".
 *
 * The criterion is exactly what the `wx` creation during initialization relies on; `existsSync` then type-check must not be used, because a bad placeholder
 * (directory / dangling link / pipe) appearing between the two checks would make `existsSync=true` silently pass the anomaly off as "a board already exists". Everything except a regular file is reported, never fixed:
 * deleting or overwriting a directory or link the user placed at this path is not initialization's business.
 */
function inspectBoardPath(file: string): BoardPathState {
	try {
		const entry = lstatSync(file, { throwIfNoEntry: false });
		if (!entry) return { kind: "missing" };
		if (entry.isSymbolicLink()) {
			// An old board may be a symlink: landing on a regular file counts as a normal board; a dangling link or one pointing at a non-regular file gets a named warning and is neither deleted nor modified.
			const target = statSync(file, { throwIfNoEntry: false });
			if (!target) {
				return { kind: "abnormal", reason: "the shared board is a dangling symlink to a missing target; it is never deleted or rewritten automatically, fix the link or the target file manually" };
			}
			return target.isFile() ? { kind: "file" } : { kind: "abnormal", reason: "the shared board symlink does not point at a regular file" };
		}
		if (entry.isFile()) return { kind: "file" };
		return {
			kind: "abnormal",
			reason: entry.isDirectory()
				? "the shared board path is occupied by a directory, not a regular file (that directory is never deleted)"
				: "the shared board path is occupied by a special file (pipe/device/socket etc.), not a regular file",
		};
	} catch (error) {
		return { kind: "abnormal", reason: `cannot inspect the shared board path (${(error as Error).message})` };
	}
}

/**
 * Create directories, idempotently. Returns degraded warnings (an empty array = all good).
 *
 * Only a failure to create `paths.root` throws: that is where the whole steward's state lives, and refusing to start is right.
 * Initialization failures of the other directories (agents / status / reports / notes / sessions / archive) and of the shared blackboard
 * **only degrade**: they used to `mkdirSync` all seven bare, so `paths.status` being occupied by a regular file made
 * the `StewardRuntime` constructor throw EEXIST and the whole steward fail to start (B6). Now such a single failure
 * returns one human sentence, which the caller injects into the assignment body so the user sees "which feature is broken".
 */
export function ensureDirs(paths: StewardPaths): string[] {
	const warnings: string[] = [];
	// The status directory is fatal: throw when it cannot be created.
	mkdirSync(paths.root, { recursive: true });
	const subdirs: Array<[string, string]> = [
		[paths.agents, "role prompts"],
		[paths.members, "member directories"],
		[paths.departments, "department directories"],
		[paths.archive, "suspension archive"],
		[paths.logs, "runtime logs"],
		[paths.tmp, "temp files"],
	];
	for (const [dir, what] of subdirs) {
		try {
			mkdirSync(dir, { recursive: true });
		} catch (error) {
			warnings.push(`${what} directory unusable: ${dir} (affected features degraded: ${(error as Error).message})`);
		}
	}
	// Shared blackboard: an empty file is enough, boss fills it in on the first write.
	// The existence check is only a fast path for "a board already exists, skip writing", not a correctness guarantee: another foreground may write the board
	// after we read "it does not exist yet" but before we write, and a bare `w` would empty it. An empty file has no partial-write visibility problem,
	// so exclusive creation with `wx` is enough — a later arrival hits EEXIST and yields, which is a normal duplicate start and raises no warning.
	// Type checking looks only at the single `lstat` three-state result (no stacked `existsSync`, otherwise a bad placeholder appearing between the two checks would be missed);
	// an anomalous placeholder is only reported, with content / path / cause all spelled out in the warning.
	const board = boardFile(paths);
	const state = inspectBoardPath(board);
	if (state.kind === "abnormal") {
		warnings.push(`shared board unusable: ${board} (affected features degraded: ${state.reason})`);
	} else if (state.kind === "missing") {
		try {
			writeFileSync(board, "", { flag: "wx" });
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "EEXIST") {
				// Someone took the path right after the check: re-judge by the same criterion — a regular file yields (normal duplicate start, zero warnings);
				// anomalous placeholders such as directories, dangling links and pipes must be reported.
				const raced = inspectBoardPath(board);
				if (raced.kind === "abnormal") {
					warnings.push(`shared board unusable: ${board} (affected features degraded: ${raced.reason})`);
				}
			} else {
				warnings.push(`shared board unusable: ${board} (affected features degraded: ${(error as Error).message})`);
			}
		}
	}
	return warnings;
}

/**
 * Write a temporary file, preserving the target file's existing permissions.
 *
 * rename installs a new inode, defaulting to 0o644 by umask: a board/ledger/persona the user manually tightened to 0o600 would be silently loosened
 * after being overwritten (R-15). When the target exists, create the temporary file with its original mode, then chmod away the umask reduction;
 * when the target does not exist, leave it as-is (follow umask) instead of forcing a specific mode.
 */
export function writeTempFileKeepingMode(tmp: string, target: string, data: string): void {
	// One stat to get the mode (returns undefined when missing, never throws): it must not be split into existsSync + statSync,
	// since deleting the target between the steps makes statSync throw ENOENT and turns a normal write into a failure.
	const stats = statSync(target, { throwIfNoEntry: false });
	if (!stats) {
		writeFileSync(tmp, data, "utf8");
		return;
	}
	const mode = stats.mode & 0o777;
	writeFileSync(tmp, data, { encoding: "utf8", mode });
	// The mode option is reduced by umask: chmod only when the temporary file's actual permissions are still not aligned, so the normal path causes no
	// pointless ctime/ACL mask changes. Permissions are only a side effect; a failed chmod must not fail the whole write.
	try {
		if ((statSync(tmp).mode & 0o777) !== mode) chmodSync(tmp, mode);
	} catch {
		// Degrade to "cannot reuse the original permissions" and let the caller continue with rename.
	}
}

/** Write a file: write a temporary file then rename, so a half-written file is never read; on failure no `*.tmp` is left in the directory. */
export function writeTextAtomic(path: string, data: string): void {
	const tmp = `${path}.${process.pid}.tmp`;
	replaceFileAtomic(tmp, path, (tmpPath) => writeTempFileKeepingMode(tmpPath, path, data));
}

/**
 * Exclusive creation: an existing target is never overwritten (the atomic `link` EEXIST check, so concurrent initializations across processes yield a single winner).
 * Returns true when this call created it; false when someone else already did.
 */
export function writeTextAtomicIfAbsent(path: string, data: string): boolean {
	return writeFileAtomicIfAbsent(path, (_ownedTmp, fd) => writeFileSync(fd, data, "utf8"));
}

/** Write a file: write a temporary file then rename, so a half-written JSON is never read. */
export function writeJsonAtomic(path: string, value: unknown): void {
	writeTextAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Containers read from disk that are looked up by name always get a null prototype: `members["constructor"]` returns the `Object` function and
 * `["__proto__"]` returns the prototype object, so a single place treating the result as a Member/boss silently passes it through
 * (that is exactly how T-02z's `locateMember` demoted a real manager to worker).
 * Only the container is changed; do not patch `Object.hasOwn` into every call site — one missed spot is one hole.
 */
export function bareRecord<T>(source: Record<string, T> | undefined): Record<string, T> {
	return Object.assign(Object.create(null) as Record<string, T>, source ?? {});
}

/**
 * Write one name-keyed entry without losing the null prototype: `{ ...record, [key]: value }` resets the prototype to
 * `Object.prototype` (the inherited-key hole `bareRecord()` exists to close), so every table update goes through here.
 */
export function withEntry<T>(source: Record<string, T> | undefined, key: string, value: T): Record<string, T> {
	const out = bareRecord(source);
	out[key] = value;
	return out;
}

/**
 * Deep copy of a whole roster with the name-keyed tables still null-prototype.
 *
 * `structuredClone()` is the only deep copy whose result is a plain object again, so every caller cloning a Team goes through
 * here; reading `members["constructor"]` on the plain copy returns the `Object` function and the batch validator then reports
 * "member already exists" for a name nobody hired.
 */
export function cloneTeam(team: Team): Team {
	const copy = structuredClone(team);
	copy.members = bareRecord(copy.members);
	if (copy.retired) copy.retired = bareRecord(copy.retired);
	if (copy.tombstones) copy.tombstones = bareRecord(copy.tombstones);
	if (copy.revived) copy.revived = bareRecord(copy.revived);
	if (copy.archived) copy.archived = bareRecord(copy.archived);
	if (copy.dissolvedDep) copy.dissolvedDep = bareRecord(copy.dissolvedDep);
	if (copy.dissolvedPools) copy.dissolvedPools = bareRecord(copy.dissolvedPools);
	if (copy.bossSessions) copy.bossSessions = bareRecord(copy.bossSessions);
	return copy;
}

function emptyTeam(root: string): Team {
	return {
		version: 1,
		createdAt: new Date().toISOString(),
		root,
		departments: [],
		members: Object.create(null) as Record<string, Member>,
		retired: bareRecord<number>(undefined),
		tombstones: bareRecord<number>(undefined),
		revision: 0,
	};
}

/**
 * Roster parsing validates every role through the shared `isRole`. When `role` is free text, `toolsForRole()`
 * (`src/rack/rack-protocol.ts`) silently degrades to worker — and worker has write / edit. A typo like `role: "review"`
 * then **gains write access**, while the role-rules section assembled by `rolePrompt()` is empty. This is a
 * security-facing hole and must be stopped at read time, which is why there is exactly one role whitelist (`ROLES`).
 * `ROLES` also lists `boss` for prompts and metrics, but `boss` is the foreground session, never a roster member:
 * a legacy roster member carrying `role: "boss"` is downgraded to worker (see `checkMember`) rather than kept.
 */

function parseUsage(value: unknown): MemberUsage | undefined {
	if (!isRecord(value)) return undefined;
	const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
	return {
		input: num(value.input),
		output: num(value.output),
		cacheRead: num(value.cacheRead),
		cacheWrite: num(value.cacheWrite),
		total: num(value.total),
	};
}

/** Optional container field: when present it must be an "array of records" or a "record"; bad entries are skipped one by one. */
const RECORD_MAPS = ["retired", "tombstones", "revived", "archived", "dissolvedDep", "dissolvedPools"] as const;

/** Validate one member record; return it when valid, otherwise the reason (plain words, goes into the warning). */
function checkMember(
	name: string,
	value: unknown,
): { ok: true; member: Member; warn?: string } | { ok: false; reason: string } {
	if (!isRecord(value)) return { ok: false, reason: "not an object" };
	if (typeof value.name !== "string" || !value.name) return { ok: false, reason: "missing name" };
	// name is the id, the on-disk file name and the key into `team.members[...]`. If the two disagree, looking a person up by key fails.
	if (value.name !== name) return { ok: false, reason: `name "${value.name}" does not match the key "${name}"` };
	try {
		assertSafeName(value.name, "member name");
	} catch (error) {
		return { ok: false, reason: (error as Error).message };
	}
	// codename is for humans to say aloud, so Chinese and spaces are legal; only a non-empty string is required, without assertSafeName.
	if (typeof value.codename !== "string" || !value.codename.trim()) return { ok: false, reason: "missing codename" };
	let role: Role;
	let warn: string | undefined;
	if (value.role === undefined) {
		// Old data may omit role entirely (back then it relied on `toolsForRole()`'s default).
		// Fill it in as worker, but **not silently**: that default is exactly where "a typo still gains write access" comes from.
		role = "worker";
		warn = "missing role; treated as worker (legacy data)";
	} else if (value.role === "boss") {
		// Old hire paths accepted `role: "boss"` and persisted it verbatim. `boss` is the foreground session itself, never a
		// roster member: keeping it let the member slip past `checkBossDirectCommandGate()` (which passes any target whose
		// role is "boss") and mis-assigned its reporting line / notifications. Skipping the member would lose the person, so
		// it still loads — as a worker, with a warning so the downgrade is never silent.
		role = "worker";
		warn = 'role "boss" is the foreground session, not a roster member; treated as worker (legacy data)';
	} else if (isRole(value.role)) {
		role = value.role;
	} else {
		return { ok: false, reason: `unknown role=${JSON.stringify(value.role)} (only ${ROLES.join("/")} accepted)` };
	}
	const department = typeof value.department === "string" ? value.department.trim() : warn ? "" : undefined;
	if (department === undefined) return { ok: false, reason: "missing department" };
	// Old rosters have no generation, which is normal (the concept did not exist yet); fill it in as generation 1.
	// The whole repo uses `generation ?? 1`, so filling it in here matches every reader.
	const generation = value.generation === undefined ? 1 : value.generation;
	if (typeof generation !== "number" || !Number.isInteger(generation) || generation < 1) {
		return { ok: false, reason: `generation must be a positive integer, got ${JSON.stringify(generation)}` };
	}
	// Legacy rosters may already hold a name/codename the ledger reads as "the user dispatched this directly" (the hire
	// side refuses them today, but disk is not re-validated on load). Skipping the member would lock the person out, so it
	// still loads; the warning makes the silent impersonation visible and points at the one-line fix.
	if (isUserOriginReserved(value.name)) {
		const note = `its id reads as a user-origin sender label, so every dispatch from it looks user-direct (skipping the rebind sweep and the settlement guard); rename the member to a stable id such as w1`;
		warn = warn ? `${warn}; ${note}` : note;
	}
	if (isUserOriginReserved(value.codename)) {
		const note = `its codename reads as a user-origin sender label, so every dispatch from it looks user-direct (skipping the rebind sweep and the settlement guard); rename the codename to a human-like name such as "Ada"`;
		warn = warn ? `${warn}; ${note}` : note;
	}
	const model = typeof value.model === "string" && value.model.trim() ? value.model.trim() : undefined;
	const thinkingLevel = isThinkingLevel(value.thinkingLevel) ? value.thinkingLevel : undefined;
	const usage = parseUsage(value.usage);
	let usageWatermark: Member["usageWatermark"];
	if (isRecord(value.usageWatermark)) {
		const wmUsage = parseUsage(value.usageWatermark.usage);
		const wmCost = typeof value.usageWatermark.cost === "number" && Number.isFinite(value.usageWatermark.cost)
			? value.usageWatermark.cost
			: 0;
		if (wmUsage) usageWatermark = { usage: wmUsage, cost: wmCost };
	}
	const member: Member = {
		name: value.name,
		codename: value.codename,
		role,
		department,
		hiredAt: typeof value.hiredAt === "string" ? value.hiredAt : "",
		sessionFile: typeof value.sessionFile === "string" ? value.sessionFile : "",
		generation,
		...(typeof value.hireRequestId === "string" ? { hireRequestId: value.hireRequestId } : {}),
		...(typeof value.rack === "string" ? { rack: value.rack } : {}),
		...(typeof value.sessionFileUnavailable === "string" && value.sessionFileUnavailable
			? { sessionFileUnavailable: value.sessionFileUnavailable }
			: {}),
		...(model ? { model } : {}),
		...(thinkingLevel ? { thinkingLevel } : {}),
		...(usage ? { usage } : {}),
		...(typeof value.cost === "number" && Number.isFinite(value.cost) ? { cost: value.cost } : {}),
		...(usageWatermark ? { usageWatermark } : {}),
		...(typeof value.totalActiveMs === "number" && Number.isFinite(value.totalActiveMs) && value.totalActiveMs >= 0
			? { totalActiveMs: value.totalActiveMs }
			: {}),
		...(value.temporary === true ? { temporary: true } : {}),
		...(value.autoReleasePending === true ? { autoReleasePending: true } : {}),
		...(typeof value.pool === "string" && value.pool.trim() ? { pool: value.pool.trim() } : {}),
	};
	return warn ? { ok: true, member, warn } : { ok: true, member };
}

/** Validate one temporary-departure record (internal members take the same validation: same entry path, so skipping it would blow up anyway). */
function checkRecall(value: unknown, warnings?: string[]): RecallEntry | undefined {
	if (!isRecord(value)) return undefined;
	if (typeof value.name !== "string" || !value.name) return undefined;
	const checked = checkMember(value.name, value.member);
	if (!checked.ok) return undefined;
	if (typeof value.firedAt !== "number" || typeof value.deadline !== "number") return undefined;
	if (checked.warn) warnings?.push(`roster suspension record "${value.name}": ${checked.warn}`);
	const reason = value.reason === "suspend" ? "suspend" : "fire";
	const department = typeof value.department === "string" ? value.department.trim() : "";
	return {
		name: value.name,
		member: checked.member,
		firedAt: value.firedAt,
		deadline: value.deadline,
		reason,
		...(department ? { department } : {}),
		...(value.departmentTemporary === true ? { departmentTemporary: true } : {}),
	};
}

/**
 * Parse the roster (T-02).
 *
 * The old implementation validated the shell only and did `raw as unknown as Team` without checking a single field inside:
 * `members: {w1: null}` traveled all the way to `team.members[dept.manager]` in `alignDepartments()` and blew up as a bare TypeError;
 * `departments: [null]` likewise; a member without a name made `membersOf()` return `[null]` while `saveTeam` still wrote it to disk.
 * None of these are `TeamError`, so callers (every reader of `loadTeam`) could not treat them as "the data is broken".
 *
 * Handling is split into two stages instead of one blanket rule:
 * - **the whole file is unparseable** (outer value is not an object, `members`/`departments` have the wrong shape) → throw `TeamError`, unchanged;
 * - **one entry is bad while the rest are fine** → skip that entry, push the cause into `warnings`, and the roster stays usable.
 *   A blanket throw would let one slipped entry lock the whole steward out (not even `/steward status` would run).
 */
function parseTeam(raw: unknown, path: string, warnings: string[]): Team {
	if (!isRecord(raw)) throw new TeamError("team.json must be an object", path);
	if (!Array.isArray(raw.departments)) throw new TeamError("team.json: departments must be an array", path);
	if (!isRecord(raw.members)) throw new TeamError("team.json: members must be an object", path);

	if (raw.revision !== undefined && (typeof raw.revision !== "number" || !Number.isFinite(raw.revision))) {
		throw new TeamError(`team.json: revision must be a finite number, got ${JSON.stringify(raw.revision)}`, path);
	}

	const members: Record<string, Member> = Object.create(null) as Record<string, Member>;
	for (const [name, value] of Object.entries(raw.members)) {
		const checked = checkMember(name, value);
		if (!checked.ok) {
			warnings.push(`unusable roster member "${name}", skipped: ${checked.reason}`);
			continue;
		}
		if (checked.warn) warnings.push(`roster member "${name}": ${checked.warn}`);
		members[name] = checked.member;
	}

	const departments: Department[] = [];
	const seenDepartments = new Set<string>();
	raw.departments.forEach((value, index) => {
		if (!isRecord(value) || typeof value.name !== "string" || !value.name.trim()) {
			warnings.push(`unusable roster department #${index + 1}, skipped: missing name`);
			return;
		}
		// Normalization: the member side's departmentOf() trims, and an untrimmed department name would make departmentBy()'s
		// equality match fail (manager cleared, member on an empty department, report landing straight on boss).
		const name = value.name.trim();
		if (seenDepartments.has(name)) {
			warnings.push(`duplicate roster department "${name}" (#${index + 1}); the first card with that name is kept`);
			return;
		}
		seenDepartments.add(name);
		// manager / members are recomputed by alignDepartments() from the member table; only the shape is guaranteed here.
		const parent = typeof value.parent === "string" && value.parent.trim() ? value.parent.trim() : undefined;
		departments.push({
			name,
			// Trim like the department name/member department: a padded manager id misses team.members[dept.manager] and silently vacates the post.
			manager: typeof value.manager === "string" ? value.manager.trim() : "",
			members: Array.isArray(value.members) ? value.members.filter((item): item is string => typeof item === "string") : [],
			...(parent ? { parent } : {}),
			...(value.temporary === true ? { temporary: true } : {}),
			...(value.autoReleasePending === true ? { autoReleasePending: true } : {}),
		});
	});

	const pools: MemberPool[] = [];
	if (Array.isArray(raw.pools)) {
		const seenPools = new Set<string>();
		raw.pools.forEach((value, index) => {
			if (!isRecord(value) || typeof value.name !== "string" || !value.name.trim()) {
				warnings.push(`unusable roster pool #${index + 1}, skipped: missing name`);
				return;
			}
			const name = value.name.trim();
			if (!POOL_NAME_RE.test(name) || !isPoolRole(value.role)) {
				warnings.push(`unusable roster pool "${name}" (#${index + 1}), skipped: invalid name or role`);
				return;
			}
			if (seenPools.has(name)) {
				warnings.push(`duplicate roster pool "${name}" (#${index + 1}); keeping first entry`);
				return;
			}
			seenPools.add(name);
			pools.push({
				name,
				role: value.role,
				department: typeof value.department === "string" ? value.department.trim() : "",
				members: Array.isArray(value.members) ? value.members.filter((item): item is string => typeof item === "string") : [],
				...(value.temporary === true ? { temporary: true } : {}),
				...(value.autoReleasePending === true ? { autoReleasePending: true } : {}),
				createdAt: typeof value.createdAt === "string" && value.createdAt ? value.createdAt : new Date().toISOString(),
			});
		});
	}

	const bossUsage = parseUsage(raw.bossUsage);
	const bossCost = typeof raw.bossCost === "number" && Number.isFinite(raw.bossCost) ? raw.bossCost : undefined;
	let bossSession: Team["bossSession"];
	if (isRecord(raw.bossSession) && typeof raw.bossSession.id === "string" && raw.bossSession.id) {
		const bsUsage = parseUsage(raw.bossSession.usage);
		const bsCost = typeof raw.bossSession.cost === "number" && Number.isFinite(raw.bossSession.cost)
			? raw.bossSession.cost
			: 0;
		if (bsUsage) bossSession = { id: raw.bossSession.id, usage: bsUsage, cost: bsCost };
	}

	let bossSessions: Team["bossSessions"];
	if (isRecord(raw.bossSessions)) {
		const parsed: NonNullable<Team["bossSessions"]> = bareRecord(undefined);
		for (const [id, value] of Object.entries(raw.bossSessions)) {
			if (!id || !isRecord(value)) continue;
			const usage = parseUsage(value.usage);
			if (!usage) continue;
			const cost = typeof value.cost === "number" && Number.isFinite(value.cost) ? value.cost : 0;
			parsed[id] = { id, usage, cost };
		}
		if (Object.keys(parsed).length > 0) bossSessions = parsed;
	}

	const bossActiveMs =
		typeof raw.bossActiveMs === "number" && Number.isFinite(raw.bossActiveMs) && raw.bossActiveMs >= 0
			? raw.bossActiveMs
			: undefined;
	const bossLastEventAt =
		typeof raw.bossLastEventAt === "number" && Number.isFinite(raw.bossLastEventAt) && raw.bossLastEventAt > 0
			? raw.bossLastEventAt
			: undefined;

	const team: Team = {
		version: 1,
		createdAt: typeof raw.createdAt === "string" ? raw.createdAt : new Date().toISOString(),
		root: typeof raw.root === "string" ? raw.root : "",
		departments,
		...(pools.length > 0 ? { pools } : {}),
		members,
		...(raw.revision !== undefined ? { revision: raw.revision } : {}),
		...(bossUsage ? { bossUsage } : {}),
		...(bossCost !== undefined ? { bossCost } : {}),
		...(bossSession ? { bossSession } : {}),
		...(bossSessions ? { bossSessions } : {}),
		...(bossActiveMs !== undefined ? { bossActiveMs } : {}),
		...(bossLastEventAt !== undefined ? { bossLastEventAt } : {}),
	};

	if (Array.isArray(raw.recalls)) {
		const recalls: RecallEntry[] = [];
		raw.recalls.forEach((value, index) => {
			const parsed = checkRecall(value, warnings);
			if (parsed) recalls.push(parsed);
			else warnings.push(`unusable roster suspension record #${index + 1}, skipped`);
		});
		if (recalls.length) team.recalls = recalls;
	}

	for (const field of RECORD_MAPS) {
		const value = raw[field];
		if (value === undefined) continue;
		if (!isRecord(value)) {
			warnings.push(`roster field ${field} has the wrong shape, ignored`);
			continue;
		}
		const clean = bareRecord<number>(undefined);
		for (const [rawKey, entry] of Object.entries(value)) {
			if (typeof entry !== "number" || !Number.isFinite(entry)) {
				warnings.push(`roster field ${field}.${rawKey} is not a number, skipped`);
				continue;
			}
			// Keys must follow the same rules as member names: these tables are all "indexed by member name", and one wrong character in a key
			// means the record does not exist — a misplaced tombstone key resurrects the fired person in a union merge.
			// `dissolvedDep` is the exception: its keys are department names and may contain Chinese and spaces, but they are still
			// trimmed to the canonical department name, and padded/canonical duplicates collapse to the latest timestamp deterministically.
			let key = rawKey;
			if (field === "dissolvedDep" || field === "dissolvedPools") {
				key = rawKey.trim();
				if (!key) {
					const label = field === "dissolvedDep" ? "blank department name" : "blank pool name";
					warnings.push(`invalid name in roster field ${field}.${JSON.stringify(rawKey)}, skipped: ${label}`);
					continue;
				}
			} else {
				try {
					assertSafeName(key, "member name");
				} catch (error) {
					warnings.push(`invalid name in roster field ${field}.${JSON.stringify(key)}, skipped: ${(error as Error).message}`);
					continue;
				}
			}
			const existing = clean[key];
			clean[key] = (field === "dissolvedDep" || field === "dissolvedPools") && existing !== undefined ? Math.max(existing, entry) : entry;
		}
		team[field] = clean;
	}

	return team;
}

/** The roster-read slice of `StewardPaths` (`loadTeam` / `normalizeSessionFiles` read nothing else). */
export type RosterReadPaths = Pick<StewardPaths, "projectRoot" | "teamName" | "root" | "team" | "members">;

/**
 * Read the roster; returns an empty team when the file does not exist.
 *
 * `team.root` is always written as the project root (B4): it used to use `dirname(paths.root)`, and since `paths.root`
 * is the state directory (`<project root>/.pi/steward` or the old `.steward`), going one level up only yields
 * `<project root>/.pi`. Now it comes from `paths.projectRoot` and is **written without validation**: old data
 * with `team.root = <project root>/.pi` on disk still loads (members are not lost), and the next `saveTeam`
 * rewrites it to the project root automatically. Why write it back instead of only fixing empty teams: nobody in the repo ever read this field,
 * yet it really is "which project this roster belongs to", and a wrong value left behind only ambushes future readers.
 */
export function loadTeam(
	paths: StewardPaths,
	warnings?: string[],
	options: { adoptLegacySessions?: boolean } = {},
): Team {
	return readTeam(paths, warnings, options);
}

/**
 * Read and normalize the roster in one pass for a disk-side reader (`get_wf` in Rack): the same `parseTeam` +
 * `migrateDirect` + `alignDepartments` + `alignPools` + `normalizeSessionFiles` pipeline as `loadTeam`, accepting the
 * narrow `RosterReadPaths` slice and skipping legacy-session file adoption so the read never writes.
 */
export function loadRosterForRead(paths: RosterReadPaths): Team {
	return readTeam(paths, [], { adoptLegacySessions: false });
}

function readTeam(
	paths: RosterReadPaths,
	warnings?: string[],
	options: { adoptLegacySessions?: boolean } = {},
): Team {
	const read = readRegularFileDetailedSync(paths.team);
	if (!read.ok && read.reason === "missing") {
		const empty = emptyTeam(paths.projectRoot);
		// A `/steward team clear` removes `team.json` but leaves a project-level version stamp: the empty roster continues
		// from that watermark, so a session still holding the pre-wipe snapshot is *older* and `saveTeam()` merging it loses
		// to the empty roster instead of writing the wiped members back (t-20261211064047).
		empty.revision = rosterStampRevision(paths.projectRoot, paths.teamName);
		return empty;
	}
	if (!read.ok) {
		const detail =
			read.reason === "error"
				? (read.error as Error).message
				: read.reason === "fifo"
					? "not a regular file (FIFO)"
					: `not a regular file (${read.detail})`;
		throw new TeamError(`cannot read team.json: ${detail}`, paths.team);
	}
	const text = read.text;
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw new TeamError(`invalid JSON in team.json: ${(error as Error).message}`, paths.team);
	}
	// Causes for skipped entries and roster anomalies are passed back to the caller (an optional parameter: omitting it means you do not care, so existing call sites need no change).
	const collected = warnings ?? [];
	const team = parseTeam(parsed, paths.team, collected);
	// Same watermark rule as the missing-file branch — but only for an *empty* roster: a non-empty roster read while a wipe
	// is in flight (stamp already advanced, `team.json` not yet removed) must keep its own older revision, otherwise the
	// stamp would promote that doomed snapshot to the watermark and its later `saveTeam()` would resurrect the wiped roster.
	if (Object.keys(team.members).length === 0 && (team.departments?.length ?? 0) === 0) {
		team.revision = Math.max(team.revision ?? 0, rosterStampRevision(paths.projectRoot, paths.teamName));
	}
	// Written without validation: old data's root may be `<project root>/.pi` / `<project root>/.steward`,
	// normalize it to the project root, but never refuse to load because it is wrong.
	team.root = paths.projectRoot;
	// Migrate the legacy fallback department ("general" and its localized aliases) on every read so every path that re-reads
	// the roster from disk (commitRosterChange, commitRecall, mergeTeam, reload) sees the same boss-direct layout and
	// never writes the unmigrated roster back; idempotent once migrated.
	migrateDirect(team);
	alignDepartments(team, collected);
	alignPools(team, collected);
	normalizeSessionFiles(team, paths, collected, options);
	return team;
}

/**
 * Tidy the session paths recorded in the roster (called once after reading from disk; `loadTeam` already calls it).
 *
 * Historical data may already hold an old flat path of ambiguous ownership (`a`'s generation 2 and member `a.2` both wrote
 * `sessions/a.2.jsonl`, task t-20261201120839-7f3c8c297501): after reading from disk it is recomputed against the current roster,
 * keeping the old path when ownership can be proven and yielding to the split-directory layout when it cannot. Old files stay in place, never moved, changed or deleted.
 */
export function normalizeSessionFiles(
	team: Team,
	paths: Pick<StewardPaths, "root" | "members">,
	warnings?: string[],
	options: { adoptLegacySessions?: boolean } = {},
): void {
	// Snapshot pre-normalization folder claims across active members and recall entries so a contested path
	// shared by two identities (e.g. an active member and a recall entry both pointing at `members/a-g2/session.jsonl`)
	// is refused symmetrically for both sides instead of handing it to whichever side is normalized second.
	const recordedClaimants = new Map<string, Set<string>>();
	const noteClaimant = (who: string, sessionFilePath: string | undefined): void => {
		const dir = recordedMemberDirName(sessionFilePath);
		if (!dir) return;
		let set = recordedClaimants.get(dir);
		if (!set) {
			set = new Set();
			recordedClaimants.set(dir, set);
		}
		set.add(who);
	};
	for (const member of Object.values(team.members)) noteClaimant(member.name, member.sessionFile);
	for (const entry of team.recalls ?? []) noteClaimant(entry.name, entry.member.sessionFile);

	const adoptLegacySessions = options.adoptLegacySessions !== false;
	for (const member of Object.values(team.members)) {
		const recordedDir = recordedMemberDirName(member.sessionFile || undefined);
		const contested = Boolean(recordedDir && (recordedClaimants.get(recordedDir)?.size ?? 0) > 1);
		normalizeMemberSessionFile(team, paths, member, { contested, warnings, adoptLegacySessions });
	}
	for (const entry of team.recalls ?? []) {
		const recordedDir = recordedMemberDirName(entry.member.sessionFile);
		const contested = Boolean(recordedDir && (recordedClaimants.get(recordedDir)?.size ?? 0) > 1);
		normalizeMemberSessionFile(team, paths, entry.member, { contested, warnings, adoptLegacySessions });
	}
}

/**
 * Normalize one roster record's recorded `sessionFile` against `team`: adopt an existing legacy `sessions/...` transcript
 * into the canonical `members/<dir>/session.jsonl` (copy only, never overwrite/move/delete), recompute the path for
 * legacy/contested/escaping records, and clear a recovered `sessionFileUnavailable` marker.
 *
 * Shared by active members, recall snapshots (on load) and the recall restore path so a recalled legacy member keeps its
 * history instead of landing on an empty canonical session while the old transcript is orphaned. Missing or refused
 * legacy sources leave the original file untouched and fall back to the canonical path (ambiguous/unsafe/conflicting
 * cases are reported through `warnings`); an unusable path never throws out — the record is marked
 * `sessionFileUnavailable` (empty `sessionFile`, fail-closed at dispatch) instead of making the whole roster unloadable.
 */
export function normalizeMemberSessionFile(
	team: Team,
	paths: Pick<StewardPaths, "root" | "members">,
	member: Member,
	options: { contested?: boolean; warnings?: string[]; adoptLegacySessions?: boolean } = {},
): string {
	const { contested = false, warnings, adoptLegacySessions = true } = options;
	try {
		const generation = member.generation ?? 1;
		const recorded = member.sessionFile || undefined;
		// Legacy `sessions/...` records: adopt the file into the per-member directory before the roster path is rewritten,
		// otherwise the upgrade silently points the member at a fresh empty `members/<dir>/session.jsonl` and the old
		// history becomes an orphan. Adoption only copies a provably owned file, never overwrites and never deletes.
		const legacy = legacySessionRecord(paths, team, member.name, generation, recorded);
		if (legacy.kind === "ambiguous" || legacy.kind === "unsafe") {
			warnings?.push(
				`roster member "${member.name}": legacy session ${legacy.path} was not migrated (${legacy.kind === "ambiguous" ? "ownership is not provable: another member can claim the same flat file" : "the path resolves outside the team's sessions directory"}); the original file is left untouched`,
			);
		}
		const canonical = memberSessionFile(
			paths,
			team,
			member.name,
			generation,
			legacy.kind === "legacy" || contested ? undefined : recorded,
			warnings,
			member.codename,
			{ department: member.department, role: member.role },
		);
		// Disk-side read-only readers (Rack) skip the adoption copy: they only need the normalized path.
		if (legacy.kind === "legacy" && adoptLegacySessions) migrateLegacySession(member.name, legacy.path, canonical, warnings);
		member.sessionFile = canonical;
		// A usable path clears the marker: a repaired sessions root must restore the member without a manual roster edit.
		if (member.sessionFileUnavailable) delete member.sessionFileUnavailable;
		return canonical;
	} catch (error) {
		//  One member's unusable path (e.g. the whole `sessions` root is an outside symlink) must not make the roster unloadable: everything else loads,
		//  this member is marked unavailable (empty path, so no later call can derive a plausible-looking one from it) and the reason is reported.
		//  The member stays in the roster on purpose: dropping it would silently remove a teammate from the team because of a filesystem problem.
		member.sessionFile = "";
		member.sessionFileUnavailable = (error as Error).message;
		notifyWarning(warnings, `roster member "${member.name}": sessionFile marked unavailable (${member.sessionFileUnavailable}); the rest of the roster still loads`);
		return "";
	}
}

/**
 * Copy one adopted legacy session file into the member's new directory (never overwrite an existing file, never move/delete the original).
 *
 * Missing sources (already cleaned up) are silent no-ops; an existing destination (post-upgrade data) is reported and never overwritten.
 */
function migrateLegacySession(member: string, source: string, destination: string, warnings?: string[]): void {
	const sourceStat = statSync(source, { throwIfNoEntry: false });
	if (!sourceStat) return;
	if (!sourceStat.isFile()) {
		warnings?.push(`roster member "${member}": legacy session ${source} is not a regular file; it was left untouched`);
		return;
	}
	if (existsSync(destination)) {
		// An existing destination is normal post-upgrade state, but only identical bytes prove that this legacy file already landed.
		// Keep a different or unprovable destination untouched and visible: silently assuming migration would drop old history.
		const destinationStat = statSync(destination, { throwIfNoEntry: false });
		if (!destinationStat) return;
		if (!destinationStat.isFile()) {
			warnings?.push(
				`roster member "${member}": legacy session ${source} was not migrated because ${destination} exists and is not a regular file; the legacy file was left untouched`,
			);
			return;
		}
		let same = false;
		if (sourceStat.size === destinationStat.size) {
			try {
				same = readFileSync(source).equals(readFileSync(destination));
			} catch (error) {
				warnings?.push(
					`roster member "${member}": legacy session ${source} could not be compared with existing ${destination} (${(error as Error).message}); the legacy file was left untouched`,
				);
				return;
			}
		}
		if (same) return;
		warnings?.push(
			`roster member "${member}": legacy session ${source} was not migrated because ${destination} already exists with different content; the legacy file was left untouched`,
		);
		return;
	}
	mkdirSync(dirname(destination), { recursive: true });
	try {
		copyFileSync(source, destination, constants.COPYFILE_EXCL);
		warnings?.push(`roster member "${member}": migrated legacy session ${source} into ${destination} (the legacy file was left untouched)`);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
		warnings?.push(
			`roster member "${member}": legacy session ${source} could not be migrated (${(error as Error).message}); the legacy file was left untouched`,
		);
	}
}

/** Report one per-member cleanup/path failure: to the caller's warning sink, or to stderr when no sink was supplied (a swallowed warning hides a broken teammate). */
function notifyWarning(warnings: string[] | undefined, message: string): void {
	if (warnings) warnings.push(message);
	else console.warn(`[pi-steward] ${message}`);
}

/** Atomically write the merged roster. A whole hire batch may require committing on top of the current version. */
// After a `/steward team clear`, the on-disk roster is missing but its version stamp survives: `loadTeam` reports that
// watermark, so a snapshot taken before the wipe merges as the *older* side and can never resurrect the wiped members.
export function saveTeam(paths: StewardPaths, team: Team, options: { requireCurrent?: boolean } = {}): void {
	withStateLock(paths, () => {
		const disk = loadTeam(paths);
		if (options.requireCurrent && (disk.revision ?? 0) !== (team.revision ?? 0)) {
			throw new TeamError("the roster was just updated, retry", paths.team);
		}
		const next = mergeTeam(team, disk, { supersede: (team.revision ?? 0) < rosterStampRevision(paths.projectRoot, paths.teamName) });
		writeJsonAtomic(paths.team, next);
		Object.assign(team, next);
	});
}

/**
 * Write the roster inside an **already locked** commit: no locking, no re-reading, just persist the whole document the caller prepared.
 *
 * Only for outer layers doing "re-read the latest roster inside `withStateLock` → validate → apply this change to the latest state":
 * the caller must call it inside `withStateLock(paths, ...)`. **Do not rely on `heldStateLocks` reentrancy**
 * (it silently stops working with an out-of-process lock). revision is incremented here so other processes/readers can see the file changed.
 */
export function saveTeamNow(paths: StewardPaths, team: Team): void {
	team.revision = Math.max(team.revision ?? 0, rosterStampRevision(paths.projectRoot, paths.teamName)) + 1;
	alignDepartments(team);
	alignPools(team);
	writeJsonAtomic(paths.team, team);
}

type BossSession = NonNullable<Team["bossSession"]>;

/** Merge per-session watermarks: take the maximum item by item for sessions with the same name, so accumulated usage stays monotonic and no increment is lost. */
function mergeBossSessions(
	...sources: (Record<string, BossSession> | undefined)[]
): Record<string, BossSession> | undefined {
	const out = bareRecord<BossSession>(undefined);
	for (const source of sources) {
		for (const [id, entry] of Object.entries(source ?? {})) {
			const prev = out[id];
			if (!prev) {
				out[id] = { id, usage: { ...entry.usage }, cost: entry.cost };
				continue;
			}
			out[id] = {
				id,
				usage: maxUsage(prev.usage, entry.usage),
				cost: Math.max(prev.cost, entry.cost),
			};
		}
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

/** The role and on-duty state of known identities are decided by the newest version; an old snapshot may contribute independently added members. */
export function mergeTeam(memory: Team, disk: Team | undefined, options: { supersede?: boolean } = {}): Team {
	const revision = Math.max(memory.revision ?? 0, disk?.revision ?? 0) + 1;
	// `supersede`: the caller's snapshot predates a `/steward team clear` (its revision is below the project-level version
	// stamp), so nothing of it may survive — including the union merge below that normally keeps independently added members.
	const stale = disk !== undefined && (options.supersede === true || (memory.revision ?? 0) < (disk.revision ?? 0));
	const current = stale ? disk : memory;
	const older = stale ? (options.supersede === true ? undefined : memory) : disk;
	// Null prototype: `{ ...obj }` spreads the null prototype back into `Object.prototype`,
	// so `members["constructor"]` returns a function again (T-02z's problems came from these direct-access spots).
	const members = bareRecord(current.members);
	// Normalized up front: a snapshot written by a pre-fix process may still carry a plain table, whose inherited keys would read as
	// "this name was tombstoned" and silently drop a member the older side added independently.
	const tombstones = bareRecord(current.tombstones);
	const retiredTable = bareRecord(current.retired);
	const archivedTable = bareRecord(current.archived);
	const dissolvedTable = bareRecord(current.dissolvedDep);
	const dissolvedPoolsTable = bareRecord(current.dissolvedPools);
	for (const name of Object.keys(tombstones)) delete members[name];
	for (const [name, previous] of Object.entries(older?.members ?? {})) {
		const member = members[name];
		if (member) {
			if (member.generation === previous.generation) {
				const merged = !stale ? { ...previous, ...member } : { ...member };
				if ((previous.usage?.total ?? 0) > (merged.usage?.total ?? 0)) {
					merged.usage = previous.usage;
					merged.cost = Math.max(merged.cost ?? 0, previous.cost ?? 0);
					if (previous.usageWatermark) merged.usageWatermark = previous.usageWatermark;
				}
				const bestActiveMs = Math.max(merged.totalActiveMs ?? 0, previous.totalActiveMs ?? 0);
				if (bestActiveMs > 0) merged.totalActiveMs = bestActiveMs;
				members[name] = merged;
			}
			continue;
		}
		if (tombstones[name] || retiredTable[name] || current.recalls?.some((entry) => entry.name === name)) continue;
		members[name] = previous;
	}
	for (const [name, count] of Object.entries(older?.retired ?? {})) {
		retiredTable[name] = Math.max(retiredTable[name] ?? 0, count);
	}
	const recalls = current.recalls?.filter((entry) => !members[entry.name] && !archivedTable[entry.name]);
	const departments = current.departments.map((dept) => ({ ...dept }));
	// `supersede` also drops the memory-side departments: a pre-wipe snapshot may carry departments that no longer exist in
	// the cleared roster, and union-merging them back would resurrect the department tree under an emptied member table.
	for (const dept of stale && options.supersede !== true ? memory.departments : []) {
		if (!dissolvedTable[dept.name] && !departments.some((item) => item.name === dept.name)) departments.push({ ...dept });
	}
	const pools = (current.pools ?? []).map((p) => ({ ...p, members: [...p.members] }));
	for (const p of stale && options.supersede !== true ? (memory.pools ?? []) : []) {
		if (!dissolvedPoolsTable[p.name] && !pools.some((item) => item.name === p.name)) {
			pools.push({ ...p, members: [...p.members] });
		}
	}
	const bestBossUsage =
		(older?.bossUsage?.total ?? 0) > (current.bossUsage?.total ?? 0) ? older?.bossUsage : current.bossUsage;
	const bestBossCost = Math.max(current.bossCost ?? 0, older?.bossCost ?? 0);
	const bestBossSession =
		(older?.bossUsage?.total ?? 0) > (current.bossUsage?.total ?? 0) ? older?.bossSession : (current.bossSession ?? older?.bossSession);
	const bossSessions = mergeBossSessions(
		current.bossSessions,
		older?.bossSessions,
		bestBossSession ? { [bestBossSession.id]: bestBossSession } : undefined,
	);
	const bestBossActiveMs = Math.max(current.bossActiveMs ?? 0, older?.bossActiveMs ?? 0);
	const bestBossLastEventAt = Math.max(current.bossLastEventAt ?? 0, older?.bossLastEventAt ?? 0);
	const next: Team = {
		...current,
		revision,
		members,
		retired: retiredTable,
		tombstones,
		// The marker tables are handed back too, not just filtered through: a snapshot written by a pre-fix process still carries a plain
		// table, and `...current` would spread that plain prototype straight into the merged roster.
		...(current.revived ? { revived: bareRecord(current.revived) } : {}),
		...(current.dissolvedDep ? { dissolvedDep: dissolvedTable } : {}),
		...(current.dissolvedPools ? { dissolvedPools: dissolvedPoolsTable } : {}),
		...(current.archived ? { archived: archivedTable } : {}),
		departments,
		...(pools.length > 0 ? { pools } : {}),
		recalls: recalls?.length ? recalls : undefined,
		...(bestBossUsage ? { bossUsage: bestBossUsage } : {}),
		...(bestBossCost > 0 || current.bossCost !== undefined ? { bossCost: bestBossCost } : {}),
		...(bestBossSession ? { bossSession: bestBossSession } : {}),
		...(bossSessions ? { bossSessions } : {}),
		...(bestBossActiveMs > 0 ? { bossActiveMs: bestBossActiveMs } : {}),
		...(bestBossLastEventAt > 0 ? { bossLastEventAt: bestBossLastEventAt } : {}),
	};
	alignDepartments(next);
	alignPools(next);
	return next;
}

/** Find a member; undefined when not found. */
export function findMember(team: Team, name: string): Member | undefined {
	return team.members[name];
}

/**
 * Hire a member.
 *
 * Does three things at once: registers in the members table, places the member into a department by `department`, and reserves
 * a session path. The session file is not created now; it appears on the first assignment.
 *
 * An empty `department` = reports straight to boss and joins no department (older versions defaulted to "general" here,
 * making "belongs to nobody" indistinguishable from "belongs to general").
 *
 * Joining a **nonexistent** department creates it in a "manager vacant" state rather than grabbing the first person through the door
 * as manager: hiring workers before a supervisor is common, and letting a worker act as manager would make its reports
 * go to itself (the old implementation had exactly this flaw). Real departments are created by boss via `createDepartment()`,
 * or by including a manager in the same batch (`checkDepartments()` gates it).
 */
export function hireMember(
	team: Team,
	paths: StewardPaths,
	input: {
		name: string;
		codename?: string;
		role: Role;
		department: string;
		parentDepartment?: string;
		manager?: string;
		model?: string;
		thinkingLevel?: ThinkingLevel;
		temporary?: boolean;
		departmentTemporary?: boolean;
	},
): Member {
	const name = assertSafeName(input.name, "member name");
	// Own-key presence: on a table that lost its null prototype an inherited key (`constructor`, `toString`, …) would read as an
	// existing member even though nobody hired that name.
	if (Object.hasOwn(team.members, name)) throw new TeamError(`member already exists: ${name}`, paths.team);
	// A batch member opening a brand-new department must not take an existing pool's name (pools and departments share one
	// dispatch-target namespace); reject before any roster mutation so a refused hire leaves no half-applied member behind.
	const requestedDept = (input.department ?? "").trim();
	if (requestedDept && !departmentBy(team, requestedDept) && team.pools?.some((pool) => pool.name === requestedDept)) {
		throw new TeamError(
			`department name "${requestedDept}" collides with existing pool "${requestedDept}"; choose another name or dissolve the pool first`,
			paths.team,
		);
	}
	const generation = (team.retired?.[name] ?? 0) + 1;
	const model = input.model?.trim();
	const codename = assertCodename(input.codename, name);
	// Name and codename share one lookup namespace (locate tries name first, then codename), so a new member must not reuse an active or
	// recallable member's other identifier in either direction.
	const codenameOwner = findCodename(team, name);
	if (codenameOwner) {
		throw new TeamError(`member id "${name}" is already the codename of active member ${codenameOwner}, pick another id`, paths.team);
	}
	const codeOwner = findCodename(team, codename);
	if (codeOwner && codeOwner !== name) {
		throw new TeamError(`codename "${codename}" is taken by ${codeOwner}, pick another`, paths.team);
	}
	// Pool names and member ids/codenames share one dispatch-target namespace: a target matching both a member and a pool
	// would be ambiguous (the pool claims it first), so hiring either identifier of an existing pool is refused.
	const poolClash = poolNameCollision(team, name);
	if (poolClash) {
		throw new TeamError(
			`member id "${name}" collides with pool "${poolClash.name}", pick another id (member ids and pool names share one dispatch-target namespace)`,
			paths.team,
		);
	}
	const codePoolClash = poolNameCollision(team, codename);
	if (codePoolClash) {
		throw new TeamError(
			`codename "${codename}" collides with pool "${codePoolClash.name}", pick another codename (member codenames and pool names share one dispatch-target namespace)`,
			paths.team,
		);
	}
	if (Object.hasOwn(team.members, codename)) {
		throw new TeamError(`codename "${codename}" is the id of on-duty member ${codename}, pick another`, paths.team);
	}
	const recalls = liveRecalls(team);
	const recalledCodenameOwner = recalls.find((entry) => entry.name !== name && entry.member.codename === name);
	if (recalledCodenameOwner) {
		const remainMinutes = Math.max(1, Math.ceil((recalledCodenameOwner.deadline - Date.now()) / 60000));
		throw new TeamError(
			`member id "${name}" is the codename of suspended member ${recalledCodenameOwner.name} (recallable for ${remainMinutes} more minutes); pick another id or wait for the window to end`,
			paths.team,
		);
	}
	const recalledCodenameTaken = recalls.find((entry) => entry.name !== name && entry.member.codename === codename);
	if (recalledCodenameTaken) {
		const remainMinutes = Math.max(1, Math.ceil((recalledCodenameTaken.deadline - Date.now()) / 60000));
		throw new TeamError(
			`codename "${codename}" is held by suspended member ${recalledCodenameTaken.name} (recallable for ${remainMinutes} more minutes); pick another or wait for the window to end`,
			paths.team,
		);
	}
	const recalledIdOwner = recalls.find((entry) => entry.name !== name && entry.name === codename);
	if (recalledIdOwner) {
		const remainMinutes = Math.max(1, Math.ceil((recalledIdOwner.deadline - Date.now()) / 60000));
		throw new TeamError(
			`codename "${codename}" is the id of suspended member ${recalledIdOwner.name} (recallable for ${remainMinutes} more minutes); pick another or wait for the window to end`,
			paths.team,
		);
	}
	const department = (input.department ?? "").trim();
	const temporary = input.temporary === true;
	const member: Member = {
		name,
		codename,
		role: input.role,
		department,
		hiredAt: new Date().toISOString(),
		// Generation: how many times the same name has been used (report H3). A newcomer gets a new generation → a new session file.
		generation,
		// Paths must be unique and readable: `<department>-<role>-<codename>-<name>` (generation 2+ appends `-g<N>`, collisions disambiguate to `--g<N>`).
		sessionFile: memberSessionFile(paths, team, name, generation, undefined, undefined, codename, {
			department,
			role: input.role,
		}),
		...(model ? { model } : {}),
		...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
		...(temporary ? { temporary: true } : {}),
	};
	team.members[name] = member;
	if (team.tombstones) delete team.tombstones[name];
	if (team.archived) delete team.archived[name];
	if (team.revived) delete team.revived[name];
	team.recalls = team.recalls?.filter((entry) => entry.name !== name);

	if (member.department) {
		let dept = team.departments.find((d) => d.name === member.department);
		const parentDept = input.parentDepartment?.trim();
		const isDeptTemp = input.departmentTemporary === true || (input.role === "manager" && temporary);
		if (!dept) {
			// New department: manager left vacant (boss fills it in later) unless this batch explicitly includes a manager.
			dept = {
				name: member.department,
				manager: input.manager ?? "",
				members: [],
				...(parentDept ? { parent: parentDept } : {}),
				...(isDeptTemp ? { temporary: true } : {}),
			} satisfies Department;
			reviveDepartment(team, member.department);
			team.departments.push(dept);
		} else {
			if (!dept.parent && parentDept && parentDept !== dept.name) {
				dept.parent = parentDept;
			}
			if (isDeptTemp && !dept.temporary) {
				dept.temporary = true;
			}
		}
		if (!dept.members.includes(name)) dept.members.push(name);
		const seatsManager = Boolean(input.manager) || (input.role === "manager" && !dept.manager);
		if (input.manager) dept.manager = input.manager;
		// A batch that brings a manager-role member to a vacant post seats it here, explicitly: `alignDepartments()` no longer
		// self-appoints (that silent path bypassed the lead chain's rebind/notification and left the seat ambiguous).
		else if (input.role === "manager" && !dept.manager) dept.manager = name;
		if (seatsManager && dept.temporary) {
			// Seating a manager is new work: clear any manager-departure or deferred-release hold for this department.
			delete dept.autoReleasePending;
			for (const memberName of dept.members) {
				const seated = team.members[memberName];
				// `hire` commits through `saveTeam()`'s merge, where deleting a property lets the disk snapshot's old true marker
				// win again; an explicit false overrides it and is normalized away on the next load.
				if (seated?.temporary && seated.autoReleasePending) seated.autoReleasePending = false;
			}
		}
	}

	return member;
}

/**
 * Fire a member: removed from the members table and their department, but the **session file is kept**.
 * Kept for audit: the history is still on disk, and hiring the same name again means a **new person**.
 *
 * Why the generation is incremented here (report H3): a member's name is both id and session file name,
 * so rehiring the same name after a firing would get the same session, letting the newcomer inherit the predecessor's context/permissions,
 * and the old session in the rack is still there (`spawnSession` sees the same name and returns `resumed: true`).
 * The generation is "how many times this name has been used now", and foreground/rack/session all partition by it.
 */
export function fireMember(team: Team, paths: StewardPaths, name: string, warnings?: string[]): Member {
	assertSafeName(name, "member name");
	const member = team.members[name];
	if (!member) throw new TeamError(`unknown member: ${name}`, paths.team);
	delete team.members[name];
	// The name stays in retired: a rehire uses it to know a fresh session is needed rather than continuing the old account.
	team.retired = withEntry(team.retired, name, Math.max((team.retired?.[name] ?? 0) + 1, member.generation ?? 1));
	team.tombstones = withEntry(team.tombstones, name, Date.now());
	if (team.revived) delete team.revived[name];
	if (team.archived) delete team.archived[name];

	for (const dept of team.departments) {
		dept.members = dept.members.filter((m) => m !== name);
		// Manager leaves: the department stays but is vacant for now, awaiting boss to fill it or dissolve it (task 3's handover relies on it for routing).
		if (dept.manager === name) {
			dept.manager = "";
			// A temporary department loses its manager-settlement trigger with the manager: mark the remaining staff
			// as a manager-departure vacancy so the release gate dissolves the department once no subordinate work remains.
			markTemporaryDepartmentManagerDeparture(team, dept);
		}
	}

	// Status files are runtime traces and are cleared with the roster; session files and deliverables are kept.
	try {
		const status = statusFile(paths, name, member.generation ?? 1, member.sessionFile);
		if (existsSync(status)) writeFileSync(status, "", "utf8");
	} catch (error) {
		// A failed status cleanup (escaped directory, EISDIR, EACCES …) must not abort the firing itself, but it must stay visible.
		notifyWarning(warnings, `roster member "${name}": failed to clear status (${(error as Error).message}); the member was fired and the status file was left untouched`);
	}
	return member;
}

/**
 * Batch hire. The whole batch is validated first (duplicate names/codename conflicts) and nothing is written if any entry is invalid —
 * half a batch on the roster is harder to clean up than a whole-batch failure.
 */
const RESERVED_ROLE_NAMES = new Set<string>(ROLES);

/**
 * True when `label` would be read as "the user dispatched this directly" (`USER_ORIGIN_LABELS`: the English `user` / `you` and their
 * Chinese renderings, matched case-insensitively as `user-origin.ts` does and with all whitespace removed as the codename
 * role-word guard does).
 * Such a member id would become `assigner` and such a codename would become `assignerLabel`, so the member's own dispatches
 * would skip runtime-roster's rebind sweep and be exempted by runtime-tasks' settlement guard.
 */
export function isUserOriginReserved(label: string): boolean {
	const normalized = label.replace(/\s+/g, "").toLowerCase();
	return USER_ORIGIN_LABELS.has(normalized) || USER_ORIGIN_LABELS.has(label.trim().toLowerCase());
}

export function validateHireMembers(
	team: Team,
	paths: StewardPaths,
	inputs: ReadonlyArray<{
		name: string;
		codename?: string;
		role?: string;
		department?: string;
		model?: string;
		thinkingLevel?: string;
		temporary?: boolean;
		pool?: string;
	}>,
): void {
	const names = new Set<string>();
	const codes = new Map<string, string>();
	const explorersByDept = new Map<string, string>();
	for (const existing of Object.values(team.members)) {
		// Pooled and temporary explorers are exempt from the standalone per-tier standing explorer cap.
		if (existing.role === "explorer" && existing.temporary !== true && !existing.pool) {
			explorersByDept.set((existing.department ?? "").trim(), existing.name);
		}
	}
	const recalls = liveRecalls(team);
	const remainingRecallMinutes = (entry: RecallEntry) => Math.max(1, Math.ceil((entry.deadline - Date.now()) / 60000));
	for (const input of inputs) {
		const name = assertSafeName(input.name, "member name");
		const lowered = name.toLowerCase();
		if (lowered === "boss") throw new TeamError("boss is the reserved name of the foreground session", paths.team);
		if (RESERVED_ROLE_NAMES.has(lowered)) {
			throw new TeamError(`"${name}" is a reserved built-in role name and cannot be a team member id (use a stable id such as w1/r1)`, paths.team);
		}
		if (isUserOriginReserved(name)) {
			throw new TeamError(
				`"${name}" is a user-origin sender label the ledger reads as a user-direct dispatch, so it cannot be a team member id (use a stable id such as w1/r1)`,
				paths.team,
			);
		}
		if (input.role !== undefined && input.role !== "manager" && !isStaffRole(input.role)) {
			throw new TeamError(`cannot hire role ${input.role}`, paths.team);
		}
		if (input.thinkingLevel !== undefined && !isThinkingLevel(input.thinkingLevel)) {
			throw new TeamError(`unsupported thinkingLevel: ${input.thinkingLevel} (available: ${THINKING_LEVELS.join("/")})`, paths.team);
		}
		if (Object.hasOwn(team.members, name)) throw new TeamError(`member already exists: ${name}`, paths.team);
		if (names.has(name)) throw new TeamError(`duplicate name in batch: ${name}`, paths.team);
		// Pool names and member ids/codenames share one dispatch-target namespace (create_wf resolves a target against both),
		// so a new id must not equal an existing pool name either.
		const namePoolClash = poolNameCollision(team, name);
		if (namePoolClash) {
			throw new TeamError(
				`member id "${name}" collides with pool "${namePoolClash.name}", pick another id (member ids and pool names share one dispatch-target namespace)`,
				paths.team,
			);
		}
		// Name and codename share one lookup namespace (locate tries name first, then codename), so a new id must not shadow an existing codename either.
		const activeCodenameHolder = findCodename(team, name);
		if (activeCodenameHolder) {
			throw new TeamError(`member id "${name}" is already the codename of active member ${activeCodenameHolder}, pick another id`, paths.team);
		}
		const batchCodenameHolder = codes.get(name);
		if (batchCodenameHolder) {
			throw new TeamError(`member id "${name}" is already the codename of ${batchCodenameHolder} in this batch, pick another id`, paths.team);
		}
		const recalledCodenameHolder = recalls.find((entry) => entry.name !== name && entry.member.codename === name);
		if (recalledCodenameHolder) {
			throw new TeamError(
				`member id "${name}" is the codename of suspended member ${recalledCodenameHolder.name} (recallable for ${remainingRecallMinutes(recalledCodenameHolder)} more minutes); pick another id or wait for the window to end`,
				paths.team,
			);
		}
		if (input.role === "explorer" && input.temporary !== true && !input.pool?.trim()) {
			const deptKey = (input.department ?? "").trim();
			const existingExplorer = explorersByDept.get(deptKey);
			if (existingExplorer) {
				const scopeLabel = deptKey ? `department "${deptKey}"` : "boss direct tier";
				throw new TeamError(
					`${scopeLabel} already has explorer "${existingExplorer}"; ${STANDING_EXPLORER_CAP_HINT}`,
					paths.team,
				);
			}
			explorersByDept.set(deptKey, name);
		}
		const code = assertCodename(input.codename, name);
		const clash = findCodename(team, code) ?? codes.get(code);
		if (clash) throw new TeamError(`codename "${code}" is taken by ${clash}, pick another`, paths.team);
		const codePoolClash = poolNameCollision(team, code);
		if (codePoolClash) {
			throw new TeamError(
				`codename "${code}" collides with pool "${codePoolClash.name}", pick another codename (member codenames and pool names share one dispatch-target namespace)`,
				paths.team,
			);
		}
		if (Object.hasOwn(team.members, code)) {
			throw new TeamError(`codename "${code}" is the id of on-duty member ${code}, pick another`, paths.team);
		}
		if (code !== name && names.has(code)) {
			throw new TeamError(`codename "${code}" is the id of another member in this batch, pick another`, paths.team);
		}
		// People inside the leave window are not in members but may be recalled at any time (and get their identity back): hiring either identifier
		// would make findCodename/locate match two people at once and target resolve to the wrong person. Rehiring the same name is not blocked (hireMember
		// strips that person's old recall entry on the way, which amounts to swapping in a new occupant of the same generation slot).
		const recalled = recalls.find((entry) => entry.name !== name && entry.member.codename === code);
		if (recalled) {
			throw new TeamError(
				`codename "${code}" is held by suspended member ${recalled.name} (recallable for ${remainingRecallMinutes(recalled)} more minutes); pick another or wait for the window to end`,
				paths.team,
			);
		}
		const recalledById = recalls.find((entry) => entry.name !== name && entry.name === code);
		if (recalledById) {
			throw new TeamError(
				`codename "${code}" is the id of suspended member ${recalledById.name} (recallable for ${remainingRecallMinutes(recalledById)} more minutes); pick another or wait for the window to end`,
				paths.team,
			);
		}
		names.add(name);
		codes.set(code, name);
	}
}

export function hireMembers(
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
		temporary?: boolean;
		departmentTemporary?: boolean;
		pool?: string;
	}>,
): Member[] {
	validateHireMembers(team, paths, inputs);
	const tempNewDepts = new Set<string>();
	for (const input of inputs) {
		const dept = (input.department ?? "").trim();
		if (!dept) continue;
		if (input.departmentTemporary === true || (input.role === "manager" && input.temporary === true)) {
			tempNewDepts.add(dept);
		}
	}
	return inputs.map((input) => {
		const dept = (input.department ?? "").trim();
		const normalized = dept && tempNewDepts.has(dept) && input.departmentTemporary === undefined
			? { ...input, departmentTemporary: true }
			: input;
		return hireMember(team, paths, normalized);
	});
}

/** Look a member name up by codename. */
export function findCodename(team: Team, codename: string): string | undefined {
	for (const member of Object.values(team.members)) {
		if (member.codename === codename) return member.name;
	}
	return undefined;
}

/** Fire a batch atomically: duplicate names are folded first, then every target is validated before any mutation so a bad name cannot leave a half-fired roster. */
export function fireMembers(team: Team, paths: StewardPaths, names: string[], warnings?: string[]): Member[] {
	const unique = [...new Set(names)];
	for (const name of unique) {
		assertSafeName(name, "member name");
		if (!team.members[name]) throw new TeamError(`unknown member: ${name}`, paths.team);
	}
	return unique.map((name) => fireMember(team, paths, name, warnings));
}

/** Recall window: 30 minutes (product rule, measured in real time, saved with the project). */
export const RECALL_WINDOW_MS = 30 * 60 * 1000;

function pruneRecalls(team: Team, now: number): Team["recalls"] {
	const list = (team.recalls ?? []).filter((entry) => entry.deadline > now);
	return list.length > 0 ? list : undefined;
}

/** Record one temporary departure (called by the firing entry). Repeated departures of the same name keep the newest copy. */
export function addRecall(
	team: Team,
	member: Member,
	reason: "fire" | "suspend",
	options: { windowMs?: number; now?: number; departmentTemporary?: boolean } = {},
): RecallEntry {
	const now = options.now ?? Date.now();
	const deadline = now + (options.windowMs ?? RECALL_WINDOW_MS);
	const department = departmentOf(member);
	const snapshot = member.department === department ? member : { ...member, department };
	const entry: RecallEntry = {
		name: member.name,
		member: snapshot,
		firedAt: now,
		deadline,
		reason,
		...(department ? { department } : {}),
		...(options.departmentTemporary ? { departmentTemporary: true } : {}),
	};
	const rest = (team.recalls ?? []).filter((item) => item.name !== member.name && item.deadline > now);
	team.recalls = [...rest, entry];
	return entry;
}

/** Temporary-departure records still inside the window (expired ones are cleaned up on the way). */
export function recallsOf(team: Team, now = Date.now()): RecallEntry[] {
	const list = pruneRecalls(team, now);
	team.recalls = list;
	return list ?? [];
}

/** Whether a member can be recalled (inside the window and no member with the same name on the roster). */
export function recallable(team: Team, name: string, now = Date.now()): RecallEntry | undefined {
	return recallsOf(team, now).find((entry) => entry.name === name);
}

/** Temporary-departure records still inside the recall window (read-only snapshot: expired entries are not cleaned up, so a validation function carries no write side effect). */
function liveRecalls(team: Team, now = Date.now()): RecallEntry[] {
	return (team.recalls ?? []).filter((entry) => entry.deadline > now);
}

/** Recall: put the member snapshot back into the roster, restore its department, then remove it from the departure table. */
export function restoreMember(team: Team, entry: RecallEntry): Member {
	// No path passed: this is only a semantic conflict of "the name is already on the roster", so TeamError's second argument may be empty.
	if (Object.hasOwn(team.members, entry.name)) throw new TeamError(`member already active: ${entry.name}`, "");
	// The hiring side refuses these labels, but the recall snapshot was written before that check existed: putting it back
	// would restore a member whose dispatches the ledger reads as user-direct (rebind sweep and settlement guard skipped).
	// Refusing here is the only safe outcome — the caller must fix the archived entry (rename the id/codename) before recalling.
	if (isUserOriginReserved(entry.name)) {
		throw new TeamError(
			`cannot recall ${entry.name}: its id reads as a user-origin sender label, so every dispatch from it would look user-direct (skipping the rebind sweep and the settlement guard); rename the archived entry to a stable id such as w1 before recalling`,
			"",
		);
	}
	if (isUserOriginReserved(entry.member.codename)) {
		throw new TeamError(
			`cannot recall ${entry.name}: its codename "${entry.member.codename}" reads as a user-origin sender label, so every dispatch from it would look user-direct (skipping the rebind sweep and the settlement guard); rename the archived codename to a human-like name such as "Ada" before recalling`,
			"",
		);
	}
	// The recall path must re-check both identifiers too: the hiring side (validateHireMembers) already blocks duplicate and cross-colliding names/codenames,
	// but disk may hold rosters written by older versions where a leave-taker and an active member share or cross an identifier, and a direct recall would put two
	// people in place and misresolve target.
	const codenameHolder = findCodename(team, entry.member.codename);
	if (codenameHolder && codenameHolder !== entry.name) {
		throw new TeamError(
			`codename "${entry.member.codename}" is held by an on-duty member ${codenameHolder}, so ${entry.name} cannot be recalled: suspend them first or wait until they leave`,
			"",
		);
	}
	const activeCodenameHolder = findCodename(team, entry.name);
	if (activeCodenameHolder && activeCodenameHolder !== entry.name) {
		throw new TeamError(
			`member id "${entry.name}" is already the codename of on-duty member ${activeCodenameHolder}, so ${entry.name} cannot be recalled: suspend them first or wait until they leave`,
			"",
		);
	}
	if (Object.hasOwn(team.members, entry.member.codename) && entry.member.codename !== entry.name) {
		throw new TeamError(
			`codename "${entry.member.codename}" is the id of on-duty member ${entry.member.codename}, so ${entry.name} cannot be recalled: suspend them first or wait until they leave`,
			"",
		);
	}
	// Pool names share the dispatch-target namespace with member ids/codenames: a pool created while this member was away
	// would shadow the recalled member on every bare dispatch target.
	const namePoolClash = poolNameCollision(team, entry.name);
	if (namePoolClash) {
		throw new TeamError(
			`member id "${entry.name}" collides with pool "${namePoolClash.name}", so ${entry.name} cannot be recalled: rename or dissolve the pool first`,
			"",
		);
	}
	const codePoolClash = poolNameCollision(team, entry.member.codename);
	if (codePoolClash) {
		throw new TeamError(
			`codename "${entry.member.codename}" collides with pool "${codePoolClash.name}", so ${entry.name} cannot be recalled: rename or dissolve the pool first`,
			"",
		);
	}
	// Explorer uniqueness must hold on the recall path too: hiring (validateHireMembers) and both move paths (moveInto / moveMemberToDirect)
	// keep at most 1 explorer per department or boss-direct tier, but a fire → hire a new explorer → recall the old one round slips a
	// second explorer into the same scope because the recall snapshot predates the new hire. Resolve the final scope first: a department
	// that no longer exists falls back to boss-direct, exactly as the restore below does.
	const recalledDepartment = departmentOf(entry.member);
	const finalDepartment =
		recalledDepartment && team.departments.some((d) => d.name === recalledDepartment) ? recalledDepartment : "";
	// Temporary-department membership rules must hold on the recall path too: hiring (checkDepartments) and both move paths
	// (moveInto / moveMemberToDirect) refuse a non-temporary member in a temporary department and a temporary manager in a
	// standing one, but the recall snapshot predates the department being dissolved and recreated under the same name.
	const finalDept = finalDepartment ? departmentBy(team, finalDepartment) : undefined;
	if (finalDept?.temporary && entry.member.temporary !== true) {
		throw new TeamError(
			`temporary department "${finalDept.name}" cannot accept non-temporary member "${entry.member.codename}" (${entry.name}), so ${entry.name} cannot be recalled: wait until the department is dissolved or make the member temporary`,
			"",
		);
	}
	// A manager snapshot keeps the manager seat only when the seat is vacant or already theirs (otherwise the restore below demotes it to worker).
	if (
		finalDept &&
		!finalDept.temporary &&
		entry.member.temporary === true &&
		entry.member.role === "manager" &&
		(!finalDept.manager || finalDept.manager === entry.name)
	) {
		throw new TeamError(
			`standing department "${finalDept.name}" cannot have temporary member "${entry.member.codename}" (${entry.name}) as manager, so ${entry.name} cannot be recalled: appoint a standing manager first or wait until the department is dissolved`,
			"",
		);
	}
	// Temporary and pooled explorers are exempt from the standalone uniqueness rule, matching `validateHireMembers`.
	if (entry.member.role === "explorer" && entry.member.temporary !== true) {
		const existingExplorer = Object.values(team.members).find(
			(other) =>
				other.name !== entry.name &&
				other.role === "explorer" &&
				other.temporary !== true &&
				!other.pool &&
				departmentOf(other) === finalDepartment,
		);
		if (existingExplorer) {
			const scopeLabel = finalDepartment ? `department "${finalDepartment}"` : "boss direct tier";
			throw new TeamError(
				`${scopeLabel} already has explorer "${existingExplorer.name}"; ${STANDING_EXPLORER_CAP_HINT}, so ${entry.name} cannot be recalled: suspend the current explorer first or wait until it leaves`,
				"",
			);
		}
	}
	const member: Member = { ...entry.member };
	team.members[member.name] = member;
	if (team.tombstones) delete team.tombstones[member.name];
	if (team.archived) delete team.archived[member.name];
	team.revived = withEntry(team.revived, member.name, Date.now());
	if (member.department) {
		const department = departmentOf(member);
		const dept = department ? team.departments.find((d) => d.name === department) : undefined;
		if (dept) {
			member.department = dept.name;
			if (!dept.members.includes(member.name)) dept.members.push(member.name);
			if (member.role === "manager") {
				if (dept.manager && dept.manager !== member.name) member.role = "worker";
				else dept.manager = member.name;
			}
		} else {
			member.department = "";
			if (member.role === "manager") member.role = "worker";
		}
	} else if (member.role === "manager") {
		member.role = "worker";
	}
	team.recalls = (team.recalls ?? []).filter((item) => item.name !== entry.name);
	if (team.recalls.length === 0) team.recalls = undefined;
	return member;
}

/**
 * Expiry sweep: leave records past the recall deadline leave for real (history only).
 *
 * Call sites: on start + every /steward status + before a recall. Returns the names formally archived,
 * so the upper layer can write "who has really left" into receipts and panels.
 */
export function expireRecalls(team: Team, now = Date.now()): RecallEntry[] {
	const alive: RecallEntry[] = [];
	const expired: RecallEntry[] = [];
	for (const entry of team.recalls ?? []) {
		if (entry.deadline > now) alive.push(entry);
		else expired.push(entry);
	}
	team.recalls = alive.length > 0 ? alive : undefined;
	if (expired.length > 0) {
		const archived = bareRecord(team.archived);
		for (const entry of expired) archived[entry.name] = now;
		team.archived = archived;
	}
	return expired;
}

/** Dissolve a department (an explicit marker: the merge write uses it to filter the old department off disk). */
export function dissolveDepartment(team: Team, name: string, now = Date.now()): void {
	const removed = team.departments.find((dept) => dept.name === name);
	const fallbackParent = removed?.parent;
	// A department owns its pools: dissolve them and their member references atomically with it,
	// so no orphan pool keeps a department pointer, occupies its name, or stays invisible to `poolsInScope`.
	for (const pool of (team.pools ?? []).filter((p) => p.department.trim() === name)) {
		dissolvePoolRecord(team, pool.name, now);
	}
	team.departments = team.departments.filter((dept) => dept.name !== name);
	// If the dissolved department is a parent, its children attach to the grandparent (or level 1) automatically, leaving no dangling parent.
	for (const dept of team.departments) {
		if (dept.parent === name) {
			if (fallbackParent && fallbackParent !== dept.name) dept.parent = fallbackParent;
			else delete dept.parent;
		}
	}
	team.dissolvedDep = withEntry(team.dissolvedDep, name, now);
}

/** Clear the dissolve marker when creating a department or rebuilding one on recall. */
export function reviveDepartment(team: Team, name: string): void {
	// Rebuilding a department under a name an existing pool already owns would break the department/pool name exclusivity.
	if (!departmentBy(team, name) && team.pools?.some((pool) => pool.name === name)) {
		throw new TeamError(
			`department name "${name}" collides with existing pool "${name}"; choose another name or dissolve the pool first`,
			"",
		);
	}
	if (!team.dissolvedDep) return;
	delete team.dissolvedDep[name];
	if (Object.keys(team.dissolvedDep).length === 0) team.dissolvedDep = undefined;
}

/** Dissolve a pool (records tombstone so stale disk merges never resurrect it) and clear member.pool pointers. */
export function dissolvePoolRecord(team: Team, name: string, now = Date.now()): void {
	team.pools = (team.pools ?? []).filter((p) => p.name !== name);
	// Keep the key present as `undefined` instead of deleting it: `commitRosterChangeForHost` syncs the in-memory roster
	// with `Object.assign(host.team, next)`, which copies `pools: undefined` and overwrites a stale snapshot, whereas a
	// deleted key would leave the old pools in memory and the next roster save could resurrect them. JSON still omits it.
	if (team.pools.length === 0) team.pools = undefined;
	for (const m of Object.values(team.members)) {
		if (m.pool === name) delete m.pool;
	}
	// Recall snapshots are not in `team.members`, but they are restored back into it: a dissolved pool must not
	// leave a dangling pointer there that would later pull the recalled member into a same-named replacement pool.
	for (const entry of team.recalls ?? []) {
		if (entry.member.pool === name) delete entry.member.pool;
	}
	team.dissolvedPools = withEntry(team.dissolvedPools, name, now);
}

/** Clear the dissolve marker when recreating a pool with a previously dissolved name. */
export function revivePool(team: Team, name: string): void {
	if (!team.dissolvedPools) return;
	delete team.dissolvedPools[name];
	if (Object.keys(team.dissolvedPools).length === 0) team.dissolvedPools = undefined;
}

/** Write a member state file (`members/<dir>/status.json`). */
export function setStatus(paths: StewardPaths, status: MemberStatus, generation = 1, recordedSessionFile?: string): void {
	assertSafeName(status.name, "member name");
	writeJsonAtomic(statusFile(paths, status.name, generation, recordedSessionFile), status);
}

/** Read a member state; undefined when it does not exist. */
export function getStatus(paths: StewardPaths, name: string, generation = 1, recordedSessionFile?: string): MemberStatus | undefined {
	let path: string;
	try {
		path = statusFile(paths, assertSafeName(name, "member name"), generation, recordedSessionFile);
	} catch (error) {
		// A member directory that resolves outside `members/` is refused at the path layer; a status read degrades to
		// "no status" (writes still fail loudly through `setStatus`) so one bad member never aborts a whole refresh.
		if (error instanceof MemberPathEscapeError) return undefined;
		throw error;
	}
	const text = readRegularFileSync(path);
	if (text === undefined) return undefined;
	try {
		return JSON.parse(text) as MemberStatus;
	} catch {
		return undefined;
	}
}

/** Read all existing state files. */
export function listStatus(paths: StewardPaths): MemberStatus[] {
	const team = loadTeam(paths);
	return Object.values(team.members)
		.map((member) => getStatus(paths, member.name, member.generation ?? 1, member.sessionFile))
		.filter((s): s is MemberStatus => s !== undefined);
}

/** Post words: these are job titles, not people's names. */
const POSITION_WORDS = new Set([
	"worker",
	"workers",
	"manager",
	"reviewer",
	"explorer",
	"boss",
	"agent",
	"assistant",
	"helper",
	"dev",
	"devs",
	"developer",
	"docs",
	"doc",
	"fixer",
	"coder",
	"engineer",
	"tester",
	"qa",
	"writer",
	"reader",
	"member",
	"角色",
	"成员",
	"工人",
	"主管",
	"审查",
	"规划",
	"开发",
	"测试",
	"文档",
]);

/** Thrown when a codename is invalid (separate from TeamError: this is a bad argument, not a corrupt file). */
export class CodenameError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CodenameError";
	}
}

/**
 * Validate codename: it must read as "a person's name".
 *
 * Only two hard errors are blocked: role names (docs / worker / fixer …) and empty strings/newlines. Whether a codename such as "Ada" is person-like enough
 * is left to boss's judgment — the prompt already requires it, and code need not pretend to be the referee.
 *
 * C0/C1 control characters are rejected as well: a codename is spliced into terminal text (focus hint, approval dialog, notices),
 * so an ESC/OSC/C1 payload would otherwise be written straight to the terminal (clear the screen, rewrite the window title).
 * Printable unicode (CJK, emoji) stays legal.
 */
export function assertCodename(value: string | undefined, fallback: string): string {
	const raw = (value ?? "").trim();
	if (!raw) return fallback;
	if (/[\r\n\t]/.test(raw)) throw new CodenameError(`codename cannot contain newlines or tabs: ${JSON.stringify(raw)}`);
	// C0 (\u0000-\u001f) and C1 (\u007f-\u009f): DEL is included in the C1 range on purpose.
	if (/[\u0000-\u001f\u007f-\u009f]/.test(raw)) {
		throw new CodenameError(`codename cannot contain control characters (ESC/OSC/C0/C1): ${JSON.stringify(raw)}`);
	}
	const flat = raw.replace(/\s+/g, "");
	if (flat.length > 24) throw new CodenameError(`codename too long (≤24 characters): ${raw}`);
	// Strip trailing digits and common suffixes and compare again: worker1 / docs-bot / fixer_x are role names too.
	const stripped = flat
		.toLowerCase()
		.replace(/[-_ .]?(bot|ai|\d+)$/g, "")
		.replace(/[-_ .]/g, "");
	if (POSITION_WORDS.has(flat.toLowerCase()) || POSITION_WORDS.has(stripped)) {
		throw new CodenameError(
			`codename cannot be a role name (${raw}): give it a human-like name such as "Ada"/"Max"/"Chen" and put the role in role/department.`,
		);
	}
	// A codename becomes the `assignerLabel` of the member's dispatches, and the ledger reads the user-origin labels off that
	// label as "the user dispatched this directly": such a codename would exempt its tasks from the rebind sweep and the settlement
	// guard. The id side is guarded separately in `validateHireMembers` (`assigner` carries the name).
	if (isUserOriginReserved(flat)) {
		throw new CodenameError(
			`codename cannot be a user-origin sender label (${raw}): it would make this member's dispatches look user-direct; pick a human-like name such as "Ada".`,
		);
	}
	return raw;
}

/** Loaded directly by root (convenience function). */
export function teamAt(root: string): { paths: StewardPaths; team: Team } {
	const paths = stewardPaths(root);
	return { paths, team: loadTeam(paths) };
}

/**
 * Read the board body; returns an empty string when the path is occupied by a special file that ordinary reads tolerate, and a visible warning when it exists but cannot be read.
 *
 * `readFileSync(path)` cannot be used directly: a FIFO with no writer blocks synchronously until a writer appears (the board is read every turn, which would hang the whole turn),
 * and a directory yields EISDIR that gets caught into an empty string. So open it manually: on POSIX take an fd with a read-only open carrying `O_NONBLOCK` (FIFOs return immediately too),
 * then `fstat` the actually opened descriptor to check for a regular file — type check and read look at the same inode, leaving no window for "swapped after the check";
 * Windows has no FIFOs and `O_NONBLOCK` does not apply, so a plain open is used.
 *
 * A read failure must not always silently become an empty board: a missing path / FIFO placeholder / dangling symlink is an existing placeholder and still counts as empty without warning;
 * but EACCES/EPERM/EIO and similar "exists yet unreadable" errors from `lstat/open/read` must carry the cause and path back into the body,
 * so both the board tool and status-block injection can see them instead of users believing the board is empty.
 */
type BoardReadResult = { text: string; warning?: string };

function unreadableBoard(file: string, reason: string): BoardReadResult {
	return { text: "", warning: `board exists but is unreadable (${reason}): ${file}` };
}

function readTextIfRegularFile(file: string): BoardReadResult {
	let fd: number | undefined;
	try {
		const entry = lstatSync(file, { throwIfNoEntry: false });
		if (!entry) return { text: "" };
		if (entry.isSymbolicLink()) {
			// A symlink to a regular file is read normally; a dangling symlink stays silently missing; a symlink pointing at a non-regular file must be distinguished from a direct FIFO placeholder and warned about.
			const target = statSync(file, { throwIfNoEntry: false });
			if (!target) return { text: "" };
			if (!target.isFile()) return unreadableBoard(file, "not a regular file");
		} else if (entry.isFIFO()) {
			// A direct FIFO placeholder is the normal empty-board semantics of the read entry (e.g. waiting for a writer) and must not be escalated to a warning.
			return { text: "" };
		} else if (!entry.isFile()) {
			return unreadableBoard(file, "not a regular file");
		}
		fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
		if (!fstatSync(fd).isFile()) return unreadableBoard(file, "not a regular file");
		return { text: readFileSync(fd, "utf8") };
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		// The target being deleted after the type check (including a dangling symlink's target vanishing) still counts as missing; other IO errors must no longer disguise themselves as an empty board.
		if (code === "ENOENT") return { text: "" };
		return unreadableBoard(file, code ?? (error as Error).message);
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function renderBoardRead(result: BoardReadResult): string {
	return result.warning ? result.warning : result.text;
}

/** Cross-process lock file serializing every layered board read-modify-write transaction (root board and all department boards). */
export const BOARD_LOCK_FILE = "boards.sqlite";

/** Run a synchronous board read-modify-write transaction under the cross-process board lock (re-entrant for nested board writes). */
export function withBoardLock<T>(paths: Pick<StewardPaths, "locks">, run: () => T & NotPromise<T>): T {
	return withPathLock<unknown>(paths, BOARD_LOCK_FILE, () => run()) as T;
}

/** Read the shared blackboard; an empty string when it is missing or the path is taken by a FIFO/dangling symlink. */
export function readBoard(paths: StewardPaths): string {
	return renderBoardRead(readTextIfRegularFile(boardFile(paths)));
}

/** Write the shared blackboard (used by boss). */
export function writeBoard(paths: StewardPaths, content: string): string {
	const file = boardFile(paths);
	// Same-directory temporary file + rename: the injected block reads the blackboard every turn, and a truncating write would hand readers half a file.
	// Boards are a persisted state file: every write goes through M13 redaction so credentials never hit disk.
	withBoardLock(paths, () => {
		writeTextAtomic(file, redactCommandSecrets(content));
	});
	return file;
}

/** Read a department board (with structured anomaly warnings, so dissolve snapshots/recall can tell real content from an unreadable warning). */
export function readDepartmentBoardResult(paths: Pick<StewardPaths, "boards">, department: string): BoardReadResult {
	const name = department.trim();
	if (!name) return { text: "" };
	return readTextIfRegularFile(departmentBoardFile(paths, name));
}

/** Read a department board; an empty string when it is missing, the department name is empty, or the path is taken by a FIFO/dangling symlink. */
export function readDepartmentBoard(paths: Pick<StewardPaths, "boards">, department: string): string {
	return renderBoardRead(readDepartmentBoardResult(paths, department));
}

/** Atomically write a department board (used by that department's manager). */
export function writeDepartmentBoard(paths: Pick<StewardPaths, "boards" | "locks">, department: string, content: string): string {
	const file = departmentBoardFile(paths, department);
	withBoardLock(paths, () => {
		writeTextAtomic(file, redactCommandSecrets(content));
	});
	return file;
}

/** Remove a department board file (called when a department is dissolved; silently ignored when it does not exist). */
export function removeDepartmentBoard(paths: Pick<StewardPaths, "boards">, department: string): void {
	const name = department.trim();
	if (!name) return;
	try {
		rmSync(departmentBoardFile(paths, name), { force: true });
	} catch {
		// Ignore the case where it does not exist or was already cleaned up concurrently.
	}
}
