import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ordonPaths } from "../../src/project/paths.js";
import {
	DEFAULT_STALE_TMP_MS,
	MANAGED_TMP_MARKER,
	markManagedTempDir,
	sweepStaleTempDirs,
} from "../../src/project/tmp-cleanup.js";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { createWorktreeTool } from "../../src/tools/boss/worktree.js";
import { OrdonRuntime } from "../../src/workflow/runtime.js";
import { createWorktree } from "../../src/workflow/worktree.js";
import { previewWorktreeIntegration } from "../../src/workflow/worktree-integration-preview.js";
import { copyTemplateRepoInto } from "../helpers/fixture.ts";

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

function initRepo(): string {
	const dir = mkdtempSync(join(tmpdir(), "ordon-integration-preview-"));
	tempDirs.push(dir);
	copyTemplateRepoInto(dir, {
		branch: "master",
		files: {
			"README.md": [
				"# Project",
				"",
				"## Top Section",
				"top-line-1",
				"top-line-2",
				"top-line-3",
				"",
				"## Middle Section",
				"mid-line-1",
				"mid-line-2",
				"mid-line-3",
				"",
				"## Bottom Section",
				"bot-line-1",
				"bot-line-2",
				"bot-line-3",
				"",
			].join("\n"),
			"TASK-MODEL.md": ["# Task Model", "", "line-1", "line-2", "line-3", "line-4", "line-5", ""].join("\n"),
			"extra.txt": "initial\n",
		},
		userEmail: "test@example.com",
		userName: "Test",
		commitMessage: "init",
	});
	return dir;
}

