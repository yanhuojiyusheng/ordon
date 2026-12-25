/**
 * Shared pure shell lexical and option-parsing primitives for guard modules (`worktree-guard.ts`
 * and `git-push-guard.ts`).
 *
 * Zero external or `node:*` dependencies so both host modules and the `--experimental-strip-types`
 * rack direct-run closure can import it directly. Guards keep their own predicate logic and
 * variable-marking tokenizers while sharing a single source of truth for:
 * - POSIX/PowerShell executable sets, redirection/stdin detection, and shell option parsing;
 * - ANSI-C `$'…'` quote scanning & escape decoding;
 * - `${…}`, `$VAR`, and unquoted `$IFS` / `${IFS…}` expansion boundary helpers;
 * - passive-head and package-manager/launcher option tables.
 */

/** POSIX shell binary names (lowercased, without path or `.exe`). */
export const POSIX_SHELL_BINARIES: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash"]);

/** PowerShell binary names (lowercased, with and without `.exe`). */
export const PWSH_BINARIES: ReadonlySet<string> = new Set(["pwsh", "pwsh.exe", "powershell", "powershell.exe"]);

/** All supported shell executables (POSIX shells plus PowerShell). */
export const SHELL_BINARIES: ReadonlySet<string> = new Set([...POSIX_SHELL_BINARIES, ...PWSH_BINARIES]);

/**
 * Script operands that read from stdin rather than a script file (`bash /dev/stdin <<< …`,
 * `sh /dev/fd/0`, `sh /proc/self/fd/0`), hiding the executed payload from static inspection.
 */
export const STDIN_SCRIPT_PATHS = /^(?:\/dev\/stdin|\/dev\/fd\/\d+|\/proc\/self\/fd\/\d+)$/;

/**
 * Short-option cluster that hands a POSIX shell a command string (`-c`, `+c`, `-lc`, `-cl`, `+lc`,
 * `-Ec`, `-Tc`, `-Oc`, etc.). PowerShell's single-dash long options (`-NoProfile`, `-Command`) are
 * handled by `parsePwshArgs` instead.
 */
export const SHELL_COMMAND_FLAG = /^[+-][A-Za-z]*c[A-Za-z]*$/;

/**
 * POSIX shell options that consume the following word as a value (`bash -o pipefail`,
 * `bash -O extglob`, `bash --rcfile r`, `zsh --emulate sh`); the consumed value is not an operand.
 */
export const SHELL_VALUE_OPTIONS: ReadonlySet<string> = new Set([
	"-o",
	"+o",
	"-O",
	"+O",
	"--rcfile",
	"--init-file",
	"--shopt",
	"--emulate",
]);

/**
 * Passive heads: commands that only inspect, filter, format, or operate on paths/data and never
 * execute another program from their positional arguments. Used by unknown-launcher scans to
 * separate benign text/file commands from potential wrapper/launcher executables.
 */
export const PASSIVE_HEADS: ReadonlySet<string> = new Set([
	"echo",
	"printf",
	"cat",
	"head",
	"tail",
	"wc",
	"wc.exe",
	"rg",
	"grep",
	"diff",
	"ls",
	"stat",
	"du",
	"df",
	"sort",
	"uniq",
	"jq",
	"pwd",
	"file",
	"which",
	"type",
	"tree",
	"rev",
	"cut",
	"tr",
	"tee",
	"xxd",
	"od",
	"nl",
	"basename",
	"dirname",
	"realpath",
	"readlink",
	"column",
	"date",
	"cal",
	"tac",
	"join",
	"paste",
	"fold",
	"fmt",
	"comm",
	"cmp",
	"md5sum",
	"sha1sum",
	"sha256sum",
	"more",
	"less",
	"zless",
	"bzcat",
	"zcat",
	"mkdir",
	"touch",
	"rm",
	"rmdir",
	"cp",
	"mv",
	"chmod",
	"chown",
	"chgrp",
	"test",
	"[",
	"cd",
	"pushd",
	"popd",
	"sleep",
	"true",
	"false",
	"mktemp",
	"mkfifo",
	"install",
	"rsync",
	"unset",
	"export",
	"ln",
	"node",
	"tsc",
	"tsx",
	"vitest",
	"jest",
	"mocha",
	"biome",
	"eslint",
	"prettier",
	"oxlint",
	"esbuild",
	"rollup",
	"webpack",
	"swc",
	"babel",
	"stylelint",
	"markdownlint",
	"vite",
	"find",
	"fd",
	"ag",
	"ack",
	"curl",
	"wget",
	"tar",
	"gzip",
	"gunzip",
	"zip",
	"unzip",
	"python",
	"python3",
	"patch",
	"go",
	"rustc",
	"gcc",
	"clang",
]);

/**
 * Explicit process/command launchers whose arguments contain an inner command to execute
 * (replaces the old "every unknown program is a shell launcher" heuristic that caused false
 * positives on `pytest -k "git stash"`, `vitest run -t "handles pnpm install"`, and
 * `gh pr create --body "Run npm install"`).
 */
export const EXPLICIT_COMMAND_LAUNCHERS: ReadonlySet<string> = new Set([
	// POSIX / Linux process & session wrappers
	"env",
	"command",
	"exec",
	"eval",
	"nohup",
	"sudo",
	"doas",
	"su",
	"runuser",
	"time",
	"timeout",
	"nice",
	"ionice",
	"stdbuf",
	"setsid",
	"chrt",
	"taskset",
	"xargs",
	"watch",
	"flock",
	"script",
	"chroot",
	"unshare",
	"nsenter",
	"strace",
	"ltrace",
	"bwrap",
	"firejail",
	"prlimit",
	"setarch",
	"linux32",
	"linux64",
	"numactl",
	"schedtool",
	"faketime",
	"proxychains",
	"proxychains4",
	"torsocks",
	"rlwrap",
	"unbuffer",
	"expect",
	"ssh",
	"mosh",
	"parallel",
	"entr",
	"watchexec",
	"nodemon",
	"concurrently",
	"systemd-run",
	"tmux",
	"screen",
	"dtach",
	"abduco",
	"run-parts",
	"start-stop-daemon",
	"find",
	"fd",
	"fdfind",
	// Direct toolchain / package binary runners
	"uvx",
	"pipx",
	"nix-shell",
	"npx",
	"pnpx",
	"bunx",
	"corepack",
]);

/**
 * Multi-purpose tools that act as command launchers only under specific subcommands
 * (e.g. `uv run <cmd>`, `poetry run <cmd>`, `bundle exec <cmd>`, `docker exec <container> <cmd>`),
 * while ordinary subcommands (e.g. `cargo test "git stash"`) do not launch shell commands.
 */
export const SUBCOMMAND_COMMAND_LAUNCHERS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
	["uv", new Set(["run", "tool"])],
	["poetry", new Set(["run"])],
	["pipenv", new Set(["run"])],
	["pdm", new Set(["run"])],
	["hatch", new Set(["run"])],
	["rye", new Set(["run"])],
	["conda", new Set(["run"])],
	["mamba", new Set(["run"])],
	["micromamba", new Set(["run"])],
	["bundle", new Set(["exec"])],
	["bundler", new Set(["exec"])],
	["mise", new Set(["exec", "x", "run"])],
	["rtx", new Set(["exec", "x", "run"])],
	["asdf", new Set(["exec"])],
	["direnv", new Set(["exec"])],
	["volta", new Set(["run"])],
	["docker", new Set(["run", "exec"])],
	["podman", new Set(["run", "exec"])],
	["nerdctl", new Set(["run", "exec"])],
	["kubectl", new Set(["exec", "run"])],
	["limactl", new Set(["shell"])],
	["vagrant", new Set(["ssh"])],
	["nix", new Set(["run", "shell", "develop"])],
	["cargo", new Set(["watch"])],
]);

/**
 * Launchers that pass a quoted whitespace argument directly to a shell (e.g. `script -qc 'git stash' /dev/null`,
 * `watch -n 1 'git push'`, `flock /tmp/l -c 'git stash'`, `ssh host 'git push'`, `nix-shell --run '...'`).
 * Pure exec-argv launchers (`uv run`, `poetry run`, `bundle exec`, `setsid`, `docker exec`) execute `argv[k]` as a
 * binary instead of evaluating quoted arguments as shell code, so `uv run pytest -k "git stash"` stays allowed.
 */
export const SHELL_PAYLOAD_LAUNCHERS: ReadonlySet<string> = new Set([
	"script",
	"watch",
	"flock",
	"su",
	"ssh",
	"mosh",
	"parallel",
	"entr",
	"watchexec",
	"nodemon",
	"concurrently",
	"tmux",
	"screen",
	"systemd-run",
	"nix-shell",
	"expect",
]);

/** Subcommand launchers whose subcommand accepts a shell command string (`cargo watch -x '...'`, `nix develop -c ...`). */
const SHELL_PAYLOAD_SUBCOMMANDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
	["cargo", new Set(["watch"])],
	["vagrant", new Set(["ssh"])],
]);

function normalizeLauncherHead(cmd: string): string {
	return commandBasename(cmd, { stripExe: true }).toLowerCase();
}

function matchesSubcommandLauncher(
	table: ReadonlyMap<string, ReadonlySet<string>>,
	head: string,
	rest: readonly string[],
): boolean {
	const subs = table.get(head);
	if (!subs) return false;
	let scanned = 0;
	for (let i = 0; i < rest.length && scanned < 8; i++) {
		const token = rest[i]!;
		if (!token) continue;
		if (token === "--") break;
		if (token.startsWith("-")) continue;
		scanned += 1;
		if (subs.has(token.toLowerCase())) return true;
	}
	return false;
}

