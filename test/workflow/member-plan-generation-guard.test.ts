/**
 * Session-generation guards for `plan` ledger writes (Wade finding 3): `updatePlan`/`updatePlanForHost` used to have no
 * `actorGeneration` parameter and `executeMemberPlan` dropped `actor.generation`, so a stale-generation `plan` RPC after a
 * same-name rehire still wrote the ledger plan and refreshed the new generation's plan status. The guard now mirrors
 * `updateTask`: a lock-free check in `updatePlanForHost` plus the authoritative re-check against the roster read inside
 * the `mutateAssignedTasks` callback.
 */

import { expect, it } from "vitest";
import { loadTeam, saveTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { buildTeam, freshGitProject, runtimeInternals, seedLedger, stubPool } from "./_ledger-fixture.ts";

/** Replace the member with the next generation on disk (same name/codename, exactly like a re-hire does). */
function rehireOnDisk(paths: Parameters<typeof loadTeam>[0], name: string): void {
	const team = loadTeam(paths);
	const member = team.members[name];
	if (!member) throw new Error(`precondition: ${name} must be on the roster`);
	member.generation = (member.generation ?? 1) + 1;
	saveTeam(paths, team);
}

/** Run `onWrite` once, right before the first ledger write of the runtime hands control to the real store. */
function interposeFirstLedgerWrite(runtime: ReturnType<typeof runtimeInternals>, onWrite: () => void): void {
	const store = runtime.taskStore;
	const original = store.mutate.bind(store);
	let armed = true;
	store.mutate = ((mutate, options) => {
		if (armed) {
			armed = false;
			onWrite();
		}
		return original(mutate, options);
	}) as typeof store.mutate;
}

const PLAN_STEPS = [
	{ title: "step a", status: "pending" as const },
	{ title: "step b", status: "pending" as const },
];

it("plan RPC: a same-name rehire inside the ledger lock refuses the plan write of the previous generation", async () => {
	const fixture = freshGitProject("gen-plan-rpc");
	buildTeam(fixture);
	seedLedger(fixture.paths, [
		{ taskId: "t-plan", target: "w1", assigner: "m_fix", assignerDepartment: "Fix section", state: "active", text: "active goal" },
	]);
	const rt = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-gen-plan-rpc", deliverToBoss: () => {} }));
	stubPool(rt);
	rt.tasks.reloadAssignedTasks();

	interposeFirstLedgerWrite(rt, () => rehireOnDisk(fixture.paths, "w1"));
	const reply = await rt.handleMemberRpc("w1", {
		kind: "plan",
		generation: 1,
		taskId: "t-plan",
		steps: PLAN_STEPS,
		updatedAt: Date.now(),
	});

	expect(reply.ok, `a stale generation must not write a plan: ${JSON.stringify(reply)}`).toBe(false);
	expect(reply.text).toMatch(/previous generation/);
	expect(readTaskLedger(fixture.paths).get("t-plan")?.plan, "the refused plan must leave the ledger plan untouched").toBeUndefined();
	rt.tasks.reloadAssignedTasks();
	expect(rt.assignedTasksOf("w1")[0]?.plan, "the refused plan must not surface in the member's task list").toBeUndefined();
});

it("updatePlan: a rehire already on disk is refused by the lock-free generation check", () => {
	const fixture = freshGitProject("gen-plan-lockfree");
	buildTeam(fixture);
	seedLedger(fixture.paths, [
		{ taskId: "t-plan", target: "w1", assigner: "m_fix", assignerDepartment: "Fix section", state: "active", text: "active goal" },
	]);
	const rt = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-gen-plan-lockfree", deliverToBoss: () => {} }));
	stubPool(rt);
	rt.tasks.reloadAssignedTasks();

	rehireOnDisk(fixture.paths, "w1");
	const result = rt.updatePlan("w1", { taskId: "t-plan", steps: PLAN_STEPS, updatedAt: Date.now() }, 1);

	expect(result.ok, `a stale generation must not rewrite the plan: ${JSON.stringify(result)}`).toBe(false);
	expect(result.ok === false && result.message).toMatch(/previous generation/);
	expect(readTaskLedger(fixture.paths).get("t-plan")?.plan, "the refused plan must leave the ledger untouched").toBeUndefined();
});

it("plan RPC: the rehired generation still writes its plan normally", async () => {
	const fixture = freshGitProject("gen-plan-current");
	buildTeam(fixture);
	seedLedger(fixture.paths, [
		{ taskId: "t-plan", target: "w1", assigner: "m_fix", assignerDepartment: "Fix section", state: "active", text: "active goal" },
	]);
	rehireOnDisk(fixture.paths, "w1");
	const rt = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-gen-plan-current", deliverToBoss: () => {} }));
	stubPool(rt);
	rt.tasks.reloadAssignedTasks();

	const reply = await rt.handleMemberRpc("w1", {
		kind: "plan",
		generation: 2,
		taskId: "t-plan",
		steps: PLAN_STEPS,
		updatedAt: Date.now(),
	});

	expect(reply.ok, `the live generation must still write its plan: ${JSON.stringify(reply)}`).toBe(true);
	expect(readTaskLedger(fixture.paths).get("t-plan")?.plan?.steps.map((step) => step.title)).toEqual(["step a", "step b"]);
});
