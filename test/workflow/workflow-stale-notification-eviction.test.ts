import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import {
	isNotificationStillValid,
	pruneQueuedNotification,
	type NotificationTaskStateView,
	type NotificationWorkflowStateView,
	type QueuedFollowUp,
} from "../../src/workflow/followup-batch.ts";
import type { GraphWorkflowRecord } from "../../src/workflow/graph-model.ts";
import { mutateWorkflowLedger, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { push as pushHandover, readHandover } from "../../src/workflow/handover.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { TaskStore } from "../../src/workflow/task-store.ts";
import * as wt from "../../src/workflow/worktree.ts";
import { freshRepo, trackRuntime } from "./_worktree-fixture.ts";

function setupRuntime(dir: string) {
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", role: "worker", department: "" },
		{ name: "r1", role: "reviewer", department: "" },
		{ name: "m1", role: "manager", department: "eng" },
		{ name: "w2", role: "worker", department: "eng" },
	]);
	saveTeam(paths, team);
	const delivered: Array<{ text: string; mode?: string }> = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		deliverToBoss: (text, mode) => {
			delivered.push({ text, mode });
			return true;
		},
	});
	trackRuntime(runtime);
	return { runtime, paths, delivered };
}

function seedRunningWriteStep(
	dir: string,
	runtime: StewardRuntime,
	opts: { wfId: string; taskId: string; member?: string; readOnly?: boolean },
): void {
	const memberName = opts.member ?? "w1";
	const member = runtime.reload().members[memberName]!;
	const now = Date.now();
	const wtRec = opts.readOnly ? undefined : wt.createWorktree({ root: dir, taskId: opts.wfId, assigner: "boss" });
	if (wtRec) {
		writeFileSync(join(wtRec.path, `${opts.wfId}.txt`), `work for ${opts.wfId}\n`, "utf8");
	}
	const wf: GraphWorkflowRecord = {
		version: 3,
		id: opts.wfId,
		owner: "boss",
		ownerDepartment: "",
		round: 1,
		reworkCount: 0,
		...(wtRec ? { worktreeId: opts.wfId } : {}),
		contributors: opts.readOnly ? [] : [memberName],
		entryNodes: ["step"],
		outputNodes: ["step"],
		isSingleShortcut: true,
		status: "running",
		nodes: {
			step: {
				id: "step",
				kind: "agent",
				target: memberName,
				assignedMember: memberName,
				taskId: opts.taskId,
				pipe: "summary",
				...(opts.readOnly ? { readOnly: true } : {}),
				state: "running",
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
	mutateWorkflowLedger(runtime.paths, (ledger, markDirty) => {
		ledger.workflows[opts.wfId] = wf;
		markDirty();
	});
	const store = new TaskStore(runtime.paths);
	store.mutate((tasks, markDirty) => {
		tasks.set(opts.taskId, {
			taskId: opts.taskId,
			target: memberName,
			generation: member.generation ?? 1,
			assigner: "boss",
			assignerLabel: "boss",
			reportPath: join(runtime.paths.members, memberName, `${opts.taskId}.md`),
			state: "active",
			text: `execute ${opts.wfId}`,
			workflowId: opts.wfId,
			workflowNodeId: "step",
			workflowNodeKind: "work",
			...(opts.readOnly ? { readOnly: true } : { worktreeId: opts.wfId }),
			createdAt: now,
		});
		markDirty();
	});
}

describe("workflow stale notification eviction", () => {
	it("validates workflow_ready, workflow_blocked, and workflow_terminal guards and prunes mergedItems surgically", () => {
		const emptyTasks = new Map<string, NotificationTaskStateView>();
		const workflows = new Map<string, NotificationWorkflowStateView>([
			["wf-ready-r1", { status: "awaiting_settlement", round: 1, activitySeq: 3 }],
			["wf-reworked-r2", { status: "running", round: 2, activitySeq: 5 }],
			["wf-blocked-r1", { status: "blocked", round: 1, activitySeq: 2 }],
		]);

		// workflow_ready: valid only while awaiting_settlement at the same round
		expect(
			isNotificationStillValid(
				{ category: "workflow_ready", taskId: "wf-ready-r1", workflowId: "wf-ready-r1", workflowRound: 1, emittedAt: 1 },
				emptyTasks,
				{ workflows },
			),
		).toBe(true);
		// Archived/settled (missing from live map) -> stale
		expect(
			isNotificationStillValid(
				{ category: "workflow_ready", taskId: "wf-settled", workflowId: "wf-settled", workflowRound: 1, emittedAt: 1 },
				emptyTasks,
				{ workflows },
			),
		).toBe(false);
		// Reworked into round 2 -> stale
		expect(
			isNotificationStillValid(
				{ category: "workflow_ready", taskId: "wf-reworked-r2", workflowId: "wf-reworked-r2", workflowRound: 1, emittedAt: 1 },
				emptyTasks,
				{ workflows },
			),
		).toBe(false);
		// Fail-open when workflows map is omitted (unreadable ledger / legacy callers)
		expect(
			isNotificationStillValid(
				{ category: "workflow_ready", taskId: "wf-settled", workflowId: "wf-settled", workflowRound: 1, emittedAt: 1 },
				emptyTasks,
			),
		).toBe(true);

		// workflow_blocked: valid only while blocked at same round
		expect(
			isNotificationStillValid(
				{ category: "workflow_blocked", taskId: "wf-blocked-r1", workflowId: "wf-blocked-r1", workflowRound: 1, emittedAt: 1 },
				emptyTasks,
				{ workflows },
			),
		).toBe(true);
		expect(
			isNotificationStillValid(
				{ category: "workflow_blocked", taskId: "wf-settled", workflowId: "wf-settled", workflowRound: 1, emittedAt: 1 },
				emptyTasks,
				{ workflows },
			),
		).toBe(false);

		// workflow_terminal (auto-archived read-only completed / auto-cancelled) stays valid even when absent from live map!
		expect(
			isNotificationStillValid(
				{ category: "workflow_terminal", taskId: "wf-ro-done", workflowId: "wf-ro-done", workflowRound: 1, emittedAt: 1 },
				emptyTasks,
				{ workflows },
			),
		).toBe(true);

		// Surgical per-part pruning in mergedItems: drop settled wf-settled + reworked wf-reworked-r2, keep wf-ready-r1
		const merged: QueuedFollowUp = {
			text: "[WF DONE] wf-settled\n\n---\n\n[WF DONE] wf-ready-r1\n\n---\n\n[WF DONE] wf-reworked-r2",
			mergedItems: [
				{
					text: "[WF DONE] wf-settled",
					taskId: "wf-settled",
					guard: { category: "workflow_ready", taskId: "wf-settled", workflowId: "wf-settled", workflowRound: 1, emittedAt: 1 },
				},
				{
					text: "[WF DONE] wf-ready-r1",
					taskId: "wf-ready-r1",
					guard: { category: "workflow_ready", taskId: "wf-ready-r1", workflowId: "wf-ready-r1", workflowRound: 1, emittedAt: 1 },
				},
				{
					text: "[WF DONE] wf-reworked-r2",
					taskId: "wf-reworked-r2",
					guard: { category: "workflow_ready", taskId: "wf-reworked-r2", workflowId: "wf-reworked-r2", workflowRound: 1, emittedAt: 1 },
				},
			],
		};
		const pruned = pruneQueuedNotification(merged, emptyTasks, undefined, { workflows });
		expect(pruned.keep?.text).toBe("[WF DONE] wf-ready-r1");
		expect(pruned.dropped.length).toBe(2);
	});

	it("does NOT evict on get_wf read, evicts finished workflows on finish_wf, and delivers only remaining unsettled workflows merged", async () => {
		const dir = freshRepo("wf-evict-finish");
		const { runtime, delivered } = setupRuntime(dir);
		runtime.setBossState("running");

		seedRunningWriteStep(dir, runtime, { wfId: "wf-a", taskId: "t-a" });
		seedRunningWriteStep(dir, runtime, { wfId: "wf-b", taskId: "t-b" });
		seedRunningWriteStep(dir, runtime, { wfId: "wf-c", taskId: "t-c" });

		// All 3 workers deliver while Boss is mid-turn -> queued in boss followUpBatcher with workflow_ready guards.
		for (const [wfId, taskId] of [
			["wf-a", "t-a"],
			["wf-b", "t-b"],
			["wf-c", "t-c"],
		] as const) {
			const res = await runtime.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: `del-${wfId}`,
				generation: 1,
				taskId,
				fields: { summary: `finished ${wfId}` },
				body: `body for ${wfId}`,
			});
			expect(res.ok, res.text).toBe(true);
		}
		// Let async executeEffects enqueue all 3 [WF DONE] cards into Boss's followUpBatcher before finish_wf runs.
		await new Promise((resolve) => setTimeout(resolve, 25));
		expect(delivered.length).toBe(0);

		// Reading get_wf({ section: "ready" }) MUST NOT suppress any queued notifications!
		const readyView = runtime.getWfText("boss", { section: "ready" });
		expect(readyView).toContain("wf-a");
		expect(readyView).toContain("wf-b");
		expect(readyView).toContain("wf-c");

		// Boss settles wf-a (merge) and cancels wf-b via batch finish_wf, leaving wf-c awaiting_settlement.
		const settled = await runtime.finishWf("boss", {
			items: [
				{ wfId: "wf-a", outcome: "done", merge: true },
				{ wfId: "wf-b", outcome: "cancelled", summary: "no longer needed" },
			],
		});
		expect(settled.ok, settled.message).toBe(true);
		expect(existsSync(join(dir, "wf-a.txt"))).toBe(true);

		// Turn settles -> flushFollowUps("boss") delivers ONLY wf-c (wf-a & wf-b were evicted!).
		const flushed = runtime.flushFollowUps("boss");
		expect(flushed).toBe(true);
		expect(delivered.length).toBe(1);
		expect(delivered[0]!.text).toContain("wf-c");
		expect(delivered[0]!.text).not.toContain("wf-a");
		expect(delivered[0]!.text).not.toContain("wf-b");
	});

	it("cancels all queued [WF DONE] wake-ups completely when Boss finishes every completed workflow, and preserves read-only auto-completed [WF DONE]", async () => {
		const dir = freshRepo("wf-evict-all-and-ro");
		const { runtime, delivered } = setupRuntime(dir);
		runtime.setBossState("running");

		// 1) Two write workflows finish, then Boss settles both before turn ends -> 0 wake-ups!
		seedRunningWriteStep(dir, runtime, { wfId: "wf-1", taskId: "t-1" });
		seedRunningWriteStep(dir, runtime, { wfId: "wf-2", taskId: "t-2" });
		for (const taskId of ["t-1", "t-2"]) {
			const res = await runtime.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: `del-${taskId}`,
				generation: 1,
				taskId,
				fields: { summary: `done ${taskId}` },
				body: `body ${taskId}`,
			});
			expect(res.ok, res.text).toBe(true);
		}
		await new Promise((resolve) => setTimeout(resolve, 25));
		const batchFinish = await runtime.finishWf("boss", {
			items: [
				{ wfId: "wf-1", outcome: "done", merge: true },
				{ wfId: "wf-2", outcome: "done", merge: true },
			],
		});
		expect(batchFinish.ok, batchFinish.message).toBe(true);
		expect(runtime.flushFollowUps("boss")).toBe(false);
		expect(runtime.flushSteers("boss")).toBe(false);
		expect(delivered.length).toBe(0);

		// 2) Pure read-only workflow auto-completes and archives immediately -> MUST still deliver its [WF DONE]!
		seedRunningWriteStep(dir, runtime, { wfId: "wf-ro", taskId: "t-ro", member: "r1", readOnly: true });
		const roDeliver = await runtime.handleMemberRpc("r1", {
			kind: "deliver",
			requestId: "del-ro",
			generation: 1,
			taskId: "t-ro",
			fields: { summary: "audit passed", verdict: "pass" },
			body: "all clear",
		});
		expect(roDeliver.ok, roDeliver.text).toBe(true);
		// Let async executeEffects (finishArchivedWorkflowCloseout -> notifyWorkflowOwner) settle.
		await new Promise((resolve) => setTimeout(resolve, 25));
		// Confirm wf-ro is already archived (not in live workflows.json).
		expect(readWorkflowLedger(runtime.paths).workflows["wf-ro"]).toBeUndefined();
		// Flush MUST deliver the read-only completion card (workflow_terminal is never swallowed).
		expect(runtime.flushFollowUps("boss")).toBe(true);
		expect(delivered.length).toBe(1);
		expect(delivered[0]!.text).toContain("wf-ro");
	});

	it("evicts round-1 [WF DONE] on create_wf rework and drops stale workflow_ready items during manager handover replay", async () => {
		const dir = freshRepo("wf-evict-rework-handover");
		const { runtime, paths, delivered } = setupRuntime(dir);
		runtime.setBossState("running");

		// 1) Round-1 write workflow finishes -> [WF DONE] sits in followUpBatcher -> Boss starts round-2 rework -> round-1 notice evicted!
		seedRunningWriteStep(dir, runtime, { wfId: "wf-rw", taskId: "t-rw-1" });
		const del1 = await runtime.handleMemberRpc("w1", {
			kind: "deliver",
			requestId: "del-rw-1",
			generation: 1,
			taskId: "t-rw-1",
			fields: { summary: "round 1 done" },
			body: "round 1 body",
		});
		expect(del1.ok, del1.text).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 25));

		// Stub pool dispatch so createWf rework starts round 2 cleanly without spawning a real subprocess.
		runtime.pool.setContext = async () => {};
		runtime.pool.setMemberDir = async () => {};
		runtime.pool.runTask = async () => ({ status: "done", text: "ok" });
		const rework = await runtime.createWf("boss", {
			wfId: "wf-rw",
			target: "w1",
			goal: "Address round-2 adjustments",
		});
		expect(rework.ok, rework.message).toBe(true);
		// Round-1 [WF DONE] must be evicted immediately and never wake Boss.
		expect(runtime.flushFollowUps("boss")).toBe(false);
		expect(delivered.length).toBe(0);

		// 2) Stale workflow_ready item parked in manager handover book is skipped & acknowledged once workflow is already archived.
		const inserts: string[] = [];
		runtime.pool.insert = async (_member, text) => {
			inserts.push(text);
			return "";
		};
		mkdirSync(paths.root, { recursive: true });
		pushHandover(paths, "eng", {
			kind: "receipt",
			from: "steward",
			to: "m1",
			taskId: "wf-already-archived",
			text: "[WF DONE] wf-already-archived",
			guard: {
				category: "workflow_ready",
				taskId: "wf-already-archived",
				workflowId: "wf-already-archived",
				workflowRound: 1,
				emittedAt: Date.now(),
			},
		});
		expect(readHandover(paths, "eng").length).toBe(1);
		const rosterAccess = runtime as unknown as { roster: { deliverHandover(dept: string): Promise<number> } };
		const sentCount = await rosterAccess.roster.deliverHandover("eng");
		expect(sentCount).toBe(0);
		expect(inserts).toEqual([]);
		expect(readHandover(paths, "eng").length).toBe(0);
	});

	it("evicts finished workflows even after >=5 completions promote into steerBatcher and merges only surviving workflows", async () => {
		const dir = freshRepo("wf-evict-steer-merge");
		const { runtime, delivered } = setupRuntime(dir);
		runtime.setBossState("running");

		const ids = ["wf-s1", "wf-s2", "wf-s3", "wf-s4", "wf-s5"] as const;
		for (const wfId of ids) {
			seedRunningWriteStep(dir, runtime, { wfId, taskId: `t-${wfId}` });
		}
		for (const wfId of ids) {
			const res = await runtime.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: `del-${wfId}`,
				generation: 1,
				taskId: `t-${wfId}`,
				fields: { summary: `done ${wfId}` },
				body: `body ${wfId}`,
			});
			expect(res.ok, res.text).toBe(true);
		}
		await new Promise((resolve) => setTimeout(resolve, 35));
		// All 5 reached FOLLOWUP_STEER_THRESHOLD and now sit in steerBatcher awaiting turn_end.
		expect(delivered.length).toBe(0);

		// Boss finishes wf-s1, wf-s2, wf-s3 before turn_end -> leaves only wf-s4 and wf-s5 merged in one message.
		const partial = await runtime.finishWf("boss", {
			items: [
				{ wfId: "wf-s1", outcome: "done", merge: true },
				{ wfId: "wf-s2", outcome: "done", merge: true },
				{ wfId: "wf-s3", outcome: "cancelled", summary: "superseded" },
			],
		});
		expect(partial.ok, partial.message).toBe(true);

		expect(runtime.flushSteers("boss")).toBe(true);
		expect(delivered.length).toBe(1);
		expect(delivered[0]!.text).toContain("wf-s4");
		expect(delivered[0]!.text).toContain("wf-s5");
		expect(delivered[0]!.text).not.toContain("wf-s1");
		expect(delivered[0]!.text).not.toContain("wf-s2");
		expect(delivered[0]!.text).not.toContain("wf-s3");
	});
});
