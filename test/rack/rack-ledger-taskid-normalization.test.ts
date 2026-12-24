/**
 * Regression test: the rack subprocess reads raw task ledger JSON directly and cannot use the foreground
 * task-store parser, so padded identity fields (`taskId`, `target`, `assigner`) used to break canonical
 * get_task lookup while duplicates like `" t1 "` + `"t1"` slipped through unchecked. Rack reads now trim
 * those identity fields at the parse boundary, reject duplicate trimmed ids in v2 and v1 snapshots,
 * and skip them with diagnostics only in legacy assigned-tasks packages.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	isDelegatedDiskTask,
	MEMBER_TASK_LEDGER_UNREADABLE_PREFIX,
	readDiskTaskLedger,
	readMemberTasksFromDisk,
} from "../../src/rack/member-tasks.ts";
import { freshProject } from "../helpers/fixture.ts";

it("readDiskTaskLedger trims padded taskId, target and assigner so get_task lookup and lists use canonical ids", () => {
	const { paths } = freshProject("rack-ledger-taskid-normalization-v2");
	mkdirSync(paths.root, { recursive: true });
	writeFileSync(
		join(paths.root, "tasks.json"),
		JSON.stringify({
			version: 2,
			tasks: [
				{ taskId: " t1 ", target: " w1 ", assigner: " boss ", state: "active", text: "padded identity task" },
				{ taskId: " t2 ", target: " w2 ", assigner: " lead ", state: "active", text: "delegated via padded assigner" },
				{ taskId: "t3", target: "w3", state: "active", text: "missing assigner stays absent" },
				{ taskId: "t4", target: "w4", assigner: "   ", state: "active", text: "blank assigner stays empty" },
			],
		}),
	);

	const read = readDiskTaskLedger(paths.root);
	expect(read.ok).toBe(true);
	if (!read.ok) return;
	const byId = new Map(read.tasks.map((record) => [record.taskId, record]));
	expect([...byId.keys()]).toEqual(["t1", "t2", "t3", "t4"]);
	expect(byId.get("t1")?.target).toBe("w1");
	expect(byId.get("t1")?.assigner).toBe("boss");
	expect(byId.get("t2")?.target).toBe("w2");
	expect(byId.get("t2")?.assigner).toBe("lead");
	expect(byId.get("t3")?.assigner, "missing assigner stays undefined").toBeUndefined();
	expect(Object.hasOwn(byId.get("t3") ?? {}, "assigner"), "missing assigner stays absent").toBe(false);
	expect(byId.get("t4")?.assigner, "blank assigner normalizes to explicit empty string").toBe("");
	expect(Object.hasOwn(byId.get("t4") ?? {}, "assigner"), "explicit empty assigner stays present").toBe(true);

	// Canonical taskId lookup and listing match padded target rows.
	const workerDetail = readMemberTasksFromDisk(paths.root, "w1", "worker", "t1");
	expect(workerDetail).toContain("[TASK t1]");
	expect(workerDetail).toContain("padded identity task");
	expect(workerDetail).not.toContain("[TASK  t1 ]");
	const workerList = readMemberTasksFromDisk(paths.root, "w1", "worker");
	expect(workerList).toContain("- t1 [active] from=boss");
	expect(workerList).not.toContain("-  t1  ");

	// Padded target also matches the delegated view of the manager named by the padded assigner.
	const managerDetail = readMemberTasksFromDisk(paths.root, "lead", "manager", "t2");
	expect(managerDetail).toContain("[TASK t2]");
	expect(managerDetail).toContain("Owner: w2");
	const managerList = readMemberTasksFromDisk(paths.root, "lead", "manager");
	expect(managerList).toContain("[DELEGATED TASKS 1]");
	expect(managerList).toContain("t2");
	expect(
		isDelegatedDiskTask({ taskId: " t2 ", target: " w2 ", assigner: " lead " }, "lead", new Set()),
		"delegated check trims raw target/assigner",
	).toBe(true);
	expect(
		isDelegatedDiskTask({ taskId: "t1", target: " lead ", assigner: "boss" }, "lead", new Set()),
		"padded own target is still recognized as own, not delegated",
	).toBe(false);
});

it("v2 ledger treats duplicate trimmed taskIds (padded and canonical) as corrupt", () => {
	const { paths } = freshProject("rack-ledger-taskid-normalization-v2-duplicate");
	mkdirSync(paths.root, { recursive: true });
	writeFileSync(
		join(paths.root, "tasks.json"),
		JSON.stringify({
			version: 2,
			tasks: [
				{ taskId: " t1 ", target: "w1", assigner: "boss", state: "active", text: "first copy" },
				{ taskId: "t1", target: "w2", assigner: "boss", state: "active", text: "duplicate copy" },
			],
		}),
	);

	const read = readDiskTaskLedger(paths.root);
	expect(read.ok).toBe(false);
	if (read.ok) return;
	expect(read.reason).toContain("Record 2 (taskId=t1) duplicates the taskId of an earlier record");
	expect(read.reason).toContain("silently dropped");
	const view = readMemberTasksFromDisk(paths.root, "w1", "worker", "t1");
	expect(view.startsWith(MEMBER_TASK_LEDGER_UNREADABLE_PREFIX)).toBe(true);
	expect(view).toContain("duplicates the taskId");
});

it("v1 snapshot treats duplicate trimmed taskIds (padded and canonical) as corrupt", () => {
	const { paths } = freshProject("rack-ledger-taskid-normalization-v1-duplicate");
	mkdirSync(paths.root, { recursive: true });
	writeFileSync(
		join(paths.root, "tasks.json"),
		JSON.stringify({
			version: 1,
			tasks: [
				{ taskId: " t1 ", target: " w1 ", state: "active", text: "first copy" },
				{ taskId: "t1", target: "w2", state: "active", text: "duplicate copy" },
			],
		}),
	);

	const read = readDiskTaskLedger(paths.root);
	expect(read.ok).toBe(false);
	if (read.ok) return;
	expect(read.reason).toContain("Record 2 (taskId=t1) duplicates the taskId of an earlier record");
	expect(read.reason).toContain("silently dropped");
	const view = readMemberTasksFromDisk(paths.root, "w1", "worker", "t1");
	expect(view.startsWith(MEMBER_TASK_LEDGER_UNREADABLE_PREFIX)).toBe(true);
	expect(view).toContain("duplicates the taskId");
});

it("legacy assigned-tasks trims padded identity fields and reports duplicate trimmed taskIds as diagnostics", () => {
	const { paths } = freshProject("rack-ledger-taskid-normalization-legacy");
	mkdirSync(paths.root, { recursive: true });
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({
			version: 1,
			tasks: [
				{ taskId: " t-legacy ", target: " w1 ", assigner: " lead ", state: "active", text: "legacy first" },
				{ taskId: "t-legacy", target: "w2", assigner: "boss", state: "active", text: "legacy duplicate" },
				{ taskId: " t-other ", target: " w2 ", assigner: " lead ", state: "active", text: "legacy second" },
			],
		}),
	);

	const read = readDiskTaskLedger(paths.root);
	expect(read.ok).toBe(true);
	if (!read.ok) return;
	expect(read.tasks.map((record) => record.taskId)).toEqual(["t-legacy", "t-other"]);
	expect(read.tasks[0]?.target).toBe("w1");
	expect(read.tasks[0]?.assigner).toBe("lead");
	expect(read.tasks[0]?.text).toBe("legacy first");
	expect(read.tasks.some((record) => record.text === "legacy duplicate"), "duplicate legacy row is skipped").toBe(false);
	expect(read.diagnostics).toHaveLength(1);
	expect(read.diagnostics[0]).toContain("could not be fully merged");
	expect(read.diagnostics[0]).toContain("1 invalid record(s)");
	expect(read.diagnostics[0]).toContain("Record 2 (taskId=t-legacy) duplicates the taskId of an earlier record");

	// Padded target matches the assigned worker's list and canonical taskId lookup.
	const workerList = readMemberTasksFromDisk(paths.root, "w1", "worker");
	expect(workerList).toContain("t-legacy");
	expect(workerList).toContain("[LEDGER DIAGNOSTICS]");
	const workerDetail = readMemberTasksFromDisk(paths.root, "w1", "worker", "t-legacy");
	expect(workerDetail).toContain("[TASK t-legacy]");
	expect(workerDetail).toContain("legacy first");

	// Padded assigner matches the manager's delegated view.
	const managerList = readMemberTasksFromDisk(paths.root, "lead", "manager");
	expect(managerList).toContain("[DELEGATED TASKS 2]");
	expect(managerList).toContain("t-legacy");
	expect(managerList).toContain("t-other");
	const managerDetail = readMemberTasksFromDisk(paths.root, "lead", "manager", "t-legacy");
	expect(managerDetail).toContain("[TASK t-legacy]");
	expect(managerDetail).toContain("Owner: w1");
});

it("v1 snapshot lifts sender/acceptedAt and keeps generation/readOnly visible to Rack like Host liftLegacyJournal", () => {
	const { paths } = freshProject("rack-ledger-v1-lift-parity");
	mkdirSync(paths.root, { recursive: true });
	writeFileSync(
		paths.tasks,
		JSON.stringify({
			version: 1,
			tasks: [
				{
					taskId: "t-v1-lift",
					target: " w1 ",
					state: "active",
					text: "legacy snapshot job",
					assigner: " m_fix ",
					sender: "Lao Zhou",
					acceptedAt: 1234,
					generation: 2,
					readOnly: true,
				},
			],
		}),
		"utf8",
	);
	const read = readDiskTaskLedger(paths.root);
	expect(read.ok).toBe(true);
	if (!read.ok) return;
	const row = read.tasks[0];
	expect(row?.target).toBe("w1");
	expect(row?.assigner).toBe("m_fix");
	expect(row?.assignerLabel).toBe("Lao Zhou");
	expect(row?.createdAt).toBe(1234);
	expect(row?.generation).toBe(2);
	expect(row?.readOnly, "Rack's read-only guard reads top-level readOnly").toBe(true);
	expect((row?.run as { readOnly?: boolean } | undefined)?.readOnly).toBe(true);
	const list = readMemberTasksFromDisk(paths.root, "w1", "worker");
	expect(list).toContain("- t-v1-lift [active] from=Lao Zhou");
});

it("v1 snapshot + legacy package merge keeps generation/run and does not backfill assigner fields like Host mergeLegacyAssigned", () => {
	const { paths } = freshProject("rack-ledger-v1-legacy-merge-parity");
	mkdirSync(paths.root, { recursive: true });
	writeFileSync(
		paths.tasks,
		JSON.stringify({
			version: 1,
			tasks: [
				{
					taskId: "t-merge",
					target: "w1",
					state: "active",
					text: "main snapshot copy",
					assigner: "m_fix",
					sender: "Lao Zhou",
					acceptedAt: 1000,
					generation: 2,
					readOnly: true,
				},
			],
		}),
		"utf8",
	);
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({
			version: 1,
			tasks: [{ taskId: "t-merge", target: "w1", assigner: "boss", generation: 1, state: "active", text: "legacy copy" }],
		}),
		"utf8",
	);
	const read = readDiskTaskLedger(paths.root);
	expect(read.ok).toBe(true);
	if (!read.ok) return;
	const row = read.tasks[0];
	expect(row?.text).toBe("legacy copy");
	expect(row?.generation, "existing v1 generation must win over the legacy package").toBe(2);
	expect((row?.run as { readOnly?: boolean } | undefined)?.readOnly).toBe(true);
	expect(row?.assigner).toBe("boss");
	expect(Object.hasOwn(row ?? {}, "assignerLabel"), "legacy row without assignerLabel must not inherit the main snapshot's").toBe(false);
});

it("rack drops malformed reviewVerdict fields like Host sanitizeReviewVerdict and keeps sanitized valid verdicts", () => {
	const { paths } = freshProject("rack-ledger-review-verdict-parity");
	mkdirSync(paths.root, { recursive: true });
	writeFileSync(
		paths.tasks,
		JSON.stringify({
			version: 2,
			tasks: [
				{
					taskId: "t-bad-verdict",
					target: "w1",
					state: "pending_review",
					deliverableVersion: 1,
					text: "malformed verdict",
					reviewVerdict: { status: "accepted", reviewer: "r1", summary: 456, reportPath: 789 },
				},
				{
					taskId: "t-good-verdict",
					target: "w1",
					state: "pending_review",
					deliverableVersion: 1,
					text: "valid verdict",
					reviewVerdict: {
						status: "reviewed",
						reviewer: " r1 ",
						reviewTaskId: " t-r1 ",
						forVersion: 1.9,
						summary: " ok ",
						reportPath: " reports/t-r1.md ",
						at: 1_700_000_000_000,
					},
				},
			],
		}),
		"utf8",
	);
	const read = readDiskTaskLedger(paths.root);
	expect(read.ok).toBe(true);
	if (!read.ok) return;
	const byId = new Map(read.tasks.map((record) => [record.taskId, record]));
	expect(byId.get("t-bad-verdict")?.reviewVerdict, "incomplete/non-string verdict must be dropped").toBeUndefined();
	expect(byId.get("t-good-verdict")?.reviewVerdict).toEqual({
		status: "reviewed",
		reviewer: "r1",
		reviewerLabel: "r1",
		reviewTaskId: "t-r1",
		forVersion: 1,
		summary: "ok",
		reportPath: "reports/t-r1.md",
		at: 1_700_000_000_000,
	});
	const badDetail = readMemberTasksFromDisk(paths.root, "w1", "worker", "t-bad-verdict");
	expect(badDetail).not.toContain("Review verdict");
	const goodDetail = readMemberTasksFromDisk(paths.root, "w1", "worker", "t-good-verdict");
	expect(goodDetail).toContain("Review verdict: reviewed by r1(r1) on v1 — ok (reports/t-r1.md)");
});
