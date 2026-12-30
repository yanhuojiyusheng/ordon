/**
 * Pure content-addressed worktree verification model, command trustworthiness classifiers,
 * cache-reuse matching, and `[Verification]` block rendering.
 *
 * Zero non-`node:*` runtime dependencies so both host modules and strip-types rack modules
 * can safely import types and helpers from here.
 */

import type { AcceptanceCheckSummaryEntry } from "./acceptance.ts";
import { containsGitPushCommand } from "./git-push-guard.ts";
import {
	commandBasename,
	decodeAnsiCEscapes,
	findAnsiCQuoteEnd,
	isPosixShellExecutable,
	isPwshExecutable,
	isVariableExpansionStart,
	parsePosixShellArgs,
	parsePwshArgs,
} from "./shell-lex.ts";

export type VerificationSource = "worker" | "reviewer" | "host" | "bg";
export type VerificationScope = "git_tree" | "working_dir";

export interface WorktreeVerificationEntry {
	/** Optional stable identifier of the run or review that produced this entry (e.g. `"bg-24"`, `"wf-rev9/review"`, `"wf-123/checks"`). */
	verificationId?: string;
	/** Original M13-redacted command string as executed (or `"review: <summary>"` for tree-level review attestations). */
	command: string;
	/** Normalized command key used for deterministic cache lookup. */
	normalizedCommand: string;
	/** Worktree-relative working directory (`"."` for worktree root). */
	relCwd: string;
	/** SHA-256 fingerprint of HEAD + staged/unstaged diffs + untracked files + lockfiles + runtime env captured after exit. */
	fingerprint: string;
	/** Optional pure content digest (`git:<treeSha>` or `dirty:<sha256>`) decoupled from runtime env / commit metadata. */
	contentDigest?: string;
	ok: boolean;
	exitCode: number | null;
	durationMs: number;
	source: VerificationSource;
	/**
	 * Scope of what the verification actually proved:
	 * - `"git_tree"`: working tree was confirmed clean at both start and end and matched the recorded Git tree SHA.
	 * - `"working_dir"`: working directory contained uncommitted changes or cleanliness could not be confirmed; never attributed to a clean Git tree.
	 */
	verificationScope?: VerificationScope;
	actor?: string;
	summary?: AcceptanceCheckSummaryEntry[];
	errorSnippet?: string;
	logPath?: string;
	/** Count of redundant re-executions of this exact command on an unchanged `fingerprint` (0 or omitted on first run). */
	repeatCount?: number;
	/** Cumulative wall-clock duration (ms) spent on those redundant re-executions on the unchanged `fingerprint`. */
	repeatDurationMs?: number;
	/** Timestamp (ms) of the first run when later repeats advance `at`; absent on legacy and non-repeated entries. */
	firstAt?: number;
	at: number;
}

export interface SnapshotVerificationMeta {
	treeSha: string;
	mode: "squash" | "no-ff" | "linear";
	baseBranch: string;
	baseCommit: string;
	targetDir: string;
	owner: string;
	department?: string;
	inputs: Array<{ id: string; commit: string }>;
	/** Optional subject worktree ID (e.g. `dept-*`) for single-department linear/branch snapshots. */
	subjectId?: string;
	/** Optional linear department delivery unit IDs included in this snapshot. */
	units?: string[];
}

export interface WorktreeVerificationLedger {
	version: 1;
	taskId: string;
	entries: WorktreeVerificationEntry[];
	snapshot?: SnapshotVerificationMeta;
}

export const MAX_VERIFICATION_ENTRIES = 24;

const VERIFICATION_SOURCE_SET = new Set<string>(["worker", "reviewer", "host", "bg"]);

/**
 * Shell builtins that can spoof or swallow a failing exit code even without an operator.
 * Matched anywhere in the command so `set +e` / `exit 0` stay untrusted.
 */
const UNTRUSTWORTHY_BUILTIN_RE = /\bset\s+\+e\b|\bexit\s+0\b/i;

/**
 * Env-var prefix overrides naming skip/option/config/path controls that could weaken or bypass test/lint checks
 * (e.g. `SKIP_TESTS=1 pnpm test`, `NODE_OPTIONS=--inspect pnpm test`), while benign assignments like
 * `env FOO=1 pnpm test` remain trustworthy.
 */
const ENV_OVERRIDE_NAME_RE =
	/SKIP|IGNORE|DISABLE|BYPASS|NO_?|FAKE|MOCK|FORCE|FAIL|PASS|OPTIONS?|CONFIG|FLAGS?|OPTS?|PATH|NODE_|NPM_|PNPM_|YARN_|PYTHON|PIP_|LD_|DYLD_|CI_?/i;

/** Leading shell/env assignment prefix (`NAME=value`). */
const ASSIGNMENT_PREFIX_RE = /^([A-Za-z_][A-Za-z0-9_]*)=/;

/**
 * True when any leading assignment prefix — before the command head or inside a leading wrapper
 * (`env -u X SKIP_TESTS=1 pnpm test`, `sudo SKIP_TESTS=1 pnpm test`, …) — uses an override variable.
 */
function hasEnvOverridePrefix(command: string, depth: number): boolean {
	const words = splitVerificationShellWords(command);
	if (!words) return false;
	const resolved = resolveVerificationHead(words, depth);
	if (!resolved) return false;
	return resolved.override;
}

/**
 * Common read-only build/typecheck/lint/test commands captured automatically even when a task
 * did not declare explicit `acceptance.checks`.
 */
