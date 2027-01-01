/**
 * Pure, strip-types-safe lightweight-bash classifier and CPU-priority wrapper for member `bash` admission.
 *
 * Domain-agnostic by design: rather than maintaining an endless language/tool blacklist for "heavy" commands,
 * only a narrow, deterministic set of low-memory POSIX/git metadata primitives take the zero-overhead local fast path.
 * All other member `bash` commands pass through the host's OS-pressure staggered admission gate (`GateQueue.acquirePressureGate`)
 * without consuming fixed `{ run }` / `bg_task` concurrency slots, so idle waits (like `sleep`) never block real builds
 * while concurrent heavy builds/tests stagger and brake on real CPU / `MemAvailable` headroom.
 */

import { existsSync } from "node:fs";
import {
	EXECUTABLE_GIT_ENV_VARS,
	isExecutableGitConfigKey,
	isIncludeGitConfigKey,
	parseShellProgram,
	SHELL_CONTROL_KEYWORDS,
	type ShellProgramSegment,
	type ShellWord,
} from "./shell-program.ts";

/**
 * Deterministic low-memory POSIX builtins and file/text metadata utilities that never spawn heavy
 * compilers, test runners, or multi-hundred-MB runtimes.
 */
const LIGHTWEIGHT_COMMANDS = new Set([
	"cd",
	"pwd",
	"echo",
	"printf",
	"true",
	"false",
	":",
	"test",
	"[",
	"[[",
	"ls",
	"dir",
	"stat",
	"readlink",
	"realpath",
	"dirname",
	"basename",
	"mkdir",
	"rmdir",
	"rm",
	"cp",
	"mv",
	"ln",
	"touch",
	"chmod",
	"cat",
	"head",
	"tail",
	"wc",
	"cut",
	"tr",
	"uniq",
	"tee",
	"diff",
	"comm",
	"nl",
	"file",
	"sleep",
	"which",
	"command",
	"type",
	"uname",
	"date",
	"id",
	"whoami",
	"hostname",
	"nproc",
]);

/** Fast, low-memory git subcommands (metadata, inspection, and routine index/commit steps). */
const LIGHTWEIGHT_GIT_SUBCOMMANDS = new Set([
	"status",
	"diff",
	"log",
	"show",
	"branch",
	"rev-parse",
	"rev-list",
	"ls-files",
	"ls-tree",
	"symbolic-ref",
	"describe",
	"tag",
	"add",
	"commit",
	"reset",
	"checkout",
	"switch",
	"restore",
	"merge-base",
	"config",
	"remote",
	"worktree",
	"show-ref",
	"for-each-ref",
	"cat-file",
	"check-ignore",
	"diff-index",
	"diff-tree",
	"name-rev",
]);

const GIT_VALUE_FLAGS = new Set(["-C", "--git-dir", "--work-tree", "--namespace"]);
const ENV_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;
const TRUSTED_SYSTEM_BIN_RE = /^(?:\/usr\/local\/bin|\/usr\/bin|\/bin)\/([^/\\]+)$/;
const SAFE_PAGER_VALUES = new Set(["", "cat", "true", "false"]);
const PAGER_ENV_VARS = new Set(["PAGER", "GIT_PAGER", "MANPAGER"]);
const EXTRA_EXECUTABLE_ENV_VARS = new Set(["PAGER", "MANPAGER", "EDITOR", "VISUAL"]);
const UNSAFE_GIT_SUBCOMMAND_FLAGS = new Set(["--ext-diff", "--textconv"]);
const DIFF_LIKE_GIT_SUBCOMMANDS = new Set(["diff", "log", "show", "diff-tree", "diff-index"]);
const LOOP_KEYWORDS = new Set(["for", "while", "until"]);

/**
 * Resolve a trusted command name: allows bare names (resolved via PATH) and explicit standard
 * system paths (`/bin/<name>`, `/usr/bin/<name>`, `/usr/local/bin/<name>`). Rejects arbitrary
 * paths such as `./ls` or `/tmp/ls` that could point to arbitrary user scripts/binaries.
 */