describe("worktree show integration conflict preview (git merge-tree)", () => {
	it("distinguishes non-conflicting file overlap from true conflicts, simulates ordered combined merges, handles dirty worktrees, and leaves all checkouts untouched", () => {
		const dir = initRepo();
		const paths = ordonPaths(dir);
		ensureDirs(paths);

		// Create 4 worktrees off initial commit.
		const wt1 = createWorktree({ root: dir, taskId: "wf-001", owner: "w1" });
		const wt2 = createWorktree({ root: dir, taskId: "wf-002", owner: "w2" });
		const wt3 = createWorktree({ root: dir, taskId: "wf-003", owner: "w3" });
		const wt4 = createWorktree({ root: dir, taskId: "wf-004", owner: "w4" });

		// Base branch advances touching README.md top section AND TASK-MODEL.md line-2.
		writeFileSync(
			join(dir, "README.md"),
			[
				"# Project",
				"",
				"## Top Section",
				"top-line-1-from-master",
				"top-line-2",
				"top-line-3",
				"",
				"## Middle Section",
				"mid-line-1",
				"mid-line-2",
				"mid-line-3",
				"",
				"## Bottom Section",
				"bot-line-1",
				"bot-line-2",
				"bot-line-3",
				"",
			].join("\n"),
		);
		writeFileSync(
			join(dir, "TASK-MODEL.md"),
			["# Task Model", "", "line-1", "line-2-from-master", "line-3", "line-4", "line-5", ""].join("\n"),
		);
		git(dir, ["add", "README.md", "TASK-MODEL.md"]);
		git(dir, ["commit", "-m", "master updates README top and TASK-MODEL line 2"]);
		const baseHeadBefore = git(dir, ["rev-parse", "HEAD"]);

		// wf-001: edits extra.txt (clean, 0 overlapping files with master) — left UNCOMMITTED (dirty worktree)!
		writeFileSync(join(wt1.path, "extra.txt"), "updated-by-wf-001\n");
		writeFileSync(join(wt1.path, "untracked-from-wf1.txt"), "brand-new\n");

		// wf-002: edits README.md bottom section (overlaps master on README.md, but disjoint lines -> CLEAN with 1 overlapping file!)
		writeFileSync(
			join(wt2.path, "README.md"),
			[
				"# Project",
				"",
				"## Top Section",
				"top-line-1",
				"top-line-2",
				"top-line-3",
				"",
				"## Middle Section",
				"mid-line-1",
				"mid-line-2",
				"mid-line-3",
				"",
				"## Bottom Section",
				"bot-line-1",
				"bot-line-2",
				"bot-line-3-from-wf2",
				"",
			].join("\n"),
		);
		git(wt2.path, ["add", "README.md"]);
		git(wt2.path, ["commit", "-m", "wf-002 edits README bottom"]);

		// wf-003: edits README.md bottom section on the EXACT same line as wf-002 (CLEAN individually vs master,
		// EXCEPT also edits TASK-MODEL.md line-2 -> CONFLICT against master AND against wf-002!).
		writeFileSync(
			join(wt3.path, "README.md"),
			[
				"# Project",
				"",
				"## Top Section",
				"top-line-1",
				"top-line-2",
				"top-line-3",
				"",
				"## Middle Section",
				"mid-line-1",
				"mid-line-2",
				"mid-line-3",
				"",
				"## Bottom Section",
				"bot-line-1",
				"bot-line-2",
				"bot-line-3-from-wf3",
				"",
			].join("\n"),
		);
		writeFileSync(
			join(wt3.path, "TASK-MODEL.md"),
			["# Task Model", "", "line-1", "line-2-from-wf3", "line-3", "line-4", "line-5", ""].join("\n"),
		);
		git(wt3.path, ["add", "README.md", "TASK-MODEL.md"]);
		git(wt3.path, ["commit", "-m", "wf-003 edits README bottom and TASK-MODEL line 2"]);

		// wf-004: edits README.md middle section (overlaps master AND wf-002 on README.md, yet disjoint lines -> CLEAN!).
		writeFileSync(
			join(wt4.path, "README.md"),
			[
				"# Project",
				"",
				"## Top Section",
				"top-line-1",
				"top-line-2",
				"top-line-3",
				"",
				"## Middle Section",
				"mid-line-1",
				"mid-line-2-from-wf4",
				"mid-line-3",
				"",
				"## Bottom Section",
				"bot-line-1",
				"bot-line-2",
				"bot-line-3",
				"",
			].join("\n"),
		);
		git(wt4.path, ["add", "README.md"]);
		git(wt4.path, ["commit", "-m", "wf-004 edits README middle"]);

		const wt1HeadBefore = git(wt1.path, ["rev-parse", "HEAD"]);
		const wt1StatusBefore = git(wt1.path, ["status", "--porcelain=v1"]);
		const baseStatusBefore = git(dir, ["status", "--porcelain=v1"]);

		const preview = previewWorktreeIntegration({
			targetDir: dir,
			items: [
				{ id: "wf-001", record: wt1 },
				{ id: "wf-002", record: wt2 },
				{ id: "wf-003", record: wt3 },
				{ id: "wf-004", record: wt4 },
			],
		});

		expect(preview.ok).toBe(true);
		expect(preview.verdict).toBe("conflict");
		expect(preview.mode).toBe("squash");
		expect(preview.baseBranch).toBe("master");
		expect(preview.baseHead).toBe(baseHeadBefore);
		expect(preview.baseDirty).toBe(false);

		// Individual checks against master
		expect(preview.individual[0]).toMatchObject({ id: "wf-001", status: "clean", overlappingFiles: [], dirty: true });
		expect(preview.individual[1]).toMatchObject({ id: "wf-002", status: "clean", overlappingFiles: ["README.md"] });
		expect(preview.individual[2]).toMatchObject({ id: "wf-003", status: "conflict", conflictingFiles: ["TASK-MODEL.md"] });
		expect(preview.individual[3]).toMatchObject({ id: "wf-004", status: "clean", overlappingFiles: ["README.md"] });

		// Sequential combined simulation: wf-001 -> wf-002 CLEAN, wf-002 -> wf-003 CONFLICT (both README.md & TASK-MODEL.md!),
		// then continues from wf-002 -> wf-004 CLEAN (proving clean mergeable subset [wf-001, wf-002, wf-004])!
		expect(preview.combined).toHaveLength(3);
		expect(preview.combined[0]).toMatchObject({ fromLabel: "wf-001", toId: "wf-002", status: "clean" });
		expect(preview.combined[1]).toMatchObject({ fromLabel: "wf-002", toId: "wf-003", status: "conflict" });
		expect(preview.combined[1]!.conflictingFiles).toEqual(expect.arrayContaining(["README.md", "TASK-MODEL.md"]));
		expect(preview.combined[2]).toMatchObject({ fromLabel: "wf-002", toId: "wf-004", status: "clean" });

		expect(preview.cleanOrder).toEqual(["wf-001", "wf-002", "wf-004"]);
		expect(preview.heldBack).toEqual(["wf-003"]);

		// Rendered report explicitly states simulation mode, base@sha, exact target order, and unified tri-state verdict.
		expect(preview.text).toContain("[INTEGRATION PREVIEW]");
		expect(preview.text).toContain("Preview: branch (squash)");
		expect(preview.text).toContain(`Base: master@${baseHeadBefore.slice(0, 8)}`);
		expect(preview.text).toContain("Targets: wf-001 → wf-002 → wf-003 → wf-004");
		expect(preview.text).toContain("Result: CONFLICT");
		expect(preview.text).toMatch(/wf-001\s+CLEAN/);
		expect(preview.text).toMatch(/wf-002\s+CLEAN \(1 overlapping file\)/);
		expect(preview.text).toMatch(/wf-003\s+CONFLICT/);
		expect(preview.text).toContain("TASK-MODEL.md");
		expect(preview.text).toContain("Combined integration:");
		expect(preview.text).toContain("wf-001 → wf-002");
		expect(preview.text).toContain("wf-002 → wf-003");
		expect(preview.text).toContain("wf-002 → wf-004");
		expect(preview.text).toContain("Clean subset in order: wf-001 → wf-002 → wf-004 (hold back: wf-003)");

		// Zero side effects: neither master nor dirty wt1 was mutated!
		expect(git(dir, ["rev-parse", "HEAD"])).toBe(baseHeadBefore);
		expect(git(dir, ["status", "--porcelain=v1"])).toBe(baseStatusBefore);
		expect(git(wt1.path, ["rev-parse", "HEAD"])).toBe(wt1HeadBefore);
		expect(git(wt1.path, ["status", "--porcelain=v1"])).toBe(wt1StatusBefore);
	});

	it("catches pairwise sibling conflict even when each branch is CLEAN individually against base, and works via Boss tool and Manager RPC", async () => {
		const dir = initRepo();
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Mgr", role: "manager", department: "eng" },
			{ name: "w1", codename: "Ada", role: "worker", department: "eng" },
			{ name: "w2", codename: "Bo", role: "worker", department: "eng" },
			{ name: "w_other", codename: "Other", role: "worker", department: "qa" },
		]);
		saveTeam(paths, team);

		const rt = new OrdonRuntime({
			cwd: dir,
			deliverToBoss: () => true,
			idleCoalesceMs: 0,
			useConfigNotifyCoalesce: false,
		});
		runtimes.push(rt);

		// Create two sibling worktrees off master (both clean individually vs master, conflicting with each other on extra.txt!)
		const wtA = createWorktree({ root: dir, taskId: "wf-a", owner: "w1", department: "eng" });
		const wtB = createWorktree({ root: dir, taskId: "wf-b", owner: "w2", department: "eng" });
		const wtOther = createWorktree({ root: dir, taskId: "wf-other", owner: "w_other", department: "qa" });
		writeFileSync(join(wtA.path, "extra.txt"), "branch-A-value\n");
		git(wtA.path, ["add", "extra.txt"]);
		git(wtA.path, ["commit", "-m", "wf-a edits extra.txt"]);

		writeFileSync(join(wtB.path, "extra.txt"), "branch-B-value\n");
		git(wtB.path, ["add", "extra.txt"]);
		git(wtB.path, ["commit", "-m", "wf-b edits extra.txt"]);

		writeFileSync(join(wtOther.path, "other.txt"), "qa-only\n");
		git(wtOther.path, ["add", "other.txt"]);
		git(wtOther.path, ["commit", "-m", "wf-other edits other.txt"]);

		// 1) Boss worktree tool: both wf-a and wf-b are CLEAN individually, but wf-a -> wf-b CONFLICTS on extra.txt!
		const bossTool = createWorktreeTool(() => rt);
		const res = await bossTool.execute(
			"tc-1",
			{ action: "show", ids: ["wf-a", "wf-b"], integration: true },
			undefined,
			undefined,
			{} as never,
		);
		expect(res.isError).toBe(false);
		const text = res.content[0]?.type === "text" ? res.content[0].text : "";
		expect(text).toContain("wf-a      CLEAN");
		expect(text).toContain("wf-b      CLEAN");
		expect(text).toContain("wf-a → wf-b");
		expect(text).toContain("CONFLICT");
		expect(text).toContain("extra.txt");
		expect(res.details).toMatchObject({
			ok: true,
			action: "show",
			integration: true,
			cleanOrder: ["wf-a"],
			heldBack: ["wf-b"],
		});

		// 2) Boss tool validation: integration is refused on non-show actions and when combined with diff pagination flags.
		const badAction = await bossTool.execute(
			"tc-2",
			{ action: "list", integration: true },
			undefined,
			undefined,
			{} as never,
		);
		expect(badAction.isError).toBe(true);
		const badCombo = await bossTool.execute(
			"tc-3",
			{ action: "show", id: "wf-a", integration: true, detail: "full" },
			undefined,
			undefined,
			{} as never,
		);
		expect(badCombo.isError).toBe(true);

		// 3) Manager RPC: eng manager can preview wf-a + wf-b, and is refused out-of-department wf-other!
		const m1 = rt.reload().members.m1!;
		const mgrPreview = await rt.handleMemberRpc("m1", {
			kind: "worktree",
			requestId: "req-mgr-preview-1",
			generation: m1.generation ?? 1,
			action: "show",
			taskIds: ["wf-a", "wf-b"],
			integration: true,
		});
		expect(mgrPreview.ok, mgrPreview.text).toBe(true);
		expect(mgrPreview.text).toContain("wf-a → wf-b");
		expect(mgrPreview.text).toContain("CONFLICT");

		const mgrCrossDept = await rt.handleMemberRpc("m1", {
			kind: "worktree",
			requestId: "req-mgr-preview-2",
			generation: m1.generation ?? 1,
			action: "show",
			taskIds: ["wf-a", "wf-other"],
			integration: true,
		});
		expect(mgrCrossDept.ok).toBe(false);
		expect(mgrCrossDept.text).toContain("Result: UNKNOWN");
		expect(mgrCrossDept.text).toContain("UNKNOWN:");
	});

	it("stamps its ordon-preview-idx-* temp dir with the ownership marker so a crash leftover is reclaimable", () => {
		const dir = initRepo();
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const wt = createWorktree({ root: dir, taskId: "wf-dirty", owner: "w1" });
		writeFileSync(join(wt.path, "extra.txt"), "dirty edit\n");

		const isolatedTmp = mkdtempSync(join(tmpdir(), "preview-idx-tmpdir-"));
		tempDirs.push(isolatedTmp);
		const prevTmpdir = process.env.TMPDIR;
		try {
			process.env.TMPDIR = isolatedTmp;
			const preview = previewWorktreeIntegration({
				targetDir: dir,
				items: [{ id: "wf-dirty", record: wt }],
			});
			expect(preview.ok).toBe(true);
			expect(preview.individual[0]).toMatchObject({ id: "wf-dirty", status: "clean", dirty: true });
			expect(readdirSync(isolatedTmp), "normal completion must remove its temp directory").toEqual([]);

			// Simulated crash residue: mkdtemp dir + ownership marker, no process left to clean it.
			const marked = join(isolatedTmp, "ordon-preview-idx-crash");
			mkdirSync(marked);
			writeFileSync(join(marked, "index"), "", "utf8");
			markManagedTempDir(marked);
			const oldSec = (Date.now() - DEFAULT_STALE_TMP_MS - 60_000) / 1000;
			utimesSync(join(marked, MANAGED_TMP_MARKER), oldSec, oldSec);
			utimesSync(join(marked, "index"), oldSec, oldSec);
			utimesSync(marked, oldSec, oldSec);
			const swept = sweepStaleTempDirs({ baseDir: isolatedTmp, maxDurationMs: 5_000 });
			expect(swept.removed, `marked crash leftover must be reclaimed: ${JSON.stringify(swept)}`).toContain(marked);
			expect(existsSync(marked)).toBe(false);

			// Static guard: the ownership marker must be stamped right after mkdtempSync, otherwise a killed
			// process leaves an unmarked directory that sweepStaleTempDirs deliberately refuses to reclaim.
			const source = readFileSync(
				fileURLToPath(new URL("../../src/workflow/worktree-integration-preview.ts", import.meta.url)),
				"utf8",
			);
			const createIdx = source.indexOf('mkdtempSync(join(tmpdir(), "ordon-preview-idx-"))');
			const markIdx = source.indexOf("markManagedTempDir(tmpDir)");
			expect(createIdx, "ordon-preview-idx-* temp dir creation must stay present").toBeGreaterThanOrEqual(0);
			expect(markIdx, "the temp dir must be marked via markManagedTempDir(tmpDir)").toBeGreaterThan(createIdx);
		} finally {
			if (prevTmpdir === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = prevTmpdir;
		}
	});

	it("reports an incoming branch that would overwrite an ignored local target file as CONFLICT without mutating the target", () => {
		const dir = initRepo();
		writeFileSync(join(dir, ".gitignore"), "local.txt\nfoo\n");
		git(dir, ["add", ".gitignore"]);
		git(dir, ["commit", "-m", "ignore local file"]);
		const wtIgnored = createWorktree({ root: dir, taskId: "wf-ignored-overwrite", owner: "w1" });
		writeFileSync(join(dir, "local.txt"), "user\n");
		writeFileSync(join(dir, "foo"), "user-foo\n");
		rmSync(join(wtIgnored.path, ".gitignore"));
		writeFileSync(join(wtIgnored.path, "local.txt"), "incoming\n");
		mkdirSync(join(wtIgnored.path, "foo"), { recursive: true });
		writeFileSync(join(wtIgnored.path, "foo", "bar"), "incoming\n");
		git(wtIgnored.path, ["add", "-A"]);
		git(wtIgnored.path, ["commit", "-m", "incoming local"]);
		for (const strategy of [undefined, "no-ff", "linear"] as const) {
			const preview = previewWorktreeIntegration({
				targetDir: dir,
				items: [{ id: wtIgnored.taskId, record: wtIgnored }],
				...(strategy ? { strategy } : {}),
			});
			expect(preview.verdict, `preview (${strategy ?? "squash"}) must not claim CLEAN`).toBe("conflict");
			expect(preview.individual[0]).toMatchObject({ id: wtIgnored.taskId, status: "conflict" });
			expect(preview.individual[0]!.conflictingFiles).toEqual(expect.arrayContaining(["local.txt", "foo"]));
			expect(preview.heldBack).toContain(wtIgnored.taskId);
			expect(preview.text).toContain("CONFLICT");
			expect(preview.text).toContain("local.txt");
			expect(readFileSync(join(dir, "local.txt"), "utf8"), "preview must not touch the local file").toBe("user\n");
			expect(lstatSync(join(dir, "foo")).isFile(), "preview must not replace the local file foo").toBeTruthy();
		}
	});

	it("reports an incoming file that would replace an ignored local directory as CONFLICT across strategies", () => {
		const dir = initRepo();
		writeFileSync(join(dir, ".gitignore"), "foo/\n");
		git(dir, ["add", ".gitignore"]);
		git(dir, ["commit", "-m", "ignore foo directory"]);
		const wtIgnored = createWorktree({ root: dir, taskId: "wf-reverse-overwrite", owner: "w1" });
		mkdirSync(join(dir, "foo"), { recursive: true });
		writeFileSync(join(dir, "foo", "bar"), "user-bar\n");
		writeFileSync(join(wtIgnored.path, "foo"), "incoming\n");
		git(wtIgnored.path, ["add", "-f", "foo"]);
		git(wtIgnored.path, ["commit", "-m", "incoming foo file"]);
		for (const strategy of [undefined, "no-ff", "linear"] as const) {
			const preview = previewWorktreeIntegration({
				targetDir: dir,
				items: [{ id: wtIgnored.taskId, record: wtIgnored }],
				...(strategy ? { strategy } : {}),
			});
			expect(preview.verdict, `preview (${strategy ?? "squash"}) must flag reverse overwrite`).toBe("conflict");
			expect(preview.individual[0]).toMatchObject({ id: wtIgnored.taskId, status: "conflict" });
			expect(preview.individual[0]!.conflictingFiles).toContain("foo/bar");
			expect(preview.heldBack).toContain(wtIgnored.taskId);
			expect(preview.text).toContain("foo/bar");
			expect(readFileSync(join(dir, "foo", "bar"), "utf8"), "preview must not touch foo/bar").toBe("user-bar\n");
		}
	});

	it("keeps same-directory sibling additions clean while preserving the ignored file", () => {
		const dir = initRepo();
		writeFileSync(join(dir, ".gitignore"), "foo/\n");
		git(dir, ["add", ".gitignore"]);
		git(dir, ["commit", "-m", "ignore foo directory"]);
		const wtIgnored = createWorktree({ root: dir, taskId: "wf-same-dir", owner: "w1" });
		mkdirSync(join(dir, "foo"), { recursive: true });
		writeFileSync(join(dir, "foo", "bar"), "user-bar\n");
		mkdirSync(join(wtIgnored.path, "foo"), { recursive: true });
		writeFileSync(join(wtIgnored.path, "foo", "other"), "incoming\n");
		git(wtIgnored.path, ["add", "-f", "foo/other"]);
		git(wtIgnored.path, ["commit", "-m", "incoming sibling"]);
		const preview = previewWorktreeIntegration({
			targetDir: dir,
			items: [{ id: wtIgnored.taskId, record: wtIgnored }],
		});
		expect(preview.verdict).toBe("clean");
		expect(preview.individual[0]).toMatchObject({ id: wtIgnored.taskId, status: "clean" });
		expect(readFileSync(join(dir, "foo", "bar"), "utf8"), "preview must preserve foo/bar").toBe("user-bar\n");
	});
});

