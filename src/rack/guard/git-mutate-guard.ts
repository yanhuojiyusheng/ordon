import { isAbsolute, resolve } from "node:path";
import type { ShellProgram } from "../../workflow/shell-program.ts";
import {
	analyzeAwkCommand,
	BUN_BOOL_OPTS,
	BUN_OPTS_WITH_VALUE,
	commandBasename,
	NPM_BOOL_OPTS,
	NPM_OPTS_WITH_VALUE,
	parseShellArgs,
	PNPM_BOOL_OPTS,
	PNPM_OPTS_WITH_VALUE,
	redirectTokenSpanAt,
	SHELL_BINARIES,
	YARN_BOOL_OPTS,
	YARN_OPTS_WITH_VALUE,
} from "../../workflow/shell-lex.ts";
import { canonicalExistingPath, findNearestGitRoot, isNodeModulesPath } from "./path-policy.ts";
import {
	ALIAS_MAX_HOPS,
	ALL_PKG_MANAGER_OPTS_WITH_VALUE,
	BUN_BINARIES,
	BUN_MUTATE_SUBCOMMANDS,
	CWD_UNKNOWN,
	GIT_BUILTIN_SUBCOMMANDS,
	GIT_GLOBAL_OPTS_WITH_VALUE,
	type GitAliasOverlay,
	type InheritedGitConfig,
	LAUNCHER_MAX_HOPS,
	LN_BINARIES,
	LN_OPTS_WITH_VALUE,
	NPM_BINARIES,
	NPM_MUTATE_SUBCOMMANDS,
	PACKAGE_MANAGER_MUTATE_SUBCOMMANDS,
	PNPM_BINARIES,
	PNPM_MUTATE_SUBCOMMANDS,
	SED_SCRIPT_BINARIES,
	type ShellVarContext,
	type ShellWord,
	UNRESOLVED_PATH,
	YARN_BINARIES,
	YARN_MUTATE_SUBCOMMANDS,
	builtinUsesDangerousArraySubscript,
	canonicalPackageBinary,
	firstPositionalIndex,
	firstPositionalSubcommand,
	gitAliasLookup,
	gitAliasScope,
	gitConfigOverrides,
	inspectShellCommand,
	isReadOnlyGitAction,
	isScriptAnalyzedHead,
	mergeGitAliasOverlays,
	mergePrefixEnv,
	resolveLauncherTarget,
	resolveWordText,
	scanLauncherWordStarts,
	splitShellSegments,
	stripGitConfigComment,
	tokenizeSegment,
	unwrapCommandTokens,
} from "./shell-scan.ts";
import { parseAwkArgs, parseSedPerlArgs, sedScriptRunsCommandText } from "./script-parse.ts";

/**
 * `sed`/`ed`/`awk` scripts can run shell commands: `sed 'e git stash' f` executes `git stash` once per input line, `printf …
 * | sed e` hands every line to the shell, and awk `system(...)`/`print | "cmd"`/`"cmd" | getline` execute commands. `ed`/`ex`/`red`
 * read their whole script from stdin, and `sed -f script`/`awk -f script` read a file the guard cannot see, so all of those are
 * treated as dynamic text the same way a stdin-fed shell is.
 */
function tokensRunDynamicScript(
	cmd: string,
	rest: string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
	awkPayloadIsDangerous: (command: string) => boolean,
): boolean {
	if (!isScriptAnalyzedHead(cmd)) return false;
	if (SED_SCRIPT_BINARIES.has(cmd)) {
		if (cmd !== "sed" && cmd !== "gsed") return true;
		const parsed = parseSedPerlArgs("sed", rest);
		if (parsed.programFromFile) return true;
		return parsed.scripts.some((script) => sedScriptRunsCommandText(script.text));
	}
	const resolvedRest = rest.map((arg, i) => resolveWordText(raw?.[i], arg, ctx) ?? UNRESOLVED_PATH);
	if (resolvedRest.some((arg) => arg === UNRESOLVED_PATH || arg.includes(UNRESOLVED_PATH))) return true;
	const parsed = parseAwkArgs(resolvedRest);
	if (parsed.programFromFile) return true;
	return parsed.programs.some((program) => {
		const analysis = analyzeAwkCommand([`--source=${program}`]);
		if (analysis.dynamic) return true;
		return analysis.payloads.some((payload) => awkPayloadIsDangerous(payload));
	});
}

