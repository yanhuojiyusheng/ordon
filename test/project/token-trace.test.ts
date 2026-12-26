import type { ChildProcess } from "node:child_process";
import { execFileSync, spawn } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import * as __load0 from "../../src/extension/retention.js";
import * as __load1 from "../../src/extension/steward.js";
import { acquireProjectLock, ProjectBusyError, withFileLock } from "../../src/project/lock.js";
import { createTeamDir, deleteTeamState, logLockPath, type StewardPaths, wipeStewardState } from "../../src/project/paths.js";
import * as __load3 from "../../src/rack/model-cost.js";
import * as __load4 from "../../src/rack/trace-extract.js";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import * as __load2 from "../../src/workflow/metrics.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import type { TokenTraceRecord } from "../../src/workflow/token-trace.js";
import * as traceMod from "../../src/workflow/token-trace.js";
import { freshProject } from "../helpers/fixture.js";

/** Run a `.ts` file directly in a child process: strip-types + the `.js`->`.ts` resolution fallback hook inside `src/`. */
const TS_LOADER = fileURLToPath(
	new URL("../helpers/ts-loader.mjs", import.meta.url),
);
const SRC_PREFIX = new URL("../../src/", import.meta.url).href;

/**
 * Wait until the child writes its signal file (the old runner's helper of the same name, kept local since only this domain uses it).
 * An early child exit or a timeout fails at once; unbounded spinning is forbidden.
 */
async function waitForChildFile(
	path: string,
	child: ChildProcess,
	timeoutMs = 12_000,
): Promise<string> {
	const deadline = Date.now() + timeoutMs;
	let seenExit: string | null = null;
	child.once("exit", (code, signal) => {
		seenExit = signal ? `signal=${signal}` : `code=${code}`;
	});
	const stderrChunks: string[] = [];
	child.stderr?.on("data", (chunk: Buffer) => {
		stderrChunks.push(String(chunk));
		if (stderrChunks.length > 32)
			stderrChunks.splice(0, stderrChunks.length - 32);
	});
	while (!existsSync(path)) {
		const exitCode = child.exitCode;
		const signalCode = child.signalCode;
		if (seenExit !== null || exitCode !== null || signalCode !== null) {
			throw new Error(
				`child process exited first (${seenExit ?? `code=${exitCode}, signal=${signalCode}`}), never wrote ${path}`,
			);
		}
		const left = deadline - Date.now();
		if (left <= 0) throw new Error(`waiting for ${path} timed out (${timeoutMs}ms)`);
		await new Promise((resolve) => setTimeout(resolve, Math.min(20, left)));
	}
	return readFileSync(path, "utf8");
}
const {
	DEFAULT_TOKEN_TRACE_MAX_BYTES,
	SessionTraceTracker,
	TRACE_CACHE_TTL_MS,
	appendTokenTrace,
	classifyTriggerFromMessages,
	classifyTurnCompression,
	extractAssistantAction,
	extractRawUsage,
	readTokenTrace,
	summarizeTokenTrace,
	tokenTraceFile,
	tokenTraceLockStats,
	tokenTraceMaxBytes,
} = traceMod;

it("token-trace: env vars default to on, support disabling/custom paths and merge reads across size-based rotation", () => {
	const { dir, paths } = freshProject("trace-env-rotate");

	expect(
		tokenTraceFile(paths, {}),
		"defaults on and lands in logs/token-trace.jsonl when the env var is unset",
	).toBe(paths.tokenTrace);
	for (const offVal of ["", "0", "false", "OFF", "none", "no"]) {
		expect(
			tokenTraceFile(paths, { PI_STEWARD_TOKEN_TRACE: offVal }),
			`value ${JSON.stringify(offVal)} should disable tracing`,
		).toBe(undefined);
	}
	for (const onVal of ["1", "true", "ON", "yes"]) {
		expect(
			tokenTraceFile(paths, { PI_STEWARD_TOKEN_TRACE: onVal }),
			`value ${onVal} should use the default path`,
		).toBe(paths.tokenTrace);
	}
	const customPath = join(dir, "custom", "my-trace.jsonl");
	expect(
		tokenTraceFile(paths, { PI_STEWARD_TOKEN_TRACE: customPath }),
		"custom path should take effect",
	).toBe(customPath);
	expect(tokenTraceMaxBytes({}), "default rotation cap should be 10MiB").toBe(
		DEFAULT_TOKEN_TRACE_MAX_BYTES,
	);
	expect(
		tokenTraceMaxBytes({ PI_STEWARD_TOKEN_TRACE_MAX_BYTES: "2048" }),
		"custom rotation cap should take effect",
	).toBe(2048);

	const makeRec = (idx: number, cost = 0.01): TokenTraceRecord => ({
		version: 1,
		kind: "turn",
		ts: 1000 + idx,
		agent: {
			name: "w1",
			codename: "Alex",
			role: "worker",
			department: "core",
			generation: 1,
		},
		trigger: { kind: "user", from: "user" },
		action: {
			stopReason: "stop",
			textChars: 20,
			thinkingChars: 0,
			toolCalls: [],
		},
		usage: {
			input: 100,
			cacheRead: 200,
			cacheWrite: 0,
			output: 50,
			total: 350,
			cost,
		},
		compression: { kind: "none" },
		durationMs: 120,
	});

	expect(
		appendTokenTrace(paths, makeRec(1), {
			env: { PI_STEWARD_TOKEN_TRACE: "0" },
		}),
		"must not write when disabled",
	).toBe(false);
	expect(
		!existsSync(paths.tokenTrace),
		"should not create a trace file after disabling",
	).toBeTruthy();

	// Force a tiny size threshold to verify .1 rotation and the merged read in readTokenTrace.
	for (let i = 1; i <= 6; i += 1) {
		expect(
			appendTokenTrace(paths, makeRec(i), { env: {}, maxBytes: 1024 }),
			"write should succeed",
		).toBe(true);
	}
	expect(
		existsSync(`${paths.tokenTrace}.1`),
		"should rotate an .1 backup after exceeding the threshold",
	).toBeTruthy();
	const all = readTokenTrace(paths, { env: {} });
	expect(
		all.length >= 6 || all.some((r) => r.ts === 1006),
		`merged read should see the latest and historical records: count=${all.length}`,
	).toBeTruthy();
	// Even when this environment disables new writes (0), readTokenTrace must still read back the existing history.
	const readWhileOff = readTokenTrace(paths, {
		env: { PI_STEWARD_TOKEN_TRACE: "0" },
	});
	expect(readWhileOff.length, "the disable-write env var should not hide existing trace history").toBe(
		all.length,
	);

	// A custom write path reads back too; corrupt lines are skipped tolerantly.
	appendTokenTrace(paths, makeRec(99), {
		env: { PI_STEWARD_TOKEN_TRACE: customPath },
	});
	mkdirSync(join(dir, "custom"), { recursive: true });
	writeFileSync(
		customPath,
		`${readFileSync(customPath, "utf8")}{broken-json\n`,
		"utf8",
	);
	const customRead = readTokenTrace(paths, {
		env: { PI_STEWARD_TOKEN_TRACE: customPath },
	});
	expect(
		customRead.length === 1 && customRead[0]!.ts === 1099,
		"skips corrupt lines and reads back via the custom path",
	).toBeTruthy();
});

it("token-trace: strictly follows M13 redaction and extracts tool metadata and trigger source accurately", () => {
	const { paths } = freshProject("trace-m13-redact");
	const SECRET_PROMPT = "SECRET_PROMPT_TOKEN_XYZ";
	const SECRET_CMD = "echo SECRET_BASH_KEY_999";
	const SECRET_OUT = "SECRET_TOOL_OUTPUT_888";
	const SECRET_THINK = "SECRET_THINKING_PROCESS_777";
	const SECRET_TEXT = "SECRET_ASSISTANT_REPLY_666";

	const tracker = new SessionTraceTracker();
	// An injected block at the tail must not mask the tool result and character count of the turn that really triggered it.
	tracker.onContext(
		[
			{
				role: "user",
				content: `[from boss]\nNew task t-sec-1: ${SECRET_PROMPT}`,
			},
			{
				role: "toolResult",
				toolName: "bash",
				isError: true,
				content: [{ type: "text", text: SECRET_OUT }],
			},
			{
				role: "custom",
				customType: "steward-context",
				content: "[STEWARD ACTIVE]",
			},
		],
		true,
	);
	tracker.onTurnStart(false, 10_000);
	tracker.onDelta(10_150);
	const payload = tracker.onAssistantMessageEnd(
		{
			role: "assistant",
			provider: "openai",
			model: "gpt-5.4",
			stopReason: "toolUse",
			content: [
				{ type: "thinking", thinking: SECRET_THINK },
				{ type: "text", text: SECRET_TEXT },
				{ type: "toolCall", name: "bash", arguments: { command: SECRET_CMD } },
				{
					type: "toolCall",
					name: "talk",
					arguments: {
						target: "w2",
						message: SECRET_PROMPT,
						taskId: "t-sec-1",
					},
				},
				{
					type: "toolCall",
					name: "report",
					arguments: { kind: "done", taskId: "t-sec-1", text: SECRET_TEXT },
				},
			],
			usage: {
				input: 120,
				cacheRead: 800,
				cacheWrite: 300,
				output: 90,
				reasoning: 40,
				totalTokens: 1310,
				cost: {
					input: 0.001,
					cacheRead: 0.0005,
					cacheWrite: 0.002,
					output: 0.004,
					total: 0.0075,
				},
			},
		},
		{ sessionId: "sess-sec", thinkingLevel: "high", now: 10_850 },
	);

	if (!payload) throw new Error("should produce a turn trace payload");
	expect(payload.kind === "turn", "should produce a turn trace payload").toBeTruthy();
	expect(
		payload.durationMs === 850 && payload.ttftMs === 150,
		`latency and TTFT anomaly: ${JSON.stringify(payload)}`,
	).toBeTruthy();
	expect(
		payload.trigger.kind === "tool_result" &&
			payload.trigger.from === "bash" &&
			payload.trigger.isError === true,
		"should recognize an errored tool result",
	).toBeTruthy();
	expect(payload.trigger.prevToolResultChars, "should record previous-turn tool result char count").toBe(
		SECRET_OUT.length,
	);
	expect(payload.cache?.stewardReanchored, "should record stewardReanchored").toBe(
		true,
	);
	expect(
		payload.action.thinkingChars === SECRET_THINK.length &&
			payload.action.textChars === SECRET_TEXT.length,
		"should record length only",
	).toBeTruthy();
	expect(payload.action.toolCalls.length, "should keep all 3 tool calls").toBe(3);
	expect(
		payload.action.toolCalls[1]!.target === "w2" &&
			payload.action.toolCalls[2]!.reportKind === "done",
		"should extract safe collaboration metadata",
	).toBeTruthy();
	expect(
		payload.usage.reasoning === 40 &&
			payload.usage.costBreakdown?.cacheWrite === 0.002,
		"should extract reasoning and cost split",
	).toBeTruthy();

	appendTokenTrace(paths, {
		version: 1,
		agent: { name: "w1", codename: "Alex", role: "worker", department: "core" },
		taskId: "t-sec-1",
		...payload,
	} as TokenTraceRecord);
	const rawDisk = readFileSync(paths.tokenTrace, "utf8");
	for (const secret of [
		SECRET_PROMPT,
		SECRET_CMD,
		SECRET_OUT,
		SECRET_THINK,
		SECRET_TEXT,
	]) {
		expect(
			!rawDisk.includes(secret),
			`persisted JSONL must never contain sensitive bodies or command args: ${secret}`,
		).toBeTruthy();
	}
});

