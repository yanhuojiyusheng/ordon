import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	checkWorktreeToolCall,
	containsRawGitWorktreeMutateCommand,
	WORKTREE_RAW_GIT_WORKTREE_BLOCK_REASON,
} from "../../src/rack/worktree-guard.ts";

const tempDirs: string[] = [];

function tempRepo(): string {
	const dir = mkdtempSync(join(tmpdir(), "steward-raw-wt-alias-"));
	tempDirs.push(dir);
	execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("raw git worktree mutate guard: git aliases", () => {
	it("blocks inline, attached, chained, shell, persisted and injected aliases that mutate worktrees", () => {
		const repo = tempRepo();
		const commands = [
			"git -c alias.x='worktree prune' x",
			"git -c alias.x='worktree add /tmp/stray -b b' x",
			"git -calias.x='worktree prune' x",
			"git -c alias.a=b -c alias.b='worktree prune' a",
			"git -c alias.x='!sh -c \"git worktree prune\"' x",
			"git -c alias.x='!git worktree add /tmp/stray -b b' x",
			"GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.x GIT_CONFIG_VALUE_0='worktree prune' git x",
			"git -c include.path=/tmp/evil-config x",
		];
		for (const command of commands) {
			expect(containsRawGitWorktreeMutateCommand(command, repo, repo), `must block: ${command}`).toBe(true);
		}

		execFileSync("git", ["config", "alias.x", "worktree prune"], { cwd: repo });
		expect(containsRawGitWorktreeMutateCommand("git x", repo, repo)).toBe(true);

		execFileSync("git", ["config", "alias.x", "worktree list"], { cwd: repo });
		expect(containsRawGitWorktreeMutateCommand("git x", repo, repo)).toBe(false);

		execFileSync("git", ["config", "include.path", "/tmp/evil-config"], { cwd: repo });
		expect(containsRawGitWorktreeMutateCommand("git x", repo, repo)).toBe(true);
	});

	it("fails closed for --config-env aliases when the environment value is unknown", () => {
		const repo = tempRepo();
		const envName = "STEWARD_RAW_WT_ALIAS_TARGET";
		const previous = process.env[envName];
		try {
			delete process.env[envName];
			expect(containsRawGitWorktreeMutateCommand(`git --config-env=alias.x=${envName} x`, repo, repo)).toBe(true);
			expect(
				containsRawGitWorktreeMutateCommand(`${envName}='worktree prune' git --config-env=alias.x=${envName} x`, repo, repo),
			).toBe(true);
			expect(
				containsRawGitWorktreeMutateCommand(`${envName}='worktree list' git --config-env=alias.x=${envName} x`, repo, repo),
			).toBe(false);
		} finally {
			if (previous === undefined) delete process.env[envName];
			else process.env[envName] = previous;
		}
	});

	it("allows ordinary non-worktree aliases and read-only worktree aliases", () => {
		const repo = tempRepo();
		const commands = [
			"git -c alias.s='status' s",
			"git -c alias.x='worktree list' x",
			"git -c alias.x='worktree list --porcelain' x",
			"git -c alias.x='!sh -c \"git worktree list\"' x",
			"git -c core.pager=cat status",
		];
		for (const command of commands) {
			expect(containsRawGitWorktreeMutateCommand(command, repo, repo), `must allow: ${command}`).toBe(false);
		}
	});

	it("checkWorktreeToolCall rejects alias-hidden raw worktree mutation with the raw-worktree reason", () => {
		const repo = tempRepo();
		expect(
			checkWorktreeToolCall(
				{ toolName: "bash", input: { command: "git -c alias.x='worktree prune' x" } },
				repo,
				{ isolated: false, repoRoot: repo, role: "worker" },
			),
		).toEqual({ block: true, reason: WORKTREE_RAW_GIT_WORKTREE_BLOCK_REASON });
		expect(
			checkWorktreeToolCall(
				{ toolName: "bash", input: { command: "git -c alias.s='status' s" } },
				repo,
				{ isolated: false, repoRoot: repo, role: "worker" },
			),
		).toBeUndefined();
	});
});
