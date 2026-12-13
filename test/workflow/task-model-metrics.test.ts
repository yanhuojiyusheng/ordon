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

it("TaskStore: the unified tasks.json (v2) merges and migrates legacy assigned-tasks.json + v1 tasks.json and cleans up the old files", async () => {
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
					text: "the running job",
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
						text: "the running job",
						state: "active",
						reportPath: join(paths.root, "deliverables", "t-run.md"),
						createdAt: 1000,
					},
					{
						taskId: "t-review",
						target: "w2",
						assigner: "m1",
						assignerLabel: "Wade",
						assignerDepartment: "core",
						text: "submitted, awaiting acceptance",
						state: "pending_review",
						reportedDone: true,
						lastReportText: "delivery complete",
						reportPath: join(paths.root, "deliverables", "t-review.md"),
						createdAt: 900,
					},
				],
			}, null, 2)}\n`,
		);

		const merged = readTaskLedger(paths);
		expect(merged.size, `two tasks should be merged, actual ${merged.size}`).toBe(2);
		expect(merged.get("t-run")?.run?.sessionId === "sess-legacy" && merged.get("t-run")?.generation === 2, "t-run should merge the legacy run snapshot").toBeTruthy();
		expect(merged.get("t-review")?.state === "pending_review" && !merged.get("t-review")?.run, "t-review must not spawn a run snapshot out of nowhere").toBeTruthy();
		const unfinished = readTasks(paths);
		expect(unfinished.length === 1 && unfinished[0]?.taskId === "t-run", `readTasks should return only unsettled in-flight snapshots: ${JSON.stringify(unfinished)}`).toBeTruthy();

		// Write v2 atomically and verify the old assigned-tasks.json is cleaned up, and that a leftover old file never overwrites v2 state afterwards.
		writeTaskLedger(paths, merged);
		expect(!existsSync(paths.assignedTasks), "writing v2 should delete the old assigned-tasks.json automatically").toBeTruthy();
		const parsed = JSON.parse(readFileSync(paths.tasks, "utf8"));
		expect(parsed.version === 2 && parsed.tasks.length === 2, "disk should hold the unified version=2 ledger").toBeTruthy();

		const store = new TaskStore(paths);
		store.load();
		store.mutate((tasks, markDirty) => {
			const rec = tasks.get("t-review");
			if (rec) {
				rec.lastReportText = "new state";
				markDirty();
			}
		});
		// Even when someone puts a stale assigned-tasks.json back by hand, the unified v2 ledger must not be overwritten and rolled back.
		writeFileSync(
			paths.assignedTasks,
			JSON.stringify({ version: 1, tasks: [{ taskId: "t-review", target: "w2", assigner: "m1", assignerLabel: "Wade", text: "old", state: "active", reportPath: "x", createdAt: 1 }] }),
		);
		const reloaded = readTaskLedger(paths);
		expect(reloaded.get("t-review")?.state === "pending_review" && reloaded.get("t-review")?.lastReportText === "new state", "the v2 tasks.json source of truth must not be overwritten by a stale legacy file").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/finish-wait-dequeue-metrics: finish_task(done) during the first task's wait exits proactively; the queued new task enters its own worktree and records full metrics (guards against 46ms/0-token metrics being swallowed)", async () => {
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
				return { status: "done", text: "t1 first round done" };
			}
			if (phase === "t1-rework") {
				// Simulate the member calling wait at the end of the t1 turn reopened by talk, so it suspends in the waiting state.
				rt.tracker.observe(name, { kind: "waiting" });
				reworkWaiting.resolve();
				await reworkHold.promise;
				if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
				return { status: "done", text: "t1 rework finished" };
			}
			// t2 dequeues normally: record the dispatch prompt it received and accumulate real tokens and cost.
			t2Prompts.push(prompt);
			currentUsage = { input: 150_000, output: 12_000, cacheRead: 600_000, cacheWrite: 0, total: 762_000 };
			currentCost = 0.17;
			t2Done.resolve();
			return { status: "done", text: "t2 coded and verified" };
		};

		// 1) t1's first turn completes in an isolated worktree and enters pending_review.
		const t1 = await rt.createTask("w1", "fix the TUI view", undefined, undefined, { isolate: true });
		await rt.settlePending(3000);
		expect(rt.assignedTasksOf("w1").find((r) => r.taskId === t1.taskId)?.state, "t1 should enter pending_review").toBe("pending_review");

		// 2) Boss reopens t1 with a talk carrying the taskId, w1 suspends into waiting; within 10 seconds boss dispatches a new task t2 (it queues).
		phase = "t1-rework";
		const talkRes = await rt.reworkTask("boss", t1.taskId, "export the patch path");
		expect(talkRes.ok, `reworkTask should reopen t1: ${JSON.stringify(talkRes)}`).toBeTruthy();
		await reworkWaiting.promise;
		expect(rt.tracker.get("w1")?.state === "waiting" && rt.tracker.get("w1")?.taskId === t1.taskId, "w1 should be parked in t1\'s waiting state").toBeTruthy();

		const t2 = await rt.createTask("w1", "fix the host.ts spawn failure", undefined, undefined, { isolate: true });
		expect(rt.assignedTasksOf("w1").find((r) => r.taskId === t2.taskId)?.state, "t2 should queue behind t1 first").toBe("queued");

		// 3) Boss calls finish_task(t1, done): it must actively end t1's suspended wait, never wake a zombie turn with pool.insert;
		//    t2 then dequeues normally into its own isolated worktree and records real Token/Cost/worktree=true metrics in full.
		phase = "t2-run";
		const fin1 = await rt.finishTask("boss", t1.taskId, { outcome: "done", summary: "t1 patch accepted" });
		expect(fin1.ok, `finishTask(t1, done) should succeed: ${JSON.stringify(fin1)}`).toBeTruthy();
		expect(abortCount, `it should proactively abort to release t1\'s pending wait, actual abortCount=${abortCount}`).toBe(1);
		expect(!inserts.some((m) => m.name === "w1" && m.text.includes(t1.taskId)), `pool.insert must not wake the just-closed zombie turn to start a queued task early: ${JSON.stringify(inserts)}`).toBeTruthy();
		expect(says.some((m) => m.name === "w1" && m.text.includes(t1.taskId)), `the closure notice should be written silently to history via pool.say: ${JSON.stringify(says)}`).toBeTruthy();

		await t2Done.promise;
		await rt.settlePending(3000);
		expect(t2Prompts.length === 1 && t2Prompts[0]?.includes(t2.taskId), `t2 should be started exactly once via the regular executeTaskBody with its own taskId: ${JSON.stringify(t2Prompts)}`).toBeTruthy();
		expect(dirsByPhase.get("t2-run:w1")?.includes(t2.taskId), `t2 must switch into its own isolated worktree, actual ${dirsByPhase.get("t2-run:w1")}`).toBeTruthy();
		const t2Metrics = readTaskMetrics(paths).filter((m) => m.taskId === t2.taskId);
		expect(t2Metrics.length, `t2 should write exactly 1 metrics row, actual ${JSON.stringify(t2Metrics)}`).toBe(1);
		expect(t2Metrics[0]?.status === "done" &&
				t2Metrics[0]?.worktree === true &&
				(t2Metrics[0]?.usage.total ?? 0) === 679_000 &&
				Math.abs((t2Metrics[0]?.cost ?? 0) - 0.12) < 1e-6, `t2 must record real Token/Cost/worktree metrics rather than fake 0-token ones: ${JSON.stringify(t2Metrics[0])}`).toBeTruthy();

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
				return { status: "done", text: "placeholder done" };
			}
			t3Ran = true;
			return { status: "done", text: "must not run" };
		};
		rt.start();
		const handler = rt.pool.eventHandlers[0];
		await rt.createTask("w1", "placeholder task");
		await blockEntered.promise;
		const t3 = await rt.createTask("w1", "a queued task submitted early");
		handler?.("w1", {
			kind: "report",
			generation: 1,
			taskId: t3.taskId,
			reportKind: "done",
			escalate: false,
			text: "early submission body",
		});
		await new Promise((resolve) => setImmediate(resolve));
		holdBlock.resolve();
		await rt.settlePending(3000);
		expect(!t3Ran, "a queued new task that already reported done before dequeue must not call pool.runTask again for nothing").toBeTruthy();
		expect(readTaskMetrics(paths).filter((m) => m.taskId === t3.taskId).length, "an early fallback exit must not write fake 0-token rows into metrics.jsonl").toBe(0);
		expect(existsSync(t3.reportPath) && readFileSync(t3.reportPath, "utf8").includes("early submission body"), "the early fallback exit should ensure a formal report has landed").toBeTruthy();
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/concurrent-nonwrite-metrics-conservation: a non-writing role carrying several parallel tasks (reported in sequence or settling the main task early) records real increments on both sides with a conserved total", async () => {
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
			return { status: "done", text: "A finished" };
		};
		rt.start();
		const emit = rt.pool.eventHandlers[0];

		const tA = await rt.createTask("m_fix", "main task A");
		await enteredA.promise;
		// When B joins in parallel the first 100_000 belongs to A alone; the two then add 200_000 together.
		const tB = await rt.createTask("m_fix", "concurrent task B");
		usage = { input: 60_000, output: 15_000, cacheRead: 229_200, cacheWrite: 0, total: 304_200 };
		cost = 0.35;
		emit?.("m_fix", { kind: "report", generation: 1, taskId: tB.taskId, reportKind: "done", escalate: false, text: "B submitted" });
		await new Promise((r) => setImmediate(r));

		allowFinishA.resolve();
		await rt.settlePending(3000);
		await rt.finishTask("boss", tB.taskId, { outcome: "done", summary: "B accepted" });
		await rt.finishTask("boss", tA.taskId, { outcome: "done", summary: "A accepted" });

		const rows = readTaskMetrics(paths);
		const mA = rows.find((r) => r.taskId === tA.taskId);
		const mB = rows.find((r) => r.taskId === tB.taskId);
		expect(mA && mB, `both A and B should write metrics: ${JSON.stringify(rows)}`).toBeTruthy();
		expect(mB?.usage.total === 100_000 && Math.abs((mB?.cost ?? 0) - 0.12) < 1e-6, `B should get the half share of the concurrent phase, 100k: ${JSON.stringify(mB)}`).toBeTruthy();
		expect(mA?.usage.total === 240_000 && Math.abs((mA?.cost ?? 0) - 0.26) < 1e-6, `A should get exclusive + half + tail, 240k: ${JSON.stringify(mA)}`).toBeTruthy();
		expect((mA?.usage.total ?? 0) + (mB?.usage.total ?? 0), "A + B total usage must be exactly conserved").toBe(340_000);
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
			return { status: "done", text: "turn wrap-up" };
		};
		rt.start();
		const emit = rt.pool.eventHandlers[0];

		const tA = await rt.createTask("m_fix", "main task A");
		await enteredA.promise;
		const tB = await rt.createTask("m_fix", "concurrent task B");
		// 100_000 added during the overlap -> 50_000 each to A/B (A at 100_000, B at 50_000)
		usage = { input: 30_000, output: 6_000, cacheRead: 114_000, cacheWrite: 0, total: 150_000 };
		cost = 0.15;
		await rt.finishTask("boss", tA.taskId, { outcome: "done", summary: "A closed first" });

		allowFinishBAfterA.resolve();
		await new Promise((r) => setTimeout(r, 30));
		emit?.("m_fix", { kind: "report", generation: 1, taskId: tB.taskId, reportKind: "done", escalate: false, text: "B done" });
		await rt.settlePending(3000);
		await rt.finishTask("boss", tB.taskId, { outcome: "done", summary: "B accepted" });

		const rows = readTaskMetrics(paths);
		const mA = rows.find((r) => r.taskId === tA.taskId);
		const mB = rows.find((r) => r.taskId === tB.taskId);
		expect(mA && mB, `both A and B should land: ${JSON.stringify(rows)}`).toBeTruthy();
		expect(mA?.usage.total, `A should record 100k: ${JSON.stringify(mA)}`).toBe(100_000);
		expect(mB?.usage.total, `B should get 50k overlap + 180k exclusive after A closes = 230k: ${JSON.stringify(mB)}`).toBe(230_000);
		expect((mA?.usage.total ?? 0) + (mB?.usage.total ?? 0), "total usage 330k must be accurate to the token").toBe(330_000);
		rt.stop();
	} finally {
		rmSync(dir2, { recursive: true, force: true });
	}
});

