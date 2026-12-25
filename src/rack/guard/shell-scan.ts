import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
	AWK_COMMAND_NAMES,
	braceExpansionEnd,
	BUN_BOOL_OPTS,
	BUN_OPTS_WITH_VALUE,
	commandBasename,
	consumeHeredocBody,
	COREPACK_OPTS_WITH_VALUE,
	decodeAnsiCEscapes,
	extractLauncherShellPayload,
	extractUnquotedHeredocSubstitutions,
	findAnsiCQuoteEnd,
	firstPositionalIndex as findFirstPositionalIndex,
	type HeredocSpec,
	ifsExpansionEnd,
	isExplicitCommandLauncher,
	isShellPayloadLauncher,
	LAUNCH_SUBCOMMANDS,
	LAUNCHER_OPTS_WITH_VALUE,
	NPM_BOOL_OPTS,
	NPM_OPTS_WITH_VALUE,
	PACKAGE_MANAGER_NAMES,
	parseHeredocOperator,
	parseShellArgs,
	PASSIVE_HEADS,
	PNPM_BOOL_OPTS,
	PNPM_OPTS_WITH_VALUE,
	redirectOperatorEnd,
	SHELL_BINARIES,
	variableReferenceEnd,
	YARN_BOOL_OPTS,
	YARN_OPTS_WITH_VALUE,
} from "../../workflow/shell-lex.ts";
import { GIT_WORKTREE_GITDIR_RE } from "./reasons.ts";
import { findNearestGitRoot } from "./path-policy.ts";

/** Global options that precede the `git` subcommand and consume the next standalone argument. */
export const GIT_GLOBAL_OPTS_WITH_VALUE = new Set([
	"-C",
	"-c",
	"--git-dir",
	"--work-tree",
	"--namespace",
	"--super-prefix",
	"--config-env",
	"--exec-path",
	"--list-cmds",
]);

/** Common pass-through wrapper commands (they do not change the command that is actually executed). */
// `exec` is a pure passthrough too: POSIX `exec [-cl] [-a name] [command [arg...]]` merely replaces the current shell process with the command,
// so `git stash pop`/`pnpm install` after it still really runs; missing it means handing out a one-line bypass like `exec git stash pop`.
const TRANSPARENT_WRAPPERS = new Set([
	"env", "command", "builtin", "time", "nice", "nohup", "timeout", "exec",
	// Privilege and I/O wrappers run their argument as the real command (`sudo git stash`, `ionice -c 3 git stash`).
	"sudo", "doas", "ionice", "stdbuf",
	// `xargs … git stash` runs one git per input line, so it hands over exactly the command it is given.
	"xargs",
	// `watch [options] git stash` re-runs the command on a timer.
	"watch",
]);

/**
 * Short/long options of passthrough wrapper commands that consume the next standalone argument.
 *
 * Maintained per wrapper command instead of one shared table: short-option semantics differ across commands (`exec -a name` takes a value,
 * `nice -n`/`timeout -s` also take values), and a shared table would treat `-a` as a value-taking option of other wrappers,
 * swallowing the real command name (`time -a git stash` would be misread as running `stash`).
 */
const WRAPPER_OPTS_WITH_VALUE: Record<string, ReadonlySet<string>> = {
	env: new Set(["-u", "--unset", "-C", "--chdir", "-a", "--argv0"]),
	command: new Set<string>(),
	builtin: new Set<string>(),
	time: new Set<string>(),
	nice: new Set(["-n"]),
	nohup: new Set<string>(),
	timeout: new Set(["-s", "--signal", "-k", "--kill-after"]),
	// `exec -a name` consumes the next argument as argv[0]; `-c`/`-l`/`--` only toggle behavior and consume nothing.
	exec: new Set(["-a"]),
	// `sudo -u user git stash`, `sudo -H git stash`: only the options below consume a separate value word.
	sudo: new Set(["-u", "--user", "-g", "--group", "-p", "--prompt", "-C", "--close-from", "-h", "--host", "-U", "--other-user", "-D", "--chdir", "-r", "--role", "-t", "--type", "-T", "--command-timeout"]),
	doas: new Set(["-u", "-C"]),
	ionice: new Set(["-c", "--class", "-n", "--classdata", "-t", "--ignore", "-p", "--pid", "-P", "--process"]),
	stdbuf: new Set(["-i", "--input", "-o", "--output", "-e", "--error"]),
	// xargs reads its command from the tail; every option below takes a value, so the command head is not mistaken for one.
	xargs: new Set([
		"-a", "--arg-file", "-d", "--delimiter", "-E", "--eof", "-I", "--replace", "-L", "--max-lines",
		"-n", "--max-args", "-P", "--max-procs", "-s", "--max-chars",
	]),
	watch: new Set(["-n", "--interval"]),
};

/** Short options (single-letter) of each wrapper that consume a value, derived from the table above. */
const WRAPPER_SHORT_OPTS_WITH_VALUE: Record<string, ReadonlySet<string>> = Object.fromEntries(
	Object.entries(WRAPPER_OPTS_WITH_VALUE).map(([base, opts]) => [
		base,
		new Set(
			[...opts]
				.filter((opt) => opt.length === 2 && opt.startsWith("-") && !opt.startsWith("--"))
				.map((opt) => opt[1]!),
		),
	]),
);

interface WrapperOptionInfo {
	span: number;
	chdir?: { value?: string; takesNext?: boolean };
}

/** Parse one wrapper option token, including combined short flags (`env -iC DIR`, `env -CDIR`) and `--chdir=DIR`. */
function wrapperOptionInfo(base: string, opt: string): WrapperOptionInfo {
	if (opt.startsWith("--")) {
		if ((base === "env" || base === "sudo") && opt === "--chdir") return { span: 2, chdir: { takesNext: true } };
		if ((base === "env" || base === "sudo") && opt.startsWith("--chdir=")) {
			return { span: 1, chdir: { value: opt.slice("--chdir=".length) } };
		}
		return { span: WRAPPER_OPTS_WITH_VALUE[base]?.has(opt) ? 2 : 1 };
	}
	if ((base === "env" || base === "sudo") && opt.startsWith("-") && opt.length > 1) {
		const valueChars = WRAPPER_SHORT_OPTS_WITH_VALUE[base] ?? new Set<string>();
		const chdirChar = base === "env" ? "C" : "D";
		for (let i = 1; i < opt.length; i++) {
			const ch = opt[i]!;
			if (!valueChars.has(ch)) continue;
			const attached = opt.slice(i + 1);
			if (ch === chdirChar) {
				if (attached) return { span: 1, chdir: { value: attached } };
				return { span: 2, chdir: { takesNext: true } };
			}
			return { span: attached ? 1 : 2 };
		}
		return { span: 1 };
	}
	return { span: WRAPPER_OPTS_WITH_VALUE[base]?.has(opt) ? 2 : 1 };
}

function rawOptionLooksLikeChdir(base: string, opt: string, word: ShellWord | undefined): boolean {
	if (!word?.expanded || (base !== "env" && base !== "sudo")) return false;
	if (opt === "--chdir" || opt.startsWith("--chdir=")) return true;
	if (!opt.startsWith("-") || opt.startsWith("--")) return false;
	return opt.includes(base === "env" ? "C" : "D");
}

