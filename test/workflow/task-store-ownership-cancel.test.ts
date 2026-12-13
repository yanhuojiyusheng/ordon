/**
 * Domain B (`task-ledger-persist`): ownership checks, cancellation and cross-level receipts.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim.
 * Shared fixtures live in `_ledger-fixture.ts`, cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { expect, it } from "vitest";
import { reportFile } from "../../src/project/paths.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { QueuedTask } from "../../src/workflow/runtime-types.ts";
import {
	readTaskLedger,
	writeTaskLedger,
} from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import type { ObservedInsert } from "./_ledger-fixture.ts";
import {
	appendLedger,
	buildTeam,
	expectDefined,
	failedOutcome,
	fenceSyncMemberContext,
	freshGitProject,
	holdLockElsewhere,
	ledgerBytes,
	looseQueuedTask,
	memberOf,
	observeDirs,
	poolInternals,
	runtimeInternals,
	sameBytes,
	seedLedger,
	stubPool,
} from "./_ledger-fixture.ts";

it("task-ledger-persist/E30-After submit report round aborted, and this task already reassigned on disk by another: report file bytes unchanged byte by byte, w2 row zero changes, no receipt, exactly one warning", async () => {
	const fixture = freshGitProject("ledger-settle-report-reassign");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-settle-report-reassign",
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
	rt.pool.say = async () => {};
	const taskId = "t-20261203180000-report-reassign";
	const reworkText = "[talk from boss]\nreject: please keep revising";
	let releaseRound: (() => void) | undefined;
	try {
		appendLedger(fixture.paths, [
			{
				taskId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "Order reassigned after submitting report",
				state: "active",
				reportPath: reportFile(fixture.paths, taskId),
				createdAt: 10,
				reportedDone: false,
				run: {
					sessionId: "sess-settle-report-reassign",
					sender: "boss",
					generation: 1,
					acceptedAt: 10,
				},
			},
		]);
		rt.tasks.reloadAssignedTasks();
		// The rework turn: let the member "hand in" first, then block waiting for an external abort (exactly the entry condition of `settleDeliveredReport`).
		const roundEntered = Promise.withResolvers();
		const holdRound = Promise.withResolvers();
		releaseRound = () => holdRound.resolve();
		rt.pool.runTask = async (_name, _text, _timeout, signal) => {
			roundEntered.resolve();
			// Hand-in: goes through the real event channel, and the ledger records `reportedDone` + `lastReportText`.
			expectDefined(
				poolInternals(rt.pool).eventHandlers?.[0],
				"Precondition: pool must be started first",
			)("w1", {
				kind: "report",
				generation: 1,
				escalate: false,
				taskId,
				reportKind: "done",
				text: "conclusion: delivery body v1",
			});
			await holdRound.promise;
			await new Promise((resolve) => {
				if (signal?.aborted) return resolve("aborted");
				signal?.addEventListener("abort", () => resolve("aborted"), {
					once: true,
				});
			});
			return failedOutcome("cancelled");
		};
		// Kick off (without awaiting the whole turn): this turn only winds down after we abort it from outside.
		void rt.tasks.queueTask(
			taskId,
			looseQueuedTask<QueuedTask>({
				taskId,
				target: "w1",
				assigner: "boss",
				text: "Order reassigned after submitting report",
				generation: rt.team.members.w1?.generation ?? 1,
				cancellation: new AbortController(),
				reworkPrompt: reworkText,
			}),
			reportFile(fixture.paths, taskId),
		);
		await roundEntered.promise;
		// The report does not exist yet at this point (`report(done)` only records in the ledger; the write happens during teardown).
		const reportPath = reportFile(fixture.paths, taskId);
		expect(
			!existsSync(reportPath),
			"Precondition: the report file should not exist yet before settle",
		).toBeTruthy();
		const placeHolder = "Report body written by settlement on another machine";
		mkdirSync(dirname(reportPath), { recursive: true });
		writeFileSync(reportPath, placeHolder, "utf8");
		const bytesBefore = readFileSync(reportPath);
		// The other foreground reassigns under the lock (target/assigner/run all swapped), and only then does this process enter `settleDeliveredReport` because of the abort.
		const ledger = readTaskLedger(fixture.paths);
		const row = expectDefined(
			ledger.get(taskId),
			"Precondition: row must exist",
		);
		row.target = "w2";
		row.assigner = "m_fix";
		row.state = "pending_review";
		row.run = {
			sessionId: "sess-other",
			sender: "boss",
			generation: 1,
			acceptedAt: 11,
			started: { at: 12 },
		};
		writeTaskLedger(fixture.paths, ledger);
		const reassigned = JSON.stringify(
			readTaskLedger(fixture.paths).get(taskId),
		);
		warnings.length = 0;
		inserts.length = 0;
		await rt.pauseWork("E30 pause");
		releaseRound();
		await rt.settlePending(8000);
		expect(
			sameBytes(bytesBefore, readFileSync(reportPath)),
			`Report file must be byte-for-byte unchanged (must never overwrite the version settled by another instance): ${JSON.stringify(readFileSync(reportPath, "utf8").slice(0, 40))}`,
		).toBeTruthy();
		const finalRow = readTaskLedger(fixture.paths).get(taskId);
		expect(
			JSON.stringify(finalRow),
			`the w2 row must be unchanged field by field: ${reassigned} vs ${JSON.stringify(finalRow)}`,
		).toBe(reassigned);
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
it("task-ledger-persist/E31-Lock busy at settlement (another frontend truly holds BEGIN EXCLUSIVE): never publish old report, w2 row zero changes, exactly one warning", async () => {
	const fixture = freshGitProject("ledger-settle-busy");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-settle-busy",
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
	const taskId = "t-20261203180000-settle-busy";
	const reworkText = "[talk from boss]\nreject: please keep revising";
	const reportPath = reportFile(fixture.paths, taskId);
	let releaseRound: (() => void) | undefined;
	let holder;
	try {
		appendLedger(fixture.paths, [
			{
				taskId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "task with lock busy at settlement",
				state: "active",
				reportPath,
				createdAt: 20,
				reportedDone: false,
				run: {
					sessionId: "sess-settle-busy",
					sender: "boss",
					generation: 1,
					acceptedAt: 20,
				},
			},
		]);
		rt.tasks.reloadAssignedTasks();
		const roundEntered = Promise.withResolvers();
		const holdRound = Promise.withResolvers();
		releaseRound = () => holdRound.resolve();
		const cancel = new AbortController();
		// pauseWork aborts the current task synchronously first and then waits for the running promise to land; release as soon as abort arrives so the 10s fallback timeout is not exhausted.
		cancel.signal.addEventListener(
			"abort",
			() =>
				expectDefined(
					releaseRound,
					"Precondition: releaseRound must be assigned",
				)(),
			{
				once: true,
			},
		);
		rt.pool.runTask = async (_name, _text, _timeout, signal) => {
			roundEntered.resolve();
			// Delivery goes through the real entry point `delivery.deliverReport` (`pool.eventHandlers` only exists after `start()`).
			rt.delivery.deliverReport(memberOf(rt.team, "w1"), {
				kind: "report",
				generation: 1,
				escalate: false,
				taskId,
				reportKind: "done",
				text: "conclusion: delivery body v1",
			});
			await holdRound.promise;
			await new Promise((resolve) => {
				if (signal?.aborted) return resolve("aborted");
				signal?.addEventListener("abort", () => resolve("aborted"), {
					once: true,
				});
			});
			return failedOutcome("cancelled");
		};
		// Start (without awaiting the whole round): this round wraps up only after we hold the project lock.
		void rt.tasks.queueTask(
			taskId,
			looseQueuedTask<QueuedTask>({
				taskId,
				target: "w1",
				assigner: "boss",
				text: "task with lock busy at settlement",
				generation: rt.team.members.w1?.generation ?? 1,
				cancellation: cancel,
				reworkPrompt: reworkText,
			}),
			reportPath,
		);
		await roundEntered.promise;
		expect(
			!existsSync(reportPath),
			"Precondition: the report file should not exist yet before settle",
		).toBeTruthy();
		mkdirSync(dirname(reportPath), { recursive: true });
		writeFileSync(
			reportPath,
			"Report body written by settlement on another machine",
			"utf8",
		);
		const bytesBefore = readFileSync(reportPath);
		// Another foreground really holds `state.sqlite`'s EXCLUSIVE lock: this process's settle mutate retries until the budget is spent.
		holder = await holdLockElsewhere(fixture.paths);
		expect(
			holder.ok,
			"Precondition: the child process must actually hold the project lock",
		).toBeTruthy();
		const rowBefore = JSON.stringify(readTaskLedger(fixture.paths).get(taskId));
		warnings.length = 0;
		inserts.length = 0;
		// Pause this round through `pauseWork` (the same entry as E30): only after the abort does wrapping up reach `settleDeliveredReport`.
		await rt.pauseWork("E31 pause");
		releaseRound();
		await rt.settlePending(12000);
		expect(
			sameBytes(bytesBefore, readFileSync(reportPath)),
			`old report must never be published when lock is busy: ${JSON.stringify(readFileSync(reportPath, "utf8").slice(0, 40))}`,
		).toBeTruthy();
		expect(
			JSON.stringify(readTaskLedger(fixture.paths).get(taskId)),
			"Not a single ledger line may change (on lock busy this process never obtained write access)",
		).toBe(rowBefore);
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
				).includes("not settled"),
			`The warning must clearly state the task id and that it was not settled: ${warnings[0]}`,
		).toBeTruthy();
		expect(
			inserts.filter((item) => item.text?.includes("[reply from")).length,
			`Unsettled must not resend receipt: ${JSON.stringify(inserts.map((item) => item.text?.slice(0, 30)))}`,
		).toBe(0);
	} finally {
		releaseRound?.();
		await holder?.release();
		rt.stop();
	}
});
it("task-ledger-persist/E32-Reassigned by another before settlement lock acquisition: do not publish report, w2 row zero changes, exactly one warning", async () => {
	const fixture = freshGitProject("ledger-settle-pre-lock-reassign");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-settle-pre-lock-reassign",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const warnings: string[] = [];
	rt.options.onWarning = (message) => warnings.push(message);
	const taskId = "t-20261203180000-settle-pre-lock";
	const reworkText = "[talk from boss]\nreject: please keep revising";
	const reportPath = reportFile(fixture.paths, taskId);
	let releaseRound;
	let reassigned;
	try {
		appendLedger(fixture.paths, [
			{
				taskId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "Order reassigned before lock acquisition",
				state: "active",
				reportPath,
				createdAt: 21,
				reportedDone: false,
				run: {
					sessionId: "sess-settle-pre-lock-reassign",
					sender: "boss",
					generation: 1,
					acceptedAt: 21,
				},
			},
		]);
		rt.tasks.reloadAssignedTasks();
		const roundEntered = Promise.withResolvers();
		const holdRound = Promise.withResolvers();
		releaseRound = () => holdRound.resolve();
		rt.pool.runTask = async (_name, _text, _timeout, signal) => {
			roundEntered.resolve();
			rt.delivery.deliverReport(memberOf(rt.team, "w1"), {
				kind: "report",
				generation: 1,
				escalate: false,
				taskId,
				reportKind: "done",
				text: "conclusion: delivery body v1",
			});
			// Wait for an external abort (or test teardown): `pauseWork` aborts this round, and it must be woken by that abort,
			// otherwise `pauseWork` waits for the round to wrap up while the round waits for the test to open the gate — a deadlock.
			await Promise.race([
				holdRound.promise,
				new Promise((resolve) => {
					if (signal?.aborted) return resolve("aborted");
					signal?.addEventListener("abort", () => resolve("aborted"), {
						once: true,
					});
				}),
			]);
			// The window is right here: the round is aborted but the wrapping-up mutate has not run yet — another foreground reassigns inside the lock now.
			// `writeTaskLedger` is synchronous, so the "before taking the lock" instant can be pinned inside the same tick.
			const ledger = readTaskLedger(fixture.paths);
			const row = expectDefined(
				ledger.get(taskId),
				"Precondition: row must exist",
			);
			expectDefined(row, "Precondition: row must exist").target = "w2";
			expectDefined(row, "Precondition: row must exist").assigner = "m_fix";
			expectDefined(row, "Precondition: row must exist").state =
				"pending_review";
			row.run = {
				sessionId: "sess-other",
				sender: "boss",
				generation: 1,
				acceptedAt: 22,
				started: { at: 23 },
			};
			writeTaskLedger(fixture.paths, ledger);
			reassigned = JSON.stringify(readTaskLedger(fixture.paths).get(taskId));
			return failedOutcome("cancelled");
		};
		void rt.tasks.queueTask(
			taskId,
			looseQueuedTask<QueuedTask>({
				taskId,
				target: "w1",
				assigner: "boss",
				text: "Order reassigned before lock acquisition",
				generation: rt.team.members.w1?.generation ?? 1,
				cancellation: new AbortController(),
				reworkPrompt: reworkText,
			}),
			reportPath,
		);
		await roundEntered.promise;
		expect(
			!existsSync(reportPath),
			"Precondition: the report file should not exist yet before settle",
		).toBeTruthy();
		mkdirSync(dirname(reportPath), { recursive: true });
		writeFileSync(
			reportPath,
			"Report body written by settlement on another machine",
			"utf8",
		);
		const bytesBefore = readFileSync(reportPath);
		warnings.length = 0;
		await rt.pauseWork("E32 pause");
		releaseRound();
		await rt.settlePending(12000);
		expect(
			reassigned,
			"Precondition: reassignment must have happened before settle acquires the lock",
		).not.toBe(undefined);
		expect(
			sameBytes(bytesBefore, readFileSync(reportPath)),
			`After reassignment must never publish the old report: ${JSON.stringify(readFileSync(reportPath, "utf8").slice(0, 40))}`,
		).toBeTruthy();
		expect(
			JSON.stringify(readTaskLedger(fixture.paths).get(taskId)),
			`the w2 row must be unchanged field by field: ${reassigned} vs ${JSON.stringify(readTaskLedger(fixture.paths).get(taskId))}`,
		).toBe(reassigned);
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
it("task-ledger-persist/E24-Execution-time reassignment: before start discovers on-disk reassignment → do not run old body, do not write live, exactly one warning, no residue", async () => {
	const fixture = freshGitProject("ledger-exec-reassign");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-exec-reassign",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const warnings: string[] = [];
	rt.options.onWarning = (message) => warnings.push(message);
	const observations = observeDirs(rt);
	const reworkText = "[talk from boss]\nreject: please keep revising";
	try {
		const created = await rt.createTask(
			"w1",
			"Reassignment order during execution",
			undefined,
			undefined,
			{ isolate: true },
		);
		const taskId = created.taskId;
		await rt.settlePending(5000);
		const reportBytes = readFileSync(reportFile(fixture.paths, taskId, "w1"));
		observations.prompts.length = 0;
		warnings.length = 0;
		const fence = fenceSyncMemberContext(rt);
		const talk = rt.reworkTask(
			"boss",
			taskId,
			`Bounce back: ${taskId} please continue revising`,
		);
		await fence.entered;
		// Execution-time window: another foreground reassigns this order to w2 inside the lock (and flips the state back to awaiting review).
		const beforeText = readTaskLedger(fixture.paths).get(
			taskId,
		)?.lastReportText;
		const ledger = readTaskLedger(fixture.paths);
		const row = expectDefined(
			ledger.get(taskId),
			"Precondition: row must exist",
		);
		expectDefined(row, "Precondition: row must exist").target = "w2";
		row.state = "pending_review";
		writeTaskLedger(fixture.paths, ledger);
		fence.release();
		expect(
			(await talk).ok,
			"The ledger has not changed at the moment of delivery; this talk must succeed",
		).toBeTruthy();
		await rt.settlePending(8000);
		const finalRow = readTaskLedger(fixture.paths).get(taskId);
		expect(
			finalRow?.target,
			`On-disk ownership must remain w2 written by another instance: ${finalRow?.target}`,
		).toBe("w2");
		expect(
			finalRow?.state,
			`After revocation must not force the row back to active: ${JSON.stringify({ state: finalRow?.state, target: finalRow?.target })}`,
		).toBe("pending_review");
		expect(
			finalRow?.lastReportText,
			`After revocation must not write old receipt body: ${JSON.stringify({ before: beforeText, after: finalRow?.lastReportText })}`,
		).toBe(beforeText);
		expect(
			observations.prompts.filter((item) => item.text?.includes(reworkText))
				.length,
			`Legacy members must never start this round: ${JSON.stringify(observations.prompts.map((item) => item.text?.slice(0, 20)))}`,
		).toBe(0);
		expect(
			warnings.length,
			`Must have exactly one warning (not executed/reassigned): ${JSON.stringify(warnings)}`,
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
			`The warning must include the task id and reason: ${warnings[0]}`,
		).toBeTruthy();
		expect(
			!rt.pending.has(taskId),
			"This failed round must not re-attach pending",
		).toBeTruthy();
		expect(
			!rt.taskPromises.has(taskId),
			"This failed round must not re-attach taskPromises",
		).toBeTruthy();
		expect(
			sameBytes(reportBytes, readFileSync(reportFile(fixture.paths, taskId, "w1"))),
			"Must not write the old report after revocation",
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E24e-Normal cancellation (finishTask cancelled) must not raise ownership warning: both early/late skipped go through silent settle", async () => {
	const fixture = freshGitProject("ledger-cancel-quiet");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-cancel-quiet",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const warnings: string[] = [];
	rt.options.onWarning = (message) => warnings.push(message);
	const observations = observeDirs(rt);
	try {
		// Early stage: cancel while the `syncMemberContext` barrier is still active (`prepareTaskWorkspace` has not finished its side effects).
		const earlyId = "t-20261203180000-cancel-early";
		appendLedger(fixture.paths, [
			{
				taskId: earlyId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "Order cancelled early",
				state: "active",
				reportPath: reportFile(fixture.paths, earlyId),
				createdAt: 8,
				reportedDone: false,
				run: {
					sessionId: "sess-cancel-quiet",
					sender: "boss",
					generation: 1,
					acceptedAt: 8,
				},
			},
		]);
		rt.tasks.reloadAssignedTasks();
		warnings.length = 0;
		const fence = fenceSyncMemberContext(rt);
		const earlyCancel = new AbortController();
		// finishTask(cancelled) rewrites the ledger and aborts synchronously first, then waits for the in-flight promise; release the barrier on abort to avoid the 5s fallback wait.
		earlyCancel.signal.addEventListener("abort", () => fence.release(), {
			once: true,
		});
		// No await: `queueTask` returns the chain that wraps up the whole round, and this round is currently stuck at the barrier below — awaiting would self-lock.
		void rt.tasks.queueTask(
			earlyId,
			looseQueuedTask<QueuedTask>({
				taskId: earlyId,
				target: "w1",
				assigner: "boss",
				text: "Order cancelled early",
				generation: rt.team.members.w1?.generation ?? 1,
				cancellation: earlyCancel,
				reworkPrompt: "[talk from boss]\nreject: cancel at early point",
			}),
			reportFile(fixture.paths, earlyId),
		);
		await fence.entered;
		const cancelledEarly = await rt.finishTask("boss", earlyId, {
			outcome: "cancelled",
		});
		expect(
			cancelledEarly.ok,
			`Cancel must succeed: ${JSON.stringify(cancelledEarly)}`,
		).toBeTruthy();
		fence.release();
		await rt.settlePending(8000);

		expect(
			warnings.length,
			`Normal cancellation must not raise ownership warnings: ${JSON.stringify(warnings)}`,
		).toBe(0);

		// Late stage: start first (the window after `setMemberDir`), cancel afterwards.
		const lateId = "t-20261203180000-cancel-late";
		const runGate = Promise.withResolvers();
		const lateCancel = new AbortController();
		lateCancel.signal.addEventListener("abort", () => runGate.resolve(), {
			once: true,
		});
		rt.pool.runTask = async (name, text) => {
			observations.prompts.push({ name, text, dir: rt.pool.memberDir(name) });
			await runGate.promise;
			return failedOutcome("cancelled");
		};
		appendLedger(fixture.paths, [
			{
				taskId: lateId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "Order cancelled late",
				state: "active",
				reportPath: reportFile(fixture.paths, lateId),
				createdAt: 9,
				reportedDone: false,
				run: {
					sessionId: "sess-cancel-quiet",
					sender: "boss",
					generation: 1,
					acceptedAt: 9,
				},
			},
		]);
		rt.tasks.reloadAssignedTasks();
		warnings.length = 0;
		observations.prompts.length = 0;
		void rt.tasks.queueTask(
			lateId,
			looseQueuedTask<QueuedTask>({
				taskId: lateId,
				target: "w1",
				assigner: "boss",
				text: "Order cancelled late",
				generation: rt.team.members.w1?.generation ?? 1,
				cancellation: lateCancel,
				reworkPrompt: "[talk from boss]\nreject: cancel at late point",
			}),
			reportFile(fixture.paths, lateId),
		);
		const deadline = Date.now() + 5000;
		while (observations.prompts.length === 0 && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		const cancelledLate = await rt.finishTask("boss", lateId, {
			outcome: "cancelled",
		});
		expect(
			cancelledLate.ok,
			`Cancel must succeed: ${JSON.stringify(cancelledLate)}`,
		).toBeTruthy();
		runGate.resolve();
		await rt.settlePending(8000);

		expect(
			warnings.length,
			`Normal cancellation must not raise ownership warnings: ${JSON.stringify(warnings)}`,
		).toBe(0);
	} finally {
		rt.stop();
	}
});
it("task-ledger-persist/E24b-Backward compatibility: normal createTask and resume recovery unaffected by execution-time ownership interception", async () => {
	const fixture = freshProject("ledger-exec-compat");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-exec-compat",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const warnings: string[] = [];
	rt.options.onWarning = (message) => warnings.push(message);
	const observations = observeDirs(rt);
	try {
		const fence = fenceSyncMemberContext(rt);
		const createdPromise = rt.createTask("w1", "Normal first-run order");
		await fence.entered;
		fence.release();
		const created = await createdPromise;
		await rt.settlePending(5000);
		expect(
			warnings.length,
			`Ordinary first run must not have ownership warnings: ${JSON.stringify(warnings)}`,
		).toBe(0);
		expect(
			observations.prompts.length,
			`Ordinary first run must actually run one round: ${observations.prompts.length}`,
		).toBe(1);
		expect(
			readTaskLedger(fixture.paths).get(created.taskId)?.state,
			"Normal first run must settle correctly",
		).toBe("pending_review");
		// Resume path: pending without `reworkPrompt` (a resume is not rework) is always delivered.
		const resumeId = "t-20261203130000-resume-compat";
		seedLedger(fixture.paths, [
			{
				taskId: resumeId,
				target: "w2",
				assigner: "boss",
				assignerLabel: "boss",
				text: "Recovery order",
				state: "active",
				reportPath: reportFile(fixture.paths, resumeId),
				createdAt: 4,
				reportedDone: false,
			},
		]);
		rt.tasks.reloadAssignedTasks();
		observations.prompts.length = 0;
		await rt.tasks.queueTask(
			resumeId,
			looseQueuedTask<QueuedTask>({
				taskId: resumeId,
				target: "w2",
				assigner: "boss",
				text: "Recovery order",
				generation: rt.team.members.w2?.generation ?? 1,
				cancellation: new AbortController(),
				resuming: true,
			}),
			reportFile(fixture.paths, resumeId),
		);
		await rt.settlePending(5000);
		expect(
			warnings.length,
			`Restore path must not be blocked by ownership: ${JSON.stringify(warnings)}`,
		).toBe(0);
		expect(
			observations.prompts.length,
			`Restore path must actually run one round: ${observations.prompts.length}`,
		).toBe(1);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it('task-ledger-persist/E26-Rework authoritative read failure (ledger corrupted): fail closed — zero delivery, ok:false says "was not sent", ledger bytes unchanged', async () => {
	const fixture = freshProject("ledger-authoritative-read-fail");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-authoritative-read-fail",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDirs(rt);
	const taskId = "t-20261203130000-authoritative-read-fail";
	try {
		appendLedger(fixture.paths, [
			{
				taskId,
				target: "m_fix",
				assigner: "boss",
				assignerLabel: "boss",
				text: "Authoritative read failure order",
				state: "pending_review",
				reportPath: reportFile(fixture.paths, taskId),
				createdAt: 5,
				reportedDone: true,
			},
		]);
		rt.tasks.reloadAssignedTasks();
		// Truncate the ledger into broken JSON: `reloadAssignedTasks()` reuses the in-memory snapshot, so only an authoritative read notices.
		const good = readFileSync(fixture.paths.tasks);
		writeFileSync(fixture.paths.tasks, good.subarray(0, good.length - 40));
		const broken = ledgerBytes(fixture.paths);
		observations.inserts.length = 0;
		const talk = await rt.reworkTask(
			"boss",
			taskId,
			`Bounce back: ${taskId} please continue revising`,
		);
		expect(
			!talk.ok,
			`Ledger read failure must fail explicitly: ${JSON.stringify(talk)}`,
		).toBeTruthy();
		expect(
			talk.message.includes("was not sent"),
			`Message must say "was not sent": ${talk.message}`,
		).toBeTruthy();
		expect(
			observations.inserts.length === 0 && observations.prompts.length === 0,
			`Must not deliver if the authoritative row cannot be read: inserts=${observations.inserts.length} prompts=${observations.prompts.length}`,
		).toBeTruthy();
		expect(
			sameBytes(broken, ledgerBytes(fixture.paths)),
			"A read failure must not alter the ledger bytes",
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
// ---------------------------------------------------------------- E33/E34. misdelivery across `await syncMemberContext` (the authoritative ledger must be re-read before delivery)
