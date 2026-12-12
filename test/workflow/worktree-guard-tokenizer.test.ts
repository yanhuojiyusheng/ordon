import { expect, it } from "vitest";
import {
	checkWorktreeToolCall,
	containsGitStashCommand,
	containsWorktreeDepInstallCommand,
	containsWorktreeNodeModulesSymlinkCommand,
} from "../../src/rack/worktree-guard.ts";

it("worktree guard: option values and optional flags can both be variables", () => {
	for (const command of [
		"git -C $PWD stash",
		"pnpm --dir $PWD install",
		"pnpm --dir ${PWD} install",
		"env -C $PWD git $FLAGS -C $DIR stash",
		'git -C "$PWD" stash',
		"ln -s -t $DIR /repo/node_modules",
		"git -C $EMPTY . stash",
		"git -C $(pwd) stash",
	]) {
		expect(checkWorktreeToolCall({ toolName: "bash", input: { command } }, "/repo", { isolated: true })?.block, command).toBe(true);
	}
	expect(containsGitStashCommand("git -C $PWD status")).toBe(false);
	expect(containsGitStashCommand('git -C "" status stash')).toBe(false);
});

it("worktree guard: inspect command substitutions nested inside parameter expansions", () => {
	for (const command of ['echo "${hint:-$(git stash)}"', "echo ${x:-${y:-`pnpm install`}}", 'echo "${x:-$(echo "}"; git stash)}"']) {
		expect(checkWorktreeToolCall({ toolName: "bash", input: { command } }, "/repo", { isolated: true })?.block, command).toBe(true);
	}
	expect(containsGitStashCommand("echo '${hint:-$(git stash)}'")).toBe(false);
	expect(containsGitStashCommand('echo "${hint:-git stash}"')).toBe(false);
});

it("worktree guard tokenizer: ANSI-C quoting can no longer split `git stash` fragments", () => {
	const blocked = [
		"git $'st''ash'",
		"git sta$'sh' pop",
		"git $'\\x73tash' pop",
		"git st$'a'sh",
		"git $'\\u0073tash'",
		"git $'\\163tash'",
		"git -C . $'sta'sh apply",
	];
	for (const cmd of blocked) {
		expect(containsGitStashCommand(cmd), `an ANSI-C fragmented git stash must be blocked: ${cmd}`).toBe(true);
	}
});

it("worktree guard tokenizer: quoted/escaped fragments of the binary name and its args are merged before matching", () => {
	const blockedInstalls = [
		"pn'pm' install",
		"p'n'pm add foo",
		"p$'\\x6e'pm i",
		"pnpm --offline in$'st'all",
		"npm c$'i'",
		"'yarn' $'ad'd foo",
	];
	for (const cmd of blockedInstalls) {
		expect(containsWorktreeDepInstallCommand(cmd), `a fragmented package-manager write must be blocked: ${cmd}`).toBe(true);
	}

	const blockedSymlinks = [
		"l'n' -s /repo/node_modules node_modules",
		"l\\n -s /repo/node_modules node_modules",
		"l$'\\x6e' -s /repo/node_modules node_modules",
		"ln -s node_'modules' node_modules",
		"ln -s node$'_'modules node_modules",
		"ln -'s' node$'mod'ules /tmp/build/node_modules",
	];
	for (const cmd of blockedSymlinks) {
		expect(containsWorktreeNodeModulesSymlinkCommand(cmd), `a fragmented whole node_modules symlink must be blocked: ${cmd}`).toBe(true);
	}
});

it("worktree guard tokenizer: ordinary commands and quoted prose still pass with zero new false positives", () => {
	// The unchanged spellings keep their original verdicts.
	expect(containsGitStashCommand("git stash"), "the ordinary stash spelling must stay blocked").toBe(true);
	expect(containsGitStashCommand("git stash pop"), "the ordinary stash pop spelling must stay blocked").toBe(true);
	expect(containsWorktreeDepInstallCommand("pnpm install"), "the ordinary install spelling must stay blocked").toBe(true);
	expect(containsWorktreeDepInstallCommand("pnpm in's'tall"), "a quoted subcommand fragment must stay blocked").toBe(true);
	expect(containsWorktreeNodeModulesSymlinkCommand("ln -s /repo/node_modules node_modules"), "the ordinary whole-node_modules symlink must stay blocked").toBe(true);

	const allowedPkg = [
		"pnpm check",
		"pnpm test",
		"pnpm unit",
		"pnpm typecheck",
		"pnpm lint",
		"pnpm ls",
		"npm run lint",
		"npm test",
		"yarn test",
		"bun test",
		"echo $'pnpm install'",
		"rg $'pnpm install' src/",
		"# pnpm $'install'\npnpm check",
	];
	for (const cmd of allowedPkg) {
		expect(containsWorktreeDepInstallCommand(cmd), `a legitimate package-manager command must not be false-blocked: ${cmd}`).toBe(false);
	}

	const allowedStash = [
		"git status",
		"echo $'git stash'",
		"git log --grep=$'stash'",
		"rg $'git stash' src/",
		"# git $'stash' is forbidden\ngit status",
	];
	for (const cmd of allowedStash) {
		expect(containsGitStashCommand(cmd), `safe command must not be false-blocked: ${cmd}`).toBe(false);
	}

	const allowedSymlinks = [
		"ln -s /repo/node_modules/typescript /tmp/build/node_modules/typescript",
		"ln -s /repo/node_modules/.bin/tsc /tmp/build/node_modules/.bin/tsc",
		"ln -s src/a.ts src/b.ts",
		"echo $'ln -s /repo/node_modules node_modules'",
		"# ln -s node_modules\npnpm check",
	];
	for (const cmd of allowedSymlinks) {
		expect(containsWorktreeNodeModulesSymlinkCommand(cmd), `a legitimate symlink command must not be false-blocked: ${cmd}`).toBe(false);
	}
});

