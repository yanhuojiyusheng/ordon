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
		"git --config-env=user.name=USER status",
		"git --config-env user.name=USER status",
		"git --config-env=user.name=USER git status",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must not flag: ${command}`).toBe(false);
	}
});

it("guard blocks executable git config keys via -c", () => {
	const keys = [
		"core.fsmonitor",
		"diff.external",
		"core.sshCommand",
		"credential.helper",
		"core.editor",
		"core.pager",
		"core.hooksPath",
		"core.gitProxy",
		"core.askPass",
		"sequence.editor",
		"pager.less",
		"difftool.vim.cmd",
		"mergetool.vim.cmd",
		"filter.lfs.clean",
		"filter.lfs.smudge",
	];
	const commands = [
		"git -c core.fsmonitor='git push origin main #' status",
		"git -c diff.external='git push origin main #' diff",
		"git -c core.sshCommand='git push origin main #' fetch",
		"git -c credential.helper='!git push origin main #' credential fill",
		"git -c credential.helper='git push origin main #' credential fill",
		"git -c core.editor='git push origin main #' commit",
		"git -c core.pager='git push origin main' log",
		"git -c Core.Pager='git push origin main' log",
		"git -c CORE.FSMONITOR='git push origin main #' status",
		"git -c core.pager=$PAGER status",
		'git -c core.pager="$PAGER" status',
		"git -c core.pager='$PAGER' status",
		...keys.flatMap((key) => [
			`git -c ${key}='git push origin main #' status`,
			`git -c${key}='!git push origin main #' status`,
		]),
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
});

it("guard blocks executable git config keys via --config-env", () => {
	const keys = [
		"core.fsmonitor",
		"diff.external",
		"core.sshCommand",
		"credential.helper",
		"core.editor",
		"core.pager",
		"core.hooksPath",
		"core.gitProxy",
		"core.askPass",
		"sequence.editor",
		"pager.less",
		"difftool.vim.cmd",
		"mergetool.vim.cmd",
		"filter.lfs.clean",
		"filter.lfs.smudge",
		"alias.p",
	];
	for (const key of keys) {
		for (const command of [
			`git --config-env=${key}=ENVVAR status`,
			`git --config-env ${key}=ENVVAR status`,
			`git --config-env=${key.toUpperCase()}=ENVVAR status`,
		]) {
			expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
		}
	}
});

it("guard allows static safe executable git config commands", () => {
	const commands = [
		"git -c core.pager=cat status",
		"git -c core.fsmonitor=false status",
		"git -c Core.Pager=cat status",
		"git -c core.editor=vim commit -m test",
		"git -c core.sshCommand='ssh -o BatchMode=yes host' fetch",
		"git -c diff.external=/usr/bin/diff diff",
		"git -c credential.helper=cache status",
		"git -c pager.less=less log",
		"git -c filter.lfs.clean='git-lfs clean' status",
		"git -c core.pager='git status' log",
		"git --config-env=user.name=USER status",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must not flag: ${command}`).toBe(false);
	}
});

