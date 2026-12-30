import { expect, it } from "vitest";
import {
	buildTeamActivity,
	computeEffectiveSpanMs,
	sampleTeamTimeline,
	splitActiveSpans,
} from "../../src/workflow/activity.ts";
import type { TaskMetricRecord } from "../../src/workflow/metrics.ts";
import type { InFlightTaskRecord, TaskHistoryRecord } from "../../src/workflow/task-history.ts";
import type { TokenTraceRecord } from "../../src/workflow/token-trace.ts";

function makeTurn(
	overrides: Partial<TokenTraceRecord> & {
		agentName: string;
		codename?: string;
		role?: TokenTraceRecord["agent"]["role"];
		ts: number;
		durationMs: number;
	},
): TokenTraceRecord {
	const { agentName, codename, role, ts, durationMs, ...rest } = overrides;
	return {
		version: 1,
		kind: "turn",
		ts,
		durationMs,
		agent: {
			name: agentName,
			codename: codename ?? agentName,
			role: role ?? (agentName === "boss" ? "boss" : "worker"),
			department: "",
		},
		trigger: { kind: "user" },
		action: { stopReason: "stop", textChars: 50, thinkingChars: 0, toolCalls: [] },
		usage: { input: 100, cacheRead: 900, cacheWrite: 0, output: 100, total: 1100, cost: 0.01 },
		compression: { kind: "none" },
		...rest,
	};
}

