import { expect, it } from "vitest";

import {
	checkWorktreeToolCall,
	containsCrossWorktreeWriteCommand,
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

	// `-s`/`--stdin` treats positional args as `$1...` rather than a script filename, so piped/stdin shells stay blocked.
	for (const command of [
		"echo 'git stash' | bash -s foo",
		"echo 'git stash' | bash -s -- foo",
		"printf 'git stash\\n' | sh -s x",
		"bash -s foo <<< 'git stash'",
		"echo 'git stash' | bash --stdin foo",
		"echo 'git stash' | bash -es foo",
	]) {
		expect(containsGitStashCommand(command), `stdin -s with positional arg must block: ${command}`).toBe(true);
	}
	expect(containsGitStashCommand("bash script.sh -s foo")).toBe(false);
	expect(containsGitStashCommand("bash -s --version")).toBe(false);
});

it("worktree-guard: pwsh/powershell use dedicated option parsing for prefixes and value options", () => {
	const stashCommands = [
		"pwsh -c git stash",
		"pwsh -c 'git stash'",
		"pwsh -co git stash",
		"pwsh -com git stash",
		"pwsh -Command 'git stash'",
		"pwsh -command 'git stash pop'",
		"pwsh -COMMAND 'git stash'",
		"pwsh.exe -C git stash",
		"powershell -NoProfile -Command 'git stash'",
		"powershell.exe -NoExit -c git stash",
		// Case-insensitive valueless switch prefixes.
		"pwsh -nop -Command 'git stash'",
		"pwsh -nopro -c git stash",
		"pwsh -noe -Command 'git stash'",
		"pwsh -nol -Command 'git stash'",
		"pwsh -noni -Command 'git stash'",
		// Value-taking options consume their value before the command payload.
		"pwsh -ExecutionPolicy Bypass -Command 'git stash'",
		"pwsh -ex Bypass -c git stash",
		"pwsh -ep Bypass -c git stash",
		"pwsh -WindowStyle Hidden -Command 'git stash'",
		"pwsh -w Hidden -Command 'git stash'",
		"pwsh -WorkingDirectory /tmp -Command 'git stash'",
		"pwsh -wd /tmp -c git stash",
		"pwsh -ConfigurationName Test -Command 'git stash'",
		"pwsh -config Test -c git stash",
		"pwsh -InputFormat Text -Command 'git stash'",
		"pwsh -inp Text -c git stash",
		"pwsh -if Text -c git stash",
		"pwsh -OutputFormat Text -Command 'git stash'",
		"pwsh -o Text -c git stash",
		"pwsh -of Text -c git stash",
		"pwsh -SettingsFile /tmp/s.json -Command 'git stash'",
		"pwsh -settings /tmp/s.json -c git stash",
		"pwsh -CustomPipeName pipe1 -Command 'git stash'",
		"pwsh -cus pipe1 -c git stash",
		"powershell -Version 2.0 -Command 'git stash'",
		"powershell -version 2.0 -command 'git stash'",
		"powershell -ver 2.0 -Command 'git stash'",
		"powershell -v 2.0 -Command 'git stash'",
		"powershell -PSConsoleFile x.psc1 -Command 'git stash'",
		"powershell -psconsolefile x.psc1 -command 'git stash'",
		"powershell -psc x.psc1 -Command 'git stash'",
		"powershell -ps x.psc1 -Command 'git stash'",
	];
	for (const command of stashCommands) {
		expect(containsGitStashCommand(command), `stash must block: ${command}`).toBe(true);
	}
	for (const command of [
		"pwsh -c pnpm install",
		"pwsh -NoProfile -WindowStyle Hidden -Command 'pnpm install'",
		"powershell -WD /tmp -Command 'pnpm install'",
	]) {
		expect(containsWorktreeDepInstallCommand(command), `dep install must block: ${command}`).toBe(true);
	}
	for (const command of [
		"pwsh -c 'git status'",
		"pwsh -NoProfile -Command 'git status'",
		"pwsh -NoProfile -ExecutionPolicy Bypass -Command 'pnpm test'",
		"pwsh -nop -nol -Command 'git status'",
		"pwsh -WindowStyle Hidden -WorkingDirectory /tmp -Command 'git status'",
		"pwsh -File script.ps1",
		"pwsh -NoProfile",
		"powershell -Version 2.0 -Command 'git status'",
		"powershell -PSConsoleFile x.psc1 -Command 'git status'",
	]) {
		expect(containsGitStashCommand(command), `must not misblock stash: ${command}`).toBe(false);
		expect(containsWorktreeDepInstallCommand(command), `must not misblock install: ${command}`).toBe(false);
	}
});

