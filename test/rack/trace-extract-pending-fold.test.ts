import { expect, it } from "vitest";
import { SessionTraceTracker, classifyTriggerFromMessages, type TurnTracePayload } from "../../src/rack/trace-extract.ts";

/** A "clean ordinary turn": no bili tool, no ACP marker, steady tokens, so it can only be marked dirty by postFoldTurn. */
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
	// It only affects the immediately following turn and resets itself afterwards.
	expect(plainTurn(withUsage, 2_000).compression.postFoldTurn, "postFoldTurn 只作用于紧邻一回合").toBeUndefined();

	const zeroUsage = new SessionTraceTracker();
	expect(
		zeroUsage.onBranchSummary({ summary: "分支摘要", usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 0 } }),
		"usage<=0 的合法 branch summary 不产出 trace",
	).toBeUndefined();
	expect(plainTurn(zeroUsage, 1_000).compression.postFoldTurn, "历史已改写的合法压缩仍要记账").toBe(true);
	expect(plainTurn(zeroUsage, 2_000).compression.postFoldTurn, "记账仅一次").toBeUndefined();
});

it("rack/trace-extract 触发源锚点：旧中文与新英文双侧均命中", () => {
	const trigger = (content: string) => classifyTriggerFromMessages([{ role: "user", content }]);
	const cases: Array<{ input: string; kind: string; label: string }> = [
		{ input: "[from boss]\n新增任务 t-1", kind: "task_assign", label: "中文新增任务" },
		{ input: "[from boss]\nNew task t-1", kind: "task_assign", label: "英文 New task" },
		{ input: "[from boss]\n继续原任务 t-1", kind: "task_assign", label: "中文继续原任务" },
		{ input: "[from boss]\nResume task t-1", kind: "task_assign", label: "英文 Resume task" },
		{ input: "新增任务 t-1", kind: "task_assign", label: "顶格中文新增任务" },
		{ input: "New task t-1", kind: "task_assign", label: "顶格英文 New task" },
		{ input: "继续原任务 t-1", kind: "task_assign", label: "顶格中文继续原任务" },
		{ input: "Resume task t-1", kind: "task_assign", label: "顶格英文 Resume task" },
		{ input: "[steward 批量回执] 全部完成", kind: "receipt", label: "中文批量回执" },
		{ input: "[steward batch receipt] all done", kind: "receipt", label: "英文 batch receipt" },
		{ input: "[steward 等待到期] 已收集 1/2", kind: "wait_timeout", label: "中文等待到期" },
		{ input: "[steward] 等待到期 已收集 1/2", kind: "wait_timeout", label: "中文方括号等待到期" },
		{ input: "[steward wait timeout] collected 1/2", kind: "wait_timeout", label: "英文 wait timeout" },
		{ input: "[steward] Wait timeout collected 1/2", kind: "wait_timeout", label: "英文方括号 Wait timeout" },
		{ input: "[steward-handover h-1]\n交接", kind: "handover", label: "机器前缀 steward-handover" },
		{ input: "[补任交接 · 原部长离任]\n回执", kind: "handover", label: "中文补任交接" },
		{ input: "[Handover · original manager left]\n回执", kind: "handover", label: "英文 Handover" },
	];
	for (const item of cases) {
		expect(trigger(item.input).kind, `${item.label} 应识别为 ${item.kind}`).toBe(item.kind);
	}
});