it("activity: reconstructs llm/tool/wait/idle, subordinate-only utilization, parallelism and latencies", () => {
	const t0 = 1_760_000_000_000;
	// Timeline over 60 seconds [t0, t0 + 60_000]:
	// - boss: runs [0..10s] (calls create_task + wait), waits [10..50s], runs [50..60s] (calls finish_task)
	//   -> boss: 20s running (33%), 40s waiting (67%), 0s idle
	// - w1 (hired at t0):
	//   task t1 created at t0 + 8s, finished at t0 + 55s (round 1 done, no rework)
	//   turn1 [10..20s] llm (toolUse: bash) -> dispatch latency = 2s
	//   gap   [20..30s] tool (next turn triggered by tool_result: bash)
	//   turn2 [30..40s] llm (toolUse: deliver)
	//   gap   [40..55s] wait (awaiting review until finish_task at 55s -> accept latency = 15s)
	//   tail  [55..60s] idle (5s)
	//   -> w1: 30s running (50%), 15s waiting (25%), 15s idle (0..10s + 55..60s = 25%)
	// - w2 (hired at t0, never receives a task -> 100% idle for all 60s)
	const traces: TokenTraceRecord[] = [
		makeTurn({
			agentName: "boss",
			codename: "boss",
			role: "boss",
			ts: t0 + 10_000,
			durationMs: 10_000,
			action: {
				stopReason: "toolUse",
				textChars: 20,
				thinkingChars: 0,
				toolCalls: [
					{ name: "create_task", argsChars: 60, target: "w1", taskId: "t1" },
					{ name: "wait", argsChars: 2 },
				],
			},
			// Boss uses expensive model: small tokens (10% of total), high cost (90% of total!)
			usage: { input: 100, cacheRead: 800, cacheWrite: 0, output: 100, total: 1000, cost: 9.0 },
		}),
		makeTurn({
			agentName: "boss",
			codename: "boss",
			role: "boss",
			ts: t0 + 60_000,
			durationMs: 10_000,
			trigger: { kind: "report", from: "w1" },
			action: {
				stopReason: "toolUse",
				textChars: 30,
				thinkingChars: 0,
				toolCalls: [{ name: "finish_task", argsChars: 20, taskId: "t1" }],
			},
			usage: { input: 100, cacheRead: 800, cacheWrite: 0, output: 100, total: 1000, cost: 9.0 },
		}),
		makeTurn({
			agentName: "w1",
			codename: "Alex",
			role: "worker",
			taskId: "t1",
			ts: t0 + 20_000,
			durationMs: 10_000,
			trigger: { kind: "task_assign", from: "boss" },
			action: {
				stopReason: "toolUse",
				textChars: 20,
				thinkingChars: 0,
				toolCalls: [{ name: "bash", argsChars: 40 }],
			},
			usage: { input: 500, cacheRead: 8000, cacheWrite: 0, output: 500, total: 9000, cost: 0.5 },
		}),
		makeTurn({
			agentName: "w1",
			codename: "Alex",
			role: "worker",
			taskId: "t1",
			ts: t0 + 40_000,
			durationMs: 10_000,
			trigger: { kind: "tool_result", from: "bash" },
			action: {
				stopReason: "toolUse",
				textChars: 40,
				thinkingChars: 0,
				toolCalls: [{ name: "deliver", argsChars: 100, taskId: "t1" }],
			},
			usage: { input: 500, cacheRead: 8000, cacheWrite: 0, output: 500, total: 9000, cost: 0.5 },
		}),
	];

	const metrics: TaskMetricRecord[] = [
		{
			version: 1,
			taskId: "t-root",
			member: "boss",
			codename: "boss",
			role: "boss",
			department: "",
			status: "done",
			startedAt: t0,
			finishedAt: t0 + 60_000,
			durationMs: 60_000,
			usage: { input: 200, output: 200, cacheRead: 1600, cacheWrite: 0, total: 2000 },
			cost: 18.0,
			worktree: false,
			retries: 0,
			round: 1,
		},
		{
			version: 1,
			taskId: "t1",
			member: "w1",
			codename: "Alex",
			role: "worker",
			department: "",
			status: "done",
			startedAt: t0 + 8_000,
			finishedAt: t0 + 55_000,
			durationMs: 47_000,
			usage: { input: 1000, output: 1000, cacheRead: 16000, cacheWrite: 0, total: 18000 },
			cost: 1.0,
			worktree: false,
			retries: 0,
			round: 1,
		},
	];

	const taskHistory: TaskHistoryRecord[] = [
		{
			version: 1,
			taskId: "t1",
			assigner: "boss",
			assignerLabel: "boss",
			target: "w1",
			targetLabel: "Alex",
			department: "",
			text: "implement feature",
			outcome: "done",
			createdAt: t0 + 8_000,
			finishedAt: t0 + 55_000,
			durationMs: 47_000,
			closedBy: "boss",
			closedByLabel: "boss",
		},
	];

	const act = buildTeamActivity({
		traces,
		metrics,
		taskHistory,
		roster: [
			{ name: "w1", codename: "Alex", role: "worker", hiredAt: t0 },
			{ name: "w2", codename: "IdleBob", role: "worker", hiredAt: t0 },
		],
		now: t0 + 60_000,
	});

	expect(act.hasTimeline).toBe(true);
	expect(act.source).toBe("trace");
	expect(act.effectiveWallMs).toBe(60_000);
	expect(act.trimmedGaps.length).toBe(0);

	// Boss root task (60s) is excluded from staffTaskWorkMs (only t1's 47s counts).
	expect(act.staffTaskWorkMs).toBe(47_000);
	expect(act.staffTasksTotal).toBe(1);
	expect(act.staffTasksDone).toBe(1);
	expect(act.reworkTasks).toBe(0);
	expect(act.firstPassRate).toBe(1);

	// Total running agent-ms: boss 20s + w1 30s (20s llm + 10s tool) = 50s over 60s wall.
	expect(act.totalRunningAgentMs).toBe(50_000);
	expect(act.avgParallelism).toBeCloseTo(50 / 60, 4);
	expect(act.peakParallelism).toBe(1);

	// Subordinate-only utilization excludes boss's 40s wait!
	// Staff present = w1 (60s) + w2 (60s) = 120s.
	// Staff running = 30s (25%), waiting = 15s (12.5%), idle = 15s + 60s = 75s (62.5%).
	expect(act.staffCount).toBe(2);
	expect(act.staffRunningRate).toBeCloseTo(30 / 120, 4);
	expect(act.staffWaitingRate).toBeCloseTo(15 / 120, 4);
	expect(act.staffIdleRate).toBeCloseTo(75 / 120, 4);

	// Per-agent breakdown: boss has 20s run / 40s wait / 0s idle.
	const bossAct = act.agentMap.get("boss")!;
	expect(bossAct.runningMs).toBe(20_000);
	expect(bossAct.waitMs).toBe(40_000);
	expect(bossAct.idleMs).toBe(0);

	const w1Act = act.agentMap.get("w1")!;
	expect(w1Act.llmMs).toBe(20_000);
	expect(w1Act.toolMs).toBe(10_000);
	expect(w1Act.waitMs).toBe(15_000);
	expect(w1Act.idleMs).toBe(15_000);

	const w2Act = act.agentMap.get("w2")!;
	expect(w2Act.runningMs).toBe(0);
	expect(w2Act.idleMs).toBe(60_000);
	expect(w2Act.idleRate).toBeCloseTo(1, 4);

	// Management overhead is strictly token-based: boss has 2000 / 20000 = 10% tokens (NOT 95% cost!).
	expect(act.management.tokenShare).toBeCloseTo(0.1, 4);
	expect(act.management.outputShare).toBeCloseTo(200 / 1200, 4);

	// Dispatch & acceptance latencies and bottleneck classification.
	expect(act.avgDispatchLatencyMs).toBe(2_000);
	expect(act.avgAcceptLatencyMs).toBe(15_000);
	expect(act.activeWaits).toHaveLength(1);
	expect(act.activeWaits[0]?.agent).toBe("boss");
	expect(act.activeWaits[0]?.totalMs).toBe(40_000);
	expect(act.reviewWaits).toHaveLength(1);
	expect(act.reviewWaits[0]?.member).toBe("w1");
	expect(act.reviewWaits[0]?.reviewer).toBe("boss");
	expect(act.reviewWaits[0]?.totalMs).toBe(15_000);
});

