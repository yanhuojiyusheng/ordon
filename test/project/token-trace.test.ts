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
import type { StewardPaths } from "../../src/project/paths.js";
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
				`子进程先退出了（${seenExit ?? `code=${exitCode}, signal=${signalCode}`}），没写出 ${path}`,
			);
		}
		const left = deadline - Date.now();
		if (left <= 0) throw new Error(`等 ${path} 超时（${timeoutMs}ms）`);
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

it("token-trace：环境变量默认开启、支持关闭/自定义路径与按体积轮转合并读取", () => {
	const { dir, paths } = freshProject("trace-env-rotate");

	expect(
		tokenTraceFile(paths, {}),
		"未设环境变量时默认开启并落入 logs/token-trace.jsonl",
	).toBe(paths.tokenTrace);
	for (const offVal of ["", "0", "false", "OFF", "none", "no"]) {
		expect(
			tokenTraceFile(paths, { PI_STEWARD_TOKEN_TRACE: offVal }),
			`值 ${JSON.stringify(offVal)} 应关闭追踪`,
		).toBe(undefined);
	}
	for (const onVal of ["1", "true", "ON", "yes"]) {
		expect(
			tokenTraceFile(paths, { PI_STEWARD_TOKEN_TRACE: onVal }),
			`值 ${onVal} 应使用默认路径`,
		).toBe(paths.tokenTrace);
	}
	const customPath = join(dir, "custom", "my-trace.jsonl");
	expect(
		tokenTraceFile(paths, { PI_STEWARD_TOKEN_TRACE: customPath }),
		"自定义路径应生效",
	).toBe(customPath);
	expect(tokenTraceMaxBytes({}), "默认轮转上限应为 10MiB").toBe(
		DEFAULT_TOKEN_TRACE_MAX_BYTES,
	);
	expect(
		tokenTraceMaxBytes({ PI_STEWARD_TOKEN_TRACE_MAX_BYTES: "2048" }),
		"自定义轮转上限应生效",
	).toBe(2048);

	const makeRec = (idx: number, cost = 0.01): TokenTraceRecord => ({
		version: 1,
		kind: "turn",
		ts: 1000 + idx,
		agent: {
			name: "w1",
			codename: "阿岩",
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
		"关闭时不得写入",
	).toBe(false);
	expect(
		!existsSync(paths.tokenTrace),
		"关闭后不应创建 trace 文件",
	).toBeTruthy();

	// Force a tiny size threshold to verify .1 rotation and the merged read in readTokenTrace.
	for (let i = 1; i <= 6; i += 1) {
		expect(
			appendTokenTrace(paths, makeRec(i), { env: {}, maxBytes: 1024 }),
			"写入应成功",
		).toBe(true);
	}
	expect(
		existsSync(`${paths.tokenTrace}.1`),
		"超过阈值后应轮转出 .1 备份",
	).toBeTruthy();
	const all = readTokenTrace(paths, { env: {} });
	expect(
		all.length >= 6 || all.some((r) => r.ts === 1006),
		`合并读取应能读到最新与历史记录：count=${all.length}`,
	).toBeTruthy();
	// Even when this environment disables new writes (0), readTokenTrace must still read back the existing history.
	const readWhileOff = readTokenTrace(paths, {
		env: { PI_STEWARD_TOKEN_TRACE: "0" },
	});
	expect(readWhileOff.length, "关闭写入环境变量不应隐藏已有追踪历史").toBe(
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
		"损坏行跳过且自定义路径可读回",
	).toBeTruthy();
});

it("token-trace：严格遵循 M13 脱敏口径且准确提取工具元数据与触发源", () => {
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
				content: `[from boss]\n新增任务 t-sec-1：${SECRET_PROMPT}`,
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

	if (!payload) throw new Error("应产出 turn 追踪载荷");
	expect(payload.kind === "turn", "应产出 turn 追踪载荷").toBeTruthy();
	expect(
		payload.durationMs === 850 && payload.ttftMs === 150,
		`耗时与 TTFT 异常：${JSON.stringify(payload)}`,
	).toBeTruthy();
	expect(
		payload.trigger.kind === "tool_result" &&
			payload.trigger.from === "bash" &&
			payload.trigger.isError === true,
		"应识别出错的工具返回",
	).toBeTruthy();
	expect(payload.trigger.prevToolResultChars, "应记录上轮工具返回字符数").toBe(
		SECRET_OUT.length,
	);
	expect(payload.cache?.stewardReanchored, "应记录 stewardReanchored").toBe(
		true,
	);
	expect(
		payload.action.thinkingChars === SECRET_THINK.length &&
			payload.action.textChars === SECRET_TEXT.length,
		"应只记录长度",
	).toBeTruthy();
	expect(payload.action.toolCalls.length, "应保留全部 3 个工具调用").toBe(3);
	expect(
		payload.action.toolCalls[1]!.target === "w2" &&
			payload.action.toolCalls[2]!.reportKind === "done",
		"应提取安全协作元数据",
	).toBeTruthy();
	expect(
		payload.usage.reasoning === 40 &&
			payload.usage.costBreakdown?.cacheWrite === 0.002,
		"应提取 reasoning 与费用拆分",
	).toBeTruthy();

	appendTokenTrace(paths, {
		version: 1,
		agent: { name: "w1", codename: "阿岩", role: "worker", department: "core" },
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
			`落盘 JSONL 严禁出现敏感正文或命令参数：${secret}`,
		).toBeTruthy();
	}
});

it("token-trace：触发源与 Bili 压缩识别（tool_only / mixed / acp_marker / auto_fold / postFold）", () => {
	// 1) Recognising each inbound trigger kind (ignoring the trailing steward-context).
	const ctxTail = {
		role: "custom",
		customType: "steward-context",
		content: "[STEWARD ACTIVE]",
	};
	expect(
		classifyTriggerFromMessages([
			{ role: "user", content: "[talk from 阿管]\n请补测" },
			ctxTail,
		]).kind,
		"应识别 talk",
	).toBe("talk");
	expect(
		classifyTriggerFromMessages([
			{ role: "user", content: "[report/done from 阿岩]\n完成" },
		]).kind,
		"应识别 report",
	).toBe("report");
	expect(
		classifyTriggerFromMessages([
			{ role: "user", content: "[from boss]\n新增任务 t-1" },
		]).kind,
		"应识别 task_assign",
	).toBe("task_assign");
	expect(
		classifyTriggerFromMessages([
			{
				role: "custom",
				customType: "steward-wait",
				content: "[steward] 等待到期",
			},
		]).kind,
		"应识别 steward-wait",
	).toBe("wait_timeout");
	expect(
		classifyTriggerFromMessages([
			{
				role: "custom",
				customType: "steward-receipt",
				content: "[progress from 阿岩]\n50%",
			},
		]).kind,
		"应识别 steward-receipt",
	).toBe("receipt");
	expect(
		classifyTriggerFromMessages([
			{
				role: "custom",
				customType: "steward-handover",
				content: "[steward-handover 1]\n交接",
			},
		]).kind,
		"应识别 steward-handover",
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
		`纯 Bili 维护轮应标为 bili_tool_only：${JSON.stringify(cOnly)}`,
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
		"混调工具应标为 bili_tool_mixed",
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
		"ACP 标记应标为 bili_acp_marker 且标记 postFoldTurn",
	).toBeTruthy();

	const cAuto = classifyTurnCompression({
		message: { content: [{ type: "text", text: "continuing" }] },
		action: { textChars: 10, thinkingChars: 0, toolCalls: [] },
		promptTokens: 9_000,
		prevPromptTokens: 25_000,
	});
	expect(
		cAuto.kind === "bili_auto_fold" && cAuto.postFoldTurn === true,
		"prompt 骤降应识别为 bili_auto_fold",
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
		"工具自带 usage 应生成 tool_usage 记录",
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
		`compress 之后的下一轮必须自动标 postFoldTurn=true 且保留 blocksCreated：${JSON.stringify(afterFold?.compression)}`,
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
		"首次应提取未见过的 side_usage",
	).toBe(1);
	expect(
		tracker.drainNewUsageEntries(entries).length,
		"重复扫描不得重复输出同一 UsageEntry",
	).toBe(0);
});

it("token-trace：多维聚合准确拆解业务/Bili/压缩成本、工具/沟通边与缓存失效率根因", () => {
	const records: TokenTraceRecord[] = [
		// 1) coldStart: w1's first turn
		{
			version: 1,
			kind: "turn",
			ts: 1000,
			agent: {
				name: "w1",
				codename: "阿岩",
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
				codename: "阿岩",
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
				codename: "阿岩",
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
				codename: "周审",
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
		"计数汇总异常",
	).toBeTruthy();
	expect(
		Math.abs(s.totals.cost - 0.21),
		`总费用应为 0.21，实际 ${s.totals.cost}`,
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
		`成本拆解必须严格加和等于总成本：${splitSum} vs ${s.totals.cost}`,
	).toBeLessThan(1e-9);
	expect(
		s.bili.toolOnlyTurns === 1 &&
			s.bili.postFoldTurns === 1 &&
			s.bili.blocksCreated === 2,
		`Bili 统计异常：${JSON.stringify(s.bili)}`,
	).toBeTruthy();
	expect(
		s.byAgent[0]!.name === "w1" && Math.abs(s.byAgent[0]!.cost - 0.12) < 1e-9,
		"成员按费用降序排列",
	).toBeTruthy();
	expect(
		s.byTool.find((t) => t.tool === "bash")?.avgPrevResultChars,
		"应将上轮注入体积归因到产出该结果的 bash 工具",
	).toBe(12000);
	expect(
		s.byTool.find((t) => t.tool === "compress")?.avgPrevResultChars,
		"应将 compress 结果体积归因到 compress 工具",
	).toBe(120);
	expect(
		s.byEdge.some(
			(e) => e.from === "w1" && e.to === "r1" && e.avgChars === 240,
		),
		"应统计 w1 -> r1 沟通边",
	).toBeTruthy();
	expect(s.cacheHealth.causes.coldStart.count, "coldStart 应为 1").toBe(1);
	expect(
		s.cacheHealth.causes.stewardReanchor.count,
		"stewardReanchor 应为 1",
	).toBe(1);
	expect(
		s.cacheHealth.causes.postCompression.count,
		"postCompression 应为 1",
	).toBe(1);
	expect(s.cacheHealth.causes.ttlExpired.count, "ttlExpired 应为 1").toBe(1);
	expect(
		s.cacheHealth.topMisses.length,
		`非冷启动 Miss 事件应有 3 条，实际 ${s.cacheHealth.topMisses.length}`,
	).toBe(3);
	expect(
		s.cacheHealth.topMisses.map((m) => m.missedTokens).join(",") ===
			"4000,3100,2000" && s.cacheHealth.topMisses[0]!.input === 1000,
		`高代价 Miss 应按实际漏命中量降序，且不得用 input 代替：${JSON.stringify(s.cacheHealth.topMisses.map((m) => ({ missed: m.missedTokens, input: m.input })))}`,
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
		"extractRawUsage 应兼容标量 cost",
	).toBe(10);
});

it("token-trace：LiveContext.didReanchor 准确区分冷启动、复用与重锚", async () => {
	const { LiveContext } = __load0;
	const live = new LiveContext();
	const msg1 = { role: "user", content: "hi" };
	const msg2 = { role: "assistant", content: "ok" };

	live.apply("s1", [msg1], { state: "S1", scope: "task-1" });
	expect(live.didReanchor("s1"), "冷启动首锚不应标为重锚").toBe(false);

	live.apply("s1", [msg1, msg2], { state: "S1", scope: "task-1" });
	expect(
		live.didReanchor("s1"),
		"同 scope 且前置未变时复用缓存，不应标为重锚",
	).toBe(false);

	live.apply("s1", [msg1, msg2], { state: "S2", scope: "task-2" });
	expect(
		live.didReanchor("s1"),
		"scope 变化触发重锚时 didReanchor 应为 true",
	).toBe(true);

	live.apply("s1", [msg1, msg2], {
		state: "S2",
		scope: "task-2",
		reanchor: true,
	});
	expect(
		live.didReanchor("s1"),
		"显式 reanchor 触发重锚时 didReanchor 应为 true",
	).toBe(true);

	// A successful result from a third-party compression tool triggers transparent-compression re-anchoring.
	live.apply("s1", [msg1, msg2], { state: "S2", scope: "task-2" });
	expect(live.didReanchor("s1"), "常规复播应回落 false").toBe(false);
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
		"第三方透明压缩触发重锚时 didReanchor 应为 true",
	).toBe(true);
});

it("token-trace：StewardRuntime 吸收 rack turn_trace 事件并补全角色/部门/taskId 落盘", async () => {
	const { dir, paths } = freshProject("trace-runtime-absorb");
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "阿岩", role: "worker", department: "core" },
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
		"应注册 pool.eventHandlers 监听",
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
	expect(rows.length, `应写入 1 条成员追踪，实际 ${rows.length}`).toBe(1);
	expect(
		rows[0]!.agent.name === "w1" &&
			rows[0]!.agent.codename === "阿岩" &&
			rows[0]!.agent.role === "worker" &&
			rows[0]!.agent.department === "core" &&
			rows[0]!.taskId === "t-trace-9" &&
			rows[0]!.usage.total === 1080,
		`成员上下文与 taskId 补全错误：${JSON.stringify(rows[0])}`,
	).toBeTruthy();

	// Stale generation events must not be written.
	emitMemberEvent("w1", {
		kind: "turn_trace",
		generation: 99,
		trace: { ...rows[0], ts: 6000 },
	} as unknown as Parameters<(typeof rt.pool.eventHandlers)[number]>[1]);
	expect(rt.tokenTraces().length, "过时代次的 turn_trace 应被忽略").toBe(1);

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
			"PI_STEWARD_TOKEN_TRACE=0 时不得写入新追踪",
		).toBe(1);
	} finally {
		if (prev === undefined) delete process.env.PI_STEWARD_TOKEN_TRACE;
		else process.env.PI_STEWARD_TOKEN_TRACE = prev;
	}
	await rt.stopAndWait();
});

