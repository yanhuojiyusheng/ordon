import { isAbsolute, resolve } from "node:path";
import type { WriteScopeEntry } from "../../workflow/brief.ts";
import { isReadOnlyCommand, rewriteReadOnlyBashToolCall } from "../../workflow/readonly.ts";
import { parseShellProgram, visitShellProgram } from "../../workflow/shell-program.ts";
import { containsCrossWorktreeWriteCommand } from "./cross-worktree-guard.ts";
import {
	containsGitStashCommand,
	containsIsolatedGitCommitCommand,
	containsRawGitWorktreeMutateCommand,
	containsSharedGitCommonDirMutateCommand,
	containsWorktreeDepInstallCommand,
	containsWorktreeNodeModulesSymlinkCommand,
	isPureSleepCommand,
} from "./git-mutate-guard.ts";
import {
	canonicalExistingPath,
	findNearestGitRoot,
	findWriteScopeViolationPath,
	isIsolatedWorktreeDir,
	isManagerRootRepoWritePath,
	isReadOnlyTaskAllowedWritePath,
	isSafeScratchDest,
	isWorktreeNodeModulesWritePath,
	isWorktreeOutOfBoundsWritePath,
	normalizeToolInputPath,
	remapRelativeStewardTmpPath,
	resolveWorktreeMainRoot,
	rewriteWorktreeBashEnv,
} from "./path-policy.ts";
import {
	MANAGER_ROOT_BASH_BLOCK_REASON,
	MANAGER_ROOT_WRITE_BLOCK_REASON,
	READONLY_ROLE_BASH_BLOCK_REASON,
	READONLY_TASK_BASH_BLOCK_REASON,
	READONLY_TASK_WRITE_BLOCK_REASON,
	STEWARD_WORKTREE_PATH,
	WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON,
	WORKTREE_DEP_INSTALL_BLOCK_REASON,
	WORKTREE_NODE_MODULES_SYMLINK_BLOCK_REASON,
	WORKTREE_NODE_MODULES_WRITE_BLOCK_REASON,
	WORKTREE_OUTSIDE_WRITE_BLOCK_REASON,
	WORKTREE_PURE_SLEEP_BLOCK_REASON,
	WORKTREE_RAW_GIT_WORKTREE_BLOCK_REASON,
	WORKTREE_SANDBOX_GIT_COMMIT_BLOCK_REASON,
	WORKTREE_SHARED_GIT_COMMONDIR_BLOCK_REASON,
	WORKTREE_STASH_BLOCK_REASON,
	formatDeliveredFrozenBlockReason,
	formatWriteScopeBlockReason,
} from "./reasons.ts";

/**
 * `tool_call` guard for isolation worktrees and dependency safety:
 * - `write` / `edit`: hard-block out-of-bounds writes to paths outside `.pi/steward/tmp/**` in read-only analysis tasks (`readOnlyTask: true`),
 *   targets landing in an isolation worktree's `node_modules/**`, out-of-bounds rewrites of the main repo root or other task worktrees from an isolation session,
 *   and direct rewrites of the root main directory by a `manager` who has not yet entered the department worktree in a git repo;
 * - `bash` / `powershell`：
 *   - hard-block whole-directory symlinks of `node_modules` / `.pnpm` in any member session (including `/tmp`-pointing whole-directory links, to prevent reverse rewrites of the main repo's `.pnpm`);
 *   - hard-block `git stash` (including spellings through git aliases: `git -c alias.x=stash x` or a configured `git config alias.q stash` + `git q`) and
 *     package-manager install/dependency-rewriting commands inside an isolation worktree (or when a command explicitly points at a steward worktree), resolving
 *     launchers such as `npx`/`pnpx`/`corepack`/`yarn dlx` to the binary they actually run.
 */
