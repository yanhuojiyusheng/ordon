/**
 * Regression tests for command substitutions in git subcommand and command-head positions.
 * An unresolved substitution (`__shell_substitution__`) previously slipped past the git subcommand and
 * command-head checks (`git $(cat /tmp/pushcmd)`, `git $(echo -n pu; echo sh) origin main`), while real
 * bash runs `git push`; it must fail closed without flagging non-git commands (`bash -c "$(pwd)"`).
 */

import { expect, it } from "vitest";
import { containsGitPushCommand } from "../../src/workflow/git-push-guard.ts";

it("guard fails closed on unresolved substitutions in git subcommand position", () => {
	const commands = [
		"git $(cat /tmp/pushcmd)",
		"git $(cat /tmp/pushcmd) origin main",
		"git `cat /tmp/pushcmd`",
		'git "$(cat /tmp/pushcmd)"',
		"git -C . $(cat /tmp/pushcmd)",
		'git -C . "$(cat /tmp/pushcmd)"',
		"git $(echo -n pu; echo sh) origin main",
		"git $(echo -n pu && echo sh) origin main",
		"git $(echo -n pu; echo -n sh) origin main",
		"git $(printf pu; printf sh) origin main",
		"git $($(echo -n pu; echo sh)) origin main",
		"git $($(echo echo push))",
		"git $($(echo echo push)) origin main",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
});

it("guard fails closed on unresolved substitutions in command-head position", () => {
	const commands = [
		"$(cat /tmp/pushcmd) push",
		'"$(cat /tmp/pushcmd)" push',
		"$(cat /tmp/pushcmd)",
		'bash -c "$(cat /tmp/pushcmd) push"',
		"$($(echo echo git push))",
		'"$(true)"$(cat /tmp/payload)',
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
});

it("guard keeps non-git substitution commands and legal git commands allowed", () => {
	const commands = [
		'bash -c "$(pwd)"',
		'bash -c "$(git status)"',
		'bash -c "$(echo git) status"',
		"git status",
		"git log --oneline -5",
		'git commit -m "$(cat /tmp/commit-msg)"',
		'git -C "$(pwd)" status',
		"git $(echo -n status)",
		'git "$(echo -n log)" --oneline',
		"echo $(cat /tmp/notes)",
		'bash -c "echo $(cat /tmp/notes)"',
		// Without `-n`, the newline between the two echo outputs splits words (`git pu sh ...`), not `git push`.
		"git $(echo pu; echo sh) origin main",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must not flag: ${command}`).toBe(false);
	}
});
