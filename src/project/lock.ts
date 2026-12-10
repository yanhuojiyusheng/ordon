import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { StewardPaths } from "./paths.js";

export class ProjectBusyError extends Error {
	constructor(path: string) {
		super(`Another Steward process is using ${path}; try again shortly.`);
	}
}

/**
 * 锁路径本身不可用（建不了锁目录、锁路径被非目录文件占位、锁文件只读/只读挂载）：与「另一个进程正在持锁」
 * 严格区分开 —— 这类故障等多久都不会自己好，必须直接给出可读的处理提示，而不是把 SQLite 的
 * `unable to open database file` / `attempt to write a readonly database` 原样甩给用户。
 */
export class LockUnavailableError extends Error {
	constructor(path: string, detail: string) {
		super(`Cannot use the Steward state lock file (${path}): ${detail}. Make sure the path exists and is writable, or switch to a writable directory.`);
		this.name = "LockUnavailableError";
	}
}

/**
 * 把「锁路径不可用」类异常映射成可读错误；认不出的返回 `undefined`，由调用方原样挑出 ——
 * 未知故障绝不掩盖，锁竞争（errcode 5/6）仍照旧归 `ProjectBusyError`。
 *
 * 文件系统码来自 `mkdirSync` 与打开锁文件本身：ENOENT（锁目录或其符号链接目标已不存在）、
 * EEXIST（锁路径已被非目录文件占位/类型不对，部分平台回调 EEXIST）、ENOTDIR（中间父级不是目录）、
 * EACCES/EPERM/EROFS（无权限或只读挂载）。SQLite 侧只认主码（低 8 位）：
 * 8 = SQLITE_READONLY（打开成功但写不进去，如锁文件 0444）、14 = SQLITE_CANTOPEN（目录不可写/路径不是普通文件）。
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
 * SQLite 的文件锁由操作系统在进程退出时释放。锁文件本身应保留。
 *
 * `timeoutMs` 是 busy timeout：默认 0 = 抢不到当场报 `ProjectBusyError`；
 * 需要「等对方让出锁」的调用方（例如 timeline 追加要等启动压缩的 rename 做完）传正数。
 */
export function acquireProjectLock(path: string, mode: "shared" | "exclusive", timeoutMs = 0): () => void {
	if (!Number.isInteger(timeoutMs) || timeoutMs < 0) throw new RangeError(`busy timeout must be a non-negative integer in milliseconds: ${timeoutMs}`);
	let db: DatabaseSync;
	try {
		mkdirSync(dirname(path), { recursive: true });
		db = new DatabaseSync(path);
	} catch (error) {
		// 建目录与打开锁文件也可能先撞上文件系统码（ENOENT/EEXIST/ENOTDIR…）：与拿锁竞争必须分开报。
		throw describeLockUnavailable(path, error) ?? (error instanceof Error ? error : new Error(String(error)));
	}
	try {
		// `new DatabaseSync(path, { timeout })` 是 Node 24 才有的选项，engines 仍声明 >=22.19.0，
		// Node 22 上直接传会被忽略（拿不到等待），所以统一用 SQLite 自身的 PRAGMA，跨版本语义一致。
		// PRAGMA 要显式写值（包括 0）：默认非阻塞语义由我们自己定，不依赖各版本构造器的默认行为。
		db.exec(`PRAGMA busy_timeout = ${timeoutMs}`);
		if (mode === "exclusive") db.exec("BEGIN EXCLUSIVE");
		else db.exec("BEGIN; SELECT name FROM sqlite_master LIMIT 1");
	} catch (error) {
		db.close();
		const code = (error as { errcode?: number }).errcode;
		if (code !== undefined && ((code & 0xff) === 5 || (code & 0xff) === 6)) throw new ProjectBusyError(path);
		// 打开成功但写不进去（锁文件 0444 / 只读挂载）：`BEGIN EXCLUSIVE` 抛 SQLITE_READONLY(8)，
		// 同样要映射成可读文案，不能把 `attempt to write a readonly database` 原样交给用户。
		throw describeLockUnavailable(path, error) ?? error;
	}
	return () => db.close();
}

const STATE_LOCK_FILE = "state.sqlite";
/** 固定常驻的 worktree 锁注册表文件（永不删除），用于序列化所有 `worktree-*.sqlite` 的打开与回收，消除 POSIX unlink 双 inode 竞态。 */
const WORKTREE_LOCK_REGISTRY_FILE = "worktree-locks.sqlite";
/** `withStateLock` / `withPathLock` 默认短等待（ms）：吞掉跨进程瞬时碰撞，同时保持长持锁负控快速失败。 */
const STATE_LOCK_TIMEOUT_MS = 500;
const WORKTREE_REGISTRY_TIMEOUT_MS = 1_000;

/**
 * 按**完整锁路径**判重入：锁文件与业务状态无关，任务历史这类旁路锁也能复用同一套重入表，
 * 而不同锁路径之间互不影响（各自抢各自的 sqlite 文件）。
 */
const heldPathLocks = new Set<string>();

