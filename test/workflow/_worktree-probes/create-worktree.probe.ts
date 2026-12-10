/**
 * Concurrent worktree-creation probe for the same taskId: only one may succeed, the other must be blocked by the "worktree already awaiting acceptance" check.
 * The result goes to stdout (the parent asserts on it instead of guessing from the exit code).
 */
import { createWorktree } from "../../../src/workflow/worktree.ts";

const root = process.argv[2] as string;
try {
	const record = createWorktree({ root, taskId: process.env.PI_WT_TASK_ID ?? "t-race" });
	process.stdout.write(`${JSON.stringify({ ok: true, path: record.path })}\n`);
} catch (error) {
	process.stdout.write(`${JSON.stringify({ ok: false, message: (error as Error).message })}\n`);
}
