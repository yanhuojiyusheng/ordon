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

const heldStateLocks = new Set<string>();

/** 只覆盖同步读、复核和写盘，外层可以在同一次提交中调用花名册写入。 */
export function withStateLock<T>(paths: Pick<StewardPaths, "locks">, run: () => T): T {
	const path = join(paths.locks, "state.sqlite");
	if (heldStateLocks.has(path)) return run();
	const release = acquireProjectLock(path, "exclusive");
	heldStateLocks.add(path);
	try {
		return run();
	} finally {
		heldStateLocks.delete(path);
		release();
	}
}
