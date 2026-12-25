import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { readTasks, updateTasks } from "../../src/workflow/task-journal.ts";
import { readTaskLedger, readTaskLedgerState, TaskLedgerCorruptError, type UnifiedTaskRecord } from "../../src/workflow/task-store.ts";
import { freshProject, trackTempDir } from "../helpers/fixture.ts";
import { buildTeam, ledgerRecord, memberOf, snapshotV1Ledger } from "./_ledger-fixture.ts";

describe("task-store-target-validation", () => {
	/**
	 * Ledger target validation: a task row's `target` must be `boss`, a safe member name, or a `pool:<safe name>`
	 * pseudo-target (queued pool rows). Both the v2 ledger and the v1 legacy snapshot used to accept arbitrary targets:
	 * - v1 then called `reportFile` with the unsafe target and threw a raw `InvalidNameError`, aborting the whole snapshot
	 *   read (every legal row became unreadable);
	 * - v2 accepted `"../evil"` and only crashed later inside settlement's `fallbackCloseReportPath`, so the row could
	 *   never be closed.
	 */

	it("task-store v1: a snapshot row with an unsafe target is skipped with a diagnostic while legal rows load", () => {
		const fixture = freshProject("v1-target-validation");
		buildTeam(fixture);

		const row = (taskId: string, target: string, sessionId: string) => ({
			taskId,
			target,
			state: "active",
			text: `Task body for ${taskId}`,
			acceptedAt: 1,
			generation: 1,
			sender: "boss",
			sessionId,
		});
		writeFileSync(
			fixture.paths.tasks,
			snapshotV1Ledger([
				row("t-good-member", "w1", "sess-good-member"),
				row("t-bad-escape", "../evil", "sess-bad-escape"),
				row("t-good-boss", "boss", "sess-good-boss"),
				row("t-bad-space", "a b", "sess-bad-space"),
				row("t-good-pool", "pool:reviewers", "sess-good-pool"),
				row("t-bad-pool", "pool:../evil", "sess-bad-pool"),
			]),
			"utf8",
		);

		const faults: string[] = [];
		const disk = readTaskLedger(fixture.paths, { onSnapshotFault: (message) => faults.push(message) });

		expect(disk.get("t-good-member")?.target, "a safe member target stays readable").toBe("w1");
		expect(disk.get("t-good-boss")?.target, "the boss target stays readable").toBe("boss");
		expect(disk.get("t-good-pool")?.target, "a pool:<safe> target stays readable").toBe("pool:reviewers");
		for (const bad of ["t-bad-escape", "t-bad-space", "t-bad-pool"]) {
			expect(disk.get(bad), `the unsafe-target row ${bad} must be skipped`).toBe(undefined);
		}
		expect(faults.length, `one diagnostic per skipped row, got: ${faults.join(" | ")}`).toBe(1);
		expect(faults[0]).toContain("../evil");
		expect(faults[0]).toContain("a b");
		expect(faults[0]).toContain("pool:../evil");
		expect(faults[0]).toMatch(/invalid target/i);
		expect(faults[0], "the diagnostic is a record-level skip, not a corrupt-ledger failure").not.toMatch(/corrupt/i);

		expect(() => readTasks(fixture.paths), "readTasks must not throw InvalidNameError on the skipped rows").not.toThrow();
		expect(readTasks(fixture.paths).map((task) => task.taskId).sort()).toEqual([
			"t-good-boss",
			"t-good-member",
			"t-good-pool",
		]);
		expect(() => updateTasks(fixture.paths, (tasks) => tasks)).not.toThrow();
	});

	it("task-store v2: an unsafe target fails closed with TaskLedgerCorruptError naming the record, while boss/member/pool targets load", () => {
		const { paths } = freshProject("v2-target-validation");
		const legal = [
			ledgerRecord(paths, "t-boss", { target: "boss" }),
			ledgerRecord(paths, "t-member", { target: "w1" }),
			ledgerRecord(paths, "t-pool", { target: "pool:reviewers", state: "queued", waitingPool: true, pool: "reviewers" }),
		];
		writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: legal }), "utf8");
		const loaded = readTaskLedger(paths);
		expect(loaded.get("t-boss")?.target).toBe("boss");
		expect(loaded.get("t-member")?.target).toBe("w1");
		expect(loaded.get("t-pool")?.target).toBe("pool:reviewers");
		expect(loaded.get("t-pool")?.waitingPool).toBe(true);

		for (const badTarget of ["../evil", "a b", "pool:../evil", "pool:"]) {
			const bad = { ...ledgerRecord(paths, "t-bad", { target: "w1" }), target: badTarget };
			writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [bad] }), "utf8");
			let caught: unknown;
			try {
				readTaskLedger(paths);
			} catch (error) {
				caught = error;
			}
			expect(caught, `unsafe target ${JSON.stringify(badTarget)} must fail the read`).toBeTruthy();
			expect(caught instanceof TaskLedgerCorruptError, `expected TaskLedgerCorruptError for ${badTarget}, got ${String(caught)}`).toBe(true);
			const message = (caught as Error).message;
			expect(message).toContain("record #1");
			expect(message).toContain("invalid target");
			expect(message).toContain(JSON.stringify(badTarget));
			expect((caught as { name?: string }).name).toBe("TaskLedgerCorruptError");
		}
	});
});