const RECOGNIZED_VERIFICATION_RES: readonly RegExp[] = [
	/^(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?(?:check(?::[a-z0-9._-]+)?|typecheck|lint|unit|test(?::[a-z0-9._-]+)?|build)\b/i,
	/^(?:pnpm|yarn|bun)\s+(?:exec\s+)?(?:tsc|vitest|jest|biome|eslint|oxlint|playwright|cypress)\b/i,
	/^(?:npx|bunx)\s+(?:tsc|vitest|jest|biome|eslint|oxlint)\b/i,
	/^(?:tsc|vitest|jest|biome|eslint|pytest|mypy|ruff|flake8|phpunit)\b/i,
	/^python3?\s+-m\s+(?:pytest|unittest|mypy)\b/i,
	/^cargo\s+(?:test|check|clippy|fmt\s+--check)\b/i,
	/^go\s+(?:test|vet|build)\b/i,
	/^(?:make|just)\s+(?:test|check|lint|typecheck)\b/i,
	/^node\s+(?:--[a-z0-9-]+\s+)*scripts\/check-[a-z0-9._-]+\.(?:mjs|cjs|js|ts)\b/i,
	/^(?:\.\/)?gradlew?\s+(?:test|check|build)\b/i,
	/^mvn\s+(?:test|verify|compile)\b/i,
	/^dotnet\s+(?:test|build)\b/i,
];

/** Collapse redundant surrounding/internal whitespace for deterministic verification command matching. */
export function normalizeVerificationCommand(raw: string): string {
	return raw.trim().replace(/\s+/g, " ");
}

/**
 * Quote/escape-aware scan for shell syntax that could spoof or alter a verification exit code.
 *
 * - Single-quoted spans (`'...'`), bash ANSI-C quoted spans (`$'...'`), and backslash-escaped characters are
 *   shell literals, so operators inside them do not count (e.g. `vitest run -t 'foo|bar'`, `vitest run -t foo\|bar`).
 * - Double-quoted `| & ; < >` are literal arguments and stay allowed, but command substitution
 *   (`$(...)` and backticks) still executes and is rejected.
 * - Outside quotes every control/redirect operator (`;`, `|`, `&`, `<`, `>`, newline), subshell
 *   parenthesis, backtick, or `$(` is rejected; plain fd duplication (`2>&1`, `>&2`, `2>&-`) stays allowed,
 *   while bash file redirects such as `>&out.txt` / `>& /tmp/out` are rejected.
 * - A standalone unquoted `!` (bash pipeline negation such as `! pnpm test`) is rejected; quoted or
 *   in-word `!` (e.g. `vitest run -t 'foo!bar'`) stays literal.
 * - Unterminated quotes are rejected.
 */
function hasUntrustworthyShellSyntax(command: string): boolean {
	// 0 = unquoted, 1 = single-quoted, 2 = double-quoted, 3 = ANSI-C single-quoted ($'...')
	let quote = 0;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		const next = command[i + 1];
		if (quote === 1) {
			if (ch === "'") quote = 0;
			continue;
		}
		if (quote === 3) {
			if (ch === "\\") {
				if (next !== undefined) i += 1;
			} else if (ch === "'") {
				quote = 0;
			}
			continue;
		}
		if (quote === 2) {
			if (ch === "\\") {
				// Inside double quotes POSIX/bash only escapes `"`, `\`, `$`, `` ` ``, and newline.
				if (next === '"' || next === "\\" || next === "$" || next === "`" || next === "\n") {
					i += 1;
				}
				continue;
			}
			if (ch === '"') quote = 0;
			else if (ch === "`") return true;
			else if (ch === "$" && next === "(") return true;
			continue;
		}
		if (ch === "\\") {
			if (next !== undefined) i += 1;
			continue;
		}
		if (ch === "$" && next === "'") {
			quote = 3;
			i += 1;
			continue;
		}
		if (ch === "'") {
			quote = 1;
			continue;
		}
		if (ch === '"') {
			quote = 2;
			continue;
		}
		if (ch === "`") return true;
		if (ch === "$" && next === "(") return true;
		if (ch === "!") {
			// Bash reserved-word negation inverts the exit status; only a standalone token is the reserved word.
			const prev = command[i - 1];
			if ((prev === undefined || /\s/.test(prev)) && (next === undefined || /\s/.test(next))) return true;
		}
		if (ch === "\n" || ch === ";" || ch === "|" || ch === "(" || ch === ")" || ch === "&") return true;
		if (ch === ">" || ch === "<") {
			// Plain fd duplication (`2>&1`, `2>&-`, `<&0`) stays trusted; file redirects (`>&out.txt`, `>& /tmp/out`) are rejected.
			if (next === "&") {
				const fdMatch = /^[ \t]*(?:\d+|-)(?=$|[ \t])/.exec(command.slice(i + 2));
				if (fdMatch) {
					i += 1 + fdMatch[0].length;
					continue;
				}
			}
			return true;
		}
	}
	return quote !== 0;
}

interface VerificationShellWord {
	value: string;
	dynamic: boolean;
}

const MAX_EMBEDDED_PAYLOAD_DEPTH = 8;

/** Split a single simple command into shell words, removing quotes and flagging dynamic expansions. */
function splitVerificationShellWords(command: string): VerificationShellWord[] | undefined {
	const words: VerificationShellWord[] = [];
	let i = 0;
	while (i < command.length) {
		while (i < command.length && /\s/.test(command[i]!)) i += 1;
		if (i >= command.length) break;
		let value = "";
		let dynamic = false;
		let started = false;
		while (i < command.length && !/\s/.test(command[i]!)) {
			const ch = command[i]!;
			if (ch === "'") {
				started = true;
				i += 1;
				while (i < command.length && command[i] !== "'") {
					value += command[i]!;
					i += 1;
				}
				if (i >= command.length) return undefined;
				i += 1;
				continue;
			}
			if (ch === "$" && command[i + 1] === "'") {
				started = true;
				const quoteIndex = i + 1;
				const end = findAnsiCQuoteEnd(command, quoteIndex);
				if (end >= command.length) return undefined;
				value += decodeAnsiCEscapes(command.slice(quoteIndex + 1, end));
				i = end + 1;
				continue;
			}
			if (ch === '"') {
				started = true;
				i += 1;
				while (i < command.length && command[i] !== '"') {
					const inner = command[i]!;
					if (inner === "\\") {
						const next = command[i + 1];
						if (next === undefined) return undefined;
						if (next === "\n") {
							i += 2;
							continue;
						}
						if (next === '"' || next === "\\" || next === "$" || next === "`") {
							value += next;
							i += 2;
							continue;
						}
						value += inner;
						i += 1;
						continue;
					}
					if ((inner === "$" && isVariableExpansionStart(command, i)) || inner === "`") dynamic = true;
					value += inner;
					i += 1;
				}
				if (i >= command.length) return undefined;
				i += 1;
				continue;
			}
			if (ch === "\\") {
				started = true;
				const next = command[i + 1];
				if (next === undefined) return undefined;
				if (next === "\n") {
					i += 2;
					continue;
				}
				value += next;
				i += 2;
				continue;
			}
			if ((ch === "$" && isVariableExpansionStart(command, i)) || ch === "`") dynamic = true;
			value += ch;
			started = true;
			i += 1;
		}
		if (started) words.push({ value, dynamic });
	}
	return words;
}

const WRAPPER_VALUE_OPTIONS: Record<string, ReadonlySet<string>> = {
	env: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]),
	sudo: new Set([
		"-u",
		"--user",
		"-g",
		"--group",
		"-C",
		"--close-from",
		"-h",
		"--host",
		"-p",
		"--prompt",
		"-r",
		"--role",
		"-t",
		"--type",
		"-U",
		"--other-user",
		"-T",
		"--command-timeout",
		"-D",
		"--chdir",
		"-R",
		"--chroot",
	]),
	timeout: new Set(["-s", "--signal", "-k", "--kill-after"]),
	nice: new Set(["-n", "--adjustment"]),
	stdbuf: new Set(["-i", "--input", "-o", "--output", "-e", "--error"]),
	ionice: new Set(["-c", "--class", "-n", "--classdata"]),
	xargs: new Set([
		"-a",
		"--arg-file",
		"-d",
		"--delimiter",
		"-E",
		"--eof",
		"-I",
		"--replace",
		"-L",
		"--max-lines",
		"-n",
		"--max-args",
		"-P",
		"--max-procs",
		"-s",
		"--max-chars",
		"--process-slot-var",
	]),
	exec: new Set(["-a"]),
	command: new Set(),
	time: new Set(),
	nohup: new Set(),
	setsid: new Set(),
	builtin: new Set(),
};

