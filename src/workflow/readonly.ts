import { randomUUID } from "node:crypto";
import {
	accessSync,
	constants,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
} from "node:fs";
import { rm as rmAsync } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, resolve, sep } from "node:path";
import { execFileSync } from "node:child_process";
import {
	ARRAY_SUBSCRIPT_BUILTINS,
	scanReadOnlyShell,
	tokenizeReadOnlySegment,
} from "./shell-program.ts";

export { tokenizeReadOnlySegment };

/**
 * Whether a bash command may be let through during the draft phase (before the plan is confirmed).
 *
 * Rule: **read-only commands pass, writing commands are blocked.**
 *
 * Why the distinction exists: the first thing boss does on a new task is research (`git log`, `rg`, `pnpm typecheck`,
 * checking whether tests broke), and all of that goes through bash. Blocking bash wholesale would also block research,
 * while the prompt says "research first" - the wording and the code would contradict each other.
 *
 * The decision is deliberately conservative: a false block is acceptable (the model can switch to a read-only route), letting through any command that could change the repo is not.
 * How it works:
 * - first split on `&&`, `||`, `&`, `;`, `|` and newlines, and **every** segment must be read-only;
 * - a segment containing a redirect (`>` `>>`), backticks or `$(...)` is never let through (it would write files or execute unknown things);
 * - for `git` only read-only subcommands pass; `git commit/push/checkout/add/...` are all blocked;
 * - for `pnpm`/`npm`/`yarn` only `test`/`unit`/`typecheck`/`lint`/`check` and the read-only verification scripts under
 * `scripts/` pass; `install`/`add`/`publish` are blocked;
 * - everything else goes by the `READ_ONLY_COMMANDS` allowlist, with the blocklist (`WRITE_COMMANDS`) taking precedence.
 */
const READ_ONLY_COMMANDS = new Set([
 // uniq [INPUT [OUTPUT]] can write its second positional argument, so the downgraded allowlist does not let it through.
 // man is not let through either: `-P`/`--pager` and `-H` hand content to an external command or the browser,
 // so the command name alone does not reveal what the arguments will do (R-08).
	"cat", "head", "tail", "less", "more", "wc", "sort", "cut", "tr", "diff", "comm",
	"ls", "pwd", "tree", "file", "stat", "du", "df", "realpath", "basename", "dirname",
	"grep", "rg", "ag", "fd", "find", "which", "whereis", "type",
	"git",
	"echo", "printf", "date", "whoami", "uname", "printenv",
	"pnpm", "npm", "yarn", "tsc", "jq", "yq",
	"cargo", "go", "pytest", "ruff", "mypy", "vitest", "biome",
]);

/* Blocked as soon as it appears (writes files, changes the repo, runs network installs). */
const WRITE_COMMANDS = new Set([
	"rm", "rmdir", "mv", "cp", "dd", "mkdir", "touch", "chmod", "chown", "ln", "tee",
	"truncate", "shred", "install", "patch", "perl", "python", "python3",
	"sh", "bash", "zsh", "fish", "source", "eval", "exec",
	"curl", "wget", "ssh", "scp", "rsync", "docker", "kubectl",
]);

/* Read-only `git` subcommands; anything not in this table is blocked (`commit`/`push`/`checkout`/`add`/`reset`/`stash`...). */
const GIT_READ_ONLY = new Set([
	"log", "status", "diff", "show", "rev-parse", "rev-list", "ls-files", "ls-tree",
	"blame", "describe", "shortlog", "cat-file", "name-rev", "for-each-ref",
	"count-objects", "grep", "worktree", "remote", "config", "tag", "branch",
]);

/* Read-only forms of `git tag` / `git branch` / `git remote` (the trailing arguments decide their fate). */
const GIT_TAG_READ_ONLY = /^(--list|-l|-n\d*|--contains|--no-contains|--points-at|--sort|--format|--merged|--no-merged|=)/;
const GIT_BRANCH_READ_ONLY = /^(--list|-l|-a|-r|-v|-vv|--contains|--merged|--no-merged|--show-current|--format|--sort|=)/;

/* Read-only secondary actions inside `git` (`git worktree list` is read-only, `git worktree add` is not). */
const GIT_READ_ONLY_SUBCOMMANDS = new Set([
	"list", "show", "log", "status", "diff", "get", "describe", "ls", "cat-file", "rev-parse",
]);

/* Read-only scripts and subcommands of `pnpm`/`npm`/`yarn`/`bun`. */
const PACKAGE_READ_ONLY = new Set([
	"test", "unit", "typecheck", "lint", "check", "check:docs", "probe", "e2e", "list", "ls",
	"outdated", "why", "view", "info", "--version",
]);

/* Package-manager script prefixes treated as read-only (`pnpm run check:docs` and the like). */
const PACKAGE_SCRIPT_PREFIX = /^(check|test|unit|lint|typecheck|probe|e2e)([:.].*)?$/;

/* Dangerous flags on read-only package-manager subcommands that trigger file writes, snapshot changes or install side effects. */
const PACKAGE_WRITE_FLAGS = /^--(?:fix|fix-type|write|update|update-snapshots|updatesnapshot|autofix|apply|save|save-dev|save-optional|global|unsafe)(?:=|$)/i;
/* Package-script flags whose names start with these stems write report/coverage/cache files, rewrite files in place (`biome lint --suppress`) or load/execute arbitrary code/config/modules (`--execArgv`, `--diff`, `--setupFiles`, `--globalSetup`). */
const PACKAGE_EXEC_OR_WRITE_FLAGS =
	/^--(?:report|config|output|coverage|cache|suppress)|^--(?:exec-?argv|diff|setup-?files|global-?setup|merge-reports|standalone)(?:=|$)/i;

/*
 * Value-checked package-script options: these are safe only in their known non-writing forms.
 * A reporter path executes arbitrary code and a file reporter pairs with `--outputFile`; any `--configLoader` but `native` bundles/executes the config.
 */
const PACKAGE_SAFE_OPTION_VALUES = new Map<string, readonly string[]>([
	["--reporter", ["verbose"]],
	["--reporters", ["verbose"]],
	["--configloader", ["native"]],
]);

/* `tsc` switches that emit output, write a build-info file or a trace, or enter build/watch/init mode: a bare `--noEmit` says nothing about them. */
const TSC_WRITE_OPTIONS = /^-{1,2}(?:outdir|outfile|out|declarationdir|tsbuildinfofile|composite|emitdeclarationonly|generatetrace|generatetracedirectory|build|b|watch|w|init)(?:=|$)/i;
/* TypeScript 5.9 accepts an explicit boolean value (`--noEmit false`), which silently re-enables emission. */
const TSC_BOOLEAN_VALUE = /^(?:true|false|0|1|yes|no|on|off|t|f)$/i;
const TSC_FALSE_VALUE = /^(?:false|0|no|off|f)$/i;
const PACKAGE_WRITE_SHORT_CHARS = ["w", "u", "D", "S", "g"] as const;

/* Pure read-only global flags allowed before a `git` subcommand (strictly rejects `-c`/`--config-env`/`--exec-path` and other options that execute or change config). */
const GIT_SAFE_GLOBAL_BOOL_FLAGS = new Set([
	"-P", "--no-pager", "-p", "--paginate", "--bare",
	"--no-replace-objects", "--literal-pathspecs", "--glob-pathspecs",
	"--noglob-pathspecs", "--icase-pathspecs", "--no-optional-locks",
]);
const GIT_SAFE_GLOBAL_VALUE_FLAGS = new Set(["-C", "--git-dir", "--work-tree"]);

/* Read-only filtering/locating flags allowed before a `pnpm`/`npm`/`yarn`/`bun` subcommand. */
const PKG_SAFE_GLOBAL_BOOL_FLAGS = new Set([
	"-s", "--silent", "--if-present", "--no-color", "-r", "--recursive",
	"--parallel", "--stream", "--workspace-root", "--offline",
	"--config.verifyDepsBeforeRun=false",
]);
const PKG_SAFE_GLOBAL_VALUE_FLAGS = new Set(["-F", "--filter", "-C", "--dir", "--prefix", "--cwd", "--workspace"]);

/*
 * Package-manager options that change the directory (or select workspace packages by path) a script runs from.
 * A read-only task may write `.pi/ordon/tmp/**` (and the guard's write allowlist has no other writable place), so
 * `pnpm -C .pi/ordon/tmp/pwn run check` would execute a planted `package.json` script in the degraded allowlist mode.
 * Directory values must therefore stay inside the read-only project tree and outside every writable scratch area.
 */
const PKG_DIRECTORY_VALUE_FLAGS = new Set(["-c", "--dir", "--prefix", "--cwd"]);
const PKG_SELECTOR_VALUE_FLAGS = new Set(["-f", "--filter", "--workspace"]);
const PKG_ORDON_TMP_PATH = /(?:^|\/)\.(?:pi\/)?ordon\/(?:tmp|teams\/[^/]+\/tmp)(?:\/|$)/;
const PKG_SYSTEM_TMP_PATH = /^(?:\/tmp|\/var\/tmp|\/private\/tmp|\/private\/var\/tmp)(?:\/|$)/;

/* Nearest git project root for `cwd` (falling back to `cwd` itself), with symlinks resolved. */
function projectTreeRoot(cwd: string): string {
	let cursor = canonicalPath(cwd);
	for (let depth = 0; depth < 64; depth += 1) {
		try {
			statSync(join(cursor, ".git"));
			return cursor;
		} catch {
			const parent = dirname(cursor);
			if (parent === cursor) return canonicalPath(cwd);
			cursor = parent;
		}
	}
	return canonicalPath(cwd);
}

/* Whether a package-manager option value (a directory or a path-like filter selector) is safe to run a script from. */
function isSafePackageManagerOptionValue(flag: string, value: string, cwd?: string): boolean {
	const name = flag.toLowerCase();
	const isDirectoryFlag = PKG_DIRECTORY_VALUE_FLAGS.has(name);
	if (!isDirectoryFlag && !PKG_SELECTOR_VALUE_FLAGS.has(name)) return false;
	const raw = value.trim();
	if (!raw) return false;
	let candidate = raw;
	if (!isDirectoryFlag) {
		// Unwrap pnpm directory filter syntax (`{<dir>}`, `...{<dir>}`, `{<dir>}...`, `!{<dir>}`, `{<dir>}[ref]`).
		const braceMatch = /^!?\.{0,3}\^?\{([^}]*)\}(?:\[[^\]]*\])?(?:\^?\.{0,3})?$/.exec(raw);
		if (braceMatch) {
			candidate = (braceMatch[1] ?? "").trim();
			if (!candidate) return false;
		} else if (raw.includes("{") || raw.includes("}")) {
			return false;
		} else {
			// A bare package/workspace name (e.g. `--filter @scope/pkg`) selects an existing workspace package and cannot
			// point at planted scratch; anything that spells a path goes through the same containment check.
			const pathLike = /^[.~/]/.test(raw) || raw.includes("$") || (raw.includes("/") && !raw.startsWith("@"));
			if (!pathLike) return true;
		}
	}
	// Shell expansions (`~`, `$TMPDIR`, `${...}`) cannot be proven project-local.
	if (candidate.startsWith("~") || candidate.includes("$")) return false;
	// Fold `.` segments and duplicate slashes first so normalized spellings cannot dodge the scratch-path checks.
	const normalized = posix.normalize(candidate.replace(/\\/g, "/"));
	if (PKG_ORDON_TMP_PATH.test(normalized)) return false;
	if (!cwd) {
		// Without a cwd to resolve against: absolute values must not be system scratch, relative values must not climb.
		if (isAbsolute(normalized)) return !PKG_SYSTEM_TMP_PATH.test(normalized);
		return !normalized.split("/").includes("..");
	}
	const root = projectTreeRoot(cwd);
	const resolved = canonicalPath(isAbsolute(normalized) ? normalized : resolve(cwd, normalized));
	if (resolved !== root && !resolved.startsWith(`${root}/`)) return false;
	const rel = resolved === root ? "" : resolved.slice(root.length + 1);
	return !PKG_ORDON_TMP_PATH.test(rel) && !PKG_ORDON_TMP_PATH.test(resolved);
}

/*
 * Whether a test/typecheck positional path argument stays outside writable scratch areas (`.pi/ordon/tmp`,
 * `/tmp`, `~`, `$...`, or paths escaping the project tree). Prevents degraded read-only test runners
 * (`vitest`, `pnpm unit`, `pytest`, `mypy`, `go test`) from executing scripts planted in `.pi/ordon/tmp/`.
 */
function isSafeReadOnlyTestPathArg(raw: string, cwd?: string): boolean {
	const trimmed = raw.trim();
	if (!trimmed) return true;
	if (trimmed.startsWith("~") || trimmed.includes("$")) return false;
	const normalized = posix.normalize(trimmed.replace(/\\/g, "/"));
	if (PKG_ORDON_TMP_PATH.test(normalized) || PKG_SYSTEM_TMP_PATH.test(normalized)) return false;
	if (!cwd) {
		return !normalized.split("/").includes("..");
	}
	const root = projectTreeRoot(cwd);
	const resolved = canonicalPath(isAbsolute(normalized) ? normalized : resolve(cwd, normalized));
	if (resolved !== root && !resolved.startsWith(`${root}/`)) return false;
	const rel = resolved === root ? "" : resolved.slice(root.length + 1);
	return !PKG_ORDON_TMP_PATH.test(rel) && !PKG_ORDON_TMP_PATH.test(resolved);
}