describe("task-store-v1-member-escape", () => {
	/**
	 * Path domain: reading a v1 legacy run snapshot must isolate a single member whose directory escapes `members/`.
	 *
	 * `liftLegacyJournal` used to compute the deliverable report path eagerly, so one `members/<dir>` symlink pointing outside
	 * made the whole snapshot read throw (`MemberPathEscapeError`): every other live row looked like "the ledger is corrupt".
	 * The read now succeeds, the other rows stay readable, and exactly one diagnostic names the skipped report path.
	 */

	it("task-store: one member dir behind an outside symlink does not collapse the v1 legacy snapshot read", () => {
		const fixture = freshProject("v1-member-escape");
		buildTeam(fixture);

		const victim = trackTempDir(mkdtempSync(join(tmpdir(), "steward-v1-victim-")));
		writeFileSync(join(victim, "keep.txt"), "must survive\n");
		const normal = ["w1", "m_fix"] as const;
		for (const name of normal) {
			mkdirSync(dirname(memberOf(fixture.team, name).sessionFile), { recursive: true });
		}
		const badDir = dirname(memberOf(fixture.team, "w2").sessionFile);
		rmSync(badDir, { recursive: true, force: true });
		symlinkSync(victim, badDir);

		const row = (taskId: string, target: string) => ({
			taskId,
			target,
			state: "active",
			text: `Task body for ${taskId}`,
			acceptedAt: 1,
			generation: 1,
			sender: "boss",
		});
		writeFileSync(
			fixture.paths.tasks,
			snapshotV1Ledger([row("t-good-one", "w1"), row("t-bad-dir", "w2"), row("t-good-two", "m_fix")]),
			"utf8",
		);

		const faults: string[] = [];
		const disk = readTaskLedger(fixture.paths, { onSnapshotFault: (message) => faults.push(message) });

		expect(disk.get("t-good-one")?.text, "the first normal row must stay readable").toBe("Task body for t-good-one");
		expect(disk.get("t-good-two")?.text, "the second normal row must stay readable").toBe("Task body for t-good-two");
		expect(disk.get("t-good-one")?.reportPath, "normal rows still carry their deliverable path").toBe(
			join(dirname(memberOf(fixture.team, "w1").sessionFile), "deliverables", "t-good-one.md"),
		);
		expect(disk.get("t-bad-dir"), "the escaped row is skipped instead of taking the whole snapshot down").toBe(undefined);
		expect(faults.length, `exactly one diagnostic for the escaped member dir, got: ${faults.join(" | ")}`).toBe(1);
		expect(faults[0]).toContain("t-bad-dir");
		expect(faults[0]).toMatch(/members root/i);
		expect(faults[0], "the diagnostic must name the bad member directory, not claim the ledger is corrupt").toContain("w2");
		expect(faults[0]).not.toMatch(/corrupt|assigned-tasks\.json changed/i);

		// Repairing the directory must bring the skipped row back on the next read (nothing was dropped from disk).
		rmSync(badDir, { force: true });
		mkdirSync(badDir, { recursive: true });
		const reloaded = readTaskLedger(fixture.paths);
		expect(reloaded.get("t-bad-dir")?.text, "a later read after the repair restores the full row set").toBe("Task body for t-bad-dir");
		expect(reloaded.get("t-bad-dir")?.reportPath, "the repaired row resolves its deliverable path again").toBe(
			join(badDir, "deliverables", "t-bad-dir.md"),
		);
		expect(existsSync(join(victim, "keep.txt")), "the outside target must be untouched").toBe(true);
	});
});

