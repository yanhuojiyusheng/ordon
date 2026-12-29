
import { mkdtempSync, rmSync, } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ordonPaths } from "../../src/project/paths.js";
import { classifyTriggerFromMessages } from "../../src/rack/trace-extract.js";
import { createDepartment } from "../../src/team/department.js";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import {
	buildCapacityFooter,
	FooterDeltaTracker,
	formatReadyQueue,
	planCapacityFooter,
	stripCapacityFooter,
	type CapacityBgTaskView,
	type CapacityTaskView,
} from "../../src/workflow/capacity.js";
import { isNotificationStillValid, pruneQueuedNotification, type QueuedFollowUp } from "../../src/workflow/followup-batch.js";
import { OrdonRuntime } from "../../src/workflow/runtime.js";
import { freshTemplateRepo } from "../helpers/fixture.ts";

const tmpDirs: string[] = [];
const runtimes: OrdonRuntime[] = [];

afterEach(async () => {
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

function freshGitRepo(prefix: string): string {
	const dir = freshTemplateRepo(prefix, { branch: "master", files: { "README.md": "# test\n" }, userName: "Test User", userEmail: "test@example.com" });
	tmpDirs.push(dir);
	return dir;
}

function makeDirectTeam() {
	const dir = mkdtempSync(join(tmpdir(), "ordon-delta-cap-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "bai", codename: "Bai", role: "worker", department: "" },
		{ name: "yan", codename: "Yan", role: "worker", department: "" },
		{ name: "mu", codename: "Mu", role: "worker", department: "" },
		{ name: "chen", codename: "Chen", role: "reviewer", department: "" },
		{ name: "ning", codename: "Ning", role: "reviewer", department: "" },
	]);
	saveTeam(paths, team);
	return team;
}

it("delta footer: distinguishes queued bg tasks and re-emits capacity when queued becomes running", () => {
	const team = makeDirectTeam();
	const delta = new FooterDeltaTracker();
	const t0 = 1_000_000;
	const queuedBg: CapacityBgTaskView = {
		id: "bg-1",
		label: "pnpm check",
		command: "pnpm check",
		status: "queued",
		queuePosition: 1,
		startedAt: t0 - 30_000,
		lastOutputAt: t0 - 30_000,
	};

	const wake1 = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: [],
		runningBgTasks: [queuedBg],
		now: t0,
		deltaTracker: delta,
	});
	expect(wake1).toContain("BG 1 queued (bg-1: pnpm check ");
	expect(wake1).toContain("queued");

	const wake2 = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: [],
		runningBgTasks: [queuedBg],
		now: t0 + 15_000,
		deltaTracker: delta,
	});
	expect(wake2).toBe("");

	const wake3 = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: [],
		runningBgTasks: [{ ...queuedBg, status: "running" }],
		now: t0 + 20_000,
		deltaTracker: delta,
	});
	expect(wake3).toContain("[Capacity]");
	expect(wake3).toContain("BG 1 (bg-1: pnpm check ");
	expect(wake3).not.toContain("queued");
});

