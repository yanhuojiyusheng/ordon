import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { departmentBy, moveInto, moveMemberToDirect } from "../../src/team/department.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import {
	appendCapacityFooter,
	buildCapacityFooter,
	FooterDeltaTracker,
	planCapacityFooter,
	stripCapacityFooter,
	TAIL_LONG_TASK_MS,
	type CapacityTaskView,
} from "../../src/workflow/capacity.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { PlanReminderTracker } from "../../src/workflow/task-plan.ts";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function freshGitRepo(tag: string): string {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), `steward-${tag}-`)));
	gitIn(dir, "init", "-b", "master");
	gitIn(dir, "config", "user.email", "test@example.com");
	gitIn(dir, "config", "user.name", "Test");
	writeFileSync(join(dir, ".gitignore"), ".steward-tmp-owner.json\n", "utf8");
	writeFileSync(join(dir, "app.ts"), "export const v = 1;\n", "utf8");
	gitIn(dir, "add", ".gitignore", "app.ts");
	gitIn(dir, "commit", "-m", "init");
	return dir;
}

it("Layer 1 hard guard: enforces <= 1 explorer per department or boss direct tier across hire and dept moves", () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-explorer-cap-")));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);

	// 1) Same batch hiring 2 explorers directly under boss is rejected
	expect(() =>
		hireMembers(team, paths, [
			{ name: "e1", codename: "Echo", role: "explorer", department: "" },
			{ name: "e2", codename: "Nova", role: "explorer", department: "" },
		]),
	).toThrow(/at most 1 explorer/i);

	// 2) 1 explorer under boss + 1 explorer in department "dev" is allowed (separate tiers)
	hireMembers(team, paths, [
		{ name: "e1", codename: "Echo", role: "explorer", department: "" },
		{ name: "lead", codename: "Lin", role: "manager", department: "dev" },
		{ name: "e2", codename: "Nova", role: "explorer", department: "dev" },
	]);
	saveTeam(paths, team);

	// 3) Second explorer in "dev" is rejected
	expect(() =>
		hireMembers(team, paths, [{ name: "e3", codename: "Iris", role: "explorer", department: "dev" }]),
	).toThrow(/department "dev" already has explorer "e2"/i);

	// 4) Second explorer directly under boss is rejected
	expect(() =>
		hireMembers(team, paths, [{ name: "e4", codename: "Mina", role: "explorer", department: "" }]),
	).toThrow(/boss direct tier already has explorer "e1"/i);

	// 5) Moving an explorer across tiers into one that already holds an explorer is rejected
	const devDept = departmentBy(team, "dev")!;
	expect(() => moveInto(team, devDept, team.members.e1!)).toThrow(/department "dev" already has explorer "e2"/i);
	expect(() => moveMemberToDirect(team, team.members.e2!)).toThrow(/boss direct tier already has explorer "e1"/i);
});

it("Layer 1 hard guard: refuses dispatching a reviewer to an active unfrozen worktree before deliver, and allows once delivered", async () => {
	const dir = freshGitRepo("unfrozen-review-guard");
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-unfrozen-review",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};

	hireMembers(rt.team, rt.paths, [
		{ name: "w1", codename: "Ada", role: "worker", department: "" },
		{ name: "r1", codename: "Cora", role: "reviewer", department: "" },
	]);
	saveTeam(rt.paths, rt.team);

	let releaseWorker: (() => void) | undefined;
	rt.pool.runTask = async (member) => {
		if (member === "w1") {
			await new Promise<void>((resolve) => {
				releaseWorker = resolve;
			});
		}
		return { status: "done", text: "done" };
	};

	const writeTask = await rt.createTask("w1", "Implement parser fix", "boss", undefined, { isolate: true });
	// Wait briefly for the isolated worktree to be registered
	await new Promise((r) => setTimeout(r, 40));
	const wt = rt.worktreeOf(writeTask.taskId)!;
	expect(wt).toBeTruthy();

	// Attempting to dispatch reviewer to the live unfrozen worktree path or branch must be refused
	await expect(
		rt.createTask("r1", `Review changes in ${wt.path}`, "boss", undefined, { readOnly: true }),
	).rejects.toThrow(/has not called deliver yet/i);
	await expect(
		rt.createTask("r1", `Review branch ${wt.branch}`, "boss", undefined, { readOnly: true }),
	).rejects.toThrow(/has not called deliver yet/i);

	// Once w1 delivers (freezing the worktree into pending_review), dispatching reviewer succeeds
	const delivered = await rt.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: "del-1",
		generation: 1,
		taskId: writeTask.taskId,
		fields: { summary: "Implemented parser fix." },
		body: "### Summary\nImplemented parser fix.",
		expectedVersion: 1,
	});
	expect(delivered.ok, delivered.text).toBe(true);

	const reviewTask = await rt.createTask("r1", `Review changes in ${wt.path}`, "boss", undefined, { readOnly: true });
	expect(reviewTask.taskId).toBeTruthy();
	releaseWorker?.();
});

