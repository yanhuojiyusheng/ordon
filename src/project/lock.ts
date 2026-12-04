import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { StewardPaths } from "./paths.js";

export class ProjectBusyError extends Error {
	constructor(path: string) {
		super(`另一个 Steward 进程正在使用 ${path}，请稍后重试。`);
	}
}

/** SQLite 的文件锁由操作系统在进程退出时释放。锁文件本身应保留。 */
export function acquireProjectLock(path: string, mode: "shared" | "exclusive"): () => void {
	mkdirSync(dirname(path), { recursive: true });
	const db = new DatabaseSync(path, { timeout: 0 });
	try {
		if (mode === "exclusive") db.exec("BEGIN EXCLUSIVE");
		else db.exec("BEGIN; SELECT name FROM sqlite_master LIMIT 1");
	} catch (error) {
		db.close();
		const code = (error as { errcode?: number }).errcode;
		if (code !== undefined && ((code & 0xff) === 5 || (code & 0xff) === 6)) throw new ProjectBusyError(path);
		throw error;
	}
	return () => db.close();
}

const STATE_LOCK_FILE = "state.sqlite";

/**
 * 按**完整锁路径**判重入：锁文件与业务状态无关，任务历史这类旁路锁也能复用同一套重入表，
 * 而不同锁路径之间互不影响（各自抢各自的 sqlite 文件）。
 */
const heldPathLocks = new Set<string>();

/** 拒绝 thenable：async 回调在这里应当是编译错误，而不是运行期提前解锁。 */
type NotPromise<T> = "then" extends keyof T ? never : unknown;

/** 锁竞争标记：只有 `tryFileLock` 会传 `busy`，拿到它时把异常换成「当场被占用」。 */
const LOCK_BUSY = Symbol("lock-busy");

/**
 * 拿/放一个锁文件（重入表见上），泛型不受 `NotPromise` 约束，供三个公开 helper 复用。
 *
 * `busy` 非空时锁竞争不抛 `ProjectBusyError`，直接返回该标记，由调用方决定如何处理。
 */
function lockPathOnce<T>(path: string, run: () => T): T;
function lockPathOnce<T>(path: string, run: () => T, busy: typeof LOCK_BUSY): T | typeof LOCK_BUSY;
function lockPathOnce<T>(path: string, run: () => T, busy?: typeof LOCK_BUSY): T | typeof LOCK_BUSY {
	if (heldPathLocks.has(path)) return run();
	let release: () => void;
	try {
		release = acquireProjectLock(path, "exclusive");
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
): T {
	return lockPathOnce(join(paths.locks, lockFileName), run);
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
export function withStateLock<T>(paths: Pick<StewardPaths, "locks">, run: () => T & NotPromise<T>): T {
	return lockPathOnce(join(paths.locks, STATE_LOCK_FILE), run);
}
