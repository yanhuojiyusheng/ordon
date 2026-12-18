import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam } from "../../src/team/team.ts";
import {
	nextTailAlertDueAt,
	planCapacityFooter,
	TailAlertTracker,
	type CapacityTaskView,
} from "../../src/workflow/capacity.ts";

const tmpDirs: string[] = [];
afterEach(() => {
	for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTeam(prefix: string) {
	const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
	tmpDirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Aria", role: "worker", department: "" },
		{ name: "w2", codename: "Bram", role: "worker", department: "" },
	]);
	return team;
}

function pendingTask(now: number, overrides: Partial<CapacityTaskView> = {}): CapacityTaskView {
	return {
		taskId: "t-1",
		target: "w1",
		assigner: "boss",
		state: "pending_review",
		reportedDone: true,
		deliverableVersion: 1,
		createdAt: now - 20 * 60_000,
		startedAt: now - 20 * 60_000,
		deliveredAt: now - 20 * 60_000,
		hasWorktree: true,
		worktreeConflict: "MERGE_HEAD",
		...overrides,
	};
}

it("git-conflict blocked pending_review task does not trigger Trigger A Tail-alert or consume the accept edge", () => {
	const team = makeTeam("tail-conflict-footer");
	const now = 1_000_000;
	const tracker = new TailAlertTracker();
	const conflicted = [pendingTask(now)];

	const blockedPlan = planCapacityFooter({ owner: "boss", team, tasks: conflicted, now, alertTracker: tracker });
	expect(blockedPlan.footer).not.toContain("[Tail-alert]");
	expect(blockedPlan.footer).toContain("git conflict (MERGE_HEAD)");
	blockedPlan.commit();

	// Conflict resolved: the same pending_review still alerts with the same tracker (edge was never consumed).
	const resolved = [pendingTask(now, { worktreeConflict: undefined })];
	const resolvedPlan = planCapacityFooter({ owner: "boss", team, tasks: resolved, now, alertTracker: tracker });
	expect(resolvedPlan.footer).toContain("[Tail-alert] t-1 awaits your acceptance");
	expect(resolvedPlan.footer).toContain("while 2 worker(s) sit idle.");
	expect(resolvedPlan.footer).not.toContain("Land-and-Split");
	resolvedPlan.commit();

	// Once actually delivered, the accept edge is permanently consumed.
	const afterDelivery = planCapacityFooter({
		owner: "boss",
		team,
		tasks: resolved,
		now: now + 5_000,
		alertTracker: tracker,
	});
	expect(afterDelivery.footer).not.toContain("[Tail-alert]");
});

it("nextTailAlertDueAt ignores git-conflict blocked pending_review tasks and becomes due immediately after conflict clears", () => {
	const team = makeTeam("tail-conflict-wake");
	const now = 1_000_000;
	const tracker = new TailAlertTracker();
	const conflicted = [pendingTask(now)];

	expect(nextTailAlertDueAt({ owner: "boss", team, tasks: conflicted, now, alertTracker: tracker })).toBeUndefined();
	expect(
		nextTailAlertDueAt({ owner: "boss", team, tasks: conflicted, now: now + 60_000, alertTracker: tracker }),
	).toBeUndefined();

	const resolved = [pendingTask(now, { worktreeConflict: undefined })];
	expect(nextTailAlertDueAt({ owner: "boss", team, tasks: resolved, now, alertTracker: tracker })).toBe(now);
});

it("whitespace-only worktreeConflict is not treated as a git conflict", () => {
	const team = makeTeam("tail-conflict-trim");
	const now = 1_000_000;
	const tasks = [pendingTask(now, { worktreeConflict: "   " })];

	expect(planCapacityFooter({ owner: "boss", team, tasks, now }).footer).toContain(
		"[Tail-alert] t-1 awaits your acceptance",
	);
	expect(nextTailAlertDueAt({ owner: "boss", team, tasks, now })).toBe(now);
});