type VerificationHeadResolution =
	| { head: VerificationShellWord; rest: VerificationShellWord[]; override: boolean }
	| { checked: boolean; override: boolean };

/** Validate an `env -S/--split-string` payload together with any trailing argv passed to `env`. */
function checkEnvSplitString(
	payload: VerificationShellWord | undefined,
	trailing: readonly VerificationShellWord[],
	depth: number,
): boolean {
	if (!payload || payload.dynamic) return false;
	if (trailing.some((word) => word.dynamic)) return false;
	const combined = [payload.value, ...trailing.map((word) => word.value)].join(" ");
	if (!combined.trim()) return false;
	return isTrustedEmbeddedPayload(combined, depth);
}

/** Skip leading wrapper commands (env/sudo/timeout/command/…) to find the real command head. */
function resolveVerificationHead(
	words: readonly VerificationShellWord[],
	depth: number,
): VerificationHeadResolution | undefined {
	let index = 0;
	let override = false;
	while (index < words.length) {
		const word = words[index]!;
		if (word.dynamic) break;
		const leadingAssignment = ASSIGNMENT_PREFIX_RE.exec(word.value);
		if (leadingAssignment) {
			if (ENV_OVERRIDE_NAME_RE.test(leadingAssignment[1]!)) override = true;
			index += 1;
			continue;
		}
		const base = commandBasename(word.value, { stripExe: true });
		const valueOptions = WRAPPER_VALUE_OPTIONS[base];
		if (!valueOptions) break;
		index += 1;
		while (index < words.length) {
			const token = words[index]!;
			if (token.value === "--") {
				index += 1;
				break;
			}
			const assignment = ASSIGNMENT_PREFIX_RE.exec(token.value);
			if (assignment) {
				if (ENV_OVERRIDE_NAME_RE.test(assignment[1]!)) override = true;
				index += 1;
				continue;
			}
			if (token.value.startsWith("--")) {
				const eq = token.value.indexOf("=");
				const name = eq >= 0 ? token.value.slice(0, eq) : token.value;
				if (base === "env" && name === "--split-string") {
					const payload = eq >= 0 ? { value: token.value.slice(eq + 1), dynamic: token.dynamic } : words[index + 1];
					return {
						checked: checkEnvSplitString(payload, words.slice(index + (eq >= 0 ? 1 : 2)), depth),
						override,
					};
				}
				index += 1;
				if (eq < 0 && valueOptions.has(name) && index < words.length) index += 1;
				continue;
			}
			if (token.value.startsWith("-") && token.value.length > 1) {
				const body = token.value.slice(1);
				if (base === "env") {
					let consumesNext = false;
					for (let j = 0; j < body.length; j += 1) {
						const flag = body[j]!;
						if (flag === "S") {
							let suffix = body.slice(j + 1);
							const hasEquals = suffix.startsWith("=");
							if (hasEquals) suffix = suffix.slice(1);
							if (hasEquals || suffix.length > 0) {
								return {
									checked: checkEnvSplitString(
										{ value: suffix, dynamic: token.dynamic },
										words.slice(index + 1),
										depth,
									),
									override,
								};
							}
							return {
								checked: checkEnvSplitString(words[index + 1], words.slice(index + 2), depth),
								override,
							};
						}
						if ((flag === "u" || flag === "C") && j === body.length - 1) consumesNext = true;
						if (flag === "u" || flag === "C") break;
					}
					index += 1;
					if (consumesNext && index < words.length) index += 1;
					continue;
				}
				// Short-option clusters (`sudo -Eu root …`, `timeout -vk 5 10 …`): a value-taking flag at the end of
				// the cluster consumes the next word, while an attached suffix (`-n1`, `-o0`, `-uroot`) does not.
				let consumesNext = false;
				for (let j = 0; j < body.length; j += 1) {
					if (!valueOptions.has(`-${body[j]!}`)) continue;
					consumesNext = j === body.length - 1;
					break;
				}
				index += 1;
				if (consumesNext && index < words.length) index += 1;
				continue;
			}
			break;
		}
		if (base === "timeout" && index < words.length) index += 1;
	}
	if (index >= words.length) return undefined;
	return { head: words[index]!, rest: words.slice(index + 1), override };
}

interface EmbeddedPayloadSpec {
	shortFlags: string;
	longFlags: readonly string[];
	valueOptions: ReadonlySet<string>;
	stopFlags?: ReadonlySet<string>;
}

const NODE_VALUE_OPTIONS = new Set([
	"-r",
	"--require",
	"--import",
	"--loader",
	"--experimental-loader",
	"--conditions",
	"-C",
	"--input-type",
	"--title",
	"--env-file",
	"--env-file-if-exists",
	"--inspect-port",
	"--max-old-space-size",
	"--max-semi-space-size",
	"--stack-size",
	"--diagnostic-dir",
	"--redirect-warnings",
	"--trace-event-categories",
	"--trace-event-file-pattern",
	"--icu-data-dir",
	"--openssl-config",
	"--watch-path",
	"--test-reporter",
	"--test-reporter-destination",
	"--test-name-pattern",
	"--test-skip-pattern",
	"--disable-warning",
	"--allow-fs-read",
	"--allow-fs-write",
]);
const PYTHON_VALUE_OPTIONS = new Set(["-W", "-X", "-Q"]);
const PYTHON_STOP_FLAGS = new Set(["-m"]);
const SCRIPTING_VALUE_OPTIONS = new Set(["-I", "-r", "-C", "-F", "-K", "-T", "-W", "-x"]);
const PHP_VALUE_OPTIONS = new Set(["-c", "-d", "-f", "-z"]);
const LUA_VALUE_OPTIONS = new Set(["-l"]);

function interpreterPayloadSpec(base: string): EmbeddedPayloadSpec | undefined {
	if (base === "node" || base === "nodejs" || base === "bun") {
		return { shortFlags: "ep", longFlags: ["--eval", "--print"], valueOptions: NODE_VALUE_OPTIONS };
	}
	if (/^python(?:\d+(?:\.\d+)*)?$/.test(base)) {
		return { shortFlags: "c", longFlags: [], valueOptions: PYTHON_VALUE_OPTIONS, stopFlags: PYTHON_STOP_FLAGS };
	}
	if (base === "ruby" || base === "perl") {
		return {
			shortFlags: base === "perl" ? "eE" : "e",
			longFlags: ["--eval"],
			valueOptions: SCRIPTING_VALUE_OPTIONS,
		};
	}
	if (base === "php") return { shortFlags: "r", longFlags: ["--run"], valueOptions: PHP_VALUE_OPTIONS };
	if (base === "lua") return { shortFlags: "e", longFlags: [], valueOptions: LUA_VALUE_OPTIONS };
	return undefined;
}

