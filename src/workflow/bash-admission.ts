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
const SAFE_GIT_PAGER_VALUES = new Set(["", "cat", "true", "false"]);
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

/** Check whether a `KEY=VALUE` assignment is safe (rejects executable git env overrides like `GIT_SSH_COMMAND=...`). */
function isSafeEnvAssignment(word: ShellWord): boolean {
	const match = ENV_ASSIGN_RE.exec(word.text);
	if (!match) return false;
	const key = match[1]!;
	const value = match[2] ?? "";
	if (!EXECUTABLE_GIT_ENV_VARS.has(key)) return true;
	if (word.expanded) return false;
	return key === "GIT_PAGER" && SAFE_GIT_PAGER_VALUES.has(value);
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
 * Extract the git subcommand after skipping safe leading git global options (`-C <dir>`, safe `-c k=v`, etc.).
 * Fails closed (`undefined`) on executable/include `-c` overrides, `--exec-path`, `--config-env`,
 * `--paginate`/`-p`, or dynamically expanded options/subcommands.
 */
function gitSubcommandOf(argWords: readonly ShellWord[]): string | undefined {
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
		return token;
	}
	return undefined;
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
		const sub = gitSubcommandOf(argWords);
		return Boolean(sub && LIGHTWEIGHT_GIT_SUBCOMMANDS.has(sub));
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

/** Whether a single-segment command already runs exclusively under `nice` with a positive niceness (`>= 1`). */
function isAlreadyLoweredSingleNice(segment: ShellProgramSegment): boolean {
	if (segment.pipedIn) return false;
	const words = segment.wordVariants[0] ?? [];
	if (words.length < 3) return false;
	const head = words[0]!;
	if (head.expanded || head.basenameExpanded) return false;
	if (resolveTrustedCommandName(head.text) !== "nice") return false;
	const arg1 = words[1]!;
	if (arg1.expanded) return false;
	let levelStr: string | undefined;
	let nextIdx = 2;
	if (arg1.text === "-n" || arg1.text === "--adjustment") {
		const arg2 = words[2];
		if (!arg2 || arg2.expanded) return false;
		levelStr = arg2.text;
		nextIdx = 3;
	} else if (arg1.text.startsWith("-n") && arg1.text.length > 2) {
		levelStr = arg1.text.slice(2);
	} else if (arg1.text.startsWith("--adjustment=")) {
		levelStr = arg1.text.slice("--adjustment=".length);
	} else {
		return false;
	}
	if (!/^\+?\d+$/.test(levelStr)) return false;
	const level = Number.parseInt(levelStr, 10);
	return level >= 1 && nextIdx < words.length;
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
	const lines = command.split("\n");
	let lastLineIdx = lines.length - 1;
	while (lastLineIdx >= 0 && lines[lastLineIdx]!.trim().length === 0) {
		lastLineIdx -= 1;
	}
	if (lastLineIdx < 0) return undefined;
	const lastLine = lines[lastLineIdx]!;
	const bwrapPrefix = /^(\s*)(?:(?:\/usr\/local\/bin|\/usr\/bin|\/bin)\/)?bwrap(?=\s)/.exec(lastLine);
	if (!bwrapPrefix) return undefined;
	// Confirm the final line itself parses as that exact single `bwrap` segment (never `bwrap ... && other`).
	const lineProgram = parseShellProgram(lastLine.trim());
	if (!lineProgram.balanced || lineProgram.hasSubstitution) return undefined;
	const lineSegments = lineProgram.segments.filter((s) => s.trimmed.length > 0);
	if (lineSegments.length !== 1) return undefined;
	lines[lastLineIdx] = `${bwrapPrefix[1]!}nice -n ${niceness} ${lastLine.slice(bwrapPrefix[1]!.length)}`;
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
