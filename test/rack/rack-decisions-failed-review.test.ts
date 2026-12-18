/**
 * Regression test: failed linked `reviewOf` tasks (`metricStatus=failed` or a pending review with
 * `reportedDone=false` and a `Failed:` report) must surface in the member-side
 * `get_task({ section: "decisions" })` queue under NEEDS DECISION and in `section: "ready"` under
 * BLOCKED, matching the foreground capacity decisions view. Healthy in-progress and auto-closing
 * delivered linked reviews stay excluded from the queues.
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.ts";
import { formatDecisionsQueue, type CapacityTaskView } from "../../src/workflow/capacity.ts";
import { freshProject } from "../helpers/fixture.ts";

interface FixtureTask {
	taskId: string;
	target: string;
	assigner: string;
	assignerLabel: string;
	title: string;
	text: string;
	state: "active" | "queued" | "pending_review";
	reviewOf?: string;
	reportedDone?: boolean;
	metricStatus?: "failed";
	lastReportText?: string;
	deliverableVersion?: number;
	createdAt: number;
}

it("disk decisions and ready surface failed linked review tasks and match foreground grouping and text", () => {
	const { paths, team } = freshProject("rack-decisions-failed-review");
	const now = 1_700_000_000_000;
	const tasks: FixtureTask[] = [
		{
			taskId: "t-subject",
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			title: "Subject task",
			text: "Subject task",
			state: "pending_review",
			deliverableVersion: 1,
			createdAt: now - 6_000,
		},
		{
			taskId: "r-failed-metric",
			target: "rev",
			assigner: "boss",
			assignerLabel: "boss",
			title: "Failed metric",
			text: "Failed metric",
			state: "pending_review",
			reviewOf: "t-subject",
			metricStatus: "failed",
			lastReportText: "Failed: reviewer process crashed",
			createdAt: now - 5_000,
		},
		{
			taskId: "r-failed-text",
			target: "rev",
			assigner: "boss",
			assignerLabel: "boss",
			title: "Failed text",
			text: "Failed text",
			state: "pending_review",
			reviewOf: "t-subject",
			reportedDone: false,
			lastReportText: "Failed: turn aborted before verdict",
			createdAt: now - 4_000,
		},
		{
			taskId: "r-active",
			target: "rev",
			assigner: "boss",
			assignerLabel: "boss",
			title: "Active review",
			text: "Active review",
			state: "active",
			reviewOf: "t-subject",
			createdAt: now - 3_000,
		},
		{
			taskId: "r-delivered",
			target: "rev",
			assigner: "boss",
			assignerLabel: "boss",
			title: "Delivered rev",
			text: "Delivered rev",
			state: "pending_review",
			reviewOf: "t-subject",
			reportedDone: true,
			createdAt: now - 2_000,
		},
	];
	writeFileSync(join(paths.root, "tasks.json"), JSON.stringify({ version: 2, tasks }), "utf8");

	const diskDecisions = readMemberTasksFromDisk(paths.root, "boss", "manager", undefined, 1, "decisions");
	const foregroundTasks: CapacityTaskView[] = tasks.map((t) => ({
		taskId: t.taskId,
		target: t.target,
		assigner: t.assigner,
		state: t.state,
		title: t.title,
		goal: t.text,
		...(t.reviewOf ? { reviewOf: t.reviewOf } : {}),
		...(t.reportedDone !== undefined ? { reportedDone: t.reportedDone } : {}),
		...(t.metricStatus ? { metricStatus: t.metricStatus } : {}),
		...(t.lastReportText ? { lastReportText: t.lastReportText } : {}),
		...(t.deliverableVersion !== undefined ? { deliverableVersion: t.deliverableVersion } : {}),
		createdAt: t.createdAt,
	}));
	const foregroundDecisions = formatDecisionsQueue(
		{ owner: "boss", team, tasks: foregroundTasks, now },
		{ includeCapacity: false },
	);

	expect(diskDecisions).toBe(foregroundDecisions);
	expect(diskDecisions).toContain("NEEDS DECISION (2)");
	expect(diskDecisions).toContain("  r-failed-metric  rev  Failed metric  Failed: reviewer process crashed");
	expect(diskDecisions).toContain("  r-failed-text  rev  Failed text  Failed: turn aborted before verdict");
	expect(diskDecisions).toContain("IN PROGRESS  1 (1 reviewing)");
	expect(diskDecisions).not.toContain("r-active");
	expect(diskDecisions).not.toContain("r-delivered");

	const diskReady = readMemberTasksFromDisk(paths.root, "boss", "manager", undefined, 1, "ready");
	expect(diskReady).toContain("BLOCKED (2)");
	expect(diskReady).toContain("  r-failed-metric  rev  Failed metric  Failed: reviewer process crashed");
	expect(diskReady).toContain("  r-failed-text  rev  Failed text  Failed: turn aborted before verdict");
	expect(diskReady).toContain("REVIEWING (1)");
	expect(diskReady).toContain("t-subject");
	expect(diskReady).not.toContain("r-active");
	expect(diskReady).not.toContain("r-delivered");
});