it("activity: trims global silent gaps > threshold and marks gap separators when sampling", () => {
	const t0 = 1_760_000_000_000;
	const gap = 30 * 60 * 1000; // 30m overnight/break gap
	const traces: TokenTraceRecord[] = [
		makeTurn({ agentName: "w1", ts: t0 + 10_000, durationMs: 10_000 }),
		makeTurn({ agentName: "w2", ts: t0 + 10_000, durationMs: 10_000 }),
		// After a 30m silent gap, only w1 works for 10s
		makeTurn({ agentName: "w1", ts: t0 + 10_000 + gap + 10_000, durationMs: 10_000 }),
	];

	const act = buildTeamActivity({ traces, metrics: [], silentGapMs: 10 * 60 * 1000 });
	expect(act.activeSpans).toHaveLength(2);
	expect(act.trimmedGaps).toHaveLength(1);
	expect(act.trimmedGapMs).toBe(gap);
	expect(act.effectiveWallMs).toBe(20_000);
	// Span 1: 2 agents for 10s (20s); Span 2: 1 agent for 10s (10s) => 30s / 20s = 1.5x
	expect(act.avgParallelism).toBeCloseTo(1.5, 4);
	expect(act.peakParallelism).toBe(2);
	// Long tail: span 2 has 2 agents present and only 1 running (10s / 20s = 50%).
	expect(act.tailShare).toBeCloseTo(0.5, 4);

	const sampled = sampleTeamTimeline(act, 21);
	expect(sampled.gapCols).toHaveLength(1);
	expect(sampled.concurrencySeries[sampled.gapCols[0]!]).toBe(-1);
	expect(sampled.lanes[0]!.cells[sampled.gapCols[0]!]).toBe("gap");

	// Helper agrees with the same effective span.
	expect(
		computeEffectiveSpanMs(
			[
				[t0, t0 + 10_000],
				[t0 + 10_000 + gap, t0 + 20_000 + gap],
			],
			10 * 60 * 1000,
		),
	).toBe(20_000);
	expect(splitActiveSpans([]).spans).toEqual([]);
});

