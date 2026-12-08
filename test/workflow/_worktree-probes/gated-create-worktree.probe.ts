/**
 * 双进程抢同一份死 pid 残骸：两边先写 `ready-<tag>` 站到起跑线，父进程写 `go` 才一起放闸，
 * 让夺权窗口真正重叠。结果写入 `out-<tag>`。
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
