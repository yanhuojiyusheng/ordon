import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, check, freshProject, hireMembers, load, loadTeam, saveTeam, StewardRuntime } from "./lib/context.mjs";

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

await check("token-trace：LiveContext.didReanchor 准确区分冷启动、复用与重锚", async () => {
	const { LiveContext } = await load("extension/retention.js");
	const live = new LiveContext();
	const msg1 = { role: "user", content: "hi" };
	const msg2 = { role: "assistant", content: "ok" };

	live.apply("s1", [msg1], { state: "S1", scope: "task-1" });
	assert(live.didReanchor("s1") === false, "冷启动首锚不应标为重锚");

	live.apply("s1", [msg1, msg2], { state: "S1", scope: "task-1" });
	assert(live.didReanchor("s1") === false, "同 scope 且前置未变时复用缓存，不应标为重锚");

	live.apply("s1", [msg1, msg2], { state: "S2", scope: "task-2" });
	assert(live.didReanchor("s1") === true, "scope 变化触发重锚时 didReanchor 应为 true");

	live.apply("s1", [msg1, msg2], { state: "S2", scope: "task-2", reanchor: true });
	assert(live.didReanchor("s1") === true, "显式 reanchor 触发重锚时 didReanchor 应为 true");

	// 第三方压缩工具返回成功结果时触发透明压缩重锚。
	live.apply("s1", [msg1, msg2], { state: "S2", scope: "task-2" });
	assert(live.didReanchor("s1") === false, "常规复播应回落 false");
	live.apply(
		"s1",
		[msg1, msg2, { role: "toolResult", toolName: "compress", isError: false, details: { outcome: "ok", blocksCreated: 1 } }],
		{ state: "S2", scope: "task-2" },
	);
	assert(live.didReanchor("s1") === true, "第三方透明压缩触发重锚时 didReanchor 应为 true");
});

await check("token-trace：StewardRuntime 吸收 rack turn_trace 事件并补全角色/部门/taskId 落盘", async () => {
	const { dir, paths } = freshProject("trace-runtime-absorb");
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "core" }]);
	saveTeam(paths, team);

	const rt = new StewardRuntime({ cwd: dir, deliverToBoss() {} });
	rt.start();
	rt.tracker.begin("w1", "t-trace-9");

	const emitMemberEvent = (member, event) => {
		for (const handler of rt.pool.eventHandlers) handler(member, event);
	};
	assert(rt.pool.eventHandlers.length > 0, "应注册 pool.eventHandlers 监听");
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
			action: { stopReason: "stop", textChars: 42, thinkingChars: 0, toolCalls: [] },
			usage: { input: 300, cacheRead: 700, cacheWrite: 0, output: 80, total: 1080, cost: 0.012 },
			compression: { kind: "none" },
			durationMs: 420,
		},
	});

	const rows = rt.tokenTraces();
	assert(rows.length === 1, `应写入 1 条成员追踪，实际 ${rows.length}`);
	assert(
		rows[0].agent.name === "w1" &&
			rows[0].agent.codename === "阿岩" &&
			rows[0].agent.role === "worker" &&
			rows[0].agent.department === "core" &&
			rows[0].taskId === "t-trace-9" &&
			rows[0].usage.total === 1080,
		`成员上下文与 taskId 补全错误：${JSON.stringify(rows[0])}`,
	);

	// 过时代次事件不得写入。
	emitMemberEvent("w1", {
		kind: "turn_trace",
		generation: 99,
		trace: { ...rows[0], ts: 6000 },
	});
	assert(rt.tokenTraces().length === 1, "过时代次的 turn_trace 应被忽略");

	// 环境变量关闭时不新增写入。
	const prev = process.env.PI_STEWARD_TOKEN_TRACE;
	process.env.PI_STEWARD_TOKEN_TRACE = "0";
	try {
		emitMemberEvent("w1", {
			kind: "turn_trace",
			generation: 1,
			trace: { ...rows[0], ts: 7000 },
		});
		assert(rt.tokenTraces().length === 1, "PI_STEWARD_TOKEN_TRACE=0 时不得写入新追踪");
	} finally {
		if (prev === undefined) delete process.env.PI_STEWARD_TOKEN_TRACE;
		else process.env.PI_STEWARD_TOKEN_TRACE = prev;
	}
	await rt.stopAndWait();
});

