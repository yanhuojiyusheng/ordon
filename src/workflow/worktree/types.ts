import { STATE_PATHS } from "../../project/state-paths.js";
import type { WorktreeLandingRecord } from "../worktree-git-state.js";

/**
 * Full matching rule for state directories: keep `literal` at the top level (semantics unchanged) and add one **file-level** glob
 * covering same-named directories at any depth (e.g. `pkg/.pi/steward/`, `pkg/a/.steward/` under a sub-directory cwd).
 *
 * The rule must be **file-level** (the glob ends with a `**` filename segment); a directory-level pattern does not
 * catch tracked files and `git status` still leaks `M pkg/a/.pi/steward/team.json` (measured).
 */
// For positive matching: the historical guard "does the branch contain Steward state commits" also checks nested paths (mergeWorktree).
export const STATE_PATHSPECS = [
	...STATE_PATHS.map((path) => `:(top,literal)${path}`),
	...STATE_PATHS.map((path) => `:(top,glob)**/${path}/**`),
];

/** Everything under a dependency directory exists in every worktree; listing it in a receipt only drowns the real deliverables. */
export const DEPENDENCY_PATHSPECS = [":(top,exclude,literal)node_modules", ":(top,exclude,glob)**/node_modules/**"];

/** At most this many ignored deliverables are named in a receipt; the rest are reported as a count only. */
export const IGNORED_DELIVERY_LIMIT = 10;

/** How many writers make isolation worthwhile: two or more changing at once, otherwise a single worker never steps on itself. */
export const MIN_PARALLEL_WRITERS = 2;

/** Working directory of write tasks before isolation: the main directory. */
export const MAIN_DIR = "";

/**
 * Fixed lock id for the repository root's git write mutex: merges into the root main directory have no managed worktree
 * to key the lock by, so every front-end/process uses this same key and they serialize on one file.
 */
export const ROOT_WORKTREE_GIT_LOCK_ID = "__root__";

export interface WorktreeSnapshotInput {
	id: string;
	/** Clean input: the input worktree HEAD commit OID; dirty input: the virtual (temporary-index) snapshot commit OID used only for merge simulation. */
	commit: string;
	/** Dirty inputs only: real HEAD commit OID of the input worktree when the snapshot was captured. */
	head?: string;
	/**
	 * Dirty inputs only: tree OID actually captured from HEAD plus uncommitted PROJECT_PATHS content (the temporary-index
	 * `git add -A` tree). The virtual commit above lives on no ref and never matches live HEAD, so drift inspection
	 * compares this tree OID and `head` instead. Clean inputs omit both and keep commit-OID comparison; legacy records
	 * without `treeOid` keep the old (fail-closed) rules.
	 */
	treeOid?: string;
}

export interface WorktreeSnapshotMeta {
	treeSha: string;
	mode: "squash" | "no-ff" | "linear";
	inputs: WorktreeSnapshotInput[];
	subjectId?: string;
	subjectCommit?: string;
}

/**
 * Compare-And-Swap verification contract binding a real merge (`linear` or `squash`/`no-ff`)
 * to a previously materialized integration snapshot (`snap-*`), guaranteeing that the target
 * baseline, source commits, and final committed Git tree match the verified snapshot bit-for-bit.
 */
export interface SnapshotMergeVerification {
	snapshotId: string;
	expectedBaseCommit: string;
	expectedFinalTreeSha: string;
	expectedSourceCommit?: string;
	expectedUnitShas?: ReadonlyArray<{ unitId: string; sha: string }>;
}

