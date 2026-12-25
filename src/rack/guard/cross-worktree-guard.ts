import { statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { commandBasename } from "../../workflow/shell-lex.ts";
import type { ShellProgram } from "../../workflow/shell-program.ts";
import { canonicalExistingPath, isWorktreeOutOfBoundsWritePath, resolveWorktreeMainRoot } from "./path-policy.ts";
import {
	ALIAS_MAX_HOPS,
	BUN_BINARIES,
	CWD_UNKNOWN,
	DYNAMIC_EXECUTABLE_GIT_ENV_VALUE,
	type DirOptionMatch,
	EXECUTABLE_GIT_ENV_VARS,
	GIT_BUILTIN_SUBCOMMANDS,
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
	gitAliasLookup,
	gitAliasScope,
	gitConfigOverrides,
	gitSubcommandHasCommandExecutionOption,
	inspectShellCommand,
	isLiteralConfigValue,
	isReadOnlyGitAction,
	matchLongOptionPrefix,
	matchLongOptionPrefixName,
	mergePrefixEnv,
	printfAssignsDangerousVar,
	resolveExpansionValue,
	resolveWordText,
	scanLauncherWordStarts,
	stripGitConfigComment,
	tokenizeSegment,
} from "./shell-scan.ts";
import {
	AWK_COMMANDS,
	type ParsedAwkArgs,
	type ParsedCommandArgs,
	type ParsedOptionOccurrence,
	decodeAwkEscapes,
	parseAwkArgs,
	parseSedPerlArgs,
	parseSedScript,
} from "./script-parse.ts";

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

function isForeignRepoPath(
	rawPath: string | undefined,
	currentCwd: string,
	baseCwd: string,
	repoRoot?: string,
	ownWorktreesDir?: string,
): boolean {
	if (!rawPath || rawPath === CWD_UNKNOWN) return false;
	const trimmed = rawPath.trim();
	if (trimmed === UNRESOLVED_PATH) return true;
	if (!trimmed || trimmed === "/dev/null" || /^\/dev\/fd\/\d+$/.test(trimmed)) return false;
	const joined = isAbsolute(trimmed)
		? trimmed
		: `${currentCwd.replace(/\\/g, "/").replace(/\/+$/, "") || "/"}/${trimmed.replace(/^[\\/]+/, "")}`;
	return isWorktreeOutOfBoundsWritePath(joined, baseCwd, true, repoRoot, ownWorktreesDir);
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
		/^filter\..+\.(?:clean|smudge|process)$/.test(normalized)
	);
}

/** Whether a shell expansion touched the config key rather than only its value. */
function gitConfigPairHasDynamicKey(
	rawWord: ShellWord | undefined,
	pairStart: number,
	eq: number,
): boolean {
	if (!rawWord?.expanded) return false;
	if (!rawWord.expansions || rawWord.expansions.length === 0) return true;
	return rawWord.expansions.some((expansion) => expansion.offset <= pairStart + eq);
}

/** Check `-c` and `--config-env` overrides for executable config commands that can write outside the worktree. */
function gitExecutableConfigMutatesForeign(
	rest: string[],
	subIdx: number,
	raw: readonly ShellWord[] | undefined,
	baseCwd: string,
	repoRoot: string | undefined,
	gitCwd: string,
	ownWorktreesDir: string | undefined,
	depth: number,
	env?: Map<string, string>,
	inherited?: InheritedGitConfig,
): boolean {
	for (let i = 0; i < subIdx; i++) {
		const arg = rest[i]!;
		if (!arg) continue;
		let pair: string | undefined;
		let rawWord: ShellWord | undefined;
		let pairStart = 0;
		let configEnv = false;
		if (arg === "-c" || arg === "--config-env") {
			pair = rest[i + 1];
			rawWord = raw?.[i + 1];
			configEnv = arg === "--config-env";
			i += 1;
		} else if (arg.startsWith("-c") && arg.length > 2) {
			pair = arg.slice(2);
			rawWord = raw?.[i];
			pairStart = 2;
		} else if (arg.startsWith("--config-env=")) {
			pair = arg.slice("--config-env=".length);
			rawWord = raw?.[i];
			pairStart = "--config-env=".length;
			configEnv = true;
		} else {
			if (GIT_GLOBAL_OPTS_WITH_VALUE.has(arg)) i += 1;
			continue;
		}
		if (pair === undefined) {
			if (rawWord?.expanded) return true;
			continue;
		}
		const marked = rawWord?.expanded === true || (rawWord?.expansions?.length ?? 0) > 0;
		const eq = pair.indexOf("=");
		if (eq <= 0) {
			if (marked) return true;
			continue;
		}
		const key = pair.slice(0, eq).trim().toLowerCase();
		if (!isExecutableGitConfigKey(key)) {
			if (marked && gitConfigPairHasDynamicKey(rawWord, pairStart, eq)) return true;
			continue;
		}
		if (configEnv) return true;
		if (marked || gitConfigPairHasDynamicKey(rawWord, pairStart, eq)) return true;
		const value = pair.slice(eq + 1);
		if (!isLiteralConfigValue(value)) return true;
		const body = value.startsWith("!") ? value.slice(1) : value;
		if (
			containsCrossWorktreeWriteCommandWithContext(
				body,
				baseCwd,
				repoRoot,
				depth + 1,
				ownWorktreesDir,
				inherited,
				env,
				gitCwd,
			)
		) {
			return true;
		}
	}
	return false;
}

/** Inspect executable `GIT_*` env values of a git invocation as nested shell commands. */
function executableGitEnvMutatesForeign(
	env: Map<string, string> | undefined,
	baseCwd: string,
	repoRoot: string | undefined,
	gitCwd: string,
	ownWorktreesDir: string | undefined,
	depth: number,
): boolean {
	if (!env) return false;
	for (const name of EXECUTABLE_GIT_ENV_VARS) {
		const value = env.get(name);
		if (value === undefined) continue;
		if (value === DYNAMIC_EXECUTABLE_GIT_ENV_VALUE) return true;
		if (
			containsCrossWorktreeWriteCommandWithContext(
				value,
				baseCwd,
				repoRoot,
				depth + 1,
				ownWorktreesDir,
				undefined,
				undefined,
				gitCwd,
			)
		) {
			return true;
		}
	}
	return false;
}

function tokensMutateForeignGit(
	cmd: string,
	rest: string[],
	env: Map<string, string> | undefined,
	currentCwd: string,
	baseCwd: string,
	repoRoot?: string,
	ownWorktreesDir?: string,
	raw?: readonly ShellWord[],
	inherited?: InheritedGitConfig,
	hops = 0,
	depth = 0,
	ctx?: ShellVarContext,
): boolean {
	if (cmd !== "git" && cmd !== "git.exe") return false;
	let gitCwd = currentCwd;
	let unresolvedTargetDir = false;
	const targetDirs: string[] = [];
	const envWorkTree = env?.get("GIT_WORK_TREE");
	if (envWorkTree)
		targetDirs.push(
			isAbsolute(envWorkTree) ? envWorkTree : resolve(currentCwd, envWorkTree),
		);
	const envGitDir = env?.get("GIT_DIR");
	if (envGitDir)
		targetDirs.push(
			isAbsolute(envGitDir) ? envGitDir : resolve(currentCwd, envGitDir),
		);

	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		const rawWord = raw?.[i];
		if (!arg) {
			if (rawWord?.expanded) unresolvedTargetDir = true;
			continue;
		}
		if (arg === "--") break;
		if (!arg.startsWith("-")) break;
		const resolvedArg = resolveWordText(rawWord, arg, ctx);
		if (rawWord?.expanded && resolvedArg === undefined) {
			if (
				arg.startsWith("-C") ||
				arg.startsWith("--work-tree") ||
				arg.startsWith("--git-dir")
			) {
				unresolvedTargetDir = true;
				continue;
			}
		}
		const effectiveArg = resolvedArg ?? arg;
		if (arg === "-C" && !rawWord?.expanded && i + 1 < rest.length) {
			const nextDir = resolveWordText(raw?.[i + 1], rest[i + 1]!, ctx);
			if (nextDir === undefined) unresolvedTargetDir = true;
			else gitCwd = isAbsolute(nextDir) ? nextDir : resolve(gitCwd, nextDir);
			i += 1;
			continue;
		}
		if (effectiveArg.startsWith("-C") && effectiveArg.length > 2) {
			const nextDir = effectiveArg.slice(2);
			gitCwd = isAbsolute(nextDir) ? nextDir : resolve(gitCwd, nextDir);
			continue;
		}
		if (
			(arg === "--work-tree" || arg === "--git-dir") &&
			!rawWord?.expanded &&
			i + 1 < rest.length
		) {
			const nextDir = resolveWordText(raw?.[i + 1], rest[i + 1]!, ctx);
			if (nextDir === undefined) unresolvedTargetDir = true;
			else
				targetDirs.push(
					isAbsolute(nextDir) ? nextDir : resolve(gitCwd, nextDir),
				);
			i += 1;
			continue;
		}
		if (
			effectiveArg.startsWith("--work-tree=") ||
			effectiveArg.startsWith("--git-dir=")
		) {
			const nextDir = effectiveArg.slice(effectiveArg.indexOf("=") + 1);
			targetDirs.push(isAbsolute(nextDir) ? nextDir : resolve(gitCwd, nextDir));
			continue;
		}
		if (GIT_GLOBAL_OPTS_WITH_VALUE.has(arg)) {
			i += 1;
		}
	}
	targetDirs.push(gitCwd);
	if (executableGitEnvMutatesForeign(env, baseCwd, repoRoot, gitCwd, ownWorktreesDir, depth)) return true;
	const subIdx = firstPositionalIndex(rest, GIT_GLOBAL_OPTS_WITH_VALUE, raw);
	const sub = subIdx >= 0 ? rest[subIdx] : undefined;
	const subArgs = subIdx >= 0 ? rest.slice(subIdx + 1) : [];
	if (
		subIdx >= 0 &&
		gitExecutableConfigMutatesForeign(
			rest,
			subIdx,
			raw,
			baseCwd,
			repoRoot,
			gitCwd,
			ownWorktreesDir,
			depth,
			env,
			inherited,
		)
	)
		return true;
	// A subcommand folded from an expansion cannot be trusted as a builtin: it could resolve to a foreign-writing alias.
	if (subIdx >= 0 && raw?.[subIdx]?.expanded) return true;
	// Git aliases (`-c alias.x=...`, configured aliases) can hide foreign mutations behind a non-builtin subcommand.
	if (
		sub &&
		!GIT_BUILTIN_SUBCOMMANDS.has(sub) &&
		!sub.includes("/") &&
		hops < ALIAS_MAX_HOPS
	) {
		const overrides = gitConfigOverrides(rest, env, raw, inherited);
		const alias = gitAliasLookup(
			sub,
			gitAliasScope(rest, subIdx, currentCwd),
			overrides,
			env,
			ctx?.gitAliasOverlay,
		);
		if (alias !== undefined) {
			if ("unknown" in alias) return true;
			const value = alias.value.trim();
			if (!value) return false;
			const nested: InheritedGitConfig = {
				values: new Map(
					[...overrides.values].filter(([key]) => key.startsWith("alias.")),
				),
				unresolvedAliases: overrides.unresolvedAliases,
				configUnknown: overrides.configUnknown,
			};
			// `!command` aliases run through the shell; inspect the payload as a fresh shell command with the same alias table.
			if (value.startsWith("!")) {
				const payload = [value.slice(1).trim(), ...subArgs]
					.filter(Boolean)
					.join(" ");
				return containsCrossWorktreeWriteCommandWithContext(
					payload,
					baseCwd,
					repoRoot,
					depth + 1,
					ownWorktreesDir,
					nested,
					env,
					gitCwd,
					hops + 1,
				);
			}
			// A plain alias value that carries a `#`/`;` token never runs: git refuses the expansion.
			if (stripGitConfigComment(value) !== value) return false;
			const expanded = tokenizeSegment(value)[0] ?? [];
			const words = expanded.map((word) => word.text);
			const head = words[0];
			if (!head) return false;
			return tokensMutateForeignGit(
				"git",
				[...rest.slice(0, subIdx), head, ...words.slice(1), ...subArgs],
				env,
				currentCwd,
				baseCwd,
				repoRoot,
				ownWorktreesDir,
				undefined,
				nested,
				hops + 1,
				depth,
				ctx,
			);
		}
	}
	// Inside an isolated worktree, `git worktree <add|remove|move|prune|lock|unlock|repair>` mutates repo-wide worktree state across siblings even without `-C`.
	if (sub?.toLowerCase() === "worktree" && !isReadOnlyGitAction(sub, subArgs))
		return true;
	const subRaw = raw?.slice(subIdx + 1);
	const loweredSub = sub?.toLowerCase();
	if (loweredSub && gitSubcommandHasCommandExecutionOption(loweredSub, subArgs)) return true;
	if (
		loweredSub === "archive" ||
		loweredSub === "diff" ||
		loweredSub === "show" ||
		loweredSub === "log" ||
		loweredSub === "format-patch" ||
		loweredSub === "fast-export" ||
		loweredSub === "fast-import"
	) {
		const outputTargets = gitOutputOptionTargets(loweredSub, subArgs, subRaw, ctx);
		if (outputTargets.length > 0) {
			if (unresolvedTargetDir || gitCwd === CWD_UNKNOWN) return true;
			for (const target of outputTargets) {
				if (target.unresolved) return true;
				if (target.value === undefined) continue;
				const resolvedTarget = isAbsolute(target.value)
					? target.value
					: resolve(gitCwd, target.value);
				if (
					isForeignRepoPath(
						resolvedTarget,
						currentCwd,
						baseCwd,
						repoRoot,
						ownWorktreesDir,
					)
				)
					return true;
			}
			if (isForeignRepoPath(gitCwd, currentCwd, baseCwd, repoRoot, ownWorktreesDir)) return true;
		}
	}
	if (loweredSub === "bundle") {
		const bundleTarget = gitBundleCreateTarget(subArgs, subRaw, ctx);
		if (bundleTarget?.unresolved) return true;
		if (bundleTarget?.value !== undefined) {
			if (unresolvedTargetDir || gitCwd === CWD_UNKNOWN) return true;
			const resolvedTarget = isAbsolute(bundleTarget.value)
				? bundleTarget.value
				: resolve(gitCwd, bundleTarget.value);
			if (
				isForeignRepoPath(
					resolvedTarget,
					currentCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
				)
			)
				return true;
		}
	}
	if (loweredSub === "init") {
		if (unresolvedTargetDir || gitCwd === CWD_UNKNOWN) return true;
		for (const target of gitInitTargetDirectories(subArgs, subRaw, ctx)) {
			if (target.unresolved) return true;
			if (target.value === undefined) continue;
			const dir = isAbsolute(target.value)
				? target.value
				: resolve(gitCwd, target.value);
			if (
				isForeignRepoPath(
					dir,
					currentCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
				)
			)
				return true;
		}
	}
	if (loweredSub === "config") {
		const config = parseGitConfigArgs(subArgs, subRaw, ctx);
		if (
			!config.readOnly &&
			gitPathOptionTargetsHitForeign(
				config.fileTargets,
				gitCwd,
				unresolvedTargetDir,
				currentCwd,
				baseCwd,
				repoRoot,
				ownWorktreesDir,
			)
		)
			return true;
	}
	if (loweredSub === "credential-store") {
		const credentialStore = parseGitCredentialStoreArgs(subArgs, subRaw, ctx);
		if (
			credentialStore.action?.toLowerCase() !== "get" &&
			gitPathOptionTargetsHitForeign(
				credentialStore.fileTargets,
				gitCwd,
				unresolvedTargetDir,
				currentCwd,
				baseCwd,
				repoRoot,
				ownWorktreesDir,
			)
		)
			return true;
	}
	if (loweredSub === "checkout-index") {
		const prefixTargets = parseGitCheckoutIndexPrefixTargets(subArgs, subRaw, ctx);
		if (
			gitPathOptionTargetsHitForeign(
				prefixTargets,
				gitCwd,
				unresolvedTargetDir,
				currentCwd,
				baseCwd,
				repoRoot,
				ownWorktreesDir,
			)
		)
			return true;
	}
	if (sub?.toLowerCase() === "clone") {
		const cloneTargets = parseGitCloneTargets(subArgs, subRaw, ctx);
		const cloneTarget = cloneTargets.directory;
		if (cloneTarget?.unresolved) return true;
		if (cloneTarget?.value !== undefined) {
			const target = isAbsolute(cloneTarget.value)
				? cloneTarget.value
				: resolve(gitCwd, cloneTarget.value);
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
		// A local clone (`--local`/`-l`, or the implicit local clone git performs for a local path source) hardlinks the
		// source repository's object files into the clone's `.git/objects`. Cloning the main repository into a writable
		// worktree therefore brings main-repo files into the worktree as hardlinks, and a later write (or git gc) inside
		// the worktree mutates the main repository directly. Refuse a hardlinking local clone whose source is the main repo.
		const cloneSource = cloneTargets.source;
		if (cloneSource?.unresolved) return true;
		if (cloneSource?.value !== undefined && !cloneTargets.noLocal) {
			const sourceIsRemote =
				/^[a-z][a-z0-9+.-]*:\/\//i.test(cloneSource.value) || /^[^/]+@[^/]+:/.test(cloneSource.value);
			if (!sourceIsRemote) {
				const source = isAbsolute(cloneSource.value)
					? cloneSource.value
					: resolve(gitCwd, cloneSource.value);
				if (
					isForeignRepoPath(
						source,
						currentCwd,
						baseCwd,
						repoRoot,
						ownWorktreesDir,
					)
				)
					return true;
			}
		}
		if (
			gitPathOptionTargetsHitForeign(
				cloneTargets.separateGitDirs,
				gitCwd,
				unresolvedTargetDir,
				currentCwd,
				baseCwd,
				repoRoot,
				ownWorktreesDir,
			)
		)
			return true;
	}
	if (sub?.toLowerCase() === "apply") {
		for (const target of gitApplyDirectoryTargets(subArgs, subRaw, ctx)) {
			if (target.unresolved) return true;
			if (target.value === undefined) continue;
			const dir = isAbsolute(target.value)
				? target.value
				: resolve(gitCwd, target.value);
			if (
				isForeignRepoPath(
					dir,
					currentCwd,
					baseCwd,
					repoRoot,
					ownWorktreesDir,
				)
			)
				return true;
		}
	}
	const targetsForeign =
		unresolvedTargetDir ||
		targetDirs.some((dir) =>
			isForeignRepoPath(dir, currentCwd, baseCwd, repoRoot, ownWorktreesDir),
		);
	if (!targetsForeign) return false;
	return !isReadOnlyGitAction(sub, subArgs);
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

function hasUnresolvedOptionWord(
	rest: readonly string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
): boolean {
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (!arg || !arg.startsWith("-") || arg === "-" || arg === "--") continue;
		if (resolveWordText(raw?.[i], arg, ctx) === undefined) return true;
	}
	return false;
}