await check("token-trace：boss 扩展钩子完整采集 turn / tool_usage / compaction / side_usage 且不重复记旧历史", async () => {
	const { default: install } = await load("extension/steward.js");
	const { dir, paths } = freshProject("trace-boss-hooks");
	const handlers = new Map();
	const pi = {
		on: (name, fn) => handlers.set(name, fn),
		registerCommand: (name, def) => handlers.set(`cmd:${name}`, def.handler),
		registerTool: (def) => handlers.set(`tool:${def.name}`, def),
		appendEntry: () => {},
		sendMessage: () => {},
		sendUserMessage: () => {},
	};
	install(pi);

	const sessionEntries = [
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
			theme: { fg: (_c, t) => t, bold: (t) => t },
			input: async () => undefined,
		},
		sessionManager: {
			getSessionId: () => "boss-sess-1",
			getSessionFile: () => join(dir, "boss-sess-1.jsonl"),
			getEntries: () => sessionEntries,
		},
	};

	await handlers.get("session_start")({ type: "session_start", reason: "startup" }, ctx);
	await handlers.get("cmd:steward")("start 排查耗电", ctx);

	// 1) 主回合：context -> turn_start -> delta -> message_end + 新增 side_usage
	const baseMsgs = [{ role: "user", content: "[from user]\n排查耗电" }];
	handlers.get("context_with_system")({ type: "context_with_system", messages: baseMsgs }, ctx);
	handlers.get("turn_start")({ type: "turn_start", turnIndex: 0, timestamp: 1000 }, ctx);
	handlers.get("message_update")({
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
		usage: { input: 50, cacheWrite: 200, output: 0, totalTokens: 250, cost: { total: 0.002 } },
	});
	handlers.get("message_end")(
		{
			type: "message_end",
			message: {
				role: "assistant",
				provider: "openai",
				model: "gpt-5.4",
				stopReason: "stop",
				content: [{ type: "text", text: "收到" }],
				usage: { input: 100, cacheRead: 400, cacheWrite: 0, output: 20, totalTokens: 520, cost: { total: 0.004 } },
			},
		},
		ctx,
	);

	// 2) tool_result 带 usage + session_compact 带 usage
	handlers.get("tool_result")(
		{
			type: "tool_result",
			toolName: "compress",
			isError: false,
			usage: { input: 300, output: 60, totalTokens: 360, cost: { total: 0.003 } },
		},
		ctx,
	);
	handlers.get("session_compact")(
		{
			type: "session_compact",
			compactionEntry: { summary: "摘要", usage: { input: 400, output: 80, totalTokens: 480, cost: { total: 0.005 } } },
		},
		ctx,
	);

	await handlers.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }, ctx);

	const rows = readTokenTrace(paths);
	const kinds = rows.map((r) => r.kind);
	assert(
		kinds.includes("turn") && kinds.includes("side_usage") && kinds.includes("tool_usage") && kinds.includes("compaction"),
		`boss 钩子应采集全部四类追踪记录，实际：${JSON.stringify(kinds)}`,
	);
	assert(
		!rows.some((r) => r.kind === "side_usage" && r.usage.total === 999),
		"恢复会话时历史 UsageEntry 不得重复记入 trace",
	);
	assert(rows.every((r) => r.agent.name === "boss" && r.agent.role === "boss"), "boss 追踪记录的 agent 标识必须为 boss");
});

const analyzeScript = fileURLToPath(new URL("../analyze-tokens.mjs", import.meta.url));

await check("token-trace：analyze-tokens --file 合并轮转文件并输出结构化 JSON 与人类可读报表", async () => {
	const { paths } = freshProject("analyze-cli-file");
	const makeRec = (overrides) => ({
		version: 1,
		kind: "turn",
		ts: 1_760_000_000_000,
		agent: { name: "w1", codename: "阿岩", role: "worker", department: "核心" },
		model: { provider: "openai", id: "gpt-5.4" },
		trigger: { kind: "task_assign", from: "boss" },
		action: { stopReason: "toolUse", textChars: 30, thinkingChars: 0, toolCalls: [{ name: "talk", argsChars: 120, target: "r1" }] },
		usage: { input: 200, cacheRead: 800, cacheWrite: 0, output: 100, total: 1100, cost: 0.02 },
		cache: { prevPromptTokens: 900, promptDelta: 100 },
		compression: { kind: "none" },
		durationMs: 600,
		...overrides,
	});

	appendTokenTrace(paths, makeRec({ ts: 1000 }));
	writeFileSync(`${paths.tokenTrace}.1`, `${JSON.stringify(makeRec({ ts: 500, agent: { name: "r1", codename: "周审", role: "reviewer", department: "审查" }, compression: { kind: "bili_tool_only", tools: ["compress"], blocksCreated: 1 }, usage: { input: 100, cacheRead: 300, cacheWrite: 0, output: 50, total: 450, cost: 0.01 } }))}\n`, "utf8");

	const jsonOut = execFileSync(process.execPath, [analyzeScript, "--file", paths.tokenTrace, "--json"], { encoding: "utf8" });
	const parsed = JSON.parse(jsonOut);
	assert(parsed.summary.totals.records === 2, `应合并 .1 与当前 trace 共 2 条，实际 ${parsed.summary.totals.records}`);
	assert(Math.abs(parsed.summary.totals.cost - 0.03) < 1e-9, `合并总成本应为 0.03：${parsed.summary.totals.cost}`);
	assert(parsed.summary.costSplit.business.count === 1 && parsed.summary.costSplit.biliToolOnly.count === 1, "成本拆解桶计数异常");
	assert(parsed.summary.byEdge.some((e) => e.from === "w1" && e.to === "r1" && e.count === 1), "应统计 w1 -> r1 沟通边");

	const textOut = execFileSync(process.execPath, [analyzeScript, "--file", paths.tokenTrace, "--top", "5"], { encoding: "utf8" });
	assert(textOut.includes("成员耗散榜") && textOut.includes("成本归因拆解") && textOut.includes("阿岩(w1)"), `文本报表缺少关键区块：${textOut}`);
});

