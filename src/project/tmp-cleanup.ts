import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { acquireProjectLock, ProjectBusyError, WORKTREE_LOCK_REGISTRY_FILE, withWorktreeLockRegistry } from "./lock.js";
import { LEGACY_STEWARD_DIR, STEWARD_LOCK_DIR, TEAMS_DIR } from "./paths.js";

/** Default idle threshold: a directory may be cleaned only after 30 minutes without any file change. */
export const DEFAULT_STALE_TMP_MS = 30 * 60 * 1000;
/**
 * Ownership marker file name. The JSON written into the directory is the only proof that it "belongs to this project":
 * relying on the name prefix alone would delete a foreign program's or user's directory that merely happens to be called
 * `steward-unrelated-project`.
 */
export const MANAGED_TMP_MARKER = ".steward-tmp-owner.json";
/** The name prefix is only a cheap scan prefilter; whether something may be cleaned is always decided by the marker file. */
export const MANAGED_TMP_PREFIXES = ["steward-", "pi-steward-"] as const;

const DEFAULT_MAX_DELETE = 200;
const DEFAULT_MAX_DURATION_MS = 100;
const STALE_SCAN_MAX_DEPTH = 4;
const STALE_SCAN_BUDGET = 200;
/** The ownership marker is at most a few dozen bytes of JSON; anything larger is not ours and is never read into memory. */
const MAX_MARKER_BYTES = 4096;

interface TempOwnerMarker {
	version: 1;
	tool: "pi-steward";
	pid: number;
	createdAt: string;
}

export interface SweepStaleTempOptions {
	/** Temp directory root to scan (defaults to the system `tmpdir()`). */
	baseDir?: string;
	/** Milliseconds without changes (including nested files) before a directory counts as stale (default 30 minutes). */
	maxAgeMs?: number;
	/** Override for the current timestamp (tests). */
	now?: number;
	/** Extra excluded paths (always includes `process.cwd()` and its ancestor/descendant protection). */
	exclude?: readonly string[];
	/** Max number of directories removed per sweep (default 200). */
	maxDelete?: number;
	/** Time budget in milliseconds per sweep (default 100ms); the sweep stops once exceeded to avoid blocking the event loop. */
	maxDurationMs?: number;
	/** Directory-name prefixes to consider (default `MANAGED_TMP_PREFIXES`), used only as a prefilter. */
	prefixes?: readonly string[];
}

export interface SweepStaleTempResult {
	removed: string[];
	skippedActive: number;
	skippedLocked: number;
	skippedBudget: number;
	/** Prefix matched but no ownership marker: never cleaned. */
	skippedUnowned: number;
	errors: number;
}

function isExcludedPath(candidate: string, excludedResolved: readonly string[]): boolean {
	const resolved = resolve(candidate);
	for (const ex of excludedResolved) {
		if (resolved === ex || ex.startsWith(`${resolved}${sep}`) || resolved.startsWith(`${ex}${sep}`)) {
			return true;
		}
	}
	return false;
}

/** Write the ownership marker; only marked temp directories are ever swept automatically. */
export function markManagedTempDir(dir: string): void {
	// A relative path would silently create/stamp the directory under process.cwd() instead of /tmp, leaving an
	// unmanaged stray behind and failing to reclaim what the caller created. Require an absolute path explicitly.
	if (!isAbsolute(dir)) throw new Error(`markManagedTempDir requires an absolute path, got: ${dir}`);
	const marker: TempOwnerMarker = {
		version: 1,
		tool: "pi-steward",
		pid: process.pid,
		createdAt: new Date().toISOString(),
	};
	const target = join(dir, MANAGED_TMP_MARKER);
	const tmp = `${target}.tmp`;
	mkdirSync(dir, { recursive: true });
	writeFileSync(tmp, `${JSON.stringify(marker)}\n`, "utf8");
	renameSync(tmp, target);
}

/**
 * Read the **raw bytes** of a valid ownership marker; returns `null` when this is not one of our artifacts.
 *
 * The raw bytes are kept so they can be restored verbatim when `rmSync` fails midway: on some runtimes (Node 22)
 * recursive delete removes the marker first and then hits a 0500 subdirectory with EACCES, leaving the directory
 * without a marker, which the next sweep would treat as an unowned leftover and keep forever. Restoration must write
 * back the original bytes; a marker created by the current process would overwrite `createdAt`/`pid`.
 */