/** O(1) check for whether `(cmd, rest)` is an explicit command/process launcher whose inner command words must be scanned. */
export function isExplicitCommandLauncher(cmd: string, rest: readonly string[]): boolean {
	const head = normalizeLauncherHead(cmd);
	if (EXPLICIT_COMMAND_LAUNCHERS.has(head)) return true;
	return matchesSubcommandLauncher(SUBCOMMAND_COMMAND_LAUNCHERS, head, rest);
}

/** Whether `(cmd, rest)` can evaluate a quoted whitespace argument directly as a shell command string. */
export function isShellPayloadLauncher(cmd: string, rest: readonly string[]): boolean {
	const head = normalizeLauncherHead(cmd);
	if (SHELL_PAYLOAD_LAUNCHERS.has(head)) return true;
	return matchesSubcommandLauncher(SHELL_PAYLOAD_SUBCOMMANDS, head, rest);
}

const LONG_SHELL_PAYLOAD_OPT_RE = /^(?:--(?:command|cmd|run|exec|shell-command)|(?:-o)?ProxyCommand)=(.+)$/i;
const SHORT_SHELL_PAYLOAD_OPT_RE = /^-[A-Za-z]*[cx](.+)$/;
const SHELL_PAYLOAD_META_RE = /[\s;|&`$()<>]/;

/**
 * Extract candidate shell command payloads carried by one argument word of a `SHELL_PAYLOAD_LAUNCHERS`
 * invocation (`script`, `flock`, `ssh`, `watch`, `su`, `parallel`, ...).
 *
 * Handles:
 * - attached short-option payloads (`script -c"git push" /dev/null`, `script -qc"git push"`, `flock /tmp/l -c"git stash"`, `cargo watch -x"git push"`),
 * - attached long-option payloads (`script --command="git push"`, `ssh -oProxyCommand="git push"`),
 * - raw arguments containing whitespace OR shell metacharacters/separators (`ssh host "true;git-push"`).
 */
export function extractShellPayloadCandidates(word: string): string[] {
	if (!word) return [];
	const candidates: string[] = [];
	const longMatch = LONG_SHELL_PAYLOAD_OPT_RE.exec(word);
	if (longMatch?.[1]) {
		candidates.push(longMatch[1]);
	} else if (!word.startsWith("--")) {
		const shortMatch = SHORT_SHELL_PAYLOAD_OPT_RE.exec(word);
		if (shortMatch?.[1]) {
			candidates.push(shortMatch[1]);
		}
	}
	if (SHELL_PAYLOAD_META_RE.test(word) && !candidates.includes(word)) {
		candidates.push(word);
	}
	return candidates;
}

/** Canonical package manager names recognized by launcher forwarding (`corepack`, `npx`, `dlx`, etc.). */
export const PACKAGE_MANAGER_NAMES: ReadonlySet<string> = new Set(["pnpm", "pn", "npm", "yarn", "bun"]);

/** `<manager> <sub> <binary>` subcommands that forward execution to another binary (`pnpm dlx`, `npm exec`, `yarn x`). */
export const LAUNCH_SUBCOMMANDS: ReadonlySet<string> = new Set(["dlx", "exec", "x"]);

/** Launcher options that consume the following token (`npx -p pkg <bin>`, `npm exec --package pkg <bin>`). */
export const LAUNCHER_OPTS_WITH_VALUE: ReadonlySet<string> = new Set(["-p", "--package", "--prefix", "-c", "--call"]);

export const PNPM_OPTS_WITH_VALUE: ReadonlySet<string> = new Set([
	"-C",
	"--dir",
	"-F",
	"--filter",
	"--filter-prod",
	"--test-pattern",
	"--changed-files-ignore-pattern",
	"--loglevel",
	"--reporter",
	"--store-dir",
	"--virtual-store-dir",
	"--modules-dir",
	"--prefix",
	"--config",
	"--network-concurrency",
	"--workspace-concurrency",
	"--lockfile-dir",
	"--cpu",
	"--os",
	"--libc",
	"--depth",
	"--registry",
	"--save-prefix",
	"--script-shell",
	"--package-import-method",
	"--hoist-pattern",
	"--public-hoist-pattern",
	"--allow-build",
]);

export const NPM_OPTS_WITH_VALUE: ReadonlySet<string> = new Set([
	"-C",
	"--prefix",
	"-w",
	"--workspace",
	"-m",
	"--message",
	"--loglevel",
	"--registry",
	"--cache",
	"--userconfig",
	"--globalconfig",
	"--omit",
	"--include",
	"--save-prefix",
	"--maxsockets",
	"--fetch-retries",
	"--fetch-retry-mintimeout",
	"--fetch-retry-maxtimeout",
	"--fetch-timeout",
	"--fetch-retry-factor",
	"--tag",
	"--access",
	"--otp",
	"--before",
	"--auth-type",
	"--location",
	"--lockfile-version",
	"--concurrency",
	"--depth",
	"--tag-version-prefix",
	"--editor",
	"--viewer",
	"--shell",
	"--script-shell",
	"--browser",
	"--os",
	"--cpu",
	"--libc",
	"--node-options",
	"--install-strategy",
	"--audit-level",
	"--scope",
]);

export const YARN_OPTS_WITH_VALUE: ReadonlySet<string> = new Set([
	"--cwd",
	"--modules-folder",
	"--cache-folder",
	"--preferred-cache-folder",
	"--registry",
	"--network-concurrency",
	"--network-timeout",
	"--mutex",
	"--mode",
	"--global-folder",
	"--link-folder",
	"--cache",
	"--proxy",
	"--https-proxy",
	"--cafile",
	"--otp",
]);

export const BUN_OPTS_WITH_VALUE: ReadonlySet<string> = new Set([
	"--cwd",
	"-c",
	"--config",
	"-r",
	"--preload",
	"--filter",
	"-F",
	"--registry",
	"--omit",
	"--linker",
	"--backend",
	"--cache-dir",
	"--network-concurrency",
	"--concurrent-scripts",
	"--cafile",
]);

/**
 * Pre-subcommand boolean options of each package manager. They take no separate value unless the next token is a literal
 * boolean (`npm --json false install`), which `firstPositionalSubcommand` consumes too. Unknown long options fail closed
 * there instead of letting their (possibly space-separated) value masquerade as the subcommand.
 */
export const PNPM_BOOL_OPTS: ReadonlySet<string> = new Set([
	"-h",
	"--help",
	"-v",
	"--version",
	"-r",
	"--recursive",
	"-w",
	"--workspace-root",
	"-g",
	"--global",
	"-s",
	"--silent",
	"-y",
	"--yes",
	"-D",
	"--save-dev",
	"-P",
	"--save-prod",
	"--prod",
	"-O",
	"--save-optional",
	"-E",
	"--save-exact",
	"--save-peer",
	"-W",
	"--ignore-workspace-root-check",
	"--stream",
	"--parallel",
	"--aggregate-output",
	"--sort",
	"--use-stderr",
	"--color",
	"--no-color",
	"--offline",
	"--prefer-offline",
	"--frozen-lockfile",
	"--prefer-frozen-lockfile",
	"--lockfile-only",
	"--ignore-scripts",
	"--ignore-workspace",
	"--bail",
	"--if-present",
	"--sequential",
	"--json",
	"--long",
	"--parseable",
	"--shamefully-hoist",
	"--strict-peer-dependencies",
	"--auto-install-peers",
	"--verify-store-integrity",
	"--side-effects-cache",
	"--resolution-only",
	"--fail-if-no-match",
	"--optional",
	"--no-optional",
	"--dev",
	"--production",
	"--force",
	"--progress",
	"--no-progress",
	"--prefer-workspace-packages",
	"--save-workspace-protocol",
]);

export const NPM_BOOL_OPTS: ReadonlySet<string> = new Set([
	"-h",
	"--help",
	"-v",
	"--version",
	"-g",
	"--global",
	"-s",
	"--silent",
	"-q",
	"--quiet",
	"-d",
	"--verbose",
	"-f",
	"--force",
	"-y",
	"--yes",
	"-D",
	"--save-dev",
	"-S",
	"--save",
	"-E",
	"--save-exact",
	"-O",
	"--save-optional",
	"-B",
	"--save-bundle",
	"-P",
	"--save-prod",
	"-L",
	"--save-peer",
	"-a",
	"--all",
	"-l",
	"--long",
	"-p",
	"-j",
	"--json",
	"-n",
	"--dry-run",
	"--workspaces",
	"--include-workspace-root",
	"--if-present",
	"--ignore-scripts",
	"--foreground-scripts",
	"--ignore-workspace-root-check",
	"--legacy-peer-deps",
	"--strict-peer-deps",
	"--engine-strict",
	"--offline",
	"--prefer-offline",
	"--prefer-online",
	"--package-lock-only",
	"--parseable",
	"--timing",
	"--unicode",
	"--provenance",
	"--allow-same-version",
	"--git-tag-version",
	"--commit-hooks",
	"--sign-git-tag",
	"--versions",
	"--description",
	"--optional",
	"--color",
	"--no-color",
	"--no-audit",
	"--no-fund",
	"--no-save",
	"--no-package-lock",
	"--no-progress",
	"--no-update-notifier",
	"--no-git-tag-version",
	"--no-optional",
	"--no-workspaces-update",
	"--install-links",
	"--global-style",
	"--prefer-dedupe",
	"--bin-links",
	"--legacy-bundling",
	"--audit",
	"--fund",
	"--package-lock",
	"--update-notifier",
]);

export const YARN_BOOL_OPTS: ReadonlySet<string> = new Set([
	"-h",
	"--help",
	"-v",
	"--version",
	"-s",
	"--silent",
	"--verbose",
	"--json",
	"--immutable",
	"--immutable-cache",
	"--check-cache",
	"--inline-builds",
	"--offline",
	"--prefer-offline",
	"--frozen-lockfile",
	"--production",
	"--no-lockfile",
	"--pure-lockfile",
	"--ignore-scripts",
	"--ignore-engines",
	"--ignore-optional",
	"--ignore-platform",
	"--non-interactive",
	"--no-progress",
	"--no-emoji",
	"--har",
	"--no-color",
	"--global",
	"--force",
	"--exact",
	"--tilde",
	"--optional",
	"--dev",
	"--peer",
	"--prefer-dev",
	"--check-files",
	"--update-checksums",
	"--ignore-workspace-root-check",
]);

export const BUN_BOOL_OPTS: ReadonlySet<string> = new Set([
	"-h",
	"--help",
	"-v",
	"--version",
	"-d",
	"--dev",
	"-p",
	"--production",
	"-f",
	"--force",
	"-y",
	"--yarn",
	"-g",
	"--global",
	"-b",
	"--bun",
	"--silent",
	"--verbose",
	"--frozen-lockfile",
	"--dry-run",
	"--optional",
	"--peer",
	"--ignore-scripts",
	"--no-cache",
	"--no-save",
	"--lockfile-only",
	"--save-text-lockfile",
	"--offline",
	"--prefer-offline",
	"--prefer-latest",
	"--latest",
	"--exact",
	"--todo",
	"--analyze",
	"--no-progress",
	"--no-color",
	"--no-optional",
	"--trust",
	"--only-missing",
	"--use-manifest",
	"--watch",
	"--hot",
	"--smol",
	"--inspect",
	"--check",
	"--interactive",
	"--no-clear-screen",
	"--no-install",
	"--workspaces",
	"--parallel",
	"--sequential",
	"--no-exit-on-error",
	"--cpu-prof",
	"--cpu-prof-md",
	"--heap-prof",
	"--heap-prof-md",
]);

export const COREPACK_OPTS_WITH_VALUE: ReadonlySet<string> = new Set(["--cache", "--install-directory", "--bin"]);

/** Options-with-value table for a canonical package-manager name (`pnpm`/`pn`/`npm`/`yarn`/`bun`). */
export function managerOptionsWithValue(base: string): ReadonlySet<string> | undefined {
	if (base === "pnpm" || base === "pn") return PNPM_OPTS_WITH_VALUE;
	if (base === "npm") return NPM_OPTS_WITH_VALUE;
	if (base === "yarn") return YARN_OPTS_WITH_VALUE;
	if (base === "bun") return BUN_OPTS_WITH_VALUE;
	return undefined;
}

/**
 * Extract the lowercased basename of a command word (handling `/` and `\` path separators).
 * When `stripExe` is true, trailing `.exe` is stripped and trailing slashes are ignored (used by
 * callers that compare canonical command names without `.exe` variants).
 */
export function commandBasename(word: string, options?: { stripExe?: boolean }): string {
	if (options?.stripExe) {
		const parts = word.split(/[\\/]/).filter((part) => part.length > 0);
		const base = (parts.at(-1) ?? word).toLowerCase();
		return base.endsWith(".exe") ? base.slice(0, -4) : base;
	}
	return (word.split(/[\\/]/).pop() ?? word).toLowerCase();
}

/** Whether a token names a POSIX shell executable (`sh`, `bash`, `/bin/bash`, etc.). */
export function isPosixShellExecutable(word: string): boolean {
	return POSIX_SHELL_BINARIES.has(commandBasename(word, { stripExe: true }));
}

/** Whether a token names PowerShell (`pwsh`, `pwsh.exe`, `powershell`, `powershell.exe`, with optional path). */
export function isPwshExecutable(word: string): boolean {
	const base = commandBasename(word, { stripExe: true });
	return base === "pwsh" || base === "powershell";
}

/** Whether a token looks like a POSIX `-c`/`+c` command-string flag or short-flag cluster containing `c`. */
export function isDashCFlag(token: string): boolean {
	return SHELL_COMMAND_FLAG.test(token);
}

/** Whether a POSIX shell option selects stdin as the script source (`-s`, `--stdin`, or a short cluster containing `s`). */
export function isShellStdinFlag(token: string): boolean {
	return token === "--stdin" || /^-[A-Za-z]*s[A-Za-z]*$/.test(token);
}

/** Whether a POSIX short option cluster takes a following value (`-o`, `-O`, `-Oc`, `+Oc`, `-Eo`, etc.). */
export function isShortClusterValueShellOption(token: string): boolean {
	return /^[+-][A-Za-z]*[oO][A-Za-z]*$/.test(token);
}

/** PowerShell `-Command` (case-insensitive prefix `-c`..`-command`). */
export function isPwshCommandOption(option: string): boolean {
	return option.length >= 1 && "command".startsWith(option);
}

/** PowerShell `-File` (case-insensitive prefix `-f`..`-file`). */
export function isPwshFileOption(option: string): boolean {
	return option.length >= 1 && "file".startsWith(option);
}

/**
 * PowerShell `-EncodedCommand` (case-insensitive prefix `-e`..`-encodedcommand`, plus the `-ec`
 * alias). Its value is an opaque UTF-16LE base64 payload that static guards cannot safely audit, so
 * callers must fail closed. Prefixes of `-ExecutionPolicy` (`-ex`, `-ep`, ...) do not match.
 */
export function isPwshEncodedCommandOption(option: string): boolean {
	return option === "ec" || (option.length >= 1 && "encodedcommand".startsWith(option));
}

/** PowerShell valueless switches (case-insensitive prefixes: `-nop`..`-noprofile`, `-noe`..`-noexit`, `-nol`..`-nologo`, `-noni`..`-noninteractive`). */
export function isPwshFlagOption(option: string): boolean {
	return (
		(option.length >= 3 && "noprofile".startsWith(option)) ||
		(option.length >= 3 && "noexit".startsWith(option)) ||
		(option.length >= 3 && "nologo".startsWith(option)) ||
		(option.length >= 4 && "noninteractive".startsWith(option))
	);
}

/** PowerShell value-taking options (`-ExecutionPolicy`/`-ex`/`-ep`, `-WindowStyle`/`-w`, `-Version`/`-v`, `-PSConsoleFile`/`-ps`, etc.), case-insensitive prefixes/aliases. */
export function isPwshValueOption(option: string): boolean {
	return (
		option === "ep" ||
		(option.length >= 2 && "executionpolicy".startsWith(option)) ||
		option === "w" ||
		(option.length >= 2 && "windowstyle".startsWith(option)) ||
		option === "wd" ||
		(option.length >= 2 && "workingdirectory".startsWith(option)) ||
		(option.length >= 6 && "configurationname".startsWith(option)) ||
		option === "if" ||
		(option.length >= 3 && "inputformat".startsWith(option)) ||
		option === "o" ||
		option === "of" ||
		(option.length >= 2 && "outputformat".startsWith(option)) ||
		(option.length >= 3 && "settingsfile".startsWith(option)) ||
		option === "cus" ||
		(option.length >= 4 && "custompipename".startsWith(option)) ||
		// No other PowerShell option starts with `v`, so `-v`/`-ver`/… uniquely prefix `version`.
		(option.length >= 1 && "version".startsWith(option)) ||
		// `-ps`/`-psc`/… prefix `psconsolefile`; bare `-p` stays unmatched to avoid ambiguous short prefixes.
		(option.length >= 2 && "psconsolefile".startsWith(option))
	);
}

/** Index of the closing `}` of a `${…}` expansion starting at `$`, or -1 when unterminated. */
export function braceExpansionEnd(text: string, start: number): number {
	let braces = 1;
	let j = start + 2;
	while (j < text.length && braces > 0) {
		const c = text[j]!;
		if (c === "\\" && j + 1 < text.length) {
			j += 2;
			continue;
		}
		if (c === "{") braces++;
		else if (c === "}") braces--;
		j++;
	}
	return braces === 0 ? j - 1 : -1;
}

/** Index of the last character of a bare `$NAME` / `$9` / `$?` variable reference starting at `$`, or -1 if none. */
export function variableReferenceEnd(text: string, start: number): number {
	const first = text[start + 1];
	if (first === undefined) return -1;
	if (/[A-Za-z0-9_]/.test(first)) {
		let j = start + 2;
		while (j < text.length && /[A-Za-z0-9_]/.test(text[j]!)) j++;
		return j - 1;
	}
	if ("@*#?$!-".includes(first)) return start + 1;
	return -1;
}

/**
 * End index of an unquoted `$IFS` / `${IFS}` / `${IFS%…}` expansion at `start`, or -1 when the
 * expansion does not expand the default whitespace separator variable (so `${IFS_CHECK}` and
 * `$IFS_CHECK` stay ordinary words).
 */
export function ifsExpansionEnd(segment: string, start: number): number {
	const next = segment[start + 1];
	if (next === "{") {
		const end = braceExpansionEnd(segment, start);
		if (end < 0) return -1;
		const inner = segment.slice(start + 2, end);
		return /^IFS(?![A-Za-z0-9_])/.test(inner) ? end : -1;
	}
	if (segment.startsWith("IFS", start + 1)) {
		const after = segment[start + 4];
		if (after === undefined || !/[A-Za-z0-9_]/.test(after)) return start + 3;
	}
	return -1;
}

/** Whether `$` at `index` starts a shell parameter or command expansion (`$VAR`, `$1`, `${…}`, `$(…)`). */
export function isVariableExpansionStart(text: string, index: number): boolean {
	const next = text[index + 1];
	return next !== undefined && (next === "{" || next === "(" || /[A-Za-z0-9_@*#?$!-]/.test(next));
}

/** Given the index of the opening `'` of an ANSI-C string (`$'…'`), return the index of its closing `'` (or `input.length` if unterminated). */
export function findAnsiCQuoteEnd(input: string, quoteIndex: number): number {
	for (let i = quoteIndex + 1; i < input.length; i++) {
		const ch = input[i]!;
		if (ch === "\\") {
			i += 1;
			continue;
		}
		if (ch === "'") return i;
	}
	return input.length;
}

const ANSI_C_SIMPLE_ESCAPES: Record<string, string> = {
	a: "\x07",
	b: "\b",
	e: "\x1b",
	E: "\x1b",
	f: "\f",
	n: "\n",
	r: "\r",
	t: "\t",
	v: "\v",
	"\\": "\\",
	"'": "'",
	'"': '"',
	"?": "?",
};

/**
 * Decode bash `$'…'` ANSI-C escapes (`\xHH`, `\uHHHH`, `\UHHHHHHHH`, `\nnn` octal, `\n\t\r`, `\\`, `\'`, …)
 * for guard matching; unknown escapes keep both bytes the way bash does. `echo -e` and `printf %b`
 * also truncate output at `\c`, which callers request with `truncateAtC: true`.
 */