it("Layer 2 dynamic [Hint] & Layer 3 slim prompts: surfaces idle reviewers for delivered worktrees, respects direct-chain isolation, round-trips stripCapacityFooter, and keeps prompts under tightened budgets", () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-layer2-hint-")));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Ada", role: "worker", department: "" },
		{ name: "r1", codename: "Cora", role: "reviewer", department: "" },
		{ name: "qa-lead", codename: "Kai", role: "manager", department: "qa" },
		{ name: "qa-rev", codename: "Nora", role: "reviewer", department: "qa" },
	]);
	saveTeam(paths, team);

	const now = 4_000_000;
	const deliveredWorktreeTask: CapacityTaskView = {
		taskId: "t-wt-1",
		target: "w1",
		assigner: "boss",
		state: "pending_review",
		title: "fix parser",
		reportedDone: true,
		deliverableVersion: 1,
		hasWorktree: true,
		deliverableDiffStat: { files: 1, added: 10, deleted: 2 },
		createdAt: now - 5_000,
	};

	// 1) Direct idle reviewer + delivered worktree -> emits `[Hint]` and round-trips stripCapacityFooter
	const withDirectReviewer = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: [deliveredWorktreeTask],
		now,
	});
	expect(withDirectReviewer).toContain("[Hint] Idle reviewer capacity (r1) while 1 delivered worktree(s) await acceptance");
	const wrapped = appendCapacityFooter("Delivery body", { owner: "boss", team, tasks: [deliveredWorktreeTask], now });
	expect(stripCapacityFooter(wrapped)).toBe("Delivery body");
	expect(appendCapacityFooter(wrapped, { owner: "boss", team, tasks: [deliveredWorktreeTask], now })).toBe(wrapped);

	// 2) When direct reviewer is busy, falls back to idle child review department name (never leaking leaf `qa-rev`!)
	const deptOnlyHint = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: [
			deliveredWorktreeTask,
			{ taskId: "t-r1-busy", target: "r1", assigner: "boss", state: "active", createdAt: now - 1_000 },
		],
		now,
	});
	expect(deptOnlyHint).toContain("[Hint] Idle reviewer capacity (qa) while 1 delivered worktree(s) await acceptance");
	expect(deptOnlyHint).not.toContain("qa-rev");

	// 3) When `[Tail-alert]` fires, `[Hint]` is suppressed to prevent stacking noise
	const withTailAlert = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: [{ ...deliveredWorktreeTask, reworkCount: 1, createdAt: now - TAIL_LONG_TASK_MS - 1_000 }],
		now,
	});
	expect(withTailAlert).toContain("[Tail-alert]");
	expect(withTailAlert).not.toContain("[Hint]");

	// 4) Layer 3 slim microkernel prompt budgets stay tight and domain-agnostic (zero hardcoded workflow scripts)
	const bossMd = readFileSync(join(process.cwd(), "src/prompts/boss.md"), "utf8");
	const managerMd = readFileSync(join(process.cwd(), "src/prompts/manager.md"), "utf8");
	const workerMd = readFileSync(join(process.cwd(), "src/prompts/worker.md"), "utf8");
	const reviewerMd = readFileSync(join(process.cwd(), "src/prompts/reviewer.md"), "utf8");
	const explorerMd = readFileSync(join(process.cwd(), "src/prompts/explorer.md"), "utf8");
	expect(bossMd.length).toBeLessThanOrEqual(2000);
	expect(managerMd.length).toBeLessThanOrEqual(2300);
	expect(workerMd.length).toBeLessThanOrEqual(2000);
	expect(reviewerMd.length).toBeLessThanOrEqual(2000);
	expect(explorerMd.length).toBeLessThanOrEqual(1800);
	for (const md of [bossMd, managerMd, workerMd, reviewerMd, explorerMd]) {
		expect(md).not.toContain("Land-and-Split");
		expect(md).not.toMatch(/\bP0\/P1\b/);
	}
	for (const md of [bossMd, managerMd]) {
		expect(md).toContain("bg_task");
		expect(md).toContain("writeScope");
		expect(md).toContain("rework_task");
	}
});

