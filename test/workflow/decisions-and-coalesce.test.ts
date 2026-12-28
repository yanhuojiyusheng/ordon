import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { loadConfig, patchConfigFile } from "../../src/project/config.js";
import { stewardPaths } from "../../src/project/paths.js";
import { readMemberTasksFromDisk, resetDiskMemberWfChangesBaseline } from "../../src/rack/member-tasks.js";
import { runMemberTasksRequest } from "../../src/rack/member-tasks-worker.js";
import { ensureDirs, hireMembers, saveTeam } from "../../src/team/team.js";
import { DEFAULT_CONFIG } from "../../src/team/types.js";
import { createWorktreeTool } from "../../src/tools/boss/worktree.js";
import { formatSettingsSummary, parseSettingCliAssignment } from "../../src/tui/settings.js";
import {
	FooterDeltaTracker,
	formatDecisionsQueue,
	planCapacityFooter,
	stripCapacityFooter,
	type CapacityTaskView,
} from "../../src/workflow/capacity.js";
import type { GraphWorkflowHistoryRecord, GraphWorkflowRecord } from "../../src/workflow/graph-model.js";
import { archiveWorkflowRecord, mutateWorkflowLedger } from "../../src/workflow/graph-store.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { TaskStore } from "../../src/workflow/task-store.js";
import { computeOrchestrationStats, renderOrchestrationSection } from "../../src/workflow/wf-query-core.js";
import type { GetWfJsonSnapshot } from "../../src/workflow/wf-snapshot.js";
import { createWorktree, mergeWorktree } from "../../src/workflow/worktree.js";
import { freshTemplateRepo } from "../helpers/fixture.js";

const tmpDirs: string[] = [];
const runtimes: StewardRuntime[] = [];

afterEach(async () => {
	vi.useRealTimers();
	while (runtimes.length > 0) {
		const rt = runtimes.pop()!;
		try {
			await rt.stopAndWait();
		} catch {
			// Ignore teardown errors.
		}
	}
	while (tmpDirs.length > 0) {
		const dir = tmpDirs.pop()!;
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// Ignore cleanup errors.
		}
	}
});

function freshDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
	tmpDirs.push(dir);
	return dir;
}

it("config and settings CLI persist notifyCoalesceMs (default 3s, 0=off, 500ms..10s)", () => {
	const dir = freshDir("steward-coalesce-cfg");
	const prevGlobal = process.env.PI_STEWARD_GLOBAL_CONFIG;
	process.env.PI_STEWARD_GLOBAL_CONFIG = "none";
	try {
		const paths = stewardPaths(dir);
		expect(loadConfig(paths).notifyCoalesceMs).toBe(3_000);
		expect(DEFAULT_CONFIG.notifyCoalesceMs).toBe(3_000);

		const offRes = parseSettingCliAssignment("notifyCoalesceMs", "off");
		expect(offRes.ok).toBe(true);
		if (offRes.ok) patchConfigFile(paths.config, offRes.patch);
		expect(loadConfig(paths).notifyCoalesceMs).toBe(0);

		const fiveRes = parseSettingCliAssignment("notifyCoalesceMs", "5s");
		expect(fiveRes.ok).toBe(true);
		if (fiveRes.ok) patchConfigFile(paths.config, fiveRes.patch);
		expect(loadConfig(paths).notifyCoalesceMs).toBe(5_000);
		expect(formatSettingsSummary(loadConfig(paths), paths.config)).toContain("notifyCoalesceMs");

		expect(parseSettingCliAssignment("notifyCoalesceMs", "200ms").ok).toBe(false);
		expect(parseSettingCliAssignment("notifyCoalesceMs", "15s").ok).toBe(false);
	} finally {
		if (prevGlobal === undefined) delete process.env.PI_STEWARD_GLOBAL_CONFIG;
		else process.env.PI_STEWARD_GLOBAL_CONFIG = prevGlobal;
	}
});

it("notifyCoalesceMs batches ordinary deferrable deliveries into one wake while blockers and failed bg_tasks deliver immediately at 0ms", () => {
	vi.useFakeTimers();
	const dir = freshDir("steward-coalesce-win");
	const paths = stewardPaths(dir);
	const delivered: Array<{ text: string; mode: string }> = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "boss-coalesce",
		useConfigNotifyCoalesce: true,
		deliverToBoss: (text, mode) => {
			delivered.push({ text, mode: mode ?? "auto" });
			return true;
		},
	});
	runtimes.push(rt);
	hireMembers(rt.team, paths, [
		{ name: "hai", codename: "Hai", role: "worker", department: "" },
		{ name: "mu", codename: "Mu", role: "worker", department: "" },
		{ name: "le", codename: "Le", role: "worker", department: "" },
	]);
	saveTeam(paths, rt.team);
	rt.reload();
	rt.start();
	delivered.length = 0;

	// 1) Three ordinary deferrable deliveries 800ms apart coalesce into ONE wake after 3s debounce,
	//    and ending the last worker while a coalesced wake is armed does NOT trigger a false `[steward WAIT OVER]`.
	rt.tracker.begin("hai");
	rt.setBossState("waiting");
	rt.announceToBoss("[ACCEPT] t-01 ready", false, {
		taskId: "t-01",
		deferrable: true,
		eventType: "delivery",
	});
	rt.tracker.finish("hai", "done");
	vi.advanceTimersByTime(800);
	rt.announceToBoss("[ACCEPT] t-02 ready", false, {
		taskId: "t-02",
		deferrable: true,
		eventType: "delivery",
	});
	vi.advanceTimersByTime(800);
	rt.announceToBoss("[ACCEPT] t-03 ready", false, {
		taskId: "t-03",
		deferrable: true,
		eventType: "delivery",
	});
	expect(delivered).toHaveLength(0);

	// 2.9s after t-03 (4.5s since t-01): still waiting inside the 3s debounce window.
	vi.advanceTimersByTime(2_900);
	expect(delivered).toHaveLength(0);

	// 100ms later (3.0s since t-03): flushes ALL THREE in ONE single Boss wake!
	vi.advanceTimersByTime(100);
	expect(delivered).toHaveLength(1);
	expect(delivered[0]!.text).toContain("t-01");
	expect(delivered[0]!.text).toContain("t-02");
	expect(delivered[0]!.text).toContain("t-03");

	// 2) Urgent blocker arriving 500ms after an ordinary delivery bypasses the window at 0ms
	//    and drains the buffered ordinary delivery together in the same wake!
	delivered.length = 0;
	rt.tracker.begin("mu");
	rt.setBossState("waiting");
	rt.announceToBoss("[ACCEPT] t-04 ready", false, {
		taskId: "t-04",
		deferrable: true,
		eventType: "delivery",
	});
	vi.advanceTimersByTime(500);
	expect(delivered).toHaveLength(0);

	rt.announceToBoss("[ACCEPT BLOCKED] t-05 conflict", true, {
		taskId: "t-05",
		deferrable: false,
		eventType: "blocker",
	});
	expect(delivered).toHaveLength(1);
	expect(delivered[0]!.mode).toBe("steer");
	expect(delivered[0]!.text).toContain("t-04");
	expect(delivered[0]!.text).toContain("t-05");

	// Advancing past the old 3s window must NOT emit any duplicate wake.
	vi.advanceTimersByTime(5_000);
	expect(delivered).toHaveLength(1);

	// 3) Failed bg_task also bypasses coalesce immediately (0ms).
	delivered.length = 0;
	rt.setBossState("waiting");
	rt.announceToBoss("[CHECK FAILED] bg-1 failed", true, {
		taskId: "bg-1",
		deferrable: false,
		eventType: "bg_failed",
	});
	expect(delivered).toHaveLength(1);
	expect(delivered[0]!.text).toContain("bg-1");

	// 4) Setting notifyCoalesceMs = 0 delivers ordinary deliveries immediately at 0ms.
	delivered.length = 0;
	rt.updateConfig({ notifyCoalesceMs: 0 });
	rt.setBossState("waiting");
	rt.announceToBoss("[ACCEPT] t-06 immediate", false, {
		taskId: "t-06",
		deferrable: true,
		eventType: "delivery",
	});
	rt.tracker.finish("mu", "done");
	expect(delivered).toHaveLength(1);
	expect(delivered[0]!.text).toContain("t-06");
});

