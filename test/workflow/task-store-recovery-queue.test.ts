/**
 * Domain B (`task-ledger-persist`): restart recovery, queueing and dir claiming.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim.
 * Shared fixtures live in `_ledger-fixture.ts`, cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { reportFile } from "../../src/project/paths.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import * as journal from "../../src/workflow/task-journal.ts";
import {
	readTaskLedger,
	writeTaskLedger,
} from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import {
	breakLedgerWrite,
	buildTeam,
	doneOutcome,
	expectDefined,
	failedOutcome,
	freshGitProject,
	mustGet,
	runOf,
	runtimeInternals,
	seedLedger,
	statIsDir,
	stubPool,
	tasksInternals,
} from "./_ledger-fixture.ts";

it("task-ledger-persist/E33-Window rework adds priorReportKey to first-run run: row with reworkPrompt is settled as soon as report lands, restart does not mistakenly recover", async () => {
	const fixture = freshGitProject("ledger-window-prior-key");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-window-prior-key",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const roundEntered = Promise.withResolvers();
	rt.pool.runTask = async () => {
		roundEntered.resolve();
		throw new Error("E33 only verify window merge, do not finish this round");
	};
	let taskId: string;
	try {
		const created = await rt.createTask(
			"w1",
			"First round task: instruction appended in window",
		);
		taskId = created.taskId;
		await roundEntered.promise;
		const runBefore = readTaskLedger(fixture.paths).get(taskId)?.run;
		expect(
			runBefore && runBefore.priorReportKey === undefined,
			`Precondition: first run does not carry priorReportKey: ${JSON.stringify(runBefore)}`,
		).toBeTruthy();
		// Execution-time window: `prepareTaskWorkspace` has already set started, `pending.dirReady` is not set yet (the real entry takes R5 merge at this point).
		const livePending = expectDefined(
			rt.pending.get(taskId),
			"Precondition: livePending must exist",
		);
		expect(
			livePending?.started,
			"Precondition: the round must already be running",
		).not.toBe(undefined);
		livePending.dirReady = false;
		const talk = await rt.reworkTask(
			"boss",
			taskId,
			`Append in the window: ${taskId} add a sentence`,
		);
		expect(
			talk.ok,
			`The append within the window must succeed: ${JSON.stringify(talk)}`,
		).toBeTruthy();
		const afterTalk = readTaskLedger(fixture.paths).get(taskId);
		expect(
			afterTalk?.run?.reworkPrompt?.includes("add a sentence"),
			`The window branch must land the body into run.reworkPrompt (crash boundary): ${JSON.stringify(afterTalk?.run)}`,
		).toBeTruthy();
		expect(
			typeof afterTalk?.run?.priorReportKey === "string" &&
				afterTalk.run.priorReportKey.length > 0,
			`When the window branch only fills in the body, it must also fill in the pre-rework report baseline (without it, the report is judged never to settle even after landing): ${JSON.stringify(afterTalk?.run)}`,
		).toBeTruthy();
		// The report was published but the run was kept (in the real wrap-up `ownStarted`/session do not match, so run is not cleared; see `settleDeliveredReport`;
		// both cross-foreground registration and rows left by older versions take this rule).
		const member = expectDefined(
			rt.team.members.w1,
			"Precondition: member must exist",
		);
		rt.delivery.deliverReport(member, {
			kind: "report",
			generation: member.generation ?? 1,
			escalate: false,
			reportKind: "done",
			taskId,
			text: "conclusion: delivery complete per the appended instruction",
		});
		tasksInternals(rt.tasks).settleDeliveredReport({
			taskId,
			pending: { ...livePending, started: undefined },
			reportPath: reportFile(fixture.paths, taskId),
			startedAt: expectDefined(
				livePending.acceptedAt,
				"Precondition: pending must have acceptedAt",
			),
			cleanupWarning: undefined,
		});
		const reportPath = reportFile(fixture.paths, taskId);
		expect(
			existsSync(reportPath),
			"Precondition: settle must publish the report to disk",
		).toBeTruthy();
		const settledRow = readTaskLedger(fixture.paths).get(taskId);
		expect(
			settledRow?.reportedDone,
			`Precondition: ledger must have submitted report: ${JSON.stringify(settledRow)}`,
		).toBe(true);
		expect(
			settledRow?.run?.reworkPrompt,
			"Precondition: settle must retain the run snapshot of this rework",
		).not.toBe(undefined);
		const settled = journal.isTaskReportSettled(fixture.paths, {
			taskId,
			reworkPrompt: expectDefined(
				settledRow?.run?.reworkPrompt,
				"Precondition: run must retain the body of this rework",
			),
			priorReportKey: expectDefined(
				settledRow?.run?.priorReportKey,
				"Precondition: run must retain priorReportKey",
			),
			acceptedAt: expectDefined(
				settledRow?.run?.acceptedAt,
				"Precondition: run must retain acceptedAt",
			),
		});
		expect(
			settled,
			`This round must be settled after the report lands (missing baseline will always judge unsettled → restart repeatedly mis-recovers): ${JSON.stringify(settledRow?.run)}`,
		).toBe(true);
		expect(
			!journal.readTasks(fixture.paths).some((item) => item.taskId === taskId),
			"Settled rework rows must not reappear in the pending-recovery snapshot",
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
	// Restart: settled rows must not be queued again by resumeTasks.
	const rt2 = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-window-prior-key",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt2);
	let reruns = 0;
	rt2.pool.runTask = async () => {
		reruns += 1;
		return doneOutcome("Should not run again");
	};
	try {
		const resumed = rt2.tasks.resumeTasks();
		expect(
			resumed === 0 && reruns === 0,
			`A rework round that has submitted its report and is awaiting acceptance must not be mistakenly resumed: resumed=${resumed}, reruns=${reruns}`,
		).toBeTruthy();
	} finally {
		await rt2.stopAndWait();
		rt2.stop();
	}
});
it("task-ledger-persist/E34-Old version missing baseline row judged by report write time: previous round old report=unsettled, this round new report=settled, with baseline both sides as before", async () => {
	const fixture = freshProject("journal-legacy-settle");
	const taskId = "t-20261206132000-legacy-settle";
	const reportPath = reportFile(fixture.paths, taskId);
	mkdirSync(dirname(reportPath), { recursive: true });
	const base = { taskId, reworkPrompt: "[rework from boss]\nadd a line" };
	try {
		// (1) No report: unsettled whether or not there is a baseline.
		expect(
			journal.isTaskReportSettled(fixture.paths, {
				...base,
				acceptedAt: Date.now(),
				started: { at: Date.now() },
			}),
			"Must be judged unsettled when no report file exists",
		).toBe(false);
		// (2) A previous round's old report (mtime earlier than this round's start): must judge unsettled even without a baseline, so recovery can rerun it.
		const oldAt = Date.now() - 60_000;
		writeFileSync(reportPath, "Previous round's old report", "utf8");
		utimesSync(reportPath, oldAt / 1000, oldAt / 1000);
		expect(
			journal.isTaskReportSettled(fixture.paths, {
				...base,
				acceptedAt: oldAt + 1_000,
				started: { at: oldAt + 2_000 },
			}),
			`Missing baseline and report earlier than this round's start must be judged unsettled: ${JSON.stringify(journal.reportStatKey(reportPath))}`,
		).toBe(false);
		// (3) This round's new report (mtime later than this round's start): must judge settled even without a baseline, never restoring it by mistake.
		writeFileSync(reportPath, "This round's new report", "utf8");
		const startedAt = Date.now() - 5_000;
		expect(
			journal.isTaskReportSettled(fixture.paths, {
				...base,
				acceptedAt: startedAt - 1_000,
				started: { at: startedAt },
			}),
			"When the baseline is missing but the report was written after this round's start, it must be judged settled",
		).toBe(true);
		// (4) With a baseline: existing semantics untouched — baseline equals current stat => unsettled; differs => settled.
		const currentKey = journal.reportStatKey(reportPath);
		expect(
			journal.isTaskReportSettled(fixture.paths, {
				...base,
				priorReportKey: currentKey,
				acceptedAt: 1,
				started: { at: 1 },
			}),
			"Baseline present and matching current report must be judged unsettled",
		).toBe(false);
		expect(
			journal.isTaskReportSettled(fixture.paths, {
				...base,
				priorReportKey: "0:0:0",
				acceptedAt: 1,
				started: { at: 1 },
			}),
			"Baseline present and report updated must be judged settled",
		).toBe(true);
		// (5) Non-rework rows keep "a report exists means settled".
		expect(
			journal.isTaskReportSettled(fixture.paths, {
				taskId,
				acceptedAt: 1,
				started: { at: 1 },
			}),
			"Non-rework row report exists means already settled",
		).toBe(true);
	} finally {
		rmSync(fixture.dir, { recursive: true, force: true });
	}
});
it("task-ledger-persist/E35a-Window rework write failure (non-root/Windows): even if callback ran, does not leak pending baseline, ledger zero writes", async (ctx) => {
	// chmod cannot produce a real write failure on root / Windows: reuse this domain's I7 conditional skip; the success-path assertion stays in E35.
	if (process.platform === "win32")
		ctx.skip("chmod on Windows does not produce a portable read failure");
	if (process.getuid?.() === 0)
		ctx.skip("revoking write permission under root does not produce EACCES");
	const fixture = freshGitProject("ledger-window-baseline-unpersisted");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-window-baseline-unpersisted",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const roundEntered = Promise.withResolvers();
	rt.pool.runTask = async (_name, _text, _timeout, signal) => {
		roundEntered.resolve();
		await new Promise((resolve) => {
			if (signal?.aborted) return resolve(undefined);
			signal?.addEventListener("abort", () => resolve(undefined), {
				once: true,
			});
		});
		return failedOutcome("cancelled");
	};
	const stewardDir = dirname(fixture.paths.tasks);
	let taskId: string;
	try {
		const created = await rt.createTask(
			"w1",
			"window rework baseline: write-to-disk failure",
		);
		taskId = created.taskId;
		await roundEntered.promise;
		const pending = expectDefined(
			rt.pending.get(taskId),
			"Precondition: pending must exist",
		);
		expect(
			pending?.started,
			"Precondition: the round must already be running",
		).not.toBe(undefined);
		pending.dirReady = false;
		// Ledger write failed (steward root read-only): the callback ran once but nothing persisted, so the baseline on pending must not land in memory first
		// (otherwise retries/later snapshots would carry an unpersisted baseline into the next round and leak a "settled" credential).
		chmodSync(stewardDir, 0o555);
		try {
			const talk = await rt.reworkTask(
				"boss",
				taskId,
				"Reject when persist fails",
			);
			expect(
				!talk.ok,
				`on write failure, rework must fail explicitly: ${JSON.stringify(talk)}`,
			).toBeTruthy();
		} finally {
			chmodSync(stewardDir, 0o755);
		}
		expect(
			rt.pending.get(taskId)?.priorReportKey,
			`Not persisted must not first pollute the live pending baseline: ${JSON.stringify(rt.pending.get(taskId)?.priorReportKey)}`,
		).toBe(undefined);
		const failedRow = readTaskLedger(fixture.paths).get(taskId);
		expect(
			failedRow?.run?.priorReportKey,
			`Ledger must not have a baseline write: ${JSON.stringify(failedRow?.run)}`,
		).toBe(undefined);
		expect(
			failedRow?.run?.reworkPrompt,
			`Ledger must not have a body write: ${JSON.stringify(failedRow?.run)}`,
		).toBe(undefined);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E35-Window rework baseline only recognizes persistence: existing baseline untouched, after successful persistence pending inherits same baseline", async () => {
	const fixture = freshGitProject("ledger-window-baseline-persist");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-window-baseline-persist",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const roundEntered = Promise.withResolvers();
	rt.pool.runTask = async (_name, _text, _timeout, signal) => {
		roundEntered.resolve();
		await new Promise((resolve) => {
			if (signal?.aborted) return resolve(undefined);
			signal?.addEventListener("abort", () => resolve(undefined), {
				once: true,
			});
		});
		return failedOutcome("cancelled");
	};
	let taskId;
	try {
		const created = await rt.createTask(
			"w1",
			"window rework baseline: existing baseline untouched, missing baseline inherited later",
		);
		taskId = created.taskId;
		await roundEntered.promise;
		const pending = expectDefined(
			rt.pending.get(taskId),
			"Precondition: pending must exist",
		);
		expect(
			pending?.started,
			"Precondition: the round must already be running",
		).not.toBe(undefined);
		expectDefined(pending, "Precondition: pending must exist").dirReady = false;
		// (2) A baseline already exists (one on run and one on pending): after a successful rework it stays byte-identical.
		const ledger = readTaskLedger(fixture.paths);
		runOf(
			mustGet(ledger, taskId, "Precondition: ledger must exist"),
		).priorReportKey = "k-keep";
		writeTaskLedger(fixture.paths, ledger);
		rt.tasks.reloadAssignedTasks();
		expectDefined(pending, "Precondition: pending must exist").priorReportKey =
			"k-keep";
		const keep = await rt.reworkTask(
			"boss",
			taskId,
			`Existing baseline: add one more line to ${taskId}`,
		);
		expect(
			keep.ok,
			`Window rework with an existing baseline must succeed: ${JSON.stringify(keep)}`,
		).toBeTruthy();
		const keptRow = readTaskLedger(fixture.paths).get(taskId);
		expect(
			keptRow?.run?.priorReportKey,
			`An existing baseline must remain unchanged: ${JSON.stringify(keptRow?.run)}`,
		).toBe("k-keep");
		expect(
			expectDefined(pending, "Precondition: pending must exist").priorReportKey,
			`pending with an existing baseline must remain untouched: ${expectDefined(pending, "precondition: pending must exist").priorReportKey}`,
		).toBe("k-keep");

		// (3) Success path without a baseline: after persisting, pending inherits the ledger's copy (same value, no writing each their own).
		const ledger2 = readTaskLedger(fixture.paths);
		delete runOf(mustGet(ledger2, taskId, "Precondition: ledger2 must exist"))
			.priorReportKey;
		writeTaskLedger(fixture.paths, ledger2);
		rt.tasks.reloadAssignedTasks();
		delete expectDefined(pending, "Precondition: pending must exist")
			.priorReportKey;
		const fresh = await rt.reworkTask(
			"boss",
			taskId,
			`Backfill baseline: ${taskId} settle`,
		);
		expect(
			fresh.ok,
			`Window rework without baseline must succeed: ${JSON.stringify(fresh)}`,
		).toBeTruthy();
		const freshRow = expectDefined(
			readTaskLedger(fixture.paths).get(taskId),
			"Precondition: freshRow must exist",
		);
		expect(
			typeof freshRow?.run?.priorReportKey === "string" &&
				freshRow.run.priorReportKey.length > 0,
			`After successful persist run must carry baseline: ${JSON.stringify(freshRow?.run)}`,
		).toBeTruthy();
		expect(
			expectDefined(pending, "Precondition: pending must exist").priorReportKey,
			`pending inherits the same baseline only after the ledger confirms persistence: ${JSON.stringify({ pending: pending.priorReportKey, run: runOf(freshRow).priorReportKey })}`,
		).toBe(runOf(freshRow).priorReportKey);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/N1-Non-file report not judged settled: directory/symlink placeholder retains recovery eligibility; only readable regular file counts as settlement evidence", async () => {
	const fixture = freshProject("journal-nonfile-report");
	const taskId = "t-20261206133000-nonfile-report";
	const reportPath = reportFile(fixture.paths, taskId);
	mkdirSync(dirname(reportPath), { recursive: true });
	const startedAt = Date.now() - 5_000;
	const base = {
		taskId,
		reworkPrompt: "[rework from boss]\nadd a line",
		acceptedAt: startedAt - 1_000,
		started: { at: startedAt },
	};
	const seededRec = {
		taskId,
		target: "w1",
		assigner: "boss",
		assignerLabel: "boss",
		text: "Body",
		state: "active",
		reportPath,
		createdAt: base.acceptedAt,
		generation: 1,
		run: {
			sessionId: "sess-nonfile-report",
			sender: "boss",
			generation: 1,
			acceptedAt: base.acceptedAt,
			started: { at: startedAt },
			reworkPrompt: base.reworkPrompt,
		},
	};
	try {
		// (1) The report path is occupied by a directory: directories also have ino/mtime/size, but they are never this round's settle report — judging them settled would restore and rerun by mistake.
		mkdirSync(reportPath);
		utimesSync(reportPath, Date.now() / 1000, Date.now() / 1000);
		expect(
			journal.reportStatKey(reportPath),
			`A directory placeholder must not sign the report: ${JSON.stringify(journal.reportStatKey(reportPath))}`,
		).toBe("missing");
		expect(
			journal.isTaskReportSettled(fixture.paths, base),
			`Missing baseline + directory placeholder must be judged unsettled: ${JSON.stringify(journal.reportStatKey(reportPath))}`,
		).toBe(false);
		seedLedger(fixture.paths, [seededRec]);
		expect(
			journal.readTasks(fixture.paths).some((task) => task.taskId === taskId),
			"The directory placeholder row must remain in readTasks awaiting recovery re-settlement/re-run",
		).toBeTruthy();
		// (2) A baseline (missing) plus a directory placeholder: both sides must be "missing", never compared into an "updated report".
		expect(
			journal.isTaskReportSettled(fixture.paths, {
				...base,
				priorReportKey: "missing",
			}),
			`Baseline (missing) + directory placeholder must be judged unsettled: ${JSON.stringify(journal.reportStatKey(reportPath))}`,
		).toBe(false);
		// (3) The same path replaced by a readable regular file written after the start: only this counts as this round's settle evidence, and the ledger row is collected.
		rmSync(reportPath, { recursive: true, force: true });
		writeFileSync(reportPath, "This round's report", "utf8");
		const currentKey = journal.reportStatKey(reportPath);
		expect(
			currentKey,
			"A readable regular file must be given a stat signature",
		).not.toBe("missing");
		expect(
			journal.isTaskReportSettled(fixture.paths, base),
			"A readable regular file written after this round's start must be judged as settled",
		).toBe(true);
		expect(
			!journal.readTasks(fixture.paths).some((task) => task.taskId === taskId),
			"Settled rows must be removed from readTasks",
		).toBeTruthy();
		// (4) With a baseline on both sides: equal to the current regular file's stat => unsettled; replaced by a new regular file => settled.
		expect(
			journal.isTaskReportSettled(fixture.paths, {
				...base,
				priorReportKey: currentKey,
			}),
			"Baseline (old file) with report not updated must be judged unsettled",
		).toBe(false);
		writeFileSync(reportPath, "New report after rework", "utf8");
		expect(
			journal.isTaskReportSettled(fixture.paths, {
				...base,
				priorReportKey: currentKey,
			}),
			"Baseline (old file) + replaced with new regular file must be judged settled",
		).toBe(true);
		// (5) A symlink pointing at a regular file: the link itself is not a report file (reports are written by writeFile+renameSync as regular files).
		const realReport = join(fixture.dir, "real-report-target.md");
		writeFileSync(realReport, "Report of the link target", "utf8");
		rmSync(reportPath, { force: true });
		symlinkSync(realReport, reportPath);
		expect(
			journal.reportStatKey(reportPath),
			`A symlink must not sign the report: ${JSON.stringify(journal.reportStatKey(reportPath))}`,
		).toBe("missing");
		expect(
			journal.isTaskReportSettled(fixture.paths, base),
			"A symlink placeholder must be judged unsettled (retain recovery eligibility)",
		).toBe(false);
		expect(
			journal.isTaskReportSettled(fixture.paths, {
				...base,
				priorReportKey: "missing",
			}),
			"Baseline (missing) + symlink placeholder must be judged unsettled",
		).toBe(false);
		// (6) Non-rework rows likewise only accept regular files: a directory/link placeholder is not a report and must not cost it its recovery eligibility.
		rmSync(reportPath, { force: true });
		mkdirSync(reportPath);
		expect(
			journal.isTaskReportSettled(fixture.paths, {
				taskId,
				acceptedAt: base.acceptedAt,
			}),
			"Non-rework row encountering directory placeholder must also be judged unsettled",
		).toBe(false);
	} finally {
		rmSync(fixture.dir, { recursive: true, force: true });
	}
});
it("task-ledger-persist/N2-Settlement judgment uses only one lstat snapshot: existence evidence and key/mtime from same source, no second stat", async () => {
	const fixture = freshProject("journal-single-snapshot");
	const taskId = "t-20261206134000-single-snapshot";
	const reportPath = reportFile(fixture.paths, taskId);
	mkdirSync(dirname(reportPath), { recursive: true });
	const startedAt = Date.now() - 5_000;
	const base = {
		taskId,
		reworkPrompt: "[rework from boss]\nadd a line",
		acceptedAt: startedAt - 1_000,
		started: { at: startedAt },
	};
	try {
		// (1) A directory placeholder has no snapshot: when the judging entry cannot obtain "regular file" evidence it is directly unsettled and never goes on to compute the key.
		mkdirSync(reportPath);
		expect(
			journal.reportSnapshot(reportPath),
			"A directory placeholder must not produce a report snapshot",
		).toBe(undefined);
		expect(
			journal.reportStatKey(reportPath),
			"A directory placeholder must not sign a report",
		).toBe("missing");
		// (2) A regular file: one snapshot serves as evidence and yields key/mtime, with the key sourced identically to reportStatKey.
		rmSync(reportPath, { recursive: true, force: true });
		writeFileSync(reportPath, "This round's report", "utf8");
		const snap = expectDefined(
			journal.reportSnapshot(reportPath),
			"Precondition: snap must exist",
		);
		expect(
			snap !== undefined &&
				typeof snap.key === "string" &&
				typeof snap.mtimeMs === "number",
			`Ordinary file must produce a snapshot: ${JSON.stringify(snap)}`,
		).toBeTruthy();
		expect(
			snap.key,
			"key must come from the same source as the snapshot, not from a second stat",
		).toBe(journal.reportStatKey(reportPath));
		expect(
			snap.mtimeMs,
			"Snapshot mtime must be this file's own",
		).toBeGreaterThan(startedAt);
		// (3) Judging and snapshot are consistent: taking the snapshot's key as the baseline => unsettled; using an old baseline => settled.
		expect(
			journal.isTaskReportSettled(fixture.paths, {
				...base,
				priorReportKey: snap.key,
			}),
			"Snapshot key used as baseline must be judged unsettled",
		).toBe(false);
		expect(
			journal.isTaskReportSettled(fixture.paths, {
				...base,
				priorReportKey: "0:0:0",
			}),
			"Old baseline + snapshot proving a new report must be judged as settled",
		).toBe(true);
	} finally {
		rmSync(fixture.dir, { recursive: true, force: true });
	}
});
it("task-ledger-persist/H2-Submit report publishes report before clearing run: on ledger write failure keep run, restart self-heals from new report", async () => {
	const fixture = freshProject("ledger-report-reconcile");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-report-reconcile",
			deliverToBoss: () => {},
			onWarning: () => {},
		}),
	);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setContext = async () => {};
	let abort: (() => void) | undefined;
	const entered = Promise.withResolvers();
	rt.pool.runTask = async (_name, _prompt, _timeout, signal) => {
		entered.resolve();
		return new Promise((resolve) => {
			abort = () => resolve({ status: "failed", text: "aborted" });
			signal?.addEventListener("abort", abort, { once: true });
		});
	};
	try {
		const task = await rt.createTask("w1", "Report publish window");
		await entered.promise;
		const pending = expectDefined(
			rt.pending.get(task.taskId),
			"Precondition: pending must exist",
		);
		expect(
			pending?.started,
			`Precondition: task must have an in-flight run: ${JSON.stringify(pending?.started)}`,
		).toBeTruthy();
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			const rec = expectDefined(
				tasks.get(task.taskId),
				"Precondition: rec must exist",
			);
			expect(
				rec,
				"Precondition: the ledger must contain the task",
			).toBeTruthy();
			rec.reportedDone = true;
			rec.lastReportText = "DELIVERY";
			markDirty();
			return true;
		});
		const reportPath = reportFile(fixture.paths, task.taskId);
		rmSync(reportPath, { force: true });
		const restore = breakLedgerWrite(fixture.paths);
		try {
			// Simulate a crash window: the report's rename succeeds first, then the ledger write fails (run not cleared).
			tasksInternals(rt.tasks).settleDeliveredReport({
				taskId: task.taskId,
				pending,
				reportPath,
				startedAt: expectDefined(
					pending.started,
					"Precondition: pending must exist",
				).at,
				cleanupWarning: undefined,
			});
		} finally {
			restore();
		}
		expect(
			existsSync(reportPath),
			"The report must be published before clearing the run",
		).toBeTruthy();
		const still = readTaskLedger(fixture.paths).get(task.taskId);
		expect(
			still?.run,
			"When the ledger write fails, the run must be preserved and not cleared early",
		).toBeTruthy();

		// Restart: the report's mtime is later than this round's start, so pending_review must be filled in and the leftover run cleared.
		const resumed = rt.resumeTasks();
		expect(
			resumed,
			`An already published report must not be mistakenly redelivered: ${resumed}`,
		).toBe(0);
		const healed = expectDefined(
			readTaskLedger(fixture.paths).get(task.taskId),
			"Precondition: healed must exist",
		);
		expect(
			healed?.state,
			`must self-heal to pending_review after restart: ${healed?.state}`,
		).toBe("pending_review");
		expect(
			!healed.run,
			`residual run must be cleared after restart: ${JSON.stringify(healed.run)}`,
		).toBeTruthy();
	} finally {
		abort?.();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/H-new-Report persist failure (report path occupied by directory) leaves no *.tmp; success path still writes formal report", async () => {
	const fixture = freshProject("ledger-report-tmp");
	buildTeam(fixture);
	let release: (() => void) | undefined;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let gated = true;
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-report-tmp",
			deliverToBoss: () => {},
			onWarning: () => {},
		}),
	);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = async () => {
		if (gated) await gate;
		return doneOutcome("conclusion: delivery complete");
	};
	const reportsDir = dirname(reportFile(fixture.paths, "probe"));
	const leftovers = () =>
		readdirSync(reportsDir).filter((name) => name.endsWith(".tmp"));
	try {
		// Scenario A: when the member delivers and publishes (settleTaskOutcome) the report path is occupied by a directory => rename fails
		const a = await rt.createTask(
			"w1",
			"Submit report publish failure scenario",
		);
		const reportA = reportFile(fixture.paths, a.taskId);
		rmSync(reportA, { force: true });
		mkdirSync(reportA, { recursive: true });
		gated = false;
		release?.();
		await rt.settlePending(3000);
		expect(
			existsSync(reportA) && statIsDir(reportA),
			"Precondition: the report path should still be the placeholder directory",
		).toBeTruthy();
		expect(
			leftovers().length,
			`no *.tmp may remain after submit report publish failure: ${leftovers().join(", ")}`,
		).toBe(0);
		// Scenario B: the settle acceptance report (finishTask's afterWrite) likewise cleans up the tmp file
		const b = await rt.createTask("w2", "close report failure scenario");
		await rt.settlePending(3000);
		const reportB = reportFile(fixture.paths, b.taskId);
		rmSync(reportB, { force: true });
		mkdirSync(reportB, { recursive: true });
		await rt.finishTask("boss", b.taskId, {
			outcome: "done",
			summary: "Acceptance passed",
		});
		expect(
			statIsDir(reportB),
			"Precondition: the finish report path should still be a placeholder directory",
		).toBeTruthy();
		expect(
			leftovers().length,
			`No *.tmp must remain after the finish report fails to persist: ${leftovers().join(", ")}`,
		).toBe(0);
		// Scenario C: the success path behaves unchanged — the formal report is written normally with no tmp leftovers
		const c = await rt.createTask("w2", "Success path control");
		await rt.settlePending(3000);
		const reportC = reportFile(fixture.paths, c.taskId);
		const fin = await rt.finishTask("boss", c.taskId, {
			outcome: "done",
			summary: "Success path acceptance",
		});
		expect(
			fin.ok,
			`Success path finish must succeed: ${JSON.stringify(fin)}`,
		).toBeTruthy();
		expect(
			readFileSync(reportC, "utf8").includes("Success path acceptance"),
			"Success path must write a formal report including the acceptance conclusion",
		).toBeTruthy();
		expect(
			leftovers().length,
			"Success path must likewise leave no *.tmp residue",
		).toBe(0);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