it("Layer 2 stage-aware [Next] cues cover BLOCKED, Land-and-Split, wait(), wrap-up, edge dedupe, and missing-plan reminders", () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-layer2-next-")));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Ada", role: "worker", department: "" },
		{ name: "w2", codename: "Bo", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	const now = 5_000_000;
	const delta = new FooterDeltaTracker();

	// 1) BLOCKED item -> emits BLOCKED [Next], edge-deduped on unchanged repeat, round-trips stripCapacityFooter
	const blockedTask: CapacityTaskView = {
		taskId: "t-blk-1",
		target: "w1",
		assigner: "boss",
		state: "active",
		lastBlockerText: "writeScope blocks editing src/other.ts",
		createdAt: now - 3_000,
	};
	const blk1 = planCapacityFooter({ owner: "boss", team, tasks: [blockedTask], now, deltaTracker: delta });
	blk1.commit();
	expect(blk1.footer).toContain("[Next] Unblock BLOCKED first");
	expect(blk1.footer).toContain("rework_task");
	expect(blk1.footer).toContain("update_task");
	expect(stripCapacityFooter(`Body${blk1.footer}`)).toBe("Body");

	const blkRepeat = planCapacityFooter({ owner: "boss", team, tasks: [blockedTask], now: now + 1_000, deltaTracker: delta });
	blkRepeat.commit();
	expect(blkRepeat.footer).toBe("");

	// 2) ACCEPT with idle worker (no reviewer in team) -> emits Land-and-Split [Next]
	const acceptTask: CapacityTaskView = {
		taskId: "t-acc-1",
		target: "w1",
		assigner: "boss",
		state: "pending_review",
		reportedDone: true,
		deliverableVersion: 1,
		hasWorktree: true,
		createdAt: now - 4_000,
	};
	const acc1 = planCapacityFooter({ owner: "boss", team, tasks: [acceptTask], now: now + 2_000, deltaTracker: delta });
	acc1.commit();
	expect(acc1.footer).toContain("[Next] Land-and-Split: merge verified P0/P1");

	// 3) All workers busy, nothing blocked or awaiting acceptance -> emits wait() [Next]
	const busyTasks: CapacityTaskView[] = [
		{ taskId: "t-b1", target: "w1", assigner: "boss", state: "active", createdAt: now - 2_000 },
		{ taskId: "t-b2", target: "w2", assigner: "boss", state: "active", createdAt: now - 2_000 },
	];
	const waitCue = planCapacityFooter({ owner: "boss", team, tasks: busyTasks, now: now + 3_000, deltaTracker: delta });
	waitCue.commit();
	expect(waitCue.footer).toContain("[Next] Active subtasks are running");
	expect(waitCue.footer).toContain("call wait()");

	// 4) All subtasks closed under active root -> emits wrap-up checklist [Next] once
	const wrapUp = planCapacityFooter({
		owner: "boss",
		team,
		tasks: [{ taskId: "t-root-1", target: "boss", assigner: "user", state: "active", createdAt: now - 60_000 }],
		explorerOpportunity: {
			rootTaskId: "t-root-1",
			completedStaffTasks: 2,
			completedReviews: 1,
			touchedModulesCount: 1,
			totalReworks: 0,
			maxSingleTaskReworks: 0,
			explorerTasksCount: 0,
			openStaffTasks: 0,
		},
		now: now + 4_000,
		deltaTracker: delta,
	});
	wrapUp.commit();
	expect(wrapUp.footer).toContain("[Next] All subtasks under root t-root-1 are closed");
	expect(wrapUp.footer).toContain("finish_task");

	const wrapUpRepeat = planCapacityFooter({
		owner: "boss",
		team,
		tasks: [{ taskId: "t-root-1", target: "boss", assigner: "user", state: "active", createdAt: now - 60_000 }],
		explorerOpportunity: {
			rootTaskId: "t-root-1",
			completedStaffTasks: 2,
			completedReviews: 1,
			touchedModulesCount: 1,
			totalReworks: 0,
			maxSingleTaskReworks: 0,
			explorerTasksCount: 0,
			openStaffTasks: 0,
		},
		now: now + 5_000,
		deltaTracker: delta,
	});
	wrapUpRepeat.commit();
	expect(wrapUpRepeat.footer).toBe("");

	// 5) PlanReminderTracker emits one-shot missing-plan reminder once >=3 subtasks exist under a planless root
	const tracker = new PlanReminderTracker();
	const ctEvent = { toolName: "create_task", isError: false, content: [{ type: "text", text: "Created task" }] };
	expect(
		tracker.maybeBuildMissingPlanReminder(ctEvent, () => ({ rootTaskId: "t-root-1", hasPlan: false, subtaskCount: 2 })),
	).toBeUndefined();
	const firstPlanHint = tracker.maybeBuildMissingPlanReminder(ctEvent, () => ({
		rootTaskId: "t-root-1",
		hasPlan: false,
		subtaskCount: 3,
	}));
	expect(firstPlanHint).toContain("[Plan hint]");
	expect(firstPlanHint).toContain("t-root-1");
	tracker.onTurnEnd();
	tracker.onTurnStart();
	// Same root is reminded at most once.
	expect(
		tracker.maybeBuildMissingPlanReminder(ctEvent, () => ({ rootTaskId: "t-root-1", hasPlan: false, subtaskCount: 4 })),
	).toBeUndefined();
});
