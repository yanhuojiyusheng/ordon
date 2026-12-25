/**
 * Shared shell-aware `git push` guard.
 *
 * One detector feeds every "never git push" enforcement point (acceptance checks, verification
 * trust classification, and bg_task command validation) so the three guards can never drift apart
 * again. Zero non-`node:*` dependencies so strip-types rack modules can import it directly.
 *
 * Covered bypass shapes:
 * - git global options with values, both `=` and separate-argument forms (`-c k=v`, `-C dir`,
 *   `--git-dir dir`, `--git-dir=dir`, `--work-tree`, `--namespace`, `--super-prefix`,
 *   `--config-env`, `--exec-path`, ...) and no-value global options (`--no-pager`, `--bare`, `-p`,
 *   `--paginate`, `--no-replace-objects`, `--literal-pathspecs`, ...) in any combination, plus
 *   inline `-c alias.<name>=<value>` aliases expanded to `push` (including shell aliases and
 *   chained/global-option alias values, with recursion bounded);
 * - rewritten command names and subcommands (`/usr/bin/git`, `C:\Program Files\Git\bin\git.exe`,
 *   `git.exe`, `"git"`, `'git'`, `"gi"t`, `g\it`, `git "push"`, `git p\ush`), plus ANSI-C
 *   quoting (`$'git'`, `$'p\x75sh'` with escape decoding) and locale quoting (`$"push"`), including
 *   concatenated fragments (`g$'it'`, `g$"it"`);
 * - leading env assignments and wrapper prefixes (`KEY=VAL`, `env`, `env -u FOO`, `command -p`,
 *   `exec`, `nohup`, `sudo ...`, `time`, `timeout`, `nice`, `setsid`, `stdbuf`, `ionice`, `xargs`,
 *   `chrt`, `taskset`, `watch`), `find -exec`/`-execdir`/`-ok`/`-okdir`, compound commands separated
 *   by `;` `&&` `||` `|` `&` newline, nested shell `-c` strings, PowerShell
 *   `-EncodedCommand`/`-e` opaque payloads (fail-closed), and command/process substitutions
 *   (`$(...)` including nesting, backticks, `<( )`, `>( )`) outside single quotes — single-quoted
 *   substitutions do not expand in POSIX shells; an uninferable substitution in git subcommand or
 *   command-head position fails closed (`git $(cat f)`, `$(cat f) push`, `"$(cat f)" push`).
 *
 * Normal commands stay unaffected: `git status`, `git diff`, `git log --grep=push`,
 * `git commit -m "push"`, `echo "git push"`, `rg "git push"`, `KEY=VAL pnpm test`, etc.
 */

import {
	AWK_COMMAND_NAMES,
	analyzeDynamicScriptCommand,
	COREPACK_OPTS_WITH_VALUE,
	commandBasename as rawCommandBasename,
	consumeHeredocBody,
	decodeAnsiCEscapes,
	extractLauncherShellPayload,
	extractUnquotedHeredocSubstitutions,
	EXPLICIT_COMMAND_LAUNCHERS,
	findAnsiCQuoteEnd,
	firstPositionalIndex,
	type HeredocSpec,
	ifsExpansionEnd,
	isExplicitCommandLauncher,
	isPosixShellExecutable,
	isPwshExecutable,
	isShellPayloadLauncher,
	isVariableExpansionStart,
	LAUNCH_SUBCOMMANDS,
	LAUNCHER_OPTS_WITH_VALUE,
	managerOptionsWithValue,
	PACKAGE_MANAGER_NAMES,
	PASSIVE_HEADS,
	POSIX_SHELL_BINARIES,
	SED_COMMAND_NAMES,
	scriptPayloadMayBeDynamic,
	parseHeredocOperator,
	parsePosixShellArgs,
	parsePwshArgs,
	redirectOperatorEnd,
	splitRedirectGlueTokens as splitRedirectGlue,
	SUBCOMMAND_COMMAND_LAUNCHERS,
} from "./shell-lex.ts";

/** Placeholder substituted for a command substitution inside the outer segment so its inner spaces never split the outer word. */
const SUBSTITUTION_PLACEHOLDER = "__shell_substitution__";

/** Characters that separate simple commands outside quotes; `&&`/`||` split into empty segments harmlessly. */
const SEGMENT_SEPARATORS = new Set([";", "&", "|", "\n"]);

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Shell control keywords that can precede the command word in a segment (`then git push`, `do ...`, `! git push`). */
const SHELL_KEYWORDS = new Set(["then", "do", "else", "elif", "if", "while", "until", "!", "{", "}", "(", ")"]);
/** Internal marker for a backslash-escaped `$` already resolved by an outer shell: literal `$` for a nested command string. */
const ESCAPED_DOLLAR_MARK = "\u0001";
/** Internal marker for a `$` inside single quotes: shell-literal text that must never be expanded. */
const SINGLE_QUOTED_DOLLAR_MARK = "\u0002";
/** Internal marker for a literal backslash-escaped `$` carried in command text: keep the escape in a nested command string. */
const LITERAL_ESCAPED_DOLLAR_MARK = "\u0003";
/** Internal marker for a command substitution inside double quotes: its output stays a single word (no word splitting). */
const QUOTED_SUBSTITUTION_MARK = "\u0008";
/** Internal marker for a process substitution (`<(cmd)` / `>(cmd)`): it yields a stream, not command text. */
const PROCESS_SUBSTITUTION_MARK = "\u0004";
/** Internal marker for an unknown word supplied by `xargs` stdin or an `-I` placeholder. */
const XARGS_UNKNOWN_MARK = "\u0005";
/** Internal prefix marking a token that contains an unquoted variable expansion (may undergo IFS word splitting). */
const UNQUOTED_VAR_MARK = "\u0006";
/** Internal prefix marking a token that contains only double-quoted variable expansion(s) (cannot word-split). */
const QUOTED_VAR_MARK = "\u0007";

function hasAnyVarMark(token: string): boolean {
	return token.includes(UNQUOTED_VAR_MARK) || token.includes(QUOTED_VAR_MARK);
}

function stripVarMarks(token: string): string {
	return token.replaceAll(UNQUOTED_VAR_MARK, "").replaceAll(QUOTED_VAR_MARK, "");
}

/** git global options that consume a following value (or an attached `=`/glued short-option value). */
const GIT_GLOBAL_VALUE_OPTIONS = new Set([
	"-c",
	"-C",
	"--git-dir",
	"--work-tree",
	"--namespace",
	"--super-prefix",
	"--exec-path",
	"--config-env",
	"--attr-source",
	"--list-cmds",
]);
/** Short git global options whose value may be glued to the flag (`-ck=v`, `-C/path`). */
const GIT_GLOBAL_ATTACHED_PREFIXES = ["-c", "-C"];
/** `env` options that consume a following value. */
const ENV_VALUE_OPTIONS = new Set(["-u", "--unset", "-C", "--chdir"]);
/** `xargs` options that consume a following value. */
const XARGS_VALUE_OPTIONS = new Set([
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
]);
/** `sudo` options that consume a following value. */
const SUDO_VALUE_OPTIONS = new Set([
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
]);

