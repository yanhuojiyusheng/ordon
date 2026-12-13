import { expect, it } from "vitest";
import { buildSampleTeam, deferred, initGitRepo, rtOf, waitFor } from "./_task-model-fixture.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskMetrics } from "../../src/workflow/metrics.ts";
import { ZERO_USAGE } from "../../src/team/types.ts";
import { rmSync } from "node:fs";
import type { TaskUsageTracker, UsageSnapshot } from "../../src/workflow/task-usage.ts";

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
	const dir = initGitRepo("steward-usage-retry-abandon-");
	try {
		buildSampleTeam(dir);
		const warnings: string[] = [];
		const rt = rtOf(
			new StewardRuntime({
				cwd: dir,
				sessionId: "sess-usage-retry",
				deliverToBoss: () => {},
				onWarning: (message) => warnings.push(message),
			}),
		);
		const tracker = (rt as unknown as { usageTracker: TaskUsageTracker }).usageTracker;
		let usage: UsageSnapshot = { usage: { ...ZERO_USAGE }, cost: 0 };
		let taskId = "";
		let phase = "r1";
		rt.usageOf = () => ({ usage: { ...usage.usage }, cost: usage.cost });
		stubPool(rt, async () => {
			if (phase === "r1") {
				usage = { usage: { input: 10_000, output: 1_000, cacheRead: 39_000, cacheWrite: 0, total: 50_000 }, cost: 0.04 };
				return { status: "done", text: "first round done" };
			}
			usage = { usage: { input: 90_000, output: 9_000, cacheRead: 351_000, cacheWrite: 0, total: 450_000 }, cost: 0.34 };
			// The first attempt crashes, and during that window another foreground reassigned the row: the retry must refuse.
			rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
				const rec = tasks.get(taskId);
				if (!rec) return;
				rec.assigner = "someone-else";
				markDirty();
			});
			return { status: "failed", text: "", crash: true };
		});
		rt.start();
		const created = await rt.createTask("w1", "usage retry abandon");
		taskId = created.taskId;
		await rt.settlePending(3000);
		phase = "r2";
		const reworked = await rt.reworkTask("boss", taskId, "rework it");
		expect(reworked.ok, `rework should reopen the ticket: ${JSON.stringify(reworked)}`).toBeTruthy();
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
	const dir = initGitRepo("steward-usage-scheduled-abandon-");
	try {
		const { paths } = buildSampleTeam(dir);
		const warnings: string[] = [];
		const rt = rtOf(
			new StewardRuntime({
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

it("task-usage/rework-metric: a rework reopens accounting (metricStatus cleared), so an aborted rework round still books its own increment", async () => {
	const dir = initGitRepo("steward-usage-rework-metric-");
	try {
		const { paths } = buildSampleTeam(dir);
		const rt = rtOf(
			new StewardRuntime({ cwd: dir, sessionId: "sess-usage-rework", deliverToBoss: () => {} }),
		);
		const tracker = (rt as unknown as { usageTracker: TaskUsageTracker }).usageTracker;
		let usage: UsageSnapshot = { usage: { ...ZERO_USAGE }, cost: 0 };
		const r2Gate = deferred<void>();
		let phase = "r1";
		rt.usageOf = () => ({ usage: { ...usage.usage }, cost: usage.cost });
		stubPool(rt, async () => {
			if (phase === "r1") {
				usage = { usage: { input: 10_000, output: 1_000, cacheRead: 39_000, cacheWrite: 0, total: 50_000 }, cost: 0.04 };
				return { status: "done", text: "first round done" };
			}
			await r2Gate.promise;
			return { status: "done", text: "rework done" };
		});
		rt.start();
		const created = await rt.createTask("w1", "usage rework metric");
		const taskId = created.taskId;
		await rt.settlePending(3000);

		const before = rt.assignedTasks.get(taskId);
		expect(before?.metricStatus, "Precondition: the first round booked its metric").toBe("done");

		phase = "r2";
		const reworked = await rt.reworkTask("boss", taskId, "rework it");
		expect(reworked.ok, `rework should reopen the ticket: ${JSON.stringify(reworked)}`).toBeTruthy();
		const reopened = rt.assignedTasks.get(taskId);
		expect(
			reopened?.metricStatus,
			`a rework round is a new accounting window, the old "done" marker must be cleared: ${JSON.stringify(reopened)}`,
		).toBe(undefined);
		const pending = rt.pending.get(taskId);
		expect(pending, "Precondition: the rework round must still be registered").toBeDefined();
		await waitFor(() => tracker.hasActiveBuckets("w1", 1), 3_000, "the rework round activates its bucket");

		// The rework round really produces usage and reports done, but the round is aborted right after the submission:
		// only `settleDeliveredReport` books it back, and a stale "done" marker would silently drop that increment.
		usage = { usage: { input: 90_000, output: 9_000, cacheRead: 351_000, cacheWrite: 0, total: 450_000 }, cost: 0.34 };
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			const rec = tasks.get(taskId);
			if (!rec) return;
			rec.reportedDone = true;
			rec.lastReportText = "rework done";
			markDirty();
		});
		rt.tasks.settleDeliveredReport({
			taskId,
			pending: rt.pending.get(taskId) ?? pending!,
			reportPath: reopened?.reportPath ?? `${paths.members}/w1/deliverables/${taskId}.md`,
			startedAt: reopened?.run?.started?.at ?? Date.now(),
			cleanupWarning: undefined,
		});

		const rows = readTaskMetrics(paths).filter((row) => row.taskId === taskId);
		expect(
			rows.length === 2 && rows[1]?.usage.total === 400_000 && rows[1]?.round === 2,
			`the aborted rework round must book its own 400k increment as round 2: ${JSON.stringify(rows)}`,
		).toBe(true);
		r2Gate.resolve();
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
