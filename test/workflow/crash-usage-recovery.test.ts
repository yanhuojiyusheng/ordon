import { mkdirSync, rmSync } from "node:fs";
import { expect, it } from "vitest";
import { loadTeam, saveTeam } from "../../src/team/team.js";
import { appendTaskMetric, readTaskMetrics } from "../../src/workflow/metrics.js";
import { OrdonRuntime } from "../../src/workflow/runtime.js";
import { writeTaskLedger } from "../../src/workflow/task-store.js";
import { aggregatePreCrashTraceUsage, TaskUsageTracker } from "../../src/workflow/task-usage.js";
import { appendTokenTrace, type TokenTraceRecord } from "../../src/workflow/token-trace.js";
import { freshProject } from "../helpers/fixture.js";
import { hireApproved } from "../helpers/team-factory.js";

function makeTurnTrace(input: {
	member: string;
	generation?: number;
	taskId: string;
	sessionId?: string;
	turnIndex: number;
	ts: number;
	durationMs: number;
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	total?: number;
	cost: number;
	kind?: TokenTraceRecord["kind"];
}): TokenTraceRecord {
	const inp = input.input ?? 1_000;
	const out = input.output ?? 200;
	const cr = input.cacheRead ?? 100_000;
	const cw = input.cacheWrite ?? 0;
	const total = input.total ?? inp + out + cr + cw;
	return {
		version: 1,
		agent: {
			name: input.member,
			codename: input.member,
			role: "worker",
			department: "Research",
			generation: input.generation ?? 1,
		},
		taskId: input.taskId,
		kind: input.kind ?? "turn",
		ts: input.ts,
		sessionId: input.sessionId ?? "sess-1",
		turnIndex: input.turnIndex,
		durationMs: input.durationMs,
		trigger: { kind: "user" },
		action: { stopReason: "endTurn", textChars: 0, thinkingChars: 0, toolCalls: [] },
		compression: { kind: "none" },
		usage: {
			input: inp,
			output: out,
			cacheRead: cr,
			cacheWrite: cw,
			total,
			cost: input.cost,
		},
	};
}

it("aggregatePreCrashTraceUsage: accumulates active time per sessionId / turnIndex with wraparound segments and strictly filters stale rework turns and generations", () => {
	const t0 = 1_796_720_000_000;
	const traces: TokenTraceRecord[] = [
		// Round 1 before the rework (ts <= afterTs, must be excluded)
		makeTurnTrace({ member: "yan", taskId: "t-wave2c", turnIndex: 0, ts: t0 - 60_000, durationMs: 5_000, cacheRead: 999_000, cost: 0.5 }),
		// Same-name member of a different generation (generation=2, must be excluded)
		makeTurnTrace({ member: "yan", generation: 2, taskId: "t-wave2c", turnIndex: 0, ts: t0 + 10_000, durationMs: 5_000, cacheRead: 888_000, cost: 0.4 }),
		// Segment 1 before the crash (20-minute active window: t0..t0+1_200_000)
		makeTurnTrace({ member: "yan", taskId: "t-wave2c", turnIndex: 0, ts: t0 + 5_000, durationMs: 5_000, input: 10_000, output: 1_000, cacheRead: 1_000_000, cost: 0.05 }),
		makeTurnTrace({ member: "yan", taskId: "t-wave2c", turnIndex: 1, ts: t0 + 1_200_000, durationMs: 10_000, input: 20_000, output: 2_000, cacheRead: 2_000_000, cost: 0.08 }),
		// Bypass side_usage consumption (inside the same segment)
		makeTurnTrace({ member: "yan", taskId: "t-wave2c", kind: "side_usage", turnIndex: 1, ts: t0 + 1_200_000, durationMs: 1_000, input: 5_000, output: 500, cacheRead: 0, cost: 0.01 }),
		// After the 50-minute WSL downtime gap, another 2 minutes ran before the second crash (same sessionId, but turnIndex wrapped back to 0)
		makeTurnTrace({ member: "yan", taskId: "t-wave2c", turnIndex: 0, ts: t0 + 4_205_000, durationMs: 5_000, input: 5_000, output: 500, cacheRead: 500_000, cost: 0.02 }),
		makeTurnTrace({ member: "yan", taskId: "t-wave2c", turnIndex: 1, ts: t0 + 4_320_000, durationMs: 8_000, input: 5_000, output: 500, cacheRead: 500_000, cost: 0.02 }),
	];

	const agg = aggregatePreCrashTraceUsage(traces, {
		member: "yan",
		generation: 1,
		taskId: "t-wave2c",
		afterTs: t0 - 30_000,
	});
	expect(agg).toBeDefined();
	expect(agg?.turns).toBe(4);
	expect(agg?.usage.cacheRead).toBe(4_000_000);
	expect(agg?.usage.input).toBe(45_000);
	expect(agg?.usage.output).toBe(4_500);
	expect(agg?.usage.total).toBe(4_049_500);
	expect(agg?.cost).toBeCloseTo(0.18, 6);
	// Segment 1 of 1_200_000ms + segment 2 of 120_000ms = 1_320_000ms — the 50-minute (3_000_000ms) downtime gap is excluded!
	expect(agg?.activeDurationMs).toBe(1_320_000);
});

