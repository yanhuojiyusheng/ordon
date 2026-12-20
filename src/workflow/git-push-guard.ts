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
 *   by `;` `&&` `||` `|` `&` newline, nested shell `-c` strings, and command/process substitutions
 *   (`$(...)` including nesting, backticks, `<( )`, `>( )`) outside single quotes — single-quoted
 *   substitutions do not expand in POSIX shells.
 *
 * Normal commands stay unaffected: `git status`, `git diff`, `git log --grep=push`,
 * `git commit -m "push"`, `echo "git push"`, `rg "git push"`, `KEY=VAL pnpm test`, etc.
 */

/** Placeholder substituted for a command substitution inside the outer segment so its inner spaces never split the outer word. */
const SUBSTITUTION_PLACEHOLDER = "__shell_substitution__";

/** Characters that separate simple commands outside quotes; `&&`/`||` split into empty segments harmlessly. */
const SEGMENT_SEPARATORS = new Set([";", "&", "|", "\n"]);

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** Shell options that consume the next token as their value (`bash -o pipefail -c ...`, `bash --rcfile r -c ...`, `zsh --emulate sh -c ...`). */
const SHELL_VALUE_OPTIONS = new Set(["-o", "+o", "-O", "+O", "--rcfile", "--init-file", "--shopt", "--emulate"]);

/** Script operands that are stdin rather than a file (`bash /dev/stdin <<< …`, `sh /dev/fd/0`). */
const STDIN_SCRIPT_PATHS = /^(?:\/dev\/stdin|\/dev\/fd\/\d+|\/proc\/self\/fd\/\d+)$/;

/** Shell control keywords that can precede the command word in a segment (`then git push`, `do ...`, `! git push`). */
const SHELL_KEYWORDS = new Set(["then", "do", "else", "elif", "if", "while", "until", "!", "{", "}", "(", ")"]);
const SHELL_EXECUTABLES = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash"]);
/** Internal marker for a backslash-escaped `$` already resolved by an outer shell: literal `$` for a nested command string. */
const ESCAPED_DOLLAR_MARK = "\u0001";
/** Internal marker for a `$` inside single quotes: shell-literal text that must never be expanded. */
const SINGLE_QUOTED_DOLLAR_MARK = "\u0002";
/** Internal marker for a literal backslash-escaped `$` carried in command text: keep the escape in a nested command string. */
const LITERAL_ESCAPED_DOLLAR_MARK = "\u0003";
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