function readManagedMarker(dir: string): string | null {
	const markerPath = join(dir, MANAGED_TMP_MARKER);
	try {
		const st = lstatSync(markerPath);
		if (!st.isFile() || st.size > MAX_MARKER_BYTES) return null;
		const raw = readFileSync(markerPath, "utf8");
		const parsed = JSON.parse(raw) as Partial<TempOwnerMarker>;
		if (parsed.version !== 1 || parsed.tool !== "pi-steward") return null;
		return raw;
	} catch {
		return null;
	}
}

/**
 * After `rmSync` fails midway, silently write the original marker bytes back when the directory still exists but the
 * marker was removed. Do nothing when the marker is still there (some runtimes delete children first and the marker
 * last); every failure is swallowed.
 */
function restoreManagedMarker(dir: string, raw: string): void {
	const target = join(dir, MANAGED_TMP_MARKER);
	try {
		lstatSync(target);
		return;
	} catch (error) {
		// Only restore when the marker is really missing (ENOENT); when the directory itself is inaccessible (EACCES)
		// there is no point in blind writes.
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
	}
	const tmp = `${target}.restore.${process.pid}.tmp`;
	try {
		// Write a temp file then rename, so a half-written marker never remains; content is byte-identical, pid/createdAt untouched.
		writeFileSync(tmp, raw, "utf8");
		renameSync(tmp, target);
	} catch {
		try {
			rmSync(tmp, { force: true });
		} catch {
			// A leftover temp file has no ownership marker, so the next sweep will not delete it either; no need to report.
		}
	}
}

/** Whether the directory has any entry (non-recursive). Used for the conservative check when the scan depth limit is reached. */
function hasAnyEntry(dir: string): boolean {
	try {
		return readdirSync(dir).length > 0;
	} catch {
		return true;
	}
}

/**
 * Recursively check whether the directory or any nested entry changed recently.
 * As soon as any nested file/subdirectory was modified after `cutoffMs`, the budget is exceeded or a permission error
 * occurs, it conservatively returns `false` (keep); when the depth limit is reached and subdirectories remain, deeper
 * writes cannot be ruled out, so the directory is kept as well.
 */
function isDirectoryStale(dir: string, cutoffMs: number): boolean {
	let rootStat: ReturnType<typeof lstatSync>;
	try {
		rootStat = lstatSync(dir);
	} catch {
		return false;
	}
	if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return false;
	if (rootStat.mtimeMs > cutoffMs) return false;

	let remaining = STALE_SCAN_BUDGET;
	const stack: Array<{ path: string; depth: number }> = [{ path: dir, depth: 0 }];
	while (stack.length > 0) {
		const current = stack.pop()!;
		let entries: string[];
		try {
			entries = readdirSync(current.path);
		} catch {
			return false;
		}
		for (const name of entries) {
			if (remaining <= 0) return false;
			remaining -= 1;
			const child = join(current.path, name);
			let st: ReturnType<typeof lstatSync>;
			try {
				st = lstatSync(child);
			} catch {
				return false;
			}
			if (st.mtimeMs > cutoffMs) return false;
			if (st.isDirectory() && !st.isSymbolicLink()) {
				// Stop recursing at the depth limit: while any subdirectory/content remains, recent writes deeper down cannot
				// be disproved → keep.
				if (current.depth + 1 >= STALE_SCAN_MAX_DEPTH) {
					if (hasAnyEntry(child)) return false;
					continue;
				}
				stack.push({ path: child, depth: current.depth + 1 });
			}
		}
	}
	return true;
}

/** Probe the direct `*.sqlite` lock files of one lock directory, never treating the resident registry as a checkout lock. */
function hasActiveStewardLockInDir(lockDir: string): boolean {
	let entries: string[];
	try {
		entries = readdirSync(lockDir);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		// A missing lock directory means no locks; other permission/IO errors are conservatively treated as locked and
		// skip cleanup.
		return code !== "ENOENT";
	}
	for (const name of entries) {
		if (!name.endsWith(".sqlite")) continue;
		// Never treat the resident worktree registry itself as an active checkout lock.
		if (name === WORKTREE_LOCK_REGISTRY_FILE) continue;
		if (isProjectLockHeld(join(lockDir, name))) return true;
	}
	return false;
}

