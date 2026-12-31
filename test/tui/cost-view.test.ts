import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { expect, it, vi } from "vitest";
import { runOrdonCommand } from "../../src/index.ts";
import { ordonPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import type {
	CostSnapshotInput,
	CostViewState,
} from "../../src/tui/cost/index.ts";
import * as costMod from "../../src/tui/cost/index.ts";
import * as costRenderMod from "../../src/tui/cost/render.ts";
import * as viewMod from "../../src/tui/view/index.ts";
import type { ViewThemeLike } from "../../src/tui/view/palette.ts";
import type { TaskMetricRecord } from "../../src/workflow/metrics.ts";
import { emptyOpsCounters, incrementOpsCounters, readOpsCounters } from "../../src/workflow/ops-counters.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import type { TokenTraceRecord } from "../../src/workflow/token-trace.ts";
import { clearTaskVerification, recordTaskVerification } from "../../src/workflow/verification-store.ts";
import { createWorktree } from "../../src/workflow/worktree.ts";
import { freshProject, freshTemplateRepo, trackRuntime } from "../helpers/fixture.ts";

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
				who: "Alex(w1)",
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
				who: "Sam(r1)",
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
				codename: "Alex",
				role: "worker",
				department: "core",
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
					codename: "Alex",
					role: "worker",
					department: "core",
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
					codename: "Sam",
					role: "reviewer",
					department: "review",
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
					ordonReanchored: true,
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
					codename: "Veteran",
					role: "worker",
					department: "temp",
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

it("cost view: parseCostArgs parses --plain / detail / tab shortcut words", async () => {
	const dflt = parseCostArgs("");
	expect(
		dflt.mode === "window" && dflt.detail === false && dflt.tab === undefined,
		`default parse is wrong: ${JSON.stringify(dflt)}`,
	).toBeTruthy();

	const detailArg = parseCostArgs("detail");
	expect(
		detailArg.mode === "window" && detailArg.detail === true,
		`detail parse is wrong: ${JSON.stringify(detailArg)}`,
	).toBeTruthy();

	const plain = parseCostArgs("--plain -d");
	expect(
		plain.mode === "plain" && plain.detail === true,
		`--plain parse is wrong: ${JSON.stringify(plain)}`,
	).toBeTruthy();

	expect(parseCostArgs("team").tab, "team tab failed to parse").toBe("team");
	expect(parseCostArgs("2").tab, "numeric tab 2 failed to parse").toBe("team");
	expect(parseCostArgs("agents").tab, "agents tab failed to parse").toBe("agents");
	expect(parseCostArgs("3").tab, "numeric tab 3 failed to parse").toBe("agents");
	expect(parseCostArgs("goals").tab, "goals tab failed to parse").toBe("goals");
	expect(parseCostArgs("4").tab, "numeric tab 4 failed to parse").toBe("goals");
	expect(parseCostArgs("tools").tab, "legacy tools alias should map to diag").toBe("diag");
	expect(parseCostArgs("bili").tab, "legacy bili/cache alias should map to diag").toBe("diag");
	expect(parseCostArgs("5").tab, "numeric tab 5 failed to parse").toBe("diag");
	expect(parseCostArgs("turns").tab, "turns tab failed to parse").toBe("turns");
	expect(parseCostArgs("6").tab, "numeric tab 6 failed to parse").toBe("turns");
});

it("cost view: buildCostSnapshot merges boss/members/history traces and sorts by multiple dimensions", async () => {
	const snap = buildCostSnapshot(makeRichSnapshotInput());
	expect(snap.hasData && snap.hasTraces, "should detect data and traces").toBeTruthy();
	expect(
		snap.agents.length,
		`should merge boss + w1 + r1 + historical ghost into 4 people: ${snap.agents.length}`,
	).toBe(4);
	expect(
		snap.agents[0]?.name,
		`default cost-descending first row should be r1: ${snap.agents[0]?.name}`,
	).toBe("r1");

	const byOutput = sortCostAgents(snap.agents, "output");
	expect(byOutput[0]?.name, "output-sorted first row should be r1").toBe("r1");
	const byCache = sortCostAgents(snap.agents, "cache");
	expect(
		byCache[0]?.name,
		`cache-sorted first row should be w1 (73%): ${byCache[0]?.name}`,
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
		`live>trace merge failed: ${JSON.stringify(bossRow)}`,
	).toBeTruthy();
});

it("cost view: metrics backfill keeps departed members and same-name rehire history in the total", () => {
	const t0 = 1_760_000_000_000;
	const usage = (total: number) => ({ input: total - 100, output: 50, cacheRead: 50, cacheWrite: 0, total });
	const departedMetric: TaskMetricRecord = {
		version: 1,
		taskId: "t-departed",
		member: "w9",
		codename: "Ada",
		role: "worker",
		department: "core",
		status: "done",
		startedAt: t0 + 1_000,
		finishedAt: t0 + 2_000,
		durationMs: 1_000,
		usage: usage(2_300),
		cost: 0.23,
		worktree: false,
		retries: 0,
	};

	const departed = buildCostSnapshot({
		now: t0 + 60_000,
		boss: { usage: usage(500), cost: 0.05 },
		members: [],
		metrics: [departedMetric],
		traces: [],
	});
	expect(departed.totalTokens).toBe(2800);
	expect(departed.totalCost).toBeCloseTo(0.28, 6);
	const departedRow = departed.agents.find((agent) => agent.name === "w9");
	expect(departedRow?.codename).toBe("Ada");
	expect(departedRow?.usage.total).toBe(2300);

	// A trace row already represents this member's usage; metrics backfill must not double count it.
	const withTrace = buildCostSnapshot({
		now: t0 + 60_000,
		boss: { usage: usage(500), cost: 0.05 },
		members: [],
		metrics: [departedMetric],
		traces: [
			{
				version: 1,
				kind: "turn",
				ts: t0 + 1_500,
				agent: { name: "w9", codename: "Ada", role: "worker", department: "core" },
				model: { provider: "stub", id: "stub-model" },
				trigger: { kind: "task_assign", from: "boss" },
				action: { stopReason: "stop", textChars: 10, thinkingChars: 0, toolCalls: [] },
				usage: { input: 2_200, output: 50, cacheRead: 50, cacheWrite: 0, total: 2_300, cost: 0.23 },
				compression: { kind: "none" },
				durationMs: 1_000,
			},
		],
	});
	expect(withTrace.totalTokens).toBe(2800);

	// A rehired name keeps its current-generation live usage and folds the previous generation's metrics into the same row.
	const rehired = buildCostSnapshot({
		now: t0 + 60_000,
		members: [
			{
				who: "New(w1)",
				name: "w1",
				role: "worker",
				hiredAt: t0 + 10_000,
				tokens: 100,
				cost: 0.01,
				usage: usage(100),
			},
		],
		metrics: [
			{ ...departedMetric, taskId: "t-old", member: "w1", startedAt: t0 + 1_000, finishedAt: t0 + 2_000 },
			{
				...departedMetric,
				taskId: "t-new",
				member: "w1",
				codename: "New",
				startedAt: t0 + 11_000,
				finishedAt: t0 + 12_000,
				usage: usage(100),
				cost: 0.01,
			},
		],
		traces: [],
	});
	const w1Rows = rehired.agents.filter((agent) => agent.name === "w1");
	expect(w1Rows).toHaveLength(1);
	expect(w1Rows[0]?.usage.total).toBe(2400);
	expect(rehired.totalTokens).toBe(2400);
	expect(rehired.totalCost).toBeCloseTo(0.24, 6);
});

it("cost view: rehired same-name trace keeps previous-generation metrics and sums old trace spend", () => {
	const t0 = 1_760_000_000_000;
	const usage = (total: number) => ({ input: total - 100, output: 50, cacheRead: 50, cacheWrite: 0, total });
	const trace = (ts: number, total: number, cost: number, taskId?: string): TokenTraceRecord => ({
		version: 1,
		kind: "turn",
		ts,
		agent: { name: "w1", codename: "New", role: "worker", department: "core", generation: 2 },
		model: { provider: "stub", id: "stub-model" },
		trigger: { kind: "task_assign", from: "boss" },
		action: { stopReason: "stop", textChars: 10, thinkingChars: 0, toolCalls: [] },
		usage: { ...usage(total), cost },
		compression: { kind: "none" },
		durationMs: 1_000,
		...(taskId ? { taskId } : {}),
	});
	const metric: TaskMetricRecord = {
		version: 1,
		taskId: "t-old",
		member: "w1",
		codename: "Old",
		role: "worker",
		department: "core",
		status: "done",
		startedAt: t0 + 1_000,
		finishedAt: t0 + 2_000,
		durationMs: 1_000,
		usage: usage(2_300),
		cost: 0.23,
		worktree: false,
		retries: 0,
	};

	// A new-generation trace row must not suppress an older generation's metric backfill.
	const oldMetric = buildCostSnapshot({
		now: t0 + 60_000,
		members: [
			{ who: "New(w1)", name: "w1", role: "worker", hiredAt: t0 + 10_000, tokens: 100, cost: 0.01, usage: usage(100) },
		],
		metrics: [
			metric,
			{
				...metric,
				taskId: "t-new",
				codename: "New",
				startedAt: t0 + 11_000,
				finishedAt: t0 + 12_000,
				usage: usage(100),
				cost: 0.01,
			},
		],
		traces: [trace(t0 + 11_000, 100, 0.01, "t-new")],
	});
	expect(oldMetric.agents.find((agent) => agent.name === "w1")?.usage.total).toBe(2400);
	expect(oldMetric.totalTokens).toBe(2400);
	expect(oldMetric.totalCost).toBeCloseTo(0.24, 6);

	// Old-generation trace spend is additive to the active generation's live cumulative usage.
	const oldTrace = buildCostSnapshot({
		now: t0 + 60_000,
		members: [
			{ who: "New(w1)", name: "w1", role: "worker", hiredAt: t0 + 10_000, tokens: 5000, cost: 0.5, usage: usage(5000) },
		],
		metrics: [],
		traces: [trace(t0 + 1_500, 2300, 0.23), trace(t0 + 11_000, 100, 0.01, "t-new")],
	});
	expect(oldTrace.agents.find((agent) => agent.name === "w1")?.usage.total).toBe(7300);
	expect(oldTrace.totalTokens).toBe(7300);
	expect(oldTrace.totalCost).toBeCloseTo(0.73, 6);
});

it("cost view: untimed trace without taskId does not suppress metrics backfill", () => {
	const t0 = 1_760_000_000_000;
	const usage = (total: number) => ({ input: total - 100, output: 50, cacheRead: 50, cacheWrite: 0, total });
	const metric: TaskMetricRecord = {
		version: 1,
		taskId: "t-departed",
		member: "w9",
		codename: "Ada",
		role: "worker",
		department: "core",
		status: "done",
		startedAt: t0 + 1_000,
		finishedAt: t0 + 2_000,
		durationMs: 1_000,
		usage: usage(2_300),
		cost: 0.23,
		worktree: false,
		retries: 0,
	};
	const snap = buildCostSnapshot({
		now: t0 + 60_000,
		members: [],
		metrics: [metric],
		traces: [
			{
				version: 1,
				kind: "turn",
				ts: 0,
				agent: { name: "w9", codename: "Ada", role: "worker", department: "core" },
				model: { provider: "stub", id: "stub-model" },
				trigger: { kind: "task_assign", from: "boss" },
				action: { stopReason: "stop", textChars: 10, thinkingChars: 0, toolCalls: [] },
				usage: { input: 400, output: 50, cacheRead: 50, cacheWrite: 0, total: 500, cost: 0.05 },
				compression: { kind: "none" },
				durationMs: 1_000,
			},
		],
	});
	expect(snap.agents.find((agent) => agent.name === "w9")?.usage.total).toBe(2800);
	expect(snap.totalTokens).toBe(2800);
	expect(snap.totalCost).toBeCloseTo(0.28, 6);
});

it("cost view: previous-generation metrics dedup by taskId only, not by trace time interval", () => {
	const t0 = 1_760_000_000_000;
	const usage = (total: number) => ({ input: total - 100, output: 50, cacheRead: 50, cacheWrite: 0, total });
	const trace = (ts: number, total: number, cost: number, taskId?: string): TokenTraceRecord => ({
		version: 1,
		kind: "turn",
		ts,
		agent: { name: "w1", codename: "New", role: "worker", department: "core", generation: 2 },
		model: { provider: "stub", id: "stub-model" },
		trigger: { kind: "task_assign", from: "boss" },
		action: { stopReason: "stop", textChars: 10, thinkingChars: 0, toolCalls: [] },
		usage: { ...usage(total), cost },
		compression: { kind: "none" },
		durationMs: 1_000,
		...(taskId ? { taskId } : {}),
	});
	const metric: TaskMetricRecord = {
		version: 1,
		taskId: "t-old",
		member: "w1",
		codename: "Old",
		role: "worker",
		department: "core",
		status: "done",
		startedAt: t0 + 1_000,
		finishedAt: t0 + 2_000,
		durationMs: 1_000,
		usage: usage(2_300),
		cost: 0.23,
		worktree: false,
		retries: 0,
	};
	const member = {
		who: "New(w1)",
		name: "w1",
		role: "worker" as const,
		hiredAt: t0 + 10_000,
		tokens: 100,
		cost: 0.01,
		usage: usage(100),
	};

	// An untasked old-generation trace inside the metric interval must not suppress the old metric backfill.
	const untasked = buildCostSnapshot({
		now: t0 + 60_000,
		members: [member],
		metrics: [metric],
		traces: [trace(t0 + 1_500, 300, 0.03), trace(t0 + 11_000, 100, 0.01, "t-new")],
	});
	expect(untasked.agents.find((agent) => agent.name === "w1")?.usage.total).toBe(2700);
	expect(untasked.totalTokens).toBe(2700);
	expect(untasked.totalCost).toBeCloseTo(0.27, 6);

	// An old-generation trace carrying the same taskId still dedups the metric (no double count).
	const tasked = buildCostSnapshot({
		now: t0 + 60_000,
		members: [member],
		metrics: [metric],
		traces: [trace(t0 + 1_500, 2_300, 0.23, "t-old"), trace(t0 + 11_000, 100, 0.01, "t-new")],
	});
	expect(tasked.agents.find((agent) => agent.name === "w1")?.usage.total).toBe(2400);
	expect(tasked.totalTokens).toBe(2400);
	expect(tasked.totalCost).toBeCloseTo(0.24, 6);
});

it("cost view: renderCostView five tabs/popups/empty state with fixed sizes across dimensions + E2E regex compatibility", async () => {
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
				`${tabObj.key}@${w}x${h} line count should be ${h}, actual ${lines.length}`,
			).toBe(h);
			for (let row = 0; row < lines.length; row++) {
				const vw = visibleWidth(lines[row]!);
				expect(
					vw,
					`${tabObj.key}@${w}x${h} row ${row} width should be ${w}, actual ${vw}`,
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
		/Alex\s+1100 tok/.test(overviewPlain) &&
			!overviewPlain.includes("Alex(w1)"),
		`Overview member rows should show only the codename: ${overviewPlain}`,
	).toBeTruthy();
	expect(
		/boss\(前台\)\s+2200 tok/.test(overviewPlain),
		`Overview should show boss(前台) tokens: ${overviewPlain}`,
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
		agentDetail.includes("成员详情 · Sam(r1)") &&
			agentDetail.includes("Token 明细"),
		"member detail popup should keep the English ID",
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
			turnDetail.includes("Alex(w1)") &&
			turnDetail.includes("M13 脱敏摘要"),
		"turn detail popup should keep the task ID and English ID",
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
				"Cost 成本与效能窗口快捷键",
			),
		"should render the help popup",
	).toBeTruthy();

	// Costly cache rows must show the actual miss count (prevPrompt - cacheRead), not this turn's input
	const missEvent = snap.traceSummary.cacheHealth.topMisses.find(
		(m) => m.agentName === "r1",
	);
	expect(
		missEvent && missEvent.missedTokens === 3000 && missEvent.input === 400,
		`r1 cache event should report 3000 misses and input 400: ${JSON.stringify(missEvent)}`,
	).toBeTruthy();
	const diagPlain = stripTerminalSequences(
		renderCostView(
			snap,
			{
				tab: "diag",
				sortKey: "total",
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
		/未命中 3000\s+缓存写 500/.test(diagPlain),
		`Diagnostics page should show the real 3000 misses and 500 cache write: ${diagPlain}`,
	).toBeTruthy();
	expect(
		!/未命中 400\s+缓存写 500/.test(diagPlain),
		"Diagnostics page should not show this turn's input 400 as misses",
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
		"empty state should show a clear hint",
	).toBeTruthy();
});

it("cost view: CostOverlayComponent keyboard interaction and CostOverlayController non-interactive fallback", async () => {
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

	expect(comp.currentTab, "should start on the overview tab").toBe("overview");
	comp.handleInput("3");
	expect(
		comp.currentTab === "agents" && renders === 1,
		"key 3 should switch to agents",
	).toBeTruthy();
	comp.handleInput("s");
	comp.handleInput("\r");
	let out = stripTerminalSequences(comp.render(100).join("\n"));
	expect(
		out.includes("成员详情 ·") && out.includes("Token 明细"),
		"Enter on agents should open the member detail popup",
	).toBeTruthy();
	comp.handleInput("\x1b");
	out = stripTerminalSequences(comp.render(100).join("\n"));
	expect(
		!out.includes("Token 明细") && closed === 0,
		"Esc should close the detail popup instead of the window",
	).toBeTruthy();

	comp.handleInput("?");
	out = stripTerminalSequences(comp.render(100).join("\n"));
	expect(out.includes("Cost 成本与效能窗口快捷键"), "? should open help").toBeTruthy();
	comp.handleInput("\x1b");

	comp.handleInput("\t");
	expect(comp.currentTab, `Tab should advance to goals: ${comp.currentTab}`).toBe(
		"goals",
	);
	comp.handleInput("6");
	expect(comp.currentTab, "key 6 should switch to turns").toBe("turns");
	comp.handleInput("\x1b");
	expect(closed, "Esc on the main page should close the window").toBe(1);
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
		"open() should return false outside TUI",
	).toBeTruthy();
});

it("cost view: a snapshot read throw is contained by keys/wheel and render, and retries after repair", () => {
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
						"loadCostReport failed: /home/someone/secret/cost.json read failed",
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
			`should show a readable error reason: ${errText}`,
		).toBeTruthy();
		expect(
			errText.includes("/home/someone/secret/cost.json"),
			"the error row should keep the original message for debugging",
		).toBeTruthy();
		expect(!/\n\s*at\s/.test(errText), "the error row must not include a stack trace").toBeTruthy();

		// In the error state, keyboard selection, Tab page switching and the wheel must never throw.
		comp.handleInput("\r");
		comp.handleInput("\t");
		comp.handleMouse(wheel(1));
		comp.handleInput("\x1b");
		expect(closed, "Esc should still close the window in the error state").toBe(1);

		// After the data is fixed the next render rebuilds the snapshot and returns to the normal screen automatically.
		broken = false;
		const okText = stripTerminalSequences(comp.render(100).join("\n"));
		expect(
			!okText.includes("读取用量数据失败") && okText.includes("Alex"),
			`the normal screen should return after data recovers: ${okText.slice(0, 200)}`,
		).toBeTruthy();

		// Refresh fails after a snapshot exists: never keep the stale dirty flag forever, so a later fix can still auto-retry.
		comp.handleInput("r");
		broken = true;
		const staleText = stripTerminalSequences(comp.render(100).join("\n"));
		expect(
			staleText.includes("读取用量数据失败"),
			"a refresh failure should become a readable error screen instead of keeping stale data",
		).toBeTruthy();
		broken = false;
		const recovered = stripTerminalSequences(comp.render(100).join("\n"));
		expect(
			!recovered.includes("读取用量数据失败"),
			"after repair the dirty flag must keep a retry chance and the next frame should recover automatically",
		).toBeTruthy();
	} finally {
		comp.dispose();
	}
});

