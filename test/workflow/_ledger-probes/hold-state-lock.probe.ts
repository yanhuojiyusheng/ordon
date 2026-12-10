/**
 * Another process really holds the project state lock via `BEGIN EXCLUSIVE`.
 *
 * Only a lock held by another process makes `acquireProjectLock(timeout: 0)` throw `ProjectBusyError` immediately;
 * calling `acquireProjectLock` directly inside the same process throws too, but if this process already holds the
 * same-named lock (`heldStateLocks` re-entry) `withStateLock` lets it straight through without ever seeing it busy.
 * Only the child-process route covers real cross-foreground contention.
 *
 * argv: [lockPath]
 */
import { DatabaseSync } from "node:sqlite";

const lockPath = process.argv[2];
if (!lockPath) throw new Error("missing lock file path argument");

const db = new DatabaseSync(lockPath, { timeout: 0 });
db.exec("BEGIN EXCLUSIVE");
process.stdout.write("held\n");
process.on("SIGTERM", () => {
	try {
		db.close();
	} catch {
		// Already closed or already killed by the parent: the exit path does not need to report anything.
	}
	process.exit(0);
});
setInterval(() => {}, 1000);