it("token-trace: trigger source and Bili compression detection (tool_only / mixed / acp_marker / auto_fold / postFold)", () => {
	// 1) Recognising each inbound trigger kind (ignoring the trailing steward-context).
	const ctxTail = {
		role: "custom",
		customType: "steward-context",
		content: "[STEWARD ACTIVE]",
	};
	expect(
		classifyTriggerFromMessages([
			{ role: "user", content: "[talk from Ada]\nplease add more tests" },
			ctxTail,
		]).kind,
		"should recognize talk",
	).toBe("talk");
	expect(
		classifyTriggerFromMessages([
			{ role: "user", content: "[report/done from Alex]\ndone" },
		]).kind,
		"should recognize report",
	).toBe("report");
	expect(
		classifyTriggerFromMessages([
			{ role: "user", content: "[from boss]\nNew task t-1" },
		]).kind,
		"should recognize task_assign",
	).toBe("task_assign");
	expect(
		classifyTriggerFromMessages([
			{
				role: "custom",
				customType: "steward-wait",
				content: "[steward] waiting until due",
			},
		]).kind,
		"should recognize steward-wait",
	).toBe("wait_timeout");
	expect(
		classifyTriggerFromMessages([
			{
				role: "custom",
				customType: "steward-receipt",
				content: "[progress from Alex]\n50%",
			},
		]).kind,
		"should recognize steward-receipt",
	).toBe("receipt");
	expect(
		classifyTriggerFromMessages([
			{
				role: "custom",
				customType: "steward-handover",
				content: "[steward-handover 1]\nhandover",
			},
		]).kind,
		"should recognize steward-handover",
	).toBe("handover");

	// 2) Every Bili compression branch.
	const actionOnlyCompress = extractAssistantAction({
		content: [
			{
				type: "toolCall",
				name: "compress",
				arguments: { startRef: "m1", endRef: "m5" },
			},
		],
	});
	const cOnly = classifyTurnCompression({
		message: { content: [] },
		action: actionOnlyCompress,
		promptTokens: 20_000,
		prevPromptTokens: 19_000,
		biliDetails: { blocksCreated: 2, outcome: "ok" },
	});
	expect(
		cOnly.kind === "bili_tool_only" && cOnly.blocksCreated === 2,
		`pure Bili maintenance turn should be labeled bili_tool_only: ${JSON.stringify(cOnly)}`,
	).toBeTruthy();

	const actionMixed = extractAssistantAction({
		content: [
			{ type: "toolCall", name: "acp_status", arguments: {} },
			{ type: "toolCall", name: "read", arguments: { path: "a.ts" } },
		],
	});
	expect(
		classifyTurnCompression({
			message: { content: [] },
			action: actionMixed,
			promptTokens: 1000,
		}).kind,
		"mixed tool turn should be labeled bili_tool_mixed",
	).toBe("bili_tool_mixed");

	const cMarker = classifyTurnCompression({
		message: {
			content: [{ type: "text", text: "📦 [ACP] compressed 12 messages\nok" }],
		},
		action: { textChars: 40, thinkingChars: 0, toolCalls: [] },
		promptTokens: 5000,
		prevPromptTokens: 20_000,
	});
	expect(
		cMarker.kind === "bili_acp_marker" && cMarker.postFoldTurn === true,
		"ACP marker should be labeled bili_acp_marker and set postFoldTurn",
	).toBeTruthy();

	const cAuto = classifyTurnCompression({
		message: { content: [{ type: "text", text: "continuing" }] },
		action: { textChars: 10, thinkingChars: 0, toolCalls: [] },
		promptTokens: 9_000,
		prevPromptTokens: 25_000,
	});
	expect(
		cAuto.kind === "bili_auto_fold" && cAuto.postFoldTurn === true,
		"a prompt drop should be recognized as bili_auto_fold",
	).toBeTruthy();

	// 3) SessionTraceTracker: after a successful compress tool the next turn carries postFoldTurn; side_usage is not duplicated.
	const tracker = new SessionTraceTracker();
	tracker.onTurnStart(false, 100);
	tracker.onAssistantMessageEnd(
		{
			role: "assistant",
			content: [{ type: "toolCall", name: "compress", arguments: {} }],
			usage: {
				input: 50,
				cacheRead: 20_000,
				cacheWrite: 0,
				output: 30,
				cost: { total: 0.01 },
			},
		},
		{ now: 200 },
	);
	const toolEvt = tracker.onToolResult({
		toolName: "compress",
		isError: false,
		details: { outcome: "ok", blocksCreated: 1 },
		usage: { input: 500, output: 100, cost: 0.002 },
	});
	expect(
		toolEvt?.kind === "tool_usage" && toolEvt.usage.total === 600,
		"tool-provided usage should produce a tool_usage record",
	).toBeTruthy();

	tracker.onTurnStart(false, 300);
	const afterFold = tracker.onAssistantMessageEnd(
		{
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			usage: {
				input: 50,
				cacheRead: 3_000,
				cacheWrite: 4_000,
				output: 20,
				cost: { total: 0.02 },
			},
		},
		{ now: 400 },
	);
	expect(
		afterFold?.compression.postFoldTurn === true &&
			afterFold?.compression.blocksCreated === 1,
		`the turn after compress must automatically set postFoldTurn=true and keep blocksCreated: ${JSON.stringify(afterFold?.compression)}`,
	).toBeTruthy();

	// Zero-block compress (`outcome: "applied", blocksCreated: 0`) must keep blocksCreated=0 for telemetry without setting postFoldTurn=true.
	tracker.onToolResult({
		toolName: "compress",
		isError: false,
		details: { outcome: "applied", blocksCreated: 0 },
		content: [{ type: "text", text: "[Compression no-op: nothing was folded and nothing failed]" }],
	});
	tracker.onTurnStart(false, 450);
	const afterNoOp = tracker.onAssistantMessageEnd(
		{
			role: "assistant",
			content: [{ type: "text", text: "continuing" }],
			usage: { input: 50, cacheRead: 7_000, cacheWrite: 0, output: 20, cost: { total: 0.001 } },
		},
		{ now: 500 },
	);
	expect(
		afterNoOp?.compression.kind === "none" && afterNoOp?.compression.postFoldTurn === undefined,
		`zero-block compress must not mark the next turn as postFoldTurn: ${JSON.stringify(afterNoOp?.compression)}`,
	).toBeTruthy();

	const entries = [
		{
			type: "usage",
			id: "u-1",
			kind: "cache_warm",
			provider: "openai",
			model: "gpt-5.4",
			usage: { input: 200, output: 0, cacheWrite: 500, cost: 0.001 },
		},
	];
	expect(
		tracker.drainNewUsageEntries(entries).length,
		"the first pass should extract a previously unseen side_usage",
	).toBe(1);
	expect(
		tracker.drainNewUsageEntries(entries).length,
		"repeated scans must not emit the same UsageEntry twice",
	).toBe(0);
});

it("token-trace: multi-dimensional aggregation accurately splits business/Bili/compression cost, tool/communication edges and cache-miss root causes", () => {
	const records: TokenTraceRecord[] = [
		// 1) coldStart: w1's first turn
		{
			version: 1,
			kind: "turn",
			ts: 1000,
			agent: {
				name: "w1",
				codename: "Alex",
				role: "worker",
				department: "core",
			},
			model: { provider: "openai", id: "gpt-5.4" },
			trigger: { kind: "task_assign", from: "boss" },
			action: {
				stopReason: "toolUse",
				textChars: 30,
				thinkingChars: 0,
				toolCalls: [{ name: "bash", argsChars: 40 }],
			},
			usage: {
				input: 2000,
				cacheRead: 0,
				cacheWrite: 1000,
				output: 100,
				reasoning: 20,
				total: 3100,
				cost: 0.05,
			},
			compression: { kind: "none" },
			durationMs: 500,
		},
		// 2) stewardReanchor: w1's second turn pays cacheWrite because the state block got re-anchored
		{
			version: 1,
			kind: "turn",
			ts: 2000,
			agent: {
				name: "w1",
				codename: "Alex",
				role: "worker",
				department: "core",
			},
			model: { provider: "openai", id: "gpt-5.4" },
			trigger: {
				kind: "tool_result",
				from: "bash",
				prevToolResultChars: 12000,
			},
			action: {
				stopReason: "toolUse",
				textChars: 20,
				thinkingChars: 0,
				toolCalls: [{ name: "compress", argsChars: 60 }],
			},
			usage: {
				input: 500,
				cacheRead: 1000,
				cacheWrite: 2000,
				output: 80,
				total: 3580,
				cost: 0.04,
			},
			cache: {
				prevPromptTokens: 3000,
				promptDelta: 500,
				idleMs: 1000,
				stewardReanchored: true,
			},
			compression: {
				kind: "bili_tool_only",
				tools: ["compress"],
				blocksCreated: 2,
			},
			durationMs: 400,
		},
		// 3) postCompression: w1's third turn pays the post-fold rewrite tax + talk to r1
		{
			version: 1,
			kind: "turn",
			ts: 3000,
			agent: {
				name: "w1",
				codename: "Alex",
				role: "worker",
				department: "core",
			},
			model: { provider: "openai", id: "gpt-5.4" },
			trigger: {
				kind: "tool_result",
				from: "compress",
				prevToolResultChars: 120,
			},
			action: {
				stopReason: "stop",
				textChars: 100,
				thinkingChars: 0,
				toolCalls: [{ name: "talk", argsChars: 240, target: "r1" }],
			},
			usage: {
				input: 200,
				cacheRead: 400,
				cacheWrite: 1500,
				output: 300,
				total: 2400,
				cost: 0.03,
			},
			cache: { prevPromptTokens: 3500, promptDelta: -1400, idleMs: 1000 },
			compression: { kind: "none", postFoldTurn: true },
			durationMs: 600,
		},
		// 4) ttlExpired: r1 idle for over 5 minutes
		{
			version: 1,
			kind: "turn",
			ts: 400_000,
			agent: {
				name: "r1",
				codename: "Rita",
				role: "reviewer",
				department: "core",
			},
			model: { provider: "anthropic", id: "claude-sonnet-4" },
			trigger: { kind: "talk", from: "w1" },
			action: {
				stopReason: "stop",
				textChars: 500,
				thinkingChars: 200,
				toolCalls: [{ name: "report", argsChars: 400, reportKind: "done" }],
			},
			usage: {
				input: 1000,
				cacheRead: 0,
				cacheWrite: 3000,
				output: 900,
				reasoning: 400,
				total: 4900,
				cost: 0.08,
			},
			cache: {
				prevPromptTokens: 4000,
				promptDelta: 0,
				idleMs: TRACE_CACHE_TTL_MS + 10_000,
			},
			compression: { kind: "none" },
			durationMs: 1500,
		},
		// 5) Pi compaction bypass cost
		{
			version: 1,
			kind: "compaction",
			ts: 405_000,
			agent: { name: "boss", codename: "boss", role: "boss", department: "" },
			trigger: { kind: "compaction", from: "pi" },
			action: { textChars: 300, thinkingChars: 0, toolCalls: [] },
			usage: {
				input: 500,
				cacheRead: 0,
				cacheWrite: 0,
				output: 100,
				total: 600,
				cost: 0.01,
			},
			compression: { kind: "pi_compact", postFoldTurn: true },
			durationMs: 0,
		},
	];

	const s = summarizeTokenTrace(records);
	expect(
		s.totals.records === 5 &&
			s.totals.turns === 4 &&
			s.totals.compactions === 1,
		"count summary anomaly",
	).toBeTruthy();
	expect(
		Math.abs(s.totals.cost - 0.21),
		`total cost should be 0.21, actual ${s.totals.cost}`,
	).toBeLessThan(1e-9);
	const splitSum =
		s.costSplit.business.cost +
		s.costSplit.biliToolOnly.cost +
		s.costSplit.biliToolMixed.cost +
		s.costSplit.biliAutoAndPostFold.cost +
		s.costSplit.piCompact.cost +
		s.costSplit.toolAndSideUsage.cost;
	expect(
		Math.abs(splitSum - s.totals.cost),
		`cost split must sum exactly to the total cost: ${splitSum} vs ${s.totals.cost}`,
	).toBeLessThan(1e-9);
	expect(
		s.bili.toolOnlyTurns === 1 &&
			s.bili.postFoldTurns === 1 &&
			s.bili.blocksCreated === 2,
		`Bili stats anomaly: ${JSON.stringify(s.bili)}`,
	).toBeTruthy();
	expect(
		s.byAgent[0]!.name === "w1" && Math.abs(s.byAgent[0]!.cost - 0.12) < 1e-9,
		"members sort by cost descending",
	).toBeTruthy();
	expect(
		s.byTool.find((t) => t.tool === "bash")?.avgPrevResultChars,
		"should attribute previous-turn injected volume to the bash tool that produced it",
	).toBe(12000);
	expect(
		s.byTool.find((t) => t.tool === "compress")?.avgPrevResultChars,
		"should attribute compress result volume to the compress tool",
	).toBe(120);
	expect(
		s.byEdge.some(
			(e) => e.from === "w1" && e.to === "r1" && e.avgChars === 240,
		),
		"should count the w1 -> r1 communication edge",
	).toBeTruthy();
	expect(s.cacheHealth.causes.coldStart.count, "coldStart should be 1").toBe(1);
	expect(
		s.cacheHealth.causes.stewardReanchor.count,
		"stewardReanchor should be 1",
	).toBe(1);
	expect(
		s.cacheHealth.causes.postCompression.count,
		"postCompression should be 1",
	).toBe(1);
	expect(s.cacheHealth.causes.ttlExpired.count, "ttlExpired should be 1").toBe(1);
	expect(
		s.cacheHealth.topMisses.length,
		`there should be 3 non-cold-start miss events, actual ${s.cacheHealth.topMisses.length}`,
	).toBe(3);
	expect(
		s.cacheHealth.topMisses.map((m) => m.missedTokens).join(",") ===
			"4000,3100,2000" && s.cacheHealth.topMisses[0]!.input === 1000,
		`expensive misses should sort descending by actual missed volume and must not substitute input: ${JSON.stringify(s.cacheHealth.topMisses.map((m) => ({ missed: m.missedTokens, input: m.input })))}`,
	).toBeTruthy();
	// extractRawUsage compatibility sanity check
	expect(
		extractRawUsage({
			input: 1,
			output: 2,
			cacheRead: 3,
			cacheWrite: 4,
			cost: 0.5,
		}).total,
		"extractRawUsage should accept a scalar cost",
	).toBe(10);
});

