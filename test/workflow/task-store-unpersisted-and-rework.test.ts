/**
 * Domain B (`task-ledger-persist`): unpersisted warnings, real write failures (EACCES) and rework persistence.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim.
 * Shared fixtures live in `_ledger-fixture.ts`, cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { ProjectBusyError } from "../../src/project/lock.ts";
import { reportFile, stewardPaths } from "../../src/project/paths.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import {
	readTaskLedger,
	TaskLedgerUnpersistedError,
	TaskStore,
} from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import type {
	InterceptRecord,
	ObservedAnnouncement,
} from "./_ledger-fixture.ts";
import {
	assertNotSettled,
	assertUnregisteredDone,
	breakLedgerWrite,
	buildTeam,
	doneOutcome,
	expectDefined,
	holdLockElsewhere,
	ledgerBytes,
	ledgerIds,
	NO_RETRY,
	noopRow,
	observeDelivery,
	runtimeInternals,
	sameBytes,
	seedLedger,
	sha256,
	stubPool,
	unpersistedReason,
} from "./_ledger-fixture.ts";

// ---------------------------------------------------------------- I. Not persisted = not settled (three rounds)

it("task-ledger-persist/I1-Real write failure (EACCES): formal report bytes unchanged, no [reply from, alert not settled, ledger row still active not removed; only after recovery and continued run is report written", async (ctx) => {
	// EACCES has no effect under root (everything stays writable), so this real-write-failure case can only run as non-root.
	// R-17: a skip must be marked explicitly and counted as skipped; it may no longer early-return pretending to be a PASS.
	if (process.getuid?.() === 0) {
		ctx.skip(
			"EACCES does not take effect under root, cannot create a real write failure",
		);
	}
	const fixture = freshProject("ledger-settle-eacces");
	buildTeam(fixture);
	const warnings: string[] = [];
	const delivered: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-settle-eacces",
			deliverToBoss: (text) => {
				delivered.push(text);
			},
			onWarning: (message) => warnings.push(message),
		}),
	);
	const runsGate = Promise.withResolvers();
	const turnStarted = Promise.withResolvers();
	rt.pool.say = async () => {};
	rt.pool.insert = async (_name, text) => {
		delivered.push(text);
		return "";
	};
	rt.pool.setContext = async () => {};
	rt.pool.runTask = async () => {
		turnStarted.resolve();
		await runsGate.promise;
		return doneOutcome("Done: I1");
	};
	// The ledger cannot be written: the account root dir (holding both tasks.json and its .tmp) is read+execute only.
	// The reports/ subdirectory stays writable — that is what proves the "zero-byte change in the formal report" comes from it never being written, not from a failed write.
	const stewardDir = dirname(fixture.paths.tasks);
	try {
		const created = await rt.createTask(
			"w1",
			"Permission write failure",
			"boss",
			undefined,
			undefined,
		);
		const id = created.taskId;
		const reportPath = created.reportPath;
		// Wait until the turn really starts (the started snapshot is on disk) before acting, so the kickoff write is not counted as the "teardown write failure".
		await turnStarted.promise;
		mkdirSync(dirname(reportPath), { recursive: true });
		writeFileSync(
			reportPath,
			"# Formal report (sentinel, must not be overwritten by an unsettled round)\n",
			"utf8",
		);
		const beforeHash = sha256(reportPath);
		expect(
			readTaskLedger(fixture.paths).get(id)?.state,
			"Precondition: active on disk",
		).toBe("active");
		const ledgerBefore = ledgerBytes(fixture.paths);
		chmodSync(stewardDir, 0o555);
		try {
			runsGate.resolve();
			await rt.settlePending(8000);
		} finally {
			chmodSync(stewardDir, 0o755);
		}
		expect(
			sha256(reportPath),
			"Formal report must remain byte-for-byte unchanged when unsettled",
		).toBe(beforeHash);
		expect(
			!delivered.some((text) => text.includes("[reply from")),
			`Unsettled must not send [reply from receipt: ${JSON.stringify(delivered)}`,
		).toBeTruthy();
		expect(
			warnings.length,
			`Must have exactly one warning (no spam, no double report): ${JSON.stringify(warnings)}`,
		).toBe(1);
		const settleWarnings = warnings.filter((text) =>
			text.includes("not settled"),
		);
		expect(
			settleWarnings.length,
			`Must have exactly one "unsettled" warning: ${JSON.stringify(warnings)}`,
		).toBe(1);
		expect(
			expectDefined(
				settleWarnings[0],
				"Precondition: settleWarnings[0] must exist",
			).includes("reason=write"),
			`The warning must include the true reason reason=write: ${settleWarnings[0]}`,
		).toBeTruthy();
		expect(
			expectDefined(
				settleWarnings[0],
				"Precondition: settleWarnings[0] must exist",
			).includes("not persisted"),
			`The warning must state that it was not persisted: ${settleWarnings[0]}`,
		).toBeTruthy();
		const disk = readTaskLedger(fixture.paths).get(id);
		expect(
			disk?.state,
			`Ledger must not pretend to settle on write failure: ${JSON.stringify(disk)}`,
		).toBe("active");
		expect(
			disk?.run,
			"run snapshot must not be removed (otherwise next round recovery loses its credential)",
		).not.toBe(undefined);
		expect(
			sameBytes(ledgerBytes(fixture.paths), ledgerBefore),
			"Ledger must be byte-for-byte unchanged when write fails",
		).toBeTruthy();
		// Rerun the same order after restoring permissions: round identity is rebuilt as-is (same shape as the recovery route: pending.resuming need not be set,
		// the row is already on disk so queueTask will not rewrite it), the round simply runs and wraps up — only when the ledger write succeeds may the report be written.
		const retryPending = rt.tasks.newPendingTask(
			"w1",
			"Permission write failure (retry)",
			"boss",
		);
		void rt.tasks.queueTask(id, retryPending, reportPath).catch(() => {});
		await rt.settlePending(8000);
		expect(
			sha256(reportPath),
			"On a successful retry settlement the formal report must actually be written (bytes change)",
		).not.toBe(beforeHash);
		expect(
			readFileSync(reportPath, "utf8").includes("Done: I1"),
			`Report must contain the retry turn's body: ${readFileSync(reportPath, "utf8")}`,
		).toBeTruthy();
		expect(
			readTaskLedger(fixture.paths).get(id)?.state,
			"After a successful retry settlement the ledger must advance to pending_review",
		).toBe("pending_review");
		expect(
			delivered.some((text) => text.includes("[reply from")),
			"The receipt may only be sent after the retry settlement succeeds",
		).toBeTruthy();
	} finally {
		try {
			chmodSync(stewardDir, 0o755);
		} catch {}
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/I2-stale/other terminal row change: ledger row already advanced by another frontend, this settle goes busy degradation — report not written, no [reply from, alert not settled, disk bytes unchanged (no memory write-back)", async () => {
	const fixture = freshProject("ledger-settle-stale");
	buildTeam(fixture);
	const warnings: string[] = [];
	const delivered: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-settle-stale",
			deliverToBoss: (text) => {
				delivered.push(text);
			},
			onWarning: (message) => warnings.push(message),
		}),
	);
	const runsGate = Promise.withResolvers();
	const turnStarted = Promise.withResolvers();
	rt.pool.say = async () => {};
	rt.pool.insert = async (_name, text) => {
		delivered.push(text);
		return "";
	};
	rt.pool.setContext = async () => {};
	rt.pool.runTask = async () => {
		turnStarted.resolve();
		await runsGate.promise;
		return doneOutcome("Done: I2");
	};
	try {
		const created = await rt.createTask(
			"w1",
			"Another instance advances",
			"boss",
			undefined,
			undefined,
		);
		const id = created.taskId;
		const reportPath = created.reportPath;
		// Wait for the round to really start (the started snapshot persisted) before snapshotting the other side's version, or the start write would disturb the byte comparison.
		await turnStarted.promise;
		// Simulate another foreground advancing/switching this row while our round runs: the disk already holds its version.
		const row = readTaskLedger(fixture.paths).get(id);
		expect(row, "Precondition: this row must exist on disk").not.toBe(
			undefined,
		);
		seedLedger(fixture.paths, [
			{
				...expectDefined(row, "Precondition: this row must exist on disk"),
				state: "pending_review",
				generation: 9,
				reportedDone: true,
				lastReportText: "Body registered by another foreground",
			},
		]);
		const otherBytes = ledgerBytes(fixture.paths);
		const lock = await holdLockElsewhere(fixture.paths);
		expect(
			lock.ok,
			"Precondition: the child process must actually hold the project lock",
		).toBeTruthy();
		try {
			runsGate.resolve();
			await rt.settlePending(8000);
			expect(
				!existsSync(reportPath),
				"stale row must not be overwritten as a formal report by this settle",
			).toBeTruthy();
			expect(
				!delivered.some((text) => text.includes("[reply from")),
				`Unsettled must not send [reply from receipt: ${JSON.stringify(delivered)}`,
			).toBeTruthy();
			expect(
				warnings.length,
				`Must have exactly one warning: ${JSON.stringify(warnings)}`,
			).toBe(1);
			expect(
				warnings.some(
					(text) =>
						text.includes("not settled") && text.includes("reason=busy"),
				),
				`Must warn unsettled with reason=busy: ${JSON.stringify(warnings)}`,
			).toBeTruthy();
			expect(
				sameBytes(ledgerBytes(fixture.paths), otherBytes),
				"The version written by another instance must be byte-for-byte unchanged (do not write back from this process's memory)",
			).toBeTruthy();
			const disk = readTaskLedger(fixture.paths).get(id);
			expect(
				disk?.generation,
				`On-disk generation must preserve the other instance's value: ${JSON.stringify(disk)}`,
			).toBe(9);
			expect(
				disk?.lastReportText,
				"Body on disk must be the one from the other instance",
			).toBe("Body registered by another foreground");
		} finally {
			await lock.release();
		}
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/I3-Receipt registration not persisted: body delivered as usual, but no doneHint, settlesTask=false, pending/concurrent not deleted, tasks.json not cleaned", async () => {
	const fixture = freshProject("ledger-report-unpersisted");
	buildTeam(fixture);
	const taskId = "t-20261203130000-report-unpersisted";
	seedLedger(fixture.paths, [
		{
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "Receipt was not persisted",
			state: "active",
			reportPath: reportFile(fixture.paths, taskId),
			createdAt: 1,
			generation: 1,
			run: {
				sender: "w1",
				generation: 1,
				sessionId: "sess-report-unpersisted",
				acceptedAt: Date.now(),
			},
		},
	]);
	const warnings: string[] = [];
	const delivered = [];
	const announced: ObservedAnnouncement[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-report-unpersisted",
			deliverToBoss: (text) => {
				delivered.push(text);
			},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	// Input capture for the barrier/delivery entry points: `settlesTask` and doneHint are both read from here.
	rt.delivery.announceToBoss = (text, urgent, opts) => {
		announced.push({ text, urgent, opts });
		// The stub records instead of routing; report "routed" so marker-settling callers behave like the durable queue path.
		return true;
	};
	// Placeholder: none of these two in-memory sets may be dropped while unpersisted.
	const pendingEntry = {
		taskId,
		target: "w1",
		assigner: "boss",
		text: "Receipt was not persisted",
		cancellation: new AbortController(),
	};
	rt.pending.set(taskId, pendingEntry);
	rt.concurrentTasks.add(taskId);
	const member = expectDefined(
		rt.team.members.w1,
		"Precondition: member must exist",
	);
	try {
		const beforeBytes = ledgerBytes(fixture.paths);
		const lock = await holdLockElsewhere(fixture.paths);
		expect(
			lock.ok,
			"Precondition: the child process must actually hold the project lock",
		).toBeTruthy();
		try {
			rt.delivery.deliverReport(member, {
				kind: "report",
				generation: member.generation ?? 1,
				reportKind: "done",
				escalate: false,
				taskId,
				text: "I3 submit report body",
			});
			expect(
				announced.length,
				`Boss side must receive exactly one message: ${JSON.stringify(announced)}`,
			).toBe(1);
			const { text, opts } = expectDefined(
				announced[0],
				"Precondition: boss must receive one message",
			);
			expect(
				text.includes("I3 submit report body"),
				`Body must be delivered as usual (must not swallow delivery due to not persisted): ${text}`,
			).toBeTruthy();
			expect(
				text.includes("[report/done"),
				`still uses the done header: ${text}`,
			).toBeTruthy();
			expect(
				!text.includes("submitted for acceptance"),
				`When unregistered, must not claim "submit for acceptance": ${text}`,
			).toBeTruthy();
			expect(
				text.includes("delivery unregistered · not settled"),
				`Unregistered header must be tri-stated: ${text}`,
			).toBeTruthy();
			expect(
				text.includes("delivery unregistered · not settled"),
				`Body must carry tri-state annotation: delivery unregistered / unsettled: ${text}`,
			).toBeTruthy();
			expect(
				text.includes("body is only the delivery content"),
				`Body must state "delivery content only": ${text}`,
			).toBeTruthy();
			expect(
				text.includes("reason=busy"),
				`The description must include reason: ${text}`,
			).toBeTruthy();
			expect(
				!text.includes("finish_task({ taskId:"),
				`When unregistered, doneHint must not appear: ${text}`,
			).toBeTruthy();
			expect(
				opts?.settlesTask,
				`When unregistered, settlesTask=false must hold (no wait barrier): ${JSON.stringify(opts)}`,
			).toBe(false);
			expect(
				warnings.some(
					(text) =>
						text.includes("was neither registered nor settled") ||
						(text.includes("delivery not registered") &&
							text.includes("not settled")),
				),
				`Must warn unregistered/unsettled: ${JSON.stringify(warnings)}`,
			).toBeTruthy();
			expect(
				rt.pending.get(taskId),
				"pending entries must not be removed",
			).toBe(pendingEntry);
			expect(
				rt.concurrentTasks.has(taskId),
				"concurrentTasks must not be deleted (so updateTasks won't be called either)",
			).toBeTruthy();
			expect(
				sameBytes(ledgerBytes(fixture.paths), beforeBytes),
				"The ledger must be byte-for-byte unchanged (including the run snapshot in tasks.json)",
			).toBeTruthy();
			expect(
				readTaskLedger(fixture.paths).get(taskId)?.state,
				"Row on disk must not be advanced to pending_review",
			).toBe("active");
		} finally {
			await lock.release();
		}
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
// ---------------------------------------------------------------- H. typed results (second-round rework)

it("task-ledger-persist/H1-Callback lock contention: callback throwing ProjectBusyError executes only once, never retries; strict throws reason=callback, non-strict returns applied:false", async () => {
	const fixture = freshProject("ledger-callback-busy");
	const paths = stewardPaths(fixture.dir);
	seedLedger(paths, [
		{
			taskId: "t-seed-callback",
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "seed",
			state: "pending_review",
			reportPath: reportFile(paths, "t-seed-callback"),
			createdAt: 1,
			lastReportText: "seed body",
			reportedDone: true,
		},
	]);
	const warnings: string[] = [];
	// The retry budget is deliberately 5: `calls` exceeds 1 as soon as the callback is rerun.
	const store = new TaskStore(paths, {
		retry: { attempts: 5, intervalMs: 0 },
		onUnpersisted: (message) => warnings.push(message),
	});
	store.load();
	const busy = () => new ProjectBusyError(join(paths.locks, "state.sqlite"));

	let calls = 0;
	const degraded = store.mutate((tasks, markDirty) => {
		calls += 1;
		tasks.delete("t-seed-callback");
		markDirty();
		throw busy();
	});
	expect(
		calls,
		`The callback must execute only once; even with a retry budget of 5 it must not rerun (actual ${calls} times)`,
	).toBe(1);
	expect(
		degraded.applied === false && unpersistedReason(degraded) === "callback",
		`non-strict callback throwing lock busy must be attributed to callback: ${JSON.stringify(degraded)}`,
	).toBeTruthy();
	expect(
		store.records.has("t-seed-callback"),
		"Memory must not advance when the callback throws",
	).toBeTruthy();
	expect(
		readTaskLedger(paths).has("t-seed-callback"),
		"On-disk state must not advance when the callback throws",
	).toBeTruthy();
	expect(
		warnings.some((text) => text.includes("nothing was persisted this time")),
		`Must warn not persisted: ${JSON.stringify(warnings)}`,
	).toBeTruthy();

	calls = 0;
	let strictError: Error | undefined;
	try {
		store.mutate(
			() => {
				calls += 1;
				throw busy();
			},
			{ strict: true },
		);
	} catch (error) {
		strictError = error as Error;
	}
	expect(
		calls,
		`strict-mode callback must likewise execute only once (actual ${calls} times)`,
	).toBe(1);
	expect(
		strictError instanceof TaskLedgerUnpersistedError,
		`strict callback throwing lock busy must throw a ledger error: ${strictError?.name}: ${strictError?.message}`,
	).toBeTruthy();
	expect(
		unpersistedReason(
			expectDefined(strictError, "Precondition: strict callback must throw"),
		),
		`Reason should be callback: ${expectDefined(strictError, "Precondition: strict callback must throw") && (strictError as TaskLedgerUnpersistedError).reason}`,
	).toBe("callback");
	expect(
		expectDefined(strictError, "Precondition: strict callback must throw")
			.cause instanceof ProjectBusyError,
		"cause must preserve the original lock busy error",
	).toBeTruthy();
	expect(
		expectDefined(
			strictError,
			"Precondition: strict callback must throw",
		).message.includes("nothing was persisted this time"),
		`Message must clearly state not persisted: ${expectDefined(strictError, "precondition: strict callback must throw").message}`,
	).toBeTruthy();

	// A **non-lock** business error inside the callback is rethrown as-is in both modes: wrapping it as a persistence failure gets it swallowed by the degraded path.
	let businessError: Error | undefined;
	try {
		store.mutate(() => {
			throw new Error("Task t-x already exists");
		});
	} catch (error) {
		businessError = error as Error;
	}
	expect(
		businessError instanceof Error &&
			businessError.message === "Task t-x already exists" &&
			!(businessError instanceof TaskLedgerUnpersistedError),
		`non-lock business errors must be rethrown as-is: ${businessError?.name}: ${businessError?.message}`,
	).toBeTruthy();
	expect(
		readTaskLedger(paths).has("t-seed-callback"),
		"Business errors must not modify the disk either",
	).toBeTruthy();
});
it("task-ledger-persist/H2-Write failure return value: non-strict write failure returns applied:false(reason write), memory does not advance, retry possible after recovery", async () => {
	const fixture = freshProject("ledger-writefail-typed");
	const paths = stewardPaths(fixture.dir);
	seedLedger(paths, [
		{
			taskId: "t-seed-write",
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "seed",
			state: "pending_review",
			reportPath: reportFile(paths, "t-seed-write"),
			createdAt: 1,
			lastReportText: "seed body",
			reportedDone: true,
		},
	]);
	const warnings: string[] = [];
	const store = new TaskStore(paths, {
		retry: NO_RETRY,
		onUnpersisted: (message) => warnings.push(message),
	});
	store.load();
	const beforeBytes = ledgerBytes(paths);
	// A real write failure: the tmp path is a directory (ledger reads still work, so the failure point is certainly write, not read).
	const repairLedger = breakLedgerWrite(paths);
	const outcome = store.mutate((tasks, markDirty) => {
		tasks.delete("t-seed-write");
		markDirty();
		return "deleted";
	});
	expect(
		outcome.applied,
		`write failure must return applied:false: ${JSON.stringify(outcome)}`,
	).toBe(false);
	expect(
		unpersistedReason(outcome),
		`write failure reason must be write: ${JSON.stringify(unpersistedReason(outcome))}`,
	).toBe("write");
	expect(
		store.records.has("t-seed-write"),
		"In-memory must not advance when persist fails (memory and disk still consistent)",
	).toBeTruthy();
	expect(
		warnings.some((text) => text.includes("nothing was persisted this time")),
		`Must warn not persisted: ${JSON.stringify(warnings)}`,
	).toBeTruthy();
	// After writing works again the same change is retried: it returns applied:true and really persists.
	repairLedger();
	expect(
		sameBytes(ledgerBytes(paths), beforeBytes),
		"Precondition: not a single byte on disk changed during the write failure",
	).toBeTruthy();
	const retried = store.mutate(
		(tasks, markDirty) => {
			tasks.delete("t-seed-write");
			markDirty();
			return "deleted";
		},
		{ retry: NO_RETRY },
	);
	expect(
		retried.applied === true && retried.value === "deleted",
		`After restore must actually apply: ${JSON.stringify(retried)}`,
	).toBeTruthy();
	expect(
		!readTaskLedger(paths).has("t-seed-write"),
		"Deletion after recovery must persist",
	).toBeTruthy();
	expect(
		!store.records.has("t-seed-write"),
		"Memory must be consistent with disk",
	).toBeTruthy();
});
it("task-ledger-persist/H3-Finish strict write failure: public finishTask returns ok:false, ledger row remains, no done receipt produced, retry possible after recovery", async () => {
	const fixture = freshProject("ledger-finish-strict-write");
	buildTeam(fixture);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-finish-strict-write",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	try {
		const created = await rt.createTask(
			"w1",
			"Strict finish writes corrupt",
			"boss",
			undefined,
			undefined,
		);
		const id = created.taskId;
		await rt.settlePending(3000);
		const ledgerBefore = ledgerBytes(fixture.paths);
		const reportBefore = existsSync(created.reportPath)
			? readFileSync(created.reportPath)
			: undefined;
		expect(
			ledgerBefore,
			"Precondition: ledger must already exist on disk",
		).not.toBe(undefined);
		// A real write failure (tmp path is a directory): finishTask's strict delete must fail, and the ledger stays readable.
		const repairLedger = breakLedgerWrite(fixture.paths);
		const res = await rt.finishTask("boss", id, {
			outcome: "done",
			summary: "Acceptance when write is corrupted",
		});
		expect(
			res.ok,
			`on strict write corruption, finish must return ok:false: ${JSON.stringify(res)}`,
		).toBe(false);
		expect(
			res.message.includes("Settlement failed") &&
				res.message.includes("nothing was persisted this time"),
			`Message must clearly state finish failure and not persisted: ${res.message}`,
		).toBeTruthy();
		expect(
			rt.assignedTasks.has(id),
			"After a failed close, the task in this process's memory must still exist (retryable)",
		).toBeTruthy();
		expect(
			ledgerIds(fixture.paths).includes(id),
			`After a failed finish, the row must still be on disk (strict must not silently skip persistence): ${JSON.stringify(ledgerIds(fixture.paths))}`,
		).toBeTruthy();
		const reportAfter = existsSync(created.reportPath)
			? readFileSync(created.reportPath)
			: undefined;
		expect(
			sameBytes(reportBefore, reportAfter),
			"A failed close must not rewrite the report (no done receipt produced)",
		).toBeTruthy();
		// Retried after writing works again: this time it must really settle.
		repairLedger();
		const retried = await rt.finishTask("boss", id, {
			outcome: "done",
			summary: "Acceptance after recovery",
		});
		expect(
			retried.ok,
			`Finishing must succeed after ledger recovery: ${JSON.stringify(retried)}`,
		).toBeTruthy();
		expect(
			!ledgerIds(fixture.paths).includes(id),
			"After a successful retry the line must actually be deleted",
		).toBeTruthy();
		expect(
			!rt.assignedTasks.has(id),
			"After a successful retry it must also be removed from memory",
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/H4-Callback misses markDirty: memory and disk must still be consistent; must not treat ghost changes as successful sync", async () => {
	const fixture = freshProject("ledger-mutation-forgot-dirty");
	const paths = stewardPaths(fixture.dir);
	seedLedger(paths, [
		{
			taskId: "t-forgot-dirty",
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "seed body",
			state: "pending_review",
			createdAt: 1,
		},
	]);
	const store = new TaskStore(paths, { retry: NO_RETRY });
	store.load();
	// Simulate a human mistake: records are changed but markDirty is forgotten (easiest to miss on the last of many batched row edits).
	// Once `applied:true` is a lie, the caller proceeds on a "already in effect" conclusion.
	const ghost = store.mutate((tasks) => {
		const rec = tasks.get("t-forgot-dirty");
		if (rec) rec.text = "Modified body";
		return "changed";
	});
	expect(
		ghost.applied,
		`When the record is actually changed, applied:true must be returned: ${JSON.stringify(ghost)}`,
	).toBe(true);
	expect(
		readTaskLedger(paths).get("t-forgot-dirty")?.text,
		`Changes that miss calling markDirty must also be persisted (otherwise applied:true is a ghost): on disk ${JSON.stringify(readTaskLedger(paths).get("t-forgot-dirty")?.text)}`,
	).toBe("Modified body");
	expect(
		store.records.get("t-forgot-dirty")?.text,
		`memory must not stay at the old value: ${JSON.stringify(store.records.get("t-forgot-dirty")?.text)}`,
	).toBe("Modified body");
});
it("task-ledger-persist/H4b-Forgot markDirty on nested fields/array members: the write is still detected and persisted", () => {
	const fixture = freshProject("ledger-mutation-tracked-nested");
	const paths = stewardPaths(fixture.dir);
	seedLedger(paths, [
		{
			taskId: "t-forgot-nested",
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "seed body",
			state: "pending_review",
			createdAt: 1,
			notes: ["first note"],
			plan: {
				steps: [
					{ title: "step a", status: "pending" },
					{ title: "step b", status: "pending" },
				],
				updatedAt: 1,
				revision: 1,
			},
		},
	]);
	const store = new TaskStore(paths, { retry: NO_RETRY });
	store.load();
	// Only nested objects/arrays are touched and markDirty is forgotten: an in-place comparison of the record's top-level fields would see nothing.
	const res = store.mutate((tasks) => {
		const rec = expectDefined(tasks.get("t-forgot-nested"), "seeded record");
		rec.notes?.push("second note");
		const secondStep = rec.plan?.steps[1];
		if (secondStep) secondStep.status = "done";
		return "nested changed";
	});
	expect(
		res.applied,
		`A nested change must still count as applied: ${JSON.stringify(res)}`,
	).toBe(true);
	const onDisk = readTaskLedger(paths).get("t-forgot-nested");
	expect(
		onDisk?.notes,
		`An array member appended without markDirty must be persisted: ${JSON.stringify(onDisk?.notes)}`,
	).toEqual(["first note", "second note"]);
	expect(
		onDisk?.plan?.steps[1]?.status,
		`A nested field written without markDirty must be persisted: ${JSON.stringify(onDisk?.plan)}`,
	).toBe("done");
	expect(
		store.records.get("t-forgot-nested")?.notes,
		`memory must not stay at the old value either: ${JSON.stringify(store.records.get("t-forgot-nested")?.notes)}`,
	).toEqual(["first note", "second note"]);
});
it("task-ledger-persist/H4c-Forgot markDirty on map-level set/delete: the row move is still persisted", () => {
	const fixture = freshProject("ledger-mutation-tracked-map");
	const paths = stewardPaths(fixture.dir);
	seedLedger(paths, [
		{
			taskId: "t-moved-from",
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "seed body",
			state: "pending_review",
			createdAt: 1,
		},
	]);
	const store = new TaskStore(paths, { retry: NO_RETRY });
	store.load();
	const res = store.mutate((tasks) => {
		const rec = expectDefined(tasks.get("t-moved-from"), "seeded record");
		tasks.delete("t-moved-from");
		tasks.set("t-moved-to", { ...rec, taskId: "t-moved-to" });
		return "moved";
	});
	expect(
		res.applied,
		`A map-level move must still count as applied: ${JSON.stringify(res)}`,
	).toBe(true);
	expect(
		[...ledgerIds(paths)].sort(),
		`delete/set without markDirty must be persisted: ${JSON.stringify(ledgerIds(paths))}`,
	).toEqual(["t-moved-to"]);
	expect(
		readTaskLedger(paths).get("t-moved-to")?.text,
		"the moved row must keep its body",
	).toBe("seed body");
	expect(
		[store.records.has("t-moved-from"), store.records.has("t-moved-to")],
		`memory must follow the move: ${JSON.stringify([...store.records.keys()])}`,
	).toEqual([false, true]);
});
it("task-ledger-persist/H4d-Read-only callback: no ledger rewrite, and iteration/mutation views stay consistent with disk", () => {
	const fixture = freshProject("ledger-mutation-readonly-callback");
	const paths = stewardPaths(fixture.dir);
	seedLedger(paths, [
		{
			taskId: "t-read-a",
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "a",
			state: "pending_review",
			createdAt: 1,
		},
		{
			taskId: "t-read-b",
			target: "w2",
			assigner: "w1",
			assignerLabel: "w1",
			text: "b",
			state: "queued",
			createdAt: 2,
		},
	]);
	const store = new TaskStore(paths, { retry: NO_RETRY });
	store.load();
	const before = ledgerBytes(paths);
	const inodeBefore = statSync(paths.tasks).ino;
	// Walking every read view (`size`/`has`/`get`/`keys`/`values`/`entries`/`for..of`/`forEach`) must not look like a change: no write, and memory is refreshed from disk.
	const res = store.mutate((tasks) => {
		const ids = [...tasks.keys()];
		const iterated = [...tasks];
		const values = [...tasks.values()];
		const visited: string[] = [];
		tasks.forEach((rec, taskId) => visited.push(`${taskId}:${rec.text}`));
		expect(tasks.size).toBe(2);
		expect(tasks.has("t-read-missing")).toBe(false);
		expect(tasks.get("t-read-missing")).toBe(undefined);
		expect(ids.sort()).toEqual(["t-read-a", "t-read-b"]);
		expect(iterated.map(([taskId]) => taskId).sort()).toEqual(["t-read-a", "t-read-b"]);
		expect(values.map((rec) => rec.text).sort()).toEqual(["a", "b"]);
		expect(visited.sort()).toEqual(["t-read-a:a", "t-read-b:b"]);
		return iterated.length;
	});
	expect(res.applied, `a read-only callback must still be applied: ${JSON.stringify(res)}`).toBe(true);
	expect(
		sameBytes(before, ledgerBytes(paths)),
		"a callback that changed nothing must not rewrite the ledger",
	).toBeTruthy();
	expect(
		statSync(paths.tasks).ino,
		"a callback that changed nothing must not re-create the file (atomic write renames a new inode in)",
	).toBe(inodeBefore);
	expect(
		store.records.size,
		"memory is still refreshed from the ledger read inside the lock",
	).toBe(2);
});
it("task-ledger-persist/H4e-Callback throws after mutating: nothing is persisted, memory is not half-updated, and the next mutation stays consistent", () => {
	const fixture = freshProject("ledger-mutation-rollback");
	const paths = stewardPaths(fixture.dir);
	seedLedger(paths, [
		{
			taskId: "t-rollback",
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "original",
			state: "pending_review",
			createdAt: 1,
			notes: ["kept"],
		},
	]);
	const store = new TaskStore(paths, { retry: NO_RETRY });
	store.load();
	const before = ledgerBytes(paths);
	expect(() =>
		store.mutate((tasks) => {
			const rec = expectDefined(tasks.get("t-rollback"), "seeded record");
			rec.text = "half-written";
			rec.notes?.push("lost");
			throw new Error("boom");
		}),
		"a business failure inside the callback must reach the caller unchanged",
	).toThrowError("boom");
	expect(
		sameBytes(before, ledgerBytes(paths)),
		"a failed callback must leave the ledger bytes untouched (no half-applied write)",
	).toBeTruthy();
	expect(
		store.records.get("t-rollback")?.text,
		`memory must not be half-updated: ${JSON.stringify(store.records.get("t-rollback")?.text)}`,
	).toBe("original");
	// The next mutation re-reads the ledger inside the lock: it must build on the disk state, not on the discarded in-callback edits.
	const retried = store.mutate((tasks) => {
		const rec = expectDefined(tasks.get("t-rollback"), "record after rollback");
		expect(rec.text, "a rolled-back edit must not leak into the next callback").toBe("original");
		expect(rec.notes).toEqual(["kept"]);
		rec.text = "recovered";
		return "ok";
	});
	expect(retried.applied, `the next clean mutation must be applied: ${JSON.stringify(retried)}`).toBe(true);
	expect(readTaskLedger(paths).get("t-rollback")?.text).toBe("recovered");
});
it("task-ledger-persist/I4a-Other terminal already finished (row deleted): done receipt must not be registered, and still returns to original dispatcher (boss / original minister)", async () => {
	// Scene A1: the original dispatcher is boss (carrying the cross-level critical too, proving "an unregistered header must not drop the escalation reason").
	const fixture = freshProject("ledger-noop-stale-boss");
	buildTeam(fixture);
	const taskId = "t-20261203140000-noop-boss";
	const otherId = "t-20261203140001-noop-other";
	const other = noopRow(fixture.paths, {
		taskId: otherId,
		target: "w2",
		assigner: "boss",
	});
	seedLedger(fixture.paths, [
		noopRow(fixture.paths, { taskId, target: "w1", assigner: "boss" }),
		other,
	]);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-noop-boss",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	const observations = { ...observeDelivery(rt), warnings };
	const pendingEntry = {
		taskId,
		target: "w1",
		assigner: "boss",
		text: "no-op receipt",
		cancellation: new AbortController(),
	};
	rt.pending.set(taskId, pendingEntry);
	rt.concurrentTasks.add(taskId);
	const member = expectDefined(
		rt.team.members.w1,
		"Precondition: member must exist",
	);
	try {
		// Another foreground settles it: this row is deleted from disk leaving only the foreign order, so this process cannot see it after the reload.
		seedLedger(fixture.paths, [other]);
		expect(
			!readTaskLedger(fixture.paths).has(taskId),
			"Precondition: this row on disk was already deleted by another instance's finish",
		).toBeTruthy();
		const beforeBytes = ledgerBytes(fixture.paths);
		rt.delivery.deliverReport(member, {
			kind: "report",
			generation: member.generation ?? 1,
			reportKind: "done",
			// A worker's critical escalation must carry both severity and reason to take workerCriticalEscalate;
			// both headers (delivered for acceptance / delivery unrecorded) rely on criticalNote to carry that reason.
			escalate: true,
			severity: "critical",
			reason: "Data-corruption-level risk",
			taskId,
			text: "I4a submit report body",
		});
		assertUnregisteredDone(observations, {
			extraText: "critical escalation reason: Data-corruption-level risk",
		});
		assertNotSettled(observations);
		// Back to the original dispatcher: assigner=boss still takes the direct-to-boss branch.
		expect(
			observations.announced.length === 1 &&
				!observations.inserts.some((i) => i.text.includes("[report/done")),
			`Original dispatcher is boss, done receipt must still be delivered to boss (only escalation CC allowed in inserts): ${JSON.stringify(
				{
					a: observations.announced.length,
					i: observations.inserts.map((i) => i.name),
				},
			)}`,
		).toBeTruthy();
		expect(
			expectDefined(
				observations.announced[0],
				"Precondition: observations.announced[0] must exist",
			).opts?.settlesTask,
			`When unregistered, settlesTask must be false: ${JSON.stringify(expectDefined(observations.announced[0], "precondition: observations.announced[0] must exist").opts)}`,
		).toBe(false);
		expect(rt.pending.get(taskId), "pending entries must not be removed").toBe(
			pendingEntry,
		);
		expect(
			rt.concurrentTasks.has(taskId),
			"concurrentTasks must not be deleted",
		).toBeTruthy();
		expect(
			sameBytes(ledgerBytes(fixture.paths), beforeBytes),
			"ledger must remain byte-for-byte unchanged on no-op",
		).toBeTruthy();
		expect(
			!readTaskLedger(fixture.paths).has(taskId),
			"This order still absent on disk (must not be written out of thin air)",
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/I4a2-Other terminal already finished (row deleted) + original dispatcher is minister: receipt still returns to that minister (not relying on upOf and not dropping)", async () => {
	const fixture = freshProject("ledger-noop-stale-mgr");
	buildTeam(fixture);
	// Hire another department's manager as the dispatcher: it differs from `upOf(team, w1)=Lao Zhou`, proving the fallback really follows the snapshot.
	hireMembers(fixture.team, fixture.paths, [
		{
			name: "m_rev",
			codename: "Lin Qing",
			role: "manager",
			department: "Review department",
		},
	]);
	saveTeam(fixture.paths, fixture.team);
	const taskId = "t-20261203140500-noop-mgr";
	const otherId = "t-20261203140501-noop-other";
	const other = noopRow(fixture.paths, {
		taskId: otherId,
		target: "w2",
		assigner: "boss",
	});
	seedLedger(fixture.paths, [
		noopRow(fixture.paths, {
			taskId,
			target: "w1",
			assigner: "m_rev",
			department: "Review department",
		}),
		other,
	]);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-noop-mgr",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	const observations = { ...observeDelivery(rt), warnings };
	const member = expectDefined(
		rt.team.members.w1,
		"Precondition: member must exist",
	);
	try {
		seedLedger(fixture.paths, [other]);
		const beforeBytes = ledgerBytes(fixture.paths);
		rt.delivery.deliverReport(member, {
			kind: "report",
			generation: member.generation ?? 1,
			reportKind: "done",
			escalate: false,
			taskId,
			text: "I4a2 submit report body",
		});
		assertUnregisteredDone(observations);
		expect(
			observations.announced.length,
			`non-skip-level dispatch where dispatcher is not boss must not use boss direct delivery: ${JSON.stringify(observations.announced)}`,
		).toBe(0);
		expect(
			observations.inserts.length === 1 &&
				expectDefined(
					observations.inserts[0],
					"Precondition: observations.inserts[0] must exist",
				).name === "m_rev",
			`stale receipt must go back to the original dispatcher m_rev (not m_fix given by upOf): ${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBeTruthy();
		expect(
			sameBytes(ledgerBytes(fixture.paths), beforeBytes),
			"ledger must remain byte-for-byte unchanged on no-op",
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/I4b-Reassignment (target changed to w2): must not misdeliver via snapshot; route by unassociated (upOf), and disk row target/state unchanged", async () => {
	const fixture = freshProject("ledger-noop-reassign");
	buildTeam(fixture);
	hireMembers(fixture.team, fixture.paths, [
		{
			name: "m_rev",
			codename: "Lin Qing",
			role: "manager",
			department: "Review department",
		},
	]);
	saveTeam(fixture.paths, fixture.team);
	const taskId = "t-20261203142000-reassign";
	const original = noopRow(fixture.paths, {
		taskId,
		target: "w1",
		assigner: "m_rev",
		department: "Review department",
	});
	const otherId = "t-20261203142001-reassign-other";
	const other = noopRow(fixture.paths, {
		taskId: otherId,
		target: "w2",
		assigner: "boss",
	});
	seedLedger(fixture.paths, [original, other]);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-noop-reassign",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	const observations = { ...observeDelivery(rt), warnings };
	const member = expectDefined(
		rt.team.members.w1,
		"Precondition: member must exist",
	);
	try {
		// Reassigned: the same taskId now targets w2.
		seedLedger(fixture.paths, [{ ...original, target: "w2" }, other]);
		const beforeBytes = ledgerBytes(fixture.paths);
		rt.delivery.deliverReport(member, {
			kind: "report",
			generation: member.generation ?? 1,
			reportKind: "done",
			escalate: false,
			taskId,
			text: "I4b submit report body",
		});
		assertUnregisteredDone(observations);
		expect(
			observations.announced.length,
			`Reassignment scenario must not use boss direct delivery: ${JSON.stringify(observations.announced)}`,
		).toBe(0);
		// The snapshot row originally had target=w1 (the sender's), but it no longer exists on disk — the snapshot must not be used to deliver it wrongly to m_rev.
		expect(
			observations.inserts.length === 1 &&
				expectDefined(
					observations.inserts[0],
					"Precondition: observations.inserts[0] must exist",
				).name === "m_fix",
			`Reassignment scenario must route to upOf=Lao Zhou (m_fix) per unrelated routing, must not misdeliver to m_rev: ${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBeTruthy();
		expect(
			sameBytes(ledgerBytes(fixture.paths), beforeBytes),
			"ledger must remain byte-for-byte unchanged on no-op",
		).toBeTruthy();
		const row = readTaskLedger(fixture.paths).get(taskId);
		expect(
			row?.target,
			`On-disk target must not be rewritten: ${JSON.stringify(row)}`,
		).toBe("w2");
		expect(
			row?.state,
			`On-disk state must not be rewritten: ${JSON.stringify(row)}`,
		).toBe("active");
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/I6-Registration succeeded but reload snapshot lacks this row (rework rebuild): settled only trusts in-lock result, still needs doneHint/settle barrier, routing by in-lock row", async () => {
	const fixture = freshProject("ledger-registered-after-reload");
	buildTeam(fixture);
	hireMembers(fixture.team, fixture.paths, [
		{
			name: "m_rev",
			codename: "Lin Qing",
			role: "manager",
			department: "Review department",
		},
	]);
	saveTeam(fixture.paths, fixture.team);
	const taskId = "t-20261203150000-rework-rebuild";
	const otherId = "t-20261203150001-rework-other";
	const other = noopRow(fixture.paths, {
		taskId: otherId,
		target: "w2",
		assigner: "boss",
	});
	// The taskId was not on disk: simulate it being settled and deleted by another foreground while rework has not rebuilt the row yet.
	seedLedger(fixture.paths, [other]);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-rework-rebuild",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	const observations = { ...observeDelivery(rt), warnings };
	// Barrier parameter observation point: on direct member delivery settlesTask goes through waitBarriers.intercept.
	const intercepted: InterceptRecord[] = [];
	const realIntercept = rt.waitBarriers.intercept.bind(rt.waitBarriers);
	rt.waitBarriers.intercept = (owner, opts) => {
		intercepted.push({ owner, opts });
		return realIntercept(owner, opts);
	};
	const member = expectDefined(
		rt.team.members.w1,
		"Precondition: member must exist",
	);
	// Deterministic interleaving: wrap the **real** reload (never stop it to fake a state), and after the reload but before the mutation reads the disk,
	// let enqueueTrackedRework write that same taskId's row back to disk — the mutation then really reads it and really writes.
	const realReload = rt.tasks.reloadAssignedTasks.bind(rt.tasks);
	let reloads = 0;
	rt.tasks.reloadAssignedTasks = (force) => {
		realReload(force);
		if (reloads++ === 0) {
			seedLedger(fixture.paths, [
				noopRow(fixture.paths, {
					taskId,
					target: "w1",
					assigner: "m_rev",
					department: "Review department",
				}),
				other,
			]);
		}
	};
	const pendingEntry = {
		taskId,
		target: "w1",
		assigner: "m_rev",
		text: "I6 submit report body after rework rebuild",
		cancellation: new AbortController(),
	};
	rt.pending.set(taskId, pendingEntry);
	rt.concurrentTasks.add(taskId);
	try {
		expect(
			!readTaskLedger(fixture.paths).has(taskId),
			"Precondition: at reload time this row truly was not on disk",
		).toBeTruthy();
		rt.delivery.deliverReport(member, {
			kind: "report",
			generation: member.generation ?? 1,
			reportKind: "done",
			escalate: false,
			taskId,
			text: "I6 submit report body after rework rebuild",
		});
		// (1) The real reload ran, and inside the lock the registered callback really read the rebuilt row and really persisted it.
		expect(
			reloads,
			`Must go through real reload: reloads=${reloads}`,
		).toBeGreaterThanOrEqual(1);
		const ledged = readTaskLedger(fixture.paths).get(taskId);
		expect(
			ledged?.state,
			`On disk it must already be registered as pending_review: ${JSON.stringify(ledged)}`,
		).toBe("pending_review");
		expect(
			ledged?.reportedDone,
			`On-disk reportedDone must be true: ${JSON.stringify(ledged)}`,
		).toBe(true);
		expect(
			ledged?.lastReportText,
			`On-disk lastReportText must be this round's body: ${JSON.stringify(ledged?.lastReportText)}`,
		).toBe("I6 submit report body after rework rebuild");
		// (2) settled=true: the header says "delivered for acceptance" and not "delivery unrecorded", and the body carries doneHint.
		expect(
			observations.inserts.length,
			`Must have exactly one member direct delivery: ${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBe(1);
		expect(
			observations.announced.length,
			`Dispatcher is m_rev, must not use boss direct delivery: ${JSON.stringify(observations.announced)}`,
		).toBe(0);
		// (3) Routed to the in-lock row's assigner (the snapshot lacks this row, so the old logic would use upOf = Lao Zhou).
		expect(
			expectDefined(
				observations.inserts[0],
				"Precondition: observations.inserts[0] must exist",
			).name,
			`Must route to m_rev by the in-lock row: ${expectDefined(observations.inserts[0], "precondition: observations.inserts[0] must exist").name}`,
		).toBe("m_rev");
		const text = expectDefined(
			observations.inserts[0],
			"Precondition: observations.inserts[0] must exist",
		).text;
		expect(
			text.includes("[report/done"),
			`still uses the done header: ${text}`,
		).toBeTruthy();
		expect(
			text.includes("submitted for acceptance"),
			`when settled=true, header must say "submit for acceptance": ${text}`,
		).toBeTruthy();
		expect(
			!text.includes("delivery unregistered"),
			`when settled=true, no unregistered note may appear: ${text}`,
		).toBeTruthy();
		expect(
			text.includes(`finish_task({ taskId: "${taskId}" })`),
			`settled=true must have doneHint: ${text}`,
		).toBeTruthy();
		// The barrier closes on settled alone.
		expect(
			intercepted.length,
			`Must have exactly one barrier param: ${intercepted.length}`,
		).toBe(1);
		expect(
			expectDefined(intercepted[0], "Precondition: intercepted[0] must exist")
				.opts?.settlesTask,
			`when settled=true, settlesTask must be true: ${JSON.stringify(expectDefined(intercepted[0], "precondition: intercepted[0] must exist").opts)}`,
		).toBe(true);
		// (4) pending / concurrent are cleared.
		expect(
			!rt.pending.has(taskId),
			"After settlement, the pending entry must be removed",
		).toBeTruthy();
		expect(
			!rt.concurrentTasks.has(taskId),
			"After settlement, concurrentTasks must delete that id",
		).toBeTruthy();
		// (6) No "unrecorded / unsettled" warnings at all.
		expect(
			warnings.length,
			`No warnings on successful registration: ${JSON.stringify(warnings)}`,
		).toBe(0);
		void pendingEntry;
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
