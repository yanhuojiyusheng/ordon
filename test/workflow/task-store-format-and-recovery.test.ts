/**
 * Domain B (`task-ledger-persist`): ledger format semantics and corruption recovery.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim.
 * Shared fixtures live in `_ledger-fixture.ts`, cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { reportFile, stewardPaths } from "../../src/project/paths.ts";
import {
	MEMBER_TASK_LEDGER_UNREADABLE_PREFIX,
	readMemberTasksFromDisk,
} from "../../src/rack/member-tasks.ts";
import { writeJsonAtomic } from "../../src/team/team.ts";
import { createGetWfTool } from "../../src/tools/boss/get-wf.ts";
import { createMemberGetWfTool } from "../../src/tools/member/get-wf.ts";
import { readTaskMetrics } from "../../src/workflow/metrics.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { TASK_LEDGER_UNREADABLE_PREFIX } from "../../src/workflow/runtime-tasks.ts";
import * as journal from "../../src/workflow/task-journal.ts";
import {
	readTaskLedger,
	TaskStore,
	writeTaskLedger,
	type UnifiedTaskRecord,
} from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import {
	asError,
	assertBothDiagnose,
	buildTeam,
	expectDefined,
	failureOfSync,
	firstText,
	freshGitProject,
	ledgerBytes,
	NO_RETRY,
	readLedgerOnBothSides,
	reloadRow,
	runOf,
	runtimeInternals,
	sameBytes,
	seedLedger,
	stubPool,
	tasksInternals,
	toolContext,
} from "./_ledger-fixture.ts";

// ---------------------------------------------------------------- F. Management-side receipts: sent only after a successful write, never silent on failure

it("task-ledger-persist/D16-Legacy pending-review residual rows from old code: do not block merge/drop, do not enter readTasks, next ledger write self-heals and clears run, and queued/active credentials still protected", async () => {
	const fixture = freshGitProject("ledger-residue-heal");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-residue-heal",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	try {
		const aId = (
			await rt.createTask("w1", "Residual row sample", undefined, undefined, {
				isolate: true,
			})
		).taskId;
		await rt.settlePending(8000);
		const wtA = expectDefined(
			rt.worktreeOf(aId),
			"Precondition: wtA must exist",
		);
		expect(
			wtA && existsSync(wtA.path),
			`Precondition: A must have a real worktree: ${JSON.stringify(wtA)}`,
		).toBeTruthy();
		// Synthetic ledger: write this row back in the shape of a real residual sample (the report is still the first round's = priorReportKey matches the file's stat).
		const ledger = readTaskLedger(fixture.paths);
		const row = expectDefined(ledger.get(aId), "Precondition: row must exist");
		expect(row, "Precondition: row A must exist in the ledger").not.toBe(
			undefined,
		);
		row.state = "pending_review";
		row.reportedDone = true;
		row.run = {
			sessionId: rt.options.sessionId,
			sender: "boss",
			generation: 1,
			acceptedAt: Date.now(),
			isolate: true,
			reworkWorktree: wtA,
			reworkPrompt: `Bounce back: ${aId} please continue revising`,
			priorReportKey: journal.reportStatKey(reportFile(fixture.paths, aId, "w1")),
		};
		writeTaskLedger(fixture.paths, ledger);
		rt.tasks.reloadAssignedTasks();
		const residue = expectDefined(
			readTaskLedger(fixture.paths).get(aId),
			"Precondition: residue must exist",
		);
		expect(
			journal.reportStatKey(reportFile(fixture.paths, aId, "w1")),
			`Synthetic precondition: priorReportKey must match current report stat: ${JSON.stringify(residue?.run?.priorReportKey)}`,
		).toBe(residue?.run?.priorReportKey);
		expect(
			journal.isTaskReportSettled(fixture.paths, {
				taskId: aId,
				reworkPrompt: runOf(residue).reworkPrompt,
				reworkWorktree: wtA,
				priorReportKey: runOf(residue).priorReportKey,
				acceptedAt: runOf(residue).acceptedAt,
				started: runOf(residue).started,
			}),
			"The old criterion judged this residue as unsettled — exactly why it was treated as in-flight",
		).toBe(false);
		expect(
			journal.isDeliveredAwaitingReview(fixture.paths, residue),
			`The awaiting-acceptance determination must be true: ${JSON.stringify({ state: residue?.state, reportedDone: residue?.reportedDone })}`,
		).toBe(true);
		expect(
			!journal.readTasks(fixture.paths).some((task) => task.taskId === aId),
			`Residual rows must not enter the in-flight list: ${JSON.stringify(journal.readTasks(fixture.paths).map((task) => task.taskId))}`,
		).toBeTruthy();
		const merged = rt.mergeWorktree(aId);
		expect(
			merged.ok,
			`Residual rows must not block merge: ${merged.message}`,
		).toBeTruthy();
		expect(
			!existsSync(wtA.path),
			"worktree must be cleaned up after merge",
		).toBeTruthy();

		// Self-healing: the next ledger write (the `updateTasks` path that writes the pending snapshot by hand) clears the leftover run.
		journal.updateTasks(fixture.paths, (tasks) => tasks);
		expect(
			readTaskLedger(fixture.paths).get(aId)?.run,
			`Residual run must be cleared on the next ledger write: ${JSON.stringify(readTaskLedger(fixture.paths).get(aId)?.run)}`,
		).toBe(undefined);

		// `82e304c`'s queued / active credential semantics are unchanged: likewise a run exists but nothing was delivered => still refuse merge and drop.
		const cId = (
			await rt.createTask(
				"w1",
				"Credential protection sample",
				undefined,
				undefined,
				{
					isolate: true,
				},
			)
		).taskId;
		await rt.settlePending(8000);
		const wtC = rt.worktreeOf(cId);
		expect(
			wtC && existsSync(wtC.path),
			`Precondition: C must have a real worktree: ${JSON.stringify(wtC)}`,
		).toBeTruthy();
		for (const state of ["queued", "active"] as const) {
			const cLedger = readTaskLedger(fixture.paths);
			const cRow = expectDefined(
				cLedger.get(cId),
				"Precondition: cRow must exist",
			);
			expect(cRow, "Precondition: row C must exist in the ledger").not.toBe(
				undefined,
			);
			cRow.state = state;
			cRow.reportedDone = false;
			cRow.run = {
				sessionId: rt.options.sessionId,
				sender: "boss",
				generation: 1,
				acceptedAt: Date.now(),
				isolate: true,
				reworkWorktree: wtC,
				reworkPrompt: `Bounce back: ${cId} please continue revising`,
			};
			writeTaskLedger(fixture.paths, cLedger);
			rt.tasks.reloadAssignedTasks();
			const refusedMerge = rt.mergeWorktree(cId);
			expect(
				!refusedMerge.ok && refusedMerge.message.includes("not finished yet"),
				`${state} row still has execution credential, merge must reject: ${refusedMerge.message}`,
			).toBeTruthy();
			const refusedDrop = rt.discardWorktree(cId);
			expect(
				!refusedDrop.ok && refusedDrop.message.includes("not finished yet"),
				`${state} row still has execution credential, drop must reject: ${refusedDrop.message}`,
			).toBeTruthy();
		}
		rt.discardWorktree(cId, { force: true });
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
// ---------------------------------------------------------------- E11-E13: ledger corruption must be visible, missing fields must not vanish silently, temp files must be cleaned

it("task-ledger-persist/E14-0 byte ledger: startup warning + both sides get_task receipt isError, never treated as empty ledger", async () => {
	const fixture = freshProject("ledger-zero-byte");
	buildTeam(fixture);
	// Scene: the file exists but is 0 bytes (JSON.parse("") fails); the old code swallowed the read error on reload => empty in-memory ledger with zero warnings.
	writeFileSync(fixture.paths.tasks, "", "utf8");
	const before = ledgerBytes(fixture.paths);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-zero-byte",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	try {
		expect(
			warnings.some(
				(message) =>
					message.includes("Task ledger is corrupt") &&
					message.includes("0 bytes"),
			),
			`0-byte ledger must warn at startup and state 0 bytes: ${JSON.stringify(warnings)}`,
		).toBeTruthy();
		expect(
			sameBytes(ledgerBytes(fixture.paths), before),
			"0-byte ledger must remain byte-for-byte unchanged (must not be rewritten by an empty in-memory ledger)",
		).toBeTruthy();
		const boss = createGetWfTool(() => rt as unknown as StewardRuntime);
		const bossRes = await boss.execute(
			"zero-boss",
			{ wfId: "t-missing" },
			undefined,
			undefined,
			toolContext(),
		);
		expect(
			bossRes.isError,
			`boss-side corrupted ledger must be marked isError: ${JSON.stringify(bossRes)}`,
		).toBe(true);
		expect(
			firstText(bossRes.content).startsWith(TASK_LEDGER_UNREADABLE_PREFIX),
			`Boss side must return recognizable read-broken text: ${firstText(bossRes.content)}`,
		).toBeTruthy();
		expect(
			!firstText(bossRes.content).includes("Task not found"),
			`Corrupted ledger must not be treated as "task not found": ${firstText(bossRes.content)}`,
		).toBeTruthy();
		expect(
			(bossRes.details as { ok?: boolean } | undefined)?.ok,
			"boss-side corrupted receipt details.ok must be false",
		).toBe(false);
		const member = createMemberGetWfTool((wfId) =>
			readMemberTasksFromDisk(fixture.paths.root, "w1", "worker", wfId),
		);
		const memberRes = await member.execute(
			"zero-member",
			{},
			undefined,
			undefined,
			toolContext(),
		);
		expect(
			memberRes.isError,
			`Member side corrupted ledger must mark isError: ${JSON.stringify(memberRes)}`,
		).toBe(true);
		expect(
			firstText(memberRes.content).startsWith(
				MEMBER_TASK_LEDGER_UNREADABLE_PREFIX,
			),
			`Member side must return recognizable unreadable text: ${firstText(memberRes.content)}`,
		).toBeTruthy();
		// Straight to the store: after a bad read it must not return the "empty ledger succeeded" snapshot semantics.
		const directStore = new TaskStore(stewardPaths(fixture.dir), {
			retry: NO_RETRY,
		});
		directStore.load();
		expect(
			directStore.readFault,
			"Direct store access must record a read-corruption fault, not silently return an empty ledger",
		).not.toBe(undefined);
		expect(
			directStore.records.size,
			"Precondition: a corrupted ledger must not conjure tasks out of thin air",
		).toBe(0);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E16-Corrupted ledger interrupt recovery: resumeTasks only warns and returns 0, never throws whole round recovery", async () => {
	for (const [label, corrupt] of [
		["0 bytes", ""],
		["Bad JSON", "{broken json"],
	] as const) {
		const fixture = freshProject(`ledger-resume-corrupt-${label}`);
		buildTeam(fixture);
		writeFileSync(
			expectDefined(fixture.paths.tasks, "Precondition: tasks path must exist"),
			corrupt,
			"utf8",
		);
		const before = ledgerBytes(fixture.paths);
		const warnings: string[] = [];
		const rt = runtimeInternals(
			new StewardRuntime({
				cwd: fixture.dir,
				sessionId: "sess-resume-corrupt",
				deliverToBoss: () => {},
				onWarning: (message) => warnings.push(message),
			}),
		);
		stubPool(rt);
		try {
			// Old code: the pre-scan readTaskLedger / readTasks threw TaskLedgerCorruptError directly and the whole recovery round was cut short.
			let resumed: number;
			try {
				resumed = rt.tasks.resumeTasks([reloadRow("t-resume-corrupt")]);
			} catch (caught) {
				const error = asError(caught);
				expect(
					false,
					`${label} ledger resumeTasks must not throw: ${error.message}`,
				).toBeTruthy();
				throw error;
			}
			expect(
				resumed,
				`${label} ledger resumeTasks should return 0, actual ${resumed}`,
			).toBe(0);
			expect(
				warnings.some(
					(message) =>
						message.includes("interrupted-task recovery is paused") &&
						message.includes("Task ledger is corrupt"),
				),
				`${label} ledger must warn "interrupt recovery paused" and state corruption: ${JSON.stringify(warnings)}`,
			).toBeTruthy();
			expect(
				sameBytes(ledgerBytes(fixture.paths), before),
				`${label} ledger must be byte-for-byte unchanged`,
			).toBeTruthy();
			expect(
				rt.tasks.resumeTasks(),
				`${label} ledger resumeTasks without snapshot should also return 0 instead of throwing`,
			).toBe(0);
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	}
});
it("task-ledger-persist/E17-update_task rejection during close: long-to-short does not delete old body, long-to-long does not write mismatch, normal after recovery", async () => {
	const fixture = freshProject("update-closing");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			deliverToBoss: () => {},
			onChange: () => {},
		}),
	);
	stubPool(rt);
	try {
		const long = "Long body during close.".repeat(200);
		const created = await rt.createTask("w1", long);
		const bodyPath = join(fixture.paths.root, "tasks", `${created.taskId}.md`);
		const beforeBody = readFileSync(bodyPath, "utf8");
		const beforeText = readTaskLedger(fixture.paths).get(created.taskId)?.text;
		expect(
			beforeBody === long && beforeText === long,
			"Precondition: the long body and the ledger body should match",
		).toBeTruthy();

		rt.closing = true;
		const closedShort = await rt.updateTask("boss", created.taskId, {
			goal: "Short contract during close",
		});
		const closedLong = await rt.updateTask("boss", created.taskId, {
			goal: `${long} long contract during close`,
		});
		rt.closing = false;
		expect(
			closedShort.ok === false &&
				closedLong.ok === false &&
				String(closedShort.message).includes("shutting down"),
			`update_task must be rejected during shutdown: ${JSON.stringify({ closedShort, closedLong })}`,
		).toBeTruthy();
		expect(
			readFileSync(bodyPath, "utf8"),
			"Rejection during close must not delete or modify the old body",
		).toBe(beforeBody);
		expect(
			readTaskLedger(fixture.paths).get(created.taskId)?.text,
			"Rejection during close must not modify the ledger",
		).toBe(beforeText);
		expect(
			!existsSync(`${bodyPath}.${process.pid}.tmp`),
			"Rejection during close must not leave temp files",
		).toBeTruthy();

		const after = await rt.updateTask("boss", created.taskId, {
			goal: `${long} recovery after close`,
		});
		expect(
			after.ok &&
				readFileSync(bodyPath, "utf8").includes("recovery after close"),
			`update_task should recover after shutdown ends: ${JSON.stringify(after)}`,
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E15-Missing field record: reading ledger explicitly errors and preserves original file, must not silently skip then solidify loss", async () => {
	const fixture = freshProject("ledger-missing-field");
	buildTeam(fixture);
	const keep = {
		taskId: "t-keep-fields",
		target: "w1",
		assigner: "boss",
		assignerLabel: "boss",
		text: "Normal record",
		state: "active",
		reportPath: reportFile(fixture.paths, "t-keep-fields"),
		createdAt: 1,
	};
	const handEdited = {
		taskId: "t-hand-edited",
		text: "Manual residual row: target deleted",
		state: "active",
	};
	writeFileSync(
		fixture.paths.tasks,
		`${JSON.stringify({ version: 2, tasks: [keep, handEdited] }, null, 2)}\n`,
		"utf8",
	);
	const bytes = ledgerBytes(fixture.paths);
	const readError = failureOfSync(() => {
		readTaskLedger(fixture.paths);
	}, "Expected to throw");
	expect(
		readError,
		"A manual record missing target must make ledger reading fail explicitly, not silently skip",
	).not.toBe(undefined);
	expect(
		readError.message.includes("t-hand-edited") &&
			readError.message.includes("target"),
		`Error must name which record is missing what: ${readError?.message}`,
	).toBeTruthy();
	expect(
		sameBytes(ledgerBytes(fixture.paths), bytes),
		"A read error must not alter the original ledger bytes",
	).toBeTruthy();
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-missing-field",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	try {
		expect(
			warnings.some((message) => message.includes("t-hand-edited")),
			`Startup warnings must name the residual rows: ${JSON.stringify(warnings)}`,
		).toBeTruthy();
		let createError;
		try {
			await rt.createTask("w1", "new task on a ledger with missing fields");
		} catch (caught) {
			const error = asError(caught);
			createError = error;
		}
		expect(
			createError,
			"Creating a task on a ledger with missing fields must not pretend to succeed",
		).not.toBe(undefined);
		expect(
			sameBytes(ledgerBytes(fixture.paths), bytes),
			"After order creation fails, the original ledger (including residual rows) must be preserved byte-for-byte",
		).toBeTruthy();
		expect(
			readFileSync(fixture.paths.tasks, "utf8").includes("t-hand-edited"),
			"Manually created residual rows must stay in the original file, awaiting user repair",
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/K1-Settle afterWrite encounters closing: do not record done metric (same guard as member receipt)", async () => {
	const fixture = freshProject("ledger-settle-closing");
	buildTeam(fixture);
	const taskId = "t-20261207160000-settle-closing";
	seedLedger(fixture.paths, [
		{
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "closing settle",
			state: "active",
			reportPath: reportFile(fixture.paths, taskId),
			createdAt: 1,
			generation: 1,
			lastReportText: "conclusion: delivery received",
			reportedDone: true,
		},
	]);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-settle-closing",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const pendingEntry = {
		taskId,
		target: "w1",
		assigner: "boss",
		text: "closing settle",
		cancellation: new AbortController(),
	};
	// A non-zero usage bucket: the wrap-up goes through wroteMetricDone -> afterWrite to top up the metric.
	const zero = {
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		cost: 0,
	};
	const used = {
		usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 },
		cost: 0.001,
	};
	rt.usageTracker.activatePrimary(
		taskId,
		{
			member: "w1",
			generation: 1,
			role: "worker",
			department: "Fix section",
			worktree: false,
			startedAt: 1,
		},
		zero,
	);
	rt.usageTracker.observeUsage("w1", 1, used);
	// Wedge the closing flip in the middle of the transaction (rendering the report reads sessionOf): by then the top-level closing early return is already past,
	// leaving only afterWrite with a chance to guard.
	const realSessionOf = rt.pool.sessionOf.bind(rt.pool);
	let flipped = false;
	rt.pool.sessionOf = (name) => {
		rt.closing = true;
		flipped = true;
		return realSessionOf(name);
	};
	try {
		expect(
			rt.usageTracker.hasUnsettledBucket("w1", 1, taskId),
			"Precondition: a non-zero pending-settlement bucket must exist, otherwise afterWrite would never backfill metrics",
		).toBeTruthy();
		tasksInternals(rt.tasks).settleDeliveredReport({
			taskId,
			pending: pendingEntry,
			reportPath: reportFile(fixture.paths, taskId),
			startedAt: 1,
			cleanupWarning: undefined,
		});
		expect(
			flipped,
			"Precondition: closing must flip mid-transaction (top-level early exit already passed)",
		).toBeTruthy();
		expect(
			!readTaskMetrics(fixture.paths).some(
				(metric) => metric.taskId === taskId,
			),
			`no further done metrics may be recorded under closing: ${JSON.stringify(readTaskMetrics(fixture.paths))}`,
		).toBeTruthy();
		const row = readTaskLedger(fixture.paths).get(taskId);
		expect(
			row?.state,
			`Precondition: ledger should still advance to pending review: ${JSON.stringify(row)}`,
		).toBe("pending_review");
		expect(
			existsSync(reportFile(fixture.paths, taskId)),
			"Precondition: the report should still be published",
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E16-rename failure: writeJsonAtomic must clean up its own *.tmp, leave no garbage", async () => {
	const created = freshProject("json-atomic-tmp");
	// The target is a directory: the temp file can be written but rename always fails (EISDIR/ENOTDIR).
	const target = join(created.paths.root, "atomic-target-is-a-dir");
	mkdirSync(target, { recursive: true });
	const tmp = `${target}.${process.pid}.tmp`;
	const error = failureOfSync(() => {
		writeJsonAtomic(target, { version: 2, tasks: [] });
	}, "Expected to throw");
	expect(
		error,
		"writeJsonAtomic must fail when the target is a directory",
	).not.toBe(undefined);
	expect(
		!existsSync(tmp),
		`no temp file may remain after rename failure: ${tmp}`,
	).toBeTruthy();
});
it("task-ledger-persist/F1-Unknown version ledger: both sides must explicitly report corruption, must not treat as empty table on rack side", async () => {
	const side = await readLedgerOnBothSides(
		"ledger-unknown-version",
		`${JSON.stringify({ version: 3, tasks: [] }, null, 2)}\n`,
	);
	assertBothDiagnose(side, "version", "Version 3");
});
it("task-ledger-persist/F2-tasks not an array: both sides must judge consistently and visibly", async () => {
	const side = await readLedgerOnBothSides(
		"ledger-tasks-not-array",
		`${JSON.stringify({ version: 2, tasks: { "t-x": { taskId: "t-x" } } }, null, 2)}\n`,
	);
	assertBothDiagnose(side, "tasks", "tasks not an array");
});
it("task-ledger-persist/F3-Single record with invalid state: both sides must name that record; must not hide in frontend or treat as active in rack", async () => {
	const bad = await readLedgerOnBothSides(
		"ledger-bad-state",
		`${JSON.stringify(
			{
				version: 2,
				tasks: [
					{
						taskId: "t-bad-state",
						target: "w1",
						text: "Manually changed state",
						state: "donee",
					},
				],
			},
			null,
			2,
		)}\n`,
	);
	assertBothDiagnose(bad, "state", "invalid state");
	expect(
		bad.rackRecords === undefined ||
			!bad.rackRecords.some((r) => r.taskId === "t-bad-state"),
		"rack side must not return records with invalid state as readable records",
	).toBeTruthy();
});
it("task-ledger-persist/F4-v2 missing state (leftover rows from old package migration): both sides normalize to active and visible; must not hide entire record", async () => {
	const missing = await readLedgerOnBothSides(
		"ledger-missing-state",
		`${JSON.stringify({ version: 2, tasks: [{ taskId: "t-no-state", target: "w1", text: "missing state" }] }, null, 2)}\n`,
	);
	expect(
		!missing.rackText.startsWith(missing.prefix),
		`Default state is a compatibility fallback and must not be reported as bad: ${missing.rackText}`,
	).toBeTruthy();
	expect(
		missing.rackText.includes("- t-no-state [active]"),
		`the rack side must normalize to active and list it: ${missing.rackText}`,
	).toBeTruthy();
	expect(
		missing.rackRecords?.some((r) => r.taskId === "t-no-state"),
		"rack side must return that record",
	).toBeTruthy();
	expect(
		firstText(missing.bossRes.content).includes("t-no-state"),
		`Foreground must list that entry and not silently hide it: ${firstText(missing.bossRes.content)}`,
	).toBeTruthy();
});
it("task-ledger-persist/F5-Legal compatibility: v1 old snapshot and old assigned-tasks.json (no state) both readable on both sides and normalized to active", async () => {
	const v1 = await readLedgerOnBothSides(
		"ledger-v1-snapshot",
		`${JSON.stringify(
			{
				version: 1,
				tasks: [
					{
						taskId: "t-legacy-v1",
						target: "w1",
						text: "Legacy snapshot body",
						sessionId: "sess-legacy",
						sender: "boss",
						generation: 1,
						acceptedAt: 1,
					},
				],
			},
			null,
			2,
		)}\n`,
	);
	expect(
		v1.bossRes.isError === false || v1.bossRes.isError === undefined,
		`v1 old snapshot frontend must be able to read: ${JSON.stringify(v1.bossRes)}`,
	).toBeTruthy();
	expect(
		firstText(v1.bossRes.content).includes("t-legacy-v1"),
		`the v1 old snapshot foreground must list orders: ${firstText(v1.bossRes.content)}`,
	).toBeTruthy();
	expect(
		!v1.rackText.startsWith(v1.prefix),
		`the rack side must not report the v1 old snapshot as bad: ${v1.rackText}`,
	).toBeTruthy();
	expect(
		v1.rackText.includes("- t-legacy-v1 [active]"),
		`the rack side must normalize to active: ${v1.rackText}`,
	).toBeTruthy();

	// The old `assigned-tasks.json` (no tasks.json, records naturally have no state): the legacy package must still be read as before, and a missing state normalizes to active.
	const legacy = freshProject("ledger-legacy-assigned");
	buildTeam(legacy);
	writeFileSync(
		legacy.paths.assignedTasks,
		`${JSON.stringify(
			{
				version: 1,
				tasks: [
					{
						taskId: "t-legacy-pkg",
						target: "w1",
						assigner: "m_fix",
						assignerLabel: "Old Zhou",
						text: "Legacy package order",
					},
				],
			},
			null,
			2,
		)}\n`,
		"utf8",
	);
	const legacyBytes = readFileSync(legacy.paths.assignedTasks);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: legacy.dir,
			sessionId: "sess-legacy-assigned",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	try {
		expect(
			!warnings.some((message) => message.includes("Task ledger is corrupt")),
			`Old package is valid, must not report corruption: ${JSON.stringify(warnings)}`,
		).toBeTruthy();
		const boss = createGetWfTool(() => rt as unknown as StewardRuntime);
		const bossRes = await boss.execute(
			"legacy-boss",
			{ wfId: "t-legacy-pkg" },
			undefined,
			undefined,
			toolContext(),
		);
		expect(
			firstText(bossRes.content).includes("t-legacy-pkg"),
			`Old package task must be visible on frontend: ${firstText(bossRes.content)}`,
		).toBeTruthy();
		expect(
			firstText(bossRes.content).includes("pending_review") ||
				firstText(bossRes.content).includes("active"),
			`Old package task on frontend must carry normalized state: ${firstText(bossRes.content)}`,
		).toBeTruthy();
		const rackText = readMemberTasksFromDisk(legacy.paths.root, "w1", "worker");
		expect(
			rackText.includes("- t-legacy-pkg [active]"),
			`Old package task must be visible on rack side and normalized to active: ${rackText}`,
		).toBeTruthy();
		expect(
			sameBytes(readFileSync(legacy.paths.assignedTasks), legacyBytes),
			"Reading the old package on either side must not modify it",
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});

// ---------------------------------------------------------------- Normalization: boolean encodings written by external tools
it("ledger read accepts the boolean encodings an external writer leaves for deliverableReceiptPending", async () => {
	const { paths } = freshProject("ledger-receipt-pending-encodings");
	const seededRow: UnifiedTaskRecord = {
		taskId: "t-enc-true", target: "w1", assigner: "boss", assignerLabel: "boss", text: "goal",
		state: "pending_review", createdAt: Date.now(), generation: 1,
		reportPath: join(paths.projectRoot, ".pi/steward", "seed-report.md"),
		deliverableVersion: 1, deliverablePath: join(paths.members, "w1", "deliverables", "t-enc-true.v1.md"),
	};
	writeTaskLedger(paths, new Map<string, UnifiedTaskRecord>([["t-enc-true", seededRow]]));
	const ledgerPath = paths.tasks;
	const raw = JSON.parse(readFileSync(ledgerPath, "utf8")) as { tasks?: Array<Record<string, unknown>> } & { v?: number };
	const rows = (raw.tasks ?? []) as Array<Record<string, unknown>>;
	const target = rows.find((row) => row.taskId === "t-enc-true");
	expect(target, "the seeded row must be in the ledger").toBeTruthy();
	// A hand-edited or script-written ledger may leave `1`/`"true"` instead of `true`; both mean "the receipt is still pending".
	target!.deliverableReceiptPending = "true";
	writeJsonAtomic(ledgerPath, raw);
	expect(readTaskLedger(paths).get("t-enc-true")?.deliverableReceiptPending, `a string "true" must survive: ${JSON.stringify(target)}`).toBe(true);
	target!.deliverableReceiptPending = 1;
	writeJsonAtomic(ledgerPath, raw);
	expect(readTaskLedger(paths).get("t-enc-true")?.deliverableReceiptPending, "a numeric 1 must survive").toBe(true);
	target!.deliverableReceiptPending = "false";
	writeJsonAtomic(ledgerPath, raw);
	expect(readTaskLedger(paths).get("t-enc-true")?.deliverableReceiptPending, "anything else must be dropped").toBeUndefined();
});
