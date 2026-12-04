import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, check, freshProject, load } from "./lib/context.mjs";

const traceMod = await load("workflow/token-trace.js");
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
	tokenTraceMaxBytes,
} = traceMod;

await check("token-trace：环境变量默认开启、支持关闭/自定义路径与按体积轮转合并读取", () => {
	const { dir, paths } = freshProject("trace-env-rotate");

	assert(tokenTraceFile(paths, {}) === paths.tokenTrace, "未设环境变量时默认开启并落入 logs/token-trace.jsonl");
	for (const offVal of ["", "0", "false", "OFF", "none", "no"]) {
		assert(tokenTraceFile(paths, { PI_STEWARD_TOKEN_TRACE: offVal }) === undefined, `值 ${JSON.stringify(offVal)} 应关闭追踪`);
	}
	for (const onVal of ["1", "true", "ON", "yes"]) {
		assert(tokenTraceFile(paths, { PI_STEWARD_TOKEN_TRACE: onVal }) === paths.tokenTrace, `值 ${onVal} 应使用默认路径`);
	}
	const customPath = join(dir, "custom", "my-trace.jsonl");
	assert(tokenTraceFile(paths, { PI_STEWARD_TOKEN_TRACE: customPath }) === customPath, "自定义路径应生效");
	assert(tokenTraceMaxBytes({}) === DEFAULT_TOKEN_TRACE_MAX_BYTES, "默认轮转上限应为 10MiB");
	assert(tokenTraceMaxBytes({ PI_STEWARD_TOKEN_TRACE_MAX_BYTES: "2048" }) === 2048, "自定义轮转上限应生效");

	const makeRec = (idx, cost = 0.01) => ({
		version: 1,
		kind: "turn",
		ts: 1000 + idx,
		agent: { name: "w1", codename: "阿岩", role: "worker", department: "core", generation: 1 },
		trigger: { kind: "user", from: "user" },
		action: { stopReason: "stop", textChars: 20, thinkingChars: 0, toolCalls: [] },
		usage: { input: 100, cacheRead: 200, cacheWrite: 0, output: 50, total: 350, cost },
		compression: { kind: "none" },
		durationMs: 120,
	});

	assert(appendTokenTrace(paths, makeRec(1), { env: { PI_STEWARD_TOKEN_TRACE: "0" } }) === false, "关闭时不得写入");
	assert(!existsSync(paths.tokenTrace), "关闭后不应创建 trace 文件");

	// 强制小体积阈值验证 .1 轮转与 readTokenTrace 合并读取。
	for (let i = 1; i <= 6; i += 1) {
		assert(appendTokenTrace(paths, makeRec(i), { env: {}, maxBytes: 1024 }) === true, "写入应成功");
	}
	assert(existsSync(`${paths.tokenTrace}.1`), "超过阈值后应轮转出 .1 备份");
	const all = readTokenTrace(paths, { env: {} });
	assert(all.length >= 6 || all.some((r) => r.ts === 1006), `合并读取应能读到最新与历史记录：count=${all.length}`);
	// 即使当前环境设为 0 停止新写入，readTokenTrace 仍应读回已有历史。
	const readWhileOff = readTokenTrace(paths, { env: { PI_STEWARD_TOKEN_TRACE: "0" } });
	assert(readWhileOff.length === all.length, "关闭写入环境变量不应隐藏已有追踪历史");

	// 自定义写入路径也可读回；损坏行应容错跳过。
	appendTokenTrace(paths, makeRec(99), { env: { PI_STEWARD_TOKEN_TRACE: customPath } });
	mkdirSync(join(dir, "custom"), { recursive: true });
	writeFileSync(customPath, `${readFileSync(customPath, "utf8")}{broken-json\n`, "utf8");
	const customRead = readTokenTrace(paths, { env: { PI_STEWARD_TOKEN_TRACE: customPath } });
	assert(customRead.length === 1 && customRead[0].ts === 1099, "损坏行跳过且自定义路径可读回");
});

