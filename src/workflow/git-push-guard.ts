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
/** Shell options that consume the next token as their value (`bash -o pipefail -c ...`). */
const SHELL_VALUE_OPTIONS = new Set(["-o", "+o", "-O", "+O"]);

/** Shell control keywords that can precede the command word in a segment (`then git push`, `do ...`, `! git push`). */
const SHELL_KEYWORDS = new Set(["then", "do", "else", "elif", "if", "while", "until", "!", "{", "}", "(", ")"]);
const SHELL_EXECUTABLES = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash"]);
/** Internal marker for a backslash-escaped `$`: shell-literal text, never a positional expansion. */
const ESCAPED_DOLLAR_MARK = "\u0001";
/** Internal marker for a `$` inside single quotes: shell-literal text that must never be expanded. */
const SINGLE_QUOTED_DOLLAR_MARK = "\u0002";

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
function scanShell(input: string): { segments: string[]; substitutions: string[] } {
	const segments: string[] = [];
	const substitutions: string[] = [];
	let current = "";
	// 0 = outside quotes, 1 = inside single quotes (fully literal), 2 = inside double quotes.
	let quote = 0;
	for (let i = 0; i < input.length; i++) {
		const ch = input[i]!;
		const next = input[i + 1];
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
			i = end < input.length ? end : input.length - 1;
			continue;
		}
		if (ch === "\\" && next !== undefined) {
			if (next === "\n") {
				i++;
				continue;
			}
			current += ch + next;
			i++;
			continue;
		}
		if (quote === 2) {
			if (ch === '"') {
				quote = 0;
				current += ch;
				continue;
			}
		} else if (ch === "'") {
			quote = 1;
			current += ch;
			continue;
		} else if (ch === '"') {
			quote = 2;
			current += ch;
			continue;
		}
		if (ch === "$" && next === "(") {
			const found = extractParenSubstitution(input, i + 2);
			substitutions.push(found.inner);
			current += SUBSTITUTION_PLACEHOLDER;
			i = found.end - 1;
			continue;
		}
		if (quote === 0 && (ch === "<" || ch === ">") && next === "(") {
			// Process substitution (`<(cmd)` / `>(cmd)`) runs its body only outside quotes; inside "..." it is literal text.
			const found = extractParenSubstitution(input, i + 2);
			substitutions.push(found.inner);
			current += SUBSTITUTION_PLACEHOLDER;
			i = found.end - 1;
			continue;
		}
		if (ch === "`") {
			const found = extractBacktickSubstitution(input, i + 1);
			substitutions.push(found.inner);
			current += SUBSTITUTION_PLACEHOLDER;
			i = found.end - 1;
			continue;
		}
		if (quote === 0 && SEGMENT_SEPARATORS.has(ch)) {
			segments.push(current);
			current = "";
			continue;
		}
		current += ch;
	}
	segments.push(current);
	return { segments, substitutions };
}

/**
 * POSIX-style word splitter aware of quotes and backslash escapes; an unterminated quote simply yields
 * the tokens collected so far (the prefix the shell would have parsed before the syntax error).
 */
