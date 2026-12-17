/**
 * Regression: rewriting the ledger through `updateTasks` must keep a task's context policy and write boundary.
 *
 * Legacy v1 snapshot rows are lifted by `liftLegacyJournal` with `contextMode`/`writeScope` stored only inside `run`
 * (not the top-level `contextMode`/`brief`), and older v2 rows can likewise be run-only. `updateTasks` used to
 * hand-build the run snapshot and drop both fields, so an identity rewrite or the delivery-submission cleanup
 * silently erased them from disk.
 */

import { writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { readTasks, updateTasks } from "../../src/workflow/task-journal.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import { buildTeam, expectDefined, ledgerHeader, snapshotV1Ledger, snapshotV2Ledger } from "./_ledger-fixture.ts";

const WRITE_SCOPE = ["src/workflow/task-journal.ts", { dir: "test/workflow" }];

it("task-journal: updateTasks identity rewrite keeps contextMode/writeScope lifted from a legacy v1 snapshot into run", () => {
	const fixture = freshProject("journal-legacy-run-identity");
	buildTeam(fixture);
	writeFileSync(
		fixture.paths.tasks,
		snapshotV1Ledger([
			{
				taskId: "t-legacy-context",
				target: "w1",
				state: "active",
				text: "Legacy task carrying context policy and write scope",
				sessionId: "sess-legacy-context",
				sender: "boss",
				generation: 1,
				acceptedAt: 1000,
				contextMode: "fresh",
				writeScope: WRITE_SCOPE,
			},
		]),
		"utf8",
	);
	// Precondition: the v1 lift keeps these fields only inside run, never at the record top level.
	const lifted = readTaskLedger(fixture.paths).get("t-legacy-context");
	expect(lifted?.run?.contextMode, "lifted run must carry contextMode").toBe("fresh");
	expect(lifted?.run?.writeScope, "lifted run must carry writeScope").toEqual(WRITE_SCOPE);
	expect(lifted?.contextMode, "legacy lift must not add top-level contextMode").toBeUndefined();
	expect(lifted?.brief, "legacy lift must not add top-level brief/writeScope").toBeUndefined();

	updateTasks(fixture.paths, (tasks) => tasks);

	const stored = readTasks(fixture.paths);
	expect(stored.map((task) => task.taskId), "the in-flight legacy task must survive the rewrite").toEqual(["t-legacy-context"]);
	const legacyStored = expectDefined(stored[0], "the legacy task must remain in the in-flight list after the rewrite");
	expect(legacyStored.contextMode, "contextMode must survive the updateTasks identity rewrite").toBe("fresh");
	expect(legacyStored.writeScope, "writeScope must survive the updateTasks identity rewrite").toEqual(WRITE_SCOPE);
	const persisted = ledgerHeader(fixture.paths).tasks.find((rec) => rec.taskId === "t-legacy-context");
	expect(persisted?.run?.contextMode, "persisted run snapshot must retain contextMode").toBe("fresh");
	expect(persisted?.run?.writeScope, "persisted run snapshot must retain writeScope").toEqual(WRITE_SCOPE);
});

it("task-journal: submission rewrite removing a delivered task keeps contextMode/writeScope on a run-only row", () => {
	const fixture = freshProject("journal-legacy-run-submit");
	buildTeam(fixture);
	writeFileSync(
		fixture.paths.tasks,
		snapshotV2Ledger([
			{
				taskId: "t-run-only",
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "Run-only task still in flight",
				state: "active",
				createdAt: 1000,
				generation: 1,
				run: {
					sessionId: "sess-run-only",
					sender: "boss",
					generation: 1,
					acceptedAt: 1000,
					contextMode: "distilled",
					writeScope: WRITE_SCOPE,
				},
			},
			{
				taskId: "t-delivered",
				target: "w2",
				assigner: "boss",
				assignerLabel: "boss",
				text: "Task delivered by its member",
				state: "active",
				createdAt: 1000,
				generation: 1,
				run: {
					sessionId: "sess-delivered",
					sender: "boss",
					generation: 1,
					acceptedAt: 1000,
				},
			},
		]),
		"utf8",
	);
	// Submission cleanup (`delivery/submission.ts`) rewrites every remaining row through `updateTasks`.
	updateTasks(fixture.paths, (tasks) => tasks.filter((task) => task.taskId !== "t-delivered"));

	expect(
		ledgerHeader(fixture.paths).tasks.map((rec) => rec.taskId),
		"delivered task must be removed while the in-flight row stays",
	).toEqual(["t-run-only"]);
	const stored = readTasks(fixture.paths);
	expect(stored.map((task) => task.taskId)).toEqual(["t-run-only"]);
	const runOnly = expectDefined(stored[0], "the run-only row must remain in the in-flight list after the rewrite");
	expect(runOnly.contextMode, "contextMode on a run-only row must survive the submission rewrite").toBe("distilled");
	expect(runOnly.writeScope, "writeScope on a run-only row must survive the submission rewrite").toEqual(WRITE_SCOPE);
});
