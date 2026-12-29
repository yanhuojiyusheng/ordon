import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ordonPaths } from "../../src/project/paths.js";
import { createDepartment } from "../../src/team/department.js";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import {
	buildCapacityFooter,
	nextTailAlertDueAt,
	TAIL_ACCEPT_WAIT_MS,
	TAIL_BG_SILENT_MS,
	TAIL_LONG_TASK_MS,
	TAIL_NO_PROGRESS_MS,
	TAIL_RECENT_PROGRESS_GRACE_MS,
	TAIL_REVIEW_LONG_MS,
	TAIL_REVIEW_NO_PROGRESS_MS,
	TAIL_REWORK_ROUND_MS,
	TAIL_RUNAWAY_HARD_MULTIPLIER,
	TailAlertTracker,
	type CapacityTaskView,
} from "../../src/workflow/capacity.js";
import { renderDeliverableBody } from "../../src/workflow/deliverable.js";
import { OrdonRuntime } from "../../src/workflow/runtime.js";
import { readTaskHistoryAll } from "../../src/workflow/task-history.js";
import { readTaskLedger } from "../../src/workflow/task-store.js";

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
	for (const dir of tmpDirs.splice(0)) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// Ignore cleanup errors.
		}
	}
});

function buildTeamFixture(prefix: string) {
	const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "" },
		{ name: "w2", codename: "W2", role: "worker", department: "" },
		{ name: "w3", codename: "W3", role: "worker", department: "" },
		{ name: "r1", codename: "R1", role: "reviewer", department: "" },
	]);
	saveTeam(paths, team);
	return { dir, paths, team };
}

it("phase-aware Trigger A: awaiting acceptance uses max(deliveredAt, reviewFinishedAt) instead of total task runtime", () => {
	const { team } = buildTeamFixture("phase-accept");
	const now = 5_000_000;

	// Task worked for 18m and delivered 1m ago -> total age is 19m, but wait-for-acceptance is only 1m -> NO alert!
	const freshDelivered: CapacityTaskView[] = [
		{
			taskId: "t-long-work-fresh-deliver",
			target: "w1",
			assigner: "boss",
			state: "pending_review",
			reportedDone: true,
			deliverableVersion: 1,
			createdAt: now - 20 * 60_000,
			startedAt: now - 19 * 60_000,
			deliveredAt: now - 60_000,
		},
	];
	expect(buildCapacityFooter({ owner: "boss", team, tasks: freshDelivered, now })).not.toContain("[Tail-alert]");
	expect(nextTailAlertDueAt({ owner: "boss", team, tasks: freshDelivered, now })).toBe(
		now - 60_000 + TAIL_ACCEPT_WAIT_MS,
	);

	// Delivered 15m ago, but review only finished 2m ago -> anchor is reviewFinishedAt (2m ago) -> NO alert yet!
	const justReviewed: CapacityTaskView[] = [
		{
			taskId: "t-just-reviewed",
			target: "w1",
			assigner: "boss",
			state: "pending_review",
			reportedDone: true,
			deliverableVersion: 1,
			createdAt: now - 30 * 60_000,
			startedAt: now - 29 * 60_000,
			deliveredAt: now - 15 * 60_000,
			reviewStartedAt: now - 12 * 60_000,
			reviewFinishedAt: now - 2 * 60_000,
		},
	];
	expect(buildCapacityFooter({ owner: "boss", team, tasks: justReviewed, now })).not.toContain("[Tail-alert]");
	expect(nextTailAlertDueAt({ owner: "boss", team, tasks: justReviewed, now })).toBe(
		now - 2 * 60_000 + TAIL_ACCEPT_WAIT_MS,
	);

	// Once 10m have elapsed since reviewFinishedAt -> fires with exact awaiting-acceptance duration!
	const overdue = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: justReviewed,
		now: now + 8 * 60_000,
	});
	expect(overdue).toContain("[Tail-alert] t-just-reviewed awaits your acceptance (awaiting acceptance 10m0s)");
});