it("[DECISIONS] groups MERGE READY, REWORK, NEEDS DECISION, and IN PROGRESS with batch finish_task hint and Plan-A footer gating", () => {
	const dir = freshDir("steward-decisions-view");
	const paths = stewardPaths(dir);
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "boss-decisions",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	runtimes.push(rt);
	hireMembers(rt.team, paths, [
		{ name: "hai", codename: "Hai", role: "worker", department: "" },
		{ name: "mu", codename: "Mu", role: "worker", department: "" },
		{ name: "le", codename: "Le", role: "worker", department: "" },
		{ name: "bai", codename: "Bai", role: "worker", department: "" },
		{ name: "yu", codename: "Yu", role: "reviewer", department: "" },
	]);
	saveTeam(paths, rt.team);
	rt.reload();

	const now = Date.now();
	const tasks: CapacityTaskView[] = [
		{
			taskId: "t-01",
			target: "hai",
			assigner: "boss",
			state: "pending_review",
			title: "verification cache",
			hasWorktree: true,
			deliverableVersion: 1,
			createdAt: now - 10_000,
			reviewVerdict: {
				status: "accepted",
				reviewer: "yu",
				reviewerLabel: "Yu",
				reviewTaskId: "t-rev-01",
				forVersion: 1,
				at: now - 1_000,
			},
		},
		{
			taskId: "t-02",
			target: "mu",
			assigner: "boss",
			state: "pending_review",
			title: "explorer budget",
			hasWorktree: true,
			deliverableVersion: 1,
			createdAt: now - 9_000,
		},
		{
			taskId: "t-03",
			target: "le",
			assigner: "boss",
			state: "pending_review",
			title: "acceptance recovery",
			hasWorktree: true,
			deliverableVersion: 1,
			createdAt: now - 8_000,
			reviewVerdict: {
				status: "changes_required",
				reviewer: "yu",
				reviewerLabel: "Yu",
				reviewTaskId: "t-rev-03",
				forVersion: 1,
				summary: "check failed: vitest",
				at: now - 1_000,
			},
		},
		{
			taskId: "t-04",
			target: "bai",
			assigner: "boss",
			state: "active",
			title: "expand writeScope",
			hasWorktree: true,
			deliverableVersion: 1,
			createdAt: now - 7_000,
			lastBlockerText: "needs arch call",
		},
		{
			taskId: "t-05",
			target: "hai",
			assigner: "boss",
			state: "active",
			title: "in-flight feature",
			createdAt: now - 6_000,
		},
		{
			taskId: "t-rev-1",
			target: "yu",
			assigner: "boss",
			state: "active",
			reviewOf: "t-99",
			createdAt: now - 5_000,
		},
	];

	const fullView = formatDecisionsQueue({
		owner: "boss",
		team: rt.team,
		tasks,
		runningBgTasks: [{ id: "bg-1", command: "pnpm check", startedAt: now - 2_000 }],
		now,
	});
	expect(fullView).toContain("[DECISIONS]");
	expect(fullView).toContain("MERGE READY (2)");
	expect(fullView).toContain("t-01  hai  verification cache  ✓ review [wt]");
	expect(fullView).toContain("t-02  mu  explorer budget  [wt]");
	expect(fullView).toContain('finish_wf({ items: [{ wfId: "t-01", merge: true }, { wfId: "t-02", merge: true }] })');
	expect(fullView).not.toMatch(/\b(?:get_task|finish_task|create_task|update_task|rework_task|dispatch_task)\b/);
	expect(fullView).toContain("REWORK (1)");
	expect(fullView).toContain("t-03  le  acceptance recovery  changes_required: check failed: vitest");
	expect(fullView).toContain("NEEDS DECISION (1)");
	expect(fullView).toContain("t-04  bai  expand writeScope");
	expect(fullView).toContain("IN PROGRESS  3 (1 active · 1 reviewing · 1 bg)");

	const cappedDecisions = formatDecisionsQueue({ owner: "boss", team: rt.team, tasks, now }, { maxRows: 3 });
	expect(cappedDecisions).toContain('… +1 more (call get_wf({ section: "decisions" }))');
	expect(cappedDecisions).toContain('finish_wf({ items: [{ wfId: "t-01", merge: true }, { wfId: "t-02", merge: true }] })');
	expect(cappedDecisions).not.toMatch(/\b(?:get_task|finish_task|create_task|update_task|rework_task|dispatch_task)\b/);

	// Plan A gating: single actionable item with mergedCount=1 omits [DECISIONS] from footer (no noise).
	const tracker = new FooterDeltaTracker();
	const singlePlan = planCapacityFooter({
		owner: "boss",
		team: rt.team,
		tasks: [tasks[0]!],
		now,
		deltaTracker: tracker,
		mergedCount: 1,
	});
	expect(singlePlan.footer).not.toContain("[DECISIONS]");
	singlePlan.commit();

	// Plan A gating: >= 2 actionable items attaches [DECISIONS] to footer, and stripCapacityFooter strips it cleanly!
	const batchPlan = planCapacityFooter({
		owner: "boss",
		team: rt.team,
		tasks,
		now,
		deltaTracker: tracker,
		mergedCount: 2,
	});
	expect(batchPlan.footer).toContain("[DECISIONS]");
	expect(batchPlan.footer).toContain("MERGE READY (2)");
	expect(stripCapacityFooter(`hello${batchPlan.footer}`)).toBe("hello");
	batchPlan.commit();

	// Unchanged subsequent single-item wake suppresses duplicate [DECISIONS].
	const nextSinglePlan = planCapacityFooter({
		owner: "boss",
		team: rt.team,
		tasks,
		now: now + 1_000,
		deltaTracker: tracker,
		mergedCount: 1,
	});
	expect(nextSinglePlan.footer).not.toContain("[DECISIONS]");

	// An unchanged merged wake also suppresses the duplicate [DECISIONS] block (signature dedup).
	const repeatBatchPlan = planCapacityFooter({
		owner: "boss",
		team: rt.team,
		tasks,
		now: now + 1_500,
		deltaTracker: tracker,
		mergedCount: 2,
	});
	expect(repeatBatchPlan.footer).not.toContain("[DECISIONS]");
	repeatBatchPlan.commit();

	// A real decision-queue change re-enables [DECISIONS] on the next merged wake.
	const changedTasks = tasks.map((t) => (t.taskId === "t-05" ? { ...t, lastBlockerText: "needs scope call" } : t));
	const changedBatchPlan = planCapacityFooter({
		owner: "boss",
		team: rt.team,
		tasks: changedTasks,
		now: now + 2_000,
		deltaTracker: tracker,
		mergedCount: 2,
	});
	expect(changedBatchPlan.footer).toContain("[DECISIONS]");
	expect(changedBatchPlan.footer).toContain("NEEDS DECISION (2)");
	changedBatchPlan.commit();
});