function tokensInvokeGitStash(
	cmd: string,
	rest: string[],
	cwd?: string,
	hops = 0,
	env?: Map<string, string>,
	raw?: readonly ShellWord[],
	inherited?: InheritedGitConfig,
	overlay?: GitAliasOverlay,
): boolean {
	if (cmd !== "git" && cmd !== "git.exe") return false;
	const idx = firstPositionalIndex(rest, GIT_GLOBAL_OPTS_WITH_VALUE, raw);
	if (idx < 0) return false;
	const sub = rest[idx]!;
	// `git $(echo stash)` / `git $SUB`: the subcommand word was folded from an expansion, so it can only be read as unknown.
	if (!sub || raw?.[idx]?.expanded === true) return true;
	if (sub === "stash") return true;
	// A builtin always wins over `alias.<name>` (`git -c alias.log=stash log` still runs the builtin `log`), so an alias
	// configured under a builtin name never executes and must not block ordinary work.
	// The builtin test is case-sensitive on purpose: git dispatches the typed spelling, and `LOG` is not the builtin `log`,
	// so `git -c alias.LOG=stash LOG` really stashes (config keys are case-insensitive, which is why the alias lookup below
	// still lowercases the name).
	if (GIT_BUILTIN_SUBCOMMANDS.has(sub)) return false;
	if (hops >= ALIAS_MAX_HOPS || sub.includes("/")) return false;
	const overrides = gitConfigOverrides(rest, env, raw, inherited);
	const alias = gitAliasLookup(sub, gitAliasScope(rest, idx, cwd), overrides, env, overlay);
	if (alias === undefined) return false;
	// A `--config-env` alias whose variable is unset, or a config source the guard cannot mirror, cannot be resolved: stay
	// conservative and treat every non-builtin subcommand as a possible stash alias (builtins always win over aliases in git).
	if ("unknown" in alias) return !GIT_BUILTIN_SUBCOMMANDS.has(sub);
	const trailing = rest.slice(idx + 1);
	// `-c` overrides stay in force for the rest of the invocation, so the expanded chain needs the leading option tokens again.
	const globalOpts = rest.slice(0, idx);
	const value = alias.value.trim();
	if (!value) return false;
	// The effective alias table travels into the expansion: an inner `git x` sees the outer `-c`/`--config-env` values
	// exactly as the real child process does, so a nested `!` alias cannot hide a stash behind a missing context.
	const nested: InheritedGitConfig = {
		values: new Map([...overrides.values].filter(([key]) => key.startsWith("alias."))),
		unresolvedAliases: overrides.unresolvedAliases,
		configUnknown: overrides.configUnknown,
	};
	// `!command` aliases run through the shell (`alias.x=!git stash`); plain aliases are git command lines (`alias.x=stash -m`).
	if (value.startsWith("!")) {
		const aliasCwd = gitAliasScope(rest, idx, cwd).cwd;
		const payload = [value.slice(1).trim(), ...trailing].filter(Boolean).join(" ");
		return inspectShellCommand(
			payload,
			1,
			(inner, innerRest, innerEnv, innerCwd, innerRaw, _seg, _headExpanded, innerCtx) =>
				tokensInvokeGitStash(
					inner,
					innerRest,
					innerCwd ?? aliasCwd,
					hops + 1,
					mergePrefixEnv(env, innerEnv),
					innerRaw,
					nested,
					mergeGitAliasOverlays(overlay, innerCtx?.gitAliasOverlay),
				),
			aliasCwd,
			undefined,
			false,
			undefined,
			overlay,
		);
	}
	// A plain alias value that carries a `#`/`;` token never runs: git refuses the expansion
	// (`git -c 'alias.x=stash # c' x` → "fatal: subcommand wasn't specified"), so no stash happens.
	if (stripGitConfigComment(value) !== value) return false;
	const expanded = tokenizeSegment(value)[0] ?? [];
	const words = expanded.map((word) => word.text);
	const head = words[0];
	if (!head) return false;
	return tokensInvokeGitStash(
		"git",
		[...globalOpts, head, ...words.slice(1), ...trailing],
		cwd,
		hops + 1,
		env,
		undefined,
		nested,
		overlay,
	);
}

function tokensInvokePkgInstall(cmd: string, rest: string[], hops = 0, raw?: readonly ShellWord[]): boolean {
	if (hops < LAUNCHER_MAX_HOPS) {
		const launched = resolveLauncherTarget(cmd, rest, raw);
		// An expansion-built launcher target or manager subcommand cannot be resolved: treat it as a possible `install`.
		if (launched === "unknown") return true;
		if (launched) return tokensInvokePkgInstall(launched.cmd, launched.rest, hops + 1, raw?.slice(rest.length - launched.rest.length));
	}
	const bin = canonicalPackageBinary(cmd);
	if (PNPM_BINARIES.has(cmd) || PNPM_BINARIES.has(bin)) {
		const { sub, unknown } = firstPositionalSubcommand(rest, PNPM_OPTS_WITH_VALUE, raw, PNPM_BOOL_OPTS);
		if (unknown) return true;
		return Boolean(sub && PNPM_MUTATE_SUBCOMMANDS.has(sub.toLowerCase()));
	}
	if (NPM_BINARIES.has(cmd) || NPM_BINARIES.has(bin)) {
		const { sub, unknown } = firstPositionalSubcommand(rest, NPM_OPTS_WITH_VALUE, raw, NPM_BOOL_OPTS);
		if (unknown) return true;
		return Boolean(sub && NPM_MUTATE_SUBCOMMANDS.has(sub.toLowerCase()));
	}
	if (YARN_BINARIES.has(cmd) || YARN_BINARIES.has(bin)) {
		const { sub, flags, unknown } = firstPositionalSubcommand(rest, YARN_OPTS_WITH_VALUE, raw, YARN_BOOL_OPTS);
		if (unknown) return true;
		if (sub) return YARN_MUTATE_SUBCOMMANDS.has(sub.toLowerCase());
		// A bare `yarn` (without `--version`/`-v`/`--help`/`-h`) is equivalent to `yarn install`.
		const infoFlag = flags.some((flag) => flag === "--version" || flag === "-v" || flag === "-V" || flag === "--help" || flag === "-h");
		return !infoFlag;
	}
	if (BUN_BINARIES.has(cmd) || BUN_BINARIES.has(bin)) {
		const { sub, unknown } = firstPositionalSubcommand(rest, BUN_OPTS_WITH_VALUE, raw, BUN_BOOL_OPTS);
		if (unknown) return true;
		return Boolean(sub && BUN_MUTATE_SUBCOMMANDS.has(sub.toLowerCase()));
	}
	return false;
}