/**
 * Detect whether the directory holds a Steward SQLite file lock held by a live process.
 * Covers both the legacy flat lock directory (`.pi/steward-locks/*.sqlite`) and the current per-team layout
 * (`.pi/steward-locks/teams/<team>/*.sqlite`), ignoring the resident worktree registry at either level.
 */
function hasActiveStewardLock(dir: string): boolean {
	const lockRoot = join(dir, STEWARD_LOCK_DIR);
	if (hasActiveStewardLockInDir(lockRoot)) return true;
	const teamsDir = join(lockRoot, TEAMS_DIR);
	let teamNames: string[];
	try {
		const teamsStat = lstatSync(teamsDir);
		if (teamsStat.isSymbolicLink() || !teamsStat.isDirectory()) return false;
		teamNames = readdirSync(teamsDir);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		// A missing teams directory simply means no per-team locks; other permission/IO errors are conservatively treated
		// as locked and skip cleanup.
		return code !== "ENOENT" && code !== "ENOTDIR";
	}
	for (const teamName of teamNames) {
		const teamDir = join(teamsDir, teamName);
		let teamStat: ReturnType<typeof lstatSync>;
		try {
			teamStat = lstatSync(teamDir);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT" || code === "ENOTDIR") continue;
			return true;
		}
		if (teamStat.isSymbolicLink() || !teamStat.isDirectory()) continue;
		if (hasActiveStewardLockInDir(teamDir)) return true;
	}
	return false;
}

/**
 * Safely defer cleaning idle temp directories:
 * - only real first-level directories (symlinks ignored) carrying this project's ownership marker (`MANAGED_TMP_MARKER`)
 *   are handled; the name prefix is only a prefilter and never proof of ownership (otherwise unrelated same-named
 *   directories would be deleted);
 * - `process.cwd()` and the caller's `exclude` are excluded (including ancestors/descendants);
 * - a directory is deleted only after a deep check finds no writes within the last `maxAgeMs` (default 30 minutes)
 *   (when the scan exceeds the depth limit, "cannot confirm" means keep) and no active lock in `.pi/steward-locks/`
 *   (legacy flat `*.sqlite` or current `teams/<team>/*.sqlite`);
 * - bounded by count and time budgets; exceptions are never thrown outward.
 */
export function sweepStaleTempDirs(options: SweepStaleTempOptions = {}): SweepStaleTempResult {
	const result: SweepStaleTempResult = {
		removed: [],
		skippedActive: 0,
		skippedLocked: 0,
		skippedBudget: 0,
		skippedUnowned: 0,
		errors: 0,
	};

	const baseDir = resolve(options.baseDir ?? tmpdir());
	const now = options.now ?? Date.now();
	const maxAgeMs = Math.max(0, options.maxAgeMs ?? DEFAULT_STALE_TMP_MS);
	const cutoffMs = now - maxAgeMs;
	const maxDelete = Math.max(0, options.maxDelete ?? DEFAULT_MAX_DELETE);
	const maxDurationMs = Math.max(0, options.maxDurationMs ?? DEFAULT_MAX_DURATION_MS);
	const prefixes = options.prefixes ?? MANAGED_TMP_PREFIXES;
	const excludedResolved = [process.cwd(), ...(options.exclude ?? [])]
		.filter((item): item is string => typeof item === "string" && item.length > 0)
		.map((item) => resolve(item));

	let entries: string[];
	try {
		entries = readdirSync(baseDir);
	} catch {
		return result;
	}

	const startedAt = performance.now();
	for (const name of entries) {
		if (!prefixes.some((prefix) => name.startsWith(prefix))) continue;
		const fullPath = join(baseDir, name);

		if (isExcludedPath(fullPath, excludedResolved)) {
			result.skippedActive += 1;
			continue;
		}

		let st: ReturnType<typeof lstatSync>;
		try {
			st = lstatSync(fullPath);
		} catch {
			result.errors += 1;
			continue;
		}
		if (st.isSymbolicLink() || !st.isDirectory()) continue;

		// Budget before reading the marker: however many same-prefixed directories exist, ownership checks must not spend
		// more IO than the budget allows.
		if (result.removed.length >= maxDelete || performance.now() - startedAt >= maxDurationMs) {
			result.skippedBudget += 1;
			break;
		}

		// The ownership marker is a hard gate: without it this is not one of our temp artifacts, never delete.
		// Keep the raw bytes as well: they are needed to restore the marker verbatim if deletion fails midway.
		const markerBytes = readManagedMarker(fullPath);
		if (markerBytes === null) {
			result.skippedUnowned += 1;
			continue;
		}

		if (!isDirectoryStale(fullPath, cutoffMs)) {
			result.skippedActive += 1;
			continue;
		}

		if (hasActiveStewardLock(fullPath)) {
			result.skippedLocked += 1;
			continue;
		}

		if (result.removed.length >= maxDelete || performance.now() - startedAt >= maxDurationMs) {
			result.skippedBudget += 1;
			break;
		}

		try {
			rmSync(fullPath, { recursive: true, force: true });
			result.removed.push(fullPath);
		} catch {
			result.errors += 1;
			// Recursive delete may remove the marker first and then hit a 0500 subdirectory with EACCES (observed on Node
			// 22): the directory remains without a marker and the next sweep would misread it as an unowned leftover that
			// stays forever. Restore the marker verbatim.
			restoreManagedMarker(fullPath, markerBytes);
		}
	}

	return result;
}

