import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ordonPaths } from "../../src/project/paths.js";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.js";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { createWorktreeTool } from "../../src/tools/boss/worktree.js";
import {
	formatDepartmentDeliveryUnits,
	inspectDepartmentDeliveryUnits,
	serializeDepartmentUnitsForJson,
	type DepartmentDeliveryReport,
} from "../../src/workflow/dept-delivery-units.js";
import { parseDiffSections, resolveDepartmentInspectRefs } from "../../src/workflow/dept-unit-inspect.js";
import {
	disposeDeptInspectWorker,
	prewarmDepartmentInspectJobsAsync,
} from "../../src/workflow/dept-unit-inspect-async.js";
import type { GraphWorkflowHistoryRecord } from "../../src/workflow/graph-model.js";
import { readWorkflowLedgerStrict } from "../../src/workflow/graph-store.js";
import { OrdonRuntime } from "../../src/workflow/runtime.js";
import { writeTaskLedger } from "../../src/workflow/task-store.js";
import type { DeliveryTreeProvenance } from "../../src/workflow/tree-provenance.js";
import { recordTaskVerification } from "../../src/workflow/verification-store.js";
import type { GetWfJsonSnapshot } from "../../src/workflow/wf-snapshot.js";
import { simulateGitMergeTree } from "../../src/workflow/worktree-integration-preview.js";
import {
	createWorktree,
	inspectWorktreeDeliveryState,
	loadWorktreesDetailed,
	mergeWorktree,
	removeWorktree,
	syncWorktree,
} from "../../src/workflow/worktree.js";
import { freshTemplateRepo } from "../helpers/fixture.ts";

const tempDirs: string[] = [];
const runtimes: OrdonRuntime[] = [];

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

/** Run git and return its exit status instead of throwing (for merges that are expected to conflict or be no-ops). */
function gitStatus(cwd: string, args: string[]): number {
	try {
		execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
		return 0;
	} catch (error) {
		const status = (error as { status?: number }).status;
		return typeof status === "number" ? status : 1;
	}
}

/** Run git with fixed author/committer dates so department unit commits keep distinct SHAs from their later cherry-picked landings. */
function gitDated(cwd: string, date: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
	}).trim();
}

/** Whitespace-insensitive `git patch-id` of one commit's diff (used to prove regression setups share a patch-id). */
function patchId(cwd: string, from: string, to: string): string {
	const diff = execFileSync("git", ["diff", from, to], { cwd, encoding: "utf8" });
	return execFileSync("git", ["patch-id", "--stable"], { cwd, encoding: "utf8", input: diff }).trim().split(/\s+/)[0]!;
}

function initRepo(): string {
	return freshTemplateRepo("dept-units", {
		branch: "master",
		files: {
			"pool.ts": "export const pool = 1;\n",
			"params.ts": "export const params = 1;\n",
			"direct.ts": "export const direct = 1;\n",
		},
		userEmail: "test@example.com",
		userName: "Test",
		commitMessage: "init",
	});
}