function devToolPathIsForeign(
	resolved: string | undefined,
	currentCwd: string,
	baseCwd: string,
	repoRoot: string | undefined,
	ownWorktreesDir: string | undefined,
): boolean {
	return resolved === undefined || resolved.trim() === "" || isForeignRepoPath(resolved, currentCwd, baseCwd, repoRoot, ownWorktreesDir);
}

function readDevToolOptionValue(
	arg: string,
	eq: number,
	raw: readonly ShellWord[] | undefined,
	rest: readonly string[],
	index: number,
	ctx: ShellVarContext | undefined,
): { resolved: string | undefined; consumed: boolean } {
	if (eq >= 0) {
		const resolvedArg = resolveWordText(raw?.[index], arg, ctx);
		return { resolved: resolvedArg === undefined ? undefined : resolvedArg.slice(eq + 1), consumed: false };
	}
	const next = rest[index + 1];
	if (next === undefined) return { resolved: undefined, consumed: false };
	return { resolved: resolveWordText(raw?.[index + 1], next, ctx), consumed: true };
}

function readDevToolRequiredPathValue(
	arg: string,
	eq: number,
	raw: readonly ShellWord[] | undefined,
	rest: readonly string[],
	index: number,
	ctx: ShellVarContext | undefined,
): { resolved: string | undefined; consumed: boolean } {
	if (eq >= 0) {
		const resolvedArg = resolveWordText(raw?.[index], arg, ctx);
		return { resolved: resolvedArg === undefined ? undefined : resolvedArg.slice(eq + 1), consumed: false };
	}
	const next = rest[index + 1];
	if (next === undefined || (next.startsWith("-") && next !== "-")) return { resolved: undefined, consumed: false };
	return { resolved: resolveWordText(raw?.[index + 1], next, ctx), consumed: true };
}

function readAttachedDevToolShortPathValue(
	arg: string,
	raw: readonly ShellWord[] | undefined,
	index: number,
	ctx: ShellVarContext | undefined,
): string | undefined {
	const resolvedArg = resolveWordText(raw?.[index], arg, ctx);
	if (resolvedArg === undefined) return undefined;
	const trimmed = resolvedArg.slice(2);
	return trimmed.startsWith("=") ? trimmed.slice(1) : trimmed;
}

const TSC_OUTPUT_OPTIONS = ["--outDir", "--outFile", "--tsBuildInfoFile", "--declarationDir", "--generateTrace"] as const;

const TSC_OUTPUT_PREFIX_MIN: Record<string, number> = {
	"--outDir": 6,
	"--outFile": 6,
	"--tsBuildInfoFile": 5,
	"--declarationDir": "--declaration".length + 1,
	"--generateTrace": "--generate".length,
};

function resolveTscOutputOption(name: string): string | undefined {
	const exact = TSC_OUTPUT_OPTIONS.find((option) => option === name);
	if (exact) return exact;
	const matches = TSC_OUTPUT_OPTIONS.filter((option) => option.startsWith(name));
	if (matches.length !== 1) return undefined;
	const matched = matches[0]!;
	return name.length >= (TSC_OUTPUT_PREFIX_MIN[matched] ?? matched.length) ? matched : undefined;
}

const BIOME_WRITE_FLAGS = new Set([
	"--write",
	"--apply",
	"--fix",
	"--write-safe",
	"--apply-safe",
	"--apply-unsafe",
	"--suppress",
]);

const BIOME_OPTS_WITH_VALUE = new Set([
	"--reporter",
	"--reporter-file",
	"--config-path",
	"--config-file",
	"--log-file",
	"--log-path",
	"--reason",
	"--log-level",
	"--log-kind",
	"--max-diagnostics",
	"--diagnostic-level",
	"--colors",
	"--files-max-size",
	"--indent-style",
	"--indent-width",
	"--line-width",
	"--line-ending",
	"--quote-style",
	"--jsx-quote-style",
	"--trailing-comma",
	"--semicolons",
	"--arrow-parentheses",
	"--bracket-spacing",
	"--attribute-position",
	"--bracket-same-line",
	"--vcs-default-branch",
	"--formatter-enabled",
	"--linter-enabled",
	"--assist-enabled",
	"--enabled-rules",
	"--only",
	"--skip",
]);

const PRETTIER_OPTS_WITH_VALUE = new Set([
	"--config",
	"--ignore-path",
	"--parser",
	"--plugin",
	"--plugin-search-dir",
	"--stdin-filepath",
	"--cache-location",
	"--cache-strategy",
	"--log-level",
	"--loglevel",
	"--arrow-parens",
	"--prose-wrap",
	"--quote-props",
	"--trailing-comma",
	"--end-of-line",
	"--html-whitespace-sensitivity",
	"--embedded-language-formatting",
	"--vue-indent-script-and-style",
]);

const OXLINT_FIX_FLAGS = new Set(["--fix", "--fix-suggestions", "--fix-dangerously"]);

const OXLINT_OPTS_WITH_VALUE = new Set([
	"--config",
	"--ignore-pattern",
	"--ignore-path",
	"--format",
	"--max-warnings",
	"--rules",
	"--plugin",
	"--tsconfig",
	"--deny",
	"--allow",
	"--warn",
]);