/** Default TTL for stale entries in the project `.pi/steward/tmp/`: 24 hours. */
export const DEFAULT_PROJECT_TMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Fallback size cap for the project `.pi/steward/tmp/`: 200 MiB. */
export const DEFAULT_PROJECT_TMP_MAX_BYTES = 200 * 1024 * 1024;
/** Active-protection window during size eviction: entries changed within the last hour are never evicted early. */
export const DEFAULT_PROJECT_TMP_ACTIVE_PROTECT_MS = 60 * 60 * 1000;

const PROJECT_TMP_SCAN_MAX_DEPTH = 6;
const PROJECT_TMP_SCAN_NODE_BUDGET = 500;
/**
 * Resident global locks (`state.sqlite` / `worktree-locks.sqlite` / `task-history.sqlite` / `metrics.sqlite`) guard the whole team
 * rather than one entry, so they must never protect (or block) an unrelated temp entry.
 */
const RESIDENT_PROJECT_LOCKS = new Set(["state.sqlite", "worktree-locks.sqlite", "task-history.sqlite", "metrics.sqlite"]);
/**
 * Resident locks whose name varies per resource but still guards team-wide state: `session-<sha256(sessionId)>.sqlite` (foreground
 * session takeover, keyed by a digest no temp entry name can legitimately carry) and `notes-<basename>.sqlite` (handover notes for
 * `notes/<name>.md`, see `notesLockName`; the file lives under the team directory, never under `tmp/`). Neither can name a temp
 * entry, so both must stay out of the per-resource prefixes below instead of shielding one by accident.
 */
const RESIDENT_PROJECT_LOCK_PREFIXES = ["session-", "notes-"] as const;
/** Known per-resource lock name prefixes; whatever remains in front of `.sqlite` identifies the locked resource. */
const PROJECT_LOCK_PREFIXES = ["worktree-git-", "worktree-"] as const;
/** Shorter identities cannot be related to an entry name without matching everything (false protection). */
const PROJECT_LOCK_MIN_IDENTITY = 4;

export interface SweepProjectTmpOptions {
	/** Entries not changed for this many milliseconds are removed by TTL (default 24 hours). */
	maxAgeMs?: number;
	/** When remaining usage exceeds this byte count, evict entries older than the active-protection window by oldest mtime (default 200 MiB; 0 disables size eviction). */
	maxBytes?: number;
	/** Active-protection window during size eviction (default 1 hour). */
	activeProtectMs?: number;
	/** Override for the current timestamp (tests). */
	now?: number;
	/** Max entries removed per sweep (default 200). */
	maxDelete?: number;
	/** Time budget in milliseconds per sweep (default 100ms). */
	maxDurationMs?: number;
	/** Explicit Steward lock root directory (e.g. `<projectRoot>/.pi/steward-locks`); overrides path-based detection. */
	lockRoot?: string;
}

