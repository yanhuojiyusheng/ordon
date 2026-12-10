import { expect, it } from "vitest";
import { buildSampleTeam, deferred, initGitRepo, rtOf, type TestRuntime } from "./_task-model-fixture.ts";
import * as __load3 from "../../src/team/types.ts";
import * as __load2 from "../../src/workflow/metrics.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import * as __load1 from "../../src/workflow/task-journal.ts";
import * as __load0 from "../../src/workflow/task-store.ts";

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

it("TaskStore：统一 tasks.json (v2) 合并迁移旧 assigned-tasks.json + v1 tasks.json 并清理旧文件", async () => {
	const { readTaskLedger, writeTaskLedger, TaskStore } = __load0;
	const { readTasks } = __load1;
	const dir = mkdtempSync(join(tmpdir(), "steward-taskstore-migrate-"));
	try {
		const { paths } = buildSampleTeam(dir);
		// Simulate the old dual ledger: v1 tasks.json holds t-run's in-flight snapshot, assigned-tasks.json holds t-run + the settled pending-review t-review.
		writeFileSync(
			paths.tasks,
			`${JSON.stringify({
				version: 1,
				tasks: [{
					taskId: "t-run",
					target: "w1",
					text: "正在跑的活",
					sessionId: "sess-legacy",
					sender: "boss",
					generation: 2,
					acceptedAt: 1000,
				}],
			}, null, 2)}\n`,
		);
		writeFileSync(
			paths.assignedTasks,
			`${JSON.stringify({
				version: 1,
				tasks: [
					{
						taskId: "t-run",
						target: "w1",
						assigner: "boss",
						assignerLabel: "boss",
						text: "正在跑的活",
						state: "active",
						reportPath: join(paths.reports, "t-run.md"),
						createdAt: 1000,
					},
					{
						taskId: "t-review",
						target: "w2",
						assigner: "m1",
						assignerLabel: "老周",
						assignerDepartment: "core",
						text: "已交卷待验收",
						state: "pending_review",
						reportedDone: true,
						lastReportText: "完成交付",
						reportPath: join(paths.reports, "t-review.md"),
						createdAt: 900,
					},
				],
			}, null, 2)}\n`,
		);

		const merged = readTaskLedger(paths);
		expect(merged.size, `应合并出两条任务，实际 ${merged.size}`).toBe(2);
		expect(merged.get("t-run")?.run?.sessionId === "sess-legacy" && merged.get("t-run")?.generation === 2, "t-run 应合并旧 run 快照").toBeTruthy();
		expect(merged.get("t-review")?.state === "pending_review" && !merged.get("t-review")?.run, "t-review 不应无端产生 run 快照").toBeTruthy();
		const unfinished = readTasks(paths);
		expect(unfinished.length === 1 && unfinished[0]?.taskId === "t-run", `readTasks 应只返回未结算的在途快照：${JSON.stringify(unfinished)}`).toBeTruthy();

		// Write v2 atomically and verify the old assigned-tasks.json is cleaned up, and that a leftover old file never overwrites v2 state afterwards.
		writeTaskLedger(paths, merged);
		expect(!existsSync(paths.assignedTasks), "写入 v2 后应自动删除旧 assigned-tasks.json").toBeTruthy();
		const parsed = JSON.parse(readFileSync(paths.tasks, "utf8"));
		expect(parsed.version === 2 && parsed.tasks.length === 2, "磁盘应为 version=2 统一账本").toBeTruthy();

		const store = new TaskStore(paths);
		store.load();
		store.mutate((tasks, markDirty) => {
			const rec = tasks.get("t-review");
			if (rec) {
				rec.lastReportText = "新状态";
				markDirty();
			}
		});
		// Even when someone puts a stale assigned-tasks.json back by hand, the unified v2 ledger must not be overwritten and rolled back.
		writeFileSync(
			paths.assignedTasks,
			JSON.stringify({ version: 1, tasks: [{ taskId: "t-review", target: "w2", assigner: "m1", assignerLabel: "老周", text: "旧", state: "active", reportPath: "x", createdAt: 1 }] }),
		);
		const reloaded = readTaskLedger(paths);
		expect(reloaded.get("t-review")?.state === "pending_review" && reloaded.get("t-review")?.lastReportText === "新状态", "v2 tasks.json 真相源不得被过期旧文件覆盖").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/finish-wait-dequeue-metrics：前单在 wait 时 finish_task(done) 主动退场，排队新单正确进独立 worktree 并记全量指标（防 46ms/0-token 吞指标）", async () => {
	const { readTaskMetrics } = __load2;
	const dir = initGitRepo("steward-finish-wait-metrics-");
	try {
		const { paths } = buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-finish-wait-metrics", deliverToBoss: () => {} }));
		let phase = "t1-initial";
		let abortCount = 0;
		const inserts: Array<{ name: string; text: string }> = [];
		const says: Array<{ name: string; text: string }> = [];
		const t2Prompts: string[] = [];
		const dirsByPhase = new Map<string, string | undefined>();
		const reworkWaiting = deferred<void>();
		const reworkHold = deferred<void>();
		const t2Done = deferred<void>();
		let currentUsage = { input: 10_000, output: 1_000, cacheRead: 20_000, cacheWrite: 0, total: 31_000 };
		let currentCost = 0.02;

		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async (name, targetDir) => {
			dirsByPhase.set(`${phase}:${name}`, targetDir);
		};
		rt.pool.releaseMemberDir = async () => ({ confirmed: true });
		rt.pool.insert = async (name, text) => {
			inserts.push({ name, text });
			return "";
		};
		rt.pool.say = async (name, text) => {
			says.push({ name, text });
		};
		rt.pool.abort = async () => {
			abortCount += 1;
			reworkHold.resolve();
		};
		rt.usageOf = () => ({ usage: { ...currentUsage }, cost: currentCost });

		rt.pool.runTask = async (name, prompt, _timeout, signal) => {
			if (phase === "t1-initial") {
				currentUsage = { input: 30_000, output: 3_000, cacheRead: 50_000, cacheWrite: 0, total: 83_000 };
				currentCost = 0.05;
				return { status: "done", text: "t1 首轮完成" };
			}
			if (phase === "t1-rework") {
				// Simulate the member calling wait at the end of the t1 turn reopened by talk, so it suspends in the waiting state.
				rt.tracker.observe(name, { kind: "waiting" });
				reworkWaiting.resolve();
				await reworkHold.promise;
				if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
				return { status: "done", text: "t1 返工结束" };
			}
			// t2 dequeues normally: record the dispatch prompt it received and accumulate real tokens and cost.
			t2Prompts.push(prompt);
			currentUsage = { input: 150_000, output: 12_000, cacheRead: 600_000, cacheWrite: 0, total: 762_000 };
			currentCost = 0.17;
			t2Done.resolve();
			return { status: "done", text: "t2 编码与验证完成" };
		};

		// 1) t1's first turn completes in an isolated worktree and enters pending_review.
		const t1 = await rt.createTask("w1", "修复 TUI 视图", undefined, undefined, { isolate: true });
		await rt.settlePending(3000);
		expect(rt.assignedTasksOf("w1").find((r) => r.taskId === t1.taskId)?.state, "t1 应进入 pending_review").toBe("pending_review");

		// 2) Boss reopens t1 with a talk carrying the taskId, w1 suspends into waiting; within 10 seconds boss dispatches a new task t2 (it queues).
		phase = "t1-rework";
		const talkRes = await rt.reworkTask("boss", t1.taskId, "导出补丁路径");
		expect(talkRes.ok, `reworkTask 重开 t1 应成功：${JSON.stringify(talkRes)}`).toBeTruthy();
		await reworkWaiting.promise;
		expect(rt.tracker.get("w1")?.state === "waiting" && rt.tracker.get("w1")?.taskId === t1.taskId, "w1 应挂起在 t1 的 waiting 态").toBeTruthy();

		const t2 = await rt.createTask("w1", "修复 host.ts spawn 失败", undefined, undefined, { isolate: true });
		expect(rt.assignedTasksOf("w1").find((r) => r.taskId === t2.taskId)?.state, "t2 应先排在 t1 后面").toBe("queued");

		// 3) Boss calls finish_task(t1, done): it must actively end t1's suspended wait, never wake a zombie turn with pool.insert;
		//    t2 then dequeues normally into its own isolated worktree and records real Token/Cost/worktree=true metrics in full.
		phase = "t2-run";
		const fin1 = await rt.finishTask("boss", t1.taskId, { outcome: "done", summary: "t1 补丁已验收" });
		expect(fin1.ok, `finishTask(t1, done) 应成功：${JSON.stringify(fin1)}`).toBeTruthy();
		expect(abortCount, `应主动 abort 释放 t1 挂起的 wait，实际 abortCount=${abortCount}`).toBe(1);
		expect(!inserts.some((m) => m.name === "w1" && m.text.includes(t1.taskId)), `不得用 pool.insert 唤醒刚结单的僵尸回合去提前干排队单：${JSON.stringify(inserts)}`).toBeTruthy();
		expect(says.some((m) => m.name === "w1" && m.text.includes(t1.taskId)), `结单通知应通过 pool.say 静默写入历史：${JSON.stringify(says)}`).toBeTruthy();

		await t2Done.promise;
		await rt.settlePending(3000);
		expect(t2Prompts.length === 1 && t2Prompts[0]?.includes(t2.taskId), `t2 应由正规 executeTaskBody 恰好启动 1 次并携带自身 taskId：${JSON.stringify(t2Prompts)}`).toBeTruthy();
		expect(dirsByPhase.get("t2-run:w1")?.includes(t2.taskId), `t2 必须切进自己的独立 worktree，实际 ${dirsByPhase.get("t2-run:w1")}`).toBeTruthy();
		const t2Metrics = readTaskMetrics(paths).filter((m) => m.taskId === t2.taskId);
		expect(t2Metrics.length, `t2 应恰好落盘 1 条指标，实际 ${JSON.stringify(t2Metrics)}`).toBe(1);
		expect(t2Metrics[0]?.status === "done" &&
				t2Metrics[0]?.worktree === true &&
				(t2Metrics[0]?.usage.total ?? 0) === 679_000 &&
				Math.abs((t2Metrics[0]?.cost ?? 0) - 0.12) < 1e-6, `t2 必须完整记录真实 Token/Cost/worktree 指标而非 0-token 假指标：${JSON.stringify(t2Metrics[0])}`).toBeTruthy();

		// 4) Backstop: if a queued non-rework task t3 was already report(done)'d by the member before dequeueing, dequeueing must not spin or write 0-token fake metrics.
		const holdBlock = deferred<void>();
		const blockEntered = deferred<void>();
		let t3Ran = false;
		let part4Runs = 0;
		rt.pool.runTask = async () => {
			part4Runs += 1;
			if (part4Runs === 1) {
				blockEntered.resolve();
				await holdBlock.promise;
				return { status: "done", text: "占位完成" };
			}
			t3Ran = true;
			return { status: "done", text: "不该跑" };
		};
		rt.start();
		const handler = rt.pool.eventHandlers[0];
		await rt.createTask("w1", "占位单");
		await blockEntered.promise;
		const t3 = await rt.createTask("w1", "被提前交卷的排队单");
		handler?.("w1", {
			kind: "report",
			generation: 1,
			taskId: t3.taskId,
			reportKind: "done",
			escalate: false,
			text: "提前交卷内容",
		});
		await new Promise((resolve) => setImmediate(resolve));
		holdBlock.resolve();
		await rt.settlePending(3000);
		expect(!t3Ran, "出队前已被 report(done) 的排队新单不得再次调 pool.runTask 空转").toBeTruthy();
		expect(readTaskMetrics(paths).filter((m) => m.taskId === t3.taskId).length, "兜底早退不得向 metrics.jsonl 写入 0-token 假指标").toBe(0);
		expect(existsSync(t3.reportPath) && readFileSync(t3.reportPath, "utf8").includes("提前交卷内容"), "兜底早退应确保正式报告已落盘").toBeTruthy();
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/concurrent-nonwrite-metrics-conservation：非写角色并行挂多单（先后 report 或主单提前结单）双侧均记真实增量且总和守恒", async () => {
	const { ZERO_USAGE } = __load3;
	const { readTaskMetrics } = __load2;
	// A) B reports done and is removed from pending before A, then the supervisor finish_tasks each: B must not record 0 and the A+B total is conserved.
	const dir1 = mkdtempSync(join(tmpdir(), "steward-concurrent-metrics-1-"));
	try {
		const { paths } = buildSampleTeam(dir1);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir1, sessionId: "sess-cm-1", deliverToBoss: () => {} }));
		let usage = { input: 1000, output: 200, cacheRead: 3000, cacheWrite: 0, total: 4200 };
		let cost = 0.01;
		const enteredA = deferred<void>();
		const allowFinishA = deferred<void>();
		rt.pool.setContext = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.usageOf = () => ({ usage: { ...usage }, cost });
		rt.pool.runTask = async () => {
			// A runs alone: +100_000
			usage = { input: 20_000, output: 5_000, cacheRead: 79_200, cacheWrite: 0, total: 104_200 };
			cost = 0.11;
			enteredA.resolve();
			await allowFinishA.promise;
			// Before A settles (only A still active): +40_000 on the 304_200 total -> 344_200
			usage = { input: 68_000, output: 17_000, cacheRead: 259_200, cacheWrite: 0, total: 344_200 };
			cost = 0.39;
			return { status: "done", text: "A 完工" };
		};
		rt.start();
		const emit = rt.pool.eventHandlers[0];

		const tA = await rt.createTask("m_fix", "主单 A");
		await enteredA.promise;
		// When B joins in parallel the first 100_000 belongs to A alone; the two then add 200_000 together.
		const tB = await rt.createTask("m_fix", "并发单 B");
		usage = { input: 60_000, output: 15_000, cacheRead: 229_200, cacheWrite: 0, total: 304_200 };
		cost = 0.35;
		emit?.("m_fix", { kind: "report", generation: 1, taskId: tB.taskId, reportKind: "done", escalate: false, text: "B 交卷" });
		await new Promise((r) => setImmediate(r));

		allowFinishA.resolve();
		await rt.settlePending(3000);
		await rt.finishTask("boss", tB.taskId, { outcome: "done", summary: "B 验收" });
		await rt.finishTask("boss", tA.taskId, { outcome: "done", summary: "A 验收" });

		const rows = readTaskMetrics(paths);
		const mA = rows.find((r) => r.taskId === tA.taskId);
		const mB = rows.find((r) => r.taskId === tB.taskId);
		expect(mA && mB, `A 与 B 都应落盘指标：${JSON.stringify(rows)}`).toBeTruthy();
		expect(mB?.usage.total === 100_000 && Math.abs((mB?.cost ?? 0) - 0.12) < 1e-6, `B 应分得并发阶段半额 100k：${JSON.stringify(mB)}`).toBeTruthy();
		expect(mA?.usage.total === 240_000 && Math.abs((mA?.cost ?? 0) - 0.26) < 1e-6, `A 应得独占+半额+尾段 240k：${JSON.stringify(mA)}`).toBeTruthy();
		expect((mA?.usage.total ?? 0) + (mB?.usage.total ?? 0), "A + B 总用量必须精确守恒").toBe(340_000);
		rt.stop();
	} finally {
		rmSync(dir1, { recursive: true, force: true });
	}

	// B) After the main task A is finish_task'd early, B keeps consuming inside the same shared turn (like Lin Xiu a657+aeda), and the later usage must go 100% to B.
	const dir2 = mkdtempSync(join(tmpdir(), "steward-concurrent-metrics-2-"));
	try {
		const { paths } = buildSampleTeam(dir2);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir2, sessionId: "sess-cm-2", deliverToBoss: () => {} }));
		let usage = { ...ZERO_USAGE };
		let cost = 0;
		const enteredA = deferred<void>();
		const allowFinishBAfterA = deferred<void>();
		rt.pool.setContext = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.usageOf = () => ({ usage: { ...usage }, cost });
		rt.pool.runTask = async () => {
			usage = { input: 10_000, output: 2_000, cacheRead: 38_000, cacheWrite: 0, total: 50_000 };
			cost = 0.05;
			enteredA.resolve();
			await allowFinishBAfterA.promise;
			// A was already finish_task'd, so only B is active: the full +180_000 must go to B!
			usage = { input: 50_000, output: 10_000, cacheRead: 270_000, cacheWrite: 0, total: 330_000 };
			cost = 0.33;
			return { status: "done", text: "回合收尾" };
		};
		rt.start();
		const emit = rt.pool.eventHandlers[0];

		const tA = await rt.createTask("m_fix", "主单 A");
		await enteredA.promise;
		const tB = await rt.createTask("m_fix", "并发单 B");
		// 100_000 added during the overlap -> 50_000 each to A/B (A at 100_000, B at 50_000)
		usage = { input: 30_000, output: 6_000, cacheRead: 114_000, cacheWrite: 0, total: 150_000 };
		cost = 0.15;
		await rt.finishTask("boss", tA.taskId, { outcome: "done", summary: "A 先结单" });

		allowFinishBAfterA.resolve();
		await new Promise((r) => setTimeout(r, 30));
		emit?.("m_fix", { kind: "report", generation: 1, taskId: tB.taskId, reportKind: "done", escalate: false, text: "B 完成" });
		await rt.settlePending(3000);
		await rt.finishTask("boss", tB.taskId, { outcome: "done", summary: "B 验收" });

		const rows = readTaskMetrics(paths);
		const mA = rows.find((r) => r.taskId === tA.taskId);
		const mB = rows.find((r) => r.taskId === tB.taskId);
		expect(mA && mB, `A 与 B 都应落盘：${JSON.stringify(rows)}`).toBeTruthy();
		expect(mA?.usage.total, `A 应记 100k：${JSON.stringify(mA)}`).toBe(100_000);
		expect(mB?.usage.total, `B 应得重叠 50k + A 结单后独占 180k = 230k：${JSON.stringify(mB)}`).toBe(230_000);
		expect((mA?.usage.total ?? 0) + (mB?.usage.total ?? 0), "总消耗 330k 必须一 token 不差").toBe(330_000);
		rt.stop();
	} finally {
		rmSync(dir2, { recursive: true, force: true });
	}
});

