/**
 * Regression (Xander audit X2): a workflow step whose row is auto-closed before the workflow engine is notified
 * must not leave a running ghost node after restart.
 *
 * `settleTaskOutcomeForHost` deletes the step row from `tasks.json` (and appends its history) inside the ledger
 * mutation and only then calls `onWorkflowTaskFailed`. A crash/lock-busy in that window left the workflow `running`
 * with a node bound to a `taskId` that no ledger row, pending job, or history-backed recovery ever resolved:
 * `update_wf` had no task to amend and `finish_wf(done)` refused the still-running workflow. Startup reconciliation
 * now resolves the node from task history or marks it blocked with a clear reason so the workflow can be reworked or
 * finished.
 */

import { expect, it, vi } from "vitest";
import { ProjectBusyError } from "../../src/project/lock.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import type { GraphNodeRecord, GraphWorkflowRecord } from "../../src/workflow/graph-model.ts";
import { mutateWorkflowLedger, readWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { appendTaskHistory, readTaskHistory } from "../../src/workflow/task-history.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import { runtimeInternals, stubPool } from "./_ledger-fixture.ts";

async function waitFor(predicate: () => boolean, timeoutMs = 5_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`Timed out waiting for: ${label}`);
}

function makeRuntime(dir: string, sessionId: string) {
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: dir,
			sessionId,
			deliverToBoss: () => {},
			onWarning: () => {},
		}),
	);
	stubPool(rt);
	return rt;
}

function onlyNode(wf: GraphWorkflowRecord): GraphNodeRecord {
	const nodes = Object.values(wf.nodes);
	expect(nodes.length, "fixture workflow must have exactly one node").toBe(1);
	return nodes[0]!;
}

