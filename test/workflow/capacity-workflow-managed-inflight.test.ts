/**
 * Regression test (Bella F2): a workflow step row that stays `pending_review` while its workflow is still running
 * carries `workflowManagedInFlight`; `isAwaitingAcceptanceTask`, Trigger A and `nextTailAlertDueAt` honor it, and the
 * READY/DECISIONS collectors plus the outbound footer must honor it too — offering such a row as ACCEPT / MERGE READY
 * hands the manager a `finish_wf` call the workflow refuses while it is still running.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import {
	buildCapacityFooter,
	formatDecisionsQueue,
	formatReadyQueue,
	type CapacityTaskView,
} from "../../src/workflow/capacity.ts";

const tmpDirs: string[] = [];
afterEach(() => {
	for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freshBossTeam(tag: string) {
	const dir = mkdtempSync(join(tmpdir(), `steward-${tag}-`));
	tmpDirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(paths, team);
	return team;
}

function pendingReview(overrides: Partial<CapacityTaskView> = {}): CapacityTaskView {
	const now = overrides.createdAt ?? 5_000_000;
	return {
		taskId: "t-step",
		target: "w1",
		assigner: "boss",
		state: "pending_review",
		title: "workflow step",
		reportedDone: true,
		deliverableVersion: 1,
		hasWorktree: false,
		createdAt: now,
		...overrides,
	};
}

it("capacity: a workflowManagedInFlight pending_review row stays out of READY ACCEPT / DECISIONS MERGE READY / footer", () => {
	const team = freshBossTeam("capacity-wf-inflight");
	const now = 5_000_000;
	const tasks: CapacityTaskView[] = [
		pendingReview({
			taskId: "t-step",
			workflowId: "wf-abc",
			workflowManagedInFlight: true,
			createdAt: now - 2_000,
		}),
		pendingReview({ taskId: "t-ready", createdAt: now - 1_000 }),
	];

	const ready = formatReadyQueue({ owner: "boss", team, tasks, now });
	expect(ready).toContain("ACCEPT (1)");
	expect(ready).toContain("t-ready");
	expect(ready, "the workflow-managed step row must not be offered as ACCEPT").not.toContain("t-step");

	const decisions = formatDecisionsQueue({ owner: "boss", team, tasks, now });
	expect(decisions).toContain("MERGE READY (1)");
	expect(decisions).toContain("t-ready");
	expect(decisions, "the workflow-managed step row must not be offered as MERGE READY").not.toContain("t-step");

	const footer = buildCapacityFooter({ owner: "boss", team, tasks, now });
	const readySection = footer.slice(footer.indexOf("[READY]"));
	expect(readySection).toContain("ACCEPT (1)");
	expect(readySection).toContain("t-ready");
	expect(readySection, "the outbound footer READY block must not list the workflow-managed step row").not.toContain("t-step");
});

it("capacity: an only-workflow-managed queue degrades to the empty READY/DECISIONS copy", () => {
	const team = freshBossTeam("capacity-wf-inflight-empty");
	const now = 5_000_000;
	const tasks: CapacityTaskView[] = [
		pendingReview({ taskId: "t-step", workflowId: "wf-abc", workflowManagedInFlight: true, createdAt: now - 2_000 }),
	];

	const ready = formatReadyQueue({ owner: "boss", team, tasks, now });
	expect(ready.startsWith("[READY]\n(no tasks awaiting acceptance or blocked)"), ready).toBe(true);
	expect(ready).not.toContain("ACCEPT (");

	const decisions = formatDecisionsQueue({ owner: "boss", team, tasks, now });
	expect(decisions).not.toContain("MERGE READY");
	expect(decisions).not.toContain("t-step");

	const footer = buildCapacityFooter({ owner: "boss", team, tasks, now });
	expect(footer).not.toContain("ACCEPT (");
	expect(footer).not.toContain("t-step");
});

it("capacity: a hard-blocked workflowManagedInFlight row still surfaces under BLOCKED / NEEDS DECISION", () => {
	const team = freshBossTeam("capacity-wf-inflight-blocked");
	const now = 5_000_000;
	const tasks: CapacityTaskView[] = [
		pendingReview({
			taskId: "t-step",
			workflowId: "wf-abc",
			workflowManagedInFlight: true,
			worktreeConflict: "MERGE_HEAD",
			createdAt: now - 2_000,
		}),
	];

	const ready = formatReadyQueue({ owner: "boss", team, tasks, now });
	expect(ready).toContain("BLOCKED (1)");
	expect(ready).toContain("git conflict (MERGE_HEAD)");
	expect(ready).not.toContain("ACCEPT (");

	const decisions = formatDecisionsQueue({ owner: "boss", team, tasks, now });
	expect(decisions).toContain("NEEDS DECISION (1)");
	expect(decisions).toContain("git conflict (MERGE_HEAD)");
	expect(decisions).not.toContain("MERGE READY");
});

it("capacity: a plain pending_review row (no workflowManagedInFlight) still lands in ACCEPT and MERGE READY", () => {
	const team = freshBossTeam("capacity-wf-inflight-control");
	const now = 5_000_000;
	const tasks: CapacityTaskView[] = [
		pendingReview({ taskId: "t-plain", workflowId: "wf-other", createdAt: now - 1_000 }),
	];

	const ready = formatReadyQueue({ owner: "boss", team, tasks, now });
	expect(ready).toContain("ACCEPT (1)");
	expect(ready).toContain("t-plain");
	const decisions = formatDecisionsQueue({ owner: "boss", team, tasks, now });
	expect(decisions).toContain("MERGE READY (1)");
	expect(decisions).toContain("t-plain");
});