function devToolMutatesForeignPath(
	cmd: string,
	rest: string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
	currentCwd: string,
	baseCwd: string,
	repoRoot: string | undefined,
	ownWorktreesDir: string | undefined,
): boolean {
	const isForeign = (resolved: string | undefined): boolean =>
		devToolPathIsForeign(resolved, currentCwd, baseCwd, repoRoot, ownWorktreesDir);

	if (cmd === "tsc" || cmd === "tsgo") {
		let noEmit = false;
		let explicitOutput = false;
		const inputIndices: number[] = [];
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!arg) continue;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (!endOpts && arg.startsWith("--")) {
				const eq = arg.indexOf("=");
				const name = eq >= 0 ? arg.slice(0, eq) : arg;
				if (name === "--noEmit") {
					if (eq >= 0) noEmit = arg.slice(eq + 1).toLowerCase() !== "false";
					else if (rest[i + 1] !== undefined && /^(?:true|false)$/i.test(rest[i + 1]!)) {
						noEmit = rest[++i]!.toLowerCase() === "true";
					} else noEmit = true;
					continue;
				}
				const outputOption = resolveTscOutputOption(name);
				if (outputOption) {
					if (outputOption === "--outDir" || outputOption === "--outFile") explicitOutput = true;
					if (outputOption === "--generateTrace") {
						const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
						if (value.consumed) i += 1;
						if (isForeign(value.resolved)) return true;
						continue;
					}
					const value = readDevToolOptionValue(arg, eq, raw, rest, i, ctx);
					if (value.consumed) i += 1;
					if (isForeign(value.resolved)) return true;
					continue;
				}
				if (name === "--project" || (name.length >= 6 && "--project".startsWith(name))) {
					const value = readDevToolOptionValue(arg, eq, raw, rest, i, ctx);
					if (value.consumed) i += 1;
					if (isForeign(value.resolved)) return true;
					continue;
				}
				continue;
			}
			if (!endOpts && arg.startsWith("-") && arg !== "-") {
				if (arg === "-p") {
					const next = rest[i + 1];
					const resolved = next === undefined ? undefined : resolveWordText(raw?.[i + 1], next, ctx);
					if (next !== undefined) i += 1;
					if (isForeign(resolved)) return true;
					continue;
				}
				if (arg.startsWith("-p") && arg.length > 2) {
					const resolvedArg = resolveWordText(raw?.[i], arg, ctx);
					if (resolvedArg === undefined) return true;
					const trimmed = resolvedArg.slice(2);
					if (isForeign(trimmed.startsWith("=") ? trimmed.slice(1) : trimmed)) return true;
					continue;
				}
				continue;
			}
			inputIndices.push(i);
		}
		if (noEmit || explicitOutput) return false;
		for (const idx of inputIndices) {
			if (isForeign(resolveWordText(raw?.[idx], rest[idx]!, ctx))) return true;
		}
		return false;
	}

	if (cmd === "biome") {
		let subcommand: string | undefined;
		let writeMode = false;
		const operandIndices: number[] = [];
		const configPaths: Array<string | undefined> = [];
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!arg && !raw?.[i]?.expanded) continue;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (!endOpts && arg.startsWith("-") && arg !== "-") {
				const eq = arg.indexOf("=");
				const name = eq >= 0 ? arg.slice(0, eq) : arg;
				if (BIOME_WRITE_FLAGS.has(name)) writeMode = true;
				if (name === "--reporter-file" || name === "--log-file" || name === "--log-path") {
					const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
					if (value.consumed) i += 1;
					if (isForeign(value.resolved)) return true;
					continue;
				}
				if (name === "--config-path" || name === "--config-file") {
					const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
					if (value.consumed) i += 1;
					configPaths.push(value.resolved);
					continue;
				}
				if (BIOME_OPTS_WITH_VALUE.has(name) && eq < 0 && i + 1 < rest.length && !rest[i + 1]!.startsWith("-")) i += 1;
				continue;
			}
			if (subcommand === undefined) {
				subcommand = arg;
				continue;
			}
			operandIndices.push(i);
		}
		const writeSubcommand =
			subcommand === "init" ||
			(writeMode && (subcommand === "format" || subcommand === "check" || subcommand === "lint"));
		if (writeSubcommand) {
			for (const idx of operandIndices) {
				if (isForeign(resolveWordText(raw?.[idx], rest[idx]!, ctx))) return true;
			}
		}
		const migrateWrite = subcommand === "migrate" && writeMode;
		if ((migrateWrite || writeSubcommand) && configPaths.length > 0) {
			for (const configPath of configPaths) {
				if (isForeign(configPath)) return true;
			}
		}
		return false;
	}

	if (cmd === "vitest" || cmd === "jest") {
		const isVitest = cmd === "vitest";
		let updateMode = false;
		let endOpts = false;
		const operandIndices: number[] = [];
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!arg && !raw?.[i]?.expanded) continue;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (endOpts || !arg.startsWith("-") || arg === "-") {
				operandIndices.push(i);
				continue;
			}
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (!arg.startsWith("--") && arg.slice(1).includes("u")) updateMode = true;
			if (name === "--update" || name === "--updateSnapshot") {
				updateMode = eq >= 0 ? arg.slice(eq + 1).toLowerCase() !== "false" : true;
				continue;
			}
			if (isVitest) {
				if (arg === "-r") {
					const next = rest[i + 1];
					if (next === undefined || next.startsWith("-")) continue;
					const resolved = resolveWordText(raw?.[i + 1], next, ctx);
					i += 1;
					if (isForeign(resolved)) return true;
					continue;
				}
				if (name === "-r") {
					const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
					if (value.consumed) i += 1;
					if (isForeign(value.resolved)) return true;
					continue;
				}
				if (arg.startsWith("-r") && !arg.startsWith("--") && arg.length > 2) {
					if (isForeign(readAttachedDevToolShortPathValue(arg, raw, i, ctx))) return true;
					continue;
				}
				if (name === "--dir" || name === "--root" || name === "--attachmentsDir" || name === "--attachments-dir") {
					const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
					if (value.consumed) i += 1;
					if (isForeign(value.resolved)) return true;
					continue;
				}
			} else if (name === "--rootDir" || name === "--cacheDirectory") {
				const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
				if (value.consumed) i += 1;
				if (isForeign(value.resolved)) return true;
				continue;
			}
			const writesOutput =
				name === "--outputFile" ||
				name.startsWith("--outputFile.") ||
				name === "--coverage.reportsDirectory" ||
				name === "--coverage.reports-directory" ||
				name === "--coverageDirectory" ||
				name === "--reportsDirectory";
			if (!writesOutput) continue;
			const value = readDevToolOptionValue(arg, eq, raw, rest, i, ctx);
			if (value.consumed) i += 1;
			if (isForeign(value.resolved)) return true;
		}
		if (updateMode) {
			for (const idx of operandIndices) {
				if (isForeign(resolveWordText(raw?.[idx], rest[idx]!, ctx))) return true;
			}
		}
		return false;
	}

	if (cmd === "eslint") {
		let fixMode = false;
		const operandIndices: number[] = [];
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!arg) continue;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (!endOpts && arg.startsWith("-") && arg !== "-") {
				const eq = arg.indexOf("=");
				const name = eq >= 0 ? arg.slice(0, eq) : arg;
				if (name === "--fix") fixMode = true;
				if (name === "--cache-location") {
					const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
					if (value.consumed) i += 1;
					if (isForeign(value.resolved)) return true;
				} else if (name === "-o" || name === "--output-file") {
					const value = readDevToolOptionValue(arg, eq, raw, rest, i, ctx);
					if (value.consumed) i += 1;
					if (isForeign(value.resolved)) return true;
				} else if (arg.startsWith("-o") && arg.length > 2 && !arg.startsWith("--")) {
					const resolvedArg = resolveWordText(raw?.[i], arg, ctx);
					if (resolvedArg === undefined) return true;
					if (isForeign(resolvedArg.slice(2))) return true;
				}
				continue;
			}
			operandIndices.push(i);
		}
		if (!fixMode) return false;
		for (const idx of operandIndices) {
			if (isForeign(resolveWordText(raw?.[idx], rest[idx]!, ctx))) return true;
		}
		return false;
	}

	if (cmd === "prettier") {
		let writeMode = false;
		const operandIndices: number[] = [];
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!arg) continue;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (!endOpts && arg.startsWith("-") && arg !== "-") {
				const eq = arg.indexOf("=");
				const name = eq >= 0 ? arg.slice(0, eq) : arg;
				if (arg === "--write" || (!arg.startsWith("--") && arg.slice(1).includes("w"))) writeMode = true;
				if (name === "--cache-location") {
					const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
					if (value.consumed) i += 1;
					if (isForeign(value.resolved)) return true;
				} else if (PRETTIER_OPTS_WITH_VALUE.has(name) && eq < 0 && i + 1 < rest.length) {
					i += 1;
				}
				continue;
			}
			operandIndices.push(i);
		}
		if (!writeMode) return false;
		for (const idx of operandIndices) {
			if (isForeign(resolveWordText(raw?.[idx], rest[idx]!, ctx))) return true;
		}
		return false;
	}

	if (cmd === "oxlint") {
		let fixMode = false;
		const operandIndices: number[] = [];
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!arg) continue;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (!endOpts && arg.startsWith("-") && arg !== "-") {
				const eq = arg.indexOf("=");
				const name = eq >= 0 ? arg.slice(0, eq) : arg;
				if (OXLINT_FIX_FLAGS.has(name)) fixMode = true;
				if (OXLINT_OPTS_WITH_VALUE.has(name) && eq < 0 && i + 1 < rest.length) i += 1;
				continue;
			}
			operandIndices.push(i);
		}
		if (!fixMode) return false;
		for (const idx of operandIndices) {
			if (isForeign(resolveWordText(raw?.[idx], rest[idx]!, ctx))) return true;
		}
		return false;
	}

	if (cmd === "esbuild") {
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!arg) continue;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (endOpts || !arg.startsWith("-") || arg === "-") continue;
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (name === "--outfile" || name === "--outdir" || name === "--metafile" || name === "--outbase") {
				const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
				if (value.consumed) i += 1;
				if (isForeign(value.resolved)) return true;
			}
		}
		return false;
	}

	if (cmd === "rollup") {
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!arg) continue;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (endOpts || !arg.startsWith("-") || arg === "-") continue;
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (name === "-o" || name === "--file" || name === "-d" || name === "--dir") {
				const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
				if (value.consumed) i += 1;
				if (isForeign(value.resolved)) return true;
				continue;
			}
			if (name === "-c" || name === "--config") {
				if (eq >= 0) {
					const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
					if (isForeign(value.resolved)) return true;
				} else if (rest[i + 1] !== undefined && !rest[i + 1]!.startsWith("-")) {
					const resolved = resolveWordText(raw?.[i + 1], rest[i + 1]!, ctx);
					i += 1;
					if (isForeign(resolved)) return true;
				}
				continue;
			}
			if (
				eq < 0 &&
				arg.length > 2 &&
				!arg.startsWith("--") &&
				(arg.startsWith("-o") || arg.startsWith("-d") || arg.startsWith("-c"))
			) {
				if (isForeign(readAttachedDevToolShortPathValue(arg, raw, i, ctx))) return true;
			}
		}
		return false;
	}

	if (cmd === "webpack" || cmd === "webpack-cli") {
		const webpackOutputFilenameIsUnsafe = (resolved: string | undefined): boolean => {
			if (resolved === undefined) return true;
			if (resolved.includes("..")) return true;
			if (isForeign(resolved)) return true;
			if (!isAbsolute(resolved)) return false;
			const ownRoot = resolve(baseCwd);
			const abs = resolve(resolved);
			return abs !== ownRoot && !abs.startsWith(`${ownRoot}/`);
		};
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!arg) continue;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (endOpts || !arg.startsWith("-") || arg === "-") continue;
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			const isOutputFilenameOption =
				name === "--output-filename" ||
				(name.startsWith("--output-") && name.endsWith("-filename"));
			if (isOutputFilenameOption) {
				const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
				if (value.consumed) i += 1;
				if (webpackOutputFilenameIsUnsafe(value.resolved)) return true;
				continue;
			}
			if (
				name === "--output-path" ||
				name === "--output" ||
				name === "-o" ||
				name === "--config" ||
				name === "-c"
			) {
				const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
				if (value.consumed) i += 1;
				if (isForeign(value.resolved)) return true;
				continue;
			}
			if (eq < 0 && arg.length > 2 && !arg.startsWith("--") && (arg.startsWith("-o") || arg.startsWith("-c"))) {
				if (isForeign(readAttachedDevToolShortPathValue(arg, raw, i, ctx))) return true;
			}
		}
		return false;
	}

	if (cmd === "swc") {
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!arg) continue;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (endOpts || !arg.startsWith("-") || arg === "-") continue;
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (
				name === "-o" ||
				name === "--out-file" ||
				name === "-d" ||
				name === "--out-dir" ||
				name === "-c" ||
				name === "--config-file" ||
				name === "--config" ||
				name === "-C"
			) {
				const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
				if (value.consumed) i += 1;
				if (isForeign(value.resolved)) return true;
				continue;
			}
			if (
				eq < 0 &&
				arg.length > 2 &&
				!arg.startsWith("--") &&
				(arg.startsWith("-o") || arg.startsWith("-d") || arg.startsWith("-c") || arg.startsWith("-C"))
			) {
				if (isForeign(readAttachedDevToolShortPathValue(arg, raw, i, ctx))) return true;
			}
		}
		return false;
	}

	if (cmd === "babel") {
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!arg) continue;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (endOpts || !arg.startsWith("-") || arg === "-") continue;
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (name === "-o" || name === "--out-file" || name === "-d" || name === "--out-dir") {
				const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
				if (value.consumed) i += 1;
				if (isForeign(value.resolved)) return true;
				continue;
			}
			if (eq < 0 && arg.length > 2 && !arg.startsWith("--") && (arg.startsWith("-o") || arg.startsWith("-d"))) {
				if (isForeign(readAttachedDevToolShortPathValue(arg, raw, i, ctx))) return true;
			}
		}
		return false;
	}

	if (cmd === "stylelint") {
		const optsWithValue = new Set([
			"--config",
			"-c",
			"--config-basedir",
			"--custom-formatter",
			"--formatter",
			"--ignore-pattern",
			"--ignore-path",
			"--stdin-filename",
			"--max-warnings",
			"--cache-strategy",
		]);
		let fixMode = false;
		const operandIndices: number[] = [];
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (!endOpts && arg.startsWith("-") && arg !== "-") {
				const eq = arg.indexOf("=");
				const name = eq >= 0 ? arg.slice(0, eq) : arg;
				if (name === "--fix") fixMode = true;
				if (name === "--output-file" || name === "-o" || name === "--cache-location") {
					const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
					if (value.consumed) i += 1;
					if (isForeign(value.resolved)) return true;
					continue;
				}
				if (eq < 0 && arg.length > 2 && !arg.startsWith("--") && arg.startsWith("-o")) {
					if (isForeign(readAttachedDevToolShortPathValue(arg, raw, i, ctx))) return true;
					continue;
				}
				if (optsWithValue.has(name) && eq < 0 && i + 1 < rest.length) i += 1;
				continue;
			}
			operandIndices.push(i);
		}
		if (!fixMode) return false;
		for (const idx of operandIndices) {
			if (isForeign(resolveWordText(raw?.[idx], rest[idx]!, ctx))) return true;
		}
		return false;
	}

	if (
		cmd === "markdownlint" ||
		cmd === "markdownlint.exe" ||
		cmd === "markdownlint-cli2" ||
		cmd === "markdownlint-cli2.exe"
	) {
		const optsWithValue = new Set(["--config", "-c", "--ignore", "-i", "--ignore-path", "--rules", "-r", "--rulesdir"]);
		let fixMode = false;
		const operandIndices: number[] = [];
		let endOpts = false;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (!endOpts && arg.startsWith("-") && arg !== "-") {
				const eq = arg.indexOf("=");
				const name = eq >= 0 ? arg.slice(0, eq) : arg;
				if (name === "--fix") fixMode = true;
				if (name === "--output" || name === "-o") {
					const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
					if (value.consumed) i += 1;
					if (isForeign(value.resolved)) return true;
					continue;
				}
				if (eq < 0 && arg.length > 2 && !arg.startsWith("--") && arg.startsWith("-o")) {
					if (isForeign(readAttachedDevToolShortPathValue(arg, raw, i, ctx))) return true;
					continue;
				}
				if (optsWithValue.has(name) && eq < 0 && i + 1 < rest.length) i += 1;
				continue;
			}
			operandIndices.push(i);
		}
		if (!fixMode) return false;
		for (const idx of operandIndices) {
			if (isForeign(resolveWordText(raw?.[idx], rest[idx]!, ctx))) return true;
		}
		return false;
	}

	if (cmd === "vite") {
		const optsWithValue = new Set([
			"--base",
			"--mode",
			"-m",
			"--host",
			"-H",
			"--port",
			"-p",
			"--filter",
			"-f",
			"--logLevel",
			"-l",
			"--assetsDir",
			"--sourcemap",
			"--minify",
			"--target",
			"--configLoader",
			"--app",
			"--debug",
			"-d",
		]);
		const viteSubcommands = new Set(["build", "dev", "optimize", "preview"]);
		let endOpts = false;
		const outDirs: Array<string | undefined> = [];
		const configs: Array<string | undefined> = [];
		const optionRoots: Array<string | undefined> = [];
		const positionals: Array<{ text: string; resolved: string | undefined }> = [];
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!arg && !raw?.[i]?.expanded) continue;
			if (!endOpts && arg === "--") {
				endOpts = true;
				continue;
			}
			if (!endOpts && arg.startsWith("-") && arg !== "-") {
				const eq = arg.indexOf("=");
				const name = eq >= 0 ? arg.slice(0, eq) : arg;
				if (name === "--outDir") {
					const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
					if (value.consumed) i += 1;
					outDirs.push(value.resolved);
					continue;
				}
				if (name === "--root" || name === "-r") {
					const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
					if (value.consumed) i += 1;
					optionRoots.push(value.resolved);
					continue;
				}
				if (name === "--config" || name === "-c") {
					const value = readDevToolRequiredPathValue(arg, eq, raw, rest, i, ctx);
					if (value.consumed) i += 1;
					configs.push(value.resolved);
					continue;
				}
				if (eq < 0 && arg.length > 2 && !arg.startsWith("--") && arg.startsWith("-c")) {
					configs.push(readAttachedDevToolShortPathValue(arg, raw, i, ctx));
					continue;
				}
				if (eq < 0 && arg.length > 2 && !arg.startsWith("--") && arg.startsWith("-r")) {
					optionRoots.push(readAttachedDevToolShortPathValue(arg, raw, i, ctx));
					continue;
				}
				if (optsWithValue.has(name) && eq < 0 && rest[i + 1] !== undefined && !rest[i + 1]!.startsWith("-")) i += 1;
				continue;
			}
			positionals.push({ text: arg, resolved: resolveWordText(raw?.[i], arg, ctx) });
		}
		const first = positionals[0];
		const firstText = first?.resolved ?? first?.text;
		const hasKnownSubcommand = firstText !== undefined && viteSubcommands.has(firstText);
		const subcommand = hasKnownSubcommand ? firstText : undefined;
		const positionalRoot = hasKnownSubcommand ? positionals[1] : first;
		const explicitRoots: Array<string | undefined> = [...optionRoots];
		if (positionalRoot) explicitRoots.push(positionalRoot.resolved);
		for (const root of explicitRoots) {
			if (isForeign(root)) return true;
		}
		const primaryRoot = positionalRoot ? positionalRoot.resolved : optionRoots.at(-1);
		const effectiveRoot = primaryRoot ?? currentCwd;
		const rootAbs = isAbsolute(effectiveRoot) ? effectiveRoot : resolve(currentCwd, effectiveRoot);
		if (subcommand === "build") {
			if (isForeign(resolve(rootAbs, "dist"))) return true;
			for (const path of outDirs) {
				if (path === undefined || path.trim() === "") return true;
				const resolvedOutDir = isAbsolute(path) ? path : resolve(rootAbs, path);
				if (isForeign(resolvedOutDir)) return true;
			}
			for (const path of configs) if (isForeign(path)) return true;
		} else if (subcommand === "dev" || subcommand === "optimize" || subcommand === undefined) {
			if (isForeign(resolve(rootAbs, "node_modules", ".vite"))) return true;
		}
		return false;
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

