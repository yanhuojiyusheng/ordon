import { expect, it } from "vitest";
import { TaskUsageTracker, type TaskMetricMeta, type UsageSnapshot } from "../../src/workflow/task-usage.ts";

function snap(input: number, output: number, cost: number): UsageSnapshot {
	return {
		usage: { input, output, cacheRead: 0, cacheWrite: 0, total: input + output },
		cost,
	};
}

const META: TaskMetricMeta = {
	member: "w1",
	generation: 1,
	role: "worker",
	department: "",
	worktree: false,
	startedAt: 1_000,
};

it("consumeReportedTask books the post-report usage tail instead of dropping it", () => {
	const tracker = new TaskUsageTracker();
	tracker.activatePrimary("t1", META, snap(0, 0, 0), 1_000);
	// The task reports done with 2,000 tokens accounted into its reported bucket.
	const reportedAt = snap(2_000, 200, 0.02);
	tracker.markReportedDone("w1", 1, "t1", META, reportedAt, 2_000);
	// The member keeps spending after the report (closing turn) before stop/fire cleanup runs.
	const current = snap(4_000, 400, 0.04);
	const settled = tracker.consumeReportedTask("w1", 1, "t1", current, 3_000);

	expect(settled, "the reported bucket must settle").toBeDefined();
	expect(settled?.usage).toEqual({ input: 4_000, output: 400, cacheRead: 0, cacheWrite: 0, total: 4_400 });
	expect(settled?.cost).toBeCloseTo(0.04);
	expect(tracker.hasUnsettledBucket("w1", 1, "t1"), "the settled bucket must be detached").toBe(false);
	expect(tracker.consumeReportedTask("w1", 1, "t1", current, 3_000), "never settle the same bucket twice").toBeUndefined();
});

it("consumeReportedTask advances the watermark so later tasks do not re-book the settled tail", () => {
	const tracker = new TaskUsageTracker();
	tracker.activatePrimary("t1", META, snap(0, 0, 0), 1_000);
	tracker.markReportedDone("w1", 1, "t1", META, snap(2_000, 200, 0.02), 2_000);
	const tail = snap(4_000, 400, 0.04);
	const settled = tracker.consumeReportedTask("w1", 1, "t1", tail, 3_000);
	expect(settled?.usage.total).toBe(4_400);

	// A fresh task starting from the same cumulative snapshot must not inherit the already-booked increment.
	tracker.activatePrimary("t2", { ...META, startedAt: 3_500 }, tail, 3_500);
	const next = snap(5_000, 500, 0.05);
	expect(tracker.consumeTask("w1", 1, "t2", next, 4_000)?.usage.total).toBe(1_100);
});

it("consumeReportedTask leaves the post-report tail to active sibling buckets", () => {
	const tracker = new TaskUsageTracker();
	tracker.activatePrimary("t1", META, snap(0, 0, 0), 1_000);
	const reportedAt = snap(2_000, 200, 0.02);
	tracker.markReportedDone("w1", 1, "t1", META, reportedAt, 2_000);
	// Another task joins the member while t1 awaits closeout, so the later increment is shared instead of booked on t1.
	tracker.activateConcurrent("t2", { ...META, startedAt: 2_500 }, reportedAt, 2_500);
	const current = snap(4_000, 400, 0.04);
	const settled = tracker.consumeReportedTask("w1", 1, "t1", current, 3_000);
	expect(settled?.usage.total, "t1 keeps only its reported increment").toBe(2_200);
	expect(tracker.consumeTask("w1", 1, "t2", current, 3_500)?.usage.total, "the tail is booked on the active sibling").toBe(2_200);
});