function tokensLinkWorktreeNodeModules(cmd: string, rest: string[]): boolean {
	if (!LN_BINARIES.has(cmd)) return false;
	let symbolic = false;
	let targetDir: string | undefined;
	const operands: string[] = [];
	let endOfOpts = false;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (!endOfOpts && arg === "--") {
			endOfOpts = true;
			continue;
		}
		if (!endOfOpts && arg.startsWith("-") && arg.length > 1) {
			if (arg === "--symbolic") {
				symbolic = true;
				continue;
			}
			if (arg.startsWith("--target-directory=")) {
				targetDir = arg.slice("--target-directory=".length);
				continue;
			}
			if (LN_OPTS_WITH_VALUE.has(arg)) {
				if ((arg === "-t" || arg === "--target-directory") && i + 1 < rest.length) {
					targetDir = rest[i + 1];
				}
				i++;
				continue;
			}
			// Combined short options (e.g. `-sfn`, `-sf`): not a long option but containing `s` means symlink creation.
			if (!arg.startsWith("--") && arg.includes("s")) {
				symbolic = true;
			}
			continue;
		}
		operands.push(arg);
	}
	if (!symbolic || operands.length === 0) return false;
	if (targetDir !== undefined) {
		return operands.some((src) => isNodeModulesPath(src));
	}
	if (operands.length === 1) {
		return isNodeModulesPath(operands[0]!);
	}
	const dest = operands[operands.length - 1]!;
	if (isNodeModulesPath(dest)) return true;
	const srcs = operands.slice(0, -1);
	return srcs.some((src) => isNodeModulesPath(src));
}

/**
 * Check whether a shell command invokes `git stash` (without false positives on comments, plain quoted text or other git
 * subcommands). A command position built by an expansion (`git $(echo stash)`, `SUB=stash; git $SUB`) fails closed: the
 * shell may fold it into the real word or drop it and shift the next word into that slot.
 */
export function containsGitStashCommand(
	command: string,
	depth = 0,
	cwd?: string,
	parsedProgram?: ShellProgram,
): boolean {
	return containsGitStashInternal(command, depth, cwd, undefined, parsedProgram);
}

function containsGitStashInternal(
	command: string,
	depth: number,
	cwd?: string,
	overlay?: GitAliasOverlay,
	parsedProgram?: ShellProgram,
): boolean {
	if (!command || depth > 4) return false;
	// No cheap substring gate here: the shell can split the subcommand across adjacent quoted/escaped fragments
	// (`git 'st'ash`, `git "st"ash`, `git st\ash`), which a plain /\bstash\b/ pre-check misses. The tokenizer below
	// merges those fragments before the matcher runs and still rejects quoting that keeps `stash` as one unrelated token
	// (e.g. `echo 'git stash'`, `rg "git stash"`, `# git stash`).
	// `cwd` lets the matcher resolve `alias.*` entries from the repository's own git config (`git config alias.q stash` then `git q`).
	return inspectShellCommand(
		command,
		depth,
		(cmd, rest, env, segmentCwd, raw, _segment, headExpanded, ctx) => {
			const activeOverlay = mergeGitAliasOverlays(overlay, ctx?.gitAliasOverlay);
			if (builtinUsesDangerousArraySubscript(cmd, rest, raw, ctx)) return true;
			if (headExpanded && [cmd, ...rest].some((word) => word === "stash")) return true;
			if (tokensInvokeGitStash(cmd, rest, segmentCwd, 0, env, raw, undefined, activeOverlay)) return true;
			if (
				tokensRunDynamicScript(cmd, rest, raw, ctx, (payload) =>
					containsGitStashInternal(payload, depth + 1, segmentCwd ?? cwd, activeOverlay),
				)
			)
				return true;
			return scanLauncherWordStarts(
				cmd,
				rest,
				raw,
				segmentCwd,
				depth,
				(inner, innerRest, innerRaw, innerEnv, innerCwd, _innerSegment, _innerHeadExpanded, innerCtx) =>
					tokensInvokeGitStash(
						inner,
						innerRest,
						innerCwd ?? segmentCwd,
						0,
						mergePrefixEnv(env, innerEnv),
						innerRaw,
						undefined,
						mergeGitAliasOverlays(activeOverlay, innerCtx?.gitAliasOverlay),
					),
				false,
				activeOverlay,
			);
		},
		cwd,
		undefined,
		false,
		undefined,
		overlay,
		parsedProgram,
	);
}

/** Check whether an unknown expanded binary (`$BIN install`, `$BIN -C dir add`) has a package-manager mutate word at subcommand position. */
function expandedHeadLooksLikePkgInstall(cmd: string, rest: readonly string[]): boolean {
	const words = [cmd, ...rest];
	for (let i = 0; i < words.length; i++) {
		const word = words[i]!;
		if (!word) continue;
		if (word === "--") break;
		if (ALL_PKG_MANAGER_OPTS_WITH_VALUE.has(word)) {
			i += 1;
			continue;
		}
		if (word.startsWith("-")) continue;
		return PACKAGE_MANAGER_MUTATE_SUBCOMMANDS.has(word.toLowerCase());
	}
	return false;
}

