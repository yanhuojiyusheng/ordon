/**
 * 只回收陈旧占位：结果 JSON 写进 outFile（抛错也落盘，父进程按 payload.ok 断言）。
 * `PI_STEWARD_TEST_PRUNE_DELAY_MS` 由被测算代码自己读，用来撑开「判完到动手」的窗口。
 */
import { writeFileSync } from "node:fs";
import { pruneStaleWorktreeArtifacts } from "../../../src/workflow/worktree.ts";

const [dir, outFile] = process.argv.slice(2) as [string, string];
let payload: Record<string, unknown>;
try {
	payload = { ok: true, pruned: pruneStaleWorktreeArtifacts(dir) };
} catch (error) {
	payload = { ok: false, message: (error as Error).message };
}
writeFileSync(outFile, JSON.stringify(payload));