function resolveWrapperCwdTarget(
	current: string | undefined,
	word: ShellWord | undefined,
	fallback: string,
	ctx: ShellVarContext,
): string | undefined {
	const target = resolveWordText(word, fallback, ctx);
	if (
		target === undefined ||
		!target.trim() ||
		target.startsWith("~") ||
		/[$`*?]/.test(target) ||
		target.includes("[")
	) {
		return undefined;
	}
	if (isAbsolute(target)) return target;
	if (current === undefined || current === CWD_UNKNOWN) return undefined;
	return resolve(current, target);
}

/** Resolve the cwd of the wrapped target command (`env -C DIR`, `sudo -D DIR`); never mutates the caller's cwd. */
function resolveWrapperChdirCwd(
	tokens: string[],
	raw: readonly ShellWord[] | undefined,
	baseCwd: string | undefined,
	ctx: ShellVarContext,
): string | undefined {
	let current = baseCwd;
	let idx = 0;
	while (idx < tokens.length) {
		const tok = tokens[idx]!;
		if (!tok || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok) || tok === "!" || tok === "if" || tok === "then" || tok === "do" || tok === "else" || tok === "elif") {
			idx++;
			continue;
		}
		const base = commandBasename(tok);
		if (!TRANSPARENT_WRAPPERS.has(base)) break;
		idx++;
		while (idx < tokens.length) {
			const opt = tokens[idx]!;
			if (opt === "--") {
				idx++;
				break;
			}
			if (!opt || opt.startsWith("-")) {
				if (!opt) {
					idx++;
					continue;
				}
				const word = raw?.[idx];
				const resolvedOpt = resolveWordText(word, opt, ctx);
				if (resolvedOpt === undefined) {
					if (rawOptionLooksLikeChdir(base, opt, word)) current = CWD_UNKNOWN;
					idx++;
					continue;
				}
				const info = wrapperOptionInfo(base, resolvedOpt);
				if (info.chdir) {
					if (info.chdir.takesNext) {
						const valueToken = tokens[idx + 1];
						if (valueToken === undefined) {
							current = CWD_UNKNOWN;
							idx++;
							continue;
						}
						current = resolveWrapperCwdTarget(current, raw?.[idx + 1], valueToken, ctx) ?? CWD_UNKNOWN;
						idx += 2;
						continue;
					}
					current =
						info.chdir.value !== undefined
							? (resolveWrapperCwdTarget(current, undefined, info.chdir.value, ctx) ?? CWD_UNKNOWN)
							: CWD_UNKNOWN;
					idx++;
					continue;
				}
				idx += info.span;
				continue;
			}
			if (base === "timeout" && /^\d+(?:\.\d+)?[smhd]?$/.test(opt)) {
				idx++;
				continue;
			}
			if (base === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(opt)) {
				idx++;
				continue;
			}
			break;
		}
	}
	return current;
}

export const PNPM_BINARIES = new Set(["pnpm", "pnpm.exe", "pnpm.cmd", "pn", "pn.exe", "pn.cmd"]);

export const PNPM_MUTATE_SUBCOMMANDS = new Set([
	"install",
	"i",
	"ci",
	"add",
	"remove",
	"rm",
	"uninstall",
	"un",
	"update",
	"up",
	"upgrade",
	"link",
	"ln",
	"unlink",
	"prune",
	"rebuild",
	"rb",
	"dedupe",
	"import",
	"install-test",
	"it",
	"patch-commit",
	"approve-builds",
]);

export const NPM_BINARIES = new Set(["npm", "npm.exe", "npm.cmd"]);

export const NPM_MUTATE_SUBCOMMANDS = new Set([
	"install",
	"i",
	"in",
	"ins",
	"inst",
	"insta",
	"instal",
	"isnt",
	"isnta",
	"isntal",
	"isntall",
	"add",
	"ci",
	"clean-install",
	"ic",
	"uninstall",
	"un",
	"unlink",
	"remove",
	"rm",
	"r",
	"update",
	"up",
	"upgrade",
	"udpate",
	"dedupe",
	"ddp",
	"prune",
	"rebuild",
	"rb",
	"link",
	"ln",
	"install-test",
	"it",
	"install-ci-test",
	"cit",
]);

export const YARN_BINARIES = new Set(["yarn", "yarn.exe", "yarn.cmd"]);

export const YARN_MUTATE_SUBCOMMANDS = new Set([
	"install",
	"add",
	"remove",
	"up",
	"upgrade",
	"upgrade-interactive",
	"link",
	"unlink",
	"dedupe",
	"rebuild",
	"unplug",
]);

export const BUN_BINARIES = new Set(["bun", "bun.exe"]);

export const BUN_MUTATE_SUBCOMMANDS = new Set(["install", "i", "add", "a", "remove", "rm", "update", "link", "unlink"]);

export const PACKAGE_MANAGER_MUTATE_SUBCOMMANDS = new Set([
	...PNPM_MUTATE_SUBCOMMANDS,
	...NPM_MUTATE_SUBCOMMANDS,
	...YARN_MUTATE_SUBCOMMANDS,
	...BUN_MUTATE_SUBCOMMANDS,
]);

export const ALL_PKG_MANAGER_OPTS_WITH_VALUE = new Set([
	...PNPM_OPTS_WITH_VALUE,
	...NPM_OPTS_WITH_VALUE,
	...YARN_OPTS_WITH_VALUE,
	...BUN_OPTS_WITH_VALUE,
]);

const BUNX_BINARIES = new Set(["bunx", "bunx.exe", "bunx.cmd"]);

/** Launchers that download and run a package binary (`npx -y pnpm`, `pnpx`) and the manager names they can reach. */
const NPX_LIKE_BINARIES = new Set(["npx", "npx.exe", "npx.cmd", "npx.cjs", "pnpx", "pnpx.exe", "pnpx.cmd", "pnpx.cjs"]);

const COREPACK_BINARIES = new Set(["corepack", "corepack.exe", "corepack.cmd", "corepack.cjs"]);

export const LN_BINARIES = new Set(["ln", "ln.exe"]);

export const LN_OPTS_WITH_VALUE = new Set(["-t", "--target-directory", "-S", "--suffix"]);

interface SplitResult {
	segments: string[];
	substitutions: string[];
}

/** True when `|` at `index` is the noclobber suffix of an unescaped output redirect (`>|`, `>>|`, `&>|`, `1>|`), not a pipe. */
function isNoclobberRedirectPipe(command: string, index: number): boolean {
	if (command[index] !== "|" || index === 0 || command[index - 1] !== ">") return false;
	let backslashes = 0;
	for (let i = index - 2; i >= 0 && command[i] === "\\"; i--) backslashes += 1;
	return backslashes % 2 === 0;
}

/**
 * Split a shell command into segments with quote and heredoc awareness, skipping `#` comments
 * outside quotes and collecting nested scripts inside `$()` and backticks (including unquoted
 * heredoc bodies). Quoted heredoc bodies are skipped as literal data; the `<<...` redirection
 * stays in the command segment so stdin-fed shells (`sh <<'EOF'`) continue to fail closed.
 */
export function splitShellSegments(command: string): SplitResult {
	const segments: string[] = [];
	const substitutions: string[] = [];
	const pendingHeredocs: HeredocSpec[] = [];
	let current = "";
	let quote = 0; // 0 = outside, 1 = single quote, 2 = double quote
	let atWordStart = true;
	const parameterQuotes: number[] = [];

	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		const next = command[i + 1];

		if (quote === 1) {
			current += ch;
			if (ch === "'") quote = 0;
			continue;
		}

		// Keep parameter expansions in the same word while scanning their executable substitutions.
		if (ch === "$" && next === "{") {
			parameterQuotes.push(quote);
			current += "${";
			i++;
			atWordStart = false;
			continue;
		}
		if (parameterQuotes.length && ch === "}") {
			quote = parameterQuotes.pop()!;
			current += ch;
			continue;
		}

		// Backtick command substitution (executed by the shell both outside quotes and inside double quotes).
		if (ch === "`") {
			let j = i + 1;
			let inner = "";
			while (j < command.length) {
				const c = command[j]!;
				if (c === "\\" && j + 1 < command.length) {
					if (command[j + 1] !== "\n") inner += command[j + 1]!;
					j += 2;
					continue;
				}
				if (c === "`") break;
				inner += c;
				j++;
			}
			substitutions.push(inner);
			current += "${__STEWARD_SUB_" + (substitutions.length - 1) + "__}"; // Preserve the substitution as an unknown word for option parsing.
			i = j;
			atWordStart = false;
			continue;
		}

		// `$(...)` command substitution (executed by the shell both outside quotes and inside double quotes).
		if (ch === "$" && next === "(") {
			let depth = 1;
			let j = i + 2;
			let inner = "";
			let subQuote = 0;
			while (j < command.length && depth > 0) {
				const c = command[j]!;
				if (subQuote === 1) {
					inner += c;
					if (c === "'") subQuote = 0;
					j++;
					continue;
				}
				if (c === "\\" && j + 1 < command.length) {
					if (command[j + 1] !== "\n") inner += c + command[j + 1]!;
					j += 2;
					continue;
				}
				if (subQuote === 2) {
					inner += c;
					if (c === '"') subQuote = 0;
					j++;
					continue;
				}
				if (c === "'") subQuote = 1;
				else if (c === '"') subQuote = 2;
				else if (c === "(") depth++;
				else if (c === ")") {
					depth--;
					if (depth === 0) break;
				}
				inner += c;
				j++;
			}
			substitutions.push(inner);
			current += "${__STEWARD_SUB_" + (substitutions.length - 1) + "__}"; // Preserve the substitution as an unknown word for option parsing.
			i = j;
			atWordStart = false;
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
			current += ch;
			if (ch === '"') quote = 0;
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

		if (parameterQuotes.length) {
			current += ch;
			continue;
		}

		// `#` at a word start outside quotes comments out through (not including) the newline, so trailing comments
		// on a heredoc opener line (`cat <<'EOF' # comment`) still trigger heredoc body consumption at `\n`.
		if (ch === "#" && atWordStart) {
			const lineEnd = command.indexOf("\n", i);
			i = lineEnd === -1 ? command.length : lineEnd - 1;
			continue;
		}

		// Here-string redirection (`<<<`): consume the whole operator as ordinary text so the
		// second `<` is not misread as a `<<` heredoc opener.
		if (ch === "<" && next === "<" && command[i + 2] === "<") {
			current += "<<<";
			atWordStart = false;
			i += 2;
			continue;
		}
		// POSIX heredoc redirection (`<<EOF`, `<<'EOF'`, `<<-EOF`, etc.).
		// Keep the operator and delimiter inside `current` so stdin-shell checks (`sh <<'EOF'`) still fail closed.
		if (ch === "<" && next === "<" && command[i + 2] !== "<") {
			const parsed = parseHeredocOperator(command, i);
			if (parsed) {
				current += command.slice(i, parsed.end);
				pendingHeredocs.push(parsed.spec);
				atWordStart = false;
				i = parsed.end - 1;
				continue;
			}
		}

		if (
			ch === ";" ||
			ch === "\n" ||
			(ch === "&" && !isUnescapedAmpersandAfterGreaterThan(command, i)) ||
			(ch === "|" && !isNoclobberRedirectPipe(command, i)) ||
			ch === "(" ||
			ch === ")"
		) {
			if (current.trim()) segments.push(current.trim());
			current = "";
			atWordStart = true;
			if (ch === "\n" && pendingHeredocs.length > 0) {
				let bodyPos = i + 1;
				for (const spec of pendingHeredocs.splice(0)) {
					const consumed = consumeHeredocBody(command, bodyPos, spec);
					if (!spec.quoted) {
						for (const sub of extractUnquotedHeredocSubstitutions(consumed.body)) {
							substitutions.push(sub);
						}
					}
					bodyPos = consumed.end;
				}
				i = bodyPos - 1;
			}
			continue;
		}

		// `{`/`}` are shell reserved words only as standalone tokens or at a word start followed by whitespace/separator.
		// Word-internal braces (`xargs -I{} echo {}`, `find . -exec echo {} \;`, `{a,b}`) stay inside their word.
		if ((ch === "{" || ch === "}") && atWordStart && (next === undefined || /[\s;|&()]/.test(next))) {
			if (current.trim()) segments.push(current.trim());
			current = "";
			atWordStart = true;
			continue;
		}

		atWordStart = /\s/.test(ch);
		current += ch;
	}

	if (current.trim()) segments.push(current.trim());
	return { segments, substitutions };
}

interface ShellExpansion {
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

interface ExpandedHeadInfo {
	word: ShellWord;
	fallback: string;
	args: string[];
	rawArgs: readonly ShellWord[];
}

interface CommandHeadProbe {
	expanded: boolean;
	expandedHead?: ExpandedHeadInfo;
	/** A transparent wrapper was skipped before the command head. */
	sawWrapper?: boolean;
	/** Index of the first argument after a `watch` wrapper's options; `watch` hands it to a shell. */
	watchPayloadStart?: number;
}

export function tokenizeSegment(segment: string): ShellWord[][] {
	const words: ShellWord[] = [];
	const folded: ShellWord[] = [];
	let cur = "";
	let hasToken = false;
	let unquotedExpansion = false;
	let basenameExpanded = false;
	let quote = 0;
	let expansions: ShellExpansion[] = [];

	const finishWord = () => {
		// `expanded` marks a word whose literal text is shorter than what the shell would run: `alias.z=$(echo stash)` folds to
		// `alias.z=` and would otherwise look like an empty (harmless) value, so the alias parser must treat it as unknown.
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
		// Bash locale strings `$"…"` are ordinary double quotes with a translation layer; drop the `$` and open the quote,
		// so `$"st"ash` merges like `"st"ash` (translations are not evaluated here, matching the other expansion handling).
		if (ch === "$" && next === '"') {
			quote = 2;
			hasToken = true;
			i++;
			continue;
		}
		// Fold fragments (st${x}ash), retaining a standalone expansion as an empty word.
		// Value-taking options consume the slot. At command and flag positions it may disappear.
		if (ch === "$") {
			// Unquoted `${IFS}` / `$IFS` (and simple slice forms like `${IFS%?}` / `${IFS:0:1}`) expands to whitespace and
			// splits words in a real shell (`git${IFS}stash` runs `git stash`), so it is a word separator here instead of
			// folding into the surrounding word. Single-quoted text stays literal (handled in the quote === 1 branch above);
			// double-quoted text does not field-split. `${IFS_CHECK}` / `$IFS_CHECK` are ordinary variables and keep folding.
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
		// ANSI-C quoting `$'…'` is concatenated with the surrounding word, so `sta$'sh'` is the single token `stash`.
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
		// Unquoted `>`/`<` always split words and redirect operators (`git stash>/dev/null`, `bash<<<...`). A leading
		// digit run directly attached to the operator is its file descriptor (`2>/dev/null`); digits after a word
		// (`echo hi2>out`) stay in that word. Quoted or escaped `>` never reaches this branch.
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
	// An unquoted expansion can disappear altogether, shifting the next word into an option's value slot.
	return words.length === folded.length ? [words] : [words, folded];
}

/** Env options that consume the following token as their value (so the value must not be mistaken for the command head). */
const ENV_OPTS_WITH_VALUE = WRAPPER_OPTS_WITH_VALUE.env!;

/** Returns the payload of `env -S/--split-string <payload>` (also `--split-string=<payload>`) starting at the `env` token. */
function envSplitStringPayload(tokens: string[], envIdx: number): string | undefined {
	for (let j = envIdx + 1; j < tokens.length; j++) {
		const tok = tokens[j]!;
		if (!tok) continue;
		if (tok === "-S" || tok === "--split-string") return tokens[j + 1];
		if (tok.startsWith("--split-string=")) return tok.slice("--split-string=".length);
		if (tok.startsWith("-S") && tok.length > 2) return tok.slice(2);
		if (tok === "--") return undefined;
		if (ENV_OPTS_WITH_VALUE.has(tok)) {
			j++; // skip the option's value (`-u FOO`, `-C DIR`)
			continue;
		}
		if (tok.startsWith("--unset=") || tok.startsWith("--chdir=")) continue;
		if (tok.startsWith("-")) continue;
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) continue;
		return undefined; // reached the command head without any split-string payload
	}
	return undefined;
}

/** Index of the command head after skipping assignments/keywords/transparent wrappers; `stopAtEnv` keeps `env` as a head. */
function commandHeadIndex(
	tokens: string[],
	stopAtEnv: boolean,
	raw?: readonly ShellWord[],
	probe?: CommandHeadProbe,
): number {
	const wordHasExpandedBasename = (word: ShellWord | undefined): boolean =>
		Boolean(word && (word.basenameExpanded ?? word.expanded));
	const recordExpandedHead = (idx: number): void => {
		if (!probe) return;
		probe.expanded = true;
		if (!probe.expandedHead && raw?.[idx]) {
			probe.expandedHead = {
				word: raw[idx]!,
				fallback: tokens[idx] ?? "",
				args: tokens.slice(idx + 1),
				rawArgs: raw.slice(idx + 1),
			};
		}
	};
	let idx = 0;
	while (idx < tokens.length) {
		const tok = tokens[idx]!;
		// Skip leading environment-variable assignments (e.g. `GIT_PAGER=cat git stash`).
		if (!tok || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
			// An unquoted expansion that folded to an empty command-head slot (`$BIN stash`) may be any binary, so
			// the following words must still be checked for dangerous subcommands.
			if (!tok && wordHasExpandedBasename(raw?.[idx])) recordExpandedHead(idx);
			idx++;
			continue;
		}
		// Skip shell keywords (if / then / else / do / !).
		if (tok === "!" || tok === "if" || tok === "then" || tok === "do" || tok === "else" || tok === "elif") {
			idx++;
			continue;
		}
		const base = commandBasename(tok);
		if (stopAtEnv && base === "env") return idx;
		if (TRANSPARENT_WRAPPERS.has(base)) {
			if (probe) probe.sawWrapper = true;
			if (wordHasExpandedBasename(raw?.[idx])) recordExpandedHead(idx);
			idx++;
			// Skip the wrapper command's own options (plus timeout's duration argument).
			while (idx < tokens.length) {
				const opt = tokens[idx]!;
				if (opt === "--") {
					idx++;
					break;
				}
				if (!opt || opt.startsWith("-")) {
					if (!opt && wordHasExpandedBasename(raw?.[idx]) && probe) probe.expanded = true;
					const expandedOpt = Boolean(raw?.[idx]?.expanded && opt && opt.startsWith("-") && !opt.startsWith("--"));
					idx += opt && !expandedOpt ? wrapperOptionInfo(base, opt).span : 1;
					continue;
				}
				if (base === "timeout" && /^\d+(?:\.\d+)?[smhd]?$/.test(opt)) {
					idx++;
					continue;
				}
				if (base === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(opt)) {
					idx++;
					continue;
				}
				break;
			}
			if (base === "watch" && probe && probe.watchPayloadStart === undefined) probe.watchPayloadStart = idx;
			continue;
		}
		if (wordHasExpandedBasename(raw?.[idx])) recordExpandedHead(idx);
		break;
	}
	return idx;
}

export const EXECUTABLE_GIT_ENV_VARS = new Set([
	"GIT_SSH_COMMAND",
	"GIT_EXTERNAL_DIFF",
	"GIT_PAGER",
	"GIT_EDITOR",
	"GIT_ASKPASS",
	"GIT_SEQUENCE_EDITOR",
]);

export const DYNAMIC_EXECUTABLE_GIT_ENV_VALUE = "\u0000steward-dynamic-executable-git-env";

interface ParsedEnvAssignmentWord {
	name: string;
	value: string;
	dynamic: boolean;
}

/** Parse an assignment token while retaining whether its raw shell word contained an expansion. */
function parseEnvAssignmentWord(
	word: ShellWord | undefined,
	fallback: string,
): ParsedEnvAssignmentWord | undefined {
	const match = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(fallback);
	if (!match) return undefined;
	return {
		name: match[1]!,
		value: match[2]!,
		dynamic: Boolean(word?.expanded || (word?.expansions?.length ?? 0) > 0),
	};
}

function recordExecutableGitEnv(env: Map<string, string>, assignment: ParsedEnvAssignmentWord): void {
	if (!EXECUTABLE_GIT_ENV_VARS.has(assignment.name)) return;
	env.set(assignment.name, assignment.dynamic ? DYNAMIC_EXECUTABLE_GIT_ENV_VALUE : assignment.value);
}

function seedExecutableGitEnv(initial?: ReadonlyMap<string, string>): Map<string, string> {
	const env = new Map<string, string>();
	if (!initial) return env;
	for (const name of EXECUTABLE_GIT_ENV_VARS) {
		const value = initial.get(name);
		if (value !== undefined) env.set(name, value);
	}
	return env;
}

/** Whether an `env` option clears the inherited environment before applying assignments. */
function envIgnoresInheritedEnvironment(opt: string): boolean {
	if (opt === "--ignore-environment") return true;
	if (!opt.startsWith("-") || opt.startsWith("--") || opt === "-") return false;
	for (let pos = 1; pos < opt.length; pos++) {
		const ch = opt[pos]!;
		if (ch === "i") return true;
		if (ch === "u" || ch === "C" || ch === "a") return false;
	}
	return false;
}

/** Parse `env -u`/`--unset`/attached unset options; returns the consumed name and span. */
function envUnsetOption(
	tokens: string[],
	raw: readonly ShellWord[] | undefined,
	idx: number,
): { name?: string; dynamic: boolean; span: number } | undefined {
	const opt = tokens[idx]!;
	if (!opt.startsWith("-") || opt === "-" || opt === "--") return undefined;
	if (opt === "-u" || opt === "--unset") {
		const nameWord = raw?.[idx + 1];
		return {
			name: tokens[idx + 1],
			dynamic: Boolean(nameWord?.expanded || (nameWord?.expansions?.length ?? 0) > 0),
			span: 2,
		};
	}
	if (opt.startsWith("--unset=")) {
		const optWord = raw?.[idx];
		return {
			name: opt.slice("--unset=".length),
			dynamic: Boolean(optWord?.expanded || (optWord?.expansions?.length ?? 0) > 0),
			span: 1,
		};
	}
	if (opt.startsWith("--")) return undefined;
	for (let pos = 1; pos < opt.length; pos++) {
		const ch = opt[pos]!;
		if (ch === "u") {
			const attached = opt.slice(pos + 1);
			if (attached.length > 0) {
				const optWord = raw?.[idx];
				return {
					name: attached,
					dynamic: Boolean(optWord?.expanded || (optWord?.expansions?.length ?? 0) > 0),
					span: 1,
				};
			}
			const nameWord = raw?.[idx + 1];
			return {
				name: tokens[idx + 1],
				dynamic: Boolean(nameWord?.expanded || (nameWord?.expansions?.length ?? 0) > 0),
				span: 2,
			};
		}
		if (ch === "C" || ch === "a") break;
	}
	return undefined;
}

/**
 * Collect the environment assignments placed before the command head (`FOO=1 git …`, `env FOO=1 git …`).
 * The guard itself only sees its own environment, so a command can redirect git's config discovery
 * (`GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.e … git e`, `env GIT_CONFIG_GLOBAL=… git q`) without
 * the guard noticing unless the prefix is parsed here. Executable `GIT_*` values also carry shell
 * expansion information so dynamic values fail closed rather than collapsing to a harmless-looking string.
 */
function commandPrefixEnv(
	tokens: string[],
	raw?: readonly ShellWord[],
	inheritedExecutableEnv?: ReadonlyMap<string, string>,
): Map<string, string> | undefined {
	const env = seedExecutableGitEnv(inheritedExecutableEnv);
	let idx = 0;
	while (idx < tokens.length) {
		const tok = tokens[idx]!;
		const assign = parseEnvAssignmentWord(raw?.[idx], tok);
		if (assign) {
			if (EXECUTABLE_GIT_ENV_VARS.has(assign.name)) recordExecutableGitEnv(env, assign);
			else env.set(assign.name, assign.value);
			idx++;
			continue;
		}
		if (!tok || tok === "!" || tok === "if" || tok === "then" || tok === "do" || tok === "else" || tok === "elif") {
			idx++;
			continue;
		}
		const base = commandBasename(tok);
		if (!TRANSPARENT_WRAPPERS.has(base)) break;
		idx++;
		while (idx < tokens.length) {
			const opt = tokens[idx]!;
			if (opt === "--") {
				idx++;
				break;
			}
			if (base === "env") {
				if (envIgnoresInheritedEnvironment(opt)) {
					for (const name of EXECUTABLE_GIT_ENV_VARS) env.delete(name);
				}
				const unset = envUnsetOption(tokens, raw, idx);
				if (unset) {
					if (!unset.dynamic && unset.name !== undefined && EXECUTABLE_GIT_ENV_VARS.has(unset.name)) {
						env.delete(unset.name);
					}
					idx += unset.span;
					continue;
				}
			}
			if (!opt || opt.startsWith("-")) {
				idx += opt ? wrapperOptionInfo(base, opt).span : 1;
				continue;
			}
			const inner = parseEnvAssignmentWord(raw?.[idx], opt);
			if (base === "env" && inner) {
				if (EXECUTABLE_GIT_ENV_VARS.has(inner.name)) recordExecutableGitEnv(env, inner);
				else env.set(inner.name, inner.value);
				idx++;
				continue;
			}
			if (base === "timeout" && /^\d+(?:\.\d+)?[smhd]?$/.test(opt)) {
				idx++;
				continue;
			}
			break;
		}
	}
	return env.size > 0 ? env : undefined;
}

/** Merge a wrapper's environment override into the outer prefix environment (inner assignments win). */
export function mergePrefixEnv(
	outer: Map<string, string> | undefined,
	inner: Map<string, string> | undefined,
): Map<string, string> | undefined {
	if (!inner) return outer;
	if (!outer) return inner;
	return new Map([...outer, ...inner]);
}

export function unwrapCommandTokens(
	tokens: string[],
	raw?: readonly ShellWord[],
	probe?: CommandHeadProbe,
): { cmd: string; rest: string[]; headIndex: number } | undefined {
	const idx = commandHeadIndex(tokens, false, raw, probe);
	if (idx >= tokens.length) return undefined;
	return { cmd: commandBasename(tokens[idx]!), rest: tokens.slice(idx + 1), headIndex: idx };
}

/** Join tokenized words back into shell text while preserving folded-expansion markers (`$BIN stash` inside find -exec). */
function joinShellWords(words: readonly ShellWord[]): string {
	return words
		.map((word) => {
			const quoted = `'${word.text.replace(/'/g, "'\\''")}'`;
			if (word.basenameExpanded) return `${quoted}$__STEWARD_EXPANDED__`;
			if (word.expanded) return `$__STEWARD_EXPANDED__${quoted}`;
			return quoted;
		})
		.join(" ");
}

/** Sentinel cwd: a `cd` target the guard cannot statically resolve (shell expansion), so alias sources are unknown. */
export const CWD_UNKNOWN = "\u0000unknown-cwd";

export interface ShellVarContext {
	vars: ReadonlyMap<string, string>;
	substitutions: readonly string[];
	/** Alias writes recorded earlier on the same command line (`git config alias.x ...`). */
	gitAliasOverlay?: GitAliasOverlay;
}

interface ShellInspectState {
	cwd: string | undefined;
	dirStack: string[];
	vars: Map<string, string>;
	executableGitEnv: Map<string, string>;
	gitAliasOverlay: GitAliasOverlay;
}

export const UNRESOLVED_PATH = "/__steward_unresolved_path__";

export function resolveExpansionValue(raw: string, ctx: ShellVarContext): string | undefined {
	const sub = /^\$\{__STEWARD_SUB_(\d+)__\}$/.exec(raw);
	if (sub) {
		const inner = ctx.substitutions[Number(sub[1])];
		if (inner === undefined) return undefined;
		// `TMP=$(mktemp)` is a common legitimate scratch-file pattern; resolve it to an out-of-repo temp path.
		if (/^\s*mktemp(?:\s+(?:-{1,2}[A-Za-z0-9_=-]+))*\s*$/.test(inner)) return "/tmp/__steward_mktemp__";
		return undefined;
	}
	const variable = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/.exec(raw);
	if (variable) {
		const name = variable[1] ?? variable[2]!;
		return ctx.vars.get(name);
	}
	return undefined;
}

function resolveShellWord(word: ShellWord | undefined, ctx: ShellVarContext | undefined): string | undefined {
	if (!word) return undefined;
	if (!word.expanded) return word.text;
	if (!ctx || !word.expansions || word.expansions.length === 0) return undefined;
	let out = "";
	let pos = 0;
	for (const expansion of word.expansions) {
		if (expansion.offset < pos || expansion.offset > word.text.length) return undefined;
		out += word.text.slice(pos, expansion.offset);
		const value = resolveExpansionValue(expansion.raw, ctx);
		if (value === undefined) return undefined;
		out += value;
		pos = expansion.offset;
	}
	out += word.text.slice(pos);
	return out;
}

export function resolveWordText(word: ShellWord | undefined, fallback: string, ctx: ShellVarContext | undefined): string | undefined {
	if (!word?.expanded) return fallback;
	return resolveShellWord(word, ctx);
}

/** Like `resolveWordText`, but statically evaluates simple echo/printf command substitutions for `eval` payloads. */
function resolveEvalWordText(
	word: ShellWord | undefined,
	fallback: string,
	ctx: ShellVarContext | undefined,
): string | undefined {
	if (!word?.expanded) return fallback;
	if (!ctx || !word.expansions || word.expansions.length === 0) return undefined;
	let out = "";
	let pos = 0;
	for (const expansion of word.expansions) {
		if (expansion.offset < pos || expansion.offset > word.text.length) return undefined;
		out += word.text.slice(pos, expansion.offset);
		pos = expansion.offset;
		const value = resolveExpansionValue(expansion.raw, ctx);
		if (value !== undefined) {
			out += value;
			continue;
		}
		const sub = /^\$\{__STEWARD_SUB_(\d+)__\}$/.exec(expansion.raw);
		if (!sub) return undefined;
		const inner = ctx.substitutions[Number(sub[1])];
		const inferred = inner !== undefined ? inferSimpleCommandSubstitutionOutput(inner) : undefined;
		if (inferred === undefined) return undefined;
		out += inferred;
	}
	out += word.text.slice(pos);
	return out;
}

/** Rejoin a nested shell payload, restoring folded expansions so the recursive tokenizer sees their real source text. */
function nestedShellPayload(tokens: string[], words: readonly ShellWord[], start: number): string {
	return tokens
		.slice(start)
		.map((token, offset) => {
			const word = words[start + offset];
			return word?.expanded ? restoreShellWordExpansions(word, token) : token;
		})
		.join(" ");
}

/** Restore raw expansion markers (`${__STEWARD_SUB_N__}` / `$VAR`) so a nested payload can be inspected again. */
function restoreShellWordExpansions(word: ShellWord | undefined, fallback: string): string {
	if (!word?.expanded || !word.expansions || word.expansions.length === 0) return fallback;
	let out = "";
	let pos = 0;
	for (const expansion of word.expansions) {
		if (expansion.offset < pos || expansion.offset > word.text.length) return fallback;
		out += word.text.slice(pos, expansion.offset) + expansion.raw;
		pos = expansion.offset;
	}
	out += word.text.slice(pos);
	return out;
}

/** Decode shell-style backslash escapes for static echo/printf output inference. */
function decodeShellEscapes(input: string, octalMode: "echo" | "printf", stopOnC: boolean): string {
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

function shellQuoteForInference(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

const MAX_PRINTF_INFERENCE_CHARS = 8_192;
const MAX_PRINTF_ZERO_PAD_CHARS = 64;

function padPrintfValue(value: string, width: number | undefined, left: boolean, zero: boolean): string | undefined {
	if (width === undefined || !Number.isFinite(width) || width <= value.length) return value;
	const padLen = width - value.length;
	if (zero && !left) {
		if (padLen > MAX_PRINTF_ZERO_PAD_CHARS) return undefined;
		return "0".repeat(padLen) + value;
	}
	// Space padding of arbitrary width (`%250000000s` or `%-250000000s`) only acts as whitespace separation for shell
	// tokenization; collapsing oversized widths to a single space avoids synchronous OOM / RangeError while preserving
	// word boundaries so `eval "$(printf '%-250000000s%s' git stash)"` is still caught.
	const effectivePad = padLen > MAX_PRINTF_ZERO_PAD_CHARS ? " " : " ".repeat(padLen);
	return left ? value + effectivePad : effectivePad + value;
}

/** Format a static bash `printf` invocation; returns `undefined` if output exceeds safe inference bounds so callers fail closed. */
function formatPrintfOutput(format: string, args: readonly string[]): string | undefined {
	const decodedFormat = decodeShellEscapes(format, "printf", false);
	let output = "";
	let argIndex = 0;
	let cycles = 0;
	do {
		const startArgIndex = argIndex;
		let cycleOutput = "";
		let i = 0;
		const nextArg = (): string => {
			if (argIndex < args.length) return args[argIndex++]!;
			argIndex++;
			return "";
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
			i++;
			let flags = "";
			while (i < decodedFormat.length && "-+ #0'".includes(decodedFormat[i]!)) {
				flags += decodedFormat[i]!;
				i++;
			}
			let width: number | undefined;
			if (decodedFormat[i] === "*") {
				width = Math.trunc(Number(nextArg()) || 0);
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
					precision = Math.trunc(Number(nextArg()) || 0);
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
				cycleOutput += `%${flags}`;
				break;
			}
			i++;
			const rawArg = nextArg();
			let value = rawArg;
			switch (spec) {
				case "s":
					if (precision !== undefined) value = value.slice(0, precision);
					break;
				case "b":
					value = decodeShellEscapes(rawArg, "echo", true);
					break;
				case "q":
					value = shellQuoteForInference(rawArg);
					break;
				case "c":
					value = rawArg.slice(0, 1);
					break;
				case "d":
				case "i": {
					const n = Number.parseFloat(rawArg);
					value = String(Number.isFinite(n) ? Math.trunc(n) : 0);
					break;
				}
				case "u": {
					const n = Number.parseFloat(rawArg);
					value = String(Number.isFinite(n) ? Math.trunc(n) >>> 0 : 0);
					break;
				}
				case "o": {
					const n = Number.parseFloat(rawArg);
					value = (Number.isFinite(n) ? Math.trunc(n) : 0).toString(8);
					break;
				}
				case "x":
				case "X": {
					const n = Number.parseFloat(rawArg);
					const hex = (Number.isFinite(n) ? Math.trunc(n) : 0).toString(16);
					value = spec === "X" ? hex.toUpperCase() : hex;
					break;
				}
				case "f":
				case "F":
				case "e":
				case "E":
				case "g":
				case "G":
				case "a":
				case "A": {
					const n = Number.parseFloat(rawArg);
					const num = Number.isFinite(n) ? n : 0;
					if (spec === "f" || spec === "F") {
						const digits = precision ?? 6;
						if (!Number.isFinite(digits) || digits < 0 || digits > 100) return undefined;
						value = num.toFixed(digits);
					} else {
						value = String(num);
					}
					break;
				}
				default:
					value = rawArg;
					break;
			}
			const zero = flags.includes("0") && spec !== "s" && spec !== "b" && spec !== "q";
			const padded = padPrintfValue(value, width, flags.includes("-"), zero);
			if (padded === undefined) return undefined;
			cycleOutput += padded;
			if (output.length + cycleOutput.length > MAX_PRINTF_INFERENCE_CHARS) return undefined;
		}
		output += cycleOutput;
		if (output.length > MAX_PRINTF_INFERENCE_CHARS) return undefined;
		cycles++;
		if (argIndex === startArgIndex && argIndex < args.length) break;
	} while (argIndex < args.length && cycles < 16);
	return output;
}

/** Infer output for a simple static command substitution (`echo`/`printf`) inside `eval`. */
function inferSimpleCommandSubstitutionOutput(command: string, depth = 0): string | undefined {
	if (depth > 3) return undefined;
	const { segments, substitutions } = splitShellSegments(command);
	if (segments.length !== 1) return undefined;
	const variants = tokenizeSegment(segments[0]!);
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

/** True when a shell segment's command head is entirely produced at run time (unknown binary). */
function hasOpaqueDynamicShellHead(command: string): boolean {
	const { segments } = splitShellSegments(command);
	for (const segment of segments) {
		for (const rawWords of tokenizeSegment(segment)) {
			const tokens = rawWords.map((word) => word.text);
			if (tokens.length === 0) continue;
			const probe: { expanded: boolean } = { expanded: false };
			if (!unwrapCommandTokens(tokens, rawWords, probe) && probe.expanded) return true;
		}
	}
	return false;
}

/** Track executable `GIT_*` env mutations that persist across shell segments. */
function applyExecutableGitEnvSegment(words: readonly ShellWord[], env: Map<string, string>): void {
	if (words.length === 0) return;
	let start = 0;
	while (start < words.length) {
		const text = words[start]!.text;
		if (text === "!" || text === "if" || text === "then" || text === "do" || text === "else" || text === "elif") {
			start++;
			continue;
		}
		break;
	}
	if (start >= words.length) return;

	const assignments: ParsedEnvAssignmentWord[] = [];
	let allAssignments = true;
	for (let i = start; i < words.length; i++) {
		const assignment = parseEnvAssignmentWord(words[i], words[i]!.text);
		if (!assignment) {
			allAssignments = false;
			break;
		}
		assignments.push(assignment);
	}
	if (allAssignments && assignments.length > 0) {
		for (const assignment of assignments) recordExecutableGitEnv(env, assignment);
		return;
	}

	const head = commandBasename(words[start]!.text);
	if (head === "export" || head === "declare" || head === "typeset" || head === "local") {
		for (let i = start + 1; i < words.length; i++) {
			const word = words[i]!;
			if (word.text === "--" || (word.text.startsWith("-") && word.text.length > 1)) continue;
			const assignment = parseEnvAssignmentWord(word, word.text);
			if (assignment) recordExecutableGitEnv(env, assignment);
		}
		return;
	}

	if (head === "unset") {
		const args = words.slice(start + 1);
		// `unset -f` targets functions only; leave exported variables untouched.
		if (args.some((word) => word.text.startsWith("-") && !word.text.startsWith("--") && word.text.slice(1).includes("f"))) {
			return;
		}
		for (const word of args) {
			if (word.text === "--" || (word.text.startsWith("-") && word.text.length > 1)) continue;
			// A dynamically named unset cannot be proven to target the tracked variable, so keep the entry.
			if (word.expanded || (word.expansions?.length ?? 0) > 0) continue;
			if (EXECUTABLE_GIT_ENV_VARS.has(word.text)) env.delete(word.text);
		}
	}
}

/** Record simple `X=...` shell assignments so later segments can resolve `$X` paths. */
function updateShellVarsFromSegment(words: readonly ShellWord[], vars: Map<string, string>, substitutions: readonly string[]): void {
	if (words.length === 0) return;
	let start = 0;
	const first = words[0]!.text;
	if (first === "export" || first === "declare" || first === "local" || first === "typeset") start = 1;
	if (start >= words.length) return;
	for (let i = start; i < words.length; i++) {
		if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!.text)) return;
	}
	const ctx: ShellVarContext = { vars, substitutions };
	for (let i = start; i < words.length; i++) {
		const word = words[i]!;
		const match = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(word.text);
		if (!match) continue;
		const value = resolveShellWord(word, ctx);
		if (value === undefined) vars.delete(match[1]!);
		else vars.set(match[1]!, value.slice(match[0].length));
	}
}

/** Expand POSIX positional parameters in a nested `sh -c` payload, respecting the payload's own quoting. */
function expandShellPositionals(command: string, positionalArgs: readonly (string | undefined)[]): string {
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

function resolveCdTarget(
	cmd: "cd" | "pushd",
	rest: string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext,
): string | undefined {
	let endOpts = false;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i] ?? "";
		if (!endOpts) {
			if (arg === "--") {
				endOpts = true;
				continue;
			}
			if (arg === "-L" || arg === "-P" || arg === "-e") continue;
			if (arg.startsWith("-") || (cmd === "pushd" && /^\+\d+$/.test(arg))) return undefined;
		}
		const resolved = resolveWordText(raw?.[i], arg, ctx);
		if (resolved === undefined || !resolved.trim()) return undefined;
		return resolved;
	}
	return undefined;
}

export function inspectShellCommand(
	command: string,
	depth: number,
	matcher: (
		cmd: string,
		rest: string[],
		env: Map<string, string> | undefined,
		cwd: string | undefined,
		raw?: readonly ShellWord[],
		segment?: string,
		headExpanded?: boolean,
		ctx?: ShellVarContext,
		expandedHead?: ExpandedHeadInfo,
	) => boolean,
	baseCwd?: string,
	sharedState?: ShellInspectState,
	strictXargs = false,
	initialExecutableEnv?: ReadonlyMap<string, string>,
	initialGitAliasOverlay?: GitAliasOverlay,
): boolean {
	if (!command || depth > 4) return false;
	const { segments, substitutions } = splitShellSegments(command);
	const shellState: ShellInspectState = sharedState ?? {
		cwd: baseCwd,
		dirStack: [],
		vars: new Map<string, string>(),
		executableGitEnv: seedExecutableGitEnv(initialExecutableEnv),
		gitAliasOverlay: initialGitAliasOverlay ?? newGitAliasOverlay(),
	};
	const shellVars = shellState.vars;
	const dirStack = shellState.dirStack;
	let cwd = shellState.cwd;
	const handledSubstitutions = new Set<number>();
	for (const segment of segments) {
		// Command substitutions in this segment execute before the segment's command and before any following segment
		// (e.g. `echo $(git config alias.q stash) && git q`). Inspect them now so same-command alias writes land in order.
		if (depth < 4 && substitutions.length > 0 && segment.includes("__STEWARD_SUB_")) {
			const subRe = /\$\{__STEWARD_SUB_(\d+)__\}/g;
			for (const match of segment.matchAll(subRe)) {
				const subIdx = Number(match[1]);
				if (handledSubstitutions.has(subIdx)) continue;
				handledSubstitutions.add(subIdx);
				const inner = substitutions[subIdx];
				if (
					inner !== undefined &&
					inspectShellCommand(
						inner,
						depth + 1,
						matcher,
						cwd,
						undefined,
						strictXargs,
						shellState.executableGitEnv,
						shellState.gitAliasOverlay,
					)
				) {
					return true;
				}
			}
		}
		const variants = tokenizeSegment(segment);
		updateShellVarsFromSegment(variants[0] ?? [], shellVars, substitutions);
		applyExecutableGitEnvSegment(variants[0] ?? [], shellState.executableGitEnv);
		for (let variantIndex = 0; variantIndex < variants.length; variantIndex++) {
			const words = variants[variantIndex]!;
			const tokens = words.map((word) => word.text);
			if (tokens.length === 0) continue;
			// `printf stash | xargs git` appends stdin words to the command line, so a guarded head without `-a` is unknown.
			if (xargsStdinUnknown(tokens, strictXargs)) return true;
			const commandCtx: ShellVarContext = { vars: shellVars, substitutions, gitAliasOverlay: shellState.gitAliasOverlay };
			const commandCwd = resolveWrapperChdirCwd(tokens, words, cwd, commandCtx);
			const commandEnv = commandPrefixEnv(tokens, words, shellState.executableGitEnv);
			// `env -S 'git stash'` / `env --split-string='pnpm install'` re-splits its payload into a command; inspect it recursively.
			// Only an `env` in command-head position (after sudo/command/timeout wrappers) counts: `echo env -S '…'` is just text.
			const headIdx = commandHeadIndex(tokens, true, words);
			if (headIdx < tokens.length && commandBasename(tokens[headIdx]!) === "env") {
				const splitPayload = envSplitStringPayload(tokens, headIdx);
				if (splitPayload !== undefined && depth < 4 && inspectShellCommand(splitPayload, depth + 1, matcher, commandCwd, undefined, strictXargs, commandEnv, shellState.gitAliasOverlay)) return true;
			}
			const headProbe: CommandHeadProbe = { expanded: false };
			const unwrapped = unwrapCommandTokens(tokens, words, headProbe);
			if (!unwrapped) continue;
			const { cmd, rest, headIndex } = unwrapped;
			// `rest` is a suffix of `tokens`, so the same offset recovers each word's expansion mark.
			const raw = words.slice(words.length - rest.length);
			// Model same-command-line `git config alias.<name> <value>` / `--unset alias.<name>` writes only on the primary
			// tokenization (`variants[0]`) so folded-expansion variants (`variants[1]`) cannot shift a harmless value-pattern
			// into `pos[1]` and erase `unresolvedAliases`.
			if (variantIndex === 0) {
				recordGitConfigAliasWrite(cmd, rest, commandEnv, raw, shellState.gitAliasOverlay);
			}

			// `watch [options] <command...>` joins the remaining words and runs them through a shell, so the whole payload
			// is shell text: never basename-truncate it (`watch 'rm -f /repo/src/a.ts'` would collapse to `a.ts`).
			if (headProbe.watchPayloadStart !== undefined) {
				if (depth < 4) {
					const payload = nestedShellPayload(tokens, words, headProbe.watchPayloadStart);
					if (payload && inspectShellCommand(payload, depth + 1, matcher, commandCwd, undefined, strictXargs, commandEnv, shellState.gitAliasOverlay)) return true;
				}
				continue;
			}
			// A wrapper payload containing whitespace is also shell text (or a quoted command line); recursing keeps its
			// full path/subcommand instead of feeding the whole string to `commandBasename`.
			if (headProbe.sawWrapper && /\s/.test(tokens[headIndex] ?? "")) {
				if (depth < 4) {
					const payload = nestedShellPayload(tokens, words, headIndex);
					if (payload && inspectShellCommand(payload, depth + 1, matcher, commandCwd, undefined, strictXargs, commandEnv, shellState.gitAliasOverlay)) return true;
				}
				continue;
			}

			// A leading `cd <dir>` moves the rest of the command: alias lookup has to follow it (`cd B && git q`).
			// Resolve static shell assignments (`DIR=/repo; cd "$DIR"`) so foreign paths stay trackable; anything else
			// (unresolved variables, globs, command substitutions, `cd -`, bare `popd`) is tracked as unknown and fails closed.
			if (cmd === "popd") {
				cwd = rest.length === 0 && dirStack.length > 0 ? dirStack.pop()! : CWD_UNKNOWN;
				continue;
			}
			if (cmd === "cd" || cmd === "pushd") {
				const target = resolveCdTarget(cmd, rest, raw, { vars: shellVars, substitutions });
				let nextCwd = CWD_UNKNOWN;
				if (
					target !== undefined &&
					!target.startsWith("~") &&
					!/[$`*?]/.test(target) &&
					!target.includes("[")
				) {
					if (isAbsolute(target)) nextCwd = target;
					else if (cwd !== undefined && cwd !== CWD_UNKNOWN) nextCwd = resolve(cwd, target);
				}
				if (cmd === "pushd") dirStack.push(cwd ?? CWD_UNKNOWN);
				cwd = nextCwd;
				continue;
			}
			if (cmd === "eval" && depth < 4) {
				const ctx: ShellVarContext = { vars: shellVars, substitutions };
				let unresolved = false;
				const parts: string[] = [];
				for (let i = 0; i < rest.length; i++) {
					const word = raw?.[i];
					for (const expansion of word?.expansions ?? []) {
						const sub = /^\$\{__STEWARD_SUB_(\d+)__\}$/.exec(expansion.raw);
						if (!sub) continue;
						const idx = Number(sub[1]);
						if (handledSubstitutions.has(idx)) continue;
						handledSubstitutions.add(idx);
						const inner = substitutions[idx];
						if (inner !== undefined && inspectShellCommand(inner, depth + 1, matcher, cwd, undefined, strictXargs, undefined, shellState.gitAliasOverlay)) return true;
					}
					const resolved = resolveEvalWordText(word, rest[i] ?? "", ctx);
					if (resolved === undefined) {
						unresolved = true;
						parts.push(rest[i] ?? "");
					} else {
						parts.push(resolved);
					}
				}
				const payload = parts.join(" ");
				shellState.cwd = unresolved ? CWD_UNKNOWN : cwd;
				if (inspectShellCommand(payload, depth + 1, matcher, shellState.cwd, shellState, strictXargs)) return true;
				if (unresolved) shellState.cwd = CWD_UNKNOWN;
				cwd = shellState.cwd;
				continue;
			}
			// Recursively check `bash -c "..."` / `sh -lc '...'` / `pwsh -Command "..."`.
			if (SHELL_BINARIES.has(cmd) && depth < 4) {
				const parsed = parseShellArgs(rest, cmd);
				// `pwsh -EncodedCommand` (and its abbreviations) carries an opaque payload; fail closed.
				if (parsed.encodedCommand) return true;
				if (parsed.commandString) {
					const { word: payload } = parsed.commandString;
					// Restore folded expansion markers so the nested payload keeps its real quoting/argument shape instead of
					// treating every `$(date)` / `$(pwd)` in an argument as an opaque command. Only a genuinely unknown command
					// head (or a payload/body that matches the active guard) fails closed.
					let payloadText = payload;
					if (parsed.commandParts) {
						payloadText = parsed.commandParts
							.map((part) => {
								const word = raw?.[part.index];
								return word && word.text === part.word ? restoreShellWordExpansions(word, part.word) : part.word;
							})
							.join(" ");
					} else {
						const payloadWord = raw?.[parsed.commandString.index];
						payloadText = restoreShellWordExpansions(payloadWord, payload);
						const positionalArgs = parsed.commandArgs.map((arg) =>
							resolveWordText(raw?.[arg.index], arg.word, { vars: shellVars, substitutions }),
						);
						payloadText = expandShellPositionals(payloadText, positionalArgs);
					}
					if (hasOpaqueDynamicShellHead(payloadText)) return true;
					if (inspectShellCommand(payloadText, depth + 1, matcher, commandCwd, undefined, strictXargs, commandEnv, shellState.gitAliasOverlay)) return true;
				}
				// No `-c` and no script operand: the shell reads its payload from a source the guard cannot see. Script operands
				// are skipped past redirection targets (`bash < f` redirects stdin, it does not hand over a script), and a stdin
				// device (`bash /dev/stdin <<< …`, `sh /dev/fd/0`) is the same as no operand at all.
				// `bash -s` / `printf 'git stash' | sh` / `bash < f` / `bash /dev/stdin`: stdin carries the payload, which is exactly
				// the text the guard cannot read. A bare `bash` (no pipe, no redirect, no `-s`, no stdin device) inherits the caller's
				// terminal instead, so it stays readable as "no payload handed over".
				const pipedIn = /[|<>]/.test(command);
				if (!parsed.sawCommandFlag && !parsed.scriptOperand && (parsed.stdinSource || parsed.stdinMode || pipedIn)) {
					return true;
				}
				continue;
			}
			// `find -exec/-execdir/-ok/-okdir <cmd> … \;|+`: inspect the nested command line with the same matcher.
			if (cmd === "find" && depth < 4) {
				for (let i = 0; i < rest.length; i++) {
					const arg = rest[i]!;
					if (arg !== "-exec" && arg !== "-execdir" && arg !== "-ok" && arg !== "-okdir") continue;
					let end = i + 1;
					while (
						end < rest.length &&
						rest[end] !== ";" &&
						!(rest[end] === "+" && rest[end - 1] === "{}")
					) {
						end++;
					}
					const payloadRaw = raw.slice(i + 1, end);
					if (payloadRaw.length > 0) {
						const payload = joinShellWords(payloadRaw);
						if (inspectShellCommand(payload, depth + 1, matcher, commandCwd, undefined, strictXargs, commandEnv, shellState.gitAliasOverlay)) return true;
					}
					i = end;
				}
			}
			if (matcher(cmd, rest, commandEnv, commandCwd, raw, segment, headProbe.expanded, commandCtx, headProbe.expandedHead)) {
				return true;
			}
		}
	}
	for (let i = 0; i < substitutions.length; i++) {
		if (handledSubstitutions.has(i)) continue;
		if (inspectShellCommand(substitutions[i]!, depth + 1, matcher, cwd, undefined, strictXargs, shellState.executableGitEnv, shellState.gitAliasOverlay)) return true;
	}
	shellState.cwd = cwd;
	return false;
}

/**
 * R1: a head the guard knows nothing about may run the command sitting in its argument list
 * (`flock /tmp/l git stash`, `setsid git stash`, `chrt -f 1 git stash`, `taskset -c 0 git stash`, `script -qc 'git stash' /dev/null`).
 *
 * Instead of growing `TRANSPARENT_WRAPPERS` one program at a time (each new launcher on the system is a new bypass), every head
 * that is neither guarded nor passive is treated as a possible launcher: each word start of its arguments is re-tested as a
 * command, and an argument that looks like shell text (a quoted word with whitespace in it, `script -qc 'git stash'`) is parsed
 * recursively with the normal shell rules. The precise wrapper table above stays as a fast path for known programs.
 *
 * Out of scope (documented, not a boundary): L2, a command assembled inside a string at run time — `python -c …`,
 * `make`, `package.json` scripts, `ssh host '…'` fed by variables. No static word analysis can see those, so merge-time
 * invariants (a saved main-worktree snapshot and a stash-count check) are the real backstop.
 */
type LauncherDetect = (
	cmd: string,
	rest: string[],
	raw?: readonly ShellWord[],
	env?: Map<string, string>,
	cwd?: string,
	segment?: string,
	headExpanded?: boolean,
	ctx?: ShellVarContext,
) => boolean;

export function scanLauncherWordStarts(
	cmd: string,
	rest: string[],
	raw: readonly ShellWord[] | undefined,
	cwd: string | undefined,
	depth: number,
	detect: LauncherDetect,
	strictXargs = false,
	overlay?: GitAliasOverlay,
): boolean {
	return scanLauncherWordStartsAt(cmd, rest, raw, cwd, depth, detect, strictXargs, 0, overlay);
}

function scanLauncherWordStartsAt(
	cmd: string,
	rest: string[],
	raw: readonly ShellWord[] | undefined,
	cwd: string | undefined,
	depth: number,
	detect: LauncherDetect,
	strictXargs: boolean,
	hops: number,
	overlay?: GitAliasOverlay,
): boolean {
	// A quoted payload handed to a launcher as a shell command (`npx -c 'git stash'`) is text, not a command word.
	// Launchers inside that payload (`npx -c 'pnpm exec git stash'`) are resolved by the same word-start scan.
	const asShellCommand = (text: string): boolean =>
		depth < 4 &&
		inspectShellCommand(
			text,
			depth + 1,
			(c, r, e, w, rr, seg, he, innerCtx) =>
				detect(c, r, rr, e, w, seg, he, innerCtx) ||
				scanLauncherWordStartsAt(c, r, rr, w, depth + 1, detect, strictXargs, 0, innerCtx?.gitAliasOverlay ?? overlay),
			cwd,
			undefined,
			strictXargs,
			undefined,
			overlay,
		);
	const launcherPayload = launcherShellPayload(cmd, rest);
	if (launcherPayload !== undefined && asShellCommand(launcherPayload)) return true;
	// Everything after `--` (when `--` precedes any target binary) is the command line the launcher runs (`npm exec -- git stash`).
	// Quote tokens via `joinShellWords` instead of `.join(" ")` so quoted arguments to passive tools are never re-split as shell code.
	const trailing = launcherTrailingTokens(cmd, rest);
	if (trailing && trailing.length > 0) {
		if (detect(commandBasename(trailing[0]!), trailing.slice(1))) return true;
		const quotedTrailing = joinShellWords(trailing.map((text) => ({ text, expanded: false })));
		if (asShellCommand(quotedTrailing)) return true;
	}
	// A launcher forwards to another binary (`pnpm exec git stash`, `npx pnpm install`, `pnpm -- git stash`): the command
	// that really runs is the target, so it goes through the same detection instead of stopping at the manager head.
	if (hops < LAUNCHER_MAX_HOPS) {
		const launched = resolveLauncherTarget(cmd, rest, raw);
		if (launched === "unknown") {
			// `pnpm -- $CMD` / `pnpm exec $CMD` / `npx $CMD` launch an expansion-built target that may be any guarded
			// binary, so they fail closed. A lone expanded manager subcommand slot (`pnpm ${FLAGS}`) stays with the precise
			// matchers, which keep their own policy (`tokensInvokePkgInstall` fails closed; the stash guard allows it).
			const managerOpts = managerOptsOf(cmd);
			const managerBoolOpts = managerBoolOptsOf(cmd);
			if (managerOpts && PNPM_BINARIES.has(canonicalPackageBinary(cmd)) && managerSawEndOfOptions(rest, managerOpts, managerBoolOpts)) return true;
			const subIdx = managerOpts ? managerSubcommandIndex(rest, managerOpts, raw, managerBoolOpts) : -1;
			const expandedSubcommand = subIdx >= 0 && raw?.[subIdx]?.expanded === true;
			if (!expandedSubcommand || rest.slice(subIdx + 1).some((token) => token !== "")) return true;
		}
		if (launched && launched !== "unknown") {
			const targetCmd = commandBasename(launched.cmd);
			const targetRaw = raw?.slice(rest.length - launched.rest.length);
			if (detect(targetCmd, launched.rest, targetRaw)) return true;
			// Shell targets keep their `-c` / `-EncodedCommand` payload analysis (`pnpm exec bash -c 'git stash'`).
			if (SHELL_BINARIES.has(targetCmd)) {
				const words: ShellWord[] = [
					{ text: targetCmd, expanded: false },
					...(targetRaw ?? launched.rest.map((text) => ({ text, expanded: false }))),
				];
				if (asShellCommand(joinShellWords(words))) return true;
			}
			if (scanLauncherWordStartsAt(targetCmd, launched.rest, targetRaw, cwd, depth, detect, strictXargs, hops + 1, overlay)) {
				return true;
			}
		}
	}
	if (isKnownCommandHead(cmd)) return false;
	// `watch 'git stash'` folds the quoted command into the head itself, so the head can be a whole command line.
	if (/\s/.test(cmd) && asShellCommand(cmd)) return true;
	// Only explicit process/toolchain launchers (`flock`, `setsid`, `script`, `watch`, `uv run`, `poetry run`,
	// `bundle exec`, `docker exec`, etc.) forward arguments as commands. Non-launcher tools (`pytest`, `vitest`,
	// `cargo test`, `go test`, `gh`, `cmake`) are skipped in O(1) so quoted test names / PR bodies are never
	// misread as shell code and large file lists never incur O(N²) slicing.
	if (!isExplicitCommandLauncher(cmd, rest)) return false;
	const acceptsShellPayload = isShellPayloadLauncher(cmd, rest);
	for (let i = 0; i < rest.length; i++) {
		const word = rest[i]!;
		if (!word) continue;
		// GNU `parallel ... ::: <inputs...>` places data operands after `:::`; stop scanning command heads there.
		if (word === ":::" || word === "::::") break;
		if (/\s/.test(word)) {
			if (acceptsShellPayload && asShellCommand(word)) return true;
			continue;
		}
		if (word.startsWith("-")) continue;
		const innerHead = commandBasename(word);
		const innerRest = rest.slice(i + 1);
		const innerRaw = raw?.slice(i + 1);
		if (detect(innerHead, innerRest, innerRaw)) return true;
		// Exec-argv launchers wrapping a shell or secondary launcher (`uv run bash -c 'git stash'`,
		// `poetry run npx -c 'pnpm install'`, `docker exec c sh -c 'git stash'`): delegate to the inner command.
		if (SHELL_BINARIES.has(innerHead) || isExplicitCommandLauncher(innerHead, innerRest)) {
			if (SHELL_BINARIES.has(innerHead)) {
				const words: ShellWord[] = [
					{ text: innerHead, expanded: false },
					...(innerRaw ?? innerRest.map((text) => ({ text, expanded: false }))),
				];
				if (asShellCommand(joinShellWords(words))) return true;
			} else if (
				hops < LAUNCHER_MAX_HOPS &&
				scanLauncherWordStartsAt(innerHead, innerRest, innerRaw, cwd, depth, detect, strictXargs, hops + 1, overlay)
			) {
				return true;
			}
		}
	}
	return false;
}

/**
 * `npx -c "…"` / `--call "…"` hands a shell command to the launcher instead of naming a binary, so the payload runs through
 * a real shell (`npx -c 'git stash'` stashes). Return the payload text so the caller can inspect it as shell input.
 */
/**
 * Whether a manager's pre-subcommand option region contains an end-of-options `--` (`pnpm -- git stash`).
 * A `--` after the subcommand (`pnpm run test -- --watch`) separates script arguments instead and returns false.
 */
function managerSawEndOfOptions(
	rest: string[],
	optsWithValue: ReadonlySet<string>,
	boolOpts?: ReadonlySet<string>,
): boolean {
	return scanManagerSubcommand(rest, optsWithValue, undefined, boolOpts).sawEndOfOptions === true;
}

/** Options table of a package manager, used to find its subcommand (`npm exec …`). */
function managerOptsOf(cmd: string): ReadonlySet<string> | undefined {
	const bin = canonicalPackageBinary(cmd);
	if (PNPM_BINARIES.has(cmd) || PNPM_BINARIES.has(bin)) return PNPM_OPTS_WITH_VALUE;
	if (NPM_BINARIES.has(cmd) || NPM_BINARIES.has(bin)) return NPM_OPTS_WITH_VALUE;
	if (YARN_BINARIES.has(cmd) || YARN_BINARIES.has(bin)) return YARN_OPTS_WITH_VALUE;
	if (BUN_BINARIES.has(cmd) || BUN_BINARIES.has(bin)) return BUN_OPTS_WITH_VALUE;
	return undefined;
}

function managerBoolOptsOf(cmd: string): ReadonlySet<string> | undefined {
	const bin = canonicalPackageBinary(cmd);
	if (PNPM_BINARIES.has(cmd) || PNPM_BINARIES.has(bin)) return PNPM_BOOL_OPTS;
	if (NPM_BINARIES.has(cmd) || NPM_BINARIES.has(bin)) return NPM_BOOL_OPTS;
	if (YARN_BINARIES.has(cmd) || YARN_BINARIES.has(bin)) return YARN_BOOL_OPTS;
	if (BUN_BINARIES.has(cmd) || BUN_BINARIES.has(bin)) return BUN_BOOL_OPTS;
	return undefined;
}

function managerSubcommandIndex(
	rest: string[],
	optsWithValue: ReadonlySet<string>,
	raw?: readonly ShellWord[],
	boolOpts?: ReadonlySet<string>,
): number {
	const parsed = scanManagerSubcommand(rest, optsWithValue, raw, boolOpts);
	if (parsed.subIndex !== undefined) return parsed.subIndex;
	return firstPositionalIndex(rest, optsWithValue, raw);
}

/**
 * Arguments handed to a launching subcommand (`npm exec`/`dlx`/`x`), or undefined when the command is not launching anything.
 * (`yarn dlx` runs a package binary, `pnpm exec` runs a local one — both take the rest of the line as the target command.)
 */
function launchRestOf(cmd: string, rest: string[]): string[] | undefined {
	const managerOpts = managerOptsOf(cmd);
	if (!managerOpts) return undefined;
	const parsed = scanManagerSubcommand(rest, managerOpts, undefined, managerBoolOptsOf(cmd));
	const subIdx = parsed.subIndex ?? firstPositionalIndex(rest, managerOpts);
	if (subIdx < 0) return undefined;
	if (!LAUNCH_SUBCOMMANDS.has(rest[subIdx]!.toLowerCase())) return undefined;
	return rest.slice(subIdx + 1);
}

/** Words after `--` in a launcher: `npm exec -- git stash` runs exactly those words. */
function launcherTrailingTokens(cmd: string, rest: string[]): string[] | undefined {
	const launchRest = launchRestOf(cmd, rest);
	if (!launchRest) return undefined;
	// Only treat `--` as the launcher's own option terminator when no positional target binary has appeared yet:
	// in `pnpm exec vitest run -- -t "git stash"`, `--` belongs to `vitest`, not to `pnpm exec`.
	let separator = -1;
	for (let i = 0; i < launchRest.length; i++) {
		const token = launchRest[i]!;
		if (!token) continue;
		if (token === "--") {
			separator = i;
			break;
		}
		if (LAUNCHER_OPTS_WITH_VALUE.has(token)) {
			i += 1;
			continue;
		}
		if (token.startsWith("-") && token.length > 1) continue;
		return undefined;
	}
	if (separator < 0) return undefined;
	const tail = launchRest.slice(separator + 1).filter(Boolean);
	return tail.length > 0 ? tail : undefined;
}

function launcherShellPayload(cmd: string, rest: string[]): string | undefined {
	// `npx -c "…"` / `npx --call "…"` (also the attached `-c=…` / `--call=…` spellings).
	const candidates = NPX_LIKE_BINARIES.has(cmd) ? rest : launchRestOf(cmd, rest);
	return extractLauncherShellPayload(candidates);
}

/** Heads the precise path already analyses (git/managers/launchers), plus shells and passive text tools. */
function isKnownCommandHead(cmd: string): boolean {
	return (
		cmd === "git" ||
		cmd === "git.exe" ||
		PASSIVE_HEADS.has(cmd) ||
		isScriptAnalyzedHead(cmd) ||
		SHELL_BINARIES.has(cmd) ||
		PNPM_BINARIES.has(cmd) ||
		NPM_BINARIES.has(cmd) ||
		YARN_BINARIES.has(cmd) ||
		BUN_BINARIES.has(cmd) ||
		NPX_LIKE_BINARIES.has(cmd) ||
		BUNX_BINARIES.has(cmd) ||
		COREPACK_BINARIES.has(cmd)
	);
}

/**
 * `xargs` appends words from stdin or `-a/--arg-file` (e.g. `printf stash | xargs git` becomes `git stash`), so its
 * command line is only known statically up to the inner head. Unless the inner head is explicitly read-only, the hidden
 * words could turn it into a mutator/launcher/shell/git write: fail closed instead of allowlisting passive heads.
 */
const XARGS_READ_ONLY_HEADS = new Set([
	"echo", "printf", "cat", "head", "tail", "wc", "ls", "grep", "rg", "ag",
	"diff", "comm", "cmp", "stat", "du", "file", "basename", "dirname", "realpath",
	"readlink", "cut", "tr", "rev", "xxd", "od", "nl", "md5sum", "sha1sum", "sha256sum",
	"pwd", "tree", "which", "type", "jq",
]);

function xargsStdinUnknown(tokens: string[], strict = true): boolean {
	let idx = 0;
	let sawXargs = false;
	while (idx < tokens.length) {
		const tok = tokens[idx]!;
		if (!tok || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok) || tok === "!" || tok === "if" || tok === "then" || tok === "do") {
			idx++;
			continue;
		}
		const base = commandBasename(tok);
		if (base === "xargs") {
				sawXargs = true;
				break;
			}
		if (!TRANSPARENT_WRAPPERS.has(base)) return false;
		idx++;
		while (idx < tokens.length) {
			const opt = tokens[idx]!;
			if (opt === "--") {
				idx++;
				break;
			}
			if (!opt || opt.startsWith("-")) {
				idx += WRAPPER_OPTS_WITH_VALUE[base]?.has(opt) ? 2 : 1;
				continue;
			}
			break;
		}
	}
	if (!sawXargs) return false;
	// Walk xargs' own options: `-a FILE`/`--arg-file FILE` supplies the words instead of stdin.
	let inner = tokens.length;
	for (let i = idx + 1; i < tokens.length; i++) {
		const opt = tokens[i]!;
		if (opt === "--") {
			inner = i + 1;
			break;
		}
		if (opt === "-a" || opt === "--arg-file") {
			i++;
			continue;
		}
		if (opt.startsWith("--arg-file=")) continue;
		if (opt.startsWith("-") && opt.length > 1) {
			// Attached value forms (`-I{}`, `-n1`, `--replace={}`) carry their own value and must not swallow the next word.
			if (opt.startsWith("--") && opt.includes("=")) continue;
			if (opt.length > 2 && !opt.startsWith("--") && WRAPPER_OPTS_WITH_VALUE.xargs?.has(opt.slice(0, 2))) continue;
			i += WRAPPER_OPTS_WITH_VALUE.xargs?.has(opt) ? 1 : 0;
			continue;
		}
		inner = i;
		break;
	}
	if (inner >= tokens.length) {
		// A truly bare `xargs` (no options or command) defaults to `echo`; stdin words are only its arguments, never a command head.
		// Options without a visible command stay fail-closed because the option stream may be truncated by the tokenizer.
		return tokens.length > idx + 1;
	}
	const innerBase = commandBasename(tokens[inner]!, { stripExe: true });
	if (strict) {
		// Only explicitly read-only inner commands may consume hidden words; mutators, launchers, shells, and git fail closed.
		return !XARGS_READ_ONLY_HEADS.has(innerBase);
	}
	// Non-cross-worktree guards only need to fail closed for heads they actually guard (preserving their specific reasons).
	return isKnownCommandHead(innerBase) && !PASSIVE_HEADS.has(innerBase) && !isScriptAnalyzedHead(innerBase);
}

/** Literal values nopt/yarn/bun accept after a boolean or `--no-*` option (`npm --json false install`). */
const BOOLEAN_OPTION_LITERALS = new Set(["true", "false", "always", "never", "auto", "on", "off", "yes", "no"]);

function isBooleanOptionLiteral(token: string | undefined): boolean {
	return token !== undefined && BOOLEAN_OPTION_LITERALS.has(token.toLowerCase());
}

function scanManagerSubcommand(
	rest: string[],
	optsWithValue: ReadonlySet<string>,
	raw?: readonly ShellWord[],
	boolOpts?: ReadonlySet<string>,
): { sub?: string; subIndex?: number; flags: string[]; unknown?: boolean; sawEndOfOptions?: boolean } {
	const flags: string[] = [];
	let i = 0;
	let endOfOptions = false;
	while (i < rest.length) {
		const arg = rest[i]!;
		if (!arg) {
			// The subcommand slot holds a folded expansion: it may be `add`/`install`, so the caller has to fail closed.
			if (raw?.[i]?.expanded) return { flags, unknown: true, ...(endOfOptions ? { sawEndOfOptions: true } : {}) };
			i++;
			continue;
		}
		if (!endOfOptions && arg === "--") {
			// `--` ends option parsing but not the command line: the next word is still the subcommand slot
			// (`npm -- install`, `bun -- install` perform an install).
			flags.push(arg);
			endOfOptions = true;
			i += 1;
			continue;
		}
		if (endOfOptions || !arg.startsWith("-")) {
			return { sub: arg, subIndex: i, flags, ...(endOfOptions ? { sawEndOfOptions: true } : {}) };
		}
		flags.push(arg);
		if (optsWithValue.has(arg)) {
			i += 2;
			continue;
		}
		if (arg.startsWith("--")) {
			// `--opt=value` carries its own value and never swallows the subcommand slot.
			if (arg.includes("=")) {
				i += 1;
				continue;
			}
			// pnpm's `--config.<key>` only carries its value in `=` form; a bare `--config.foo` may take the next
			// token (`pnpm --config.foo install`), so the subcommand slot cannot be resolved statically: fail closed.
			if (arg.startsWith("--config.")) return { flags, unknown: true };
			// `--no-<flag>` negations and known boolean options take no separate value, except when the next token is
			// a literal boolean (`npm --no-audit false install`, `npm --json false install`), which the parser consumes.
			if (arg.startsWith("--no-") || boolOpts?.has(arg)) {
				i += isBooleanOptionLiteral(rest[i + 1]) ? 2 : 1;
				continue;
			}
			// An unknown long option may consume the next token as its value (`pnpm --network-concurrency 4 install`),
			// so the subcommand slot cannot be resolved statically: fail closed instead of reading the value as the subcommand.
			return { flags, unknown: true };
		}
		// Short option or short option cluster (`-j`, `-sj`, `-rF pkg`, `-rFfooF`): walk character by character so a
		// value-taking short flag in the middle of a cluster attaches the remainder instead of consuming the next token,
		// a trailing boolean flag consumes an explicit boolean literal (`npm -sj false install`), and an unknown short
		// flag fails closed when `boolOpts` is known (`bun -Z val install`).
		if (arg.length >= 2) {
			let step = 1;
			for (let k = 1; k < arg.length; k++) {
				const flag = `-${arg[k]!}`;
				if (optsWithValue.has(flag)) {
					if (k === arg.length - 1) step = 2;
					// Otherwise characters after `k` are the attached value for `flag`; stop scanning this cluster.
					break;
				}
				if (boolOpts) {
					if (!boolOpts.has(flag)) {
						return { flags, unknown: true };
					}
					if (k === arg.length - 1 && isBooleanOptionLiteral(rest[i + 1])) {
						step = 2;
					}
				}
			}
			i += step;
			continue;
		}
		i += 1;
	}
	return { flags, ...(endOfOptions ? { sawEndOfOptions: true } : {}) };
}

export function firstPositionalSubcommand(
	rest: string[],
	optsWithValue: ReadonlySet<string>,
	raw?: readonly ShellWord[],
	boolOpts?: ReadonlySet<string>,
): { sub?: string; flags: string[]; unknown?: boolean } {
	const parsed = scanManagerSubcommand(rest, optsWithValue, raw, boolOpts);
	return {
		...(parsed.sub !== undefined ? { sub: parsed.sub } : {}),
		flags: parsed.flags,
		...(parsed.unknown ? { unknown: true } : {}),
	};
}

/** Longest git alias chain and launcher chain we follow before giving up (a self-referencing alias must not spin). */
export const ALIAS_MAX_HOPS = 8;

export const LAUNCHER_MAX_HOPS = 6;

/**
 * Git builtin subcommands: builtins always win over `alias.<name>`, so when the alias table cannot be resolved a
 * builtin name is still safe while any other word may be a hidden stash alias. Keep the plumbing and applied commands
 * complete, otherwise an unknown config (an injected `GIT_CONFIG_*`, an unreadable global file) blocks ordinary work such
 * as `git merge-base` or `git ls-tree`.
 */
export const GIT_BUILTIN_SUBCOMMANDS = new Set([
	"add", "am", "annotate", "apply", "archive", "bisect", "blame", "branch", "bugreport", "bundle",
	"cat-file", "check-attr", "check-ignore", "check-ref-format", "checkout", "cherry", "cherry-pick", "citool", "clean", "clone",
	"column", "commit", "commit-tree", "config", "count-objects", "credential", "describe", "diff", "diff-files",
	"diff-index", "diff-tree", "difftool", "fast-export", "fast-import", "fetch", "filter-branch", "for-each-ref",
	"format-patch", "fsck", "gc", "gitk", "grep", "gui", "hash-object", "help", "hook", "http-backend", "index-pack",
	"init", "instaweb", "interpret-trailers", "log", "ls-files", "ls-remote", "ls-tree", "mailinfo", "mailsplit",
	"maintenance", "merge", "merge-base", "merge-file", "merge-tree", "mergetool", "mktag", "mktree", "mv", "notes",
	"pack-objects", "pack-redundant", "pack-refs", "patch-id", "prune", "prune-packed", "pull", "push", "range-diff",
	"read-tree", "rebase", "receive-pack", "reflog", "remote", "repack", "replace", "request-pull", "rerere", "reset",
	"restore", "revert", "rev-list", "rev-parse", "rm", "scalar", "send-pack", "shortlog", "show", "show-branch",
	"show-ref", "sparse-checkout", "stash", "status", "stripspace", "submodule", "switch", "symbolic-ref", "tag",
	"unpack-objects", "update-index", "update-ref", "update-server-info", "upload-pack", "var", "verify-commit",
	"verify-pack", "verify-tag", "version", "whatchanged", "worktree", "write-tree",
	// Compiled-in but rarely typed; they still resolve before an `alias.<name>` of the same spelling.
	"backfill", "check-mailmap", "checkout-index", "commit-graph", "credential-cache", "credential-store", "daemon",
	"diagnose", "diff-pairs", "fetch-pack", "fmt-merge-msg", "for-each-repo", "fsck-objects", "get-tar-commit-id",
	"http-fetch", "http-push", "imap-send", "init-db", "last-modified", "merge-index", "merge-octopus", "merge-one-file",
	"merge-ours", "merge-recursive", "merge-recursive-ours", "merge-recursive-theirs", "merge-resolve", "merge-subtree",
	"multi-pack-index", "name-rev", "pickaxe", "quiltimport", "refs", "remote-ext", "remote-fd", "remote-ftp", "remote-ftps",
	"remote-http", "remote-https", "replay", "repo", "shell", "show-index", "stage", "subtree", "unpack-file", "upload-archive",
]);

/** Index of the first positional argument, skipping options (and their values, plus an explicit `--` separator). */
export function firstPositionalIndex(rest: string[], optsWithValue: ReadonlySet<string>, raw?: readonly ShellWord[]): number {
	return findFirstPositionalIndex(rest, optsWithValue, {
		skipEmpty: true,
		isUnknownSlot: (index) => Boolean(raw?.[index]?.expanded),
	});
}

/**
 * Environment variables that redirect which repository/config `git` actually reads (or which binary `git` runs). The guard
 * cannot mirror those sources, so any non-builtin subcommand becomes a possible hidden alias.
 */
const GIT_SCOPE_ENV_KEYS = new Set([
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_NAMESPACE",
	"GIT_COMMON_DIR",
	"GIT_CONFIG_PARAMETERS",
	"PATH",
]);

/** Upper bound on injected `GIT_CONFIG_COUNT` entries a command may carry before the guard stops trusting the injection. */
const MAX_INJECTED_CONFIG_ENTRIES = 16;

/** A config value the guard can follow only when it is plain text: `$`, backticks and backslashes may expand or re-quote. */
export function isLiteralConfigValue(value: string): boolean {
	return !/[$`\\]/.test(value);
}

/**
 * Parse the shell-quoted `GIT_CONFIG_PARAMETERS` encoding (`'alias.e'='stash' ') into config pairs; `false` when the encoding
 * carries anything the guard cannot read (escaped quotes, unbalanced quoting), which makes every unseen alias possible.
 */
function collectConfigParameters(raw: string, values: Map<string, string>, unresolvedAliases: Set<string>): boolean {
	const pattern = /(?:'[^']*'|[^\s=]+)=(?:'[^']*'|[^\s]+)/g;
	let rest = raw;
	const unquote = (token: string) => (token.startsWith("'") && token.endsWith("'") ? token.slice(1, -1) : token);
	for (const match of raw.matchAll(pattern)) {
		const pair = match[0];
		rest = rest.replace(pair, "");
		const eq = pair.indexOf("=");
		const key = unquote(pair.slice(0, eq)).trim().toLowerCase();
		const value = unquote(pair.slice(eq + 1));
		if (key.startsWith("alias.") && !isLiteralConfigValue(value)) unresolvedAliases.add(key);
		else values.set(key, value);
	}
	return rest.replace(/\s+/g, "") === "";
}

/**
 * Merge the config pairs injected through the command prefix (`GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n`,
 * plus `GIT_CONFIG_PARAMETERS`). `configUnknown` reports a prefix git would resolve in ways the guard cannot mirror, so any
 * unseen alias stays possible.
 */
function collectInjectedConfig(
	env: Map<string, string> | undefined,
	values: Map<string, string>,
	unresolvedAliases: Set<string>,
): { configUnknown: boolean } {
	if (!env) return { configUnknown: false };
	let configUnknown = false;
	const count = env.get("GIT_CONFIG_COUNT")?.trim();
	if (count !== undefined) {
		if (!/^\d+$/.test(count)) configUnknown = true;
		else if (Number(count) > MAX_INJECTED_CONFIG_ENTRIES) configUnknown = true;
		else {
			for (let i = 0; i < Number(count); i++) {
				const key = env.get(`GIT_CONFIG_KEY_${i}`);
				const value = env.get(`GIT_CONFIG_VALUE_${i}`);
				if (key === undefined || value === undefined) {
					configUnknown = true;
					continue;
				}
				const normalized = key.trim().toLowerCase();
				if (normalized.startsWith("alias.") && !isLiteralConfigValue(value)) unresolvedAliases.add(normalized);
				else values.set(normalized, value);
			}
		}
	}
	const parameters = env.get("GIT_CONFIG_PARAMETERS");
	if (parameters !== undefined && !collectConfigParameters(parameters, values, unresolvedAliases)) configUnknown = true;
	// A redirected system/global config can define aliases the guard never reads: fail closed instead of guessing.
	if (env.has("GIT_CONFIG_GLOBAL") || env.has("GIT_CONFIG_SYSTEM")) configUnknown = true;
	// `GIT_DIR`/`GIT_WORK_TREE`/`GIT_CONFIG_PARAMETERS`/`PATH` move the repository, the config source or the binary itself.
	for (const key of GIT_SCOPE_ENV_KEYS) {
		if (env.has(key)) {
			configUnknown = true;
			break;
		}
	}
	return { configUnknown };
}

/** Alias/config context inherited across a `!`-alias recursion (git keeps the outer `-c` overrides for the inner command). */
export interface InheritedGitConfig {
	readonly values: ReadonlyMap<string, string>;
	readonly unresolvedAliases: ReadonlySet<string>;
	readonly configUnknown: boolean;
}

/** Mutable alias overlay for same-command-line `git config` writes (`values` wins over `unresolvedAliases` unless cleared). */
export interface GitAliasOverlay {
	values: Map<string, string>;
	unresolvedAliases: Set<string>;
	configUnknown: boolean;
}

export function newGitAliasOverlay(): GitAliasOverlay {
	return { values: new Map(), unresolvedAliases: new Set(), configUnknown: false };
}

/** Merge two alias overlays, with `extra` (later writes) overriding `base`. */
export function mergeGitAliasOverlays(base?: GitAliasOverlay, extra?: GitAliasOverlay): GitAliasOverlay | undefined {
	if (!base) return extra;
	if (!extra || extra === base) return base;
	const values = new Map(base.values);
	const unresolvedAliases = new Set(base.unresolvedAliases);
	for (const [key, value] of extra.values) {
		values.set(key, value);
		unresolvedAliases.delete(key);
	}
	for (const key of extra.unresolvedAliases) {
		values.delete(key);
		unresolvedAliases.add(key);
	}
	return {
		values,
		unresolvedAliases,
		configUnknown: base.configUnknown || extra.configUnknown,
	};
}

/** Collect the `-c key=value` / `--config-env key=ENV_VAR` overrides that precede the git subcommand. */
export function gitConfigOverrides(
	rest: string[],
	env?: Map<string, string>,
	raw?: readonly ShellWord[],
	inherited?: InheritedGitConfig,
): { values: Map<string, string>; unresolvedAliases: Set<string>; configUnknown: boolean } {
	const values = new Map<string, string>();
	const unresolvedAliases = new Set<string>();
	let configUnknown = false;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (!arg || arg === "--") break;
		if (!arg.startsWith("-") || arg === "-") break;
		const configEnv = arg === "--config-env" || arg.startsWith("--config-env=");
		const inline = configEnv ? /^--config-env=(.+)$/.exec(arg)?.[1] : undefined;
		// `git -calias.x=...` attaches the config pair to `-c` without a separate word.
		const attachedC = !configEnv && arg.startsWith("-c") && arg.length > 2 ? arg.slice(2) : undefined;
		const pair = arg === "-c" || arg === "--config-env" ? rest[i + 1] : (inline ?? attachedC);
		if (pair !== undefined && pair !== arg) {
			// A word the tokenizer had to fold (`git -c "alias.z=$(echo stash)" z`) is only a prefix in the text it returns.
			const pairIdx = inline === undefined && attachedC === undefined ? i + 1 : i;
			const marked = raw?.[i]?.expanded === true || (pair !== arg && raw?.[pairIdx]?.expanded === true);
			const eq = pair.indexOf("=");
			if (eq > 0) {
				const key = pair.slice(0, eq).trim().toLowerCase();
				const rawValue = pair.slice(eq + 1);
				// `--config-env` names an environment variable instead of carrying the value: resolve it when we can.
				const resolved = configEnv ? (env?.get(rawValue.trim()) ?? process.env[rawValue.trim()]) : rawValue;
				const isIncludePath = key === "include.path" || (key.startsWith("includeif.") && key.endsWith(".path"));
				// An empty value has no legitimate use for `alias.*`/`config.*`, and a value the shell may still expand is unknown.
				if (isIncludePath) {
					// Included config files can define or override aliases the guard does not read.
					configUnknown = true;
				} else if (
					key.startsWith("alias.") &&
					(resolved === undefined || marked || resolved.trim() === "" || !isLiteralConfigValue(resolved))
				) {
					unresolvedAliases.add(key);
				} else if ((key.startsWith("alias.") || key.startsWith("config.")) && (marked || resolved === undefined || resolved.trim() === "")) {
					configUnknown = true;
				} else if (marked) {
					configUnknown = true;
				} else {
					values.set(key, resolved ?? rawValue);
				}
			} else if (marked) {
				// `git -c "$KEY=v"`-style: the key itself came from an expansion the guard cannot read.
				configUnknown = true;
			}
		}
		if (arg === "-c" || arg === "--config-env") {
			i++;
			continue;
		}
		if (GIT_GLOBAL_OPTS_WITH_VALUE.has(arg)) i++;
	}
	const injected = collectInjectedConfig(env, values, unresolvedAliases);
	const own = { values, unresolvedAliases, configUnknown: injected.configUnknown || configUnknown };
	if (!inherited) return own;
	// The outer invocation's `-c` values stay in force inside a `!` alias, so an inner `git x` resolves `alias.x` from them
	// even though its own argument list never repeats the outer `-c`. The inner (later) override wins, as in git.
	return {
		values: new Map([...inherited.values, ...own.values]),
		unresolvedAliases: new Set([...inherited.unresolvedAliases, ...own.unresolvedAliases]),
		configUnknown: own.configUnknown || inherited.configUnknown,
	};
}

/** Strip a `#`/`;` comment that is not inside a double-quoted git config value. */
export function stripGitConfigComment(line: string): string {
	let quoted = false;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i]!;
		if (ch === "\\" && quoted) {
			i++;
			continue;
		}
		if (ch === '"') {
			quoted = !quoted;
			continue;
		}
		if (!quoted && (ch === "#" || ch === ";")) return line.slice(0, i);
	}
	return line;
}

/** Decode the value part of one git config entry (`"!git stash"` → `!git stash`). */
function decodeGitConfigValue(raw: string): string {
	const trimmed = raw.trim();
	const body = trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2 ? trimmed.slice(1, -1) : trimmed;
	return body.replace(/\\(\"|\\|n|t)/g, (_match, esc: string) => (esc === "n" ? "\n" : esc === "t" ? "\t" : esc));
}

/**
 * Merge the `alias.*` entries of one git config file (higher-precedence files are read later and overwrite).
 * Returns true when the file has an `include.path`/`includeIf.*.path` directive the alias reader does not follow.
 */
function collectGitAliases(text: string, into: Map<string, string>): boolean {
	let section = "";
	let pending = "";
	let hasInclude = false;
	for (const rawLine of text.split(/\r?\n/)) {
		const line = pending + rawLine;
		const continued = line.trimEnd().endsWith("\\") && !line.trimEnd().endsWith("\\\\");
		pending = continued ? line.trimEnd().slice(0, -1) : "";
		if (continued) continue;
		const trimmed = stripGitConfigComment(line).trim();
		if (!trimmed) continue;
		const header = /^[\s\t]*\[\s*([A-Za-z0-9.\-]+)/.exec(trimmed);
		if (header) {
			section = header[1]!.toLowerCase();
			if (section === "include" || section === "includeif") hasInclude = true;
			continue;
		}
		if (section !== "alias") continue;
		const eq = trimmed.indexOf("=");
		if (eq <= 0) continue;
		into.set(trimmed.slice(0, eq).trim().toLowerCase(), decodeGitConfigValue(trimmed.slice(eq + 1)));
	}
	return hasInclude;
}

/** Paths of the git config chain (system < global < local < worktree), lowest precedence first. */
function gitConfigPaths(cwd: string | undefined, env?: Map<string, string>): string[] {
	// Config discovery honours the environment the *command* runs with (prefix assignments), not just the guard's own.
	const get = (name: string) => env?.get(name) ?? process.env[name];
	const paths: string[] = [];
	if (!get("GIT_CONFIG_NOSYSTEM")) paths.push(get("GIT_CONFIG_SYSTEM") ?? "/etc/gitconfig");
	const global = get("GIT_CONFIG_GLOBAL");
	if (global) paths.push(global);
	else {
		const xdg = get("XDG_CONFIG_HOME") ? join(get("XDG_CONFIG_HOME")!, "git", "config") : undefined;
		if (xdg) paths.push(xdg);
		paths.push(join(homedir(), ".config", "git", "config"), join(homedir(), ".gitconfig"));
	}
	if (!cwd?.trim() || cwd === CWD_UNKNOWN) return paths;
	const root = findNearestGitRoot(cwd);
	if (!root) return paths;
	paths.push(join(root, ".git", "config"));
	try {
		// A linked worktree keeps a `.git` pointer file; the shared aliases live in the main repository's git dir.
		const pointer = readFileSync(join(root, ".git"), "utf8");
		const line = pointer.split(/\r?\n/).find((item) => item.trim().toLowerCase().startsWith("gitdir:"));
		if (line) {
			const raw = line.slice(line.indexOf(":") + 1).trim();
			const absGitDir = (isAbsolute(raw) ? raw : resolve(root, raw)).replace(/\\/g, "/").replace(/\/+$/, "");
			const mainGitDir = GIT_WORKTREE_GITDIR_RE.exec(absGitDir)?.[1];
			if (mainGitDir) paths.push(join(mainGitDir, ".git", "config"));
			paths.push(join(absGitDir, "config"));
		}
	} catch {
		// An unreadable `.git` pointer just drops the worktree-level config from the chain.
	}
	return paths;
}

/** The repository `-C <dir>` / `--git-dir <dir>` options point git at, plus any explicit git-dir config files. */
export function gitAliasScope(
	rest: string[],
	stop: number,
	cwd: string | undefined,
): { cwd: string | undefined; files: string[] } {
	let base = cwd;
	const files: string[] = [];
	const baseDir = () => (base === CWD_UNKNOWN ? undefined : (base ?? process.cwd()));
	for (let i = 0; i < stop; i++) {
		const arg = rest[i]!;
		const cd = arg === "-C" ? rest[(i += 1)] : arg.startsWith("-C") && arg.length > 2 ? arg.slice(2) : undefined;
		if (cd !== undefined && cd !== "") {
			base = base === CWD_UNKNOWN ? CWD_UNKNOWN : resolve(baseDir()!, cd);
			continue;
		}
		const gitDir =
			arg === "--git-dir" ? rest[(i += 1)] : arg.startsWith("--git-dir=") ? arg.slice("--git-dir=".length) : undefined;
		if (gitDir !== undefined && gitDir !== "") {
			const dir = baseDir();
			if (dir === undefined) continue;
			files.push(join(resolve(dir, gitDir), "config"));
		}
	}
	return { cwd: base, files };
}

/** Options of `git config` that consume the next word as their value (not positionals). */
const GIT_CONFIG_OPTS_WITH_VALUE = new Set(["--type", "--default", "--file", "-f", "--blob", "--comment", "--value"]);

/**
 * Record alias writes from one simple `git config` command into the same-command-line overlay, so later segments of the
 * same command line (`git config alias.q stash && git q`) resolve the alias as if the write had already landed. Unsets,
 * expansion-built values and unreadable keys are recorded fail-closed (unknown) rather than silently ignored.
 */
export function recordGitConfigAliasWrite(
	cmd: string,
	rest: string[],
	_env: Map<string, string> | undefined,
	raw: readonly ShellWord[] | undefined,
	overlay: GitAliasOverlay,
): void {
	if (cmd !== "git" && cmd !== "git.exe") return;
	const idx = firstPositionalIndex(rest, GIT_GLOBAL_OPTS_WITH_VALUE, raw);
	if (idx < 0) return;
	const sub = rest[idx]!;
	if (!sub || raw?.[idx]?.expanded === true || sub !== "config") return;
	const positionals: Array<{ text: string; index: number }> = [];
	let unset = false;
	let structuralWrite = false;
	for (let i = idx + 1; i < rest.length; i++) {
		const arg = rest[i]!;
		if (!arg && raw?.[i]?.expanded !== true) continue;
		if (arg === "--") {
			for (let j = i + 1; j < rest.length; j++) {
				const text = rest[j]!;
				if (text || raw?.[j]?.expanded === true) positionals.push({ text, index: j });
			}
			break;
		}
		if (arg.startsWith("-") && arg !== "-") {
			if (
				arg === "--get" ||
				arg === "--get-all" ||
				arg === "--get-regexp" ||
				arg === "--get-urlmatch" ||
				arg === "--list" ||
				arg === "-l"
			) {
				return;
			}
			if (arg === "--unset" || arg === "--unset-all") unset = true;
			else if (arg === "--edit" || arg === "-e" || arg === "--rename-section" || arg === "--remove-section") structuralWrite = true;
			if (GIT_CONFIG_OPTS_WITH_VALUE.has(arg)) i++;
			continue;
		}
		positionals.push({ text: arg, index: i });
	}
	if (structuralWrite) {
		overlay.configUnknown = true;
		return;
	}
	// Git 2.46+ subcommand form (`git config set alias.q stash` / `git config unset alias.q`).
	let pos = positionals;
	const verb = pos[0]?.text;
	if (verb === "set" || verb === "unset" || verb === "get" || verb === "list") {
		if (verb === "get" || verb === "list") return;
		if (verb === "unset") unset = true;
		pos = pos.slice(1);
	}
	const keyTok = pos[0];
	if (!keyTok) return;
	const keyRaw = keyTok.text.trim().toLowerCase();
	if (raw?.[keyTok.index]?.expanded === true || /[$`\\]/.test(keyRaw)) {
		overlay.configUnknown = true;
		return;
	}
	if (!keyRaw.startsWith("alias.")) {
		if (keyRaw === "include.path" || (keyRaw.startsWith("includeif.") && keyRaw.endsWith(".path"))) {
			overlay.configUnknown = true;
		}
		return;
	}
	const aliasName = keyRaw.slice("alias.".length);
	if (!aliasName) {
		overlay.configUnknown = true;
		return;
	}
	if (unset) {
		overlay.values.delete(keyRaw);
		overlay.unresolvedAliases.add(keyRaw);
		return;
	}
	const valueTok = pos[1];
	if (!valueTok) return;
	const value = valueTok.text;
	if (raw?.[valueTok.index]?.expanded === true || !isLiteralConfigValue(value)) {
		overlay.values.delete(keyRaw);
		overlay.unresolvedAliases.add(keyRaw);
	} else {
		overlay.values.set(keyRaw, value);
		overlay.unresolvedAliases.delete(keyRaw);
	}
}

/** Resolve `alias.<name>` from the `-c` overrides first, then from the git config chain (system/global/local/worktree). */
export function gitAliasLookup(
	name: string,
	scope: { cwd: string | undefined; files: string[] },
	overrides: { values: Map<string, string>; unresolvedAliases: Set<string>; configUnknown: boolean },
	env?: Map<string, string>,
	overlay?: InheritedGitConfig,
): { value: string } | { unknown: true } | undefined {
	const key = `alias.${name.toLowerCase()}`;
	const override = overrides.values.get(key);
	if (override !== undefined) return { value: override };
	// An alias supplied through `--config-env` with an unset variable cannot be resolved statically: treat it as a possible stash alias.
	if (overrides.unresolvedAliases.has(key)) return { unknown: true };
	if (overlay) {
		const written = overlay.values.get(key);
		if (written !== undefined) return { value: written };
		if (overlay.unresolvedAliases.has(key)) return { unknown: true };
	}
	const aliases = new Map<string, string>();
	let hasInclude = false;
	for (const path of [...gitConfigPaths(scope.cwd, env), ...scope.files]) {
		try {
			if (collectGitAliases(readFileSync(path, "utf8"), aliases)) hasInclude = true;
		} catch {
			// Missing or unreadable config files simply contribute no aliases.
		}
	}
	// An include directive can define or override any alias from a file the guard does not read: fail closed.
	if (hasInclude) return { unknown: true };
	const configured = aliases.get(name.toLowerCase());
	if (configured !== undefined) return { value: configured };
	// A `cd` target or config source the guard cannot mirror may still define this alias: fail closed instead of guessing.
	return overrides.configUnknown || overlay?.configUnknown || scope.cwd === CWD_UNKNOWN ? { unknown: true } : undefined;
}

/** Script binaries whose script can execute another shell command (`sed 'e git stash' f`, `printf … | sed e`). */
export const SED_SCRIPT_BINARIES = new Set(["sed", "gsed", "ed", "ex", "red"]);

export function isScriptAnalyzedHead(cmd: string): boolean {
	return SED_SCRIPT_BINARIES.has(cmd) || AWK_COMMAND_NAMES.has(cmd);
}

/** Canonical binary name: path prefix, version suffix (`pnpm@9`) and script extension (`.cjs`) removed. */
export function canonicalPackageBinary(token: string): string {
	return commandBasename(token)
		.replace(/@[^/]*$/, "")
		.replace(/\.(?:exe|cmd|cjs|mjs|js|bat|ps1)$/i, "");
}

/** Resolve a launcher (`npx`, `pnpx`, `bunx`, `corepack`, `<manager> dlx/exec`) to the binary it actually runs. */
export function resolveLauncherTarget(
	cmd: string,
	rest: string[],
	raw?: readonly ShellWord[],
): { cmd: string; rest: string[] } | "unknown" | undefined {
	if (NPX_LIKE_BINARIES.has(cmd) || BUNX_BINARIES.has(cmd)) {
		const idx = firstPositionalIndex(rest, LAUNCHER_OPTS_WITH_VALUE, raw);
		if (idx < 0) return undefined;
		// `npx $(echo pnpm) install`: the launched binary is only known at run time, so it may well be a package manager.
		if (raw?.[idx]?.expanded) return "unknown";
		return { cmd: canonicalPackageBinary(rest[idx]!), rest: rest.slice(idx + 1) };
	}
	if (COREPACK_BINARIES.has(cmd)) {
		const idx = firstPositionalIndex(rest, COREPACK_OPTS_WITH_VALUE, raw);
		if (idx < 0) return undefined;
		if (raw?.[idx]?.expanded) return "unknown";
		const name = canonicalPackageBinary(rest[idx]!);
		// `corepack enable` / `corepack use pnpm@9` only manage shims; only `corepack pnpm …` forwards to a manager.
		return PACKAGE_MANAGER_NAMES.has(name) ? { cmd: name, rest: rest.slice(idx + 1) } : undefined;
	}
	const manager = canonicalPackageBinary(cmd);
	const opts = managerOptsOf(cmd);
	const boolOpts = managerBoolOptsOf(cmd);
	if (!opts) return undefined;
	const parsed = scanManagerSubcommand(rest, opts, raw, boolOpts);
	const subIdx = parsed.subIndex ?? firstPositionalIndex(rest, opts, raw);
	if (subIdx < 0) return parsed.unknown ? "unknown" : undefined;
	if (raw?.[subIdx]?.expanded) return "unknown";
	const sub = rest[subIdx]!.toLowerCase();
	// `pnpm -- <cmd>` ends option parsing and execs the following binary (`pnpm -- git stash` runs `git stash`); it wins
	// over any manager subcommand spelling because pnpm runs the post-`--` word through `exec` as-is.
	if (PNPM_BINARIES.has(manager) && (parsed.sawEndOfOptions === true || managerSawEndOfOptions(rest, opts, boolOpts))) {
		return { cmd: canonicalPackageBinary(rest[subIdx]!), rest: rest.slice(subIdx + 1) };
	}
	// `npm x` is the documented alias of `npm exec`; pnpm/yarn/bun only carry dlx/exec.
	if (!LAUNCH_SUBCOMMANDS.has(sub) || (sub === "x" && manager !== "npm" && manager !== "bun" && manager !== "pnpm")) return undefined;
	const launchRest = rest.slice(subIdx + 1);
	const launchRaw = raw?.slice(subIdx + 1);
	const idx = firstPositionalIndex(launchRest, LAUNCHER_OPTS_WITH_VALUE, launchRaw);
	if (idx < 0) return undefined;
	if (launchRaw?.[idx]?.expanded) return "unknown";
	return { cmd: canonicalPackageBinary(launchRest[idx]!), rest: launchRest.slice(idx + 1) };
}

const CROSS_WT_GIT_READONLY_SUBCOMMANDS = new Set([
	"status", "log", "show", "diff", "diff-tree", "diff-files", "diff-index",
	"rev-parse", "rev-list", "merge-base", "describe", "ls-files", "ls-tree",
	"cat-file", "blame", "grep", "shortlog", "cherry", "for-each-ref",
	"name-rev", "show-ref", "check-ignore", "count-objects", "var",
	"version", "help", "range-diff", "whatchanged",
]);

const CROSS_WT_GIT_BRANCH_MUTATE_RE = /^-(?:[dDmMcCf]|-[a-z-]*?(?:delete|move|copy|force|set-upstream|unset-upstream|edit-description))/;

const CROSS_WT_GIT_BRANCH_READ_RE = /^-(?:[larv]|vv|-list|-all|-remotes|-verbose|-show-current|-contains|-no-contains|-merged|-no-merged|-format|-sort)/;

const CROSS_WT_GIT_TAG_MUTATE_RE = /^-(?:[dasfmF]|-delete|-annotate|-sign|-force|-message|-file)/;

const CROSS_WT_GIT_TAG_READ_RE = /^-(?:l|-list|-contains|-no-contains|-merged|-no-merged|-points-at|-sort|-format|n)/;

const CROSS_WT_GIT_CONFIG_READ_SET = new Set(["--get", "--get-all", "--get-regexp", "--get-urlmatch", "--list", "-l"]);

const CROSS_WT_GIT_CONFIG_MUTATE_RE = /^--(?:add|unset|unset-all|replace-all|rename-section|remove-section|edit|fixed-value)(?:=|$)/;

export interface DirOptionMatch {
	matched: boolean;
	value?: string;
	takesNext?: boolean;
	skipsNext?: boolean;
}

export function matchLongOptionPrefixName(name: string, canonical: string, minPrefixLength: number): boolean {
	// GNU getopt accepts unambiguous prefixes; minPrefixLength excludes ambiguous ones (`--d` for patch).
	return name.length >= minPrefixLength && canonical.startsWith(name);
}

export function matchLongOptionPrefix(arg: string, canonical: string, minPrefixLength: number): DirOptionMatch {
	if (!arg.startsWith("--")) return { matched: false };
	const eq = arg.indexOf("=");
	const name = eq >= 0 ? arg.slice(0, eq) : arg;
	if (!matchLongOptionPrefixName(name, canonical, minPrefixLength)) return { matched: false };
	return eq >= 0 ? { matched: true, value: arg.slice(eq + 1) } : { matched: true, takesNext: true };
}

export function gitSubcommandHasCommandExecutionOption(sub: string, args: string[]): boolean {
	const lower = sub.toLowerCase();
	let endOpts = false;
	for (const arg of args) {
		if (!arg) continue;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (endOpts) break;
		if (lower === "grep") {
			if (arg.startsWith("--")) {
				const eq = arg.indexOf("=");
				const name = eq >= 0 ? arg.slice(0, eq) : arg;
				if (matchLongOptionPrefixName(name, "--open-files-in-pager", 4)) return true;
			} else if (arg.startsWith("-") && arg !== "-" && /^-[A-Za-z]*O/.test(arg)) {
				return true;
			}
			continue;
		}
		if (lower === "log" || lower === "show" || lower === "diff") {
			if (!arg.startsWith("--")) continue;
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (
				matchLongOptionPrefixName(name, "--ext-diff", 5) ||
				matchLongOptionPrefixName(name, "--textconv", 7)
			) {
				return true;
			}
		}
	}
	return false;
}

export function isReadOnlyGitAction(sub: string | undefined, args: string[]): boolean {
	if (!sub) return true;
	const lower = sub.toLowerCase();
	if (gitSubcommandHasCommandExecutionOption(lower, args)) return false;
	if (CROSS_WT_GIT_READONLY_SUBCOMMANDS.has(lower)) return true;
	if (lower === "worktree") {
		const action = args.find((a) => a && !a.startsWith("-"));
		return action === "list";
	}
	if (lower === "reflog") {
		const action = args.find((a) => a && !a.startsWith("-"));
		return !action || action === "show";
	}
	if (lower === "remote") {
		const action = args.find((a) => a && !a.startsWith("-"));
		return !action || action === "show" || action === "get-url";
	}
	if (lower === "symbolic-ref") {
		let positionals = 0;
		for (const arg of args) {
			if (arg === "-d" || arg === "--delete") return false;
			if (!arg.startsWith("-")) positionals += 1;
		}
		return positionals <= 1;
	}
	if (lower === "branch") {
		let hasReadFlag = false;
		let positionals = 0;
		for (const arg of args) {
			if (arg === "--") break;
			if (arg.startsWith("-")) {
				if (CROSS_WT_GIT_BRANCH_MUTATE_RE.test(arg)) return false;
				if (CROSS_WT_GIT_BRANCH_READ_RE.test(arg)) hasReadFlag = true;
			} else {
				positionals += 1;
			}
		}
		return positionals === 0 || hasReadFlag;
	}
	if (lower === "tag") {
		let hasReadFlag = false;
		let positionals = 0;
		for (const arg of args) {
			if (arg === "--") break;
			if (arg.startsWith("-")) {
				if (CROSS_WT_GIT_TAG_MUTATE_RE.test(arg)) return false;
				if (CROSS_WT_GIT_TAG_READ_RE.test(arg)) hasReadFlag = true;
			} else {
				positionals += 1;
			}
		}
		return positionals === 0 || hasReadFlag;
	}
	if (lower === "config") {
		let hasReadAction = false;
		for (const arg of args) {
			if (arg === "--") break;
			if (CROSS_WT_GIT_CONFIG_MUTATE_RE.test(arg)) return false;
			if (CROSS_WT_GIT_CONFIG_READ_SET.has(arg)) hasReadAction = true;
		}
		return hasReadAction;
	}
	return false;
}

/** True when `&` belongs to a `>&` redirection (e.g. `>&2` / `>& file`), not a command separator. */
function isUnescapedAmpersandAfterGreaterThan(text: string, index: number): boolean {
	if (index <= 0 || text[index - 1] !== ">") return false;
	let backslashes = 0;
	for (let i = index - 2; i >= 0 && text[i] === "\\"; i--) backslashes += 1;
	return backslashes % 2 === 0;
}

export interface ResolvedOptionTarget {
	unresolved: boolean;
	value?: string;
}

function printfVarNameLooksDangerous(
	rawWord: ShellWord | undefined,
	fallback: string,
	ctx: ShellVarContext | undefined,
): boolean {
	if (rawWord?.expanded || (rawWord?.expansions?.length ?? 0) > 0) return true;
	const resolved = resolveWordText(rawWord, fallback, ctx);
	if (resolved === undefined) return true;
	for (const candidate of [fallback, rawWord?.text ?? "", resolved]) {
		if (!candidate) continue;
		if (candidate.includes(UNRESOLVED_PATH)) return true;
		if (candidate.includes("[") || candidate.includes("$") || candidate.includes("`")) return true;
		if (candidate.startsWith("GIT_")) return true;
	}
	return false;
}

/** `printf -v 'a[$(...)]'` evaluates variable-name subscripts as arithmetic; refuse `-v` with risky names. */
export function printfAssignsDangerousVar(
	rest: readonly string[],
	raw?: readonly ShellWord[],
	ctx?: ShellVarContext,
): boolean {
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (arg === "--") break;
		if (!arg.startsWith("-") || arg === "-" || arg.startsWith("--")) continue;
		const vIndex = arg.indexOf("v", 1);
		if (vIndex < 0) continue;
		if (raw?.[i]?.expanded || (raw?.[i]?.expansions?.length ?? 0) > 0) return true;
		const attached = arg.slice(vIndex + 1);
		if (attached.length > 0) {
			if (printfVarNameLooksDangerous(raw?.[i], attached, ctx)) return true;
			continue;
		}
		const next = rest[i + 1];
		if (next !== undefined) {
			if (printfVarNameLooksDangerous(raw?.[i + 1], next, ctx)) return true;
			i += 1;
		}
	}
	return false;
}

const ARRAY_SUBSCRIPT_BUILTINS = new Set([
	"let", "[[", "test", "read", "unset", "declare", "typeset", "local", "readonly", "export",
]);

function arraySubscriptArgLooksDangerous(
	rawWord: ShellWord | undefined,
	fallback: string,
	ctx: ShellVarContext | undefined,
): boolean {
	const resolved = resolveWordText(rawWord, fallback, ctx);
	const dynamic = Boolean(rawWord?.expanded || (rawWord?.expansions?.length ?? 0) > 0 || resolved === undefined);
	for (const candidate of [fallback, rawWord?.text ?? "", resolved]) {
		if (!candidate || !candidate.includes("[")) continue;
		if (dynamic || candidate.includes("$") || candidate.includes("`") || candidate.includes(UNRESOLVED_PATH)) return true;
	}
	return false;
}

/** Bash array-subscript arithmetic can execute single-quoted command substitutions (`let 'a[$(id)]'`); fail closed. */
export function builtinUsesDangerousArraySubscript(
	cmd: string,
	rest: readonly string[],
	raw?: readonly ShellWord[],
	ctx?: ShellVarContext,
): boolean {
	if (cmd === "printf") return printfAssignsDangerousVar(rest, raw, ctx);
	if (!ARRAY_SUBSCRIPT_BUILTINS.has(cmd)) return false;
	for (let i = 0; i < rest.length; i++) {
		if (arraySubscriptArgLooksDangerous(raw?.[i], rest[i] ?? "", ctx)) return true;
	}
	return false;
}