export function checkWorktreeToolCall(
	record: { toolName?: string; input?: Record<string, unknown>; args?: Record<string, unknown> },
	cwd: string,
	options: {
		isolated?: boolean;
		repoRoot?: string;
		role?: string;
		readOnlyTask?: boolean;
		deliveredFrozen?: boolean;
		writeScope?: readonly WriteScopeEntry[];
		taskWorktreeId?: string;
		worktreePath?: string;
		ownWorktreesDir?: string;
		/**
		 * True ONLY when the caller has verified that Linux `bwrap` (`worktreeSandboxCommand`) will wrap this `bash`
		 * command with `--ro-bind / / --bind <ownWorktree>`, delegating foreign-path file-write isolation to the kernel
		 * mount namespace (`EROFS`). In that mode the static guard focuses on shared `.git/commondir` ref/config/worktree
		 * mutations, `git stash`, dependency installs, and `node_modules` symlinks, skipping the heavy heuristic
		 * `containsCrossWorktreeWriteCommand` pass (which stays active on non-bwrap degraded platforms).
		 */
		kernelWorktreeSandbox?: boolean;
	} = {},
): { block: true; reason: string } | undefined {
	const args = record.input ?? record.args;
	const isolated = options.isolated ?? isIsolatedWorktreeDir(cwd);
	// Only annotate when the session host (rack.ts) supplies the cwd's task worktree identity; direct callers without it keep the stable legacy reason.
	const frozenReason = formatDeliveredFrozenBlockReason(
		options.taskWorktreeId,
		options.taskWorktreeId ? (options.worktreePath ?? cwd) : undefined,
	);
	if (record.toolName === "write" || record.toolName === "edit") {
		const pathKey =
			typeof args?.path === "string"
				? "path"
				: typeof args?.file_path === "string"
					? "file_path"
					: typeof args?.filePath === "string"
						? "filePath"
						: undefined;
		let rawPath = pathKey && args ? (args[pathKey] as string) : undefined;
		// When running inside an isolated worktree (`cwd !== projectRoot`), remap relative `.pi/steward/tmp/...`
		// writes onto `<projectRoot>/.pi/steward/tmp/...` so read-only members never hit a self-contradictory
		// refusal and isolated writers never pollute the worktree checkout with a local `.pi/` directory.
		if (rawPath && pathKey && args) {
			const remapped = remapRelativeStewardTmpPath(rawPath, cwd, options.repoRoot);
			if (remapped) {
				args[pathKey] = remapped;
				rawPath = remapped;
			}
		}
		if (options.readOnlyTask) {
			if (!rawPath || !isReadOnlyTaskAllowedWritePath(rawPath, cwd, options.repoRoot)) {
				return { block: true, reason: READONLY_TASK_WRITE_BLOCK_REASON };
			}
			return undefined;
		}
		if (options.deliveredFrozen) {
			const allowReadOnlyTmp = Boolean(rawPath) && isReadOnlyTaskAllowedWritePath(rawPath!, cwd, options.repoRoot);
			let allowExternalScratch = false;
			if (!allowReadOnlyTmp && rawPath && isSafeScratchDest(rawPath)) {
				const normalizedRaw = normalizeToolInputPath(rawPath).trim().replace(/\\/g, "/");
				// No literal `$TMPDIR`/`${TMPDIR}` shortcut: Pi's `write`/`edit` never expand environment variables, so such a
				// path is an ordinary worktree-relative one (and a planted `$TMPDIR` symlink can point it into the main repo).
				const abs = canonicalExistingPath(isAbsolute(normalizedRaw) ? normalizedRaw : resolve(cwd, normalizedRaw))
					.replace(/\\/g, "/")
					.replace(/\/+$/, "");
				const normCwd = canonicalExistingPath(cwd).replace(/\\/g, "/").replace(/\/+$/, "");
				const roots = [resolveWorktreeMainRoot(cwd), options.repoRoot ? canonicalExistingPath(options.repoRoot.trim()) : undefined]
					.filter((root): root is string => Boolean(root && root.trim()))
					.map((root) => root.replace(/\\/g, "/").replace(/\/+$/, ""));
				const insideRepoOrWorktree =
					abs === normCwd ||
					abs.startsWith(`${normCwd}/`) ||
					roots.some((root) => abs === root || abs.startsWith(`${root}/`));
				allowExternalScratch = !insideRepoOrWorktree;
			}
			if (!allowReadOnlyTmp && !allowExternalScratch) {
				return { block: true, reason: frozenReason };
			}
			return undefined;
		}
		if (rawPath && isWorktreeNodeModulesWritePath(rawPath, cwd, isolated)) {
			return { block: true, reason: WORKTREE_NODE_MODULES_WRITE_BLOCK_REASON };
		}
		if (rawPath && isWorktreeOutOfBoundsWritePath(rawPath, cwd, isolated, options.repoRoot, options.ownWorktreesDir)) {
			return { block: true, reason: WORKTREE_OUTSIDE_WRITE_BLOCK_REASON };
		}
		if (options.role === "manager" && !isolated && rawPath && isManagerRootRepoWritePath(rawPath, cwd, options.repoRoot)) {
			return { block: true, reason: MANAGER_ROOT_WRITE_BLOCK_REASON };
		}
		if (rawPath && options.writeScope && options.writeScope.length > 0) {
			const violated = findWriteScopeViolationPath(rawPath, cwd, options.writeScope, options.repoRoot, options.ownWorktreesDir);
			if (violated) {
				return { block: true, reason: formatWriteScopeBlockReason(violated, options.writeScope) };
			}
		}
		return undefined;
	}
	if (record.toolName !== "bash" && record.toolName !== "powershell") return undefined;
	const command = typeof args?.command === "string" ? args.command : undefined;
	if (!command?.trim()) return undefined;
	if (options.deliveredFrozen && !isReadOnlyCommand(command, cwd)) {
		return { block: true, reason: frozenReason };
	}
	// Parse `command` once into a reusable `ShellProgram` IR and evaluate every active static policy over it
	// (short-circuiting on the first violation without re-lexing or re-tokenizing up to 5 times).
	const program = parseShellProgram(command);
	if (options.role === "manager" && visitShellProgram(program, { onProgram: (p) => isPureSleepCommand(command, 0, p) })) {
		return { block: true, reason: WORKTREE_PURE_SLEEP_BLOCK_REASON };
	}
	if (
		options.isolated !== false &&
		visitShellProgram(program, { onProgram: (p) => containsWorktreeNodeModulesSymlinkCommand(command, 0, p) })
	) {
		return { block: true, reason: WORKTREE_NODE_MODULES_SYMLINK_BLOCK_REASON };
	}
	if (
		!isolated &&
		visitShellProgram(program, { onProgram: (p) => containsRawGitWorktreeMutateCommand(command, cwd, options.repoRoot, 0, p) })
	) {
		return { block: true, reason: WORKTREE_RAW_GIT_WORKTREE_BLOCK_REASON };
	}
	const targetsWorktree = isolated || (options.isolated !== false && STEWARD_WORKTREE_PATH.test(command));
	if (!targetsWorktree) return undefined;
	if (isolated) {
		if (options.kernelWorktreeSandbox) {
			if (
				visitShellProgram(program, {
					onProgram: (p) => containsSharedGitCommonDirMutateCommand(command, cwd, options.repoRoot, 0, p),
				})
			) {
				return { block: true, reason: WORKTREE_SHARED_GIT_COMMONDIR_BLOCK_REASON };
			}
			if (
				visitShellProgram(program, {
					onProgram: (p) => containsIsolatedGitCommitCommand(command, cwd, options.repoRoot, 0, p),
				})
			) {
				return { block: true, reason: WORKTREE_SANDBOX_GIT_COMMIT_BLOCK_REASON };
			}
		} else if (
			visitShellProgram(program, {
				onProgram: (p) => containsCrossWorktreeWriteCommand(command, cwd, options.repoRoot, 0, options.ownWorktreesDir, p),
			})
		) {
			return { block: true, reason: WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON };
		}
	}
	if (visitShellProgram(program, { onProgram: (p) => containsGitStashCommand(command, 0, cwd, p) })) {
		return { block: true, reason: WORKTREE_STASH_BLOCK_REASON };
	}
	if (visitShellProgram(program, { onProgram: (p) => containsWorktreeDepInstallCommand(command, 0, cwd, p) })) {
		return { block: true, reason: WORKTREE_DEP_INSTALL_BLOCK_REASON };
	}
	return undefined;
}

