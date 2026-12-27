/**
 * CLI option, archive, search, sort, pager, and awk-program foreign-path analyzers for cross-worktree guard.
 *
 * Strictly strip-types safe (relative value imports keep the `.ts` suffix; zero heavy dependencies).
 */

import {
	type DirOptionMatch,
	type ResolvedOptionTarget,
	UNRESOLVED_PATH,
	matchLongOptionPrefix,
	matchLongOptionPrefixName,
	type ShellVarContext,
	type ShellWord,
} from "./shell-scan.ts";
import {
	decodeAwkEscapes,
	type ParsedAwkArgs,
	type ParsedCommandArgs,
	type ParsedOptionOccurrence,
} from "./script-parse.ts";
import {
	isForeignRepoPath,
	resolveOptionTarget,
	type CrossWorktreeNestedChecker,
} from "./cross-worktree-common.ts";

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

export const UNIQ_OPTION_SPEC: CommandOptionSpec = {
	shortValueChars: new Set(["f", "s", "w"]),
	longValueOpts: new Set(["--skip-fields", "--skip-chars", "--check-chars"]),
	resolveLongOption: (name) => resolveLongOptionPrefix(name, UNIQ_LONG_OPTION_PREFIX_MIN),
};

export const XXD_OPTION_SPEC: CommandOptionSpec = {
	shortValueChars: new Set(["c", "g", "l", "n", "o", "R", "s"]),
};

export const ICONV_OPTION_SPEC: CommandOptionSpec = {
	shortValueChars: new Set(["f", "t", "o"]),
	longValueOpts: new Set(["--from-code", "--to-code", "--output"]),
	resolveLongOption: (name) => resolveLongOptionPrefix(name, ICONV_LONG_OPTION_PREFIX_MIN),
};

export const SHUF_OPTION_SPEC: CommandOptionSpec = {
	shortValueChars: new Set(["i", "n", "o"]),
	longValueOpts: new Set(["--input-range", "--head-count", "--output", "--random-source"]),
	resolveLongOption: (name) => resolveLongOptionPrefix(name, SHUF_LONG_OPTION_PREFIX_MIN),
};

export const TREE_OPTION_SPEC: CommandOptionSpec = {
	shortValueChars: new Set(["o", "P", "I", "L", "H", "T"]),
	longValueOpts: new Set(["--output"]),
	resolveLongOption: (name) => resolveLongOptionPrefix(name, TREE_LONG_OPTION_PREFIX_MIN),
};

export const GPG_OPTION_SPEC: CommandOptionSpec = {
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

export const YQ_OPTION_SPEC: CommandOptionSpec = {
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

export const GPG_IMPLICIT_OUTPUT_SHORT_FLAGS = new Set(["b", "s", "e", "c"]);

export const GPG_IMPLICIT_OUTPUT_LONG_FLAGS = new Set([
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

export const OPENSSL_WRITE_FILE_OPTIONS = new Set(["-out", "-keyout", "-CAserial", "-writerand", "--writerand"]);

export function parseCommandArgs(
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

export function secondPositionalOutputTarget(
	rest: readonly string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
	spec: CommandOptionSpec,
): ResolvedOptionTarget | undefined {
	return parseCommandArgs(rest, raw, ctx, spec).positionals[1];
}

const SCP_SHORT_OPTS_WITH_VALUE = new Set(["c", "D", "F", "i", "J", "l", "o", "P", "S"]);

export function scpDestinationPath(rest: string[]): string | undefined {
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

export function isScpRemotePath(path: string): boolean {
	if (/^[A-Za-z]:[\\/]/.test(path)) return false;
	const colon = path.indexOf(":");
	if (colon <= 0) return false;
	const host = path.slice(0, colon);
	return !host.includes("/") && !host.includes("\\");
}

export function simpleOutputOptionTargets(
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

export function curlOutputTargets(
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

export function wgetOutputTargets(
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
export function parseTarArgs(rest: string[]): {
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
export function parseUnzipArgs(rest: string[]): { listOnly: boolean; dirTargets: string[] } {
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

const CPIO_SHORT_OPTIONS_WITH_VALUE = new Set(["E", "H", "I", "O", "F", "R", "M"]);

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
export function parseCpioArgs(rest: readonly string[]): ParsedCpioArgs {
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
export function hasFdExecOption(args: readonly string[]): boolean {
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
export function hasRgCommandExecutionOption(args: readonly string[]): boolean {
	return args.some((arg) => {
		if (!arg.startsWith("--")) return false;
		const name = arg.split("=")[0] ?? arg;
		return name.length >= 4 && RG_DANGEROUS_LONG_OPTIONS.some((option) => option.startsWith(name));
	});
}

export const FIND_WRITE_ACTIONS = new Set([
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
export function findMutatesForeignPath(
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
export function parseSortDangerTargets(rest: string[]): { tempTargets: string[]; compressPrograms: string[] } {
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

export function parseSortOutputTargets(rest: string[]): string[] {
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
export function parseZipArchiveTarget(rest: string[]): string | undefined {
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
export function parseZipUnzipCommands(rest: string[]): string[] {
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
export function lessMoreUsesUnsafePlusArgument(rest: readonly string[]): boolean {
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
export function parseLessMoreLogTargets(rest: string[]): string[] {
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
	checkNested: CrossWorktreeNestedChecker,
): boolean {
	if (command === UNRESOLVED_PATH) return true;
	return checkNested(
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

export function awkProgramMutatesForeignPath(
	parsed: ParsedAwkArgs,
	currentCwd: string,
	baseCwd: string,
	repoRoot: string | undefined,
	ownWorktreesDir: string | undefined,
	depth: number,
	checkNested: CrossWorktreeNestedChecker,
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
			awkCommandMutatesForeignPath(command, currentCwd, baseCwd, repoRoot, ownWorktreesDir, depth, checkNested);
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

