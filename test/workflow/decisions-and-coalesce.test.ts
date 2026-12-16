import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { loadConfig, patchConfigFile } from "../../src/project/config.js";
import { stewardPaths } from "../../src/project/paths.js";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.js";
import { hireMembers, saveTeam } from "../../src/team/team.js";
import { DEFAULT_CONFIG } from "../../src/team/types.js";
import { formatSettingsSummary, parseSettingCliAssignment } from "../../src/tui/settings.js";
import {
	FooterDeltaTracker,
	formatDecisionsQueue,
	planCapacityFooter,
	stripCapacityFooter,
	type CapacityTaskView,
} from "../../src/workflow/capacity.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { TaskStore } from "../../src/workflow/task-store.js";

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
			acceptanceState: {
				forVersion: 1,
				stage: "ready",
				checks: [{ command: "pnpm check", ok: true, durationMs: 100 }],
				reviewDecision: "required",
				reviewer: "yu",
				startedAt: now - 5_000,
				updatedAt: now - 1_000,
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
			acceptanceState: {
				forVersion: 1,
				stage: "ready",
				checks: [{ command: "pnpm vitest", ok: true, durationMs: 100 }],
				reviewDecision: "exempt",
				exemptReason: "docs-only",
				startedAt: now - 4_000,
				updatedAt: now - 1_000,
			},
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
			acceptanceState: {
				forVersion: 1,
				stage: "blocked",
				checks: [{ command: "vitest", ok: false, durationMs: 50 }],
				reviewDecision: "optional",
				blockReason: "check failed: vitest",
				startedAt: now - 3_000,
				updatedAt: now - 1_000,
			},
		},
		{
			taskId: "t-04",
			target: "bai",
			assigner: "boss",
			state: "pending_review",
			title: "expand writeScope",
			hasWorktree: true,
			deliverableVersion: 1,
			createdAt: now - 7_000,
			acceptanceState: {
				forVersion: 1,
				stage: "blocked",
				checks: [],
				reviewDecision: "required",
				blockReason: "changes_required by Yu: needs arch call",
				autoReworkEscalationReason: "reviewer escalated to superior (architecture decision)",
				startedAt: now - 2_000,
				updatedAt: now - 1_000,
			},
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
	expect(fullView).toContain("t-01  hai  verification cache  ✓ checks ✓ review [wt]");
	expect(fullView).toContain("t-02  mu  explorer budget  ✓ checks exempt (docs-only) [wt]");
	expect(fullView).toContain('finish_task({ items: [{ taskId: "t-01", merge: true }, { taskId: "t-02", merge: true }] })');
	expect(fullView).toContain("REWORK (1)");
	expect(fullView).toContain("t-03  le  acceptance recovery  check failed: vitest");
	expect(fullView).toContain("NEEDS DECISION (1)");
	expect(fullView).toContain("t-04  bai  expand writeScope");
	expect(fullView).toContain("IN PROGRESS  3 (1 active · 1 reviewing · 1 bg)");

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
	expect(mgrText).toContain('finish_task({ items: [{ taskId: "t-eng-1", merge: true }, { taskId: "t-eng-2", merge: true }] })');
	expect(mgrText).not.toContain("t-boss-1");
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
			acceptanceState: {
				forVersion: 1,
				stage: "ready",
				checks: [{ command: "pnpm check", ok: true, durationMs: 100 }],
				reviewDecision: "exempt",
				exemptReason: "docs-only",
				startedAt: now - 3_000,
				updatedAt: now - 2_000,
			},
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
			acceptanceState: {
				forVersion: 1,
				stage: "ready",
				checks: [{ command: "pnpm check", ok: true, durationMs: 100 }],
				reviewDecision: "exempt",
				exemptReason: "docs-only",
				startedAt: now - 3_000,
				updatedAt: now - 2_000,
			},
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
			acceptanceState: {
				forVersion: 1,
				stage: "ready",
				checks: [{ command: "pnpm check", ok: true, durationMs: 100 }],
				reviewDecision: "required",
				reviewer: "yu",
				startedAt: now - 2_000,
				updatedAt: now - 1_000,
			},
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
	expect(mgrText).not.toContain('{ taskId: "t-conflict"');
	expect(mgrText).toContain('finish_task({ items: [{ taskId: "t-ok-1", merge: true }, { taskId: "t-ok-2", merge: true }, { taskId: "t-sub", merge: true }] })');
});
