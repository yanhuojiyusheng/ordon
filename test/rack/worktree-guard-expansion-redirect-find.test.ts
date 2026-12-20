import { expect, it } from "vitest";

import {
	containsGitStashCommand,
	containsRawGitWorktreeMutateCommand,
	containsWorktreeDepInstallCommand,
	containsWorktreeNodeModulesSymlinkCommand,
} from "../../src/rack/worktree-guard.ts";

/**
 * Glued output/input redirections (`>/dev/null`, `2>&1`) are split by the shell, so the command word ends at the redirect
 * operator even without whitespace. Quoted or escaped `>` stays part of the word and must not trigger the guard.
 */
it("worktree-guard: unquoted glued redirects split words, quoted/escaped ones do not", () => {
	const blocked = [
		"git stash>/dev/null",
		"git stash>>/dev/null",
		"git stash>/dev/null 2>&1",
		"git stash 2>/dev/null",
		"git stash &>/dev/null",
		"git stash pop>/tmp/out",
		"git stash 1>/dev/null 2>&1",
	];
	for (const command of blocked) {
		expect(containsGitStashCommand(command), `stash must block: ${command}`).toBe(true);
	}

	const allowed = [
		"git 'stash>/dev/null'",
		'git "stash>/dev/null"',
		"git stash\\>/dev/null",
		"echo git stash>/dev/null",
		"printf 'git stash>/dev/null'",
		"git status>/dev/null",
	];
	for (const command of allowed) {
		expect(containsGitStashCommand(command), `must not block: ${command}`).toBe(false);
	}
});

it("worktree-guard: pwsh/powershell -Command and -NoProfile no longer swallow their payload", () => {
	const stashCommands = [
		"pwsh -Command 'git stash'",
		"pwsh -NoProfile -Command 'git stash'",
		"pwsh -NoProfile -c 'git stash'",
		"pwsh.exe -NoProfile -Command 'git stash'",
		"powershell -NoProfile -Command 'git stash'",
		"powershell.exe -Command 'git stash pop'",
	];
	for (const command of stashCommands) {
		expect(containsGitStashCommand(command), `stash must block: ${command}`).toBe(true);
	}
	expect(containsWorktreeDepInstallCommand("pwsh -NoProfile -Command 'pnpm install'")).toBe(true);
	expect(containsWorktreeNodeModulesSymlinkCommand("powershell -Command 'ln -s /repo/node_modules node_modules'")).toBe(
		true,
	);
	expect(containsRawGitWorktreeMutateCommand("pwsh -Command 'git worktree add /tmp/x'", process.cwd())).toBe(true);

	// POSIX short-option clusters still consume their `-O`/`-o` option value before the command string.
	const posixClusters = [
		"bash -Oc extglob 'git stash'",
		"bash -cO extglob 'git stash'",
		"bash +Oc extglob 'git stash'",
		"bash -lcO extglob 'git stash'",
	];
	for (const command of posixClusters) {
		expect(containsGitStashCommand(command), `POSIX cluster stash must block: ${command}`).toBe(true);
	}

	expect(containsGitStashCommand("pwsh -NoProfile -Command 'git status'")).toBe(false);
	expect(containsWorktreeDepInstallCommand("pwsh -NoProfile -Command 'pnpm test'")).toBe(false);
	expect(containsRawGitWorktreeMutateCommand("pwsh -NoProfile -Command 'git worktree list'", process.cwd())).toBe(false);
});

/**
 * When an unquoted expansion folds to an empty command-head slot (`$BIN stash`) the binary is unknown, so the remaining
 * dangerous subcommands must still fail closed; safe invocations like `$BIN --version` stay allowed.
 */
