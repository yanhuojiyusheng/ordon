/**
 * Two processes competing for the same dead-pid leftover: both write `ready-<tag>` to reach the start line and only start together once the parent
 * writes `go`, so the seize window truly overlaps. The results go to `out-<tag>`.
 */
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createWorktree } from "../../../src/workflow/worktree.ts";

const [dir, tag] = process.argv.slice(2) as [string, string];
writeFileSync(join(dir, `ready-${tag}`), "");
const sleeper = new Int32Array(new SharedArrayBuffer(4));
while (!existsSync(join(dir, "go"))) Atomics.wait(sleeper, 0, 0, 1);
try {
	const record = createWorktree({ root: dir, taskId: process.env.PI_WT_TASK_ID ?? "t-seize" });
	writeFileSync(join(dir, `out-${tag}`), JSON.stringify({ ok: true, path: record.path }));
} catch (error) {
	writeFileSync(join(dir, `out-${tag}`), JSON.stringify({ ok: false, message: (error as Error).message }));
}