await check("token-trace：analyze-tokens --sessions 支持离线直读 Pi session JSONL 并关联花名册", async () => {
	const { dir, paths } = freshProject("analyze-cli-sessions");
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "平台" }]);
	saveTeam(paths, team);

	const sessDir = join(paths.root, "sessions");
	mkdirSync(sessDir, { recursive: true });
	const w1Lines = [
		{ type: "session", id: "sess-w1-offline", timestamp: "2026-12-01T10:00:00Z" },
		{ type: "message", timestamp: 1000, message: { role: "user", content: "[talk from boss]\n修个 bug" } },
		{
			type: "message",
			timestamp: 2000,
			message: {
				role: "assistant",
				provider: "anthropic",
				model: "claude-sonnet",
				stopReason: "toolUse",
				content: [{ type: "toolCall", name: "compress", arguments: { goal: "shrink" } }],
				usage: { input: 300, cacheRead: 12000, cacheWrite: 0, output: 150, totalTokens: 12450, cost: { total: 0.04 } },
			},
		},
		{ type: "message", timestamp: 2100, message: { role: "toolResult", toolName: "compress", isError: false, content: "ok", details: { blocksCreated: 2, outcome: "folded" }, usage: { input: 200, output: 40, totalTokens: 240, cost: { total: 0.005 } } } },
		{
			type: "message",
			timestamp: 3000,
			message: {
				role: "assistant",
				provider: "anthropic",
				model: "claude-sonnet",
				stopReason: "toolUse",
				content: [{ type: "toolCall", name: "talk", arguments: { target: "boss", text: "done" } }],
				usage: { input: 200, cacheRead: 4000, cacheWrite: 1500, output: 120, totalTokens: 5820, cost: { total: 0.03 } },
			},
		},
		{ type: "usage", timestamp: 3500, kind: "cache_warm", provider: "anthropic", model: "claude-sonnet", usage: { input: 50, cacheWrite: 100, output: 0, totalTokens: 150, cost: { total: 0.002 } } },
	];
	writeFileSync(join(sessDir, "w1.jsonl"), `${w1Lines.map((l) => JSON.stringify(l)).join("\n")}\n`, "utf8");

	const rawJson = execFileSync(process.execPath, [analyzeScript, "--cwd", dir, "--sessions", sessDir, "--json"], { encoding: "utf8" });
	const parsed = JSON.parse(rawJson);
	assert(parsed.summary.totals.turns === 2 && parsed.summary.totals.toolUsages === 1 && parsed.summary.totals.sideUsages === 1, `离线解析条数异常：${JSON.stringify(parsed.summary.totals)}`);
	assert(parsed.summary.bili.toolOnlyTurns === 1 && parsed.summary.bili.postFoldTurns === 1 && parsed.summary.bili.blocksCreated === 2, `离线 Bili 归因异常：${JSON.stringify(parsed.summary.bili)}`);
	assert(parsed.summary.byAgent[0]?.codename === "阿岩" && parsed.summary.byAgent[0]?.role === "worker", `应关联 team.json 的代号与职位：${JSON.stringify(parsed.summary.byAgent)}`);
	assert(parsed.summary.byEdge.some((e) => e.from === "w1" && e.to === "boss"), "应识别 talk -> boss 边");
});
