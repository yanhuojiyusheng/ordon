/**
 * Dev-tool (`tsc`, `biome`, `prettier`, `oxlint`, package-manager scripts, etc.) foreign-path write analyzers
 * for the cross-worktree shell guard.
 *
 * Strictly strip-types safe (relative value imports keep the `.ts` suffix; zero heavy dependencies).
 */

import { isAbsolute, resolve } from "node:path";
import {
	resolveWordText,
	type ShellVarContext,
	type ShellWord,
} from "./shell-scan.ts";
import { isForeignRepoPath } from "./cross-worktree-common.ts";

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

export function devToolMutatesForeignPath(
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

