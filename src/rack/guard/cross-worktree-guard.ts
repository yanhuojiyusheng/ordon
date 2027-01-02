import { statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { commandBasename } from "../../workflow/shell-lex.ts";
import type { ShellProgram } from "../../workflow/shell-program.ts";
import { canonicalExistingPath, normalizePathSlashes, resolveWorktreeMainRoot } from "./path-policy.ts";
import {
	BUN_BINARIES,
	CWD_UNKNOWN,
	type DirOptionMatch,
	GIT_GLOBAL_OPTS_WITH_VALUE,
	type InheritedGitConfig,
	NPM_BINARIES,
	PNPM_BINARIES,
	type ResolvedOptionTarget,
	type ShellVarContext,
	type ShellWord,
	UNRESOLVED_PATH,
	YARN_BINARIES,
	builtinUsesDangerousArraySubscript,
	firstPositionalIndex,
	inspectShellCommand,
	matchLongOptionPrefix,
	matchLongOptionPrefixName,
	mergePrefixEnv,
	printfAssignsDangerousVar,
	resolveExpansionValue,
	resolveWordText,
	scanLauncherWordStarts,
	tokenizeSegment,
} from "./shell-scan.ts";
import {
	AWK_COMMANDS,
	parseAwkArgs,
	parseSedPerlArgs,
	parseSedScript,
} from "./script-parse.ts";
import {
	hasUnresolvedOptionWord,
	isForeignRepoPath,
	resolveOptionTarget,
} from "./cross-worktree-common.ts";
import {
	gitExecutableConfigMutatesForeign,
	isReadOnlyGitCommandForUnknownCwd,
	tokensMutateForeignGit,
} from "./cross-worktree-git.ts";
import { devToolMutatesForeignPath } from "./cross-worktree-devtools.ts";
import {
	FIND_WRITE_ACTIONS,
	GPG_IMPLICIT_OUTPUT_LONG_FLAGS,
	GPG_IMPLICIT_OUTPUT_SHORT_FLAGS,
	GPG_OPTION_SPEC,
	ICONV_OPTION_SPEC,
	OPENSSL_WRITE_FILE_OPTIONS,
	SHUF_OPTION_SPEC,
	TREE_OPTION_SPEC,
	UNIQ_OPTION_SPEC,
	XXD_OPTION_SPEC,
	YQ_OPTION_SPEC,
	awkProgramMutatesForeignPath,
	curlOutputTargets,
	findMutatesForeignPath,
	hasFdExecOption,
	hasRgCommandExecutionOption,
	isScpRemotePath,
	lessMoreUsesUnsafePlusArgument,
	parseCommandArgs,
	parseCpioArgs,
	parseLessMoreLogTargets,
	parseSortDangerTargets,
	parseSortOutputTargets,
	parseTarArgs,
	parseUnzipArgs,
	parseZipArchiveTarget,
	parseZipUnzipCommands,
	scpDestinationPath,
	secondPositionalOutputTarget,
	simpleOutputOptionTargets,
	wgetOutputTargets,
} from "./cross-worktree-cli-parsers.ts";

const CROSS_WT_FOREIGN_CWD_SAFE_HEADS = new Set([
	"cat", "head", "tail", "wc", "rg", "grep", "ag", "fd", "diff", "comm", "cmp",
	"ls", "stat", "du", "df", "sort", "jq", "pwd", "file", "which", "type",
	"cut", "tr", "rev", "xxd", "od", "nl", "basename", "dirname", "realpath",
	"readlink", "column", "date", "echo", "printf", "test", "[", "true", "false",
	"more", "less", "md5sum", "sha1sum", "sha256sum",
]);

const CROSS_WT_INPLACE_MUTATORS = new Set([
	"rm", "rmdir", "touch", "mkdir", "chmod", "chown", "chgrp", "truncate", "shred", "tee",
	"unlink", "mkfifo", "mknod", "fallocate", "setfacl", "chattr", "split",
]);

const CROSS_WT_COPY_MUTATORS = new Set(["cp", "install", "rsync", "ln"]);

function copyCreatesCrossWorktreeLink(arg: string): boolean {
	if (!arg.startsWith("-") || arg === "-") return false;
	if (arg.startsWith("--")) {
		const eq = arg.indexOf("=");
		const name = eq >= 0 ? arg.slice(0, eq) : arg;
		return (
			matchLongOptionPrefixName(name, "--link", 4) ||
			matchLongOptionPrefixName(name, "--symbolic-link", 6)
		);
	}
	for (let i = 1; i < arg.length; i++) {
		const ch = arg[i]!;
		if (ch === "l" || ch === "s") return true;
		if (SHORT_OPTIONS_WITH_ARG.copy.has(ch)) break;
	}
	return false;
}

function isCopyTargetDirectoryOption(arg: string): boolean {
	if (arg.startsWith("--")) {
		const eq = arg.indexOf("=");
		const name = eq >= 0 ? arg.slice(0, eq) : arg;
		return matchLongOptionPrefixName(name, "--target-directory", 3);
	}
	if (!arg.startsWith("-") || arg === "-") return false;
	for (let i = 1; i < arg.length; i++) {
		const ch = arg[i]!;
		if (ch === "t") return true;
		if (SHORT_OPTIONS_WITH_ARG.copy.has(ch)) return false;
	}
	return false;
}

/** Inline value of a `cp`/`ln`/`install` target-directory option (`--target-directory=DIR`, `-tDIR`), if written inline. */
function copyTargetDirectoryInlineValue(arg: string): string | undefined {
	if (arg.startsWith("--")) {
		const eq = arg.indexOf("=");
		return eq >= 0 ? arg.slice(eq + 1) : undefined;
	}
	if (!arg.startsWith("-") || arg === "-") return undefined;
	for (let i = 1; i < arg.length; i++) {
		const ch = arg[i]!;
		if (ch === "t") return arg.slice(i + 1) || undefined;
		if (SHORT_OPTIONS_WITH_ARG.copy.has(ch)) return undefined;
	}
	return undefined;
}

/** Whether an `ln` argument list asks for a *symbolic* link (`-s` in any cluster, `--symbolic`). */
function lnCreatesSymbolicLink(args: readonly string[]): boolean {
	for (const arg of args) {
		if (arg === "--") break;
		if (!arg.startsWith("-") || arg === "-") continue;
		if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (matchLongOptionPrefixName(name, "--symbolic", 5)) return true;
			continue;
		}
		for (let i = 1; i < arg.length; i++) {
			const ch = arg[i]!;
			if (ch === "s") return true;
			// `-t DIR` / `-S SUFFIX` take a value: the rest of the cluster is not flags.
			if (ch === "t" || ch === "S") break;
		}
	}
	return false;
}

/** Whether `ln` requests GNU `--relative` / `-r` (targets are resolved relative to cwd, not the link directory). */
function lnUsesRelative(args: readonly string[]): boolean {
	for (const arg of args) {
		if (arg === "--") break;
		if (!arg.startsWith("-") || arg === "-") continue;
		if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (matchLongOptionPrefixName(name, "--relative", 4)) return true;
			continue;
		}
		for (let i = 1; i < arg.length; i++) {
			const ch = arg[i]!;
			if (ch === "r") return true;
			if (ch === "t" || ch === "S") break;
		}
	}
	return false;
}

/** Whether `ln` disables placing links inside an existing destination directory (`-T` / `--no-target-directory` / `-n` / `--no-dereference`). */
function lnDisablesDirDest(args: readonly string[]): boolean {
	for (const arg of args) {
		if (arg === "--") break;
		if (!arg.startsWith("-") || arg === "-") continue;
		if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (matchLongOptionPrefixName(name, "--no-target-directory", 6) || matchLongOptionPrefixName(name, "--no-dereference", 6)) {
				return true;
			}
			continue;
		}
		for (let i = 1; i < arg.length; i++) {
			const ch = arg[i]!;
			if (ch === "T" || ch === "n") return true;
			if (ch === "t" || ch === "S") break;
		}
	}
	return false;
}

const CROSS_WT_COMPRESSION_COMMANDS = new Set([
	"gzip", "gunzip", "bzip2", "bunzip2", "xz", "unxz", "zstd", "unzstd", "compress", "uncompress", "lz4", "unlz4",
	"lzma", "unlzma", "pigz", "pbzip2", "brotli", "lzop", "7z", "7za", "7zr", "rar", "unrar", "lzip", "lrzip", "zopfli", "plzip",
]);

const COMPRESSOR_READONLY_SHORT: Record<string, ReadonlySet<string>> = {
	gzip: new Set(["c", "t", "l"]),
	gunzip: new Set(["c", "t", "l"]),
	bzip2: new Set(["c", "t"]),
	bunzip2: new Set(["c", "t"]),
	xz: new Set(["c", "t", "l"]),
	unxz: new Set(["c", "t", "l"]),
	zstd: new Set(["c", "t", "l"]),
	unzstd: new Set(["c", "t", "l"]),
	compress: new Set(["c"]),
	uncompress: new Set(["c"]),
	lz4: new Set(["c", "t"]),
	unlz4: new Set(["c", "t"]),
	lzma: new Set(["c", "t", "l"]),
	unlzma: new Set(["c", "t", "l"]),
	pigz: new Set(["c", "t", "l"]),
	pbzip2: new Set(["c", "t"]),
	brotli: new Set(["c", "t"]),
	lzop: new Set(["c", "t", "l"]),
	lzip: new Set(["c", "t", "l"]),
	lrzip: new Set(["c", "i"]),
	zopfli: new Set(["c"]),
	plzip: new Set(["c", "t", "l"]),
	"7z": new Set(),
	"7za": new Set(),
	"7zr": new Set(),
	rar: new Set(),
	unrar: new Set(),
};

const COMPRESSOR_ARCHIVE_READONLY_COMMANDS: Record<string, ReadonlySet<string>> = {
	"7z": new Set(["l", "t", "i", "h"]),
	"7za": new Set(["l", "t", "i", "h"]),
	"7zr": new Set(["l", "t", "i", "h"]),
	rar: new Set(["l", "t", "lt", "v", "vt"]),
	unrar: new Set(["l", "t", "lt", "v", "vt", "p"]),
};