function resolveTrustedCommandName(raw: string): string | undefined {
	if (!raw) return undefined;
	if (!raw.includes("/") && !raw.includes("\\")) return raw;
	const match = TRUSTED_SYSTEM_BIN_RE.exec(raw);
	if (!match) return undefined;
	const name = match[1]!;
	if (!name || name === "." || name === "..") return undefined;
	return name;
}

/** Check whether a `KEY=VALUE` assignment is safe (rejects executable git/pager/editor env overrides). */
function isSafeEnvAssignment(word: ShellWord): boolean {
	const match = ENV_ASSIGN_RE.exec(word.text);
	if (!match) return false;
	const key = match[1]!;
	const value = match[2] ?? "";
	if (!EXECUTABLE_GIT_ENV_VARS.has(key) && !EXTRA_EXECUTABLE_ENV_VARS.has(key)) return true;
	if (word.expanded) return false;
	return PAGER_ENV_VARS.has(key) && SAFE_PAGER_VALUES.has(value);
}

/** Validate a `-c <key=value>` git config override: rejects executable/include config keys and dynamic expansions. */
function isSafeGitConfigOverride(value: string, expanded: boolean): boolean {
	if (expanded) return false;
	const eqIdx = value.indexOf("=");
	const key = (eqIdx >= 0 ? value.slice(0, eqIdx) : value).trim();
	if (!key) return false;
	if (isExecutableGitConfigKey(key) || isIncludeGitConfigKey(key)) return false;
	return true;
}

/**
 * Extract the git subcommand and its trailing arguments after skipping safe leading git global options
 * (`-C <dir>`, safe `-c k=v`, etc.). Fails closed (`undefined`) on executable/include `-c` overrides,
 * `--exec-path`, `--config-env`, `--paginate`/`-p`, or dynamically expanded options/subcommands.
 */
function gitSubcommandInfo(
	argWords: readonly ShellWord[],
): { subcommand: string; subArgs: readonly ShellWord[] } | undefined {
	for (let i = 0; i < argWords.length; i += 1) {
		const word = argWords[i]!;
		const token = word.text;
		if (!token) continue;
		if (token === "--") return undefined;
		if (word.expanded || word.basenameExpanded) return undefined;
		if (token === "-c") {
			const next = argWords[i + 1];
			if (!next || !isSafeGitConfigOverride(next.text, next.expanded)) return undefined;
			i += 1;
			continue;
		}
		if (token.startsWith("-c") && token.length > 2) {
			if (!isSafeGitConfigOverride(token.slice(2), word.expanded)) return undefined;
			continue;
		}
		if (
			token === "--exec-path" ||
			token.startsWith("--exec-path=") ||
			token === "--config-env" ||
			token.startsWith("--config-env=") ||
			token === "--paginate" ||
			token === "-p"
		) {
			return undefined;
		}
		if (GIT_VALUE_FLAGS.has(token)) {
			i += 1;
			continue;
		}
		if (token.startsWith("-")) continue;
		return { subcommand: token, subArgs: argWords.slice(i + 1) };
	}
	return undefined;
}

/** Reject subcommand flags that invoke external executables on diff-like git subcommands (`--ext-diff`, `--textconv`). */
function hasUnsafeGitSubcommandArgs(subcommand: string, subArgs: readonly ShellWord[]): boolean {
	if (!DIFF_LIKE_GIT_SUBCOMMANDS.has(subcommand)) return false;
	for (const word of subArgs) {
		const token = word.text;
		if (token === "--") return false;
		if (UNSAFE_GIT_SUBCOMMAND_FLAGS.has(token)) return true;
	}
	return false;
}

