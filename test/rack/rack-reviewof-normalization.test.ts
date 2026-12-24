/**
 * Regression test: legacy ledgers can carry padded review-domain identity fields. Rack reads must trim
 * `reviewOf` and `reviewVerdict` identity fields at the parse boundary while preserving absent and
 * explicit empty-string semantics, so member-side get_task detail/queue paths match host task-store reads.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readDiskTaskLedger, readMemberTasksFromDisk } from "../../src/rack/member-tasks.ts";
import { freshProject } from "../helpers/fixture.ts";

it("readDiskTaskLedger trims reviewOf and reviewVerdict fields without fabricating values", () => {
	const { paths } = freshProject("rack-reviewof-normalization-ledger");
	mkdirSync(paths.root, { recursive: true });
	writeFileSync(
		join(paths.root, "tasks.json"),
		JSON.stringify({
			version: 2,
			tasks: [
				{
					taskId: "t1",
					target: "w1",
					assigner: "m1",
					state: "active",
					text: "padded review fields",
					reviewOf: " t0 ",
					reviewOfVersion: 2,
					reviewVerdict: {
						status: "accepted",
						reviewer: " chen ",
						reviewerLabel: " Chen ",
						reviewTaskId: " r1 ",
						summary: " ok ",
						reportPath: " reports/r1.md ",
						forVersion: 1,
						at: 1_700_000_000_000,
					},
				},
				{ taskId: "t2", target: "w1", assigner: "m1", state: "active", text: "blank review link", reviewOf: "   " },
				{
					taskId: "t3",
					target: "w1",
					assigner: "m1",
					state: "active",
					text: "absent review link",
					reviewVerdict: { status: "accepted", reviewer: "chen", reviewerLabel: "   ", reviewTaskId: "r-3", at: 1_700_000_000_000 },
				},
			],
		}),
	);

	const read = readDiskTaskLedger(paths.root);
	expect(read.ok).toBe(true);
	if (!read.ok) return;
	const byId = new Map(read.tasks.map((record) => [record.taskId, record]));
	expect(byId.get("t1")?.reviewOf).toBe("t0");
	expect(byId.get("t1")?.reviewVerdict?.reviewer).toBe("chen");
	expect(byId.get("t1")?.reviewVerdict?.reviewerLabel).toBe("Chen");
	expect(byId.get("t1")?.reviewVerdict?.reviewTaskId).toBe("r1");
	expect(byId.get("t1")?.reviewVerdict?.summary).toBe("ok");
	expect(byId.get("t1")?.reviewVerdict?.reportPath).toBe("reports/r1.md");

	expect(byId.get("t2")?.reviewOf, "blank reviewOf stays an explicit empty string").toBe("");
	expect(Object.hasOwn(byId.get("t2") ?? {}, "reviewOf"), "explicit empty reviewOf stays present").toBe(true);
	expect(Object.hasOwn(byId.get("t3") ?? {}, "reviewOf"), "missing reviewOf stays absent").toBe(false);
	expect(byId.get("t3")?.reviewVerdict?.reviewerLabel, "blank reviewerLabel falls back to reviewer like Host sanitizeReviewVerdict").toBe("chen");
	expect(Object.hasOwn(byId.get("t3")?.reviewVerdict ?? {}, "reviewerLabel"), "reviewerLabel stays present").toBe(true);
});

it("get_task detail reports reviewing for padded reviewOf like canonical rows and never false-reports", () => {
	const { paths } = freshProject("rack-reviewof-normalization-detail");
	mkdirSync(paths.root, { recursive: true });
	writeFileSync(
		join(paths.root, "tasks.json"),
		JSON.stringify({
			version: 2,
			tasks: [
				{ taskId: "t-canon", target: "w1", assigner: "m1", state: "pending_review", text: "canonical subject" },
				{ taskId: "r-canon", target: "rev", assigner: "m1", state: "active", text: "canonical review", reviewOf: "t-canon" },
				{ taskId: "t-pad", target: "w1", assigner: "m1", state: "pending_review", text: "padded subject" },
				{ taskId: "r-pad", target: "rev", assigner: "m1", state: "active", text: "padded review", reviewOf: " t-pad " },
				{ taskId: "t-none", target: "w1", assigner: "m1", state: "pending_review", text: "unlinked subject" },
				{
					taskId: "r-finished",
					target: "rev",
					assigner: "m1",
					state: "queued",
					reportedDone: true,
					text: "finished review",
					reviewOf: " t-none ",
				},
				{ taskId: "r-blank", target: "rev", assigner: "m1", state: "active", text: "blank review link", reviewOf: "   " },
				{
					taskId: "t-verdict",
					target: "w1",
					assigner: "m1",
					state: "pending_review",
					text: "verdict subject",
					reviewVerdict: {
						status: "changes_required",
						reviewer: " chen ",
						reviewerLabel: " Chen ",
						reviewTaskId: " r-verdict ",
						summary: " fix ",
						forVersion: 1,
						at: 1_700_000_000_000,
					},
				},
				{
					taskId: "t-blank-verdict",
					target: "w1",
					assigner: "m1",
					state: "pending_review",
					text: "blank reviewer subject",
					reviewVerdict: { status: "changes_required", reviewer: "   " },
				},
			],
		}),
	);

	const canonical = readMemberTasksFromDisk(paths.root, "m1", "manager", "t-canon");
	expect(canonical).toContain("Review status: reviewing (");
	expect(canonical).toContain("r-canon");
	const padded = readMemberTasksFromDisk(paths.root, "m1", "manager", "t-pad");
	expect(padded).toContain("Review status: reviewing (");
	expect(padded).toContain("r-pad");
	expect(readMemberTasksFromDisk(paths.root, "m1", "manager", "t-none")).not.toContain("Review status: reviewing");

	const reviewDetail = readMemberTasksFromDisk(paths.root, "m1", "manager", "r-pad");
	expect(reviewDetail).toContain("Review of: t-pad");
	expect(reviewDetail).not.toContain("Review of:  ");

	const verdictDetail = readMemberTasksFromDisk(paths.root, "m1", "manager", "t-verdict");
	expect(verdictDetail).toContain("Review verdict: changes_required by Chen(chen) on v1");
	expect(verdictDetail).toContain("fix");
	expect(readMemberTasksFromDisk(paths.root, "m1", "manager", "t-blank-verdict")).not.toContain("Review verdict:");

	const ready = readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, undefined, "ready");
	expect(ready).toContain("t-canon");
	expect(ready).toContain("t-pad");
});

it("legacy assigned-tasks reviewOf is trimmed before detail comparison", () => {
	const { paths } = freshProject("rack-reviewof-normalization-legacy");
	mkdirSync(paths.root, { recursive: true });
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({
			version: 1,
			tasks: [
				{ taskId: "t-legacy", target: "w1", assigner: "m1", state: "pending_review", text: "legacy subject" },
				{ taskId: "r-legacy", target: "rev", assigner: "m1", state: "active", text: "legacy review", reviewOf: " t-legacy " },
			],
		}),
	);

	const view = readMemberTasksFromDisk(paths.root, "m1", "manager", "t-legacy");
	expect(view).toContain("Review status: reviewing (");
	expect(view).toContain("r-legacy");
	const read = readDiskTaskLedger(paths.root);
	expect(read.ok).toBe(true);
	if (!read.ok) return;
	expect(read.tasks.find((record) => record.taskId === "r-legacy")?.reviewOf).toBe("t-legacy");
});
