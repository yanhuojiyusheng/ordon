import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ordonPaths } from "../../src/project/paths.ts";
import { BOSS_PROMPT } from "../../src/prompts/boss.ts";
import { ROLE_PROMPTS } from "../../src/prompts/roles.ts";
import { RackNotSentError } from "../../src/rack/host.ts";
import type { RackEvent } from "../../src/rack/rack-protocol.ts";
import { createDepartment } from "../../src/team/department.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import {
	appendCapacityFooter,
	buildCapacityFooter,
	createTailAlertWake,
	FooterDeltaTracker,
	joinCapacityFooter,
	nextTailAlertDueAt,
	planCapacityFooter,
	stripCapacityFooter,
	TAIL_ALERT_COOLDOWN_MS,
	TAIL_ALERT_LEASE_MS,
	TAIL_ALERT_OWNER_COOLDOWN_MS,
	TAIL_ALERT_WAKE_MAX_RETRIES,
	TAIL_ALERT_WAKE_RETRY_MS,
	TAIL_BG_SILENT_MS,
	TAIL_LONG_TASK_MS,
	TAIL_LOW_CONCURRENCY_ALERT_MS,
	TAIL_NO_PROGRESS_MS,
	TAIL_REWORK_ROUND_MS,
	TailAlertTracker,
	tailAlertWakeDelayMs,
	type CapacityTaskView,
} from "../../src/workflow/capacity.ts";
import { createCreateWfTool } from "../../src/tools/boss/create-wf.ts";
import { createDeptTool } from "../../src/tools/boss/dept.ts";
import { createHireTool } from "../../src/tools/boss/hire.ts";
import { readHandover } from "../../src/workflow/handover.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";

const tmpDirs: string[] = [];
afterEach(() => {
	for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("capacity: formats role-grouped idle/busy capacity while preserving direct-chain isolation and excluding unavailable staff", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-cap-unit-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);

	hireMembers(team, paths, [
		{ name: "direct-w", codename: "Dan", role: "worker", department: "" },
		{ name: "direct-e", codename: "Eve", role: "explorer", department: "" },
		{ name: "dev-lead", codename: "Leo", role: "manager", department: "" },
		{ name: "audit-lead", codename: "Mia", role: "manager", department: "" },
	]);
	createDepartment(team, paths, { name: "dev", manager: "dev-lead" });
	createDepartment(team, paths, { name: "audit", manager: "audit-lead" });
	hireMembers(team, paths, [
		{ name: "fix-one", codename: "Aria", role: "worker", department: "dev" },
		{ name: "fix-two", codename: "Bram", role: "worker", department: "dev" },
		{ name: "fix-three", codename: "Cora", role: "worker", department: "dev" },
		{ name: "fix-paused", codename: "Pia", role: "worker", department: "dev" },
		{ name: "dev-rev", codename: "Rae", role: "reviewer", department: "dev" },
		{ name: "aud-1", codename: "Rex", role: "reviewer", department: "audit" },
		{ name: "aud-2", codename: "Sol", role: "reviewer", department: "audit" },
	]);

	const now = 100_000;
	const tasks: CapacityTaskView[] = [
		{
			taskId: "t-fix-2",
			target: "fix-two",
			assigner: "dev-lead",
			assignerDepartment: "dev",
			state: "active",
			createdAt: now - 60_000,
		},
		{
			taskId: "t-fix-1",
			target: "fix-one",
			assigner: "dev-lead",
			assignerDepartment: "dev",
			state: "pending_review",
			reportedDone: true,
			createdAt: now - 120_000,
		},
	];

	// Leaf worker gets no capacity footer
	expect(buildCapacityFooter({ owner: "fix-one", team, tasks, now })).toBe("");

	// Manager sees own department's direct workers & reviewers (excluding paused `fix-paused`) + awaiting_acceptance
	const mgrFooter = buildCapacityFooter({
		owner: "dev-lead",
		team,
		tasks,
		isUnavailable: (name) => name === "fix-paused",
		now,
	});
	expect(mgrFooter).toContain("[Capacity] W 1/3 (idle: fix-one, fix-three) · R 0/1 (idle: dev-rev)");
	expect(mgrFooter).toContain("ACCEPT (1)");
	expect(mgrFooter).toContain("t-fix-1");
	expect(mgrFooter).not.toContain("awaiting_acceptance:");
	expect(mgrFooter).not.toContain("fix-paused");
	expect(mgrFooter).not.toContain("[Tail-alert]");

	// Boss sees direct members + coarse department chips, NEVER second-level leaf member names (`fix-one`, `aud-1`, ...)
	const bossFooter = buildCapacityFooter({
		owner: "boss",
		team,
		tasks,
		isUnavailable: (name) => name === "fix-paused",
		now,
	});
	expect(bossFooter).toContain("direct: W 0/1 (idle: direct-w) · E 0/1 (idle: direct-e)");
	expect(bossFooter).toContain("dev[mgr:dev-lead · w 1/3, r 0/1 · review:1]");
	expect(bossFooter).toContain("audit[mgr:audit-lead · r 0/2 · idle]");
	expect(bossFooter).not.toContain("fix-one");
	expect(bossFooter).not.toContain("aud-1");

	// Paused sitting manager renders `mgr:dev-lead(paused)` (never mislabeled `vacant` and never leaks leaf names)
	const pausedMgrFooter = buildCapacityFooter({
		owner: "boss",
		team,
		tasks,
		isUnavailable: (name) => name === "dev-lead",
		now,
	});
	expect(pausedMgrFooter).toContain("dev[mgr:dev-lead(paused) · w 1/4, r 0/1 · review:1]");
	expect(pausedMgrFooter).not.toContain("fix-one");

	// Vacant level-1 department (`hotfix`, no sitting manager) expands direct idle names for Boss takeover,
	// while still hiding leaf names inside a nested sub-department (`hotfix-sub`) that has its own sitting manager
	hireMembers(team, paths, [
		{ name: "hf-1", codename: "Hal", role: "worker", department: "hotfix" },
		{ name: "hf-2", codename: "Ivy", role: "worker", department: "hotfix" },
		{ name: "hsub-lead", codename: "Jan", role: "manager", department: "" },
	]);
	createDepartment(team, paths, { name: "hotfix-sub", manager: "hsub-lead", parent: "hotfix" });
	hireMembers(team, paths, [{ name: "hsub-w1", codename: "Ken", role: "worker", department: "hotfix-sub" }]);
	const vacantFooter = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: [
			...tasks,
			{
				taskId: "t-hf-1",
				target: "hf-1",
				assigner: "boss",
				state: "active",
				createdAt: now - 10_000,
			},
		],
		now,
	});
	expect(vacantFooter).toContain("hotfix[vacant · w 1/3 (idle: hf-2)]");
	expect(vacantFooter).not.toContain("hsub-w1");
});

it("tail-alert: fires role-aware Land-and-Split, direct straggler, and cross-department alerts with edge/cooldown deduplication", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-tail-alert-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);

	hireMembers(team, paths, [
		{ name: "dev-lead", codename: "Leo", role: "manager", department: "" },
		{ name: "audit-lead", codename: "Mia", role: "manager", department: "" },
	]);
	createDepartment(team, paths, { name: "dev", manager: "dev-lead" });
	createDepartment(team, paths, { name: "audit", manager: "audit-lead" });
	hireMembers(team, paths, [
		{ name: "w1", codename: "Aria", role: "worker", department: "dev" },
		{ name: "w2", codename: "Bram", role: "worker", department: "dev" },
		{ name: "w3", codename: "Cora", role: "worker", department: "dev" },
		{ name: "w4", codename: "Dion", role: "worker", department: "dev" },
		{ name: "r1", codename: "Rae", role: "reviewer", department: "dev" },
		{ name: "r2", codename: "Rex", role: "reviewer", department: "dev" },
		{ name: "r3", codename: "Sol", role: "reviewer", department: "dev" },
		{ name: "aud-1", codename: "Uma", role: "reviewer", department: "audit" },
		{ name: "aud-2", codename: "Vic", role: "reviewer", department: "audit" },
	]);

	const tracker = new TailAlertTracker();
	const t0 = 1_000_000;

	// 1) False-positive guard: if all 4 workers are busy (0 idle workers) while 3 reviewers are idle, do NOT tell manager to split write work
	const allWorkersBusy: CapacityTaskView[] = ["w1", "w2", "w3", "w4"].map((w, idx) => ({
		taskId: `t-${idx + 1}`,
		target: w,
		assigner: "dev-lead",
		assignerDepartment: "dev",
		state: "active",
		reworkCount: 3,
		createdAt: t0 - TAIL_LONG_TASK_MS - 10_000,
	}));
	expect(
		buildCapacityFooter({ owner: "dev-lead", team, tasks: allWorkersBusy, now: t0, alertTracker: tracker }),
	).not.toContain("[Tail-alert]");

	// 2) Trigger A (Land-and-Split on reworked deliverable awaiting acceptance): fires once per (reworkCount, deliverableVersion) edge
	const acceptEdgeTasks: CapacityTaskView[] = [
		{
			taskId: "t-reworked",
			target: "w1",
			assigner: "dev-lead",
			assignerDepartment: "dev",
			state: "pending_review",
			reportedDone: true,
			reworkCount: 1,
			deliverableVersion: 2,
			createdAt: t0 - 120_000,
		},
	];
	const firstAccept = buildCapacityFooter({
		owner: "dev-lead",
		team,
		tasks: acceptEdgeTasks,
		now: t0,
		alertTracker: tracker,
	});
	expect(firstAccept).toContain("[Tail-alert] t-reworked awaits your acceptance");
	expect(firstAccept).toContain("while 4 worker(s) sit idle.");
	expect(firstAccept).not.toContain("Land-and-Split");
	// Same version does not repeat
	expect(
		buildCapacityFooter({ owner: "dev-lead", team, tasks: acceptEdgeTasks, now: t0 + 5_000, alertTracker: tracker }),
	).not.toContain("[Tail-alert]");
	// New version (v3 after rework 2) is suppressed inside the 5-minute owner cooldown, then fires once the owner cooldown elapses
	const v3Tasks: CapacityTaskView[] = [{ ...acceptEdgeTasks[0]!, reworkCount: 2, deliverableVersion: 3 }];
	expect(
		buildCapacityFooter({ owner: "dev-lead", team, tasks: v3Tasks, now: t0 + 10_000, alertTracker: tracker }),
	).not.toContain("[Tail-alert]");
	const tAfterOwnerCd = t0 + TAIL_ALERT_OWNER_COOLDOWN_MS;
	expect(
		buildCapacityFooter({ owner: "dev-lead", team, tasks: v3Tasks, now: tAfterOwnerCd, alertTracker: tracker }),
	).toContain("[Tail-alert] t-reworked awaits your acceptance");

	// Trigger A time-baseline consistency (`startedAt ?? createdAt`) on a fresh tracker:
	const timeBaselineTracker = new TailAlertTracker();
	// Queued 20m ago (`createdAt = t0 - 20m`) but started 5m ago (`startedAt = t0 - 5m`) with 0 reworks -> NOT long-running yet
	expect(
		buildCapacityFooter({
			owner: "dev-lead",
			team,
			tasks: [
				{
					taskId: "t-queued-short-run",
					target: "w1",
					assigner: "dev-lead",
					assignerDepartment: "dev",
					state: "pending_review",
					reportedDone: true,
					deliverableVersion: 1,
					createdAt: t0 - 20 * 60_000,
					startedAt: t0 - 5 * 60_000,
				},
			],
			now: t0,
			alertTracker: timeBaselineTracker,
		}),
	).not.toContain("[Tail-alert]");
	// Once `startedAt` age reaches >=15m, Trigger A fires AND prints concrete `elapsed 16m` (never vague `long-running`)
	const longPendingAlert = buildCapacityFooter({
		owner: "dev-lead",
		team,
		tasks: [
			{
				taskId: "t-long-run",
				target: "w1",
				assigner: "dev-lead",
				assignerDepartment: "dev",
				state: "pending_review",
				reportedDone: true,
				deliverableVersion: 1,
				createdAt: t0 - 25 * 60_000,
				startedAt: t0 - 16 * 60_000,
			},
		],
		now: t0,
		alertTracker: timeBaselineTracker,
	});
	expect(longPendingAlert).toContain("[Tail-alert] t-long-run awaits your acceptance (elapsed 16m");

	// 3) Trigger B (Direct-tier straggler): 1 worker grinding >15m while 3/4 (75%) workers sit idle; respects 10m cooldown
	const stragglerTracker = new TailAlertTracker();
	const stragglerTasks: CapacityTaskView[] = [
		{
			taskId: "t-straggler",
			target: "w2",
			assigner: "dev-lead",
			assignerDepartment: "dev",
			state: "active",
			reworkCount: 2,
			createdAt: t0 - TAIL_LONG_TASK_MS - 5_000,
		},
	];
	const straggler1 = buildCapacityFooter({
		owner: "dev-lead",
		team,
		tasks: stragglerTasks,
		now: t0,
		alertTracker: stragglerTracker,
	});
	expect(straggler1).toContain("[Tail-alert] Long-tail bottleneck on t-straggler");
	expect(straggler1).toContain("3/4 workers idle");
	// Suppressed inside cooldown window
	expect(
		buildCapacityFooter({
			owner: "dev-lead",
			team,
			tasks: stragglerTasks,
			now: t0 + TAIL_ALERT_COOLDOWN_MS - 1_000,
			alertTracker: stragglerTracker,
		}),
	).not.toContain("[Tail-alert]");
	// Fires again after cooldown expires
	expect(
		buildCapacityFooter({
			owner: "dev-lead",
			team,
			tasks: stragglerTasks,
			now: t0 + TAIL_ALERT_COOLDOWN_MS + 1_000,
			alertTracker: stragglerTracker,
		}),
	).toContain("[Tail-alert] Long-tail bottleneck on t-straggler");

	// 4) Trigger C (Realistic 2-level department + umbrella manager tickets):
	// `Boss -> dev-lead (t-dev-umbrella)` + `dev-lead -> rel-lead (t-rel-umbrella)` + 2 leaf tasks (`t-leaf-ok`, `t-leaf-stuck`)
	// AND `Boss -> audit-lead (t-audit-umbrella)` while all `audit` reviewers sit idle!
	// Umbrella manager tickets must NOT hide `audit`'s `idle` badge, must NOT inflate `allDeptLeafActiveTasks` past 2,
	// and must NOT hijack the bottleneck taskId away from `t-leaf-stuck`.
	hireMembers(team, paths, [{ name: "rel-lead", codename: "Nia", role: "manager", department: "dev" }]);
	createDepartment(team, paths, { name: "reliability", manager: "rel-lead", parent: "dev" });
	hireMembers(team, paths, [{ name: "rel-w1", codename: "Zed", role: "worker", department: "reliability" }]);

	const realisticCrossDeptTasks: CapacityTaskView[] = [
		{
			taskId: "t-dev-umbrella",
			target: "dev-lead",
			assigner: "boss",
			state: "active",
			createdAt: t0 - 60 * 60_000,
		},
		{
			taskId: "t-audit-umbrella",
			target: "audit-lead",
			assigner: "boss",
			state: "active",
			createdAt: t0 - 55 * 60_000,
		},
		{
			taskId: "t-rel-umbrella",
			target: "rel-lead",
			assigner: "dev-lead",
			assignerDepartment: "dev",
			state: "active",
			createdAt: t0 - 50 * 60_000,
		},
		{
			taskId: "t-leaf-short",
			target: "w1",
			assigner: "dev-lead",
			assignerDepartment: "dev",
			state: "active",
			createdAt: t0 - 60_000,
		},
		{
			taskId: "t-leaf-stuck",
			target: "rel-w1",
			assigner: "rel-lead",
			assignerDepartment: "reliability",
			state: "active",
			reworkCount: 3,
			createdAt: t0 - 25 * 60_000,
		},
	];
	const bossCross = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: realisticCrossDeptTasks,
		now: t0,
		alertTracker: tracker,
	});
	expect(bossCross).toContain("audit[mgr:audit-lead · r 0/2 · idle]");
	expect(bossCross).toContain('[Tail-alert] Cross-department bottleneck in "dev" (t-leaf-stuck: reworks: 3');
	expect(bossCross).not.toContain("t-dev-umbrella");
	expect(bossCross).not.toContain("t-rel-umbrella");
	expect(bossCross).toContain("audit sit idle");
	expect(bossCross).not.toContain("Land-and-Split");
	expect(bossCross).not.toContain("main..");

	// Idempotent across retries
	const once = appendCapacityFooter("Header\nBody", { owner: "dev-lead", team, tasks: [] });
	const twice = appendCapacityFooter(once, { owner: "dev-lead", team, tasks: [] });
	expect((twice.match(/\[Capacity\]/g) ?? []).length).toBe(1);
});

