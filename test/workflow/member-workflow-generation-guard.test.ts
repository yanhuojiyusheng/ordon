/**
 * Regression for Daphne D1: member workflow RPCs (`create_wf` / `update_wf` / `finish_wf`) must carry the member's real session
 * generation across every await into the task ledger writes. Before the fix `member-rpc` stripped `generation` and the workflow
 * engine called `updateTask` / `finishTask` / `dispatchWorkflowTask` with no generation, so `verifyActorGeneration(..., undefined)`
 * always passed and an in-flight request from a fired generation could cancel/rewrite the same-name rehired generation's workflow
 * and step tasks.
 */
import { expect, it } from "vitest";
import type { StewardPaths } from "../../src/project/paths.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { mutateWorkflowLedger, readWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { freshGitProject, runtimeInternals, seedLedger, stubPool } from "./_ledger-fixture.ts";

function seedManagerTeam(tag: string) {
	const fixture = freshGitProject(tag);
	hireMembers(fixture.team, fixture.paths, [
		{ name: "m1", codename: "Mia", role: "manager", department: "docs" },
		{ name: "w1", codename: "Wendy", role: "worker", department: "docs" },
	]);
	saveTeam(fixture.paths, fixture.team);
	return fixture;
}

/** One running write workflow owned by `m1` with a single bound step task. */
function seedRunningWorkflow(
	paths: Pick<StewardPaths, "workflows" | "locks">,
	wfId: string,
	taskId: string,
): void {
	const now = Date.now();
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		ledger.workflows[wfId] = {
			version: 3,
			id: wfId,
			owner: "m1",
			ownerDepartment: "docs",
			round: 1,
			reworkCount: 0,
			contributors: [],
			entryNodes: ["step"],
			outputNodes: ["step"],
			status: "running",
			nodes: {
				step: {
					id: "step",
					kind: "agent",
					state: "running",
					pipe: "summary",
					target: "w1",
					assignedMember: "w1",
					taskId,
					goal: "Do step",
					activations: 1,
					updatedAt: now,
				},
			},
			nodeOrder: ["step"],
			edges: [],
			edgeStates: {},
			edgeSeq: 0,
			activitySeq: 1,
			createdAt: now,
			roundStartedAt: now,
			updatedAt: now,
		};
		markDirty();
	});
}

/** Fire the manager and hire the same name back (generation 1 -> 2), exactly like a real mid-flight rehire. */
async function fireAndRehireManager(rt: StewardRuntime, name: string, codename: string, department: string): Promise<void> {
	const fired = await rt.fire([name], "boss");
	expect(fired.ok, `fire must succeed: ${fired.message}`).toBe(true);
	const hired = await rt.hire([{ name, codename, role: "manager", department }]);
	expect(hired.ok, `rehire must succeed: ${hired.message}`).toBe(true);
	rt.reload();
	expect(rt.team.members[name]?.generation, "the rehire bumps the member generation").toBe(2);
}

it("finish_wf: an in-flight fire+rehire refuses the stale cancel and keeps the gen2 workflow and step task", async () => {
	const fixture = seedManagerTeam("gen-finish-wf");
	seedRunningWorkflow(fixture.paths, "wf-gen-fin", "t-gen-fin-step");
	seedLedger(fixture.paths, [
		{
			taskId: "t-gen-fin-step",
			target: "w1",
			assigner: "m1",
			assignerDepartment: "docs",
			state: "active",
			text: "original step goal",
		},
	]);
	const rt = new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-gen-fin-wf", deliverToBoss: () => {} });
	stubPool(rt);
	runtimeInternals(rt).tasks.reloadAssignedTasks();
	try {
		const originalFinish = rt.finishTask.bind(rt);
		let rehired = false;
		rt.finishTask = async (actor, taskId, options) => {
			if (!rehired) {
				rehired = true;
				await fireAndRehireManager(rt, "m1", "Mia", "docs");
			}
			return originalFinish(actor, taskId, options);
		};

		const stale = await rt.handleMemberRpc("m1", {
			kind: "finish_wf",
			requestId: "fin-stale",
			generation: 1,
			wfId: "wf-gen-fin",
			outcome: "cancelled",
		});
		expect(stale.ok, `a stale generation must not cancel the workflow: ${stale.text}`).toBe(false);
		expect(stale.text).toMatch(/previous generation/);
		expect(readTaskLedger(fixture.paths).has("t-gen-fin-step"), "the gen2 step task row must survive").toBe(true);
		const live = readWorkflowLedger(fixture.paths).workflows["wf-gen-fin"];
		expect(live?.status, "the gen2 workflow must stay running").toBe("running");
		expect(live?.nodes.step?.state, "the gen2 node must stay running").toBe("running");

		// The same operation from the live generation still works.
		const fresh = await rt.handleMemberRpc("m1", {
			kind: "finish_wf",
			requestId: "fin-fresh",
			generation: 2,
			wfId: "wf-gen-fin",
			outcome: "cancelled",
		});
		expect(fresh.ok, `the live generation may cancel its own workflow: ${fresh.text}`).toBe(true);
		expect(readTaskLedger(fixture.paths).has("t-gen-fin-step"), "the live cancel settles the step task").toBe(false);
		expect(readWorkflowLedger(fixture.paths).workflows["wf-gen-fin"], "the cancelled workflow is archived").toBeUndefined();
		expect(readWorkflowHistory(fixture.paths).some((entry) => entry.id === "wf-gen-fin")).toBe(true);
	} finally {
		rt.stop();
	}
});

