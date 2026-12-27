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
	WORKTREE_SHARED_GIT_COMMONDIR_BLOCK_REASON,
	WORKTREE_SANDBOX_GIT_COMMIT_BLOCK_REASON,
	WORKTREE_DELIVERED_FROZEN_BLOCK_REASON,
	formatDeliveredFrozenBlockReason,
	WORKTREE_RAW_GIT_WORKTREE_BLOCK_REASON,
	WORKTREE_PURE_SLEEP_BLOCK_REASON,
	formatWriteScopeBlockReason,
} from "./reasons.ts";

export {
	resolveWorktreeMainRoot,
	worktreeTaskIdFromCwd,
	isIsolatedWorktreeDir,
	isWorktreeNodeModulesWritePath,
	isWorktreeOutOfBoundsWritePath,
	managerNeedsReadOnlyBash,
	isManagerRootRepoWritePath,
	isReadOnlyTaskAllowedWritePath,
	remapRelativeStewardTmpPath,
	findWriteScopeViolationPath,
	resolveWorktreeBinDir,
	resolveWorktreeBinDirs,
	rewriteWorktreeBashEnv,
} from "./path-policy.ts";

export {
	containsGitStashCommand,
	containsWorktreeDepInstallCommand,
	containsWorktreeNodeModulesSymlinkCommand,
	isPureSleepCommand,
	containsRawGitWorktreeMutateCommand,
	containsSharedGitCommonDirMutateCommand,
	containsIsolatedGitCommitCommand,
} from "./git-mutate-guard.ts";

export {
	containsCrossWorktreeWriteCommand,
} from "./cross-worktree-guard.ts";

export {
	checkWorktreeToolCall,
	guardReadOnlyTaskBashCall,
	guardReadOnlyRoleBashCall,
} from "./tool-guard.ts";

export {
	applyNonInteractiveShellGuard,
	authorizeExecutionToolCall,
	authorizeShellCommand,
	deriveExecutionPolicy,
	type ExecutionActor,
	type ExecutionMode,
	type ExecutionPolicy,
	type ExecutionPolicyInput,
	type ExecutionTaskSnapshot,
	type ShellCommandAuthResult,
	type ToolCallAuthResult,
} from "./exec-policy.ts";
