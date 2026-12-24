/**
 * Regression for Xander wave4 finding F3: a downstream workflow's external edge (`t-ext-src -> join`) whose source task finished
 * while the `onWorkflowTaskSettled` wake was lost (crash / thrown hook) stays `token: "none"` forever. `hasPendingExternal` only
 * looked at live `pending`/`assignedTasks`/running workflows, so `hasActiveWorkflowForOwner` reported the workflow inactive and
 * startup never re-evaluated the edge. The fix treats terminal-history sources as progressable and re-runs `advanceInLock` +
 * `executeEffects` for running workflows on startup/resume.
 */
import { expect, it } from "vitest";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { appendWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { appendTaskHistory, readTaskHistory } from "../../src/workflow/task-history.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { freshGitProject, runtimeInternals, seedLedger, stubPool } from "./_ledger-fixture.ts";

async function waitFor(predicate: () => boolean, timeoutMs = 8_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`Timed out waiting for ${label}`);
}

it("external edge recovery: a lost task-settlement wake is re-evaluated on startup and the downstream workflow stays active", async () => {
	const fixture = freshGitProject("ext-edge-recovery");
	hireMembers(fixture.team, fixture.paths, [
		{ name: "w1", codename: "Wendy", role: "worker", department: "" },
		{ name: "w2", codename: "Walt", role: "worker", department: "" },
	]);
	saveTeam(fixture.paths, fixture.team);
	seedLedger(fixture.paths, [
		{
			taskId: "t-ext-src",
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			state: "active",
			text: "source work",
		},
	]);

	const rt = new StewardRuntime({
		cwd: fixture.dir,
		sessionId: "sess-ext-1",
		deliverToBoss: () => {},
		onWarning: () => {},
	});
	stubPool(rt);
	runtimeInternals(rt).tasks.reloadAssignedTasks();
	let rt2: StewardRuntime | undefined;
	try {
		const created = await rt.createWf("boss", {
			nodes: { join: { target: "w2", goal: "continue after source" } },
			edges: [{ from: "t-ext-src", to: "join", when: "pass" }],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const edgeId = readWorkflowLedger(fixture.paths).workflows[wfId]!.edges[0]!.id;
		expect(readWorkflowLedger(fixture.paths).workflows[wfId]!.nodes.join?.state).toBe("waiting");
		expect(readWorkflowLedger(fixture.paths).workflows[wfId]!.edgeStates[edgeId]?.token ?? "none").toBe("none");

		// Finish the source while the workflow wake hook throws: the task row is deleted and history appended, but the edge wake is lost.
		rt.onWorkflowTaskSettled = () => {
			throw new Error("simulated workflow wake crash");
		};
		await expect(rt.finishTask("boss", "t-ext-src", { outcome: "done", summary: "accepted" })).rejects.toThrow(
			/simulated workflow wake crash/,
		);
		expect(readTaskLedger(fixture.paths).has("t-ext-src"), "the source task row was really removed").toBe(false);
		expect(readTaskHistory(fixture.paths).find((row) => row.taskId === "t-ext-src")?.outcome, "the source is terminal in history").toBe(
			"done",
		);
		const crashed = readWorkflowLedger(fixture.paths).workflows[wfId]!;
		expect(crashed.status).toBe("running");
		expect(crashed.nodes.join?.state, "the crashed wake left the downstream join waiting").toBe("waiting");
		expect(crashed.edgeStates[edgeId]?.token ?? "none", "the crashed wake left the external edge token none").toBe("none");
	} finally {
		rt.stop();
	}

	// Restart: before start/recovery, the terminal-history source must already count as progressable (the workflow is not inactive).
	rt2 = new StewardRuntime({
		cwd: fixture.dir,
		sessionId: "sess-ext-2",
		deliverToBoss: () => {},
		onWarning: () => {},
	});
	stubPool(rt2);
	rt2.tracker.hydrate();
	rt2.pool.setContext = async () => {};
	rt2.pool.setMemberDir = async () => {};
	rt2.pool.releaseMemberDir = async () => {};
	rt2.pool.abort = async () => {};
	rt2.pool.say = async () => {};
	rt2.pool.insert = async () => "";
	let releaseRun!: () => void;
	const runHeld = new Promise<void>((resolve) => {
		releaseRun = resolve;
	});
	const startedRuns: string[] = [];
	rt2.pool.runTask = async (member) => {
		startedRuns.push(member);
		await runHeld;
		return { status: "done", text: "ok" };
	};
	runtimeInternals(rt2).tasks.reloadAssignedTasks();
	const wfId = Object.keys(readWorkflowLedger(fixture.paths).workflows)[0]!;
	const edgeId = readWorkflowLedger(fixture.paths).workflows[wfId]!.edges[0]!.id;
	expect(
		rt2.hasActiveWorkflowForOwner("boss"),
		"an unresolved external edge from a terminal-history source must not be reported inactive",
	).toBe(true);
	expect(rt2.activeWorkflowIdsForOwner("boss"), "the waiting workflow stays in the active list").toContain(wfId);

	try {
		rt2.start();
		rt2.resumeTasks();
		await waitFor(
			() => readWorkflowLedger(fixture.paths).workflows[wfId]?.nodes.join?.taskId !== undefined,
			8_000,
			"recovered join dispatch",
		);
		const recovered = readWorkflowLedger(fixture.paths).workflows[wfId]!;
		expect(recovered.edgeStates[edgeId]?.token, "startup reconciliation resolves the terminal-history edge").toBe("fired");
		expect(recovered.nodes.join?.state, "the downstream node really advances").toBe("running");
		const stepTaskId = recovered.nodes.join!.taskId!;
		expect(stepTaskId.length).toBeGreaterThan(0);
		expect(rt2.hasActiveWorkflowForOwner("boss"), "the advanced workflow is reported active").toBe(true);
		expect(rt2.activeWorkflowIdsForOwner("boss")).toContain(wfId);
		await waitFor(() => startedRuns.includes("w2"), 8_000, "w2 run");

		// The advanced step can complete normally (not a permanently stuck quiescent row).
		const delivered = await rt2.handleMemberRpc("w2", {
			kind: "deliver",
			generation: 1,
			requestId: "ext-join-deliver",
			taskId: stepTaskId,
			fields: { summary: "join done" },
			body: "join done body",
			expectedVersion: 1,
		});
		expect(delivered.ok, delivered.text).toBe(true);
		await waitFor(
			() => readWorkflowLedger(fixture.paths).workflows[wfId]?.nodes.join?.state === "done",
			8_000,
			"join node done",
		);
		const settled = readWorkflowLedger(fixture.paths).workflows[wfId]!;
		expect(settled.status, "the recovered write pipeline settles cleanly (awaiting merge/acceptance or archived)").not.toBe("running");
	} finally {
		releaseRun();
		await rt2.settlePending(5_000).catch(() => {});
		rt2.stop();
	}
});

it("external edge + cross-workflow refs: task/workflow sources older than the 200-row task-history display window still resolve", async () => {
	const fixture = freshGitProject("ext-edge-old-history");
	hireMembers(fixture.team, fixture.paths, [
		{ name: "w1", codename: "Wendy", role: "worker", department: "" },
		{ name: "w2", codename: "Walt", role: "worker", department: "" },
	]);
	saveTeam(fixture.paths, fixture.team);

	// Seed >200 task-history rows with the upstream source as the OLDEST row: `readTaskHistory`'s bounded display
	// window (newest 200) no longer contains it, so external-edge / refs resolution must read the full history.
	const at = Date.now();
	appendTaskHistory(fixture.paths, {
		version: 1,
		taskId: "t-old-src",
		assigner: "boss",
		assignerLabel: "boss",
		target: "w1",
		targetLabel: "Wendy",
		department: "",
		title: "Old upstream task",
		text: "Old upstream task",
		outcome: "done",
		createdAt: at - 10_000,
		finishedAt: at - 9_000,
		durationMs: 1_000,
		closedBy: "boss",
		closedByLabel: "boss",
		summary: "old upstream summary",
	});
	for (let i = 0; i < 205; i += 1) {
		appendTaskHistory(fixture.paths, {
			version: 1,
			taskId: `t-fill-${i}`,
			assigner: "boss",
			assignerLabel: "boss",
			target: "w1",
			targetLabel: "Wendy",
			department: "",
			text: "filler",
			outcome: "done",
			createdAt: at - 8_000 + i,
			finishedAt: at - 7_000 + i,
			durationMs: 1_000,
			closedBy: "boss",
			closedByLabel: "boss",
		});
	}
	appendWorkflowHistory(fixture.paths, {
		version: 3,
		id: "wf-old-arch",
		owner: "boss",
		ownerDepartment: "",
		round: 1,
		reworkCount: 0,
		contributors: ["w1"],
		status: "completed",
		nodeCount: 1,
		edgeCount: 0,
		createdAt: at - 5_000,
		finishedAt: at - 4_000,
		nodeSummary: [{ id: "draft", kind: "agent", state: "done", assignedMember: "w1", activations: 1, outputSummary: "old archived summary" }],
		topology: {
			entryNodes: ["draft"],
			outputNodes: ["draft"],
			nodes: { draft: { target: "w1", goal: "draft" } },
			edges: [],
		},
	});

	const prompts: string[] = [];
	const rt = new StewardRuntime({
		cwd: fixture.dir,
		deliverToBoss: () => {},
		onWarning: () => {},
	});
	stubPool(rt);
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.abort = async () => {};
	rt.pool.runTask = async (_member, prompt) => {
		prompts.push(prompt);
		return await new Promise<{ status: "done"; text: string }>(() => {});
	};
	runtimeInternals(rt).tasks.reloadAssignedTasks();
	try {
		const created = await rt.createWf("boss", {
			nodes: {
				join: { target: "w2", goal: "continue after old source", refs: ["wf-old-arch/draft"] },
			},
			edges: [{ from: "t-old-src", to: "join", when: "pass" }],
		});
		expect(created.ok, created.message).toBe(true);
		const wf = readWorkflowLedger(fixture.paths).workflows[created.wfId!]!;
		const edgeId = wf.edges[0]!.id;
		expect(
			wf.edgeStates[edgeId]?.token,
			"the old terminal task source must resolve and fire the external edge at creation",
		).toBe("fired");
		await waitFor(() => prompts.length > 0, 8_000, "join dispatch prompt");
		const joinTaskId = readWorkflowLedger(fixture.paths).workflows[created.wfId!]!.nodes.join?.taskId;
		expect(joinTaskId, "the downstream node must be dispatched").toBeTruthy();
		const joinRow = readTaskLedger(fixture.paths).get(joinTaskId!);
		const dispatchedContext = [
			joinRow?.text,
			joinRow?.contract?.context,
			joinRow?.brief?.context,
			rt.memberContextOf("w2", false)?.state,
		].filter(Boolean).join("\n");
		expect(
			dispatchedContext,
			`the old upstream task summary must be piped into the downstream step:\n${dispatchedContext}`,
		).toContain("old upstream summary");
		expect(
			dispatchedContext,
			`the old archived workflow ref must still resolve:\n${dispatchedContext}`,
		).toContain("old archived summary");
	} finally {
		rt.stop();
	}
});
