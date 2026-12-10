/**
 * Domain B (`task-ledger-persist`): normal and racing paths for lock busy / finish / rework / receipts.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim.
 * Shared fixtures live in `_ledger-fixture.ts`, cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { ProjectBusyError } from "../../src/project/lock.ts";
import { reportFile, stewardPaths } from "../../src/project/paths.ts";
import { loadTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import {
	readTaskLedger,
	TaskLedgerUnpersistedError,
	TaskStore,
	writeTaskLedger,
} from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import {
	assertTalkDelivered,
	breakLedgerWrite,
	buildTeam,
	doneOutcome,
	expectDefined,
	failureOf,
	failureOfSync,
	holdLockElsewhere,
	ledgerBytes,
	ledgerIds,
	NO_RETRY,
	observeDelivery,
	runSnapshot,
	runtimeInternals,
	sameBytes,
	seedLedger,
	stubPool,
	unpersistedReason,
} from "./_ledger-fixture.ts";

// ---------------------------------------------------------------- A. Normal path

it("task-ledger-persist/A1-normal: create task succeeds without contention, disk and memory consistent, and no unpersisted warning produced", async () => {
	const fixture = freshProject("ledger-ok");
	buildTeam(fixture);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-ok",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	try {
		const created = await rt.createTask("w1", "Normal order creation");
		const taskId = created.taskId;
		expect(
			warnings.length,
			`Normal path must not warn: ${JSON.stringify(warnings)}`,
		).toBe(0);
		expect(
			ledgerIds(fixture.paths).includes(taskId),
			`It must actually be written to disk: ${JSON.stringify(ledgerIds(fixture.paths))}`,
		).toBeTruthy();
		expect(
			rt.assignedTasks.has(taskId),
			"In-memory ledger must match disk",
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/A2-normal: next call succeeds naturally after lock release, memory does not advance before disk write succeeds", async () => {
	const fixture = freshProject("ledger-ok-retry");
	buildTeam(fixture);
	seedLedger(fixture.paths, [
		{
			taskId: "t-keep-normal",
			target: "w2",
			assigner: "boss",
			assignerLabel: "boss",
			text: "Another's task",
			state: "pending_review",
			reportPath: reportFile(fixture.paths, "t-keep-normal"),
			createdAt: 1,
			lastReportText: "Another's task submit report body",
			reportedDone: true,
		},
	]);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-ok-retry",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	const lock = await holdLockElsewhere(fixture.paths);
	expect(
		lock.ok,
		"Precondition: the child process must actually hold the project lock (otherwise this test case tests nothing)",
	).toBeTruthy();
	try {
		// A non-strict mutate degrades when the lock is busy (callback not run, disk untouched, memory untouched).
		let ran = 0;
		const degraded = rt.tasks.mutateAssignedTasks(
			(tasks, markDirty) => {
				ran += 1;
				tasks.set("t-should-not-appear", {
					taskId: "t-should-not-appear",
					target: "w1",
					assigner: "boss",
					assignerLabel: "boss",
					text: "Changes that should not land on lock busy",
					state: "active",
					reportPath: reportFile(fixture.paths, "t-should-not-appear"),
					createdAt: 2,
				});
				markDirty();
				return "applied";
			},
			{ retry: NO_RETRY },
		);
		expect(
			degraded.applied,
			`degradation must explicitly return applied:false when lock is busy: ${JSON.stringify(degraded)}`,
		).toBe(false);
		expect(
			unpersistedReason(degraded),
			`degradation reason must be busy when lock is busy: ${JSON.stringify(degraded)}`,
		).toBe("busy");
		expect(
			ran,
			`callback must not execute on lock-busy degradation (actually executed ${ran} times)`,
		).toBe(0);
		expect(
			!rt.assignedTasks.has("t-should-not-appear"),
			"On lock busy memory must not advance either (otherwise it is a ghost task)",
		).toBeTruthy();
		expect(
			!ledgerIds(fixture.paths).includes("t-should-not-appear"),
			"On lock busy this entry must not exist on disk either",
		).toBeTruthy();
		expect(
			warnings.some((text) => text.includes("nothing was persisted this time")),
			`lock busy must warn "not persisted": ${JSON.stringify(warnings)}`,
		).toBeTruthy();
		// A foreign order survives field by field (neither a write failure nor a busy lock may overwrite someone else's whole ledger).
		const keep = readTaskLedger(fixture.paths).get("t-keep-normal");
		expect(
			keep?.lastReportText,
			`another person's task body must remain unchanged: ${JSON.stringify(keep)}`,
		).toBe("Another's task submit report body");
	} finally {
		await lock.release();
	}
	// After the lock is released the same change really lands on disk.
	const now = rt.tasks.mutateAssignedTasks(
		(tasks, markDirty) => {
			tasks.set("t-now-applied", {
				taskId: "t-now-applied",
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "Land after the lock is released",
				state: "active",
				reportPath: reportFile(fixture.paths, "t-now-applied"),
				createdAt: 3,
			});
			markDirty();
			return "applied";
		},
		{ retry: NO_RETRY },
	);
	expect(
		now.applied,
		`callback must actually execute and persist after lock release: ${JSON.stringify(now)}`,
	).toBe(true);
	expect(
		now.applied === true && now.value === "applied",
		`Success branch must bring back callback result: ${JSON.stringify(now)}`,
	).toBeTruthy();
	expect(
		ledgerIds(fixture.paths).includes("t-now-applied"),
		"After the lock is released the change must be written to disk",
	).toBeTruthy();
	expect(
		ledgerIds(fixture.paths).includes("t-keep-normal"),
		"Another's task must not be overwritten wholesale",
	).toBeTruthy();
	rt.stop();
});
// ---------------------------------------------------------------- B. real entry points: strict task creation

it("task-ledger-persist/B1-lock busy create: createTask throws a retryable error, no such id on disk, no residue in memory, no pending/worktree leak", async () => {
	const fixture = freshProject("ledger-create-busy");
	buildTeam(fixture);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-create-busy",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	const lock = await holdLockElsewhere(fixture.paths);
	expect(
		lock.ok,
		"Precondition: the child process must actually hold the project lock",
	).toBeTruthy();
	const before = ledgerBytes(fixture.paths);
	const taskId = "t-20261203120000-create-busy";
	try {
		const error = await failureOf(async () => {
			await rt.createTask(
				"w1",
				"Create task on lock busy",
				"boss",
				undefined,
				undefined,
			);
		}, "Expected to throw");
		expect(
			error,
			"On lock busy task creation must fail (must not return a success receipt masking the lack of persistence)",
		).not.toBe(undefined);
		expect(
			error instanceof TaskLedgerUnpersistedError,
			`Task creation must throw a retryable ledger error: ${error?.name}: ${error?.message}`,
		).toBeTruthy();
		expect(
			unpersistedReason(error),
			`Reason should be lock busy: ${unpersistedReason(error)}`,
		).toBe("busy");
		expect(
			error.message.includes("nothing was persisted this time") &&
				error.message.includes("please retry later"),
			`Message must clearly state not persisted and retryable: ${error.message}`,
		).toBeTruthy();
		expect(
			error.cause instanceof ProjectBusyError,
			`ProjectBusyError must be preserved as the cause: ${error.cause}`,
		).toBeTruthy();
		expect(
			!ledgerIds(fixture.paths).includes(taskId),
			"This taskId must not appear on disk",
		).toBeTruthy();
		expect(
			ledgerBytes(fixture.paths),
			"The ledger on disk must be byte-for-byte unchanged",
		).toBe(before);
		expect(
			rt.pending.size,
			`must not leave pending residue: ${JSON.stringify([...rt.pending.keys()])}`,
		).toBe(0);
		expect(
			rt.taskPromises.size === 0 && rt.taskQueues.size === 0,
			"Must not leave round/queue residue",
		).toBeTruthy();
		expect(
			rt.assignedTasks.size,
			`the in-memory ledger must not retain this entry: ${JSON.stringify([...rt.assignedTasks.keys()])}`,
		).toBe(0);
	} finally {
		await lock.release();
		await rt.stopAndWait();
		rt.stop();
	}
});
// ---------------------------------------------------------------- C. real entry points: settling

it("task-ledger-persist/C1-lock busy finish: finishTask does not falsely report done, row still on disk, memory consistent, retry succeeds after release", async () => {
	const fixture = freshProject("ledger-finish-busy");
	buildTeam(fixture);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-finish-busy",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = async () => ({ status: "done", text: "Initial draft" });
	const taskId = "t-20261203120000-finish-busy";
	try {
		await rt.insert("w1", "close lock busy", { taskId });
		await rt.settlePending(3000);
		const lock = await holdLockElsewhere(fixture.paths);
		expect(
			lock.ok,
			"Precondition: the child process must actually hold the project lock",
		).toBeTruthy();
		try {
			const res = await rt.finishTask("boss", taskId, {
				outcome: "done",
				summary: "Acceptance on lock busy",
			});
			expect(
				!res.ok,
				`finish must not report success when lock is busy: ${JSON.stringify(res)}`,
			).toBeTruthy();
			expect(
				res.ok === true && res.outcome === "done",
				`must not return done success semantics: ${JSON.stringify(res)}`,
			).toBe(false);
			expect(
				res.message.includes("nothing was persisted this time"),
				`The failure message must clearly state that it was not persisted: ${res.message}`,
			).toBeTruthy();
			expect(
				warnings.some((text) =>
					text.includes("nothing was persisted this time"),
				),
				`Finishing must also alert: ${JSON.stringify(warnings)}`,
			).toBeTruthy();
			expect(
				ledgerIds(fixture.paths).includes(taskId),
				"The row on disk must still exist (must not falsely report as closed)",
			).toBeTruthy();
			expect(
				readTaskLedger(fixture.paths).get(taskId)?.state,
				"Status on disk must not be advanced",
			).toBe("pending_review");
			expect(
				rt.assignedTasks.get(taskId)?.state,
				"In-memory ledger must match disk (must not delete before write)",
			).toBe("pending_review");
			expect(
				rt.assignedTasksOf("w1").some((rec) => rec.taskId === taskId),
				"The task must still be in member [TASKS]",
			).toBeTruthy();
			expect(
				!existsSync(reportFile(fixture.paths, taskId)) ||
					!readFileSync(reportFile(fixture.paths, taskId), "utf8").includes(
						"Acceptance on lock busy",
					),
				"On lock busy failure the acceptance conclusion must not be written into the report",
			).toBeTruthy();
		} finally {
			await lock.release();
		}
		const retried = await rt.finishTask("boss", taskId, {
			outcome: "done",
			summary: "Acceptance passes after the lock is released",
		});
		expect(
			retried.ok,
			`finish must succeed after lock release: ${JSON.stringify(retried)}`,
		).toBeTruthy();
		expect(
			!ledgerIds(fixture.paths).includes(taskId),
			"After the lock is released the line must actually be deleted from disk",
		).toBeTruthy();
		expect(
			rt.assignedTasksOf("w1").length,
			"In-memory ledger must also be deleted in sync",
		).toBe(0);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
// ---------------------------------------------------------------- C2. reactivated by another foreground while settling waits

it("task-ledger-persist/C2-Another frontend rejects during finish wait period and reactivates: if row fingerprint mismatch inside lock, do not delete row, do not write report", async () => {
	const fixture = freshProject("ledger-finish-reactivated");
	buildTeam(fixture);
	const taskId = "t-20261207160000-finish-reactivated";
	seedLedger(fixture.paths, [
		{
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "reactivated during the waiting period",
			state: "active",
			reportPath: reportFile(fixture.paths, taskId),
			createdAt: 1,
			generation: 1,
			run: runSnapshot({
				sessionId: "sess-finish-reactivated",
				acceptedAt: 1,
				started: { at: 2 },
			}),
		},
	]);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-finish-reactivated",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const pendingEntry = {
		taskId,
		target: "w1",
		assigner: "boss",
		text: "reactivated during the waiting period",
		cancellation: new AbortController(),
	};
	rt.pending.set(taskId, pendingEntry);
	rt.writers.set(taskId, "w1");
	let abortCalled = false;
	// Phase 1's 5s abort wait is exactly the two-foreground window: let "another foreground" complete rework_task's ledger reactivation here.
	// The old implementation only re-checked "is the row still there" inside the lock, so it deleted this freshly reactivated row as if it were the old one.
	rt.pool.abort = async () => {
		abortCalled = true;
		const ledger = readTaskLedger(fixture.paths);
		const row = expectDefined(
			ledger.get(taskId),
			"Precondition: row must exist",
		);
		row.state = "active";
		row.reportedDone = false;
		row.lastReworkText = "Rejected: please add tests";
		row.run = {
			sessionId: "sess-other",
			sender: "boss",
			generation: 1,
			acceptedAt: 3,
			started: { at: 4 },
		};
		writeTaskLedger(fixture.paths, ledger);
	};
	try {
		const res = await rt.finishTask("boss", taskId, { outcome: "cancelled" });
		expect(
			abortCalled,
			"Precondition: finish must actually go through the abort window",
		).toBeTruthy();
		expect(
			!res.ok,
			`Finishing after reactivation during the wait must not report success: ${JSON.stringify(res)}`,
		).toBeTruthy();
		expect(
			res.message.includes("sent back for rework") &&
				res.message.includes("reactivated"),
			`Rejection message must state the row was modified by another frontend: ${res.message}`,
		).toBeTruthy();
		const row = readTaskLedger(fixture.paths).get(taskId);
		expect(
			row?.lastReworkText,
			`a just-reactivated row must not be deleted by the old snapshot: ${JSON.stringify(row)}`,
		).toBe("Rejected: please add tests");
		expect(
			!existsSync(reportFile(fixture.paths, taskId)),
			"Conflict finish must not write report (report would treat the just-reactivated round as finished)",
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
// ---------------------------------------------------------------- D. real entry points: rework / receipts / roster

it("task-ledger-persist/D1-Lock busy rework: sendTalk explicitly fails (no delivery/no enqueue/no disk change), after release rework truly persists and delivers", async () => {
	const fixture = freshProject("ledger-rework-busy");
	buildTeam(fixture);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-rework-busy",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	const prompts: string[] = [];
	let runs = 0;
	rt.pool.runTask = async (_name, prompt) => {
		runs += 1;
		prompts.push(prompt);
		return doneOutcome("Done");
	};
	observations.prompts = prompts;
	const taskId = "t-20261203120000-rework-busy";
	try {
		await rt.insert("w1", "Rework lock busy", { taskId });
		await rt.settlePending(3000);
		expect(
			readTaskLedger(fixture.paths).get(taskId)?.state,
			"Precondition: enter pending_review first",
		).toBe("pending_review");
		const runsBefore = runs;
		const before = ledgerBytes(fixture.paths);
		const lock = await holdLockElsewhere(fixture.paths);
		expect(
			lock.ok,
			"Precondition: the child process must actually hold the project lock",
		).toBeTruthy();
		try {
			// Real entry: a manager sends it back. The rework activation and the run snapshot must persist in one go; if they cannot, it must fail explicitly.
			const talk = await rt.reworkTask(
				"boss",
				taskId,
				"Rejected: please add tests",
			);
			expect(
				!talk.ok,
				`rework must explicitly fail when lock is busy (must not return success while only sending the message): ${JSON.stringify(talk)}`,
			).toBeTruthy();
			expect(
				talk.message.includes(taskId),
				`The failure message must include taskId: ${talk.message}`,
			).toBeTruthy();
			expect(
				talk.message.includes("ledger was not persisted"),
				`The failure message must clearly state that the ledger was not persisted: ${talk.message}`,
			).toBeTruthy();
			expect(
				talk.message.includes("was not sent"),
				`The failure message must clearly state that the message was not sent: ${talk.message}`,
			).toBeTruthy();
			expect(
				!/reason=/.test(talk.message),
				`must not throw an English reason code at the caller: ${talk.message}`,
			).toBeTruthy();
			expect(
				observations.inserts.length,
				`When not persisted, not a single message may be delivered: ${JSON.stringify(observations.inserts.map((i) => i.name))}`,
			).toBe(0);
			expect(
				runs,
				`When not persisted, must not start a rework round: runs ${runsBefore} → ${runs}`,
			).toBe(runsBefore);
			expect(
				!rt.pending.has(taskId),
				"Must not hold an in-memory pending when not persisted",
			).toBeTruthy();
			expect(
				!rt.concurrentTasks.has(taskId),
				"Must not occupy a concurrency slot when not persisted",
			).toBeTruthy();
			expect(
				sameBytes(ledgerBytes(fixture.paths), before),
				"Bytes on disk must remain untouched",
			).toBeTruthy();
			expect(
				readTaskLedger(fixture.paths).get(taskId)?.state,
				"Status on disk must not be advanced",
			).toBe("pending_review");
			expect(
				rt.assignedTasks.get(taskId)?.state,
				"Memory must be consistent with disk",
			).toBe("pending_review");
		} finally {
			await lock.release();
		}
		// After the lock is released the same rework action really lands on disk, and only then may delivery happen.
		const again = await rt.reworkTask(
			"boss",
			taskId,
			"Rejected: please add tests (lock already released)",
		);
		expect(
			again.ok,
			`rejection must succeed after lock release: ${JSON.stringify(again)}`,
		).toBeTruthy();
		const ledged = readTaskLedger(fixture.paths).get(taskId);
		expect(
			ledged?.state,
			`Rework must persist as active: ${JSON.stringify(ledged)}`,
		).toBe("active");
		expect(ledged?.reportedDone, "Rework must clear reportedDone").not.toBe(
			true,
		);
		expect(
			typeof ledged?.run?.priorReportKey,
			`Rework run snapshot must include priorReportKey and be persisted: ${JSON.stringify(ledged?.run)}`,
		).toBe("string");
		expect(
			ledged?.run?.reworkPrompt?.includes("lock already released"),
			`Rework body must be persisted with the run snapshot: ${JSON.stringify(ledged?.run?.reworkPrompt)}`,
		).toBe(true);
		assertTalkDelivered(observations, "Rework after the lock is released");
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/D2-Lock busy receipt: deliverReport persists without throwing, warning not persisted, disk bytes unchanged, persists after release", async () => {
	const fixture = freshProject("ledger-report-busy");
	buildTeam(fixture);
	// Seed one in-flight order directly in ledger format (no dispatch, no round started) to keep concurrent interference off the receipt path.
	seedLedger(fixture.paths, [
		{
			taskId: "t-20261203120000-report-busy",
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "Receipt lock busy",
			state: "active",
			reportPath: reportFile(fixture.paths, "t-20261203120000-report-busy"),
			createdAt: 1,
			generation: 1,
		},
	]);
	const taskId = "t-20261203120000-report-busy";
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-report-busy",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	const member = expectDefined(
		rt.team.members.w1,
		"Precondition: member must exist",
	);
	const report = (text: string) =>
		rt.delivery.deliverReport(member, {
			kind: "report",
			generation: member.generation ?? 1,
			reportKind: "done",
			escalate: false,
			taskId,
			text,
		});
	try {
		expect(
			readTaskLedger(fixture.paths).get(taskId)?.state,
			"Precondition: active on disk",
		).toBe("active");
		const beforeBytes = ledgerBytes(fixture.paths);
		const lock = await holdLockElsewhere(fixture.paths);
		expect(
			lock.ok,
			"Precondition: the child process must actually hold the project lock",
		).toBeTruthy();
		try {
			// Real entry: the member's delivery receipt (the non-strict mutate at runtime-delivery.ts:423).
			report("Submit-report body on lock busy");
			expect(
				warnings.some((text) =>
					text.includes("nothing was persisted this time"),
				),
				`Failure to persist the receipt must warn that it was not persisted: ${JSON.stringify(warnings)}`,
			).toBeTruthy();
			const disk = readTaskLedger(fixture.paths).get(taskId);
			expect(
				disk?.state,
				`On-disk state must not be advanced to pending_review: ${JSON.stringify(disk)}`,
			).toBe("active");
			expect(
				disk?.lastReportText,
				"Unpersisted submit-report body must not appear on disk",
			).toBe(undefined);
			expect(
				sameBytes(ledgerBytes(fixture.paths), beforeBytes),
				"On lock busy the ledger must be byte-for-byte unchanged",
			).toBeTruthy();
			expect(
				rt.assignedTasks.get(taskId)?.state,
				"Memory must be consistent with disk (must not write memory first)",
			).toBe("active");
			expect(
				rt.assignedTasks.get(taskId)?.lastReportText,
				"Unpersisted body must not enter memory",
			).toBe(undefined);
		} finally {
			await lock.release();
		}
		report("Submit-report body after the lock is released");
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(
			after?.state,
			`The receipt must actually be persisted as pending_review: ${JSON.stringify(after)}`,
		).toBe("pending_review");
		expect(
			after?.lastReportText,
			`submit report body must be written to disk: ${JSON.stringify(after)}`,
		).toBe("Submit-report body after the lock is released");
		expect(
			rt.assignedTasks.get(taskId)?.lastReportText,
			"Memory must sync to the persisted result",
		).toBe("Submit-report body after the lock is released");
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/D3-Lock busy roster: fire explicitly fails (does not falsely report away), on-disk roster and ledger unchanged, after release succeeds once and ledger cleaned up", async () => {
	const fixture = freshProject("ledger-roster-busy");
	buildTeam(fixture);
	// Before the fire the disk holds one in-flight record for w2: the successful cleanup definitely passes through runtime-roster.ts:634.
	seedLedger(fixture.paths, [
		{
			taskId: "t-roster-busy",
			target: "w2",
			assigner: "boss",
			assignerLabel: "boss",
			text: "In-flight work",
			state: "active",
			reportPath: reportFile(fixture.paths, "t-roster-busy"),
			createdAt: 1,
		},
	]);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-roster-busy",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	try {
		const lock = await holdLockElsewhere(fixture.paths);
		expect(
			lock.ok,
			"Precondition: the child process must actually hold the project lock",
		).toBeTruthy();
		let blocked;
		try {
			blocked = await rt.fire(["w2"]);
		} finally {
			await lock.release();
		}
		// The roster commit also needs the project lock: a busy lock must fail the whole fire explicitly, never report "away" while the person is still on disk.
		expect(
			!blocked.ok,
			`fire must explicitly fail when lock is busy: ${JSON.stringify(blocked)}`,
		).toBeTruthy();
		expect(
			blocked.message.includes("Another Steward process"),
			`The failure message must point out lock busy: ${blocked.message}`,
		).toBeTruthy();
		expect(
			loadTeam(fixture.paths).members.w2,
			"w2 on disk must still be present (must not falsely report away)",
		).not.toBe(undefined);
		expect(rt.team.members.w2, "In-memory roster must match disk").not.toBe(
			undefined,
		);
		expect(
			ledgerIds(fixture.paths).includes("t-roster-busy"),
			"On lock busy the ledger line must still exist",
		).toBeTruthy();
		expect(
			rt.assignedTasks.has("t-roster-busy"),
			"In-memory ledger must match disk",
		).toBeTruthy();
		// After release the same fire really lands on disk: the member is away and the ledger row is deleted.
		const fired = await rt.fire(["w2"]);
		expect(
			fired.ok,
			`fire must succeed after lock release: ${JSON.stringify(fired)}`,
		).toBeTruthy();
		expect(
			loadTeam(fixture.paths).members.w2,
			"w2 on disk must already be away",
		).toBe(undefined);
		expect(
			!ledgerIds(fixture.paths).includes("t-roster-busy"),
			"The ledger line must actually be deleted",
		).toBeTruthy();
		expect(
			!rt.assignedTasks.has("t-roster-busy"),
			"In-memory ledger must also be deleted in sync",
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
// ---------------------------------------------------------------- E. bad reads / bad writes fail closed

it('task-ledger-persist/E1-Read corruption: after ledger becomes bad JSON fail-closed, bytes completely unchanged, non-strict does not throw to main chain, warning "corrupted"', async () => {
	const fixture = freshProject("ledger-corrupt");
	buildTeam(fixture);
	// First write a foreign order through the real writeTaskLedger (with a body, so "nobody else's bytes changed" can be asserted).
	const keep = {
		taskId: "t-keep-corrupt",
		target: "w1",
		assigner: "boss",
		assignerLabel: "boss",
		text: "Another's task",
		state: "active",
		reportPath: reportFile(fixture.paths, "t-keep-corrupt"),
		createdAt: 1,
		lastReportText: "Another's task body",
	};
	seedLedger(fixture.paths, [keep]);
	const good = readFileSync(fixture.paths.tasks, "utf8");
	expect(
		readTaskLedger(fixture.paths).get(keep.taskId)?.lastReportText,
		"Precondition: normal ledger is readable",
	).toBe(keep.lastReportText);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-corrupt",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	try {
		// The order is already loaded in memory, then the on-disk bytes are corrupted into unparseable JSON.
		expect(
			rt.assignedTasks.get(keep.taskId)?.state,
			"Precondition: the task is already loaded in memory",
		).toBe("active");
		writeFileSync(fixture.paths.tasks, good.slice(0, good.length - 40), "utf8");
		const brokenBytes = ledgerBytes(fixture.paths);
		// Real entry: the member's delivery receipt (the only write point of a non-strict mutate) must not rewrite the broken ledger wholesale here.
		const member = expectDefined(
			rt.team.members.w1,
			"Precondition: member must exist",
		);
		rt.delivery.deliverReport(member, {
			kind: "report",
			generation: member.generation ?? 1,
			reportKind: "done",
			escalate: false,
			taskId: keep.taskId,
			text: "Submit report on corrupt ledger",
		});
		expect(
			sameBytes(ledgerBytes(fixture.paths), brokenBytes),
			"Corrupt ledger must be byte-for-byte unchanged (must not rewrite the whole file from memory)",
		).toBeTruthy();
		expect(
			warnings.some(
				(text) =>
					text.includes("Task ledger is corrupt") &&
					text.includes("nothing was persisted this time"),
			),
			`Must warn "Task ledger is corrupt; not persisted this time": ${JSON.stringify(warnings)}`,
		).toBeTruthy();
		expect(
			rt.assignedTasks.get(keep.taskId)?.lastReportText,
			"Memory must stay as-is (must not advance on a corrupt ledger)",
		).toBe(keep.lastReportText);
		expect(
			rt.assignedTasks.get(keep.taskId)?.state,
			"In-memory state must not advance to pending_review",
		).toBe("active");
		// Real entry: strict creation must raise a retryable error on the same broken ledger instead of pretending success.
		const error = await failureOf(async () => {
			await rt.createTask("w1", "Create order on corrupt ledger");
		}, "Expected to throw");

		// Creation's first disk read (the `readTasks()` precheck in `insert()`, runtime-tasks.ts:270) throws before the ledger mutate;
		// that path raises the raw read error text, so here only "fails explicitly, no fake success" is required. The ledger-level fail-closed contract
		// is pinned assertion by assertion by the `TaskStore.mutate` calls directly below.
		expect(
			error,
			"Creating an order on a corrupt ledger must not pretend to succeed",
		).not.toBe(undefined);
		expect(
			error instanceof TaskLedgerUnpersistedError
				? error.reason === "read"
				: error.message.includes("Task ledger is corrupt and cannot be read"),
			`Creating a task with a corrupt ledger must throw a read failure: ${error?.name}: ${error?.message}`,
		).toBeTruthy();
		// Straight to the store: a strict bad read must throw `TaskLedgerUnpersistedError("read")` — recognizable and retryable.
		const directStore = new TaskStore(stewardPaths(fixture.dir), {
			retry: NO_RETRY,
		});
		const readError = failureOfSync(() => {
			directStore.mutate(() => "never", { strict: true });
		}, "Expected to throw");
		expect(
			readError instanceof TaskLedgerUnpersistedError,
			`strict read corruption must throw a ledger error: ${readError?.name}: ${readError?.message}`,
		).toBeTruthy();
		expect(
			unpersistedReason(readError),
			`Reason should be read: ${unpersistedReason(readError)}`,
		).toBe("read");
		expect(
			readError.message.includes("Task ledger is corrupt") &&
				readError.message.includes("nothing was persisted this time"),
			`Message must clearly state corruption and not persisted: ${readError.message}`,
		).toBeTruthy();
		expect(
			sameBytes(ledgerBytes(fixture.paths), brokenBytes),
			"After a direct strict read corruption, the corrupt bytes must also remain as-is",
		).toBeTruthy();
		expect(
			sameBytes(ledgerBytes(fixture.paths), brokenBytes),
			"Corrupt ledger must still be byte-for-byte unchanged",
		).toBeTruthy();
		expect(
			[...rt.assignedTasks.keys()].join(","),
			`must not leave a new task on the bad ledger: ${JSON.stringify([...rt.assignedTasks.keys()])}`,
		).toBe(keep.taskId);
		expect(
			rt.pending.size,
			`must not leave pending residue: ${JSON.stringify([...rt.pending.keys()])}`,
		).toBe(0);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E2-Write corruption: on write failure non-strict does not change memory, warning not persisted, others' tasks on disk intact, member [TASKS] not removed", async () => {
	const fixture = freshProject("ledger-writefail");
	buildTeam(fixture);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-writefail",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	let runs = 0;
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = async () => {
		runs += 1;
		return doneOutcome("Initial draft");
	};
	const taskId = "t-20261203120000-writefail";
	// Another foreign order sits on disk first, proving a failed write neither overwrites the whole ledger nor loses someone else's work.
	const other = {
		taskId: "t-keep-writefail",
		target: "w2",
		assigner: "boss",
		assignerLabel: "boss",
		text: "Another's task",
		state: "pending_review",
		reportPath: reportFile(fixture.paths, "t-keep-writefail"),
		createdAt: 1,
		lastReportText: "Another's task body",
		reportedDone: true,
	};
	seedLedger(fixture.paths, [other]);
	try {
		await rt.insert("w1", "Corrupted write finish", { taskId });
		await rt.settlePending(3000);
		expect(
			readTaskLedger(fixture.paths).get(taskId)?.state,
			"Precondition: enter pending_review first",
		).toBe("pending_review");
		const beforeBytes = ledgerBytes(fixture.paths);
		const beforeIds = ledgerIds(fixture.paths);
		// A real write failure: make the `writeJsonAtomic` tmp path a directory — writing the temp file must fail while ledger reads still work.
		const repairLedger = breakLedgerWrite(fixture.paths);
		// Non-strict entry: the member's delivery receipt moving it to pending_review in the same mutate now fails to write.
		const member = expectDefined(
			rt.team.members.w1,
			"Precondition: member must exist",
		);
		rt.delivery.deliverReport(member, {
			kind: "report",
			generation: member.generation ?? 1,
			reportKind: "done",
			escalate: false,
			taskId,
			text: "Submit report when persist fails",
		});
		expect(
			warnings.some((text) => text.includes("nothing was persisted this time")),
			`write failure must warn that it was not persisted: ${JSON.stringify(warnings)}`,
		).toBeTruthy();
		expect(
			sameBytes(ledgerBytes(fixture.paths), beforeBytes),
			"Not a single byte on disk changed during persist failure",
		).toBeTruthy();
		// Memory must not delete/advance first: the in-memory state still equals the last successfully read disk state.
		expect(
			rt.assignedTasks.get(taskId)?.state,
			"In-memory must not advance when persist fails (avoid disk still present, memory already deleted)",
		).toBe("pending_review");
		expect(
			rt.assignedTasks.get(other.taskId)?.lastReportText,
			"The in-memory copy of another's task must also stay as-is",
		).toBe(other.lastReportText);
		expect(
			rt.assignedTasksOf("w1").some((rec) => rec.taskId === taskId),
			"The task must still be in member [TASKS] (retryable)",
		).toBeTruthy();
		expect(
			rt.assignedTasks.get(taskId)?.lastReportText,
			"Unpersisted submit-report body must not enter memory",
		).not.toBe("Submit report when persist fails");
		// Once writing works again the next mutate must really persist (that is what "retryable" means).
		repairLedger();
		expect(
			ledgerIds(fixture.paths).join(","),
			"Precondition: the recovered ledger is the same row as before the failure",
		).toBe(beforeIds.join(","));
		const retried = await rt.finishTask("boss", taskId, {
			outcome: "done",
			summary: "Acceptance after persist recovery",
		});
		expect(
			retried.ok,
			`Finishing must succeed after ledger recovery: ${JSON.stringify(retried)}`,
		).toBeTruthy();
		expect(
			!ledgerIds(fixture.paths).includes(taskId),
			"After a successful retry the line must actually be deleted",
		).toBeTruthy();
		expect(
			ledgerIds(fixture.paths).includes(other.taskId),
			"Another's task must not be erased",
		).toBeTruthy();
		expect(
			runs,
			"Precondition: this test case really did run a member round",
		).toBeGreaterThanOrEqual(1);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
// ---------------------------------------------------------------- G. ledger not persisted = not settled

it("task-ledger-persist/G1-Lock-busy settle: formal report not written, alert not settled, ledger row still active and run not removed; after release can finish (no ghost left)", async () => {
	const fixture = freshProject("ledger-settle-busy");
	buildTeam(fixture);
	const warnings: string[] = [];
	const delivered: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-settle-busy",
			deliverToBoss: (text) => {
				delivered.push(text);
			},
			onWarning: (message) => warnings.push(message),
		}),
	);
	// Let the round finish only after the lock is already held, so the wrapping-up step really hits a busy lock.
	const runsGate = Promise.withResolvers();
	rt.pool.say = async () => {};
	rt.pool.insert = async (_name, text) => {
		delivered.push(text);
		return "";
	};
	rt.pool.setContext = async () => {};
	rt.pool.runTask = async () => {
		await runsGate.promise;
		return doneOutcome("Done");
	};
	try {
		const created = await rt.createTask(
			"w1",
			"Settle on lock busy",
			"boss",
			undefined,
			undefined,
		);
		const id = created.taskId;
		const reportPath = created.reportPath;
		expect(
			readTaskLedger(fixture.paths).get(id)?.state,
			"Precondition: active on disk",
		).toBe("active");
		const lock = await holdLockElsewhere(fixture.paths);
		expect(
			lock.ok,
			"Precondition: the child process must actually hold the project lock",
		).toBeTruthy();
		try {
			// The round finished and wrapped up, but this ledger step found the lock busy: this delivery is **not settled** and no formal report or receipt may appear.
			runsGate.resolve();
			await rt.settlePending(8000);
			// In a busy-lock window every ledger step may degrade after the retry budget is spent: the generic busy notice (task-store) and the "not settled"
			// closing notice (runtime-tasks) belong to two classes. Assert per class with an upper bound; never turn "exactly one of this kind here"
			// into "exactly one globally" — the latter jitters with busy-lock timing.
			const settleWarnings = warnings.filter((text) =>
				text.includes("not settled"),
			);
			const busyWarnings = warnings.filter(
				(text) =>
					text.startsWith("task ledger") && !text.includes("not settled"),
			);
			expect(
				busyWarnings.length,
				`Ledger busy fallback at most one (same warning deduped within 5 seconds): ${JSON.stringify(warnings)}`,
			).toBeLessThanOrEqual(1);
			expect(
				settleWarnings.length,
				`Exactly one warning must state "not settled": ${JSON.stringify(warnings)}`,
			).toBe(1);
			expect(
				busyWarnings.length + settleWarnings.length,
				`no warnings outside the two categories may appear: ${JSON.stringify(warnings)}`,
			).toBe(warnings.length);
			expect(
				expectDefined(
					settleWarnings[0],
					"Precondition: settleWarnings[0] must exist",
				).includes("Task " + id),
				`The warning must name the task: ${settleWarnings[0]}`,
			).toBeTruthy();
			expect(
				!existsSync(reportPath),
				"Formal report must not be written when unsettled (zero bytes)",
			).toBeTruthy();
			expect(
				!delivered.some((text) => text.includes("[reply from")),
				`Unsettled must not send [reply from receipt: ${JSON.stringify(delivered)}`,
			).toBeTruthy();
			const disk = readTaskLedger(fixture.paths).get(id);
			expect(
				disk?.state,
				`Ledger must not pretend to settle before persisting: ${JSON.stringify(disk)}`,
			).toBe("active");
			expect(
				disk?.run,
				"run snapshot must not be removed (that is exactly the credential for recovery/retry)",
			).not.toBe(undefined);
			expect(
				rt.assignedTasks.get(id)?.state,
				"Memory and disk stay consistent (do not create state that is not on disk)",
			).toBe("active");
			expect(
				rt.assignedTasksOf("w1").some((rec) => rec.taskId === id),
				"The task must still be in member [TASKS] (retryable)",
			).toBeTruthy();
		} finally {
			await lock.release();
		}
		// The report is persisted => `isTaskReportSettled` is true => neither a restart nor a recovery reruns this order.
		// The member still being in the ledger is the legitimate "retryable" shape; the next entry point that persists successfully (settling) cleans it up.
		const finished = await rt.finishTask("boss", id, {
			outcome: "done",
			summary: "Acceptance after the lock is released",
		});
		expect(
			finished.ok,
			`must be able to finish after lock release: ${JSON.stringify(finished)}`,
		).toBeTruthy();
		expect(
			!ledgerIds(fixture.paths).includes(id),
			"After closing, the ledger row must truly disappear (no ghost)",
		).toBeTruthy();
		expect(
			rt.assignedTasksOf("w1").length,
			"Member [TASKS] must be cleared",
		).toBe(0);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