it("token-trace: LiveContext.didReanchor correctly distinguishes cold start, reuse and reanchor", async () => {
	const { LiveContext } = __load0;
	const live = new LiveContext();
	const msg1 = { role: "user", content: "hi" };
	const msg2 = { role: "assistant", content: "ok" };

	live.apply("s1", [msg1], { state: "S1", scope: "task-1" });
	expect(live.didReanchor("s1"), "a cold-start first anchor should not be marked as reanchor").toBe(false);

	live.apply("s1", [msg1, msg2], { state: "S1", scope: "task-1" });
	expect(
		live.didReanchor("s1"),
		"same scope with unchanged prefix reuses the cache and should not be marked reanchor",
	).toBe(false);

	live.apply("s1", [msg1, msg2], { state: "S2", scope: "task-2" });
	expect(
		live.didReanchor("s1"),
		"didReanchor should be true when a scope change triggers reanchor",
	).toBe(true);

	live.apply("s1", [msg1, msg2], {
		state: "S2",
		scope: "task-2",
		reanchor: true,
	});
	expect(
		live.didReanchor("s1"),
		"didReanchor should be true when an explicit reanchor triggers it",
	).toBe(true);

	// A successful result from a third-party compression tool triggers transparent-compression re-anchoring.
	live.apply("s1", [msg1, msg2], { state: "S2", scope: "task-2" });
	expect(live.didReanchor("s1"), "a regular replay should fall back to false").toBe(false);
	live.apply(
		"s1",
		[
			msg1,
			msg2,
			{
				role: "toolResult",
				toolName: "compress",
				isError: false,
				details: { outcome: "ok", blocksCreated: 1 },
			},
		],
		{ state: "S2", scope: "task-2" },
	);
	expect(
		live.didReanchor("s1"),
		"didReanchor should be true when third-party transparent compression triggers reanchor",
	).toBe(true);
});

it("token-trace: StewardRuntime absorbs rack turn_trace events and completes role/department/taskId on disk", async () => {
	const { dir, paths } = freshProject("trace-runtime-absorb");
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Alex", role: "worker", department: "core" },
	]);
	saveTeam(paths, team);

	const rt = new StewardRuntime({ cwd: dir, deliverToBoss() {} });
	rt.start();
	rt.tracker.begin("w1", "t-trace-9");

	const emitMemberEvent = (
		member: string,
		event: Parameters<(typeof rt.pool.eventHandlers)[number]>[1],
	): void => {
		for (const handler of rt.pool.eventHandlers) handler(member, event);
	};
	expect(
		rt.pool.eventHandlers.length,
		"should register the pool.eventHandlers listener",
	).toBeGreaterThan(0);
	emitMemberEvent("w1", {
		kind: "turn_trace",
		generation: 1,
		trace: {
			kind: "turn",
			ts: 5000,
			sessionId: "mem-s1",
			turnIndex: 0,
			model: { provider: "openai", id: "gpt-5.4", thinkingLevel: "medium" },
			trigger: { kind: "task_assign", from: "boss" },
			action: {
				stopReason: "stop",
				textChars: 42,
				thinkingChars: 0,
				toolCalls: [],
			},
			usage: {
				input: 300,
				cacheRead: 700,
				cacheWrite: 0,
				output: 80,
				total: 1080,
				cost: 0.012,
			},
			compression: { kind: "none" },
			durationMs: 420,
		},
	});

	const rows = rt.tokenTraces();
	expect(rows.length, `should write 1 member trace, actual ${rows.length}`).toBe(1);
	expect(
		rows[0]!.agent.name === "w1" &&
			rows[0]!.agent.codename === "Alex" &&
			rows[0]!.agent.role === "worker" &&
			rows[0]!.agent.department === "core" &&
			rows[0]!.taskId === "t-trace-9" &&
			rows[0]!.usage.total === 1080,
		`member context and taskId completion error: ${JSON.stringify(rows[0])}`,
	).toBeTruthy();

	// Stale generation events must not be written.
	emitMemberEvent("w1", {
		kind: "turn_trace",
		generation: 99,
		trace: { ...rows[0], ts: 6000 },
	} as unknown as Parameters<(typeof rt.pool.eventHandlers)[number]>[1]);
	expect(rt.tokenTraces().length, "a stale-generation turn_trace should be ignored").toBe(1);

	// With the env var off, nothing new is written.
	const prev = process.env.PI_STEWARD_TOKEN_TRACE;
	process.env.PI_STEWARD_TOKEN_TRACE = "0";
	try {
		emitMemberEvent("w1", {
			kind: "turn_trace",
			generation: 1,
			trace: { ...rows[0], ts: 7000 },
		} as unknown as Parameters<(typeof rt.pool.eventHandlers)[number]>[1]);
		expect(
			rt.tokenTraces().length,
			"must not write new traces when PI_STEWARD_TOKEN_TRACE=0",
		).toBe(1);
	} finally {
		if (prev === undefined) delete process.env.PI_STEWARD_TOKEN_TRACE;
		else process.env.PI_STEWARD_TOKEN_TRACE = prev;
	}
	await rt.stopAndWait();
});

it("token-trace: boss extension hooks fully collect turn / tool_usage / compaction / side_usage without re-recording old history", async () => {
	const { default: install } = __load1;
	const { dir, paths } = freshProject("trace-boss-hooks");
	type Handler = (...args: unknown[]) => unknown;
	const handlers = new Map<string, Handler>();
	const handler = (name: string): Handler => {
		const fn = handlers.get(name);
		if (!fn) throw new Error(`extension did not register handler: ${name}`);
		return fn;
	};
	const pi = {
		on: (name: string, fn: Handler) => handlers.set(name, fn),
		registerCommand: (name: string, def: { handler: Handler }) =>
			handlers.set(`cmd:${name}`, def.handler),
		registerTool: (def: { name: string }) =>
			handlers.set(`tool:${def.name}`, def as unknown as Handler),
		appendEntry: () => {},
		sendMessage: () => {},
		sendUserMessage: () => {},
	};
	install(pi as unknown as ExtensionAPI);

	const sessionEntries: Record<string, unknown>[] = [
		{
			type: "usage",
			id: "old-warm-0",
			kind: "cache_warm",
			provider: "openai",
			model: "gpt-5.4",
			usage: { input: 999, output: 0, totalTokens: 999, cost: { total: 0.05 } },
		},
	];
	const ctx = {
		cwd: dir,
		hasUI: false,
		mode: "print",
		model: { provider: "openai", id: "gpt-5.4" },
		ui: {
			notify() {},
			confirm: async () => true,
			setStatus: () => {},
			setWidget: () => {},
			setFooter: () => {},
			setEditorComponent: () => {},
			theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
			input: async () => undefined,
		},
		sessionManager: {
			getSessionId: () => "boss-sess-1",
			getSessionFile: () => join(dir, "boss-sess-1.jsonl"),
			getEntries: () => sessionEntries,
		},
	};

	await handler("session_start")(
		{ type: "session_start", reason: "startup" },
		ctx,
	);
	await handler("cmd:steward")("start investigate battery drain", ctx);

	// 1) Main turn: context -> turn_start -> delta -> message_end + the new side_usage
	const baseMsgs = [{ role: "user", content: "[from user]\ninvestigate battery drain" }];
	handler("context_with_system")(
		{ type: "context_with_system", messages: baseMsgs },
		ctx,
	);
	handler("turn_start")(
		{ type: "turn_start", turnIndex: 0, timestamp: 1000 },
		ctx,
	);
	handler("message_update")({
		type: "message_update",
		message: { role: "assistant" },
		assistantMessageEvent: { type: "text_delta", delta: "ok" },
	});
	sessionEntries.push({
		type: "usage",
		id: "new-warm-1",
		kind: "cache_warm",
		provider: "openai",
		model: "gpt-5.4",
		usage: {
			input: 50,
			cacheWrite: 200,
			output: 0,
			totalTokens: 250,
			cost: { total: 0.002 },
		},
	});
	handler("message_end")(
		{
			type: "message_end",
			message: {
				role: "assistant",
				provider: "openai",
				model: "gpt-5.4",
				stopReason: "stop",
				content: [{ type: "text", text: "got it" }],
				usage: {
					input: 100,
					cacheRead: 400,
					cacheWrite: 0,
					output: 20,
					totalTokens: 520,
					cost: { total: 0.004 },
				},
			},
		},
		ctx,
	);

	// 2) tool_result with usage + session_compact with usage
	handler("tool_result")(
		{
			type: "tool_result",
			toolName: "compress",
			isError: false,
			usage: {
				input: 300,
				output: 60,
				totalTokens: 360,
				cost: { total: 0.003 },
			},
		},
		ctx,
	);
	handler("session_compact")(
		{
			type: "session_compact",
			compactionEntry: {
				summary: "summary",
				usage: {
					input: 400,
					output: 80,
					totalTokens: 480,
					cost: { total: 0.005 },
				},
			},
		},
		ctx,
	);

	await handler("session_shutdown")(
		{ type: "session_shutdown", reason: "quit" },
		ctx,
	);

	const rows = readTokenTrace(paths);
	const kinds = rows.map((r) => r.kind);
	expect(
		kinds.includes("turn") &&
			kinds.includes("side_usage") &&
			kinds.includes("tool_usage") &&
			kinds.includes("compaction"),
		`boss hooks should collect all four kinds of trace records, actual: ${JSON.stringify(kinds)}`,
	).toBeTruthy();
	expect(
		!rows.some((r) => r.kind === "side_usage" && r.usage.total === 999),
		"restoring a session must not re-record historical UsageEntry into traces",
	).toBeTruthy();
	expect(
		rows.every((r) => r.agent.name === "boss" && r.agent.role === "boss"),
		"boss trace records must identify the agent as boss",
	).toBeTruthy();
});