it("task-model/worker-queued-early-finish-and-report-metrics: a writer with a queued task exits early via finish_task, and a sneak submission before exiting still captures real usage (fixes the 5761-zeroing bug)", async () => {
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
				return { status: "done", text: "t1 finished" };
			}
			usage = { input: 60_000, output: 8_000, cacheRead: 232_000, cacheWrite: 0, total: 300_000 };
			cost = 0.22;
			t2Ran.resolve();
			return { status: "done", text: "t2 done on its own" };
		};
		rt.start();
		const emit = rt.pool.eventHandlers[0];

		const t1 = await rt.createTask("w1", "first task 4799", undefined, undefined, { isolate: true });
		await t1Entered.promise;
		emit?.("w1", { kind: "report", generation: 1, taskId: t1.taskId, reportKind: "done", escalate: false, text: "4799 delivery" });
		await new Promise((r) => setImmediate(r));
		const t2 = await rt.createTask("w1", "queued task 5761", undefined, undefined, { isolate: true });

		// w1 is still running (not waiting) here, and finish_task(t1, done) must still exit at once so the queued task t2 can be released.
		expect(rt.tracker.get("w1")?.state, "precondition: w1 should be running").toBe("running");
		const fin1 = await rt.finishTask("boss", t1.taskId, { outcome: "done", summary: "4799 accepted" });
		expect(fin1.ok && abortCalls === 1, `with a queued task, finish_task should abort the old turn once the writer already reported done: abortCalls=${abortCalls}`).toBeTruthy();
		await t2Ran.promise;
		await rt.settlePending(3000);

		const m1 = readTaskMetrics(paths).find((m) => m.taskId === t1.taskId);
		const m2 = readTaskMetrics(paths).find((m) => m.taskId === t2.taskId);
		expect(m1?.usage.total === 100_000 && m2?.usage.total === 200_000, `t1(100k) and t2(200k) should both be recorded exactly: m1=${JSON.stringify(m1)} m2=${JSON.stringify(m2)}`).toBeTruthy();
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
			return { status: "done", text: "t1 turn fully ended" };
		};
		rt.start();
		const emit = rt.pool.eventHandlers[0];

		const t1 = await rt.createTask("w1", "first task 4799");
		t1Entered.resolve();
		await new Promise((r) => setTimeout(r, 20));
		const t2 = await rt.createTask("w1", "queued task 5761");

		usage = { input: 40_000, output: 5_000, cacheRead: 155_000, cacheWrite: 0, total: 200_000 };
		cost = 0.1;
		emit?.("w1", { kind: "report", generation: 1, taskId: t1.taskId, reportKind: "done", escalate: false, text: "4799 delivery" });
		await new Promise((r) => setImmediate(r));

		// Still inside the t1 turn: after submitting t1 the member burns another 500k to finish t2 and submits it.
		usage = { input: 140_000, output: 15_000, cacheRead: 545_000, cacheWrite: 0, total: 700_000 };
		cost = 0.45;
		emit?.("w1", { kind: "report", generation: 1, taskId: t2.taskId, reportKind: "done", escalate: false, text: "5761 early delivery" });
		await new Promise((r) => setImmediate(r));

		allowT1Exit.resolve();
		await rt.settlePending(3000);
		await rt.finishTask("boss", t2.taskId, { outcome: "done", summary: "5761 accepted" });

		expect(runs, `the early-submitted queued task t2 must not run again on dequeue: runs=${runs}`).toBe(1);
		const m1 = readTaskMetrics(paths).find((m) => m.taskId === t1.taskId);
		const m2Rows = readTaskMetrics(paths).filter((m) => m.taskId === t2.taskId);
		expect(m1?.usage.total, `t1 should record 200k: ${JSON.stringify(m1)}`).toBe(200_000);
		expect(m2Rows.length === 1 && m2Rows[0]?.usage.total === 500_000 && Math.abs((m2Rows[0]?.cost ?? 0) - 0.35) < 1e-6, `t2 should write exactly 1 row capturing 500k real usage (not 0): ${JSON.stringify(m2Rows)}`).toBeTruthy();
		rt.stop();
	} finally {
		rmSync(dir2, { recursive: true, force: true });
	}
});