/** Find an interpreter's inline code argument (`node -e`, `python -c`, `ruby -e`, …), or `"none"` when absent. */
function findInterpreterPayload(
	rest: readonly VerificationShellWord[],
	spec: EmbeddedPayloadSpec,
): VerificationShellWord | "none" | undefined {
	let sawPayloadFlag = false;
	let i = 0;
	while (i < rest.length) {
		const word = rest[i]!;
		if (word.dynamic) return undefined;
		const value = word.value;
		if (value === "--") return sawPayloadFlag ? undefined : "none";
		if (spec.stopFlags?.has(value)) return sawPayloadFlag ? undefined : "none";
		if (value.startsWith("--")) {
			const eq = value.indexOf("=");
			const name = eq >= 0 ? value.slice(0, eq) : value;
			if (spec.longFlags.includes(name)) {
				if (eq >= 0) return { value: value.slice(eq + 1), dynamic: word.dynamic };
				sawPayloadFlag = true;
				i += 1;
				continue;
			}
			i += 1;
			if (eq < 0 && spec.valueOptions.has(name) && i < rest.length) i += 1;
			continue;
		}
		if (value.startsWith("-") && value.length > 1) {
			const body = value.slice(1);
			let consumeNext = false;
			for (let j = 0; j < body.length; j += 1) {
				const flag = body[j]!;
				if (spec.shortFlags.includes(flag)) {
					sawPayloadFlag = true;
					const suffix = body.slice(j + 1);
					if (suffix.startsWith("=")) return { value: suffix.slice(1), dynamic: word.dynamic };
					if (suffix.length === 0) break;
					// A pure cluster of payload flags (`-pe`, `-ep`) still takes its payload from the next argument.
					if ([...suffix].every((ch) => spec.shortFlags.includes(ch))) break;
					if (spec.shortFlags.length > 1 && spec.shortFlags.includes(suffix[0]!)) {
						const eq = suffix.indexOf("=");
						if (eq > 0 && [...suffix.slice(0, eq)].every((ch) => spec.shortFlags.includes(ch))) {
							return { value: suffix.slice(eq + 1), dynamic: word.dynamic };
						}
						// Ambiguous cluster/attached payload: fail closed.
						return undefined;
					}
					return { value: suffix, dynamic: word.dynamic };
				}
				if (spec.valueOptions.has(`-${flag}`)) {
					if (j === body.length - 1) consumeNext = true;
					break;
				}
			}
			i += 1;
			if (consumeNext && i < rest.length) i += 1;
			continue;
		}
		if (sawPayloadFlag) return word;
		return "none";
	}
	return sawPayloadFlag ? undefined : "none";
}

function hasDynamicShellExpansion(command: string): boolean {
	const words = splitVerificationShellWords(command);
	return !words || words.some((word) => word.dynamic);
}

/** Explicit exit/swallow patterns that can mask a failing script-interpreter check. */
const INTERPRETER_SPOOF_RE =
	/\b(?:process|sys|os)\._?exit\s*\(\s*(?:0\s*)?\)|\bprocess\.exitCode\s*=\s*0\b|\bexit\s*!?\s*\(\s*(?:0\s*)?\)|(?:\|\||;)\s*(?:true\b|:)/i;

/** Script-interpreter payloads are code, not shell syntax: only explicit spoofing/dynamic or push payloads are rejected. */
function isTrustedInterpreterPayload(payload: string): boolean {
	const trimmed = payload.trim();
	if (!trimmed) return false;
	if (containsGitPushCommand(trimmed)) return false;
	if (INTERPRETER_SPOOF_RE.test(trimmed)) return false;
	return true;
}

function isTrustedEmbeddedPayload(payload: string, depth: number): boolean {
	if (depth >= MAX_EMBEDDED_PAYLOAD_DEPTH) return false;
	const trimmed = payload.trim();
	if (!trimmed || hasDynamicShellExpansion(trimmed)) return false;
	return isTrustworthyVerificationCommandAtDepth(trimmed, depth + 1);
}

/** Filter options whose following value may legitimately look like a flag (e.g. `vitest run -t --help`). */
const VERIFICATION_FILTER_VALUE_OPTIONS = new Set([
	"-t",
	"--testNamePattern",
	"--test-name-pattern",
	"-k",
	"-g",
	"--grep",
	"--filter",
	"--testPathPattern",
]);

/** Vitest options that take a separate value before its subcommand. */
const VITEST_VALUE_OPTIONS = new Set([
	"-c",
	"--config",
	"-r",
	"--root",
	"--dir",
	"--workspace",
	"--project",
	"--environment",
	"--mode",
	"--reporter",
	"--outputFile",
	"--include",
	"--exclude",
	"--testTimeout",
	"--hookTimeout",
	"--teardownTimeout",
	"--pool",
	"--maxWorkers",
	"--minWorkers",
	"--bail",
	"--retry",
	"--shard",
]);

const NO_OP_VERIFICATION_FLAGS = new Set([
	"--help",
	"--version",
	"--list",
	"--listtests",
	"--collect-only",
	"--co",
	"--showconfig",
	"--listfilesonly",
	"--listfiles",
	"--dry",
	"--dry-run",
	"--print-config",
	"--show-settings",
	"--show-files",
]);

const BIOME_NO_OP_SUBCOMMANDS = new Set(["rage", "explain", "version", "inspect"]);

/**
 * Tools whose short `-v` flag is a version print-and-exit, not verbose output.
 * Deliberately a whitelist: tools such as pytest/mypy/ruff/jest use `-v` for verbose output and must stay trusted.
 */
const NO_OP_VERSION_SHORT_FLAG_TOOLS = new Set(["tsc", "vitest", "tsx", "pnpm", "npm", "npx", "yarn", "bun", "bunx", "node", "eslint"]);
const PACKAGE_MANAGER_HEADS = new Set(["pnpm", "npm", "yarn", "bun"]);
const PACKAGE_MANAGER_EXEC_SUBCOMMANDS = new Set(["exec", "dlx", "x"]);
const PACKAGE_MANAGER_RUN_SUBCOMMANDS = new Set(["run", "run-script"]);
const PACKAGE_MANAGER_VALUE_OPTIONS = new Set(["-C", "--dir", "--filter", "-F", "--workspace", "-w", "--prefix"]);
const NPX_VALUE_OPTIONS = new Set(["-p", "--package", "-c", "--call", "--node-options"]);
const KNOWN_TOOL_HEADS = new Set([
	...NO_OP_VERSION_SHORT_FLAG_TOOLS,
	"jest",
	"biome",
	"oxlint",
	"playwright",
	"cypress",
	"pytest",
	"mypy",
	"ruff",
	"flake8",
	"phpunit",
	"cargo",
	"go",
	"make",
	"just",
	"python",
	"python3",
	"deno",
	"gradle",
	"gradlew",
	"mvn",
	"dotnet",
]);
const VITEST_MODE_TOKENS = new Set(["run", "watch", "bench", "typecheck", "related", "dev"]);
const VITEST_MODE_FLAGS = new Set(["--run", "--watch", "--typecheck", "--benchmark", "--related"]);

/** True when a shell word is an explicit no-op/self-description flag rather than verification work. */
function isNoOpVerificationFlag(token: string): boolean {
	if (token === "-h" || token === "-V") return true;
	const eq = token.indexOf("=");
	const name = (eq >= 0 ? token.slice(0, eq) : token).toLowerCase();
	return NO_OP_VERIFICATION_FLAGS.has(name);
}

