/**
 * Probe: acquire an exclusive Steward lock and keep it until the parent kills the process.
 *
 * argv: `<lockPath> <readyFile>`; the ready file is written only after the lock is really held, so the parent
 * can synchronize without racing. POSIX fcntl locks are per-process, so the lock must be held from another
 * process to be observable from the sweeping one.
 */
import { writeFileSync } from "node:fs";
import { acquireProjectLock } from "../../../src/project/lock.ts";

const [lockPath, readyFile] = process.argv.slice(2);
if (lockPath === undefined || readyFile === undefined) throw new Error("hold-project-lock.probe: missing argv");
const release = acquireProjectLock(lockPath, "exclusive");
writeFileSync(readyFile, "ready", "utf8");

const keepAlive = setInterval(() => {}, 1000);
const stop = (): void => {
	clearInterval(keepAlive);
	release();
	process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