/** Return non-redirect words from `words` starting at `startIdx`, skipping both redirect operators and their target words. */
function extractNonRedirectWords(words: readonly ShellWord[], startIdx: number): ShellWord[] {
	const out: ShellWord[] = [];
	for (let i = startIdx; i < words.length; i += 1) {
		const word = words[i]!;
		if (word.redirectOperator) {
			i += 1;
			continue;
		}
		out.push(word);
	}
	return out;
}

/** Check whether an unwrapped command (`cmdWord` + `argWords`) is provably lightweight. */
function isLightweightInvocation(cmdWord: ShellWord, argWords: readonly ShellWord[]): boolean {
	if (cmdWord.expanded || cmdWord.basenameExpanded) return false;
	const base = resolveTrustedCommandName(cmdWord.text);
	if (!base) return false;
	if (LOOP_KEYWORDS.has(base)) return false;
	if (base === "git") {
		const info = gitSubcommandInfo(argWords);
		return Boolean(
			info &&
				LIGHTWEIGHT_GIT_SUBCOMMANDS.has(info.subcommand) &&
				!hasUnsafeGitSubcommandArgs(info.subcommand, info.subArgs),
		);
	}
	if (base === "grep" || base === "egrep" || base === "fgrep" || base === "rg") {
		// Fast read-only text search; reject preprocessor/external-command flags (e.g. `rg --pre`).
		for (const word of argWords) {
			const token = word.text;
			if (token === "--") break;
			if (token === "--pre" || token.startsWith("--pre=") || token === "--pre-glob" || token.startsWith("--pre-glob=")) {
				return false;
			}
		}
		return true;
	}
	if (base === "sed") {
		// Allow simple read-only line-slicing (`sed -n '25,75p' file`), rejecting in-place edits, script files, and GNU `e`/`w` execution/write commands.
		let expectExpr = false;
		let hasExpr = false;
		for (const word of argWords) {
			const token = word.text;
			if (expectExpr) {
				if (word.expanded || /[ew]/i.test(token.replace(/\\./g, ""))) return false;
				expectExpr = false;
				hasExpr = true;
				continue;
			}
			if (token === "--") break;
			if (token === "-e" || token === "--expression") {
				expectExpr = true;
				continue;
			}
			if (token.startsWith("--expression=")) {
				const expr = token.slice("--expression=".length);
				if (word.expanded || /[ew]/i.test(expr.replace(/\\./g, ""))) return false;
				hasExpr = true;
				continue;
			}
			if (
				token === "-i" ||
				token.startsWith("-i") ||
				token === "--in-place" ||
				token.startsWith("--in-place=") ||
				token === "-f" ||
				token.startsWith("-f") ||
				token === "--file" ||
				token.startsWith("--file=")
			) {
				return false;
			}
			if (token.startsWith("-")) continue;
			if (!hasExpr) {
				// First positional argument is the sed script when no `-e` was given; allow simple address/print expressions only.
				if (word.expanded || !/^[0-9$,;!pPdq=\s]+$/.test(token)) return false;
				hasExpr = true;
			}
		}
		return !expectExpr;
	}
	if (base === "timeout") {
		// Unwrap `timeout [options] <duration> <inner-cmd> ...` and classify `<inner-cmd>`.
		let idx = 0;
		while (idx < argWords.length) {
			const token = argWords[idx]!.text;
			if (token === "--") {
				idx += 1;
				break;
			}
			if (token === "-s" || token === "--signal" || token === "-k" || token === "--kill-after") {
				idx += 2;
				continue;
			}
			if (token.startsWith("-")) {
				idx += 1;
				continue;
			}
			break;
		}
		// Skip the `<duration>` positional argument.
		const durationWord = argWords[idx];
		if (!durationWord || durationWord.expanded) return false;
		const inner = argWords[idx + 1];
		if (!inner) return false;
		return isLightweightInvocation(inner, argWords.slice(idx + 2));
	}
	if (base === "command") {
		// `command -v foo` / `command -p ls`: stop scanning flags at `--` so `command -- -v` is never misread as `-v`.
		let idx = 0;
		while (idx < argWords.length) {
			const word = argWords[idx]!;
			const flag = word.text;
			if (flag === "--") {
				idx += 1;
				break;
			}
			if (!flag.startsWith("-") || flag === "-") break;
			if (word.expanded) return false;
			if (flag === "-v" || flag === "-V") return true;
			idx += 1;
		}
		const inner = argWords[idx];
		if (!inner) return true;
		return isLightweightInvocation(inner, argWords.slice(idx + 1));
	}
	if (base === "env") {
		// `env` with no inner command just prints environment variables; `env K=V <cmd>` delegates to `<cmd>`.
		let idx = 0;
		while (idx < argWords.length) {
			const word = argWords[idx]!;
			const token = word.text;
			if (token === "--") {
				idx += 1;
				break;
			}
			if (token === "-u" || token === "--unset" || token === "-C" || token === "--chdir") {
				idx += 2;
				continue;
			}
			if (token.startsWith("-")) {
				idx += 1;
				continue;
			}
			if (ENV_ASSIGN_RE.test(token)) {
				if (!isSafeEnvAssignment(word)) return false;
				idx += 1;
				continue;
			}
			break;
		}
		const inner = argWords[idx];
		if (!inner) return true;
		return isLightweightInvocation(inner, argWords.slice(idx + 1));
	}
	return LIGHTWEIGHT_COMMANDS.has(base);
}

