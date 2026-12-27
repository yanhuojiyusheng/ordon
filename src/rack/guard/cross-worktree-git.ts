/**
 * Foreign-repository git subcommand, config, env, alias, and option-target analyzers for cross-worktree guard.
 *
 * Strictly strip-types safe (relative value imports keep the `.ts` suffix; zero heavy dependencies).
 */

import { isAbsolute, resolve } from "node:path";
import {
	ALIAS_MAX_HOPS,
	CWD_UNKNOWN,
	type DirOptionMatch,
	DYNAMIC_EXECUTABLE_GIT_ENV_VALUE,
	EXECUTABLE_GIT_ENV_VARS,
	GIT_BUILTIN_SUBCOMMANDS,
	GIT_GLOBAL_OPTS_WITH_VALUE,
	type ResolvedOptionTarget,
	firstPositionalIndex,
	gitAliasLookup,
	gitAliasScope,
	gitConfigOverrides,
	gitSubcommandHasCommandExecutionOption,
	isLiteralConfigValue,
	isReadOnlyGitAction,
	matchLongOptionPrefix,
	resolveWordText,
	stripGitConfigComment,
	tokenizeSegment,
	type InheritedGitConfig,
	type ShellVarContext,
	type ShellWord,
} from "./shell-scan.ts";
import {
	isForeignRepoPath,
	resolveOptionTarget,
	type CrossWorktreeNestedChecker,
} from "./cross-worktree-common.ts";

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
export function gitExecutableConfigMutatesForeign(
	rest: string[],
	subIdx: number,
	raw: readonly ShellWord[] | undefined,
	baseCwd: string,
	repoRoot: string | undefined,
	gitCwd: string,
	ownWorktreesDir: string | undefined,
	depth: number,
	env: Map<string, string> | undefined,
	inherited: InheritedGitConfig | undefined,
	checkNested: CrossWorktreeNestedChecker,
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
			checkNested(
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
	checkNested: CrossWorktreeNestedChecker,
): boolean {
	if (!env) return false;
	for (const name of EXECUTABLE_GIT_ENV_VARS) {
		const value = env.get(name);
		if (value === undefined) continue;
		if (value === DYNAMIC_EXECUTABLE_GIT_ENV_VALUE) return true;
		if (
			checkNested(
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

export function tokensMutateForeignGit(
	cmd: string,
	rest: string[],
	env: Map<string, string> | undefined,
	currentCwd: string,
	baseCwd: string,
	repoRoot: string | undefined,
	ownWorktreesDir: string | undefined,
	raw: readonly ShellWord[] | undefined,
	inherited: InheritedGitConfig | undefined,
	hops: number,
	depth: number,
	ctx: ShellVarContext | undefined,
	checkNested: CrossWorktreeNestedChecker,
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
	if (executableGitEnvMutatesForeign(env, baseCwd, repoRoot, gitCwd, ownWorktreesDir, depth, checkNested)) return true;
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
			checkNested,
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
				return checkNested(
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
				checkNested,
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


export function isReadOnlyGitCommandForUnknownCwd(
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