export interface WorktreeRecord {
	taskId: string;
	/** Git repository root (every git command runs here). */
	root: string;
	/** Steward state anchor root (equal to root in a single repo; equal to cwd when started in a monorepo sub-directory, used to align locks and state directories). */
	stateRoot?: string;
	/** The isolated checkout. */
	path: string;
	/** Temporary branch name during isolation (empty string for detached integration snapshots). */
	branch: string;
	/** The main branch at creation; empty when an old checkout has no record. */
	base: string;
	/** The commit at creation; previews are unaffected by later commits on the main branch. */
	baseCommit?: string;
	createdAt: number;
	/** Member name executing this isolated task (for ownership and permission checks). */
	owner?: string;
	/** Generation of the owning member when the worktree was created (used for per-member folder addressing). */
	ownerGeneration?: number;
	/** Department name (empty string means directly under boss; undefined when old records lack it). */
	department?: string;
	/** Assigner (`boss` or a member name). */
	assigner?: string;
	/** Worktree type: `"department"` for a department main-branch worktree, `"scratch"` for a member's disposable experimental worktree, `"snapshot"` for a disposable combined integration verification checkout, `"task"` (or missing) for a task isolation worktree. */
	kind?: "task" | "department" | "scratch" | "snapshot";
	/** Parent task id that a `"scratch"` experimental worktree was created for (used for cap enforcement and automatic cleanup without blocking parent merges). */
	ownerTaskId?: string;
	/** Nested integration target directory (e.g. a parent department worktree path); missing means merge into the root repository `root` directly. */
	parentPath?: string;
	/** Nested parent worktree identifier (e.g. `dept-*` id of a parent department main branch). */
	parentTaskId?: string;
	/** Provenance metadata for `"snapshot"` combined integration checkouts (`worktree({ action: "snapshot" })`). */
	snapshotMeta?: WorktreeSnapshotMeta;
	/** Deterministic landing receipts written when commits from this worktree land on its target branch while the worktree stays open. */
	landings?: WorktreeLandingRecord[];
}

export interface WorktreeValidity {
	/** `true` = still has unmerged/uncommitted changes/ignored deliverables (or state cannot be confirmed) and must be kept; `false` = empty or already merged or directory gone, safe to clean. */
	valid: boolean;
	reason: string;
	exists: boolean;
	dirty: boolean;
	aheadCommits: number;
	/**
	 * `true` = the baseline cannot be determined (no baseline record, or the directory is gone but the baseline is unknown); "cannot confirm" rather than "really has unmerged content".
	 *
	 * Callers choosing wording from it **must read this structured field**, never match the natural language in `reason`:
	 * wording may be localized/rewritten at any time, and string matching would silently break the criterion.
	 */
	unknownBaseline?: boolean;
	/** This reason's pre-migration Chinese original (`reason` is now English; only the command path may read it, the model side takes `reason`). */
	reasonZh?: string;
}

/**
 * Error thrown to callers: `message` is English, `messageZh` keeps the pre-migration Chinese original.
 *
 * The model side serializes only `message`; the `/steward` command path and manual triage can read `messageZh` to recover the Chinese wording.
 */
export class WorktreeError extends Error {
	readonly messageZh: string;
	constructor(en: string, zh: string) {
		super(en);
		this.name = "WorktreeError";
		this.messageZh = zh;
	}
}

/**
 * Classify the repository state without conflating "not a git repo" with "git could not answer".
 *
 * `repoRoot` returns undefined for both, and prune used to fall back to "non-git" semantics (deleting every artifact directory).
 * When a `.git` marker exists but the probe failed, the state is `unknown`: keep everything and report, never delete.
 */
export type RepoProbe =
	| { state: "repo"; root: string }
	| { state: "not-git" }
	| { state: "unknown"; detail: string };

/** Current branch name; undefined on detached HEAD or outside a repo (no baseline means no merge back). */
export type WorktreeBranchProbe =
	/** `commit` is the resolved HEAD commit: probing it here saves `createWorktree` a second `rev-parse` hop. */
	| { state: "branch"; branch: string; commit: string }
	| { state: "detached" }
	/** The branch ref does not exist yet (an empty/unborn repository): there is no commit to cut a baseline from. */
	| { state: "unborn"; branch: string; detail: string; detailZh: string }
	| { state: "unknown"; detail: string; detailZh: string };

/** Tri-state result of probing whether an isolated checkout has commits or working-tree changes. */
export type WorktreeChangeState = "dirty" | "clean" | "unknown";

export type WorktreeMergeStrategy = "squash" | "no-ff";
export type DepartmentMergeStrategy = WorktreeMergeStrategy | "linear";

