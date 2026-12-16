/**
 * Regression tests for line-1 capacity/activity audit fixes (BUG-12, BUG-13, BUG-14).
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { createDepartment } from "../../src/team/department.ts";
import { ensureDirs, hireMembers, loadTeam } from "../../src/team/team.ts";
import { buildTeamActivity } from "../../src/workflow/activity.ts";
import {
	FooterDeltaTracker,
	nextTailAlertDueAt,
	planCapacityFooter,
	type CapacityTaskView,
} from "../../src/workflow/capacity.ts";
import type { TaskMetricRecord } from "../../src/workflow/metrics.ts";
import type { InFlightTaskRecord, TaskHistoryRecord } from "../../src/workflow/task-history.ts";

const tmpDirs: string[] = [];
afterEach(() => {
	for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTeam(prefix: string) {
	const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
	tmpDirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "dev-lead", codename: "Leo", role: "manager", department: "" },
		{ name: "m1", codename: "Ada", role: "manager", department: "" },
	]);
	createDepartment(team, paths, { name: "dev", manager: "dev-lead" });
	createDepartment(team, paths, { name: "docs", manager: "m1" });
	hireMembers(team, paths, [
		{ name: "fix-one", codename: "Aria", role: "worker", department: "dev" },
		{ name: "doc-one", codename: "Blake", role: "worker", department: "docs" },
	]);
	return team;
}

it("BUG-12: a single-item wake does not consume the decisions baseline before [DECISIONS] renders", () => {
	const team = makeTeam("line1-bug12");
	const now = 100_000;
	const tasks: CapacityTaskView[] = [
		{
			taskId: "t-blocked",
			target: "fix-one",
			assigner: "dev-lead",
			assignerDepartment: "dev",
			state: "queued",
			createdAt: now - 1_000,
			waitingDependency: true,
			dependencyBlock: {
				upstreamTaskId: "t-up",
				condition: "accepted",
				reason: "upstream t-up is blocked",
				at: now - 500,
			},
		},
	];
	const delta = new FooterDeltaTracker();
	const first = planCapacityFooter({ owner: "dev-lead", team, tasks, now, deltaTracker: delta, mergedCount: 1 });
	expect(first.footer).not.toContain("[DECISIONS]");
	first.commit();

	const second = planCapacityFooter({
		owner: "dev-lead",
		team,
		tasks,
		now: now + 60_000,
		deltaTracker: delta,
		mergedCount: 2,
	});
	expect(second.footer).toContain("[DECISIONS]");
});

it("BUG-13: nextTailAlertDueAt schedules a manager-targeted pending_review accept edge like Trigger A renders it", () => {
	const team = makeTeam("line1-bug13");
	const now = 1_000_000;
	const tasks: CapacityTaskView[] = [
		{
			taskId: "t-mgr-accept",
			target: "m1",
			assigner: "boss",
			state: "pending_review",
			reportedDone: true,
			createdAt: now - 20 * 60_000,
			startedAt: now - 20 * 60_000,
			deliveredAt: now - 15 * 60_000,
		},
	];
	const footer = planCapacityFooter({ owner: "boss", team, tasks, now }).footer;
	expect(footer).toContain("[Tail-alert]");
	expect(footer).toContain("awaits your acceptance");
	expect(nextTailAlertDueAt({ owner: "boss", team, tasks, now })).toBeDefined();
});

it("BUG-14: a live reworked task accumulates its durationMs on top of the earlier history duration", () => {
	const t0 = 1_760_000_000_000;
	const history: TaskHistoryRecord[] = [
		{
			version: 1,
			taskId: "t-dur",
			assigner: "boss",
			assignerLabel: "boss",
			target: "w1",
			targetLabel: "Alex",
			department: "",
			text: "goal",
			outcome: "done",
			createdAt: t0,
			finishedAt: t0 + 1_000,
			durationMs: 1_000,
			closedBy: "boss",
			closedByLabel: "boss",
		},
	];
	const live: InFlightTaskRecord[] = [
		{
			taskId: "t-dur",
			assigner: "boss",
			assignerLabel: "boss",
			target: "w1",
			targetLabel: "Alex",
			department: "",
			state: "active",
			text: "goal",
			createdAt: t0,
			startedAt: t0 + 10_000,
		},
	];
	const activity = buildTeamActivity({ traces: [], metrics: [], taskHistory: history, tasks: live, now: t0 + 15_000 });
	expect(activity.staffTaskWorkMs, "the earlier 1s round plus the 5s live interval must sum to 6s").toBe(6_000);
});

function makeMetric(taskId: string, overrides: Partial<TaskMetricRecord> = {}): TaskMetricRecord {
	return {
		version: 1,
		taskId,
		member: "w1",
		codename: "Alex",
		role: "worker",
		department: "",
		status: "done",
		startedAt: 0,
		finishedAt: 0,
		durationMs: 0,
		usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, total: 20 },
		cost: 0.01,
		worktree: false,
		retries: 0,
		round: 1,
		...overrides,
	};
}

it("BUG-14: a pending_review live row keeps its recorded metric duration while waiting 30 minutes for acceptance", () => {
	const t0 = 1_760_000_000_000;
	const metrics: TaskMetricRecord[] = [
		makeMetric("t-wait-accept", { startedAt: t0, finishedAt: t0 + 60_000, durationMs: 60_000 }),
	];
	const live: InFlightTaskRecord[] = [
		{
			taskId: "t-wait-accept",
			assigner: "boss",
			assignerLabel: "boss",
			target: "w1",
			targetLabel: "Alex",
			department: "",
			state: "pending_review",
			reportedDone: true,
			text: "goal",
			createdAt: t0,
		},
	];
	const now = t0 + 60_000 + 30 * 60_000;
	const activity = buildTeamActivity({ traces: [], metrics, tasks: live, now });
	expect(activity.staffTaskWorkMs, "30 minutes of acceptance wait must not inflate a 60s task").toBe(60_000);
});

it("BUG-14: a metric-less pending_review live row is bounded by deliveredAt and never by now", () => {
	const t0 = 1_760_000_000_000;
	const base = {
		taskId: "t-no-metric",
		assigner: "boss",
		assignerLabel: "boss",
		target: "w1",
		targetLabel: "Alex",
		department: "",
		state: "pending_review" as const,
		reportedDone: true,
		text: "goal",
		createdAt: t0,
	};
	const now = t0 + 60_000 + 30 * 60_000;
	const bounded = buildTeamActivity({
		traces: [],
		metrics: [],
		tasks: [{ ...base, deliveredAt: t0 + 60_000 } as unknown as InFlightTaskRecord],
		now,
	});
	expect(bounded.staffTaskWorkMs, "the fallback bound is deliveredAt, not now").toBe(60_000);

	const unbounded = buildTeamActivity({ traces: [], metrics: [], tasks: [base], now });
	expect(unbounded.staffTaskWorkMs, "without deliveredAt the row contributes nothing instead of inflating to now").toBe(0);
});

it("BUG-14: rework rounds accumulate non-overlapping durations instead of collapsing with Math.max", () => {
	const t0 = 1_760_000_000_000;
	const metrics: TaskMetricRecord[] = [
		makeMetric("t-rework", { startedAt: t0, finishedAt: t0 + 10_000, durationMs: 10_000, round: 1 }),
		makeMetric("t-rework", {
			startedAt: t0 + 60_000,
			finishedAt: t0 + 70_000,
			durationMs: 10_000,
			round: 2,
			rework: true,
		}),
	];
	const live: InFlightTaskRecord[] = [
		{
			taskId: "t-rework",
			assigner: "boss",
			assignerLabel: "boss",
			target: "w1",
			targetLabel: "Alex",
			department: "",
			state: "active",
			text: "goal",
			createdAt: t0,
			startedAt: t0 + 120_000,
		},
	];
	const activity = buildTeamActivity({ traces: [], metrics, tasks: live, now: t0 + 135_000 });
	expect(activity.staffTaskWorkMs, "10s + 10s from two finished rounds plus the 15s live round must sum to 35s").toBe(35_000);
});

it("BUG-12: clearing the decision queue resets the decisions baseline so the same signature renders again", () => {
	const team = makeTeam("line1-bug12-reset");
	const now = 100_000;
	const blocked: CapacityTaskView = {
		taskId: "t-blocked",
		target: "fix-one",
		assigner: "dev-lead",
		assignerDepartment: "dev",
		state: "queued",
		createdAt: now - 1_000,
		waitingDependency: true,
		dependencyBlock: {
			upstreamTaskId: "t-up",
			condition: "accepted",
			reason: "upstream t-up is blocked",
			at: now - 500,
		},
	};
	const delta = new FooterDeltaTracker();
	const rendered = planCapacityFooter({ owner: "dev-lead", team, tasks: [blocked], now, deltaTracker: delta, mergedCount: 2 });
	expect(rendered.footer).toContain("[DECISIONS]");
	rendered.commit();

	const cleared = planCapacityFooter({ owner: "dev-lead", team, tasks: [], now: now + 60_000, deltaTracker: delta, mergedCount: 2 });
	expect(cleared.footer).not.toContain("[DECISIONS]");
	cleared.commit();

	const recurred = planCapacityFooter({ owner: "dev-lead", team, tasks: [blocked], now: now + 120_000, deltaTracker: delta, mergedCount: 2 });
	expect(recurred.footer, "the same decision signature must render again after the queue was emptied").toContain("[DECISIONS]");
});

it("BUG-13: Trigger A renders and schedules a pending_review accept edge for an unavailable target", () => {
	const team = makeTeam("line1-bug13-paused");
	const now = 1_000_000;
	const tasks: CapacityTaskView[] = [
		{
			taskId: "t-paused-accept",
			target: "fix-one",
			assigner: "boss",
			state: "pending_review",
			reportedDone: true,
			createdAt: now - 20 * 60_000,
			startedAt: now - 20 * 60_000,
			deliveredAt: now - 15 * 60_000,
		},
	];
	const input = { owner: "boss" as const, team, tasks, now, isUnavailable: (name: string) => name === "fix-one" };

	const footer = planCapacityFooter(input).footer;
	expect(footer, "Trigger A still nudges the owner to accept a delivered task").toContain("[Tail-alert]");
	expect(footer).toContain("awaits your acceptance");
	expect(nextTailAlertDueAt(input), "the scheduler must agree with Trigger A rendering").toBeDefined();

	const straggler: CapacityTaskView[] = [
		{
			taskId: "t-paused-active",
			target: "fix-one",
			assigner: "boss",
			state: "active",
			createdAt: now - 30 * 60_000,
			startedAt: now - 30 * 60_000,
		},
	];
	expect(
		nextTailAlertDueAt({ owner: "boss", team, tasks: straggler, now, isUnavailable: (name: string) => name === "fix-one" }),
		"a paused/stopping target's active straggler stays excluded from scheduling",
	).toBeUndefined();
});