it("runtime delivery: appends a single fresh [Capacity] footer per coalesced flush and preserves [Tail-alert] across transient front-end refusal", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-cap-rt-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Aria", role: "worker", department: "" },
		{ name: "w2", codename: "Bram", role: "worker", department: "" },
		{ name: "w3", codename: "Cora", role: "worker", department: "" },
		{ name: "r1", codename: "Rae", role: "reviewer", department: "" },
	]);
	saveTeam(paths, team);

	let bossAccepting = false;
	const bossPayloads: string[] = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-cap-flush",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			if (!bossAccepting) return false;
			bossPayloads.push(text);
			return true;
		},
	});
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = async () => ({ status: "done", text: "done" });

	try {
		rt.start();
		const t1 = await rt.createTask("w1", "Fix issue 1");
		await rt.settlePending(3000);
		bossPayloads.length = 0;

		// Mark t1 with reworkCount=1 so the next deliverable triggers the acceptance [Tail-alert]
		(rt as unknown as { tasks: { mutateAssignedTasks: (fn: (m: Map<string, { reworkCount?: number }>, dirty: () => void) => void) => void } }).tasks.mutateAssignedTasks((m, dirty) => {
			const row = m.get(t1.taskId);
			if (row) {
				row.reworkCount = 1;
				dirty();
			}
		});

		// Front-end temporarily refuses (`bossAccepting = false`) while w1 delivers and w2 sends progress
		bossAccepting = false;
		const loaded = loadTeam(paths);
		const delivery = (
			rt as unknown as {
				delivery: {
					deliverDeliverable: (m: (typeof loaded.members)["w1"], e: RackEvent) => void;
					deliverReport: (m: (typeof loaded.members)["w2"], e: RackEvent) => void;
				};
			}
		).delivery;

		delivery.deliverDeliverable(loaded.members.w1!, {
			kind: "deliver",
			generation: 1,
			taskId: t1.taskId,
			fields: {
				summary: "Null check tightened.",
				reworkResponse: "Added guard for undefined payload.",
			},
			body: "## Summary\n\nNull check tightened.\n\n## Rework Response\n\nAdded guard for undefined payload.",
			expectedVersion: 1,
		});
		delivery.deliverReport(loaded.members.w2!, {
			kind: "report",
			generation: 1,
			escalate: false,
			reportKind: "progress",
			text: "Halfway through audit helper.",
		});
		expect(bossPayloads).toHaveLength(0);

		// Front-end becomes reachable and flushes the merged queue:
		// 1) ONLY ONE `[Capacity]` block at the tail of the merged message
		// 2) `w1` (just delivered) is already counted as `idle` while `awaiting_acceptance: 1` lists `t1.taskId`
		// 3) `[Tail-alert]` was NOT lost during the transient `deliverToBoss === false` refusal
		bossAccepting = true;
		expect(rt.flushFollowUps("boss")).toBe(true);
		expect(bossPayloads).toHaveLength(1);
		const merged = bossPayloads[0]!;
		expect((merged.match(/\[Capacity\]/g) ?? []).length).toBe(1);
		expect(merged).toContain("W 0/3 (idle: w1, w2, w3)");
		expect(merged).toContain("R 0/1 (idle: r1)");
		expect(merged).toContain(t1.taskId);
		expect(merged).toContain(`[Tail-alert] ${t1.taskId} awaits your acceptance`);

		// 4) Corrupt ledger on disk: receipt delivery still succeeds and omits `[Capacity]` rather than throwing or falsely claiming idle capacity
		writeFileSync(paths.tasks, "{corrupt", "utf8");
		delivery.deliverReport(loaded.members.w2!, {
			kind: "report",
			generation: 1,
			escalate: false,
			reportKind: "progress",
			text: "receipt during corrupt ledger",
		});
		expect(bossPayloads).toHaveLength(2);
		expect(bossPayloads[1]).toContain("receipt during corrupt ledger");
		expect(bossPayloads[1]).not.toContain("[Capacity]");
	} finally {
		await rt.stopAndWait();
	}

	// Built-in SSOT prompts stay domain-agnostic microkernel guides (zero Land-and-Split workflow coaching)
	for (const promptText of [BOSS_PROMPT, ROLE_PROMPTS.manager]) {
		expect(promptText).not.toContain("Land-and-Split");
		expect(promptText).toContain("finish_wf");
		expect(promptText).toContain("create_wf");
	}
});

it("tail-alert lease: one enqueue per edge across concurrent flushes, released on refusal, permanent only once committed", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-tail-lease-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "dev-lead", codename: "Leo", role: "manager", department: "" }]);
	createDepartment(team, paths, { name: "dev", manager: "dev-lead" });
	hireMembers(team, paths, [
		{ name: "w1", codename: "Aria", role: "worker", department: "dev" },
		{ name: "w2", codename: "Bram", role: "worker", department: "dev" },
		{ name: "w3", codename: "Cora", role: "worker", department: "dev" },
		{ name: "w4", codename: "Dion", role: "worker", department: "dev" },
		{ name: "r1", codename: "Rae", role: "reviewer", department: "dev" },
	]);

	const tracker = new TailAlertTracker();
	const t0 = 1_000_000;
	const tasks: CapacityTaskView[] = [
		{
			taskId: "t-lease",
			target: "w1",
			assigner: "dev-lead",
			assignerDepartment: "dev",
			state: "pending_review",
			reportedDone: true,
			reworkCount: 1,
			deliverableVersion: 1,
			createdAt: t0 - 120_000,
		},
	];
	const plan = (now: number) => planCapacityFooter({ owner: "dev-lead", team, tasks, now, alertTracker: tracker });

	// First flush renders the alert and holds a lease; a second concurrent flush of the same edge must not enqueue it again.
	const first = plan(t0);
	expect(first.footer).toContain(`[Tail-alert] t-lease awaits your acceptance`);
	const second = plan(t0);
	expect(second.footer).not.toContain("[Tail-alert]");
	// Releasing a footer that carried no alert is a no-op: the in-flight lease stays put.
	second.release();
	expect(plan(t0 + 1).footer).not.toContain("[Tail-alert]");

	// Refused send: the lease is dropped, so the retried payload (later macrotask/turn) still carries the alert.
	first.release();
	const retry = plan(t0 + 2);
	expect(retry.footer).toContain(`[Tail-alert] t-lease awaits your acceptance`);

	// Delivered send: the edge becomes permanently seen across turns.
	retry.commit();
	expect(plan(t0 + 3).footer).not.toContain("[Tail-alert]");
	expect(plan(t0 + TAIL_ALERT_COOLDOWN_MS).footer).not.toContain("[Tail-alert]");

	// An unsettled lease expires after the 60s window instead of muting the edge forever.
	const fresh = new TailAlertTracker();
	const armedAt = fresh.reserveAcceptEdge("edge-expiring", t0);
	expect(armedAt).toBe(t0);
	expect(fresh.reserveAcceptEdge("edge-expiring", t0 + TAIL_ALERT_LEASE_MS - 1)).toBeUndefined();
	expect(fresh.earliestWakeAt(t0)).toBe(t0 + TAIL_ALERT_LEASE_MS);
	expect(fresh.reserveAcceptEdge("edge-expiring", t0 + TAIL_ALERT_LEASE_MS)).toBe(t0 + TAIL_ALERT_LEASE_MS);
	// A stale release from the earlier attempt must not clear the newer lease.
	fresh.releaseEdgeLease("edge-expiring", armedAt!);
	expect(fresh.reserveAcceptEdge("edge-expiring", t0 + TAIL_ALERT_LEASE_MS + 1)).toBeUndefined();
});

it("tail-alert scheduling: next 15-minute threshold crossing and cooldown end drive a single unref'd wake", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-tail-wake-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "dev-lead", codename: "Leo", role: "manager", department: "" }]);
	createDepartment(team, paths, { name: "dev", manager: "dev-lead" });
	hireMembers(team, paths, [
		{ name: "w1", codename: "Aria", role: "worker", department: "dev" },
		{ name: "w2", codename: "Bram", role: "worker", department: "dev" },
		{ name: "w3", codename: "Cora", role: "worker", department: "dev" },
	]);

	const t0 = 1_000_000;
	const tracker = new TailAlertTracker();
	const activeTask = (startedAgoMs: number): CapacityTaskView => ({
		taskId: "t-run",
		target: "w1",
		assigner: "dev-lead",
		assignerDepartment: "dev",
		state: "active",
		createdAt: t0 - startedAgoMs,
		startedAt: t0 - startedAgoMs,
	});

	// No in-scope straggler and no suppression: nothing to wake for.
	expect(nextTailAlertDueAt({ owner: "dev-lead", team, tasks: [], now: t0, alertTracker: tracker })).toBeUndefined();

	// A task 10 minutes in wakes exactly when it crosses the 15-minute threshold.
	const crossing = TAIL_LONG_TASK_MS - 10 * 60_000;
	expect(
		tailAlertWakeDelayMs({ owner: "dev-lead", team, tasks: [activeTask(10 * 60_000)], now: t0, alertTracker: tracker }),
	).toBe(crossing);

	// A straggler already past the threshold is due immediately (not "never"): without a suppression the wake fires now, and a
	// task that crosses exactly at `now` keeps the same boundary.
	const overdue = { owner: "dev-lead", team, tasks: [activeTask(20 * 60_000)], now: t0, alertTracker: tracker };
	expect(nextTailAlertDueAt(overdue)).toBe(t0);
	expect(tailAlertWakeDelayMs(overdue)).toBe(0);
	const exact = { owner: "dev-lead", team, tasks: [activeTask(TAIL_LONG_TASK_MS)], now: t0, alertTracker: tracker };
	expect(nextTailAlertDueAt(exact)).toBe(t0);
	// A reported-done task is not a straggler: nothing pending means no wake at all.
	expect(
		nextTailAlertDueAt({
			owner: "dev-lead",
			team,
			tasks: [{ ...activeTask(20 * 60_000), reportedDone: true }],
			now: t0,
			alertTracker: tracker,
		}),
	).toBeUndefined();

	// An already-long task is due now, but an active cooldown defers the next fire to its end.
	const cdKey = "dev-lead\0direct-straggler\0t-run";
	tracker.commitCooldown(cdKey, t0);
	expect(
		tailAlertWakeDelayMs({ owner: "dev-lead", team, tasks: [activeTask(20 * 60_000)], now: t0, alertTracker: tracker }),
	).toBe(TAIL_ALERT_COOLDOWN_MS);

	// An in-flight lease defers the wake to its expiry instead of the cooldown end when that is earlier.
	const leaseTracker = new TailAlertTracker();
	leaseTracker.reserveAcceptEdge("edge", t0);
	expect(leaseTracker.earliestWakeAt(t0)).toBe(t0 + TAIL_ALERT_LEASE_MS);

	// The armed timer fires once and a cancelled wake never fires at all.
	let fired = 0;
	const wake = createTailAlertWake(
		{ owner: "dev-lead", team, tasks: [activeTask(TAIL_LONG_TASK_MS - 40)], now: t0, alertTracker: new TailAlertTracker() },
		() => {
			fired += 1;
		},
	);
	expect(wake).toBeDefined();
	await new Promise((resolve) => setTimeout(resolve, 120));
	expect(fired).toBe(1);
	wake?.cancel();

	let cancelledFired = 0;
	const cancelled = createTailAlertWake(
		{ owner: "dev-lead", team, tasks: [activeTask(TAIL_LONG_TASK_MS - 60)], now: t0, alertTracker: new TailAlertTracker() },
		() => {
			cancelledFired += 1;
		},
	);
	expect(cancelled).toBeDefined();
	cancelled?.cancel();
	await new Promise((resolve) => setTimeout(resolve, 160));
	expect(cancelledFired).toBe(0);
});

