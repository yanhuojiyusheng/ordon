import { stripTerminalSequences } from "@earendil-works/pi-tui";
import {
	assert,
	check,
	freshProject,
	hireMembers,
	load,
	loadTeam,
	runStewardCommand,
	saveTeam,
	StewardRuntime,
	useMockTimers,
	visibleWidth,
} from "./lib/context.mjs";

const costMod = await load("tui/cost/index.js");
const costRenderMod = await load("tui/cost/render.js");
const viewMod = await load("tui/view/index.js");

const {
	buildCostSnapshot,
	COST_TABS,
	CostOverlayComponent,
	CostOverlayController,
	parseCostArgs,
	renderCostView,
	sortCostAgents,
	turnRecordKey,
} = costMod;
const { fitAgentLabel, fitAgentWho } = costRenderMod;
const { createPalette } = viewMod;

const fakeTheme = (appearance = "dark") => ({
	appearance,
	getColorMode: () => "truecolor",
	getFgAnsi: (token) => {
		const map = {
			accent: "\x1b[38;2;90;170;255m",
			success: "\x1b[38;2;80;210;130m",
			warning: "\x1b[38;2;240;190;70m",
			error: "\x1b[38;2;240;90;90m",
			muted: "\x1b[38;2;140;145;160m",
			dim: "\x1b[38;2;100;105;120m",
			text: "\x1b[38;2;230;235;245m",
			borderMuted: "\x1b[38;2;75;80;95m",
			mdLink: "\x1b[38;2;160;140;255m",
			customMessageLabel: "\x1b[38;2;195;130;255m",
		};
		return map[token] ?? "";
	},
});

function makeRichSnapshotInput() {
	const baseTs = 1_760_000_000_000;
	return {
		now: baseTs + 120_000,
		boss: {
			usage: { input: 500, output: 200, cacheRead: 1500, cacheWrite: 0, total: 2200 },
			cost: 0.03,
		},
		members: [
			{
				who: "阿岩(w1)",
				name: "w1",
				role: "worker",
				tokens: 1100,
				cost: 0.015,
				usage: { input: 200, output: 100, cacheRead: 800, cacheWrite: 0, total: 1100 },
				model: "stub/fast-worker",
			},
			{
				who: "周审(r1)",
				name: "r1",
				role: "reviewer",
				tokens: 5000,
				cost: 0.12,
				usage: { input: 400, output: 2600, cacheRead: 1500, cacheWrite: 500, total: 5000 },
				model: "stub/smart-reviewer",
			},
		],
		metrics: [
			{
				version: 1,
				taskId: "t-ui-1",
				member: "w1",
				codename: "阿岩",
				role: "worker",
				department: "核心",
				status: "done",
				startedAt: baseTs,
				finishedAt: baseTs + 3000,
				durationMs: 3000,
				usage: { input: 200, output: 100, cacheRead: 800, cacheWrite: 0, total: 1100 },
				cost: 0.015,
				worktree: false,
				retries: 0,
				model: "stub/fast-worker",
			},
		],
		traces: [
			{
				version: 1,
				kind: "turn",
				ts: baseTs + 1000,
				agent: { name: "boss", codename: "boss", role: "boss", department: "" },
				model: { provider: "stub", id: "boss-model" },
				trigger: { kind: "user" },
				action: {
					stopReason: "toolUse",
					textChars: 60,
					thinkingChars: 120,
					toolCalls: [{ name: "create_task", argsChars: 240, target: "w1", taskId: "t-ui-1" }],
				},
				usage: {
					input: 500,
					cacheRead: 1500,
					cacheWrite: 0,
					output: 200,
					total: 2200,
					cost: 0.03,
					costBreakdown: { input: 0.005, output: 0.02, cacheRead: 0.005, cacheWrite: 0 },
				},
				compression: { kind: "none" },
				durationMs: 1400,
			},
			{
				version: 1,
				kind: "turn",
				ts: baseTs + 2000,
				agent: { name: "w1", codename: "阿岩", role: "worker", department: "核心" },
				taskId: "t-ui-1",
				model: { provider: "stub", id: "fast-worker" },
				trigger: { kind: "task_assign", from: "boss", prevToolResultChars: 180 },
				action: {
					stopReason: "toolUse",
					textChars: 40,
					thinkingChars: 0,
					toolCalls: [{ name: "bash", argsChars: 80 }],
				},
				usage: { input: 200, cacheRead: 800, cacheWrite: 0, output: 100, total: 1100, cost: 0.015 },
				compression: { kind: "none" },
				durationMs: 900,
			},
			{
				version: 1,
				kind: "turn",
				ts: baseTs + 4000,
				agent: { name: "r1", codename: "周审", role: "reviewer", department: "审查" },
				model: { provider: "stub", id: "smart-reviewer" },
				trigger: { kind: "talk", from: "w1" },
				action: {
					stopReason: "toolUse",
					textChars: 300,
					thinkingChars: 900,
					toolCalls: [
						{ name: "compress", argsChars: 120 },
						{ name: "talk", argsChars: 420, target: "w1" },
					],
				},
				usage: { input: 400, cacheRead: 1500, cacheWrite: 500, output: 2600, total: 5000, cost: 0.12 },
				cache: { prevPromptTokens: 4500, promptDelta: -2100, idleMs: 360_000, stewardReanchored: true },
				compression: { kind: "bili_tool_mixed", tools: ["compress"], blocksCreated: 1, postFoldTurn: true },
				durationMs: 5200,
			},
			{
				version: 1,
				kind: "turn",
				ts: baseTs + 6000,
				agent: { name: "ghost", codename: "旧工", role: "worker", department: "临时" },
				model: { provider: "stub", id: "old-model" },
				trigger: { kind: "tool_result", from: "bash", isError: true, prevToolResultChars: 3200 },
				action: { stopReason: "stop", textChars: 180, thinkingChars: 0, toolCalls: [] },
				usage: { input: 100, cacheRead: 100, cacheWrite: 50, output: 150, total: 400, cost: 0.004 },
				compression: { kind: "bili_auto_fold", postFoldTurn: true },
				durationMs: 800,
				isRetry: true,
			},
		],
	};
}