describe("worktree integration preview/snapshot nested department targets", () => {
	it("resolves sibling sub-department batch previews/snapshots against the shared parent department worktree (no-ff), refuses mixed targets, and keeps explicit targetDir first", async () => {
		const dir = initRepo();
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		// Files shared by the parent department branch and its sub-departments.
		writeFileSync(join(dir, "x.ts"), "export const x = 1;\n");
		writeFileSync(join(dir, "y.ts"), "export const y = 1;\n");
		writeFileSync(join(dir, "z.ts"), "export const z = 1;\n");
		git(dir, ["add", "x.ts", "y.ts", "z.ts"]);
		git(dir, ["commit", "-m", "add nested fixture files"]);

		const parent = createWorktree({
			root: dir,
			taskId: "dept-parent",
			kind: "department",
			department: "parent",
			owner: "mp",
			assigner: "boss",
		});
		const deptA = createWorktree({
			root: dir,
			baseDir: parent.path,
			parentTaskId: parent.taskId,
			taskId: "dept-a",
			kind: "department",
			department: "a",
			owner: "ma",
			assigner: "mp",
		});
		const deptB = createWorktree({
			root: dir,
			baseDir: parent.path,
			parentTaskId: parent.taskId,
			taskId: "dept-b",
			kind: "department",
			department: "b",
			owner: "mb",
			assigner: "mp",
		});
		const deptC = createWorktree({
			root: dir,
			baseDir: parent.path,
			parentTaskId: parent.taskId,
			taskId: "dept-c",
			kind: "department",
			department: "c",
			owner: "mc",
			assigner: "mp",
		});

		// Parent department main branch advances x.ts; dept-a conflicts with it, dept-b/dept-c stay clean.
		writeFileSync(join(parent.path, "x.ts"), "export const x = 2; // parent\n");
		git(parent.path, ["add", "x.ts"]);
		git(parent.path, ["commit", "-m", "parent edits x.ts"]);
		const parentBranch = git(parent.path, ["rev-parse", "--abbrev-ref", "HEAD"]);
		const parentHead = git(parent.path, ["rev-parse", "HEAD"]);

		writeFileSync(join(deptA.path, "x.ts"), "export const x = 3; // dept-a\n");
		git(deptA.path, ["add", "x.ts"]);
		git(deptA.path, ["commit", "-m", "dept-a edits x.ts"]);
		writeFileSync(join(deptB.path, "y.ts"), "export const y = 2; // dept-b\n");
		git(deptB.path, ["add", "y.ts"]);
		git(deptB.path, ["commit", "-m", "dept-b edits y.ts"]);
		writeFileSync(join(deptC.path, "z.ts"), "export const z = 2; // dept-c\n");
		git(deptC.path, ["add", "z.ts"]);
		git(deptC.path, ["commit", "-m", "dept-c edits z.ts"]);

		const rt = new OrdonRuntime({
			cwd: dir,
			deliverToBoss: () => true,
			idleCoalesceMs: 0,
			useConfigNotifyCoalesce: false,
		});
		runtimes.push(rt);

		// 1) Single-id preview targets the parent department worktree with the nested no-ff strategy.
		const single = rt.previewWorktreeIntegration(["dept-a"]);
		expect(single.verdict).toBe("conflict");
		expect(single.mode).toBe("no-ff");
		expect(single.baseBranch).toBe(parentBranch);
		expect(single.baseHead).toBe(parentHead);

		// 2) The batch preview of two sibling sub-departments uses the SAME target/strategy (not the root repo).
		const batch = rt.previewWorktreeIntegration(["dept-a", "dept-b"]);
		expect(batch.verdict).toBe("conflict");
		expect(batch.mode).toBe("no-ff");
		expect(batch.baseBranch).toBe(parentBranch);
		expect(batch.baseHead).toBe(parentHead);
		expect(batch.individual.find((item) => item.id === "dept-a")).toMatchObject({ status: "conflict" });
		expect(batch.individual.find((item) => item.id === "dept-b")).toMatchObject({ status: "clean" });
		expect(batch.heldBack).toEqual(["dept-a"]);

		// 3) The Boss tool path (no explicit targetDir) reaches the same nested target/strategy.
		const bossTool = createWorktreeTool(() => rt);
		const shown = await bossTool.execute(
			"tc-nested-1",
			{ action: "show", ids: ["dept-a", "dept-b"], integration: true },
			undefined,
			undefined,
			{} as never,
		);
		expect(shown.isError).toBe(false);
		expect(shown.details).toMatchObject({ verdict: "conflict", mode: "no-ff", baseBranch: parentBranch });

		// 4) Snapshots of two clean siblings materialize against the parent department branch (same target).
		const cleanSnap = rt.createIntegrationSnapshot(["dept-b", "dept-c"], { owner: "boss" });
		expect(cleanSnap.ok, cleanSnap.message).toBe(true);
		expect(cleanSnap.preview.baseBranch).toBe(parentBranch);
		expect(cleanSnap.preview.mode).toBe("no-ff");
		expect(cleanSnap.record?.parentPath).toBe(parent.path);
		expect(cleanSnap.record?.base).toBe(parentBranch);
		const snapPath = cleanSnap.record?.path ?? "";
		expect(readFileSync(join(snapPath, "y.ts"), "utf8")).toContain("dept-b");
		expect(readFileSync(join(snapPath, "z.ts"), "utf8")).toContain("dept-c");

		// A conflicting sibling pair is refused as CONFLICT against the parent branch, not misreported as CLEAN on master.
		const conflictSnap = rt.createIntegrationSnapshot(["dept-a", "dept-b"], { owner: "boss" });
		expect(conflictSnap.ok).toBe(false);
		expect(conflictSnap.preview.verdict).toBe("conflict");
		expect(conflictSnap.preview.baseBranch).toBe(parentBranch);

		// 5) Mixed targets (nested sub-department + root worktree) are refused fail-closed instead of comparing against root.
		createWorktree({ root: dir, taskId: "wf-root", owner: "w1" });
		const mixed = rt.previewWorktreeIntegration(["dept-b", "wf-root"]);
		expect(mixed.ok).toBe(false);
		expect(mixed.verdict).toBe("unknown");
		expect(mixed.error ?? "").toContain("Refused:");
		expect(mixed.error ?? "").toContain("separate batches");
		expect(mixed.error ?? "").toContain("dept-b → ");
		expect(mixed.error ?? "").toContain("wf-root → ");
		// The refusal must not suggest the internal-only `targetDir` option (no public worktree tool exposes it).
		expect(mixed.error ?? "").not.toContain("targetDir");
		expect(mixed.text).toContain("Result: UNKNOWN");
		const mixedSnap = rt.createIntegrationSnapshot(["dept-b", "wf-root"], { owner: "boss" });
		expect(mixedSnap.ok).toBe(false);
		expect(mixedSnap.preview.verdict).toBe("unknown");
		expect(mixedSnap.message).toContain("separate batches");
		expect(mixedSnap.message).not.toContain("targetDir");

		// 6) An explicit targetDir still wins over the resolved parent target (both the parent and the root repo).
		const explicitParent = rt.previewWorktreeIntegration(["dept-a", "dept-b"], { targetDir: parent.path });
		expect(explicitParent.verdict).toBe("conflict");
		expect(explicitParent.mode).toBe("no-ff");
		expect(explicitParent.baseBranch).toBe(parentBranch);
		const explicitRoot = rt.previewWorktreeIntegration(["dept-a", "dept-b"], { targetDir: dir });
		expect(explicitRoot.verdict).toBe("clean");
		expect(explicitRoot.mode).toBe("squash");
		expect(explicitRoot.baseBranch).toBe("master");
		// Nested target + explicit squash is still refused (same judgement as the real merge and single-id previews).
		const nestedSquash = rt.previewWorktreeIntegration(["dept-a", "dept-b"], { targetDir: parent.path, strategy: "squash" });
		expect(nestedSquash.ok).toBe(false);
		expect(nestedSquash.verdict).toBe("unknown");
		expect(nestedSquash.error ?? "").toContain("squash");
	});
});