it("tail-alert scheduling: reworkCount>=2 without roundStartedAt uses the same 15-minute baseline for rendering and wake", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-tail-rework-baseline-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "dev-lead", codename: "Leo", role: "manager", department: "" }]);
	createDepartment(team, paths, { name: "dev", manager: "dev-lead" });
	hireMembers(team, paths, [
		{ name: "w1", codename: "Aria", role: "worker", department: "dev" },
		{ name: "w2", codename: "Bram", role: "worker", department: "dev" },
		{ name: "w3", codename: "Cora", role: "worker", department: "dev" },
		{ name: "w4", codename: "Dion", role: "worker", department: "dev" },
	]);

	const t0 = 1_000_000;
	// Legacy/rehydrated task with reworkCount >= 2 but no roundStartedAt: both the wake scheduler and the renderer must fall
	// back to the same `startedAt ?? createdAt` baseline and TAIL_LONG_TASK_MS threshold (never a 0-second alert).
	const task: CapacityTaskView = {
		taskId: "t-rework-legacy",
		target: "w1",
		assigner: "dev-lead",
		assignerDepartment: "dev",
		state: "active",
		reworkCount: 2,
		createdAt: t0 - 20 * 60_000,
		startedAt: t0 - 10 * 60_000,
	};
	const due = t0 + TAIL_LONG_TASK_MS - 10 * 60_000;
	const tracker = new TailAlertTracker();
	const input = (now: number) => ({ owner: "dev-lead", team, tasks: [task], now, alertTracker: tracker });

	expect(nextTailAlertDueAt(input(t0))).toBe(due);
	expect(tailAlertWakeDelayMs(input(t0))).toBe(due - t0);
	expect(buildCapacityFooter(input(t0))).not.toContain("[Tail-alert]");
	expect(buildCapacityFooter(input(due - 1))).not.toContain("[Tail-alert]");
	expect(nextTailAlertDueAt(input(due - 1))).toBe(due);
	expect(nextTailAlertDueAt(input(due))).toBe(due);
	expect(buildCapacityFooter(input(due))).toContain("[Tail-alert] Long-tail bottleneck on t-rework-legacy");

	// With no startedAt either, both sides use createdAt as the baseline; roundStartedAt (when present) still uses the 5m rework round.
	const createdOnly: CapacityTaskView = { ...task, taskId: "t-rework-created", createdAt: t0 - 10 * 60_000, startedAt: undefined };
	const createdInput = (now: number) => ({
		owner: "dev-lead",
		team,
		tasks: [createdOnly],
		now,
		alertTracker: new TailAlertTracker(),
	});
	expect(nextTailAlertDueAt(createdInput(t0))).toBe(due);
	expect(buildCapacityFooter(createdInput(t0))).not.toContain("[Tail-alert]");
	const withRound: CapacityTaskView = { ...task, taskId: "t-rework-round", roundStartedAt: t0 - TAIL_REWORK_ROUND_MS };
	const roundInput = (now: number) => ({
		owner: "dev-lead",
		team,
		tasks: [withRound],
		now,
		alertTracker: new TailAlertTracker(),
	});
	expect(nextTailAlertDueAt(roundInput(t0 - 1))).toBe(t0);
	expect(buildCapacityFooter(roundInput(t0 - 1))).not.toContain("[Tail-alert]");
	expect(buildCapacityFooter(roundInput(t0))).toContain("[Tail-alert] Long-tail bottleneck on t-rework-round");
});

it("tail-alert scheduling: cross-department Trigger C is in scope for boss while a manager stays out of other departments", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-tail-crossdept-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "dev-lead", codename: "Leo", role: "manager", department: "" },
		{ name: "ops-lead", codename: "Pia", role: "manager", department: "" },
	]);
	createDepartment(team, paths, { name: "dev", manager: "dev-lead" });
	createDepartment(team, paths, { name: "ops", manager: "ops-lead" });
	hireMembers(team, paths, [
		{ name: "dev1", codename: "Aria", role: "worker", department: "dev" },
		{ name: "dev2", codename: "Bram", role: "worker", department: "dev" },
		{ name: "ops1", codename: "Ona", role: "worker", department: "ops" },
		{ name: "ops2", codename: "Ozzy", role: "worker", department: "ops" },
	]);

	const t0 = 2_000_000;
	const task = (taskId: string, target: string, assigner: string, department: string, startedAgoMs: number): CapacityTaskView => ({
		taskId,
		target,
		assigner,
		assignerDepartment: department,
		state: "active",
		createdAt: t0 - startedAgoMs,
		startedAt: t0 - startedAgoMs,
	});
	const busy = (startedAgoMs: number) => task("t-dev", "dev1", "dev-lead", "dev", startedAgoMs);
	const bossInput = (startedAgoMs: number) => ({
		owner: "boss",
		team,
		tasks: [busy(startedAgoMs)],
		now: t0,
		alertTracker: new TailAlertTracker(),
	});

	// The footer names the cross-department bottleneck, so the scheduler below is judged against the very trigger it mirrors.
	expect(planCapacityFooter(bossInput(20 * 60_000)).footer).toContain('Cross-department bottleneck in "dev"');

	// Threshold crossing, an already-overdue straggler and a live cooldown all schedule a wake even though the boss staffs no
	// member of `dev` directly.
	expect(tailAlertWakeDelayMs(bossInput(10 * 60_000))).toBe(TAIL_LONG_TASK_MS - 10 * 60_000);
	expect(nextTailAlertDueAt(bossInput(20 * 60_000))).toBe(t0);
	const cooled = bossInput(20 * 60_000);
	cooled.alertTracker.commitCooldown("boss\0dept-straggler\0dev:t-dev", t0);
	expect(tailAlertWakeDelayMs(cooled)).toBe(TAIL_ALERT_COOLDOWN_MS);

	// A department the owner does not lead is not a bottleneck for that manager, but it is one for the boss.
	const elsewhere = task("t-ops", "ops1", "ops-lead", "ops", 20 * 60_000);
	expect(
		nextTailAlertDueAt({ owner: "dev-lead", team, tasks: [elsewhere], now: t0, alertTracker: new TailAlertTracker() }),
	).toBeUndefined();
	expect(nextTailAlertDueAt({ owner: "boss", team, tasks: [elsewhere], now: t0, alertTracker: new TailAlertTracker() })).toBe(
		t0,
	);
});

it("tail-alert scheduling: suppression is owner-scoped so a manager's cooldown or lease never delays the boss wake", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-tail-owner-scope-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "dev-lead", codename: "Leo", role: "manager", department: "" }]);
	createDepartment(team, paths, { name: "dev", manager: "dev-lead" });
	hireMembers(team, paths, [
		{ name: "dev1", codename: "Aria", role: "worker", department: "dev" },
		{ name: "dev2", codename: "Bram", role: "worker", department: "dev" },
	]);

	const t0 = 3_000_000;
	const straggler: CapacityTaskView = {
		taskId: "t-dev",
		target: "dev1",
		assigner: "dev-lead",
		assignerDepartment: "dev",
		state: "active",
		createdAt: t0 - 20 * 60_000,
		startedAt: t0 - 20 * 60_000,
	};
	const input = (owner: string, alertTracker: TailAlertTracker) => ({ owner, team, tasks: [straggler], now: t0, alertTracker });

	// One tracker is shared by every recipient: a manager cooldown defers only the manager, never the boss (a global
	// `earliestWakeAt` used to push the boss wake from `now` to the manager's cooldown end).
	const shared = new TailAlertTracker();
	shared.commitCooldown("dev-lead\0direct-straggler\0t-dev", t0);
	expect(nextTailAlertDueAt(input("boss", shared))).toBe(t0);
	expect(nextTailAlertDueAt(input("dev-lead", shared))).toBe(t0 + TAIL_ALERT_COOLDOWN_MS);
	expect(shared.earliestWakeAt(t0, "boss")).toBeUndefined();
	expect(shared.earliestWakeAt(t0, "dev-lead")).toBe(t0 + TAIL_ALERT_COOLDOWN_MS);
	// Without an owner argument the tracker keeps its whole-tracker minimum for the older call sites.
	expect(shared.earliestWakeAt(t0)).toBe(t0 + TAIL_ALERT_COOLDOWN_MS);

	// Same for an in-flight lease held on another owner's straggler key: per-key scheduling asks only that owner's key.
	const leased = new TailAlertTracker();
	leased.reserveCooldown("dev-lead\0direct-straggler\0t-dev", t0);
	expect(nextTailAlertDueAt(input("boss", leased))).toBe(t0);
	expect(nextTailAlertDueAt(input("dev-lead", leased))).toBe(t0 + TAIL_ALERT_LEASE_MS);

	// The owner's own suppression still defers its wake, while the other owner keeps its `now`.
	const bossOwn = new TailAlertTracker();
	bossOwn.commitCooldown("boss\0dept-straggler\0dev:t-dev", t0);
	expect(nextTailAlertDueAt(input("boss", bossOwn))).toBe(t0 + TAIL_ALERT_COOLDOWN_MS);
	expect(tailAlertWakeDelayMs(input("boss", bossOwn))).toBe(TAIL_ALERT_COOLDOWN_MS);
	expect(nextTailAlertDueAt(input("dev-lead", bossOwn))).toBe(t0);
});

it("tail-alert scheduling: one suppression defers only its own alert key, never a sibling alert of the same owner", () => {
	// Failure-first: `earliestWakeAt(now, owner)` took the owner-wide minimum, so a cooldown armed for `t-a` pushed the wake of
	// the unsuppressed sibling `t-b` from `now` to `t-a`'s cooldown end (the reviewer probe measured t0 -> t0+10m).
	const dir = mkdtempSync(join(tmpdir(), "ordon-tail-per-key-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "dev-lead", codename: "Leo", role: "manager", department: "" }]);
	createDepartment(team, paths, { name: "dev", manager: "dev-lead" });
	hireMembers(team, paths, [
		{ name: "dev1", codename: "Aria", role: "worker", department: "dev" },
		{ name: "dev2", codename: "Bram", role: "worker", department: "dev" },
	]);

	const t0 = 4_000_000;
	const straggler = (taskId: string, target: string, startedAgoMs: number): CapacityTaskView => ({
		taskId,
		target,
		assigner: "dev-lead",
		assignerDepartment: "dev",
		state: "active",
		createdAt: t0 - startedAgoMs,
		startedAt: t0 - startedAgoMs,
	});
	// Both tasks are already past the 15-minute threshold and belong to the owner's own direct tier.
	const tasks = [straggler("t-a", "dev1", 20 * 60_000), straggler("t-b", "dev2", 25 * 60_000)];
	const input = (alertTracker: TailAlertTracker) => ({ owner: "dev-lead", team, tasks, now: t0, alertTracker });
	const keyOf = (taskId: string) => `dev-lead\0direct-straggler\0${taskId}`;

	// A cooldown on `t-a` only silences `t-a`: `t-b` is unsuppressed, so the wake stays due now.
	const oneCooldown = new TailAlertTracker();
	oneCooldown.commitCooldown(keyOf("t-a"), t0);
	expect(nextTailAlertDueAt(input(oneCooldown)), "a sibling alert must not inherit another key's cooldown").toBe(t0);
	expect(tailAlertWakeDelayMs(input(oneCooldown))).toBe(0);

	// A cooldown on `t-a` and a lease on `t-b`: the earliest achievable alert is the lease expiry (60s), not the 10-minute
	// cooldown of the other key.
	const mixed = new TailAlertTracker();
	mixed.commitCooldown(keyOf("t-a"), t0);
	mixed.reserveCooldown(keyOf("t-b"), t0);
	expect(nextTailAlertDueAt(input(mixed)), "each key contributes its own suppression end").toBe(t0 + TAIL_ALERT_LEASE_MS);

	// Both keys cooled for different lengths: the shorter cooldown wins because either alert may fire then.
	const twoCooldowns = new TailAlertTracker();
	twoCooldowns.commitCooldown(keyOf("t-a"), t0, 5 * 60_000);
	twoCooldowns.commitCooldown(keyOf("t-b"), t0);
	expect(nextTailAlertDueAt(input(twoCooldowns))).toBe(t0 + 5 * 60_000);

	// Per-key suppression is still per owner: a boss cooldown on the same task id must not defer this manager's sibling.
	const bossCooled = new TailAlertTracker();
	bossCooled.commitCooldown("boss\0dept-straggler\0dev:t-a", t0);
	expect(nextTailAlertDueAt(input(bossCooled))).toBe(t0);
});

it("tail-alert rendering: a cooled worse straggler never masks an eligible sibling winner", () => {
	// Failure-first: the renderer picked `pickWorstBottleneck` first and only then asked whether its key was renderable, so
	// when the *worse* task (t-a) was cooling down, the eligible sibling (t-b) was starved for the whole 10-minute cooldown.
	const dir = mkdtempSync(join(tmpdir(), "ordon-tail-render-starve-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "dev-lead", codename: "Leo", role: "manager", department: "" }]);
	createDepartment(team, paths, { name: "dev", manager: "dev-lead" });
	hireMembers(team, paths, [
		{ name: "dev1", codename: "Aria", role: "worker", department: "dev" },
		{ name: "dev2", codename: "Bram", role: "worker", department: "dev" },
		{ name: "dev3", codename: "Cora", role: "worker", department: "dev" },
		{ name: "dev4", codename: "Dana", role: "worker", department: "dev" },
		{ name: "dev5", codename: "Eli", role: "worker", department: "dev" },
	]);

	const t0 = 5_000_000;
	const straggler = (taskId: string, target: string, startedAgoMs: number): CapacityTaskView => ({
		taskId,
		target,
		assigner: "dev-lead",
		assignerDepartment: "dev",
		state: "active",
		createdAt: t0 - startedAgoMs,
		startedAt: t0 - startedAgoMs,
	});
	// t-a is the worse bottleneck (older), t-b is a second eligible straggler; 1/3 busy keeps the direct trigger's thresholds.
	const tasks = [straggler("t-a", "dev1", 25 * 60_000), straggler("t-b", "dev2", 20 * 60_000)];
	const input = (alertTracker: TailAlertTracker) => ({ owner: "dev-lead", team, tasks, now: t0, alertTracker });

	const cooled = new TailAlertTracker();
	cooled.commitCooldown("dev-lead\0direct-straggler\0t-a", t0);
	const footer = planCapacityFooter(input(cooled)).footer;
	expect(footer, "the eligible sibling must win once the worse one is cooling down").toContain("[Tail-alert] Long-tail bottleneck on t-b");
	expect(footer).not.toContain("t-a");
	// With both keys cooling there is nothing to render, and the scheduler agrees on the earliest end.
	cooled.commitCooldown("dev-lead\0direct-straggler\0t-b", t0);
	expect(planCapacityFooter(input(cooled)).footer).not.toContain("[Tail-alert]");
	expect(nextTailAlertDueAt(input(cooled))).toBe(t0 + TAIL_ALERT_COOLDOWN_MS);
});

it("tail-alert scheduling: a delivered accept edge is excluded instead of rescheduling itself forever", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-tail-accept-seen-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "dev-lead", codename: "Leo", role: "manager", department: "" }]);
	createDepartment(team, paths, { name: "dev", manager: "dev-lead" });
	hireMembers(team, paths, [
		{ name: "dev1", codename: "Aria", role: "worker", department: "dev" },
		{ name: "dev2", codename: "Bram", role: "worker", department: "dev" },
		{ name: "dev3", codename: "Cora", role: "worker", department: "dev" },
	]);

	const t0 = 6_000_000;
	const pending: CapacityTaskView = {
		taskId: "t-rev",
		target: "dev1",
		assigner: "dev-lead",
		assignerDepartment: "dev",
		state: "pending_review",
		reworkCount: 1,
		deliverableVersion: 2,
		createdAt: t0 - 30 * 60_000,
		startedAt: t0 - 30 * 60_000,
	};
	const acceptKey = "dev-lead\0accept\0t-rev:r1:v2";
	const tracker = new TailAlertTracker();
	expect(nextTailAlertDueAt({ owner: "dev-lead", team, tasks: [pending], now: t0, alertTracker: tracker })).toBe(t0);
	// Once the alert was delivered the edge is permanently deduplicated in the renderer, so scheduling it again would only
	// wake the boss to render nothing (the old code did exactly that, at 0ms, forever).
	tracker.commitAcceptEdge(acceptKey);
	expect(nextTailAlertDueAt({ owner: "dev-lead", team, tasks: [pending], now: t0, alertTracker: tracker })).toBeUndefined();
	// An independent sibling straggler keeps its own due point.
	const sibling = { ...pending, taskId: "t-run", state: "active" as const, startedAt: t0 - 20 * 60_000 };
	expect(
		nextTailAlertDueAt({ owner: "dev-lead", team, tasks: [pending, sibling], now: t0, alertTracker: tracker }),
	).toBe(t0);
});

