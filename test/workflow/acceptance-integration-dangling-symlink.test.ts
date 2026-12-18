import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.js";
import { AcceptanceRunner, runIntegrationCandidateChecks } from "../../src/workflow/acceptance-runner.js";

const tmpDirs: string[] = [];

afterEach(() => {
	while (tmpDirs.length > 0) {
		const dir = tmpDirs.pop()!;
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// Ignore cleanup errors.
		}
	}
});

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
}

function freshGitRepo(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
	tmpDirs.push(dir);
	gitIn(dir, "init", "-b", "master");
	gitIn(dir, "config", "user.name", "Test User");
	gitIn(dir, "config", "user.email", "test@example.com");
	writeFileSync(join(dir, "README.md"), "# Demo\n", "utf8");
	gitIn(dir, "add", ".");
	gitIn(dir, "commit", "-m", "init");
	return dir;
}

function addWorkerWorktree(dir: string, name: string): string {
	const baseSha = gitIn(dir, "rev-parse", "HEAD");
	const wtDir = join(dir, ".pi", "steward", "worktrees", name);
	gitIn(dir, "worktree", "add", "-b", `steward/${name}`, wtDir, baseSha);
	return wtDir;
}

function commitOnMaster(dir: string, relPath: string, content: string): void {
	const full = join(dir, relPath);
	mkdirSync(dirname(full), { recursive: true });
	writeFileSync(full, content, "utf8");
	gitIn(dir, "add", relPath);
	gitIn(dir, "commit", "-m", `add ${relPath}`);
}

function commitSymlinkOnMaster(dir: string, relPath: string, target: string): void {
	const full = join(dir, relPath);
	mkdirSync(dirname(full), { recursive: true });
	symlinkSync(target, full);
	gitIn(dir, "add", relPath);
	gitIn(dir, "commit", "-m", `add symlink ${relPath}`);
}

it("reports a conflict when an untracked regular file collides with a base-tracked dangling symlink", async () => {
	const dir = freshGitRepo("steward-overlay-dangling");
	const paths = stewardPaths(dir);
	const runner = new AcceptanceRunner();
	const wtDir = addWorkerWorktree(dir, "wt-dangling");
	const targetDir = mkdtempSync(join(tmpdir(), "steward-dangling-target-"));
	tmpDirs.push(targetDir);
	const danglingTarget = join(targetDir, "missing-target.txt");
	commitSymlinkOnMaster(dir, "ghost", danglingTarget);
	writeFileSync(join(wtDir, "ghost"), "worker file\n", "utf8");

	const res = await runIntegrationCandidateChecks({
		paths,
		taskId: "t-overlay-dangling",
		version: 1,
		owner: "boss",
		worktreePath: wtDir,
		targetDir: dir,
		baseBranch: "master",
		checks: [],
		runner,
	});
	expect(res.aborted).toBe(false);
	expect(res.status).toBe("conflict");
	expect(res.conflictFiles).toEqual(["ghost"]);
	expect(existsSync(danglingTarget)).toBe(false);
});

it("reports a conflict when an untracked regular file collides with a base-tracked valid symlink", async () => {
	const dir = freshGitRepo("steward-overlay-valid-link");
	const paths = stewardPaths(dir);
	const runner = new AcceptanceRunner();
	const wtDir = addWorkerWorktree(dir, "wt-valid-link");
	commitSymlinkOnMaster(dir, "link.md", "README.md");
	writeFileSync(join(wtDir, "link.md"), "worker replacement\n", "utf8");

	const res = await runIntegrationCandidateChecks({
		paths,
		taskId: "t-overlay-valid-link",
		version: 1,
		owner: "boss",
		worktreePath: wtDir,
		targetDir: dir,
		baseBranch: "master",
		checks: [],
		runner,
	});
	expect(res.aborted).toBe(false);
	expect(res.status).toBe("conflict");
	expect(res.conflictFiles).toEqual(["link.md"]);
});

it("accepts an untracked regular file with identical content to a base-tracked regular file", async () => {
	const dir = freshGitRepo("steward-overlay-identical");
	const paths = stewardPaths(dir);
	const runner = new AcceptanceRunner();
	const wtDir = addWorkerWorktree(dir, "wt-identical");
	commitOnMaster(dir, "notes.txt", "same content\n");
	writeFileSync(join(wtDir, "notes.txt"), "same content\n", "utf8");

	const res = await runIntegrationCandidateChecks({
		paths,
		taskId: "t-overlay-identical",
		version: 1,
		owner: "boss",
		worktreePath: wtDir,
		targetDir: dir,
		baseBranch: "master",
		checks: [],
		runner,
	});
	expect(res.aborted).toBe(false);
	expect(res.status).toBe("passed");
	expect(res.conflictFiles).toBeUndefined();
});
