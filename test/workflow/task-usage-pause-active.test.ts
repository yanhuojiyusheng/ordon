import { expect, it } from "vitest";
import { TaskUsageTracker, type TaskMetricMeta, type UsageSnapshot } from "../../src/workflow/task-usage.ts";

function snap(input: number, output: number, cost: number): UsageSnapshot {
	return {
		usage: { input, output, cacheRead: 0, cacheWrite: 0, total: input + output },
		cost,
	};
}

const T0 = 1_796_720_000_000;

const META: TaskMetricMeta = {
	member: "w1",
	generation: 1,
	role: "worker",
	department: "",
	worktree: false,
	startedAt: T0,
};

it("exportSnapshot captures the active segment elapsed time and resumed consumption keeps accumulating without the pause downtime", () => {
	const meta = { ...META, startedAt: T0 };
	const live = new TaskUsageTracker();
	live.activatePrimary("t1", meta, snap(0, 0, 0), T0);
	live.observeUsage("w1", 1, snap(1_000, 100, 0.01), T0 + 30_000);

	// Paused 60 seconds into the active segment; the snapshot must capture that elapsed active time.
	const pausedAt = T0 + 60_000;
	const snapshot = live.exportSnapshot(pausedAt);
	const exported = snapshot.members.find((entry) => entry.member === "w1")?.active.find((bucket) => bucket.taskId === "t1");
	expect(exported?.priorDurationMs, "the active segment elapsed time must be exported").toBe(60_000);

	// Resumed in a fresh process 10 minutes later (T0 + 660_000), then ran for another 60 seconds.
	const revived = new TaskUsageTracker();
	revived.importSnapshot(snapshot);
	const beforeResume = snap(1_000, 100, 0.01);
	revived.activatePrimary("t1", meta, beforeResume, T0 + 660_000);
	expect(revived.hasUnsettledBucket("w1", 1, "t1"), "the imported active bucket must stay unsettled").toBe(true);
	revived.observeUsage("w1", 1, snap(2_000, 200, 0.02), T0 + 700_000);

	const settled = revived.consumeTask("w1", 1, "t1", snap(2_000, 200, 0.02), T0 + 720_000);
	expect(settled?.usage.total, "pre-pause and post-resume usage must both be booked").toBe(2_200);
	expect(settled?.durationMs, "duration must be 60s before the pause plus 60s after resume, excluding the 10min pause").toBe(120_000);
});

it("exportSnapshot does not freeze the live active segment or double count repeated snapshots", () => {
	const meta = { ...META, startedAt: T0 };
	const tracker = new TaskUsageTracker();
	tracker.activatePrimary("t1", meta, snap(0, 0, 0), T0);

	const first = tracker.exportSnapshot(T0 + 30_000);
	const second = tracker.exportSnapshot(T0 + 90_000);
	expect(first.members[0]?.active[0]?.priorDurationMs, "first snapshot captures 30s of active time").toBe(30_000);
	expect(second.members[0]?.active[0]?.priorDurationMs, "second snapshot captures 90s, not 30s + 90s").toBe(90_000);

	// The live bucket stayed a single continuous segment (no segmented baseline was injected into live state).
	const liveSettled = tracker.consumeTask("w1", 1, "t1", snap(0, 0, 0), T0 + 90_000);
	expect(liveSettled?.durationMs).toBeUndefined();
	expect(tracker.hasUnsettledBucket("w1", 1, "t1")).toBe(false);
});
