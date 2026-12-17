/**
 * Ghost-row re-queue (P1): the two recovery enqueue paths used to call `queueTask` without `requireExistingRow`, so a ticket that another
 * front-end settled inside the interruption window (stop/pause/fire quiesce+abort) was rebuilt from the stale in-memory snapshot and ran
 * one more round, overwriting the report already published by that front-end. Probes A/C/D below are the explorer's reproductions;
 * the control (`resumeTasks`) already refuses, because it validates the row before enqueueing.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { expect, it } from "vitest";
import { reportFile } from "../../src/project/paths.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger, writeTaskLedger } from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import {
	buildTeam,
	doneOutcome,
	queuedTaskOf,
	runtimeInternals,
	seedLedger,
	stubPool,
} from "./_ledger-fixture.ts";

const SETTLED_REPORT = "SETTLED REPORT BY THE OTHER FRONT-END\n";

/** One active row whose report is already on disk, then another front-end deletes the row (finish_task done). */
function stageSettledRow(
	fixture: ReturnType<typeof freshProject>,
	sessionId: string,
	taskId: string,
	target: string,
	text: string,
): { rt: ReturnType<typeof runtimeInternals>; reportPath: string; acceptedAt: number } {
	const acceptedAt = Date.now() - 60_000;
	buildTeam(fixture);
	seedLedger(fixture.paths, [
		{
			taskId,
			text,
			target,
			assigner: "boss",
			assignerLabel: "boss",
			state: "active",
			generation: 1,
			createdAt: acceptedAt,
			run: { sessionId, sender: "boss", generation: 1, acceptedAt },
		},
	]);
	const rt = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId, deliverToBoss: () => {} }));
	stubPool(rt);
	const reportPath = reportFile(fixture.paths, taskId);
	mkdirSync(dirname(reportPath), { recursive: true });
	writeFileSync(reportPath, SETTLED_REPORT, "utf8");
	return { rt, reportPath, acceptedAt };
}

function settleElsewhere(fixture: ReturnType<typeof freshProject>, taskId: string): void {
	const ledger = readTaskLedger(fixture.paths);
	ledger.delete(taskId);
	writeTaskLedger(fixture.paths, ledger);
}

it("ghost re-queue A: recoverQuiesced must not rebuild a row settled by another front-end", async () => {
	const sessionId = "sess-recover-ghost";
	const taskId = "t-recover-ghost";
	const fixture = freshProject("recover-ghost");
	const text = "task closed by another front-end during the failed stop window";
	const { rt, reportPath, acceptedAt } = stageSettledRow(fixture, sessionId, taskId, "w1", text);
	const pendingEntry = { taskId, target: "w1", assigner: "boss", text, cancellation: new AbortController() };
	const queued = queuedTaskOf(pendingEntry, { generation: 1, sender: "boss", acceptedAt });
	let runs = 0;
	rt.pool.runTask = async () => {
		runs += 1;
		return doneOutcome("done");
	};
	try {
		// The other front-end settles inside the window between quiesce and this recovery call.
		settleElsewhere(fixture, taskId);
		const resumed = await rt.tasks.recoverQuiesced(new Map([[taskId, queued]]), new Map([["w1", 1]]));
		await rt.settlePending(5000);
		const rows = [...readTaskLedger(fixture.paths).keys()];
		const reportAfter = readFileSync(reportPath, "utf8");
		expect.soft(rows, `no row may be rebuilt, actual rows=${JSON.stringify(rows)}`).toEqual([]);
		expect.soft(runs, `the settled ticket must never run again, actual runTask=${runs}`).toBe(0);
		expect.soft(resumed, `recoverQuiesced must skip it, actual requeued=${resumed}`).toBe(0);
		expect.soft(reportAfter, `the published report must keep its bytes, actual=${JSON.stringify(reportAfter)}`).toBe(SETTLED_REPORT);
	} finally {
		await rt.stopAndWait();
	}
});