await check("成本视图：parseCostArgs 解析 --plain / detail / 页签快捷词", async () => {
	const dflt = parseCostArgs("");
	assert(dflt.mode === "window" && dflt.detail === false && dflt.tab === undefined, `默认解析异常：${JSON.stringify(dflt)}`);

	const detailArg = parseCostArgs("detail");
	assert(detailArg.mode === "window" && detailArg.detail === true, `detail 解析异常：${JSON.stringify(detailArg)}`);

	const plain = parseCostArgs("--plain -d");
	assert(plain.mode === "plain" && plain.detail === true, `--plain 解析异常：${JSON.stringify(plain)}`);

	assert(parseCostArgs("tools").tab === "tools", "tools 页签解析失败");
	assert(parseCostArgs("bili").tab === "cache", "bili/cache 页签解析失败");
	assert(parseCostArgs("turns").tab === "turns", "turns 页签解析失败");
	assert(parseCostArgs("5").tab === "turns", "数字 5 页签解析失败");
});

await check("成本视图：buildCostSnapshot 合并 boss/成员/历史 trace 并按多维排序", async () => {
	const snap = buildCostSnapshot(makeRichSnapshotInput());
	assert(snap.hasData && snap.hasTraces, "应识别有数据且有 trace");
	assert(snap.agents.length === 4, `应合并 boss + w1 + r1 + 历史 ghost 共 4 人：${snap.agents.length}`);
	assert(snap.agents[0]?.name === "r1", `默认按费用降序首行应为 r1：${snap.agents[0]?.name}`);

	const byOutput = sortCostAgents(snap.agents, "output");
	assert(byOutput[0]?.name === "r1", "按 output 排序首行应为 r1");
	const byCache = sortCostAgents(snap.agents, "cache");
	assert(byCache[0]?.name === "w1", `按 cache 排序首行应为 w1(73%)：${byCache[0]?.name}`);

	// Live 用量高于 trace 时应保留更大累计值
	const liveHigher = buildCostSnapshot({
		boss: { usage: { input: 5000, output: 1000, cacheRead: 2000, cacheWrite: 0, total: 8000 }, cost: 0.25 },
		members: [],
		metrics: [],
		traces: makeRichSnapshotInput().traces.filter((r) => r.agent.name === "boss"),
	});
	const bossRow = liveHigher.agents.find((a) => a.name === "boss");
	assert(bossRow && bossRow.usage.total === 8000 && bossRow.cost === 0.25, `live>trace 合并失败：${JSON.stringify(bossRow)}`);
});

await check("成本视图：renderCostView 五页签/弹窗/空态与多尺寸定宽定高 + E2E 正则兼容", async () => {
	const snap = buildCostSnapshot(makeRichSnapshotInput());
	const palette = createPalette(fakeTheme("dark"), false);
	const asciiPalette = createPalette(fakeTheme("light"), true);

	for (const [w, h] of [[60, 18], [80, 24], [120, 35], [160, 45]]) {
		for (const tabObj of COST_TABS) {
			const state = { tab: tabObj.key, sortKey: "cost", cursor: 0, scroll: 0, detailScroll: 0, showHelp: false };
			const lines = renderCostView(snap, state, w, h, palette);
			assert(lines.length === h, `${tabObj.key}@${w}x${h} 行数应为 ${h}，实际 ${lines.length}`);
			for (let row = 0; row < lines.length; row++) {
				const vw = visibleWidth(lines[row]);
				assert(vw === w, `${tabObj.key}@${w}x${h} 第 ${row} 行宽应为 ${w}，实际 ${vw}`);
			}
		}
	}

	const overviewPlain = stripTerminalSequences(
		renderCostView(snap, { tab: "overview", sortKey: "cost", cursor: 0, scroll: 0, detailScroll: 0, showHelp: false }, 100, 26, palette).join("\n"),
	);
	assert(/阿岩\s+1100 tok/.test(overviewPlain) && !overviewPlain.includes("阿岩(w1)"), `Overview 成员行应仅显示中文名字：${overviewPlain}`);
	assert(/boss\(前台\)\s+2200 tok/.test(overviewPlain), `Overview 应展示 boss(前台) tok：${overviewPlain}`);

	// 成员详情弹窗、回合详情弹窗、帮助弹窗、ASCII 与空态
	const agentDetail = stripTerminalSequences(
		renderCostView(snap, { tab: "agents", sortKey: "cost", cursor: 0, scroll: 0, detailKind: "agent", detailId: "r1", detailScroll: 0, showHelp: false }, 100, 26, palette).join("\n"),
	);
	assert(agentDetail.includes("成员详情 · 周审(r1)") && agentDetail.includes("Token 明细"), "成员详情弹窗应保留英文 ID");

	const turnDetail = stripTerminalSequences(
		renderCostView(snap, { tab: "turns", sortKey: "cost", cursor: 0, scroll: 0, detailKind: "turn", detailId: turnRecordKey(snap.recentTurns[2]), detailScroll: 0, showHelp: false }, 100, 26, asciiPalette).join("\n"),
	);
	assert(turnDetail.includes("回合详情") && turnDetail.includes("任务ID: t-ui-1") && turnDetail.includes("阿岩(w1)") && turnDetail.includes("M13 脱敏摘要"), "回合详情弹窗应保留任务ID与英文 ID");

	const helpLines = renderCostView(snap, { tab: "overview", sortKey: "cost", cursor: 0, scroll: 0, detailScroll: 0, showHelp: true }, 90, 24, asciiPalette);
	assert(helpLines.length === 24 && stripTerminalSequences(helpLines.join("\n")).includes("Cost 分析窗口快捷键"), "应渲染帮助弹窗");

	// Cache 页高代价行必须展示实际漏命中量（prevPrompt - cacheRead），而非本轮 input。
	const missEvent = snap.traceSummary.cacheHealth.topMisses.find((m) => m.agentName === "r1");
	assert(missEvent && missEvent.missedTokens === 3000 && missEvent.input === 400, `r1 缓存事件应漏命中 3000、input 400：${JSON.stringify(missEvent)}`);
	const cachePlain = stripTerminalSequences(
		renderCostView(snap, { tab: "cache", sortKey: "cost", cursor: 0, scroll: 0, detailScroll: 0, showHelp: false }, 140, 40, palette).join("\n"),
	);
	assert(/miss 3000\s+cw 500/.test(cachePlain), `Cache 页应展示实际漏命中 3000：${cachePlain}`);
	assert(!/miss 400\s+cw 500/.test(cachePlain), "Cache 页不应把本轮 input 400 当作漏命中展示");

	const emptySnap = buildCostSnapshot({ members: [], metrics: [], traces: [] });
	const emptyText = stripTerminalSequences(
		renderCostView(emptySnap, { tab: "overview", sortKey: "cost", cursor: 0, scroll: 0, detailScroll: 0, showHelp: false }, 80, 20, palette).join("\n"),
	);
	assert(emptyText.includes("暂无成员消耗数据"), "空态应给出清晰提示");
});

