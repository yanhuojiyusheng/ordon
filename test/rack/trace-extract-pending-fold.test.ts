import { expect, it } from "vitest";
import { SessionTraceTracker, classifyTriggerFromMessages, type TurnTracePayload } from "../../src/rack/trace-extract.ts";
import { INBOUND_TRIGGER_CASES } from "../helpers/inbound-trigger-cases.ts";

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
			content: [{ type: "text", text: "Sure, let me look at the repository structure first." }],
			usage: { input: 900, cacheRead: 20_000, cacheWrite: 100, output: 60, totalTokens: 21_060 },
		},
		{ now: now + 500 },
	);
	expect(payload, "an ordinary turn should produce a trace").toBeDefined();
	return payload!;
}

it("rack/trace-extract pendingPostFold: invalid/undefined entries must not pollute the postFoldTurn of later ordinary turns", () => {
	const compaction = new SessionTraceTracker();
	for (const bad of [undefined, null, 42, "oops", [], {}]) {
		expect(compaction.onCompaction(bad), `invalid compaction entry (${String(bad)}) should not produce a trace`).toBeUndefined();
	}
	expect(plainTurn(compaction, 1_000).compression, "after an invalid compaction an ordinary turn must not be marked postFoldTurn").toEqual({ kind: "none" });

	const branch = new SessionTraceTracker();
	for (const bad of [undefined, null, true, "oops", []]) {
		expect(branch.onBranchSummary(bad), `invalid branch summary entry (${String(bad)}) should not produce a trace`).toBeUndefined();
	}
	expect(plainTurn(branch, 1_000).compression, "after an invalid branch summary an ordinary turn must not be marked postFoldTurn").toEqual({ kind: "none" });
});

it("rack/trace-extract pendingPostFold: a valid compaction (even with usage<=0) still makes the next turn record as postFoldTurn", () => {
	const withUsage = new SessionTraceTracker();
	const entry = { summary: "compaction summary", usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 100 } };
	expect(withUsage.onCompaction(entry, { now: 10 })?.kind, "a valid compaction should produce a trace").toBe("compaction");
	const afterCompaction = plainTurn(withUsage, 1_000);
	expect(afterCompaction.compression.postFoldTurn, "the turn right after a valid compaction should be marked postFoldTurn").toBe(true);
	// It only affects the immediately following turn and resets itself afterwards.
	expect(plainTurn(withUsage, 2_000).compression.postFoldTurn, "postFoldTurn only affects the immediately following turn").toBeUndefined();

	const zeroUsage = new SessionTraceTracker();
	expect(
		zeroUsage.onBranchSummary({ summary: "branch summary", usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 0 } }),
		"a valid branch summary with usage<=0 produces no trace",
	).toBeUndefined();
	expect(plainTurn(zeroUsage, 1_000).compression.postFoldTurn, "a valid compaction over rewritten history still records").toBe(true);
	expect(plainTurn(zeroUsage, 2_000).compression.postFoldTurn, "it records only once").toBeUndefined();
});

it("rack/trace-extract trigger anchors: both the legacy Chinese and the new English sides match", () => {
	const trigger = (content: string) => classifyTriggerFromMessages([{ role: "user", content }]);
	const cases: Array<{ input: string; kind: string; label: string }> = [
		{ input: "[from boss]\n新增任务 t-1", kind: "task_assign", label: "Chinese new task" },
		{ input: "[from boss]\nNew task t-1", kind: "task_assign", label: "English new task" },
		{ input: "[from boss]\n继续原任务 t-1", kind: "task_assign", label: "Chinese resume task" },
		{ input: "[from boss]\nResume task t-1", kind: "task_assign", label: "English resume task" },
		{ input: "新增任务 t-1", kind: "task_assign", label: "top-level Chinese new task" },
		{ input: "New task t-1", kind: "task_assign", label: "top-level English new task" },
		{ input: "继续原任务 t-1", kind: "task_assign", label: "top-level Chinese resume task" },
		{ input: "Resume task t-1", kind: "task_assign", label: "top-level English resume task" },
		{ input: "[steward 批量回执] 全部完成", kind: "receipt", label: "Chinese batch receipt" },
		{ input: "[steward batch receipt] all done", kind: "receipt", label: "English batch receipt" },
		{ input: "[steward 等待到期] 已收集 1/2", kind: "wait_timeout", label: "Chinese wait timeout" },
		{ input: "[steward] 等待到期 已收集 1/2", kind: "wait_timeout", label: "bracketed Chinese wait timeout" },
		{ input: "[steward wait timeout] collected 1/2", kind: "wait_timeout", label: "English wait timeout" },
		{ input: "[steward] Wait timeout collected 1/2", kind: "wait_timeout", label: "bracketed English wait timeout" },
		{ input: "[steward-handover h-1]\n交接", kind: "handover", label: "machine prefix steward-handover" },
		{ input: "[补任交接 · 原部长离任]\n回执", kind: "handover", label: "Chinese replacement handover" },
		{ input: "[Handover · original manager left]\n回执", kind: "handover", label: "English handover" },
	];
	for (const item of cases) {
		expect(trigger(item.input).kind, `${item.label} should be recognized as ${item.kind}`).toBe(item.kind);
	}
});

it("rack/trace-extract trigger anchors: every runtime wake head matches the shared live/offline classification table", () => {
	for (const item of INBOUND_TRIGGER_CASES) {
		const trigger = classifyTriggerFromMessages([{ role: "user", content: item.text }]);
		expect(trigger.kind, `${item.label} kind`).toBe(item.kind);
		expect(trigger.from, `${item.label} from`).toBe(item.from);
	}
});
