/**
 * Without a bind mount (bwrap unavailable or `readonlySandbox: false`) a worktree can still reach the main repo's files
 * through hardlinks. Two ordinary commands create them: `rsync --link-dest=<mainRepo>` and `git clone --local`
 * (the default for a local path source, which hardlinks the source repository's object files). Writing through the
 * resulting link mutates the main repository directly, so the static guard must refuse these usages.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON,
	checkWorktreeToolCall,
} from "../../src/rack/worktree-guard.ts";

const cleanupDirs: string[] = [];

afterEach(() => {
	while (cleanupDirs.length > 0) rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
});

function createWorktreeFixture() {
	const root = mkdtempSync(join(tmpdir(), "steward-wt-hardlink-"));
	cleanupDirs.push(root);
	const repo = join(root, "repo");
	mkdirSync(join(repo, "src"), { recursive: true });
	execFileSync("git", ["init", "-b", "master"], { cwd: repo, stdio: "pipe" });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "pipe" });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "pipe" });
	writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n", "utf8");
	execFileSync("git", ["add", "."], { cwd: repo, stdio: "pipe" });
	execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "pipe" });

	const ownWt = join(repo, ".pi", "steward", "teams", "default", "members", "w1", "worktrees", "t-own");
	const siblingWt = join(repo, ".pi", "steward", "teams", "default", "members", "w2", "worktrees", "t-sib");
	mkdirSync(join(repo, ".pi", "steward", "teams", "default", "members", "w1", "worktrees"), {
		recursive: true,
	});
	mkdirSync(join(repo, ".pi", "steward", "teams", "default", "members", "w2", "worktrees"), {
		recursive: true,
	});
	execFileSync("git", ["worktree", "add", "-b", "steward/t-own", ownWt], { cwd: repo, stdio: "pipe" });
	execFileSync("git", ["worktree", "add", "-b", "steward/t-sib", siblingWt], { cwd: repo, stdio: "pipe" });
	return { root, repo, ownWt, siblingWt };
}

describe("worktree-guard: hardlink passthrough via rsync --link-dest and git clone --local", () => {
	it("blocks rsync --link-dest pointing at the main repo or another worktree", () => {
		const { repo, ownWt, siblingWt } = createWorktreeFixture();
		const opts = { isolated: true, repoRoot: repo, role: "worker" };
		const blocked = [
			`rsync -a --link-dest=${repo} ${repo}/src/ ./`,
			`rsync -a --link-dest ${repo} ${repo}/src/ ./`,
			`rsync -a --link-d=${repo} ${repo}/src/ ./`,
			`rsync -a --link-dest="$X" local/ ./`,
			`X="${repo}"; rsync -a --link-dest="$X" local/ ./`,
			`rsync -a --link-dest ${siblingWt} ${siblingWt}/src/ ./`,
			`rsync -a --link-dest $UNKNOWN local/ ./`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, opts)?.reason,
				command,
			).toBe(WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON);
		}
		const allowed = [
			`rsync -a --link-dest=bak local/ ./`,
			`rsync -a --link-dest bak local/ ./`,
			`rsync -a ${repo}/src/ ./`,
			`rsync -a --remove-source-files local/ ./`,
		];
		for (const command of allowed) {
			expect(checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, opts), command).toBeUndefined();
		}
	});

	it("blocks a relative rsync --link-dest resolved against the destination directory, not the shell cwd", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const opts = { isolated: true, repoRoot: repo, role: "worker" };
		// `ownWt` sits 8 levels below the repo; an existing `out/` under it is 9 levels below, so 9 `..` reach the repo.
		mkdirSync(join(ownWt, "out"), { recursive: true });
		const climbFromOut = "../".repeat(9).replace(/\/$/, "");
		const climbFromWt = "../".repeat(8).replace(/\/$/, "");
		const blocked = [
			`rsync -a --link-dest=${climbFromOut} src/ out`,
			`rsync -a --link-dest ${climbFromOut} src/ out`,
			`rsync -a --link-dest=${climbFromOut} src/ out --exclude node_modules`,
			// A destination that does not exist yet resolves against its parent directory (`ownWt`, 8 levels below the repo).
			`rsync -a --link-dest=${climbFromWt} src/ fresh-out`,
			`rsync -a --link-dest=bak src/ "$DEST"`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, opts)?.reason,
				command,
			).toBe(WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON);
		}
		const allowed = [
			`rsync -a --link-dest=../bak src/ out`,
			`rsync -a --link-dest=bak src/ ./`,
			`rsync -a --link-dest=bak src/ fresh-out`,
		];
		for (const command of allowed) {
			expect(checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, opts), command).toBeUndefined();
		}
	});

	it("blocks a local git clone whose source is the main repo or a foreign worktree", () => {
		const { repo, ownWt, siblingWt } = createWorktreeFixture();
		const opts = { isolated: true, repoRoot: repo, role: "worker" };
		const blocked = [
			`git clone --local "${repo}" ./cloned`,
			`git clone -l "${repo}" ./cloned`,
			`git clone --loc "${repo}" ./cloned`,
			`git clone "${repo}" ./cloned`,
			`git clone --local "${siblingWt}" ./cloned`,
			`X="${repo}"; git clone --local "$X" ./cloned`,
			`git clone --local $UNKNOWN ./cloned`,
			`git clone --no-local --local "${repo}" ./cloned`,
			`git clone --no-local -l "${repo}" ./cloned`,
			`git clone --no-hardlinks --hardlinks "${repo}" ./cloned`,
		];
		for (const command of blocked) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, opts)?.reason,
				command,
			).toBe(WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON);
		}
		const allowed = [
			`git clone --no-local "${repo}" ./cloned`,
			`git clone "${repo}" ./cloned --no-hardlinks`,
			`git clone --local "${ownWt}" ./cloned`,
			`git clone --local ./local-src ./cloned`,
			`git clone https://example.com/repo.git ./cloned`,
			`git clone git@example.com:org/repo.git ./cloned`,
		];
		for (const command of allowed) {
			expect(checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, opts), command).toBeUndefined();
		}
	});
});
