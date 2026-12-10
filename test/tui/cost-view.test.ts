import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { expect, it, vi } from "vitest";
import { runStewardCommand } from "../../src/index.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import type {
	CostSnapshotInput,
	CostViewState,
} from "../../src/tui/cost/index.ts";
import * as costMod from "../../src/tui/cost/index.ts";
import * as costRenderMod from "../../src/tui/cost/render.ts";
import * as viewMod from "../../src/tui/view/index.ts";
import type { ViewThemeLike } from "../../src/tui/view/palette.ts";
import type { TaskMetricRecord } from "../../src/workflow/metrics.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { TokenTraceRecord } from "../../src/workflow/token-trace.ts";
import { freshProject } from "../helpers/fixture.ts";

/** Minimal TUI host: the cost window only needs `terminal.rows` and `requestRender`. */
function tuiHost(rows: number, onRender: () => void = () => {}): TUI {
	return { terminal: { rows }, requestRender: onRender } as unknown as TUI;
}

/** Wheel-only mouse event (the window reads no other field). */
function wheel(wheelDelta: number): TuiMouseEvent {
	return { type: "wheel", wheelDelta } as unknown as TuiMouseEvent;
}

/**
  * Fake clock: takes over setTimeout/clearTimeout/Date and records every schedule and cancellation (the Vitest equivalent of the old runner's `useMockTimers`).
 *
  * `scheduled` asserts the retry cadence while `cleared` asserts dispose clears everything; each case must `restore()` in finally.
 */
function useMockTimers({ now = 1000 }: { now?: number } = {}) {
	vi.useFakeTimers({ now, toFake: ["setTimeout", "clearTimeout", "Date"] });
	const scheduled: { handle: ReturnType<typeof setTimeout>; ms: number }[] = [];
	const cleared: ReturnType<typeof setTimeout>[] = [];
	const rawSetTimeout = globalThis.setTimeout;
	const rawClearTimeout = globalThis.clearTimeout;
	globalThis.setTimeout = ((
		fn: (...args: unknown[]) => void,
		ms?: number,
		...rest: unknown[]
	) => {
		const handle = rawSetTimeout(fn as never, ms, ...(rest as never[]));
		scheduled.push({ handle, ms: ms ?? 0 });
		return handle;
	}) as typeof setTimeout;
	globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
		if (handle !== undefined) cleared.push(handle);
		return rawClearTimeout(handle);
	}) as typeof clearTimeout;
	return {
		scheduled,
		cleared,
		tick: (ms: number) => vi.advanceTimersByTime(ms),
		restore() {
			globalThis.setTimeout = rawSetTimeout;
			globalThis.clearTimeout = rawClearTimeout;
			vi.useRealTimers();
		},
	};
}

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