await check("token-trace：严格遵循 M13 脱敏口径且准确提取工具元数据与触发源", () => {
	const { paths } = freshProject("trace-m13-redact");
	const SECRET_PROMPT = "SECRET_PROMPT_TOKEN_XYZ";
	const SECRET_CMD = "echo SECRET_BASH_KEY_999";
	const SECRET_OUT = "SECRET_TOOL_OUTPUT_888";
	const SECRET_THINK = "SECRET_THINKING_PROCESS_777";
	const SECRET_TEXT = "SECRET_ASSISTANT_REPLY_666";

	const tracker = new SessionTraceTracker();
	// 注入块放在末尾也不应遮蔽真正触发轮次的工具返回与字符数统计。
	tracker.onContext(
		[
			{ role: "user", content: `[from boss]\n新增任务 t-sec-1：${SECRET_PROMPT}` },
			{
				role: "toolResult",
				toolName: "bash",
				isError: true,
				content: [{ type: "text", text: SECRET_OUT }],
			},
			{ role: "custom", customType: "steward-context", content: "[STEWARD ACTIVE]" },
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
				{ type: "toolCall", name: "talk", arguments: { target: "w2", message: SECRET_PROMPT, taskId: "t-sec-1" } },
				{ type: "toolCall", name: "report", arguments: { kind: "done", taskId: "t-sec-1", text: SECRET_TEXT } },
			],
			usage: {
				input: 120,
				cacheRead: 800,
				cacheWrite: 300,
				output: 90,
				reasoning: 40,
				totalTokens: 1310,
				cost: { input: 0.001, cacheRead: 0.0005, cacheWrite: 0.002, output: 0.004, total: 0.0075 },
			},
		},
		{ sessionId: "sess-sec", thinkingLevel: "high", now: 10_850 },
	);

	assert(payload && payload.kind === "turn", "应产出 turn 追踪载荷");
	assert(payload.durationMs === 850 && payload.ttftMs === 150, `耗时与 TTFT 异常：${JSON.stringify(payload)}`);
	assert(payload.trigger.kind === "tool_result" && payload.trigger.from === "bash" && payload.trigger.isError === true, "应识别出错的工具返回");
	assert(payload.trigger.prevToolResultChars === SECRET_OUT.length, "应记录上轮工具返回字符数");
	assert(payload.cache?.stewardReanchored === true, "应记录 stewardReanchored");
	assert(payload.action.thinkingChars === SECRET_THINK.length && payload.action.textChars === SECRET_TEXT.length, "应只记录长度");
	assert(payload.action.toolCalls.length === 3, "应保留全部 3 个工具调用");
	assert(payload.action.toolCalls[1].target === "w2" && payload.action.toolCalls[2].reportKind === "done", "应提取安全协作元数据");
	assert(payload.usage.reasoning === 40 && payload.usage.costBreakdown?.cacheWrite === 0.002, "应提取 reasoning 与费用拆分");

	appendTokenTrace(paths, {
		version: 1,
		agent: { name: "w1", codename: "阿岩", role: "worker", department: "core" },
		taskId: "t-sec-1",
		...payload,
	});
	const rawDisk = readFileSync(paths.tokenTrace, "utf8");
	for (const secret of [SECRET_PROMPT, SECRET_CMD, SECRET_OUT, SECRET_THINK, SECRET_TEXT]) {
		assert(!rawDisk.includes(secret), `落盘 JSONL 严禁出现敏感正文或命令参数：${secret}`);
	}
});