function resolveOptionTarget(
	rawWord: ShellWord | undefined,
	fallback: string,
	ctx: ShellVarContext | undefined,
	prefixLength: number,
): ResolvedOptionTarget {
	const resolved = resolveWordText(rawWord, fallback, ctx);
	if (resolved === undefined) return { unresolved: true };
	return { unresolved: false, value: resolved.slice(prefixLength) };
}

interface CommandOptionSpec {
	shortValueChars: ReadonlySet<string>;
	longValueOpts?: ReadonlySet<string>;
	resolveLongOption?: (name: string) => string | undefined;
}

const UNIQ_LONG_OPTION_PREFIX_MIN = new Map<string, number>([
	["--skip-fields", 8],
	["--skip-chars", 8],
	["--check-chars", 4],
]);

const ICONV_LONG_OPTION_PREFIX_MIN = new Map<string, number>([
	["--from-code", 3],
	["--to-code", 3],
	["--output", 3],
]);

const SHUF_LONG_OPTION_PREFIX_MIN = new Map<string, number>([
	["--input-range", 3],
	["--head-count", 5],
	["--output", 3],
	["--random-source", 11],
]);

const TREE_LONG_OPTION_PREFIX_MIN = new Map<string, number>([["--output", 3]]);

function resolveLongOptionPrefix(
	name: string,
	prefixMinimums: ReadonlyMap<string, number>,
): string | undefined {
	for (const [canonical, minPrefixLength] of prefixMinimums) {
		if (matchLongOptionPrefixName(name, canonical, minPrefixLength)) return canonical;
	}
	return undefined;
}

const UNIQ_OPTION_SPEC: CommandOptionSpec = {
	shortValueChars: new Set(["f", "s", "w"]),
	longValueOpts: new Set(["--skip-fields", "--skip-chars", "--check-chars"]),
	resolveLongOption: (name) => resolveLongOptionPrefix(name, UNIQ_LONG_OPTION_PREFIX_MIN),
};

const XXD_OPTION_SPEC: CommandOptionSpec = {
	shortValueChars: new Set(["c", "g", "l", "n", "o", "R", "s"]),
};

const ICONV_OPTION_SPEC: CommandOptionSpec = {
	shortValueChars: new Set(["f", "t", "o"]),
	longValueOpts: new Set(["--from-code", "--to-code", "--output"]),
	resolveLongOption: (name) => resolveLongOptionPrefix(name, ICONV_LONG_OPTION_PREFIX_MIN),
};

const SHUF_OPTION_SPEC: CommandOptionSpec = {
	shortValueChars: new Set(["i", "n", "o"]),
	longValueOpts: new Set(["--input-range", "--head-count", "--output", "--random-source"]),
	resolveLongOption: (name) => resolveLongOptionPrefix(name, SHUF_LONG_OPTION_PREFIX_MIN),
};

const TREE_OPTION_SPEC: CommandOptionSpec = {
	shortValueChars: new Set(["o", "P", "I", "L", "H", "T"]),
	longValueOpts: new Set(["--output"]),
	resolveLongOption: (name) => resolveLongOptionPrefix(name, TREE_LONG_OPTION_PREFIX_MIN),
};

const GPG_OPTION_SPEC: CommandOptionSpec = {
	shortValueChars: new Set(["o", "r", "u", "z", "R"]),
	longValueOpts: new Set([
		"--output",
		"--options",
		"--log-file",
		"--default-key",
		"--encrypt-to",
		"--group",
		"--recipient",
		"--recipient-file",
		"--hidden-recipient",
		"--hidden-recipient-file",
		"--local-user",
		"--sender",
		"--homedir",
		"--keyring",
		"--secret-keyring",
		"--trustdb-name",
		"--keyserver",
		"--keyserver-options",
		"--passphrase",
		"--passphrase-file",
		"--passphrase-fd",
		"--pinentry-mode",
		"--status-fd",
		"--comment",
		"--compress-algo",
		"--compress-level",
		"--cipher-algo",
		"--digest-algo",
		"--cert-digest-algo",
		"--s2k-cipher-algo",
		"--s2k-digest-algo",
		"--s2k-mode",
		"--s2k-count",
		"--set-filename",
		"--default-recipient",
		"--trust-model",
	]),
	resolveLongOption: resolveGpgLongOption,
};

const YQ_LONG_OPTION_PREFIX_MIN = new Map<string, number>([
	["--buffer-size", 4],
	["--indent", 5],
	["--line-length", 4],
	["--output-format", 4],
	["--input-format", 8],
	["--split-exp", 4],
	["--csv-separator", 4],
]);

const YQ_OPTION_SPEC: CommandOptionSpec = {
	shortValueChars: new Set(["B", "I", "l", "o", "p", "s"]),
	longValueOpts: new Set([
		"--buffer-size",
		"--indent",
		"--line-length",
		"--output-format",
		"--input-format",
		"--split-exp",
		"--csv-separator",
	]),
	resolveLongOption: (name) => resolveLongOptionPrefix(name, YQ_LONG_OPTION_PREFIX_MIN),
};

const GPG_IMPLICIT_OUTPUT_SHORT_FLAGS = new Set(["b", "s", "e", "c"]);

const GPG_IMPLICIT_OUTPUT_LONG_FLAGS = new Set([
	"--detach-sign",
	"--sign",
	"--clearsign",
	"--clear-sign",
	"--encrypt",
	"--symmetric",
]);

const GPG_LONG_OPTION_PREFIX_MIN = new Map<string, number>([
	["--output", 4],
	["--options", 5],
	["--log-file", 7],
	["--default-key", 13],
	["--encrypt-to", 12],
	["--group", 4],
	["--recipient", 11],
	["--recipient-file", 12],
	["--hidden-recipient", 18],
	["--hidden-recipient-file", 19],
	["--local-user", 7],
	["--sender", 7],
	["--homedir", 5],
	["--keyring", 6],
	["--secret-keyring", 5],
	["--trustdb-name", 8],
	["--keyserver", 11],
	["--keyserver-options", 12],
	["--passphrase", 12],
	["--passphrase-file", 15],
	["--passphrase-fd", 15],
	["--pinentry-mode", 4],
	["--status-fd", 11],
	["--comment", 7],
	["--compress-algo", 12],
	["--compress-level", 12],
	["--cipher-algo", 4],
	["--digest-algo", 5],
	["--cert-digest-algo", 8],
	["--s2k-cipher-algo", 8],
	["--s2k-digest-algo", 7],
	["--s2k-mode", 7],
	["--s2k-count", 8],
	["--set-filename", 11],
	["--default-recipient", 19],
	["--trust-model", 8],
	["--detach-sign", 5],
	["--sign", 6],
	["--clearsign", 4],
	["--clear-sign", 4],
	["--encrypt", 9],
	["--symmetric", 4],
]);

function resolveGpgLongOption(name: string): string | undefined {
	for (const [canonical, minPrefixLength] of GPG_LONG_OPTION_PREFIX_MIN) {
		if (matchLongOptionPrefixName(name, canonical, minPrefixLength)) return canonical;
	}
	return undefined;
}

const OPENSSL_WRITE_FILE_OPTIONS = new Set(["-out", "-keyout", "-CAserial", "-writerand", "--writerand"]);

function parseCommandArgs(
	rest: readonly string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
	spec: CommandOptionSpec,
): ParsedCommandArgs {
	const options: ParsedOptionOccurrence[] = [];
	const positionals: ResolvedOptionTarget[] = [];
	let endOpts = false;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (!endOpts && arg.startsWith("--") && arg.length > 2) {
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			const canonicalName = spec.resolveLongOption?.(name) ?? name;
			if (eq >= 0) {
				options.push({
					kind: "long",
					name: canonicalName,
					value: resolveOptionTarget(raw?.[i], arg, ctx, eq + 1),
				});
				continue;
			}
			if (spec.longValueOpts?.has(canonicalName)) {
				const next = rest[i + 1];
				if (next !== undefined) {
					options.push({
						kind: "long",
						name: canonicalName,
						value: resolveOptionTarget(raw?.[i + 1], next, ctx, 0),
					});
					i += 1;
				} else {
					options.push({ kind: "long", name: canonicalName });
				}
				continue;
			}
			options.push({ kind: "long", name: canonicalName });
			continue;
		}
		if (!endOpts && arg.startsWith("-") && arg !== "-") {
			let consumedNext = false;
			for (let pos = 1; pos < arg.length; pos++) {
				const ch = arg[pos]!;
				if (!spec.shortValueChars.has(ch)) {
					options.push({ kind: "short", name: ch });
					continue;
				}
				const attached = arg.slice(pos + 1);
				if (attached.length > 0) {
					options.push({
						kind: "short",
						name: ch,
						value: resolveOptionTarget(raw?.[i], arg, ctx, pos + 1),
					});
				} else {
					const next = rest[i + 1];
					if (next !== undefined) {
						options.push({
							kind: "short",
							name: ch,
							value: resolveOptionTarget(raw?.[i + 1], next, ctx, 0),
						});
						consumedNext = true;
					} else {
						options.push({ kind: "short", name: ch });
					}
				}
				break;
			}
			if (consumedNext) i += 1;
			continue;
		}
		positionals.push(resolveOptionTarget(raw?.[i], arg, ctx, 0));
	}
	return { options, positionals };
}

function secondPositionalOutputTarget(
	rest: readonly string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
	spec: CommandOptionSpec,
): ResolvedOptionTarget | undefined {
	return parseCommandArgs(rest, raw, ctx, spec).positionals[1];
}

const SCP_SHORT_OPTS_WITH_VALUE = new Set(["c", "D", "F", "i", "J", "l", "o", "P", "S"]);

function scpDestinationPath(rest: string[]): string | undefined {
	const positionals: string[] = [];
	let endOpts = false;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (!endOpts && arg.startsWith("-") && arg !== "-") {
			for (let j = 1; j < arg.length; j++) {
				if (!SCP_SHORT_OPTS_WITH_VALUE.has(arg[j]!)) continue;
				if (j === arg.length - 1) i += 1;
				break;
			}
			continue;
		}
		positionals.push(arg);
	}
	return positionals.length >= 2 ? positionals[positionals.length - 1] : undefined;
}

