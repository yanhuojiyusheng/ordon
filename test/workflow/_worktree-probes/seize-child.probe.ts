/**
 * The worktree-creation child process inside the seize window.
 *
 * Both pause points ("decided -> seize" and "moved -> handed back") are advanced by the code under test via the handshake files in env
 * (`PI_STEWARD_TEST_CLAIM_*`); this probe only delays the start as needed, creates the worktree, and persists the result.
 * `PI_WT_SEIZE_MODE=crash` reproduces "explodes before the module is read", verifying that the parent's failure diagnostics really carry stderr.
 */
import { writeFileSync } from "node:fs";
import { createWorktree } from "../../../src/workflow/worktree.ts";

const [dir, outFile] = process.argv.slice(2) as [string, string];
const bootDelayMs = Number(process.env.PI_WT_SEIZE_BOOT_DELAY_MS ?? 0);
if (bootDelayMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, bootDelayMs);
if (process.env.PI_WT_SEIZE_MODE === "crash") {
	process.stderr.write("boom from seize child\n");
	throw new Error("seize child exploded");
}

let result: { ok: boolean; message?: string };
try {
	createWorktree({ root: dir, taskId: process.env.PI_WT_TASK_ID ?? "t-seize" });
	result = { ok: true };
} catch (error) {
	result = { ok: false, message: (error as Error).message };
}
writeFileSync(outFile, JSON.stringify(result));
