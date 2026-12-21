/**
 * v1 ledger taskId safety: the v1 legacy run snapshot must validate taskId with `assertSafeName` exactly like the v2
 * branch does. A hand-edited/malformed row (`taskId: "a/b"`) used to load into the ledger and then make
 * `readTasks`/`updateTasks` throw a raw `InvalidNameError` from `isTaskReportSettled`.
 *
 * The v1 branch keeps its lenient migration contract: the bad row is skipped with one record-level diagnostic and the
 * legal rows keep loading normally.
 */

import { writeFileSync } from "node:fs";
import { expect, it } from "vitest";

import { readTasks, updateTasks } from "../../src/workflow/task-journal.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import { buildTeam, snapshotV1Ledger } from "./_ledger-fixture.ts";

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