const analyzeScript = fileURLToPath(
	new URL("../../scripts/analyze-tokens.mjs", import.meta.url),
);

it("token-trace: analyze-tokens --file merges rotation files and outputs structured JSON plus a human-readable report", async () => {
	const { paths } = freshProject("analyze-cli-file");
	const makeRec = (
		overrides: Partial<TokenTraceRecord> = {},
	): TokenTraceRecord & Record<string, unknown> => ({
		version: 1,
		kind: "turn",
		ts: 1_760_000_000_000,
		agent: { name: "w1", codename: "Alex", role: "worker", department: "core" },
		model: { provider: "openai", id: "gpt-5.4" },
		trigger: { kind: "task_assign", from: "boss" },
		action: {
			stopReason: "toolUse",
			textChars: 30,
			thinkingChars: 0,
			toolCalls: [{ name: "talk", argsChars: 120, target: "r1" }],
		},
		usage: {
			input: 200,
			cacheRead: 800,
			cacheWrite: 0,
			output: 100,
			total: 1100,
			cost: 0.02,
		},
		cache: { prevPromptTokens: 900, promptDelta: 100 },
		compression: { kind: "none" },
		durationMs: 600,
		...overrides,
	});

	appendTokenTrace(paths, makeRec({ ts: 1000 }));
	writeFileSync(
		`${paths.tokenTrace}.1`,
		`${JSON.stringify(makeRec({ ts: 500, agent: { name: "r1", codename: "Rita", role: "reviewer", department: "review" }, compression: { kind: "bili_tool_only", tools: ["compress"], blocksCreated: 1 }, usage: { input: 100, cacheRead: 300, cacheWrite: 0, output: 50, total: 450, cost: 0.01 } }))}\n`,
		"utf8",
	);

	const jsonOut = execFileSync(
		process.execPath,
		[analyzeScript, "--file", paths.tokenTrace, "--json"],
		{ encoding: "utf8" },
	);
	const parsed = JSON.parse(jsonOut);
	expect(
		parsed.summary.totals.records,
		`should merge .1 and the current trace into 2 records, actual ${parsed.summary.totals.records}`,
	).toBe(2);
	expect(
		Math.abs(parsed.summary.totals.cost - 0.03),
		`merged total cost should be 0.03: ${parsed.summary.totals.cost}`,
	).toBeLessThan(1e-9);
	expect(
		parsed.summary.costSplit.business.count === 1 &&
			parsed.summary.costSplit.biliToolOnly.count === 1,
		"cost split bucket count anomaly",
	).toBeTruthy();
	expect(
		parsed.summary.byEdge.some(
			(e: Record<string, unknown>) =>
				e.from === "w1" && e.to === "r1" && e.count === 1,
		),
		"should count the w1 -> r1 communication edge",
	).toBeTruthy();

	const textOut = execFileSync(
		process.execPath,
		[analyzeScript, "--file", paths.tokenTrace, "--top", "5"],
		{ encoding: "utf8" },
	);
	expect(
		textOut.includes("[2] Top member spend") &&
			textOut.includes("[1] Cost attribution breakdown") &&
			textOut.includes("Alex(w1)"),
		`the text report is missing key sections: ${textOut}`,
	).toBeTruthy();
});

it("token-trace: analyze-tokens --sessions supports offline direct reads of Pi session JSONL and joins the roster", async () => {
	const { dir, paths } = freshProject("analyze-cli-sessions");
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Alex", role: "worker", department: "platform" },
	]);
	saveTeam(paths, team);

	const sessDir = join(paths.root, "sessions");
	mkdirSync(sessDir, { recursive: true });
	const w1Lines = [
		{
			type: "session",
			id: "sess-w1-offline",
			timestamp: "2026-12-01T10:00:00Z",
		},
		{
			type: "message",
			timestamp: 1000,
			message: { role: "user", content: "[talk from boss]\nfix a bug" },
		},
		{
			type: "message",
			timestamp: 2000,
			message: {
				role: "assistant",
				provider: "anthropic",
				model: "claude-sonnet",
				stopReason: "toolUse",
				content: [
					{ type: "toolCall", name: "compress", arguments: { goal: "shrink" } },
				],
				usage: {
					input: 300,
					cacheRead: 12000,
					cacheWrite: 0,
					output: 150,
					totalTokens: 12450,
					cost: { total: 0.04 },
				},
			},
		},
		{
			type: "message",
			timestamp: 2100,
			message: {
				role: "toolResult",
				toolName: "compress",
				isError: false,
				content: "ok",
				details: { blocksCreated: 2, outcome: "folded" },
				usage: {
					input: 200,
					output: 40,
					totalTokens: 240,
					cost: { total: 0.005 },
				},
			},
		},
		{
			type: "message",
			timestamp: 3000,
			message: {
				role: "assistant",
				provider: "anthropic",
				model: "claude-sonnet",
				stopReason: "toolUse",
				content: [
					{
						type: "toolCall",
						name: "talk",
						arguments: { target: "boss", text: "done" },
					},
				],
				usage: {
					input: 200,
					cacheRead: 4000,
					cacheWrite: 1500,
					output: 120,
					totalTokens: 5820,
					cost: { total: 0.03 },
				},
			},
		},
		{
			type: "usage",
			timestamp: 3500,
			kind: "cache_warm",
			provider: "anthropic",
			model: "claude-sonnet",
			usage: {
				input: 50,
				cacheWrite: 100,
				output: 0,
				totalTokens: 150,
				cost: { total: 0.002 },
			},
		},
	];
	writeFileSync(
		join(sessDir, "w1.jsonl"),
		`${w1Lines.map((l) => JSON.stringify(l)).join("\n")}\n`,
		"utf8",
	);

	const rawJson = execFileSync(
		process.execPath,
		[analyzeScript, "--cwd", dir, "--sessions", sessDir, "--json"],
		{ encoding: "utf8" },
	);
	const parsed = JSON.parse(rawJson);
	expect(
		parsed.summary.totals.turns === 2 &&
			parsed.summary.totals.toolUsages === 1 &&
			parsed.summary.totals.sideUsages === 1,
		`offline parse record count anomaly: ${JSON.stringify(parsed.summary.totals)}`,
	).toBeTruthy();
	expect(
		parsed.summary.bili.toolOnlyTurns === 1 &&
			parsed.summary.bili.postFoldTurns === 1 &&
			parsed.summary.bili.blocksCreated === 2,
		`offline Bili attribution anomaly: ${JSON.stringify(parsed.summary.bili)}`,
	).toBeTruthy();
	expect(
		parsed.summary.byAgent[0]?.codename === "Alex" &&
			parsed.summary.byAgent[0]?.role === "worker",
		`should join codenames and roles from team.json: ${JSON.stringify(parsed.summary.byAgent)}`,
	).toBeTruthy();
	expect(
		parsed.summary.byEdge.some(
			(e: Record<string, unknown>) => e.from === "w1" && e.to === "boss",
		),
		"should recognize the talk -> boss edge",
	).toBeTruthy();
});

// ---------------------------------------------------------------- concurrent rotation / read interleaving

/** On-disk record: around 600 bytes, so maxBytes=1024 makes every append rotate. */
const traceRecord = (
	ts: number,
	name = "w1",
): TokenTraceRecord & { self?: unknown } => ({
	version: 1,
	kind: "turn",
	ts,
	// Department name padded to 300 chars: one record is ~600 bytes, so two of them cross the 1024 rotation threshold.
	agent: {
		name,
		codename: name === "w1" ? "Alex" : "Hana",
		role: "worker",
		department: "core".padEnd(300, "."),
	},
	trigger: { kind: "user", from: "user" },
	action: {
		stopReason: "stop",
		textChars: 10,
		thinkingChars: 0,
		toolCalls: [],
	},
	usage: {
		input: 10,
		cacheRead: 0,
		cacheWrite: 0,
		output: 5,
		total: 15,
		cost: 0.001,
	},
	compression: { kind: "none" },
	durationMs: 10,
});
const TRACE_MAX_BYTES = 1024;

const readTraceTs = (paths: StewardPaths, includeRotated = true): number[] => {
	const collect = (file: string): number[] => {
		if (!existsSync(file)) return [];
		return readFileSync(file, "utf8")
			.split("\n")
			.filter((line) => line.trim())
			.map((line) => JSON.parse(line).ts);
	};
	return [
		...(includeRotated ? collect(`${paths.tokenTrace}.1`) : []),
		...collect(paths.tokenTrace),
	];
};

/** Fallback timeout for a child waiting on the release gate; must stay below `waitForChildFile`'s 12s wait cap. */
const PROBE_GATE_TIMEOUT_MS = 8_000;

/** Probe child: `child` lets the parent wait for the gate and clean up, `done` yields the stdout JSON after exit (a non-zero exit rejects). */
/** Probe stdout convention: {ok} for the rotation race, {ts} for read snapshots. */
interface ProbeResult {
	ok?: boolean;
	ts?: number[];
}

const spawnProbe = (
	source: string,
	env: Record<string, string>,
): { child: ChildProcess; done: Promise<ProbeResult> } => {
	const child = spawn(
		process.execPath,
		[
			"--experimental-strip-types",
			"--import",
			TS_LOADER,
			"--input-type=module",
			"-e",
			source,
		],
		{
			env: {
				...process.env,
				TRACE_SRC_PREFIX: SRC_PREFIX,
				...env,
				TRACE_GATE_TIMEOUT_MS: String(PROBE_GATE_TIMEOUT_MS),
			},
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	let out = "";
	let err = "";
	child.stdout.on("data", (chunk) => (out += chunk));
	child.stderr.on("data", (chunk) => (err += chunk));
	const done = new Promise<ProbeResult>((resolve, reject) => {
		child.on("error", reject);
		child.on("close", (code) => {
			if (code !== 0) {
				reject(new Error(`probe child process exit code ${code}: ${err.trim()}`));
				return;
			}
			try {
				resolve(out ? JSON.parse(out) : undefined);
			} catch (error) {
				reject(error);
			}
		});
	});
	// The parent may wait for the release signal before awaiting done; handle the rejection early to keep the assertion chain intact.
	done.catch(() => {});
	return { child, done };
};

/** Idempotent gate writes: the normal path and the post-failure cleanup share one gate without interfering. */
const openGate = (dir: string, name: string): void => {
	try {
		writeFileSync(join(dir, name), "1");
	} catch {
		// When the dir is already cleaned up, a failed gate write does not change the assertion outcome.
	}
};

/**
 * Clean up even when an assertion fails: release every gate first, then stop the children still alive.
 */
const cleanupProbes = (
	dir: string,
	probes: { child: ChildProcess }[],
): void => {
	for (const name of ["go", "reader-go", "locked-go"]) openGate(dir, name);
	for (const { child } of probes) {
		try {
			child.kill("SIGKILL");
		} catch {
			// The child has exited.
		}
	}
};

/** Only for scenes needing "give the writer a fixed window": waiting for the child to exit would mask lock contention. */
const sleep = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));