it("worktree-guard: expanded command heads fail closed on dangerous subcommands without flagging --version", () => {
	for (const command of [
		"$BIN stash",
		"$BIN stash list",
		'"$BIN" stash pop',
		"env $BIN stash",
		"FOO=1 $BIN stash",
		"sudo $BIN stash",
	]) {
		expect(containsGitStashCommand(command), `expanded stash must block: ${command}`).toBe(true);
	}

	for (const command of ["$BIN pnpm install", "$BIN npm i", "$BIN yarn add left-pad", '$BIN "npm" ci']) {
		expect(containsWorktreeDepInstallCommand(command), `expanded install must block: ${command}`).toBe(true);
	}

	for (const command of [
		"$BIN ln -s /repo/node_modules node_modules",
		"env $BIN ln -s /repo/node_modules node_modules",
	]) {
		expect(containsWorktreeNodeModulesSymlinkCommand(command), `expanded symlink must block: ${command}`).toBe(true);
	}

	for (const command of [
		"$BIN git worktree add /tmp/x",
		"$BIN worktree remove /tmp/x",
		'"$BIN" -C /repo worktree move /tmp/a /tmp/b',
	]) {
		expect(containsRawGitWorktreeMutateCommand(command, process.cwd()), `expanded worktree must block: ${command}`).toBe(
			true,
		);
	}

	for (const command of ["$BIN --version", "$BIN --help", "$BIN status", "$BIN git status"]) {
		expect(containsGitStashCommand(command), `stash must allow: ${command}`).toBe(false);
		expect(containsWorktreeDepInstallCommand(command), `dep install must allow: ${command}`).toBe(false);
		expect(containsWorktreeNodeModulesSymlinkCommand(command), `symlink must allow: ${command}`).toBe(false);
		expect(containsRawGitWorktreeMutateCommand(command, process.cwd()), `worktree must allow: ${command}`).toBe(false);
	}
	expect(containsWorktreeDepInstallCommand("$BIN pnpm test")).toBe(false);
	expect(containsRawGitWorktreeMutateCommand("$BIN git worktree list", process.cwd())).toBe(false);
	expect(containsGitStashCommand("$BIN bash script.sh")).toBe(false);

	// Variable directory prefixes with a literal binary basename must not trigger unknown-head fallbacks, and
	// trailing single-letter args on an expanded binary must not be misread as package-manager subcommands.
	for (const command of [
		'"$HOME/bin/git" add file.ts',
		'"$HOME/.local/bin/rg" a src/',
		'"$HOME/.local/bin/rg" stash src/',
		'"$HOME/.local/bin/rg" worktree src/',
		'"$VENV/bin/python" script.py i',
		'"$HOME/bin/rm" tmp.txt',
		"$BIN script.py a",
		"find . -exec \"$HOME/bin/git\" add {} \\;",
	]) {
		expect(containsGitStashCommand(command), `path-prefixed/trailing-arg stash must allow: ${command}`).toBe(false);
		expect(containsWorktreeDepInstallCommand(command), `path-prefixed/trailing-arg install must allow: ${command}`).toBe(
			false,
		);
		expect(
			containsRawGitWorktreeMutateCommand(command, process.cwd()),
			`path-prefixed/trailing-arg worktree must allow: ${command}`,
		).toBe(false);
	}
	// Real mutations through variable-prefixed real binaries or expanded subcommand position still block.
	expect(containsGitStashCommand('"$HOME/bin/git" stash')).toBe(true);
	expect(containsWorktreeDepInstallCommand('"$HOME/bin/pnpm" install')).toBe(true);
	expect(containsWorktreeDepInstallCommand("$BIN install")).toBe(true);
	expect(containsWorktreeDepInstallCommand("$BIN -C . add left-pad")).toBe(true);
});

/**
 * `find -exec/-execdir/-ok/-okdir <cmd> … ;|+` executes a nested command line; every worktree guard must inspect that
 * payload recursively, including quoted words and expanded command heads passed through the joined payload.
 */
it("worktree-guard: find -exec/-execdir/-ok/-okdir payloads are checked recursively", () => {
	for (const command of [
		"find . -exec git stash \\;",
		"find . -execdir git stash \\;",
		"find . -ok git stash \\;",
		"find . -okdir git stash \\;",
		"find -L . -exec 'git' 'stash' \\;",
		"find . -exec env git stash \\;",
		"find . -exec bash -c 'git stash' \\;",
		"find . -exec git stash {} +",
		"find . -exec echo ok \\; -exec git stash {} +",
		"find . -exec $BIN stash \\;",
	]) {
		expect(containsGitStashCommand(command), `find stash must block: ${command}`).toBe(true);
	}

	for (const command of [
		"find . -exec pnpm install \\;",
		"find . -execdir sh -c 'pnpm install' \\;",
		"find . -ok npm i \\;",
		"find . -okdir yarn add left-pad {} +",
		"find . -exec $BIN pnpm install \\;",
	]) {
		expect(containsWorktreeDepInstallCommand(command), `find install must block: ${command}`).toBe(true);
	}

	for (const command of [
		"find . -exec ln -s /repo/node_modules node_modules \\;",
		"find . -execdir sh -c 'ln -s /repo/node_modules node_modules' \\;",
		"find . -ok $BIN ln -s /repo/node_modules node_modules \\;",
	]) {
		expect(containsWorktreeNodeModulesSymlinkCommand(command), `find symlink must block: ${command}`).toBe(true);
	}

	for (const command of [
		"find . -exec git worktree add /tmp/x \\;",
		"find . -execdir sh -c 'git worktree remove /tmp/x' \\;",
		"find . -okdir $BIN git worktree prune \\;",
	]) {
		expect(containsRawGitWorktreeMutateCommand(command, process.cwd()), `find worktree must block: ${command}`).toBe(
			true,
		);
	}

	for (const command of [
		"find . -exec echo safe \\;",
		"find . -exec git status \\;",
		"find . -exec rg 'git stash' . \\;",
		"find . -exec echo 'git stash' \\;",
		"find . -exec pnpm test \\;",
		"find . -exec git worktree list \\;",
	]) {
		expect(containsGitStashCommand(command), `find stash must allow: ${command}`).toBe(false);
		expect(containsWorktreeDepInstallCommand(command), `find install must allow: ${command}`).toBe(false);
		expect(containsWorktreeNodeModulesSymlinkCommand(command), `find symlink must allow: ${command}`).toBe(false);
		expect(containsRawGitWorktreeMutateCommand(command, process.cwd()), `find worktree must allow: ${command}`).toBe(
			false,
		);
	}
});
