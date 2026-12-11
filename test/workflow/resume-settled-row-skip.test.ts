/**
 * Domain B (`task-ledger-persist`): resume replay must never rebuild a row that another front-end settled.
 *
 * Reproduction of the ghost-row race: recovery's filter collects a still-unsettled snapshot, another front-end then
 * closes the ticket (its close deletes the row first and only then publishes the report), so at the locked replay write the
 * row is gone while the settled-report filter still judged the ticket unsettled. Rebuilding the row from the snapshot
 * resurrects a closed ticket and lets it run one more round.
 */

import { expect, it } from "vitest";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import {
	readTaskLedger,
	writeTaskLedger,
} from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import {
	buildTeam,
	doneOutcome,
	runtimeInternals,
	seedLedger,
	stubPool,
} from "./_ledger-fixture.ts";

it("task-ledger-persist/E36-Resume replay skips a row deleted inside the filter window: no ghost row is rebuilt and the settled ticket never runs again", async () => {
	const fixture = freshProject("resume-settled-row-skip");
	buildTeam(fixture);
	const sessionId = "sess-resume-settled-row";
	const acceptedAt = Date.now() - 60_000;
	const run = { sessionId, sender: "boss", generation: 1, acceptedAt };
	const row = {
		target: "w1",
		assigner: "boss",
		assignerLabel: "boss",
		state: "active" as const,
		generation: 1,
	};
	// Seeding order decides the loop order: the settled ticket must be the one whose replay write hits the deletion.
	seedLedger(fixture.paths, [
		{ taskId: "t-song-ghost", text: "closed by another front-end", ...row, createdAt: acceptedAt, run },
		{ taskId: "t-song-live", text: "legitimately interrupted", ...row, createdAt: acceptedAt + 1, run },
	]);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId,
			deliverToBoss: () => {},
			onWarning: (message) => {
				warnings.push(message);
			},
		}),
	);
	stubPool(rt);
	let runs = 0;
	rt.pool.runTask = async () => {
		runs += 1;
		return doneOutcome("done");
	};
	const tasks = rt.tasks;
	const originalMutate = tasks.mutateAssignedTasks.bind(tasks);
	let deleted = false;
	// Stage the other front-end's close inside the window: delete the row on disk right before the first locked replay write.
	tasks.mutateAssignedTasks = ((mutate, options) => {
		if (!deleted) {
			deleted = true;
			const ledger = readTaskLedger(fixture.paths);
			ledger.delete("t-song-ghost");
			writeTaskLedger(fixture.paths, ledger);
		}
		return originalMutate(mutate, options);
	}) as typeof tasks.mutateAssignedTasks;
	try {
		const resumed = tasks.resumeTasks();
		expect(
			resumed,
			`only the still-ledgered ticket may resume, actual ${resumed} (${JSON.stringify(warnings)})`,
		).toBe(1);
		expect(
			readTaskLedger(fixture.paths).has("t-song-ghost"),
			`the settled ticket's row must not be rebuilt from the snapshot: ${JSON.stringify([...readTaskLedger(fixture.paths).keys()])}`,
		).toBe(false);
		expect(
			!rt.pending.has("t-song-ghost"),
			`no in-memory placeholder may survive for the skipped ticket: ${JSON.stringify([...rt.pending.keys()])}`,
		).toBeTruthy();
		expect(
			warnings.some((text) => text.includes("t-song-ghost") && text.includes("skipped")),
			`the skip must leave one observable record: ${JSON.stringify(warnings)}`,
		).toBeTruthy();
		await rt.settlePending(5000);
		expect(runs, `the settled ticket must never run again, actual runTask ${runs} times`).toBe(1);
		const live = readTaskLedger(fixture.paths).get("t-song-live");
		expect(
			live?.state,
			`the ordinary resume path must still finish normally: ${live?.state}`,
		).toBe("pending_review");
	} finally {
		await rt.stopAndWait();
	}
});