/**
 * Full judgment + rewriting of `bash`/`powershell` commands in read-only analysis tasks (the read-only branch of `createWorktreeGuardExtension`).
 *
 * Order is the crux of this section: **first** sandbox-rewrite or statically whitelist-check the original command, **then** prepend the pnpm environment prefix.
 * Reversed, the degraded path (no bwrap) would treat the injected `export pnpm_config_verify_deps_before_run=false` as a
 * non-whitelisted command and block all read-only research. bwrap passes env vars through by default, and a leading `export` crosses `--` into the shell inside the sandbox.
 */
export function guardReadOnlyTaskBashCall(
	record: { toolName?: string; input?: Record<string, unknown>; args?: Record<string, unknown> },
	cwd: string,
	options: {
		isolated?: boolean;
		enableReadonlySandbox?: boolean;
		sandboxAvailable?: (dir: string) => boolean;
		repoRoot?: string;
		cacheKey?: string;
		teamName?: string;
	} = {},
): { block: true; reason: string } | undefined {
	return guardReadOnlyBashWithFallback(record, cwd, READONLY_TASK_BASH_BLOCK_REASON, options);
}

/**
 * Role-level read-only `bash`/`powershell` guard for `reviewer`, `explorer`, and pre-worktree `manager` sessions.
 *
 * Uses the same order as `guardReadOnlyTaskBashCall`:
 * 1) try wrapping `bash` in the kernel `bwrap` read-only sandbox when enabled and available;
 * 2) when `bwrap` is unavailable, `enableReadonlySandbox` is false, or the tool is `powershell`, fall back to the
 *    static `isReadOnlyCommand` allowlist on the original command (blocking mutating commands instead of failing open);
 * 3) inject worktree `pnpm` / `PATH` env prefixes afterwards so `export ...` never breaks `isReadOnlyCommand`.
 */