function tokenizeSegment(segment: string): string[] {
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
			else current += ch;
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
		if (ch === "(" || ch === ")") {
			if (inToken) {
				tokens.push(current);
				current = "";
				inToken = false;
			}
			tokens.push(ch);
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
		current += ch;
		inToken = true;
	}
	if (inToken) tokens.push(current);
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

/** Whether a token looks like the `-c` flag or a combined short flag containing `c` (e.g. `-lc`). */
function isDashCFlag(token: string): boolean {
	return /^-[A-Za-z]*c[A-Za-z]*$/.test(token);
}

/** Quote shell tokens so re-scanning them yields the same simple-command words. */
function joinShellTokens(tokens: readonly string[]): string {
	return tokens.map((token) => `'${token.replace(/'/g, "'\\''")}'`).join(" ");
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
function restoreSubstitutionPlaceholders(segments: readonly string[], substitutions: readonly string[]): string[] {
	const outputs = substitutions.map(inferSubstitutionOutput);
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
	const masked = maskSingleQuotedDollars(command).replace(/\\\$/g, ESCAPED_DOLLAR_MARK);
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
	return expanded.replaceAll(SINGLE_QUOTED_DOLLAR_MARK, "$").replaceAll(ESCAPED_DOLLAR_MARK, "$");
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
 * Check the tokens after a `git` command word, parsing global options and resolving inline
 * `-c alias.<name>=<value>` aliases (shell `!` aliases and nested git alias expansions).
 */
function gitTokensRunPush(
	tokens: readonly string[],
	inheritedAliases: ReadonlyMap<string, string>,
	activeAliases: ReadonlySet<string>,
	depth: number,
): boolean {
	const aliases = new Map(inheritedAliases);
	let i = 0;
	while (i < tokens.length) {
		const token = tokens[i]!;
		if (token === "--") {
			i += 1;
			break;
		}
		if (!token.startsWith("-") || token === "-") break;
		const eq = token.indexOf("=");
		const name = eq >= 0 ? token.slice(0, eq) : token;
		if (GIT_GLOBAL_VALUE_OPTIONS.has(name)) {
			if (name === "-c") {
				const configArg = eq >= 0 ? token.slice(eq + 1) : tokens[i + 1];
				if (configArg !== undefined) recordInlineGitAlias(aliases, configArg);
			}
			i += eq >= 0 ? 1 : 2;
			continue;
		}
		if (GIT_GLOBAL_ATTACHED_PREFIXES.some((prefix) => token.startsWith(prefix) && token.length > prefix.length)) {
			if (token.startsWith("-c")) recordInlineGitAlias(aliases, token.slice(2));
			i += 1;
			continue;
		}
		// Every other global option is a no-value flag (`--no-pager`, `--bare`, `-p`, ...); skip it alone.
		i += 1;
	}
	const subcommand = tokens[i];
	if (subcommand === undefined) return false;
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
		return commandContainsGitPush(trailing.length > 0 ? `${expandedBody} ${joinShellTokens(trailing)}` : expandedBody);
	}
	if (activeAliases.has(aliasName) || depth >= MAX_GIT_ALIAS_DEPTH) return false;
	const expanded = tokenizeSegment(aliasValue);
	if (expanded.length === 0) return false;
	const nextActive = new Set(activeAliases);
	nextActive.add(aliasName);
	return gitTokensRunPush([...expanded, ...tokens.slice(i + 1)], aliases, nextActive, depth + 1);
}

/** Check one simple-command segment for a `git push` invocation. */
function segmentRunsGitPush(segment: string): boolean {
	const tokens = tokenizeSegment(segment);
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
					// `env -S "git push"` runs the value as a command string.
					const nested = tokens[i + 1];
					return nested !== undefined ? commandContainsGitPush(nested) : false;
				}
				if (opt.startsWith("--split-string=")) return commandContainsGitPush(opt.slice("--split-string=".length));
				if (ENV_VALUE_OPTIONS.has(opt)) {
					i += 2;
					continue;
				}
				if (opt.startsWith("--unset=") || opt.startsWith("--chdir=")) {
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
		if (token === "command") {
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
		if (token === "exec") {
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
		if (token === "eval") {
			return commandContainsGitPush(tokens.slice(i + 1).join(" "));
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
			while (i < tokens.length) {
				const opt = tokens[i]!;
				if (opt === "--") {
					i += 1;
					break;
				}
				if (XARGS_VALUE_OPTIONS.has(opt)) {
					i += 2;
					continue;
				}
				if (
					/^--(arg-file|delimiter|eof|max-args|max-chars|max-lines|max-procs|process-slot-var|replace)=/.test(opt) ||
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
			continue;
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
			return i < tokens.length && commandContainsGitPush(tokens.slice(i).join(" "));
		}
		if (commandBasename(token) === "find") {
			for (let k = i + 1; k < tokens.length; k++) {
				const t = tokens[k]!;
				if (t !== "-exec" && t !== "-execdir" && t !== "-ok" && t !== "-okdir") continue;
				let end = k + 1;
				while (end < tokens.length && tokens[end] !== ";" && tokens[end] !== "+") end += 1;
				if (commandContainsGitPush(joinShellTokens(tokens.slice(k + 1, end)))) return true;
				k = end;
			}
			return false;
		}
		break;
	}

	const commandWord = tokens[i];
	if (commandWord === undefined) return false;
	if (isShellExecutable(commandWord)) {
		// A nested shell string (`bash -lc "git push"`) executes its argument as a command, with
		// following tokens bound as positional parameters (`$0`, `$1`, `$@`).
		for (let k = i + 1; k < tokens.length; k++) {
			const token = tokens[k]!;
			if (isDashCFlag(token)) {
				const nested = tokens[k + 1];
				if (nested === undefined) return false;
				return commandContainsGitPush(expandShellPositionals(nested, tokens.slice(k + 2)));
			}
			if (SHELL_VALUE_OPTIONS.has(token)) {
				k += 1;
				continue;
			}
			if (token === "--" || !token.startsWith("-")) break;
		}
		return false;
	}
	if (commandBasename(commandWord) !== "git") return false;
	return gitTokensRunPush(tokens.slice(i + 1), new Map(), new Set(), 0);
}

/** Recursive core: scan substitutions and compound segments of an already-normalized command string. */
function commandContainsGitPush(input: string): boolean {
	const { segments, substitutions } = scanShell(input);
	for (const substitution of substitutions) {
		if (commandContainsGitPush(substitution)) return true;
	}
	for (const segment of restoreSubstitutionPlaceholders(segments, substitutions)) {
		if (segmentRunsGitPush(segment)) return true;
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
	return commandContainsGitPush(coalesceWindowsGitPaths(command));
}