export function decodeAnsiCEscapes(content: string, options?: { truncateAtC?: boolean }): string {
	let out = "";
	for (let i = 0; i < content.length; i++) {
		const ch = content[i]!;
		if (ch !== "\\") {
			out += ch;
			continue;
		}
		const next = content[i + 1];
		if (next === undefined) {
			out += "\\";
			break;
		}
		if (next === "c" && options?.truncateAtC === true) break;
		const simple = ANSI_C_SIMPLE_ESCAPES[next];
		if (simple !== undefined) {
			out += simple;
			i += 1;
			continue;
		}
		if (next === "x" || next === "u" || next === "U") {
			const max = next === "x" ? 2 : next === "u" ? 4 : 8;
			const digits = content
				.slice(i + 2)
				.match(/^[0-9a-fA-F]+/)?.[0]
				?.slice(0, max);
			if (digits) {
				const code = Number.parseInt(digits, 16);
				if (code <= 0x10ffff) {
					out += String.fromCodePoint(code);
					i += 1 + digits.length;
					continue;
				}
			}
			out += `\\${next}`;
			i += 1;
			continue;
		}
		if (/[0-7]/.test(next)) {
			const digits = content.slice(i + 1).match(/^[0-7]+/)?.[0].slice(0, 3) ?? "";
			out += String.fromCodePoint(Number.parseInt(digits, 8));
			i += digits.length;
			continue;
		}
		// Unknown escape: bash keeps both bytes literally.
		out += `\\${next}`;
		i += 1;
	}
	return out;
}

