import { mkdirSync, rmSync } from "node:fs";
import { expect, it } from "vitest";
import { loadTeam, saveTeam } from "../../src/team/team.js";
import { appendTaskMetric, readTaskMetrics } from "../../src/workflow/metrics.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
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
			department: "研发部",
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

it("aggregatePreCrashTraceUsage：按 sessionId / turnIndex 回绕分段累计活跃时长并严格过滤返工旧轮与旧代次", () => {
	const t0 = 1_796_720_000_000;
	const traces: TokenTraceRecord[] = [
		// 返工前第 1 轮（ts <= afterTs，必须排除）
		makeTurnTrace({ member: "yan", taskId: "t-wave2c", turnIndex: 0, ts: t0 - 60_000, durationMs: 5_000, cacheRead: 999_000, cost: 0.5 }),
		// 不同代次同名成员（generation=2，必须排除）
		makeTurnTrace({ member: "yan", generation: 2, taskId: "t-wave2c", turnIndex: 0, ts: t0 + 10_000, durationMs: 5_000, cacheRead: 888_000, cost: 0.4 }),
		// 崩溃前第 1 段（20 分钟活跃窗口：t0..t0+1_200_000）
		makeTurnTrace({ member: "yan", taskId: "t-wave2c", turnIndex: 0, ts: t0 + 5_000, durationMs: 5_000, input: 10_000, output: 1_000, cacheRead: 1_000_000, cost: 0.05 }),
		makeTurnTrace({ member: "yan", taskId: "t-wave2c", turnIndex: 1, ts: t0 + 1_200_000, durationMs: 10_000, input: 20_000, output: 2_000, cacheRead: 2_000_000, cost: 0.08 }),
		// 旁路 side_usage 消耗（同段内）
		makeTurnTrace({ member: "yan", taskId: "t-wave2c", kind: "side_usage", turnIndex: 1, ts: t0 + 1_200_000, durationMs: 1_000, input: 5_000, output: 500, cacheRead: 0, cost: 0.01 }),
		// 50 分钟 WSL 停机空窗后，第 2 次崩溃前又跑了 2 分钟（同 sessionId 但 turnIndex 回绕到 0）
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
	// 第 1 段 1_200_000ms + 第 2 段 120_000ms = 1_320_000ms，50 分钟（3_000_000ms）停机空窗被剔除！
	expect(agg?.activeDurationMs).toBe(1_320_000);
});

it("非优雅崩溃重启后自动从 token-trace 回填未结单消耗并在续跑完成时累加增量、剔除停机空窗", async () => {
	const { dir, paths } = freshProject("crash-usage-recovery-e2e");
	try {
		const rt1 = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		await hireApproved(rt1, [{ name: "yan", codename: "阿岩", role: "worker" }]);
		rt1.stop();

		const now = Date.now();
		// 模拟 75 分钟前启动任务，前 20 分钟跑了 2 轮（合计 9_476_334 tok / $0.1347），随后崩溃停机 50 分钟，无 pause.json
		const startTs = now - 75 * 60_000;
		const crashLastTurnTs = startTs + 20 * 60_000;
		const taskId = "t-wave2c-crash";

		// 1) team.json 已落盘崩溃前累计用量（包含本任务前 20 分钟的 9.48M）
		const team = loadTeam(paths);
		const member = team.members.yan!;
		member.usage = { input: 200_000, output: 50_000, cacheRead: 9_226_334, cacheWrite: 0, total: 9_476_334 };
		member.cost = 0.1347;
		member.usageWatermark = { usage: { ...member.usage }, cost: 0.1347 };
		saveTeam(paths, team);

		// 2) tasks.json 仍有未结单的 active 任务（无 metricStatus）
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
						text: "Wave 2C 迁移",
						state: "active",
						generation: 1,
						createdAt: startTs,
						reportPath: `${paths.reports}/${taskId}.md`,
					},
				],
			]),
		);

		// 3) token-trace.jsonl 落盘了崩溃前的 2 轮流水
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

		// 4) 模拟重启：全新 StewardRuntime 冷启动（无 pause.json）
		const rt2 = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		try {
			// 重启后模拟续跑增量（新 session 又跑了 531_184 tok / $0.0146）
			const resumedAt = Date.now();
			const afterUsage = {
				usage: { input: 220_000, output: 61_184, cacheRead: 9_726_334, cacheWrite: 0, total: 10_007_518 },
				cost: 0.1493,
			};
			// 更新盘上与内存用量（模拟重启后 absorbUsage 收到增量）
			const team2 = loadTeam(paths);
			team2.members.yan!.usage = afterUsage.usage;
			team2.members.yan!.cost = afterUsage.cost;
			team2.members.yan!.usageWatermark = { usage: afterUsage.usage, cost: afterUsage.cost };
			saveTeam(paths, team2);
			rt2.reload();

			// 模拟重启后激活该任务并推入增量、再由 boss 结单
			const tracker = (rt2 as unknown as { usageTracker: TaskUsageTracker }).usageTracker;
			tracker.activatePrimary(
				taskId,
				{ member: "yan", generation: 1, role: "worker", department: "", worktree: false, startedAt: startTs },
				{ usage: member.usage, cost: member.cost },
				resumedAt,
			);
			tracker.observeUsage("yan", 1, afterUsage, resumedAt + 120_000);

			const finished = await rt2.finishTask("boss", taskId, { summary: "Wave 2C 完成" });
			expect(finished.ok, finished.message).toBe(true);

			const metrics = readTaskMetrics(paths).filter((m) => m.taskId === taskId);
			expect(metrics.length).toBe(1);
			const row = metrics[0]!;
			// 崩溃前 9_476_334 + 重启后 531_184 = 10_007_518，一 token 不丢！
			expect(row.usage.total).toBe(10_007_518);
			expect(row.usage.cacheRead).toBe(9_726_334);
			expect(row.cost).toBeCloseTo(0.1493, 6);
			// 真实活跃时长约 20 分钟（1_200_000ms），绝非 75 分钟（4_500_000ms）！
			expect(row.durationMs).toBeGreaterThanOrEqual(20 * 60_000);
			expect(row.durationMs).toBeLessThan(25 * 60_000);
		} finally {
			rt2.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("suspended 回填桶不抢占其他新任务的用量，且不续跑直接结单也能完整结算崩溃前消耗", async () => {
	const tracker = new TaskUsageTracker();
	const base = { usage: { input: 50_000, output: 10_000, cacheRead: 2_000_000, cacheWrite: 0, total: 2_060_000 }, cost: 0.04 };
	const t0 = 1_796_720_000_000;
	tracker.seedRehydratedTask(
		"t-crashed",
		{ member: "lu", generation: 1, role: "worker", department: "研发部", worktree: true, startedAt: t0 },
		base,
		base,
		{ priorDurationMs: 600_000, reportedDone: false, now: t0 + 3_600_000 },
	);

	// 另一新任务 t-other 先跑了 100K tok / $0.002：绝不能分给挂起中的 t-crashed
	const tOtherStart = t0 + 3_610_000;
	tracker.activatePrimary(
		"t-other",
		{ member: "lu", generation: 1, role: "worker", department: "研发部", worktree: false, startedAt: tOtherStart },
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

	// t-crashed 随后不续跑、直接被 boss 结单：完整写出崩溃前 2_060_000 tok / $0.04 与 600_000ms（剔除 1 小时停机）
	const settledCrashed = tracker.consumeTask("lu", 1, "t-crashed", afterOther, t0 + 3_700_000);
	expect(settledCrashed?.usage.total).toBe(2_060_000);
	expect(settledCrashed?.cost).toBeCloseTo(0.04, 6);
	expect(settledCrashed?.durationMs).toBe(600_000);
});

it("防双计：返工任务重启只回填上次 metrics.jsonl 落盘后的新轮次，且已落盘 done 且无新 trace 时不重复记账", async () => {
	const { dir, paths } = freshProject("crash-usage-no-double-count");
	try {
		const rt1 = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		await hireApproved(rt1, [{ name: "lu", codename: "小陆", role: "worker" }]);
		rt1.stop();

		const t0 = Date.now() - 40 * 60_000;
		const round1End = t0 + 10 * 60_000;
		const round2Crash = t0 + 15 * 60_000;
		const taskId = "t-rework-crash";
		const doneTaskId = "t-already-settled";

		// 1) metrics.jsonl 已有第 1 轮（t-rework-crash）与已结账任务（t-already-settled）
		appendTaskMetric(paths, {
			version: 1,
			taskId,
			member: "lu",
			codename: "小陆",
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
			codename: "小陆",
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

		// 2) token-trace.jsonl 同时含第 1 轮（<= round1End）与返工第 2 轮（> round1End）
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
						text: "返工中崩溃",
						state: "active",
						generation: 1,
						createdAt: t0,
						reportPath: `${paths.reports}/${taskId}.md`,
					},
				],
				[
					doneTaskId,
					{
						taskId: doneTaskId,
						target: "lu",
						assigner: "boss",
						assignerLabel: "boss",
						text: "已结算待结单",
						state: "pending_review",
						reportedDone: true,
						metricStatus: "done",
						generation: 1,
						createdAt: t0,
						reportPath: `${paths.reports}/${doneTaskId}.md`,
					},
				],
			]),
		);

		const rt2 = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		try {
			const tracker = (rt2 as unknown as { usageTracker: TaskUsageTracker }).usageTracker;
			// doneTaskId 已有 metrics.jsonl 且无新 trace → 不得创建桶、finish_task 不写重复指标
			expect(tracker.hasUnsettledBucket("lu", 1, doneTaskId)).toBe(false);
			const finDone = await rt2.finishTask("boss", doneTaskId, { summary: "验收" });
			expect(finDone.ok, finDone.message).toBe(true);
			expect(readTaskMetrics(paths).filter((m) => m.taskId === doneTaskId).length).toBe(1);

			// taskId 仅回填返工第 2 轮（525_000 tok / $0.015），绝不把第 1 轮（1_060_000 / $0.05）再算一遍
			expect(tracker.hasUnsettledBucket("lu", 1, taskId)).toBe(true);
			const finRework = await rt2.finishTask("boss", taskId, { summary: "返工验收" });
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
