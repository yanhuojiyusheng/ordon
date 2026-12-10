/**
 * Domain B (`task-ledger-persist`): window races: dual foregrounds, reactivation and takeover.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim. Shared fixtures live in `_ledger-fixture.ts`,
 * cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import { existsSync } from "node:fs";
import { expect, it } from "vitest";
import { reportFile } from "../../src/project/paths.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { QueuedTask } from "../../src/workflow/runtime-types.ts";
import {
	readTaskLedger,
	writeTaskLedger,
} from "../../src/workflow/task-store.ts";
import type { ObservedInsert } from "./_ledger-fixture.ts";
import {
	appendLedger,
	buildTeam,
	doneOutcome,
	expectDefined,
	freshGitProject,
	looseQueuedTask,
	observeDirs,
	runtimeInternals,
	stubPool,
} from "./_ledger-fixture.ts";

it("task-ledger-persist/E25-Isolated live pending (not started, no taskPromise, member already in that directory): must append inside lock then truly enqueue, never drive with main directory insert", async () => {
	const fixture = freshGitProject("ledger-isolated-live-no-promise");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-isolated-live",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDirs(rt);
	const roundGate = Promise.withResolvers();
	const text = "Append body for isolated active pending";
	try {
		const created = await rt.createTask(
			"w1",
			"Isolated active order",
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
		expectDefined(row, "Precondition: row must exist").reportedDone = false;
		row.run = {
			sessionId: "sess-isolated-live",
			sender: "boss",
			generation: 1,
			acceptedAt: 1700000000000,
			reworkWorktree: wtRec,
		};
		writeTaskLedger(fixture.paths, ledger);
		rt.tasks.reloadAssignedTasks();
		rt.pending.delete(taskId);
		rt.pending.set(taskId, {
			taskId,
			target: "w1",
			assigner: "boss",
			text: "Isolated active order",
			generation: 1,
			cancellation: new AbortController(),
			reworkWorktree: wtRec,
		});
		rt.pool.memberDir = () => wtRec.path;
		rt.pool.runTask = async () => {
			await roundGate.promise;
			return doneOutcome("Done");
		};
		observations.inserts.length = 0;
		observations.prompts.length = 0;
		const talk = await rt.reworkTask(
			"boss",
			taskId,
			`append another line: ${taskId} ${text}`,
		);
		expect(
			talk.ok,
			`isolated live pending append must succeed: ${JSON.stringify(talk)}`,
		).toBeTruthy();
		const recorded = readTaskLedger(fixture.paths).get(taskId);
		expect(
			recorded?.run?.reworkPrompt?.includes(text),
			`isolated live pending body must land on run.reworkPrompt (otherwise lost on restart): ${JSON.stringify(recorded?.run?.reworkPrompt)}`,
		).toBe(true);
		expect(
			observations.inserts.length,
			`isolated live pending must not be driven by main-directory insert (body would go to the wrong directory): ${JSON.stringify(observations.inserts)}`,
		).toBe(0);
		expect(
			rt.taskPromises.has(taskId),
			"Append to isolated active pending must truly enqueue once (synchronously build driver chain)",
		).toBeTruthy();
		// Simulate a restart: the new runtime restores from the ledger only, and the body must still be on run.reworkPrompt.
		const reborn = runtimeInternals(
			new StewardRuntime({
				cwd: fixture.dir,
				sessionId: "sess-isolated-live-reborn",
				deliverToBoss: () => {},
			}),
		);
		try {
			expect(
				reborn.assignedTasks.get(taskId)?.run?.reworkPrompt?.includes(text),
				`body must still be in the ledger after restart: ${JSON.stringify(reborn.assignedTasks.get(taskId)?.run?.reworkPrompt)}`,
			).toBe(true);
		} finally {
			reborn.stop();
		}
	} finally {
		roundGate.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E24c-Before start (before prepare side effects) discovers on-disk reassignment: on-disk run unchanged field by field, zero writer, zero runTask, exactly one warning", async () => {
	const fixture = freshGitProject("ledger-prepare-reassign");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-prepare-reassign",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const warnings: string[] = [];
	rt.options.onWarning = (message) => warnings.push(message);
	const observations = observeDirs(rt);
	const taskId = "t-20261203180000-prepare-reassign";
	const reworkText = "[talk from boss]\nreject: please keep revising";
	try {
		appendLedger(fixture.paths, [
			{
				taskId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "Order reassigned after queuing",
				state: "active",
				reportPath: reportFile(fixture.paths, taskId),
				createdAt: 5,
				reportedDone: false,
				run: {
					sessionId: "sess-prepare-reassign",
					sender: "boss",
					generation: 1,
					acceptedAt: 5,
				},
			},
		]);
		rt.tasks.reloadAssignedTasks();
		// Another foreground reassigns inside the lock while this process has not started the round yet, replacing run with its own snapshot.
		const ledger = readTaskLedger(fixture.paths);
		const row = expectDefined(
			ledger.get(taskId),
			"Precondition: row must exist",
		);
		expectDefined(row, "Precondition: row must exist").target = "w2";
		expectDefined(row, "Precondition: row must exist").assigner = "m_fix";
		row.run = {
			sessionId: "sess-other",
			sender: "boss",
			generation: 1,
			acceptedAt: 6,
			started: { at: 7 },
		};
		writeTaskLedger(fixture.paths, ledger);
		const reassigned = JSON.stringify(
			readTaskLedger(fixture.paths).get(taskId),
		);
		const writersBefore = rt.worktrees.writers.size;
		const boundBefore = rt.worktrees.isBound("w1");
		warnings.length = 0;
		observations.prompts.length = 0;
		await rt.tasks.queueTask(
			taskId,
			looseQueuedTask<QueuedTask>({
				taskId,
				target: "w1",
				assigner: "boss",
				text: "Order reassigned after queuing",
				generation: rt.team.members.w1?.generation ?? 1,
				cancellation: new AbortController(),
				reworkPrompt: reworkText,
			}),
			reportFile(fixture.paths, taskId),
		);
		await rt.settlePending(8000);
		const finalRow = readTaskLedger(fixture.paths).get(taskId);
		expect(
			JSON.stringify(finalRow),
			`This row must equal field-by-field the version written by another host: ${reassigned} vs ${JSON.stringify(finalRow)}`,
		).toBe(reassigned);
		expect(
			rt.worktrees.writers.size,
			`must not occupy a writer slot: ${rt.worktrees.writers.size}`,
		).toBe(writersBefore);
		expect(rt.worktrees.isBound("w1"), "Must not create a new worktree").toBe(
			boundBefore,
		);
		expect(
			observations.prompts.filter((item) =>
				item.text?.includes("Rejected: please keep revising"),
			).length,
			`Legacy members must never start: ${JSON.stringify(observations.prompts.map((item) => item.text?.slice(0, 40)))}`,
		).toBe(0);
		expect(
			warnings.length,
			`Must have exactly one warning: ${JSON.stringify(warnings)}`,
		).toBe(1);
		expect(
			expectDefined(
				warnings[0],
				"Precondition: warnings[0] must exist",
			).includes(taskId) &&
				expectDefined(
					warnings[0],
					"Precondition: warnings[0] must exist",
				).includes("reassigned"),
			`The warning must include the id and reason: ${warnings[0]}`,
		).toBeTruthy();
	} finally {
		rt.stop();
	}
});
it("task-ledger-persist/E24d-Reassigned after runTask enters: old round settles with zero writes, no report, no receipt, exactly one warning", async () => {
	const fixture = freshGitProject("ledger-round-reassign");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-round-reassign",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const warnings: string[] = [];
	rt.options.onWarning = (message) => warnings.push(message);
	const inserts: ObservedInsert[] = [];
	rt.pool.insert = async (name, text) => {
		inserts.push({ name, text });
		return "";
	};
	const taskId = "t-20261203180000-round-reassign";
	const reportPath = reportFile(fixture.paths, taskId);
	let releaseRound;
	try {
		appendLedger(fixture.paths, [
			{
				taskId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "A task reassigned after it started running",
				state: "active",
				reportPath,
				createdAt: 13,
				reportedDone: false,
				run: {
					sessionId: "sess-round-reassign",
					sender: "boss",
					generation: 1,
					acceptedAt: 13,
				},
			},
		]);
		rt.tasks.reloadAssignedTasks();
		const roundEntered = Promise.withResolvers();
		const holdRound = Promise.withResolvers();
		releaseRound = () => holdRound.resolve();
		rt.pool.runTask = async () => {
			roundEntered.resolve();
			await holdRound.promise;
			return doneOutcome("Output body of the old round");
		};
		void rt.tasks.queueTask(
			taskId,
			looseQueuedTask<QueuedTask>({
				taskId,
				target: "w1",
				assigner: "boss",
				text: "A task reassigned after it started running",
				generation: rt.team.members.w1?.generation ?? 1,
				cancellation: new AbortController(),
				reworkPrompt: "[talk from boss]\nreject: reassigned after starting",
			}),
			reportPath,
		);
		await roundEntered.promise;
		// Delivery already happened (`runTask` is running): another foreground reassigns inside the lock right now and flips the state back to awaiting review.
		const ledger = readTaskLedger(fixture.paths);
		const row = expectDefined(
			ledger.get(taskId),
			"Precondition: row must exist",
		);
		expectDefined(row, "Precondition: row must exist").target = "w2";
		expectDefined(row, "Precondition: row must exist").assigner = "m_fix";
		expectDefined(row, "Precondition: row must exist").state = "pending_review";
		row.run = {
			sessionId: "sess-other",
			sender: "boss",
			generation: 1,
			acceptedAt: 14,
			started: { at: 15 },
		};
		writeTaskLedger(fixture.paths, ledger);
		const reassigned = JSON.stringify(
			readTaskLedger(fixture.paths).get(taskId),
		);
		warnings.length = 0;
		releaseRound();
		await rt.settlePending(8000);
		const finalRow = readTaskLedger(fixture.paths).get(taskId);
		expect(
			JSON.stringify(finalRow),
			`Legacy round settle must be zero-write (no status push / no lastReportText write / no clearing others' run): ${reassigned} vs ${JSON.stringify(finalRow)}`,
		).toBe(reassigned);
		expect(
			!existsSync(reportPath),
			"Settling an old round must not write a report",
		).toBeTruthy();
		expect(
			inserts.filter((item) => item.text?.includes("[reply from")).length,
			`must not resend receipts: ${JSON.stringify(inserts.map((item) => item.text?.slice(0, 30)))}`,
		).toBe(0);
		expect(
			warnings.length,
			`Must have exactly one warning: ${JSON.stringify(warnings)}`,
		).toBe(1);
		expect(
			expectDefined(
				warnings[0],
				"Precondition: warnings[0] must exist",
			).includes(taskId),
			`The warning must include the task id: ${warnings[0]}`,
		).toBeTruthy();
	} finally {
		releaseRound?.();
		rt.stop();
	}
});
it("task-ledger-persist/E29-First runTask throws, before retry discovers reassigned: second time must never deliver old body", async () => {
	const fixture = freshGitProject("ledger-retry-reassign");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-retry-reassign",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const warnings: string[] = [];
	rt.options.onWarning = (message) => warnings.push(message);
	const taskId = "t-20261203180000-retry-reassign";
	const reportPath = reportFile(fixture.paths, taskId);
	try {
		appendLedger(fixture.paths, [
			{
				taskId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "Order reassigned after first round throws",
				state: "active",
				reportPath,
				createdAt: 16,
				reportedDone: false,
				run: {
					sessionId: "sess-retry-reassign",
					sender: "boss",
					generation: 1,
					acceptedAt: 16,
				},
			},
		]);
		rt.tasks.reloadAssignedTasks();
		let attempts = 0;
		rt.pool.runTask = async () => {
			attempts += 1;
			// First round: throw first, then reassign the ledger from the catch; the authoritative read before the retry must see that result.
			if (attempts === 1) {
				const ledger = readTaskLedger(fixture.paths);
				const row = expectDefined(
					ledger.get(taskId),
					"Precondition: row must exist",
				);
				expectDefined(row, "Precondition: row must exist").target = "w2";
				row.run = {
					sessionId: "sess-other",
					sender: "boss",
					generation: 1,
					acceptedAt: 17,
					started: { at: 18 },
				};
				writeTaskLedger(fixture.paths, ledger);
				throw new Error("First round failure");
			}
			return doneOutcome("The second round that should not happen");
		};
		void rt.tasks.queueTask(
			taskId,
			looseQueuedTask<QueuedTask>({
				taskId,
				target: "w1",
				assigner: "boss",
				text: "Order reassigned after first round throws",
				generation: rt.team.members.w1?.generation ?? 1,
				cancellation: new AbortController(),
				reworkPrompt: "[talk from boss]\nreject: first round threw",
			}),
			reportPath,
		);
		await rt.settlePending(8000);
		expect(
			attempts,
			`reassigned before retry after first-round throw, must not deliver again: attempts=${attempts}`,
		).toBe(1);
		const finalRow = readTaskLedger(fixture.paths).get(taskId);
		expect(
			finalRow?.target,
			`On disk, w2 written by another instance must be preserved: ${finalRow?.target}`,
		).toBe("w2");
		expect(
			finalRow?.run?.started?.at,
			`Another host's run snapshot must be field-by-field unchanged: ${JSON.stringify(finalRow?.run)}`,
		).toBe(18);
		expect(
			!existsSync(reportPath),
			"No report may be written this round",
		).toBeTruthy();
		expect(
			warnings.length,
			`Must have exactly one warning: ${JSON.stringify(warnings)}`,
		).toBe(1);
		expect(
			expectDefined(
				warnings[0],
				"Precondition: warnings[0] must exist",
			).includes(taskId) &&
				expectDefined(
					warnings[0],
					"Precondition: warnings[0] must exist",
				).includes("reassigned"),
			`The warning must include the id and reason: ${warnings[0]}`,
		).toBeTruthy();
		expect(
			attempts,
			"Precondition: the first round must have actually delivered once",
		).toBeGreaterThanOrEqual(1);
	} finally {
		rt.stop();
	}
});