const fakeTheme = (appearance: "dark" | "light" = "dark"): ViewThemeLike => ({
	appearance,
	getColorMode: () => "truecolor",
	getFgAnsi: (token: string) => {
		const map: Record<string, string> = {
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

function makeRichSnapshotInput(): CostSnapshotInput {
	const baseTs = 1_760_000_000_000;
	return {
		now: baseTs + 120_000,
		boss: {
			usage: {
				input: 500,
				output: 200,
				cacheRead: 1500,
				cacheWrite: 0,
				total: 2200,
			},
			cost: 0.03,
		},
		members: [
			{
				who: "阿岩(w1)",
				name: "w1",
				role: "worker",
				tokens: 1100,
				cost: 0.015,
				usage: {
					input: 200,
					output: 100,
					cacheRead: 800,
					cacheWrite: 0,
					total: 1100,
				},
				model: "stub/fast-worker",
			},
			{
				who: "周审(r1)",
				name: "r1",
				role: "reviewer",
				tokens: 5000,
				cost: 0.12,
				usage: {
					input: 400,
					output: 2600,
					cacheRead: 1500,
					cacheWrite: 500,
					total: 5000,
				},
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
				usage: {
					input: 200,
					output: 100,
					cacheRead: 800,
					cacheWrite: 0,
					total: 1100,
				},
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
					toolCalls: [
						{
							name: "create_task",
							argsChars: 240,
							target: "w1",
							taskId: "t-ui-1",
						},
					],
				},
				usage: {
					input: 500,
					cacheRead: 1500,
					cacheWrite: 0,
					output: 200,
					total: 2200,
					cost: 0.03,
					costBreakdown: {
						input: 0.005,
						output: 0.02,
						cacheRead: 0.005,
						cacheWrite: 0,
					},
				},
				compression: { kind: "none" },
				durationMs: 1400,
			},
			{
				version: 1,
				kind: "turn",
				ts: baseTs + 2000,
				agent: {
					name: "w1",
					codename: "阿岩",
					role: "worker",
					department: "核心",
				},
				taskId: "t-ui-1",
				model: { provider: "stub", id: "fast-worker" },
				trigger: {
					kind: "task_assign",
					from: "boss",
					prevToolResultChars: 180,
				},
				action: {
					stopReason: "toolUse",
					textChars: 40,
					thinkingChars: 0,
					toolCalls: [{ name: "bash", argsChars: 80 }],
				},
				usage: {
					input: 200,
					cacheRead: 800,
					cacheWrite: 0,
					output: 100,
					total: 1100,
					cost: 0.015,
				},
				compression: { kind: "none" },
				durationMs: 900,
			},
			{
				version: 1,
				kind: "turn",
				ts: baseTs + 4000,
				agent: {
					name: "r1",
					codename: "周审",
					role: "reviewer",
					department: "审查",
				},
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
				usage: {
					input: 400,
					cacheRead: 1500,
					cacheWrite: 500,
					output: 2600,
					total: 5000,
					cost: 0.12,
				},
				cache: {
					prevPromptTokens: 4500,
					promptDelta: -2100,
					idleMs: 360_000,
					stewardReanchored: true,
				},
				compression: {
					kind: "bili_tool_mixed",
					tools: ["compress"],
					blocksCreated: 1,
					postFoldTurn: true,
				},
				durationMs: 5200,
			},
			{
				version: 1,
				kind: "turn",
				ts: baseTs + 6000,
				agent: {
					name: "ghost",
					codename: "旧工",
					role: "worker",
					department: "临时",
				},
				model: { provider: "stub", id: "old-model" },
				trigger: {
					kind: "tool_result",
					from: "bash",
					isError: true,
					prevToolResultChars: 3200,
				},
				action: {
					stopReason: "stop",
					textChars: 180,
					thinkingChars: 0,
					toolCalls: [],
				},
				usage: {
					input: 100,
					cacheRead: 100,
					cacheWrite: 50,
					output: 150,
					total: 400,
					cost: 0.004,
				},
				compression: { kind: "bili_auto_fold", postFoldTurn: true },
				durationMs: 800,
				isRetry: true,
			},
		],
	};
}

it("成本视图：parseCostArgs 解析 --plain / detail / 页签快捷词", async () => {
	const dflt = parseCostArgs("");
	expect(
		dflt.mode === "window" && dflt.detail === false && dflt.tab === undefined,
		`默认解析异常：${JSON.stringify(dflt)}`,
	).toBeTruthy();

	const detailArg = parseCostArgs("detail");
	expect(
		detailArg.mode === "window" && detailArg.detail === true,
		`detail 解析异常：${JSON.stringify(detailArg)}`,
	).toBeTruthy();

	const plain = parseCostArgs("--plain -d");
	expect(
		plain.mode === "plain" && plain.detail === true,
		`--plain 解析异常：${JSON.stringify(plain)}`,
	).toBeTruthy();

	expect(parseCostArgs("tools").tab, "tools 页签解析失败").toBe("tools");
	expect(parseCostArgs("bili").tab, "bili/cache 页签解析失败").toBe("cache");
	expect(parseCostArgs("turns").tab, "turns 页签解析失败").toBe("turns");
	expect(parseCostArgs("5").tab, "数字 5 页签解析失败").toBe("turns");
});

it("成本视图：buildCostSnapshot 合并 boss/成员/历史 trace 并按多维排序", async () => {
	const snap = buildCostSnapshot(makeRichSnapshotInput());
	expect(snap.hasData && snap.hasTraces, "应识别有数据且有 trace").toBeTruthy();
	expect(
		snap.agents.length,
		`应合并 boss + w1 + r1 + 历史 ghost 共 4 人：${snap.agents.length}`,
	).toBe(4);
	expect(
		snap.agents[0]?.name,
		`默认按费用降序首行应为 r1：${snap.agents[0]?.name}`,
	).toBe("r1");

	const byOutput = sortCostAgents(snap.agents, "output");
	expect(byOutput[0]?.name, "按 output 排序首行应为 r1").toBe("r1");
	const byCache = sortCostAgents(snap.agents, "cache");
	expect(
		byCache[0]?.name,
		`按 cache 排序首行应为 w1(73%)：${byCache[0]?.name}`,
	).toBe("w1");

	// Keep the larger cumulative value when live usage exceeds the trace
	const liveHigher = buildCostSnapshot({
		boss: {
			usage: {
				input: 5000,
				output: 1000,
				cacheRead: 2000,
				cacheWrite: 0,
				total: 8000,
			},
			cost: 0.25,
		},
		members: [],
		metrics: [],
		traces: makeRichSnapshotInput().traces.filter(
			(r) => r.agent.name === "boss",
		),
	});
	const bossRow = liveHigher.agents.find((a) => a.name === "boss");
	expect(
		bossRow && bossRow.usage.total === 8000 && bossRow.cost === 0.25,
		`live>trace 合并失败：${JSON.stringify(bossRow)}`,
	).toBeTruthy();
});

it("成本视图：renderCostView 五页签/弹窗/空态与多尺寸定宽定高 + E2E 正则兼容", async () => {
	const snap = buildCostSnapshot(makeRichSnapshotInput());
	const palette = createPalette(fakeTheme("dark"), false);
	const asciiPalette = createPalette(fakeTheme("light"), true);

	for (const [w, h] of [
		[60, 18],
		[80, 24],
		[120, 35],
		[160, 45],
	] as const) {
		for (const tabObj of COST_TABS) {
			const state: CostViewState = {
				tab: tabObj.key,
				sortKey: "cost",
				cursor: 0,
				scroll: 0,
				detailScroll: 0,
				showHelp: false,
			};
			const lines = renderCostView(snap, state, w, h, palette, undefined, "zh");
			expect(
				lines.length,
				`${tabObj.key}@${w}x${h} 行数应为 ${h}，实际 ${lines.length}`,
			).toBe(h);
			for (let row = 0; row < lines.length; row++) {
				const vw = visibleWidth(lines[row]!);
				expect(
					vw,
					`${tabObj.key}@${w}x${h} 第 ${row} 行宽应为 ${w}，实际 ${vw}`,
				).toBe(w);
			}
		}
	}

	const overviewPlain = stripTerminalSequences(
		renderCostView(
			snap,
			{
				tab: "overview",
				sortKey: "cost",
				cursor: 0,
				scroll: 0,
				detailScroll: 0,
				showHelp: false,
			},
			100,
			26,
			palette, undefined,
		"zh").join("\n"),
	);
	expect(
		/阿岩\s+1100 tok/.test(overviewPlain) &&
			!overviewPlain.includes("阿岩(w1)"),
		`Overview 成员行应仅显示中文名字：${overviewPlain}`,
	).toBeTruthy();
	expect(
		/boss\(前台\)\s+2200 tok/.test(overviewPlain),
		`Overview 应展示 boss(前台) tok：${overviewPlain}`,
	).toBeTruthy();

	// Member detail popup, turn detail popup, help popup, ASCII mode and empty state
	const agentDetail = stripTerminalSequences(
		renderCostView(
			snap,
			{
				tab: "agents",
				sortKey: "cost",
				cursor: 0,
				scroll: 0,
				detailKind: "agent",
				detailId: "r1",
				detailScroll: 0,
				showHelp: false,
			},
			100,
			26,
			palette, undefined,
		"zh").join("\n"),
	);
	expect(
		agentDetail.includes("成员详情 · 周审(r1)") &&
			agentDetail.includes("Token 明细"),
		"成员详情弹窗应保留英文 ID",
	).toBeTruthy();

	const turnDetail = stripTerminalSequences(
		renderCostView(
			snap,
			{
				tab: "turns",
				sortKey: "cost",
				cursor: 0,
				scroll: 0,
				detailKind: "turn",
				detailId: turnRecordKey(
					snap.recentTurns[2] as (typeof snap.recentTurns)[number],
				),
				detailScroll: 0,
				showHelp: false,
			},
			100,
			26,
			asciiPalette, undefined,
		"zh").join("\n"),
	);
	expect(
		turnDetail.includes("回合详情") &&
			turnDetail.includes("任务ID: t-ui-1") &&
			turnDetail.includes("阿岩(w1)") &&
			turnDetail.includes("M13 脱敏摘要"),
		"回合详情弹窗应保留任务ID与英文 ID",
	).toBeTruthy();

	const helpLines = renderCostView(
		snap,
		{
			tab: "overview",
			sortKey: "cost",
			cursor: 0,
			scroll: 0,
			detailScroll: 0,
			showHelp: true,
		},
		90,
		24,
		asciiPalette, undefined,
	"zh");
	expect(
		helpLines.length === 24 &&
			stripTerminalSequences(helpLines.join("\n")).includes(
				"Cost 分析窗口快捷键",
			),
		"应渲染帮助弹窗",
	).toBeTruthy();

	// Costly cache rows must show the actual miss count (prevPrompt - cacheRead), not this turn's input
	const missEvent = snap.traceSummary.cacheHealth.topMisses.find(
		(m) => m.agentName === "r1",
	);
	expect(
		missEvent && missEvent.missedTokens === 3000 && missEvent.input === 400,
		`r1 缓存事件应漏命中 3000、input 400：${JSON.stringify(missEvent)}`,
	).toBeTruthy();
	const cachePlain = stripTerminalSequences(
		renderCostView(
			snap,
			{
				tab: "cache",
				sortKey: "cost",
				cursor: 0,
				scroll: 0,
				detailScroll: 0,
				showHelp: false,
			},
			140,
			40,
			palette, undefined,
		"zh").join("\n"),
	);
	expect(
		/miss 3000\s+cw 500/.test(cachePlain),
		`Cache 页应展示实际漏命中 3000：${cachePlain}`,
	).toBeTruthy();
	expect(
		!/miss 400\s+cw 500/.test(cachePlain),
		"Cache 页不应把本轮 input 400 当作漏命中展示",
	).toBeTruthy();

	const emptySnap = buildCostSnapshot({ members: [], metrics: [], traces: [] });
	const emptyText = stripTerminalSequences(
		renderCostView(
			emptySnap,
			{
				tab: "overview",
				sortKey: "cost",
				cursor: 0,
				scroll: 0,
				detailScroll: 0,
				showHelp: false,
			},
			80,
			20,
			palette, undefined,
		"zh").join("\n"),
	);
	expect(
		emptyText.includes("暂无成员消耗数据"),
		"空态应给出清晰提示",
	).toBeTruthy();
});

it("成本视图：CostOverlayComponent 键盘交互与 CostOverlayController 非交互降级", async () => {
	let renders = 0;
	let closed = 0;
	const comp = new CostOverlayComponent(
		tuiHost(24, () => {
			renders += 1;
		}),
		fakeTheme("dark"),
		{
			getCtx: () => undefined,
			getSnapshotInput: () => makeRichSnapshotInput(),
			getViewConfig: () => ({ ascii: false }),
			getLanguage: () => "zh",
		},
		() => {
			closed += 1;
		},
	);

	expect(comp.currentTab, "初始应在 overview 页").toBe("overview");
	comp.handleInput("2");
	expect(
		comp.currentTab === "agents" && renders === 1,
		"按 2 应切到 agents",
	).toBeTruthy();
	comp.handleInput("s");
	comp.handleInput("\r");
	let out = stripTerminalSequences(comp.render(100).join("\n"));
	expect(
		out.includes("成员详情 ·") && out.includes("Token 明细"),
		"agents 按 Enter 应打开成员详情弹窗",
	).toBeTruthy();
	comp.handleInput("\x1b");
	out = stripTerminalSequences(comp.render(100).join("\n"));
	expect(
		!out.includes("Token 明细") && closed === 0,
		"按 Esc 应关闭详情弹窗而非直接退出窗口",
	).toBeTruthy();

	comp.handleInput("?");
	out = stripTerminalSequences(comp.render(100).join("\n"));
	expect(out.includes("Cost 分析窗口快捷键"), "按 ? 应打开帮助").toBeTruthy();
	comp.handleInput("\x1b");

	comp.handleInput("\t");
	expect(comp.currentTab, `Tab 应前进到 tools：${comp.currentTab}`).toBe(
		"tools",
	);
	comp.handleInput("5");
	expect(comp.currentTab, "按 5 应切到 turns").toBe("turns");
	comp.handleInput("\x1b");
	expect(closed, "在主页面按 Esc 应关闭窗口").toBe(1);
	comp.dispose();

	// Non-TUI ctx returns false silently so the command falls back to plain text
	const ctrl = new CostOverlayController({
		getCtx: () =>
			({ hasUI: false, mode: "print", ui: {} }) as unknown as ExtensionContext,
		getSnapshotInput: () => ({ members: [], metrics: [], traces: [] }),
		getViewConfig: () => undefined,
		getLanguage: () => "zh",
	});
	expect(
		ctrl.open() === false && !ctrl.isOpen,
		"非 TUI 环境 open() 应返回 false",
	).toBeTruthy();
});

it("成本视图：快照读取抛错时键盘/滚轮与 render 均兜住并在修复后自动重试", () => {
	let broken = true;
	let closed = 0;
	const comp = new CostOverlayComponent(
		tuiHost(24),
		fakeTheme("dark"),
		{
			getCtx: () => undefined,
			getSnapshotInput: () => {
				if (broken)
					throw new Error(
						"loadCostReport failed: /home/someone/secret/cost.json 读取失败",
					);
				return makeRichSnapshotInput();
			},
			getViewConfig: () => ({ ascii: true }),
			getLanguage: () => "zh",
		},
		() => {
			closed += 1;
		},
	);
	try {
		// Cold-start failure: the old implementation let render/moveSelection leak the exception into pi-tui's scheduled render (host exit).
		const errText = stripTerminalSequences(comp.render(100).join("\n"));
		expect(
			errText.includes("读取用量数据失败") &&
				errText.includes("loadCostReport failed"),
			`应展示可读错误原因：${errText}`,
		).toBeTruthy();
		expect(
			errText.includes("/home/someone/secret/cost.json"),
			"错误行应保留原始 message 供排障",
		).toBeTruthy();
		expect(!/\n\s*at\s/.test(errText), "错误行不得包含堆栈").toBeTruthy();

		// In the error state, keyboard selection, Tab page switching and the wheel must never throw.
		comp.handleInput("\r");
		comp.handleInput("\t");
		comp.handleMouse(wheel(1));
		comp.handleInput("\x1b");
		expect(closed, "错误态下按 Esc 仍应能关闭窗口").toBe(1);

		// After the data is fixed the next render rebuilds the snapshot and returns to the normal screen automatically.
		broken = false;
		const okText = stripTerminalSequences(comp.render(100).join("\n"));
		expect(
			!okText.includes("读取用量数据失败") && okText.includes("阿岩"),
			`数据恢复后应渲染正常画面：${okText.slice(0, 200)}`,
		).toBeTruthy();

		// Refresh fails after a snapshot exists: never keep the stale dirty flag forever, so a later fix can still auto-retry.
		comp.handleInput("r");
		broken = true;
		const staleText = stripTerminalSequences(comp.render(100).join("\n"));
		expect(
			staleText.includes("读取用量数据失败"),
			"刷新失败应转成可读错误画面而非保留旧数据",
		).toBeTruthy();
		broken = false;
		const recovered = stripTerminalSequences(comp.render(100).join("\n"));
		expect(
			!recovered.includes("读取用量数据失败"),
			"修复后 dirty 必须保留重试机会，下一帧应自动恢复",
		).toBeTruthy();
	} finally {
		comp.dispose();
	}
});

it("成本视图：错误画面按 500/1000/2000ms 限频重试、无输入自动恢复、关闭即撤定时器", () => {
	const clock = useMockTimers();
	let broken = true;
	let failedReads = 0;
	let frames = 0;
	let lastText = "";
	let comp: InstanceType<typeof CostOverlayComponent>;
	comp = new CostOverlayComponent(
		tuiHost(24, () => {
			frames += 1;
			lastText = stripTerminalSequences(comp.render(100).join("\n"));
		}),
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
			getLanguage: () => "zh",
		},
		() => {},
	);
	try {
		// 1. Cold-start failure: readable error rows plus only one scheduled 500ms retry (not a synchronous recursive render).
		const errText = stripTerminalSequences(comp.render(100).join("\n"));
		expect(
			errText.includes("读取用量数据失败"),
			`初始失败应出错误画面：${errText.slice(0, 120)}`,
		).toBeTruthy();
		expect(
			frames === 0 && failedReads === 1,
			`首次失败只应读盘一次、不递归渲染：frames=${frames} reads=${failedReads}`,
		).toBeTruthy();
		expect(
			clock.scheduled.length === 1 && clock.scheduled[0]!.ms === 500,
			`首次重试应在 500ms：${JSON.stringify(clock.scheduled)}`,
		).toBeTruthy();

		// 2. Persistent failure: the interval doubles exactly 500 -> 1000 -> 2000 -> 2000 (rate limited); nothing retries before 500ms.
		clock.tick(499);
		expect(frames, `500ms 前不得重试，实际已渲染 ${frames} 次`).toBe(0);
		clock.tick(1);
		expect(
			frames === 1 &&
				failedReads === 2 &&
				lastText.includes("读取用量数据失败"),
			"500ms 应重试一次并保持错误画面",
		).toBeTruthy();
		expect(
			clock.scheduled[1]?.ms,
			`第二次重试应拉长到 1000ms：${JSON.stringify(clock.scheduled)}`,
		).toBe(1000);
		clock.tick(1000);
		expect(
			frames === 2 && failedReads === 3,
			`1000ms 后应再次重试：frames=${frames}`,
		).toBeTruthy();
		expect(
			clock.scheduled[2]?.ms,
			`第三次重试应拉长到 2000ms：${JSON.stringify(clock.scheduled)}`,
		).toBe(2000);
		clock.tick(2000);
		expect(
			frames === 3 && failedReads === 4,
			`2000ms 后应再次重试：frames=${frames}`,
		).toBeTruthy();
		clock.tick(2000);
		expect(
			frames === 4 && failedReads === 5,
			`持续故障恒定 2000ms 上限：frames=${frames}`,
		).toBeTruthy();
		expect(
			clock.scheduled[3]?.ms === 2000 && clock.scheduled[4]?.ms === 2000,
			`上限后间隔应恒为 2000ms：${JSON.stringify(clock.scheduled)}`,
		).toBeTruthy();

		// 3. Recovery: with no keypress and no event, the next retry brings the screen back to normal by itself.
		broken = false;
		clock.tick(2000);
		expect(frames, `恢复后应再重试一帧：frames=${frames}`).toBe(5);
		expect(
			!lastText.includes("读取用量数据失败") && lastText.includes("阿岩"),
			`自动恢复后应渲染正常画面：${lastText.slice(0, 200)}`,
		).toBeTruthy();

		// 4. Failure again after recovery: the interval restarts at 500ms instead of reusing 2000ms.
		broken = true;
		comp.handleInput("r");
		const refailText = stripTerminalSequences(comp.render(100).join("\n"));
		expect(
			refailText.includes("读取用量数据失败"),
			"恢复后再次失败应重新出错误画面",
		).toBeTruthy();
		const framesAfterRefail = frames;
		expect(
			clock.scheduled.at(-1)!.ms,
			`再次失败应从 500ms 起算：${JSON.stringify(clock.scheduled)}`,
		).toBe(500);
		clock.tick(499);
		expect(frames, `再次失败后 500ms 前不得重试：frames=${frames}`).toBe(
			framesAfterRefail,
		);
		clock.tick(1);
		expect(
			frames === framesAfterRefail + 1 && clock.scheduled.at(-1)!.ms === 1000,
			`500ms 重试后下一间应为 1000ms：frames=${frames}`,
		).toBeTruthy();

		// 5. dispose while an error-state timer is still armed: the handle must be cleared and advancing the clock produces no new frame.
		const pending = clock.scheduled.at(-1)!.handle;
		const framesBeforeDispose = frames;
		comp.dispose();
		expect(
			clock.cleared.includes(pending),
			"dispose 应清掉挂着的错误重试定时器",
		).toBeTruthy();
		clock.tick(5000);
		expect(
			frames,
			`dispose 后推进时钟不应再渲染：${frames - framesBeforeDispose} 次`,
		).toBe(framesBeforeDispose);
	} finally {
		comp.dispose();
		clock.restore();
	}
});

it("成本视图：runStewardCommand 默认调用 openCost，--plain 回退纯文本报表", async () => {
	const { dir, paths } = freshProject("cost-cmd-window");
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "阿岩", role: "worker", department: "docs" },
	]);
	team.members.w1!.usage = {
		input: 200,
		output: 100,
		cacheRead: 800,
		cacheWrite: 0,
		total: 1100,
	};
	team.members.w1!.cost = 0.015;
	saveTeam(paths, team);

	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const openedTabs: string[] = [];
	const notices: string[] = [];
	const deps = {
		runtime,
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		ctx: {
			cwd: dir,
			ui: {
				notify: (text: string) => notices.push(text),
				confirm: async () => true,
			},
			sessionManager: { getEntries: () => [] },
		},
		resetAll() {},
		reviewPendingHire: async () => {},
		openCost: (tab?: string) => {
			openedTabs.push(tab ?? "default");
			return true;
		},
	};

	await runStewardCommand("cost", deps);
	await runStewardCommand("cost detail", deps);
	await runStewardCommand("cost cache", deps);
	expect(
		openedTabs.length === 3 &&
			openedTabs[0] === "default" &&
			openedTabs[1] === "agents" &&
			openedTabs[2] === "cache",
		`openCost 接收页签异常：${JSON.stringify(openedTabs)}`,
	).toBeTruthy();
	expect(notices.length, "窗口打开成功时不应额外刷 notify 文本").toBe(0);

	await runStewardCommand("cost --plain", deps);
	expect(
		notices.length === 1 && /阿岩\(w1\)\s+1100 tok/.test(notices[0]!),
		`--plain 应回退文本报表：${notices[0]}`,
	).toBeTruthy();
	runtime.stop();
});