it("worktree guard tokenizer: heredoc bodies are conservatively treated as commands (no heredoc parsing)", () => {
	// Deliberately conservative: the guard does not parse heredoc bodies, so a line that looks like a protected command is
	// blocked even when bash would only feed it to `cat`. Keep this documented instead of silently allowing heredoc smuggling.
	expect(containsGitStashCommand("cat <<'EOF'\ngit stash\nEOF"), "a stash-looking heredoc body stays blocked by design").toBe(true);
	expect(containsWorktreeDepInstallCommand("cat <<EOF\npnpm install\nEOF"), "an install-looking heredoc body stays blocked by design").toBe(true);
	expect(containsWorktreeNodeModulesSymlinkCommand("cat <<EOF\nl'n' -s /repo/node_modules node_modules\nEOF"), "a symlink-looking heredoc body stays blocked by design").toBe(true);
	expect(containsGitStashCommand("cat <<'EOF'\npnpm check\nEOF"), "a harmless heredoc body is not false-blocked").toBe(false);
});

it("worktree guard tokenizer: bash locale strings `$\"…\"` no longer split protected command fragments", () => {
	const blocked = [
		'git $"st"ash',
		'pn$"pm" install',
		'l$"n" -s /repo/node_modules node_modules',
		"bash -c 'git $" + '"st"ash' + "'",
		'git $"st"ash pop',
	];
	const stashCases = [blocked[0]!, blocked[3]!, blocked[4]!];
	for (const cmd of stashCases) {
		expect(containsGitStashCommand(cmd), `a locale-string fragmented git stash must be blocked: ${cmd}`).toBe(true);
	}
	expect(containsWorktreeDepInstallCommand(blocked[1]!), `a locale-string fragmented install must be blocked: ${blocked[1]}`).toBe(true);
	expect(containsWorktreeNodeModulesSymlinkCommand(blocked[2]!), `a locale-string fragmented symlink must be blocked: ${blocked[2]}`).toBe(true);
});

it("worktree guard tokenizer: `${…}` expansions are dropped before matching (intentionally conservative)", () => {
	// Static inspection cannot evaluate expansions, so the expansion segment is removed and the surrounding token can fold
	// into a protected spelling. A command that merely looks protected stays blocked; see the allow list in the next test.
	const blockedStash = ["git st${unset}ash", "git sta${HOME}sh pop", "bash -c 'git st${x}ash'"];
	for (const cmd of blockedStash) {
		expect(containsGitStashCommand(cmd), `a brace-expansion fragmented git stash is conservatively blocked: ${cmd}`).toBe(true);
	}
	expect(containsWorktreeDepInstallCommand('pn${X}pm install'), "a brace-expansion fragmented install is conservatively blocked").toBe(true);
});

it("worktree guard tokenizer: `env -S` / `--split-string` payloads are inspected as commands", () => {
	const q = "'";
	const stashCases = ["env -S " + q + "git st" + "ash" + q, "env -S " + q + "git status; git st" + "ash pop" + q, "env FOO=1 --split-string=" + q + "git st" + "ash" + q];
	for (const cmd of stashCases) {
		expect(containsGitStashCommand(cmd), `an env -S payload running git stash must be blocked: ${cmd}`).toBe(true);
	}
	expect(containsWorktreeDepInstallCommand("env -S 'pnpm install'"), "an env -S payload running pnpm install must be blocked").toBe(true);
	expect(containsWorktreeDepInstallCommand("env --split-string='pnpm add -D foo'"), "an env --split-string= payload must be blocked").toBe(true);
});

