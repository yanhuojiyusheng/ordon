import { appendFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { classifyTriggerFromMessages, extractAssistantAction } from "../../src/rack/trace-extract.ts";
import { aggregatePreCrashTraceUsage } from "../../src/workflow/task-usage.ts";
import { readTokenTrace, summarizeTokenTrace, tokenTraceCacheStats, type TokenTraceRecord } from "../../src/workflow/token-trace.ts";
import { freshProject } from "../helpers/fixture.ts";

describe("token-trace-edge-tools", () => {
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
});

describe("token-trace-identity-normalization", () => {
	// Regression: token-trace identity fields persisted with padding in legacy logs must normalize on read and
	// in aggregation, otherwise summarizeTokenTrace splits one agent into duplicate rows and
	// aggregatePreCrashTraceUsage silently drops pre-crash usage.

	const rawLine = (input: {
		ts: number;
		name: string;
		codename?: string;
		department?: string;
		role?: string;
		taskId?: string;
		total?: number;
		cost?: number;
		turnIndex?: number;
	}): string =>
		JSON.stringify({
			version: 1,
			kind: "turn",
			ts: input.ts,
			agent: {
				name: input.name,
				codename: input.codename ?? input.name,
				role: input.role ?? "worker",
				department: input.department ?? "core",
				generation: 1,
			},
			...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
			turnIndex: input.turnIndex ?? 0,
			usage: {
				input: 10,
				cacheRead: 20,
				cacheWrite: 30,
				output: 40,
				total: input.total ?? 120,
				cost: input.cost ?? 0.1,
			},
		});

	it("token trace identity: readTokenTrace trims padded agent fields and taskId, skips blank names, and falls back codename", () => {
		const { paths } = freshProject("token-trace-identity-read");
		writeFileSync(
			paths.tokenTrace,
			`${[
				rawLine({
					ts: 1,
					name: " boss ",
					codename: "  Boss Code  ",
					department: "  core  ",
					role: "boss",
					taskId: "  t-1  ",
				}),
				rawLine({
					ts: 2,
					name: "  w1  ",
					codename: "   ",
					department: "  ops  ",
					taskId: "   ",
				}),
				rawLine({ ts: 3, name: "   ", codename: "Ghost", taskId: "t-ghost" }),
				rawLine({ ts: 4, name: "", taskId: "t-empty" }),
			].join("\n")}\n`,
			"utf8",
		);

		const rows = readTokenTrace(paths);
		expect(rows.map((r) => r.ts), "blank agent names must be skipped").toEqual([1, 2]);
		expect(rows[0]).toMatchObject({
			agent: { name: "boss", codename: "Boss Code", role: "boss", department: "core" },
			taskId: "t-1",
		});
		expect(rows[1]).toMatchObject({
			agent: { name: "w1", codename: "w1", department: "ops" },
		});
		expect(rows[1]!.taskId, "whitespace-only taskId is dropped").toBeUndefined();
	});

	it("token trace identity: summarizeTokenTrace merges padded and clean rows into one agent row", () => {
		const { paths } = freshProject("token-trace-identity-summary");
		writeFileSync(
			paths.tokenTrace,
			`${[
				rawLine({
					ts: 1,
					name: " boss ",
					codename: "Boss",
					role: "boss",
					taskId: " t-1 ",
					total: 120,
					cost: 0.1,
					turnIndex: 0,
				}),
				rawLine({
					ts: 2,
					name: "boss",
					codename: "Boss",
					role: "boss",
					taskId: "t-1",
					total: 120,
					cost: 0.1,
					turnIndex: 1,
				}),
				rawLine({ ts: 3, name: " w1 ", taskId: " t-2 ", total: 50, cost: 0.05 }),
			].join("\n")}\n`,
			"utf8",
		);

		const summary = summarizeTokenTrace(readTokenTrace(paths));
		expect(summary.byAgent.map((a) => a.name).sort()).toEqual(["boss", "w1"]);
		const boss = summary.byAgent.find((a) => a.name === "boss");
		expect(boss?.turns, "padded row must not split into a duplicate agent row").toBe(2);
		expect(boss?.usage.total).toBe(240);
		const bossRole = summary.byRole.find((r) => r.role === "boss");
		expect(bossRole?.agents, "role agent count must not count the padded row twice").toBe(1);

		// Aggregation also normalizes raw records passed directly by callers.
		const base: TokenTraceRecord = {
			version: 1,
			kind: "turn",
			ts: 1,
			agent: { name: "boss", codename: "Boss", role: "boss", department: "core", generation: 1 },
			taskId: "t-1",
			turnIndex: 0,
			usage: { input: 10, cacheRead: 20, cacheWrite: 30, output: 40, total: 120, cost: 0.1 },
			trigger: { kind: "user" },
			action: { textChars: 0, thinkingChars: 0, toolCalls: [] },
			compression: { kind: "none" },
			durationMs: 0,
		};
		const direct = summarizeTokenTrace([
			{
				...base,
				agent: { ...base.agent, name: " boss ", codename: " Boss ", department: " core " },
				taskId: " t-1 ",
				turnIndex: 0,
			},
			{ ...base, turnIndex: 1 },
		]);
		expect(direct.byAgent, "raw padded records must merge into one agent row").toHaveLength(1);
		expect(direct.byAgent[0]!.name).toBe("boss");
		expect(direct.byAgent[0]!.codename).toBe("Boss");
		expect(direct.byAgent[0]!.turns).toBe(2);
	});

	it("token trace identity: aggregatePreCrashTraceUsage matches padded legacy records instead of dropping usage", () => {
		const { paths } = freshProject("token-trace-identity-aggregate");
		const base: TokenTraceRecord = {
			version: 1,
			kind: "turn",
			ts: 1_000,
			agent: { name: "boss", codename: "Boss", role: "boss", department: "core", generation: 1 },
			taskId: "t-1",
			turnIndex: 0,
			usage: { input: 10, cacheRead: 20, cacheWrite: 30, output: 40, total: 120, cost: 0.1 },
			trigger: { kind: "user" },
			action: { textChars: 0, thinkingChars: 0, toolCalls: [] },
			compression: { kind: "none" },
			durationMs: 10,
		};
		const paddedRecords: TokenTraceRecord[] = [
			{
				...base,
				ts: 1_000,
				agent: { ...base.agent, name: " boss ", codename: " Boss ", department: " core " },
				taskId: " t-1 ",
				turnIndex: 0,
			},
			{
				...base,
				ts: 2_000,
				agent: { ...base.agent },
				taskId: "t-1",
				turnIndex: 1,
			},
		];

		const fromRaw = aggregatePreCrashTraceUsage(paddedRecords, {
			member: " boss ",
			generation: 1,
			taskId: " t-1 ",
		});
		expect(fromRaw?.turns, "both padded and clean rows must count").toBe(2);
		expect(fromRaw?.usage.total).toBe(240);
		expect(fromRaw?.cost).toBeCloseTo(0.2, 6);

		// The persisted log path goes through normalizeRecord, so aggregation sees the same result.
		writeFileSync(
			paths.tokenTrace,
			`${[
				rawLine({ ts: 1_000, name: " boss ", codename: "Boss", role: "boss", taskId: " t-1 ", turnIndex: 0 }),
				rawLine({ ts: 2_000, name: "boss", codename: "Boss", role: "boss", taskId: "t-1", turnIndex: 1 }),
			].join("\n")}\n`,
			"utf8",
		);
		const fromRead = aggregatePreCrashTraceUsage(readTokenTrace(paths), {
			member: "boss",
			generation: 1,
			taskId: "t-1",
		});
		expect(fromRead?.turns).toBe(2);
		expect(fromRead?.usage.total).toBe(240);
	});
});

describe("token-trace-read-cache", () => {
	const makeRec = (ts: number, name: string): TokenTraceRecord => ({
		version: 1,
		kind: "turn",
		ts,
		agent: { name, codename: name, role: "worker", department: "core" },
		model: { provider: "openai", id: "gpt-5.4" },
		trigger: { kind: "task_assign", from: "boss" },
		action: {
			stopReason: "toolUse",
			textChars: 30,
			thinkingChars: 0,
			toolCalls: [{ name: "talk", argsChars: 120, target: "r1" }],
		},
		usage: { input: 200, cacheRead: 800, cacheWrite: 0, output: 100, total: 1100, cost: 0.02 },
		compression: { kind: "none" },
		durationMs: 600,
	});

	it("token trace read cache: an unchanged snapshot is served from the parse cache without the trace lock, and any append/rotation is visible immediately", () => {
		const { paths } = freshProject("token-trace-read-cache");
		writeFileSync(paths.tokenTrace, `${JSON.stringify(makeRec(1, "w1"))}\n`, "utf8");
		const base = tokenTraceCacheStats();

		const first = readTokenTrace(paths);
		expect(first.length, `first read should parse the single cached generation, actual ${first.length}`).toBe(1);
		const afterFirst = tokenTraceCacheStats();
		expect(
			afterFirst.misses - base.misses === 1 && afterFirst.hits === base.hits && afterFirst.lockSkips === base.lockSkips,
			`the first read must be a miss on the locked path, actual ${JSON.stringify(afterFirst)} vs ${JSON.stringify(base)}`,
		).toBeTruthy();

		const second = readTokenTrace(paths, { limit: 1 });
		expect(second.length === 1 && second[0]!.ts === 1, "a cache hit must return the same records").toBeTruthy();
		const afterSecond = tokenTraceCacheStats();
		expect(
			afterSecond.hits - afterFirst.hits === 1 && afterSecond.lockSkips - afterFirst.lockSkips === 1,
			`an unchanged file must hit the cache and skip the trace lock, actual ${JSON.stringify(afterSecond)}`,
		).toBeTruthy();

		// An append changes size => the fingerprint invalidates even the lock-skip fast path, so the new record must be visible at once.
		appendFileSync(paths.tokenTrace, `${JSON.stringify(makeRec(2, "w1"))}\n`, "utf8");
		const third = readTokenTrace(paths);
		expect(
			third.length === 2 && third[third.length - 1]!.ts === 2,
			`an appended record must invalidate the cached snapshot: ${JSON.stringify(third.map((r) => r.ts))}`,
		).toBeTruthy();
		expect(
			tokenTraceCacheStats().misses - afterSecond.misses >= 1,
			"the changed file must re-read and re-parse instead of serving the stale cache",
		).toBeTruthy();
	});

	it("token trace read cache: the rotated `.1` generation takes part in the fast-path fingerprint (both files must stay unchanged)", () => {
		const { paths } = freshProject("token-trace-read-cache-rotated");
		writeFileSync(`${paths.tokenTrace}.1`, `${JSON.stringify(makeRec(1, "old"))}\n`, "utf8");
		writeFileSync(paths.tokenTrace, `${JSON.stringify(makeRec(2, "new"))}\n`, "utf8");

		expect(readTokenTrace(paths).map((r) => r.ts), "precondition: both generations are read oldest first").toEqual([1, 2]);
		const before = tokenTraceCacheStats();
		expect(readTokenTrace(paths).map((r) => r.ts)).toEqual([1, 2]);
		const after = tokenTraceCacheStats();
		expect(
			after.hits - before.hits >= 2 && after.lockSkips > before.lockSkips,
			`both cached files should be served without a re-read/lock, actual ${JSON.stringify(after)}`,
		).toBeTruthy();

		// Rotating only the `.1` side (exact rotation shape: old main becomes `.1`, main is recreated) must invalidate.
		writeFileSync(`${paths.tokenTrace}.1`, `${JSON.stringify(makeRec(2, "new"))}\n`, "utf8");
		writeFileSync(paths.tokenTrace, "", "utf8");
		const rotated = readTokenTrace(paths);
		expect(
			rotated.length === 1 && rotated[0]!.ts === 2,
			`after rotation the current generation must be read, actual ${JSON.stringify(rotated.map((r) => r.ts))}`,
		).toBeTruthy();
	});
});

describe("token-trace-multi-tool-error-attribution", () => {
	const turn = (overrides: {
		ts?: number;
		turnIndex?: number;
		trigger: TokenTraceRecord["trigger"];
		toolCalls?: TokenTraceRecord["action"]["toolCalls"];
	}): TokenTraceRecord => ({
		version: 1,
		kind: "turn",
		ts: overrides.ts ?? 1_760_000_000_000,
		turnIndex: overrides.turnIndex ?? 0,
		agent: { name: "boss", codename: "Boss", role: "boss", department: "" },
		trigger: overrides.trigger,
		action: { stopReason: "toolUse", textChars: 0, thinkingChars: 0, toolCalls: overrides.toolCalls ?? [] },
		usage: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 100, total: 1100, cost: 0.01 },
		compression: { kind: "none" },
		durationMs: 100,
	});

	it("token trace multi-tool error: classifies every adjacent toolResult into chronological {name, chars} only for multi-result wakes while keeping from/prevToolResultChars", () => {
		const mixed = classifyTriggerFromMessages([
			{ role: "system", content: "base" },
			{ role: "assistant", content: "calling tools" },
			{ role: "toolResult", toolName: "read", isError: false, content: "1234567" },
			{ role: "toolResult", toolName: "edit", isError: true, content: "x".repeat(100) },
			{ role: "toolResult", toolName: "read", isError: false, content: "123" },
		]);
		expect(mixed).toEqual({
			kind: "tool_result",
			from: "edit",
			prevToolResults: [
				{ name: "read", chars: 7 },
				{ name: "edit", chars: 100 },
				{ name: "read", chars: 3 },
			],
			isError: true,
			prevToolResultChars: 110,
		});

		// Duplicate failing tools keep one entry per result in prevToolResults, while the display `from` stays deduped.
		const multiErr = classifyTriggerFromMessages([
			{ role: "system", content: "base" },
			{ role: "toolResult", toolName: "worktree", isError: true, content: "conflict" },
			{ role: "toolResult", toolName: "worktree", isError: true, content: "conflict 2" },
			{ role: "toolResult", toolName: "finish_task", isError: true, content: "unmerged" },
		]);
		expect(multiErr).toEqual({
			kind: "tool_result",
			from: "worktree,finish_task",
			prevToolResults: [
				{ name: "worktree", chars: "conflict".length },
				{ name: "worktree", chars: "conflict 2".length },
				{ name: "finish_task", chars: "unmerged".length },
			],
			isError: true,
			prevToolResultChars: "conflict".length + "conflict 2".length + "unmerged".length,
		});

		// Single-result wakes stay lean: no structured field, `from` + `prevToolResultChars` already describe the one result.
		expect(
			classifyTriggerFromMessages([
				{ role: "system", content: "base" },
				{ role: "toolResult", toolName: "read", isError: true, content: "12345" },
			]),
		).toEqual({ kind: "tool_result", from: "read", isError: true, prevToolResultChars: 5 });
		expect(
			classifyTriggerFromMessages([
				{ role: "system", content: "base" },
				{ role: "toolResult", toolName: "read", content: "12345" },
			]),
		).toEqual({ kind: "tool_result", from: "read", prevToolResultChars: 5 });
	});

	it("token trace multi-tool error: attributes each real result to its own tool (read 7 / edit 100 -> read avg 7, edit avg 100) and conserves the trigger total", () => {
		const summary = summarizeTokenTrace([
			turn({
				turnIndex: 0,
				trigger: { kind: "user", from: "user" },
				toolCalls: [
					{ name: "read", argsChars: 10 },
					{ name: "edit", argsChars: 20 },
				],
			}),
			// Mixed success (read 7) + failure (edit 100): `from` still names only the failing tool for display/key compat.
			turn({
				turnIndex: 1,
				trigger: {
					kind: "tool_result",
					from: "edit",
					prevToolResults: [
						{ name: "read", chars: 7 },
						{ name: "edit", chars: 100 },
					],
					isError: true,
					prevToolResultChars: 107,
				},
			}),
		]);
		expect(summary.byTool.some((t) => t.tool.includes(","))).toBe(false);
		expect(summary.byTool.every((t) => t.calls > 0)).toBe(true);
		expect(summary.byTool.map((t) => t.tool).sort()).toEqual(["edit", "read"]);
		expect(summary.byTool.find((t) => t.tool === "read")?.avgPrevResultChars).toBeCloseTo(7, 9);
		expect(summary.byTool.find((t) => t.tool === "edit")?.avgPrevResultChars).toBeCloseTo(100, 9);
		// Per-result conservation: 7 (read) + 100 (edit) == prevToolResultChars, counted once per result.
		expect(7 + 100).toBe(107);
		const trigger = summary.byTrigger.find((g) => g.triggerKey === "tool_result:edit");
		expect(trigger).toMatchObject({ kind: "tool_result", from: "edit", turns: 1, errors: 1 });
		expect(trigger?.avgPrevToolResultChars).toBeCloseTo(107, 9);
	});

	it("token trace multi-tool error: repeated tools average their own results, legacy multi-tool totals are not fabricated per tool, and single-tool/rotation behavior stays intact", () => {
		const summary = summarizeTokenTrace([
			turn({
				turnIndex: 0,
				trigger: { kind: "user", from: "user" },
				toolCalls: [
					{ name: "read", argsChars: 10 },
					{ name: "edit", argsChars: 20 },
				],
			}),
			// Repeated tool: two read results (5 and 9) average to 7 over 2 results.
			turn({
				turnIndex: 1,
				trigger: {
					kind: "tool_result",
					from: "read",
					prevToolResults: [
						{ name: "read", chars: 5 },
						{ name: "read", chars: 9 },
					],
					prevToolResultChars: 14,
				},
			}),
			// Legacy multi-tool record: comma-joined `from` + total only, so no per-tool attribution (never fabricate 25/25).
			turn({ turnIndex: 2, trigger: { kind: "tool_result", from: "read,edit", isError: true, prevToolResultChars: 50 } }),
			// Legacy single-tool record: attributed to its tool as before.
			turn({ turnIndex: 3, trigger: { kind: "tool_result", from: "read", isError: true, prevToolResultChars: 33 } }),
			// Rotation/record loss: trigger.from has no retained tool call at all -> never a zero-call bucket.
			turn({ turnIndex: 4, trigger: { kind: "tool_result", from: "grep", prevToolResultChars: 42 } }),
		]);

		expect(summary.byTool.map((t) => t.tool).sort()).toEqual(["edit", "read"]);
		expect(summary.byTool.every((t) => t.calls > 0)).toBe(true);
		// read: (5 + 9 + 33) / 3 = 47 / 3; edit: no attributed result (legacy multi-tool total skipped, stays 0).
		expect(summary.byTool.find((t) => t.tool === "read")?.avgPrevResultChars).toBeCloseTo(47 / 3, 9);
		expect(summary.byTool.find((t) => t.tool === "edit")?.avgPrevResultChars).toBe(0);
		// byTrigger keeps every tool_result turn's own total (including legacy multi-tool and rotation-lost ones).
		expect(summary.byTrigger.reduce((sum, g) => sum + (g.kind === "tool_result" ? g.turns : 0), 0)).toBe(4);
		const legacyKey = summary.byTrigger.find((g) => g.triggerKey === "tool_result:read,edit");
		expect(legacyKey).toMatchObject({ kind: "tool_result", from: "read,edit", turns: 1, errors: 1 });
		expect(legacyKey?.avgPrevToolResultChars).toBeCloseTo(50, 9);
		const readTrigger = summary.byTrigger.find((g) => g.triggerKey === "tool_result:read");
		expect(readTrigger).toMatchObject({ from: "read", turns: 2, errors: 1 });
		expect(readTrigger?.avgPrevToolResultChars).toBeCloseTo((14 + 33) / 2, 9);
		const grepTrigger = summary.byTrigger.find((g) => g.triggerKey === "tool_result:grep");
		expect(grepTrigger).toMatchObject({ from: "grep", turns: 1 });
		expect(grepTrigger?.avgPrevToolResultChars).toBeCloseTo(42, 9);
	});

	it("token trace multi-tool error: prevToolResults survives JSONL normalization and is deep-copied out of the parse cache", () => {
		const { paths } = freshProject("token-trace-prev-tool-results-roundtrip");
		writeFileSync(
			paths.tokenTrace,
			`${JSON.stringify(
				turn({
					turnIndex: 0,
					trigger: {
						kind: "tool_result",
						from: "read,edit",
						prevToolResults: [
							{ name: " read ", chars: 7 },
							{ name: "", chars: 5 },
							{ name: "edit", chars: 100 },
						],
						isError: true,
						prevToolResultChars: 107,
					},
				}),
			)}\n`,
			"utf8",
		);
		const first = readTokenTrace(paths);
		expect(first[0]!.trigger.prevToolResults).toEqual([
			{ name: "read", chars: 7 },
			{ name: "edit", chars: 100 },
		]);
		first[0]!.trigger.prevToolResults![0]!.chars = 999;
		first[0]!.trigger.prevToolResults!.push({ name: "ghost", chars: 1 });
		const second = readTokenTrace(paths);
		expect(second[0]!.trigger.prevToolResults, "parse cache must not leak mutated prevToolResults").toEqual([
			{ name: "read", chars: 7 },
			{ name: "edit", chars: 100 },
		]);
	});
});