/* Read-only action flags allowed for `git config` (they must appear before `--` and must not mix in write/delete flags). */
const GIT_CONFIG_READ_ACTIONS = new Set(["--get", "--get-all", "--get-regexp", "--get-urlmatch", "--list", "-l"]);
const GIT_CONFIG_WRITE_FLAGS = /^--(?:add|unset|unset-all|replace-all|rename-section|remove-section|edit|fixed-value)(?:=|$)/;
const GIT_CONFIG_SAFE_LIST_FLAGS = new Set([
	"-l", "--list", "--show-origin", "--show-scope", "--null", "-z",
	"--includes", "--no-includes", "--global", "--local", "--system", "--worktree", "--name-only",
]);

/* Detects whether a single short option or a cluster of attached short options contains a given letter (e.g. `sort -uo out.txt` contains `o`). */
function hasShortFlag(token: string, flagChar: string): boolean {
	return token.startsWith("-") && !token.startsWith("--") && token.length >= 2 && token.slice(1).includes(flagChar);
}

/* `less`/`more` `+command` startup arguments can execute shell escapes (`+!cmd`, `+|cmd`) or save files (`+s file`); only plain line numbers and `+G` are safe before `--`. */
function lessMoreUsesUnsafePlusArgument(args: readonly string[]): boolean {
	let endOpts = false;
	for (const arg of args) {
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (endOpts) continue;
		if (arg.startsWith("+") && !/^\+(?:[0-9]+|G)$/.test(arg)) return true;
	}
	return false;
}

/* `printf -v 'a[$(...)]'` evaluates array subscripts as arithmetic, so every short-option spelling of `-v` before `--` is refused. */
function printfUsesVarOption(args: readonly string[]): boolean {
	for (const arg of args) {
		if (arg === "--") break;
		if (arg.startsWith("--") || arg === "-") continue;
		if (hasShortFlag(arg, "v")) return true;
	}
	return false;
}