const COMPRESSOR_READONLY_LONG = new Set(["--stdout", "--to-stdout", "--test", "--list", "--help", "--version", "--long-help"]);

const COMPRESSOR_HELP_SHORT = new Set(["h", "H", "V"]);

const COMPRESSOR_SHORT_OPTS_WITH_VALUE = new Set(["S", "T", "M", "F", "C", "o", "D", "B", "b"]);

const COMPRESSOR_LONG_OPTS_WITH_VALUE = new Set([
	"--suffix", "--threads", "--memlimit", "--memlimit-compress", "--memlimit-decompress",
	"--memlimit-mt-decompress", "--format", "--check", "--block-size", "--output", "--jobsize", "--overlap",
]);

function compressorIsReadOnly(cmd: string, rest: string[]): boolean {
	const readOnlyShort = COMPRESSOR_READONLY_SHORT[cmd] ?? new Set(["c"]);
	const archiveReadOnly = COMPRESSOR_ARCHIVE_READONLY_COMMANDS[cmd];
	if (archiveReadOnly) {
		const archiveCommand = rest.find((arg) => arg !== "" && !arg.startsWith("-"));
		if (archiveCommand !== undefined && archiveReadOnly.has(archiveCommand)) return true;
	}
	let endOpts = false;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (!arg) continue;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (endOpts || !arg.startsWith("-") || arg === "-") continue;
		if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (COMPRESSOR_READONLY_LONG.has(name)) return true;
			if (eq < 0 && COMPRESSOR_LONG_OPTS_WITH_VALUE.has(name)) i += 1;
			continue;
		}
		for (let j = 1; j < arg.length; j++) {
			const ch = arg[j]!;
			if (COMPRESSOR_HELP_SHORT.has(ch) || readOnlyShort.has(ch)) return true;
			if (COMPRESSOR_SHORT_OPTS_WITH_VALUE.has(ch)) {
				if (j === arg.length - 1) i += 1;
				break;
			}
		}
	}
	return false;
}

const SHORT_OPTIONS_WITH_ARG: Record<"copy" | "patch", ReadonlySet<string>> = {
	copy: new Set(["S", "m", "o", "g", "t"]),
	patch: new Set(["d", "p", "i", "o", "r", "B", "Y", "z", "F", "V", "g", "D", "x"]),
};

function matchShortDirOption(arg: string, cmd: "copy" | "patch"): DirOptionMatch {
	if (!arg.startsWith("-") || arg.startsWith("--") || arg === "-") return { matched: false };
	const flags = cmd === "copy" ? new Set(["t"]) : new Set(["d", "o", "r"]);
	const optionsWithArg = SHORT_OPTIONS_WITH_ARG[cmd];
	for (let i = 1; i < arg.length; i++) {
		const opt = arg[i]!;
		if (flags.has(opt)) {
			const raw = arg.slice(i + 1);
			if (!raw) return { matched: true, takesNext: true };
			return { matched: true, value: raw.startsWith("=") ? raw.slice(1) : raw };
		}
		if (optionsWithArg.has(opt)) {
			if (cmd === "patch" && opt === "p") {
				let j = i + 1;
				while (j < arg.length && /\d/.test(arg[j]!)) j += 1;
				if (j === i + 1) {
					return j === arg.length ? { matched: true, skipsNext: true } : { matched: true };
				}
				if (j < arg.length && (arg[j] === "d" || arg[j] === "o" || arg[j] === "r")) {
					// Treat a numeric strip count followed by a target short option (`-p0o FILE`) as separate options.
					i = j - 1;
					continue;
				}
				return { matched: true };
			}
			// The rest of the cluster is this option's value; only a trailing option consumes the next argv.
			return i === arg.length - 1 ? { matched: true, skipsNext: true } : { matched: true };
		}
	}
	return { matched: false };
}

function checkDirOption(
	cmd: "copy" | "patch",
	arg: string,
	nextArg: string | undefined,
	currentCwd: string,
	baseCwd: string,
	repoRoot?: string,
	ownWorktreesDir?: string,
): { matched: boolean; consumedNext: boolean; foreign: boolean } {
	let opt = matchShortDirOption(arg, cmd);
	if (!opt.matched) {
		if (cmd === "copy") {
			opt = matchLongOptionPrefix(arg, "--target-directory", 3); // `--t` is unambiguous for cp/mv/install/ln
		} else {
			opt = matchLongOptionPrefix(arg, "--directory", 4); // `--di` disambiguates from patch `--dry-run`
			if (!opt.matched) opt = matchLongOptionPrefix(arg, "--output", 3); // `--o` is unambiguous for patch
			if (!opt.matched) opt = matchLongOptionPrefix(arg, "--reject-file", 5); // `--rej` disambiguates from --reject-format
		}
	}
	if (!opt.matched) return { matched: false, consumedNext: false, foreign: false };
	if (opt.skipsNext) {
		return { matched: true, consumedNext: nextArg !== undefined, foreign: false };
	}
	if (opt.takesNext) {
		const consumedNext = nextArg !== undefined;
		return {
			matched: true,
			consumedNext,
			foreign: consumedNext && isForeignRepoPath(nextArg, currentCwd, baseCwd, repoRoot, ownWorktreesDir),
		};
	}
	return {
		matched: true,
		consumedNext: false,
		foreign: opt.value !== undefined && isForeignRepoPath(opt.value, currentCwd, baseCwd, repoRoot, ownWorktreesDir),
	};
}

function isInstallDirectoryOption(arg: string): boolean {
	if (!arg.startsWith("-") || arg === "-" || arg === "--") return false;
	if (arg.startsWith("--")) return matchLongOptionPrefix(arg, "--directory", 3).matched;
	const optionsWithArg = SHORT_OPTIONS_WITH_ARG.copy;
	for (let i = 1; i < arg.length; i++) {
		const opt = arg[i]!;
		if (opt === "d") return true;
		if (optionsWithArg.has(opt)) return false;
	}
	return false;
}

const RSYNC_PATH_LONG_OPTIONS: ReadonlyArray<{ canonical: string; minPrefixLength: number }> = [
	{ canonical: "--backup-dir", minPrefixLength: 9 },
	{ canonical: "--temp-dir", minPrefixLength: 6 },
	{ canonical: "--partial-dir", minPrefixLength: 10 },
	{ canonical: "--log-file", minPrefixLength: 7 },
];

const RSYNC_SHORT_OPTIONS_WITH_ARG = new Set(["e", "f", "B", "T", "M"]);

function matchRsyncPathOption(arg: string): DirOptionMatch {
	if (arg.startsWith("--")) {
		for (const { canonical, minPrefixLength } of RSYNC_PATH_LONG_OPTIONS) {
			const match = matchLongOptionPrefix(arg, canonical, minPrefixLength);
			if (match.matched) return match;
		}
		return { matched: false };
	}
	if (!arg.startsWith("-") || arg === "-") return { matched: false };
	for (let i = 1; i < arg.length; i++) {
		const opt = arg[i]!;
		if (opt === "T") {
			const raw = arg.slice(i + 1);
			if (!raw) return { matched: true, takesNext: true };
			return { matched: true, value: raw.startsWith("=") ? raw.slice(1) : raw };
		}
		if (RSYNC_SHORT_OPTIONS_WITH_ARG.has(opt)) return { matched: false };
	}
	return { matched: false };
}

const RSYNC_LINK_DEST_MIN_PREFIX = 7;

/** `rsync --link-dest=DIR` / `--link-dest DIR`: hardlinks unchanged files from DIR into the destination. */
function matchRsyncLinkDestOption(arg: string): DirOptionMatch {
	if (!arg.startsWith("--")) return { matched: false };
	return matchLongOptionPrefix(arg, "--link-dest", RSYNC_LINK_DEST_MIN_PREFIX);
}

function matchRsyncRshOption(arg: string): DirOptionMatch {
	if (arg.startsWith("--")) return matchLongOptionPrefix(arg, "--rsh", 5);
	if (!arg.startsWith("-") || arg === "-") return { matched: false };
	for (let i = 1; i < arg.length; i++) {
		const opt = arg[i]!;
		if (opt === "e") {
			const raw = arg.slice(i + 1);
			if (!raw) return { matched: true, takesNext: true };
			return { matched: true, value: raw.startsWith("=") ? raw.slice(1) : raw };
		}
		if (RSYNC_SHORT_OPTIONS_WITH_ARG.has(opt)) return { matched: false };
	}
	return { matched: false };
}


function isFdDuplicateWord(word: string): boolean {
	return /^(?:\d+|-)$/.test(word);
}

