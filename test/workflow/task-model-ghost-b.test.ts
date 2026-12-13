import { expect, it, } from "vitest";
import type { VizEvent } from "../../src/tui/view/types.js";
import { assertRejects, buildSampleTeam, deferred, rtOf, type LedgerTask, type TestRuntime } from "./_task-model-fixture.ts";
import * as __load2 from "../../src/project/paths.ts";
import * as __load3 from "../../src/team/types.ts";
import * as injectModule from "../../src/workflow/inject.ts";

const { MEMBER_TASK_MAX_CHARS } = injectModule;
import * as __load1 from "../../src/workflow/report.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import * as __load0 from "../../src/workflow/task-journal.ts";

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

it("task-model/r1-ghost-zero-side-effects: a rejected dispatch must add no files on disk and emit no assign event", async () => {
	const { readTasks } = __load0;
	const { makeTaskId } = __load1;
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-diskdiff-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const { readdirSync: readDir, statSync } = await import("node:fs");
		const tree = (rootDir: string): Record<string, string> => {
			const out: Record<string, string> = {};
			const walk = (current: string) => {
				for (const entry of readDir(current, { withFileTypes: true })) {
					const full = join(current, entry.name);
					if (entry.isDirectory()) walk(full);
					else {
						const body = readFileSync(full, "utf8").replace(/\d{13}/g, "<ts>");
						out[full.slice(rootDir.length)] = `${statSync(full).size}:${body.length}`;
					}
				}
			};
			walk(rootDir);
			return out;
		};

		const viz: VizEvent[] = [];
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-r1-ghost-diskdiff", deliverToBoss: () => {}, onViz: (event) => viz.push(event) }));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.runTask = async () => {
			await new Promise((resolve) => setTimeout(resolve, 4000));
			return { status: "done", text: "x" };
		};
		rt.start();
		// Run one long task first so w1 reaches "has an in-flight task", then create the paused task.
		await rt.insert("w1", "A's long run");
		await new Promise((resolve) => setTimeout(resolve, 100));
		rt.stop();
		writeFileSync(
			paths.tasks,
			`${JSON.stringify({ version: 1, tasks: [{ taskId: makeTaskId(), target: "w1", text: "edit A", generation: 1, sessionId: "sess-r1-ghost-diskdiff-old", createdAt: Date.now() }] }, null, 2)}\n`,
			"utf8",
		);

		const rtB: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-r1-ghost-diskdiff-b", deliverToBoss: () => {}, onViz: (event) => viz.push(event) }));
		rtB.pool.insert = async () => "";
		rtB.pool.say = async () => {};
		rtB.pool.runTask = async () => ({ status: "done", text: "ok" });
		rtB.start();
		// The baseline snapshot is taken once the new session is fully up, so only the disk delta of "this rejected dispatch" is compared.
		await new Promise((resolve) => setTimeout(resolve, 200));
		const before = tree(paths.root);
		const longBody = `refused dispatch (oversized body) ${"z".repeat(9000)}`;
		const refusedId = "t-20261201000000-diskdiff";
		await assertRejects(() => rtB.insert("w1", longBody, { taskId: refusedId }), /still has a paused task/);
		await new Promise((resolve) => setTimeout(resolve, 800));

		const after = tree(paths.root);
		const added = Object.keys(after).filter((key) => !(key in before));
		const removed = Object.keys(before).filter((key) => !(key in after));
		const changed = Object.keys(after).filter((key) => key in before && before[key] !== after[key]);
		expect(added.length, `a rejected dispatch must add no files under the steward dir: ${JSON.stringify(added)}`).toBe(0);
		expect(removed.length, `a rejected dispatch must not delete existing files: ${JSON.stringify(removed)}`).toBe(0);
		expect(changed.length, `a rejected dispatch must not modify existing files: ${JSON.stringify(changed)}`).toBe(0);
		expect(!existsSync(join(paths.root, "tasks", `${refusedId}.md`)), `a rejected dispatch must not leave a body file: tasks/${refusedId}.md`).toBeTruthy();
		expect(!rtB.pending.has(refusedId), "a rejected dispatch must not stay in pending").toBeTruthy();
		expect(!readTasks(paths).some((task) => task.taskId === refusedId), "a rejected dispatch must not stay in tasks.json").toBeTruthy();
		expect(viz.filter((event) => event.kind === "message" && event.messageKind === "assign" && event.taskId === refusedId).length, `a rejected dispatch must not emit an assign event: ${JSON.stringify(viz.filter((event) => event.kind === "message" && event.taskId === refusedId))}`).toBe(0);
		await rtB.stopAndWait();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r1-ghost-ledger-disk-fails: when the ledger truly cannot be persisted (rename fails) insert must reject, never return a success shape", async () => {
	const { readTasks } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-diskfail-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-r1-ghost-diskfail", deliverToBoss: () => {}, onViz: () => {} }));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		const entered: string[] = [];
		rt.pool.runTask = async (target) => {
			entered.push(target);
			return { status: "done", text: "done" };
		};
		rt.start();
		// A real write failure: the ledger path becomes a directory, so writeJsonAtomic's temp-file rename must fail (EISDIR/ENOTEMPTY/EEXIST),
		// while mutateAssignedTasks swallows such exceptions and keeps the in-memory state by default — only strict makes it reject to the caller.
		const ledgerBackup = existsSync(paths.tasks) ? readFileSync(paths.tasks, "utf8") : undefined;
		rmSync(paths.tasks, { force: true });
		mkdirSync(paths.tasks, { recursive: true });
		const before = ledgerBackup === undefined ? [] : ((JSON.parse(ledgerBackup).tasks ?? []) as LedgerTask[]).map((task) => task.taskId);
		const blockedId = "t-20261201000000-ledgerdisk";
		let outcome = "RESOLVED";
		try {
			await rt.insert("w1", "edit J", { taskId: blockedId });
		} catch {
			outcome = "REJECTED";
		}
		expect(outcome, `when the ledger cannot be persisted insert must reject, actual ${outcome}`).toBe("REJECTED");
		// After the rollback there must be no "in memory but not on disk" half task, and it must never really run.
		expect(!rt.pending.has(blockedId), "it must not stay in pending after a ledger write failure").toBeTruthy();
		expect(!rt.taskPromises.has(blockedId), "no round promise may remain after a ledger write failure").toBeTruthy();
		expect(!rt.taskQueues.has("w1"), `after a ledger write failure the round must not be queued in taskQueues: ${JSON.stringify([...rt.taskQueues.keys()])}`).toBeTruthy();
		expect(entered.length, `after a ledger write failure it must never enter execution: ${JSON.stringify(entered)}`).toBe(0);
		expect(!existsSync(join(paths.root, "tasks", `${blockedId}.md`)), `after a ledger write failure no body file may remain: tasks/${blockedId}.md`).toBeTruthy();
		rmSync(paths.tasks, { recursive: true, force: true });
		if (ledgerBackup !== undefined) writeFileSync(paths.tasks, ledgerBackup, "utf8");
		expect(!readTasks(paths).some((task) => task.taskId === blockedId), "it must not stay in tasks.json after a ledger write failure").toBeTruthy();
		expect((ledgerBackup === undefined ? [] : ((JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []) as LedgerTask[]).map((task) => task.taskId)).length, "the ledger row count should return to its original value").toBe(before.length);
		await rt.stopAndWait();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r1-ghost-busy-context-reject: when context delivery to a busy non-writing member fails, the dispatch must reject with zero ledger/snapshot/body/assign residue and an unchanged queue tail", async () => {
	const { readTasks } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-ctxreject-"));
	const hold = deferred<void>();
	const entered = deferred<void>();
	try {
		const { paths } = buildSampleTeam(dir);
		const ledgerRows = (): LedgerTask[] =>
			existsSync(paths.tasks) ? (JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []) : [];
		const ids = (rows: LedgerTask[]) => rows.map((row) => row.taskId).sort();
		const tasksDirOf = () => (existsSync(join(paths.root, "tasks")) ? readdirSync(join(paths.root, "tasks")) : []);
		const viz: VizEvent[] = [];
		const rt: TestRuntime = rtOf(new StewardRuntime({
			cwd: dir,
			sessionId: "sess-r1-ghost-ctxreject",
			deliverToBoss: () => {},
			onViz: (event) => viz.push(event),
		}));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.runTask = async () => {
			entered.resolve();
			await hold.promise;
			return { status: "done", text: "first review conclusion" };
		};
		rt.start();

		// Precondition: r1 is a reviewer (not a writing task); hang one running task on it first — the next dispatch then takes the "busy non-writer" branch.
		const first = await rt.createTask("r1", "review task one");
		await entered.promise;
		expect(rt.taskQueues.has("r1"), `the first task should already be queued in taskQueues: ${JSON.stringify([...rt.taskQueues.keys()])}`).toBeTruthy();
		const chainBefore = rt.taskQueues.get("r1");
		const ledgerBefore = ids(ledgerRows());
		const journalBefore = ids(readTasks(paths));
		const tasksDirBefore = tasksDirOf();
		const pendingBefore = new Set(rt.pending.keys());
		const promisesBefore = new Set(rt.taskPromises.keys());

		// Injection: pushing context to the busy r1 throws synchronously (equivalent to the real pool.setContext being rejected).
		const realSetContext = rt.pool.setContext.bind(rt.pool);
		let rejectCtx = true;
		rt.pool.setContext = async (name, ctx) => {
			if (rejectCtx && name === "r1") throw new Error("injected: context delivery failure");
			return realSetContext(name, ctx);
		};

		const ghostText = `review task two (context delivery always fails) ${"y".repeat(MEMBER_TASK_MAX_CHARS)}`;
		expect(ghostText.length, "the body must exceed the persist threshold so the body-file cleanup is exercised").toBeGreaterThan(MEMBER_TASK_MAX_CHARS);
		// Real entry point: rt.createTask reaches the busy non-writer branch and awaits the context push.
		await assertRejects(
			() => rt.createTask("r1", ghostText),
			/injected: context delivery failure/,
			"a context delivery failure to a busy member must reject to the caller, not be swallowed into a success receipt",
		);
		rejectCtx = false;

		// (a) zero residue from this dispatch: ledger, pending, tasks.json snapshot, long body
		expect(JSON.stringify(ids(ledgerRows())), `the ledger must not keep this row: ${JSON.stringify(ids(ledgerRows()))}`).toBe(JSON.stringify(ledgerBefore));
		expect(ledgerRows().length, `the ledger row count should return to its original value: ${ledgerBefore.length} -> ${ledgerRows().length}`).toBe(ledgerBefore.length);
		const journalAfter = ids(readTasks(paths));
		expect(journalAfter.every((id) => journalBefore.includes(id)), `tasks.json must gain no registration: ${JSON.stringify(journalAfter)} not in ${JSON.stringify(journalBefore)}`).toBeTruthy();
		const extraPending = [...rt.pending.keys()].filter((id) => !pendingBefore.has(id));
		expect(extraPending.length, `pending must not keep this registration: ${JSON.stringify(extraPending)}`).toBe(0);
		const extraPromises = [...rt.taskPromises.keys()].filter((id) => !promisesBefore.has(id));
		expect(extraPromises.length, `no round promise may remain for this call: ${JSON.stringify(extraPromises)}`).toBe(0);
		const extraFiles = tasksDirOf().filter((file) => !tasksDirBefore.includes(file));
		expect(extraFiles.length, `a rejected dispatch must not leave a body file: ${JSON.stringify(extraFiles)}`).toBe(0);

		// (b) a rejection path may not emit a single assign (events must wait until delivery/queueing really succeeded)
		expect(!viz.some((event) => event.kind === "message" && event.messageKind === "assign" && event.taskId !== first.taskId), `a rejected dispatch must not emit an assign event: ${JSON.stringify(viz.filter((event) => event.kind === "message" && event.taskId !== first.taskId))}`).toBeTruthy();
		expect(viz.filter((event) => event.kind === "message" && event.messageKind === "assign" && event.taskId === first.taskId).length, "a successful dispatch should still emit its own assign event").toBe(1);

		// (c) the existing tail is untouched: the chain is still the original and the first task is still pending and settles normally
		expect(rt.taskQueues.get("r1"), "a rollback must not detach the member's existing queue tail").toBe(chainBefore);
		expect(rt.pending.has(first.taskId), "existing tasks must not be swept away by a rollback").toBeTruthy();
		hold.resolve();
		await rt.settlePending(3000);
		expect(rt.assignedTasksOf("r1").some((rec) => rec.taskId === first.taskId && rec.state === "pending_review"), "the first task should settle normally as pending_review").toBeTruthy();
		await rt.stopAndWait();
	} finally {
		hold.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r1-ghost-busy-queue-throw: in the busy non-writing branch, when the queue tail ends during context delivery, a synchronous fallback-queueing throw must reject with the original error and zero residue", async () => {
	const { readTasks } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-busythrow-"));
	const hold = deferred<void>();
	const entered = deferred<void>();
	try {
		const { paths } = buildSampleTeam(dir);
		const ledgerRows = (): LedgerTask[] =>
			existsSync(paths.tasks) ? (JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []).slice() : [];
		const ids = (rows: LedgerTask[]) => rows.map((row) => row.taskId).sort();
		const tasksDirOf = () => (existsSync(join(paths.root, "tasks")) ? readdirSync(join(paths.root, "tasks")) : []);
		const viz: VizEvent[] = [];
		const rt: TestRuntime = rtOf(new StewardRuntime({
			cwd: dir,
			sessionId: "sess-r1-ghost-busythrow",
			deliverToBoss: () => {},
			onViz: (event) => viz.push(event),
		}));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.runTask = async () => {
			entered.resolve();
			await hold.promise;
			return { status: "done", text: "first review conclusion" };
		};
		rt.start();

		const first = await rt.createTask("r1", "review task one");
		await entered.promise;
		expect(rt.taskQueues.has("r1"), `the first task should already be queued in taskQueues: ${JSON.stringify([...rt.taskQueues.keys()])}`).toBeTruthy();
		const ledgerBefore = ids(ledgerRows());
		const journalBefore = ids(readTasks(paths));
		const tasksDirBefore = tasksDirOf();
		const pendingBefore = new Set(rt.pending.keys());
		const promisesBefore = new Set(rt.taskPromises.keys());

		// Injection: the first task finishes exactly during the context push (the tail detaches itself), so once the push returns the "fall back to standalone queueing" branch must run.
		const realSetContext = rt.pool.setContext.bind(rt.pool);
		let endFirstDuringCtx = true;
		rt.pool.setContext = async (name, ctx) => {
			if (endFirstDuringCtx && name === "r1" && rt.pending.size > 1) {
				endFirstDuringCtx = false;
				hold.resolve();
				await new Promise((resolve) => setTimeout(resolve, 120));
			}
			return realSetContext(name, ctx);
		};
		// Injection: the fallback queueing throws synchronously (in reality a ledger write or enqueue preparation failure inside queueTask).
		const realQueueTask = rt.tasks.queueTask.bind(rt.tasks);
		let throwQueue = true;
		rt.tasks.queueTask = (...args) => {
			if (throwQueue) {
				hold.resolve();
				throw new Error("injected: fallback queueing failure");
			}
			return realQueueTask(...args);
		};

		await assertRejects(
			() => rt.createTask("r1", "review task two"),
			/injected: fallback queueing failure/,
			"a synchronous fallback-queueing throw must reject the original error to the caller",
		);
		throwQueue = false;

		// (a) zero residue from this dispatch: ledger, pending, tasks.json snapshot
		expect(JSON.stringify(ids(ledgerRows())), `the ledger must not keep this row: ${JSON.stringify(ids(ledgerRows()))}`).toBe(JSON.stringify(ledgerBefore));
		const journalAfter = ids(readTasks(paths));
		expect(journalAfter.every((id) => journalBefore.includes(id)), `tasks.json must gain no registration: ${JSON.stringify(journalAfter)} not in ${JSON.stringify(journalBefore)}`).toBeTruthy();
		const extraPending = [...rt.pending.keys()].filter((id) => !pendingBefore.has(id));
		expect(extraPending.length, `it must not stay in pending after the failure: ${JSON.stringify(extraPending)}`).toBe(0);
		const extraPromises = [...rt.taskPromises.keys()].filter((id) => !promisesBefore.has(id));
		expect(extraPromises.length, `no round promise may remain after the failure: ${JSON.stringify(extraPromises)}`).toBe(0);
		const extraFiles = tasksDirOf().filter((file) => !tasksDirBefore.includes(file));
		expect(extraFiles.length, `no body file may remain after the failure: ${JSON.stringify(extraFiles)}`).toBe(0);

		// (b) a rejection path may not emit an assign
		expect(!viz.some((event) => event.kind === "message" && event.messageKind === "assign" && event.taskId !== first.taskId), `a rejected dispatch must not emit an assign event: ${JSON.stringify(viz.filter((event) => event.kind === "message" && event.taskId !== first.taskId))}`).toBeTruthy();

		// (c) the existing task must not be dragged away by the rollback: the first task settled normally into pending review and its report really was written
		await rt.settlePending(3000);
		expect(rt.assignedTasksOf("r1").some((rec) => rec.taskId === first.taskId && rec.state === "pending_review"), "the existing task should settle normally as pending_review").toBeTruthy();
		expect(existsSync(rt.assignedTasksOf("r1").find((rec) => rec.taskId === first.taskId)?.reportPath ?? ""), "the existing task's report must really be written").toBeTruthy();

		// After the rollback the member can still take work (the rollback did not break the queue or the member)
		rt.tasks.queueTask = realQueueTask;
		rt.pool.runTask = async () => ({ status: "done", text: "third review conclusion" });
		const after = await rt.createTask("r1", "review task three");
		expect(rt.pending.has(after.taskId), "after a rollback failure the member must still accept work normally").toBeTruthy();
		await rt.settlePending(3000);
		await rt.stopAndWait();
	} finally {
		hold.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r1-ghost-busy-success-assign: in the busy non-writing branch a real successful delivery ledgers the task, adds it to the concurrency set, and emits an assign event", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-busyok-"));
	const hold = deferred<void>();
	const entered = deferred<void>();
	try {
		buildSampleTeam(dir);
		const viz: VizEvent[] = [];
		const rt: TestRuntime = rtOf(new StewardRuntime({
			cwd: dir,
			sessionId: "sess-r1-ghost-busyok",
			deliverToBoss: () => {},
			onViz: (event) => viz.push(event),
		}));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.runTask = async () => {
			entered.resolve();
			await hold.promise;
			return { status: "done", text: "first review conclusion" };
		};
		rt.start();

		const first = await rt.createTask("r1", "review task one");
		await entered.promise;
		const second = await rt.createTask("r1", "review task two");
		const rec = rt.assignedTasksOf("r1").find((row) => row.taskId === second.taskId);
		expect(rec?.state, `after a real successful delivery it should be ledgered as active: ${JSON.stringify(rec)}`).toBe("active");
		expect(rt.concurrentTasks.has(second.taskId), "after a real successful delivery it should join concurrentTasks").toBeTruthy();
		expect(viz.some((event) => event.kind === "message" && event.messageKind === "assign" && event.taskId === second.taskId), `a successful delivery must emit an assign event: ${JSON.stringify(viz.filter((event) => event.kind === "message" && event.taskId === second.taskId))}`).toBeTruthy();
		expect(rt.pending.has(first.taskId), "the first task is unaffected").toBeTruthy();
		hold.resolve();
		rt.stop();
	} finally {
		hold.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r1-ghost-busy-keep-settled: a failed rollback in the busy branch must not erase records legitimately settled elsewhere", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-keepsettled-"));
	const hold = deferred<void>();
	const entered = deferred<void>();
	try {
		const { paths } = buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-r1-ghost-keepsettled", deliverToBoss: () => {}, onViz: () => {} }));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.runTask = async () => {
			entered.resolve();
			await hold.promise;
			return { status: "done", text: "first review conclusion" };
		};
		rt.start();

		const first = await rt.createTask("r1", "review task one");
		await entered.promise;
		expect(rt.taskQueues.has("r1"), `the first task should already be queued in taskQueues: ${JSON.stringify([...rt.taskQueues.keys()])}`).toBeTruthy();

		// Injection: while the dispatch pushes context, something else settles this record into pending_review (equivalent to the member having legitimately submitted),
		// and only then the context push fails — the rollback must keep this record someone else already handled.
		const realSetContext = rt.pool.setContext.bind(rt.pool);
		let settledId = "";
		rt.pool.setContext = async (name, ctx) => {
			if (!settledId && name === "r1") {
				rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
					for (const rec of tasks.values()) {
						if (rec.target === "r1" && rec.state === "active" && rec.taskId !== first.taskId) {
							rec.state = "pending_review";
							rec.reportedDone = true;
							settledId = rec.taskId;
							markDirty();
						}
					}
				});
				throw new Error("injected: context delivery failure");
			}
			return realSetContext(name, ctx);
		};
		await assertRejects(() => rt.createTask("r1", "review task two"), /injected: context delivery failure/, "a context delivery failure must reject");

		// A record settled elsewhere must stay in the ledger as is and must not be wiped by this failure's rollback.
		const kept = rt.assignedTasksOf("r1").find((rec) => rec.taskId === settledId);
		expect(kept, `settled records must not be deleted by a rollback: ${JSON.stringify(rt.assignedTasksOf("r1"))}`).not.toBe(undefined);
		expect(kept?.state === "pending_review" && kept?.reportedDone === true, `the settled state must be preserved: ${JSON.stringify(kept)}`).toBeTruthy();
		const onDisk: LedgerTask[] = JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? [];
		expect(onDisk.some((rec: LedgerTask) => rec.taskId === settledId && rec.state === "pending_review"), `the on-disk ledger must keep this record too: ${JSON.stringify(onDisk)}`).toBeTruthy();
		// But this dispatch's registration and round must be withdrawn cleanly.
		const extraPending = [...rt.pending.keys()].filter((id) => id !== first.taskId);
		expect(extraPending.length, `this call's registration must still be withdrawn: ${JSON.stringify(extraPending)}`).toBe(0);

		hold.resolve();
		await rt.settlePending(3000);
		expect(rt.assignedTasksOf("r1").some((rec) => rec.taskId === first.taskId && rec.state === "pending_review"), "the existing task should settle normally").toBeTruthy();
		await rt.stopAndWait();
	} finally {
		hold.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

/**
 * Turn the atomic-write temp file of the unified `tasks.json` ledger into a directory so exclusive creation (`O_EXCL`) really reports `EEXIST`
 * (the old implementation's `writeFileSync` reported `EISDIR`).
 * (Do not use chmod: `renameSync` bypasses permission bits.)
 */
function injectLedgerWriteFailure(paths: { tasks: string }) {
	const tmp = `${paths.tasks}.${process.pid}.tmp`;
	mkdirSync(tmp, { recursive: true });
	return () => rmSync(tmp, { recursive: true, force: true });
}

it("task-model/resume-ledger-fails: when the write truly fails, resume must not execute or drop snapshots and the count must honestly be 0; after the fault clears retries succeed and each task runs once", async () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-resume-ledger-"));
		const hold = deferred<void>();
		try {
			const { paths } = buildSampleTeam(dir);
			const diskTasks = (): LedgerTask[] => (existsSync(paths.tasks) ? (JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []) : []);
			const diskIds = () => diskTasks().map((task) => task.taskId);
			const ledgerIds = () => diskTasks().map((task) => task.taskId);
			const reports = () => {
				const dirPath = __load2.memberDeliverablesDir(paths, "w1");
				return existsSync(dirPath) ? readdirSync(dirPath) : [];
			};

			let runs = 0;
			const first: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-resume-ledger", deliverToBoss: () => {} }));
			first.pool.insert = async () => "";
			first.pool.say = async () => {};
			first.pool.runTask = async () => {
				runs += 1;
				await hold.promise;
				return { status: "done", text: "finished running" };
			};
			first.start();
			const idA = "t-20261201000000-resume-a";
			const idB = "t-20261201000000-resume-b";
			await first.insert("w1", "edit A", { taskId: idA });
			await first.insert("w1", "edit B", { taskId: idB });
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(diskIds().join(","), `precondition: both task snapshots should be on disk, actual ${JSON.stringify(diskIds())}`).toBe([idA, idB].join(","));
			const journalBefore = readFileSync(paths.tasks, "utf8");
			first.stop();
			hold.resolve();
			await new Promise((resolve) => setTimeout(resolve, 200));
			runs = 0;

			const warnings: string[] = [];
			const receipts: string[] = [];
			const second: TestRuntime = rtOf(new StewardRuntime({
				cwd: dir,
				sessionId: "sess-resume-ledger",
				deliverToBoss: (text: string) => {
				receipts.push(text);
			},
				onWarning: (message) => warnings.push(message),
			}));
			second.pool.insert = async () => "";
			second.pool.say = async () => {};
			second.pool.runTask = async () => {
				runs += 1;
				return { status: "done", text: "finished after recovery" };
			};
			second.start();

			const restoreFault = injectLedgerWriteFailure(paths);
			let resumed;
			try {
				resumed = second.resumeTasks();
			} finally {
				restoreFault();
			}
			await new Promise((resolve) => setTimeout(resolve, 800));

			// Contract 5: a failed disk write must never count as success.
			expect(resumed, `when the ledger cannot be persisted the resume count must be 0, actual ${resumed} (${JSON.stringify(warnings)})`).toBe(0);
			expect(warnings.length, `each of the two failures should warn once, actual ${JSON.stringify(warnings)}`).toBe(2);
			expect(warnings.every((text) => text.includes("the task snapshot is preserved for a retry")), `the warning text should say the retry is possible: ${JSON.stringify(warnings)}`).toBeTruthy();
			// Contract 1: none of them may really run.
			expect(runs, `nothing may run when the ledger cannot be persisted, actual runTask ${runs} times`).toBe(0);
			// Contract 2: no receipt, no report.
			expect(receipts.length, `a failed resume must emit no receipt, actual ${receipts.length}`).toBe(0);
			expect(reports().length, `a failed resume must not write reports, actual ${JSON.stringify(reports())}`).toBe(0);
			// Contract 3: the snapshot is kept as is (byte for byte, sessionId and friends included).
			expect(readFileSync(paths.tasks, "utf8"), `a failed resume must not touch the tasks.json snapshot: ${readFileSync(paths.tasks, "utf8")}`).toBe(journalBefore);
			expect(diskIds().join(","), `both snapshots must stay: ${JSON.stringify(diskIds())}`).toBe([idA, idB].join(","));
			// Contract 4: no aborted zombie left with nobody driving it.
			expect(!second.pending.has(idA) && !second.pending.has(idB), `no zombie pending may remain after the failure: ${JSON.stringify([...second.pending.keys()])}`).toBeTruthy();
			expect(ledgerIds().join(","), `after the failure the unified ledger snapshot should stay intact: ${JSON.stringify(ledgerIds())}`).toBe([idA, idB].join(","));

			// Contract 6: after removing the fault, a retry in the same session succeeds and each task runs exactly once.
			const retried = second.resumeTasks();
			expect(retried, `after the fault clears 2 tasks should resume, actual ${retried}`).toBe(2);
			await second.settlePending(5000);
			expect(runs, `after the retry each task runs once, actual runTask ${runs} times`).toBe(2);
			expect(second.assignedTasksOf("w1").length, `after the retry both tasks should be ledgered: ${JSON.stringify(second.assignedTasksOf("w1"))}`).toBe(2);
			expect(second.assignedTasksOf("w1").every((rec) => rec.state === "pending_review"), `after the retry all should return to pending_review: ${JSON.stringify(second.assignedTasksOf("w1").map((rec) => [rec.taskId, rec.state]))}`).toBeTruthy();
			expect(reports().length, `after the retry two reports should be written: ${JSON.stringify(reports())}`).toBe(2);
			expect(ledgerIds().join(","), `after the retry the ledger should honestly hold two: ${JSON.stringify(ledgerIds())}`).toBe([idA, idB].join(","));
			expect(second.resumeTasks(), "already-resumed tasks must not be picked up again").toBe(0);
			await second.stopAndWait();
		} finally {
			hold.resolve();
			rmSync(dir, { recursive: true, force: true });
		}
	});

