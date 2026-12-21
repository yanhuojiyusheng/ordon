/**
 * Public entrypoint for worktree isolation, path policy, and shell command guards.
 *
 * Modularized under `src/rack/guard/` (`reasons.ts`, `path-policy.ts`, `shell-scan.ts`,
 * `script-parse.ts`, `git-mutate-guard.ts`, `cross-worktree-guard.ts`, `index.ts`).
 * All relative value imports keep `.ts` suffixes so Node `--experimental-strip-types`
 * can load `src/rack/rack.ts` directly.
 */
export {
	WORKTREE_STASH_BLOCK_REASON,
	WORKTREE_DEP_INSTALL_BLOCK_REASON,
	WORKTREE_NODE_MODULES_SYMLINK_BLOCK_REASON,
	WORKTREE_NODE_MODULES_WRITE_BLOCK_REASON,
	WORKTREE_OUTSIDE_WRITE_BLOCK_REASON,
	MANAGER_ROOT_WRITE_BLOCK_REASON,
	READONLY_TASK_WRITE_BLOCK_REASON,
	READONLY_TASK_BASH_BLOCK_REASON,
	READONLY_ROLE_BASH_BLOCK_REASON,
	MANAGER_ROOT_BASH_BLOCK_REASON,
	WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON,
	WORKTREE_DELIVERED_FROZEN_BLOCK_REASON,
	formatDeliveredFrozenBlockReason,
	WORKTREE_RAW_GIT_WORKTREE_BLOCK_REASON,
	WORKTREE_PURE_SLEEP_BLOCK_REASON,
	formatWriteScopeBlockReason,
	resolveWorktreeMainRoot,
	worktreeTaskIdFromCwd,
	isIsolatedWorktreeDir,
	isWorktreeNodeModulesWritePath,
	isWorktreeOutOfBoundsWritePath,
	managerNeedsReadOnlyBash,
	isManagerRootRepoWritePath,
	isReadOnlyTaskAllowedWritePath,
	findWriteScopeViolationPath,
	resolveWorktreeBinDir,
	rewriteWorktreeBashEnv,
	containsGitStashCommand,
	containsWorktreeDepInstallCommand,
	containsWorktreeNodeModulesSymlinkCommand,
	isPureSleepCommand,
	containsRawGitWorktreeMutateCommand,
	containsCrossWorktreeWriteCommand,
	checkWorktreeToolCall,
	guardReadOnlyTaskBashCall,
	guardReadOnlyRoleBashCall,
} from "./guard/index.ts";