it('get_task({ section: "decisions" }) works for both Boss runtime and Manager disk reader', () => {
	const dir = freshDir("steward-decisions-get-task");
	const paths = stewardPaths(dir);
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "boss-dec-query",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	runtimes.push(rt);
	hireMembers(rt.team, paths, [
		{ name: "mgr", codename: "Mgr", role: "manager", department: "eng" },
		{ name: "hai", codename: "Hai", role: "worker", department: "eng" },
		{ name: "mu", codename: "Mu", role: "worker", department: "" },
	]);
	saveTeam(paths, rt.team);
	rt.reload();

	const store = new TaskStore(paths);
	const now = Date.now();
	store.mutate((map, markDirty) => {
		map.set("t-boss-1", {
			taskId: "t-boss-1",
			target: "mu",
			assigner: "boss",
			assignerLabel: "boss",
			title: "Root patch A",
			text: "Root patch A",
			state: "pending_review",
			worktreeBranch: "steward/t-boss-1",
			reportPath: join(paths.root, "t-boss-1.md"),
			createdAt: now - 3_000,
			deliverableVersion: 1,
		});
		map.set("t-boss-2", {
			taskId: "t-boss-2",
			target: "mu",
			assigner: "boss",
			assignerLabel: "boss",
			title: "Root patch B",
			text: "Root patch B",
			state: "pending_review",
			worktreeBranch: "steward/t-boss-2",
			reportPath: join(paths.root, "t-boss-2.md"),
			createdAt: now - 2_000,
			deliverableVersion: 1,
		});
		map.set("t-eng-1", {
			taskId: "t-eng-1",
			target: "hai",
			assigner: "mgr",
			assignerLabel: "Mgr",
			assignerDepartment: "eng",
			title: "Eng patch 1",
			text: "Eng patch 1",
			state: "pending_review",
			worktreeBranch: "steward/t-eng-1",
			reportPath: join(paths.root, "t-eng-1.md"),
			createdAt: now - 2_500,
			deliverableVersion: 1,
		});
		map.set("t-eng-2", {
			taskId: "t-eng-2",
			target: "hai",
			assigner: "mgr",
			assignerLabel: "Mgr",
			assignerDepartment: "eng",
			title: "Eng patch 2",
			text: "Eng patch 2",
			state: "pending_review",
			worktreeBranch: "steward/t-eng-2",
			reportPath: join(paths.root, "t-eng-2.md"),
			createdAt: now - 1_500,
			deliverableVersion: 1,
		});
		markDirty();
	});

	const bossText = rt.getTaskText({ section: "decisions" });
	expect(bossText).toContain("[DECISIONS]");
	expect(bossText).toContain("MERGE READY (2)");
	expect(bossText).toContain("t-boss-1");
	expect(bossText).toContain("t-boss-2");
	expect(bossText).not.toContain("t-eng-1");

	const mgrText = readMemberTasksFromDisk(paths.root, "mgr", "manager", undefined, 1, "decisions");
	expect(mgrText).toContain("[DECISIONS]");
	expect(mgrText).toContain("MERGE READY (2)");
	expect(mgrText).toContain("t-eng-1");
	expect(mgrText).toContain("t-eng-2");
	expect(mgrText).toContain('finish_wf({ items: [{ wfId: "t-eng-1", merge: true }, { wfId: "t-eng-2", merge: true }] })');
	expect(mgrText, "manager decision hints must not reference removed tools").not.toMatch(/\b(?:create_task|finish_task|update_task)\b/);
	expect(mgrText).not.toContain("t-boss-1");
});

it("[DECISIONS] uses workflowId for step-task finish_wf hints and dedupes multiple steps of one workflow", () => {
	const dir = freshDir("steward-decisions-workflow-id");
	const paths = stewardPaths(dir);
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "boss-decisions-workflow-id",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	runtimes.push(rt);
	hireMembers(rt.team, paths, [
		{ name: "hai", codename: "Hai", role: "worker", department: "" },
		{ name: "mu", codename: "Mu", role: "worker", department: "" },
	]);
	saveTeam(paths, rt.team);
	rt.reload();

	const now = Date.now();
	const tasks: CapacityTaskView[] = [
		{
			taskId: "t-step-1",
			workflowId: "wf-1",
			target: "hai",
			assigner: "boss",
			state: "pending_review",
			title: "step one",
			hasWorktree: true,
			createdAt: now - 5_000,
		},
		{
			taskId: "t-step-2",
			workflowId: "wf-1",
			target: "mu",
			assigner: "boss",
			state: "pending_review",
			title: "step two",
			hasWorktree: true,
			createdAt: now - 4_000,
		},
		{
			taskId: "t-step-3",
			workflowId: "wf-2",
			target: "hai",
			assigner: "boss",
			state: "pending_review",
			title: "step three",
			hasWorktree: true,
			createdAt: now - 3_000,
		},
	];
	const foreground = formatDecisionsQueue({ owner: "boss", team: rt.team, tasks, now }, { includeCapacity: false });
	const expectedHint =
		'finish_wf({ items: [{ wfId: "wf-1", merge: true }, { wfId: "wf-2", merge: true }] })';
	expect(foreground).toContain(expectedHint);
	expect(foreground).not.toContain('wfId: "t-step-');
	expect((foreground.match(/wfId: "wf-1"/g) ?? []).length).toBe(1);

	const store = new TaskStore(paths);
	store.mutate((map, markDirty) => {
		for (const task of tasks) {
			map.set(task.taskId, {
				taskId: task.taskId,
				...(task.workflowId ? { workflowId: task.workflowId } : {}),
				target: task.target,
				assigner: task.assigner,
				assignerLabel: "boss",
				title: task.title,
				text: task.title ?? task.taskId,
				state: "pending_review",
				worktreeBranch: `steward/${task.taskId}`,
				reportPath: "",
				deliverableVersion: 1,
				createdAt: task.createdAt,
			});
		}
		markDirty();
	});
	const disk = readMemberTasksFromDisk(paths.root, "boss", "manager", undefined, 1, "decisions");
	expect(disk).toContain(expectedHint);
	expect(disk).not.toContain('wfId: "t-step-');
	expect((disk.match(/wfId: "wf-1"/g) ?? []).length).toBe(1);

	const runtimeDecisions = rt.getTaskText({ section: "decisions" });
	expect(runtimeDecisions).toContain(expectedHint);
	expect(runtimeDecisions).not.toContain('wfId: "t-step-');
	expect((runtimeDecisions.match(/wfId: "wf-1"/g) ?? []).length).toBe(1);
});

