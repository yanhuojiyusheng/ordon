import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { LiveContext } from "../../src/extension/retention.ts";
import { SessionTraceTracker, extractStatusInjectionStats, type TurnTracePayload } from "../../src/rack/trace-extract.ts";
import { appendTokenTrace, readTokenTrace, tokenTraceFile, type TokenTraceRecord } from "../../src/workflow/token-trace.ts";
import { classifyBossTurnCategory } from "../../src/workflow/scheduling-cost.ts";
import { freshProject } from "../helpers/fixture.ts";

function assistantTurn(tracker: SessionTraceTracker, now: number): TurnTracePayload {
	tracker.onTurnStart(false, now);
	tracker.onDelta(now + 10);
	const payload = tracker.onAssistantMessageEnd(
		{
			role: "assistant",
			stopReason: "stop",
			content: [{ type: "text", text: "ok" }],
			usage: { input: 900, cacheRead: 20_000, cacheWrite: 100, output: 60, totalTokens: 21_060 },
		},
		{ now: now + 500 },
	);
	expect(payload).toBeDefined();
	return payload!;
}

it("rack/trace live status: counts the live-applied steward-context block on cold, frozen and re-anchored turns", () => {
	const live = new LiveContext();
	const tracker = new SessionTraceTracker();
	const firstState = "[STEWARD ACTIVE role=worker tasks=1]\n[TASK] verify live status trace\n[BOARD] keep cache frozen";
	const changedState = "[STEWARD ACTIVE role=worker tasks=2]\n[TASK] new dispatch\n[BOARD] keep cache frozen";

	// Turn 0: cold anchor at the tail; the live block enters the applied messages without being persisted.
	const base0 = [{ role: "user", content: "first inbound" }];
	const applied0 = live.apply("boss", base0, { state: firstState, scope: "s1" });
	expect(live.didReanchor("boss")).toBe(false);
	expect(applied0.length).toBe(2);
	tracker.onContext(applied0, live.didReanchor("boss"));
	const t0 = assistantTurn(tracker, 1_000);
	expect(t0.trigger.statusInjectChars).toBe(firstState.length);
	expect(t0.trigger.repeatedStatusChars).toBeUndefined();
	expect(t0.trigger.inboundChars).toBe("first inbound".length);

	// Turn 1: same scope stays frozen at the old anchor, yet the block is still sent and is now a repeated status block.
	const base1 = [...base0, { role: "assistant", content: "ok" }, { role: "user", content: "second inbound" }];
	const applied1 = live.apply("boss", base1, { state: firstState, scope: "s1" });
	expect(live.didReanchor("boss")).toBe(false);
	expect(applied1[1]).toMatchObject({ role: "custom", customType: "steward-context", content: firstState });
	tracker.onContext(applied1, live.didReanchor("boss"));
	const t1 = assistantTurn(tracker, 2_000);
	expect(t1.trigger.statusInjectChars).toBe(firstState.length);
	expect(t1.trigger.repeatedStatusChars).toBe(firstState.length);
	expect(t1.trigger.inboundChars).toBe("second inbound".length);

	// Turn 2: a scope change re-anchors with new text; it is injected once and not yet repeated.
	const base2 = [...base1, { role: "assistant", content: "ok" }, { role: "user", content: "third inbound" }];
	const applied2 = live.apply("boss", base2, { state: changedState, scope: "s2" });
	expect(live.didReanchor("boss")).toBe(true);
	tracker.onContext(applied2, live.didReanchor("boss"));
	const t2 = assistantTurn(tracker, 3_000);
	expect(t2.trigger.statusInjectChars).toBe(changedState.length);
	expect(t2.trigger.repeatedStatusChars).toBeUndefined();
});

it("rack/trace live status: extractStatusInjectionStats sees frozen steward-context blocks and keeps only lengths", () => {
	const seen = new Set<string>();
	const messages = [
		{ role: "user", content: "inbound" },
		{ role: "custom", customType: "steward-context", content: "[STEWARD ACTIVE]\n[TASK] secret body" },
		{ role: "assistant", content: "ok" },
		{ role: "user", content: "later" },
	];
	const first = extractStatusInjectionStats(messages, false, seen);
	expect(first.statusInjectChars).toBe("[STEWARD ACTIVE]\n[TASK] secret body".length);
	expect(first.repeatedStatusChars).toBe(0);
	const second = extractStatusInjectionStats(messages, false, seen);
	expect(second.statusInjectChars).toBe(first.statusInjectChars);
	expect(second.repeatedStatusChars).toBe(first.statusInjectChars);
	expect([...seen].join("")).not.toContain("secret");
});

it("rack/trace live status: token-trace persists only M13-safe numeric status stats, never block text", () => {
	const proj = freshProject("trace-live-status-redaction");
	const live = new LiveContext();
	const tracker = new SessionTraceTracker();
	const state = "[STEWARD ACTIVE]\n[TASK] TOP_SECRET_BOARD_BODY should never reach disk";

	const base = [{ role: "user", content: "PLAIN_USER_BODY" }];
	const applied = live.apply("boss", base, { state, scope: "s1" });
	tracker.onContext(applied, live.didReanchor("boss"));
	const payload = assistantTurn(tracker, 1_000);
	const rec: TokenTraceRecord = {
		version: 1,
		agent: { name: "boss", codename: "boss", role: "boss", department: "" },
		...payload,
	};
	expect(appendTokenTrace(proj.paths, rec)).toBe(true);
	const raw = readFileSync(tokenTraceFile(proj.paths)!, "utf8");
	expect(raw).not.toContain("TOP_SECRET_BOARD_BODY");
	expect(raw).not.toContain("[STEWARD ACTIVE]");
	const loaded = readTokenTrace(proj.paths);
	expect(loaded).toHaveLength(1);
	expect(loaded[0]!.trigger.statusInjectChars).toBe(state.length);
	expect(loaded[0]!.trigger.repeatedStatusChars).toBeUndefined();
});

it("rack/trace live status: frozen live status block does not trigger status_injection over ordinary wakes", () => {
	const record = (
		trigger: TokenTraceRecord["trigger"],
		toolCalls: TokenTraceRecord["action"]["toolCalls"] = [],
	): TokenTraceRecord => ({
		version: 1,
		agent: { name: "boss", codename: "boss", role: "boss", department: "" },
		kind: "turn",
		ts: 1,
		trigger,
		action: { stopReason: "stop", textChars: 10, thinkingChars: 0, toolCalls },
		usage: { input: 100, cacheRead: 1000, cacheWrite: 0, output: 10, total: 1110, cost: 0 },
		compression: { kind: "none" },
		durationMs: 10,
	});
	const frozenBlock = { statusInjectChars: 620, repeatedStatusChars: 620 };

	expect(classifyBossTurnCategory(record({ kind: "user", from: "user", inboundChars: 2, ...frozenBlock }))).toBe("user_comm");
	expect(
		classifyBossTurnCategory(
			record({ kind: "wait_timeout", from: "system", inboundChars: 30, ...frozenBlock }, [{ name: "wait", argsChars: 2 }]),
		),
	).toBe("wait_wake");
	expect(
		classifyBossTurnCategory(
			record(
				{ kind: "receipt", from: "deliver", inboundChars: 120, ...frozenBlock },
				[{ name: "get_task", argsChars: 20, subAction: "ready" }],
			),
		),
	).toBe("read_reports");
	expect(
		classifyBossTurnCategory(record({ kind: "receipt", from: "tail_alert", inboundChars: 100, ...frozenBlock })),
	).toBe("status_injection");
});
