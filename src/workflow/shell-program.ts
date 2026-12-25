/**
 * Unified zero-dependency ShellProgram IR, single-pass lexical scanner, substitution/printf/positional
 * evaluators, and policy visitor shared across all static shell guards (`readonly.ts`, `git-push-guard.ts`,
 * `src/rack/guard/shell-scan.ts`, `git-mutate-guard.ts`, `cross-worktree-guard.ts`).
 *
 * Strip-types red line: zero non-`node:*` dependencies and every relative value import keeps `.ts`.
 */

import {
	braceExpansionEnd,
	commandBasename,
	consumeHeredocBody,
	decodeAnsiCEscapes,
	extractUnquotedHeredocSubstitutions,
	findAnsiCQuoteEnd,
	type HeredocSpec,
	ifsExpansionEnd,
	isVariableExpansionStart,
	parseHeredocOperator,
	redirectOperatorEnd,
	variableReferenceEnd,
} from "./shell-lex.ts";

/** Characters that separate simple commands outside quotes; `&&`/`||` split into empty segments harmlessly. */
export const SHELL_SEGMENT_SEPARATORS: ReadonlySet<string> = new Set([";", "&", "|", "\n"]);

/** Shell control keywords that can precede the command word in a segment (`then git push`, `do ...`, `! git push`). */
export const SHELL_CONTROL_KEYWORDS: ReadonlySet<string> = new Set([
	"then", "do", "else", "elif", "if", "while", "until", "!", "{", "}", "(", ")",
]);

/** Bash builtins whose array subscripts undergo arithmetic evaluation (and can run single-quoted `$(...)`). */
export const ARRAY_SUBSCRIPT_BUILTINS: ReadonlySet<string> = new Set([
	"let", "[[", "test", "read", "unset", "declare", "typeset", "local", "readonly", "export",
]);

/** Git environment variables whose values execute an external command or shell. */
export const EXECUTABLE_GIT_ENV_VARS: ReadonlySet<string> = new Set([
	"GIT_SSH_COMMAND",
	"GIT_EXTERNAL_DIFF",
	"GIT_PAGER",
	"GIT_EDITOR",
	"GIT_ASKPASS",
	"GIT_SEQUENCE_EDITOR",
]);

/** Git config keys whose values can execute an external command or shell. */
export const EXECUTABLE_GIT_CONFIG_KEYS: ReadonlySet<string> = new Set([
	"core.fsmonitor",
	"diff.external",
	"core.sshcommand",
	"credential.helper",
	"core.editor",
	"core.pager",
	"core.hookspath",
	"core.gitproxy",
	"core.askpass",
	"sequence.editor",
	"uploadpack.packobjectshook",
	"core.alternaterefscommand",
	"gpg.program",
]);

/** External config includes can inject arbitrary aliases, so any include path assignment fails closed. */
export function isIncludeGitConfigKey(key: string): boolean {
	return /^include\.path$/i.test(key) || /^includeIf\..*\.path$/i.test(key);
}

/** Git config keys whose values can execute an external command or shell. */
export function isExecutableGitConfigKey(key: string): boolean {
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

/** Placeholder substituted for a command substitution in marked-token scans so inner spaces never split the outer word. */
export const SHELL_SUBSTITUTION_PLACEHOLDER = "__shell_substitution__";
/** Internal marker for a backslash-escaped `$` already resolved by an outer shell: literal `$` for a nested command string. */
export const SHELL_ESCAPED_DOLLAR_MARK = "\u0001";
/** Internal marker for a `$` inside single quotes: shell-literal text that must never be expanded. */
export const SHELL_SINGLE_QUOTED_DOLLAR_MARK = "\u0002";
/** Internal marker for a literal backslash-escaped `$` carried in command text: keep the escape in a nested command string. */
export const SHELL_LITERAL_ESCAPED_DOLLAR_MARK = "\u0003";
/** Internal marker for a process substitution (`<(cmd)` / `>(cmd)`): it yields a stream, not command text. */
export const SHELL_PROCESS_SUBSTITUTION_MARK = "\u0004";
/** Internal marker for an unknown word supplied by `xargs` stdin or an `-I` placeholder. */
export const SHELL_XARGS_UNKNOWN_MARK = "\u0005";
/** Internal prefix marking a token that contains an unquoted variable expansion (may undergo IFS word splitting). */
export const SHELL_UNQUOTED_VAR_MARK = "\u0006";
/** Internal prefix marking a token that contains only double-quoted variable expansion(s) (cannot word-split). */
export const SHELL_QUOTED_VAR_MARK = "\u0007";
/** Internal marker for a command substitution inside double quotes: its output stays a single word (no word splitting). */
export const SHELL_QUOTED_SUBSTITUTION_MARK = "\u0008";

export function hasShellVarMark(token: string): boolean {
	return token.includes(SHELL_UNQUOTED_VAR_MARK) || token.includes(SHELL_QUOTED_VAR_MARK);
}

export function stripShellVarMarks(token: string): string {
	return token.replaceAll(SHELL_UNQUOTED_VAR_MARK, "").replaceAll(SHELL_QUOTED_VAR_MARK, "");
}

export function isDynamicShellToken(token: string): boolean {
	return (
		token.includes(SHELL_UNQUOTED_VAR_MARK) ||
		token.includes(SHELL_QUOTED_VAR_MARK) ||
		token.includes(SHELL_SUBSTITUTION_PLACEHOLDER) ||
		token.includes(SHELL_XARGS_UNKNOWN_MARK) ||
		token.includes(SHELL_PROCESS_SUBSTITUTION_MARK)
	);
}

/** Single-quote one or more shell tokens so re-scanning them yields the exact same simple-command words. */
export function joinShellSingleQuotedTokens(tokens: readonly string[]): string {
	return tokens
		.map((token) => stripShellVarMarks(token))
		.map((token) => `'${token.replace(/'/g, "'\\''")}'`)
		.join(" ");
}

export interface ShellExpansion {
	raw: string;
	offset: number;
}

/** One shell word: its folded text, plus whether an unexpanded `$var`/`$(…)`/backtick was dropped while folding it. */
export interface ShellWord {
	text: string;
	expanded: boolean;
	/** True when an expansion touched the command basename itself (not only a directory prefix before `/`, like `$HOME/bin/rg`). */
	basenameExpanded?: boolean;
	/** Raw expansion expressions in source order, with the offset in `text` where each was dropped. */
	expansions?: ShellExpansion[];
	/** True when this word is an actual unquoted output/input redirection operator token. */
	redirectOperator?: boolean;
}

export interface ShellProgramSubstitution {
	index: number;
	body: string;
	kind: "command" | "process" | "heredoc";
	quoted: boolean;
	segmentIndex: number;
}

export interface ShellProgramSegment {
	/** Raw segment text (with command substitutions represented as `${__STEWARD_SUB_N__}` placeholders). */
	raw: string;
	/** Trimmed raw segment text. */
	trimmed: string;
	/** True when the previous segment feeds this segment through a single pipe (`|` or `|&`, including across newlines). */
	pipedIn: boolean;
	/** Tokenized word variants from `tokenizeShellSegment` (primary words plus folded variant when unquoted expansions may disappear). */
	wordVariants: readonly (readonly ShellWord[])[];
	/** Primary token strings (`wordVariants[0].map((w) => w.text)`). */
	tokens: readonly string[];
	/** Resolved command basename of the first non-keyword, non-assignment word (if present). */
	head: string | undefined;
}

/**
 * Single-pass parsed representation of a shell command line.
 *
 * Captures both structural metadata (`balanced`, `hasRedirect`, `hasSubstitution`) and the
 * segmented simple commands + nested substitutions so multiple policies (`readonly`, `gitPush`,
 * `gitStash`, `depInstall`, `crossWorktree`, etc.) can share one parse via `visitShellProgram`.
 */
export interface ShellProgram {
	source: string;
	balanced: boolean;
	hasRedirect: boolean;
	hasSubstitution: boolean;
	segments: readonly ShellProgramSegment[];
	substitutions: readonly ShellProgramSubstitution[];
}

/** Visitor invoked over a parsed `ShellProgram` (returning `true` short-circuits immediately). */
export interface ShellPolicyVisitor {
	onProgram?: (program: ShellProgram) => boolean;
	onSegment?: (segment: ShellProgramSegment, index: number, program: ShellProgram) => boolean;
	onSubstitution?: (substitution: ShellProgramSubstitution, program: ShellProgram) => boolean;
}

/** True when `&` belongs to a `>&` / `<&` / `&>` redirection (e.g. `2>&1`, `>&2`, `<&0`, `&>/dev/null`), not a command separator. */
export function isRedirectAmpersand(text: string, index: number): boolean {
	if (text[index] !== "&") return false;
	if (index > 0 && (text[index - 1] === ">" || text[index - 1] === "<")) {
		let backslashes = 0;
		for (let i = index - 2; i >= 0 && text[i] === "\\"; i--) backslashes += 1;
		if (backslashes % 2 === 0) return true;
	}
	// Bash `&>` / `&>>` / `&>|` stdout+stderr redirect, distinct from `cmd1 && >out` and `cmd1 |& >out`.
	if (text[index + 1] === ">" && text[index - 1] !== "&" && text[index - 1] !== "|") {
		let backslashes = 0;
		for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) backslashes += 1;
		if (backslashes % 2 === 0) return true;
	}
	return false;
}