/** Resolve a git alias for dependency-install detection (`git config alias.i '!pnpm install' && git i`). */
function tokensInvokeGitDepInstall(
	cmd: string,
	rest: string[],
	cwd: string | undefined,
	env: Map<string, string> | undefined,
	raw: readonly ShellWord[] | undefined,
	inherited: InheritedGitConfig | undefined,
	overlay: GitAliasOverlay | undefined,
	depth: number,
	hops = 0,
): boolean {
	if (cmd !== "git" && cmd !== "git.exe") return false;
	const idx = firstPositionalIndex(rest, GIT_GLOBAL_OPTS_WITH_VALUE, raw);
	if (idx < 0) return false;
	const sub = rest[idx]!;
	if (!sub || raw?.[idx]?.expanded === true) return true;
	if (GIT_BUILTIN_SUBCOMMANDS.has(sub)) return false;
	if (hops >= ALIAS_MAX_HOPS || sub.includes("/")) return false;
	const overrides = gitConfigOverrides(rest, env, raw, inherited);
	const alias = gitAliasLookup(sub, gitAliasScope(rest, idx, cwd), overrides, env, overlay);
	if (alias === undefined) return false;
	if ("unknown" in alias) return true;
	const value = alias.value.trim();
	if (!value) return false;
	const nested: InheritedGitConfig = {
		values: new Map([...overrides.values].filter(([key]) => key.startsWith("alias."))),
		unresolvedAliases: overrides.unresolvedAliases,
		configUnknown: overrides.configUnknown,
	};
	const trailing = rest.slice(idx + 1);
	if (value.startsWith("!")) {
		const aliasCwd = gitAliasScope(rest, idx, cwd).cwd;
		const payload = [value.slice(1).trim(), ...trailing].filter(Boolean).join(" ");
		return containsWorktreeDepInstallInternal(payload, depth + 1, aliasCwd, nested, overlay);
	}
	if (stripGitConfigComment(value) !== value) return false;
	const expanded = tokenizeSegment(value)[0] ?? [];
	const words = expanded.map((word) => word.text);
	const head = words[0];
	if (!head) return false;
	const globalOpts = rest.slice(0, idx);
	return tokensInvokeGitDepInstall(
		"git",
		[...globalOpts, head, ...words.slice(1), ...trailing],
		cwd,
		env,
		undefined,
		nested,
		overlay,
		depth,
		hops + 1,
	);
}

/**
 * Check whether a shell command installs or rewrites dependencies through a package manager (allowing
 * `pnpm check`/`unit`/`typecheck`/`lint`/`run` and the like). Launchers (`npx`, `bunx`, `corepack`, `<manager> dlx|exec`) are
 * followed to their target binary, and an expansion-built command position fails closed for the same reason as `git`.
 */
export function containsWorktreeDepInstallCommand(
	command: string,
	depth = 0,
	cwd?: string,
	parsedProgram?: ShellProgram,
): boolean {
	return containsWorktreeDepInstallInternal(command, depth, cwd, undefined, undefined, parsedProgram);
}

function containsWorktreeDepInstallInternal(
	command: string,
	depth: number,
	cwd: string | undefined,
	inherited: InheritedGitConfig | undefined,
	overlay: GitAliasOverlay | undefined,
	parsedProgram?: ShellProgram,
): boolean {
	if (!command || depth > 4) return false;
	// No substring pre-gate: quotes/escapes can split the binary name itself (`p'n'pm`, `pn'pm'`), and a raw gate would miss it
	// before the tokenizer (which merges those fragments) gets a chance to run.
	return inspectShellCommand(
		command,
		depth,
		(cmd, rest, env, segmentCwd, raw, _segment, headExpanded, ctx) => {
			const activeOverlay = mergeGitAliasOverlays(overlay, ctx?.gitAliasOverlay);
			const activeCwd = segmentCwd ?? cwd;
			if (builtinUsesDangerousArraySubscript(cmd, rest, raw, ctx)) return true;
			if (headExpanded && expandedHeadLooksLikePkgInstall(cmd, rest)) return true;
			if (tokensInvokeGitDepInstall(cmd, rest, activeCwd, env, raw, inherited, activeOverlay, depth)) return true;
			if (tokensInvokePkgInstall(cmd, rest, 0, raw)) return true;
			if (
				tokensRunDynamicScript(cmd, rest, raw, ctx, (payload) =>
					containsWorktreeDepInstallInternal(payload, depth + 1, activeCwd, inherited, activeOverlay),
				)
			)
				return true;
			return scanLauncherWordStarts(
				cmd,
				rest,
				raw,
				activeCwd,
				depth,
				(inner, innerRest, innerRaw, innerEnv, innerCwd, _innerSegment, _innerHeadExpanded, innerCtx) =>
					tokensInvokePkgInstall(inner, innerRest, 0, innerRaw) ||
					tokensInvokeGitDepInstall(
						inner,
						innerRest,
						innerCwd ?? activeCwd,
						mergePrefixEnv(env, innerEnv),
						innerRaw,
						inherited,
						mergeGitAliasOverlays(activeOverlay, innerCtx?.gitAliasOverlay),
						depth,
					),
				false,
				activeOverlay,
			);
		},
		cwd,
		undefined,
		false,
		undefined,
		overlay,
		parsedProgram,
	);
}