it("tail-alert ownership: Trigger B covers direct-tier owned tasks while department-scoped tasks stay out of its direct idle count", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-tail-owned-vacant-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "dev-lead", codename: "Ada", role: "manager", department: "dev" },
		{ name: "dev-w1", codename: "W1", role: "worker", department: "dev" },
		{ name: "dev-w2", codename: "W2", role: "worker", department: "dev" },
		{ name: "dev-w3", codename: "W3", role: "worker", department: "dev" },
		{ name: "sub-w", codename: "Rose", role: "worker", department: "dev-sub" },
		{ name: "boss-w1", codename: "B1", role: "worker", department: "" },
		{ name: "boss-w2", codename: "B2", role: "worker", department: "" },
		{ name: "boss-w3", codename: "B3", role: "worker", department: "" },
		{ name: "legacy-w", codename: "Liam", role: "worker", department: "legacy" },
	]);
	team.departments = [
		{ name: "dev", manager: "dev-lead", members: ["dev-lead", "dev-w1", "dev-w2", "dev-w3"] },
		{ name: "dev-sub", parent: "dev", manager: "", members: ["sub-w"] },
		{ name: "legacy", manager: "", members: ["legacy-w"] },
	];
	const now = 9_000_000;
	const longActive = (taskId: string, target: string, assigner: string, assignerDepartment: string): CapacityTaskView => ({
		taskId,
		target,
		assigner,
		assignerDepartment,
		state: "active",
		createdAt: now - 20 * 60_000,
		startedAt: now - 20 * 60_000,
		lastProgressAt: now - 20 * 60_000,
	});

	// Manager direct-tier task assigned by a fired lead in the manager's own department is covered by acting ownership;
	// Trigger B renders it and the scheduler uses the direct-straggler cooldown key.
	const directTask = longActive("t-direct", "dev-w1", "old-dev-lead", "dev");
	const mgrTracker = new TailAlertTracker();
	const mgrOut = planCapacityFooter({ owner: "dev-lead", team, tasks: [directTask], now, alertTracker: mgrTracker });
	expect(mgrOut.footer).toContain("[Tail-alert] Long-tail bottleneck on t-direct");
	mgrOut.commit();
	expect(
		nextTailAlertDueAt({ owner: "dev-lead", team, tasks: [directTask], now: now + 1, alertTracker: mgrTracker }),
	).toBe(now + TAIL_ALERT_COOLDOWN_MS);

	// A vacant sub-department's legacy task is department-scoped: Trigger B must not render it using direct idle workers.
	const subTask = longActive("t-sub", "sub-w", "old-sub-lead", "dev-sub");
	const subOut = planCapacityFooter({ owner: "dev-lead", team, tasks: [subTask], now });
	expect(subOut.footer).not.toContain("Long-tail bottleneck on t-sub");
	expect(subOut.footer).not.toContain("[Tail-alert]");

	// Boss direct-tier task assigned by boss renders Trigger B normally.
	const bossDirectTask = longActive("t-boss-direct", "boss-w1", "boss", "");
	const bossDirectTracker = new TailAlertTracker();
	const bossDirectOut = planCapacityFooter({ owner: "boss", team, tasks: [bossDirectTask], now, alertTracker: bossDirectTracker });
	expect(bossDirectOut.footer).toContain("[Tail-alert] Long-tail bottleneck on t-boss-direct");
	bossDirectOut.commit();
	expect(
		nextTailAlertDueAt({ owner: "boss", team, tasks: [bossDirectTask], now: now + 1, alertTracker: bossDirectTracker }),
	).toBe(now + TAIL_ALERT_COOLDOWN_MS);

	// Boss-owned vacant top-level department legacy task is department-scoped; Trigger C gets the render instead of Trigger B.
	const legacyTask = longActive("t-legacy", "legacy-w", "old-lead", "legacy");
	const bossTracker = new TailAlertTracker();
	const bossOut = planCapacityFooter({ owner: "boss", team, tasks: [legacyTask], now, alertTracker: bossTracker });
	expect(bossOut.footer).not.toContain("Long-tail bottleneck on t-legacy");
	expect(bossOut.footer).toContain('[Tail-alert] Cross-department bottleneck in "legacy" (t-legacy:');
});

it("tail-alert scheduling: render-eligibility (ownership and Trigger C scope) matches rendered alerts", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-tail-eligibility-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "dev-lead", codename: "Ada", role: "manager", department: "" }]);
	createDepartment(team, paths, { name: "dev", manager: "dev-lead" });
	hireMembers(team, paths, [
		{ name: "dev-w1", codename: "W1", role: "worker", department: "dev" },
		{ name: "dev-w2", codename: "W2", role: "worker", department: "dev" },
	]);
	const now = 9_500_000;
	const foreignPending: CapacityTaskView = {
		taskId: "t-foreign",
		target: "dev-w1",
		assigner: "boss",
		assignerDepartment: "",
		state: "pending_review",
		reportedDone: true,
		deliverableVersion: 1,
		hasWorktree: true,
		createdAt: now - 30 * 60_000,
	};
	// The sitting manager does not own a boss-assigned pending_review ticket, so neither Trigger A nor the scheduler may
	// claim it (previously `nextTailAlertDueAt` returned `now` while the footer rendered nothing).
	expect(planCapacityFooter({ owner: "dev-lead", team, tasks: [foreignPending], now }).footer).not.toContain("[Tail-alert]");
	expect(nextTailAlertDueAt({ owner: "dev-lead", team, tasks: [foreignPending], now })).toBeUndefined();

	const failedOwned: CapacityTaskView = {
		...foreignPending,
		taskId: "t-failed",
		assigner: "dev-lead",
		assignerDepartment: "dev",
		metricStatus: "failed",
	};
	expect(planCapacityFooter({ owner: "dev-lead", team, tasks: [failedOwned], now }).footer).not.toContain("[Tail-alert]");
	expect(nextTailAlertDueAt({ owner: "dev-lead", team, tasks: [failedOwned], now })).toBeUndefined();
});

it("tail-alert scheduling: Trigger C review tasks match boss rendering, thresholds, and review key", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-tail-c-review-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "dev-lead", codename: "Leo", role: "manager", department: "dev" },
		{ name: "dev-rev", codename: "Rae", role: "reviewer", department: "dev" },
		{ name: "qa-w1", codename: "Q1", role: "worker", department: "qa" },
		{ name: "qa-w2", codename: "Q2", role: "worker", department: "qa" },
		{ name: "qa-w3", codename: "Q3", role: "worker", department: "qa" },
		{ name: "qa-w4", codename: "Q4", role: "worker", department: "qa" },
	]);
	team.departments = [
		{ name: "dev", manager: "dev-lead", members: ["dev-lead", "dev-rev"] },
		{ name: "qa", manager: "", members: ["qa-w1", "qa-w2", "qa-w3", "qa-w4"] },
	];
	const now = 10_000_000;
	const reviewTask: CapacityTaskView = {
		taskId: "t-review",
		target: "dev-rev",
		assigner: "dev-lead",
		assignerDepartment: "dev",
		state: "active",
		reviewOf: "t-subj",
		createdAt: now - 20 * 60_000,
		startedAt: now - 20 * 60_000,
		lastProgressAt: now - 20 * 60_000,
	};
	const tracker = new TailAlertTracker();
	const out = planCapacityFooter({ owner: "boss", team, tasks: [reviewTask], now, alertTracker: tracker });
	expect(out.footer).toContain('[Tail-alert] Cross-department bottleneck in "dev" (t-review:');
	out.commit();
	expect(nextTailAlertDueAt({ owner: "boss", team, tasks: [reviewTask], now: now + 1, alertTracker: tracker })).toBe(
		now + TAIL_ALERT_COOLDOWN_MS,
	);
	const afterOwnerCooldown = now + TAIL_ALERT_OWNER_COOLDOWN_MS + 1;
	expect(
		planCapacityFooter({ owner: "boss", team, tasks: [reviewTask], now: afterOwnerCooldown, alertTracker: tracker }).footer,
	).not.toContain("[Tail-alert]");

	// A non-owned review task can only render through Trigger C, so scheduling uses Trigger C's generic thresholds.
	const freshReview: CapacityTaskView = {
		...reviewTask,
		startedAt: now - 10 * 60_000,
		lastProgressAt: now - 5 * 60_000,
		createdAt: now - 10 * 60_000,
	};
	expect(nextTailAlertDueAt({ owner: "boss", team, tasks: [freshReview], now })).toBe(now + 5 * 60_000);
});

it("tail-alert scheduling: Trigger C orphan task (missing target member) shares its department key with rendering", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-tail-c-orphan-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "qa-w1", codename: "Q1", role: "worker", department: "qa" },
		{ name: "qa-w2", codename: "Q2", role: "worker", department: "qa" },
		{ name: "qa-w3", codename: "Q3", role: "worker", department: "qa" },
		{ name: "qa-w4", codename: "Q4", role: "worker", department: "qa" },
	]);
	team.departments = [
		{ name: "qa", manager: "", members: ["qa-w1", "qa-w2", "qa-w3", "qa-w4"] },
		{ name: "dev2", manager: "", members: [] },
	];
	const now = 11_000_000;
	const orphan: CapacityTaskView = {
		taskId: "t-orphan",
		target: "ghost",
		assigner: "old-lead",
		assignerDepartment: "dev2",
		state: "active",
		createdAt: now - 20 * 60_000,
		startedAt: now - 20 * 60_000,
		lastProgressAt: now - 20 * 60_000,
	};
	const tracker = new TailAlertTracker();
	const out = planCapacityFooter({ owner: "boss", team, tasks: [orphan], now, alertTracker: tracker });
	expect(out.footer).toContain('[Tail-alert] Cross-department bottleneck in "dev2" (t-orphan:');
	out.commit();
	expect(nextTailAlertDueAt({ owner: "boss", team, tasks: [orphan], now: now + 1, alertTracker: tracker })).toBe(
		now + TAIL_ALERT_COOLDOWN_MS,
	);
});

it("forceFull re-renders refresh objective [Capacity] + [READY] without emitting any soft [Hint]", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-hint-forcefull-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "bai", codename: "Bai", role: "worker", department: "" },
		{ name: "ning", codename: "Ning", role: "reviewer", department: "" },
	]);
	saveTeam(paths, team);
	const delta = new FooterDeltaTracker();
	const t0 = 3_000_000;
	const tasks: CapacityTaskView[] = [
		{
			taskId: "t-hint-once",
			target: "bai",
			assigner: "boss",
			state: "pending_review",
			reportedDone: true,
			deliverableVersion: 1,
			hasWorktree: true,
			deliverableDiffStat: { files: 1, added: 2, deleted: 0 },
			createdAt: t0 - 120_000,
		},
	];
	const first = planCapacityFooter({ owner: "boss", team, tasks, now: t0, deltaTracker: delta });
	expect(first.footer).toContain("[Capacity]");
	expect(first.footer).toContain("[READY]");
	expect(first.footer).not.toContain("[Hint]");
	first.commit();

	const forced1 = planCapacityFooter({ owner: "boss", team, tasks, now: t0 + 60_000, deltaTracker: delta, forceFull: true });
	forced1.commit();
	expect(forced1.footer).toContain("[Capacity]");
	expect(forced1.footer).toContain("[READY]");
	expect(forced1.footer).not.toContain("[Hint]");

	const forced2 = planCapacityFooter({ owner: "boss", team, tasks, now: t0 + 120_000, deltaTracker: delta, forceFull: true });
	forced2.commit();
	expect(forced2.footer).not.toContain("[Hint]");
});