export function guardReadOnlyRoleBashCall(
	record: { toolName?: string; input?: Record<string, unknown>; args?: Record<string, unknown> },
	cwd: string,
	options: {
		role: string;
		isolated?: boolean;
		enableReadonlySandbox?: boolean;
		sandboxAvailable?: (dir: string) => boolean;
		repoRoot?: string;
		cacheKey?: string;
		teamName?: string;
	},
): { block: true; reason: string } | undefined {
	const blockReason = options.role === "manager" ? MANAGER_ROOT_BASH_BLOCK_REASON : READONLY_ROLE_BASH_BLOCK_REASON;
	return guardReadOnlyBashWithFallback(record, cwd, blockReason, options);
}

function guardReadOnlyBashWithFallback(
	record: { toolName?: string; input?: Record<string, unknown>; args?: Record<string, unknown> },
	cwd: string,
	blockReason: string,
	options: {
		isolated?: boolean;
		enableReadonlySandbox?: boolean;
		sandboxAvailable?: (dir: string) => boolean;
		repoRoot?: string;
		cacheKey?: string;
		teamName?: string;
	} = {},
): { block: true; reason: string } | undefined {
	const args = record.input ?? record.args;
	const command = typeof args?.command === "string" ? args.command : "";
	const projectRoot = options.repoRoot ?? resolveWorktreeMainRoot(cwd) ?? findNearestGitRoot(cwd) ?? cwd;
	// Prefer the Linux bwrap kernel-level read-only sandbox when enabled and available; when bwrap is absent,
	// disabled by config, or running under powershell, fall back to the static read-only command allowlist.
	const sandboxed =
		record.toolName === "bash" &&
		rewriteReadOnlyBashToolCall(record, cwd, {
			enabled: options.enableReadonlySandbox !== false,
			...(options.sandboxAvailable ? { sandboxAvailable: options.sandboxAvailable } : {}),
			projectRoot,
			...(options.cacheKey ? { cacheKey: options.cacheKey } : {}),
			...(options.teamName ? { teamName: options.teamName } : {}),
		});
	if (!sandboxed && command.trim() && !isReadOnlyCommand(command, cwd)) {
		return { block: true, reason: blockReason };
	}
	rewriteWorktreeBashEnv(record, cwd, {
		...(options.isolated === undefined ? {} : { isolated: options.isolated }),
		repoRoot: projectRoot,
	});
	return undefined;
}
