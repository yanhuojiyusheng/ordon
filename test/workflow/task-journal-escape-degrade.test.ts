/**
 * Read-path degradation: the in-flight ledger projection must never abort when a member directory escapes `members/`.
 *
 * `readTasks` used to resolve the report path lazily through `reportFile`, so with `members/` (or `members/<dir>`) being an
 * outside symlink and an old row carrying no `reportPath`, `isTaskReportSettled` / `isDeliveredAwaitingReview` threw
 * `MemberPathEscapeError`: startup, dispatch and resume all died instead of dropping one unprovable row. Degrading is the
 * read-side convention (status/notes/report reads already behave that way); the write side stays strict.
 */

import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { isDeliveredAwaitingReview, isTaskReportSettled, readTasks } from "../../src/workflow/task-journal.ts";
import { freshProject, trackTempDir } from "../helpers/fixture.ts";
import { buildTeam } from "./_ledger-fixture.ts";

/**
 * A v2 ledger row written before the report path landed in the record: no `reportPath` at all, so the read side has to
 * derive it (and that derivation is what must degrade instead of throwing).
 */
function legacyRowLedger(taskId: string, target: string): string {
	return JSON.stringify({
		version: 2,
		tasks: [
			{
				taskId,
				target,
				assigner: "boss",
				assignerLabel: "boss",
				text: `Task body for ${taskId}`,
				state: "active",
				createdAt: 1,
				generation: 1,
				sender: "boss",
				run: { sessionId: "sess-old-row", sender: "boss", generation: 1, acceptedAt: 1 },
			},
		],
	});
}

/** Replace the team's members directory with a symlink pointing at an outside directory. */
function escapeMembersRoot(members: string): string {
	const victim = trackTempDir(mkdtempSync(join(tmpdir(), "steward-members-escape-")));
	writeFileSync(join(victim, "keep.txt"), "must survive\n");
	rmSync(members, { recursive: true, force: true });
	symlinkSync(victim, members);
	return victim;
}

it("workflow/task-journal: readTasks drops a row whose report path escapes through the members root symlink instead of aborting", () => {
	const fixture = freshProject("journal-escape");
	buildTeam(fixture);
	writeFileSync(fixture.paths.tasks, legacyRowLedger("t-escaped", "w1"), "utf8");
	escapeMembersRoot(fixture.paths.members);

	const warnings: string[] = [];
	const tasks = readTasks(fixture.paths, { onWarning: (message) => warnings.push(message) });

	expect(tasks, "the unprovable row is dropped, not re-queued as in flight").toEqual([]);
	expect(warnings.length, `exactly one warning, got: ${warnings.join(" | ")}`).toBe(1);
	expect(warnings[0]).toContain("t-escaped");
	expect(warnings[0]).toMatch(/members root/i);
});

it("workflow/task-journal: settlement predicates answer \"cannot prove settled\" without throwing on an escaped report path", () => {
	const fixture = freshProject("journal-escape-predicates");
	buildTeam(fixture);
	escapeMembersRoot(fixture.paths.members);

	expect(
		isTaskReportSettled(fixture.paths, { taskId: "t-escaped", target: "w1", generation: 1, acceptedAt: 1 }),
		"an unreachable report path must not count as a landed report",
	).toBe(false);
	expect(
		isDeliveredAwaitingReview(fixture.paths, { state: "pending_review", reportedDone: true, taskId: "t-escaped", target: "w1", generation: 1 }),
		"delivery cannot be proven when the path layer refuses the report path",
	).toBe(false);
});

it("workflow/task-journal: a legal member directory keeps the old in-flight behavior for a row without reportPath", () => {
	const fixture = freshProject("journal-escape-control");
	buildTeam(fixture);
	writeFileSync(fixture.paths.tasks, legacyRowLedger("t-legal", "w1"), "utf8");

	const warnings: string[] = [];
	const tasks = readTasks(fixture.paths, { onWarning: (message) => warnings.push(message) });

	expect(tasks.map((task) => task.taskId), "a readable member directory still yields the row").toEqual(["t-legal"]);
	expect(warnings, "the control case must not warn").toEqual([]);
});

it("workflow/task-journal: a persisted reportPath that later escapes via symlink is also rejected and degraded", () => {
	const fixture = freshProject("journal-escape-persisted");
	buildTeam(fixture);
	const persistedPath = join(fixture.paths.members, "w1", "deliverables", "t-persisted-escape.md");
	writeFileSync(
		fixture.paths.tasks,
		JSON.stringify({
			version: 2,
			tasks: [
				{
					taskId: "t-persisted-escape",
					target: "w1",
					assigner: "boss",
					assignerLabel: "boss",
					text: "Task with persisted reportPath",
					state: "active",
					reportPath: persistedPath,
					createdAt: 1,
					generation: 1,
					sender: "boss",
					run: { sessionId: "sess-persisted", sender: "boss", generation: 1, acceptedAt: 1 },
				},
			],
		}),
		"utf8",
	);
	const victim = escapeMembersRoot(fixture.paths.members);
	// Even if a file matching the escaped path exists outside `members/`, predicates must never trust it.
	const outsideReport = join(victim, "w1", "deliverables", "t-persisted-escape.md");
	writeFileSync(join(victim, "outside.md"), "fake\n", "utf8");

	const warnings: string[] = [];
	expect(readTasks(fixture.paths, { onWarning: (message) => warnings.push(message) })).toEqual([]);
	expect(warnings.length).toBe(1);
	expect(warnings[0]).toContain("t-persisted-escape");
	expect(
		isTaskReportSettled(fixture.paths, {
			taskId: "t-persisted-escape",
			target: "w1",
			generation: 1,
			acceptedAt: 1,
			reportPath: persistedPath,
		}),
	).toBe(false);
	expect(
		isDeliveredAwaitingReview(fixture.paths, {
			state: "pending_review",
			reportedDone: true,
			taskId: "t-persisted-escape",
			target: "w1",
			generation: 1,
			reportPath: join(victim, "outside.md"),
		}),
	).toBe(false);
	expect(outsideReport).toBeTruthy();
});
