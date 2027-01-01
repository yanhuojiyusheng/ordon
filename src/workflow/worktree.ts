/**
 * Git worktree isolation for parallel write tasks — backward-compatible facade.
 *
 * Implementations are decomposed by responsibility under `src/workflow/worktree/`:
 * - `types.ts`: shared record/probe/inspection types, error class, and constants
 * - `paths.ts`: naming, path layout, kind predicates, canonicalization, and security checks
 * - `locks.ts`: SQLite worktree lock acquisition/removal and `.claim` mutual exclusion
 * - `node-modules.ts`: shared `node_modules` symlink projection and `.bin` shim remapping
 * - `git-ops.ts`: Git probes, branch identity verification, checkpoint commits, and artifact checks
 * - `records.ts`: `worktree-index` parsing, loading, and landing provenance persistence
 * - `lifecycle.ts`: `createWorktree`, `removeWorktree`, `createSnapshotWorktree`, `realignDepartmentWorktreeToBase`
 * - `merge.ts`: `resolveMergeTarget`, `checkMergeTargetBranch`, `mergeWorktree`
 * - `sync.ts`: `syncWorktree`, `abortWorktreeSync`
 * - `inspect.ts`: `inspectSnapshotDrift`, `inspectWorktreeValidity`, `inspectWorktreeDeliveryState`
 * - `prune.ts`: stale lock/artifact cleanup and orphan temporary-branch reclamation
 */

export { WORKTREE_FILE_CATEGORIES, type WorktreeFileCategory } from "../rack/rack-protocol.js";
export {
	dirtyProjectFiles,
	fastWorktreeConflictMarker,
	git,
	MAX_WORKTREE_LANDINGS,
	pendingGitState,
	probeBranchTreeEquivalence,
	PROJECT_PATHS,
	sanitizeWorktreeLandings,
	type BilingualMessage,
	type GitOutcome,
	type WorktreeLandingRecord,
	type WorktreeLandingScope,
	type WorktreeLandingStrategy,
} from "./worktree-git-state.js";

export {
	MAIN_DIR,
	MIN_PARALLEL_WRITERS,
	ROOT_WORKTREE_GIT_LOCK_ID,
	WorktreeError,
	type BrokenSymlinkInfo,
	type DepartmentMergeStrategy,
	type MergeTargetPlan,
	type OrphanBranchPruneOptions,
	type OrphanBranchPruneResult,
	type RepoProbe,
	type SnapshotBaseState,
	type SnapshotDriftReport,
	type SnapshotMergeVerification,
	type WorktreeArtifactPruneResult,
	type WorktreeBranchProbe,
	type WorktreeChangeState,
	type WorktreeDeliveryBlocker,
	type WorktreeDeliveryInspection,
	type WorktreeDeliveryState,
	type WorktreeListResult,
	type WorktreeMergeStrategy,
	type WorktreeProbeFailure,
	type WorktreeProbeScope,
	type WorktreeRecord,
	type WorktreeSnapshotInput,
	type WorktreeSnapshotMeta,
	type WorktreeValidity,
} from "./worktree/types.js";

export {
	canonicalDir,
	departmentWorktreeId,
	isDepartmentWorktree,
	isScratchWorktree,
	isSnapshotWorktree,
	isWorktreeBranch,
	looksLikeScratchId,
	makeSnapshotWorktreeId,
	rootWorktreeGitLockFile,
	sanitizeScratchTag,
	scratchWorktreeId,
	teamBranchSegment,
	worktreeBranch,
	worktreeBranchPrefix,
	worktreeGitLockFile,
	worktreeLockFile,
	worktreePath,
} from "./worktree/paths.js";

export { acquireWorktreeLock, removeHeldLockFile } from "./worktree/locks.js";

export {
	findBrokenNodeModulesSymlinks,
	projectWorktreeNodeModules,
	rewriteCopiedBinShim,
} from "./worktree/node-modules.js";

export {
	checkpointWorktreeCommit,
	commitWorktreeChanges,
	currentBranch,
	findUnresolvedMergeConflicts,
	hasActiveGitMergeConflict,
	hasChanges,
	headCommitOf,
	headTreeOf,
	ignoredArtifacts,
	inspectWorkingTreeDirtiness,
	isDirty,
	isCommitAncestorOf,
	needsIsolation,
	probeRepo,
	probeWorktreeBranch,
	repoRoot,
	reviewBaseOf,
	shouldIsolateTask,
	shouldKeepWorktree,
	worktreeChangeState,
	type CommitWorktreeChangesResult,
} from "./worktree/git-ops.js";

export {
	listIndexedWorktrees,
	loadWorktreeById,
	loadWorktrees,
	loadWorktreesDetailed,
	readWorktreeIndexRaw,
	recordWorktreeLandings,
	restoreWorktreeIndexRaw,
	retargetWorktreeRecord,
	type RetargetWorktreePatch,
} from "./worktree/records.js";

export {
	createCommitSnapshotWorktree,
	createSnapshotWorktree,
	createWorktree,
	realignDepartmentWorktreeToBase,
	removeWorktree,
} from "./worktree/lifecycle.js";

export {
	checkMergeTargetBranch,
	exportWorktreeToBranch,
	mergeWorktree,
	resolveMergeTarget,
	validateExportBranchName,
} from "./worktree/merge.js";

export { abortWorktreeSync, syncWorktree } from "./worktree/sync.js";

export {
	inspectSnapshotDrift,
	inspectWorktreeDeliveryState,
	inspectWorktreeValidity,
} from "./worktree/inspect.js";

export {
	pruneMergedOrphanBranches,
	pruneOrphanOrdonBranches,
	pruneStaleWorktreeArtifacts,
	pruneStaleWorktreeArtifactsDetailed,
	pruneStaleWorktreeLocks,
	pruneTeamOrphanBranches,
} from "./worktree/prune.js";

export {
	classifyWorktreeFile,
	collectWorktreeChangeInventory,
	DELIVER_INLINE_DIFF_MAX_BYTES,
	diffWorkingTreeSnapshot,
	formatDeliverWorktreeDiff,
	formatDeliverWorktreeDiffDetailed,
	summarizeDeliverWorktreeDiff,
	inspectStepChangedFilesForWriteScope,
	listChangedFiles,
	listStepChangedFilesForWriteScope,
	mergeStat,
	normalizeWorktreeShowFiles,
	normalizeWorktreeShowInclude,
	renderWorktreeReview,
	snapshotWorkingTree,
	WORKTREE_SHOW_DEFAULT_LIMIT,
	WORKTREE_SHOW_EXPLICIT_FILE_LINE_CHARS,
	WORKTREE_SHOW_MAX_CHARS,
	WORKTREE_SHOW_MAX_LIMIT,
	WORKTREE_SHOW_MAX_LINE_CHARS,
	worktreeName,
	type DeliverWorktreeDiffResult,
	type DeliverWorktreeDiffStat,
	type WorktreeChangedFileEntry,
	type WorktreeChangeInventory,
	type WorktreeShowOptions,
	type WorkingTreeSnapshot,
} from "./worktree-show.js";