describe("worktree integration preview of a child worktree cut from a parent pipeline worktree", () => {
	it("targets the parent pipeline worktree with no-ff, refuses mixing it with the root-based parent, and snapshots against the parent branch", () => {
		const dir = initRepo();
		const paths = ordonPaths(dir);
		ensureDirs(paths);

		const parent = createWorktree({ root: dir, taskId: "wf-parent", owner: "w1" });
		const child = createWorktree({
			root: dir,
			baseDir: parent.path,
			parentTaskId: "wf-parent",
			taskId: "wf-child",
			owner: "w1",
		});
		// Parent pipeline worktree advances x.ts after the child was cut; the child edits the same line -> conflict against the parent.
		writeFileSync(join(parent.path, "x.ts"), "export const x = 2; // parent pipeline\n");
		git(parent.path, ["add", "x.ts"]);
		git(parent.path, ["commit", "-m", "parent pipeline edits x.ts"]);
		const parentBranch = git(parent.path, ["rev-parse", "--abbrev-ref", "HEAD"]);
		const parentHead = git(parent.path, ["rev-parse", "HEAD"]);
		writeFileSync(join(child.path, "x.ts"), "export const x = 3; // child\n");
		git(child.path, ["add", "x.ts"]);
		git(child.path, ["commit", "-m", "child edits x.ts"]);

		const rt = new OrdonRuntime({
			cwd: dir,
			deliverToBoss: () => true,
			idleCoalesceMs: 0,
			useConfigNotifyCoalesce: false,
		});
		runtimes.push(rt);

		const single = rt.previewWorktreeIntegration(["wf-child"]);
		expect(single.verdict).toBe("conflict");
		expect(single.mode).toBe("no-ff");
		expect(single.baseBranch).toBe(parentBranch);
		expect(single.baseHead).toBe(parentHead);
		expect(single.individual[0]).toMatchObject({ id: "wf-child", status: "conflict", conflictingFiles: ["x.ts"] });

		// Mixing the child (parent pipeline target) with its root-based parent worktree is refused fail-closed.
		const mixed = rt.previewWorktreeIntegration(["wf-child", "wf-parent"]);
		expect(mixed.ok).toBe(false);
		expect(mixed.verdict).toBe("unknown");
		expect(mixed.error ?? "").toContain("separate batches");
		expect(mixed.error ?? "").not.toContain("targetDir");

		// Snapshot refuses the conflict against the parent branch instead of misreporting CLEAN against master.
		const snap = rt.createIntegrationSnapshot(["wf-child"], { owner: "boss" });
		expect(snap.ok).toBe(false);
		expect(snap.preview.verdict).toBe("conflict");
		expect(snap.preview.baseBranch).toBe(parentBranch);
	});
});
