import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ordonPaths } from "../../src/project/paths.ts";
import type { RackEvent } from "../../src/rack/rack-protocol.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { ZERO_USAGE, type Member, type MemberUsage } from "../../src/team/types.ts";
import { buildCostGoalRows, buildCostSnapshot } from "../../src/tui/cost/model.ts";
import { readTaskMetrics, renderCostReport, summarizeTaskMetrics, type TaskMetricRecord } from "../../src/workflow/metrics.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import type { TaskHistoryRecord } from "../../src/workflow/task-history.ts";
import { writeTaskLedger } from "../../src/workflow/task-store.ts";
import { appendTokenTrace, type TokenTraceRecord } from "../../src/workflow/token-trace.ts";
import { freshProject } from "../helpers/fixture.ts";
import { hireApproved } from "../helpers/team-factory.ts";
import { buildSampleTeam, deferred, initGitRepo, rtOf, type TestRuntime, waitFor } from "./_task-model-fixture.ts";

function stubPoolBasics(rt: TestRuntime): void {
	rt.pool.setContext = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => ({ confirmed: true });
	rt.pool.insert = async () => "";
	rt.pool.say = async () => {};
	rt.pool.abort = async () => {};
}

function makeTurnTrace(input: {
	member: string;
	taskId: string;
	turnIndex: number;
	ts: number;
	durationMs: number;
	input: number;
	output: number;
	cacheRead: number;
	cost: number;
}): TokenTraceRecord {
	const total = input.input + input.output + input.cacheRead;
	return {
		version: 1,
		agent: {
			name: input.member,
			codename: input.member,
			role: "manager",
			department: "fix",
			generation: 1,
		},
		taskId: input.taskId,
		kind: "turn",
		ts: input.ts,
		sessionId: "sess-crash-cancel",
		turnIndex: input.turnIndex,
		durationMs: input.durationMs,
		trigger: { kind: "user" },
		action: { stopReason: "endTurn", textChars: 0, thinkingChars: 0, toolCalls: [] },
		compression: { kind: "none" },
		usage: {
			input: input.input,
			output: input.output,
			cacheRead: input.cacheRead,
			cacheWrite: 0,
			total,
			cost: input.cost,
		},
	};
}

