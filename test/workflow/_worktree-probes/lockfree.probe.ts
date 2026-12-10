/**
 * State-lock probe during worktree creation: launched by the `post-checkout` hook "mid-creation";
 * the result is written to outFile (`free` = creation holds no state lock; otherwise the error type name).
 */
import { writeFileSync } from "node:fs";
import { acquireProjectLock } from "../../../src/project/lock.ts";

const [lock, outFile] = process.argv.slice(2) as [string, string];
try {
	const release = acquireProjectLock(lock, "exclusive");
	release();
	writeFileSync(outFile, "free");
} catch (error) {
	const named = error as { constructor?: { name?: string }; name?: string };
	writeFileSync(outFile, named.constructor?.name ?? named.name ?? "Error");
}
