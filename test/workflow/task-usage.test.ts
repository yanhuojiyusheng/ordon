import { rmSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ZERO_USAGE } from "../../src/team/types.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import { type TaskMetricMeta, TaskUsageTracker, type UsageSnapshot } from "../../src/workflow/task-usage.ts";
import { buildSampleTeam, initGitRepo, rtOf } from "./_task-model-fixture.ts";

describe("task-usage-bucket-leaks", () => {
	type StubOutcome = { status: "done"; text: string } | { status: "failed"; text: string; crash?: true };

	/** Stubs every member-side pool call the task runtime touches, so only the queue/ledger/usage path stays real. */
	function stubPool(rt: ReturnType<typeof rtOf>, onRun: () => Promise<StubOutcome>): void {
		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => ({ confirmed: true });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.runTask = async () => onRun();
	}

	it("task-usage/retry-abandon: an abandoned crash retry drops the activated bucket instead of leaking a ghost active one", async () => {
		const dir = initGitRepo("ordon-usage-retry-abandon-");
		try {
			buildSampleTeam(dir);
			const warnings: string[] = [];
			const rt = rtOf(
				new OrdonRuntime({
					cwd: dir,
					sessionId: "sess-usage-retry",
					deliverToBoss: () => {},
					onWarning: (message) => warnings.push(message),
				}),
			);
			const tracker = (rt as unknown as { usageTracker: TaskUsageTracker }).usageTracker;
			let usage: UsageSnapshot = { usage: { ...ZERO_USAGE }, cost: 0 };
			let taskId = "";
			rt.usageOf = () => ({ usage: { ...usage.usage }, cost: usage.cost });
			stubPool(rt, async () => {
				usage = { usage: { input: 90_000, output: 9_000, cacheRead: 351_000, cacheWrite: 0, total: 450_000 }, cost: 0.34 };
				// The first attempt crashes, and during that window another foreground reassigned the row: the retry must refuse.
				rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
					const rec = tasks.get(taskId);
					if (!rec) return;
					rec.target = "m1";
					markDirty();
				});
				return { status: "failed", text: "", crash: true };
			});
			rt.start();
			const created = await rt.createTask("w1", "usage retry abandon");
			taskId = created.taskId;
			await rt.settlePending(3000);

			expect(
				warnings.some((line) => line.includes("was not re-run in this round")),
				`the refusal must be reported to the dispatcher: ${JSON.stringify(warnings)}`,
			).toBe(true);
			expect(
				tracker.hasActiveBuckets("w1", 1),
				`an abandoned retry must not leave a ghost active bucket: ${JSON.stringify(tracker.exportSnapshot())}`,
			).toBe(false);
			expect(
				tracker.hasUnsettledBucket("w1", 1, taskId),
				`the abandoned round's bucket must be dropped, not wait for settlement: ${JSON.stringify(tracker.exportSnapshot())}`,
			).toBe(false);
			rt.stop();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("task-usage/scheduled-abandon: an abandoned scheduled round (ownership refusal before the body) also drops the activated bucket", async () => {
		const dir = initGitRepo("ordon-usage-scheduled-abandon-");
		try {
			const { paths } = buildSampleTeam(dir);
			const warnings: string[] = [];
			const rt = rtOf(
				new OrdonRuntime({
					cwd: dir,
					sessionId: "sess-usage-scheduled",
					deliverToBoss: () => {},
					onWarning: (message) => warnings.push(message),
				}),
			);
			const tracker = (rt as unknown as { usageTracker: TaskUsageTracker }).usageTracker;
			let usage: UsageSnapshot = { usage: { ...ZERO_USAGE }, cost: 0 };
			rt.usageOf = () => ({ usage: { ...usage.usage }, cost: usage.cost });
			stubPool(rt, async () => {
				usage = { usage: { input: 10_000, output: 1_000, cacheRead: 39_000, cacheWrite: 0, total: 50_000 }, cost: 0.04 };
				return { status: "done", text: "round done" };
			});
			rt.start();
			const created = await rt.createTask("w1", "usage scheduled abandon");
			const taskId = created.taskId;
			await rt.settlePending(3000);

			// Register one more round by hand; between its activation and the last ownership read (`syncMemberContext`) another
			// foreground reassigns the row, so the round is abandoned after the bucket was already bound.
			const pending = rt.tasks.newPendingTask("w1", "usage scheduled abandon", "boss");
			pending.reworkPrompt = "rework it";
			rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
				const rec = tasks.get(taskId);
				if (!rec) return;
				rec.state = "active";
				markDirty();
			});
			let armHook = false;
			let reassigned = false;
			const realSetContext = rt.pool.setContext.bind(rt.pool);
			rt.pool.setContext = async (member, context) => {
				if (armHook && !reassigned) {
					reassigned = true;
					rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
						const rec = tasks.get(taskId);
						if (!rec) return;
						rec.assigner = "someone-else";
						markDirty();
					});
				}
				await realSetContext(member, context);
			};
			armHook = true;
			await rt.tasks.queueTask(taskId, pending, `${paths.members}/w1/deliverables/${taskId}.md`);

			expect(
				warnings.some((line) => line.includes("did not run in this round")),
				`the refusal must be reported to the dispatcher: ${JSON.stringify(warnings)}`,
			).toBe(true);
			expect(
				tracker.hasActiveBuckets("w1", 1),
				`the refused round must not keep an active bucket: ${JSON.stringify(tracker.exportSnapshot())}`,
			).toBe(false);
			expect(
				tracker.hasUnsettledBucket("w1", 1, taskId),
				`the refused round must not leave an unsettled bucket: ${JSON.stringify(tracker.exportSnapshot())}`,
			).toBe(false);
			rt.stop();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("task-usage-pause-active", () => {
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
});

describe("task-usage-reported-tail", () => {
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
});

describe("task-usage-split", () => {
	function snap(usage: Partial<UsageSnapshot["usage"]>, cost = 0): UsageSnapshot {
		const input = usage.input ?? 0;
		const output = usage.output ?? 0;
		const cacheRead = usage.cacheRead ?? 0;
		const cacheWrite = usage.cacheWrite ?? 0;
		return {
			usage: { input, output, cacheRead, cacheWrite, total: usage.total ?? input + output + cacheRead + cacheWrite },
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

	it("keeps each split task's total equal to its detail columns when total matches the column sum", () => {
		const tracker = new TaskUsageTracker();
		const zero = snap({});
		tracker.activatePrimary("A", META, zero, T0);
		tracker.activateConcurrent("B", { ...META, startedAt: T0 }, zero, T0);
		const current = snap({ input: 101, output: 11, total: 112 });
		tracker.observeUsage("w1", 1, current, T0 + 1_000);

		const a = tracker.consumeTask("w1", 1, "A", current, T0 + 2_000)!;
		const b = tracker.consumeTask("w1", 1, "B", current, T0 + 3_000)!;
		expect(a.usage).toEqual({ input: 51, output: 5, cacheRead: 0, cacheWrite: 0, total: 56 });
		expect(b.usage).toEqual({ input: 50, output: 6, cacheRead: 0, cacheWrite: 0, total: 56 });
		expect(a.usage.total + b.usage.total, "team token total stays conserved").toBe(112);
	});

	it("rolls column remainders across tasks instead of stacking them on the first task", () => {
		const tracker = new TaskUsageTracker();
		const zero = snap({});
		tracker.activatePrimary("A", META, zero, T0);
		tracker.activateConcurrent("B", { ...META, startedAt: T0 }, zero, T0);
		const current = snap({ input: 1, output: 1, cacheRead: 1, cacheWrite: 1, total: 4 });
		tracker.observeUsage("w1", 1, current, T0 + 1_000);

		const a = tracker.consumeTask("w1", 1, "A", current, T0 + 2_000)!;
		const b = tracker.consumeTask("w1", 1, "B", current, T0 + 3_000)!;
		expect(a.usage).toEqual({ input: 1, output: 0, cacheRead: 1, cacheWrite: 0, total: 2 });
		expect(b.usage).toEqual({ input: 0, output: 1, cacheRead: 0, cacheWrite: 1, total: 2 });
	});

	it("splits an independent total evenly when it differs from the detail column sum", () => {
		const tracker = new TaskUsageTracker();
		const zero = snap({});
		tracker.activatePrimary("A", META, zero, T0);
		tracker.activateConcurrent("B", { ...META, startedAt: T0 }, zero, T0);
		// Detail columns add up to 200 while the independent total source reports 100.
		const current = snap({ input: 100, cacheRead: 100, total: 100 });
		tracker.observeUsage("w1", 1, current, T0 + 1_000);

		const a = tracker.consumeTask("w1", 1, "A", current, T0 + 2_000)!;
		const b = tracker.consumeTask("w1", 1, "B", current, T0 + 3_000)!;
		expect(a.usage).toEqual({ input: 50, output: 0, cacheRead: 50, cacheWrite: 0, total: 50 });
		expect(b.usage).toEqual({ input: 50, output: 0, cacheRead: 50, cacheWrite: 0, total: 50 });
	});

	it("preserves an independent total source gap and conserves every column", () => {
		const tracker = new TaskUsageTracker();
		const zero = snap({});
		tracker.activatePrimary("A", META, zero, T0);
		tracker.activateConcurrent("B", { ...META, startedAt: T0 }, zero, T0);
		// Independent total source reports 20 tokens while detail columns add up to 14.
		const current = snap({ input: 10, output: 4, total: 20 });
		tracker.observeUsage("w1", 1, current, T0 + 1_000);

		const a = tracker.consumeTask("w1", 1, "A", current, T0 + 2_000)!;
		const b = tracker.consumeTask("w1", 1, "B", current, T0 + 3_000)!;
		expect(a.usage.input + b.usage.input).toBe(10);
		expect(a.usage.output + b.usage.output).toBe(4);
		expect(a.usage.total + b.usage.total).toBe(20);
		expect(a.usage.total - (a.usage.input + a.usage.output)).toBe(3);
		expect(b.usage.total - (b.usage.input + b.usage.output)).toBe(3);
	});
});