it("activity: retired members stop counting after tombstones, rework rate counts round>=2, and metrics-only mode works", () => {
	const t0 = 1_760_000_000_000;
	const metrics: TaskMetricRecord[] = [
		{
			version: 1,
			taskId: "t1",
			member: "w1",
			codename: "Lin",
			role: "worker",
			department: "",
			status: "done",
			startedAt: t0,
			finishedAt: t0 + 10_000,
			durationMs: 10_000,
			usage: { input: 10, output: 10, cacheRead: 80, cacheWrite: 0, total: 100 },
			cost: 0.01,
			worktree: false,
			retries: 0,
			round: 1,
		},
		{
			version: 1,
			taskId: "t1",
			member: "w1",
			codename: "Lin",
			role: "worker",
			department: "",
			status: "done",
			startedAt: t0 + 15_000,
			finishedAt: t0 + 20_000,
			durationMs: 5_000,
			usage: { input: 10, output: 10, cacheRead: 80, cacheWrite: 0, total: 100 },
			cost: 0.01,
			worktree: false,
			retries: 0,
			round: 2,
			rework: true,
		},
		{
			version: 1,
			taskId: "t2",
			member: "w2",
			codename: "Yu",
			role: "worker",
			department: "",
			status: "done",
			startedAt: t0,
			finishedAt: t0 + 10_000,
			durationMs: 10_000,
			usage: { input: 10, output: 10, cacheRead: 80, cacheWrite: 0, total: 100 },
			cost: 0.01,
			worktree: false,
			retries: 0,
			round: 1,
		},
	];

	// w2 retired right at t0 + 10s -> present only 10s (100% active!), not dragged down by t0+10..20s!
	const act = buildTeamActivity({
		traces: [],
		metrics,
		roster: [
			{ name: "w1", codename: "Lin", role: "worker", hiredAt: t0 },
			{ name: "w2", codename: "Yu", role: "worker", hiredAt: t0, retiredAt: t0 + 10_000 },
			{ name: "gone", retiredAt: t0 - 5_000 },
		],
	});

	expect(act.source).toBe("metrics");
	expect(act.hasTimeline).toBe(true);
	expect(act.agentMap.has("gone")).toBe(false);
	expect(act.agentMap.get("w2")?.presentMs).toBe(10_000);
	expect(act.agentMap.get("w2")?.runningRate).toBeCloseTo(1, 4);
	expect(act.reworkTasks).toBe(1);
	expect(act.reworkRate).toBeCloseTo(0.5, 4);
	expect(act.firstPassRate).toBeCloseTo(0.5, 4);
});

it("activity: history reworkCount and closed outcomes cover history-only and partial-metrics tasks", () => {
	const t0 = 1_760_000_000_000;
	const makeHistory = (
		overrides: Partial<TaskHistoryRecord> & { taskId: string; outcome: TaskHistoryRecord["outcome"] },
	): TaskHistoryRecord => ({
		version: 1,
		assigner: "boss",
		assignerLabel: "boss",
		target: "w1",
		targetLabel: "Alex",
		department: "",
		text: "task",
		createdAt: t0,
		finishedAt: t0 + 10_000,
		durationMs: 10_000,
		closedBy: "boss",
		closedByLabel: "boss",
		...overrides,
	});
	const makeMetric = (
		overrides: Partial<TaskMetricRecord> & { taskId: string; status: TaskMetricRecord["status"] },
	): TaskMetricRecord => ({
		version: 1,
		member: "w1",
		codename: "Alex",
		role: "worker",
		department: "",
		startedAt: t0,
		finishedAt: t0 + 8_000,
		durationMs: 8_000,
		usage: { input: 10, output: 10, cacheRead: 80, cacheWrite: 0, total: 100 },
		cost: 0.01,
		worktree: false,
		retries: 0,
		...overrides,
	});

	// History-only records: the reworked done task is not a first pass, and a stopped outcome counts as cancelled.
	const historyOnly = buildTeamActivity({
		traces: [],
		metrics: [],
		taskHistory: [
			makeHistory({ taskId: "h1", outcome: "done", reworkCount: 1 }),
			makeHistory({ taskId: "h2", outcome: "stopped", reworkCount: 0 }),
		],
	});
	expect(historyOnly.source).toBe("metrics");
	expect(historyOnly.staffTasksTotal).toBe(2);
	expect(historyOnly.staffTasksDone).toBe(1);
	expect(historyOnly.staffTasksCancelled).toBe(1);
	expect(historyOnly.reworkTasks).toBe(1);
	expect(historyOnly.reworkRate).toBeCloseTo(0.5, 4);
	expect(historyOnly.firstPassRate).toBe(0);

	// Partial metrics (only round 1, no rework marker) mixed with history: history reworkCount and outcome win.
	const mixed = buildTeamActivity({
		traces: [],
		metrics: [
			makeMetric({ taskId: "m1", status: "failed" }),
			makeMetric({ taskId: "m2", status: "done" }),
		],
		taskHistory: [
			makeHistory({ taskId: "m1", outcome: "done", reworkCount: 2, finishedAt: t0 + 20_000, durationMs: 20_000 }),
			makeHistory({ taskId: "m2", outcome: "cancelled", reworkCount: 0 }),
		],
	});
	expect(mixed.staffTasksTotal).toBe(2);
	expect(mixed.staffTasksDone).toBe(1);
	expect(mixed.staffTasksFailed).toBe(0);
	expect(mixed.staffTasksCancelled).toBe(1);
	expect(mixed.reworkTasks).toBe(1);
	expect(mixed.reworkRate).toBeCloseTo(0.5, 4);
	expect(mixed.firstPassRate).toBe(0);

	// Newest-first duplicate history rows: the row with the latest finishedAt is authoritative,
	// regardless of array order, even when metrics still say done.
	const duplicate = buildTeamActivity({
		traces: [],
		metrics: [makeMetric({ taskId: "dup", status: "done" })],
		taskHistory: [
			makeHistory({ taskId: "dup", outcome: "cancelled", finishedAt: t0 + 20_000, durationMs: 20_000 }),
			makeHistory({ taskId: "dup", outcome: "done", finishedAt: t0 + 10_000, durationMs: 10_000 }),
		],
	});
	expect(duplicate.staffTasksTotal).toBe(1);
	expect(duplicate.staffTasksDone).toBe(0);
	expect(duplicate.staffTasksCancelled).toBe(1);
});

