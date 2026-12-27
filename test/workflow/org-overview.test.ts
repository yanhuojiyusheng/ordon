import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.js";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.js";
import { createDepartment } from "../../src/team/department.js";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import {
	buildCapacityFooter,
	formatOrgOverviewTree,
	stripCapacityFooter,
	type CapacityTaskView,
} from "../../src/workflow/capacity.js";
import { mutateWorkflowLedger } from "../../src/workflow/graph-store.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { writeTaskLedger } from "../../src/workflow/task-store.js";
import type { GetWfJsonSnapshot } from "../../src/workflow/wf-snapshot.js";
import { createWorktree, mergeWorktree } from "../../src/workflow/worktree.js";
import { copyTemplateRepoInto } from "../helpers/fixture.ts";

const tempDirs: string[] = [];
const runtimes: StewardRuntime[] = [];

afterEach(async () => {
	while (runtimes.length) {
		try {
			await runtimes.pop()!.stop();
		} catch {
			// Best-effort cleanup.
		}
	}
	while (tempDirs.length) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

function freshTeamDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "steward-org-overview-"));
	tempDirs.push(dir);
	return dir;
}

describe("compact [ORG] overview tree (hierarchy, capacity, backlog, and attention)", () => {
	it("renders Boss and Manager [ORG] trees with departments, pools, direct staff, queue backlogs, and strict hierarchical folding", () => {
		const dir = freshTeamDir();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			// Runtime department: manager A + 4 workers
			{ name: "m_rt", codename: "Alpha", role: "manager", department: "runtime" },
			{ name: "rt1", codename: "R1", role: "worker", department: "runtime" },
			{ name: "rt2", codename: "R2", role: "worker", department: "runtime" },
			{ name: "rt3", codename: "R3", role: "worker", department: "runtime" },
			{ name: "rt4", codename: "R4", role: "worker", department: "runtime" },
			// UX department: manager B + 3 workers
			{ name: "m_ux", codename: "Beta", role: "manager", department: "ux" },
			{ name: "ux1", codename: "U1", role: "worker", department: "ux" },
			{ name: "ux2", codename: "U2", role: "worker", department: "ux" },
			{ name: "ux3", codename: "U3", role: "worker", department: "ux" },
			// Boss direct pool `fix` (3 workers)
			{ name: "p1", codename: "P1", role: "worker", department: "" },
			{ name: "p2", codename: "P2", role: "worker", department: "" },
			{ name: "p3", codename: "P3", role: "worker", department: "" },
			// Boss direct unpooled reviewers (2 reviewers)
			{ name: "rev1", codename: "Rev1", role: "reviewer", department: "" },
			{ name: "rev2", codename: "Rev2", role: "reviewer", department: "" },
		]);
		team.pools = [{ name: "fix", role: "worker", department: "", members: ["p1", "p2", "p3"], createdAt: new Date().toISOString() }];
		for (const m of ["p1", "p2", "p3"]) team.members[m]!.pool = "fix";
		saveTeam(paths, team);

		const now = 1_700_000_000_000;
		const tasks: CapacityTaskView[] = [
			// 3 active in runtime
			{ taskId: "t-rt1", target: "rt1", assigner: "m_rt", assignerDepartment: "runtime", state: "active", createdAt: now },
			{ taskId: "t-rt2", target: "rt2", assigner: "m_rt", assignerDepartment: "runtime", state: "active", createdAt: now },
			{ taskId: "t-rt3", target: "rt3", assigner: "m_rt", assignerDepartment: "runtime", state: "active", createdAt: now },
			// 2 active in ux
			{ taskId: "t-ux1", target: "ux1", assigner: "m_ux", assignerDepartment: "ux", state: "active", createdAt: now },
			{ taskId: "t-ux2", target: "ux2", assigner: "m_ux", assignerDepartment: "ux", state: "active", createdAt: now },
			// 3 active in pool:fix + 8 queued
			{ taskId: "t-p1", target: "p1", assigner: "boss", state: "active", pool: "fix", createdAt: now },
			{ taskId: "t-p2", target: "p2", assigner: "boss", state: "active", pool: "fix", createdAt: now },
			{ taskId: "t-p3", target: "p3", assigner: "boss", state: "active", pool: "fix", createdAt: now },
			...Array.from({ length: 8 }, (_, idx) => ({
				taskId: `t-q-${idx}`,
				target: "pool:fix",
				assigner: "boss",
				state: "queued" as const,
				pool: "fix",
				waitingPool: true,
				createdAt: now + idx,
			})),
			// 1 active direct reviewer (rev1), 1 idle (rev2)
			{ taskId: "t-rev1", target: "rev1", assigner: "boss", state: "active", createdAt: now },
		];

		const bossOrg = formatOrgOverviewTree({
			owner: "boss",
			team,
			tasks,
			readyOutputsByDept: new Map([["runtime", 2]]),
			awaitingWorkflows: 1,
			blockedWorkflows: 1,
			now,
		});

		expect(bossOrg).toContain("[ORG]\nBoss (1 ready · 1 blocked · 0/2 mgrs active)");
		expect(bossOrg).toContain("├─ runtime  · mgr Alpha(idle) · 4 workers · 3 active · 1 idle · 2 ready outputs");
		expect(bossOrg).toContain("├─ ux       · mgr Beta(idle) · 3 workers · 2 active · 1 idle");
		expect(bossOrg).toContain("├─ pool:fix · 3 workers · 3 active · 8 queued");
		expect(bossOrg).toContain("└─ Direct   · 2 reviewers · 1 active · 1 idle (rev2)");

		// Hierarchical folding invariant: second-tier leaf member names must NEVER leak into Boss's [ORG] overview!
		for (const leaf of ["rt1", "rt2", "rt3", "rt4", "ux1", "ux2", "ux3", "p1", "p2", "p3"]) {
			expect(bossOrg).not.toContain(leaf);
		}

		// Manager view for `m_rt` shows Dept runtime root and its direct workers (including idle rt4).
		const mgrOrg = formatOrgOverviewTree({ owner: "m_rt", team, tasks, now });
		expect(mgrOrg).toContain("[ORG]\nDept runtime (mgr Alpha)");
		expect(mgrOrg).toContain("└─ Direct · 4 workers · 3 active · 1 idle (rt4)");
		expect(mgrOrg).not.toContain("ux1");

		// Tier-1 outbound capacity footer stays compact single-line [Capacity] without multi-line [ORG],
		// while legacy [Capacity]\n[ORG] footers still strip cleanly & idempotently!
		const footer = buildCapacityFooter({ owner: "boss", team, tasks, now });
		expect(footer.trimStart().startsWith("[Capacity] ")).toBe(true);
		expect(footer).not.toContain("[ORG]");
		expect(footer).toContain("pool:fix");
		expect(stripCapacityFooter(`Receipt body${footer}`)).toBe("Receipt body");
		const legacyFooter = `${footer}\n${bossOrg}`;
		expect(stripCapacityFooter(`Receipt body${legacyFooter}`)).toBe("Receipt body");
	});

	it("omits redundant [ORG] in outbound footer for a simple flat team, while get_wf() surfaces [ORG] with live department ready outputs", () => {
		const dir = freshTeamDir();
		copyTemplateRepoInto(dir, {
			branch: "master",
			files: { "a.ts": "export const a = 1;\n" },
			userEmail: "test@example.com",
			userName: "Test",
			commitMessage: "init",
		});

		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "Ada", role: "worker", department: "" },
			{ name: "w2", codename: "Bo", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		// Flat team footer keeps compact 1-line [Capacity] without extra [ORG].
		const flatFooter = buildCapacityFooter({ owner: "boss", team, tasks: [], now: 1_700_000_000_000 });
		expect(flatFooter).toContain("[Capacity] W 0/2 (idle: w1, w2)");
		expect(flatFooter).not.toContain("[ORG]");

		// Add a department with 1 ready output -> get_wf() surfaces [ORG] right at the top with ready output count!
		hireMembers(team, paths, [
			{ name: "m_rt", codename: "Alpha", role: "manager", department: "runtime" },
			{ name: "rt1", codename: "R1", role: "worker", department: "runtime" },
		]);
		saveTeam(paths, team);

		const rt = new StewardRuntime({
			cwd: dir,
			deliverToBoss: () => true,
			idleCoalesceMs: 0,
			useConfigNotifyCoalesce: false,
		});
		runtimes.push(rt);
		expect(rt.ensureDepartmentWorktree("runtime").ok).toBe(true);
		const deptWt = rt.departmentWorktreeOf("runtime")!;
		const wt = createWorktree({
			root: dir,
			taskId: "wf-org11111",
			owner: "rt1",
			department: "runtime",
			baseDir: deptWt.path,
			parentTaskId: deptWt.taskId,
		});
		writeFileSync(join(wt.path, "a.ts"), "export const a = 2;\n");
		execFileSync("git", ["add", "a.ts"], { cwd: wt.path });
		execFileSync("git", ["commit", "-m", "Fix runtime"], { cwd: wt.path });
		expect(mergeWorktree(wt, { targetDir: deptWt.path, strategy: "no-ff" }).ok).toBe(true);

		const wfOverview = rt.getWfText("boss");
		expect(wfOverview.startsWith("[ORG]\nBoss")).toBe(true);
		expect(wfOverview).toContain("├─ runtime · mgr Alpha(idle) · 1 worker · idle · 1 ready output");
		expect(wfOverview).toContain("└─ Direct  · 2 workers · 2 idle (w1, w2)");
		expect(wfOverview).not.toContain("rt1");
	});

	it("keeps [ORG] and [TEAM STATUS] consistent by separating Allocation (assigned/available) from Execution (starting/running)", async () => {
		const dir = freshTeamDir();
		copyTemplateRepoInto(dir, {
			branch: "master",
			files: { "a.ts": "export const a = 1;\n" },
			userEmail: "test@example.com",
			userName: "Test",
			commitMessage: "init",
		});

		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "chen", codename: "Chen", role: "worker", department: "" },
			{ name: "yan", codename: "Yan", role: "worker", department: "" },
			{ name: "mei", codename: "Mei", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const rt = new StewardRuntime({
			cwd: dir,
			deliverToBoss: () => true,
			idleCoalesceMs: 0,
			useConfigNotifyCoalesce: false,
		});
		runtimes.push(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		// Simulate cold-start spawn delay so tracker stays at default/idle right after create_wf!
		rt.pool.setMemberDir = async () => await new Promise(() => {});
		rt.pool.runTask = async () => await new Promise(() => {});

		const created = await rt.createWf("boss", {
			nodes: {
				a: { target: "chen", goal: "Task A", writeScope: ["a.ts"] },
				b: { target: "yan", goal: "Task B", readOnly: true },
			},
		});
		expect(created.ok, created.message).toBe(true);

		// Right after dispatch (before rack reports running):
		// Tier-2 default `get_wf({})`:
		// - `[ORG]` shows `2 active · 1 idle (mei)`
		// - `[WORKFLOWS (2)]` shows compact 1-line summaries (no Tier-3 multi-line `entry →` topology)
		// - `[TEAM STATUS]` shows active members (`chen` & `yan` as `assigned · starting`, NEVER `idle`!)
		//   and folds plain `available` `mei` instead of repeating `[ORG]`
		// - `[ASSIGNED TASKS]` is omitted because every open task belongs to visible workflows
		const duringStartup = rt.getWfText("boss");
		expect(duringStartup).toContain("Direct · 3 workers · 2 active · 1 idle (mei)");
		expect(duringStartup).toContain("[WORKFLOWS (2)]");
		expect(duringStartup).not.toContain("entry →");
		expect(duringStartup).toMatch(/Chen\(worker\) · direct · assigned · starting · t-/);
		expect(duringStartup).toMatch(/Yan\(worker\) · direct · assigned · starting · t-/);
		expect(duringStartup).not.toContain("Mei(worker) · direct · available");
		expect(duringStartup).toContain('(+1 available — see [ORG] or get_wf({ section: "profiles" }))');
		expect(duringStartup).not.toContain("[ASSIGNED TASKS");

		// Explicit `section: "all"` still returns the full unfiltered `[TEAM STATUS]` (including `mei`) and `[ASSIGNED TASKS]`:
		const fullAll = rt.getWfText("boss", { section: "all" });
		expect(fullAll).toContain("Mei(worker) · direct · available");
		expect(fullAll).toContain("[ASSIGNED TASKS 2]");

		// Once yan's rack process starts running and enters awaiting_model, [TEAM STATUS] transitions cleanly:
		const yanTask = [...rt.assignedTasks.values()].find((t) => t.target === "yan")!;
		rt.tracker.begin("yan", yanTask.taskId);
		rt.tracker.observe("yan", { kind: "request_start" });
		const afterStart = rt.getWfText("boss");
		expect(afterStart).toMatch(/Chen\(worker\) · direct · assigned · starting · t-/);
		expect(afterStart).toMatch(/Yan\(worker\) · direct · assigned · running \(awaiting_model/);
		expect(afterStart).toContain('(+1 available — see [ORG] or get_wf({ section: "profiles" }))');

		// Tier-3 single-wfId lookup still renders the full ASCII topology!
		const firstWfId = created.wfIds?.[0] ?? created.wfId!;
		const detail = rt.getWfText("boss", { wfId: firstWfId });
		expect(detail).toContain(`[${firstWfId}`);
	});

	it("keeps Tier-2 default get_wf compact (1-line workflows, no duplicate step tasks) and reserves full ASCII topology for Tier-3 wfId lookups on both Boss and Manager", async () => {
		const dir = freshTeamDir();
		copyTemplateRepoInto(dir, {
			branch: "master",
			files: { "a.ts": "export const a = 1;\n" },
			userEmail: "test@example.com",
			userName: "Test",
			commitMessage: "init",
		});

		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "lin", codename: "Lin", role: "worker", department: "" },
			{ name: "mei", codename: "Mei", role: "reviewer", department: "" },
			{ name: "rmgr", codename: "RMgr", role: "manager", department: "runtime" },
			{ name: "rw1", codename: "RW1", role: "worker", department: "runtime" },
			{ name: "rr1", codename: "RR1", role: "reviewer", department: "runtime" },
		]);
		saveTeam(paths, team);

		const rt = new StewardRuntime({
			cwd: dir,
			deliverToBoss: () => true,
			idleCoalesceMs: 0,
			useConfigNotifyCoalesce: false,
		});
		runtimes.push(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => {};
		const holdGates: Array<() => void> = [];
		rt.pool.runTask = async () =>
			await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
				holdGates.push(() => resolve({ status: "done", text: "done" }));
			});

		try {
			// Boss 3-node pipeline: work -> gate -> rev
			const bossWf = await rt.createWf("boss", {
				name: "Auth pipeline",
				nodes: {
					work: { target: "lin", goal: "Edit a.ts", writeScope: ["a.ts"] },
					gate: { run: ["echo ok"] },
					rev: { target: "mei", goal: "Review", readOnly: true },
				},
				edges: ["work -> gate -> rev"],
			});
			expect(bossWf.ok, bossWf.message).toBe(true);

			// Tier-2 default Boss get_wf: 1-line summary (no `entry →`, no `└─`), no duplicate `[ASSIGNED TASKS]`
			const bossOverview = rt.getWfText("boss");
			expect(bossOverview).toContain("[WORKFLOWS (1)]");
			expect(bossOverview).toContain(`${bossWf.wfId} · Auth pipeline · running · 0/3 done · ● work(Lin)`);
			expect(bossOverview).not.toContain("entry →");
			expect(bossOverview).not.toContain("[ASSIGNED TASKS");

			// Tier-3 Boss get_wf({ wfId }): full ASCII topology with entry and edges
			const bossDetail = rt.getWfText("boss", { wfId: bossWf.wfId });
			expect(bossDetail).toContain("entry → work");
			expect(bossDetail).toContain("─→ gate");

			// Manager 2-node pipeline on disk-side `readMemberTasksFromDisk`
			const mgrWf = await rt.createWf("rmgr", {
				name: "Runtime check",
				nodes: {
					step1: { target: "rw1", goal: "Probe runtime", readOnly: true },
					step2: { target: "rr1", goal: "Evaluate runtime", readOnly: true },
				},
				edges: ["step1 -> step2 (always)"],
			});
			expect(mgrWf.ok, mgrWf.message).toBe(true);

			// Tier-2 Manager default overview: 1-line workflow summary, no duplicate `[DELEGATED TASKS]`
			const mgrOverview = readMemberTasksFromDisk(paths.root, "rmgr", "manager");
			expect(mgrOverview).toContain("[WORKFLOWS (1)]");
			expect(mgrOverview).toContain(`${mgrWf.wfId} · Runtime check · running · 0/2 done · ● step1(rw1)`);
			expect(mgrOverview).not.toContain("entry →");
			expect(mgrOverview).not.toContain("[DELEGATED TASKS");

			// Explicit `section: "all"` keeps `[DELEGATED TASKS]`, and Tier-3 `wfId` keeps full ASCII topology
			const mgrAll = readMemberTasksFromDisk(paths.root, "rmgr", "manager", undefined, 1, "all");
			expect(mgrAll).toContain("[DELEGATED TASKS 1]");
			const mgrDetail = readMemberTasksFromDisk(paths.root, "rmgr", "manager", mgrWf.wfId);
			expect(mgrDetail).toContain("entry → step1");
		} finally {
			for (const fn of holdGates) fn();
		}
	});

	it("surfaces objective coordination load (owned workflows, awaiting decision, reworking, worktrees, dept idle capacity, active managers) across Host and Rack", () => {
		const dir = freshTeamDir();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			// L1 Dept alpha: active manager (owns a live sub-workflow) + 3 workers (1 busy, 2 idle) + L2 sub-dept sub_a
			{ name: "m_alpha", codename: "Alpha", role: "manager", department: "alpha" },
			{ name: "a1", codename: "A1", role: "worker", department: "alpha" },
			{ name: "a2", codename: "A2", role: "worker", department: "alpha" },
			{ name: "a3", codename: "A3", role: "worker", department: "alpha" },
			// L1 Dept beta: idle manager + 2 idle workers
			{ name: "m_beta", codename: "Beta", role: "manager", department: "beta" },
			{ name: "b1", codename: "B1", role: "worker", department: "beta" },
			{ name: "b2", codename: "B2", role: "worker", department: "beta" },
			// Boss direct workers
			{ name: "dw1", codename: "DW1", role: "worker", department: "" },
			{ name: "dw2", codename: "DW2", role: "worker", department: "" },
			// Sub-department manager & staff under alpha (for Manager Host/Rack parity)
			{ name: "m_sub", codename: "SubLead", role: "worker", department: "alpha" },
			{ name: "s1", codename: "S1", role: "worker", department: "alpha" },
		]);
		createDepartment(team, paths, { name: "sub_a", manager: "m_sub", parent: "alpha" });
		team.members.s1!.department = "sub_a";
		team.departments.find((d) => d.name === "alpha")!.members = ["m_alpha", "a1", "a2", "a3"];
		team.departments.find((d) => d.name === "sub_a")!.members = ["m_sub", "s1"];
		saveTeam(paths, team);

		const now = Date.now();
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			// Boss wf 1: running, loop back-edge ran once (reworking!), holds wt/wf-boss-loop
			ledger.workflows["wf-boss-loop"] = {
				version: 3,
				id: "wf-boss-loop",
				name: "Boss loop rework",
				owner: "boss",
				ownerDepartment: "",
				status: "running",
				round: 1,
				reworkCount: 0,
				activitySeq: 1,
				notifiedSeq: 0,
				edgeSeq: 2,
				roundStartedAt: now - 5_000,
				worktreeId: "wf-boss-loop",
				entryNodes: ["work"],
				outputNodes: ["review"],
				nodeOrder: ["work", "review"],
				nodes: {
					work: { id: "work", kind: "agent", target: "dw1", assignedMember: "dw1", goal: "Fix", pipe: "summary", state: "running", activations: 2, updatedAt: now },
					review: { id: "review", kind: "agent", target: "dw2", readOnly: true, goal: "Check", pipe: "summary", state: "waiting", activations: 1, updatedAt: now },
				},
				edges: [
					{ id: "e1", from: "work", to: "review", when: "always", pipe: "summary", back: false },
					{ id: "e2", from: "review", to: "work", when: "fail", max: 3, pipe: "full", back: true },
				],
				edgeStates: {
					e1: { token: "fired", runs: 1 },
					e2: { token: "fired", runs: 1 },
				},
				contributors: ["dw1"],
				createdAt: now - 5_000,
				updatedAt: now,
			};
			// Boss wf 2: awaiting_settlement, round 2 (reworking!), holds wt/wf-boss-ready
			ledger.workflows["wf-boss-ready"] = {
				version: 3,
				id: "wf-boss-ready",
				name: "Boss ready r2",
				owner: "boss",
				ownerDepartment: "",
				status: "awaiting_settlement",
				round: 2,
				reworkCount: 1,
				activitySeq: 1,
				notifiedSeq: 0,
				edgeSeq: 0,
				roundStartedAt: now - 4_000,
				worktreeId: "wf-boss-ready",
				entryNodes: ["impl"],
				outputNodes: ["impl"],
				nodeOrder: ["impl"],
				nodes: {
					impl: { id: "impl", kind: "agent", target: "dw2", assignedMember: "dw2", goal: "Build", pipe: "summary", state: "done", activations: 2, updatedAt: now },
				},
				edges: [],
				edgeStates: {},
				contributors: ["dw2"],
				createdAt: now - 4_000,
				updatedAt: now,
			};
			// Boss wf 3: blocked read-only probe (no worktree, not reworking)
			ledger.workflows["wf-boss-blk"] = {
				version: 3,
				id: "wf-boss-blk",
				name: "Boss blocked",
				owner: "boss",
				ownerDepartment: "",
				status: "blocked",
				round: 1,
				reworkCount: 0,
				activitySeq: 1,
				notifiedSeq: 0,
				edgeSeq: 0,
				roundStartedAt: now - 3_000,
				entryNodes: ["probe"],
				outputNodes: ["probe"],
				nodeOrder: ["probe"],
				nodes: {
					probe: { id: "probe", kind: "agent", target: "dw2", readOnly: true, goal: "Probe", pipe: "summary", state: "blocked", blockReason: "failed", activations: 1, updatedAt: now },
				},
				edges: [],
				edgeStates: {},
				contributors: [],
				createdAt: now - 3_000,
				updatedAt: now,
			};
			// Alpha manager owns a live sub-workflow (making m_alpha active!) with 1 worktree
			ledger.workflows["wf-alpha-1"] = {
				version: 3,
				id: "wf-alpha-1",
				name: "Alpha stream",
				owner: "m_alpha",
				ownerDepartment: "alpha",
				status: "running",
				round: 1,
				reworkCount: 0,
				activitySeq: 1,
				notifiedSeq: 0,
				edgeSeq: 0,
				roundStartedAt: now - 2_000,
				worktreeId: "wf-alpha-1",
				entryNodes: ["step"],
				outputNodes: ["step"],
				nodeOrder: ["step"],
				nodes: {
					step: { id: "step", kind: "agent", target: "a1", assignedMember: "a1", goal: "Work", pipe: "summary", state: "running", activations: 1, updatedAt: now },
				},
				edges: [],
				edgeStates: {},
				contributors: ["a1"],
				createdAt: now - 2_000,
				updatedAt: now,
			};
			markDirty();
		});

		writeTaskLedger(
			paths,
			new Map([
				[
					"t-a1",
					{
						taskId: "t-a1",
						workflowId: "wf-alpha-1",
						workflowNodeId: "step",
						target: "a1",
						assigner: "m_alpha",
						assignerLabel: "Alpha",
						assignerDepartment: "alpha",
						text: "Work",
						state: "active",
						reportPath: "",
						createdAt: now - 2_000,
					},
				],
				[
					"t-dw1",
					{
						taskId: "t-dw1",
						workflowId: "wf-boss-loop",
						workflowNodeId: "work",
						target: "dw1",
						assigner: "boss",
						assignerLabel: "boss",
						text: "Fix",
						state: "active",
						reportPath: "",
						createdAt: now - 5_000,
					},
				],
			]),
		);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true });
		runtimes.push(rt);

		// 1) Boss JSON overview (`detail: "compact"`): all 6 objective metrics + idle department visibility
		const bossJson = JSON.parse(
			rt.getWfText("boss", { format: "json", detail: "compact" }),
		) as GetWfJsonSnapshot;
		expect(bossJson.capacity).toEqual({
			workersBusy: 2, // dw1 + a1
			workersTotal: 8, // dw1, dw2 + a1, a2, a3, s1 + b1, b2
			bgRunning: 0,
			poolQueued: 0,
			ownedWorkflows: 3,
			awaitingDecision: 2, // wf-boss-ready + wf-boss-blk
			reworkingWorkflows: 2, // wf-boss-loop (back-edge run) + wf-boss-ready (round 2)
			ownedWorktrees: 2, // wf-boss-loop + wf-boss-ready
			managersActive: 1, // m_alpha active via wf-alpha-1; m_beta idle
			managersTotal: 2,
		});
		const alphaDept = bossJson.departments?.find((d) => d.name === "alpha");
		const betaDept = bossJson.departments?.find((d) => d.name === "beta");
		expect(alphaDept?.managerActive).toBe(true);
		expect(alphaDept?.activeStaff).toBe(1);
		expect(alphaDept?.availableStaff).toBe(3); // a2, a3, s1
		expect(betaDept?.managerActive).toBe(false);
		expect(betaDept?.availableStaff).toBe(2); // b1, b2

		// 2) Boss text `[ORG]` & compact text overview
		const bossText = rt.getWfText("boss");
		expect(bossText).toContain("[ORG]\nBoss (3 wfs · 1 ready · 1 blocked · 2 rework · 2 wts · 1/2 mgrs active)");
		expect(bossText).toContain("├─ alpha  · mgr Alpha(active) · 4 workers · 1 active · 3 idle");
		expect(bossText).toContain("├─ beta   · mgr Beta(idle) · 2 workers · idle");

		const bossCompact = rt.getWfText("boss", { detail: "compact" });
		expect(bossCompact).toContain("[DEPTS (2)]");
		expect(bossCompact).toContain("alpha  mgr Alpha(active) · 4 staff (1 active · 3 idle)");
		expect(bossCompact).toContain("beta  mgr Beta(idle) · 2 staff (2 idle)");
		expect(bossCompact).toContain("[WF 3 (2 dec, 2 rw) · WT 2 · M 1/2]");

		// 3) Manager Host vs Rack parity (JSON, compact text, and default `[ORG]` text overview)
		const hostMgrJson = JSON.parse(
			rt.getWfText("m_alpha", { format: "json", detail: "compact" }),
		) as GetWfJsonSnapshot;
		const rackMgrJson = JSON.parse(
			readMemberTasksFromDisk(
				paths.root,
				"m_alpha",
				"manager",
				undefined,
				1,
				"all",
				undefined,
				undefined,
				"json",
				undefined,
				undefined,
				undefined,
				undefined,
				"compact",
			),
		) as GetWfJsonSnapshot;
		expect(rackMgrJson.capacity).toEqual(hostMgrJson.capacity);
		expect(hostMgrJson.capacity).toEqual({
			workersBusy: 1,
			workersTotal: 4, // a1, a2, a3 + s1
			bgRunning: 0,
			poolQueued: 0,
			ownedWorkflows: 1,
			awaitingDecision: 0,
			reworkingWorkflows: 0,
			ownedWorktrees: 1,
			managersActive: 0,
			managersTotal: 1, // m_sub seated & idle
		});
		expect(rackMgrJson.departments).toEqual(hostMgrJson.departments);

		const hostMgrCompact = rt.getWfText("m_alpha", { detail: "compact" });
		const rackMgrCompact = readMemberTasksFromDisk(
			paths.root,
			"m_alpha",
			"manager",
			undefined,
			1,
			"all",
			undefined,
			undefined,
			"text",
			undefined,
			undefined,
			undefined,
			undefined,
			"compact",
		);
		expect(rackMgrCompact).toBe(hostMgrCompact);
		expect(rackMgrCompact).toContain("sub_a  mgr SubLead(idle) · 1 staff (1 idle)");
		expect(rackMgrCompact).toContain("[WF 1 · WT 1 · M 0/1]");

		const rackMgrText = readMemberTasksFromDisk(paths.root, "m_alpha", "manager");
		expect(rackMgrText).toContain("[ORG]\nDept alpha (mgr Alpha) (1 wf · 1 wt · 0/1 mgr active)");
		expect(rackMgrText).toContain("├─ sub_a  · mgr SubLead(idle) · 1 staff · idle");
		expect(rackMgrText).toContain("└─ Direct · 3 workers · 1 active · 2 idle (a2, a3)");
	});

	it("counts vacant direct sub-department staff exactly once in manager capacity (Host + Rack parity)", () => {
		const dir = freshTeamDir();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		team.departments.push(
			{ name: "eng", parent: "", manager: "m_eng", members: ["m_eng", "w1"] },
			// Vacant direct child department: `s1` joins the manager's visible roster via the vacancy branch.
			{ name: "sub", parent: "eng", manager: "", members: ["s1"] },
		);
		hireMembers(team, paths, [
			{ name: "m_eng", codename: "Eng", role: "manager", department: "eng" },
			{ name: "w1", codename: "W1", role: "worker", department: "eng" },
			{ name: "s1", codename: "S1", role: "worker", department: "sub" },
		]);
		saveTeam(paths, team);

		const now = Date.now();
		writeTaskLedger(
			paths,
			new Map([
				[
					"t-s1",
					{
						taskId: "t-s1",
						workflowId: "",
						workflowNodeId: "",
						target: "s1",
						assigner: "m_eng",
						assignerLabel: "Eng",
						assignerDepartment: "eng",
						text: "Work",
						state: "active",
						reportPath: "",
						createdAt: now - 1_000,
					},
				],
			]),
		);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true });
		runtimes.push(rt);

		const hostJson = JSON.parse(
			rt.getWfText("m_eng", { format: "json", detail: "compact" }),
		) as GetWfJsonSnapshot;
		const rackJson = JSON.parse(
			readMemberTasksFromDisk(
				paths.root,
				"m_eng",
				"manager",
				undefined,
				1,
				"all",
				undefined,
				undefined,
				"json",
				undefined,
				undefined,
				undefined,
				undefined,
				"compact",
			),
		) as GetWfJsonSnapshot;
		// w1 (own dept, idle) + s1 (vacant sub-dept, busy) counted once each.
		expect(hostJson.capacity).toMatchObject({ workersBusy: 1, workersTotal: 2 });
		expect(rackJson.capacity).toEqual(hostJson.capacity);
		// Roster still expands the vacant sub-department member so the manager can act on it directly.
		expect(hostJson.departments).toMatchObject([{ name: "sub", totalStaff: 1, activeStaff: 1, availableStaff: 0 }]);

		const hostCompact = rt.getWfText("m_eng", { detail: "compact" });
		const rackCompact = readMemberTasksFromDisk(
			paths.root,
			"m_eng",
			"manager",
			undefined,
			1,
			"all",
			undefined,
			undefined,
			"text",
			undefined,
			undefined,
			undefined,
			undefined,
			"compact",
		);
		expect(rackCompact).toBe(hostCompact);
		expect(hostCompact).toContain("[W 1/2 · Q 0 · BG 0]");

		const hostDecisions = rt.getWfText("m_eng", { section: "decisions", detail: "compact" });
		const rackDecisions = readMemberTasksFromDisk(
			paths.root,
			"m_eng",
			"manager",
			undefined,
			1,
			"decisions",
			undefined,
			undefined,
			"text",
			undefined,
			undefined,
			undefined,
			undefined,
			"compact",
		);
		expect(rackDecisions).toBe(hostDecisions);
		expect(hostDecisions).toContain("TEAM\n  2 members · 1 working · 1 idle");
	});
});