function isScpRemotePath(path: string): boolean {
	if (/^[A-Za-z]:[\\/]/.test(path)) return false;
	const colon = path.indexOf(":");
	if (colon <= 0) return false;
	const host = path.slice(0, colon);
	return !host.includes("/") && !host.includes("\\");
}

function simpleOutputOptionTargets(
	rest: readonly string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
	spec: CommandOptionSpec,
): ResolvedOptionTarget[] {
	const targets: ResolvedOptionTarget[] = [];
	for (const option of parseCommandArgs(rest, raw, ctx, spec).options) {
		if (!option.value) continue;
		if (
			(option.kind === "short" && option.name === "o") ||
			(option.kind === "long" && option.name === "--output")
		) {
			targets.push(option.value);
		}
	}
	return targets;
}

const GIT_CONFIG_READ_ACTIONS = new Set([
	"--get",
	"--get-all",
	"--get-regexp",
	"--get-urlmatch",
	"--get-color",
	"--get-colorbool",
	"--list",
	"-l",
]);

const GIT_CONFIG_WRITE_ACTIONS = new Set([
	"--add",
	"--unset",
	"--unset-all",
	"--replace-all",
	"--rename-section",
	"--remove-section",
	"--edit",
	"-e",
]);

const GIT_CONFIG_OPTIONS_WITH_VALUE = new Set(["--blob", "--type", "--default", "--comment"]);

function parseGitConfigArgs(
	args: string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
): { fileTargets: ResolvedOptionTarget[]; readOnly: boolean } {
	const fileTargets: ResolvedOptionTarget[] = [];
	let endOpts = false;
	let positionals = 0;
	let hasReadAction = false;
	let hasWriteAction = false;
	let malformed = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (!endOpts && arg.startsWith("-") && arg !== "-") {
			if (arg === "-f") {
				const next = args[i + 1];
				if (next !== undefined) {
					fileTargets.push(resolveOptionTarget(raw?.[i + 1], next, ctx, 0));
					i += 1;
				} else {
					fileTargets.push({ unresolved: true });
					malformed = true;
				}
				continue;
			}
			const fileOption = matchLongOptionPrefix(arg, "--file", 5);
			if (fileOption.matched) {
				if (fileOption.takesNext) {
					const next = args[i + 1];
					if (next !== undefined) {
						fileTargets.push(resolveOptionTarget(raw?.[i + 1], next, ctx, 0));
						i += 1;
					} else {
						fileTargets.push({ unresolved: true });
						malformed = true;
					}
				} else if (fileOption.value !== undefined) {
					fileTargets.push(resolveOptionTarget(raw?.[i], arg, ctx, arg.indexOf("=") + 1));
				}
				continue;
			}
			if (arg.startsWith("-f") && arg.length > 2) {
				fileTargets.push(resolveOptionTarget(raw?.[i], arg, ctx, 2));
				continue;
			}
			if (GIT_CONFIG_READ_ACTIONS.has(arg)) {
				hasReadAction = true;
				continue;
			}
			if (GIT_CONFIG_WRITE_ACTIONS.has(arg)) {
				hasWriteAction = true;
				continue;
			}
			if (GIT_CONFIG_OPTIONS_WITH_VALUE.has(arg)) {
				i += 1;
				continue;
			}
			continue;
		}
		positionals += 1;
	}
	return {
		fileTargets,
		readOnly: !hasWriteAction && !malformed && (hasReadAction || positionals <= 1),
	};
}

function parseGitCredentialStoreArgs(
	args: string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
): { fileTargets: ResolvedOptionTarget[]; action?: string } {
	const fileTargets: ResolvedOptionTarget[] = [];
	let endOpts = false;
	let action: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (!endOpts && arg.startsWith("-") && arg !== "-") {
			if (arg === "-f") {
				const next = args[i + 1];
				if (next !== undefined) {
					fileTargets.push(resolveOptionTarget(raw?.[i + 1], next, ctx, 0));
					i += 1;
				} else {
					fileTargets.push({ unresolved: true });
				}
				continue;
			}
			const fileOption = matchLongOptionPrefix(arg, "--file", 3);
			if (fileOption.matched) {
				if (fileOption.takesNext) {
					const next = args[i + 1];
					if (next !== undefined) {
						fileTargets.push(resolveOptionTarget(raw?.[i + 1], next, ctx, 0));
						i += 1;
					} else {
						fileTargets.push({ unresolved: true });
					}
				} else if (fileOption.value !== undefined) {
					fileTargets.push(resolveOptionTarget(raw?.[i], arg, ctx, arg.indexOf("=") + 1));
				}
				continue;
			}
			if (arg.startsWith("-f") && arg.length > 2) {
				fileTargets.push(resolveOptionTarget(raw?.[i], arg, ctx, 2));
				continue;
			}
			continue;
		}
		if (action === undefined) action = arg;
	}
	return { fileTargets, action };
}

function parseGitCheckoutIndexPrefixTargets(
	args: string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
): ResolvedOptionTarget[] {
	const targets: ResolvedOptionTarget[] = [];
	let endOpts = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (!endOpts && arg.startsWith("-") && arg !== "-") {
			const prefixOption = matchLongOptionPrefix(arg, "--prefix", 4);
			if (prefixOption.matched) {
				if (prefixOption.takesNext) {
					const next = args[i + 1];
					if (next !== undefined) {
						targets.push(resolveOptionTarget(raw?.[i + 1], next, ctx, 0));
						i += 1;
					} else {
						targets.push({ unresolved: true });
					}
				} else if (prefixOption.value !== undefined) {
					targets.push(resolveOptionTarget(raw?.[i], arg, ctx, arg.indexOf("=") + 1));
				}
				continue;
			}
			continue;
		}
	}
	return targets;
}

function gitPathOptionTargetsHitForeign(
	targets: readonly ResolvedOptionTarget[],
	gitCwd: string,
	unresolvedTargetDir: boolean,
	currentCwd: string,
	baseCwd: string,
	repoRoot: string | undefined,
	ownWorktreesDir: string | undefined,
): boolean {
	if (targets.length === 0) return false;
	if (unresolvedTargetDir || gitCwd === CWD_UNKNOWN) return true;
	for (const target of targets) {
		if (target.unresolved) return true;
		if (target.value === undefined) continue;
		const resolved = isAbsolute(target.value)
			? target.value
			: resolve(gitCwd, target.value);
		if (isForeignRepoPath(resolved, currentCwd, baseCwd, repoRoot, ownWorktreesDir))
			return true;
	}
	return false;
}

function gitOutputOptionTargets(
	sub: string | undefined,
	args: string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
): ResolvedOptionTarget[] {
	const lower = sub?.toLowerCase();
	if (
		lower !== "archive" &&
		lower !== "diff" &&
		lower !== "show" &&
		lower !== "log" &&
		lower !== "format-patch" &&
		lower !== "fast-export" &&
		lower !== "fast-import"
	) {
		return [];
	}
	const targets: ResolvedOptionTarget[] = [];
	let endOpts = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (endOpts) continue;
		let outputOption: DirOptionMatch = matchLongOptionPrefix(arg, "--output", 5);
		if (!outputOption.matched && lower !== "archive") {
			outputOption = matchLongOptionPrefix(arg, "--output-directory", 5);
		}
		if (!outputOption.matched && (lower === "fast-export" || lower === "fast-import")) {
			outputOption = matchLongOptionPrefix(arg, "--export-marks", 5);
			if (!outputOption.matched) {
				outputOption = matchLongOptionPrefix(arg, "--export-pack-edges", 5);
			}
		}
		if (outputOption.matched) {
			if (outputOption.takesNext) {
				const next = args[i + 1];
				if (next !== undefined) {
					targets.push(resolveOptionTarget(raw?.[i + 1], next, ctx, 0));
					i += 1;
				}
			} else if (outputOption.value !== undefined) {
				targets.push(resolveOptionTarget(raw?.[i], arg, ctx, arg.indexOf("=") + 1));
			}
			continue;
		}
		if (arg === "-o") {
			const next = args[i + 1];
			if (next !== undefined) {
				targets.push(resolveOptionTarget(raw?.[i + 1], next, ctx, 0));
				i += 1;
			}
			continue;
		}
		if (arg.startsWith("-o") && arg.length > 2) {
			targets.push(resolveOptionTarget(raw?.[i], arg, ctx, 2));
		}
	}
	return targets;
}

const GIT_INIT_LONG_OPTIONS_WITH_VALUE = new Map<string, number>([
	["--template", 3],
	["--separate-git-dir", 4],
	["--object-format", 3],
	["--ref-format", 3],
	["--initial-branch", 3],
]);

function gitInitTargetDirectories(
	args: string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
): ResolvedOptionTarget[] {
	const targets: ResolvedOptionTarget[] = [];
	let endOpts = false;
	let directorySeen = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (!endOpts && arg.startsWith("-") && arg !== "-") {
			if (arg === "-b") {
				i += 1;
				continue;
			}
			for (const [canonical, minPrefixLength] of GIT_INIT_LONG_OPTIONS_WITH_VALUE) {
				const option = matchLongOptionPrefix(arg, canonical, minPrefixLength);
				if (!option.matched) continue;
				if (canonical === "--separate-git-dir") {
					if (option.takesNext) {
						const next = args[i + 1];
						if (next !== undefined) {
							targets.push(resolveOptionTarget(raw?.[i + 1], next, ctx, 0));
							i += 1;
						} else {
							targets.push({ unresolved: true });
						}
					} else if (option.value !== undefined) {
						targets.push(
							resolveOptionTarget(raw?.[i], arg, ctx, arg.indexOf("=") + 1),
						);
					}
				} else if (option.takesNext) {
					i += 1;
				}
				break;
			}
			continue;
		}
		if (!directorySeen) {
			directorySeen = true;
			targets.push(resolveOptionTarget(raw?.[i], arg, ctx, 0));
		}
	}
	return targets;
}

function gitBundleCreateTarget(
	args: string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
): ResolvedOptionTarget | undefined {
	let actionIdx = -1;
	let endOpts = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (!endOpts && arg.startsWith("-")) continue;
		actionIdx = i;
		break;
	}
	if (actionIdx < 0 || args[actionIdx]!.toLowerCase() !== "create") return undefined;
	endOpts = false;
	for (let i = actionIdx + 1; i < args.length; i++) {
		const arg = args[i]!;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (!endOpts && arg.startsWith("-")) continue;
		return resolveOptionTarget(raw?.[i], arg, ctx, 0);
	}
	return undefined;
}

const CURL_SHORT_OPTS_WITH_ARG = new Set([
	"A", "b", "c", "C", "d", "D", "e", "E", "F", "H", "K", "m", "P", "Q", "r", "t", "T", "u", "U", "w", "x", "X", "y", "Y", "z",
]);

const CURL_LONG_OUTPUT_OPTIONS = new Set([
	"--output",
	"--output-dir",
	"--dump-header",
	"--cookie-jar",
	"--trace",
	"--trace-ascii",
	"--libcurl",
	"--stderr",
	"--etag-save",
	"--hsts",
	"--alt-svc",
]);

function curlOutputTargets(
	rest: string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
): ResolvedOptionTarget[] {
	const targets: ResolvedOptionTarget[] = [];
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (arg === "--") break;
		if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (CURL_LONG_OUTPUT_OPTIONS.has(name) || matchLongOptionPrefix(arg, "--alt-svc", 5).matched) {
				if (eq >= 0) {
					targets.push(resolveOptionTarget(raw?.[i], arg, ctx, eq + 1));
				} else {
					const next = rest[i + 1];
					if (next !== undefined) {
						targets.push(resolveOptionTarget(raw?.[i + 1], next, ctx, 0));
						i += 1;
					}
				}
			}
			continue;
		}
		if (!arg.startsWith("-") || arg === "-") continue;
		const chars = arg.slice(1);
		for (let j = 0; j < chars.length; j++) {
			const ch = chars[j]!;
			if (ch === "o" || ch === "D" || ch === "c") {
				const attached = chars.slice(j + 1);
				if (attached) {
					targets.push(resolveOptionTarget(raw?.[i], arg, ctx, j + 2));
				} else if (i + 1 < rest.length) {
					targets.push(resolveOptionTarget(raw?.[i + 1], rest[i + 1]!, ctx, 0));
					i += 1;
				}
				break;
			}
			if (CURL_SHORT_OPTS_WITH_ARG.has(ch)) break;
		}
	}
	return targets;
}

const WGET_SHORT_OPTS_WITH_ARG = new Set([
	"a", "e", "i", "o", "t", "T", "w", "Q", "U", "l", "A", "R", "D", "I", "X", "B",
]);

const WGET_LONG_OUTPUT_OPTIONS: readonly { canonical: string; minPrefixLength: number }[] = [
	{ canonical: "--output-document", minPrefixLength: 10 },
	{ canonical: "--output-file", minPrefixLength: 10 },
	{ canonical: "--directory-prefix", minPrefixLength: 4 },
	{ canonical: "--append-output", minPrefixLength: 4 },
	{ canonical: "--save-cookies", minPrefixLength: 8 },
	{ canonical: "--warc-file", minPrefixLength: 8 },
];