it("delta footer: omits unchanged [Capacity]/[READY], emits compact [READY delta] for changes, ignores ticking durations, and edge-dedupes [Hint]", () => {
	const team = makeDirectTeam();
	const delta = new FooterDeltaTracker();
	const t0 = 1_000_000;

	const bgRun: CapacityBgTaskView = {
		id: "bg-1",
		label: "pnpm check",
		command: "pnpm check",
		startedAt: t0 - 30_000,
	};

	const tasksWake1: CapacityTaskView[] = [
		{
			taskId: "t-101",
			target: "bai",
			assigner: "boss",
			state: "pending_review",
			title: "Fix approval parse",
			reportedDone: true,
			deliverableVersion: 1,
			hasWorktree: true,
			deliverableDiffStat: { files: 2, added: 44, deleted: 7 },
			deliverableVerifySummary: "17 tests passed",
			createdAt: t0 - 120_000,
		},
		{
			taskId: "t-102",
			target: "yan",
			assigner: "boss",
			state: "pending_review",
			title: "Fix temp release",
			reportedDone: true,
			deliverableVersion: 1,
			hasWorktree: true,
			deliverableDiffStat: { files: 1, added: 12, deleted: 3 },
			createdAt: t0 - 100_000,
		},
		{
			taskId: "t-rev-102",
			target: "chen",
			assigner: "boss",
			state: "active",
			reviewOf: "t-102",
			reviewOfVersion: 1,
			createdAt: t0 - 60_000,
			startedAt: t0 - 60_000,
		},
		{
			taskId: "t-103",
			target: "mu",
			assigner: "boss",
			state: "active",
			title: "Board validation",
			createdAt: t0 - 40_000,
			startedAt: t0 - 40_000,
		},
	];

	// 1) First wake: full compact [Capacity] + full [READY] (zero soft [Hint])
	const wake1 = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: tasksWake1,
		runningBgTasks: [bgRun],
		now: t0,
		deltaTracker: delta,
	});
	expect(wake1).toContain("[Capacity] W 1/3 (idle: bai, yan) \u00b7 R 1/2 (idle: ning) \u00b7 BG 1 (bg-1: pnpm check \u00b7 30.0s)");
	expect(wake1).not.toContain("awaiting_acceptance:");
	expect(wake1).not.toContain("reviewing:");
	expect(wake1).toContain("\n[READY]\nACCEPT (1)\n  t-101  bai  Fix approval parse  v1  wt:+44/-7  17 tests passed\nREVIEWING (1)\n  t-102  yan  Fix temp release  v1  chen \u00b7 1m0s");
	expect(wake1).not.toContain("[Hint]");

	// 2) Second wake 75 seconds later with IDENTICAL state (only ticking bg & reviewing durations changed):
	//    [Capacity], [READY], and [Hint] are ALL omitted -> 0 bytes!
	const wake2 = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: tasksWake1,
		runningBgTasks: [bgRun],
		now: t0 + 75_000,
		deltaTracker: delta,
	});
	expect(wake2).toBe("");

	// 3) Third wake: `mu` delivers t-103 -> capacity changes (W 0/3) + [READY delta] shows ONLY + ACCEPT t-103
	//    (t-101 and t-102 are NOT repeated!), and [Hint] fires once because t-103 is a newly unreviewed worktree.
	const tasksWake3: CapacityTaskView[] = [
		...tasksWake1.slice(0, 3),
		{
			...tasksWake1[3]!,
			state: "pending_review",
			reportedDone: true,
			deliverableVersion: 1,
			hasWorktree: true,
			deliverableDiffStat: { files: 2, added: 35, deleted: 4 },
		},
	];
	const wake3 = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: tasksWake3,
		runningBgTasks: [bgRun],
		now: t0 + 90_000,
		deltaTracker: delta,
	});
	expect(wake3).toContain("[Capacity] W 0/3 (idle: bai, yan, mu) \u00b7 R 1/2 (idle: ning)");
	expect(wake3).toContain("[READY \u0394] B:0 \u00b7 A:2 \u00b7 R:1");
	expect(wake3).toContain("  + ACCEPT  t-103  mu  Board validation  v1  wt:+35/-4");
	expect(wake3).not.toContain("t-101");
	expect(wake3).not.toContain("t-102");
	expect(wake3).not.toContain("[Hint]");

	// 4) Fourth wake: `chen` approves t-102 (REVIEWING -> ACCEPT with Review passed) and bg-1 finishes.
	//    [Hint] does NOT re-fire because t-101 and t-103 were already hinted and t-102 is reviewed!
	const tasksWake4: CapacityTaskView[] = [
		tasksWake3[0]!,
		{
			...tasksWake3[1]!,
			reviewVerdict: {
				status: "accepted",
				reviewer: "chen",
				reviewerLabel: "Chen",
				reviewTaskId: "t-rev-102",
				forVersion: 1,
				summary: "Accepted cleanly",
				at: t0 + 110_000,
			},
		},
		tasksWake3[3]!,
	];
	const wake4 = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: tasksWake4,
		runningBgTasks: [],
		now: t0 + 115_000,
		deltaTracker: delta,
	});
	expect(wake4).toContain("[Capacity] W 0/3 (idle: bai, yan, mu) \u00b7 R 0/2 (idle: chen, ning)");
	expect(wake4).not.toContain("BG ");
	expect(wake4).toContain("[READY \u0394] B:0 \u00b7 A:3 \u00b7 R:0");
	expect(wake4).toContain("  + ACCEPT  t-102  yan  Fix temp release  v1  wt:+12/-3  Review passed (chen)");
	expect(wake4).not.toContain("t-101");
	expect(wake4).not.toContain("t-103");
	expect(wake4).not.toContain("[Hint]");

	// 5) Fifth wake: Boss closes t-101 & t-103 and assigns t-104 to bai (active, no blocker), leaving t-102 reviewed in ACCEPT.
	//    Since capacity changed (bai busy -> W 1/3) with NO newly idle staff and NO unreviewed accept/blocker/hint/alert,
	//    idle member names are omitted for compactness (`W 1/3 · R 0/2`)!
	const tasksWake5: CapacityTaskView[] = [
		tasksWake4[1]!,
		{
			taskId: "t-104",
			target: "bai",
			assigner: "boss",
			state: "active",
			title: "Follow-up docs",
			createdAt: t0 + 120_000,
			startedAt: t0 + 120_000,
		},
	];
	const wake5 = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: tasksWake5,
		now: t0 + 130_000,
		deltaTracker: delta,
	});
	expect(wake5).toContain("[Capacity] W 1/3 \u00b7 R 0/2");
	expect(wake5).not.toContain("(idle:");
	expect(wake5).toContain("[READY \u0394] B:0 \u00b7 A:1 \u00b7 R:0");
	expect(wake5).toContain("  - ACCEPT  t-101");
	expect(wake5).toContain("  - ACCEPT  t-103");
	expect(wake5).not.toContain("t-102");

	// 6) Sixth wake: bai reports a blocker on t-104 -> new BLOCKED immediately surfaces in FULL,
	//    while unchanged [Capacity] is omitted!
	const tasksWake6: CapacityTaskView[] = [
		tasksWake5[0]!,
		{
			...tasksWake5[1]!,
			lastBlockerText: "Waiting for schema choice",
		},
	];
	const wake6 = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: tasksWake6,
		now: t0 + 140_000,
		deltaTracker: delta,
	});
	expect(wake6).not.toContain("[Capacity]");
	expect(wake6).toBe(
		"\n\n[READY \u0394] B:1 \u00b7 A:1 \u00b7 R:0\n  + BLOCKED  t-104  bai  Follow-up docs  blocker: Waiting for schema choice",
	);

	// 7) `get_task({ section: "ready" })` (`formatReadyQueue`) stays full & uncapped without mutating delta state
	const onDemand = formatReadyQueue({ owner: "boss", team, tasks: tasksWake6, now: t0 + 145_000 });
	expect(onDemand).toContain("[READY]");
	expect(onDemand).toContain("BLOCKED (1)");
	expect(onDemand).toContain("ACCEPT (1)");
	expect(onDemand).toContain("t-102");
	expect(onDemand).toContain("t-104");
	expect(onDemand).toContain("[Capacity] W 1/3 (idle: yan, mu) \u00b7 R 0/2 (idle: chen, ning)");

	// 8) Compaction reset (`delta.reset("boss")`) or `forceFull: true` restores a complete baseline snapshot
	delta.reset("boss");
	const afterReset = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: tasksWake6,
		now: t0 + 150_000,
		deltaTracker: delta,
	});
	expect(afterReset).toContain("[Capacity] W 1/3 (idle: yan, mu) \u00b7 R 0/2 (idle: chen, ning)");
	expect(afterReset).toContain("[READY]\nBLOCKED (1)\n");
	expect(afterReset).toContain("ACCEPT (1)\n");

	const forcedFull = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: tasksWake6,
		now: t0 + 160_000,
		deltaTracker: delta,
		forceFull: true,
	});
	expect(forcedFull).toContain("[Capacity]");
	expect(forcedFull).toContain("[READY]\nBLOCKED (1)\n");
});

