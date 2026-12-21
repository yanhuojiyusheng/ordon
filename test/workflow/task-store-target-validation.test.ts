/**
 * Ledger target validation: a task row's `target` must be `boss`, a safe member name, or a `pool:<safe name>`
 * pseudo-target (queued pool rows). Both the v2 ledger and the v1 legacy snapshot used to accept arbitrary targets:
 * - v1 then called `reportFile` with the unsafe target and threw a raw `InvalidNameError`, aborting the whole snapshot
 *   read (every legal row became unreadable);
 * - v2 accepted `"../evil"` and only crashed later inside settlement's `fallbackCloseReportPath`, so the row could
 *   never be closed.
 */

import { writeFileSync } from "node:fs";
import { expect, it } from "vitest";

import { readTasks, updateTasks } from "../../src/workflow/task-journal.ts";
import { readTaskLedger, TaskLedgerCorruptError } from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import { buildTeam, ledgerRecord, snapshotV1Ledger } from "./_ledger-fixture.ts";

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
