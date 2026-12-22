import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.js";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import {
	buildCapacityFooter,
	formatOrgOverviewTree,
	stripCapacityFooter,
	type CapacityTaskView,
} from "../../src/workflow/capacity.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { createWorktree, mergeWorktree } from "../../src/workflow/worktree.js";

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

		expect(bossOrg).toContain("[ORG]\nBoss (1 ready · 1 blocked)");
		expect(bossOrg).toContain("├─ runtime  · mgr Alpha · 4 workers · 3 active · 2 ready outputs");
		expect(bossOrg).toContain("├─ ux       · mgr Beta · 3 workers · 2 active");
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

		// Outbound capacity footer includes [ORG] for structured orgs and strips cleanly & idempotently!
		const footer = buildCapacityFooter({ owner: "boss", team, tasks, now });
		expect(footer.trimStart().startsWith("[Capacity] ")).toBe(true);
		expect(footer).toContain("[ORG]\nBoss");
		expect(footer).toContain("pool:fix · 3 workers · 3 active · 8 queued");
		expect(stripCapacityFooter(`Receipt body${footer}`)).toBe("Receipt body");
	});

	it("omits redundant [ORG] in outbound footer for a simple flat team, while get_wf() surfaces [ORG] with live department ready outputs", () => {
		const dir = freshTeamDir();
		execFileSync("git", ["init", "-b", "master"], { cwd: dir });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
		execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
		writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
		execFileSync("git", ["add", "."], { cwd: dir });
		execFileSync("git", ["commit", "-m", "init"], { cwd: dir });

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
		expect(wfOverview).toContain("├─ runtime · mgr Alpha · 1 worker · idle · 1 ready output");
		expect(wfOverview).toContain("└─ Direct  · 2 workers · 2 idle (w1, w2)");
		expect(wfOverview).not.toContain("rt1");
	});

	it("keeps [ORG] and [TEAM STATUS] consistent by separating Allocation (assigned/available) from Execution (starting/running)", async () => {
		const dir = freshTeamDir();
		execFileSync("git", ["init", "-b", "master"], { cwd: dir });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
		execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
		writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
		execFileSync("git", ["add", "."], { cwd: dir });
		execFileSync("git", ["commit", "-m", "init"], { cwd: dir });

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
		// [ORG] shows 2 active · 1 idle (mei), and [TEAM STATUS] shows chen & yan as `assigned · starting` (NEVER `idle`!),
		// while mei is `available`.
		const duringStartup = rt.getWfText("boss");
		expect(duringStartup).toContain("Direct · 3 workers · 2 active · 1 idle (mei)");
		expect(duringStartup).toMatch(/Chen\(worker\) · direct · assigned · starting · t-/);
		expect(duringStartup).toMatch(/Yan\(worker\) · direct · assigned · starting · t-/);
		expect(duringStartup).toContain("Mei(worker) · direct · available");

		// Once yan's rack process starts running and enters awaiting_model, [TEAM STATUS] transitions cleanly:
		const yanTask = [...rt.assignedTasks.values()].find((t) => t.target === "yan")!;
		rt.tracker.begin("yan", yanTask.taskId);
		rt.tracker.observe("yan", { kind: "request_start" });
		const afterStart = rt.getWfText("boss");
		expect(afterStart).toMatch(/Chen\(worker\) · direct · assigned · starting · t-/);
		expect(afterStart).toMatch(/Yan\(worker\) · direct · assigned · running \(awaiting_model/);
		expect(afterStart).toContain("Mei(worker) · direct · available");
	});
});