it("delta lease rollback: release() preserves pending baseline, delta, and [Hint] edges for retry", () => {
	const team = makeDirectTeam();
	const delta = new FooterDeltaTracker();
	const now = 2_000_000;
	const tasks: CapacityTaskView[] = [
		{
			taskId: "t-201",
			target: "bai",
			assigner: "boss",
			state: "pending_review",
			title: "Auth guard",
			reportedDone: true,
			deliverableVersion: 1,
			hasWorktree: true,
			createdAt: now - 30_000,
		},
	];

	const firstAttempt = planCapacityFooter({ owner: "boss", team, tasks, now, deltaTracker: delta });
	expect(firstAttempt.footer).toContain("[Capacity]");
	expect(firstAttempt.footer).toContain("[READY]");
	expect(firstAttempt.footer).not.toContain("[Hint]");

	// Simulate send refusal: release() MUST leave baseline uncommitted so retry emits identical footer
	firstAttempt.release();

	const retryAttempt = planCapacityFooter({ owner: "boss", team, tasks, now: now + 1_000, deltaTracker: delta });
	expect(retryAttempt.footer).toBe(firstAttempt.footer);
	retryAttempt.commit();

	// After commit, identical state emits empty footer (0 chars)
	const thirdAttempt = planCapacityFooter({ owner: "boss", team, tasks, now: now + 2_000, deltaTracker: delta });
	expect(thirdAttempt.footer).toBe("");
});

