import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { containsGitStashCommand, containsWorktreeDepInstallCommand } from "../../src/rack/guard/git-mutate-guard.ts";
import { checkWorktreeToolCall, WORKTREE_DEP_INSTALL_BLOCK_REASON } from "../../src/rack/worktree-guard.ts";

const fixtures: string[] = [];
afterAll(() => {
	for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

function createWorktreeFixture() {
	const root = mkdtempSync(join(tmpdir(), "steward-pkg-dd-bool-"));
	fixtures.push(root);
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

/**
 * `--` ends option parsing but does not end the manager's command line (`npm -- install` / `bun -- install` still install),
 * nopt consumes an explicit boolean literal (`npm --json false install`, `npm --no-audit false install`, `npm --color always
 * install`), and pnpm's bare `--config.<key>` (no `=`) leaves the subcommand slot ambiguous. None may hide an install.
 */
describe("worktree guard: `--`, boolean option values and bare --config.<key> cannot hide an install", () => {
	it("blocks dependency installs behind `--` and literal boolean / --config.<key> option values", () => {
		const blocked = [
			"bun -- install",
			"npm -- install",
			"npm -- i",
			"npm -- ci",
			"npm -- add left-pad",
			"bun -- add left-pad",
			"npm --json false install",
			"npm --json true add left-pad",
			"npm --no-audit false install",
			"npm --no-fund false install",
			"npm --color always install",
			"npm --color never add left-pad",
			"npm -j false install",
			"npm -s false install",
			"npm -p false install",
			"npm -sj false install",
			"pnpm -rFfooF install",
			"pnpm -rF . exec pnpm install",
			"npm --json false exec -- npm install",
			"npm --no-audit false exec -- npm install",
			"bun -r ./noop.js install",
			"yarn --no-lockfile false install",
			"pnpm --config.foo install",
			"pnpm --config.foo add left-pad",
			"pnpm --config.foo=bar install",
			"pnpm --no-color false install",
		];
		for (const command of blocked) {
			expect(
				containsWorktreeDepInstallCommand(command),
				`expected dependency-install block: ${command}`,
			).toBe(true);
		}
		for (const stashCmd of [
			"npm --json false exec -- git stash",
			"npm --color always exec -- git stash",
			"pnpm -rF . exec git stash",
		]) {
			expect(containsGitStashCommand(stashCmd), `expected launcher git stash block: ${stashCmd}`).toBe(true);
		}
	});

	it("keeps legitimate test/run/exec commands allowed", () => {
		const allowed = [
			"npm -- test",
			"bun -- test",
			"npm -- run build",
			"npm --json false test",
			"npm --no-audit false test",
			"npm --color always test",
			"npm --json false run lint",
			"npm --omit dev test",
			"npm --silent test",
			"npm --prefix dir test",
			"pnpm --config.foo=bar test",
			"pnpm --config.foo=bar run build",
			"pnpm --no-color test",
			"pnpm --network-concurrency 4 test",
			"pnpm --filter pkg run build",
			"pnpm --filter pkg exec tsc",
			"yarn --no-lockfile test",
			"yarn --silent test",
			"bun --silent test",
			"bun --cwd dir test",
		];
		for (const command of allowed) {
			expect(
				containsWorktreeDepInstallCommand(command),
				`expected legitimate command allowed: ${command}`,
			).toBe(false);
		}
	});

	it("isolated worktree guard blocks the bypasses and still allows an option-carrying test run", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };
		for (const command of [
			"bun -- install",
			"npm -- i",
			"npm --json false install",
			"npm --no-audit false install",
			"npm --color always install",
			"pnpm --config.foo install",
		]) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`isolated worktree guard must block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_DEP_INSTALL_BLOCK_REASON });
		}
		for (const command of ["npm --json false test", "pnpm --config.foo=bar run build", "bun -- test"]) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`legitimate command must pass: ${command}`,
			).toBeUndefined();
		}
	});
});
