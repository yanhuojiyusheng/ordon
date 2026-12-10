/**
 * Domain B (`task-ledger-persist`): rework enqueueing, tail merging and isolated-directory switching.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim. Shared fixtures live in `_ledger-fixture.ts`,
 * cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import { expect, it } from "vitest";
import { reportFile } from "../../src/project/paths.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import {
	buildTeam,
	doneOutcome,
	expectDefined,
	freshGitProject,
	holdLockElsewhere,
	ledgerBytes,
	observeDelivery,
	runtimeInternals,
	sameBytes,
	seedLedger,
	stubPool,
} from "./_ledger-fixture.ts";

it("task-ledger-persist/D9-In-place append (R5): member already running in that worktree, even if ledger occupied by another process must ok:true and deliver", async () => {
	const fixture = freshGitProject("ledger-isolate-inplace-talk");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-isolate-inplace-talk",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	const started = Promise.withResolvers();
	const holdTurn = Promise.withResolvers();
	let dirDuringTalk;
	const realRunTask = rt.pool.runTask;
	rt.pool.runTask = async (name, prompt) => {
		started.resolve();
		await holdTurn.promise;
		return realRunTask.call(rt.pool, name, prompt);
	};
	try {
		const created = await rt.createTask(
			"w1",
			"Isolated order in-place append",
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
		).toBe(expectDefined(wtRec, "Precondition: wtRec must exist").path);
		let mutateCalls = 0;
		const realMutate = rt.tasks.mutateAssignedTasks.bind(rt.tasks);
		rt.tasks.mutateAssignedTasks = (fn, opts) => {
			mutateCalls += 1;
			return realMutate(fn, opts);
		};
		const before = ledgerBytes(fixture.paths);
		observations.inserts.length = 0;
		const lock = await holdLockElsewhere(fixture.paths);
		expect(
			lock.ok,
			"Precondition: the child process must actually hold the project lock",
		).toBeTruthy();
		try {
			const talk = await rt.reworkTask(
				"boss",
				taskId,
				`Append ${taskId}: also add the log while you're at it`,
			);
			dirDuringTalk = rt.pool.memberDir("w1");
			expect(
				talk.ok,
				`In-place append does not write base transaction, must succeed even when lock busy: ${JSON.stringify(talk)}`,
			).toBeTruthy();
			// After delivery R5 makes exactly one single-transaction attempt at "rewriting the rework body": the foreign lock is still held, so that attempt can only fail,
			// and its failure must never roll back the delivery (that would mean a busy unrelated lock rejects the latest instruction of a member already running): mutateCalls stays 1.
			expect(
				mutateCalls,
				`In-place append allows only one best-effort write that does not block delivery: mutateCalls=${mutateCalls}`,
			).toBe(1);
			expect(
				observations.inserts.length === 1 &&
					expectDefined(
						observations.inserts[0],
						"Precondition: observations.inserts[0] must exist",
					).name === "w1",
				`In-place append must deliver one entry immediately: ${JSON.stringify(observations.inserts.map((i) => i.name))}`,
			).toBeTruthy();
			expect(
				expectDefined(
					observations.inserts[0],
					"Precondition: observations.inserts[0] must exist",
				).text.includes("also add the log while you're at it"),
				`Delivery body must be this append: ${expectDefined(observations.inserts[0], "precondition: observations.inserts[0] must exist").text}`,
			).toBeTruthy();
			expect(
				sameBytes(before, ledgerBytes(fixture.paths)),
				"In-place append must not change ledger bytes",
			).toBeTruthy();
			expect(
				dirDuringTalk,
				`Member should still be in that worktree during delivery: ${dirDuringTalk}`,
			).toBe(wtRec.path);
			// The delivery must not be dragged down by a busy lock, but the caller must see "delivered, rewrite not recorded (lock busy)".
			expect(
				talk.message.includes("body delivered") &&
					talk.message.includes("ledger write-back was not registered") &&
					talk.message.includes("holds the project lock"),
				`supplementary write failure must be reflected in the receipt when lock is busy: ${talk.message}`,
			).toBeTruthy();
		} finally {
			await lock.release();
		}
		holdTurn.resolve();
		await rt.settlePending(5000);
	} finally {
		holdTurn.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/D10-Pending start rework append (R2/R2b): R2 truly activates and refreshes run, R2b only flips state, neither re-enqueues", async () => {
	const fixture = freshProject("ledger-rework-merge");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-rework-merge",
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
	const withRunId = "t-20261203170000-merge-run";
	const noRunId = "t-20261203170000-merge-norun";
	const baseRow = (taskId: string) => ({
		taskId,
		target: "w1",
		assigner: "boss",
		assignerLabel: "boss",
		text: `Body for ${taskId}`,
		state: "pending_review",
		reportedDone: false,
		reportPath: reportFile(fixture.paths, taskId),
		createdAt: Date.now(),
		generation: 1,
	});
	seedLedger(fixture.paths, [
		{
			...baseRow(withRunId),
			run: {
				sessionId: "sess-rework-merge",
				sender: "boss",
				generation: 1,
				acceptedAt: 1700000000000,
				reworkPrompt: "[talk from boss]\nfirst rework",
			},
		},
		baseRow(noRunId),
	]);
	rt.tasks.reloadAssignedTasks();
	const withRunPending = {
		taskId: withRunId,
		target: "w1",
		assigner: "boss",
		text: "Body",
		cancellation: new AbortController(),
		reworkPrompt: "[talk from boss]\nfirst rework",
	};
	const noRunPending = {
		taskId: noRunId,
		target: "w1",
		assigner: "boss",
		text: "Body",
		cancellation: new AbortController(),
	};
	rt.pending.set(withRunId, withRunPending);
	rt.pending.set(noRunId, noRunPending);
	// Both pending entries already sit on independent turns (`taskPromises` has a chain) so the delivery mode is `defer`: pending bodies deliver it, nothing is inserted again.
	rt.taskPromises.set(withRunId, Promise.resolve());
	rt.taskPromises.set(noRunId, Promise.resolve());
	try {
		// R2: the row has run => merge the body into the run snapshot only.
		const talkR2 = await rt.reworkTask(
			"boss",
			withRunId,
			`append another line: ${withRunId} add assertions`,
		);
		expect(
			talkR2.ok,
			`R2 append must succeed: ${JSON.stringify(talkR2)}`,
		).toBeTruthy();
		const r2Row = readTaskLedger(fixture.paths).get(withRunId);
		expect(
			r2Row?.run?.reworkPrompt?.includes("add assertions") &&
				r2Row?.run?.reworkPrompt?.includes("first rework"),
			`R2 must merge new body into run.reworkPrompt: ${JSON.stringify(r2Row?.run?.reworkPrompt)}`,
		).toBeTruthy();
		expect(
			r2Row?.state === "active" && r2Row?.reportedDone === false,
			`R2 must truly activate (otherwise members finishing will be treated as already reported and the whole round won't settle): ${JSON.stringify(r2Row)}`,
		).toBeTruthy();
		expect(
			rt.pending.get(withRunId) === withRunPending &&
				withRunPending.reworkPrompt.includes("add assertions"),
			`R2 must write back in-memory pending.reworkPrompt: ${withRunPending.reworkPrompt}`,
		).toBeTruthy();
		// The same request resubmitted by a retry on a pending row about to start: keep exactly one copy, never append twice.
		const r2Retry = await rt.reworkTask(
			"boss",
			withRunId,
			`append another line: ${withRunId} add assertions`,
		);
		expect(
			r2Retry.ok,
			`R2 retry must succeed: ${JSON.stringify(r2Retry)}`,
		).toBeTruthy();
		const r2RetryRow = readTaskLedger(fixture.paths).get(withRunId);
		expect(
			withRunPending.reworkPrompt.split(
				`append another line: ${withRunId} add assertions`,
			).length - 1,
			`R2 retry must not append the same body twice: ${withRunPending.reworkPrompt}`,
		).toBe(1);
		expect(
			expectDefined(
				expectDefined(r2RetryRow, "Precondition: r2RetryRow must exist").run
					?.reworkPrompt,
				"Precondition: run.reworkPrompt must exist",
			).split(`append another line: ${withRunId} add assertions`).length - 1,
			`R2 retry must not write the same body twice into run: ${JSON.stringify(r2RetryRow?.run?.reworkPrompt)}`,
		).toBe(1);
		// R2b: the row has no run => flip the state only, create no run and enqueue nothing.
		const talkR2b = await rt.reworkTask(
			"boss",
			noRunId,
			`append another line: ${noRunId} add assertions`,
		);
		expect(
			talkR2b.ok,
			`R2b append must succeed: ${JSON.stringify(talkR2b)}`,
		).toBeTruthy();
		const r2bRow = readTaskLedger(fixture.paths).get(noRunId);
		expect(
			r2bRow?.state === "active" && r2bRow?.reportedDone === false,
			`R2b must flip back to active: ${JSON.stringify(r2bRow)}`,
		).toBeTruthy();
		expect(
			r2bRow?.run,
			`R2b must not fabricate a run: ${JSON.stringify(r2bRow?.run)}`,
		).toBe(undefined);
		expect(
			expectDefined(
				rt.pending.get(noRunId),
				"Precondition: pending must exist",
			).reworkPrompt?.includes("add assertions"),
			`R2b must write body back to in-memory pending: ${expectDefined(rt.pending.get(noRunId), "precondition: pending must exist").reworkPrompt}`,
		).toBeTruthy();
		expect(runs, `Neither R2 nor R2b may start a new round: runs=${runs}`).toBe(
			0,
		);
		expect(
			observations.inserts.length,
			`A pending with an existing driver is delivered only via pending.reworkPrompt and must not be inserted again (otherwise the same body is delivered twice): ${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBe(0);
	} finally {
		rt.taskPromises.delete(withRunId);
		rt.taskPromises.delete(noRunId);
		await rt.stopAndWait();
		rt.stop();
	}
});