it("phase-aware Trigger B: active execution distinguishes recent progress vs silence, rework round age, and blocked dependents", () => {
	const { team } = buildTeamFixture("phase-exec");
	const now = 6_000_000;

	// 1) Running 11m with progress 2m ago -> healthy, NO alert
	const progressing: CapacityTaskView[] = [
		{
			taskId: "t-active-ok",
			target: "w1",
			assigner: "boss",
			state: "active",
			createdAt: now - 11 * 60_000,
			startedAt: now - 11 * 60_000,
			roundStartedAt: now - 11 * 60_000,
			lastProgressAt: now - 2 * 60_000,
		},
	];
	expect(buildCapacityFooter({ owner: "boss", team, tasks: progressing, now })).not.toContain("[Tail-alert]");

	// 2) Running 11m with 10m of silence -> fires immediately on no-progress!
	const silent: CapacityTaskView[] = [
		{
			...progressing[0]!,
			taskId: "t-active-silent",
			lastProgressAt: now - TAIL_NO_PROGRESS_MS,
		},
		{
			taskId: "t-downstream",
			target: "w2",
			assigner: "boss",
			state: "queued",
			waitingDependency: true,
			dependsOn: [{ taskId: "t-active-silent", condition: "merged" }],
			createdAt: now - 5 * 60_000,
		},
	];
	const silentFooter = buildCapacityFooter({ owner: "boss", team, tasks: silent, now });
	expect(silentFooter).toContain("[Tail-alert] Long-tail bottleneck on t-active-silent");
	expect(silentFooter).toContain("no progress 10m0s");
	expect(silentFooter).toContain("blocking 1 waiting task");

	// 3) Running 16m with active progress 1m ago -> fires at 15m and reports both elapsed and last progress
	const longProgressing: CapacityTaskView[] = [
		{
			taskId: "t-long-active",
			target: "w1",
			assigner: "boss",
			state: "active",
			createdAt: now - 16 * 60_000,
			startedAt: now - 16 * 60_000,
			roundStartedAt: now - 16 * 60_000,
			lastProgressAt: now - 60_000,
		},
	];
	const longFooter = buildCapacityFooter({ owner: "boss", team, tasks: longProgressing, now });
	expect(longFooter).toContain("elapsed 16m0s, last progress 1m0s ago");

	// 4) Rework #2 just started 2m ago (original createdAt 30m ago) -> NO false 0s alert!
	const freshRework: CapacityTaskView[] = [
		{
			taskId: "t-rework-2",
			target: "w1",
			assigner: "boss",
			state: "active",
			reworkCount: 2,
			createdAt: now - 30 * 60_000,
			startedAt: now - 29 * 60_000,
			roundStartedAt: now - 2 * 60_000,
			lastProgressAt: now - 60_000,
		},
	];
	expect(buildCapacityFooter({ owner: "boss", team, tasks: freshRework, now })).not.toContain("[Tail-alert]");
	expect(nextTailAlertDueAt({ owner: "boss", team, tasks: freshRework, now })).toBe(
		now - 2 * 60_000 + TAIL_REWORK_ROUND_MS,
	);
	const staleRework = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: freshRework,
		now: now + 3 * 60_000,
	});
	expect(staleRework).toContain("reworks: 2, round 5m0s");
});

