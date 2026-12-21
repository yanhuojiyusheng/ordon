/**
 * Regression (Xander audit wave 4 Finding F4): recovery auto-close of a delivered direct temporary-pool explorer task
 * must invoke the same pool settle helper as the live auto-close paths.
 *
 * `reconcilePublishedRuns` auto-closed the recovered explorer row and only called `releaseTemporaryAfterTask`, which
 * returns early for temporary-pool members (the pool lifecycle owns them): the pool was never marked
 * `autoReleasePending` and never swept, so the temporary pool and its member stayed on the roster forever after a
 * crash/exception between the deliver mutation and the live pool hook.
 */

import { utimesSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { alignPools } from "../../src/team/pool.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskHistory } from "../../src/workflow/task-history.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import { seedLedger, stubPool } from "./_ledger-fixture.ts";

const TASK_ID = "t-rec-temp-pool";
const SESSION_ID = "sess-recovery-temp-pool";

async function waitFor(predicate: () => boolean, timeoutMs = 8_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`Timed out waiting for: ${label}`);
}

it("recovery auto-closes a delivered temporary explorer-pool task and auto-releases the pool/member", async () => {
	const fixture = freshProject("recovery-temp-pool-release");
	hireMembers(fixture.team, fixture.paths, [
		{ name: "e1", codename: "E1", role: "explorer", department: "", temporary: true },
	]);
	fixture.team.pools = [
		{
			name: "exp",
			role: "explorer",
			department: "",
			members: ["e1"],
			temporary: true,
			createdAt: new Date().toISOString(),
		},
	];
	alignPools(fixture.team);
	saveTeam(fixture.paths, fixture.team);

	// Publish-before-ledger crash window: the report is published newer than the run start while the row still holds
	// `reportedDone` + `run` (the crash happened after the deliver mutation and before the live pool hook).
	const startedAt = Date.now() - 5_000;
	const reportPath = `${fixture.paths.tasks}.exp-report`;
	writeFileSync(reportPath, "## Summary\n\nFound something", "utf8");
	const future = new Date(Date.now() + 2_000);
	utimesSync(reportPath, future, future);
	seedLedger(fixture.paths, [
		{
			taskId: TASK_ID,
			target: "e1",
			assigner: "boss",
			assignerLabel: "boss",
			state: "active",
			text: "Probe the subsystem directly",
			pool: "exp",
			reportedDone: true,
			lastReportText: "## Summary\n\nFound something",
			reportPath,
			deliverableVersion: 1,
			deliverablePath: reportPath,
			createdAt: startedAt - 10_000,
			run: {
				sessionId: SESSION_ID,
				sender: "boss",
				generation: 1,
				acceptedAt: startedAt,
				started: { at: startedAt },
			},
		},
	]);

	const rt = new StewardRuntime({ cwd: fixture.dir, sessionId: SESSION_ID, deliverToBoss: () => {}, onWarning: () => {} });
	stubPool(rt);
	try {
		rt.start();
		expect(rt.resumeTasks(), "the published report must not be re-dispatched").toBe(0);

		expect(readTaskLedger(fixture.paths).get(TASK_ID), "the recovered explorer row must be auto-closed").toBeUndefined();
		const history = readTaskHistory(fixture.paths).filter((row) => row.taskId === TASK_ID);
		expect(history, "the auto-close history must be recorded once").toHaveLength(1);
		expect(history[0]?.outcome).toBe("done");

		// The pool settle helper marks the deferred hold and sweeps: the temporary pool dissolves and releases its member.
		await waitFor(() => loadTeam(fixture.paths).members.e1 === undefined, 8_000, "temporary explorer released after recovery");
		const team = loadTeam(fixture.paths);
		expect(team.pools?.find((p) => p.name === "exp"), "the temporary pool must auto-dissolve").toBeUndefined();
		expect(team.archived?.e1, "the released member must be archived").toBeGreaterThan(0);
		expect(team.recalls ?? [], "temporary pool release must not leave a 30-min recall entry").toEqual([]);
		expect(JSON.stringify(team), "no autoReleasePending hold may remain").not.toContain("autoReleasePending");

		// A second recovery pass must not duplicate history or re-open the pool.
		expect(rt.resumeTasks()).toBe(0);
		expect(readTaskHistory(fixture.paths).filter((row) => row.taskId === TASK_ID)).toHaveLength(1);
		expect(loadTeam(fixture.paths).pools?.find((p) => p.name === "exp")).toBeUndefined();
	} finally {
		rt.stop();
	}
});