it('disk [DECISIONS] puts worktree conflicts in NEEDS DECISION and hides completed reviews from the reviewing gate', () => {
	const dir = freshDir("steward-decisions-disk-conflict");
	const paths = stewardPaths(dir);
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "boss-dec-disk-conflict",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	runtimes.push(rt);
	hireMembers(rt.team, paths, [
		{ name: "mgr", codename: "Mgr", role: "manager", department: "eng" },
		{ name: "hai", codename: "Hai", role: "worker", department: "eng" },
		{ name: "mu", codename: "Mu", role: "worker", department: "eng" },
		{ name: "yu", codename: "Yu", role: "reviewer", department: "eng" },
	]);
	saveTeam(paths, rt.team);
	rt.reload();

	const store = new TaskStore(paths);
	const now = Date.now();
	store.mutate((map, markDirty) => {
		map.set("t-ok-1", {
			taskId: "t-ok-1",
			target: "hai",
			assigner: "mgr",
			assignerLabel: "Mgr",
			assignerDepartment: "eng",
			title: "Healthy patch 1",
			text: "Healthy patch 1",
			state: "pending_review",
			worktreeBranch: "steward/t-ok-1",
			reportPath: join(paths.root, "t-ok-1.md"),
			deliverableVersion: 1,
			createdAt: now - 4_000,
		});
		map.set("t-ok-2", {
			taskId: "t-ok-2",
			target: "mu",
			assigner: "mgr",
			assignerLabel: "Mgr",
			assignerDepartment: "eng",
			title: "Healthy patch 2",
			text: "Healthy patch 2",
			state: "pending_review",
			worktreeBranch: "steward/t-ok-2",
			reportPath: join(paths.root, "t-ok-2.md"),
			deliverableVersion: 1,
			createdAt: now - 3_500,
		});
		map.set("t-conflict", {
			taskId: "t-conflict",
			target: "hai",
			assigner: "mgr",
			assignerLabel: "Mgr",
			assignerDepartment: "eng",
			title: "Conflicted patch",
			text: "Conflicted patch",
			state: "pending_review",
			worktreeBranch: "steward/t-conflict",
			reportPath: join(paths.root, "t-conflict.md"),
			deliverableVersion: 1,
			createdAt: now - 3_000,
		});
		map.set("t-sub", {
			taskId: "t-sub",
			target: "hai",
			assigner: "mgr",
			assignerLabel: "Mgr",
			assignerDepartment: "eng",
			title: "Reviewed patch",
			text: "Reviewed patch",
			state: "pending_review",
			worktreeBranch: "steward/t-sub",
			reportPath: join(paths.root, "t-sub.md"),
			deliverableVersion: 1,
			createdAt: now - 2_500,
			reviewVerdict: {
				status: "accepted",
				reviewer: "yu",
				reviewerLabel: "Yu",
				reviewTaskId: "t-rev",
				forVersion: 1,
				at: now - 1_000,
			},
		});
		map.set("t-rev", {
			taskId: "t-rev",
			target: "yu",
			assigner: "mgr",
			assignerLabel: "Mgr",
			assignerDepartment: "eng",
			title: "Review t-sub",
			text: "Review t-sub",
			state: "active",
			reviewOf: "t-sub",
			reportedDone: true,
			reportPath: join(paths.root, "t-rev.md"),
			createdAt: now - 1_500,
		});
		markDirty();
	});

	// worktree-index + MERGE_HEAD makes t-conflict a real git conflict.
	const wtDir = join(paths.root, "fake-wt-conflict");
	mkdirSync(join(wtDir, ".git"), { recursive: true });
	writeFileSync(join(wtDir, ".git", "MERGE_HEAD"), "deadbeef\n");
	const idxDir = join(paths.root, "worktree-index");
	mkdirSync(idxDir, { recursive: true });
	writeFileSync(join(idxDir, "t-conflict.json"), JSON.stringify({ path: wtDir, kind: "isolated" }));

	const readyText = readMemberTasksFromDisk(paths.root, "mgr", "manager", undefined, 1, "ready");
	expect(readyText).toContain("BLOCKED (1)");
	expect(readyText).toContain("git conflict (MERGE_HEAD)");

	const mgrText = readMemberTasksFromDisk(paths.root, "mgr", "manager", undefined, 1, "decisions");
	expect(mgrText).toContain("NEEDS DECISION (1)");
	expect(mgrText).toContain("t-conflict");
	expect(mgrText).toContain("git conflict (MERGE_HEAD)");
	// Conflict task is not offered as merge-ready; the accepted review lets t-sub settle.
	expect(mgrText).toContain("MERGE READY (3)");
	expect(mgrText).toContain("t-ok-1");
	expect(mgrText).toContain("t-ok-2");
	expect(mgrText).toContain("t-sub");
	expect(mgrText).not.toContain('{ wfId: "t-conflict"');
	expect(mgrText).toContain('finish_wf({ items: [{ wfId: "t-ok-1", merge: true }, { wfId: "t-ok-2", merge: true }, { wfId: "t-sub", merge: true }] })');
	expect(mgrText, "conflict decision hints must not reference removed tools").not.toMatch(/\b(?:create_task|finish_task|update_task)\b/);
});