it("stripCapacityFooter and trace-extract handle delta-led, hint-led, and tail-alert-led footers cleanly", () => {
	const deltaOnly =
		"Body line\n\n[READY \u0394] B:1 \u00b7 A:2 \u00b7 R:0\n  + BLOCKED  t-1  bai  blocker: need input\n[Hint] Idle reviewer capacity (chen) while 1 delivered worktree(s) await acceptance";
	expect(stripCapacityFooter(deltaOnly)).toBe("Body line");

	const hintOnly = "Body line\n\n[Hint] Idle reviewer capacity (chen) while 1 delivered worktree(s) await acceptance";
	expect(stripCapacityFooter(hintOnly)).toBe("Body line");

	const tailOnly = "Body line\n\n[Tail-alert] t-1 awaits your acceptance";
	expect(stripCapacityFooter(tailOnly)).toBe("Body line");

	const standaloneDeltaTail =
		"[READY \u0394] B:0 \u00b7 A:1 \u00b7 R:0\n  + ACCEPT  t-1  bai  v1  wt:+5/-1\n[Tail-alert] t-1 awaits your acceptance";
	expect(stripCapacityFooter(standaloneDeltaTail)).toBe("");

	expect(classifyTriggerFromMessages([{ role: "user", content: standaloneDeltaTail }])).toEqual({
		kind: "receipt",
		from: "tail_alert",
	});
});