describe("task-store-v1-taskid-validation", () => {
	/**
	 * v1 ledger taskId safety: the v1 legacy run snapshot must validate taskId with `assertSafeName` exactly like the v2
	 * branch does. A hand-edited/malformed row (`taskId: "a/b"`) used to load into the ledger and then make
	 * `readTasks`/`updateTasks` throw a raw `InvalidNameError` from `isTaskReportSettled`.
	 *
	 * The v1 branch keeps its lenient migration contract: the bad row is skipped with one record-level diagnostic and the
	 * legal rows keep loading normally.
	 */

	it("task-store: a v1 snapshot row with an unsafe taskId is skipped with a diagnostic instead of breaking readTasks/updateTasks", () => {
		const fixture = freshProject("v1-taskid-validation");
		buildTeam(fixture);

		const row = (taskId: string, target: string, sessionId: string) => ({
			taskId,
			target,
			state: "active",
			text: `Task body for ${taskId}`,
			acceptedAt: 1,
			generation: 1,
			sender: "boss",
			sessionId,
		});
		writeFileSync(
			fixture.paths.tasks,
			snapshotV1Ledger([
				row("t-good-one", "w1", "sess-good-one"),
				row("a/b", "w1", "sess-bad"),
				row("t-good-two", "m_fix", "sess-good-two"),
			]),
			"utf8",
		);

		const faults: string[] = [];
		const disk = readTaskLedger(fixture.paths, { onSnapshotFault: (message) => faults.push(message) });

		expect(disk.get("t-good-one")?.text, "the first legal row stays readable").toBe("Task body for t-good-one");
		expect(disk.get("t-good-two")?.text, "the second legal row stays readable").toBe("Task body for t-good-two");
		expect(disk.get("a/b"), "the unsafe taskId row is skipped instead of loaded").toBe(undefined);
		expect(faults.length, `exactly one diagnostic for the invalid taskId, got: ${faults.join(" | ")}`).toBe(1);
		expect(faults[0]).toContain("a/b");
		expect(faults[0]).toMatch(/task id|taskId/i);
		expect(faults[0], "the diagnostic is a record-level skip, not a corrupt-ledger failure").not.toMatch(/corrupt/i);

		// Neither readTasks nor updateTasks may throw the raw InvalidNameError from isTaskReportSettled.
		expect(() => readTasks(fixture.paths), "readTasks must not throw InvalidNameError on the skipped row").not.toThrow();
		const readable = readTasks(fixture.paths);
		expect(readable.map((task) => task.taskId).sort(), "only the legal v1 rows survive into the in-flight list").toEqual([
			"t-good-one",
			"t-good-two",
		]);
		expect(() => updateTasks(fixture.paths, (tasks) => tasks), "updateTasks must not throw InvalidNameError either").not.toThrow();
		const after = readTaskLedger(fixture.paths);
		expect(after.get("t-good-one")?.text, "the legal row keeps its body after an update pass").toBe("Task body for t-good-one");
		expect(after.get("a/b"), "the skipped bad row stays out of the ledger").toBe(undefined);
	});
});

describe("task-store-v2-string-field-validation", () => {
	it("v2 ledger drops malformed optional string fields instead of throwing raw TypeErrors in readTasks/updateTasks", () => {
		const { paths } = freshProject("ledger-v2-string-fields");
		const good = {
			...ledgerRecord(paths, "t-good"),
			run: { sessionId: "sess-good", sender: "boss", generation: 1, acceptedAt: 1000 },
		};
		const bad = {
			...ledgerRecord(paths, "t-bad-fields"),
			run: { sessionId: "sess-bad", sender: "boss", generation: 1, acceptedAt: 1000 },
			reportPath: 123,
			lastReportText: 123,
			taskFile: 123,
			worktreeBranch: 123,
			assignerLabel: 123,
			assigner: 123,
		};
		writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [good, bad] }), "utf8");

		const ledger = readTaskLedgerState(paths).tasks;
		const badRec = ledger.get("t-bad-fields");
		expect(badRec, "the malformed row must still load (degraded), not abort the whole read").toBeTruthy();
		expect(badRec?.reportPath, "non-string reportPath must be dropped").toBeUndefined();
		expect(badRec?.lastReportText, "non-string lastReportText must be dropped").toBeUndefined();
		expect(badRec?.taskFile, "non-string taskFile must be dropped").toBeUndefined();
		expect(badRec?.worktreeBranch, "non-string worktreeBranch must be dropped").toBeUndefined();
		expect(badRec?.assignerLabel, "non-string assignerLabel must be dropped").toBeUndefined();
		expect(badRec?.assigner, "non-string assigner must be dropped").toBeUndefined();
		const goodRec = ledger.get("t-good");
		expect(goodRec?.reportPath, "valid rows must keep their reportPath").toBe(good.reportPath);
		expect(goodRec?.assignerLabel).toBe(good.assignerLabel);

		// readTasks / updateTasks used to throw raw TypeErrors from resolve(paths.root, 123) on the bad row.
		expect(() => readTasks(paths)).not.toThrow();
		const tasks = readTasks(paths);
		expect(tasks.map((t) => t.taskId).sort()).toEqual(["t-bad-fields", "t-good"]);
		expect(() => updateTasks(paths, (current) => current)).not.toThrow();
		expect(readTaskLedger(paths).get("t-good"), "other rows must remain intact after updateTasks").toBeTruthy();
	});

	it("v2 ledger refuses an unsafe taskId as TaskLedgerCorruptError naming the record instead of leaking InvalidNameError", () => {
		const { paths } = freshProject("ledger-v2-unsafe-taskid");
		const bad = { ...ledgerRecord(paths, "t-safe"), taskId: "t/escape" };
		writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [bad] }), "utf8");
		let caught: unknown;
		try {
			readTaskLedger(paths);
		} catch (error) {
			caught = error;
		}
		expect(caught, "an unsafe taskId must fail the read").toBeTruthy();
		expect(caught instanceof TaskLedgerCorruptError, `expected TaskLedgerCorruptError, got ${String(caught)}`).toBe(true);
		const message = (caught as Error).message;
		expect(message).toContain("record #1");
		expect(message).toContain("invalid taskId");
		expect((caught as { name?: string }).name).toBe("TaskLedgerCorruptError");
		// Also verify the typed accessor does not silently strip unknown keys: the bad row is the first record.
		expect((ledgerRecord(paths, "t-other") as UnifiedTaskRecord).taskId).toBe("t-other");
	});
});
