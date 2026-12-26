import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { DEFAULT_CONFIG } from "../../src/team/types.ts";
import { formatSettingsSummary, parseSettingCliAssignment } from "../../src/tui/settings.ts";
import {
	extractReceiptPayloadContext,
	FooterDeltaTracker,
	planCapacityFooter,
	type CapacityTaskView,
} from "../../src/workflow/capacity.ts";
import { mutateWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshTemplateRepo, trackRuntime } from "../helpers/fixture.ts";

const tmpDirs: string[] = [];
afterEach(() => {
	for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTeam(withReviewer = false) {
	const dir = mkdtempSync(join(tmpdir(), "steward-feedback-"));
	tmpDirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "chen", codename: "Chen", role: "worker", department: "" },
		{ name: "lin", codename: "Lin", role: "worker", department: "" },
		...(withReviewer ? [{ name: "yu", codename: "Yu", role: "reviewer" as const, department: "" }] : []),
	]);
	saveTeam(paths, team);
	return { dir, paths, team };
}

it("outbound feedback uses one optimal default without exposing an agentFeedback tuning knob", () => {
	expect("agentFeedback" in DEFAULT_CONFIG).toBe(false);
	expect(parseSettingCliAssignment("agentFeedback", "compact", "en").ok).toBe(false);
	const summary = formatSettingsSummary(DEFAULT_CONFIG, "/tmp/config.json");
	expect(summary).not.toContain("agentFeedback");
});

it("extractReceiptPayloadContext captures covered taskIds and inline [next] markers", () => {
	const acceptCard = [
		"[ACCEPT] t-123 · Fix usage loss (Chen · v2)",
		"  Ready to merge",
		'[next] finish_task({ taskId: "t-123", merge: true }) | rework_task',
	].join("\n");
	expect(extractReceiptPayloadContext(acceptCard)).toEqual({
		coveredTaskIds: ["t-123"],
		hasInlineNext: true,
	});

	const deliverMsg = "[deliver v1 from Chen] (task t-456)\n## Summary\nDone.";
	expect(extractReceiptPayloadContext(deliverMsg)).toEqual({
		coveredTaskIds: ["t-456"],
	});

	const stalledCard =
		"[STALLED] Member Lin (lin) may be stuck (task t-789) · 6m without activity\n\nAvailable actions:\n  get_task()";
	expect(extractReceiptPayloadContext(stalledCard)).toEqual({
		coveredTaskIds: ["t-789"],
		hasInlineNext: true,
	});
});

it("unified objective dashboard: eliminates self-echo, unnecessary [Capacity], [READY Δ]+[DECISIONS] stacking, and all soft hints", () => {
	const { team } = makeTeam(true);
	const now = 5_000_000;

	const singleAcceptTask: CapacityTaskView = {
		taskId: "t-123",
		target: "chen",
		assigner: "boss",
		state: "pending_review",
		title: "Fix usage loss",
		reportedDone: true,
		deliverableVersion: 2,
		hasWorktree: true,
		createdAt: now - 30_000,
		deliveredAt: now - 5_000,
	};

	// 1) Solo [ACCEPT] receipt with no other open tasks -> 0 bytes footer (no echo, no unnecessary [Capacity], no [Hint])
	const soloAccept = planCapacityFooter({
		owner: "boss",
		team,
		tasks: [singleAcceptTask],
		payloadContext: { coveredTaskIds: ["t-123"], hasInlineNext: true },
		now,
	});
	expect(soloAccept.footer).toBe("");

	// 2) Second uncovered task exists -> omits t-123 echo, surfaces ONLY t-124 + [Capacity], zero soft hints
	const secondAcceptTask: CapacityTaskView = {
		taskId: "t-124",
		target: "lin",
		assigner: "boss",
		state: "pending_review",
		title: "Fix lock order",
		reportedDone: true,
		deliverableVersion: 1,
		hasWorktree: true,
		createdAt: now - 40_000,
		deliveredAt: now - 10_000,
	};
	const withSibling = planCapacityFooter({
		owner: "boss",
		team,
		tasks: [singleAcceptTask, secondAcceptTask],
		payloadContext: { coveredTaskIds: ["t-123"], hasInlineNext: true },
		now,
	});
	expect(withSibling.footer).toContain("[Capacity]");
	expect(withSibling.footer).toContain("t-124");
	expect(withSibling.footer).not.toContain("t-123");
	expect(withSibling.footer).not.toContain("[Hint]");
	expect(withSibling.footer).not.toContain("[Org Hint]");
	expect(withSibling.footer).not.toContain("[Next]");

	// 3) Batched wake (mergedCount: 2) -> renders [DECISIONS], drops duplicate [READY] / [READY Δ]
	const batched = planCapacityFooter({
		owner: "boss",
		team,
		tasks: [singleAcceptTask, secondAcceptTask],
		mergedCount: 2,
		now,
	});
	expect(batched.footer).toContain("[DECISIONS]");
	expect(batched.footer).not.toContain("[READY]");
	expect(batched.footer).not.toContain("[READY Δ]");
	expect(batched.footer).not.toContain("[Hint]");

	// 4) L1 [Tail-alert] always surfaces alongside [Capacity] when an overdue accept edge fires
	const longWaitingAccept: CapacityTaskView = {
		...singleAcceptTask,
		reworkCount: 1,
		deliveredAt: now - 10 * 60_000,
	};
	const alertPlan = planCapacityFooter({
		owner: "boss",
		team,
		tasks: [longWaitingAccept],
		payloadContext: { coveredTaskIds: ["t-123"] },
		now,
	});
	expect(alertPlan.footer).toContain("[Tail-alert]");
	expect(alertPlan.footer).toContain("[Capacity]");
	expect(alertPlan.footer).not.toContain("[Hint]");

	// 5) forceFull refreshes full [Capacity] + [READY] even on identical delta wakes, still with zero soft hints
	const delta = new FooterDeltaTracker();
	const v1 = planCapacityFooter({ owner: "boss", team, tasks: [singleAcceptTask], deltaTracker: delta, now });
	v1.commit();
	const v2 = planCapacityFooter({
		owner: "boss",
		team,
		tasks: [singleAcceptTask],
		deltaTracker: delta,
		forceFull: true,
		now: now + 5_000,
	});
	expect(v2.footer).toContain("[Capacity]");
	expect(v2.footer).toContain("[READY]");
	expect(v2.footer).not.toContain("[Hint]");
	expect(v2.footer).not.toContain("[Org Hint]");
});