it("footer token savings: steady-state delta wake is >70% shorter than full baseline on a 10-member team", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-delta-savings-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "" },
		{ name: "w2", codename: "W2", role: "worker", department: "" },
		{ name: "w3", codename: "W3", role: "worker", department: "" },
		{ name: "w4", codename: "W4", role: "worker", department: "" },
		{ name: "w5", codename: "W5", role: "worker", department: "" },
		{ name: "w6", codename: "W6", role: "worker", department: "" },
		{ name: "r1", codename: "R1", role: "reviewer", department: "" },
		{ name: "r2", codename: "R2", role: "reviewer", department: "" },
		{ name: "r3", codename: "R3", role: "reviewer", department: "" },
		{ name: "r4", codename: "R4", role: "reviewer", department: "" },
	]);
	saveTeam(paths, team);

	const delta = new FooterDeltaTracker();
	const now = 3_000_000;
	const baseTasks: CapacityTaskView[] = [1, 2, 3, 4].map((n) => ({
		taskId: `t-00${n}`,
		target: `w${n}`,
		assigner: "boss",
		state: "pending_review",
		title: `Implement subsystem ${n}`,
		reportedDone: true,
		deliverableVersion: 1,
		hasWorktree: true,
		deliverableDiffStat: { files: 3, added: 50 + n, deleted: 10 },
		deliverableVerifySummary: `vitest subsystem-${n} -> 24/24 passed`,
		createdAt: now - (5 - n) * 60_000,
	}));

	const fullBaseline = buildCapacityFooter({ owner: "boss", team, tasks: baseTasks, now, deltaTracker: delta });
	const unchangedDelta = buildCapacityFooter({ owner: "boss", team, tasks: baseTasks, now: now + 10_000, deltaTracker: delta });
	const oneNewDelivery = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: [
			...baseTasks,
			{
				taskId: "t-005",
				target: "w5",
				assigner: "boss",
				state: "pending_review",
				title: "Implement subsystem 5",
				reportedDone: true,
				deliverableVersion: 1,
				hasWorktree: false,
				deliverableVerifySummary: "vitest subsystem-5 -> 8/8 passed",
				createdAt: now + 15_000,
			},
		],
		now: now + 20_000,
		deltaTracker: delta,
	});

	expect(unchangedDelta).toBe("");
	expect(oneNewDelivery).toContain("[READY \u0394] B:0 \u00b7 A:5 \u00b7 R:0");
	expect(oneNewDelivery.length).toBeLessThan(fullBaseline.length * 0.3);
});

