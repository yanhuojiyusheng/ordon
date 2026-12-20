import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkWorktreeToolCall, WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON } from "../../src/rack/worktree-guard.ts";

const cleanupDirs: string[] = [];

afterEach(() => {
	while (cleanupDirs.length > 0) {
		const dir = cleanupDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

function createWorktreeFixture() {
	const root = mkdtempSync(join(tmpdir(), "steward-wt-foreign-write-"));
	cleanupDirs.push(root);
	const repo = join(root, "repo");
	mkdirSync(join(repo, "src"), { recursive: true });
	writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n", "utf8");
	execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, stdio: "pipe" });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "pipe" });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "pipe" });
	execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: repo, stdio: "pipe" });
	execFileSync("git", ["add", "-A"], { cwd: repo, stdio: "pipe" });
	execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo, stdio: "pipe" });

	const ownWt = join(repo, ".pi", "steward", "teams", "default", "members", "w1", "worktrees", "t-own");
	mkdirSync(join(repo, ".pi", "steward", "teams", "default", "members", "w1", "worktrees"), { recursive: true });
	execFileSync("git", ["worktree", "add", "-q", "-b", "steward/t-own", ownWt], { cwd: repo, stdio: "pipe" });
	return { repo, ownWt };
}

describe("worktree-guard: find/sort/zip cross-worktree writes", () => {
	it("blocks foreign writes and allows read-only or own-worktree commands", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };

		const blocked = [
			`find "${repo}/src" -delete`,
			`find -- "${repo}/src" -delete`,
			`find "${repo}/src" -exec rm {} +`,
			`find "${repo}/src" -fprint "${repo}/out"`,
			`find "${repo}/src" -fprint0 "${repo}/out"`,
			`find "${repo}/src" -fprintf "${repo}/out" '%p'`,
			`find "${repo}/src" -fls "${repo}/out"`,
			`find . -fprint "${repo}/out"`,
			`find . -exec rm "${repo}/out" \\;`,
			`sort -o "${repo}/src/a.ts" /tmp/in.txt`,
			`sort --output="${repo}/src/a.ts" /tmp/in.txt`,
			`sort --output "${repo}/src/a.ts" /tmp/in.txt`,
			`zip -j "${repo}/out.zip" /tmp/in.txt`,
			`cd "${repo}" && sort -o a.ts /tmp/in.txt`,
			`cd "${repo}" && find . -fprint out.txt`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected cross-worktree write block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}

		const allowed = [
			`find "${repo}/src" -name '*.ts'`,
			`sort "${repo}/src/a.txt"`,
			"find . -delete",
			"find . -name '*.ts'",
			"find . -fprint out.txt",
			"sort -o out.txt /tmp/in.txt",
			"zip -j out.zip /tmp/in.txt",
			`cd "${repo}" && find . -name '*.ts'`,
		];
		for (const command of allowed) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected command to remain allowed: ${command}`,
			).toBeUndefined();
		}
	});
});
