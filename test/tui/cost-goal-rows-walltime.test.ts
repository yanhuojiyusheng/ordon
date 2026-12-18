import { expect, it } from "vitest";
import { buildCostGoalRows } from "../../src/tui/cost/model.ts";
import { ZERO_USAGE } from "../../src/team/types.ts";
import { buildTeamActivity } from "../../src/workflow/activity.ts";
import type { TaskMetricRecord } from "../../src/workflow/metrics.ts";
import type { InFlightTaskRecord } from "../../src/workflow/task-history.ts";

const BASE_TASK = {
	assigner: "boss",
	assignerLabel: "boss",
	target: "w1",
	targetLabel: "Alex",
	department: "core",
	text: "goal",
};

function makeTask(overrides: Partial<InFlightTaskRecord> & { taskId: string; createdAt: number }): InFlightTaskRecord {
	return {
		...BASE_TASK,
		state: "active",
		...overrides,
	} as InFlightTaskRecord;
}

function makeMetric(overrides: Partial<TaskMetricRecord> & { taskId: string }): TaskMetricRecord {
	const { taskId, ...rest } = overrides;
	const startedAt = overrides.startedAt ?? 1_000;
	const finishedAt = overrides.finishedAt ?? startedAt + 10_000;
	return {
		version: 1,
		taskId,
		member: "w1",
		codename: "Alex",
		role: "worker",
		department: "core",
		status: "done",
		startedAt,
		finishedAt,
		durationMs: finishedAt - startedAt,
		usage: { ...ZERO_USAGE, total: 100 },
		cost: 0.1,
		worktree: false,
		retries: 0,
		...rest,
	};
}

it("cost goal tree wall time: queued child and idle root contribute zero wait time", () => {
	const now = 1_000_000_000;
	const tasks: InFlightTaskRecord[] = [
		makeTask({ taskId: "root", state: "active", createdAt: now, startedAt: now }),
		makeTask({
			taskId: "child-q",
			state: "queued",
			createdAt: now - 3_600_000,
			parentTaskId: "root",
			rootTaskId: "root",
		}),
	];
	const { rows } = buildCostGoalRows({ metrics: [], tasks, taskHistory: [], now });
	const root = rows.find((row) => row.taskId === "root");
	const child = rows.find((row) => row.taskId === "child-q");
	expect(root?.treeWallMs).toBe(0);
	expect(child?.treeWallMs).toBe(0);
	expect(child?.ownDurationMs).toBe(0);
	const activity = buildTeamActivity({ traces: [], metrics: [], tasks, now });
	expect(activity.effectiveWallMs).toBe(0);
});

it("cost goal tree wall time: pending_review keeps its measured work interval instead of growing to now", () => {
	const t0 = 1_000_000_000;
	const t1 = t0 + 10_000;
	const now = t1 + 3_600_000;
	const metrics = [makeMetric({ taskId: "child-p", startedAt: t0, finishedAt: t1, durationMs: 10_000 })];
	const tasks = [
		makeTask({
			taskId: "child-p",
			state: "pending_review",
			createdAt: t0,
			startedAt: t0,
			reportedDone: true,
		}),
	];
	const { rows } = buildCostGoalRows({ metrics, tasks, taskHistory: [], now });
	const child = rows.find((row) => row.taskId === "child-p");
	expect(child?.ownDurationMs).toBe(10_000);
	expect(child?.treeWallMs).toBe(10_000);
	const activity = buildTeamActivity({ traces: [], metrics, tasks, now });
	expect(activity.effectiveWallMs).toBe(10_000);
});

it("cost goal tree wall time: an active task that already reported done does not grow with now", () => {
	const now = 1_000_000_000;
	const tasks = [
		makeTask({
			taskId: "reported-live",
			state: "active",
			createdAt: now - 3_600_000,
			startedAt: now - 3_600_000,
			reportedDone: true,
		}),
	];
	const { rows } = buildCostGoalRows({ metrics: [], tasks, taskHistory: [], now });
	const row = rows.find((r) => r.taskId === "reported-live");
	expect(row?.treeWallMs).toBe(0);
});

it("cost goal tree wall time: pending_review without metrics is capped at deliveredAt", () => {
	const t0 = 1_000_000_000;
	const deliveredAt = t0 + 5_000;
	const now = t0 + 3_600_000;
	const task = {
		...makeTask({
			taskId: "delivered",
			state: "pending_review",
			createdAt: t0,
			startedAt: t0,
			reportedDone: true,
		}),
		deliveredAt,
	} as InFlightTaskRecord;
	const { rows } = buildCostGoalRows({ metrics: [], tasks: [task], taskHistory: [], now });
	expect(rows.find((row) => row.taskId === "delivered")?.treeWallMs).toBe(5_000);

	const invalid = { ...task, taskId: "invalid-delivered", deliveredAt: Number.NaN } as InFlightTaskRecord;
	const { rows: invalidRows } = buildCostGoalRows({ metrics: [], tasks: [invalid], taskHistory: [], now });
	expect(invalidRows.find((row) => row.taskId === "invalid-delivered")?.treeWallMs).toBe(0);
});

it("cost goal tree wall time: metrics own duration survives the live overlay for a running task", () => {
	const t0 = 1_000_000_000;
	const t1 = t0 + 10_000;
	const now = t1 + 60_000;
	const metrics = [makeMetric({ taskId: "running", startedAt: t0, finishedAt: t1, durationMs: 10_000 })];
	const tasks = [
		makeTask({
			taskId: "running",
			state: "active",
			createdAt: t0,
			startedAt: t0,
			title: "Live running task",
		}),
	];
	const { rows } = buildCostGoalRows({ metrics, tasks, taskHistory: [], now });
	const row = rows.find((r) => r.taskId === "running");
	expect(row?.ownDurationMs).toBe(10_000);
	expect(row?.ownTokens).toBe(100);
	expect(row?.treeWallMs).toBe(70_000);
});