it("runtime tail-alert wake: a silent 15-minute stretch still pings the boss once, and cancelling stops the timer for good", async () => {
	// Failure-first: before the delivery layer armed a wake, `nextTailAlertDueAt`/`createTailAlertWake` had no production
	// caller, so a boss who never wrote a message learned about a straggler only on their next unrelated turn.
	const dir = mkdtempSync(join(tmpdir(), "ordon-tail-runtime-wake-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "dev-lead", codename: "Leo", role: "manager", department: "" },
		{ name: "ops-lead", codename: "Pia", role: "manager", department: "" },
	]);
	createDepartment(team, paths, { name: "dev", manager: "dev-lead" });
	createDepartment(team, paths, { name: "ops", manager: "ops-lead" });
	hireMembers(team, paths, [
		{ name: "w1", codename: "Aria", role: "worker", department: "dev" },
		{ name: "w2", codename: "Bram", role: "worker", department: "dev" },
		{ name: "o1", codename: "Ona", role: "worker", department: "ops" },
		{ name: "o2", codename: "Ozzy", role: "worker", department: "ops" },
	]);
	saveTeam(paths, team);

	const bossPayloads: string[] = [];
	const bossViz: Array<{ kind: string; from?: string; to?: string; messageKind?: string; summary?: string }> = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-tail-runtime-wake",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossPayloads.push(text);
			return true;
		},
		onViz: (event) => {
			bossViz.push(event as { kind: string; from?: string; to?: string; messageKind?: string; summary?: string });
		},
	});
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	// A member turn that never finishes: the task stays `active` with its `run.started` stamp, exactly like a long tail.
	rt.pool.runTask = () => new Promise(() => {});

	vi.useFakeTimers();
	try {
		rt.start();
		// One leaf straggler in `dev` while the whole `ops` department sits idle: Trigger C's numeric thresholds are met, and the
		// boss (who leads every department) is the owner whose wake must fire without any further message.
		await rt.createTask("w1", "Very long tail task");
		// No `settlePending` here: the member turn never finishes, so its drain promise would only exit via a real 3s timer.
		await vi.advanceTimersByTimeAsync(0);
		bossPayloads.length = 0;

		// Mountain-stuck notices are unrelated boss traffic; only a `[Tail-alert]` wake counts here.
		const tailAlertWakes = () => bossPayloads.filter((payload) => payload.includes("[Tail-alert]"));

		// No message is produced by hand: only the armed wake can fire (a completely silent task crosses `TAIL_NO_PROGRESS_MS` at 10m).
		await vi.advanceTimersByTimeAsync(TAIL_NO_PROGRESS_MS - 1);
		expect(tailAlertWakes(), "nothing is due before the 10-minute silent-progress crossing").toHaveLength(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(tailAlertWakes(), "the crossing itself wakes the boss").toHaveLength(1);
		expect(tailAlertWakes()[0]!.split("\n")[0], "standalone wake must start with a non-empty first line so Pi Follow-up preview is never blank").toMatch(/^\[Capacity\] /);
		expect(tailAlertWakes()[0]).toContain('[Tail-alert] Cross-department bottleneck in "dev"');
		expect(tailAlertWakes()[0]).toContain("no progress");
		expect((tailAlertWakes()[0]!.match(/\[Capacity\]/g) ?? []).length).toBe(1);
		expect(
			bossViz.some(
				(e) =>
					e.kind === "message" &&
					e.from === "system" &&
					e.to === "boss" &&
					e.messageKind === "system" &&
					e.summary?.includes("[Tail-alert]"),
			),
			"boss tail-alert wake must animate from the top-right system node",
		).toBe(true);

		// One wake per alert: the committed cooldown holds the next 10 minutes, then the same straggler alerts again.
		await vi.advanceTimersByTimeAsync(TAIL_ALERT_COOLDOWN_MS - 1);
		expect(tailAlertWakes()).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(tailAlertWakes(), "the cooldown end re-arms one more wake").toHaveLength(2);

		// Cancelling drops the armed timer: a long silent stretch afterwards must stay silent (no leak, no late fire).
		const timersBeforeCancel = vi.getTimerCount();
		(
			rt as unknown as { delivery: { cancelTailAlertWake: () => void } }
		).delivery.cancelTailAlertWake();
		expect(vi.getTimerCount(), "cancelling the wake drops exactly one armed timer").toBe(timersBeforeCancel - 1);
		await vi.advanceTimersByTimeAsync(TAIL_LONG_TASK_MS * 3);
		expect(tailAlertWakes(), "a cancelled wake never fires").toHaveLength(2);
	} finally {
		vi.useRealTimers();
		await rt.stopAndWait();
	}
});

it("runtime tail-alert wake: an exhausted retry budget stays quiet until a real outbound footer re-arms it", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-tail-exhaust-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	tailWakeTestTeam(paths, false);
	const bossPayloads: string[] = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-tail-exhaust",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossPayloads.push(text);
			return true;
		},
	});
	(rt.pool as unknown as { say: () => Promise<void> }).say = async () => {};
	(rt.pool as unknown as { insert: () => Promise<string> }).insert = async () => "";
	(rt.pool as unknown as { runTask: () => Promise<never> }).runTask = () => new Promise(() => {});

	vi.useFakeTimers();
	try {
		const delivery = (rt as unknown as {
			delivery: { fireTailAlertWake: () => void; tailWakeRetries: number; cancelTailAlertWake: () => void };
		}).delivery;
		const fireTimes: number[] = [];
		const fire = delivery.fireTailAlertWake.bind(delivery);
		delivery.fireTailAlertWake = () => {
			fireTimes.push(Date.now());
			fire();
		};

		rt.start();
		await rt.createTask("w1", "Very long tail task");
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(TAIL_LONG_TASK_MS);
		await vi.advanceTimersByTimeAsync(TAIL_ALERT_WAKE_RETRY_MS * 5);
		expect(fireTimes, "one fire plus the bounded retries").toHaveLength(1 + TAIL_ALERT_WAKE_MAX_RETRIES);
		expect(delivery.tailWakeRetries).toBe(TAIL_ALERT_WAKE_MAX_RETRIES);

		// Budget spent: hours of silence must not fire again (a reset-on-render bug would keep firing every 60s forever).
		await vi.advanceTimersByTimeAsync(TAIL_ALERT_COOLDOWN_MS * 18);
		expect(fireTimes, "no wake fires after the budget is spent").toHaveLength(1 + TAIL_ALERT_WAKE_MAX_RETRIES);

		// A real boss footer resets the budget and re-arms the chain, so the wake is not dead for the rest of the session.
		(
			rt as unknown as { delivery: { deliverBossDirect: (text: string, urgent: boolean) => boolean } }
		).delivery.deliverBossDirect("A real notice", false);
		expect(delivery.tailWakeRetries).toBe(0);
		await vi.advanceTimersByTimeAsync(TAIL_ALERT_WAKE_RETRY_MS * 10);
		expect(fireTimes.length, "a fresh budget, still bounded").toBeLessThanOrEqual(2 * (1 + TAIL_ALERT_WAKE_MAX_RETRIES));
	} finally {
		vi.useRealTimers();
		await rt.stopAndWait();
	}
});

it("runtime tail-alert wake: settling a ticket re-arms a spent retry budget without any boss-bound chrome", async () => {
	// Failure-first: the budget was only reset by a boss-bound outbound footer, so after 4 failed wakes a settled ticket
	// left the remaining stragglers silent for the rest of the session.
	const dir = mkdtempSync(join(tmpdir(), "ordon-tail-finish-rearm-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	tailWakeTestTeam(paths, false);
	const bossPayloads: string[] = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-tail-finish-rearm",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossPayloads.push(text);
			return true;
		},
	});
	(rt.pool as unknown as { say: () => Promise<void> }).say = async () => {};
	(rt.pool as unknown as { insert: () => Promise<string> }).insert = async () => "";
	(rt.pool as unknown as { runTask: () => Promise<never> }).runTask = () => new Promise(() => {});

	vi.useFakeTimers();
	try {
		const delivery = (rt as unknown as {
			delivery: { fireTailAlertWake: () => void; tailWakeRetries: number };
		}).delivery;
		const fireTimes: number[] = [];
		const fire = delivery.fireTailAlertWake.bind(delivery);
		delivery.fireTailAlertWake = () => {
			fireTimes.push(Date.now());
			fire();
		};

		rt.start();
		const first = await rt.createTask("w1", "Very long tail task");
		const second = await rt.createTask("w1", "Another very long tail task");
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(TAIL_LONG_TASK_MS);
		await vi.advanceTimersByTimeAsync(TAIL_ALERT_WAKE_RETRY_MS * 5);
		expect(fireTimes).toHaveLength(1 + TAIL_ALERT_WAKE_MAX_RETRIES);
		expect(delivery.tailWakeRetries).toBe(TAIL_ALERT_WAKE_MAX_RETRIES);
		await vi.advanceTimersByTimeAsync(TAIL_ALERT_COOLDOWN_MS * 18);
		expect(fireTimes, "silent once the budget is spent").toHaveLength(1 + TAIL_ALERT_WAKE_MAX_RETRIES);

		// A real lifecycle transition: the boss settles one ticket. No boss-bound footer is produced, yet the remaining
		// straggler must be able to wake the boss again.
		const before = fireTimes.length;
		const finishPromise = rt.finishTask("boss", first.taskId, { outcome: "cancelled" });
		// Settlement waits up to 5s for the aborted turn to settle its own usage bucket; the pool turn never resolves here.
		await vi.advanceTimersByTimeAsync(6_000);
		const finish = await finishPromise;
		expect(finish.ok, finish.message).toBe(true);
		expect(delivery.tailWakeRetries, "the settle path resets the spent budget").toBeLessThanOrEqual(1);
		await vi.advanceTimersByTimeAsync(TAIL_ALERT_WAKE_RETRY_MS * 5);
		expect(fireTimes.length, "a fresh budget is spent again, still bounded").toBeGreaterThan(before);
		expect(fireTimes.length).toBeLessThanOrEqual(before + 1 + TAIL_ALERT_WAKE_MAX_RETRIES);
		expect(second).toBeTruthy();
	} finally {
		vi.useRealTimers();
		await rt.stopAndWait();
	}
});

it("runtime tail-alert wake: a member run that ends on its own re-arms a spent retry budget while going idle", async () => {
	// Failure-first: the budget was reset only by a boss-bound footer or a settled ticket, so a run that simply ended
	// (member back to idle) left the wake silent for the rest of the session even though another straggler was still busy.
	const dir = mkdtempSync(join(tmpdir(), "ordon-tail-idle-rearm-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	tailWakeTestTeam(paths, false);
	const bossPayloads: string[] = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-tail-idle-rearm",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossPayloads.push(text);
			return true;
		},
	});
	(rt.pool as unknown as { say: () => Promise<void> }).say = async () => {};
	(rt.pool as unknown as { insert: () => Promise<string> }).insert = async () => "";
	// w1 ends its turn naturally 25 simulated minutes in (member goes idle, no submission); w2 stays busy with its own
	// long task, so the boss still has a straggler to hear about.
	rt.pool.runTask = async (member: string) => {
		if (member === "w2") return new Promise<never>(() => {});
		await new Promise<void>((resolve) => setTimeout(resolve, TAIL_LONG_TASK_MS + 10 * 60_000));
		return { status: "failed" as const, text: "", error: "turn ended without a report" };
	};

	vi.useFakeTimers();
	try {
		const delivery = (rt as unknown as {
			delivery: { fireTailAlertWake: () => void; tailWakeRetries: number };
		}).delivery;
		const fireTimes: number[] = [];
		const fire = delivery.fireTailAlertWake.bind(delivery);
		delivery.fireTailAlertWake = () => {
			fireTimes.push(Date.now());
			fire();
		};

		rt.start();
		// Dispatched by the manager: the run-end reply goes to dev-lead, so the boss sees no outbound footer.
		await rt.createTask("w1", "Very long tail task", "dev-lead");
		await rt.createTask("w2", "Another very long tail task", "dev-lead");
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(TAIL_LONG_TASK_MS);
		await vi.advanceTimersByTimeAsync(TAIL_ALERT_WAKE_RETRY_MS * 5);
		expect(fireTimes, "one fire plus the bounded retries while both members are busy").toHaveLength(
			1 + TAIL_ALERT_WAKE_MAX_RETRIES,
		);
		expect(delivery.tailWakeRetries).toBe(TAIL_ALERT_WAKE_MAX_RETRIES);
		// Exhausted and quiet: nothing is armed any more.
		expect((delivery as unknown as { tailWake?: unknown }).tailWake).toBeUndefined();

		// The w1 run ends naturally at 25 minutes: no settle, no benchmark footer — only the member turning idle.
		// Stop right there, before the newly armed cooldown due point, so the arming can be observed.
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		const status = (rt as unknown as { tracker: { get: (name: string) => { state?: string } | undefined } }).tracker.get("w1");
		expect(status?.state, "the member really went idle through the normal run-end path").toBe("idle");
		expect(delivery.tailWakeRetries, "the run end reset the spent budget").toBe(0);
		expect(bossPayloads, "no boss-bound outbound was produced along the way").toHaveLength(0);
		// Re-armed without any boss-bound outbound: the next alert's own cooldown bounds the wait, never silence for the session.
		const armedAt = (delivery as unknown as { tailWake?: { dueAt: number } }).tailWake?.dueAt;
		expect(armedAt, "the idle transition re-armed the wake").toBeTypeOf("number");
		expect(armedAt!).toBeLessThanOrEqual(Date.now() + TAIL_ALERT_COOLDOWN_MS + TAIL_ALERT_WAKE_RETRY_MS);
		await vi.advanceTimersByTimeAsync(TAIL_ALERT_COOLDOWN_MS * 2);
		expect(fireTimes.length, "a fresh budget is spent again, still bounded").toBeGreaterThan(1 + TAIL_ALERT_WAKE_MAX_RETRIES);
		expect(fireTimes.length).toBeLessThanOrEqual(2 * (1 + TAIL_ALERT_WAKE_MAX_RETRIES));
	} finally {
		vi.useRealTimers();
		await rt.stopAndWait();
	}
});

function queueBgTaskOnAdmission(rt: OrdonRuntime, owner: string, dir: string) {
	rt.gateQueue.updateConfig({ maxConcurrency: 1 });
	const hold = rt.gateQueue.tryAcquireImmediate("test-hold");
	expect(hold, "test hold permit occupies the only gate slot").toBeDefined();
	const started = rt.bgTasks.start({
		owner,
		command: 'node -e "setTimeout(() => {}, 600000)"',
		dir,
		dirLabel: "root",
	});
	expect(started.ok).toBe(true);
	expect(rt.bgTasks.runningSummariesOf(owner)[0]?.status, "task starts queued behind the hold").toBe("queued");
	return hold!;
}

it("runtime tail-alert wake: queued bg_task admission re-arms Boss wake for the newly silent running command", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-bg-admit-boss-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	tailWakeTestTeam(paths, false);
	const bossPayloads: string[] = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "[REDACTED]",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossPayloads.push(text);
			return true;
		},
	});
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = () => new Promise(() => {});

	vi.useFakeTimers();
	try {
		rt.start();
		const delivery = (rt as unknown as {
			delivery: { tailWake?: { dueAt: number }; armAllTailAlertWakes: () => void };
		}).delivery;
		const hold = queueBgTaskOnAdmission(rt, "boss", dir);
		expect(delivery.tailWake, "no wake is armed while the only bg_task is still queued").toBeUndefined();
		const queuedProgress = rt.formatActiveProgress("boss");
		expect(queuedProgress, "in-flight progress labels the queued command truthfully").toContain("· queued #1 ·");
		expect(queuedProgress).not.toContain("· running ·");

		hold.release();
		await vi.advanceTimersByTimeAsync(0);
		expect(rt.bgTasks.runningSummariesOf("boss")[0]?.status).toBe("running");
		expect(rt.formatActiveProgress("boss"), "admitted command is now labeled running").toContain("· running ·");
		const admittedAt = Date.now();
		expect(delivery.tailWake?.dueAt, "admission re-arms Boss wake for the running silent command").toBe(
			admittedAt + TAIL_BG_SILENT_MS,
		);

		await vi.advanceTimersByTimeAsync(TAIL_BG_SILENT_MS);
		const alerts = bossPayloads.filter((p) => p.includes("[Tail-alert] Background command bg-1"));
		expect(alerts, "the re-armed wake fires a background-command tail alert").toHaveLength(1);
	} finally {
		vi.useRealTimers();
		await rt.stopAndWait();
	}
});

