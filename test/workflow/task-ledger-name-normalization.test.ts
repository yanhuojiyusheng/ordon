/**
 * Regression test: persisted task-ledger member names carrying surrounding blanks used to be loaded verbatim.
 * v2 `tasks.json` rows with padded `target`/`assigner` (and legacy `assigned-tasks.json` padded `assigner`) broke exact-match
 * lookups (`assignedTasksOf("w1")` empty, `finishTask("lead")` refused), and a v1 snapshot with a padded `target` kept the raw
 * name in `liftLegacyJournal`, making `reportFile` throw `InvalidNameError`. The read/lift boundaries now trim both fields.
 */

import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import {
	readLegacyAssigned,
	readTaskLedger,
	readTaskLedgerState,
} from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import {
	buildTeam,
	ledgerRecord,
	memberOf,
	snapshotV1Ledger,
	stubPool,
} from "./_ledger-fixture.ts";

it("v2 ledger parse trims padded target and assigner while preserving empty-string semantics", () => {
	const { paths } = freshProject("ledger-name-parse");
	writeFileSync(
		paths.tasks,
		JSON.stringify({
			version: 2,
			tasks: [
				ledgerRecord(paths, "t-padded", { target: " w1 ", assigner: " lead ", assignerLabel: "Lead" }),
				ledgerRecord(paths, "t-empty-assigner", { target: "w2", assigner: "   " }),
			],
		}),
	);

	const parsed = readTaskLedgerState(paths).tasks;
	expect(parsed.get("t-padded")?.target, "padded target must normalize to the canonical member name").toBe("w1");
	expect(parsed.get("t-padded")?.assigner, "padded assigner must normalize to the canonical member name").toBe("lead");
	expect(parsed.get("t-empty-assigner")?.assigner, "whitespace-only assigner trims to an empty string").toBe("");
	expect(Object.hasOwn(parsed.get("t-empty-assigner") ?? {}, "assigner"), "explicit empty assigner stays present").toBe(true);

	const disk = readTaskLedger(paths);
	expect(disk.get("t-padded")?.target, "readTaskLedger must expose the normalized target").toBe("w1");
	expect(disk.get("t-padded")?.assigner, "readTaskLedger must expose the normalized assigner").toBe("lead");
});

it("runtime finds a padded-target task by canonical member and accepts finish by the padded assigner", async () => {
	const { dir, paths, team } = freshProject("ledger-name-runtime");
	hireMembers(team, paths, [
		{ name: "lead", codename: "Lead", role: "manager", department: "Research" },
		{ name: "w1", codename: "Abe", role: "worker", department: "Research" },
	]);
	team.departments = [{ name: "Research", manager: "lead", members: ["lead", "w1"] }];
	saveTeam(paths, team);
	writeFileSync(
		paths.tasks,
		JSON.stringify({
			version: 2,
			tasks: [
				ledgerRecord(paths, "t-runtime-padded", {
					target: " w1 ",
					assigner: " lead ",
					assignerLabel: "Lead",
					assignerDepartment: "Research",
					state: "active",
					text: "resolve the calibration drift",
				}),
			],
		}),
	);

	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	stubPool(runtime);
	try {
		expect(
			runtime.assignedTasksOf("w1").map((row) => row.taskId),
			"assignedTasksOf must find a padded-target task under the canonical member name",
		).toContain("t-runtime-padded");
		expect(runtime.assignedTasksOf(" w1 "), "padded lookups must not match because the stored target is normalized").toEqual([]);

		const finished = await runtime.finishTask("lead", "t-runtime-padded", { outcome: "done" });
		expect(finished.ok, `finishTask by the padded assigner must be authorized after trim: ${finished.message}`).toBe(true);
		expect(readTaskLedgerState(paths).tasks.has("t-runtime-padded"), "the finished row must leave the ledger").toBe(false);
	} finally {
		runtime.stop();
	}
});

it("v1 snapshot migration trims a padded target and resolves the canonical member report path", () => {
	const fixture = freshProject("ledger-name-v1");
	buildTeam(fixture);
	writeFileSync(
		fixture.paths.tasks,
		snapshotV1Ledger([
			{
				taskId: "t-v1-padded",
				target: " w1 ",
				state: "active",
				text: "Legacy snapshot job with padded target",
				assigner: " m_fix ",
				sender: "Lao Zhou",
				sessionId: "sess-legacy",
				generation: 1,
				acceptedAt: 1000,
			},
		]),
		"utf8",
	);

	const faults: string[] = [];
	const disk = readTaskLedger(fixture.paths, { onSnapshotFault: (message) => faults.push(message) });
	const migrated = disk.get("t-v1-padded");
	expect(faults, `a padded v1 target must migrate without a snapshot fault: ${faults.join(" | ")}`).toEqual([]);
	expect(migrated?.target, "the lifted v1 row must carry the canonical target").toBe("w1");
	expect(migrated?.assigner, "the lifted v1 row must trim its assigner as well").toBe("m_fix");
	expect(migrated?.reportPath, "the report path must resolve under the canonical member directory").toBe(
		join(dirname(memberOf(fixture.team, "w1").sessionFile), "deliverables", "t-v1-padded.md"),
	);
});

it("legacy assigned-tasks.json trims padded target and assigner", () => {
	const { paths } = freshProject("ledger-name-legacy");
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({
			version: 1,
			tasks: [
				{
					taskId: "t-legacy-padded",
					target: " w1 ",
					assigner: " lead ",
					assignerLabel: "Lead",
					state: "active",
					text: "Legacy package job",
				},
			],
		}),
	);

	const legacy = readLegacyAssigned(paths);
	expect(legacy.status).toBe("parsed");
	if (legacy.status === "parsed") {
		expect(legacy.records[0]?.target, "legacy package target must be trimmed").toBe("w1");
		expect(legacy.records[0]?.assigner, "legacy package assigner must be trimmed").toBe("lead");
	}
	const merged = readTaskLedger(paths).get("t-legacy-padded");
	expect(merged?.target, "merged legacy row must carry the canonical target").toBe("w1");
	expect(merged?.assigner, "merged legacy row must carry the canonical assigner").toBe("lead");
});