it("bg_complete guard & runtime E2E: inspecting finished bg_task status evicts queued completion receipt and suppresses duplicates; manager compaction resets delta baseline", async () => {
	// Unit-level guard verification
	const bgItem: QueuedFollowUp = {
		text: "[BG TASK COMPLETE] bg-1 \u00b7 check \u00b7 2s (exit 0)",
		taskId: "bg-1",
		guard: { category: "bg_complete", taskId: "bg-1", emittedAt: 1000 },
	};
	const emptyTasks = new Map<string, never>();
	expect(isNotificationStillValid(bgItem.guard, emptyTasks, { acknowledgedBgTasks: new Set() })).toBe(true);
	expect(isNotificationStillValid(bgItem.guard, emptyTasks, { acknowledgedBgTasks: new Set(["bg-1"]) })).toBe(false);
	expect(pruneQueuedNotification(bgItem, emptyTasks, undefined, { acknowledgedBgTasks: new Set(["bg-1"]) }).keep).toBeUndefined();

	// Runtime E2E: Boss running while bg-1 finishes -> Boss checks bg_task({ action: "status", id: "bg-1" }) ->
	// queued [BG TASK COMPLETE] bg-1 is evicted before agent_settled flush, AND manager compression resets delta baseline.
	const dir = freshGitRepo("delta-bg-e2e");
	const bossPayloads: string[] = [];
	const managerInserts: string[] = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-delta-bg",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossPayloads.push(text);
			return true;
		},
	});
	runtimes.push(rt);
	let releaseW1Task: (() => void) | undefined;
	rt.pool.say = async () => {};
	rt.pool.runTask = async (member) => {
		if (member === "w1") {
			await new Promise<void>((resolve) => {
				releaseW1Task = resolve;
			});
		}
		return { status: "done", text: "done" };
	};
	rt.pool.insert = async (member, text) => {
		if (member === "dev-lead") managerInserts.push(text);
		return "";
	};

	let memberEventHandler: ((member: string, event: Record<string, unknown>) => void) | undefined;
	const origOnMemberEvent = rt.pool.onMemberEvent.bind(rt.pool);
	rt.pool.onMemberEvent = (cb) => {
		memberEventHandler = cb as unknown as (member: string, event: Record<string, unknown>) => void;
		return origOnMemberEvent(cb);
	};

	hireMembers(rt.team, rt.paths, [{ name: "dev-lead", codename: "Lead", role: "manager", department: "" }]);
	createDepartment(rt.team, rt.paths, { name: "dev", manager: "dev-lead" });
	hireMembers(rt.team, rt.paths, [{ name: "w1", codename: "W1", role: "worker", department: "dev" }]);
	saveTeam(rt.paths, rt.team);
	rt.start();

	// 1) Boss is running when bg-1 starts and finishes -> receipt is buffered in followUpBatcher
	rt.setBossState("running");
	const started = rt.runBgTask("boss", { action: "start", command: "printf 'ok\\n'", label: "fast check" });
	expect(started.ok, started.text).toBe(true);
	const bgId = started.task!.id;

	// Wait until bg-1 transitions to passed without calling `status` yet (calling `status` is what triggers ack-eviction)
	const deadline = Date.now() + 5_000;
	while (Date.now() < deadline && !rt.runBgTask("boss", { action: "list" }).text.includes("passed")) {
		await new Promise((r) => setTimeout(r, 25));
	}
	expect(rt.runBgTask("boss", { action: "list" }).text).toContain("passed");
	expect(bossPayloads).toHaveLength(0);

	// Boss inspects status of completed bg-1 during the running turn -> evicts queued completion notification
	const statusRes = rt.runBgTask("boss", { action: "status", id: bgId });
	expect(statusRes.ok).toBe(true);
	expect(statusRes.task?.status).toBe("passed");

	// When Boss settles, flushFollowUps must NOT re-deliver [BG TASK COMPLETE] bg-1!
	rt.setBossState("idle", { skipTailWake: true });
	expect(rt.flushFollowUps("boss")).toBe(false);
	expect(bossPayloads.some((p) => p.includes(`[BG TASK COMPLETE] ${bgId}`))).toBe(false);

	// Direct duplicate call to handleBgTaskComplete for the same bgId is also ignored
	(
		rt as unknown as {
			handleBgTaskComplete: (ev: { task: typeof statusRes.task; receiptText: string }) => void;
		}
	).handleBgTaskComplete({
		task: statusRes.task!,
		receiptText: `[BG TASK COMPLETE] ${bgId} duplicate`,
	});
	expect(bossPayloads.some((p) => p.includes("duplicate"))).toBe(false);

	// 2) Manager delta baseline resets when manager emits a compressed turn_trace (compaction / bili compress)
	const w1Task = await rt.createTask("w1", "Implement parser", "dev-lead");
	const delivery = (
		rt as unknown as {
			delivery: {
				deliverReport: (m: (typeof rt.team.members)["w1"], e: Record<string, unknown>) => void;
			};
		}
	).delivery;
	delivery.deliverReport(rt.team.members.w1!, {
		kind: "report",
		generation: 1,
		escalate: false,
		taskId: w1Task.taskId,
		reportKind: "progress",
		text: "first progress",
	});
	await new Promise((r) => setTimeout(r, 10));
	expect(managerInserts).toHaveLength(1);
	expect(managerInserts[0]).toContain("[Capacity]");

	// Second identical progress with unchanged capacity -> [Capacity] omitted!
	delivery.deliverReport(rt.team.members.w1!, {
		kind: "report",
		generation: 1,
		escalate: false,
		taskId: w1Task.taskId,
		reportKind: "progress",
		text: "second progress",
	});
	await new Promise((r) => setTimeout(r, 10));
	expect(managerInserts).toHaveLength(2);
	expect(managerInserts[1]).not.toContain("[Capacity]");

	// Manager session compacts -> real `turn_trace` with `compression.kind !== "none"` resets manager's delta baseline!
	expect(memberEventHandler).toBeDefined();
	memberEventHandler!("dev-lead", {
		kind: "turn_trace",
		generation: 1,
		trace: {
			ts: Date.now(),
			turnIndex: 12,
			trigger: { kind: "receipt", from: "w1" },
			usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 1100 },
			compression: { kind: "pi_compact", beforeMessages: 40, afterMessages: 8 },
		},
	});

	delivery.deliverReport(rt.team.members.w1!, {
		kind: "report",
		generation: 1,
		escalate: false,
		taskId: w1Task.taskId,
		reportKind: "progress",
		text: "post-compact progress",
	});
	await new Promise((r) => setTimeout(r, 10));
	expect(managerInserts).toHaveLength(3);
	expect(managerInserts[2]).toContain("[Capacity]");
	releaseW1Task?.();
});
