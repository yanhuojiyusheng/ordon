import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.js";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { createWorktreeTool } from "../../src/tools/boss/worktree.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { createWorktree, mergeWorktree, syncWorktree } from "../../src/workflow/worktree.js";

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

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function initRepo(): string {
	const dir = mkdtempSync(join(tmpdir(), "steward-dept-units-"));
	tempDirs.push(dir);
	git(dir, ["init", "-b", "master"]);
	git(dir, ["config", "user.email", "test@example.com"]);
	git(dir, ["config", "user.name", "Test"]);
	writeFileSync(join(dir, "pool.ts"), "export const pool = 1;\n");
	writeFileSync(join(dir, "params.ts"), "export const params = 1;\n");
	writeFileSync(join(dir, "direct.ts"), "export const direct = 1;\n");
	git(dir, ["add", "."]);
	git(dir, ["commit", "-m", "init"]);
	return dir;
}

function setupDepartmentWithThreeUnits() {
	const dir = initRepo();
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m_rt", codename: "Mgr", role: "manager", department: "runtime" },
		{ name: "w1", codename: "Ada", role: "worker", department: "runtime" },
		{ name: "w2", codename: "Bo", role: "worker", department: "runtime" },
	]);
	saveTeam(paths, team);

	const rt = new StewardRuntime({
		cwd: dir,
		deliverToBoss: () => true,
		idleCoalesceMs: 0,
		useConfigNotifyCoalesce: false,
	});
	runtimes.push(rt);

	const ensured = rt.ensureDepartmentWorktree("runtime");
	expect(ensured.ok, ensured.message).toBe(true);
	const deptWt = rt.departmentWorktreeOf("runtime")!;

	// Unit A (wf-a1111111): Pool scheduler fix (modifies pool.ts)
	const wtA = createWorktree({
		root: dir,
		taskId: "wf-a1111111",
		owner: "w1",
		department: "runtime",
		baseDir: deptWt.path,
		parentTaskId: deptWt.taskId,
	});
	writeFileSync(join(wtA.path, "pool.ts"), "export const pool = 2;\nexport function schedulePool() { return pool; }\n");
	git(wtA.path, ["add", "pool.ts"]);
	git(wtA.path, ["commit", "-m", "Pool scheduler fix"]);
	const mA = mergeWorktree(wtA, {
		targetDir: deptWt.path,
		strategy: "no-ff",
		message: "Pool scheduler fix (wf-a1111111)",
	});
	expect(mA.ok, mA.reason).toBe(true);

	// Unit B (wf-b2222222): Workflow param fix (independent: modifies params.ts only)
	const wtB = createWorktree({
		root: dir,
		taskId: "wf-b2222222",
		owner: "w2",
		department: "runtime",
		baseDir: deptWt.path,
		parentTaskId: deptWt.taskId,
	});
	writeFileSync(join(wtB.path, "params.ts"), "export const params = 2;\n");
	git(wtB.path, ["add", "params.ts"]);
	git(wtB.path, ["commit", "-m", "Workflow param fix"]);
	const mB = mergeWorktree(wtB, {
		targetDir: deptWt.path,
		strategy: "no-ff",
		message: "Workflow param fix (wf-b2222222)",
	});
	expect(mB.ok, mB.reason).toBe(true);

	// Unit C (wf-c3333333): Lifecycle fix (depends on A: edits the lines introduced by A in pool.ts!)
	const wtC = createWorktree({
		root: dir,
		taskId: "wf-c3333333",
		owner: "w1",
		department: "runtime",
		baseDir: deptWt.path,
		parentTaskId: deptWt.taskId,
	});
	writeFileSync(
		join(wtC.path, "pool.ts"),
		"export const pool = 3;\nexport function schedulePool() { return pool + 1; }\nexport const lifecycle = true;\n",
	);
	git(wtC.path, ["add", "pool.ts"]);
	git(wtC.path, ["commit", "-m", "Lifecycle fix building on pool scheduler"]);
	const mC = mergeWorktree(wtC, {
		targetDir: deptWt.path,
		strategy: "no-ff",
		message: "Lifecycle fix (wf-c3333333)",
	});
	expect(mC.ok, mC.reason).toBe(true);

	return { dir, paths, rt, deptWt };
}