await check("成本视图：CostOverlayComponent 键盘交互与 CostOverlayController 非交互降级", async () => {
	let renders = 0;
	let closed = 0;
	const comp = new CostOverlayComponent(
		{ terminal: { rows: 24 }, requestRender: () => { renders += 1; } },
		fakeTheme("dark"),
		{
			getCtx: () => undefined,
			getSnapshotInput: () => makeRichSnapshotInput(),
			getViewConfig: () => ({ ascii: false }),
		},
		() => { closed += 1; },
	);

	assert(comp.currentTab === "overview", "初始应在 overview 页");
	comp.handleInput("2");
	assert(comp.currentTab === "agents" && renders === 1, "按 2 应切到 agents");
	comp.handleInput("s");
	comp.handleInput("\r");
	let out = stripTerminalSequences(comp.render(100).join("\n"));
	assert(out.includes("成员详情 ·") && out.includes("Token 明细"), "agents 按 Enter 应打开成员详情弹窗");
	comp.handleInput("\x1b");
	out = stripTerminalSequences(comp.render(100).join("\n"));
	assert(!out.includes("Token 明细") && closed === 0, "按 Esc 应关闭详情弹窗而非直接退出窗口");

	comp.handleInput("?");
	out = stripTerminalSequences(comp.render(100).join("\n"));
	assert(out.includes("Cost 分析窗口快捷键"), "按 ? 应打开帮助");
	comp.handleInput("\x1b");

	comp.handleInput("\t");
	assert(comp.currentTab === "tools", `Tab 应前进到 tools：${comp.currentTab}`);
	comp.handleInput("5");
	assert(comp.currentTab === "turns", "按 5 应切到 turns");
	comp.handleInput("\x1b");
	assert(closed === 1, "在主页面按 Esc 应关闭窗口");
	comp.dispose();

	// 非 TUI ctx 静默返回 false 以便命令回退纯文本
	const ctrl = new CostOverlayController({
		getCtx: () => ({ hasUI: false, mode: "print", ui: {} }),
		getSnapshotInput: () => ({ members: [], metrics: [], traces: [] }),
		getViewConfig: () => undefined,
	});
	assert(ctrl.open() === false && !ctrl.isOpen, "非 TUI 环境 open() 应返回 false");
});

await check("成本视图：快照读取抛错时键盘/滚轮与 render 均兜住并在修复后自动重试", () => {
	let broken = true;
	let closed = 0;
	const comp = new CostOverlayComponent(
		{ terminal: { rows: 24 }, requestRender() {} },
		fakeTheme("dark"),
		{
			getCtx: () => undefined,
			getSnapshotInput: () => {
				if (broken) throw new Error("loadCostReport failed: /home/someone/secret/cost.json 读取失败");
				return makeRichSnapshotInput();
			},
			getViewConfig: () => ({ ascii: true }),
		},
		() => {
			closed += 1;
		},
	);
	try {
		// 冷启动即失败：旧实现下 render/moveSelection 会把异常冒到 pi-tui 定时渲染（宿主退出）。
		const errText = stripTerminalSequences(comp.render(100).join("\n"));
		assert(errText.includes("读取用量数据失败") && errText.includes("loadCostReport failed"), `应展示可读错误原因：${errText}`);
		assert(errText.includes("/home/someone/secret/cost.json"), "错误行应保留原始 message 供排障");
		assert(!/\n\s*at\s/.test(errText), "错误行不得包含堆栈");

		// 错误态下键盘选择、Tab 切页、滚轮都不得抛异常。
		comp.handleInput("\r");
		comp.handleInput("\t");
		comp.handleMouse({ type: "wheel", wheelDelta: 1 });
		comp.handleInput("\x1b");
		assert(closed === 1, "错误态下按 Esc 仍应能关闭窗口");

		// 数据修复后下一次 render 自动重建快照并恢复正常画面。
		broken = false;
		const okText = stripTerminalSequences(comp.render(100).join("\n"));
		assert(!okText.includes("读取用量数据失败") && okText.includes("阿岩"), `数据恢复后应渲染正常画面：${okText.slice(0, 200)}`);

		// 已有快照后刷新失败：不得永久粘住旧的 dirty 状态，再次修复后仍可自动重试。
		comp.handleInput("r");
		broken = true;
		const staleText = stripTerminalSequences(comp.render(100).join("\n"));
		assert(staleText.includes("读取用量数据失败"), "刷新失败应转成可读错误画面而非保留旧数据");
		broken = false;
		const recovered = stripTerminalSequences(comp.render(100).join("\n"));
		assert(!recovered.includes("读取用量数据失败"), "修复后 dirty 必须保留重试机会，下一帧应自动恢复");
	} finally {
		comp.dispose();
	}
});

