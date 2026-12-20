/**
 * Settlement close-report durability tests:
 *
 * A close report that cannot be persisted (the report path is occupied by a directory, a rename fails) must emit
 * `onWarning`, clean up any half-written `.tmp` file, and never report an unwritten `reportPath` while still
 * settling the task cleanly.
 */

import { mkdirSync, readdirSync } from "node:fs";
import { dirname } from "node:path";
import { expect, it } from "vitest";
import { reportFile } from "../../src/project/paths.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { buildTeam, freshGitProject, runtimeInternals, seedLedger, stubPool } from "./_ledger-fixture.ts";

it("finish_task: a close report that cannot be written warns and never reports the unwritten path", async () => {
	const fixture = freshGitProject("close-report-fail");
	buildTeam(fixture);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-close-report",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	const taskId = "t-close-report";
	seedLedger(fixture.paths, [
		{
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			state: "pending_review",
			reportedDone: true,
			lastReportText: "delivered the fix",
			text: "fix the parser",
		},
	]);
	rt.tasks.reloadAssignedTasks();
	// A directory squatting on the report path makes the atomic tmp-rename fail exactly like an occupied path in production.
	const closePath = reportFile(fixture.paths, taskId, "w1", 1, fixture.team.members.w1?.sessionFile);
	mkdirSync(closePath, { recursive: true });

	const finished = await rt.finishTask("boss", taskId, { outcome: "done", summary: "accepted" });
	expect(finished.ok, `settlement itself must still succeed (a missing report never blocks the close): ${finished.message}`).toBe(true);
	expect(warnings.some((message) => message.includes(taskId)), `a failed close-report persist must reach onWarning: ${JSON.stringify(warnings)}`).toBe(
		true,
	);
	expect(finished.ok && finished.reportPath, `no report path may be reported when the file was never written: ${finished.message}`).toBeUndefined();
	expect(finished.message.includes(`report: ${closePath}`), `the receipt must not claim a saved report: ${finished.message}`).toBe(false);
	expect(
		readdirSync(dirname(closePath)).some((name) => name.endsWith(".tmp")),
		"the half-written tmp file must be cleaned up after a failed persist",
	).toBe(false);
	expect(readTaskLedger(fixture.paths).has(taskId), "the settled row must be removed from the ledger").toBe(false);
});

it("finish_task: a normal close still reports the saved report path and stays silent", async () => {
	const fixture = freshGitProject("close-report-ok");
	buildTeam(fixture);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-close-report-ok",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	const taskId = "t-close-report-ok";
	seedLedger(fixture.paths, [
		{
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			state: "pending_review",
			reportedDone: true,
			lastReportText: "delivered the fix",
			text: "fix the parser",
		},
	]);
	rt.tasks.reloadAssignedTasks();

	const finished = await rt.finishTask("boss", taskId, { outcome: "done", summary: "accepted" });
	expect(finished.ok && typeof finished.reportPath === "string", `a persisted close report must be reported: ${finished.message}`).toBe(true);
	expect(warnings.length, `a successful close must not warn: ${JSON.stringify(warnings)}`).toBe(0);
});
