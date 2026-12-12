import { expect, it } from "vitest";
import { buildSampleTeam, deferred, initGitRepo, rtOf, type TestRuntime } from "./_task-model-fixture.ts";
import type { Member } from "../../src/team/types.ts";
import { stewardPaths } from "../../src/project/paths.ts";
import * as store from "../../src/workflow/task-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";

import { rmSync } from "node:fs";

const memberAs = (rt: TestRuntime, name: string): Member => rt.team.members[name] as unknown as Member;
const tick = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));

/** A second foreground session over the same project: it shares the on-disk ledger but none of runtime A's in-memory pending state. */
const secondForeground = (dir: string): TestRuntime => {
	const b = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
	b.pool.insert = async () => "";
	b.pool.say = async () => {};
	b.pool.abort = async () => {};
	b.pool.runTask = async () => ({ status: "done", text: "" });
	b.start();
	return b;
};

it("settlement race: finish_task(done) on a task whose member is still running it stops the live turn instead of leaving it running", async () => {
	const dir = initGitRepo("steward-settle-running-");
	const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
	const entered = deferred();
	const hold = deferred();
	let runs = 0;
	let aborts = 0;
	try {
		buildSampleTeam(dir);
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.abort = async () => {
			aborts += 1;
			hold.resolve();
		};
		rt.pool.runTask = async (name, _prompt, _timeout, signal) => {
			runs += 1;
			// The first tool of the turn is what moves the tracker to `running` and binds the taskId.
			rt.tracker.observe(name, { kind: "tool_start", tool: "bash" });
			entered.resolve();
			await hold.promise;
			if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
			return { status: "done", text: "finished after a rejected settlement" };
		};
		rt.start();

		const task = await rt.createTask("w1", "still executing");
		await entered.promise;
		expect(rt.tracker.get("w1")?.state, "precondition: w1 must be running").toBe("running");
		expect(rt.assignedTasksOf("w1").find((r) => r.taskId === task.taskId)?.reportedDone, "precondition: no done report yet").not.toBe(true);

		const settled = await rt.finishTask("boss", task.taskId, { outcome: "done", summary: "accept while it still runs" });
		// An early close stays legitimate (it backfills the done metric), but it must stop the live turn in the same settlement: deleting the ledger row
		// while the member keeps running would hand the work to a vanished ticket.
		expect(settled.ok, `an early close still settles: ${JSON.stringify(settled)}`).toBeTruthy();
		expect(aborts, "the settlement must abort the live turn instead of leaving it running").toBe(1);
		expect(runs, "the settlement must not start a second run").toBe(1);
		expect(rt.assignedTasksOf("w1").some((r) => r.taskId === task.taskId), "the settled row leaves the member's [TASKS]").toBeFalsy();
		expect(rt.tracker.get("w1")?.state === "running", "the aborted turn must not keep the tracker running this ticket").toBeFalsy();
	} finally {
		hold.resolve();
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("settlement race: another member's concurrent ticket must not shield a lone unreported turn from the abort", async () => {
	const dir = initGitRepo("steward-settle-cross-member-");
	const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
	const reviewEntered = deferred();
	const holdReview = deferred();
	const workEntered = deferred();
	const holdWork = deferred();
	const aborts: string[] = [];
	try {
		buildSampleTeam(dir);
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.abort = async (name: string) => {
			aborts.push(name);
			if (name === "r1") holdReview.resolve();
			else holdWork.resolve();
		};
		rt.pool.runTask = async (name, _prompt, _timeout, signal) => {
			rt.tracker.observe(name, { kind: "tool_start", tool: "bash" });
			if (name === "r1") {
				reviewEntered.resolve();
				await holdReview.promise;
			} else {
				workEntered.resolve();
				await holdWork.promise;
			}
			if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
			return { status: "done", text: "finished" };
		};
		rt.start();

		// r1 (reviewer, not serial) carries a concurrent ticket in its live turn while w1 runs a lone unreported ticket of its own.
		const review = await rt.createTask("r1", "review the patch");
		await reviewEntered.promise;
		const side = await rt.createTask("r1", "a read-only side check", undefined, undefined, { readOnly: true });
		expect(rt.concurrentTasks.has(side.taskId), "precondition: r1 must carry a concurrent ticket").toBeTruthy();
		const work = await rt.createTask("w1", "still executing");
		await workEntered.promise;
		expect(rt.tracker.get("w1")?.state, "precondition: w1 must be running").toBe("running");

		const settled = await rt.finishTask("boss", work.taskId, { outcome: "done", summary: "accept w1 while it runs" });
		expect(settled.ok, `the early close still settles: ${JSON.stringify(settled)}`).toBeTruthy();
		// The shared-turn exemption is per member: r1's concurrent ticket says nothing about w1, whose lone turn must still be stopped.
		expect(aborts.filter((name) => name === "w1").length, `w1's lone turn must be aborted: ${JSON.stringify(aborts)}`).toBe(1);
		expect(aborts.includes("r1"), "r1's shared turn must not be killed").toBeFalsy();
		expect(rt.assignedTasksOf("w1").some((r) => r.taskId === work.taskId), "the settled row leaves w1's [TASKS]").toBeFalsy();
		const cancelled = await rt.finishTask("boss", side.taskId, { outcome: "cancelled", summary: "stop the side check" });
		expect(cancelled.ok && cancelled.taskId === side.taskId, `the concurrent ticket still cancels: ${JSON.stringify(cancelled)}`).toBeTruthy();
		expect(review.taskId, "the review ticket is untouched").toBeTruthy();
	} finally {
		holdReview.resolve();
		holdWork.resolve();
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("settlement race: an early done close waits for the aborted turn's delayed usage settlement instead of booking an empty metric", async () => {
	const dir = initGitRepo("steward-settle-late-usage-");
	const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-late-usage", deliverToBoss: () => {} }));
	const entered = deferred();
	const hold = deferred();
	const aborts: string[] = [];
	try {
		buildSampleTeam(dir);
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.abort = async (name: string) => {
			aborts.push(name);
		};
		rt.pool.runTask = async (_name, _prompt, _timeout, signal) => {
			rt.tracker.observe("w1", { kind: "tool_start", tool: "bash" });
			entered.resolve();
			// A real turn does not write its usage the instant it is aborted: the wrap-up lands ~200ms later, after the abort has been delivered.
			await Promise.race([hold.promise, new Promise<void>((resolve) => setTimeout(resolve, 200))]);
			rt.pool.eventHandlers[0]!("w1", {
				kind: "usage",
				generation: 1,
				usage: { input: 400, output: 200, cacheRead: 0, cacheWrite: 0, total: 600 },
				cost: 0.05,
			});
			if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
			return { status: "done", text: "finished" };
		};
		rt.start();

		const work = await rt.createTask("w1", "long build");
		await entered.promise;
		expect(rt.tracker.get("w1")?.state, "precondition: w1 must be running").toBe("running");
		const settled = await rt.finishTask("boss", work.taskId, { outcome: "done", summary: "accept early while it runs" });
		expect(settled.ok, `the early close still settles: ${JSON.stringify(settled)}`).toBeTruthy();
		expect(aborts.filter((name) => name === "w1").length, `w1's lone turn must be aborted: ${JSON.stringify(aborts)}`).toBe(1);
		const metrics = rt.taskMetrics().filter((m) => m.taskId === work.taskId);
		expect(metrics.length, `exactly one done metric must be written: ${JSON.stringify(metrics)}`).toBe(1);
		expect(metrics[0]?.status, `the metric is done: ${JSON.stringify(metrics[0])}`).toBe("done");
		// The abort's own end-write is blocked by `settledByFinish`, so an empty bucket here would truncate w1's usage for good.
		expect(metrics[0]?.usage.total, `the metric must carry the delayed usage, not an empty bucket: ${JSON.stringify(metrics[0])}`).toBe(600);
		expect(Math.abs((metrics[0]?.cost ?? 0) - 0.05) < 1e-9, `the metric must carry the delayed cost: ${JSON.stringify(metrics[0])}`).toBeTruthy();
	} finally {
		hold.resolve();
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("settlement compatibility: a member parked in waiting, or one that already reported done, still settles as before", async () => {
	const dir = initGitRepo("steward-settle-compat-");
	const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
	const waitingEntered = deferred();
	const holdWaiting = deferred();
	const reportedEntered = deferred();
	const holdReported = deferred();
	let aborts = 0;
	let phase: "waiting" | "reported" = "waiting";
	try {
		buildSampleTeam(dir);
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.abort = async () => {
			aborts += 1;
			holdWaiting.resolve();
		};
		rt.pool.runTask = async (name, _prompt, _timeout, signal) => {
			if (phase === "waiting") {
				rt.tracker.observe(name, { kind: "waiting" });
				waitingEntered.resolve();
				await holdWaiting.promise;
			} else {
				rt.tracker.observe(name, { kind: "tool_start", tool: "bash" });
				reportedEntered.resolve();
				await holdReported.promise;
			}
			if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
			return { status: "done", text: "finished" };
		};
		rt.start();

		// 1) Waiting + unreported: closing the open ticket must still end the suspended wait.
		const waitingTask = await rt.createTask("w1", "parked in waiting");
		await waitingEntered.promise;
		const settledWaiting = await rt.finishTask("boss", waitingTask.taskId, { outcome: "done", summary: "close the waiting ticket" });
		expect(settledWaiting.ok, `a waiting member still settles as done: ${JSON.stringify(settledWaiting)}`).toBeTruthy();
		expect(aborts, "settling a waiting member aborts its suspended wait").toBe(1);

		// 2) Running + already reported done: reported work still settles (the wrap-up wait is skipped here for speed).
		phase = "reported";
		const reportedTask = await rt.createTask("w1", "reports then keeps wrapping up");
		await reportedEntered.promise;
		rt.delivery.deliverReport(memberAs(rt, "w1"), { kind: "report", generation: 1, reportKind: "done", escalate: false, taskId: reportedTask.taskId, text: "done, wrapping up" });
		const settledReported = await rt.finishTask("boss", reportedTask.taskId, { outcome: "done", summary: "accept the reported work", wrapUpWaitMs: 0 });
		expect(settledReported.ok, `a member that already reported done still settles: ${JSON.stringify(settledReported)}`).toBeTruthy();
	} finally {
		holdWaiting.resolve();
		holdReported.resolve();
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("settlement race: an unreported concurrent ticket riding in the member's live turn is not settled as done", async () => {
	const dir = initGitRepo("steward-settle-concurrent-");
	const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
	const entered = deferred();
	const hold = deferred();
	try {
		buildSampleTeam(dir);
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.abort = async () => {};
		rt.pool.runTask = async (name) => {
			rt.tracker.observe(name, { kind: "tool_start", tool: "grep" });
			entered.resolve();
			await hold.promise;
			return { status: "done", text: "review reply" };
		};
		rt.start();

		// r1 is a reviewer (not serial): the read-only ticket rides in the same live turn as a concurrent ticket.
		const first = await rt.createTask("r1", "review the first patch");
		await entered.promise;
		const concurrent = await rt.createTask("r1", "a read-only side check", undefined, undefined, { readOnly: true });
		expect(rt.concurrentTasks.has(concurrent.taskId), "precondition: the side check must be registered as concurrent").toBeTruthy();

		const settled = await rt.finishTask("boss", concurrent.taskId, { outcome: "done", summary: "accept the side check early" });
		expect(!settled.ok, `an unreported concurrent ticket must not be settled: ${JSON.stringify(settled)}`).toBeTruthy();
		expect(settled.message, `the refusal must point at the missing report: ${settled.message}`).toMatch(/reported done/i);

		rt.delivery.deliverReport(memberAs(rt, "r1"), { kind: "report", generation: 1, reportKind: "done", escalate: false, taskId: concurrent.taskId, text: "side check done" });
		const settledReported = await rt.finishTask("boss", concurrent.taskId, { outcome: "done", summary: "accept the reported side check", wrapUpWaitMs: 0 });
		expect(settledReported.ok, `once it reports done the concurrent ticket settles: ${JSON.stringify(settledReported)}`).toBeTruthy();

		const cancelledFirst = await rt.finishTask("boss", first.taskId, { outcome: "cancelled", summary: "stop the review" });
		expect(cancelledFirst.ok, `the review ticket still cancels normally: ${JSON.stringify(cancelledFirst)}`).toBeTruthy();
	} finally {
		hold.resolve();
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("start race: a first dispatch settled by another foreground before its turn starts must not run", async () => {
	const dir = initGitRepo("steward-start-settled-");
	const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
	const gated = deferred();
	const hold = deferred();
	let runs = 0;
	let b: TestRuntime | undefined;
	let taskId = "";
	try {
		buildSampleTeam(dir);
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.abort = async () => {};
		rt.pool.runTask = async () => {
			runs += 1;
			await hold.promise;
			return { status: "done", text: "should never run" };
		};
		const originalSync = rt.syncMemberContext.bind(rt);
		rt.syncMemberContext = async (name, reanchor) => {
			if (name === "w1" && !taskId) {
				gated.resolve();
				await tick(0);
				return originalSync(name, reanchor);
			}
			return originalSync(name, reanchor);
		};
		rt.start();

		const dispatch = rt.createTask("w1", "must be cancelled before it starts");
		await gated.promise;
		taskId = (await dispatch).taskId;
		const paths = stewardPaths(dir);
		expect(store.readTaskLedger(paths).get(taskId)?.state, "precondition: the first dispatch writes an active row before running").toBe("active");

		// Another foreground really settles the ticket (row, history and ledger cleanup) while runtime A is still blocked before its turn.
		b = secondForeground(dir);
		const foreign = await b.finishTask("boss", taskId, { outcome: "cancelled", summary: "cancelled from another foreground" });
		expect(foreign.ok, `the other foreground must be able to settle the row: ${JSON.stringify(foreign)}`).toBeTruthy();
		expect(store.readTaskLedger(paths).has(taskId), "the row is gone from the ledger").toBeFalsy();

		await dispatch;
		await tick();
		expect(runs, "a settled ticket must never start its turn").toBe(0);
	} finally {
		hold.resolve();
		rt.stop();
		try {
			b?.stop();
		} catch {
			/* already stopped */
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

it("start race: a crash retry must not run again once the member already reported done for that row", async () => {
	const dir = initGitRepo("steward-retry-reported-");
	const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
	const entered = deferred();
	const firstRun = deferred();
	let runs = 0;
	let taskId = "";
	try {
		buildSampleTeam(dir);
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.abort = async () => {};
		rt.pool.runTask = async () => {
			runs += 1;
			if (runs > 1) return { status: "done", text: "the retry ran" };
			entered.resolve();
			await firstRun.promise;
			// The member delivers its report and then the first attempt crashes: the row carries `reportedDone` before the retry window opens.
			rt.pool.eventHandlers[0]?.("w1", {
				kind: "report",
				generation: 1,
				taskId,
				reportKind: "done",
				escalate: false,
				text: "delivered before the crash",
			});
			return { status: "failed", text: "", error: "spawn crash" };
		};
		rt.start();

		const task = await rt.createTask("w1", "reports then crashes on the first attempt");
		taskId = task.taskId;
		await entered.promise;
		expect(runs, "precondition: the first attempt is in flight").toBe(1);
		firstRun.resolve();
		await tick(200);
		expect(store.readTaskLedger(stewardPaths(dir)).get(task.taskId)?.reportedDone, "precondition: the row carries the done report").toBe(true);
		expect(runs, "a reported row must not be re-run by the crash retry").toBe(1);
	} finally {
		firstRun.resolve();
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("start race: a crash retry whose row was settled during the crash must not start again", async () => {
	const dir = initGitRepo("steward-retry-settled-");
	const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
	const firstRun = deferred();
	const entered = deferred();
	let runs = 0;
	let b: TestRuntime | undefined;
	try {
		buildSampleTeam(dir);
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.abort = async () => {};
		rt.pool.runTask = async () => {
			runs += 1;
			if (runs > 1) return { status: "done", text: "the retry ran" };
			entered.resolve();
			await firstRun.promise;
			// The first attempt crashes; while it is still unreported, another foreground settles the row.
			const row = store.readTaskLedger(stewardPaths(dir));
			for (const [id, record] of row) {
				if (record.target === "w1" && record.state === "active" && b) await b.finishTask("boss", id, { outcome: "cancelled", summary: "settled mid-crash" });
			}
			return { status: "failed", text: "", error: "spawn crash" };
		};
		rt.start();

		const task = await rt.createTask("w1", "crashes on the first attempt");
		b = secondForeground(dir);
		await entered.promise;
		expect(runs, "precondition: the first attempt is in flight").toBe(1);
		firstRun.resolve();
		await tick(200);
		expect(runs, "a settled ticket must not be retried after a crash").toBe(1);
		expect(rt.assignedTasksOf("w1").some((r) => r.taskId === task.taskId), "the row stays settled").toBeFalsy();
	} finally {
		firstRun.resolve();
		rt.stop();
		try {
			b?.stop();
		} catch {
			/* already stopped */
		}
		rmSync(dir, { recursive: true, force: true });
	}
});
