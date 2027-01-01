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
import { basename } from "node:path";
import {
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

const GIT_VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"]);

/** Extract the git subcommand after skipping leading git global options (`-C <dir>`, `-c k=v`, etc.). */
function gitSubcommandOf(args: readonly string[]): string | undefined {
	for (let i = 0; i < args.length; i += 1) {
		const token = args[i] ?? "";
		if (!token) continue;
		if (token === "--") return undefined;
		if (GIT_VALUE_FLAGS.has(token)) {
			i += 1;
			continue;
		}
		if (token.startsWith("-")) continue;
		return token;
	}
	return undefined;
}

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Locate the command word index in a tokenized segment after skipping leading shell keywords and assignments. */
function findCommandWordIndex(words: readonly ShellWord[]): number {
	let idx = 0;
	while (idx < words.length) {
		const word = words[idx]!;
		if (word.redirectOperator) {
			idx += 2;
			continue;
		}
		if (SHELL_CONTROL_KEYWORDS.has(word.text) || ENV_ASSIGN_RE.test(word.text)) {
			idx += 1;
			continue;
		}
		return idx;
	}
	return -1;
}

/** Whether a parsed simple-command segment belongs strictly to the narrow deterministic lightweight set. */
function isLightweightSegment(segment: ShellProgramSegment): boolean {
	if (!segment.trimmed) return true;
	const words = segment.wordVariants[0] ?? [];
	if (words.length === 0) return true;
	// Any compound loop keyword anywhere in the segment fails closed to the pressure gate.
	for (const word of words) {
		if (word.text === "for" || word.text === "while" || word.text === "until") return false;
	}
	const cmdIdx = findCommandWordIndex(words);
	// Pure variable assignment (e.g. `FOO=1`) has no command invocation and zero heavy execution.
	if (cmdIdx < 0) return true;
	const cmdWord = words[cmdIdx]!;
	// Dynamic command name (`$CMD ...`) cannot be proven lightweight statically.
	if (cmdWord.expanded || cmdWord.basenameExpanded) return false;
	const base = basename(cmdWord.text);
	const argWords = words.slice(cmdIdx + 1).filter((w) => !w.redirectOperator);
	const args = argWords.map((w) => w.text);
	if (base === "git") {
		const sub = gitSubcommandOf(args);
		return Boolean(sub && LIGHTWEIGHT_GIT_SUBCOMMANDS.has(sub));
	}
	if (base === "command") {
		// `command -v foo` / `command -p ls`: only lightweight when inspecting or invoking a lightweight command.
		let idx = 0;
		while (idx < argWords.length && (argWords[idx]?.text ?? "").startsWith("-")) {
			const flag = argWords[idx]!.text;
			if (flag === "-v" || flag === "-V") return true;
			idx += 1;
		}
		const inner = argWords[idx];
		if (!inner) return true;
		if (inner.expanded || inner.basenameExpanded) return false;
		const innerBase = basename(inner.text);
		if (innerBase === "git") {
			const sub = gitSubcommandOf(args.slice(idx + 1));
			return Boolean(sub && LIGHTWEIGHT_GIT_SUBCOMMANDS.has(sub));
		}
		return LIGHTWEIGHT_COMMANDS.has(innerBase);
	}
	if (base === "env") {
		// `env` with no inner command just prints environment variables; `env K=V <cmd>` delegates to `<cmd>`.
		let idx = 0;
		while (idx < argWords.length) {
			const token = argWords[idx]?.text ?? "";
			if (token === "--") {
				idx += 1;
				break;
			}
			if (token === "-u" || token === "--unset" || token === "-C" || token === "--chdir") {
				idx += 2;
				continue;
			}
			if (token.startsWith("-") || ENV_ASSIGN_RE.test(token)) {
				idx += 1;
				continue;
			}
			break;
		}
		const inner = argWords[idx];
		if (!inner) return true;
		if (inner.expanded || inner.basenameExpanded) return false;
		const innerBase = basename(inner.text);
		if (innerBase === "git") {
			const sub = gitSubcommandOf(args.slice(idx + 1));
			return Boolean(sub && LIGHTWEIGHT_GIT_SUBCOMMANDS.has(sub));
		}
		return LIGHTWEIGHT_COMMANDS.has(innerBase);
	}
	return LIGHTWEIGHT_COMMANDS.has(base);
}

/**
 * Returns `true` ONLY when every command in `command` is provably a narrow, deterministic low-memory
 * POSIX/git primitive with no subshells, loops, or command substitutions.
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
 * Lower CPU scheduling priority (`nice -n 10`) for non-lightweight member `bash` commands on POSIX so
 * foreground Pi TUI input and rendering always take scheduler priority over background builds/tests.
 *
 * Preserves full bash syntax (`[[ ... ]]`, `set -o pipefail`, arrays) and avoids an extra subshell when
 * the command is already wrapped in a single `bwrap ...` sandbox invocation.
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
	if (/^nice\s+-n\s+\d+\s/.test(trimmed)) return command;
	const niceness = Math.max(1, Math.min(19, Math.floor(options.niceness ?? 10)));
	if (/^bwrap\s/.test(trimmed)) {
		return `nice -n ${niceness} ${trimmed}`;
	}
	return `nice -n ${niceness} bash -c ${shellSingleQuote(command)}`;
}