/** Shared child header: load the real build output by buildDir (`entry` picks which tracing entry to import). */
const probeHead = (entry: string): string => `
// Import as default (a CJS namespace object is writable), then sync the patch back to ESM bindings via syncBuiltinESMExports.
const fs = (await import("node:fs")).default;
const { syncBuiltinESMExports } = await import("node:module");
const { join } = await import("node:path");
// Relative .js imports inside src are mapped back to .ts by the ts-loader hook, so build the source URL directly here.
const load = (rel) => import(process.env.TRACE_SRC_PREFIX + rel.replace(/\.js$/, ".ts"));
const { ${entry} } = await load("workflow/token-trace.js");
const { stewardPaths } = await load("project/paths.js");
const dir = process.env.TRACE_DIR;
const paths = stewardPaths(dir);
const sleepCell = new Int32Array(new SharedArrayBuffer(4));
const gateTimeoutMs = Number(process.env.TRACE_GATE_TIMEOUT_MS);
const waitGate = (name) => {
	const deadline = Date.now() + gateTimeoutMs;
	while (!fs.existsSync(join(dir, name))) {
		// The parent must not hang forever when a child assertion fails or is interrupted: throw on timeout so the parent gets a non-zero exit at once.
		if (Date.now() >= deadline) throw new Error("probe timed out waiting for gate " + name + " (the parent process may have been interrupted)");
		Atomics.wait(sleepCell, 0, 0, 2);
	}
};
`;

/** Stop in place after taking the old stat: let another process complete a real rotation inside this window. */
const PAUSED_APPEND_PROBE = `${probeHead("appendTokenTrace")}
const record = JSON.parse(process.env.TRACE_RECORD);
const realStat = fs.statSync;
let paused = false;
fs.statSync = (target, ...rest) => {
	const stats = realStat(target, ...rest);
	if (!paused && String(target) === paths.tokenTrace) {
		paused = true;
		fs.writeFileSync(join(dir, "a-paused"), "1");
		waitGate("go");
	}
	return stats;
};
syncBuiltinESMExports();
// The race window deliberately lets the other side hold the lock for 100ms: give an explicit budget here, since this verifies "nothing lost after waiting" rather than a default short-budget give-up.
const ok = appendTokenTrace(paths, record, { env: {}, maxBytes: Number(process.env.TRACE_MAX_BYTES), lockBudgetMs: 500 });
process.stdout.write(JSON.stringify({ ok }));
`;

const PLAIN_APPEND_PROBE = `${probeHead("appendTokenTrace")}
const record = JSON.parse(process.env.TRACE_RECORD);
// Same: wait out A's 100ms lock window to verify the result of the rotation after lock serialization.
const ok = appendTokenTrace(paths, record, { env: {}, maxBytes: Number(process.env.TRACE_MAX_BYTES), lockBudgetMs: 500 });
fs.writeFileSync(join(dir, "b-done"), String(ok));
process.stdout.write(JSON.stringify({ ok }));
`;

/** Stop in place after reading the old .1: let the writer finish a rotation and an append inside this window. */
const PAUSED_READ_PROBE = `${probeHead("readTokenTrace")}
const realRead = fs.readFileSync;
let paused = false;
fs.readFileSync = (target, ...rest) => {
	const data = realRead(target, ...rest);
	if (!paused && String(target) === paths.tokenTrace + ".1") {
		paused = true;
		fs.writeFileSync(join(dir, "reader-paused"), "1");
		waitGate("reader-go");
	}
	return data;
};
syncBuiltinESMExports();
// Same: the read must wait for the PAUSED writer to release the lock (it pauses 100ms internally), which is what really verifies two generations of snapshots stay consistent.
const rows = readTokenTrace(paths, { env: {}, lockBudgetMs: 500 });
process.stdout.write(JSON.stringify({ ts: rows.map((r) => r.ts) }));
`;

it("token-trace: concurrent rotation by two processes keeps all history (the old implementation lost it, the fix does not)", async () => {
	const { dir, paths } = freshProject("trace-rotate-race");
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(paths.logs, { recursive: true });
	const seed = [1, 2, 3]
		.map((ts) => JSON.stringify(traceRecord(ts)))
		.join("\n");
	writeFileSync(paths.tokenTrace, `${seed}\n`, "utf8");
	expect(
		statSync(paths.tokenTrace).size,
		"precondition: the seed file must already exceed the rotation threshold",
	).toBeGreaterThanOrEqual(TRACE_MAX_BYTES);

	const env = {
		TRACE_SRC_PREFIX: SRC_PREFIX,
		TRACE_DIR: dir,
		TRACE_MAX_BYTES: String(TRACE_MAX_BYTES),
	};
	// A takes the "size over threshold" stat and stops; B completes a full rename + append inside that window.
	// Under the old implementation A renames again with its own stat on resume, overwriting the .1 history B just rotated out.
	const probes = [];
	try {
		const a = spawnProbe(PAUSED_APPEND_PROBE, {
			...env,
			TRACE_RECORD: JSON.stringify(traceRecord(4)),
		});
		probes.push(a);
		await waitForChildFile(join(dir, "a-paused"), a.child);
		const b = spawnProbe(PLAIN_APPEND_PROBE, {
			...env,
			TRACE_RECORD: JSON.stringify(traceRecord(5, "w2")),
		});
		probes.push(b);
		// B either writes through inside that window (old implementation) or gets blocked by the short lock (after the fix): only a 100ms window.
		await sleep(100);
		openGate(dir, "go");
		const [aRes, bRes] = await Promise.all([a.done, b.done]);
		expect(
			aRes.ok === true && bRes.ok === true,
			`both appends should succeed: A=${JSON.stringify(aRes)} B=${JSON.stringify(bRes)}`,
		).toBeTruthy();
		const ts = readTraceTs(paths);
		expect(
			ts.join(","),
			`rotation must not lose any history, actual ts=${JSON.stringify(ts)}`,
		).toBe("1,2,3,4,5");
	} finally {
		cleanupProbes(dir, probes);
	}
});

it("token-trace: interleaved rotation and reads return only complete snapshots from before or after rotation (never a spliced mixed stream)", async () => {
	const { dir, paths } = freshProject("trace-read-race");
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(paths.logs, { recursive: true });
	// The only legal snapshots are [1,2,3] before rotation and [2,3,4] after; splicing yields the record-missing [1,4].
	writeFileSync(
		`${paths.tokenTrace}.1`,
		`${JSON.stringify(traceRecord(1))}\n`,
		"utf8",
	);
	writeFileSync(
		paths.tokenTrace,
		`${[2, 3].map((ts) => JSON.stringify(traceRecord(ts))).join("\n")}\n`,
		"utf8",
	);
	expect(
		statSync(paths.tokenTrace).size,
		"precondition: the main file must already exceed the rotation threshold",
	).toBeGreaterThanOrEqual(TRACE_MAX_BYTES);

	const env = {
		TRACE_SRC_PREFIX: SRC_PREFIX,
		TRACE_DIR: dir,
		TRACE_MAX_BYTES: String(TRACE_MAX_BYTES),
	};
	const probes = [];
	try {
		const reader = spawnProbe(PAUSED_READ_PROBE, {
			...env,
			TRACE_RECORD: JSON.stringify(traceRecord(1)),
		});
		probes.push(reader);
		await waitForChildFile(join(dir, "reader-paused"), reader.child);
		const writer = spawnProbe(PLAIN_APPEND_PROBE, {
			...env,
			TRACE_RECORD: JSON.stringify(traceRecord(4, "w2")),
		});
		probes.push(writer);
		await sleep(100);
		openGate(dir, "reader-go");
		const [readRes, writeRes] = await Promise.all([reader.done, writer.done]);
		expect(writeRes.ok, `the writer should append successfully: ${JSON.stringify(writeRes)}`).toBe(
			true,
		);
		expect(
			readRes.ts!.join(","),
			`the read must be a consistent snapshot (pre-rotation [1,2,3]), actual ts=${JSON.stringify(readRes.ts)}`,
		).toBe("1,2,3");
		const after = readTraceTs(paths);
		expect(
			after.join(","),
			`the post-rotation legal snapshot should be [2,3,4], actual ${JSON.stringify(after)}`,
		).toBe("2,3,4");
	} finally {
		cleanupProbes(dir, probes);
	}
});

const LOCK_HOLDER_PROBE = `
const fs = (await import("node:fs")).default;
const { join } = await import("node:path");
const { acquireProjectLock } = await import(process.env.TRACE_SRC_PREFIX + "project/lock.ts");
const dir = process.env.TRACE_DIR;
const deadline = Date.now() + Number(process.env.TRACE_GATE_TIMEOUT_MS);
const release = acquireProjectLock(process.env.TRACE_LOCK_PATH, "exclusive");
fs.writeFileSync(join(dir, "locked"), "1");
const cell = new Int32Array(new SharedArrayBuffer(4));
while (!fs.existsSync(join(dir, "locked-go"))) {
	if (Date.now() >= deadline) throw new Error("lock-holding probe timed out waiting for release (the parent process may have been interrupted)");
	Atomics.wait(cell, 0, 0, 2);
}
release();
process.stdout.write(JSON.stringify({ ok: true }));
`;

it("token-trace: a long-held trace lock is abandoned within the default budget with the drop count visible, never blocking the main flow", async () => {
	const { dir, paths } = freshProject("trace-lock-budget");
	// Team trace logs use the permanent lock tree; the holder and writer must agree on the same mapped lock file.
	const lockPath = logLockPath(paths.tokenTrace);
	const probes = [];
	try {
		// Normal write within budget: with the lock free the default budget (50ms) succeeds first try, so tightening the budget must not drop routine records.
		expect(
			appendTokenTrace(paths, traceRecord(6), {
				env: {},
				maxBytes: TRACE_MAX_BYTES,
			}),
			"should write normally within the default budget while the lock is idle",
		).toBe(true);
		expect(readTraceTs(paths, false).join(","), "an in-budget write should land on disk").toBe("6");
		rmSync(paths.tokenTrace, { force: true });
		const before = tokenTraceLockStats();
		const holder = spawnProbe(LOCK_HOLDER_PROBE, {
			TRACE_SRC_PREFIX: SRC_PREFIX,
			TRACE_DIR: dir,
			TRACE_LOCK_PATH: lockPath,
		});
		probes.push(holder);
		await waitForChildFile(join(dir, "locked"), holder.child);
		// The default budget must be in the millisecond range: when the holder hangs for 2s, one append blocks at most a short budget instead of stalling the main thread for 500ms.
		const defaultStarted = Date.now();
		const defaultDropped = appendTokenTrace(paths, traceRecord(8), {
			env: {},
			maxBytes: TRACE_MAX_BYTES,
		});
		const defaultElapsed = Date.now() - defaultStarted;
		expect(defaultDropped, "a long-held lock should abandon this write within the default budget").toBe(
			false,
		);
		expect(
			defaultElapsed,
			`the default budget should return in the ~50ms range, actual block ${defaultElapsed}ms`,
		).toBeLessThan(200);
		expect(
			tokenTraceLockStats().appendTimeouts ?? 0,
			"over-budget drops must be counted (records cannot be dropped silently)",
		).toBeGreaterThanOrEqual((before.appendTimeouts ?? 0) + 1);
		const started = Date.now();
		const ok = appendTokenTrace(paths, traceRecord(7), {
			env: {},
			maxBytes: TRACE_MAX_BYTES,
			lockBudgetMs: 30,
		});
		const elapsed = Date.now() - started;
		expect(ok, "a long-held lock should abandon this write (return false)").toBe(false);
		expect(elapsed, `abandoning should finish within budget, actual elapsed ${elapsed}ms`).toBeLessThan(
			1000,
		);
		expect(readTraceTs(paths, false).length, "an abandoned write must not leave a partial record").toBe(
			0,
		);
		openGate(dir, "locked-go");
		await holder.done;
		expect(
			appendTokenTrace(paths, traceRecord(7), {
				env: {},
				maxBytes: TRACE_MAX_BYTES,
			}),
			"writes should resume after the lock is released",
		).toBe(true);
		expect(
			readTraceTs(paths, false).join(","),
			"the post-release append should land on disk normally",
		).toBe("7");
	} finally {
		cleanupProbes(dir, probes);
	}
});

