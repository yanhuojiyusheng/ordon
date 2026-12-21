import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { containsWorktreeDepInstallCommand } from "../../src/rack/guard/git-mutate-guard.ts";
import { checkWorktreeToolCall, WORKTREE_DEP_INSTALL_BLOCK_REASON } from "../../src/rack/worktree-guard.ts";

const cleanupDirs: string[] = [];

afterEach(() => {
	while (cleanupDirs.length > 0) {
		const dir = cleanupDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

function createWorktreeFixture() {
	const root = mkdtempSync(join(tmpdir(), "steward-wt-pkg-opts-"));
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

describe("worktree guard: package-manager pre-subcommand options with space-separated values", () => {
	it("cannot hide a dependency install behind a space-separated pre-subcommand option", () => {
		const blocked = [
			"pnpm --network-concurrency 4 install",
			"pnpm --workspace-concurrency 1 install",
			"pnpm --lockfile-dir /tmp/x install",
			"pnpm --cpu x64 install",
			"pnpm --os linux install",
			"pnpm --network-concurrency 4 add left-pad",
			"npm --omit dev install",
			"npm --save-prefix ~ install",
			"npm --maxsockets 5 install",
			"npm --omit dev add left-pad",
			"yarn --network-timeout 10000 add left-pad",
			"yarn --registry https://example.com add left-pad",
			"bun --network-concurrency 4 install",
			"bun --omit dev add left-pad",
			// Equals forms keep blocking.
			"pnpm --network-concurrency=4 install",
			"npm --omit=dev install",
			// The install subcommand with trailing flags is still an install.
			"pnpm install --help",
			// Unknown long options fail closed: their value cannot be distinguished from the subcommand.
			"pnpm --totally-unknown-option 4 install",
			"npm --totally-unknown-option 4 install",
		];
		for (const cmd of blocked) {
			expect(
				containsWorktreeDepInstallCommand(cmd),
				`a space-separated pre-subcommand option must not hide an install: ${cmd}`,
			).toBe(true);
		}
	});

	it("keeps ordinary option-carrying package-manager commands allowed", () => {
		const allowed = [
			"pnpm -C dir test",
			"pnpm --dir dir test",
			"pnpm --filter pkg run build",
			"pnpm --filter-prod pkg test",
			"pnpm --silent test",
			"pnpm --recursive test",
			"pnpm --frozen-lockfile test",
			"pnpm --loglevel error test",
			"pnpm --network-concurrency 4 test",
			"pnpm --network-concurrency=4 test",
			"pnpm --no-color test",
			"pnpm --filter pkg exec tsc",
			"npm --silent test",
			"npm --prefix dir test",
			"npm --workspace pkg test",
			"npm --omit dev test",
			"npm --no-audit test",
			"npm --loglevel error run lint",
			"yarn --cwd dir test",
			"yarn --silent test",
			"bun --cwd dir test",
			"bun --silent test",
		];
		for (const cmd of allowed) {
			expect(
				containsWorktreeDepInstallCommand(cmd),
				`a legitimate option-carrying package-manager command must not be false-blocked: ${cmd}`,
			).toBe(false);
		}
	});

	it("isolated worktree guard blocks a space-separated-option install and still allows an option-carrying test run", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };
		for (const command of ["pnpm --network-concurrency 4 install", "npm --omit dev install"]) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`isolated worktree dep-install guard must block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_DEP_INSTALL_BLOCK_REASON });
		}
		expect(
			checkWorktreeToolCall({ toolName: "bash", input: { command: "pnpm --filter pkg run build" } }, ownWt, options),
			"an option-carrying non-install command stays allowed",
		).toBeUndefined();
	});
});
