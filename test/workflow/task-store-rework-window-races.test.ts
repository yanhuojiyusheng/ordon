/**
 * Domain B (`task-ledger-persist`): window races: dual foreground, reactivation and takeover.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim.
 * Shared fixtures live in `_ledger-fixture.ts`, cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import { expect, it } from "vitest";
import { reportFile } from "../../src/project/paths.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import {
	readTaskLedger,
	writeTaskLedger,
} from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import type { ObservedInsert } from "./_ledger-fixture.ts";
import {
	appendLedger,
	buildTeam,
	doneOutcome,
	expectDefined,
	fenceSyncMemberContext,
	freshGitProject,
	ledgerIds,
	liveRoundPending,
	mustGet,
	observeDelivery,
	observeDirs,
	poolInternals,
	reworkPromptReaches,
	runtimeInternals,
	stubPool,
} from "./_ledger-fixture.ts";

it("task-ledger-persist/E16(R5 window)-Member is in that worktree but directory not ready: judge defer, body lands in run.reworkPrompt, not a single insert allowed", async () => {
	const fixture = freshGitProject("ledger-window-r5");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-window-r5",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDirs(rt);
	try {
		const created = await rt.createTask(
			"w1",
			"R5 window body",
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
		const ledger = readTaskLedger(fixture.paths);
		const row = expectDefined(
			ledger.get(taskId),
			"Precondition: row must exist",
		);
		const seededRun = {
			sessionId: "sess-window-r5",
			sender: "boss",
			generation: 1,
			acceptedAt: 1700000000000,
			started: {
				at: 1700000001000,
				worktree: { path: wtRec.path, createdAt: wtRec.createdAt },
			},
			reworkPrompt: "[talk from boss]\nold instruction",
		};
		row.state = "active";
		row.reportedDone = false;
		row.generation = 1;
		row.run = JSON.parse(JSON.stringify(seededRun));
		writeTaskLedger(fixture.paths, ledger);
		rt.tasks.reloadAssignedTasks();
		// Zhou Ning's real binding order: inside `setMemberDir` the `memberDirs.set` has already run (`memberDir === wt.path`),
		// but `executeTaskBody` has not reached the point where `dirReady` is set — that is exactly the R5 window (the member is already inside that worktree).
		poolInternals(rt.pool).memberDirs.set("w1", { cwd: wtRec.path });
		const pendingEntry = liveRoundPending(taskId, wtRec, {
			generation: 1,
			prompt: seededRun.reworkPrompt,
		});
		rt.pending.set(taskId, pendingEntry);
		// Same as above: only observe the delivery made inside the window.
		observations.inserts.length = 0;
		observations.prompts.length = 0;
		const text = `Body in the window: ${taskId} must not insert`;
		const talk = await rt.reworkTask("boss", taskId, text);
		expect(
			talk.ok,
			`Append within R5 window must succeed: ${JSON.stringify(talk)}`,
		).toBeTruthy();
		// Judges defer: not a single insert is allowed (Zhou Ning measured that the old rule inserted one but the body never reached the prompt = silently lost).
		expect(
			observations.inserts.length,
			`R5 window judges defer, must never insert: ${JSON.stringify(observations.inserts.map((i) => i.dir))}`,
		).toBe(0);
		expect(
			observations.prompts.length,
			`R5 window also must not start a new round: ${observations.prompts.length}`,
		).toBe(0);
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(
			after?.run?.reworkPrompt?.includes("must not insert") &&
				after?.run?.reworkPrompt?.includes("old instruction"),
			`R5 window body must land in run.reworkPrompt (crash boundary): ${JSON.stringify(after?.run?.reworkPrompt)}`,
		).toBeTruthy();
		expect(
			JSON.stringify(after?.run?.started),
			`The window only touches reworkPrompt: started must remain as-is: ${JSON.stringify(after?.run?.started)}`,
		).toBe(JSON.stringify(seededRun.started));
		expect(
			after?.state,
			`R5 window must not change row state: ${JSON.stringify(after?.state)}`,
		).toBe("active");
		expect(
			expectDefined(
				pendingEntry.reworkPrompt,
				"Precondition: pendingEntry must exist",
			).includes("must not insert"),
			`Body must be merged into in-memory pending (only then that round's compose can read it): ${pendingEntry.reworkPrompt}`,
		).toBeTruthy();
		// The same request resubmitted within the window under a new number or retry: idempotent append, never two copies.
		const retry = await rt.reworkTask("boss", taskId, text);
		expect(
			retry.ok,
			`Retrying within the window must succeed: ${JSON.stringify(retry)}`,
		).toBeTruthy();
		const afterRetry = readTaskLedger(fixture.paths).get(taskId);
		expect(
			expectDefined(
				pendingEntry.reworkPrompt,
				"Precondition: pendingEntry must exist",
			).split(text).length - 1,
			`Retrying within the window must not append the same body twice: ${pendingEntry.reworkPrompt}`,
		).toBe(1);
		expect(
			expectDefined(
				expectDefined(afterRetry, "Precondition: afterRetry must exist").run
					?.reworkPrompt,
				"Precondition: run.reworkPrompt must exist",
			).split(text).length - 1,
			`Retrying within the window must not write the same body twice into run: ${JSON.stringify(afterRetry?.run?.reworkPrompt)}`,
		).toBe(1);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E12(real barrier window)-talk lands before setMemberDir: this round's prompt must include this body, zero insert to main session", async () => {
	const fixture = freshGitProject("ledger-window-barrier");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-window-barrier",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDirs(rt);
	const realSetMemberDir = rt.pool.setMemberDir.bind(rt.pool);
	let taskId = "";
	let windowTalk: Promise<unknown> | undefined;
	rt.pool.setMemberDir = async (...args) => {
		// A real barrier: `setMemberDir` has not returned yet (`memberDirs` unchanged, `dirReady` unset) and a reworkTask is sent back right now.
		// This round's combined prompt must be built after the directory switch, or that body only lands in the session and never reaches the prompt.
		if (taskId && windowTalk === undefined && args[1] !== undefined) {
			windowTalk = rt.reworkTask("boss", taskId, windowText);
		}
		await realSetMemberDir(...args);
	};
	const windowText = "body in the window barrier";
	try {
		const created = await rt.createTask(
			"w1",
			"window barrier task",
			undefined,
			undefined,
			{ isolate: true },
		);
		const createdId = created.taskId;
		await rt.settlePending(5000);
		taskId = createdId;
		const wtRec = expectDefined(
			rt.worktreeOf(taskId),
			"Precondition: wtRec must exist",
		);
		expect(
			wtRec,
			"Precondition: an isolated task must leave a worktree behind",
		).not.toBe(undefined);
		expect(
			readTaskLedger(fixture.paths).get(taskId)?.state,
			"Precondition: the first round first enters pending_review",
		).toBe("pending_review");
		observations.inserts.length = 0;
		observations.prompts.length = 0;
		windowTalk = undefined;
		// Send one back: this round will switch back to that worktree, and the hook appends another talk inside `setMemberDir` (= inside the window).
		const talk = await rt.reworkTask(
			"boss",
			taskId,
			`Bounce back: ${taskId} append before switching directories`,
		);
		expect(
			talk.ok,
			`Rejection must succeed: ${JSON.stringify(talk)}`,
		).toBeTruthy();
		if (windowTalk) await windowTalk;
		await rt.settlePending(8000);
		const carriers = observations.prompts;
		expect(
			carriers.length,
			`The body in the window must be read by this round and only once: ${JSON.stringify(observations.prompts.map((p) => p.text.slice(0, 60)))}`,
		).toBe(1);
		expect(
			reworkPromptReaches(
				expectDefined(carriers[0], "Precondition: carriers[0] must exist").text,
				readTaskLedger(fixture.paths).get(taskId),
				windowText,
			),
			`Start prompt must point to the latest contract and the body must not be duplicated: ${JSON.stringify(expectDefined(carriers[0], "precondition: carriers[0] must exist").text)}`,
		).toBeTruthy();
		expect(
			observations.inserts.length,
			`No insert is allowed within the window (the body may only enter this round's prompt): ${JSON.stringify(observations.inserts.map((i) => i.dir))}`,
		).toBe(0);
		expect(
			expectDefined(carriers[0], "Precondition: carriers[0] must exist").dir,
			`Body must be in the worktree directory: ${JSON.stringify(expectDefined(carriers[0], "precondition: carriers[0] must exist").dir)}`,
		).toBe(wtRec.path);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E17-Race one: another reject in await window between registration and enqueue, two bodies merge into one round, each once, directory correct", async () => {
	const fixture = freshGitProject("ledger-race-window");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-race-window",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDirs(rt);
	// The rework round is wedged: after it starts, reading the ledger shows whether the `run` snapshot holds two bodies.
	const runGate = Promise.withResolvers();
	// The prompt must be recorded **before entering the gate**: a round wedged inside the gate already counts as started, so recording after the gate opens would miss "how many rounds started".
	const roundPrompts: ObservedInsert[] = [];
	const recordedRun = rt.pool.runTask.bind(rt.pool);
	rt.pool.runTask = async (name, text, ...rest) => {
		roundPrompts.push({ name, text, dir: rt.pool.memberDir(name) });
		// With the start prompt now pointing at the latest contract, the body is no longer pasted into the prompt; the gate identifies the round by "this is a rework turn".
		if (text.includes("Rework task")) await runGate.promise;
		return recordedRun(name, text, ...rest);
	};
	const firstText = "Rejection: first instruction";
	const secondText = "Add a second instruction";
	try {
		const created = await rt.createTask(
			"w1",
			"race one's task",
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
			readTaskLedger(fixture.paths).get(taskId)?.state,
			"Precondition: the first round must first enter pending_review",
		).toBe("pending_review");
		expect(
			!rt.taskPromises.has(taskId),
			"Precondition: this process must not already have a round queued for this task",
		).toBeTruthy();
		observations.inserts.length = 0;
		observations.prompts.length = 0;
		// The `createTask` round is also a `runTask`, so clear it first and count only the rework round.
		roundPrompts.length = 0;
		const fence = fenceSyncMemberContext(rt);
		// The first one: after activation it is wedged on `syncMemberContext` (registered, not yet enqueued).
		const firstTalk = rt.reworkTask(
			"boss",
			taskId,
			`${firstText}（${taskId}）`,
		);
		await fence.entered;
		// The second one: the ledger is already active now, and memory must already hold the pending registered by the first.
		const secondTalk = await rt.reworkTask(
			"boss",
			taskId,
			`${secondText}（${taskId}）`,
		);
		fence.release();
		const firstResult = await firstTalk;
		expect(
			firstResult.ok,
			`The first talk must succeed: ${JSON.stringify(firstResult)}`,
		).toBeTruthy();
		expect(
			secondTalk.ok,
			`The second talk must succeed: ${JSON.stringify(secondTalk)}`,
		).toBeTruthy();
		// Wait for the rework round to really start (it is wedged on runGate, which makes the ledger easy to read).
		for (let i = 0; i < 400 && roundPrompts.length === 0; i += 1) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		expect(
			roundPrompts.length,
			`the two talks must start only one driver round (started ${roundPrompts.length} rounds: ${JSON.stringify(roundPrompts.map((item) => item.text.slice(0, 40)))}）`,
		).toBe(1);
		const prompt = expectDefined(
			roundPrompts[0],
			"Precondition: roundPrompts[0] must exist",
		).text;
		const row17 = readTaskLedger(fixture.paths).get(taskId);
		expect(
			prompt.includes(firstText),
			`The first body must not be double-delivered: ${prompt}`,
		).not.toBe(Boolean(row17?.lastReworkText?.includes(firstText)));
		expect(
			reworkPromptReaches(prompt, row17, secondText),
			`The second body must be carried by the ledger and the prompt must point to the contract: ${prompt}`,
		).toBeTruthy();
		expect(
			prompt.includes("get_task"),
			`Start prompt must include get_task guidance: ${prompt}`,
		).toBeTruthy();
		expect(
			expectDefined(roundPrompts[0], "Precondition: roundPrompts[0] must exist")
				.dir,
			`Rework round must run in the task worktree: ${JSON.stringify(expectDefined(roundPrompts[0], "precondition: roundPrompts[0] must exist").dir)}`,
		).toBe(wtRec.path);
		expect(
			observations.inserts.length,
			`isolated rework must always be insert-driven: ${JSON.stringify(observations.inserts.map((item) => item.name))}`,
		).toBe(0);
		const ledgerRow = readTaskLedger(fixture.paths).get(taskId);
		expect(
			ledgerRow?.run?.reworkPrompt?.includes(firstText) === true &&
				ledgerRow?.run?.reworkPrompt?.includes(secondText) === true,
			`Ledger run must be the merged body of the two bodies: ${JSON.stringify(ledgerRow?.run?.reworkPrompt)}`,
		).toBeTruthy();
		runGate.resolve();
		await rt.settlePending(8000);
	} finally {
		runGate.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
it('task-ledger-persist/E18-Race two (cancel before delivery): cancelled by finishTask between activation and insert → ok:false "was not sent", zero insert, no pending/concurrent residue', async () => {
	const fixture = freshProject("ledger-race-cancel-before");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-race-cancel-before",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	// The target member must be a **non-write** role (Lao Zhou is a manager): only queued rework in a non-write member's hands takes the "insert to drive" branch
	// (`mainSchedule`'s else branch goes straight to `startRework`, where `requireExistingRow` already blocks cancellation).
	const headGate = Promise.withResolvers();
	let runs = 0;
	rt.pool.runTask = async () => {
		runs += 1;
		await headGate.promise;
		return doneOutcome("Done");
	};
	const taskId = "t-20261203140000-race-cancel";
	try {
		await rt.insert("m_fix", "The one that ran first", {
			taskId: "t-20261203140000-race-head",
		});
		expect(
			rt.taskQueues.has("m_fix"),
			"Precondition: the member must have an in-flight queue",
		).toBeTruthy();
		// `rt.insert` itself also goes through `pool.insert`: assert only on the delivery caused by this talk.
		observations.inserts.length = 0;
		appendLedger(fixture.paths, [
			{
				taskId,
				target: "m_fix",
				assigner: "boss",
				assignerLabel: "boss",
				text: "Rework cancellation race",
				state: "pending_review",
				reportPath: reportFile(fixture.paths, taskId),
				createdAt: 2,
				reportedDone: true,
			},
		]);
		rt.tasks.reloadAssignedTasks();
		const fence = fenceSyncMemberContext(rt);
		const talk = rt.reworkTask(
			"boss",
			taskId,
			`Bounce back: ${taskId} please add tests`,
		);
		await fence.entered;
		const cancelled = await rt.finishTask("boss", taskId, {
			outcome: "cancelled",
		});
		expect(
			cancelled.ok,
			`Cancel must succeed: ${JSON.stringify(cancelled)}`,
		).toBeTruthy();
		expect(
			!rt.assignedTasks.has(taskId),
			"Cancellation must first delete this row from the ledger",
		).toBeTruthy();
		fence.release();
		const result = await talk;
		expect(
			!result.ok,
			`After cancel rework must not report success (old body would be sent to cancelled task): ${JSON.stringify(result)}`,
		).toBeTruthy();
		expect(
			result.message.includes(taskId),
			`The failure message must include taskId: ${result.message}`,
		).toBeTruthy();
		expect(
			result.message.includes("was not sent"),
			`The failure message must clearly state that it was not sent: ${result.message}`,
		).toBeTruthy();
		// Cancellation itself notifies the member (`[steward] task ... was cancelled by boss`), which is a legitimate side effect of cancelling;
		// here only "not one body of this talk was delivered" is required.
		const talkInserts = observations.inserts.filter((item) =>
			item.text?.includes("Please add tests"),
		);
		expect(
			talkInserts.length,
			`After cancel no talk body entries allowed: ${JSON.stringify(talkInserts.map((item) => item.name))}`,
		).toBe(0);
		expect(
			!rt.pending.has(taskId),
			"After cancellation, must not leave pending residue",
		).toBeTruthy();
		expect(
			!rt.concurrentTasks.has(taskId),
			"After cancellation, must not leave concurrentTasks residue",
		).toBeTruthy();
		expect(
			!readTaskLedger(fixture.paths).has(taskId),
			"This row must also not be left on disk",
		).toBeTruthy();
		// (4a): after the cancellation the already-enqueued round must judge itself "no longer active" and no-op — `active()` is
		// `!stopped && !cancellation.signal.aborted && pending.get(id) === pending`, and a cancellation breaks all three.
		// Release the head order occupying the member's queue, then check whether the cancelled rework secretly ran.
		headGate.resolve();
		await rt.settlePending(8000);
		expect(
			runs,
			`After cancel that round must not run again (should only no-op early exit): runs=${runs}`,
		).toBe(1);
	} finally {
		headGate.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E19-Race two (cancel during delivery): insert started, cancelled while waiting receipt → no revival, no false success (ok:false), no pending/concurrent residue", async () => {
	const fixture = freshProject("ledger-race-cancel-during");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-race-cancel-during",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const headGate = Promise.withResolvers();
	rt.pool.runTask = async () => {
		await headGate.promise;
		return doneOutcome("Done");
	};
	const inserts: ObservedInsert[] = [];
	const insertEntered = Promise.withResolvers();
	const insertRelease = Promise.withResolvers();
	rt.pool.insert = async (name, text) => {
		inserts.push({ name, text });
		insertEntered.resolve();
		await insertRelease.promise;
		return "";
	};
	const taskId = "t-20261203140000-race-cancel-during";
	try {
		await rt.insert("m_fix", "The one that ran first", {
			taskId: "t-20261203140000-race-head-2",
		});
		expect(
			rt.taskQueues.has("m_fix"),
			"Precondition: the member must have an in-flight queue",
		).toBeTruthy();
		inserts.length = 0;
		appendLedger(fixture.paths, [
			{
				taskId,
				target: "m_fix",
				assigner: "boss",
				assignerLabel: "boss",
				text: "Cancel during rework delivery",
				state: "pending_review",
				reportPath: reportFile(fixture.paths, taskId),
				createdAt: 3,
				reportedDone: true,
			},
		]);
		rt.tasks.reloadAssignedTasks();
		const talk = rt.reworkTask(
			"boss",
			taskId,
			`Bounce back: ${taskId} please add assertions`,
		);
		await insertEntered.promise;
		const cancelled = await rt.finishTask("boss", taskId, {
			outcome: "cancelled",
		});
		expect(
			cancelled.ok,
			`Cancel must succeed: ${JSON.stringify(cancelled)}`,
		).toBeTruthy();
		insertRelease.resolve();
		const result = await talk;
		expect(
			!result.ok,
			`Cancellation during delivery must not report stale rework success externally: ${JSON.stringify(result)}`,
		).toBeTruthy();
		expect(
			result.message.includes(taskId),
			`The failure message must include taskId: ${result.message}`,
		).toBeTruthy();
		// The second of the three states: the body is already delivered, so the copy must say "delivered", never "not sent".
		expect(
			result.message.includes("body was delivered") &&
				!result.message.includes("was not sent"),
			`Cancelled after delivery, the message must not say "was not sent": ${result.message}`,
		).toBeTruthy();
		expect(
			!rt.pending.has(taskId),
			"After cancellation, must not hang pending back",
		).toBeTruthy();
		expect(
			!rt.concurrentTasks.has(taskId),
			"After cancellation, must not leave concurrentTasks residue",
		).toBeTruthy();
		expect(
			!rt.assignedTasks.has(taskId),
			"The ledger line must be deleted (must not be revived)",
		).toBeTruthy();
		expect(
			!readTaskLedger(fixture.paths).has(taskId),
			"This row must also not be resurrected on disk",
		).toBeTruthy();
	} finally {
		insertRelease.resolve();
		headGate.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
it('task-ledger-persist/E22-join(R3 steer) insert also rechecked: cancelled during delivery → no revival, no false success, text says "delivered"', async () => {
	const fixture = freshProject("ledger-join-cancel");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-join-cancel",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	const insertEntered = Promise.withResolvers();
	const insertRelease = Promise.withResolvers();
	rt.pool.insert = async (name, text) => {
		observations.inserts.push({ name, text });
		insertEntered.resolve();
		await insertRelease.promise;
		return "";
	};
	try {
		const created = await rt.createTask("m_fix", "join cancel task");
		const taskId = created.taskId;
		await rt.settlePending(5000);
		// R3 scene: the original round is "already started with the directory ready", so sending it back can only steer (`join`).
		rt.pending.set(taskId, {
			taskId,
			target: "m_fix",
			assigner: "boss",
			text: "join cancel task",
			generation: 1,
			cancellation: new AbortController(),
			started: { at: Date.now() },
			dirReady: true,
		});
		mustGet(
			rt.pending,
			taskId,
			"Precondition: rt.pending must exist",
		).dirReady = true;
		observations.inserts.length = 0;
		const talk = rt.reworkTask(
			"boss",
			taskId,
			`Bounce back: ${taskId} please add tests`,
		);
		await insertEntered.promise;
		const cancelled = await rt.finishTask("boss", taskId, {
			outcome: "cancelled",
		});
		expect(
			cancelled.ok,
			`Cancel must succeed: ${JSON.stringify(cancelled)}`,
		).toBeTruthy();
		insertRelease.resolve();
		const result = await talk;
		expect(
			!result.ok,
			`cancellation during join delivery must not falsely report success: ${JSON.stringify(result)}`,
		).toBeTruthy();
		expect(
			result.message.includes(taskId) &&
				result.message.includes("body was delivered") &&
				!result.message.includes("was not sent"),
			`the body was already handed over on the way to join, so the message must say "delivered": ${result.message}`,
		).toBeTruthy();
		expect(
			!rt.pending.has(taskId),
			"After cancellation, must not hang pending back",
		).toBeTruthy();
		expect(
			!rt.concurrentTasks.has(taskId),
			"After cancellation, must not leave concurrentTasks residue",
		).toBeTruthy();
		expect(
			!readTaskLedger(fixture.paths).has(taskId),
			"This row must not be resurrected on disk",
		).toBeTruthy();
	} finally {
		insertRelease.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E21b-Isolated early scheduling scene (pending without reworkPrompt, run is old snapshot, not started): appended body must be added to run.reworkPrompt and in-memory pending", async () => {
	const fixture = freshGitProject("ledger-isolated-early-queue");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-isolated-early-queue",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDirs(rt);
	const appendText = "Body added after early queuing";
	try {
		const created = await rt.createTask(
			"w1",
			"Isolated early dispatch order",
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
		const acceptedAt = 1700000000000;
		// Copy the scene from `createTask(..., {isolate:true})`'s early-enqueue slot: pending has only `text`, **no** `reworkPrompt`;
		// the ledger run is the old snapshot written by `queueTask`, equally without `reworkPrompt`.
		const ledger = readTaskLedger(fixture.paths);
		const row = expectDefined(
			ledger.get(taskId),
			"Precondition: row must exist",
		);
		expectDefined(row, "Precondition: row must exist").state = "active";
		expectDefined(row, "Precondition: row must exist").reportedDone = false;
		expectDefined(row, "Precondition: row must exist").run = {
			sessionId: "sess-isolated-early-queue",
			sender: "boss",
			generation: 1,
			acceptedAt,
			reworkWorktree: wtRec,
		};
		const generationBefore = row.generation;
		writeTaskLedger(fixture.paths, ledger);
		rt.tasks.reloadAssignedTasks();
		rt.pending.delete(taskId);
		rt.pending.set(taskId, {
			taskId,
			target: "w1",
			assigner: "boss",
			text: "Isolated early dispatch order",
			generation: 1,
			cancellation: new AbortController(),
			reworkWorktree: wtRec,
		});
		rt.taskPromises.set(taskId, Promise.resolve());
		rt.pool.memberDir = () => wtRec.path;
		observations.inserts.length = 0;
		observations.prompts.length = 0;
		try {
			const talk = await rt.reworkTask(
				"boss",
				taskId,
				`append another line: ${taskId} ${appendText}`,
			);
			expect(
				talk.ok,
				`Same-directory append on an early-scheduled site must succeed: ${JSON.stringify(talk)}`,
			).toBeTruthy();
			const recorded = readTaskLedger(fixture.paths).get(taskId);
			expect(
				recorded?.run?.reworkPrompt,
				`Ledger run.reworkPrompt must be exactly this body (no forged old segment): ${JSON.stringify(recorded?.run?.reworkPrompt)}`,
			).toBe(
				`[rework from boss]\nappend another line: ${taskId} ${appendText}`,
			);
			expect(
				recorded?.state === "active" &&
					recorded?.reportedDone === false &&
					recorded?.generation === generationBefore,
				`Append must not change state/generation: ${JSON.stringify({
					state: recorded?.state,
					reportedDone: recorded?.reportedDone,
					generation: recorded?.generation,
				})}`,
			).toBeTruthy();
			expect(
				recorded?.run?.acceptedAt,
				`Live recovery credential acceptedAt must not be touched: ${recorded?.run?.acceptedAt}`,
			).toBe(acceptedAt);
			expect(
				rt.pending.get(taskId)?.reworkPrompt,
				`in-memory pending must also get the same body segment: ${JSON.stringify(rt.pending.get(taskId)?.reworkPrompt)}`,
			).toBe(
				`[rework from boss]\nappend another line: ${taskId} ${appendText}`,
			);
			expect(
				observations.inserts.length === 0 && observations.prompts.length === 0,
				`Deferred appends must not be delivered early: inserts=${observations.inserts.length} prompts=${observations.prompts.length}`,
			).toBeTruthy();
		} finally {
			rt.taskPromises.delete(taskId);
		}
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E21-Isolated task already has live queue, member in that worktree, not yet started: appended body must land in ledger run.reworkPrompt", async () => {
	const fixture = freshGitProject("ledger-isolated-append");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-isolated-append",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDirs(rt);
	const firstText = "[talk from boss]\nfirst rework";
	const secondText = "second appended body";
	try {
		const created = await rt.createTask(
			"w1",
			"Isolated append order",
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
		// Build the "already enqueued, not started" scene: `taskPromises` has a chain (decideDelivery judges defer) and `started` is unset.
		const ledger = readTaskLedger(fixture.paths);
		const row = expectDefined(
			ledger.get(taskId),
			"Precondition: row must exist",
		);
		expectDefined(row, "Precondition: row must exist").state = "active";
		expectDefined(row, "Precondition: row must exist").reportedDone = false;
		row.run = {
			sessionId: "sess-isolated-append",
			sender: "boss",
			generation: 1,
			acceptedAt: 1700000000000,
			reworkPrompt: firstText,
			reworkWorktree: wtRec,
		};
		writeTaskLedger(fixture.paths, ledger);
		rt.tasks.reloadAssignedTasks();
		rt.pending.delete(taskId);
		rt.pending.set(taskId, {
			taskId,
			target: "w1",
			assigner: "boss",
			text: "Isolated append order",
			generation: 1,
			cancellation: new AbortController(),
			reworkPrompt: firstText,
			reworkWorktree: wtRec,
		});
		const parked = Promise.resolve();
		rt.taskPromises.set(taskId, parked);
		// "The member is already inside that worktree right now": this is exactly the cell where the old needsLedgerWrite rule judged false.
		rt.pool.memberDir = () => wtRec.path;
		observations.inserts.length = 0;
		observations.prompts.length = 0;
		try {
			const talk = await rt.reworkTask(
				"boss",
				taskId,
				`append another line: ${taskId} ${secondText}`,
			);
			const recorded = readTaskLedger(fixture.paths).get(taskId);
			expect(
				talk.ok,
				`Appending in the same directory must succeed: ${JSON.stringify(talk)}`,
			).toBeTruthy();
			expect(
				recorded?.run?.reworkPrompt?.includes(firstText) === true &&
					recorded?.run?.reworkPrompt?.includes(secondText) === true,
				`Ledger run.reworkPrompt must contain both bodies (so crash recovery does not lose them): ${JSON.stringify(recorded?.run?.reworkPrompt)}`,
			).toBeTruthy();
			expect(
				recorded?.state === "active" && recorded?.reportedDone === false,
				`Append must not change row state: ${JSON.stringify({ state: recorded?.state, reportedDone: recorded?.reportedDone })}`,
			).toBeTruthy();
			expect(
				observations.inserts.length === 0 && observations.prompts.length === 0,
				`Deferred appends must not be delivered early: inserts=${observations.inserts.length} prompts=${observations.prompts.length}`,
			).toBeTruthy();
			expect(
				rt.pending.get(taskId),
				"In-memory pending must still exist after appending (it carries the body)",
			).not.toBe(undefined);
		} finally {
			rt.taskPromises.delete(taskId);
		}
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E20-Driver takeover: when placeholder no longer in flight, later talk must take over driving (enqueue exactly once, body not lost)", async () => {
	const fixture = freshGitProject("ledger-driver-takeover");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-driver-takeover",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDirs(rt);
	let runs = 0;
	const recordedRun = rt.pool.runTask.bind(rt.pool);
	rt.pool.runTask = async (name, text, ...rest) => {
		runs += 1;
		return recordedRun(name, text, ...rest);
	};
	const oldText = "[talk from boss]\nfirst rework";
	const newText = "Body appended after takeover";
	try {
		const created = await rt.createTask(
			"w1",
			"Driver ownership takeover order",
			undefined,
			undefined,
			{ isolate: true },
		);
		const taskId = created.taskId;
		await rt.settlePending(5000);
		const wtRec = rt.worktreeOf(taskId);
		expect(
			wtRec,
			"Precondition: an isolated task must leave a worktree behind",
		).not.toBe(undefined);
		expect(
			!rt.taskPromises.has(taskId),
			"Precondition: there must be no round still attached to this task",
		).toBeTruthy();
		const ledger = readTaskLedger(fixture.paths);
		const row = expectDefined(
			ledger.get(taskId),
			"Precondition: row must exist",
		);
		expectDefined(row, "Precondition: row must exist").state = "active";
		expectDefined(row, "Precondition: row must exist").reportedDone = false;
		row.run = {
			sessionId: "sess-driver-takeover",
			sender: "boss",
			generation: 1,
			acceptedAt: 1700000000000,
			reworkPrompt: oldText,
		};
		writeTaskLedger(fixture.paths, ledger);
		rt.tasks.reloadAssignedTasks();
		rt.pending.delete(taskId);
		const pendingEntry = {
			taskId,
			target: "w1",
			assigner: "boss",
			text: "Body",
			generation: 1,
			cancellation: new AbortController(),
			reworkPrompt: oldText,
			reworkWorktree: wtRec,
			// Nobody drives it (no `started`, no chain in `taskPromises`): a later talk must be able to take over and drive it.
		};
		rt.pending.set(taskId, pendingEntry);
		observations.inserts.length = 0;
		observations.prompts.length = 0;
		const runsBefore = runs;
		const talk = await rt.reworkTask(
			"boss",
			taskId,
			`append another line: ${taskId} ${newText}`,
		);
		expect(
			talk.ok,
			`Takeover driver must succeed: ${JSON.stringify(talk)}`,
		).toBeTruthy();
		for (let i = 0; i < 400 && runs === runsBefore; i += 1) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		expect(
			runs,
			`After takeover must enqueue and run exactly once: runs=${runs} (before=${runsBefore})`,
		).toBe(runsBefore + 1);
		expect(
			observations.prompts.length === 1 &&
				expectDefined(
					observations.prompts[0],
					"Precondition: observations.prompts[0] must exist",
				).text.includes(oldText) &&
				reworkPromptReaches(
					expectDefined(
						observations.prompts[0],
						"Precondition: observations.prompts[0] must exist",
					).text,
					readTaskLedger(fixture.paths).get(taskId),
					newText,
				),
			`That round must read the merged body: ${JSON.stringify(observations.prompts.map((item) => item.text))}`,
		).toBeTruthy();
		expect(
			observations.inserts.length,
			`Takeover goes through enqueue, must not insert: ${observations.inserts.length}`,
		).toBe(0);
		await rt.settlePending(8000);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it('task-ledger-persist/E23-join(R3 steer) insert throws: must explicitly report "was not sent", no false success, no revival of in-memory placeholder', async () => {
	const fixture = freshProject("ledger-join-insert-throws");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-join-insert-throws",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	try {
		const created = await rt.createTask("m_fix", "join failed task");
		const taskId = created.taskId;
		await rt.settlePending(5000);
		// R3 scene: the original round is "already started with the directory ready" -> sending it back can only steer (`join`).
		const liveRound = {
			taskId,
			target: "m_fix",
			assigner: "boss",
			text: "join failed task",
			generation: 1,
			cancellation: new AbortController(),
			started: { at: Date.now() },
			dirReady: true,
		};
		rt.pending.set(taskId, liveRound);
		observations.inserts.length = 0;
		rt.pool.insert = async () => {
			throw new Error("rack down");
		};
		const talk = await rt.reworkTask(
			"boss",
			taskId,
			`Bounce back: ${taskId} please add tests`,
		);
		expect(
			!talk.ok,
			`join delivery failure must fail explicitly: ${JSON.stringify(talk)}`,
		).toBeTruthy();
		expect(
			talk.message.includes(taskId),
			`The failure message must include taskId: ${talk.message}`,
		).toBeTruthy();
		expect(
			talk.message.includes("was not sent"),
			`The failure message must say "was not sent": ${talk.message}`,
		).toBeTruthy();
		expect(
			!talk.message.includes("body was delivered"),
			`If not delivered, must not say "delivered": ${talk.message}`,
		).toBeTruthy();
		expect(
			!rt.concurrentTasks.has(taskId),
			"A failed delivery registration must not enter concurrentTasks",
		).toBeTruthy();
		expect(
			rt.pending.get(taskId) === undefined ||
				rt.pending.get(taskId) === liveRound,
			"Delivery failure must not replace the pending of the running round (the registered object must stay as-is or be removed)",
		).toBeTruthy();
		// This R3 registration has already persisted (active/unsettled); the failure is in delivery, so the ledger must keep exactly this one registration,
		// neither rolling back to pending_review nor producing a second/deleted row.
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(
			after !== undefined &&
				after.state === "active" &&
				after.reportedDone === false,
			`After delivery failure the ledger may only retain that registration: ${JSON.stringify({ state: after?.state, reportedDone: after?.reportedDone })}`,
		).toBeTruthy();
		expect(
			ledgerIds(fixture.paths).length,
			"Delivery failure must not conjure extra ledger rows",
		).toBe(1);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