it("activity: metrics-only overlaps are independent of task input order", () => {
	const t0 = 1_760_000_000_000;
	const makeMetric = (taskId: string, startedAt: number, finishedAt: number): TaskMetricRecord => ({
		version: 1,
		taskId,
		member: "w1",
		codename: "Alex",
		role: "worker",
		department: "",
		status: "done",
		startedAt,
		finishedAt,
		durationMs: finishedAt - startedAt,
		usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, total: 20 },
		cost: 0.01,
		worktree: false,
		retries: 0,
		round: 1,
	});
	const outer = makeMetric("a", t0 + 1_000, t0 + 10_000);
	const inner = makeMetric("b", t0 + 5_000, t0 + 6_000);

	for (const metrics of [
		[inner, outer],
		[outer, inner],
	]) {
		const act = buildTeamActivity({ traces: [], metrics });
		expect(act.effectiveWallMs).toBe(9_000);
		const w1 = act.agentMap.get("w1")!;
		expect(w1.runningMs).toBe(9_000);
		expect(w1.waitMs).toBe(0);
	}
});

it("activity: cancelled history that never started contributes no work time", () => {
	const t0 = 1_760_000_000_000;
	const makeHistory = (taskId: string, outcome: TaskHistoryRecord["outcome"], startedAt?: number): TaskHistoryRecord => ({
		version: 1,
		taskId,
		assigner: "boss",
		assignerLabel: "boss",
		target: "w1",
		targetLabel: "Alex",
		department: "",
		text: "task",
		outcome,
		createdAt: t0,
		...(startedAt !== undefined ? { startedAt } : {}),
		finishedAt: t0 + 30_000,
		durationMs: 30_000,
		closedBy: "boss",
		closedByLabel: "boss",
	});

	const cancelledOnly = buildTeamActivity({
		traces: [],
		metrics: [],
		taskHistory: [makeHistory("c1", "cancelled")],
	});
	expect(cancelledOnly.source).toBe("metrics");
	expect(cancelledOnly.hasTimeline).toBe(false);
	expect(cancelledOnly.staffTasksTotal).toBe(1);
	expect(cancelledOnly.staffTasksCancelled).toBe(1);
	expect(cancelledOnly.staffTaskWorkMs).toBe(0);

	// A real execution row keeps its work interval while the unstarted cancellation adds nothing.
	const mixed = buildTeamActivity({
		traces: [],
		metrics: [
			{
				version: 1,
				taskId: "done-1",
				member: "w1",
				codename: "Alex",
				role: "worker",
				department: "",
				status: "done",
				startedAt: t0 + 10_000,
				finishedAt: t0 + 20_000,
				durationMs: 10_000,
				usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, total: 20 },
				cost: 0.01,
				worktree: false,
				retries: 0,
				round: 1,
			},
		],
		taskHistory: [makeHistory("c1", "cancelled")],
	});
	expect(mixed.staffTaskWorkMs).toBe(10_000);
	expect(mixed.agentMap.get("w1")?.runningMs).toBe(10_000);
	expect(mixed.agentMap.get("w1")?.waitMs).toBe(0);
});