/** True when `&` belongs to a `>&` redirection (e.g. `>&2` / `>& file`), not a command separator. */
export function isUnescapedAmpersandAfterGreaterThan(text: string, index: number): boolean {
	if (index <= 0 || text[index - 1] !== ">") return false;
	let backslashes = 0;
	for (let i = index - 2; i >= 0 && text[i] === "\\"; i--) backslashes += 1;
	return backslashes % 2 === 0;
}

/** True when `|` at `index` is the noclobber suffix of an unescaped output redirect (`>|`, `>>|`, `&>|`, `1>|`), not a pipe. */
export function isNoclobberRedirectPipe(command: string, index: number): boolean {
	if (command[index] !== "|" || index === 0 || command[index - 1] !== ">") return false;
	let backslashes = 0;
	for (let i = index - 2; i >= 0 && command[i] === "\\"; i--) backslashes += 1;
	return backslashes % 2 === 0;
}

/** Extract the balanced `$(...)` / `<(...)` / `>(...)` body starting right after the opening `(`; returns `{ inner, end }`. */
export function extractParenSubstitution(
	input: string,
	from: number,
	options?: { dropLineContinuation?: boolean },
): { inner: string; end: number } {
	const dropLineContinuation = options?.dropLineContinuation === true;
	let depth = 1;
	let quote = 0;
	let atWordStart = true;
	let inner = "";
	for (let i = from; i < input.length; i++) {
		const ch = input[i]!;
		const next = input[i + 1];
		if (quote === 1) {
			if (dropLineContinuation) inner += ch;
			if (ch === "'") quote = 0;
			continue;
		}
		if (quote === 0 && atWordStart && ch === "#") {
			// A word-start `#` comments through the newline; parentheses/quotes inside it must not affect the scan.
			const lineEnd = input.indexOf("\n", i);
			const stop = lineEnd === -1 ? input.length : lineEnd;
			if (dropLineContinuation) inner += input.slice(i, stop);
			i = lineEnd === -1 ? input.length : lineEnd - 1;
			continue;
		}
		if (ch === "\\" && next !== undefined) {
			if (dropLineContinuation) {
				if (next !== "\n") inner += ch + next;
			}
			if (next !== "\n") atWordStart = false;
			i++;
			continue;
		}
		if (quote === 2) {
			if (dropLineContinuation) inner += ch;
			if (ch === '"') quote = 0;
			continue;
		}
		if (ch === "$" && next === "'") {
			const end = findAnsiCQuoteEnd(input, i + 1);
			const sliceEnd = end < input.length ? end + 1 : input.length;
			if (dropLineContinuation) inner += input.slice(i, sliceEnd);
			i = end < input.length ? end : input.length - 1;
			atWordStart = false;
			continue;
		}
		if (ch === "'") {
			quote = 1;
			if (dropLineContinuation) inner += ch;
			atWordStart = false;
			continue;
		}
		if (ch === '"') {
			quote = 2;
			if (dropLineContinuation) inner += ch;
			atWordStart = false;
			continue;
		}
		if (ch === "(") {
			depth += 1;
			if (dropLineContinuation) inner += ch;
			atWordStart = true;
			continue;
		}
		if (ch === ")") {
			depth -= 1;
			if (depth === 0) {
				return {
					inner: dropLineContinuation ? inner : input.slice(from, i),
					end: i + 1,
				};
			}
			if (dropLineContinuation) inner += ch;
			atWordStart = true;
			continue;
		}
		if (dropLineContinuation) inner += ch;
		atWordStart =
			ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === ";" || ch === "|" || ch === "&";
	}
	return {
		inner: dropLineContinuation ? inner : input.slice(from),
		end: input.length,
	};
}

/** Extract a backtick substitution body starting right after the opening backtick. */
export function extractBacktickSubstitution(
	input: string,
	from: number,
	options?: { unescapeAll?: boolean },
): { inner: string; end: number } {
	const unescapeAll = options?.unescapeAll === true;
	let inner = "";
	for (let i = from; i < input.length; i++) {
		const ch = input[i]!;
		const next = input[i + 1];
		if (ch === "\\" && next !== undefined) {
			if (unescapeAll) {
				if (next !== "\n") inner += next;
			} else {
				inner += ch + next;
			}
			i++;
			continue;
		}
		if (ch === "`") return { inner, end: i + 1 };
		inner += ch;
	}
	return { inner, end: input.length };
}

export interface SplitShellResult {
	segments: string[];
	substitutions: string[];
}

export interface MarkedShellScanResult {
	segments: string[];
	pipedSegments: boolean[];
	substitutions: Array<{ body: string; process: boolean; segmentIndex: number }>;
}

export interface ReadOnlyShellScanResult {
	ok: boolean;
	segments: string[];
	redirect: boolean;
	subst: boolean;
}

interface CoreShellScanOptions {
	mode: "worktree" | "marked" | "readonly";
}

interface CoreShellScanOutput {
	segments: string[];
	pipedSegments: boolean[];
	substitutions: ShellProgramSubstitution[];
	balanced: boolean;
	hasRedirect: boolean;
	hasSubstitution: boolean;
}

/**
 * Canonical single-pass lexical scanner for shell command lines.
 *
 * Modes differ only in dialect-specific emission while sharing one quote/escape/comment/heredoc/
 * substitution state machine:
 * - `"worktree"`: emits `${__STEWARD_SUB_N__}` placeholders, splits on `(`/`)` & standalone `{`/`}`,
 *   tracks `${...}` parameter quote nesting, drops empty segments.
 * - `"marked"`: emits `SHELL_SUBSTITUTION_PLACEHOLDER` / `SHELL_PROCESS_SUBSTITUTION_MARK`, keeps
 *   empty segments so `pipedSegments` aligns 1:1 with `segments`, preserves `(` / `)` for token-level handling.
 * - `"readonly"`: keeps original segment text, tracks unquoted `<`/`>` (`hasRedirect`) and all shell
 *   substitutions/brace expansions (`hasSubstitution`), fails closed on unclosed quotes or dangling `\`.
 */