export interface SweepProjectTmpResult {
	removed: string[];
	freedBytes: number;
	skippedActive: number;
	/** Entries kept because a live per-resource Steward lock names them (TTL and size-eviction branches alike). */
	skippedLocked: number;
	skippedBudget: number;
	errors: number;
}

interface ProjectTmpEntryMeta {
	path: string;
	latestMtimeMs: number;
	bytes: number;
	/** Whether the entry itself is a directory (only then can it hold its own `.pi/steward-locks/` locks). */
	isDirectory: boolean;
	/**
	 * Whether every descendant was inspected. A scan cut short by the node budget or the depth limit cannot prove the entry
	 * is stale (the unseen tail may hold a fresh file), so such an entry is never deleted.
	 */
	scanComplete: boolean;
}

/** Identity of a per-resource lock (`worktree-<id>.sqlite` → `<id>`); `undefined` for non-locks and resident global locks. */
function projectLockIdentity(lockName: string): string | undefined {
	if (!lockName.endsWith(".sqlite") || RESIDENT_PROJECT_LOCKS.has(lockName)) return undefined;
	if (RESIDENT_PROJECT_LOCK_PREFIXES.some((prefix) => lockName.startsWith(prefix))) return undefined;
	let identity = lockName.slice(0, -".sqlite".length);
	for (const prefix of PROJECT_LOCK_PREFIXES) {
		if (identity.startsWith(prefix)) {
			identity = identity.slice(prefix.length);
			break;
		}
	}
	return identity.length >= PROJECT_LOCK_MIN_IDENTITY ? identity.toLowerCase() : undefined;
}

/** Whether a temp entry name identifies the same resource as a lock identity (equal or containing the lock identity). */
function entryMatchesLockIdentity(entryName: string, identity: string): boolean {
	const name = entryName.toLowerCase();
	// `steward-verify-t-2026...` style names embed the task id, so containment (not only a prefix) counts as the same resource;
	// do not match `identity.startsWith(name)`, which would shield an unrelated short entry like `work` under `worktree-workflow-...`.
	return name.length >= PROJECT_LOCK_MIN_IDENTITY && (name === identity || name.includes(identity));
}

/** Whether a lock file is a per-worktree checkout lock serialized by `worktree-locks.sqlite`. */
function isWorktreeLockFile(lockName: string): boolean {
	return /^worktree-(?:git-)?.*\.sqlite$/.test(lockName) && lockName !== "worktree-locks.sqlite";
}

/** Probe a single already-existing lock file without resurrecting unlinked paths or bypassing `worktree-locks.sqlite`. */
function probeExistingLockHeld(lockPath: string): boolean {
	try {
		acquireProjectLock(lockPath, "exclusive")();
		return false;
	} catch (error) {
		if (error instanceof ProjectBusyError) return true;
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		// Permission/IO/SQLite trouble: conservatively treat the lock as held and keep the entry.
		return true;
	}
}

/** Whether a live process (including another connection of this process) holds this lock file. */
function isProjectLockHeld(lockPath: string): boolean {
	if (!existsSync(lockPath)) return false;
	if (isWorktreeLockFile(basename(lockPath))) {
		// Serialize with `acquireWorktreeLock` and `removeHeldLockFile` via `worktree-locks.sqlite`, so an unlinked lock
		// file is never reopened as 0 bytes and concurrent `shared` zero-timeout acquisitions wait for the registry mutex
		// instead of colliding with our exclusive probe.
		try {
			return withWorktreeLockRegistry(lockPath, () => {
				if (!existsSync(lockPath)) return false;
				return probeExistingLockHeld(lockPath);
			});
		} catch (error) {
			if (error instanceof ProjectBusyError) return true;
			return true;
		}
	}
	return probeExistingLockHeld(lockPath);
}

/**
 * Derive `<projectRoot>/.pi/steward-locks` from either `.pi/steward/tmp` (3 levels up) or legacy `.steward/tmp`
 * (2 levels up). Returns `undefined` for non-Steward directories so we never climb into a parent project's locks.
 */