it("task-model/resume-partial-ledger-fails: when some task writes fail the count and warnings honestly reflect each task, and the failed one can still be retried", async () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-resume-partial-"));
		const hold = deferred<void>();
		try {
			const { paths } = buildSampleTeam(dir);
			const diskTasks = (): LedgerTask[] => (existsSync(paths.tasks) ? (JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []) : []);
			const first: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-resume-partial", deliverToBoss: () => {} }));
			first.pool.insert = async () => "";
			first.pool.say = async () => {};
			first.pool.runTask = async () => {
				await hold.promise;
				return { status: "done", text: "finished running" };
			};
			first.start();
			const idA = "t-20261201000000-partial-a";
			const idB = "t-20261201000000-partial-b";
			await first.insert("w1", "edit A", { taskId: idA });
			await first.insert("w1", "edit B", { taskId: idB });
			await new Promise((resolve) => setTimeout(resolve, 200));
			first.stop();
			hold.resolve();
			await new Promise((resolve) => setTimeout(resolve, 200));

			const warnings: string[] = [];
			const ran: string[] = [];
			const second: TestRuntime = rtOf(new StewardRuntime({
				cwd: dir,
				sessionId: "sess-resume-partial",
				deliverToBoss: () => {},
				onWarning: (message) => warnings.push(message),
			}));
			second.pool.insert = async () => "";
			second.pool.say = async () => {};
			second.pool.runTask = async (_name, prompt) => {
				ran.push(String(prompt ?? ""));
				return { status: "done", text: "finished after recovery" };
			};
			second.start();

			// Fail only the second ledger write: A succeeds, B fails.
			const realMutate = second.tasks.mutateAssignedTasks.bind(second.tasks);
			let calls = 0;
			second.tasks.mutateAssignedTasks = (mutate, options) => {
				calls += 1;
				if (calls === 2) throw new Error("injected: ledger write failure on task 2");
				return realMutate(mutate, options);
			};
			let resumed;
			try {
				resumed = second.resumeTasks();
			} finally {
				second.tasks.mutateAssignedTasks = realMutate;
			}
			await new Promise((resolve) => setTimeout(resolve, 800));

			expect(resumed, `with A succeeding and B failing the count should be 1, actual ${resumed} (${JSON.stringify(warnings)})`).toBe(1);
			expect(warnings.length === 1 && warnings[0]?.includes(idB), `the error must point at the failing task B: ${JSON.stringify(warnings)}`).toBeTruthy();
			expect(!ran.some((prompt) => prompt.includes("edit B")), `B never started, so it must have no round: ${JSON.stringify(ran)}`).toBeTruthy();
			// A already ran and settled normally, so its pending-review task had its run snapshot cleared; this checks B's recoverable run snapshot is still there while A's is gone.
			const activeRunIds = diskTasks().filter((task) => Boolean(task.run?.sessionId)).map((task) => task.taskId);
			expect(activeRunIds.join(","), `B never started, so its snapshot must stay intact: ${JSON.stringify(activeRunIds)}`).toBe(idB);

			// Once the fault is removed only B is restored.
			const retried = second.resumeTasks();
			expect(retried, `after the fault clears only B should resume, actual ${retried}`).toBe(1);
			await second.settlePending(5000);
			expect(second.assignedTasksOf("w1").filter((rec) => rec.state === "pending_review").length, `both should end in pending_review: ${JSON.stringify(second.assignedTasksOf("w1").map((rec) => [rec.taskId, rec.state]))}`).toBe(2);
			await second.stopAndWait();
		} finally {
			hold.resolve();
			rmSync(dir, { recursive: true, force: true });
		}
	});

