import { expect, it } from "vitest";
import { SessionTraceTracker, type TurnTracePayload } from "../../src/rack/trace-extract.ts";

/** 一个「干净的普通回合」：无 bili 工具、无 ACP 标记、token 平稳，只可能因 postFoldTurn 被标脏。 */
function plainTurn(tracker: SessionTraceTracker, now: number): TurnTracePayload {
	tracker.onTurnStart(false, now);
	tracker.onDelta(now + 10);
	const payload = tracker.onAssistantMessageEnd(
		{
			role: "assistant",
			provider: "openai",
			model: "gpt-5.4",
			stopReason: "stop",
			content: [{ type: "text", text: "好的，我先看下仓库结构。" }],
			usage: { input: 900, cacheRead: 20_000, cacheWrite: 100, output: 60, totalTokens: 21_060 },
		},
		{ now: now + 500 },
	);
	expect(payload, "普通回合应产出 trace").toBeDefined();
	return payload!;
}

it("rack/trace-extract pendingPostFold：无效/undefined entry 不得污染后续正常回合的 postFoldTurn", () => {
	const compaction = new SessionTraceTracker();
	for (const bad of [undefined, null, 42, "oops", [], {}]) {
		expect(compaction.onCompaction(bad), `无效 compaction entry (${String(bad)}) 不应产出 trace`).toBeUndefined();
	}
	expect(plainTurn(compaction, 1_000).compression, "无效 compaction 后普通回合不得被标 postFoldTurn").toEqual({ kind: "none" });

	const branch = new SessionTraceTracker();
	for (const bad of [undefined, null, true, "oops", []]) {
		expect(branch.onBranchSummary(bad), `无效 branch summary entry (${String(bad)}) 不应产出 trace`).toBeUndefined();
	}
	expect(plainTurn(branch, 1_000).compression, "无效 branch summary 后普通回合不得被标 postFoldTurn").toEqual({ kind: "none" });
});

it("rack/trace-extract pendingPostFold：合法压缩（含 usage<=0）仍让下一回合记账为 postFoldTurn", () => {
	const withUsage = new SessionTraceTracker();
	const entry = { summary: "压缩摘要", usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 100 } };
	expect(withUsage.onCompaction(entry, { now: 10 })?.kind, "合法 compaction 应产出 trace").toBe("compaction");
	const afterCompaction = plainTurn(withUsage, 1_000);
	expect(afterCompaction.compression.postFoldTurn, "紧随合法压缩的下一回合应标 postFoldTurn").toBe(true);
	// 只对紧随其后的那一回合生效，之后自然复位。
	expect(plainTurn(withUsage, 2_000).compression.postFoldTurn, "postFoldTurn 只作用于紧邻一回合").toBeUndefined();

	const zeroUsage = new SessionTraceTracker();
	expect(
		zeroUsage.onBranchSummary({ summary: "分支摘要", usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 0 } }),
		"usage<=0 的合法 branch summary 不产出 trace",
	).toBeUndefined();
	expect(plainTurn(zeroUsage, 1_000).compression.postFoldTurn, "历史已改写的合法压缩仍要记账").toBe(true);
	expect(plainTurn(zeroUsage, 2_000).compression.postFoldTurn, "记账仅一次").toBeUndefined();
});
