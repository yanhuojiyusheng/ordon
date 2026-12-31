import { mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { OrdonPaths } from "./paths.js";

export class ProjectBusyError extends Error {
	constructor(path: string) {
		super(`Another Ordon process is using ${path}; try again shortly.`);
	}
}

/**
 * The lock path itself is unusable (lock directory cannot be created, the lock path is occupied by a non-directory file,
 * the lock file is read-only / on a read-only mount): strictly distinct from "another process holds the lock" — this
 * kind of failure never clears up by waiting, so it must surface a readable handling hint instead of dumping SQLite's
 * `unable to open database file` / `attempt to write a readonly database` at the user.
 */
export class LockUnavailableError extends Error {
	constructor(path: string, detail: string) {
		super(`Cannot use the Ordon state lock file (${path}): ${detail}. Make sure the path exists and is writable, or switch to a writable directory.`);
		this.name = "LockUnavailableError";
	}
}

/**
 * Map "lock path unusable" exceptions to a readable error; return `undefined` when unrecognized and let the caller
 * pass it through — unknown failures are never masked, and lock contention (errcode 5/6) still maps to
 * `ProjectBusyError` as before.
 *
 * Filesystem codes come from `mkdirSync` and opening the lock file itself: ENOENT (lock directory or its symlink target
 * gone), EEXIST (lock path occupied by a non-directory file / wrong type; some platforms report EEXIST), ENOTDIR (an
 * intermediate parent is not a directory), EACCES/EPERM/EROFS (no permission or read-only mount). On the SQLite side
 * only the primary code (low 8 bits) counts: 8 = SQLITE_READONLY (opened but cannot write, e.g. lock file 0444),
 * 14 = SQLITE_CANTOPEN (directory not writable / path not a regular file).
 */
export function describeLockUnavailable(path: string, error: unknown): LockUnavailableError | undefined {
	const code = (error as { code?: unknown }).code;
	if (typeof code === "string") {
		switch (code) {
			case "ENOENT":
				return new LockUnavailableError(path, "lock directory or lock file is missing (ENOENT; the symlink target it points to may have been deleted)");
			case "EEXIST":
				return new LockUnavailableError(path, "lock path is occupied by a non-directory file or has the wrong type (EEXIST)");
			case "ENOTDIR":
				return new LockUnavailableError(path, "a parent directory of the lock path is not a directory (ENOTDIR)");
			case "EACCES":
			case "EPERM":
			case "EROFS":
				return new LockUnavailableError(path, `lock directory is not writable or not permitted (${code})`);
			default:
				break;
		}
	}
	const errcode = (error as { errcode?: unknown }).errcode;
	if (typeof errcode === "number") {
		switch (errcode & 0xff) {
			case 8:
				return new LockUnavailableError(path, "lock file is read-only; no write permission (SQLITE_READONLY)");
			case 14:
				return new LockUnavailableError(path, "cannot open the lock file (SQLITE_CANTOPEN: usually the lock directory is not writable or not permitted, or the lock path is not a regular file)");
			default:
				break;
		}
	}
	return undefined;
}

/**
 * SQLite file locks are released by the OS when the process exits. The lock file itself must be kept.
 *
 * `timeoutMs` is the busy timeout: 0 (the default) reports `ProjectBusyError` immediately on contention; callers that
 * need to "wait for the other side to yield" (e.g. a timeline append waiting for the startup-compaction rename to
 * finish) pass a positive value.
 */
export function acquireProjectLock(path: string, mode: "shared" | "exclusive", timeoutMs = 0): () => void {
	if (!Number.isInteger(timeoutMs) || timeoutMs < 0) throw new RangeError(`busy timeout must be a non-negative integer in milliseconds: ${timeoutMs}`);
	let db: DatabaseSync;
	try {
		mkdirSync(dirname(path), { recursive: true });
		db = new DatabaseSync(path);
	} catch (error) {
		// Creating the directory and opening the lock file can also hit filesystem codes first (ENOENT/EEXIST/ENOTDIR…):
		// these must be reported separately from lock contention.
		throw describeLockUnavailable(path, error) ?? (error instanceof Error ? error : new Error(String(error)));
	}
	try {
		// `new DatabaseSync(path, { timeout })` is a Node 24 option, while engines still declares >=22.19.0; on Node 22 it
		// would be silently ignored (no waiting), so we always use SQLite's own PRAGMA, which behaves the same across
		// versions. The PRAGMA is given an explicit value (including 0): the default non-blocking semantics are ours, not
		// whatever each version's constructor happens to do.
		db.exec(`PRAGMA busy_timeout = ${timeoutMs}`);
		if (mode === "exclusive") db.exec("BEGIN EXCLUSIVE");
		else db.exec("BEGIN; SELECT name FROM sqlite_master LIMIT 1");
	} catch (error) {
		db.close();
		const code = (error as { errcode?: number }).errcode;
		if (code !== undefined && ((code & 0xff) === 5 || (code & 0xff) === 6)) throw new ProjectBusyError(path);
		// Opened fine but cannot write (lock file 0444 / read-only mount): `BEGIN EXCLUSIVE` throws SQLITE_READONLY(8),
		// which must also become a readable message; `attempt to write a readonly database` is never handed to the user.
		throw describeLockUnavailable(path, error) ?? error;
	}
	return () => db.close();
}

const STATE_LOCK_FILE = "state.sqlite";
/** Fixed always-present worktree lock registry file (never deleted), serializing the opening and reclamation of every `worktree-*.sqlite` and eliminating the POSIX unlink double-inode race. */
export const WORKTREE_LOCK_REGISTRY_FILE = "worktree-locks.sqlite";
/** Default short wait (ms) for `withStateLock` / `withPathLock`: absorbs transient cross-process collisions while keeping long-held-lock negative tests failing fast. */
const STATE_LOCK_TIMEOUT_MS = 500;
const WORKTREE_REGISTRY_TIMEOUT_MS = 1_000;

/**
 * Re-entrancy is keyed by the **full lock path**: lock files are independent of business state, so side-pass locks such
 * as the task history reuse this same table, while different lock paths do not affect each other (each contends on its
 * own sqlite file).
 */
const heldPathLocks = new Set<string>();

/**
 * A value carrying a callable `then`: branded `PromiseLike`s plus plain thenables (an `async` result widened by a union is the
 * case a key-set check misses). Shape-based on purpose: `"then" extends keyof T` also matches `Record<string, unknown>`
 * (every string is a key), while an `unknown`-typed property is not assignable to a function type.
 */
type ShapeThenable = PromiseLike<unknown> | { then: (...args: never[]) => unknown };

/** Whether **any** union constituent is thenable: `keyof` intersects the constituents' keys, so the check must distribute. */
type IsThenable<T> = T extends unknown ? (T extends ShapeThenable ? true : false) : never;

/** `any` widens every key set (`keyof any` contains `"then"`), so it needs its own guard before the thenable check. */
type IsAny<T> = 0 extends 1 & T ? true : false;

/**
 * Reject thenables: an async callback here should be a compile error, not a runtime early unlock.
 *
 * Detects thenability per union constituent, so `number | Promise<number>` and `void | Promise<void>` collapse to `never`
 * as well; a thenable hidden inside a union is exactly how an async callback slipped past the plain key-set check.
 *
 * Exported so transaction wrappers that forward a callback into `withStateLock` (e.g. `TaskStore.mutate`) can carry
 * the same constraint instead of narrowing the in-lock result to `unknown` and casting it back.
 */
export type NotPromise<T> = true extends IsAny<T> ? unknown : true extends IsThenable<T> ? never : unknown;

/** Default wait for `withFileLock`: compacting a lock takes only a few synchronous syscalls, so 5s is plenty and will not stall the main flow too long. */
const FILE_LOCK_TIMEOUT_MS = 5_000;

/** Contention marker: only `tryFileLock` passes `busy`; when it receives it, a contention exception becomes "busy right now". */
const LOCK_BUSY = Symbol("lock-busy");

/**
 * Take/release one lock file (re-entrancy table above); the generic itself is not constrained by `NotPromise` (the
 * public helpers add it to their own `run` parameter), so the three public helpers can reuse it.
 *
 * When `busy` is set, lock contention does not throw `ProjectBusyError` but returns the marker, leaving the caller to
 * decide.
 */
/** Canonicalize a lock path by resolving symlinks up to the nearest existing ancestor so re-entrancy matches across symlink aliases (e.g. macOS `/var` vs `/private/var`). */
function canonicalLockKey(target: string): string {
	const abs = resolve(target);
	try {
		return realpathSync.native(abs);
	} catch {
		const suffix: string[] = [];
		let cur = abs;
		for (;;) {
			const parent = dirname(cur);
			if (parent === cur) return abs;
			suffix.unshift(basename(cur));
			cur = parent;
			try {
				return join(realpathSync.native(cur), ...suffix);
			} catch {
				// Keep walking up until an existing ancestor is found.
			}
		}
	}
}

function lockPathOnce<T>(path: string, run: () => T, busy?: undefined, timeoutMs?: number): T;
function lockPathOnce<T>(path: string, run: () => T, busy: typeof LOCK_BUSY, timeoutMs?: number): T | typeof LOCK_BUSY;
function lockPathOnce<T>(path: string, run: () => T, busy?: typeof LOCK_BUSY, timeoutMs = 0): T | typeof LOCK_BUSY {
	const key = canonicalLockKey(path);
	if (heldPathLocks.has(key)) return run();
	let release: () => void;
	try {
		release = acquireProjectLock(path, "exclusive", timeoutMs);
	} catch (error) {
		if (busy === LOCK_BUSY && error instanceof ProjectBusyError) return LOCK_BUSY;
		throw error;
	}
	heldPathLocks.add(key);
	try {
		return run();
	} finally {
		heldPathLocks.delete(key);
		release();
	}
}

/**
 * Synchronous short lock on an arbitrary lock file (`paths.locks/<lockFileName>`), with the same hold scope as
 * `withStateLock`.
 *
 * Lock files are distinguished by name: a caller takes only the lock its own data needs, not mutually exclusive with the
 * main `state.sqlite`, so side-pass writes never serialize their disk latency into the main chain. Re-entrant on the
 * same path.
 */
export function withPathLock<T>(
	paths: Pick<OrdonPaths, "locks">,
	lockFileName: string,
	run: () => T & NotPromise<T>,
	options?: { timeoutMs?: number },
): T {
	return lockPathOnce(join(paths.locks, lockFileName), run, undefined, options?.timeoutMs ?? STATE_LOCK_TIMEOUT_MS);
}

/**
 * Fixed always-present `worktree-locks.sqlite` mutex: protects opening, locking and reclamation of every
 * `worktree-*.sqlite` in the same directory and is itself never deleted, eliminating at the root the POSIX race where
 * an unlink of the old inode and an open of the new inode concurrently double-hold the exclusive lock.
 */
export function withWorktreeLockRegistry<T>(
	lockPath: string,
	run: () => T & NotPromise<T>,
	options?: { timeoutMs?: number },
): T {
	const registryPath = join(dirname(lockPath), WORKTREE_LOCK_REGISTRY_FILE);
	return lockPathOnce(registryPath, run, undefined, options?.timeoutMs ?? WORKTREE_REGISTRY_TIMEOUT_MS);
}

/**
 * Blocking short lock on an arbitrary **absolute path** lock file: wait up to `timeoutMs` (default 5s), and only then
 * throw `ProjectBusyError`.
 *
 * Used by side-pass writers that "must write, can write a bit later" (e.g. timeline appends): sharing the lock with
 * startup compaction guarantees this write does not land in an old inode that is about to be renamed away; waiting is
 * better than silently losing a line, so the caller handles the final failure.
 */
export function withFileLock<T>(lockFile: string, run: () => T & NotPromise<T>, options?: { timeoutMs?: number }): T {
	return lockPathOnce(lockFile, run, undefined, options?.timeoutMs ?? FILE_LOCK_TIMEOUT_MS);
}

/**
 * Non-blocking short lock on an arbitrary **absolute path** lock file (`undefined` = busy right now).
 *
 * The lock key is the protected file's own path, so different projects pointing at the same custom file (e.g. the same
 * `PI_ORDON_TOKEN_TRACE`) still exclude each other; exceptions from the callback propagate unchanged and are never
 * mistaken for contention. Re-entrant on the same path: a re-entrant call runs directly without contending with itself.
 */
export function tryFileLock<T>(lockFile: string, run: () => T & NotPromise<T>): T | undefined {
	const result = lockPathOnce(lockFile, run, LOCK_BUSY);
	return result === LOCK_BUSY ? undefined : result;
}

/**
 * Main state lock (`state.sqlite` for roster/task ledger etc.): covers only synchronous reads, rechecks and writes; the
 * outer layer may call roster writes within the same commit.
 *
 * The callback must be synchronous: `finally` unlocks at the first `await`, so an async callback would let a
 * read-then-write continue after the lock is released and the transaction is gone. The `NotPromise` in the signature
 * makes such code fail `pnpm typecheck`.
 */
export function withStateLock<T>(
	paths: Pick<OrdonPaths, "locks">,
	run: () => T & NotPromise<T>,
	options?: { timeoutMs?: number },
): T {
	return lockPathOnce(join(paths.locks, STATE_LOCK_FILE), run, undefined, options?.timeoutMs ?? STATE_LOCK_TIMEOUT_MS);
}
