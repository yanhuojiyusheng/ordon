/**
 * Crash recovery for delivered workflow step tasks: a step task row left with `reportedDone` + a live `run` in the
 * publish-before-ledger crash window must auto-close like the live path (no leftover `pending_review` ghost row),
 * record its close-out history once, and notify the workflow engine so a still-running node advances instead of
 * hanging the workflow forever.
 */

import { utimesSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import type { GraphNodeState, GraphWorkflowStatus } from "../../src/workflow/graph-model.ts";
import { mutateWorkflowLedger, readWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskHistory } from "../../src/workflow/task-history.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import { seedLedger, stubPool } from "./_ledger-fixture.ts";

const WF_ID = "wf-step-recovery";
const TASK_ID = "t-wfstep1";
const SESSION_ID = "sess-wf-recovery";

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error("Timed out waiting for condition");
}

function seedWorkflowStepFixture(tag: string, status: GraphWorkflowStatus, nodeState: GraphNodeState) {
	const fixture = freshProject(tag);
	hireMembers(fixture.team, fixture.paths, [
		{ name: "w1", codename: "Ada", role: "worker", department: "" },
	]);
	saveTeam(fixture.paths, fixture.team);
	const startedAt = Date.now() - 5_000;
	const reportPath = `${fixture.paths.tasks}.wfstep-report`;
	writeFileSync(reportPath, "step delivered", "utf8");
	const future = new Date(Date.now() + 2_000);
	utimesSync(reportPath, future, future);
	seedLedger(fixture.paths, [
		{
			taskId: TASK_ID,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			state: "active",
			text: "Do the workflow step",
			reportedDone: true,
			lastReportText: "step delivered",
			reportPath,
			deliverableVersion: 1,
			deliverablePath: reportPath,
			deliverableVerdict: "pass",
			workflowId: WF_ID,
			workflowNodeId: "step",
			workflowNodeKind: "work",
			createdAt: startedAt - 10_000,
			run: {
				sessionId: SESSION_ID,
				sender: "boss",
				generation: 1,
				acceptedAt: startedAt,
				started: { at: startedAt },
			},
		},
	]);
	const now = Date.now();
	mutateWorkflowLedger(fixture.paths, (ledger, markDirty) => {
		ledger.workflows[WF_ID] = {
			version: 3,
			id: WF_ID,
			owner: "boss",
			ownerDepartment: "",
			round: 1,
			reworkCount: 0,
			contributors: [],
			entryNodes: ["step"],
			outputNodes: ["step"],
			status,
			nodes: {
				step: {
					id: "step",
					kind: "agent",
					state: nodeState,
					pipe: "summary",
					target: "w1",
					assignedMember: "w1",
					taskId: TASK_ID,
					goal: "Do the workflow step",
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
	return { fixture, reportPath };
}

function makeRuntime(dir: string) {
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: SESSION_ID,
		deliverToBoss: () => {},
		onWarning: () => {},
	});
	stubPool(rt);
	return rt;
}

it("recovery/workflow step delivered before the hook advances a still-running node and auto-closes the row", async () => {
	const { fixture, reportPath } = seedWorkflowStepFixture("recovery-wf-step-pre-hook", "running", "running");
	const rt = makeRuntime(fixture.dir);
	try {
		expect(rt.resumeTasks()).toBe(0);
		expect(readTaskLedger(fixture.paths).get(TASK_ID), "workflow step row must be auto-closed").toBeUndefined();
		const history = readTaskHistory(fixture.paths).filter((row) => row.taskId === TASK_ID);
		expect(history.length, "workflow step auto-close history must be recorded exactly once").toBe(1);
		expect(history[0]?.outcome).toBe("done");
		expect(history[0]?.deliverableVersion).toBe(1);
		expect(history[0]?.deliverablePath).toBe(reportPath);

		// The engine was notified with the row's verdict, so the node completed and the read-only/no-worktree workflow settled.
		await waitFor(() => readWorkflowHistory(fixture.paths).some((entry) => entry.id === WF_ID));
		expect(readWorkflowLedger(fixture.paths).workflows[WF_ID], "workflow must not stay running").toBeUndefined();
		const archived = readWorkflowHistory(fixture.paths).find((entry) => entry.id === WF_ID);
		expect(archived?.status).toBe("completed");
		expect(archived?.nodeSummary[0]?.state).toBe("done");
		expect(archived?.nodeSummary[0]?.verdict).toBe("pass");
		expect(archived?.nodeSummary[0]?.outputSummary).toContain("step delivered");

		// A second recovery pass must not duplicate task history or workflow history.
		expect(rt.resumeTasks()).toBe(0);
		expect(readTaskHistory(fixture.paths).filter((row) => row.taskId === TASK_ID).length).toBe(1);
		expect(readWorkflowHistory(fixture.paths).filter((entry) => entry.id === WF_ID).length).toBe(1);
	} finally {
		rt.stop();
	}
});

it("recovery/workflow step delivered after the hook closes the row and leaves the workflow cleanly settleable", async () => {
	const { fixture } = seedWorkflowStepFixture("recovery-wf-step-post-hook", "awaiting_settlement", "done");
	const rt = makeRuntime(fixture.dir);
	try {
		expect(rt.resumeTasks()).toBe(0);
		const ledger = readTaskLedger(fixture.paths);
		expect(ledger.get(TASK_ID), "workflow step row must be auto-closed instead of left pending_review").toBeUndefined();
		expect(
			[...ledger.values()].filter((row) => row.workflowId === WF_ID),
			"no ghost workflow step row may remain for [READY]/ACCEPT",
		).toHaveLength(0);
		const history = readTaskHistory(fixture.paths).filter((row) => row.taskId === TASK_ID);
		expect(history.length, "workflow step auto-close history must be recorded exactly once").toBe(1);

		const wf = readWorkflowLedger(fixture.paths).workflows[WF_ID];
		expect(wf?.status, "the already-delivered workflow must stay awaiting_settlement").toBe("awaiting_settlement");
		expect(wf?.nodes.step?.state).toBe("done");

		const finished = await rt.finishWf("boss", { wfId: WF_ID, outcome: "done" });
		expect(finished.ok, finished.message).toBe(true);
		expect(finished.succeeded).toBe(1);
		expect(readWorkflowLedger(fixture.paths).workflows[WF_ID]).toBeUndefined();
		expect(readWorkflowHistory(fixture.paths).filter((entry) => entry.id === WF_ID)).toHaveLength(1);

		expect(rt.resumeTasks()).toBe(0);
		expect(readTaskHistory(fixture.paths).filter((row) => row.taskId === TASK_ID).length).toBe(1);
	} finally {
		rt.stop();
	}
});