function shortVersionFlagIndex(tokens: readonly string[]): number {
	for (let i = 0; i < tokens.length; i += 1) {
		const token = tokens[i]!;
		if (VERIFICATION_FILTER_VALUE_OPTIONS.has(token)) {
			i += 1;
			continue;
		}
		if (token === "-v") return i;
	}
	return -1;
}

interface EffectiveVerificationTool {
	tool: string;
	args: string[];
	script: boolean;
	unwrapped: boolean;
}

function skipLeadingOptions(
	tokens: readonly string[],
	start: number,
	valueOptions: ReadonlySet<string>,
): number {
	let index = start;
	while (index < tokens.length) {
		const token = tokens[index]!;
		if (token === "--") return index + 1;
		if (!token.startsWith("-") || token === "-") return index;
		const eq = token.indexOf("=");
		const name = eq >= 0 ? token.slice(0, eq) : token;
		index += 1;
		if (eq < 0 && valueOptions.has(name) && index < tokens.length) index += 1;
	}
	return index;
}

function unwrapPackageManager(base: string, args: readonly string[]): EffectiveVerificationTool {
	const subIndex = skipLeadingOptions(args, 0, PACKAGE_MANAGER_VALUE_OPTIONS);
	const sub = args[subIndex];
	if (!sub) return { tool: base, args: [...args], script: false, unwrapped: false };
	if (PACKAGE_MANAGER_EXEC_SUBCOMMANDS.has(sub)) {
		const toolIndex = skipLeadingOptions(args, subIndex + 1, PACKAGE_MANAGER_VALUE_OPTIONS);
		const tool = args[toolIndex];
		if (!tool) return { tool: base, args: [...args], script: false, unwrapped: false };
		return {
			tool: commandBasename(tool, { stripExe: true }).toLowerCase(),
			args: args.slice(toolIndex + 1),
			script: false,
			unwrapped: true,
		};
	}
	if (PACKAGE_MANAGER_RUN_SUBCOMMANDS.has(sub)) {
		return { tool: base, args: args.slice(subIndex + 1), script: true, unwrapped: false };
	}
	const subBase = commandBasename(sub, { stripExe: true }).toLowerCase();
	if (KNOWN_TOOL_HEADS.has(subBase)) {
		return { tool: subBase, args: args.slice(subIndex + 1), script: false, unwrapped: true };
	}
	// A non-tool subcommand is a package script (e.g. `pnpm test -v`): `-v` belongs to the script, not the manager.
	return { tool: base, args: args.slice(subIndex + 1), script: true, unwrapped: false };
}

function unwrapNpx(base: string, args: readonly string[]): EffectiveVerificationTool {
	const toolIndex = skipLeadingOptions(args, 0, NPX_VALUE_OPTIONS);
	const tool = args[toolIndex];
	if (!tool) return { tool: base, args: [...args], script: false, unwrapped: false };
	return {
		tool: commandBasename(tool, { stripExe: true }).toLowerCase(),
		args: args.slice(toolIndex + 1),
		script: false,
		unwrapped: true,
	};
}

function unwrapEffectiveTool(tool: string, args: readonly string[]): EffectiveVerificationTool {
	if (PACKAGE_MANAGER_HEADS.has(tool)) return unwrapPackageManager(tool, args);
	if (tool === "npx" || tool === "bunx") return unwrapNpx(tool, args);
	return { tool, args: [...args], script: false, unwrapped: false };
}

function hasNoOpShortVersionFlag(words: readonly VerificationShellWord[], depth: number): boolean {
	const resolved = resolveVerificationHead(words, depth);
	if (!resolved || "checked" in resolved || resolved.head.dynamic) return false;
	let tool = commandBasename(resolved.head.value, { stripExe: true }).toLowerCase();
	let args = resolved.rest.map((word) => word.value);
	for (let guard = 0; guard < 4; guard += 1) {
		const unwrapped = unwrapEffectiveTool(tool, args);
		if (unwrapped.script) return false;
		if (!unwrapped.unwrapped) break;
		tool = unwrapped.tool;
		args = unwrapped.args;
	}
	const flagIndex = shortVersionFlagIndex(args);
	if (flagIndex < 0) return false;
	if (tool === "vitest") {
		for (let i = 0; i < flagIndex; i += 1) {
			const token = args[i]!;
			if (VERIFICATION_FILTER_VALUE_OPTIONS.has(token)) {
				i += 1;
				continue;
			}
			if (VITEST_MODE_TOKENS.has(token) || VITEST_MODE_FLAGS.has(token)) return false;
		}
		return true;
	}
	if (tool === "node" || tool === "tsx") {
		for (let i = 0; i < flagIndex; i += 1) {
			const token = args[i]!;
			if (token === "--") return false;
			if (!token.startsWith("-") || token === "-") return false;
		}
		return true;
	}
	return NO_OP_VERSION_SHORT_FLAG_TOOLS.has(tool);
}

/** Reject help/version/list-only invocations that can never be a meaningful verification PASS. */
function hasNoOpVerificationWords(words: readonly VerificationShellWord[], depth: number): boolean {
	const tokens = words.map((word) => word.value);
	for (let i = 0; i < tokens.length; i += 1) {
		const token = tokens[i]!;
		if (VERIFICATION_FILTER_VALUE_OPTIONS.has(token)) {
			i += 1;
			continue;
		}
		if (isNoOpVerificationFlag(token)) return true;
		if (token === "-list" || token.startsWith("-list=")) return true;
		const base = commandBasename(token, { stripExe: true });
		if (base === "biome") {
			let j = i + 1;
			while (j < tokens.length) {
				const next = tokens[j]!;
				if (next === "--") {
					j += 1;
					break;
				}
				if (!next.startsWith("-") || next === "-") break;
				j += 1;
			}
			if (BIOME_NO_OP_SUBCOMMANDS.has((tokens[j] ?? "").toLowerCase())) return true;
		}
		if (base !== "vitest") continue;
		let j = i + 1;
		while (j < tokens.length) {
			const next = tokens[j]!;
			if (next === "--") {
				j += 1;
				break;
			}
			if (!next.startsWith("-") || next === "-") break;
			const eq = next.indexOf("=");
			const name = eq >= 0 ? next.slice(0, eq) : next;
			j += 1;
			if (eq < 0 && VITEST_VALUE_OPTIONS.has(name)) j += 1;
		}
		if (tokens[j] === "list") return true;
	}
	return hasNoOpShortVersionFlag(words, depth);
}

