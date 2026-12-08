/**
 * 另一进程用 `BEGIN EXCLUSIVE` 真正占住项目状态锁。
 *
 * 只有别的进程持锁才会让 `acquireProjectLock(timeout: 0)` 立刻抛 `ProjectBusyError`；同进程内直接
 * `acquireProjectLock` 也会抛，但如果本进程已经持有同名锁（`heldStateLocks` 重入），`withStateLock`
 * 会直接放行而根本不触发锁忙。子进程方式才覆盖真实跨前台竞争。
 *
 * argv: [lockPath]
 */
import { DatabaseSync } from "node:sqlite";

const lockPath = process.argv[2];
if (!lockPath) throw new Error("缺少锁文件路径参数");

const db = new DatabaseSync(lockPath, { timeout: 0 });
db.exec("BEGIN EXCLUSIVE");
process.stdout.write("held\n");
process.on("SIGTERM", () => {
	try {
		db.close();
	} catch {
		// 已关闭或已被父进程杀掉：退出路径不需要再报错。
	}
	process.exit(0);
});
setInterval(() => {}, 1000);
