/**
 * Regression tests for the shared `git push` guard (BUG: three drifting guard regexes let
 * global options, rewritten command names, wrapper prefixes, compound statements, and command
 * substitutions bypass the "never git push" rule) and its three enforcement call sites.
 */

import { expect, it } from "vitest";
import { normalizeTaskAcceptanceLenient, normalizeTaskAcceptanceStrict } from "../../src/workflow/acceptance.ts";
import { validateBgTaskCommand } from "../../src/workflow/bg-tasks.ts";
import { containsGitPushCommand } from "../../src/workflow/git-push-guard.ts";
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
		"bash -c \"git \\$1\" _ push",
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
		expect(() => normalizeTaskAcceptanceStrict({ checks: [check] }), `strict check must refuse: ${check}`).toThrow(
			/cannot run git push/,
		);
	}
	const ok = normalizeTaskAcceptanceStrict({ checks: ["git -C . status", "pnpm test"] });
	expect(ok?.checks).toEqual(["git -C . status", "pnpm test"]);
});

it("acceptance lenient normalization drops bypassing checks when reading persisted tasks", () => {
	const spec = normalizeTaskAcceptanceLenient({
		checks: [
			"git -c k=v push",
			"git status",
			"/usr/bin/git push origin main",
			"timeout 10 git push origin main",
			"watch -n1 git push origin main",
			"cat <(git push origin main)",
			"find . -exec git push origin main \\;",
			"git -c core.quotepath=false diff",
		],
	});
	expect(spec?.checks).toEqual(["git status", "git -c core.quotepath=false diff"]);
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