it('get_wf({ section: "decisions" }) delivers one-shot objective dashboard (compact, standard, JSON) across Host and Rack', async () => {
	const dir = freshTemplateRepo("decisions-dashboard", {
		branch: "master",
		files: { "README.md": "# demo\n" },
		userName: "Test",
		userEmail: "test@example.com",
	});
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "boss-decisions-dashboard",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
	rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });

	rt.team.departments.push(
		{ name: "maintenance", parent: "", manager: "mmgr", members: ["mmgr", "mw1"] },
		{ name: "lifecycle", parent: "", manager: "lmgr", members: ["lmgr", "lw1"] },
		{ name: "sub-zero", parent: "maintenance", manager: "smgr", members: ["smgr", "sw1"] },
	);
	hireMembers(rt.team, paths, [
		{ name: "mmgr", codename: "MaintMgr", role: "manager", department: "maintenance" },
		{ name: "mw1", codename: "MaintW1", role: "worker", department: "maintenance" },
		{ name: "lmgr", codename: "LifeMgr", role: "manager", department: "lifecycle" },
		{ name: "lw1", codename: "LifeW1", role: "worker", department: "lifecycle" },
		{ name: "smgr", codename: "SubMgr", role: "manager", department: "sub-zero" },
		{ name: "sw1", codename: "SubW1", role: "worker", department: "sub-zero" },
		{ name: "mira", codename: "Mira", role: "worker", department: "" },
		{ name: "anton", codename: "Anton", role: "worker", department: "" },
	]);
	saveTeam(paths, rt.team);
	rt.reload();

	// 1) Give `maintenance` 1 ready delivery unit; keep `lifecycle` at 0 ready.
	expect(rt.ensureDepartmentWorktree("maintenance").ok).toBe(true);
	expect(rt.ensureDepartmentWorktree("lifecycle").ok).toBe(true);
	const maintWt = rt.departmentWorktreeOf("maintenance")!;
	const unitWt = createWorktree({
		root: dir,
		taskId: "wf-munit1",
		owner: "mw1",
		department: "maintenance",
		baseDir: maintWt.path,
		parentTaskId: maintWt.taskId,
	});
	writeFileSync(join(unitWt.path, "maint.txt"), "ready unit\n", "utf8");
	execFileSync("git", ["add", "maint.txt"], { cwd: unitWt.path, stdio: "ignore" });
	execFileSync("git", ["commit", "-m", "Maint unit"], { cwd: unitWt.path, stdio: "ignore" });
	expect(
		mergeWorktree(unitWt, {
			targetDir: maintWt.path,
			strategy: "no-ff",
			message: "Maint unit\n\nSteward-Unit: wf-munit1",
		}).ok,
	).toBe(true);

	// 2) Create a snapshot worktree and run one passed + one running bg_task for Boss, plus one passed bg_task for MaintMgr.
	const bossWorktreeTool = createWorktreeTool(() => rt);
	const snapExec = await bossWorktreeTool.execute(
		"tc-decisions-snap",
		{ action: "snapshot", id: maintWt.taskId, strategy: "linear" },
		undefined,
		undefined,
		{} as never,
	);
	expect(snapExec.isError).toBe(false);
	const snapDetails = snapExec.details as { snapshotId?: string; resultTree?: string };
	const snapId = snapDetails.snapshotId!;
	const snapTree = snapDetails.resultTree!;
	expect(snapId).toMatch(/^snap-/);
	expect(snapTree).toBeTruthy();

	const passedBg = rt.runBgTask("boss", {
		action: "start",
		command: 'node -e "console.log(1)"',
		label: "unit-check",
		snapshotId: snapId,
	});
	expect(passedBg.ok, passedBg.text).toBe(true);
	const passedBgId = passedBg.task!.id;
	const runningBg = rt.runBgTask("boss", {
		action: "start",
		command: 'node -e "setTimeout(() => {}, 30000)"',
		label: "long-suite",
	});
	expect(runningBg.ok, runningBg.text).toBe(true);
	const runningBgId = runningBg.task!.id;
	const mgrBg = rt.runBgTask("mmgr", {
		action: "start",
		command: 'node -e "console.log(2)"',
		label: "dept-check",
	});
	expect(mgrBg.ok, mgrBg.text).toBe(true);
	const mgrBgId = mgrBg.task!.id;

	// Wait for the quick node commands to finish.
	const waitDeadline = Date.now() + 8_000;
	while (Date.now() < waitDeadline) {
		const bossViews = rt.bgTasks.recentViewsOf("boss", 5);
		const mgrViews = rt.bgTasks.recentViewsOf("mmgr", 5);
		if (
			bossViews.some((v) => v.id === passedBgId && v.status === "passed") &&
			mgrViews.some((v) => v.id === mgrBgId && v.status === "passed")
		) {
			break;
		}
		await new Promise((r) => setTimeout(r, 30));
	}

	// 3) Seed 3 Boss workflows (awaiting_settlement, blocked, running) + 1 MaintMgr running workflow.
	const now = Date.now();
	const makeWf = (id: string, owner: string, ownerDepartment: string, status: GraphWorkflowRecord["status"], target: string, blockReason?: string): GraphWorkflowRecord => ({
		version: 3,
		id,
		owner,
		ownerDepartment,
		status,
		round: 1,
		reworkCount: 0,
		contributors: [],
		entryNodes: ["s1"],
		outputNodes: ["s1"],
		nodeOrder: ["s1"],
		nodes: {
			s1: {
				id: "s1",
				kind: "agent",
				pipe: "summary",
				target,
				assignedMember: target,
				goal: `Goal for ${id}`,
				state: status === "awaiting_settlement" ? "done" : status === "blocked" ? "blocked" : "running",
				...(blockReason ? { blockReason } : {}),
				activations: 1,
				updatedAt: now,
			},
		},
		edges: [],
		edgeStates: {},
		edgeSeq: 0,
		activitySeq: 0,
		createdAt: now - 12 * 60_000,
		roundStartedAt: now - 12 * 60_000,
		updatedAt: now,
	});
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		ledger.workflows["wf-ret1"] = makeWf("wf-ret1", "boss", "", "awaiting_settlement", "anton");
		ledger.workflows["wf-blk1"] = makeWf("wf-blk1", "boss", "", "blocked", "anton", "Waiting for input");
		ledger.workflows["wf-run1"] = makeWf("wf-run1", "boss", "", "running", "mira");
		ledger.workflows["wf-mgr1"] = makeWf("wf-mgr1", "mmgr", "maintenance", "running", "mw1");
		markDirty();
	});
	const store = new TaskStore(paths);
	store.mutate((map, markDirty) => {
		map.set("t-mira-1", {
			taskId: "t-mira-1",
			target: "mira",
			assigner: "boss",
			assignerLabel: "boss",
			workflowId: "wf-run1",
			state: "active",
			text: "Run wf-run1",
			reportPath: join(paths.root, "t-mira-1.md"),
			createdAt: now - 12 * 60_000,
			startedAt: now - 12 * 60_000,
			roundStartedAt: now - 12 * 60_000,
		});
		map.set("t-mw1-1", {
			taskId: "t-mw1-1",
			target: "mw1",
			assigner: "mmgr",
			assignerLabel: "MaintMgr",
			assignerDepartment: "maintenance",
			workflowId: "wf-mgr1",
			state: "active",
			text: "Run wf-mgr1",
			reportPath: join(paths.root, "t-mw1-1.md"),
			createdAt: now - 8 * 60_000,
			startedAt: now - 8 * 60_000,
			roundStartedAt: now - 8 * 60_000,
		});
		markDirty();
	});

	try {
		// First compact call: establishes baseline -> omits CHANGES SINCE LAST VIEW, shows all 5 live sections.
		const compactFirst = rt.getWfText("boss", { section: "decisions", detail: "compact" });
		expect(compactFirst).toContain("TEAM");
		expect(compactFirst).toContain("working");
		expect(compactFirst).toContain("idle");
		expect(compactFirst).toContain("REQUIRES ATTENTION");
		expect(compactFirst).toContain("wf-ret1");
		expect(compactFirst).toContain("wf-blk1");
		expect(compactFirst).toContain("Waiting for input");
		expect(compactFirst).toContain("DELIVERY");
		expect(compactFirst).toContain("maintenance");
		expect(compactFirst).toContain("1 ready");
		expect(compactFirst).toContain("lifecycle");
		expect(compactFirst).toContain("0 ready");
		expect(compactFirst).toContain("VERIFICATION");
		expect(compactFirst).toContain(passedBgId);
		expect(compactFirst).toContain(`tree: ${snapTree.slice(0, 8)}`);
		expect(compactFirst).toContain(runningBgId);
		expect(compactFirst).toContain("running");
		expect(compactFirst).toContain("ACTIVE");
		expect(compactFirst).toContain("Mira");
		expect(compactFirst).toContain("wf-run1");
		expect(compactFirst).not.toContain("CHANGES SINCE LAST VIEW");
		// Pure objective facts — zero prescriptive coaching.
		expect(compactFirst.toLowerCase()).not.toMatch(/\b(?:recommend|should review|suggest splitting)\b/);

		// Second call with a state transition (wf-run1 settles to awaiting_settlement + new bg_task passes):
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			ledger.workflows["wf-run1"]!.status = "awaiting_settlement";
			ledger.workflows["wf-run1"]!.nodes.s1!.state = "done";
			markDirty();
		});
		rt.runBgTask("boss", { action: "cancel", id: runningBgId });
		const secondBg = rt.runBgTask("boss", {
			action: "start",
			command: 'node -e "console.log(3)"',
			label: "post-check",
		});
		expect(secondBg.ok, secondBg.text).toBe(true);
		const secondBgId = secondBg.task!.id;
		const secondDeadline = Date.now() + 8_000;
		while (Date.now() < secondDeadline) {
			if (rt.bgTasks.recentViewsOf("boss", 5).some((v) => v.id === secondBgId && v.status === "passed")) break;
			await new Promise((r) => setTimeout(r, 30));
		}

		const compactSecond = rt.getWfText("boss", { section: "decisions", detail: "compact" });
		expect(compactSecond).toContain("CHANGES SINCE LAST VIEW");
		expect(compactSecond).toContain("+ 1 delivery");
		expect(compactSecond).toContain("+ 1 verification completed");

		// Third call with zero changes omits CHANGES SINCE LAST VIEW cleanly.
		const compactThird = rt.getWfText("boss", { section: "decisions", detail: "compact" });
		expect(compactThird).not.toContain("CHANGES SINCE LAST VIEW");

		// Standard decisions view preserves [DECISIONS] / [Capacity] and appends DELIVERY (all depts), VERIFICATION, ACTIVE.
		const standardDec = rt.getWfText("boss", { section: "decisions" });
		expect(standardDec).toContain("[DECISIONS]");
		expect(standardDec).toContain("AWAITING SETTLEMENT");
		expect(standardDec).toContain("BLOCKED (1)");
		expect(standardDec).toContain("DELIVERY");
		expect(standardDec).toContain("lifecycle");
		expect(standardDec).toContain("0 ready");
		expect(standardDec).toContain("VERIFICATION");
		expect(standardDec).toContain(passedBgId);
		expect(standardDec).toContain("ACTIVE");
		expect(standardDec).toContain("[Capacity]");

		// section: "ready" JSON still filters out 0-ready departments (backward compatibility).
		const readyJson = JSON.parse(rt.getWfText("boss", { section: "ready", format: "json" })) as GetWfJsonSnapshot;
		expect((readyJson.departments ?? []).map((d) => d.name)).toEqual(["maintenance"]);

		// section: "decisions" JSON includes all direct departments, verifications, activeMembers, and changesSummary after change.
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			ledger.workflows["wf-blk2"] = makeWf("wf-blk2", "boss", "", "blocked", "anton", "New block");
			markDirty();
		});
		const bossDecJson = JSON.parse(rt.getWfText("boss", { section: "decisions", format: "json" })) as GetWfJsonSnapshot;
		expect((bossDecJson.departments ?? []).map((d) => d.name).sort()).toEqual(["lifecycle", "maintenance"]);
		expect(bossDecJson.verifications?.some((v) => v.id === passedBgId && v.tree === snapTree)).toBe(true);
		expect(bossDecJson.activeMembers?.some((m) => m.name === "mira" && m.workflowId === "wf-run1")).toBe(true);
		expect(bossDecJson.changesSummary?.lines).toContain("+ 1 blocked");

		// Host vs Rack parity for Manager (`mmgr`): compact, JSON, and worker baselineUpdated sync.
		resetDiskMemberWfChangesBaseline(paths.root, "mmgr");
		const hostMgrJson = JSON.parse(rt.getWfText("mmgr", { section: "decisions", format: "json" })) as GetWfJsonSnapshot;
		const rackMgrJson = JSON.parse(
			readMemberTasksFromDisk(paths.root, "mmgr", "manager", undefined, 1, "decisions", undefined, undefined, "json"),
		) as GetWfJsonSnapshot;
		expect((hostMgrJson.departments ?? []).map((d) => d.name)).toEqual(["sub-zero"]);
		expect((rackMgrJson.departments ?? []).map((d) => d.name)).toEqual(["sub-zero"]);
		expect(hostMgrJson.verifications?.map((v) => ({ id: v.id, status: v.status }))).toEqual(
			rackMgrJson.verifications?.map((v) => ({ id: v.id, status: v.status })),
		);
		expect(hostMgrJson.activeMembers?.map((m) => ({ name: m.name, workflowId: m.workflowId }))).toEqual(
			rackMgrJson.activeMembers?.map((m) => ({ name: m.name, workflowId: m.workflowId })),
		);

		// Rack worker-thread runner reports baselineUpdated: true on section: "decisions" and captures deltas on next view.
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			ledger.workflows["wf-mgr1"]!.status = "awaiting_settlement";
			ledger.workflows["wf-mgr1"]!.nodes.s1!.state = "done";
			markDirty();
		});
		const workerRes = runMemberTasksRequest({
			stewardRoot: paths.root,
			memberName: "mmgr",
			role: "manager",
			generation: 1,
			section: "decisions",
			detail: "compact",
		});
		expect(workerRes.baselineUpdated).toBe(true);
		expect(workerRes.nextChangesBaseline).toBeDefined();
		expect(workerRes.text).toContain("TEAM");
		expect(workerRes.text).toContain("REQUIRES ATTENTION");
		expect(workerRes.text).toContain("wf-mgr1");
		expect(workerRes.text).toContain("DELIVERY");
		expect(workerRes.text).toContain("sub-zero");
		expect(workerRes.text).toContain("0 ready");
		expect(workerRes.text).toContain("VERIFICATION");
		expect(workerRes.text).toContain(mgrBgId);
		expect(workerRes.text).toContain("CHANGES SINCE LAST VIEW");
		expect(workerRes.text).toContain("+ 1 delivery");
		expect(workerRes.text).toContain("ORCHESTRATION");
		expect(hostMgrJson.orchestration).toEqual(rackMgrJson.orchestration);
	} finally {
		rt.runBgTask("boss", { action: "cancel", id: runningBgId });
		resetDiskMemberWfChangesBaseline(paths.root, "mmgr");
	}
});