function setupDepartmentWithThreeUnits() {
	const dir = initRepo();
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m_rt", codename: "Mgr", role: "manager", department: "runtime" },
		{ name: "w1", codename: "Ada", role: "worker", department: "runtime" },
		{ name: "w2", codename: "Bo", role: "worker", department: "runtime" },
	]);
	saveTeam(paths, team);

	const rt = new OrdonRuntime({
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

function setupRuntimeDepartment(prepare?: (dir: string) => void) {
	const dir = initRepo();
	prepare?.(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m_rt", codename: "Mgr", role: "manager", department: "runtime" },
		{ name: "w1", codename: "Ada", role: "worker", department: "runtime" },
	]);
	saveTeam(paths, team);
	const rt = new OrdonRuntime({
		cwd: dir,
		deliverToBoss: () => true,
		idleCoalesceMs: 0,
		useConfigNotifyCoalesce: false,
	});
	runtimes.push(rt);
	const ensured = rt.ensureDepartmentWorktree("runtime");
	expect(ensured.ok, ensured.message).toBe(true);
	const deptWt = rt.departmentWorktreeOf("runtime")!;
	return { dir, rt, deptWt, initial: git(dir, ["rev-parse", "HEAD"]) };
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
		expect(showText).toContain("wf-a1111111 → wf-c3333333 [derived: patch]");
		expect(showText).toContain("wf-b2222222 independent [derived]");
		expect(showText).toContain('strategy: "linear"');

		// 2) Boss get_wf({ section: "ready" }) automatically surfaces [DEPARTMENT OUTPUTS] even with 0 live workflows!
		const readyText = rt.getWfText("boss", { section: "ready" });
		expect(readyText).toContain("[DEPARTMENT OUTPUTS (1)]");
		expect(readyText).toContain("wf-a1111111 → wf-c3333333 [derived: patch]");
		expect(readyText).toContain("wf-b2222222 independent [derived]");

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

		// Master now has 2 new distinct linear commits (init -> B -> A) with Ordon-Unit trailers!
		const logSubjects = git(dir, ["log", "--format=%s", `${headBefore}..HEAD`]).split("\n");
		expect(logSubjects).toHaveLength(2);
		expect(logSubjects[0]).toContain("Pool scheduler fix");
		expect(logSubjects[1]).toContain("Workflow param fix");
		expect(git(dir, ["log", "--format=%B", `${headBefore}..HEAD`])).toContain("Ordon-Unit: wf-a1111111");
		expect(git(dir, ["log", "--format=%B", `${headBefore}..HEAD`])).toContain("Ordon-Unit: wf-b2222222");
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

	it("shares the exact linear unit simulator between worktree show(integration, units) and worktree merge(strategy=linear, units), distinguishing whole-branch CLEAN from ordered linear CONFLICT", async () => {
		const { dir, rt, deptWt } = setupDepartmentWithThreeUnits();
		const bossTool = createWorktreeTool(() => rt);
		const baseHead = git(dir, ["rev-parse", "HEAD"]);
		const shortBase = baseHead.slice(0, 8);

		// 1) Whole-branch preview of dept-runtime is CLEAN (all 3 commits together apply cleanly to master)
		const branchPreview = await bossTool.execute(
			"tc-prev-branch",
			{ action: "show", id: deptWt.taskId, integration: true },
			undefined,
			undefined,
			{} as never,
		);
		expect(branchPreview.isError).toBe(false);
		const branchText = branchPreview.content[0]?.type === "text" ? branchPreview.content[0].text : "";
		expect(branchText).toContain("Preview: branch (squash)");
		expect(branchText).toContain(`Base: master@${shortBase}`);
		expect(branchText).toContain("Result: CLEAN");

		// 2) Linear preview of [wf-c3333333] alone catches the exact CONFLICT (missing prerequisite wf-a1111111)!
		const conflictPreview = await bossTool.execute(
			"tc-prev-linear-c",
			{ action: "show", id: deptWt.taskId, integration: true, units: ["wf-c3333333"] },
			undefined,
			undefined,
			{} as never,
		);
		expect(conflictPreview.isError).toBe(false);
		const conflictText = conflictPreview.content[0]?.type === "text" ? conflictPreview.content[0].text : "";
		expect(conflictText).toContain(`Preview: linear (${deptWt.taskId})`);
		expect(conflictText).toContain(`Base: master@${shortBase}`);
		expect(conflictText).toContain("Units: wf-c3333333");
		expect(conflictText).toContain("Result: CONFLICT");
		expect(conflictText).toContain("requires wf-a1111111");
		expect(conflictText).toContain("pool.ts");

		// 3) Linear preview of [wf-a1111111, wf-c3333333] in exact order verifies CLEAN!
		const cleanPreview = await bossTool.execute(
			"tc-prev-linear-ac",
			{ action: "show", id: deptWt.taskId, integration: true, strategy: "linear", units: ["wf-a1111111", "wf-c3333333"] },
			undefined,
			undefined,
			{} as never,
		);
		expect(cleanPreview.isError).toBe(false);
		const cleanText = cleanPreview.content[0]?.type === "text" ? cleanPreview.content[0].text : "";
		expect(cleanText).toContain(`Preview: linear (${deptWt.taskId})`);
		expect(cleanText).toContain(`Base: master@${shortBase}`);
		expect(cleanText).toContain("Units: wf-a1111111 → wf-c3333333");
		expect(cleanText).toContain("Result: CLEAN");
		expect(cleanText).toContain(`master@${shortBase} → wf-a1111111`);
		expect(cleanText).toContain("wf-a1111111 → wf-c3333333");

		// 4) Invalid unit id returns Result: UNKNOWN (never CLEAN) and marks tool error
		const unknownPreview = await bossTool.execute(
			"tc-prev-linear-unknown",
			{ action: "show", id: deptWt.taskId, integration: true, units: ["wf-doesnotexist"] },
			undefined,
			undefined,
			{} as never,
		);
		expect(unknownPreview.isError).toBe(true);
		const unknownText = unknownPreview.content[0]?.type === "text" ? unknownPreview.content[0].text : "";
		expect(unknownText).toContain("Result: UNKNOWN");
		expect(unknownText).toContain("UNKNOWN:");

		// 5) units on show WITHOUT integration: true is refused
		const refusedShow = await bossTool.execute(
			"tc-show-units-no-integration",
			{ action: "show", id: deptWt.taskId, units: ["wf-a1111111"] },
			undefined,
			undefined,
			{} as never,
		);
		expect(refusedShow.isError).toBe(true);

		// Zero side effects on master from all previews
		expect(git(dir, ["rev-parse", "HEAD"])).toBe(baseHead);
	});

	it("refuses an actual department linear merge when a cherry-pick would replace an ignored local directory, preserving the target", async () => {
		const { dir, rt, deptWt, initial } = setupRuntimeDepartment((repo) => {
			writeFileSync(join(repo, ".gitignore"), "foo/\n");
			git(repo, ["add", ".gitignore"]);
			git(repo, ["commit", "-m", "ignore foo directory"]);
		});
		const unit = createWorktree({
			root: dir,
			taskId: "wf-rev00001",
			owner: "w1",
			department: "runtime",
			baseDir: deptWt.path,
			parentTaskId: deptWt.taskId,
		});
		writeFileSync(join(unit.path, "foo"), "incoming file\n");
		git(unit.path, ["add", "-f", "foo"]);
		git(unit.path, ["commit", "-m", "Incoming foo file (wf-rev00001)"]);
		const landed = mergeWorktree(unit, {
			targetDir: deptWt.path,
			strategy: "no-ff",
			message: "Incoming foo file (wf-rev00001)",
		});
		expect(landed.ok, landed.reason).toBe(true);

		mkdirSync(join(dir, "foo"), { recursive: true });
		writeFileSync(join(dir, "foo", "bar"), "user-bar\n");
		const headBefore = git(dir, ["rev-parse", "HEAD"]);
		expect(headBefore).toBe(initial);

		const bossTool = createWorktreeTool(() => rt);
		const res = await bossTool.execute(
			"tc-linear-ignored-reverse",
			{ action: "merge", id: deptWt.taskId, strategy: "linear", keepWorktree: true },
			undefined,
			undefined,
			{} as never,
		);
		expect(res.isError).toBe(true);
		const text = res.content[0]?.type === "text" ? res.content[0].text : "";
		expect(text).toContain("Linear merge preflight conflict");
		expect(text).toContain("foo/bar");
		expect(git(dir, ["rev-parse", "HEAD"]), "failed preflight must not advance the target branch").toBe(headBefore);
		expect(lstatSync(join(dir, "foo")).isDirectory(), "ignored local directory must remain").toBeTruthy();
		expect(readFileSync(join(dir, "foo", "bar"), "utf8"), "ignored local foo/bar must remain untouched").toBe("user-bar\n");
		expect(existsSync(join(dir, ".git", "CHERRY_PICK_HEAD")), "no cherry-pick may be left in progress").toBe(false);
	});

	it("renders [check UNKNOWN] instead of [clean on base] and distinguishes observed workflow edges, derived patch edges, and unknown units", () => {
		const syntheticReport: DepartmentDeliveryReport = {
			ok: true,
			department: "runtime",
			deptWorktreeId: "dept-runtime",
			deptBranch: "ordon/dept-runtime",
			baseBranch: "master",
			baseHead: "78c0d3f900000000000000000000000000000000",
			deptHead: "1111111100000000000000000000000000000000",
			readyUnits: [
				{
					unitId: "wf-u1",
					wfId: "wf-u1",
					sha: "1111111100000000000000000000000000000000",
					shortSha: "1111111",
					parent1: "78c0d3f900000000000000000000000000000000",
					isMergeCommit: false,
					subject: "Unit with failed merge-tree probe",
					body: "",
					title: "Unit with failed merge-tree probe",
					contributors: ["Ada"],
					files: 1,
					added: 5,
					deleted: 1,
					touchedFiles: ["a.ts"],
					landed: false,
					baseCheckStatus: "unknown",
					baseCheckError: "git merge-tree exited with status 128",
					cleanOnBase: false,
					requires: [],
					conflictsWithBase: [],
				},
			],
			landedUnits: [],
			dependencies: [
				{ from: "wf-x", to: "wf-y", reason: "workflow", provenance: "observed" },
				{ from: "wf-y", to: "wf-z", reason: "patch", provenance: "derived" },
			],
			independentUnits: ["wf-u1"],
			unknownUnits: ["wf-u1"],
		};

		const formatted = formatDepartmentDeliveryUnits(syntheticReport, { compact: true });
		expect(formatted).toContain("[check UNKNOWN on master: git merge-tree exited with status 128]");
		expect(formatted, "unverified unit must NEVER be rendered as clean").not.toContain("[clean on master]");
		expect(formatted).toContain("wf-x → wf-y [observed: workflow]");
		expect(formatted).toContain("wf-y → wf-z [derived: patch]");
		expect(formatted).toContain("wf-u1 dependency unknown [unknown]");
		expect(formatted, "unknown unit must NEVER be mislabeled as independent").not.toContain("wf-u1 independent");
	});

	it("fails closed when dept worktree has uncommitted changes, preserves ignored deliverables on linear merge, and cleans up clean dept worktrees without force", async () => {
		const { dir, rt, deptWt } = setupDepartmentWithThreeUnits();
		const bossTool = createWorktreeTool(() => rt);
		const headBefore = git(dir, ["rev-parse", "HEAD"]);

		// 1) Uncommitted edit inside dept-* must show up in report and block linear merge fail-closed!
		writeFileSync(join(deptWt.path, "wip.ts"), "export const wip = 123;\n");
		const dirtyReport = inspectDepartmentDeliveryUnits({
			targetDir: dir,
			deptRecord: deptWt,
			departmentName: "runtime",
		});
		expect(dirtyReport.ok).toBe(true);
		expect(dirtyReport.dirtyWorkingTree?.files).toContain("wip.ts");
		expect(formatDepartmentDeliveryUnits(dirtyReport, { compact: true })).toContain("dirty working tree");

		const refused = await bossTool.execute(
			"tc-linear-dirty",
			{ action: "merge", id: deptWt.taskId, strategy: "linear" },
			undefined,
			undefined,
			{} as never,
		);
		expect(refused.isError).toBe(true);
		const refusedText = refused.content[0]?.type === "text" ? refused.content[0].text : "";
		expect(refusedText).toContain("uncommitted changes");
		expect(refusedText).toContain("wip.ts");
		// Target branch untouched & uncommitted file strictly preserved!
		expect(git(dir, ["rev-parse", "HEAD"])).toBe(headBefore);
		expect(readFileSync(join(deptWt.path, "wip.ts"), "utf8")).toBe("export const wip = 123;\n");

		// 2) Commit wip.ts and add an ignored deliverable -> full linear merge lands commits while keeping worktree open!
		git(deptWt.path, ["add", "wip.ts"]);
		git(deptWt.path, ["commit", "-m", "Commit wip"]);
		writeFileSync(join(deptWt.path, ".gitignore"), "*.artifact\n");
		git(deptWt.path, ["add", ".gitignore"]);
		git(deptWt.path, ["commit", "-m", "Ignore artifacts"]);
		writeFileSync(join(deptWt.path, "report.artifact"), "precious report\n");

		const keptRes = await bossTool.execute(
			"tc-linear-ignored",
			{ action: "merge", id: deptWt.taskId, strategy: "linear" },
			undefined,
			undefined,
			{} as never,
		);
		expect(keptRes.isError, keptRes.content[0]?.type === "text" ? keptRes.content[0].text : "").toBe(false);
		expect(keptRes.details).toMatchObject({ ok: true, keepWorktree: true });
		expect(readFileSync(join(deptWt.path, "report.artifact"), "utf8")).toBe("precious report\n");
		expect(rt.worktreeOf(deptWt.taskId)).toBeDefined();

		// 3) Remove ignored artifact and child worktrees, then re-run clean full linear merge -> worktree cleans up safely without force: true!
		unlinkSync(join(deptWt.path, "report.artifact"));
		for (const child of rt.worktreeList()) {
			if (child.parentTaskId === deptWt.taskId) {
				expect(removeWorktree(child, { force: true }).ok).toBe(true);
			}
		}
		const cleanedRes = await bossTool.execute(
			"tc-linear-clean",
			{ action: "merge", id: deptWt.taskId, strategy: "linear" },
			undefined,
			undefined,
			{} as never,
		);
		expect(cleanedRes.isError, cleanedRes.content[0]?.type === "text" ? cleanedRes.content[0].text : "").toBe(false);
		expect(cleanedRes.details, cleanedRes.content[0]?.type === "text" ? cleanedRes.content[0].text : "").toMatchObject({ ok: true, keepWorktree: false });
		expect(rt.worktreeOf(deptWt.taskId)).toBeUndefined();
	});

	it("infers transitive cross-file patch dependencies (A -> B -> C) without attaching unrelated shared-file units", () => {
		const dir = initRepo();
		const readmeLines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
		writeFileSync(join(dir, "README.md"), `${readmeLines.join("\n")}\n`);
		writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
		git(dir, ["add", "."]);
		git(dir, ["commit", "-m", "Add README and a.ts"]);

		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m_rt", codename: "Mgr", role: "manager", department: "runtime" },
			{ name: "w1", codename: "Ada", role: "worker", department: "runtime" },
		]);
		saveTeam(paths, team);

		const rt = new OrdonRuntime({
			cwd: dir,
			deliverToBoss: () => true,
			idleCoalesceMs: 0,
			useConfigNotifyCoalesce: false,
		});
		runtimes.push(rt);
		expect(rt.ensureDepartmentWorktree("runtime").ok).toBe(true);
		const deptWt = rt.departmentWorktreeOf("runtime")!;

		// Unit R: modifies top of README.md (clean on master, disjoint from C's bottom hunk)
		const topReadme = [...readmeLines];
		topReadme[0] = "TOP HEADER UPDATED";
		writeFileSync(join(deptWt.path, "README.md"), `${topReadme.join("\n")}\n`);
		git(deptWt.path, ["add", "README.md"]);
		git(deptWt.path, ["commit", "-m", "Update README top\n\nOrdon-Unit: wf-r0000000"]);

		// Unit A: modifies a.ts (clean on master)
		writeFileSync(join(deptWt.path, "a.ts"), "export const a = 2;\nexport function helperA() { return a; }\n");
		git(deptWt.path, ["add", "a.ts"]);
		git(deptWt.path, ["commit", "-m", "Update a.ts\n\nOrdon-Unit: wf-a0000000"]);

		// Unit B: builds on A in a.ts AND introduces b.ts (depends on A)
		writeFileSync(
			join(deptWt.path, "a.ts"),
			"export const a = 3;\nexport function helperA() { return a * 2; }\nexport const extraA = true;\n",
		);
		writeFileSync(join(deptWt.path, "b.ts"), "export const b = 1;\nexport function runB() { return b; }\n");
		git(deptWt.path, ["add", "a.ts", "b.ts"]);
		git(deptWt.path, ["commit", "-m", "Extend a.ts and add b.ts\n\nOrdon-Unit: wf-b0000000"]);

		// Unit C: builds on B in b.ts AND modifies bottom of README.md (no conflict with R)
		writeFileSync(join(deptWt.path, "b.ts"), "export const b = 2;\nexport function runB() { return b + 10; }\n");
		const bothReadme = [...topReadme];
		bothReadme[bothReadme.length - 1] = "BOTTOM FOOTER UPDATED";
		writeFileSync(join(deptWt.path, "README.md"), `${bothReadme.join("\n")}\n`);
		git(deptWt.path, ["add", "b.ts", "README.md"]);
		git(deptWt.path, ["commit", "-m", "Update b.ts and README bottom\n\nOrdon-Unit: wf-c0000000"]);

		const report = inspectDepartmentDeliveryUnits({
			targetDir: dir,
			deptRecord: deptWt,
			departmentName: "runtime",
		});
		expect(report.ok).toBe(true);
		const byId = new Map(report.readyUnits.map((u) => [u.unitId, u] as const));
		expect(byId.get("wf-b0000000")?.requires).toEqual(["wf-a0000000"]);
		expect(byId.get("wf-c0000000")?.requires).toEqual(["wf-b0000000"]);
		expect(byId.get("wf-c0000000")?.conflictsWithBase).toEqual([]);
		expect(byId.get("wf-c0000000")?.requires).not.toContain("wf-r0000000");

		const formatted = formatDepartmentDeliveryUnits(report, { compact: true });
		expect(formatted).toContain("[requires wf-b0000000]");
		expect(formatted).not.toContain("[conflicts on master: b.ts]");
	});

	it("reports both patch compatibility (Result: CLEAN) and target/source execution preconditions in linear preview", async () => {
		const { dir, rt, deptWt } = setupDepartmentWithThreeUnits();
		const bossTool = createWorktreeTool(() => rt);

		// 1) Clean target & clean source
		const cleanPreview = await bossTool.execute(
			"tc-precond-clean",
			{ action: "show", id: deptWt.taskId, integration: true, strategy: "linear", units: ["wf-b2222222"] },
			undefined,
			undefined,
			{} as never,
		);
		expect(cleanPreview.isError).toBe(false);
		const cleanText = cleanPreview.content[0]?.type === "text" ? cleanPreview.content[0].text : "";
		expect(cleanText).toContain("Result: CLEAN");
		expect(cleanText).toContain("Target: clean");
		expect(cleanText).not.toContain("Source (");

		// 2) Dirty target (2 uncommitted files) + dirty source dept worktree -> Result stays CLEAN, Target & Source clearly flagged
		writeFileSync(join(dir, "dirty1.ts"), "export const d1 = 1;\n");
		writeFileSync(join(dir, "dirty2.ts"), "export const d2 = 2;\n");
		writeFileSync(join(deptWt.path, "dept-wip.ts"), "export const wip = 1;\n");
		const dirtyPreview = await bossTool.execute(
			"tc-precond-dirty",
			{ action: "show", id: deptWt.taskId, integration: true, strategy: "linear", units: ["wf-b2222222"] },
			undefined,
			undefined,
			{} as never,
		);
		expect(dirtyPreview.isError).toBe(false);
		const dirtyText = dirtyPreview.content[0]?.type === "text" ? dirtyPreview.content[0].text : "";
		expect(dirtyText).toContain("Result: CLEAN");
		expect(dirtyText).toContain("Target: 2 uncommitted files");
		expect(dirtyText).toContain(`Source (${deptWt.taskId}): 1 uncommitted file`);

		// 3) Pending rebase marker on target directory -> explicitly reported as `pending rebase`
		unlinkSync(join(dir, "dirty1.ts"));
		unlinkSync(join(dir, "dirty2.ts"));
		unlinkSync(join(deptWt.path, "dept-wip.ts"));
		const rebaseDir = join(dir, ".git", "rebase-merge");
		mkdirSync(rebaseDir, { recursive: true });
		try {
			const rebasePreview = await bossTool.execute(
				"tc-precond-rebase",
				{ action: "show", id: deptWt.taskId, integration: true, strategy: "linear", units: ["wf-b2222222"] },
				undefined,
				undefined,
				{} as never,
			);
			expect(rebasePreview.isError).toBe(false);
			const rebaseText = rebasePreview.content[0]?.type === "text" ? rebasePreview.content[0].text : "";
			expect(rebaseText).toContain("Result: CLEAN");
			expect(rebaseText).toContain("Target: pending rebase");
		} finally {
			rmSync(rebaseDir, { recursive: true, force: true });
		}
	});

	it("refuses explicit invalid units in both preview and merge when no unlanded delivery units remain", async () => {
		const { dir, rt, deptWt } = setupDepartmentWithThreeUnits();
		const bossTool = createWorktreeTool(() => rt);
		const fullLinear = await bossTool.execute(
			"tc-empty-full",
			{ action: "merge", id: deptWt.taskId, strategy: "linear", keepWorktree: true },
			undefined,
			undefined,
			{} as never,
		);
		expect(fullLinear.isError, fullLinear.content[0]?.type === "text" ? fullLinear.content[0].text : "").toBe(false);
		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(report.ok).toBe(true);
		expect(report.readyUnits).toHaveLength(0);

		// Preview with an explicit unknown unit must be UNKNOWN, never CLEAN.
		const unknownPreview = await bossTool.execute(
			"tc-empty-preview-unknown",
			{ action: "show", id: deptWt.taskId, integration: true, strategy: "linear", units: ["wf-doesnotexist"] },
			undefined,
			undefined,
			{} as never,
		);
		expect(unknownPreview.isError).toBe(true);
		const previewText = unknownPreview.content[0]?.type === "text" ? unknownPreview.content[0].text : "";
		expect(previewText).toContain("Result: UNKNOWN");
		expect(previewText).not.toContain("Result: CLEAN");
		expect(previewText).toContain('unknown delivery unit "wf-doesnotexist"');

		// Preview with an already-landed unit must be UNKNOWN too.
		const landedPreview = await bossTool.execute(
			"tc-empty-preview-landed",
			{ action: "show", id: deptWt.taskId, integration: true, strategy: "linear", units: ["wf-a1111111"] },
			undefined,
			undefined,
			{} as never,
		);
		expect(landedPreview.isError).toBe(true);
		const landedText = landedPreview.content[0]?.type === "text" ? landedPreview.content[0].text : "";
		expect(landedText).toContain("Result: UNKNOWN");
		expect(landedText).toContain("already landed");

		// Merge with an explicit unknown unit must refuse instead of reporting already up to date.
		const unknownMerge = await bossTool.execute(
			"tc-empty-merge-unknown",
			{ action: "merge", id: deptWt.taskId, strategy: "linear", units: ["wf-doesnotexist"] },
			undefined,
			undefined,
			{} as never,
		);
		expect(unknownMerge.isError).toBe(true);
		const mergeText = unknownMerge.content[0]?.type === "text" ? unknownMerge.content[0].text : "";
		expect(mergeText).toContain('unknown delivery unit "wf-doesnotexist"');
		expect(mergeText).not.toContain("no unlanded delivery units");

		// Preview without explicit units still reports CLEAN with the up-to-date note.
		const cleanPreview = await bossTool.execute(
			"tc-empty-preview-clean",
			{ action: "show", id: deptWt.taskId, integration: true, strategy: "linear" },
			undefined,
			undefined,
			{} as never,
		);
		expect(cleanPreview.isError).toBe(false);
		const cleanText = cleanPreview.content[0]?.type === "text" ? cleanPreview.content[0].text : "";
		expect(cleanText).toContain("Result: CLEAN");
		expect(cleanText).toContain("no unlanded delivery units");
	});

	it("records deterministic landings provenance on selective linear merge, reports partial -> landed, and degrades on target reset", async () => {
		const { dir, rt, deptWt } = setupDepartmentWithThreeUnits();
		for (const childId of ["wf-a1111111", "wf-b2222222", "wf-c3333333"]) {
			const child = rt.worktreeOf(childId);
			if (child) expect(removeWorktree(child, { force: true }).ok).toBe(true);
		}
		const bossTool = createWorktreeTool(() => rt);
		const masterBefore = git(dir, ["rev-parse", "HEAD"]);

		// 1) Selective linear merge of unit B only -> persists landing receipt, state becomes `partial`.
		const resB = await bossTool.execute(
			"tc-prov-b",
			{ action: "merge", id: deptWt.taskId, strategy: "linear", units: ["wf-b2222222"] },
			undefined,
			undefined,
			{} as never,
		);
		expect(resB.isError).toBe(false);

		const loadedAfterB = loadWorktreesDetailed(dir).records.find((r) => r.taskId === deptWt.taskId)!;
		expect(loadedAfterB.landings?.length).toBe(1);
		expect(loadedAfterB.landings?.[0]?.unitId).toBe("wf-b2222222");
		expect(loadedAfterB.landings?.[0]?.strategy).toBe("linear");

		const deliveryPartial = inspectWorktreeDeliveryState(loadedAfterB);
		expect(deliveryPartial.state).toBe("partial");
		expect(deliveryPartial.safeToDrop).toBe(false);
		expect(deliveryPartial.safeToPrune).toBe(false);
		expect(deliveryPartial.badge).toContain("partial:");

		// Non-forced drop refuses partial worktree; list & show surface the partial badge.
		const dropPartial = await rt.settleWorktree(deptWt.taskId, "drop");
		expect(dropPartial.ok).toBe(false);
		expect(dropPartial.message).toContain("partially landed");

		const listedPartial = await bossTool.execute("tc-list-partial", { action: "list" }, undefined, undefined, {} as never);
		const listPartialText = listedPartial.content[0]?.type === "text" ? listedPartial.content[0].text : "";
		expect(listPartialText).toContain("[partial:");

		const shownPartial = await bossTool.execute(
			"tc-show-partial",
			{ action: "show", id: deptWt.taskId, detail: "summary" },
			undefined,
			undefined,
			{} as never,
		);
		const showPartialText = shownPartial.content[0]?.type === "text" ? shownPartial.content[0].text : "";
		expect(showPartialText).toContain("delivery: partial:");

		// 2) Simulate target branch rollback (`git reset --hard` past landed commit):
		// verified landing provenance MUST degrade back to unmerged!
		git(dir, ["reset", "--hard", masterBefore]);
		const afterRollback = inspectWorktreeDeliveryState(loadedAfterB);
		expect(afterRollback.state).toBe("unmerged");
		expect(afterRollback.validLandings).toHaveLength(0);
		expect(afterRollback.safeToDrop).toBe(false);
		const reportAfterRollback = inspectDepartmentDeliveryUnits({
			targetDir: dir,
			deptRecord: loadedAfterB,
			departmentName: "runtime",
		});
		expect(reportAfterRollback.readyUnits.map((u) => u.unitId)).toEqual(["wf-a1111111", "wf-b2222222", "wf-c3333333"]);
		expect(reportAfterRollback.landedUnits).toHaveLength(0);
	});

	it("auto-realigns standing department branch on full linear merge with keepWorktree: true only when zero child worktrees exist", async () => {
		const { dir, rt, deptWt } = setupDepartmentWithThreeUnits();
		for (const childId of ["wf-a1111111", "wf-b2222222", "wf-c3333333"]) {
			const child = rt.worktreeOf(childId);
			if (child) expect(removeWorktree(child, { force: true }).ok).toBe(true);
		}
		const bossTool = createWorktreeTool(() => rt);

		// Create an open child worktree branched off `deptWt` to verify realignment is skipped while child exists.
		const wtChild = createWorktree({
			root: dir,
			taskId: "wf-child-open",
			owner: "w1",
			department: "runtime",
			baseDir: deptWt.path,
			parentTaskId: deptWt.taskId,
		});

		// Case 1: Child worktree `wtChild` is STILL registered -> keepWorktree: true MUST NOT reset the
		// department branch pointer, yet MUST record landings so delivery state becomes `landed`.
		const resWithChildren = await bossTool.execute(
			"tc-keep-with-children",
			{ action: "merge", id: deptWt.taskId, strategy: "linear", keepWorktree: true },
			undefined,
			undefined,
			{} as never,
		);
		expect(resWithChildren.isError).toBe(false);
		const textWithChildren = resWithChildren.content[0]?.type === "text" ? resWithChildren.content[0].text : "";
		expect(textWithChildren).not.toContain("Realigned");

		const recWithChildren = loadWorktreesDetailed(dir).records.find((r) => r.taskId === deptWt.taskId)!;
		expect(recWithChildren.landings?.length).toBe(3);
		const masterHead1 = git(dir, ["rev-parse", "HEAD"]);
		const deptHead1 = git(deptWt.path, ["rev-parse", "HEAD"]);
		expect(deptHead1).not.toBe(masterHead1);

		// Even after master advances and modifies one of the landed files (breaking merge-tree equivalence!),
		// verified landings provenance STILL recognizes the department branch as `landed` and safe to drop!
		writeFileSync(join(dir, "params.ts"), "export const params = 999;\n");
		git(dir, ["add", "params.ts"]);
		git(dir, ["commit", "-m", "follow-up on master"]);
		const deliveryLanded = inspectWorktreeDeliveryState(recWithChildren);
		expect(deliveryLanded.state).toBe("landed");
		expect(deliveryLanded.safeToDrop).toBe(true);
		expect(deliveryLanded.safeToPrune).toBe(true);
		expect(deliveryLanded.badge).toContain("landed (linear ->");

		// Clean up child worktree, then verify non-forced drop of the landed department branch succeeds cleanly!
		expect(removeWorktree(wtChild, { force: true }).ok).toBe(true);
		const dropLanded = await rt.settleWorktree(deptWt.taskId, "drop");
		expect(dropLanded.ok, dropLanded.message).toBe(true);
		expect(rt.worktreeOf(deptWt.taskId)).toBeUndefined();

		// Case 2: Re-create department branch with a unit, remove child worktree BEFORE full linear merge
		// with keepWorktree: true -> runtime auto-realigns the department branch to master HEAD (0 ahead, 0 behind)!
		const ensured2 = rt.ensureDepartmentWorktree("runtime");
		expect(ensured2.ok, ensured2.message).toBe(true);
		const deptWt2 = rt.departmentWorktreeOf("runtime")!;
		const wtD = createWorktree({
			root: dir,
			taskId: "wf-d4444444",
			owner: "w1",
			department: "runtime",
			baseDir: deptWt2.path,
			parentTaskId: deptWt2.taskId,
		});
		writeFileSync(join(wtD.path, "direct.ts"), "export const direct = 42;\n");
		git(wtD.path, ["add", "direct.ts"]);
		git(wtD.path, ["commit", "-m", "Direct unit fix"]);
		expect(mergeWorktree(wtD, { targetDir: deptWt2.path, strategy: "no-ff", message: "Direct unit fix (wf-d4444444)" }).ok).toBe(true);
		expect(removeWorktree(wtD, { force: true }).ok).toBe(true);

		const resAligned = await bossTool.execute(
			"tc-keep-aligned",
			{ action: "merge", id: deptWt2.taskId, strategy: "linear", keepWorktree: true },
			undefined,
			undefined,
			{} as never,
		);
		expect(resAligned.isError).toBe(false);
		const alignedText = resAligned.content[0]?.type === "text" ? resAligned.content[0].text : "";
		expect(alignedText).toContain("Realigned");

		const masterHead2 = git(dir, ["rev-parse", "HEAD"]);
		const deptHead2 = git(deptWt2.path, ["rev-parse", "HEAD"]);
		expect(deptHead2).toBe(masterHead2);
		expect(git(dir, ["rev-list", "--count", `${masterHead2}..${deptHead2}`])).toBe("0");
		const reloadedAligned = loadWorktreesDetailed(dir).records.find((r) => r.taskId === deptWt2.taskId)!;
		expect(reloadedAligned.baseCommit).toBe(masterHead2);
		expect(reloadedAligned.landings).toBeUndefined();
	});

	it("keeps branch state partial when only the HEAD linear unit lands while an earlier unit stays held back, and enforces ignored_artifacts floor on landed squash", async () => {
		const dir = initRepo();
		writeFileSync(join(dir, ".gitignore"), "dist/\n");
		git(dir, ["add", ".gitignore"]);
		git(dir, ["commit", "-m", "add gitignore"]);

		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m_rt", codename: "Mgr", role: "manager", department: "runtime" },
			{ name: "w1", codename: "Ada", role: "worker", department: "runtime" },
		]);
		saveTeam(paths, team);

		const rt = new OrdonRuntime({
			cwd: dir,
			deliverToBoss: () => true,
			idleCoalesceMs: 0,
			useConfigNotifyCoalesce: false,
		});
		runtimes.push(rt);
		expect(rt.ensureDepartmentWorktree("runtime").ok).toBe(true);
		const deptWt = rt.departmentWorktreeOf("runtime")!;

		// Commit 1 (wf-e1111111) edits pool.ts; Commit 2 (wf-e2222222, HEAD) edits params.ts (independent).
		writeFileSync(join(deptWt.path, "pool.ts"), "export const pool = 10;\n");
		git(deptWt.path, ["add", "pool.ts"]);
		git(deptWt.path, ["commit", "-m", "Unit E1\n\nOrdon-Unit: wf-e1111111"]);

		writeFileSync(join(deptWt.path, "params.ts"), "export const params = 20;\n");
		git(deptWt.path, ["add", "params.ts"]);
		git(deptWt.path, ["commit", "-m", "Unit E2\n\nOrdon-Unit: wf-e2222222"]);

		// Land ONLY the HEAD unit (wf-e2222222), leaving wf-e1111111 held back.
		const bossTool = createWorktreeTool(() => rt);
		const mergeHeadOnly = await bossTool.execute(
			"tc-head-only",
			{ action: "merge", id: deptWt.taskId, strategy: "linear", units: ["wf-e2222222"] },
			undefined,
			undefined,
			{} as never,
		);
		expect(mergeHeadOnly.isError).toBe(false);

		const recAfterHeadOnly = loadWorktreesDetailed(dir).records.find((r) => r.taskId === deptWt.taskId)!;
		const deliveryAfterHeadOnly = inspectWorktreeDeliveryState(recAfterHeadOnly);
		expect(deliveryAfterHeadOnly.state).toBe("partial");
		expect(deliveryAfterHeadOnly.safeToDrop).toBe(false);

		// Whole-branch squash kept open due to ignored deliverables: records branch landing, blocks non-forced drop
		// while ignored file exists, then allows non-forced drop once ignored file is removed!
		const wtSquashKeep = createWorktree({ root: dir, taskId: "t-squash-ignored", owner: "w1", department: "runtime" });
		writeFileSync(join(wtSquashKeep.path, "direct.ts"), "export const direct = 99;\n");
		git(wtSquashKeep.path, ["add", "direct.ts"]);
		git(wtSquashKeep.path, ["commit", "-m", "squash with ignored artifact"]);
		mkdirSync(join(wtSquashKeep.path, "dist"), { recursive: true });
		writeFileSync(join(wtSquashKeep.path, "dist/bundle.js"), "// artifact\n");

		const mergedKeep = rt.mergeWorktree("t-squash-ignored");
		expect(mergedKeep.ok).toBe(true);
		const reloadedKeep = loadWorktreesDetailed(dir).records.find((r) => r.taskId === "t-squash-ignored")!;
		expect(reloadedKeep.landings?.length).toBe(1);
		expect(reloadedKeep.landings?.[0]?.scope).toBe("branch");

		const deliveryWithIgnored = inspectWorktreeDeliveryState(reloadedKeep);
		expect(deliveryWithIgnored.state).toBe("landed");
		expect(deliveryWithIgnored.blocker).toBe("ignored_artifacts");
		expect(deliveryWithIgnored.safeToDrop).toBe(false);
		expect(rt.discardWorktree("t-squash-ignored").ok).toBe(false);

		// Remove ignored artifact -> now non-forced drop succeeds cleanly via verified branch landing!
		unlinkSync(join(wtSquashKeep.path, "dist/bundle.js"));
		const deliveryClean = inspectWorktreeDeliveryState(reloadedKeep);
		expect(deliveryClean.state).toBe("landed");
		expect(deliveryClean.safeToDrop).toBe(true);
		expect(rt.discardWorktree("t-squash-ignored").ok).toBe(true);
	});

	it("linear merge and linear preview refuse a target checkout on another branch with zero side effects", async () => {
		const { dir, rt, deptWt } = setupDepartmentWithThreeUnits();
		const bossTool = createWorktreeTool(() => rt);
		const baseHead = git(dir, ["rev-parse", "HEAD"]);
		const deptHead = git(deptWt.path, ["rev-parse", "HEAD"]);
		git(dir, ["checkout", "-b", "feature/other"]);

		const preview = await bossTool.execute(
			"tc-linear-wrong-branch-preview",
			{ action: "show", id: deptWt.taskId, integration: true, strategy: "linear", units: ["wf-b2222222"] },
			undefined,
			undefined,
			{} as never,
		);
		const previewText = preview.content[0]?.type === "text" ? preview.content[0].text : "";
		expect(preview.isError, previewText).toBe(true);
		expect(previewText).toContain("Result: UNKNOWN");
		expect(previewText).toContain("baseline is master");
		expect(previewText).toContain("feature/other");

		const merge = await bossTool.execute(
			"tc-linear-wrong-branch-merge",
			{ action: "merge", id: deptWt.taskId, strategy: "linear" },
			undefined,
			undefined,
			{} as never,
		);
		const mergeText = merge.content[0]?.type === "text" ? merge.content[0].text : "";
		expect(merge.isError, mergeText).toBe(true);
		expect(mergeText).toContain("baseline is master");
		expect(mergeText).toContain("main directory is on feature/other");
		expect(git(dir, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("feature/other");
		expect(git(dir, ["rev-parse", "HEAD"])).toBe(baseHead);
		expect(git(dir, ["rev-list", "--count", `${baseHead}..HEAD`])).toBe("0");
		expect(git(deptWt.path, ["rev-parse", "HEAD"])).toBe(deptHead);
		expect(existsSync(join(dir, "pool.ts")) && readFileSync(join(dir, "pool.ts"), "utf8")).toContain("export const pool = 1;");
	});

	it("linear merge shares the root main-directory writer exclusion before mutating the target", async () => {
		const { dir, rt, deptWt } = setupDepartmentWithThreeUnits();
		const bossTool = createWorktreeTool(() => rt);
		const rootHeadBefore = git(dir, ["rev-parse", "HEAD"]);
		const deptHeadBefore = git(deptWt.path, ["rev-parse", "HEAD"]);
		const runtimeInternals = rt as unknown as { mainWriterMember?: string };
		runtimeInternals.mainWriterMember = "w1";
		try {
			const refused = await bossTool.execute(
				"tc-linear-main-writer",
				{ action: "merge", id: deptWt.taskId, strategy: "linear", units: ["wf-b2222222"] },
				undefined,
				undefined,
				{} as never,
			);
			const text = refused.content[0]?.type === "text" ? refused.content[0].text : "";
			expect(refused.isError, text).toBe(true);
			expect(text).toContain("concurrent worktree merges are forbidden");
			expect(git(dir, ["rev-parse", "HEAD"])).toBe(rootHeadBefore);
			expect(git(deptWt.path, ["rev-parse", "HEAD"])).toBe(deptHeadBefore);
			expect(readFileSync(join(dir, "params.ts"), "utf8")).toContain("export const params = 1;");
		} finally {
			runtimeInternals.mainWriterMember = undefined;
		}
	});

	it("linear merge protects an active resident on the target department tree, exempts only the verified requester, and keeps an active source resident allowed", async () => {
		const { dir, rt, deptWt } = setupDepartmentWithThreeUnits();
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => ({ confirmed: true });
		const bossTool = createWorktreeTool(() => rt);

		// A nested department whose single unit must be replayed into the parent department worktree.
		const child = createWorktree({
			root: dir,
			taskId: "dept-sub",
			kind: "department",
			department: "sub",
			owner: "m_rt",
			assigner: "m_rt",
			baseDir: deptWt.path,
			parentTaskId: deptWt.taskId,
		});
		writeFileSync(join(child.path, "sub.ts"), "export const sub = 1;\n");
		git(child.path, ["add", "sub.ts"]);
		git(child.path, ["commit", "-m", "Sub unit\n\nOrdon-Unit: wf-sub00001"]);

		await rt.bindMemberWorktree("m_rt", deptWt);
		rt.tracker.begin("m_rt", "t-target-resident");
		const parentHeadBefore = git(deptWt.path, ["rev-parse", "HEAD"]);
		const blocked = await bossTool.execute(
			"tc-linear-target-resident",
			{ action: "merge", id: child.taskId, strategy: "linear" },
			undefined,
			undefined,
			{} as never,
		);
		const blockedText = blocked.content[0]?.type === "text" ? blocked.content[0].text : "";
		expect(blocked.isError, blockedText).toBe(true);
		expect(blockedText).toContain("the merge target");
		expect(blockedText).toContain(deptWt.taskId);
		expect(blockedText).toContain("m_rt");
		expect(blockedText).toContain("still running or waiting");
		expect(git(deptWt.path, ["rev-parse", "HEAD"])).toBe(parentHeadBefore);
		expect(existsSync(join(deptWt.path, "sub.ts"))).toBe(false);

		// The verified requester (the resident manager itself) may still replay into its own target.
		const selfMerged = await rt.linearMergeDepartmentWorktree(child.taskId, {
			targetDir: deptWt.path,
			requester: "m_rt",
		});
		expect(selfMerged.ok, selfMerged.message).toBe(true);
		expect(readFileSync(join(deptWt.path, "sub.ts"), "utf8")).toBe("export const sub = 1;\n");

		// A resident manager active in the SOURCE department tree does not block a linear replay that keeps the source open.
		const rootHeadBefore = git(dir, ["rev-parse", "HEAD"]);
		await rt.bindMemberWorktree("m_rt", deptWt);
		rt.tracker.begin("m_rt", "t-source-resident");
		const kept = await bossTool.execute(
			"tc-linear-source-resident-keep",
			{ action: "merge", id: deptWt.taskId, strategy: "linear", keepWorktree: true },
			undefined,
			undefined,
			{} as never,
		);
		const keptText = kept.content[0]?.type === "text" ? kept.content[0].text : "";
		expect(kept.isError, keptText).toBe(false);
		expect(readFileSync(join(dir, "pool.ts"), "utf8")).toContain("lifecycle");
		expect(git(dir, ["rev-parse", "HEAD"])).not.toBe(rootHeadBefore);
		expect(existsSync(deptWt.path)).toBe(true);
	});

	it("nested sub-department preview and snapshot resolve the parent department target like linear merge", async () => {
		const { dir, rt, deptWt } = setupDepartmentWithThreeUnits();
		const bossTool = createWorktreeTool(() => rt);
		const child = createWorktree({
			root: dir,
			taskId: "dept-sub",
			kind: "department",
			department: "sub",
			owner: "m_rt",
			assigner: "m_rt",
			baseDir: deptWt.path,
			parentTaskId: deptWt.taskId,
		});
		writeFileSync(join(child.path, "sub.ts"), "export const sub = 1;\n");
		git(child.path, ["add", "sub.ts"]);
		git(child.path, ["commit", "-m", "Sub unit\n\nOrdon-Unit: wf-sub00001"]);

		const preview = await bossTool.execute(
			"tc-nested-preview",
			{ action: "show", id: child.taskId, integration: true, strategy: "linear" },
			undefined,
			undefined,
			{} as never,
		);
		const previewText = preview.content[0]?.type === "text" ? preview.content[0].text : "";
		expect(preview.isError, previewText).toBe(false);
		expect(previewText).toContain("Result: CLEAN");
		expect(previewText).toContain(`Base: ${child.base}@`);
		expect(previewText).not.toContain("main directory is on");

		const snap = await bossTool.execute(
			"tc-nested-snapshot",
			{ action: "snapshot", id: child.taskId, strategy: "linear" },
			undefined,
			undefined,
			{} as never,
		);
		const snapText = snap.content[0]?.type === "text" ? snap.content[0].text : "";
		expect(snap.isError, snapText).toBe(false);
		const snapDetails = snap.details as { snapshotId?: string; baseBranch?: string; path?: string };
		expect(snapDetails.baseBranch).toBe(child.base);
		expect(Boolean(snapDetails.snapshotId && snapDetails.path)).toBe(true);
		expect(readFileSync(join(snapDetails.path!, "sub.ts"), "utf8")).toBe("export const sub = 1;\n");
	});

	it("nested sub-department branch preview and snapshot follow no-ff and refuse squash", async () => {
		const { dir, rt, deptWt } = setupDepartmentWithThreeUnits();
		const bossTool = createWorktreeTool(() => rt);
		const child = createWorktree({
			root: dir,
			taskId: "dept-sub",
			kind: "department",
			department: "sub",
			owner: "m_rt",
			assigner: "m_rt",
			baseDir: deptWt.path,
			parentTaskId: deptWt.taskId,
		});
		writeFileSync(join(child.path, "sub.ts"), "export const sub = 1;\n");
		git(child.path, ["add", "sub.ts"]);
		git(child.path, ["commit", "-m", "Sub unit\n\nOrdon-Unit: wf-sub00001"]);

		const defaultPreview = await bossTool.execute(
			"tc-nested-branch-preview-default",
			{ action: "show", id: child.taskId, integration: true },
			undefined,
			undefined,
			{} as never,
		);
		const defaultText = defaultPreview.content[0]?.type === "text" ? defaultPreview.content[0].text : "";
		expect(defaultPreview.isError, defaultText).toBe(false);
		const defaultDetails = defaultPreview.details as { mode?: string; baseBranch?: string };
		expect(defaultDetails.mode).toBe("no-ff");
		expect(defaultText).toContain("Preview: branch (no-ff)");
		expect(defaultDetails.baseBranch).toBe(child.base);

		const squashPreview = await bossTool.execute(
			"tc-nested-branch-preview-squash",
			{ action: "show", id: child.taskId, integration: true, strategy: "squash" },
			undefined,
			undefined,
			{} as never,
		);
		const squashText = squashPreview.content[0]?.type === "text" ? squashPreview.content[0].text : "";
		expect(squashPreview.isError, squashText).toBe(true);
		expect((squashPreview.details as { verdict?: string }).verdict).toBe("unknown");
		expect(squashText).toContain("squash is not supported");

		const noFfPreview = await bossTool.execute(
			"tc-nested-branch-preview-no-ff",
			{ action: "show", id: child.taskId, integration: true, strategy: "no-ff" },
			undefined,
			undefined,
			{} as never,
		);
		const noFfText = noFfPreview.content[0]?.type === "text" ? noFfPreview.content[0].text : "";
		expect(noFfPreview.isError, noFfText).toBe(false);
		expect((noFfPreview.details as { mode?: string }).mode).toBe("no-ff");

		const snap = await bossTool.execute(
			"tc-nested-branch-snapshot-default",
			{ action: "snapshot", id: child.taskId },
			undefined,
			undefined,
			{} as never,
		);
		const snapText = snap.content[0]?.type === "text" ? snap.content[0].text : "";
		expect(snap.isError, snapText).toBe(false);
		const snapDetails = snap.details as { snapshotId?: string; baseBranch?: string };
		expect(snapDetails.baseBranch).toBe(child.base);
		const snapshotRecord = rt.worktreeOf(snapDetails.snapshotId!);
		expect(snapshotRecord?.snapshotMeta?.mode).toBe("no-ff");

		const squashSnap = await bossTool.execute(
			"tc-nested-branch-snapshot-squash",
			{ action: "snapshot", id: child.taskId, strategy: "squash" },
			undefined,
			undefined,
			{} as never,
		);
		const squashSnapText = squashSnap.content[0]?.type === "text" ? squashSnap.content[0].text : "";
		expect(squashSnap.isError, squashSnapText).toBe(true);
		expect(squashSnapText).toContain("Snapshot not created");
		expect(squashSnapText).toContain("squash is not supported");
		expect((squashSnap.details as { snapshotId?: string }).snapshotId).toBeUndefined();
	});

	it("linear merge reports an in-progress rebase on the target before a detached-HEAD branch refusal", async () => {
		const { dir, rt, deptWt } = setupDepartmentWithThreeUnits();
		const bossTool = createWorktreeTool(() => rt);
		git(dir, ["checkout", "--detach", "HEAD"]);
		const rebaseDir = join(dir, ".git", "rebase-merge");
		mkdirSync(rebaseDir, { recursive: true });
		try {
			const res = await bossTool.execute(
				"tc-linear-target-rebase",
				{ action: "merge", id: deptWt.taskId, strategy: "linear" },
				undefined,
				undefined,
				{} as never,
			);
			const text = res.content[0]?.type === "text" ? res.content[0].text : "";
			expect(res.isError, text).toBe(true);
			expect(text).toContain("unfinished Git rebase");
			expect(text).not.toContain("detached HEAD");
		} finally {
			rmSync(rebaseDir, { recursive: true, force: true });
			git(dir, ["checkout", "master"]);
		}
	});

	it("does not report already-landed units or a clean sync merge after the department branch syncs with base", () => {
		const { dir, deptWt } = setupRuntimeDepartment();
		// Department units: two with Ordon-Unit trailers, one plain direct commit (recognized by patch-id instead of a trailer).
		writeFileSync(join(deptWt.path, "pool.ts"), "export const pool = 2;\n");
		git(deptWt.path, ["add", "pool.ts"]);
		git(deptWt.path, ["commit", "-m", "Pool scheduler fix\n\nOrdon-Unit: wf-d1111111"]);
		writeFileSync(join(deptWt.path, "params.ts"), "export const params = 2;\n");
		git(deptWt.path, ["add", "params.ts"]);
		git(deptWt.path, ["commit", "-m", "Workflow param fix\n\nOrdon-Unit: wf-d2222222"]);
		writeFileSync(join(deptWt.path, "direct.ts"), "export const direct = 2;\n");
		git(deptWt.path, ["add", "direct.ts"]);
		git(deptWt.path, ["commit", "-m", "Manager direct tweak"]);
		const directUnitSha = git(deptWt.path, ["rev-parse", "HEAD"]);

		// Base (master) already landed the same content as linear commits: two carry Ordon-Unit trailers, the third is plain.
		// (Landing commits use their own messages so the dept commits are distinct objects, as in real replays.)
		writeFileSync(join(dir, "pool.ts"), "export const pool = 2;\n");
		git(dir, ["add", "pool.ts"]);
		git(dir, ["commit", "-m", "Pool scheduler fix (landed on master)\n\nOrdon-Unit: wf-d1111111"]);
		writeFileSync(join(dir, "params.ts"), "export const params = 2;\n");
		git(dir, ["add", "params.ts"]);
		git(dir, ["commit", "-m", "Workflow param fix (landed on master)\n\nOrdon-Unit: wf-d2222222"]);
		writeFileSync(join(dir, "direct.ts"), "export const direct = 2;\n");
		git(dir, ["add", "direct.ts"]);
		git(dir, ["commit", "-m", "Direct tweak landed"]);
		const baseHead = git(dir, ["rev-parse", "HEAD"]);

		// Clean sync merge into the department branch: its tree equals baseHead's tree.
		git(deptWt.path, ["merge", "--no-edit", "-m", "ordon: sync dept-runtime from master", "master"]);
		const syncSha = git(deptWt.path, ["rev-parse", "HEAD"]);
		expect(git(deptWt.path, ["rev-parse", `${syncSha}^{tree}`])).toBe(git(dir, ["rev-parse", `${baseHead}^{tree}`]));

		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(report.ok, report.error).toBe(true);
		expect(report.readyUnits.map((u) => u.unitId)).toEqual([]);
		const landedIds = report.landedUnits.map((u) => u.unitId).sort();
		expect(landedIds).toEqual(["wf-d1111111", "wf-d2222222", directUnitSha.slice(0, 7)].sort());
		// The clean sync commit itself surfaces neither as ready nor as landed.
		const allIds = [...report.readyUnits, ...report.landedUnits].map((u) => u.unitId);
		expect(allIds).not.toContain(syncSha.slice(0, 7));
		const text = formatDepartmentDeliveryUnits(report, { compact: true });
		expect(text).toContain("0 ready units (3 landed)");
		expect(text).not.toContain("conflicts on master");
	});

	it("keeps a sync merge that resolves real conflicts in readyUnits instead of treating it as a clean sync", () => {
		const { dir, deptWt } = setupRuntimeDepartment();
		writeFileSync(join(deptWt.path, "params.ts"), "export const params = 'dept';\n");
		git(deptWt.path, ["add", "params.ts"]);
		git(deptWt.path, ["commit", "-m", "Dept param choice\n\nOrdon-Unit: wf-r1111111"]);
		// Base moves ahead with an unrelated file plus a different edit to the same line (real conflict source).
		writeFileSync(join(dir, "base.ts"), "export const base = 1;\n");
		git(dir, ["add", "base.ts"]);
		git(dir, ["commit", "-m", "Root base change\n\nOrdon-Unit: wf-root0001"]);
		writeFileSync(join(dir, "params.ts"), "export const params = 'base';\n");
		git(dir, ["add", "params.ts"]);
		git(dir, ["commit", "-m", "Root param choice\n\nOrdon-Unit: wf-root0002"]);

		// Sync master into the department branch: real conflict on params.ts, resolved by the merge commit itself.
		expect(gitStatus(deptWt.path, ["merge", "--no-edit", "-m", "ordon: sync dept-runtime from master", "master"])).not.toBe(0);
		writeFileSync(join(deptWt.path, "params.ts"), "export const params = 'dept+base resolved';\n");
		git(deptWt.path, ["add", "params.ts"]);
		git(deptWt.path, ["commit", "--no-edit"]);
		const syncSha = git(deptWt.path, ["rev-parse", "HEAD"]);
		expect(git(deptWt.path, ["rev-list", "--parents", "-n", "1", syncSha]).split(/\s+/)).toHaveLength(3);

		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(report.ok, report.error).toBe(true);
		const syncUnit = report.readyUnits.find((u) => u.sha === syncSha);
		expect(
			syncUnit,
			`a sync merge that resolved a real conflict must stay in readyUnits: ${report.readyUnits.map((u) => u.unitId).join(",")}`,
		).toBeDefined();
		// The pre-sync department unit is unlanded, so it stays ready too.
		expect(report.readyUnits.map((u) => u.unitId)).toContain("wf-r1111111");
	});

	it("reports only the genuinely new unlanded unit when it coexists with a clean sync on the department branch", () => {
		const { dir, deptWt } = setupRuntimeDepartment();
		writeFileSync(join(deptWt.path, "pool.ts"), "export const pool = 2;\n");
		git(deptWt.path, ["add", "pool.ts"]);
		git(deptWt.path, ["commit", "-m", "Pool scheduler fix\n\nOrdon-Unit: wf-d1111111"]);
		writeFileSync(join(dir, "pool.ts"), "export const pool = 2;\n");
		git(dir, ["add", "pool.ts"]);
		git(dir, ["commit", "-m", "Pool scheduler fix (landed on master)\n\nOrdon-Unit: wf-d1111111"]);
		git(deptWt.path, ["merge", "--no-edit", "-m", "ordon: sync dept-runtime from master", "master"]);
		// A new unlanded unit arrives after the sync.
		writeFileSync(join(deptWt.path, "direct.ts"), "export const direct = 9;\n");
		git(deptWt.path, ["add", "direct.ts"]);
		git(deptWt.path, ["commit", "-m", "Direct follow-up\n\nOrdon-Unit: wf-d3333333"]);
		const newUnitSha = git(deptWt.path, ["rev-parse", "HEAD"]);

		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(report.ok, report.error).toBe(true);
		expect(report.readyUnits.map((u) => u.unitId)).toEqual(["wf-d3333333"]);
		expect(report.readyUnits[0]?.sha).toBe(newUnitSha);
		expect(report.readyUnits[0]?.cleanOnBase).toBe(true);
		expect(report.readyUnits[0]?.touchedFiles).toEqual(["direct.ts"]);
		expect(report.landedUnits.map((u) => u.unitId)).toEqual(["wf-d1111111"]);
	});

	it("treats a previously landed unit as ready again after the base branch rewinds", () => {
		const { dir, deptWt, initial } = setupRuntimeDepartment();
		writeFileSync(join(deptWt.path, "pool.ts"), "export const pool = 5;\n");
		git(deptWt.path, ["add", "pool.ts"]);
		git(deptWt.path, ["commit", "-m", "Pool scheduler fix\n\nOrdon-Unit: wf-r2222222"]);
		writeFileSync(join(dir, "pool.ts"), "export const pool = 5;\n");
		git(dir, ["add", "pool.ts"]);
		git(dir, ["commit", "-m", "Pool scheduler fix (landed on master)\n\nOrdon-Unit: wf-r2222222"]);

		const landedReport = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(landedReport.readyUnits).toEqual([]);
		expect(landedReport.landedUnits.map((u) => u.unitId)).toEqual(["wf-r2222222"]);

		// Rewinding base makes the landing commit unreachable: the unit must reappear as an undelivered unit.
		git(dir, ["reset", "--hard", initial]);
		const rewoundReport = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(rewoundReport.readyUnits.map((u) => u.unitId)).toEqual(["wf-r2222222"]);
		expect(rewoundReport.readyUnits[0]?.cleanOnBase).toBe(true);
		expect(rewoundReport.landedUnits).toEqual([]);
	});

	it("skips a clean sync and keeps the single unlanded department unit when base has independent progress", () => {
		const { dir, deptWt } = setupRuntimeDepartment();
		writeFileSync(join(deptWt.path, "direct.ts"), "export const direct = 'dept-a';\n");
		git(deptWt.path, ["add", "direct.ts"]);
		git(deptWt.path, ["commit", "-m", "Dept unit A\n\nOrdon-Unit: wf-a0000001"]);
		// Independent base progress on an unrelated file: nothing landed from the department and nothing conflicts.
		writeFileSync(join(dir, "root.ts"), "export const root = true;\n");
		git(dir, ["add", "root.ts"]);
		git(dir, ["commit", "-m", "Root independent progress"]);
		const baseHead = git(dir, ["rev-parse", "HEAD"]);
		git(deptWt.path, ["merge", "--no-edit", "-m", "ordon: sync dept-runtime from master", "master"]);
		const syncSha = git(deptWt.path, ["rev-parse", "HEAD"]);
		// The clean sync tree still carries unit A's change, so it does not equal baseHead's tree (and must not be filtered by that).
		expect(git(deptWt.path, ["rev-parse", `${syncSha}^{tree}`])).not.toBe(git(dir, ["rev-parse", `${baseHead}^{tree}`]));

		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(report.ok, report.error).toBe(true);
		expect(report.readyUnits.map((u) => u.unitId)).toEqual(["wf-a0000001"]);
		expect(report.readyUnits[0]?.touchedFiles).toEqual(["direct.ts"]);
		expect(report.readyUnits[0]?.files).toBe(1);
		expect(report.landedUnits).toEqual([]);
		const allIds = [...report.readyUnits, ...report.landedUnits].map((u) => u.unitId);
		expect(allIds).not.toContain(syncSha.slice(0, 7));
	});

	it("does not misread a pre-fork patch that base added and then reverted as landed evidence", () => {
		const dir = initRepo();
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m_rt", codename: "Mgr", role: "manager", department: "runtime" },
			{ name: "w1", codename: "Ada", role: "worker", department: "runtime" },
		]);
		saveTeam(paths, team);

		// Before the fork point: base adds a patch carrying the same Ordon-Unit trailer and then reverts it (history residue).
		writeFileSync(join(dir, "pool.ts"), "export const pool = 7;\n");
		git(dir, ["add", "pool.ts"]);
		git(dir, ["commit", "-m", "Pool bump (later reverted)\n\nOrdon-Unit: wf-b0000001"]);
		writeFileSync(join(dir, "pool.ts"), "export const pool = 1;\n");
		git(dir, ["add", "pool.ts"]);
		git(dir, ["commit", "-m", "Revert pool bump"]);

		const rt = new OrdonRuntime({
			cwd: dir,
			deliverToBoss: () => true,
			idleCoalesceMs: 0,
			useConfigNotifyCoalesce: false,
		});
		runtimes.push(rt);
		expect(rt.ensureDepartmentWorktree("runtime").ok).toBe(true);
		const deptWt = rt.departmentWorktreeOf("runtime")!;
		// After the fork point the department produces the same patch (same trailer and patch-id as the reverted base commit).
		writeFileSync(join(deptWt.path, "pool.ts"), "export const pool = 7;\n");
		git(deptWt.path, ["add", "pool.ts"]);
		git(deptWt.path, ["commit", "-m", "Pool bump again\n\nOrdon-Unit: wf-b0000001"]);

		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(report.ok, report.error).toBe(true);
		expect(report.readyUnits.map((u) => u.unitId)).toEqual(["wf-b0000001"]);
		expect(report.landedUnits).toEqual([]);
	});

	it("recognizes a --no-ff merged parent-branch Ordon-Unit trailer as landed evidence", () => {
		const { dir, deptWt } = setupRuntimeDepartment();
		// Base merges a parent branch (--no-ff) whose commit carries the Ordon-Unit trailer; its patch differs from the department unit.
		git(dir, ["checkout", "-b", "parent-branch"]);
		writeFileSync(join(dir, "parent-only.ts"), "export const parentOnly = true;\n");
		git(dir, ["add", "parent-only.ts"]);
		git(dir, ["commit", "-m", "Parent branch unit\n\nOrdon-Unit: wf-dddddd1"]);
		git(dir, ["checkout", "master"]);
		writeFileSync(join(dir, "root-gap.ts"), "export const rootGap = 1;\n");
		git(dir, ["add", "root-gap.ts"]);
		git(dir, ["commit", "-m", "Master gap commit"]);
		git(dir, ["merge", "--no-ff", "-m", "Merge parent-branch", "parent-branch"]);
		expect(git(dir, ["rev-list", "--parents", "-n", "1", "HEAD"]).split(/\s+/)).toHaveLength(3);
		// Department branch carries a different patch with the same unit id (no landings recorded).
		writeFileSync(join(deptWt.path, "direct.ts"), "export const direct = 'different patch';\n");
		git(deptWt.path, ["add", "direct.ts"]);
		git(deptWt.path, ["commit", "-m", "Dept unit with same id\n\nOrdon-Unit: wf-dddddd1"]);

		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(report.ok, report.error).toBe(true);
		expect(report.readyUnits).toEqual([]);
		expect(report.landedUnits.map((u) => u.unitId)).toEqual(["wf-dddddd1"]);
	});

	it("does not treat a post-fork base patch that was later removed as landed patch-id evidence", () => {
		const { dir, deptWt } = setupRuntimeDepartment();
		// Department unit adds foo.ts with fixed content (no trailer -> patch-id is the only possible evidence).
		writeFileSync(join(deptWt.path, "foo.ts"), "export const foo = 'shared';\n");
		git(deptWt.path, ["add", "foo.ts"]);
		git(deptWt.path, ["commit", "-m", "Add foo helper"]);
		// After the fork point base adds the identical file and then removes it again (no trailers anywhere).
		writeFileSync(join(dir, "foo.ts"), "export const foo = 'shared';\n");
		git(dir, ["add", "foo.ts"]);
		git(dir, ["commit", "-m", "Add foo helper on base"]);
		git(dir, ["rm", "--quiet", "foo.ts"]);
		git(dir, ["commit", "-m", "Remove foo helper again"]);
		expect(existsSync(join(dir, "foo.ts"))).toBe(false);

		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(report.ok, report.error).toBe(true);
		expect(report.readyUnits).toHaveLength(1);
		expect(report.readyUnits[0]?.touchedFiles).toEqual(["foo.ts"]);
		expect(report.landedUnits).toEqual([]);
	});

	it("keeps an explicit trailer-landed unit landed even after base reverts the landed change", () => {
		const { dir, deptWt } = setupRuntimeDepartment();
		writeFileSync(join(deptWt.path, "landed-file.ts"), "export const landedFile = 'landed-then-reverted';\n");
		git(deptWt.path, ["add", "landed-file.ts"]);
		git(deptWt.path, ["commit", "-m", "Direct unit landed later reverted\n\nOrdon-Unit: wf-e0000001"]);
		writeFileSync(join(dir, "landed-file.ts"), "export const landedFile = 'landed-then-reverted';\n");
		git(dir, ["add", "landed-file.ts"]);
		git(dir, ["commit", "-m", "Direct unit landed\n\nOrdon-Unit: wf-e0000001"]);
		git(dir, ["revert", "--no-edit", "HEAD"]);
		expect(existsSync(join(dir, "landed-file.ts"))).toBe(false);

		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(report.ok, report.error).toBe(true);
		expect(report.readyUnits).toEqual([]);
		expect(report.landedUnits.map((u) => u.unitId)).toEqual(["wf-e0000001"]);
	});

	it("keeps a patch-id-landed unit landed when base renames the landed file, even after a department sync", async () => {
		const { dir, rt, deptWt } = setupRuntimeDepartment();
		const bossTool = createWorktreeTool(() => rt);
		// Department unit D1 adds foo.ts (no trailer: patch-id is the only evidence).
		writeFileSync(join(deptWt.path, "foo.ts"), "export const foo = 'shared';\n");
		git(deptWt.path, ["add", "foo.ts"]);
		git(deptWt.path, ["commit", "-m", "Add foo helper"]);
		const unitSha = git(deptWt.path, ["rev-parse", "HEAD"]);
		const unitId = unitSha.slice(0, 7);
		// Base lands the identical file, then renames it (a move, not a revert).
		writeFileSync(join(dir, "foo.ts"), "export const foo = 'shared';\n");
		git(dir, ["add", "foo.ts"]);
		git(dir, ["commit", "-m", "Add foo helper on base"]);
		git(dir, ["mv", "foo.ts", "bar.ts"]);
		git(dir, ["commit", "-m", "Rename foo to bar"]);
		expect(existsSync(join(dir, "foo.ts"))).toBe(false);
		expect(existsSync(join(dir, "bar.ts"))).toBe(true);
		// The replay applies cleanly onto baseHead and would change its tree, but base only renamed the landed file after the newest forward landing: the missing content is covered by that move, so the unit stays landed (direct missing-vs-moved comparison).
		const baseHead = git(dir, ["rev-parse", "HEAD"]);
		const replay = simulateGitMergeTree(dir, baseHead, unitSha, git(deptWt.path, ["rev-parse", "HEAD~1"]));
		expect(replay.verdict).toBe("clean");
		expect(replay.verdict === "clean" && replay.treeSha !== git(dir, ["rev-parse", `${baseHead}^{tree}`])).toBe(true);

		const beforeSync = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(beforeSync.ok, beforeSync.error).toBe(true);
		expect(beforeSync.readyUnits).toEqual([]);
		expect(beforeSync.landedUnits.map((u) => u.unitId)).toEqual([unitId]);

		// Linear preview does not re-offer it, and selecting its id is refused (no duplicate delivery of foo.ts).
		const preview = await bossTool.execute(
			"tc-renamed-preview",
			{ action: "show", id: deptWt.taskId, integration: true, strategy: "linear" },
			undefined,
			undefined,
			{} as never,
		);
		const previewText = preview.content[0]?.type === "text" ? preview.content[0].text : "";
		expect(previewText).toContain("no unlanded delivery units");
		expect(previewText).not.toContain(unitId);
		const select = await bossTool.execute(
			"tc-renamed-select",
			{ action: "show", id: deptWt.taskId, integration: true, strategy: "linear", units: [unitId] },
			undefined,
			undefined,
			{} as never,
		);
		expect(select.isError).toBe(true);
		const selectText = select.content[0]?.type === "text" ? select.content[0].text : "";
		expect(selectText).toContain("already landed");

		// After the department syncs with base the unit stays landed and the clean sync itself never appears.
		git(deptWt.path, ["merge", "--no-edit", "-m", "ordon: sync dept-runtime from master", "master"]);
		const afterSync = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(afterSync.ok, afterSync.error).toBe(true);
		expect(afterSync.readyUnits).toEqual([]);
		expect(afterSync.landedUnits.map((u) => u.unitId)).toEqual([unitId]);
	});

	it("keeps a patch-id-landed unit landed when base relocates the landed code within the same file", async () => {
		const { dir, rt, deptWt } = setupRuntimeDepartment((repo) => {
			writeFileSync(
				join(repo, "relocate.ts"),
				["export const one = 1;", "export const two = 2;", "export const three = 3;", "export const four = 4;"].join("\n") + "\n",
			);
			git(repo, ["add", "relocate.ts"]);
			git(repo, ["commit", "-m", "Add relocate fixture"]);
		});
		const head = ["export const one = 1;", "export const two = 2;", "export const three = 3;", "export const four = 4;"];
		const withHelperAtBottom = `${[...head, "export function helper() { return 42; }"].join("\n")}\n`;
		// Department unit appends helper() at the bottom of relocate.ts (no trailer).
		writeFileSync(join(deptWt.path, "relocate.ts"), withHelperAtBottom);
		git(deptWt.path, ["add", "relocate.ts"]);
		git(deptWt.path, ["commit", "-m", "Add helper function"]);
		const unitSha = git(deptWt.path, ["rev-parse", "HEAD"]);
		// Base lands the identical patch, then relocates the helper to the top of the same file.
		writeFileSync(join(dir, "relocate.ts"), withHelperAtBottom);
		git(dir, ["add", "relocate.ts"]);
		git(dir, ["commit", "-m", "Add helper function on base"]);
		writeFileSync(join(dir, "relocate.ts"), `${["export function helper() { return 42; }", ...head].join("\n")}\n`);
		git(dir, ["add", "relocate.ts"]);
		git(dir, ["commit", "-m", "Relocate helper to top of file"]);
		const baseHead = git(dir, ["rev-parse", "HEAD"]);
		const replay = simulateGitMergeTree(dir, baseHead, unitSha, git(deptWt.path, ["rev-parse", "HEAD~1"]));
		expect(replay.verdict).toBe("clean");
		expect(replay.verdict === "clean" && replay.treeSha !== git(dir, ["rev-parse", `${baseHead}^{tree}`])).toBe(true);

		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(report.ok, report.error).toBe(true);
		expect(report.readyUnits).toEqual([]);
		expect(report.landedUnits.map((u) => u.unitId)).toEqual([unitSha.slice(0, 7)]);
		const bossTool = createWorktreeTool(() => rt);
		const preview = await bossTool.execute(
			"tc-relocate-preview",
			{ action: "show", id: deptWt.taskId, integration: true, strategy: "linear" },
			undefined,
			undefined,
			{} as never,
		);
		const previewText = preview.content[0]?.type === "text" ? preview.content[0].text : "";
		expect(previewText).toContain("no unlanded delivery units");
		expect(previewText).not.toContain(unitSha.slice(0, 7));
	});

	it("keeps a patch-id-landed unit landed when base moves the landed code to another file", async () => {
		const { dir, rt, deptWt } = setupRuntimeDepartment((repo) => {
			writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
			writeFileSync(join(repo, "b.ts"), "export const b = 2;\n");
			git(repo, ["add", "a.ts", "b.ts"]);
			git(repo, ["commit", "-m", "Add cross-file move fixture"]);
		});
		const helper = "export function movedHelper() { return 'moved'; }";
		// Department unit appends movedHelper to a.ts (no trailer).
		writeFileSync(join(deptWt.path, "a.ts"), `export const a = 1;\n${helper}\n`);
		git(deptWt.path, ["add", "a.ts"]);
		git(deptWt.path, ["commit", "-m", "Add moved helper"]);
		const unitSha = git(deptWt.path, ["rev-parse", "HEAD"]);
		// Base lands the identical patch, then moves the helper from a.ts into b.ts.
		writeFileSync(join(dir, "a.ts"), `export const a = 1;\n${helper}\n`);
		git(dir, ["add", "a.ts"]);
		git(dir, ["commit", "-m", "Add moved helper on base"]);
		writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
		writeFileSync(join(dir, "b.ts"), `export const b = 2;\n${helper}\n`);
		git(dir, ["add", "a.ts", "b.ts"]);
		git(dir, ["commit", "-m", "Move helper from a.ts to b.ts"]);
		const baseHead = git(dir, ["rev-parse", "HEAD"]);
		const replay = simulateGitMergeTree(dir, baseHead, unitSha, git(deptWt.path, ["rev-parse", "HEAD~1"]));
		expect(replay.verdict).toBe("clean");
		expect(replay.verdict === "clean" && replay.treeSha !== git(dir, ["rev-parse", `${baseHead}^{tree}`])).toBe(true);

		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(report.ok, report.error).toBe(true);
		expect(report.readyUnits).toEqual([]);
		expect(report.landedUnits.map((u) => u.unitId)).toEqual([unitSha.slice(0, 7)]);
		const bossTool = createWorktreeTool(() => rt);
		const preview = await bossTool.execute(
			"tc-crossfile-preview",
			{ action: "show", id: deptWt.taskId, integration: true, strategy: "linear" },
			undefined,
			undefined,
			{} as never,
		);
		const previewText = preview.content[0]?.type === "text" ? preview.content[0].text : "";
		expect(previewText).toContain("no unlanded delivery units");
		expect(previewText).not.toContain(unitSha.slice(0, 7));
	});

	it("downgrades a patch-id-landed unit to ready when base really reverted the identical edit", () => {
		const { dir, deptWt } = setupRuntimeDepartment();
		// Department unit edits pool.ts (no trailer).
		writeFileSync(join(deptWt.path, "pool.ts"), "export const pool = 2;\n");
		git(deptWt.path, ["add", "pool.ts"]);
		git(deptWt.path, ["commit", "-m", "Bump pool to 2"]);
		const unitSha = git(deptWt.path, ["rev-parse", "HEAD"]);
		// Base lands the identical edit and then reverts it with a git revert commit (no trailers).
		writeFileSync(join(dir, "pool.ts"), "export const pool = 2;\n");
		git(dir, ["add", "pool.ts"]);
		git(dir, ["commit", "-m", "Bump pool to 2 on base"]);
		git(dir, ["revert", "--no-edit", "HEAD"]);
		expect(readFileSync(join(dir, "pool.ts"), "utf8")).toBe("export const pool = 1;\n");

		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(report.ok, report.error).toBe(true);
		expect(report.readyUnits.map((u) => u.unitId)).toEqual([unitSha.slice(0, 7)]);
		expect(report.readyUnits[0]?.touchedFiles).toEqual(["pool.ts"]);
		// A confident revert (base removed lines cover the replay block) stays a normal clean, auto-replayable unit.
		expect(report.readyUnits[0]?.baseCheckStatus).toBe("clean");
		expect(report.readyUnits[0]?.baseCheckError).toBeUndefined();
		expect(report.landedUnits).toEqual([]);
	});

	it("excludes a clean base-sync merge from the unmerged unit count of a partially landed department branch", async () => {
		const { dir, rt, deptWt } = setupRuntimeDepartment();
		// Unit A (pool.ts) and unit B (params.ts), both carrying Ordon-Unit trailers (dated so landings get distinct SHAs).
		writeFileSync(join(deptWt.path, "pool.ts"), "export const pool = 2;\n");
		git(deptWt.path, ["add", "pool.ts"]);
		gitDated(deptWt.path, "2026-01-01T00:00:01Z", ["commit", "-m", "Pool scheduler fix\n\nOrdon-Unit: wf-a0000001"]);
		const unitASha = git(deptWt.path, ["rev-parse", "HEAD"]);
		writeFileSync(join(deptWt.path, "params.ts"), "export const params = 2;\n");
		git(deptWt.path, ["add", "params.ts"]);
		gitDated(deptWt.path, "2026-01-01T00:00:02Z", ["commit", "-m", "Workflow param fix\n\nOrdon-Unit: wf-b0000002"]);
		const unitBSha = git(deptWt.path, ["rev-parse", "HEAD"]);
		const bossTool = createWorktreeTool(() => rt);

		// Land unit A only (selective linear merge): a landing receipt is recorded while unit B stays unlanded.
		const merged = await bossTool.execute(
			"tc-land-a",
			{ action: "merge", id: deptWt.taskId, strategy: "linear", units: ["wf-a0000001"] },
			undefined,
			undefined,
			{} as never,
		);
		expect(merged.isError).toBe(false);

		// Base advances independently, then the department branch syncs cleanly with base (a real sync merge commit).
		writeFileSync(join(dir, "base.ts"), "export const base = 1;\n");
		git(dir, ["add", "base.ts"]);
		git(dir, ["commit", "-m", "Root base change"]);
		const recBeforeSync = loadWorktreesDetailed(dir).records.find((r) => r.taskId === deptWt.taskId)!;
		expect(recBeforeSync.landings?.length).toBe(1);
		expect(recBeforeSync.landings?.[0]?.sourceCommit, "dept unit commit stays distinct from its landed commit").toBe(unitASha);
		expect(recBeforeSync.landings?.[0]?.targetCommit).not.toBe(unitASha);
		const synced = syncWorktree(recBeforeSync);
		expect(synced.ok, synced.reason ?? "").toBe(true);
		const deptHead = git(deptWt.path, ["rev-parse", "HEAD"]);
		const parents = git(deptWt.path, ["rev-list", "--parents", "-n", "1", deptHead]).split(/\s+/);
		expect(parents, "sync must be a real two-parent merge commit").toHaveLength(3);
		const autoMerge = simulateGitMergeTree(deptWt.path, parents[1]!, parents[2]!);
		expect(autoMerge.verdict).toBe("clean");
		const autoMergeTree = autoMerge.verdict === "clean" ? autoMerge.treeSha : "";
		expect(git(deptWt.path, ["rev-parse", `${deptHead}^{tree}`]), "clean sync tree equals the automatic merge tree").toBe(
			autoMergeTree,
		);

		const recAfterSync = loadWorktreesDetailed(dir).records.find((r) => r.taskId === deptWt.taskId)!;
		const delivery = inspectWorktreeDeliveryState(recAfterSync);
		expect(delivery.state).toBe("partial");
		expect(delivery.unmergedUnitCount, `clean sync must not inflate unmerged units: ${delivery.badge}`).toBe(1);
		expect(delivery.badge).toContain("partial: 1 landed, 1 unmerged");
		expect(delivery.safeToDrop).toBe(false);
		expect(delivery.safeToPrune).toBe(false);
		// dept-unit-inspect agrees: only the genuinely unlanded unit B is ready.
		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: recAfterSync, departmentName: "runtime" });
		expect(report.ok, report.error).toBe(true);
		expect(report.readyUnits.map((u) => u.unitId)).toEqual(["wf-b0000002"]);
		expect(report.landedUnits.map((u) => u.unitId)).toEqual(["wf-a0000001"]);
		expect(git(deptWt.path, ["rev-parse", "--verify", `${unitBSha}^{commit}`])).toBe(unitBSha);
		// Real unlanded content keeps the non-forced drop guard.
		const drop = await rt.settleWorktree(deptWt.taskId, "drop");
		expect(drop.ok).toBe(false);
		expect(drop.message).toContain("partially landed");
	});

	it("keeps a fully landed department branch landed and safe to drop after a clean base sync", async () => {
		const { dir, rt, deptWt } = setupRuntimeDepartment();
		writeFileSync(join(deptWt.path, "pool.ts"), "export const pool = 2;\n");
		git(deptWt.path, ["add", "pool.ts"]);
		gitDated(deptWt.path, "2026-01-01T00:00:01Z", ["commit", "-m", "Pool scheduler fix\n\nOrdon-Unit: wf-a0000001"]);
		writeFileSync(join(deptWt.path, "params.ts"), "export const params = 2;\n");
		git(deptWt.path, ["add", "params.ts"]);
		gitDated(deptWt.path, "2026-01-01T00:00:02Z", ["commit", "-m", "Workflow param fix\n\nOrdon-Unit: wf-b0000002"]);
		// Keep an open child worktree so the full linear merge with keepWorktree records landings without realigning the dept branch.
		const wtChild = createWorktree({
			root: dir,
			taskId: "wf-open-child",
			owner: "w1",
			department: "runtime",
			baseDir: deptWt.path,
			parentTaskId: deptWt.taskId,
		});
		const bossTool = createWorktreeTool(() => rt);
		const merged = await bossTool.execute(
			"tc-land-all",
			{ action: "merge", id: deptWt.taskId, strategy: "linear", keepWorktree: true },
			undefined,
			undefined,
			{} as never,
		);
		expect(merged.isError).toBe(false);
		const recAfterLand = loadWorktreesDetailed(dir).records.find((r) => r.taskId === deptWt.taskId)!;
		expect(recAfterLand.landings?.length).toBe(2);

		// Master advances independently; the still-diverged dept branch syncs cleanly (merge commit absorbing the new base commits).
		writeFileSync(join(dir, "base.ts"), "export const base = 1;\n");
		git(dir, ["add", "base.ts"]);
		git(dir, ["commit", "-m", "Root base change"]);
		const synced = syncWorktree(recAfterLand);
		expect(synced.ok, synced.reason ?? "").toBe(true);
		const deptHead = git(deptWt.path, ["rev-parse", "HEAD"]);
		const parents = git(deptWt.path, ["rev-list", "--parents", "-n", "1", deptHead]).split(/\s+/);
		expect(parents, "sync must be a real two-parent merge commit").toHaveLength(3);
		const autoMerge = simulateGitMergeTree(deptWt.path, parents[1]!, parents[2]!);
		expect(autoMerge.verdict).toBe("clean");
		const autoMergeTree = autoMerge.verdict === "clean" ? autoMerge.treeSha : "";
		expect(git(deptWt.path, ["rev-parse", `${deptHead}^{tree}`])).toBe(autoMergeTree);

		const recAfterSync = loadWorktreesDetailed(dir).records.find((r) => r.taskId === deptWt.taskId)!;
		const delivery = inspectWorktreeDeliveryState(recAfterSync);
		expect(delivery.state, `clean sync must not flip landed to partial: ${delivery.badge}`).toBe("landed");
		expect(delivery.safeToDrop).toBe(true);
		expect(delivery.safeToPrune).toBe(true);
		expect(delivery.badge).toContain("landed");
		expect(delivery.badge).toContain("safe to drop");

		// Non-forced drop succeeds once the child worktree is gone (no false "unmerged commits" refusal).
		expect(removeWorktree(wtChild, { force: true }).ok).toBe(true);
		const drop = await rt.settleWorktree(deptWt.taskId, "drop");
		expect(drop.ok, drop.message).toBe(true);
		expect(rt.worktreeOf(deptWt.taskId)).toBeUndefined();
	});

	it("still counts a conflict-resolving sync merge as an unmerged unit and keeps drop protection", async () => {
		const { dir, rt, deptWt } = setupRuntimeDepartment();
		writeFileSync(join(deptWt.path, "pool.ts"), "export const pool = 2;\n");
		git(deptWt.path, ["add", "pool.ts"]);
		gitDated(deptWt.path, "2026-01-01T00:00:01Z", ["commit", "-m", "Pool scheduler fix\n\nOrdon-Unit: wf-a0000001"]);
		writeFileSync(join(deptWt.path, "params.ts"), "export const params = 'dept';\n");
		git(deptWt.path, ["add", "params.ts"]);
		gitDated(deptWt.path, "2026-01-01T00:00:02Z", ["commit", "-m", "Dept param choice\n\nOrdon-Unit: wf-b0000002"]);
		const bossTool = createWorktreeTool(() => rt);
		const merged = await bossTool.execute(
			"tc-land-a2",
			{ action: "merge", id: deptWt.taskId, strategy: "linear", units: ["wf-a0000001"] },
			undefined,
			undefined,
			{} as never,
		);
		expect(merged.isError).toBe(false);

		// Base edits the same params.ts line differently: syncing master into the dept branch conflicts.
		writeFileSync(join(dir, "params.ts"), "export const params = 'base';\n");
		git(dir, ["add", "params.ts"]);
		git(dir, ["commit", "-m", "Root param choice"]);
		const recBeforeSync = loadWorktreesDetailed(dir).records.find((r) => r.taskId === deptWt.taskId)!;
		expect(recBeforeSync.landings?.length).toBe(1);
		const synced = syncWorktree(recBeforeSync);
		expect(synced.ok).toBe(false);
		expect(synced.conflicting ?? []).toContain("params.ts");
		// Resolve the kept conflict and commit the merge: its tree differs from the automatic merge tree.
		writeFileSync(join(deptWt.path, "params.ts"), "export const params = 'dept+base resolved';\n");
		git(deptWt.path, ["add", "params.ts"]);
		git(deptWt.path, ["commit", "--no-edit"]);
		const deptHead = git(deptWt.path, ["rev-parse", "HEAD"]);
		const parents = git(deptWt.path, ["rev-list", "--parents", "-n", "1", deptHead]).split(/\s+/);
		expect(parents).toHaveLength(3);
		const autoMerge = simulateGitMergeTree(deptWt.path, parents[1]!, parents[2]!);
		expect(autoMerge.verdict).not.toBe("unknown");
		const autoMergeTree = autoMerge.verdict === "unknown" ? "" : autoMerge.treeSha;
		expect(git(deptWt.path, ["rev-parse", `${deptHead}^{tree}`])).not.toBe(autoMergeTree);

		const recAfterSync = loadWorktreesDetailed(dir).records.find((r) => r.taskId === deptWt.taskId)!;
		const delivery = inspectWorktreeDeliveryState(recAfterSync);
		expect(delivery.state).toBe("partial");
		expect(delivery.unmergedUnitCount, `conflict-resolving sync must stay counted: ${delivery.badge}`).toBe(2);
		expect(delivery.badge).toContain("partial: 1 landed, 2 unmerged");
		expect(delivery.safeToDrop).toBe(false);
		const drop = await rt.settleWorktree(deptWt.taskId, "drop");
		expect(drop.ok).toBe(false);
		expect(drop.message).toContain("partially landed");
	});

	it("keeps a patch-id-only unit landed when base re-added the identical patch after a removal and then renamed it", async () => {
		const { dir, rt, deptWt } = setupRuntimeDepartment();
		const bossTool = createWorktreeTool(() => rt);
		// Department unit adds foo.ts with no trailer (patch-id is the only evidence).
		writeFileSync(join(deptWt.path, "foo.ts"), "export const foo = 'shared';\n");
		git(deptWt.path, ["add", "foo.ts"]);
		git(deptWt.path, ["commit", "-m", "Add foo helper"]);
		const unitSha = git(deptWt.path, ["rev-parse", "HEAD"]);
		const unitId = unitSha.slice(0, 7);
		// After the fork: base adds foo.ts, removes it, adds the identical file again, then renames it (the newest forward add wins over the older removal, and the rename only moves the landed content).
		writeFileSync(join(dir, "foo.ts"), "export const foo = 'shared';\n");
		git(dir, ["add", "foo.ts"]);
		git(dir, ["commit", "-m", "Add foo helper on base"]);
		git(dir, ["rm", "--quiet", "foo.ts"]);
		git(dir, ["commit", "-m", "Remove foo helper"]);
		writeFileSync(join(dir, "foo.ts"), "export const foo = 'shared';\n");
		git(dir, ["add", "foo.ts"]);
		git(dir, ["commit", "-m", "Add foo helper again"]);
		git(dir, ["mv", "foo.ts", "bar.ts"]);
		git(dir, ["commit", "-m", "Rename foo to bar"]);
		expect(existsSync(join(dir, "foo.ts"))).toBe(false);
		expect(existsSync(join(dir, "bar.ts"))).toBe(true);
		const baseHead = git(dir, ["rev-parse", "HEAD"]);
		const replay = simulateGitMergeTree(dir, baseHead, unitSha, git(deptWt.path, ["rev-parse", "HEAD~1"]));
		expect(replay.verdict).toBe("clean");
		expect(replay.verdict === "clean" && replay.treeSha !== git(dir, ["rev-parse", `${baseHead}^{tree}`])).toBe(true);

		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(report.ok, report.error).toBe(true);
		expect(report.readyUnits).toEqual([]);
		expect(report.landedUnits.map((u) => u.unitId)).toEqual([unitId]);
		// Linear preview does not list it and selecting the unit is refused (the old foo.ts path is not re-delivered).
		const preview = await bossTool.execute(
			"tc-readd-mv-preview",
			{ action: "show", id: deptWt.taskId, integration: true, strategy: "linear" },
			undefined,
			undefined,
			{} as never,
		);
		const previewText = preview.content[0]?.type === "text" ? preview.content[0].text : "";
		expect(previewText).toContain("no unlanded delivery units");
		expect(previewText).not.toContain(unitId);
		const select = await bossTool.execute(
			"tc-readd-mv-select",
			{ action: "show", id: deptWt.taskId, integration: true, strategy: "linear", units: [unitId] },
			undefined,
			undefined,
			{} as never,
		);
		expect(select.isError).toBe(true);
		const selectText = select.content[0]?.type === "text" ? select.content[0].text : "";
		expect(selectText).toContain("already landed");

		// A clean department sync keeps it landed and never surfaces the sync commit.
		git(deptWt.path, ["merge", "--no-edit", "-m", "ordon: sync dept-runtime from master", "master"]);
		const afterSync = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(afterSync.ok, afterSync.error).toBe(true);
		expect(afterSync.readyUnits).toEqual([]);
		expect(afterSync.landedUnits.map((u) => u.unitId)).toEqual([unitId]);
	});

	it("keeps a patch-id-only unit landed when base re-added the identical patch after a removal", () => {
		const { dir, deptWt } = setupRuntimeDepartment();
		writeFileSync(join(deptWt.path, "foo.ts"), "export const foo = 'shared';\n");
		git(deptWt.path, ["add", "foo.ts"]);
		git(deptWt.path, ["commit", "-m", "Add foo helper"]);
		const unitSha = git(deptWt.path, ["rev-parse", "HEAD"]);
		writeFileSync(join(dir, "foo.ts"), "export const foo = 'shared';\n");
		git(dir, ["add", "foo.ts"]);
		git(dir, ["commit", "-m", "Add foo helper on base"]);
		git(dir, ["rm", "--quiet", "foo.ts"]);
		git(dir, ["commit", "-m", "Remove foo helper"]);
		writeFileSync(join(dir, "foo.ts"), "export const foo = 'shared';\n");
		git(dir, ["add", "foo.ts"]);
		git(dir, ["commit", "-m", "Add foo helper again"]);
		expect(existsSync(join(dir, "foo.ts"))).toBe(true);

		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(report.ok, report.error).toBe(true);
		expect(report.readyUnits).toEqual([]);
		expect(report.landedUnits.map((u) => u.unitId)).toEqual([unitSha.slice(0, 7)]);
	});

	it("counts a parentless (orphan) first-parent commit as an unmerged delivery unit", () => {
		const dir = initRepo();
		const baseCommit = git(dir, ["rev-parse", "HEAD"]);
		const wt = createWorktree({ root: dir, taskId: "t-orphan", owner: "w1" });
		// Build a parentless commit on an orphan branch checked out in the record's worktree.
		git(wt.path, ["checkout", "--orphan", "ordon/orphan"]);
		writeFileSync(join(wt.path, "orphan.ts"), "export const orphan = true;\n");
		git(wt.path, ["add", "orphan.ts"]);
		git(wt.path, ["commit", "-m", "Orphan root commit"]);
		const orphanSha = git(wt.path, ["rev-parse", "HEAD"]);
		expect(git(wt.path, ["rev-list", "--parents", "-n", "1", orphanSha]).split(/\s+/)).toHaveLength(1);

		const delivery = inspectWorktreeDeliveryState({
			taskId: "t-orphan",
			root: dir,
			path: wt.path,
			branch: "ordon/orphan",
			base: "master",
			baseCommit,
			createdAt: Date.now(),
			landings: [
				{
					unitId: "t-orphan",
					sourceCommit: orphanSha,
					targetBranch: "master",
					targetCommit: baseCommit,
					strategy: "linear",
					scope: "unit",
					at: Date.now(),
				},
			],
		});
		expect(delivery.validLandings).toHaveLength(1);
		// The parentless commit is counted as a delivery unit (and covered by its verified landing receipt), so the branch is landed.
		expect(delivery.state, delivery.badge).toBe("landed");
		expect(delivery.safeToDrop).toBe(true);
	});

	it("downgrades a patch-id-only multi-file unit to ready when base reverts only one of its files", async () => {
		const { dir, rt, deptWt } = setupRuntimeDepartment();
		const bossTool = createWorktreeTool(() => rt);
		// Unit edits pool.ts and params.ts (no trailer: patch-id is the only evidence).
		writeFileSync(join(deptWt.path, "pool.ts"), "export const pool = 2;\n");
		writeFileSync(join(deptWt.path, "params.ts"), "export const params = 2;\n");
		git(deptWt.path, ["add", "pool.ts", "params.ts"]);
		git(deptWt.path, ["commit", "-m", "Bump pool and params"]);
		const unitSha = git(deptWt.path, ["rev-parse", "HEAD"]);
		const unitId = unitSha.slice(0, 7);
		// Base lands the identical patch, then reverts only pool.ts (params.ts stays landed).
		writeFileSync(join(dir, "pool.ts"), "export const pool = 2;\n");
		writeFileSync(join(dir, "params.ts"), "export const params = 2;\n");
		git(dir, ["add", "pool.ts", "params.ts"]);
		git(dir, ["commit", "-m", "Bump pool and params on base"]);
		writeFileSync(join(dir, "pool.ts"), "export const pool = 1;\n");
		git(dir, ["add", "pool.ts"]);
		git(dir, ["commit", "-m", "Revert only the pool bump"]);
		expect(readFileSync(join(dir, "pool.ts"), "utf8")).toBe("export const pool = 1;\n");
		expect(readFileSync(join(dir, "params.ts"), "utf8")).toBe("export const params = 2;\n");

		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(report.ok, report.error).toBe(true);
		expect(report.readyUnits.map((u) => u.unitId)).toEqual([unitId]);
		expect(report.landedUnits).toEqual([]);
		// Linear preview lists it, selecting it is CLEAN, and the linear merge really lands it.
		const preview = await bossTool.execute(
			"tc-partial-preview",
			{ action: "show", id: deptWt.taskId, integration: true, strategy: "linear" },
			undefined,
			undefined,
			{} as never,
		);
		const previewText = preview.content[0]?.type === "text" ? preview.content[0].text : "";
		expect(previewText).toContain(unitId);
		const selected = await bossTool.execute(
			"tc-partial-selected",
			{ action: "show", id: deptWt.taskId, integration: true, strategy: "linear", units: [unitId] },
			undefined,
			undefined,
			{} as never,
		);
		const selectedText = selected.content[0]?.type === "text" ? selected.content[0].text : "";
		expect(selectedText).toContain("Result: CLEAN");
		const merged = await bossTool.execute(
			"tc-partial-merge",
			{ action: "merge", id: deptWt.taskId, strategy: "linear", units: [unitId], keepWorktree: true },
			undefined,
			undefined,
			{} as never,
		);
		const mergeText = merged.content[0]?.type === "text" ? merged.content[0].text : "";
		expect(merged.isError, mergeText).toBe(false);
		expect(readFileSync(join(dir, "pool.ts"), "utf8")).toBe("export const pool = 2;\n");
		expect(readFileSync(join(dir, "params.ts"), "utf8")).toBe("export const params = 2;\n");
	});

	it("downgrades a patch-id-only unit to ready when the base revert commit also edits another file", () => {
		const { dir, deptWt } = setupRuntimeDepartment();
		writeFileSync(join(deptWt.path, "pool.ts"), "export const pool = 2;\n");
		git(deptWt.path, ["add", "pool.ts"]);
		git(deptWt.path, ["commit", "-m", "Bump pool"]);
		const unitSha = git(deptWt.path, ["rev-parse", "HEAD"]);
		// Base lands the identical edit, then a single commit reverts pool.ts AND edits params.ts.
		writeFileSync(join(dir, "pool.ts"), "export const pool = 2;\n");
		git(dir, ["add", "pool.ts"]);
		git(dir, ["commit", "-m", "Bump pool on base"]);
		writeFileSync(join(dir, "pool.ts"), "export const pool = 1;\n");
		writeFileSync(join(dir, "params.ts"), "export const params = 'side edit';\n");
		git(dir, ["add", "pool.ts", "params.ts"]);
		git(dir, ["commit", "-m", "Revert pool bump and tweak params"]);

		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(report.ok, report.error).toBe(true);
		expect(report.readyUnits.map((u) => u.unitId)).toEqual([unitSha.slice(0, 7)]);
		expect(report.landedUnits).toEqual([]);
	});

	it("downgrades a patch-id-only new-file unit to ready when base deletes it in a commit that also edits params.ts", () => {
		const { dir, deptWt } = setupRuntimeDepartment();
		writeFileSync(join(deptWt.path, "foo.ts"), "export const foo = 'shared';\n");
		git(deptWt.path, ["add", "foo.ts"]);
		git(deptWt.path, ["commit", "-m", "Add foo helper"]);
		const unitSha = git(deptWt.path, ["rev-parse", "HEAD"]);
		writeFileSync(join(dir, "foo.ts"), "export const foo = 'shared';\n");
		git(dir, ["add", "foo.ts"]);
		git(dir, ["commit", "-m", "Add foo helper on base"]);
		rmSync(join(dir, "foo.ts"), { force: true });
		writeFileSync(join(dir, "params.ts"), "export const params = 'side edit';\n");
		git(dir, ["add", "--", "foo.ts", "params.ts"]);
		git(dir, ["commit", "-m", "Remove foo and tweak params"]);
		expect(existsSync(join(dir, "foo.ts"))).toBe(false);

		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(report.ok, report.error).toBe(true);
		expect(report.readyUnits.map((u) => u.unitId)).toEqual([unitSha.slice(0, 7)]);
		expect(report.landedUnits).toEqual([]);
	});

	it("keeps a patch-id-only unit landed when base renames the landed file with a slight edit", () => {
		const { dir, deptWt } = setupRuntimeDepartment();
		const lines = Array.from({ length: 12 }, (_, i) => `export const v${i} = ${i};`);
		writeFileSync(join(deptWt.path, "foo.ts"), `${lines.join("\n")}\n`);
		git(deptWt.path, ["add", "foo.ts"]);
		git(deptWt.path, ["commit", "-m", "Add foo module"]);
		const unitSha = git(deptWt.path, ["rev-parse", "HEAD"]);
		writeFileSync(join(dir, "foo.ts"), `${lines.join("\n")}\n`);
		git(dir, ["add", "foo.ts"]);
		git(dir, ["commit", "-m", "Add foo module on base"]);
		// Rename with a one-line edit (git -M still detects the rename).
		git(dir, ["mv", "foo.ts", "bar.ts"]);
		const edited = [...lines];
		edited[5] = "export const v5 = 99;";
		writeFileSync(join(dir, "bar.ts"), `${edited.join("\n")}\n`);
		git(dir, ["add", "bar.ts"]);
		git(dir, ["commit", "-m", "Rename foo to bar with a tweak"]);
		expect(existsSync(join(dir, "foo.ts"))).toBe(false);
		expect(existsSync(join(dir, "bar.ts"))).toBe(true);

		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(report.ok, report.error).toBe(true);
		expect(report.readyUnits).toEqual([]);
		expect(report.landedUnits.map((u) => u.unitId)).toEqual([unitSha.slice(0, 7)]);
	});

	it("keeps a patch-id-only binary file unit landed when base moves it and downgrades it to ready when base deletes it", () => {
		// 1) Binary file moved on base -> still landed.
		const movedSetup = setupRuntimeDepartment();
		const bytes = Buffer.from([0, 1, 2, 3, 250, 251, 252, 253]);
		writeFileSync(join(movedSetup.deptWt.path, "data.bin"), bytes);
		git(movedSetup.deptWt.path, ["add", "data.bin"]);
		git(movedSetup.deptWt.path, ["commit", "-m", "Add binary data"]);
		const movedUnitSha = git(movedSetup.deptWt.path, ["rev-parse", "HEAD"]);
		writeFileSync(join(movedSetup.dir, "data.bin"), bytes);
		git(movedSetup.dir, ["add", "data.bin"]);
		git(movedSetup.dir, ["commit", "-m", "Add binary data on base"]);
		git(movedSetup.dir, ["mv", "data.bin", "moved.bin"]);
		git(movedSetup.dir, ["commit", "-m", "Move binary data"]);
		expect(existsSync(join(movedSetup.dir, "data.bin"))).toBe(false);
		const movedReport = inspectDepartmentDeliveryUnits({
			targetDir: movedSetup.dir,
			deptRecord: movedSetup.deptWt,
			departmentName: "runtime",
		});
		expect(movedReport.ok, movedReport.error).toBe(true);
		expect(movedReport.readyUnits).toEqual([]);
		expect(movedReport.landedUnits.map((u) => u.unitId)).toEqual([movedUnitSha.slice(0, 7)]);

		// 2) Binary file deleted (reverted) on base -> ready again.
		const deletedSetup = setupRuntimeDepartment();
		writeFileSync(join(deletedSetup.deptWt.path, "data.bin"), bytes);
		git(deletedSetup.deptWt.path, ["add", "data.bin"]);
		git(deletedSetup.deptWt.path, ["commit", "-m", "Add binary data"]);
		const deletedUnitSha = git(deletedSetup.deptWt.path, ["rev-parse", "HEAD"]);
		writeFileSync(join(deletedSetup.dir, "data.bin"), bytes);
		git(deletedSetup.dir, ["add", "data.bin"]);
		git(deletedSetup.dir, ["commit", "-m", "Add binary data on base"]);
		git(deletedSetup.dir, ["rm", "--quiet", "data.bin"]);
		git(deletedSetup.dir, ["commit", "-m", "Remove binary data"]);
		expect(existsSync(join(deletedSetup.dir, "data.bin"))).toBe(false);
		const deletedReport = inspectDepartmentDeliveryUnits({
			targetDir: deletedSetup.dir,
			deptRecord: deletedSetup.deptWt,
			departmentName: "runtime",
		});
		expect(deletedReport.ok, deletedReport.error).toBe(true);
		expect(deletedReport.readyUnits.map((u) => u.unitId)).toEqual([deletedUnitSha.slice(0, 7)]);
		expect(deletedReport.landedUnits).toEqual([]);
	});

	it("keeps a landed patch-id-only pure mode change and downgrades it to ready when base reverts the mode", () => {
		const { dir, deptWt } = setupRuntimeDepartment();
		chmodSync(join(deptWt.path, "direct.ts"), 0o755);
		git(deptWt.path, ["add", "direct.ts"]);
		git(deptWt.path, ["commit", "-m", "Make direct executable"]);
		const unitSha = git(deptWt.path, ["rev-parse", "HEAD"]);
		const unitId = unitSha.slice(0, 7);
		chmodSync(join(dir, "direct.ts"), 0o755);
		git(dir, ["add", "direct.ts"]);
		git(dir, ["commit", "-m", "Make direct executable on base"]);
		const landedReport = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(landedReport.ok, landedReport.error).toBe(true);
		expect(landedReport.readyUnits).toEqual([]);
		expect(landedReport.landedUnits.map((u) => u.unitId)).toEqual([unitId]);

		// Base reverts the executable bit (pure mode change back).
		chmodSync(join(dir, "direct.ts"), 0o644);
		git(dir, ["add", "direct.ts"]);
		git(dir, ["commit", "-m", "Restore direct mode"]);
		const revertedReport = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(revertedReport.ok, revertedReport.error).toBe(true);
		expect(revertedReport.readyUnits.map((u) => u.unitId)).toEqual([unitId]);
		expect(revertedReport.landedUnits).toEqual([]);
	});

	it("does not treat an unrelated rename containing the same helper lines as moved evidence for a reverted unit", () => {
		const { dir, deptWt } = setupRuntimeDepartment((repo) => {
			writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
			writeFileSync(join(repo, "x.ts"), "export const x = 1;\nexport function helper() { return 42; }\n");
			git(repo, ["add", "a.ts", "x.ts"]);
			git(repo, ["commit", "-m", "Add rename false-positive fixture"]);
		});
		const helper = "export function helper() { return 42; }";
		// Department unit appends helper() to a.ts (no trailer).
		writeFileSync(join(deptWt.path, "a.ts"), `export const a = 1;\n${helper}\n`);
		git(deptWt.path, ["add", "a.ts"]);
		git(deptWt.path, ["commit", "-m", "Add helper to a.ts"]);
		const unitSha = git(deptWt.path, ["rev-parse", "HEAD"]);
		// Base lands the identical edit, then reverts a.ts while renaming the unrelated x.ts (which already had the same helper line).
		writeFileSync(join(dir, "a.ts"), `export const a = 1;\n${helper}\n`);
		git(dir, ["add", "a.ts"]);
		git(dir, ["commit", "-m", "Add helper to a.ts on base"]);
		writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
		git(dir, ["mv", "x.ts", "y.ts"]);
		git(dir, ["add", "a.ts"]);
		git(dir, ["commit", "-m", "Revert helper and rename unrelated x.ts"]);
		expect(readFileSync(join(dir, "a.ts"), "utf8")).toBe("export const a = 1;\n");
		expect(existsSync(join(dir, "x.ts"))).toBe(false);
		expect(existsSync(join(dir, "y.ts"))).toBe(true);

		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(report.ok, report.error).toBe(true);
		expect(report.readyUnits.map((u) => u.unitId)).toEqual([unitSha.slice(0, 7)]);
		expect(report.landedUnits).toEqual([]);
	});

	it("keeps a genuinely renamed unit landed while another unit's revert stays ready without duplicate delivery", async () => {
		const { dir, rt, deptWt } = setupRuntimeDepartment();
		const bossTool = createWorktreeTool(() => rt);
		const lines = Array.from({ length: 12 }, (_, i) => `export const v${i} = ${i};`);
		// Unit A adds foo.ts (no trailer).
		writeFileSync(join(deptWt.path, "foo.ts"), `${lines.join("\n")}\n`);
		git(deptWt.path, ["add", "foo.ts"]);
		git(deptWt.path, ["commit", "-m", "Add foo module"]);
		const unitASha = git(deptWt.path, ["rev-parse", "HEAD"]);
		const unitAId = unitASha.slice(0, 7);
		// Unit B edit pool.ts (no trailer).
		writeFileSync(join(deptWt.path, "pool.ts"), "export const pool = 2;\n");
		git(deptWt.path, ["add", "pool.ts"]);
		git(deptWt.path, ["commit", "-m", "Bump pool to 2"]);
		const unitBSha = git(deptWt.path, ["rev-parse", "HEAD"]);
		const unitBId = unitBSha.slice(0, 7);
		// Base lands both units as separate commits, renames foo.ts -> bar.ts with a slight edit, and reverts the pool bump.
		writeFileSync(join(dir, "foo.ts"), `${lines.join("\n")}\n`);
		git(dir, ["add", "foo.ts"]);
		git(dir, ["commit", "-m", "Add foo module on base"]);
		writeFileSync(join(dir, "pool.ts"), "export const pool = 2;\n");
		git(dir, ["add", "pool.ts"]);
		git(dir, ["commit", "-m", "Bump pool to 2 on base"]);
		git(dir, ["mv", "foo.ts", "bar.ts"]);
		const edited = [...lines];
		edited[5] = "export const v5 = 99;";
		writeFileSync(join(dir, "bar.ts"), `${edited.join("\n")}\n`);
		git(dir, ["add", "bar.ts"]);
		git(dir, ["commit", "-m", "Rename foo to bar with a tweak"]);
		writeFileSync(join(dir, "pool.ts"), "export const pool = 1;\n");
		git(dir, ["add", "pool.ts"]);
		git(dir, ["commit", "-m", "Revert the pool bump"]);
		expect(existsSync(join(dir, "foo.ts"))).toBe(false);
		expect(existsSync(join(dir, "bar.ts"))).toBe(true);

		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(report.ok, report.error).toBe(true);
		expect(report.readyUnits.map((u) => u.unitId)).toEqual([unitBId]);
		expect(report.landedUnits.map((u) => u.unitId)).toEqual([unitAId]);

		// Linear preview lists only unit B; selecting renamed unit A is refused (no duplicate foo.ts delivery).
		const preview = await bossTool.execute(
			"tc-rename-partial-preview",
			{ action: "show", id: deptWt.taskId, integration: true, strategy: "linear" },
			undefined,
			undefined,
			{} as never,
		);
		const previewText = preview.content[0]?.type === "text" ? preview.content[0].text : "";
		expect(previewText).toContain(unitBId);
		expect(previewText).not.toContain(unitAId);
		const selectA = await bossTool.execute(
			"tc-rename-partial-select-a",
			{ action: "show", id: deptWt.taskId, integration: true, strategy: "linear", units: [unitAId] },
			undefined,
			undefined,
			{} as never,
		);
		expect(selectA.isError).toBe(true);
		const selectAText = selectA.content[0]?.type === "text" ? selectA.content[0].text : "";
		expect(selectAText).toContain("already landed");
		const selectB = await bossTool.execute(
			"tc-rename-partial-select-b",
			{ action: "show", id: deptWt.taskId, integration: true, strategy: "linear", units: [unitBId] },
			undefined,
			undefined,
			{} as never,
		);
		const selectBText = selectB.content[0]?.type === "text" ? selectB.content[0].text : "";
		expect(selectBText).toContain("Result: CLEAN");
	});

	it("marks a mixed renamed-plus-reverted multi-file unit unknown and blocks automatic linear replay", async () => {
		const { dir, rt, deptWt } = setupRuntimeDepartment();
		const bossTool = createWorktreeTool(() => rt);
		const lines = Array.from({ length: 12 }, (_, i) => `export const m${i} = ${i};`);
		// Single unit adds foo.ts and bumps pool.ts (no trailer).
		writeFileSync(join(deptWt.path, "foo.ts"), `${lines.join("\n")}\n`);
		writeFileSync(join(deptWt.path, "pool.ts"), "export const pool = 2;\n");
		git(deptWt.path, ["add", "foo.ts", "pool.ts"]);
		git(deptWt.path, ["commit", "-m", "Add foo module and bump pool"]);
		const unitSha = git(deptWt.path, ["rev-parse", "HEAD"]);
		const unitId = unitSha.slice(0, 7);
		// Base lands the identical combined patch, renames foo.ts -> bar.ts, and reverts only the pool bump.
		writeFileSync(join(dir, "foo.ts"), `${lines.join("\n")}\n`);
		writeFileSync(join(dir, "pool.ts"), "export const pool = 2;\n");
		git(dir, ["add", "foo.ts", "pool.ts"]);
		git(dir, ["commit", "-m", "Add foo module and bump pool on base"]);
		git(dir, ["mv", "foo.ts", "bar.ts"]);
		git(dir, ["commit", "-m", "Rename foo to bar"]);
		writeFileSync(join(dir, "pool.ts"), "export const pool = 1;\n");
		git(dir, ["add", "pool.ts"]);
		git(dir, ["commit", "-m", "Revert the pool bump only"]);
		expect(existsSync(join(dir, "foo.ts"))).toBe(false);
		expect(readFileSync(join(dir, "pool.ts"), "utf8")).toBe("export const pool = 1;\n");
		const baseHeadBefore = git(dir, ["rev-parse", "HEAD"]);

		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(report.ok, report.error).toBe(true);
		// Mixed (renamed foo.ts explained as moved + reverted pool.ts still missing): stays a ready unit but blocked as unknown.
		expect(report.readyUnits.map((u) => u.unitId)).toEqual([unitId]);
		expect(report.landedUnits).toEqual([]);
		expect(report.readyUnits[0]?.baseCheckStatus).toBe("unknown");
		expect(report.readyUnits[0]?.baseCheckError ?? "").toContain("partially moved");
		expect(report.readyUnits[0]?.cleanOnBase).toBe(false);
		expect(report.unknownUnits).toEqual([unitId]);

		// Linear preview must not treat it as a clean auto-replayable unit.
		const preview = await bossTool.execute(
			"tc-mixed-preview",
			{ action: "show", id: deptWt.taskId, integration: true, strategy: "linear" },
			undefined,
			undefined,
			{} as never,
		);
		const previewText = preview.content[0]?.type === "text" ? preview.content[0].text : "";
		expect(previewText).toContain("Result: UNKNOWN");
		expect(previewText).not.toContain("Result: CLEAN");
		expect(previewText).toContain("cannot be auto-replayed");

		// Selecting it explicitly is refused too.
		const select = await bossTool.execute(
			"tc-mixed-select",
			{ action: "show", id: deptWt.taskId, integration: true, strategy: "linear", units: [unitId] },
			undefined,
			undefined,
			{} as never,
		);
		const selectText = select.content[0]?.type === "text" ? select.content[0].text : "";
		expect(select.isError).toBe(true);
		expect(selectText).toContain("cannot be auto-replayed");
		expect(selectText).toContain("Result: UNKNOWN");

		// Automatic linear merge is refused without touching the target branch (no duplicate delivery of A).
		const mergeAll = await bossTool.execute(
			"tc-mixed-merge-all",
			{ action: "merge", id: deptWt.taskId, strategy: "linear", keepWorktree: true },
			undefined,
			undefined,
			{} as never,
		);
		const mergeAllText = mergeAll.content[0]?.type === "text" ? mergeAll.content[0].text : "";
		expect(mergeAll.isError).toBe(true);
		expect(mergeAllText).toContain("cannot be auto-replayed");
		const mergeExplicit = await bossTool.execute(
			"tc-mixed-merge-explicit",
			{ action: "merge", id: deptWt.taskId, strategy: "linear", units: [unitId], keepWorktree: true },
			undefined,
			undefined,
			{} as never,
		);
		expect(mergeExplicit.isError).toBe(true);
		expect(git(dir, ["rev-parse", "HEAD"])).toBe(baseHeadBefore);
		expect(existsSync(join(dir, "foo.ts"))).toBe(false);
		expect(readFileSync(join(dir, "pool.ts"), "utf8")).toBe("export const pool = 1;\n");
	});

	it("keeps a landed Chinese block landed when base splits it across hunks of another file", () => {
		const chineseLines = ["\u5bfc\u51fa\u5e38\u91cf\u7532 = 1;", "\u5bfc\u51fa\u5e38\u91cf\u4e59 = 2;", "\u5bfc\u51fa\u5e38\u91cf\u4e19 = 3;", "\u5bfc\u51fa\u5e38\u91cf\u4e01 = 4;"];
		const bLines = Array.from({ length: 8 }, (_, i) => `export const b${i + 1} = ${i + 1};`);
		const { dir, deptWt } = setupRuntimeDepartment((repo) => {
			writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
			writeFileSync(join(repo, "b.ts"), `${bLines.join("\n")}\n`);
			git(repo, ["add", "a.ts", "b.ts"]);
			git(repo, ["commit", "-m", "Add split-hunk fixture"]);
		});
		// Unit appends 4 contiguous Chinese lines to a.ts (no trailer).
		writeFileSync(join(deptWt.path, "a.ts"), `export const a = 1;\n${chineseLines.join("\n")}\n`);
		git(deptWt.path, ["add", "a.ts"]);
		git(deptWt.path, ["commit", "-m", "Append Chinese block"]);
		const unitSha = git(deptWt.path, ["rev-parse", "HEAD"]);
		// Base lands the identical block, then moves the 4 lines into b.ts at 4 separate positions (4 hunks) and removes them from a.ts.
		writeFileSync(join(dir, "a.ts"), `export const a = 1;\n${chineseLines.join("\n")}\n`);
		git(dir, ["add", "a.ts"]);
		git(dir, ["commit", "-m", "Append Chinese block on base"]);
		writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
		const dispersed = [
			bLines[0]!,
			bLines[1]!,
			chineseLines[0]!,
			bLines[2]!,
			bLines[3]!,
			chineseLines[1]!,
			bLines[4]!,
			bLines[5]!,
			chineseLines[2]!,
			bLines[6]!,
			bLines[7]!,
			chineseLines[3]!,
		];
		writeFileSync(join(dir, "b.ts"), `${dispersed.join("\n")}\n`);
		git(dir, ["add", "a.ts", "b.ts"]);
		git(dir, ["commit", "-m", "Disperse Chinese lines into b.ts hunks"]);

		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(report.ok, report.error).toBe(true);
		expect(report.readyUnits).toEqual([]);
		expect(report.landedUnits.map((u) => u.unitId)).toEqual([unitSha.slice(0, 7)]);
	});

	it("keeps a unit ready when base reverts a.ts while b.ts already had the same lines and only edits other lines", () => {
		const chineseLines = ["\u5bfc\u51fa\u5e38\u91cf\u7532 = 1;", "\u5bfc\u51fa\u5e38\u91cf\u4e59 = 2;", "\u5bfc\u51fa\u5e38\u91cf\u4e19 = 3;", "\u5bfc\u51fa\u5e38\u91cf\u4e01 = 4;"];
		const { dir, deptWt } = setupRuntimeDepartment((repo) => {
			writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
			writeFileSync(
				join(repo, "b.ts"),
				["export const b1 = 1;", ...chineseLines, "export const b2 = 2;", "export const b3 = 3;"].join("\n") + "\n",
			);
			git(repo, ["add", "a.ts", "b.ts"]);
			git(repo, ["commit", "-m", "Add revert fixture with pre-existing lines"]);
		});
		// Unit appends the same 4 Chinese lines to a.ts (no trailer).
		writeFileSync(join(deptWt.path, "a.ts"), `export const a = 1;\n${chineseLines.join("\n")}\n`);
		git(deptWt.path, ["add", "a.ts"]);
		git(deptWt.path, ["commit", "-m", "Append Chinese block"]);
		const unitSha = git(deptWt.path, ["rev-parse", "HEAD"]);
		// Base lands the identical block, then reverts a.ts while only editing OTHER lines in b.ts.
		writeFileSync(join(dir, "a.ts"), `export const a = 1;\n${chineseLines.join("\n")}\n`);
		git(dir, ["add", "a.ts"]);
		git(dir, ["commit", "-m", "Append Chinese block on base"]);
		writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
		writeFileSync(
			join(dir, "b.ts"),
			["export const b1 = 10;", ...chineseLines, "export const b2 = 20;", "export const b3 = 30;"].join("\n") + "\n",
		);
		git(dir, ["add", "a.ts", "b.ts"]);
		git(dir, ["commit", "-m", "Revert a.ts block and edit other b.ts lines"]);

		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(report.ok, report.error).toBe(true);
		expect(report.readyUnits.map((u) => u.unitId)).toEqual([unitSha.slice(0, 7)]);
		expect(report.landedUnits).toEqual([]);
	});

	it("parses weird quoted/tab paths under core.noPrefix via NUL-separated raw output", () => {
		const weirdName = 'we ird\tq"uote.ts';
		const movedName = 'moved\tq"uote.ts';
		const { dir, deptWt } = setupRuntimeDepartment((repo) => {
			git(repo, ["config", "core.noPrefix", "true"]);
		});
		writeFileSync(join(deptWt.path, weirdName), "export const weird = 1;\n");
		git(deptWt.path, ["add", "--", weirdName]);
		git(deptWt.path, ["commit", "-m", "Add weird-named file"]);
		const unitSha = git(deptWt.path, ["rev-parse", "HEAD"]);
		writeFileSync(join(dir, weirdName), "export const weird = 1;\n");
		git(dir, ["add", "--", weirdName]);
		git(dir, ["commit", "-m", "Add weird-named file on base"]);
		git(dir, ["mv", "--", weirdName, movedName]);
		git(dir, ["commit", "-m", "Rename weird-named file"]);
		expect(existsSync(join(dir, weirdName))).toBe(false);
		expect(existsSync(join(dir, movedName))).toBe(true);

		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(report.ok, report.error).toBe(true);
		expect(report.readyUnits).toEqual([]);
		expect(report.landedUnits.map((u) => u.unitId)).toEqual([unitSha.slice(0, 7)]);
	});

	it("reports parse failure instead of a false match when diff patch and raw entries cannot be paired", () => {
		const nul = String.fromCharCode(0);
		const patch = "diff --git a/x.ts b/x.ts\n@@ -1 +1 @@\n-a\n+b\n";
		const rawOne = `:100644 100644 aaaa bbbb M${nul}x.ts${nul}`;
		const parsed = parseDiffSections(patch, rawOne);
		expect(parsed).toHaveLength(1);
		expect(parsed?.[0]?.path).toBe("x.ts");
		expect(parsed?.[0]?.added).toEqual(["b"]);
		// Mismatched counts and malformed raw headers return undefined (the assessment then blocks auto replay as unknown).
		expect(parseDiffSections(patch, `${rawOne}:100644 100644 cccc dddd M${nul}y.ts${nul}`)).toBeUndefined();
		expect(parseDiffSections(patch, "not-a-raw-header")).toBeUndefined();
	});

	it("keeps a landed contiguous block landed when base moves it to another file and edits one of its lines", () => {
		const block = Array.from({ length: 8 }, (_, i) => `export const blockLine${i} = ${i};`);
		const editedBlock = [...block];
		editedBlock[3] = "export const blockLine3 = 333;";
		const { dir, deptWt } = setupRuntimeDepartment((repo) => {
			writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
			writeFileSync(join(repo, "b.ts"), "export const b = 2;\n");
			git(repo, ["add", "a.ts", "b.ts"]);
			git(repo, ["commit", "-m", "Add move-block fixture"]);
		});
		// Unit appends an 8-line contiguous block to the existing a.ts (no trailer).
		writeFileSync(join(deptWt.path, "a.ts"), `export const a = 1;\n${block.join("\n")}\n`);
		git(deptWt.path, ["add", "a.ts"]);
		git(deptWt.path, ["commit", "-m", "Add block to a.ts"]);
		const unitSha = git(deptWt.path, ["rev-parse", "HEAD"]);
		// Base lands the identical block, then moves it to b.ts while editing one of its lines.
		writeFileSync(join(dir, "a.ts"), `export const a = 1;\n${block.join("\n")}\n`);
		git(dir, ["add", "a.ts"]);
		git(dir, ["commit", "-m", "Add block to a.ts on base"]);
		writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
		writeFileSync(join(dir, "b.ts"), `export const b = 2;\n${editedBlock.join("\n")}\n`);
		git(dir, ["add", "a.ts", "b.ts"]);
		git(dir, ["commit", "-m", "Move block to b.ts with one edit"]);
		const baseHead = git(dir, ["rev-parse", "HEAD"]);
		const replay = simulateGitMergeTree(dir, baseHead, unitSha, git(deptWt.path, ["rev-parse", "HEAD~1"]));
		expect(replay.verdict).toBe("clean");
		expect(replay.verdict === "clean" && replay.treeSha !== git(dir, ["rev-parse", `${baseHead}^{tree}`])).toBe(true);

		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(report.ok, report.error).toBe(true);
		expect(report.readyUnits).toEqual([]);
		expect(report.landedUnits.map((u) => u.unitId)).toEqual([unitSha.slice(0, 7)]);
	});

	it("keeps a landed contiguous block landed when base relocates it within the same file and edits one of its lines", () => {
		const head = ["export const top = 0;"];
		// A separator region larger than the moved block so git's minimal diff represents the relocation as removed/added
		// contiguous blocks (pure content verification then sees the move instead of another region's shift).
		const tail = Array.from({ length: 12 }, (_, i) => `export const tail${i} = ${i};`);
		const block = Array.from({ length: 8 }, (_, i) => `export const reloc${i} = ${i};`);
		const edited = [...block];
		edited[4] = "export const reloc4 = 444;";
		const { dir, deptWt } = setupRuntimeDepartment((repo) => {
			writeFileSync(join(repo, "relocate.ts"), `${[...head, ...tail].join("\n")}\n`);
			git(repo, ["add", "relocate.ts"]);
			git(repo, ["commit", "-m", "Add relocate block fixture"]);
		});
		// Unit inserts the block between head and tail (no trailer).
		writeFileSync(join(deptWt.path, "relocate.ts"), `${[...head, ...block, ...tail].join("\n")}\n`);
		git(deptWt.path, ["add", "relocate.ts"]);
		git(deptWt.path, ["commit", "-m", "Insert block into relocate.ts"]);
		const unitSha = git(deptWt.path, ["rev-parse", "HEAD"]);
		// Base lands the identical block, then relocates it to the end of the file and edits one of its lines.
		writeFileSync(join(dir, "relocate.ts"), `${[...head, ...block, ...tail].join("\n")}\n`);
		git(dir, ["add", "relocate.ts"]);
		git(dir, ["commit", "-m", "Insert block into relocate.ts on base"]);
		writeFileSync(join(dir, "relocate.ts"), `${[...head, ...tail, ...edited].join("\n")}\n`);
		git(dir, ["add", "relocate.ts"]);
		git(dir, ["commit", "-m", "Relocate block to file end with one edit"]);
		const baseHead = git(dir, ["rev-parse", "HEAD"]);
		const replay = simulateGitMergeTree(dir, baseHead, unitSha, git(deptWt.path, ["rev-parse", "HEAD~1"]));
		expect(replay.verdict).toBe("clean");
		expect(replay.verdict === "clean" && replay.treeSha !== git(dir, ["rev-parse", `${baseHead}^{tree}`])).toBe(true);

		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(report.ok, report.error).toBe(true);
		expect(report.readyUnits).toEqual([]);
		expect(report.landedUnits.map((u) => u.unitId)).toEqual([unitSha.slice(0, 7)]);
	});

	it("downgrades a patch-id-only unit to ready when base renames the file and removes the added line", () => {
		const baseLines = Array.from({ length: 12 }, (_, i) => `export const l${i} = ${i};`);
		const { dir, deptWt } = setupRuntimeDepartment((repo) => {
			writeFileSync(join(repo, "a.ts"), `${baseLines.join("\n")}\n`);
			git(repo, ["add", "a.ts"]);
			git(repo, ["commit", "-m", "Add rename-and-remove fixture"]);
		});
		const addedLine = "export const added = true;";
		// Unit appends one line to the existing a.ts (no trailer).
		writeFileSync(join(deptWt.path, "a.ts"), `${[...baseLines, addedLine].join("\n")}\n`);
		git(deptWt.path, ["add", "a.ts"]);
		git(deptWt.path, ["commit", "-m", "Append added line to a.ts"]);
		const unitSha = git(deptWt.path, ["rev-parse", "HEAD"]);
		// Base lands the identical line, then renames a.ts -> b.ts (git -M detects ~R092) and removes the added line.
		writeFileSync(join(dir, "a.ts"), `${[...baseLines, addedLine].join("\n")}\n`);
		git(dir, ["add", "a.ts"]);
		git(dir, ["commit", "-m", "Append added line to a.ts on base"]);
		git(dir, ["mv", "a.ts", "b.ts"]);
		writeFileSync(join(dir, "b.ts"), `${baseLines.join("\n")}\n`);
		git(dir, ["add", "b.ts"]);
		git(dir, ["commit", "-m", "Rename a.ts to b.ts and remove the added line"]);
		expect(existsSync(join(dir, "a.ts"))).toBe(false);
		expect(readFileSync(join(dir, "b.ts"), "utf8")).toBe(`${baseLines.join("\n")}\n`);

		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(report.ok, report.error).toBe(true);
		expect(report.readyUnits.map((u) => u.unitId)).toEqual([unitSha.slice(0, 7)]);
		expect(report.landedUnits).toEqual([]);
	});

	it("does not treat a cross-file identical line as moved evidence for a deleted whole new file", () => {
		const { dir, deptWt } = setupRuntimeDepartment((repo) => {
			writeFileSync(join(repo, "b.ts"), "export const b = 1;\n");
			git(repo, ["add", "b.ts"]);
			git(repo, ["commit", "-m", "Add existing b.ts"]);
		});
		const sharedLine = "export const sameLine = 1;";
		// Unit adds a whole new file foo.ts with one line (no trailer).
		writeFileSync(join(deptWt.path, "foo.ts"), `${sharedLine}\n`);
		git(deptWt.path, ["add", "foo.ts"]);
		git(deptWt.path, ["commit", "-m", "Add foo file"]);
		const unitSha = git(deptWt.path, ["rev-parse", "HEAD"]);
		// Base lands foo.ts, deletes it, and a later unrelated commit writes the same line into the existing b.ts.
		writeFileSync(join(dir, "foo.ts"), `${sharedLine}\n`);
		git(dir, ["add", "foo.ts"]);
		git(dir, ["commit", "-m", "Add foo file on base"]);
		git(dir, ["rm", "--quiet", "foo.ts"]);
		git(dir, ["commit", "-m", "Delete foo file"]);
		writeFileSync(join(dir, "b.ts"), `export const b = 1;\n${sharedLine}\n`);
		git(dir, ["add", "b.ts"]);
		git(dir, ["commit", "-m", "Add the same line to b.ts"]);
		expect(existsSync(join(dir, "foo.ts"))).toBe(false);

		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(report.ok, report.error).toBe(true);
		expect(report.readyUnits.map((u) => u.unitId)).toEqual([unitSha.slice(0, 7)]);
		expect(report.landedUnits).toEqual([]);
	});

	it("marks a same-file move-plus-revert unit mixed unknown and blocks automatic replay", async () => {
		const head = ["export const top = 0;"];
		const version1 = "export const version = 1;";
		const middle = Array.from({ length: 12 }, (_, i) => `export const mid${i} = ${i};`);
		const sentinel = "export const sentinel = 1;";
		const movedBlock = Array.from({ length: 4 }, (_, i) => `export const spare${i} = ${i};`);
		const { dir, rt, deptWt } = setupRuntimeDepartment((repo) => {
			writeFileSync(join(repo, "direct.ts"), `${[...head, version1, ...middle, sentinel].join("\n")}\n`);
			git(repo, ["add", "direct.ts"]);
			git(repo, ["commit", "-m", "Add direct.ts fixture"]);
		});
		const bossTool = createWorktreeTool(() => rt);
		// Unit changes direct.ts in two places: inserts a block after the top line and bumps the version next to it (no trailer).
		writeFileSync(
			join(deptWt.path, "direct.ts"),
			`${[...head, ...movedBlock, "export const version = 2;", ...middle, sentinel].join("\n")}\n`,
		);
		git(deptWt.path, ["add", "direct.ts"]);
		git(deptWt.path, ["commit", "-m", "Insert spare block and bump version"]);
		const unitSha = git(deptWt.path, ["rev-parse", "HEAD"]);
		const unitId = unitSha.slice(0, 7);
		// Base lands the identical change, then moves the spare block verbatim to the end and reverts the version bump.
		writeFileSync(
			join(dir, "direct.ts"),
			`${[...head, ...movedBlock, "export const version = 2;", ...middle, sentinel].join("\n")}\n`,
		);
		git(dir, ["add", "direct.ts"]);
		git(dir, ["commit", "-m", "Insert spare block and bump version on base"]);
		writeFileSync(
			join(dir, "direct.ts"),
			`${[...head, "export const version = 2;", ...middle, sentinel, ...movedBlock].join("\n")}\n`,
		);
		git(dir, ["add", "direct.ts"]);
		git(dir, ["commit", "-m", "Move spare block within direct.ts"]);
		writeFileSync(
			join(dir, "direct.ts"),
			`${[...head, version1, ...middle, sentinel, ...movedBlock].join("\n")}\n`,
		);
		git(dir, ["add", "direct.ts"]);
		git(dir, ["commit", "-m", "Revert version bump"]);
		const baseHeadBefore = git(dir, ["rev-parse", "HEAD"]);

		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(report.ok, report.error).toBe(true);
		expect(report.landedUnits).toEqual([]);
		expect(report.readyUnits.map((u) => u.unitId)).toEqual([unitId]);
		expect(report.readyUnits[0]?.baseCheckStatus).toBe("unknown");
		expect(report.readyUnits[0]?.baseCheckError ?? "").toContain("partially moved");
		expect(report.unknownUnits).toEqual([unitId]);

		// Preview and merge refuse automatic replay: the moved block is not duplicated and the revert is not hidden.
		const preview = await bossTool.execute(
			"tc-same-file-mixed-preview",
			{ action: "show", id: deptWt.taskId, integration: true, strategy: "linear" },
			undefined,
			undefined,
			{} as never,
		);
		const previewText = preview.content[0]?.type === "text" ? preview.content[0].text : "";
		expect(previewText).toContain("Result: UNKNOWN");
		expect(previewText).not.toContain("Result: CLEAN");
		const merge = await bossTool.execute(
			"tc-same-file-mixed-merge",
			{ action: "merge", id: deptWt.taskId, strategy: "linear", keepWorktree: true },
			undefined,
			undefined,
			{} as never,
		);
		expect(merge.isError).toBe(true);
		expect(git(dir, ["rev-parse", "HEAD"])).toBe(baseHeadBefore);
		const targetContent = readFileSync(join(dir, "direct.ts"), "utf8");
		expect(targetContent).toContain("export const version = 1;");
		expect(targetContent.split("export const spare0 = 0;").length - 1).toBe(1);
	});

	it("marks duplicate replay blocks mixed unknown when base moved only one of two identical copies", async () => {
		const dupBlock = Array.from({ length: 4 }, (_, i) => `export const dup${i} = ${i};`);
		const { dir, rt, deptWt } = setupRuntimeDepartment((repo) => {
			writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
			writeFileSync(join(repo, "b.ts"), "export const b = 1;\n");
			writeFileSync(join(repo, "c.ts"), "export const c = 1;\n");
			git(repo, ["add", "a.ts", "b.ts", "c.ts"]);
			git(repo, ["commit", "-m", "Add duplicate-block fixture"]);
		});
		const bossTool = createWorktreeTool(() => rt);
		// Unit appends the same 4-line block to both a.ts and b.ts (no trailer).
		writeFileSync(join(deptWt.path, "a.ts"), `export const a = 1;\n${dupBlock.join("\n")}\n`);
		writeFileSync(join(deptWt.path, "b.ts"), `export const b = 1;\n${dupBlock.join("\n")}\n`);
		git(deptWt.path, ["add", "a.ts", "b.ts"]);
		git(deptWt.path, ["commit", "-m", "Append duplicate block to a.ts and b.ts"]);
		const unitSha = git(deptWt.path, ["rev-parse", "HEAD"]);
		const unitId = unitSha.slice(0, 7);
		// Base lands the identical patch, then removes both copies and keeps only one copy in c.ts.
		writeFileSync(join(dir, "a.ts"), `export const a = 1;\n${dupBlock.join("\n")}\n`);
		writeFileSync(join(dir, "b.ts"), `export const b = 1;\n${dupBlock.join("\n")}\n`);
		git(dir, ["add", "a.ts", "b.ts"]);
		git(dir, ["commit", "-m", "Append duplicate block to a.ts and b.ts on base"]);
		writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
		writeFileSync(join(dir, "b.ts"), "export const b = 1;\n");
		writeFileSync(join(dir, "c.ts"), `export const c = 1;\n${dupBlock.join("\n")}\n`);
		git(dir, ["add", "a.ts", "b.ts", "c.ts"]);
		git(dir, ["commit", "-m", "Remove both duplicate blocks and keep one copy in c.ts"]);
		const baseHeadBefore = git(dir, ["rev-parse", "HEAD"]);

		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(report.ok, report.error).toBe(true);
		expect(report.landedUnits).toEqual([]);
		expect(report.readyUnits.map((u) => u.unitId)).toEqual([unitId]);
		// The single c.ts copy is consumed by the first replay block; the second identical block has no coverage -> mixed.
		expect(report.readyUnits[0]?.baseCheckStatus).toBe("unknown");
		expect(report.readyUnits[0]?.baseCheckError ?? "").toContain("partially moved");
		expect(report.unknownUnits).toEqual([unitId]);

		const preview = await bossTool.execute(
			"tc-dup-block-preview",
			{ action: "show", id: deptWt.taskId, integration: true, strategy: "linear" },
			undefined,
			undefined,
			{} as never,
		);
		const previewText = preview.content[0]?.type === "text" ? preview.content[0].text : "";
		expect(previewText).toContain("Result: UNKNOWN");
		expect(previewText).not.toContain("Result: CLEAN");
		expect(previewText).toContain("cannot be auto-replayed");
		const merge = await bossTool.execute(
			"tc-dup-block-merge",
			{ action: "merge", id: deptWt.taskId, strategy: "linear", keepWorktree: true },
			undefined,
			undefined,
			{} as never,
		);
		expect(merge.isError).toBe(true);
		expect(git(dir, ["rev-parse", "HEAD"])).toBe(baseHeadBefore);
		// No duplicate delivery: a.ts/b.ts stay original and c.ts keeps exactly one copy.
		expect(readFileSync(join(dir, "a.ts"), "utf8")).toBe("export const a = 1;\n");
		expect(readFileSync(join(dir, "b.ts"), "utf8")).toBe("export const b = 1;\n");
		expect(readFileSync(join(dir, "c.ts"), "utf8").split("export const dup0 = 0;").length - 1).toBe(1);
	});

	it("marks an anchor-shifted same-file block relocation unknown and blocks automatic replay", async () => {
		const head = ["export const top = 0;"];
		const tail = ["export const tail = 1;"];
		const block = Array.from({ length: 8 }, (_, i) => `export const reloc${i} = ${i};`);
		const edited = [...block];
		edited[4] = "export const reloc4 = 444;";
		const { dir, rt, deptWt } = setupRuntimeDepartment((repo) => {
			writeFileSync(join(repo, "relocate.ts"), `${[...head, ...tail].join("\n")}\n`);
			git(repo, ["add", "relocate.ts"]);
			git(repo, ["commit", "-m", "Add anchor-shift fixture"]);
		});
		const bossTool = createWorktreeTool(() => rt);
		// Unit inserts the block between head and tail (no trailer).
		writeFileSync(join(deptWt.path, "relocate.ts"), `${[...head, ...block, ...tail].join("\n")}\n`);
		git(deptWt.path, ["add", "relocate.ts"]);
		git(deptWt.path, ["commit", "-m", "Insert block into relocate.ts"]);
		const unitSha = git(deptWt.path, ["rev-parse", "HEAD"]);
		const unitId = unitSha.slice(0, 7);
		// Base lands the identical block, then relocates it to the file end with one edited line. Because the tail is shorter
		// than the block, git's minimal diff shows only the tail moving plus the edited line (no add/remove of the block itself).
		writeFileSync(join(dir, "relocate.ts"), `${[...head, ...block, ...tail].join("\n")}\n`);
		git(dir, ["add", "relocate.ts"]);
		git(dir, ["commit", "-m", "Insert block into relocate.ts on base"]);
		writeFileSync(join(dir, "relocate.ts"), `${[...head, ...tail, ...edited].join("\n")}\n`);
		git(dir, ["add", "relocate.ts"]);
		git(dir, ["commit", "-m", "Relocate block to file end with one edit"]);
		const baseHeadBefore = git(dir, ["rev-parse", "HEAD"]);
		const baseContentBefore = readFileSync(join(dir, "relocate.ts"), "utf8");
		const replay = simulateGitMergeTree(dir, baseHeadBefore, unitSha, git(deptWt.path, ["rev-parse", "HEAD~1"]));
		expect(replay.verdict).toBe("clean");
		expect(replay.verdict === "clean" && replay.treeSha !== git(dir, ["rev-parse", `${baseHeadBefore}^{tree}`])).toBe(true);

		const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
		expect(report.ok, report.error).toBe(true);
		expect(report.landedUnits).toEqual([]);
		expect(report.readyUnits.map((u) => u.unitId)).toEqual([unitId]);
		// Without enough removed lines for that path the missing block is not a confirmed revert -> unknown, not clean.
		expect(report.readyUnits[0]?.baseCheckStatus).toBe("unknown");
		expect(report.readyUnits[0]?.baseCheckError ?? "").toContain("could not be confirmed as a revert");
		expect(report.unknownUnits).toEqual([unitId]);

		const preview = await bossTool.execute(
			"tc-anchor-shift-preview",
			{ action: "show", id: deptWt.taskId, integration: true, strategy: "linear" },
			undefined,
			undefined,
			{} as never,
		);
		const previewText = preview.content[0]?.type === "text" ? preview.content[0].text : "";
		expect(previewText).toContain("Result: UNKNOWN");
		expect(previewText).not.toContain("Result: CLEAN");
		expect(previewText).toContain("cannot be auto-replayed");
		const merge = await bossTool.execute(
			"tc-anchor-shift-merge",
			{ action: "merge", id: deptWt.taskId, strategy: "linear", keepWorktree: true },
			undefined,
			undefined,
			{} as never,
		);
		expect(merge.isError).toBe(true);
		expect(git(dir, ["rev-parse", "HEAD"])).toBe(baseHeadBefore);
		// No duplicate delivery: the target file is byte-identical and the relocated block appears only once.
		expect(readFileSync(join(dir, "relocate.ts"), "utf8")).toBe(baseContentBefore);
		expect(baseContentBefore.split("export const reloc0 = 0;").length - 1).toBe(1);
	});

	it("keeps observed workflow dependencies for a mixed unknown unit while still blocking auto replay", async () => {
		const head = ["export const top = 0;"];
		const version1 = "export const version = 1;";
		const middle = Array.from({ length: 12 }, (_, i) => `export const mid${i} = ${i};`);
		const sentinel = "export const sentinel = 1;";
		const movedBlock = Array.from({ length: 4 }, (_, i) => `export const spare${i} = ${i};`);
		const { dir, rt, deptWt } = setupRuntimeDepartment((repo) => {
			writeFileSync(join(repo, "direct.ts"), `${[...head, version1, ...middle, sentinel].join("\n")}\n`);
			git(repo, ["add", "direct.ts"]);
			git(repo, ["commit", "-m", "Add dependency mixed fixture"]);
		});
		const bossTool = createWorktreeTool(() => rt);
		// Upstream unit wf-u1111111 bumps params.ts (ready, clean on base).
		writeFileSync(join(deptWt.path, "params.ts"), "export const params = 2;\n");
		git(deptWt.path, ["add", "params.ts"]);
		git(deptWt.path, ["commit", "-m", "Upstream param bump\n\nOrdon-Unit: wf-u1111111"]);
		// Mixed unit wf-m2222222: inserts the spare block and bumps version in direct.ts.
		writeFileSync(
			join(deptWt.path, "direct.ts"),
			`${[...head, ...movedBlock, "export const version = 2;", ...middle, sentinel].join("\n")}\n`,
		);
		git(deptWt.path, ["add", "direct.ts"]);
		git(deptWt.path, ["commit", "-m", "Mixed direct change\n\nOrdon-Unit: wf-m2222222"]);
		// Base lands wf-m patch-id only (no trailer), then moves the spare block and reverts the version bump.
		writeFileSync(
			join(dir, "direct.ts"),
			`${[...head, ...movedBlock, "export const version = 2;", ...middle, sentinel].join("\n")}\n`,
		);
		git(dir, ["add", "direct.ts"]);
		git(dir, ["commit", "-m", "Land mixed direct change"]);
		writeFileSync(
			join(dir, "direct.ts"),
			`${[...head, "export const version = 2;", ...middle, sentinel, ...movedBlock].join("\n")}\n`,
		);
		git(dir, ["add", "direct.ts"]);
		git(dir, ["commit", "-m", "Move spare block"]);
		writeFileSync(
			join(dir, "direct.ts"),
			`${[...head, version1, ...middle, sentinel, ...movedBlock].join("\n")}\n`,
		);
		git(dir, ["add", "direct.ts"]);
		git(dir, ["commit", "-m", "Revert version bump"]);
		const baseHeadBefore = git(dir, ["rev-parse", "HEAD"]);

		const wfHistory = new Map<string, GraphWorkflowHistoryRecord>([
			[
				"wf-u1111111",
				{
					version: 3,
					id: "wf-u1111111",
					name: "Upstream unit",
					owner: "boss",
					ownerDepartment: "runtime",
					round: 1,
					reworkCount: 0,
					contributors: [],
					status: "completed",
					nodeCount: 1,
					edgeCount: 0,
					createdAt: 1,
					finishedAt: 2,
					nodeSummary: [],
				},
			],
			[
				"wf-m2222222",
				{
					version: 3,
					id: "wf-m2222222",
					name: "Mixed unit",
					owner: "boss",
					ownerDepartment: "runtime",
					round: 1,
					reworkCount: 0,
					contributors: [],
					status: "completed",
					nodeCount: 1,
					edgeCount: 1,
					createdAt: 1,
					finishedAt: 2,
					nodeSummary: [],
					topology: {
						entryNodes: ["up"],
						outputNodes: ["mixed"],
						nodes: {},
						edges: [{ from: "wf-u1111111", to: "wf-m2222222", when: "always", back: false }],
					},
				},
			],
		]);

		const report = inspectDepartmentDeliveryUnits({
			targetDir: dir,
			deptRecord: deptWt,
			departmentName: "runtime",
			wfHistory,
		});
		expect(report.ok, report.error).toBe(true);
		expect(report.landedUnits).toEqual([]);
		expect(report.readyUnits.map((u) => u.unitId)).toEqual(["wf-u1111111", "wf-m2222222"]);
		const mixedUnit = report.readyUnits.find((u) => u.unitId === "wf-m2222222")!;
		expect(mixedUnit.baseCheckStatus).toBe("unknown");
		expect(mixedUnit.baseCheckError ?? "").toContain("partially moved");
		// The guard must not skip observed workflow dependency registration for the blocked unit.
		expect(mixedUnit.requires).toContain("wf-u1111111");
		expect(report.dependencies).toContainEqual({
			from: "wf-u1111111",
			to: "wf-m2222222",
			reason: "workflow",
			provenance: "observed",
		});
		expect(report.unknownUnits).toEqual(["wf-m2222222"]);

		const preview = await bossTool.execute(
			"tc-dep-mixed-preview",
			{ action: "show", id: deptWt.taskId, integration: true, strategy: "linear" },
			undefined,
			undefined,
			{} as never,
		);
		const previewText = preview.content[0]?.type === "text" ? preview.content[0].text : "";
		expect(previewText).toContain("Result: UNKNOWN");
		expect(previewText).not.toContain("Result: CLEAN");
		expect(previewText).toContain("cannot be auto-replayed");
		const merge = await bossTool.execute(
			"tc-dep-mixed-merge",
			{ action: "merge", id: deptWt.taskId, strategy: "linear", keepWorktree: true },
			undefined,
			undefined,
			{} as never,
		);
		expect(merge.isError).toBe(true);
		expect(git(dir, ["rev-parse", "HEAD"])).toBe(baseHeadBefore);
	});

		it("keeps equivalent-patch evidence when the base landing commit also changed unrelated lines in the same file", () => {
			const { dir, deptWt } = setupRuntimeDepartment((repo) => {
				writeFileSync(
					join(repo, "params.ts"),
					"export const head = 1;\nexport const params = 1;\nexport const middle = 0;\nexport const tail = 0;\n",
				);
				git(repo, ["add", "params.ts"]);
				git(repo, ["commit", "-m", "Add multi-line params fixture"]);
			});
			writeFileSync(
				join(deptWt.path, "params.ts"),
				"export const head = 1;\nexport const params = 'dept';\nexport const middle = 0;\nexport const tail = 0;\n",
			);
			git(deptWt.path, ["add", "params.ts"]);
			git(deptWt.path, ["commit", "-m", "Dept param choice"]);
			const unitSha = git(deptWt.path, ["rev-parse", "HEAD"]);

			// Base applies the identical change plus a far-apart unrelated line in the same commit/file: the whole-commit raw diff differs.
			writeFileSync(
				join(dir, "params.ts"),
				"export const head = 1;\nexport const params = 'dept';\nexport const middle = 0;\nexport const tail = 2;\n",
			);
			git(dir, ["add", "params.ts"]);
			git(dir, ["commit", "-m", "Base param landing with unrelated same-file line"]);
			const baseLandingSha = git(dir, ["rev-parse", "HEAD"]);

			const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
			expect(report.ok, report.error).toBe(true);
			const unitId = unitSha.slice(0, 7);
			expect(report.readyUnits).toEqual([]);
			const unit = report.landedUnits.find((u) => u.unitId === unitId)!;
			expect(unit.evidence).toEqual({
				confidence: "inferred",
				source: "git-patch-id",
				commit: baseLandingSha,
				verified: true,
			});
		});

		it("does not treat a whitespace-only patch-id variant as landed when the content differs", () => {
			const { dir, deptWt } = setupRuntimeDepartment();
			// Git patch-id ignores whitespace, so these two commits share a patch-id while holding different bytes.
			writeFileSync(join(deptWt.path, "params.ts"), "export const params =   'dept';\n");
			git(deptWt.path, ["add", "params.ts"]);
			git(deptWt.path, ["commit", "-m", "Dept whitespace choice"]);
			const unitSha = git(deptWt.path, ["rev-parse", "HEAD"]);

			writeFileSync(join(dir, "params.ts"), "export const params =\t'dept';\n");
			git(dir, ["add", "params.ts"]);
			git(dir, ["commit", "-m", "Base whitespace landing"]);
			const baseLandingSha = git(dir, ["rev-parse", "HEAD"]);

			expect(patchId(deptWt.path, `${unitSha}^`, unitSha)).toBe(patchId(dir, `${baseLandingSha}^`, baseLandingSha));

			const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
			expect(report.ok, report.error).toBe(true);
			const unitId = unitSha.slice(0, 7);
			expect(report.readyUnits.map((u) => u.unitId)).toEqual([unitId]);
			expect(report.landedUnits).toEqual([]);
		});

		it("keeps a landed-then-modified patch-id unit ready and unknown instead of claiming landed on a conflicting replay", () => {
			const { dir, deptWt } = setupRuntimeDepartment();
			writeFileSync(join(deptWt.path, "params.ts"), "export const params = 'dept';\n");
			git(deptWt.path, ["add", "params.ts"]);
			git(deptWt.path, ["commit", "-m", "Dept param choice"]);
			const unitSha = git(deptWt.path, ["rev-parse", "HEAD"]);

			// Base lands the identical patch, then edits the landed line again (the landing copy no longer matches).
			writeFileSync(join(dir, "params.ts"), "export const params = 'dept';\n");
			git(dir, ["add", "params.ts"]);
			git(dir, ["commit", "-m", "Base param landing"]);
			const baseLandingSha = git(dir, ["rev-parse", "HEAD"]);
			writeFileSync(join(dir, "params.ts"), "export const params = 'dept v2';\n");
			git(dir, ["add", "params.ts"]);
			git(dir, ["commit", "-m", "Base param revision"]);

			const report = inspectDepartmentDeliveryUnits({ targetDir: dir, deptRecord: deptWt, departmentName: "runtime" });
			expect(report.ok, report.error).toBe(true);
			const unitId = unitSha.slice(0, 7);
			expect(report.landedUnits).toEqual([]);
			const unit = report.readyUnits.find((u) => u.unitId === unitId)!;
			expect(unit.baseCheckStatus).toBe("unknown");
			expect(unit.evidence).toEqual({
				confidence: "unknown",
				source: "git-patch-id-replay",
				commit: baseLandingSha,
				verified: false,
				reason: "the landed patch was modified on base; replay conflicts and must not be treated as landed",
			});
			expect(report.unknownUnits).toEqual([unitId]);
		});
});describe("five-state delivery unit evidence provenance (confirmed / inferred / pending / stale / unknown)", () => {
	it("distinguishes confirmed (landing-receipt & trailer), inferred (git-patch-id), pending, and stale receipts in both report text and Host get_wf JSON", async () => {
		const dir = freshTemplateRepo("dept-evidence", {
			branch: "master",
			files: { "base.ts": "export const base = 0;\n" },
			userEmail: "test@example.com",
			userName: "Test",
			commitMessage: "init",
		});
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "m1", codename: "Lead", role: "manager", department: "eng" }]);
		saveTeam(paths, team);

		const rt = new OrdonRuntime({
			cwd: dir,
			deliverToBoss: () => true,
			idleCoalesceMs: 0,
			useConfigNotifyCoalesce: false,
		});
		runtimes.push(rt);
		const deptRes = rt.ensureDepartmentWorktree("eng", { owner: "m1" });
		expect(deptRes.ok, deptRes.message).toBe(true);
		const deptWt = deptRes.ok ? deptRes.record : undefined;
		expect(deptWt).toBeDefined();

		const addDeptCommit = (file: string, content: string, msg: string) => {
			writeFileSync(join(deptWt!.path, file), content, "utf8");
			git(deptWt!.path, ["add", file]);
			git(deptWt!.path, ["commit", "-m", msg]);
			return git(deptWt!.path, ["rev-parse", "HEAD"]);
		};
		addDeptCommit("pending.ts", "export const q = 1;\n", "feat: pending unit\n\nOrdon-Unit: wf-pending1");
		addDeptCommit("receipt.ts", "export const r = 1;\n", "feat: receipt unit\n\nOrdon-Unit: wf-receipt1");
		addDeptCommit("trailer.ts", "export const t = 1;\n", "feat: trailer unit\n\nOrdon-Unit: wf-trailer1");
		const patchSha = addDeptCommit("patch.ts", "export const p = 1;\n", "feat: direct patch unit");

		// 1) Land wf-receipt1 via linearMergeDepartmentWorktree -> confirmed via landing-receipt
		const linearRes = await rt.linearMergeDepartmentWorktree(deptWt!.taskId, {
			units: ["wf-receipt1"],
			keepWorktree: true,
		});
		expect(linearRes.ok, linearRes.message).toBe(true);
		const receiptTargetCommit = git(dir, ["rev-parse", "HEAD"]);

		// 2) Land wf-trailer1 manually on master with Ordon-Unit trailer (no landing receipt) -> confirmed via ordon-unit-trailer
		writeFileSync(join(dir, "trailer.ts"), "export const t = 1;\n", "utf8");
		git(dir, ["add", "trailer.ts"]);
		git(dir, ["commit", "-m", "feat: trailer unit\n\nOrdon-Unit: wf-trailer1"]);
		const trailerTargetCommit = git(dir, ["rev-parse", "HEAD"]);

		// 3) Land patch.ts manually on master WITHOUT trailer or receipt -> inferred via git-patch-id
		writeFileSync(join(dir, "patch.ts"), "export const p = 1;\n", "utf8");
		git(dir, ["add", "patch.ts"]);
		git(dir, ["commit", "-m", "feat: manual cherry-pick without trailer"]);
		const patchTargetCommit = git(dir, ["rev-parse", "HEAD"]);

		// Inspect reloaded dept record (which carries the persisted landing receipt for wf-receipt1)
		const liveDept = rt.worktreeOf(deptWt!.taskId)!;
		const report = inspectDepartmentDeliveryUnits({
			targetDir: dir,
			deptRecord: liveDept,
			departmentName: "eng",
		});
		expect(report.ok, report.error).toBe(true);
		expect(report.readyUnits.map((u) => u.unitId)).toEqual(["wf-pending1"]);
		expect(report.readyUnits[0]?.evidence).toEqual({
			confidence: "pending",
			source: "git-log",
			commit: report.readyUnits[0]!.sha,
			verified: true,
		});

		const byLandedId = new Map(report.landedUnits.map((u) => [u.unitId, u] as const));
		expect(byLandedId.get("wf-receipt1")?.evidence).toEqual({
			confidence: "confirmed",
			source: "landing-receipt",
			commit: receiptTargetCommit,
			verified: true,
		});
		expect(byLandedId.get("wf-trailer1")?.evidence).toEqual({
			confidence: "confirmed",
			source: "ordon-unit-trailer",
			commit: trailerTargetCommit,
			verified: true,
		});
		expect(byLandedId.get(patchSha.slice(0, 7))?.evidence).toEqual({
			confidence: "inferred",
			source: "git-patch-id",
			commit: patchTargetCommit,
			verified: true,
		});

		// Formatted text surfaces pending + confirmed/inferred landed breakdown clearly
		const formatted = formatDepartmentDeliveryUnits(report, { compact: true });
		expect(formatted).toContain("[clean on master] [pending]");
		expect(formatted).toContain("Landed (2 confirmed, 1 inferred):");
		expect(formatted).toContain(`[confirmed: landing-receipt@${receiptTargetCommit.slice(0, 7)}]`);
		expect(formatted).toContain(`[confirmed: ordon-unit-trailer@${trailerTargetCommit.slice(0, 7)}]`);
		expect(formatted).toContain(`[inferred: git-patch-id@${patchTargetCommit.slice(0, 7)}]`);

		// Host get_wf({ format: "json" }) exposes departments[].units[] with identical structured evidence
		const jsonRaw = rt.getWfText("boss", { format: "json" });
		const snap = JSON.parse(jsonRaw) as {
			departments?: Array<{
				name: string;
				units?: Array<{
					unit: string;
					status: string;
					confidence: string;
					evidence: { source: string; commit?: string; verified: boolean };
				}>;
			}>;
		};
		const engDept = snap.departments?.find((d) => d.name === "eng");
		expect(engDept?.units).toEqual(serializeDepartmentUnitsForJson(report));
		expect(engDept?.units?.find((u) => u.unit === "wf-receipt1")).toEqual({
			unit: "wf-receipt1",
			status: "landed",
			confidence: "confirmed",
			evidence: { source: "landing-receipt", commit: receiptTargetCommit, verified: true },
		});

		// 4) Rewind master before wf-receipt1 -> wf-receipt1 becomes ready again with explicit `stale` evidence
		git(dir, ["reset", "--hard", `${receiptTargetCommit}~1`]);
		const rewoundReport = inspectDepartmentDeliveryUnits({
			targetDir: dir,
			deptRecord: liveDept,
			departmentName: "eng",
		});
		const staleUnit = rewoundReport.readyUnits.find((u) => u.unitId === "wf-receipt1");
		expect(staleUnit?.evidence?.confidence).toBe("stale");
		expect(staleUnit?.evidence?.source).toBe("landing-receipt");
		expect(staleUnit?.evidence?.commit).toBe(receiptTargetCommit);
		expect(staleUnit?.evidence?.verified).toBe(false);
		expect(staleUnit?.evidence?.reason).toContain("no longer an ancestor");
		const rewoundText = formatDepartmentDeliveryUnits(rewoundReport, { compact: true });
		expect(rewoundText).toContain(`[stale: landing-receipt@${receiptTargetCommit.slice(0, 7)}]`);
	});
});