it("token-trace：boss 扩展钩子完整采集 turn / tool_usage / compaction / side_usage 且不重复记旧历史", async () => {
	const { default: install } = __load1;
	const { dir, paths } = freshProject("trace-boss-hooks");
	type Handler = (...args: unknown[]) => unknown;
	const handlers = new Map<string, Handler>();
	const handler = (name: string): Handler => {
		const fn = handlers.get(name);
		if (!fn) throw new Error(`扩展未注册 handler：${name}`);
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
	await handler("cmd:steward")("start 排查耗电", ctx);

	// 1) Main turn: context -> turn_start -> delta -> message_end + the new side_usage
	const baseMsgs = [{ role: "user", content: "[from user]\n排查耗电" }];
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
				content: [{ type: "text", text: "收到" }],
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
				summary: "摘要",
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
		`boss 钩子应采集全部四类追踪记录，实际：${JSON.stringify(kinds)}`,
	).toBeTruthy();
	expect(
		!rows.some((r) => r.kind === "side_usage" && r.usage.total === 999),
		"恢复会话时历史 UsageEntry 不得重复记入 trace",
	).toBeTruthy();
	expect(
		rows.every((r) => r.agent.name === "boss" && r.agent.role === "boss"),
		"boss 追踪记录的 agent 标识必须为 boss",
	).toBeTruthy();
});