it("runtime tail-alert wake: queued bg_task admission arms only the sitting manager owner, never Boss", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-bg-admit-mgr-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	tailWakeTestTeam(paths, false);
	const bossPayloads: string[] = [];
	const memberInserts: Array<{ member: string; text: string; mode?: string }> = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "[REDACTED]",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossPayloads.push(text);
			return true;
		},
	});
	rt.pool.say = async () => {};
	rt.pool.insert = async (member: string, text: string, _deliveryId?: string, mode?: "steer" | "followUp") => {
		memberInserts.push({ member, text, mode });
		return "";
	};
	rt.pool.runTask = () => new Promise(() => {});

	vi.useFakeTimers();
	try {
		rt.start();
		rt.tracker.observe("dev-lead", { kind: "waiting", deadlineAt: Date.now() + 3_600_000 });
		const delivery = (rt as unknown as {
			delivery: { tailWakes: Map<string, { dueAt: number }> };
		}).delivery;
		const hold = queueBgTaskOnAdmission(rt, "dev-lead", dir);
		expect(delivery.tailWakes.has("dev-lead"), "manager has no wake while its bg_task is queued").toBe(false);

		hold.release();
		await vi.advanceTimersByTimeAsync(0);
		const admittedAt = Date.now();
		expect(delivery.tailWakes.get("dev-lead")?.dueAt, "admission arms the manager owner wake").toBe(
			admittedAt + TAIL_BG_SILENT_MS,
		);
		expect(delivery.tailWakes.has("boss"), "manager admission does not arm or steal the Boss slot").toBe(false);

		await vi.advanceTimersByTimeAsync(TAIL_BG_SILENT_MS);
		const alerts = memberInserts.filter(
			(m) => m.member === "dev-lead" && m.text.includes("[Tail-alert] Background command bg-1"),
		);
		expect(alerts, "the manager wake fires via steer to its own owner").toHaveLength(1);
		expect(alerts[0]!.mode).toBe("steer");
		expect(bossPayloads.filter((p) => p.includes("[Tail-alert]")), "Boss receives no alert").toHaveLength(0);
	} finally {
		vi.useRealTimers();
		await rt.stopAndWait();
	}
});

it("runtime tail-alert wake: leaf bg_task admission never arms a tail wake", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-bg-admit-leaf-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	tailWakeTestTeam(paths, false);
	const bossPayloads: string[] = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "[REDACTED]",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossPayloads.push(text);
			return true;
		},
	});
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = () => new Promise(() => {});

	vi.useFakeTimers();
	try {
		rt.start();
		const delivery = (rt as unknown as {
			delivery: { tailWake?: { dueAt: number }; tailWakes: Map<string, { dueAt: number }> };
		}).delivery;
		const hold = queueBgTaskOnAdmission(rt, "w1", dir);
		hold.release();
		await vi.advanceTimersByTimeAsync(0);
		expect(rt.bgTasks.runningSummariesOf("w1")[0]?.status).toBe("running");
		expect(delivery.tailWakes.has("w1"), "leaf owners are ineligible for tail wakes").toBe(false);
		expect(delivery.tailWake, "leaf admission does not arm the Boss wake").toBeUndefined();

		await vi.advanceTimersByTimeAsync(TAIL_BG_SILENT_MS);
		expect(bossPayloads.filter((p) => p.includes("[Tail-alert]")), "no tail alert for leaf-owned bg_task").toHaveLength(0);
	} finally {
		vi.useRealTimers();
		await rt.stopAndWait();
	}
});

function tailWakeTestTeam(paths: ReturnType<typeof ordonPaths>, withOps: boolean): void {
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths,
		withOps
			? [
					{ name: "dev-lead", codename: "Leo", role: "manager" as const, department: "" },
					{ name: "ops-lead", codename: "Pia", role: "manager" as const, department: "" },
				]
			: [{ name: "dev-lead", codename: "Leo", role: "manager" as const, department: "" }],
	);
	createDepartment(team, paths, { name: "dev", manager: "dev-lead" });
	if (withOps) createDepartment(team, paths, { name: "ops", manager: "ops-lead" });
	hireMembers(team, paths, [
		{ name: "w1", codename: "Aria", role: "worker" as const, department: "dev" },
		{ name: "w2", codename: "Bram", role: "worker" as const, department: "dev" },
		...(withOps
			? [
					{ name: "o1", codename: "Ona", role: "worker" as const, department: "ops" },
					{ name: "o2", codename: "Ozzy", role: "worker" as const, department: "ops" },
				]
			: []),
	]);
	saveTeam(paths, team);
}

it("runtime tail-alert wake: a due wake that renders no alert retries at a bounded floor instead of spinning at 0ms", async () => {
	// Failure-first: `fireTailAlertWake` re-armed through `decorateOutboundPayload` and returned without cancelling that
	// timer, so a conservative due point that renders only `[Capacity]` scheduled itself again at 0ms forever.
	const dir = mkdtempSync(join(tmpdir(), "ordon-tail-norender-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	tailWakeTestTeam(paths, false);
	const bossPayloads: string[] = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-tail-norender",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossPayloads.push(text);
			return true;
		},
	});
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = () => new Promise(() => {});

	vi.useFakeTimers();
	try {
		rt.start();
		await rt.createTask("w1", "Very long tail task");
		await vi.advanceTimersByTimeAsync(0);
		const delivery = (rt as unknown as { delivery: { fireTailAlertWake: () => void; tailWakeRetries: number } }).delivery;
		const fireTimes: number[] = [];
		const fire = delivery.fireTailAlertWake.bind(delivery);
		delivery.fireTailAlertWake = () => {
			fireTimes.push(Date.now());
			fire();
		};
		const tailAlertWakes = () => bossPayloads.filter((payload) => payload.includes("[Tail-alert]"));

		// Only one department exists, so the boss has nothing renderable while the scheduler still sees the straggler.
		await vi.advanceTimersByTimeAsync(TAIL_LONG_TASK_MS);
		expect(tailAlertWakes()).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(TAIL_ALERT_COOLDOWN_MS * 2);
		// Bounded: every retry keeps at least one lease window of spacing, so there is no 0ms loop; an unrelated outbound
		// notice may re-arm from fresh state, which still respects the floor. 35 simulated minutes allow at most 35 fires
		// at that spacing (a 0ms spin would produce thousands).
		expect(fireTimes.length, "one fire + bounded retries, then quiet").toBe(1 + TAIL_ALERT_WAKE_MAX_RETRIES);
		expect(delivery.tailWakeRetries).toBe(TAIL_ALERT_WAKE_MAX_RETRIES);
		for (let i = 1; i < fireTimes.length; i += 1) {
			expect(fireTimes[i]! - fireTimes[i - 1]!).toBeGreaterThanOrEqual(TAIL_ALERT_WAKE_RETRY_MS);
		}
		expect(tailAlertWakes()).toHaveLength(0);
	} finally {
		vi.useRealTimers();
		await rt.stopAndWait();
	}
});

it("runtime tail-alert wake: a manager-dispatched task with no boss-bound message still arms a wake", async () => {
	// Failure-first: wake was only armed by an outbound boss footer, so a task dispatched by a manager (receipt goes to the
	// manager) left the boss with no timer at all.
	const dir = mkdtempSync(join(tmpdir(), "ordon-tail-manager-dispatch-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	tailWakeTestTeam(paths, true);
	const bossPayloads: string[] = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-tail-manager-dispatch",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossPayloads.push(text);
			return true;
		},
	});
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = () => new Promise(() => {});

	vi.useFakeTimers();
	try {
		rt.start();
		// The assigner is the manager: the dispatch receipt never reaches the boss.
		await rt.createTask("w1", "Very long tail task", "dev-lead");
		await vi.advanceTimersByTimeAsync(0);
		const tailAlertWakes = () => bossPayloads.filter((payload) => payload.includes("[Tail-alert]"));
		await vi.advanceTimersByTimeAsync(TAIL_LONG_TASK_MS);
		expect(tailAlertWakes(), "the boss still wakes on the 15-minute crossing").toHaveLength(1);
		expect(tailAlertWakes()[0]).toContain('[Tail-alert] Cross-department bottleneck in "dev"');
	} finally {
		vi.useRealTimers();
		await rt.stopAndWait();
	}
});

it("runtime tail-alert wake: a refused wake retries with backoff and leaves the alert in place", async () => {
	// Failure-first: refusal re-armed immediately, so a front end that keeps refusing spun at 0ms.
	const dir = mkdtempSync(join(tmpdir(), "ordon-tail-refuse-wake-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	tailWakeTestTeam(paths, true);
	let bossAccepting = false;
	const bossPayloads: string[] = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-tail-refuse-wake",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			if (!bossAccepting) return false;
			bossPayloads.push(text);
			return true;
		},
	});
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = () => new Promise(() => {});

	vi.useFakeTimers();
	try {
		rt.start();
		await rt.createTask("w1", "Very long tail task", "dev-lead");
		await vi.advanceTimersByTimeAsync(0);
		const delivery = (rt as unknown as { delivery: { fireTailAlertWake: () => void; tailWakeRetries: number } }).delivery;
		const fireTimes: number[] = [];
		const fire = delivery.fireTailAlertWake.bind(delivery);
		delivery.fireTailAlertWake = () => {
			fireTimes.push(Date.now());
			fire();
		};
		await vi.advanceTimersByTimeAsync(TAIL_LONG_TASK_MS);
		await vi.advanceTimersByTimeAsync(TAIL_ALERT_WAKE_RETRY_MS * 5);
		expect(bossPayloads, "a refused wake delivers nothing").toHaveLength(0);
		expect(fireTimes.length, "one fire + bounded retries, never a 0ms loop").toBe(1 + TAIL_ALERT_WAKE_MAX_RETRIES);
		for (let i = 1; i < fireTimes.length; i += 1) {
			expect(fireTimes[i]! - fireTimes[i - 1]!).toBeGreaterThanOrEqual(TAIL_ALERT_WAKE_RETRY_MS);
		}
		expect(delivery.tailWakeRetries).toBe(TAIL_ALERT_WAKE_MAX_RETRIES);

		// The refusals released every lease, so the next accepted footer still carries the alert.
		bossAccepting = true;
		const footer = rt.formatCapacityFooter("boss");
		expect(footer).toContain("[Tail-alert] Cross-department bottleneck");
	} finally {
		vi.useRealTimers();
		await rt.stopAndWait();
	}
});

it("runtime delivery: a refused boss delivery releases the alert lease so a later macrotask retry still carries [Tail-alert]", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-cap-lease-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Aria", role: "worker", department: "" },
		{ name: "w2", codename: "Bram", role: "worker", department: "" },
		{ name: "w3", codename: "Cora", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	let bossAccepting = false;
	const bossPayloads: string[] = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-cap-lease",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			if (!bossAccepting) return false;
			bossPayloads.push(text);
			return true;
		},
	});
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = async () => ({ status: "done", text: "done" });

	try {
		rt.start();
		const t1 = await rt.createTask("w1", "Fix lease edge");
		await rt.settlePending(3000);
		(rt as unknown as { tasks: { mutateAssignedTasks: (fn: (m: Map<string, { reworkCount?: number }>, dirty: () => void) => void) => void } }).tasks.mutateAssignedTasks((m, dirty) => {
			const row = m.get(t1.taskId);
			if (row) {
				row.reworkCount = 1;
				dirty();
			}
		});
		bossPayloads.length = 0;

		const loaded = loadTeam(paths);
		(
			rt as unknown as {
				delivery: {
					deliverDeliverable: (m: (typeof loaded.members)["w1"], e: RackEvent) => void;
				};
			}
		).delivery.deliverDeliverable(loaded.members.w1!, {
			kind: "deliver",
			generation: 1,
			taskId: t1.taskId,
			fields: { summary: "Lease tightened.", reworkResponse: "Lease released on refusal." },
			body: "## Summary\n\nLease tightened.\n\n## Rework Response\n\nLease released on refusal.",
			expectedVersion: 1,
		});
		expect(bossPayloads).toHaveLength(0);

		// The retry runs after a macrotask boundary, i.e. still inside the 60s lease window: only an explicit release keeps the alert.
		await new Promise((resolve) => setTimeout(resolve, 0));
		bossAccepting = true;
		expect(rt.flushFollowUps("boss")).toBe(true);
		expect(bossPayloads).toHaveLength(1);
		const merged = bossPayloads[0]!;
		expect((merged.match(/\[Capacity\]/g) ?? []).length).toBe(1);
		expect(merged).toContain(`[Tail-alert] ${t1.taskId} awaits your acceptance`);

	} finally {
		await rt.stopAndWait();
	}
});

it("runtime delivery: a failed manager insert and follow-up flush replay the handover with one [Capacity] and its [Tail-alert]", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-cap-handover-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "dev-lead", codename: "Leo", role: "manager", department: "" }]);
	createDepartment(team, paths, { name: "dev", manager: "dev-lead" });
	hireMembers(team, paths, [
		{ name: "w1", codename: "Aria", role: "worker", department: "dev" },
		{ name: "w2", codename: "Bram", role: "worker", department: "dev" },
		{ name: "w3", codename: "Cora", role: "worker", department: "dev" },
		{ name: "r1", codename: "Rae", role: "reviewer", department: "dev" },
	]);
	saveTeam(paths, team);

	const rt = new OrdonRuntime({ cwd: dir, sessionId: "sess-cap-handover", idleCoalesceMs: 0, deliverToBoss: () => true });
	rt.pool.say = async () => {};
	rt.pool.runTask = async () => ({ status: "done", text: "done" });
	// The manager rack is offline: every delivery to `dev-lead` fails, so both the direct receipt and the batched flush fall back
	// to the department handover book.
	rt.pool.insert = async (owner: string) => {
		if (owner === "dev-lead") throw new RackNotSentError("manager rack offline");
		return "";
	};

	try {
		rt.start();
		const t1 = await rt.createTask("w1", "Fix handover alert", "dev-lead");
		await rt.settlePending(3000);
		(rt as unknown as { tasks: { mutateAssignedTasks: (fn: (m: Map<string, { reworkCount?: number }>, dirty: () => void) => void) => void } }).tasks.mutateAssignedTasks((m, dirty) => {
			const row = m.get(t1.taskId);
			if (row) {
				row.reworkCount = 1;
				dirty();
			}
		});

		// 1) Direct receipt path: the completion receipt cannot reach the idle manager and is replayed as a handover, which must
		// carry the same decorated block (`[Capacity]` + the acceptance `[Tail-alert]`) instead of the raw payload.
		const loaded = loadTeam(paths);
		(
			rt as unknown as {
				delivery: {
					deliverDeliverable: (m: (typeof loaded.members)["w1"], e: RackEvent) => void;
				};
			}
		).delivery.deliverDeliverable(loaded.members.w1!, {
			kind: "deliver",
			generation: 1,
			taskId: t1.taskId,
			fields: { summary: "Handover alert kept.", reworkResponse: "Footer survives the replay." },
			body: "## Summary\n\nHandover alert kept.\n\n## Rework Response\n\nFooter survives the replay.",
			expectedVersion: 1,
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		const replayed = readHandover(paths, "dev");
		const receipt = replayed.at(-1)!;
		expect(receipt.text).toContain("submitted for acceptance");
		expect((receipt.text.match(/\[Capacity\]/g) ?? []).length).toBe(1);
		expect(receipt.text).toContain(`[Tail-alert] ${t1.taskId} awaits your acceptance`);
		const afterReceipt = replayed.length;

		// 2) Batched follow-up flush: a multi-item block keeps one `[Capacity]` block on its last entry, so the alert is neither
		// lost nor duplicated per item.
		const batcher = (rt as unknown as { followUpBatcher: { enqueue: (owner: string, item: object) => unknown } }).followUpBatcher;
		batcher.enqueue("dev-lead", { text: "[progress from Aria] review half done", kind: "report", from: "w1", department: "dev" });
		batcher.enqueue("dev-lead", { text: "[progress from Bram] suite green", kind: "report", from: "w2", department: "dev" });
		expect(rt.flushFollowUps("dev-lead")).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 0));
		const book = readHandover(paths, "dev");
		expect(book).toHaveLength(afterReceipt + 2);
		const [first, second] = book.slice(afterReceipt);
		expect(first!.text).toBe("[progress from Aria] review half done");
		expect(second!.text).toContain("[progress from Bram] suite green");
		const joined = `${first!.text}\n${second!.text}`;
		expect((joined.match(/\[Capacity\]/g) ?? []).length).toBe(1);
		expect(joined).toContain(`[Tail-alert] ${t1.taskId} awaits your acceptance`);
	} finally {
		await rt.stopAndWait();
	}
});