await check("token-trace：触发源与 Bili 压缩识别（tool_only / mixed / acp_marker / auto_fold / postFold）", () => {
	// 1) 各类入站触发识别（忽略尾部 steward-context）。
	const ctxTail = { role: "custom", customType: "steward-context", content: "[STEWARD ACTIVE]" };
	assert(classifyTriggerFromMessages([{ role: "user", content: "[talk from 阿管]\n请补测" }, ctxTail]).kind === "talk", "应识别 talk");
	assert(classifyTriggerFromMessages([{ role: "user", content: "[report/done from 阿岩]\n完成" }]).kind === "report", "应识别 report");
	assert(classifyTriggerFromMessages([{ role: "user", content: "[from boss]\n新增任务 t-1" }]).kind === "task_assign", "应识别 task_assign");
	assert(classifyTriggerFromMessages([{ role: "custom", customType: "steward-wait", content: "[steward] 等待到期" }]).kind === "wait_timeout", "应识别 steward-wait");
	assert(classifyTriggerFromMessages([{ role: "custom", customType: "steward-receipt", content: "[progress from 阿岩]\n50%" }]).kind === "receipt", "应识别 steward-receipt");
	assert(classifyTriggerFromMessages([{ role: "custom", customType: "steward-handover", content: "[steward-handover 1]\n交接" }]).kind === "handover", "应识别 steward-handover");

	// 2) Bili 压缩各分支。
	const actionOnlyCompress = extractAssistantAction({
		content: [{ type: "toolCall", name: "compress", arguments: { startRef: "m1", endRef: "m5" } }],
	});
	const cOnly = classifyTurnCompression({
		message: { content: [] },
		action: actionOnlyCompress,
		promptTokens: 20_000,
		prevPromptTokens: 19_000,
		biliDetails: { blocksCreated: 2, outcome: "ok" },
	});
	assert(cOnly.kind === "bili_tool_only" && cOnly.blocksCreated === 2, `纯 Bili 维护轮应标为 bili_tool_only：${JSON.stringify(cOnly)}`);

	const actionMixed = extractAssistantAction({
		content: [
			{ type: "toolCall", name: "acp_status", arguments: {} },
			{ type: "toolCall", name: "read", arguments: { path: "a.ts" } },
		],
	});
	assert(
		classifyTurnCompression({ message: { content: [] }, action: actionMixed, promptTokens: 1000 }).kind === "bili_tool_mixed",
		"混调工具应标为 bili_tool_mixed",
	);

	const cMarker = classifyTurnCompression({
		message: { content: [{ type: "text", text: "📦 [ACP] compressed 12 messages\nok" }] },
		action: { textChars: 40, thinkingChars: 0, toolCalls: [] },
		promptTokens: 5000,
		prevPromptTokens: 20_000,
	});
	assert(cMarker.kind === "bili_acp_marker" && cMarker.postFoldTurn === true, "ACP 标记应标为 bili_acp_marker 且标记 postFoldTurn");

	const cAuto = classifyTurnCompression({
		message: { content: [{ type: "text", text: "continuing" }] },
		action: { textChars: 10, thinkingChars: 0, toolCalls: [] },
		promptTokens: 9_000,
		prevPromptTokens: 25_000,
	});
	assert(cAuto.kind === "bili_auto_fold" && cAuto.postFoldTurn === true, "prompt 骤降应识别为 bili_auto_fold");

	// 3) SessionTraceTracker：compress 工具成功后下一轮自动带 postFoldTurn；side_usage 不重复。
	const tracker = new SessionTraceTracker();
	tracker.onTurnStart(false, 100);
	tracker.onAssistantMessageEnd(
		{
			role: "assistant",
			content: [{ type: "toolCall", name: "compress", arguments: {} }],
			usage: { input: 50, cacheRead: 20_000, cacheWrite: 0, output: 30, cost: { total: 0.01 } },
		},
		{ now: 200 },
	);
	const toolEvt = tracker.onToolResult({
		toolName: "compress",
		isError: false,
		details: { outcome: "ok", blocksCreated: 1 },
		usage: { input: 500, output: 100, cost: 0.002 },
	});
	assert(toolEvt?.kind === "tool_usage" && toolEvt.usage.total === 600, "工具自带 usage 应生成 tool_usage 记录");

	tracker.onTurnStart(false, 300);
	const afterFold = tracker.onAssistantMessageEnd(
		{
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			usage: { input: 50, cacheRead: 3_000, cacheWrite: 4_000, output: 20, cost: { total: 0.02 } },
		},
		{ now: 400 },
	);
	assert(
		afterFold?.compression.postFoldTurn === true && afterFold?.compression.blocksCreated === 1,
		`compress 之后的下一轮必须自动标 postFoldTurn=true 且保留 blocksCreated：${JSON.stringify(afterFold?.compression)}`,
	);

	const entries = [
		{ type: "usage", id: "u-1", kind: "cache_warm", provider: "openai", model: "gpt-5.4", usage: { input: 200, output: 0, cacheWrite: 500, cost: 0.001 } },
	];
	assert(tracker.drainNewUsageEntries(entries).length === 1, "首次应提取未见过的 side_usage");
	assert(tracker.drainNewUsageEntries(entries).length === 0, "重复扫描不得重复输出同一 UsageEntry");
});