function resolveProjectLockRoot(tmpDir: string): string | undefined {
	const normalized = resolve(tmpDir);
	if (basename(normalized) !== "tmp") return undefined;
	const stewardBase = dirname(normalized);
	const baseName = basename(stewardBase);
	if (baseName === LEGACY_STEWARD_DIR) {
		return join(dirname(stewardBase), STEWARD_LOCK_DIR);
	}
	if (baseName === "steward" && basename(dirname(stewardBase)) === ".pi") {
		return join(dirname(dirname(stewardBase)), STEWARD_LOCK_DIR);
	}
	return undefined;
}

/**
 * Collect the identities of every per-resource lock a live process holds in the project lock tree (`options.lockRoot` or
 * derived from `.pi/steward/tmp` / legacy `.steward/tmp`, scanning `*.sqlite` at the root and up to `teams/<name>/*.sqlite`).
 */
function activeProjectLockIdentities(tmpDir: string, explicitLockRoot?: string): Set<string> {
	const identities = new Set<string>();
	const lockRoot = explicitLockRoot ? resolve(explicitLockRoot) : resolveProjectLockRoot(tmpDir);
	if (!lockRoot) return identities;
	const walk = (dir: string, depth: number): void => {
		let names: string[];
		try {
			names = readdirSync(dir);
		} catch {
			return;
		}
		for (const name of names) {
			const full = join(dir, name);
			let st: ReturnType<typeof lstatSync>;
			try {
				st = lstatSync(full);
			} catch {
				continue;
			}
			if (st.isSymbolicLink()) continue;
			if (st.isDirectory()) {
				if (depth < 2) walk(full, depth + 1);
				continue;
			}
			if (!st.isFile()) continue;
			const identity = projectLockIdentity(name);
			if (identity !== undefined && isProjectLockHeld(full)) identities.add(identity);
		}
	};
	walk(lockRoot, 0);
	return identities;
}

function inspectProjectTmpEntry(entryPath: string): ProjectTmpEntryMeta | undefined {
	let rootStat: ReturnType<typeof lstatSync>;
	try {
		rootStat = lstatSync(entryPath);
	} catch {
		return undefined;
	}
	if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
		return {
			path: entryPath,
			latestMtimeMs: rootStat.mtimeMs,
			bytes: rootStat.isSymbolicLink() ? 0 : Math.max(0, rootStat.size),
			isDirectory: false,
			scanComplete: true,
		};
	}

	let latestMtimeMs = rootStat.mtimeMs;
	let bytes = 0;
	let scanned = 0;
	let scanComplete = true;
	const stack: Array<{ dir: string; depth: number }> = [{ dir: entryPath, depth: 0 }];
	while (stack.length > 0) {
		const current = stack.pop()!;
		let names: string[];
		try {
			names = readdirSync(current.dir);
		} catch {
			// When the directory is unreadable, conservatively treat it as active to avoid deleting it by mistake. The
			// subtree was not inspected either (EACCES, ESTALE, EIO), so the entry is kept as an incomplete scan and retried.
			latestMtimeMs = Number.POSITIVE_INFINITY;
			scanComplete = false;
			continue;
		}
		for (const name of names) {
			scanned += 1;
			if (scanned > PROJECT_TMP_SCAN_NODE_BUDGET) {
				// Do not dig further into a huge subtree; estimate from the latest observed mtime and the accumulated size.
				// The estimate is only a lower bound, so the entry stays protected instead of being deleted as stale.
				return { path: entryPath, latestMtimeMs, bytes, isDirectory: true, scanComplete: false };
			}
			const child = join(current.dir, name);
			let st: ReturnType<typeof lstatSync>;
			try {
				st = lstatSync(child);
			} catch {
				// A failed child stat (EACCES, ESTALE, EIO) hides a file we cannot judge: its mtime and size are unknown, so the
				// subtree is not fully inspected and the entry must be kept and re-inspected instead of deleted on a partial view.
				scanComplete = false;
				continue;
			}
			if (st.mtimeMs > latestMtimeMs) latestMtimeMs = st.mtimeMs;
			if (st.isSymbolicLink()) continue;
			if (st.isDirectory()) {
				if (current.depth < PROJECT_TMP_SCAN_MAX_DEPTH) {
					stack.push({ dir: child, depth: current.depth + 1 });
				} else {
					// Beyond the depth limit the subtree is never inspected: a fresh file down there would stay invisible.
					scanComplete = false;
				}
			} else {
				bytes += Math.max(0, st.size);
			}
		}
	}
	return { path: entryPath, latestMtimeMs, bytes, isDirectory: true, scanComplete };
}