function wgetOutputTargets(
	rest: string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
): ResolvedOptionTarget[] {
	const targets: ResolvedOptionTarget[] = [];
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (arg === "--") break;
		if (arg.startsWith("--")) {
			let wgetOption: DirOptionMatch = { matched: false };
			for (const option of WGET_LONG_OUTPUT_OPTIONS) {
				wgetOption = matchLongOptionPrefix(arg, option.canonical, option.minPrefixLength);
				if (wgetOption.matched) break;
			}
			if (wgetOption.matched) {
				if (wgetOption.takesNext) {
					const next = rest[i + 1];
					if (next !== undefined) {
						targets.push(resolveOptionTarget(raw?.[i + 1], next, ctx, 0));
						i += 1;
					}
				} else if (wgetOption.value !== undefined) {
					targets.push(resolveOptionTarget(raw?.[i], arg, ctx, arg.indexOf("=") + 1));
				}
			}
			continue;
		}
		if (!arg.startsWith("-") || arg === "-") continue;
		const chars = arg.slice(1);
		for (let j = 0; j < chars.length; j++) {
			const ch = chars[j]!;
			if (ch === "O" || ch === "P" || ch === "o" || ch === "a") {
				const attached = chars.slice(j + 1);
				if (attached) {
					targets.push(resolveOptionTarget(raw?.[i], arg, ctx, j + 2));
				} else if (i + 1 < rest.length) {
					targets.push(resolveOptionTarget(raw?.[i + 1], rest[i + 1]!, ctx, 0));
					i += 1;
				}
				break;
			}
			if (WGET_SHORT_OPTS_WITH_ARG.has(ch)) break;
		}
	}
	return targets;
}

const GIT_CLONE_SHORT_OPTS_WITH_VALUE = new Set(["b", "c", "j", "o", "u"]);

const GIT_CLONE_LONG_OPTIONS_WITH_VALUE = new Map<string, number>([
	["--branch", 4],
	["--bundle-uri", 4],
	["--config", 4],
	["--depth", 4],
	["--filter", 4],
	["--jobs", 3],
	["--origin", 3],
	["--reference", 7],
	["--reference-if-able", 11],
	["--ref-format", 6],
	["--revision", 5],
	["--separate-git-dir", 5],
	["--server-option", 5],
	["--shallow-exclude", 11],
	["--shallow-since", 12],
	["--template", 4],
	["--upload-pack", 3],
]);

function parseGitCloneTargets(
	args: string[],
	rawArgs: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
): {
	directory?: ResolvedOptionTarget;
	source?: ResolvedOptionTarget;
	local: boolean;
	noLocal: boolean;
	separateGitDirs: ResolvedOptionTarget[];
} {
	let endOpts = false;
	let positionals = 0;
	let directory: ResolvedOptionTarget | undefined;
	let source: ResolvedOptionTarget | undefined;
	let local = false;
	let noLocalFlag = false;
	let noHardlinksFlag = false;
	const separateGitDirs: ResolvedOptionTarget[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (!endOpts && arg.startsWith("-") && arg !== "-") {
			if (arg.startsWith("--")) {
				if (matchLongOptionPrefix(arg, "--local", 4).matched) {
					local = true;
					noLocalFlag = false;
					continue;
				}
				if (matchLongOptionPrefix(arg, "--no-local", 5).matched) {
					noLocalFlag = true;
					continue;
				}
				if (matchLongOptionPrefix(arg, "--hardlinks", 5).matched) {
					noHardlinksFlag = false;
					continue;
				}
				if (matchLongOptionPrefix(arg, "--no-hardlinks", 5).matched) {
					noHardlinksFlag = true;
					continue;
				}
				for (const [canonical, minPrefixLength] of GIT_CLONE_LONG_OPTIONS_WITH_VALUE) {
					const option = matchLongOptionPrefix(arg, canonical, minPrefixLength);
					if (!option.matched) continue;
					if (canonical === "--separate-git-dir") {
						if (option.takesNext) {
							const next = args[i + 1];
							if (next !== undefined) {
								separateGitDirs.push(resolveOptionTarget(rawArgs?.[i + 1], next, ctx, 0));
								i += 1;
							} else {
								separateGitDirs.push({ unresolved: true });
							}
						} else if (option.value !== undefined) {
							separateGitDirs.push(
								resolveOptionTarget(rawArgs?.[i], arg, ctx, arg.indexOf("=") + 1),
							);
						}
					} else if (option.takesNext) {
						i += 1;
					}
					break;
				}
				continue;
			}
			const chars = arg.slice(1);
			let consumesNext = false;
			for (let j = 0; j < chars.length; j++) {
				const ch = chars[j]!;
				if (ch === "l") {
					local = true;
					noLocalFlag = false;
				}
				if (GIT_CLONE_SHORT_OPTS_WITH_VALUE.has(ch)) {
					if (j === chars.length - 1) consumesNext = true;
					break;
				}
			}
			if (consumesNext) i += 1;
			continue;
		}
		positionals += 1;
		if (positionals === 1 || positionals === 2) {
			const resolved = resolveWordText(rawArgs?.[i], arg, ctx);
			const target: ResolvedOptionTarget =
				resolved === undefined ? { unresolved: true } : { unresolved: false, value: resolved };
			if (positionals === 1) source = target;
			else directory = target;
		}
	}
	return { directory, source, local, noLocal: noLocalFlag || noHardlinksFlag, separateGitDirs };
}

const GIT_APPLY_OPTS_WITH_VALUE = new Set([
	"-p",
	"-C",
	"--build-fake-ancestor",
	"--exclude",
	"--include",
	"--whitespace",
]);

function gitApplyDirectoryTargets(
	args: string[],
	rawArgs: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
): ResolvedOptionTarget[] {
	const targets: ResolvedOptionTarget[] = [];
	let endOpts = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (endOpts) continue;
		const directoryOption = matchLongOptionPrefix(arg, "--directory", 4);
		if (directoryOption.matched) {
			if (directoryOption.takesNext) {
				const next = args[i + 1];
				if (next !== undefined) {
					targets.push(resolveOptionTarget(rawArgs?.[i + 1], next, ctx, 0));
					i += 1;
				}
			} else if (directoryOption.value !== undefined) {
				targets.push(resolveOptionTarget(rawArgs?.[i], arg, ctx, arg.indexOf("=") + 1));
			}
			continue;
		}
		if (GIT_APPLY_OPTS_WITH_VALUE.has(arg)) {
			i += 1;
		}
	}
	return targets;
}

const TAR_SHORT_OPTS_WITH_ARG = new Set(["f", "T", "X", "b", "H", "L", "N", "K", "V", "g", "I"]);

const TAR_LONG_OPTS_WITH_ARG = new Set([
	"--file",
	"--files-from",
	"--exclude",
	"--exclude-from",
	"--blocking-factor",
	"--format",
	"--tape-length",
	"--newer",
	"--newer-mtime",
	"--starting-file",
	"--label",
	"--info-script",
	"--new-volume-script",
	"--use-compress-program",
	"--transform",
	"--xform",
	"--owner",
	"--group",
	"--mode",
	"--mtime",
	"--sort",
	"--strip-components",
	"--suffix",
	"--to-command",
	"--pax-option",
	"--warning",
]);

/** Parse tar options enough to know whether `-C`/`--directory` or `-f`/`--file` writes to a foreign path. */
function parseTarArgs(rest: string[]): {
	listOnly: boolean;
	archiveWriteMode: boolean;
	dirTargets: string[];
	fileTargets: string[];
	commandPrograms: string[];
} {
	let list = false;
	let writeMode = false;
	let archiveWriteMode = false;
	const dirTargets: string[] = [];
	const fileTargets: string[] = [];
	const commandPrograms: string[] = [];
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (!arg) continue;
		if (arg === "--") break;
		if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (matchLongOptionPrefix(arg, "--list", 6).matched) list = true;
			else if (
				matchLongOptionPrefix(arg, "--extract", 5).matched ||
				matchLongOptionPrefix(arg, "--get", 4).matched
			) {
				writeMode = true;
			} else if (
				matchLongOptionPrefix(arg, "--create", 4).matched ||
				matchLongOptionPrefix(arg, "--append", 4).matched ||
				matchLongOptionPrefix(arg, "--update", 4).matched ||
				matchLongOptionPrefix(arg, "--concatenate", 6).matched ||
				matchLongOptionPrefix(arg, "--catenate", 4).matched ||
				matchLongOptionPrefix(arg, "--delete", 6).matched
			) {
				writeMode = true;
				archiveWriteMode = true;
			}
			const dirOpt = matchLongOptionPrefix(arg, "--directory", 4);
			if (dirOpt.matched) {
				if (dirOpt.takesNext) {
					if (i + 1 < rest.length) dirTargets.push(rest[++i]!);
				} else if (dirOpt.value !== undefined) {
					dirTargets.push(dirOpt.value);
				}
				continue;
			}
			const fileOpt = matchLongOptionPrefix(arg, "--file", 4);
			if (fileOpt.matched) {
				if (fileOpt.takesNext) {
					if (i + 1 < rest.length) fileTargets.push(rest[++i]!);
				} else if (fileOpt.value !== undefined) {
					fileTargets.push(fileOpt.value);
				}
				continue;
			}
			const toCommandOpt = matchLongOptionPrefix(arg, "--to-command", 6);
			if (toCommandOpt.matched) {
				if (toCommandOpt.takesNext) {
					commandPrograms.push(i + 1 < rest.length ? rest[++i]! : UNRESOLVED_PATH);
				} else if (toCommandOpt.value !== undefined) {
					commandPrograms.push(toCommandOpt.value);
				}
				continue;
			}
			const useCompressOpt = matchLongOptionPrefix(arg, "--use-compress-program", 5);
			if (useCompressOpt.matched) {
				if (useCompressOpt.takesNext) {
					commandPrograms.push(i + 1 < rest.length ? rest[++i]! : UNRESOLVED_PATH);
				} else if (useCompressOpt.value !== undefined) {
					commandPrograms.push(useCompressOpt.value);
				}
				continue;
			}
			if (eq < 0 && TAR_LONG_OPTS_WITH_ARG.has(name) && i + 1 < rest.length) i++;
			continue;
		}
		// GNU tar old option style: a leading dashless first word is an option cluster (`tar xCf dir archive`).
		const oldStyle = i === 0 && !arg.startsWith("-") && arg !== "-";
		if (!oldStyle && (!arg.startsWith("-") || arg === "-")) continue;
		for (let j = oldStyle ? 0 : 1; j < arg.length; j++) {
			const opt = arg[j]!;
			if (opt === "C") {
				if (oldStyle) {
					if (i + 1 < rest.length) dirTargets.push(rest[++i]!);
					continue;
				}
				const attached = arg.slice(j + 1);
				if (attached) dirTargets.push(attached.startsWith("=") ? attached.slice(1) : attached);
				else if (i + 1 < rest.length) dirTargets.push(rest[++i]!);
				break;
			}
			if (opt === "f") {
				if (oldStyle) {
					if (i + 1 < rest.length) fileTargets.push(rest[++i]!);
					continue;
				}
				const attached = arg.slice(j + 1);
				if (attached) fileTargets.push(attached.startsWith("=") ? attached.slice(1) : attached);
				else if (i + 1 < rest.length) fileTargets.push(rest[++i]!);
				break;
			}
			if (opt === "I") {
				if (oldStyle) {
					commandPrograms.push(i + 1 < rest.length ? rest[++i]! : UNRESOLVED_PATH);
					continue;
				}
				const attached = arg.slice(j + 1);
				if (attached) commandPrograms.push(attached.startsWith("=") ? attached.slice(1) : attached);
				else commandPrograms.push(i + 1 < rest.length ? rest[++i]! : UNRESOLVED_PATH);
				break;
			}
			if (opt === "t") list = true;
			else if (opt === "x") writeMode = true;
			else if (opt === "c" || opt === "r" || opt === "u" || opt === "A") {
				writeMode = true;
				archiveWriteMode = true;
			}
			if (TAR_SHORT_OPTS_WITH_ARG.has(opt)) {
				if (oldStyle) {
					if (i + 1 < rest.length) i++;
					continue;
				}
				if (j === arg.length - 1 && i + 1 < rest.length) i++;
				break;
			}
		}
	}
	return { listOnly: list && !writeMode, archiveWriteMode, dirTargets, fileTargets, commandPrograms };
}

/** Parse unzip options enough to know whether `-d` extracts into a directory or the invocation is a read-only listing/test. */
function parseUnzipArgs(rest: string[]): { listOnly: boolean; dirTargets: string[] } {
	let readOnly = false;
	const dirTargets: string[] = [];
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (!arg) continue;
		if (arg === "--") break;
		if (!arg.startsWith("-") || arg === "-") continue;
		if (arg.startsWith("--")) {
			if (arg === "--list") readOnly = true;
			continue;
		}
		for (let j = 1; j < arg.length; j++) {
			const opt = arg[j]!;
			if (opt === "l" || opt === "t" || opt === "p" || opt === "c" || opt === "v" || opt === "Z") {
				readOnly = true;
				continue;
			}
			if (opt === "d") {
				const attached = arg.slice(j + 1);
				let value: string | undefined;
				if (attached) value = attached.startsWith("=") ? attached.slice(1) : attached;
				else if (i + 1 < rest.length) value = rest[++i];
				if (value !== undefined) dirTargets.push(value);
				break;
			}
			if (opt === "P" || opt === "I") {
				if (j === arg.length - 1 && i + 1 < rest.length) i++;
				break;
			}
			if (opt === "x") break;
		}
	}
	return { listOnly: readOnly, dirTargets };
}

interface ParsedCpioArgs {
	listOnly: boolean;
	createMode: boolean;
	extractMode: boolean;
	passThrough: boolean;
	dirTargets: string[];
	archiveTargets: string[];
	positionalTargets: string[];
	missingOptionValue: boolean;
}