it("token-trace: a busy lock yields a single-generation snapshot; reads only go lock-free when the lock is unwritable", async () => {
	const { dir, paths } = freshProject("trace-read-lock-degrade");
	// A serialisation error must fail aside too: record keeping must never throw into the main flow.
	const cyclic = traceRecord(9);
	cyclic.self = cyclic;
	expect(
		appendTokenTrace(paths, cyclic, { env: {}, maxBytes: TRACE_MAX_BYTES }),
		"a circular record should fail only this append (return false) and never throw",
	).toBe(false);
	expect(readTraceTs(paths, false).length, "a serialization failure must not leave any record behind").toBe(
		0,
	);
	mkdirSync(join(dir, ".pi/steward/logs"), { recursive: true });
	// Legal snapshots: [1,2,3] before rotation and [2,3] after; a mixed splice produces something more broken than merely missing records.
	writeFileSync(
		`${paths.tokenTrace}.1`,
		`${JSON.stringify(traceRecord(1))}\n`,
		"utf8",
	);
	writeFileSync(
		paths.tokenTrace,
		`${[2, 3].map((ts) => JSON.stringify(traceRecord(ts))).join("\n")}\n`,
		"utf8",
	);
	const lockPath = logLockPath(paths.tokenTrace);
	const probes = [];
	try {
		const holder = spawnProbe(LOCK_HOLDER_PROBE, {
			TRACE_SRC_PREFIX: SRC_PREFIX,
			TRACE_DIR: dir,
			TRACE_LOCK_PATH: lockPath,
		});
		probes.push(holder);
		await waitForChildFile(join(dir, "locked"), holder.child);
		// Lock busy beyond budget: read only the latest generation (the main file), never splice `.1` with the main file without the lock.
		const readBefore = tokenTraceLockStats();
		const busy = readTokenTrace(paths, { env: {}, lockBudgetMs: 20 });
		expect(
			tokenTraceLockStats().readTimeouts ?? 0,
			"over-budget read fallbacks must also be counted so lock contention stays visible",
		).toBeGreaterThanOrEqual((readBefore.readTimeouts ?? 0) + 1);
		expect(
			busy.map((r) => r.ts).join(","),
			`a busy lock should return only the main-file snapshot [2,3], actual ts=${JSON.stringify(busy.map((r) => r.ts))}`,
		).toBe("2,3");
		openGate(dir, "locked-go");
		await holder.done;
	} finally {
		cleanupProbes(dir, probes);
	}

	// Lock file cannot be created (a same-name dir simulates read-only / insufficient permission): with no concurrent writer it degrades to an unlocked full read.
	rmSync(lockPath, { force: true });
	mkdirSync(lockPath, { recursive: true });
	const unlockable = readTokenTrace(paths, { env: {}, lockBudgetMs: 20 });
	expect(
		unlockable.map((r) => r.ts).join(","),
		`an unwritable lock should read the whole segment lock-free [1,2,3], actual ts=${JSON.stringify(unlockable.map((r) => r.ts))}`,
	).toBe("1,2,3");
	rmSync(lockPath, { recursive: true, force: true });
});

it("token-trace: logLockPath maps team trace logs to .pi/steward-locks, including legacy paths, while custom paths keep siblings", () => {
	const { dir, paths } = freshProject("trace-log-lock-path");
	expect(logLockPath(paths.tokenTrace)).toBe(
		join(dir, ".pi", "steward-locks", "teams", "default", "logs", "token-trace.jsonl.lock"),
	);
	const legacy = join(dir, ".steward", "teams", "alpha", "logs", "token-trace.jsonl");
	expect(logLockPath(legacy)).toBe(
		join(dir, ".pi", "steward-locks", "teams", "alpha", "logs", "token-trace.jsonl.lock"),
	);
	const custom = join(dir, "custom", "trace.jsonl");
	expect(logLockPath(custom)).toBe(`${custom}.lock`);
});

it("token-trace: holding the trace lock across wipeStewardState keeps the lock file in place and exclusively held", () => {
	const { dir, paths } = freshProject("trace-lock-wipe");
	const lockPath = logLockPath(paths.tokenTrace);
	writeFileSync(paths.tokenTrace, "", "utf8");
	withFileLock(lockPath, () => {
		wipeStewardState(dir);
		expect(existsSync(paths.tokenTrace), "wipe should remove the team trace log").toBe(false);
		expect(existsSync(lockPath), "wipeStewardState must not unlink the permanent trace lock").toBe(true);
		expect(
			() => acquireProjectLock(lockPath, "exclusive"),
			"the trace lock must stay exclusively held after wipeStewardState",
		).toThrow(ProjectBusyError);
	});
	expect(() => acquireProjectLock(lockPath, "exclusive")()).not.toThrow();
});

it("token-trace: holding the trace lock across deleteTeamState keeps the lock file in place and exclusively held", () => {
	const { dir } = freshProject("trace-lock-delete");
	const teamPaths = createTeamDir(dir, "alpha");
	const lockPath = logLockPath(teamPaths.tokenTrace);
	mkdirSync(teamPaths.logs, { recursive: true });
	writeFileSync(teamPaths.tokenTrace, "", "utf8");
	withFileLock(lockPath, () => {
		deleteTeamState(dir, "alpha");
		expect(existsSync(teamPaths.root), "deleteTeamState should remove the named team directory").toBe(false);
		expect(existsSync(lockPath), "deleteTeamState must not unlink the permanent trace lock").toBe(true);
		expect(
			() => acquireProjectLock(lockPath, "exclusive"),
			"the trace lock must stay exclusively held after deleteTeamState",
		).toThrow(ProjectBusyError);
	});
	expect(() => acquireProjectLock(lockPath, "exclusive")()).not.toThrow();
});

/** Cold-read baseline: parse the ts sequence straight from the on-disk text, bypassing the module's parse cache entirely. */
const diskTs = (paths: StewardPaths, includeRotated = true): number[] => {
	const collect = (file: string): number[] => {
		if (!existsSync(file)) return [];
		return readFileSync(file, "utf8")
			.split(/\r?\n/)
			.filter((line) => line.trim())
			.flatMap((line) => {
				try {
					return [JSON.parse(line).ts];
				} catch {
					return [];
				}
			});
	};
	return [
		...(includeRotated ? collect(`${paths.tokenTrace}.1`) : []),
		...collect(paths.tokenTrace),
	];
};
const hotTs = (
	paths: StewardPaths,
	opts: Parameters<typeof readTokenTrace>[1] = {},
) =>
	readTokenTrace(paths, { env: {}, ...opts })
		.map((r) => r.ts)
		.join(",");
const writeRows = (file: string, rows: number[]): void =>
	writeFileSync(
		file,
		`${rows.map((ts) => JSON.stringify(traceRecord(ts))).join("\n")}\n`,
		"utf8",
	);

it("token-trace: the parse cache is reused only when the identity+version fingerprint matches exactly; same-inode rewrites always fully re-parse", () => {
	// Inside the hot-read window use the on-disk parse as the "cold read" baseline: if the cache can change what is observed, they diverge here.
	const coldAssert = (
		paths: StewardPaths,
		label: string,
		includeRotated = false,
	): string => {
		// The third argument must feed both the hot and the cold read; passing it only to the cold read makes the hot read see just the main file in "two generations" scenes and misjudge.
		const hot = hotTs(paths, { includeRotated });
		const cold = diskTs(paths, includeRotated).join(",");
		expect(hot, `${label}: a hot read must equal a cold read, hot=${hot} cold=${cold}`).toBe(
			cold,
		);
		return hot;
	};

	// A) Rollback scene: read [1,2] first, then rewrite the same inode in place as [9,2,3]. The old last line 2 and the
	//    offset are unchanged, so the first "tail read from the last-line anchor" version wrongly returned [1,2,3]; here it must return [9,2,3].
	const a = freshProject("trace-cache-rewrite-inplace");
	mkdirSync(join(a.dir, ".pi/steward/logs"), { recursive: true });
	writeRows(a.paths.tokenTrace, [1, 2]);
	const inoA = statSync(a.paths.tokenTrace).ino;
	expect(hotTs(a.paths), `the first read should be [1,2], actual ${hotTs(a.paths)}`).toBe("1,2");
	writeRows(a.paths.tokenTrace, [9, 2, 3]);
	expect(statSync(a.paths.tokenTrace).ino, "the fixture requires an in-place rewrite (same inode)").toBe(
		inoA,
	);
	expect(
		statSync(a.paths.tokenTrace).size,
		"the rewritten size should be greater than 0",
	).toBeGreaterThan(0);
	expect(
		coldAssert(a.paths, "same-inode rewrite with an unchanged last line"),
		"a same-inode rewrite must be fully re-parsed",
	).toBe("9,2,3");

	// B) First and last lines keep their position, only middle lines change and the size grows: [1,2,3] -> [1,9,3,4].
	//    The old last line 3 and the offset stay put, so any "first/last line sentinel" wrongly returns [1,2,3,4].
	const b = freshProject("trace-cache-rewrite-middle");
	mkdirSync(join(b.dir, ".pi/steward/logs"), { recursive: true });
	writeRows(b.paths.tokenTrace, [1, 2, 3]);
	const inoB = statSync(b.paths.tokenTrace).ino;
	expect(hotTs(b.paths), `the first read should be [1,2,3], actual ${hotTs(b.paths)}`).toBe(
		"1,2,3",
	);
	writeRows(b.paths.tokenTrace, [1, 9, 3, 4]);
	expect(statSync(b.paths.tokenTrace).ino, "the fixture requires an in-place rewrite (same inode)").toBe(
		inoB,
	);
	expect(
		coldAssert(b.paths, "same-inode rewrite of a middle line"),
		"a middle-line rewrite must be fully re-parsed",
	).toBe("1,9,3,4");

	// C) Same-inode same-size rewrite: the size is unchanged, so only an mtime/ctime fingerprint mismatch can force a reparse.
	const c = freshProject("trace-cache-same-size");
	mkdirSync(join(c.dir, ".pi/steward/logs"), { recursive: true });
	writeRows(c.paths.tokenTrace, [20, 21, 22]);
	const inoCs = statSync(c.paths.tokenTrace).ino;
	const sizeCs = statSync(c.paths.tokenTrace).size;
	expect(hotTs(c.paths), `the first read should be [20,21,22], actual ${hotTs(c.paths)}`).toBe(
		"20,21,22",
	);
	writeRows(c.paths.tokenTrace, [30, 31, 32]);
	const later = new Date(Date.now() + 1000);
	utimesSync(c.paths.tokenTrace, later, later); // Widen the mtime gap so quick consecutive writes cannot land in the same millisecond
	expect(statSync(c.paths.tokenTrace).ino, "the fixture requires the same inode").toBe(inoCs);
	expect(statSync(c.paths.tokenTrace).size, "the fixture requires the same size").toBe(sizeCs);
	expect(
		coldAssert(c.paths, "same-inode, same-size rewrite"),
		"a same-size rewrite must be fully re-parsed",
	).toBe("30,31,32");

	// D) In-place truncation (same inode, smaller): stale records must not survive.
	const d = freshProject("trace-cache-truncate");
	mkdirSync(join(d.dir, ".pi/steward/logs"), { recursive: true });
	writeRows(d.paths.tokenTrace, [40, 41, 42, 43]);
	expect(hotTs(d.paths), `the first read should have 4 records, actual ${hotTs(d.paths)}`).toBe(
		"40,41,42,43",
	);
	writeRows(d.paths.tokenTrace, [44]);
	expect(coldAssert(d.paths, "in-place truncation"), "truncation must return only the remaining records").toBe(
		"44",
	);
});