/** Scan a contiguous run of `<`/`>` redirect characters (or `<<-`) starting at `start` and return the inclusive end index. */
export function redirectOperatorEnd(text: string, start: number): number {
	if (text[start] === "<" && text[start + 1] === "<" && text[start + 2] === "-") return start + 2;
	let end = start;
	while (end + 1 < text.length && (text[end + 1] === "<" || text[end + 1] === ">")) end += 1;
	return end;
}

/** Split redirection glue (`bash<<<'cmd'`, `bash<f`, `sh<<-EOF`) off selected command heads into separate tokens. */
export function splitRedirectGlueTokens(
	rawTokens: readonly string[],
	shouldSplitHead: (head: string) => boolean,
): string[] {
	const out: string[] = [];
	for (const token of rawTokens) {
		const glue = /^([^\s<>]+)(\d*(?:<<-|[<>]+))([^]*)$/.exec(token);
		if (glue === null || !glue[1] || !glue[2] || !shouldSplitHead(glue[1])) {
			out.push(token);
			continue;
		}
		out.push(glue[1], glue[2]);
		if (glue[3]) out.push(glue[3]);
	}
	return out;
}

export interface ShellArgWord {
	word: string;
	index: number;
}

export interface ShellArgParseOptions {
	/** Optional normalizer applied before option matching (e.g. stripping internal var markers). */
	normalizeWord?: (word: string) => string;
}

export interface ShellArgParse {
	sawCommandFlag: boolean;
	commandString?: ShellArgWord;
	/** Non-redirection argument words following `commandString` (POSIX `$0 $1 ...`). */
	commandArgs: ShellArgWord[];
	/** Raw words that contributed to a PowerShell `-Command` payload (for expansion/marker checks). */
	commandParts?: ShellArgWord[];
	/** Non-redirection words consumed as values of value-taking shell options (`-o`, `--rcfile`, …). */
	optionValues: ShellArgWord[];
	/** First non-option script operand when not in `-c`/`-s` mode, or the PowerShell `-File` target. */
	scriptWord?: ShellArgWord;
	/** True when an explicit script operand (or `--version`/`--help`) prevents reading stdin. */
	scriptOperand: boolean;
	/** True when stdin is explicitly sourced (`-s`/`--stdin`, `/dev/stdin`, `<` redirect, or `pwsh -Command -`). */
	stdinSource: boolean;
	/** True when POSIX `-s` / `--stdin` flag was parsed. */
	stdinMode: boolean;
	/** True when PowerShell `-File` matched explicitly. */
	isFileFlag?: boolean;
	/** True when PowerShell `-EncodedCommand` (or a prefix abbreviation) supplied an opaque encoded payload. */
	encodedCommand?: boolean;
}

function identityWord(word: string): string {
	return word;
}

const STANDALONE_REDIRECT_OP_RE = /^(?:&>>?\|?|\d*(?:<<-|>>?\||[<>]+))$/;
const ATTACHED_REDIRECT_TOKEN_RE = /^(?:&>>?\|?|\d*(?:<<-|>>?\||[<>]+)).+/;

/**
 * If `tokens[index]` begins a shell redirection (standalone operator + operand, `2>` `&` `1`, or an
 * attached redirection token like `2>/dev/null`), return how many tokens belong to that redirection;
 * otherwise return `0`.
 *
 * When `options.isRedirectOperator` is provided, only tokens confirmed as unquoted redirection
 * operators are skipped so quoted operands like `">literal"` stay visible as normal arguments.
 */
export function redirectTokenSpanAt(
	tokens: readonly string[],
	index: number,
	options?: {
		isRedirectOperator?: (index: number) => boolean;
		normalizeToken?: (token: string) => string;
	},
): number {
	const rawToken = tokens[index];
	if (!rawToken) return 0;
	const token = options?.normalizeToken ? options.normalizeToken(rawToken) : rawToken;
	if (options?.isRedirectOperator) {
		if (!options.isRedirectOperator(index)) return 0;
	} else if (!STANDALONE_REDIRECT_OP_RE.test(token) && !ATTACHED_REDIRECT_TOKEN_RE.test(token)) {
		return 0;
	}
	if (STANDALONE_REDIRECT_OP_RE.test(token)) {
		// `2>` followed by standalone `&` and an fd/target word (`git 2>& 1 push`) spans 3 tokens.
		if ((token.endsWith(">") || token.endsWith("<")) && tokens[index + 1] === "&") {
			return index + 2 < tokens.length ? 3 : tokens.length - index;
		}
		return index + 1 < tokens.length ? 2 : 1;
	}
	return 1;
}

/** Filter redirection words out of a shell argument list while recording stdin-sourced scripts. */
export function collectShellArgWords(
	rest: readonly string[],
	options?: ShellArgParseOptions,
): {
	args: ShellArgWord[];
	stdinSource: boolean;
} {
	const normalize = options?.normalizeWord ?? identityWord;
	const args: ShellArgWord[] = [];
	let redirectTarget = false;
	let stdinSource = false;
	for (let i = 0; i < rest.length; i++) {
		const word = rest[i]!;
		const clean = normalize(word);
		if (redirectTarget) {
			redirectTarget = false;
			continue;
		}
		if (STDIN_SCRIPT_PATHS.test(clean)) {
			stdinSource = true;
			continue;
		}
		if (/^(?:&>>?\|?|\d*[<>])/.test(clean)) {
			// Input redirections (`<`, `<<<`, `0<`, `<>`, `<<-`) supply stdin; pure output redirections (`2>/dev/null`, `>|/dev/null`, `&>/dev/null`) do not.
			if (clean.includes("<")) stdinSource = true;
			if (STANDALONE_REDIRECT_OP_RE.test(clean)) {
				if ((clean.endsWith(">") || clean.endsWith("<")) && rest[i + 1] === "&") {
					i += 1;
				}
				redirectTarget = true;
			}
			continue;
		}
		args.push({ word, index: i });
	}
	return { args, stdinSource };
}

/**
 * Dedicated PowerShell argument parser: PowerShell options are case-insensitive prefixes (not
 * POSIX short clusters), `-Command`/`-c` joins every remaining word as the command text (while
 * `-Command -` reads stdin), `-EncodedCommand`/`-e` reports an opaque encoded payload, and
 * `-File`/`-f` names a script file (or `-` for stdin).
 */