it("成本视图：超长成员名保持列对齐、右侧进度条完整与中文名展示", async () => {
	const palette = createPalette(fakeTheme("dark"), false);
	const fittedWho = fitAgentWho(
		{ codename: "{{PERSON_tqxij82t}}", name: "pei", isBoss: false },
		16,
		false,
		"zh",
	);
	expect(
		visibleWidth(fittedWho) <= 16 && fittedWho.endsWith("(pei)"),
		`详情超长代号截断应保留 (pei)：${fittedWho}`,
	).toBeTruthy();
	const fittedLabel = fitAgentLabel(
		{ codename: "{{PERSON_tqxij82t}}", name: "pei", isBoss: false },
		16,
		false,
		"zh",
	);
	expect(
		visibleWidth(fittedLabel) <= 16 && !fittedLabel.includes("(pei)"),
		`列表名应隐藏英文 ID：${fittedLabel}`,
	).toBeTruthy();

	const baseTs = 1_760_000_000_000;
	const longSnap = buildCostSnapshot({
		boss: {
			usage: {
				input: 500_000,
				output: 120_000,
				cacheRead: 31_735_346,
				cacheWrite: 0,
				total: 32_355_346,
			},
			cost: 7.677,
		},
		members: [
			{
				who: "顾远(gu)",
				name: "gu",
				role: "worker",
				tokens: 128_105_089,
				cost: 1.899,
				usage: {
					input: 1_000_000,
					output: 800_000,
					cacheRead: 126_305_089,
					cacheWrite: 0,
					total: 128_105_089,
				},
				model: "magpie/grok-code-fast-1",
			},
			{
				who: "{{PERSON_tqxij82t}}(pei)",
				name: "pei",
				role: "worker",
				tokens: 11_117_580,
				cost: 0.1598,
				usage: {
					input: 200_000,
					output: 100_000,
					cacheRead: 10_817_580,
					cacheWrite: 0,
					total: 11_117_580,
				},
				model: "magpie/grok-code-fast-1",
			},
			{
				who: "韩沐(hanmu)",
				name: "hanmu",
				role: "reviewer",
				tokens: 2_505_354,
				cost: 0.0591,
				usage: {
					input: 100_000,
					output: 40_000,
					cacheRead: 2_365_354,
					cacheWrite: 0,
					total: 2_505_354,
				},
				model: "magpie/grok-code-fast-1",
			},
		],
		metrics: [],
		traces: [
			{
				version: 1,
				kind: "turn",
				ts: baseTs + 1000,
				agent: {
					name: "pei",
					codename: "{{PERSON_tqxij82t}}",
					role: "worker",
					department: "核心",
				},
				model: { provider: "magpie", id: "grok-code-fast-1" },
				trigger: { kind: "talk", from: "顾远" },
				action: {
					stopReason: "toolUse",
					textChars: 80,
					thinkingChars: 0,
					toolCalls: [{ name: "talk", argsChars: 120, target: "韩沐" }],
				},
				usage: {
					input: 200_000,
					cacheRead: 10_817_580,
					cacheWrite: 0,
					output: 100_000,
					total: 11_117_580,
					cost: 0.1598,
				},
				cache: { prevPromptTokens: 11_200_000, promptDelta: 0 },
				compression: { kind: "none" },
				durationMs: 2500,
			},
		],
	});

	for (const [w, h] of [
		[80, 24],
		[100, 26],
		[120, 35],
		[140, 35],
	] as const) {
		for (const tabObj of COST_TABS) {
			const lines = renderCostView(
				longSnap,
				{
					tab: tabObj.key,
					sortKey: "cost",
					cursor: 0,
					scroll: 0,
					detailScroll: 0,
					showHelp: false,
				},
				w,
				h,
				palette, undefined,
			"zh");
			expect(lines.length, `超长名 ${tabObj.key}@${w}x${h} 行数应为 ${h}`).toBe(
				h,
			);
			for (let r = 0; r < lines.length; r++) {
				expect(
					visibleWidth(lines[r]!),
					`超长名 ${tabObj.key}@${w}x${h} 第 ${r} 行宽应为 ${w}`,
				).toBe(w);
			}
		}
	}

	for (const width of [120, 140]) {
		const plainLines = renderCostView(
			longSnap,
			{
				tab: "overview",
				sortKey: "cost",
				cursor: 0,
				scroll: 0,
				detailScroll: 0,
				showHelp: false,
			},
			width,
			35,
			palette, undefined,
		"zh").map((l) => stripTerminalSequences(l));
		const joined = plainLines.join("\n");
		expect(
			/\{\{PERSON_tqx[^\s]*\s+11117580 tok/.test(joined) &&
				!joined.includes("(pei)"),
			`@${width} 超长中文名应截断且不显示 (pei)：${joined}`,
		).toBeTruthy();
		expect(
			/顾远\s+128105089 tok/.test(joined) && !joined.includes("顾远(gu)"),
			`@${width} 必须仅展示顾远中文名：${joined}`,
		).toBeTruthy();

		const memberLines = plainLines.filter(
			(l) => /\d+ tok/.test(l) && (l.includes("█") || l.includes("░")),
		);
		expect(
			memberLines.length,
			`@${width} 应渲染全部 4 个成员行，实际 ${memberLines.length}`,
		).toBe(4);

		// Check that each member row's right-hand progress-bar start column, the tok column end and the closing bracket all line up with no dropped row.
		const barStarts = new Set();
		const tokEnds = new Set();
		for (const ml of memberLines) {
			const barMatch = /[█░]{6,8}\s*│$/.exec(ml);
			if (!barMatch) throw new Error(`@${width} 成员行右侧进度条缺失：${ml}`);
			const barStartCol = visibleWidth(ml.slice(0, barMatch.index));
			barStarts.add(barStartCol);
			const tokIdx = ml.indexOf(" tok");
			expect(tokIdx, `成员行缺少 tok：${ml}`).not.toBe(-1);
			tokEnds.add(visibleWidth(ml.slice(0, tokIdx)));
			const openBracket = ml.indexOf("[");
			if (openBracket !== -1) {
				expect(
					ml.indexOf("]", openBracket),
					`模型标签方括号未闭合：${ml}`,
				).toBeGreaterThan(openBracket);
			}
		}
		expect(
			barStarts.size,
			`@${width} 所有成员行的进度条必须左端对齐，实际列：${JSON.stringify([...barStarts])}`,
		).toBe(1);
		expect(
			tokEnds.size,
			`@${width} 所有成员行的 tok 单位列必须对齐，实际列：${JSON.stringify([...tokEnds])}`,
		).toBe(1);
	}
});

it("成本视图：6 目标树页签按大目标汇总子树耗时/Token/费用、渲染弹窗并支持 --plain 输出", async () => {
	const { renderGoalTreePlain } = costMod;
	expect(parseCostArgs("goals").tab, "goals 参数应定位到目标树页签").toBe(
		"goals",
	);
	expect(parseCostArgs("6").tab, "数字 6 应定位到目标树页签").toBe("goals");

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
				usage: {
					input: 2000,
					output: 500,
					cacheRead: 1000,
					cacheWrite: 0,
					total: 3500,
				},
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
				usage: {
					input: 1000,
					output: 300,
					cacheRead: 200,
					cacheWrite: 0,
					total: 1500,
				},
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

	expect(
		snap.goalRootCount === 1 && snap.goalRows.length === 4,
		`应汇总为 1 个根目标共 4 个节点，实际 root=${snap.goalRootCount} rows=${snap.goalRows.length}`,
	).toBeTruthy();
	const rootRow = snap.goalRows[0];
	if (!rootRow)
		throw new Error(`应汇总出根目标行，实际 ${JSON.stringify(snap.goalRows)}`);
	expect(
		rootRow.taskId === "t-root" &&
			rootRow.isLive === true &&
			rootRow.treeTasks === 4 &&
			rootRow.treeDone === 2 &&
			rootRow.treeLive === 2 &&
			rootRow.treeTokens === 5000 &&
			Math.abs(rootRow.treeCost - 0.06) < 1e-6,
		`根目标子树汇总错误：${JSON.stringify(rootRow)}`,
	).toBeTruthy();

	const palette = createPalette(undefined, false);
	for (const [w, h] of [
		[80, 24],
		[120, 30],
	] as const) {
		const lines = renderCostView(
			snap,
			{
				tab: "goals",
				sortKey: "cost",
				cursor: 0,
				scroll: 0,
				detailScroll: 0,
				showHelp: false,
			},
			w,
			h,
			palette, undefined,
		"zh");
		expect(
			lines.length === h && lines.every((l) => visibleWidth(l) === w),
			`goals@${w}x${h} 尺寸应严格对齐`,
		).toBeTruthy();
		const plain = lines.map((l) => stripTerminalSequences(l)).join("\n");
		expect(
			plain.includes("重构缓存引擎") &&
				plain.includes("实现分段锁LRU") &&
				plain.includes("[在途]"),
			`目标树页签应展示根目标、子任务与在途标记：\n${plain}`,
		).toBeTruthy();

		const modalLines = renderCostView(
			snap,
			{
				tab: "goals",
				sortKey: "cost",
				cursor: 0,
				scroll: 0,
				detailKind: "goal",
				detailId: "t-root",
				detailScroll: 0,
				showHelp: false,
			},
			w,
			h,
			palette, undefined,
		"zh");
		const modalPlain = modalLines
			.map((l) => stripTerminalSequences(l))
			.join("\n");
		expect(
			modalPlain.includes("目标任务详情") &&
				modalPlain.includes("总Token=5000"),
			`目标树 Enter 详情应显示整棵子树统计：\n${modalPlain}`,
		).toBeTruthy();
	}

	const plainReport = renderGoalTreePlain(snap.goalRows, "zh").join("\n");
	expect(
		plainReport.includes("按大目标汇总（任务树）") &&
			plainReport.includes("重构缓存引擎") &&
			plainReport.includes("共 4 项（完工 2/在途 2）"),
		`--plain 目标树文本输出不完整：\n${plainReport}`,
	).toBeTruthy();
});

it("成本视图：宽屏下目标树长标题、成员表长模型名与总览模型标签不再硬截断", () => {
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
				usage: {
					input: 10_000,
					output: 5_000,
					cacheRead: 35_000,
					cacheWrite: 0,
					total: 50_000,
				},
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

	const goalsPlain = renderCostView(
		snap,
		{
			tab: "goals",
			sortKey: "cost",
			cursor: 0,
			scroll: 0,
			detailScroll: 0,
			showHelp: false,
		},
		140,
		26,
		palette, undefined,
	"zh")
		.map((l) => stripTerminalSequences(l))
		.join("\n");
	expect(
		goalsPlain.includes(`${longGoal} (阿岩)`),
		`goals@140 宽屏应完整展示无 title 的长目标：\n${goalsPlain}`,
	).toBeTruthy();

	const agentsPlain = renderCostView(
		snap,
		{
			tab: "agents",
			sortKey: "cost",
			cursor: 0,
			scroll: 0,
			detailScroll: 0,
			showHelp: false,
		},
		140,
		26,
		palette, undefined,
	"zh")
		.map((l) => stripTerminalSequences(l))
		.join("\n");
	expect(
		agentsPlain.includes(longModel),
		`agents@140 宽屏应完整展示长模型名而非硬截 18 列：\n${agentsPlain}`,
	).toBeTruthy();

	const overviewPlain = renderCostView(
		snap,
		{
			tab: "overview",
			sortKey: "cost",
			cursor: 0,
			scroll: 0,
			detailScroll: 0,
			showHelp: false,
		},
		150,
		26,
		palette, undefined,
	"zh")
		.map((l) => stripTerminalSequences(l))
		.join("\n");
	expect(
		overviewPlain.includes(`[${longModel}]`) ||
			overviewPlain.includes("claude-sonnet-4-5-20250929]"),
		`overview@150 宽屏模型标签不应被硬截在 20 列：\n${overviewPlain}`,
	).toBeTruthy();
});

it("成本视图：列表与详情滚到底后继续下滚，反向一次 pageUp 立刻生效", () => {
	const baseTs = 1_760_000_000_000;
	const turnRecord = (
		ts: number,
		toolNames: readonly string[],
		cost: number,
	): TokenTraceRecord => ({
		version: 1,
		kind: "turn",
		turnIndex: 1,
		ts,
		agent: {
			name: "w1",
			codename: "阿岩",
			role: "worker",
			department: "修复部",
		},
		model: { provider: "magpie", id: "grok-code-fast-1" },
		trigger: { kind: "talk", from: "boss" },
		action: {
			stopReason: "toolUse",
			textChars: 80,
			thinkingChars: 0,
			toolCalls: toolNames.map((name) => ({ name, argsChars: 120 })),
		},
		usage: {
			input: 1000,
			cacheRead: 2000,
			cacheWrite: 0,
			output: 500,
			total: 3500,
			cost,
		},
		cache: { prevPromptTokens: 3000, promptDelta: 0 },
		compression: { kind: "none" },
		durationMs: 2000,
	});
	// 20 distinct tools (cost descending) overflow the tool list; the newest turn carries 24 tool calls to overflow the scrollable detail.
	const traces = Array.from({ length: 20 }, (_, i) =>
		turnRecord(
			baseTs + i,
			[`tool_${String(i).padStart(2, "0")}`],
			0.2 - i * 0.01,
		),
	);
	traces.push(
		turnRecord(
			baseTs + 1000,
			Array.from(
				{ length: 24 },
				(_, i) => `bulk_${String(i).padStart(2, "0")}`,
			),
			0.001,
		),
	);
	const input: CostSnapshotInput = {
		now: baseTs + 2000,
		boss: {
			usage: { input: 10, output: 10, cacheRead: 10, cacheWrite: 0, total: 30 },
			cost: 0.001,
		},
		members: [],
		metrics: [],
		traces,
	};
	const comp = new CostOverlayComponent(
		tuiHost(24),
		fakeTheme("dark"),
		{
			getCtx: () => undefined,
			getSnapshotInput: () => input,
			getViewConfig: () => ({ ascii: false }),
			getLanguage: () => "zh",
		},
		() => {},
	);
	const plainText = () => stripTerminalSequences(comp.render(100).join("\n"));
	const firstTool = (text: string): string => {
		const match = /(?:tool|bulk)_\d\d/.exec(text);
		expect(match, `工具页应出现工具名：\n${text.slice(0, 200)}`).toBeTruthy();
		if (!match) throw new Error(`工具名未出现：${text.slice(0, 200)}`);
		return match[0];
	};
	try {
		comp.handleInput("3");
		const topAtStart = firstTool(plainText());
		expect(
			topAtStart,
			`工具列表顶部应为费用最高的 tool_00：${topAtStart}`,
		).toBe("tool_00");
		// Scroll to the bottom the render confirmed first (that frame hands the bound to the input side).
		for (let i = 0; i < 10; i++) comp.handleInput("\x1b[6~");
		const topAtBottom = firstTool(plainText());
		// Critical path: from the rendered bottom, press PageDown then PageUp without a render in between.
		for (let i = 0; i < 3; i++) comp.handleInput("\x1b[6~");
		comp.handleInput("\x1b[5~");
		const topAfterUp = firstTool(plainText());
		expect(
			topAfterUp,
			`合并重绘前连按 PgDn 再 PgUp，最后一帧应已上移：仍停在 ${topAfterUp}（底部 ${topAtBottom}）`,
		).not.toBe(topAtBottom);

		// Mouse wheel and keys share the same clamping path.
		for (let i = 0; i < 20; i++) comp.handleMouse(wheel(1));
		const wheelBottom = firstTool(plainText());
		comp.handleMouse(wheel(1));
		comp.handleMouse(wheel(-1));
		const wheelAfterUp = firstTool(plainText());
		expect(
			wheelAfterUp,
			`滚轮到底后继续下滚再上滚一格，最后一帧应已上移：仍停在 ${wheelAfterUp}（底部 ${wheelBottom}）`,
		).not.toBe(wheelBottom);

		// The turn detail popup gets the same reverse-step check with no render in between.
		comp.handleInput("5");
		plainText();
		comp.handleInput("\r");
		const opened = plainText();
		expect(
			opened.includes("回合详情"),
			`turns 按 Enter 应打开回合详情：${opened.slice(0, 200)}`,
		).toBeTruthy();
		for (let i = 0; i < 10; i++) comp.handleInput("\x1b[6~");
		const detailAtBottom = plainText();
		for (let i = 0; i < 3; i++) comp.handleInput("\x1b[6~");
		comp.handleInput("\x1b[5~");
		const detailAfterUp = plainText();
		expect(
			detailAfterUp,
			"详情滚到底后连按 PgDn 再 PgUp，最后一帧应已上移",
		).not.toBe(detailAtBottom);

		// An empty-state frame must zero the tool/cache page input bound instead of inheriting the previous page's leftover bound.
		const palette = createPalette(fakeTheme("dark"), false);
		const emptySnap = buildCostSnapshot({
			members: [],
			metrics: [],
			traces: [],
		});
		const emptyToolsState: CostViewState = {
			tab: "tools",
			sortKey: "cost",
			cursor: 0,
			scroll: 9,
			detailScroll: 0,
			scrollLimit: 999,
			showHelp: false,
		};
		renderCostView(emptySnap, emptyToolsState, 100, 24, palette, undefined, "zh");
		expect(
			emptyToolsState.scrollLimit,
			`无 trace 的工具页上限应归零：${emptyToolsState.scrollLimit}`,
		).toBe(0);
		const emptyCacheState: CostViewState = {
			tab: "cache",
			sortKey: "cost",
			cursor: 0,
			scroll: 9,
			detailScroll: 0,
			scrollLimit: 999,
			showHelp: false,
		};
		renderCostView(emptySnap, emptyCacheState, 100, 24, palette, undefined, "zh");
		expect(
			emptyCacheState.scrollLimit,
			`无 miss 的缓存页上限应归零：${emptyCacheState.scrollLimit}`,
		).toBe(0);
	} finally {
		comp.dispose();
	}
});

it("成本视图：实时缩短列表后 Enter 按当前高亮合法行打开详情", () => {
	const baseTs = 1_760_000_000_000;
	const turn = (ts: number): TokenTraceRecord => ({
		version: 1,
		kind: "turn",
		ts,
		agent: { name: "boss", codename: "前台", role: "boss", department: "" },
		model: { provider: "magpie", id: "grok-code-fast-1" },
		trigger: { kind: "talk", from: "boss" },
		action: {
			stopReason: "toolUse",
			textChars: 10,
			thinkingChars: 0,
			toolCalls: [{ name: "read", argsChars: 10 }],
		},
		usage: {
			input: 10,
			cacheRead: 10,
			cacheWrite: 0,
			output: 10,
			total: 30,
			cost: 0.001,
		},
		cache: { prevPromptTokens: 20, promptDelta: 0 },
		compression: { kind: "none" },
		durationMs: 1000,
	});
	const metric = (
		taskId: string,
		title: string,
		cost: number,
	): TaskMetricRecord => ({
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
	const input: CostSnapshotInput = {
		now: baseTs + 2000,
		boss: {
			usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, total: 20 },
			cost: 0.05,
		},
		members: [
			{ who: "甲(a1)", name: "a1", role: "worker", tokens: 100, cost: 0.3 },
			{ who: "乙(a2)", name: "a2", role: "worker", tokens: 100, cost: 0.2 },
			{ who: "丙(a3)", name: "a3", role: "worker", tokens: 100, cost: 0.1 },
		],
		metrics: [
			metric("t-root", "根目标", 0.03),
			metric("t-c1", "子任务一", 0.02),
			metric("t-c2", "子任务二", 0.01),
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
		tuiHost(24),
		fakeTheme("dark"),
		{
			getCtx: () => undefined,
			getSnapshotInput: () => input,
			getViewConfig: () => ({ ascii: false }),
			getLanguage: () => "zh",
			subscribe: (onChange) => {
				notifyChange = onChange;
				return () => {};
			},
		},
		() => {},
	);
	const plainText = () => stripTerminalSequences(comp.render(100).join("\n"));
	try {
		// Member list: after shrinking to still 2 rows with the cursor on the old last row, the first Up must select the previous row and Enter must open it.
		comp.handleInput("2");
		plainText();
		comp.handleInput("\x1b[6~");
		plainText();
		input.members = [input.members[0]!];
		notifyChange();
		plainText();
		comp.handleInput("\x1b[A");
		comp.handleInput("\r");
		const twoRowDetail = plainText();
		expect(
			twoRowDetail.includes("成员详情 · 甲(a1)"),
			`缩为两行后第一次上键应选中前一行并 Enter 打开：${twoRowDetail.slice(0, 200)}`,
		).toBeTruthy();
		comp.handleInput("\x1b");

		// Shrink to a single row: the old end cursor is clamped to the only legal row and Enter opens boss.
		comp.handleInput("\x1b[6~");
		plainText();
		input.members = [];
		notifyChange();
		expect(
			plainText().includes("成员明细与模型分布"),
			"成员页应已按缩短后的列表重绘",
		).toBeTruthy();
		comp.handleInput("\r");
		const agentDetail = plainText();
		expect(
			agentDetail.includes("成员详情 · boss(前台)"),
			`Enter 应按当前高亮行打开 boss 详情：${agentDetail.slice(0, 200)}`,
		).toBeTruthy();
		comp.handleInput("\x1b");

		// Turn list: cursor left on item 3 while the list shrinks to just the newest one.
		comp.handleInput("5");
		plainText();
		comp.handleInput("\x1b[6~");
		plainText();
		input.traces = [turn(baseTs + 3)];
		notifyChange();
		plainText();
		comp.handleInput("\r");
		expect(
			plainText().includes("回合详情"),
			"回合页缩短列表后 Enter 应打开当前高亮回合",
		).toBeTruthy();
		comp.handleInput("\x1b");

		// Goal tree: cursor left on row 3 while the tree shrinks to only the root goal.
		comp.handleInput("6");
		plainText();
		comp.handleInput("\x1b[6~");
		plainText();
		input.metrics = [metric("t-root", "根目标", 0.03)];
		notifyChange();
		plainText();
		comp.handleInput("\r");
		const goalDetail = plainText();
		expect(
			goalDetail.includes("目标任务详情 · 根目标"),
			`目标树缩短后 Enter 应打开当前高亮根目标：${goalDetail.slice(0, 200)}`,
		).toBeTruthy();
	} finally {
		comp.dispose();
	}
});

it("成本视图：实时刷新移除详情目标后弹窗消失且键盘恢复，目标仍在时详情保留", () => {
	const input: CostSnapshotInput = makeRichSnapshotInput();
	input.traces = [];
	let onChange = () => {};
	let closed = 0;
	const tui = tuiHost(26);
	const comp = new CostOverlayComponent(
		tui,
		fakeTheme("dark"),
		{
			getSnapshotInput: () => input,
			getViewConfig: () => ({ ascii: false }),
			getLanguage: () => "zh",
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
	const plainText = () =>
		comp
			.render(140)
			.map((l) => stripTerminalSequences(l))
			.join("\n");

	plainText();
	comp.handleInput("\x1b[B");
	comp.handleInput("\x1b[B");
	plainText();
	comp.handleInput("\r");
	const opened = plainText();
	expect(
		opened.includes("成员详情 · 阿岩(w1)"),
		`Enter 应打开阿岩详情：${opened.slice(0, 200)}`,
	).toBeTruthy();

	// A live refresh removes the detail target: press keys without repainting first and the keyboard must already be restored.
	input.members = input.members.filter((m) => m.name !== "w1");
	onChange();
	comp.handleInput("5");
	expect(
		comp.currentTab,
		`详情目标消失后按 5 应切换回合流水，实际 ${comp.currentTab}`,
	).toBe("turns");
	const turnsPlain = plainText();
	expect(
		!turnsPlain.includes("成员详情 · ") && turnsPlain.includes("回合流水"),
		`目标消失后不应再画详情弹窗，且应处于回合流水页：\n${turnsPlain}`,
	).toBeTruthy();
	expect(closed, "切页不应关闭窗口").toBe(0);

	// Refresh while the target still exists: the detail is kept and scroll / Esc behave as usual.
	comp.handleInput("2");
	plainText();
	comp.handleInput("\r");
	const keeper = plainText();
	expect(
		keeper.includes("成员详情 · 周审(r1)"),
		`Enter 应打开周审详情：${keeper.slice(0, 200)}`,
	).toBeTruthy();
	input.now = (input.now ?? 0) + 1;
	onChange();
	const afterRefresh = plainText();
	expect(
		afterRefresh.includes("成员详情 · 周审(r1)"),
		`目标仍在时刷新应保留详情：${afterRefresh.slice(0, 200)}`,
	).toBeTruthy();
	comp.handleInput("\x1b[A");
	const afterScroll = plainText();
	expect(
		afterScroll.includes("成员详情 · 周审(r1)"),
		"目标仍在时详情滚动应正常",
	).toBeTruthy();
	comp.handleInput("\x1b");
	const closedDetail = plainText();
	expect(
		!closedDetail.includes("成员详情 · "),
		`Esc 应关闭详情：${closedDetail.slice(0, 200)}`,
	).toBeTruthy();
	expect(closed, "详情交互不应关闭窗口").toBe(0);

	// Turn detail matches on turnRecordKey; after the target is removed the number keys recover immediately too.
	comp.handleInput("5");
	input.traces = [
		{
			version: 1,
			kind: "turn",
			ts: 5_000,
			agent: {
				name: "w1",
				codename: "阿岩",
				role: "worker",
				department: "核心",
			},
			model: { provider: "stub", id: "fast-worker" },
			trigger: { kind: "user" },
			action: {
				stopReason: "toolUse",
				textChars: 10,
				thinkingChars: 0,
				toolCalls: [],
			},
			usage: {
				input: 20,
				cacheRead: 80,
				cacheWrite: 0,
				output: 10,
				total: 110,
				cost: 0.001,
			},
			compression: { kind: "none" },
			durationMs: 900,
		},
	];
	onChange();
	plainText();
	comp.handleInput("\r");
	const turnOpened = plainText();
	expect(
		turnOpened.includes("回合详情 · 阿岩(w1)"),
		`Enter 应打开回合详情：${turnOpened.slice(0, 200)}`,
	).toBeTruthy();
	input.traces = [];
	onChange();
	comp.handleInput("1");
	expect(
		comp.currentTab,
		`回合详情目标消失后按 1 应切总览，实际 ${comp.currentTab}`,
	).toBe("overview");
	const overviewPlain = plainText();
	expect(
		!overviewPlain.includes("回合详情 · "),
		`回合目标消失后不应再画详情弹窗：\n${overviewPlain}`,
	).toBeTruthy();
});

it("成本视图：默认 en 语言下六页签 UI 文案全英文（zh 逐字保留另测）", () => {
	const palette = createPalette(fakeTheme("dark"), false);
	const snap = buildCostSnapshot(makeRichSnapshotInput());
	const zhUiTokens = [
		"成员用量与费用",
		"暂无",
		"排序",
		"切页",
		"回合详情",
		"目标任务详情",
		"按大目标归因",
		"热门工具",
		"压缩税",
		"唤醒来源",
		"关闭窗口",
	];
	const en = (tab: string, showHelp = false, w = 140, h = 32): string =>
		renderCostView(
			snap,
			{ tab: tab as CostViewState["tab"], sortKey: "cost", cursor: 0, scroll: 0, detailScroll: 0, showHelp },
			w,
			h,
			palette,
		)
			.map((l) => stripTerminalSequences(l))
			.join("\n");
	expect(
		en("overview").includes("boss(front desk)"),
		`en 总览应展示 boss(front desk)：\n${en("overview").slice(0, 120)}`,
	).toBeTruthy();
	for (const tabObj of COST_TABS) {
		const plain = en(tabObj.key);
		for (const token of zhUiTokens) {
			expect(plain.includes(token), `en ${tabObj.key} 不应残留中文 UI 文案 \`${token}\``).toBe(false);
		}
		expect(plain.includes(pickCostTabLabelForTest(tabObj.key)), `en ${tabObj.key} 应出现英文页签名`).toBeTruthy();
	}
	const helpPlain = en("overview", true, 130, 40);
	expect(helpPlain.includes("Cost analysis window shortcuts"), `en 帮助弹窗标题：\n${helpPlain.slice(0, 200)}`).toBeTruthy();
	for (const token of zhUiTokens) {
		expect(helpPlain.includes(token), `en 帮助弹窗不应残留中文 UI 文案 \`${token}\``).toBe(false);
	}
});

/** en tab names (asserted by key, so the concrete language implementation of `COST_TABS.label` does not matter). */
function pickCostTabLabelForTest(key: string): string {
	const labels: Record<string, string> = {
		overview: "Overview",
		agents: "Members",
		tools: "Tools & comms",
		cache: "Cache & fold",
		turns: "Turns",
		"goals": "Goal tree",
	};
	return labels[key] ?? "";
}

it("成本视图：错误屏标题与原因随语言切换（en 默认 / zh 逐字保留）", () => {
	const brokenInput = () => {
		throw new Error("loadCostReport failed: /tmp/cost.json unreadable");
	};
	const renderError = (lang?: "en" | "zh"): string => {
		const comp = new CostOverlayComponent(
			tuiHost(24),
			fakeTheme("dark"),
			{
				getCtx: () => undefined,
				getSnapshotInput: brokenInput,
				getViewConfig: () => ({ ascii: true }),
				...(lang ? { getLanguage: () => lang } : {}),
			},
			() => {},
		);
		try {
			return stripTerminalSequences(comp.render(100).join("\n"));
		} finally {
			comp.dispose();
		}
	};
	const enText = renderError(); // the bridge provides no getLanguage -> defaults to en
	expect(
		enText.includes("Failed to read usage data · press q to close") &&
			enText.includes("Reason:") &&
			enText.includes("loadCostReport failed") &&
			!enText.includes("原因") &&
			!enText.includes("成本窗口"),
		`en 错误屏应为英文：[${enText.replace(/\s+/g, " ").slice(0, 400)}]`,
	).toBeTruthy();
	const zhText = renderError("zh");
	expect(
		zhText.includes("steward 成本窗口读取用量数据失败 · 按 q 关闭") &&
			zhText.includes("原因:") &&
			zhText.includes("loadCostReport failed"),
		`zh 错误屏应逐字保留：[${zhText.replace(/\s+/g, " ").slice(0, 400)}]`,
	).toBeTruthy();
});

it("成本视图：triggerLabel 全 kind 双语（en 零 CJK、zh 逐字迁移前中文）", () => {
	const palette = createPalette(fakeTheme("dark"), false);
	const baseTs = 1_760_000_000_000;
	const triggers: { kind: string; from?: string; isError?: boolean }[] = [
		{ kind: "user" },
		{ kind: "task_assign", from: "boss" },
		{ kind: "talk", from: "boss" },
		{ kind: "report", from: "boss" },
		{ kind: "receipt", from: "boss" },
		{ kind: "handover", from: "boss" },
		{ kind: "wait_timeout" },
		{ kind: "tool_result", from: "boss" },
		{ kind: "tool_result", from: "boss", isError: true },
		{ kind: "compaction" },
		{ kind: "side", from: "boss" },
		{ kind: "mystery", from: "boss" },
		{ kind: "mystery" },
	];
	const expectedEn = [
		"user input",
		"assign boss",
		"talk boss",
		"report boss",
		"receipt boss",
		"handover boss",
		"wait timeout",
		"tool result boss",
		"tool error boss",
		"compaction",
		"side boss",
		"unknown boss",
		"unknown",
	];
	const expectedZh = [
		"用户输入",
		"派活←boss",
		"对话←boss",
		"上报←boss",
		"回执←boss",
		"交接←boss",
		"等待超时",
		"工具结果←boss",
		"工具报错←boss",
		"会话压缩",
		"旁路←boss",
		"unknown←boss",
		"未知",
	];
	const traces = triggers.map((t, i) => ({
		version: 1,
		kind: "turn",
		ts: baseTs + i * 1000,
		agent: { name: "boss", codename: "boss", role: "boss", department: "" },
		model: { provider: "stub", id: "boss-model" },
		trigger: t,
		action: { stopReason: "stop", textChars: 1, thinkingChars: 0, toolCalls: [] },
		usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 10, total: 20, cost: 0.001 },
		compression: { kind: "none" },
		durationMs: 100,
	})) as unknown as TokenTraceRecord[];
	const snap = buildCostSnapshot({
		now: baseTs + 60_000,
		boss: {
			usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, total: 20 },
			cost: 0.001,
		},
		members: [],
		metrics: [],
		traces,
	} satisfies CostSnapshotInput);

	// Read the label back out of the turn detail page: `  trigger: <label>    error: <yes|no>`.
	const segment = (lang: "en" | "zh", index: number): string => {
		const record = snap.recentTurns.find((r) => r.ts === baseTs + index * 1000);
		expect(record, `缺少第 ${index} 条 trace`).toBeTruthy();
		const text = stripTerminalSequences(
			renderCostView(
				snap,
				{
					tab: "turns",
					sortKey: "cost",
					cursor: 0,
					scroll: 0,
					detailKind: "turn",
					detailId: turnRecordKey(record as TokenTraceRecord),
					detailScroll: 0,
					showHelp: false,
				},
				120,
				34,
				palette, undefined,
				lang).join("\n"),
		);
		const hit = text.match(/trigger:\s*(.*?)\s{2,}error:/);
		expect(hit, `${lang} 回合详情缺少 trigger 行：${text.replace(/\s+/g, " ").slice(0, 200)}`).toBeTruthy();
		return hit![1]!;
	};

	for (let i = 0; i < triggers.length; i++) {
		const en = segment("en", i);
		const zh = segment("zh", i);
		expect(
			!/[\u4e00-\u9fff]/.test(en),
			`en triggerLabel(${triggers[i]!.kind}) 泄漏中文：[${en}]`,
		).toBeTruthy();
		expect(en, `en triggerLabel(${triggers[i]!.kind}) 逐字：${en}`).toBe(expectedEn[i]!);
		expect(zh, `zh triggerLabel(${triggers[i]!.kind}) 逐字：${zh}`).toBe(expectedZh[i]!);
	}
});