it("update_wf: an in-flight fire+rehire refuses the stale edit and leaves the gen2 task and node untouched", async () => {
	const fixture = seedManagerTeam("gen-update-wf");
	seedRunningWorkflow(fixture.paths, "wf-gen-upd", "t-gen-upd-step");
	seedLedger(fixture.paths, [
		{
			taskId: "t-gen-upd-step",
			target: "w1",
			assigner: "m1",
			assignerDepartment: "docs",
			state: "active",
			text: "original step goal",
		},
	]);
	const rt = new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-gen-upd-wf", deliverToBoss: () => {} });
	stubPool(rt);
	runtimeInternals(rt).tasks.reloadAssignedTasks();
	try {
		const originalUpdate = rt.updateTask.bind(rt);
		let rehired = false;
		rt.updateTask = async (actor, taskId, patch, actorGeneration) => {
			if (!rehired) {
				rehired = true;
				await fireAndRehireManager(rt, "m1", "Mia", "docs");
			}
			return originalUpdate(actor, taskId, patch, actorGeneration);
		};

		const stale = await rt.handleMemberRpc("m1", {
			kind: "update_wf",
			requestId: "upd-stale",
			generation: 1,
			wfId: "wf-gen-upd",
			goal: "rewritten by stale gen1",
		});
		expect(stale.ok, `a stale generation must not rewrite the task: ${stale.text}`).toBe(false);
		expect(stale.text).toMatch(/previous generation/);
		expect(readTaskLedger(fixture.paths).get("t-gen-upd-step")?.text, "the stale edit leaves the task text untouched").toBe(
			"original step goal",
		);
		expect(readWorkflowLedger(fixture.paths).workflows["wf-gen-upd"]?.nodes.step?.goal, "the stale edit leaves the node untouched").toBe(
			"Do step",
		);

		// The same operation from the live generation still works.
		const fresh = await rt.handleMemberRpc("m1", {
			kind: "update_wf",
			requestId: "upd-fresh",
			generation: 2,
			wfId: "wf-gen-upd",
			goal: "updated by gen2",
		});
		expect(fresh.ok, `the live generation may update its own node: ${fresh.text}`).toBe(true);
		expect(readTaskLedger(fixture.paths).get("t-gen-upd-step")?.text).toContain("updated by gen2");
		expect(readWorkflowLedger(fixture.paths).workflows["wf-gen-upd"]?.nodes.step?.goal).toBe("updated by gen2");
	} finally {
		rt.stop();
	}
});

it("create_wf: a live member RPC keeps its generation through dispatch while a stale generation creates nothing", async () => {
	const fixture = seedManagerTeam("gen-create-wf");
	const rt = new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-gen-create-wf", deliverToBoss: () => {} });
	stubPool(rt);
	runtimeInternals(rt).tasks.reloadAssignedTasks();
	let releaseWork!: () => void;
	const hold = new Promise<void>((resolve) => {
		releaseWork = resolve;
	});
	rt.pool.runTask = async () => {
		await hold;
		return { status: "done", text: "ok" };
	};
	try {
		const created = await rt.handleMemberRpc("m1", {
			kind: "create_wf",
			requestId: "create-live",
			generation: 1,
			nodes: { step: { target: "w1", goal: "same-generation goal" } },
		});
		expect(created.ok, `the live generation may create a workflow: ${created.text}`).toBe(true);
		const wfId = (created.details as { wfId?: string }).wfId;
		expect(wfId, "create_wf returns the new workflow id").toBeTruthy();
		expect(readWorkflowLedger(fixture.paths).workflows[wfId!]?.status).toBe("running");

		await fireAndRehireManager(rt, "m1", "Mia", "docs");
		const stale = await rt.createWf(
			"m1",
			{ nodes: { step: { target: "w1", goal: "stale goal" } } },
			{ actorGeneration: 1 },
		);
		expect(stale.ok, `a stale generation must not create a workflow: ${stale.message}`).toBe(false);
		expect(stale.message).toMatch(/previous generation/);
		expect(Object.keys(readWorkflowLedger(fixture.paths).workflows), "the stale create adds no ledger row").toEqual([wfId]);
	} finally {
		releaseWork();
		await rt.settlePending(5_000).catch(() => {});
		rt.stop();
	}
});