it("orchestration stats: computes single/multi-node topology, automatic gates/retries, manual rework rounds, peak concurrency, and active-task windowing", () => {
	// Empty stats omit the text block cleanly while still producing a complete JSON object.
	const empty = computeOrchestrationStats({
		directMembers: 3,
		ownedLiveWorkflows: [],
		ownedArchivedWorkflows: [],
		actionableTaskCount: 0,
	});
	expect(empty).toEqual({
		window: "team_history",
		directMembers: 3,
		activeWorkflows: 0,
		awaitingSettlement: 0,
		pendingDecisions: 0,
		topology: { singleNode: 0, multiNode: 0, automaticGates: 0, automaticRetries: 0 },
		manualReworkRounds: 0,
		peakOpenWorkflows: 0,
	});
	expect(renderOrchestrationSection(empty)).toBeUndefined();

	const makeLive = (
		id: string,
		status: GraphWorkflowRecord["status"],
		createdAt: number,
		opts: {
			multi?: boolean;
			reworkCount?: number;
			loopRuns?: number;
			priorRoundLoopRuns?: number;
			sharedGroup?: boolean;
		} = {},
	): GraphWorkflowRecord => ({
		version: 3,
		id,
		owner: "boss",
		ownerDepartment: "",
		round: (opts.reworkCount ?? 0) + 1,
		reworkCount: opts.reworkCount ?? 0,
		contributors: ["w1"],
		entryNodes: ["work"],
		outputNodes: [opts.multi ? "check" : "work"],
		status,
		nodes: opts.multi
			? {
					work: { id: "work", kind: "agent", target: "w1", state: "done", pipe: "summary", activations: 2, updatedAt: createdAt + 10 },
					check: { id: "check", kind: "run", run: ["true"], state: status === "running" ? "running" : "done", pipe: "summary", activations: 2, updatedAt: createdAt + 20 },
				}
			: {
					work: { id: "work", kind: "agent", target: "w1", state: status === "running" ? "running" : "done", pipe: "summary", activations: 1, updatedAt: createdAt + 10 },
				},
		nodeOrder: opts.multi ? ["work", "check"] : ["work"],
		edges: opts.multi
			? opts.sharedGroup
				? [
						{ id: "e1", from: "check", to: "work", when: "fail", back: true, max: 3, loopGroup: "g1" },
						{ id: "e2", from: "check", to: "work", when: "always", back: true, max: 3, loopGroup: "g1" },
					]
				: [{ id: "e1", from: "check", to: "work", when: "fail", back: true, max: 3 }]
			: [],
		edgeStates: opts.multi
			? opts.sharedGroup
				? { e1: { token: "none", runs: opts.loopRuns ?? 0 }, e2: { token: "none", runs: opts.loopRuns ?? 0 } }
				: { e1: { token: "none", runs: opts.loopRuns ?? 0 } }
			: {},
		...(opts.sharedGroup && opts.loopRuns ? { loopGroupStates: { g1: { runs: opts.loopRuns } } } : {}),
		...(opts.priorRoundLoopRuns
			? {
					roundsHistory: [
						{
							round: 1,
							startedAt: createdAt,
							endedAt: createdAt + 100,
							status: "awaiting_settlement",
							nodeSummary: [],
							loopRuns: opts.priorRoundLoopRuns,
						},
					],
				}
			: {}),
		edgeSeq: opts.multi ? 1 : 0,
		activitySeq: 1,
		createdAt,
		roundStartedAt: createdAt,
		updatedAt: createdAt + 50,
	});

	const makeArchived = (
		id: string,
		createdAt: number,
		finishedAt: number,
		opts: {
			multi?: boolean;
			reworkCount?: number;
			loopRuns?: number;
			priorRoundLoopRuns?: number;
			legacyEdgeRuns?: number;
		} = {},
	): GraphWorkflowHistoryRecord => ({
		version: 3,
		id,
		owner: "boss",
		ownerDepartment: "",
		round: (opts.reworkCount ?? 0) + 1,
		reworkCount: opts.reworkCount ?? 0,
		contributors: ["w1"],
		status: "completed",
		nodeCount: opts.multi ? 3 : 1,
		edgeCount: opts.multi ? 2 : 0,
		createdAt,
		finishedAt,
		nodeSummary: opts.multi
			? [
					{ id: "work", kind: "agent", state: "done", activations: 1 },
					{ id: "g1", kind: "run", state: "done", activations: 1 },
					{ id: "g2", kind: "run", state: "done", activations: 1 },
				]
			: [{ id: "work", kind: "agent", state: "done", activations: 1 }],
		...(opts.priorRoundLoopRuns
			? {
					roundsHistory: [
						{
							round: 1,
							startedAt: createdAt,
							endedAt: createdAt + 10,
							status: "awaiting_settlement",
							nodeSummary: [],
							loopRuns: opts.priorRoundLoopRuns,
						},
					],
				}
			: {}),
		...(opts.loopRuns !== undefined ? { loopRuns: opts.loopRuns } : {}),
		...(opts.legacyEdgeRuns !== undefined
			? {
					topology: {
						entryNodes: ["work"],
						outputNodes: ["g2"],
						nodes: { work: { target: "w1" }, g1: { run: ["true"] }, g2: { run: ["true"] } },
						edges: [{ from: "g1", to: "work", when: "fail", back: true, max: 3, runs: opts.legacyEdgeRuns }],
					},
				}
			: {}),
	});

	// Windowed at t=1000: old-1 [100, 500] excluded; arch-1 [1000, 1200], arch-2 [1200, 1400] (touching, not overlapping),
	// arch-zero [1300, 1300] (zero-duration), live-1 [1100, inf], live-2 [1250, inf].
	// Concurrent count timeline:
	//   1000: +1 (arch-1) -> 1
	//   1100: +1 (live-1) -> 2
	//   1200: -1 (arch-1), +1 (arch-2) -> 2
	//   1250: +1 (live-2) -> 3
	//   1300: +1 (arch-zero), -1 (arch-zero) -> 4 (peak!) -> 3
	//   1400: -1 (arch-2) -> 2
	const stats = computeOrchestrationStats({
		directMembers: 5,
		ownedLiveWorkflows: [
			makeLive("live-1", "running", 1100, { multi: true, reworkCount: 2, loopRuns: 2, priorRoundLoopRuns: 1, sharedGroup: true }),
			makeLive("live-2", "awaiting_settlement", 1250, { multi: false, reworkCount: 1 }),
		],
		ownedArchivedWorkflows: [
			makeArchived("old-1", 100, 500, { multi: false, reworkCount: 4 }),
			makeArchived("arch-1", 1000, 1200, { multi: true, reworkCount: 1, loopRuns: 3, priorRoundLoopRuns: 2 }),
			makeArchived("arch-2", 1200, 1400, { multi: true, legacyEdgeRuns: 1 }),
			makeArchived("arch-zero", 1300, 1300, { multi: false }),
		],
		actionableTaskCount: 1,
		windowSince: 1000,
	});

	expect(stats).toEqual({
		window: "current_task",
		windowSince: 1000,
		directMembers: 5,
		activeWorkflows: 1,
		awaitingSettlement: 1,
		pendingDecisions: 2, // 1 awaiting_settlement + 1 actionable standalone task
		topology: {
			singleNode: 2, // live-2 + arch-zero (old-1 excluded by window)
			multiNode: 3, // live-1 + arch-1 + arch-2
			automaticGates: 5, // live-1 (1) + arch-1 (2) + arch-2 (2)
			automaticRetries: 9, // live-1 (2 shared once + 1 prior) + arch-1 (3 + 2 prior) + arch-2 (1 legacy)
		},
		manualReworkRounds: 4, // live-1 (2) + live-2 (1) + arch-1 (1)
		peakOpenWorkflows: 4,
	});

	const rendered = renderOrchestrationSection(stats)!;
	expect(rendered).toContain("ORCHESTRATION (current task)");
	expect(rendered).toContain("Direct members");
	expect(rendered).toContain("Single-node");
	expect(rendered).toContain("Multi-node");
	expect(rendered).toContain("Automatic gates");
	expect(rendered).toContain("Automatic retries");
	expect(rendered).toContain("Manual rework rounds");
	expect(rendered).toContain("Peak open workflows");
});