/** Check whether a shell command tries to symlink the whole `node_modules` directory into the workspace via `ln -s` (allowing symlinks that point at a `/tmp` build directory). */
export function containsWorktreeNodeModulesSymlinkCommand(
	command: string,
	depth = 0,
	parsedProgram?: ShellProgram,
): boolean {
	if (!command || depth > 4) return false;
	// Same reasoning as the install check: `l'n'` / `l\n` spell `ln`, and `node_'modules'` spells the protected target, so the
	// cheap substring pre-gate would answer false before tokenization could merge the fragments.
	return inspectShellCommand(
		command,
		depth,
		(cmd, rest, _env, _cwd, raw, _segment, headExpanded) => {
			if (headExpanded) {
				const words = [cmd, ...rest];
				for (let i = 0; i < words.length; i++) {
					const word = words[i]!;
					if (LN_BINARIES.has(commandBasename(word)) && tokensLinkWorktreeNodeModules(commandBasename(word), words.slice(i + 1))) {
						return true;
					}
				}
				// The binary itself came from an expansion (`$(echo ln) -s /x node_modules`), so the literal `ln` never
				// reaches `tokensLinkWorktreeNodeModules`; any dynamic head touching `ln`/`node_modules` must stay blocked.
				if (words.some((word) => LN_BINARIES.has(commandBasename(word)) || isNodeModulesPath(word))) return true;
			}
			if (tokensLinkWorktreeNodeModules(cmd, rest)) return true;
			return scanLauncherWordStarts(cmd, rest, raw, undefined, depth, (inner, innerRest) =>
				tokensLinkWorktreeNodeModules(inner, innerRest),
			);
		},
		undefined,
		undefined,
		false,
		undefined,
		undefined,
		parsedProgram,
	);
}

const PURE_SLEEP_HEADS = new Set(["sleep", "sleep.exe", "start-sleep"]);

const PURE_SLEEP_NOOP_HEADS = new Set(["true", ":"]);

/**
 * Whether a shell command consists exclusively of standalone `sleep` / `Start-Sleep` / Windows `timeout /t` calls
 * (plus optional comments or trivial no-ops `true` / `:`), with no real work before or after.
 *
 * Compound commands that actually do work (e.g. `node server.js & sleep 2 && curl ...`, `for ...; do curl ...; sleep 1; done`,
 * `sleep 1 && git status`, or `rg "sleep 30"`) return `false` and remain allowed.
 */
export function isPureSleepCommand(command: string, depth = 0, parsedProgram?: ShellProgram): boolean {
	if (!command || !command.trim() || depth > 4) return false;
	const usePreparsed = Boolean(parsedProgram && parsedProgram.source === command);
	const { segments, substitutions } = usePreparsed
		? {
				segments: parsedProgram!.segments.map((seg) => seg.raw),
				substitutions: parsedProgram!.substitutions.map((sub) => sub.body),
			}
		: splitShellSegments(command);
	if (substitutions.length > 0) return false;
	let sawSleep = false;
	for (let segIndex = 0; segIndex < segments.length; segIndex++) {
		const segment = segments[segIndex]!;
		const variants = usePreparsed ? parsedProgram!.segments[segIndex]!.wordVariants : tokenizeSegment(segment);
		for (const rawWords of variants) {
			const words = rawWords;
			const tokens = words.map((word) => word.text);
			if (tokens.length === 0) continue;
			// Windows `timeout /t 30` (checked before `unwrapCommandTokens`, which treats POSIX `timeout <dur> <cmd>` as a launcher).
			const firstNonAssign = tokens.findIndex((tok) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok));
			if (
				firstNonAssign >= 0 &&
				commandBasename(tokens[firstNonAssign]!) === "timeout" &&
				tokens.slice(firstNonAssign + 1).some((arg) => /^\/t$/i.test(arg))
			) {
				sawSleep = true;
				continue;
			}
			const unwrapped = unwrapCommandTokens(tokens);
			if (!unwrapped) return false;
			const cmd = unwrapped.cmd.toLowerCase();
			if (PURE_SLEEP_HEADS.has(cmd)) {
				sawSleep = true;
				continue;
			}
			if (PURE_SLEEP_NOOP_HEADS.has(cmd)) continue;
			if (SHELL_BINARIES.has(cmd) && depth < 4) {
				const inner = parseShellArgs(unwrapped.rest, cmd).commandString?.word;
				if (inner && isPureSleepCommand(inner, depth + 1)) {
					sawSleep = true;
					continue;
				}
			}
			return false;
		}
	}
	return sawSleep;
}

const SHARED_GIT_COMMONDIR_ALWAYS_MUTATE_SUBCOMMANDS = new Set([
	"update-ref",
	"gc",
	"repack",
	"prune",
	"prune-packed",
	"pack-refs",
	"maintenance",
	"filter-branch",
	"replace",
]);

const SHARED_GIT_COMMONDIR_CONDITIONAL_SUBCOMMANDS = new Set([
	"worktree",
	"branch",
	"tag",
	"symbolic-ref",
	"remote",
	"config",
	"reflog",
]);

