import { expect, it } from "vitest";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskHistory } from "../../src/workflow/task-history.ts";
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

it("pending_review tasks keep their archived plan immutable across every plan-update source", async () => {
	const fixture = freshGitProject("plan-pending-immutable");
	buildTeam(fixture);
	const rt = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, deliverToBoss: () => {} }));
	stubPool(rt);

	const archivedPlan = {
		steps: [
			{ title: "audit the source", status: "done" as const },
			{ title: "submit the deliverable", status: "done" as const },
		],
		updatedAt: 1_700_000_000_000,
		revision: 3,
	};
	const lastProgressAt = 1_700_000_000_111;
	const activePlan = {
		steps: [
			{ title: "one", status: "in_progress" as const },
			{ title: "two", status: "pending" as const },
		],
		updatedAt: 1_699_999_999_000,
		revision: 1,
	};
	seedLedger(fixture.paths, [
		{
			taskId: "t-pending",
			target: "w1",
			assigner: "m_fix",
			assignerLabel: "Lao Zhou",
			state: "pending_review",
			text: "delivered task",
			title: "Delivered task",
			stateRevision: 5,
			plan: archivedPlan,
			lastProgressAt,
		},
		{
			taskId: "t-pending-only",
			target: "w2",
			assigner: "m_fix",
			assignerLabel: "Lao Zhou",
			state: "pending_review",
			text: "delivered task for w2",
			title: "Delivered task w2",
			stateRevision: 6,
			plan: archivedPlan,
			lastProgressAt,
		},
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
	const ledgerBefore = ledgerBytes(fixture.paths);
	const replies: string[] = [];
	rt.delivery.replyToManager = async (_actor, text) => {
		replies.push(text);
	};

	// 1) Runtime host path: partial rewrite, clear, and advance against a pending_review task are all refused gently.
	const rejected: unknown[] = [
		{ taskId: "t-pending", steps: [{ title: "rewrite a", status: "in_progress" }, { title: "rewrite b", status: "pending" }] },
		{ taskId: "t-pending", steps: [] },
		{ taskId: "t-pending", advance: true },
		{ taskId: "t-pending", note: "late note", steps: [{ title: "rewrite c", status: "pending" }, { title: "rewrite d", status: "pending" }] },
	];
	for (const payload of rejected) {
		const result = rt.updatePlan("w1", payload);
		expect(result.ok, `a pending_review plan update must not error: ${JSON.stringify(payload)}`).toBe(true);
		expect(result.message, "the gentle receipt keeps the archived wording").toBe(ARCHIVED);
	}
	// 2) Without taskId, a member whose only ticket is pending_review also gets the archived receipt.
	const implicit = rt.updatePlan("w2", { steps: [{ title: "rewrite e", status: "in_progress" }, { title: "rewrite f", status: "pending" }] });
	expect(implicit.ok).toBe(true);
	expect(implicit.message).toBe(ARCHIVED);

	// 3) Member RPC path: any action (not just advance/all-done) on the pending_review task returns the archived receipt.
	rt.delivery.handleMemberPlan(
		{ name: "w1", generation: 1 },
		{
			kind: "plan",
			requestId: "r-plan-1",
			generation: 1,
			taskId: "t-pending",
			steps: [{ title: "rewrite g", status: "in_progress" }, { title: "rewrite h", status: "pending" }],
			updatedAt: 1_700_000_000_222,
		},
	);
	await Promise.resolve();
	expect(replies, "the archived receipt must not surface as a plan sync failure").toEqual([]);

	// Nothing was written anywhere: ledger bytes, plan, revision and lastProgressAt are byte-identical.
	expect(sameBytes(ledgerBytes(fixture.paths), ledgerBefore), "refused plan updates must not touch the ledger").toBe(true);
	const pendingAfter = readTaskLedger(fixture.paths).get("t-pending");
	expect(pendingAfter?.plan).toEqual(archivedPlan);
	expect(pendingAfter?.plan?.revision).toBe(3);
	expect(pendingAfter?.lastProgressAt).toBe(lastProgressAt);
	expect(readTaskHistory(fixture.paths).some((entry) => entry.taskId === "t-pending"), "no task-history entry yet").toBe(false);

	// 4) An active task's plan update still works normally.
	const activeUpdate = rt.updatePlan("w1", {
		taskId: "t-active",
		steps: [{ title: "one", status: "done" }, { title: "two", status: "in_progress" }],
	});
	expect(activeUpdate.ok, activeUpdate.message).toBe(true);
	expect(activeUpdate.message, "an active task is not answered with the archived receipt").not.toBe(ARCHIVED);
	const activeAfter = readTaskLedger(fixture.paths).get("t-active");
	expect(activeAfter?.plan?.revision, "an active plan update still bumps the revision").toBe(2);
	expect(activeAfter?.plan?.steps.map((step) => step.status)).toEqual(["done", "in_progress"]);
	expect(activeAfter?.lastProgressAt, "an active plan update still moves lastProgressAt").not.toBe(activePlan.updatedAt);

	// 5) Settling the task archives the original delivered plan, never a rewritten one.
	const finished = await rt.finishTask("boss", "t-pending", { outcome: "done" });
	expect(finished.ok, finished.ok ? "" : finished.message).toBe(true);
	const history = readTaskHistory(fixture.paths).find((entry) => entry.taskId === "t-pending");
	expect(history?.plan?.steps.map((step) => step.title), "the archived history keeps the delivered plan").toEqual([
		"audit the source",
		"submit the deliverable",
	]);
	expect(JSON.stringify(history?.plan)).not.toContain("rewrite");
});