await check("成本视图：错误画面按 500/1000/2000ms 限频重试、无输入自动恢复、关闭即撤定时器", () => {
	const clock = useMockTimers();
	let broken = true;
	let failedReads = 0;
	let frames = 0;
	let lastText = "";
	let comp;
	comp = new CostOverlayComponent(
		{
			terminal: { rows: 24 },
			requestRender() {
				frames += 1;
				lastText = stripTerminalSequences(comp.render(100).join("\n"));
			},
		},
		fakeTheme("dark"),
		{
			getCtx: () => undefined,
			getSnapshotInput: () => {
				if (broken) {
					failedReads += 1;
					throw new Error("loadCostReport failed: cost.json 读取失败");
				}
				return makeRichSnapshotInput();
			},
			getViewConfig: () => ({ ascii: true }),
		},
		() => {},
	);
	try {
		// 1. 冷启动失败：可读错误行 + 只挂一个 500ms 重试（不是同步递归渲染）。
		const errText = stripTerminalSequences(comp.render(100).join("\n"));
		assert(errText.includes("读取用量数据失败"), `初始失败应出错误画面：${errText.slice(0, 120)}`);
		assert(frames === 0 && failedReads === 1, `首次失败只应读盘一次、不递归渲染：frames=${frames} reads=${failedReads}`);
		assert(clock.scheduled.length === 1 && clock.scheduled[0].ms === 500, `首次重试应在 500ms：${JSON.stringify(clock.scheduled)}`);

		// 2. 持续故障：间隔精确按 500 → 1000 → 2000 → 2000 翻倍限频，500ms 前不得重试。
		clock.tick(499);
		assert(frames === 0, `500ms 前不得重试，实际已渲染 ${frames} 次`);
		clock.tick(1);
		assert(frames === 1 && failedReads === 2 && lastText.includes("读取用量数据失败"), "500ms 应重试一次并保持错误画面");
		assert(clock.scheduled[1]?.ms === 1000, `第二次重试应拉长到 1000ms：${JSON.stringify(clock.scheduled)}`);
		clock.tick(1000);
		assert(frames === 2 && failedReads === 3, `1000ms 后应再次重试：frames=${frames}`);
		assert(clock.scheduled[2]?.ms === 2000, `第三次重试应拉长到 2000ms：${JSON.stringify(clock.scheduled)}`);
		clock.tick(2000);
		assert(frames === 3 && failedReads === 4, `2000ms 后应再次重试：frames=${frames}`);
		clock.tick(2000);
		assert(frames === 4 && failedReads === 5, `持续故障恒定 2000ms 上限：frames=${frames}`);
		assert(clock.scheduled[3]?.ms === 2000 && clock.scheduled[4]?.ms === 2000, `上限后间隔应恒为 2000ms：${JSON.stringify(clock.scheduled)}`);

		// 3. 数据恢复：不按任何键、不发任何事件，下一次重试把画面自动带回正常视图。
		broken = false;
		clock.tick(2000);
		assert(frames === 5, `恢复后应再重试一帧：frames=${frames}`);
		assert(!lastText.includes("读取用量数据失败") && lastText.includes("阿岩"), `自动恢复后应渲染正常画面：${lastText.slice(0, 200)}`);

		// 4. 恢复后再次失败：间隔从 500ms 重新起算，而不是沿用 2000ms。
		broken = true;
		comp.handleInput("r");
		const refailText = stripTerminalSequences(comp.render(100).join("\n"));
		assert(refailText.includes("读取用量数据失败"), "恢复后再次失败应重新出错误画面");
		const framesAfterRefail = frames;
		assert(clock.scheduled.at(-1).ms === 500, `再次失败应从 500ms 起算：${JSON.stringify(clock.scheduled)}`);
		clock.tick(499);
		assert(frames === framesAfterRefail, `再次失败后 500ms 前不得重试：frames=${frames}`);
		clock.tick(1);
		assert(frames === framesAfterRefail + 1 && clock.scheduled.at(-1).ms === 1000, `500ms 重试后下一间应为 1000ms：frames=${frames}`);

		// 5. 错误态定时器仍挂着就 dispose：应清掉该句柄，推进时钟不再新帧。
		const pending = clock.scheduled.at(-1).handle;
		const framesBeforeDispose = frames;
		comp.dispose();
		assert(clock.cleared.includes(pending), "dispose 应清掉挂着的错误重试定时器");
		clock.tick(5000);
		assert(frames === framesBeforeDispose, `dispose 后推进时钟不应再渲染：${frames - framesBeforeDispose} 次`);
	} finally {
		comp.dispose();
		clock.restore();
	}
});

await check("成本视图：runStewardCommand 默认调用 openCost，--plain 回退纯文本报表", async () => {
	const { dir, paths } = freshProject("cost-cmd-window");
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "docs" }]);
	team.members.w1.usage = { input: 200, output: 100, cacheRead: 800, cacheWrite: 0, total: 1100 };
	team.members.w1.cost = 0.015;
	saveTeam(paths, team);

	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const openedTabs = [];
	const notices = [];
	const deps = {
		runtime,
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		ctx: {
			cwd: dir,
			ui: { notify: (text) => notices.push(text), confirm: async () => true },
			sessionManager: { getEntries: () => [] },
		},
		resetAll() {},
		reviewPendingHire: async () => {},
		openCost: (tab) => {
			openedTabs.push(tab ?? "default");
			return true;
		},
	};

	await runStewardCommand("cost", deps);
	await runStewardCommand("cost detail", deps);
	await runStewardCommand("cost cache", deps);
	assert(
		openedTabs.length === 3 && openedTabs[0] === "default" && openedTabs[1] === "agents" && openedTabs[2] === "cache",
		`openCost 接收页签异常：${JSON.stringify(openedTabs)}`,
	);
	assert(notices.length === 0, "窗口打开成功时不应额外刷 notify 文本");

	await runStewardCommand("cost --plain", deps);
	assert(notices.length === 1 && /阿岩\(w1\)\s+1100 tok/.test(notices[0]), `--plain 应回退文本报表：${notices[0]}`);
	runtime.stop();
});

