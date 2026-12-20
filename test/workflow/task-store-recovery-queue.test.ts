/**
 * Domain B (`task-ledger-persist`): restart recovery, queueing and dir claiming.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim.
 * Shared fixtures live in `_ledger-fixture.ts`, cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import {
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
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import {
	breakLedgerWrite,
	buildTeam,
	doneOutcome,
	expectDefined,
	runtimeInternals,
	seedLedger,
	statIsDir,
	tasksInternals,
} from "./_ledger-fixture.ts";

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
		const reportPath = task.reportPath;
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
	const leftoversOf = (dirPath: string) =>
		existsSync(dirPath) ? readdirSync(dirPath).filter((name) => name.endsWith(".tmp")) : [];
	try {
		// Scenario A: when the member delivers and publishes (settleTaskOutcome) the report path is occupied by a directory => rename fails
		const a = await rt.createTask(
			"w1",
			"Submit report publish failure scenario",
		);
		const reportA = a.reportPath;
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
			leftoversOf(dirname(reportA)).length,
			`no *.tmp may remain after submit report publish failure: ${leftoversOf(dirname(reportA)).join(", ")}`,
		).toBe(0);
		// Scenario B: the settle acceptance report (finishTask's afterWrite) likewise cleans up the tmp file
		const b = await rt.createTask("w2", "close report failure scenario");
		await rt.settlePending(3000);
		const reportB = b.reportPath;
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
			leftoversOf(dirname(reportB)).length,
			`No *.tmp must remain after the finish report fails to persist: ${leftoversOf(dirname(reportB)).join(", ")}`,
		).toBe(0);
		// Scenario C: the success path behaves unchanged — the formal report is written normally with no tmp leftovers
		const c = await rt.createTask("w2", "Success path control");
		await rt.settlePending(3000);
		const reportC = c.reportPath;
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
			leftoversOf(dirname(reportC)).length,
			"Success path must likewise leave no *.tmp residue",
		).toBe(0);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
