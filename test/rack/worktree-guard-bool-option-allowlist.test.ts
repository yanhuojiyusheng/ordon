import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { containsWorktreeDepInstallCommand } from "../../src/rack/guard/git-mutate-guard.ts";
import { checkWorktreeToolCall, WORKTREE_DEP_INSTALL_BLOCK_REASON } from "../../src/rack/worktree-guard.ts";

const fixtures: string[] = [];
afterAll(() => {
	for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

function createWorktreeFixture() {
	const root = mkdtempSync(join(tmpdir(), "steward-bool-opts-"));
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
 * Unknown long options fail closed in `firstPositionalSubcommand`, so every documented pure-boolean pre-subcommand flag
 * must be in the manager's `*_BOOL_OPTS` allowlist; otherwise ordinary commands such as `bun --watch run test` are
 * misjudged as dependency installs and blocked.
 */
describe("worktree guard: documented boolean pre-subcommand flags stay allowed", () => {
	it("allows legitimate commands using documented boolean flags", () => {
		const allowed = [
			"bun --watch run test",
			"bun --hot run test",
			"bun --smol run test",
			"bun --inspect run test",
			"bun --check run tsc",
			"bun --no-clear-screen run test",
			"bun --workspaces run test",
			"bun --parallel run build",
			"bun --watch test",
			"bun --hot test",
			"pnpm --prefer-workspace-packages test",
			"pnpm --prefer-workspace-packages run build",
			"pnpm --prefer-workspace-packages exec tsc",
			"npm --install-links test",
			"npm --global-style test",
			"npm --prefer-dedupe test",
			"npm --install-links --prefer-dedupe run lint",
			"npm --bin-links test",
			"npm --legacy-bundling test",
			"npm --audit test",
			"npm --fund test",
			"npm --package-lock test",
			"npm --update-notifier test",
			// Existing option-carrying commands stay allowed.
			"pnpm --network-concurrency 4 test",
			"pnpm --filter pkg run build",
			"npm --omit dev test",
			"npm --no-audit test",
			"bun --cwd dir test",
			"yarn --cwd dir test",
		];
		for (const command of allowed) {
			expect(
				containsWorktreeDepInstallCommand(command),
				`documented boolean flag must not be misjudged as a dependency install: ${command}`,
			).toBe(false);
		}
	});

	it("still blocks dependency installs behind the same flags and genuinely unknown options", () => {
		const blocked = [
			"bun --watch install",
			"bun --hot add left-pad",
			"bun --smol install",
			"bun --inspect install",
			"pnpm --prefer-workspace-packages install",
			"pnpm --prefer-workspace-packages add left-pad",
			"npm --install-links install",
			"npm --global-style install",
			"npm --prefer-dedupe add left-pad",
			// Existing install cases and fail-closed unknown long options stay blocked.
			"pnpm --network-concurrency 4 install",
			"npm --omit dev install",
			"pnpm --totally-unknown-option 4 install",
			"npm --totally-unknown-option 4 install",
			"bun --totally-unknown-option 4 install",
		];
		for (const command of blocked) {
			expect(
				containsWorktreeDepInstallCommand(command),
				`expected dependency-install block: ${command}`,
			).toBe(true);
		}
	});

	it("isolated worktree guard allows the boolean-flag runs and blocks the matching installs", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const options = { isolated: true, repoRoot: repo, role: "worker" as const };
		for (const command of [
			"bun --watch install",
			"npm --install-links install",
			"pnpm --prefer-workspace-packages install",
			"npm --totally-unknown-option 4 install",
		]) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`isolated worktree guard must block: ${command}`,
			).toEqual({ block: true, reason: WORKTREE_DEP_INSTALL_BLOCK_REASON });
		}
		for (const command of [
			"bun --watch run test",
			"bun --hot run test",
			"bun --smol run test",
			"pnpm --prefer-workspace-packages test",
			"npm --install-links test",
			"npm --global-style test",
			"npm --prefer-dedupe test",
		]) {
			expect(
				checkWorktreeToolCall({ toolName: "bash", input: { command } }, ownWt, options),
				`isolated worktree guard must allow: ${command}`,
			).toBeUndefined();
		}
	});
});