it("phase-aware Trigger R and Trigger BG: alerts on long/silent reviews and silent background commands", () => {
	const { team } = buildTeamFixture("phase-rev-bg");
	const now = 7_000_000;
	const tracker = new TailAlertTracker();

	// Review started 3m ago on a subject created 25m ago -> NO alert!
	const freshReviewTasks: CapacityTaskView[] = [
		{
			taskId: "t-sub",
			target: "w1",
			assigner: "boss",
			state: "pending_review",
			reportedDone: true,
			deliverableVersion: 1,
			createdAt: now - 25 * 60_000,
			deliveredAt: now - 4 * 60_000,
			reviewStartedAt: now - 3 * 60_000,
		},
		{
			taskId: "t-rev",
			target: "r1",
			assigner: "boss",
			reviewOf: "t-sub",
			state: "active",
			createdAt: now - 3 * 60_000,
			startedAt: now - 3 * 60_000,
			lastProgressAt: now - 60_000,
		},
	];
	expect(buildCapacityFooter({ owner: "boss", team, tasks: freshReviewTasks, now, alertTracker: tracker })).not.toContain(
		"[Tail-alert]",
	);
	expect(nextTailAlertDueAt({ owner: "boss", team, tasks: freshReviewTasks, now, alertTracker: tracker })).toBe(
		now - 60_000 + TAIL_REVIEW_NO_PROGRESS_MS,
	);

	// Reviewer silent for 8m -> Trigger R fires!
	const silentRevFooter = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: freshReviewTasks,
		now: now + 7 * 60_000,
		alertTracker: tracker,
	});
	expect(silentRevFooter).toContain("[Tail-alert] Review of t-sub by r1 (t-rev: reviewing 10m0s, no progress 8m0s)");
	expect(silentRevFooter).toContain('— check progress via get_wf({ wfId: "t-rev" })');
	expect(silentRevFooter).not.toMatch(/\b(?:get_task|finish_task|create_task|update_task|rework_task|dispatch_task)\b/);

	// Review running 12m even with recent activity -> Trigger R fires on fresh tracker
	const longRevFooter = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: [
			freshReviewTasks[0]!,
			{
				...freshReviewTasks[1]!,
				startedAt: now - TAIL_REVIEW_LONG_MS,
				lastProgressAt: now - 60_000,
			},
		],
		now,
	});
	expect(longRevFooter).toContain("[Tail-alert] Review of t-sub by r1 (t-rev: reviewing 12m0s, last progress 1m0s ago)");
	expect(longRevFooter).toContain('— check progress via get_wf({ wfId: "t-rev" })');
	expect(longRevFooter).not.toMatch(/\b(?:get_task|finish_task|create_task|update_task|rework_task|dispatch_task)\b/);

	// Background verification command: active output -> NO alert; silent >= 5m -> Trigger BG fires!
	expect(
		buildCapacityFooter({
			owner: "boss",
			team,
			tasks: [],
			runningBgTasks: [
				{
					id: "bg-1",
					label: "pnpm check",
					command: "pnpm check",
					startedAt: now - 8 * 60_000,
					lastOutputAt: now - 30_000,
				},
			],
			now,
		}),
	).not.toContain("[Tail-alert]");

	const bgSilentTasks = [
		{
			id: "bg-1",
			label: "pnpm check",
			command: "pnpm check",
			startedAt: now - 8 * 60_000,
			lastOutputAt: now - TAIL_BG_SILENT_MS,
		},
	];
	expect(nextTailAlertDueAt({ owner: "boss", team, tasks: [], runningBgTasks: bgSilentTasks, now })).toBe(now);
	const bgSilentFooter = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: [],
		runningBgTasks: bgSilentTasks,
		now,
	});
	expect(bgSilentFooter).toContain("[Tail-alert] Background command bg-1 (pnpm check) silent for 5m0s (running 8m0s)");
});

it("queued bg tasks beyond 5m are not treated as silent running commands", () => {
	const { team } = buildTeamFixture("phase-queued-bg");
	const now = 5_000_000;
	const queuedBg = {
		id: "bg-q",
		label: "pnpm check",
		command: "pnpm check",
		status: "queued" as const,
		queuePosition: 1,
		startedAt: now - 8 * 60_000,
		lastOutputAt: now - 8 * 60_000,
	};

	expect(nextTailAlertDueAt({ owner: "boss", team, tasks: [], runningBgTasks: [queuedBg], now })).toBeUndefined();
	const queuedFooter = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: [],
		runningBgTasks: [queuedBg],
		now,
	});
	expect(queuedFooter).not.toContain("[Tail-alert]");
	expect(queuedFooter).toContain("queued");

	// Once admitted as running, the same age still triggers the silent-command alert.
	const runningBg = { ...queuedBg, status: "running" as const };
	expect(nextTailAlertDueAt({ owner: "boss", team, tasks: [], runningBgTasks: [runningBg], now })).toBe(now);
	expect(
		buildCapacityFooter({ owner: "boss", team, tasks: [], runningBgTasks: [runningBg], now }),
	).toContain("[Tail-alert] Background command bg-q (pnpm check) silent for 8m0s (running 8m0s)");
});

