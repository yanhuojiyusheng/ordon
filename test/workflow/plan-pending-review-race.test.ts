import { expect, it } from "vitest";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import {
	buildTeam,
	freshGitProject,
	ledgerBytes,
	runtimeInternals,
	sameBytes,
	seedLedger,
	stubPool,
} from "./_ledger-fixture.ts";

const ARCHIVED = "Plan already archived on deliver";

it("updatePlan rechecks pending_review inside the ledger lock when a concurrent deliver freezes the plan", async () => {
	const fixture = freshGitProject("plan-pending-race");
	buildTeam(fixture);
	const rt = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, deliverToBoss: () => {} }));
	stubPool(rt);

	const activePlan = {
		steps: [
			{ title: "one", status: "in_progress" as const },
			{ title: "two", status: "pending" as const },
		],
		updatedAt: 1_699_999_999_000,
		revision: 1,
	};
	const archivedPlan = {
		steps: [
			{ title: "audit the source", status: "done" as const },
			{ title: "submit the deliverable", status: "done" as const },
		],
		updatedAt: 1_700_000_000_000,
		revision: 3,
	};
	const archivedProgressAt = 1_700_000_000_111;
	seedLedger(fixture.paths, [
		{
			taskId: "t-active",
			target: "w1",
			assigner: "m_fix",
			assignerLabel: "Lao Zhou",
			state: "active",
			text: "active task",
			title: "Active task",
			plan: activePlan,
			lastProgressAt: activePlan.updatedAt,
		},
	]);

	// Simulate a cross-process deliver landing between the unlocked precheck and the in-lock mutation: the row is
	// replaced with pending_review + the archived plan right before the real mutation callback runs.
	const tasks = rt.tasks;
	const originalMutate = tasks.mutateAssignedTasks.bind(tasks);
	let injected = false;
	(tasks as unknown as { mutateAssignedTasks: typeof tasks.mutateAssignedTasks }).mutateAssignedTasks = ((
		mutate: Parameters<typeof tasks.mutateAssignedTasks>[0],
		options?: Parameters<typeof tasks.mutateAssignedTasks>[1],
	) => {
		if (!injected) {
			injected = true;
			originalMutate((rows) => {
				const rec = rows.get("t-active");
				if (rec) {
					rec.state = "pending_review";
					rec.plan = archivedPlan;
					rec.lastProgressAt = archivedProgressAt;
				}
			});
		}
		return originalMutate(mutate, options);
	}) as typeof tasks.mutateAssignedTasks;

	const result = rt.updatePlan("w1", {
		taskId: "t-active",
		steps: [
			{ title: "rewrite step a", status: "in_progress" },
			{ title: "rewrite step b", status: "pending" },
		],
	});
	expect(injected, "the race hook must have fired before the plan mutation").toBe(true);
	expect(result.ok, `the in-lock archived result stays gentle: ${result.message}`).toBe(true);
	if (!result.ok) throw new Error(`expected archived result, got: ${result.message}`);
	expect(result.message, "the in-lock recheck answers with the archived receipt").toBe(ARCHIVED);
	expect(result.archived, "archived flag must be set so member RPC forwards planStatus=archived").toBe(true);
	expect(result.plan?.revision, "the returned snapshot is the archived plan, not a rewrite").toBe(3);
	expect(result.plan?.steps.map((step) => step.title)).toEqual(["audit the source", "submit the deliverable"]);

	const after = readTaskLedger(fixture.paths).get("t-active");
	expect(after?.state).toBe("pending_review");
	expect(after?.plan, "the archived plan must not be overwritten").toEqual(archivedPlan);
	expect(after?.plan?.revision).toBe(3);
	expect(after?.lastProgressAt).toBe(archivedProgressAt);
	expect(JSON.stringify(after?.plan)).not.toContain("rewrite");

	// The ledger on disk must be byte-identical to the state the concurrent deliver wrote (no follow-up plan write).
	const deliveredBytes = ledgerBytes(fixture.paths);
	expect(sameBytes(deliveredBytes, ledgerBytes(fixture.paths))).toBe(true);
	const again = rt.updatePlan("w1", {
		taskId: "t-active",
		steps: [
			{ title: "rewrite step c", status: "in_progress" },
			{ title: "rewrite step d", status: "pending" },
		],
	});
	expect(again.ok).toBe(true);
	expect(again.message).toBe(ARCHIVED);
	expect(sameBytes(ledgerBytes(fixture.paths), deliveredBytes), "a later plan write on the frozen row writes nothing").toBe(true);
});

it("member RPC plan forwards planStatus=archived when updatePlan loses the in-lock pending_review race", async () => {
	const fixture = freshGitProject("plan-pending-rpc-race");
	buildTeam(fixture);
	const runtime = new StewardRuntime({ cwd: fixture.dir, deliverToBoss: () => {} });
	const rt = runtimeInternals(runtime);
	stubPool(rt);

	const archivedPlan = {
		steps: [
			{ title: "audit the source", status: "done" as const },
			{ title: "submit the deliverable", status: "done" as const },
		],
		updatedAt: 1_700_000_000_000,
		revision: 3,
	};
	seedLedger(fixture.paths, [
		{
			taskId: "t-active",
			target: "w1",
			assigner: "m_fix",
			assignerLabel: "Lao Zhou",
			state: "active",
			text: "active task",
			title: "Active task",
			plan: {
				steps: [{ title: "one", status: "in_progress" }],
				updatedAt: 1_699_999_999_000,
				revision: 1,
			},
		},
	]);

	const tasks = rt.tasks;
	const originalMutate = tasks.mutateAssignedTasks.bind(tasks);
	let injected = false;
	(tasks as unknown as { mutateAssignedTasks: typeof tasks.mutateAssignedTasks }).mutateAssignedTasks = ((
		mutate: Parameters<typeof tasks.mutateAssignedTasks>[0],
		options?: Parameters<typeof tasks.mutateAssignedTasks>[1],
	) => {
		if (!injected) {
			injected = true;
			originalMutate((rows) => {
				const rec = rows.get("t-active");
				if (rec) {
					rec.state = "pending_review";
					rec.plan = archivedPlan;
				}
			});
		}
		return originalMutate(mutate, options);
	}) as typeof tasks.mutateAssignedTasks;

	const reply = await runtime.handleMemberRpc("w1", {
		kind: "plan",
		generation: 1,
		taskId: "t-active",
		steps: [
			{ title: "rewrite step a", status: "in_progress" },
			{ title: "rewrite step b", status: "pending" },
		],
		updatedAt: Date.now(),
	});
	expect(injected).toBe(true);
	expect(reply.ok).toBe(true);
	expect(reply.text).toBe(ARCHIVED);
	expect(reply.details).toMatchObject({
		planStatus: "archived",
		taskId: "t-active",
		steps: archivedPlan.steps,
	});
});
