import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

it("reports a conflict when an untracked file's ancestor path is a base-tracked file", async () => {
	const dir = freshGitRepo("steward-overlay-forward");
	const paths = stewardPaths(dir);
	const runner = new AcceptanceRunner();
	const wtDir = addWorkerWorktree(dir, "wt-forward");
	commitOnMaster(dir, "docs", "base file\n");
	mkdirSync(join(wtDir, "docs"), { recursive: true });
	writeFileSync(join(wtDir, "docs", "probe.txt"), "worker probe\n", "utf8");

	const res = await runIntegrationCandidateChecks({
		paths,
		taskId: "t-overlay-forward",
		version: 1,
		owner: "boss",
		worktreePath: wtDir,
		targetDir: dir,
		baseBranch: "master",
		checks: ["test -f docs/probe.txt"],
		runner,
	});
	expect(res.aborted).toBe(false);
	expect(res.status).toBe("conflict");
	expect(res.conflictFiles).toContain("docs/probe.txt");
});

it("reports an untracked ancestor file/directory conflict even with no configured checks", async () => {
	const dir = freshGitRepo("steward-overlay-forward-nochecks");
	const paths = stewardPaths(dir);
	const runner = new AcceptanceRunner();
	const wtDir = addWorkerWorktree(dir, "wt-forward-nochecks");
	commitOnMaster(dir, "docs", "base file\n");
	mkdirSync(join(wtDir, "docs", "nested"), { recursive: true });
	writeFileSync(join(wtDir, "docs", "nested", "probe.txt"), "deep worker probe\n", "utf8");

	const res = await runIntegrationCandidateChecks({
		paths,
		taskId: "t-overlay-forward-nochecks",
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
	expect(res.conflictFiles).toContain("docs/nested/probe.txt");
});

it("reports a conflict when an untracked file collides with a base-tracked directory", async () => {
	const dir = freshGitRepo("steward-overlay-reverse");
	const paths = stewardPaths(dir);
	const runner = new AcceptanceRunner();
	const wtDir = addWorkerWorktree(dir, "wt-reverse");
	commitOnMaster(dir, "docs/probe.txt", "base probe\n");
	writeFileSync(join(wtDir, "docs"), "worker file\n", "utf8");

	const res = await runIntegrationCandidateChecks({
		paths,
		taskId: "t-overlay-reverse",
		version: 1,
		owner: "boss",
		worktreePath: wtDir,
		targetDir: dir,
		baseBranch: "master",
		checks: ["test -f docs"],
		runner,
	});
	expect(res.aborted).toBe(false);
	expect(res.status).toBe("conflict");
	expect(res.conflictFiles).toContain("docs");
});
