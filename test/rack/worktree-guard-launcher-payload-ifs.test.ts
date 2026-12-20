import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";

import {
	containsGitStashCommand,
	containsWorktreeDepInstallCommand,
	containsWorktreeNodeModulesSymlinkCommand,
} from "../../src/rack/worktree-guard.ts";

const fixtures: string[] = [];
afterAll(() => {
	for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

/**
 * `npx -c=<payload>` / `--call=<payload>` (and the `npm exec` / `npm x` forms) hand the attached payload to a real shell,
 * exactly like the separated `-c <payload>` spelling. Missing the attached form is a one-word bypass.
 */
it("worktree-guard: attached launcher `-c=` / `--call=` payloads are inspected recursively", () => {
	const stashCommands = [
		"npx -c='git stash'",
		"npx --call='git stash'",
		"npx -c='git stash pop'",
		"npx --yes --call='git stash'",
		"npm exec -c='git stash'",
		"npm exec --call='git stash'",
		"npm x -c='git stash'",
		"npm --silent exec --call='git stash'",
		// Attached payload combined with an IFS separator inside the shell payload.
		"npx --call='git${IFS}stash'",
	];
	for (const command of stashCommands) {
		expect(containsGitStashCommand(command), `stash must block: ${command}`).toBe(true);
	}

	const installCommands = [
		"npx -c='pnpm install'",
		"npx --call='pnpm add left-pad'",
		"npm exec -c='npm install'",
		"npm exec --call='yarn add left-pad'",
		"npm x -c='pnpm install'",
		"npm --silent exec --call='pnpm${IFS}install'",
	];
	for (const command of installCommands) {
		expect(containsWorktreeDepInstallCommand(command), `dep install must block: ${command}`).toBe(true);
	}

	const symlinkCommands = [
		"npx -c='ln -s /repo/node_modules node_modules'",
		"npx --call='ln -s /repo/node_modules node_modules'",
		"npm exec -c='ln -s /repo/node_modules node_modules'",
		"npm exec --call='ln -s /repo/node_modules node_modules'",
		"npm x --call='ln -s /repo/node_modules node_modules'",
	];
	for (const command of symlinkCommands) {
		expect(containsWorktreeNodeModulesSymlinkCommand(command), `node_modules symlink must block: ${command}`).toBe(true);
	}

	// Safe controls: read-only payloads and name-taking commands stay allowed in every guard.
	for (const command of [
		"npx -c='git status'",
		"npx --call='pnpm test'",
		"npm exec -c='npm run lint'",
		"npm exec --call='echo git stash'",
		"npm x -c='ln -s /tmp/build /tmp/out'",
	]) {
		expect(containsGitStashCommand(command), `stash safe control: ${command}`).toBe(false);
		expect(containsWorktreeDepInstallCommand(command), `install safe control: ${command}`).toBe(false);
		expect(containsWorktreeNodeModulesSymlinkCommand(command), `symlink safe control: ${command}`).toBe(false);
	}
});

/**
 * Unquoted `${IFS}` / `$IFS` expands to whitespace and splits shell words (`git${IFS}stash` runs `git stash`).
 * The tokenizer must treat it as a word separator instead of folding the fragments into one word.
 */
it("worktree-guard: unquoted `${IFS}` and `$IFS` split words for stash, dep-install and symlink guards", () => {
	const stashCommands = [
		"git${IFS}stash",
		"git${IFS}stash pop",
		"git$IFS'stash'",
		"git$IFS\"stash\"",
		"npx${IFS}-c${IFS}'git stash'",
		"env${IFS}git${IFS}stash",
		// `${IFS%…}` / `${IFS:0:…}` still expand to the whitespace separator and word-split.
		"git${IFS%?}stash",
		"git${IFS:0:1}stash",
		"git${IFS%?}stash pop",
		"bash -c 'git${IFS%?}stash'",
	];
	for (const command of stashCommands) {
		expect(containsGitStashCommand(command), `stash must block: ${command}`).toBe(true);
	}

	const installCommands = [
		"pnpm${IFS}install",
		"npm${IFS}install",
		"pnpm$IFS'add'${IFS}left-pad",
		"yarn${IFS}add${IFS}left-pad",
		"npx${IFS}-c${IFS}'pnpm install'",
		"pnpm${IFS%?}install",
		"npm${IFS:0:1}install",
	];
	for (const command of installCommands) {
		expect(containsWorktreeDepInstallCommand(command), `dep install must block: ${command}`).toBe(true);
	}

	const symlinkCommands = [
		"ln${IFS}-s${IFS}/repo/node_modules${IFS}node_modules",
		"ln$IFS'-s'$IFS'/repo/node_modules'$IFS'node_modules'",
		"ln -s /repo/node_modules${IFS}node_modules",
		"npx${IFS}-c${IFS}'ln -s /repo/node_modules node_modules'",
		"ln${IFS%?}-s${IFS:0:1}/repo/node_modules${IFS%?}node_modules",
	];
	for (const command of symlinkCommands) {
		expect(containsWorktreeNodeModulesSymlinkCommand(command), `symlink must block: ${command}`).toBe(true);
	}

	// Safe controls: single-quoted `${IFS}` / `$IFS` is literal text and must stay one word.
	const safeLiteral = [
		"'git${IFS}stash'",
		"echo 'git${IFS}stash'",
		"'pnpm${IFS}install'",
		"echo 'ln${IFS}-s${IFS}node_modules'",
		"ln -s target 'node_modules${IFS}'",
		"git status${IFS}--short",
		"pnpm test",
		"ln -s /tmp/build /tmp/out",
		// Single-quoted slice forms stay literal too.
		"'git${IFS%?}stash'",
		"echo 'pnpm${IFS:0:1}install'",
		// Variable names that merely start with `IFS` are ordinary words, not word separators.
		"echo 'git${IFS_CHECK}stash'",
		"echo git${IFS_CHECK}stash",
		"echo git$IFS_CHECKstash",
		"echo git$IFS%?stash",
	];
	for (const command of safeLiteral) {
		expect(containsGitStashCommand(command), `stash safe control: ${command}`).toBe(false);
		expect(containsWorktreeDepInstallCommand(command), `install safe control: ${command}`).toBe(false);
		expect(containsWorktreeNodeModulesSymlinkCommand(command), `symlink safe control: ${command}`).toBe(false);
	}
});

it("worktree-guard: unquoted `${IFS}` really splits a stash in a shell, while a single-quoted literal does not", () => {
	const dir = mkdtempSync(join(tmpdir(), "guard-ifs-"));
	fixtures.push(dir);
	const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
	execFileSync("git", ["init", "-q", "-b", "main", dir], { env });
	execFileSync("git", ["-C", dir, "config", "user.email", "guard@example.com"], { env });
	execFileSync("git", ["-C", dir, "config", "user.name", "guard"], { env });
	writeFileSync(join(dir, "tracked.txt"), "one\n");
	execFileSync("git", ["-C", dir, "add", "tracked.txt"], { env });
	execFileSync("git", ["-C", dir, "commit", "-q", "-m", "init"], { env });
	const stashCount = () =>
		execFileSync("git", ["-C", dir, "stash", "list"], { env, encoding: "utf8" })
			.split("\n")
			.filter(Boolean).length;
	const dirty = () => writeFileSync(join(dir, "tracked.txt"), "dirty\n");

	dirty();
	execFileSync("sh", ["-c", "git${IFS}stash -q"], { cwd: dir, env });
	expect(stashCount(), "git${IFS}stash really runs git stash").toBe(1);
	execFileSync("git", ["-C", dir, "stash", "drop", "-q"], { env });

	// `'git${IFS}stash'` is one literal command name (not found), so nothing is stashed.
	try {
		execFileSync("sh", ["-c", "'git${IFS}stash' -q"], { cwd: dir, env, stdio: "ignore" });
	} catch {
		// command not found, as expected
	}
	expect(stashCount(), "single-quoted literal ${IFS} never splits").toBe(0);
	expect(containsGitStashCommand("'git${IFS}stash' -q"), "and the guard stays consistent with that").toBe(false);
});
