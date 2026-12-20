/**
 * Regression tests for ANSI-C (`$'...'`) and locale (`$"..."`) quoting in the shared `git push`
 * guard. Bash folds these quotes into the surrounding word before execution, so the guard must
 * decode ANSI-C escapes and concatenate fragments instead of leaving a literal `$` in the token.
 */

import { expect, it } from "vitest";
import { validateBgTaskCommand } from "../../src/workflow/bg-tasks.ts";
import { containsGitPushCommand } from "../../src/workflow/git-push-guard.ts";
import { compileWorkflowGraph } from "../../src/workflow/graph-model.ts";
import { isTrustworthyVerificationCommand } from "../../src/workflow/verification.ts";

it("guard blocks ANSI-C and locale quoted git command names and push subcommands", () => {
	const commands = [
		"git $'push'",
		'git $"push"',
		"$'git' push",
		"g$'it' push",
		'g$"it" push',
		"$'g'it push",
		"g'i't push",
		"git $'pu'\"sh\"",
		"git p$'ush'",
		"git $'push' origin main",
		"$'git' $'push' origin main",
		"git -C . $'push' origin main",
		"env $'git' push",
		"bash -c \"git \\$'push'\"",
		"echo $(git $'push')",
		"echo `git $'push'`",
		'echo $"$(git push)"',
		"cat <(git $'push')",
		"find . -exec git $'push' \\;",
		"git $''push",
		'git $""push',
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
});

it("guard decodes ANSI-C escapes and merges concatenated quote fragments", () => {
	const commands = [
		"git $'p\\x75sh'",
		"git $'\\x70ush'",
		"git $'pu\\u0073h'",
		"$'\\u0067it' push",
		"git $'pu\\163h'",
		"$'g\\151t' push",
		"git $'\\U00000070ush'",
		"g$'i\\x74' $'p\\x75sh'",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
});

it("guard does not flag ANSI-C or locale quoted words that are not git push commands", () => {
	const commands = [
		"echo $'git push'",
		'echo $"git push"',
		'echo "git push"',
		"git status",
		"git $'status'",
		'git $"status"',
		'git $"diff"',
		"git commit -m $'git push'",
		"printf '%s' $'git push'",
		"rg $'git push' src",
		"echo $'git' push",
		"git $'pushx'",
		"git $'pu\\\\sh'",
		"git $'\\push'",
		"git $'pu\\xsh'",
		"echo $'it\\'s $(git push)'",
		"echo $'$(git push)'",
		"echo $(git $'status')",
		"git $'status' origin main",
		'echo $"it $(git status)"',
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must not flag: ${command}`).toBe(false);
	}
});

it("guarded call sites reject ANSI-C and locale quoted git push bypasses", () => {
	for (const check of ["git $'push' origin main", '$"git" push origin main', "bash -c \"git \\$'push'\""]) {
		expect(
			() => compileWorkflowGraph({ nodes: { g: { run: [check] } } }, { now: 1 }),
			`workflow run must refuse: ${check}`,
		).toThrow(/git push/);
		const result = validateBgTaskCommand(check);
		expect(result.ok, `bg_task must refuse: ${check}`).toBe(false);
		expect(isTrustworthyVerificationCommand(check), `verification must not trust: ${check}`).toBe(false);
	}
});