function isTrustedCommandWords(words: readonly VerificationShellWord[], depth: number): boolean {
	if (hasNoOpVerificationWords(words, depth)) return false;
	const resolved = resolveVerificationHead(words, depth);
	if (!resolved) return false;
	if ("checked" in resolved) return resolved.checked && !resolved.override;
	const { head, rest } = resolved;
	if (head.dynamic) return false;
	const base = commandBasename(head.value, { stripExe: true });
	if (isPosixShellExecutable(head.value)) {
		const parsed = parsePosixShellArgs(rest.map((word) => word.value));
		if (!parsed.sawCommandFlag) return true;
		if (!parsed.commandString) return false;
		const payloadWord = rest[parsed.commandString.index];
		if (!payloadWord || payloadWord.dynamic) return false;
		return isTrustedEmbeddedPayload(payloadWord.value, depth);
	}
	if (base === "eval") {
		if (rest.length === 0 || rest.some((word) => word.dynamic)) return false;
		return isTrustedEmbeddedPayload(rest.map((word) => word.value).join(" "), depth);
	}
	if (isPwshExecutable(head.value)) {
		const parsed = parsePwshArgs(rest.map((word) => word.value));
		if (parsed.encodedCommand || parsed.stdinSource) return false;
		if (!parsed.sawCommandFlag) return true;
		if (!parsed.commandString) return false;
		const parts = parsed.commandParts ?? [];
		if (parts.some((part) => rest[part.index]?.dynamic) || (!parts.length && rest[parsed.commandString.index]?.dynamic)) {
			return false;
		}
		return isTrustedEmbeddedPayload(parsed.commandString.word, depth);
	}
	if (base === "deno" && rest[0]?.value === "eval") {
		const payloadWord = rest.slice(1).find((word) => !word.value.startsWith("-"));
		if (!payloadWord || payloadWord.dynamic) return false;
		return isTrustedInterpreterPayload(payloadWord.value);
	}
	const interpreterSpec = interpreterPayloadSpec(base);
	if (interpreterSpec) {
		const payloadWord = findInterpreterPayload(rest, interpreterSpec);
		if (payloadWord === "none") return true;
		if (!payloadWord || payloadWord.dynamic) return false;
		return isTrustedInterpreterPayload(payloadWord.value);
	}
	return true;
}

/** True when `command` or any embedded shell/eval payload it runs is a trusted verification command, with script interpreters checked as code. */
function isTrustworthyVerificationCommandAtDepth(raw: string, depth: number): boolean {
	const trimmed = raw.trim();
	if (!trimmed || trimmed.length > 500) return false;
	if (containsGitPushCommand(trimmed)) return false;
	if (UNTRUSTWORTHY_BUILTIN_RE.test(trimmed)) return false;
	if (hasUntrustworthyShellSyntax(trimmed)) return false;
	if (hasEnvOverridePrefix(trimmed, depth)) return false;
	const words = splitVerificationShellWords(trimmed);
	if (!words || words.length === 0) return false;
	return isTrustedCommandWords(words, depth);
}

/**
 * True when `command` is a clean single verification command whose exit code cannot be trivially spoofed
 * (no unquoted `|| true`, `;`, `&&`, pipes/background operators, subshells, file redirects, or `git push`;
 * literal quoted filter operators such as `vitest run -t "foo|bar"` stay trustworthy). Embedded command
 * payloads (`bash -c`, `eval`, PowerShell `-Command`, `node -e`, `python -c`, …) are recursively checked.
 */
export function isTrustworthyVerificationCommand(raw: string): boolean {
	return isTrustworthyVerificationCommandAtDepth(raw, 0);
}

/**
 * True when `command` is a recognized verification command (or matches an explicitly declared acceptance check).
 */
export function isRecognizedVerificationCommand(raw: string, declaredChecks?: readonly string[]): boolean {
	if (!isTrustworthyVerificationCommand(raw)) return false;
	const norm = normalizeVerificationCommand(raw);
	if (!norm) return false;
	if (declaredChecks && declaredChecks.some((c) => normalizeVerificationCommand(c) === norm)) {
		return true;
	}
	return RECOGNIZED_VERIFICATION_RES.some((re) => re.test(norm));
}

function normalizeSnapshotVerificationMeta(raw: unknown): SnapshotVerificationMeta | undefined {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	const s = raw as Record<string, unknown>;
	const treeSha = typeof s.treeSha === "string" ? s.treeSha.trim() : "";
	const baseBranch = typeof s.baseBranch === "string" ? s.baseBranch.trim() : "";
	const baseCommit = typeof s.baseCommit === "string" ? s.baseCommit.trim() : "";
	const targetDir = typeof s.targetDir === "string" ? s.targetDir.trim() : "";
	const owner = typeof s.owner === "string" ? s.owner.trim() : "";
	const mode: SnapshotVerificationMeta["mode"] =
		s.mode === "linear" ? "linear" : s.mode === "no-ff" ? "no-ff" : "squash";
	if (!treeSha || !baseBranch || !baseCommit || !targetDir || !owner) return undefined;
	const inputs = Array.isArray(s.inputs)
		? s.inputs
				.filter(
					(item): item is { id: string; commit: string } =>
						typeof item === "object" &&
						item !== null &&
						typeof (item as Record<string, unknown>).id === "string" &&
						Boolean(((item as Record<string, unknown>).id as string).trim()) &&
						typeof (item as Record<string, unknown>).commit === "string",
				)
				.map((item) => ({ id: item.id.trim(), commit: item.commit.trim() }))
		: [];
	const department = typeof s.department === "string" && s.department.trim() ? s.department.trim() : undefined;
	const subjectId = typeof s.subjectId === "string" && s.subjectId.trim() ? s.subjectId.trim() : undefined;
	const units = Array.isArray(s.units)
		? s.units
				.filter((u): u is string => typeof u === "string" && Boolean(u.trim()))
				.map((u) => u.trim())
		: undefined;
	return {
		treeSha,
		mode,
		baseBranch,
		baseCommit,
		targetDir,
		owner,
		...(department ? { department } : {}),
		inputs,
		...(subjectId ? { subjectId } : {}),
		...(units?.length ? { units } : {}),
	};
}

/** True when a stored entry is a structured reviewer/explorer tree attestation rather than a shell check. */
export function isReviewTreeAttestationEntry(
	entry: Pick<WorktreeVerificationEntry, "source" | "verificationScope" | "command">,
): boolean {
	return (
		entry.source === "reviewer" &&
		entry.verificationScope === "git_tree" &&
		entry.command.trim().toLowerCase().startsWith("review:")
	);
}

