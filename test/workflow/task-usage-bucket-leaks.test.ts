import { rmSync } from "node:fs";
import { expect, it } from "vitest";
import { ZERO_USAGE } from "../../src/team/types.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { TaskUsageTracker, UsageSnapshot } from "../../src/workflow/task-usage.ts";
import { buildSampleTeam, initGitRepo, rtOf } from "./_task-model-fixture.ts";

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
