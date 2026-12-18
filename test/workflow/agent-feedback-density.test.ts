import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { loadConfig, patchConfigFile } from "../../src/project/config.ts";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { DEFAULT_CONFIG } from "../../src/team/types.ts";
import { formatSettingsSummary, parseSettingCliAssignment } from "../../src/tui/settings.ts";
import {
	extractReceiptPayloadContext,
	FooterDeltaTracker,
	planCapacityFooter,
	type CapacityTaskView,
	type OrgLoadView,
} from "../../src/workflow/capacity.ts";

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

it("agentFeedback config defaults to compact, persists via patchConfigFile, and validates via settings CLI", () => {
	expect(DEFAULT_CONFIG.agentFeedback).toBe("compact");
	const dir = mkdtempSync(join(tmpdir(), "steward-feedback-cfg-"));
	tmpDirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);

	expect(loadConfig(paths).agentFeedback).toBe("compact");
	patchConfigFile(paths.config, { agentFeedback: "minimal" });
	expect(loadConfig(paths).agentFeedback).toBe("minimal");
	patchConfigFile(paths.config, { agentFeedback: "verbose" });
	expect(loadConfig(paths).agentFeedback).toBe("verbose");

	const ok = parseSettingCliAssignment("agentFeedback", "normal", "en");
	expect(ok.ok).toBe(true);
	if (ok.ok) expect(ok.patch.agentFeedback).toBe("normal");
	expect(parseSettingCliAssignment("agentFeedback", "bogus", "en").ok).toBe(false);

	const summary = formatSettingsSummary(loadConfig(paths), paths.config);
	expect(summary).toContain("agentFeedback");
	expect(summary).toContain("verbose");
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

	const stalledCard = "[STALLED] Member Lin (lin) may be stuck (task t-789) · 6m without activity\n\nAvailable actions:\n  get_task()";
	expect(extractReceiptPayloadContext(stalledCard)).toEqual({
		coveredTaskIds: ["t-789"],
		hasInlineNext: true,
	});
});

it("agentFeedback levels: compact eliminates self-echo, unnecessary [Capacity], [Org Hint], and [READY Δ]+[DECISIONS] stacking", () => {
	const { team } = makeTeam(false);
	const now = 5_000_000;
	const orgLoad: OrgLoadView = {
		anchorId: "t-root",
		depth: 0,
		maxDepartmentDepth: 2,
		directStaffCount: 7,
		busyDirectStaffCount: 2,
		activeWorktrees: 3,
		pendingDecisions: 2,
		overlappingScopes: 2,
		activeDependencies: 1,
		recentReworks: 2,
	};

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

	// 1) compact on single [ACCEPT] card with no other open tasks -> 0 bytes footer!
	const compactSingle = planCapacityFooter({
		owner: "boss",
		team,
		tasks: [singleAcceptTask],
		orgLoad,
		feedback: "compact",
		payloadContext: { coveredTaskIds: ["t-123"], hasInlineNext: true },
		now,
	});
	expect(compactSingle.footer).toBe("");

	// 2) compact when a SECOND uncovered task exists -> omits t-123 echo, surfaces ONLY t-124 + compact [Capacity], hides [Org Hint]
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
	const compactSecond = planCapacityFooter({
		owner: "boss",
		team,
		tasks: [singleAcceptTask, secondAcceptTask],
		orgLoad,
		feedback: "compact",
		payloadContext: { coveredTaskIds: ["t-123"], hasInlineNext: true },
		now,
	});
	expect(compactSecond.footer).toContain("[Capacity]");
	expect(compactSecond.footer).toContain("t-124");
	expect(compactSecond.footer).not.toContain("t-123");
	expect(compactSecond.footer).not.toContain("[Org Hint]");
	expect(compactSecond.footer).not.toContain("[Next]");

	// 3) compact on batched wake (mergedCount: 2) -> renders [DECISIONS], drops duplicate [READY]
	const compactBatch = planCapacityFooter({
		owner: "boss",
		team,
		tasks: [singleAcceptTask, secondAcceptTask],
		mergedCount: 2,
		feedback: "compact",
		now,
	});
	expect(compactBatch.footer).toContain("[DECISIONS]");
	expect(compactBatch.footer).not.toContain("[READY]");
	expect(compactBatch.footer).not.toContain("[READY Δ]");

	// 4) normal keeps [Capacity], [READY], and [Org Hint]
	const normalFooter = planCapacityFooter({
		owner: "boss",
		team,
		tasks: [singleAcceptTask],
		orgLoad,
		feedback: "normal",
		now,
	});
	expect(normalFooter.footer).toContain("[Capacity]");
	expect(normalFooter.footer).toContain("[READY]");
	expect(normalFooter.footer).toContain("[Org Hint]");

	// 5) minimal drops [Capacity]/[READY]/[Hint]/[Org Hint]/[Next] but STILL emits L1 [Tail-alert]
	const longWaitingAccept: CapacityTaskView = {
		...singleAcceptTask,
		reworkCount: 1,
		deliveredAt: now - 10 * 60_000,
	};
	const minimalAlert = planCapacityFooter({
		owner: "boss",
		team,
		tasks: [longWaitingAccept],
		orgLoad,
		feedback: "minimal",
		now,
	});
	expect(minimalAlert.footer).toContain("[Tail-alert]");
	expect(minimalAlert.footer).not.toContain("[Capacity]");
	expect(minimalAlert.footer).not.toContain("[READY]");
	expect(minimalAlert.footer).not.toContain("[Org Hint]");

	// 6) verbose forces full [Capacity] + [READY] even on identical repeated delta wakes
	const delta = new FooterDeltaTracker();
	const v1 = planCapacityFooter({ owner: "boss", team, tasks: [singleAcceptTask], deltaTracker: delta, feedback: "verbose", now });
	v1.commit();
	const v2 = planCapacityFooter({ owner: "boss", team, tasks: [singleAcceptTask], deltaTracker: delta, feedback: "verbose", now: now + 5_000 });
	expect(v2.footer).toContain("[Capacity]");
	expect(v2.footer).toContain("[READY]");
});

it("compact keeps purely objective dashboard (silences soft Reviewer [Hint]), while normal opts into Reviewer [Hint]", () => {
	const { team } = makeTeam(true);
	const now = 6_000_000;
	const deliveredWt: CapacityTaskView = {
		taskId: "t-201",
		target: "chen",
		assigner: "boss",
		state: "pending_review",
		title: "Auth refactor",
		reportedDone: true,
		deliverableVersion: 1,
		hasWorktree: true,
		createdAt: now - 30_000,
		deliveredAt: now - 2_000,
	};
	const compactReview = planCapacityFooter({
		owner: "boss",
		team,
		tasks: [deliveredWt],
		feedback: "compact",
		payloadContext: { coveredTaskIds: ["t-201"] },
		now,
	});
	expect(compactReview.footer).toBe("");

	const normalReview = planCapacityFooter({
		owner: "boss",
		team,
		tasks: [deliveredWt],
		feedback: "normal",
		now,
	});
	expect(normalReview.footer).toContain("[Capacity]");
	expect(normalReview.footer).toContain("[Hint] Idle reviewer capacity (yu)");
});