it("worktree guard tokenizer: `env` option values are not mistaken for the command head", () => {
	const q = "'";
	const cases = [
		"env -u HOME -S " + q + "git st" + "ash" + q,
		"env -C /tmp -S " + q + "git st" + "ash" + q,
		"env --unset=HOME -S " + q + "git st" + "ash" + q,
	];
	for (const cmd of cases) {
		expect(containsGitStashCommand(cmd), `an env option value must not hide the -S payload: ${cmd}`).toBe(true);
	}
});

it("worktree guard tokenizer: an `env` mention far from the command head is not inspected as a command", () => {
	expect(containsGitStashCommand("echo env -S 'git st" + "ash'"), "`echo env -S` is argument text, not a command to run").toBe(false);
	expect(containsGitStashCommand("git log --grep env -S 'git st" + "ash'"), "an env mention in arguments must pass").toBe(false);
});

it("worktree guard tokenizer: `${…}` inside double quotes is dropped before matching", () => {
	expect(containsGitStashCommand('git "${unset}st' + 'ash"'), "an expansion inside double quotes must still be removed").toBe(true);
	const q = "'";
	expect(containsGitStashCommand("bash -c " + q + "git \"${x}st" + "ash\"" + q), "a quoted expansion inside bash -c must be blocked").toBe(true);
});

it("worktree guard tokenizer: a bare `${…}` at a word boundary does not shift the command head", () => {
	// Dropping an expansion must not materialize an empty token: `git ${X} st`+`ash` still has to read as a git stash.
	expect(containsGitStashCommand("git ${X} st" + "ash"), "an expansion between git and its subcommand must not hide it").toBe(true);
	expect(containsWorktreeDepInstallCommand("pnpm ${FLAGS} install"), "an expansion between pnpm and install must not hide it").toBe(true);
});

it("worktree guard tokenizer: standalone expansions and expansions inside a quoted argument stay allowed", () => {
	expect(containsGitStashCommand("pnpm ${FLAGS}"), "a package manager invocation without a subcommand must pass").toBe(false);
	expect(containsGitStashCommand('git commit -m "${MSG}st' + 'ash"'), "a quoted commit message mentioning stash must pass").toBe(false);
});

it("worktree guard tokenizer: `env -a/--argv0` values do not hide a `-S` payload", () => {
	const q = "'";
	expect(containsGitStashCommand("env -a foo -S " + q + "git st" + "ash" + q), "env -a must skip its argv0 value").toBe(true);
	expect(containsGitStashCommand("env --argv0 foo -S " + q + "git st" + "ash" + q), "env --argv0 must skip its argv0 value").toBe(true);
});

it("worktree guard tokenizer: bare `$NAME` references are folded before matching", () => {
	expect(containsWorktreeDepInstallCommand("pnpm $FLAGS install"), "a bare variable between pnpm and install must not hide it").toBe(true);
	expect(containsGitStashCommand("git $X st" + "ash"), "a bare variable between git and its subcommand must not hide it").toBe(true);
	expect(containsGitStashCommand("bash -c 'git $X st" + "ash'"), "the same fold must apply inside `bash -c`").toBe(true);
});

it("worktree guard tokenizer: bare variables in ordinary commands and values stay allowed", () => {
	expect(containsGitStashCommand('git commit -m "$MSG"'), "a quoted commit message variable must pass").toBe(false);
	expect(containsWorktreeDepInstallCommand("pnpm test"), "an ordinary test command must pass").toBe(false);
	expect(containsGitStashCommand("echo $X st" + "ash"), "a variable mention after echo must pass").toBe(false);
});

it("worktree guard tokenizer: a variable concatenated with a literal does not create a false positive", () => {
	expect(containsWorktreeDepInstallCommand("node script$EXT"), "a suffixed script variable must pass").toBe(false);
	expect(containsGitStashCommand("cat file$EXT"), "a suffixed file variable must pass").toBe(false);
});

it("worktree guard tokenizer: expansion/locale/split-string handling adds no false positives on ordinary commands", () => {
	const allowed = [
		'echo $"git stash"',
		'rg $"st"ash src/',
		'git log --grep=${PATTERN}',
		'pnpm check',
		'pnpm test',
		'pnpm unit',
		'npm run lint',
		'git status',
		"env -S 'pnpm test'",
		"env -S 'git status'",
		'env FOO=1 pnpm test',
		"env --split-string='npm run lint'",
	];
	for (const cmd of allowed) {
		expect(
			containsGitStashCommand(cmd) || containsWorktreeDepInstallCommand(cmd) || containsWorktreeNodeModulesSymlinkCommand(cmd),
			`an ordinary command must not be false-blocked: ${cmd}`,
		).toBe(false);
	}
});