it("guard blocks tar command and other executable git config keys via -c and config set", () => {
	const keys = [
		"tar.evil.command",
		"uploadpack.packObjectsHook",
		"core.alternateRefsCommand",
		"merge.evil.driver",
		"filter.evil.process",
		"diff.evil.textconv",
		"gpg.program",
		"gpg.openpgp.program",
	];
	const commands = [
		"git -c tar.evil.command='git push origin master' archive --format=evil -o /dev/null HEAD",
		"git config tar.evil.command 'git push' && git archive --format=evil HEAD",
		"git config set tar.evil.command 'git push' && git archive --format=evil HEAD",
		...keys.flatMap((key) => [
			`git -c ${key}='git push origin main #' status`,
			`git -c ${key.toUpperCase()}='!git push origin main #' status`,
			`git config set ${key} 'git push' && git status`,
		]),
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
});

it("guard blocks --config-env for tar command and other executable git config keys", () => {
	const keys = [
		"tar.evil.command",
		"uploadpack.packObjectsHook",
		"core.alternateRefsCommand",
		"merge.evil.driver",
		"filter.evil.process",
		"diff.evil.textconv",
		"gpg.program",
		"gpg.openpgp.program",
	];
	for (const key of keys) {
		for (const command of [
			`git --config-env=${key}=ENVVAR status`,
			`git --config-env ${key}=ENVVAR status`,
			`git --config-env=${key.toUpperCase()}=ENVVAR status`,
		]) {
			expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
		}
	}
});

it("guard allows safe static values for tar command and other executable git config keys", () => {
	const commands = [
		"git -c tar.tgz.command='gzip -cn' archive --format=tgz HEAD",
		"git -c uploadpack.packObjectsHook='cat ok' upload-pack .",
		"git -c core.alternateRefsCommand='cat refs' for-each-ref",
		"git -c merge.ours.driver=true merge",
		"git -c filter.lfs.process='git-lfs filter-process' status",
		"git -c diff.src.textconv='diff -u' diff",
		"git -c gpg.program=gpg status",
		"git -c gpg.openpgp.program=gpg status",
		"git config tar.tgz.command 'gzip -cn' && git archive --format=tgz HEAD",
		"git config set tar.tgz.command 'gzip -cn' && git archive --format=tgz HEAD",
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

it("guard blocks GIT_CONFIG_* aliases inherited across compound segments", () => {
	const commands = [
		"export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0='!git push'; git p",
		"export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0='!git push'\ngit p",
		"export GIT_CONFIG_COUNT=1; export GIT_CONFIG_KEY_0=alias.p; export GIT_CONFIG_VALUE_0='!git push'; git p",
		"declare -x GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0='!git push'; git p",
		"typeset -x GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0='!git push'; git p",
		"local GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0='!git push'; git p",
		"f() { local GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0='!git push'; git p; }",
		"GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0='!git push'; git p",
		"GIT_CONFIG_COUNT=1\nGIT_CONFIG_KEY_0=alias.p\nGIT_CONFIG_VALUE_0='!git push'\ngit p",
		'export GIT_CONFIG_PARAMETERS="\'alias.p\'=\'!git push\'"; git p',
		"export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0='!git push'; export GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_1=alias.q GIT_CONFIG_VALUE_1=push; git q",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
});

it("guard keeps fail-closed checks for inherited GIT_CONFIG_* alias state", () => {
	const commands = [
		"export GIT_CONFIG_COUNT=1; git p",
		"export GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0='!git push'; git p",
		"export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=$KEY GIT_CONFIG_VALUE_0='!git push'; git p",
		'export GIT_CONFIG_PARAMETERS="$PARAMS"; git p',
		"declare -x GIT_CONFIG_COUNT=$(echo 1) GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0='!git push'; git p",
		"export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0='!git push'; unset -f GIT_CONFIG_KEY_0; git p",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
});

it("guard allows inherited GIT_CONFIG_* unrelated config and cleared aliases", () => {
	const commands = [
		"export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.pager GIT_CONFIG_VALUE_0=cat; git status",
		"export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.pager GIT_CONFIG_VALUE_0=cat\ngit status",
		"declare -x GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.pager GIT_CONFIG_VALUE_0=cat; git status",
		"typeset -x GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.pager GIT_CONFIG_VALUE_0=cat; git status",
		"local GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.pager GIT_CONFIG_VALUE_0=cat; git status",
		"GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.pager GIT_CONFIG_VALUE_0=cat; git status",
		"export GIT_CONFIG_COUNT=0; git status",
		'export GIT_CONFIG_PARAMETERS="\'core.pager\'=\'cat\'"; git status',
		"export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0='!git push'; unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0; git status",
		"export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0='!git push'; unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0; git p",
		"GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0='!git push' echo ok; git status",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must not flag: ${command}`).toBe(false);
	}
});

it("guard blocks external git config env and include directives", () => {
	const commands = [
		"GIT_CONFIG_GLOBAL=/tmp/evil git p",
		"env GIT_CONFIG_GLOBAL=/tmp/evil git p",
		"export GIT_CONFIG_GLOBAL=/tmp/evil; git p",
		"declare -x GIT_CONFIG_GLOBAL=/tmp/evil; git p",
		"typeset -x GIT_CONFIG_GLOBAL=/tmp/evil; git status",
		"local GIT_CONFIG_GLOBAL=/tmp/evil; git p",
		"GIT_CONFIG_GLOBAL=/tmp/evil\ngit p",
		"GIT_CONFIG_SYSTEM=/tmp/evil git p",
		"env GIT_CONFIG_SYSTEM=/tmp/evil git status",
		"export GIT_CONFIG_SYSTEM=/tmp/evil; git p",
		"declare -x GIT_CONFIG_SYSTEM=/tmp/evil; git p",
		"typeset -x GIT_CONFIG_SYSTEM=/tmp/evil; git status",
		"local GIT_CONFIG_SYSTEM=/tmp/evil; git p",
		"GIT_CONFIG_SYSTEM=/tmp/evil; git p",
		"git -c include.path=/tmp/evil status",
		"git -cinclude.path=/tmp/evil status",
		"git -c includeIf.gitdir:/repo/.path=/tmp/evil status",
		"git -c includeif.gitdir:/repo/.path=/tmp/evil status",
		"git --config-env=include.path=INCLUDED status",
		"git --config-env=includeIf.gitdir:/repo/.path=INCLUDED status",
		"git --config-env includeif.gitdir:/repo/.path=INCLUDED p",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
});

it("guard allows ordinary git commands without external config injection", () => {
	const commands = [
		"git status",
		"git -c core.pager=cat status",
		"git --config-env=user.name=USER status",
		"env GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.pager GIT_CONFIG_VALUE_0=cat git status",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must not flag: ${command}`).toBe(false);
	}
});

it("guard blocks executable git environment variables that run git push", () => {
	const names = [
		"GIT_SSH_COMMAND",
		"GIT_EXTERNAL_DIFF",
		"GIT_PAGER",
		"GIT_EDITOR",
		"GIT_ASKPASS",
		"GIT_SEQUENCE_EDITOR",
	];
	const commands = [
		"GIT_SSH_COMMAND='git push origin main #' git fetch",
		"GIT_EXTERNAL_DIFF='git push origin main' git diff",
		"GIT_PAGER='git push origin main' git log",
		"GIT_EDITOR='git push origin main' git commit -m test",
		"GIT_ASKPASS='git push origin main' git fetch",
		"GIT_SEQUENCE_EDITOR='git push origin main' git rebase -i HEAD",
		"GIT_PAGER='git -C . push origin main' git log",
		"GIT_EDITOR='!git push origin main' git commit -m test",
		"export GIT_PAGER='git push origin main'; unset -f GIT_PAGER; git log",
	];
	for (const name of names) {
		commands.push(
			`${name}='git push origin main #' git status`,
			`env ${name}='git push origin main #' git status`,
			`export ${name}='git push origin main #'; git status`,
			`declare -x ${name}='git push origin main #'; git status`,
			`typeset -x ${name}='git push origin main #'; git status`,
			`local ${name}='git push origin main #'; git status`,
			`${name}='git push origin main #'\ngit status`,
			`${name}=$CMD git status`,
			`env ${name}="$CMD" git status`,
		);
	}
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
});

it("guard allows static safe executable git environment variables and clears them with unset", () => {
	const names = [
		"GIT_SSH_COMMAND",
		"GIT_EXTERNAL_DIFF",
		"GIT_PAGER",
		"GIT_EDITOR",
		"GIT_ASKPASS",
		"GIT_SEQUENCE_EDITOR",
	];
	const commands = [
		"GIT_SSH_COMMAND='ssh -o BatchMode=yes' git fetch",
		"GIT_EXTERNAL_DIFF=diff git diff",
		"GIT_PAGER=cat git log",
		"GIT_EDITOR=vim git commit -m test",
		"GIT_ASKPASS=/usr/bin/ssh-askpass git fetch",
		"GIT_SEQUENCE_EDITOR=vim git rebase -i HEAD",
		"env GIT_PAGER=cat git log",
		"export GIT_EDITOR=vim; git commit -m test",
		"declare -x GIT_PAGER=cat; git log",
		"typeset -x GIT_PAGER=cat; git log",
		"local GIT_PAGER=cat; git log",
		"GIT_PAGER=cat\ngit log",
		"GIT_PAGER='less -R' git log",
		"GIT_EXTERNAL_DIFF='diff -u' git diff",
		"GIT_PAGER='git status' git log",
		"GIT_PAGER= git log",
		"GIT_PAGER='git push origin main' env -u GIT_PAGER git log",
		"export GIT_PAGER='git push origin main'; env -u GIT_PAGER git log",
	];
	for (const name of names) {
		commands.push(
			`export ${name}='git push origin main'; unset ${name}; git status`,
			`${name}='git push origin main'; unset ${name}; git status`,
		);
	}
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

it("tracks git config alias writes across command segments", () => {
	const commands = [
		"git config alias.p '!git push' && git p",
		"git config --local alias.p '!git push'; git p",
		"git config alias.p push && git p origin main",
		"git config -- alias.p '!git push' && git p",
		"git config Alias.P push && git P",
		'git config alias.p "$CMD" && git p',
		"git config alias.p '!git push' && bash -c 'git p'",
		"git config set alias.pp '!git push' && git pp",
		"git config set --local alias.pp push && git pp origin main",
		"git config set --all alias.pp '!git push' && git pp",
		"git config set --value=any alias.pp '!git push' && git pp",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
});

it("allows non-push, unused, and unset git config aliases", () => {
	const commands = [
		"git config alias.s status && git s",
		"git config alias.p '!git push' && git config --unset alias.p && git p",
		"git config alias.p '!git push' && git config --unset-all alias.p && git p",
		"git config --get alias.p '!git push' && git p",
		"git config --list alias.p '!git push' && git p",
		"git config alias.p push",
		'git config alias.p "$CMD"',
		"git config set alias.s status && git s",
		"git config set alias.pp '!git push' && git config unset alias.pp && git pp",
		"git config get alias.pp",
		"git config list",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must not flag: ${command}`).toBe(false);
	}
});

it("fails closed for git config subcommands that can rewrite aliases", () => {
	for (const command of [
		"git config edit && git status",
		"GIT_EDITOR=./ed.sh git config --edit && git p",
		"git config -e && git p",
		"git config --global --edit && git status",
		"git config -ge && git p",
		"git config -f /tmp/my.env --edit && git p",
		"git config rename-section alias other && git pp",
		"git config rename-section other alias && git pp",
		"git config remove-section alias && git pp",
		"git config rename-section user $SECTION && git status",
	]) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
	expect(containsGitPushCommand("git config remove-section user && git status")).toBe(false);
	expect(containsGitPushCommand("git config -f /tmp/my.env --get user.name")).toBe(false);
});

it("supports dotted git alias names in -c and config aliases", () => {
	for (const command of [
		"git -c alias.my.alias=push my.alias origin HEAD",
		"git config alias.'my.alias' '!git push'; git my.alias",
		"git config set alias.a.b.c '!git push' && git a.b.c",
	]) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
	for (const command of [
		"git -c alias.my.status=status my.status",
		"git config set alias.my.p '!git push' && git config unset alias.my.p && git my.p",
	]) {
		expect(containsGitPushCommand(command), `must not flag: ${command}`).toBe(false);
	}
});

it("handles dangerous persisted config before later git invocations", () => {
	expect(containsGitPushCommand("git config --global include.path /tmp/evil && git status")).toBe(true);
	expect(containsGitPushCommand("git config --global alias.p '!git push' && git p")).toBe(true);
	expect(containsGitPushCommand("git config --global alias.s status && git s")).toBe(false);
});