it("ghost re-queue C: the public stop path's recovery must not revive a row settled inside the failed-stop window", async () => {
	const fixture = freshProject("recover-stop-flow");
	const sessionId = "sess-stop-flow";
	const taskId = "t-stop-flow";
	const text = "task settled by another front-end while /steward stop is winding the member down";
	const { rt, reportPath } = stageSettledRow(fixture, sessionId, taskId, "w1", text);
	const pendingEntry = { taskId, target: "w1", assigner: "boss", text, cancellation: new AbortController() };
	rt.pending.set(taskId, pendingEntry);
	let runs = 0;
	rt.pool.runTask = async () => {
		runs += 1;
		return doneOutcome("done");
	};
	// The other front-end settles the row, then this front-end's abort fails -> stopMemberWork catch -> recoverQuiesced.
	rt.pool.abort = async () => {
		settleElsewhere(fixture, taskId);
		throw new Error("simulated: could not confirm the member stopped");
	};
	try {
		const stopResult = await (rt as unknown as { stopWork(t: string): Promise<{ ok: boolean; message: string }> }).stopWork("w1");
		await rt.settlePending(5000);
		const rows = [...readTaskLedger(fixture.paths).keys()];
		const reportAfter = readFileSync(reportPath, "utf8");
		expect.soft(stopResult.ok, `stop must report the failure honestly: ${stopResult.message}`).toBe(false);
		expect.soft(rows, `no row may be rebuilt, actual rows=${JSON.stringify(rows)}`).toEqual([]);
		expect.soft(runs, `the settled ticket must never run again, actual runTask=${runs}`).toBe(0);
		expect.soft(reportAfter, `the published report must keep its bytes, actual=${JSON.stringify(reportAfter)}`).toBe(SETTLED_REPORT);
	} finally {
		await rt.stopAndWait();
	}
});

it("ghost re-queue D: requeueSurvivingConcurrentTasks must not rebuild a concurrent row settled meanwhile", async () => {
	const fixture = freshProject("requeue-concurrent-ghost");
	const sessionId = "sess-requeue-concurrent";
	const taskId = "t-concurrent-ghost";
	const text = "concurrent steer settled by another front-end while the main task aborts";
	const { rt, reportPath } = stageSettledRow(fixture, sessionId, taskId, "w1", text);
	const pendingEntry = { taskId, target: "w1", assigner: "boss", text, cancellation: new AbortController() };
	rt.pending.set(taskId, pendingEntry);
	rt.concurrentTasks.add(taskId);
	let runs = 0;
	rt.pool.runTask = async () => {
		runs += 1;
		return doneOutcome("done");
	};
	try {
		// The other front-end settles (row deleted) before the survivor re-queue scans pending.
		settleElsewhere(fixture, taskId);
		(rt.tasks as unknown as { requeueSurvivingConcurrentTasks(t: string): void }).requeueSurvivingConcurrentTasks("w1");
		await rt.settlePending(5000);
		const rows = [...readTaskLedger(fixture.paths).keys()];
		expect.soft(rows, `no row may be rebuilt, actual rows=${JSON.stringify(rows)}`).toEqual([]);
		expect.soft(runs, `the settled concurrent ticket must never run again, actual runTask=${runs}`).toBe(0);
		expect.soft(readFileSync(reportPath, "utf8"), "the settled report must keep its bytes").toBe(SETTLED_REPORT);
	} finally {
		await rt.stopAndWait();
	}
});

it("ghost re-queue B (control): resumeTasks already refuses to resurrect the same settled row", async () => {
	const fixture = freshProject("resume-ghost-control");
	const sessionId = "sess-recover-ghost";
	const taskId = "t-recover-ghost";
	const text = "task closed by another front-end during the failed stop window";
	const { rt } = stageSettledRow(fixture, sessionId, taskId, "w1", text);
	let runs = 0;
	rt.pool.runTask = async () => {
		runs += 1;
		return doneOutcome("done");
	};
	try {
		settleElsewhere(fixture, taskId);
		const resumed = rt.tasks.resumeTasks();
		await rt.settlePending(5000);
		expect.soft([...readTaskLedger(fixture.paths).keys()], "control: resume must not rebuild the row").toEqual([]);
		expect.soft(runs, "control: resume must not run it again").toBe(0);
		expect.soft(resumed, "control: resume must resume nothing").toBe(0);
	} finally {
		await rt.stopAndWait();
	}
});

