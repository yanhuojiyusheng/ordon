import { expect, it } from "vitest";
import { extractAssistantAction } from "../../src/rack/trace-extract.js";
import { summarizeTokenTrace, type TokenTraceRecord } from "../../src/workflow/token-trace.js";

function bossTurn(
	turnIndex: number,
	toolCalls: TokenTraceRecord["action"]["toolCalls"],
): TokenTraceRecord {
	return {
		version: 1,
		kind: "turn",
		ts: 1_760_000_000_000 + turnIndex,
		turnIndex,
		agent: { name: "boss", codename: "Boss", role: "boss", department: "" },
		trigger: { kind: "user", from: "user" },
		action: { stopReason: "toolUse", textChars: 0, thinkingChars: 0, toolCalls },
		usage: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 200, total: 1200, cost: 0.05 },
		compression: { kind: "none" },
		durationMs: 1000,
	};
}

it("token-trace: create_wf extracts safe dispatch metadata and records the boss->member edge", () => {
	const action = extractAssistantAction({
		content: [
			{
				type: "toolCall",
				name: "create_wf",
				arguments: { target: "bai", goal: "fix the parser", nodes: [{ id: "n1", type: "agent" }] },
			},
		],
	});
	expect(action.toolCalls[0]).toMatchObject({ name: "create_wf", target: "bai", subAction: "graph" });

	const summary = summarizeTokenTrace([
		bossTurn(0, [{ name: "create_wf", argsChars: 120, target: "bai", taskId: "wf-1", subAction: "graph" }]),
		bossTurn(1, [{ name: "create_task", argsChars: 80, target: "chen", taskId: "t-1", subAction: "staff" }]),
		bossTurn(2, [{ name: "talk", argsChars: 30, target: "yu" }]),
		bossTurn(3, [{ name: "note", argsChars: 20, target: "team" }]),
	]);

	const createWfEdge = summary.byEdge.find(
		(edge) => edge.from === "boss" && edge.to === "bai" && edge.kind === "create_wf",
	);
	expect(createWfEdge).toMatchObject({
		from: "boss",
		fromLabel: "Boss",
		to: "bai",
		kind: "create_wf",
		count: 1,
		totalChars: 120,
	});

	// Legacy trace tool names stay compatible.
	expect(
		summary.byEdge.find((edge) => edge.from === "boss" && edge.to === "chen" && edge.kind === "create_task"),
	).toMatchObject({ count: 1, totalChars: 80 });
	expect(
		summary.byEdge.find((edge) => edge.from === "boss" && edge.to === "yu" && edge.kind === "talk"),
	).toMatchObject({ count: 1, totalChars: 30 });
	expect(
		summary.byEdge.find((edge) => edge.from === "boss" && edge.to === "team" && edge.kind === "note"),
	).toMatchObject({ count: 1, totalChars: 20 });
});

it("token-trace: extracts M13-safe query metadata for get_wf, worktree, board, and pool without leaking raw args or secrets", () => {
	const action = extractAssistantAction({
		content: [
			{
				type: "toolCall",
				name: "get_wf",
				arguments: { wfId: "wf-alpha", format: "definition", goal: "secret-should-not-leak" },
			},
			{
				type: "toolCall",
				name: "get_wf",
				arguments: { member: "lin", module: "secret-mod-path", format: "sk-ant-secret1234567890" },
			},
			{
				type: "toolCall",
				name: "worktree",
				arguments: { action: "show", id: "dept-eng", integration: true, strategy: "linear" },
			},
			{
				type: "toolCall",
				name: "worktree",
				arguments: { action: "show", ids: ["wf-1", "wf-2"], detail: "summary" },
			},
			{
				type: "toolCall",
				name: "board",
				arguments: { action: "read", department: "eng", text: "secret-board-body" },
			},
			{
				type: "toolCall",
				name: "pool",
				arguments: { action: "list", department: "eng" },
			},
		],
	});

	expect(action.toolCalls[0]).toMatchObject({ name: "get_wf", subAction: "task", taskId: "wf-alpha", format: "definition" });
	expect(action.toolCalls[1]).toMatchObject({ name: "get_wf", subAction: "profiles", target: "lin" });
	expect(action.toolCalls[1]?.format).toBeUndefined();
	expect(action.toolCalls[2]).toMatchObject({ name: "worktree", subAction: "show", taskId: "dept-eng", format: "integration:linear" });
	expect(action.toolCalls[3]).toMatchObject({ name: "worktree", subAction: "show", taskId: "wf-1,wf-2", format: "summary" });
	expect(action.toolCalls[4]).toMatchObject({ name: "board", subAction: "read", target: "eng" });
	expect(action.toolCalls[5]).toMatchObject({ name: "pool", subAction: "list", target: "eng" });

	const serialized = JSON.stringify(action);
	expect(serialized).not.toContain("secret-should-not-leak");
	expect(serialized).not.toContain("secret-mod-path");
	expect(serialized).not.toContain("sk-ant-secret1234567890");
	expect(serialized).not.toContain("secret-board-body");
});