describe("department delivery units, dependency inference, and linear/selective merge", () => {
	it("surfaces ready units and inferred dependencies (A -> C, B independent) in worktree show and get_wf ready, supports selective linear merge holding back C, refuses C without prerequisite A atomically, and converges cleanly on sync", async () => {
		const { dir, rt, deptWt } = setupDepartmentWithThreeUnits();
		const bossTool = createWorktreeTool(() => rt);

		// 1) worktree({ action: "show", id: deptWt.taskId }) lists Ready outputs + Dependencies + Merge options
		const showRes = await bossTool.execute(
			"tc-show",
			{ action: "show", id: deptWt.taskId, detail: "summary" },
			undefined,
			undefined,
			{} as never,
		);
		expect(showRes.isError).toBe(false);
		const showText = showRes.content[0]?.type === "text" ? showRes.content[0].text : "";
		expect(showText).toContain(`[Department: runtime (${deptWt.taskId})]`);
		expect(showText).toContain("3 ready units");
		expect(showText).toContain("wf-a1111111");
		expect(showText).toContain("wf-b2222222");
		expect(showText).toContain("wf-c3333333");
		expect(showText).toContain("wf-a1111111 → wf-c3333333");
		expect(showText).toContain("wf-b2222222 independent");
		expect(showText).toContain('strategy: "linear"');

		// 2) Boss get_wf({ section: "ready" }) automatically surfaces [DEPARTMENT OUTPUTS] even with 0 live workflows!
		const readyText = rt.getWfText("boss", { section: "ready" });
		expect(readyText).toContain("[DEPARTMENT OUTPUTS (1)]");
		expect(readyText).toContain("wf-a1111111 → wf-c3333333");
		expect(readyText).toContain("wf-b2222222 independent");

		// 3) Atomic preflight guard: trying to land C alone (without prerequisite A) fails closed BEFORE touching master!
		const headBefore = git(dir, ["rev-parse", "HEAD"]);
		const badPick = await bossTool.execute(
			"tc-bad-pick",
			{ action: "merge", id: deptWt.taskId, strategy: "linear", units: ["wf-c3333333"] },
			undefined,
			undefined,
			{} as never,
		);
		expect(badPick.isError).toBe(true);
		const badText = badPick.content[0]?.type === "text" ? badPick.content[0].text : "";
		expect(badText).toContain("preflight conflict");
		expect(badText).toContain("wf-a1111111");
		expect(badText).toContain("pool.ts");
		expect(git(dir, ["rev-parse", "HEAD"])).toBe(headBefore);

		// 4) Mode 4 (Selective linear merge): land B and A linearly, holding back C on dept-runtime!
		const pickBA = await bossTool.execute(
			"tc-pick-ba",
			{ action: "merge", id: deptWt.taskId, strategy: "linear", units: ["wf-b2222222", "wf-a1111111"] },
			undefined,
			undefined,
			{} as never,
		);
		expect(pickBA.isError, pickBA.content[0]?.type === "text" ? pickBA.content[0].text : "").toBe(false);
		expect(pickBA.details).toMatchObject({
			ok: true,
			strategy: "linear",
			heldBackUnits: ["wf-c3333333"],
			keepWorktree: true,
		});

		// Master now has 2 new distinct linear commits (init -> B -> A) with Steward-Unit trailers!
		const logSubjects = git(dir, ["log", "--format=%s", `${headBefore}..HEAD`]).split("\n");
		expect(logSubjects).toHaveLength(2);
		expect(logSubjects[0]).toContain("Pool scheduler fix");
		expect(logSubjects[1]).toContain("Workflow param fix");
		expect(git(dir, ["log", "--format=%B", `${headBefore}..HEAD`])).toContain("Steward-Unit: wf-a1111111");
		expect(git(dir, ["log", "--format=%B", `${headBefore}..HEAD`])).toContain("Steward-Unit: wf-b2222222");
		expect(readFileSync(join(dir, "pool.ts"), "utf8")).toContain("export const pool = 2;");
		expect(readFileSync(join(dir, "pool.ts"), "utf8")).not.toContain("lifecycle");
		expect(readFileSync(join(dir, "params.ts"), "utf8")).toContain("export const params = 2;");

		// Re-inspecting dept-runtime now shows ONLY C as ready (and clean on master because A already landed!), with 2 landed!
		const afterShow = await bossTool.execute(
			"tc-show-after",
			{ action: "show", id: deptWt.taskId, detail: "summary" },
			undefined,
			undefined,
			{} as never,
		);
		const afterText = afterShow.content[0]?.type === "text" ? afterShow.content[0].text : "";
		expect(afterText).toContain("1 ready unit (2 landed)");
		expect(afterText).toContain("wf-c3333333");
		expect(afterText).toContain("[clean on master]");

		// Boss later linearly lands the remaining held-back unit C cleanly (its parent1 matches landed A!),
		// leaving zero diff between master and dept-runtime so subsequent manager sync converges cleanly.
		const landC = await bossTool.execute(
			"tc-land-c",
			{ action: "merge", id: deptWt.taskId, strategy: "linear", keepWorktree: true },
			undefined,
			undefined,
			{} as never,
		);
		expect(landC.isError, landC.content[0]?.type === "text" ? landC.content[0].text : "").toBe(false);
		expect(readFileSync(join(dir, "pool.ts"), "utf8")).toContain("export const lifecycle = true;");
		expect(git(dir, ["diff", "HEAD", deptWt.branch])).toBe("");
		const synced = syncWorktree(deptWt);
		expect(synced.ok, synced.reason).toBe(true);
	});

	it("supports Mode 3 (full linear replay of all ready units including direct Manager commits) as distinct linear commits on master", async () => {
		const { dir, rt, deptWt } = setupDepartmentWithThreeUnits();
		// Also add a direct single-parent Manager commit on dept-runtime to prove non-workflow commits work seamlessly.
		writeFileSync(join(deptWt.path, "direct.ts"), "export const direct = 99;\n");
		git(deptWt.path, ["add", "direct.ts"]);
		git(deptWt.path, ["commit", "-m", "Manager direct tweak"]);

		const headBefore = git(dir, ["rev-parse", "HEAD"]);
		const bossTool = createWorktreeTool(() => rt);
		const fullLinear = await bossTool.execute(
			"tc-full-linear",
			{ action: "merge", id: deptWt.taskId, strategy: "linear", keepWorktree: true },
			undefined,
			undefined,
			{} as never,
		);
		expect(fullLinear.isError, fullLinear.content[0]?.type === "text" ? fullLinear.content[0].text : "").toBe(false);

		const newCommits = git(dir, ["rev-list", "--count", `${headBefore}..HEAD`]);
		expect(Number(newCommits)).toBe(4);
		expect(readFileSync(join(dir, "pool.ts"), "utf8")).toContain("export const lifecycle = true;");
		expect(readFileSync(join(dir, "params.ts"), "utf8")).toContain("export const params = 2;");
		expect(readFileSync(join(dir, "direct.ts"), "utf8")).toContain("export const direct = 99;");
		// Every commit on master is linear (single parent).
		const parentLines = git(dir, ["rev-list", "--parents", `${headBefore}..HEAD`]).split("\n");
		for (const line of parentLines) {
			expect(line.trim().split(/\s+/)).toHaveLength(2);
		}
		// Zero remaining diff between master and dept-runtime.
		expect(git(dir, ["diff", "HEAD", deptWt.branch])).toBe("");
	});
});