it("worktree-guard: pwsh `-Command -` reads an unknown stdin payload and must fail closed", () => {
	const stdinCommands = [
		"pwsh -Command -",
		"pwsh -c -",
		"pwsh -Command '-'",
		"pwsh -Command:-",
		"powershell -Command -",
		"powershell -NoProfile -Command -",
		"powershell.exe -c -",
		"printf 'git stash' | pwsh -Command -",
	];
	for (const command of stdinCommands) {
		expect(containsGitStashCommand(command), `stash must block unknown pwsh stdin: ${command}`).toBe(true);
		expect(containsWorktreeDepInstallCommand(command), `dep install must block unknown pwsh stdin: ${command}`).toBe(true);
		expect(containsWorktreeNodeModulesSymlinkCommand(command), `symlink must block unknown pwsh stdin: ${command}`).toBe(true);
		expect(
			containsRawGitWorktreeMutateCommand(command, process.cwd()),
			`raw git worktree must block unknown pwsh stdin: ${command}`,
		).toBe(true);
	}
	for (const command of ["pwsh -Command 'git status'", "pwsh -c 'pnpm test'", "pwsh -NoProfile -Command 'git status'"]) {
		expect(containsGitStashCommand(command), `literal pwsh command must not misblock stash: ${command}`).toBe(false);
		expect(containsWorktreeDepInstallCommand(command), `literal pwsh command must not misblock install: ${command}`).toBe(false);
	}
});

it("worktree-guard: pwsh -EncodedCommand and abbreviations fail closed for every guard", () => {
	const encodedCommands = [
		"pwsh -EncodedCommand Z2l0IHN0YXNo",
		"pwsh -enc Z2l0IHN0YXNo",
		"pwsh -ec Z2l0IHN0YXNo",
		"pwsh -e Z2l0IHN0YXNo",
		"pwsh -ENCODEDCOMMAND Z2l0IHN0YXNo",
		"pwsh -EncodedCommand:Z2l0IHN0YXNo",
		"powershell -NoProfile -enc Z2l0IHN0YXNo",
	];
	for (const command of encodedCommands) {
		expect(containsGitStashCommand(command), `encoded stash must block: ${command}`).toBe(true);
		expect(containsWorktreeDepInstallCommand(command), `encoded dep install must block: ${command}`).toBe(true);
		expect(containsCrossWorktreeWriteCommand(command, process.cwd()), `encoded cross-wt write must block: ${command}`).toBe(
			true,
		);
		expect(containsRawGitWorktreeMutateCommand(command, process.cwd()), `encoded raw git worktree must block: ${command}`).toBe(
			true,
		);
		expect(
			checkWorktreeToolCall(
				{ toolName: "bash", input: { command } },
				process.cwd(),
				{ isolated: true, repoRoot: process.cwd(), role: "worker" },
			),
			`checkWorktreeToolCall must block encoded command: ${command}`,
		).toBeDefined();
	}
	for (const command of [
		"pwsh -ExecutionPolicy Bypass -File script.ps1",
		"powershell -ExecutionPolicy Bypass -File script.ps1",
		"pwsh -Command 'git status'",
		"pwsh -NoProfile -Command 'pnpm test'",
	]) {
		expect(containsGitStashCommand(command), `safe pwsh command must not block stash: ${command}`).toBe(false);
		expect(containsWorktreeDepInstallCommand(command), `safe pwsh command must not block install: ${command}`).toBe(false);
		expect(containsCrossWorktreeWriteCommand(command, process.cwd()), `safe pwsh command must not block cross-wt: ${command}`).toBe(
			false,
		);
		expect(containsRawGitWorktreeMutateCommand(command, process.cwd()), `safe pwsh command must not block raw git worktree: ${command}`).toBe(
			false,
		);
	}
});

