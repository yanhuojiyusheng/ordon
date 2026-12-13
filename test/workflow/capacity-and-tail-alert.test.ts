import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { BOSS_PROMPT } from "../../src/prompts/boss.ts";
import type { RackEvent } from "../../src/rack/rack-protocol.ts";
import { createDepartment } from "../../src/team/department.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import {
	appendCapacityFooter,
	buildCapacityFooter,
	TAIL_ALERT_COOLDOWN_MS,
	TAIL_LONG_TASK_MS,
	TailAlertTracker,
	type CapacityTaskView,
} from "../../src/workflow/capacity.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";

const tmpDirs: string[] = [];
afterEach(() => {
	for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("capacity: formats role-grouped idle/busy capacity while preserving direct-chain isolation and excluding unavailable staff", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-cap-unit-"));
	tmpDirs.push(dir);
	const paths = stewardPaths(dir);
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
	expect(mgrFooter).toContain("[Capacity] workers 1/3 busy (busy: fix-two; idle: fix-one, fix-three)");
	expect(mgrFooter).toContain("reviewers 0/1 busy (idle: dev-rev)");
	expect(mgrFooter).toContain("awaiting_acceptance: 1 (t-fix-1)");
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
	expect(bossFooter).toContain("direct: workers 0/1 busy (idle: direct-w) · explorers 0/1 busy (idle: direct-e)");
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
	const dir = mkdtempSync(join(tmpdir(), "steward-tail-alert-"));
	tmpDirs.push(dir);
	const paths = stewardPaths(dir);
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
	expect(firstAccept).toContain("Land-and-Split");
	// Same version does not repeat
	expect(
		buildCapacityFooter({ owner: "dev-lead", team, tasks: acceptEdgeTasks, now: t0 + 5_000, alertTracker: tracker }),
	).not.toContain("[Tail-alert]");
	// New version (v3 after rework 2) fires again
	const v3Tasks: CapacityTaskView[] = [{ ...acceptEdgeTasks[0]!, reworkCount: 2, deliverableVersion: 3 }];
	expect(
		buildCapacityFooter({ owner: "dev-lead", team, tasks: v3Tasks, now: t0 + 10_000, alertTracker: tracker }),
	).toContain("[Tail-alert] t-reworked awaits your acceptance");

	// Trigger A time-baseline consistency (`startedAt ?? createdAt`):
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
			alertTracker: tracker,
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
		alertTracker: tracker,
	});
	expect(longPendingAlert).toContain("[Tail-alert] t-long-run awaits your acceptance (elapsed 16m");

	// 3) Trigger B (Direct-tier straggler): 1 worker grinding >15m while 3/4 (75%) workers sit idle; respects 10m cooldown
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
		alertTracker: tracker,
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
			alertTracker: tracker,
		}),
	).not.toContain("[Tail-alert]");
	// Fires again after cooldown expires
	expect(
		buildCapacityFooter({
			owner: "dev-lead",
			team,
			tasks: stragglerTasks,
			now: t0 + TAIL_ALERT_COOLDOWN_MS + 1_000,
			alertTracker: tracker,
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
	expect(bossCross).toContain("<base>..<dept-branch>");
	expect(bossCross).not.toContain("main..");

	// Idempotent across retries
	const once = appendCapacityFooter("Header\nBody", { owner: "dev-lead", team, tasks: [] });
	const twice = appendCapacityFooter(once, { owner: "dev-lead", team, tasks: [] });
	expect((twice.match(/\[Capacity\]/g) ?? []).length).toBe(1);
});

it("runtime delivery: appends a single fresh [Capacity] footer per coalesced flush and preserves [Tail-alert] across transient front-end refusal", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-cap-rt-"));
	tmpDirs.push(dir);
	const paths = stewardPaths(dir);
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
	const rt = new StewardRuntime({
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

		// Rework t1 once so the next deliverable triggers the Land-and-Split acceptance alert
		const rw = await rt.reworkTask("boss", t1.taskId, "Tighten null check");
		expect(rw.ok).toBe(true);
		await rt.settlePending(3000);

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
		expect(merged).toContain("workers 0/3 busy (idle: w1, w2, w3)");
		expect(merged).toContain("reviewers 0/1 busy (idle: r1)");
		expect(merged).toContain(`awaiting_acceptance: 1 (${t1.taskId})`);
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

	// Verify both built-in SSOT prompts document `[Capacity]`, `[Tail-alert]`, and `Land-and-Split`
	const managerMd = readFileSync(join(process.cwd(), "src/prompts/manager.md"), "utf8");
	for (const promptText of [BOSS_PROMPT, managerMd]) {
		expect(promptText).toContain("[Capacity]");
		expect(promptText).toContain("[Tail-alert]");
		expect(promptText).toContain("Land-and-Split");
	}
});
