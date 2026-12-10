import { expect, it } from "vitest";

import {
	checkWorktreeToolCall,
	containsGitStashCommand,
	containsWorktreeDepInstallCommand,
	WORKTREE_DEP_INSTALL_BLOCK_REASON,
	WORKTREE_STASH_BLOCK_REASON,
} from "../../src/rack/worktree-guard.ts";

/**
 * `exec` is a pure pass-through wrapper command: after `exec git stash pop` what really runs is still `git stash pop`.
 * The old `TRANSPARENT_WRAPPERS` omitted `exec`, so `exec git stash pop` / `exec pnpm install`
 * were let through as "unknown commands" outright — a single prefix bypassed both the `git stash` and dependency-install hard blocks.
 *
 * It also pins "value-taking options are maintained per wrapper command": `exec -a name` consumes argv[0], but `-a` is not a
 * value-taking option of `time`/`nice`/`timeout`, and sharing one table would misread `time -a git stash` as executing `stash`.
 */
const stashWrappers = [
	"exec git stash",
	"exec git stash pop",
	"exec -c -- git stash pop",
	"exec -a renamed git stash pop",
	"exec -l -- git stash",
	"exec -- git stash apply",
	"env exec git stash pop",
	"nohup exec git stash pop",
	"exec env FOO=1 git stash pop",
];

const depWrappers = [
	"exec pnpm install",
	"exec -c -- pnpm install --frozen-lockfile",
	"exec -a pnpm-alias pnpm add left-pad",
	"exec -- npm install",
	"exec -l -- yarn add left-pad",
	"exec bash -c 'pnpm install'",
];

const harmless = [
	"exec ls",
	"exec -cl bash",
	"exec -a renamed --version",
	"exec 2>/dev/null",
	"exec pnpm check",
	"exec git status",
];

it("worktree-guard: exec pass-through wrappers no longer bypass the git stash block", () => {
	for (const command of stashWrappers) {
		expect(containsGitStashCommand(command), `must block: ${command}`).toBe(true);
	}
});

it("worktree-guard: exec pass-through wrappers no longer bypass the dependency-install block", () => {
	for (const command of depWrappers) {
		expect(containsWorktreeDepInstallCommand(command), `must block: ${command}`).toBe(true);
	}
});

it("worktree-guard: exec's -c/-l/--/-a parsing does not misfire on normal commands", () => {
	for (const command of harmless) {
		expect(containsGitStashCommand(command), `must not misblock stash: ${command}`).toBe(false);
		expect(containsWorktreeDepInstallCommand(command), `must not misblock dependency install: ${command}`).toBe(false);
	}
	// `-a` takes a value only for exec: a shared table would treat `git` as `-a`'s value and miss the real command behind it.
	expect(containsGitStashCommand("time -a git stash"), "time's -a takes no value, so the git stash behind it must still be blocked").toBe(true);
	expect(containsWorktreeDepInstallCommand("nice -n 5 pnpm install"), "nice -n 5's value must still be skipped correctly").toBe(true);
});

it("worktree-guard: checkWorktreeToolCall gives the matching block reason for exec-prefixed commands", () => {
	const stash = checkWorktreeToolCall(
		{ toolName: "bash", input: { command: "exec -a probe git stash pop" } },
		"/tmp/whatever",
		{ isolated: true },
	);
	expect(stash?.block, "an exec-prefixed git stash must be blocked").toBe(true);
	expect(stash?.reason, "it should reuse the stash block reason").toBe(WORKTREE_STASH_BLOCK_REASON);

	const install = checkWorktreeToolCall(
		{ toolName: "bash", input: { command: "exec pnpm install" } },
		"/tmp/whatever",
		{ isolated: true },
	);
	expect(install?.block, "an exec-prefixed pnpm install must be blocked").toBe(true);
	expect(install?.reason, "it should reuse the dependency-install block reason").toBe(WORKTREE_DEP_INSTALL_BLOCK_REASON);

	expect(
		checkWorktreeToolCall({ toolName: "bash", input: { command: "exec pnpm check" } }, "/tmp/whatever", { isolated: true }),
		"exec pnpm check is a read-only check, so it must be let through",
	).toBe(undefined);
});