export function parsePwshArgs(rest: readonly string[], options?: ShellArgParseOptions): ShellArgParse {
	const normalize = options?.normalizeWord ?? identityWord;
	const { args, stdinSource } = collectShellArgWords(rest, options);
	let scriptOperand = false;
	let scriptWord: ShellArgWord | undefined;
	let optionsDone = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		const clean = normalize(arg.word);
		if (!clean) continue;
		if (!optionsDone && clean === "--") {
			optionsDone = true;
			continue;
		}
		if (!optionsDone && clean.startsWith("-") && clean.length > 1) {
			const body = clean.slice(1);
			const colon = body.indexOf(":");
			const option = (colon >= 0 ? body.slice(0, colon) : body).toLowerCase();
			const attached = colon >= 0 ? body.slice(colon + 1) : undefined;
			if (isPwshCommandOption(option)) {
				const tail = args.slice(i + 1);
				const commandParts: ShellArgWord[] = attached !== undefined ? [arg, ...tail] : tail;
				const payloadParts =
					attached !== undefined
						? [attached, ...tail.map((item) => normalize(item.word))]
						: tail.map((item) => normalize(item.word));
				const payload = payloadParts.filter((part) => part.length > 0).join(" ");
				const firstIndex = attached !== undefined ? arg.index : (tail[0]?.index ?? arg.index);
				// PowerShell documents `-Command -` / `-c -` as reading commands from stdin.
				if (payload.trim() === "-") {
					return {
						sawCommandFlag: false,
						commandArgs: [],
						optionValues: [],
						scriptOperand,
						stdinSource: true,
						stdinMode: false,
						commandParts,
					};
				}
				return {
					sawCommandFlag: true,
					commandString: { word: payload, index: firstIndex },
					commandArgs: [],
					optionValues: [],
					scriptOperand,
					stdinSource,
					stdinMode: false,
					commandParts,
				};
			}
			if (isPwshEncodedCommandOption(option)) {
				return {
					sawCommandFlag: false,
					commandArgs: [],
					optionValues: [],
					scriptOperand: false,
					stdinSource,
					stdinMode: false,
					encodedCommand: true,
				};
			}
			if (isPwshFileOption(option)) {
				const fileWord: ShellArgWord | undefined = attached !== undefined ? arg : args[i + 1];
				const cleanFile = attached !== undefined ? attached : fileWord ? normalize(fileWord.word) : "";
				if (cleanFile.trim() === "-") {
					return {
						sawCommandFlag: false,
						commandArgs: [],
						optionValues: [],
						scriptOperand: false,
						scriptWord: fileWord,
						stdinSource: true,
						stdinMode: false,
						isFileFlag: true,
					};
				}
				return {
					sawCommandFlag: false,
					commandArgs: [],
					optionValues: [],
					scriptOperand: Boolean(cleanFile),
					scriptWord: fileWord,
					stdinSource,
					stdinMode: false,
					isFileFlag: true,
				};
			}
			if (isPwshFlagOption(option)) continue;
			if (isPwshValueOption(option)) {
				if (attached === undefined) i += 1;
				continue;
			}
			continue;
		}
		optionsDone = true;
		scriptOperand = true;
		scriptWord = arg;
		break;
	}
	return {
		sawCommandFlag: false,
		commandArgs: [],
		optionValues: [],
		scriptOperand,
		scriptWord,
		stdinSource,
		stdinMode: false,
	};
}

/**
 * Parse the arguments of a POSIX shell invocation (`bash -o pipefail -c -- '…'`):
 * - filters redirections and detects `/dev/stdin` / `<` stdin streams;
 * - scans options up to `--`, `-`, or the first operand (`-c`/`+c` clusters arm command-string mode,
 *   `-s`/`--stdin` arms stdin mode across positional args, `-o`/`-O`/`--rcfile`/`--emulate`/etc.
 *   and short clusters containing `o`/`O` consume their value);
 * - returns the command string and trailing `$0 $1 …` args when `-c` was seen, or the first script
 *   operand otherwise.
 */
export function parsePosixShellArgs(rest: readonly string[], options?: ShellArgParseOptions): ShellArgParse {
	const normalize = options?.normalizeWord ?? identityWord;
	const { args, stdinSource } = collectShellArgWords(rest, options);
	const optionValues: ShellArgWord[] = [];
	let sawCommandFlag = false;
	let scriptOperand = false;
	let scriptWord: ShellArgWord | undefined;
	let stdinMode = false;
	let optionsDone = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		const clean = normalize(arg.word);
		if (!clean) {
			// A word that folded to nothing (a stripped expansion) still occupies the command operand slot.
			if (sawCommandFlag) {
				return {
					sawCommandFlag,
					commandString: arg,
					commandArgs: args.slice(i + 1),
					optionValues,
					scriptOperand,
					stdinSource: stdinSource || stdinMode,
					stdinMode,
				};
			}
			continue;
		}
		if (!optionsDone && (clean === "--" || clean === "-")) {
			optionsDone = true;
			continue;
		}
		if (!optionsDone && (clean === "--version" || clean === "--help") && !sawCommandFlag) {
			return {
				sawCommandFlag: false,
				commandArgs: [],
				optionValues,
				scriptOperand: true,
				stdinSource: false,
				stdinMode: false,
			};
		}
		if (!optionsDone && (clean.startsWith("-") || clean.startsWith("+")) && clean.length > 1) {
			if (isDashCFlag(clean)) sawCommandFlag = true;
			if (isShellStdinFlag(clean)) stdinMode = true;
			const eq = clean.indexOf("=");
			const optionName = eq >= 0 ? clean.slice(0, eq) : clean;
			if (SHELL_VALUE_OPTIONS.has(optionName) || isShortClusterValueShellOption(clean)) {
				if (eq >= 0) {
					optionValues.push(arg);
				} else {
					const val = args[i + 1];
					if (val !== undefined) optionValues.push(val);
					i += 1;
				}
			}
			continue;
		}
		optionsDone = true;
		if (sawCommandFlag) {
			return {
				sawCommandFlag,
				commandString: arg,
				commandArgs: args.slice(i + 1),
				optionValues,
				scriptOperand,
				stdinSource: stdinSource || stdinMode,
				stdinMode,
			};
		}
		// `-s`/`--stdin` treats positional words as `$1...` arguments, never as a script path.
		if (!stdinMode) {
			scriptWord ??= arg;
			scriptOperand = true;
			break;
		}
	}
	return {
		sawCommandFlag,
		commandArgs: [],
		optionValues,
		scriptOperand,
		scriptWord,
		stdinSource: stdinSource || stdinMode,
		stdinMode,
	};
}

/** Dispatch shell argument parsing to PowerShell or POSIX shell rules based on `shellCmd`. */
export function parseShellArgs(
	rest: readonly string[],
	shellCmd = "",
	options?: ShellArgParseOptions,
): ShellArgParse {
	if (isPwshExecutable(shellCmd)) return parsePwshArgs(rest, options);
	return parsePosixShellArgs(rest, options);
}

/** First positional argument index, skipping options, values consumed by `optionsWithValue`, and shell redirections; `--` ends option parsing. */
export function firstPositionalIndex(
	rest: readonly string[],
	optionsWithValue: ReadonlySet<string>,
	options?: {
		skipEmpty?: boolean;
		isUnknownSlot?: (index: number) => boolean;
		isRedirectOperator?: (index: number) => boolean;
	},
): number {
	const skipEmpty = options?.skipEmpty === true;
	const isUnknownSlot = options?.isUnknownSlot;
	const isRedirectOperator = options?.isRedirectOperator;
	for (let i = 0; i < rest.length; i++) {
		const token = rest[i]!;
		if (!token && skipEmpty) {
			if (isUnknownSlot?.(i)) return i;
			continue;
		}
		const redirSpan = redirectTokenSpanAt(rest, i, {
			...(isRedirectOperator ? { isRedirectOperator } : {}),
		});
		if (redirSpan > 0) {
			i += redirSpan - 1;
			continue;
		}
		if (token === "--") return i + 1 < rest.length ? i + 1 : -1;
		if (optionsWithValue.has(token)) {
			i += 1;
			continue;
		}
		if (token.startsWith("-") && token.length > 1) continue;
		return i;
	}
	return -1;
}

/** Extract the shell payload of a launcher `-c` / `--call` (or glued `-c=` / `--call=`) option, if present. */
export function extractLauncherShellPayload(candidates: readonly string[] | undefined): string | undefined {
	if (!candidates) return undefined;
	for (let i = 0; i < candidates.length; i++) {
		const flag = candidates[i]!;
		if (flag === "-c" || flag === "--call") return candidates[i + 1];
		if (flag.startsWith("--call=")) return flag.slice("--call=".length);
		if (flag.startsWith("-c=")) return flag.slice("-c=".length);
	}
	return undefined;
}

/** Parsed POSIX heredoc redirection specification (`<<EOF`, `<<'EOF'`, `<<-EOF`, etc.). */
export interface HeredocSpec {
	delimiter: string;
	/** True when any part of the delimiter word was quoted or backslash-escaped (disables body expansion). */
	quoted: boolean;
	/** True for `<<-` (strips leading ASCII tab characters when matching the closing delimiter). */
	stripTabs: boolean;
}

/**
 * Parse a POSIX heredoc operator starting at `start` (where `input[start] === "<"` and `input[start + 1] === "<"`).
 * Returns `undefined` for here-strings (`<<<`) or when no delimiter word follows.
 * `end` is the index immediately after the delimiter word.
 */
export function parseHeredocOperator(input: string, start: number): { spec: HeredocSpec; end: number } | undefined {
	if (input[start] !== "<" || input[start + 1] !== "<" || input[start + 2] === "<") return undefined;
	let i = start + 2;
	let stripTabs = false;
	if (input[i] === "-") {
		stripTabs = true;
		i++;
	}
	while (i < input.length && (input[i] === " " || input[i] === "\t")) i++;
	if (i >= input.length || input[i] === "#") return undefined;

	let delimiter = "";
	let quoted = false;
	let sawWordChar = false;
	while (i < input.length) {
		const ch = input[i]!;
		if (
			ch === " " ||
			ch === "\t" ||
			ch === "\r" ||
			ch === "\n" ||
			ch === ";" ||
			ch === "&" ||
			ch === "|" ||
			ch === "(" ||
			ch === ")" ||
			ch === "<" ||
			ch === ">"
		) {
			break;
		}
		sawWordChar = true;
		if (ch === "$" && input[i + 1] === "'") {
			quoted = true;
			const closeIdx = findAnsiCQuoteEnd(input, i + 1);
			const rawInner = closeIdx < input.length ? input.slice(i + 2, closeIdx) : input.slice(i + 2);
			delimiter += decodeAnsiCEscapes(rawInner);
			i = closeIdx < input.length ? closeIdx + 1 : input.length;
			continue;
		}
		if (ch === "'") {
			quoted = true;
			i++;
			while (i < input.length && input[i] !== "'") {
				delimiter += input[i]!;
				i++;
			}
			if (i < input.length && input[i] === "'") i++;
			continue;
		}
		if (ch === '"') {
			quoted = true;
			i++;
			while (i < input.length && input[i] !== '"') {
				if (input[i] === "\\" && i + 1 < input.length) {
					const next = input[i + 1]!;
					if (next === '"' || next === "\\" || next === "$" || next === "`" || next === "\n") {
						if (next !== "\n") delimiter += next;
						i += 2;
						continue;
					}
				}
				delimiter += input[i]!;
				i++;
			}
			if (i < input.length && input[i] === '"') i++;
			continue;
		}
		if (ch === "\\" && i + 1 < input.length) {
			quoted = true;
			const next = input[i + 1]!;
			if (next !== "\n") delimiter += next;
			i += 2;
			continue;
		}
		delimiter += ch;
		i++;
	}
	if (!sawWordChar) return undefined;
	return { spec: { delimiter, quoted, stripTabs }, end: i };
}