export interface MergeTargetPlan {
	/** Merge target directory after normalization (real path) */
	targetDir: string;
	/** Whether the target is not the same source as the registered root (nested department main branch) */
	isNested: boolean;
	/** The strategy actually in effect after policy constraints */
	strategy: WorktreeMergeStrategy;
}

/** A Git probe that failed to answer (not a confirmed non-git state or absent branch); callers must surface it as a failed cleanup step, never as success. */
export type WorktreeProbeScope = "repository" | "worktree-index" | "worktree-artifacts";

export interface WorktreeProbeFailure {
	scope: WorktreeProbeScope;
	/** The affected index stem for `worktree-index` failures, or a stable probe label (worktree-list/temporary-branch-list/checked-out-branches). */
	subject?: string;
	detail: string;
	detailZh?: string;
}

export interface WorktreeArtifactPruneResult {
	removed: number;
	probeFailures: WorktreeProbeFailure[];
}

export interface WorktreeListResult {
	records: WorktreeRecord[];
	probeFailures: WorktreeProbeFailure[];
}

export interface BrokenSymlinkInfo {
	path: string;
	target: string;
}

export type SnapshotBaseState = "same" | "ahead" | "behind" | "diverged" | "unknown";

export interface SnapshotDriftReport {
	exact: boolean;
	baseMatches: boolean;
	baseState: SnapshotBaseState;
	baseAheadCommits: number;
	baseBehindCommits: number;
	currentBaseCommit?: string;
	driftedInputs: string[];
	unknownProbes: string[];
	summary: string;
}

export type WorktreeDeliveryState = "landed" | "equivalent" | "partial" | "unmerged" | "unknown";

export type WorktreeDeliveryBlocker =
	| "identity_mismatch"
	| "pending_git"
	| "dirty"
	| "ignored_artifacts"
	| "probe_failed"
	| "missing_baseline";

export interface WorktreeDeliveryInspection {
	state: WorktreeDeliveryState;
	/** Whether explicit `worktree drop <id>` without `force: true` is safe to proceed. */
	safeToDrop: boolean;
	/** Whether default bulk `worktree prune` (without `includeSquashed: true`) may clean this worktree. */
	safeToPrune: boolean;
	/** Whether `worktree prune --include-squashed` may clean this worktree. */
	safeToPruneSquashed: boolean;
	exists: boolean;
	dirty: boolean;
	aheadCommits: number;
	baseAheadCommits?: number;
	blocker?: WorktreeDeliveryBlocker;
	unknownBaseline?: boolean;
	validLandings: WorktreeLandingRecord[];
	unmergedUnitCount?: number;
	badge: string;
	badgeZh: string;
	reason: string;
	reasonZh: string;
}

export interface OrphanBranchPruneOptions {
	/** Also reclaim orphan branches of named teams whose team directory no longer exists (default true). */
	includeDeletedTeams?: boolean;
	/** Scan all steward team branch prefixes (`steward/*` and `steward-team/*`), default false. */
	allTeams?: boolean;
	/** Also identify and clean orphan branches whose non-empty net changes are proven by `git cherry` to be squashed into HEAD (default false, strictly conservative). */
	includeSquashed?: boolean;
	/** Preview the classification only, delete no branch (default false). */
	dryRun?: boolean;
	/** Force-delete all inactive orphan branches (only for `/steward team clear --force` / `team delete --force`). */
	force?: boolean;
}

export interface OrphanBranchPruneResult {
	/** List probes that could not answer; the branch cleanup must be treated as unverified, not as "no branches". */
	probeFailures: WorktreeProbeFailure[];
	/** Orphan branches deleted (or planned under dryRun) whose ancestors were already merged. */
	prunedMerged: string[];
	/** Orphan branches deleted (or planned under dryRun) whose net changes were squashed in. */
	prunedSquashed: string[];
	/** Unmerged orphan branches force-deleted only when force=true. */
	prunedForced: string[];
	/** Orphan branches kept (marked whether net changes were detected as squashed into HEAD). */
	kept: Array<{ branch: string; squashed: boolean }>;
}