await check("成本视图：超长成员名保持列对齐、右侧进度条完整与中文名展示", async () => {
	const palette = createPalette(fakeTheme("dark"), false);
	const fittedWho = fitAgentWho({ codename: "{{PERSON_tqxij82t}}", name: "pei", isBoss: false }, 16, false);
	assert(visibleWidth(fittedWho) <= 16 && fittedWho.endsWith("(pei)"), `详情超长代号截断应保留 (pei)：${fittedWho}`);
	const fittedLabel = fitAgentLabel({ codename: "{{PERSON_tqxij82t}}", name: "pei", isBoss: false }, 16, false);
	assert(visibleWidth(fittedLabel) <= 16 && !fittedLabel.includes("(pei)"), `列表名应隐藏英文 ID：${fittedLabel}`);

	const baseTs = 1_760_000_000_000;
	const longSnap = buildCostSnapshot({
		boss: { usage: { input: 500_000, output: 120_000, cacheRead: 31_735_346, cacheWrite: 0, total: 32_355_346 }, cost: 7.677 },
		members: [
			{
				who: "顾远(gu)",
				name: "gu",
				role: "worker",
				tokens: 128_105_089,
				cost: 1.899,
				usage: { input: 1_000_000, output: 800_000, cacheRead: 126_305_089, cacheWrite: 0, total: 128_105_089 },
				model: "magpie/grok-code-fast-1",
			},
			{
				who: "{{PERSON_tqxij82t}}(pei)",
				name: "pei",
				role: "worker",
				tokens: 11_117_580,
				cost: 0.1598,
				usage: { input: 200_000, output: 100_000, cacheRead: 10_817_580, cacheWrite: 0, total: 11_117_580 },
				model: "magpie/grok-code-fast-1",
			},
			{
				who: "韩沐(hanmu)",
				name: "hanmu",
				role: "reviewer",
				tokens: 2_505_354,
				cost: 0.0591,
				usage: { input: 100_000, output: 40_000, cacheRead: 2_365_354, cacheWrite: 0, total: 2_505_354 },
				model: "magpie/grok-code-fast-1",
			},
		],
		metrics: [],
		traces: [
			{
				version: 1,
				kind: "turn",
				ts: baseTs + 1000,
				agent: { name: "pei", codename: "{{PERSON_tqxij82t}}", role: "worker", department: "核心" },
				model: { provider: "magpie", id: "grok-code-fast-1" },
				trigger: { kind: "talk", from: "顾远" },
				action: { stopReason: "toolUse", textChars: 80, thinkingChars: 0, toolCalls: [{ name: "talk", argsChars: 120, target: "韩沐" }] },
				usage: { input: 200_000, cacheRead: 10_817_580, cacheWrite: 0, output: 100_000, total: 11_117_580, cost: 0.1598 },
				cache: { prevPromptTokens: 11_200_000, promptDelta: 0 },
				compression: { kind: "none" },
				durationMs: 2500,
			},
		],
	});

	for (const [w, h] of [[80, 24], [100, 26], [120, 35], [140, 35]]) {
		for (const tabObj of COST_TABS) {
			const lines = renderCostView(longSnap, { tab: tabObj.key, sortKey: "cost", cursor: 0, scroll: 0, detailScroll: 0, showHelp: false }, w, h, palette);
			assert(lines.length === h, `超长名 ${tabObj.key}@${w}x${h} 行数应为 ${h}`);
			for (let r = 0; r < lines.length; r++) {
				assert(visibleWidth(lines[r]) === w, `超长名 ${tabObj.key}@${w}x${h} 第 ${r} 行宽应为 ${w}`);
			}
		}
	}

	for (const width of [120, 140]) {
		const plainLines = renderCostView(longSnap, { tab: "overview", sortKey: "cost", cursor: 0, scroll: 0, detailScroll: 0, showHelp: false }, width, 35, palette)
			.map((l) => stripTerminalSequences(l));
		const joined = plainLines.join("\n");
		assert(/\{\{PERSON_tqx[^\s]*\s+11117580 tok/.test(joined) && !joined.includes("(pei)"), `@${width} 超长中文名应截断且不显示 (pei)：${joined}`);
		assert(/顾远\s+128105089 tok/.test(joined) && !joined.includes("顾远(gu)"), `@${width} 必须仅展示顾远中文名：${joined}`);

		const memberLines = plainLines.filter((l) => /\d+ tok/.test(l) && (l.includes("█") || l.includes("░")));
		assert(memberLines.length === 4, `@${width} 应渲染全部 4 个成员行，实际 ${memberLines.length}`);

		// 检查每个成员行的右端进度条起点列、tok 列末尾、以及闭合方括号完全对齐且不漏条。
		const barStarts = new Set();
		const tokEnds = new Set();
		for (const ml of memberLines) {
			const barMatch = /[█░]{6,8}\s*│$/.exec(ml);
			assert(barMatch, `@${width} 成员行右侧进度条缺失：${ml}`);
			const barStartCol = visibleWidth(ml.slice(0, barMatch.index));
			barStarts.add(barStartCol);
			const tokIdx = ml.indexOf(" tok");
			assert(tokIdx !== -1, `成员行缺少 tok：${ml}`);
			tokEnds.add(visibleWidth(ml.slice(0, tokIdx)));
			const openBracket = ml.indexOf("[");
			if (openBracket !== -1) {
				assert(ml.indexOf("]", openBracket) > openBracket, `模型标签方括号未闭合：${ml}`);
			}
		}
		assert(barStarts.size === 1, `@${width} 所有成员行的进度条必须左端对齐，实际列：${JSON.stringify([...barStarts])}`);
		assert(tokEnds.size === 1, `@${width} 所有成员行的 tok 单位列必须对齐，实际列：${JSON.stringify([...tokEnds])}`);
	}
});

await check("成本视图：6 目标树页签按大目标汇总子树耗时/Token/费用、渲染弹窗并支持 --plain 输出", async () => {
	const { renderGoalTreePlain } = await load("tui/cost/index.js");
	assert(parseCostArgs("goals").tab === "goals", "goals 参数应定位到目标树页签");
	assert(parseCostArgs("6").tab === "goals", "数字 6 应定位到目标树页签");

	const snap = buildCostSnapshot({
		members: [],
		traces: [],
		metrics: [
			{
				version: 1,
				taskId: "t-l2a",
				member: "w1",
				codename: "阿岩",
				role: "worker",
				department: "eng",
				status: "done",
				startedAt: 2_000,
				finishedAt: 12_000,
				durationMs: 10_000,
				usage: { input: 2000, output: 500, cacheRead: 1000, cacheWrite: 0, total: 3500 },
				cost: 0.042,
				worktree: true,
				retries: 0,
				title: "实现分段锁LRU",
				parentTaskId: "t-l1",
				rootTaskId: "t-root",
			},
			{
				version: 1,
				taskId: "t-l1",
				member: "m1",
				codename: "林舟",
				role: "manager",
				department: "eng",
				status: "done",
				startedAt: 1_500,
				finishedAt: 15_000,
				durationMs: 13_500,
				usage: { input: 1000, output: 300, cacheRead: 200, cacheWrite: 0, total: 1500 },
				cost: 0.018,
				worktree: false,
				retries: 0,
				title: "缓存层拆分统筹",
				parentTaskId: "t-root",
				rootTaskId: "t-root",
			},
		],
		tasks: [
			{
				taskId: "t-root",
				assigner: "user",
				assignerLabel: "用户",
				target: "boss",
				targetLabel: "boss",
				department: "",
				state: "active",
				title: "重构缓存引擎",
				rootTaskId: "t-root",
				text: "完成全仓缓存重构",
				createdAt: 1_000,
			},
			{
				taskId: "t-l2b",
				assigner: "m1",
				assignerLabel: "林舟",
				target: "w2",
				targetLabel: "何明",
				department: "eng",
				state: "active",
				title: "补齐监控指标",
				parentTaskId: "t-l1",
				rootTaskId: "t-root",
				text: "编写监控指标",
				createdAt: 3_000,
			},
		],
		taskHistory: [
			{
				version: 1,
				taskId: "t-l2a",
				assigner: "m1",
				assignerLabel: "林舟",
				target: "w1",
				targetLabel: "阿岩",
				department: "eng",
				title: "实现分段锁LRU",
				parentTaskId: "t-l1",
				rootTaskId: "t-root",
				text: "实现分段锁 LRU 淘汰策略",
				outcome: "done",
				createdAt: 2_000,
				finishedAt: 12_000,
				durationMs: 10_000,
				closedBy: "m1",
				closedByLabel: "林舟",
				summary: "单测全绿",
			},
		],
	});

	assert(snap.goalRootCount === 1 && snap.goalRows.length === 4, `应汇总为 1 个根目标共 4 个节点，实际 root=${snap.goalRootCount} rows=${snap.goalRows.length}`);
	const rootRow = snap.goalRows[0];
	assert(
		rootRow.taskId === "t-root" &&
		rootRow.isLive === true &&
		rootRow.treeTasks === 4 &&
		rootRow.treeDone === 2 &&
		rootRow.treeLive === 2 &&
		rootRow.treeTokens === 5000 &&
		Math.abs(rootRow.treeCost - 0.06) < 1e-6,
		`根目标子树汇总错误：${JSON.stringify(rootRow)}`,
	);

	const palette = createPalette(undefined, false);
	for (const [w, h] of [[80, 24], [120, 30]]) {
		const lines = renderCostView(snap, { tab: "goals", sortKey: "cost", cursor: 0, scroll: 0, detailScroll: 0, showHelp: false }, w, h, palette);
		assert(lines.length === h && lines.every((l) => visibleWidth(l) === w), `goals@${w}x${h} 尺寸应严格对齐`);
		const plain = lines.map((l) => stripTerminalSequences(l)).join("\n");
		assert(plain.includes("重构缓存引擎") && plain.includes("实现分段锁LRU") && plain.includes("[在途]"), `目标树页签应展示根目标、子任务与在途标记：\n${plain}`);

		const modalLines = renderCostView(
			snap,
			{ tab: "goals", sortKey: "cost", cursor: 0, scroll: 0, detailKind: "goal", detailId: "t-root", detailScroll: 0, showHelp: false },
			w,
			h,
			palette,
		);
		const modalPlain = modalLines.map((l) => stripTerminalSequences(l)).join("\n");
		assert(modalPlain.includes("目标任务详情") && modalPlain.includes("总Token=5000"), `目标树 Enter 详情应显示整棵子树统计：\n${modalPlain}`);
	}

	const plainReport = renderGoalTreePlain(snap.goalRows).join("\n");
	assert(
		plainReport.includes("按大目标汇总（任务树）") && plainReport.includes("重构缓存引擎") && plainReport.includes("共 4 项（完工 2/在途 2）"),
		`--plain 目标树文本输出不完整：\n${plainReport}`,
	);
});

await check("成本视图：宽屏下目标树长标题、成员表长模型名与总览模型标签不再硬截断", () => {
	const palette = createPalette(fakeTheme("dark"), false);
	const longGoal = "对 HEAD dc3a500 的「rack-route 边界与重试策略」做独立复核";
	const longModel = "anthropic/claude-sonnet-4-5-20250929";
	const snap = buildCostSnapshot({
		members: [
			{
				who: "阿岩(w1)",
				name: "w1",
				role: "worker",
				tokens: 50_000,
				cost: 0.42,
				usage: { input: 10_000, output: 5_000, cacheRead: 35_000, cacheWrite: 0, total: 50_000 },
				model: longModel,
			},
		],
		metrics: [],
		traces: [],
		taskHistory: [
			{
				version: 1,
				taskId: "t-long",
				assigner: "boss",
				assignerLabel: "boss",
				target: "w1",
				targetLabel: "阿岩",
				department: "修复部",
				text: longGoal,
				outcome: "done",
				createdAt: 1_000,
				finishedAt: 10_000,
				durationMs: 9_000,
				closedBy: "boss",
				closedByLabel: "boss",
				summary: "复核完成",
			},
		],
	});

	const goalsPlain = renderCostView(snap, { tab: "goals", sortKey: "cost", cursor: 0, scroll: 0, detailScroll: 0, showHelp: false }, 140, 26, palette)
		.map((l) => stripTerminalSequences(l))
		.join("\n");
	assert(goalsPlain.includes(`${longGoal} (阿岩)`), `goals@140 宽屏应完整展示无 title 的长目标：\n${goalsPlain}`);

	const agentsPlain = renderCostView(snap, { tab: "agents", sortKey: "cost", cursor: 0, scroll: 0, detailScroll: 0, showHelp: false }, 140, 26, palette)
		.map((l) => stripTerminalSequences(l))
		.join("\n");
	assert(agentsPlain.includes(longModel), `agents@140 宽屏应完整展示长模型名而非硬截 18 列：\n${agentsPlain}`);

	const overviewPlain = renderCostView(snap, { tab: "overview", sortKey: "cost", cursor: 0, scroll: 0, detailScroll: 0, showHelp: false }, 150, 26, palette)
		.map((l) => stripTerminalSequences(l))
		.join("\n");
	assert(overviewPlain.includes(`[${longModel}]`) || overviewPlain.includes("claude-sonnet-4-5-20250929]"), `overview@150 宽屏模型标签不应被硬截在 20 列：\n${overviewPlain}`);
});

await check("成本视图：列表与详情滚到底后继续下滚，反向一次 pageUp 立刻生效", () => {
	const baseTs = 1_760_000_000_000;
	const turnRecord = (ts, toolNames, cost) => ({
		version: 1,
		kind: "turn",
		turnIndex: 1,
		ts,
		agent: { name: "w1", codename: "阿岩", role: "worker", department: "修复部" },
		model: { provider: "magpie", id: "grok-code-fast-1" },
		trigger: { kind: "talk", from: "boss" },
		action: {
			stopReason: "toolUse",
			textChars: 80,
			thinkingChars: 0,
			toolCalls: toolNames.map((name) => ({ name, argsChars: 120 })),
		},
		usage: { input: 1000, cacheRead: 2000, cacheWrite: 0, output: 500, total: 3500, cost },
		cache: { prevPromptTokens: 3000, promptDelta: 0 },
		compression: { kind: "none" },
		durationMs: 2000,
	});
	// 20 个不同工具（费用递减）撑出超出一屏的工具列表；最新回合带 24 次工具调用撑出可滚动详情。
	const traces = Array.from({ length: 20 }, (_, i) => turnRecord(baseTs + i, [`tool_${String(i).padStart(2, "0")}`], 0.2 - i * 0.01));
	traces.push(
		turnRecord(baseTs + 1000, Array.from({ length: 24 }, (_, i) => `bulk_${String(i).padStart(2, "0")}`), 0.001),
	);
	const input = {
		now: baseTs + 2000,
		boss: { usage: { input: 10, output: 10, cacheRead: 10, cacheWrite: 0, total: 30 }, cost: 0.001 },
		members: [],
		metrics: [],
		traces,
	};
	const comp = new CostOverlayComponent(
		{ terminal: { rows: 24 }, requestRender() {} },
		fakeTheme("dark"),
		{
			getCtx: () => undefined,
			getSnapshotInput: () => input,
			getViewConfig: () => ({ ascii: false }),
		},
		() => {},
	);
	const plainText = () => stripTerminalSequences(comp.render(100).join("\n"));
	const firstTool = (text) => {
		const match = /(?:tool|bulk)_\d\d/.exec(text);
		assert(match, `工具页应出现工具名：\n${text.slice(0, 200)}`);
		return match[0];
	};
	try {
		comp.handleInput("3");
		const topAtStart = firstTool(plainText());
		assert(topAtStart === "tool_00", `工具列表顶部应为费用最高的 tool_00：${topAtStart}`);
		// 先滚到渲染确认的底部（这一帧把上限交给输入侧）。
		for (let i = 0; i < 10; i++) comp.handleInput("\x1b[6~");
		const topAtBottom = firstTool(plainText());
		// 关键路径：从已渲染底部起，连续 PageDown 再 PageUp，中间不 render。
		for (let i = 0; i < 3; i++) comp.handleInput("\x1b[6~");
		comp.handleInput("\x1b[5~");
		const topAfterUp = firstTool(plainText());
		assert(
			topAfterUp !== topAtBottom,
			`合并重绘前连按 PgDn 再 PgUp，最后一帧应已上移：仍停在 ${topAfterUp}（底部 ${topAtBottom}）`,
		);

		// 鼠标滚轮与按键共用同一条钳制路径。
		for (let i = 0; i < 20; i++) comp.handleMouse({ type: "wheel", wheelDelta: 1 });
		const wheelBottom = firstTool(plainText());
		comp.handleMouse({ type: "wheel", wheelDelta: 1 });
		comp.handleMouse({ type: "wheel", wheelDelta: -1 });
		const wheelAfterUp = firstTool(plainText());
		assert(
			wheelAfterUp !== wheelBottom,
			`滚轮到底后继续下滚再上滚一格，最后一帧应已上移：仍停在 ${wheelAfterUp}（底部 ${wheelBottom}）`,
		);

		// 回合详情弹窗同样验证「中间不 render」的反向一步。
		comp.handleInput("5");
		plainText();
		comp.handleInput("\r");
		const opened = plainText();
		assert(opened.includes("回合详情"), `turns 按 Enter 应打开回合详情：${opened.slice(0, 200)}`);
		for (let i = 0; i < 10; i++) comp.handleInput("\x1b[6~");
		const detailAtBottom = plainText();
		for (let i = 0; i < 3; i++) comp.handleInput("\x1b[6~");
		comp.handleInput("\x1b[5~");
		const detailAfterUp = plainText();
		assert(detailAfterUp !== detailAtBottom, "详情滚到底后连按 PgDn 再 PgUp，最后一帧应已上移");

		// 空态帧必须把工具/缓存页的输入上限归零，不能沿用上一页残留上限。
		const palette = createPalette(fakeTheme("dark"), false);
		const emptySnap = buildCostSnapshot({ members: [], metrics: [], traces: [] });
		const emptyToolsState = { tab: "tools", sortKey: "cost", cursor: 0, scroll: 9, detailScroll: 0, scrollLimit: 999, showHelp: false };
		renderCostView(emptySnap, emptyToolsState, 100, 24, palette);
		assert(emptyToolsState.scrollLimit === 0, `无 trace 的工具页上限应归零：${emptyToolsState.scrollLimit}`);
		const emptyCacheState = { tab: "cache", sortKey: "cost", cursor: 0, scroll: 9, detailScroll: 0, scrollLimit: 999, showHelp: false };
		renderCostView(emptySnap, emptyCacheState, 100, 24, palette);
		assert(emptyCacheState.scrollLimit === 0, `无 miss 的缓存页上限应归零：${emptyCacheState.scrollLimit}`);
	} finally {
		comp.dispose();
	}
});

await check("成本视图：实时缩短列表后 Enter 按当前高亮合法行打开详情", () => {
	const baseTs = 1_760_000_000_000;
	const turn = (ts) => ({
		version: 1,
		kind: "turn",
		ts,
		agent: { name: "boss", codename: "前台", role: "boss", department: "" },
		model: { provider: "magpie", id: "grok-code-fast-1" },
		trigger: { kind: "talk", from: "boss" },
		action: { stopReason: "toolUse", textChars: 10, thinkingChars: 0, toolCalls: [{ name: "read", argsChars: 10 }] },
		usage: { input: 10, cacheRead: 10, cacheWrite: 0, output: 10, total: 30, cost: 0.001 },
		cache: { prevPromptTokens: 20, promptDelta: 0 },
		compression: { kind: "none" },
		durationMs: 1000,
	});
	const metric = (taskId, title, cost) => ({
		version: 1,
		taskId,
		member: "w1",
		codename: "阿岩",
		role: "worker",
		department: "修复部",
		status: "done",
		startedAt: baseTs,
		finishedAt: baseTs + 1000,
		durationMs: 1000,
		usage: { input: 100, output: 100, cacheRead: 0, cacheWrite: 0, total: 200 },
		cost,
		worktree: false,
		retries: 0,
		title,
		rootTaskId: "t-root",
	});
	const input = {
		now: baseTs + 2000,
		boss: { usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, total: 20 }, cost: 0.05 },
		members: [
			{ who: "甲(a1)", name: "a1", role: "worker", tokens: 100, cost: 0.3 },
			{ who: "乙(a2)", name: "a2", role: "worker", tokens: 100, cost: 0.2 },
			{ who: "丙(a3)", name: "a3", role: "worker", tokens: 100, cost: 0.1 },
		],
		metrics: [metric("t-root", "根目标", 0.03), metric("t-c1", "子任务一", 0.02), metric("t-c2", "子任务二", 0.01)],
		tasks: [
			{
				taskId: "t-root",
				assigner: "user",
				assignerLabel: "用户",
				target: "boss",
				targetLabel: "boss",
				department: "",
				state: "active",
				title: "根目标",
				rootTaskId: "t-root",
				text: "",
				createdAt: baseTs,
			},
		],
		traces: [turn(baseTs + 1), turn(baseTs + 2), turn(baseTs + 3)],
	};
	let notifyChange = () => {};
	const comp = new CostOverlayComponent(
		{ terminal: { rows: 24 }, requestRender() {} },
		fakeTheme("dark"),
		{
			getCtx: () => undefined,
			getSnapshotInput: () => input,
			getViewConfig: () => ({ ascii: false }),
			subscribe: (onChange) => {
				notifyChange = onChange;
				return () => {};
			},
		},
		() => {},
	);
	const plainText = () => stripTerminalSequences(comp.render(100).join("\n"));
	try {
		// 成员列表：光标停在旧末行后缩短到仍有 2 行，第一次按上必须选到前一行，再 Enter 打开它。
		comp.handleInput("2");
		plainText();
		comp.handleInput("\x1b[6~");
		plainText();
		input.members = [input.members[0]];
		notifyChange();
		plainText();
		comp.handleInput("\x1b[A");
		comp.handleInput("\r");
		const twoRowDetail = plainText();
		assert(twoRowDetail.includes("成员详情 · 甲(a1)"), `缩为两行后第一次上键应选中前一行并 Enter 打开：${twoRowDetail.slice(0, 200)}`);
		comp.handleInput("\x1b");

		// 再缩到 1 行：末尾旧光标也要被钳到唯一合法行，Enter 打开 boss。
		comp.handleInput("\x1b[6~");
		plainText();
		input.members = [];
		notifyChange();
		assert(plainText().includes("成员明细与模型分布"), "成员页应已按缩短后的列表重绘");
		comp.handleInput("\r");
		const agentDetail = plainText();
		assert(agentDetail.includes("成员详情 · boss(前台)"), `Enter 应按当前高亮行打开 boss 详情：${agentDetail.slice(0, 200)}`);
		comp.handleInput("\x1b");

		// 回合列表：光标停在第 3 条后缩短到只剩最新 1 条。
		comp.handleInput("5");
		plainText();
		comp.handleInput("\x1b[6~");
		plainText();
		input.traces = [turn(baseTs + 3)];
		notifyChange();
		plainText();
		comp.handleInput("\r");
		assert(plainText().includes("回合详情"), "回合页缩短列表后 Enter 应打开当前高亮回合");
		comp.handleInput("\x1b");

		// 目标树：光标停在第 3 行后缩短到只剩根目标。
		comp.handleInput("6");
		plainText();
		comp.handleInput("\x1b[6~");
		plainText();
		input.metrics = [metric("t-root", "根目标", 0.03)];
		notifyChange();
		plainText();
		comp.handleInput("\r");
		const goalDetail = plainText();
		assert(goalDetail.includes("目标任务详情 · 根目标"), `目标树缩短后 Enter 应打开当前高亮根目标：${goalDetail.slice(0, 200)}`);
	} finally {
		comp.dispose();
	}
});

await check("成本视图：实时刷新移除详情目标后弹窗消失且键盘恢复，目标仍在时详情保留", () => {
	const input = makeRichSnapshotInput();
	input.traces = [];
	let onChange = () => {};
	let closed = 0;
	const tui = { terminal: { rows: 26 }, requestRender: () => {} };
	const comp = new CostOverlayComponent(
		tui,
		fakeTheme("dark"),
		{
			getSnapshotInput: () => input,
			getViewConfig: () => ({ ascii: false }),
			getCtx: () => undefined,
			subscribe: (cb) => {
				onChange = cb;
				return () => {};
			},
		},
		() => {
			closed += 1;
		},
		"agents",
	);
	const plainText = () => comp.render(140).map((l) => stripTerminalSequences(l)).join("\n");

	plainText();
	comp.handleInput("\x1b[B");
	comp.handleInput("\x1b[B");
	plainText();
	comp.handleInput("\r");
	const opened = plainText();
	assert(opened.includes("成员详情 · 阿岩(w1)"), `Enter 应打开阿岩详情：${opened.slice(0, 200)}`);

	// 实时刷新把详情目标移除：不重绘就直接按键，键盘必须已恢复。
	input.members = input.members.filter((m) => m.name !== "w1");
	onChange();
	comp.handleInput("5");
	assert(comp.currentTab === "turns", `详情目标消失后按 5 应切换回合流水，实际 ${comp.currentTab}`);
	const turnsPlain = plainText();
	assert(!turnsPlain.includes("成员详情 · ") && turnsPlain.includes("回合流水"), `目标消失后不应再画详情弹窗，且应处于回合流水页：\n${turnsPlain}`);
	assert(closed === 0, "切页不应关闭窗口");

	// 目标仍在时刷新：详情保留，滚动与 Esc 照常。
	comp.handleInput("2");
	plainText();
	comp.handleInput("\r");
	const keeper = plainText();
	assert(keeper.includes("成员详情 · 周审(r1)"), `Enter 应打开周审详情：${keeper.slice(0, 200)}`);
	input.now += 1;
	onChange();
	const afterRefresh = plainText();
	assert(afterRefresh.includes("成员详情 · 周审(r1)"), `目标仍在时刷新应保留详情：${afterRefresh.slice(0, 200)}`);
	comp.handleInput("\x1b[A");
	const afterScroll = plainText();
	assert(afterScroll.includes("成员详情 · 周审(r1)"), "目标仍在时详情滚动应正常");
	comp.handleInput("\x1b");
	const closedDetail = plainText();
	assert(!closedDetail.includes("成员详情 · "), `Esc 应关闭详情：${closedDetail.slice(0, 200)}`);
	assert(closed === 0, "详情交互不应关闭窗口");

	// 回合详情用 turnRecordKey 匹配，移除目标后数字键同样立即恢复。
	comp.handleInput("5");
	input.traces = [
		{
			version: 1,
			kind: "turn",
			ts: 5_000,
			agent: { name: "w1", codename: "阿岩", role: "worker", department: "核心" },
			model: { provider: "stub", id: "fast-worker" },
			trigger: { kind: "user" },
			action: { stopReason: "toolUse", textChars: 10, thinkingChars: 0, toolCalls: [] },
			usage: { input: 20, cacheRead: 80, cacheWrite: 0, output: 10, total: 110 },
			compression: { kind: "none" },
			durationMs: 900,
		},
	];
	onChange();
	plainText();
	comp.handleInput("\r");
	const turnOpened = plainText();
	assert(turnOpened.includes("回合详情 · 阿岩(w1)"), `Enter 应打开回合详情：${turnOpened.slice(0, 200)}`);
	input.traces = [];
	onChange();
	comp.handleInput("1");
	assert(comp.currentTab === "overview", `回合详情目标消失后按 1 应切总览，实际 ${comp.currentTab}`);
	const overviewPlain = plainText();
	assert(!overviewPlain.includes("回合详情 · "), `回合目标消失后不应再画详情弹窗：\n${overviewPlain}`);
});
