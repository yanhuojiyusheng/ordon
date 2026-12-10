/**
 * Domain B (`task-ledger-persist`): the window where a task is started but its dir is not ready, and R4 overwriting a live run.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim.
 * Shared fixtures live in `_ledger-fixture.ts`, cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import { expect, it } from "vitest";
import { reportFile } from "../../src/project/paths.ts";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { TaskRunSnapshot } from "../../src/workflow/task-store.ts";
import {
	readTaskLedger,
	writeTaskLedger,
} from "../../src/workflow/task-store.ts";
import { createWorktree, removeWorktree } from "../../src/workflow/worktree.ts";
import { freshProject } from "../helpers/fixture.ts";
import {
	appendLedger,
	buildTeam,
	doneOutcome,
	expectDefined,
	freshGitProject,
	liveRoundPending,
	observeDelivery,
	runOf,
	runtimeInternals,
	seedLedger,
	stubPool,
} from "./_ledger-fixture.ts";

it("task-ledger-persist/E7(R4)-merge does not lose body: ledger run uses merged body, in-memory pending merged, no re-enqueue nor insert", async () => {
	const fixture = freshGitProject("ledger-r4-merge");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r4-merge",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	let runs = 0;
	rt.pool.runTask = async () => {
		runs += 1;
		return doneOutcome("first round complete");
	};
	try {
		const created = await rt.createTask(
			"w1",
			"Isolated order switch directory append",
			undefined,
			undefined,
			{ isolate: true },
		);
		const taskId = created.taskId;
		await rt.settlePending(5000);
		const wtRec = expectDefined(
			rt.worktreeOf(taskId),
			"Precondition: wtRec must exist",
		);
		expect(
			wtRec,
			"Precondition: an isolated task must leave a worktree behind",
		).not.toBe(undefined);
		expect(
			rt.pool.memberDir("w1"),
			`Precondition: member must have returned to main directory: ${rt.pool.memberDir("w1")}`,
		).not.toBe(wtRec.path);
		rt.pending.delete(taskId);
		const ledger = readTaskLedger(fixture.paths);
		const row = expectDefined(
			ledger.get(taskId),
			"Precondition: row must exist",
		);
		// Build "another foreground left this active order's pending (bound to that worktree, not yet started) in this process".
		row.state = "active";
		row.reportedDone = true;
		row.run = {
			sessionId: "sess-r4-merge",
			sender: "boss",
			generation: 1,
			acceptedAt: 1700000000000,
			reworkPrompt: "[talk from boss]\nfirst rework",
		};
		writeTaskLedger(fixture.paths, ledger);
		rt.tasks.reloadAssignedTasks();
		const pendingEntry = {
			taskId,
			target: "w1",
			assigner: "boss",
			text: "Body",
			cancellation: new AbortController(),
			reworkPrompt: "[talk from boss]\nfirst rework",
			reworkWorktree: wtRec,
		};
		rt.pending.set(taskId, pendingEntry);
		// This pending is already scheduled on a separate round (`taskPromises` has a chain) => `defer`, and the pending body delivers it.
		rt.taskPromises.set(taskId, Promise.resolve());
		const runsBefore = runs;
		observations.inserts.length = 0;
		const talk = await rt.reworkTask(
			"boss",
			taskId,
			`append another line: ${taskId} add assertions`,
		);
		expect(
			talk.ok,
			`R4 merge must succeed: ${JSON.stringify(talk)}`,
		).toBeTruthy();
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(
			after?.run?.reworkPrompt?.includes("add assertions"),
			`R4 merge's run must use the merged body (old value would be dropped by new instruction): ${JSON.stringify(after?.run?.reworkPrompt)}`,
		).toBeTruthy();
		expect(
			after?.run?.reworkWorktree?.path,
			`R4 merge's run must point to that worktree: ${JSON.stringify(after?.run?.reworkWorktree)}`,
		).toBe(wtRec.path);
		expect(
			pendingEntry.reworkPrompt.includes("add assertions"),
			`R4 merge must write back in-memory pending.reworkPrompt: ${pendingEntry.reworkPrompt}`,
		).toBeTruthy();
		expect(
			observations.inserts.length,
			`defer must never insert: ${observations.inserts.length}`,
		).toBe(0);
		expect(
			runs,
			`merge's pending was already queued and must not be enqueued again: runs=${runs} (before=${runsBefore})`,
		).toBe(runsBefore);
		expect(
			after?.state,
			`After R4 ledger must stay active: ${JSON.stringify(after?.state)}`,
		).toBe("active");
	} finally {
		rt.taskPromises.clear();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E8(R3)-Reject while original round running: body only goes through steer (insert one full text), generation/run unchanged field by field, pending body not overwritten", async () => {
	const fixture = freshProject("ledger-r3-join");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r3-join",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	let runs = 0;
	rt.pool.runTask = async () => {
		runs += 1;
		return doneOutcome("Should not be reached");
	};
	const taskId = "t-20261203181000-r3-join";
	const seededRun = {
		sessionId: "sess-r3-join",
		sender: "boss",
		generation: 3,
		acceptedAt: 1700000000000,
		reworkPrompt: "[talk from boss]\nfirst rework",
		started: { at: 1700000001000 },
	};
	seedLedger(fixture.paths, [
		{
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: `Body for ${taskId}`,
			state: "pending_review",
			reportedDone: true,
			reportPath: reportFile(fixture.paths, taskId),
			createdAt: Date.now(),
			generation: 3,
			run: { ...seededRun },
		},
	]);
	rt.tasks.reloadAssignedTasks();
	const pendingEntry = {
		taskId,
		target: "w1",
		assigner: "boss",
		text: "Body",
		generation: 3,
		cancellation: new AbortController(),
		reworkPrompt: "[talk from boss]\nfirst rework",
		started: { at: 1700000001000 },
		// R3's precondition is that the **directory is ready** (`dirReady`): `started` without readiness belongs to the "window",
		// where the body must still be folded into `reworkPrompt` (see E13) and the verdict is `defer`, not steer.
		dirReady: true,
	};
	rt.pending.set(taskId, pendingEntry);
	try {
		const text = `append another line: ${taskId} add more comments`;
		const talk = await rt.reworkTask("boss", taskId, text);
		expect(
			talk.ok,
			`R3 rework must succeed: ${JSON.stringify(talk)}`,
		).toBeTruthy();
		expect(
			observations.inserts.length,
			`R3's original round is running, body can only be sent via one steer: ${JSON.stringify(observations.inserts.map((item) => item.name))}`,
		).toBe(1);
		expect(
			expectDefined(
				observations.inserts[0],
				"Precondition: observations.inserts[0] must exist",
			).text,
			`steer body must be the full text of this talk: ${JSON.stringify(expectDefined(observations.inserts[0], "precondition: observations.inserts[0] must exist").text)}`,
		).toBe(`[rework from boss]\n${text}`);
		const row = readTaskLedger(fixture.paths).get(taskId);
		expect(
			row?.state === "active" && row?.reportedDone === false,
			`R3 must flip back to active/reportedDone=false: ${JSON.stringify(row)}`,
		).toBeTruthy();
		expect(
			row?.generation,
			`R3 must not change generation: ${row?.generation}`,
		).toBe(3);
		expect(
			JSON.stringify(row?.run),
			`R3 must not change run snapshot (the original round's live credential): ${JSON.stringify(row?.run)}`,
		).toBe(JSON.stringify(seededRun));
		expect(
			pendingEntry.reworkPrompt,
			`R3's pending body must not be overwritten (that round's prompt was already finalized): ${pendingEntry.reworkPrompt}`,
		).toBe("[talk from boss]\nfirst rework");
		expect(runs, `R3 must not start a new round: runs=${runs}`).toBe(0);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E9(R2)-pending driven by insert (concurrentTasks has it): body can only insert one more, does not change queue nor enqueue", async () => {
	const fixture = freshProject("ledger-r2-instdriven");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r2-instdriven",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	let runs = 0;
	rt.pool.runTask = async () => {
		runs += 1;
		return doneOutcome("Should not be reached");
	};
	const taskId = "t-20261203182000-r2-instdriven";
	seedLedger(fixture.paths, [
		{
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: `Body for ${taskId}`,
			state: "pending_review",
			reportedDone: true,
			reportPath: reportFile(fixture.paths, taskId),
			createdAt: Date.now(),
			generation: 1,
			run: {
				sessionId: "sess-r2-instdriven",
				sender: "boss",
				generation: 1,
				acceptedAt: 1700000000000,
				reworkPrompt: "[talk from boss]\nfirst rework",
			},
		},
	]);
	rt.tasks.reloadAssignedTasks();
	const pendingEntry = {
		taskId,
		target: "w1",
		assigner: "boss",
		text: "Body",
		generation: 1,
		cancellation: new AbortController(),
		reworkPrompt: "[talk from boss]\nfirst rework",
	};
	rt.pending.set(taskId, pendingEntry);
	// This pending's body was originally inserted into someone else's round (`concurrentTasks` has it, `taskPromises` does not):
	// no round will ever read `pending.reworkPrompt` again, so it may neither defer (lose the body) nor schedule (double execution).
	rt.concurrentTasks.add(taskId);
	try {
		const text = `append another line: ${taskId} add assertions`;
		const talk = await rt.reworkTask("boss", taskId, text);
		expect(
			talk.ok,
			`insert-driven pending append must succeed: ${JSON.stringify(talk)}`,
		).toBeTruthy();
		expect(
			observations.inserts.length,
			`insert-driven pending may insert only one more: ${JSON.stringify(observations.inserts.map((item) => item.name))}`,
		).toBe(1);
		expect(
			expectDefined(
				observations.inserts[0],
				"Precondition: observations.inserts[0] must exist",
			).text,
			`insert body must be the full text of this talk: ${JSON.stringify(expectDefined(observations.inserts[0], "precondition: observations.inserts[0] must exist").text)}`,
		).toBe(`[rework from boss]\n${text}`);
		expect(
			runs,
			`insert-driven append must not start another round: runs=${runs}`,
		).toBe(0);
		const row = readTaskLedger(fixture.paths).get(taskId);
		expect(
			row?.state === "active" && row?.reportedDone === false,
			`R2 must truly activate: ${JSON.stringify(row)}`,
		).toBeTruthy();
		expect(
			row?.run?.reworkPrompt?.includes("add assertions") &&
				row?.run?.reworkPrompt?.includes("first rework"),
			`R2's run body must contain both old and new body: ${JSON.stringify(row?.run?.reworkPrompt)}`,
		).toBeTruthy();
		expect(
			pendingEntry.reworkPrompt.includes("add assertions"),
			`in-memory pending must also be merged into the new body (same instance): ${pendingEntry.reworkPrompt}`,
		).toBeTruthy();
	} finally {
		rt.concurrentTasks.delete(taskId);
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E10(R4 started)-Live round's run is its own credential: this round only joins, run/generation unchanged field by field, exactly one delivery", async () => {
	const fixture = freshGitProject("ledger-r4-started");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r4-started",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	rt.pool.runTask = async () => {
		throw new Error("R4-started must not start another round");
	};
	const taskId = "t-20261203200000-r4-started";
	// A real worktree: while another foreground runs this order, this process never bound the member into that directory (memberDir is undefined), which is the only path to the R4 branch.
	const wtRec = createWorktree({
		root: fixture.dir,
		taskId,
		owner: "w1",
		department: "Fix section",
		assigner: "boss",
	});
	const oldRework = "Previous round rework: delete the old logs first";
	const seededRun = {
		sessionId: "sess-r4-started",
		sender: "boss",
		generation: 5,
		acceptedAt: 1700000000000,
		started: { at: 1700000001000, worktree: { ...wtRec } },
		reworkPrompt: "[talk from boss]\nfirst rework",
		priorReportKey: "k-1",
	};
	seedLedger(fixture.paths, [
		{
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: `Body for ${taskId}`,
			state: "active",
			reportedDone: false,
			reportPath: reportFile(fixture.paths, taskId),
			createdAt: Date.now(),
			generation: 5,
			lastReworkText: oldRework,
			run: JSON.parse(JSON.stringify(seededRun)),
		},
	]);
	rt.tasks.reloadAssignedTasks();
	// A live round: started with the directory ready, but the member is not in that worktree right now (equivalent to another foreground running it while this process is asked to append instructions).
	// Note the body given here is outside `reworkPrompt`: R4's criterion is exactly "active and the member is not in that worktree".
	const pendingEntry = liveRoundPending(taskId, wtRec, {
		generation: 5,
		dirReady: true,
		prompt: seededRun.reworkPrompt,
	});
	rt.pending.set(taskId, pendingEntry);
	try {
		const text = `append another line: ${taskId} also add the logs`;
		const rowBefore = JSON.stringify(readTaskLedger(fixture.paths).get(taskId));
		const talk = await rt.reworkTask("boss", taskId, text);
		expect(
			talk.ok,
			`R4-started append instruction must succeed: ${JSON.stringify(talk)}`,
		).toBeTruthy();
		// The body can only be steered into that round: one insert, no new round.
		expect(
			observations.inserts.length,
			`R4-started body may only steer once: ${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBe(1);
		expect(
			expectDefined(
				observations.inserts[0],
				"Precondition: observations.inserts[0] must exist",
			).text,
			`steer body must be the full text of this talk: ${JSON.stringify(expectDefined(observations.inserts[0], "precondition: observations.inserts[0] must exist").text)}`,
		).toBe(`[rework from boss]\n${text}`);
		const rowAfter = JSON.stringify(readTaskLedger(fixture.paths).get(taskId));
		// The row state itself is unchanged (it is already active); what matters is that the run snapshot is field-identical — erasing `started` would make recovery treat it as "never started" and start another round.
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(
			JSON.stringify(after?.run),
			`R4-started must not overwrite live round's run snapshot: expected ${JSON.stringify(seededRun)}, actual ${JSON.stringify(after?.run)}`,
		).toBe(JSON.stringify(seededRun));
		expect(
			after?.generation,
			`R4-started must not change generation: ${after?.generation}`,
		).toBe(5);
		expect(
			rowBefore === rowAfter || after?.state === "active",
			`R4-started may only flip row to active: ${JSON.stringify(after?.state)}`,
		).toBeTruthy();
		expect(
			pendingEntry.reworkPrompt,
			`R4-started must not overwrite in-memory pending body (that round's prompt was already finalized): ${pendingEntry.reworkPrompt}`,
		).toBe(seededRun.reworkPrompt);
		// This rework is already inside the same ledger transaction: the latest request must persist with this activation instead of leaving the previous round's text behind.
		expect(
			after?.lastReworkText,
			`R4-started must write latest rework request into ledger: ${JSON.stringify(after?.lastReworkText)}`,
		).toBe(text);
		const bossView = rt.getTaskText({ taskId });
		const memberView = readMemberTasksFromDisk(
			rt.paths.root,
			"w1",
			"worker",
			taskId,
		);
		expect(
			bossView.includes(`[LATEST REWORK]\n${text}`) &&
				!bossView.includes(oldRework),
			`get_task must show the latest rework request: ${bossView}`,
		).toBeTruthy();
		expect(
			memberView.includes(`[LATEST REWORK]\n${text}`) &&
				!memberView.includes(oldRework),
			`Member [TASKS] must show latest rework requirement: ${memberView}`,
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
		removeWorktree(wtRec, { force: true });
	}
});
it("task-ledger-persist/E10b(R5 started)-In-place append into already-started round must also write latest rework requirement back to ledger, get_task and member [TASKS] synchronized", async () => {
	const fixture = freshGitProject("ledger-r5-started-persist");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r5-started-persist",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	const started = Promise.withResolvers();
	const holdTurn = Promise.withResolvers();
	const realRunTask = rt.pool.runTask;
	rt.pool.runTask = async (name, prompt) => {
		started.resolve();
		await holdTurn.promise;
		return realRunTask.call(rt.pool, name, prompt);
	};
	try {
		const created = await rt.createTask(
			"w1",
			"In-place append must also persist",
			undefined,
			undefined,
			{ isolate: true },
		);
		const taskId = created.taskId;
		await started.promise;
		const wtRec = expectDefined(
			rt.worktreeOf(taskId),
			"Precondition: wtRec must exist",
		);
		expect(
			wtRec,
			"Precondition: an isolated task must carry a worktree",
		).not.toBe(undefined);
		expect(
			rt.pool.memberDir("w1"),
			`Precondition: member must already be running in this worktree: ${rt.pool.memberDir("w1")} vs ${expectDefined(wtRec, "Precondition: wtRec must exist").path}`,
		).toBe(wtRec.path);
		const oldRework = "Previous round rework: fix the cache boundary first";
		const row = readTaskLedger(fixture.paths).get(taskId);
		expect(row, "Precondition: the ledger must contain this task").not.toBe(
			undefined,
		);
		appendLedger(fixture.paths, [
			{
				...expectDefined(
					row,
					"Precondition: the ledger must contain this task",
				),
				lastReworkText: oldRework,
			},
		]);
		rt.tasks.reloadAssignedTasks(true);
		const runBefore = JSON.stringify(
			readTaskLedger(fixture.paths).get(taskId)?.run,
		);
		observations.inserts.length = 0;
		const text = `append another line for ${taskId}: also add the metrics`;
		const talk = await rt.reworkTask("boss", taskId, text);
		expect(
			talk.ok,
			`In-place append must succeed: ${JSON.stringify(talk)}`,
		).toBeTruthy();
		expect(
			!talk.message.includes("ledger write-back was not registered"),
			`Supplementary write must succeed when no contention, receipt must not carry unregistered note: ${talk.message}`,
		).toBeTruthy();
		expect(
			observations.inserts.length === 1 &&
				expectDefined(
					observations.inserts[0],
					"Precondition: observations.inserts[0] must exist",
				).name === "w1",
			`In-place append must deliver one entry: ${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBeTruthy();
		expect(
			expectDefined(
				observations.inserts[0],
				"Precondition: observations.inserts[0] must exist",
			).text.includes("also add the metrics"),
			`Delivery body must be this append: ${expectDefined(observations.inserts[0], "precondition: observations.inserts[0] must exist").text}`,
		).toBeTruthy();
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(
			after?.state,
			`In-place append must not change state: ${JSON.stringify(after?.state)}`,
		).toBe("active");
		expect(
			after?.lastReworkText,
			`R5-started must write latest rework request back to ledger: ${JSON.stringify(after?.lastReworkText)}`,
		).toBe(text);
		expect(
			JSON.stringify(after?.run),
			`R5-started must not change live round's run snapshot: expected ${runBefore}, actual ${JSON.stringify(after?.run)}`,
		).toBe(runBefore);
		const bossView = rt.getTaskText({ taskId });
		const memberView = readMemberTasksFromDisk(
			rt.paths.root,
			"w1",
			"worker",
			taskId,
		);
		expect(
			bossView.includes(`[LATEST REWORK]\n${text}`) &&
				!bossView.includes(oldRework),
			`get_task must show the latest rework request: ${bossView}`,
		).toBeTruthy();
		expect(
			memberView.includes(`[LATEST REWORK]\n${text}`) &&
				!memberView.includes(oldRework),
			`Member [TASKS] must show latest rework requirement: ${memberView}`,
		).toBeTruthy();
		holdTurn.resolve();
		await rt.settlePending(5000);
	} finally {
		holdTurn.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E10c(R5 conflict)-Another accepted rework registers first during delivery: do not overwrite first-registered text, receipt reports conflict", async () => {
	const fixture = freshGitProject("ledger-r5-conflict");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r5-conflict",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	const started = Promise.withResolvers();
	const holdTurn = Promise.withResolvers();
	const realRunTask = rt.pool.runTask;
	rt.pool.runTask = async (name, prompt) => {
		started.resolve();
		await holdTurn.promise;
		return realRunTask.call(rt.pool, name, prompt);
	};
	const realInsert = rt.pool.insert;
	let injected = false;
	try {
		const created = await rt.createTask(
			"w1",
			"Concurrent rework conflict",
			undefined,
			undefined,
			{ isolate: true },
		);
		const taskId = created.taskId;
		await started.promise;
		// While this one awaits insert, another accepted rework finishes its registration (run unchanged): the CAS baseline is the version from before delivery,
		// so this later arrival must see "the earlier registered text differs from the old value" and report a conflict instead of overwriting it as the old value.
		rt.pool.insert = async (name, text) => {
			const row = readTaskLedger(fixture.paths).get(taskId);
			expect(row, "Precondition: ledger row exists").not.toBe(undefined);
			appendLedger(fixture.paths, [
				{
					...expectDefined(
						row,
						"Precondition: the ledger must contain this task",
					),
					lastReworkText: "Body registered earlier by another",
				},
			]);
			injected = true;
			return realInsert(name, text);
		};
		const text = `append another line for ${taskId}: this one arrives later`;
		const talk = await rt.reworkTask("boss", taskId, text);
		expect(
			talk.ok,
			`Delivery already succeeded, rework must not fail: ${JSON.stringify(talk)}`,
		).toBeTruthy();
		expect(
			injected,
			"Precondition: another registration must actually be written during delivery",
		).toBeTruthy();
		expect(
			observations.inserts.length,
			`Success delivery allowed only once, must not resend: ${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBe(1);
		expect(
			talk.message.includes("ledger write-back was not registered") &&
				talk.message.includes("first-registered") &&
				talk.message.includes("Body registered earlier by another"),
			`The receipt must report a conflict and give the currently registered text: ${talk.message}`,
		).toBeTruthy();
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(
			after?.lastReworkText,
			`A later body must never overwrite the earlier registered text: ${JSON.stringify(after?.lastReworkText)}`,
		).toBe("Body registered earlier by another");
	} finally {
		holdTurn.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E10d(R5 stale)-Task switches round during delivery: CAS rejects write by run identity, receipt says refer to get_task", async () => {
	const fixture = freshGitProject("ledger-r5-stale");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r5-stale",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	const started = Promise.withResolvers();
	const holdTurn = Promise.withResolvers();
	const realRunTask = rt.pool.runTask;
	rt.pool.runTask = async (name, prompt) => {
		started.resolve();
		await holdTurn.promise;
		return realRunTask.call(rt.pool, name, prompt);
	};
	const realInsert = rt.pool.insert;
	let injected = false;
	try {
		const created = await rt.createTask(
			"w1",
			"Concurrent rework round switch",
			undefined,
			undefined,
			{ isolate: true },
		);
		const taskId = created.taskId;
		await started.promise;
		// The old body lands in the ledger first, and the injection only swaps the run identity while keeping the old body verbatim: this way "refuse to write" can be judged by the run-identity CAS alone,
		// never faked by "round swap" words appearing in the injected copy or by the old body already being rewritten (the receipt criterion must come from ledger facts too).
		const oldRework =
			"Previous round requirement: keep the cache boundary first";
		const row = readTaskLedger(fixture.paths).get(taskId);
		expect(
			row !== undefined && row.run !== undefined,
			"Precondition: both the ledger row and the run snapshot exist",
		).toBeTruthy();
		appendLedger(fixture.paths, [
			{
				...expectDefined(
					row,
					"Precondition: the ledger must contain this task",
				),
				lastReworkText: oldRework,
			},
		]);
		rt.tasks.reloadAssignedTasks(true);
		observations.inserts.length = 0;
		rt.pool.insert = async (name, text) => {
			const current = expectDefined(
				readTaskLedger(fixture.paths).get(taskId),
				"Precondition: current must exist",
			);
			expect(
				current !== undefined && current.run !== undefined,
				"Precondition: both the ledger row and the run snapshot must be present during delivery",
			).toBeTruthy();
			// Only the run identity (generation/acceptedAt) is swapped; lastReworkText keeps the previous round's old value.
			appendLedger(fixture.paths, [
				{
					...current,
					run: {
						...current.run,
						generation: (runOf(current).generation ?? 1) + 1,
						acceptedAt: (runOf(current).acceptedAt ?? 0) + 1000,
					} as TaskRunSnapshot,
				},
			]);
			injected = true;
			return realInsert(name, text);
		};
		const text = `append another line for ${taskId}: follows the old round`;
		const talk = await rt.reworkTask("boss", taskId, text);
		expect(
			talk.ok,
			`Delivery already succeeded, rework must not fail: ${JSON.stringify(talk)}`,
		).toBeTruthy();
		expect(
			injected,
			"Precondition: the round must actually change during delivery",
		).toBeTruthy();
		expect(
			observations.inserts.length,
			`Success delivery allowed only once, must not resend: ${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBe(1);
		expect(
			talk.message.includes("ledger write-back was not registered") &&
				talk.message.includes("changed run, state or owner") &&
				talk.message.includes("get_task"),
			`On turn change the receipt must hit an explicit stale note and defer to get_task: ${talk.message}`,
		).toBeTruthy();
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(
			after?.lastReworkText,
			`Registration after turn change must never be overwritten by old turn body, old value must be retained: ${JSON.stringify(after?.lastReworkText)}`,
		).toBe(oldRework);
	} finally {
		holdTurn.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E10e(R5 CAS)-Parallel registration of different bodies during delivery wait: even same text must not early-return outside transaction and miss conflict", async () => {
	const fixture = freshGitProject("ledger-r5-same-base");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r5-same-base",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	const started = Promise.withResolvers();
	const holdTurn = Promise.withResolvers();
	const realRunTask = rt.pool.runTask;
	rt.pool.runTask = async (name, prompt) => {
		started.resolve();
		await holdTurn.promise;
		return realRunTask.call(rt.pool, name, prompt);
	};
	const realInsert = rt.pool.insert;
	let injected = false;
	try {
		const created = await rt.createTask(
			"w1",
			"Resending identical content must also enter transaction verification",
			undefined,
			undefined,
			{ isolate: true },
		);
		const taskId = created.taskId;
		await started.promise;
		const text = `append another line for ${taskId}: this body is already in the ledger`;
		const row = readTaskLedger(fixture.paths).get(taskId);
		expect(row, "Precondition: ledger row exists").not.toBe(undefined);
		// Before delivery the ledger already holds the same body: the old implementation early-returned on `previous === text` outside the transaction,
		// so when someone wrote a different body during the delivery wait it never noticed and treated this delivery as "no change";
		// the only reliable criterion is to re-check against the pre-delivery version inside the transaction.
		appendLedger(fixture.paths, [
			{
				...expectDefined(
					row,
					"Precondition: the ledger must contain this task",
				),
				lastReworkText: text,
			},
		]);
		rt.tasks.reloadAssignedTasks(true);
		observations.inserts.length = 0;
		rt.pool.insert = async (name, body) => {
			const current = readTaskLedger(fixture.paths).get(taskId);
			expect(
				current,
				"Precondition: the ledger must still be readable during delivery",
			).not.toBe(undefined);
			appendLedger(fixture.paths, [
				{
					...expectDefined(current, "Precondition: current must exist"),
					lastReworkText: "Body written in parallel",
				},
			]);
			injected = true;
			return realInsert(name, body);
		};
		const talk = await rt.reworkTask("boss", taskId, text);
		expect(
			talk.ok,
			`Delivery already succeeded, rework must not fail: ${JSON.stringify(talk)}`,
		).toBeTruthy();
		expect(
			injected,
			"Precondition: a parallel body must actually be written during delivery",
		).toBeTruthy();
		expect(
			observations.inserts.length,
			`Success delivery allowed only once, must not resend: ${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBe(1);
		expect(
			talk.message.includes("ledger write-back was not registered") &&
				talk.message.includes("Body written in parallel"),
			`Resending the same text must also be checked within the transaction; writing different bodies in parallel must report a conflict and give the registered text: ${talk.message}`,
		).toBeTruthy();
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(
			after?.lastReworkText,
			`This entry must never overwrite a concurrently registered body: ${JSON.stringify(after?.lastReworkText)}`,
		).toBe("Body written in parallel");
	} finally {
		holdTurn.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