it("token-trace: the cache must not swallow appends/rotation/corrupt-line completions, nor leak across paths", () => {
	// 1) After an append the next read must see it at once.
	const e = freshProject("trace-cache-append");
	mkdirSync(join(e.dir, ".pi/steward/logs"), { recursive: true });
	writeRows(e.paths.tokenTrace, [1, 2]);
	expect(hotTs(e.paths)).toBe("1,2");
	appendFileSync(
		e.paths.tokenTrace,
		`${JSON.stringify(traceRecord(3))}\n`,
		"utf8",
	);
	expect(hotTs(e.paths), `an append must be visible immediately, actual ${hotTs(e.paths)}`).toBe(
		"1,2,3",
	);
	// The limit semantics are unchanged: still the last N entries.
	expect(
		hotTs(e.paths, { limit: 2 }),
		`limit=2 should take the last two records, actual ${hotTs(e.paths, { limit: 2 })}`,
	).toBe("2,3");
	// A cache hit must not change the aggregation semantics.
	expect(
		summarizeTokenTrace(readTokenTrace(e.paths, { env: {} })).totals.records,
		"the summary count must stay at 3 after a cache hit",
	).toBe(3);

	// 2) A half-written line is skipped; once completed into a legal line it must be read, without duplicating existing records.
	appendFileSync(e.paths.tokenTrace, '{"version":1,"kind":"turn"', "utf8"); // Truncated, with no trailing newline
	expect(hotTs(e.paths), `a corrupt half line should only be skipped, actual ${hotTs(e.paths)}`).toBe(
		"1,2,3",
	);
	appendFileSync(e.paths.tokenTrace, ',"ts":9}\n', "utf8"); // Still a field-missing corrupt line
	expect(
		hotTs(e.paths),
		`still invalid after completion, it should stay at 3 records, actual ${hotTs(e.paths)}`,
	).toBe("1,2,3");
	appendFileSync(
		e.paths.tokenTrace,
		`${JSON.stringify(traceRecord(4))}\n`,
		"utf8",
	);
	expect(
		hotTs(e.paths),
		`normal records after a corrupt line must be visible, actual ${hotTs(e.paths)}`,
	).toBe("1,2,3,4");

	// 3) Rotation swaps the inode: `.1` becomes the old main file and the main file is rebuilt, so the cache must follow.
	const f = freshProject("trace-cache-rotate");
	mkdirSync(join(f.dir, ".pi/steward/logs"), { recursive: true });
	writeRows(`${f.paths.tokenTrace}.1`, [1, 2]);
	writeRows(f.paths.tokenTrace, [3, 4, 5]);
	expect(hotTs(f.paths), `the two generations should merge to [1..5], actual ${hotTs(f.paths)}`).toBe(
		"1,2,3,4,5",
	);
	renameSync(f.paths.tokenTrace, `${f.paths.tokenTrace}.1`);
	writeRows(f.paths.tokenTrace, [8]);
	expect(hotTs(f.paths), `after rotation it must merge the new two generations, actual ${hotTs(f.paths)}`).toBe(
		"3,4,5,8",
	);
	expect(hotTs(f.paths), "a hot read after rotation must equal a cold read").toBe(
		diskTs(f.paths).join(","),
	);

	// 4) `.1` missing: read only the main file, and never return pre-rotation records left in the cache.
	rmSync(`${f.paths.tokenTrace}.1`, { force: true });
	expect(hotTs(f.paths), `without .1 only the main file should be returned, actual ${hotTs(f.paths)}`).toBe(
		"8",
	);

	// 5) Switching paths does not bleed: two different trace paths stay independent and alternating reads do not affect each other.
	const g1 = freshProject("trace-cache-switch-a");
	const g2 = freshProject("trace-cache-switch-b");
	mkdirSync(join(g1.dir, ".pi/steward/logs"), { recursive: true });
	mkdirSync(join(g2.dir, ".pi/steward/logs"), { recursive: true });
	writeRows(g1.paths.tokenTrace, [61]);
	writeRows(g2.paths.tokenTrace, [62, 63]);
	expect(
		hotTs(g1.paths) === "61" && hotTs(g2.paths) === "62,63",
		"each of the two first reads should be correct",
	).toBeTruthy();
	writeRows(g2.paths.tokenTrace, [64]);
	expect(hotTs(g1.paths), `switching back to the first path must not leak, actual ${hotTs(g1.paths)}`).toBe(
		"61",
	);
	expect(
		hotTs(g2.paths),
		`a rewrite on the second path must re-parse for itself, actual ${hotTs(g2.paths)}`,
	).toBe("64");
});

it("token-trace: cache eviction under interleaved multi-path reads does not affect correctness (bounded entries)", () => {
	// Entry cap 32: create 40 different paths, then read the earliest few again; each must still return its own file's content.
	const projects = [];
	for (let i = 0; i < 40; i += 1) {
		const p = freshProject(`trace-cache-many-${i}`);
		mkdirSync(join(p.dir, ".pi/steward/logs"), { recursive: true });
		writeRows(p.paths.tokenTrace, [1000 + i]);
		expect(hotTs(p.paths), `path ${i} first read should be correct`).toBe(String(1000 + i));
		projects.push(p);
	}
	expect(
		hotTs(projects[0]!.paths),
		"re-reading the earliest evicted entry must still return its own content",
	).toBe("1000");
	expect(hotTs(projects[39]!.paths), "the last path must still be correct").toBe("1039");
});

it("token-trace: returned values are independent; caller mutations must not write back into the cache or other callers' values", () => {
	const { dir, paths } = freshProject("trace-cache-isolation");
	mkdirSync(join(dir, ".pi/steward/logs"), { recursive: true });
	writeRows(paths.tokenTrace, [1, 2, 3]);

	const first = readTokenTrace(paths, { env: {} });
	expect(
		first.map((r) => r.agent.name).join(","),
		`the first-read codename should be w1, actual ${first.map((r) => r.agent.name)}`,
	).toBe("w1,w1,w1");
	// The caller mutates the object returned by the first round in place (including the nested agent / toolCalls / usage).
	for (const r of first) {
		r.agent.name = "tampered";
		r.usage.input = 999;
		r.action.toolCalls.push({ name: "injected", argsChars: 1 });
	}
	expect(first[0]!.agent.name, "in-place mutation should apply to the caller's own object").toBe(
		"tampered",
	);

	const second = readTokenTrace(paths, { env: {} });
	expect(
		second.map((r) => r.agent.name).join(","),
		`the second round must return the cached content, actual ${second.map((r) => r.agent.name)}`,
	).toBe("w1,w1,w1");
	expect(
		second.every((r) => r.usage.input === 10),
		"second-round usage must not be polluted by first-round mutations",
	).toBeTruthy();
	expect(
		second.every((r) => r.action.toolCalls.length === 0),
		`second-round toolCalls must not be polluted by first-round appends, actual ${JSON.stringify(second[0]!.action.toolCalls)}`,
	).toBeTruthy();
	// The two rounds must be distinct objects (otherwise mutations in the second leak back into the first and the cache).
	expect(second[0], "a cache hit must return a new object and must not share the same reference").not.toBe(
		first[0],
	);
	expect(second[0]!.agent, "the nested agent must also be a new object").not.toBe(
		first[0]!.agent,
	);

	// Mutate a third time; the fourth round must still be clean: no number of mutations may dirty the cache.
	second[0]!.agent.name = "tampered-again";
	expect(
		readTokenTrace(paths, { env: {} })[0]!.agent.name,
		"mutations from any round must never write back into the cache",
	).toBe("w1");
});

it("token-trace: reading 150k legal records from a single generation does not throw (avoiding spread-argument limits)", () => {
	const { dir, paths } = freshProject("trace-cache-huge");
	mkdirSync(join(dir, ".pi/steward/logs"), { recursive: true });
	// 150k legal short lines (version/kind/ts/agent.name only, ~65B each, ~9.3MB total):
	// the old `out.push(...records)` is exactly what hits the V8 argument limit and throws RangeError at that magnitude.
	const ROWS = 150_000;
	const baseTs = 100_000_000;
	const line = (ts: number): string =>
		`{"version":1,"kind":"turn","ts":${ts},"agent":{"name":"w1"}}`;
	const lines = [];
	for (let i = 1; i <= ROWS; i += 1) lines.push(line(baseTs + i));
	writeFileSync(paths.tokenTrace, `${lines.join("\n")}\n`, "utf8");
	expect(
		Math.abs(statSync(paths.tokenTrace).size / 1048576 - 9.3),
		`the fixture size should be about 9.3MB, actual ${(statSync(paths.tokenTrace).size / 1048576).toFixed(2)}MB`,
	).toBeLessThan(0.3);

	const cold = readTokenTrace(paths, { env: {} });
	expect(cold.length, `the cold-read count should be ${ROWS}, actual ${cold.length}`).toBe(ROWS);
	expect(cold.at(-1)?.ts, "the cold read must reach the last record").toBe(baseTs + ROWS);
	const hot = readTokenTrace(paths, { env: {} });
	expect(hot.length, `the cache-hit count should be ${ROWS}, actual ${hot.length}`).toBe(ROWS);
	expect(hot.at(-1)?.ts, "the cache hit must reach the last record").toBe(baseTs + ROWS);
	// Aggregation must work on large record sets too (summarize walks entry by entry without spreading).
	expect(
		summarizeTokenTrace(hot).totals.turns,
		"large-scale aggregation counts must be correct",
	).toBe(ROWS);
});

