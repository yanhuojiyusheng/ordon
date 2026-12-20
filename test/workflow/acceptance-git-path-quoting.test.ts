import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.js";
import {
	AcceptanceRunner,
	captureWorktreeFingerprint,
	computeIntegrationDrift,
	runIntegrationCandidateChecks,
} from "../../src/workflow/acceptance-runner.js";

const WEIRD_PATHS = [
	"src/back\\slash.ts",
	'src/quo"te.ts',
	"src/new\nline.ts",
	"src/ padded .ts ",
	" leading.txt ",
	"src/colon:12",
];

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

function writeWeirdFiles(root: string, content: string): void {
	mkdirSync(join(root, "src"), { recursive: true });
	for (const rel of WEIRD_PATHS) {
		writeFileSync(join(root, rel), content, "utf8");
	}
}

function freshRepoWithWeirdFiles(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
	tmpDirs.push(dir);
	gitIn(dir, "init", "-b", "master");
	gitIn(dir, "config", "user.name", "Test User");
	gitIn(dir, "config", "user.email", "test@example.com");
	writeFileSync(join(dir, "README.md"), "# Demo\n", "utf8");
	writeWeirdFiles(dir, "base\n");
	gitIn(dir, "add", "--", "README.md", ...WEIRD_PATHS);
	gitIn(dir, "commit", "-m", "init");
	return dir;
}

function addWorkerWorktree(dir: string, name: string): string {
	const baseSha = gitIn(dir, "rev-parse", "HEAD");
	const wtDir = join(dir, ".pi", "steward", "worktrees", name);
	gitIn(dir, "worktree", "add", "-b", `steward/${name}`, wtDir, baseSha);
	return wtDir;
}

it("preserves raw quoted/backslash/newline/space/colon paths in integration drift", () => {
	const dir = freshRepoWithWeirdFiles("steward-drift-weird-paths");
	const wtDir = addWorkerWorktree(dir, "wt-weird-drift");
	writeWeirdFiles(wtDir, "worker\n");
	writeWeirdFiles(dir, "master\n");
	gitIn(dir, "add", "--", ...WEIRD_PATHS);
	gitIn(dir, "commit", "-m", "master updates weird paths");

	const snap = captureWorktreeFingerprint(wtDir, dir, "master");
	const report = computeIntegrationDrift({
		worktreePath: wtDir,
		targetDir: dir,
		state: { ...snap, checks: [{ command: "true", ok: true, exitCode: 0, durationMs: 1 }] },
		writeScope: [],
	});

	expect(report.aheadCommits).toBe(1);
	expect(report.overlappingFiles).toEqual([...WEIRD_PATHS].sort());
});

it("returns raw unmerged paths when a trial merge conflicts on weird filenames", async () => {
	const dir = freshRepoWithWeirdFiles("steward-conflict-weird-paths");
	const wtDir = addWorkerWorktree(dir, "wt-weird-conflict");
	writeWeirdFiles(wtDir, "worker\n");
	gitIn(wtDir, "add", "--", ...WEIRD_PATHS);
	gitIn(wtDir, "commit", "-m", "worker updates weird paths");
	writeWeirdFiles(dir, "master\n");
	gitIn(dir, "add", "--", ...WEIRD_PATHS);
	gitIn(dir, "commit", "-m", "master updates weird paths");

	const res = await runIntegrationCandidateChecks({
		paths: stewardPaths(dir),
		taskId: "t-weird-conflict",
		version: 1,
		owner: "boss",
		worktreePath: wtDir,
		targetDir: dir,
		baseBranch: "master",
		checks: [],
		runner: new AcceptanceRunner(),
	});

	expect(res.aborted).toBe(false);
	expect(res.status).toBe("conflict");
	expect(res.conflictFiles).toEqual([...WEIRD_PATHS].sort());
});
