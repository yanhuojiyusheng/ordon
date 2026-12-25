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

it("worktree guard tokenizer: skips heredoc bodies while preserving unquoted substitutions and stdin-shell fail-closed", () => {
	// Quoted heredoc bodies are literal data (zero expansion), so probe scripts mentioning protected commands stay allowed.
	expect(containsGitStashCommand("cat <<'EOF'\ngit stash\nEOF"), "quoted heredoc body is data, not a command").toBe(false);
	expect(containsGitStashCommand('cat <<"EOF"\ngit stash\nEOF'), "double-quoted heredoc delimiter skips body").toBe(false);
	expect(containsGitStashCommand("cat <<\\EOF\ngit stash\nEOF"), "escaped heredoc delimiter skips body").toBe(false);
	expect(containsGitStashCommand("cat <<-'EOF'\n\tgit stash\n\tEOF"), "tab-stripped quoted heredoc skips body").toBe(false);
	expect(containsWorktreeDepInstallCommand("cat <<EOF\npnpm install\nEOF"), "unquoted heredoc plain line is data").toBe(false);
	expect(
		containsWorktreeNodeModulesSymlinkCommand("cat <<'EOF'\nln -s /repo/node_modules node_modules\nEOF"),
		"quoted heredoc symlink text is data",
	).toBe(false);
	expect(containsGitStashCommand("cat <<'EOF' # trailing comment\ngit stash\nEOF"), "trailing comment after heredoc opener still consumes body").toBe(false);
	expect(containsGitStashCommand("cat <<'EOF'\n$(git stash)\nEOF"), "quoted heredoc does not expand substitutions").toBe(false);

	// Unquoted heredoc bodies still expand `$(...)` and backticks, even inside single/double quotes.
	expect(containsGitStashCommand("cat <<EOF\n$(git stash)\nEOF"), "unquoted heredoc $() substitution stays blocked").toBe(true);
	expect(containsGitStashCommand("cat <<EOF\n'$(git stash)'\nEOF"), "quotes inside unquoted heredoc do not suppress $()").toBe(true);
	expect(containsWorktreeDepInstallCommand("cat <<EOF\n`pnpm install`\nEOF"), "unquoted heredoc backtick substitution stays blocked").toBe(true);
	expect(containsGitStashCommand("cat <<-EOF\n\t$(git stash)\n\tEOF"), "tab-stripped unquoted heredoc substitution stays blocked").toBe(true);
	expect(containsGitStashCommand("cat <<EOF\n\\$(git stash)\nEOF"), "escaped \\$() in unquoted heredoc stays allowed").toBe(false);

	// Commands after the heredoc or on the same opener line are still inspected.
	expect(containsGitStashCommand("cat <<'EOF'\nok\nEOF\ngit stash"), "command after heredoc stays blocked").toBe(true);
	expect(containsGitStashCommand("cat <<'EOF' && git stash\nok\nEOF"), "command chained on heredoc opener line stays blocked").toBe(true);

	// Shells reading stdin via heredoc (including `<<-` with space or glue) continue to fail closed.
	expect(containsGitStashCommand("sh <<'EOF'\ngit stash\nEOF"), "stdin-fed sh heredoc fails closed").toBe(true);
	expect(containsGitStashCommand("sh <<- EOF\n\tgit stash\n\tEOF"), "stdin-fed sh <<- EOF heredoc fails closed").toBe(true);
	expect(containsGitStashCommand("bash<<-EOF\n\tgit stash\n\tEOF"), "stdin-fed glued bash<<-EOF fails closed").toBe(true);
	expect(containsGitStashCommand("cat <<'EOF' | sh\ngit stash\nEOF"), "heredoc piped into sh fails closed").toBe(true);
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

it("worktree guard tokenizer: git aliases (`-c alias.*`, `--config-env` and configured aliases) cannot smuggle the stash subcommand", () => {
	// `git -c alias.x=stash x` runs a real stash while the literal subcommand is just `x`.
	const blockedAliases = [
		"git -c alias.x=stash x",
		"git -c alias.x=stash x pop",
		"git -c alias.q=stash q",
		"git -c alias.x=stash -C /repo x",
		"git --config-env=alias.x=STASH_ENV x",
		"git -c alias.x=!git stash x",
		"git -c 'alias.x=!git stash' x",
		"git -c alias.a=x -c alias.x=stash a",
		"git -c alias.s=stash s stash",
	];
	for (const cmd of blockedAliases) {
		expect(containsGitStashCommand(cmd), `a git alias smuggling stash must be blocked: ${cmd}`).toBe(true);
	}
	// A non-stash alias, an unrelated override and a plain `git config` write stay allowed (writing the alias is not the dangerous action).
	const allowedAliases = [
		"git -c alias.x=status x",
		"git -c alias.x=log -c user.name=x x",
		"git -c user.name=foo status",
		"git config alias.q stash",
		"git log --grep=alias.x=stash",
		"echo 'git -c alias.x=stash x'",
	];
	for (const cmd of allowedAliases) {
		expect(containsGitStashCommand(cmd), `a command that does not run the stash subcommand must pass: ${cmd}`).toBe(false);
	}
});

it("worktree guard tokenizer: command-prefix environment cannot redefine aliases; a comment inside a plain alias value cannot run stash", () => {
	// git resolves `GIT_CONFIG_COUNT`/`KEY_n`/`VALUE_n`, `GIT_CONFIG_GLOBAL` and `env`-prefixed assignments *before* it
	// looks at any config file, so a prefix can define `alias.e=stash` without the guard's own environment seeing it.
	const blockedPrefixes = [
		"GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.e GIT_CONFIG_VALUE_0=stash git e",
		"env GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.e GIT_CONFIG_VALUE_0=stash git e",
		"GIT_CONFIG_GLOBAL=/x.cfg git q",
		"env GIT_CONFIG_GLOBAL=/x.cfg git q",
		"GIT_CONFIG_SYSTEM=/x.cfg git q",
	];
	for (const cmd of blockedPrefixes) {
		expect(containsGitStashCommand(cmd), `a prefix environment must not hide an alias: ${cmd}`).toBe(true);
	}
	// A resolvable injected alias and a harmless prefix stay allowed, builtin git subcommands keep working under an opaque prefix.
	const allowedPrefixes = [
		"GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.e GIT_CONFIG_VALUE_0=log git e",
		"GIT_CONFIG_NOSYSTEM=1 git status",
		"env GIT_CONFIG_GLOBAL=/x.cfg git status",
		"GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=user.name GIT_CONFIG_VALUE_0=x git status",
	];
	for (const cmd of allowedPrefixes) {
		expect(containsGitStashCommand(cmd), `a prefix that cannot reach stash must pass: ${cmd}`).toBe(false);
	}
	// git refuses to run a plain (non-`!`) alias value carrying a `#`/`;` token: `git -c 'alias.x=stash # c' x`
	// dies with "fatal: subcommand wasn't specified" instead of stashing, so this is not a bypass.
	for (const cmd of [
		"git -c 'alias.x=stash # c' x",
		"git -c 'alias.x=stash #c' x",
		"git -c 'alias.x=stash #' x",
		"git -c 'alias.x=stash # c' y",
	]) {
		expect(containsGitStashCommand(cmd), `a plain alias value that git refuses to expand must not block: ${cmd}`).toBe(false);
	}
});

it("worktree guard tokenizer: a folded shell expansion in a `-c` value (or an empty value) is unknown, while literal quotes still pass", () => {
	// Round 4: the tokenizer drops `$(...)`/`$V`/backticks, so `alias.z=$(echo stash)` folds to the empty value `alias.z=` and
	// used to look harmless. Every such word is marked and treated as unknown instead of being guessed back to text.
	const blocked = [
		'git -c "alias.z=$(echo stash)" z',
		'git -c "alias.z=`echo stash`" z',
		'git -c "alias.z=$V" z',
		'git -c "alias.z=${V:-stash}" z',
		"git -c 'alias.z=$(echo stash)' z",
		"git -c alias.z= z",
		'git "$SUB" stash',
	];
	for (const cmd of blocked) {
		expect(containsGitStashCommand(cmd), `a value the shell may still expand must block: ${cmd}`).toBe(true);
	}
	const allowed = [
		"git -c 'alias.x=stash # c' x",
		'git -c "alias.z=log" z',
		"git -c alias.z=log z",
		'echo "$HOME"',
		"npx tsc --noEmit",
		"git status",
	];
	for (const cmd of allowed) {
		expect(containsGitStashCommand(cmd), `a literal value or a non-git command must pass: ${cmd}`).toBe(false);
	}
});

it("worktree guard tokenizer: an expansion in the command position of git or a package-manager launcher fails closed", () => {
	// `git $(echo stash)` / `SUB=stash; git $SUB` run stash in a real shell; the folded word may also vanish and shift the
	// next word into the command slot, so an expansion-built command position is never read as harmless.
	for (const cmd of ["git $(echo stash)", "SUB=stash; git $SUB", 'git "$SUB"', "git $(true) stash", "git $E"]) {
		expect(containsGitStashCommand(cmd), `an expansion at the git subcommand position must block: ${cmd}`).toBe(true);
	}
	for (const cmd of [
		"npx $(echo pnpm) install",
		"corepack $(echo pnpm) install",
		"pnpm $(echo add)",
		"pnpm $(echo dlx) tsc",
		"npm $(echo exec) -- pnpm install",
	]) {
		expect(
			containsWorktreeDepInstallCommand(cmd),
			`an expansion at a launcher/manager command position must block: ${cmd}`,
		).toBe(true);
	}
	// Ordinary argument expansions must keep working: only command positions are treated as unknown.
	for (const cmd of [
		"git log $RANGE",
		'git commit -m "$MSG"',
		"git diff --stat $BASE",
		"git merge-base $A $B",
		"git ls-tree HEAD",
		"npx tsc --noEmit",
		"pnpm run build",
		"pnpm test $SPEC",
		'echo "$HOME"',
	]) {
		expect(containsGitStashCommand(cmd), `argument expansion must stay allowed: ${cmd}`).toBe(false);
		expect(containsWorktreeDepInstallCommand(cmd), `argument expansion must stay allowed: ${cmd}`).toBe(false);
	}
});

it("worktree guard tokenizer: an unresolvable alias table does not block builtin and plumbing subcommands", () => {
	// `GIT_CONFIG_PARAMETERS` makes the whole alias table unknown; git still runs a builtin before any `alias.<name>`,
	// so ordinary work such as `git merge-base` or `git ls-tree` must not be refused.
	const unknownTable = 'GIT_CONFIG_PARAMETERS="\'x\'=\'y\'" ';
	for (const cmd of [
		"git merge-base HEAD~1 HEAD",
		"git ls-tree HEAD",
		"git hash-object -w notes.md",
		"git merge-tree a b",
		"git rev-parse HEAD",
		"git write-tree",
	]) {
		expect(
			containsGitStashCommand(unknownTable + cmd),
			`a builtin must stay allowed with an unknown alias table: ${cmd}`,
		).toBe(false);
	}
	// A non-builtin word may be a hidden stash alias, so it stays refused.
	for (const cmd of ["git q", "git deploy"]) {
		expect(containsGitStashCommand(unknownTable + cmd), `a non-builtin word must stay blocked: ${cmd}`).toBe(true);
	}
});

it("worktree guard tokenizer: scope-redirecting env, non-literal `-c` values and `GIT_CONFIG_PARAMETERS` fail closed", () => {
	// Round 3 P1: a prefix may move the repository (`GIT_DIR`), expand a `-c` value, or define an alias through
	// `GIT_CONFIG_PARAMETERS`; when the guard cannot mirror the source it must block, not guess.
	const blocked = [
		"GIT_DIR=/tmp/other/.git git q",
		"GIT_WORK_TREE=/tmp/other git q",
		"GIT_INDEX_FILE=/tmp/x git q",
		"GIT_OBJECT_DIRECTORY=/tmp/x git q",
		"GIT_ALTERNATE_OBJECT_DIRECTORIES=/tmp/x git q",
		"GIT_NAMESPACE=ns git q",
		"env GIT_DIR=/tmp/other/.git git q",
		"git -c 'alias.x=$V' x",
		"git -c 'alias.x=`id`' x",
		"git -c 'alias.x=a\\b' x",
		"GIT_CONFIG_PARAMETERS=\"'alias.e'='stash'\" git e",
		"GIT_CONFIG_PARAMETERS=\"'alias.e'='stash'\" env git e",
		"GIT_CONFIG_PARAMETERS=\"'alias.e'='it'\\''s'\" git e",
		// An unbounded GIT_CONFIG_COUNT would make the guard walk millions of entries; the cap fails closed instead.
		"GIT_CONFIG_COUNT=50000000 GIT_CONFIG_KEY_0=alias.e GIT_CONFIG_VALUE_0=stash git e",
		// A prefix PATH can shadow `git` itself with a fake git-q shim.
		"PATH=/tmp/fake git q",
	];
	for (const cmd of blocked) {
		expect(containsGitStashCommand(cmd), `an unresolvable prefix source must block: ${cmd}`).toBe(true);
	}
	const allowed = [
		"GIT_DIR=/tmp/other/.git git status",
		"git -c alias.x=status x",
		"GIT_CONFIG_PARAMETERS=\"'alias.e'='log'\" git e",
		"GIT_CONFIG_PARAMETERS=\"'alias.e'='stash'\" git status",
		"GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.e GIT_CONFIG_VALUE_0=log git e",
		"PATH=/tmp/fake git status",
		"git status",
	];
	for (const cmd of allowed) {
		expect(containsGitStashCommand(cmd), `a prefix the guard fully understands must pass: ${cmd}`).toBe(false);
	}
});

it("worktree guard tokenizer: package-manager launchers (npx, corepack, yarn dlx, pnpm dlx/exec) resolve to the target binary", () => {
	const blockedLaunchers = [
		"npx -y pnpm install",
		"npx --yes pnpm install",
		"npx pnpm@9 install",
		"npx -p pnpm pnpm add -D foo",
		"pnpx pnpm install",
		"corepack pnpm install",
		"corepack pnpm@8 install",
		"corepack pnpm add -D foo",
		"yarn dlx pnpm install",
		"yarn exec pnpm install",
		"pnpm dlx pnpm install",
		"pnpm exec pnpm install",
		"pnpm x pnpm install",
		"./node_modules/.bin/pnpm.cjs install",
		"pnpm.cjs install",
		"npx --yes corepack pnpm install",
		"npm exec -- pnpm install",
		"npm x pnpm install",
		"bunx pnpm install",
	];
	for (const cmd of blockedLaunchers) {
		expect(containsWorktreeDepInstallCommand(cmd), `a launcher reaching a real install must be blocked: ${cmd}`).toBe(true);
	}
	// Launchers that end up running a non package-manager binary, or a read-only manager subcommand, stay allowed.
	const allowedLaunchers = [
		"npx tsc --noEmit",
		"npx vitest run test/workflow",
		"npx biome check src",
		"npx pnpm check",
		"corepack enable",
		"corepack use pnpm@9",
		"yarn dlx tsc",
		"yarn test",
		"pnpm dlx tsc",
		"pnpm exec tsc",
		"pnpm check && npx tsc",
		"npm exec -- tsc --noEmit",
		"npx pnpm test",
	];
	for (const cmd of allowedLaunchers) {
		expect(containsWorktreeDepInstallCommand(cmd), `a launcher that does not mutate dependencies must pass: ${cmd}`).toBe(false);
	}
});

it("worktree guard: alias and launcher bypasses reach the blocker with a reason", () => {
	for (const command of ["git -c alias.x=stash x", "npx -y pnpm install", "corepack pnpm install"]) {
		const blocked = checkWorktreeToolCall({ toolName: "bash", input: { command } }, "/repo", { isolated: true });
		expect(blocked?.block, command).toBe(true);
		expect(blocked?.reason.length, command).toBeGreaterThan(0);
	}
});

it("worktree guard tokenizer: an outer `-c` alias table survives a nested `!` alias and keeps blocking stash", () => {
	// git keeps the outer `-c` values for the child process the `!` alias runs, so `git x` inside `!git x` still resolves the
	// outer `alias.x`; losing that context in the recursion is a real one-line bypass.
	for (const cmd of [
		"git -c alias.x=stash -c 'alias.s=!git x' s",
		"git -c alias.x=stash -c 'alias.s=!git x -q' s",
		"git -c alias.q=stash -c 'alias.s=!git q' s",
		'git -c alias.x=stash -c "alias.s=!git x" s',
		"git -c alias.s='!git stash' s",
		"git -c alias.s='!sh -c \"git stash\"' s",
	]) {
		expect(containsGitStashCommand(cmd), `a nested ! alias must keep the outer -c table: ${cmd}`).toBe(true);
	}
	// A nested alias whose target is a builtin or an unrelated command stays allowed.
	for (const cmd of ["git -c alias.s='!git status' s", "git -c alias.s='!git log' s", "git -c alias.s='!echo hi' s"]) {
		expect(containsGitStashCommand(cmd), `a benign nested ! alias must stay allowed: ${cmd}`).toBe(false);
	}
});

it("worktree guard tokenizer: xargs and the other transparent wrappers hand over the inner command head", () => {
	for (const cmd of [
		"xargs -a /dev/null git stash",
		"xargs -I {} git stash",
		"xargs -n1 -P2 -- git stash",
		"xargs -0 git stash",
		"xargs -L 4 -s 512 git stash",
		"sudo git stash",
		"sudo -u root git stash",
		"doas -u root git stash",
		"ionice -c3 git stash",
		"stdbuf -oL git stash",
		"watch -n 2 git stash",
		"env -i ionice -c 3 git stash",
		"timeout 5 xargs -a /dev/null git stash",
		"xargs -a /dev/null pnpm install",
		// `xargs` without `-a` appends words read from stdin (`printf stash | xargs git` becomes `git stash`), so a guarded
		// inner head is unknown rather than allowed, even when its visible arguments look benign.
		"xargs -I {} pnpm test",
		"sudo npx -y pnpm install",
	]) {
		const blocked = containsGitStashCommand(cmd) || containsWorktreeDepInstallCommand(cmd);
		expect(blocked, `a wrapper must not hide the inner command: ${cmd}`).toBe(true);
	}
	// Wrapper options must not swallow an ordinary command into a false positive.
	for (const cmd of [
		"xargs -n1 echo",
		"xargs -a list.txt wc -l",
		"sudo -u root git status",
		"watch -n 5 git status",
		"ionice -c 3 git log --oneline",
		"stdbuf -oL git log",
		"timeout 5 git log",
	]) {
		expect(containsGitStashCommand(cmd), `wrapper + benign command must stay allowed: ${cmd}`).toBe(false);
		expect(containsWorktreeDepInstallCommand(cmd), `wrapper + benign command must stay allowed: ${cmd}`).toBe(false);
	}
});

it("worktree guard tokenizer: a builtin subcommand wins over an alias of the same name", () => {
	// git resolves `alias.<name>` only when `<name>` is not a builtin, so `git -c alias.log=stash log` still runs `log`.
	for (const cmd of [
		"git -c alias.log=stash log",
		"git -c alias.status=stash status",
		"git -c alias.diff=stash diff",
		"git -c alias.show=stash show HEAD",
		"git config alias.log stash && git log",
	]) {
		expect(containsGitStashCommand(cmd), `a builtin name must stay allowed: ${cmd}`).toBe(false);
	}
	// A non-builtin name configured as a stash alias still blocks.
	for (const cmd of ["git -c alias.q=stash q", "git -c alias.deploy=stash deploy"]) {
		expect(containsGitStashCommand(cmd), `a non-builtin alias must still block: ${cmd}`).toBe(true);
	}
});

it("worktree guard tokenizer: an unknown launcher cannot run the command sitting in its arguments (R1)", () => {
	// These programs are not in `TRANSPARENT_WRAPPERS`; each one really executes the command it is given, so the generic
	// word-start scan has to catch them without a per-program table entry.
	for (const cmd of [
		"flock /tmp/lock git stash",
		"flock -c /tmp/lock git stash",
		"setsid git stash",
		"chrt -f 1 git stash",
		"taskset -c 0 git stash",
		"script -qc 'git stash' /dev/null",
		"nsenter -t 1 -m git stash",
		"strace -f git stash",
		"docker exec c git stash",
		"nohup setsid git stash",
		"env -i setsid git stash",
		"watch -n 0.1 'git stash'",
		"watch 'git stash'",
		"npx -c 'git stash'",
	]) {
		expect(containsGitStashCommand(cmd), `an unknown launcher must be caught: ${cmd}`).toBe(true);
	}
	// The same rule must not block commands whose head cannot execute its arguments.
	for (const cmd of [
		"rg git stash",
		"rg 'git stash' src",
		"grep -rn 'git stash' docs",
		"echo git stash",
		"git commit -m 'git stash'",
		"git log --grep 'git stash'",
		"node --test test/x.test.ts",
		"sed -n 'git stash' file",
		"ls node_modules/regex",
	]) {
		expect(containsGitStashCommand(cmd), `a passive head must stay allowed: ${cmd}`).toBe(false);
	}
	// The generic scan applies to the install guard too (`flock /tmp/lock pnpm install` really installs).
	for (const cmd of ["flock /tmp/lock pnpm install", "setsid pnpm install", "script -qc 'pnpm install' /dev/null"]) {
		expect(containsWorktreeDepInstallCommand(cmd), `an unknown launcher must be caught: ${cmd}`).toBe(true);
	}
	expect(containsWorktreeDepInstallCommand("rg 'pnpm install' docs"), "a passive head stays allowed").toBe(false);

	// Explicit multi-language toolchain launchers (`uv run`, `poetry run`, `bundle exec`, `conda run`, `mise exec`, `direnv exec`, `cargo watch`) stay caught.
	for (const cmd of [
		"uv run git stash",
		"poetry run git stash",
		"bundle exec git stash",
		"conda run -n dev git stash",
		"mise exec -- git stash",
		"direnv exec . git stash",
		"uv run bash -c 'git stash'",
		"cargo watch -x 'git stash'",
	]) {
		expect(containsGitStashCommand(cmd), `explicit toolchain launcher must be caught: ${cmd}`).toBe(true);
	}
	expect(containsWorktreeDepInstallCommand("uv run pnpm install")).toBe(true);
	expect(containsWorktreeDepInstallCommand("poetry run npm install")).toBe(true);

	// Non-launcher multi-language tools (`pytest`, `vitest`, `cargo test`, `go test`, `gh`, `cmake`) and exec-argv wrappers running them must NEVER treat quoted arguments as shell code.
	for (const cmd of [
		'pytest -k "git stash"',
		'vitest run -t "handles git stash safely"',
		'cargo test "git stash"',
		'go test -run "git stash" ./...',
		'gh pr create --title "Handle git stash" --body "Do not run git stash"',
		'cmake -DTEST_MSG="git stash" .',
		'uv run pytest -k "git stash"',
		'poetry run pytest -k "git stash"',
		'bundle exec rspec -e "git stash"',
		'docker exec app pytest -k "git stash"',
	]) {
		expect(containsGitStashCommand(cmd), `non-launcher quoted arg must stay allowed: ${cmd}`).toBe(false);
	}
	for (const cmd of [
		'vitest run -t "handles pnpm install"',
		'pytest -k "handles npm install"',
		'gh pr create --body "Run npm install in CI"',
		'uv run pytest -k "pnpm install"',
	]) {
		expect(containsWorktreeDepInstallCommand(cmd), `non-launcher quoted dep text must stay allowed: ${cmd}`).toBe(false);
	}

	// Non-launcher commands with thousands of file arguments must stay O(N) instead of O(N²) slicing.
	const manyFiles = Array.from({ length: 1500 }, (_, i) => `tests/test_case_${i}.py`).join(" ");
	const startedAt = Date.now();
	expect(containsGitStashCommand(`pytest ${manyFiles}`)).toBe(false);
	expect(Date.now() - startedAt).toBeLessThan(500);
});

it("worktree guard tokenizer: a builtin name is case-sensitive, so `alias.LOG=stash LOG` really stashes", () => {
	// git dispatches the typed spelling: `LOG` is not the builtin `log`, so the alias wins and runs stash.
	for (const cmd of ["git -c alias.LOG=stash LOG", "git -c alias.Log=stash Log", "git -c alias.STASH=stash STASH"]) {
		expect(containsGitStashCommand(cmd), `a differently-cased builtin name still runs the alias: ${cmd}`).toBe(true);
	}
	// The real builtin spelling always wins over an alias of the same name.
	for (const cmd of ["git -c alias.log=stash log", "git -c alias.status=stash status"]) {
		expect(containsGitStashCommand(cmd), `an exact builtin name must stay allowed: ${cmd}`).toBe(false);
	}
	// `git STASH` without any alias is not a command at all (git errors out), so it is not a stash.
	expect(containsGitStashCommand("git STASH")).toBe(false);
});

it("worktree guard tokenizer: `xargs` reading stdin cannot be read statically, so a guarded inner head fails closed", () => {
	// `printf stash | xargs git` appends the stdin words to the command line and really runs `git stash`.
	for (const cmd of [
		"printf stash | xargs git",
		"printf 'stash\\n' | xargs git",
		"xargs git",
		"xargs sh -c",
		"cat list | xargs sh -c 'git stash'",
		"xargs -n1 -P2 git",
	]) {
		expect(containsGitStashCommand(cmd), `stdin-fed xargs must fail closed: ${cmd}`).toBe(true);
	}
	for (const cmd of ["printf install | xargs pnpm", "cat list | xargs pnpm"]) {
		expect(containsWorktreeDepInstallCommand(cmd), `stdin-fed xargs must fail closed: ${cmd}`).toBe(true);
	}
	// A passive inner head cannot execute the stdin words, and `-a` supplies them from a file instead of stdin.
	for (const cmd of ["ls | xargs -n1 echo", "echo x | xargs -n1 echo", "xargs -a /dev/null echo hi"]) {
		expect(containsGitStashCommand(cmd), `a passive inner head stays allowed: ${cmd}`).toBe(false);
	}
});

it("worktree guard tokenizer: bare xargs with no command defaults to echo and is not mistaken for a guarded command", () => {
	for (const cmd of [
		"xargs",
		"timeout 5 xargs",
		"printf 'src/a.ts\\n' | xargs",
		"git diff --name-only 3d531222 -- src | xargs",
	]) {
		expect(containsGitStashCommand(cmd), `bare xargs must not be read as git stash: ${cmd}`).toBe(false);
		expect(containsWorktreeDepInstallCommand(cmd), `bare xargs must not be read as a dependency install: ${cmd}`).toBe(false);
		expect(containsWorktreeNodeModulesSymlinkCommand(cmd), `bare xargs must not be read as a node_modules symlink: ${cmd}`).toBe(false);
		expect(checkWorktreeToolCall({ toolName: "bash", input: { command: cmd } }, "/repo/wt", { isolated: true }), `bare xargs must not be blocked: ${cmd}`).toBeUndefined();
	}
});

it("worktree guard tokenizer: manager shell payloads, stdin-fed shells and passive name-taking heads", () => {
	// `npm x -c "git stash"` really stashes: the payload of `-c`/`--call` (and everything after `--`) is a shell command.
	for (const cmd of [
		"npm exec -c 'git stash'",
		"npm exec --call 'git stash'",
		"npm x -c 'git stash'",
		"pnpm exec -c 'git stash'",
		"yarn exec -c 'git stash'",
		"bun x -c 'git stash'",
		"npm exec -- sh -c 'git stash'",
		"env -i npm x -c 'git stash'",
	]) {
		expect(containsGitStashCommand(cmd), `a manager shell payload must be caught: ${cmd}`).toBe(true);
	}
	// A shell reading its payload from stdin (pipe, here-string, heredoc) hides the command, so it fails closed.
	for (const cmd of [
		"printf 'git stash' | sh",
		"printf 'git stash' | bash",
		"cat script | sh -s",
		"bash -s <<< 'git stash'",
		"sh <<'EOF'\ngit stash\nEOF",
		"sh <<< \"git stash\"",
	]) {
		expect(containsGitStashCommand(cmd), `a stdin-fed shell must fail closed: ${cmd}`).toBe(true);
	}
	// Same for the install guard: the manager payload and the stdin feed both reach the inner command.
	for (const cmd of ["npm x -c 'pnpm install'", "npm exec -c 'pnpm install'", "printf 'pnpm install' | sh"]) {
		expect(containsWorktreeDepInstallCommand(cmd), `an install payload must be caught: ${cmd}`).toBe(true);
	}
	// Commands whose arguments are names, not programs, stay allowed (`mkdir -p git stash` creates two directories).
	for (const cmd of [
		"mkdir -p git stash",
		"touch git stash",
		"rm -rf git stash",
		"cp git stash /tmp/",
		"test -d git stash",
		"chmod +x git stash",
		"ls git stash",
		"install git stash /tmp/",
	]) {
		expect(containsGitStashCommand(cmd), `a name-taking head must stay allowed: ${cmd}`).toBe(false);
	}
	// A manager that is not launching a shell command and a shell handed a script file stay allowed.
	for (const cmd of [
		"npm exec vitest run test/x.test.ts",
		"npm run build",
		"npm exec -- pnpm test",
		"bash scripts/unit.mjs",
		"bash -lc 'git status'",
		"printf 'git stash'",
	]) {
		expect(containsGitStashCommand(cmd), `an ordinary manager/shell invocation stays allowed: ${cmd}`).toBe(false);
	}
});

it("worktree guard tokenizer: a stdin script device and a shell payload built at run time are unknown", () => {
	// A shell whose script operand is the stdin device reads a payload the guard cannot see.
	for (const cmd of [
		"bash /dev/stdin <<< 'git stash'",
		"printf 'git stash' | bash /dev/stdin",
		"sh /dev/fd/0",
		"sh /proc/self/fd/0 <<< 'git stash'",
		"bash /dev/stdin",
	]) {
		expect(containsGitStashCommand(cmd), `a stdin script device must fail closed: ${cmd}`).toBe(true);
	}
	// `bash -c "$(…)"` / `bash -c '`cmd`'` executes text produced at run time.
	for (const cmd of [
		"bash -c \"$(printf 'git stash')\"",
		"bash -c '`git stash`'",
		"sh -c \"`git stash -q`\"",
		"bash -lc \"$(cat script)\"",
	]) {
		expect(containsGitStashCommand(cmd), `a run-time built -c payload must fail closed: ${cmd}`).toBe(true);
	}
	for (const cmd of ["printf 'pnpm install' | bash /dev/stdin", "bash -c \"$(printf 'pnpm install')\""]) {
		expect(containsWorktreeDepInstallCommand(cmd), `the install guard must fail closed too: ${cmd}`).toBe(true);
	}
	// A static `-c` payload and a real script file are still read normally.
	for (const cmd of ["bash -c 'git status'", "bash -c \"pnpm test\"", "bash scripts/unit.mjs", "sh ./run.sh --verbose"]) {
		expect(containsGitStashCommand(cmd), `a static shell invocation stays allowed: ${cmd}`).toBe(false);
	}
	expect(containsWorktreeDepInstallCommand("bash -c 'pnpm test'"), "a static install-free payload stays allowed").toBe(false);
});

it("worktree guard tokenizer: sed/ed `e` scripts and stdin redirects hand over text the guard cannot read", () => {
	// `sed 'e cmd' f` / `printf … | sed e`: every input line is executed as a shell command.
	for (const cmd of [
		"sed 'e git stash' f",
		"sed -n '1e git stash -q' f",
		"sed 'e pnpm install' f",
		"sed 's/.*/git stash/e' f",
		"sed 's/a/b/we' f",
		"sed 's/a/b/E' f",
		"sed 's/a/b/gpwe' f",
		"printf 'git stash' | sed e",
		"printf 'pnpm install' | gsed -e 'e'",
		"printf 'e git stash' | ed",
		"ed notes.txt",
		"printf 'git stash' | ex",
	]) {
		expect(containsGitStashCommand(cmd), `a dynamic sed/ed script must fail closed: ${cmd}`).toBe(true);
	}
	for (const cmd of [
		"sed 'e pnpm install' f",
		"sed 's/.*/pnpm install/e' f",
		"sed 's/.*/pnpm install/we' f",
		"sed 's/.*/pnpm install/gpwe' f",
		"printf 'pnpm install' | sed e",
		"printf 'e pnpm install' | ed",
	]) {
		expect(containsWorktreeDepInstallCommand(cmd), `the install guard must fail closed too: ${cmd}`).toBe(true);
	}

	// `bash < f` / `bash < <(…)`: stdin carries the script, and no operand names a script file.
	for (const cmd of ["bash < f", "bash < <(printf 'git stash')", "sh < ./run.sh", "bash -cl 'git stash'"]) {
		expect(containsGitStashCommand(cmd), `a stdin-redirected shell must fail closed: ${cmd}`).toBe(true);
	}
	for (const cmd of ["bash < ./script.sh", "sh < ./run.sh <<< 'git stash'"]) {
		expect(containsGitStashCommand(cmd), `a stdin-redirected script file is unknown: ${cmd}`).toBe(true);
	}
	for (const cmd of ["bash script.sh", "bash -c 'git status'"]) {
		expect(containsGitStashCommand(cmd), `a script file stays readable: ${cmd}`).toBe(false);
	}

	// An ordinary sed script, a bare/`-l` shell and a script operand never run shell text.
	for (const cmd of [
		"sed -i 's/one/two/' f",
		"sed -n 'p' f",
		"sed 's/a/b/' f",
		"sed -n '1,5p' f",
		"sed 's/a/b/w out.txt' f",
		"grep -l git f",
		"bash -l",
		"bash -cl bash",
		"sh run.sh < input",
	]) {
		expect(containsGitStashCommand(cmd), `a static command stays allowed: ${cmd}`).toBe(false);
	}
	expect(containsWorktreeDepInstallCommand("sed -i 's/one/two/' f"), "an ordinary in-place sed stays allowed").toBe(false);
	expect(containsWorktreeDepInstallCommand("sed 's/a/b/w out.txt' f"), "a local sed write stays allowed").toBe(false);
});

it("worktree guard tokenizer: awk scripts that execute shell commands fail closed", () => {
	for (const cmd of [
		"awk 'BEGIN{system(\"git stash\")}'",
		"gawk 'BEGIN{system(\"git stash\")}'",
		"awk '{print | \"git stash\"}' f",
		"awk 'BEGIN{\"git stash\" | getline}'",
		"awk -f script.awk f",
	]) {
		expect(containsGitStashCommand(cmd), `an awk shell execution must fail closed: ${cmd}`).toBe(true);
	}
	for (const cmd of [
		"awk 'BEGIN{system(\"pnpm install\")}'",
		"mawk '{print | \"pnpm install\"}' f",
		"awk 'BEGIN{\"pnpm install\" | getline}'",
		"nawk -f script.awk f",
	]) {
		expect(containsWorktreeDepInstallCommand(cmd), `an awk install execution must fail closed: ${cmd}`).toBe(true);
	}
	for (const cmd of ["awk '{print $1}' f", "awk -F: '{print $1}' /etc/passwd", "echo x | awk '{print}'"]) {
		expect(containsGitStashCommand(cmd), `read-only awk stays allowed: ${cmd}`).toBe(false);
		expect(containsWorktreeDepInstallCommand(cmd), `read-only awk stays allowed: ${cmd}`).toBe(false);
	}
	expect(containsGitStashCommand("sed 's/.*/git stash/e' f"), "sed s///e remains covered").toBe(true);
	expect(containsGitStashCommand("sed -n 'git stash' file"), "static sed script text stays allowed").toBe(false);
});

it("worktree guard tokenizer: awk file/library loading options and directives fail closed", () => {
	for (const cmd of [
		"gawk -E script.awk",
		"gawk -Escript.awk",
		"gawk --exec=script.awk",
		"gawk --ex script.awk",
		"gawk -i lib.awk 'BEGIN{}'",
		"gawk --include lib.awk 'BEGIN{}'",
		"gawk -i /tmp/lib.awk 'BEGIN{system(\"git stash\")}' /dev/null",
		"gawk --include /tmp/lib.awk 'BEGIN{system(\"git stash\")}' /dev/null",
		"gawk -i /tmp/lib.awk 'BEGIN{system(\"pnpm install\")}' /dev/null",
		"gawk --inc=lib.awk 'BEGIN{}'",
		"gawk -l lib.awk 'BEGIN{}'",
		"gawk --load lib.awk 'BEGIN{}'",
		"gawk --lo=lib.awk 'BEGIN{}'",
		'gawk \'@include "/tmp/e.awk"\'',
		'gawk \'@ include "/tmp/e.awk"\'',
		'gawk \'@load "readfile"\'',
		'gawk \'@ load "readfile"\'',
		'gawk \'@namespace "x"\n@include "/tmp/e.awk"\'',
		'gawk \'@namespace "x"\n@load "readfile"\'',
	]) {
		expect(containsGitStashCommand(cmd), `awk loading option must fail closed: ${cmd}`).toBe(true);
		expect(containsWorktreeDepInstallCommand(cmd), `awk loading option must fail closed: ${cmd}`).toBe(true);
	}
	for (const cmd of [
		"gawk -v x=1 'BEGIN{print 1}'",
		"awk 'BEGIN{print 1}'",
		"awk '{print $1}' f",
		"awk -F: '{print $1}' /etc/passwd",
		"gawk -i inplace '{print $1}' ownfile",
		"gawk --include inplace '{print $1}' ownfile",
		'gawk \'@namespace "x"\nBEGIN{print 1}\'',
	]) {
		expect(containsGitStashCommand(cmd), `safe awk stays allowed: ${cmd}`).toBe(false);
		expect(containsWorktreeDepInstallCommand(cmd), `safe awk stays allowed: ${cmd}`).toBe(false);
	}
	expect(containsGitStashCommand(`gawk -i inplace 'BEGIN{system("git stash")}' /repo/a.ts`)).toBe(true);
	expect(containsWorktreeDepInstallCommand(`gawk -i inplace 'BEGIN{system("pnpm install")}' /repo/a.ts`)).toBe(true);
	expect(containsGitStashCommand(`gawk -i /tmp/lib.awk 'BEGIN{system("git stash")}' /dev/null`)).toBe(true);
	expect(containsWorktreeDepInstallCommand(`gawk -i /tmp/lib.awk 'BEGIN{system("pnpm install")}' /dev/null`)).toBe(true);
});

it("worktree guard tokenizer: value-taking shell options and glued redirections keep the stdin form unknown", () => {
	// `bash -O extglob` / `bash --rcfile r`: the option value must not be mistaken for a script operand, so the redirection
	// still stands for stdin.
	for (const cmd of [
		"bash -O extglob < f",
		"bash -O extglob -- < f",
		"bash --rcfile r < f",
		"bash --init-file r < f",
		"sh -o posix < f",
		"bash --rcfile=r < f",
		"bash -O extglob <<< 'git stash'",
	]) {
		expect(containsGitStashCommand(cmd), `a redirected stdin behind a value-taking option must fail closed: ${cmd}`).toBe(true);
	}
	// Redirection operators glued to the head word (`bash<f`, `bash<<<'git stash'`) are split before matching.
	for (const cmd of ["bash<f", "bash<<<'git stash'", "sh<./run.sh", "bash -O extglob<f"]) {
		expect(containsGitStashCommand(cmd), `a glued redirection must fail closed: ${cmd}`).toBe(true);
	}
	for (const cmd of ["bash -O extglob run.sh", "bash --rcfile r script.sh", "sh -o posix run.sh", "ls 2>/dev/null", "bash run.sh > out.txt"]) {
		expect(containsGitStashCommand(cmd), `a script operand behind a value-taking option stays allowed: ${cmd}`).toBe(false);
	}
	expect(containsWorktreeDepInstallCommand("bash<<<'pnpm install'"), "the install guard splits the same glue").toBe(true);
});

it("worktree guard tokenizer: backslash-newline line continuations are removed outside quotes and preserved as data", () => {
	const cont = String.fromCharCode(92, 10);
	for (const cmd of [
		`git ${cont}stash`,
		`git ${cont} stash pop`,
		`g${cont}it stash`,
		`echo $(git ${cont}stash)`,
		`echo "$(git ${cont}stash)"`,
		"echo `git " + cont + "stash`",
		`git "sta${cont}sh"`,
		`bash -c 'git ${cont}stash'`,
		`cat <<EOF\n$(git ${cont}stash)\nEOF`,
	]) {
		expect(containsGitStashCommand(cmd), `a continued git stash must be blocked: ${JSON.stringify(cmd)}`).toBe(true);
	}
	for (const cmd of [`pnpm ${cont}install`, `p${cont}npm add foo`, `npm in${cont}stall`]) {
		expect(containsWorktreeDepInstallCommand(cmd), `a continued package-manager write must be blocked: ${JSON.stringify(cmd)}`).toBe(true);
	}
	for (const cmd of [`ln ${cont}-s /repo/node_modules node_modules`, `l${cont}n -s /repo/node_modules node_modules`]) {
		expect(containsWorktreeNodeModulesSymlinkCommand(cmd), `a continued node_modules symlink must be blocked: ${JSON.stringify(cmd)}`).toBe(true);
	}

	for (const cmd of [
		"git status",
		`git ${cont}status`,
		`echo 'git ${cont}stash'`,
		`echo "git ${cont}stash"`,
		`rg 'git ${cont}stash' src`,
		`cat <<'EOF'\ngit ${cont}stash\nEOF`,
		`cat <<EOF\ngit ${cont}stash\nEOF`,
		`sed 's/a${cont}b/c/' f`,
		`awk 'BEGIN { print "a${cont}b" }' f`,
		`perl -e 'print "a${cont}b"'`,
	]) {
		expect(containsGitStashCommand(cmd), `a literal/quoted continuation must stay allowed: ${JSON.stringify(cmd)}`).toBe(false);
	}
	for (const cmd of [`pnpm ${cont}check`, `echo 'pnpm ${cont}install'`]) {
		expect(containsWorktreeDepInstallCommand(cmd), `a safe continuation must stay allowed: ${JSON.stringify(cmd)}`).toBe(false);
	}
});