it("cancelled-metrics/manager-round: cancelling an in-flight manager round records its full usage as cancelled", async () => {
	const dir = initGitRepo("ordon-cancel-reworked-mgr-");
	try {
		const { paths } = buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new OrdonRuntime({ cwd: dir, sessionId: "sess-cancel-mgr", deliverToBoss: () => {} }));
		let usage: MemberUsage = { ...ZERO_USAGE };
		let cost = 0;
		const r3Entered = deferred<void>();
		const r3Release = deferred<void>();
		stubPoolBasics(rt);
		rt.usageOf = () => ({ usage: { ...usage }, cost });
		rt.pool.abort = async () => {
			// Mirror real rack abort: final cumulative usage is flushed before abort replies.
			usage = { input: 4_000_000, output: 175_000, cacheRead: 99_000_000, cacheWrite: 0, total: 103_175_000 };
			cost = 8.07;
			r3Release.resolve();
		};
		rt.pool.runTask = async (name, _prompt, _timeout, signal) => {
			// Long-running coordination round that stays waiting until boss cancels it.
			usage = { input: 3_500_000, output: 150_000, cacheRead: 90_000_000, cacheWrite: 0, total: 93_650_000 };
			cost = 7.4;
			rt.tracker.observe(name, { kind: "waiting" });
			r3Entered.resolve();
			await r3Release.promise;
			if (signal?.aborted) return { status: "failed", text: "", error: "cancelled" };
			return { status: "done", text: "unexpected" };
		};
		rt.start();

		const rootTask = await rt.createTask("boss", "Coordinate full delivery", "boss", undefined, { title: "Root goal" });
		const mgrTask = await rt.createTask("m_fix", "Coordinate fix department", "boss", undefined, {
			title: "Fix coordination",
			parentTaskId: rootTask.taskId,
		});
		await r3Entered.promise;

		const cancelled = await rt.finishTask("boss", mgrTask.taskId, { outcome: "cancelled", summary: "stop remaining work" });
		expect(cancelled.ok, cancelled.message).toBe(true);

		const rows = readTaskMetrics(paths).filter((row) => row.taskId === mgrTask.taskId);
		expect(rows.length, `expected 1 cancelled round: ${JSON.stringify(rows)}`).toBe(1);
		expect(rows[0]?.status).toBe("cancelled");
		expect(rows[0]?.round).toBe(1);
		expect(rows[0]?.usage.total).toBe(103_175_000);
		expect(rows[0]?.cost).toBeCloseTo(8.07, 6);
		expect(rows[0]?.parentTaskId).toBe(rootTask.taskId);
		expect(rows[0]?.rootTaskId).toBe(rootTask.taskId);

		const summary = summarizeTaskMetrics(rows);
		expect(summary.totalTasks).toBe(1);
		expect(summary.doneTasks).toBe(0);
		expect(summary.failedTasks).toBe(0);
		expect(summary.cancelledTasks).toBe(1);
		expect(summary.unknownTasks).toBe(0);
		expect(summary.reworkRounds).toBe(0);
		expect(summary.reworkedTasks).toBe(0);
		expect(summary.byRole[0]?.cancelled).toBe(1);
		expect(summary.byRole[0]?.usage.total).toBe(103_175_000);
		expect(summary.byRole[0]?.cost).toBeCloseTo(8.07, 6);

		// Goal tree and cost reports must include the cancelled round's spend and roll it up to the root goal.
		const { rows: goalRows } = buildCostGoalRows({ metrics: rows });
		const mgrGoal = goalRows.find((row) => row.taskId === mgrTask.taskId);
		expect(mgrGoal?.ownTokens).toBe(103_175_000);
		expect(mgrGoal?.ownCost).toBeCloseTo(8.07, 6);

		const plainEn = renderCostReport({ members: [], metrics: rows, detail: true, lang: "en" }).join("\n");
		expect(plainEn).toContain("cancelled 1");
		expect(plainEn).toContain("/cancelled 1");

		const snap = buildCostSnapshot({
			members: [{ who: "Wade(m_fix)", name: "m_fix", role: "manager", tokens: 103_175_000, cost: 8.07, usage }],
			metrics: rows,
			traces: [],
		});
		expect(snap.agents.find((agent) => agent.name === "m_fix")?.cancelled).toBe(1);
		expect(snap.agents.find((agent) => agent.name === "m_fix")?.failed).toBe(0);

		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("cancelled-metrics/concurrent-manager-tasks: cancelling multiple concurrent manager tasks one by one conserves 100% of accumulated usage", async () => {
	const dir = initGitRepo("ordon-cancel-concurrent-mgr-");
	try {
		const { paths } = buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new OrdonRuntime({ cwd: dir, sessionId: "sess-cancel-conc", deliverToBoss: () => {} }));
		let usage: MemberUsage = { ...ZERO_USAGE };
		let cost = 0;
		const entered = deferred<void>();
		const release = deferred<void>();
		stubPoolBasics(rt);
		rt.usageOf = () => ({ usage: { ...usage }, cost });
		rt.pool.abort = async () => {
			release.resolve();
		};
		rt.pool.runTask = async (name, _prompt, _timeout, signal) => {
			usage = { input: 100_000, output: 10_000, cacheRead: 2_890_000, cacheWrite: 0, total: 3_000_000 };
			cost = 0.3;
			rt.tracker.observe(name, { kind: "waiting" });
			entered.resolve();
			await release.promise;
			if (signal?.aborted) return { status: "failed", text: "", error: "cancelled" };
			return { status: "done", text: "done" };
		};
		rt.start();

		const t1 = await rt.createTask("m_rev", "Primary audit coordination");
		await entered.promise;

		// Mount two concurrent tasks onto the same non-writing manager.
		const t2 = await rt.createTask("m_rev", "Concurrent audit stream A");
		const t3 = await rt.createTask("m_rev", "Concurrent audit stream B");

		// Simulate further coordination turns shared across all three tasks.
		usage = { input: 400_000, output: 40_000, cacheRead: 11_560_000, cacheWrite: 0, total: 12_000_000 };
		cost = 1.2;

		const c1 = await rt.finishTask("boss", t1.taskId, { outcome: "cancelled", summary: "cancel primary" });
		const c2 = await rt.finishTask("boss", t2.taskId, { outcome: "cancelled", summary: "cancel stream A" });
		const c3 = await rt.finishTask("boss", t3.taskId, { outcome: "cancelled", summary: "cancel stream B" });
		expect(c1.ok && c2.ok && c3.ok, `all cancellations must succeed: ${JSON.stringify([c1, c2, c3])}`).toBe(true);

		const rows = readTaskMetrics(paths).filter((row) => row.member === "m_rev");
		expect(rows.length, `all 3 cancelled tasks must land in metrics.jsonl: ${JSON.stringify(rows)}`).toBe(3);
		expect(rows.every((row) => row.status === "cancelled")).toBe(true);
		const totalTok = rows.reduce((sum, row) => sum + row.usage.total, 0);
		const totalCost = rows.reduce((sum, row) => sum + row.cost, 0);
		expect(totalTok).toBe(12_000_000);
		expect(totalCost).toBeCloseTo(1.2, 6);

		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("cancelled-metrics/reported-and-zero-guards: cancelling a reported-but-unsettled task books its usage as cancelled, while zero-usage queued or already-settled tasks write no phantom row", async () => {
	const dir = initGitRepo("ordon-cancel-guards-");
	try {
		const { paths } = buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new OrdonRuntime({ cwd: dir, sessionId: "sess-cancel-guards", deliverToBoss: () => {} }));
		let usage: MemberUsage = { ...ZERO_USAGE };
		let cost = 0;
		const entered = deferred<void>();
		const release = deferred<void>();
		let mode: "hold" | "immediate" = "hold";
		stubPoolBasics(rt);
		rt.usageOf = () => ({ usage: { ...usage }, cost });
		rt.pool.abort = async () => {
			release.resolve();
		};
		rt.pool.runTask = async (_name, _prompt, _timeout, signal) => {
			if (mode === "immediate") {
				usage = { input: 20_000, output: 2_000, cacheRead: 78_000, cacheWrite: 0, total: 100_000 };
				cost = 0.05;
				return { status: "done", text: "round 1 finished" };
			}
			usage = { input: 50_000, output: 5_000, cacheRead: 445_000, cacheWrite: 0, total: 500_000 };
			cost = 0.2;
			entered.resolve();
			await release.promise;
			if (signal?.aborted) return { status: "failed", text: "", error: "cancelled" };
			return { status: "done", text: "done" };
		};
		rt.start();

		// 1) Task t1 reports done (bucket sits in `reported`), queued t2 never runs (0 tokens).
		const t1 = await rt.createTask("w1", "task reported before cancel");
		await entered.promise;
		const t2 = await rt.createTask("w1", "queued task never executed");
		rt.delivery.deliverReport(loadTeam(paths).members.w1 as Member, {
			kind: "report",
			generation: 1,
			reportKind: "done",
			taskId: t1.taskId,
			text: "draft ready",
		} as unknown as Parameters<typeof rt.delivery.deliverReport>[1]);

		// Cancel never-started t2 first: must not write a phantom 0-token row.
		const cancelQueued = await rt.finishTask("boss", t2.taskId, { outcome: "cancelled" });
		expect(cancelQueued.ok, cancelQueued.message).toBe(true);
		expect(readTaskMetrics(paths).filter((row) => row.taskId === t2.taskId)).toHaveLength(0);

		// Cancel reported-but-unsettled t1: must record its real 500k/$0.20 as status="cancelled".
		const cancelReported = await rt.finishTask("boss", t1.taskId, { outcome: "cancelled", summary: "rejected" });
		expect(cancelReported.ok, cancelReported.message).toBe(true);
		const t1Rows = readTaskMetrics(paths).filter((row) => row.taskId === t1.taskId);
		expect(t1Rows).toHaveLength(1);
		expect(t1Rows[0]?.status).toBe("cancelled");
		expect(t1Rows[0]?.usage.total).toBe(500_000);
		expect(t1Rows[0]?.cost).toBeCloseTo(0.2, 6);

		// 2) Task t3 settles normally first (metricStatus="done"), then boss cancels without rework: must not add a duplicate 0-token row or inflate reworkRounds.
		mode = "immediate";
		usage = { ...ZERO_USAGE };
		cost = 0;
		const t3 = await rt.createTask("w2", "settled round then cancelled");
		await rt.settlePending(3000);
		expect(readTaskMetrics(paths).filter((row) => row.taskId === t3.taskId)).toHaveLength(1);

		const cancelSettled = await rt.finishTask("boss", t3.taskId, { outcome: "cancelled", summary: "discarded after review" });
		expect(cancelSettled.ok, cancelSettled.message).toBe(true);
		const t3Rows = readTaskMetrics(paths).filter((row) => row.taskId === t3.taskId);
		expect(t3Rows, `cancelling an already-settled task with 0 new usage must not emit a duplicate row: ${JSON.stringify(t3Rows)}`).toHaveLength(1);
		expect(summarizeTaskMetrics(t3Rows).reworkRounds).toBe(0);

		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("cancelled-metrics/crash-rehydrated-suspended: cancelling a crash-recovered task without resuming records pre-crash usage and active duration as cancelled", async () => {
	const { dir, paths } = freshProject("cancel-crash-rehydrated");
	try {
		const rt1 = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
		await hireApproved(rt1, [{ name: "lead", codename: "Lead", role: "manager", department: "eng" }]);
		rt1.stop();

		const now = Date.now();
		const startTs = now - 90 * 60_000;
		const lastTurnTs = startTs + 15 * 60_000;
		const taskId = "t-crash-then-cancel";

		const team = loadTeam(paths);
		const member = team.members.lead!;
		member.usage = { input: 300_000, output: 40_000, cacheRead: 8_000_000, cacheWrite: 0, total: 8_340_000 };
		member.cost = 0.72;
		member.usageWatermark = { usage: { ...member.usage }, cost: 0.72 };
		saveTeam(paths, team);

		writeTaskLedger(
			paths,
			new Map([
				[
					taskId,
					{
						taskId,
						target: "lead",
						assigner: "boss",
						assignerLabel: "boss",
						text: "Long manager coordination before crash",
						state: "active",
						generation: 1,
						createdAt: startTs,
						reportPath: `${paths.root}/deliverables/${taskId}.md`,
					},
				],
			]),
		);

		mkdirSync(paths.logs, { recursive: true });
		appendTokenTrace(
			paths,
			makeTurnTrace({
				member: "lead",
				taskId,
				turnIndex: 0,
				ts: startTs + 10_000,
				durationMs: 10_000,
				input: 100_000,
				output: 15_000,
				cacheRead: 3_000_000,
				cost: 0.25,
			}),
		);
		appendTokenTrace(
			paths,
			makeTurnTrace({
				member: "lead",
				taskId,
				turnIndex: 1,
				ts: lastTurnTs,
				durationMs: 12_000,
				input: 200_000,
				output: 25_000,
				cacheRead: 5_000_000,
				cost: 0.47,
			}),
		);

		const rt2 = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
		try {
			const cancelled = await rt2.finishTask("boss", taskId, { outcome: "cancelled", summary: "abort after crash" });
			expect(cancelled.ok, cancelled.message).toBe(true);

			const rows = readTaskMetrics(paths).filter((row) => row.taskId === taskId);
			expect(rows).toHaveLength(1);
			expect(rows[0]?.status).toBe("cancelled");
			expect(rows[0]?.usage.total).toBe(8_340_000);
			expect(rows[0]?.cost).toBeCloseTo(0.72, 6);
			// Active duration should be ~15m (excluding the 75m crash downtime).
			expect(rows[0]?.durationMs).toBeGreaterThanOrEqual(15 * 60_000 - 1_000);
			expect(rows[0]?.durationMs).toBeLessThan(20 * 60_000);
		} finally {
			rt2.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("cancelled-metrics/stop-and-fire-inflight: stopWork and fire record in-flight unreported task usage as cancelled", async () => {
	const runCase = async (action: "stop" | "fire") => {
		const dir = mkdtempSync(join(tmpdir(), `ordon-${action}-inflight-metric-`));
		try {
			const { paths } = buildSampleTeam(dir);
			const rt: TestRuntime = rtOf(new OrdonRuntime({ cwd: dir, sessionId: `sess-${action}-inflight`, deliverToBoss: () => {}, onWarning: () => {} }));
			let usage: MemberUsage = { ...ZERO_USAGE };
			let cost = 0;
			const entered = deferred<void>();
			const release = deferred<void>();
			stubPoolBasics(rt);
			rt.usageOf = () => ({ usage: { ...usage }, cost });
			rt.pool.abort = async () => {
				usage = { input: 250_000, output: 25_000, cacheRead: 4_725_000, cacheWrite: 0, total: 5_000_000 };
				cost = 0.65;
				release.resolve();
			};
			rt.pool.runTask = async () => {
				usage = { input: 100_000, output: 10_000, cacheRead: 1_890_000, cacheWrite: 0, total: 2_000_000 };
				cost = 0.25;
				entered.resolve();
				await release.promise;
				return { status: "failed", text: "", error: "stopped" };
			};
			rt.start();

			const task = await rt.createTask("w1", `in-flight task interrupted by ${action}`);
			await entered.promise;

			const res = action === "stop" ? await rt.stopWork("w1") : await rt.fire(["w1"], "boss");
			expect(res.ok, res.message).toBe(true);
			await waitFor(() => !rt.assignedTasks.has(task.taskId), 2_000, "ledger cleared");

			const rows = readTaskMetrics(paths).filter((row) => row.taskId === task.taskId);
			expect(rows, `${action}: in-flight usage must be recorded as cancelled: ${JSON.stringify(rows)}`).toHaveLength(1);
			expect(rows[0]?.status).toBe("cancelled");
			expect(rows[0]?.usage.total).toBe(5_000_000);
			expect(rows[0]?.cost).toBeCloseTo(0.65, 6);

			rt.stop();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	};

	await runCase("stop");
	await runCase("fire");
});

it("cancelled-metrics/boss-root-task: cancelling a boss root task records its incremental usage as cancelled", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-boss-cancel-metric-"));
	try {
		const { paths } = buildSampleTeam(dir);
		let bossUsage: MemberUsage = { input: 10_000, output: 1_000, cacheRead: 90_000, cacheWrite: 0, total: 101_000 };
		let bossCost = 0.04;
		const rt: TestRuntime = rtOf(
			new OrdonRuntime({
				cwd: dir,
				sessionId: "sess-boss-cancel",
				deliverToBoss: () => {},
				getBossUsage: () => ({ usage: { ...bossUsage }, cost: bossCost, model: "openai/gpt-5" }),
			}),
		);
		rt.start();

		const root = await rt.createTask("boss", "Aborted initiative", "boss", undefined, { title: "Aborted goal" });
		bossUsage = { input: 60_000, output: 8_000, cacheRead: 500_000, cacheWrite: 0, total: 568_000 };
		bossCost = 0.22;

		const cancelled = await rt.finishTask("boss", root.taskId, { outcome: "cancelled", summary: "stopped by user" });
		expect(cancelled.ok, cancelled.message).toBe(true);

		const rows = readTaskMetrics(paths).filter((row) => row.taskId === root.taskId);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.role).toBe("boss");
		expect(rows[0]?.status).toBe("cancelled");
		expect(rows[0]?.usage.total).toBe(568_000);
		expect(rows[0]?.cost).toBeCloseTo(0.22, 6);

		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("cancelled-metrics/terminal-history-priority: done metrics overridden by cancelled history keeps usage but reports 0 completed", () => {
	const usage: MemberUsage = { input: 1_000, output: 500, cacheRead: 13_500, cacheWrite: 0, total: 15_000 };
	const metric: TaskMetricRecord = {
		version: 1,
		taskId: "t-late-cancel",
		member: "w1",
		codename: "Lin",
		role: "worker",
		department: "eng",
		status: "done",
		startedAt: 1_000,
		finishedAt: 46_000,
		durationMs: 45_000,
		usage,
		cost: 0.05,
		worktree: false,
		retries: 0,
		round: 1,
	};
	const history: TaskHistoryRecord = {
		version: 1,
		taskId: "t-late-cancel",
		assigner: "boss",
		assignerLabel: "boss",
		target: "w1",
		targetLabel: "Lin",
		department: "eng",
		text: "task settled then cancelled",
		outcome: "cancelled",
		createdAt: 1_000,
		finishedAt: 46_000,
		durationMs: 45_000,
		closedBy: "boss",
		closedByLabel: "boss",
	};

	const summary = summarizeTaskMetrics([metric], [history]);
	expect(summary.totalTasks).toBe(1);
	expect(summary.doneTasks).toBe(0);
	expect(summary.cancelledTasks).toBe(1);
	expect(summary.successRate).toBe(0);
	expect(summary.byRole[0]?.usage.total).toBe(15_000);
	expect(summary.byRole[0]?.cost).toBeCloseTo(0.05, 6);

	// Without history the metrics row remains the fallback source.
	const fallback = summarizeTaskMetrics([metric]);
	expect(fallback.doneTasks).toBe(1);
	expect(fallback.successRate).toBe(1);

	// History also wins in the other direction (done close shadows a non-done metrics row).
	const shadowed = summarizeTaskMetrics([{ ...metric, taskId: "t-shadowed", status: "failed" }], [
		{ ...history, taskId: "t-shadowed", outcome: "done" },
	]);
	expect(shadowed.doneTasks).toBe(1);
	expect(shadowed.failedTasks).toBe(0);

	const report = renderCostReport({
		members: [{ who: "Lin(w1)", name: "w1", role: "worker", tokens: usage.total, cost: 0.05, usage }],
		metrics: [metric],
		taskHistory: [history],
		detail: true,
		lang: "en",
	}).join("\n");
	expect(report).toContain("done 0 / failed 0 / cancelled 1");
	expect(report).toContain("success rate 0%");
	expect(report).toContain("15000 tok");
	expect(report).toContain("t-late-cancel  Lin(worker)  cancelled");

	const snap = buildCostSnapshot({
		members: [{ who: "Lin(w1)", name: "w1", role: "worker", tokens: usage.total, cost: 0.05, usage }],
		metrics: [metric],
		taskHistory: [history],
		traces: [],
	});
	const agent = snap.agents.find((a) => a.name === "w1");
	expect(agent?.tasksCompleted).toBe(0);
	expect(agent?.cancelled).toBe(1);
	expect(agent?.usage.total).toBe(15_000);
});

it("cancelled-metrics/duplicate-history: authoritative latest terminal outcome wins in any record order", () => {
	const metric: TaskMetricRecord = {
		version: 1,
		taskId: "t-dup",
		member: "w1",
		codename: "Lin",
		role: "worker",
		department: "eng",
		status: "done",
		startedAt: 1_000,
		finishedAt: 40_000,
		durationMs: 39_000,
		usage: { input: 1_000, output: 500, cacheRead: 13_500, cacheWrite: 0, total: 15_000 },
		cost: 0.05,
		worktree: false,
		retries: 0,
	};
	const olderDone: TaskHistoryRecord = {
		version: 1,
		taskId: "t-dup",
		assigner: "boss",
		assignerLabel: "boss",
		target: "w1",
		targetLabel: "Lin",
		department: "eng",
		text: "older terminal row",
		outcome: "done",
		createdAt: 1_000,
		finishedAt: 40_000,
		durationMs: 39_000,
		closedBy: "boss",
		closedByLabel: "boss",
	};
	const newerCancelled: TaskHistoryRecord = { ...olderDone, outcome: "cancelled", finishedAt: 46_000, durationMs: 45_000 };
	const newerDone: TaskHistoryRecord = { ...olderDone, finishedAt: 48_000, durationMs: 47_000 };

	for (const history of [
		[newerCancelled, olderDone],
		[olderDone, newerCancelled],
	]) {
		const summary = summarizeTaskMetrics([metric], history);
		expect(summary.doneTasks).toBe(0);
		expect(summary.cancelledTasks).toBe(1);
	}
	for (const history of [
		[newerDone, newerCancelled],
		[newerCancelled, newerDone],
	]) {
		const summary = summarizeTaskMetrics([metric], history);
		expect(summary.doneTasks).toBe(1);
		expect(summary.cancelledTasks).toBe(0);
	}

	const report = renderCostReport({
		members: [{ who: "Lin(w1)", name: "w1", role: "worker", tokens: 15_000, cost: 0.05, usage: metric.usage }],
		metrics: [metric],
		taskHistory: [newerCancelled, olderDone],
		detail: true,
		lang: "en",
	}).join("\n");
	expect(report).toContain("t-dup  Lin(worker)  cancelled");
	expect(report).toContain("done 0 / failed 0 / cancelled 1");

	const snap = buildCostSnapshot({
		members: [{ who: "Lin(w1)", name: "w1", role: "worker", tokens: 15_000, cost: 0.05, usage: metric.usage }],
		metrics: [metric],
		taskHistory: [newerCancelled, olderDone],
		traces: [],
	});
	const agent = snap.agents.find((a) => a.name === "w1");
	expect(agent?.tasksCompleted).toBe(0);
	expect(agent?.cancelled).toBe(1);
});

it("flushes idle talk-only turn usage into metrics.jsonl as kind=talk without inflating task counts", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-idle-talk-metrics-"));
	try {
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Dax", role: "worker", department: "" }]);
		saveTeam(paths, team);

		let memberEventHandler: ((member: string, event: unknown) => void) | undefined;
		const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => {};
		rt.pool.onMemberEvent = (fn) => {
			memberEventHandler = fn as (member: string, event: unknown) => void;
		};
		rt.pool.runTask = async (member) => {
			// Task-bound usage increment on top of the earlier idle talk cumulative total.
			memberEventHandler?.(member, {
				kind: "usage",
				generation: 1,
				usage: { input: 6_000, output: 861, cacheRead: 0, cacheWrite: 0, total: 6_861 },
				cost: 0.141,
			});
			return { status: "done", text: "task finished" };
		};
		try {
			rt.start();
			expect(memberEventHandler).toBeDefined();

			// 1) Idle talk-only turn consumes 2,415 tokens ($0.055) with zero active tasks, then settles.
			memberEventHandler!("w1", {
				kind: "usage",
				generation: 1,
				usage: { input: 2_000, output: 415, cacheRead: 0, cacheWrite: 0, total: 2_415 },
				cost: 0.055,
			});
			memberEventHandler!("w1", { kind: "settled", generation: 1 });

			const afterTalk = readTaskMetrics(paths);
			expect(afterTalk).toHaveLength(1);
			expect(afterTalk[0]?.kind).toBe("talk");
			expect(afterTalk[0]?.member).toBe("w1");
			expect(afterTalk[0]?.usage.total).toBe(2_415);
			expect(afterTalk[0]?.cost).toBeCloseTo(0.055, 6);

			// 2) Subsequent real task consumes an additional 4,446 tokens ($0.086) and settles cleanly.
			const task = await rt.createTask("w1", "Real work after talk", "boss", undefined, { readOnly: true });
			await rt.settlePending(5_000);
			expect((await rt.finishTask("boss", task.taskId, { outcome: "done" })).ok).toBe(true);

			const allMetrics = readTaskMetrics(paths);
			const talkRows = allMetrics.filter((r) => r.kind === "talk");
			const taskRows = allMetrics.filter((r) => r.kind !== "talk");
			expect(talkRows).toHaveLength(1);
			expect(taskRows).toHaveLength(1);
			expect(taskRows[0]?.usage.total).toBe(4_446);
			expect(taskRows[0]?.cost).toBeCloseTo(0.086, 6);
			expect(talkRows[0]!.usage.total + taskRows[0]!.usage.total, "100% of tokens conserved in metrics.jsonl").toBe(6_861);

			// 3) Summary & cost snapshot include talk tokens/cost in totals without inflating task counts.
			const summary = summarizeTaskMetrics(allMetrics);
			expect(summary.totalTasks).toBe(1);
			expect(summary.doneTasks).toBe(1);
			expect(summary.byRole.find((r) => r.role === "worker")?.tasks).toBe(1);
			expect(summary.byRole.find((r) => r.role === "worker")?.usage.total).toBe(6_861);
			expect(summary.byRole.find((r) => r.role === "worker")?.cost).toBeCloseTo(0.141, 6);

			const snap = buildCostSnapshot({
				members: [{ who: "Dax(w1)", name: "w1", role: "worker", tokens: 6_861, cost: 0.141 }],
				metrics: allMetrics,
				traces: [],
			});
			const dax = snap.agents.find((a) => a.name === "w1");
			expect(dax?.tasksCompleted).toBe(1);
			expect(dax?.usage.total).toBe(6_861);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("deliver closing-turn usage after markReportedDone is absorbed once into the task metric and never double-counted as an Idle talk turn", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-deliver-tail-usage-"));
	try {
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "e1", codename: "Orion", role: "explorer", department: "" }]);
		saveTeam(paths, team);

		const rt = new OrdonRuntime({ cwd: dir, sessionId: "sess-deliver-tail", deliverToBoss: () => true });
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setContext = async () => {};
		rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });

		let memberEventHandler: ((member: string, ev: RackEvent) => void) | undefined;
		const origOnMemberEvent = rt.pool.onMemberEvent.bind(rt.pool);
		rt.pool.onMemberEvent = (handler) => {
			memberEventHandler = handler;
			return origOnMemberEvent(handler);
		};
		rt.pool.runTask = async (member) => {
			const taskId = [...rt.assignedTasks.values()].find((r) => r.target === member)?.taskId!;
			// Turn 1 usage while bucket is in `state.active`.
			memberEventHandler?.(member, {
				kind: "usage",
				generation: 1,
				usage: { input: 2_500, output: 500, cacheRead: 0, cacheWrite: 0, total: 3_000 },
				cost: 0.03,
			});
			// Turn 2 calls `deliver`, which calls `markReportedDone` and moves the bucket from `state.active` -> `state.reported`.
			const res = await rt.handleMemberRpc(member, {
				kind: "deliver",
				requestId: "del-tail-1",
				generation: 1,
				taskId,
				fields: { summary: "Verified target module cleanly." },
				body: "## Summary\n\nVerified target module cleanly.",
				expectedVersion: 1,
			});
			expect(res.ok, res.text).toBe(true);
			// Milliseconds later, the deliver closing turn finishes and emits its final usage (+2,000 tokens / +$0.02)
			// while `state.active` is empty and `state.reported` holds `taskId`.
			memberEventHandler?.(member, {
				kind: "usage",
				generation: 1,
				usage: { input: 4_200, output: 800, cacheRead: 0, cacheWrite: 0, total: 5_000 },
				cost: 0.05,
			});
			// Even if an untracked settled arrives right after, no synthetic Idle talk turn may be flushed.
			memberEventHandler?.(member, { kind: "settled", generation: 1 });
			return { status: "done", text: "Delivered." };
		};

		try {
			rt.start();
			const created = await rt.createTask("e1", "Audit auth cache", "boss", undefined, { readOnly: true });
			for (let i = 0; i < 30 && rt.assignedTasks.has(created.taskId); i += 1) {
				await rt.settlePending(100);
			}
			const afterDeliver = readTaskMetrics(paths);
			expect(afterDeliver.filter((r) => r.kind === "talk")).toEqual([]);
			expect(afterDeliver).toHaveLength(1);
			expect(afterDeliver[0]?.taskId).toBe(created.taskId);
			expect(afterDeliver[0]?.usage.total).toBe(5_000);
			expect(afterDeliver[0]?.cost).toBeCloseTo(0.05, 6);

			// After `consumeTask` has settled the task, a genuinely idle talk turn IS still captured accurately.
			memberEventHandler!("e1", {
				kind: "usage",
				generation: 1,
				usage: { input: 5_000, output: 1_000, cacheRead: 0, cacheWrite: 0, total: 6_000 },
				cost: 0.06,
			});
			memberEventHandler!("e1", { kind: "settled", generation: 1 });
			const allMetrics = readTaskMetrics(paths);
			const talkRows = allMetrics.filter((r) => r.kind === "talk");
			expect(talkRows).toHaveLength(1);
			expect(talkRows[0]?.usage.total).toBe(1_000);
			expect(talkRows[0]?.cost).toBeCloseTo(0.01, 6);
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
