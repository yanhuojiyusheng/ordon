/**
 * 夺权窗口里的建树子进程。
 *
 * 判完→夺权、搬完→还回两段暂停点都由被测算代码自己按 env 里的握手文件推进
 * （`PI_STEWARD_TEST_CLAIM_*`），本探针只负责：按需延后启动、建树、把结果落盘。
 * `PI_WT_SEIZE_MODE=crash` 造「读模块前就炸」的现场，校验父进程的失败诊断真带 stderr。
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