it("runtime E2E: stamps phase timestamps across start, progress, deliver, reviewOf, get_task Timeline, and task-history", async () => {
	const dir = mkdtempSync(join(tmpdir(), "phase-rt-e2e-"));
	tmpDirs.push(dir);
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "boss-phase-e2e",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};

	hireMembers(rt.team, rt.paths, [
		{ name: "lead", codename: "Lead", role: "manager", department: "" },
	]);
	createDepartment(rt.team, rt.paths, { name: "eng", manager: "lead" });
	hireMembers(rt.team, rt.paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "" },
		{ name: "r1", codename: "R1", role: "reviewer", department: "" },
	]);
	saveTeam(rt.paths, rt.team);
	rt.reload();

	const resolvers = new Map<string, (v: { status: "done"; text: string }) => void>();
	rt.pool.runTask = (name) =>
		new Promise((resolve) => {
			resolvers.set(name, resolve);
		});
	rt.start();

	const created = await rt.createTask("w1", "Implement feature", undefined, undefined, { readOnly: true });
	const waitStart = Date.now() + 3_000;
	while (Date.now() < waitStart && !resolvers.has("w1")) {
		await new Promise((r) => setTimeout(r, 15));
	}
	const afterStart = readTaskLedger(rt.paths).get(created.taskId)!;
	expect(afterStart.startedAt).toBeGreaterThan(0);
	expect(afterStart.roundStartedAt).toBe(afterStart.startedAt);
	expect(afterStart.lastProgressAt).toBe(afterStart.startedAt);

	// Progress report bumps lastProgressAt
	await new Promise((r) => setTimeout(r, 15));
	const delivery = (
		rt as unknown as {
			delivery: {
				deliverReport: (
					member: (typeof rt.team.members)[string],
					event: { kind: "report"; generation: number; text: string; escalate: boolean; reportKind: "progress"; taskId: string },
				) => void;
			};
		}
	).delivery;
	delivery.deliverReport(rt.team.members.w1!, {
		kind: "report",
		generation: 1,
		text: "Halfway done",
		escalate: false,
		reportKind: "progress",
		taskId: created.taskId,
	});
	const afterProg = readTaskLedger(rt.paths).get(created.taskId)!;
	expect(afterProg.lastProgressAt!).toBeGreaterThanOrEqual(afterStart.startedAt!);

	// Deliver stamps deliveredAt
	const delFields = { summary: "Implemented feature" };
	const delRes = await rt.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: "del-1",
		generation: 1,
		taskId: created.taskId,
		fields: delFields,
		body: renderDeliverableBody(delFields),
	});
	expect(delRes.ok).toBe(true);
	resolvers.get("w1")!({ status: "done", text: "done" });
	const afterDeliver = readTaskLedger(rt.paths).get(created.taskId)!;
	expect(afterDeliver.deliveredAt).toBeGreaterThanOrEqual(afterStart.startedAt!);

	// Linked review stamps reviewStartedAt on subject, and review deliver stamps reviewFinishedAt
	const rev = await rt.createTask("r1", "", undefined, undefined, { reviewOf: created.taskId });
	const waitRev = Date.now() + 3_000;
	while (Date.now() < waitRev && !resolvers.has("r1")) {
		await new Promise((r) => setTimeout(r, 15));
	}
	expect(readTaskLedger(rt.paths).get(created.taskId)?.reviewStartedAt).toBeGreaterThan(0);

	const revFields = { summary: "Accepted: looks good" };
	await rt.handleMemberRpc("r1", {
		kind: "deliver",
		requestId: "del-rev-1",
		generation: 1,
		taskId: rev.taskId,
		fields: revFields,
		body: renderDeliverableBody(revFields),
	});
	resolvers.get("r1")!({ status: "done", text: "reviewed" });

	const afterRev = readTaskLedger(rt.paths).get(created.taskId)!;
	expect(afterRev.reviewFinishedAt).toBeGreaterThanOrEqual(afterRev.reviewStartedAt!);

	// `get_task({ taskId })` displays compact Timeline line
	const taskDetail = rt.getTaskText({ taskId: created.taskId });
	expect(taskDetail).toContain("Timeline:");
	expect(taskDetail).toContain("delivered ");
	expect(taskDetail).toContain("reviewed in ");

	// `finish_task({ outcome: "done" })` persists full phase timestamps into task-history.jsonl
	const fin = await rt.finishTask("boss", created.taskId, { outcome: "done" });
	expect(fin.ok, fin.message).toBe(true);
	const hist = readTaskHistoryAll(rt.paths).find((h) => h.taskId === created.taskId);
	expect(hist).toBeDefined();
	expect(hist!.startedAt).toBe(afterStart.startedAt);
	expect(hist!.deliveredAt).toBe(afterDeliver.deliveredAt);
	expect(hist!.reviewStartedAt).toBe(afterRev.reviewStartedAt);
	expect(hist!.reviewFinishedAt).toBe(afterRev.reviewFinishedAt);
	expect(hist!.acceptedAt).toBe(hist!.finishedAt);
	expect(TAIL_LONG_TASK_MS).toBeGreaterThan(0);
});

