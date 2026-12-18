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