/** Parse cpio modes, directory targets, output archive targets, and pass-through destination operands. */
function parseCpioArgs(rest: readonly string[]): ParsedCpioArgs {
	let listOnly = false;
	let createMode = false;
	let extractMode = false;
	let passThrough = false;
	let missingOptionValue = false;
	const dirTargets: string[] = [];
	const archiveTargets: string[] = [];
	const positionalTargets: string[] = [];
	let endOpts = false;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (!arg) continue;
		// Shell redirect operators and their target are not cpio positional operands.
		if (/^\d*(?:<|>)/.test(arg)) {
			i += 1;
			continue;
		}
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (endOpts) {
			positionalTargets.push(arg);
			continue;
		}
		const addValueTarget = (targets: string[], attached: string): void => {
			let value = attached;
			if (value) {
				if (value.startsWith("=")) value = value.slice(1);
				if (value) targets.push(value);
				else missingOptionValue = true;
				return;
			}
			const next = rest[i + 1];
			if (next === undefined || next.startsWith("-")) {
				missingOptionValue = true;
				return;
			}
			targets.push(next);
			i += 1;
		};
		if (arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (matchLongOptionPrefixName(name, "--directory", 4)) {
				if (eq >= 0) {
					const value = arg.slice(eq + 1);
					if (value) dirTargets.push(value);
					else missingOptionValue = true;
				} else addValueTarget(dirTargets, "");
			} else if (matchLongOptionPrefixName(name, "--file", 4)) {
				if (eq >= 0) {
					const value = arg.slice(eq + 1);
					if (value) archiveTargets.push(value);
					else missingOptionValue = true;
				} else addValueTarget(archiveTargets, "");
			} else if (matchLongOptionPrefixName(name, "--list", 4)) listOnly = true;
			else if (matchLongOptionPrefixName(name, "--create", 4)) createMode = true;
			else if (matchLongOptionPrefixName(name, "--extract", 4)) extractMode = true;
			else if (matchLongOptionPrefixName(name, "--pass-through", 4)) passThrough = true;
			continue;
		}
		if (!arg.startsWith("-") || arg === "-") {
			positionalTargets.push(arg);
			continue;
		}
		for (let j = 1; j < arg.length; j++) {
			const opt = arg[j]!;
			if (opt === "i") extractMode = true;
			else if (opt === "o") createMode = true;
			else if (opt === "p") passThrough = true;
			else if (opt === "t") listOnly = true;
			else if (opt === "D") {
				addValueTarget(dirTargets, arg.slice(j + 1));
				break;
			} else if (opt === "F" || opt === "O") {
				addValueTarget(archiveTargets, arg.slice(j + 1));
				break;
			} else if (CPIO_SHORT_OPTIONS_WITH_VALUE.has(opt)) {
				if (j === arg.length - 1) i += 1;
				break;
			}
		}
	}
	return {
		listOnly,
		createMode,
		extractMode,
		passThrough,
		dirTargets,
		archiveTargets,
		positionalTargets,
		missingOptionValue,
	};
}

const FD_DANGEROUS_LONG_OPTIONS = ["--exec", "--exec-batch"] as const;

const RG_DANGEROUS_LONG_OPTIONS = ["--pre", "--pre-glob", "--hostname-bin"] as const;

/** `fd -x/-X`/`--exec*` run arbitrary commands, so any spelling (including attached short clusters and GNU long-option prefixes) is unsafe. */
function hasFdExecOption(args: readonly string[]): boolean {
	return args.some((arg) => {
		if (!arg.startsWith("-") || arg === "-") return false;
		if (arg.startsWith("--")) {
			const name = arg.split("=")[0] ?? arg;
			return name.length >= 4 && FD_DANGEROUS_LONG_OPTIONS.some((option) => option.startsWith(name));
		}
		return arg.slice(1).includes("x") || arg.slice(1).includes("X");
	});
}

/** `rg --pre*`/`--hostname-bin*` execute an external command (including `=value` and GNU long-option prefixes). */
function hasRgCommandExecutionOption(args: readonly string[]): boolean {
	return args.some((arg) => {
		if (!arg.startsWith("--")) return false;
		const name = arg.split("=")[0] ?? arg;
		return name.length >= 4 && RG_DANGEROUS_LONG_OPTIONS.some((option) => option.startsWith(name));
	});
}

const FIND_WRITE_ACTIONS = new Set([
	"-delete",
	"-exec",
	"-execdir",
	"-ok",
	"-okdir",
	"-fprint",
	"-fprint0",
	"-fprintf",
	"-fls",
]);

/** Parse find's leading paths and write actions enough to catch mutations aimed at foreign repositories. */
function findMutatesForeignPath(
	rest: string[],
	currentCwd: string,
	baseCwd: string,
	repoRoot?: string,
	ownWorktreesDir?: string,
): boolean {
	let i = 0;
	while (i < rest.length) {
		const arg = rest[i]!;
		if (arg === "--") {
			i += 1;
			break;
		}
		if (arg === "-H" || arg === "-L" || arg === "-P") {
			i += 1;
			continue;
		}
		if (arg === "-D") {
			i += 2;
			continue;
		}
		if (arg.startsWith("-O")) {
			i += 1;
			continue;
		}
		break;
	}
	const searchPaths: string[] = [];
	while (i < rest.length) {
		const arg = rest[i]!;
		if (!arg) {
			i += 1;
			continue;
		}
		if (arg === "!" || arg === "(" || arg === ")" || arg === "," || arg.startsWith("-")) break;
		searchPaths.push(arg);
		i += 1;
	}
	let hasWriteAction = false;
	const outputTargets: string[] = [];
	const execPayloads: string[][] = [];
	for (; i < rest.length; i += 1) {
		const arg = rest[i]!;
		if (!FIND_WRITE_ACTIONS.has(arg)) continue;
		hasWriteAction = true;
		if (arg === "-fprint" || arg === "-fprint0" || arg === "-fls") {
			if (i + 1 < rest.length) outputTargets.push(rest[++i]!);
			continue;
		}
		if (arg === "-fprintf") {
			if (i + 1 < rest.length) outputTargets.push(rest[++i]!);
			if (i + 1 < rest.length) i += 1;
			continue;
		}
		let end = i + 1;
		while (end < rest.length && rest[end] !== ";" && !(rest[end] === "+" && rest[end - 1] === "{}")) end += 1;
		execPayloads.push(rest.slice(i + 1, end));
		i = end;
	}
	if (!hasWriteAction) return false;
	const foreign = (path: string | undefined) =>
		isForeignRepoPath(path, currentCwd, baseCwd, repoRoot, ownWorktreesDir);
	if (searchPaths.some(foreign) || outputTargets.some(foreign)) return true;
	return execPayloads.some((payload) => payload.some(foreign));
}

const SORT_SHORT_OPTS_WITH_ARG = new Set(["k", "t", "T", "S"]);

const SORT_LONG_OPTS_WITH_ARG = new Set([
	"--key",
	"--field-separator",
	"--temporary-directory",
	"--buffer-size",
	"--compress-program",
	"--files0-from",
	"--random-source",
	"--parallel",
	"--batch-size",
	"--sort",
]);

/** Parse sort options enough to find `-o`/`--output` targets without mistaking other option arguments for them. */
function parseSortDangerTargets(rest: string[]): { tempTargets: string[]; compressPrograms: string[] } {
	const tempTargets: string[] = [];
	const compressPrograms: string[] = [];
	let endOpts = false;
	for (let i = 0; i < rest.length; i += 1) {
		const arg = rest[i]!;
		if (!arg || endOpts) continue;
		if (arg === "--") {
			endOpts = true;
			continue;
		}
		if (arg.startsWith("--")) {
			const tempOpt = matchLongOptionPrefix(arg, "--temporary-directory", 4);
			if (tempOpt.matched) {
				if (tempOpt.takesNext) {
					if (i + 1 < rest.length) tempTargets.push(rest[++i]!);
					else tempTargets.push(UNRESOLVED_PATH);
				} else if (tempOpt.value !== undefined) tempTargets.push(tempOpt.value);
				continue;
			}
			const compressOpt = matchLongOptionPrefix(arg, "--compress-program", 6);
			if (compressOpt.matched) {
				if (compressOpt.takesNext) {
					if (i + 1 < rest.length) compressPrograms.push(rest[++i]!);
					else compressPrograms.push(UNRESOLVED_PATH);
				} else if (compressOpt.value !== undefined) compressPrograms.push(compressOpt.value);
				continue;
			}
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (eq < 0 && SORT_LONG_OPTS_WITH_ARG.has(name) && i + 1 < rest.length) i += 1;
			continue;
		}
		if (!arg.startsWith("-") || arg === "-") continue;
		for (let j = 1; j < arg.length; j += 1) {
			const opt = arg[j]!;
			if (opt === "T") {
				const attached = arg.slice(j + 1);
				if (attached) tempTargets.push(attached.startsWith("=") ? attached.slice(1) : attached);
				else if (i + 1 < rest.length) tempTargets.push(rest[++i]!);
				else tempTargets.push(UNRESOLVED_PATH);
				break;
			}
			if (SORT_SHORT_OPTS_WITH_ARG.has(opt)) {
				if (j === arg.length - 1 && i + 1 < rest.length) i += 1;
				break;
			}
		}
	}
	return { tempTargets, compressPrograms };
}

function parseSortOutputTargets(rest: string[]): string[] {
	const targets: string[] = [];
	let endOpts = false;
	for (let i = 0; i < rest.length; i += 1) {
		const arg = rest[i]!;
		if (!arg || endOpts) continue;
		if (arg === "--") {
			endOpts = true;
			continue;
		}
		if (arg.startsWith("--")) {
			const outputOpt = matchLongOptionPrefix(arg, "--output", 3);
			if (outputOpt.matched) {
				if (outputOpt.takesNext) {
					if (i + 1 < rest.length) targets.push(rest[++i]!);
				} else if (outputOpt.value !== undefined) {
					targets.push(outputOpt.value);
				}
				continue;
			}
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (eq < 0 && SORT_LONG_OPTS_WITH_ARG.has(name) && i + 1 < rest.length) i += 1;
			continue;
		}
		if (!arg.startsWith("-") || arg === "-") continue;
		for (let j = 1; j < arg.length; j += 1) {
			const opt = arg[j]!;
			if (opt === "o") {
				const attached = arg.slice(j + 1);
				if (attached) targets.push(attached.startsWith("=") ? attached.slice(1) : attached);
				else if (i + 1 < rest.length) targets.push(rest[++i]!);
				break;
			}
			if (SORT_SHORT_OPTS_WITH_ARG.has(opt)) {
				if (j === arg.length - 1 && i + 1 < rest.length) i += 1;
				break;
			}
		}
	}
	return targets;
}

const ZIP_SHORT_OPTS_WITH_ARG = new Set(["b", "n", "t", "x", "i", "P"]);

/** Parse zip options enough to locate the output archive operand. */
function parseZipArchiveTarget(rest: string[]): string | undefined {
	let endOpts = false;
	for (let i = 0; i < rest.length; i += 1) {
		const arg = rest[i]!;
		if (!arg) continue;
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (!endOpts && arg.startsWith("--")) {
			const eq = arg.indexOf("=");
			const name = eq >= 0 ? arg.slice(0, eq) : arg;
			if (matchLongOptionPrefixName(name, "--unzip-command", 5) && eq < 0 && i + 1 < rest.length) i += 1;
			continue;
		}
		if (!endOpts && arg.startsWith("-") && arg !== "-") {
			let consumesNext = false;
			for (let j = 1; j < arg.length; j += 1) {
				const opt = arg[j]!;
				if ((opt === "T" || opt === "t") && arg[j + 1] === opt) {
					consumesNext = j + 2 === arg.length;
					break;
				}
				if (ZIP_SHORT_OPTS_WITH_ARG.has(opt)) {
					consumesNext = j === arg.length - 1;
					break;
				}
			}
			if (consumesNext && i + 1 < rest.length) i += 1;
			continue;
		}
		return arg;
	}
	return undefined;
}

/** Parse zip `-TT`/`--unzip-command` testing commands. */
function parseZipUnzipCommands(rest: string[]): string[] {
	const commands: string[] = [];
	let endOpts = false;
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
			if (matchLongOptionPrefixName(name, "--unzip-command", 5)) {
				if (eq >= 0) commands.push(arg.slice(eq + 1));
				else if (i + 1 < rest.length) commands.push(rest[++i]!);
				else commands.push(UNRESOLVED_PATH);
			}
			continue;
		}
		if (!arg.startsWith("-") || arg === "-") continue;
		for (let j = 1; j < arg.length; j++) {
			const opt = arg[j]!;
			if (opt === "T" && arg[j + 1] === "T") {
				const attached = arg.slice(j + 2);
				if (attached) commands.push(attached.startsWith("=") ? attached.slice(1) : attached);
				else if (i + 1 < rest.length) commands.push(rest[++i]!);
				else commands.push(UNRESOLVED_PATH);
				break;
			}
			if (ZIP_SHORT_OPTS_WITH_ARG.has(opt)) {
				if (j === arg.length - 1 && i + 1 < rest.length) i += 1;
				break;
			}
		}
	}
	return commands;
}

/** `less`/`more` `+command` startup arguments can execute shell escapes (`+!cmd`, `+|cmd`) or save files (`+s file`); only plain line numbers and `+G` are safe before `--`. */
function lessMoreUsesUnsafePlusArgument(rest: readonly string[]): boolean {
	let endOpts = false;
	for (const arg of rest) {
		if (!endOpts && arg === "--") {
			endOpts = true;
			continue;
		}
		if (endOpts) continue;
		if (arg.startsWith("+") && !/^\+(?:[0-9]+|G)$/.test(arg)) return true;
	}
	return false;
}