function seedGhostWorkflow(paths: ReturnType<typeof freshProject>["paths"], taskId: string): void {
	const now = Date.now();
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		ledger.workflows["wf-ghost-seed"] = {
			version: 3,
			id: "wf-ghost-seed",
			owner: "boss",
			ownerDepartment: "",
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
					goal: "Do the ghost step",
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

it("restart reconciles a running ghost node after onWorkflowTaskFailed crashed, and the workflow can be finished", async () => {
	const fixture = freshProject("ghost-task-recovery-crash");
	hireMembers(fixture.team, fixture.paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(fixture.paths, fixture.team);

	const rt = makeRuntime(fixture.dir, "sess-ghost-crash");
	try {
		rt.start();
		const internals = rt;
		rt.pool.runTask = async () => {
			// The simulated crash throws out of the task promise; swallow that rejection so the test runs cleanly.
			for (const promise of internals.taskPromises.values()) void promise.catch(() => {});
			return { status: "done", text: "step turn ended without deliver" };
		};
		const failSpy = vi.spyOn(rt, "onWorkflowTaskFailed").mockImplementation(() => {
			throw new Error("simulated crash before workflow notification");
		});
		const created = await rt.createWf("boss", { target: "w1", goal: "Do the ghost step" });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;

		await waitFor(() => failSpy.mock.calls.length > 0, 5_000, "onWorkflowTaskFailed crash");
		const ghostTaskId = (failSpy.mock.calls[0]![0] as { taskId: string }).taskId;
		await waitFor(() => !readTaskLedger(fixture.paths).has(ghostTaskId), 5_000, "step row auto-close commit");

		// Precondition: the exact crash window: row gone + history appended, workflow still running with a ghost node.
		const before = readWorkflowLedger(fixture.paths).workflows[wfId]!;
		expect(before.status).toBe("running");
		const ghostNode = Object.values(before.nodes).find((n) => n.taskId === ghostTaskId);
		expect(ghostNode?.state, "precondition: the node is still running on the vanished task").toBe("running");
		expect(
			readTaskHistory(fixture.paths).some((h) => h.taskId === ghostTaskId && h.outcome === "cancelled"),
			"precondition: the auto-closed step history was already appended",
		).toBe(true);
	} finally {
		rt.stop();
	}

	const rt2 = makeRuntime(fixture.dir, "sess-ghost-crash");
	try {
		rt2.start();
		rt2.resumeTasks();
		await waitFor(
			() => readWorkflowLedger(fixture.paths).workflows[wfIdOf(fixture.paths)]?.status === "blocked",
			5_000,
			"workflow blocked after reconciliation",
		);
		const wfId = wfIdOf(fixture.paths);
		const wf = readWorkflowLedger(fixture.paths).workflows[wfId]!;
		const node = onlyNode(wf);
		expect(node.state, "no running ghost node may remain").toBe("blocked");
		expect(node.blockReason).toContain("Startup reconciliation");
		expect(readTaskLedger(fixture.paths).size, "no ghost task row may be left in the ledger").toBe(0);
		expect(rt2.pending.size, "no ghost task may be left pending").toBe(0);

		const finished = await rt2.finishWf("boss", { wfId, outcome: "done" });
		expect(finished.ok, `blocked workflow must be finishable: ${finished.message}`).toBe(true);
		expect(readWorkflowHistory(fixture.paths).some((h) => h.id === wfId && h.status === "completed")).toBe(true);
	} finally {
		rt2.stop();
	}
});

/** The workflow id created in the first phase (there is exactly one live workflow row). */
function wfIdOf(paths: ReturnType<typeof freshProject>["paths"]): string {
	const ids = Object.keys(readWorkflowLedger(paths).workflows);
	expect(ids.length, "expected one live workflow").toBe(1);
	return ids[0]!;
}

it("startup reconciliation completes a ghost node whose task history already closed as done", async () => {
	const fixture = freshProject("ghost-task-recovery-done");
	hireMembers(fixture.team, fixture.paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(fixture.paths, fixture.team);
	const taskId = "t-ghost-done";
	seedGhostWorkflow(fixture.paths, taskId);
	const now = Date.now();
	appendTaskHistory(fixture.paths, {
		version: 1,
		taskId,
		assigner: "boss",
		assignerLabel: "boss",
		target: "w1",
		targetLabel: "Ada",
		targetRole: "worker",
		department: "",
		text: "Do the ghost step",
		outcome: "done",
		createdAt: now - 1_000,
		finishedAt: now,
		durationMs: 1_000,
		closedBy: "w1",
		closedByLabel: "Ada",
		summary: "step delivered",
	});

	const rt = makeRuntime(fixture.dir, "sess-ghost-done");
	try {
		rt.start();
		rt.resumeTasks();
		await waitFor(
			() => readWorkflowHistory(fixture.paths).some((h) => h.id === "wf-ghost-seed"),
			5_000,
			"workflow archived as completed",
		);
		expect(readWorkflowLedger(fixture.paths).workflows["wf-ghost-seed"], "workflow must not stay running").toBeUndefined();
		const archived = readWorkflowHistory(fixture.paths).find((h) => h.id === "wf-ghost-seed");
		expect(archived?.status).toBe("completed");
		expect(archived?.nodeSummary[0]?.state).toBe("done");
	} finally {
		rt.stop();
	}
});

it("startup reconciliation blocks a ghost node with a clear reason when neither ledger nor history knows the task", async () => {
	const fixture = freshProject("ghost-task-recovery-missing");
	hireMembers(fixture.team, fixture.paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(fixture.paths, fixture.team);
	seedGhostWorkflow(fixture.paths, "t-ghost-missing");

	const rt = makeRuntime(fixture.dir, "sess-ghost-missing");
	try {
		rt.start();
		rt.resumeTasks();
		await waitFor(
			() => readWorkflowLedger(fixture.paths).workflows["wf-ghost-seed"]?.status === "blocked",
			5_000,
			"workflow blocked",
		);
		const node = onlyNode(readWorkflowLedger(fixture.paths).workflows["wf-ghost-seed"]!);
		expect(node.state).toBe("blocked");
		expect(node.blockReason).toContain("Startup reconciliation");
		expect(node.blockReason).toContain("t-ghost-missing");
		expect(node.blockReason).toContain("missing from the task ledger and task history");
		// A blocked workflow stays reworkable through a new round on the same wfId.
		const rework = await rt.createWf("boss", {
			wfId: "wf-ghost-seed",
			nodes: { step: { target: "w1", goal: "Retry the ghost step" } },
		});
		expect(rework.ok, `blocked workflow must accept a rework round: ${rework.message}`).toBe(true);
	} finally {
		rt.stop();
	}
});

it("startup reconciliation hydrates deliverableVerdict/output from task history for verdict-gated ghost nodes", async () => {
	const fixture = freshProject("ghost-task-recovery-verdict");
	hireMembers(fixture.team, fixture.paths, [
		{ name: "r1", codename: "Cora", role: "reviewer", department: "" },
		{ name: "w1", codename: "Ada", role: "worker", department: "" },
	]);
	saveTeam(fixture.paths, fixture.team);
	const now = Date.now();
	const reviewTaskId = "t-ghost-review-pass";
	mutateWorkflowLedger(fixture.paths, (ledger, markDirty) => {
		ledger.workflows["wf-ghost-verdict"] = {
			version: 3,
			id: "wf-ghost-verdict",
			owner: "boss",
			ownerDepartment: "",
			round: 1,
			reworkCount: 0,
			contributors: [],
			entryNodes: ["rev"],
			outputNodes: ["rev"],
			status: "running",
			nodes: {
				rev: {
					id: "rev",
					kind: "agent",
					state: "running",
					pipe: "summary",
					target: "r1",
					assignedMember: "r1",
					taskId: reviewTaskId,
					readOnly: true,
					goal: "Review change",
					activations: 1,
					updatedAt: now,
				},
				fix: {
					id: "fix",
					kind: "agent",
					state: "waiting",
					pipe: "summary",
					target: "w1",
					goal: "Fix if failed",
					activations: 0,
					updatedAt: now,
				},
			},
			nodeOrder: ["rev", "fix"],
			edges: [{ id: "e1", from: "rev", to: "fix", when: "fail", max: 1, back: false }],
			edgeStates: { e1: { token: "none", runs: 0 } },
			edgeSeq: 1,
			activitySeq: 1,
			createdAt: now,
			roundStartedAt: now,
			updatedAt: now,
		};
		markDirty();
	});
	appendTaskHistory(fixture.paths, {
		version: 1,
		taskId: reviewTaskId,
		assigner: "boss",
		assignerLabel: "boss",
		target: "r1",
		targetLabel: "Cora",
		targetRole: "reviewer",
		department: "",
		text: "Review change",
		outcome: "done",
		createdAt: now - 1_000,
		finishedAt: now,
		durationMs: 1_000,
		closedBy: "r1",
		closedByLabel: "Cora",
		deliverableVerdict: "pass",
		deliverablePath: ".pi/steward/teams/default/members/reviewer-Cora-r1/deliverables/t-ghost-review-pass.v1.md",
		deliverableVersion: 1,
		summary: "All checks clean",
	});

	const rt = makeRuntime(fixture.dir, "sess-ghost-verdict");
	try {
		rt.start();
		rt.resumeTasks();
		await waitFor(
			() => readWorkflowHistory(fixture.paths).some((h) => h.id === "wf-ghost-verdict"),
			5_000,
			"verdict-gated ghost workflow completed from history",
		);
		const archived = readWorkflowHistory(fixture.paths).find((h) => h.id === "wf-ghost-verdict");
		expect(archived?.status).toBe("completed");
		expect(archived?.nodeSummary.find((n) => n.id === "rev")?.state).toBe("passed");
	} finally {
		rt.stop();
	}
});

it("startup ghost reconciliation survives a busy state lock without aborting StewardRuntime.start()", () => {
	const fixture = freshProject("ghost-task-recovery-busy");
	hireMembers(fixture.team, fixture.paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(fixture.paths, fixture.team);
	seedGhostWorkflow(fixture.paths, "t-ghost-busy");

	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-ghost-busy",
			deliverToBoss: () => {},
			onWarning: (msg) => warnings.push(msg),
		}),
	);
	stubPool(rt);
	const onEventSpy = vi.spyOn(rt.pool, "onMemberEvent");
	const originalLocks = rt.paths.locks;
	Object.defineProperty(rt.paths, "locks", {
		configurable: true,
		get() {
			throw new ProjectBusyError("state.sqlite");
		},
	});
	try {
		expect(() => rt.start()).not.toThrow();
		expect(onEventSpy).toHaveBeenCalledTimes(1);
		expect(warnings.some((w) => w.includes("ghost-node reconciliation"))).toBe(true);
	} finally {
		Object.defineProperty(rt.paths, "locks", {
			configurable: true,
			writable: true,
			value: originalLocks,
		});
		rt.stop();
	}
});