/** 拒绝 thenable：async 回调在这里应当是编译错误，而不是运行期提前解锁。 */
type NotPromise<T> = "then" extends keyof T ? never : unknown;

/** `withFileLock` 的默认等待：压缩持锁只有几个同步 syscall，5s 足够，也不会把主流程卡住太久。 */
const FILE_LOCK_TIMEOUT_MS = 5_000;

/** 锁竞争标记：只有 `tryFileLock` 会传 `busy`，拿到它时把异常换成「当场被占用」。 */
const LOCK_BUSY = Symbol("lock-busy");

/**
 * 拿/放一个锁文件（重入表见上），泛型不受 `NotPromise` 约束，供三个公开 helper 复用。
 *
 * `busy` 非空时锁竞争不抛 `ProjectBusyError`，直接返回该标记，由调用方决定如何处理。
 */
function lockPathOnce<T>(path: string, run: () => T, busy?: undefined, timeoutMs?: number): T;
function lockPathOnce<T>(path: string, run: () => T, busy: typeof LOCK_BUSY, timeoutMs?: number): T | typeof LOCK_BUSY;
function lockPathOnce<T>(path: string, run: () => T, busy?: typeof LOCK_BUSY, timeoutMs = 0): T | typeof LOCK_BUSY {
	if (heldPathLocks.has(path)) return run();
	let release: () => void;
	try {
		release = acquireProjectLock(path, "exclusive", timeoutMs);
	} catch (error) {
		if (busy === LOCK_BUSY && error instanceof ProjectBusyError) return LOCK_BUSY;
		throw error;
	}
	heldPathLocks.add(path);
	try {
		return run();
	} finally {
		heldPathLocks.delete(path);
		release();
	}
}

/**
 * 任意锁文件上的同步短锁（`paths.locks/<lockFileName>`），持锁范围同 `withStateLock`。
 *
 * 锁文件按名区分：调用方只拿自己那份数据需要的锁，不与主 `state.sqlite` 互斥，
 * 也就不会把数据旁路的写盘延迟串进主链。同一路径的重入安全。
 */
export function withPathLock<T>(
	paths: Pick<StewardPaths, "locks">,
	lockFileName: string,
	run: () => T & NotPromise<T>,
	options?: { timeoutMs?: number },
): T {
	return lockPathOnce(join(paths.locks, lockFileName), run, undefined, options?.timeoutMs ?? STATE_LOCK_TIMEOUT_MS);
}

/**
 * 固定常驻的 `worktree-locks.sqlite` 互斥锁：保护同目录下所有 `worktree-*.sqlite` 的打开、加锁与回收，
 * 本身永不删除，从根源消灭 POSIX 下「unlink 旧 inode 与 open 新 inode 并发双持独占锁」的竞态。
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
 * 任意**绝对路径**锁文件上的阻塞短锁：抢不到就等 `timeoutMs`（默认 5s），仍抢不到才抛 `ProjectBusyError`。
 *
 * 用在「必须写进去、晚一点写也可以」的旁路写方（例如 timeline 追加）：与启动压缩共用同一把锁时，
 * 它能保证本次写入不会落进马上被 rename 覆盖掉的旧 inode；等不到锁也比静默丢行好，所以交给调用方兜底。
 */
export function withFileLock<T>(lockFile: string, run: () => T & NotPromise<T>, options?: { timeoutMs?: number }): T {
	return lockPathOnce(lockFile, run, undefined, options?.timeoutMs ?? FILE_LOCK_TIMEOUT_MS);
}

/**
 * 任意**绝对路径**锁文件上的非阻塞短锁（`undefined` = 当场被占用）。
 *
 * 锁键就是被保护文件自身的路径，所以不同项目指向同一个自定义文件（例如同一个
 * `PI_STEWARD_TOKEN_TRACE`）时也能互斥；回调内的异常原样抛出，不会被当成锁竞争。
 * 同一路径的重入安全：重入时直接执行，不与自身争锁。
 */
export function tryFileLock<T>(lockFile: string, run: () => T & NotPromise<T>): T | undefined {
	const result = lockPathOnce(lockFile, run, LOCK_BUSY);
	return result === LOCK_BUSY ? undefined : result;
}

/**
 * 主状态锁（花名册/任务账本等 `state.sqlite`）：只覆盖同步读、复核和写盘，外层可以在同一次提交中调用花名册写入。
 *
 * 回调必须是同步的：`finally` 在第一个 `await` 处就会解锁，
 * 异步回调会让「先读后写」在解完锁之后才继续，事务等于没了。
 * 签名里的 `NotPromise` 让这类写法过不了 `pnpm typecheck`。
 */
export function withStateLock<T>(
	paths: Pick<StewardPaths, "locks">,
	run: () => T & NotPromise<T>,
	options?: { timeoutMs?: number },
): T {
	return lockPathOnce(join(paths.locks, STATE_LOCK_FILE), run, undefined, options?.timeoutMs ?? STATE_LOCK_TIMEOUT_MS);
}
