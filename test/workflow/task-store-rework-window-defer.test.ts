/**
 * Domain B (`task-ledger-persist`): the window where a task is started but its dir is not ready, and R4 overwriting a live run.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim.
 * Shared fixtures live in `_ledger-fixture.ts`, cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import { existsSync } from "node:fs";
import { expect, it } from "vitest";
import { reportFile } from "../../src/project/paths.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { QueuedTask } from "../../src/workflow/runtime-types.ts";
import * as journal from "../../src/workflow/task-journal.ts";
import {
	readTaskLedger,
	writeTaskLedger,
} from "../../src/workflow/task-store.ts";
import {
	appendLedger,
	buildTeam,
	expectDefined,
	freshGitProject,
	liveRoundPending,
	looseQueuedTask,
	observeDelivery,
	observeDirs,
	queuedTaskOf,
	reworkPromptReaches,
	runtimeInternals,
	stubPool,
} from "./_ledger-fixture.ts";

it("task-ledger-persist/E10f(R5 stale)-Live task migrates department/sender during delivery wait: ownership compared against pre-delivery snapshot, must not still claim same ownership", async () => {
	const fixture = freshGitProject("ledger-r5-owner");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r5-owner",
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
			"Ownership must be re-verified after the dispatcher changes",
			undefined,
			undefined,
			{ isolate: true },
		);
		const taskId = created.taskId;
		await started.promise;
		observations.inserts.length = 0;
		// Simulate runtime-roster's live-task migration: during the delivery wait the owning department and the run's sender mirror are swapped (the dispatcher itself is unchanged, so the delivery gate cannot see it).
		// The old implementation only compared target/round/old body, so it credited the new owner's registration to the old dispatcher and claimed success.
		rt.pool.insert = async (name, body) => {
			const current = expectDefined(
				readTaskLedger(fixture.paths).get(taskId),
				"Precondition: current must exist",
			);
			expect(
				current,
				"Precondition: the ledger must still be readable during delivery",
			).not.toBe(undefined);
			appendLedger(fixture.paths, [
				{
					...current,
					assignerDepartment: "migrated-dept",
					assignerGeneration: 7,
					run: {
						...expectDefined(
							expectDefined(current, "Precondition: current must exist").run,
							"Precondition: run snapshot must exist",
						),
						sender: "A-Lan",
					},
				},
			]);
			injected = true;
			return realInsert(name, body);
		};
		const text = `append another line for ${taskId}: body during dispatcher change`;
		const talk = await rt.reworkTask("boss", taskId, text);
		expect(
			talk.ok,
			`Delivery already succeeded, rework must not fail: ${JSON.stringify(talk)}`,
		).toBeTruthy();
		expect(
			injected,
			"Precondition: ownership must actually change during delivery",
		).toBeTruthy();
		expect(
			observations.inserts.length,
			`Success delivery allowed only once, must not resend: ${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBe(1);
		expect(
			talk.message.includes("ledger write-back was not registered") &&
				talk.message.includes("owner"),
			`After dispatcher change, supplementary write must be rejected per old snapshot and state ownership changed: ${talk.message}`,
		).toBeTruthy();
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(
			after?.assignerDepartment,
			`Migrated ownership field must not be rolled back by backfill: ${JSON.stringify(after?.assignerDepartment)}`,
		).toBe("migrated-dept");
		expect(
			after?.lastReworkText,
			`When ownership has changed, this body must not be registered as a requirement of the new ownership: ${JSON.stringify(after?.lastReworkText)}`,
		).not.toBe(text);
	} finally {
		holdTurn.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E11(barrier)-Isolated rework body enters member session only after setMemberDir: zero delivery to main directory, exactly one, in worktree directory", async () => {
	const fixture = freshGitProject("ledger-dir-barrier");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-dir-barrier",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDirs(rt);
	const dirSwitches: Array<{ carriersBefore: number; to: string | undefined }> =
		[];
	const realSetMemberDir = rt.pool.setMemberDir.bind(rt.pool);
	rt.pool.setMemberDir = async (...args) => {
		// At the moment of the directory switch: not one piece of this talk's body has entered the member's session yet (this is direct evidence, not timing inference).
		const carriersBefore = [
			...observations.inserts,
			...observations.prompts,
		].filter((item) => item.text.includes("append after directory switch"));
		dirSwitches.push({ carriersBefore: carriersBefore.length, to: args[1] });
		await realSetMemberDir(...args);
	};
	try {
		const created = await rt.createTask(
			"w1",
			"Isolated order switch directory",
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
			wtRec !== undefined && existsSync(wtRec.path),
			`Precondition: isolated task must have a real worktree: ${JSON.stringify(wtRec)}`,
		).toBeTruthy();
		expect(
			rt.pool.memberDir("w1"),
			"Precondition: after the first round ends, the member should have been reset to the main directory",
		).toBe(undefined);
		expect(
			readTaskLedger(fixture.paths).get(taskId)?.state,
			"Precondition: enter pending_review first",
		).toBe("pending_review");
		observations.inserts.length = 0;
		observations.prompts.length = 0;
		const text = `Append: ${taskId} append after directory switch`;
		const talk = await rt.reworkTask("boss", taskId, text);
		expect(
			talk.ok,
			`isolated rework must succeed: ${JSON.stringify(talk)}`,
		).toBeTruthy();
		await rt.settlePending(8000);
		// Only accept "this round's rework" directory switches: another round may also switch during the window, so filter by "switched to that worktree".
		const mine = dirSwitches.filter(
			(item) =>
				item.to === expectDefined(wtRec, "Precondition: wtRec must exist").path,
		);
		expect(
			mine.length,
			`Rework must actually switch the member back to that worktree: ${JSON.stringify(dirSwitches)}`,
		).toBeGreaterThanOrEqual(1);
		expect(
			mine.every((item) => item.carriersBefore === 0),
			`no delivery of this body may occur before setMemberDir: ${JSON.stringify(dirSwitches)}`,
		).toBeTruthy();
		// This body is handed only to that round's start prompt: no insert, no double delivery.
		expect(
			observations.inserts.length === 0 && observations.prompts.length === 1,
			`This body must be delivered exactly once (insert and prompt must not double-deliver): ${JSON.stringify([...observations.inserts, ...observations.prompts].map((c) => c.name))}`,
		).toBeTruthy();
		expect(
			reworkPromptReaches(
				expectDefined(
					observations.prompts[0],
					"Precondition: observations.prompts[0] must exist",
				).text,
				readTaskLedger(fixture.paths).get(taskId),
				"append after directory switch",
			),
			`Start prompt must point to the latest contract and the body must not be delivered twice: ${JSON.stringify(expectDefined(observations.prompts[0], "precondition: observations.prompts[0] must exist").text)}`,
		).toBeTruthy();
		const carriers = observations.prompts;
		expect(
			expectDefined(carriers[0], "Precondition: carriers[0] must exist").dir,
			`This body must be delivered in the worktree directory: expected ${expectDefined(wtRec, "precondition: wtRec must exist").path}, actual ${JSON.stringify(carriers[0])}`,
		).toBe(expectDefined(wtRec, "Precondition: wtRec must exist").path);
		expect(
			expectDefined(
				carriers[0],
				"Precondition: carriers[0] must exist",
			).text.includes("[TASKS]") &&
				expectDefined(
					carriers[0],
					"Precondition: carriers[0] must exist",
				).text.includes("get_task"),
			`Delivery body must be the full text of this talk: ${JSON.stringify(expectDefined(carriers[0], "precondition: carriers[0] must exist").text)}`,
		).toBeTruthy();
		// The main directory's session must hold not a single one.
		expect(
			observations.inserts.every((item) => item.dir === wtRec.path),
			`this body must not appear in the main directory: ${JSON.stringify(observations.inserts.map((i) => i.dir))}`,
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
		0;
	}
});
it("task-ledger-persist/E13(window)-R4 started but directory not ready: body merged into reworkPrompt, defer no insert, run/generation unchanged, read once at start", async () => {
	const fixture = freshGitProject("ledger-window-r4");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-window-r4",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	// Wrap the observation layer only once, after `stubPool`: overriding `pool.runTask` again would knock this layer off (prompts would never arrive).
	const observations = observeDirs(rt);
	try {
		const created = await rt.createTask(
			"w1",
			"isolated rework within the window",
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
			sessionId: "sess-window-r4",
			sender: "boss",
			generation: 1,
			acceptedAt: 1700000000000,
			started: {
				at: 1700000001000,
				worktree: {
					path: expectDefined(wtRec, "Precondition: wtRec must exist").path,
					createdAt: expectDefined(wtRec, "Precondition: wtRec must exist")
						.createdAt,
				},
			},
			reworkPrompt: "[talk from boss]\nfirst rework",
			priorReportKey: "k-2",
		};
		expectDefined(row, "Precondition: row must exist").state = "active";
		expectDefined(row, "Precondition: row must exist").reportedDone = false;
		expectDefined(row, "Precondition: row must exist").generation = 1;
		row.run = JSON.parse(JSON.stringify(seededRun));
		writeTaskLedger(fixture.paths, ledger);
		rt.tasks.reloadAssignedTasks();
		// Window: `prepareTaskWorkspace` has already set `started`, but the directory is not switched yet (no `dirReady`).
		const pendingEntry = liveRoundPending(taskId, wtRec, {
			generation: 1,
			prompt: seededRun.reworkPrompt,
		});
		rt.pending.set(taskId, pendingEntry);
		const text = `Append in the window: ${taskId} add a sentence`;
		const talk = await rt.reworkTask("boss", taskId, text);
		expect(
			talk.ok,
			`The append within the window must succeed: ${JSON.stringify(talk)}`,
		).toBeTruthy();
		// No delivery during the window: the body goes to the round that starts (`composeTaskPrompt` will read it).
		expect(
			observations.inserts.length,
			`No insert is allowed within the window: ${JSON.stringify(observations.inserts)}`,
		).toBe(0);
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(
			JSON.stringify({ ...after?.run, reworkPrompt: seededRun.reworkPrompt }),
			`Within the window only run.reworkPrompt may change; other credentials (started/generation/acceptedAt/priorReportKey) must remain as-is: ${JSON.stringify(after?.run)}`,
		).toBe(JSON.stringify(seededRun));
		expect(
			after?.run?.reworkPrompt?.includes("add a sentence") &&
				after?.run?.reworkPrompt?.includes("first rework"),
			`Within the window the body must land in run.reworkPrompt (recovery after a crash depends on it): ${JSON.stringify(after?.run?.reworkPrompt)}`,
		).toBeTruthy();
		expect(
			after?.generation,
			`Generation must not change within the window: ${after?.generation}`,
		).toBe(1);
		expect(
			expectDefined(
				pendingEntry.reworkPrompt,
				"Precondition: pendingEntry must exist",
			).includes("add a sentence") &&
				expectDefined(
					pendingEntry.reworkPrompt,
					"Precondition: pendingEntry must exist",
				).includes("first rework"),
			`Within the window the body must accumulate into reworkPrompt (must not overwrite old instructions): ${pendingEntry.reworkPrompt}`,
		).toBeTruthy();
		// That round starts once the directory is ready: the body is read exactly once, and only in the correct directory.
		observations.prompts.length = 0;
		pendingEntry.dirReady = true;
		pendingEntry.reworkPrompt = ("[talk from boss]\nfirst rework\n\n" +
			expectDefined(
				expectDefined(pendingEntry, "Precondition: pendingEntry must exist")
					.reworkPrompt,
				"Precondition: pendingEntry.reworkPrompt must exist",
			)
				.split("\n\n")
				.pop()) as string;
		await rt.tasks.queueTask(
			taskId,
			queuedTaskOf(pendingEntry),
			reportFile(fixture.paths, taskId),
		);
		await rt.settlePending(8000);
		const carriers = observations.prompts.filter(
			(item) =>
				item.text.includes("add a sentence") || item.text.includes("get_task"),
		);
		expect(
			carriers.length,
			`The body in the window must be read by that round and only once: ${JSON.stringify(observations.prompts.map((p) => p.text.slice(0, 40)))}`,
		).toBe(1);
		expect(
			reworkPromptReaches(
				expectDefined(carriers[0], "Precondition: carriers[0] must exist").text,
				readTaskLedger(fixture.paths).get(taskId),
				"add a sentence",
			),
			`Latest body carried by ledger, prompt only points to contract (no duplication): ${JSON.stringify(expectDefined(carriers[0], "precondition: carriers[0] must exist").text)}`,
		).toBeTruthy();
		expect(
			expectDefined(carriers[0], "Precondition: carriers[0] must exist").dir,
			`Body must be in the worktree directory: ${JSON.stringify(carriers[0])}`,
		).toBe(wtRec.path);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E14(window)-Two talks in same window: bodies accumulate into one, both present and each appears once, no insert, no extra round", async () => {
	const fixture = freshGitProject("ledger-window-twice");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-window-twice",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	// Same as above: do not override `pool.runTask`, or the observation layer is knocked off.
	const observations = observeDirs(rt);
	try {
		const created = await rt.createTask(
			"w1",
			"two consecutive sends within the window",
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
		expectDefined(row, "Precondition: row must exist").state = "active";
		expectDefined(row, "Precondition: row must exist").generation = 1;
		row.run = {
			sessionId: "sess-window-twice",
			sender: "boss",
			generation: 1,
			acceptedAt: 1700000000000,
			started: {
				at: 1700000001000,
				worktree: {
					path: expectDefined(wtRec, "Precondition: wtRec must exist").path,
					createdAt: wtRec.createdAt,
				},
			},
			reworkPrompt: "[talk from boss]\nold instruction",
		};
		writeTaskLedger(fixture.paths, ledger);
		rt.tasks.reloadAssignedTasks();
		const pendingEntry = liveRoundPending(taskId, wtRec, {
			generation: 1,
			prompt: "[talk from boss]\nold instruction",
		});
		rt.pending.set(taskId, pendingEntry);
		const talkA = await rt.reworkTask(
			"boss",
			taskId,
			`First segment: ${taskId} A`,
		);
		const talkB = await rt.reworkTask(
			"boss",
			taskId,
			`Second segment: ${taskId} B`,
		);
		expect(
			talkA.ok && talkB.ok,
			`Both talks within the window must succeed: ${JSON.stringify([talkA.ok, talkB.ok])}`,
		).toBeTruthy();
		expect(
			observations.inserts.length,
			`No insert is allowed within the window: ${JSON.stringify(observations.inserts)}`,
		).toBe(0);
		const body = expectDefined(
			pendingEntry.reworkPrompt,
			"Precondition: body must exist",
		);
		expect(
			body.split("First segment").length - 1 === 1 &&
				body.split("Second segment").length - 1 === 1,
			`both body segments must be present exactly once (accumulate rather than overwrite): ${body}`,
		).toBeTruthy();
		// The round after the window starts once ready: this round reads the body exactly once.
		pendingEntry.dirReady = true;
		observations.prompts.length = 0;
		await rt.tasks.queueTask(
			taskId,
			queuedTaskOf(pendingEntry),
			reportFile(fixture.paths, taskId),
		);
		await rt.settlePending(8000);
		const carriers = observations.prompts.filter(
			(item) =>
				item.text.includes("First segment") || item.text.includes("get_task"),
		);
		expect(
			carriers.length,
			`Merged body must be delivered only once: ${JSON.stringify(observations.prompts.length)}`,
		).toBe(1);
		const row14 = readTaskLedger(fixture.paths).get(taskId);
		expect(
			expectDefined(
				carriers[0],
				"Precondition: carriers[0] must exist",
			).text.split("First segment").length -
				1 ===
				1 &&
				!expectDefined(
					carriers[0],
					"Precondition: carriers[0] must exist",
				).text.includes("B"),
			`Early section follows the prompt once, latest section not re-pasted: ${JSON.stringify(expectDefined(carriers[0], "precondition: carriers[0] must exist").text)}`,
		).toBeTruthy();
		expect(
			reworkPromptReaches(
				expectDefined(carriers[0], "Precondition: carriers[0] must exist").text,
				row14,
				"B",
			),
			`Latest section must be carried by ledger: ${JSON.stringify(row14?.lastReworkText)}`,
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
// ---------------------------------------------------------------- E15-E16. window crash recovery + the R5 window (Zhou Ning's real-barrier findings)

it("task-ledger-persist/E15(crash recovery)-In-window body must land in run.reworkPrompt: pending recovered by new runtime carries it, read exactly once at compose", async () => {
	const fixture = freshGitProject("ledger-window-recover");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-window-recover",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDirs(rt);
	try {
		// `worktreeOf` loads the record from disk: a real isolated task must create the worktree, or `liveWorktree` will not accept it and R4 never enters the candidate set.
		const created = await rt.createTask(
			"w1",
			"body of window crash recovery",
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
			sessionId: "sess-window-recover",
			sender: "boss",
			generation: 1,
			acceptedAt: 1700000000000,
			started: {
				at: 1700000001000,
				worktree: {
					path: expectDefined(wtRec, "Precondition: wtRec must exist").path,
					createdAt: wtRec.createdAt,
				},
			},
			reworkPrompt: "[talk from boss]\nold instruction",
			// Must be the current report's stat: otherwise `isTaskReportSettled` judges this round settled and `readTasks` filters it out right after restart.
			priorReportKey: journal.reportStatKey(reportFile(fixture.paths, taskId, "w1")),
		};
		expectDefined(row, "Precondition: row must exist").state = "active";
		expectDefined(row, "Precondition: row must exist").reportedDone = false;
		expectDefined(row, "Precondition: row must exist").generation = 1;
		row.run = JSON.parse(JSON.stringify(seededRun));
		writeTaskLedger(fixture.paths, ledger);
		rt.tasks.reloadAssignedTasks();
		// Window: `prepareTaskWorkspace` has already set `started`, the directory is not ready yet (no `dirReady`).
		const pendingEntry = liveRoundPending(taskId, wtRec, {
			generation: 1,
			prompt: seededRun.reworkPrompt,
		});
		rt.pending.set(taskId, pendingEntry);
		// The round and delivery of the task-creating call are also inside this observation layer; delivery assertions only look at this one window occurrence.
		observations.inserts.length = 0;
		observations.prompts.length = 0;
		const text = `Body in the window: ${taskId} must be persisted before the crash`;
		const talk = await rt.reworkTask("boss", taskId, text);
		expect(
			talk.ok,
			`The append within the window must succeed: ${JSON.stringify(talk)}`,
		).toBeTruthy();
		// (1) It must be written into run.reworkPrompt inside the lock (the only on-disk carrier before a crash).
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(
			after?.run?.reworkPrompt?.includes(
				"must be persisted before the crash",
			) && after?.run?.reworkPrompt?.includes("old instruction"),
			`Within the window the body must accumulate into run.reworkPrompt: ${JSON.stringify(after?.run?.reworkPrompt)}`,
		).toBeTruthy();
		// (2) Other credentials stay byte-identical: live rounds rely on them to recover.
		expect(
			JSON.stringify(after?.run?.started),
			`Window persistence may only touch reworkPrompt: started must remain as-is: ${JSON.stringify(after?.run?.started)}`,
		).toBe(JSON.stringify(seededRun.started));
		expect(
			after?.run?.generation === seededRun.generation &&
				after?.run?.acceptedAt === seededRun.acceptedAt &&
				after?.run?.sender === seededRun.sender &&
				after?.run?.priorReportKey === seededRun.priorReportKey,
			`generation/acceptedAt/sender/priorReportKey must be unchanged: ${JSON.stringify({ ...after?.run, reworkPrompt: undefined, started: undefined })}`,
		).toBeTruthy();
		// (3) No delivery during the window.
		expect(
			observations.inserts.length === 0 && observations.prompts.length === 0,
			`No delivery is allowed within the window: ${JSON.stringify(observations.inserts.map((i) => i.dir))}`,
		).toBeTruthy();
		await rt.stopAndWait();
		rt.stop();
		// (4) A new process (simulating a crash before compose): the pending restored from run by `readTasks` must carry this body.
		const restored = journal
			.readTasks(fixture.paths)
			.find((item) => item.taskId === taskId);
		expect(
			restored?.reworkPrompt?.includes("must be persisted before the crash") &&
				restored?.reworkPrompt?.includes("old instruction"),
			`Restored pending must carry this body: ${JSON.stringify(restored?.reworkPrompt)}`,
		).toBeTruthy();
		// (5) In the prompt that round composes, exactly once.
		const rt2 = runtimeInternals(
			new StewardRuntime({
				cwd: fixture.dir,
				sessionId: "sess-window-recover",
				deliverToBoss: () => {},
			}),
		);
		stubPool(rt2);
		const observed2 = observeDirs(rt2);
		try {
			rt2.tasks.reloadAssignedTasks();
			const restoredPending = {
				...restored,
				cancellation: new AbortController(),
				resuming: true,
			};
			await rt2.tasks.queueTask(
				taskId,
				looseQueuedTask<QueuedTask>(restoredPending),
				reportFile(fixture.paths, taskId, "w1"),
			);
			await rt2.settlePending(8000);
			const carriers = observed2.prompts;
			expect(
				carriers.length,
				`After restore that round must be read exactly once: ${JSON.stringify(observed2.prompts.map((p) => p.text.slice(0, 60)))}`,
			).toBe(1);
			expect(
				reworkPromptReaches(
					expectDefined(carriers[0], "Precondition: carriers[0] must exist")
						.text,
					readTaskLedger(fixture.paths).get(taskId),
					"must be persisted before the crash",
				),
				`After restore start prompt must point to latest contract and not re-paste old body: ${JSON.stringify(expectDefined(carriers[0], "precondition: carriers[0] must exist").text)}`,
			).toBeTruthy();
		} finally {
			await rt2.stopAndWait();
			rt2.stop();
		}
	} finally {
		await rt.stopAndWait().catch(() => {});
		rt.stop();
	}
});