describe("content-addressed delivery-to-verification tree provenance", () => {
	it("converges bg_task and reviewer attestations onto Verified Tree across snapshot show, linear integration preview, atomic merge receipt, and drift stale transition", async () => {
		const dir = freshTemplateRepo("tree-provenance-snap", {
			branch: "master",
			files: { "base.ts": "export const base = 1;\n" },
			userEmail: "test@example.com",
			userName: "Test",
			commitMessage: "init",
		});
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "m1", codename: "Lead", role: "manager", department: "eng" }]);
		saveTeam(paths, team);

		const rt = new OrdonRuntime({
			cwd: dir,
			deliverToBoss: () => true,
			idleCoalesceMs: 0,
			useConfigNotifyCoalesce: false,
		});
		runtimes.push(rt);
		const deptRes = rt.ensureDepartmentWorktree("eng", { owner: "m1" });
		expect(deptRes.ok, deptRes.message).toBe(true);
		const deptWt = deptRes.ok ? deptRes.record : undefined;
		expect(deptWt).toBeDefined();

		writeFileSync(join(deptWt!.path, "u1.ts"), "export const u1 = 1;\n", "utf8");
		git(deptWt!.path, ["add", "u1.ts"]);
		git(deptWt!.path, ["commit", "-m", "feat: unit 1\n\nOrdon-Unit: wf-prov1"]);

		const bossTool = createWorktreeTool(() => rt);

		// 1) Create linear snapshot -> initially `unverified` in both snapshot show and linear integration preview.
		const snapExec = await bossTool.execute(
			"tc-prov-snap",
			{ action: "snapshot", id: deptWt!.taskId, strategy: "linear" },
			undefined,
			undefined,
			{} as never,
		);
		expect(snapExec.isError).toBe(false);
		const snapDetails = snapExec.details as { snapshotId?: string; resultTree?: string };
		const snapId = snapDetails.snapshotId!;
		const snapTree = snapDetails.resultTree!;
		expect(snapTree).toMatch(/^[0-9a-f]{40}$/);

		const showBefore = await bossTool.execute(
			"tc-prov-show-before",
			{ action: "show", id: snapId },
			undefined,
			undefined,
			{} as never,
		);
		expect(showBefore.isError).toBe(false);
		const provBefore = (showBefore.details as { provenance?: DeliveryTreeProvenance }).provenance;
		expect(provBefore?.freshness).toBe("unverified");
		expect(provBefore?.resultTree).toBe(snapTree);
		expect(showBefore.content[0]?.type === "text" ? showBefore.content[0].text : "").toContain("Verification: unverified");

		// 2) Run a passing bg_task on the snapshot AND attach a passing reviewer tree attestation on the same tree.
		const bgRes = rt.runBgTask("boss", {
			action: "start",
			command: 'node -e "console.log(1)"',
			label: "snap-unit",
			snapshotId: snapId,
		});
		expect(bgRes.ok, bgRes.text).toBe(true);
		const bgId = bgRes.task!.id;
		const deadline = Date.now() + 8_000;
		while (Date.now() < deadline) {
			if (rt.bgTasks.recentViewsOf("boss", 5).some((v) => v.id === bgId && v.status === "passed")) break;
			await new Promise((r) => setTimeout(r, 30));
		}

		recordTaskVerification(paths, snapId, {
			verificationId: "wf-rev1/review",
			command: "review: verified snapshot cleanly",
			normalizedCommand: "review:wf-rev1/review",
			relCwd: ".",
			fingerprint: `git:${snapTree}`,
			contentDigest: `git:${snapTree}`,
			ok: true,
			exitCode: 0,
			durationMs: 0,
			source: "reviewer",
			verificationScope: "git_tree",
			actor: "lin",
			at: Date.now(),
		});

		// Snapshot show sees BOTH bg_task and reviewer attestations on `snapTree` (`current`).
		const showAfter = await bossTool.execute(
			"tc-prov-show-after",
			{ action: "show", id: snapId },
			undefined,
			undefined,
			{} as never,
		);
		const provAfter = (showAfter.details as { provenance?: DeliveryTreeProvenance }).provenance;
		expect(provAfter?.freshness).toBe("current");
		expect(provAfter?.resultTree).toBe(snapTree);
		expect(provAfter?.verificationIds).toContain(bgId);
		expect(provAfter?.verificationIds).toContain("wf-rev1/review");

		// Linear integration preview on `dept-eng` (WITHOUT naming snapId!) computes the same resultTree and matches both verifications!
		const previewRes = await bossTool.execute(
			"tc-prov-preview",
			{ action: "show", id: deptWt!.taskId, integration: true, strategy: "linear" },
			undefined,
			undefined,
			{} as never,
		);
		expect(previewRes.isError).toBe(false);
		const previewDetails = previewRes.details as { resultTree?: string; provenance?: DeliveryTreeProvenance };
		expect(previewDetails.resultTree).toBe(snapTree);
		expect(previewDetails.provenance?.freshness).toBe("current");
		expect(previewDetails.provenance?.verificationIds).toContain(bgId);
		expect(previewDetails.provenance?.verificationIds).toContain("wf-rev1/review");
		const previewText = previewRes.content[0]?.type === "text" ? previewRes.content[0].text : "";
		expect(previewText).toContain(`Result tree: ${snapTree.slice(0, 12)}`);
		expect(previewText).toContain("Verification: current — 2 pass");

		// 3) Mixed pass + fail on the SAME tree stays `current` and surfaces BOTH pass and fail objectively.
		recordTaskVerification(paths, snapId, {
			verificationId: "wf-rev2/review",
			command: "review: edge case concern",
			normalizedCommand: "review:wf-rev2/review",
			relCwd: ".",
			fingerprint: `git:${snapTree}`,
			contentDigest: `git:${snapTree}`,
			ok: false,
			exitCode: 1,
			durationMs: 0,
			source: "reviewer",
			verificationScope: "git_tree",
			actor: "yu",
			at: Date.now() + 10,
		});
		const showMixed = await bossTool.execute(
			"tc-prov-mixed",
			{ action: "show", id: snapId },
			undefined,
			undefined,
			{} as never,
		);
		const mixedText = showMixed.content[0]?.type === "text" ? showMixed.content[0].text : "";
		expect(mixedText).toContain("Verification: current — 2 pass, 1 fail");
		expect(mixedText).toContain("wf-rev2/review");

		// 4) Atomic merge via verified snapshot (keeping standing dept worktree open) reports landed resultTree + verificationIds even after snap-* cleanup.
		const mergeRes = await bossTool.execute(
			"tc-prov-merge",
			{ action: "merge", snapshotId: snapId, keepWorktree: true },
			undefined,
			undefined,
			{} as never,
		);
		expect(mergeRes.isError).toBe(false);
		const mergeDetails = mergeRes.details as { resultTree?: string; provenance?: DeliveryTreeProvenance };
		expect(mergeDetails.resultTree).toBe(snapTree);
		expect(mergeDetails.provenance?.freshness).toBe("current");
		expect(mergeDetails.provenance?.verificationIds).toContain(bgId);
		expect(mergeDetails.provenance?.verificationIds).toContain("wf-rev1/review");

		// 5) Adding a new unverified unit on `dept-eng` changes the simulated resultTree -> preview flips to `stale` referencing `snapTree`!
		writeFileSync(join(deptWt!.path, "u2.ts"), "export const u2 = 2;\n", "utf8");
		git(deptWt!.path, ["add", "u2.ts"]);
		git(deptWt!.path, ["commit", "-m", "feat: unit 2\n\nOrdon-Unit: wf-prov2"]);

		const stalePreview = await bossTool.execute(
			"tc-prov-stale",
			{ action: "show", id: deptWt!.taskId, integration: true, strategy: "linear" },
			undefined,
			undefined,
			{} as never,
		);
		const staleDetails = stalePreview.details as { resultTree?: string; provenance?: DeliveryTreeProvenance };
		expect(staleDetails.resultTree).not.toBe(snapTree);
		expect(staleDetails.provenance?.freshness).toBe("stale");
		expect(staleDetails.provenance?.staleFrom?.verifiedTree).toBe(snapTree);
		expect(staleDetails.provenance?.staleFrom?.verificationIds).toContain(bgId);
		const staleText = stalePreview.content[0]?.type === "text" ? stalePreview.content[0].text : "";
		expect(staleText).toContain(`Verification: stale — last verified tree ${snapTree.slice(0, 12)}`);
	});

	it("records workflow reviewer tree attestations automatically and exposes matching settlement.provenance across Host and Rack get_wf", async () => {
		const dir = freshTemplateRepo("tree-provenance-wf", {
			branch: "master",
			files: { "app.ts": "export const v = 0;\n" },
			userEmail: "test@example.com",
			userName: "Test",
			commitMessage: "init",
		});
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		team.departments.push({ name: "eng", parent: "", manager: "mgr", members: ["mgr", "w1", "r1"] });
		hireMembers(team, paths, [
			{ name: "mgr", codename: "Mgr", role: "manager", department: "eng" },
			{ name: "w1", codename: "Ada", role: "worker", department: "eng" },
			{ name: "r1", codename: "Lin", role: "reviewer", department: "eng" },
		]);
		saveTeam(paths, team);

		const rt = new OrdonRuntime({
			cwd: dir,
			deliverToBoss: () => true,
			idleCoalesceMs: 0,
			useConfigNotifyCoalesce: false,
		});
		runtimes.push(rt);
		const runningMembers = new Set<string>();
		const holdGates: Array<() => void> = [];
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => {};
		rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
		rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
		rt.pool.runTask = async (name) => {
			runningMembers.add(name);
			return await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
				holdGates.push(() => resolve({ status: "done", text: "done" }));
			});
		};

		expect(rt.ensureDepartmentWorktree("eng", { owner: "mgr" }).ok).toBe(true);

		const created = await rt.createWf("mgr", {
			nodes: {
				fix: { target: "w1", goal: "Edit app.ts", writeScope: ["app.ts"] },
				review: { target: "r1", goal: "Review app.ts", readOnly: true },
			},
			edges: ["fix -> review"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;

		const waitForCond = async (fn: () => boolean, label: string) => {
			const end = Date.now() + 8_000;
			while (Date.now() < end) {
				if (fn()) return;
				await new Promise((r) => setTimeout(r, 25));
			}
			throw new Error(`Timed out waiting for ${label}`);
		};

		await waitForCond(() => runningMembers.has("w1"), "w1 start");
		const wt = rt.worktreeOf(wfId)!;
		writeFileSync(join(wt.path, "app.ts"), "export const v = 1;\n", "utf8");
		const fixTaskId = readWorkflowLedgerStrict(paths).workflows[wfId]!.nodes.fix!.taskId!;
		expect(
			(
				await rt.handleMemberRpc("w1", {
					kind: "deliver",
					requestId: "req-prov-fix",
					generation: 1,
					taskId: fixTaskId,
					fields: { summary: "Updated v to 1" },
					body: "Updated v to 1",
				})
			).ok,
		).toBe(true);

		await waitForCond(() => runningMembers.has("r1"), "r1 start");
		const revTaskId = readWorkflowLedgerStrict(paths).workflows[wfId]!.nodes.review!.taskId!;
		expect(
			(
				await rt.handleMemberRpc("r1", {
					kind: "deliver",
					requestId: "req-prov-rev",
					generation: 1,
					taskId: revTaskId,
					fields: { summary: "Looks solid", verdict: "pass" },
					body: "Looks solid",
				})
			).ok,
		).toBe(true);

		await waitForCond(
			() => readWorkflowLedgerStrict(paths).workflows[wfId]?.status === "awaiting_settlement",
			"awaiting_settlement",
		);
		const verifiedTree = git(wt.path, ["rev-parse", "HEAD^{tree}"]);

		// Both Host and Rack get_wf JSON expose identical `settlement.provenance` (`current`, `${wfId}/review`).
		const hostJson = JSON.parse(rt.getWfText("mgr", { section: "decisions", format: "json" })) as GetWfJsonSnapshot;
		const rackJson = JSON.parse(
			readMemberTasksFromDisk(paths.root, "mgr", "manager", undefined, 1, "decisions", undefined, undefined, "json"),
		) as GetWfJsonSnapshot;
		const hostProv = hostJson.workflows?.find((w) => w.id === wfId)?.settlement?.provenance;
		const rackProv = rackJson.workflows?.find((w) => w.id === wfId)?.settlement?.provenance;
		expect(hostProv?.freshness).toBe("current");
		expect(hostProv?.resultTree).toBe(verifiedTree);
		expect(hostProv?.verificationIds).toContain(`${wfId}/review`);
		expect(rackProv?.freshness).toBe("current");
		expect(rackProv?.resultTree).toBe(verifiedTree);
		expect(rackProv?.verificationIds).toContain(`${wfId}/review`);

		// Standard AWAITING SETTLEMENT text dossier surfaces Result tree + Verification: current.
		const readyText = rt.getWfText("mgr", { section: "ready" });
		expect(readyText).toContain(`Result tree: ${verifiedTree.slice(0, 12)}`);
		expect(readyText).toContain(`Verification: current — 1 pass (${wfId}/review [review/r1:pass])`);

		// Modifying the worktree with a new unreviewed commit flips provenance immediately to `stale`!
		writeFileSync(join(wt.path, "app.ts"), "export const v = 2;\n", "utf8");
		git(wt.path, ["add", "app.ts"]);
		git(wt.path, ["commit", "-m", "unreviewed edit"]);
		const newTree = git(wt.path, ["rev-parse", "HEAD^{tree}"]);
		expect(newTree).not.toBe(verifiedTree);

		const staleJson = JSON.parse(rt.getWfText("mgr", { section: "decisions", format: "json" })) as GetWfJsonSnapshot;
		const staleProv = staleJson.workflows?.find((w) => w.id === wfId)?.settlement?.provenance;
		expect(staleProv?.freshness).toBe("stale");
		expect(staleProv?.resultTree).toBe(newTree);
		expect(staleProv?.staleFrom?.verifiedTree).toBe(verifiedTree);
		expect(staleProv?.staleFrom?.verificationIds).toContain(`${wfId}/review`);
		for (const release of holdGates) release();
	});
});