/** Coalesce an unquoted Windows drive path to `git`/`git-lfs` (e.g. `C:\Program Files\Git\bin\git.exe`) into one shell word. */
function coalesceWindowsGitPaths(command: string): string {
	return command.replace(
		/(?<!["'])[A-Za-z]:\\[^"'`;|&()<>\n]*?\\git(?:-lfs)?(?:\.exe)?(?=[\s;|&)]|$)/gi,
		(match) => `"${match}"`,
	);
}

/** Extract the balanced `$(...)` body starting right after `$(`; returns the inner text and the index just past `)`. */
function extractParenSubstitution(input: string, from: number): { inner: string; end: number } {
	let depth = 1;
	let quote = 0;
	let atWordStart = true;
	for (let i = from; i < input.length; i++) {
		const ch = input[i]!;
		const next = input[i + 1];
		if (quote === 1) {
			if (ch === "'") quote = 0;
			continue;
		}
		if (quote === 0 && atWordStart && ch === "#") {
			// A word-start `#` comments through the newline; parentheses/quotes inside it must not affect the scan.
			const lineEnd = input.indexOf("\n", i);
			i = lineEnd === -1 ? input.length : lineEnd - 1;
			continue;
		}
		if (ch === "\\" && next !== undefined) {
			if (next !== "\n") atWordStart = false;
			i++;
			continue;
		}
		if (quote === 2) {
			if (ch === '"') quote = 0;
			continue;
		}
		if (ch === "$" && next === "'") {
			const end = findAnsiCQuoteEnd(input, i + 1);
			i = end < input.length ? end : input.length - 1;
			atWordStart = false;
			continue;
		}
		if (ch === "'") {
			quote = 1;
			atWordStart = false;
			continue;
		}
		if (ch === '"') {
			quote = 2;
			atWordStart = false;
			continue;
		}
		if (ch === "(") {
			depth += 1;
			atWordStart = true;
			continue;
		}
		if (ch === ")") {
			depth -= 1;
			if (depth === 0) return { inner: input.slice(from, i), end: i + 1 };
			atWordStart = true;
			continue;
		}
		atWordStart =
			ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === ";" || ch === "|" || ch === "&";
	}
	return { inner: input.slice(from), end: input.length };
}

/** Extract a backtick substitution body starting right after the opening backtick. */
function extractBacktickSubstitution(input: string, from: number): { inner: string; end: number } {
	let inner = "";
	for (let i = from; i < input.length; i++) {
		const ch = input[i]!;
		const next = input[i + 1];
		if (ch === "\\" && next !== undefined) {
			inner += ch + next;
			i++;
			continue;
		}
		if (ch === "`") return { inner, end: i + 1 };
		inner += ch;
	}
	return { inner, end: input.length };
}

/**
 * Split `input` into simple-command segments on unquoted separators and collect command-substitution
 * bodies (`$(...)`, backticks) found outside single quotes (unquoted and inside double quotes alike).
 */
function scanShell(input: string): {
	segments: string[];
	pipedSegments: boolean[];
	substitutions: Array<{ body: string; process: boolean; segmentIndex: number }>;
} {
	const segments: string[] = [];
	const pipedSegments: boolean[] = [];
	const substitutions: Array<{ body: string; process: boolean; segmentIndex: number }> = [];
	const pendingHeredocs: HeredocSpec[] = [];
	let current = "";
	let nextPiped = false;
	let atWordStart = true;
	// 0 = outside quotes, 1 = inside single quotes (fully literal), 2 = inside double quotes.
	let quote = 0;
	for (let i = 0; i < input.length; i++) {
		const ch = input[i]!;
		const next = input[i + 1];
		if (quote === 0 && atWordStart && ch === "#") {
			// An unquoted `#` at the start of a word opens a comment through (not including) the newline.
			// Skip it lexically so quotes, backslashes and substitutions inside it cannot swallow the next line.
			const lineEnd = input.indexOf("\n", i);
			i = lineEnd === -1 ? input.length : lineEnd - 1;
			continue;
		}
		if (quote === 1) {
			current += ch;
			if (ch === "'") quote = 0;
			continue;
		}
		if (quote === 0 && ch === "$" && next === "'") {
			// ANSI-C strings keep backslash-escaped quotes inside and never contain live substitutions or separators.
			const end = findAnsiCQuoteEnd(input, i + 1);
			const sliceEnd = end < input.length ? end + 1 : input.length;
			current += input.slice(i, sliceEnd);
			atWordStart = false;
			i = end < input.length ? end : input.length - 1;
			continue;
		}
		if (ch === "\\" && next !== undefined) {
			if (next === "\n") {
				i++;
				continue;
			}
			current += ch + next;
			atWordStart = false;
			i++;
			continue;
		}
		if (quote === 2) {
			if (ch === '"') {
				quote = 0;
				current += ch;
				atWordStart = false;
				continue;
			}
		} else if (ch === "'") {
			quote = 1;
			current += ch;
			atWordStart = false;
			continue;
		} else if (ch === '"') {
			quote = 2;
			current += ch;
			atWordStart = false;
			continue;
		}
		if (ch === "$" && next === "(") {
			const found = extractParenSubstitution(input, i + 2);
			substitutions.push({ body: found.inner, process: false, segmentIndex: segments.length });
			current += (quote === 2 ? QUOTED_SUBSTITUTION_MARK : "") + SUBSTITUTION_PLACEHOLDER;
			atWordStart = false;
			i = found.end - 1;
			continue;
		}
		if (quote === 0 && (ch === "<" || ch === ">") && next === "(") {
			// Process substitution (`<(cmd)` / `>(cmd)`) runs its body only outside quotes; inside "..." it is literal text.
			// Its output is a stream/file path, not command text, so keep a distinct marker token for fail-closed shell checks.
			const found = extractParenSubstitution(input, i + 2);
			substitutions.push({ body: found.inner, process: true, segmentIndex: segments.length });
			current += ` ${PROCESS_SUBSTITUTION_MARK} `;
			atWordStart = false;
			i = found.end - 1;
			continue;
		}
		if (ch === "`") {
			const found = extractBacktickSubstitution(input, i + 1);
			substitutions.push({ body: found.inner, process: false, segmentIndex: segments.length });
			current += (quote === 2 ? QUOTED_SUBSTITUTION_MARK : "") + SUBSTITUTION_PLACEHOLDER;
			atWordStart = false;
			i = found.end - 1;
			continue;
		}
		if (quote === 0 && ch === "<" && next === "<" && input[i + 2] === "<") {
			// Here-string redirection (`<<<`): consume the whole operator as ordinary text so the
			// second `<` is not misread as a `<<` heredoc opener.
			current += "<<<";
			atWordStart = false;
			i += 2;
			continue;
		}
		if (quote === 0 && ch === "<" && next === "<" && input[i + 2] !== "<") {
			// POSIX heredoc redirection (`<<EOF`, `<<'EOF'`, `<<-EOF`, etc.).
			// Keep the operator and delimiter inside `current` so stdin-shell checks (`sh <<'EOF'`) still fail closed.
			const parsed = parseHeredocOperator(input, i);
			if (parsed) {
				current += input.slice(i, parsed.end);
				pendingHeredocs.push(parsed.spec);
				atWordStart = false;
				i = parsed.end - 1;
				continue;
			}
		}
		if (quote === 0 && SEGMENT_SEPARATORS.has(ch)) {
			segments.push(current);
			pipedSegments.push(nextPiped);
			const trimmedCurrent = current.trim();
			const keepPipeAcrossNewline =
				ch === "\n" && nextPiped && (trimmedCurrent === "" || trimmedCurrent.startsWith("#"));
			current = "";
			atWordStart = true;
			if (ch === "|") {
				// A single `|` (including `|&`) feeds the next command's stdin; `||` is a conditional list.
				nextPiped = input[i - 1] !== "|" && input[i + 1] !== "|";
			} else if (ch === "&" && input[i - 1] === "|") {
				// Second character of `|&`: keep feeding the next command through the pipe.
				nextPiped = true;
			} else if (keepPipeAcrossNewline) {
				// A line ending in `|`/`|&` continues the pipeline across bare newlines (and blank lines).
				nextPiped = true;
			} else {
				nextPiped = false;
			}
			if (ch === "\n" && pendingHeredocs.length > 0) {
				let bodyPos = i + 1;
				for (const spec of pendingHeredocs.splice(0)) {
					const consumed = consumeHeredocBody(input, bodyPos, spec);
					if (!spec.quoted) {
						for (const sub of extractUnquotedHeredocSubstitutions(consumed.body)) {
							substitutions.push({ body: sub, process: false, segmentIndex: segments.length - 1 });
						}
					}
					bodyPos = consumed.end;
				}
				i = bodyPos - 1;
			}
			continue;
		}
		current += ch;
		if (quote === 0) atWordStart = ch === " " || ch === "\t" || ch === "\r";
	}
	segments.push(current);
	pipedSegments.push(nextPiped);
	return { segments, pipedSegments, substitutions };
}

/**
 * POSIX-style word splitter aware of quotes and backslash escapes; an unterminated quote simply yields
 * the tokens collected so far (the prefix the shell would have parsed before the syntax error).
 */
function tokenizeSegment(segment: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let inToken = false;
	let tokenHasUnquotedVar = false;
	let tokenHasQuotedVar = false;
	let quote = 0;
	const flushToken = (): void => {
		if (!inToken) return;
		const prefix = tokenHasUnquotedVar ? UNQUOTED_VAR_MARK : tokenHasQuotedVar ? QUOTED_VAR_MARK : "";
		tokens.push(prefix ? `${prefix}${current}` : current);
		current = "";
		inToken = false;
		tokenHasUnquotedVar = false;
		tokenHasQuotedVar = false;
	};
	for (let i = 0; i < segment.length; i++) {
		const ch = segment[i]!;
		const next = segment[i + 1];
		if (quote === 1) {
			if (ch === "'") quote = 0;
			else current += ch;
			continue;
		}
		if (quote === 2) {
			if (ch === "\\") {
				if (next === undefined) break;
				if (next === "\n") {
					i++;
					continue;
				}
				if (next === "$") current += ESCAPED_DOLLAR_MARK;
				else if (next === '"' || next === "\\" || next === "`") current += next;
				else current += ch + next;
				i++;
				continue;
			}
			if (ch === '"') quote = 0;
			else {
				if (ch === "$" && isVariableExpansionStart(segment, i)) tokenHasQuotedVar = true;
				current += ch;
			}
			continue;
		}
		if (ch === "$" && next === "'") {
			const end = findAnsiCQuoteEnd(segment, i + 1);
			current += decodeAnsiCEscapes(segment.slice(i + 2, end));
			inToken = true;
			i = end < segment.length ? end : segment.length - 1;
			continue;
		}
		if (ch === "$" && next === '"') {
			// Bash locale strings `$"…"` are double quotes with a translation layer; the `$` disappears from the word.
			quote = 2;
			inToken = true;
			i++;
			continue;
		}
		if (ch === "$") {
			const ifsEnd = ifsExpansionEnd(segment, i);
			if (ifsEnd >= 0) {
				// Unquoted `$IFS` / `${IFS}` (and its simple slice forms) expands to whitespace and undergoes word
				// splitting, so it separates words exactly like a space (`git${IFS}push` runs `git push`).
				flushToken();
				i = ifsEnd;
				continue;
			}
			if (isVariableExpansionStart(segment, i)) tokenHasUnquotedVar = true;
		}
		if (ch === "\\") {
			if (next === undefined) break;
			if (next === "\n") {
				i++;
				continue;
			}
			current += next === "$" ? ESCAPED_DOLLAR_MARK : next;
			inToken = true;
			i++;
			continue;
		}
		if (ch === "'") {
			quote = 1;
			inToken = true;
			continue;
		}
		if (ch === '"') {
			quote = 2;
			inToken = true;
			continue;
		}
		if (ch === "<" || ch === ">") {
			// Split redirection operators out of glued words (`git push>/dev/null`, `2>>out`) so the
			// command words before them stay intact; a leading fd digit stays glued to the operator.
			const opEnd = redirectOperatorEnd(segment, i);
			const op = segment.slice(i, opEnd + 1);
			if (inToken && /^\d+$/.test(current)) {
				tokens.push(current + op);
				current = "";
				inToken = false;
				tokenHasUnquotedVar = false;
				tokenHasQuotedVar = false;
			} else {
				flushToken();
				tokens.push(op);
			}
			i = opEnd;
			continue;
		}
		if (ch === "(" || ch === ")") {
			flushToken();
			tokens.push(ch);
			continue;
		}
		if (/\s/.test(ch)) {
			flushToken();
			continue;
		}
		current += ch;
		inToken = true;
	}
	flushToken();
	return tokens;
}

/** Basename of a command word (handling `/` and `\` separators), lowercased, with a trailing `.exe` stripped. */
function commandBasename(word: string): string {
	return rawCommandBasename(word, { stripExe: true });
}

function hasUnknownOrProcSub(word: string | undefined): boolean {
	return word !== undefined && (word.includes(XARGS_UNKNOWN_MARK) || word.includes(PROCESS_SUBSTITUTION_MARK));
}

/**
 * Inspect a `pwsh`/`powershell` invocation: delegate option/redirection parsing to the shared `parsePwshArgs`,
 * inspect command payloads recursively, and fail closed on unknown markers or stdin-sourced scripts.
 */
function pwshRunsGitPush(rest: readonly string[], pipedIn: boolean, depth: number, inheritedGitEnv?: GitEnvConfig, aliasState?: GitAliasState): boolean {
	const parsed = parsePwshArgs(rest, { normalizeWord: stripVarMarks });
	// `-EncodedCommand` (and its abbreviations) carries an opaque UTF-16LE base64 script; fail closed.
	if (parsed.encodedCommand) return true;
	if (parsed.isFileFlag) {
		if (hasUnknownOrProcSub(parsed.scriptWord?.word)) return true;
		return !parsed.scriptOperand && (parsed.stdinSource || pipedIn);
	}
	if (parsed.sawCommandFlag) {
		const parts = parsed.commandParts ?? (parsed.commandString ? [parsed.commandString] : []);
		if (parts.some((part) => hasUnknownOrProcSub(part.word))) return true;
		const payload = parsed.commandString?.word ?? "";
		if (!payload) return false;
		return commandContainsGitPush(payload, depth + 1, inheritedGitEnv, aliasState);
	}
	if (hasUnknownOrProcSub(parsed.scriptWord?.word)) return true;
	return !parsed.scriptOperand && (parsed.stdinSource || pipedIn);
}

/** Quote shell tokens so re-scanning them yields the same simple-command words. */
function joinShellTokens(tokens: readonly string[]): string {
	return tokens
		.map((token) => stripVarMarks(token))
		.map((token) => `'${token.replace(/'/g, "'\\''")}'`)
		.join(" ");
}

/** Best-effort output for one trivial `echo`/`printf` simple command, including whether it ends with a newline. */
function inferSimpleCommandOutput(body: string): { text: string; newline: boolean } | undefined {
	const tokens = tokenizeSegment(body);
	const command = tokens[0] === undefined ? undefined : commandBasename(tokens[0]);
	if (command === "echo") {
		let index = 1;
		let interpretEscapes = false;
		let trailingNewline = true;
		while (index < tokens.length && /^-[neE]+$/.test(tokens[index]!)) {
			const cluster = tokens[index]!;
			// Bash `echo` parses clustered short options left to right: `-Ee` ends escape-on, `-eE` off.
			for (const letter of cluster.slice(1)) {
				if (letter === "e") interpretEscapes = true;
				else if (letter === "E") interpretEscapes = false;
				else if (letter === "n") trailingNewline = false;
			}
			index += 1;
		}
		const text = tokens.slice(index).join(" ");
		return { text: interpretEscapes ? decodeAnsiCEscapes(text, { truncateAtC: true }) : text, newline: trailingNewline };
	}
	if (command === "printf") {
		let formatIndex = 1;
		if (tokens[formatIndex] === "--") formatIndex += 1;
		const format = tokens[formatIndex];
		if (format === undefined) return undefined;
		return { text: renderPrintfFormat(format, tokens.slice(formatIndex + 1)), newline: false };
	}
	return undefined;
}

const MAX_SUBSTITUTION_INFER_DEPTH = 16;

/**
 * Best-effort output for trivial `echo`/`printf` substitutions so nested `-c` strings can be re-scanned.
 * A compound body (`$(echo -n pu; echo sh)`) concatenates the inferred output of every simple command;
 * unknown commands, pipelines and conditionals leave the output unknown, and a body that is itself one
 * substitution (`$($(echo ok))`) propagates the inner inferred text up to a bounded infer depth.
 */
function inferSubstitutionOutput(body: string, depth = 0): string | undefined {
	if (depth > MAX_SUBSTITUTION_INFER_DEPTH) return undefined;
	const scanned = scanShell(body);
	if (scanned.substitutions.some((substitution) => substitution.process)) return undefined;
	if (scanned.pipedSegments.some((piped) => piped) || body.includes("||")) return undefined;
	const outputs = scanned.substitutions.map((substitution) => inferSubstitutionOutput(substitution.body, depth + 1));
	const loneSegment = scanned.segments.length === 1 ? scanned.segments[0]! : undefined;
	if (
		loneSegment !== undefined &&
		scanned.substitutions.length === 1 &&
		loneSegment.trim().replaceAll(QUOTED_SUBSTITUTION_MARK, "") === SUBSTITUTION_PLACEHOLDER
	) {
		// In bash, `$($(echo echo push))` runs the inner command (`echo echo push` -> `echo push`) and then
		// executes the resulting text as the outer command (`echo push` -> `push`). Evaluate the inner command
		// text first; only propagate a lone bare identifier (e.g. `ok` in nested `$(...$(echo ok)...)`) when
		// it is not itself a known emitter, and fail closed (`undefined`) on multi-word/complex commands.
		const innerCommand = outputs[0];
		if (innerCommand === undefined) return undefined;
		const evaluated = inferSubstitutionOutput(innerCommand, depth + 1);
		if (evaluated !== undefined) return evaluated;
		const trimmedInner = innerCommand.trim();
		return /^[A-Za-z0-9_-]+$/.test(trimmedInner) ? trimmedInner : undefined;
	}
	const restored = restoreSubstitutionPlaceholders(scanned.segments, scanned.substitutions, outputs);
	let out = "";
	for (const segment of restored) {
		if (segment.trim() === "") continue;
		const output = inferSimpleCommandOutput(segment);
		if (output === undefined) return undefined;
		out += output.text + (output.newline ? "\n" : "");
	}
	return out.replace(/\n+$/, "");
}

/**
 * A full printf conversion: optional `N$` position, `[-+ #0]` flags, `*`/numeric width, optional `.*`/
 * numeric precision, then the conversion character.
 */
const PRINTF_CONVERSION = /^%(?:(\d+)\$)?([-+ #0]*)(\*|\d+)?(?:\.(\*|\d+))?([sbqdiouxXfFeEgGc])/;

/**
 * Approximate POSIX/bash `printf`: the format string is reused until its arguments are exhausted, `%q`
 * shell-quotes an argument, `%b` decodes escapes (truncating at `\c`), `%%` consumes nothing, and
 * `N$` positions plus `*` width/precision consume the arguments real printf would consume. Unparsable
 * conversions degrade to a literal `%` and consume nothing.
 */
function renderPrintfFormat(rawFormat: string, args: readonly string[]): string {
	const format = decodeAnsiCEscapes(rawFormat, { truncateAtC: true });
	let out = "";
	let next = 0;
	let highest = 0;
	for (;;) {
		const startNext = next;
		const startHighest = highest;
		let consumed = false;
		let text = "";
		for (let i = 0; i < format.length; i += 1) {
			const ch = format[i]!;
			if (ch !== "%") {
				text += ch;
				continue;
			}
			const rest = format.slice(i);
			if (rest.startsWith("%%")) {
				text += "%";
				i += 1;
				continue;
			}
			const match = PRINTF_CONVERSION.exec(rest);
			if (match === null) {
				// Unsupported or malformed: keep the literal `%` and consume no argument.
				text += "%";
				continue;
			}
			const matched = match[0]!;
			const position = match[1];
			const flags = match[2] ?? "";
			const width = match[3];
			const precision = match[4];
			const conversion = match[5]!;
			i += matched.length - 1;
			let cursor = next;
			let widthValue: number | undefined;
			let leftAlign = flags.includes("-");
			if (width === "*") {
				// A `*` width takes its own argument (negative means left-aligned), so the value comes from the next arg.
				const rawWidth = args[next];
				if (rawWidth !== undefined) {
					const parsedWidth = Number.parseInt(rawWidth, 10);
					if (parsedWidth < 0) leftAlign = true;
					widthValue = Math.abs(parsedWidth);
				}
				cursor += 1;
			} else if (width !== undefined) widthValue = Math.abs(Number.parseInt(width, 10));
			if (precision === "*") cursor += 1;
			const targetIndex = position === undefined ? cursor : Number.parseInt(position, 10) - 1;
			if (position === undefined) next = cursor + 1;
			const arg = args[targetIndex];
			if (arg === undefined) continue;
			consumed = true;
			highest = Math.max(highest, targetIndex + 1);
			let value: string;
			if (conversion === "b") value = decodeAnsiCEscapes(arg, { truncateAtC: true });
			else if (conversion === "q") value = joinShellTokens([arg]);
			else value = arg;
			// Left-aligned numeric width materializes padding *after* the value, which can separate
			// words (`printf '%-10s%s' git push` prints `git       push`). One space is equivalent to N spaces
			// for shell tokenization and avoids RangeError/OOM on absurd widths like `%-9999999999s`.
			if (leftAlign && widthValue !== undefined && Number.isFinite(widthValue)) {
				const pad = widthValue - value.length;
				if (pad > 0) value += " ";
			}
			text += value;
		}
		out += text;
		// Stop when nothing was consumed or when replaying the format would consume no *new* argument
		// (`printf '%1$s' a b` re-reads the same position forever otherwise).
		if (!consumed || highest >= args.length) break;
		if (next === startNext && highest === startHighest) break;
	}
	return out;
}

/** Restore each substitution placeholder in segment order with its inferred output (or leave it when unknown). */
function restoreSubstitutionPlaceholders(
	segments: readonly string[],
	substitutions: ReadonlyArray<{ body: string; process: boolean }>,
	precomputedOutputs?: ReadonlyArray<string | undefined>,
): string[] {
	const outputs =
		precomputedOutputs ??
		substitutions.filter((substitution) => !substitution.process).map((substitution) => inferSubstitutionOutput(substitution.body));
	let next = 0;
	return segments.map((segment) => {
		if (!segment.includes(SUBSTITUTION_PLACEHOLDER)) return segment;
		const parts = segment.split(SUBSTITUTION_PLACEHOLDER);
		let restored = parts[0]!;
		for (let index = 1; index < parts.length; index += 1) {
			const output = outputs[next];
			next += 1;
			// A double-quoted substitution leaves its quoting mark on the preceding part so an uninferred
			// output stays recognizable as a single (non-word-splitting) word.
			const quoted = restored.endsWith(QUOTED_SUBSTITUTION_MARK);
			if (quoted) restored = restored.slice(0, -1);
			restored += output ?? `${quoted ? QUOTED_SUBSTITUTION_MARK : ""}${SUBSTITUTION_PLACEHOLDER}`;
			restored += parts[index]!;
		}
		return restored;
	});
}

/** Mask `$` inside single-quoted literal spans so positional expansion never touches them. */
function maskSingleQuotedDollars(command: string): string {
	let out = "";
	let mode: 0 | 1 | 2 = 0;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		const next = command[i + 1];
		if (mode === 1) {
			if (ch === "'") {
				mode = 0;
				out += ch;
			} else out += ch === "$" ? SINGLE_QUOTED_DOLLAR_MARK : ch;
			continue;
		}
		if (mode === 2) {
			if (ch === "\\") {
				out += ch;
				if (next !== undefined) {
					out += next;
					i += 1;
				}
				continue;
			}
			if (ch === '"') mode = 0;
			out += ch;
			continue;
		}
		if (ch === "'") {
			mode = 1;
			out += ch;
			continue;
		}
		if (ch === '"') {
			mode = 2;
			out += ch;
			continue;
		}
		if (ch === "\\") {
			out += ch;
			if (next !== undefined) {
				out += next;
				i += 1;
			}
			continue;
		}
		out += ch;
	}
	return out;
}

/** Substitute shell positional parameters (`$@`, `$*`, `$1`...) into a nested `-c` command string. */
function expandShellPositionals(command: string, args: readonly string[]): string {
	const positional = args.slice(1);
	const quotedAll = positional.map((arg) => joinShellTokens([arg])).join(" ");
	const quotedStar = joinShellTokens([positional.join(" ")]);
	// An outer shell already stripped the backslash from `\$` in unquoted/double-quoted text, so that `$` reaches the
	// nested `-c` shell unescaped and must expand positionals. Only a backslash that survives into the nested command
	// string (outer single quotes `'git \$1'` or outer `"git \\\$1"`), and a `$` inside single quotes, stay literal.
	const masked = maskSingleQuotedDollars(command.replaceAll(ESCAPED_DOLLAR_MARK, "$")).replace(
		/\\\$/g,
		LITERAL_ESCAPED_DOLLAR_MARK,
	);
	let expanded = masked
		.replace(/"\$\{?@\}?"/g, () => quotedAll)
		.replace(/"\$\{?\*\}?"/g, () => quotedStar)
		.replace(/\$\{?[@*]\}?/g, () => quotedAll);
	expanded = expanded.replace(/\$\{(\d+)\}/g, (_match, digits: string) => {
		const index = Number.parseInt(digits, 10);
		return index === 0 ? (args[0] ?? "") : (positional[index - 1] ?? "");
	});
	expanded = expanded.replace(/\$(\d)/g, (_match, digit: string) => {
		const index = Number.parseInt(digit, 10);
		return index === 0 ? (args[0] ?? "") : (positional[index - 1] ?? "");
	});
	return expanded
		.replaceAll(SINGLE_QUOTED_DOLLAR_MARK, "$")
		.replaceAll(LITERAL_ESCAPED_DOLLAR_MARK, "\\$");
}

/**
 * Whether a `--config-env` value (`<name>=<envvar>`) could define a git alias, include external config,
 * or configure an executable command. Git reads the value from the environment, which the guard cannot
 * resolve, and a dynamic expansion can change the config key, so these keys and any dynamic spec fail closed.
 */
function configEnvMayDefineAlias(value: string | undefined): boolean {
	if (value === undefined) return false;
	if (isDynamicToken(value)) return true;
	const eq = value.indexOf("=");
	const key = (eq >= 0 ? value.slice(0, eq) : value).trim();
	return isIncludeConfigKey(key) || isExecutableGitConfigKey(key);
}

/** External config includes can inject arbitrary aliases, so any include path assignment fails closed. */
function isIncludeConfigKey(key: string): boolean {
	return /^include\.path$/i.test(key) || /^includeIf\..*\.path$/i.test(key);
}

function isIncludeConfigArg(arg: string): boolean {
	const eq = arg.indexOf("=");
	return eq > 0 && isIncludeConfigKey(arg.slice(0, eq).trim());
}

const EXECUTABLE_GIT_CONFIG_KEYS = new Set([
	"core.fsmonitor",
	"diff.external",
	"core.sshcommand",
	"credential.helper",
	"core.editor",
	"core.pager",
	"core.hooksPath".toLowerCase(),
	"core.gitproxy",
	"core.askpass",
	"sequence.editor",
	"uploadpack.packobjectshook",
	"core.alternaterefscommand",
	"gpg.program",
]);

/** Git config keys whose values can execute an external command or shell. */
function isExecutableGitConfigKey(key: string): boolean {
	const normalized = key.trim().toLowerCase();
	if (EXECUTABLE_GIT_CONFIG_KEYS.has(normalized)) return true;
	return (
		/^pager\./.test(normalized) ||
		/^tar\..+\.command$/.test(normalized) ||
		/^merge\..+\.driver$/.test(normalized) ||
		/^diff\..+\.textconv$/.test(normalized) ||
		/^gpg\..+\.program$/.test(normalized) ||
		/^difftool\..+\.cmd$/.test(normalized) ||
		/^mergetool\..+\.cmd$/.test(normalized) ||
		/^filter\..+\.(?:clean|smudge|process)$/.test(normalized) ||
		/^alias\./.test(normalized)
	);
}

/** Whether an inline `-c <key>=<value>` config can invoke `git push` through an executable command. */
function inlineConfigValueRunsGitPush(configArg: string, commandDepth: number, aliasState?: GitAliasState): boolean {
	const eq = configArg.indexOf("=");
	if (eq <= 0) return false;
	const key = configArg.slice(0, eq).trim();
	if (!isExecutableGitConfigKey(key) || /^alias\./i.test(key)) return false;
	const value = configArg.slice(eq + 1);
	return executableCommandValueRunsGitPush(value, commandDepth, aliasState);
}

/** Execute-config values fail closed on expansion; otherwise recursively inspect the command body. */
function executableCommandValueRunsGitPush(value: string, commandDepth: number, aliasState?: GitAliasState): boolean {
	if (isDynamicToken(value) || value.includes("$") || value.includes("`")) return true;
	const body = value.startsWith("!") ? value.slice(1) : value;
	return commandContainsGitPush(body, commandDepth + 1, undefined, aliasState);
}

interface GitEnvAssignment {
	value: string;
	dynamic: boolean;
}

type GitEnvConfig = Map<string, GitEnvAssignment>;

interface GitAliasState {
	aliases: Map<string, string>;
	unresolvedConfig: boolean;
}

interface ParsedEnvAssignment extends GitEnvAssignment {
	name: string;
}

const GIT_CONFIG_ENV_RE =
	/^(?:GIT_CONFIG_COUNT|GIT_CONFIG_PARAMETERS|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+)$/;
const EXECUTABLE_GIT_ENV_VARS = new Set([
	"GIT_SSH_COMMAND",
	"GIT_EXTERNAL_DIFF",
	"GIT_PAGER",
	"GIT_EDITOR",
	"GIT_ASKPASS",
	"GIT_SEQUENCE_EDITOR",
]);

function isTrackedGitEnvName(name: string): boolean {
	return GIT_CONFIG_ENV_RE.test(name) || EXECUTABLE_GIT_ENV_VARS.has(name);
}

function isDynamicToken(token: string): boolean {
	return (
		token.includes(UNQUOTED_VAR_MARK) ||
		token.includes(QUOTED_VAR_MARK) ||
		token.includes(SUBSTITUTION_PLACEHOLDER) ||
		token.includes(XARGS_UNKNOWN_MARK) ||
		token.includes(PROCESS_SUBSTITUTION_MARK)
	);
}

/** `printf -v 'a[$(...)]'` treats the variable-name subscript as shell arithmetic; any dynamic or subscript spelling fails closed. */
function printfVarNameLooksDangerous(rawToken: string): boolean {
	if (isDynamicToken(rawToken) || /[\u0001-\u0003]/.test(rawToken)) return true;
	const name = stripVarMarks(rawToken);
	if (/[\[\$`]/.test(name)) return true;
	return name.startsWith("GIT_");
}

/** Inspect `printf` short options before `--` for `-v` / `-vNAME`; `GIT_*` assignments and dynamic/subscript names block. */
function printfAssignsDangerousGitVar(args: readonly string[]): boolean {
	for (let i = 0; i < args.length; i++) {
		const raw = args[i]!;
		const token = stripVarMarks(raw);
		if (token === "--") break;
		if (!token.startsWith("-") || token === "-" || token.startsWith("--")) continue;
		const vIndex = token.indexOf("v", 1);
		if (vIndex < 0) continue;
		if (isDynamicToken(raw) || /[\u0001-\u0003]/.test(raw)) return true;
		const attached = token.slice(vIndex + 1);
		if (attached.length > 0) {
			if (printfVarNameLooksDangerous(raw) || printfVarNameLooksDangerous(attached)) return true;
			continue;
		}
		const next = args[i + 1];
		if (next !== undefined) {
			if (printfVarNameLooksDangerous(next)) return true;
			i += 1;
		}
	}
	return false;
}

const ARRAY_SUBSCRIPT_BUILTINS = new Set([
	"let", "[[", "test", "read", "unset", "declare", "typeset", "local", "readonly", "export",
]);

function arraySubscriptArgLooksDangerous(rawToken: string): boolean {
	if (!rawToken) return false;
	const token = stripVarMarks(rawToken);
	if (!token.includes("[")) return false;
	if (isDynamicToken(rawToken) || /[\u0001-\u0003]/.test(rawToken)) return true;
	return /[\$`]/.test(token);
}

/** Bash array-subscript arithmetic can execute single-quoted command substitutions (`let 'a[$(id)]'`); fail closed. */
function builtinUsesDangerousArraySubscript(tokens: readonly string[], start = 0): boolean {
	const head = tokens[start];
	if (head === undefined) return false;
	const command = commandBasename(stripVarMarks(head));
	if (command === "printf") return printfAssignsDangerousGitVar(tokens.slice(start + 1));
	if (!ARRAY_SUBSCRIPT_BUILTINS.has(command)) return false;
	return tokens.slice(start + 1).some((token) => arraySubscriptArgLooksDangerous(token));
}

function tokensUseDangerousArraySubscript(tokens: readonly string[]): boolean {
	let index = 0;
	while (index < tokens.length) {
		const token = tokens[index]!;
		if (SHELL_KEYWORDS.has(token) || parseEnvAssignment(token)) {
			index += 1;
			continue;
		}
		break;
	}
	return builtinUsesDangerousArraySubscript(tokens, index);
}

function parseEnvAssignment(token: string): ParsedEnvAssignment | undefined {
	const match = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(stripVarMarks(token));
	if (!match) return undefined;
	return { name: match[1]!, value: match[2]!, dynamic: isDynamicToken(token) };
}

function recordGitEnvAssignment(env: GitEnvConfig, assignment: ParsedEnvAssignment): void {
	if (isTrackedGitEnvName(assignment.name)) {
		env.set(assignment.name, { value: assignment.value, dynamic: assignment.dynamic });
	}
}

const ENV_DECLARATION_BUILTINS = new Set(["export", "declare", "typeset", "local"]);

/**
 * Apply a shell segment that mutates the parent shell's exported `GIT_CONFIG_*` environment (`export` / `declare` /
 * `typeset` / `local`, a standalone assignment segment, or `unset`) to `env`, returning whether the segment was
 * consumed as such a mutation. Plain prefix assignments on a command are not propagated across segments.
 */
function applyInheritedGitEnvSegment(tokens: readonly string[], env: GitEnvConfig): boolean {
	let start = 0;
	while (start < tokens.length) {
		const token = tokens[start]!;
		if (SHELL_KEYWORDS.has(token)) {
			start++;
			continue;
		}
		if (token === "function") {
			start += start + 1 < tokens.length ? 2 : 1;
			continue;
		}
		if (
			/^[A-Za-z_][A-Za-z0-9_]*$/.test(token) &&
			tokens[start + 1] === "(" &&
			tokens[start + 2] === ")"
		) {
			start += 3;
			continue;
		}
		break;
	}
	if (start >= tokens.length) return false;
	const assignments: ParsedEnvAssignment[] = [];
	for (let index = start; index < tokens.length; index++) {
		const assignment = parseEnvAssignment(tokens[index]!);
		if (!assignment) {
			assignments.length = 0;
			break;
		}
		assignments.push(assignment);
	}
	if (assignments.length > 0) {
		for (const assignment of assignments) recordGitEnvAssignment(env, assignment);
		return true;
	}
	const head = stripVarMarks(tokens[start]!);
	if (ENV_DECLARATION_BUILTINS.has(head)) {
		for (let index = start + 1; index < tokens.length; index++) {
			const arg = tokens[index]!;
			if (arg === "--" || (arg.startsWith("-") && arg.length > 1)) continue;
			const assignment = parseEnvAssignment(arg);
			if (assignment) recordGitEnvAssignment(env, assignment);
		}
		return true;
	}
	if (head === "unset") {
		const args = tokens.slice(start + 1);
		// `unset -f` targets functions only; leave exported variables untouched. Dynamic names fail closed by keeping the entries.
		if (args.some((arg) => arg.startsWith("-") && !arg.startsWith("--") && arg.slice(1).includes("f"))) return true;
		for (const arg of args) {
			if (arg === "--" || (arg.startsWith("-") && arg.length > 1) || isDynamicToken(arg)) continue;
			const name = stripVarMarks(arg);
			if (isTrackedGitEnvName(name)) env.delete(name);
		}
		return true;
	}
	return false;
}

/**
 * Whether `GIT_CONFIG_*` environment assignments can define a git alias. Static entries that only set
 * unrelated config (for example `core.pager`) stay allowed; aliases, dynamic values and a `COUNT`
 * whose entries cannot all be proven non-alias fail closed.
 */
function gitEnvMayDefineAlias(env: GitEnvConfig): boolean {
	let count: GitEnvAssignment | undefined;
	let parameters: GitEnvAssignment | undefined;
	const keys = new Map<number, GitEnvAssignment>();
	for (const [name, assignment] of env) {
		if (assignment.dynamic) return true;
		if (name === "GIT_CONFIG_GLOBAL" || name === "GIT_CONFIG_SYSTEM") return true;
		if (name === "GIT_CONFIG_COUNT") {
			count = assignment;
		} else if (name === "GIT_CONFIG_PARAMETERS") {
			parameters = assignment;
		} else {
			const match = /^GIT_CONFIG_KEY_(\d+)$/.exec(name);
			if (match) keys.set(Number.parseInt(match[1]!, 10), assignment);
		}
	}
	if (parameters !== undefined && /alias\./i.test(parameters.value)) return true;
	for (const key of keys.values()) {
		if (/^alias\./i.test(key.value)) return true;
	}
	if (count === undefined) return false;
	const rawCount = count.value.trim();
	if (!/^\d+$/.test(rawCount)) return true;
	const entryCount = Number.parseInt(rawCount, 10);
	if (!Number.isSafeInteger(entryCount) || entryCount > 100_000) return true;
	for (let index = 0; index < entryCount; index++) {
		const key = keys.get(index);
		if (key === undefined || /^alias\./i.test(key.value)) return true;
	}
	return false;
}

/** Whether executable `GIT_*` values in the effective environment can run `git push`. */
function gitEnvMayRunExecutableCommand(env: GitEnvConfig, commandDepth: number): boolean {
	for (const [name, assignment] of env) {
		if (!EXECUTABLE_GIT_ENV_VARS.has(name)) continue;
		if (assignment.dynamic || executableCommandValueRunsGitPush(assignment.value, commandDepth)) return true;
	}
	return false;
}

function gitEnvMayRunGitPush(env: GitEnvConfig, commandDepth: number): boolean {
	return gitEnvMayDefineAlias(env) || gitEnvMayRunExecutableCommand(env, commandDepth);
}

const GIT_ALIAS_KEY_RE = /^alias\.([A-Za-z0-9][A-Za-z0-9._-]*)$/i;
const GIT_ALIAS_CONFIG_ARG_RE = /^alias\.[A-Za-z0-9][A-Za-z0-9._-]*=/i;

/** Record an inline `git -c alias.<name>=<value>` config argument; the last assignment wins. */
function recordInlineGitAlias(aliases: Map<string, string>, configArg: string): void {
	const eq = configArg.indexOf("=");
	if (eq <= 0) return;
	const key = configArg.slice(0, eq);
	const match = GIT_ALIAS_KEY_RE.exec(key);
	if (!match) return;
	aliases.set(match[1]!.toLowerCase(), configArg.slice(eq + 1));
}

const DYNAMIC_GIT_ALIAS_VALUE = `${QUOTED_VAR_MARK}dynamic`;
const GIT_CONFIG_VALUE_OPTIONS = new Set(["-f", "--file", "--type", "--default", "--comment", "--blob", "--value"]);

function isGitConfigEditOption(token: string): boolean {
	if (token === "--edit") return true;
	if (!token.startsWith("-") || token.startsWith("--") || token === "-") return false;
	const cluster = token.slice(1);
	// `-f` takes a value (`-f file` or `-ffile`), so embedded `e` characters belong to that value, not an edit flag.
	if (cluster.startsWith("f")) return false;
	return cluster.includes("e");
}
const GIT_CONFIG_READ_FLAGS = new Set([
	"--get",
	"--get-all",
	"--get-regexp",
	"--get-urlmatch",
	"--get-color",
	"--get-colorbool",
	"--list",
	"-l",
]);
const GIT_CONFIG_DELETE_FLAGS = new Set(["--unset", "--unset-all"]);

function gitConfigSubcommandValues(args: readonly string[], start: number): string[] {
	const values: string[] = [];
	let endOpts = false;
	for (let i = start; i < args.length; i++) {
		const clean = stripVarMarks(args[i]!);
		if (!endOpts && clean === "--") {
			endOpts = true;
			continue;
		}
		if (!endOpts && clean.startsWith("-") && clean !== "-") {
			if (GIT_CONFIG_VALUE_OPTIONS.has(clean) || /^-(?:f)./.test(clean)) i += 1;
			continue;
		}
		values.push(args[i]!);
	}
	return values;
}

function isAliasSectionName(section: string): boolean {
	return /^alias(?:\.|$)/i.test(section.trim());
}

/**
 * Track `git config alias.<name> <value>` writes/deletes for later segments in the same command. Persistent
 * include paths and executable config values the guard cannot resolve mark subsequent git invocations unsafe.
 */
function applyGitConfigCommand(args: readonly string[], aliasState: GitAliasState, commandDepth: number): void {
	let mode: "read" | "write" | "delete" = "write";
	let subcommand: string | undefined;
	let partialDelete = false;
	let i = 0;
	for (;;) {
		for (; i < args.length; i++) {
			const cleanToken = stripVarMarks(args[i]!);
			if (cleanToken === "--") {
				i += 1;
				break;
			}
			if (!cleanToken.startsWith("-") || cleanToken === "-") break;
			const valueOption = cleanToken === "--value" || cleanToken.startsWith("--value=");
			if (valueOption && mode === "delete") partialDelete = true;
			if (
				GIT_CONFIG_VALUE_OPTIONS.has(cleanToken) ||
				/^-(?:f)./.test(cleanToken) ||
				/^--(?:file|type|default|comment|blob|value)=/.test(cleanToken)
			) {
				if (GIT_CONFIG_VALUE_OPTIONS.has(cleanToken)) i += 1;
				continue;
			}
			if (isGitConfigEditOption(cleanToken)) {
				aliasState.unresolvedConfig = true;
				return;
			}
			if (GIT_CONFIG_READ_FLAGS.has(cleanToken)) {
				mode = "read";
				continue;
			}
			if (GIT_CONFIG_DELETE_FLAGS.has(cleanToken)) {
				if (mode !== "read") mode = "delete";
			}
		}
		if (i >= args.length) break;
		if (mode === "write" && subcommand === undefined) {
			const token = args[i]!;
			if (!isDynamicToken(token) && !isDynamicGitPayloadToken(token)) {
				const clean = stripVarMarks(token).trim().toLowerCase();
				if (clean === "get" || clean === "list") {
					mode = "read";
					break;
				}
				if (clean === "set" || clean === "unset") {
					mode = clean === "unset" ? "delete" : "write";
					subcommand = clean;
					i += 1;
					continue;
				}
				if (clean === "edit") {
					aliasState.unresolvedConfig = true;
					return;
				}
				if (clean === "rename-section" || clean === "remove-section") {
					const values = gitConfigSubcommandValues(args, i + 1);
					if (
						values.some(
							(value) =>
								isDynamicToken(value) ||
								isDynamicGitPayloadToken(value) ||
								isAliasSectionName(stripVarMarks(value)),
						)
					) {
						aliasState.unresolvedConfig = true;
					}
					return;
				}
			}
		}
		break;
	}
	if (mode === "read") return;
	if (partialDelete) {
		aliasState.unresolvedConfig = true;
		return;
	}
	if (mode === "delete" && subcommand === "unset") {
		for (let j = i; j < args.length; j++) {
			const token = args[j]!;
			if (isDynamicToken(token) || isDynamicGitPayloadToken(token)) {
				aliasState.unresolvedConfig = true;
				return;
			}
			const key = stripVarMarks(token).trim();
			const aliasMatch = GIT_ALIAS_KEY_RE.exec(key);
			if (aliasMatch) aliasState.aliases.delete(aliasMatch[1]!.toLowerCase());
			else if (isIncludeConfigKey(key)) aliasState.unresolvedConfig = true;
		}
		return;
	}
	const keyToken = args[i];
	if (keyToken === undefined) return;
	if (isDynamicToken(keyToken) || isDynamicGitPayloadToken(keyToken)) {
		aliasState.unresolvedConfig = true;
		return;
	}
	const key = stripVarMarks(keyToken).trim();
	const aliasMatch = GIT_ALIAS_KEY_RE.exec(key);
	if (aliasMatch) {
		const aliasName = aliasMatch[1]!.toLowerCase();
		if (mode === "delete") {
			aliasState.aliases.delete(aliasName);
			return;
		}
		const valueToken = args[i + 1];
		if (valueToken === undefined) return;
		if (isDynamicToken(valueToken) || isDynamicGitPayloadToken(valueToken)) {
			aliasState.aliases.set(aliasName, DYNAMIC_GIT_ALIAS_VALUE);
		} else {
			aliasState.aliases.set(aliasName, stripVarMarks(valueToken));
		}
		return;
	}
	if (isIncludeConfigKey(key)) {
		if (mode !== "delete") aliasState.unresolvedConfig = true;
		return;
	}
	const valueToken = args[i + 1];
	if (
		valueToken !== undefined &&
		isExecutableGitConfigKey(key) &&
		(isDynamicToken(valueToken) ||
			isDynamicGitPayloadToken(valueToken) ||
			inlineConfigValueRunsGitPush(`${key}=${stripVarMarks(valueToken)}`, commandDepth, aliasState))
	) {
		aliasState.unresolvedConfig = true;
	}
}

/** Maximum recursive alias expansion depth before treating the alias as unusable (git rejects recursion). */
const MAX_GIT_ALIAS_DEPTH = 8;

/** Tokens that cannot be inspected statically inside a git subcommand shell payload: fail closed. */
function isDynamicGitPayloadToken(token: string): boolean {
	return (
		isDynamicToken(token) ||
		token.includes(ESCAPED_DOLLAR_MARK) ||
		token.includes(SINGLE_QUOTED_DOLLAR_MARK) ||
		token.includes(LITERAL_ESCAPED_DOLLAR_MARK)
	);
}

/** `git lfs push ...` uploads LFS objects to a remote; other `git lfs` subcommands are safe. */
function gitLfsRunsGitPush(args: readonly string[]): boolean {
	const command = args[0];
	if (command === undefined) return false;
	if (isDynamicGitPayloadToken(command)) return true;
	return command.toLowerCase() === "push";
}

/** `git submodule [options] foreach <command>` runs `<command>` in a shell; inspect its payload only. */
function gitSubmoduleRunsGitPush(args: readonly string[], commandDepth: number, aliasState?: GitAliasState): boolean {
	let i = 0;
	while (i < args.length) {
		const token = args[i]!;
		if (isDynamicGitPayloadToken(token)) return true;
		if (token === "--") {
			i += 1;
			break;
		}
		if (!token.startsWith("-") || token === "-") break;
		if (GIT_SUBMODULE_OPTIONS_WITH_VALUE.has(token) && !token.includes("=")) i += 2;
		else i += 1;
	}
	const subcommand = args[i];
	if (subcommand === undefined) return false;
	if (isDynamicGitPayloadToken(subcommand)) return true;
	if (subcommand.toLowerCase() !== "foreach") return false;
	i += 1;
	while (i < args.length) {
		const token = args[i]!;
		if (isDynamicGitPayloadToken(token)) return true;
		if (token === "--") {
			i += 1;
			break;
		}
		if (!token.startsWith("-") || token === "-") break;
		i += 1;
	}
	const payload = args.slice(i);
	if (payload.length === 0) return false;
	if (payload.some(isDynamicGitPayloadToken)) return true;
	return commandContainsGitPush(payload.join(" "), commandDepth + 1, undefined, aliasState);
}

/** `git rebase -x/--exec <command>` runs the command in a shell for each commit. */
function gitRebaseRunsGitPush(args: readonly string[], commandDepth: number, aliasState?: GitAliasState): boolean {
	const checkPayload = (payload: string | undefined): boolean => {
		if (payload === undefined) return false;
		if (isDynamicGitPayloadToken(payload)) return true;
		return commandContainsGitPush(payload, commandDepth + 1, undefined, aliasState);
	};
	for (let i = 0; i < args.length; i++) {
		const token = args[i]!;
		const cleanToken = stripVarMarks(token);
		if (cleanToken === "-x" || cleanToken === "--exec") {
			if (checkPayload(args[i + 1])) return true;
			i += 1;
			continue;
		}
		if (cleanToken.startsWith("-x") && cleanToken.length > 2) {
			if (isDynamicGitPayloadToken(token)) return true;
			if (checkPayload(cleanToken.slice(2))) return true;
			continue;
		}
		if (cleanToken.startsWith("--exec=")) {
			if (isDynamicGitPayloadToken(token)) return true;
			if (checkPayload(cleanToken.slice("--exec=".length))) return true;
		}
	}
	return false;
}

/** `git bisect run <cmd...>` launches the command; inspect it as a shell command / argv invocation. */
function gitBisectRunsGitPush(args: readonly string[], commandDepth: number, aliasState?: GitAliasState): boolean {
	let i = 0;
	while (i < args.length) {
		const token = args[i]!;
		if (isDynamicGitPayloadToken(token)) return true;
		if (token === "--") {
			i += 1;
			break;
		}
		if (!token.startsWith("-") || token === "-") break;
		i += 1;
	}
	const subcommand = args[i];
	if (subcommand === undefined) return false;
	if (isDynamicGitPayloadToken(subcommand)) return true;
	if (subcommand.toLowerCase() !== "run") return false;
	const payload = args.slice(i + 1);
	if (payload.length === 0) return false;
	if (payload.some(isDynamicGitPayloadToken)) return true;
	if (payload.length === 1) return commandContainsGitPush(payload[0]!, commandDepth + 1, undefined, aliasState);
	return tokensRunGitPush(payload, false, commandDepth + 1, true, undefined, aliasState);
}

const FILTER_BRANCH_FILTER_FLAGS = new Set([
	"--env-filter",
	"--tree-filter",
	"--index-filter",
	"--parent-filter",
	"--msg-filter",
	"--commit-filter",
	"--tag-name-filter",
	"--subdirectory-filter",
]);

/** `git filter-branch --*-filter <cmd>` runs the filter command in a shell. */
function gitFilterBranchRunsGitPush(args: readonly string[], commandDepth: number, aliasState?: GitAliasState): boolean {
	const checkPayload = (payload: string | undefined): boolean => {
		if (payload === undefined) return false;
		if (isDynamicGitPayloadToken(payload)) return true;
		return commandContainsGitPush(payload, commandDepth + 1, undefined, aliasState);
	};
	for (let i = 0; i < args.length; i++) {
		const token = args[i]!;
		const cleanToken = stripVarMarks(token);
		for (const flag of FILTER_BRANCH_FILTER_FLAGS) {
			if (cleanToken === flag) {
				if (checkPayload(args[i + 1])) return true;
				i += 1;
				break;
			}
			if (cleanToken.startsWith(`${flag}=`)) {
				if (isDynamicGitPayloadToken(token)) return true;
				if (checkPayload(cleanToken.slice(flag.length + 1))) return true;
				break;
			}
		}
	}
	return false;
}

const GIT_SUBMODULE_OPTIONS_WITH_VALUE = new Set([
	"--depth",
	"--reference",
	"--branch",
	"--jobs",
	"-j",
]);

/**
 * Maximum nested command-string / substitution depth inspected before failing closed. Every nesting
 * level re-scans its body, so bounding depth keeps the scan linear in input size for adversarial
 * nesting (`$($($(...)))`, nested `-c` strings) and prevents call-stack exhaustion; real commands
 * nest only a few levels deep (`$($(...))`, wrappers), and anything deeper conservatively blocks.
 */
const MAX_COMMAND_NESTING_DEPTH = 64;

/**
 * Check the tokens after a `git` command word, parsing global options and resolving inline
 * `-c alias.<name>=<value>` aliases (shell `!` aliases and nested git alias expansions).
 */
function gitTokensRunPush(
	tokens: readonly string[],
	inheritedAliases: ReadonlyMap<string, string>,
	activeAliases: ReadonlySet<string>,
	depth: number,
	commandDepth: number,
	aliasState: GitAliasState,
): boolean {
	const aliases = new Map(inheritedAliases);
	let i = 0;
	while (i < tokens.length) {
		const token = tokens[i]!;
		// Unquoted variable expansion in global option / subcommand position may word-split into `push`.
		if (token.includes(UNQUOTED_VAR_MARK)) return true;
		const hasQuotedVar = token.includes(QUOTED_VAR_MARK);
		const cleanToken = hasQuotedVar ? stripVarMarks(token) : token;
		if (cleanToken === "--") {
			i += 1;
			break;
		}
		if (!cleanToken.startsWith("-") || cleanToken === "-") break;
		const eq = cleanToken.indexOf("=");
		const name = eq >= 0 ? cleanToken.slice(0, eq) : cleanToken;
		if (GIT_GLOBAL_VALUE_OPTIONS.has(name)) {
			// A quoted variable inside the flag name itself (e.g. `git "$GLOBAL"`) never matches GIT_GLOBAL_VALUE_OPTIONS.
			const value = eq >= 0 ? (hasQuotedVar ? `${QUOTED_VAR_MARK}${cleanToken.slice(eq + 1)}` : cleanToken.slice(eq + 1)) : tokens[i + 1];
			if (name === "--config-env" && configEnvMayDefineAlias(value)) return true;
			if (value !== undefined && hasAnyVarMark(value)) {
				const unmarked = stripVarMarks(value);
				const unquoted = value.includes(UNQUOTED_VAR_MARK);
				if (name === "-c") {
					// `-c` values can define aliases; keep only inline alias definitions whose body has no `$`/backtick outside single quotes.
					if (GIT_ALIAS_CONFIG_ARG_RE.test(unmarked)) {
						const outsideSingleQuotes = unmarked.replace(/'[^']*'/g, "");
						if (!/[\$`]/.test(outsideSingleQuotes)) recordInlineGitAlias(aliases, unmarked);
						else return true;
					} else return true;
				} else if (unquoted) {
					// Unquoted option values (`git -C $DIR status`) can word-split into a subcommand; fail closed.
					return true;
				}
				// Double-quoted non-`-c` option values (`git -C "$DIR" status`, `git --git-dir="$DIR" status`,
				// `git --work-tree="${DIR}" log`) cannot word-split or define git aliases, so consume them safely.
			} else if (name === "-c" && value !== undefined) {
				if (isIncludeConfigArg(value)) return true;
				if (inlineConfigValueRunsGitPush(value, commandDepth, aliasState)) return true;
				recordInlineGitAlias(aliases, value);
			}
			i += eq >= 0 ? 1 : 2;
			continue;
		}
		if (GIT_GLOBAL_ATTACHED_PREFIXES.some((prefix) => cleanToken.startsWith(prefix) && cleanToken.length > prefix.length)) {
			if (cleanToken.startsWith("-c")) {
				if (hasQuotedVar) {
					const unmarked = cleanToken.slice(2);
					if (GIT_ALIAS_CONFIG_ARG_RE.test(unmarked)) {
						const outsideSingleQuotes = unmarked.replace(/'[^']*'/g, "");
						if (!/[\$`]/.test(outsideSingleQuotes)) recordInlineGitAlias(aliases, unmarked);
						else return true;
					} else return true;
				} else {
					const configArg = cleanToken.slice(2);
					if (isIncludeConfigArg(configArg)) return true;
					if (inlineConfigValueRunsGitPush(configArg, commandDepth, aliasState)) return true;
					recordInlineGitAlias(aliases, configArg);
				}
			}
			i += 1;
			continue;
		}
		// Any other flag token containing a quoted variable (`git "$GLOBAL" status`) could resolve to `-c ...` or a subcommand.
		if (hasQuotedVar) return true;
		// Every other global option is a no-value flag (`--no-pager`, `--bare`, `-p`, ...); skip it alone.
		i += 1;
	}
	const subcommand = tokens[i];
	if (subcommand === undefined) return false;
	if (
		hasAnyVarMark(subcommand) ||
		subcommand.includes(SUBSTITUTION_PLACEHOLDER) ||
		subcommand.includes(XARGS_UNKNOWN_MARK) ||
		subcommand.includes(PROCESS_SUBSTITUTION_MARK)
	) {
		return true;
	}
	const subcommandLower = subcommand.toLowerCase();
	if (subcommandLower === "push" || subcommandLower === "send-pack" || subcommandLower === "http-push") return true;
	if (subcommandLower === "lfs") return gitLfsRunsGitPush(tokens.slice(i + 1));
	if (subcommandLower === "config") {
		applyGitConfigCommand(tokens.slice(i + 1), aliasState, commandDepth);
		return false;
	}
	if (subcommandLower === "submodule") return gitSubmoduleRunsGitPush(tokens.slice(i + 1), commandDepth, aliasState);
	if (subcommandLower === "rebase") return gitRebaseRunsGitPush(tokens.slice(i + 1), commandDepth, aliasState);
	if (subcommandLower === "bisect") return gitBisectRunsGitPush(tokens.slice(i + 1), commandDepth, aliasState);
	if (subcommandLower === "filter-branch") return gitFilterBranchRunsGitPush(tokens.slice(i + 1), commandDepth, aliasState);
	const aliasName = subcommand.toLowerCase();
	const aliasValue = aliases.get(aliasName);
	if (aliasValue === undefined) return false;
	if (aliasValue === DYNAMIC_GIT_ALIAS_VALUE || isDynamicToken(aliasValue)) return true;
	if (aliasValue.startsWith("!")) {
		const body = aliasValue.slice(1);
		const trailing = tokens.slice(i + 1);
		// git runs shell aliases as `sh -c '<body> "$@"' '<body>' <args...>`: the body sees the body as `$0` and every
		// trailing argument as `$1...` in addition to git appending all trailing arguments to the body command line.
		const expandedBody = expandShellPositionals(body, [body, ...trailing]);
		return commandContainsGitPush(
			trailing.length > 0 ? `${expandedBody} ${joinShellTokens(trailing)}` : expandedBody,
			commandDepth + 1,
			undefined,
			aliasState,
		);
	}
	if (activeAliases.has(aliasName) || depth >= MAX_GIT_ALIAS_DEPTH) return false;
	const expanded = tokenizeSegment(aliasValue);
	if (expanded.length === 0) return false;
	const nextActive = new Set(activeAliases);
	nextActive.add(aliasName);
	return gitTokensRunPush([...expanded, ...tokens.slice(i + 1)], aliases, nextActive, depth + 1, commandDepth, aliasState);
}

/** Split redirection glue (`bash<<<'git push'`, `bash<f`) off a known command head into separate tokens. */
function splitRedirectGlueTokens(rawTokens: readonly string[]): string[] {
	return splitRedirectGlue(rawTokens, (head) => {
		const base = commandBasename(head);
		return isPosixShellExecutable(head) || isPwshExecutable(head) || base === "git" || WRAPPER_NAMES.has(base);
	});
}

const WRAPPER_NAMES = new Set([
	"env",
	"command",
	"exec",
	"eval",
	"nohup",
	"sudo",
	"time",
	"timeout",
	"nice",
	"setsid",
	"stdbuf",
	"ionice",
	"xargs",
	"chrt",
	"taskset",
	"watch",
	"find",
]);

/** Package-binary launchers (`npx`/`pnpx`/`bunx`/`corepack`/`<manager> dlx|exec`). */
const NPX_LIKE_HEADS = new Set(["npx", "pnpx", "bunx"]);
const OTHER_LAUNCHER_HEADS = new Set(["corepack"]);

function isKnownLauncherHead(base: string): boolean {
	return PACKAGE_MANAGER_NAMES.has(base) || NPX_LIKE_HEADS.has(base) || OTHER_LAUNCHER_HEADS.has(base);
}

/** Heads already analysed by the precise branches plus passive text tools that never run their arguments. */
function isKnownCommandHead(base: string): boolean {
	return base === "git" || PASSIVE_HEADS.has(base) || POSIX_SHELL_BINARIES.has(base) || isKnownLauncherHead(base);
}

/** Inspect command payloads extracted from `sed`/`awk` scripts; opaque or dynamic execution fails closed. */
function scriptExecutionRunsGitPush(
	analysis: { dynamic: boolean; payloads: string[] },
	depth: number,
	gitEnv: GitEnvConfig,
	aliasState: GitAliasState,
): boolean {
	if (analysis.dynamic) return true;
	for (const payload of analysis.payloads) {
		if (scriptPayloadMayBeDynamic(payload)) return true;
		if (payload.includes(XARGS_UNKNOWN_MARK) || payload.includes(PROCESS_SUBSTITUTION_MARK)) return true;
		if (commandContainsGitPush(payload, depth + 1, gitEnv, aliasState)) return true;
	}
	return false;
}

/** Arguments after a manager's launching subcommand (`pnpm dlx`, `npm exec`, `yarn x`), if it is one. */
function managerLaunchRest(base: string, rest: readonly string[]): string[] | undefined {
	const optionsWithValue = managerOptionsWithValue(base);
	if (optionsWithValue === undefined) return undefined;
	const subIndex = firstPositionalIndex(rest, optionsWithValue);
	if (subIndex < 0) return undefined;
	if (!LAUNCH_SUBCOMMANDS.has(rest[subIndex]!.toLowerCase())) return undefined;
	return rest.slice(subIndex + 1);
}

/** Candidates that may carry a `-c`/`--call` shell payload for a launcher. */
function launcherPayloadCandidates(base: string, rest: readonly string[]): readonly string[] | undefined {
	if (NPX_LIKE_HEADS.has(base)) return rest;
	return managerLaunchRest(base, rest);
}

/** `npx -c 'git push'` / manager `exec -c '…'`: the payload is shell command text. */
function launcherShellPayload(base: string, rest: readonly string[]): string | undefined {
	return extractLauncherShellPayload(launcherPayloadCandidates(base, rest));
}

/** Tokens of the binary a launcher actually forwards to, if any. */
function launcherTargetRest(base: string, rest: readonly string[]): readonly string[] | undefined {
	if (NPX_LIKE_HEADS.has(base)) {
		const index = firstPositionalIndex(rest, LAUNCHER_OPTS_WITH_VALUE);
		return index >= 0 ? rest.slice(index) : undefined;
	}
	if (base === "corepack") {
		const index = firstPositionalIndex(rest, COREPACK_OPTS_WITH_VALUE);
		return index >= 0 ? rest.slice(index) : undefined;
	}
	const launchRest = managerLaunchRest(base, rest);
	if (launchRest === undefined) return undefined;
	const separator = launchRest.indexOf("--");
	const candidates = separator >= 0 ? launchRest.slice(separator + 1) : launchRest;
	const index = firstPositionalIndex(candidates, LAUNCHER_OPTS_WITH_VALUE);
	return index >= 0 ? candidates.slice(index) : undefined;
}

/** Follow a known package launcher/manager to its shell payload or target binary and inspect it recursively. */
function knownLauncherRunsGitPush(
	base: string,
	rest: readonly string[],
	depth: number,
	gitEnv: GitEnvConfig,
	aliasState: GitAliasState,
): boolean {
	const payload = launcherShellPayload(base, rest);
	if (payload !== undefined) {
		if (payload.includes(XARGS_UNKNOWN_MARK) || payload.includes(PROCESS_SUBSTITUTION_MARK)) return true;
		if (commandContainsGitPush(payload, depth + 1, gitEnv, aliasState)) return true;
	}
	const target = launcherTargetRest(base, rest);
	if (target === undefined || target.length === 0) return false;
	const head = target[0]!;
	if (head.includes(XARGS_UNKNOWN_MARK) || head.includes(PROCESS_SUBSTITUTION_MARK)) return true;
	return tokensRunGitPush(target, false, depth + 1, true, gitEnv, aliasState);
}

/** Whether an argument token could itself be a command head worth re-testing from its word start. */
function isPotentialInnerHead(word: string): boolean {
	if (hasAnyVarMark(word) || word.includes(SUBSTITUTION_PLACEHOLDER)) return true;
	const base = commandBasename(word);
	return (
		base === "git" ||
		base === "git-push" ||
		base === "git-send-pack" ||
		base === "git-http-push" ||
		base === "git-lfs" ||
		SED_COMMAND_NAMES.has(base) ||
		AWK_COMMAND_NAMES.has(base) ||
		isPosixShellExecutable(word) ||
		isPwshExecutable(word) ||
		WRAPPER_NAMES.has(base) ||
		EXPLICIT_COMMAND_LAUNCHERS.has(base) ||
		SUBCOMMAND_COMMAND_LAUNCHERS.has(base) ||
		isKnownLauncherHead(base)
	);
}

/**
 * Scan arguments of an explicit command launcher (`flock`, `script`, `chroot`, `unshare`, `uv run`,
 * `poetry run`, `bundle exec`, `docker exec`, ...).
 * Quoted whitespace payloads are parsed recursively ONLY for shell-payload launchers (`script`, `watch`,
 * `flock`, `ssh`, `parallel`, ...) so `uv run pytest -k "git push"` never misreads a test filter as shell code.
 */
function scanExplicitLauncher(
	head: string,
	rest: readonly string[],
	depth: number,
	gitEnv: GitEnvConfig,
	aliasState: GitAliasState,
): boolean {
	const acceptsShellPayload = isShellPayloadLauncher(head, rest);
	for (let i = 0; i < rest.length; i++) {
		const word = rest[i]!;
		if (!word) continue;
		if (word === ":::" || word === "::::") break;
		if (/\s/.test(word)) {
			if (acceptsShellPayload && commandContainsGitPush(word, depth + 1, gitEnv, aliasState)) return true;
			continue;
		}
		if (!isPotentialInnerHead(word)) continue;
		const allowNested = isExplicitCommandLauncher(word, rest.slice(i + 1));
		if (tokensRunGitPush(rest.slice(i), false, depth + 1, allowNested, gitEnv, aliasState)) return true;
	}
	return false;
}

/** Check one simple-command token list for a `git push` invocation. */
function tokensRunGitPush(
	rawTokens: readonly string[],
	pipedIn: boolean,
	depth: number,
	allowUnknownLauncherScan = true,
	inheritedGitEnv: GitEnvConfig = new Map(),
	aliasState: GitAliasState = { aliases: new Map(), unresolvedConfig: false },
): boolean {
	if (depth > MAX_COMMAND_NESTING_DEPTH) return true;
	const tokens = splitRedirectGlueTokens(rawTokens);
	const gitEnv: GitEnvConfig = new Map(inheritedGitEnv);
	let i = 0;

	const skipAssignmentsAndKeywords = (): void => {
		while (i < tokens.length) {
			const token = tokens[i]!;
			const assignment = parseEnvAssignment(token);
			if (assignment) {
				recordGitEnvAssignment(gitEnv, assignment);
				i += 1;
				continue;
			}
			if (SHELL_KEYWORDS.has(token)) {
				i += 1;
				continue;
			}
			break;
		}
	};

	for (;;) {
		skipAssignmentsAndKeywords();
		const token = tokens[i];
		if (token === undefined) return false;
		if (builtinUsesDangerousArraySubscript(tokens, i)) return true;
		if (token.includes(XARGS_UNKNOWN_MARK) || token.includes(PROCESS_SUBSTITUTION_MARK)) return true;
		const wrapper = commandBasename(token);
		if (wrapper === "env") {
			i += 1;
			while (i < tokens.length) {
				const opt = tokens[i]!;
				if (opt === "--") {
					i += 1;
					break;
				}
				if (opt === "-S" || opt === "--split-string") {
					// `env -S "git push"` runs the value as a command string; trailing argv words are appended.
					return envSplitPayloadRunsPush(tokens[i + 1], tokens.slice(i + 2), depth, gitEnv, aliasState);
				}
				if (opt.startsWith("--split-string=")) {
					return envSplitPayloadRunsPush(opt.slice("--split-string=".length), tokens.slice(i + 1), depth, gitEnv, aliasState);
				}
				if (opt.startsWith("-S") && opt.length > 2) {
					return envSplitPayloadRunsPush(opt.slice(2), tokens.slice(i + 1), depth, gitEnv, aliasState);
				}
				if (opt === "-u" || opt === "--unset") {
					const name = tokens[i + 1];
					if (name !== undefined && !isDynamicToken(name)) gitEnv.delete(stripVarMarks(name));
					i += 2;
					continue;
				}
				if (ENV_VALUE_OPTIONS.has(opt)) {
					i += 2;
					continue;
				}
				if (opt.startsWith("--unset=") || opt.startsWith("--chdir=")) {
					i += 1;
					continue;
				}
				if (opt.startsWith("-") && opt.length > 1 && !opt.startsWith("--")) {
					// Bundled short flags (`-iS`, `-vS`, `-0S`, `-iS<rest>`): find `S`/value-taking
					// `-u`/`-C` inside the cluster.
					let advance = 1;
					for (let j = 1; j < opt.length; j++) {
						const flag = opt[j]!;
						if (flag === "S") {
							const attached = opt.slice(j + 1);
							if (attached.length > 0) {
								return envSplitPayloadRunsPush(attached, tokens.slice(i + 1), depth, gitEnv, aliasState);
							}
							return envSplitPayloadRunsPush(tokens[i + 1], tokens.slice(i + 2), depth, gitEnv, aliasState);
						}
						if (flag === "u" || flag === "C") {
							advance = j + 1 < opt.length ? 1 : 2;
							break;
						}
					}
					i += advance;
					continue;
				}
				if (opt.startsWith("-") && opt.length > 1) {
					i += 1;
					continue;
				}
				break;
			}
			continue;
		}
		if (wrapper === "command") {
			i += 1;
			while (i < tokens.length) {
				const opt = tokens[i]!;
				if (opt === "--") {
					i += 1;
					break;
				}
				if (opt.startsWith("-") && opt.length > 1) {
					i += 1;
					continue;
				}
				break;
			}
			continue;
		}
		if (wrapper === "exec") {
			i += 1;
			while (i < tokens.length) {
				const opt = tokens[i]!;
				if (opt === "--") {
					i += 1;
					break;
				}
				if (opt === "-a") {
					i += 2;
					continue;
				}
				if (opt.startsWith("-") && opt.length > 1) {
					i += 1;
					continue;
				}
				break;
			}
			continue;
		}
		if (wrapper === "nohup") {
			i += 1;
			if (tokens[i] === "--") i += 1;
			continue;
		}
		if (wrapper === "sudo") {
			i += 1;
			while (i < tokens.length) {
				const opt = tokens[i]!;
				if (opt === "--") {
					i += 1;
					break;
				}
				if (SUDO_VALUE_OPTIONS.has(opt)) {
					i += 2;
					continue;
				}
				if (/^--[a-z-]+=/i.test(opt) || ENV_ASSIGNMENT_RE.test(opt) || (opt.startsWith("-") && opt.length > 1)) {
					i += 1;
					continue;
				}
				break;
			}
			continue;
		}
		if (wrapper === "eval") {
			if (tokens.slice(i + 1).some((arg) => arg.includes(XARGS_UNKNOWN_MARK))) return true;
			return commandContainsGitPush(tokens.slice(i + 1).join(" "), depth + 1, gitEnv, aliasState);
		}
		if (wrapper === "time") {
			i += 1;
			while (i < tokens.length) {
				const opt = tokens[i]!;
				if (opt === "--") {
					i += 1;
					break;
				}
				if (opt === "-o" || opt === "--output" || opt === "-f" || opt === "--format") {
					i += 2;
					continue;
				}
				if (/^--(output|format)=/.test(opt) || /^-[of].+/.test(opt)) {
					i += 1;
					continue;
				}
				if (opt.startsWith("-") && opt.length > 1) {
					i += 1;
					continue;
				}
				break;
			}
			continue;
		}
		if (wrapper === "timeout") {
			i += 1;
			while (i < tokens.length) {
				const opt = tokens[i]!;
				if (opt === "--") {
					i += 1;
					break;
				}
				if (opt === "-s" || opt === "--signal" || opt === "-k" || opt === "--kill-after") {
					i += 2;
					continue;
				}
				if (opt.startsWith("--signal=") || opt.startsWith("--kill-after=")) {
					i += 1;
					continue;
				}
				if (opt.startsWith("-") && opt.length > 1) {
					i += 1;
					continue;
				}
				break;
			}
			// DURATION positional, then an optional `--` before COMMAND.
			if (i < tokens.length) i += 1;
			if (tokens[i] === "--") i += 1;
			continue;
		}
		if (wrapper === "nice") {
			i += 1;
			while (i < tokens.length) {
				const opt = tokens[i]!;
				if (opt === "--") {
					i += 1;
					break;
				}
				if (opt === "-n" || opt === "--adjustment") {
					i += 2;
					continue;
				}
				if (/^--adjustment=/.test(opt) || /^-n.+/.test(opt) || /^-\d/.test(opt)) {
					i += 1;
					continue;
				}
				if (opt.startsWith("-") && opt.length > 1) {
					i += 1;
					continue;
				}
				break;
			}
			continue;
		}
		if (wrapper === "setsid") {
			i += 1;
			while (i < tokens.length) {
				const opt = tokens[i]!;
				if (opt === "--") {
					i += 1;
					break;
				}
				if (opt.startsWith("-") && opt.length > 1) {
					i += 1;
					continue;
				}
				break;
			}
			continue;
		}
		if (wrapper === "stdbuf") {
			i += 1;
			while (i < tokens.length) {
				const opt = tokens[i]!;
				if (opt === "--") {
					i += 1;
					break;
				}
				if (opt === "-i" || opt === "-o" || opt === "-e" || opt === "--input" || opt === "--output" || opt === "--error") {
					i += 2;
					continue;
				}
				if (/^--(input|output|error)=/.test(opt) || /^-[ioe].+/.test(opt)) {
					i += 1;
					continue;
				}
				if (opt.startsWith("-") && opt.length > 1) {
					i += 1;
					continue;
				}
				break;
			}
			continue;
		}
		if (wrapper === "ionice") {
			i += 1;
			while (i < tokens.length) {
				const opt = tokens[i]!;
				if (opt === "--") {
					i += 1;
					break;
				}
				if (opt === "-c" || opt === "--class" || opt === "-n" || opt === "--classdata") {
					i += 2;
					continue;
				}
				if (/^--(class|classdata)=/.test(opt) || /^-[cn].+/.test(opt)) {
					i += 1;
					continue;
				}
				if (opt.startsWith("-") && opt.length > 1) {
					i += 1;
					continue;
				}
				break;
			}
			continue;
		}
		if (wrapper === "xargs") {
			i += 1;
			let replace: string | undefined;
			let hasArgFile = false;
			while (i < tokens.length) {
				const opt = tokens[i]!;
				if (opt === "--") {
					i += 1;
					break;
				}
				if (opt === "-a" || opt === "--arg-file") {
					hasArgFile = true;
					i += 2;
					continue;
				}
				if (opt.startsWith("--arg-file=") || /^-a.+/.test(opt)) {
					hasArgFile = true;
					i += 1;
					continue;
				}
				if (opt === "-I" || opt === "--replace") {
					replace = tokens[i + 1];
					i += 2;
					continue;
				}
				if (opt.startsWith("--replace=")) {
					replace = opt.slice("--replace=".length);
					i += 1;
					continue;
				}
				if (opt.startsWith("-I") && opt.length > 2) {
					replace = opt.slice(2);
					i += 1;
					continue;
				}
				if (opt === "-i") {
					replace = "{}";
					i += 1;
					continue;
				}
				if (opt.startsWith("-i") && opt.length > 2) {
					replace = opt.slice(2);
					i += 1;
					continue;
				}
				if (XARGS_VALUE_OPTIONS.has(opt)) {
					i += 2;
					continue;
				}
				if (
					/^--(delimiter|eof|max-args|max-chars|max-lines|max-procs|process-slot-var)=/.test(opt) ||
					/^-[aEdILnPs].+/.test(opt)
				) {
					i += 1;
					continue;
				}
				if (opt.startsWith("-") && opt.length > 1) {
					i += 1;
					continue;
				}
				break;
			}
			let inner = tokens.slice(i);
			if (replace !== undefined) {
				// `-I{}` substitutes stdin words for the placeholder; treat each placeholder word as unknown so
				// `xargs -I{} git {} push` / `xargs -I{} sh -c {}` fail closed instead of reading as safe words.
				// A single-character placeholder (`-Is ls s`) must not rewrite substrings in the command word
				// itself (`ls` -> `l\x05`); only an exact placeholder command word is unknown.
				inner = inner.map((tok, index) => {
					if (index === 0 && replace.length === 1) {
						return tok === replace ? XARGS_UNKNOWN_MARK : tok;
					}
					return tok.includes(replace) ? tok.split(replace).join(XARGS_UNKNOWN_MARK) : tok;
				});
			} else if (!hasArgFile && inner.length > 0) {
				// Without `-a`, xargs appends words read from stdin to the command line.
				inner = [...inner, XARGS_UNKNOWN_MARK];
			}
			if (inner.length === 0) return false;
			return tokensRunGitPush(inner, false, depth + 1, true, gitEnv, aliasState);
		}
		if (wrapper === "chrt") {
			i += 1;
			while (i < tokens.length) {
				const opt = tokens[i]!;
				if (opt === "--") {
					i += 1;
					break;
				}
				if (
					opt === "-T" ||
					opt === "--sched-runtime" ||
					opt === "-P" ||
					opt === "--sched-period" ||
					opt === "-D" ||
					opt === "--sched-deadline"
				) {
					i += 2;
					continue;
				}
				if (/^--(sched-runtime|sched-period|sched-deadline)=/.test(opt)) {
					i += 1;
					continue;
				}
				if (opt.startsWith("-") && opt.length > 1) {
					i += 1;
					continue;
				}
				break;
			}
			// PRIORITY positional.
			if (i < tokens.length) i += 1;
			continue;
		}
		if (wrapper === "taskset") {
			i += 1;
			let consumedCpuList = false;
			while (i < tokens.length) {
				const opt = tokens[i]!;
				if (opt === "--") {
					i += 1;
					break;
				}
				if (opt === "-c" || opt === "--cpu-list") {
					consumedCpuList = true;
					i += 2;
					continue;
				}
				if (opt.startsWith("--cpu-list=") || /^-c.+/.test(opt)) {
					consumedCpuList = true;
					i += 1;
					continue;
				}
				if (opt.startsWith("-") && opt.length > 1) {
					i += 1;
					continue;
				}
				break;
			}
			// Positional MASK only when `-c` / `--cpu-list` did not already supply the CPU list.
			if (!consumedCpuList && i < tokens.length) i += 1;
			continue;
		}
		if (wrapper === "watch") {
			i += 1;
			while (i < tokens.length) {
				const opt = tokens[i]!;
				if (opt === "--") {
					i += 1;
					break;
				}
				if (opt === "-n" || opt === "--interval" || opt === "--equexit") {
					i += 2;
					continue;
				}
				if (/^--(interval|equexit)=/.test(opt) || /^-n.+/.test(opt)) {
					i += 1;
					continue;
				}
				if (opt.startsWith("-") && opt.length > 1) {
					i += 1;
					continue;
				}
				break;
			}
			// `watch` hands its remaining arguments to a shell.
			return i < tokens.length && commandContainsGitPush(tokens.slice(i).join(" "), depth + 1, gitEnv, aliasState);
		}
		if (commandBasename(token) === "find") {
			for (let k = i + 1; k < tokens.length; k++) {
				const t = tokens[k]!;
				if (t !== "-exec" && t !== "-execdir" && t !== "-ok" && t !== "-okdir") continue;
				let end = k + 1;
				while (end < tokens.length && tokens[end] !== ";" && tokens[end] !== "+") end += 1;
				if (commandContainsGitPush(joinShellTokens(tokens.slice(k + 1, end)), depth + 1, gitEnv, aliasState)) return true;
				k = end;
			}
			return false;
		}
		break;
	}

	const rawCommandWord = tokens[i];
	if (rawCommandWord === undefined) return false;
	const commandWord = stripVarMarks(rawCommandWord);
	if (
		rawCommandWord.includes(UNQUOTED_VAR_MARK) ||
		(rawCommandWord.includes(QUOTED_VAR_MARK) && commandBasename(commandWord).includes("$"))
	) {
		// An unquoted variable or variable basename in command-head position could expand to `git`; fail closed only
		// when the trailing words look like a git invocation (`$BIN push`, `"$BIN" -C . push`) so ordinary commands
		// like `$BIN --version` or `"$HOME/bin/rg" push` stay allowed.
		if (aliasState.unresolvedConfig || gitEnvMayRunGitPush(gitEnv, depth)) return true;
		return gitTokensRunPush(tokens.slice(i + 1), aliasState.aliases, new Set(), 0, depth, aliasState);
	}
	if (commandWord.includes(SUBSTITUTION_PLACEHOLDER)) {
		// An unresolved command substitution in command-head position may resolve to `git`/`git push`. If ANY
		// substitution in the token is unquoted (`"$(true)"$(cat payload)`), it can word-split into several words;
		// only when every substitution is double-quoted (`"$(pwd)"`) is it guaranteed to stay a single word.
		const hasUnquotedSub = rawCommandWord
			.replaceAll(`${QUOTED_SUBSTITUTION_MARK}${SUBSTITUTION_PLACEHOLDER}`, "")
			.includes(SUBSTITUTION_PLACEHOLDER);
		if (hasUnquotedSub || aliasState.unresolvedConfig || gitEnvMayRunGitPush(gitEnv, depth)) {
			return true;
		}
		return gitTokensRunPush(tokens.slice(i + 1), aliasState.aliases, new Set(), 0, depth, aliasState);
	}
	if (commandWord.includes(XARGS_UNKNOWN_MARK) || commandWord.includes(PROCESS_SUBSTITUTION_MARK)) return true;
	if (isPwshExecutable(commandWord)) return pwshRunsGitPush(tokens.slice(i + 1), pipedIn, depth, gitEnv, aliasState);
	if (isPosixShellExecutable(commandWord)) {
		const parsed = parsePosixShellArgs(tokens.slice(i + 1), { normalizeWord: stripVarMarks });
		if (parsed.optionValues.some((val) => hasUnknownOrProcSub(val.word))) return true;
		if (parsed.sawCommandFlag) {
			// Missing command operand or an unknown expansion fails closed instead of assuming safe.
			if (!parsed.commandString || hasUnknownOrProcSub(parsed.commandString.word)) return true;
			const argWords = parsed.commandArgs.map((arg) => arg.word);
			return commandContainsGitPush(expandShellPositionals(parsed.commandString.word, argWords), depth + 1, gitEnv, aliasState);
		}
		if (hasUnknownOrProcSub(parsed.scriptWord?.word)) return true;
		if (!parsed.scriptOperand && (parsed.stdinSource || pipedIn || parsed.stdinMode)) {
			return true;
		}
		return false;
	}
	const commandHead = commandBasename(commandWord);
	if (commandHead === "printf") return printfAssignsDangerousGitVar(tokens.slice(i + 1));
	if (commandHead === "git-send-pack" || commandHead === "git-http-push" || commandHead === "git-push") return true;
	if (commandHead === "git-lfs") return gitLfsRunsGitPush(tokens.slice(i + 1));
	if (commandHead === "git") {
		if (aliasState.unresolvedConfig || gitEnvMayRunGitPush(gitEnv, depth)) return true;
		return gitTokensRunPush(tokens.slice(i + 1), aliasState.aliases, new Set(), 0, depth, aliasState);
	}
	if (isKnownLauncherHead(commandHead)) {
		return knownLauncherRunsGitPush(commandHead, tokens.slice(i + 1), depth, gitEnv, aliasState);
	}
	const scriptAnalysis = analyzeDynamicScriptCommand(commandWord, tokens.slice(i + 1));
	if (scriptAnalysis) return scriptExecutionRunsGitPush(scriptAnalysis, depth, gitEnv, aliasState);
	if (isKnownCommandHead(commandHead)) return false;
	if (!allowUnknownLauncherScan) return false;
	const launcherRest = tokens.slice(i + 1);
	if (!isExplicitCommandLauncher(commandHead, launcherRest)) return false;
	return scanExplicitLauncher(commandHead, launcherRest, depth, gitEnv, aliasState);
}

/** `env -S` splits its payload into a command and appends trailing argv words; inspect the combined command. */
function envSplitPayloadRunsPush(
	payload: string | undefined,
	trailing: readonly string[],
	depth: number,
	inheritedGitEnv: GitEnvConfig,
	aliasState?: GitAliasState,
): boolean {
	if (payload === undefined) return false;
	const commandText = trailing.length > 0 ? `${payload} ${joinShellTokens(trailing)}` : payload;
	return commandContainsGitPush(commandText, depth + 1, inheritedGitEnv, aliasState);
}

/** Recursive core: scan substitutions and compound segments of an already-normalized command string. */
function commandContainsGitPush(input: string, depth = 0, inheritedGitEnv?: GitEnvConfig, aliasState?: GitAliasState): boolean {
	if (depth > MAX_COMMAND_NESTING_DEPTH) return true;
	const { segments, pipedSegments, substitutions } = scanShell(input);
	const segmentEnv: GitEnvConfig = new Map(inheritedGitEnv);
	const state: GitAliasState = aliasState ?? { aliases: new Map(), unresolvedConfig: false };
	const restored = restoreSubstitutionPlaceholders(segments, substitutions);
	for (let index = 0; index < restored.length; index++) {
		for (const substitution of substitutions) {
			if (substitution.segmentIndex === index && commandContainsGitPush(substitution.body, depth + 1, segmentEnv, state)) {
				return true;
			}
		}
		const segment = segments[index]!;
		if (
			/(?:^|\s)GIT_CONFIG_(?:COUNT|PARAMETERS|GLOBAL|SYSTEM|KEY_\d+|VALUE_\d+)=\S*/.test(segment) &&
			segment.includes(SUBSTITUTION_PLACEHOLDER)
		) {
			return true;
		}
		const tokens = tokenizeSegment(restored[index]!);
		if (tokensUseDangerousArraySubscript(tokens)) return true;
		if (applyInheritedGitEnvSegment(tokens, segmentEnv)) continue;
		if (tokensRunGitPush(tokens, pipedSegments[index] === true, depth, true, segmentEnv, state)) return true;
	}
	return false;
}

/**
 * True when `command` would invoke `git push` under a POSIX-like shell, including global options,
 * rewritten/quoted command names, env/wrapper prefixes, compound statements, nested shell `-c`
 * strings, and command substitutions. Conservative detector for guard rails — never used for rewriting.
 */
export function containsGitPushCommand(command: string): boolean {
	if (typeof command !== "string" || !command.trim()) return false;
	return commandContainsGitPush(coalesceWindowsGitPaths(command), 0);
}