function gitConfigArgsMutate(args: readonly string[]): { mutates: boolean; globalOrSystem: boolean } {
	let globalOrSystem = false;
	let hasReadAction = false;
	let hasWriteAction = false;
	let afterDoubleDash = false;
	const positionals: string[] = [];
	const valueFlags = new Set(["--type", "--default", "--file", "-f", "--blob", "--comment", "--value"]);
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (!arg) continue;
		if (!afterDoubleDash && arg === "--") {
			afterDoubleDash = true;
			continue;
		}
		if (!afterDoubleDash && arg.startsWith("-") && arg !== "-") {
			if (arg === "--global" || arg === "--system") globalOrSystem = true;
			if (
				arg === "--get" ||
				arg === "--get-all" ||
				arg === "--get-regexp" ||
				arg === "--get-urlmatch" ||
				arg === "--list" ||
				arg === "-l"
			) {
				hasReadAction = true;
				continue;
			}
			if (
				arg === "-e" ||
				arg === "--edit" ||
				arg === "--add" ||
				arg === "--unset" ||
				arg === "--unset-all" ||
				arg === "--replace-all" ||
				arg === "--rename-section" ||
				arg === "--remove-section" ||
				arg === "--fixed-value"
			) {
				hasWriteAction = true;
				continue;
			}
			if (!arg.startsWith("--") && arg.slice(1).includes("e")) hasWriteAction = true;
			if (valueFlags.has(arg)) i += 1;
			continue;
		}
		positionals.push(arg);
	}
	const verb = positionals[0]?.toLowerCase();
	if (verb === "get" || verb === "list") {
		return { mutates: hasWriteAction, globalOrSystem };
	}
	if (verb === "set" || verb === "unset" || verb === "edit" || verb === "rename-section" || verb === "remove-section") {
		return { mutates: true, globalOrSystem };
	}
	if (hasWriteAction) return { mutates: true, globalOrSystem };
	if (hasReadAction) return { mutates: false, globalOrSystem };
	// Plain `git config <key>` reads; `git config <key> <value>` writes.
	return { mutates: positionals.length >= 2, globalOrSystem };
}

function gitSubcommandMutatesSharedCommonDir(
	sub: string | undefined,
	subArgs: string[],
): { mutates: boolean; scopeAgnostic?: boolean } {
	if (!sub) return { mutates: false };
	const lower = sub.toLowerCase();
	if (SHARED_GIT_COMMONDIR_ALWAYS_MUTATE_SUBCOMMANDS.has(lower)) {
		return { mutates: true };
	}
	if (!SHARED_GIT_COMMONDIR_CONDITIONAL_SUBCOMMANDS.has(lower)) {
		return { mutates: false };
	}
	if (lower === "config") {
		const check = gitConfigArgsMutate(subArgs);
		return { mutates: check.mutates, scopeAgnostic: check.globalOrSystem };
	}
	return { mutates: !isReadOnlyGitAction(lower, subArgs) };
}

