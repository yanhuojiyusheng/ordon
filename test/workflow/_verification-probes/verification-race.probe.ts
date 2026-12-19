/**
 * Deterministic lost-update probe for `recordTaskVerification`.
 *
 * The child takes the per-task verification lock, snapshots the (empty) ledger, signals the parent, then waits
 * before writing its own entry and releasing the lock. The parent records a different entry right after the
 * signal: with a lock around read-modify-write it waits, reloads the child's ledger and keeps both entries;
 * without one it writes first and the child's stale snapshot overwrites it.
 *
 * argv: `<stewardRoot> <taskId> <signalFile> <delayMs>`
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { acquireProjectLock } from "../../../src/project/lock.ts";
import {
	readTaskVerification,
	verificationFileOf,
	verificationLockPath,
} from "../../../src/workflow/verification-store.ts";

const [root, taskId, signal, delayArg, locksDir] = process.argv.slice(2);
if (root === undefined || taskId === undefined || signal === undefined || delayArg === undefined) {
	throw new Error("verification-race.probe: missing argv");
}
const file = verificationFileOf(root, taskId);
const lockFile = verificationLockPath({ root, ...(locksDir ? { locks: locksDir } : {}) });
const release = acquireProjectLock(lockFile, "exclusive", 0);
try {
	const current = readTaskVerification({ root }, taskId);
	writeFileSync(signal, "held");
	const until = Date.now() + Number(delayArg);
	while (Date.now() < until) {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
	}
	const next = {
		version: 1,
		taskId,
		entries: [
			...current.entries,
			{
				command: "pnpm vitest run test/child.test.ts",
				normalizedCommand: "pnpm vitest run test/child.test.ts",
				relCwd: ".",
				fingerprint: "fp-child",
				ok: true,
				exitCode: 0,
				durationMs: 111,
				source: "worker" as const,
				at: 1000,
			},
		],
	};
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, "utf8");
} finally {
	release();
}
