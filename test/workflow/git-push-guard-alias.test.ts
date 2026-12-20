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

it("guard blocks GIT_CONFIG_* environment aliases and dynamic config entries", () => {
	const commands = [
		"GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0='!git push' git p",
		"GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=Alias.p GIT_CONFIG_VALUE_0='!git push' git p",
		"GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0=push git p",
		"env GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0='!git push' git p",
		"env GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=Alias.p GIT_CONFIG_VALUE_0='!git push' git p",
		'GIT_CONFIG_PARAMETERS="\'alias.p=!git push\'" git p',
		'GIT_CONFIG_PARAMETERS="\'Alias.p\'=\'!git push\'" git p',
		'env GIT_CONFIG_PARAMETERS="\'alias.p=!git push\'" git p',
		'GIT_CONFIG_PARAMETERS="$PARAMS" git p',
		"GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=$KEY GIT_CONFIG_VALUE_0='!git push' git p",
		"GIT_CONFIG_COUNT=$COUNT GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0='!git push' git p",
		'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0="$VAL" git p',
		"GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.pager GIT_CONFIG_VALUE_0=$PAGER git status",
		"GIT_CONFIG_COUNT=1 git p",
		"GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=core.pager GIT_CONFIG_VALUE_0=cat git status",
		"GIT_CONFIG_KEY_0=$(echo core.pager) GIT_CONFIG_PARAMETERS='core.pager=cat' git status",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
});

it("guard allows unrelated GIT_CONFIG_* environment entries and plain git status", () => {
	const commands = [
		"GIT_CONFIG_COUNT=0 git status",
		"GIT_CONFIG_COUNT=0 GIT_CONFIG_KEY_0=core.pager GIT_CONFIG_VALUE_0=cat git status",
		"GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.pager GIT_CONFIG_VALUE_0=cat git status",
		"env GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.pager GIT_CONFIG_VALUE_0=cat git status",
		'GIT_CONFIG_PARAMETERS="\'core.pager\'=\'cat\'" git status',
		'env GIT_CONFIG_PARAMETERS="\'core.pager\'=\'cat\'" git status',
		"GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=core.pager GIT_CONFIG_VALUE_0=cat GIT_CONFIG_KEY_1=user.name GIT_CONFIG_VALUE_1=test git status",
		"git status",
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
