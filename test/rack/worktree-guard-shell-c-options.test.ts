import { expect, it } from "vitest";

import {
	containsGitStashCommand,
	containsRawGitWorktreeMutateCommand,
	containsWorktreeDepInstallCommand,
	containsWorktreeNodeModulesSymlinkCommand,
	isPureSleepCommand,
} from "../../src/rack/worktree-guard.ts";

/**
 * Shell option parsing for `-c`: shells keep parsing options after `-c` until the first operand, so the command string is
 * the first non-option operand after skipping `--`, valueless options and value-taking option values.
 * `bash -c -x 'git stash'` / `bash -c -- 'git stash'` / `bash -c -O extglob 'git stash'` all really execute the payload.
 */
it("worktree-guard: `-c` payload is found past `--`, options and option values for every guard", () => {
	const stashCommands = [
		"bash -c -x 'git stash'",
		"bash -c -e -- 'git stash pop'",
		"bash -c -O extglob 'git stash'",
		"bash -c -o pipefail 'git stash'",
		"bash -c -- 'git stash'",
		"bash -o pipefail -c -- 'git stash'",
		"sh -lc -x 'git stash'",
		// `+` toggles are shell options too, so option scanning must not stop before `-c`.
		"bash +e -c 'git stash'",
		"bash +o pipefail -c 'git stash'",
		"sh +e -c 'git stash'",
		"bash +x +e -c -- 'git stash pop'",
		// `o`/`O` inside a combined short-option cluster still consumes the following option value.
		"bash -Oc extglob 'git stash'",
		"bash -oc pipefail 'git stash'",
		"bash +Oc extglob -c 'git stash'",
		// `+c` clusters hand the next operand to the shell as a command string too.
		"bash +c 'git stash'",
		"bash +lc 'git stash'",
		"bash +Oc extglob 'git stash'",
		"bash +Oc extglob -x 'git stash pop'",
		"sh +c 'git stash'",
	];
	for (const command of stashCommands) {
		expect(containsGitStashCommand(command), `stash must block: ${command}`).toBe(true);
	}

	const installCommands = [
		"bash -c -x 'pnpm install'",
		"bash -c -- 'npm install'",
		"sh -c -o pipefail 'yarn add left-pad'",
		"bash +O extglob -c 'pnpm install'",
		"bash +Oc extglob -c 'pnpm install'",
		"bash -Oc extglob 'pnpm install'",
		"bash -oc pipefail 'pnpm install'",
		"bash +c 'pnpm install'",
		"bash +lc 'yarn add left-pad'",
		"bash +Oc extglob 'pnpm install'",
	];
	for (const command of installCommands) {
		expect(containsWorktreeDepInstallCommand(command), `dep install must block: ${command}`).toBe(true);
	}

	expect(
		containsWorktreeNodeModulesSymlinkCommand("bash -c -x 'ln -s /repo/node_modules node_modules'"),
		"node_modules symlink must block through `-c` options",
	).toBe(true);
	expect(
		containsWorktreeNodeModulesSymlinkCommand("bash +O extglob -c 'ln -s /repo/node_modules node_modules'"),
		"node_modules symlink must block through `+` options before `-c`",
	).toBe(true);
	expect(
		containsRawGitWorktreeMutateCommand("bash -c -- 'git worktree add /tmp/x'", process.cwd()),
		"raw git worktree must block through `-c` options",
	).toBe(true);
	expect(
		containsRawGitWorktreeMutateCommand("bash +o pipefail -c 'git worktree add /tmp/x'", process.cwd()),
		"raw git worktree must block through `+` options before `-c`",
	).toBe(true);
	expect(
		containsWorktreeNodeModulesSymlinkCommand("bash +c 'ln -s /repo/node_modules node_modules'"),
		"node_modules symlink must block through `+c`",
	).toBe(true);
	expect(
		containsRawGitWorktreeMutateCommand("bash +Oc extglob 'git worktree add /tmp/x'", process.cwd()),
		"raw git worktree must block through `+Oc` option value consumption",
	).toBe(true);
	expect(isPureSleepCommand("bash -c -x 'sleep 30'"), "pure sleep must still be detected through `-c` options").toBe(true);
	expect(isPureSleepCommand("bash +e -c 'sleep 30'"), "pure sleep must still be detected through `+` options before `-c`").toBe(true);
	expect(isPureSleepCommand("bash +c 'sleep 30'"), "pure sleep must still be detected through `+c`").toBe(true);
});

it("worktree-guard: shell option parsing after `-c` does not misreport safe commands", () => {
	const safeStash = [
		"bash -c 'git status'",
		"bash -c -x 'git status'",
		"bash -c -- 'echo ok'",
		"bash -c -O extglob 'echo ok'",
		"bash -O extglob -c 'git status'",
		// `--` ends option parsing, so `-c` is a script filename here, not a command flag.
		"bash -- -c 'git stash'",
		"bash -O -c 'echo ok'",
		"bash +e -c 'git status'",
		"bash +o pipefail -c -- 'echo ok'",
		"bash +O extglob -c 'git status'",
		"sh +e -c 'git status'",
		// `--` ends option parsing, so `+e`/`-c` are operands here.
		"bash -- +e -c 'git stash'",
		"bash -Oc extglob 'echo ok'",
		"bash -oc pipefail 'git status'",
		"bash +Oc extglob -c 'echo ok'",
		"bash +c 'git status'",
		"bash +lc 'echo ok'",
		"bash +Oc extglob 'echo ok'",
		"sh +c 'git status'",
	];
	for (const command of safeStash) {
		expect(containsGitStashCommand(command), `must not misblock stash: ${command}`).toBe(false);
		expect(containsWorktreeDepInstallCommand(command), `must not misblock install: ${command}`).toBe(false);
	}
	expect(isPureSleepCommand("bash -c -x 'sleep 30 && git status'"), "a compound command is not pure sleep").toBe(false);
	expect(isPureSleepCommand("bash -c -x 'echo ok'"), "a non-sleep payload is not pure sleep").toBe(false);
	expect(isPureSleepCommand("bash +e -c 'echo ok'"), "a non-sleep `+` option payload is not pure sleep").toBe(false);
});
