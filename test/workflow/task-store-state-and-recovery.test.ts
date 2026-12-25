import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { reportFile } from "../../src/project/paths.ts";
import { DISK_LEDGER_STATES } from "../../src/rack/member-tasks.ts";
import { SETTLE_STATES, START_STATES } from "../../src/workflow/runtime-tasks.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import * as journal from "../../src/workflow/task-journal.ts";
import { readLegacyAssigned, readTaskLedger, readTaskLedgerState, TASK_LEDGER_STATES, TaskLedgerCorruptError, type TaskLedgerStatesCoverLifecycle, TaskStore } from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import { breakLedgerWrite, buildTeam, doneOutcome, expectDefined, ledgerRecord, runtimeInternals, seedLedger, sha256, statIsDir, tasksInternals } from "./_ledger-fixture.ts";
import { root, typeScriptStripUnsupported } from "./_task-model-fixture.ts";

describe("task-store-duplicate-id", () => {
	/**
	 * Duplicate `taskId` in the ledger: read it as corruption, never as "last one wins".
	 *
	 * The Map keyed by `taskId` (`src/workflow/task-store.ts:readTaskLedgerState`) silently replaced an earlier row with a later one sharing the same id,
	 * and the next write (which serialises that Map) dropped the earlier work order for good. Every case below stages that file by hand and asserts the
	 * deterministic outcome: a named, refusing read (bytes untouched), or - for the retained legacy package - the first copy plus a diagnostic.
	 */

	it("v2 ledger: two rows sharing one taskId are refused as corruption instead of overwriting the first row", () => {
		const fixture = freshProject("dup-id-v2");
		const paths = fixture.paths;
		const bytes = JSON.stringify({
			version: 2,
			tasks: [
				{ ...ledgerRecord(paths, "t-dup"), text: "the earlier work order", target: "w1" },
				{ ...ledgerRecord(paths, " t-dup "), text: "the later work order", target: "w2" },
				ledgerRecord(paths, "t-ok"),
			],
		});
		writeFileSync(paths.tasks, bytes);
		const before = sha256(paths.tasks);

		let caught: unknown;
		expect(
			(() => {
				try {
					readTaskLedgerState(paths).tasks.size;
					return false;
				} catch (error) {
					caught = error;
					return true;
				}
			})(),
			"Precondition: the duplicate must not be readable as a one-row ledger",
		).toBe(true);
		expect(caught instanceof TaskLedgerCorruptError, `expected a TaskLedgerCorruptError, got ${String(caught)}`).toBe(true);
		const message = (caught as Error).message;
		expect(message).toMatch(/record #2/);
		expect(message).toMatch(/taskId=t-dup/);
		expect(message).toMatch(/duplicates the taskId of an earlier record/);
		expect(() => readTaskLedger(paths), "the public read must refuse the same file").toThrow(TaskLedgerCorruptError);
		expect(sha256(paths.tasks), "a refused read must leave the file byte-identical for manual repair").toBe(before);
	});

	it("ids that collide only after trimming the surrounding blanks are refused and the bytes are kept", () => {
		const fixture = freshProject("dup-id-blank");
		const paths = fixture.paths;
		writeFileSync(
			paths.tasks,
			JSON.stringify({
				version: 2,
				tasks: [
					{ ...ledgerRecord(paths, "t-1"), text: "earlier order", target: "w1" },
					{ ...ledgerRecord(paths, " t-1 "), text: "later order", target: "w2" },
				],
			}),
		);
		const before = sha256(paths.tasks);
		expect(() => readTaskLedger(paths), "` t-1 ` and `t-1` are the same work order").toThrow(TaskLedgerCorruptError);
		expect(() => readTaskLedger(paths)).toThrow(/record #2 \(taskId=t-1\) duplicates the taskId of an earlier record/);
		expect(sha256(paths.tasks), "a refused read keeps the original bytes").toBe(before);
		expect(readFileSync(paths.tasks, "utf8")).toMatch(/earlier order/);
		expect(readFileSync(paths.tasks, "utf8")).toMatch(/later order/);
	});

	it("a write through the store refuses the duplicate ledger instead of persisting the surviving rows", () => {
		const fixture = freshProject("dup-id-write");
		const paths = fixture.paths;
		writeFileSync(
			paths.tasks,
			JSON.stringify({
				version: 2,
				tasks: [
					{ ...ledgerRecord(paths, "t-dup"), text: "earlier", target: "w1" },
					{ ...ledgerRecord(paths, "t-dup"), text: "later", target: "w2" },
				],
			}),
		);
		const before = sha256(paths.tasks);
		const readFaults: string[] = [];
		const store = new TaskStore(paths, { onReadFault: (message: string) => readFaults.push(message) });
		store.load();

		let thrown: unknown;
		expect(
			(() => {
				try {
					store.mutate(
						(tasks, markDirty) => {
							tasks.delete("t-gone");
							markDirty();
						},
						{ strict: true },
					);
					return false;
				} catch (error) {
					thrown = error;
					return true;
				}
			})(),
			"a mutation on a corrupt ledger must fail closed rather than write the lossy map",
		).toBe(true);
		expect(String(thrown)).toMatch(/nothing was persisted this time/);
		expect(sha256(paths.tasks), "no row may be dropped by a write").toBe(before);
		expect(readFileSync(paths.tasks, "utf8")).toMatch(/earlier/);
		expect(readFileSync(paths.tasks, "utf8")).toMatch(/later/);
		expect(readFaults.join("\n"), "the refused read is reported, so the user sees why the team is stalled").toMatch(/duplicates the taskId/);
	});

	it("legacy v1 snapshot tasks.json: the duplicate is refused the same way", () => {
		const fixture = freshProject("dup-id-v1");
		const paths = fixture.paths;
		const legacyRow = (taskId: string, target: string) => ({ taskId, target, text: `${target} order` });
		writeFileSync(paths.tasks, JSON.stringify({ version: 1, tasks: [legacyRow("t-old", "w1"), legacyRow("t-old", "w2")] }));
		const before = sha256(paths.tasks);
		expect(() => readTaskLedgerState(paths), "a v1 snapshot with a duplicate id is data loss too").toThrow(TaskLedgerCorruptError);
		expect(() => readTaskLedgerState(paths)).toThrow(/legacy snapshot record #2/);
		expect(sha256(paths.tasks)).toBe(before);
	});

	it("retained legacy package assigned-tasks.json: the first copy is kept and the collision is reported, not overwritten", () => {
		const fixture = freshProject("dup-id-package");
		const paths = fixture.paths;
		const row = (taskId: string, target: string) => ({ taskId, target, text: `${target} order` });
		writeFileSync(paths.assignedTasks, JSON.stringify({ version: 1, tasks: [row("t-legacy", "w1"), row("t-legacy", "w2"), row("t-other", "w1")] }));
		writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [] }));
		const before = sha256(paths.assignedTasks);

		const faults: string[] = [];
		const read = readLegacyAssigned(paths);
		expect(read.status, "the package stays parsable; only the colliding row is skipped").toBe("parsed");
		expect(read.status === "parsed" && read.records.map((rec) => rec.taskId), "one row per taskId survives the package read").toEqual(["t-legacy", "t-other"]);
		expect(read.status === "parsed" && read.invalid.join("; ")).toMatch(/record #2 \(taskId=t-legacy\) duplicates the taskId of an earlier record/);

		const merged = readTaskLedger(paths, { onLegacyFault: (message: string) => faults.push(message) });
		expect(merged.get("t-legacy")?.target, "the first copy must not be replaced by the later one").toBe("w1");
		expect(merged.has("t-other")).toBe(true);
		expect(faults.join("\n")).toMatch(/could not be fully merged/);
		expect(faults.join("\n")).toMatch(/duplicates the taskId/);
		expect(sha256(paths.assignedTasks), "the only repair basis is the package bytes themselves, so they are kept").toBe(before);
	});
});

describe("task-store-recovery-queue", () => {
	/**
	 * Domain B (`task-ledger-persist`): restart recovery, queueing and dir claiming.
	 *
	 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim.
	 * Shared fixtures live in `_ledger-fixture.ts`, cross-process probes in `_ledger-probes/*.probe.ts`.
	 */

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
});

describe("task-store-state-set-drift", () => {
	/**
	 * Ledger states are written twice on purpose: the rack subprocess runs under `--experimental-strip-types`, where `task-store.ts` (all-`.js` value imports)
	 * cannot be loaded, so `src/rack/member-tasks.ts` keeps a literal copy. These guards fail in **both** directions, so adding, renaming or removing a state on
	 * either side without updating the other can never turn a legal row into a member-side "ledger corrupt" report (or vice versa). The runtime's start/settle
	 * windows are pinned too: they are derived from the same lifecycle set and silently drifting there would refuse legal starts or wrap-ups.
	 */

	const sorted = (states: readonly string[]) => [...states].sort();

	// Compare on the string side: the exported constants keep their literal-tuple types (needed by the compile-time guard), so widen only here.
	const FOREGROUND_STATES: readonly string[] = TASK_LEDGER_STATES;
	const RACK_STATES: readonly string[] = DISK_LEDGER_STATES;

	it("task-ledger-persist/F10a-Ledger state sets on both sides are identical in both directions", () => {
		// Not just "one is a subset of the other": equal length + each direction explicit names exactly which side drifted.
		expect(sorted(RACK_STATES), "rack copy drifted from the foreground ledger states").toEqual(sorted(FOREGROUND_STATES));
		expect(RACK_STATES.length).toBe(FOREGROUND_STATES.length);
		expect(FOREGROUND_STATES.filter((state) => !RACK_STATES.includes(state)), "foreground states missing from the rack copy").toEqual([]);
		expect(RACK_STATES.filter((state) => !FOREGROUND_STATES.includes(state)), "rack states unknown to the foreground").toEqual([]);
		// A duplicated literal would keep the set comparisons above green while changing the validation surface.
		expect(new Set(RACK_STATES).size, "duplicate state in the rack copy").toBe(RACK_STATES.length);
		expect(new Set(FOREGROUND_STATES).size, "duplicate state in the foreground copy").toBe(FOREGROUND_STATES.length);
	});

	it("task-ledger-persist/F10b-Foreground constant covers every TaskLifecycleState member (compile-time)", () => {
		// `TaskLedgerStatesCoverLifecycle` is `false` as a type the moment `TaskLifecycleState` gains a member that `TASK_LEDGER_STATES` lacks,
		// so this assignment turns that future drift into a `tsc` failure even before the runtime comparisons run. The negative control
		// (commenting one literal out of `TASK_LEDGER_STATES`) must report TS2322 here; the literal tuple type is what keeps the guard from widening away.
		const covers: TaskLedgerStatesCoverLifecycle = true;
		expect(covers).toBe(true);
	});

	it("task-ledger-persist/F10c-Rack copy stays value-importable under --experimental-strip-types", () => {
		const unsupported = typeScriptStripUnsupported();
		// No silent skip: a Node without TypeScript erasure cannot run the rack subprocess from source at all, so that is a hard failure here.
		expect(unsupported, `local Node ${process.version} cannot import the rack copy under --experimental-strip-types`).toBeUndefined();
		const probe = spawnSync(
			process.execPath,
			[
				"--experimental-strip-types",
				"--no-warnings",
				"-e",
				"import('./src/rack/member-tasks.ts').then((m) => console.log(JSON.stringify(m.DISK_LEDGER_STATES)))",
			],
			{ cwd: root, encoding: "utf8", timeout: 30_000 },
		);
		expect(probe.status, `strip-types import of member-tasks.ts failed: ${probe.stderr}`).toBe(0);
		expect(JSON.parse(probe.stdout.trim())).toEqual([...FOREGROUND_STATES]);
	});

	it("task-ledger-persist/F10d-Runtime start/settle windows stay legal and aligned with the ledger states", () => {
		const start: readonly string[] = START_STATES;
		const settle: readonly string[] = SETTLE_STATES;
		// A start row is never in review; every other legal ledger state must be startable (filtering the review state keeps this auto-checking a future state).
		expect(sorted(start), "START_STATES must be exactly the non-review ledger states").toEqual(sorted(FOREGROUND_STATES.filter((state) => state !== "pending_review")));
		expect(start.includes("pending_review"), "START_STATES must refuse the review state").toBe(false);
		expect(start.filter((state) => !FOREGROUND_STATES.includes(state)), "START_STATES contains an illegal ledger state").toEqual([]);
		// Wrap-up must accept every legal state, in step with both the foreground and the rack copies.
		expect(sorted(settle), "SETTLE_STATES drifted from TASK_LEDGER_STATES").toEqual(sorted(FOREGROUND_STATES));
		expect(sorted(settle), "SETTLE_STATES drifted from DISK_LEDGER_STATES").toEqual(sorted(RACK_STATES));
	});
});