/** Extract unquoted shell output-redirection targets (`>`, `>>`, `>|`, `>&file`) from a raw command segment without false-positiving on quoted `>` characters. */
function extractUnquotedOutputRedirectTargets(segment: string): string[] {
	const targets: string[] = [];
	let quote = 0; // 0 = outside, 1 = single quote, 2 = double quote
	for (let i = 0; i < segment.length; i++) {
		const ch = segment[i]!;
		const next = segment[i + 1];
		if (quote === 1) {
			if (ch === "'") quote = 0;
			continue;
		}
		if (quote === 2) {
			if (ch === "\\" && next !== undefined) {
				i += 1;
				continue;
			}
			if (ch === '"') quote = 0;
			continue;
		}
		if (ch === "\\" && next !== undefined) {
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
		if (ch !== ">") continue;
		// Skip process substitution `>(...)`.
		if (next === "(") continue;
		// Advance past `>>` or `>|`.
		while (segment[i + 1] === ">" || segment[i + 1] === "|") i += 1;
		let j = i + 1;
		while (j < segment.length && /\s/.test(segment[j]!)) j += 1;
		// `>&word` only duplicates an fd when `word` is digits or `-`; otherwise bash writes to `word`.
		const ampersandRedirect = segment[j] === "&";
		if (ampersandRedirect) {
			j += 1;
			while (j < segment.length && /\s/.test(segment[j]!)) j += 1;
		}
		let word = "";
		let wQuote = 0;
		while (j < segment.length) {
			const c = segment[j]!;
			const cn = segment[j + 1];
			if (wQuote === 1) {
				if (c === "'") wQuote = 0;
				else word += c;
				j += 1;
				continue;
			}
			if (wQuote === 2) {
				if (c === "\\" && cn !== undefined) {
					word += cn;
					j += 2;
					continue;
				}
				if (c === '"') wQuote = 0;
				else word += c;
				j += 1;
				continue;
			}
			if (c === "\\" && cn !== undefined) {
				word += cn;
				j += 2;
				continue;
			}
			if (c === "'") {
				wQuote = 1;
				j += 1;
				continue;
			}
			if (c === '"') {
				wQuote = 2;
				j += 1;
				continue;
			}
			if (/[\s;&|<>()]/.test(c)) break;
			word += c;
			j += 1;
		}
		if (ampersandRedirect && isFdDuplicateWord(word)) {
			i = j - 1;
			continue;
		}
		if (word) targets.push(word);
		i = j - 1;
	}
	return targets;
}

function isOutputRedirectOperator(token: string): boolean {
	return /^(?:\d+|&)?(?:>>?\|?)$/.test(token);
}

function stripLeadingRedirectionAmpersand(word: ShellWord | undefined, fallback: string): { arg: string; word?: ShellWord } {
	const arg = fallback.startsWith("&") ? fallback.slice(1) : fallback;
	if (!word) return { arg };
	if (!word.text.startsWith("&")) return { arg, word };
	const stripped: ShellWord = {
		...word,
		text: word.text.slice(1),
		expansions: word.expansions?.map((expansion) => ({ ...expansion, offset: Math.max(0, expansion.offset - 1) })),
	};
	return { arg, word: stripped };
}

function tokenOutputRedirectTargets(
	rest: readonly string[],
	raw?: readonly ShellWord[],
): Array<{ arg: string; word?: ShellWord }> {
	const targets: Array<{ arg: string; word?: ShellWord }> = [];
	for (let i = 0; i < rest.length; i++) {
		const isRedirect = raw?.[i]
			? raw[i]!.redirectOperator === true
			: isOutputRedirectOperator(rest[i]!);
		if (!isRedirect) continue;
		const target = rest[i + 1];
		if (target === undefined) continue;
		if (target === "&") {
			const following = rest[i + 2];
			if (following === undefined) {
				i += 1;
				continue;
			}
			if (!isFdDuplicateWord(following)) {
				targets.push({ arg: following, word: raw?.[i + 2] });
			}
			i += 2;
			continue;
		}
		if (target.startsWith("&")) {
			const suffix = target.slice(1);
			if (!isFdDuplicateWord(suffix)) {
				targets.push(stripLeadingRedirectionAmpersand(raw?.[i + 1], target));
			}
			i += 1;
			continue;
		}
		targets.push({ arg: target, word: raw?.[i + 1] });
		i += 1;
	}
	return targets;
}

function resolveRestForParser(
	rest: readonly string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
): string[] {
	return rest.map(
		(arg, index) => resolveWordText(raw?.[index], arg, ctx) ?? UNRESOLVED_PATH,
	);
}

function commandProgramIsForeignOrMutates(
	program: string | undefined,
	currentCwd: string,
	baseCwd: string,
	repoRoot: string | undefined,
	ownWorktreesDir: string | undefined,
	depth: number,
): boolean {
	if (program === undefined) return true;
	const trimmed = program.trim();
	if (!trimmed || trimmed === UNRESOLVED_PATH || trimmed.includes(UNRESOLVED_PATH)) return true;
	if (
		containsCrossWorktreeWriteCommandWithContext(
			trimmed,
			baseCwd,
			repoRoot,
			depth + 1,
			ownWorktreesDir,
			undefined,
			undefined,
			currentCwd,
		)
	)
		return true;
	for (const rawToken of (tokenizeSegment(trimmed)[0] ?? []).map((word) => word.text)) {
		if (!rawToken) continue;
		let token = rawToken;
		const eq = token.indexOf("=");
		if (eq > 0 && (token.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(token))) {
			token = token.slice(eq + 1);
		}
		if (!token || token === UNRESOLVED_PATH || token.includes(UNRESOLVED_PATH)) return true;
		if (
			(token.includes("/") || token.includes("\\")) &&
			isForeignRepoPath(token, currentCwd, baseCwd, repoRoot, ownWorktreesDir)
		)
			return true;
	}
	return false;
}


function tokensMutateForeignFiles(
	cmd: string,
	rest: string[],
	currentCwd: string,
	baseCwd: string,
	repoRoot?: string,
	segment?: string,
	ownWorktreesDir?: string,
	raw?: readonly ShellWord[],
	ctx?: ShellVarContext,
	depth = 0,
): boolean {
	if (builtinUsesDangerousArraySubscript(cmd, rest, raw, ctx)) return true;
	if (segment) {
		for (const target of extractUnquotedOutputRedirectTargets(segment)) {
			if (
				isForeignRepoPath(
					target,
					currentCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
				)
			)
				return true;
		}
	}
	for (const target of tokenOutputRedirectTargets(rest, raw)) {
		const resolved = resolveWordText(target.word, target.arg, ctx);
		if (resolved === undefined) return true;
		if (
			isForeignRepoPath(
				resolved,
				currentCwd,
				baseCwd,
				repoRoot,
				ownWorktreesDir,
			)
		)
			return true;
	}
	if (cmd === "uniq" || cmd === "xxd") {
		const output = secondPositionalOutputTarget(
			rest,
			raw,
			ctx,
			cmd === "uniq" ? UNIQ_OPTION_SPEC : XXD_OPTION_SPEC,
		);
		if (!output) return false;
		if (output.unresolved) return true;
		return (
			output.value !== undefined &&
			isForeignRepoPath(output.value, currentCwd, baseCwd, repoRoot, ownWorktreesDir)
		);
	}
	if (cmd === "printf") return printfAssignsDangerousVar(rest, raw, ctx);
	if (cmd === "iconv" || cmd === "shuf") {
		const spec = cmd === "iconv" ? ICONV_OPTION_SPEC : SHUF_OPTION_SPEC;
		for (const target of simpleOutputOptionTargets(rest, raw, ctx, spec)) {
			if (target.unresolved) return true;
			if (
				target.value !== undefined &&
				isForeignRepoPath(target.value, currentCwd, baseCwd, repoRoot, ownWorktreesDir)
			)
				return true;
		}
		return false;
	}
	if (cmd === "csplit") {
		let endOpts = false;
		let fileSeen = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (!endOpts && arg.startsWith("-") && arg !== "-") {
				const prefixMatch = matchLongOptionPrefix(arg, "--prefix", 4);
				if (arg === "-f" || (prefixMatch.matched && prefixMatch.takesNext)) {
					const next = rest[i + 1];
					if (next === undefined) continue;
					const resolved = resolveWordText(raw?.[i + 1], next, ctx);
					if (resolved === undefined) return true;
					if (isForeignRepoPath(resolved, currentCwd, baseCwd, repoRoot, ownWorktreesDir)) return true;
					i += 1;
					continue;
				}
				if ((prefixMatch.matched && !prefixMatch.takesNext) || (arg.startsWith("-f") && arg.length > 2)) {
					const resolved = resolveWordText(raw?.[i], arg, ctx);
					if (resolved === undefined) return true;
					const target = prefixMatch.matched ? resolved.slice(arg.indexOf("=") + 1) : resolved.slice(2);
					if (isForeignRepoPath(target, currentCwd, baseCwd, repoRoot, ownWorktreesDir)) return true;
					continue;
				}
				continue;
			}
			if (fileSeen) continue;
			const resolved = resolveWordText(raw?.[i], arg, ctx);
			if (resolved === undefined) return true;
			fileSeen = true;
			if (isForeignRepoPath(resolved, currentCwd, baseCwd, repoRoot, ownWorktreesDir)) return true;
		}
		return false;
	}
	if (cmd === "less" || cmd === "more") {
		if (lessMoreUsesUnsafePlusArgument(rest)) return true;
		if (hasUnresolvedOptionWord(rest, raw, ctx)) return true;
		for (const target of parseLessMoreLogTargets(resolveRestForParser(rest, raw, ctx))) {
			if (
				target === UNRESOLVED_PATH ||
				isForeignRepoPath(target, currentCwd, baseCwd, repoRoot, ownWorktreesDir)
			)
				return true;
		}
		return false;
	}
	if (cmd === "tree") {
		for (const target of simpleOutputOptionTargets(rest, raw, ctx, TREE_OPTION_SPEC)) {
			if (target.unresolved) return true;
			if (
				target.value !== undefined &&
				isForeignRepoPath(target.value, currentCwd, baseCwd, repoRoot, ownWorktreesDir)
			)
				return true;
		}
		return false;
	}
	if (cmd === "gpg" || cmd === "gpg2") {
		const parsed = parseCommandArgs(rest, raw, ctx, GPG_OPTION_SPEC);
		let hasExplicitOutput = false;
		for (const option of parsed.options) {
			if (option.kind === "long" && option.name === "--log-file") {
				if (!option.value) continue;
				if (option.value.unresolved) return true;
				if (
					option.value.value !== undefined &&
					isForeignRepoPath(option.value.value, currentCwd, baseCwd, repoRoot, ownWorktreesDir)
				)
					return true;
				continue;
			}
			const isOutput =
				(option.kind === "short" && option.name === "o") ||
				(option.kind === "long" && option.name === "--output");
			if (!isOutput) continue;
			hasExplicitOutput = true;
			if (!option.value) continue;
			if (option.value.unresolved) return true;
			if (
				option.value.value !== undefined &&
				isForeignRepoPath(option.value.value, currentCwd, baseCwd, repoRoot, ownWorktreesDir)
			)
				return true;
		}
		if (hasExplicitOutput) return false;
		const implicitOutput = parsed.options.some((option) =>
			option.kind === "short"
				? GPG_IMPLICIT_OUTPUT_SHORT_FLAGS.has(option.name)
				: GPG_IMPLICIT_OUTPUT_LONG_FLAGS.has(option.name),
		);
		if (!implicitOutput) return false;
		for (const input of parsed.positionals) {
			if (input.unresolved) return true;
			if (input.value === undefined || input.value === "-") continue;
			if (isForeignRepoPath(input.value, currentCwd, baseCwd, repoRoot, ownWorktreesDir)) return true;
		}
		return false;
	}
	if (cmd === "openssl") {
		let endOpts = false;
		let createSerial = false;
		let serialOptionSeen = false;
		let caTarget: ResolvedOptionTarget | undefined;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (endOpts) continue;
			let matchedWriteOption = false;
			for (const option of OPENSSL_WRITE_FILE_OPTIONS) {
				if (arg === option) {
					matchedWriteOption = true;
					if (option === "-CAserial") serialOptionSeen = true;
					const next = rest[i + 1];
					if (next !== undefined) {
						const target = resolveOptionTarget(raw?.[i + 1], next, ctx, 0);
						if (target.unresolved) return true;
						if (
							target.value !== undefined &&
							isForeignRepoPath(target.value, currentCwd, baseCwd, repoRoot, ownWorktreesDir)
						)
							return true;
						i += 1;
					}
					break;
				}
				if (arg.startsWith(`${option}=`)) {
					matchedWriteOption = true;
					if (option === "-CAserial") serialOptionSeen = true;
					const target = resolveOptionTarget(raw?.[i], arg, ctx, option.length + 1);
					if (target.unresolved) return true;
					if (
						target.value !== undefined &&
						isForeignRepoPath(target.value, currentCwd, baseCwd, repoRoot, ownWorktreesDir)
					)
						return true;
					break;
				}
			}
			if (matchedWriteOption) continue;
			if (arg === "-CA") {
				const next = rest[i + 1];
				if (next !== undefined) {
					caTarget = resolveOptionTarget(raw?.[i + 1], next, ctx, 0);
					i += 1;
				}
				continue;
			}
			if (arg.startsWith("-CA=")) {
				caTarget = resolveOptionTarget(raw?.[i], arg, ctx, "-CA=".length);
				continue;
			}
			if (arg === "-CAcreateserial") createSerial = true;
		}
		if (createSerial && !serialOptionSeen && caTarget) {
			if (caTarget.unresolved) return true;
			if (
				caTarget.value !== undefined &&
				isForeignRepoPath(caTarget.value, currentCwd, baseCwd, repoRoot, ownWorktreesDir)
			)
				return true;
		}
		return false;
	}
	if (cmd === "yq") {
		const parsed = parseCommandArgs(rest, raw, ctx, YQ_OPTION_SPEC);
		const splitOutput = parsed.options.some(
			(option) =>
				(option.kind === "short" && option.name === "s") ||
				(option.kind === "long" && option.name === "--split-exp"),
		);
		// Split output filenames come from the YAML document/expression, so the write target cannot be proven local.
		if (splitOutput) return true;
		const inPlace = parsed.options.some(
			(option) =>
				(option.kind === "short" && option.name === "i") ||
				(option.kind === "long" && (option.name === "--inplace" || option.name === "--in-place")),
		);
		if (!inPlace) return false;
		for (const file of parsed.positionals.slice(1)) {
			if (file.unresolved) return true;
			if (file.value !== undefined && isForeignRepoPath(file.value, currentCwd, baseCwd, repoRoot, ownWorktreesDir)) {
				return true;
			}
		}
		return false;
	}
	if (cmd === "mktemp") {
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (!endOpts && arg.startsWith("-") && arg !== "-") {
				if (arg === "-t" || arg === "--suffix") {
					if (rest[i + 1] !== undefined) i += 1;
					continue;
				}
				if (arg.startsWith("--suffix=")) continue;
				const tmpdirMatch = matchLongOptionPrefix(arg, "--tmpdir", 4);
				if (arg === "-p" || (tmpdirMatch.matched && tmpdirMatch.takesNext)) {
					const next = rest[i + 1];
					if (next !== undefined) {
						const resolved = resolveWordText(raw?.[i + 1], next, ctx);
						if (resolved === undefined) return true;
						if (isForeignRepoPath(resolved, currentCwd, baseCwd, repoRoot, ownWorktreesDir)) return true;
						i += 1;
					}
					continue;
				}
				if (tmpdirMatch.matched && !tmpdirMatch.takesNext) {
					const resolved = resolveWordText(raw?.[i], arg, ctx);
					if (resolved === undefined) return true;
					if (
						isForeignRepoPath(
							resolved.slice(arg.indexOf("=") + 1),
							currentCwd,
							baseCwd,
							repoRoot,
							ownWorktreesDir,
						)
					)
						return true;
					continue;
				}
				if (arg.startsWith("-p") && arg.length > 2) {
					const resolved = resolveWordText(raw?.[i], arg, ctx);
					if (resolved === undefined) return true;
					if (
						isForeignRepoPath(
							resolved.slice(2),
							currentCwd,
							baseCwd,
							repoRoot,
							ownWorktreesDir,
						)
					)
						return true;
					continue;
				}
				continue;
			}
			const resolved = resolveWordText(raw?.[i], arg, ctx);
			if (resolved === undefined) return true;
			if (isForeignRepoPath(resolved, currentCwd, baseCwd, repoRoot, ownWorktreesDir)) return true;
		}
		return false;
	}
	if (CROSS_WT_COMPRESSION_COMMANDS.has(cmd)) {
		if (compressorIsReadOnly(cmd, rest)) return false;
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (!endOpts && arg.startsWith("-") && arg !== "-") {
				if (arg === "-o" || arg === "--output") {
					const next = rest[i + 1];
					if (next !== undefined) {
						const resolved = resolveWordText(raw?.[i + 1], next, ctx);
						if (resolved === undefined) return true;
						if (isForeignRepoPath(resolved, currentCwd, baseCwd, repoRoot, ownWorktreesDir)) return true;
						i += 1;
					}
					continue;
				}
				if (arg.startsWith("--output=") || (arg.startsWith("-o") && arg.length > 2)) {
					const resolved = resolveWordText(raw?.[i], arg, ctx);
					if (resolved === undefined) return true;
					const target = arg.startsWith("--output=") ? resolved.slice("--output=".length) : resolved.slice(2);
					if (isForeignRepoPath(target, currentCwd, baseCwd, repoRoot, ownWorktreesDir)) return true;
					continue;
				}
				continue;
			}
			const resolved = resolveWordText(raw?.[i], arg, ctx);
			if (resolved === undefined) return true;
			if (isForeignRepoPath(resolved, currentCwd, baseCwd, repoRoot, ownWorktreesDir)) return true;
		}
		return false;
	}
	if (CROSS_WT_INPLACE_MUTATORS.has(cmd)) {
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (!endOpts && arg.startsWith("-")) continue;
			const resolved = resolveWordText(raw?.[i], arg, ctx);
			if (resolved === undefined) return true;
			if (
				isForeignRepoPath(
					resolved,
					currentCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
				)
			)
				return true;
		}
		return false;
	}
	if (cmd === "mv") {
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			const resolvedArg = resolveWordText(raw?.[i], arg, ctx);
			if (resolvedArg === undefined) return true;
			if (!endOpts) {
				const nextArg = rest[i + 1];
				const nextResolved =
					nextArg === undefined
						? undefined
						: resolveWordText(raw?.[i + 1], nextArg, ctx);
				const dirOpt = checkDirOption(
					"copy",
					resolvedArg,
					nextResolved ?? nextArg,
					currentCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
				);
				if (dirOpt.matched) {
					if (
						dirOpt.consumedNext &&
						nextArg !== undefined &&
						nextResolved === undefined
					)
						return true;
					if (dirOpt.foreign) return true;
					if (dirOpt.consumedNext) i += 1;
					continue;
				}
			}
			if (!endOpts && resolvedArg.startsWith("-")) continue;
			if (
				isForeignRepoPath(
					resolvedArg,
					currentCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
				)
			)
				return true;
		}
		return false;
	}
	if (CROSS_WT_COPY_MUTATORS.has(cmd)) {
		let endOpts = false;
		let installDirectoryMode = false;
		let rsyncRemoveSourceFiles = false;
		let targetDirectoryUsed = false;
		let linkMode = cmd === "ln";
		let lnLinkDir: string | undefined;
		const rsyncLinkDests: Array<{ value?: string; unresolved: boolean }> = [];
		const operands: Array<{ text: string; unresolved: boolean }> = [];
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			const resolvedArg = resolveWordText(raw?.[i], arg, ctx);
			if (resolvedArg === undefined) {
				if (arg.startsWith("-")) return true;
				operands.push({ text: UNRESOLVED_PATH, unresolved: true });
				continue;
			}
			if (!endOpts && cmd === "cp" && copyCreatesCrossWorktreeLink(resolvedArg)) {
				linkMode = true;
			}
			if (!endOpts && cmd === "install" && isInstallDirectoryOption(resolvedArg)) {
				installDirectoryMode = true;
			}
			if (!endOpts && cmd === "rsync") {
				if (matchLongOptionPrefix(resolvedArg, "--remove-source-files", 7).matched) {
					rsyncRemoveSourceFiles = true;
				}
				// `--link-dest=DIR`: hardlinks unchanged files from DIR into the destination. A DIR pointing at the main
				// repository plants hardlinks to main-repo files inside the worktree, so writes through them land in the
				// main repo even without a bind mount. Relative DIR values are judged after the operands are collected,
				// because rsync resolves them against the destination directory rather than the shell cwd.
				const rsyncLinkDestOpt = matchRsyncLinkDestOption(resolvedArg);
				if (rsyncLinkDestOpt.matched) {
					if (rsyncLinkDestOpt.takesNext) {
						const nextArg = rest[i + 1];
						if (nextArg === undefined) return true;
						const nextResolved = resolveWordText(raw?.[i + 1], nextArg, ctx);
						rsyncLinkDests.push(
							nextResolved === undefined
								? { unresolved: true }
								: { value: nextResolved, unresolved: false },
						);
						i += 1;
					} else if (rsyncLinkDestOpt.value === undefined) {
						return true;
					} else {
						rsyncLinkDests.push({ value: rsyncLinkDestOpt.value, unresolved: false });
					}
					continue;
				}
				const rsyncRshOpt = matchRsyncRshOption(resolvedArg);
				if (rsyncRshOpt.matched) {
					if (rsyncRshOpt.takesNext) {
						const nextArg = rest[i + 1];
						if (nextArg === undefined) return true;
						const nextResolved = resolveWordText(raw?.[i + 1], nextArg, ctx);
						if (
							nextResolved === undefined ||
							commandProgramIsForeignOrMutates(
								nextResolved,
								currentCwd,
								baseCwd,
								repoRoot,
								ownWorktreesDir,
								depth,
							)
						)
							return true;
						i += 1;
					} else if (
						rsyncRshOpt.value !== undefined &&
						commandProgramIsForeignOrMutates(
							rsyncRshOpt.value,
							currentCwd,
							baseCwd,
							repoRoot,
							ownWorktreesDir,
							depth,
						)
					)
						return true;
					continue;
				}
				const rsyncPathOpt = matchRsyncPathOption(resolvedArg);
				if (rsyncPathOpt.matched) {
					if (rsyncPathOpt.takesNext) {
						const nextArg = rest[i + 1];
						if (nextArg !== undefined) {
							const nextResolved = resolveWordText(raw?.[i + 1], nextArg, ctx);
							if (
								nextResolved === undefined ||
								isForeignRepoPath(
									nextResolved,
									currentCwd,
									baseCwd,
									repoRoot,
									ownWorktreesDir,
								)
							)
								return true;
							i += 1;
						}
					} else if (
						rsyncPathOpt.value !== undefined &&
						isForeignRepoPath(
							rsyncPathOpt.value,
							currentCwd,
							baseCwd,
							repoRoot,
							ownWorktreesDir,
						)
					)
						return true;
					continue;
				}
			}
			// `rsync` has no `-t`/`--target-directory` (its `-t` is `--times`, and `-m/-o/-g` are valueless switches).
			if (!endOpts && cmd !== "rsync") {
				const nextArg = rest[i + 1];
				const nextResolved =
					nextArg === undefined
						? undefined
						: resolveWordText(raw?.[i + 1], nextArg, ctx);
				const dirOpt = checkDirOption(
					"copy",
					resolvedArg,
					nextResolved ?? nextArg,
					currentCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
				);
				if (dirOpt.matched) {
					if (
						dirOpt.consumedNext &&
						nextArg !== undefined &&
						nextResolved === undefined
					)
						return true;
					if (dirOpt.foreign) return true;
					if (isCopyTargetDirectoryOption(resolvedArg)) {
						targetDirectoryUsed = true;
						if (cmd === "ln") {
							lnLinkDir = dirOpt.consumedNext
								? nextResolved
								: copyTargetDirectoryInlineValue(resolvedArg);
						}
					}
					if (dirOpt.consumedNext) i += 1;
					continue;
				}
			}
			if (!endOpts && resolvedArg.startsWith("-")) continue;
			operands.push({ text: resolvedArg, unresolved: false });
		}
		if (cmd === "rsync" && rsyncLinkDests.length > 0) {
			// The destination is the last positional; a trailing option value may follow it, so also treat every other
			// operand as a possible resolution base (a false block is acceptable, an escape is not).
			const destOperand = operands.at(-1);
			if (!destOperand || destOperand.unresolved) return true;
			for (const linkDest of rsyncLinkDests) {
				if (linkDest.unresolved || linkDest.value === undefined) return true;
				if (isAbsolute(linkDest.value)) {
					if (
						isForeignRepoPath(
							linkDest.value,
							currentCwd,
							baseCwd,
							repoRoot,
							ownWorktreesDir,
						)
					)
						return true;
					continue;
				}
				for (const base of operands) {
					if (base.unresolved) continue;
					const baseAbs = isAbsolute(base.text)
						? base.text
						: currentCwd === CWD_UNKNOWN
							? undefined
							: resolve(currentCwd, base.text);
					if (baseAbs === undefined) return true;
					const baseDirs = [baseAbs];
					try {
						if (!statSync(baseAbs).isDirectory()) baseDirs.push(dirname(baseAbs));
					} catch {
						baseDirs.push(dirname(baseAbs));
					}
					for (const dir of baseDirs) {
						if (
							isForeignRepoPath(
								resolve(dir, linkDest.value),
								currentCwd,
								baseCwd,
								repoRoot,
								ownWorktreesDir,
							)
						)
							return true;
					}
				}
			}
		}
		if (linkMode) {
			// A symbolic link stores its target verbatim and the kernel resolves that target relative to the link's own
			// parent directory, not the shell cwd — a cwd-relative reading both misses escapes
			// (`ln -s ../../../../src/newfile.ts src/link` lands in the main repo from `src/`) and falsely blocks
			// harmless ones. Judge symbolic targets from the directory the link is created in.
			const lnSymbolic = cmd === "ln" && lnCreatesSymbolicLink(rest);
			const lnRelative = lnSymbolic && lnUsesRelative(rest);
			const lnNoDirDest = cmd === "ln" && lnDisablesDirDest(rest);
			let linkDir: string | undefined;
			let linkNameIndex = -1;
			if (cmd === "ln") {
				if (lnLinkDir !== undefined) {
					linkDir = isAbsolute(lnLinkDir)
						? lnLinkDir
						: currentCwd === CWD_UNKNOWN
							? undefined
							: resolve(currentCwd, lnLinkDir);
				} else if (!targetDirectoryUsed && operands.length >= 2) {
					linkNameIndex = operands.length - 1;
					const linkName = operands[linkNameIndex]!;
					if (!linkName.unresolved) {
						const linkPath = isAbsolute(linkName.text)
							? linkName.text
							: currentCwd !== CWD_UNKNOWN
								? resolve(currentCwd, linkName.text)
								: undefined;
						if (linkPath !== undefined) {
							let destIsDir = operands.length >= 3 || linkName.text.endsWith("/");
							if (!destIsDir && !lnNoDirDest) {
								try {
									if (statSync(canonicalExistingPath(linkPath)).isDirectory()) destIsDir = true;
								} catch {
									// Nonexistent destination: `ln` creates the symlink at `linkPath` itself.
								}
							}
							linkDir = destIsDir ? linkPath : dirname(linkPath);
						}
					}
				} else if (!targetDirectoryUsed && currentCwd !== CWD_UNKNOWN) {
					// Single operand (or `--target-directory`): the link is created in the cwd, which is the resolution base.
					linkDir = currentCwd;
				}
			}
			for (let operandIndex = 0; operandIndex < operands.length; operandIndex++) {
				const operand = operands[operandIndex]!;
				if (operand.unresolved) return true;
				// GNU `ln -sr` (`--relative`) resolves TARGET relative to cwd, not `linkDir`.
				const symbolicTarget = lnSymbolic && !lnRelative && operandIndex !== linkNameIndex && linkDir !== undefined;
				const baseDir = symbolicTarget ? linkDir : currentCwd;
				if (
					isForeignRepoPath(
						operand.text,
						baseDir ?? currentCwd,
						baseCwd,
						repoRoot,
						ownWorktreesDir,
					)
				)
					return true;
			}
			if (operands.length === 1 && !targetDirectoryUsed) {
				if (
					currentCwd === CWD_UNKNOWN ||
					isForeignRepoPath(
						currentCwd,
						currentCwd,
						baseCwd,
						repoRoot,
						ownWorktreesDir,
					)
				)
					return true;
			}
			return false;
		}
		const dest = operands.at(-1);
		if (
			(cmd === "install" && installDirectoryMode) ||
			(cmd === "rsync" && rsyncRemoveSourceFiles)
		) {
			return operands.some(
				(operand) =>
					operand.unresolved ||
					isForeignRepoPath(
						operand.text,
						currentCwd,
						baseCwd,
						repoRoot,
						ownWorktreesDir,
					),
			);
		}
		return Boolean(
			dest &&
				(dest.unresolved ||
					isForeignRepoPath(
						dest.text,
						currentCwd,
						baseCwd,
						repoRoot,
						ownWorktreesDir,
					)),
		);
	}
	if (cmd === "sed" || cmd === "perl") {
		const parsed = parseSedPerlArgs(cmd, rest);
		if (cmd === "sed") {
			for (const script of parsed.scripts) {
				const resolvedScript = resolveWordText(
					raw?.[script.index],
					rest[script.index]!,
					ctx,
				);
				if (resolvedScript === undefined) return true;
				const scriptText = resolvedScript.slice(script.prefixLength);
				const analysis = parseSedScript(scriptText);
				if (analysis.runsShellCommand) return true;
				for (const target of analysis.writeTargets) {
					if (
						isForeignRepoPath(
							target,
							currentCwd,
							baseCwd,
							repoRoot,
							ownWorktreesDir,
						)
					)
						return true;
				}
			}
		}
		if (!parsed.inPlace) return false;
		for (let k = 0; k < parsed.operandIndices.length; k++) {
			const idx = parsed.operandIndices[k]!;
			if (!parsed.programProvided && k === 0) continue;
			const resolved = resolveWordText(raw?.[idx], rest[idx]!, ctx);
			if (resolved === undefined) return true;
			if (
				isForeignRepoPath(
					resolved,
					currentCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
				)
			)
				return true;
		}
		return false;
	}
	if (cmd === "curl" || cmd === "wget") {
		const targets =
			cmd === "curl"
				? curlOutputTargets(rest, raw, ctx)
				: wgetOutputTargets(rest, raw, ctx);
		for (const target of targets) {
			if (target.unresolved) return true;
			if (
				target.value !== undefined &&
				isForeignRepoPath(
					target.value,
					currentCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
				)
			)
				return true;
		}
		return false;
	}
	if (cmd === "patch") {
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (endOpts) continue;
			const resolvedArg = resolveWordText(raw?.[i], arg, ctx);
			if (resolvedArg === undefined) {
				if (arg.startsWith("-")) return true;
				continue;
			}
			const nextArg = rest[i + 1];
			const nextResolved =
				nextArg === undefined
					? undefined
					: resolveWordText(raw?.[i + 1], nextArg, ctx);
			const dirOpt = checkDirOption(
				"patch",
				resolvedArg,
				nextResolved ?? nextArg,
				currentCwd,
				baseCwd,
				repoRoot,
				ownWorktreesDir,
			);
			if (!dirOpt.matched) continue;
			if (
				dirOpt.consumedNext &&
				nextArg !== undefined &&
				nextResolved === undefined
			)
				return true;
			if (dirOpt.foreign) return true;
			if (dirOpt.consumedNext) i += 1;
		}
		return false;
	}
	const resolvedRest = resolveRestForParser(rest, raw, ctx);
	if (cmd === "scp") {
		const destination = scpDestinationPath(resolvedRest);
		if (destination === undefined || isScpRemotePath(destination)) return false;
		return isForeignRepoPath(destination, currentCwd, baseCwd, repoRoot, ownWorktreesDir);
	}
	if (cmd === "tar") {
		if (hasUnresolvedOptionWord(rest, raw, ctx)) return true;
		const parsed = parseTarArgs(resolvedRest);
		for (const program of parsed.commandPrograms) {
			if (
				commandProgramIsForeignOrMutates(
					program,
					currentCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
					depth,
				)
			)
				return true;
		}
		if (parsed.listOnly) return false;
		if (
			parsed.dirTargets.some((dir) =>
				isForeignRepoPath(dir, currentCwd, baseCwd, repoRoot, ownWorktreesDir),
			)
		) {
			return true;
		}
		return (
			parsed.archiveWriteMode &&
			parsed.fileTargets.some(
				(file) =>
					file !== "-" &&
					isForeignRepoPath(
						file,
						currentCwd,
						baseCwd,
						repoRoot,
						ownWorktreesDir,
					),
			)
		);
	}
	if (cmd === "fd") return hasFdExecOption(resolvedRest);
	if (cmd === "rg") return hasRgCommandExecutionOption(resolvedRest);
	if (cmd === "find") {
		return findMutatesForeignPath(
			resolvedRest,
			currentCwd,
			baseCwd,
			repoRoot,
			ownWorktreesDir,
		);
	}
	if (cmd === "sort") {
		if (hasUnresolvedOptionWord(rest, raw, ctx)) return true;
		if (
			parseSortOutputTargets(resolvedRest).some((target) =>
				isForeignRepoPath(target, currentCwd, baseCwd, repoRoot, ownWorktreesDir),
			)
		)
			return true;
		const danger = parseSortDangerTargets(resolvedRest);
		if (
			danger.tempTargets.some((target) =>
				isForeignRepoPath(target, currentCwd, baseCwd, repoRoot, ownWorktreesDir),
			)
		)
			return true;
		return danger.compressPrograms.some((program) =>
			commandProgramIsForeignOrMutates(
				program,
				currentCwd,
				baseCwd,
				repoRoot,
				ownWorktreesDir,
				depth,
			),
		);
	}
	if (cmd === "zip") {
		if (hasUnresolvedOptionWord(rest, raw, ctx)) return true;
		for (const program of parseZipUnzipCommands(resolvedRest)) {
			if (
				commandProgramIsForeignOrMutates(
					program,
					currentCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
					depth,
				)
			)
				return true;
		}
		const archive = parseZipArchiveTarget(resolvedRest);
		return (
			archive !== undefined &&
			isForeignRepoPath(archive, currentCwd, baseCwd, repoRoot, ownWorktreesDir)
		);
	}
	if (cmd === "unzip") {
		const parsed = parseUnzipArgs(resolvedRest);
		return (
			!parsed.listOnly &&
			parsed.dirTargets.some((dir) =>
				isForeignRepoPath(dir, currentCwd, baseCwd, repoRoot, ownWorktreesDir),
			)
		);
	}
	if (cmd === "cpio") {
		const cpioRest = rest.map((arg, index) =>
			resolveToolDirectoryWordValue(raw?.[index], arg, ctx, currentCwd) ?? UNRESOLVED_PATH,
		);
		if (
			rest.some(
				(arg, index) =>
					arg && arg.startsWith("-") && arg !== "-" && arg !== "--" && cpioRest[index] === UNRESOLVED_PATH,
			)
		)
			return true;
		const parsed = parseCpioArgs(cpioRest);
		if (parsed.missingOptionValue) return true;
		if (parsed.listOnly) return false;
		if (parsed.createMode && !parsed.extractMode && !parsed.passThrough) {
			return parsed.archiveTargets.some((target) =>
				isForeignRepoPath(target, currentCwd, baseCwd, repoRoot, ownWorktreesDir),
			);
		}
		if (parsed.passThrough) {
			return [...parsed.positionalTargets, ...parsed.dirTargets].some((dir) =>
				isForeignRepoPath(dir, currentCwd, baseCwd, repoRoot, ownWorktreesDir),
			);
		}
		return parsed.dirTargets.some((dir) =>
			isForeignRepoPath(dir, currentCwd, baseCwd, repoRoot, ownWorktreesDir),
		);
	}
	if (cmd === "dd") {
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!arg.startsWith("of=")) continue;
			const resolved = resolveWordText(raw?.[i], arg, ctx);
			if (resolved === undefined) return true;
			if (
				isForeignRepoPath(
					resolved.slice(3),
					currentCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
				)
			)
				return true;
		}
		return false;
	}
	if (AWK_COMMANDS.has(cmd)) {
		const parsed = parseAwkArgs(resolvedRest);
		if (
			awkProgramMutatesForeignPath(
				parsed,
				currentCwd,
				baseCwd,
				repoRoot,
				ownWorktreesDir,
				depth,
				containsCrossWorktreeWriteCommandWithContext,
			)
		)
			return true;
		if (!parsed.inPlace) return false;
		const files = parsed.programProvided
			? parsed.operands
			: parsed.operands.slice(1);
		return files.some((file) =>
			isForeignRepoPath(file, currentCwd, baseCwd, repoRoot, ownWorktreesDir),
		);
	}
	if (devToolMutatesForeignPath(cmd, rest, raw, ctx, currentCwd, baseCwd, repoRoot, ownWorktreesDir)) return true;
	return false;
}