it("worktree-guard: zsh --emulate value and POSIX long single-dash options are parsed correctly", () => {
	expect(containsGitStashCommand("zsh --emulate sh -c 'git stash'"), "zsh --emulate sh -c stash must block").toBe(true);
	expect(containsGitStashCommand("zsh --emulate sh -c 'git status'"), "zsh --emulate sh -c status stays allowed").toBe(false);
	expect(containsWorktreeDepInstallCommand("zsh --emulate sh -c 'pnpm install'"), "zsh --emulate install must block").toBe(
		true,
	);
	// Real uppercase POSIX short flags still combine with `c` (`-C` noclobber, `-Ec`/`-Bc`/`-Hc`/`-Pc`/`-Tc`).
	for (const command of [
		"bash -Cc 'git stash'",
		"bash -Ec 'git stash'",
		"bash -Bc 'git stash'",
		"bash -Hc 'git stash'",
		"bash -Pc 'git stash'",
		"bash -Tc 'git stash'",
		"zsh -Ec 'git stash'",
		"zsh -Pc 'git stash'",
	]) {
		expect(containsGitStashCommand(command), `uppercase short flag cluster with -c must block: ${command}`).toBe(true);
	}
	for (const command of [
		"bash -Cc 'git status'",
		"bash -Ec 'git status'",
		"bash -Bc 'echo ok'",
		"bash -Hc 'git status'",
		"bash -Pc 'pnpm test'",
		"bash -Tc 'git status'",
		"zsh -Ec 'git status'",
	]) {
		expect(containsGitStashCommand(command), `uppercase short flag cluster with -c stays allowed: ${command}`).toBe(false);
		expect(containsWorktreeDepInstallCommand(command), `uppercase short flag cluster with -c stays allowed: ${command}`).toBe(false);
	}
	// Uppercase short clusters containing `o`/`O` consume their following value option word.
	for (const command of [
		"bash -Eo pipefail -c 'git stash'",
		"bash -Ho pipefail -c 'git stash'",
		"bash -Bo pipefail -c 'git stash'",
		"bash -OE extglob -c 'git stash'",
		"zsh -Eo pipefail -c 'git stash'",
		"zsh -OE extglob -c 'git stash'",
	]) {
		expect(containsGitStashCommand(command), `uppercase value cluster must block stash: ${command}`).toBe(true);
	}
	for (const command of [
		"bash -Eo pipefail -c 'git status'",
		"bash -Ho pipefail -c 'echo ok'",
		"bash -Bo pipefail -c 'pnpm test'",
		"bash -OE extglob -c 'git status'",
		"zsh -Eo pipefail -c 'git status'",
		"zsh -OE extglob -c 'echo ok'",
	]) {
		expect(containsGitStashCommand(command), `uppercase value cluster stays allowed: ${command}`).toBe(false);
		expect(containsWorktreeDepInstallCommand(command), `uppercase value cluster stays allowed: ${command}`).toBe(false);
	}
	// `-Ec` (and similar uppercase clusters) inside a `-c` payload keeps sleep detection working.
	expect(isPureSleepCommand("bash -Ec 'sleep 30'"), "uppercase `-Ec` sleep payload must be detected").toBe(true);
	expect(isPureSleepCommand("bash -Eo pipefail -c 'sleep 30'"), "uppercase `-Eo` cluster sleep payload must be detected").toBe(true);
	expect(isPureSleepCommand("bash -Ec 'echo ok'"), "uppercase `-Ec` non-sleep payload stays allowed").toBe(false);
});