it("task-model/rework-early-finish-metrics: with metricStatus=done from the first round, sending it back for rework via talk and finishing early with finish_task(done) does not lose the second round's increment", async () => {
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
				return { status: "done", text: "first round done" };
			}
			usage = { input: 90_000, output: 9_000, cacheRead: 351_000, cacheWrite: 0, total: 450_000 };
			cost = 0.34;
			rt.tracker.observe(name, { kind: "waiting" });
			r2Waiting.resolve();
			await r2Release.promise;
			if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
			return { status: "done", text: "rework done" };
		};
		rt.start();

		const t1 = await rt.createTask("w1", "rework metrics test");
		await rt.settlePending(3000);
		phase = "r2";
		const talked = await rt.reworkTask("boss", t1.taskId, "add two more boundary checks");
		expect(talked.ok, `reworkTask should reopen it: ${JSON.stringify(talked)}`).toBeTruthy();
		await r2Waiting.promise;

		const fin = await rt.finishTask("boss", t1.taskId, { outcome: "done", summary: "rework accepted" });
		expect(fin.ok, `the early finish_task after rework should succeed: ${JSON.stringify(fin)}`).toBeTruthy();

		const rows = readTaskMetrics(paths).filter((m) => m.taskId === t1.taskId);
		const sum = summarizeTaskMetrics(rows);
		expect(rows.length === 2 && rows[0]?.usage.total === 50_000 && rows[1]?.usage.total === 400_000, `the two rounds should record 50k and 400k: ${JSON.stringify(rows)}`).toBeTruthy();
		expect(rows[0]?.round === 1 && rows[0]?.rework !== true, `initial round should be round=1 without rework flag: ${JSON.stringify(rows[0])}`).toBeTruthy();
		expect(rows[1]?.round === 2 && rows[1]?.rework === true, `rework round should carry round=2 and rework=true: ${JSON.stringify(rows[1])}`).toBeTruthy();
		expect(sum.totalTasks === 1 && sum.reworkRounds === 1 && sum.reworkedTasks === 1, `summary must report 1 unique task and 1 rework round: ${JSON.stringify(sum)}`).toBeTruthy();
		expect(sum.byRole[0]?.usage.total, `the aggregated total should be 450k: ${JSON.stringify(sum)}`).toBe(450_000);
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/boss-metrics: finishing Boss root tasks writes incremental role=boss rows into metrics.jsonl without double-counting", async () => {
	const { ZERO_USAGE } = __load3;
	const { readTaskMetrics, summarizeTaskMetrics } = __load2;
	const dir = mkdtempSync(join(tmpdir(), "steward-boss-metrics-"));
	try {
		const { paths } = buildSampleTeam(dir);
		let bossUsage = { ...ZERO_USAGE };
		let bossCost = 0;
		const rt: TestRuntime = rtOf(
			new StewardRuntime({
				cwd: dir,
				sessionId: "sess-boss-metrics",
				deliverToBoss: () => {},
				getBossUsage: () => ({ usage: { ...bossUsage }, cost: bossCost, model: "google/gemini-pro" }),
			}),
		);
		rt.start();

		// First root task: includes research tokens accumulated before create_task("boss").
		bossUsage = { input: 20_000, output: 2_000, cacheRead: 100_000, cacheWrite: 0, total: 122_000 };
		bossCost = 0.05;
		const r1 = await rt.createTask("boss", "Coordinate Wave 1", "boss", undefined, { title: "Wave 1" });
		bossUsage = { input: 50_000, output: 5_000, cacheRead: 400_000, cacheWrite: 0, total: 455_000 };
		bossCost = 0.18;
		const fin1 = await rt.finishTask("boss", r1.taskId, { outcome: "done", summary: "Wave 1 delivered" });
		expect(fin1.ok, fin1.message).toBe(true);

		// Second root task: only the delta after r1 is recorded.
		const r2 = await rt.createTask("boss", "Coordinate Wave 2", "boss", undefined, { title: "Wave 2" });
		bossUsage = { input: 70_000, output: 7_000, cacheRead: 600_000, cacheWrite: 0, total: 677_000 };
		bossCost = 0.25;
		const fin2 = await rt.finishTask("boss", r2.taskId, { outcome: "done", summary: "Wave 2 delivered" });
		expect(fin2.ok, fin2.message).toBe(true);

		const rows = readTaskMetrics(paths).filter((m) => m.role === "boss");
		expect(rows.length, `expected 2 boss metric rows: ${JSON.stringify(rows)}`).toBe(2);
		expect(rows[0]?.taskId).toBe(r1.taskId);
		expect(rows[0]?.usage.total).toBe(455_000);
		expect(Math.abs((rows[0]?.cost ?? 0) - 0.18)).toBeLessThan(1e-6);
		expect(rows[0]?.model).toBe("google/gemini-pro");
		expect(rows[1]?.taskId).toBe(r2.taskId);
		expect(rows[1]?.usage.total).toBe(222_000);
		expect(Math.abs((rows[1]?.cost ?? 0) - 0.07)).toBeLessThan(1e-6);

		const sum = summarizeTaskMetrics(rows);
		expect(sum.totalTasks).toBe(2);
		expect(sum.byRole.find((r) => r.role === "boss")?.usage.total).toBe(677_000);
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