const MAKE_SHORT_OPTIONS_WITH_VALUE = new Set(["C", "f", "I", "o", "W"]);

type ToolDirectoryOptionKind = "dir" | "manifest";

interface ToolDirectoryOptionSpec {
	long: ReadonlyArray<{ canonical: string; minPrefixLength: number; kind: ToolDirectoryOptionKind }>;
	short: ReadonlyMap<string, ToolDirectoryOptionKind>;
	shortOptionsWithValue?: ReadonlySet<string>;
}

function toolDirectoryOptionSpec(cmd: string): ToolDirectoryOptionSpec | undefined {
	const name = commandBasename(cmd);
	if (name === "make" || name === "gmake") {
		return {
			long: [{ canonical: "--directory", minPrefixLength: 4, kind: "dir" }],
			short: new Map([["C", "dir"]]),
			shortOptionsWithValue: MAKE_SHORT_OPTIONS_WITH_VALUE,
		};
	}
	if (PNPM_BINARIES.has(name)) {
		return {
			long: [
				{ canonical: "--dir", minPrefixLength: 4, kind: "dir" },
				{ canonical: "--directory", minPrefixLength: 4, kind: "dir" },
				{ canonical: "--prefix", minPrefixLength: 5, kind: "dir" },
			],
			short: new Map([["C", "dir"]]),
			shortOptionsWithValue: new Set(["C"]),
		};
	}
	if (NPM_BINARIES.has(name)) {
		return {
			long: [{ canonical: "--prefix", minPrefixLength: 5, kind: "dir" }],
			short: new Map([["C", "dir"]]),
			shortOptionsWithValue: new Set(["C"]),
		};
	}
	if (YARN_BINARIES.has(name)) {
		return { long: [{ canonical: "--cwd", minPrefixLength: 4, kind: "dir" }], short: new Map() };
	}
	if (BUN_BINARIES.has(name)) {
		return { long: [{ canonical: "--cwd", minPrefixLength: 4, kind: "dir" }], short: new Map() };
	}
	if (name === "cargo") {
		return {
			long: [{ canonical: "--manifest-path", minPrefixLength: 4, kind: "manifest" }],
			short: new Map(),
		};
	}
	if (name === "cmake") {
		return {
			long: [{ canonical: "--build", minPrefixLength: 4, kind: "dir" }],
			short: new Map([
				["B", "dir"],
				["S", "dir"],
			]),
			shortOptionsWithValue: new Set(["B", "S", "C", "D", "U", "G", "T", "A", "P"]),
		};
	}
	if (name === "ninja") {
		return {
			long: [{ canonical: "--directory", minPrefixLength: 4, kind: "dir" }],
			short: new Map([["C", "dir"]]),
			shortOptionsWithValue: new Set(["C", "f"]),
		};
	}
	if (name === "meson") {
		return {
			long: [{ canonical: "--directory", minPrefixLength: 4, kind: "dir" }],
			short: new Map([["C", "dir"]]),
			shortOptionsWithValue: new Set(["C"]),
		};
	}
	if (name === "pip" || name === "pip3" || /^pip3\.\d+$/.test(name)) {
		return {
			long: [{ canonical: "--target", minPrefixLength: 4, kind: "dir" }],
			short: new Map([["t", "dir"]]),
			shortOptionsWithValue: new Set(["t", "r", "c", "e", "i", "f"]),
		};
	}
	return undefined;
}