function scanProjectGitMutations(
	command: string,
	baseCwd: string,
	repoRoot: string | undefined,
	depth: number,
	matchesMutation: (sub: string | undefined, subArgs: string[]) => { mutates: boolean; scopeAgnostic?: boolean },
	expandedHeadMatches: (words: readonly string[]) => boolean,
	parsedProgram?: ShellProgram,
): boolean {
	if (!command || depth > 4) return false;
	const projectRoots = [repoRoot ? canonicalExistingPath(repoRoot) : undefined, findNearestGitRoot(baseCwd)]
		.filter((root): root is string => Boolean(root && root.trim()))
		.map((root) => root.replace(/\\/g, "/").replace(/\/+$/, ""))
		.filter((root, idx, all) => all.indexOf(root) === idx);
	if (projectRoots.length === 0) return false;
	const isInProjectRepo = (dir: string): boolean => {
		if (dir === CWD_UNKNOWN) return true;
		const abs = canonicalExistingPath(isAbsolute(dir) ? dir : resolve(baseCwd, dir))
			.replace(/\\/g, "/")
			.replace(/\/+$/, "");
		return projectRoots.some((root) => abs === root || abs.startsWith(`${root}/`));
	};
	function scanRawShell(
		shellCommand: string,
		scanDepth: number,
		startCwd: string,
		inherited?: InheritedGitConfig,
		initialEnv?: Map<string, string>,
		initialHops = 0,
		overlay?: GitAliasOverlay,
		preparsed?: ShellProgram,
	): boolean {
		if (!shellCommand || scanDepth > 4) return false;
		return inspectShellCommand(
			shellCommand,
			scanDepth,
			(cmd, rest, env, cwd, raw, _segment, headExpanded, ctx) => {
				const segmentEnv = mergePrefixEnv(initialEnv, env);
				const effectiveCwd = cwd ?? startCwd;
				const activeOverlay = mergeGitAliasOverlays(overlay, ctx?.gitAliasOverlay);
				const detect = (
					innerCmd: string,
					innerRest: string[],
					innerRaw?: readonly ShellWord[],
					innerEnv?: Map<string, string>,
					innerCwd?: string,
					innerHeadExpanded?: boolean,
					innerOverlay?: GitAliasOverlay,
				): boolean => {
					const targetCwd = innerCwd ?? effectiveCwd;
					const targetEnv = mergePrefixEnv(segmentEnv, innerEnv);
					return detectsGitMutation(
						innerCmd,
						innerRest,
						targetEnv,
						targetCwd,
						Boolean(innerHeadExpanded),
						innerRaw,
						inherited,
						initialHops,
						scanDepth,
						mergeGitAliasOverlays(activeOverlay, innerOverlay),
					);
				};
				if (detect(cmd, rest, raw, undefined, effectiveCwd, Boolean(headExpanded))) return true;
				return scanLauncherWordStarts(
					cmd,
					rest,
					raw,
					cwd,
					scanDepth,
					(inner, innerRest, innerRaw, innerEnv, innerCwd, _innerSegment, innerHeadExpanded, innerCtx) =>
						detect(inner, innerRest, innerRaw, innerEnv, innerCwd, innerHeadExpanded, innerCtx?.gitAliasOverlay),
					false,
					activeOverlay,
				);
			},
			startCwd,
			undefined,
			false,
			undefined,
			overlay,
			preparsed,
		);
	}
	function detectsGitMutation(
		cmd: string,
		rest: string[],
		env: Map<string, string> | undefined,
		cwd: string | undefined,
		headExpanded: boolean,
		raw?: readonly ShellWord[],
		inherited?: InheritedGitConfig,
		hops = 0,
		scanDepth = depth,
		overlay?: GitAliasOverlay,
	): boolean {
		if (headExpanded) {
			const words = [cmd, ...rest];
			if (expandedHeadMatches(words) && isInProjectRepo(cwd ?? baseCwd)) return true;
			if (cmd !== "git" && cmd !== "git.exe") return false;
		}
		if (cmd !== "git" && cmd !== "git.exe") return false;
		let gitCwd = cwd ?? baseCwd;
		const targetDirs: string[] = [];
		const envWorkTree = env?.get("GIT_WORK_TREE");
		if (envWorkTree) targetDirs.push(isAbsolute(envWorkTree) ? envWorkTree : resolve(gitCwd, envWorkTree));
		const envGitDir = env?.get("GIT_DIR");
		if (envGitDir) targetDirs.push(isAbsolute(envGitDir) ? envGitDir : resolve(gitCwd, envGitDir));
		let subIdx = rest.length;
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i]!;
			if (!arg) continue;
			const redirSpan = redirectTokenSpanAt(rest, i, {
				...(raw ? { isRedirectOperator: (idx) => raw[idx]?.redirectOperator === true } : {}),
			});
			if (redirSpan > 0) {
				i += redirSpan - 1;
				continue;
			}
			if (arg === "--") {
				subIdx = i + 1;
				break;
			}
			if (!arg.startsWith("-")) {
				subIdx = i;
				break;
			}
			if (arg === "-C" && i + 1 < rest.length) {
				const nextDir = rest[i + 1]!;
				gitCwd = gitCwd === CWD_UNKNOWN ? CWD_UNKNOWN : isAbsolute(nextDir) ? nextDir : resolve(gitCwd, nextDir);
				i += 1;
				continue;
			}
			if (arg.startsWith("-C") && arg.length > 2) {
				const nextDir = arg.slice(2);
				gitCwd = gitCwd === CWD_UNKNOWN ? CWD_UNKNOWN : isAbsolute(nextDir) ? nextDir : resolve(gitCwd, nextDir);
				continue;
			}
			if ((arg === "--work-tree" || arg === "--git-dir") && i + 1 < rest.length) {
				const nextDir = rest[i + 1]!;
				targetDirs.push(gitCwd === CWD_UNKNOWN ? CWD_UNKNOWN : isAbsolute(nextDir) ? nextDir : resolve(gitCwd, nextDir));
				i += 1;
				continue;
			}
			if (arg.startsWith("--work-tree=") || arg.startsWith("--git-dir=")) {
				const nextDir = arg.slice(arg.indexOf("=") + 1);
				targetDirs.push(gitCwd === CWD_UNKNOWN ? CWD_UNKNOWN : isAbsolute(nextDir) ? nextDir : resolve(gitCwd, nextDir));
				continue;
			}
			if (GIT_GLOBAL_OPTS_WITH_VALUE.has(arg)) i += 1;
		}
		targetDirs.push(gitCwd);
		const sub = rest[subIdx];
		const subArgs: string[] = [];
		for (let i = subIdx + 1; i < rest.length; i++) {
			const redirSpan = redirectTokenSpanAt(rest, i, {
				...(raw ? { isRedirectOperator: (idx) => raw[idx]?.redirectOperator === true } : {}),
			});
			if (redirSpan > 0) {
				i += redirSpan - 1;
				continue;
			}
			subArgs.push(rest[i]!);
		}
		const targetsProject = targetDirs.some((dir) => isInProjectRepo(dir));
		if (subIdx < rest.length && raw?.[subIdx]?.expanded === true) return targetsProject;
		if (sub && !GIT_BUILTIN_SUBCOMMANDS.has(sub) && !sub.includes("/") && hops < ALIAS_MAX_HOPS) {
			const overrides = gitConfigOverrides(rest, env, raw, inherited);
			const alias = gitAliasLookup(sub, gitAliasScope(rest, subIdx, cwd ?? baseCwd), overrides, env, overlay);
			if (alias !== undefined) {
				if ("unknown" in alias) return true;
				const value = alias.value.trim();
				if (value) {
					const nested: InheritedGitConfig = {
						values: new Map([...overrides.values].filter(([key]) => key.startsWith("alias."))),
						unresolvedAliases: overrides.unresolvedAliases,
						configUnknown: overrides.configUnknown,
					};
					if (value.startsWith("!")) {
						const payload = [value.slice(1).trim(), ...subArgs].filter(Boolean).join(" ");
						return scanRawShell(payload, scanDepth + 1, gitCwd, nested, env, hops + 1, overlay);
					}
					if (stripGitConfigComment(value) !== value) return false;
					const expanded = tokenizeSegment(value)[0] ?? [];
					const words = expanded.map((word) => word.text);
					const head = words[0];
					if (!head) return false;
					return detectsGitMutation(
						"git",
						[...rest.slice(0, subIdx), head, ...words.slice(1), ...subArgs],
						env,
						cwd,
						false,
						undefined,
						nested,
						hops + 1,
						scanDepth,
						overlay,
					);
				}
			}
		}
		const verdict = matchesMutation(sub, subArgs);
		if (!verdict.mutates) return false;
		return verdict.scopeAgnostic ? true : targetsProject;
	}
	return scanRawShell(command, depth, baseCwd, undefined, undefined, 0, undefined, parsedProgram);
}