await check("token-trace：多维聚合准确拆解业务/Bili/压缩成本、工具/沟通边与缓存失效率根因", () => {
	const records = [
		// 1) coldStart：w1 首轮
		{
			version: 1,
			kind: "turn",
			ts: 1000,
			agent: { name: "w1", codename: "阿岩", role: "worker", department: "core" },
			model: { provider: "openai", id: "gpt-5.4" },
			trigger: { kind: "task_assign", from: "boss" },
			action: { stopReason: "toolUse", textChars: 30, thinkingChars: 0, toolCalls: [{ name: "bash", argsChars: 40 }] },
			usage: { input: 2000, cacheRead: 0, cacheWrite: 1000, output: 100, reasoning: 20, total: 3100, cost: 0.05 },
			compression: { kind: "none" },
			durationMs: 500,
		},
		// 2) stewardReanchor：w1 第二轮因状态块重锚导致 cacheWrite
		{
			version: 1,
			kind: "turn",
			ts: 2000,
			agent: { name: "w1", codename: "阿岩", role: "worker", department: "core" },
			model: { provider: "openai", id: "gpt-5.4" },
			trigger: { kind: "tool_result", from: "bash", prevToolResultChars: 12000 },
			action: { stopReason: "toolUse", textChars: 20, thinkingChars: 0, toolCalls: [{ name: "compress", argsChars: 60 }] },
			usage: { input: 500, cacheRead: 1000, cacheWrite: 2000, output: 80, total: 3580, cost: 0.04 },
			cache: { prevPromptTokens: 3000, promptDelta: 500, idleMs: 1000, stewardReanchored: true },
			compression: { kind: "bili_tool_only", tools: ["compress"], blocksCreated: 2 },
			durationMs: 400,
		},
		// 3) postCompression：w1 第三轮支付折叠后重写税 + talk 给 r1
		{
			version: 1,
			kind: "turn",
			ts: 3000,
			agent: { name: "w1", codename: "阿岩", role: "worker", department: "core" },
			model: { provider: "openai", id: "gpt-5.4" },
			trigger: { kind: "tool_result", from: "compress", prevToolResultChars: 120 },
			action: { stopReason: "stop", textChars: 100, thinkingChars: 0, toolCalls: [{ name: "talk", argsChars: 240, target: "r1" }] },
			usage: { input: 200, cacheRead: 400, cacheWrite: 1500, output: 300, total: 2400, cost: 0.03 },
			cache: { prevPromptTokens: 3500, promptDelta: -1400, idleMs: 1000 },
			compression: { kind: "none", postFoldTurn: true },
			durationMs: 600,
		},
		// 4) ttlExpired：r1 空闲超 5 分钟
		{
			version: 1,
			kind: "turn",
			ts: 400_000,
			agent: { name: "r1", codename: "周审", role: "reviewer", department: "core" },
			model: { provider: "anthropic", id: "claude-sonnet-4" },
			trigger: { kind: "talk", from: "w1" },
			action: { stopReason: "stop", textChars: 500, thinkingChars: 200, toolCalls: [{ name: "report", argsChars: 400, reportKind: "done" }] },
			usage: { input: 1000, cacheRead: 0, cacheWrite: 3000, output: 900, reasoning: 400, total: 4900, cost: 0.08 },
			cache: { prevPromptTokens: 4000, promptDelta: 0, idleMs: TRACE_CACHE_TTL_MS + 10_000 },
			compression: { kind: "none" },
			durationMs: 1500,
		},
		// 5) Pi compaction 旁路消耗
		{
			version: 1,
			kind: "compaction",
			ts: 405_000,
			agent: { name: "boss", codename: "boss", role: "boss", department: "" },
			trigger: { kind: "compaction", from: "pi" },
			action: { textChars: 300, thinkingChars: 0, toolCalls: [] },
			usage: { input: 500, cacheRead: 0, cacheWrite: 0, output: 100, total: 600, cost: 0.01 },
			compression: { kind: "pi_compact", postFoldTurn: true },
			durationMs: 0,
		},
	];

	const s = summarizeTokenTrace(records);
	assert(s.totals.records === 5 && s.totals.turns === 4 && s.totals.compactions === 1, "计数汇总异常");
	assert(Math.abs(s.totals.cost - 0.21) < 1e-9, `总费用应为 0.21，实际 ${s.totals.cost}`);
	const splitSum =
		s.costSplit.business.cost +
		s.costSplit.biliToolOnly.cost +
		s.costSplit.biliToolMixed.cost +
		s.costSplit.biliAutoAndPostFold.cost +
		s.costSplit.piCompact.cost +
		s.costSplit.toolAndSideUsage.cost;
	assert(Math.abs(splitSum - s.totals.cost) < 1e-9, `成本拆解必须严格加和等于总成本：${splitSum} vs ${s.totals.cost}`);
	assert(s.bili.toolOnlyTurns === 1 && s.bili.postFoldTurns === 1 && s.bili.blocksCreated === 2, `Bili 统计异常：${JSON.stringify(s.bili)}`);
	assert(s.byAgent[0].name === "w1" && Math.abs(s.byAgent[0].cost - 0.12) < 1e-9, "成员按费用降序排列");
	assert(s.byTool.find((t) => t.tool === "bash")?.avgPrevResultChars === 12000, "应将上轮注入体积归因到产出该结果的 bash 工具");
	assert(s.byTool.find((t) => t.tool === "compress")?.avgPrevResultChars === 120, "应将 compress 结果体积归因到 compress 工具");
	assert(s.byEdge.some((e) => e.from === "w1" && e.to === "r1" && e.avgChars === 240), "应统计 w1 -> r1 沟通边");
	assert(s.cacheHealth.causes.coldStart.count === 1, "coldStart 应为 1");
	assert(s.cacheHealth.causes.stewardReanchor.count === 1, "stewardReanchor 应为 1");
	assert(s.cacheHealth.causes.postCompression.count === 1, "postCompression 应为 1");
	assert(s.cacheHealth.causes.ttlExpired.count === 1, "ttlExpired 应为 1");
	assert(s.cacheHealth.topMisses.length === 3, `非冷启动 Miss 事件应有 3 条，实际 ${s.cacheHealth.topMisses.length}`);
	// extractRawUsage 兼容性 sanity check
	assert(extractRawUsage({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 0.5 }).total === 10, "extractRawUsage 应兼容标量 cost");
});
