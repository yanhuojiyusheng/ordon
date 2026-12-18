/**
 * Regression test: a task ledger row whose `assignerDepartment` carries surrounding blanks (e.g. " Research ") used to be
 * loaded verbatim, so the demoted-manager routing guard (`departmentBy(team, ledgerTask.assignerDepartment)`) missed the
 * department and subordinate reports went to the demoted lead (or landed under a padded handover key). The ledger parse
 * boundary trims it while preserving absent/empty-string semantics, including the v1 snapshot migration path.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { handoverFile, readHandover } from "../../src/workflow/handover.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedgerState, readTaskLedger } from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import { ledgerRecord, runtimeInternals } from "./_ledger-fixture.ts";

it("ledger parse trims assignerDepartment while preserving undefined and empty-string semantics", () => {
	const { paths } = freshProject("ledger-assigner-dept-parse");
	writeFileSync(
		paths.tasks,
		JSON.stringify({
			version: 2,
			tasks: [
				ledgerRecord(paths, "t-padded", { assignerDepartment: " Research " }),
				ledgerRecord(paths, "t-empty", { assignerDepartment: "" }),
				ledgerRecord(paths, "t-missing"),
			],
		}),
	);
	const parsed = readTaskLedgerState(paths).tasks;
	expect(parsed.get("t-padded")?.assignerDepartment, "padded department must normalize to the canonical name").toBe("Research");
	expect(parsed.get("t-empty")?.assignerDepartment, "explicit empty string stays empty").toBe("");
	expect(Object.hasOwn(parsed.get("t-empty") ?? {}, "assignerDepartment"), "explicit empty string stays present").toBe(true);
	expect(parsed.get("t-missing")?.assignerDepartment, "missing department stays undefined").toBeUndefined();
	expect(Object.hasOwn(parsed.get("t-missing") ?? {}, "assignerDepartment"), "missing department stays absent").toBe(false);

	const legacyFixture = freshProject("ledger-assigner-dept-legacy");
	writeFileSync(
		legacyFixture.paths.assignedTasks,
		JSON.stringify({
			version: 1,
			tasks: [
				ledgerRecord(legacyFixture.paths, "t-legacy", {
					assigner: "lead",
					assignerLabel: "OldLead",
					assignerDepartment: " Research ",
				}),
			],
		}),
	);
	expect(
		readTaskLedger(legacyFixture.paths).get("t-legacy")?.assignerDepartment,
		"legacy assigned-tasks.json rows must normalize assignerDepartment as well",
	).toBe("Research");
});

it("whitespace assignerDepartment routes a report to the current Research manager instead of the demoted lead", async () => {
	const { dir, paths, team } = freshProject("ledger-assigner-dept-route");
	hireMembers(team, paths, [
		{ name: "lead", codename: "OldLead", role: "worker", department: "Research" },
		{ name: "newlead", codename: "NewLead", role: "manager", department: "Research" },
		{ name: "w1", codename: "Abe", role: "worker", department: "Research" },
	]);
	team.departments = [{ name: "Research", manager: "newlead", members: ["lead", "newlead", "w1"] }];
	saveTeam(paths, team);
	writeFileSync(
		paths.tasks,
		JSON.stringify({
			version: 2,
			tasks: [
				ledgerRecord(paths, "t-whitespace-dept", {
					target: "w1",
					assigner: "lead",
					assignerLabel: "OldLead",
					assignerDepartment: " Research ",
					state: "active",
					text: "fix the lab calibration",
				}),
			],
		}),
	);
	const inserts: { name: string; text: string }[] = [];
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		runtime.pool.say = async () => {};
		runtime.pool.setContext = async () => {};
		runtime.pool.insert = async (name, text) => {
			inserts.push({ name, text });
			return "";
		};
		expect(
			runtime.assignedTasks.get("t-whitespace-dept")?.assignerDepartment,
			"runtime ledger load must trim assignerDepartment",
		).toBe("Research");

		const sender = loadTeam(paths).members.w1!;
		runtimeInternals(runtime).delivery.deliverReport(sender, {
			kind: "report",
			generation: sender.generation ?? 1,
			reportKind: "done",
			escalate: false,
			taskId: "t-whitespace-dept",
			text: "calibration fixed",
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(
			inserts.some((item) => item.name === "newlead" && item.text.includes("t-whitespace-dept")),
			`report must route to the current Research manager newlead: ${JSON.stringify(inserts)}`,
		).toBe(true);
		expect(
			!inserts.some((item) => item.name === "lead"),
			`demoted lead must not receive the report: ${JSON.stringify(inserts)}`,
		).toBe(true);
		expect(
			readTaskLedgerState(paths).tasks.get("t-whitespace-dept")?.assignerDepartment,
			"the persisted ledger row keeps the normalized department",
		).toBe("Research");
	} finally {
		runtime.stop();
	}
});

it("whitespace assignerDepartment lands a vacant-department report in the canonical handover key", async () => {
	const { dir, paths, team } = freshProject("ledger-assigner-dept-vacant");
	hireMembers(team, paths, [
		{ name: "lead", codename: "OldLead", role: "worker", department: "Research" },
		{ name: "w1", codename: "Abe", role: "worker", department: "Research" },
	]);
	team.departments = [{ name: "Research", manager: "", members: ["lead", "w1"] }];
	saveTeam(paths, team);
	writeFileSync(
		paths.tasks,
		JSON.stringify({
			version: 2,
			tasks: [
				ledgerRecord(paths, "t-vacant", {
					target: "w1",
					assigner: "lead",
					assignerLabel: "OldLead",
					assignerDepartment: " Research ",
					state: "active",
					text: "finish the calibration log",
				}),
			],
		}),
	);
	const inserts: { name: string; text: string }[] = [];
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		runtime.pool.say = async () => {};
		runtime.pool.setContext = async () => {};
		runtime.pool.insert = async (name, text) => {
			inserts.push({ name, text });
			return "";
		};
		const sender = loadTeam(paths).members.w1!;
		runtimeInternals(runtime).delivery.deliverReport(sender, {
			kind: "report",
			generation: sender.generation ?? 1,
			reportKind: "done",
			escalate: false,
			taskId: "t-vacant",
			text: "calibration log finished",
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(
			!inserts.some((item) => item.name === "lead"),
			`demoted lead must not receive the report: ${JSON.stringify(inserts)}`,
		).toBe(true);
		const rawBook = JSON.parse(readFileSync(handoverFile(paths), "utf8")) as { departments?: Record<string, { items?: Array<{ taskId?: string }> }> };
		expect(Object.keys(rawBook.departments ?? {}), "no handover entry may use the padded department key").not.toContain(" Research ");
		expect(
			readHandover(paths, "Research").some((item) => item.taskId === "t-vacant"),
			"vacant department report must land in the canonical Research handover book",
		).toBe(true);
	} finally {
		runtime.stop();
	}
});

it("v1 snapshot migration trims assignerDepartment", () => {
	const { paths } = freshProject("ledger-assigner-dept-v1");
	writeFileSync(
		paths.tasks,
		JSON.stringify({
			version: 1,
			tasks: [
				{
					taskId: "t-v1-padded",
					target: "w1",
					text: "legacy snapshot job",
					assigner: "lead",
					assignerDepartment: " Research ",
					sender: "OldLead",
					sessionId: "sess-legacy",
					generation: 1,
					acceptedAt: 1000,
				},
				{
					taskId: "t-v1-missing",
					target: "w1",
					text: "legacy snapshot without department",
					assigner: "boss",
					sender: "boss",
					sessionId: "sess-legacy",
					generation: 1,
					acceptedAt: 1000,
				},
			],
		}),
	);
	const migrated = readTaskLedgerState(paths).tasks;
	expect(migrated.get("t-v1-padded")?.assignerDepartment, "v1 snapshot migration must trim assignerDepartment").toBe("Research");
	expect(migrated.get("t-v1-missing")?.assignerDepartment, "a v1 row without the field stays undefined").toBeUndefined();
	expect(Object.hasOwn(migrated.get("t-v1-missing") ?? {}, "assignerDepartment")).toBe(false);
});
