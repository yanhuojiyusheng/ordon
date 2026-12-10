/**
 * Domain B (`task-ledger-persist`): reworks merged into the batch-insert message.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim. Shared fixtures live in `_ledger-fixture.ts`,
 * cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import { expect, it } from "vitest";
import { reportFile } from "../../src/project/paths.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import {
	readTaskLedger,
	writeTaskLedger,
} from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import {
	buildTeam,
	doneOutcome,
	expectDefined,
	freshGitProject,
	observeDelivery,
	reworkPromptReaches,
	runtimeInternals,
	seedLedger,
	stubPool,
	tasksInternals,
} from "./_ledger-fixture.ts";

it("task-ledger-persist/E5(R2)-Already queued pending (taskPromises driven) append again: only merge body no insert, ledger truly activates", async () => {
	const fixture = freshProject("ledger-r2-driven");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r2-driven",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	const sleep = (ms: number) =>
		new Promise((resolve) => setTimeout(resolve, ms));
	const waitFor = async (predicate: () => boolean, label: string) => {
		for (let i = 0; i < 400; i += 1) {
			if (predicate()) return;
			await sleep(10);
		}
		expect(false, label).toBeTruthy();
	};
	let runs = 0;
	const gate = Promise.withResolvers();
	rt.pool.runTask = async () => {
		runs += 1;
		await gate.promise;
		return doneOutcome("Long task completed");
	};
	const taskId = "t-20261203180000-r2-driven";
	try {
		// First occupy the member queue with one long task: only then does the following rework pending stop at "chained (taskPromises holds it) but not started yet".
		// Order matters: `insert`'s `hasPausedTask` treats ledger rows still awaiting acceptance without a report yet as "a paused task", so the task must be created before the seed lands or it gets blocked.
		await rt.createTask("w1", "Long task occupying the queue");
		await waitFor(
			() => runs === 1,
			"Precondition: the placeholder long task must have already started running",
		);
	} catch (error) {
		gate.resolve();
		await rt.stopAndWait();
		rt.stop();
		throw error;
	}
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
				sessionId: "sess-r2-driven",
				sender: "boss",
				generation: 1,
				acceptedAt: 1700000000000,
				reworkPrompt: "[talk from boss]\nfirst rework",
			},
		},
	]);
	rt.tasks.reloadAssignedTasks();
	try {
		const pendingEntry = {
			taskId,
			target: "w1",
			assigner: "boss",
			text: "Body",
			cancellation: new AbortController(),
			reworkPrompt: "[talk from boss]\nfirst rework",
		};
		const notQueued = tasksInternals(rt.tasks).startRework(
			taskId,
			{
				pending: pendingEntry,
				prompt: pendingEntry.reworkPrompt,
				merge: false,
				reportPath: reportFile(fixture.paths, taskId),
			},
			reportFile(fixture.paths, taskId),
		);
		expect(
			notQueued,
			`Precondition: rework pending must actually be enqueued: ${notQueued}`,
		).toBe(undefined);
		expect(
			rt.taskPromises.has(taskId),
			"Precondition: after enqueue, taskPromises must contain this chain (driver)",
		).toBeTruthy();
		expect(
			rt.pending.get(taskId)?.started,
			"Precondition: blocked by a long task, this pending has not started yet",
		).toBe(undefined);
		const runsBefore = runs;
		observations.inserts.length = 0;
		const talk = await rt.reworkTask(
			"boss",
			taskId,
			`append another line: ${taskId} add assertions`,
		);
		expect(
			talk.ok,
			`R2 append must succeed: ${JSON.stringify(talk)}`,
		).toBeTruthy();
		const row = expectDefined(
			readTaskLedger(fixture.paths).get(taskId),
			"Precondition: row must exist",
		);
		expect(
			row?.state === "active" && row?.reportedDone === false,
			`R2 must flip ledger back to active/reportedDone=false (otherwise settlement goes through alreadyReportedDone): ${JSON.stringify(row)}`,
		).toBeTruthy();
		expect(
			row?.run?.reworkPrompt?.includes("add assertions") &&
				row?.run?.reworkPrompt?.includes("first rework"),
			`R2's run body must contain both old and new body: ${JSON.stringify(row?.run?.reworkPrompt)}`,
		).toBeTruthy();
		expect(
			rt.pending.get(taskId) === pendingEntry &&
				pendingEntry.reworkPrompt.includes("add assertions"),
			`R2 must write back in-memory pending.reworkPrompt: ${pendingEntry.reworkPrompt}`,
		).toBeTruthy();
		expect(
			observations.inserts.length,
			`An already queued pending must not be inserted again (would deliver the same body twice): ${JSON.stringify(observations.inserts.map((item) => item.name))}`,
		).toBe(0);
		expect(
			runs,
			`An already queued pending must not start another round: runs=${runs} (before=${runsBefore})`,
		).toBe(runsBefore);
	} finally {
		gate.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E6(R2)-Pending without driver must truly enqueue (schedule): run records worktree, that round's prompt carries new body, no insert", async () => {
	const fixture = freshGitProject("ledger-r2-defer");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-r2-defer",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	const prompts: Array<{ text: string }> = [];
	let runs = 0;
	// The rework round is wedged at the gate: reading the ledger after it starts but before it wraps up is the only way to see the `run` snapshot.
	const runGate = Promise.withResolvers();
	rt.pool.runTask = async (_name, text) => {
		runs += 1;
		prompts.push({ text });
		if (runs > 1) await runGate.promise;
		return doneOutcome("Done");
	};
	try {
		const created = await rt.createTask(
			"w1",
			"Did not drive pending append",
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
		expectDefined(row, "Precondition: row must exist").state = "pending_review";
		expectDefined(row, "Precondition: row must exist").reportedDone = true;
		row.run = {
			sessionId: "sess-r2-defer",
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
			generation: 1,
			cancellation: new AbortController(),
			reworkPrompt: "[talk from boss]\nfirst rework",
			reworkWorktree: wtRec,
		};
		rt.pending.set(taskId, pendingEntry);
		const runsBefore = runs;
		observations.inserts.length = 0;
		prompts.length = 0;
		const talk = await rt.reworkTask(
			"boss",
			taskId,
			`append another line: ${taskId} add assertions`,
		);
		expect(
			talk.ok,
			`Undriven pending must actually enqueue, ok:true: ${JSON.stringify(talk)}`,
		).toBeTruthy();
		// Nobody drives it, so `schedule` applies: this round must enqueue itself into pending and run, or the body is silently lost.
		for (let i = 0; i < 400 && runs === runsBefore; i += 1)
			await new Promise((resolve) => setTimeout(resolve, 10));
		expect(
			observations.inserts.length,
			`schedule must not insert again (enqueueing already delivers the body): ${observations.inserts.length}`,
		).toBe(0);
		expect(
			runs,
			`Undriven pending must be enqueued and run exactly once: runs=${runs} (before=${runsBefore})`,
		).toBe(runsBefore + 1);
		expect(
			prompts.length === 1 &&
				reworkPromptReaches(
					expectDefined(prompts[0], "Precondition: prompts[0] must exist").text,
					readTaskLedger(fixture.paths).get(taskId),
					"add assertions",
				),
			`Start prompt must point to the latest contract and the new body must not be lost (exactly one of prompt or ledger): ${JSON.stringify(prompts.map((item) => item.text))}`,
		).toBeTruthy();
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(
			after?.run?.reworkPrompt?.includes("add assertions") &&
				after?.run?.reworkPrompt?.includes("first rework"),
			`When that round starts, ledger run must be the merged body: ${JSON.stringify(after?.run?.reworkPrompt)}`,
		).toBeTruthy();
		expect(
			after?.run?.reworkWorktree?.path,
			`When that round starts, ledger run must record the worktree bound by pending: ${JSON.stringify(after?.run?.reworkWorktree)}`,
		).toBe(wtRec.path);
		expect(
			pendingEntry.reworkPrompt.includes("add assertions"),
			`Body must be merged into in-memory pending to be read by that round: ${pendingEntry.reworkPrompt}`,
		).toBeTruthy();
		expect(
			after?.state === "active" && after?.reportedDone === false,
			`R2 must truly activate: ${JSON.stringify(after)}`,
		).toBeTruthy();
	} finally {
		runGate.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