/**
 * Background sweep of the project-shared temp directory `.pi/steward/tmp/`:
 * 1. first delete first-level files/subdirectories idle beyond the TTL (default 24h, checking the latest nested mtime
 *    recursively, never deleting in-use logs by mistake); an entry is never TTL-swept or size-evicted while a live
 *    per-resource lock names it (a long-running member whose early artifacts went untouched for over 24h);
 * 2. when the remaining size is still over the cap (default 200 MiB), evict entries older than the active-protection
 *    window (default 1h) by oldest mtime; locked entries are skipped by both branches and counted into `skippedLocked`;
 * 3. an entry whose subtree the scan could not inspect in full (node budget, depth limit, or a failed `readdir`/`lstat` on
 *    a child, e.g. EACCES/ESTALE/EIO) is kept by both branches: its accumulated mtime/bytes are only a lower bound, so
 *    "stale" cannot be proven and deletion could drop fresh files; such an entry is counted into `skippedActive` exactly
 *    once even when both branches protect it, and it is re-inspected on the next sweep;
 * 4. `lstat` never follows symlinks, and the sweep is guarded by entry-count and 100ms time budgets.
 */
export function sweepProjectTmpDir(tmpDir: string, options: SweepProjectTmpOptions = {}): SweepProjectTmpResult {
	const result: SweepProjectTmpResult = {
		removed: [],
		freedBytes: 0,
		skippedActive: 0,
		skippedLocked: 0,
		skippedBudget: 0,
		errors: 0,
	};
	let dirStat: ReturnType<typeof lstatSync>;
	try {
		dirStat = lstatSync(tmpDir);
	} catch {
		return result;
	}
	if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return result;

	const now = options.now ?? Date.now();
	const maxAgeMs = Math.max(0, options.maxAgeMs ?? DEFAULT_PROJECT_TMP_MAX_AGE_MS);
	const maxBytes = Math.max(0, options.maxBytes ?? DEFAULT_PROJECT_TMP_MAX_BYTES);
	const activeProtectMs = Math.max(0, options.activeProtectMs ?? DEFAULT_PROJECT_TMP_ACTIVE_PROTECT_MS);
	const maxDelete = Math.max(0, options.maxDelete ?? DEFAULT_MAX_DELETE);
	const maxDurationMs = Math.max(1, options.maxDurationMs ?? DEFAULT_MAX_DURATION_MS);
	const ttlCutoff = now - maxAgeMs;
	const protectCutoff = now - activeProtectMs;
	const startedAt = performance.now();

	let names: string[];
	try {
		names = readdirSync(tmpDir);
	} catch {
		result.errors += 1;
		return result;
	}

	const survivors: Array<ProjectTmpEntryMeta & { locked: boolean }> = [];
	// Live per-resource locks are probed once per sweep (never once per entry), and resident global locks are excluded by
	// `projectLockIdentity`, so a busy `state.sqlite` can never block cleanup of an unrelated expired entry.
	const lockIdentities = names.length > 0 ? activeProjectLockIdentities(tmpDir, options.lockRoot) : new Set<string>();
	/** Paths already counted into `skippedLocked` (the TTL and size-eviction branches never count the same entry twice). */
	/** Paths already counted into `skippedLocked` (the TTL and size-eviction branches never count the same entry twice). */
	const lockedCounted = new Set<string>();
	/** Paths already counted into `skippedActive` because their scan was incomplete (both branches must count each one once). */
	const incompleteCounted = new Set<string>();
	/** Count an unprovable (incomplete-scan) entry as active exactly once, whichever branch protects it. */
	const countIncomplete = (entryPath: string): void => {
		if (incompleteCounted.has(entryPath)) return;
		incompleteCounted.add(entryPath);
		result.skippedActive += 1;
	};
	const isEntryLocked = (fullPath: string, name: string, meta: ProjectTmpEntryMeta): boolean =>
		// Only a directory can carry its own `.pi/steward-locks/` locks (a file path would make that probe see ENOTDIR
		// and report every stale file as locked).
		(meta.isDirectory && hasActiveStewardLock(fullPath)) ||
		[...lockIdentities].some((identity) => entryMatchesLockIdentity(name, identity));
	const budgetHit = (): boolean =>
		result.removed.length >= maxDelete || performance.now() - startedAt >= maxDurationMs;

	for (const name of names) {
		if (budgetHit()) {
			result.skippedBudget += 1;
			break;
		}
		const fullPath = join(tmpDir, name);
		const meta = inspectProjectTmpEntry(fullPath);
		if (!meta) {
			result.errors += 1;
			continue;
		}
		const locked = isEntryLocked(fullPath, name, meta);
		if (!meta.scanComplete) {
			// A truncated scan cannot prove the entry is stale, so it is never TTL-swept or size-evicted (both branches only
			// delete entries they saw in full). The entry is re-inspected on the next sweep.
			countIncomplete(meta.path);
			survivors.push({ ...meta, locked });
			continue;
		}
		if (meta.latestMtimeMs <= ttlCutoff) {
			if (locked) {
				// Counted once here; the size-eviction branch below only adds entries it skips on its own.
				result.skippedLocked += 1;
				lockedCounted.add(meta.path);
				survivors.push({ ...meta, locked: true });
				continue;
			}
			try {
				rmSync(fullPath, { recursive: true, force: true });
				result.removed.push(fullPath);
				result.freedBytes += meta.bytes;
			} catch {
				result.errors += 1;
			}
			continue;
		}
		survivors.push({ ...meta, locked });
	}

	if (maxBytes > 0) {
		let totalBytes = survivors.reduce((sum, item) => sum + item.bytes, 0);
		if (totalBytes > maxBytes) {
			survivors.sort((a, b) => a.latestMtimeMs - b.latestMtimeMs);
			for (const item of survivors) {
				if (totalBytes <= maxBytes) break;
				// Never evict a locked entry; the capacity branch counts each one exactly once itself.
				if (item.locked) {
					if (!lockedCounted.has(item.path)) {
						lockedCounted.add(item.path);
						result.skippedLocked += 1;
					}
					continue;
				}
				if (!item.scanComplete) {
					// Same rule as the TTL branch: an incomplete scan is a lower bound on age and size, never a deletion proof.
					countIncomplete(item.path);
					continue;
				}
				if (item.latestMtimeMs > protectCutoff) {
					result.skippedActive += 1;
					continue;
				}
				if (budgetHit()) {
					result.skippedBudget += 1;
					break;
				}
				try {
					rmSync(item.path, { recursive: true, force: true });
					result.removed.push(item.path);
					result.freedBytes += item.bytes;
					totalBytes -= item.bytes;
				} catch {
					result.errors += 1;
				}
			}
		}
	}
	// Only entries actually retained due to a live lock (`lockedCounted`) are reported via `skippedLocked`; fresh entries
	// that happened to carry a lock identity still count under `skippedActive`.
	result.skippedActive = Math.max(
		result.skippedActive,
		survivors.filter((item) => !lockedCounted.has(item.path) && !result.removed.includes(item.path)).length,
	);
	return result;
}

/** Manually empty all entries in the project-shared temp directory `.pi/steward/tmp/` (keeps the empty `tmp/` directory itself, never follows symlinks). Lock protection is deliberately absent: this is the user's explicit destructive `/steward clear --tmp`, unlike the silent background sweep. */
export function clearProjectTmpDir(tmpDir: string): { removed: string[]; freedBytes: number; errors: number } {
	const out = { removed: [] as string[], freedBytes: 0, errors: 0 };
	let dirStat: ReturnType<typeof lstatSync>;
	try {
		dirStat = lstatSync(tmpDir);
	} catch {
		return out;
	}
	if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return out;
	let names: string[];
	try {
		names = readdirSync(tmpDir);
	} catch {
		out.errors += 1;
		return out;
	}
	for (const name of names) {
		const fullPath = join(tmpDir, name);
		const meta = inspectProjectTmpEntry(fullPath);
		try {
			rmSync(fullPath, { recursive: true, force: true });
			out.removed.push(fullPath);
			out.freedBytes += meta?.bytes ?? 0;
		} catch {
			out.errors += 1;
		}
	}
	return out;
}