it("ghost re-queue E: recoverQuiesced surfaces an async queue failure through onWarning without waiting for the run", async () => {
	const fixture = freshProject("recover-async-fail");
	buildTeam(fixture);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-recover-async",
			deliverToBoss: () => {},
			onWarning: (message: string) => warnings.push(message),
		}),
	);
	stubPool(rt);
	const taskId = "t-recover-async";
	const pendingEntry = { taskId, target: "w1", assigner: "boss", text: "recover me", cancellation: new AbortController() };
	const queued = queuedTaskOf(pendingEntry, { generation: 1, sender: "boss", acceptedAt: Date.now() });
	rt.tasks.queueTask = () => Promise.reject(new Error("async resume failure"));
	const resumed = await rt.tasks.recoverQuiesced(new Map([[taskId, queued]]), new Map([["w1", 1]]));
	// Acceptance is counted upfront: a rejection that lands after the queue accepted the attempt can only be reported through
	// `onWarning` — the count is already in the caller's hands and the queue promise tracks the whole resumed run.
	expect(resumed, "a queue-accepted attempt must count as queued").toBe(1);
	expect(warnings.join("\n"), "the async failure must surface through onWarning").toContain("async resume failure");
});

it("ghost re-queue F: recoverQuiesced awaits queued successes and returns the resumed count", async () => {
	const fixture = freshProject("recover-async-success");
	buildTeam(fixture);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-recover-success",
			deliverToBoss: () => {},
			onWarning: (message: string) => warnings.push(message),
		}),
	);
	stubPool(rt);
	const taskId = "t-recover-success";
	const pendingEntry = { taskId, target: "w1", assigner: "boss", text: "recover me too", cancellation: new AbortController() };
	const queued = queuedTaskOf(pendingEntry, { generation: 1, sender: "boss", acceptedAt: Date.now() });
	let calls = 0;
	rt.tasks.queueTask = () => {
		calls += 1;
		return Promise.resolve();
	};
	const resumed = await rt.tasks.recoverQuiesced(new Map([[taskId, queued]]), new Map([["w1", 1]]));
	expect(calls, "the same-generation task must be re-queued once").toBe(1);
	expect(resumed, "a settled queue success must be counted").toBe(1);
	expect(warnings, "a successful recovery must not emit a warning").toEqual([]);
});

it("ghost re-queue G: recoverQuiesced counts queue-accepted attempts upfront and classifies synchronous queue failures as failed", async () => {
	const fixture = freshProject("recover-count");
	buildTeam(fixture);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-recover-count",
			deliverToBoss: () => {},
			onWarning: (message: string) => warnings.push(message),
		}),
	);
	stubPool(rt);
	const generations = new Map([["w1", 1]]);
	const entryOf = (taskId: string, text: string) =>
		queuedTaskOf(
			{ taskId, target: "w1", assigner: "boss", text, cancellation: new AbortController() },
			{ generation: 1, sender: "boss", acceptedAt: Date.now() },
		);
	// Queued: the queue accepts and hands back a promise that cannot settle inside this call — no microtask settle-wait,
	// the attempt still counts as resumed/queued.
	let accepted = 0;
	rt.tasks.queueTask = () => {
		accepted += 1;
		return new Promise<void>(() => {});
	};
	const queuedResumed = await rt.tasks.recoverQuiesced(
		new Map([["t-recover-queued", entryOf("t-recover-queued", "queue me")]]),
		generations,
	);
	expect(accepted, "the accepted attempt must really reach queueTask").toBe(1);
	expect(queuedResumed, "a queue-accepted attempt must count without awaiting its settlement").toBe(1);
	expect(warnings, "a queued attempt must not warn").toEqual([]);
	// Failed: `queueTask` throws synchronously (the `RowVanished` shape) — not counted, and the failure warns.
	rt.tasks.queueTask = () => {
		throw new Error("row vanished during the stop window");
	};
	const failedResumed = await rt.tasks.recoverQuiesced(
		new Map([["t-recover-failed", entryOf("t-recover-failed", "drop me")]]),
		generations,
	);
	expect(failedResumed, "a synchronously failed queue must not count as resumed").toBe(0);
	expect(warnings.join("\n"), "the synchronous failure must surface through onWarning").toContain(
		"row vanished during the stop window",
	);
});
