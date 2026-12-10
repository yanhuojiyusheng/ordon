import { expect, it } from "vitest";
import type { VizEvent } from "../../src/tui/view/types.js";
import { assertRejects, buildSampleTeam, deferred, rtOf, type LedgerTask, type TestRuntime } from "./_task-model-fixture.ts";
import * as __load2 from "../../src/project/paths.ts";
import * as injectModule from "../../src/workflow/inject.ts";

const { MEMBER_TASK_MAX_CHARS } = injectModule;
import * as __load1 from "../../src/workflow/report.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import * as __load0 from "../../src/workflow/task-journal.ts";

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

it("task-model/r1-ghost-async-rollback: when the second-round validation rejects, insert must throw to the caller with zero new ledger rows, bodies, or events", async () => {
	const { readTasks } = __load0;
	const { makeTaskId } = __load1;
	const { reportFile } = __load2;
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-async-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const ledger = (): LedgerTask[] => (existsSync(paths.tasks) ? (JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []) : []);
		const worktrees = () => readdirSync(join(paths.root, "worktrees"));
		const writeJournal = (tasks: unknown[]) => writeFileSync(paths.tasks, `${JSON.stringify({ version: 1, tasks }, null, 2)}\n`, "utf8");

		const viz: VizEvent[] = [];
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-r1-ghost-async", deliverToBoss: () => {}, onViz: (event) => viz.push(event) }));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.runTask = async () => ({ status: "done", text: "done" });
		rt.start();

		// Create the worktrees/ directory first, so the later "no new worktree" assertion means something.
		mkdirSync(join(paths.root, "worktrees"), { recursive: true });
		mkdtempSync(join(paths.root, "worktrees", "probe-"));
		const wtBefore = worktrees();

		// Precondition: leave a "paused current task" on disk (not in this runtime's pending, generation matching the member).
		writeJournal([{ taskId: makeTaskId(), target: "w1", text: "edit A", generation: 1, sessionId: "sess-r1-ghost-async-old", createdAt: Date.now() }]);

		// Injection: let the 1st hasPausedTask (insert's precheck) through, reject the 2nd (registerTask's check),
		// reproducing "another session raced in after the precheck and before tasks.json was written". Only this implementation is swapped, no production code touched.
		const realHasPausedTask = rt.hasPausedTask.bind(rt);
		let asked = 0;
		rt.hasPausedTask = (target, tasks) => {
			asked += 1;
			return asked === 1 ? false : realHasPausedTask(target, tasks);
		};

		const ghostId = makeTaskId();
		const before = ledger().map((task) => task.taskId);
		const vizBefore = viz.filter((event) => event.kind === "message" && event.messageKind === "assign").length;
		// Hard assertion: the second-round rejection must reject to the caller and never return a success shape.
		await assertRejects(() => rt.insert("w1", "edit B", { taskId: ghostId }), /still has a paused task/);
		expect(asked, `injection should be called exactly twice (precheck + validation): ${asked}`).toBe(2);

		// (a) zero new ledger rows
		const after = ledger().map((task) => task.taskId);
		expect(after.length, `ledger row count should stay unchanged: ${before.length} -> ${after.length}`).toBe(before.length);
		expect(!after.includes(ghostId), `after the second-round validation rejection the ledger must gain no rows: ${JSON.stringify(after)}`).toBeTruthy();
		// (b) no pending, no tasks.json snapshot
		expect(!rt.pending.has(ghostId), "a rejected task must not stay in pending").toBeTruthy();
		expect(!readTasks(paths).some((task) => task.taskId === ghostId), "a rejected task must not stay in tasks.json").toBeTruthy();
		// (c) no new worktree created
		expect(worktrees().length, `no worktree may be created for a rejected task: "${JSON.stringify(wtBefore)} -> ${JSON.stringify(worktrees())}`).toBe(wtBefore.length);
		// (d) the long-body file does not exist (a rejected body is never persisted)
		const longBody = `edit B oversized body ${"x".repeat(2000)}`;
		await assertRejects(() => rt.insert("w1", longBody, { taskId: ghostId }), /still has a paused task/);
		expect(!existsSync(join(paths.root, "tasks", `${ghostId}.md`)), `a rejected dispatch must not leave a body file: tasks/${ghostId}.md`).toBeTruthy();
		// (e) no assign-type viz event
		expect(viz.filter((event) => event.kind === "message" && event.messageKind === "assign" && event.taskId === ghostId).length, `a rejected dispatch must not emit an assign event: ${JSON.stringify(viz.filter((event) => event.kind === "message" && event.taskId === ghostId))}`).toBe(0);
		expect(viz.filter((event) => event.kind === "message" && event.messageKind === "assign").length, "a rejected dispatch must not emit any assign event").toBe(vizBefore);

		// (f) normal dispatch still succeeds once the paused task is cleared (not a permanent rejection)
		writeJournal([]);
		rt.reload();
		const ok = await rt.insert("w1", "edit F", { taskId: makeTaskId() });
		await rt.settlePending(3000);
		expect(ledger().some((task) => task.taskId === ok.taskId), `after recovery a normal dispatch must reach the ledger: ${ok.taskId}`).toBeTruthy();

		// (g) retention semantics: the taskId is already in the unified ledger (really running), dispatching again is rejected, but that ledger row must not be deleted.
		const dup = makeTaskId();
		const dupCreatedAt = Date.now();
		writeFileSync(
			paths.tasks,
			`${JSON.stringify({
				version: 2,
				tasks: [
					...ledger(),
					{
						taskId: dup,
						target: "w2",
						assigner: "boss",
						assignerLabel: "boss",
						text: "edit D",
						state: "active",
						reportPath: reportFile(paths, dup),
						createdAt: dupCreatedAt,
						generation: 1,
						run: {
							sessionId: "sess-r1-ghost-async",
							sender: "boss",
							generation: 1,
							acceptedAt: dupCreatedAt,
						},
					},
				],
			}, null, 2)}\n`,
			"utf8",
		);
		rt.reload();
		await assertRejects(() => rt.insert("w1", "edit D", { taskId: dup }), new RegExp(`Task ${dup} already exists`));
		expect(ledger().filter((task) => task.taskId === dup).length, `a task already in tasks.json must be kept and not duplicated: ${dup}`).toBe(1);
		expect(ledger().some((task) => task.taskId === ok.taskId), "a rollback must not delete other in-flight tasks").toBeTruthy();

		await rt.settlePending(3000);
		await rt.stopAndWait();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r1-ghost-insert-async: a successful dispatch must return immediately (insert resolved while the task is still running)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-async-ok-"));
	// Hoist the suspended round's release switch outside the try so finally can reach it (it must be released even when an assertion fails, or the trailing settlePending deadlocks).
	const hold = deferred<void>();
	try {
		buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-r1-ghost-async-ok", deliverToBoss: () => {} }));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		// Explicit entry signal: `deferred()` has no `settled` field, so only `entered` can report that work started.
		const entered = deferred<void>();
		rt.pool.runTask = async () => {
			entered.resolve();
			await hold.promise;
			return { status: "done", text: "finished" };
		};

		const task = await rt.insert("w1", "edit G", { taskId: "t-20261201000000-asyncok" });
		expect(rt.pending.has(task.taskId), `insert already returned but the task should still be running: pending=${JSON.stringify([...rt.pending.keys()])}`).toBeTruthy();
		const startedInTime = await Promise.race([
			entered.promise.then(() => true),
			new Promise((resolve) => setTimeout(() => resolve(false), 1500)),
		]);
		expect(startedInTime, "the task should really start (insert must not await the whole task)").toBeTruthy();
		// Release the suspended round only after the assertions pass, or settlePending waits until timeout (finally releases it once more; idempotent).
		hold.resolve();
		if (startedInTime) await rt.settlePending(3000);
		expect(rt.assignedTasksOf("w1").some((task) => task.state === "pending_review"), "after finishing it should enter pending_review").toBeTruthy();
		await rt.stopAndWait();
	} finally {
		// Any assertion failure must first release runTask's suspended round, or the trailing settlePending deadlocks.
		hold.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r1-ghost-queue-order: when the ledger write throws before queueing, registration must be withdrawn without touching the member's existing queue tail", async () => {
	const { readTasks } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-qorder-"));
	const hold = deferred<void>();
	try {
		const { paths } = buildSampleTeam(dir);
		const ledgerIds = () =>
			existsSync(paths.tasks) ? (JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []).map((task: LedgerTask) => task.taskId) : [];
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-r1-ghost-qorder", deliverToBoss: () => {}, onViz: () => {} }));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		const entered: string[] = [];
		rt.pool.runTask = async (target) => {
			entered.push(target);
			await hold.promise;
			return { status: "done", text: "done" };
		};
		rt.start();

		// Hang one real task first: `taskQueues` then already holds this member's chain, which verifies the rollback does not detach the existing tail.
		const keepId = "t-20261201000000-qorder-keep";
		const keep = await rt.insert("w1", "already-running task", { taskId: keepId });
		await Promise.race([new Promise((resolve) => setTimeout(resolve, 800)), Promise.resolve()]);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(rt.taskQueues.has("w1"), "the already-running task should be queued in taskQueues (otherwise the comparison is meaningless)").toBeTruthy();
		const chainBefore = rt.taskQueues.get("w1");
		expect(rt.pending.has(keep.taskId), "the already-running task should be in pending").toBeTruthy();

		// After the 1st ledger write, the injected failure only affects the ghost dispatch below.
		const realMutate = rt.tasks.mutateAssignedTasks.bind(rt.tasks);
		let failNext = false;
		rt.tasks.mutateAssignedTasks = (mutate, options) => {
			if (failNext) {
				failNext = false;
				throw new Error("injected: ledger write failure");
			}
			return realMutate(mutate, options);
		};
		const ghostId = "t-20261201000000-qorder";
		const ghostText = "ghost task. ".repeat(Math.ceil((MEMBER_TASK_MAX_CHARS + 400) / 5));
		expect(ghostText.length, "the ghost body must exceed the persist threshold so the body-file cleanup is exercised").toBeGreaterThan(MEMBER_TASK_MAX_CHARS);
		const before = ledgerIds();
		failNext = true;
		await assertRejects(() => rt.insert("w1", ghostText, { taskId: ghostId }), /injected: ledger write failure/, "a ledger write failure must reject to the caller");

		// (a) zero residue from this dispatch: ledger, pending, tasks.json snapshot, long body
		expect(!ledgerIds().includes(ghostId), `the ledger must not keep this row: ${JSON.stringify(ledgerIds())}`).toBeTruthy();
		expect(ledgerIds().length, `the ledger row count should return to its original value: ${before.length} -> ${ledgerIds().length}`).toBe(before.length);
		expect(!rt.pending.has(ghostId), "no registered pending ghost may remain after a failure").toBeTruthy();
		expect(!rt.taskPromises.has(ghostId), "no round promise may remain after a failure").toBeTruthy();
		expect(!readTasks(paths).some((task) => task.taskId === ghostId), "it must not stay in tasks.json after a failure").toBeTruthy();
		expect(!existsSync(join(paths.root, "tasks", `${ghostId}.md`)), "no oversized body file may remain after a failure").toBeTruthy();

		// (b) the task never started: pool.runTask only ever ran the pre-existing one
		expect(entered.length === 1 && entered[0] === "w1", `a ghost task must never enter execution: ${JSON.stringify(entered)}`).toBeTruthy();

		// (c) the existing tail is untouched: the queue chain is still the original, the existing task is still pending
		expect(rt.taskQueues.get("w1"), "a rollback must not detach the member's existing queue tail").toBe(chainBefore);
		expect(rt.pending.has(keep.taskId), "existing tasks must not be swept away by a rollback").toBeTruthy();

		// Normal dispatch must still succeed once the injection is fixed (and must not block: insert returns at once, pending is registered).
		rt.tasks.mutateAssignedTasks = realMutate;
		hold.resolve();
		await rt.settlePending(3000);
		const next = await rt.insert("w1", "edit N", { taskId: "t-20261201000000-qorder-ok" });
		expect(rt.pending.has(next.taskId), "after recovery the dispatch must really be registered").toBeTruthy();
		await rt.settlePending(3000);
		await rt.stopAndWait();
	} finally {
		// Any assertion failure must release the suspended round, or the wrap-up deadlocks.
		hold.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r1-ghost-assign-ledger-fail: when the first ledger write fails insert must reject without touching the existing queue tail or starting the task", async () => {
	const { readTasks } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-assignfail-"));
	const hold = deferred<void>();
	try {
		const { paths } = buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-r1-ghost-assignfail", deliverToBoss: () => {}, onViz: () => {} }));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		const entered: string[] = [];
		rt.pool.runTask = async (target) => {
			entered.push(target);
			await hold.promise;
			return { status: "done", text: "done" };
		};
		rt.start();

		// Hang one real task first so this member's chain already exists in taskQueues (to verify "the existing tail is untouched").
		const keepId = "t-20261201000000-assignfail-keep";
		const keep = await rt.insert("w1", "already-running task", { taskId: keepId });
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(rt.taskQueues.has("w1"), "the already-running task should be queued in taskQueues").toBeTruthy();
		const chainBefore = rt.taskQueues.get("w1");
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(rt.pending.has(keep.taskId), "the already-running task should be in pending").toBeTruthy();

		// Ledger writes: (1) insert's own (injection fails) (2) the withdrawal in catch (allowed).
		const real = rt.tasks.mutateAssignedTasks.bind(rt.tasks);
		let calls = 0;
		rt.tasks.mutateAssignedTasks = (mutate, options) => {
			calls += 1;
			if (calls === 1) throw new Error("ledger write failure (injected)");
			return real(mutate, options);
		};
		const ghostId = "t-20261201000000-assignfail";
		// Use a long body to make `tasks/<id>.md` be persisted, verifying the rollback cleans the body up too.
		const ghostText = "ghost task. ".repeat(Math.ceil((MEMBER_TASK_MAX_CHARS + 400) / 5));
		expect(ghostText.length, "the ghost body must exceed the persist threshold").toBeGreaterThan(MEMBER_TASK_MAX_CHARS);
		const enteredBefore = entered.length;
		const ledgerCountBefore = readTasks(paths).length;

		await assertRejects(() => rt.insert("w1", ghostText, { taskId: ghostId }), /ledger write failure \(injected\)/);

		expect(readTasks(paths).length, `ledger row count should stay unchanged: ${ledgerCountBefore} -> ${readTasks(paths).length}`).toBe(ledgerCountBefore);

		expect(!rt.pending.has(ghostId), "no registered pending ghost may remain after a failure").toBeTruthy();
		expect(!readTasks(paths).some((task) => task.taskId === ghostId), "it must not stay in tasks.json after a failure").toBeTruthy();
		expect(!existsSync(join(paths.root, "tasks", `${ghostId}.md`)), `no oversized body file may remain after a failure: tasks/${ghostId}.md`).toBeTruthy();
		expect(!rt.taskPromises.has(ghostId), "no round promise may remain after a failure").toBeTruthy();
		expect(!rt.assignedTasks.has(ghostId), "the in-memory ledger must not keep this row either").toBeTruthy();
		// The task never started: pool.runTask only ran on the pre-existing one
		expect(entered.length, `a ghost task must never enter execution: ${JSON.stringify(entered)}`).toBe(enteredBefore);
		// The existing tail is untouched
		expect(rt.taskQueues.get("w1"), "a rollback must not detach the member's existing queue tail").toBe(chainBefore);
		expect(rt.pending.has(keep.taskId), "existing tasks must not be swept away by a rollback").toBeTruthy();

		// Normal dispatch still succeeds once the injection is fixed.
		rt.tasks.mutateAssignedTasks = real;
		hold.resolve();
		await rt.settlePending(3000);
		const next = await rt.insert("w1", "edit N", { taskId: "t-20261201000000-assignfail-ok" });
		expect(rt.pending.has(next.taskId), "after recovery the dispatch must really be registered").toBeTruthy();
		await rt.settlePending(3000);
		await rt.stopAndWait();
	} finally {
		hold.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r1-ghost-queue-sync-throw: when queueing throws synchronously insert must reject with the original error, leaving zero ledger/body/event residue and an intact queue tail", async () => {
	const { readTasks } = __load0;
	const { makeTaskId } = __load1;
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-qsync-"));
	const hold = deferred<void>();
	try {
		const { paths } = buildSampleTeam(dir);
		const ledgerIds = () =>
			existsSync(paths.tasks) ? (JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []).map((task: LedgerTask) => task.taskId) : [];
		const viz: VizEvent[] = [];
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-r1-ghost-qsync", deliverToBoss: () => {}, onViz: (event) => viz.push(event) }));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		const entered: string[] = [];
		rt.pool.runTask = async (target) => {
			entered.push(target);
			await hold.promise;
			return { status: "done", text: "done" };
		};
		rt.start();

		// Hang one real task first: only when this member's taskQueues already holds a chain can the rollback be checked for not detaching the existing tail.
		const keepId = "t-20261201000000-qsync-keep";
		const keep = await rt.insert("w1", "already-running task", { taskId: keepId });
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(rt.taskQueues.has("w1"), "the already-running task should be queued in taskQueues (otherwise the comparison is meaningless)").toBeTruthy();
		const chainBefore = rt.taskQueues.get("w1");
		expect(rt.pending.has(keep.taskId), "the already-running task should be in pending").toBeTruthy();
		const vizBefore = viz.filter((event) => event.kind === "message" && event.messageKind === "assign").length;

		// Boundary: the round-scheduling step throws synchronously (`queueTask` is the last side effect inside insert's try).
		// Make only the next call throw, then swap the real implementation back — that is what makes the "dispatch works afterwards" assertion meaningful.
		const realQueueTask = rt.tasks.queueTask.bind(rt.tasks);
		let failNext = false;
		rt.tasks.queueTask = (taskId, pending, reportPath) => {
			if (failNext) {
				failNext = false;
				throw new Error("injected: queueing sync failure");
			}
			return realQueueTask(taskId, pending, reportPath);
		};
		const ghostId = makeTaskId();
		const ghostText = "ghost task. ".repeat(Math.ceil((MEMBER_TASK_MAX_CHARS + 400) / 5));
		expect(ghostText.length, "the ghost body must exceed the persist threshold so the body-file cleanup is exercised").toBeGreaterThan(MEMBER_TASK_MAX_CHARS);
		const before = ledgerIds();
		const enteredBefore = entered.length;
		failNext = true;
		await assertRejects(
			() => rt.createTask("w1", ghostText, undefined, undefined, undefined),
			/injected: queueing sync failure/,
			"on a queueing sync failure insert must throw the original error to the caller (not swallow it in rollback)",
		);
		// The injection point must really be reached (otherwise the assertion is meaningless): the failure flag was consumed.
		expect(failNext, "the injection point must really be hit").toBe(false);

		// (a) zero new ledger rows: this dispatch's row must be withdrawn, back to the original count
		expect(!ledgerIds().includes(ghostId), `the ledger row must be withdrawn: ${JSON.stringify(ledgerIds())}`).toBeTruthy();
		expect(ledgerIds().length, `the ledger row count should return to its original value: ${before.length} -> ${ledgerIds().length}`).toBe(before.length);
		expect(!rt.assignedTasks.has(ghostId), "the in-memory ledger must not keep this row either").toBeTruthy();
		// (b) neither the registration nor the queue keeps half a task
		expect(!rt.pending.has(ghostId), "a rolled-back task must not stay in pending").toBeTruthy();
		expect(!rt.taskPromises.has(ghostId), "a rolled-back task must not leave a round promise").toBeTruthy();
		expect(!readTasks(paths).some((task) => task.taskId === ghostId), "a rolled-back task must not stay in tasks.json").toBeTruthy();
		expect(!existsSync(join(paths.root, "tasks", `${ghostId}.md`)), `a rolled-back dispatch must not leave a body file: tasks/${ghostId}.md`).toBeTruthy();
		// (c) no event may be emitted at all (publishing moved outside the try, so this path is unreachable)
		expect(viz.filter((event) => event.kind === "message" && event.taskId === ghostId).length, `a rolled-back dispatch must not leave UI events for that taskId: ${JSON.stringify(viz.filter((e) => e.kind === "message" && e.taskId === ghostId))}`).toBe(0);
		expect(viz.filter((event) => event.kind === "message" && event.messageKind === "assign").length, "a rolled-back dispatch must not emit any assign event").toBe(vizBefore);
		// (d) the existing tail is untouched and the ghost task never runs
		expect(rt.taskQueues.get("w1"), "a rollback must not detach the member's existing queue tail").toBe(chainBefore);
		expect(entered.length, `a ghost task must never enter execution: ${JSON.stringify(entered)}`).toBe(enteredBefore);
		// (e) a later real dispatch still succeeds, and the success path really emits an assign event (the event was not dropped by the move)
		rt.tasks.queueTask = realQueueTask;
		hold.resolve();
		await rt.settlePending(3000);
		const next = await rt.createTask("w1", "edit N", undefined, undefined, undefined);
		expect(rt.pending.has(next.taskId), "after recovery the dispatch must really be registered").toBeTruthy();
		expect(viz.some((event) => event.kind === "message" && event.messageKind === "assign" && event.taskId === next.taskId), `a successful dispatch must emit an assign event: ${JSON.stringify(viz.filter((e) => e.kind === "message" && e.taskId === next.taskId))}`).toBeTruthy();
		await rt.settlePending(3000);
		await rt.stopAndWait();
	} finally {
		hold.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r1-ghost-viz-throw-after-queue: events are emitted only after queueing succeeds, so a UI observer throw must not roll back an already-ledgered and queued task", async () => {
	const { readTasks } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-vizq-"));
	const hold = deferred<void>();
	try {
		const { paths } = buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({
			cwd: dir,
			sessionId: "sess-r1-ghost-vizq",
			deliverToBoss: () => {},
			// An observer throwing at the real isolation boundary: emitViz has try/catch internally, so a UI exception must never pollute the main flow.
			onViz: () => {
				throw new Error("injected: real UI observer exception");
			},
		}));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		const entered: string[] = [];
		rt.pool.runTask = async (target) => {
			entered.push(target);
			hold.resolve();
			await hold.promise;
			return { status: "done", text: "done" };
		};
		rt.start();

		const phantomId = "t-20261201000000-vizq";
		// A throwing observer does not affect dispatch: the caller gets a success receipt, the ledger records it, the round is queued.
		const task = await rt.createTask("w1", "edit Q", undefined, undefined, undefined);
		expect(rt.assignedTasks.has(task.taskId), `a UI observer throw must not fail the dispatch (it should return a success receipt): ${JSON.stringify({ task, ledger: [...rt.assignedTasks.keys()] })}`).toBeTruthy();
		expect(rt.pending.has(task.taskId), "after a UI observer throws the task must still run in pending").toBeTruthy();
		expect(rt.taskQueues.has("w1"), `the round must really be queued in taskQueues: ${JSON.stringify([...rt.taskQueues.keys()])}`).toBeTruthy();
		expect(!readTasks(paths).some((t) => t.taskId === phantomId), "no ghost task may slip in").toBeTruthy();
		hold.resolve();
		await rt.settlePending(3000);
		expect(entered.length === 1 && entered[0] === "w1", `the task must really enter execution: ${JSON.stringify(entered)}`).toBeTruthy();
		expect(rt.assignedTasksOf("w1").some((rec) => rec.taskId === task.taskId && rec.state === "pending_review"), "after finishing it should enter pending_review").toBeTruthy();
		await rt.stopAndWait();
	} finally {
		hold.resolve();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r1-ghost-rollback-throw: when even the rollback write fails the original error must surface to the caller and leave no half-written task in memory", async () => {
	const { readTasks } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-rbt-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-r1-ghost-rbt", deliverToBoss: () => {}, onViz: () => {} }));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		const entered: string[] = [];
		rt.pool.runTask = async (target) => {
			entered.push(target);
			return { status: "done", text: "done" };
		};
		rt.start();
		// Switch the trigger to the real boundary: the round-scheduling step throws synchronously (publishing now sits outside the try and can no longer trigger a rollback).
		// Make only the next call throw, then restore the real implementation — that is what makes "this member can still be dispatched to" meaningful.
		const realQueueTask = rt.tasks.queueTask.bind(rt.tasks);
		let failNext = false;
		rt.tasks.queueTask = (taskId, pending, reportPath) => {
			if (failNext) {
				failNext = false;
				throw new Error("injected: dispatch queueing failure");
			}
			return realQueueTask(taskId, pending, reportPath);
		};
		// Let the 1st write through (insert's own ledger write) and fail the 2nd (the withdrawal in catch) -> the non-strict fallback branch runs.
		const realMutate = rt.tasks.mutateAssignedTasks.bind(rt.tasks);
		let mutateCalls = 0;
		rt.tasks.mutateAssignedTasks = (mutate, options) => {
			mutateCalls += 1;
			if (mutateCalls === 2) throw new Error("injected: ledger rollback write failure");
			return realMutate(mutate, options);
		};
		const ghostId = "t-20261201000000-rbthrow";
		failNext = true;
		// The original error must be "dispatching the round failed", never masked by the "ledger rollback write failed" raised during the rollback.
		await assertRejects(
			() => rt.insert("w1", "edit L", { taskId: ghostId }),
			/injected: dispatch queueing failure/,
			"even when rollback fails the caller must see the original error",
		);
		// Three writes: (1) insert's own (succeeds) (2) the strict withdrawal in catch (interrupted by the injection) (3) the non-strict fallback after strict failed (succeeds).
		expect(mutateCalls, `should be three calls (ledger write, strict withdraw, non-strict fallback): mutateCalls=${mutateCalls}`).toBe(3);
		// The non-strict fallback at least aligns this process's in-memory state
		expect(!rt.assignedTasks.has(ghostId), "after a rollback write failure the in-memory ledger must not keep this row either").toBeTruthy();
		expect(!rt.pending.has(ghostId), "after a rollback write failure it must not stay in pending").toBeTruthy();
		expect(!rt.taskPromises.has(ghostId), "after a rollback write failure no round promise may remain").toBeTruthy();
		expect(entered.length, `after a rollback write failure it must never enter execution: ${JSON.stringify(entered)}`).toBe(0);
		expect(!readTasks(paths).some((task) => task.taskId === ghostId), "after a rollback write failure it must not stay in tasks.json").toBeTruthy();
		expect(!existsSync(join(paths.root, "tasks", `${ghostId}.md`)), "after a rollback write failure no body file may remain").toBeTruthy();
		// This member can still be dispatched to afterwards: the rollback did not break the member or the queue.
		rt.tasks.queueTask = realQueueTask;
		const after = await rt.insert("w1", "edit M", { taskId: "t-20261201000000-rbthrow-ok" });
		expect(rt.pending.has(after.taskId), "after a rollback failure the member must still accept work normally").toBeTruthy();
		await rt.settlePending(3000);
		await rt.stopAndWait();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/r1-ghost-twofront-race: two front desks dispatching to the same member concurrently must not leave a ghost in the ledger without a tasks.json row", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-r1-ghost-twofront-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const ledgerTexts = (): string[] =>
			existsSync(paths.tasks) ? ((JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []) as LedgerTask[]).map((task) => task.text) : [];
		const journalTexts = (): string[] =>
			existsSync(paths.tasks)
				? ((JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? []) as LedgerTask[]).filter((task) => Boolean(task.run?.sessionId)).map((task) => task.text)
				: [];
		// 12 rounds: two sessions dispatch to the same member in the same tick, so the second is bound to hit "another session already wrote the same record at registration"
		// or "the member still has a paused task". The old implementation swallowed that rejection fire-and-forget, leaving a ghost in the ledger.
		let ghostRounds = 0;
		for (let round = 0; round < 12; round += 1) {
			const make = (sessionId: string): TestRuntime => {
				const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId, deliverToBoss: () => {} }));
				rt.pool.insert = async () => "";
				rt.pool.say = async () => {};
				rt.pool.runTask = async () => {
					await new Promise((resolve) => setTimeout(resolve, 2000));
					return { status: "done", text: sessionId };
				};
				rt.start();
				return rt;
			};
			const rtA = make(`sess-twofront-a-${round}`);
			const rtB = make(`sess-twofront-b-${round}`);
			await Promise.allSettled([
				rtA.createTask("w1", `front-desk A task ${round}`),
				rtB.createTask("w1", `front-desk B task ${round}`),
			]);
			await new Promise((resolve) => setTimeout(resolve, 300));
			const ledger = ledgerTexts();
			const journal = journalTexts();
			if (ledger.some((text) => !journal.includes(text))) ghostRounds += 1;
			rtA.stop();
			rtB.stop();
		}
		expect(ghostRounds, `concurrent dispatch from two front desks must not leave a ledger ghost: ${ghostRounds}/12 rounds produced a ghost`).toBe(0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
