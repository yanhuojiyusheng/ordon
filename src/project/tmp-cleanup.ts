import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { acquireProjectLock } from "./lock.js";
import { STEWARD_LOCK_DIR } from "./paths.js";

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

/** Detect whether the directory holds a steward SQLite file lock held by a live process. */
function hasActiveStewardLock(dir: string): boolean {
	const lockDir = join(dir, STEWARD_LOCK_DIR);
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
		const lockPath = join(lockDir, name);
		try {
			const release = acquireProjectLock(lockPath, "exclusive");
			release();
		} catch {
			return true;
		}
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
 *   (when the scan exceeds the depth limit, "cannot confirm" means keep) and no active `.pi/steward-locks/*.sqlite` lock;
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
}

export interface SweepProjectTmpResult {
	removed: string[];
	freedBytes: number;
	skippedActive: number;
	skippedBudget: number;
	errors: number;
}

interface ProjectTmpEntryMeta {
	path: string;
	latestMtimeMs: number;
	bytes: number;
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
		};
	}

	let latestMtimeMs = rootStat.mtimeMs;
	let bytes = 0;
	let scanned = 0;
	const stack: Array<{ dir: string; depth: number }> = [{ dir: entryPath, depth: 0 }];
	while (stack.length > 0) {
		const current = stack.pop()!;
		let names: string[];
		try {
			names = readdirSync(current.dir);
		} catch {
			// When the directory is unreadable, conservatively treat it as active to avoid deleting it by mistake.
			latestMtimeMs = Number.POSITIVE_INFINITY;
			continue;
		}
		for (const name of names) {
			scanned += 1;
			if (scanned > PROJECT_TMP_SCAN_NODE_BUDGET) {
				// Do not dig further into a huge subtree; estimate from the latest observed mtime and the accumulated size.
				return { path: entryPath, latestMtimeMs, bytes };
			}
			const child = join(current.dir, name);
			let st: ReturnType<typeof lstatSync>;
			try {
				st = lstatSync(child);
			} catch {
				continue;
			}
			if (st.mtimeMs > latestMtimeMs) latestMtimeMs = st.mtimeMs;
			if (st.isSymbolicLink()) continue;
			if (st.isDirectory()) {
				if (current.depth < PROJECT_TMP_SCAN_MAX_DEPTH) {
					stack.push({ dir: child, depth: current.depth + 1 });
				}
			} else {
				bytes += Math.max(0, st.size);
			}
		}
	}
	return { path: entryPath, latestMtimeMs, bytes };
}

/**
 * Background sweep of the project-shared temp directory `.pi/steward/tmp/`:
 * 1. first delete first-level files/subdirectories idle beyond the TTL (default 24h, checking the latest nested mtime
 *    recursively, never deleting in-use logs by mistake);
 * 2. when the remaining size is still over the cap (default 200 MiB), evict entries older than the active-protection
 *    window (default 1h) by oldest mtime;
 * 3. `lstat` never follows symlinks, and the sweep is guarded by entry-count and 100ms time budgets.
 */
export function sweepProjectTmpDir(tmpDir: string, options: SweepProjectTmpOptions = {}): SweepProjectTmpResult {
	const result: SweepProjectTmpResult = {
		removed: [],
		freedBytes: 0,
		skippedActive: 0,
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

	const survivors: ProjectTmpEntryMeta[] = [];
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
		if (meta.latestMtimeMs <= ttlCutoff) {
			try {
				rmSync(fullPath, { recursive: true, force: true });
				result.removed.push(fullPath);
				result.freedBytes += meta.bytes;
			} catch {
				result.errors += 1;
			}
		} else {
			survivors.push(meta);
		}
	}

	if (maxBytes > 0) {
		let totalBytes = survivors.reduce((sum, item) => sum + item.bytes, 0);
		if (totalBytes > maxBytes) {
			survivors.sort((a, b) => a.latestMtimeMs - b.latestMtimeMs);
			for (const item of survivors) {
				if (totalBytes <= maxBytes) break;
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
	result.skippedActive = Math.max(
		result.skippedActive,
		survivors.filter((item) => !result.removed.includes(item.path)).length,
	);
	return result;
}

/** Manually empty all entries in the project-shared temp directory `.pi/steward/tmp/` (keeps the empty `tmp/` directory itself, never follows symlinks). */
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
