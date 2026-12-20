/**
 * Regression tests for inline git aliases (`git -c alias.<name>=<value> <name>`) in the shared
 * `git push` guard. Git expands inline aliases before executing the subcommand, so an alias that
 * resolves to `push` (directly, through a shell alias, or through chained/global-option values)
 * must be blocked while non-matching aliases and unused alias definitions stay allowed.
 */

import { expect, it } from "vitest";
import { validateBgTaskCommand } from "../../src/workflow/bg-tasks.ts";
import { containsGitPushCommand } from "../../src/workflow/git-push-guard.ts";
import { compileWorkflowGraph } from "../../src/workflow/graph-model.ts";
import { isTrustworthyVerificationCommand } from "../../src/workflow/verification.ts";

it("guard blocks inline aliases that expand to git push", () => {
	const commands = [
		"git -c alias.p=push p",
		'git -c "alias.p=push" p',
		"git -calias.p=push p",
		"git -c 'alias.p=push' p",
		"git -c alias.p='!git push' p",
		"git -c alias.p='!git push origin main' p",
		"git -c alias.a='!git' a push",
		"git -c alias.a='!git' a push origin main",
		"git -c alias.a='!git' a -c k=v push",
		"git -c alias.a='!git' a -- push",
		"git -c alias.a='!git $1' a push",
		"git -c alias.a='!git \"$@\"' a push",
		"git -c alias.a='!git ${1}' a push",
		"git -c alias.a='!git $@' a push",
		"git -c alias.a='!git $*' a push",
		"git -c alias.a='!git ${@}' a push",
		"git -c alias.a='!git $2' a status push",
		"git -c alias.p='push origin' p",
		"git -c alias.p='push origin' p main",
		"git -c alias.p='\"push\"' p",
		"git --no-pager -c alias.p=push p",
		"git -c alias.p=push -- p",
		"env git -c alias.p=push p",
		"git -c alias.p=push -c alias.q=push p",
		"git -c alias.q=push -c alias.p=q p",
		"git -c alias.p=q -c alias.q=push p",
		"git -c alias.p=status -c alias.q=push q",
		"git -c alias.p='-c alias.q=push q' p",
		"git -c alias.p='-c alias.q=push q' p arg",
		"git -c alias.p=p -c alias.q=push -c alias.p=q p",
		"git -c alias.p=p q; git -c alias.p=push p",
		"echo $(git -c alias.p=push p)",
		"bash -c 'git -c alias.p=push p'",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
});

it("guard allows inline aliases that do not expand to git push", () => {
	const commands = [
		"git -c alias.s=status s",
		"git -c alias.p=push status",
		"git -c alias.p=push",
		"git -c alias.p=status -c alias.p=push status",
		"git -c alias.p=push -c alias.p=status p",
		"git -c alias.p='!echo push' p",
		"git -c alias.a='!git' a --version",
		"git -c alias.a='!git' a status",
		"git -c alias.a='!git $1' a status",
		"git -c alias.a='!git \"$@\"' a status",
		"git -c alias.a='!git $2' a status",
		"git -c alias.a='!git $0' a push",
		"git -c alias.a='!git \"$1\"' a status",
		"git -c alias.a='!git \\$1' a push",
		"git -c \"alias.a=!git '$1'\" a push",
		"git -c \"alias.a=!git '$@'\" a push",
		"git -c alias.a='!git $1' a -c k=v status",
		"git -c alias.a='!echo push' a push",
		"git -c alias.p=p p",
		"git -c alias.p=q -c alias.q=p p",
		"git -c alias.p=q -c alias.q=r -c alias.r=p p",
		"git -c alias.p='-c alias.q=status q' p",
		"git -c alias.p=status p",
		"git -c k=v status",
		"git status p",
		"echo git -c alias.p=push p",
		"git -c alias.p=push status; git status",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must not flag: ${command}`).toBe(false);
	}
});

it("guard blocks --config-env alias definitions and dynamic config-env keys", () => {
	const commands = [
		"FOO='!git push' git --config-env=alias.p=FOO p",
		"FOO='!git push' git --config-env alias.p=FOO p",
		"git --config-env=Alias.p=FOO p",
		"git --config-env Alias.p=FOO p",
		"git --config-env=alias.p=FOO status",
		"git --config-env=$K p",
		'git --config-env="$K" p',
		'git --config-env=alias.p="$FOO" p',
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
});

it("guard allows unrelated --config-env git invocations", () => {
	const commands = [
		"git --config-env=core.pager=PAGER status",
		"git --config-env core.pager=PAGER status",
		"git --config-env=core.pager=PAGER git status",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must not flag: ${command}`).toBe(false);
	}
});

it("guarded call sites reject inline alias git push bypasses", () => {
	for (const check of [
		"git -c alias.p=push p",
		'git -c "alias.p=push" p',
		"git -calias.p=push p",
		"git -c alias.p='!git push' p",
		"git -c alias.a='!git' a push",
	]) {
		expect(
			() => compileWorkflowGraph({ nodes: { g: { run: [check] } } }, { now: 1 }),
			`workflow run must refuse: ${check}`,
		).toThrow(/git push/);
		const result = validateBgTaskCommand(check);
		expect(result.ok, `bg_task must refuse: ${check}`).toBe(false);
		expect(isTrustworthyVerificationCommand(check), `verification must not trust: ${check}`).toBe(false);
	}
});