it("activity: started cancelled or stopped history excludes queue time before startedAt", () => {
	const t0 = 1_760_000_000_000;
	const makeHistory = (taskId: string, outcome: TaskHistoryRecord["outcome"]): TaskHistoryRecord => ({
		version: 1,
		taskId,
		assigner: "boss",
		assignerLabel: "boss",
		target: "w1",
		targetLabel: "Alex",
		department: "",
		text: "task",
		outcome,
		createdAt: t0,
		startedAt: t0 + 60_000,
		finishedAt: t0 + 90_000,
		durationMs: 90_000,
		closedBy: "boss",
		closedByLabel: "boss",
	});

	for (const outcome of ["cancelled", "stopped"] as const) {
		const act = buildTeamActivity({ traces: [], metrics: [], taskHistory: [makeHistory(`h-${outcome}`, outcome)] });
		expect(act.staffTasksTotal).toBe(1);
		expect(act.staffTasksCancelled).toBe(1);
		expect(act.effectiveWallMs).toBe(30_000);
		expect(act.staffTaskWorkMs).toBe(30_000);
		expect(act.agentMap.get("w1")?.runningMs).toBe(30_000);
		expect(act.agentMap.get("w1")?.waitMs).toBe(0);
	}

	// When metrics already describe the same task, history must not overwrite its real work window.
	const mixed = buildTeamActivity({
		traces: [],
		metrics: [
			{
				version: 1,
				taskId: "h-cancelled",
				member: "w1",
				codename: "Alex",
				role: "worker",
				department: "",
				status: "done",
				startedAt: t0 + 60_000,
				finishedAt: t0 + 90_000,
				durationMs: 30_000,
				usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, total: 20 },
				cost: 0.01,
				worktree: false,
				retries: 0,
				round: 1,
			},
		],
		taskHistory: [makeHistory("h-cancelled", "cancelled")],
	});
	expect(mixed.staffTaskWorkMs).toBe(30_000);
	expect(mixed.agentMap.get("w1")?.runningMs).toBe(30_000);
	expect(mixed.agentMap.get("w1")?.waitMs).toBe(0);
	expect(mixed.staffTasksCancelled).toBe(1);
});

it("activity: queued live tasks keep their counts without a timeline interval", () => {
	const t0 = 1_760_000_000_000;
	const queued: InFlightTaskRecord = {
		taskId: "q1",
		assigner: "boss",
		assignerLabel: "boss",
		target: "w1",
		targetLabel: "Alex",
		department: "",
		state: "queued",
		text: "task",
		createdAt: t0,
	};
	const act = buildTeamActivity({ traces: [], metrics: [], tasks: [queued], now: t0 + 11_000 });
	expect(act.source).toBe("metrics");
	expect(act.hasTimeline).toBe(false);
	expect(act.staffTasksTotal).toBe(1);
	expect(act.staffTasksLive).toBe(1);
});

it("activity: handles empty inputs cleanly with zero NaN", () => {
	const act = buildTeamActivity({ traces: [], metrics: [] });
	expect(act.hasTimeline).toBe(false);
	expect(act.source).toBe("none");
	expect(act.avgParallelism).toBe(0);
	expect(act.staffRunningRate).toBeUndefined();
	expect(sampleTeamTimeline(act, 40).lanes).toEqual([]);
});

it("activity: narrow timeline sampling preserves the first and latest active spans", () => {
	const t0 = 1_760_000_000_000;
	const gap = 15 * 60 * 1000;
	const traces: TokenTraceRecord[] = [];
	for (let i = 0; i < 23; i++) {
		const isLast = i === 22;
		traces.push(
			makeTurn({
				agentName: isLast ? "n" : "w1",
				codename: isLast ? "N" : "W1",
				ts: t0 + i * gap + 1_000,
				durationMs: 1_000,
			}),
		);
	}
	const act = buildTeamActivity({ traces, metrics: [], silentGapMs: 10 * 60 * 1000 });
	expect(act.activeSpans).toHaveLength(23);
	const lastSpan = act.activeSpans[22]!;

	const sampled = sampleTeamTimeline(act, 22);
	expect(sampled.cols).toBe(22);
	expect(sampled.timeTicks.at(-1)).toEqual({ col: 21, ts: lastSpan[1] });
	expect(sampled.concurrencySeries[0]).toBeGreaterThan(0);
	expect(sampled.concurrencySeries[21]).toBeGreaterThan(0);

	const w1 = sampled.lanes.find((lane) => lane.codename === "W1")!;
	const n = sampled.lanes.find((lane) => lane.codename === "N")!;
	expect(w1.cells[0]).not.toBe("absent");
	expect(n.cells[21]).not.toBe("absent");
});