/**
 * Consume a single heredoc body starting at `start` (the first character after the newline that triggered the heredoc).
 * Returns the raw body text and `end` (the index immediately after the closing delimiter line's `\n`, or `input.length`).
 */
export function consumeHeredocBody(input: string, start: number, spec: HeredocSpec): { body: string; end: number } {
	let pos = start;
	let body = "";
	while (pos < input.length) {
		const nl = input.indexOf("\n", pos);
		const lineEnd = nl === -1 ? input.length : nl;
		const nextPos = nl === -1 ? input.length : nl + 1;
		const rawLine = input.slice(pos, lineEnd);
		const lineNoCr = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		const compare = spec.stripTabs ? lineNoCr.replace(/^\t+/, "") : lineNoCr;
		if (compare === spec.delimiter) {
			return { body, end: nextPos };
		}
		body += input.slice(pos, nextPos);
		pos = nextPos;
	}
	return { body, end: input.length };
}

/**
 * Extract live command substitutions (`$(...)` and backticks) from an UNQUOTED heredoc body.
 * Per POSIX, single and double quotes are NOT special inside an unquoted heredoc body — only `\$`,
 * `` \` ``, `\\`, and `\<newline>` escape expansion. Inside a `$(...)` substitution itself, normal
 * POSIX quote nesting applies.
 */
export function extractUnquotedHeredocSubstitutions(body: string): string[] {
	const substitutions: string[] = [];
	for (let i = 0; i < body.length; i++) {
		const ch = body[i]!;
		const next = body[i + 1];
		if (ch === "\\" && (next === "$" || next === "`" || next === "\\" || next === "\n")) {
			i++;
			continue;
		}
		if (ch === "$" && next === "(") {
			let depth = 1;
			let j = i + 2;
			let inner = "";
			let subQuote = 0;
			let atWordStart = true;
			while (j < body.length && depth > 0) {
				const c = body[j]!;
				if (subQuote === 1) {
					inner += c;
					if (c === "'") subQuote = 0;
					j++;
					continue;
				}
				if (subQuote === 0 && atWordStart && c === "#") {
					// A word-start `#` comments through the newline; parentheses/quotes inside it must not affect the scan.
					const lineEnd = body.indexOf("\n", j);
					if (lineEnd === -1) {
						inner += body.slice(j);
						j = body.length;
						continue;
					}
					inner += body.slice(j, lineEnd);
					j = lineEnd;
					continue;
				}
				if (c === "\\" && j + 1 < body.length) {
					inner += c + body[j + 1]!;
					if (body[j + 1] !== "\n") atWordStart = false;
					j += 2;
					continue;
				}
				if (subQuote === 2) {
					inner += c;
					if (c === '"') subQuote = 0;
					j++;
					continue;
				}
				if (c === "'") {
					subQuote = 1;
					atWordStart = false;
				} else if (c === '"') {
					subQuote = 2;
					atWordStart = false;
				} else if (c === "(") {
					depth++;
					atWordStart = true;
				} else if (c === ")") {
					depth--;
					if (depth === 0) break;
					atWordStart = true;
				} else {
					atWordStart =
						c === " " || c === "\t" || c === "\r" || c === "\n" || c === ";" || c === "|" || c === "&";
				}
				inner += c;
				j++;
			}
			if (inner.trim()) substitutions.push(inner);
			i = j;
			continue;
		}
		if (ch === "`") {
			let j = i + 1;
			let inner = "";
			while (j < body.length) {
				const c = body[j]!;
				if (c === "\\" && j + 1 < body.length) {
					const escaped = body[j + 1]!;
					if (escaped === "$" || escaped === "`" || escaped === "\\") {
						inner += escaped;
					} else if (escaped !== "\n") {
						inner += c + escaped;
					}
					j += 2;
					continue;
				}
				if (c === "`") break;
				inner += c;
				j++;
			}
			if (inner.trim()) substitutions.push(inner);
			i = j;
			continue;
		}
	}
	return substitutions;
}

/** Executables whose scripts can run shell commands (`sed` `e`/`s///e`, `awk` `system()`/pipes/`getline`). */
export const SED_COMMAND_NAMES: ReadonlySet<string> = new Set(["sed", "gsed"]);
export const AWK_COMMAND_NAMES: ReadonlySet<string> = new Set(["awk", "gawk", "mawk", "nawk"]);

/** Result of statically inspecting a script-taking command's arguments. */
export interface ScriptExecutionAnalysis {
	/** True when the script can execute code that static inspection cannot bound (fail closed). */
	dynamic: boolean;
	/** Shell command strings the script may execute; callers inspect them recursively. */
	payloads: string[];
}

const SCRIPT_DYNAMIC_MARKER_RE = /[\u0001-\u0007]/;

function hasDynamicScriptMarker(text: string): boolean {
	return SCRIPT_DYNAMIC_MARKER_RE.test(text);
}