const analyzeScript = fileURLToPath(
	new URL("../../scripts/analyze-tokens.mjs", import.meta.url),
);

it("token-trace：analyze-tokens --file 合并轮转文件并输出结构化 JSON 与人类可读报表", async () => {
	const { paths } = freshProject("analyze-cli-file");
	const makeRec = (
		overrides: Partial<TokenTraceRecord> = {},
	): TokenTraceRecord & Record<string, unknown> => ({
		version: 1,
		kind: "turn",
		ts: 1_760_000_000_000,
		agent: { name: "w1", codename: "阿岩", role: "worker", department: "核心" },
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
		`${JSON.stringify(makeRec({ ts: 500, agent: { name: "r1", codename: "周审", role: "reviewer", department: "审查" }, compression: { kind: "bili_tool_only", tools: ["compress"], blocksCreated: 1 }, usage: { input: 100, cacheRead: 300, cacheWrite: 0, output: 50, total: 450, cost: 0.01 } }))}\n`,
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
		`应合并 .1 与当前 trace 共 2 条，实际 ${parsed.summary.totals.records}`,
	).toBe(2);
	expect(
		Math.abs(parsed.summary.totals.cost - 0.03),
		`合并总成本应为 0.03：${parsed.summary.totals.cost}`,
	).toBeLessThan(1e-9);
	expect(
		parsed.summary.costSplit.business.count === 1 &&
			parsed.summary.costSplit.biliToolOnly.count === 1,
		"成本拆解桶计数异常",
	).toBeTruthy();
	expect(
		parsed.summary.byEdge.some(
			(e: Record<string, unknown>) =>
				e.from === "w1" && e.to === "r1" && e.count === 1,
		),
		"应统计 w1 -> r1 沟通边",
	).toBeTruthy();

	const textOut = execFileSync(
		process.execPath,
		[analyzeScript, "--file", paths.tokenTrace, "--top", "5"],
		{ encoding: "utf8" },
	);
	expect(
		textOut.includes("成员耗散榜") &&
			textOut.includes("成本归因拆解") &&
			textOut.includes("阿岩(w1)"),
		`文本报表缺少关键区块：${textOut}`,
	).toBeTruthy();
});

it("token-trace：analyze-tokens --sessions 支持离线直读 Pi session JSONL 并关联花名册", async () => {
	const { dir, paths } = freshProject("analyze-cli-sessions");
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "阿岩", role: "worker", department: "平台" },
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
			message: { role: "user", content: "[talk from boss]\n修个 bug" },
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
		`离线解析条数异常：${JSON.stringify(parsed.summary.totals)}`,
	).toBeTruthy();
	expect(
		parsed.summary.bili.toolOnlyTurns === 1 &&
			parsed.summary.bili.postFoldTurns === 1 &&
			parsed.summary.bili.blocksCreated === 2,
		`离线 Bili 归因异常：${JSON.stringify(parsed.summary.bili)}`,
	).toBeTruthy();
	expect(
		parsed.summary.byAgent[0]?.codename === "阿岩" &&
			parsed.summary.byAgent[0]?.role === "worker",
		`应关联 team.json 的代号与职位：${JSON.stringify(parsed.summary.byAgent)}`,
	).toBeTruthy();
	expect(
		parsed.summary.byEdge.some(
			(e: Record<string, unknown>) => e.from === "w1" && e.to === "boss",
		),
		"应识别 talk -> boss 边",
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
		codename: name === "w1" ? "阿岩" : "小禾",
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
				reject(new Error(`探针子进程退出码 ${code}：${err.trim()}`));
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
		if (Date.now() >= deadline) throw new Error("探针等待放行门 " + name + " 超时（父进程可能已中断）");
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

it("token-trace：两进程同时轮转时保留全部历史记录（旧实现丢历史，修复后不丢）", async () => {
	const { dir, paths } = freshProject("trace-rotate-race");
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(paths.logs, { recursive: true });
	const seed = [1, 2, 3]
		.map((ts) => JSON.stringify(traceRecord(ts)))
		.join("\n");
	writeFileSync(paths.tokenTrace, `${seed}\n`, "utf8");
	expect(
		statSync(paths.tokenTrace).size,
		"前置：种子文件须已超过轮转阈值",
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
			`两次追加都应成功：A=${JSON.stringify(aRes)} B=${JSON.stringify(bRes)}`,
		).toBeTruthy();
		const ts = readTraceTs(paths);
		expect(
			ts.join(","),
			`轮转不得丢任何历史记录，实际 ts=${JSON.stringify(ts)}`,
		).toBe("1,2,3,4,5");
	} finally {
		cleanupProbes(dir, probes);
	}
});

it("token-trace：轮转与读取交错时只返回轮转前后的完整快照（不得拼接混合流水）", async () => {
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
		"前置：主文件须已超过轮转阈值",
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
		expect(writeRes.ok, `写方应成功追加：${JSON.stringify(writeRes)}`).toBe(
			true,
		);
		expect(
			readRes.ts!.join(","),
			`读取必须是一致快照（轮转前 [1,2,3]），实际 ts=${JSON.stringify(readRes.ts)}`,
		).toBe("1,2,3");
		const after = readTraceTs(paths);
		expect(
			after.join(","),
			`轮转后合法快照应为 [2,3,4]，实际 ${JSON.stringify(after)}`,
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
	if (Date.now() >= deadline) throw new Error("锁持有探针等待放行超时（父进程可能已中断）");
	Atomics.wait(cell, 0, 0, 2);
}
release();
process.stdout.write(JSON.stringify({ ok: true }));
`;

it("token-trace：追踪锁被长时间占用时按默认预算放弃且丢弃计数可见，不拖住主流程", async () => {
	const { dir, paths } = freshProject("trace-lock-budget");
	// The lock key is the protected file's own absolute path: two projects pointing at the same custom trace file exclude each other too.
	const lockPath = `${paths.tokenTrace}.lock`;
	const probes = [];
	try {
		// Normal write within budget: with the lock free the default budget (50ms) succeeds first try, so tightening the budget must not drop routine records.
		expect(
			appendTokenTrace(paths, traceRecord(6), {
				env: {},
				maxBytes: TRACE_MAX_BYTES,
			}),
			"锁空闲时默认预算内应正常写入",
		).toBe(true);
		expect(readTraceTs(paths, false).join(","), "预算内写入应落盘").toBe("6");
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
		expect(defaultDropped, "锁被长时间占用时默认预算内应放弃本次写入").toBe(
			false,
		);
		expect(
			defaultElapsed,
			`默认预算应在 50ms 量级返回，实际阻塞 ${defaultElapsed}ms`,
		).toBeLessThan(200);
		expect(
			tokenTraceLockStats().appendTimeouts ?? 0,
			"超预算丢弃必须累计计数（不能静默丢记录）",
		).toBeGreaterThanOrEqual((before.appendTimeouts ?? 0) + 1);
		const started = Date.now();
		const ok = appendTokenTrace(paths, traceRecord(7), {
			env: {},
			maxBytes: TRACE_MAX_BYTES,
			lockBudgetMs: 30,
		});
		const elapsed = Date.now() - started;
		expect(ok, "锁被长时间占用时应放弃本次写入（返回 false）").toBe(false);
		expect(elapsed, `放弃应在预算内完成，实际耗时 ${elapsed}ms`).toBeLessThan(
			1000,
		);
		expect(readTraceTs(paths, false).length, "放弃写入时不得留下半截记录").toBe(
			0,
		);
		openGate(dir, "locked-go");
		await holder.done;
		expect(
			appendTokenTrace(paths, traceRecord(7), {
				env: {},
				maxBytes: TRACE_MAX_BYTES,
			}),
			"锁释放后应恢复写入",
		).toBe(true);
		expect(
			readTraceTs(paths, false).join(","),
			"锁释放后的追加应正常落盘",
		).toBe("7");
	} finally {
		cleanupProbes(dir, probes);
	}
});

it("token-trace：锁忙时读取只给单一代快照，锁不可写时才无锁整段读取", async () => {
	const { dir, paths } = freshProject("trace-read-lock-degrade");
	// A serialisation error must fail aside too: record keeping must never throw into the main flow.
	const cyclic = traceRecord(9);
	cyclic.self = cyclic;
	expect(
		appendTokenTrace(paths, cyclic, { env: {}, maxBytes: TRACE_MAX_BYTES }),
		"环形记录应只让本次追加失败（返回 false），不得抛出",
	).toBe(false);
	expect(readTraceTs(paths, false).length, "序列化失败时不得留下任何记录").toBe(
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
	const lockPath = `${paths.tokenTrace}.lock`;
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
			"读取超预算退化时也必须累计计数，让锁竞争可见",
		).toBeGreaterThanOrEqual((readBefore.readTimeouts ?? 0) + 1);
		expect(
			busy.map((r) => r.ts).join(","),
			`锁忙时应只返回主文件快照 [2,3]，实际 ts=${JSON.stringify(busy.map((r) => r.ts))}`,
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
		`锁不可写时应无锁整段读取 [1,2,3]，实际 ts=${JSON.stringify(unlockable.map((r) => r.ts))}`,
	).toBe("1,2,3");
	rmSync(lockPath, { recursive: true, force: true });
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

it("token-trace：解析缓存只在身份+版本指纹完全一致时复用，同 inode 改写一律整份重解", () => {
	// Inside the hot-read window use the on-disk parse as the "cold read" baseline: if the cache can change what is observed, they diverge here.
	const coldAssert = (
		paths: StewardPaths,
		label: string,
		includeRotated = false,
	): string => {
		// The third argument must feed both the hot and the cold read; passing it only to the cold read makes the hot read see just the main file in "two generations" scenes and misjudge.
		const hot = hotTs(paths, { includeRotated });
		const cold = diskTs(paths, includeRotated).join(",");
		expect(hot, `${label}：热读必须等于冷读，hot=${hot} cold=${cold}`).toBe(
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
	expect(hotTs(a.paths), `首读应为 [1,2]，实际 ${hotTs(a.paths)}`).toBe("1,2");
	writeRows(a.paths.tokenTrace, [9, 2, 3]);
	expect(statSync(a.paths.tokenTrace).ino, "夹具要求原地改写（同 inode）").toBe(
		inoA,
	);
	expect(
		statSync(a.paths.tokenTrace).size,
		"改写后体积应大于 0",
	).toBeGreaterThan(0);
	expect(
		coldAssert(a.paths, "同 inode 尾行不变改写"),
		"同 inode 改写必须整份重解",
	).toBe("9,2,3");

	// B) First and last lines keep their position, only middle lines change and the size grows: [1,2,3] -> [1,9,3,4].
	//    The old last line 3 and the offset stay put, so any "first/last line sentinel" wrongly returns [1,2,3,4].
	const b = freshProject("trace-cache-rewrite-middle");
	mkdirSync(join(b.dir, ".pi/steward/logs"), { recursive: true });
	writeRows(b.paths.tokenTrace, [1, 2, 3]);
	const inoB = statSync(b.paths.tokenTrace).ino;
	expect(hotTs(b.paths), `首读应为 [1,2,3]，实际 ${hotTs(b.paths)}`).toBe(
		"1,2,3",
	);
	writeRows(b.paths.tokenTrace, [1, 9, 3, 4]);
	expect(statSync(b.paths.tokenTrace).ino, "夹具要求原地改写（同 inode）").toBe(
		inoB,
	);
	expect(
		coldAssert(b.paths, "同 inode 中间行改写"),
		"中间行改写必须整份重解",
	).toBe("1,9,3,4");

	// C) Same-inode same-size rewrite: the size is unchanged, so only an mtime/ctime fingerprint mismatch can force a reparse.
	const c = freshProject("trace-cache-same-size");
	mkdirSync(join(c.dir, ".pi/steward/logs"), { recursive: true });
	writeRows(c.paths.tokenTrace, [20, 21, 22]);
	const inoCs = statSync(c.paths.tokenTrace).ino;
	const sizeCs = statSync(c.paths.tokenTrace).size;
	expect(hotTs(c.paths), `首读应为 [20,21,22]，实际 ${hotTs(c.paths)}`).toBe(
		"20,21,22",
	);
	writeRows(c.paths.tokenTrace, [30, 31, 32]);
	const later = new Date(Date.now() + 1000);
	utimesSync(c.paths.tokenTrace, later, later); // Widen the mtime gap so quick consecutive writes cannot land in the same millisecond
	expect(statSync(c.paths.tokenTrace).ino, "夹具要求同 inode").toBe(inoCs);
	expect(statSync(c.paths.tokenTrace).size, "夹具要求同体积").toBe(sizeCs);
	expect(
		coldAssert(c.paths, "同 inode 同体积改写"),
		"同体积改写必须整份重解",
	).toBe("30,31,32");

	// D) In-place truncation (same inode, smaller): stale records must not survive.
	const d = freshProject("trace-cache-truncate");
	mkdirSync(join(d.dir, ".pi/steward/logs"), { recursive: true });
	writeRows(d.paths.tokenTrace, [40, 41, 42, 43]);
	expect(hotTs(d.paths), `首读应为 4 条，实际 ${hotTs(d.paths)}`).toBe(
		"40,41,42,43",
	);
	writeRows(d.paths.tokenTrace, [44]);
	expect(coldAssert(d.paths, "原地截断"), "截断后必须只返回剩余记录").toBe(
		"44",
	);
});

it("token-trace：缓存不得吞掉追加/轮转/坏行补全，也不得跨路径串味", () => {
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
	expect(hotTs(e.paths), `追加后必须立刻可见，实际 ${hotTs(e.paths)}`).toBe(
		"1,2,3",
	);
	// The limit semantics are unchanged: still the last N entries.
	expect(
		hotTs(e.paths, { limit: 2 }),
		`limit=2 应取最后两条，实际 ${hotTs(e.paths, { limit: 2 })}`,
	).toBe("2,3");
	// A cache hit must not change the aggregation semantics.
	expect(
		summarizeTokenTrace(readTokenTrace(e.paths, { env: {} })).totals.records,
		"缓存命中后汇总条数必须仍为 3",
	).toBe(3);

	// 2) A half-written line is skipped; once completed into a legal line it must be read, without duplicating existing records.
	appendFileSync(e.paths.tokenTrace, '{"version":1,"kind":"turn"', "utf8"); // Truncated, with no trailing newline
	expect(hotTs(e.paths), `坏半行只应被跳过，实际 ${hotTs(e.paths)}`).toBe(
		"1,2,3",
	);
	appendFileSync(e.paths.tokenTrace, ',"ts":9}\n', "utf8"); // Still a field-missing corrupt line
	expect(
		hotTs(e.paths),
		`补全后仍不合法，应继续保持 3 条，实际 ${hotTs(e.paths)}`,
	).toBe("1,2,3");
	appendFileSync(
		e.paths.tokenTrace,
		`${JSON.stringify(traceRecord(4))}\n`,
		"utf8",
	);
	expect(
		hotTs(e.paths),
		`坏行之后的正常记录必须可见，实际 ${hotTs(e.paths)}`,
	).toBe("1,2,3,4");

	// 3) Rotation swaps the inode: `.1` becomes the old main file and the main file is rebuilt, so the cache must follow.
	const f = freshProject("trace-cache-rotate");
	mkdirSync(join(f.dir, ".pi/steward/logs"), { recursive: true });
	writeRows(`${f.paths.tokenTrace}.1`, [1, 2]);
	writeRows(f.paths.tokenTrace, [3, 4, 5]);
	expect(hotTs(f.paths), `两代合并应为 [1..5]，实际 ${hotTs(f.paths)}`).toBe(
		"1,2,3,4,5",
	);
	renameSync(f.paths.tokenTrace, `${f.paths.tokenTrace}.1`);
	writeRows(f.paths.tokenTrace, [8]);
	expect(hotTs(f.paths), `轮转后必须按新两代合并，实际 ${hotTs(f.paths)}`).toBe(
		"3,4,5,8",
	);
	expect(hotTs(f.paths), "轮转后热读必须等于冷读").toBe(
		diskTs(f.paths).join(","),
	);

	// 4) `.1` missing: read only the main file, and never return pre-rotation records left in the cache.
	rmSync(`${f.paths.tokenTrace}.1`, { force: true });
	expect(hotTs(f.paths), `缺 .1 时只应返回主文件，实际 ${hotTs(f.paths)}`).toBe(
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
		"两步首读应各自正确",
	).toBeTruthy();
	writeRows(g2.paths.tokenTrace, [64]);
	expect(hotTs(g1.paths), `切回第一路径不得串味，实际 ${hotTs(g1.paths)}`).toBe(
		"61",
	);
	expect(
		hotTs(g2.paths),
		`第二路径改写必须自己重解，实际 ${hotTs(g2.paths)}`,
	).toBe("64");
});

it("token-trace：多路径交错读取下缓存淘汰不影响正确性（条目上限有界）", () => {
	// Entry cap 32: create 40 different paths, then read the earliest few again; each must still return its own file's content.
	const projects = [];
	for (let i = 0; i < 40; i += 1) {
		const p = freshProject(`trace-cache-many-${i}`);
		mkdirSync(join(p.dir, ".pi/steward/logs"), { recursive: true });
		writeRows(p.paths.tokenTrace, [1000 + i]);
		expect(hotTs(p.paths), `路径 ${i} 首读应正确`).toBe(String(1000 + i));
		projects.push(p);
	}
	expect(
		hotTs(projects[0]!.paths),
		"被淘汰的最早条目回读必须仍返回自身内容",
	).toBe("1000");
	expect(hotTs(projects[39]!.paths), "最后一条路径必须仍正确").toBe("1039");
});

it("token-trace：返回值相互独立，调用方改写不得回写缓存与他人的返回值", () => {
	const { dir, paths } = freshProject("trace-cache-isolation");
	mkdirSync(join(dir, ".pi/steward/logs"), { recursive: true });
	writeRows(paths.tokenTrace, [1, 2, 3]);

	const first = readTokenTrace(paths, { env: {} });
	expect(
		first.map((r) => r.agent.name).join(","),
		`首读代号应为 w1，实际 ${first.map((r) => r.agent.name)}`,
	).toBe("w1,w1,w1");
	// The caller mutates the object returned by the first round in place (including the nested agent / toolCalls / usage).
	for (const r of first) {
		r.agent.name = "tampered";
		r.usage.input = 999;
		r.action.toolCalls.push({ name: "injected", argsChars: 1 });
	}
	expect(first[0]!.agent.name, "就地改写应作用在调用方那份对象上").toBe(
		"tampered",
	);

	const second = readTokenTrace(paths, { env: {} });
	expect(
		second.map((r) => r.agent.name).join(","),
		`第二轮必须返回缓存原文，实际 ${second.map((r) => r.agent.name)}`,
	).toBe("w1,w1,w1");
	expect(
		second.every((r) => r.usage.input === 10),
		"第二轮 usage 不得被第一轮改写污染",
	).toBeTruthy();
	expect(
		second.every((r) => r.action.toolCalls.length === 0),
		`第二轮 toolCalls 不得被第一轮追加污染，实际 ${JSON.stringify(second[0]!.action.toolCalls)}`,
	).toBeTruthy();
	// The two rounds must be distinct objects (otherwise mutations in the second leak back into the first and the cache).
	expect(second[0], "命中缓存必须返回新对象，不得共享同一对象引用").not.toBe(
		first[0],
	);
	expect(second[0]!.agent, "嵌套 agent 也必须是新对象").not.toBe(
		first[0]!.agent,
	);

	// Mutate a third time; the fourth round must still be clean: no number of mutations may dirty the cache.
	second[0]!.agent.name = "tampered-again";
	expect(
		readTokenTrace(paths, { env: {} })[0]!.agent.name,
		"任意轮次的改写都不得回写缓存",
	).toBe("w1");
});

it("token-trace：单代 15 万条合法记录读取不抛（避免展开参数上限）", () => {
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
		`夹具体积应约 9.3MB，实际 ${(statSync(paths.tokenTrace).size / 1048576).toFixed(2)}MB`,
	).toBeLessThan(0.3);

	const cold = readTokenTrace(paths, { env: {} });
	expect(cold.length, `冷读条数应为 ${ROWS}，实际 ${cold.length}`).toBe(ROWS);
	expect(cold.at(-1)?.ts, "冷读必须读到末条").toBe(baseTs + ROWS);
	const hot = readTokenTrace(paths, { env: {} });
	expect(hot.length, `缓存命中条数应为 ${ROWS}，实际 ${hot.length}`).toBe(ROWS);
	expect(hot.at(-1)?.ts, "缓存命中必须读到末条").toBe(baseTs + ROWS);
	// Aggregation must work on large record sets too (summarize walks entry by entry without spreading).
	expect(
		summarizeTokenTrace(hot).totals.turns,
		"大规模记录聚合条数必须正确",
	).toBe(ROWS);
});

it("model-cost：路由回落与模型热切时按真实执行模型最新单价表对账，不再沿用旧表虚高计费", async () => {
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
		`turn 1072 应对账为 $0.0133 而不是旧表 $0.1795：${JSON.stringify(t1072?.usage)}`,
	).toBeTruthy();
	expect(
		t1072!.model?.id === "opendesign/deepseek-v4.1-flash-eco" &&
			t1072!.model?.requestedId === "group/sol",
		`trace 应记录真实模型 id 与请求模型 requestedId：${JSON.stringify(t1072!.model)}`,
	).toBeTruthy();
	expect(
		t1086 && Math.abs(t1086.usage.cost - 0.011837028) < 1e-8,
		`turn 1086 应对账为 $0.0118 而不是旧表 $0.1596：${JSON.stringify(t1086?.usage)}`,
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
		`前缀剥离应命中裸模型单价：${JSON.stringify(prefixRates)}`,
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
		`热切模型后应按新模型单价重算为 $0.0156：${JSON.stringify(hotSwitched)}`,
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
		`供应商权威计费不得被覆盖：${JSON.stringify(providerBilled)}`,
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
		`分层与 1h 长缓存计费应精确匹配：${tiered.cost} vs ${expectedTiered}`,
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
		"不传 registry 时向后兼容保留原始账面值",
	).toBeTruthy();
	expect(
		reconciledSum &&
			Math.abs(reconciledSum.cost - (0.013298634 + 0.011837028)) < 1e-7,
		`传入 registry 后会话总费用应对账为 ~$0.0251：${JSON.stringify(reconciledSum)}`,
	).toBeTruthy();
});