it("task-model/execute-task-ledger-fails: an executeTask ledger write failure must reject honestly with zero residue, and the same taskId can be retried once the fault is removed", async () => {
		const { reportFile } = __load2;
		const dir = mkdtempSync(join(tmpdir(), "steward-execute-ledger-"));
		try {
			const { paths } = buildSampleTeam(dir);
			const ledgerIds = () =>
				existsSync(paths.tasks) ? ((JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []) as LedgerTask[]).map((task) => task.taskId) : [];
			const diskIds = () =>
				existsSync(paths.tasks) ? ((JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []) as LedgerTask[]).map((task) => task.taskId) : [];
			const reports = () => {
				const dirPath = __load2.memberDeliverablesDir(paths, "w1");
				return existsSync(dirPath) ? readdirSync(dirPath) : [];
			};

			const ran: string[] = [];
			const receipts: string[] = [];
			const rt: TestRuntime = rtOf(new StewardRuntime({
				cwd: dir,
				sessionId: "sess-execute-ledger",
				deliverToBoss: (text: string) => {
				receipts.push(text);
			},
			}));
			rt.pool.insert = async () => "";
			rt.pool.say = async () => {};
			rt.pool.runTask = async (_name, prompt) => {
				ran.push(String(prompt ?? ""));
				return { status: "done", text: "finished running" };
			};
			rt.start();
			const taskId = "t-20261201000000-execute-ledger";

			const restoreFault = injectLedgerWriteFailure(paths);
			try {
				await assertRejects(
					() => rt.executeTask(taskId, "w1", "edit E", reportFile(paths, taskId, "w1")),
					/EEXIST|EISDIR/,
					"when the ledger cannot be persisted executeTask must reject with the real cause",
				);
			} finally {
				restoreFault();
			}
			await new Promise((resolve) => setTimeout(resolve, 300));
			// Contract 7: nothing may be left behind anywhere.
			expect(!rt.pending.has(taskId), `no pending may remain after the failure: ${JSON.stringify([...rt.pending.keys()])}`).toBeTruthy();
			expect(!rt.taskPromises.has(taskId) && !rt.taskQueues.has("w1"), "no round or queue entry may remain after the failure").toBeTruthy();
			expect(diskIds().join(","), `after the failure tasks.json must not keep this row: ${JSON.stringify(diskIds())}`).toBe("");
			expect(ledgerIds().join(","), `after the failure the ledger must not keep this row: ${JSON.stringify(ledgerIds())}`).toBe("");
			expect(reports().length, `no report may be written after the failure: ${JSON.stringify(reports())}`).toBe(0);
			expect(ran.length, `nothing may execute after the failure: ${JSON.stringify(ran)}`).toBe(0);
			expect(receipts.length, `no receipt may be emitted after the failure: ${JSON.stringify(receipts)}`).toBe(0);
			// The withdrawal must be clean, so the same taskId never trips "task already exists".
			await rt.executeTask(taskId, "w1", "edit E", reportFile(paths, taskId, "w1"));
			await rt.settlePending(5000);
			expect(ran.length, `after the retry it should execute exactly once: ${JSON.stringify(ran)}`).toBe(1);
			expect(ledgerIds().join(","), `after the retry the ledger should honestly hold one row: ${JSON.stringify(ledgerIds())}`).toBe(taskId);
			expect(reports().includes(`${taskId}.md`), `after the retry a report should be written: ${JSON.stringify(reports())}`).toBeTruthy();
			expect(rt.assignedTasksOf("w1").some((rec) => rec.taskId === taskId && rec.state === "pending_review"), `after the retry it should return to pending_review: ${JSON.stringify(rt.assignedTasksOf("w1").map((rec) => [rec.taskId, rec.state]))}`).toBeTruthy();
			await rt.stopAndWait();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
it("task-model/settle-keeps-foreign-pending: settling withdraws only its own registration, never the same-id snapshot waiting for resume", async () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-settle-foreign-"));
		try {
			const { paths } = buildSampleTeam(dir);
			const { ZERO_USAGE } = __load3;
			const { reportFile } = __load2;
			const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-settle-foreign", deliverToBoss: () => {} }));
			rt.pool.insert = async () => "";
			rt.pool.say = async () => {};
			rt.start();
			const taskId = "t-20261201000000-settle-foreign";
			const member = rt.team.members.w1;
			// The settlement entry point's real pending: this task's registration never made it into the ledger, its task snapshot is still on disk (awaiting recovery).
			const settled = rt.tasks.newPendingTask("w1", "edit F", undefined, undefined);
			// The in-memory entry with the same id was registered again by another path (the recovery route, say); settlement must not touch it.
			const ownerless = { ...rt.tasks.newPendingTask("w1", "edit F", undefined, undefined) };
			rt.pending.set(taskId, ownerless);
			rt.tasks.settleTaskOutcome({
				taskId,
				pending: settled,
				reportPath: reportFile(paths, taskId, "w1"),
				startedAt: Date.now() - 1000,
				memberRole: member!.role,
				memberDepartment: member!.department,
				memberModel: undefined,
				beforeUsage: { usage: ZERO_USAGE, cost: 0 },
				isolation: { isolation: false, reason: "" },
				beforeMainTree: undefined,
				outcome: { status: "failed", text: "", error: "ledger write failed" },
				cleanupWarning: undefined,
				retries: 0,
			});
			expect(rt.pending.get(taskId), "settling removed another owner's pending row (so the resume snapshot was lost)").toBe(ownerless);
			// The reverse: settlement must really strip its own entry, or a later retry with the same id trips "task already exists".
			rt.pending.set(taskId, settled);
			rt.tasks.settleTaskOutcome({
				taskId,
				pending: settled,
				reportPath: reportFile(paths, taskId, "w1"),
				startedAt: Date.now() - 1000,
				memberRole: member!.role,
				memberDepartment: member!.department,
				memberModel: undefined,
				beforeUsage: { usage: ZERO_USAGE, cost: 0 },
				isolation: { isolation: false, reason: "" },
				beforeMainTree: undefined,
				outcome: { status: "failed", text: "", error: "ledger write failed" },
				cleanupWarning: undefined,
				retries: 0,
			});
			expect(!rt.pending.has(taskId), "settling left its own registration behind, so a same-id retry hits \"task already exists\"").toBeTruthy();
			await rt.stopAndWait();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