it("task-model/worker-queued-early-finish-and-report-metrics：写者带排队单提前 finish_task 强制退场，未退场时偷跑交卷也能捕获真实用量（修陈砚 5761 归零）", async () => {
	const { ZERO_USAGE } = __load3;
	const { readTaskMetrics } = __load2;
	// Scene 1: worker already report(done)'d t1 and is running while t2 queues, then the supervisor calls finish_task(t1, done) -> abort the old turn at once, t2 runs normally and gets accounted.
	const dir1 = initGitRepo("steward-worker-finish-running-");
	try {
		const { paths } = buildSampleTeam(dir1);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir1, sessionId: "sess-wf-1", deliverToBoss: () => {} }));
		let usage = { ...ZERO_USAGE };
		let cost = 0;
		let abortCalls = 0;
		const t1Hold = deferred<void>();
		const t1Entered = deferred<void>();
		const t2Ran = deferred<void>();
		let runs = 0;
		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => ({ confirmed: true });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.abort = async () => {
			abortCalls += 1;
			t1Hold.resolve();
		};
		rt.usageOf = () => ({ usage: { ...usage }, cost });
		rt.pool.runTask = async (name, _prompt, _timeout, signal) => {
			runs += 1;
			if (runs === 1) {
				rt.tracker.observe(name, { kind: "tool_start", tool: "bash" });
				usage = { input: 20_000, output: 3_000, cacheRead: 77_000, cacheWrite: 0, total: 100_000 };
				cost = 0.08;
				t1Entered.resolve();
				await t1Hold.promise;
				if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
				return { status: "done", text: "t1 结束" };
			}
			usage = { input: 60_000, output: 8_000, cacheRead: 232_000, cacheWrite: 0, total: 300_000 };
			cost = 0.22;
			t2Ran.resolve();
			return { status: "done", text: "t2 独立完成" };
		};
		rt.start();
		const emit = rt.pool.eventHandlers[0];

		const t1 = await rt.createTask("w1", "首单 4799", undefined, undefined, { isolate: true });
		await t1Entered.promise;
		emit?.("w1", { kind: "report", generation: 1, taskId: t1.taskId, reportKind: "done", escalate: false, text: "4799 交付" });
		await new Promise((r) => setImmediate(r));
		const t2 = await rt.createTask("w1", "排队单 5761", undefined, undefined, { isolate: true });

		// w1 is still running (not waiting) here, and finish_task(t1, done) must still exit at once so the queued task t2 can be released.
		expect(rt.tracker.get("w1")?.state, "前置：w1 应处于 running 状态").toBe("running");
		const fin1 = await rt.finishTask("boss", t1.taskId, { outcome: "done", summary: "4799 验收" });
		expect(fin1.ok && abortCalls === 1, `写者已 report(done) 且有排队单时 finish_task 应中止旧回合：abortCalls=${abortCalls}`).toBeTruthy();
		await t2Ran.promise;
		await rt.settlePending(3000);

		const m1 = readTaskMetrics(paths).find((m) => m.taskId === t1.taskId);
		const m2 = readTaskMetrics(paths).find((m) => m.taskId === t2.taskId);
		expect(m1?.usage.total === 100_000 && m2?.usage.total === 200_000, `t1(100k) 与 t2(200k) 均应精确记账：m1=${JSON.stringify(m1)} m2=${JSON.stringify(m2)}`).toBeTruthy();
		rt.stop();
	} finally {
		rmSync(dir1, { recursive: true, force: true });
	}

	// Scene 2: after report(done) on t1 the member finished the queued t2 and called report(done, t2) before exiting,
	//         so t2's early-exit dequeue path must still record the real 500k increment into metrics.jsonl (no more 0).
	const dir2 = mkdtempSync(join(tmpdir(), "steward-worker-steal-queue-"));
	try {
		const { paths } = buildSampleTeam(dir2);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir2, sessionId: "sess-wf-2", deliverToBoss: () => {} }));
		let usage = { ...ZERO_USAGE };
		let cost = 0;
		const t1Entered = deferred<void>();
		const allowT1Exit = deferred<void>();
		let runs = 0;
		rt.pool.setContext = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.usageOf = () => ({ usage: { ...usage }, cost });
		rt.pool.runTask = async () => {
			runs += 1;
			await t1Entered.promise;
			await allowT1Exit.promise;
			return { status: "done", text: "t1 回合彻底结束" };
		};
		rt.start();
		const emit = rt.pool.eventHandlers[0];

		const t1 = await rt.createTask("w1", "首单 4799");
		t1Entered.resolve();
		await new Promise((r) => setTimeout(r, 20));
		const t2 = await rt.createTask("w1", "排队单 5761");

		usage = { input: 40_000, output: 5_000, cacheRead: 155_000, cacheWrite: 0, total: 200_000 };
		cost = 0.1;
		emit?.("w1", { kind: "report", generation: 1, taskId: t1.taskId, reportKind: "done", escalate: false, text: "4799 交付" });
		await new Promise((r) => setImmediate(r));

		// Still inside the t1 turn: after submitting t1 the member burns another 500k to finish t2 and submits it.
		usage = { input: 140_000, output: 15_000, cacheRead: 545_000, cacheWrite: 0, total: 700_000 };
		cost = 0.45;
		emit?.("w1", { kind: "report", generation: 1, taskId: t2.taskId, reportKind: "done", escalate: false, text: "5761 提前交付" });
		await new Promise((r) => setImmediate(r));

		allowT1Exit.resolve();
		await rt.settlePending(3000);
		await rt.finishTask("boss", t2.taskId, { outcome: "done", summary: "5761 验收" });

		expect(runs, `已提前交卷的排队单 t2 出队时不得再重跑：runs=${runs}`).toBe(1);
		const m1 = readTaskMetrics(paths).find((m) => m.taskId === t1.taskId);
		const m2Rows = readTaskMetrics(paths).filter((m) => m.taskId === t2.taskId);
		expect(m1?.usage.total, `t1 应记 200k：${JSON.stringify(m1)}`).toBe(200_000);
		expect(m2Rows.length === 1 && m2Rows[0]?.usage.total === 500_000 && Math.abs((m2Rows[0]?.cost ?? 0) - 0.35) < 1e-6, `t2 应恰好落盘 1 条并捕获 500k 真实用量（非 0）：${JSON.stringify(m2Rows)}`).toBeTruthy();
		rt.stop();
	} finally {
		rmSync(dir2, { recursive: true, force: true });
	}
});