function matchToolShortDirectoryOption(
	arg: string,
	spec: ToolDirectoryOptionSpec,
): { matched: boolean; kind?: ToolDirectoryOptionKind; attached?: string } {
	if (!arg.startsWith("-") || arg.startsWith("--") || arg === "-") return { matched: false };
	for (let i = 1; i < arg.length; i++) {
		const ch = arg[i]!;
		const kind = spec.short.get(ch);
		if (kind) {
			const attached = arg.slice(i + 1);
			return attached ? { matched: true, kind, attached } : { matched: true, kind };
		}
		if (spec.shortOptionsWithValue?.has(ch)) return { matched: false };
	}
	return { matched: false };
}

function rawTokenCouldBeToolDirectoryOption(arg: string, spec: ToolDirectoryOptionSpec): boolean {
	if (!arg.startsWith("-") || arg === "-") return false;
	if (arg.startsWith("--")) {
		const eq = arg.indexOf("=");
		const name = eq >= 0 ? arg.slice(0, eq) : arg;
		return spec.long.some((option) => matchLongOptionPrefixName(name, option.canonical, option.minPrefixLength));
	}
	return matchToolShortDirectoryOption(arg, spec).matched;
}

function resolveToolDirectoryWordValue(
	word: ShellWord | undefined,
	fallback: string,
	ctx: ShellVarContext | undefined,
	currentCwd: string,
): string | undefined {
	if (!word?.expanded) return fallback;
	if (!ctx || !word.expansions || word.expansions.length === 0) return undefined;
	let out = "";
	let pos = 0;
	for (const expansion of word.expansions) {
		if (expansion.offset < pos || expansion.offset > word.text.length) return undefined;
		out += word.text.slice(pos, expansion.offset);
		const value = resolveExpansionValue(expansion.raw, ctx);
		if (value !== undefined) {
			out += value;
			pos = expansion.offset;
			continue;
		}
		if (/^\$(?:\{PWD\}|PWD)$/.test(expansion.raw)) {
			out += currentCwd;
			pos = expansion.offset;
			continue;
		}
		const sub = /^\$\{__ORDON_SUB_(\d+)__\}$/.exec(expansion.raw);
		if (sub) {
			const inner = ctx.substitutions[Number(sub[1])];
			if (inner !== undefined && /^\s*pwd(?:\s+-[LP])*\s*$/.test(inner)) {
				out += currentCwd;
				pos = expansion.offset;
				continue;
			}
		}
		return undefined;
	}
	out += word.text.slice(pos);
	return out;
}

