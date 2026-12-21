import { writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { freshProject } from "../helpers/fixture.ts";
import { readTasks, updateTasks } from "../../src/workflow/task-journal.ts";
import {
	readTaskLedger,
	readTaskLedgerState,
	TaskLedgerCorruptError,
	type UnifiedTaskRecord,
} from "../../src/workflow/task-store.ts";
import { ledgerRecord } from "./_ledger-fixture.ts";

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