export function normalizeVerificationLedgerLenient(raw: unknown, fallbackTaskId: string): WorktreeVerificationLedger | undefined {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	const obj = raw as Record<string, unknown>;
	const taskId = typeof obj.taskId === "string" && obj.taskId.trim() ? obj.taskId.trim() : fallbackTaskId;
	const snapshot = normalizeSnapshotVerificationMeta(obj.snapshot);
	if (!Array.isArray(obj.entries)) return { version: 1, taskId, entries: [], ...(snapshot ? { snapshot } : {}) };
	const entries: WorktreeVerificationEntry[] = [];
	for (const item of obj.entries) {
		if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
		const e = item as Record<string, unknown>;
		if (typeof e.command !== "string" || !e.command.trim()) continue;
		const source = typeof e.source === "string" && VERIFICATION_SOURCE_SET.has(e.source)
			? (e.source as VerificationSource)
			: "worker";
		const verificationScope =
			e.verificationScope === "git_tree" || e.verificationScope === "working_dir"
				? e.verificationScope
				: undefined;
		const isReviewAttestation = isReviewTreeAttestationEntry({
			source,
			verificationScope,
			command: e.command,
		});
		// Legacy ledgers may predate pipe/background rejection; never surface or reuse untrusted shell entries.
		if (!isReviewAttestation && !isTrustworthyVerificationCommand(e.command)) continue;
		if (typeof e.fingerprint !== "string" || !e.fingerprint.trim()) continue;
		if (typeof e.ok !== "boolean") continue;
		const summary = Array.isArray(e.summary)
			? e.summary.filter(
					(s): s is AcceptanceCheckSummaryEntry =>
						typeof s === "object" &&
						s !== null &&
						typeof (s as Record<string, unknown>).name === "string" &&
						typeof (s as Record<string, unknown>).status === "string",
				)
			: undefined;
		entries.push({
			...(typeof e.verificationId === "string" && e.verificationId.trim()
				? { verificationId: e.verificationId.trim() }
				: {}),
			command: e.command.trim(),
			normalizedCommand:
				typeof e.normalizedCommand === "string" && e.normalizedCommand.trim()
					? e.normalizedCommand.trim()
					: normalizeVerificationCommand(e.command),
			relCwd: typeof e.relCwd === "string" && e.relCwd.trim() ? e.relCwd.trim() : ".",
			fingerprint: e.fingerprint.trim(),
			...(typeof e.contentDigest === "string" && e.contentDigest.trim() ? { contentDigest: e.contentDigest.trim() } : {}),
			ok: e.ok,
			exitCode: typeof e.exitCode === "number" || e.exitCode === null ? e.exitCode : null,
			durationMs: typeof e.durationMs === "number" && Number.isFinite(e.durationMs) && e.durationMs >= 0 ? e.durationMs : 0,
			source,
			...(verificationScope ? { verificationScope } : {}),
			...(typeof e.actor === "string" && e.actor.trim() ? { actor: e.actor.trim() } : {}),
			...(summary?.length ? { summary } : {}),
			...(typeof e.errorSnippet === "string" && e.errorSnippet.trim() ? { errorSnippet: e.errorSnippet.trim() } : {}),
			...(typeof e.logPath === "string" && e.logPath.trim() ? { logPath: e.logPath.trim() } : {}),
			...(typeof e.repeatCount === "number" && Number.isFinite(e.repeatCount) && e.repeatCount > 0
				? { repeatCount: Math.floor(e.repeatCount) }
				: {}),
			...(typeof e.repeatDurationMs === "number" && Number.isFinite(e.repeatDurationMs) && e.repeatDurationMs > 0
				? { repeatDurationMs: Math.floor(e.repeatDurationMs) }
				: {}),
			...(typeof e.firstAt === "number" && Number.isFinite(e.firstAt) && e.firstAt > 0
				? { firstAt: Math.floor(e.firstAt) }
				: {}),
			at: typeof e.at === "number" && Number.isFinite(e.at) && e.at > 0 ? Math.floor(e.at) : 0,
		});
	}
	return { version: 1, taskId, entries: entries.slice(-MAX_VERIFICATION_ENTRIES), ...(snapshot ? { snapshot } : {}) };
}

/**
 * Look up a reusable passing verification entry matching the exact normalized command, relative cwd,
 * and live SHA-256 worktree content fingerprint. Any file/diff/lockfile edit changes `liveFingerprint`,
 * automatically invalidating prior passes.
 */
export function findReusableVerificationPass(
	entries: readonly WorktreeVerificationEntry[] | undefined,
	command: string,
	liveFingerprint: string | undefined,
	relCwd = ".",
): WorktreeVerificationEntry | undefined {
	if (!entries?.length || !liveFingerprint) return undefined;
	const norm = normalizeVerificationCommand(command);
	if (!norm || !isTrustworthyVerificationCommand(command)) return undefined;
	let best: WorktreeVerificationEntry | undefined;
	for (const entry of entries) {
		if (!entry.ok) continue;
		if (!isTrustworthyVerificationCommand(entry.command)) continue;
		if (entry.fingerprint !== liveFingerprint) continue;
		if (entry.normalizedCommand !== norm) continue;
		if (entry.relCwd !== relCwd) continue;
		if (!best || entry.at >= best.at) best = entry;
	}
	return best;
}

function formatAgeCompact(ms: number): string {
	const sec = Math.max(0, Math.floor(ms / 1_000));
	if (sec < 60) return `${sec}s`;
	const min = Math.floor(sec / 60);
	if (min < 60) return `${min}m${sec % 60 ? `${sec % 60}s` : ""}`;
	const hr = Math.floor(min / 60);
	return `${hr}h${min % 60 ? `${min % 60}m` : ""}`;
}

function shortFingerprint(fp: string): string {
	return fp.length > 12 ? `${fp.slice(0, 12)}…` : fp;
}

function shortCommandLabel(command: string): string {
	const norm = normalizeVerificationCommand(command);
	return norm.length > 38 ? `${norm.slice(0, 37)}…` : norm;
}

/**
 * Split a declared check on unquoted shell step operators (`;`, `&&`, `||`, `|`, newline) into its
 * individual commands so compound declared checks can be matched against individually recorded trusted
 * runs without breaking quoted patterns such as `vitest run -t "foo|bar"`.
 */
function splitDeclaredCheckSteps(check: string): string[] {
	const steps: string[] = [];
	let current = "";
	// 0 = unquoted, 1 = single-quoted, 2 = double-quoted
	let quote = 0;
	const flush = (): void => {
		const norm = normalizeVerificationCommand(current);
		if (norm) steps.push(norm);
		current = "";
	};
	for (let i = 0; i < check.length; i++) {
		const ch = check[i]!;
		const next = check[i + 1];
		if (quote === 1) {
			current += ch;
			if (ch === "'") quote = 0;
			continue;
		}
		if (ch === "\\" && next !== undefined) {
			current += ch + next;
			i += 1;
			continue;
		}
		if (quote === 2) {
			current += ch;
			if (ch === '"') quote = 0;
			continue;
		}
		if (ch === "'") {
			quote = 1;
			current += ch;
			continue;
		}
		if (ch === '"') {
			quote = 2;
			current += ch;
			continue;
		}
		if (ch === "\n" || ch === ";") {
			flush();
			continue;
		}
		if ((ch === "|" && next === "|") || (ch === "&" && next === "&")) {
			flush();
			i += 1;
			continue;
		}
		if (ch === "|") {
			flush();
			continue;
		}
		current += ch;
	}
	flush();
	return steps;
}

export interface FormatVerificationBlockOptions {
	entries: readonly WorktreeVerificationEntry[];
	/** Live SHA-256 content fingerprint of the worktree; entries with a different fingerprint are treated as `STALE`. */
	liveFingerprint?: string;
	/** Optional declared `acceptance.checks` list so unrun / stale required checks are explicitly surfaced. */
	requiredChecks?: readonly string[];
	now?: number;
	/** When `true` (e.g. reviewer context injection), omit stale entries and only list checks currently valid for `liveFingerprint`. */
	validOnly?: boolean;
	/** When `true`, collapse stale non-required entries into one compact count line instead of expanding every prior run. */
	collapseStale?: boolean;
	/** Optional header override (defaults to `"[Verification]"`). */
	header?: string;
}

