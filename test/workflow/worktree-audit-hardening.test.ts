import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sweepStaleTempDirs } from "../../src/project/tmp-cleanup.js";
import { markManagedTempDir } from "../../src/project/tmp-owner.ts";
import { inspectDepartmentDeliveryUnits } from "../../src/workflow/dept-unit-inspect.ts";
import { verifyLinkedWorktreeGitIntegrity } from "../../src/workflow/worktree-git-state.ts";
import { listChangedFiles } from "../../src/workflow/worktree-show.js";
import { exportWorktreeToBranch, validateExportBranchName } from "../../src/workflow/worktree/merge.js";
import { projectWorktreeNodeModules } from "../../src/workflow/worktree/node-modules.js";
import { createWorktree, syncWorktree } from "../../src/workflow/worktree.js";
import { freshTemplateRepo } from "../helpers/fixture.ts";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("worktree git integrity, exportBranch, delivery units, and P2 hardening", () => {
	it("rejects spoofed .git directory inside department worktree and legacy .ordon worktree paths", () => {
		const root = mkdtempSync(join(tmpdir(), "ordon-git-integrity-"));
		try {
			mkdirSync(join(root, ".git"), { recursive: true });
			const deptWt = join(root, ".pi", "ordon", "teams", "t1", "departments", "dept-eng", "worktree");
			mkdirSync(join(deptWt, ".git"), { recursive: true });
			const deptCheck = verifyLinkedWorktreeGitIntegrity(deptWt);
			expect(deptCheck.ok).toBe(false);

			const legacyWt = join(root, ".ordon", "worktrees", "wf-123456");
			mkdirSync(join(legacyWt, ".git"), { recursive: true });
			const legacyCheck = verifyLinkedWorktreeGitIntegrity(legacyWt);
			expect(legacyCheck.ok).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects default-team 'ordon/' prefix in exportBranch and parents synced squash exports on reviewBaseOf", () => {
		const repo = freshTemplateRepo("ordon-export-hardening", {
			branch: "master",
			files: { "a.txt": "v1\n", "upstream.txt": "u1\n" },
			userEmail: "test@example.com",
			userName: "Test",
			commitMessage: "init",
		});

		expect(validateExportBranchName(repo, "ordon/fix-1").ok).toBe(false);
		expect(validateExportBranchName(repo, "ordon-team/t1/fix-1").ok).toBe(false);
		expect(validateExportBranchName(repo, "feat/fix-1").ok).toBe(true);

		const wt = createWorktree({ root: repo, taskId: "wf-exp1", teamName: "default" });
		// Advance master with an unrelated upstream commit and sync worktree to it.
		writeFileSync(join(repo, "upstream.txt"), "u2-upstream\n", "utf8");
		git(repo, ["add", "upstream.txt"]);
		git(repo, ["commit", "-m", "upstream change"]);
		const upstreamHead = git(repo, ["rev-parse", "HEAD"]);

		const synced = syncWorktree(wt);
		expect(synced.ok).toBe(true);

		// Make the workflow's own change inside the synced worktree.
		writeFileSync(join(wt.path, "a.txt"), "v2-workflow\n", "utf8");
		git(wt.path, ["add", "a.txt"]);
		git(wt.path, ["commit", "-m", "workflow change"]);

		const exported = exportWorktreeToBranch(wt, "feat/clean-pr", { strategy: "squash", message: "feat: clean pr" });
		expect(exported.ok).toBe(true);
		if (!exported.ok) return;

		// Parent of exported squash commit must be the synced upstream HEAD (not stale creation-time baseCommit).
		const parentSha = git(repo, ["rev-parse", "refs/heads/feat/clean-pr^1"]);
		expect(parentSha).toBe(upstreamHead);
		// Diff of exported commit must contain ONLY a.txt (not upstream.txt!).
		const changed = git(repo, ["diff", "--name-only", `${parentSha}..refs/heads/feat/clean-pr`]);
		expect(changed).toBe("a.txt");
	});

	it("does not mark round-2 rework with the same Ordon-Unit trailer as already landed when its diff is not on base", () => {
		const repo = freshTemplateRepo("ordon-rework-unit-landed", {
			branch: "master",
			files: { "f.ts": "export const v = 0;\n" },
			userEmail: "test@example.com",
			userName: "Test",
			commitMessage: "init",
		});

		const deptWt = createWorktree({
			root: repo,
			taskId: "dept-eng",
			kind: "department",
			department: "eng",
			teamName: "default",
		});
		// Round 1 produced sha1 on dept branch and landed as t1 on master with a landing receipt.
		writeFileSync(join(deptWt.path, "f.ts"), "export const v = 1;\n", "utf8");
		git(deptWt.path, ["add", "f.ts"]);
		git(deptWt.path, ["commit", "-m", "round 1\n\nOrdon-Unit: wf-rework1"]);
		const round1Sha = git(deptWt.path, ["rev-parse", "HEAD"]);

		writeFileSync(join(repo, "f.ts"), "export const v = 1;\n", "utf8");
		git(repo, ["add", "f.ts"]);
		git(repo, ["commit", "-m", "round 1\n\nOrdon-Unit: wf-rework1"]);
		const round1Target = git(repo, ["rev-parse", "HEAD"]);

		// Case A: dept branch reset/re-created on base without round1Sha, carrying a new rework commit sha2
		// while deptRecord.landings records round1Sha -> round1Target for wf-rework1.
		git(deptWt.path, ["reset", "--hard", "HEAD~1"]);
		writeFileSync(join(deptWt.path, "round2.ts"), "export const r2 = true;\n", "utf8");
		git(deptWt.path, ["add", "round2.ts"]);
		git(deptWt.path, ["commit", "-m", "round 2 rework\n\nOrdon-Unit: wf-rework1"]);

		const reportWithReceipt = inspectDepartmentDeliveryUnits({
			targetDir: repo,
			deptRecord: {
				...deptWt,
				landings: [
					{
						unitId: "wf-rework1",
						scope: "unit",
						sourceCommit: round1Sha,
						targetCommit: round1Target,
						targetBranch: "master",
						strategy: "linear",
						at: Date.now(),
					},
				],
			},
			departmentName: "eng",
		});
		expect(reportWithReceipt.ok).toBe(true);
		expect(reportWithReceipt.readyUnits.some((u) => u.unitId === "wf-rework1")).toBe(true);
		expect(reportWithReceipt.landedUnits.some((u) => u.unitId === "wf-rework1")).toBe(false);

		// Case B: dept branch synced with master (so round1Target is an ancestor of round2), even with no landing receipts.
		git(deptWt.path, ["reset", "--hard", round1Target]);
		writeFileSync(join(deptWt.path, "round2-after-sync.ts"), "export const r2s = true;\n", "utf8");
		git(deptWt.path, ["add", "round2-after-sync.ts"]);
		git(deptWt.path, ["commit", "-m", "round 2 after sync\n\nOrdon-Unit: wf-rework1"]);

		const reportAfterSync = inspectDepartmentDeliveryUnits({
			targetDir: repo,
			deptRecord: { ...deptWt, landings: [] },
			departmentName: "eng",
		});
		expect(reportAfterSync.ok).toBe(true);
		expect(reportAfterSync.readyUnits.some((u) => u.unitId === "wf-rework1")).toBe(true);
		expect(reportAfterSync.landedUnits.some((u) => u.unitId === "wf-rework1")).toBe(false);
	});

	it("returns repo-root-relative paths from listChangedFiles when invoked from a monorepo subdirectory", () => {
		const repo = freshTemplateRepo("ordon-subdir-changed", {
			branch: "master",
			files: { "packages/app/index.ts": "export const x = 1;\n" },
			userEmail: "test@example.com",
			userName: "Test",
			commitMessage: "init",
		});
		const subDir = join(repo, "packages", "app");
		writeFileSync(join(subDir, "index.ts"), "export const x = 2;\n", "utf8");
		writeFileSync(join(subDir, "new-file.ts"), "export const y = 3;\n", "utf8");

		const files = listChangedFiles(subDir);
		expect(files).toEqual(["packages/app/index.ts", "packages/app/new-file.ts"]);
	});

	it("respects symlinked exclude paths (e.g. macOS /var vs /private/var) in sweepStaleTempDirs", () => {
		const root = mkdtempSync(join(tmpdir(), "ordon-tmp-symlink-"));
		try {
			const realBase = join(root, "real-tmp");
			const linkBase = join(root, "link-tmp");
			const target = join(realBase, "ordon-git-hash-123456");
			mkdirSync(target, { recursive: true });
			markManagedTempDir(target);
			symlinkSync(realBase, linkBase, "dir");

			// Exclude via symlink path while sweeping via real path -> must be skipped!
			const res = sweepStaleTempDirs({
				baseDir: realBase,
				maxAgeMs: 0,
				now: Date.now() + 10_000,
				exclude: [join(linkBase, "ordon-git-hash-123456")],
			});
			expect(res.removed).toEqual([]);
			expect(res.skippedActive).toBe(1);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("copies regular-file pnpm .bin shims on POSIX so workspace CLIs resolve inside the worktree instead of main repo", () => {
		const root = mkdtempSync(join(tmpdir(), "ordon-pnpm-bin-"));
		try {
			const repo = join(root, "repo");
			const checkout = join(root, "wt");
			mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });
			mkdirSync(join(repo, "packages", "cli"), { recursive: true });
			mkdirSync(join(checkout, "packages", "cli"), { recursive: true });
			git(repo, ["init", "-q"]);
			git(checkout, ["init", "-q"]);
			writeFileSync(join(repo, ".gitignore"), "node_modules/\n", "utf8");
			writeFileSync(join(checkout, ".gitignore"), "node_modules/\n", "utf8");
			writeFileSync(join(repo, "packages", "cli", "index.js"), "console.log('main');\n", "utf8");
			writeFileSync(join(checkout, "packages", "cli", "index.js"), "console.log('wt');\n", "utf8");
			// pnpm creates a workspace symlink + a regular shell shim file in node_modules/.bin/my-cli.
			symlinkSync("../packages/cli", join(repo, "node_modules", "my-cli"), "dir");
			writeFileSync(
				join(repo, "node_modules", ".bin", "my-cli"),
				`#!/bin/sh\nbasedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")\nexec node "$basedir/../my-cli/index.js" "$@"\n`,
				{ mode: 0o755 },
			);

			const projected = projectWorktreeNodeModules(repo, checkout);
			expect(projected).toBe(true);
			const dstBin = join(checkout, "node_modules", ".bin", "my-cli");
			// Must be a copied regular file (NOT a symlink back into main repo's node_modules/.bin).
			expect(lstatSync(dstBin).isFile()).toBe(true);
			expect(lstatSync(dstBin).isSymbolicLink()).toBe(false);
			expect(readFileSync(dstBin, "utf8")).toContain("../my-cli/index.js");
			if (process.platform !== "win32") {
				const out = execFileSync(dstBin, [], { encoding: "utf8" }).trim();
				expect(out).toBe("wt");
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
