/**
 * Regression test: the rack subprocess reads raw team.json and task ledger files (it cannot use the foreground
 * roster/task-store normalization), so legacy padded department names (e.g. " Sub ") used to miss the
 * acting-vacant lookup and the delegated-task filters behind get_task and wait. Rack-side reads now trim those
 * keys while preserving absent and explicit empty-string assignerDepartment semantics.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	actingVacantDeptsOf,
	isDelegatedDiskTask,
	readDiskTaskLedger,
	readMemberTasksFromDisk,
} from "../../src/rack/member-tasks.ts";
import { checkMemberWait } from "../../src/rack/rack-protocol.ts";
import { freshProject } from "../helpers/fixture.ts";

/** Build a legacy roster whose department names, parents and member departments all carry surrounding blanks. */
function legacyPaddedTeam(tag: string): { root: string } {
	const { paths } = freshProject(tag);
	mkdirSync(paths.root, { recursive: true });
	writeFileSync(
		join(paths.root, "team.json"),
		JSON.stringify({
			version: 1,
			departments: [
				{ name: " Core ", manager: "l1", members: ["l1", "w1"] },
				{ name: " Sub ", parent: " Core ", manager: "", members: ["w2"] },
				{ name: " Deep ", parent: " Sub ", manager: "", members: ["w3"] },
				{ name: " Other ", manager: "", members: ["w4"] },
			],
			members: {
				l1: { name: "l1", codename: "L1", role: "manager", department: " Core " },
				w1: { name: "w1", codename: "W1", role: "worker", department: " Core " },
				w2: { name: "w2", codename: "W2", role: "worker", department: " Sub " },
				w3: { name: "w3", codename: "W3", role: "worker", department: " Deep " },
				w4: { name: "w4", codename: "W4", role: "worker", department: " Other " },
			},
		}),
	);
	return { root: paths.root };
}

it("actingVacantDeptsOf matches padded legacy department names, parents and member departments by canonical key", () => {
	const { root } = legacyPaddedTeam("rack-dept-normalization-team");
	const acting = actingVacantDeptsOf(root, "l1", "manager");
	expect([...acting].sort(), "l1 seated in padded Core backstops padded vacant Sub and its descendant Deep").toEqual([
		"Deep",
		"Sub",
	]);
	expect(acting.has("Sub")).toBe(true);
	expect(acting.has("Deep")).toBe(true);
	expect(acting.has("Other"), "top-level vacant Other is boss-backed, not l1-backed").toBe(false);
	expect(actingVacantDeptsOf(root, "l1", "worker").size, "only managers can act as vacant-department supervisors").toBe(0);
});

it("readDiskTaskLedger trims assignerDepartment in v2 and legacy ledgers while preserving undefined and empty-string semantics", () => {
	const { root } = legacyPaddedTeam("rack-dept-normalization-ledger");
	writeFileSync(
		join(root, "tasks.json"),
		JSON.stringify({
			version: 2,
			tasks: [
				{
					taskId: "t-padded",
					target: "w2",
					assigner: "oldlead",
					assignerLabel: "OldLead",
					assignerDepartment: " Sub ",
					text: "legacy delegated task",
					state: "active",
				},
				{
					taskId: "t-empty",
					target: "w9",
					assigner: "boss",
					assignerDepartment: "",
					text: "explicit empty department",
					state: "active",
				},
				{
					taskId: "t-missing",
					target: "w9",
					assigner: "boss",
					text: "missing department",
					state: "active",
				},
			],
		}),
	);
	const read = readDiskTaskLedger(root);
	expect(read.ok).toBe(true);
	if (!read.ok) return;
	const byId = new Map(read.tasks.map((record) => [record.taskId, record]));
	expect(byId.get("t-padded")?.assignerDepartment).toBe("Sub");
	expect(byId.get("t-empty")?.assignerDepartment, "explicit empty string stays empty").toBe("");
	expect(Object.hasOwn(byId.get("t-empty") ?? {}, "assignerDepartment"), "explicit empty string stays present").toBe(true);
	expect(byId.get("t-missing")?.assignerDepartment, "missing department stays undefined").toBeUndefined();
	expect(Object.hasOwn(byId.get("t-missing") ?? {}, "assignerDepartment"), "missing department stays absent").toBe(false);

	const legacy = freshProject("rack-dept-normalization-legacy-ledger");
	writeFileSync(
		legacy.paths.assignedTasks,
		JSON.stringify({
			version: 1,
			tasks: [
				{
					taskId: "t-legacy-padded",
					target: "w2",
					assigner: "oldlead",
					assignerLabel: "OldLead",
					assignerDepartment: " Sub ",
					text: "legacy assigned-tasks row",
					state: "active",
				},
			],
		}),
	);
	const legacyRead = readDiskTaskLedger(legacy.paths.root);
	expect(legacyRead.ok).toBe(true);
	if (!legacyRead.ok) return;
	expect(legacyRead.tasks[0]?.assignerDepartment, "legacy assigned-tasks rows also normalize").toBe("Sub");
});