it("after an ungraceful crash restart, unsettled usage is backfilled from token-trace, increments are added when the resumed task finishes, and downtime windows are excluded", async () => {
	const { dir, paths } = freshProject("crash-usage-recovery-e2e");
	try {
		const rt1 = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
		await hireApproved(rt1, [{ name: "yan", codename: "Alex", role: "worker" }]);
		rt1.stop();

		const now = Date.now();
		// Simulate a task started 75 minutes ago: 2 rounds ran in the first 20 minutes (9_476_334 tok / $0.1347 in total), then a crash and 50 minutes of downtime, with no pause.json
		const startTs = now - 75 * 60_000;
		const crashLastTurnTs = startTs + 20 * 60_000;
		const taskId = "t-wave2c-crash";

		// 1) team.json already holds the pre-crash cumulative usage (including this task's 9.48M from the first 20 minutes)
		const team = loadTeam(paths);
		const member = team.members.yan!;
		member.usage = { input: 200_000, output: 50_000, cacheRead: 9_226_334, cacheWrite: 0, total: 9_476_334 };
		member.cost = 0.1347;
		member.usageWatermark = { usage: { ...member.usage }, cost: 0.1347 };
		saveTeam(paths, team);

		// 2) tasks.json still has an unsettled active task (no metricStatus)
		writeTaskLedger(
			paths,
			new Map([
				[
					taskId,
					{
						taskId,
						target: "yan",
						assigner: "boss",
						assignerLabel: "boss",
						text: "Wave 2C migration",
						state: "active",
						generation: 1,
						createdAt: startTs,
						reportPath: `${paths.root}/deliverables/${taskId}.md`,
					},
				],
			]),
		);

		// 3) token-trace.jsonl persisted the two rounds of stream before the crash
		mkdirSync(paths.logs, { recursive: true });
		appendTokenTrace(
			paths,
			makeTurnTrace({
				member: "yan",
				taskId,
				turnIndex: 0,
				ts: startTs + 5_000,
				durationMs: 5_000,
				input: 100_000,
				output: 20_000,
				cacheRead: 4_000_000,
				total: 4_120_000,
				cost: 0.06,
			}),
		);
		appendTokenTrace(
			paths,
			makeTurnTrace({
				member: "yan",
				taskId,
				turnIndex: 1,
				ts: crashLastTurnTs,
				durationMs: 10_000,
				input: 100_000,
				output: 30_000,
				cacheRead: 5_226_334,
				total: 5_356_334,
				cost: 0.0747,
			}),
		);

		// 4) Simulate a restart: a brand-new OrdonRuntime cold start (no pause.json)
		const rt2 = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
		try {
			// After the restart simulate incremental usage (the new session ran another 531_184 tok / $0.0146)
			const resumedAt = Date.now();
			const afterUsage = {
				usage: { input: 220_000, output: 61_184, cacheRead: 9_726_334, cacheWrite: 0, total: 10_007_518 },
				cost: 0.1493,
			};
			// Update disk and in-memory usage (simulating absorbUsage receiving the increment after a restart)
			const team2 = loadTeam(paths);
			team2.members.yan!.usage = afterUsage.usage;
			team2.members.yan!.cost = afterUsage.cost;
			team2.members.yan!.usageWatermark = { usage: afterUsage.usage, cost: afterUsage.cost };
			saveTeam(paths, team2);
			rt2.reload();

			// Simulate activating that task after the restart, pushing the increment, then boss settling it
			const tracker = (rt2 as unknown as { usageTracker: TaskUsageTracker }).usageTracker;
			tracker.activatePrimary(
				taskId,
				{ member: "yan", generation: 1, role: "worker", department: "", worktree: false, startedAt: startTs },
				{ usage: member.usage, cost: member.cost },
				resumedAt,
			);
			tracker.observeUsage("yan", 1, afterUsage, resumedAt + 120_000);

			const finished = await rt2.finishTask("boss", taskId, { summary: "Wave 2C complete" });
			expect(finished.ok, finished.message).toBe(true);

			const metrics = readTaskMetrics(paths).filter((m) => m.taskId === taskId);
			expect(metrics.length).toBe(1);
			const row = metrics[0]!;
			// Before the crash 9_476_334 + 531_184 after the restart = 10_007_518: not one token lost!
			expect(row.usage.total).toBe(10_007_518);
			expect(row.usage.cacheRead).toBe(9_726_334);
			expect(row.cost).toBeCloseTo(0.1493, 6);
			// The real active duration is about 20 minutes (1_200_000ms), nowhere near 75 minutes (4_500_000ms)!
			expect(row.durationMs).toBeGreaterThanOrEqual(20 * 60_000);
			expect(row.durationMs).toBeLessThan(25 * 60_000);
		} finally {
			rt2.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("the suspended backfill bucket does not grab usage from other new tasks, and finishing directly without resuming still settles the pre-crash usage in full", async () => {
	const tracker = new TaskUsageTracker();
	const base = { usage: { input: 50_000, output: 10_000, cacheRead: 2_000_000, cacheWrite: 0, total: 2_060_000 }, cost: 0.04 };
	const t0 = 1_796_720_000_000;
	tracker.seedRehydratedTask(
		"t-crashed",
		{ member: "lu", generation: 1, role: "worker", department: "Research", worktree: true, startedAt: t0 },
		base,
		base,
		{ priorDurationMs: 600_000, reportedDone: false, now: t0 + 3_600_000 },
	);

	// Another new task t-other ran 100K tok / $0.002 first: it must never be attributed to the paused t-crashed
	const tOtherStart = t0 + 3_610_000;
	tracker.activatePrimary(
		"t-other",
		{ member: "lu", generation: 1, role: "worker", department: "Research", worktree: false, startedAt: tOtherStart },
		base,
		tOtherStart,
	);
	const afterOther = {
		usage: { input: 60_000, output: 12_000, cacheRead: 2_088_000, cacheWrite: 0, total: 2_160_000 },
		cost: 0.042,
	};
	const settledOther = tracker.consumeTask("lu", 1, "t-other", afterOther, tOtherStart + 30_000);
	expect(settledOther?.usage.total).toBe(100_000);
	expect(settledOther?.cost).toBeCloseTo(0.002, 6);
	expect(settledOther?.durationMs).toBeUndefined();

	// t-crashed is then settled by boss without resuming: it writes the pre-crash 2_060_000 tok / $0.04 and 600_000ms in full (excluding the one-hour downtime)
	const settledCrashed = tracker.consumeTask("lu", 1, "t-crashed", afterOther, t0 + 3_700_000);
	expect(settledCrashed?.usage.total).toBe(2_060_000);
	expect(settledCrashed?.cost).toBeCloseTo(0.04, 6);
	expect(settledCrashed?.durationMs).toBe(600_000);
});

it("double-count prevention: a reworked task restart backfills only new rounds after the last metrics.jsonl write, and a done task already on disk with no new trace is not charged twice", async () => {
	const { dir, paths } = freshProject("crash-usage-no-double-count");
	try {
		const rt1 = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
		await hireApproved(rt1, [{ name: "lu", codename: "Lou", role: "worker" }]);
		rt1.stop();

		const t0 = Date.now() - 40 * 60_000;
		const round1End = t0 + 10 * 60_000;
		const round2Crash = t0 + 15 * 60_000;
		const taskId = "t-rework-crash";
		const doneTaskId = "t-already-settled";

		// 1) metrics.jsonl already holds round 1 (t-rework-crash) and an already-settled task (t-already-settled)
		appendTaskMetric(paths, {
			version: 1,
			taskId,
			member: "lu",
			codename: "Lou",
			role: "worker",
			department: "",
			status: "done",
			startedAt: t0,
			finishedAt: round1End,
			durationMs: 10 * 60_000,
			usage: { input: 50_000, output: 10_000, cacheRead: 1_000_000, cacheWrite: 0, total: 1_060_000 },
			cost: 0.05,
			worktree: true,
			retries: 0,
		});
		appendTaskMetric(paths, {
			version: 1,
			taskId: doneTaskId,
			member: "lu",
			codename: "Lou",
			role: "worker",
			department: "",
			status: "done",
			startedAt: t0,
			finishedAt: round1End,
			durationMs: 10 * 60_000,
			usage: { input: 10_000, output: 2_000, cacheRead: 200_000, cacheWrite: 0, total: 212_000 },
			cost: 0.01,
			worktree: false,
			retries: 0,
		});

		// 2) token-trace.jsonl holds both round 1 (<= round1End) and rework round 2 (> round1End)
		mkdirSync(paths.logs, { recursive: true });
		appendTokenTrace(
			paths,
			makeTurnTrace({ member: "lu", taskId, turnIndex: 0, ts: t0 + 5_000, durationMs: 5_000, input: 50_000, output: 10_000, cacheRead: 1_000_000, total: 1_060_000, cost: 0.05 }),
		);
		appendTokenTrace(
			paths,
			makeTurnTrace({ member: "lu", taskId, turnIndex: 1, ts: round2Crash, durationMs: 8_000, input: 20_000, output: 5_000, cacheRead: 500_000, total: 525_000, cost: 0.015 }),
		);
		appendTokenTrace(
			paths,
			makeTurnTrace({ member: "lu", taskId: doneTaskId, turnIndex: 0, ts: t0 + 5_000, durationMs: 5_000, input: 10_000, output: 2_000, cacheRead: 200_000, total: 212_000, cost: 0.01 }),
		);

		writeTaskLedger(
			paths,
			new Map([
				[
					taskId,
					{
						taskId,
						target: "lu",
						assigner: "boss",
						assignerLabel: "boss",
						text: "crashed while reworking",
						state: "active",
						generation: 1,
						createdAt: t0,
						reportPath: `${paths.root}/deliverables/${taskId}.md`,
					},
				],
				[
					doneTaskId,
					{
						taskId: doneTaskId,
						target: "lu",
						assigner: "boss",
						assignerLabel: "boss",
						text: "settled but not closed",
						state: "pending_review",
						reportedDone: true,
						metricStatus: "done",
						generation: 1,
						createdAt: t0,
						reportPath: `${paths.root}/deliverables/${doneTaskId}.md`,
					},
				],
			]),
		);

		const rt2 = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
		try {
			const tracker = (rt2 as unknown as { usageTracker: TaskUsageTracker }).usageTracker;
			// doneTaskId already has metrics.jsonl and no new trace => create no bucket, and finish_task writes no duplicate metrics
			expect(tracker.hasUnsettledBucket("lu", 1, doneTaskId)).toBe(false);
			const finDone = await rt2.finishTask("boss", doneTaskId, { summary: "acceptance" });
			expect(finDone.ok, finDone.message).toBe(true);
			expect(readTaskMetrics(paths).filter((m) => m.taskId === doneTaskId).length).toBe(1);

			// taskId backfills rework round 2 only (525_000 tok / $0.015), never counting round 1 (1_060_000 / $0.05) again
			expect(tracker.hasUnsettledBucket("lu", 1, taskId)).toBe(true);
			const finRework = await rt2.finishTask("boss", taskId, { summary: "rework acceptance" });
			expect(finRework.ok, finRework.message).toBe(true);
			const reworkRows = readTaskMetrics(paths).filter((m) => m.taskId === taskId);
			expect(reworkRows.length).toBe(2);
			expect(reworkRows[1]?.usage.total).toBe(525_000);
			expect(reworkRows[1]?.cost).toBeCloseTo(0.015, 6);
			expect(reworkRows[1]?.durationMs).toBe(8_000);
		} finally {
			rt2.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("reload boundary: when token-trace.jsonl recorded a turn whose usage had not yet reached team.json, post-restart absorbUsage catch-up does not double-count that turn", async () => {
	const { dir, paths } = freshProject("crash-usage-no-boundary-double");
	try {
		const rt1 = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
		await hireApproved(rt1, [{ name: "cory", codename: "Cory", role: "worker" }]);
		rt1.stop();

		const t0 = Date.now() - 10 * 60_000;
		const taskId = "t-reload-boundary";
		// team.json absorbed turn 0 (100_000 tok / $0.01), but reload/crash occurred before turn 1 (51_327 tok / $0.002366) updated team.json.
		const team = loadTeam(paths);
		const turn0Usage = { input: 20_000, output: 1_000, cacheRead: 79_000, cacheWrite: 0, total: 100_000 };
		team.members.cory!.usage = { ...turn0Usage };
		team.members.cory!.cost = 0.01;
		team.members.cory!.usageWatermark = { usage: { ...turn0Usage }, cost: 0.01 };
		saveTeam(paths, team);

		// token-trace.jsonl already has BOTH turn 0 and turn 1 (total 151_327 tok / $0.012366).
		mkdirSync(paths.logs, { recursive: true });
		appendTokenTrace(
			paths,
			makeTurnTrace({ member: "cory", taskId, turnIndex: 0, ts: t0 + 5_000, durationMs: 5_000, input: 20_000, output: 1_000, cacheRead: 79_000, total: 100_000, cost: 0.01 }),
		);
		appendTokenTrace(
			paths,
			makeTurnTrace({ member: "cory", taskId, turnIndex: 1, ts: t0 + 15_000, durationMs: 4_000, input: 14_271, output: 192, cacheRead: 36_864, total: 51_327, cost: 0.002366 }),
		);

		writeTaskLedger(
			paths,
			new Map([
				[
					taskId,
					{
						taskId,
						target: "cory",
						assigner: "boss",
						assignerLabel: "boss",
						text: "active across reload",
						state: "active",
						generation: 1,
						createdAt: t0,
						reportPath: `${paths.root}/deliverables/${taskId}.md`,
					},
				],
			]),
		);

		let memberEventHandler: ((member: string, event: unknown) => void) | undefined;
		const rt2 = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
		rt2.pool.say = async () => {};
		rt2.pool.insert = async () => "";
		rt2.pool.setContext = async () => {};
		rt2.pool.setMemberDir = async () => {};
		rt2.pool.releaseMemberDir = async () => {};
		rt2.pool.onMemberEvent = (fn) => {
			memberEventHandler = fn as (member: string, event: unknown) => void;
		};
		try {
			rt2.start();
			// Post-restart turn 2 adds 50_161 tok / $0.005469 on top of session.jsonl's cumulative 151_327 -> cumulative 201_488 / $0.017835.
			const tracker = (rt2 as unknown as { usageTracker: TaskUsageTracker }).usageTracker;
			tracker.activatePrimary(
				taskId,
				{ member: "cory", generation: 1, role: "worker", department: "", worktree: false, startedAt: t0 },
				{ usage: turn0Usage, cost: 0.01 },
				Date.now(),
			);
			memberEventHandler!("cory", {
				kind: "usage",
				generation: 1,
				usage: { input: 69_810, output: 1_350, cacheRead: 130_328, cacheWrite: 0, total: 201_488 },
				cost: 0.017835,
			});

			const finished = await rt2.finishTask("boss", taskId, { summary: "done after reload" });
			expect(finished.ok, finished.message).toBe(true);
			const rows = readTaskMetrics(paths).filter((m) => m.taskId === taskId);
			expect(rows).toHaveLength(1);
			// Must equal exact 100_000 + 51_327 + 50_161 = 201_488 (NOT 252_815 with turn 1 double-counted!).
			expect(rows[0]!.usage.total).toBe(201_488);
			expect(rows[0]!.cost).toBeCloseTo(0.017835, 6);
		} finally {
			rt2.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