/** Coalesce an unquoted Windows drive path to `git.exe` (e.g. `C:\Program Files\Git\bin\git.exe`) into one shell word. */
function coalesceWindowsGitPaths(command: string): string {
	return command.replace(
		/(?<!["'])[A-Za-z]:\\[^"'`;|&()<>\n]*?\\git(?:\.exe)?(?=[\s;|&)]|$)/gi,
		(match) => `"${match}"`,
	);
}

/** Given the index of the opening `'` of an ANSI-C string, return the index of its closing `'` (or `input.length` if unterminated). */
function findAnsiCQuoteEnd(input: string, quoteIndex: number): number {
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

/**
 * Decode bash `$'…'` ANSI-C escapes (`\xHH`, `\uHHHH`, `\UHHHHHHHH`, `\nnn` octal, `\n\t\r`, `\\`, `\'`,
 * ...) for guard matching; unknown escapes keep both bytes the way bash does. `echo -e` and `printf %b`
 * also truncate output at `\c`, which callers request with `truncateAtC`.
 */
function decodeAnsiCEscapes(content: string, options?: { truncateAtC?: boolean }): string {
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
		const simple: Record<string, string> = {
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
		if (next === "c" && options?.truncateAtC === true) break;
		if (simple[next] !== undefined) {
			out += simple[next];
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
			out += "\\" + next;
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
		out += "\\" + next;
		i += 1;
	}
	return out;
}

/** Extract the balanced `$(...)` body starting right after `$(`; returns the inner text and the index just past `)`. */
function extractParenSubstitution(input: string, from: number): { inner: string; end: number } {
	let depth = 1;
	let quote = 0;
	for (let i = from; i < input.length; i++) {
		const ch = input[i]!;
		const next = input[i + 1];
		if (quote === 1) {
			if (ch === "'") quote = 0;
			continue;
		}
		if (ch === "\\" && next !== undefined) {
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
		if (ch === "(") depth += 1;
		else if (ch === ")") {
			depth -= 1;
			if (depth === 0) return { inner: input.slice(from, i), end: i + 1 };
		}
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
	substitutions: Array<{ body: string; process: boolean }>;
} {
	const segments: string[] = [];
	const pipedSegments: boolean[] = [];
	const substitutions: Array<{ body: string; process: boolean }> = [];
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
			substitutions.push({ body: found.inner, process: false });
			current += SUBSTITUTION_PLACEHOLDER;
			atWordStart = false;
			i = found.end - 1;
			continue;
		}
		if (quote === 0 && (ch === "<" || ch === ">") && next === "(") {
			// Process substitution (`<(cmd)` / `>(cmd)`) runs its body only outside quotes; inside "..." it is literal text.
			// Its output is a stream/file path, not command text, so keep a distinct marker token for fail-closed shell checks.
			const found = extractParenSubstitution(input, i + 2);
			substitutions.push({ body: found.inner, process: true });
			current += ` ${PROCESS_SUBSTITUTION_MARK} `;
			atWordStart = false;
			i = found.end - 1;
			continue;
		}
		if (ch === "`") {
			const found = extractBacktickSubstitution(input, i + 1);
			substitutions.push({ body: found.inner, process: false });
			current += SUBSTITUTION_PLACEHOLDER;
			atWordStart = false;
			i = found.end - 1;
			continue;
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
			continue;
		}
		current += ch;
		if (quote === 0) atWordStart = ch === " " || ch === "\t" || ch === "\r";
	}
	segments.push(current);
	pipedSegments.push(nextPiped);
	return { segments, pipedSegments, substitutions };
}

/** Index of the closing `}` of a `${…}` expansion starting at `$`, or -1 when unterminated. */
function braceExpansionEnd(text: string, start: number): number {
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

/**
 * End index of an unquoted `$IFS` / `${IFS}` / `${IFS%…}` expansion at `start`, or -1 when the expansion does not
 * expand the default whitespace separator variable (so `${IFS_CHECK}` and `$IFS_CHECK` stay ordinary words).
 */
function ifsExpansionEnd(segment: string, start: number): number {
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

/** Whether `$` at `index` starts a shell parameter expansion (variable, positional, or `${…}`). */
function isVariableExpansionStart(text: string, index: number): boolean {
	const next = text[index + 1];
	return next !== undefined && (next === "{" || next === "(" || /[A-Za-z0-9_@*#?$!-]/.test(next));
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
			let opEnd = i;
			while (opEnd + 1 < segment.length && (segment[opEnd + 1] === "<" || segment[opEnd + 1] === ">")) opEnd++;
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
	const parts = word.split(/[\\/]/).filter((part) => part.length > 0);
	const base = (parts.at(-1) ?? word).toLowerCase();
	return base.endsWith(".exe") ? base.slice(0, -4) : base;
}

/** Whether a token is a shell executable (`sh`, `bash`, `/bin/bash`, ...). */
function isShellExecutable(word: string): boolean {
	return SHELL_EXECUTABLES.has(commandBasename(word));
}

/** Whether a token is PowerShell (`pwsh`, `pwsh.exe`, `powershell`, `powershell.exe`, with optional path). */
function isPwshExecutable(word: string): boolean {
	const base = commandBasename(word);
	return base === "pwsh" || base === "powershell";
}

/** PowerShell `-Command` (case-insensitive prefix `-c`..`-command`). */
function isPwshCommandOption(option: string): boolean {
	return option.length >= 1 && "command".startsWith(option);
}

/** PowerShell valueless switches (case-insensitive prefixes: `-nop`..`-noprofile`, `-noe`..`-noexit`, `-nol`..`-nologo`, `-noni`..`-noninteractive`). */
function isPwshFlagOption(option: string): boolean {
	return (
		(option.length >= 3 && "noprofile".startsWith(option)) ||
		(option.length >= 3 && "noexit".startsWith(option)) ||
		(option.length >= 3 && "nologo".startsWith(option)) ||
		(option.length >= 4 && "noninteractive".startsWith(option))
	);
}

/** PowerShell value-taking options (`-ExecutionPolicy`, `-WindowStyle`, `-WorkingDirectory`, ...), case-insensitive prefixes. */
function isPwshValueOption(option: string): boolean {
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
		(option.length >= 1 && "version".startsWith(option)) ||
		(option.length >= 2 && "psconsolefile".startsWith(option))
	);
}

/**
 * Inspect a `pwsh`/`powershell` invocation: strip redirections, parse PowerShell options (including `-Command:<payload>`
 * and `-Command -` stdin mode), inspect command payloads recursively, and fail closed when reading stdin.
 */
function pwshRunsGitPush(rest: readonly string[], pipedIn: boolean, depth: number): boolean {
	const args: string[] = [];
	let redirectTarget = false;
	let stdinSource = false;
	for (const word of rest) {
		if (redirectTarget) {
			redirectTarget = false;
			continue;
		}
		if (STDIN_SCRIPT_PATHS.test(word)) {
			stdinSource = true;
			continue;
		}
		if (/^\d*[<>]/.test(word)) {
			if (word.includes("<")) stdinSource = true;
			redirectTarget = /^\d*[<>]+$/.test(word);
			continue;
		}
		args.push(word);
	}
	let scriptOperand = false;
	let optionsDone = false;
	for (let i = 0; i < args.length; i++) {
		const word = args[i]!;
		if (!word) continue;
		if (!optionsDone && word === "--") {
			optionsDone = true;
			continue;
		}
		if (!optionsDone && word.startsWith("-") && word.length > 1) {
			const body = stripVarMarks(word).slice(1);
			const colon = body.indexOf(":");
			const option = (colon >= 0 ? body.slice(0, colon) : body).toLowerCase();
			const attached = colon >= 0 ? body.slice(colon + 1) : undefined;
			if (isPwshCommandOption(option)) {
				const tail = args.slice(i + 1);
				const parts = attached !== undefined ? [attached, ...tail] : tail;
				if (parts.some((p) => p.includes(XARGS_UNKNOWN_MARK) || p.includes(PROCESS_SUBSTITUTION_MARK))) return true;
				const payload = parts.map(stripVarMarks).filter((part) => part.length > 0).join(" ");
				if (payload.trim() === "-") return true;
				if (!payload) return false;
				return commandContainsGitPush(payload, depth + 1);
			}
			if (option.length >= 1 && "file".startsWith(option)) {
				const fileArg = attached ?? args[i + 1];
				if (fileArg && (fileArg.includes(XARGS_UNKNOWN_MARK) || fileArg.includes(PROCESS_SUBSTITUTION_MARK))) return true;
				return false;
			}
			if (isPwshFlagOption(option)) continue;
			if (isPwshValueOption(option)) {
				if (attached === undefined) i += 1;
				continue;
			}
			continue;
		}
		optionsDone = true;
		if (word.includes(XARGS_UNKNOWN_MARK) || word.includes(PROCESS_SUBSTITUTION_MARK)) return true;
		scriptOperand = true;
		break;
	}
	return !scriptOperand && (stdinSource || pipedIn);
}

/** Whether a token looks like the `-c`/`+c` flag or a combined short flag containing `c` (e.g. `-lc`, `+lc`). */
function isDashCFlag(token: string): boolean {
	return /^[+-][A-Za-z]*c[A-Za-z]*$/.test(token);
}

/** Whether a shell option token selects stdin as the script source (`-s`, `--stdin`, or a short-flag cluster containing `s`). */
function isShellStdinFlag(token: string): boolean {
	return token === "--stdin" || /^-[A-Za-z]*s[A-Za-z]*$/.test(token);
}

/** Quote shell tokens so re-scanning them yields the same simple-command words. */
function joinShellTokens(tokens: readonly string[]): string {
	return tokens
		.map((token) => stripVarMarks(token))
		.map((token) => `'${token.replace(/'/g, "'\\''")}'`)
		.join(" ");
}

/** Best-effort output for trivial `echo`/`printf` substitutions so nested `-c` strings can be re-scanned. */
function inferSubstitutionOutput(body: string): string | undefined {
	const tokens = tokenizeSegment(body);
	const command = tokens[0] === undefined ? undefined : commandBasename(tokens[0]);
	if (command === "echo") {
		let index = 1;
		let interpretEscapes = false;
		while (index < tokens.length && /^-[neE]+$/.test(tokens[index]!)) {
			const cluster = tokens[index]!;
			// Bash `echo` parses clustered short options left to right: `-Ee` ends escape-on, `-eE` off.
			for (const letter of cluster.slice(1)) {
				if (letter === "e") interpretEscapes = true;
				else if (letter === "E") interpretEscapes = false;
			}
			index += 1;
		}
		const text = tokens.slice(index).join(" ");
		return interpretEscapes ? decodeAnsiCEscapes(text, { truncateAtC: true }) : text;
	}
	if (command === "printf") {
		let formatIndex = 1;
		if (tokens[formatIndex] === "--") formatIndex += 1;
		const format = tokens[formatIndex];
		if (format === undefined) return undefined;
		return renderPrintfFormat(format, tokens.slice(formatIndex + 1));
	}
	return undefined;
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
): string[] {
	const commandSubstitutions = substitutions.filter((substitution) => !substitution.process);
	const outputs = commandSubstitutions.map((substitution) => inferSubstitutionOutput(substitution.body));
	let next = 0;
	return segments.map((segment) => {
		if (!segment.includes(SUBSTITUTION_PLACEHOLDER)) return segment;
		const parts = segment.split(SUBSTITUTION_PLACEHOLDER);
		let restored = parts[0]!;
		for (let index = 1; index < parts.length; index += 1) {
			const output = outputs[next];
			next += 1;
			restored += (output ?? SUBSTITUTION_PLACEHOLDER) + parts[index]!;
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
	// A backslash-escaped `$` and any `$` inside single quotes are shell-literal text, never positional parameters
	// (single-quoted `git \$1`, double-quoted `git \$1`, or `bash -c "git '$1'"`).
	const masked = maskSingleQuotedDollars(command).replace(/\\\$/g, LITERAL_ESCAPED_DOLLAR_MARK);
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
		.replaceAll(LITERAL_ESCAPED_DOLLAR_MARK, "\\$")
		.replace(/\u0001(?=\d)/g, "\\$")
		.replaceAll(ESCAPED_DOLLAR_MARK, "$");
}

/** Record an inline `git -c alias.<name>=<value>` config argument; the last assignment wins. */
function recordInlineGitAlias(aliases: Map<string, string>, configArg: string): void {
	const eq = configArg.indexOf("=");
	if (eq <= 0) return;
	const key = configArg.slice(0, eq);
	const match = /^alias\.([A-Za-z][A-Za-z0-9-]*)$/i.exec(key);
	if (!match) return;
	aliases.set(match[1]!.toLowerCase(), configArg.slice(eq + 1));
}

/** Maximum recursive alias expansion depth before treating the alias as unusable (git rejects recursion). */
const MAX_GIT_ALIAS_DEPTH = 8;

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
			if (value !== undefined && hasAnyVarMark(value)) {
				const unmarked = stripVarMarks(value);
				const unquoted = value.includes(UNQUOTED_VAR_MARK);
				if (name === "-c") {
					// `-c` values can define aliases; keep only inline alias definitions whose body has no `$`/backtick outside single quotes.
					if (/^alias\.[A-Za-z][A-Za-z0-9-]*=/i.test(unmarked)) {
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
			} else if (name === "-c" && value !== undefined) recordInlineGitAlias(aliases, value);
			i += eq >= 0 ? 1 : 2;
			continue;
		}
		if (GIT_GLOBAL_ATTACHED_PREFIXES.some((prefix) => cleanToken.startsWith(prefix) && cleanToken.length > prefix.length)) {
			if (cleanToken.startsWith("-c")) {
				if (hasQuotedVar) {
					const unmarked = cleanToken.slice(2);
					if (/^alias\.[A-Za-z][A-Za-z0-9-]*=/i.test(unmarked)) {
						const outsideSingleQuotes = unmarked.replace(/'[^']*'/g, "");
						if (!/[\$`]/.test(outsideSingleQuotes)) recordInlineGitAlias(aliases, unmarked);
						else return true;
					} else return true;
				} else {
					recordInlineGitAlias(aliases, cleanToken.slice(2));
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
		subcommand.includes(XARGS_UNKNOWN_MARK) ||
		subcommand.includes(PROCESS_SUBSTITUTION_MARK)
	) {
		return true;
	}
	if (subcommand.toLowerCase() === "push") return true;
	const aliasName = subcommand.toLowerCase();
	const aliasValue = aliases.get(aliasName);
	if (aliasValue === undefined) return false;
	if (aliasValue.startsWith("!")) {
		const body = aliasValue.slice(1);
		const trailing = tokens.slice(i + 1);
		// git runs shell aliases as `sh -c '<body> "$@"' '<body>' <args...>`: the body sees the body as `$0` and every
		// trailing argument as `$1...` in addition to git appending all trailing arguments to the body command line.
		const expandedBody = expandShellPositionals(body, [body, ...trailing]);
		return commandContainsGitPush(
			trailing.length > 0 ? `${expandedBody} ${joinShellTokens(trailing)}` : expandedBody,
			commandDepth + 1,
		);
	}
	if (activeAliases.has(aliasName) || depth >= MAX_GIT_ALIAS_DEPTH) return false;
	const expanded = tokenizeSegment(aliasValue);
	if (expanded.length === 0) return false;
	const nextActive = new Set(activeAliases);
	nextActive.add(aliasName);
	return gitTokensRunPush([...expanded, ...tokens.slice(i + 1)], aliases, nextActive, depth + 1, commandDepth);
}

/** Split redirection glue (`bash<<<'git push'`, `bash<f`) off a known command head into separate tokens. */
function splitRedirectGlueTokens(rawTokens: readonly string[]): string[] {
	const out: string[] = [];
	for (const token of rawTokens) {
		const glue = /^([^\s<>]+)(\d*[<>]+)([^]*)$/.exec(token);
		if (glue === null || !glue[1] || !glue[2]) {
			out.push(token);
			continue;
		}
		const base = commandBasename(glue[1]);
		if (!isShellExecutable(glue[1]) && !isPwshExecutable(glue[1]) && base !== "git" && !WRAPPER_NAMES.has(base)) {
			out.push(token);
			continue;
		}
		out.push(glue[1], glue[2]);
		if (glue[3]) out.push(glue[3]);
	}
	return out;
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

/**
 * Passive heads: commands that only read, filter or print their arguments and never execute another program from them.
 * Aligned with `worktree-guard.ts` so wrapped text (`flock /tmp/lock rg 'git push'`-style heads) does not cause false
 * positives, while any unlisted head is treated as a possible launcher by `scanUnknownLauncher`.
 */
const PASSIVE_HEADS = new Set([
	"echo",
	"printf",
	"cat",
	"head",
	"tail",
	"wc",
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
	"sed",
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
	"awk",
	"gawk",
	"mawk",
	"patch",
	"cargo",
	"go",
	"rustc",
	"gcc",
	"clang",
]);

/** Package managers and package-binary launchers (`npx`/`pnpx`/`bunx`/`corepack`/`<manager> dlx|exec`). */
const PACKAGE_MANAGER_HEADS = new Set(["pnpm", "pn", "npm", "yarn", "bun"]);
const NPX_LIKE_HEADS = new Set(["npx", "pnpx", "bunx"]);
const OTHER_LAUNCHER_HEADS = new Set(["corepack"]);
const LAUNCHER_OPTIONS_WITH_VALUE = new Set(["-p", "--package", "--prefix", "-c", "--call"]);
const LAUNCH_SUBCOMMANDS = new Set(["dlx", "exec", "x"]);
const PNPM_OPTIONS_WITH_VALUE = new Set([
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
]);
const NPM_OPTIONS_WITH_VALUE = new Set([
	"-C",
	"--prefix",
	"-w",
	"--workspace",
	"--loglevel",
	"--registry",
	"--cache",
	"--userconfig",
]);
const YARN_OPTIONS_WITH_VALUE = new Set([
	"--cwd",
	"--modules-folder",
	"--cache-folder",
	"--preferred-cache-folder",
]);
const BUN_OPTIONS_WITH_VALUE = new Set(["--cwd", "-c", "--config"]);
const COREPACK_OPTIONS_WITH_VALUE = new Set(["--cache", "--install-directory", "--bin"]);

function managerOptionsWithValue(base: string): ReadonlySet<string> | undefined {
	if (base === "pnpm" || base === "pn") return PNPM_OPTIONS_WITH_VALUE;
	if (base === "npm") return NPM_OPTIONS_WITH_VALUE;
	if (base === "yarn") return YARN_OPTIONS_WITH_VALUE;
	if (base === "bun") return BUN_OPTIONS_WITH_VALUE;
	return undefined;
}

function isKnownLauncherHead(base: string): boolean {
	return PACKAGE_MANAGER_HEADS.has(base) || NPX_LIKE_HEADS.has(base) || OTHER_LAUNCHER_HEADS.has(base);
}

/** Heads already analysed by the precise branches plus passive text tools that never run their arguments. */
function isKnownCommandHead(base: string): boolean {
	return base === "git" || PASSIVE_HEADS.has(base) || SHELL_EXECUTABLES.has(base) || isKnownLauncherHead(base);
}

/** First positional argument, skipping options and the values they consume; `--` ends option parsing. */
function firstPositionalIndex(rest: readonly string[], optionsWithValue: ReadonlySet<string>): number {
	for (let i = 0; i < rest.length; i++) {
		const token = rest[i]!;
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
	const candidates = launcherPayloadCandidates(base, rest);
	if (candidates === undefined) return undefined;
	for (let i = 0; i < candidates.length; i++) {
		const flag = candidates[i]!;
		if (flag === "-c" || flag === "--call") return candidates[i + 1];
		if (flag.startsWith("--call=")) return flag.slice("--call=".length);
		// npm/nopt accepts the glued short form `-c=<payload>` (`npx -c='git push'` tokenizes as one `-c=git push` word).
		if (flag.startsWith("-c=")) return flag.slice("-c=".length);
	}
	return undefined;
}

/** Tokens of the binary a launcher actually forwards to, if any. */
function launcherTargetRest(base: string, rest: readonly string[]): readonly string[] | undefined {
	if (NPX_LIKE_HEADS.has(base)) {
		const index = firstPositionalIndex(rest, LAUNCHER_OPTIONS_WITH_VALUE);
		return index >= 0 ? rest.slice(index) : undefined;
	}
	if (base === "corepack") {
		const index = firstPositionalIndex(rest, COREPACK_OPTIONS_WITH_VALUE);
		return index >= 0 ? rest.slice(index) : undefined;
	}
	const launchRest = managerLaunchRest(base, rest);
	if (launchRest === undefined) return undefined;
	const separator = launchRest.indexOf("--");
	const candidates = separator >= 0 ? launchRest.slice(separator + 1) : launchRest;
	const index = firstPositionalIndex(candidates, LAUNCHER_OPTIONS_WITH_VALUE);
	return index >= 0 ? candidates.slice(index) : undefined;
}

/** Follow a known package launcher/manager to its shell payload or target binary and inspect it recursively. */
function knownLauncherRunsGitPush(base: string, rest: readonly string[], depth: number): boolean {
	const payload = launcherShellPayload(base, rest);
	if (payload !== undefined) {
		if (payload.includes(XARGS_UNKNOWN_MARK) || payload.includes(PROCESS_SUBSTITUTION_MARK)) return true;
		if (commandContainsGitPush(payload, depth + 1)) return true;
	}
	const target = launcherTargetRest(base, rest);
	if (target === undefined || target.length === 0) return false;
	const head = target[0]!;
	if (head.includes(XARGS_UNKNOWN_MARK) || head.includes(PROCESS_SUBSTITUTION_MARK)) return true;
	return tokensRunGitPush(target, false, depth + 1, true);
}

/** Whether an argument token could itself be a command head worth re-testing from its word start. */
function isPotentialInnerHead(word: string): boolean {
	if (hasAnyVarMark(word)) return true;
	const base = commandBasename(word);
	return (
		base === "git" ||
		isShellExecutable(word) ||
		isPwshExecutable(word) ||
		WRAPPER_NAMES.has(base) ||
		isKnownLauncherHead(base)
	);
}

/**
 * R1-equivalent scan from `worktree-guard.ts`: an unknown head may run the command sitting in its arguments
 * (`flock /tmp/l git push`, `script -qc 'git push' /dev/null`, `chroot /tmp git push`, `unshare -r git push`, ...).
 * Every argument word start is re-tested as a command, and a quoted word carrying shell text is parsed recursively;
 * nested unknown heads are not re-scanned here (their own arguments are visited by the outer loop), which keeps the scan
 * linear while every recursion still passes through the shared `MAX_COMMAND_NESTING_DEPTH` guard.
 */
function scanUnknownLauncher(rest: readonly string[], depth: number): boolean {
	for (let i = 0; i < rest.length; i++) {
		const word = rest[i]!;
		if (!word) continue;
		if (/\s/.test(word)) {
			if (commandContainsGitPush(word, depth + 1)) return true;
			continue;
		}
		if (!isPotentialInnerHead(word)) continue;
		if (tokensRunGitPush(rest.slice(i), false, depth + 1, false)) return true;
	}
	return false;
}

/** Check one simple-command token list for a `git push` invocation. */
function tokensRunGitPush(
	rawTokens: readonly string[],
	pipedIn: boolean,
	depth: number,
	allowUnknownLauncherScan = true,
): boolean {
	if (depth > MAX_COMMAND_NESTING_DEPTH) return true;
	const tokens = splitRedirectGlueTokens(rawTokens);
	let i = 0;

	const skipAssignmentsAndKeywords = (): void => {
		while (i < tokens.length) {
			const token = tokens[i]!;
			if (ENV_ASSIGNMENT_RE.test(token) || SHELL_KEYWORDS.has(token)) {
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
					return envSplitPayloadRunsPush(tokens[i + 1], tokens.slice(i + 2), depth);
				}
				if (opt.startsWith("--split-string=")) {
					return envSplitPayloadRunsPush(opt.slice("--split-string=".length), tokens.slice(i + 1), depth);
				}
				if (opt.startsWith("-S") && opt.length > 2) {
					return envSplitPayloadRunsPush(opt.slice(2), tokens.slice(i + 1), depth);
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
								return envSplitPayloadRunsPush(attached, tokens.slice(i + 1), depth);
							}
							return envSplitPayloadRunsPush(tokens[i + 1], tokens.slice(i + 2), depth);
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
			return commandContainsGitPush(tokens.slice(i + 1).join(" "), depth + 1);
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
			return tokensRunGitPush(inner, false, depth + 1);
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
			return i < tokens.length && commandContainsGitPush(tokens.slice(i).join(" "), depth + 1);
		}
		if (commandBasename(token) === "find") {
			for (let k = i + 1; k < tokens.length; k++) {
				const t = tokens[k]!;
				if (t !== "-exec" && t !== "-execdir" && t !== "-ok" && t !== "-okdir") continue;
				let end = k + 1;
				while (end < tokens.length && tokens[end] !== ";" && tokens[end] !== "+") end += 1;
				if (commandContainsGitPush(joinShellTokens(tokens.slice(k + 1, end)), depth + 1)) return true;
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
		return gitTokensRunPush(tokens.slice(i + 1), new Map(), new Set(), 0, depth);
	}
	if (commandWord.includes(XARGS_UNKNOWN_MARK) || commandWord.includes(PROCESS_SUBSTITUTION_MARK)) return true;
	if (isPwshExecutable(commandWord)) return pwshRunsGitPush(tokens.slice(i + 1), pipedIn, depth);
	if (isShellExecutable(commandWord)) {
		const rest = tokens.slice(i + 1);
		// `-c` is a flag, not a value option: the command string is the first non-option operand after
		// `--` and any other options. Value options (`--rcfile r`, `--init-file r`, `-O extglob`,
		// `-o pipefail`) consume their argument first.
		let sawCommandFlag = false;
		let operandIndex = -1;
		let afterShellDoubleDash = false;
		for (let k = 0; k < rest.length; k++) {
			const token = rest[k]!;
			if (!afterShellDoubleDash && token === "--") {
				afterShellDoubleDash = true;
				continue;
			}
			if (!afterShellDoubleDash && (token === "--version" || token === "--help") && !sawCommandFlag) return false;
			if (!afterShellDoubleDash) {
				const optionName = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
				if (isDashCFlag(token)) sawCommandFlag = true;
				// A short option cluster takes a value when `o`/`O` appears anywhere in it (`-cO extglob`,
				// `-Oc extglob`, `-Eo pipefail`), while a `c` in the same cluster still selects
				// command-string mode. This branch only runs for POSIX shells in SHELL_EXECUTABLES
				// (sh/bash/zsh/dash/ksh/ash), never pwsh/powershell long options like `-NoProfile`.
				const shortClusterTakesValue = /^[+-][A-Za-z]*[oO][A-Za-z]*$/.test(token);
				if (SHELL_VALUE_OPTIONS.has(optionName) || shortClusterTakesValue) {
					const value = token.includes("=") ? token : rest[k + 1];
					if (value !== undefined && (value.includes(XARGS_UNKNOWN_MARK) || value.includes(PROCESS_SUBSTITUTION_MARK))) {
						return true;
					}
					if (!token.includes("=")) k += 1;
					continue;
				}
				if (token.startsWith("-") || token.startsWith("+")) continue;
			}
			operandIndex = k;
			break;
		}
		if (sawCommandFlag) {
			// Missing command operand or an unknown expansion fails closed instead of assuming safe.
			if (operandIndex < 0) return true;
			const nested = rest[operandIndex]!;
			if (nested.includes(XARGS_UNKNOWN_MARK) || nested.includes(PROCESS_SUBSTITUTION_MARK)) return true;
			return commandContainsGitPush(expandShellPositionals(nested, rest.slice(operandIndex + 1)), depth + 1);
		}
		// No `-c`: a shell reading its script from stdin/herestring/redirect/pipe/process substitution
		// hides the payload from static inspection, so fail closed (aligned with worktree-guard).
		let scriptOperand = false;
		let redirectTarget = false;
		let stdinSource = false;
		let stdinMode = false;
		let afterDoubleDash = false;
		for (let k = 0; k < rest.length; k++) {
			const word = rest[k]!;
			if (scriptOperand) continue;
			if (redirectTarget) {
				redirectTarget = false;
				continue;
			}
			if (STDIN_SCRIPT_PATHS.test(word)) {
				stdinSource = true;
				continue;
			}
			if (/^\d*[<>]/.test(word)) {
				stdinSource = true;
				redirectTarget = /^\d*[<>]+$/.test(word);
				continue;
			}
			if (!afterDoubleDash && word === "--") {
				afterDoubleDash = true;
				continue;
			}
			const optionName = word.includes("=") ? word.slice(0, word.indexOf("=")) : word;
			const shortClusterTakesValue = /^[+-][A-Za-z]*[oO][A-Za-z]*$/.test(word);
			if (!afterDoubleDash && (SHELL_VALUE_OPTIONS.has(optionName) || shortClusterTakesValue)) {
				const value = word.includes("=") ? word : rest[k + 1];
				if (value !== undefined && (value.includes(XARGS_UNKNOWN_MARK) || value.includes(PROCESS_SUBSTITUTION_MARK))) {
					return true;
				}
				if (!word.includes("=")) k += 1;
				continue;
			}
			if (!afterDoubleDash && /^[-+]/.test(word)) {
				if (isShellStdinFlag(word)) stdinMode = true;
				continue;
			}
			// `-s`/`--stdin` makes every non-option word a positional argument, not a script file; keep the
			// stdin fail-closed check armed instead of treating the first positional as a script operand.
			if (!stdinMode) {
				// Only the script-operand position itself is command text; trailing argv words are not.
				if (word.includes(XARGS_UNKNOWN_MARK) || word.includes(PROCESS_SUBSTITUTION_MARK)) return true;
				scriptOperand = true;
			}
		}
		if (!scriptOperand && (stdinSource || pipedIn || stdinMode)) {
			return true;
		}
		return false;
	}
	const commandHead = commandBasename(commandWord);
	if (commandHead === "git") {
		return gitTokensRunPush(tokens.slice(i + 1), new Map(), new Set(), 0, depth);
	}
	if (isKnownLauncherHead(commandHead)) {
		return knownLauncherRunsGitPush(commandHead, tokens.slice(i + 1), depth);
	}
	if (isKnownCommandHead(commandHead)) return false;
	if (!allowUnknownLauncherScan) return false;
	return scanUnknownLauncher(tokens.slice(i + 1), depth);
}

/** `env -S` splits its payload into a command and appends trailing argv words; inspect the combined command. */
function envSplitPayloadRunsPush(
	payload: string | undefined,
	trailing: readonly string[],
	depth: number,
): boolean {
	if (payload === undefined) return false;
	const commandText = trailing.length > 0 ? `${payload} ${joinShellTokens(trailing)}` : payload;
	return commandContainsGitPush(commandText, depth + 1);
}

/** Recursive core: scan substitutions and compound segments of an already-normalized command string. */
function commandContainsGitPush(input: string, depth = 0): boolean {
	if (depth > MAX_COMMAND_NESTING_DEPTH) return true;
	const { segments, pipedSegments, substitutions } = scanShell(input);
	for (const substitution of substitutions) {
		if (commandContainsGitPush(substitution.body, depth + 1)) return true;
	}
	const restored = restoreSubstitutionPlaceholders(segments, substitutions);
	for (let index = 0; index < restored.length; index++) {
		if (tokensRunGitPush(tokenizeSegment(restored[index]!), pipedSegments[index] === true, depth)) return true;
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