it("get_task and wait see delegated tasks by canonical department key from padded legacy team.json and task ledger", () => {
	const { root } = legacyPaddedTeam("rack-dept-normalization-delegated");
	writeFileSync(
		join(root, "tasks.json"),
		JSON.stringify({
			version: 2,
			tasks: [
				{
					taskId: "t-padded",
					target: "w2",
					assigner: "oldlead",
					assignerLabel: "OldLead",
					assignerDepartment: " Sub ",
					text: "delegated via padded ledger department",
					state: "active",
				},
				{
					taskId: "t-canonical",
					target: "w3",
					assigner: "oldlead",
					assignerLabel: "OldLead",
					assignerDepartment: "Deep",
					text: "delegated via canonical ledger department",
					state: "active",
				},
				{
					taskId: "t-other",
					target: "w4",
					assigner: "oldlead",
					assignerLabel: "OldLead",
					assignerDepartment: " Other ",
					text: "delegated outside l1 coverage",
					state: "active",
				},
			],
		}),
	);

	const acting = actingVacantDeptsOf(root, "l1", "manager");
	const read = readDiskTaskLedger(root);
	expect(read.ok).toBe(true);
	if (!read.ok) return;
	const delegated = read.tasks.filter((record) => isDelegatedDiskTask(record, "l1", acting));
	expect(delegated.map((record) => record.taskId).sort()).toEqual(["t-canonical", "t-padded"]);

	// get_task delegated view: both canonical and padded department rows are visible, the uncovered one is not.
	const managerView = readMemberTasksFromDisk(root, "l1", "manager");
	expect(managerView).toContain("[DELEGATED TASKS 2]");
	expect(managerView).toContain("t-padded");
	expect(managerView).toContain("t-canonical");
	expect(managerView).not.toContain("t-other");
	const paddedDetail = readMemberTasksFromDisk(root, "l1", "manager", "t-padded");
	expect(paddedDetail).toContain("[TASK t-padded]");
	expect(paddedDetail).toContain("Owner: w2");

	// wait validation consumes the same delegated rows: requested in-flight task matches, uncovered one rejects.
	expect(
		checkMemberWait({
			role: "manager",
			awaitingReply: false,
			delegatedTasks: delegated,
			requestedTasks: ["t-padded"],
		}).allowed,
		"wait must accept a delegated task matched through the canonical trimmed department key",
	).toBe(true);
	expect(
		checkMemberWait({
			role: "manager",
			awaitingReply: false,
			delegatedTasks: delegated,
			requestedTasks: ["t-other"],
		}).allowed,
		"wait must keep rejecting a task outside the acting-vacant departments",
	).toBe(false);
	// Defensive trim at the delegated comparison: a raw unnormalized row still matches canonical acting keys.
	expect(
		isDelegatedDiskTask({ target: "w2", assigner: "oldlead", assignerDepartment: " Sub " }, "l1", acting),
		"delegated comparison trims the task's assignerDepartment",
	).toBe(true);
});