it('get_wf({ section: "decisions" }) exposes symmetric ORCHESTRATION stats across Host (Boss & Manager) and Rack scoped to active task window', async () => {
	const dir = freshTemplateRepo("orch-decisions");
	tmpDirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	runtimes.push(rt);
	rt.pool.runTask = async () => ({ status: "done", text: "done" });

	const hired = await rt.hire([
		{ name: "w1", codename: "Ada", role: "worker", department: "" },
		{ name: "w2", codename: "Bo", role: "worker", department: "" },
		{ name: "m1", codename: "Mia", role: "manager", department: "eng" },
		{ name: "e1", codename: "Eli", role: "worker", department: "eng" },
	]);
	expect(hired.ok, hired.message).toBe(true);

	const now = Date.now();
	// Seed an older archived boss workflow BEFORE the active root task (must be excluded once root task starts).
	archiveWorkflowRecord(paths, {
		version: 3,
		id: "wf-old-boss",
		owner: "boss",
		ownerDepartment: "",
		round: 1,
		reworkCount: 3,
		contributors: ["w1"],
		status: "completed",
		nodeCount: 1,
		edgeCount: 0,
		createdAt: now - 60_000,
		finishedAt: now - 50_000,
		nodeSummary: [{ id: "work", kind: "agent", state: "done", activations: 1 }],
	});

	// Create active Boss root task -> bounds Boss's ORCHESTRATION window to `current_task`.
	const root = await rt.createTask("boss", "Ship feature cleanly");
	expect(root.taskId).toBeTruthy();

	// Archive one recent boss single-node workflow and one manager multi-node workflow (with gate & loopRuns).
	archiveWorkflowRecord(paths, {
		version: 3,
		id: "wf-boss-arch",
		owner: "boss",
		ownerDepartment: "",
		round: 2,
		reworkCount: 1,
		contributors: ["w1"],
		status: "completed",
		nodeCount: 1,
		edgeCount: 0,
		createdAt: now + 10,
		finishedAt: now + 20,
		nodeSummary: [{ id: "work", kind: "agent", state: "done", activations: 1 }],
	});
	archiveWorkflowRecord(paths, {
		version: 3,
		id: "wf-mgr-arch",
		owner: "m1",
		ownerDepartment: "eng",
		round: 1,
		reworkCount: 0,
		contributors: ["e1"],
		status: "completed",
		nodeCount: 2,
		edgeCount: 2,
		createdAt: now + 10,
		finishedAt: now + 30,
		loopRuns: 2,
		nodeSummary: [
			{ id: "work", kind: "agent", state: "done", activations: 1 },
			{ id: "gate", kind: "run", state: "done", activations: 3 },
		],
	});

	// Seed one live awaiting_settlement boss workflow and one live running manager workflow.
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		ledger.workflows["wf-boss-live"] = {
			version: 3,
			id: "wf-boss-live",
			owner: "boss",
			ownerDepartment: "",
			round: 1,
			reworkCount: 0,
			contributors: ["w2"],
			entryNodes: ["work"],
			outputNodes: ["work"],
			status: "awaiting_settlement",
			nodes: { work: { id: "work", kind: "agent", target: "w2", state: "done", pipe: "summary", activations: 1, updatedAt: now + 25 } },
			nodeOrder: ["work"],
			edges: [],
			edgeStates: {},
			edgeSeq: 0,
			activitySeq: 1,
			createdAt: now + 15,
			roundStartedAt: now + 15,
			updatedAt: now + 25,
		};
		ledger.workflows["wf-mgr-live"] = {
			version: 3,
			id: "wf-mgr-live",
			owner: "m1",
			ownerDepartment: "eng",
			round: 1,
			reworkCount: 0,
			contributors: ["e1"],
			entryNodes: ["work"],
			outputNodes: ["work"],
			status: "running",
			nodes: { work: { id: "work", kind: "agent", target: "e1", state: "running", pipe: "summary", activations: 1, updatedAt: now + 20 } },
			nodeOrder: ["work"],
			edges: [],
			edgeStates: {},
			edgeSeq: 0,
			activitySeq: 1,
			createdAt: now + 20,
			roundStartedAt: now + 20,
			updatedAt: now + 20,
		};
		markDirty();
	});

	try {
		const bossJson = JSON.parse(rt.getWfText("boss", { section: "decisions", format: "json" })) as GetWfJsonSnapshot;
		expect(bossJson.orchestration?.window).toBe("current_task");
		expect(bossJson.orchestration?.directMembers).toBe(3); // w1, w2, m1 (e1 is inside eng)
		expect(bossJson.orchestration?.activeWorkflows).toBe(0);
		expect(bossJson.orchestration?.awaitingSettlement).toBe(1);
		expect(bossJson.orchestration?.pendingDecisions).toBe(1);
		expect(bossJson.orchestration?.topology).toEqual({
			singleNode: 2, // wf-boss-arch + wf-boss-live (wf-old-boss excluded; wf-mgr-* excluded)
			multiNode: 0,
			automaticGates: 0,
			automaticRetries: 0,
		});
		expect(bossJson.orchestration?.manualReworkRounds).toBe(1);
		expect(bossJson.orchestration?.peakOpenWorkflows).toBe(2); // arch [now+10, now+20] overlaps live [now+15, inf]

		const bossCompact = rt.getWfText("boss", { section: "decisions", detail: "compact" });
		expect(bossCompact).toContain("ORCHESTRATION (current task)");
		expect(bossCompact).toContain("Manual rework rounds");

		const bossStandard = rt.getWfText("boss", { section: "decisions" });
		expect(bossStandard).toContain("ORCHESTRATION (current task)");

		// Manager Host vs Rack exact parity (m1 has no active manager task -> team_history window, sees only eng workflows).
		resetDiskMemberWfChangesBaseline(paths.root, "m1");
		const hostMgrJson = JSON.parse(rt.getWfText("m1", { section: "decisions", format: "json" })) as GetWfJsonSnapshot;
		const rackMgrJson = JSON.parse(
			readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "decisions", undefined, undefined, "json"),
		) as GetWfJsonSnapshot;
		expect(hostMgrJson.orchestration).toEqual({
			window: "team_history",
			directMembers: 1, // e1
			activeWorkflows: 1,
			awaitingSettlement: 0,
			pendingDecisions: 0,
			topology: {
				singleNode: 1, // wf-mgr-live
				multiNode: 1, // wf-mgr-arch
				automaticGates: 1, // gate node in wf-mgr-arch
				automaticRetries: 2, // loopRuns in wf-mgr-arch
			},
			manualReworkRounds: 0,
			peakOpenWorkflows: 2, // arch [now+10, now+30] overlaps live [now+20, inf]
		});
		expect(rackMgrJson.orchestration).toEqual(hostMgrJson.orchestration);

		const rackMgrCompact = runMemberTasksRequest({
			stewardRoot: paths.root,
			memberName: "m1",
			role: "manager",
			generation: 1,
			section: "decisions",
			detail: "compact",
		}).text;
		expect(rackMgrCompact).toContain("ORCHESTRATION\n");
		expect(rackMgrCompact).toContain("Automatic gates");
		expect(rackMgrCompact).toContain("Automatic retries");
	} finally {
		resetDiskMemberWfChangesBaseline(paths.root, "m1");
	}
});