it("surfaces live owned workflow counts (running/blocked/ready) in [Capacity] footers and wires them from runtime-delivery", async () => {
	const { team } = makeTeam(true);
	const now = 2_000_000;

	// 1) Standalone [Capacity] includes `WF 1 running · 1 blocked · 2 ready`
	const cap = planCapacityFooter({
		owner: "boss",
		team,
		tasks: [],
		ownedWorkflows: 4,
		runningWorkflows: 1,
		blockedWorkflows: 1,
		awaitingWorkflows: 2,
		now,
	});
	expect(cap.footer).toContain("[Capacity]");
	expect(cap.footer).toContain("WF 1 running · 1 blocked · 2 ready");

	// 2) Solo [WF DONE] card suppresses redundant [Capacity] when no other workflow is running/blocked/ready
	const soloCtx = extractReceiptPayloadContext('[WF DONE] wf-1\nDone\n[next] finish_wf({ wfId: "wf-1" })');
	expect(soloCtx.coveredWorkflowIds).toEqual(["wf-1"]);
	const soloWfPlan = planCapacityFooter({
		owner: "boss",
		team,
		tasks: [],
		ownedWorkflows: 1,
		runningWorkflows: 0,
		blockedWorkflows: 0,
		awaitingWorkflows: 1,
		payloadContext: soloCtx,
		now,
	});
	expect(soloWfPlan.footer).toBe("");

	// 3) Unhandled sibling blocked/ready workflow surfaces `[Capacity] ... | WF 1 blocked · 1 ready` even when delta baseline is unchanged!
	const delta = new FooterDeltaTracker();
	const siblingBlocked = planCapacityFooter({
		owner: "boss",
		team,
		tasks: [],
		ownedWorkflows: 2,
		runningWorkflows: 0,
		blockedWorkflows: 1,
		blockedWorkflowIds: ["wf-blk"],
		awaitingWorkflows: 1,
		awaitingWorkflowIds: ["wf-1"],
		payloadContext: soloCtx,
		deltaTracker: delta,
		now,
	});
	expect(siblingBlocked.footer).toContain("[Capacity]");
	expect(siblingBlocked.footer).toContain("WF 1 blocked · 1 ready");
	siblingBlocked.commit();

	// 3b) Regression: with delta baseline already committed at identical counts (`capacityChanged === false`),
	//     receiving `[WF DONE] wf-1` MUST NOT suppress `[Capacity]` for the uncovered blocked workflow `wf-blk`!
	expect(soloCtx.coveredDoneWorkflowIds).toEqual(["wf-1"]);
	expect(soloCtx.coveredBlockedWorkflowIds).toBeUndefined();
	const doneWhileBlockedSameDelta = planCapacityFooter({
		owner: "boss",
		team,
		tasks: [],
		ownedWorkflows: 2,
		runningWorkflows: 0,
		blockedWorkflows: 1,
		blockedWorkflowIds: ["wf-blk"],
		awaitingWorkflows: 1,
		awaitingWorkflowIds: ["wf-1"],
		payloadContext: soloCtx,
		deltaTracker: delta,
		now: now + 1_000,
	});
	expect(doneWhileBlockedSameDelta.footer).toContain("[Capacity]");
	expect(doneWhileBlockedSameDelta.footer).toContain("WF 1 blocked · 1 ready");

	// Even count-only callers (without explicit `blockedWorkflowIds`) must NOT let a `[WF DONE]` card satisfy `blockedWorkflows`!
	const countOnlyDoneWhileBlocked = planCapacityFooter({
		owner: "boss",
		team,
		tasks: [],
		ownedWorkflows: 2,
		runningWorkflows: 0,
		blockedWorkflows: 1,
		awaitingWorkflows: 1,
		payloadContext: soloCtx,
		deltaTracker: delta,
		now: now + 2_000,
	});
	expect(countOnlyDoneWhileBlocked.footer).toContain("[Capacity]");
	expect(countOnlyDoneWhileBlocked.footer).toContain("WF 1 blocked · 1 ready");

	// 3c) Per-ID `[WF BLOCKED]` matching: solo covered blocked workflow stays suppressed, whereas a different or second blocked workflow stays surfaced!
	const blockedOneCtx = extractReceiptPayloadContext('[WF BLOCKED] wf-blk-1\nBlocked\n[next] update_wf({ wfId: "wf-blk-1" })');
	expect(blockedOneCtx.coveredBlockedWorkflowIds).toEqual(["wf-blk-1"]);
	expect(blockedOneCtx.coveredDoneWorkflowIds).toBeUndefined();
	const soloBlockedCovered = planCapacityFooter({
		owner: "boss",
		team,
		tasks: [],
		ownedWorkflows: 1,
		runningWorkflows: 0,
		blockedWorkflows: 1,
		blockedWorkflowIds: ["wf-blk-1"],
		awaitingWorkflows: 0,
		awaitingWorkflowIds: [],
		payloadContext: blockedOneCtx,
		now: now + 3_000,
	});
	expect(soloBlockedCovered.footer).toBe("");

	const secondBlockedUncovered = planCapacityFooter({
		owner: "boss",
		team,
		tasks: [],
		ownedWorkflows: 2,
		runningWorkflows: 0,
		blockedWorkflows: 2,
		blockedWorkflowIds: ["wf-blk-1", "wf-blk-2"],
		awaitingWorkflows: 0,
		awaitingWorkflowIds: [],
		payloadContext: blockedOneCtx,
		deltaTracker: delta,
		now: now + 4_000,
	});
	expect(secondBlockedUncovered.footer).toContain("[Capacity]");
	expect(secondBlockedUncovered.footer).toContain("WF 2 blocked");

	const mismatchedBlockedId = planCapacityFooter({
		owner: "boss",
		team,
		tasks: [],
		ownedWorkflows: 1,
		runningWorkflows: 0,
		blockedWorkflows: 1,
		blockedWorkflowIds: ["wf-blk-other"],
		awaitingWorkflows: 0,
		awaitingWorkflowIds: [],
		payloadContext: blockedOneCtx,
		deltaTracker: delta,
		now: now + 5_000,
	});
	expect(mismatchedBlockedId.footer).toContain("[Capacity]");
	expect(mismatchedBlockedId.footer).toContain("WF 1 blocked");

	// 4) Runtime delivery `buildCapacityInput()` automatically wires owned running/blocked/ready workflows from workflows.json!
	const dir = freshTemplateRepo("steward-cap-wf-live-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const liveTeam = loadTeam(paths);
	hireMembers(liveTeam, paths, [
		{ name: "w1", codename: "Ada", role: "worker", department: "" },
		{ name: "w2", codename: "Bo", role: "worker", department: "" },
	]);
	saveTeam(paths, liveTeam);
	const rt = new StewardRuntime({
		cwd: dir,
		deliverToBoss: () => true,
		idleCoalesceMs: 0,
		useConfigNotifyCoalesce: false,
	});
	trackRuntime(rt);
	rt.start();
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		const mk = (id: string, status: "running" | "blocked" | "awaiting_settlement") => ({
			version: 3 as const,
			id,
			owner: "boss",
			ownerDepartment: "",
			round: 1,
			reworkCount: 0,
			contributors: [],
			entryNodes: ["step"],
			outputNodes: ["step"],
			status,
			nodeOrder: ["step"],
			nodes: {
				step: {
					id: "step",
					kind: "agent" as const,
					state: status === "running" ? ("running" as const) : status === "blocked" ? ("blocked" as const) : ("done" as const),
					target: "w1",
					pipe: "summary" as const,
					activations: 1,
					updatedAt: now,
				},
			},
			edges: [],
			edgeStates: {},
			edgeSeq: 0,
			activitySeq: 1,
			createdAt: now - 1_000,
			roundStartedAt: now - 1_000,
			updatedAt: now,
		});
		ledger.workflows["wf-run-1"] = mk("wf-run-1", "running");
		ledger.workflows["wf-blk-1"] = mk("wf-blk-1", "blocked");
		ledger.workflows["wf-rdy-1"] = mk("wf-rdy-1", "awaiting_settlement");
		ledger.workflows["wf-rdy-2"] = mk("wf-rdy-2", "awaiting_settlement");
		markDirty();
	});
	const footer = rt.formatCapacityFooter("boss");
	expect(footer).toContain("[Capacity]");
	expect(footer).toContain("WF 1 running · 1 blocked · 2 ready");
});