it("capacity footer: standalone empty-body payloads omit leading blank lines and round-trip through stripCapacityFooter", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-cap-standalone-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	tailWakeTestTeam(paths, true);
	const team = loadTeam(paths);
	const now = 2_000_000;
	const input = {
		owner: "boss",
		team,
		tasks: [
			{
				taskId: "t-standalone-1",
				target: "w1",
				assigner: "dev-lead",
				state: "active" as const,
				createdAt: now - TAIL_LONG_TASK_MS - 1_000,
			},
		],
		now,
	};

	const standalone = appendCapacityFooter("", input);
	expect(standalone.startsWith("[Capacity] "), `standalone footer must not start with leading newlines: ${JSON.stringify(standalone)}`).toBe(true);
	expect(standalone).toContain('[Tail-alert] Cross-department bottleneck in "dev"');
	expect(stripCapacityFooter(standalone), "stripCapacityFooter must remove a standalone footer cleanly").toBe("");
	expect(appendCapacityFooter("  \n\n", input), "whitespace-only body must also omit leading blank lines").toBe(standalone);
	expect(appendCapacityFooter(standalone, input), "re-applying appendCapacityFooter to a standalone wake must stay idempotent").toBe(standalone);
	expect(joinCapacityFooter("hello", "\n\n[Capacity] x")).toBe("hello\n\n[Capacity] x");
	expect(joinCapacityFooter("", "\n\n[Capacity] x")).toBe("[Capacity] x");
});

it("runtime tail-alert wake: defers while boss is running, skips auto-wake on abort, and delivers one non-blank wake on normal settle", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-tail-running-defer-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Aria", role: "worker", department: "" },
		{ name: "w2", codename: "Bram", role: "worker", department: "" },
		{ name: "w3", codename: "Cora", role: "worker", department: "" },
		{ name: "w4", codename: "Dax", role: "worker", department: "" },
		{ name: "w5", codename: "Eli", role: "worker", department: "" },
		{ name: "w6", codename: "Fay", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	const bossPayloads: string[] = [];
	let rt!: OrdonRuntime;
	rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-tail-running-defer",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossPayloads.push(text);
			// Mirror ordon.ts markBossWaking(): synchronously flip boss back to running when a wake is delivered.
			rt.setBossState("running");
			return true;
		},
	});
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = () => new Promise(() => {});

	vi.useFakeTimers();
	try {
		rt.start();
		// Two sibling direct stragglers cross 15m together while 4/6 (66.7%) staff sit idle — the exact topology that
		// previously pushed two blank standalone Follow-up rows into Pi while boss was still Working.
		await rt.createTask("w1", "Long sibling task A");
		await rt.createTask("w2", "Long sibling task B");
		await vi.advanceTimersByTimeAsync(0);
		bossPayloads.length = 0;

		rt.setBossState("running");
		await vi.advanceTimersByTimeAsync(TAIL_LONG_TASK_MS + 60_000);
		expect(bossPayloads, "no standalone tail-alert wake may pile up in Pi's Follow-up queue while boss is running").toHaveLength(0);

		// User aborts the running turn (Esc): stay idle without immediately re-waking boss.
		rt.setBossState("idle", { skipTailWake: true });
		await vi.advanceTimersByTimeAsync(5_000);
		expect(bossPayloads, "aborting boss must not auto-wake immediately").toHaveLength(0);

		// On a subsequent normal turn settle into waiting, exactly one wake fires with a non-empty first line, and the
		// second overdue sibling stays deferred because markBossWaking flipped boss back to running.
		rt.setBossState("running");
		rt.setBossState("waiting");
		await vi.advanceTimersByTimeAsync(1_000);
		expect(bossPayloads, "normal settle delivers exactly one wake instead of stacking both overdue siblings").toHaveLength(1);
		const wake = bossPayloads[0]!;
		expect(wake.split("\n")[0], `first line must be non-empty for Pi Follow-up preview: ${JSON.stringify(wake)}`).toMatch(/^\[Capacity\] /);
		expect(wake).toContain("[Tail-alert] Long-tail bottleneck on");
	} finally {
		vi.useRealTimers();
		await rt.stopAndWait();
	}
});

it("capacity: hire, dept, and create_wf tool receipts append a single-line [Capacity] snapshot for Boss and Managers (skipping preview)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-cap-receipts-"));
	tmpDirs.push(dir);
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-cap-receipts",
		deliverToBoss: () => true,
	});
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = () => new Promise(() => {});

	const dummyCtx = {
		cwd: dir,
		hasUI: false,
		ui: { notify: () => {}, select: async () => undefined },
		sessionManager: { getBranch: () => [] },
	} as unknown as Parameters<ReturnType<typeof createHireTool>["execute"]>[4];
	const textOf = (res: { content: Array<{ type: string; text?: string }> }) =>
		res.content.map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n");

	try {
		rt.start();
		const hireTool = createHireTool(() => rt);
		const deptTool = createDeptTool(() => rt);
		const createWfTool = createCreateWfTool(() => rt);

		// 1) Boss hire receipt includes objective [Capacity] with idle workers.
		const hired = await hireTool.execute(
			"h-1",
			{
				members: [
					{ name: "w1", codename: "Ada", role: "worker" },
					{ name: "w2", codename: "Bo", role: "worker" },
				],
				departments: [
					{
						name: "eng",
						manager: { name: "m1", codename: "Mia" },
						members: [
							{ name: "e1", codename: "Eli", role: "worker" },
							{ name: "e2", codename: "Fay", role: "worker" },
						],
					},
				],
			},
			undefined,
			undefined,
			dummyCtx,
		);
		expect(hired.isError, textOf(hired)).toBeFalsy();
		const hireText = textOf(hired);
		expect(hireText).toContain("[Capacity] direct: W 0/2 (idle: w1, w2)");
		expect(hireText).toContain("depts: eng[mgr:m1 · w 0/2 · idle]");

		// 2) Boss create_wf({ preview: true }) MUST NOT append [Capacity].
		const preview = await createWfTool.execute(
			"wf-prev",
			{ preview: true, target: "w1", goal: "Preview check" },
			undefined,
			undefined,
			dummyCtx,
		);
		expect(preview.isError, textOf(preview)).toBeFalsy();
		expect(textOf(preview)).not.toContain("[Capacity]");

		// 3) Boss real create_wf receipt appends live [Capacity] showing w1 busy and w2 idle.
		const launched = await createWfTool.execute(
			"wf-1",
			{ target: "w1", goal: "Build feature A" },
			undefined,
			undefined,
			dummyCtx,
		);
		expect(launched.isError, textOf(launched)).toBeFalsy();
		const wfText = textOf(launched);
		expect(wfText).toContain("[Capacity] direct: W 1/2 (idle: w2)");
		expect(wfText).toContain("WF 1 running");

		// 4) Boss dept move receipt appends updated [Capacity] reflecting the new topology.
		const moved = await deptTool.execute(
			"dept-mv",
			{ action: "move", department: "eng", members: ["w2"] },
			undefined,
			undefined,
			dummyCtx,
		);
		expect(moved.isError, textOf(moved)).toBeFalsy();
		const moveText = textOf(moved);
		expect(moveText).toContain("[Capacity] direct: W 1/1");
		expect(moveText).toContain("eng[mgr:m1 · w 0/3 · idle]");

		// 5) Manager RPC create_wf appends Manager-scoped [Capacity] (and skips preview: true).
		const mgrPreview = await rt.handleMemberRpc(
			"m1",
			{ kind: "create_wf", requestId: "rpc-prev", generation: 1, preview: true, target: "e1", goal: "Preview sub" },
		);
		expect(mgrPreview.ok, mgrPreview.text).toBe(true);
		expect(mgrPreview.text).not.toContain("[Capacity]");

		const mgrLaunch = await rt.handleMemberRpc(
			"m1",
			{ kind: "create_wf", requestId: "rpc-wf", generation: 1, target: "e1", goal: "Implement sub-task" },
		);
		expect(mgrLaunch.ok, mgrLaunch.text).toBe(true);
		expect(mgrLaunch.text).toContain("[Capacity] W 1/3 (idle: e2, w2)");
		expect(mgrLaunch.text).toContain("WF 1 running");

		// 6) Manager RPC hire appends Manager-scoped [Capacity].
		const mgrHire = await rt.handleMemberRpc(
			"m1",
			{
				kind: "delegate",
				requestId: "rpc-hire",
				generation: 1,
				target: "",
				task: "",
				hire: [{ name: "e3", codename: "Gus", role: "reviewer" }],
			},
		);
		expect(mgrHire.ok, mgrHire.text).toBe(true);
		expect(mgrHire.text).toContain("[Capacity] W 1/3 (idle: e2, w2) · R 0/1 (idle: e3)");
	} finally {
		await rt.stopAndWait();
	}
});

it("tail-alert Trigger L: isomorphic low-concurrency math (30% floor, pool=1 unit, dept=1 unit, waiting manager counts as working)", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-low-conc-unit-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Ada", role: "worker", department: "" },
		{ name: "e1", codename: "Eve", role: "explorer", department: "" },
		{ name: "p1", codename: "Pia", role: "worker", department: "" },
		{ name: "p2", codename: "Pax", role: "worker", department: "" },
		{ name: "m1", codename: "Mia", role: "manager", department: "" },
	]);
	team.pools = [
		{ name: "pool-a", role: "worker", department: "", members: ["p1", "p2"], createdAt: new Date().toISOString() },
	];
	createDepartment(team, paths, { name: "eng", manager: "m1" });
	hireMembers(team, paths, [
		{ name: "ew1", codename: "Eli", role: "worker", department: "eng" },
		{ name: "er1", codename: "Ena", role: "reviewer", department: "eng" },
	]);
	saveTeam(paths, team);

	// Boss topology: 2 direct members (w1, e1) + 1 pool (pool-a) + 1 child dept (eng) = 4 units -> floor(4 * 0.3) = 1.
	const now = 5_000_000;
	const longDirectWorker: CapacityTaskView = {
		taskId: "t-w1",
		workflowId: "wf-w1",
		workflowNodeId: "impl",
		target: "w1",
		assigner: "boss",
		state: "active",
		createdAt: now - TAIL_LOW_CONCURRENCY_ALERT_MS - 60_000,
		startedAt: now - TAIL_LOW_CONCURRENCY_ALERT_MS - 60_000,
		lastProgressAt: now - 5_000,
	};
	const longDirectExplorer: CapacityTaskView = {
		taskId: "t-e1",
		workflowId: "wf-e1",
		target: "e1",
		assigner: "boss",
		state: "active",
		createdAt: now - TAIL_LOW_CONCURRENCY_ALERT_MS - 1_000,
		startedAt: now - TAIL_LOW_CONCURRENCY_ALERT_MS - 1_000,
		lastProgressAt: now - 5_000,
	};
	const longPool1: CapacityTaskView = {
		taskId: "t-p1",
		target: "p1",
		pool: "pool-a",
		assigner: "boss",
		state: "active",
		createdAt: now - TAIL_LOW_CONCURRENCY_ALERT_MS - 1_000,
		startedAt: now - TAIL_LOW_CONCURRENCY_ALERT_MS - 1_000,
		lastProgressAt: now - 5_000,
	};
	const longPool2: CapacityTaskView = {
		taskId: "t-p2",
		target: "p2",
		pool: "pool-a",
		assigner: "boss",
		state: "active",
		createdAt: now - TAIL_LOW_CONCURRENCY_ALERT_MS - 1_000,
		startedAt: now - TAIL_LOW_CONCURRENCY_ALERT_MS - 1_000,
		lastProgressAt: now - 5_000,
	};

	// 1) Before 30m: no Trigger L alert.
	const earlyFooter = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: [{ ...longDirectWorker, startedAt: now - TAIL_LOW_CONCURRENCY_ALERT_MS + 1_000, createdAt: now - TAIL_LOW_CONCURRENCY_ALERT_MS + 1_000 }],
		now,
	});
	expect(earlyFooter).not.toContain("[Tail-alert] Low concurrency");

	// 2) Single direct worker >= 30m (1/4 active, no child dept working) -> fires Trigger L.
	const singleDirect = buildCapacityFooter({ owner: "boss", team, tasks: [longDirectWorker], now });
	expect(singleDirect).toContain("[Tail-alert] Low concurrency (1/4 active, no child dept working)");
	expect(singleDirect).toContain("w1(worker) on wf-w1/impl");
	expect(singleDirect).toContain("consider handing off to a department, sending help, or continuing to wait");

	// 3) Single direct explorer >= 30m also fires Trigger L (not restricted to workers).
	const singleExplorer = buildCapacityFooter({ owner: "boss", team, tasks: [longDirectExplorer], now });
	expect(singleExplorer).toContain("[Tail-alert] Low concurrency (1/4 active, no child dept working)");
	expect(singleExplorer).toContain("e1(explorer) on wf-e1");

	// 4) Single pool member >= 30m -> fires Trigger L.
	const singlePool = buildCapacityFooter({ owner: "boss", team, tasks: [longPool1], now });
	expect(singlePool).toContain("[Tail-alert] Low concurrency (1/4 active, no child dept working)");
	expect(singlePool).toContain("p1(worker, pool:pool-a)");

	// 5) Two pool members active (2 > lowCap=1) -> exempt!
	const twoPool = buildCapacityFooter({ owner: "boss", team, tasks: [longPool1, longPool2], now });
	expect(twoPool).not.toContain("[Tail-alert] Low concurrency");

	// 6) One direct + one pool member active (2 > lowCap=1) -> exempt!
	const directPlusPool = buildCapacityFooter({ owner: "boss", team, tasks: [longDirectWorker, longPool1], now });
	expect(directPlusPool).not.toContain("[Tail-alert] Low concurrency");

	// 7) Child department manager in `wait()` counts as working -> Boss exempt!
	const childMgrWaiting = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: [longDirectWorker],
		waitingMembers: new Set(["m1"]),
		now,
	});
	expect(childMgrWaiting).not.toContain("[Tail-alert] Low concurrency");

	// 8) lowConcurrencyAlertMs: 0 disables Trigger L cleanly.
	const disabled = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: [longDirectWorker],
		lowConcurrencyAlertMs: 0,
		now,
	});
	expect(disabled).not.toContain("[Tail-alert] Low concurrency");

	// 9) Isomorphic Manager view (`eng`: ew1 + er1 => totalUnits=2, lowCap=1):
	//    ew1 runs >= 30m while m1 is in `wait()` -> Boss is exempt, Manager `m1` fires Trigger L!
	const deptWorkerTask: CapacityTaskView = {
		taskId: "t-ew1",
		target: "ew1",
		assigner: "m1",
		assignerDepartment: "eng",
		state: "active",
		createdAt: now - TAIL_LOW_CONCURRENCY_ALERT_MS - 1_000,
		startedAt: now - TAIL_LOW_CONCURRENCY_ALERT_MS - 1_000,
		lastProgressAt: now - 5_000,
	};
	const bossWhileDeptWorks = buildCapacityFooter({
		owner: "boss",
		team,
		tasks: [deptWorkerTask],
		waitingMembers: new Set(["m1"]),
		now,
	});
	expect(bossWhileDeptWorks).not.toContain("[Tail-alert] Low concurrency");

	const mgrLowConc = buildCapacityFooter({
		owner: "m1",
		team,
		tasks: [deptWorkerTask],
		waitingMembers: new Set(["m1"]),
		now,
	});
	expect(mgrLowConc).toContain("[Tail-alert] Low concurrency (1/2 active, no child dept working)");
	expect(mgrLowConc).toContain("ew1(worker) on t-ew1");

	// 10) High concurrency inside `eng` (both ew1 and er1 active, 2 > lowCap=1) -> manager exempt!
	const deptReviewerTask: CapacityTaskView = {
		taskId: "t-er1",
		target: "er1",
		assigner: "m1",
		assignerDepartment: "eng",
		state: "active",
		createdAt: now - TAIL_LOW_CONCURRENCY_ALERT_MS - 1_000,
		startedAt: now - TAIL_LOW_CONCURRENCY_ALERT_MS - 1_000,
		lastProgressAt: now - 5_000,
	};
	const mgrHighConc = buildCapacityFooter({
		owner: "m1",
		team,
		tasks: [deptWorkerTask, deptReviewerTask],
		waitingMembers: new Set(["m1"]),
		now,
	});
	expect(mgrHighConc).not.toContain("[Tail-alert] Low concurrency");
});

