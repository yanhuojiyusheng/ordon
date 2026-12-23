import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.js";
import {
	DEFAULT_STALE_TMP_MS,
	MANAGED_TMP_MARKER,
	markManagedTempDir,
	sweepStaleTempDirs,
} from "../../src/project/tmp-cleanup.js";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { createWorktreeTool } from "../../src/tools/boss/worktree.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { createWorktree } from "../../src/workflow/worktree.js";
import { previewWorktreeIntegration } from "../../src/workflow/worktree-integration-preview.js";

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
	const dir = mkdtempSync(join(tmpdir(), "steward-integration-preview-"));
	tempDirs.push(dir);
	git(dir, ["init", "-b", "master"]);
	git(dir, ["config", "user.email", "test@example.com"]);
	git(dir, ["config", "user.name", "Test"]);
	writeFileSync(
		join(dir, "README.md"),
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
			"bot-line-3",
			"",
		].join("\n"),
	);
	writeFileSync(
		join(dir, "TASK-MODEL.md"),
		["# Task Model", "", "line-1", "line-2", "line-3", "line-4", "line-5", ""].join("\n"),
	);
	writeFileSync(join(dir, "extra.txt"), "initial\n");
	git(dir, ["add", "."]);
	git(dir, ["commit", "-m", "init"]);
	return dir;
}

describe("worktree show integration conflict preview (git merge-tree)", () => {
	it("distinguishes non-conflicting file overlap from true conflicts, simulates ordered combined merges, handles dirty worktrees, and leaves all checkouts untouched", () => {
		const dir = initRepo();
		const paths = stewardPaths(dir);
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
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Mgr", role: "manager", department: "eng" },
			{ name: "w1", codename: "Ada", role: "worker", department: "eng" },
			{ name: "w2", codename: "Bo", role: "worker", department: "eng" },
			{ name: "w_other", codename: "Other", role: "worker", department: "qa" },
		]);
		saveTeam(paths, team);

		const rt = new StewardRuntime({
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

	it("stamps its steward-preview-idx-* temp dir with the ownership marker so a crash leftover is reclaimable", () => {
		const dir = initRepo();
		const paths = stewardPaths(dir);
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
			const marked = join(isolatedTmp, "steward-preview-idx-crash");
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
			const createIdx = source.indexOf('mkdtempSync(join(tmpdir(), "steward-preview-idx-"))');
			const markIdx = source.indexOf("markManagedTempDir(tmpDir)");
			expect(createIdx, "steward-preview-idx-* temp dir creation must stay present").toBeGreaterThanOrEqual(0);
			expect(markIdx, "the temp dir must be marked via markManagedTempDir(tmpDir)").toBeGreaterThan(createIdx);
		} finally {
			if (prevTmpdir === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = prevTmpdir;
		}
	});
});
