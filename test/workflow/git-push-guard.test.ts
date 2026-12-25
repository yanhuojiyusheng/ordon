/**
 * Regression tests for the shared `git push` guard (BUG: three drifting guard regexes let
 * global options, rewritten command names, wrapper prefixes, compound statements, and command
 * substitutions bypass the "never git push" rule) and its three enforcement call sites.
 */

import { expect, it } from "vitest";
import { validateBgTaskCommand } from "../../src/workflow/bg-tasks.ts";
import { containsGitPushCommand } from "../../src/workflow/git-push-guard.ts";
import { compileWorkflowGraph } from "../../src/workflow/graph-model.ts";
import { isTrustworthyVerificationCommand } from "../../src/workflow/verification.ts";

it("guard blocks git global options with values, no-value options, and their combinations", () => {
	const commands = [
		"git -c k=v push origin main",
		"git -c user.email=a@b push origin main",
		"git -cfoo=bar push origin main",
		"git -C . push origin main",
		"git -C. push origin main",
		"git --git-dir dir push origin main",
		"git --git-dir=dir push origin main",
		"git --work-tree dir push origin main",
		"git --work-tree=dir push origin main",
		"git --namespace ns push origin main",
		"git --namespace=ns push origin main",
		"git --super-prefix p push origin main",
		"git --super-prefix=p push origin main",
		"git --config-env=k=v push origin main",
		"git --config-env k=v push origin main",
		"git --exec-path dir push origin main",
		"git --exec-path=dir push origin main",
		"git --no-pager push origin main",
		"git --bare push origin main",
		"git -p push origin main",
		"git --paginate push origin main",
		"git --no-replace-objects push origin main",
		"git --literal-pathspecs push origin main",
		"git -c a=b -c c=d push origin main",
		"git --no-pager -c k=v -C . --git-dir=dir --bare push origin main",
		"git -p --no-pager --literal-pathspecs push origin main",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
});

it("guard blocks rewritten, path-qualified, quoted, and backslash-escaped command names and subcommands", () => {
	const commands = [
		"/usr/bin/git push origin main",
		"/usr/local/bin/git.exe push origin main",
		"C:\\Program Files\\Git\\bin\\git.exe push origin main",
		"\"C:\\Program Files\\Git\\bin\\git.exe\" push origin main",
		"git.exe push origin main",
		"\"git\" push origin main",
		"'git' push origin main",
		"\"gi\"t push origin main",
		"g\\it push origin main",
		"git \"push\" origin main",
		"git p\\ush origin main",
		"/usr/bin/git -c k=v push origin main",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
});

it("guard blocks env assignments, wrapper prefixes, compound statements, nested shells, and command substitutions", () => {
	const commands = [
		"KEY=VAL git push origin main",
		"A=1 B=2 git push origin main",
		"A=1 B=2 git -C . push origin main",
		"env git push origin main",
		"env KEY=VAL git push origin main",
		"env -u FOO git push origin main",
		"command git push origin main",
		"command -p git push origin main",
		"exec git push origin main",
		"nohup git push origin main",
		"sudo git push origin main",
		"sudo -u root git push origin main",
		"A=1 sudo -E env -u FOO command -p git -c k=v push origin main",
		"echo hi; git push origin main",
		"echo hi && git push origin main",
		"false || git push origin main",
		"echo hi | git push origin main",
		"git push origin main &",
		"echo hi\ngit push origin main",
		"then git push origin main",
		"(git push origin main)",
		"echo hi; A=1 env git -C . push",
		"bash -c 'git push origin main'",
		"sh -c \"git -c k=v push origin main\"",
		"bash -lc 'git push origin main'",
		"bash -o pipefail -c 'git push origin main'",
		"bash -O extglob -c 'git push origin main'",
		"nohup -- git push origin main",
		"git \\\n push origin main",
		"echo $(git push origin main)",
		"echo \"$(git push origin main)\"",
		"x=$(git push origin main)",
		"echo $(echo $(git -c k=v push origin main))",
		"echo \"$(echo \"$(git -c k=v push origin main)\")\"",
		"echo `git push origin main`",
		"echo \"`git push origin main`\"",
		"git -C \"$(pwd)\" push origin main",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
});

it("guard blocks nested shell -c positional parameters and command substitution placeholders", () => {
	const commands = [
		"bash -c 'git \"$@\"' _ push",
		"bash -c 'git $@' _ push",
		"bash -c 'git \"$@\"' _ push origin main",
		"sh -c 'git $1' _ push",
		"bash -c 'git \"$1\"' _ push",
		"bash -c 'git ${1}' _ push",
		"bash -c 'git $0' push",
		"bash -c 'git $2' _ _ push",
		"bash -c \"git \\$1\" _ push",
		'sh -c "git \\$1" _ push',
		'env bash -c "git \\$1" _ push',
		'bash -c "git \\$0" "push"',
		'bash -c "git \\$@" _ push origin main',
		'bash -c git\\ \\$1 _ push',
		'bash -c "$(echo git) push"',
		'bash -c "$(printf git) push"',
		'bash -c "$(printf \'%s\' git) push"',
		'bash -c "$(printf \'%b\' git) push"',
		'bash -c "$(printf \'%b\' \'git push\')"' ,
		'bash -c "$(printf \'%s \' git push)"',
		'bash -c "$(printf \'%b \' git push)"',
		'bash -c "$(printf -- \'%s \' git push)"',
		'bash -c "$(printf \'%q %q\' git push)"',
		'bash -c "$(echo -n git) push"',
		'bash -c "`echo git` push"',
		"bash -c '$(echo git) push'",
		'bash -c "$(echo \'git push\')"',
		"bash -c 'git -c alias.a=!git a push'",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}

	const safeCommands = [
		"bash -c 'git \"$@\"' _ status push",
		"bash -c 'git \"$@\"' _ status",
		"bash -c 'git status' _ push",
		"bash -c 'git $1' _ status",
		"bash -c 'git \"$*\"' _ push origin",
		"bash -c 'echo \"$@\"' _ git push",
		'bash -c "$(echo git) status"',
		'bash -c "$(printf \'%b\' git) status"',
		'bash -c "$(printf \'%s \' git status)"',
		'bash -c "$(printf -- \'%s \' git status)"',
		'bash -c "$(printf \'%q %q\' git status)"',
		"bash -c \"git '$1'\" _ push",
		"bash -c \"git '$@'\" _ push",
		"bash -c 'git \\$1' _ push",
		'bash -c "git \\\\\\$1" _ push',
		'bash -c "$(echo status)"',
		'bash -c "$(pwd)"',
		'bash -c "$(git status)"',
		"bash -c 'git \"$@\"' _ -c k=v status",
	];
	for (const command of safeCommands) {
		expect(containsGitPushCommand(command), `must not flag: ${command}`).toBe(false);
	}
});

it("guard blocks printf width/precision/positions and echo -e backslash payloads", () => {
	const commands = [
		`bash -c "$(printf '%10s' 'git') push"`,
		`bash -c "$(printf '%-10s' 'git') push"`,
		`bash -c "$(printf '%.10s' 'git push')"`,
		`bash -c "$(printf '%1$s %2$s' git push)"`,
		`bash -c "$(printf '%2$s %1$s' push git)"`,
		`bash -c "$(printf '%5$s' a b c d 'git push')"`,
		`bash -c "$(printf '%*s' 10 'git') push"`,
		`bash -c "$(printf '%-*s%s' 10 git push)"`,
		`bash -c "$(printf '%*s%s' -10 git push)"`,
		`bash -c "$(printf '%-10s%s' git push)"`,
		`bash -c "$(printf '%-9999999999s%s' git push)"`,
		`bash -c "$(printf '%3s %s' git push)"`,
		`bash -c "$(printf '%b' 'git\\x20push')"`,
		`bash -c "$(printf '%b %b' 'git\\x20' push)"`,
		`bash -c "$(echo -e 'git\\x20push')"`,
		`bash -c "$(echo -e 'git\\040push')"`,
		`bash -c "$(echo -ne 'git\\040push')"`,
		`bash -c "$(echo -en 'git\\x20push')"`,
		`bash -c "$(echo -e 'git\\tpush')"`,
		`bash -c "$(echo -Ee 'git\\x20push')"`,
		`bash -c "$(echo -nEe 'git\\040push')"`,
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}

	const safeCommands = [
		`bash -c "$(printf '%10s' 'git') status"`,
		`bash -c "$(printf '%-10s' 'git') status"`,
		`bash -c "$(printf '%.10s' 'git status')"`,
		`bash -c "$(printf '%1$s %2$s' git status)"`,
		`bash -c "$(printf '%2$s %1$s' status git)"`,
		`bash -c "$(printf '%*s' 10 'git') status"`,
		`bash -c "$(printf '%*.*s' 10 10 'git') status"`,
		`bash -c "$(printf '%-10s%s' git status)"`,
		`echo $(printf '%-9999999999s' a)`,
		`bash -c "$(printf '%b' 'git\\x20status')"`,
		`bash -c "$(echo -e 'git\\x20status')"`,
		`bash -c "$(echo -e 'hello\\040world')"`,
		`bash -c "$(echo -ne 'a\\nb')"`,
		`printf '%10s %-10s\\n' a b`,
		`echo -e 'git\\x20status'`,
		`bash -c "$(echo -eE 'git\\x20push')"`,
		`bash -c "$(echo -eE 'git\\040push')"`,
		`printf '%5$s' a b c d status`,
		`printf '%.3s%s' git status`,
	];
	for (const command of safeCommands) {
		expect(containsGitPushCommand(command), `must not flag: ${command}`).toBe(false);
	}
});

it("guard terminates when a positional printf format re-reads a consumed argument", () => {
	const commands = [
		`bash -c "$(printf '%1$s' a b)"`,
		`bash -c "$(printf '%1$s %1$s' a b)"`,
		`echo $(printf '%1$s' a b)`,
		`bash -c "$(printf '%2$s' a git) status"`,
	];
	const startedAt = Date.now();
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must terminate: ${command}`).toBe(false);
	}
	expect(Date.now() - startedAt).toBeLessThan(2_000);
});

it("guard handles deeply nested substitutions in linear time and fails closed past the depth cap", () => {
	const deepPush = `${"$(".repeat(6000)}git push origin main${")".repeat(6000)}`;
	const startedAt = Date.now();
	expect(containsGitPushCommand(deepPush)).toBe(true);
	// Generous cap: quadratic re-scanning costs seconds to minutes, while parallel test
	// load can add hundreds of milliseconds of scheduling jitter to the linear path.
	expect(Date.now() - startedAt).toBeLessThan(2000);

	// Extreme nesting beyond the inspection cap conservatively blocks instead of re-scanning each level.
	const deepSafe = `${"$(".repeat(6000)}echo ok${")".repeat(6000)}`;
	const safeStartedAt = Date.now();
	expect(containsGitPushCommand(deepSafe)).toBe(true);
	expect(Date.now() - safeStartedAt).toBeLessThan(2000);

	// Ordinary nesting stays fully accurate in both directions.
	expect(containsGitPushCommand(`${"$(".repeat(10)}git push origin main${")".repeat(10)}`)).toBe(true);
	expect(containsGitPushCommand(`${"$(".repeat(10)}echo ok${")".repeat(10)}`)).toBe(false);
});

it("guard blocks command wrappers, find -exec, and process substitutions", () => {
	const commands = [
		"time git push origin main",
		"time -p git push origin main",
		"timeout 10 git push origin main",
		"timeout 10s git push origin main",
		"timeout -s KILL 5 git push origin main",
		"timeout --preserve-status 10 git push origin main",
		"timeout 10 -- git push origin main",
		"nice -n 5 git push origin main",
		"nice -n5 git push origin main",
		"nice -5 git push origin main",
		"setsid git push origin main",
		"setsid -f git push origin main",
		"stdbuf -o0 git push origin main",
		"stdbuf -o 0 -e L git push origin main",
		"ionice -c3 git push origin main",
		"ionice -c 3 -n 7 git push origin main",
		"xargs git push origin main",
		"xargs -0 -n 1 git push origin main",
		"xargs -I{} git push origin main",
		"chrt -f 99 git push origin main",
		"taskset -c 0-3 git push origin main",
		"taskset 0x3 git push origin main",
		"watch -n1 git push origin main",
		"watch -n 1 'git push origin main'",
		"watch -x git -C . push origin main",
		"bash -c \"time git push origin main\"",
		"timeout 10 nice -n 5 git push origin main",
		"sudo timeout 10 git push origin main",
		"find . -name '*.ts' -exec git push origin main \\;",
		"find . -exec git push {} +",
		"find . -execdir git -C . push origin main \\;",
		"find . -exec bash -c 'git push origin main' \\;",
		"cat <(git push origin main)",
		"echo hi >(git push origin main)",
		"diff <(git status) <(git -c k=v push origin main)",
		"bash -c \"cat <(timeout 10 git push origin main)\"",
		"taskset -c0 git push origin main",
		"taskset --cpu-list=0-3 git push origin main",
		"taskset 0x1 git push origin main",
		"/usr/bin/timeout 10 git push origin main",
		"/usr/bin/env -u FOO /usr/bin/xargs git push",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
});

it("guard selects the shell -c command operand after --, flags, and value options", () => {
	const commands = [
		"bash -c -- 'git push origin main'",
		"bash -c -l 'git push origin main'",
		"bash -c -e -u 'git push origin main'",
		"bash -c -o pipefail 'git push origin main'",
		"bash -c -O extglob 'git push origin main'",
		"bash -c --rcfile /tmp/r 'git push origin main'",
		"bash -c --init-file=/tmp/r 'git push origin main'",
		"zsh --emulate sh -c 'git push origin main'",
		"zsh --emulate=sh -c 'git push origin main'",
		"sh -c -- 'git -C . push origin main'",
		"bash -c -l 'git \"$1\"' _ push",
		// Missing command operand under -c fails closed.
		"bash -c",
		"bash -c --",
		"bash -c -l",
		"bash -c -o pipefail",
		"bash -c --rcfile /tmp/r",
		"sh -c -x",
		"bash -c --version",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
	for (const command of [
		"bash -c -- 'git status'",
		"bash -c -l 'git status'",
		"bash -c -o pipefail 'git status'",
		"bash -c -O extglob 'git status'",
		"bash -c --rcfile /tmp/r 'git status'",
		"zsh --emulate sh -c 'git status'",
		"zsh --emulate=sh -c 'git status'",
		"bash -c -l 'git \"$1\"' _ status",
		"bash -c -- 'echo \"$@\"' _ git push",
	]) {
		expect(containsGitPushCommand(command), `must not flag: ${command}`).toBe(false);
	}
});

it("guard blocks shell short option clusters containing o/O alongside -c and consumes their value", () => {
	const commands = [
		"bash -cO extglob 'git push origin main'",
		"bash -Oc extglob 'git push origin main'",
		"sh -cO extglob 'git push origin main'",
		"bash -cO extglob 'git -C . push origin main'",
		"bash -Oc extglob 'git \"$1\"' _ push",
		"bash -cO extglob 'git ${IFS}push origin main'",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
	for (const command of [
		"bash -cO extglob 'git status'",
		"bash -Oc extglob 'git status'",
		"bash -cO extglob 'git -C . status'",
		"bash -Oc extglob 'echo git push'",
		"bash -cO extglob 'git \"$1\"' _ status",
	]) {
		expect(containsGitPushCommand(command), `must not flag: ${command}`).toBe(false);
	}
});

it("guard blocks shell +c command-string payloads alongside -c", () => {
	const commands = [
		"bash +c 'git push origin main'",
		"sh +c 'git push origin main'",
		"bash +lc 'git push origin main'",
		"bash +o pipefail +c 'git push origin main'",
		"bash +O extglob +c 'git push origin main'",
		"bash +cO extglob 'git push origin main'",
		"bash +Oc extglob 'git push origin main'",
		"bash +c 'git -C . push origin main'",
		"bash +c 'git \"$1\"' _ push",
		"bash +c 'git ${IFS}push origin main'",
		// Missing command operand under +c fails closed.
		"bash +c",
		"bash +c --",
		"bash +c -l",
		"bash +c -o pipefail",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
	for (const command of [
		"bash +c 'echo ok'",
		"sh +c 'echo ok'",
		"bash +c -- 'git status'",
		"bash +c -l 'git status'",
		"bash +c -o pipefail 'git status'",
		"bash +o pipefail +c 'git status'",
		"bash +O extglob +c 'git status'",
		"bash +cO extglob 'git status'",
		"bash +Oc extglob 'git status'",
		"bash +cO extglob 'echo git push'",
		"bash +c 'git \"$1\"' _ status",
		"bash +o pipefail run.sh",
		"bash +O extglob run.sh",
	]) {
		expect(containsGitPushCommand(command), `must not flag: ${command}`).toBe(false);
	}
});

it("guard treats uppercase flags in short clusters containing o/O as value-taking", () => {
	for (const command of [
		"bash -Eo pipefail -c 'git push origin main'",
		"bash -Ho pipefail -c 'git -C . push origin main'",
		"bash -Bo pipefail -c 'git push origin main'",
		"bash -OE extglob -c 'git push origin main'",
		"zsh -Eo pipefail -c 'git push origin main'",
		"bash -Oc extglob 'git push origin main'",
		"bash -cO extglob 'git push origin main'",
		"bash +Oc extglob 'git push origin main'",
		"bash -lcO extglob 'git push origin main'",
		"bash -clO extglob 'git push origin main'",
		"bash -Eo pipefail -c 'git \"$1\"' _ push",
	]) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
	for (const command of [
		"bash -Eo pipefail -c 'git status'",
		"bash -Ho pipefail -c 'git status'",
		"bash -Bo pipefail -c 'git status'",
		"bash -OE extglob -c 'git status'",
		"zsh -Eo pipefail -c 'git status'",
		"bash -Eo pipefail run.sh",
		"bash -Eo pipefail -c 'git \"$1\"' _ status",
		"bash -lcO extglob 'echo git push'",
	]) {
		expect(containsGitPushCommand(command), `must not flag: ${command}`).toBe(false);
	}
});

it("guard splits glued redirections in unquoted words without touching quoted literals", () => {
	for (const command of [
		"git push>/dev/null",
		"git push>>out",
		"git push 2>/dev/null",
		"git push 2>>out",
		"git -c k=v push>/dev/null",
		"/usr/bin/git push>/dev/null",
		"git push>/dev/null 2>&1",
		"bash -c 'git push'>/dev/null",
		"bash<<<'git push'",
	]) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
	for (const command of [
		'echo "a>b"',
		"echo 'git push>/dev/null'",
		'git commit -m "a>b"',
		"git status>/dev/null",
		"git push2>/dev/null",
		'rg "git push>/dev/null" src/',
	]) {
		expect(containsGitPushCommand(command), `must not flag: ${command}`).toBe(false);
	}
});

it("guard blocks unquoted variable command heads with git push subcommands but allows benign commands", () => {
	for (const command of [
		"$MY_BIN push origin main",
		"${MY_BIN} push origin main",
		"$MY_BIN -c k=v push origin main",
		"$MY_BIN -C . push origin main",
		'"$MY_BIN" push origin main',
		"env $MY_BIN push origin main",
		"sudo $MY_BIN push origin main",
		"bash -c '$MY_BIN push origin main'",
		"flock /tmp/lock $MY_BIN push origin main",
	]) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
	for (const command of [
		"$MY_BIN --version",
		"${MY_BIN} --help",
		"$MY_BIN status",
		"$MY_BIN commit -m push",
		"'$MY_BIN' push origin main",
		"echo $MY_BIN push",
		"git status $MY_BIN",
	]) {
		expect(containsGitPushCommand(command), `must not flag: ${command}`).toBe(false);
	}
});

it("guard fails closed on unquoted variable expansions in git subcommand and global option positions", () => {
	for (const command of [
		"git $SUBCMD",
		"git $SUBCMD origin main",
		"git ${SUBCMD} origin main",
		'git "$SUBCMD" origin main',
		"git -C . $X",
		"git -C . ${X} push origin main",
		"git --no-pager $X status",
		"git $GLOBAL push origin main",
		"git $GLOBAL status",
		"git -C $DIR status",
		"git --git-dir $DIR status",
		"git --git-dir=$DIR status",
		"git -c $CFG status",
		'git -c "$CFG" status',
		"git -c alias.foo=$V status",
		'git -c "alias.foo=$V" status',
		"git --work-tree ${DIR} log",
		'git -C "$DIR" push origin main',
		'git -C "$DIR" "$X"',
		'"$HOME/bin/git" push origin main',
		'"$BIN" push origin main',
		"env git -C . $X",
		"bash -c 'git -C . $X'",
	]) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
	for (const command of [
		"git log $BRANCH",
		"git log ${BRANCH} --oneline",
		'git diff "$REF"',
		"git diff $BASE $REF",
		"git show $COMMIT",
		"git status $MY_BIN",
		"git commit -m \"$MSG\"",
		"git -C . log $BRANCH",
		'git -C . diff "$REF"',
		'git -C "$DIR" status',
		'git --git-dir="$DIR" status',
		'git --git-dir "$DIR" status',
		'git --work-tree="${DIR}" log',
		'git --work-tree "${DIR}" log',
		'"$HOME/bin/git" status',
		'"$HOME/bin/rg" push src/',
		'git -c core.quotepath=false diff "$REF"',
		"git pushx $BRANCH",
	]) {
		expect(containsGitPushCommand(command), `must not flag: ${command}`).toBe(false);
	}
});

it("guard fails closed on pwsh/powershell -Command - / -c - stdin payloads", () => {
	for (const command of [
		"pwsh -Command -",
		"pwsh -command -",
		"pwsh -c -",
		"pwsh -C -",
		"pwsh -co -",
		"pwsh -com -",
		"pwsh.exe -Command -",
		"powershell -Command -",
		"powershell.exe -c -",
		"/usr/bin/pwsh -Command -",
		"pwsh -NoProfile -Command -",
		"pwsh -NoExit -NoLogo -NonInteractive -c -",
		"pwsh -ExecutionPolicy Bypass -Command -",
		"powershell -ExecutionPolicy Bypass -c -",
		"pwsh -WindowStyle Hidden -Command -",
		"pwsh -WorkingDirectory /tmp -Command -",
		"pwsh -Version 7.4 -Command -",
		"pwsh -PSConsoleFile x.psc1 -Command -",
		"pwsh -ou text -Command -",
		"pwsh -Command:-",
		"pwsh -Command '-'",
		'pwsh -Command "-"',
		"pwsh -Command:'git push'",
		"pwsh -c:'git push origin main'",
		'pwsh -Command:"git push"',
		"echo 'git push' | pwsh",
		"pwsh < payload.ps1",
		"pwsh <<< 'git push'",
		"echo 'git push' | pwsh -Command -",
		"pwsh -Command 'git push origin main'",
		"printf 'git push' | powershell.exe -c -",
		"env pwsh -Command -",
		"sudo pwsh -Command -",
		"bash -c 'pwsh -Command -'",
		"flock /tmp/lock pwsh -Command -",
	]) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
	for (const command of [
		"pwsh -Command 'git status'",
		"pwsh -Command 'echo git push'",
		"pwsh -NoProfile -Command 'pnpm test'",
		"powershell -ExecutionPolicy Bypass -Command 'pnpm test'",
		"pwsh -Command -NotACommand",
		"pwsh -c -NoProfile",
		"pwsh -File script.ps1",
		"pwsh -File script.ps1 -Command -",
		"pwsh script.ps1 -Command -",
		"pwsh -NoProfile",
		"pwsh -WorkingDirectory /tmp -Command 'pnpm test'",
	]) {
		expect(containsGitPushCommand(command), `must not flag: ${command}`).toBe(false);
	}
});

it("guard fails closed on pwsh/powershell -EncodedCommand and its prefix abbreviations", () => {
	const encoded = Buffer.from("git push origin main", "utf16le").toString("base64");
	for (const command of [
		`pwsh -EncodedCommand ${encoded}`,
		`pwsh -encodedcommand ${encoded}`,
		`pwsh -ENCODEDCOMMAND ${encoded}`,
		`powershell -EncodedCommand ${encoded}`,
		`powershell.exe -enc ${encoded}`,
		`pwsh.exe -ec ${encoded}`,
		`pwsh -e ${encoded}`,
		`pwsh -E ${encoded}`,
		`pwsh -en ${encoded}`,
		`pwsh -enco ${encoded}`,
		`pwsh -encoded ${encoded}`,
		`pwsh "-EncodedCommand" ${encoded}`,
		`pwsh -NoProfile -NonInteractive -EncodedCommand ${encoded}`,
		`pwsh -NoProfile -NonInteractive -enc ${encoded}`,
		`pwsh -ExecutionPolicy Bypass -EncodedCommand ${encoded}`,
		`pwsh -EncodedCommand:${encoded}`,
		`pwsh -enc:${encoded}`,
		`pwsh -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -e:${encoded}`,
		`/usr/bin/pwsh -EncodedCommand ${encoded}`,
		`echo hi; pwsh -EncodedCommand ${encoded}`,
		`env pwsh -EncodedCommand ${encoded}`,
		`bash -c 'pwsh -EncodedCommand ${encoded}'`,
		`pwsh -EncodedCommand ${encoded} -Command 'git status'`,
		// Invalid/missing base64 payloads still fail closed.
		"pwsh -EncodedCommand",
		"pwsh -EncodedCommand 'not base64!!!'",
	]) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
	for (const command of [
		"pwsh -ExecutionPolicy Bypass -File script.ps1",
		"pwsh -ex Bypass -File script.ps1",
		"pwsh -ep Bypass -File script.ps1",
		"powershell -executionpolicy RemoteSigned -File build.ps1",
		"pwsh -NoProfile -NonInteractive -File script.ps1",
		"pwsh -ExecutionPolicy Bypass -Command 'git status'",
	]) {
		expect(containsGitPushCommand(command), `must not flag: ${command}`).toBe(false);
	}
});

it("guard blocks glued npx/npm exec -c= shell payloads while accepting safe forms", () => {
	const commands = [
		"npx -c='git push origin main'",
		'npx -c="git push origin main"',
		"npx -c=git\\ push\\ origin\\ main",
		"npx -y -c='git push origin main'",
		"npx -p pkg -c='git -C . push origin main'",
		"npm exec -c='git push origin main'",
		'npm exec -c="git push origin main"',
		"npm exec --package pkg -c='git -C . push origin main'",
		"flock /tmp/lock npx -c='git push origin main'",
		"env npx -c='git push origin main'",
		"npx -c='git${IFS}push origin main'",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
	for (const command of [
		"npx -c='git status'",
		'npx -c="git status"',
		"npx -c=git\\ status",
		"npx -y -c='git status'",
		"npx -c='echo git push'",
		"npm exec -c='git status'",
		"npm exec --package pkg -c='git -C . status'",
	]) {
		expect(containsGitPushCommand(command), `must not flag: ${command}`).toBe(false);
	}
});

it("guard treats unquoted IFS expansions as word separators but keeps quoted literals intact", () => {
	const commands = [
		"git${IFS}push origin main",
		"git${IFS}push",
		"git$IFS push origin main",
		"git$IFS'push' origin main",
		"git${IFS}'push' origin main",
		"git${IFS}push${IFS}origin${IFS}main",
		"git${IFS%?}push origin main",
		"git${IFS:0:1}push origin main",
		"git${IFS}-c${IFS}k=v${IFS}push origin main",
		"bash -c 'git${IFS}push origin main'",
		'sh -c \'git$IFS"push" origin main\'',
		'bash -c "git${IFS}push"',
		"eval 'git${IFS}push origin main'",
		"env git${IFS}push origin main",
		"flock /tmp/lock git${IFS}push origin main",
		"xargs -I{} sh -c 'git${IFS}push'",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
	for (const command of [
		"'git${IFS}push'",
		"bash -c \"'git${IFS}push'\"",
		'"git${IFS}push" origin main',
		"git\\${IFS}push origin main",
		"git${IFS}status",
		"git${IFS}",
		"echo 'git${IFS}push origin main'",
		'echo "git${IFS}push"',
		"echo${IFS}git${IFS}push",
		"rg 'git${IFS}push' src/",
		"git commit -m 'git${IFS}push'",
		"bash -c 'git status' _ push",
	]) {
		expect(containsGitPushCommand(command), `must not flag: ${command}`).toBe(false);
	}
});

it("guard scans unknown launcher word starts like worktree-guard (flock/script/chroot/unshare/npx)", () => {
	const commands = [
		"flock /tmp/lock git push origin main",
		"flock -c /tmp/lock git push origin main",
		"script -qc 'git push origin main' /dev/null",
		"script -c 'git -C . push origin main' /dev/null",
		"script -c git push",
		"chroot /tmp git push origin main",
		"unshare -r git push origin main",
		"unshare --map-root-user git push origin main",
		"nsenter -t 1 -m git push origin main",
		"strace -f git push origin main",
		"docker exec c git push origin main",
		"flock /tmp/lock npx -c 'git push origin main'",
		"flock /tmp/lock sh -c 'git push origin main'",
		"flock /tmp/lock env -S 'git push origin main'",
		"script -qc 'flock /tmp/lock git push origin main' /dev/null",
		"npx -c 'git push origin main'",
		"npx --call 'git push origin main'",
		"npx --call='git push origin main'",
		"npx -y git push origin main",
		"npx -p pkg git push origin main",
		"npx --yes --package=pkg git -C . push origin main",
		"pnpx git push origin main",
		"bunx git push origin main",
		"corepack pnpm exec git push origin main",
		"pnpm exec git push origin main",
		"npm exec -- git push origin main",
		"npm exec --package pkg -- git -C . push origin main",
		"yarn dlx git push origin main",
		"bun x git push origin main",
		"sudo flock /tmp/lock git push origin main",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
	for (const command of [
		"flock /tmp/lock git status",
		"script -qc 'git status' /dev/null",
		"chroot /tmp git status",
		"unshare -r git status",
		"nsenter -t 1 -m git status",
		"strace -f git status",
		"docker exec c git status",
		"npx -y git status",
		"npx -c 'git status'",
		"npx vitest run -t \"git push\"",
		"pnpm test -- --grep 'git push'",
		"pnpm exec git status",
		"npm exec -- git status",
		"yarn dlx git status",
		"bun x git status",
		"corepack pnpm exec git status",
	]) {
		expect(containsGitPushCommand(command), `must not flag: ${command}`).toBe(false);
	}
});

it("guard keeps the nesting depth cap and stays linear across launcher chains", () => {
	const deepPush = `${'flock ' + 'npx '.repeat(4000)}git push origin main`;
	const startedAt = Date.now();
	expect(containsGitPushCommand(deepPush)).toBe(true);
	expect(Date.now() - startedAt).toBeLessThan(500);

	// Past the inspection cap an unresolved launcher chain fails closed instead of rescanning every level.
	const deepSafe = `${'npx '.repeat(4000)}git status`;
	const safeStartedAt = Date.now();
	expect(containsGitPushCommand(deepSafe)).toBe(true);
	expect(Date.now() - safeStartedAt).toBeLessThan(500);

	// Ordinary nesting stays accurate in both directions.
	expect(containsGitPushCommand("flock /tmp/lock npx -y pnpm exec git push origin main")).toBe(true);
	expect(containsGitPushCommand("flock /tmp/lock npx -y pnpm exec git status")).toBe(false);

	// Explicit multi-language toolchain launchers stay caught while non-launcher tools allow quoted "git push" text.
	for (const cmd of [
		"uv run git push origin main",
		"poetry run git push origin main",
		"bundle exec git push origin main",
		"conda run -n dev git push origin main",
		"mise exec -- git push origin main",
		"direnv exec . git push origin main",
		"docker exec app git push origin main",
		"cargo watch -x 'git push origin main'",
	]) {
		expect(containsGitPushCommand(cmd), `explicit launcher must be caught: ${cmd}`).toBe(true);
	}
	for (const cmd of [
		'pytest -k "git push"',
		'vitest run -t "blocks git push"',
		'cargo test "git push"',
		'go test -run "git push" ./...',
		'gh pr create --body "Do not run git push"',
		'uv run pytest -k "git push"',
		'poetry run pytest -k "git push"',
		'bundle exec rspec -e "git push"',
		'docker exec app pytest -k "git push"',
	]) {
		expect(containsGitPushCommand(cmd), `non-launcher quoted arg must stay allowed: ${cmd}`).toBe(false);
	}
});

it("guard does not flag normal verification and inspection commands", () => {
	const commands = [
		"git status",
		"git diff",
		"git diff --stat",
		"git log --grep=push",
		"git commit -m \"push\"",
		"git commit -m \"fix: never git push from checks\"",
		"git show HEAD",
		"git rev-parse --abbrev-ref HEAD",
		"git pushx origin main",
		"echo \"git push\"",
		"echo 'git push'",
		"echo git push",
		"rg \"git push\"",
		"rg -n 'git push' src/",
		"grep 'git push' src/",
		"pnpm test",
		"npx vitest run -t \"git push\"",
		"git -C . status",
		"git -c core.quotepath=false diff",
		"KEY=VAL pnpm test",
		"pnpm test -- --grep 'git push'",
		"echo '$(git push origin main)'",
		"echo '`git push origin main`'",
		"echo \"\\$(git push origin main)\"",
		"sudo -u root git status",
		"time pnpm test",
		"timeout 10 pnpm check",
		"nice -n 5 pnpm test",
		"setsid pnpm test",
		"stdbuf -o0 pnpm test",
		"ionice -c3 pnpm test",
		"xargs rg \"git push\" src/",
		"xargs -n 1 git status",
		"chrt -f 99 pnpm test",
		"taskset -c 0-3 pnpm test",
		"watch -n1 git status",
		"watch -n1 'pnpm test'",
		"find . -name '*.ts' -exec echo 'git push' \\;",
		"find . -exec rg 'git push' src \\;",
		"cat <(git status)",
		"echo 'cat <(git push origin main)'",
		"echo \"<(git push origin main)\"",
		"rg \"<(git push)\" src/",
		"taskset -c0 pnpm test",
		"taskset --cpu-list=0-3 pnpm test",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must not flag: ${command}`).toBe(false);
	}
	expect(containsGitPushCommand("")).toBe(false);
	expect(containsGitPushCommand("   ")).toBe(false);
});

it("guard blocks stdin/herestring/process-substitution shells and shell value options around -c", () => {
	const commands = [
		'echo "git push" | sh',
		"printf 'git push' | bash",
		"cat script | sh -s",
		`bash <<< "git push"`,
		"sh <<< 'git push'",
		"bash<<<'git push'",
		"bash<f",
		"bash < f",
		"bash < ./script.sh",
		"sh <(printf 'git push')",
		"bash <(echo git push)",
		"bash < <(printf 'git push')",
		"bash -s <<< 'git push'",
		"bash /dev/stdin <<< 'git push'",
		"sh /dev/fd/0",
		"sh /proc/self/fd/0 <<< 'git push'",
		"bash -O extglob < f",
		"bash -O extglob -- < f",
		"bash --rcfile /tmp/r < f",
		"bash --init-file /tmp/r < f",
		"sh -o posix < f",
		"bash --rcfile=r < f",
		"bash --rcfile /tmp/r -c 'git push origin main'",
		"bash --init-file /tmp/r -c 'git push origin main'",
		"bash --rcfile=/tmp/r -c 'git push origin main'",
		"bash --shopt xpg_echo -c 'git push origin main'",
		"bash -O extglob -c 'git push origin main'",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
	for (const command of [
		"bash script.sh",
		"bash -l",
		"bash -O extglob run.sh",
		"bash --rcfile r script.sh",
		"bash --init-file r script.sh",
		"sh -o posix run.sh",
		"bash run.sh > out.txt",
		"sh run.sh < input",
		"bash -c 'git status'",
		"cat <(git status)",
		"echo '<<< git push'",
		'bash "my script.sh" | tee log',
		'bash "my script.sh" > out.log',
		"bash --version | head -1",
		"bash --help | head -1",
		"sh --version | cat",
		"echo 'git push' | bash --version",
	]) {
		expect(containsGitPushCommand(command), `must not flag: ${command}`).toBe(false);
	}
});

it("guard blocks glued env -S payloads and path-qualified command/env/xargs wrappers", () => {
	const commands = [
		"env -S'git push origin main'",
		`env -S"git push origin main"`,
		"env -Sgit\\ push\\ origin\\ main",
		"env -S'git' push origin main",
		"env --split-string='git push origin main'",
		`env -iS "git push origin main"`,
		"env -iS'git push origin main'",
		`env -vS "git push origin main"`,
		`env -0S "git push origin main"`,
		"env -iSgit\\ push\\ origin\\ main",
		`env -iS"git push" origin main`,
		"/usr/bin/env -S'git push origin main'",
		"/usr/bin/env git push origin main",
		"/usr/bin/command git push origin main",
		"/bin/command -p git push origin main",
		"/usr/bin/exec git push origin main",
		"/usr/bin/xargs git push origin main",
		"/usr/bin/env -u FOO /usr/bin/xargs -I{} sh -c {}",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
	for (const command of [
		"env -S'git status'",
		"env -S 'git status'",
		`env -iS "git status"`,
		"env -vS'git status'",
		"/usr/bin/command git status",
		"/usr/bin/env git status",
		"/usr/bin/xargs -I{} git status {}",
	]) {
		expect(containsGitPushCommand(command), `must not flag: ${command}`).toBe(false);
	}
});

it("guard blocks xargs -I placeholder combinations fed by stdin", () => {
	const commands = [
		"echo 'git push' | xargs -I{} sh -c {}",
		"xargs -I{} sh -c {}",
		"xargs -I{} bash -c '{}'",
		"xargs -I{} sh -c 'git {}'",
		"xargs -I{} git {} push",
		"xargs -I {} git {} push",
		"xargs -I{} git -c k=v {}",
		"xargs -I{} git {}",
		"xargs -i{} git {} push",
		"xargs --replace={} git {} push",
		"xargs -I{} {} push",
		"xargs -I{} env -S {}",
		"printf push | xargs git",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
	for (const command of [
		"xargs -I{} git status {}",
		"xargs -I{} echo {}",
		"xargs -I{} rg 'git push' {}",
		"xargs -I{} pnpm test {}",
		"xargs -n 1 git status",
		"xargs git status",
		"xargs -a list git status",
	]) {
		expect(containsGitPushCommand(command), `must not flag: ${command}`).toBe(false);
	}
});

it("guard continues line-end pipes across newlines and ignores xargs trailing positional argv", () => {
	const multilinePipeBypasses = [
		"echo 'git push' |\nsh",
		"echo 'git push' |\n  bash",
		"echo 'git push' |\n/bin/sh",
		"echo 'git push' |\n\nexec sh",
		"echo 'git push' |\nenv sh",
		"echo 'git push' | \nsh",
		"echo 'git push' |&\nsh",
		"printf 'git push\\n' |\n# comment\nsh",
		"printf 'git push\\n' | \n  # comment\n  bash",
		"printf 'git push\\n' |\n\n# comment\n/bin/sh",
		"printf 'git push\\n' |\n# it's a comment\nsh",
		"printf 'git push\\n' | # don't\nsh",
		"printf 'git push\\n' |\n# back\\\nsh",
	];
	for (const command of multilinePipeBypasses) {
		expect(containsGitPushCommand(command), `must block: ${JSON.stringify(command)}`).toBe(true);
	}
	for (const command of [
		"echo 'git push' |\necho safe",
		"echo 'git push' |\n\ngit status",
		"printf 'git push\\n' |\n# comment\ncat",
		"xargs -I{} bash script.sh {}",
		"xargs -I{} env bash script.sh {}",
		'xargs -I{} bash "my script.sh" {}',
		"xargs -I{} bash script.sh --rcfile {}",
		"xargs -Is ls s",
		"xargs -Is ls -l s",
	]) {
		expect(containsGitPushCommand(command), `must not flag: ${JSON.stringify(command)}`).toBe(false);
	}
	for (const command of ["xargs -Is git s push", "xargs -Is sh -c s", "xargs -Is s push"]) {
		expect(containsGitPushCommand(command), `must block: ${JSON.stringify(command)}`).toBe(true);
	}
});

it("guard keeps stdin fail-closed for shell -s/--stdin positional arguments", () => {
	for (const command of [
		"echo 'git push' | bash -s foo",
		"echo 'git push' | bash -s -- foo",
		"printf 'git push\\n' | sh -s x",
		"bash -s foo <<< 'git push'",
		"bash -s foo < script.sh",
		"bash -s foo",
		"echo 'git push' | bash --stdin foo",
		"echo 'git push' | bash -es foo",
		"echo 'git push' | bash -xs foo",
		"echo 'git push' | bash -euos foo",
	]) {
		expect(containsGitPushCommand(command), `must block: ${JSON.stringify(command)}`).toBe(true);
	}
	for (const command of ["bash script.sh -s foo", "bash -s --version"]) {
		expect(containsGitPushCommand(command), `must not flag: ${JSON.stringify(command)}`).toBe(false);
	}
});

it("acceptance strict normalization rejects git push bypasses and accepts ordinary checks", () => {
	const bypasses = [
		"git -c user.email=a@b push origin main",
		"git -C . push origin main",
		"/usr/bin/git push origin main",
		"\"git\" push origin main",
		"KEY=VAL git push origin main",
		"echo \"$(git push origin main)\"",
		"timeout 10 git push origin main",
		"nice -n 5 git push origin main",
		"cat <(git push origin main)",
		"find . -exec git push origin main \\;",
	];
	for (const check of bypasses) {
		expect(
			() => compileWorkflowGraph({ nodes: { g: { run: [check] } } }, { now: 1 }),
			`workflow run must refuse: ${check}`,
		).toThrow(/git push/);
	}
	expect(() =>
		compileWorkflowGraph({ nodes: { g: { run: ["git -C . status", "pnpm test"] } } }, { now: 1 }),
	).not.toThrow();
});

it("verification trust classification refuses bypassing commands but keeps clean verification commands", () => {
	for (const command of [
		"git push origin main",
		"git -C . push origin main",
		"git --git-dir=dir push origin main",
		"env -u FOO git push origin main",
		"sudo git push origin main",
		"timeout 10 git push origin main",
		"watch -n1 git push origin main",
		"cat <(git push origin main)",
		"find . -exec git push origin main \\;",
	]) {
		expect(isTrustworthyVerificationCommand(command), `must not trust: ${command}`).toBe(false);
	}
	for (const command of ["pnpm test", "git status", "git commit -m \"push\"", "npx vitest run -t \"git push\""]) {
		expect(isTrustworthyVerificationCommand(command), `must stay trustworthy: ${command}`).toBe(true);
	}
});

it("bg_task command validation rejects git push bypasses and accepts normal background commands", () => {
	for (const command of [
		"git push origin main",
		"git -c a=b push origin main",
		"git -C . push origin main",
		"/usr/bin/git push origin main",
		"\"git\" push origin main",
		"bash -lc 'git push origin main'",
		"timeout 10 git push origin main",
		"xargs git push origin main",
		"cat <(git push origin main)",
	]) {
		const result = validateBgTaskCommand(command);
		expect(result.ok, `must refuse: ${command}`).toBe(false);
		if (!result.ok) expect(result.reason).toContain("git push");
	}
	for (const command of ["pnpm check", "git status", "git diff --stat", "timeout 10 pnpm check"]) {
		const result = validateBgTaskCommand(command);
		expect(result.ok, `must allow: ${command}`).toBe(true);
	}
});

it("guard skips heredoc bodies as data while scanning unquoted substitutions and failing closed on stdin shells", () => {
	for (const command of [
		"cat <<'EOF'\ngit push origin main\nEOF",
		'cat <<"EOF"\ngit push origin main\nEOF',
		"cat <<\\EOF\ngit push origin main\nEOF",
		"cat <<-'EOF'\n\tgit push origin main\n\tEOF",
		"cat <<'EOF' # comment\n$(git push origin main)\nEOF",
		"cat <<EOF\ngit push origin main\n\\$(git push origin main)\nEOF",
		"cat <<'A' <<'B'\ngit push\nA\ngit push\nB",
	]) {
		expect(containsGitPushCommand(command), `heredoc data must not false-block: ${command}`).toBe(false);
	}
	for (const command of [
		"cat <<EOF\n$(git push origin main)\nEOF",
		"cat <<EOF\n'$(git push origin main)'\nEOF",
		"cat <<EOF\n`git push origin main`\nEOF",
		"cat <<-EOF\n\t$(git push origin main)\n\tEOF",
		"cat <<'EOF'\nhello\nEOF\ngit push origin main",
		"cat <<'EOF' && git push origin main\nhello\nEOF",
		"sh <<'EOF'\ngit push origin main\nEOF",
		"bash <<- EOF\n\tgit push origin main\n\tEOF",
		"sh<<-EOF\n\tgit push origin main\n\tEOF",
		"pwsh -Command - <<'EOF'\ngit push origin main\nEOF",
		"cat <<'EOF' | sh\ngit push origin main\nEOF",
		"cat <<'EOF' |\nhello\nEOF\nsh",
	]) {
		expect(containsGitPushCommand(command), `heredoc substitution or stdin-shell must block: ${command}`).toBe(true);
	}
});

it("guard scans here-string substitutions and later lines without treating <<< as a heredoc", () => {
	for (const command of [
		'cat <<< "$(git push)"',
		"cat <<< `git push`",
		"cat <<< x\ngit push",
		'cat <<< "$(git push origin main)"',
	]) {
		expect(containsGitPushCommand(command), `here-string substitution or later line must block: ${JSON.stringify(command)}`).toBe(true);
	}
	for (const command of ["cat <<< 'git push'", 'cat <<< "git push"', "cat <<< x", "cat <<< 'git push' && echo ok"]) {
		expect(containsGitPushCommand(command), `literal here-string must not block: ${JSON.stringify(command)}`).toBe(false);
	}
});

it("guard skips word-start comments inside command substitutions without missing later commands", () => {
	for (const command of [
		"cat <<EOF\n$(true # )\ngit push origin main\n)\nEOF",
		"$(true # )\ngit push origin main\n)",
		"echo $(echo $(true # )\ngit push origin main\n))",
		"echo `echo $(true # )\ngit push origin main\n)`",
		"$(# )\ngit push origin main\n)",
		"cat <<EOF\n$(# )\ngit push origin main\n)\nEOF",
	]) {
		expect(containsGitPushCommand(command), `must block: ${JSON.stringify(command)}`).toBe(true);
	}
	for (const command of [
		"echo $(echo foo#bar)",
		'echo $(echo "a # )")',
		"echo $(echo \\# not comment)",
		"echo $(# )\n)",
	]) {
		expect(containsGitPushCommand(command), `must not flag: ${JSON.stringify(command)}`).toBe(false);
	}
});

it("guard blocks git subcommands that execute shell payloads", () => {
	const submoduleBypasses = [
		"git submodule foreach 'git push'",
		"git submodule foreach git push",
		"git submodule foreach 'git push origin main'",
		"git submodule --recursive foreach 'git push'",
		"git submodule --quiet foreach 'git push'",
		"git -C . submodule foreach 'git push'",
		"git submodule foreach --recursive 'git push'",
		"git submodule foreach 'bash -c \"git push\"'",
	];
	for (const command of submoduleBypasses) {
		expect(containsGitPushCommand(command), `must block submodule payload: ${command}`).toBe(true);
	}
	for (const command of [
		"git submodule status",
		"git submodule update --init",
		"git submodule foreach 'echo $name'",
		"git submodule foreach echo hello",
	]) {
		expect(containsGitPushCommand(command), `must allow submodule command: ${command}`).toBe(false);
	}
});

it("guard blocks git rebase -x/--exec shell payloads", () => {
	const bypasses = [
		"git rebase -x 'git push' main",
		"git rebase -x'git push' main",
		"git rebase --exec 'git push' main",
		"git rebase --exec='git push' main",
		"git rebase -x 'npm test' -x 'git push' main",
		"git rebase --exec 'sh -c \"git push\"' main",
	];
	for (const command of bypasses) {
		expect(containsGitPushCommand(command), `must block rebase payload: ${command}`).toBe(true);
	}
	for (const command of [
		"git rebase main",
		"git rebase -x 'npm test' main",
		"git rebase --exec 'pnpm test' main",
		"git rebase -i main",
	]) {
		expect(containsGitPushCommand(command), `must allow rebase command: ${command}`).toBe(false);
	}
});

it("guard blocks git bisect run shell payloads", () => {
	const bypasses = [
		"git bisect run git push",
		"git bisect run 'git push'",
		"git bisect run bash -c 'git push'",
		"git bisect run sh -c \"git push origin main\"",
		"git bisect run env FOO=1 git push",
		"git bisect run npx git push",
	];
	for (const command of bypasses) {
		expect(containsGitPushCommand(command), `must block bisect payload: ${command}`).toBe(true);
	}
	for (const command of [
		"git bisect status",
		"git bisect start",
		"git bisect run 'npm test'",
		"git bisect run npm test",
		"git bisect run pnpm test",
	]) {
		expect(containsGitPushCommand(command), `must allow bisect command: ${command}`).toBe(false);
	}
});

it("guard blocks git filter-branch filter shell payloads", () => {
	const flags = [
		"--env-filter",
		"--tree-filter",
		"--index-filter",
		"--parent-filter",
		"--msg-filter",
		"--commit-filter",
		"--tag-name-filter",
		"--subdirectory-filter",
	];
	for (const flag of flags) {
		const separate = `git filter-branch ${flag} 'git push' HEAD~1..HEAD`;
		const attached = `git filter-branch ${flag}='git push' HEAD~1..HEAD`;
		expect(containsGitPushCommand(separate), `must block filter-branch: ${separate}`).toBe(true);
		expect(containsGitPushCommand(attached), `must block filter-branch: ${attached}`).toBe(true);
	}
	for (const command of [
		"git filter-branch --msg-filter cat HEAD~1..HEAD",
		"git filter-branch --env-filter 'export X=1' HEAD~1..HEAD",
		"git filter-branch --tree-filter 'npm test' HEAD~1..HEAD",
		"git filter-branch --index-filter 'git rm --cached foo' HEAD~1..HEAD",
	]) {
		expect(containsGitPushCommand(command), `must allow filter-branch: ${command}`).toBe(false);
	}
});

it("guard fails closed on dynamic git subcommand shell payloads", () => {
	const commands = [
		"git submodule foreach \"$CMD\"",
		"git submodule foreach $CMD",
		"git submodule foreach \"$(cat cmd)\"",
		"git rebase -x \"$CMD\" main",
		"git rebase -x $CMD main",
		"git rebase --exec=\"$CMD\" main",
		"git bisect run \"$CMD\"",
		"git bisect run $CMD",
		"git filter-branch --msg-filter \"$CMD\" HEAD~1..HEAD",
		"git filter-branch --env-filter=$CMD HEAD~1..HEAD",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must fail closed on dynamic payload: ${command}`).toBe(true);
	}
});

it("guard blocks git transport push commands send-pack and http-push", () => {
	const commands = [
		"git send-pack https://example.com/repo.git HEAD:main",
		"git-send-pack https://example.com/repo.git HEAD:main",
		"git http-push https://example.com/repo.git HEAD",
		"git-http-push https://example.com/repo.git HEAD",
		"git -c alias.s=send-pack s https://example.com/repo.git HEAD:main",
		"bash -c 'git send-pack https://example.com/repo.git HEAD:main'",
		"git-push https://example.com/repo.git HEAD:main",
	];
	for (const command of commands) {
		expect(containsGitPushCommand(command), `must block transport push: ${command}`).toBe(true);
	}
	for (const command of ["git status", "echo git send-pack"]) {
		expect(containsGitPushCommand(command), `must not flag: ${command}`).toBe(false);
	}
});

it("guard blocks dangerous printf -v variable names and GIT_* assignments", () => {
	for (const command of [
		"printf -v 'a[$(touch /tmp/steward-pwn)]' x",
		"printf -v 'a[$(git push origin main)]' x",
		"printf -va'[$(git push)]' x",
		'printf -v "a[`git push`]" x',
		"printf -v GIT_CONFIG_COUNT 1",
		"printf -v GIT_SSH_COMMAND 'touch /tmp/x' x",
		'printf -v "a[$VAR]" x',
	]) {
		expect(containsGitPushCommand(command), `must block printf: ${command}`).toBe(true);
	}
	for (const command of [
		"printf '%s\\n' hello",
		"printf -v out '%s' hello",
		"printf '%s\\n' 'a[$(echo hi)]'",
	]) {
		expect(containsGitPushCommand(command), `must allow printf: ${command}`).toBe(false);
	}
});

it("guard blocks bash array-subscript arithmetic builtins while allowing safe builtins", () => {
	for (const command of [
		"let 'a[$(id>/tmp/steward-pwn)]'",
		"[[ -v 'a[$(id>/tmp/steward-pwn)]' ]]",
		"read 'a[$(id>/tmp/steward-pwn)]' </dev/null",
		"unset -v 'a[$(id>/tmp/steward-pwn)]'",
		"declare 'a[$(id>/tmp/steward-pwn)]'",
		"typeset 'a[$(id>/tmp/steward-pwn)]'",
		"local 'a[$(id>/tmp/steward-pwn)]'",
		"readonly 'a[$(id>/tmp/steward-pwn)]'",
		"export 'a[$(id>/tmp/steward-pwn)]'",
		"test -v 'a[$(id>/tmp/steward-pwn)]'",
		"let 'a[$(git${IFS}push${IFS}origin${IFS}HEAD:main)]'",
		"let 'a[$(git${IFS}stash)]'",
		"let 'a[$(pnpm${IFS}install)]'",
	]) {
		expect(containsGitPushCommand(command), `must block array subscript: ${command}`).toBe(true);
	}
	for (const command of [
		"[[ -f src/a.ts ]]",
		"read -r line",
		"export FOO=bar",
		"unset FOO",
		"let i=i+1",
	]) {
		expect(containsGitPushCommand(command), `must allow safe builtin: ${command}`).toBe(false);
	}
});

it("guard blocks executable sed/awk scripts while allowing passive text transforms", () => {
	const blocked = [
		"sed '1e git push' f",
		"sed 's/.*/git push/e' f",
		"sed 's/.*/git push/w /tmp/out' f",
		"sed -n -e '1e git push' f",
		"awk 'BEGIN{system(\"git push\")}'",
		"awk '{print | \"git push\"}' f",
		"awk 'BEGIN{\"git push\" | getline}'",
		"awk 'BEGIN{print \"git push\" | \"sh\"}'",
	];
	for (const command of blocked) {
		expect(containsGitPushCommand(command), `must block executable script: ${command}`).toBe(true);
		expect(isTrustworthyVerificationCommand(command), `must not trust executable script: ${command}`).toBe(false);
	}

	const safe = [
		"sed 's/a/b/' file",
		"sed -n '1,5p' file",
		"awk '{print $1}' file",
	];
	for (const command of safe) {
		expect(containsGitPushCommand(command), `must not flag passive script: ${command}`).toBe(false);
		expect(isTrustworthyVerificationCommand(command), `must stay trustworthy: ${command}`).toBe(true);
	}
	for (const command of ["echo hi | sed s/x/y/", "echo git push | sed s/x/y/"]) {
		expect(containsGitPushCommand(command), `must not flag passive pipeline: ${command}`).toBe(false);
	}

	const blockedRun = "sed '1e git push' f";
	expect(
		() => compileWorkflowGraph({ nodes: { g: { run: [blockedRun] } } }, { now: 1 }),
		"workflow run must refuse executable sed payload",
	).toThrow(/git push/);
	const bgResult = validateBgTaskCommand(blockedRun);
	expect(bgResult.ok).toBe(false);
	if (!bgResult.ok) expect(bgResult.reason).toContain("git push");
});

it("guard blocks git lfs push but not other git lfs subcommands or quoted literals", () => {
	const blocked = [
		"git lfs push origin main",
		"git lfs push --all origin",
		"git -C repo lfs push --all origin",
		"git -- lfs push origin main",
		"cd repo && git lfs push origin main",
		"git lfs PUSH origin main",
	];
	for (const command of blocked) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
	const safe = [
		"git lfs pull",
		"git lfs fetch origin",
		"git lfs ls-files",
		"git lfs status",
		"git lfs env",
		"git lfs install",
		'echo "git lfs push"',
		"git lfs-push origin main",
	];
	for (const command of safe) {
		expect(containsGitPushCommand(command), `must not block: ${command}`).toBe(false);
	}
});

it("guard blocks direct git-lfs push binaries and dynamic subcommands but not other git-lfs subcommands", () => {
	const blocked = [
		"git-lfs push origin main",
		"git-lfs push --all origin",
		"git-lfs push -u origin main",
		"git-lfs PUSH origin main",
		"git-lfs.exe push origin main",
		"/usr/bin/git-lfs push origin main",
		'"C:\\Program Files\\Git\\bin\\git-lfs.exe" push origin main',
		"C:\\Program Files\\Git\\bin\\git-lfs.exe push origin main",
		"git-lfs $CMD",
		'git-lfs "$CMD"',
		"git-lfs ${CMD}",
		"git-lfs $(echo push)",
		"env git-lfs push origin main",
		"cd repo && git-lfs push --all origin",
		"bash -c 'git-lfs push origin main'",
		"xargs -I{} git-lfs {} origin main",
	];
	for (const command of blocked) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
	const safe = [
		"git-lfs pull",
		"git-lfs pull origin",
		"git-lfs fetch origin",
		"git-lfs ls-files",
		"git-lfs status",
		"git-lfs install",
		"git-lfs env",
		"git-lfs --version",
		"git-lfs pushx origin main",
		"git-lfs-push origin main",
		'echo "git-lfs push --all origin"',
		"rg 'git-lfs push' src/",
	];
	for (const command of safe) {
		expect(containsGitPushCommand(command), `must not block: ${command}`).toBe(false);
	}
});

it("guard blocks fd/noclobber redirections inside git commands and attached/spaceless launcher payloads", () => {
	const blocked = [
		"git 2>&1 push",
		"git 2>&1 push origin main",
		"git >&2 push origin main",
		"git 2>& 1 push origin main",
		"git >|/dev/null push origin main",
		"git &>/dev/null push origin main",
		"git <&0 push origin main",
		"2>&1 git push origin main",
		">|/dev/null git push origin main",
		"&>/dev/null git push origin main",
		"git -c alias.p=push 2>&1 p origin main",
		'script -c"git push" /dev/null',
		'script -qc"git push origin main" /dev/null',
		'script --command="git push origin main" /dev/null',
		'script -c"git-push" /dev/null',
		'flock /tmp/l -c"git push origin main"',
		'flock -nc"git push" /tmp/l',
		'ssh host "true;git-push"',
		'ssh host "true&&git-push"',
		'ssh -oProxyCommand="git push origin main" host ls',
	];
	for (const command of blocked) {
		expect(containsGitPushCommand(command), `must block: ${command}`).toBe(true);
	}
	const safe = [
		"git 2>&1 status",
		"git >&2 diff --stat",
		"git >|/dev/null log -n 1",
		"git &>/dev/null status",
		'script -c"git status" /dev/null',
		'flock /tmp/l -c"git status"',
		'ssh host "true;git status"',
		"ssh -i ~/.ssh/id_rsa user@host ls",
	];
	for (const command of safe) {
		expect(containsGitPushCommand(command), `must not block: ${command}`).toBe(false);
	}
});