/** Whether a parsed simple-command segment belongs strictly to the narrow deterministic lightweight set. */
function isLightweightSegment(segment: ShellProgramSegment): boolean {
	if (!segment.trimmed) return true;
	const words = segment.wordVariants[0] ?? [];
	if (words.length === 0) return true;
	// Walk leading control keywords, redirections, and variable assignments to find the command word.
	let idx = 0;
	while (idx < words.length) {
		const word = words[idx]!;
		if (word.redirectOperator) {
			idx += 2;
			continue;
		}
		if (LOOP_KEYWORDS.has(word.text)) return false;
		if (SHELL_CONTROL_KEYWORDS.has(word.text)) {
			idx += 1;
			continue;
		}
		if (ENV_ASSIGN_RE.test(word.text)) {
			if (!isSafeEnvAssignment(word)) return false;
			idx += 1;
			continue;
		}
		break;
	}
	// Pure variable assignment / redirection without a command invocation has zero heavy execution.
	if (idx >= words.length) return true;
	const cmdWord = words[idx]!;
	const argWords = extractNonRedirectWords(words, idx + 1);
	return isLightweightInvocation(cmdWord, argWords);
}

/**
 * Returns `true` ONLY when every command in `command` is provably a narrow, deterministic low-memory
 * POSIX/git primitive with no subshells, loops, command substitutions, arbitrary binary paths, or
 * executable git config/env overrides.
 *
 * Unknown commands, compilers, package managers, test runners, interpreters, loops, and complex scripts
 * return `false` so they pass through the host's OS-pressure staggered admission gate.
 */
export function isLightweightBashCommand(command: string): boolean {
	const trimmed = command.trim();
	if (!trimmed) return true;
	let program: ReturnType<typeof parseShellProgram>;
	try {
		program = parseShellProgram(trimmed);
	} catch {
		return false;
	}
	if (!program.balanced || program.hasSubstitution || program.substitutions.length > 0) return false;
	if (program.segments.length === 0) return false;
	for (const segment of program.segments) {
		if (!isLightweightSegment(segment)) return false;
	}
	return true;
}

let cachedHasNice: boolean | undefined;

/** Detect whether POSIX `nice` exists at standard paths (cached once per process, zero subprocess forks). */
export function posixNiceAvailable(platform: NodeJS.Platform = process.platform): boolean {
	if (platform === "win32") return false;
	if (cachedHasNice === undefined) {
		cachedHasNice = existsSync("/usr/bin/nice") || existsSync("/bin/nice");
	}
	return cachedHasNice;
}