/** Whether an extracted execution payload contains runtime shell expansion or opaque guard markers. */
export function scriptPayloadMayBeDynamic(text: string): boolean {
	return (
		hasDynamicScriptMarker(text) ||
		/(?:^|[^\\])\$(?:[A-Za-z_{(@*#?$!0-9-])/.test(text) ||
		/(?:^|[^\\])`/.test(text)
	);
}

/** GNU sed long options (getopt_long also accepts any unambiguous prefix of these names). */
const SED_LONG_OPTIONS = [
	"--binary",
	"--debug",
	"--expression",
	"--file",
	"--follow-symlinks",
	"--help",
	"--in-place",
	"--line-length",
	"--null-data",
	"--posix",
	"--quiet",
	"--regexp-extended",
	"--sandbox",
	"--separate",
	"--silent",
	"--unbuffered",
	"--version",
	"--zero-terminated",
];

/** Resolve a GNU sed long option name, accepting unique getopt_long prefixes like `--expr` or `--fil`. */
function resolveSedLongOption(name: string): string | undefined {
	const exact = SED_LONG_OPTIONS.find((option) => option === name);
	if (exact) return exact;
	const matches = SED_LONG_OPTIONS.filter((option) => option.startsWith(name));
	return matches.length === 1 ? matches[0] : undefined;
}

/** Parse `sed` options/operands and analyze every statically known script. */
export function analyzeSedCommand(rest: readonly string[]): ScriptExecutionAnalysis {
	const { args } = collectShellArgWords(rest);
	const scripts: string[] = [];
	let sawScript = false;
	let dynamic = false;
	let endOptions = false;
	for (let i = 0; i < args.length; i++) {
		const raw = args[i]!.word;
		if (!endOptions && raw === "--") {
			endOptions = true;
			continue;
		}
		if (!endOptions && raw.startsWith("--")) {
			const eq = raw.indexOf("=");
			const name = eq >= 0 ? raw.slice(0, eq) : raw;
			const attached = eq >= 0 ? raw.slice(eq + 1) : undefined;
			const option = resolveSedLongOption(name);
			if (option === "--expression") {
				const value = attached ?? args[++i]?.word;
				if (value === undefined) dynamic = true;
				else scripts.push(value);
				sawScript = true;
			} else if (option === "--file") {
				if (attached === undefined) i++;
				dynamic = true;
				sawScript = true;
			} else if (option === "--line-length") {
				if (attached === undefined) i++;
			} else if (option === undefined) {
				// Unknown or ambiguous long option: its argument shape is unknown, so fail closed.
				dynamic = true;
				sawScript = true;
			}
			continue;
		}
		if (!endOptions && raw.startsWith("-") && raw.length > 1) {
			for (let j = 1; j < raw.length; j++) {
				const flag = raw[j]!;
				if (flag === "e") {
					const attached = raw.slice(j + 1);
					if (attached.length > 0) scripts.push(attached);
					else {
						const value = args[++i]?.word;
						if (value === undefined) dynamic = true;
						else scripts.push(value);
					}
					sawScript = true;
					break;
				}
				if (flag === "f") {
					if (raw.slice(j + 1).length === 0) i++;
					dynamic = true;
					sawScript = true;
					break;
				}
				if (flag === "l") {
					if (raw.slice(j + 1).length === 0 && args[i + 1] && /^\d+$/.test(args[i + 1]!.word)) i++;
					break;
				}
				if (flag === "i") break;
			}
			continue;
		}
		if (!sawScript) {
			scripts.push(raw);
			sawScript = true;
		}
	}
	if (dynamic) return { dynamic: true, payloads: [] };
	if (!sawScript) return { dynamic: false, payloads: [] };
	const out: ScriptExecutionAnalysis = { dynamic: false, payloads: [] };
	for (const script of scripts) {
		const analysis = parseSedScript(script);
		if (analysis.dynamic) out.dynamic = true;
		out.payloads.push(...analysis.payloads);
	}
	return out;
}

/** Combined static analysis of one `sed` script: file write targets (`w`/`W`, `s///w`) and shell execution (`e`, `s///e`). */
export interface SedScriptAnalysis {
	writeTargets: string[];
	runsShellCommand: boolean;
	dynamic: boolean;
	payloads: string[];
}

/** Parse `s///` flags; `e`/`E` execute shell text, while `w`/`W [file]` writes to a target file. */
function parseSedSubstitutionFlags(flagsRaw: string): {
	runsShellCommand: boolean;
	hasWrite: boolean;
	writeTargets: string[];
} {
	const flags = flagsRaw.trim();
	let flagPart = flags;
	let targetText = "";
	const writeIndex = flags.search(/[wW]/);
	if (writeIndex >= 0) {
		const afterWrite = flags.slice(writeIndex + 1);
		const compact = afterWrite.trimStart();
		const separatedByWhitespace = compact.length < afterWrite.length;
		if (compact && (!/^[gpiImMeEwW]+$/.test(compact) || separatedByWhitespace)) {
			targetText = compact.trim();
			flagPart = flags.slice(0, writeIndex + 1);
		}
	}
	const hasWrite = flagPart.includes("w") || flagPart.includes("W");
	const runsShellCommand = flagPart.includes("e") || flagPart.includes("E");
	return { runsShellCommand, hasWrite, writeTargets: targetText ? [targetText] : [] };
}

/** Parse sed script commands once for write targets (`w`/`W`, `s///w`), shell execution (`e`, `s///e`), and payloads. */
export function parseSedScript(script: string): SedScriptAnalysis {
	const result: SedScriptAnalysis = {
		writeTargets: [],
		runsShellCommand: false,
		dynamic: false,
		payloads: [],
	};
	if (hasDynamicScriptMarker(script)) {
		result.dynamic = true;
		return result;
	}
	const n = script.length;
	let i = 0;
	const skipHorizontal = (): void => {
		while (i < n && (script[i] === " " || script[i] === "\t")) i++;
	};
	const skipSeparators = (): void => {
		while (i < n && (script[i] === " " || script[i] === "\t" || script[i] === ";" || script[i] === "\n" || script[i] === "\r")) i++;
	};
	const skipLine = (): void => {
		while (i < n) {
			if (script[i] === "\\" && script[i + 1] === "\n") {
				i += 2;
				continue;
			}
			if (script[i] === "\n") break;
			i++;
		}
	};
	const consumeDelimited = (delimiter: string): string | undefined => {
		let value = "";
		while (i < n) {
			const ch = script[i]!;
			if (ch === "\\" && i + 1 < n) {
				value += ch + script[i + 1]!;
				i += 2;
				continue;
			}
			if (ch === delimiter) {
				i++;
				return value;
			}
			value += ch;
			i++;
		}
		return undefined;
	};

	while (i < n) {
		skipSeparators();
		if (i >= n) break;
		let sawAddress = false;
		for (;;) {
			skipHorizontal();
			if (i >= n) break;
			const ch = script[i]!;
			if (ch === "!") {
				sawAddress = true;
				i++;
				continue;
			}
			if (ch === "/") {
				sawAddress = true;
				i++;
				if (consumeDelimited("/") === undefined) {
					result.dynamic = true;
					return result;
				}
				continue;
			}
			if (ch === "\\" && i + 1 < n) {
				sawAddress = true;
				const delimiter = script[i + 1]!;
				i += 2;
				if (consumeDelimited(delimiter) === undefined) {
					result.dynamic = true;
					return result;
				}
				continue;
			}
			if (ch === "$") {
				sawAddress = true;
				i++;
				if (script[i] === "~" || script[i] === "+") {
					i++;
					while (i < n && /\d/.test(script[i]!)) i++;
				}
				continue;
			}
			if (/\d/.test(ch)) {
				sawAddress = true;
				while (i < n && /\d/.test(script[i]!)) i++;
				if (script[i] === "~" || script[i] === "+") {
					i++;
					while (i < n && /\d/.test(script[i]!)) i++;
				}
				continue;
			}
			if (sawAddress && ch === ",") {
				i++;
				continue;
			}
			if (sawAddress && (ch === "+" || ch === "~")) {
				i++;
				while (i < n && /\d/.test(script[i]!)) i++;
				continue;
			}
			break;
		}
		skipHorizontal();
		if (i >= n) break;
		const command = script[i]!;
		i++;
		if (command === "#") {
			skipLine();
			continue;
		}
		if (command === "{" || command === "}") {
			continue;
		}
		if (command === "e") {
			result.runsShellCommand = true;
			skipHorizontal();
			if (i >= n || script[i] === ";" || script[i] === "\n") {
				result.dynamic = true;
				continue;
			}
			let payload = "";
			while (i < n && script[i] !== "\n") {
				if (script[i] === "\\" && script[i + 1] === "\n") {
					i += 2;
					continue;
				}
				payload += script[i]!;
				i++;
			}
			payload = payload.trim();
			if (!payload) result.dynamic = true;
			else result.payloads.push(payload);
			continue;
		}
		if (command === "w" || command === "W") {
			const start = i;
			while (i < n && script[i] !== "\n" && script[i] !== ";") i++;
			const target = script.slice(start, i).trim();
			if (target) result.writeTargets.push(target);
			continue;
		}
		if (command === "s") {
			skipHorizontal();
			if (i >= n) {
				result.dynamic = true;
				break;
			}
			const delimiter = script[i]!;
			if (delimiter === "\\" || delimiter === "\n") {
				result.dynamic = true;
				continue;
			}
			i++;
			if (consumeDelimited(delimiter) === undefined) {
				result.dynamic = true;
				break;
			}
			const replacement = consumeDelimited(delimiter);
			if (replacement === undefined) {
				result.dynamic = true;
				break;
			}
			const flagsStart = i;
			while (i < n && script[i] !== ";" && script[i] !== "\n") i++;
			const parsedFlags = parseSedSubstitutionFlags(script.slice(flagsStart, i));
			if (parsedFlags.hasWrite) {
				result.dynamic = true;
				for (const target of parsedFlags.writeTargets) result.writeTargets.push(target);
			}
			if (parsedFlags.runsShellCommand) {
				result.runsShellCommand = true;
				if (!parsedFlags.hasWrite) {
					if (/&/.test(replacement) || /\\[0-9]/.test(replacement) || scriptPayloadMayBeDynamic(replacement)) {
						result.dynamic = true;
					} else {
						result.payloads.push(replacement);
					}
				}
			}
			continue;
		}
		if (command === "y") {
			skipHorizontal();
			if (i >= n) {
				result.dynamic = true;
				break;
			}
			const delimiter = script[i]!;
			i++;
			if (consumeDelimited(delimiter) === undefined || consumeDelimited(delimiter) === undefined) {
				result.dynamic = true;
				break;
			}
			while (i < n && script[i] !== ";" && script[i] !== "\n") i++;
			continue;
		}
		if (command === "a" || command === "i" || command === "c" || command === "r" || command === "R") {
			skipLine();
			continue;
		}
		while (i < n && script[i] !== ";" && script[i] !== "\n") i++;
	}
	return result;
}

export const AWK_LONG_OPTIONS = [
	"--assign",
	"--bignum",
	"--characters-as-bytes",
	"--copyright",
	"--csv",
	"--debug",
	"--dump-variables",
	"--exec",
	"--field-separator",
	"--file",
	"--gen-pot",
	"--help",
	"--include",
	"--lint",
	"--lint-old",
	"--load",
	"--no-optimize",
	"--non-decimal-data",
	"--optimize",
	"--posix",
	"--pretty-print",
	"--profile",
	"--re-interval",
	"--sandbox",
	"--source",
	"--trace",
	"--traditional",
	"--use-lc-numeric",
	"--version",
];

export function resolveAwkLongOption(name: string): string | undefined {
	if (name === "--") return undefined;
	const exact = AWK_LONG_OPTIONS.find((option) => option === name);
	if (exact) return exact;
	const matches = AWK_LONG_OPTIONS.filter((option) => option.startsWith(name));
	return matches.length === 1 ? matches[0] : undefined;
}

/** Decode standard awk backslash escapes (simple, hex `\xHH`, and octal `\NNN`). */
export function decodeAwkEscapes(value: string): string {
	let out = "";
	for (let i = 0; i < value.length; i++) {
		const ch = value[i]!;
		if (ch !== "\\" || i + 1 >= value.length) {
			out += ch;
			continue;
		}
		const next = value[++i]!;
		const simple: Record<string, string> = {
			a: "\x07",
			b: "\b",
			f: "\f",
			n: "\n",
			r: "\r",
			t: "\t",
			v: "\v",
			"\\": "\\",
			'"': '"',
		};
		if (next in simple) {
			out += simple[next]!;
			continue;
		}
		if (next === "x") {
			const hex = /^[0-9a-fA-F]{1,2}/.exec(value.slice(i + 1))?.[0];
			if (hex) {
				out += String.fromCharCode(Number.parseInt(hex, 16));
				i += hex.length;
				continue;
			}
		}
		if (/[0-7]/.test(next)) {
			const octal = /^[0-7]{1,3}/.exec(value.slice(i))?.[0];
			if (octal) {
				out += String.fromCharCode(Number.parseInt(octal, 8));
				i += octal.length - 1;
				continue;
			}
		}
		out += next;
	}
	return out;
}

/** Option names accepted after gawk's `-W` (old-style alias for long options, including `-W source=`/`-W exec=`); getopt_long also accepts unique prefixes here. */
const AWK_W_OPTIONS = [...AWK_LONG_OPTIONS.map((option) => option.slice(2)), "compat", "gen-po", "usage"];

/** Resolve a gawk `-W` option name, accepting unique prefixes like `-W so=`/`-W pos`; ambiguous or unknown names stay unresolved (fail closed). */
function resolveAwkWOption(name: string): string | undefined {
	const exact = AWK_W_OPTIONS.find((option) => option === name);
	if (exact) return exact;
	const matches = AWK_W_OPTIONS.filter((option) => option.startsWith(name));
	return matches.length === 1 ? matches[0] : undefined;
}

/** Parse `awk` options/operands and analyze every statically known program. */
export function analyzeAwkCommand(rest: readonly string[]): ScriptExecutionAnalysis {
	const { args } = collectShellArgWords(rest);
	const programs: string[] = [];
	let sawProgram = false;
	let dynamic = false;
	let endOptions = false;
	for (let i = 0; i < args.length; i++) {
		const raw = args[i]!.word;
		if (!endOptions && raw === "--") {
			endOptions = true;
			continue;
		}
		if (!endOptions && raw.startsWith("--")) {
			const eq = raw.indexOf("=");
			const name = eq >= 0 ? raw.slice(0, eq) : raw;
			const attached = eq >= 0 ? raw.slice(eq + 1) : undefined;
			const option = resolveAwkLongOption(name);
			if (option === "--source") {
				const value = attached ?? args[++i]?.word;
				if (value === undefined) dynamic = true;
				else programs.push(value);
				sawProgram = true;
			} else if (option === "--assign" || option === "--field-separator") {
				if (attached === undefined) i++;
			} else if (option === "--file" || option === "--exec" || option === "--include" || option === "--load") {
				if (attached === undefined) i++;
				dynamic = true;
				sawProgram = true;
			}
			continue;
		}
		if (!endOptions && raw.startsWith("-") && raw.length > 1) {
			for (let j = 1; j < raw.length; j++) {
				const flag = raw[j]!;
				if (flag === "e") {
					const attached = raw.slice(j + 1);
					const value = attached.length > 0 ? attached : args[++i]?.word;
					if (value === undefined) dynamic = true;
					else programs.push(value);
					sawProgram = true;
					break;
				}
				if (flag === "f" || flag === "E") {
					if (raw.slice(j + 1).length === 0) i++;
					dynamic = true;
					sawProgram = true;
					break;
				}
				if (flag === "W") {
					const attached = raw.slice(j + 1);
					const value = attached.length > 0 ? attached : args[++i]?.word;
					if (value === undefined) {
						dynamic = true;
						sawProgram = true;
						break;
					}
					const eq = value.indexOf("=");
					const key = eq >= 0 ? value.slice(0, eq) : value;
					const argValue = eq >= 0 ? value.slice(eq + 1) : undefined;
					const option = resolveAwkWOption(key);
					if (option === "source") {
						if (argValue === undefined) dynamic = true;
						else programs.push(argValue);
						sawProgram = true;
					} else if (option === "assign" || option === "field-separator") {
						if (argValue === undefined) i++;
					} else if (option === "exec" || option === "file" || option === "include" || option === "load") {
						dynamic = true;
						sawProgram = true;
					} else if (option === undefined) {
						// Unknown or ambiguous `-W` option: it may load or run code we cannot inspect, so fail closed.
						dynamic = true;
						sawProgram = true;
					}
					break;
				}
				if (flag === "v" || flag === "F") {
					if (raw.slice(j + 1).length === 0) i++;
					break;
				}
				if (flag === "i" || flag === "l") {
					if (raw.slice(j + 1).length === 0) i++;
					dynamic = true;
					sawProgram = true;
					break;
				}
			}
			continue;
		}
		if (!sawProgram) {
			programs.push(raw);
			sawProgram = true;
		}
	}
	if (dynamic) return { dynamic: true, payloads: [] };
	if (!sawProgram) return { dynamic: false, payloads: [] };
	const out: ScriptExecutionAnalysis = { dynamic: false, payloads: [] };
	for (const program of programs) {
		const analysis = analyzeAwkProgram(program);
		if (analysis.dynamic) out.dynamic = true;
		out.payloads.push(...analysis.payloads);
	}
	return out;
}

function analyzeAwkProgram(program: string): ScriptExecutionAnalysis {
	const result: ScriptExecutionAnalysis = { dynamic: false, payloads: [] };
	if (hasDynamicScriptMarker(program)) {
		result.dynamic = true;
		return result;
	}
	const n = program.length;
	let i = 0;
	let lastSignificant = "";
	let lastString: { value: string; end: number } | undefined;
	const skipSpaces = (): void => {
		while (i < n && /\s/.test(program[i]!)) i++;
	};
	const parseString = (): string | undefined => {
		if (program[i] !== '"') return undefined;
		i++;
		const start = i;
		while (i < n) {
			const ch = program[i]!;
			if (ch === "\\" && i + 1 < n) {
				i += 2;
				continue;
			}
			if (ch === '"') {
				const raw = program.slice(start, i);
				i++;
				return decodeAwkEscapes(raw);
			}
			i++;
		}
		return undefined;
	};
	const skipRegex = (): boolean => {
		i++;
		let inClass = false;
		while (i < n) {
			const ch = program[i]!;
			if (ch === "\\" && i + 1 < n) {
				i += 2;
				continue;
			}
			if (ch === "[") {
				inClass = true;
				i++;
				continue;
			}
			if (ch === "]" && inClass) {
				inClass = false;
				i++;
				continue;
			}
			if (ch === "/" && !inClass) {
				i++;
				return true;
			}
			if (ch === "\n") return false;
			i++;
		}
		return false;
	};

	while (i < n) {
		const ch = program[i]!;
		if (ch === "@") {
			let j = i + 1;
			while (j < n && (program[j] === " " || program[j] === "\t")) j++;
			let k = j;
			while (k < n && /[A-Za-z0-9_]/.test(program[k]!)) k++;
			const directive = program.slice(j, k);
			if (directive === "include" || directive === "load") {
				result.dynamic = true;
				return result;
			}
			i = k > j ? k : i + 1;
			lastSignificant = "operand";
			lastString = undefined;
			continue;
		}
		if (ch === "#") {
			while (i < n && program[i] !== "\n") i++;
			continue;
		}
		if (ch === '"') {
			const value = parseString();
			if (value === undefined) {
				result.dynamic = true;
				return result;
			}
			lastString = { value, end: i };
			lastSignificant = '"';
			continue;
		}
		if (ch === "/" && program[i + 1] !== "=" && !/[\w$)\]]/.test(lastSignificant)) {
			if (skipRegex()) {
				lastSignificant = "operand";
				lastString = undefined;
				continue;
			}
		}
		if (/[A-Za-z_]/.test(ch)) {
			let j = i + 1;
			while (j < n && /[A-Za-z0-9_]/.test(program[j]!)) j++;
			const word = program.slice(i, j);
			if (word === "system") {
				let k = j;
				while (k < n && /\s/.test(program[k]!)) k++;
				if (program[k] === "(") {
					i = k + 1;
					skipSpaces();
					const arg = program[i] === '"' ? parseString() : undefined;
					if (arg === undefined) {
						result.dynamic = true;
						lastSignificant = "operand";
						lastString = undefined;
						continue;
					}
					skipSpaces();
					if (program[i] !== ")") result.dynamic = true;
					else i++;
					if (arg.length > 0) result.payloads.push(arg);
					lastSignificant = "operand";
					lastString = undefined;
					continue;
				}
			}
			i = j;
			lastSignificant = "operand";
			lastString = undefined;
			continue;
		}
		if (ch === "|") {
			if (program[i + 1] === "|") {
				i += 2;
				lastSignificant = "|";
				lastString = undefined;
				continue;
			}
			if (program[i + 1] === "&") {
				result.dynamic = true;
				i += 2;
				lastSignificant = "|";
				lastString = undefined;
				continue;
			}
			const previousString = lastString;
			const previousIsCommandString =
				previousString !== undefined && /^\s*$/.test(program.slice(previousString.end, i));
			i++;
			skipSpaces();
			let k = i;
			let nextWord = "";
			while (k < n && /[A-Za-z0-9_]/.test(program[k]!)) {
				nextWord += program[k]!;
				k++;
			}
			if (nextWord === "getline") {
				if (previousIsCommandString && previousString) result.payloads.push(previousString.value);
				else result.dynamic = true;
				i = k;
				lastSignificant = "operand";
				lastString = undefined;
				continue;
			}
			if (program[i] === '"') {
				const command = parseString();
				if (command === undefined) {
					result.dynamic = true;
					lastSignificant = "operand";
					lastString = undefined;
					continue;
				}
				let q = i;
				while (q < n && /\s/.test(program[q]!)) q++;
				if (program[q] === '"') result.dynamic = true;
				if (command.length > 0) {
					result.payloads.push(command);
					const firstWord = command.trim().split(/\s+/, 1)[0] ?? "";
					// `print … | "sh"` feeds the printed text to a shell's stdin, so the executed command is not visible here.
					if (isPosixShellExecutable(firstWord) || isPwshExecutable(firstWord)) result.dynamic = true;
				}
				lastSignificant = "operand";
				lastString = undefined;
				continue;
			}
			result.dynamic = true;
			lastSignificant = "operand";
			lastString = undefined;
			continue;
		}
		if (/\s/.test(ch)) {
			i++;
			continue;
		}
		lastSignificant = ch;
		lastString = undefined;
		i++;
	}
	return result;
}

/**
 * Shared entry point for guards inspecting scriptable text tools. Returns `undefined` when `cmd` is neither sed nor awk;
 * otherwise the analysis lists executable payloads and fails closed (`dynamic`) for unreadable or variable-driven scripts.
 */
export function analyzeDynamicScriptCommand(cmd: string, rest: readonly string[]): ScriptExecutionAnalysis | undefined {
	const base = commandBasename(cmd, { stripExe: true });
	if (SED_COMMAND_NAMES.has(base)) return analyzeSedCommand(rest);
	if (AWK_COMMAND_NAMES.has(base)) return analyzeAwkCommand(rest);
	return undefined;
}