it("task-model/rework-early-finish-metrics：首轮已记 metricStatus=done，经 talk 打回返工并提前 finish_task(done) 时第二轮增量不丢", async () => {
	const { ZERO_USAGE } = __load3;
	const { readTaskMetrics } = __load2;
	const { summarizeTaskMetrics } = __load2;
	const dir = initGitRepo("steward-rework-early-metrics-");
	try {
		const { paths } = buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-rework-metrics", deliverToBoss: () => {} }));
		let usage = { ...ZERO_USAGE };
		let cost = 0;
		let phase = "r1";
		const r2Waiting = deferred<void>();
		const r2Release = deferred<void>();
		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => ({ confirmed: true });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.abort = async () => r2Release.resolve();
		rt.usageOf = () => ({ usage: { ...usage }, cost });
		rt.pool.runTask = async (name, _prompt, _timeout, signal) => {
			if (phase === "r1") {
				usage = { input: 10_000, output: 1_000, cacheRead: 39_000, cacheWrite: 0, total: 50_000 };
				cost = 0.04;
				return { status: "done", text: "首轮完成" };
			}
			usage = { input: 90_000, output: 9_000, cacheRead: 351_000, cacheWrite: 0, total: 450_000 };
			cost = 0.34;
			rt.tracker.observe(name, { kind: "waiting" });
			r2Waiting.resolve();
			await r2Release.promise;
			if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
			return { status: "done", text: "返工完成" };
		};
		rt.start();

		const t1 = await rt.createTask("w1", "返工指标测试");
		await rt.settlePending(3000);
		phase = "r2";
		const talked = await rt.reworkTask("boss", t1.taskId, "再补两条边界检验");
		expect(talked.ok, `reworkTask 重开应成功：${JSON.stringify(talked)}`).toBeTruthy();
		await r2Waiting.promise;

		const fin = await rt.finishTask("boss", t1.taskId, { outcome: "done", summary: "返工验收通过" });
		expect(fin.ok, `返工提前 finish_task 应成功：${JSON.stringify(fin)}`).toBeTruthy();

		const rows = readTaskMetrics(paths).filter((m) => m.taskId === t1.taskId);
		const sum = summarizeTaskMetrics(rows);
		expect(rows.length === 2 && rows[0]?.usage.total === 50_000 && rows[1]?.usage.total === 400_000, `两轮应分别记 50k 与 400k：${JSON.stringify(rows)}`).toBeTruthy();
		expect(sum.byRole[0]?.usage.total, `聚合总计应为 450k：${JSON.stringify(sum)}`).toBe(450_000);
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