it("cost view: error screen retries at 500/1000/2000ms, auto-recovers without input, and clears timers on close", () => {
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
					throw new Error("loadCostReport failed: cost.json read failed");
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
			`initial failure should show the error screen: ${errText.slice(0, 120)}`,
		).toBeTruthy();
		expect(
			frames === 0 && failedReads === 1,
			`the first failure should read once and not render recursively: frames=${frames} reads=${failedReads}`,
		).toBeTruthy();
		expect(
			clock.scheduled.length === 1 && clock.scheduled[0]!.ms === 500,
			`the first retry should be at 500ms: ${JSON.stringify(clock.scheduled)}`,
		).toBeTruthy();

		// 2. Persistent failure: the interval doubles exactly 500 -> 1000 -> 2000 -> 2000 (rate limited); nothing retries before 500ms.
		clock.tick(499);
		expect(frames, `must not retry before 500ms; rendered ${frames} times`).toBe(0);
		clock.tick(1);
		expect(
			frames === 1 &&
				failedReads === 2 &&
				lastText.includes("读取用量数据失败"),
			"500ms should retry once and keep the error screen",
		).toBeTruthy();
		expect(
			clock.scheduled[1]?.ms,
			`the second retry should stretch to 1000ms: ${JSON.stringify(clock.scheduled)}`,
		).toBe(1000);
		clock.tick(1000);
		expect(
			frames === 2 && failedReads === 3,
			`should retry again after 1000ms: frames=${frames}`,
		).toBeTruthy();
		expect(
			clock.scheduled[2]?.ms,
			`the third retry should stretch to 2000ms: ${JSON.stringify(clock.scheduled)}`,
		).toBe(2000);
		clock.tick(2000);
		expect(
			frames === 3 && failedReads === 4,
			`should retry again after 2000ms: frames=${frames}`,
		).toBeTruthy();
		clock.tick(2000);
		expect(
			frames === 4 && failedReads === 5,
			`persistent failure should cap at 2000ms: frames=${frames}`,
		).toBeTruthy();
		expect(
			clock.scheduled[3]?.ms === 2000 && clock.scheduled[4]?.ms === 2000,
			`the interval should stay at 2000ms after the cap: ${JSON.stringify(clock.scheduled)}`,
		).toBeTruthy();

		// 3. Recovery: with no keypress and no event, the next retry brings the screen back to normal by itself.
		broken = false;
		clock.tick(2000);
		expect(frames, `a recovery should retry one more frame: frames=${frames}`).toBe(5);
		expect(
			!lastText.includes("读取用量数据失败") && lastText.includes("Alex"),
			`the normal screen should return after auto-recovery: ${lastText.slice(0, 200)}`,
		).toBeTruthy();

		// 4. Failure again after recovery: the interval restarts at 500ms instead of reusing 2000ms.
		broken = true;
		comp.handleInput("r");
		const refailText = stripTerminalSequences(comp.render(100).join("\n"));
		expect(
			refailText.includes("读取用量数据失败"),
			"a failure after recovery should show the error screen again",
		).toBeTruthy();
		const framesAfterRefail = frames;
		expect(
			clock.scheduled.at(-1)!.ms,
			`a repeated failure should restart at 500ms: ${JSON.stringify(clock.scheduled)}`,
		).toBe(500);
		clock.tick(499);
		expect(frames, `after a repeated failure, no retry before 500ms: frames=${frames}`).toBe(
			framesAfterRefail,
		);
		clock.tick(1);
		expect(
			frames === framesAfterRefail + 1 && clock.scheduled.at(-1)!.ms === 1000,
			`after the 500ms retry the next interval should be 1000ms: frames=${frames}`,
		).toBeTruthy();

		// 5. dispose while an error-state timer is still armed: the handle must be cleared and advancing the clock produces no new frame.
		const pending = clock.scheduled.at(-1)!.handle;
		const framesBeforeDispose = frames;
		comp.dispose();
		expect(
			clock.cleared.includes(pending),
			"dispose should clear the pending error retry timer",
		).toBeTruthy();
		clock.tick(5000);
		expect(
			frames,
			`advancing the clock after dispose should not render: ${frames - framesBeforeDispose} times`,
		).toBe(framesBeforeDispose);
	} finally {
		comp.dispose();
		clock.restore();
	}
});

