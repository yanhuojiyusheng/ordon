import { expect, it } from "vitest";
import { saveTeam } from "../../src/team/team.ts";
import { readTaskMetrics } from "../../src/workflow/metrics.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import {
	buildTeam,
	runtimeInternals,
	seedLedger,
	stubPool,
} from "./_ledger-fixture.ts";

it("resumeTasks keeps a failed resume out of apportionment at recovery backfill, body activation and settlement", async () => {
	const fixture = freshProject("resume-usage-backfill-order");
	buildTeam(fixture);
	const sessionId = "sess-resume-usage-order";
	const acceptedAt = Date.now() - 60_000;
	const row = { target: "m_fix", assigner: "boss", assignerLabel: "boss", state: "active" as const, generation: 1, createdAt: acceptedAt };
	seedLedger(fixture.paths, [
		{ taskId: "t-resume-ok", text: "resumed ticket", ...row, run: { sessionId, sender: "boss", generation: 1, acceptedAt } },
		{ taskId: "t-resume-fail", text: "fails to enqueue", ...row, run: { sessionId, sender: "boss", generation: 1, acceptedAt } },
	]);
	const rt = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId, deliverToBoss: () => {} }));
	stubPool(rt);
	const activeIds = (): string[] => {
		const member = rt.usageTracker.exportSnapshot().members.find((entry) => entry.member === "m_fix");
		return member?.active.map((bucket) => bucket.taskId) ?? [];
	};
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let activationIds: string[] = [];
	rt.pool.runTask = async () => {
		activationIds = activeIds();
		entered.resolve();
		await release.promise;
		return { status: "done", text: "Done" };
	};
	// The second synchronous ledger write fails: the first ticket resumes, the second cannot enqueue and stays in the ledger for a retry.
	const tasks = rt.tasks;
	const originalMutate = tasks.mutateAssignedTasks.bind(tasks);
	let writes = 0;
	tasks.mutateAssignedTasks = ((mutate, options) => {
		writes += 1;
		if (writes === 2) throw new Error("simulated ledger write failure");
		return originalMutate(mutate, options);
	}) as typeof tasks.mutateAssignedTasks;
	try {
		const resumed = tasks.resumeTasks();
		expect(resumed, `only the first ticket should resume, actual ${resumed}`).toBe(1);
		expect(
			activeIds(),
			`the failed resume must not keep an empty bucket that dilutes the surviving ticket: ${JSON.stringify(activeIds())}`,
		).toEqual(["t-resume-ok"]);
		expect(
			readTaskLedger(fixture.paths).get("t-resume-fail")?.run,
			"the failed ticket must keep its ledger snapshot for the next recovery round",
		).toBeTruthy();

		const body = rt.taskPromises.get("t-resume-ok");
		expect(body, "the successfully resumed ticket must be enqueued").toBeTruthy();
		await entered.promise;
		// Inject usage while the resumed body is running: with only the successful ticket in the split, every token must land on it.
		rt.team.members.m_fix!.usage = { input: 100, output: 100, cacheRead: 800, cacheWrite: 0, total: 1_000 };
		rt.team.members.m_fix!.cost = 0.01;
		saveTeam(fixture.paths, rt.team);
		release.resolve();
		await body;
		expect(
			activationIds,
			`body activation must not rebuild the failed ticket's bucket: ${JSON.stringify(activationIds)}`,
		).toEqual(["t-resume-ok"]);
		const allIds = rt.usageTracker
			.exportSnapshot()
			.members.flatMap((entry) => [...entry.active, ...(entry.suspended ?? []), ...entry.reported].map((bucket) => bucket.taskId));
		expect(allIds.includes("t-resume-fail"), "the failed ticket must never appear in the usage tracker").toBe(false);
		const metric = readTaskMetrics(fixture.paths).find((record) => record.taskId === "t-resume-ok");
		expect(metric?.usage.total, "all injected usage must be attributed to the successfully resumed ticket").toBe(1_000);
	} finally {
		release.resolve();
		await rt.stopAndWait();
	}
});