function shellSingleQuote(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Whether a single-segment command already runs exclusively under `nice` with an effective positive niceness (`>= 1`).
 * Parses every leading `nice` flag (last `-n`/`--adjustment` wins per POSIX semantics), so repeated overrides like
 * `nice -n 10 -n 0 pnpm test` or `nice -n 10 --adjustment=0 pnpm test` are NOT skipped.
 */
function isAlreadyLoweredSingleNice(segment: ShellProgramSegment): boolean {
	if (segment.pipedIn) return false;
	const words = segment.wordVariants[0] ?? [];
	if (words.length < 3) return false;
	const head = words[0]!;
	if (head.expanded || head.basenameExpanded) return false;
	if (resolveTrustedCommandName(head.text) !== "nice") return false;
	let idx = 1;
	let effectiveLevel: number | undefined;
	while (idx < words.length) {
		const word = words[idx]!;
		const token = word.text;
		if (token === "--") {
			idx += 1;
			break;
		}
		if (!token.startsWith("-") || token === "-") break;
		if (word.expanded) return false;
		let levelStr: string | undefined;
		if (token === "-n" || token === "--adjustment") {
			const next = words[idx + 1];
			if (!next || next.expanded) return false;
			levelStr = next.text;
			idx += 2;
		} else if (token.startsWith("-n") && token.length > 2) {
			levelStr = token.slice(2);
			idx += 1;
		} else if (token.startsWith("--adjustment=")) {
			levelStr = token.slice("--adjustment=".length);
			idx += 1;
		} else {
			return false;
		}
		if (!/^[+-]?\d+$/.test(levelStr)) return false;
		effectiveLevel = Number.parseInt(levelStr, 10);
	}
	return effectiveLevel !== undefined && effectiveLevel >= 1 && idx < words.length;
}

/** Whether a preamble segment is strictly a benign env/FD setup line (`export ...`, `exec </dev/null`, or `K=V`). */
function isBenignPreambleSegment(segment: ShellProgramSegment): boolean {
	if (segment.pipedIn) return false;
	const words = segment.wordVariants[0] ?? [];
	if (words.length === 0) return true;
	const nonRedirect = extractNonRedirectWords(words, 0);
	if (nonRedirect.length === 0) return true;
	const first = nonRedirect[0]!;
	if (first.expanded || first.basenameExpanded) return false;
	if (first.text === "export") return true;
	// `exec </dev/null` has only redirections and no command argument.
	if (first.text === "exec" && nonRedirect.length === 1) return true;
	return nonRedirect.every((w) => ENV_ASSIGN_RE.test(w.text));
}

/**
 * If `command` consists solely of benign env/FD preamble lines followed by a single final `bwrap ...`
 * command (such as the rewritten output of `authorizeExecutionToolCall`), prefix that `bwrap` invocation
 * directly with `nice -n <niceness>` to avoid an unnecessary outer `bash -c` subshell.
 */
function tryPrefixTrailingBwrap(
	command: string,
	nonEmptySegments: readonly ShellProgramSegment[],
	niceness: number,
): string | undefined {
	if (nonEmptySegments.length === 0) return undefined;
	const lastSeg = nonEmptySegments[nonEmptySegments.length - 1]!;
	if (lastSeg.pipedIn) return undefined;
	const lastWords = lastSeg.wordVariants[0] ?? [];
	const firstLastWord = lastWords[0];
	if (!firstLastWord || firstLastWord.expanded || firstLastWord.basenameExpanded) return undefined;
	if (resolveTrustedCommandName(firstLastWord.text) !== "bwrap") return undefined;
	for (let i = 0; i < nonEmptySegments.length - 1; i += 1) {
		if (!isBenignPreambleSegment(nonEmptySegments[i]!)) return undefined;
	}
	// Walk past any leading blank / benign preamble lines to locate the start of the final `bwrap ...` invocation,
	// supporting multi-line quoted arguments inside `bwrap ... -- sh -c 'line1\nline2'`.
	const lines = command.split("\n");
	let bwrapLineIdx = -1;
	for (let i = 0; i < lines.length; i += 1) {
		const lineTrimmed = lines[i]!.trim();
		if (!lineTrimmed) continue;
		const bwrapMatch = /^(\s*)(?:(?:\/usr\/local\/bin|\/usr\/bin|\/bin)\/)?bwrap(?=\s)/.exec(lines[i]!);
		if (bwrapMatch) {
			bwrapLineIdx = i;
			break;
		}
		const lineProg = parseShellProgram(lineTrimmed);
		if (!lineProg.balanced || lineProg.hasSubstitution) return undefined;
		const lineSegs = lineProg.segments.filter((s) => s.trimmed.length > 0);
		if (lineSegs.length === 0 || !lineSegs.every((s) => isBenignPreambleSegment(s))) return undefined;
	}
	if (bwrapLineIdx < 0) return undefined;
	const tail = lines.slice(bwrapLineIdx).join("\n");
	const bwrapPrefix = /^(\s*)(?:(?:\/usr\/local\/bin|\/usr\/bin|\/bin)\/)?bwrap(?=\s)/.exec(tail);
	if (!bwrapPrefix) return undefined;
	// Confirm the entire remaining tail parses as that exact single `bwrap` segment (never `bwrap ... && other`).
	const tailProgram = parseShellProgram(tail.trim());
	if (!tailProgram.balanced || tailProgram.hasSubstitution || tailProgram.substitutions.length > 0) return undefined;
	const tailSegments = tailProgram.segments.filter((s) => s.trimmed.length > 0);
	if (tailSegments.length !== 1) return undefined;
	lines[bwrapLineIdx] = `${bwrapPrefix[1]!}nice -n ${niceness} ${lines[bwrapLineIdx]!.slice(bwrapPrefix[1]!.length)}`;
	return lines.join("\n");
}

/**
 * Lower CPU scheduling priority (`nice -n 10`) for non-lightweight member `bash` commands on POSIX so
 * foreground Pi TUI input and rendering always take scheduler priority over background builds/tests.
 *
 * Preserves full bash syntax (`[[ ... ]]`, `set -o pipefail`, arrays), prevents compound bypasses
 * (`nice -n 10 ls && pnpm test`, `nice -n 0 pnpm test`, `bwrap ... && pnpm test`), and avoids an extra
 * subshell when the command is a preamble + single `bwrap ...` sandbox invocation.
 */
export function wrapLowPriorityBashCommand(
	command: string,
	options: { platform?: NodeJS.Platform; hasNice?: boolean; niceness?: number } = {},
): string {
	const platform = options.platform ?? process.platform;
	if (platform === "win32") return command;
	const hasNice = options.hasNice ?? posixNiceAvailable(platform);
	if (!hasNice) return command;
	const trimmed = command.trim();
	if (!trimmed) return command;
	const niceness = Math.max(1, Math.min(19, Math.floor(options.niceness ?? 10)));
	try {
		const program = parseShellProgram(trimmed);
		if (program.balanced && !program.hasSubstitution && program.substitutions.length === 0) {
			const nonEmpty = program.segments.filter((s) => s.trimmed.length > 0);
			if (nonEmpty.length === 1 && isAlreadyLoweredSingleNice(nonEmpty[0]!)) {
				return command;
			}
			const prefixedBwrap = tryPrefixTrailingBwrap(command, nonEmpty, niceness);
			if (prefixedBwrap !== undefined) return prefixedBwrap;
		}
	} catch {
		// Fall through to full `nice -n <N> bash -c '...'` wrapper on parse error.
	}
	return `nice -n ${niceness} bash -c ${shellSingleQuote(command)}`;
}