it("runtime low-concurrency wake: wakes a sitting manager suspended in wait() while keeping Boss exempt", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-mgr-lowconc-wake-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "m1", codename: "Mia", role: "manager", department: "" }]);
	createDepartment(team, paths, { name: "eng", manager: "m1" });
	hireMembers(team, paths, [
		{ name: "ew1", codename: "Eli", role: "worker", department: "eng" },
		{ name: "er1", codename: "Ena", role: "reviewer", department: "eng" },
	]);
	saveTeam(paths, team);

	const bossPayloads: string[] = [];
	const memberInserts: Array<{ member: string; text: string; mode?: string }> = [];
	const vizEvents: Array<{ kind: string; from?: string; to?: string; messageKind?: string; summary?: string }> = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-mgr-lowconc-wake",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossPayloads.push(text);
			return true;
		},
		onViz: (event) => {
			vizEvents.push(event as { kind: string; from?: string; to?: string; messageKind?: string; summary?: string });
		},
	});
	rt.pool.say = async () => {};
	rt.pool.resetExplorerContext = async () => ({ ok: true, skipped: true });
	rt.pool.insert = async (member: string, text: string, _deliveryId?: string, mode?: "steer" | "followUp") => {
		memberInserts.push({ member, text, mode });
		return "";
	};
	rt.pool.runTask = () => new Promise(() => {});

	vi.useFakeTimers();
	try {
		rt.start();
		rt.updateConfig({ lowConcurrencyAlertMs: 120_000, memberLongTaskAlertMs: 0 });
		const task = await rt.createTask("ew1", "Long module rewrite", "m1");
		await vi.advanceTimersByTimeAsync(0);

		// Simulate manager `m1` entering `wait()` for its subordinate task.
		rt.tracker.observe("m1", { kind: "waiting", deadlineAt: Date.now() + 3_600_000 });
		rt.armWaitBarrier("m1", { tasks: [task.taskId], mode: "all" });
		(rt as unknown as { delivery: { armAllTailAlertWakes: () => void } }).delivery.armAllTailAlertWakes();
		bossPayloads.length = 0;
		memberInserts.length = 0;

		await vi.advanceTimersByTimeAsync(119_999);
		expect(memberInserts.filter((m) => m.member === "m1")).toHaveLength(0);

		// Crossing 120s wakes manager `m1` via steer while Boss remains exempt (child dept `eng` is working).
		await vi.advanceTimersByTimeAsync(1);
		const mgrAlerts = memberInserts.filter((m) => m.member === "m1" && m.text.includes("[Tail-alert] Low concurrency"));
		expect(mgrAlerts).toHaveLength(1);
		expect(mgrAlerts[0]!.mode).toBe("steer");
		expect(mgrAlerts[0]!.text).toContain("ew1(worker)");
		expect(bossPayloads.filter((p) => p.includes("[Tail-alert] Low concurrency"))).toHaveLength(0);
		expect(
			vizEvents.some(
				(e) => e.kind === "message" && e.from === "system" && e.to === "m1" && e.messageKind === "system" && e.summary?.includes("[Tail-alert]"),
			),
			"manager low-concurrency wake must animate from the top-right system node",
		).toBe(true);

		// Disabling via hot-reload suppresses future wakes cleanly.
		rt.updateConfig({ lowConcurrencyAlertMs: 0 });
		memberInserts.length = 0;
		await vi.advanceTimersByTimeAsync(300_000);
		expect(memberInserts.filter((m) => m.member === "m1" && m.text.includes("[Tail-alert] Low concurrency"))).toHaveLength(0);
	} finally {
		vi.useRealTimers();
		await rt.stopAndWait();
	}
});

it("runtime memberLongTaskAlertMs: injects 1h system steer only for ordinary employees, cancels on deliver, and respects hot-reload disable", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-member-long-nudge-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Ada", role: "worker", department: "" },
		{ name: "e1", codename: "Eve", role: "explorer", department: "" },
		{ name: "m1", codename: "Mia", role: "manager", department: "" },
	]);
	createDepartment(team, paths, { name: "eng", manager: "m1" });
	saveTeam(paths, team);

	const memberInserts: Array<{ member: string; text: string; mode?: string }> = [];
	const vizEvents: Array<{ kind: string; from?: string; to?: string; messageKind?: string; taskId?: string; summary?: string }> = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-member-long-nudge",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
		onViz: (event) => {
			vizEvents.push(event as { kind: string; from?: string; to?: string; messageKind?: string; taskId?: string; summary?: string });
		},
	});
	rt.pool.say = async () => {};
	rt.pool.resetExplorerContext = async () => ({ ok: true, skipped: true });
	rt.pool.insert = async (member: string, text: string, _deliveryId?: string, mode?: "steer" | "followUp") => {
		memberInserts.push({ member, text, mode });
		return "";
	};
	rt.pool.runTask = () => new Promise(() => {});

	vi.useFakeTimers();
	try {
		rt.start();
		rt.updateConfig({ lowConcurrencyAlertMs: 0, memberLongTaskAlertMs: 60_000 });
		const tWorker = await rt.createTask("w1", "Deep refactor");
		await rt.createTask("e1", "Deep repo exploration");
		await rt.createTask("m1", "Department umbrella task");
		await vi.advanceTimersByTimeAsync(0);
		memberInserts.length = 0;

		const nudgesFor = (name: string) =>
			memberInserts.filter((m) => m.member === name && m.text.includes("[Time check]"));

		await vi.advanceTimersByTimeAsync(59_999);
		expect(nudgesFor("w1")).toHaveLength(0);
		expect(nudgesFor("e1")).toHaveLength(0);
		expect(nudgesFor("m1")).toHaveLength(0);

		// Crossing threshold injects steer to worker and explorer, never to manager.
		await vi.advanceTimersByTimeAsync(1);
		expect(nudgesFor("w1")).toHaveLength(1);
		expect(nudgesFor("w1")[0]!.mode).toBe("steer");
		expect(nudgesFor("e1")).toHaveLength(1);
		expect(nudgesFor("m1"), "managers must never receive employee single-task nudges").toHaveLength(0);
		expect(
			vizEvents.some(
				(e) =>
					e.kind === "message" &&
					e.from === "system" &&
					e.to === "w1" &&
					e.messageKind === "system" &&
					e.taskId === tWorker.taskId &&
					e.summary?.includes("[Time check]"),
			),
			"employee long-task nudge must animate from the top-right system node",
		).toBe(true);

		// Deliver w1's task -> cancels future nudges for w1, while e1 gets its 2nd nudge at 2x interval.
		const loaded = loadTeam(paths);
		(
			rt as unknown as {
				delivery: {
					deliverDeliverable: (m: (typeof loaded.members)["w1"], e: RackEvent) => void;
				};
			}
		).delivery.deliverDeliverable(loaded.members.w1!, {
			kind: "deliver",
			generation: 1,
			taskId: tWorker.taskId,
			fields: { summary: "Finished refactor." },
			body: "## Summary\n\nFinished refactor.",
			expectedVersion: 1,
		});

		await vi.advanceTimersByTimeAsync(60_000);
		expect(nudgesFor("w1"), "delivered worker receives no more nudges").toHaveLength(1);
		expect(nudgesFor("e1"), "undelivered explorer repeats once per interval").toHaveLength(2);
		expect(nudgesFor("m1")).toHaveLength(0);

		// Hot-reload disable (`0`) cancels remaining timer for e1.
		rt.updateConfig({ memberLongTaskAlertMs: 0 });
		await vi.advanceTimersByTimeAsync(180_000);
		expect(nudgesFor("e1"), "disabling memberLongTaskAlertMs stops future nudges").toHaveLength(2);
	} finally {
		vi.useRealTimers();
		await rt.stopAndWait();
	}
});

it("runtime memberLongTaskAlertMs: excludes paused duration across pause/resume and strips bili proxy env vars in sanitizedSubprocessEnv", async () => {
	const { sanitizedSubprocessEnv } = await import("../../src/project/git-env.ts");
	const cleanEnv = sanitizedSubprocessEnv({
		PATH: "/usr/bin",
		GIT_DIR: "/hijack",
		BILLION_CONTEXT_PROXY: "http://127.0.0.1:18795",
		BILLION_CONTEXT_ATTACH: "1",
		BILI_PROVIDER_REWRITES: "magpie=local",
		BILLION_CONTEXT_PLUGIN: "1",
		BILI_NATIVE_PI: "1",
	});
	expect(cleanEnv.GIT_DIR).toBeUndefined();
	expect(cleanEnv.BILLION_CONTEXT_PROXY).toBeUndefined();
	expect(cleanEnv.BILLION_CONTEXT_ATTACH).toBeUndefined();
	expect(cleanEnv.BILI_PROVIDER_REWRITES).toBeUndefined();
	expect(cleanEnv.BILLION_CONTEXT_PLUGIN).toBe("0");
	expect(cleanEnv.BILI_NATIVE_PI).toBe("0");

	const dir = mkdtempSync(join(tmpdir(), "ordon-member-pause-nudge-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(paths, team);

	const memberInserts: Array<{ member: string; text: string; mode?: string }> = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-member-pause-nudge",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	rt.pool.say = async () => {};
	rt.pool.abort = async () => {};
	rt.pool.insert = async (member: string, text: string, _deliveryId?: string, mode?: "steer" | "followUp") => {
		memberInserts.push({ member, text, mode });
		return "";
	};
	rt.pool.runTask = (_member, _prompt, _timeoutMs, signal) =>
		new Promise((resolve) => {
			if (signal?.aborted) resolve({ status: "failed", text: "", error: "cancelled" });
			else signal?.addEventListener("abort", () => resolve({ status: "failed", text: "", error: "cancelled" }), { once: true });
		});

	vi.useFakeTimers();
	try {
		rt.start();
		rt.updateConfig({ lowConcurrencyAlertMs: 0, memberLongTaskAlertMs: 60_000 });
		await rt.createTask("w1", "Long refactor across pause");
		await vi.advanceTimersByTimeAsync(0);
		memberInserts.length = 0;

		const nudgesForW1 = () => memberInserts.filter((m) => m.member === "w1" && m.text.includes("[Time check]"));

		// Work actively for 20s, then pause for 4 hours (14_400_000 ms), then resume.
		await vi.advanceTimersByTimeAsync(20_000);
		expect(nudgesForW1()).toHaveLength(0);

		const paused = await rt.pauseWork("quota recharge");
		expect(paused.ok, paused.message).toBe(true);
		await vi.advanceTimersByTimeAsync(4 * 3600_000);
		expect(nudgesForW1()).toHaveLength(0);

		const resumed = await rt.resumeWork();
		expect(resumed.ok, resumed.message).toBe(true);

		// Immediately after resume (and 39.9s of post-resume active work = 59.9s total active work), NO [Time check] may fire!
		await vi.advanceTimersByTimeAsync(39_900);
		expect(nudgesForW1()).toHaveLength(0);

		// Crossing 60s of ACTIVE work fires the nudge reporting ~1m (not 4h) of active working time!
		await vi.advanceTimersByTimeAsync(200);
		expect(nudgesForW1()).toHaveLength(1);
		expect(nudgesForW1()[0]!.text).toContain("1m");
		expect(nudgesForW1()[0]!.text).not.toContain("4h");
	} finally {
		vi.useRealTimers();
		await rt.stopAndWait();
	}
});