function scanShellCore(input: string, options: CoreShellScanOptions): CoreShellScanOutput {
	const { mode } = options;
	const segments: string[] = [];
	const pipedSegments: boolean[] = [];
	const substitutions: ShellProgramSubstitution[] = [];
	const pendingHeredocs: HeredocSpec[] = [];
	const parameterQuotes: number[] = [];
	const braceStack: boolean[] = [];
	let current = "";
	let nextPiped = false;
	let quote = 0; // 0 = outside, 1 = single quote, 2 = double quote
	let atWordStart = true;
	let hasRedirect = false;
	let hasSubstitution = false;

	const emitSegment = (sep: string, sepIndex: number): void => {
		if (mode === "worktree") {
			const trimmed = current.trim();
			if (trimmed) {
				segments.push(trimmed);
				pipedSegments.push(nextPiped);
			}
		} else if (mode === "readonly") {
			segments.push(current);
			pipedSegments.push(nextPiped);
		} else {
			segments.push(current);
			pipedSegments.push(nextPiped);
		}
		const trimmedCurrent = current.trim();
		const keepPipeAcrossNewline =
			sep === "\n" && nextPiped && (trimmedCurrent === "" || trimmedCurrent.startsWith("#"));
		current = "";
		atWordStart = true;
		if (sep === "|") {
			nextPiped = input[sepIndex - 1] !== "|" && input[sepIndex + 1] !== "|";
		} else if (sep === "&" && input[sepIndex - 1] === "|") {
			nextPiped = true;
		} else if (keepPipeAcrossNewline) {
			nextPiped = true;
		} else {
			nextPiped = false;
		}
	};

	const consumePendingHeredocs = (afterNewline: number): number => {
		let bodyPos = afterNewline;
		const ownerSegment = Math.max(0, segments.length - 1);
		for (const spec of pendingHeredocs.splice(0)) {
			const consumed = consumeHeredocBody(input, bodyPos, spec);
			if (!spec.quoted) {
				for (const sub of extractUnquotedHeredocSubstitutions(consumed.body)) {
					hasSubstitution = true;
					substitutions.push({
						index: substitutions.length,
						body: sub,
						kind: "heredoc",
						quoted: false,
						segmentIndex: ownerSegment,
					});
				}
			}
			bodyPos = consumed.end;
		}
		return bodyPos;
	};

	for (let i = 0; i < input.length; i++) {
		const ch = input[i]!;
		const next = input[i + 1];

		if (quote === 1) {
			current += ch;
			if (ch === "'") quote = 0;
			continue;
		}

		// Readonly mode: track substitutions/redirects/brace expansions conservatively without stripping comments or heredocs.
		if (mode === "readonly") {
			if (quote === 2) {
				if (ch === "\\" && next !== undefined) {
					current += ch + next;
					i++;
					continue;
				}
				if (ch === "`" || (ch === "$" && (next === "(" || next === "{"))) hasSubstitution = true;
				current += ch;
				if (ch === '"') quote = 0;
				continue;
			}
			if (ch === "\\" && next !== undefined) {
				current += ch + next;
				i++;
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
			if (ch === ">" || ch === "<") hasRedirect = true;
			if (ch === "`" || (ch === "$" && (next === "(" || next === "{" || next === "'" || next === '"'))) {
				hasSubstitution = true;
			}
			if (ch === "{") {
				braceStack.push(false);
			} else if (ch === "}" && braceStack.length > 0) {
				const hadExpand = braceStack.pop()!;
				if (hadExpand) {
					hasSubstitution = true;
					if (braceStack.length > 0) braceStack[braceStack.length - 1] = true;
				}
			} else if (braceStack.length > 0 && (ch === "," || (ch === "." && next === "."))) {
				braceStack[braceStack.length - 1] = true;
			}
			if (ch === "|" || ch === "&" || ch === ";" || ch === "\n") {
				emitSegment(ch, i);
				continue;
			}
			current += ch;
			continue;
		}

		// Worktree mode preserves `${...}` parameter expansion nesting so inner quotes/separators stay in the word.
		if (mode === "worktree") {
			if (ch === "$" && next === "{") {
				hasSubstitution = true;
				parameterQuotes.push(quote);
				current += "${";
				i++;
				atWordStart = false;
				continue;
			}
			if (parameterQuotes.length > 0 && ch === "}") {
				quote = parameterQuotes.pop()!;
				current += ch;
				continue;
			}
		}

		// Marked mode handles `#` comments and ANSI-C `$'...'` before backslash/quote handling.
		if (mode === "marked" && quote === 0 && atWordStart && ch === "#") {
			const lineEnd = input.indexOf("\n", i);
			i = lineEnd === -1 ? input.length : lineEnd - 1;
			continue;
		}
		if (quote === 0 && parameterQuotes.length === 0 && ch === "$" && next === "'") {
			hasSubstitution = true;
			const end = findAnsiCQuoteEnd(input, i + 1);
			const sliceEnd = end < input.length ? end + 1 : input.length;
			current += input.slice(i, sliceEnd);
			atWordStart = false;
			i = end < input.length ? end : input.length - 1;
			continue;
		}

		// In marked mode, `\` escapes apply before checking `$(` or `` ` `` (e.g. `"\$(...)"` is literal).
		if (mode === "marked" && ch === "\\" && next !== undefined) {
			if (next === "\n") {
				i++;
				continue;
			}
			current += ch + next;
			atWordStart = false;
			i++;
			continue;
		}

		// Backtick command substitution (executed both outside quotes and inside double quotes).
		if (ch === "`") {
			hasSubstitution = true;
			const found = extractBacktickSubstitution(input, i + 1, { unescapeAll: mode === "worktree" });
			const idx = substitutions.length;
			substitutions.push({
				index: idx,
				body: found.inner,
				kind: "command",
				quoted: quote === 2,
				segmentIndex: segments.length,
			});
			current +=
				mode === "worktree"
					? `\${__STEWARD_SUB_${idx}__}`
					: (quote === 2 ? SHELL_QUOTED_SUBSTITUTION_MARK : "") + SHELL_SUBSTITUTION_PLACEHOLDER;
			atWordStart = false;
			i = found.end - 1;
			continue;
		}

		// `$(...)` command substitution (executed both outside quotes and inside double quotes).
		if (ch === "$" && next === "(") {
			hasSubstitution = true;
			const found = extractParenSubstitution(input, i + 2, { dropLineContinuation: mode === "worktree" });
			const idx = substitutions.length;
			substitutions.push({
				index: idx,
				body: found.inner,
				kind: "command",
				quoted: quote === 2,
				segmentIndex: segments.length,
			});
			current +=
				mode === "worktree"
					? `\${__STEWARD_SUB_${idx}__}`
					: (quote === 2 ? SHELL_QUOTED_SUBSTITUTION_MARK : "") + SHELL_SUBSTITUTION_PLACEHOLDER;
			atWordStart = false;
			i = found.end - 1;
			continue;
		}

		// Process substitution (`<(cmd)` / `>(cmd)`) outside quotes.
		if (mode === "marked" && quote === 0 && (ch === "<" || ch === ">") && next === "(") {
			hasRedirect = true;
			hasSubstitution = true;
			const found = extractParenSubstitution(input, i + 2);
			const idx = substitutions.length;
			substitutions.push({
				index: idx,
				body: found.inner,
				kind: "process",
				quoted: false,
				segmentIndex: segments.length,
			});
			current += ` ${SHELL_PROCESS_SUBSTITUTION_MARK} `;
			atWordStart = false;
			i = found.end - 1;
			continue;
		}

		if (quote === 2) {
			if (ch === "\\" && next !== undefined) {
				if (next === "\n") {
					i++;
					continue;
				}
				current += ch + next;
				i++;
				continue;
			}
			if (ch === "$" && next === "{") hasSubstitution = true;
			current += ch;
			if (ch === '"') {
				quote = 0;
				atWordStart = false;
			}
			continue;
		}

		if (ch === "\\" && next !== undefined) {
			if (next === "\n") {
				i++;
				continue;
			}
			current += ch + next;
			i++;
			atWordStart = false;
			continue;
		}

		if (ch === "'") {
			quote = 1;
			current += ch;
			atWordStart = false;
			continue;
		}
		if (ch === '"') {
			quote = 2;
			current += ch;
			atWordStart = false;
			continue;
		}

		if (parameterQuotes.length > 0) {
			current += ch;
			continue;
		}

		if (ch === "#" && atWordStart) {
			const lineEnd = input.indexOf("\n", i);
			i = lineEnd === -1 ? input.length : lineEnd - 1;
			continue;
		}

		if (ch === ">" || ch === "<") hasRedirect = true;
		if (ch === "$" && (next === "{" || next === '"')) hasSubstitution = true;

		// Track unquoted brace expansion `{a,b}` / `{a..z}` for IR metadata.
		if (ch === "{") {
			braceStack.push(false);
		} else if (ch === "}" && braceStack.length > 0) {
			const hadExpand = braceStack.pop()!;
			if (hadExpand) {
				hasSubstitution = true;
				if (braceStack.length > 0) braceStack[braceStack.length - 1] = true;
			}
		} else if (braceStack.length > 0 && (ch === "," || (ch === "." && next === "."))) {
			braceStack[braceStack.length - 1] = true;
		}

		// Here-string redirection (`<<<`).
		if (ch === "<" && next === "<" && input[i + 2] === "<") {
			current += "<<<";
			atWordStart = false;
			i += 2;
			continue;
		}
		// POSIX heredoc redirection (`<<EOF`, `<<'EOF'`, `<<-EOF`, etc.).
		if (ch === "<" && next === "<" && input[i + 2] !== "<") {
			const parsed = parseHeredocOperator(input, i);
			if (parsed) {
				current += input.slice(i, parsed.end);
				pendingHeredocs.push(parsed.spec);
				atWordStart = false;
				i = parsed.end - 1;
				continue;
			}
		}

		const isSep =
			mode === "marked"
				? ch === ";" ||
					ch === "\n" ||
					(ch === "&" && !isRedirectAmpersand(input, i)) ||
					(ch === "|" && !isNoclobberRedirectPipe(input, i))
				: ch === ";" ||
					ch === "\n" ||
					(ch === "&" && !isRedirectAmpersand(input, i)) ||
					(ch === "|" && !isNoclobberRedirectPipe(input, i)) ||
					ch === "(" ||
					ch === ")";

		if (isSep) {
			emitSegment(ch, i);
			if (ch === "\n" && pendingHeredocs.length > 0) {
				i = consumePendingHeredocs(i + 1) - 1;
			}
			continue;
		}

		// Worktree mode treats standalone `{`/`}` reserved words as segment boundaries while preserving `{a,b}` and `{}`.
		if (
			mode === "worktree" &&
			(ch === "{" || ch === "}") &&
			atWordStart &&
			(next === undefined || /[\s;|&()]/.test(next))
		) {
			emitSegment(ch, i);
			continue;
		}

		current += ch;
		atWordStart = mode === "marked" ? ch === " " || ch === "\t" || ch === "\r" : /\s/.test(ch);
	}

	if (mode === "worktree") {
		const trimmed = current.trim();
		if (trimmed) {
			segments.push(trimmed);
			pipedSegments.push(nextPiped);
		}
	} else {
		segments.push(current);
		pipedSegments.push(nextPiped);
	}

	const balanced = quote === 0 && !input.endsWith("\\");
	return {
		segments: mode === "readonly" ? segments.map((part) => part.trim()).filter(Boolean) : segments,
		pipedSegments,
		substitutions,
		balanced,
		hasRedirect,
		hasSubstitution,
	};
}

/**
 * Split a shell command into segments with quote and heredoc awareness, skipping `#` comments
 * outside quotes and collecting nested scripts inside `$()` and backticks (including unquoted
 * heredoc bodies).
 */
export function splitShellSegments(command: string): SplitShellResult {
	const scanned = scanShellCore(command, { mode: "worktree" });
	return {
		segments: scanned.segments,
		substitutions: scanned.substitutions.map((sub) => sub.body),
	};
}

/**
 * Split `input` into simple-command segments on unquoted separators, preserving pipe linkage and
 * collecting command/process/heredoc substitution bodies for `git-push-guard.ts`.
 */
export function scanMarkedShell(input: string): MarkedShellScanResult {
	const scanned = scanShellCore(input, { mode: "marked" });
	return {
		segments: scanned.segments,
		pipedSegments: scanned.pipedSegments,
		substitutions: scanned.substitutions.map((sub) => ({
			body: sub.body,
			process: sub.kind === "process",
			segmentIndex: sub.segmentIndex,
		})),
	};
}

/**
 * Quote-aware scan for degraded read-only allowlist checks (`readonly.ts`).
 * Fails closed (`ok: false`) on unclosed quotes or dangling trailing backslashes.
 */
export function scanReadOnlyShell(command: string): ReadOnlyShellScanResult {
	const scanned = scanShellCore(command, { mode: "readonly" });
	if (!scanned.balanced) {
		return { ok: false, segments: [], redirect: false, subst: false };
	}
	return {
		ok: true,
		segments: scanned.segments,
		redirect: scanned.hasRedirect,
		subst: scanned.hasSubstitution,
	};
}

/**
 * Tokenize a shell segment into `ShellWord` variants (primary + folded variant when an unquoted expansion
 * may disappear and shift subsequent words into option value slots).
 */
export function tokenizeShellSegment(segment: string): ShellWord[][] {
	const words: ShellWord[] = [];
	const folded: ShellWord[] = [];
	let cur = "";
	let hasToken = false;
	let unquotedExpansion = false;
	let basenameExpanded = false;
	let quote = 0;
	let expansions: ShellExpansion[] = [];

	const finishWord = () => {
		if (hasToken || unquotedExpansion) {
			words.push({
				text: cur,
				expanded: unquotedExpansion,
				basenameExpanded: basenameExpanded || (!hasToken && unquotedExpansion),
				expansions: expansions.length > 0 ? [...expansions] : undefined,
			});
		}
		if (hasToken) folded.push({ text: cur, expanded: false, basenameExpanded: false });
		cur = "";
		hasToken = false;
		unquotedExpansion = false;
		basenameExpanded = false;
		expansions = [];
	};

	for (let i = 0; i < segment.length; i++) {
		const ch = segment[i]!;
		const next = segment[i + 1];
		if (quote === 1) {
			if (ch === "'") quote = 0;
			else {
				if (ch === "/" || ch === "\\") basenameExpanded = false;
				cur += ch;
			}
			hasToken = true;
			continue;
		}
		if (quote === 2) {
			if (ch === "$") {
				const end = next === "{" ? braceExpansionEnd(segment, i) : variableReferenceEnd(segment, i);
				if (end >= 0) {
					expansions.push({ raw: segment.slice(i, end + 1), offset: cur.length });
					unquotedExpansion = true;
					basenameExpanded = true;
					i = end;
					continue;
				}
			}
			if (ch === "\\" && next !== undefined) {
				if (next !== "\n") {
					if (next === "/" || next === "\\") basenameExpanded = false;
					cur += next;
				}
				i++;
			} else if (ch === '"') {
				quote = 0;
			} else {
				if (ch === "/" || ch === "\\") basenameExpanded = false;
				cur += ch;
			}
			hasToken = true;
			continue;
		}
		if (ch === "\\" && next !== undefined) {
			if (next === "\n") {
				i++;
				continue;
			}
			if (next === "/" || next === "\\") basenameExpanded = false;
			cur += next;
			i++;
			hasToken = true;
			continue;
		}
		if (ch === "$" && next === '"') {
			quote = 2;
			hasToken = true;
			i++;
			continue;
		}
		if (ch === "$") {
			const ifsEnd = ifsExpansionEnd(segment, i);
			if (ifsEnd >= 0) {
				finishWord();
				i = ifsEnd;
				continue;
			}
			const end = next === "{" ? braceExpansionEnd(segment, i) : variableReferenceEnd(segment, i);
			if (end >= 0) {
				expansions.push({ raw: segment.slice(i, end + 1), offset: cur.length });
				unquotedExpansion = true;
				basenameExpanded = true;
				i = end;
				continue;
			}
		}
		if (ch === "$" && next === "'") {
			const end = findAnsiCQuoteEnd(segment, i + 1);
			if (end < segment.length) {
				const decoded = decodeAnsiCEscapes(segment.slice(i + 2, end));
				if (decoded.includes("/") || decoded.includes("\\")) basenameExpanded = false;
				cur += decoded;
				hasToken = true;
				i = end;
				continue;
			}
		}
		if (ch === "'") {
			quote = 1;
			hasToken = true;
			continue;
		}
		if (ch === '"') {
			quote = 2;
			hasToken = true;
			continue;
		}
		if (ch === "&" && next === ">" && segment[i - 1] !== "&" && segment[i - 1] !== "|") {
			finishWord();
			let opEnd = redirectOperatorEnd(segment, i + 1);
			if (segment[opEnd + 1] === "|") opEnd += 1;
			const op = segment.slice(i, opEnd + 1);
			words.push({ text: op, expanded: false, basenameExpanded: false, redirectOperator: true });
			folded.push({ text: op, expanded: false, basenameExpanded: false, redirectOperator: true });
			i = opEnd;
			continue;
		}
		if (ch === "<" || ch === ">") {
			let opEnd = redirectOperatorEnd(segment, i);
			if (ch === ">" && segment[opEnd + 1] === "|") opEnd += 1;
			let op = "";
			if (hasToken && !unquotedExpansion && /^\d+$/.test(cur)) {
				op = cur;
			} else {
				finishWord();
			}
			op += segment.slice(i, opEnd + 1);
			cur = "";
			hasToken = false;
			unquotedExpansion = false;
			basenameExpanded = false;
			expansions = [];
			words.push({ text: op, expanded: false, basenameExpanded: false, redirectOperator: true });
			folded.push({ text: op, expanded: false, basenameExpanded: false, redirectOperator: true });
			i = opEnd;
			continue;
		}
		if (/\s/.test(ch)) {
			finishWord();
			continue;
		}
		if (ch === "/" || ch === "\\") basenameExpanded = false;
		cur += ch;
		hasToken = true;
	}
	finishWord();
	return words.length === folded.length ? [words] : [words, folded];
}

/**
 * POSIX-style marked word splitter used by `git-push-guard.ts`.
 * Tracks unquoted vs double-quoted variable marks, escaped `$` markers, IFS word splitting,
 * redirect splitting, and subshell `(`/`)` tokens.
 */
export function tokenizeMarkedShellSegment(segment: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let inToken = false;
	let tokenHasUnquotedVar = false;
	let tokenHasQuotedVar = false;
	let quote = 0;
	const flushToken = (): void => {
		if (!inToken) return;
		const prefix = tokenHasUnquotedVar
			? SHELL_UNQUOTED_VAR_MARK
			: tokenHasQuotedVar
				? SHELL_QUOTED_VAR_MARK
				: "";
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
				if (next === "$") current += SHELL_ESCAPED_DOLLAR_MARK;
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
			quote = 2;
			inToken = true;
			i++;
			continue;
		}
		if (ch === "$") {
			const ifsEnd = ifsExpansionEnd(segment, i);
			if (ifsEnd >= 0) {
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
			current += next === "$" ? SHELL_ESCAPED_DOLLAR_MARK : next;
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
		if (ch === "&" && next === ">" && segment[i - 1] !== "&" && segment[i - 1] !== "|") {
			flushToken();
			let opEnd = redirectOperatorEnd(segment, i + 1);
			if (segment[opEnd + 1] === "|") opEnd += 1;
			tokens.push(segment.slice(i, opEnd + 1));
			i = opEnd;
			continue;
		}
		if (ch === "<" || ch === ">") {
			let opEnd = redirectOperatorEnd(segment, i);
			if (ch === ">" && segment[opEnd + 1] === "|") opEnd += 1;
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

/**
 * Strict POSIX word splitter for `readonly.ts`: stops on unquoted word-start `#` comments and
 * returns `undefined` on any unclosed quote or dangling trailing backslash.
 */
export function tokenizeReadOnlySegment(segment: string): string[] | undefined {
	const tokens: string[] = [];
	let current = "";
	let inToken = false;
	let quote = 0;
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
				if (next === undefined) return undefined;
				if (next === '"' || next === "\\" || next === "$" || next === "`") current += next;
				else current += ch + next;
				i++;
				continue;
			}
			if (ch === '"') quote = 0;
			else current += ch;
			continue;
		}
		if (/\s/.test(ch)) {
			if (inToken) {
				tokens.push(current);
				current = "";
				inToken = false;
			}
			continue;
		}
		if (ch === "#" && !inToken) break;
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
		if (ch === "\\") {
			if (next === undefined) return undefined;
			current += next;
			inToken = true;
			i++;
			continue;
		}
		current += ch;
		inToken = true;
	}
	if (quote !== 0) return undefined;
	if (inToken) tokens.push(current);
	return tokens;
}

/** Resolve the leading command basename of one tokenized segment, skipping shell keywords and env assignments. */
function resolveSegmentHead(tokens: readonly string[]): string | undefined {
	for (const token of tokens) {
		if (!token) continue;
		if (SHELL_CONTROL_KEYWORDS.has(token)) continue;
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) continue;
		return commandBasename(token, { stripExe: true });
	}
	return undefined;
}

/**
 * Parse a shell command string into a single reusable `ShellProgram` IR.
 *
 * One lexical pass populates structural flags (`balanced`, `hasRedirect`, `hasSubstitution`),
 * every simple-command segment (with word variants, tokens, pipe linkage, and leading head),
 * and every nested command/process/heredoc substitution.
 */
export function parseShellProgram(command: string): ShellProgram {
	const scanned = scanShellCore(command, { mode: "worktree" });
	const segments: ShellProgramSegment[] = scanned.segments.map((raw, index) => {
		const trimmed = raw.trim();
		const wordVariants = tokenizeShellSegment(trimmed);
		const tokens = (wordVariants[0] ?? []).map((word) => word.text);
		return {
			raw,
			trimmed,
			pipedIn: scanned.pipedSegments[index] === true,
			wordVariants,
			tokens,
			head: resolveSegmentHead(tokens),
		};
	});
	return {
		source: command,
		balanced: scanned.balanced,
		hasRedirect: scanned.hasRedirect,
		hasSubstitution: scanned.hasSubstitution,
		segments,
		substitutions: scanned.substitutions,
	};
}

/**
 * Run a `ShellPolicyVisitor` over a pre-parsed `ShellProgram` (short-circuiting on the first `true`).
 */
export function visitShellProgram(program: ShellProgram, visitor: ShellPolicyVisitor): boolean {
	if (visitor.onProgram?.(program)) return true;
	for (let i = 0; i < program.segments.length; i++) {
		if (visitor.onSegment?.(program.segments[i]!, i, program)) return true;
	}
	for (const substitution of program.substitutions) {
		if (visitor.onSubstitution?.(substitution, program)) return true;
	}
	return false;
}

/**
 * Parse `command` once into a `ShellProgram` IR and evaluate every named policy visitor over it.
 */
export function evaluateShellPolicies<T extends Record<string, ShellPolicyVisitor>>(
	command: string,
	policies: T,
): { program: ShellProgram; results: { [K in keyof T]: boolean } } {
	const program = parseShellProgram(command);
	const results = {} as { [K in keyof T]: boolean };
	for (const key of Object.keys(policies) as Array<keyof T>) {
		results[key] = visitShellProgram(program, policies[key]!);
	}
	return { program, results };
}

/** Decode shell-style backslash escapes for static echo/printf output inference. */
export function decodeShellEscapes(input: string, octalMode: "echo" | "printf", stopOnC: boolean): string {
	let out = "";
	for (let i = 0; i < input.length; i++) {
		const ch = input[i]!;
		if (ch !== "\\" || i + 1 >= input.length) {
			out += ch;
			continue;
		}
		const next = input[i + 1]!;
		i++;
		switch (next) {
			case "a":
				out += "\x07";
				break;
			case "b":
				out += "\b";
				break;
			case "c":
				if (stopOnC) return out;
				out += "\\c";
				break;
			case "e":
			case "E":
				out += "\x1b";
				break;
			case "f":
				out += "\f";
				break;
			case "n":
				out += "\n";
				break;
			case "r":
				out += "\r";
				break;
			case "t":
				out += "\t";
				break;
			case "v":
				out += "\v";
				break;
			case "\\":
				out += "\\";
				break;
			case "x": {
				let hex = "";
				while (hex.length < 2 && i + 1 < input.length && /[0-9a-fA-F]/.test(input[i + 1]!)) {
					i++;
					hex += input[i]!;
				}
				out += hex.length > 0 ? String.fromCharCode(Number.parseInt(hex, 16)) : "\\x";
				break;
			}
			case "u":
			case "U": {
				const maxDigits = next === "u" ? 4 : 8;
				let hex = "";
				while (hex.length < maxDigits && i + 1 < input.length && /[0-9a-fA-F]/.test(input[i + 1]!)) {
					i++;
					hex += input[i]!;
				}
				if (hex.length === 0) {
					out += `\\${next}`;
				} else {
					const code = Number.parseInt(hex, 16);
					try {
						out += String.fromCodePoint(code);
					} catch {
						out += `\\${next}${hex}`;
					}
				}
				break;
			}
			default: {
				if (/[0-7]/.test(next)) {
					let digits = next;
					const maxDigits = octalMode === "echo" && next === "0" ? 4 : 3;
					while (digits.length < maxDigits && i + 1 < input.length && /[0-7]/.test(input[i + 1]!)) {
						i++;
						digits += input[i]!;
					}
					out += String.fromCharCode(Number.parseInt(digits, 8) & 0xff);
				} else {
					out += `\\${next}`;
				}
			}
		}
	}
	return out;
}

const MAX_PRINTF_INFERENCE_CHARS = 8_192;
const MAX_PRINTF_ZERO_PAD_CHARS = 64;

/**
 * OOM-safe padding for static `printf` output inference.
 * Space padding of arbitrary width (`%250000000s` or `%-250000000s`) only acts as whitespace separation
 * for shell tokenization, so oversized widths collapse to a single space instead of allocating huge strings.
 */
export function padPrintfValue(
	value: string,
	width: number | undefined,
	left: boolean,
	zero: boolean,
): string | undefined {
	if (width === undefined || !Number.isFinite(width) || width <= value.length) return value;
	const padLen = width - value.length;
	if (zero && !left) {
		if (padLen > MAX_PRINTF_ZERO_PAD_CHARS) return undefined;
		return "0".repeat(padLen) + value;
	}
	const effectivePad = padLen > MAX_PRINTF_ZERO_PAD_CHARS ? " " : " ".repeat(padLen);
	return left ? value + effectivePad : effectivePad + value;
}

export interface FormatPrintfOptions {
	/** `"printf"` uses `decodeShellEscapes(..., "printf", false)`; `"ansi"` uses `decodeAnsiCEscapes(..., { truncateAtC: true })`. */
	decodeMode?: "printf" | "ansi";
	/** When true (default), coerce `%d`/`%u`/`%o`/`%x`/`%f` numerically; when false, keep raw string values. */
	numericCoercion?: boolean;
	/** When true, treat missing positional/sequential args as empty skips without emitting extra text (git-push-guard mode). */
	skipMissingArgs?: boolean;
}

/**
 * Unified static POSIX/bash `printf` formatter.
 *
 * Supports `%N$` positional specifiers, `[-+ #0']` flags, `*` (including negative `*` left-align) &
 * numeric width, `.*` & numeric precision, `hlLjzt` length modifiers, `%s`/`%b`/`%q`/`%c` and numeric
 * conversions, bounded output length (`8192` chars), OOM-safe width padding, and loop termination on
 * non-advancing positional formats (`printf '%1$s' a b`).
 */
export function formatPrintfOutput(
	rawFormat: string,
	args: readonly string[],
	options?: FormatPrintfOptions,
): string | undefined {
	const decodeMode = options?.decodeMode ?? "printf";
	const numericCoercion = options?.numericCoercion ?? true;
	const skipMissingArgs = options?.skipMissingArgs === true;
	const decodedFormat =
		decodeMode === "ansi"
			? decodeAnsiCEscapes(rawFormat, { truncateAtC: true })
			: decodeShellEscapes(rawFormat, "printf", false);
	let output = "";
	let argIndex = 0;
	let highest = 0;
	let cycles = 0;
	do {
		const startArgIndex = argIndex;
		const startHighest = highest;
		let consumed = false;
		let cycleOutput = "";
		let i = 0;
		const takeSeqArg = (): string | undefined => {
			if (argIndex < args.length) {
				const value = args[argIndex++]!;
				highest = Math.max(highest, argIndex);
				consumed = true;
				return value;
			}
			argIndex++;
			return undefined;
		};
		while (i < decodedFormat.length) {
			const ch = decodedFormat[i]!;
			if (ch !== "%") {
				cycleOutput += ch;
				i++;
				continue;
			}
			if (decodedFormat[i + 1] === "%") {
				cycleOutput += "%";
				i += 2;
				continue;
			}
			const percentStart = i;
			i++;
			// Optional `N$` positional specifier.
			let position: number | undefined;
			{
				let p = i;
				while (p < decodedFormat.length && /[0-9]/.test(decodedFormat[p]!)) p++;
				if (p > i && decodedFormat[p] === "$") {
					position = Number.parseInt(decodedFormat.slice(i, p), 10);
					i = p + 1;
				}
			}
			let flags = "";
			while (i < decodedFormat.length && "-+ #0'".includes(decodedFormat[i]!)) {
				flags += decodedFormat[i]!;
				i++;
			}
			let left = flags.includes("-");
			let width: number | undefined;
			if (decodedFormat[i] === "*") {
				const rawWidth = takeSeqArg();
				if (rawWidth !== undefined) {
					const parsedWidth = Math.trunc(Number(rawWidth) || 0);
					if (parsedWidth < 0) left = true;
					width = Math.abs(parsedWidth);
				}
				i++;
			} else {
				let digits = "";
				while (i < decodedFormat.length && /[0-9]/.test(decodedFormat[i]!)) {
					digits += decodedFormat[i]!;
					i++;
				}
				if (digits) width = Number(digits);
			}
			let precision: number | undefined;
			if (decodedFormat[i] === ".") {
				i++;
				if (decodedFormat[i] === "*") {
					const rawPrec = takeSeqArg();
					precision = Math.trunc(Number(rawPrec ?? "0") || 0);
					i++;
				} else {
					let digits = "";
					while (i < decodedFormat.length && /[0-9]/.test(decodedFormat[i]!)) {
						digits += decodedFormat[i]!;
						i++;
					}
					precision = digits ? Number(digits) : 0;
				}
			}
			while (i < decodedFormat.length && "hlLjzt".includes(decodedFormat[i]!)) i++;
			const spec = decodedFormat[i];
			if (spec === undefined) {
				cycleOutput += decodedFormat.slice(percentStart);
				break;
			}
			i++;
			let rawArgOpt: string | undefined;
			if (position !== undefined) {
				const targetIndex = position - 1;
				if (targetIndex >= 0 && targetIndex < args.length) {
					rawArgOpt = args[targetIndex];
					highest = Math.max(highest, targetIndex + 1);
					consumed = true;
				}
			} else {
				rawArgOpt = takeSeqArg();
			}
			if (rawArgOpt === undefined && skipMissingArgs) continue;
			const rawArg = rawArgOpt ?? "";
			let value = rawArg;
			switch (spec) {
				case "s":
					if (precision !== undefined && precision >= 0) value = value.slice(0, precision);
					break;
				case "b":
					value =
						decodeMode === "ansi"
							? decodeAnsiCEscapes(rawArg, { truncateAtC: true })
							: decodeShellEscapes(rawArg, "echo", true);
					break;
				case "q":
					value = joinShellSingleQuotedTokens([rawArg]);
					break;
				case "c":
					value = rawArg.slice(0, 1);
					break;
				case "d":
				case "i":
					if (numericCoercion) {
						const n = Number.parseFloat(rawArg);
						value = String(Number.isFinite(n) ? Math.trunc(n) : 0);
					}
					break;
				case "u":
					if (numericCoercion) {
						const n = Number.parseFloat(rawArg);
						value = String(Number.isFinite(n) ? Math.trunc(n) >>> 0 : 0);
					}
					break;
				case "o":
					if (numericCoercion) {
						const n = Number.parseFloat(rawArg);
						value = (Number.isFinite(n) ? Math.trunc(n) : 0).toString(8);
					}
					break;
				case "x":
				case "X":
					if (numericCoercion) {
						const n = Number.parseFloat(rawArg);
						const hex = (Number.isFinite(n) ? Math.trunc(n) : 0).toString(16);
						value = spec === "X" ? hex.toUpperCase() : hex;
					}
					break;
				case "f":
				case "F":
				case "e":
				case "E":
				case "g":
				case "G":
				case "a":
				case "A":
					if (numericCoercion) {
						const n = Number.parseFloat(rawArg);
						const num = Number.isFinite(n) ? n : 0;
						if (spec === "f" || spec === "F") {
							const digits = precision ?? 6;
							if (!Number.isFinite(digits) || digits < 0 || digits > 100) return undefined;
							value = num.toFixed(digits);
						} else {
							value = String(num);
						}
					}
					break;
				default:
					value = rawArg;
					break;
			}
			const zero = flags.includes("0") && spec !== "s" && spec !== "b" && spec !== "q";
			const padded = padPrintfValue(value, width, left, zero);
			if (padded === undefined) return undefined;
			cycleOutput += padded;
			if (output.length + cycleOutput.length > MAX_PRINTF_INFERENCE_CHARS) return undefined;
		}
		output += cycleOutput;
		if (output.length > MAX_PRINTF_INFERENCE_CHARS) return undefined;
		cycles++;
		const consumedCount = Math.max(argIndex, highest);
		if (!consumed || consumedCount >= args.length) break;
		if (argIndex === startArgIndex && highest === startHighest) break;
	} while (Math.max(argIndex, highest) < args.length && cycles < 16);
	return output;
}

/** Infer output for a simple static `echo`/`printf` command substitution (`shell-scan.ts` worktree guards). */
export function inferSimpleCommandSubstitutionOutput(command: string, depth = 0): string | undefined {
	if (depth > 3) return undefined;
	const { segments, substitutions } = splitShellSegments(command);
	if (segments.length !== 1) return undefined;
	const variants = tokenizeShellSegment(segments[0]!);
	if (variants.length === 0) return undefined;
	const rawWords = variants[0] ?? [];
	if (rawWords.length === 0) return undefined;
	const words: string[] = [];
	for (const word of rawWords) {
		if (!word.expanded) {
			words.push(word.text);
			continue;
		}
		if (!word.expansions || word.expansions.length === 0) return undefined;
		let out = "";
		let pos = 0;
		for (const expansion of word.expansions) {
			if (expansion.offset < pos || expansion.offset > word.text.length) return undefined;
			out += word.text.slice(pos, expansion.offset);
			pos = expansion.offset;
			const sub = /^\$\{__STEWARD_SUB_(\d+)__\}$/.exec(expansion.raw);
			if (!sub) return undefined;
			const inner = substitutions[Number(sub[1])];
			const inferred = inner !== undefined ? inferSimpleCommandSubstitutionOutput(inner, depth + 1) : undefined;
			if (inferred === undefined) return undefined;
			out += inferred;
		}
		out += word.text.slice(pos);
		words.push(out);
	}
	const head = commandBasename(words[0]!);
	if (head === "echo") {
		const args = words.slice(1);
		let noNewline = false;
		let interpretEscapes = false;
		while (args.length > 0 && /^-[neE]+$/.test(args[0]!)) {
			const flags = args.shift()!;
			for (const flag of flags.slice(1)) {
				if (flag === "n") noNewline = true;
				else if (flag === "e") interpretEscapes = true;
				else if (flag === "E") interpretEscapes = false;
			}
		}
		const text = args
			.map((arg) => (interpretEscapes ? decodeShellEscapes(arg, "echo", true) : arg))
			.join(" ");
		return noNewline ? text : `${text}\n`;
	}
	if (head === "printf") {
		let idx = 1;
		if (words[idx] === "--") idx++;
		if (words[idx] === "-v" || words[idx]?.startsWith("-v")) return "";
		const format = words[idx];
		if (format === undefined) return undefined;
		return formatPrintfOutput(format, words.slice(idx + 1));
	}
	return undefined;
}

/** Best-effort output for one trivial `echo`/`printf` simple command (used by `git-push-guard.ts`). */
export function inferMarkedSimpleCommandOutput(body: string): { text: string; newline: boolean } | undefined {
	const tokens = tokenizeMarkedShellSegment(body);
	const command = tokens[0] === undefined ? undefined : commandBasename(tokens[0], { stripExe: true });
	if (command === "echo") {
		let index = 1;
		let interpretEscapes = false;
		let trailingNewline = true;
		while (index < tokens.length && /^-[neE]+$/.test(tokens[index]!)) {
			const cluster = tokens[index]!;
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
		const rendered = formatPrintfOutput(format, tokens.slice(formatIndex + 1), {
			decodeMode: "ansi",
			numericCoercion: false,
			skipMissingArgs: true,
		});
		if (rendered === undefined) return undefined;
		return { text: rendered, newline: false };
	}
	return undefined;
}

const MAX_SUBSTITUTION_INFER_DEPTH = 16;

/**
 * Best-effort output for trivial `echo`/`printf` substitutions (including compound bodies like
 * `$(echo -n pu; echo sh)` and nested `$($(echo echo push))`) for `git-push-guard.ts`.
 */
export function inferMarkedSubstitutionOutput(body: string, depth = 0): string | undefined {
	if (depth > MAX_SUBSTITUTION_INFER_DEPTH) return undefined;
	const scanned = scanMarkedShell(body);
	if (scanned.substitutions.some((substitution) => substitution.process)) return undefined;
	if (scanned.pipedSegments.some((piped) => piped) || body.includes("||")) return undefined;
	const outputs = scanned.substitutions.map((substitution) => inferMarkedSubstitutionOutput(substitution.body, depth + 1));
	const loneSegment = scanned.segments.length === 1 ? scanned.segments[0]! : undefined;
	if (
		loneSegment !== undefined &&
		scanned.substitutions.length === 1 &&
		loneSegment.trim().replaceAll(SHELL_QUOTED_SUBSTITUTION_MARK, "") === SHELL_SUBSTITUTION_PLACEHOLDER
	) {
		const innerCommand = outputs[0];
		if (innerCommand === undefined) return undefined;
		const evaluated = inferMarkedSubstitutionOutput(innerCommand, depth + 1);
		if (evaluated !== undefined) return evaluated;
		const trimmedInner = innerCommand.trim();
		return /^[A-Za-z0-9_-]+$/.test(trimmedInner) ? trimmedInner : undefined;
	}
	const restored = restoreMarkedSubstitutionPlaceholders(scanned.segments, scanned.substitutions, outputs);
	let out = "";
	for (const segment of restored) {
		if (segment.trim() === "") continue;
		const output = inferMarkedSimpleCommandOutput(segment);
		if (output === undefined) return undefined;
		out += output.text + (output.newline ? "\n" : "");
	}
	return out.replace(/\n+$/, "");
}

/** Restore each substitution placeholder in segment order with its inferred output (or leave it when unknown). */
export function restoreMarkedSubstitutionPlaceholders(
	segments: readonly string[],
	substitutions: ReadonlyArray<{ body: string; process: boolean }>,
	precomputedOutputs?: ReadonlyArray<string | undefined>,
): string[] {
	const outputs =
		precomputedOutputs ??
		substitutions
			.filter((substitution) => !substitution.process)
			.map((substitution) => inferMarkedSubstitutionOutput(substitution.body));
	let next = 0;
	return segments.map((segment) => {
		if (!segment.includes(SHELL_SUBSTITUTION_PLACEHOLDER)) return segment;
		const parts = segment.split(SHELL_SUBSTITUTION_PLACEHOLDER);
		let restored = parts[0]!;
		for (let index = 1; index < parts.length; index += 1) {
			const output = outputs[next];
			next += 1;
			const quoted = restored.endsWith(SHELL_QUOTED_SUBSTITUTION_MARK);
			if (quoted) restored = restored.slice(0, -1);
			restored += output ?? `${quoted ? SHELL_QUOTED_SUBSTITUTION_MARK : ""}${SHELL_SUBSTITUTION_PLACEHOLDER}`;
			restored += parts[index]!;
		}
		return restored;
	});
}

/** Mask `$` inside single-quoted literal spans so positional expansion never touches them. */
export function maskSingleQuotedDollars(command: string, mark = SHELL_SINGLE_QUOTED_DOLLAR_MARK): string {
	let out = "";
	let mode: 0 | 1 | 2 = 0;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		const next = command[i + 1];
		if (mode === 1) {
			if (ch === "'") {
				mode = 0;
				out += ch;
			} else out += ch === "$" ? mark : ch;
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

/** Expand POSIX positional parameters (`$0`..`$9`, `${N}`, `$@`, `$*`, `$#`) in a nested `sh -c` payload (worktree mode). */
export function expandShellPositionals(command: string, positionalArgs: readonly (string | undefined)[]): string {
	let out = "";
	let quote = 0;
	const unresolved = "$__STEWARD_UNRESOLVED__";
	const positional = (n: number): string => {
		if (n >= positionalArgs.length) return "";
		return positionalArgs[n] ?? unresolved;
	};
	const allPositionals = (): string =>
		positionalArgs
			.slice(1)
			.map((value) => value ?? unresolved)
			.join(" ");
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		const next = command[i + 1];
		if (quote === 1) {
			out += ch;
			if (ch === "'") quote = 0;
			continue;
		}
		if (ch === "\\" && next !== undefined) {
			out += ch + next;
			i++;
			continue;
		}
		if (ch === "'" && quote !== 2) {
			quote = 1;
			out += ch;
			continue;
		}
		if (ch === '"') {
			quote = quote === 2 ? 0 : 2;
			out += ch;
			continue;
		}
		if (ch === "$") {
			let replacement: string | undefined;
			let consumed = 0;
			if (next !== undefined && /[0-9]/.test(next)) {
				replacement = positional(Number(next));
				consumed = 1;
			} else if (next === "@" || next === "*") {
				replacement = allPositionals();
				consumed = 1;
			} else if (next === "#") {
				replacement = String(Math.max(0, positionalArgs.length - 1));
				consumed = 1;
			} else if (next === "{") {
				const end = command.indexOf("}", i + 2);
				if (end >= 0) {
					const inner = command.slice(i + 2, end);
					if (/^[0-9]+$/.test(inner)) {
						replacement = positional(Number(inner));
						consumed = end - i;
					} else if (inner === "@" || inner === "*") {
						replacement = allPositionals();
						consumed = end - i;
					} else if (inner === "#") {
						replacement = String(Math.max(0, positionalArgs.length - 1));
						consumed = end - i;
					}
				}
			}
			if (replacement !== undefined) {
				out += replacement;
				i += consumed;
				continue;
			}
		}
		out += ch;
	}
	return out;
}

/** Substitute shell positional parameters (`$@`, `$*`, `$1`...) into a nested `-c` command string (marked mode). */
export function expandMarkedShellPositionals(command: string, args: readonly string[]): string {
	const positional = args.slice(1);
	const quotedAll = positional.map((arg) => joinShellSingleQuotedTokens([arg])).join(" ");
	const quotedStar = joinShellSingleQuotedTokens([positional.join(" ")]);
	const masked = maskSingleQuotedDollars(command.replaceAll(SHELL_ESCAPED_DOLLAR_MARK, "$")).replace(
		/\\\$/g,
		SHELL_LITERAL_ESCAPED_DOLLAR_MARK,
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
		.replaceAll(SHELL_SINGLE_QUOTED_DOLLAR_MARK, "$")
		.replaceAll(SHELL_LITERAL_ESCAPED_DOLLAR_MARK, "\\$");
}