/**
 * Check whether a shell command invokes a mutating `git worktree` subcommand (`add`/`remove`/`move`/`prune`/`lock`/`unlock`/`repair`)
 * against the current project repository (even in non-isolated single-writer sessions), so members always create and drop
 * experimental scratch worktrees strictly inside their own member folder via the `worktree` tool.
 */
export function containsRawGitWorktreeMutateCommand(
	command: string,
	baseCwd: string,
	repoRoot?: string,
	depth = 0,
	parsedProgram?: ShellProgram,
): boolean {
	return scanProjectGitMutations(
		command,
		baseCwd,
		repoRoot,
		depth,
		(sub, subArgs) => ({
			mutates: sub?.toLowerCase() === "worktree" && !isReadOnlyGitAction(sub, subArgs),
		}),
		(words) => {
			const wtIdx = words.findIndex((word) => word.toLowerCase() === "worktree");
			return wtIdx >= 0 && !isReadOnlyGitAction("worktree", words.slice(wtIdx + 1));
		},
		parsedProgram,
	);
}

/**
 * Focused static guard for shared `.git/commondir` ref/config/worktree/maintenance mutations
 * (`git branch -d/-D/-f/-m`, `git tag`, `git update-ref`, `git symbolic-ref`, `git worktree`, `git remote`,
 * `git config` writes, `git gc/repack/prune`, `git reflog expire/delete`).
 *
 * Used when Linux `bwrap` (`worktreeSandboxCommand`) already enforces kernel-level `EROFS` isolation for
 * foreign-path file writes, letting isolated bash execution skip the heavy static cross-worktree heuristics
 * while still refusing shared repository metadata mutations with a clear, actionable message.
 */
export function containsSharedGitCommonDirMutateCommand(
	command: string,
	baseCwd: string,
	repoRoot?: string,
	depth = 0,
	parsedProgram?: ShellProgram,
): boolean {
	return scanProjectGitMutations(
		command,
		baseCwd,
		repoRoot,
		depth,
		gitSubcommandMutatesSharedCommonDir,
		(words) => {
			for (let i = 0; i < words.length; i++) {
				const lower = words[i]!.toLowerCase();
				if (
					SHARED_GIT_COMMONDIR_ALWAYS_MUTATE_SUBCOMMANDS.has(lower) ||
					(SHARED_GIT_COMMONDIR_CONDITIONAL_SUBCOMMANDS.has(lower) &&
						gitSubcommandMutatesSharedCommonDir(lower, words.slice(i + 1)).mutates)
				) {
					return true;
				}
			}
			return false;
		},
		parsedProgram,
	);
}

const ISOLATED_SANDBOX_GIT_WRITE_SUBCOMMANDS = new Set([
	"add",
	"commit",
	"cherry-pick",
	"revert",
	"merge",
	"rebase",
	"am",
]);

function gitSubcommandWritesIsolatedGitObjects(
	sub: string | undefined,
	subArgs: readonly string[],
): { mutates: boolean } {
	if (!sub) return { mutates: false };
	const lower = sub.toLowerCase();
	if (!ISOLATED_SANDBOX_GIT_WRITE_SUBCOMMANDS.has(lower)) return { mutates: false };
	if (lower === "add" && subArgs.some((a) => a === "-n" || a === "--dry-run")) {
		return { mutates: false };
	}
	if (lower === "commit" && subArgs.some((a) => a === "--dry-run")) {
		return { mutates: false };
	}
	return { mutates: true };
}

/**
 * Detect `git add` / `git commit` / `git cherry-pick` / `git merge` / `git rebase` / `git revert` / `git am`
 * targeting the isolated project worktree when running inside the Linux `bwrap` sandbox (where shared
 * `.git/objects` and `.git/refs/heads` are intentionally mounted read-only). Commands targeting external
 * `/tmp` repositories (e.g. `git -C /tmp/fixture add . && git -C /tmp/fixture commit`) are ignored.
 */
export function containsIsolatedGitCommitCommand(
	command: string,
	baseCwd: string,
	repoRoot?: string,
	depth = 0,
	parsedProgram?: ShellProgram,
): boolean {
	return scanProjectGitMutations(
		command,
		baseCwd,
		repoRoot,
		depth,
		gitSubcommandWritesIsolatedGitObjects,
		(words) =>
			words.some((w, i) => {
				const lower = w.toLowerCase();
				return (
					ISOLATED_SANDBOX_GIT_WRITE_SUBCOMMANDS.has(lower) &&
					gitSubcommandWritesIsolatedGitObjects(lower, words.slice(i + 1)).mutates
				);
			}),
		parsedProgram,
	);
}