it("model-cost: on route fallback and hot model switch, reconcile against the newest rate table of the actually executed model instead of over-billing with the old table", async () => {
	const { extractSessionUsage } = __load2;
	const { reconcileUsageCost, resolveModelCostRates } = __load3;
	const { SessionTraceTracker } = __load4;

	const models = [
		{
			provider: "magpie",
			id: "group/sol",
			cost: { input: 2.0, output: 10.0, cacheRead: 0.1, cacheWrite: 0 },
		},
		{
			provider: "magpie",
			id: "codex/gpt-6.2-sol",
			cost: { input: 2.0, output: 10.0, cacheRead: 0.1, cacheWrite: 0 },
		},
		{
			provider: "magpie",
			id: "opendesign/deepseek-v4.1-flash-eco",
			cost: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 },
		},
		{
			provider: "magpie",
			id: "deepseek-v4.1-flash",
			cost: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 },
		},
		{
			provider: "anthropic",
			id: "claude-tiered",
			cost: {
				input: 3.0,
				output: 15.0,
				cacheRead: 0.3,
				cacheWrite: 3.75,
				tiers: [
					{
						inputTokensAbove: 200_000,
						input: 6.0,
						output: 22.5,
						cacheRead: 0.6,
						cacheWrite: 7.5,
					},
				],
			},
		},
	];
	// Simulate the front-end ModelRegistry (find + getAll)
	const registry = {
		find: (provider: string, id: string) =>
			models.find((m) => m.provider === provider && m.id === id),
		getAll: () => models,
	};
	// Simulate the Rack ModelRuntime (getModel + getModels)
	const runtimeRegistry = {
		getModel: (provider: string, id: string) =>
			models.find((m) => m.provider === provider && m.id === id),
		getModels: () => models,
	};

	// 1) Reproduce turns 1072 & 1086: upstream priced group/sol (2.0/10.0/0.1) at $0.1795 / $0.1596,
	//    but the real responseModel is opendesign/deepseek-v4.1-flash-eco (0.15/0.6/0.003), so it should be recomputed as ~$0.0133 / ~$0.0118.
	const tracker = new SessionTraceTracker();
	const msg1072 = {
		role: "assistant",
		provider: "magpie",
		model: "group/sol",
		responseModel: "opendesign/deepseek-v4.1-flash-eco",
		stopReason: "toolUse",
		content: [],
		usage: {
			input: 86619,
			output: 397,
			cacheRead: 22528,
			cacheWrite: 0,
			totalTokens: 109544,
			cost: {
				input: 0.173238,
				output: 0.00397,
				cacheRead: 0.0022528,
				cacheWrite: 0,
				total: 0.1794608,
				totalFromProvider: false,
			},
		},
	};
	const msg1086 = {
		role: "assistant",
		provider: "magpie",
		model: "group/sol",
		responseModel: "opendesign/deepseek-v4.1-flash-eco",
		stopReason: "toolUse",
		content: [],
		usage: {
			input: 77766,
			output: 164,
			cacheRead: 24576,
			cacheWrite: 0,
			totalTokens: 102506,
			cost: {
				input: 0.155532,
				output: 0.00164,
				cacheRead: 0.0024576,
				cacheWrite: 0,
				total: 0.1596296,
				totalFromProvider: false,
			},
		},
	};
	const t1072 = tracker.onAssistantMessageEnd(msg1072, {
		sessionId: "s-boss",
		thinkingLevel: "max",
		modelRegistry: registry,
	});
	const t1086 = tracker.onAssistantMessageEnd(msg1086, {
		sessionId: "s-boss",
		thinkingLevel: "max",
		modelRegistry: registry,
	});
	expect(
		t1072 !== undefined && Math.abs(t1072!.usage.cost - 0.013298634) < 1e-8,
		`turn 1072 should reconcile to $0.0133 instead of the old table's $0.1795: ${JSON.stringify(t1072?.usage)}`,
	).toBeTruthy();
	expect(
		t1072!.model?.id === "opendesign/deepseek-v4.1-flash-eco" &&
			t1072!.model?.requestedId === "group/sol",
		`the trace should record the real model id and the requested model requestedId: ${JSON.stringify(t1072!.model)}`,
	).toBeTruthy();
	expect(
		t1086 && Math.abs(t1086.usage.cost - 0.011837028) < 1e-8,
		`turn 1086 should reconcile to $0.0118 instead of the old table's $0.1596: ${JSON.stringify(t1086?.usage)}`,
	).toBeTruthy();

	// 2) Upstream prefix stripping: responseModel = "workbuddy/deepseek-v4.1-flash" resolves to the bare id "deepseek-v4.1-flash" under the same provider
	const prefixRates = resolveModelCostRates(runtimeRegistry, {
		provider: "magpie",
		requestedModel: "group/sol",
		responseModel: "workbuddy/deepseek-v4.1-flash",
	});
	expect(
		prefixRates &&
			prefixRates.input === 0.15 &&
			prefixRates.cacheRead === 0.003,
		`prefix stripping should hit the bare-model rate: ${JSON.stringify(prefixRates)}`,
	).toBeTruthy();

	// 3) A hot model switch mid-session (no responseModel, message.model already switched while the old cost still used the old table) must be recomputed against the live registry too
	const hotSwitched = reconcileUsageCost(
		{
			input: 100_000,
			output: 1_000,
			cacheRead: 0,
			cacheWrite: 0,
			cost: {
				input: 0.2,
				output: 0.01,
				cacheRead: 0,
				cacheWrite: 0,
				total: 0.21,
				totalFromProvider: false,
			},
		},
		{
			provider: "magpie",
			requestedModel: "opendesign/deepseek-v4.1-flash-eco",
			registry,
		},
	);
	expect(
		Math.abs(hotSwitched.cost - 0.0156),
		`after a hot model switch it should recompute to $0.0156 at the new model's rate: ${JSON.stringify(hotSwitched)}`,
	).toBeLessThan(1e-8);

	// 4) Provider-authoritative billing (totalFromProvider: true) is never overwritten
	const providerBilled = reconcileUsageCost(
		{
			input: 100_000,
			output: 1_000,
			cacheRead: 0,
			cacheWrite: 0,
			cost: {
				input: 0.05,
				output: 0.02,
				cacheRead: 0,
				cacheWrite: 0,
				total: 0.07,
				totalFromProvider: true,
			},
		},
		{
			provider: "magpie",
			requestedModel: "group/sol",
			responseModel: "opendesign/deepseek-v4.1-flash-eco",
			registry,
		},
	);
	expect(
		Math.abs(providerBilled.cost - 0.07),
		`provider-authoritative billing must not be overridden: ${JSON.stringify(providerBilled)}`,
	).toBeLessThan(1e-9);

	// 5) Tiered billing (tiers) and the 2x rate for 1h long-cache writes share one source with Pi calculateCost
	const tiered = reconcileUsageCost(
		{
			input: 100_000,
			output: 1_000,
			cacheRead: 150_000,
			cacheWrite: 10_000,
			cacheWrite1h: 4_000,
			cost: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				total: 0,
				totalFromProvider: false,
			},
		},
		{ provider: "anthropic", requestedModel: "claude-tiered", registry },
	);
	// inputTokens = 260k > 200k hits the second tier (6, 22.5, 0.6, 7.5); shortWrite=6k@7.5, longWrite=4k@(6*2=12)
	const expectedTiered =
		(100_000 * 6 + 1_000 * 22.5 + 150_000 * 0.6 + 6_000 * 7.5 + 4_000 * 12) /
		1e6;
	expect(
		Math.abs(tiered.cost - expectedTiered),
		`tiered and 1h long-cache billing should match exactly: ${tiered.cost} vs ${expectedTiered}`,
	).toBeLessThan(1e-9);

	// 6) extractSessionUsage (Boss /steward cost and TUI stats) reconciles the same way instead of inflating 185 turns 13-33x
	const sessionEntries = [
		{ type: "message", message: msg1072 },
		{ type: "message", message: msg1086 },
	];
	const rawSum = extractSessionUsage(sessionEntries);
	const reconciledSum = extractSessionUsage(sessionEntries, registry);
	expect(
		rawSum && Math.abs(rawSum.cost - (0.1794608 + 0.1596296)) < 1e-7,
		"without a registry, the original billed value is kept for backward compatibility",
	).toBeTruthy();
	expect(
		reconciledSum &&
			Math.abs(reconciledSum.cost - (0.013298634 + 0.011837028)) < 1e-7,
		`with a registry the session total should reconcile to ~$0.0251: ${JSON.stringify(reconciledSum)}`,
	).toBeTruthy();
});

it("token-trace: multi-tool error attributes the failing tool (not the last tool), skips mid-conversation system patches, and preserves stewardReanchored across worktree release-dir", () => {
	const { LiveContext } = __load0;
	const { classifyTriggerFromMessages } = __load4;
	// 1) Multi-tool turn where an earlier tool errored and the final tool succeeded: must attribute the failing tool.
	const bossBatch = classifyTriggerFromMessages([
		{ role: "system", content: "base system" },
		{ role: "user", content: "dispatch" },
		{ role: "assistant", content: "calling tools" },
		{ role: "toolResult", toolName: "create_task", isError: false, content: "ok" },
		{ role: "toolResult", toolName: "board", isError: true, content: "board too long" },
		{ role: "toolResult", toolName: "hire", isError: false, content: "hired" },
		{ role: "custom", customType: "steward-context", content: "[STEWARD ACTIVE]" },
	]);
	expect(bossBatch).toEqual({
		kind: "tool_result",
		from: "board",
		prevToolResults: [
			{ name: "create_task", chars: 2 },
			{ name: "board", chars: 14 },
			{ name: "hire", chars: 5 },
		],
		isError: true,
		prevToolResultChars: 2 + 14 + 5,
	});

	// Multiple failing tools are joined in chronological order without duplicates.
	const multiErr = classifyTriggerFromMessages([
		{ role: "system", content: "base" },
		{ role: "toolResult", toolName: "worktree", isError: true, content: "conflict" },
		{ role: "toolResult", toolName: "worktree", isError: true, content: "conflict 2" },
		{ role: "toolResult", toolName: "finish_task", isError: true, content: "unmerged" },
	]);
	expect(multiErr.from).toBe("worktree,finish_task");
	expect(multiErr.prevToolResults).toEqual([
		{ name: "worktree", chars: "conflict".length },
		{ name: "worktree", chars: "conflict 2".length },
		{ name: "finish_task", chars: "unmerged".length },
	]);
	expect(multiErr.isError).toBe(true);

	// 2) Mid-conversation `role: "system"` delta patch (e.g. toolsAdded: [compress]) must not mask preceding toolResult as unknown.
	const withMidSystemPatch = classifyTriggerFromMessages([
		{ role: "system", content: "base system" },
		{ role: "user", content: "[from boss]\nNew task t-1" },
		{ role: "assistant", content: "running bash" },
		{ role: "toolResult", toolName: "bash", isError: false, content: "ok 1" },
		{ role: "toolResult", toolName: "bash", isError: false, content: "ok 2" },
		{ role: "system", content: "", toolsAdded: [{ name: "compress" }] },
		{ role: "custom", customType: "steward-context", content: "[STEWARD ACTIVE]" },
	]);
	expect(withMidSystemPatch).toEqual({
		kind: "tool_result",
		from: "bash",
		prevToolResults: [
			{ name: "bash", chars: 4 },
			{ name: "bash", chars: 4 },
		],
		prevToolResultChars: 8,
	});

	// 3) LiveContext.markDetached (called on worktree release-dir) keeps stewardReanchored: true when the same non-empty session reopens for the next task.
	const live = new LiveContext();
	const msg1 = [{ role: "user", content: "[from boss]\nNew task t-1" }];
	live.apply("w1", msg1, { state: "[STEWARD ACTIVE t-1]", scope: "s1" });
	expect(live.didReanchor("w1"), "first anchor on cold start is not a re-anchor").toBe(false);

	live.markDetached("w1");
	const msg2 = [
		...msg1,
		{ role: "assistant", content: "finished t-1" },
		{ role: "user", content: "[from boss]\nNew task t-2" },
	];
	live.apply("w1", msg2, { state: "[STEWARD ACTIVE t-2]", scope: "s2", reanchor: true });
	expect(live.didReanchor("w1"), "re-anchoring after worktree release-dir must report stewardReanchored: true").toBe(true);

	// Subsequent same-scope turn stays frozen and does not report reanchor.
	live.apply("w1", [...msg2, { role: "assistant", content: "working" }], { state: "[STEWARD ACTIVE t-2]", scope: "s2" });
	expect(live.didReanchor("w1")).toBe(false);
});