/**
 * Render a concise `[Verification]` summary block bound to the worktree's content fingerprint.
 * Returns `""` when there are neither valid/stale entries nor required checks to display.
 */
export function formatVerificationBlock(options: FormatVerificationBlockOptions): string {
	const now = options.now ?? Date.now();
	const liveFp = options.liveFingerprint?.trim() || undefined;
	const required = (options.requiredChecks ?? []).map(normalizeVerificationCommand).filter(Boolean);
	const byKey = new Map<string, WorktreeVerificationEntry>();
	for (const entry of options.entries) {
		if (!isTrustworthyVerificationCommand(entry.command)) continue;
		const key = `${entry.relCwd}\0${entry.normalizedCommand}`;
		const prev = byKey.get(key);
		if (!prev || entry.at >= prev.at) byKey.set(key, entry);
	}

	const rows: Array<[label: string, value: string]> = [];
	const renderedKeys = new Set<string>();
	let collapsedStaleCount = 0;

	const pushEntryRows = (entry: WorktreeVerificationEntry, requiredMark: boolean): void => {
		const isFresh = !liveFp || entry.fingerprint === liveFp;
		if (!isFresh && options.validOnly) return;
		const age = entry.at > 0 ? `${formatAgeCompact(Math.max(0, now - entry.at))} ago` : "";
		const srcTag = entry.actor ? `${entry.source}:${entry.actor}` : entry.source;
		const meta = [age, srcTag].filter(Boolean).join(", ");
		const metaPart = meta ? ` · ${meta}` : "";

		if (!isFresh) {
			if (options.collapseStale && !requiredMark) {
				collapsedStaleCount += 1;
				return;
			}
			const label = shortCommandLabel(entry.command);
			rows.push([label, `STALE (worktree changed${meta ? `; was ${entry.ok ? "PASS" : "FAIL"} ${meta}` : ""})`]);
			return;
		}

		if (entry.summary && entry.summary.length > 0) {
			for (const s of entry.summary) {
				const statusText = entry.ok
					? s.status.toUpperCase().startsWith("PASS")
						? `${s.status}${metaPart}`
						: `PASS · ${s.status}${metaPart}`
					: `${s.status}${metaPart}`;
				rows.push([s.name, statusText]);
			}
			return;
		}

		const label = shortCommandLabel(entry.command);
		const prefix = requiredMark ? "" : "";
		rows.push([
			`${prefix}${label}`,
			entry.ok ? `PASS${metaPart}` : `FAIL (exit ${entry.exitCode ?? "?"})${metaPart}`,
		]);
	};

	// Index recorded runs by normalized command across every relCwd so a declared check matches records
	// captured from a subdirectory as well as from the worktree root.
	const byNorm = new Map<string, Array<{ key: string; entry: WorktreeVerificationEntry }>>();
	for (const [key, entry] of byKey) {
		const list = byNorm.get(entry.normalizedCommand);
		if (list) list.push({ key, entry });
		else byNorm.set(entry.normalizedCommand, [{ key, entry }]);
	}
	// Prefer the run bound to the live content fingerprint, then the newest run.
	const pickMatch = (norm: string): { key: string; entry: WorktreeVerificationEntry } | undefined => {
		const list = byNorm.get(norm);
		if (!list?.length) return undefined;
		return list.reduce((best, cand) => {
			if (liveFp) {
				const candFresh = cand.entry.fingerprint === liveFp;
				const bestFresh = best.entry.fingerprint === liveFp;
				if (candFresh !== bestFresh) return candFresh ? cand : best;
			}
			return cand.entry.at >= best.entry.at ? cand : best;
		});
	};
	// Suppress duplicate rows: every recorded run of a satisfied command is consumed by its declared check.
	const markRendered = (norm: string): void => {
		for (const [key, entry] of byKey) {
			if (entry.normalizedCommand === norm) renderedKeys.add(key);
		}
	};

	// 1) Declared acceptance checks first (preserving declaration order)
	for (const reqCmd of required) {
		// Compound checks (`&&`, `;`, `||`, pipes, …) can never be recorded as one trusted run,
		// so match them against their individually recorded steps instead of always reporting NOT RUN.
		const steps = splitDeclaredCheckSteps(reqCmd);
		const matches = steps.map((step) => pickMatch(step));
		const matchedCount = matches.filter(Boolean).length;
		if (matchedCount === 0) {
			if (!options.validOnly) rows.push([shortCommandLabel(reqCmd), "NOT RUN"]);
			continue;
		}
		const allStepsRecorded = matchedCount === steps.length;
		const allFresh = matches.every((m) => m && (!liveFp || m.entry.fingerprint === liveFp));
		const allOk = matches.every((m) => m?.entry.ok);
		if (
			steps.length > 1 &&
			allStepsRecorded &&
			allFresh &&
			allOk &&
			matches.every((m) => !m?.entry.summary?.length)
		) {
			// Every step of the compound check passed on the live content → one aggregate row.
			const latest = matches.reduce((a, b) => ((b?.entry.at ?? 0) > (a?.entry.at ?? 0) ? b : a))!.entry;
			for (const step of steps) markRendered(step);
			const srcTag = latest.actor ? `${latest.source}:${latest.actor}` : latest.source;
			const age = latest.at > 0 ? `${formatAgeCompact(Math.max(0, now - latest.at))} ago` : "";
			const meta = [age, srcTag].filter(Boolean).join(", ");
			rows.push([shortCommandLabel(reqCmd), `PASS${meta ? ` · ${meta}` : ""}`]);
			continue;
		}
		// Partial / failed / stale / summarized: render step-by-step so missing steps stay visible.
		for (const [i, step] of steps.entries()) {
			const match = matches[i];
			if (match) {
				if (renderedKeys.has(match.key)) continue;
				markRendered(step);
				pushEntryRows(match.entry, true);
			} else if (!options.validOnly) {
				rows.push([shortCommandLabel(step), "NOT RUN"]);
			}
		}
	}

	// 2) Additional observed verification checks (sorted newest-first)
	const extras = [...byKey.entries()]
		.filter(([k]) => !renderedKeys.has(k))
		.map(([, entry]) => entry)
		.sort((a, b) => b.at - a.at);
	for (const entry of extras) {
		pushEntryRows(entry, false);
	}

	if (collapsedStaleCount > 0) {
		rows.push([
			"prior stale",
			`${collapsedStaleCount} stale ${collapsedStaleCount === 1 ? "run" : "runs"} (pass detail="full" to expand)`,
		]);
	}

	if (rows.length === 0) return "";

	const lines: string[] = [options.header ?? "[Verification]"];
	if (liveFp) {
		lines.push(`  Content fingerprint: ${shortFingerprint(liveFp)}`);
	}
	const width = Math.max(12, ...rows.map(([l]) => l.length + 2));
	for (const [label, value] of rows) {
		lines.push(`  ${label.padEnd(width)}${value}`);
	}
	return lines.join("\n");
}