function builtinUsesDangerousArraySubscript(cmd: string, args: readonly string[]): boolean {
	if (cmd === "printf") return printfUsesVarOption(args);
	if (!ARRAY_SUBSCRIPT_BUILTINS.has(cmd)) return false;
	return args.some((arg) => arg.includes("[") && /[\$`]/.test(arg));
}

/* The canonical `sort` long options that write files or run programs. */
const SORT_WRITE_OPTIONS = ["--output", "--compress-program", "--temporary-directory"];

/* The `git` options that run an external command or re-enable external diff/textconv, and `file`'s option that writes a `*.mgc` file. */
const GIT_EXEC_LONG_OPTIONS = ["--open-files-in-pager", "--ext-diff", "--textconv", "--output"];
const FILE_COMPILE_OPTIONS = ["--compile"];
/* `yq` options that rewrite files in place or split the result into multiple files. */
const YQ_WRITE_OPTIONS = ["--inplace", "--in-place", "--split-exp"];

/* `date` long/short options that set the system clock (`-s`, `--set`). */
const DATE_SET_LONG_OPTIONS = ["--set"];
/* Short `date` options that consume the rest of the token as an argument (`-d`, `-f`, `-r`, and the optional `-Iseconds` form), ending a short-cluster scan. */
const DATE_ARG_SHORT_FLAGS = new Set(["d", "f", "r", "I"]);

/* Whether a `date` argument sets the clock: `--set` (any unique prefix) or a short option cluster containing `s` before an argument-taking flag. */
function isDateSetArgument(token: string): boolean {
	if (isLongOptionSpelling(token, DATE_SET_LONG_OPTIONS)) return true;
	if (!token.startsWith("-") || token.startsWith("--") || token.length < 2) return false;
	for (const ch of token.slice(1)) {
		if (ch === "s") return true;
		if (DATE_ARG_SHORT_FLAGS.has(ch)) return false;
	}
	return false;
}

/* `date` long options that consume a separate value, with GNU unique-prefix minimums (`--d` is ambiguous with `--debug`; `--re` with `--resolution`). */
const DATE_VALUE_LONG_OPTIONS: readonly (readonly [string, number])[] = [
	["--date", 4],
	["--file", 3],
	["--reference", 5],
	["--rfc-3339", 7],
];

function isDateValueLongOption(token: string): boolean {
	const name = token.split("=")[0] ?? token;
	return DATE_VALUE_LONG_OPTIONS.some(
		([canonical, minPrefixLength]) => name.length >= minPrefixLength && canonical.startsWith(name),
	);
}

/* Whether a `date` invocation can set the clock: `-s`/`--set`, or any non-format positional date operand (`date MMDDhhmm[[CC]YY][.ss]`). */
function hasDateWriteArgument(args: readonly string[]): boolean {
	for (let i = 0; i < args.length; i++) {
		const token = args[i]!;
		if (isDateSetArgument(token)) return true;
		if (token.startsWith("-") && token !== "-") {
			if (token.startsWith("--")) {
				if (!token.includes("=") && isDateValueLongOption(token)) i += 1;
				continue;
			}
			const body = token.slice(1);
			for (let pos = 0; pos < body.length; pos++) {
				const ch = body[pos]!;
				if (ch === "d" || ch === "f" || ch === "r") {
					if (pos === body.length - 1) i += 1;
					break;
				}
				if (ch === "I") break;
			}
			continue;
		}
		if (!token.startsWith("+")) return true;
	}
	return false;
}

/* getopt_long accepts any unique prefix of a long option (`--o` for `--output`, `--com` for `--compress-program` …), with or without an `=value`,
 * so a spelling test must go through a prefix set instead of comparing the full name. `--` alone or a token shorter than `--x` is not a long option. */
function isLongOptionSpelling(token: string, names: readonly string[]): boolean {
	const option = token.split("=")[0] ?? token;
	return option.startsWith("--") && option.length >= 3 && names.some((name) => name.startsWith(option));
}

/* Whether `args[i]` is a `--noEmit` switch carrying an explicit boolean value (`--noEmit=false` / `--noEmit false`): that sets the value instead of just asserting it. */
function isNoEmitWithValue(args: readonly string[], i: number): boolean {
	const arg = args[i]!;
	if (arg.toLowerCase().split("=")[0] !== "--noemit") return false;
	if (arg.includes("=")) return true;
	const next = args[i + 1];
	return next !== undefined && !next.startsWith("-") && TSC_BOOLEAN_VALUE.test(next);
}

type TscIncrementalOption = { kind: "none" } | { kind: "false"; consumedNext: boolean } | { kind: "write" };

function parseTscIncrementalOption(args: readonly string[], index: number): TscIncrementalOption {
	const arg = args[index]!;
	const eq = arg.indexOf("=");
	const name = (eq >= 0 ? arg.slice(0, eq) : arg).toLowerCase();
	if (name !== "--incremental" && name !== "-incremental") return { kind: "none" };
	if (eq >= 0) {
		const value = arg.slice(eq + 1).toLowerCase();
		return { kind: TSC_FALSE_VALUE.test(value) ? "false" : "write", consumedNext: false };
	}
	const next = args[index + 1];
	if (next !== undefined && TSC_BOOLEAN_VALUE.test(next)) {
		return { kind: TSC_FALSE_VALUE.test(next) ? "false" : "write", consumedNext: true };
	}
	return { kind: "write" };
}

type TscArgsAnalysis = {
	bypass: boolean;
	incrementalFalse: boolean;
	projectPath?: string;
	malformedProject: boolean;
};

function analyzeTscArgs(args: readonly string[]): TscArgsAnalysis {
	let bypass = false;
	let incrementalFalse = false;
	let projectPath: string | undefined;
	let malformedProject = false;
	let projectSeen = false;
	const setProject = (value: string | undefined): void => {
		if (projectSeen || !value) {
			malformedProject = true;
			return;
		}
		projectSeen = true;
		projectPath = value;
	};
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		const lower = arg.toLowerCase();
		const incremental = parseTscIncrementalOption(args, i);
		if (incremental.kind === "write") {
			bypass = true;
			continue;
		}
		if (incremental.kind === "false") {
			incrementalFalse = true;
			if (incremental.consumedNext) i++;
			continue;
		}
		if (TSC_WRITE_OPTIONS.test(arg)) bypass = true;
		if (isNoEmitWithValue(args, i)) bypass = true;
		if (lower === "-p" || lower === "--project") {
			const next = args[i + 1];
			if (next === undefined || next.startsWith("-")) {
				malformedProject = true;
			} else {
				setProject(next);
				i++;
			}
			continue;
		}
		if (lower.startsWith("--project=")) {
			setProject(arg.slice(arg.indexOf("=") + 1));
			continue;
		}
		if (lower.startsWith("-p=") || (lower.startsWith("-p") && !lower.startsWith("--"))) {
			setProject(lower.startsWith("-p=") ? arg.slice(3) : arg.slice(2));
			continue;
		}
		if (lower.startsWith("--proj")) malformedProject = true;
	}
	return { bypass, incrementalFalse, projectPath, malformedProject };
}

/*
 * Whether an argument list forwarded to `tsc` carries an emission/bypass switch: an emit/build/trace switch, or an explicit `--noEmit` value.
 * The read-only package-script tier needs this too, because a script such as `typecheck` (`tsc --noEmit && …`) forwards its arguments to `tsc`.
 */
function hasTscEmitBypass(args: readonly string[], allowIncrementalFalse = false): boolean {
	const analysis = analyzeTscArgs(args);
	return analysis.bypass || (!allowIncrementalFalse && analysis.incrementalFalse);
}

type TsconfigFlagState = { incremental?: boolean; composite?: boolean };

function resolveTsconfigFile(candidate: string): string | undefined {
	try {
		const stat = statSync(candidate);
		if (stat.isFile()) return candidate;
		if (stat.isDirectory()) {
			const nested = join(candidate, "tsconfig.json");
			try {
				return statSync(nested).isFile() ? nested : undefined;
			} catch {
				return undefined;
			}
		}
	} catch {
		// Fall through to the implicit `.json` suffix lookup.
	}
	if (!candidate.toLowerCase().endsWith(".json")) {
		const withJson = `${candidate}.json`;
		try {
			return statSync(withJson).isFile() ? withJson : undefined;
		} catch {
			return undefined;
		}
	}
	return undefined;
}

function resolveTsconfigReference(configPath: string, spec: string): string | undefined {
	if (!isAbsolute(spec) && !spec.startsWith(".")) return undefined;
	return resolveTsconfigFile(resolve(dirname(configPath), spec));
}

function loadTsconfigFlags(configPath: string, seen: Set<string>): TsconfigFlagState | undefined {
	const resolved = resolve(configPath);
	if (seen.has(resolved)) return undefined;
	seen.add(resolved);
	try {
		let raw: string;
		try {
			raw = readFileSync(resolved, "utf8");
		} catch {
			return undefined;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			return undefined;
		}
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
		const config = parsed as Record<string, unknown>;
		let merged: TsconfigFlagState = {};
		const extendsValue = config.extends;
		if (typeof extendsValue === "string") {
			const basePath = resolveTsconfigReference(resolved, extendsValue);
			if (!basePath) return undefined;
			const base = loadTsconfigFlags(basePath, seen);
			if (!base) return undefined;
			merged = { ...base };
		} else if (Array.isArray(extendsValue)) {
			for (const entry of extendsValue) {
				if (typeof entry !== "string") return undefined;
				const basePath = resolveTsconfigReference(resolved, entry);
				if (!basePath) return undefined;
				const base = loadTsconfigFlags(basePath, seen);
				if (!base) return undefined;
				merged = { ...merged, ...base };
			}
		} else if (extendsValue !== undefined) {
			return undefined;
		}
		const options = config.compilerOptions;
		if (options !== undefined) {
			if (typeof options !== "object" || options === null || Array.isArray(options)) return undefined;
			const compilerOptions = options as Record<string, unknown>;
			if (Object.prototype.hasOwnProperty.call(compilerOptions, "incremental")) {
				if (typeof compilerOptions.incremental !== "boolean") return undefined;
				merged.incremental = compilerOptions.incremental;
			}
			if (Object.prototype.hasOwnProperty.call(compilerOptions, "composite")) {
				if (typeof compilerOptions.composite !== "boolean") return undefined;
				merged.composite = compilerOptions.composite;
			}
		}
		return merged;
	} finally {
		seen.delete(resolved);
	}
}

function resolveTscProjectFile(cwd: string, projectPath: string | undefined): string | undefined {
	const candidate = projectPath === undefined ? join(cwd, "tsconfig.json") : resolve(cwd, projectPath);
	return resolveTsconfigFile(candidate);
}

/* Whether a `tsc` invocation is a pure `--noEmit` check: the flag must be bare (no explicit boolean value) and no emit/build/trace switch may appear. */
function isTscNoEmitCheck(args: readonly string[], cwd?: string): boolean {
	const analysis = analyzeTscArgs(args);
	if (analysis.bypass || analysis.malformedProject) return false;
	if (!args.some((arg) => arg.toLowerCase() === "--noemit")) return false;
	const effectiveCwd = cwd?.trim() ? resolve(cwd) : process.cwd();
	const configPath = resolveTscProjectFile(effectiveCwd, analysis.projectPath);
	if (!configPath) return false;
	const flags = loadTsconfigFlags(configPath, new Set());
	if (!flags) return false;
	if (flags.composite === true) return false;
	if (!analysis.incrementalFalse && flags.incremental === true) return false;
	return true;
}

const CARGO_READ_ONLY_SUBCOMMANDS = new Set(["test", "check", "clippy"]);
const CARGO_SAFE_GLOBAL_BOOL_FLAGS = new Set(["-q", "--quiet", "-v", "-vv", "--verbose", "--offline", "--frozen", "--locked"]);
const CARGO_UNSAFE_FLAGS = /^--(?:fix|allow-dirty|allow-staged|allow-no-vcs|config|target-dir|out-dir|artifact-dir|output)(?:=|$)/i;
const CARGO_CLIPPY_LINT_VALUE_FLAGS = new Set(["-W", "-A", "-D", "-F", "--warn", "--allow", "--deny", "--forbid", "--cap-lints", "--force-warn"]);
const CARGO_CLIPPY_SAFE_BOOL_FLAGS = new Set(["--no-deps", "--help", "-h", "-V", "--version"]);
const CARGO_CLIPPY_SAFE_VALUE_FLAGS = new Set(["--color", "--error-format", "--json"]);
const CARGO_TEST_POST_DD_UNSAFE_FLAGS = /^(?:-Z|-o|--logfile|--out-dir|--output)(?:=|$)/i;

function isSafeClippyLintName(val: string | undefined): boolean {
	return Boolean(val && /^[a-z0-9_:-]+$/i.test(val));
}

function isReadOnlyCargoPostDoubleDash(sub: string, tail: readonly string[]): boolean {
	if (tail.length === 0) return true;
	if (sub === "clippy") {
		for (let i = 0; i < tail.length; i += 1) {
			const w = tail[i]!;
			if (w.startsWith("@")) return false;
			if (CARGO_CLIPPY_SAFE_BOOL_FLAGS.has(w)) continue;
			if (CARGO_CLIPPY_LINT_VALUE_FLAGS.has(w)) {
				if (!isSafeClippyLintName(tail[i + 1])) return false;
				i += 1;
				continue;
			}
			const attachedShort = /^-[WADF](.+)$/.exec(w);
			if (attachedShort) {
				if (!isSafeClippyLintName(attachedShort[1])) return false;
				continue;
			}
			const eq = w.indexOf("=");
			if (eq > 0) {
				const name = w.slice(0, eq);
				const val = w.slice(eq + 1);
				if (CARGO_CLIPPY_LINT_VALUE_FLAGS.has(name)) {
					if (!isSafeClippyLintName(val)) return false;
					continue;
				}
				if (CARGO_CLIPPY_SAFE_VALUE_FLAGS.has(name) && val && !val.startsWith("-")) continue;
				return false;
			}
			if (CARGO_CLIPPY_SAFE_VALUE_FLAGS.has(w)) {
				if (!tail[i + 1] || tail[i + 1]!.startsWith("-")) return false;
				i += 1;
				continue;
			}
			// Any other rustc / clippy-driver flag (`-o`, `--out-dir`, `--emit`, `-L`, `-Z`, `-C`, ...) is refused.
			return false;
		}
		return true;
	}
	if (sub === "test") {
		for (let i = 0; i < tail.length; i += 1) {
			const w = tail[i]!;
			if (w.startsWith("@")) return false;
			if (CARGO_TEST_POST_DD_UNSAFE_FLAGS.test(w)) return false;
			if (w.startsWith("-Z") || (w.startsWith("-o") && !w.startsWith("--") && w.length > 2)) return false;
		}
		return true;
	}
	// `cargo check` does not need post-`--` rustc arguments in read-only mode.
	return false;
}

function isReadOnlyCargoArgs(args: readonly string[], cwd?: string): boolean {
	let idx = 0;
	while (idx < args.length && args[idx]!.startsWith("-")) {
		const w = args[idx]!;
		if (CARGO_SAFE_GLOBAL_BOOL_FLAGS.has(w)) {
			idx += 1;
			continue;
		}
		if (w === "--color") {
			if (idx + 1 >= args.length) return false;
			idx += 2;
			continue;
		}
		if (w.startsWith("--color=")) {
			idx += 1;
			continue;
		}
		return false;
	}
	const sub = (args[idx] ?? "").toLowerCase();
	if (!CARGO_READ_ONLY_SUBCOMMANDS.has(sub)) return false;
	const rest = args.slice(idx + 1);
	for (let i = 0; i < rest.length; i += 1) {
		const w = rest[i]!;
		if (w === "--") {
			return isReadOnlyCargoPostDoubleDash(sub, rest.slice(i + 1));
		}
		if (CARGO_UNSAFE_FLAGS.test(w)) return false;
		if (w === "-Z" || w.startsWith("-Z") || w === "-C" || w.startsWith("-C")) return false;
		if (w === "--manifest-path" || w.startsWith("--manifest-path=")) {
			const val = w.includes("=") ? w.slice(w.indexOf("=") + 1) : rest[i + 1];
			if (!val || !isSafePackageManagerOptionValue("--dir", dirname(val), cwd)) return false;
			if (!w.includes("=")) i += 1;
		}
	}
	return true;
}

const GO_READ_ONLY_SUBCOMMANDS = new Set(["test", "vet"]);
const GO_UNSAFE_FLAGS =
	/^-{1,2}(?:exec|toolexec|vettool|c|o|gocoverdir|fuzz|fuzztime|fuzzminimizetime|fuzzcachedir|coverprofile|cpuprofile|memprofile|blockprofile|mutexprofile|trace|outputdir|overlay|modfile|C|test\.(?:coverprofile|cpuprofile|memprofile|blockprofile|mutexprofile|trace|outputdir|fuzz|fuzztime|fuzzminimizetime|fuzzcachedir))(?:=|$)/;

function isReadOnlyGoArgs(args: readonly string[], cwd?: string): boolean {
	const sub = (args[0] ?? "").toLowerCase();
	if (!GO_READ_ONLY_SUBCOMMANDS.has(sub)) return false;
	let afterDoubleDash = false;
	for (let i = 1; i < args.length; i += 1) {
		const w = args[i]!;
		if (!afterDoubleDash && w === "--") {
			afterDoubleDash = true;
			continue;
		}
		if (GO_UNSAFE_FLAGS.test(w)) return false;
		if (!afterDoubleDash) {
			if (w === "-mod" || w === "--mod") {
				const val = (args[i + 1] ?? "").toLowerCase();
				if (val !== "readonly" && val !== "vendor") return false;
				i += 1;
				continue;
			}
			if (/^-{1,2}mod=(.+)$/i.test(w)) {
				const val = w.slice(w.indexOf("=") + 1).toLowerCase();
				if (val !== "readonly" && val !== "vendor") return false;
				continue;
			}
			if (w === "-run" || w === "--run" || w === "-skip" || w === "--skip" || w === "-bench" || w === "--bench" || w === "-tags" || w === "--tags" || w === "-timeout" || w === "--timeout" || w === "-count" || w === "--count" || w === "-parallel" || w === "--parallel") {
				i += 1;
				continue;
			}
		}
		if (!w.startsWith("-") && !isSafeReadOnlyTestPathArg(w, cwd)) return false;
	}
	return true;
}

const PYTEST_UNSAFE_LONG_FLAGS =
	/^--(?:config-file|rootdir|override-ini|basetemp|cache-clear|junitxml|junit-xml|result-log|log-file|cov|cov-report|cov-config|html|self-contained-html|output|report|snapshot-update|update-snapshots|force-regen|regen-all|plugins?)(?:=|$)/i;

function isReadOnlyPytestArgs(args: readonly string[], cwd?: string): boolean {
	let afterDoubleDash = false;
	for (let i = 0; i < args.length; i += 1) {
		const w = args[i]!;
		if (w.startsWith("@")) return false;
		if (!afterDoubleDash && w === "--") {
			afterDoubleDash = true;
			continue;
		}
		if (!afterDoubleDash) {
			if (PYTEST_UNSAFE_LONG_FLAGS.test(w)) return false;
			if (hasShortFlag(w, "c") || hasShortFlag(w, "o") || hasShortFlag(w, "p")) return false;
			if (w === "-k" || w === "-m") {
				i += 1;
				continue;
			}
			if (w.startsWith("-")) continue;
		}
		const filePart = w.split("::")[0] ?? w;
		if (filePart && !isSafeReadOnlyTestPathArg(filePart, cwd)) return false;
	}
	return true;
}

const RUFF_UNSAFE_LONG_FLAGS =
	/^--(?:fix|fix-only|unsafe-fixes|add-noqa|watch|config|output-file|cache-dir|show-fixes)(?:=|$)/i;

function isReadOnlyRuffArgs(args: readonly string[]): boolean {
	const sub = (args[0] ?? "").toLowerCase();
	if (sub !== "check" && sub !== "format") return false;
	let sawCheckOrDiff = false;
	for (let i = 1; i < args.length; i += 1) {
		const w = args[i]!;
		if (w === "--") break;
		if (w === "--check" || w === "--diff") {
			sawCheckOrDiff = true;
			continue;
		}
		if (RUFF_UNSAFE_LONG_FLAGS.test(w)) return false;
		if (hasShortFlag(w, "w") || hasShortFlag(w, "c") || hasShortFlag(w, "o")) return false;
	}
	return sub === "check" || sawCheckOrDiff;
}

const MYPY_UNSAFE_LONG_FLAGS =
	/^--(?:command|config-file|shadow-file|custom-typeshed-dir|cache-dir|sqlite-cache|install-types|junit-xml|junit-format|output|.*-report)(?:=|$)/i;

function isReadOnlyMypyArgs(args: readonly string[], cwd?: string): boolean {
	let afterDoubleDash = false;
	for (let i = 0; i < args.length; i += 1) {
		const w = args[i]!;
		// `mypy @flags.txt` expands response files containing arbitrary `--config-file` / plugin flags before `--`.
		if (w.startsWith("@")) return false;
		if (!afterDoubleDash && w === "--") {
			afterDoubleDash = true;
			continue;
		}
		if (!afterDoubleDash) {
			if (MYPY_UNSAFE_LONG_FLAGS.test(w)) return false;
			if (hasShortFlag(w, "c")) return false;
			if (w === "-m" || w === "--module" || w === "-p" || w === "--package") {
				i += 1;
				continue;
			}
			if (w.startsWith("-")) continue;
		}
		if (!isSafeReadOnlyTestPathArg(w, cwd)) return false;
	}
	return true;
}

function isReadOnlyVitestArgs(args: readonly string[], cwd?: string): boolean {
	const sub = (args[0] ?? "").toLowerCase();
	const hasExplicitRunSub = sub === "run";
	const hasRunFlag = args.some((w) => w === "--run" || w === "--run=true");
	if (!hasExplicitRunSub && !hasRunFlag) return false;
	const rest = hasExplicitRunSub ? args.slice(1) : args;
	const hasPkgWriteShort = (w: string): boolean => PACKAGE_WRITE_SHORT_CHARS.some((c) => hasShortFlag(w, c));
	let afterDoubleDash = false;
	for (let i = 0; i < rest.length; i += 1) {
		const raw = rest[i]!;
		if (!afterDoubleDash && raw === "--") {
			afterDoubleDash = true;
			continue;
		}
		if (!afterDoubleDash) {
			const name = raw.toLowerCase().split("=")[0] ?? raw.toLowerCase();
			if (PACKAGE_WRITE_FLAGS.test(raw) || hasPkgWriteShort(raw) || hasShortFlag(raw, "c")) return false;
			if (name === "--watch" || name === "--merge-reports" || name === "--standalone") return false;
			if (name === "--root" || name === "--dir" || name === "-r" || (raw.startsWith("-r") && !raw.startsWith("--") && raw.length > 2)) {
				const val =
					raw.startsWith("-r") && !raw.startsWith("--") && raw.length > 2
						? raw.slice(2)
						: raw.includes("=")
							? raw.slice(raw.indexOf("=") + 1)
							: rest[i + 1];
				if (!val || !isSafePackageManagerOptionValue("--dir", val, cwd)) return false;
				if (raw === "--root" || raw === "--dir" || raw === "-r") i += 1;
				continue;
			}
			if (hasShortFlag(raw, "r")) return false;
			const safeValues = PACKAGE_SAFE_OPTION_VALUES.get(name);
			if (safeValues) {
				const eq = raw.indexOf("=");
				const value = eq >= 0 ? raw.slice(eq + 1) : rest[i + 1];
				if (value === undefined || !safeValues.includes(value.toLowerCase())) return false;
				if (eq < 0) i += 1;
				continue;
			}
			if (PACKAGE_EXEC_OR_WRITE_FLAGS.test(raw)) return false;
			if (raw === "-t" || raw === "--testNamePattern" || raw === "--test-name-pattern") {
				i += 1;
				continue;
			}
			if (raw.startsWith("-")) continue;
		}
		if (!isSafeReadOnlyTestPathArg(raw, cwd)) return false;
	}
	return true;
}

const BIOME_READ_ONLY_SUBCOMMANDS = new Set(["lint", "check", "ci"]);
const BIOME_UNSAFE_FLAGS =
	/^--(?:write|unsafe|apply|apply-unsafe|fix|suppress|config-path|reporter-file|reporter-output|log-path|log-file)(?:=|$)/i;

function isReadOnlyBiomeArgs(args: readonly string[]): boolean {
	const sub = (args[0] ?? "").toLowerCase();
	if (!BIOME_READ_ONLY_SUBCOMMANDS.has(sub)) return false;
	for (let i = 1; i < args.length; i += 1) {
		const w = args[i]!;
		if (w === "--") break;
		if (BIOME_UNSAFE_FLAGS.test(w)) return false;
	}
	return true;
}

/* Whether a single subcommand is read-only (redirects/command substitutions outside quotes are already blocked in `scanCommands`). */
function isReadOnlySegment(segment: string, cwd?: string): boolean {
	const text = segment.trim();
	if (!text) return true;
	const words = tokenizeReadOnlySegment(text);
	if (!words) return false;
	if (words.length === 0) return true;
 // Support prefixes like `sudo`/`nohup`? No: commands carrying a prefix or a path qualifier are not let through.
	const cmd = words[0]!.toLowerCase();
	if (!cmd || (cmd !== "[[" && !/^[a-z0-9_.:+-]+$/.test(cmd))) return false;
	if (WRITE_COMMANDS.has(cmd)) return false;
	const args = words.slice(1);
	if (builtinUsesDangerousArraySubscript(cmd, args)) return false;
 // Letting `sed` / `awk` through would mean letting through arbitrary file writes and command execution (`sed w out`, `sed 1e cmd`,
 // `awk system()`): audits broke through this gate with exactly those three, so the whole category is refused.
	if (cmd === "sed" || cmd === "awk") return false;
 // These "query tools" all have switches that can execute commands or write files, so each is named and closed (all arguments are already unquoted/unescaped):
	// - `find`：`-delete` / `-exec*` / `-ok*` / `-fprint*` / `-fls` / `-fprintf`
 // - `fd`: `-x` / `-X` (including attached short clusters) / `--exec` / `--exec-batch`
	// - `rg`：`--pre` / `--pre-glob` / `--hostname-bin`
	// - `ag`：`-P` / `--pager` (hands results to an external command; matched by unique prefix too)
 // - `sort`: `-o` / `-uo` (attached short clusters) / `-oFILE` / `-T` / `--output` / `--compress-program` (runs the named program) / `--temporary-directory` (writes temporaries anywhere) — long forms matched by any unique prefix
	// - `tree`：`-o` / `-ao` / `--output`
	// - `file`：`-C` / `--compile`
	if (cmd === "find" && args.some((w) => /^-(?:delete|exec|execdir|execbatch|ok|okdir|fprint|fprintf|fls)/.test(w))) return false;
	if (cmd === "fd" && args.some((w) => hasShortFlag(w, "x") || hasShortFlag(w, "X") || w.startsWith("--exec"))) return false;
	if (cmd === "rg" && args.some((w) => w === "--pre" || w.startsWith("--pre=") || w === "--pre-glob" || w.startsWith("--pre-glob=") || w === "--hostname-bin" || w.startsWith("--hostname-bin="))) return false;
	if (cmd === "ag" && args.some((w) => hasShortFlag(w, "P") || isLongOptionSpelling(w, ["--pager"]))) return false;
	if (cmd === "sort" && args.some((w) => hasShortFlag(w, "o") || hasShortFlag(w, "T")
		|| isLongOptionSpelling(w, SORT_WRITE_OPTIONS))) return false;
	if (cmd === "tree" && args.some((w) => hasShortFlag(w, "o") || isLongOptionSpelling(w, ["--output"]))) return false;
	if (cmd === "file" && args.some((w) => hasShortFlag(w, "C") || isLongOptionSpelling(w, FILE_COMPILE_OPTIONS))) return false;
 // Generic "write output to a file" switches: `--output`, `--out` and the like are dangerous across tools.
	if (args.some((w) => isLongOptionSpelling(w, ["--output"]))) return false;
	if (cmd === "yq" && args.some((w) => hasShortFlag(w, "i") || hasShortFlag(w, "s") || isLongOptionSpelling(w, YQ_WRITE_OPTIONS))) return false;
 // `date -s` / `--set` changes the host clock, and a non-format positional sets it (`date MMDDhhmm[[CC]YY][.ss]`); read-only forms stay allowed.
	if (cmd === "date" && hasDateWriteArgument(args)) return false;
 // `--in-place` / `--inplace` write files in place across tools and stay globally blocked;
 // the short flag `-i` is blocked only for in-place rewrite tools (`yq`; `sed`/`perl`/`python` are already blocked outright), which keeps `grep -i` / `rg -i` / `git grep -i` working.
	if (args.some((w) => w === "--in-place" || w === "--inplace" || w.startsWith("--in-place=") || w.startsWith("--inplace="))) return false;
 // The downgraded mode must also block Git commands that explicitly enable external diff / textconv / an external pager, in every getopt
 // unique-prefix spelling (`--op` for `--open-files-in-pager`).
	if (cmd === "git" && args.some((w) => /^--(?:output|out)(?:=|$)/.test(w) || isLongOptionSpelling(w, GIT_EXEC_LONG_OPTIONS))) return false;
 // For `tsc` only a bare `--noEmit` is a pure check: `tsc --noEmit false --outDir dist` writes files,
 // and `--incremental` / `--tsBuildInfoFile` / `--generateTrace` / `--build` write even with `--noEmit` set.
	if (cmd === "tsc" && !isTscNoEmitCheck(args, cwd)) return false;
 // Switches hidden in arguments that "execute an external command / write a file" are blocked in the allowlist tier too (the sandbox tier needs no such check):
	// `git grep -O<cmd>` / `git grep --open-files-in-pager`、`less -o` / `--log-file`。
	if (args.some((w) => hasShortFlag(w, "O") || w.startsWith("--open-files-in-pager") || isLongOptionSpelling(w, ["--log-file", "--LOG-FILE"]))) return false;
	if ((cmd === "less" || cmd === "more") && (args.some((w) => hasShortFlag(w, "o")) || lessMoreUsesUnsafePlusArgument(args))) return false;
	if (cmd === "git") {
		let idx = 0;
		while (idx < args.length && args[idx]!.startsWith("-")) {
			const w = args[idx]!;
			if (GIT_SAFE_GLOBAL_BOOL_FLAGS.has(w)) {
				idx++;
				continue;
			}
			if (GIT_SAFE_GLOBAL_VALUE_FLAGS.has(w)) {
				if (idx + 1 >= args.length) return false;
				idx += 2;
				continue;
			}
			if (/^--(?:git-dir|work-tree)=.+/.test(w) || (w.startsWith("-C") && w.length > 2)) {
				idx++;
				continue;
			}
   // Unknown global options such as `-c` / `--config-env` / `--exec-path` are refused outright.
			return false;
		}
		const sub = (args[idx] ?? "").toLowerCase();
		if (!GIT_READ_ONLY.has(sub)) return false;
		const rest = args.slice(idx + 1);
  // `git worktree add|remove|prune` touch directories: only list/show/... pass.
		if (sub === "worktree") {
			const sub2 = (rest[0] ?? "list").toLowerCase();
			return GIT_READ_ONLY_SUBCOMMANDS.has(sub2);
		}
  // `git branch` / `git tag` / `git remote` / `git config` both query and change things:
  // arguments are checked one by one and only pure "query" forms pass.
		if (sub === "branch") {
			if (rest.some((w) => !w.startsWith("-"))) return false;
			return rest.every((w) => GIT_BRANCH_READ_ONLY.test(w));
		}
		if (sub === "tag") {
			if (rest.some((w) => !w.startsWith("-"))) return false; // A name argument means it would create a tag.
			return rest.every((w) => GIT_TAG_READ_ONLY.test(w));
		}
		if (sub === "remote") {
   // Only `git remote` / `git remote -v|--verbose` (trailing write subcommands like `add` are strictly refused) / `git remote show ...` / `git remote get-url ...` pass.
			if (rest.length === 0) return true;
			const first = rest[0] ?? "";
			if (first === "-v" || first === "--verbose") {
				return rest.every((w) => w === "-v" || w === "--verbose");
			}
			return first === "show" || first === "get-url";
		}
		if (sub === "config") {
   // Options are parsed only before `--`, and any write/edit/delete option is rejected;
   // `--list`/`-l` may not carry positional arguments, so `git config -l key value` or `core.pager 'x # -l'` cannot slip through.
			let seenReadAction: string | undefined;
			let afterDoubleDash = false;
			const positionals: string[] = [];
			for (const w of rest) {
				if (!afterDoubleDash && w === "--") {
					afterDoubleDash = true;
					continue;
				}
				if (!afterDoubleDash && w.startsWith("-")) {
					if (GIT_CONFIG_WRITE_FLAGS.test(w) || hasShortFlag(w, "e")) return false;
					if (GIT_CONFIG_READ_ACTIONS.has(w)) {
						seenReadAction = w;
						continue;
					}
					if (!GIT_CONFIG_SAFE_LIST_FLAGS.has(w) && !w.startsWith("--type=") && w !== "--bool" && w !== "--int" && w !== "--path" && w !== "--default") {
						return false;
					}
					continue;
				}
				positionals.push(w);
			}
			if (!seenReadAction) return false;
			if (seenReadAction === "-l" || seenReadAction === "--list") {
				return positionals.length === 0;
			}
   // `--get` / `--get-all` / `--get-regexp` / `--get-urlmatch` need at least 1 key and at most 2 arguments (key + value_pattern).
			return positionals.length >= 1 && positionals.length <= 2;
		}
		return true;
	}
	if (cmd === "pnpm" || cmd === "npm" || cmd === "yarn" || cmd === "bun") {
		let idx = 0;
		while (idx < args.length && args[idx]!.startsWith("-")) {
			const w = args[idx]!;
			if (PACKAGE_READ_ONLY.has(w.toLowerCase())) break;
			if (PKG_SAFE_GLOBAL_BOOL_FLAGS.has(w)) {
				idx++;
				continue;
			}
			if (PKG_SAFE_GLOBAL_VALUE_FLAGS.has(w)) {
				if (idx + 1 >= args.length) return false;
				if (!isSafePackageManagerOptionValue(w, args[idx + 1]!, cwd)) return false;
				idx += 2;
				continue;
			}
			const inlineValue = /^([^=]+)=(.+)$/.exec(w);
			if (
				inlineValue &&
				/^--(?:filter|dir|prefix|cwd|workspace)$/i.test(inlineValue[1]!) &&
				isSafePackageManagerOptionValue(inlineValue[1]!, inlineValue[2]!, cwd)
			) {
				idx++;
				continue;
			}
			return false;
		}
		const script = (args[idx] ?? "").toLowerCase();
		const isRun = script === "run";
		const target = (isRun ? args[idx + 1] : script) ?? "";
		const targetLower = target.toLowerCase();
		if (!targetLower || (!PACKAGE_READ_ONLY.has(targetLower) && !PACKAGE_SCRIPT_PREFIX.test(targetLower))) return false;
		const restArgs = isRun ? args.slice(idx + 2) : args.slice(idx + 1);
  // Blocks calls carrying write-side-effect flags such as `pnpm lint --fix`, `pnpm check --write`, `npm test -- -u`, `npm test -- -vu` (attached short clusters).
		const hasPkgWriteShort = (w: string): boolean => PACKAGE_WRITE_SHORT_CHARS.some((c) => hasShortFlag(w, c));
		for (let i = 0; i < restArgs.length; i++) {
			const raw = restArgs[i]!;
			if (raw === "--") continue;
			const name = raw.toLowerCase().split("=")[0] ?? raw.toLowerCase();
			if (PACKAGE_WRITE_FLAGS.test(raw) || hasPkgWriteShort(raw)) return false;
			if (name === "--root" || name === "--dir" || (raw.startsWith("-r") && !raw.startsWith("--") && raw.length > 2)) {
				const val =
					raw.startsWith("-r") && !raw.startsWith("--") && raw.length > 2
						? raw.slice(2)
						: raw.includes("=")
							? raw.slice(raw.indexOf("=") + 1)
							: restArgs[i + 1];
				if (!val || !isSafePackageManagerOptionValue("--dir", val, cwd)) return false;
				if (raw === "--root" || raw === "--dir") i += 1;
				continue;
			}
			if (raw === "-r" && restArgs[i + 1] && !restArgs[i + 1]!.startsWith("-")) {
				if (!isSafePackageManagerOptionValue("--dir", restArgs[i + 1]!, cwd)) return false;
				i += 1;
				continue;
			}
			// Value-checked options: only the built-in non-writing form passes (`--reporter=verbose`, `--configLoader native`), in either spelling.
			const safeValues = PACKAGE_SAFE_OPTION_VALUES.get(name);
			if (safeValues) {
				const eq = raw.indexOf("=");
				const value = eq >= 0 ? raw.slice(eq + 1) : restArgs[i + 1];
				if (value === undefined || !safeValues.includes(value.toLowerCase())) return false;
				if (eq < 0) i += 1;
				continue;
			}
			if (PACKAGE_EXEC_OR_WRITE_FLAGS.test(raw)) return false;
			if (raw === "-t" || raw === "--testNamePattern" || raw === "--test-name-pattern" || raw === "--grep") {
				i += 1;
				continue;
			}
			if (!raw.startsWith("-") && !isSafeReadOnlyTestPathArg(raw, cwd)) return false;
		}
		// `pnpm typecheck --noEmit false` / `--incremental` / `--tsBuildInfoFile …` forward to `tsc` and write files just like a direct call.
		if (hasTscEmitBypass(restArgs)) return false;
		return true;
	}
	if (cmd === "cargo") return isReadOnlyCargoArgs(args, cwd);
	if (cmd === "go") return isReadOnlyGoArgs(args, cwd);
	if (cmd === "pytest") return isReadOnlyPytestArgs(args, cwd);
	if (cmd === "ruff") return isReadOnlyRuffArgs(args);
	if (cmd === "mypy") return isReadOnlyMypyArgs(args, cwd);
	if (cmd === "vitest") return isReadOnlyVitestArgs(args, cwd);
	if (cmd === "biome") return isReadOnlyBiomeArgs(args);
 // `node` / `npx` / `env` can execute anything: they are not on this allowlist and never pass.
	if (["node", "npx", "env", "sudo", "xargs", "watch"].includes(cmd)) return false;
	if (!READ_ONLY_COMMANDS.has(cmd)) return false;
	return true;
}

/**
 * Whether to let this bash/powershell command through during the draft phase.
 *
 * Returning `true` means "this is a read-only research command, let it run".
 */
export function isReadOnlyCommand(command: string, cwd?: string): boolean {
	if (!command.trim()) return false;
	const scan = scanReadOnlyShell(command);
 // Unclosed quotes / dangling trailing backslash: the shell semantics are unclear, so refuse conservatively.
	if (!scan.ok) return false;
 // Redirects outside quotes (including `<(...)`/`>(...)`, `cat < file`) and command substitution anywhere
 // (including `$(...)` inside double quotes and backticks, which the shell also executes): they would write files or run unknown commands, so they are blocked.
	if (scan.redirect || scan.subst) return false;
	if (scan.segments.length === 0) return false;
	return scan.segments.every((segment) => isReadOnlySegment(segment, cwd));
}

/**
 * The reason shown to the model when the draft phase blocks it: tell it "read-only is fine, writing is not", otherwise it just retries in a loop.
 */
export const READ_ONLY_HINT =
	"During the empty-team bootstrap research phase only read-only commands (git log / git diff / rg / ls, etc.) are allowed; run file-changing commands only after forming the first team via hire.";

/**
 * Runs one command inside a read-only sandbox (Linux + bubblewrap).
 *
 * Why `isReadOnlyCommand()` cannot carry this alone: that is a **string allowlist**, while query tools such as `find`/`fd`/`rg`/`sort`/
 * `tree`/`file` each carry switches that can write files or execute commands, and four audit rounds broke in through different holes
 * (`fd -x`, `rg --pre`, `find -fls`, `sort -oFILE`...). A blocklist can never be completed, and every addition also means
 * rewriting wording and adding tests.
 *
 * So let the kernel do the backstop instead: `bwrap --ro-bind / /` mounts the whole filesystem read-only and a command running inside
 * cannot write anything; `/tmp` becomes a tmpfs so `sort -o /tmp/x` cannot punch through either. The `git log` / `rg` / `ls` /
 * `pnpm typecheck` research needs keep working under a read-only mount (measured: typecheck finishes in 3.6s).
 *
 * When the sandbox is unavailable (not Linux, bwrap not installed, containers forbidding user namespaces) it returns `undefined` and
 * the caller falls back to the string allowlist - a downgrade must be stated, never pretended to be safe.
 */
const NODE_MODULES_EPHEMERAL_SUBDIRS = [".vite-temp", ".vite", ".cache"] as const;
const MAX_NODE_MODULES_MOUNTS = 4;
/** Cap sandbox `/tmp` tmpfs size (512 MiB) so runaway writes to `/tmp` never consume 50% of host physical RAM. */
export const BWRAP_TMPFS_MAX_BYTES = 512 * 1024 * 1024;

let tmpOverlayVerdict: { bwrap: string; ok: boolean } | undefined;
let tmpfsSizeVerdict: { bwrap: string; ok: boolean } | undefined;

/* Probes whether the local bwrap supports `--size BYTES` before `--tmpfs` (bubblewrap >= 0.5.0). */
function supportsTmpfsSize(bwrap: string): boolean {
	if (tmpfsSizeVerdict?.bwrap === bwrap) return tmpfsSizeVerdict.ok;
	let ok = false;
	try {
		execFileSync(
			bwrap,
			[
				"--ro-bind", "/", "/",
				"--dev", "/dev",
				"--proc", "/proc",
				"--size", "67108864",
				"--tmpfs", "/tmp",
				"--chdir", "/",
				"--die-with-parent",
				"--",
				"true",
			],
			{ stdio: "ignore", timeout: 5_000 },
		);
		ok = true;
	} catch {
		ok = false;
	}
	tmpfsSizeVerdict = { bwrap, ok };
	return ok;
}

function buildTmpfsTmpArgs(bwrap: string, mountTmpfs: boolean, tmpfsSizeBytes?: number): string[] {
	if (!mountTmpfs) return [];
	if (tmpfsSizeBytes !== undefined) {
		const clamped = Number.isFinite(tmpfsSizeBytes) && tmpfsSizeBytes > 0 ? Math.floor(tmpfsSizeBytes) : 0;
		return clamped > 0
			? ["--size", String(clamped), "--tmpfs", "/tmp", "--setenv", "TMPDIR", "/tmp"]
			: ["--tmpfs", "/tmp", "--setenv", "TMPDIR", "/tmp"];
	}
	return supportsTmpfsSize(bwrap)
		? ["--size", String(BWRAP_TMPFS_MAX_BYTES), "--tmpfs", "/tmp", "--setenv", "TMPDIR", "/tmp"]
		: ["--tmpfs", "/tmp", "--setenv", "TMPDIR", "/tmp"];
}

/* Probes whether the local bwrap supports unprivileged `--tmp-overlay` (bubblewrap >= 0.9 + kernel unprivileged overlayfs). */
function supportsTmpOverlay(bwrap: string): boolean {
	if (tmpOverlayVerdict?.bwrap === bwrap) return tmpOverlayVerdict.ok;
	let ok = false;
	try {
		execFileSync(
			bwrap,
			[
				"--ro-bind", "/", "/",
				"--dev", "/dev",
				"--proc", "/proc",
				"--tmpfs", "/tmp",
				"--overlay-src", "/etc",
				"--tmp-overlay", "/etc",
				"--chdir", "/",
				"--die-with-parent",
				"--",
				"true",
			],
			{ stdio: "ignore", timeout: 5_000 },
		);
		ok = true;
	} catch {
		ok = false;
	}
	tmpOverlayVerdict = { bwrap, ok };
	return ok;
}

/* Collects project directories related to this command (the cwd walked upwards + worktree/subdirectory paths explicitly referenced in the command text). */
function collectCandidateProjectDirs(target: string, command: string): string[] {
	const dirs: string[] = [];
	const seen = new Set<string>();
	const home = canonicalPath(homedir());
	const addDir = (candidate: string): void => {
		const abs = resolve(candidate);
		if (seen.has(abs)) return;
		seen.add(abs);
		dirs.push(abs);
	};

	let cursor = resolve(target);
	for (let depth = 0; depth < 6; depth += 1) {
		addDir(cursor);
		const parent = dirname(cursor);
		if (parent === cursor || parent === "/" || canonicalPath(parent) === home) break;
		cursor = parent;
	}

 // Covers reviewers running `cd <worktree> && pnpm unit` or `vitest --root <worktree>` from the main repo cwd.
	const rawTokens = command.match(/(?:'[^']*'|"[^"]*"|[^\s;|&<>()]+)/g) ?? [];
	for (const raw of rawTokens) {
		const cleaned = raw.replace(/^['"]|['"]$/g, "");
		if (!cleaned || cleaned.startsWith("-") || (!cleaned.includes("/") && cleaned !== ".")) continue;
		const resolved = resolve(target, cleaned);
		try {
			if (statSync(resolved).isDirectory()) addDir(resolved);
		} catch {
   // Not a valid directory token, ignore it.
		}
	}
	return dirs;
}

/**
 * Generates temporary in-memory mount arguments for `node_modules` inside the read-only sandbox:
 * - prefer `--overlay-src <nm> --tmp-overlay <nm>`: the whole `node_modules` stays read-only at the bottom layer with a pure in-memory tmpfs above
 * (destroyed when the command ends, nothing hits disk), which also fixes EROFS errors from Vitest/Vite `.vite-temp`, Jest/ESLint `.cache` and the like in freshly created worktrees
 * that do not have those subdirectories pre-created;
 * - when the bwrap or kernel is too old for `--tmp-overlay`, downgrade to mounting `--tmpfs` over the real `.vite-temp` / `.vite` / `.cache`
 * subdirectories that do exist (never create missing ones, avoiding `bwrap: Can't mkdir` crashes under `--ro-bind / /`).
 */
export function ephemeralNodeModulesMounts(
	target: string,
	command: string,
	options: { tmpfsCoversTmp: boolean; useTmpOverlay: boolean; writableRoots?: readonly string[] },
): string[] {
	const args: string[] = [];
	const writableCanonRoots = (options.writableRoots ?? [])
		.filter((dir): dir is string => typeof dir === "string" && dir.trim().length > 0)
		.map((dir) => canonicalPath(resolve(dir)));
	const isInsideWritableRoot = (absPath: string): boolean => {
		if (writableCanonRoots.length === 0) return false;
		const canon = canonicalPath(absPath);
		return writableCanonRoots.some((root) => canon === root || canon.startsWith(`${root}${sep}`));
	};
	const candidateMounts: string[] = [];
	const seen = new Set<string>();
	for (const dir of collectCandidateProjectDirs(target, command)) {
		const nm = join(dir, "node_modules");
		let mountPath: string | undefined;
		try {
			const st = lstatSync(nm);
			if (st.isDirectory() || st.isSymbolicLink()) {
				// Always canonicalize `nm` (even when `lstatSync(nm).isDirectory()`): a parent segment of `dir`
				// may itself be a symlink (e.g. `worktree/node_modules/acp-kernel -> ../kernel`), and passing
				// a non-canonical symlinked path to `bwrap --tmp-overlay` crashes with `bwrap: Can't mkdir ... ENOENT`.
				const real = canonicalPath(nm);
				if (statSync(real).isDirectory()) mountPath = real;
			}
		} catch {
			continue;
		}
		if (!mountPath) continue;
		if (options.tmpfsCoversTmp && isCoveredByTmpfs(mountPath)) continue;
		// Skip real node_modules directories already inside a writable scratch mount (e.g. `.pi/ordon/tmp/`):
		// mounting `--tmp-overlay` or `--tmpfs` over them is unnecessary and causes `rm -rf .pi/ordon/tmp/<dir>`
		// inside the same bash command to fail with EBUSY. Symlinks pointing to read-only repo `node_modules`
		// canonicalize outside `writableRoots` and continue to receive their ephemeral overlay.
		if (isInsideWritableRoot(mountPath)) continue;
		if (seen.has(mountPath)) continue;
		seen.add(mountPath);
		candidateMounts.push(mountPath);
	}
	// Sort shallowest-first so nested `node_modules` inside an already-overlaid parent `node_modules` are skipped
	// instead of stacking `--tmp-overlay` inside another `--tmp-overlay`.
	candidateMounts.sort((a, b) => a.length - b.length);

	const mounted: string[] = [];
	for (const mountPath of candidateMounts) {
		if (mounted.length >= MAX_NODE_MODULES_MOUNTS) break;
		if (options.useTmpOverlay && mounted.some((parent) => mountPath.startsWith(`${parent}${sep}`))) continue;
		mounted.push(mountPath);

		if (options.useTmpOverlay) {
			args.push("--overlay-src", mountPath, "--tmp-overlay", mountPath);
			continue;
		}
		for (const sub of NODE_MODULES_EPHEMERAL_SUBDIRS) {
			const subPath = join(mountPath, sub);
			try {
				if (lstatSync(subPath).isDirectory()) {
					args.push("--tmpfs", subPath);
				}
			} catch {
				// Skip subdirectories that do not exist or are symlinks, avoiding mkdir failures under ro-bind.
			}
		}
	}
	return args;
}

/**
 * Safely resolves (and creates if absent) `<projectRoot>/.pi/ordon/tmp` for a writable bind mount inside the read-only bwrap sandbox.
 *
 * Security invariants (fail-closed):
 * - refuses `/` and any non-existent or non-directory `projectRoot`;
 * - walks `.pi`, `.pi/ordon`, and `.pi/ordon/tmp` one segment at a time and refuses if any segment is a symbolic link or non-directory,
 *   preventing a pre-planted symlink from turning another repository or host directory writable via `bwrap --bind`;
 * - returns the canonical real path only when `realpathSync(tmpDir) === tmpDir` under `realpathSync(projectRoot)`.
 */
export function resolveSafeOrdonTmpDir(projectRoot: string): string | undefined {
	const raw = projectRoot.trim();
	if (!raw) return undefined;
	let rootReal: string;
	try {
		const rootAbs = resolve(raw);
		if (!statSync(rootAbs).isDirectory()) return undefined;
		rootReal = realpathSync(rootAbs);
	} catch {
		return undefined;
	}
	if (rootReal === "/") return undefined;

	let cur = rootReal;
	for (const seg of [".pi", "ordon", "tmp"] as const) {
		const next = join(cur, seg);
		try {
			const st = lstatSync(next);
			if (st.isSymbolicLink() || !st.isDirectory()) return undefined;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
			try {
				mkdirSync(next);
			} catch (mkErr) {
				if ((mkErr as NodeJS.ErrnoException).code !== "EEXIST") return undefined;
			}
			try {
				const st = lstatSync(next);
				if (st.isSymbolicLink() || !st.isDirectory()) return undefined;
			} catch {
				return undefined;
			}
		}
		cur = next;
	}

	try {
		const finalStat = lstatSync(cur);
		if (finalStat.isSymbolicLink() || !finalStat.isDirectory()) return undefined;
		const finalReal = realpathSync(cur);
		if (finalReal !== cur) return undefined;
		return finalReal;
	} catch {
		return undefined;
	}
}

/**
 * Generates a `--bind` mount for `<projectRoot>/.pi/ordon/tmp` inside the Linux read-only sandbox so read-only tasks
 * (`reviewer`, `readOnly: true` workers, unsettled managers, and empty-team boss) can write, reuse across bash calls,
 * and clean up temporary logs/probes in `.pi/ordon/tmp/` without hitting EROFS while keeping the entire repo and host read-only.
 */
export function ordonTmpMount(
	projectRoot: string | undefined,
	options: { tmpfsCoversTmp: boolean },
): string[] {
	if (!projectRoot) return [];
	const safeTmp = resolveSafeOrdonTmpDir(projectRoot);
	if (!safeTmp) return [];
	if (options.tmpfsCoversTmp && isCoveredByTmpfs(safeTmp)) return [];
	return ["--bind", safeTmp, safeTmp];
}

export function sanitizeSandboxCacheKey(raw: string | undefined): string {
	const cleaned = (raw ?? "shared")
		.trim()
		.replace(/[^a-zA-Z0-9._-]+/g, "_")
		.replace(/^\.+/, "")
		.slice(0, 64);
	return cleaned || "shared";
}

/**
 * Safely resolves (and creates if absent) `<projectRoot>/.pi/ordon/sandbox-cache/[<teamName>/]<cacheKey>`
 * for cross-command per-member build/test caches inside Linux `bwrap` sandboxes (Go, Cargo, mypy, ruff,
 * uv, pip, Gradle, npm, XDG).
 *
 * Stored OUTSIDE `.pi/ordon/tmp/` so shared scratch mounts (`ordonTmpMount`) never grant one
 * member write access to another member's or Boss's cache (e.g. `gradle/init.d/*`). Each sandbox
 * bind-mounts ONLY its own leaf directory, and passing `teamName` isolates same-named members across
 * teams in the same repository (e.g. `default/w1` vs `perf/w1`).
 *
 * Fail-closed: walks `.pi`, `ordon`, `sandbox-cache`, `[<teamName>]`, `<cacheKey>` one segment at
 * a time and refuses any symbolic link or non-directory.
 */
export function resolveSafeOrdonCacheDir(
	projectRoot: string,
	cacheKey?: string,
	teamName?: string,
): string | undefined {
	const raw = projectRoot.trim();
	if (!raw) return undefined;
	let rootReal: string;
	try {
		const rootAbs = resolve(raw);
		if (!statSync(rootAbs).isDirectory()) return undefined;
		rootReal = realpathSync(rootAbs);
	} catch {
		return undefined;
	}
	if (rootReal === "/") return undefined;
	const safeKey = sanitizeSandboxCacheKey(cacheKey);
	const safeTeam = teamName?.trim() ? sanitizeSandboxCacheKey(teamName) : undefined;
	const segments = safeTeam
		? ([".pi", "ordon", "sandbox-cache", safeTeam, safeKey] as const)
		: ([".pi", "ordon", "sandbox-cache", safeKey] as const);
	let cur = rootReal;
	for (const seg of segments) {
		const next = join(cur, seg);
		try {
			const st = lstatSync(next);
			if (st.isSymbolicLink() || !st.isDirectory()) return undefined;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
			try {
				mkdirSync(next);
			} catch (mkErr) {
				if ((mkErr as NodeJS.ErrnoException).code !== "EEXIST") return undefined;
			}
			try {
				const st = lstatSync(next);
				if (st.isSymbolicLink() || !st.isDirectory()) return undefined;
			} catch {
				return undefined;
			}
		}
		cur = next;
	}
	try {
		const finalStat = lstatSync(cur);
		if (finalStat.isSymbolicLink() || !finalStat.isDirectory()) return undefined;
		const finalReal = realpathSync(cur);
		if (finalReal !== cur) return undefined;
		return finalReal;
	} catch {
		return undefined;
	}
}

function walkExistingSafeDirSegments(projectRoot: string, segments: readonly string[]): string | undefined {
	const raw = projectRoot.trim();
	if (!raw) return undefined;
	let cur: string;
	try {
		const rootAbs = resolve(raw);
		if (!statSync(rootAbs).isDirectory()) return undefined;
		cur = realpathSync(rootAbs);
	} catch {
		return undefined;
	}
	if (cur === "/") return undefined;
	for (const seg of segments) {
		const next = join(cur, seg);
		try {
			const st = lstatSync(next);
			if (st.isSymbolicLink() || !st.isDirectory()) return undefined;
			cur = next;
		} catch {
			return undefined;
		}
	}
	try {
		return realpathSync(cur) === cur ? cur : undefined;
	} catch {
		return undefined;
	}
}

function detachAndRemoveCacheLeaf(parentDir: string, leafName: string, trashPrefix: string): boolean {
	const leafPath = join(parentDir, leafName);
	let st: ReturnType<typeof lstatSync>;
	try {
		st = lstatSync(leafPath);
	} catch {
		return false;
	}
	if (st.isSymbolicLink()) {
		try {
			rmSync(leafPath, { force: true });
			return true;
		} catch {
			return false;
		}
	}
	// Atomically detach the cache directory in O(1) first so an immediate re-hire of the same member/team name
	// gets a fresh directory without racing the async recursive deletion (which may take seconds on multi-GB
	// Cargo/Gradle caches and must never block the event loop or state locks).
	const trashPath = join(parentDir, `.removing-${trashPrefix}-${Date.now()}-${randomUUID().slice(0, 8)}`);
	try {
		renameSync(leafPath, trashPath);
		void rmAsync(trashPath, { recursive: true, force: true }).catch(() => {});
		return true;
	} catch {
		void rmAsync(leafPath, { recursive: true, force: true }).catch(() => {});
		return true;
	}
}

/**
 * Best-effort, symlink-safe, non-blocking reclamation of a departed member's sandbox cache directory
 * (`<projectRoot>/.pi/ordon/sandbox-cache/[<teamName>/]<member>`). Never creates missing dirs, never follows
 * symlinks, and deletes asynchronously after an atomic O(1) rename-aside so multi-GB build caches never stall
 * the event loop or race a subsequent hire with the same name.
 */
export function reclaimMemberSandboxCache(projectRoot: string, cacheKey: string, teamName?: string): boolean {
	if (!cacheKey.trim()) return false;
	const safeKey = sanitizeSandboxCacheKey(cacheKey);
	const safeTeam = teamName?.trim() ? sanitizeSandboxCacheKey(teamName) : undefined;
	const parentSegments = safeTeam
		? ([".pi", "ordon", "sandbox-cache", safeTeam] as const)
		: ([".pi", "ordon", "sandbox-cache"] as const);
	const parentDir = walkExistingSafeDirSegments(projectRoot, parentSegments);
	if (!parentDir) return false;
	return detachAndRemoveCacheLeaf(parentDir, safeKey, safeKey);
}

/**
 * Best-effort, symlink-safe, non-blocking reclamation of an entire team's sandbox cache directory
 * (`<projectRoot>/.pi/ordon/sandbox-cache/<teamName>`) when a team is wiped or deleted.
 */
export function reclaimTeamSandboxCache(projectRoot: string, teamName: string): boolean {
	if (!teamName.trim()) return false;
	const safeTeam = sanitizeSandboxCacheKey(teamName);
	const cacheRoot = walkExistingSafeDirSegments(projectRoot, [".pi", "ordon", "sandbox-cache"]);
	if (!cacheRoot) return false;
	return detachAndRemoveCacheLeaf(cacheRoot, safeTeam, `team-${safeTeam}`);
}

/**
 * Build language-agnostic `--setenv` cache redirects for Linux `bwrap` sandboxes:
 * - prefers the isolated per-member `<projectRoot>/.pi/ordon/sandbox-cache/<member>` directory (bind-mounted
 *   individually per member) so Go/uv/mypy/ruff/pip/Gradle/npm caches survive across bash calls without
 *   polluting the repo, `$HOME`, or sibling members' caches;
 * - falls back to `/tmp/.ordon-cache` when `/tmp` is tmpfs-mounted and no per-member cache mount exists;
 * - sets `CARGO_TARGET_DIR` in read-only sandboxes so `cargo check`/`cargo test`/`cargo clippy` do not hit `EROFS`.
 */
function buildSandboxCacheEnv(
	cacheDir: string | undefined,
	options: { mountTmpfs: boolean; includeCargoTargetDir: boolean },
): string[] {
	const base = cacheDir ?? (options.mountTmpfs ? "/tmp/.ordon-cache" : undefined);
	if (!base) return [];
	const env: string[] = [
		"--setenv", "XDG_CACHE_HOME", `${base}/xdg`,
		"--setenv", "GOCACHE", `${base}/go-build`,
		"--setenv", "MYPY_CACHE_DIR", `${base}/mypy`,
		"--setenv", "RUFF_CACHE_DIR", `${base}/ruff`,
		"--setenv", "UV_CACHE_DIR", `${base}/uv`,
		"--setenv", "PIP_CACHE_DIR", `${base}/pip`,
		"--setenv", "GRADLE_USER_HOME", `${base}/gradle`,
		"--setenv", "npm_config_cache", `${base}/npm`,
	];
	if (options.includeCargoTargetDir) {
		env.push("--setenv", "CARGO_TARGET_DIR", `${base}/cargo-target`);
	}
	return env;
}

const HOST_CREDENTIAL_MASK_DIRS = [
	".ssh",
	".aws",
	".gnupg",
	".kube",
	".docker",
	".config/gh",
	".config/gcloud",
	".azure",
] as const;

const HOST_CREDENTIAL_MASK_FILES = [
	".pi/agent/auth.json",
	".npmrc",
	".netrc",
	".git-credentials",
	".pypirc",
] as const;

function stripTrailingSlashesOrRoot(path: string): string {
	let end = path.length;
	while (end > 0 && path.charCodeAt(end - 1) === 47) end -= 1;
	return end === 0 ? "/" : end === path.length ? path : path.slice(0, end);
}

function isExactTmpRoot(target: string): boolean {
	const targets = new Set([stripTrailingSlashesOrRoot(resolve(target)), stripTrailingSlashesOrRoot(canonicalPath(target))]);
	const tmpRoots = new Set(
		["/tmp", canonicalPath("/tmp"), resolve(tmpdir()), canonicalPath(tmpdir())].map((r) => stripTrailingSlashesOrRoot(r)),
	);
	for (const candidate of targets) {
		if (tmpRoots.has(candidate)) return true;
	}
	return false;
}

function isProtectedFromMask(maskPath: string, protectedPaths: readonly string[]): boolean {
	const cleanMask = stripTrailingSlashesOrRoot(maskPath);
	for (const prot of protectedPaths) {
		const cleanProt = stripTrailingSlashesOrRoot(prot);
		if (cleanProt === cleanMask || cleanProt.startsWith(`${cleanMask}/`)) return true;
	}
	return false;
}

/**
 * Generates `--tmpfs` (for directories) and `--ro-bind /dev/null` (for files) mounts that hide host
 * credential stores (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker`, `~/.config/gh`,
 * `~/.config/gcloud`, `~/.azure`, `~/.pi/agent/auth.json`, `~/.npmrc`, `~/.netrc`, `~/.git-credentials`,
 * `~/.pypirc`, plus `$PI_CODING_AGENT_DIR/auth.json`) inside Linux `bwrap` sandboxes.
 */
export function hostCredentialMaskMounts(options?: {
	homeDir?: string;
	agentDir?: string;
	protectDirs?: readonly string[];
}): string[] {
	const home = (options?.homeDir ?? homedir()).trim();
	const protectedPaths: string[] = [];
	for (const dir of options?.protectDirs ?? []) {
		if (!dir) continue;
		protectedPaths.push(resolve(dir), canonicalPath(dir));
	}
	const mounts: string[] = [];
	const seenDirs = new Set<string>();
	const seenFiles = new Set<string>();

	const maskDir = (abs: string): void => {
		if (!abs || abs === "/" || seenDirs.has(abs) || isProtectedFromMask(abs, protectedPaths)) return;
		try {
			const st = lstatSync(abs);
			if (st.isDirectory()) {
				seenDirs.add(abs);
				mounts.push("--tmpfs", abs);
				return;
			}
			if (st.isSymbolicLink() && statSync(abs).isDirectory()) {
				const real = realpathSync(abs);
				if (real && real !== "/" && !seenDirs.has(real) && !isProtectedFromMask(real, protectedPaths)) {
					seenDirs.add(real);
					mounts.push("--tmpfs", real);
				}
			}
		} catch {
			// Path does not exist or cannot be inspected — nothing to mask.
		}
	};

	const maskFile = (abs: string): void => {
		if (!abs || abs === "/" || seenFiles.has(abs) || isProtectedFromMask(abs, protectedPaths)) return;
		try {
			const st = lstatSync(abs);
			if (st.isFile()) {
				seenFiles.add(abs);
				mounts.push("--ro-bind", "/dev/null", abs);
				return;
			}
			if (st.isSymbolicLink() && statSync(abs).isFile()) {
				const real = realpathSync(abs);
				if (real && real !== "/" && !seenFiles.has(real) && !isProtectedFromMask(real, protectedPaths)) {
					seenFiles.add(real);
					mounts.push("--ro-bind", "/dev/null", real);
				}
			}
		} catch {
			// Path does not exist or cannot be inspected — nothing to mask.
		}
	};

	if (home && home !== "/") {
		for (const rel of HOST_CREDENTIAL_MASK_DIRS) maskDir(join(home, rel));
		for (const rel of HOST_CREDENTIAL_MASK_FILES) maskFile(join(home, rel));
	}
	const agentDir = (options?.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? "").trim();
	if (agentDir && agentDir !== "/") {
		maskFile(join(resolve(agentDir), "auth.json"));
	}
	return mounts;
}

/**
 * Computes `/tmp` tmpfs + read-only re-bind mounts so `/tmp` remains writable for compilers, shell
 * heredocs, and caches even when the working directory or project lives in a subdirectory under `/tmp`.
 * Only when `target` is literally `/tmp` (or `TMPDIR` root) itself is `--tmpfs /tmp` omitted.
 */
function buildTmpAndRebindMounts(
	target: string,
	projectRoot?: string,
): { mountTmpfs: boolean; rebindMounts: string[]; reboundProjectRoot: boolean; reboundTarget: boolean } {
	if (!covered(target)) {
		return { mountTmpfs: true, rebindMounts: [], reboundProjectRoot: false, reboundTarget: false };
	}
	if (isExactTmpRoot(target)) {
		return { mountTmpfs: false, rebindMounts: [], reboundProjectRoot: false, reboundTarget: false };
	}
	const rebindRoots: string[] = [];
	const addRebind = (candidate: string): boolean => {
		const clean = stripTrailingSlashesOrRoot(candidate);
		if (!covered(clean) || isExactTmpRoot(clean)) return false;
		if (rebindRoots.some((existing) => clean === existing || clean.startsWith(`${existing}/`))) return true;
		rebindRoots.push(clean);
		return true;
	};
	let reboundProjectRoot = false;
	if (projectRoot) {
		const canonRoot = canonicalPath(projectRoot);
		const absRoot = resolve(projectRoot);
		if (addRebind(canonRoot)) reboundProjectRoot = true;
		if (absRoot !== canonRoot && addRebind(absRoot)) reboundProjectRoot = true;
	}
	const canonTarget = canonicalPath(target);
	const absTarget = resolve(target);
	const r1 = addRebind(canonTarget);
	const r2 = absTarget !== canonTarget ? addRebind(absTarget) : false;
	const rebindMounts: string[] = [];
	for (const root of rebindRoots) {
		rebindMounts.push("--ro-bind", root, root);
	}
	return {
		mountTmpfs: true,
		rebindMounts,
		reboundProjectRoot,
		reboundTarget: r1 || r2,
	};
}

export function sandboxCommand(
	command: string,
	cwd?: string,
	options?: {
		useTmpOverlay?: boolean;
		tmpfsSizeBytes?: number;
		projectRoot?: string;
		homeDir?: string;
		agentDir?: string;
		cacheKey?: string;
		teamName?: string;
	},
): string[] | undefined {
	if (process.platform !== "linux") return undefined;
	const bwrap = findOnPath("bwrap");
	if (!bwrap) return undefined;
	const target = cwd ?? process.cwd();
	const { mountTmpfs, rebindMounts, reboundProjectRoot, reboundTarget } = buildTmpAndRebindMounts(target, options?.projectRoot);
	const tmpMounts = target === "/" ? [] : ordonTmpMount(options?.projectRoot, { tmpfsCoversTmp: mountTmpfs && !reboundProjectRoot });
	const ordonTmpDir = tmpMounts.length >= 2 ? tmpMounts[1] : undefined;
	const nmMounts =
		target === "/"
			? []
			: ephemeralNodeModulesMounts(target, command, {
					tmpfsCoversTmp: mountTmpfs && !reboundTarget,
					useTmpOverlay: options?.useTmpOverlay ?? supportsTmpOverlay(bwrap),
					...(ordonTmpDir ? { writableRoots: [ordonTmpDir] } : {}),
				});
	const rawCacheDir =
		target !== "/" && options?.projectRoot
			? resolveSafeOrdonCacheDir(options.projectRoot, options.cacheKey, options.teamName)
			: undefined;
	const cacheMounts =
		rawCacheDir && !(mountTmpfs && !reboundProjectRoot && isCoveredByTmpfs(rawCacheDir))
			? ["--bind", rawCacheDir, rawCacheDir]
			: [];
	const cacheDir = cacheMounts.length >= 2 ? rawCacheDir : undefined;
	const cacheEnv =
		target === "/"
			? []
			: buildSandboxCacheEnv(cacheDir, { mountTmpfs, includeCargoTargetDir: true });
	const credMasks =
		target === "/"
			? []
			: hostCredentialMaskMounts({
					...(options?.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
					...(options?.agentDir !== undefined ? { agentDir: options.agentDir } : {}),
					protectDirs: [target, ...(options?.projectRoot ? [options.projectRoot] : [])],
				});
	return [
		bwrap,
		"--ro-bind", "/", "/",
		"--dev", "/dev",
		"--proc", "/proc",
		"--unshare-pid",
		"--unshare-ipc",
  // Explicit --chdir: without it bwrap puts the cwd somewhere odd (measured: it lands in $HOME),
  // and "run the command inside the project directory" is the premise of research.
  // `/tmp` gets its own writable tmpfs: compilers, heredocs, and read-only tools (`sort`, `git diff`) need writable
  // temp space without touching the repo. Also pin `TMPDIR=/tmp` so a host `TMPDIR=/tmp/<subdir>` never points at a
  // missing subdirectory inside the fresh tmpfs. When `target` lives in a subdirectory under `/tmp`, `--tmpfs /tmp` is
  // still mounted and followed immediately by `--ro-bind` of the project/cwd subdir so `/tmp` stays writable while the
  // cwd stays visible and read-only. Only when `target` is literally `/tmp` (or TMPDIR root) is `--tmpfs /tmp` omitted.
		...buildTmpfsTmpArgs(bwrap, mountTmpfs, options?.tmpfsSizeBytes),
		...rebindMounts,
		...credMasks,
		...(target !== "/" ? ["--setenv", "npm_config_userconfig", "/dev/null"] : []),
		...nmMounts,
		...tmpMounts,
		...cacheMounts,
		...(ordonTmpDir ? ["--setenv", "ORDON_TMP_DIR", ordonTmpDir] : []),
		...cacheEnv,
		"--chdir", target,
		"--die-with-parent",
		"--",
  // Prefer bash (Ubuntu/Debian point /bin/sh at dash, which breaks pipefail / [[ ]] syntax) and fall back to sh when it is missing.
		findOnPath("bash") ?? "sh", "-c", command,
	];
}

function canonicalPath(path: string): string {
	const abs = resolve(path);
	try {
		return realpathSync(abs);
	} catch {
		const suffix: string[] = [];
		let cur = abs;
		for (;;) {
			const parent = dirname(cur);
			if (parent === cur) return abs;
			suffix.unshift(basename(cur));
			cur = parent;
			try {
				return join(realpathSync(cur), ...suffix);
			} catch {
				// Keep walking up until an existing ancestor is found.
			}
		}
	}
}

/* Whether the cwd (including its real path after symlink resolution) lands in a directory that `--tmpfs /tmp` would shade (including the directory itself). */
export function isCoveredByTmpfs(target: string): boolean {
	const targets = new Set([resolve(target), canonicalPath(target)]);
	const tmpRoots = new Set(["/tmp", canonicalPath("/tmp"), resolve(tmpdir()), canonicalPath(tmpdir())]);
	for (const candidate of targets) {
		for (const root of tmpRoots) {
			const clean = root.replace(/\/+$/, "");
			if (candidate === clean || candidate.startsWith(`${clean}/`)) return true;
		}
	}
	return false;
}

function covered(target: string): boolean {
	return isCoveredByTmpfs(target);
}

/* Finds an executable in PATH (no extra dependency; `which` would also need a process, which is unnecessary). */
function findOnPath(binary: string): string | undefined {
	const raw = process.env.PATH ?? "";
	for (const dir of raw.split(":")) {
		if (!dir) continue;
		const candidate = `${dir}/${binary}`;
		try {
			accessSync(candidate, constants.X_OK);
			return candidate;
		} catch {
   // Not in this directory, keep looking.
		}
	}
	return undefined;
}

/**
 * Whether the sandbox is usable.
 *
 * Two different facts used to be crammed into the same cache key, which was the root cause of `e6c5bc2`; they must be separated here:
 * - "does **this machine** have a sandbox" - whether `bwrap` is installed, whether user namespaces are allowed in the container.
 * That is unrelated to the cwd and can be cached; the key is bwrap's **absolute path** (changing PATH or the install location re-probes).
 * - "can **this directory** host a sandbox" - the cwd **changes** (directories are created, deleted, worktrees cleaned up).
 * That means "this one command cannot run", not "this machine has no sandbox", so it is **not cached** and only stat() is checked each time.
 *
 * Both directions have caused incidents: a bad directory probed first (cached false) => the whole machine downgraded to the strict allowlist forever;
 * a good directory probed first (cached true) => after the directory was deleted `sandboxCommand()` still built an argv with a stale `--chdir`,
 * and it only blew up inside the sandbox (`Command failed: /usr/bin/bwrap ... --chdir /tmp/...`).
 *
 * Why not "cache false only for cwd-unrelated failures": a failing `execFileSync` gives no reason, bwrap puts
 * `setting up uid map` and `Can't chdir` into the same message, and guessing from the message
 * would create yet another string judgement. Better to always probe machine capability with `--chdir /` and let the cwd go through stat.
 */
let sandboxVerdict: { bwrap: string; ok: boolean } | undefined;

export function sandboxAvailable(cwd?: string): boolean {
 // The cwd layer is judged separately and never cached: a directory may have just been deleted or not yet created, which means "this one command cannot run",
 // not "this machine has no sandbox". Only stat() is used, no process is spawned.
	const target = cwd ?? process.cwd();
	try {
  // `isDirectory()` only says "this path really is a directory", not "one can enter it".
  // A `chmod 000` directory still stats fine (a readable parent is enough), but bwrap's
  // `--chdir` requires actually switching into it - measured: `bwrap: Can't chdir to ...: Permission denied`.
  // Letting it through hands the command to a sandbox that is bound to fail: the user sees bwrap's error
  // instead of "this directory cannot be entered". R_OK|X_OK matches what `--chdir` needs, stays in-process and spawns nothing.
		if (!statSync(target).isDirectory()) return false;
		accessSync(target, constants.R_OK | constants.X_OK);
	} catch {
		return false;
	}

	const bwrap = findOnPath("bwrap");
	if (!bwrap) return false;
	if (sandboxVerdict?.bwrap === bwrap) return sandboxVerdict.ok;
 // The probe always uses `--chdir /`: machine capability is unrelated to the caller's cwd, so keep the volatile cwd out of the cache key.
	const argv = sandboxCommand("true", "/");
	let ok = false;
	if (argv) {
		try {
			execFileSync(argv[0]!, argv.slice(1), { stdio: "ignore", timeout: 10_000 });
			ok = true;
		} catch {
			ok = false;
		}
	}
	sandboxVerdict = { bwrap, ok };
	return ok;
}

/**
 * Joins an argv back into a single-line command (escaping each segment with single quotes).
 *
 * The read-only sandbox must turn `bash -c "<original command>"` into `bwrap ... -- sh -c "<original command>"`;
 * the argv is already tokenized, so joining must escape segment by segment, otherwise quotes in the original command are interpreted again by the outer shell.
 */
export function shellJoin(argv: string[]): string {
	return argv.map((part) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(part) ? part : `'${part.replace(/'/g, `'\\''`)}'`)).join(" ");
}

/**
 * Wraps the `bash` command of a `tool_call` in place inside a Linux `bwrap --ro-bind / /` read-only sandbox.
 * Returns `false` when the sandbox is unavailable or disabled, leaving the command unchanged (the caller's role rules take over).
 */
export function rewriteReadOnlyBashToolCall(
	record: { toolName?: string; input?: Record<string, unknown>; args?: Record<string, unknown> },
	cwd: string,
	options: {
		enabled?: boolean;
		sandboxAvailable?: (dir: string) => boolean;
		projectRoot?: string;
		cacheKey?: string;
		teamName?: string;
	} = {},
): boolean {
	if (options.enabled === false) return false;
	if (record.toolName !== "bash") return false;
	const args = record.input ?? record.args;
	const command = typeof args?.command === "string" ? args.command : undefined;
	if (!args || !command?.trim()) return false;
	const checkSandbox = options.sandboxAvailable ?? sandboxAvailable;
	if (!checkSandbox(cwd)) return false;
	const argv = sandboxCommand(command, cwd, {
		...(options.projectRoot ? { projectRoot: options.projectRoot } : {}),
		...(options.cacheKey ? { cacheKey: options.cacheKey } : {}),
		...(options.teamName ? { teamName: options.teamName } : {}),
	});
	if (!argv) return false;
	args.command = shellJoin(argv);
	return true;
}

const GITDIR_FILE_LINE_RE = /^gitdir:\s*(.+?)\s*$/m;
const SCRATCH_WORKTREE_NAME_RE = /^scratch-[^/]+$/i;

/**
 * Resolve an optional writable git worktree admin directory (`<projectRoot>/.git/worktrees/<name>`).
 * Fail-closed: refuses symlinks, non-directories, or any path that is not a direct child of
 * `<realProjectRoot>/.git/worktrees/`. When `expectedWorktreeReal` is supplied (used on auto-discovery from
 * `<worktree>/.git`), also verifies the reverse `<gitDir>/gitdir` pointer resolves back to `expectedWorktreeReal`
 * so a worker cannot tamper with its `.git` file to hijack a sibling worktree's git admin directory.
 */
function resolveSafeWorktreeGitDir(
	writableGitDir: string | undefined,
	projectRoot: string | undefined,
	expectedWorktreeReal?: string,
): string | undefined {
	if (!writableGitDir?.trim() || !projectRoot?.trim()) return undefined;
	try {
		const rootReal = realpathSync(resolve(projectRoot));
		const worktreesGitRoot = realpathSync(join(rootReal, ".git", "worktrees"));
		const candidateAbs = resolve(writableGitDir);
		const st = lstatSync(candidateAbs);
		if (st.isSymbolicLink() || !st.isDirectory()) return undefined;
		const candidateReal = realpathSync(candidateAbs);
		if (dirname(candidateReal) !== worktreesGitRoot) return undefined;
		if (expectedWorktreeReal) {
			const backPtrFile = join(candidateReal, "gitdir");
			const backSt = lstatSync(backPtrFile);
			if (backSt.isSymbolicLink() || !backSt.isFile()) return undefined;
			const backRaw = readFileSync(backPtrFile, "utf8").trim();
			if (!backRaw) return undefined;
			const backWorktreeReal = realpathSync(dirname(resolve(candidateReal, backRaw)));
			if (backWorktreeReal !== expectedWorktreeReal) return undefined;
		}
		const commonPtrFile = join(candidateReal, "commondir");
		const commonSt = lstatSync(commonPtrFile);
		if (commonSt.isSymbolicLink() || !commonSt.isFile()) return undefined;
		const commonRaw = readFileSync(commonPtrFile, "utf8").trim();
		if (!commonRaw) return undefined;
		const commonReal = realpathSync(resolve(candidateReal, commonRaw));
		if (commonReal !== realpathSync(join(rootReal, ".git"))) return undefined;
		return candidateReal;
	} catch {
		return undefined;
	}
}

/**
 * Auto-discover a linked worktree's `.git/worktrees/<id>` admin directory from `<realWorktreeDir>/.git`.
 * Fail-closed: refuses symlinks, non-files, escaping paths, and sibling gitdir spoofing.
 */
function discoverWorktreeGitDir(realWorktreeDir: string, projectRoot: string | undefined): string | undefined {
	if (!projectRoot?.trim()) return undefined;
	try {
		const dotGit = join(realWorktreeDir, ".git");
		const st = lstatSync(dotGit);
		if (st.isSymbolicLink() || !st.isFile()) return undefined;
		const content = readFileSync(dotGit, "utf8");
		const match = GITDIR_FILE_LINE_RE.exec(content);
		if (!match?.[1]) return undefined;
		const candidate = resolve(realWorktreeDir, match[1]);
		return resolveSafeWorktreeGitDir(candidate, projectRoot, realWorktreeDir);
	} catch {
		return undefined;
	}
}

/**
 * Resolve verified personal `scratch-*` linked git worktrees under a member's `ownWorktreesDir`
 * (`<projectRoot>/.pi/ordon/teams/<team>/members/<dir>/worktrees/scratch-*`).
 * Only real tool-created linked git worktrees matching `scratch-*` are returned — never `ownWorktreesDir` itself
 * (which may contain frozen task worktrees), never plain directories, and never symlinks.
 */
function resolveSafeOwnScratchWorktrees(
	ownWorktreesDir: string | undefined,
	projectRoot: string | undefined,
	realOwn: string,
): Array<{ wtDir: string; gitDir: string }> {
	if (!ownWorktreesDir?.trim() || !projectRoot?.trim()) return [];
	try {
		const rootReal = realpathSync(resolve(projectRoot));
		const dirAbs = resolve(ownWorktreesDir.trim());
		const dirSt = lstatSync(dirAbs);
		if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return [];
		const dirReal = realpathSync(dirAbs);
		if (!dirReal.startsWith(`${rootReal}/`) || dirReal === rootReal) return [];
		const out: Array<{ wtDir: string; gitDir: string }> = [];
		for (const name of readdirSync(dirReal)) {
			if (!SCRATCH_WORKTREE_NAME_RE.test(name)) continue;
			const entryAbs = join(dirReal, name);
			let entrySt: ReturnType<typeof lstatSync>;
			try {
				entrySt = lstatSync(entryAbs);
			} catch {
				continue;
			}
			if (entrySt.isSymbolicLink() || !entrySt.isDirectory()) continue;
			const entryReal = realpathSync(entryAbs);
			if (entryReal === realOwn) continue;
			const gitDir = discoverWorktreeGitDir(entryReal, projectRoot);
			if (!gitDir) continue;
			out.push({ wtDir: entryReal, gitDir });
		}
		return out;
	} catch {
		return [];
	}
}

/**
 * Build a Linux `bwrap` OS-level write-boundary sandbox for an isolated worktree:
 * - mounts the entire host filesystem read-only (`--ro-bind / /`), so the main repository, sibling worktrees,
 *   main `.git/refs`, `node_modules/.pnpm`, and `$HOME` are kernel-enforced `EROFS`;
 * - opens ONLY `--bind <ownWorktree> <ownWorktree>` for writes, plus its auto-discovered (and reverse-verified)
 *   `<projectRoot>/.git/worktrees/<id>` admin dir so git operations writing `index.lock` do not hit `EROFS`,
 *   verified personal `scratch-*` linked worktrees under `ownWorktreesDir` (and their git admin dirs),
 *   ephemeral `/tmp` tmpfs when cwd is not under `/tmp`, ephemeral `node_modules` overlay/tmpfs caches,
 *   and validated `.pi/ordon/tmp`;
 * - redirects `XDG_CACHE_HOME` and `npm_config_cache` into `/tmp` when `/tmp` is tmpfs-mounted so build/test tools
 *   never fail on read-only `$HOME/.cache`.
 *
 * Returns `undefined` when unavailable (non-Linux, missing `bwrap`, or invalid/root `ownWorktreeDir`), letting callers
 * degrade cleanly to the static guard.
 */
export function worktreeSandboxCommand(
	command: string,
	ownWorktreeDir: string,
	options?: {
		useTmpOverlay?: boolean;
		tmpfsSizeBytes?: number;
		projectRoot?: string;
		writableGitDir?: string;
		ownWorktreesDir?: string;
		homeDir?: string;
		agentDir?: string;
		cacheKey?: string;
		teamName?: string;
	},
): string[] | undefined {
	if (process.platform !== "linux") return undefined;
	const bwrap = findOnPath("bwrap");
	if (!bwrap) return undefined;
	let realOwn: string;
	try {
		const abs = resolve(ownWorktreeDir);
		if (!statSync(abs).isDirectory()) return undefined;
		realOwn = realpathSync(abs);
	} catch {
		return undefined;
	}
	if (!realOwn || realOwn === "/") return undefined;

	const { mountTmpfs, rebindMounts, reboundProjectRoot, reboundTarget } = buildTmpAndRebindMounts(realOwn, options?.projectRoot);
	const tmpMounts = ordonTmpMount(options?.projectRoot, { tmpfsCoversTmp: mountTmpfs && !reboundProjectRoot });
	const ordonTmpDir = tmpMounts.length >= 2 ? tmpMounts[1] : undefined;
	const nmMounts = ephemeralNodeModulesMounts(realOwn, command, {
		tmpfsCoversTmp: mountTmpfs && !reboundTarget,
		useTmpOverlay: options?.useTmpOverlay ?? supportsTmpOverlay(bwrap),
		...(ordonTmpDir ? { writableRoots: [ordonTmpDir] } : {}),
	});
	const rawCacheDir = options?.projectRoot
		? resolveSafeOrdonCacheDir(options.projectRoot, options.cacheKey, options.teamName)
		: undefined;
	const cacheMounts =
		rawCacheDir && !(mountTmpfs && !reboundProjectRoot && isCoveredByTmpfs(rawCacheDir))
			? ["--bind", rawCacheDir, rawCacheDir]
			: [];
	const cacheDir = cacheMounts.length >= 2 ? rawCacheDir : undefined;
	const credMasks = hostCredentialMaskMounts({
		...(options?.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
		...(options?.agentDir !== undefined ? { agentDir: options.agentDir } : {}),
		protectDirs: [realOwn, ...(options?.projectRoot ? [options.projectRoot] : [])],
	});
	const safeGitDir = options?.writableGitDir
		? resolveSafeWorktreeGitDir(options.writableGitDir, options.projectRoot)
		: discoverWorktreeGitDir(realOwn, options?.projectRoot);
	const scratchWorktrees = resolveSafeOwnScratchWorktrees(options?.ownWorktreesDir, options?.projectRoot, realOwn);
	const boundDirs = new Set<string>([realOwn]);
	const extraBinds: string[] = [];
	const addBind = (dir: string | undefined): void => {
		if (!dir || boundDirs.has(dir)) return;
		boundDirs.add(dir);
		extraBinds.push("--bind", dir, dir);
	};
	addBind(safeGitDir);
	for (const scratch of scratchWorktrees) {
		addBind(scratch.wtDir);
		addBind(scratch.gitDir);
	}
	const cacheEnv = buildSandboxCacheEnv(cacheDir, { mountTmpfs, includeCargoTargetDir: false });

	return [
		bwrap,
		"--ro-bind", "/", "/",
		"--dev", "/dev",
		"--proc", "/proc",
		"--unshare-pid",
		"--unshare-ipc",
		...buildTmpfsTmpArgs(bwrap, mountTmpfs, options?.tmpfsSizeBytes),
		...rebindMounts,
		...credMasks,
		"--setenv", "npm_config_userconfig", "/dev/null",
		"--bind", realOwn, realOwn,
		...extraBinds,
		...nmMounts,
		...tmpMounts,
		...cacheMounts,
		...(ordonTmpDir ? ["--setenv", "ORDON_TMP_DIR", ordonTmpDir] : []),
		...cacheEnv,
		"--chdir", realOwn,
		"--die-with-parent",
		"--",
		findOnPath("bash") ?? "sh", "-c", command,
	];
}

/**
 * Wrap an isolated worktree `bash` `tool_call` in place inside the Linux `bwrap` write-boundary sandbox.
 * Returns `false` when disabled or unavailable, leaving the command untouched for static-guard fallback.
 */
export function rewriteWorktreeSandboxBashToolCall(
	record: { toolName?: string; input?: Record<string, unknown>; args?: Record<string, unknown> },
	cwd: string,
	options: {
		enabled?: boolean;
		sandboxAvailable?: (dir: string) => boolean;
		projectRoot?: string;
		writableGitDir?: string;
		ownWorktreesDir?: string;
		cacheKey?: string;
		teamName?: string;
	} = {},
): boolean {
	if (options.enabled === false) return false;
	if (record.toolName !== "bash") return false;
	const args = record.input ?? record.args;
	const command = typeof args?.command === "string" ? args.command : undefined;
	if (!args || !command?.trim()) return false;
	const checkSandbox = options.sandboxAvailable ?? sandboxAvailable;
	if (!checkSandbox(cwd)) return false;
	const argv = worktreeSandboxCommand(command, cwd, {
		...(options.projectRoot ? { projectRoot: options.projectRoot } : {}),
		...(options.writableGitDir ? { writableGitDir: options.writableGitDir } : {}),
		...(options.ownWorktreesDir ? { ownWorktreesDir: options.ownWorktreesDir } : {}),
		...(options.cacheKey ? { cacheKey: options.cacheKey } : {}),
		...(options.teamName ? { teamName: options.teamName } : {}),
	});
	if (!argv) return false;
	args.command = shellJoin(argv);
	return true;
}