/** Parse less/more log-file write targets (`-o`, `-O`, `--log-file`, `--LOG-FILE`, including case-insensitive prefixes). */
function parseLessMoreLogTargets(rest: string[]): string[] {
	const targets: string[] = [];
	let endOpts = false;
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
			const name = (eq >= 0 ? arg.slice(0, eq) : arg).toLowerCase();
			if (name.length >= 5 && "--log-file".startsWith(name)) {
				if (eq >= 0) targets.push(arg.slice(eq + 1));
				else if (i + 1 < rest.length) targets.push(rest[++i]!);
				else targets.push(UNRESOLVED_PATH);
			}
			continue;
		}
		if (!arg.startsWith("-") || arg === "-") continue;
		for (let j = 1; j < arg.length; j++) {
			const opt = arg[j]!;
			if (opt === "o" || opt === "O") {
				const attached = arg.slice(j + 1);
				if (attached) targets.push(attached.startsWith("=") ? attached.slice(1) : attached);
				else if (i + 1 < rest.length) targets.push(rest[++i]!);
				else targets.push(UNRESOLVED_PATH);
				break;
			}
			if ("bhjkpPtTxyz".includes(opt)) {
				if (j === arg.length - 1 && i + 1 < rest.length) i += 1;
				break;
			}
		}
	}
	return targets;
}

type AwkToken =
	| { type: "string"; value: string }
	| { type: "word"; value: string }
	| { type: "punct"; value: string }
	| { type: "regex" };

function isAwkOperandToken(token: AwkToken | undefined): boolean {
	if (!token) return false;
	if (token.type === "string" || token.type === "word" || token.type === "regex") return true;
	return token.type === "punct" && (token.value === ")" || token.value === "]" || token.value === "++" || token.value === "--");
}

function tokenizeAwkProgram(program: string): AwkToken[] {
	const tokens: AwkToken[] = [];
	let canStartRegex = true;
	let i = 0;
	while (i < program.length) {
		const ch = program[i]!;
		if (ch === " " || ch === "\t" || ch === "\r") {
			i++;
			continue;
		}
		if (ch === "\n") {
			tokens.push({ type: "punct", value: "\n" });
			canStartRegex = true;
			i++;
			continue;
		}
		if (ch === "#") {
			while (i < program.length && program[i] !== "\n") i++;
			continue;
		}
		if (ch === '"') {
			let j = i + 1;
			let escaped = false;
			while (j < program.length) {
				if (!escaped && program[j] === '"') break;
				if (!escaped && program[j] === "\\") escaped = true;
				else escaped = false;
				j++;
			}
			const raw = program.slice(i + 1, j);
			tokens.push({ type: "string", value: decodeAwkEscapes(raw) });
			canStartRegex = false;
			i = j < program.length ? j + 1 : j;
			continue;
		}
		if (ch === "/" && canStartRegex) {
			let j = i + 1;
			let escaped = false;
			let inClass = false;
			while (j < program.length) {
				const c = program[j]!;
				if (!escaped && c === "\\") {
					escaped = true;
					j++;
					continue;
				}
				if (!escaped && c === "[") inClass = true;
				else if (!escaped && c === "]") inClass = false;
				else if (!escaped && !inClass && c === "/") break;
				escaped = false;
				j++;
			}
			if (j < program.length) {
				tokens.push({ type: "regex" });
				canStartRegex = false;
				i = j + 1;
				continue;
			}
		}
		if (/[A-Za-z_]/.test(ch)) {
			let j = i + 1;
			while (j < program.length && /[A-Za-z0-9_]/.test(program[j]!)) j++;
			const value = program.slice(i, j);
			tokens.push({ type: "word", value });
			canStartRegex = ["print", "printf", "getline", "return", "exit", "delete"].includes(value);
			i = j;
			continue;
		}
		if (/[0-9]/.test(ch)) {
			let j = i + 1;
			while (j < program.length && /[0-9.eE+-]/.test(program[j]!)) j++;
			tokens.push({ type: "word", value: program.slice(i, j) });
			canStartRegex = false;
			i = j;
			continue;
		}
		const two = program.slice(i, i + 2);
		if (
			[">>", ">=", "<=", "==", "!=", "&&", "||", "++", "--", "+=", "-=", "*=", "/=", "%=", "^=", "!~"].includes(
				two,
			)
		) {
			tokens.push({ type: "punct", value: two });
			canStartRegex = !["++", "--"].includes(two);
			i += 2;
			continue;
		}
		tokens.push({ type: "punct", value: ch });
		canStartRegex = !isAwkOperandToken(tokens.at(-1));
		if (ch === "/" || ch === "~") canStartRegex = true;
		i++;
	}
	return tokens;
}

function collectAwkAssignedVars(tokens: readonly AwkToken[]): Set<string> {
	const assigned = new Set<string>();
	const assignmentOps = new Set(["=", "+=", "-=", "*=", "/=", "%=", "^="]);
	for (let i = 0; i < tokens.length - 1; i++) {
		const token = tokens[i]!;
		const next = tokens[i + 1]!;
		if (token.type === "word" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(token.value)) {
			if (next.type === "punct" && assignmentOps.has(next.value)) assigned.add(token.value);
			if (token.value === "getline" && next.type === "word" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(next.value)) {
				assigned.add(next.value);
			}
		}
	}
	return assigned;
}

function evaluateAwkExpression(
	tokens: readonly AwkToken[],
	vars: ReadonlyMap<string, string>,
	assigned: ReadonlySet<string>,
): string | undefined {
	let i = 0;
	const parseConcat = (stopAtParen: boolean): string | undefined => {
		let out = "";
		let parts = 0;
		while (i < tokens.length) {
			const token = tokens[i]!;
			if (token.type === "punct" && token.value === "(") {
				i++;
				const inner = parseConcat(true);
				const closing = tokens[i];
				if (inner === undefined || closing?.type !== "punct" || closing.value !== ")") return undefined;
				i++;
				out += inner;
				parts++;
				continue;
			}
			if (stopAtParen && token.type === "punct" && token.value === ")") break;
			if (token.type === "string") {
				out += token.value;
				parts++;
				i++;
				continue;
			}
			if (token.type === "word" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(token.value)) {
				if (assigned.has(token.value) || !vars.has(token.value)) return undefined;
				out += vars.get(token.value)!;
				parts++;
				i++;
				continue;
			}
			return undefined;
		}
		return parts > 0 ? out : undefined;
	};
	const value = parseConcat(false);
	return i === tokens.length ? value : undefined;
}

function awkCommandMutatesForeignPath(
	command: string,
	currentCwd: string,
	baseCwd: string,
	repoRoot: string | undefined,
	ownWorktreesDir: string | undefined,
	depth: number,
): boolean {
	if (command === UNRESOLVED_PATH) return true;
	return containsCrossWorktreeWriteCommandWithContext(
		command,
		baseCwd,
		repoRoot,
		depth + 1,
		ownWorktreesDir,
		undefined,
		undefined,
		currentCwd,
	);
}

function awkProgramMutatesForeignPath(
	parsed: ParsedAwkArgs,
	currentCwd: string,
	baseCwd: string,
	repoRoot: string | undefined,
	ownWorktreesDir: string | undefined,
	depth: number,
): boolean {
	if (parsed.programFromFile) return true;
	for (const program of parsed.programs) {
		if (program === UNRESOLVED_PATH) return true;
		const tokens = tokenizeAwkProgram(program);
		for (let i = 0; i + 1 < tokens.length; i++) {
			const at = tokens[i]!;
			const directive = tokens[i + 1]!;
			if (
				at.type === "punct" &&
				at.value === "@" &&
				directive.type === "word" &&
				(directive.value === "include" || directive.value === "load")
			) {
				return true;
			}
		}
		const assigned = collectAwkAssignedVars(tokens);
		const foreignPath = (target: string) =>
			isForeignRepoPath(target, currentCwd, baseCwd, repoRoot, ownWorktreesDir);
		const commandWrites = (command: string) =>
			awkCommandMutatesForeignPath(command, currentCwd, baseCwd, repoRoot, ownWorktreesDir, depth);
		const isTerminator = (token: AwkToken) =>
			token.type === "punct" && (token.value === ";" || token.value === "\n" || token.value === "}");
		const newlineContinuesStatement = (index: number): boolean => {
			for (let k = index - 1; k >= 0; k--) {
				const previous = tokens[k]!;
				if (previous.type === "punct" && previous.value === "\n") continue;
				return (
					previous.type === "punct" &&
					[",", "+", "-", "*", "/", "%", "^", "=", "==", "!=", "<", "<=", ">=", "&&", "||", "?", ":"].includes(
						previous.value,
					)
				);
			}
			return false;
		};
		for (let i = 0; i < tokens.length; i++) {
			const token = tokens[i]!;
			if (token.type === "word" && token.value === "system") {
				const openParen = tokens[i + 1];
				if (openParen?.type !== "punct" || openParen.value !== "(") continue;
				let parens = 1;
				let end = i + 2;
				while (end < tokens.length && parens > 0) {
					const inner = tokens[end]!;
					if (inner.type === "punct" && inner.value === "(") parens++;
					else if (inner.type === "punct" && inner.value === ")") parens--;
					if (parens > 0) end++;
				}
				if (parens > 0) return true;
				const command = evaluateAwkExpression(tokens.slice(i + 2, end), parsed.vars, assigned);
				if (command === undefined || commandWrites(command)) return true;
				i = end;
				continue;
			}
			if (token.type === "word" && token.value === "getline") {
				const pipeIdx = i - 1;
				const pipeToken = pipeIdx >= 0 ? tokens[pipeIdx] : undefined;
				if (pipeToken?.type !== "punct" || pipeToken.value !== "|") continue;
				let start = pipeIdx;
				let parens = 0;
				while (start > 0) {
					const prev = tokens[start - 1]!;
					if (prev.type === "punct" && prev.value === ")") {
						parens++;
						start--;
						continue;
					}
					if (prev.type === "punct" && prev.value === "(" && parens > 0) {
						parens--;
						start--;
						continue;
					}
					if (parens > 0) {
						start--;
						continue;
					}
					if (prev.type === "string" || prev.type === "word") {
						start--;
						continue;
					}
					break;
				}
				const command = evaluateAwkExpression(tokens.slice(start, pipeIdx), parsed.vars, assigned);
				if (command === undefined || commandWrites(command)) return true;
				continue;
			}
			if (token.type !== "word" || (token.value !== "print" && token.value !== "printf")) continue;
			let parens = 0;
			let brackets = 0;
			let redirect = -1;
			let redirectOp = "";
			let stop = i + 1;
			for (; stop < tokens.length; stop++) {
				const current = tokens[stop]!;
				if (current.type === "punct") {
					if (current.value === "(") parens++;
					else if (current.value === ")" && parens > 0) parens--;
					else if (current.value === "[") brackets++;
					else if (current.value === "]" && brackets > 0) brackets--;
				}
				if (parens !== 0 || brackets !== 0) continue;
				if (current.type === "punct" && current.value === "\n" && newlineContinuesStatement(stop)) continue;
				if (isTerminator(current)) break;
				if (current.type === "punct" && (current.value === ">" || current.value === ">>" || current.value === "|")) {
					redirect = stop;
					redirectOp = current.value;
					break;
				}
			}
			if (redirect < 0) continue;
			let targetEnd = redirect + 1;
			let targetParens = 0;
			for (; targetEnd < tokens.length; targetEnd++) {
				const current = tokens[targetEnd]!;
				if (current.type === "punct") {
					if (current.value === "(") targetParens++;
					else if (current.value === ")" && targetParens > 0) targetParens--;
				}
				if (targetParens !== 0) continue;
				if (isTerminator(current)) break;
				if (current.type === "punct" && (current.value === ">" || current.value === ">>" || current.value === "|")) break;
			}
			const target = evaluateAwkExpression(tokens.slice(redirect + 1, targetEnd), parsed.vars, assigned);
			if (target === undefined) return true;
			if (redirectOp === "|") {
				if (commandWrites(target)) return true;
			} else if (foreignPath(target)) {
				return true;
			}
		}
	}
	return false;
}

const MAKE_SHORT_OPTIONS_WITH_VALUE = new Set(["C", "f", "I", "o", "W"]);

const CPIO_SHORT_OPTIONS_WITH_VALUE = new Set(["E", "H", "I", "O", "F", "R", "M"]);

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
		const sub = /^\$\{__STEWARD_SUB_(\d+)__\}$/.exec(expansion.raw);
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
			.map((root) => canonicalExistingPath(root).replace(/\\/g, "/").replace(/\/+$/, ""));
		if (roots.length > 0) {
			const normalized = canonicalExistingPath(targetDir).replace(/\\/g, "/").replace(/\/+$/, "");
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

function isReadOnlyGitCommandForUnknownCwd(
	rest: string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
): boolean {
	const subIdx = firstPositionalIndex(rest, GIT_GLOBAL_OPTS_WITH_VALUE, raw);
	if (subIdx < 0) return true;
	const sub = resolveWordText(raw?.[subIdx], rest[subIdx]!, ctx);
	if (sub === undefined) return false;
	const subArgs = rest.slice(subIdx + 1);
	if (gitOutputOptionTargets(sub, subArgs, raw?.slice(subIdx + 1), ctx).length > 0) return false;
	return isReadOnlyGitAction(sub, subArgs);
}

/**
 * Check whether a shell command executed from inside an isolated worktree attempts a mutating git or filesystem operation
 * against the main repository root or another worktree (e.g. `departments/<dept>/worktree` or a sibling member worktree).
 * Read-only inspection across worktrees (e.g. `git -C <other> log/diff/status/show`, `rg`, `cat`) remains allowed.
 */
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
	);
}