it("cost view: runOrdonCommand opens openCost by default and --plain falls back to a text report", async () => {
	const { dir, paths } = freshProject("cost-cmd-window");
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Alex", role: "worker", department: "docs" },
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

	const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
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

	await runOrdonCommand("cost", deps);
	await runOrdonCommand("cost detail", deps);
	await runOrdonCommand("cost cache", deps);
	expect(
		openedTabs.length === 3 &&
			openedTabs[0] === "default" &&
			openedTabs[1] === "agents" &&
			openedTabs[2] === "diag",
		`openCost received the wrong tab: ${JSON.stringify(openedTabs)}`,
	).toBeTruthy();
	expect(notices.length, "opening the window should not emit extra notify text").toBe(0);

	await runOrdonCommand("cost --plain", deps);
	expect(
		notices.length === 1 && /Alex\(w1\)\s+1100 tok/.test(notices[0]!),
		`--plain should fall back to the text report: ${notices[0]}`,
	).toBeTruthy();
	runtime.stop();
});

it("cost view: long member names keep columns aligned, the right progress bar intact, and codenames visible", async () => {
	const palette = createPalette(fakeTheme("dark"), false);
	const fittedWho = fitAgentWho(
		{ codename: "{{PERSON_tqxij82t}}", name: "pei", isBoss: false },
		16,
		false,
		"zh",
	);
	expect(
		visibleWidth(fittedWho) <= 16 && fittedWho.endsWith("(pei)"),
		`truncating a long detail codename should keep (pei): ${fittedWho}`,
	).toBeTruthy();
	const fittedLabel = fitAgentLabel(
		{ codename: "{{PERSON_tqxij82t}}", name: "pei", isBoss: false },
		16,
		false,
		"zh",
	);
	expect(
		visibleWidth(fittedLabel) <= 16 && !fittedLabel.includes("(pei)"),
		`list labels should hide the English ID: ${fittedLabel}`,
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
				who: "Glen(gu)",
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
				who: "Hana(hanmu)",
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
					department: "core",
				},
				model: { provider: "magpie", id: "grok-code-fast-1" },
				trigger: { kind: "talk", from: "Glen" },
				action: {
					stopReason: "toolUse",
					textChars: 80,
					thinkingChars: 0,
					toolCalls: [{ name: "talk", argsChars: 120, target: "Hana" }],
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
			expect(lines.length, `long name ${tabObj.key}@${w}x${h} line count should be ${h}`).toBe(
				h,
			);
			for (let r = 0; r < lines.length; r++) {
				expect(
					visibleWidth(lines[r]!),
					`long name ${tabObj.key}@${w}x${h} row ${r} width should be ${w}`,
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
			/\{\{PERSON_tqx[^\s]*\s+11\.1M tok/.test(joined) &&
				!joined.includes("(pei)"),
			`@${width} long codename should truncate without (pei): ${joined}`,
		).toBeTruthy();
		expect(
			/Glen\s+128\.1M tok/.test(joined) && !joined.includes("Glen(gu)"),
			`@${width} must show only Glen's codename: ${joined}`,
		).toBeTruthy();

		const memberLines = plainLines.filter(
			(l) => /[\d.]+[kMB]? tok/.test(l) && (l.includes("▮") || l.includes("▯")),
		);
		expect(
			memberLines.length,
			`@${width} should render all 4 member rows, actual ${memberLines.length}`,
		).toBe(4);

		// Check that each member row's token-proportion bar start column and the tok unit column align across all rows.
		const barStarts = new Set();
		const tokEnds = new Set();
		for (const ml of memberLines) {
			const barMatch = /[▮▯]{6,24}/.exec(ml);
			if (!barMatch) throw new Error(`@${width} member row is missing its token bar: ${ml}`);
			const barStartCol = visibleWidth(ml.slice(0, barMatch.index));
			barStarts.add(barStartCol);
			const tokIdx = ml.indexOf(" tok");
			expect(tokIdx, `member row is missing tok: ${ml}`).not.toBe(-1);
			tokEnds.add(visibleWidth(ml.slice(0, tokIdx)));
		}
		expect(
			barStarts.size,
			`@${width} progress bars on all member rows must share a left edge; actual columns: ${JSON.stringify([...barStarts])}`,
		).toBe(1);
		expect(
			tokEnds.size,
			`@${width} tok unit columns on all member rows must align; actual columns: ${JSON.stringify([...tokEnds])}`,
		).toBe(1);
	}
});

it("cost view: goal-tree tab aggregates subtree duration/tokens/cost by top-level goal, renders popups, and supports --plain", async () => {
	const { renderGoalTreePlain } = costMod;
	expect(parseCostArgs("goals").tab, "goals should select the goal tree tab").toBe(
		"goals",
	);
	expect(parseCostArgs("4").tab, "number 4 should select the goal tree tab").toBe("goals");

	const snap = buildCostSnapshot({
		members: [],
		traces: [],
		metrics: [
			{
				version: 1,
				taskId: "t-l2a",
				member: "w1",
				codename: "Alex",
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
				title: "Segment-lock LRU",
				parentTaskId: "t-l1",
				rootTaskId: "t-root",
			},
			{
				version: 1,
				taskId: "t-l1",
				member: "m1",
				codename: "Lin",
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
				title: "Cache layer split coordination",
				parentTaskId: "t-root",
				rootTaskId: "t-root",
			},
		],
		tasks: [
			{
				taskId: "t-root",
				assigner: "user",
				assignerLabel: "user",
				target: "boss",
				targetLabel: "boss",
				department: "",
				state: "active",
				title: "Cache refactor",
				rootTaskId: "t-root",
				text: "Complete repo-wide cache refactor",
				createdAt: 1_000,
			},
			{
				taskId: "t-l2b",
				assigner: "m1",
				assignerLabel: "Lin",
				target: "w2",
				targetLabel: "Ming",
				department: "eng",
				state: "active",
				title: "Add metrics",
				parentTaskId: "t-l1",
				rootTaskId: "t-root",
				text: "Write metrics",
				createdAt: 3_000,
			},
		],
		taskHistory: [
			{
				version: 1,
				taskId: "t-l2a",
				assigner: "m1",
				assignerLabel: "Lin",
				target: "w1",
				targetLabel: "Alex",
				department: "eng",
				title: "Segment-lock LRU",
				parentTaskId: "t-l1",
				rootTaskId: "t-root",
				text: "Segment-lock LRU eviction",
				outcome: "done",
				createdAt: 2_000,
				finishedAt: 12_000,
				durationMs: 10_000,
				closedBy: "m1",
				closedByLabel: "Lin",
				summary: "All unit tests green",
			},
		],
	});

	expect(
		snap.goalRootCount === 1 && snap.goalRows.length === 4,
		`should aggregate 1 root goal with 4 nodes, actual root=${snap.goalRootCount} rows=${snap.goalRows.length}`,
	).toBeTruthy();
	const rootRow = snap.goalRows[0];
	if (!rootRow)
		throw new Error(`should produce a root goal row, actual ${JSON.stringify(snap.goalRows)}`);
	expect(
		rootRow.taskId === "t-root" &&
			rootRow.isLive === true &&
			rootRow.treeTasks === 4 &&
			rootRow.treeDone === 2 &&
			rootRow.treeLive === 2 &&
			rootRow.treeTokens === 5000 &&
			Math.abs(rootRow.treeCost - 0.06) < 1e-6,
		`root goal subtree aggregation is wrong: ${JSON.stringify(rootRow)}`,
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
			`goals@${w}x${h} size should align exactly`,
		).toBeTruthy();
		const plain = lines.map((l) => stripTerminalSequences(l)).join("\n");
		expect(
			plain.includes("Cache refactor") &&
				plain.includes("Segment-lock LRU") &&
				plain.includes("[在途]"),
			`goal tree tab should show the root goal, child task, and in-flight mark: \n${plain}`,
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
			`Enter on the goal tree should show whole-subtree stats: \n${modalPlain}`,
		).toBeTruthy();
	}

	const plainReport = renderGoalTreePlain(snap.goalRows, "zh").join("\n");
	expect(
		plainReport.includes("按大目标汇总（任务树）") &&
			plainReport.includes("Cache refactor") &&
			plainReport.includes("共 4 项（完工 2/在途 2）"),
		`--plain goal tree text output is incomplete: \n${plainReport}`,
	).toBeTruthy();
});

it("cost view: wide screens no longer hard-truncate long goal-tree titles, member-table model names, or overview model labels", () => {
	const palette = createPalette(fakeTheme("dark"), false);
	const longGoal = "Independently review rack-route boundaries and retry policy at HEAD dc3a500";
	const longModel = "anthropic/claude-sonnet-4-5-20250929";
	const snap = buildCostSnapshot({
		members: [
			{
				who: "Alex(w1)",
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
				targetLabel: "Alex",
				department: "fix",
				text: longGoal,
				outcome: "done",
				createdAt: 1_000,
				finishedAt: 10_000,
				durationMs: 9_000,
				closedBy: "boss",
				closedByLabel: "boss",
				summary: "Review complete",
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
		goalsPlain.includes(`${longGoal} (Alex)`),
		`goals@140 should show the full long goal without a title: \n${goalsPlain}`,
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
		agentsPlain.includes("claude-sonnet-4-5-20250929"),
		`agents@140 should show the full short model name instead of hard-cutting at 18 columns: \n${agentsPlain}`,
	).toBeTruthy();

	const overviewPlain = renderCostView(
		snap,
		{
			tab: "overview",
			sortKey: "total",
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
		/Alex\s+50\.0k tok/.test(overviewPlain),
		`overview@150 should show unified compact token ranking: \n${overviewPlain}`,
	).toBeTruthy();
});

it("cost view: scrolling past the list/detail bottom then one reverse pageUp takes effect immediately", () => {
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
			codename: "Alex",
			role: "worker",
			department: "fix",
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
	const firstDiagLine = (text: string): string => {
		const lines = text.split("\n").filter((l) => l.startsWith("│ ") && l.trim().length > 4);
		expect(lines.length, `diag tab should render scrollable lines: \n${text.slice(0, 200)}`).toBeGreaterThan(0);
		return lines[0]!;
	};
	try {
		comp.handleInput("5");
		const topAtStart = firstDiagLine(plainText());
		expect(
			topAtStart.includes("缓存健康与压缩开销"),
			`the diag tab top should start with the first section header: ${topAtStart}`,
		).toBe(true);
		// Scroll to the bottom the render confirmed first (that frame hands the bound to the input side).
		for (let i = 0; i < 20; i++) comp.handleInput("\x1b[6~");
		const topAtBottom = firstDiagLine(plainText());
		expect(topAtBottom, "scrolling down should move past the top section").not.toBe(topAtStart);
		// Critical path: from the rendered bottom, press PageDown then PageUp without a render in between.
		for (let i = 0; i < 3; i++) comp.handleInput("\x1b[6~");
		comp.handleInput("\x1b[5~");
		const topAfterUp = firstDiagLine(plainText());
		expect(
			topAfterUp,
			`press PgDn then PgUp before a merged repaint; the last frame should move up: still at ${topAfterUp} (bottom ${topAtBottom})`,
		).not.toBe(topAtBottom);

		// Mouse wheel and keys share the same clamping path.
		for (let i = 0; i < 40; i++) comp.handleMouse(wheel(1));
		const wheelBottom = firstDiagLine(plainText());
		comp.handleMouse(wheel(1));
		comp.handleMouse(wheel(-1));
		const wheelAfterUp = firstDiagLine(plainText());
		expect(
			wheelAfterUp,
			`after wheel-to-bottom, one more down then one up; the last frame should move up: still at ${wheelAfterUp} (bottom ${wheelBottom})`,
		).not.toBe(wheelBottom);

		// The turn detail popup gets the same reverse-step check with no render in between.
		comp.handleInput("6");
		plainText();
		comp.handleInput("\r");
		const opened = plainText();
		expect(
			opened.includes("回合详情"),
			`Enter on turns should open turn detail: ${opened.slice(0, 200)}`,
		).toBeTruthy();
		for (let i = 0; i < 10; i++) comp.handleInput("\x1b[6~");
		const detailAtBottom = plainText();
		for (let i = 0; i < 3; i++) comp.handleInput("\x1b[6~");
		comp.handleInput("\x1b[5~");
		const detailAfterUp = plainText();
		expect(
			detailAfterUp,
			"after detail scroll-to-bottom, PgDn then PgUp should move the last frame up",
		).not.toBe(detailAtBottom);

		// An empty-state frame must zero the diag/team page input bound instead of inheriting the previous page's leftover bound.
		const palette = createPalette(fakeTheme("dark"), false);
		const emptySnap = buildCostSnapshot({
			members: [],
			metrics: [],
			traces: [],
		});
		const emptyDiagState: CostViewState = {
			tab: "diag",
			sortKey: "total",
			cursor: 0,
			scroll: 9,
			detailScroll: 0,
			scrollLimit: 999,
			showHelp: false,
		};
		renderCostView(emptySnap, emptyDiagState, 100, 24, palette, undefined, "zh");
		expect(
			emptyDiagState.scrollLimit,
			`the diag tab limit should reset to zero without traces: ${emptyDiagState.scrollLimit}`,
		).toBe(0);
		const emptyTeamState: CostViewState = {
			tab: "team",
			sortKey: "total",
			cursor: 0,
			scroll: 9,
			detailScroll: 0,
			scrollLimit: 999,
			showHelp: false,
		};
		renderCostView(emptySnap, emptyTeamState, 100, 24, palette, undefined, "zh");
		expect(
			emptyTeamState.scrollLimit,
			`the team tab limit should reset to zero without timeline: ${emptyTeamState.scrollLimit}`,
		).toBe(0);
	} finally {
		comp.dispose();
	}
});

it("cost view: after a live list shrink, Enter opens the detail for the current highlighted valid row", () => {
	const baseTs = 1_760_000_000_000;
	const turn = (ts: number): TokenTraceRecord => ({
		version: 1,
		kind: "turn",
		ts,
		agent: { name: "boss", codename: "Front desk", role: "boss", department: "" },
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
		codename: "Alex",
		role: "worker",
		department: "fix",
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
			{ who: "A(a1)", name: "a1", role: "worker", tokens: 100, cost: 0.3 },
			{ who: "B(a2)", name: "a2", role: "worker", tokens: 100, cost: 0.2 },
			{ who: "C(a3)", name: "a3", role: "worker", tokens: 100, cost: 0.1 },
		],
		metrics: [
			metric("t-root", "Root goal", 0.03),
			metric("t-c1", "Child one", 0.02),
			metric("t-c2", "Child two", 0.01),
		],
		tasks: [
			{
				taskId: "t-root",
				assigner: "user",
				assignerLabel: "user",
				target: "boss",
				targetLabel: "boss",
				department: "",
				state: "active",
				title: "Root goal",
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
		comp.handleInput("3");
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
			twoRowDetail.includes("成员详情 · A(a1)"),
			`after shrinking to two rows, the first Up should select the previous row and Enter open it: ${twoRowDetail.slice(0, 200)}`,
		).toBeTruthy();
		comp.handleInput("\x1b");

		// Shrink to a single row: the old end cursor is clamped to the only legal row and Enter opens boss.
		comp.handleInput("\x1b[6~");
		plainText();
		input.members = [];
		notifyChange();
		expect(
			plainText().includes("成员明细与效能"),
			"the members page should redraw with the shortened list",
		).toBeTruthy();
		comp.handleInput("\r");
		const agentDetail = plainText();
		expect(
			agentDetail.includes("成员详情 · boss(前台)"),
			`Enter should open boss detail for the current highlighted row: ${agentDetail.slice(0, 200)}`,
		).toBeTruthy();
		comp.handleInput("\x1b");

		// Turn list: cursor left on item 3 while the list shrinks to just the newest one.
		comp.handleInput("6");
		plainText();
		comp.handleInput("\x1b[6~");
		plainText();
		input.traces = [turn(baseTs + 3)];
		notifyChange();
		plainText();
		comp.handleInput("\r");
		expect(
			plainText().includes("回合详情"),
			"after the turns list shrinks, Enter should open the current highlighted turn",
		).toBeTruthy();
		comp.handleInput("\x1b");

		// Goal tree: cursor left on row 3 while the tree shrinks to only the root goal.
		comp.handleInput("4");
		plainText();
		comp.handleInput("\x1b[6~");
		plainText();
		input.metrics = [metric("t-root", "Root goal", 0.03)];
		notifyChange();
		plainText();
		comp.handleInput("\r");
		const goalDetail = plainText();
		expect(
			goalDetail.includes("目标任务详情 · Root goal"),
			`after the goal tree shrinks, Enter should open the current highlighted root goal: ${goalDetail.slice(0, 200)}`,
		).toBeTruthy();
	} finally {
		comp.dispose();
	}
});

it("cost view: a live refresh removing the detail target closes the popup and restores keys; an existing target keeps the detail", () => {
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
		opened.includes("成员详情 · Alex(w1)"),
		`Enter should open Alex detail: ${opened.slice(0, 200)}`,
	).toBeTruthy();

	// A live refresh removes the detail target (including its historical metrics row): press keys without repainting first and the keyboard must already be restored.
	input.members = input.members.filter((m) => m.name !== "w1");
	input.metrics = input.metrics.filter((m) => m.member !== "w1");
	onChange();
	comp.handleInput("6");
	expect(
		comp.currentTab,
		`after the detail target disappears, key 6 should switch to turns; actual ${comp.currentTab}`,
	).toBe("turns");
	const turnsPlain = plainText();
	expect(
		!turnsPlain.includes("成员详情 · ") && turnsPlain.includes("回合流水"),
		`after the target disappears no detail popup should be drawn and the turns tab should be active: \n${turnsPlain}`,
	).toBeTruthy();
	expect(closed, "switching tabs should not close the window").toBe(0);

	// Refresh while the target still exists: the detail is kept and scroll / Esc behave as usual.
	comp.handleInput("3");
	plainText();
	comp.handleInput("\r");
	const keeper = plainText();
	expect(
		keeper.includes("成员详情 · Sam(r1)"),
		`Enter should open Sam detail: ${keeper.slice(0, 200)}`,
	).toBeTruthy();
	input.now = (input.now ?? 0) + 1;
	onChange();
	const afterRefresh = plainText();
	expect(
		afterRefresh.includes("成员详情 · Sam(r1)"),
		`an existing target should keep its detail after refresh: ${afterRefresh.slice(0, 200)}`,
	).toBeTruthy();
	comp.handleInput("\x1b[A");
	const afterScroll = plainText();
	expect(
		afterScroll.includes("成员详情 · Sam(r1)"),
		"detail scrolling should work while the target exists",
	).toBeTruthy();
	comp.handleInput("\x1b");
	const closedDetail = plainText();
	expect(
		!closedDetail.includes("成员详情 · "),
		`Esc should close the detail: ${closedDetail.slice(0, 200)}`,
	).toBeTruthy();
	expect(closed, "detail interaction should not close the window").toBe(0);

	// Turn detail matches on turnRecordKey; after the target is removed the number keys recover immediately too.
	comp.handleInput("6");
	input.traces = [
		{
			version: 1,
			kind: "turn",
			ts: 5_000,
			agent: {
				name: "w1",
				codename: "Alex",
				role: "worker",
				department: "core",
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
		turnOpened.includes("回合详情 · Alex(w1)"),
		`Enter should open turn detail: ${turnOpened.slice(0, 200)}`,
	).toBeTruthy();
	input.traces = [];
	onChange();
	comp.handleInput("1");
	expect(
		comp.currentTab,
		`after the turn detail target disappears, key 1 should switch to overview; actual ${comp.currentTab}`,
	).toBe("overview");
	const overviewPlain = plainText();
	expect(
		!overviewPlain.includes("回合详情 · "),
		`after the turn target disappears no detail popup should be drawn: \n${overviewPlain}`,
	).toBeTruthy();
});

it("cost view: six-tab UI copy is all English in the default en locale (zh literals tested separately)", () => {
	const palette = createPalette(fakeTheme("dark"), false);
	const snap = buildCostSnapshot(makeRichSnapshotInput());
	const zhUiTokens = [
		"Token 排行",
		"成员明细",
		"团队状态泳道",
		"效能要点",
		"暂无",
		"排序",
		"切页",
		"回合详情",
		"目标任务详情",
		"按大目标归因",
		"高频工具",
		"缓存健康",
		"唤醒来源",
		"关闭窗口",
	];
	const en = (tab: string, showHelp = false, w = 140, h = 32): string =>
		renderCostView(
			snap,
			{ tab: tab as CostViewState["tab"], sortKey: "total", cursor: 0, scroll: 0, detailScroll: 0, showHelp },
			w,
			h,
			palette,
		)
			.map((l) => stripTerminalSequences(l))
			.join("\n");
	expect(
		en("overview").includes("boss(front desk)"),
		`en overview should show boss(front desk): \n${en("overview").slice(0, 120)}`,
	).toBeTruthy();
	for (const tabObj of COST_TABS) {
		const plain = en(tabObj.key);
		for (const token of zhUiTokens) {
			expect(plain.includes(token), `en ${tabObj.key} must not retain zh UI copy \`${token}\``).toBe(false);
		}
		expect(plain.includes(pickCostTabLabelForTest(tabObj.key)), `en ${tabObj.key} should show the English tab label`).toBeTruthy();
	}
	const helpPlain = en("overview", true, 130, 40);
	expect(helpPlain.includes("Cost & efficiency window shortcuts"), `en help popup title: \n${helpPlain.slice(0, 200)}`).toBeTruthy();
	for (const token of zhUiTokens) {
		expect(helpPlain.includes(token), `en help dialog must not retain zh UI copy \`${token}\``).toBe(false);
	}
});

it("cost view: the overview footer presents --plain as a post-exit command, never as an in-window hotkey (en/zh)", () => {
	const palette = createPalette(fakeTheme("dark"), false);
	const snap = buildCostSnapshot(makeRichSnapshotInput());
	const overviewFooter = (lang: "en" | "zh"): string => {
		const lines = renderCostView(
			snap,
			{ tab: "overview", sortKey: "total", cursor: 0, scroll: 0, detailScroll: 0, showHelp: false },
			140,
			32,
			palette,
			undefined,
			lang,
		).map((l) => stripTerminalSequences(l));
		return lines[lines.length - 1] ?? "";
	};
	const enFooter = overviewFooter("en");
	const zhFooter = overviewFooter("zh");
	// Red before the fix: `[--plain]` sat among `[1-6/Tab]`/`[r]`/`[q/Esc]` as if pressing it inside the window worked.
	expect(enFooter.includes("[--plain]"), `en footer must not draw --plain as a hotkey: ${enFooter}`).toBe(false);
	expect(zhFooter.includes("[--plain]"), `zh footer must not draw --plain as a hotkey: ${zhFooter}`).toBe(false);
	expect(
		enFooter.includes("after exit run: /ordon cost --plain"),
		`en footer must say --plain is a post-exit command: ${enFooter}`,
	).toBe(true);
	expect(
		zhFooter.includes("退出后运行: /ordon cost --plain"),
		`zh footer must say --plain is a post-exit command: ${zhFooter}`,
	).toBe(true);
});

/** en tab names (asserted by key, so the concrete language implementation of `COST_TABS.label` does not matter). */
function pickCostTabLabelForTest(key: string): string {
	const labels: Record<string, string> = {
		overview: "Overview",
		team: "Efficiency",
		agents: "Members",
		goals: "Goal tree",
		diag: "Diagnostics",
		turns: "Turns",
	};
	return labels[key] ?? "";
}

it("cost view: error screen title and reason follow the locale (en default / zh literals preserved)", () => {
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
		`en error screen should be English: [${enText.replace(/\s+/g, " ").slice(0, 400)}]`,
	).toBeTruthy();
	const zhText = renderError("zh");
	expect(
		zhText.includes("ordon 成本窗口读取用量数据失败 · 按 q 关闭") &&
			zhText.includes("原因:") &&
			zhText.includes("loadCostReport failed"),
		`zh error screen should keep the exact wording: [${zhText.replace(/\s+/g, " ").slice(0, 400)}]`,
	).toBeTruthy();
});

it("cost view: triggerLabel is bilingual for all kinds (en has zero CJK, zh keeps pre-migration text)", () => {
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

	// Read the label back out of the turn detail page: en renders `trigger: <label>    error: <yes|no>`,
	// while zh uses its localized trigger/error labels.
	const segment = (lang: "en" | "zh", index: number): string => {
		const record = snap.recentTurns.find((r) => r.ts === baseTs + index * 1000);
		expect(record, `missing trace at index ${index}`).toBeTruthy();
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
		const triggerRe = lang === "zh" ? /触发:\s*(.*?)\s{2,}报错:/ : /trigger:\s*(.*?)\s{2,}error:/;
		const hit = text.match(triggerRe);
		expect(hit, `${lang} turn detail is missing the trigger line: ${text.replace(/\s+/g, " ").slice(0, 200)}`).toBeTruthy();
		return hit![1]!;
	};

	for (let i = 0; i < triggers.length; i++) {
		const en = segment("en", i);
		const zh = segment("zh", i);
		expect(
			!/[\u4e00-\u9fff]/.test(en),
			`en triggerLabel(${triggers[i]!.kind}) leaked Chinese: [${en}]`,
		).toBeTruthy();
		expect(en, `en triggerLabel(${triggers[i]!.kind}) verbatim: ${en}`).toBe(expectedEn[i]!);
		expect(zh, `zh triggerLabel(${triggers[i]!.kind}) verbatim: ${zh}`).toBe(expectedZh[i]!);
	}
});

it("cost view: team efficiency tab, token-first ranking and plain activity report stay clean and bilingual across widths", () => {
	const t0 = 1_760_000_000_000;
	const gap = 20 * 60 * 1000;
	const snap = buildCostSnapshot({
		now: t0 + gap + 30_000,
		boss: {
			usage: { input: 200, output: 100, cacheRead: 1700, cacheWrite: 0, total: 2000 },
			cost: 5.0,
		},
		members: [
			{
				who: "Lin(w1)",
				name: "w1",
				role: "worker",
				hiredAt: t0,
				tokens: 15_000,
				cost: 0.05,
				usage: { input: 1000, output: 500, cacheRead: 13_500, cacheWrite: 0, total: 15_000 },
				model: "magpie/opendesign/deepseek-v4",
			},
			{
				who: "Yu(w2)",
				name: "w2",
				role: "reviewer",
				hiredAt: t0,
				tokens: 0,
				cost: 0,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				model: "magpie/opendesign/deepseek-v4",
			},
		],
		metrics: [
			{
				version: 1,
				taskId: "t-eff-1",
				member: "w1",
				codename: "Lin",
				role: "worker",
				department: "",
				status: "done",
				startedAt: t0 + 2_000,
				finishedAt: t0 + 45_000,
				durationMs: 43_000,
				usage: { input: 1000, output: 500, cacheRead: 13_500, cacheWrite: 0, total: 15_000 },
				cost: 0.05,
				worktree: false,
				retries: 0,
				round: 1,
			},
		],
		taskHistory: [
			{
				version: 1,
				taskId: "t-eff-1",
				assigner: "boss",
				assignerLabel: "boss",
				target: "w1",
				targetLabel: "Lin",
				department: "",
				text: "audit cost view",
				outcome: "done",
				createdAt: t0 + 2_000,
				finishedAt: t0 + 45_000,
				durationMs: 43_000,
				closedBy: "boss",
				closedByLabel: "boss",
			},
		],
		traces: [
			{
				version: 1,
				kind: "turn",
				ts: t0 + 5_000,
				agent: { name: "boss", codename: "boss", role: "boss", department: "" },
				model: { provider: "magpie", id: "expensive-boss" },
				trigger: { kind: "user" },
				action: { stopReason: "toolUse", textChars: 30, thinkingChars: 0, toolCalls: [{ name: "wait", argsChars: 2 }] },
				usage: { input: 100, cacheRead: 900, cacheWrite: 0, output: 50, total: 1050, cost: 2.5 },
				compression: { kind: "none" },
				durationMs: 5_000,
			},
			{
				version: 1,
				kind: "turn",
				ts: t0 + 20_000,
				taskId: "t-eff-1",
				agent: { name: "w1", codename: "Lin", role: "worker", department: "" },
				model: { provider: "magpie", id: "deepseek-v4" },
				trigger: { kind: "task_assign", from: "boss" },
				action: { stopReason: "toolUse", textChars: 100, thinkingChars: 0, toolCalls: [{ name: "deliver", argsChars: 80 }] },
				usage: { input: 1000, cacheRead: 13_500, cacheWrite: 0, output: 500, total: 15_000, cost: 0.05 },
				compression: { kind: "none" },
				durationMs: 15_000,
			},
			{
				version: 1,
				kind: "turn",
				ts: t0 + 45_000 + gap + 5_000,
				agent: { name: "boss", codename: "boss", role: "boss", department: "" },
				model: { provider: "magpie", id: "expensive-boss" },
				trigger: { kind: "report", from: "w1" },
				action: { stopReason: "stop", textChars: 40, thinkingChars: 0, toolCalls: [] },
				usage: { input: 100, cacheRead: 800, cacheWrite: 0, output: 50, total: 950, cost: 2.5 },
				compression: { kind: "none" },
				durationMs: 5_000,
			},
		],
	});

	// Token-first ordering puts w1 (15k tok, $0.05) ahead of expensive boss (2k tok, $5.00).
	expect(snap.agents[0]?.name).toBe("w1");
	expect(snap.activity.trimmedGaps).toHaveLength(1);

	const palette = createPalette(fakeTheme("dark"), false);
	for (const lang of ["en", "zh"] as const) {
		for (const [w, h] of [[60, 18], [100, 28], [140, 36]] as const) {
			const lines = renderCostView(
				snap,
				{ tab: "team", sortKey: "total", cursor: 0, scroll: 0, detailScroll: 0, showHelp: false },
				w,
				h,
				palette,
				undefined,
				lang,
			);
			expect(lines.length).toBe(h);
			for (const l of lines) expect(visibleWidth(l)).toBe(w);
			const plain = stripTerminalSequences(lines.join("\n"));
			if (lang === "en") {
				expect(/[\u4e00-\u9fff]/.test(plain), `en team@${w}x${h} leaked CJK: ${plain}`).toBe(false);
			}
			expect(plain.includes("Lin") && !plain.includes("Lin(w1)"), `team@${w}x${h} should hide English ID`).toBe(true);
		}
	}

	const plainEn = costMod.renderActivityPlain(snap.activity, "en").join("\n");
	expect(plainEn).toContain("Team efficiency:");
	expect(plainEn).toContain("Staff utilization (2):");
	expect(/[\u4e00-\u9fff]/.test(plainEn)).toBe(false);

	const plainZh = costMod.renderActivityPlain(snap.activity, "zh").join("\n");
	expect(plainZh).toContain("团队效能：");
	expect(plainZh).toContain("下属利用率（2 人）");
});

it("cost view: goal task detail modal auto-wraps long lines and displays full task text and full deliverable result without truncation", () => {
	const longBodyLines = Array.from({ length: 16 }, (_, i) =>
		`Paragraph #${i + 1}: verify end-to-end cache invalidation across isolated worktree merges and confirm zero dropped findings in downstream audit step ${i + 1}.`,
	);
	const longDeliverableLines = [
		"# Deliverable: t-goal-wrap (v2)",
		"",
		"## Summary",
		"Fixed the lock contention bug and verified every single edge case across all 16 regression suites with zero regressions remaining at the tail marker END_OF_DELIVERABLE_LINE.",
		"",
		"## Verification",
		...Array.from({ length: 14 }, (_, i) => `- check-${i + 1}: passed (tail-marker-${i + 1})`),
	];

	const snap = buildCostSnapshot({
		members: [],
		metrics: [],
		traces: [],
		taskHistory: [
			{
				version: 1,
				taskId: "t-goal-wrap",
				assigner: "boss",
				assignerLabel: "boss",
				target: "w1",
				targetLabel: "Lin",
				department: "",
				title: "Fix lock contention",
				text: longBodyLines.join("\n"),
				outcome: "done",
				createdAt: 1_000,
				finishedAt: 5_000,
				durationMs: 4_000,
				closedBy: "boss",
				closedByLabel: "boss",
				reportPath: "/tmp/nonexistent-report.md",
				deliverablePath: "/tmp/nonexistent-deliverable.v2.md",
				deliverableVersion: 2,
				summary: "Short fallback summary",
			},
		],
	});

	expect(snap.goalRows[0]?.deliverablePath).toBe("/tmp/nonexistent-deliverable.v2.md");
	expect(snap.goalRows[0]?.deliverableVersion).toBe(2);

	const palette = createPalette(fakeTheme("dark"), false);
	const deliverable = {
		path: "/tmp/nonexistent-deliverable.v2.md",
		displayPath: ".pi/ordon/teams/default/members/worker-Lin-w1/deliverables/t-goal-wrap.v2.md",
		version: 2,
		versions: [1, 2],
		isDeliverable: true,
		lines: longDeliverableLines,
	};

	// Narrow width (72 cols) + tall height so we can check wrapping on page 0 and scroll all the way to the bottom.
	const stateTop: CostViewState = {
		tab: "goals",
		sortKey: "total",
		cursor: 0,
		scroll: 0,
		detailKind: "goal",
		detailId: "t-goal-wrap",
		detailScroll: 0,
		showHelp: false,
	};
	const topRendered = renderCostView(snap, stateTop, 72, 24, palette, undefined, "zh", deliverable);
	expect(topRendered.length).toBe(24);
	for (const l of topRendered) expect(visibleWidth(l)).toBe(72);
	const maxScroll = stateTop.detailScrollLimit ?? 0;
	expect(maxScroll, "wrapped full goal text + deliverable must exceed one viewport and be scrollable").toBeGreaterThan(20);

	// Walk through the scrolled modal and verify zero truncated lines: both line #16 of Task text and the final deliverable line appear in full.
	const collected: string[] = [];
	for (let offset = 0; offset <= maxScroll; offset += 12) {
		const s: CostViewState = { ...stateTop, detailScroll: offset };
		collected.push(stripTerminalSequences(renderCostView(snap, s, 72, 24, palette, undefined, "zh", deliverable).join("\n")));
	}
	const sBottom: CostViewState = { ...stateTop, detailScroll: maxScroll };
	collected.push(stripTerminalSequences(renderCostView(snap, sBottom, 72, 24, palette, undefined, "zh", deliverable).join("\n")));
	const fullText = collected.join("\n");

	expect(fullText).toContain("Paragraph #16:");
	expect(fullText).toContain("step 16.");
	expect(fullText).toContain("交付成果 v2 [v1,v2]");
	expect(fullText).toContain("END_OF_DELIVERABLE_LINE");
	expect(fullText).toContain("tail-marker-14");
});

it("cost view: diag idle duration does not round 59_600ms up to 60s", () => {
	const input = makeRichSnapshotInput();
	const traces = (input.traces ?? []).map((trace) =>
		trace.agent?.name === "r1" && trace.cache ? { ...trace, cache: { ...trace.cache, idleMs: 59_600 } } : trace,
	);
	const snap = buildCostSnapshot({ ...input, traces });
	const state: CostViewState = {
		tab: "diag",
		sortKey: "cost",
		cursor: 0,
		scroll: 0,
		detailScroll: 0,
		showHelp: false,
	};
	const text = stripTerminalSequences(
		renderCostView(snap, state, 120, 40, createPalette(fakeTheme("dark"), false), undefined, "en").join("\n"),
	);
	expect(text.includes("idle 59.6s"), `diag should format idleMs=59_600 as 59.6s, actual:\n${text}`).toBeTruthy();
	expect(text.includes("idle 60s"), "diag must not render the 60s boundary artifact").toBeFalsy();
});

it("cost view: wide grapheme clusters (width-3/4) keep every row exactly w columns on all six tabs", () => {
	const input = makeRichSnapshotInput();
	const W3 = "क्षा";
	const W4 = "कााा";
	const wideInput: CostSnapshotInput = {
		...input,
		members: (input.members ?? []).map((m, i) =>
			i === 0 ? { ...m, who: `Alex ${W3}(w1)`, name: `w1${W4}` } : { ...m, who: `${m.who} ${W3}` },
		),
		metrics: (input.metrics ?? []).map((m, i) =>
			i === 0 ? { ...m, codename: `Alex ${W3}`, department: `core ${W4}` } : m,
		),
	};
	const snap = buildCostSnapshot(wideInput);
	const palette = createPalette(fakeTheme("dark"), false);
	for (const [w, h] of [
		[80, 24],
		[120, 35],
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
			expect(lines.length, `${tabObj.key}@${w}x${h} line count should be ${h}, actual ${lines.length}`).toBe(h);
			for (let row = 0; row < lines.length; row++) {
				const vw = visibleWidth(lines[row]!);
				expect(
					vw,
					`${tabObj.key}@${w}x${h} row ${row} width should be ${w}, actual ${vw}: ${JSON.stringify(stripTerminalSequences(lines[row]!))}`,
				).toBe(w);
			}
		}
	}
});

it("cost view: computes objective per-workflow time breakdown, per-member execution facts, and team ops counters across TUI & plain output", () => {
	const t0 = 1_700_000_000_000;
	const opsCounters = {
		...emptyOpsCounters(),
		notificationsEmitted: 14,
		notificationsDelivered: 10,
		notificationsSuppressed: 4,
		worktreeSyncs: 3,
		integrationConflicts: 2,
		snapshotsCreated: 5,
		snapshotsCleaned: 4,
		verificationsExpired: 2,
		updatedAt: t0 + 120_000,
	};

	const snap = buildCostSnapshot({
		now: t0 + 20 * 60_000,
		members: [
			{
				who: "Ada(w1)",
				name: "w1",
				role: "worker",
				department: "eng",
				tokens: 50_000,
				cost: 0.25,
				usage: { input: 20_000, cacheRead: 25_000, cacheWrite: 0, output: 5_000, total: 50_000 },
			},
		],
		metrics: [
			{
				version: 1,
				taskId: "t-wf-step1",
				member: "w1",
				codename: "Ada",
				role: "worker",
				department: "eng",
				status: "done",
				worktree: false,
				retries: 0,
				durationMs: 10 * 60_000,
				usage: { input: 20_000, cacheRead: 25_000, cacheWrite: 0, output: 5_000, total: 50_000 },
				cost: 0.25,
				startedAt: t0 + 2 * 60_000,
				finishedAt: t0 + 12 * 60_000,
			},
		],
		taskHistory: [
			{
				version: 1,
				taskId: "t-wf-step1",
				assigner: "boss",
				assignerLabel: "boss",
				target: "w1",
				targetLabel: "Ada",
				targetRole: "worker",
				department: "eng",
				outcome: "done",
				text: "Implement step 1",
				createdAt: t0,
				startedAt: t0 + 2 * 60_000,
				finishedAt: t0 + 12 * 60_000,
				durationMs: 10 * 60_000,
				closedBy: "boss",
				closedByLabel: "boss",
				reworkCount: 2,
				deliverableVersion: 3,
			},
			{
				version: 1,
				taskId: "t-wf-step2",
				assigner: "boss",
				assignerLabel: "boss",
				target: "w1",
				targetLabel: "Ada",
				targetRole: "worker",
				department: "eng",
				outcome: "done",
				text: "Implement step 2",
				dependsOn: [{ taskId: "t-wf-step1", condition: "delivered" }],
				createdAt: t0 + 12 * 60_000,
				dependenciesSatisfiedAt: t0 + 13 * 60_000,
				startedAt: t0 + 13 * 60_000,
				finishedAt: t0 + 16 * 60_000,
				durationMs: 3 * 60_000,
				closedBy: "boss",
				closedByLabel: "boss",
			},
		],
		workflowHistory: [
			{
				version: 3,
				id: "wf-main",
				name: "Release pipeline",
				owner: "boss",
				ownerDepartment: "",
				contributors: ["w1"],
				status: "completed",
				round: 3,
				reworkCount: 2,
				nodeCount: 2,
				edgeCount: 1,
				createdAt: t0,
				enteredSettlementAt: t0 + 16 * 60_000,
				finishedAt: t0 + 20 * 60_000,
				nodeSummary: [
					{ id: "a", kind: "agent", state: "done", taskId: "t-wf-step1", activations: 1 },
					{ id: "b", kind: "agent", state: "done", taskId: "t-wf-step2", activations: 1 },
				],
			},
		],
		traces: [
			{
				version: 1,
				ts: t0 + 6 * 60_000,
				kind: "turn",
				agent: { name: "w1", codename: "Ada", role: "worker", department: "eng" },
				taskId: "t-wf-step1",
				durationMs: 4 * 60_000,
				trigger: { kind: "task_assign" },
				action: {
					textChars: 120,
					thinkingChars: 0,
					toolCalls: [
						{ name: "read", argsChars: 20 },
						{ name: "bash", argsChars: 40 },
					],
				},
				compression: { kind: "none" },
				usage: { input: 10_000, cacheRead: 10_000, cacheWrite: 0, cacheWrite1h: 0, output: 2_000, reasoning: 0, total: 22_000, cost: 0.11 },
			},
			{
				version: 1,
				ts: t0 + 12 * 60_000,
				kind: "turn",
				agent: { name: "w1", codename: "Ada", role: "worker", department: "eng" },
				taskId: "t-wf-step1",
				durationMs: 4 * 60_000,
				trigger: { kind: "tool_result" },
				action: {
					textChars: 80,
					thinkingChars: 0,
					toolCalls: [{ name: "deliver", argsChars: 30 }],
				},
				compression: { kind: "pi_compact" },
				usage: { input: 10_000, cacheRead: 15_000, cacheWrite: 0, cacheWrite1h: 0, output: 3_000, reasoning: 0, total: 28_000, cost: 0.14 },
			},
		],
		profiles: {
			"w1#1": {
				name: "w1",
				generation: 1,
				doneCount: 2,
				firstPassCount: 1,
				reworkCount: 3,
				modules: {},
				recentTasks: [],
				updatedAt: t0 + 20 * 60_000,
				explorerStats: {
					independentCount: 0,
					confirmedFindingsCount: 0,
					highPriorityFirstCount: 0,
					uniqueFindingsCount: 0,
					crossConfirmedCount: 0,
					reproVerifiedCount: 0,
					reproTotalCount: 0,
					adoptedCount: 0,
					resetCount: 2,
				},
			},
		},
		opsCounters,
	});

	// 1) Workflow time breakdown
	const wf = snap.scheduling.orchestration?.workflows.find((w) => w.wfId === "wf-main")!;
	expect(wf).toBeDefined();
	expect(wf.queueMs).toBe(2 * 60_000);
	expect(wf.upstreamWaitMs).toBe(1 * 60_000);
	expect(wf.llmMs).toBe(8 * 60_000);
	expect(wf.toolMs).toBe(2 * 60_000);
	expect(wf.settlementWaitMs).toBe(4 * 60_000);

	// 2) Per-member objective execution facts
	const ada = snap.agents.find((a) => a.name === "w1")!;
	expect(ada.tasksReceived).toBe(2);
	expect(ada.tasksCompleted).toBe(2);
	expect(ada.reworkRounds).toBe(3);
	expect(ada.contextResets).toBe(2);
	expect(ada.toolCalls).toBe(3);

	// 3) Plain-text outputs (EN + ZH)
	const plainSchedEn = costMod.renderBossSchedulingPlain(snap.scheduling, "en").join("\n");
	expect(plainSchedEn).toContain("queue 2m0s");
	expect(plainSchedEn).toContain("upstream 1m0s");
	expect(plainSchedEn).toContain("run 10m0s (tool 2m0s)");
	expect(plainSchedEn).toContain("settle 4m0s");
	expect(plainSchedEn).toContain("Notifications: emitted 14 · delivered 10 · stale suppressed 4");
	expect(plainSchedEn).toContain("worktree syncs 3 · integration conflicts 2 · snapshots 5 created / 4 cleaned · verifications expired 2");

	const plainFactsZh = costMod.renderMemberFactsPlain(snap.agents, "zh").join("\n");
	expect(plainFactsZh).toContain("Ada:");
	expect(plainFactsZh).toContain("收到 2 / 完成 2");
	expect(plainFactsZh).toContain("返工 3 轮");
	expect(plainFactsZh).toContain("上下文重置 2 次");
	expect(plainFactsZh).toContain("工具调用 3 次");

	// 4) TUI Diagnostics tab & Member detail dialog render cleanly without subjective judgments
	const palette = createPalette(fakeTheme("dark"), false);
	const diagText = stripTerminalSequences(
		renderCostView(
			snap,
			{ tab: "diag", sortKey: "total", cursor: 0, scroll: 0, detailScroll: 0, showHelp: false },
			130,
			40,
			palette,
			undefined,
			"en",
		).join("\n"),
	);
	expect(diagText).toContain("Team operational counters (objective)");
	expect(diagText).toContain("emitted 14");
	expect(diagText).toContain("stale suppressed 4");
	expect(diagText).toContain("queue 2m");
	expect(diagText).toContain("settle 4m");

	const detailText = stripTerminalSequences(
		renderCostView(
			snap,
			{ tab: "agents", sortKey: "total", cursor: 0, scroll: 0, detailKind: "agent", detailId: "w1", detailScroll: 0, showHelp: false },
			110,
			35,
			palette,
			undefined,
			"en",
		).join("\n"),
	);
	expect(detailText).toContain("Execution facts: 2 received · 2 completed · 3 rework · 2 resets · 3 tool calls");
});

it("ops-counters: persists durably and increments from live runtime notification, snapshot, and verification events", () => {
	const dir = freshTemplateRepo("ops-counters-live", {
		branch: "master",
		files: { "a.txt": "base\n" },
		userEmail: "test@example.com",
		userName: "Test",
		commitMessage: "init",
	});
	const rt = new OrdonRuntime({
		cwd: dir,
		deliverToBoss: () => true,
		idleCoalesceMs: 0,
	});
	trackRuntime(rt);

	// Direct atomic increments survive reload.
	incrementOpsCounters(rt.paths, { worktreeSyncs: 2, integrationConflicts: 1 });
	expect(readOpsCounters(rt.paths).worktreeSyncs).toBe(2);
	expect(readOpsCounters(rt.paths).integrationConflicts).toBe(1);

	// Boss notification emission + delivery increments emitted & delivered.
	expect(rt.announceToBoss("hello objective notice", true)).toBe(true);
	const afterNotice = rt.opsCounters();
	expect(afterNotice.notificationsEmitted).toBeGreaterThanOrEqual(1);
	expect(afterNotice.notificationsDelivered).toBeGreaterThanOrEqual(1);

	// Boss receipts routed via deliverReceipt("boss", ...) must also increment emitted so delivered + suppressed <= emitted holds.
	const delivery = (rt as unknown as { delivery: { deliverReceipt(route: string, text: string, meta?: Record<string, unknown>): string } }).delivery;
	expect(delivery.deliverReceipt("boss", "task completed", { urgent: true })).toBe("delivered");
	const afterBossReceipt = rt.opsCounters();
	expect(afterBossReceipt.notificationsEmitted).toBe(afterNotice.notificationsEmitted + 1);
	expect(afterBossReceipt.notificationsDelivered).toBe(afterNotice.notificationsDelivered + 1);
	expect(
		afterBossReceipt.notificationsDelivered + afterBossReceipt.notificationsSuppressed,
		"delivered + suppressed must never exceed emitted",
	).toBeLessThanOrEqual(afterBossReceipt.notificationsEmitted);

	// Clearing a non-empty verification ledger on invalidation increments verificationsExpired,
	// whereas normal settled cleanup (`reason: "settled"`) removes the file without inflating verificationsExpired.
	recordTaskVerification(rt.paths, "wf-exp-1", {
		command: "pnpm test",
		relCwd: ".",
		fingerprint: "fp-1",
		ok: true,
		exitCode: 0,
		durationMs: 100,
		source: "bg",
		at: Date.now(),
	});
	clearTaskVerification(rt.paths, "wf-exp-1");
	expect(rt.opsCounters().verificationsExpired).toBe(1);

	recordTaskVerification(rt.paths, "wf-settled-1", {
		command: "pnpm test",
		relCwd: ".",
		fingerprint: "fp-2",
		ok: true,
		exitCode: 0,
		durationMs: 100,
		source: "bg",
		at: Date.now(),
	});
	clearTaskVerification(rt.paths, "wf-settled-1", { reason: "settled" });
	expect(rt.opsCounters().verificationsExpired).toBe(1);
});

it("ops-counters: read-only integration previews never increment integrationConflicts, while real snapshot conflicts do", () => {
	const dir = freshTemplateRepo("ops-preview-readonly", {
		branch: "master",
		files: { "shared.txt": "line-1\nline-2\nline-3\n" },
		userEmail: "test@example.com",
		userName: "Test",
		commitMessage: "init",
	});
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	saveTeam(paths, team);

	const wtA = createWorktree({ root: dir, taskId: "wf-prev-a", owner: "w1" });
	const wtB = createWorktree({ root: dir, taskId: "wf-prev-b", owner: "w1" });
	writeFileSync(join(wtA.path, "shared.txt"), "line-1\nconflict-A\nline-3\n", "utf8");
	execFileSync("git", ["add", "shared.txt"], { cwd: wtA.path });
	execFileSync("git", ["commit", "-m", "a"], { cwd: wtA.path });
	writeFileSync(join(wtB.path, "shared.txt"), "line-1\nconflict-B\nline-3\n", "utf8");
	execFileSync("git", ["add", "shared.txt"], { cwd: wtB.path });
	execFileSync("git", ["commit", "-m", "b"], { cwd: wtB.path });

	const rt = new OrdonRuntime({
		cwd: dir,
		deliverToBoss: () => true,
		idleCoalesceMs: 0,
	});
	trackRuntime(rt);

	// Repeated read-only integration previews must remain side-effect-free even when verdict === "conflict".
	for (let i = 0; i < 5; i += 1) {
		const preview = rt.previewWorktreeIntegration(["wf-prev-a", "wf-prev-b"]);
		expect(preview.verdict).toBe("conflict");
	}
	expect(readOpsCounters(rt.paths).integrationConflicts).toBe(0);

	// An actual integration action (materializing a snapshot) DOES record the conflict once.
	const snap = rt.createIntegrationSnapshot(["wf-prev-a", "wf-prev-b"], { owner: "boss" });
	expect(snap.ok).toBe(false);
	expect(readOpsCounters(rt.paths).integrationConflicts).toBe(1);
});

it("workflow wait breakdown: splits upstream wait vs queue wait identically across live and archived tasks, and keeps legacy unknown splits unclassified", () => {
	const t0 = 1_700_200_000_000;
	const members = [
		{
			who: "Ada(w1)",
			name: "w1",
			role: "worker" as const,
			department: "eng",
			tokens: 0,
			cost: 0,
			usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 },
		},
	];

	// Exact transition timestamps: created 00:00, upstream satisfied 00:10, execution started 00:40 -> 10s upstream + 30s queue.
	const liveSnap = costMod.buildCostSnapshot({
		members,
		metrics: [],
		now: t0 + 60_000,
		tasks: [
			{
				taskId: "t-split",
				assigner: "boss",
				assignerLabel: "boss",
				target: "w1",
				targetLabel: "Ada",
				department: "eng",
				state: "active",
				dependsOn: [{ taskId: "t-up", condition: "delivered" }],
				text: "Downstream work",
				createdAt: t0,
				dependenciesSatisfiedAt: t0 + 10_000,
				startedAt: t0 + 40_000,
				workflowId: "wf-split",
			},
		],
		workflows: [
			{
				version: 3,
				id: "wf-split",
				name: "Split test",
				owner: "boss",
				ownerDepartment: "",
				contributors: ["w1"],
				status: "running",
				round: 1,
				reworkCount: 0,
				createdAt: t0,
				roundStartedAt: t0,
				updatedAt: t0 + 40_000,
				entryNodes: ["step"],
				outputNodes: ["step"],
				nodeOrder: ["step"],
				nodes: {
					step: {
						id: "step",
						kind: "agent",
						target: "w1",
						goal: "Downstream work",
						pipe: "none",
						state: "running",
						activations: 1,
						taskId: "t-split",
						updatedAt: t0 + 40_000,
					},
				},
				edges: [],
				edgeStates: {},
				edgeSeq: 0,
				activitySeq: 0,
			},
		],
		traces: [],
	});

	const archivedSnap = costMod.buildCostSnapshot({
		members,
		metrics: [],
		now: t0 + 90_000,
		taskHistory: [
			{
				version: 1,
				taskId: "t-split",
				assigner: "boss",
				assignerLabel: "boss",
				target: "w1",
				targetLabel: "Ada",
				targetRole: "worker",
				department: "eng",
				outcome: "done",
				dependsOn: [{ taskId: "t-up", condition: "delivered" }],
				text: "Downstream work",
				createdAt: t0,
				dependenciesSatisfiedAt: t0 + 10_000,
				startedAt: t0 + 40_000,
				finishedAt: t0 + 70_000,
				durationMs: 70_000,
				closedBy: "boss",
				closedByLabel: "boss",
			},
			// Legacy record: has dependsOn, lacks dependenciesSatisfiedAt -> must report unclassifiedWaitMs instead of fabricating upstreamWaitMs.
			{
				version: 1,
				taskId: "t-legacy",
				assigner: "boss",
				assignerLabel: "boss",
				target: "w1",
				targetLabel: "Ada",
				targetRole: "worker",
				department: "eng",
				outcome: "done",
				dependsOn: [{ taskId: "t-up", condition: "delivered" }],
				text: "Legacy downstream",
				createdAt: t0,
				startedAt: t0 + 40_000,
				finishedAt: t0 + 70_000,
				durationMs: 70_000,
				closedBy: "boss",
				closedByLabel: "boss",
			},
		],
		workflowHistory: [
			{
				version: 3,
				id: "wf-split",
				name: "Split test",
				owner: "boss",
				ownerDepartment: "",
				contributors: ["w1"],
				status: "completed",
				round: 1,
				reworkCount: 0,
				nodeCount: 1,
				edgeCount: 0,
				createdAt: t0,
				finishedAt: t0 + 70_000,
				nodeSummary: [{ id: "step", kind: "agent", state: "done", taskId: "t-split", activations: 1 }],
			},
			{
				version: 3,
				id: "wf-legacy",
				name: "Legacy test",
				owner: "boss",
				ownerDepartment: "",
				contributors: ["w1"],
				status: "completed",
				round: 1,
				reworkCount: 0,
				nodeCount: 1,
				edgeCount: 0,
				createdAt: t0,
				finishedAt: t0 + 70_000,
				nodeSummary: [{ id: "step", kind: "agent", state: "done", taskId: "t-legacy", activations: 1 }],
			},
		],
		traces: [],
	});

	const liveWf = liveSnap.scheduling.orchestration?.workflows.find((w) => w.wfId === "wf-split")!;
	const archivedWf = archivedSnap.scheduling.orchestration?.workflows.find((w) => w.wfId === "wf-split")!;
	expect(liveWf.upstreamWaitMs).toBe(10_000);
	expect(liveWf.queueMs).toBe(30_000);
	expect(liveWf.unclassifiedWaitMs).toBe(0);
	// Exact parity before and after archiving!
	expect(archivedWf.upstreamWaitMs).toBe(10_000);
	expect(archivedWf.queueMs).toBe(30_000);
	expect(archivedWf.unclassifiedWaitMs).toBe(0);
	expect(archivedSnap.scheduling.orchestration?.totalQueueMs).toBe(30_000);

	// Legacy record without dependenciesSatisfiedAt stays unclassified (neither upstreamWaitMs nor queueMs fabricated).
	const legacyWf = archivedSnap.scheduling.orchestration?.workflows.find((w) => w.wfId === "wf-legacy")!;
	expect(legacyWf.upstreamWaitMs).toBe(0);
	expect(legacyWf.queueMs).toBe(0);
	expect(legacyWf.unclassifiedWaitMs).toBe(40_000);
	expect(costMod.formatWorkflowTimeBreakdown(legacyWf, "en")).toContain("wait (unclassified) 40.0s");
	expect(costMod.formatWorkflowTimeBreakdown(legacyWf, "zh")).toContain("等待（未细分）40.0s");
});

it("cost view detail i18n: member/turn details localize every UI label in zh while English output stays verbatim", () => {
	const input = makeRichSnapshotInput();
	const extraTrace = {
		version: 1,
		kind: "turn",
		ts: 1_760_000_007_000,
		agent: { name: "w-extra", codename: "Extra", role: "worker", department: "core" },
		model: { provider: "stub", id: "extra-model", thinkingLevel: "high" },
		trigger: { kind: "user" },
		action: { stopReason: "toolUse", textChars: 12, thinkingChars: 3, toolCalls: [{ name: "bash", argsChars: 42 }] },
		usage: {
			input: 11,
			cacheRead: 22,
			cacheWrite: 33,
			cacheWrite1h: 44,
			output: 55,
			reasoning: 66,
			total: 231,
			cost: 0.5,
			costBreakdown: { input: 0.1, output: 0.2, cacheRead: 0.1, cacheWrite: 0.1 },
		},
		compression: { kind: "bili_tool_only", postFoldTurn: true, blocksCreated: 2, outcome: "ok" },
		cache: { prevPromptTokens: 4500, promptDelta: -2100, idleMs: 360_000, ordonReanchored: true },
		durationMs: 1234,
	} as unknown as TokenTraceRecord;
	input.traces = [...(input.traces ?? []), extraTrace];
	const snap = buildCostSnapshot(input);
	const palette = createPalette(fakeTheme("dark"), false);
	const trace = snap.recentTurns.find((r) => r.agent.name === "w-extra")!;
	const detail = (lang: "en" | "zh", state: CostViewState): string =>
		stripTerminalSequences(renderCostView(snap, state, 120, 40, palette, undefined, lang).join("\n"));
	const baseState: CostViewState = { tab: "agents", sortKey: "total", cursor: 0, scroll: 0, detailScroll: 0, showHelp: false };

	const enAgent = detail("en", { ...baseState, detailKind: "agent", detailId: "w-extra" });
	expect(enAgent).toContain("  Input (CacheMiss): 11");
	expect(enAgent).toContain("  Cache Read:        22");
	expect(enAgent).toContain("  Cache Write:       33 (1h: 44)");
	expect(enAgent).toContain("  Output:            55 (reasoning: 66)");
	expect(enAgent).toContain("  Total:             231");

	const zhAgent = detail("zh", { ...baseState, detailKind: "agent", detailId: "w-extra" });
	expect(zhAgent).toContain("新输入 (CacheMiss): 11");
	expect(zhAgent).toContain("缓存读:");
	expect(zhAgent).toContain("缓存写:");
	expect(zhAgent).toContain("33（1h: 44）");
	expect(zhAgent).toContain("输出:");
	expect(zhAgent).toContain("55（推理: 66）");
	expect(zhAgent).toContain("总计:");
	expect(zhAgent).not.toContain("Input (CacheMiss)");
	expect(zhAgent).not.toContain("Cache Read:");
	expect(zhAgent).not.toContain("Cache Write:");
	expect(zhAgent).not.toContain("Total:");

	const turnState: CostViewState = { ...baseState, tab: "turns", detailKind: "turn", detailId: turnRecordKey(trace) };
	const enTurn = detail("en", turnState);
	expect(enTurn).toContain("thinking: high");
	expect(enTurn).toContain("stop: toolUse");
	expect(enTurn).toContain("trigger: user input");
	expect(enTurn).toContain("error: no");
	expect(enTurn).toContain("prev tool result length: 0 chars");
	expect(enTurn).toContain("(args 42 chars)");
	expect(enTurn).toContain("input=11  cacheRead=22  cacheWrite=33  output=55  total=231");
	expect(enTurn).toContain("[in $0.100 · out $0.200 · cr $0.100 · cw $0.100]");
	expect(enTurn).toContain("prevPrompt=4500  delta=-2100  idleMs=360000  reanchored=yes");
	expect(enTurn).toContain("compression=bili_tool_only  postFoldTurn=yes  blocksCreated=2  outcome=ok");

	const zhTurn = detail("zh", turnState);
	expect(zhTurn).toContain("思考强度: high");
	expect(zhTurn).toContain("停止原因: toolUse");
	expect(zhTurn).toContain("触发: 用户输入");
	expect(zhTurn).toContain("报错: 否");
	expect(zhTurn).toContain("上一工具结果长度: 0 字符");
	expect(zhTurn).toContain("（参数 42 字符）");
	expect(zhTurn).toContain("新输入=11  缓存读=22  缓存写=33  输出=55  总计=231");
	expect(zhTurn).toContain("[新输入 $0.100 · 输出 $0.200 · 缓存读 $0.100 · 缓存写 $0.100]");
	expect(zhTurn).toContain("前次提示=4500  增量=-2100  间隔ms=360000  状态块重锚=是");
	expect(zhTurn).toContain("压缩=bili_tool_only  折叠后=是  新建块=2  结果=ok");
	expect(zhTurn).not.toContain("prev tool result length");
	expect(zhTurn).not.toContain("prevPrompt=");
	expect(zhTurn).not.toContain("postFoldTurn=");
	expect(zhTurn).not.toContain("blocksCreated=");
});

it("cost view: pressing q while help overlay is open dismisses help instead of closing the cost window, while ctrl+c still closes", () => {
	let closed = 0;
	const comp = new CostOverlayComponent(
		tuiHost(24),
		fakeTheme("dark"),
		{
			getCtx: () => undefined,
			getSnapshotInput: () => makeRichSnapshotInput(),
			getViewConfig: () => ({ ascii: false }),
			getLanguage: () => "en",
		},
		() => {
			closed += 1;
		},
	);

	// Open help (`?`), then press `q`: must dismiss help only (closed === 0).
	comp.handleInput("?");
	expect(stripTerminalSequences(comp.render(100).join("\n"))).toContain("Cost & efficiency window shortcuts");
	comp.handleInput("q");
	expect(closed).toBe(0);

	// Pressing `q` again when help is closed closes the cost window.
	comp.handleInput("q");
	expect(closed).toBe(1);

	// Opening help and pressing Ctrl+C still closes immediately.
	comp.handleInput("?");
	comp.handleInput("\x03");
	expect(closed).toBe(2);
	comp.dispose();
});

it("cost view: task-history cancelled terminal outcome overrides done metrics for completed count without dropping usage", () => {
	const t0 = 1_700_000_000_000;
	const usage = { input: 1_000, output: 500, cacheRead: 13_500, cacheWrite: 0, total: 15_000 };
	const metric: TaskMetricRecord = {
		version: 1,
		taskId: "t-cancel-after-done",
		member: "w1",
		codename: "Ada",
		role: "worker",
		department: "eng",
		status: "done",
		startedAt: t0,
		finishedAt: t0 + 45_000,
		durationMs: 45_000,
		usage,
		cost: 0.05,
		worktree: false,
		retries: 0,
		round: 1,
	};
	const snap = buildCostSnapshot({
		members: [{ who: "Ada(w1)", name: "w1", role: "worker", tokens: usage.total, cost: 0.05, usage }],
		metrics: [metric],
		taskHistory: [
			{
				version: 1,
				taskId: "t-cancel-after-done",
				assigner: "boss",
				assignerLabel: "boss",
				target: "w1",
				targetLabel: "Ada",
				department: "eng",
				text: "cancelled workflow step",
				outcome: "cancelled",
				createdAt: t0,
				finishedAt: t0 + 45_000,
				durationMs: 45_000,
				closedBy: "boss",
				closedByLabel: "boss",
			},
		],
		traces: [],
	});

	const ada = snap.agents.find((a) => a.name === "w1")!;
	expect(ada.tasksCompleted).toBe(0);
	expect(ada.cancelled).toBe(1);
	expect(ada.usage.total).toBe(15_000);
	expect(snap.metricsSummary.doneTasks).toBe(0);
	expect(snap.metricsSummary.cancelledTasks).toBe(1);
	expect(snap.totalTokens).toBe(15_000);

	const plainEn = costMod.renderMemberFactsPlain(snap.agents, "en").join("\n");
	expect(plainEn).toContain("tasks 1 recv / 0 done");
});

it("cost view: metric trace coverage index preserves interval, fallback, taskId and per-member semantics", () => {
	const t0 = 1_760_000_000_000;
	const usageOf = (total: number) => ({ input: total - 100, output: 50, cacheRead: 50, cacheWrite: 0, total });
	const mkTrace = (member: string, ts: number, taskId?: string): TokenTraceRecord => ({
		version: 1,
		kind: "turn",
		ts,
		agent: { name: member, codename: member, role: "worker", department: "core" },
		model: { provider: "stub", id: "stub-model" },
		trigger: { kind: "task_assign", from: "boss" },
		action: { stopReason: "stop", textChars: 10, thinkingChars: 0, toolCalls: [] },
		usage: { ...usageOf(500), cost: 0.05 },
		compression: { kind: "none" },
		durationMs: 100,
		...(taskId !== undefined ? { taskId } : {}),
	});
	const mkMetric = (member: string, taskId: string, startedAt: number, finishedAt: number): TaskMetricRecord => ({
		version: 1,
		taskId,
		member,
		codename: member,
		role: "worker",
		department: "core",
		status: "done",
		startedAt,
		finishedAt,
		durationMs: Math.abs(finishedAt - startedAt),
		usage: usageOf(1_000),
		cost: 0.1,
		worktree: false,
		retries: 0,
	});
	const snapWith = (metric: TaskMetricRecord, traces: TokenTraceRecord[]) =>
		buildCostSnapshot({ now: t0 + 60_000, members: [], metrics: [metric], traces });

	// Interval coverage is inclusive on both ends; timed untasked traces inside [from, to] suppress backfill.
	const metric = mkMetric("wb", "t-b", t0 + 1_000, t0 + 2_000);
	for (const [label, traceTs, suppressed] of [
		["exact start", t0 + 1_000, true],
		["exact end", t0 + 2_000, true],
		["inside", t0 + 1_500, true],
		["before start", t0 + 999, false],
		["after end", t0 + 2_001, false],
	] as const) {
		const snap = snapWith(metric, [mkTrace("wb", traceTs)]);
		expect(snap.totalTokens, label).toBe(suppressed ? 500 : 1_500);
		expect(snap.agents.find((a) => a.name === "wb")?.usage.total, label).toBe(suppressed ? 500 : 1_500);
	}

	// Reversed start/finish still uses the normalized [min, max] interval.
	expect(snapWith(mkMetric("wb", "t-rev", t0 + 2_000, t0 + 1_000), [mkTrace("wb", t0 + 1_500)]).totalTokens).toBe(500);

	// TaskId match wins regardless of timestamps; a non-matching taskId never falls into the untasked interval scan.
	expect(snapWith(metric, [mkTrace("wb", t0 + 9_999_999, "t-b")]).totalTokens).toBe(500);
	expect(snapWith(metric, [mkTrace("wb", t0 + 1_500, "t-other")]).totalTokens).toBe(1_500);

	// Any falsy taskId is treated as untasked (legacy semantics); an empty-string taskId still matches by taskId.
	expect(snapWith(metric, [mkTrace("wb", t0 + 1_500, "")]).totalTokens).toBe(500);
	expect(snapWith(mkMetric("wb", "", 0, 0), [mkTrace("wb", 0, "")]).totalTokens).toBe(500);

	// Metrics without a valid start/finish fall back to "any untasked timed trace exists for this member".
	const zeroMetric = mkMetric("wb", "t-zero", 0, 0);
	expect(snapWith(zeroMetric, [mkTrace("wb", t0 + 9_999_999)]).totalTokens).toBe(500);
	expect(snapWith(zeroMetric, [mkTrace("wb", 0)]).totalTokens).toBe(1_500);
	expect(snapWith(mkMetric("wb", "t-half", t0 + 1_000, 0), [mkTrace("wb", t0 + 5_000)]).totalTokens).toBe(500);
	expect(snapWith(zeroMetric, [mkTrace("wb", 0, "t-zero")]).totalTokens).toBe(500);

	// Indexes are per member: another member's taskId must not suppress this member's backfill.
	const otherMember = buildCostSnapshot({
		now: t0 + 60_000,
		members: [],
		metrics: [mkMetric("wb", "t-shared", t0 + 1_000, t0 + 2_000)],
		traces: [mkTrace("wother", t0 + 1_500, "t-shared")],
	});
	expect(otherMember.agents.find((a) => a.name === "wb")?.usage.total).toBe(1_000);
	expect(otherMember.agents.find((a) => a.name === "wother")?.usage.total).toBe(500);
	expect(otherMember.totalTokens).toBe(1_500);
});

it("cost view: metric trace coverage index reads trace taskId per record, not per metric", () => {
	const t0 = 1_760_000_000_000;
	const usageOf = (total: number) => ({ input: total - 20, output: 10, cacheRead: 10, cacheWrite: 0, total });
	// Deterministic complexity probe: count every `taskId` read on trace records via an accessor. The indexed lookup
	// reads it a constant number of times per trace (index build + activity/scheduling passes), while the old nested
	// scan read it for every metric × record pair (3 × traces × metrics here).
	let taskIdReads = 0;
	const traces = Array.from({ length: 400 }, (_, i) => {
		const record: TokenTraceRecord = {
			version: 1,
			kind: "turn",
			ts: t0 + i * 10_000,
			agent: { name: "w-departed", codename: "w-departed", role: "worker", department: "core" },
			model: { provider: "stub", id: "stub-model" },
			trigger: { kind: "task_assign", from: "boss" },
			action: { stopReason: "stop", textChars: 10, thinkingChars: 0, toolCalls: [] },
			usage: { ...usageOf(100), cost: 0.01 },
			compression: { kind: "none" },
			durationMs: 100,
		};
		Object.defineProperty(record, "taskId", {
			enumerable: true,
			configurable: true,
			get() {
				taskIdReads += 1;
				return undefined;
			},
		});
		return record;
	});
	const metrics = Array.from({ length: 400 }, (_, i): TaskMetricRecord => {
		const startedAt = t0 + i * 20_000 + 1;
		const finishedAt = t0 + i * 20_000 + 2;
		return {
			version: 1,
			taskId: `t-gone-${i}`,
			member: "w-departed",
			codename: "w-departed",
			role: "worker",
			department: "core",
			status: "done",
			startedAt,
			finishedAt,
			durationMs: 1,
			usage: usageOf(100),
			cost: 0.01,
			worktree: false,
			retries: 0,
		};
	});
	const snap = buildCostSnapshot({ now: t0 + 400_000_000, members: [], metrics, traces });
	// No metric interval contains a trace timestamp, so every metric backfills: 400 traces + 400 metrics at 100 tok each.
	expect(snap.agents.find((a) => a.name === "w-departed")?.usage.total).toBe(80_000);
	expect(snap.totalTokens).toBe(80_000);
	// A per-metric scan reads taskId 3 × 400 × 400 = 480_000 times; the indexed path stays within a small O(traces) bound.
	expect(taskIdReads).toBeLessThanOrEqual(traces.length * 10);
});