function resolveToolDirectoryEffectiveCwd(
	cmd: string,
	rest: readonly string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
	currentCwd: string,
	baseCwd: string,
	repoRoot: string | undefined,
	ownWorktreesDir: string | undefined,
): string | undefined {
	const spec = toolDirectoryOptionSpec(cmd);
	if (!spec || currentCwd === CWD_UNKNOWN) return undefined;
	const applyValue = (value: string | undefined, kind: ToolDirectoryOptionKind): string => {
		if (value === undefined) return CWD_UNKNOWN;
		const trimmed = value.trim();
		if (!trimmed || trimmed.startsWith("~") || /[$`*?]/.test(trimmed) || trimmed.includes("[")) return CWD_UNKNOWN;
		const absPath = isAbsolute(trimmed) ? trimmed : resolve(currentCwd, trimmed);
		const targetDir = kind === "manifest" ? dirname(absPath) : absPath;
		if (isForeignRepoPath(targetDir, currentCwd, baseCwd, repoRoot, ownWorktreesDir)) return CWD_UNKNOWN;
		const roots = [resolveWorktreeMainRoot(baseCwd), repoRoot ? canonicalExistingPath(repoRoot.trim()) : undefined]
			.filter((root): root is string => Boolean(root && root.trim()))
			.map((root) => normalizePathSlashes(canonicalExistingPath(root)));
		if (roots.length > 0) {
			const normalized = normalizePathSlashes(canonicalExistingPath(targetDir));
			if (!roots.some((root) => normalized === root || normalized.startsWith(`${root}/`))) return CWD_UNKNOWN;
		}
		return targetDir;
	};
	let effective: string | undefined;
	let endOpts = false;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		const resolvedArg = arg ? resolveToolDirectoryWordValue(raw?.[i], arg, ctx, currentCwd) : undefined;
		if (!resolvedArg) {
			if (arg && raw?.[i]?.expanded && rawTokenCouldBeToolDirectoryOption(arg, spec)) return CWD_UNKNOWN;
			continue;
		}
		if (!endOpts && resolvedArg === "--") {
			endOpts = true;
			continue;
		}
		if (endOpts) continue;
		if (resolvedArg.startsWith("--")) {
			const eq = resolvedArg.indexOf("=");
			const name = eq >= 0 ? resolvedArg.slice(0, eq) : resolvedArg;
			const option = spec.long.find((candidate) =>
				matchLongOptionPrefixName(name, candidate.canonical, candidate.minPrefixLength),
			);
			if (!option) continue;
			if (eq >= 0) {
				effective = applyValue(resolvedArg.slice(eq + 1), option.kind);
				if (effective === CWD_UNKNOWN) return effective;
				continue;
			}
			const next = rest[i + 1];
			if (next === undefined || next.startsWith("-")) return CWD_UNKNOWN;
			const resolvedValue = resolveToolDirectoryWordValue(raw?.[i + 1], next, ctx, currentCwd);
			i += 1;
			if (resolvedValue === undefined) return CWD_UNKNOWN;
			effective = applyValue(resolvedValue, option.kind);
			if (effective === CWD_UNKNOWN) return effective;
			continue;
		}
		if (!resolvedArg.startsWith("-") || resolvedArg === "-") continue;
		const shortOption = matchToolShortDirectoryOption(resolvedArg, spec);
		if (!shortOption.matched || !shortOption.kind) continue;
		if (shortOption.attached !== undefined) {
			const attached = shortOption.attached.startsWith("=")
				? shortOption.attached.slice(1)
				: shortOption.attached;
			effective = applyValue(attached, shortOption.kind);
			if (effective === CWD_UNKNOWN) return effective;
			continue;
		}
		const next = rest[i + 1];
		if (next === undefined || next.startsWith("-")) return CWD_UNKNOWN;
		const resolvedValue = resolveToolDirectoryWordValue(raw?.[i + 1], next, ctx, currentCwd);
		i += 1;
		if (resolvedValue === undefined) return CWD_UNKNOWN;
		effective = applyValue(resolvedValue, shortOption.kind);
		if (effective === CWD_UNKNOWN) return effective;
	}
	return effective;
}

function makeIsReadOnly(rest: readonly string[]): boolean {
	const readOnlyLong = ["--dry-run", "--just-print", "--recon", "--question", "--help", "--version"];
	const valueLong = [
		"--directory",
		"--file",
		"--makefile",
		"--include-dir",
		"--old-file",
		"--assume-old",
		"--what-if",
		"--new-file",
		"--assume-new",
	];
	let endOpts = false;
	let readOnly = false;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (!arg) continue;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (endOpts) continue;
		if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (readOnlyLong.some((option) => matchLongOptionPrefixName(name, option, 4))) readOnly = true;
			if (eq < 0 && valueLong.some((option) => matchLongOptionPrefixName(name, option, 4))) i += 1;
			continue;
		}
		if (!arg.startsWith("-") || arg === "-") continue;
		for (let j = 1; j < arg.length; j++) {
			const opt = arg[j]!;
			if (opt === "n" || opt === "q" || opt === "h" || opt === "v") {
				readOnly = true;
				continue;
			}
			if (MAKE_SHORT_OPTIONS_WITH_VALUE.has(opt)) {
				if (j === arg.length - 1) i += 1;
				break;
			}
		}
	}
	return readOnly;
}

function isForeignCwdReadOnlyCmd(
	cmd: string,
	rest: string[],
	raw?: readonly ShellWord[],
	ctx?: ShellVarContext,
): boolean {
	if (builtinUsesDangerousArraySubscript(cmd, rest, raw, ctx)) return false;
	if (cmd === "printf") return !printfAssignsDangerousVar(rest, raw, ctx);
	if (cmd === "make" || cmd === "gmake") return makeIsReadOnly(rest);
	if (cmd === "less" || cmd === "more") {
		return !lessMoreUsesUnsafePlusArgument(rest) && parseLessMoreLogTargets(rest).length === 0;
	}
	if (cmd === "sort") {
		const danger = parseSortDangerTargets(rest);
		return (
			parseSortOutputTargets(rest).length === 0 &&
			danger.tempTargets.length === 0 &&
			danger.compressPrograms.length === 0
		);
	}
	if (cmd === "uniq" || cmd === "xxd") {
		return (
			secondPositionalOutputTarget(
				rest,
				undefined,
				undefined,
				cmd === "uniq" ? UNIQ_OPTION_SPEC : XXD_OPTION_SPEC,
			) === undefined
		);
	}
	if (cmd === "iconv" || cmd === "shuf") {
		return (
			simpleOutputOptionTargets(
				rest,
				undefined,
				undefined,
				cmd === "iconv" ? ICONV_OPTION_SPEC : SHUF_OPTION_SPEC,
			).length === 0
		);
	}
	if (CROSS_WT_COMPRESSION_COMMANDS.has(cmd)) return compressorIsReadOnly(cmd, rest);
	if (cmd === "tree") {
		return simpleOutputOptionTargets(rest, undefined, undefined, TREE_OPTION_SPEC).length === 0;
	}
	if (cmd === "fd" && hasFdExecOption(rest)) return false;
	if (cmd === "rg" && hasRgCommandExecutionOption(rest)) return false;
	if (CROSS_WT_FOREIGN_CWD_SAFE_HEADS.has(cmd)) return true;
	if (cmd === "sed") {
		const parsed = parseSedPerlArgs("sed", rest);
		return (
			!parsed.inPlace &&
			parsed.scripts.every((script) => {
				const analysis = parseSedScript(script.text);
				return !analysis.runsShellCommand && analysis.writeTargets.length === 0;
			})
		);
	}
	if (cmd === "tar") {
		const parsed = parseTarArgs(rest);
		return parsed.listOnly && parsed.commandPrograms.length === 0;
	}
	if (cmd === "unzip") return parseUnzipArgs(rest).listOnly;
	if (cmd === "cpio") {
		const parsed = parseCpioArgs(rest);
		if (parsed.missingOptionValue) return false;
		return parsed.listOnly || (parsed.createMode && !parsed.extractMode && !parsed.passThrough);
	}
	if (cmd === "find") return !rest.some((a) => FIND_WRITE_ACTIONS.has(a));
	return false;
}

function isHarmlessOutputRedirectTarget(target: string | undefined): boolean {
	const trimmed = target?.trim();
	if (!trimmed) return false;
	return trimmed === "/dev/null" || /^\/dev\/fd\/\d+$/.test(trimmed);
}

function hasUnknownCwdWriteRedirect(
	segment: string | undefined,
	rest: string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
): boolean {
	if (segment) {
		for (const target of extractUnquotedOutputRedirectTargets(segment)) {
			if (!isHarmlessOutputRedirectTarget(target)) return true;
		}
	}
	for (const target of tokenOutputRedirectTargets(rest, raw)) {
		const resolved = resolveWordText(target.word, target.arg, ctx);
		if (resolved === undefined || !isHarmlessOutputRedirectTarget(resolved)) return true;
	}
	return false;
}


export function containsCrossWorktreeWriteCommand(
	command: string,
	baseCwd: string,
	repoRoot?: string,
	depth = 0,
	ownWorktreesDir?: string,
	parsedProgram?: ShellProgram,
): boolean {
	return containsCrossWorktreeWriteCommandWithContext(
		command,
		baseCwd,
		repoRoot,
		depth,
		ownWorktreesDir,
		undefined,
		undefined,
		undefined,
		0,
		parsedProgram,
	);
}

function hasForeignRepoPathArgument(
	args: readonly string[],
	rawArgs: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
	currentCwd: string,
	baseCwd: string,
	repoRoot: string | undefined,
	ownWorktreesDir: string | undefined,
): boolean {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		const resolved = resolveWordText(rawArgs?.[i], arg, ctx) ?? UNRESOLVED_PATH;
		if (!resolved) continue;
		if (isForeignRepoPath(resolved, currentCwd, baseCwd, repoRoot, ownWorktreesDir)) return true;
		const candidates: string[] = [];
		if (resolved.startsWith("-C") && resolved.length > 2) candidates.push(resolved.slice(2));
		if (resolved.startsWith("-")) {
			const eq = resolved.indexOf("=");
			if (eq >= 0) candidates.push(resolved.slice(eq + 1));
		}
		if (resolved.length > 2 && /^-[A-Za-z]/.test(resolved)) candidates.push(resolved.slice(2));
		for (const candidate of candidates) {
			if (isForeignRepoPath(candidate, currentCwd, baseCwd, repoRoot, ownWorktreesDir)) return true;
		}
	}
	return false;
}

function containsCrossWorktreeWriteCommandWithContext(
	command: string,
	baseCwd: string,
	repoRoot: string | undefined,
	depth: number,
	ownWorktreesDir: string | undefined,
	inherited?: InheritedGitConfig,
	initialEnv?: Map<string, string>,
	initialCwd?: string,
	initialHops = 0,
	parsedProgram?: ShellProgram,
): boolean {
	if (!command || depth > 4) return false;
	const effectiveRepoRoot = repoRoot ?? resolveWorktreeMainRoot(baseCwd);
	const seededVars = effectiveRepoRoot
		? new Map<string, string>([["ORDON_TMP_DIR", join(effectiveRepoRoot, ".pi", "ordon", "tmp")]])
		: undefined;
	return inspectShellCommand(
		command,
		depth,
		(cmd, rest, env, cwd, raw, segment, headExpanded, ctx, expandedHead) => {
			const segmentEnv = mergePrefixEnv(initialEnv, env);
			let effectiveCwd = cwd ?? baseCwd;
			let effectiveCmd = cmd;
			let effectiveRest = rest;
			let effectiveRaw = raw;
			if (headExpanded && expandedHead) {
				const resolvedHead = ctx ? resolveWordText(expandedHead.word, expandedHead.fallback, ctx) : undefined;
				if (resolvedHead && resolvedHead.trim()) {
					effectiveCmd = commandBasename(resolvedHead);
					effectiveRest = expandedHead.args;
					effectiveRaw = expandedHead.rawArgs;
				} else if (
					hasForeignRepoPathArgument(
						expandedHead.args,
						expandedHead.rawArgs,
						ctx,
						effectiveCwd,
						baseCwd,
						repoRoot,
						ownWorktreesDir,
					)
				) {
					return true;
				}
			} else if (
				headExpanded &&
				hasForeignRepoPathArgument(
					[cmd, ...rest],
					raw,
					ctx,
					effectiveCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
				)
			) {
				return true;
			}
			const toolDirectoryCwd = resolveToolDirectoryEffectiveCwd(
				effectiveCmd,
				effectiveRest,
				effectiveRaw,
				ctx,
				effectiveCwd,
				baseCwd,
				repoRoot,
				ownWorktreesDir,
			);
			if (toolDirectoryCwd !== undefined) effectiveCwd = toolDirectoryCwd;
			if (effectiveCwd === CWD_UNKNOWN) {
				if (hasUnknownCwdWriteRedirect(segment, effectiveRest, effectiveRaw, ctx)) return true;
				if (effectiveCmd === "git" || effectiveCmd === "git.exe") {
					const unknownSubIdx = firstPositionalIndex(effectiveRest, GIT_GLOBAL_OPTS_WITH_VALUE, effectiveRaw);
					if (
						unknownSubIdx >= 0 &&
						gitExecutableConfigMutatesForeign(
							effectiveRest,
							unknownSubIdx,
							effectiveRaw,
							baseCwd,
							repoRoot,
							CWD_UNKNOWN,
							ownWorktreesDir,
							depth,
							undefined,
							undefined,
							containsCrossWorktreeWriteCommandWithContext,
						)
					)
						return true;
					return !isReadOnlyGitCommandForUnknownCwd(effectiveRest, effectiveRaw, ctx);
				}
				return !isForeignCwdReadOnlyCmd(effectiveCmd, effectiveRest, effectiveRaw, ctx);
			}
			const detect = (
				innerCmd: string,
				innerRest: string[],
				innerRaw?: readonly ShellWord[],
				innerEnv?: Map<string, string>,
				innerCwd?: string,
				innerSegment?: string,
				_innerHeadExpanded?: boolean,
				innerCtx?: ShellVarContext,
			): boolean => {
				let targetCwd = innerCwd ?? effectiveCwd;
				const toolDirectoryCwd = resolveToolDirectoryEffectiveCwd(
					innerCmd,
					innerRest,
					innerRaw,
					innerCtx,
					targetCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
				);
				if (toolDirectoryCwd !== undefined) targetCwd = toolDirectoryCwd;
				if (targetCwd === CWD_UNKNOWN) {
					const effectiveSegment = innerSegment ?? segment;
					if (hasUnknownCwdWriteRedirect(effectiveSegment, innerRest, innerRaw, innerCtx)) return true;
					if (innerCmd === "git" || innerCmd === "git.exe") {
						const unknownSubIdx = firstPositionalIndex(innerRest, GIT_GLOBAL_OPTS_WITH_VALUE, innerRaw);
						if (
							unknownSubIdx >= 0 &&
							gitExecutableConfigMutatesForeign(
								innerRest,
								unknownSubIdx,
								innerRaw,
								baseCwd,
								repoRoot,
								CWD_UNKNOWN,
								ownWorktreesDir,
								depth,
								undefined,
								undefined,
								containsCrossWorktreeWriteCommandWithContext,
							)
						)
							return true;
						return !isReadOnlyGitCommandForUnknownCwd(innerRest, innerRaw, innerCtx);
					}
					return !isForeignCwdReadOnlyCmd(innerCmd, innerRest, innerRaw, innerCtx);
				}
				const targetEnv = mergePrefixEnv(segmentEnv, innerEnv);
				if (
					tokensMutateForeignGit(
						innerCmd,
						innerRest,
						targetEnv,
						targetCwd,
						baseCwd,
						repoRoot,
						ownWorktreesDir,
						innerRaw,
						inherited,
						initialHops,
						depth,
						innerCtx,
						containsCrossWorktreeWriteCommandWithContext,
					)
				) {
					return true;
				}
				return tokensMutateForeignFiles(
					innerCmd,
					innerRest,
					targetCwd,
					baseCwd,
					repoRoot,
					innerSegment ?? segment,
					ownWorktreesDir,
					innerRaw,
					innerCtx,
					depth,
				);
			};
			if (
				detect(effectiveCmd, effectiveRest, effectiveRaw, undefined, effectiveCwd, segment, undefined, ctx)
			)
				return true;
			if (
				effectiveCwd !== CWD_UNKNOWN &&
				isForeignRepoPath(
					effectiveCwd,
					baseCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
				)
			) {
				if (
					effectiveCmd !== "git" &&
					effectiveCmd !== "git.exe" &&
					!isForeignCwdReadOnlyCmd(effectiveCmd, effectiveRest, effectiveRaw, ctx)
				)
					return true;
			}
			if (isForeignCwdReadOnlyCmd(effectiveCmd, effectiveRest, effectiveRaw, ctx)) return false;
			return scanLauncherWordStarts(effectiveCmd, effectiveRest, effectiveRaw, cwd, depth, detect, true);
		},
		initialCwd ?? baseCwd,
		undefined,
		true,
		undefined,
		undefined,
		parsedProgram,
		seededVars,
	);
}