it("Tail-alert suppresses soft nudges when progress was just emitted (<60s ago) yet keeps the 2x runaway hard cap", () => {
	const { team } = buildTeamFixture("phase-recent-progress");
	const now = 8_000_000;

	// 1) Active worker at 16m with `last progress 2.0s ago` -> suppressed until grace expires
	const fastActive: CapacityTaskView[] = [
		{
			taskId: "t-fast-active",
			target: "w1",
			assigner: "boss",
			state: "active",
			createdAt: now - 16 * 60_000,
			startedAt: now - 16 * 60_000,
			roundStartedAt: now - 16 * 60_000,
			lastProgressAt: now - 2_000,
		},
	];
	expect(buildCapacityFooter({ owner: "boss", team, tasks: fastActive, now })).not.toContain("[Tail-alert]");
	expect(nextTailAlertDueAt({ owner: "boss", team, tasks: fastActive, now })).toBe(
		now - 2_000 + TAIL_RECENT_PROGRESS_GRACE_MS,
	);

	// 2) Rework #2 at 6m with `last progress 2.0s ago` -> suppressed; at 2x (10m) hard cap -> fires even with live progress
	const fastRework: CapacityTaskView[] = [
		{
			taskId: "t-fast-rework",
			target: "w1",
			assigner: "boss",
			state: "active",
			reworkCount: 2,
			createdAt: now - 30 * 60_000,
			startedAt: now - 29 * 60_000,
			roundStartedAt: now - 6 * 60_000,
			lastProgressAt: now - 2_000,
		},
	];
	expect(buildCapacityFooter({ owner: "boss", team, tasks: fastRework, now })).not.toContain("[Tail-alert]");
	const runawayRework: CapacityTaskView[] = [
		{
			...fastRework[0]!,
			roundStartedAt: now - TAIL_REWORK_ROUND_MS * TAIL_RUNAWAY_HARD_MULTIPLIER,
			lastProgressAt: now - 2_000,
		},
	];
	expect(buildCapacityFooter({ owner: "boss", team, tasks: runawayRework, now })).toContain(
		"[Tail-alert] Long-tail bottleneck on t-fast-rework",
	);

	// 3) Runaway active task at 2x hard cap (30m) still alerts even if progress ticked 2s ago
	const runawayActive: CapacityTaskView[] = [
		{
			...fastActive[0]!,
			roundStartedAt: now - TAIL_LONG_TASK_MS * TAIL_RUNAWAY_HARD_MULTIPLIER,
			lastProgressAt: now - 2_000,
		},
	];
	expect(nextTailAlertDueAt({ owner: "boss", team, tasks: runawayActive, now })).toBe(now);
	expect(buildCapacityFooter({ owner: "boss", team, tasks: runawayActive, now })).toContain(
		"[Tail-alert] Long-tail bottleneck on t-fast-active",
	);

	// 4) Active review at 13m with `last progress 2.0s ago` -> suppressed until grace expires or 2x (24m) hard cap
	const fastReview: CapacityTaskView[] = [
		{
			taskId: "t-sub",
			target: "w1",
			assigner: "boss",
			state: "pending_review",
			reportedDone: true,
			deliverableVersion: 1,
			createdAt: now - 30 * 60_000,
			deliveredAt: now - 14 * 60_000,
			reviewStartedAt: now - 13 * 60_000,
		},
		{
			taskId: "t-rev-fast",
			target: "r1",
			assigner: "boss",
			reviewOf: "t-sub",
			state: "active",
			createdAt: now - 13 * 60_000,
			startedAt: now - 13 * 60_000,
			lastProgressAt: now - 2_000,
		},
	];
	expect(buildCapacityFooter({ owner: "boss", team, tasks: fastReview, now })).not.toContain("[Tail-alert]");
	expect(nextTailAlertDueAt({ owner: "boss", team, tasks: fastReview, now })).toBe(
		now - 2_000 + TAIL_RECENT_PROGRESS_GRACE_MS,
	);
	const runawayReview: CapacityTaskView[] = [
		fastReview[0]!,
		{
			...fastReview[1]!,
			startedAt: now - TAIL_REVIEW_LONG_MS * TAIL_RUNAWAY_HARD_MULTIPLIER,
			lastProgressAt: now - 2_000,
		},
	];
	expect(buildCapacityFooter({ owner: "boss", team, tasks: runawayReview, now })).toContain(
		"[Tail-alert] Review of t-sub by r1 (t-rev-fast:",
	);
});

