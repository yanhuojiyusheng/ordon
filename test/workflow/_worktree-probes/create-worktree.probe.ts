/**
 * 同 taskId 并发建树探针：只有一个能成功，另一个必须被「已有待验收 worktree」挡住。
 * 结果打在 stdout（父进程按它断言，不靠退出码猜）。
 */
import { createWorktree } from "../../../src/workflow/worktree.ts";

const root = process.argv[2] as string;
try {
	const record = createWorktree({ root, taskId: process.env.PI_WT_TASK_ID ?? "t-race" });
	process.stdout.write(`${JSON.stringify({ ok: true, path: record.path })}\n`);
} catch (error) {
	process.stdout.write(`${JSON.stringify({ ok: false, message: (error as Error).message })}\n`);
}
