import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	checkWorktreeToolCall,
	containsCrossWorktreeWriteCommand,
	containsGitStashCommand,
	containsWorktreeDepInstallCommand,
	WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON,
	WORKTREE_DEP_INSTALL_BLOCK_REASON,
	WORKTREE_STASH_BLOCK_REASON,
} from "../../src/rack/worktree-guard.ts";

const fixtures: string[] = [];
afterAll(() => {
	for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

function createWorktreeFixture() {
	const root = mkdtempSync(join(tmpdir(), "steward-pnpm-launcher-guard-"));
	fixtures.push(root);
	const repo = join(root, "repo");
	mkdirSync(repo, { recursive: true });
	execFileSync("git", ["init", "-b", "master"], { cwd: repo, stdio: "pipe" });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "pipe" });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "pipe" });
	writeFileSync(join(repo, "README.md"), "base\n", "utf8");
	execFileSync("git", ["add", "README.md"], { cwd: repo, stdio: "pipe" });
	execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "pipe" });

	const stewardBase = join(repo, ".pi", "steward", "teams", "default");
	const ownWt = join(stewardBase, "members", "w1", "worktrees", "t-own");
	const siblingWt = join(stewardBase, "members", "w2", "worktrees", "t-sib");
	mkdirSync(join(stewardBase, "members", "w1", "worktrees"), { recursive: true });
	mkdirSync(join(stewardBase, "members", "w2", "worktrees"), { recursive: true });
	execFileSync("git", ["worktree", "add", "-b", "steward/t-own", ownWt], { cwd: repo, stdio: "pipe" });
	execFileSync("git", ["worktree", "add", "-b", "steward/t-sib", siblingWt], { cwd: repo, stdio: "pipe" });

	return { root, repo, ownWt, siblingWt };
}

/**
 * `pnpm exec <cmd>` and `pnpm -- <cmd>` hand the rest of the line to another binary (verified against real pnpm:
 * `pnpm -- git --version` and `pnpm exec git stash` both execute the target). The guards used to stop at the known
 * package-manager head, so the launched command bypassed the git-stash, cross-worktree and dependency-install blocks.
 */
describe("worktree-guard: pnpm exec/-- launcher targets are inspected recursively", () => {
	it("blocks git stash hidden behind `pnpm exec` / `pnpm --` (including nested launchers and shells)", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };
		const commands = [
			"pnpm exec git stash",
			"pnpm exec git stash pop",
			"pnpm -- git stash",
			"pnpm --dir . exec git stash",
			"pnpm -- git -C . stash",
			"pnpm exec pnpm exec git stash",
			"pnpm -- pnpm exec git stash",
			"pnpm exec bash -c 'git stash'",
			"pnpm -- bash -c 'git stash'",
			"npx -c 'pnpm exec git stash'",
			"pnpm exec bash -c 'pnpm exec git stash'",
		];
		for (const command of commands) {
			expect(containsGitStashCommand(command), `expected stash block: ${command}`).toBe(true);
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected checkWorktreeToolCall stash block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_STASH_BLOCK_REASON });
		}
	});

	it("blocks foreign worktree/main-repo writes hidden behind `pnpm exec` / `pnpm --`", () => {
		const { repo, ownWt, siblingWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };
		const commands = [
			`pnpm exec touch "${repo}/escaped.txt"`,
			`pnpm exec rm -rf "${siblingWt}"`,
			`pnpm -- touch "${repo}/escaped.txt"`,
			`pnpm -- rm -rf "${siblingWt}"`,
			`pnpm exec git -C "${repo}" reset --hard`,
			`pnpm -- git -C "${siblingWt}" checkout -- README.md`,
			`pnpm exec bash -c 'rm -rf "${siblingWt}"'`,
		];
		for (const command of commands) {
			expect(
				containsCrossWorktreeWriteCommand(command, ownWt, repo),
				`expected cross-worktree block: ${command}`,
			).toBe(true);
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected checkWorktreeToolCall cross-worktree block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON });
		}
	});

	it("blocks dependency installs hidden behind `pnpm exec` / `pnpm --`", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };
		const commands = [
			"pnpm exec pnpm install",
			"pnpm -- pnpm install",
			"pnpm -- pnpm add left-pad",
			"pnpm exec npm install",
			"pnpm -- yarn add left-pad",
			"pnpm exec bash -c 'pnpm install'",
		];
		for (const command of commands) {
			expect(containsWorktreeDepInstallCommand(command), `expected dep-install block: ${command}`).toBe(true);
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`expected checkWorktreeToolCall dep-install block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_DEP_INSTALL_BLOCK_REASON });
		}
	});

	it("fails closed when the launched target itself is built from an expansion", () => {
		const { repo, ownWt } = createWorktreeFixture();
		for (const command of ["pnpm exec $CMD", "pnpm -- $CMD", "npx $TOOL", "corepack $MANAGER"]) {
			expect(containsGitStashCommand(command), `unknown launcher target must block stash guard: ${command}`).toBe(true);
			expect(
				containsWorktreeDepInstallCommand(command),
				`unknown launcher target must block dep-install guard: ${command}`,
			).toBe(true);
			expect(
				containsCrossWorktreeWriteCommand(command, ownWt, repo),
				`unknown launcher target must block cross-worktree guard: ${command}`,
			).toBe(true);
			const res = checkWorktreeToolCall(
				{ toolName: "bash", input: { command } },
				ownWt,
				{ isolated: true, repoRoot: repo, role: "worker" },
			);
			expect(res?.block, `unknown launcher target must be blocked: ${command}`).toBe(true);
		}
	});

	it("still allows legitimate non-mutating launcher commands", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };
		const commands = [
			"pnpm exec tsc --noEmit",
			"pnpm exec vitest run test/workflow",
			'pnpm exec vitest run -- -t "git stash"',
			'pnpm exec vitest run -- -t "yarn"',
			'pnpm exec rg -- "git stash" src/',
			'npm exec -- echo "git stash"',
			'npm exec -- vitest run -- -t "git stash"',
			"pnpm exec git status",
			"pnpm -- git status",
			"pnpm -- echo hi",
			"pnpm --dir . exec prettier --check src/a.ts",
			"pnpm run test -- --watch",
			"pnpm exec bash -c 'git status'",
			"pnpm -- bash -c 'git status'",
			"pnpm check",
			"pnpm --version",
			"pnpm run build",
			"npx tsc --noEmit",
			"npm exec -- tsc --noEmit",
			"yarn dlx tsc --noEmit",
		];
		for (const command of commands) {
			expect(containsGitStashCommand(command), `must not misblock stash: ${command}`).toBe(false);
			expect(containsWorktreeDepInstallCommand(command), `must not misblock dep-install: ${command}`).toBe(false);
			expect(
				containsCrossWorktreeWriteCommand(command, ownWt, repo),
				`must not misblock cross-worktree: ${command}`,
			).toBe(false);
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`must not misblock tool call: ${command}`,
			).toBeUndefined();
		}
	});
});