it("Tail-alert ignores tasks legitimately queued behind an active task on the same member, while still catching orphaned queues", () => {
	const { team } = buildTeamFixture("phase-queued-filter");
	const now = 9_000_000;

	// w1 has a healthy active task (3m, progress 2s ago) AND an old queued task (rework #2 queued 8m ago behind it)
	const legitQueued: CapacityTaskView[] = [
		{
			taskId: "t-active-front",
			target: "w1",
			assigner: "boss",
			state: "active",
			createdAt: now - 3 * 60_000,
			startedAt: now - 3 * 60_000,
			roundStartedAt: now - 3 * 60_000,
			lastProgressAt: now - 2_000,
		},
		{
			taskId: "t-queued-behind",
			target: "w1",
			assigner: "boss",
			state: "queued",
			reworkCount: 2,
			createdAt: now - 25 * 60_000,
			roundStartedAt: now - 8 * 60_000,
			lastProgressAt: now - 8 * 60_000,
		},
	];
	expect(buildCapacityFooter({ owner: "boss", team, tasks: legitQueued, now })).not.toContain("[Tail-alert]");
	// Next wake is governed only by `t-active-front` (3m -> 15m = +12m), never by `t-queued-behind` (already >5m).
	expect(nextTailAlertDueAt({ owner: "boss", team, tasks: legitQueued, now })).toBe(
		now - 2_000 + TAIL_NO_PROGRESS_MS,
	);

	// Queued review waiting behind r1's active review must not alert either
	const queuedReview: CapacityTaskView[] = [
		{
			taskId: "t-sub-1",
			target: "w1",
			assigner: "boss",
			state: "pending_review",
			reportedDone: true,
			deliverableVersion: 1,
			createdAt: now - 20 * 60_000,
			deliveredAt: now - 4 * 60_000,
		},
		{
			taskId: "t-sub-2",
			target: "w2",
			assigner: "boss",
			state: "pending_review",
			reportedDone: true,
			deliverableVersion: 1,
			createdAt: now - 20 * 60_000,
			deliveredAt: now - 15 * 60_000,
		},
		{
			taskId: "t-rev-active",
			target: "r1",
			assigner: "boss",
			reviewOf: "t-sub-1",
			state: "active",
			createdAt: now - 3 * 60_000,
			startedAt: now - 3 * 60_000,
			lastProgressAt: now - 5_000,
		},
		{
			taskId: "t-rev-queued",
			target: "r1",
			assigner: "boss",
			reviewOf: "t-sub-2",
			state: "queued",
			createdAt: now - 15 * 60_000,
		},
	];
	expect(buildCapacityFooter({ owner: "boss", team, tasks: queuedReview, now })).not.toContain("[Tail-alert]");

	// Orphaned queued task (w1 has NO active task in front of it) still alerts past threshold
	const orphanedQueued: CapacityTaskView[] = [
		{
			taskId: "t-queued-orphan",
			target: "w1",
			assigner: "boss",
			state: "queued",
			createdAt: now - 16 * 60_000,
		},
	];
	expect(buildCapacityFooter({ owner: "boss", team, tasks: orphanedQueued, now })).toContain(
		"[Tail-alert] Long-tail bottleneck on t-queued-orphan",
	);
});