describe("selective department squash merge & manager commit Ordon-Unit auto-trailer", () => {
	it("squashes selected units (including stacked edits to the same file) into one commit while leaving other units untouched, and rejects dirty dept worktrees", async () => {
		const dir = freshTemplateRepo("dept-selective-squash", {
			branch: "master",
			files: { "editor.ts": "export const v = 0;\n" },
			userEmail: "test@example.com",
			userName: "Test",
			commitMessage: "init",
		});
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "m1", codename: "Lead", role: "manager", department: "web" }]);
		saveTeam(paths, team);

		const rt = new OrdonRuntime({
			cwd: dir,
			deliverToBoss: () => true,
			idleCoalesceMs: 0,
			useConfigNotifyCoalesce: false,
		});
		runtimes.push(rt);
		const deptRes = rt.ensureDepartmentWorktree("web", { owner: "m1" });
		expect(deptRes.ok, deptRes.message).toBe(true);
		const deptWt = deptRes.ok ? deptRes.record : undefined;
		expect(deptWt).toBeDefined();

		const addCommit = (file: string, content: string, msg: string): void => {
			writeFileSync(join(deptWt!.path, file), content, "utf8");
			git(deptWt!.path, ["add", file]);
			git(deptWt!.path, ["commit", "-m", msg]);
		};
		// Two stacked commits touching the same file for wf-a, plus an unrelated wf-b commit.
		addCommit("editor.ts", "export const v = 1;\nexport const a = 1;\n", "fix(editor): step 1\n\nOrdon-Unit: wf-a1");
		addCommit("other.ts", "export const b = 99;\n", "feat(other): unrelated work\n\nOrdon-Unit: wf-b1");
		addCommit("editor.ts", "export const v = 2;\nexport const a = 1;\nexport const a2 = 2;\n", "fix(editor): step 2\n\nOrdon-Unit: wf-a2");

		// Dirty dept worktree must fail closed before modifying master.
		writeFileSync(join(deptWt!.path, "uncommitted.txt"), "wip\n", "utf8");
		const headBeforeDirty = git(dir, ["rev-parse", "HEAD"]);
		const dirtyRes = await rt.linearMergeDepartmentWorktree(deptWt!.taskId, {
			units: ["wf-a1", "wf-a2"],
			mode: "squash",
			message: "fix(editor): combined squash",
			keepWorktree: true,
		});
		expect(dirtyRes.ok).toBe(false);
		expect(dirtyRes.message).toContain("uncommitted changes");
		expect(git(dir, ["rev-parse", "HEAD"])).toBe(headBeforeDirty);
		rmSync(join(deptWt!.path, "uncommitted.txt"));

		// Clean selective squash of wf-a1 + wf-a2 only.
		const squashRes = await rt.linearMergeDepartmentWorktree(deptWt!.taskId, {
			units: ["wf-a1", "wf-a2"],
			mode: "squash",
			message: "fix(editor): combined squash",
			keepWorktree: true,
		});
		expect(squashRes.ok, squashRes.message).toBe(true);
		expect(squashRes.keepWorktree).toBe(true);
		expect(squashRes.heldBackUnits).toEqual(["wf-b1"]);
		expect(squashRes.landedUnits.map((u) => u.unitId)).toEqual(["wf-a1", "wf-a2"]);
		// Exactly ONE new commit on master!
		expect(git(dir, ["rev-list", "--count", `${headBeforeDirty}..HEAD`])).toBe("1");
		const commitBody = git(dir, ["log", "-1", "--format=%B"]);
		expect(commitBody).toContain("fix(editor): combined squash");
		expect(commitBody).toContain("Ordon-Unit: wf-a1");
		expect(commitBody).toContain("Ordon-Unit: wf-a2");
		// wf-a changes landed; wf-b did NOT land; dept worktree stayed open!
		expect(readFileSync(join(dir, "editor.ts"), "utf8")).toContain("export const a2 = 2;");
		expect(existsSync(join(dir, "other.ts"))).toBe(false);
		expect(rt.worktreeOf(deptWt!.taskId)).toBeDefined();
		expect(existsSync(deptWt!.path)).toBe(true);

		// Subsequent inspection marks wf-a1 and wf-a2 as confirmed landed and leaves only wf-b1 ready.
		const afterReport = inspectDepartmentDeliveryUnits({
			targetDir: dir,
			deptRecord: rt.worktreeOf(deptWt!.taskId)!,
			departmentName: "web",
		});
		expect(afterReport.ok, afterReport.error).toBe(true);
		expect(afterReport.readyUnits.map((u) => u.unitId)).toEqual(["wf-b1"]);
		expect(afterReport.landedUnits.map((u) => u.unitId)).toEqual(["wf-a1", "wf-a2"]);
	});

	it("auto-stamps Ordon-Unit trailer on direct manager worktree commits when a sole active incoming workflow task exists", async () => {
		const dir = freshTemplateRepo("dept-commit-auto-trailer", {
			branch: "master",
			files: { "base.ts": "export const base = 1;\n" },
			userEmail: "test@example.com",
			userName: "Test",
			commitMessage: "init",
		});
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "mgr", codename: "Lead", role: "manager", department: "web" }]);
		saveTeam(paths, team);

		const rt = new OrdonRuntime({
			cwd: dir,
			deliverToBoss: () => true,
			idleCoalesceMs: 0,
			useConfigNotifyCoalesce: false,
		});
		runtimes.push(rt);
		const deptRes = rt.ensureDepartmentWorktree("web", { owner: "mgr" });
		expect(deptRes.ok, deptRes.message).toBe(true);
		const deptWt = deptRes.ok ? deptRes.record : undefined;
		expect(deptWt).toBeDefined();

		// Seed a sole active incoming workflow task targeting `mgr`.
		const now = Date.now();
		writeTaskLedger(
			paths,
			new Map([
				[
					"wf-112233-mgr",
					{
						taskId: "wf-112233-mgr",
						workflowId: "wf-112233",
						target: "mgr",
						assigner: "boss",
						assignerLabel: "Boss",
						text: "Fix editor toolbar",
						reportPath: join(paths.members, "mgr", "reports", "wf-112233-mgr.md"),
						state: "active",
						summary: "Fix editor toolbar",
						createdAt: now,
						updatedAt: now,
					},
				],
			]),
		);

		writeFileSync(join(deptWt!.path, "toolbar.ts"), "export const toolbar = true;\n", "utf8");
		const commitReply = await rt.handleMemberRpc("mgr", {
			kind: "worktree",
			requestId: "req-mgr-commit-1",
			generation: 1,
			action: "commit",
			message: "fix(editor): add toolbar button",
		});
		expect(commitReply.ok, commitReply.text).toBe(true);
		const msgBody = git(deptWt!.path, ["log", "-1", "--format=%B"]);
		expect(msgBody).toContain("fix(editor): add toolbar button");
		expect(msgBody).toContain("Ordon-Unit: wf-112233");
	});

	it("memoizes commit-graph delivery unit reports safely while keeping dirtyWorkingTree and wfHistory updates live", () => {
		const { dir, deptWt } = setupDepartmentWithThreeUnits();
		const probedRefs = resolveDepartmentInspectRefs(dir, deptWt);
		expect(probedRefs.combinedProbeHit).toBe(true);
		expect(probedRefs.baseBranch).toBeTruthy();
		expect(probedRefs.baseHead).toMatch(/^[0-9a-f]{40,64}$/);
		expect(probedRefs.deptHead).toMatch(/^[0-9a-f]{40,64}$/);

		const fallbackRefs = resolveDepartmentInspectRefs(dir, { path: deptWt.path, branch: "nonexistent-dept-branch" });
		expect(fallbackRefs.combinedProbeHit).toBe(false);
		expect(fallbackRefs.baseHead).toBe(probedRefs.baseHead);
		expect(fallbackRefs.deptHead).toBe(probedRefs.deptHead);

		const first = inspectDepartmentDeliveryUnits({
			targetDir: dir,
			deptRecord: deptWt,
			departmentName: "runtime",
		});
		expect(first.ok).toBe(true);
		expect(first.readyUnits).toHaveLength(3);
		expect(first.dirtyWorkingTree).toBeUndefined();

		// Mutating returned arrays on a caller snapshot must never corrupt subsequent memoized lookups.
		first.readyUnits[0]!.requires.push("corrupted-dep");
		first.readyUnits[0]!.touchedFiles.push("corrupted-file.ts");
		const second = inspectDepartmentDeliveryUnits({
			targetDir: dir,
			deptRecord: deptWt,
			departmentName: "runtime",
		});
		expect(second.readyUnits[0]!.requires).not.toContain("corrupted-dep");
		expect(second.readyUnits[0]!.touchedFiles).not.toContain("corrupted-file.ts");

		// Uncommitted working-tree edits inside `deptWt.path` are still observed immediately on commit-graph cache hit.
		const wipFile = join(deptWt.path, "wip-live.ts");
		writeFileSync(wipFile, "export const wip = 1;\n", "utf8");
		const withDirty = inspectDepartmentDeliveryUnits({
			targetDir: dir,
			deptRecord: deptWt,
			departmentName: "runtime",
		});
		expect(withDirty.dirtyWorkingTree?.files).toContain("wip-live.ts");
		unlinkSync(wipFile);

		// Enriching `wfHistory` for a referenced `wf-*` unit invalidates the cached title/contributors immediately.
		const wfHistory = new Map<string, GraphWorkflowHistoryRecord>([
			[
				"wf-a1111111",
				{
					version: 3,
					id: "wf-a1111111",
					name: "Custom History Title For Unit A",
					owner: "m_rt",
					ownerDepartment: "runtime",
					round: 1,
					reworkCount: 0,
					contributors: ["w1", "w2"],
					status: "completed",
					nodeCount: 1,
					edgeCount: 0,
					createdAt: 1,
					finishedAt: 2,
					nodeSummary: [],
				},
			],
		]);
		const withHist = inspectDepartmentDeliveryUnits({
			targetDir: dir,
			deptRecord: deptWt,
			departmentName: "runtime",
			wfHistory,
		});
		expect(withHist.readyUnits.find((u) => u.unitId === "wf-a1111111")?.title).toBe("Custom History Title For Unit A");
		expect(withHist.readyUnits.find((u) => u.unitId === "wf-a1111111")?.contributors).toEqual(["w1", "w2"]);

		// `skipDependencyProbe: true` returns exact readyUnits count/IDs without corrupting subsequent full dependency queries.
		const summaryOnly = inspectDepartmentDeliveryUnits({
			targetDir: dir,
			deptRecord: deptWt,
			departmentName: "runtime",
			skipDependencyProbe: true,
		});
		expect(summaryOnly.readyUnits.map((u) => u.unitId)).toEqual(first.readyUnits.map((u) => u.unitId));
		const fullAfterSummary = inspectDepartmentDeliveryUnits({
			targetDir: dir,
			deptRecord: deptWt,
			departmentName: "runtime",
		});
		expect(fullAfterSummary.dependencies).toEqual(second.dependencies);
	});

	it("pre-warms department delivery caches off-thread in worker_threads and consumes dirtyWorkingTree memo once", async () => {
		const { dir, rt, deptWt } = setupRuntimeDepartment();
		writeFileSync(join(deptWt.path, "worker-a.ts"), "export const a = 1;\nexport const shared = 1;\n", "utf8");
		git(deptWt.path, ["add", "worker-a.ts"]);
		git(deptWt.path, ["commit", "-m", "feat: worker unit A\n\nOrdon-Unit: wf-aa11bb22"]);
		writeFileSync(join(deptWt.path, "worker-a.ts"), "export const a = 1;\nexport const shared = 2;\n", "utf8");
		git(deptWt.path, ["add", "worker-a.ts"]);
		git(deptWt.path, ["commit", "-m", "feat: worker unit B\n\nOrdon-Unit: wf-cc33dd44"]);

		try {
			const primed = await prewarmDepartmentInspectJobsAsync({
				workflowHistoryPath: rt.paths.workflowHistory,
				getWfHistory: () => new Map(),
				jobs: [
					{
						targetDir: dir,
						deptRecord: deptWt,
						departmentName: "runtime",
						skipDependencyProbe: false,
					},
				],
				primeDirtyMemo: true,
			});
			expect(primed).toBe(1);

			// Async Boss `get_wf` path returns identical ready/dependency facts using the primed cache.
			const asyncCompact = await rt.getWfTextAsync("boss", { detail: "compact" });
			expect(asyncCompact).toContain("dept-runtime");
			expect(asyncCompact).toContain("2 ready units");
			const asyncReady = await rt.getWfTextAsync("boss", { section: "ready" });
			expect(asyncReady).toContain("wf-aa11bb22");
			expect(asyncReady).toContain("wf-cc33dd44");

			// Single-use dirty memo was consumed by `getWfTextAsync`, so a subsequent dirty edit is detected immediately.
			const dirtyFile = join(deptWt.path, "after-prewarm.ts");
			writeFileSync(dirtyFile, "export const dirty = true;\n", "utf8");
			const afterEdit = inspectDepartmentDeliveryUnits({
				targetDir: dir,
				deptRecord: deptWt,
				departmentName: "runtime",
			});
			expect(afterEdit.dirtyWorkingTree?.files).toContain("after-prewarm.ts");
			unlinkSync(dirtyFile);
		} finally {
			await disposeDeptInspectWorker();
		}
	});
});
