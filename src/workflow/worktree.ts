import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	DEFAULT_TEAM,
	listTeamNames,
	memberDir,
	memberPathInside,
	normalizeTeamName,
	STEWARD_LOCK_DIR,
	stewardPaths,
	stewardRoot,
	teamStateDirs,
} from "../project/paths.js";
import { acquireProjectLock, ProjectBusyError, WORKTREE_LOCK_REGISTRY_FILE, withStateLock, withWorktreeLockRegistry } from "../project/lock.js";
import { WORKTREE_FILE_CATEGORIES, type WorktreeFileCategory } from "../rack/rack-protocol.js";
import { STATE_PATHS } from "../project/state-paths.js";
import { writeJsonAtomic } from "../team/team.js";
import { redactCommandSecrets } from "./report.js";
import { readRegularFileDetailedSync, readRegularFileSync } from "./safe-read-file.js";
import {
	dirtyProjectFiles,
	fastWorktreeConflictMarker,
	git,
	MAX_WORKTREE_LANDINGS,
	pendingGitState,
	pendingReason,
	pendingReasonPair,
	pendingState,
	probeBranchTreeEquivalence,
	PROJECT_PATHS,
	sanitizeWorktreeLandings,
	splitNul,
	type BilingualMessage,
	type GitOutcome,
	type WorktreeLandingRecord,
	type WorktreeLandingScope,
	type WorktreeLandingStrategy,
} from "./worktree-git-state.js";

export {
	dirtyProjectFiles,
	fastWorktreeConflictMarker,
	git,
	MAX_WORKTREE_LANDINGS,
	pendingGitState,
	probeBranchTreeEquivalence,
	PROJECT_PATHS,
	sanitizeWorktreeLandings,
	WORKTREE_FILE_CATEGORIES,
	type BilingualMessage,
	type GitOutcome,
	type WorktreeFileCategory,
	type WorktreeLandingRecord,
	type WorktreeLandingScope,
	type WorktreeLandingStrategy,
};
/**
 * Full matching rule for state directories: keep `literal` at the top level (semantics unchanged) and add one **file-level** glob
 * covering same-named directories at any depth (e.g. `pkg/.pi/steward/`, `pkg/a/.steward/` under a sub-directory cwd).
 *
 * The rule must be **file-level** (the glob ends with a `**` filename segment); a directory-level pattern does not
 * catch tracked files and `git status` still leaks `M pkg/a/.pi/steward/team.json` (measured).
 */
// For positive matching: the historical guard "does the branch contain Steward state commits" also checks nested paths (mergeWorktree).
const STATE_PATHSPECS = [...STATE_PATHS.map((path) => `:(top,literal)${path}`), ...STATE_PATHS.map((path) => `:(top,glob)**/${path}/**`)];
/** Everything under a dependency directory exists in every worktree; listing it in a receipt only drowns the real deliverables. */
const DEPENDENCY_PATHSPECS = [":(top,exclude,literal)node_modules", ":(top,exclude,glob)**/node_modules/**"];
/** At most this many ignored deliverables are named in a receipt; the rest are reported as a count only. */
const IGNORED_DELIVERY_LIMIT = 10;

/**
 * Git worktree isolation for parallel write tasks.
 *
 * Why it exists: several members running in **the same working directory** at once (the second consequence of "read-only is a convention, not a sandbox" in `src/rack/AGENTS.md`)
 * have two write tasks stepping on each other's half-finished diff; boss collects a pile of reports and cannot tell which line came from whom. Each write task gets its own
 * checkout, commits on its own, and the branches are merged back in order.
 *
 * Three hard constraints (part of the acceptance criteria):
 * 1. **Never overwrite silently**: do not touch the main directory when it has uncommitted changes and never auto-stash — a manual create (`allowDirty` default)
 *    is rejected outright with a clear reason; parallel assignment passes `allowDirty: true`, each worktree is cut from HEAD,
 *    and the main directory's uncommitted changes stay where they are;
 * 2. **Keep the scene on conflict**: a failed merge is not aborted; the worktree and the small branch stay for boss to handle;
 * 3. **Single writer**: non-git repos or a single worker skip isolation and keep using the main directory (isolation costs something:
 *    an extra checkout, and members cannot see the main directory's new commits — do not enable it everywhere just to save trouble).
 */

export interface WorktreeSnapshotInput {
	id: string;
	commit: string;
}

export interface WorktreeSnapshotMeta {
	treeSha: string;
	mode: "squash" | "no-ff" | "linear";
	inputs: WorktreeSnapshotInput[];
	subjectId?: string;
	subjectCommit?: string;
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
 * Whether the path itself exists (without following symlinks).
 *
 * `existsSync` follows links: a broken link deliverable (`release-link -> missing`) is listed by git,
 * yet `existsSync` returns false, so "no deliverables" is concluded and the worktree is cleaned away.
 * `lstat` inspects the directory entry itself: a broken link still counts as existing and is left to the user.
 */
function listedPathMayExist(path: string): boolean {
	try {
		return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
	} catch {
		// Git listed this path; on permission or I/O errors its disappearance cannot be confirmed.
		return true;
	}
}

/**
 * Distinguish "the ref is definitely absent" from "the query itself failed".
 *
 * `git show-ref --verify --quiet` exits 1 only when the ref is absent; any other failure (git missing, dubious ownership,
 * a broken repository, an injected shim) means the ref may still exist. Treating the latter as absent deletes live branches
 * and indexes, so every cleanup decision must use this probe instead of `git(...).ok`.
 */
type RefProbe = "present" | "absent" | "unknown";

function probeRef(root: string, ref: string): RefProbe {
	const res = git(root, ["show-ref", "--verify", "--quiet", ref]);
	if (res.ok) return "present";
	return res.status === 1 ? "absent" : "unknown";
}

/** Does an ancestor directory carry a `.git` entry (directory or linked-worktree file)? */
function hasGitMarker(dir: string): boolean {
	let current = resolve(dir);
	while (true) {
		if (existsSync(join(current, ".git"))) return true;
		const parent = dirname(current);
		if (parent === current) return false;
		current = parent;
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

export function probeRepo(dir: string): RepoProbe {
	const res = git(dir, ["rev-parse", "--show-toplevel"]);
	if (res.ok) return { state: "repo", root: res.stdout || resolve(dir) };
	// Only Git's own "this is not a repository" answer (without a `.git` marker above) confirms non-git semantics.
	// A missing git binary, a permission problem or any other failure is unknown: keep every artifact instead of deleting it.
	if (!hasGitMarker(dir) && /not a git repository/i.test(res.stderr)) return { state: "not-git" };
	return { state: "unknown", detail: res.stderr || res.errorCode || "git rev-parse failed" };
}

/** Is this directory the worktree root of a git repo (works from a sub-directory too, returning `--show-toplevel`). */
export function repoRoot(dir: string): string | undefined {
	const result = git(dir, ["rev-parse", "--show-toplevel"]);
	return result.ok ? result.stdout || undefined : undefined;
}

/** Current branch name; undefined on detached HEAD or outside a repo (no baseline means no merge back). */
export type WorktreeBranchProbe =
	/** `commit` is the resolved HEAD commit: probing it here saves `createWorktree` a second `rev-parse` hop. */
	| { state: "branch"; branch: string; commit: string }
	| { state: "detached" }
	/** The branch ref does not exist yet (an empty/unborn repository): there is no commit to cut a baseline from. */
	| { state: "unborn"; branch: string; detail: string; detailZh: string }
	| { state: "unknown"; detail: string; detailZh: string };

/**
 * Four-state HEAD probe: a readable branch (with its resolved commit), a real detached HEAD, an unborn branch (HEAD names a ref that does not exist yet), or an unverifiable probe.
 *
 * `symbolic-ref` exits 1 without stderr only for a detached HEAD; missing Git, permission failures and nested-repository errors must not be
 * collapsed into the detached case, because callers treat detached as a legitimate no-branch answer and unknown as a hard refusal.
 * Unborn is distinct from unknown: it is a confirmed "no commit yet", not a failed query, so callers can explain it and single writers can still use the main directory.
 */
export function probeWorktreeBranch(dir: string): WorktreeBranchProbe {
	const result = git(dir, ["symbolic-ref", "--quiet", "HEAD"]);
	if (result.ok) {
		const ref = result.stdout.trim();
		if (ref.startsWith("refs/heads/") && ref.length > "refs/heads/".length) {
			const branch = ref.slice("refs/heads/".length);
			// Resolve the commit in the same probe: callers need both a branch name and a usable baseline object, and a second `rev-parse` in
			// createWorktree would only repeat this hop. A missing ref (unborn) or an unresolvable one (corrupt) has no commit to isolate from.
			const resolved = git(dir, ["rev-parse", "--verify", "--quiet", ref]);
			if (resolved.ok) return { state: "branch", branch, commit: resolved.stdout.trim() };
			const refState = probeRef(dir, ref);
			if (refState === "absent") {
				return {
					state: "unborn",
					branch,
					detail: `HEAD names ${ref} but that branch does not exist (unborn branch); commit first before isolating`,
					detailZh: `HEAD 指向 ${ref}，但该分支不存在（unborn 分支）；请先提交，再创建隔离工作树`,
				};
			}
			return {
				state: "unknown",
				detail: `cannot resolve the commit of ${ref}${refState === "unknown" ? " (git show-ref also failed)" : " (the ref exists but its object is missing)"}`,
				detailZh: `无法解析 ${ref} 的提交${refState === "unknown" ? "（git show-ref 也失败）" : "（分支存在但对象缺失）"}`,
			};
		}
		return {
			state: "unknown",
			detail: `cannot verify HEAD of ${dir}: git symbolic-ref returned an unexpected reference (${ref || "empty"})`,
			detailZh: `无法确认 ${dir} 的 HEAD：git symbolic-ref 返回了非预期引用（${ref || "空"}）`,
		};
	}
	if (result.status === 1 && !result.stderr) return { state: "detached" };
	return {
		state: "unknown",
		detail: `cannot verify HEAD of ${dir} (${result.stderr || "git symbolic-ref failed"})`,
		detailZh: `无法确认 ${dir} 的 HEAD（${result.stderr || "git symbolic-ref 失败"}）`,
	};
}

export function currentBranch(dir: string): string | undefined {
	const probe = probeWorktreeBranch(dir);
	return probe.state === "branch" ? probe.branch : undefined;
}

/**
 * Whether the main directory has uncommitted changes.
 *
 * Only tracked-file changes (`--untracked-files=no`): untracked files such as a new `.pi/` created in the main directory during isolation
 * must not count as conflicts (they are in `.gitignore` and do not take part in merges).
 */
export function isDirty(dir: string): boolean {
	const result = git(dir, ["status", "--porcelain", "--untracked-files=no"]);
	if (!result.ok) return false;
	return result.stdout.trim().length > 0;
}

/**
 * Whether `dir`'s git working tree is currently mid-merge/rebase/cherry-pick/revert or holds unmerged index entries.
 * Used to exempt Boss's root merge-conflict resolution from the active-worktree edit guard.
 */
export function hasActiveGitMergeConflict(dir: string): boolean {
	const gitDirRes = git(dir, ["rev-parse", "--git-dir"]);
	if (!gitDirRes.ok || !gitDirRes.stdout.trim()) return false;
	const gitDir = resolve(dir, gitDirRes.stdout.trim());
	for (const marker of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"]) {
		if (existsSync(join(gitDir, marker))) return true;
	}
	const unmerged = git(dir, ["diff", "--name-only", "--diff-filter=U"]);
	return unmerged.ok && unmerged.stdout.trim().length > 0;
}

/** How many writers make isolation worthwhile: two or more changing at once, otherwise a single worker never steps on itself. */
export const MIN_PARALLEL_WRITERS = 2;

/** Working directory of write tasks before isolation: the main directory. */
export const MAIN_DIR = "";

/**
 * Decide whether parallel writes are expected and isolation must be opened.
 *
 * - Non-git repo (or detached HEAD) → no isolation, fall back to the main directory:
 *   without a baseline there is no "merge back", and forcing isolation only makes members edit files where they cannot commit.
 * - Only one writer at a time → no isolation: an extra checkout only hides what boss just committed.
 */
export function needsIsolation(input: {
	root: string;
	/** Whether another member's write task is about to start or is running. */
	hasWriter?: boolean;
}): { isolation: boolean; reason: string; reasonZh?: string; repo?: string; branch?: string } {
	const repoProbe = probeRepo(input.root);
	if (repoProbe.state === "unknown") {
		throw new WorktreeError(
			`cannot verify the Git state of ${input.root}; refusing to decide isolation without it (${repoProbe.detail})`,
			`无法确认 ${input.root} 的 Git 状态，拒绝在未确认时决定隔离（${repoProbe.detail}）`,
		);
	}
	if (repoProbe.state === "not-git") {
		return {
			isolation: false,
			reason: "not a git repository: write tasks stay in the main directory (isolation costs a checkout, and a non-git repo has no baseline to merge back)",
			reasonZh: "不是 git 仓库：写任务照旧在主目录跑（隔离有代价，非 git 仓库没有基线可合）",
		};
	}
	const repo = repoProbe.root;
	const branchProbe = probeWorktreeBranch(repo);
	if (branchProbe.state === "unknown" || branchProbe.state === "unborn") {
		// A single writer never needs an extra checkout: keep the historical fallback to the main directory even in an empty repository,
		// so a normal first task still starts. Only parallel writers need a real baseline and must be rejected with a distinguishable reason.
		if (!input.hasWriter) {
			return {
				isolation: false,
				reason: "only one write task right now: run it in the main directory instead of opening an extra checkout",
				reasonZh: "当前只有一个写任务：直接在 main 目录跑，不必多开一份 checkout",
				repo,
			};
		}
		if (branchProbe.state === "unborn") {
			throw new WorktreeError(
				`the repository has no commit yet on ${branchProbe.branch}; commit first before assigning isolated work`,
				`仓库在 ${branchProbe.branch} 上尚无可提交的基线：请先提交，再派需要隔离的活`,
			);
		}
		throw new WorktreeError(
			`cannot verify the branch of ${repo}; refusing to decide isolation without it (${branchProbe.detail})`,
			`无法确认 ${repo} 的分支状态，拒绝在未确认时决定隔离（${branchProbe.detailZh}）`,
		);
	}
	if (branchProbe.state === "detached") {
		return {
			isolation: false,
			reason: "HEAD is detached: there is no branch to merge back to, so write tasks stay in the main directory",
			reasonZh: "HEAD 处于 detached 状态：没有分支可合并回，写任务照旧在主目录跑",
			repo,
		};
	}
	const branch = branchProbe.branch;
	if (!input.hasWriter) {
		return {
			isolation: false,
			reason: "only one write task right now: run it in the main directory instead of opening an extra checkout",
			reasonZh: "当前只有一个写任务：直接在 main 目录跑，不必多开一份 checkout",
			repo,
			branch,
		};
	}
	return {
		isolation: true,
		reason: `parallel write tasks: isolated in a temporary worktree (baseline branch ${branch})`,
		reasonZh: `并行写任务：在临时 worktree 里隔离（基线分支 ${branch}）`,
		repo,
		branch,
	};
}

/** Task id in branch and directory names: keep only `[A-Za-z0-9._-]` to prevent path traversal. */
function slug(taskId: string): string {
	const cleaned = taskId.replace(/[^A-Za-z0-9._-]/g, "-");
	return cleaned.replace(/^[-.]+/, "").slice(0, 64) || "task";
}

const BRANCH_COMPONENT_CHARS_RE = /^[A-Za-z0-9._-]+$/;

/** Whether a single path component is a legal Git branch component (`git check-ref-format` rules without `/`). */
function isSafeBranchComponent(component: string): boolean {
	return (
		BRANCH_COMPONENT_CHARS_RE.test(component) &&
		!component.startsWith(".") &&
		!component.includes("..") &&
		!component.endsWith(".") &&
		!component.endsWith(".lock")
	);
}

/**
 * Encode a branch component that is illegal for Git (`..`, trailing `.`, `.lock` suffix).
 * The `u+` marker keeps the namespace disjoint from every readable team/task component (which only allows
 * `[A-Za-z0-9._-]`), so encoded names can never collide with an existing team's branch prefix, while the
 * truncated SHA-256 suffix keeps distinct illegal components collision-free instead of folding characters to `-`.
 */
function encodeBranchComponent(component: string): string {
	const hash = createHash("sha256").update(component, "utf8").digest("hex").slice(0, 12);
	return `u+${hash}`;
}

/** Keep legal branch components readable (preserving existing team/task branches); encode only Git-illegal ones. */
function branchComponent(component: string): string {
	return isSafeBranchComponent(component) ? component : encodeBranchComponent(component);
}

/** Branch path component of a named team (`steward-team/<segment>/`); legal names stay unchanged, illegal branch forms are hashed. */
export function teamBranchSegment(teamName: string): string {
	return branchComponent(normalizeTeamName(teamName));
}

const ASCII_DEPT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const CLAIM_ARTIFACT_RE = /\.claim(?:\.(?:stale|pruned)\.[^/\\]+)?$/;

/** Strictly match the `.claim` / `.claim.stale.*` / `.claim.pruned.*` placeholder files created by `createWorktree`, so real worktree directories containing `.claim` are never touched. */
function isClaimArtifactName(entry: string): boolean {
	return CLAIM_ARTIFACT_RE.test(entry);
}

/**
 * Generate a stable, collision-free, pure-ASCII and valid git branch taskId for a department main-branch worktree (also used as directory name, branch suffix and lock name).
 * Pure lowercase ASCII short department names stay readable (e.g. `dept-eng`); names with uppercase letters (to avoid collisions on case-insensitive macOS/Windows filesystems),
 * non-ASCII, special characters, the `.claim` placeholder substring or git-invalid branch forms (`..`, trailing `.`, `.lock` suffix) all go through a truncated SHA-256 hash (`dept-u-<12hex>`),
 * ruling out `slug()` folding collisions, `pruneStaleWorktreeArtifacts` mishits or `git worktree add -b` failing on an invalid branch name.
 */
export function departmentWorktreeId(department: string): string {
	const name = department.trim();
	if (!name) {
		throw new WorktreeError(
			"department name is empty; cannot build a stable id for the department main branch",
			"部门名不能为空，无法生成部门主分支标识",
		);
	}
	if (
		ASCII_DEPT_ID_RE.test(name) &&
		!name.startsWith("u-") &&
		!name.includes("..") &&
		!name.includes(".claim") &&
		!name.endsWith(".") &&
		!name.endsWith(".lock")
	) {
		return `dept-${name}`;
	}
	const hash = createHash("sha256").update(name, "utf8").digest("hex").slice(0, 12);
	return `dept-u-${hash}`;
}

/** Whether a worktree record is a department main-branch worktree. */
export function isDepartmentWorktree(record: Pick<WorktreeRecord, "kind">): boolean {
	return record.kind === "department";
}

/** Whether a worktree record is a member's disposable experimental scratch worktree. */
export function isScratchWorktree(record: Pick<WorktreeRecord, "kind">): boolean {
	return record.kind === "scratch";
}

/** Whether a worktree record is a disposable combined integration verification snapshot (`snap-*`). */
export function isSnapshotWorktree(record: Pick<WorktreeRecord, "kind">): boolean {
	return record.kind === "snapshot";
}

/** Generate a short unique snapshot worktree id (`snap-<8hex>`). */
export function makeSnapshotWorktreeId(): string {
	return `snap-${randomBytes(4).toString("hex")}`;
}

/** Whether a worktree identifier uses the experimental scratch prefix (`scratch-*`). */
export function looksLikeScratchId(taskId: string): boolean {
	return /^scratch-/i.test(taskId.trim());
}

/** Sanitize an experimental scratch tag into a short lowercase git-safe label (`[a-z0-9._-]`, max 24 chars). */
export function sanitizeScratchTag(tag: string | undefined): string {
	if (typeof tag !== "string") return "";
	const cleaned = tag
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/-{2,}/g, "-")
		.replace(/^[.-]+|[.-]+$/g, "");
	if (!cleaned || cleaned === "." || cleaned === "..") return "";
	return cleaned.length > 24 ? cleaned.slice(0, 24).replace(/[.-]+$/g, "") : cleaned;
}

/** Deterministic experimental scratch worktree identifier under a member's own `worktrees/` folder (`scratch-<taskId>-<tag>`). */
export function scratchWorktreeId(ownerTaskId: string, tag: string): string {
	const safeTag = sanitizeScratchTag(tag);
	if (!safeTag) {
		throw new WorktreeError(
			`invalid experimental worktree tag ${JSON.stringify(tag)} (use letters, digits, ".", "_" or "-")`,
			`无效的实验工作树标签 ${JSON.stringify(tag)}（仅支持字母、数字、.、_、-）`,
		);
	}
	const taskPart = slug(ownerTaskId).slice(0, 48).replace(/[.-]+$/g, "") || "task";
	return `scratch-${taskPart}-${safeTag}`;
}

/**
 * Isolated worktree directory path:
 * - Department main branch (`kind: "department"` or `dept-*` id): `<state>/departments/<deptId>/worktree`
 * - Member task or experimental scratch (`owner` specified): `<state>/members/<memberDir>/worktrees/<taskId>`
 * - Unassigned fallback (standalone/low-level callers, never allowed for `scratch`): `<state>/worktrees/<taskId>`
 */
export function worktreePath(
	root: string,
	taskId: string,
	teamName: string = DEFAULT_TEAM,
	options: { kind?: "task" | "department" | "scratch"; owner?: string; ownerGeneration?: number; ownerSessionFile?: string } = {},
): string {
	const state = stewardRoot(root, teamName);
	const taskSlug = slug(taskId);
	if (options.kind === "department" || looksLikeDepartmentId(taskId)) {
		return join(state, "departments", taskSlug, "worktree");
	}
	if (options.kind === "scratch" && !options.owner) {
		throw new WorktreeError(
			"experimental scratch worktrees require an owning member so they stay inside that member's folder",
			"实验性 scratch 工作树必须指定所属成员，以确保建在成员自己的目录下",
		);
	}
	if (options.owner) {
		const dir = memberDir(
			{ root: state, members: join(state, "members") },
			options.owner,
			options.ownerGeneration ?? 1,
			options.ownerSessionFile,
		);
		return join(dir, "worktrees", taskSlug);
	}
	return join(state, "worktrees", taskSlug);
}

/** Team prefix of isolated temporary branches (default team `steward/`, named teams `steward-team/<team>/`, Git-illegal team components encoded without collisions). */
export function worktreeBranchPrefix(teamName: string = DEFAULT_TEAM): string {
	const resolved = normalizeTeamName(teamName);
	return resolved === DEFAULT_TEAM ? "steward/" : `steward-team/${teamBranchSegment(resolved)}/`;
}

/**
 * Whether a branch belongs to this team's isolated temporary branches. The fallback scan, cleanup and orphan-branch reclaim share this single judgement so the rule cannot drift:
 * the old implementation recognized only `steward/`, so named teams' branches were recorded as empty strings and could not be deleted during cleanup, and a rebuild of the same taskId hit
 * `branch already exists`.
 *
 * Without a teamName it judges by the default team (`steward/`) and never guesses "any team": callers without team context
 * being unable to delete another team's branches is acceptable (the scene is kept); the reverse, treating every `steward-team/<any-team>/` as
 * its own temporary branch, would delete other teams' pending merges without ownership evidence.
 */
export function isWorktreeBranch(branch: string, teamName: string = DEFAULT_TEAM): boolean {
	return branch.startsWith(worktreeBranchPrefix(teamName));
}

/** Temporary branch name during isolation (the default team keeps `steward/<taskId>`, named teams use `steward-team/<team>/<taskId>` to avoid collisions; Git-illegal components are encoded). */
export function worktreeBranch(taskId: string, teamName: string = DEFAULT_TEAM): string {
	return `${worktreeBranchPrefix(teamName)}${branchComponent(slug(taskId))}`;
}

/**
 * Fixed lock id for the repository root's git write mutex: merges into the root main directory have no managed worktree
 * to key the lock by, so every front-end/process uses this same key and they serialize on one file.
 */
export const ROOT_WORKTREE_GIT_LOCK_ID = "__root__";

/** The corresponding team's worktree lock file; reclaimable by the caller once checkout and index are cleaned. */
export function worktreeLockFile(root: string, taskId: string, teamName: string = DEFAULT_TEAM): string {
	return join(stewardPaths(root, teamName).locks, `worktree-${slug(taskId)}.sqlite`);
}

/** Short-lived git write mutex for the corresponding worktree (serializes cross-process concurrent merge / sync, without conflicting with long-lived members' shared lock); the root main directory uses `ROOT_WORKTREE_GIT_LOCK_ID`. */
export function worktreeGitLockFile(root: string, taskId: string, teamName: string = DEFAULT_TEAM): string {
	return join(stewardPaths(root, teamName).locks, `worktree-git-${slug(taskId)}.sqlite`);
}

/**
 * The repository-level git write mutex for merges into the root main directory.
 *
 * It must live in the project lock directory, not a team-private one: the root main directory is shared by every team,
 * so a team-scoped path would let two teams merge the same repository at once (index.lock collisions, staging from the wrong scene).
 */
export function rootWorktreeGitLockFile(root: string): string {
	return join(root, STEWARD_LOCK_DIR, `worktree-git-${ROOT_WORKTREE_GIT_LOCK_ID}.sqlite`);
}

const LOCK_SIDECAR_SUFFIXES = ["", "-journal", "-wal", "-shm"] as const;

/**
 * Acquire a single-task `worktree-*.sqlite` lock through the fixed resident `worktree-locks.sqlite` sequencer:
 * guaranteeing that open/lock and `removeHeldLockFile`'s unlink+close exclude each other strictly, removing the POSIX double-inode race.
 */
export function acquireWorktreeLock(lockPath: string, mode: "shared" | "exclusive" = "exclusive"): () => void {
	return withWorktreeLockRegistry(lockPath, () => acquireProjectLock(lockPath, mode, 0));
}

/**
 * Under the protection of the resident `worktree-locks.sqlite` serializer, clean up an unowned `worktree-*.sqlite` (and companions) already held exclusively and close the handle:
 * any other process must obtain `worktree-locks.sqlite` before opening that path, so no new process can open the new inode before unlink + release completes.
 */
export function removeHeldLockFile(lockPath: string, release: () => void): boolean {
	const tryUnlinkAll = (): boolean => {
		for (const suffix of LOCK_SIDECAR_SUFFIXES) {
			rmSync(`${lockPath}${suffix}`, { force: true });
		}
		return !existsSync(lockPath);
	};
	const unlinkAndClose = (): boolean => {
		let unlinked = false;
		try {
			unlinked = tryUnlinkAll();
		} catch {
			unlinked = false;
		}
		try {
			release();
		} catch {
			// Ignore handle-close errors.
		}
		if (!unlinked && existsSync(lockPath)) {
			try {
				return tryUnlinkAll();
			} catch {
				return false;
			}
		}
		return unlinked;
	};
	try {
		return withWorktreeLockRegistry(lockPath, unlinkAndClose);
	} catch {
		// On registry-lock errors, release the old handle only and never delete the lock file directly, preserving the POSIX invariant.
		try {
			release();
		} catch {
			// Ignore handle-close errors.
		}
		return false;
	}
}

function hasCheckoutInState(state: string, slugName: string): boolean {
	if (existsSync(join(state, "worktrees", slugName))) return true;
	if (existsSync(join(state, "departments", slugName, "worktree"))) return true;
	const membersDir = join(state, "members");
	if (existsSync(membersDir)) {
		try {
			for (const entry of readdirSync(membersDir, { withFileTypes: true })) {
				if (!entry.isDirectory()) continue;
				if (existsSync(join(membersDir, entry.name, "worktrees", slugName))) return true;
			}
		} catch {
			// Ignore unreadable member container; conservative checks fall back to index/git probes.
		}
	}
	return false;
}

function hasCheckoutOrIndexForSlug(root: string, slugName: string, teamName: string = DEFAULT_TEAM): boolean {
	for (const state of teamStateDirs(root, teamName)) {
		if (hasCheckoutInState(state, slugName)) return true;
		if (existsSync(join(state, "worktree-index", `${slugName}.json`))) return true;
	}
	return false;
}

export function canonicalDir(dir: string): string {
	const abs = resolve(dir);
	try {
		return realpathSync(abs);
	} catch {
		return abs;
	}
}

/**
 * Whether a member-owned worktree path is only *lexically* inside `members/` (department and unassigned scenes live under `<state>/worktrees` and are exempt).
 *
 * The lexical check must come first: a `members/<dir>` symlink still spells `members/...`, so only the realpath decides whether the write lands outside.
 */
function memberOwnedWorktreePath(state: string, path: string): boolean {
	const members = resolve(state, "members");
	const candidate = resolve(path);
	const rel = relative(members, candidate);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Refuse a member-owned isolated path that escapes `members/` through an outside (or dangling) symlink.
 *
 * `git worktree add`, the directory `mkdir` and the removal fallback `rmSync(record.path, …)` all follow symlinks, so a
 * tampered `members/<dir>` or `members/<dir>/worktrees` would create or delete scenes outside the team's storage.
 */
function assertMemberWorktreeInside(state: string, path: string, what: "create" | "remove"): void {
	if (!memberOwnedWorktreePath(state, path)) return;
	if (memberPathInside({ root: state, members: join(state, "members") }, resolve(path))) return;
	throw new WorktreeError(
		`refusing to ${what} ${path}: its member directory resolves outside ${join(state, "members")} (fix the members directory or the recorded session path)`,
		`拒绝${what === "create" ? "创建" : "删除"} ${path}：其成员目录解析到 ${join(state, "members")} 之外（请修复成员目录或记录的会话路径）`,
	);
}

function isAnyStewardManagedBranch(branch: string): boolean {
	return branch.startsWith("steward/") || branch.startsWith("steward-team/");
}

function isProtectedTrunkBranch(branch: string): boolean {
	return branch === "main" || branch === "master";
}

/**
 * Verify a worktree's repository/branch identity and return the effective branch checked out at HEAD.
 *
 * A failed `repoRoot`/`symbolic-ref` probe must not be reported as "the branch does not match": that wording hides a probe failure
 * and pushes the user toward manual branch surgery. For isolated task worktrees (`kind !== "department"`), member-created local
 * replay/candidate branches (e.g. `ret/...`, `replay-...`, `candidate/...`, `b-chain`) are accepted safely while still hard-blocking
 * detached HEADs, department-worktree branch drift, protected trunk/baseline branches (`record.base`, `main`, `master`, root HEAD),
 * and any other Steward-managed temporary or department branch (`steward/*`, `steward-team/*`).
 */
function resolveWorktreeBranchIdentity(
	record: Pick<WorktreeRecord, "path" | "root" | "branch" | "base" | "kind">,
): { ok: true; branch: string; replayed: boolean } | { ok: false; reason: string; reasonZh: string } {
	const actualRepo = repoRoot(record.path);
	if (!actualRepo || canonicalDir(actualRepo) !== canonicalDir(record.path)) {
		return {
			ok: false,
			reason: `cannot verify the worktree's Git repository (the probe failed, or it is not a repository/same repository): ${record.path}`,
			reasonZh: `无法确认工作树的 Git 仓库（探测失败，或不是仓库/同一仓库）：${record.path}`,
		};
	}
	const branchProbe = probeWorktreeBranch(record.path);
	if (branchProbe.state === "detached") {
		return {
			ok: false,
			reason: `the worktree is on a detached HEAD and is not on any branch: ${record.path}${record.branch ? ` (recorded ${record.branch})` : ""}`,
			reasonZh: `工作树已脱离分支（detached HEAD），当前不在任何分支上：${record.path}${record.branch ? `（记录为 ${record.branch}）` : ""}`,
		};
	}
	if (branchProbe.state === "unknown" || branchProbe.state === "unborn") {
		return {
			ok: false,
			reason: `cannot verify the actual branch of the worktree (the Git probe failed): ${record.path}${record.branch ? ` (expected ${record.branch})` : ""} (${branchProbe.detail})`,
			reasonZh: `无法确认工作树实际分支（Git 探测失败）：${record.path}${record.branch ? `（预期 ${record.branch}）` : ""}（${branchProbe.detailZh}）`,
		};
	}
	const actualBranch = branchProbe.branch;
	if (!record.branch || actualBranch === record.branch) {
		return { ok: true, branch: actualBranch, replayed: false };
	}
	if (record.kind === "department") {
		return {
			ok: false,
			reason: `the actual branch of the worktree does not match the record: ${record.path} (expected ${record.branch}, actual ${actualBranch})`,
			reasonZh: `worktree 的实际分支与记录不符：${record.path}（预期 ${record.branch}，实际 ${actualBranch}）`,
		};
	}
	const rootBranch = currentBranch(record.root);
	if (
		actualBranch === record.base ||
		actualBranch === rootBranch ||
		isProtectedTrunkBranch(actualBranch) ||
		isAnyStewardManagedBranch(actualBranch)
	) {
		return {
			ok: false,
			reason: `the actual branch of the worktree does not match the record: ${record.path} (expected ${record.branch}, actual ${actualBranch})`,
			reasonZh: `worktree 的实际分支与记录不符：${record.path}（预期 ${record.branch}，实际 ${actualBranch}）`,
		};
	}
	return { ok: true, branch: actualBranch, replayed: true };
}

type RootSnapshot = {
	/** canonical path of the repository toplevel; undefined outside a git repo. */
	root?: string;
	/** cwd canonical path, plus the repository toplevel when it differs. */
	roots: string[];
};

/**
 * Resolve cwd and the repository root in one pass: `repoRoot` is the sub-process and must run only once per query chain.
 * No cross-call caching: cwd may be moved or recreated at any time, and remembering across calls would read a stale root.
 */
function rootSnapshot(dir: string): RootSnapshot {
	const anchor = canonicalDir(dir);
	const repo = repoRoot(anchor);
	const canonRepo = repo ? canonicalDir(repo) : undefined;
	return { root: canonRepo, roots: canonRepo && canonRepo !== anchor ? [anchor, canonRepo] : [anchor] };
}

function candidateRoots(dir: string): string[] {
	return rootSnapshot(dir).roots;
}

function candidateStateDirs(dir: string, teamName: string): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const r of candidateRoots(dir)) {
		for (const state of teamStateDirs(r, teamName)) {
			if (!seen.has(state)) {
				seen.add(state);
				out.push(state);
			}
		}
	}
	return out;
}

/**
 * Safely clean historical `worktree-*.sqlite` files with no matching worktree/index/in-flight task and no lock;
 * `state.sqlite`, `task-history.sqlite`, `session-*.sqlite` and the resident `worktree-locks.sqlite` registry are never touched.
 */
export function pruneStaleWorktreeLocks(
	dir: string,
	options: { activeTaskIds?: ReadonlySet<string>; teamName?: string } = {},
): string[] {
	const teamName = options.teamName ?? DEFAULT_TEAM;
	const roots = candidateRoots(dir);
	const states = candidateStateDirs(dir, teamName);

	const liveSlugs = new Set<string>();
	for (const rec of loadWorktrees(dir, teamName)) liveSlugs.add(slug(rec.taskId));
	if (options.activeTaskIds) {
		for (const taskId of options.activeTaskIds) liveSlugs.add(slug(taskId));
	}
	for (const state of states) {
		for (const sub of ["worktrees", "worktree-index"]) {
			const subDir = join(state, sub);
			if (!existsSync(subDir)) continue;
			for (const entry of readdirSync(subDir)) {
				const stem = sub === "worktree-index" && entry.endsWith(".json") ? entry.slice(0, -5) : entry;
				if (stem) liveSlugs.add(stem);
			}
		}
		const membersDir = join(state, "members");
		if (existsSync(membersDir)) {
			for (const memberEntry of readdirSync(membersDir, { withFileTypes: true })) {
				if (!memberEntry.isDirectory()) continue;
				const wtDir = join(membersDir, memberEntry.name, "worktrees");
				if (!existsSync(wtDir)) continue;
				for (const entry of readdirSync(wtDir)) {
					if (entry) liveSlugs.add(entry);
				}
			}
		}
		const deptsDir = join(state, "departments");
		if (existsSync(deptsDir)) {
			for (const deptEntry of readdirSync(deptsDir, { withFileTypes: true })) {
				if (!deptEntry.isDirectory()) continue;
				if (existsSync(join(deptsDir, deptEntry.name, "worktree"))) liveSlugs.add(deptEntry.name);
			}
		}
	}

	const removed: string[] = [];
	const seenLockDirs = new Set<string>();
	for (const r of roots) {
		const locksDir = stewardPaths(r, teamName).locks;
		if (seenLockDirs.has(locksDir) || !existsSync(locksDir)) continue;
		seenLockDirs.add(locksDir);
		for (const entry of readdirSync(locksDir).sort((a, b) => a.localeCompare(b))) {
			// The resident registry is not a per-task lock: feeding it into acquireWorktreeLock would contend with itself
			// through the same registry file and waste the registry timeout on every prune.
			if (entry === WORKTREE_LOCK_REGISTRY_FILE) continue;
			const match = /^worktree-(?:git-)?(.+)\.sqlite$/.exec(entry);
			if (!match?.[1]) continue;
			const lockSlug = match[1];
			if (liveSlugs.has(lockSlug)) continue;
			const lockPath = join(locksDir, entry);
			let release: (() => void) | undefined;
			try {
				release = acquireWorktreeLock(lockPath, "exclusive");
				if (roots.some((cand) => hasCheckoutOrIndexForSlug(cand, lockSlug, teamName))) {
					release();
					release = undefined;
					continue;
				}
				if (removeHeldLockFile(lockPath, release)) {
					removed.push(entry);
				}
				release = undefined;
			} catch (error) {
				if (!(error instanceof ProjectBusyError)) {
					// A single lock-cleanup exception does not affect other locks or the main cleanup flow.
				}
			} finally {
				release?.();
			}
		}
	}
	return removed;
}

/**
 * The taskId of a department main branch is always generated by `departmentWorktreeId` and starts with `dept-` (ordinary tasks always use `t-<timestamp>-<hash>`).
 * After an index loss this is the only remaining identity clue: without it the department tree is treated as an ordinary task tree, and residency, nested target and child protection all fail.
 */
function looksLikeDepartmentId(taskId: string): boolean {
	return taskId.startsWith("dept-");
}

function parseWorktreePathShape(path: string): { stateDir: string; stem: string; kind?: "department" | "task" } {
	const base = basename(path);
	const parent = dirname(path);
	const grandParent = dirname(parent);
	if (base === "worktree" && basename(grandParent) === "departments") {
		return { stateDir: dirname(grandParent), stem: basename(parent), kind: "department" };
	}
	if (basename(parent) === "worktrees" && basename(dirname(grandParent)) === "members") {
		return { stateDir: dirname(dirname(grandParent)), stem: base, kind: "task" };
	}
	return { stateDir: grandParent, stem: base };
}

function matchOwnedWorktreePath(
	states: readonly string[],
	checkoutPath: string,
): { state: string; taskId: string; isDepartment: boolean } | undefined {
	const parsed = parseWorktreePathShape(checkoutPath);
	const matchedState = states.find((state) => {
		if (parsed.kind === "department") {
			return dirname(dirname(dirname(checkoutPath))) === state && basename(dirname(dirname(checkoutPath))) === "departments" && basename(checkoutPath) === "worktree";
		}
		if (parsed.kind === "task") {
			return dirname(dirname(dirname(dirname(checkoutPath)))) === state && basename(dirname(dirname(dirname(checkoutPath)))) === "members" && basename(dirname(checkoutPath)) === "worktrees";
		}
		return dirname(checkoutPath) === join(state, "worktrees");
	});
	if (!matchedState) return undefined;
	return {
		state: matchedState,
		taskId: parsed.stem,
		isDepartment: parsed.kind === "department" || looksLikeDepartmentId(parsed.stem),
	};
}

function recordFile(path: string, taskId?: string): string {
	const parsed = parseWorktreePathShape(path);
	return join(parsed.stateDir, "worktree-index", `${taskId ? slug(taskId) : parsed.stem}.json`);
}

function pathWithinState(stateDir: string, candidate: string): boolean {
	const rel = relative(canonicalDir(stateDir), canonicalDir(candidate));
	return rel !== "" && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel);
}

export interface WorktreeListResult {
	records: WorktreeRecord[];
	probeFailures: WorktreeProbeFailure[];
}

function parseWorktreeIndexRecord(
	state: string,
	stateRoot: string,
	root: string,
	file: string,
	teamName: string,
	preParsed?: Record<string, unknown>,
): WorktreeRecord | undefined {
	try {
		let stored: Record<string, unknown> | undefined = preParsed;
		if (!stored) {
			// Non-blocking read: a FIFO/special placeholder in the index directory is skipped instead of hanging the load.
			const text = readRegularFileSync(join(state, "worktree-index", file));
			if (text === undefined) return undefined;
			const raw = JSON.parse(text);
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
			stored = raw as Record<string, unknown>;
		}
		const {
			taskId,
			base,
			baseCommit,
			createdAt,
			owner,
			ownerGeneration,
			department,
			assigner,
			branch,
			kind,
			ownerTaskId,
			parentPath,
			parentTaskId,
			snapshotMeta,
			landings,
		} = stored;
		if (
			typeof taskId !== "string" ||
			`${slug(taskId)}.json` !== file ||
			typeof base !== "string" ||
			typeof baseCommit !== "string" ||
			!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseCommit) ||
			typeof createdAt !== "number"
		) {
			return undefined;
		}
		const storedPath = typeof stored.path === "string" && stored.path.trim() ? canonicalDir(stored.path) : undefined;
		const derivedPath = canonicalDir(
			kind === "department" || looksLikeDepartmentId(taskId)
				? join(state, "departments", slug(taskId), "worktree")
				: kind === "snapshot"
					? join(state, "worktrees", slug(taskId))
					: typeof owner === "string" && owner
						? join(
								memberDir(
									{ root: state, members: join(state, "members") },
									owner,
									typeof ownerGeneration === "number" ? ownerGeneration : 1,
								),
								"worktrees",
								slug(taskId),
							)
						: join(state, "worktrees", slug(taskId)),
		);
		const path = storedPath && pathWithinState(state, storedPath) ? storedPath : derivedPath;
		// Member-owned scenes must also stay inside `members/` once the symlinked member directory is resolved: a rebuild
		// that adopts an outside target hands it to cleanup/prune as a deletable scene.
		if (
			typeof owner === "string" &&
			owner &&
			kind !== "snapshot" &&
			!(kind === "department" || looksLikeDepartmentId(taskId)) &&
			!memberPathInside({ root: state, members: join(state, "members") }, path)
		) {
			return undefined;
		}
		let cleanSnapshotMeta: WorktreeSnapshotMeta | undefined;
		if (kind === "snapshot" && snapshotMeta && typeof snapshotMeta === "object" && !Array.isArray(snapshotMeta)) {
			const sm = snapshotMeta as Partial<WorktreeSnapshotMeta>;
			const inputs = Array.isArray(sm.inputs)
				? sm.inputs
						.filter(
							(item): item is WorktreeSnapshotInput =>
								Boolean(item && typeof item === "object" && typeof item.id === "string" && typeof item.commit === "string"),
						)
						.map((item) => ({ id: item.id, commit: item.commit }))
				: [];
			if (
				typeof sm.treeSha === "string" &&
				sm.treeSha &&
				(sm.mode === "squash" || sm.mode === "no-ff" || sm.mode === "linear")
			) {
				cleanSnapshotMeta = {
					treeSha: sm.treeSha,
					mode: sm.mode,
					inputs,
					...(typeof sm.subjectId === "string" && sm.subjectId ? { subjectId: sm.subjectId } : {}),
					...(typeof sm.subjectCommit === "string" && sm.subjectCommit ? { subjectCommit: sm.subjectCommit } : {}),
				};
			}
		}
		const cleanLandings = sanitizeWorktreeLandings(landings);
		return {
			taskId,
			root,
			stateRoot: typeof stored.stateRoot === "string" && stored.stateRoot ? stored.stateRoot : stateRoot,
			path,
			branch:
				kind === "snapshot"
					? ""
					: typeof branch === "string" && branch
						? branch
						: worktreeBranch(taskId, teamName),
			base,
			baseCommit,
			createdAt,
			...(typeof owner === "string" ? { owner } : {}),
			...(typeof ownerGeneration === "number" ? { ownerGeneration } : {}),
			...(typeof department === "string" ? { department: department.trim() } : {}),
			...(typeof assigner === "string" ? { assigner } : {}),
			...(kind === "task" || kind === "department" || kind === "scratch" || kind === "snapshot" ? { kind } : {}),
			...(typeof ownerTaskId === "string" && ownerTaskId ? { ownerTaskId } : {}),
			...(typeof parentPath === "string" && parentPath ? { parentPath: canonicalDir(parentPath) } : {}),
			...(typeof parentTaskId === "string" && parentTaskId ? { parentTaskId } : {}),
			...(cleanSnapshotMeta ? { snapshotMeta: cleanSnapshotMeta } : {}),
			...(cleanLandings.length > 0 ? { landings: cleanLandings } : {}),
		};
	} catch {
		return undefined;
	}
}

function hasGitMetadata(repoDir: string): boolean {
	const st = lstatSync(join(repoDir, ".git"), { throwIfNoEntry: false });
	if (!st) return false;
	if (st.isDirectory()) return existsSync(join(repoDir, ".git", "HEAD"));
	return st.isFile();
}

function hasAnyAncestorGit(startDir: string): boolean {
	let cur = startDir;
	for (;;) {
		if (existsSync(join(cur, ".git"))) return true;
		const parent = dirname(cur);
		if (parent === cur) return false;
		cur = parent;
	}
}

function hasCandidateWorktreeDirForSlug(states: readonly string[], idSlug: string): boolean {
	for (const state of states) {
		if (existsSync(join(state, "worktrees", idSlug))) return true;
		if (existsSync(join(state, "departments", idSlug, "worktree"))) return true;
		const membersDir = join(state, "members");
		if (!existsSync(membersDir)) continue;
		try {
			for (const entry of readdirSync(membersDir, { withFileTypes: true })) {
				if (!entry.isDirectory()) continue;
				if (existsSync(join(membersDir, entry.name, "worktrees", idSlug))) return true;
			}
		} catch {
			return true;
		}
	}
	return false;
}

function hasRegisteredGitWorktreeForSlug(repoRootDir: string, idSlug: string): boolean {
	const wtAdminDir = join(repoRootDir, ".git", "worktrees");
	if (!existsSync(wtAdminDir)) return false;
	const needle1 = `/${idSlug}/.git`;
	const needle2 = `/${idSlug}/worktree/.git`;
	try {
		for (const entry of readdirSync(wtAdminDir, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const gitdirRaw = readRegularFileSync(join(wtAdminDir, entry.name, "gitdir"));
			if (gitdirRaw === undefined) return true;
			const normalized = gitdirRaw.replace(/\\/g, "/").trim();
			if (normalized.endsWith(needle1) || normalized.endsWith(needle2)) return true;
		}
		return false;
	} catch {
		return true;
	}
}

/**
 * Single-record lookup for `worktreeOf(taskId)`: reads `<state>/worktree-index/<slug>.json` directly
 * without spawning `git rev-parse` or `git worktree list` on the fast path, and falls back to
 * `loadWorktreesDetailed` only when an orphan checkout, corrupt/missing index, or subdirectory/nested
 * repo layout requires full Git discovery.
 */
export function loadWorktreeById(
	dir: string,
	taskId: string,
	teamName: string = DEFAULT_TEAM,
): WorktreeRecord | undefined {
	const cleanId = taskId.trim();
	if (!cleanId) return undefined;
	const anchor = canonicalDir(dir);
	const idSlug = slug(cleanId);
	const file = `${idSlug}.json`;
	const anchorStates = teamStateDirs(anchor, teamName);

	// Fast hit path: read the single `<state>/worktree-index/<slug>.json` entry directly with zero git subprocesses.
	for (const state of anchorStates) {
		const raw = readRegularFileSync(join(state, "worktree-index", file));
		if (raw === undefined) continue;
		try {
			const parsed = JSON.parse(raw);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
			const stored = parsed as Record<string, unknown>;
			if (typeof stored.root !== "string" || !stored.root.trim()) continue;
			const storedRoot = canonicalDir(stored.root);
			if (!hasGitMetadata(storedRoot)) continue;
			const record = parseWorktreeIndexRecord(state, anchor, storedRoot, file, teamName, stored);
			if (record && record.taskId === cleanId) return record;
		} catch {
			// Fall through to full scan on malformed JSON.
		}
	}

	// Fast miss path: at a standard repo root checkout (`.git` directory directly in `anchor`), if neither a
	// candidate checkout directory nor a registered `.git/worktrees/*/gitdir` points at `idSlug`, return undefined
	// without spawning git. Non-Git workspaces likewise return undefined without spawning git.
	const dotGitStat = lstatSync(join(anchor, ".git"), { throwIfNoEntry: false });
	if (dotGitStat?.isDirectory() && existsSync(join(anchor, ".git", "HEAD"))) {
		if (!hasCandidateWorktreeDirForSlug(anchorStates, idSlug) && !hasRegisteredGitWorktreeForSlug(anchor, idSlug)) {
			return undefined;
		}
	} else if (!dotGitStat && !hasAnyAncestorGit(anchor)) {
		return undefined;
	}

	return loadWorktreesDetailed(dir, teamName).records.find((record) => record.taskId === cleanId);
}

/**
 * Restore the acceptance entry point from the persisted index, tolerating old git worktrees without a baseline record.
 *
 * A failed repository/worktree-list probe is returned as a structured failure instead of silently looking like an empty list:
 * callers that gate deletion on an empty list must refuse to guess when `probeFailures` is non-empty.
 */
export function loadWorktreesDetailed(dir: string, teamName: string = DEFAULT_TEAM): WorktreeListResult {
	const repo = probeRepo(dir);
	if (repo.state === "unknown") {
		return {
			records: [],
			probeFailures: [{
				scope: "repository",
				subject: "worktree-list",
				detail: `cannot verify the Git state of ${dir}; refusing to treat the worktree list as empty (${repo.detail})`,
				detailZh: `无法确认 ${dir} 的 Git 状态，拒绝把工作树列表当作空结果（${repo.detail}）`,
			}],
		};
	}
	const root = repo.state === "repo" ? canonicalDir(repo.root) : undefined;
	if (!root) return { records: [], probeFailures: [] };
	// Reuse the already-probed root: a single load must not run `rev-parse --show-toplevel` twice (callers count probes).
	const anchor = canonicalDir(dir);
	const snapshot = { root, roots: root !== anchor ? [anchor, root] : [anchor] };
	const records = new Map<string, WorktreeRecord>();
	const probeFailures: WorktreeProbeFailure[] = [];
	const states: string[] = [];
	const stateRoots = new Map<string, string>();
	for (const r of snapshot.roots) {
		for (const state of teamStateDirs(r, teamName)) {
			if (stateRoots.has(state)) continue;
			stateRoots.set(state, r);
			states.push(state);
		}
	}
	const stateRootOf = (stateDir: string): string => stateRoots.get(stateDir) ?? root;
	for (const state of states) {
		const index = join(state, "worktree-index");
		if (!existsSync(index)) continue;
		const stateRoot = stateRootOf(state);
		for (const file of readdirSync(index)) {
			const record = parseWorktreeIndexRecord(state, stateRoot, root, file, teamName);
			if (record) records.set(record.path, record);
		}
	}
	const listed = git(root, ["worktree", "list", "--porcelain", "-z"]);
	if (!listed.ok) {
		probeFailures.push({
			scope: "repository",
			subject: "worktree-list",
			detail: `cannot verify the registered worktrees while loading the worktree list (${listed.stderr || "git worktree list failed"})`,
			detailZh: `加载工作树列表时无法确认已注册的工作树（${listed.stderr || "git worktree list 失败"}）`,
		});
	}
	for (const entry of listed.stdout.split("\0\0")) {
		const parts = entry.split("\0");
		const location = parts[0];
		if (!location?.startsWith("worktree ")) continue;
		const path = location.slice("worktree ".length);
		const matched = matchOwnedWorktreePath(states, path);
		if (records.has(path) || !matched) continue;
		const { taskId, state: matchedState, isDepartment } = matched;
		const branchLine = parts.find((line) => line.startsWith("branch refs/heads/"));
		const actualBranch = branchLine ? branchLine.slice("branch refs/heads/".length) : "";
		records.set(path, {
			taskId,
			root,
			stateRoot: stateRootOf(matchedState),
			path,
			branch: actualBranch,
			base: "",
			createdAt: 0,
			...(isDepartment ? { kind: "department" as const } : looksLikeScratchId(taskId) ? { kind: "scratch" as const } : {}),
		});
	}
	// Fallback scan: catch orphan directories not registered in git worktree or left behind by a corrupt index, so /steward clear never hangs forever unhandleable.
	const recordOrphanDir = (stateRoot: string, path: string, taskId: string, isDepartment: boolean) => {
		if (records.has(path)) return;
		const detected = currentBranch(path);
		const branch = detected && isWorktreeBranch(detected, teamName) ? detected : "";
		records.set(path, {
			taskId,
			root,
			stateRoot,
			path,
			branch,
			base: "",
			createdAt: 0,
			...(isDepartment ? { kind: "department" as const } : looksLikeScratchId(taskId) ? { kind: "scratch" as const } : {}),
		});
	};
	for (const state of states) {
		const stateRoot = stateRootOf(state);
		const scanTaskWorktreesDir = (worktreesDir: string) => {
			if (!existsSync(worktreesDir)) return;
			for (const dirent of readdirSync(worktreesDir, { withFileTypes: true })) {
				const entry = dirent.name;
				// Only real directories can be orphan worktrees: skip `.claim` artifacts and stray regular files / symlinks
				// (e.g. accidental temp files written directly into `worktrees/`), otherwise they become ghost `base: ""` records
				// that block department branch cleanup via `unknownBaselineRefusal`.
				if (isClaimArtifactName(entry) || !dirent.isDirectory()) continue;
				recordOrphanDir(stateRoot, join(worktreesDir, entry), entry, looksLikeDepartmentId(entry));
			}
		};
		scanTaskWorktreesDir(join(state, "worktrees"));
		const membersDir = join(state, "members");
		if (existsSync(membersDir)) {
			for (const memberEntry of readdirSync(membersDir, { withFileTypes: true })) {
				if (!memberEntry.isDirectory()) continue;
				scanTaskWorktreesDir(join(membersDir, memberEntry.name, "worktrees"));
			}
		}
		const deptsDir = join(state, "departments");
		if (existsSync(deptsDir)) {
			for (const deptEntry of readdirSync(deptsDir, { withFileTypes: true })) {
				if (!deptEntry.isDirectory()) continue;
				const deptWt = join(deptsDir, deptEntry.name, "worktree");
				const wtStat = lstatSync(deptWt, { throwIfNoEntry: false });
				if (!wtStat?.isDirectory()) continue;
				recordOrphanDir(stateRoot, deptWt, deptEntry.name, true);
			}
		}
	}
	return { records: [...records.values()], probeFailures };
}

/** Number-only compatibility wrapper; report list-probe failures through `loadWorktreesDetailed`. */
export function loadWorktrees(dir: string, teamName: string = DEFAULT_TEAM): WorktreeRecord[] {
	return loadWorktreesDetailed(dir, teamName).records;
}

/**
 * Roll back a half-finished `git worktree add -b`.
 *
 * When a hook (e.g. post-checkout) or the disk fails at checkout, the directory, the `.git/worktrees` registration and even the branch are already in place
 * while git's exit code is a failure; without cleanup a retry of the same taskId forever hits `branch already exists` and that task can never be isolated again.
 * The branch is deleted only when it still sits at this run's starting point (i.e. nothing was produced); never drop someone else's commits.
 */
function rollbackFailedWorktreeAdd(root: string, branch: string, path: string, start: string): void {
	if (existsSync(path)) {
		git(root, ["worktree", "remove", "--force", path]);
		// When remove is blocked by a hook/permission the directory is still there; only remove the path created by this run.
		if (existsSync(path)) rmSync(path, { recursive: true, force: true });
	} else {
		// The directory never landed but the registration may have been written: remove the registration by path so it does not block the next add.
		git(root, ["worktree", "remove", "--force", path]);
	}
	const tip = git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
	if (tip.ok && tip.stdout === start) git(root, ["branch", "-D", branch]);
}

/** Grace period when the placeholder content is not yet parseable (the holder just opened it, nothing written); treated as alive within this window and never deleted. */
const CLAIM_PARSE_GRACE_MS = 5_000;

/**
 * Maximum lifetime of a placeholder. Placeholders exist only during `git worktree add` (seconds); remains older than this are certainly crash leftovers:
 * `kill(pid, 0)` alone would be fooled by PID reuse, and that taskId would never get a tree again.
 */
const CLAIM_MAX_AGE_MS = 10 * 60_000;

/**
 * Placeholder mutual exclusion: concurrent tree creation for the same taskId lets only one process reach `git worktree add`.
 * `wx` creation is atomic and the loser steps aside at once; the placeholder stores the holder fingerprint `pid:starttimeTicks`, and readers compare ticks to detect PID reuse.
 * Liveness judgement needs a grace window: there is an instant between `open(wx)` and writing the pid when the file is empty, and "unparseable" read then must not count as stale.
 */
function claimWorktree(path: string): boolean {
	const claim = `${path}.claim`;
	for (let attempt = 0; attempt < 3; attempt += 1) {
		try {
			writeFileSync(claim, claimFingerprint(), { flag: "wx" });
			return true;
		} catch (error) {
			if ((error as { code?: string }).code !== "EEXIST") throw error;
			const judged = claimIdentity(claim);
			const verdict = claimVerdict(claim);
			if (verdict === "live") return false;
			// The placeholder name was created as a directory or a FIFO/special file: we only write regular files, so this is always a leftover,
			// and blocking on it would make that taskId never get a tree again. Only after `lstat` confirms a non-regular entry is it deleted and reclaimed;
			// if deletion fails, skip this round (EACCES files cannot be read and never reach here).
			if (verdict === "stale" && claimIsNonRegular(claim)) {
				try {
					rmSync(claim, { recursive: true, force: true });
				} catch {
					continue;
				}
				continue;
			}
			// Between judging stale and reclaiming there must be no direct `rmSync` + `wx`: two processes would delete each other's fresh placeholder and both claim it.
			// Reclaim must take over atomically — rename to an exclusive name carrying its own pid; only the successful rename may delete the remains and reclaim.
			const seized = `${claim}.stale.${process.pid}.${attempt}`;
			// Unit tests use it to widen the "judged to act" window so this race is reproducible (see the delay cases in worktree.mjs).
			const delayMs = Number(process.env.PI_STEWARD_TEST_CLAIM_DELAY_MS ?? 0);
			if (delayMs > 0) {
				// Test handshake: write the "judged stale, not yet seized" signal, then wait for the parent process to confirm the file before seizing.
				// Signalling and then sleeping for a fixed duration makes the parent miss the window when paused or under load, and the case misjudges.
				// Without a confirmation-file env var it falls back to the old "fixed window" behavior (production paths are unaffected).
				pauseAtTestGate(
					"PI_STEWARD_TEST_CLAIM_SIGNAL_FILE",
					"PI_STEWARD_TEST_CLAIM_ACK_FILE",
					delayMs,
				);
			}
			try {
				renameSync(claim, seized);
			} catch {
				// Someone seized it first: re-judge in a loop; the next round usually hits their fresh placeholder and gives up.
				continue;
			}
			// rename only guarantees moving the file called by this name right now: between judgement and rename the original holder may have released it,
			// and someone else may have created a new placeholder with `wx` immediately. If what was moved is not the one judged (content/inode changed), it must be put back as-is,
			// otherwise someone's live placeholder would be deleted and both processes enter `git worktree add`.
			if (!sameClaim(seized, judged)) {
				// Unit tests widen the window from "renamed" to "put back" so a third party can re-claim (see worktree.mjs).
				const restoreDelayMs = Number(process.env.PI_STEWARD_TEST_CLAIM_RESTORE_DELAY_MS ?? 0);
				if (restoreDelayMs > 0) {
					// The second window also uses the handshake: first report "moved, not yet returned", then wait for the parent to set up the third party's placeholder.
					pauseAtTestGate(
						"PI_STEWARD_TEST_CLAIM_RESTORE_SIGNAL_FILE",
						"PI_STEWARD_TEST_CLAIM_RESTORE_ACK_FILE",
						restoreDelayMs,
					);
				}
				// Put it back with a hard link: an existing target gives EEXIST (an atomic failure), unlike rename which would overwrite the third party's live placeholder.
				// On EEXIST give up — the third party's placeholder is untouched and the seized one is left for prune to reclaim by fingerprint.
				try {
					linkSync(seized, claim);
					rmSync(seized, { force: true });
				} catch {
					// The price of zero overwrite risk is a possible seized leftover, left to prune.
				}
				return false;
			}
			rmSync(seized, { force: true });
		}
	}
	return false;
}

/** The placeholder seen when judging stale: holder pid and inode, used to confirm the seized one is still the judged one. */
function claimIdentity(claim: string): { raw: string; ino: number } | null {
	try {
		// Non-blocking read: a FIFO/special placeholder at the claim path reads as "no identity" instead of hanging the caller.
		const text = readRegularFileSync(claim);
		if (text === undefined) return null;
		return { raw: text.trim(), ino: statSync(claim).ino };
	} catch {
		return null;
	}
}

function sameClaim(candidate: string, judged: { raw: string; ino: number } | null): boolean {
	if (!judged) return false;
	const now = claimIdentity(candidate);
	return now !== null && now.raw === judged.raw && now.ino === judged.ino;
}

/** Holder fingerprint written into the placeholder: `pid:starttimeTicks`. Readers compare the same ticks directly, no HZ needed; when `/proc` is unavailable (win32) they fall back to a bare pid. */
function claimFingerprint(): string {
	const ticks = procStartTicks(process.pid);
	return ticks === null ? String(process.pid) : `${process.pid}:${ticks}`;
}

/** Field 22 of `/proc/<pid>/stat`: clock ticks at process start (not converted to time, directly comparable). Returns null when unreadable. */
function procStartTicks(pid: number): number | null {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
		return Number.isFinite(ticks) ? ticks : null;
	} catch {
		return null;
	}
}

/** Only when `lstat` confirms this path is not a regular file (a placeholder name created as a directory or a FIFO/special entry) may it be deleted as a leftover. */
function claimIsNonRegular(claim: string): boolean {
	try {
		return !lstatSync(claim).isFile();
	} catch {
		return false;
	}
}

function claimVerdict(claim: string): "live" | "stale" | "gone" {
	// Non-blocking read: a FIFO/special placeholder at the claim path is judged a leftover instead of hanging the caller.
	const read = readRegularFileDetailedSync(claim);
	if (!read.ok) {
		// Currently being reclaimed by its holder: do not delete and do not guess; just try to claim again.
		if (read.reason === "missing") return "gone";
		// The placeholder name was created as a directory or a FIFO/special file: we only write regular files, so this is always a leftover; stale judgement is left to the caller to delete and re-claim.
		// EACCES (no read permission) keeps throwing, and the caller skips it.
		if (read.reason === "not-regular" || read.reason === "fifo") return "stale";
		throw read.error;
	}
	const raw = read.text.trim();
	let mtimeMs: number;
	try {
		mtimeMs = statSync(claim).mtimeMs;
	} catch (error) {
		if ((error as { code?: string }).code === "ENOENT") return "gone";
		throw error;
	}
	const ageMs = Date.now() - mtimeMs;
	const owner = Number.parseInt(raw, 10);
	// Ask about the pid's liveness first: a live holder is never touched even if the placeholder is over-age (sessions running for ten-odd hours are common).
	if (Number.isFinite(owner) && owner > 0) {
		if (!processAlive(owner)) return "stale";
		// The new format carries a `starttimeTicks` fingerprint: compare ticks directly — a mismatch means this pid was reused by another process,
		// stale regardless of age; when `/proc` is unreadable (non-Linux, across namespaces) the fingerprint cannot be compared and the age gate applies.
		const ticks = Number(raw.slice(raw.indexOf(":") + 1));
		if (raw.includes(":") && Number.isFinite(ticks)) {
			const now = procStartTicks(owner);
			if (now === null) return ageMs > CLAIM_MAX_AGE_MS ? "stale" : "live";
			return now === ticks ? "live" : "stale";
		}
		// The old format has only a pid: no fingerprint to compare, so on over-age re-check the /proc start time (PID-reuse fallback).
		if (ageMs > CLAIM_MAX_AGE_MS) return pidStartedAfter(owner, mtimeMs) ? "stale" : "live";
		return "live";
	}
	return ageMs > CLAIM_PARSE_GRACE_MS ? "stale" : "live";
}

/** Whether the pid of an over-age placeholder started only after the placeholder was written, i.e. an unrelated process (PID reuse). Treats it as alive when /proc is unreadable. */
function pidStartedAfter(pid: number, claimMtimeMs: number): boolean {
	try {
		// An empty cmdline = zombie/terminated: no real holder, no need to look at the start time.
		if (readFileSync(`/proc/${pid}/cmdline`, "utf8").trim() === "") return true;
	} catch {
		return false;
	}
	const ticks = procStartTicks(pid);
	if (ticks === null) return false;
	const uptimeSec = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]);
	if (!Number.isFinite(uptimeSec)) return false;
	// Leave 1s of margin: the ordering of placeholder write and process start already jitters within the same second.
	return Date.now() - (uptimeSec - ticks / 100) * 1000 > claimMtimeMs + 1_000;
}

/** Delete only the placeholder this run wrote: finally must never clear a claim someone else just won. */
function releaseClaim(path: string): void {
	const claim = `${path}.claim`;
	try {
		// Non-blocking read: a FIFO/special claim placeholder is not ours, so there is nothing to clean up.
		const text = readRegularFileSync(claim);
		if (text === undefined) return;
		const raw = text.trim();
		// Both the new fingerprint (`pid:starttimeTicks`) and the old format (bare pid) must be recognized as ours.
		if (raw === String(process.pid) || raw.startsWith(`${process.pid}:`)) rmSync(claim, { force: true });
	} catch {
		// Already reclaimed or handed over: no cleanup needed.
	}
}

/** Whether the failure looks like "fighting another git process over the same repository": ref lock, index lock, branch name collision. */
const CONTENDED_FAILURE = /cannot lock ref|already exists|index\.lock|error: couldn't|unable to create '.*\.lock'/i;

/**
 * Verify from the loser's point of view whether this scene belongs to someone else.
 *
 * On a lock collision the winner may have just created the branch with the registration landing later: wait a moment before judging, so the winner is not deleted inside the window;
 * hook/disk failures of our own checkout do not fall in this category — that is our own half-finished work and must be rolled back.
 */
function foreignCheckout(root: string, path: string, failure: string): boolean {
	if (!CONTENDED_FAILURE.test(failure)) return false;
	if (existsSync(recordFile(path))) return true;
	for (let attempt = 0; attempt < 4; attempt += 1) {
		if (attempt > 0) sleepSync(50);
		const listed = git(root, ["worktree", "list", "--porcelain", "-z"]);
		if (listed.ok && listed.stdout.split("\0").includes(`worktree ${path}`)) return true;
	}
	return false;
}

function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Test-only "pause point": widen the window from "judged/moved" to "act next" until the test process confirms the file landed.
 *
 * It used to be just `sleepSync(delayMs)`, and the parent had to finish the placeholder within a fixed budget — when the parent was paused or the machine loaded
 * beyond the budget the window had already closed, and the test misjudged by the outcome (give-up/success) instead of failing clearly by timeout.
 * Now it is a two-way handshake: write signalFile meaning "I am parked in the window", then wait for ackFile to continue;
 * both sides have explicit bounds (delayMs is a hard cap, never unbounded). Production behavior is unchanged without these two env vars.
 */
function pauseAtTestGate(signalFileEnv: string, ackFileEnv: string, delayMs: number): void {
	const signalFile = process.env[signalFileEnv];
	const ackFile = process.env[ackFileEnv];
	const deadline = Date.now() + delayMs;
	const signal = () => {
		if (!signalFile) return;
		try {
			writeFileSync(signalFile, claimFingerprint());
		} catch {
			// Pure test signal: a failed write does not affect tree creation itself.
		}
	};
	if (!ackFile) {
		// No handshake peer: keep the old behavior (only widen a fixed window).
		signal();
		sleepSync(delayMs);
		return;
	}
	signal();
	while (!existsSync(ackFile) && Date.now() < deadline) sleepSync(20);
	if (!existsSync(ackFile)) throw new Error(`test handshake did not confirm within ${delayMs}ms: ${ackFile}`);
	try {
		unlinkSync(ackFile);
	} catch {
		// The confirmation file being cleaned up by the peer also allows continuing.
	}
}

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as { code?: string }).code === "EPERM";
	}
}

function createSafeSymlink(target: string, linkPath: string): boolean {
	try {
		if (process.platform === "win32") {
			const isDir = statSync(target).isDirectory();
			symlinkSync(target, linkPath, isDir ? "junction" : "file");
		} else {
			symlinkSync(target, linkPath);
		}
		return true;
	} catch {
		return false;
	}
}

/**
 * Map a shared symlink view of `node_modules` into the isolated worktree: create a real `worktree/node_modules/` (and real `.bin/` and `@scope/` directories)
 * and symlink each dependency package and executable entry to the main repo's `node_modules` item by item.
 *
 * Note: that mapping is not a filesystem-level read-only mount; write protection is provided by `rack/worktree-guard.ts`.
 *
 * Why not symlink the whole directory with `ln -s <main repo>/node_modules node_modules`:
 * package managers such as pnpm 12 validate `.pnpm-workspace-state-v1.json` before running scripts like `pnpm check`/`pnpm unit`,
 * and after finding the worktree path differs from the main repo they implicitly trigger an install that follows the directory symlink and rewrites the main repo's `node_modules`
 * symlink targets to the worktree's `.pnpm`; once the worktree is deleted the main repo is left with broken links everywhere.
 *
 * This deliberately skips all package-manager internal state — `.pnpm`, `.modules.yaml`, `.pnpm-workspace-state-v1.json` — and keeps only `.bin` among dot-prefixed entries, plus it requires git to already
 * ignore `node_modules/`, so no dirty workspace is created for non-JS repos or repos that do not ignore it.
 */
export interface BrokenSymlinkInfo {
	path: string;
	target: string;
}

/**
 * Fast spot-check of dangling symlinks in `node_modules`: covering the top level (including `@scope/*`), `.bin/*` and
 * `.pnpm/node_modules/*` (including `@scope/*`), doing only `lstat` + `existsSync` without descending into dependency internals.
 */
export function findBrokenNodeModulesSymlinks(
	nodeModulesDir: string,
	limit = 5,
	options: { includeTopLevel?: boolean; includeBin?: boolean } = {},
): { total: number; samples: BrokenSymlinkInfo[] } {
	let total = 0;
	const samples: BrokenSymlinkInfo[] = [];
	const inspectDir = (dirPath: string, descendScopes: boolean): void => {
		let entries: string[];
		try {
			entries = readdirSync(dirPath);
		} catch {
			return;
		}
		for (const name of entries) {
			if (name.startsWith(".")) continue;
			const full = join(dirPath, name);
			let stat;
			try {
				stat = lstatSync(full);
			} catch {
				continue;
			}
			if (stat.isSymbolicLink()) {
				if (!existsSync(full)) {
					total += 1;
					if (samples.length < limit) {
						let target = "?";
						try {
							target = readlinkSync(full);
						} catch {
							// Ignore unreadable link targets.
						}
						samples.push({ path: full, target });
					}
				}
				continue;
			}
			if (descendScopes && name.startsWith("@") && stat.isDirectory()) {
				inspectDir(full, false);
			}
		}
	};
	if (options.includeTopLevel !== false) inspectDir(nodeModulesDir, true);
	if (options.includeBin !== false) inspectDir(join(nodeModulesDir, ".bin"), false);
	inspectDir(join(nodeModulesDir, ".pnpm", "node_modules"), true);
	return { total, samples };
}

/**
 * Decide whether a dot-prefixed entry under `node_modules/` should be skipped by the projection:
 * - Package-manager virtual store and metadata (`.pnpm`, `.yarn`, `.npm`, `.bun`, `.modules.yaml` etc.);
 * - Writable build/tool cache directories (`.cache`, `.vite`, `.turbo`, `.next`, `.nuxt`, `.parcel-cache` etc.):
 *   these must never be symlinked back to the main repo, or parallel worktrees would corrupt each other's caches and pollute the main repo; let each worktree
 *   generate an isolated cache under its own real `node_modules/` as needed.
 * - Other generated client directories (e.g. `.prisma`) stay projected so tests run without regenerating.
 */
function isExcludedNodeModulesDotEntry(name: string): boolean {
	if (!name.startsWith(".")) return false;
	return /^(?:\.pnpm(?:-|$|\.)|\.modules\.yaml$|\.package-lock\.json$|\.yarn(?:-|$|\.)|\.npm(?:-|$|\.)|\.bun(?:-|$|\.)|\.DS_Store$|\.ignored_|\.(?:cache|vite|turbo|next|nuxt|parcel-cache|svelte-kit|output|astro|webpack|rspack|rollup\.cache|esbuild|vitest|jest|eslintcache|tsbuildinfo|tmp|temp)(?:$|\.))$/i.test(
		name,
	);
}

/**
 * Resolve the projection target of an entry:
 * - If the entry is already a broken link in the main repo, return `undefined` (skip that entry only, without failing the whole projection);
 * - If the entry's real path falls under the main repo root or its source tree (and not under any `node_modules`), treat it as a monorepo `workspace:*` internal package
 *   (including a sub-package self-dependency on the root package, `rel === ""`) and remap it to the corresponding path in the current worktree, so isolated tests never silently read stale main-repo sources;
 * - Other external dependencies point straight at the main repo entry.
 */
function resolveProjectedTarget(srcEntry: string, repoReal: string, checkoutReal: string): string | undefined {
	if (!existsSync(srcEntry)) return undefined;
	try {
		const targetReal = realpathSync(srcEntry);
		const rel = relative(repoReal, targetReal);
		if (rel === "") {
			return checkoutReal;
		}
		if (!rel.startsWith("..") && !isAbsolute(rel)) {
			const segments = rel.split(/[\\/]+/);
			if (!segments.includes("node_modules")) {
				const wtTarget = join(checkoutReal, rel);
				return existsSync(wtTarget) ? wtTarget : undefined;
			}
		}
	} catch {
		// When realpath cannot be resolved, fall back to the original entry (it already passed existsSync).
	}
	return srcEntry;
}

/**
 * When copying `.bin` shims into the worktree, remap their relative paths pointing at the main repo's `.pnpm` virtual store:
 * the worktree `node_modules/` deliberately does not project `.pnpm`, so copying pnpm-generated `.cmd`/`.ps1`/sh shims directly
 * would make `%dp0%\..\.pnpm\...` or `$basedir/../.pnpm/...` point at a nonexistent worktree `.pnpm`.
 * They are rewritten to the main repo `.pnpm` path while keeping relative resolution for ordinary dependencies and workspace internal packages.
 */
export function rewriteCopiedBinShim(content: string, srcBinDir: string): string {
	const resolvePnpmTarget = (relPart: string): string => {
		const isWinStyle = relPart.includes("\\") || /^[a-zA-Z]:[\\/]/.test(srcBinDir);
		const normalizedBase = srcBinDir.replace(/\\/g, "/").replace(/\/+$/, "");
		const parts = normalizedBase.split("/");
		const relSegments = relPart.replace(/\\/g, "/").split("/").filter(Boolean);
		for (const seg of relSegments) {
			if (seg === "..") {
				if (parts.length > 1) parts.pop();
			} else if (seg !== ".") {
				parts.push(seg);
			}
		}
		const joined = parts.join("/");
		return isWinStyle ? joined.replace(/\//g, "\\") : joined;
	};
	return content
		.replace(
			/(?:%dp0%|%~dp0)([\\/]?(?:\.\.[\\/])+(?:node_modules[\\/])?\.pnpm)(?=[\\/;"'\s]|$)/gi,
			(_m, relPart: string) => resolvePnpmTarget(relPart),
		)
		.replace(
			/"\$(?:\{)?basedir(?:_abs|_win)?(?:\})?"\/'((?:\.\.\/)+(?:node_modules\/)?\.pnpm)(?=[/'\s]|$)/gi,
			(_m, relPart: string) => `'${resolvePnpmTarget(`/${relPart}`).replace(/'/g, "'\\''")}`,
		)
		.replace(
			/\$(?:\{)?basedir(?:\})?((?:[\\/]\.\.)+(?:[\\/]node_modules)?[\\/]\.pnpm)(?=[\\/;"'\s]|$)/gi,
			(_m, relPart: string) => resolvePnpmTarget(relPart),
		);
}

function copyBinShim(srcBin: string, resolved: string, dstBin: string): boolean {
	try {
		const st = statSync(resolved);
		if (!st.isFile()) return false;
		if (st.size <= 128 * 1024) {
			// Non-blocking read: a FIFO/special placeholder swapped in at the shim path reads as "not a regular file" and falls through to the plain copy.
			const read = readRegularFileDetailedSync(resolved);
			if (read.ok && !read.bytes.includes(0)) {
				const rewritten = rewriteCopiedBinShim(read.bytes.toString("utf8"), dirname(srcBin));
				writeFileSync(dstBin, rewritten, { encoding: "utf8", mode: st.mode });
				return true;
			}
		}
		copyFileSync(resolved, dstBin);
		return true;
	} catch {
		return false;
	}
}

/** Project `.bin` entries: Windows `.cmd`/`.ps1` shims are copied with `.pnpm` path remapping first, the rest are symlinked with workspace redirection support. */
function projectBinEntry(srcBin: string, dstBin: string, binName: string, repoReal: string, checkoutReal: string): boolean {
	const resolved = resolveProjectedTarget(srcBin, repoReal, checkoutReal);
	if (!resolved) return false;
	if (process.platform === "win32" && /\.(?:cmd|ps1|bat)$/i.test(binName)) {
		if (copyBinShim(srcBin, resolved, dstBin)) return true;
	}
	if (createSafeSymlink(resolved, dstBin)) return true;
	// When Windows without developer mode cannot create file symlinks, fall back to copying small executable shims (with `.pnpm` path remapping).
	if (process.platform === "win32") {
		return copyBinShim(srcBin, resolved, dstBin);
	}
	return false;
}

function projectSingleNodeModulesDir(
	srcNm: string,
	dstNm: string,
	repoReal: string,
	checkoutReal: string,
	checkoutPath: string,
	gitIgnorePath: string,
): boolean {
	try {
		if (!statSync(srcNm).isDirectory()) return false;
	} catch {
		return false;
	}
	// Refuse to silently project a broken dependency tree when the main repo's `.pnpm/node_modules` has dangling symlinks;
	// orphaned broken links in the top level and `.bin` are skipped item by item below instead of failing everything.
	if (findBrokenNodeModulesSymlinks(srcNm, 1, { includeTopLevel: false, includeBin: false }).total > 0) return false;
	try {
		lstatSync(dstNm);
		// Target already exists (real directory or existing symlink): keep as is, never overwrite.
		return false;
	} catch (error) {
		if ((error as { code?: string }).code !== "ENOENT") return false;
	}
	// The trailing slash is required: before the directory lands, `node_modules/` matches both `node_modules/` and `node_modules` in `.gitignore`.
	if (!git(checkoutPath, ["check-ignore", "-q", gitIgnorePath]).ok) return false;

	let created = false;
	let linked = 0;
	try {
		const entries = readdirSync(srcNm, { withFileTypes: true });
		mkdirSync(dstNm, { recursive: true });
		created = true;
		for (const entry of entries) {
			const name = entry.name;
			const srcEntry = join(srcNm, name);
			if (name === ".bin") {
				try {
					if (!statSync(srcEntry).isDirectory()) continue;
				} catch {
					continue;
				}
				const dstBin = join(dstNm, ".bin");
				mkdirSync(dstBin, { recursive: true });
				for (const binName of readdirSync(srcEntry)) {
					const srcBin = join(srcEntry, binName);
					if (projectBinEntry(srcBin, join(dstBin, binName), binName, repoReal, checkoutReal)) linked++;
				}
				continue;
			}
			if (name.startsWith(".")) {
				// Skip package-manager metadata, virtual stores and writable build caches (.vite/.cache/.turbo/.next/.nuxt etc.);
				// other generated client directories (e.g. `.prisma`) are projected as needed.
				if (isExcludedNodeModulesDotEntry(name)) continue;
				let isDotDir = false;
				try {
					isDotDir = statSync(srcEntry).isDirectory();
				} catch {
					continue;
				}
				if (!isDotDir) continue;
				const target = resolveProjectedTarget(srcEntry, repoReal, checkoutReal);
				if (target && createSafeSymlink(target, join(dstNm, name))) linked++;
				continue;
			}
			// `@scope` is created as a real directory with each package symlinked inside, preventing writes aimed at scoped entries from penetrating into the main repo while still supporting workspace internal remapping.
			if (name.startsWith("@")) {
				let isScopeDir = false;
				try {
					isScopeDir = statSync(srcEntry).isDirectory();
				} catch {
					continue;
				}
				if (isScopeDir) {
					const dstScope = join(dstNm, name);
					mkdirSync(dstScope, { recursive: true });
					let scopeLinked = 0;
					for (const subName of readdirSync(srcEntry)) {
						if (subName.startsWith(".")) continue;
						const srcSub = join(srcEntry, subName);
						const target = resolveProjectedTarget(srcSub, repoReal, checkoutReal);
						if (target && createSafeSymlink(target, join(dstScope, subName))) {
							linked++;
							scopeLinked++;
						}
					}
					if (scopeLinked === 0) {
						try {
							rmSync(dstScope, { recursive: true, force: true });
						} catch {
							// Failing to clean an empty scope directory does not affect the main flow.
						}
					}
					continue;
				}
			}
			const target = resolveProjectedTarget(srcEntry, repoReal, checkoutReal);
			if (target && createSafeSymlink(target, join(dstNm, name))) linked++;
		}
		if (linked === 0) {
			rmSync(dstNm, { recursive: true, force: true });
			return false;
		}
		return true;
	} catch {
		if (created) {
			try {
				rmSync(dstNm, { recursive: true, force: true });
			} catch {
				// Cleanup failure does not block worktree creation either.
			}
		}
		return false;
	}
}

const WORKSPACE_SCAN_SKIP = new Set([
	"node_modules",
	".git",
	".pi",
	".steward",
	"dist",
	"build",
	"out",
	"coverage",
	"tmp",
	"temp",
]);

/** Find monorepo sub-packages that carry their own `node_modules` by relative directory (up to 4 levels of nesting such as `packages/scope/pkg`, capped at 64). */
function discoverWorkspaceNodeModulesRelDirs(repo: string): string[] {
	const found: string[] = [];
	const walk = (relDir: string, depth: number): void => {
		if (found.length >= 64 || depth > 4) return;
		const abs = relDir ? join(repo, relDir) : repo;
		let entries;
		try {
			entries = readdirSync(abs, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (found.length >= 64) return;
			if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
			if (entry.name.startsWith(".") || WORKSPACE_SCAN_SKIP.has(entry.name)) continue;
			const childRel = relDir ? `${relDir}/${entry.name}` : entry.name;
			const childAbs = join(repo, childRel);
			if (existsSync(join(childAbs, "package.json")) && existsSync(join(childAbs, "node_modules"))) {
				found.push(childRel);
				continue;
			}
			if (depth < 4) walk(childRel, depth + 1);
		}
	};
	walk("", 1);
	return found;
}

export function projectWorktreeNodeModules(repo: string, checkoutPath: string): boolean {
	// When the root repo's `.pnpm/node_modules` has dangling symlinks, abort the projection for all workspace sub-packages too,
	// so sub-packages pointing at a broken root `.pnpm` are not projected into the worktree after the root failed.
	const rootSrcNm = join(repo, "node_modules");
	if (
		existsSync(rootSrcNm) &&
		findBrokenNodeModulesSymlinks(rootSrcNm, 1, { includeTopLevel: false, includeBin: false }).total > 0
	) {
		return false;
	}
	let repoReal: string;
	let checkoutReal: string;
	try {
		repoReal = realpathSync(repo);
		checkoutReal = realpathSync(checkoutPath);
	} catch {
		repoReal = resolve(repo);
		checkoutReal = resolve(checkoutPath);
	}
	let projected = projectSingleNodeModulesDir(
		rootSrcNm,
		join(checkoutPath, "node_modules"),
		repoReal,
		checkoutReal,
		checkoutPath,
		"node_modules/",
	);
	for (const relPkg of discoverWorkspaceNodeModulesRelDirs(repo)) {
		const wtPkgDir = join(checkoutPath, relPkg);
		if (!existsSync(wtPkgDir)) continue;
		const subProjected = projectSingleNodeModulesDir(
			join(repo, relPkg, "node_modules"),
			join(wtPkgDir, "node_modules"),
			repoReal,
			checkoutReal,
			checkoutPath,
			`${relPkg}/node_modules/`,
		);
		if (subProjected) projected = true;
	}
	return projected;
}

/** Create an isolated checkout and record the actual starting point. Rejects an existing directory/registration outright; rolls back the half-finished `add` on failure. */
export function createWorktree(input: {
	root: string;
	taskId: string;
	/** Owning team name (default `"default"`, used for isolated worktree directory and branch naming). */
	teamName?: string;
	/** Parallel assignment allows the baseline directory to keep existing changes; the isolated checkout is created from the baseline HEAD. */
	allowDirty?: boolean;
	owner?: string;
	ownerGeneration?: number;
	ownerSessionFile?: string;
	department?: string;
	assigner?: string;
	/** Worktree type (`"department"` for a department main-branch worktree, `"scratch"` for a member's experimental worktree, `"task"` by default). */
	kind?: "task" | "department" | "scratch";
	/** Parent task id for `"scratch"` experimental worktrees (for cap enforcement and auto-cleanup). */
	ownerTaskId?: string;
	/** Optional starting git ref/commit (for `"scratch"` worktrees; defaults to the baseline directory's HEAD). */
	startRef?: string;
	/** Optional baseline worktree directory (e.g. a parent department worktree): cut from that directory's current branch and HEAD and recorded as `parentPath`. */
	baseDir?: string;
	/** Optional parent worktree identifier (e.g. a parent department main branch `dept-*`). */
	parentTaskId?: string;
}): WorktreeRecord {
	const teamName = input.teamName ?? DEFAULT_TEAM;
	// Normalize through realpathSync (tolerating symlinked directories such as macOS `/var` -> `/private/var`),
	// so `repoRoot(record.path) !== record.path` does not make merge/remove/inspect fail or register twice.
	const anchor = canonicalDir(input.root);
	const repo = repoRoot(anchor) ?? anchor;
	const baseTarget = input.baseDir ? canonicalDir(input.baseDir) : repo;
	if (!existsSync(baseTarget)) {
		throw new WorktreeError(`baseline worktree directory does not exist: ${baseTarget}`, `基线工作树目录不存在：${baseTarget}`);
	}
	const isNestedBase = canonicalDir(baseTarget) !== canonicalDir(repo);
	const path = worktreePath(anchor, input.taskId, teamName, {
		kind: input.kind,
		owner: input.owner,
		ownerGeneration: input.ownerGeneration,
		ownerSessionFile: input.ownerSessionFile,
	});
	const branch = worktreeBranch(input.taskId, teamName);
	// The checkout, its directory and its registration all write through the path: refuse before anything lands outside `members/`.
	assertMemberWorktreeInside(stewardRoot(anchor, teamName), path, "create");
	// `git worktree add` checks out the whole repository and can take arbitrarily long: these git sub-processes (including directory creation) all run outside the lock.
	// Running git while holding the state lock makes another front-end session's settlement throw ProjectBusyError immediately on acquireProjectLock(timeout:0),
	// which the user sees as "cannot write the task ledger… please retry later" with an unbounded window.
	// Only the occupancy re-check and registration persist stay inside the lock, both microsecond-scale local reads/writes.
	const baseProbe = probeWorktreeBranch(baseTarget);
	if (baseProbe.state === "unknown") {
		throw new WorktreeError(
			`cannot verify the branch of ${baseTarget}; refusing to create an isolated checkout without it (${baseProbe.detail})`,
			`无法确认 ${baseTarget} 的分支状态，拒绝在未确认时创建隔离工作树（${baseProbe.detailZh}）`,
		);
	}
	if (baseProbe.state === "unborn") {
		throw new WorktreeError(
			`the repository has no commit yet on ${baseProbe.branch}; commit first before creating an isolated checkout`,
			`仓库在 ${baseProbe.branch} 上尚无提交：请先提交，再创建隔离工作树`,
		);
	}
	if (baseProbe.state === "detached") {
		throw new WorktreeError(
			"detached HEAD: no branch to use as a baseline, cannot isolate",
			"detached HEAD：没有分支可作基线，无法隔离",
		);
	}
	const base = baseProbe.branch;
	if (!input.allowDirty && isDirty(baseTarget)) {
		const where = isNestedBase ? "the parent department worktree" : "the main directory";
		const whereZh = isNestedBase ? "上级部门工作树" : "主目录";
		throw new WorktreeError(
			`${where} has uncommitted changes: commit or stash them before assigning parallel work (steward will not stash or overwrite for you)`,
			`${whereZh}有未提交的改动：先提交或收好再并行派活（steward 不会替你 stash 或覆盖）`,
		);
	}
	// Obvious duplicates fail fast, saving a checkout; concurrent takeover is still covered by the in-lock re-check.
	if (existsSync(path) || existsSync(recordFile(path))) {
		throw new WorktreeError(`worktree already awaiting review: ${path}`, `已有待验收 worktree：${path}`);
	}
	let start = baseProbe.commit;
	const explicitRef = input.startRef?.trim();
	if (explicitRef) {
		if (explicitRef.startsWith("-")) {
			throw new WorktreeError(`invalid starting git ref: ${explicitRef}`, `无效的起始 git 引用：${explicitRef}`);
		}
		const resolvedStart = git(repo, ["rev-parse", "--verify", "--end-of-options", `${explicitRef}^{commit}`]);
		if (!resolvedStart.ok || !resolvedStart.stdout.trim()) {
			throw new WorktreeError(
				`starting git ref not found: ${explicitRef}${resolvedStart.stderr ? ` (${resolvedStart.stderr})` : ""}`,
				`找不到起始 git 引用：${explicitRef}${resolvedStart.stderr ? `（${resolvedStart.stderr}）` : ""}`,
			);
		}
		start = resolvedStart.stdout.trim();
	}
	try {
		mkdirSync(dirname(path), { recursive: true });
	} catch (error) {
		throw new WorktreeError(
			`cannot create the isolation directory ${dirname(path)} (${(error as Error).message}); check that the repository directory is writable`,
			`无法创建隔离目录 ${dirname(path)}（${(error as Error).message}）；请检查仓库目录是否可写`,
		);
	}
	if (!claimWorktree(path)) {
		throw new WorktreeError(`worktree already awaiting review: ${path} (claim file: ${path}.claim)`, `已有待验收 worktree：${path}（占位文件：${path}.claim）`);
	}
	let added: ReturnType<typeof git>;
	try {
		added = git(repo, ["worktree", "add", "-b", branch, path, start]);
	} finally {
		releaseClaim(path);
	}
	if (!added.ok) {
		const failure = `${added.stderr}${added.stdout}`;
		// The failure message names this path: the directory belongs to someone else's scene (git only creates one for us on success), so it must not be rolled back.
		if (failure.includes(path)) throw new WorktreeError(`worktree already awaiting review: ${path}`, `已有待验收 worktree：${path}`);
		// On a ref/index lock collision the other party's checkout may already be landing while the loser's stderr mentions only refs and no path:
		// before rolling back, verify whether this scene belongs to someone else, or the winner's checkout and branch get deleted together.
		if (foreignCheckout(repo, path, failure)) {
			throw new WorktreeError(`worktree already awaiting review: ${path}`, `已有待验收 worktree：${path}`);
		}
		rollbackFailedWorktreeAdd(repo, branch, path, start);
		// A leftover branch from an earlier crashed run is the only failure the rollback cannot clear by itself: git refuses
		// `-b <branch>` while `refs/heads/<branch>` exists. This case always has no worktree record (a record fails fast above),
		// so neither `worktree merge` (no checkout to merge) nor `worktree prune` (only clears merged/orphan artifacts) can clear it:
		// name the manual, actually-executable order (inspect -> merge what is worth keeping -> `branch -d` -> `-D` only as a last
		// resort), in both languages, instead of pointing at commands that silently leave the branch in place.
		const leftover = /already exists/i.test(failure) && git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).ok;
		throw new WorktreeError(
			`failed to create worktree: ${failure || path}${leftover ? `; the leftover branch ${branch} has no worktree record, so /steward worktree merge and prune cannot clear it: inspect it with \`git -C ${repo} show-ref refs/heads/${branch}\`, merge or cherry-pick its commits into ${base} first if they are worth keeping, then delete it with \`git -C ${repo} branch -d ${branch}\`; use \`git -C ${repo} branch -D ${branch}\` only after confirming nothing in it is worth keeping, then retry the same task` : ""}`,
			`建 worktree 失败：${failure || path}${leftover ? `；残留分支 ${branch} 没有 worktree 记录，/steward worktree merge 与 prune 都清不掉它：先用 \`git -C ${repo} show-ref refs/heads/${branch}\` 检查，其中若有需要保留的提交，先合并或 cherry-pick 到 ${base}，再执行 \`git -C ${repo} branch -d ${branch}\` 删除；仅在确认该分支没有需要保留的提交后，才用 \`git -C ${repo} branch -D ${branch}\` 强删，然后重试同一任务` : ""}`,
		);
	}
	const record: WorktreeRecord = {
		taskId: input.taskId,
		root: repo,
		stateRoot: anchor,
		path,
		branch,
		base,
		baseCommit: start,
		createdAt: Date.now(),
		...(input.owner !== undefined ? { owner: input.owner } : {}),
		...(input.ownerGeneration !== undefined ? { ownerGeneration: input.ownerGeneration } : {}),
		...(input.department !== undefined ? { department: input.department.trim() } : {}),
		...(input.assigner !== undefined ? { assigner: input.assigner } : {}),
		...(input.kind !== undefined ? { kind: input.kind } : {}),
		...(input.ownerTaskId !== undefined ? { ownerTaskId: input.ownerTaskId } : {}),
		...(isNestedBase && input.kind !== "scratch" ? { parentPath: baseTarget } : {}),
		...(input.parentTaskId !== undefined && input.kind !== "scratch" ? { parentTaskId: input.parentTaskId } : {}),
	};
	let saved: WorktreeRecord;
	try {
		saved = withStateLock(stewardPaths(anchor, teamName), () => {
			// In-lock re-check: during the out-of-lock checkout another assignment of the same taskId may have persisted a registration.
			// The directory cannot serve as the criterion (it is exactly the one just created); only re-check the registration file.
			if (existsSync(recordFile(path))) {
				throw new WorktreeError(`worktree already awaiting review: ${path}`, `已有待验收 worktree：${path}`);
			}
			writeJsonAtomic(recordFile(path), record);
			return record;
		});
	} catch (error) {
		// If the index write fails (e.g. lock busy or disk error) and the registration file never landed, immediately roll back the checkout and branch just created,
		// so no half-finished directory permanently pollutes that taskId.
		if (!existsSync(recordFile(path))) {
			rollbackFailedWorktreeAdd(repo, branch, path, start);
		}
		throw error;
	}
	projectWorktreeNodeModules(repo, saved.path);
	return saved;
}

/**
 * Reviewing the diff/change list starts at: the merge-base of the current baseline branch and HEAD (equivalent to `base...HEAD`).
 * After a department main branch `sync`s up to its superior, the creation-time `baseCommit..HEAD` would also count the superior's merged-in changes as this worktree's changes;
 * merge-base leaves only this worktree's own commits (including conflict-resolution results). Falls back to `baseCommit` when the baseline branch is missing or cannot be computed.
 */
export function reviewBaseOf(record: WorktreeRecord): string | undefined {
	if (record.base && existsSync(record.path)) {
		const ref = `refs/heads/${record.base}`;
		if (probeRef(record.root, ref) === "present") {
			const mergeBase = git(record.path, ["merge-base", ref, "HEAD"]);
			const sha = mergeBase.ok ? mergeBase.stdout.trim() : "";
			if (sha) return sha;
		}
	}
	return record.baseCommit || undefined;
}

/** Tri-state result of probing whether an isolated checkout has commits or working-tree changes. */
export type WorktreeChangeState = "dirty" | "clean" | "unknown";

/**
 * Probe whether the isolated checkout has commits or working-tree changes.
 * Fail-closed: a failed `git status` or a HEAD probe that cannot be compared against `baseCommit` returns "unknown" instead of claiming the worktree is clean.
 */
export function worktreeChangeState(record: WorktreeRecord): WorktreeChangeState {
	const status = git(record.path, ["status", "--porcelain"]);
	if (!status.ok) return "unknown";
	if (status.stdout) return "dirty";
	const head = git(record.path, ["rev-parse", "--verify", "HEAD"]);
	if (!head.ok || !record.baseCommit) return "unknown";
	if (head.stdout.trim() === record.baseCommit) return "clean";
	// After a fast-forward `worktree sync` on a worktree with zero own commits, HEAD moved past the creation-time
	// `baseCommit` while remaining an ancestor of `refs/heads/<base>` (0 commits ahead of baseline).
	if (record.base && probeRef(record.root, `refs/heads/${record.base}`) === "present") {
		const ahead = git(record.path, ["rev-list", "--count", `refs/heads/${record.base}..HEAD`]);
		if (ahead.ok && ahead.stdout.trim() === "0") return "clean";
	}
	return "dirty";
}

/** Whether the isolated checkout has commits or working-tree changes (fail-closed: unknown counts as changed). */
export function hasChanges(record: WorktreeRecord): boolean {
	return worktreeChangeState(record) !== "clean";
}

/** Return the current HEAD commit SHA of a git worktree directory, or `undefined` on error/unborn branch. */
export function headCommitOf(dir: string): string | undefined {
	if (!dir || !existsSync(dir)) return undefined;
	const head = git(dir, ["rev-parse", "--verify", "HEAD"]);
	const sha = head.ok ? head.stdout.trim() : "";
	return sha || undefined;
}

/** Return the current HEAD Git tree SHA (`HEAD^{tree}`) of a git worktree directory, or `undefined` on error. */
export function headTreeOf(dir: string): string | undefined {
	if (!dir || !existsSync(dir)) return undefined;
	const tree = git(dir, ["rev-parse", "--verify", "--quiet", "HEAD^{tree}"]);
	const sha = tree.ok ? tree.stdout.trim() : "";
	return sha || undefined;
}

/** Inspect whether a git worktree directory has uncommitted/untracked project files (excluding `.pi/steward*`). */
export function inspectWorkingTreeDirtiness(dir: string): { ok: boolean; count: number; files: string[] } {
	if (!dir || !existsSync(dir)) return { ok: false, count: 0, files: [] };
	const dirty = dirtyProjectFiles(dir);
	if (!dirty.ok) return { ok: false, count: 0, files: [] };
	return { ok: true, count: dirty.files.length + dirty.more, files: dirty.files };
}

const CONFLICT_MARKER_MAX_BYTES = 4 * 1024 * 1024;
const CONFLICT_START_RE = /^<{7}(?: |\r?$)/m;
const CONFLICT_MID_RE = /^={7}\r?$/m;
const CONFLICT_END_RE = /^>{7}(?: |\r?$)/m;

/**
 * Inspect whether a worktree currently sits in an in-progress merge (`MERGE_HEAD`) and whether any
 * unmerged project file still contains unresolved Git conflict marker triads (`<<<<<<<` / `=======` / `>>>>>>>`).
 */
export function findUnresolvedMergeConflicts(worktreePath: string): {
	pendingMerge: boolean;
	unmergedFiles: string[];
	unresolvedFiles: string[];
} {
	if (!worktreePath || !existsSync(worktreePath)) {
		return { pendingMerge: false, unmergedFiles: [], unresolvedFiles: [] };
	}
	const pending = pendingState(worktreePath);
	if (!pending || pending.kind !== "merge") {
		return { pendingMerge: false, unmergedFiles: [], unresolvedFiles: [] };
	}
	const unresolvedFiles: string[] = [];
	for (const file of pending.conflicting) {
		const abs = join(worktreePath, file);
		if (!existsSync(abs)) continue;
		try {
			const st = lstatSync(abs);
			if (!st.isFile() || st.size > CONFLICT_MARKER_MAX_BYTES) continue;
			const buf = readFileSync(abs);
			// Skip binary files (NUL byte present).
			if (buf.includes(0)) continue;
			const text = buf.toString("utf8");
			if (CONFLICT_START_RE.test(text) && CONFLICT_MID_RE.test(text) && CONFLICT_END_RE.test(text)) {
				unresolvedFiles.push(file);
			}
		} catch {
			// Fail-closed: if we cannot read an unmerged file, treat it as unresolved.
			unresolvedFiles.push(file);
		}
	}
	return { pendingMerge: true, unmergedFiles: pending.conflicting, unresolvedFiles };
}

/**
 * Create a local checkpoint commit on a pipeline-owned shared worktree (`steward/<wfId>`),
 * staging only `PROJECT_PATHS` (never `.pi/steward/` state directories).
 *
 * Also completes an in-progress sync merge (`MERGE_HEAD`) once the worker has resolved all
 * conflict markers in the working tree (workers cannot run `git add`/`git commit` directly).
 *
 * Used when a write step calls `deliver` so downstream write steps validate their `writeScope`
 * incrementally from `step.worktreeStartCommit` while `finish_wf({ merge: true })` still squashes
 * the whole branch cleanly into one commit on the target branch.
 */
export function checkpointWorktreeCommit(
	worktreePath: string,
	message: string,
):
	| { ok: true; committed: boolean; mergeCompleted?: boolean; head?: string }
	| { ok: false; reason: string; reasonZh: string } {
	if (!worktreePath || !existsSync(worktreePath)) {
		return {
			ok: false,
			reason: `worktree directory does not exist: ${worktreePath}`,
			reasonZh: `工作树目录不存在：${worktreePath}`,
		};
	}
	const pending = pendingState(worktreePath);
	if (pending?.kind === "merge") {
		const check = findUnresolvedMergeConflicts(worktreePath);
		if (check.unresolvedFiles.length > 0) {
			const files = check.unresolvedFiles.join(", ");
			return {
				ok: false,
				reason: `cannot complete pending sync merge: unresolved conflict markers remain in ${files}`,
				reasonZh: `无法完成待决的同步合并：以下文件仍存在未解决的冲突标记：${files}`,
			};
		}
		const added = git(worktreePath, ["add", "-A", "--", ...PROJECT_PATHS]);
		if (!added.ok) {
			return {
				ok: false,
				reason: `git add failed while completing merge: ${added.stderr}`,
				reasonZh: `完成合并时 git add 失败：${added.stderr}`,
			};
		}
		// Never commit Steward state directories into the merge commit even if something pre-staged them.
		git(worktreePath, ["reset", "-q", "HEAD", "--", ...STATE_PATHSPECS]);
		const committed = git(worktreePath, ["commit", "--no-edit"]);
		if (!committed.ok) {
			const cleanMsg = redactCommandSecrets(message).replace(/[\r\n]+/g, " ").trim() || "steward: complete sync merge";
			const retry = git(worktreePath, ["commit", "-m", cleanMsg]);
			if (!retry.ok) {
				return {
					ok: false,
					reason: `merge completion commit failed: ${retry.stderr || retry.stdout || committed.stderr || committed.stdout}`,
					reasonZh: `完成合并提交失败：${retry.stderr || retry.stdout || committed.stderr || committed.stdout}`,
				};
			}
		}
		return { ok: true, committed: true, mergeCompleted: true, head: headCommitOf(worktreePath) };
	}
	const status = git(worktreePath, ["status", "--porcelain", "--", ...PROJECT_PATHS]);
	if (!status.ok) {
		return {
			ok: false,
			reason: status.stderr || "cannot read worktree status",
			reasonZh: status.stderr || "读不到 worktree 状态",
		};
	}
	if (!status.stdout.trim()) {
		return { ok: true, committed: false, head: headCommitOf(worktreePath) };
	}
	const added = git(worktreePath, ["add", "-A", "--", ...PROJECT_PATHS]);
	if (!added.ok) {
		return {
			ok: false,
			reason: `git add failed: ${added.stderr}`,
			reasonZh: `git add 失败：${added.stderr}`,
		};
	}
	const cleanMsg = redactCommandSecrets(message).replace(/[\r\n]+/g, " ").trim() || "steward: checkpoint";
	const committed = git(worktreePath, ["commit", "--only", "-m", cleanMsg, "--", ...PROJECT_PATHS]);
	if (!committed.ok) {
		return {
			ok: false,
			reason: `checkpoint commit failed: ${committed.stderr || committed.stdout}`,
			reasonZh: `检查点提交失败：${committed.stderr || committed.stdout}`,
		};
	}
	return { ok: true, committed: true, head: headCommitOf(worktreePath) };
}

/**
 * Whether this task should go through an isolated checkout.
 *
 * Only write tasks held by a worker count: reviewers are read-only, managers have no write/edit,
 * and giving them a worktree only creates a directory to clean up.
 */
export function shouldIsolateTask(input: {
	role: string | undefined;
	onlyWriteTask: boolean;
	hasWriter: boolean;
}): boolean {
	if (input.role !== "worker") return false;
	if (!input.onlyWriteTask) return false;
	return input.hasWriter;
}

/**
 * Merge back to the baseline: first commit the isolated changes as one commit, then merge them into the main directory.
 *
 * On conflict **do not abort**: `git merge` stops, the conflict stays in the main directory, and the caller writes the scene path into the receipt
 * for boss to decide how to resolve. A silent abort would make "the report says done, the branch says otherwise" the norm.
 */
/**
 * List the deliverables blocked by `.gitignore` and therefore absent from this merge commit.
 *
 * They are the other half of the defect: `git add -A -- PROJECT_PATHS` and `commit --only` simply do not see
 * ignored files, `status` is empty too, so the merge succeeds, the worktree is deleted, and reports/logs/dist are all gone.
 *
 * **Receipt information only, never a merge blocker**: every worktree in this repo carries ignored paths such as node_modules, and using
 * `--ignored` as a guard would leave every isolated task uncleanable after acceptance (`removeWorktree` stays as is).
 * List only files inside `PROJECT_PATHS` whose path contains no node_modules and that really exist in the working tree.
 *
 * `ok` must be reported truthfully: silently turning a failed `ls-files` into "no deliverables" equals deciding for the user
 * that "cleanup is safe", which is exactly the gap being fixed.
 */
/** Generated cache files/directories that never count as ignored deliverables. */
const GENERATED_CACHE_DIRS = new Set(["__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".cache"]);

function isGeneratedCacheArtifact(path: string): boolean {
	const segments = path.split("/");
	const name = segments.at(-1) ?? "";
	if (name.endsWith(".pyc") || name.endsWith(".pyo")) return true;
	return segments.some((segment) => GENERATED_CACHE_DIRS.has(segment));
}

export function ignoredArtifacts(dir: string): { ok: boolean; files: string[]; more: number } {
	const listed = git(dir, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", ...PROJECT_PATHS, ...DEPENDENCY_PATHSPECS]);
	if (!listed.ok) return { ok: false, files: [], more: 0 };
	const all = splitNul(listed.stdout)
		.map((path) => path.replace(/\/+$/, "")) // Legacy normalisation of directory paths: strip trailing slashes before the lstat join.
		.filter(
			(path) =>
				!isGeneratedCacheArtifact(path) &&
				!path.split("/").includes("node_modules") &&
				listedPathMayExist(join(dir, path)),
		)
		.sort();
	return { ok: true, files: all.slice(0, IGNORED_DELIVERY_LIMIT), more: Math.max(0, all.length - IGNORED_DELIVERY_LIMIT) };
}

/**
 * With deliverables, or when deliverables cannot be detected at all, the cleanup action must first stand down.
 *
 * The reverse (`ok && files.length === 0`) is the original "clean up once merged" path.
 */
export function shouldKeepWorktree(ignored: { ok: boolean; files: readonly string[] }): boolean {
	return !ignored.ok || ignored.files.length > 0;
}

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

/**
 * Single-source judgement of merge target and strategy: the actual merge, boss tool/runtime prechecks and CLI prechecks must all go through here,
 * so entries do not read `parentPath` or compare raw paths and reach different conclusions (especially old records whose parentPath points at a root alias).
 * The target directory is always canonicalized via canonicalDir (removing duplicate separators/symlinks) before comparing with the canonical root.
 */
export function resolveMergeTarget(
	record: WorktreeRecord,
	options: { targetDir?: string; strategy?: WorktreeMergeStrategy } = {},
): { ok: true; plan: MergeTargetPlan } | { ok: false; reason: string; reasonZh: string } {
	const targetDir = options.targetDir
		? canonicalDir(options.targetDir)
		: record.parentPath
			? canonicalDir(record.parentPath)
			: canonicalDir(record.root);
	const isNested = canonicalDir(targetDir) !== canonicalDir(record.root);
	// Nested department targets always use the three-way --no-ff to keep the baseline; an explicit squash cannot satisfy that and must return
	// before any git add/commit/merge or directory cleanup, so the user is never told "flattened" while it was silently changed to no-ff and the isolated directory already snapshot-committed.
	if (isNested && options.strategy === "squash") {
		return {
			ok: false,
			reason: `nested department targets (${targetDir}) always use a --no-ff three-way merge to preserve sibling branch baselines; squash is not supported. Retry with --no-ff or without a strategy; isolation directory ${record.path} and branch ${record.branch} are untouched.`,
			reasonZh: `嵌套部门目标（${targetDir}）固定使用 --no-ff 三路合并以保住并行兄弟分支基线，不支持 squash。请改用 --no-ff 或省略策略后重试；隔离目录 ${record.path} 与分支 ${record.branch} 均未改动。`,
		};
	}
	return { ok: true, plan: { targetDir, isNested, strategy: isNested ? "no-ff" : (options.strategy ?? "squash") } };
}

/**
 * Read-only target baseline precondition shared by whole-branch merge and department linear merge/preview:
 * the target checkout must exist and sit on the record's baseline branch (never detached/unborn/unverifiable).
 */
export function checkMergeTargetBranch(
	targetDir: string,
	expectedBase: string,
	isNestedTarget: boolean,
): BilingualMessage | undefined {
	const targetLabel = isNestedTarget ? "the parent department worktree" : "the main directory";
	const targetLabelZh = isNestedTarget ? "上级部门工作树" : "主目录";
	// Legacy records can carry an empty baseline: refuse with an explicit missing-baseline message instead of
	// rendering an empty expected branch into the switch-back wording.
	if (!expectedBase.trim()) {
		return {
			en: `${targetLabel} cannot be checked: this worktree has no baseline branch record; check the branch and merge manually first.`,
			zh: `无法校验${targetLabelZh}：该工作树缺少基线分支记录；请先核对分支并手动合并。`,
		};
	}
	if (!existsSync(targetDir)) {
		return {
			en: `${targetLabel} does not exist (${targetDir}); cannot merge back into ${expectedBase}.`,
			zh: `${targetLabelZh}不存在（${targetDir}），无法合并回 ${expectedBase}。`,
		};
	}
	const activeProbe = probeWorktreeBranch(targetDir);
	if (activeProbe.state === "unknown") {
		return {
			en: `cannot verify the branch of ${targetLabel} (${activeProbe.detail}); refusing to merge into a baseline I cannot read.`,
			zh: `无法确认${targetLabelZh}的分支状态（${activeProbe.detailZh}），拒绝合并到无法读取的基线。`,
		};
	}
	if (activeProbe.state === "unborn") {
		return {
			en: `the baseline is ${expectedBase} but ${targetLabel} has no commit yet on ${activeProbe.branch}; commit first before merging.`,
			zh: `基线是 ${expectedBase}，但${targetLabelZh}在 ${activeProbe.branch} 上尚无提交；请先提交再合并。`,
		};
	}
	if (activeProbe.state === "detached") {
		return {
			en: `the baseline is ${expectedBase} but ${targetLabel} is on detached HEAD; switch back to ${expectedBase} before merging.`,
			zh: `基线是 ${expectedBase}，${targetLabelZh}已脱离分支（detached HEAD）；切回 ${expectedBase} 后再合并。`,
		};
	}
	if (activeProbe.branch !== expectedBase) {
		return {
			en: `the baseline is ${expectedBase} but ${targetLabel} is on ${activeProbe.branch}; switch back to ${expectedBase} before merging.`,
			zh: `基线是 ${expectedBase}，${targetLabelZh}当前是 ${activeProbe.branch}；切回 ${expectedBase} 后再合并。`,
		};
	}
	return undefined;
}

export function mergeWorktree(
	record: WorktreeRecord,
	options: {
		/** Default false: refuse to merge when the target directory has uncommitted project changes, avoiding breaking the working tree or polluting change attribution. */
		allowDirtyMain?: boolean;
		/** Optional merge target directory (defaults to `record.parentPath`, otherwise falls back to the root repository `record.root`). */
		targetDir?: string;
		/**
		 * Merge strategy:
		 * - Nested department targets (`isNestedTarget === true`) always use `"no-ff"` three-way merge, protecting in-flight child worktrees and the common-ancestor baseline of `sync`;
		 *   an explicit `"squash"` is rejected before any git/directory change and the scene is kept, never silently downgraded;
		 * - Root main-branch targets (`isNestedTarget === false`) use `"squash"` by default to produce one clean single-parent linear commit (or an explicit `"no-ff"`).
		 * The judgement is given solely by {@link resolveMergeTarget}, sharing its source with the actual precheck.
		 */
		strategy?: WorktreeMergeStrategy;
		/** Optional commit message (generated from the worktree type and `taskId` when omitted). */
		message?: string;
		/**
		 * Non-destructive incremental merge (department main-branch worktrees only): merge committed history from `refs/heads/<branch>`
		 * (or the verified ancestor `commit`) into `targetDir` without staging/committing or removing `record.path`, so active resident managers
		 * and open child worktrees remain untouched (Land-and-Split).
		 */
		keepWorktree?: boolean;
		/**
		 * Optional verified commit SHA/ref on a department branch (implies `keepWorktree: true`): promotes only up to that verified ancestor
		 * commit of `refs/heads/<branch>` instead of merging newer WIP commits on the department branch.
		 */
		commit?: string;
		/**
		 * Batch-only safety option (default `false`): when `true` and a merge leaves conflict markers in a previously clean `targetDir`,
		 * roll back only that failed merge (`git merge --abort` for `--no-ff`, `git reset --merge` for `--squash`) so subsequent
		 * non-conflicting tasks in the same batch can proceed while keeping this task's worktree and branch untouched.
		 */
		abortOnConflict?: boolean;
	} = {},
): {
	ok: boolean;
	commit?: string;
	/** Short SHA of the verified source commit when `options.commit` was explicitly specified. */
	resolvedCommit?: string;
	/** Full source commit SHA that was merged into the target branch. */
	sourceCommit?: string;
	/** Full target commit SHA produced on the target branch when `newCommit === true`. */
	targetCommit?: string;
	/** Full Git tree SHA of the target commit when `newCommit === true`. */
	targetTree?: string;
	/** Target branch name receiving the merge. */
	targetBranch?: string;
	/** Effective strategy applied (`"squash"` or `"no-ff"`). */
	strategy?: WorktreeMergeStrategy;
	/**
	 * Whether this successful merge really produced a new commit:
	 * - squash decides locally ("Is there a staged difference / did a commit really happen") without any extra HEAD read;
	 * - no-ff compares only when a reliable complete OID was read both before and after the merge, otherwise `undefined` (unknown, which affects neither merging nor cleanup);
	 * - `false` only means "no commit this time"; it never implies the branch history is already merged into the target.
	 */
	newCommit?: boolean;
	/**
	 * Number of commits the isolated branch still has uniquely after a successful merge (`base..HEAD`):
	 * - `0`: that branch history is already in the baseline (normal no-ff, already an ancestor, empty branch);
	 * - `> 0`: unique commits remain — squash does not change branch ancestry, so both "zero-commit squash" and "real squash" are greater than 0;
	 * - `undefined`: missing trusted baseline or the query failed (unconfirmed; callers handle conservatively).
	 */
	unmergedCommits?: number;
	reason?: string;
	/** The pre-migration Chinese original of `reason` (the model side takes only `reason`). */
	reasonZh?: string;
	conflicting?: string[];
	/** `true` when `options.abortOnConflict` rolled back a conflicted merge attempt and left `targetDir` clean. */
	conflictAborted?: boolean;
	/** Deliverables blocked by `.gitignore` and absent from the merge commit (never block the merge, only decide whether the scene is kept). */
	ignored?: string[];
	/** How many `ignored` entries exceed the receipt cap. */
	ignoredMore?: number;
	/** Whether deliverable detection itself succeeded; false means "deliverables unknown", never "no deliverables". */
	ignoredOk?: boolean;
} {
	if (isScratchWorktree(record)) {
		return {
			ok: false,
			reason: `refusing to merge experimental scratch worktree ${record.taskId}: scratch worktrees are disposable experiments and cannot be merged directly. Cherry-pick or apply desired changes into the task worktree, or drop the scratch worktree.`,
			reasonZh: `拒绝直接合并实验性 scratch 工作树 ${record.taskId}：实验工作树仅用于临时尝试，不能直接合入主干或部门分支；请将有效改动 cherry-pick / 迁移到任务工作树，或直接 drop 清理该实验工作树。`,
		};
	}
	if (isSnapshotWorktree(record)) {
		return {
			ok: false,
			reason: `refusing to merge integration snapshot ${record.taskId}: snapshots are disposable verification checkouts. Settle/merge the real source workflows via finish_wf({ items, merge: true }) and drop the snapshot when done.`,
			reasonZh: `拒绝合并集成验证快照 ${record.taskId}：快照仅用于合入前验证，不能直接合并；请通过 finish_wf({ items, merge: true }) 合并源工作流，完成后 drop 清理快照。`,
		};
	}
	if (!record.base) {
		return {
			ok: false,
			reason: "the legacy worktree has no baseline record from creation; check the branch and merge manually first.",
			reasonZh: "旧 worktree 缺少创建时的基线记录，请先核对分支并手动合并。",
		};
	}
	const requestedCommit = options.commit?.trim() || undefined;
	const incremental = options.keepWorktree === true || requestedCommit !== undefined;
	if (incremental && !isDepartmentWorktree(record)) {
		return {
			ok: false,
			reason: `incremental merge (keepWorktree/commit) is only supported for department main-branch worktrees; ${record.taskId} is a task worktree.`,
			reasonZh: `增量保留合并（keepWorktree/commit）仅支持部门主分支工作树；${record.taskId} 是普通任务工作树。`,
		};
	}
	if (requestedCommit?.startsWith("-")) {
		return {
			ok: false,
			reason: `invalid commit ref: ${requestedCommit}`,
			reasonZh: `无效的提交引用：${requestedCommit}`,
		};
	}
	const resolved = resolveMergeTarget(record, {
		...(options.targetDir ? { targetDir: options.targetDir } : {}),
		...(options.strategy ? { strategy: options.strategy } : {}),
	});
	// `resolveMergeTarget` already carries the pre-migration Chinese original: pass it through so the `/steward` command
	// path and manual triage do not degrade to English on this target-resolution failure.
	if (!resolved.ok) return { ok: false, reason: resolved.reason, reasonZh: resolved.reasonZh };
	const targetDir = resolved.plan.targetDir;
	const isNestedTarget = resolved.plan.isNested;
	const targetLabel = isNestedTarget ? "the parent department worktree" : "the main directory";
	const targetLabelZh = isNestedTarget ? "上级部门工作树" : "主目录";
	if (!existsSync(targetDir)) {
		return {
			ok: false,
			reason: `${targetLabel} does not exist (${targetDir}); cannot merge back into ${record.base}.`,
			reasonZh: `${targetLabelZh}不存在（${targetDir}），无法合并回 ${record.base}。`,
		};
	}
	// When the target directory sits on an unfinished operation, any git merge only answers vaguely with
	// "Merging is not possible because you have unmerged files." and the user cannot tell which of their steps went wrong.
	// This step must run before branch validation: in a rebase scene the target directory is on detached HEAD, and reporting "switch back to main"
	// first would send the user to `git switch main` and uproot the rebase scene. It also runs before the `git add`/`commit` below,
	// otherwise a second call after abort fails with follow-on errors such as "the isolated directory has already been committed".
	const pending = pendingState(targetDir);
	if (pending) {
		const reason = pendingReason(targetDir, pending, false, undefined, undefined, { en: targetLabel, zh: targetLabelZh });
		return { ok: false, reason: reason.en, reasonZh: reason.zh, conflicting: pending.conflicting };
	}
	const branchRefusal = checkMergeTargetBranch(targetDir, record.base, isNestedTarget);
	if (branchRefusal) {
		return { ok: false, reason: branchRefusal.en, reasonZh: branchRefusal.zh };
	}
	if (!options.allowDirtyMain) {
		const dirty = dirtyProjectFiles(targetDir);
		if (!dirty.ok) {
			return {
				ok: false,
				reason: `cannot read the working tree status of ${targetLabel}; merge aborted to avoid destroying uncommitted changes.`,
				reasonZh: `读不到${targetLabelZh}工作区状态，为避免破坏未提交改动已中止合并。`,
			};
		}
		if (dirty.files.length > 0) {
			const total = dirty.files.length + dirty.more;
			const listed = dirty.files.map((file) => `- ${file}`).join("\n");
			const extra = dirty.more > 0 ? `\n- ... (${dirty.more} more files not listed)` : "";
			const extraZh = dirty.more > 0 ? `\n- ...（另有 ${dirty.more} 个文件未列出）` : "";
			return {
				ok: false,
				reason: `${targetLabel} has uncommitted changes (${total} files); merge refused to avoid destroying the worktree or polluting change attribution. Commit, stash or clean up in ${targetLabel} first, then retry:\n${listed}${extra}`,
				reasonZh: `${targetLabelZh}存在未提交的改动（共 ${total} 个文件），为避免破坏工作区或污染改动归因，已拒绝合并。请先在${targetLabelZh}提交、暂存或清理后再重试：\n${listed}${extraZh}`,
			};
		}
	}
	let mergeRef: string;
	let resolvedCommit: string | undefined;
	let ignored: { files: string[]; more: number; ok: boolean } = { files: [], more: 0, ok: true };
	let committedNow = false;
	// M13: every commit message written to git history (snapshot, squash, no-ff, custom) must be redacted
	// before it reaches git, exactly like checkpointWorktreeCommit.
	const customMsg = options.message ? redactCommandSecrets(options.message).trim() : undefined;
	const snapshotMsg = customMsg || `steward: ${record.taskId}`;

	if (incremental) {
		// Non-destructive incremental merge reads strictly from the shared git object store (`record.root`) and never mutates `record.path`,
		// so active resident managers and open child worktrees stay completely untouched.
		if (!record.branch) {
			return {
				ok: false,
				reason: `cannot incrementally merge ${record.taskId}: department branch record is missing.`,
				reasonZh: `无法增量合并 ${record.taskId}：缺少部门分支记录。`,
			};
		}
		const branchProbe = probeRef(record.root, `refs/heads/${record.branch}`);
		if (branchProbe !== "present") {
			return {
				ok: false,
				reason:
					branchProbe === "absent"
						? `department branch does not exist: ${record.branch}`
						: `cannot verify department branch (the Git query failed): ${record.branch}`,
				reasonZh:
					branchProbe === "absent"
						? `部门分支不存在：${record.branch}`
						: `无法确认部门分支（Git 查询失败）：${record.branch}`,
			};
		}
		if (requestedCommit) {
			const parsed = git(record.root, ["rev-parse", "--verify", "--quiet", `${requestedCommit}^{commit}`]);
			const fullOid = parsed.ok ? parsed.stdout.trim() : "";
			if (!fullOid) {
				return {
					ok: false,
					reason: `cannot resolve commit "${requestedCommit}" in repository ${record.root}.`,
					reasonZh: `无法在仓库 ${record.root} 中解析提交 "${requestedCommit}"。`,
				};
			}
			const isAncestor = git(record.root, ["merge-base", "--is-ancestor", fullOid, `refs/heads/${record.branch}`]);
			if (!isAncestor.ok) {
				return {
					ok: false,
					reason: `commit ${requestedCommit} (${fullOid.slice(0, 8)}) is not an ancestor of department branch ${record.branch}; refusing to merge a commit outside the department branch.`,
					reasonZh: `提交 ${requestedCommit}（${fullOid.slice(0, 8)}）不是部门分支 ${record.branch} 的祖先提交，拒绝合并分支外提交。`,
				};
			}
			mergeRef = fullOid;
			resolvedCommit = fullOid.slice(0, 8);
		} else {
			mergeRef = `refs/heads/${record.branch}`;
		}
		const history = git(record.root, ["log", "--full-history", "-m", "-1", "--format=%H", `refs/heads/${record.base}..${mergeRef}`, "--", ...STATE_PATHSPECS]);
		if (!history.ok) {
			return { ok: false, reason: history.stderr || "cannot read the department commit history", reasonZh: history.stderr || "读不到部门提交历史" };
		}
		if (history.stdout) {
			return {
				ok: false,
				reason: "the selected department commits touch Steward state; merge refused. Clean those commits before merging.",
				reasonZh: "待合入的部门提交含有 Steward 状态文件，已拒绝合并。请先处理这些提交后再合并。",
			};
		}
	} else {
		if (!existsSync(record.path)) {
			return { ok: false, reason: `worktree is gone: ${record.path}`, reasonZh: `worktree 不见了：${record.path}` };
		}
		// The isolated directory itself may sit on an unfinished git operation (a member quit inside the worktree during merge/rebase).
		// Then `git add -A` would stage conflict markers as "resolved", `commit --only` fails, and every retry gets stuck at the same place;
		// recognize the scene and refuse first, touching neither the isolated nor the target directory. This step must run before branch validation: in a rebase scene HEAD is detached anyway.
		const innerPending = pendingState(record.path);
		if (innerPending) {
			const reason = pendingReason(record.path, innerPending, false, undefined, undefined, {
				en: "the isolation directory",
				zh: "隔离目录",
			});
			return { ok: false, reason: reason.en, reasonZh: reason.zh };
		}
		const identity = resolveWorktreeBranchIdentity(record);
		if (!identity.ok) return { ok: false, reason: identity.reason, reasonZh: identity.reasonZh };
		const effectiveBranch = identity.branch;
		// --no-ff drags in the branch history even if the state file was deleted later.
		const history = git(record.path, ["log", "--full-history", "-m", "-1", "--format=%H", `refs/heads/${record.base}..HEAD`, "--", ...STATE_PATHSPECS]);
		if (!history.ok) {
			return { ok: false, reason: history.stderr || "cannot read the worktree commit history", reasonZh: history.stderr || "读不到 worktree 提交历史" };
		}
		if (history.stdout) {
			return {
				ok: false,
				reason: "the branch contains commits that touch Steward state; the worktree was kept. Handle those commits before merging.",
				reasonZh: "分支含有 Steward 状态的提交，已保留工作树。请处理这些提交后再合并。",
			};
		}
		// Record ignored deliverables first: add/commit cannot see them, and once the worktree is deleted after merging they are gone forever.
		ignored = ignoredArtifacts(record.path);
		const status = git(record.path, ["status", "--porcelain", "--", ...PROJECT_PATHS]);
		if (!status.ok) {
			return { ok: false, reason: status.stderr || "cannot read worktree status", reasonZh: status.stderr || "读不到 worktree 状态" };
		}
		if (status.stdout) {
			const added = git(record.path, ["add", "-A", "--", ...PROJECT_PATHS]);
			if (!added.ok) {
				return { ok: false, reason: `git add failed: ${added.stderr}`, reasonZh: `git add 失败：${added.stderr}` };
			}
			const committed = git(record.path, ["commit", "--only", "-m", snapshotMsg, "--", ...PROJECT_PATHS]);
			if (!committed.ok) {
				return {
					ok: false,
					reason: `commit failed: ${committed.stderr || committed.stdout}`,
					reasonZh: `提交失败：${committed.stderr || committed.stdout}`,
				};
			}
			committedNow = true;
		}
		mergeRef = `refs/heads/${effectiveBranch}`;
	}
	if (currentBranch(targetDir) !== record.base) {
		return {
			ok: false,
			reason: `${targetLabel} has switched branches; return to ${record.base} before merging.`,
			reasonZh: `${targetLabelZh}已切换分支，请回到 ${record.base} 再合并。`,
		};
	}
	const effectiveStrategy: WorktreeMergeStrategy = resolved.plan.strategy;
	const sourceCommitRes = git(record.root, ["rev-parse", "--verify", "--quiet", `${mergeRef}^{commit}`]);
	const sourceCommitFull = sourceCommitRes.ok ? sourceCommitRes.stdout.trim() || undefined : undefined;
	const defaultNoFfMsg = `steward: merge ${record.taskId}`;
	const defaultSquashMsg =
		record.kind === "department" && record.department
			? `steward(${record.department}): merge the "${record.department}" department result (${record.taskId})`
			: `steward: ${record.taskId}`;
	const baseCommitMessage = redactCommandSecrets(customMsg || (effectiveStrategy === "squash" ? defaultSquashMsg : defaultNoFfMsg));
	const trailerPattern = /(?:^|\n)Steward-Unit:\s*\S+/;
	// Tag non-department task/workflow merges landing on a nested department branch so each first-parent
	// merge commit carries a durable unit identity (`wf-*`) for linear/selective Boss delivery.
	const commitMessage =
		isNestedTarget && !isDepartmentWorktree(record) && effectiveStrategy === "no-ff" && !trailerPattern.test(baseCommitMessage)
			? `${baseCommitMessage}\n\nSteward-Unit: ${record.taskId}`
			: baseCommitMessage;
	// Whether squash really happened is decided entirely by locally visible state (staged difference / commit exit code); only no-ff needs a full OID comparison before and after.
	// Reading HEAD is only for display and the no-ff comparison; an unreadable HEAD never blocks the merge and takes no part in the squash judgement.
	const preOid = effectiveStrategy === "no-ff"
		? (() => {
				const headBefore = git(targetDir, ["rev-parse", "HEAD"]);
				return headBefore.ok ? headBefore.stdout.trim() : undefined;
			})()
		: undefined;
	// Commits the isolated branch still has uniquely after the merge: lets callers distinguish "the branch was empty/already merged" from "unique history remains, such as empty commits or net-zero changes".
	// squash never makes branch commits ancestors of the baseline, so this must be queried again after the merge and cannot reuse the pre-merge value.
	const unmergedCommits = (): number | undefined =>
		incremental
			? countAheadCommits(record.root, record, `refs/heads/${record.branch}`)
			: countAheadCommits(record.path, record, "HEAD");

	if (effectiveStrategy === "squash") {
		const squashed = git(targetDir, ["merge", "--squash", mergeRef]);
		if (squashed.ok) {
			// Look only at project paths: `.pi/steward/*` pre-staged in the main directory is excluded by dirtyProjectFiles,
			// and judging "anything staged" over the whole index would drag state files the user never meant to commit into the squash commit.
			const hasStaged = !git(targetDir, ["diff", "--cached", "--quiet", "--", ...PROJECT_PATHS]).ok;
			if (!hasStaged) {
				const squashMsgPath = git(targetDir, ["rev-parse", "--git-path", "SQUASH_MSG"]);
				if (squashMsgPath.ok && squashMsgPath.stdout.trim()) {
					rmSync(resolve(targetDir, squashMsgPath.stdout.trim()), { force: true });
				}
				const sha = git(targetDir, ["rev-parse", "--short", "HEAD"]);
				return {
					ok: true,
					commit: sha.stdout || undefined,
					...(resolvedCommit ? { resolvedCommit } : {}),
					newCommit: false,
					unmergedCommits: unmergedCommits(),
					ignored: ignored.files,
					ignoredMore: ignored.more,
					ignoredOk: ignored.ok,
				};
			}
			const committed = git(targetDir, ["commit", "--only", "-m", commitMessage, "--", ...PROJECT_PATHS]);
			if (committed.ok) {
				const sha = git(targetDir, ["rev-parse", "--short", "HEAD"]);
				const headAfter = git(targetDir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
				const targetCommitFull = headAfter.ok ? headAfter.stdout.trim() || undefined : undefined;
				const targetTreeFull = headTreeOf(targetDir);
				return {
					ok: true,
					commit: sha.stdout || undefined,
					...(resolvedCommit ? { resolvedCommit } : {}),
					...(sourceCommitFull ? { sourceCommit: sourceCommitFull } : {}),
					...(targetCommitFull ? { targetCommit: targetCommitFull } : {}),
					...(targetTreeFull ? { targetTree: targetTreeFull } : {}),
					targetBranch: record.base,
					strategy: effectiveStrategy,
					newCommit: true,
					unmergedCommits: unmergedCommits(),
					ignored: ignored.files,
					ignoredMore: ignored.more,
					ignoredOk: ignored.ok,
				};
			}
			git(targetDir, ["reset", "--merge"]);
			return { ok: false, reason: (committed.stderr || committed.stdout || "squash commit failed").trim(), conflicting: [] };
		}
		const after = pendingState(targetDir);
		if (after) {
			const detail = (squashed.stderr || squashed.stdout || "merge failed").trim();
			if (options.abortOnConflict === true) {
				git(targetDir, ["reset", "--merge"]);
				const squashMsgPath = git(targetDir, ["rev-parse", "--git-path", "SQUASH_MSG"]);
				if (squashMsgPath.ok && squashMsgPath.stdout.trim()) {
					rmSync(resolve(targetDir, squashMsgPath.stdout.trim()), { force: true });
				}
				if (!pendingState(targetDir)) {
					const filesNote = after.conflicting.length > 0 ? ` (${after.conflicting.join(", ")})` : "";
					return {
						ok: false,
						conflictAborted: true,
						reason: `merge conflict in ${targetLabel}${filesNote}; rolled back this batch attempt cleanly so non-conflicting siblings can proceed (task branch ${record.branch} and worktree ${record.path} kept intact).\nraw output: ${detail}`,
						reasonZh: `在 ${targetLabelZh} 发生合并冲突${filesNote}；批量模式下已干净回滚本次冲突尝试以便继续合并其他无冲突任务（任务分支 ${record.branch} 与 worktree ${record.path} 原样保留）。\n原始信息：${detail}`,
						conflicting: after.conflicting,
					};
				}
			}
			return {
				ok: false,
				...pendingReasonPair(targetDir, after, true, detail, { taskId: record.taskId, committed: committedNow, message: snapshotMsg }, {
					en: targetLabel,
					zh: targetLabelZh,
				}),
				conflicting: after.conflicting,
			};
		}
		return { ok: false, reason: (squashed.stderr || squashed.stdout || "merge failed").trim(), conflicting: [] };
	}

	const merged = git(targetDir, ["merge", "--no-ff", "-m", commitMessage, mergeRef]);
	if (merged.ok) {
		const sha = git(targetDir, ["rev-parse", "--short", "HEAD"]);
		// Only conclude when a complete OID was read both before and after; any unreadable state (e.g. a corrupt repo) means "unknown".
		const headAfter = git(targetDir, ["rev-parse", "HEAD"]);
		const afterOid = headAfter.ok ? headAfter.stdout.trim() : undefined;
		const newCommit = preOid && afterOid ? afterOid !== preOid : undefined;
		const targetTreeFull = newCommit ? headTreeOf(targetDir) : undefined;
		return {
			ok: true,
			commit: sha.stdout || undefined,
			...(resolvedCommit ? { resolvedCommit } : {}),
			...(sourceCommitFull ? { sourceCommit: sourceCommitFull } : {}),
			...(afterOid && newCommit ? { targetCommit: afterOid } : {}),
			...(targetTreeFull ? { targetTree: targetTreeFull } : {}),
			targetBranch: record.base,
			strategy: effectiveStrategy,
			newCommit,
			unmergedCommits: unmergedCommits(),
			ignored: ignored.files,
			ignoredMore: ignored.more,
			ignoredOk: ignored.ok,
		};
	}
	// Failure is not necessarily a conflict: a dirty working tree, hooks, permissions and git config all make merge exit.
	// Judge first by **the scene actually left behind**: only a real MERGE_HEAD / unmerged entries justify "conflict this time",
	// and everything else passes git's original output through (home-grown wording sends the user the wrong way).
	const after = pendingState(targetDir);
	if (after) {
		const detail = (merged.stderr || merged.stdout || "merge failed").trim();
		if (options.abortOnConflict === true) {
			git(targetDir, after.kind === "merge" ? ["merge", "--abort"] : ["reset", "--merge"]);
			if (!pendingState(targetDir)) {
				const filesNote = after.conflicting.length > 0 ? ` (${after.conflicting.join(", ")})` : "";
				return {
					ok: false,
					conflictAborted: true,
					reason: `merge conflict in ${targetLabel}${filesNote}; rolled back this batch attempt cleanly so non-conflicting siblings can proceed (task branch ${record.branch} and worktree ${record.path} kept intact).\nraw output: ${detail}`,
					reasonZh: `在 ${targetLabelZh} 发生合并冲突${filesNote}；批量模式下已干净回滚本次冲突尝试以便继续合并其他无冲突任务（任务分支 ${record.branch} 与 worktree ${record.path} 原样保留）。\n原始信息：${detail}`,
					conflicting: after.conflicting,
				};
			}
		}
		return {
			ok: false,
			...pendingReasonPair(targetDir, after, true, detail, { taskId: record.taskId, committed: committedNow, message: snapshotMsg }, {
					en: targetLabel,
					zh: targetLabelZh,
				}),
			conflicting: after.conflicting,
		};
	}
	return { ok: false, reason: (merged.stderr || merged.stdout || "merge failed").trim(), conflicting: [] };
}

/**
 * Merge the latest commits of the superior baseline branch into the current isolated/department worktree (`worktree sync`):
 * - When `options.autoCheckpoint` is enabled, any dirty project files are first saved in a local checkpoint commit;
 * - When the superior branch is already an ancestor of the current branch, return `alreadyUpToDate: true` directly;
 * - On conflict, either abort cleanly (`options.abortOnConflict: true`) or keep conflict markers in `record.path`
 *   for resolution (`conflictKept: true`).
 */
export function syncWorktree(
	record: WorktreeRecord,
	options: {
		fromBranch?: string;
		allowDirty?: boolean;
		abortOnConflict?: boolean;
		autoCheckpoint?: boolean;
		checkpointMessage?: string;
	} = {},
): {
	ok: boolean;
	alreadyUpToDate?: boolean;
	commit?: string;
	fromBranch?: string;
	fromCommit?: string;
	checkpointed?: boolean;
	reason?: string;
	/** The pre-migration Chinese original of `reason` (the model side takes only `reason`). */
	reasonZh?: string;
	conflicting?: string[];
	/** `true` when `options.abortOnConflict` rolled back a conflicted merge attempt and left `record.path` clean. */
	conflictAborted?: boolean;
	/** `true` when conflict markers + `MERGE_HEAD` were kept in `record.path` for resolution. */
	conflictKept?: boolean;
} {
	const fromBranch = (options.fromBranch ?? record.base).trim();
	if (!fromBranch) {
		return { ok: false, reason: "the upstream baseline branch name is missing; cannot run sync.", reasonZh: "缺少上级基线分支名，无法执行 sync。" };
	}
	if (!existsSync(record.path)) {
		return { ok: false, reason: `worktree is gone: ${record.path}`, reasonZh: `worktree 不见了：${record.path}` };
	}
	const innerPending = pendingState(record.path);
	if (innerPending) {
		return {
			ok: false,
			fromBranch,
			...pendingReasonPair(record.path, innerPending, false, undefined, undefined, {
				en: "the current worktree",
				zh: "当前工作树",
			}),
			conflicting: innerPending.conflicting,
		};
	}
	const identity = resolveWorktreeBranchIdentity(record);
	if (!identity.ok) return { ok: false, fromBranch, reason: identity.reason, reasonZh: identity.reasonZh };
	const fromProbe = probeRef(record.root, `refs/heads/${fromBranch}`);
	if (fromProbe !== "present") {
		return {
			ok: false,
			fromBranch,
			reason:
				fromProbe === "absent"
					? `the upstream baseline branch does not exist: ${fromBranch}`
					: `cannot verify the upstream baseline branch (the Git query failed): ${fromBranch}`,
			reasonZh:
				fromProbe === "absent"
					? `上级基线分支不存在：${fromBranch}`
					: `无法确认上级基线分支（Git 查询失败）：${fromBranch}`,
		};
	}
	let checkpointed = false;
	if (options.autoCheckpoint) {
		const dirty = dirtyProjectFiles(record.path);
		if (!dirty.ok) {
			return {
				ok: false,
				fromBranch,
				reason: "cannot read the current worktree status; sync aborted to avoid overwriting uncommitted changes.",
				reasonZh: "读不到当前工作树状态，为避免覆盖未提交改动已中止 sync。",
			};
		}
		if (dirty.files.length > 0) {
			const cp = checkpointWorktreeCommit(
				record.path,
				options.checkpointMessage ?? `steward(${record.taskId}/pre-sync): checkpoint before sync`,
			);
			if (!cp.ok) {
				return { ok: false, fromBranch, reason: cp.reason, reasonZh: cp.reasonZh };
			}
			checkpointed = cp.committed;
		}
	} else if (!options.allowDirty) {
		const dirty = dirtyProjectFiles(record.path);
		if (!dirty.ok) {
			return {
				ok: false,
				fromBranch,
				reason: "cannot read the current worktree status; sync aborted to avoid overwriting uncommitted changes.",
				reasonZh: "读不到当前工作树状态，为避免覆盖未提交改动已中止 sync。",
			};
		}
		if (dirty.files.length > 0) {
			const total = dirty.files.length + dirty.more;
			const listed = dirty.files.map((file) => `- ${file}`).join("\n");
			const extra = dirty.more > 0 ? `\n- ... (${dirty.more} more files not listed)` : "";
			const extraZh = dirty.more > 0 ? `\n- ...（另有 ${dirty.more} 个文件未列出）` : "";
			return {
				ok: false,
				fromBranch,
				reason: `the current worktree has uncommitted changes (${total} files); commit or clean up first, then run sync:\n${listed}${extra}`,
				reasonZh: `当前工作树存在未提交改动（共 ${total} 个文件），请先提交或清理后再执行 sync：\n${listed}${extraZh}`,
			};
		}
	}
	const fromShaRes = git(record.root, ["rev-parse", "--short", `refs/heads/${fromBranch}`]);
	const fromCommit = fromShaRes.ok && fromShaRes.stdout.trim() ? fromShaRes.stdout.trim() : undefined;
	if (git(record.path, ["merge-base", "--is-ancestor", `refs/heads/${fromBranch}`, "HEAD"]).ok) {
		const sha = git(record.path, ["rev-parse", "--short", "HEAD"]);
		return {
			ok: true,
			alreadyUpToDate: true,
			fromBranch,
			...(fromCommit ? { fromCommit } : {}),
			...(checkpointed ? { checkpointed: true } : {}),
			commit: sha.stdout || undefined,
		};
	}
	const synced = git(record.path, [
		"merge",
		"--no-edit",
		"-m",
		`steward: sync ${record.taskId} from ${fromBranch}`,
		`refs/heads/${fromBranch}`,
	]);
	if (synced.ok) {
		try {
			projectWorktreeNodeModules(record.root, record.path);
		} catch {
			// Best-effort dependency projection refresh; never fail a completed git sync.
		}
		const sha = git(record.path, ["rev-parse", "--short", "HEAD"]);
		return {
			ok: true,
			alreadyUpToDate: false,
			fromBranch,
			...(fromCommit ? { fromCommit } : {}),
			...(checkpointed ? { checkpointed: true } : {}),
			commit: sha.stdout || undefined,
		};
	}
	const after = pendingState(record.path);
	if (after) {
		const detail = (synced.stderr || synced.stdout || "sync failed").trim();
		if (options.abortOnConflict === true) {
			git(record.path, after.kind === "merge" ? ["merge", "--abort"] : ["reset", "--merge"]);
			if (!pendingState(record.path)) {
				const filesNote = after.conflicting.length > 0 ? ` (${after.conflicting.join(", ")})` : "";
				return {
					ok: false,
					fromBranch,
					...(fromCommit ? { fromCommit } : {}),
					...(checkpointed ? { checkpointed: true } : {}),
					conflictAborted: true,
					conflicting: after.conflicting,
					reason: `sync conflict against ${fromBranch}${filesNote}; rolled back cleanly so the worktree stays at its pre-sync state.\nraw output: ${detail}`,
					reasonZh: `与基线 ${fromBranch} 同步发生冲突${filesNote}；已干净回滚，工作树保持同步前状态。\n原始信息：${detail}`,
				};
			}
		}
		return {
			ok: false,
			fromBranch,
			...(fromCommit ? { fromCommit } : {}),
			...(checkpointed ? { checkpointed: true } : {}),
			conflictKept: true,
			...pendingReasonPair(record.path, after, true, detail, undefined, {
				en: "the current worktree",
				zh: "当前工作树",
			}),
			conflicting: after.conflicting,
		};
	}
	return {
		ok: false,
		fromBranch,
		...(fromCommit ? { fromCommit } : {}),
		...(checkpointed ? { checkpointed: true } : {}),
		reason: (synced.stderr || synced.stdout || "sync failed").trim(),
		conflicting: [],
	};
}

/**
 * Cleanly abort an in-progress sync merge (`MERGE_HEAD`) inside a worktree and restore its pre-sync commit.
 */
export function abortWorktreeSync(record: WorktreeRecord): {
	ok: boolean;
	commit?: string;
	fromBranch?: string;
	reason?: string;
	reasonZh?: string;
} {
	const fromBranch = record.base.trim() || undefined;
	if (!existsSync(record.path)) {
		return { ok: false, fromBranch, reason: `worktree is gone: ${record.path}`, reasonZh: `worktree 不见了：${record.path}` };
	}
	const pending = pendingState(record.path);
	if (!pending || pending.kind !== "merge") {
		return {
			ok: false,
			fromBranch,
			reason: "no in-progress sync merge to abort in this worktree.",
			reasonZh: "当前工作树没有进行中的同步合并可中止。",
		};
	}
	const aborted = git(record.path, ["merge", "--abort"]);
	if (!aborted.ok || pendingState(record.path)) {
		const detail = (aborted.stderr || aborted.stdout || "git merge --abort failed").trim();
		return {
			ok: false,
			fromBranch,
			reason: `failed to abort pending merge: ${detail}`,
			reasonZh: `中止待决合并失败：${detail}`,
		};
	}
	const sha = git(record.path, ["rev-parse", "--short", "HEAD"]);
	return { ok: true, fromBranch, commit: sha.stdout || undefined };
}

/**
 * Delete the isolation-time temporary branch.
 *
 * When the isolated directory was removed by an abnormal exit or manually while the `.git/worktrees` registration remains, `git branch -D` keeps answering
 * "cannot delete branch ... used by worktree". Remove only the "target" missing registration first, then retry.
 * Never use `git worktree prune`: it would clear unrelated missing registrations too; `git worktree remove`
 * can remove exactly that registration even when the directory is missing. Report truthfully if it still fails (it may really be held by a live worktree).
 */
function deleteWorktreeBranch(
	root: string,
	branch: string,
	checkoutPath: string,
): { ok: boolean; reason?: string; reasonZh?: string } {
	const branchProbe = probeRef(root, `refs/heads/${branch}`);
	if (branchProbe === "absent") return { ok: true };
	if (branchProbe === "unknown") {
		return {
			ok: false,
			reason: `cannot verify whether branch ${branch} still exists; keeping it (the Git query failed)`,
			reasonZh: `无法确认分支 ${branch} 是否仍存在（Git 查询失败），保守保留`,
		};
	}
	const deleted = git(root, ["branch", "-D", branch]);
	if (deleted.ok) return { ok: true };
		// Remove the registration only for a target that is **really missing**; while the directory exists, report the occupancy to the caller and never delete a live worktree.
	if (!existsSync(checkoutPath)) git(root, ["worktree", "remove", "--force", checkoutPath]);
	const retried = git(root, ["branch", "-D", branch]);
	return retried.ok
		? { ok: true }
		: { ok: false, reason: retried.stderr || deleted.stderr || "branch delete failed", reasonZh: retried.stderr || deleted.stderr || "分支删除失败" };
}

/** Clean up after a successful merge or an explicit drop; any failure keeps the task index for retry. */
export function removeWorktree(
	record: WorktreeRecord,
	options: { force?: boolean; teamName?: string } = {},
): { ok: boolean; reason?: string; reasonZh?: string } {
	const force = options.force === true;
	// A removable member scene must still resolve inside `members/`: otherwise the `rmSync` fallback below follows the symlink and deletes an outside directory.
	try {
		assertMemberWorktreeInside(stewardRoot(record.stateRoot ?? record.root, options.teamName), record.path, "remove");
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const messageZh = error instanceof WorktreeError ? error.messageZh : message;
		return { ok: false, reason: message, reasonZh: messageZh };
	}
	// Compare after normalization: raw string equality does not imply different repositories under symlinked worktrees or macOS /var→/private/var,
	// and a bare comparison would report a normal worktree as "actual branch differs from the record" and refuse deletion. Same criterion as mergeWorktree/dropWorktree.
	// Take realpath first (resolvable only while the directory still exists); it is still needed afterwards to derive the task index file.
	const canonicalPath = canonicalDir(record.path);
	if (!force && record.branch && existsSync(record.path)) {
		const identity = resolveWorktreeBranchIdentity(record);
		if (!identity.ok) return { ok: false, reason: identity.reason, reasonZh: identity.reasonZh };
	}
	if (existsSync(record.path)) {
		const removed = git(record.root, ["worktree", "remove", "--force", record.path]);
		if (!removed.ok && existsSync(record.path)) {
			const registered = git(record.root, ["worktree", "list", "--porcelain", "-z"]).stdout
				.split("\0\0")
				.some((entry) => {
					const line = entry.split("\0")[0] ?? "";
					if (!line.startsWith("worktree ")) return false;
						// git may record the registration path in its raw form (symlink entry point, separator differences); always normalize before comparing.
					return canonicalDir(line.slice("worktree ".length)) === canonicalDir(record.path);
				});
			if (!registered || force) {
				try {
					rmSync(record.path, { recursive: true, force: true });
						// Likewise remove only the target registration: `worktree prune` would clear unrelated missing registrations too.
					git(record.root, ["worktree", "remove", "--force", record.path]);
				} catch (error) {
					return { ok: false, reason: (error as Error).message };
				}
			} else {
				return {
					ok: false,
					reason: removed.stderr || "git worktree remove failed",
					reasonZh: removed.stderr || "worktree remove 失败",
				};
			}
		}
	} else {
		// The directory may have been deleted manually while the `.git/worktrees/<name>` registration remains: clear that missing registration even if the branch is already gone,
		// otherwise a later same-name rebuild fails in `git worktree add` with a registration conflict. Only the current path is touched, never unrelated registrations.
		git(record.root, ["worktree", "remove", "--force", record.path]);
	}
	// Delete only isolation-time temporary branches (default team `steward/`, named teams `steward-team/<team>/`); never delete the user's trunk or feature branches.
	if (record.branch && isWorktreeBranch(record.branch, options.teamName)) {
		const deleted = deleteWorktreeBranch(record.root, record.branch, record.path);
		if (!deleted.ok) {
			return { ok: false, reason: deleted.reason ?? "branch delete failed", reasonZh: deleted.reasonZh ?? "分支删除失败" };
		}
	}
	try {
		// `recordFile` is derived from the record path's directory depth (`<state>/worktrees/<slug>` → `<state>/worktree-index/<slug>.json`):
		// a symlink component in the record derives a different place, so run realpath as well to guarantee the registration is cleared.
		for (const candidate of new Set([record.path, canonicalPath])) {
			rmSync(recordFile(candidate, record.taskId), { force: true });
		}
		return { ok: true };
	} catch (error) {
		return { ok: false, reason: (error as Error).message };
	}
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

/**
 * Clean up leftover worktree-index files that are corrupt or lost their checkout, plus orphan directories outside a git repo.
 *
 * Every failed Git probe keeps the affected artifact and is returned as a structured `probeFailures` entry: this function never deletes data it could not verify,
 * but it also does not abort here, so the coordinator can decide how to report the failure through its public result.
 */
export function pruneStaleWorktreeArtifactsDetailed(dir: string, teamName: string = DEFAULT_TEAM): WorktreeArtifactPruneResult {
	const repo = probeRepo(dir);
	if (repo.state === "unknown") {
		return {
			removed: 0,
			probeFailures: [
				{
					scope: "repository",
					detail: `cannot verify the Git state of ${dir}; keeping every worktree artifact (${repo.detail})`,
					detailZh: `无法确认 ${dir} 的 Git 状态，已保守保留全部工作树产物（${repo.detail}）`,
				},
			],
		};
	}
	const root = repo.state === "repo" ? repo.root : dir;
	const isGit = repo.state === "repo";
	let pruned = 0;
	const probeFailures: WorktreeProbeFailure[] = [];
	const states = candidateStateDirs(dir, teamName);
	for (const state of states) {
		const indexDir = join(state, "worktree-index");
		if (existsSync(indexDir)) {
			for (const entry of readdirSync(indexDir)) {
				const stem = entry.endsWith(".json") ? entry.slice(0, -5) : entry;
				let recordedCheckout: string | undefined;
				try {
					// Non-blocking read: a FIFO/special placeholder in the index directory is treated as a corrupt entry.
					const text = readRegularFileSync(join(indexDir, entry));
					if (text === undefined) continue;
					const parsed = JSON.parse(text) as { path?: unknown };
					if (typeof parsed.path === "string" && parsed.path.trim() && pathWithinState(state, parsed.path)) {
						recordedCheckout = parsed.path;
					}
				} catch {
					// Corrupt index falls back to filesystem scan by stem.
				}
				if ((recordedCheckout && existsSync(recordedCheckout)) || hasCheckoutInState(state, stem)) continue;
				// The checkout is gone but the temporary branch remains: the index is the only clue between taskId/baseline and the leftover branch, and deleting it turns
				// unmerged commits into orphan branches invisible to list/show/drop (and rebuilding the same name hits the branch again). Only once the branch is really deleted
				// (drop/merge wrap-up) does the next cleanup reclaim the index.
				if (isGit) {
					const refState = probeRef(root, `refs/heads/${worktreeBranch(stem, teamName)}`);
					// A failed query means the branch may still exist: keep the index (it is the only clue to the unmerged commits) and report, never delete it.
					if (refState === "unknown") {
						probeFailures.push({
							scope: "worktree-index",
							subject: stem,
							detail: `cannot verify refs/heads/${worktreeBranch(stem, teamName)}; kept its index because the Git query failed`,
							detailZh: `无法确认 refs/heads/${worktreeBranch(stem, teamName)}，Git 查询失败，已保守保留其索引`,
						});
						continue;
					}
					if (refState === "present") continue;
				}
				try {
					rmSync(join(indexDir, entry), { recursive: true, force: true });
					pruned += 1;
				} catch (error) {
					probeFailures.push({
						scope: "worktree-artifacts",
						subject: stem,
						detail: `cannot remove stale worktree index ${join(indexDir, entry)} (${(error as Error).message})`,
						detailZh: `无法删除陈旧工作树索引 ${join(indexDir, entry)}（${(error as Error).message}）`,
					});
				}
			}
		}
		const pruneWorktreeContainer = (containerDir: string, filterEntry?: (entry: string) => boolean) => {
			if (!existsSync(containerDir)) return;
			for (const entry of readdirSync(containerDir)) {
				if (filterEntry && !filterEntry(entry)) continue;
				const claim = isClaimArtifactName(entry);
				const target = join(containerDir, entry);
				// In a git repo, checkout directories are handled by the worktree registration logic;
				// reclaim placeholder leftovers and stray non-directory files (which loadWorktrees skips)
				// so they cannot deadlock worktreeArtifacts() during --force cleanup.
				if (isGit && !claim) {
					const stat = lstatSync(target, { throwIfNoEntry: false });
					if (!stat || stat.isDirectory()) continue;
					try {
						rmSync(target, { force: true });
						pruned += 1;
					} catch (error) {
						probeFailures.push({
							scope: "worktree-artifacts",
							subject: entry,
							detail: `cannot remove stale worktree artifact ${target} (${(error as Error).message})`,
							detailZh: `无法删除陈旧工作树产物 ${target}（${(error as Error).message}）`,
						});
					}
					continue;
				}
				// Live holders' placeholders are never touched; only stale/gone ones (crash leftovers, PID reuse, an EISDIR created as a directory) are reclaimed.
				// Judging itself may throw (EACCES): one unreadable entry must not abort the whole cleanup round, let alone leave drop --force /
				// the coordinator's wrap-up halfway; skip it and keep reclaiming the rest.
				if (claim) {
					// Judging and reclaiming must each be atomic: between judgement and rm the original holder may have released it and someone may have
					// created a live placeholder with `wx` immediately; a direct `rmSync` would delete the fresh live placeholder (both processes entering `git worktree add`).
					// This reuses claimWorktree's takeover steps: remember the fingerprint of the judged one, rename to an exclusive name,
					// and delete only if what was moved is still it; otherwise put it back atomically with a hard link (EEXIST yields it).
					let judged: { raw: string; ino: number } | null;
					let verdict: "live" | "stale" | "gone";
					try {
						judged = claimIdentity(target);
						verdict = claimVerdict(target);
					} catch {
						continue;
					}
					if (verdict === "live") continue;
					const seized = `${target}.pruned.${process.pid}`;
					// Unit tests use it to widen the "judged to act" window so a third party can rebuild a live placeholder meanwhile (see worktree.mjs).
					const delayMs = Number(process.env.PI_STEWARD_TEST_PRUNE_DELAY_MS ?? 0);
					if (delayMs > 0) sleepSync(delayMs);
					try {
						renameSync(target, seized);
					} catch {
						// Someone seized or deleted it first: do not touch, the round is over.
						continue;
					}
					// `judged` can only be null for a non-regular leftover (a directory or a FIFO created at the placeholder name); then claim by the entry itself.
					const stillOurs = judged === null ? claimIsNonRegular(seized) : sameClaim(seized, judged);
					if (!stillOurs) {
						try {
							linkSync(seized, target);
							rmSync(seized, { force: true });
						} catch {
							// A failed put-back leaves only a seized leftover (reclaimed by fingerprint on the next prune), never touching the third party's live placeholder.
						}
						continue;
					}
					try {
						rmSync(seized, { recursive: true, force: true });
						pruned += 1;
					} catch (error) {
						probeFailures.push({
							scope: "worktree-artifacts",
							subject: entry,
							detail: `cannot remove stale worktree claim ${seized} (${(error as Error).message})`,
							detailZh: `无法删除陈旧工作树占位 ${seized}（${(error as Error).message}）`,
						});
					}
					continue;
				}
				try {
					rmSync(target, { recursive: true, force: true });
					pruned += 1;
				} catch (error) {
					probeFailures.push({
						scope: "worktree-artifacts",
						subject: entry,
						detail: `cannot remove stale worktree directory ${target} (${(error as Error).message})`,
						detailZh: `无法删除陈旧工作树目录 ${target}（${(error as Error).message}）`,
					});
				}
			}
		};
		pruneWorktreeContainer(join(state, "worktrees"));
		const membersDir = join(state, "members");
		if (existsSync(membersDir)) {
			for (const memberEntry of readdirSync(membersDir, { withFileTypes: true })) {
				if (!memberEntry.isDirectory()) continue;
				pruneWorktreeContainer(join(membersDir, memberEntry.name, "worktrees"));
			}
		}
		const deptsDir = join(state, "departments");
		if (existsSync(deptsDir)) {
			for (const deptEntry of readdirSync(deptsDir, { withFileTypes: true })) {
				if (!deptEntry.isDirectory()) continue;
				pruneWorktreeContainer(
					join(deptsDir, deptEntry.name),
					(entry) => entry === "worktree" || isClaimArtifactName(entry),
				);
			}
		}
	}
	if (isGit) {
		// Clean only Steward's own worktree registrations whose directory is missing. A repository-wide `git worktree prune` would also
		// clear registrations of ordinary worktrees the user moved away, and a public prune/clear must never cause that side effect.
		const listed = git(root, ["worktree", "list", "--porcelain", "-z"]);
		if (!listed.ok) {
			probeFailures.push({
				scope: "repository",
				subject: "worktree-list",
				detail: `cannot verify the registered worktrees while pruning stale artifacts (${listed.stderr || "git worktree list failed"})`,
				detailZh: `清理工作树产物时无法确认已注册的工作树（${listed.stderr || "git worktree list 失败"}）`,
			});
		} else {
			for (const entry of listed.stdout.split("\0\0")) {
				const line = entry.split("\0")[0] ?? "";
				if (!line.startsWith("worktree ")) continue;
				const checkout = line.slice("worktree ".length);
				if (existsSync(checkout) || !matchOwnedWorktreePath(states, checkout)) continue;
				git(root, ["worktree", "remove", "--force", checkout]);
			}
		}
	}
	return { removed: pruned, probeFailures };
}

/** Number-only compatibility wrapper; report probe failures through `pruneStaleWorktreeArtifactsDetailed`. */
export function pruneStaleWorktreeArtifacts(dir: string, teamName: string = DEFAULT_TEAM): number {
	return pruneStaleWorktreeArtifactsDetailed(dir, teamName).removed;
}

function countAheadCommits(cwd: string, record: WorktreeRecord, targetRef: string): number | undefined {
	// If the worktree branch never moved past its creation commit (`baseCommit`), it has 0 commits of its own,
	// even if the baseline branch was later rewritten (rebase / amend / reset) so `baseCommit` is no longer an ancestor of `refs/heads/<base>`.
	if (record.baseCommit) {
		const targetOid = git(cwd, ["rev-parse", "--verify", "--quiet", targetRef]);
		if (targetOid.ok && targetOid.stdout.trim() === record.baseCommit) {
			return 0;
		}
	}
	let baselineRef: string | undefined;
	if (record.base && probeRef(record.root, `refs/heads/${record.base}`) === "present") {
		baselineRef = `refs/heads/${record.base}`;
	} else if (record.baseCommit && git(record.root, ["rev-parse", "--verify", "--quiet", record.baseCommit]).ok) {
		baselineRef = record.baseCommit;
	}
	if (!baselineRef) return undefined;
	const res = git(cwd, ["rev-list", "--count", `${baselineRef}..${targetRef}`]);
	if (!res.ok) return undefined;
	const count = Number(res.stdout.trim());
	return Number.isFinite(count) && count >= 0 ? count : undefined;
}

/**
 * Check whether an isolated worktree is still "valid" (uncommitted changes, commits not merged into the baseline, or ignored deliverables).
 *
 * The judgement is conservative: a missing baseline, branch mismatch or failed git query all yield `valid: true` and keep the scene, never deleting unmerged results.
 */
/**
 * Materialize a clean simulated combination tree (`git merge-tree --write-tree`) into a detached,
 * branch-free integration verification worktree (`kind: "snapshot"`).
 */
export function createSnapshotWorktree(options: {
	root: string;
	stateRoot?: string;
	teamName?: string;
	snapshotId: string;
	targetDir: string;
	baseBranch: string;
	baseCommit: string;
	treeSha: string;
	mode: "squash" | "no-ff" | "linear";
	inputs: readonly WorktreeSnapshotInput[];
	owner: string;
	department?: string;
	subjectId?: string;
	subjectCommit?: string;
}): WorktreeRecord {
	const repo = repoRoot(options.root);
	if (!repo) {
		throw new WorktreeError("not inside a git repository; cannot create integration snapshot.", "不在 git 仓库中，无法创建集成快照。");
	}
	const anchor = options.stateRoot ?? repo;
	const teamName = options.teamName ?? DEFAULT_TEAM;
	const checkoutPath = worktreePath(anchor, options.snapshotId, teamName);
	const inputSummary = options.inputs.map((i) => i.id).join(", ");
	const commitMsg = redactCommandSecrets(
		`steward: integration snapshot ${options.snapshotId} (${inputSummary || options.baseBranch})`,
	);
	const createdCommit = git(options.targetDir, ["commit-tree", options.treeSha, "-p", options.baseCommit, "-m", commitMsg]);
	if (!createdCommit.ok || !createdCommit.stdout.trim()) {
		throw new WorktreeError(
			`failed to build virtual snapshot commit: ${createdCommit.stderr || createdCommit.stdout || "git commit-tree failed"}`,
			`生成快照虚拟提交失败：${createdCommit.stderr || createdCommit.stdout || "git commit-tree 失败"}`,
		);
	}
	const commitSha = createdCommit.stdout.trim();
	mkdirSync(dirname(checkoutPath), { recursive: true });
	const added = git(options.targetDir, ["worktree", "add", "--detach", checkoutPath, commitSha]);
	if (!added.ok) {
		throw new WorktreeError(
			`failed to materialize integration snapshot worktree: ${added.stderr || added.stdout || "git worktree add failed"}`,
			`落盘集成快照工作树失败：${added.stderr || added.stdout || "git worktree add 失败"}`,
		);
	}
	const canonicalCheckout = canonicalDir(checkoutPath);
	const canonicalTarget = canonicalDir(options.targetDir);
	const canonicalRepo = canonicalDir(repo);
	const record: WorktreeRecord = {
		taskId: options.snapshotId,
		root: repo,
		stateRoot: anchor,
		path: canonicalCheckout,
		branch: "",
		base: options.baseBranch,
		baseCommit: options.baseCommit,
		createdAt: Date.now(),
		owner: options.owner,
		assigner: options.owner,
		...(options.department !== undefined ? { department: options.department.trim() } : {}),
		kind: "snapshot",
		...(canonicalTarget !== canonicalRepo ? { parentPath: canonicalTarget } : {}),
		snapshotMeta: {
			treeSha: options.treeSha,
			mode: options.mode,
			inputs: options.inputs.map((item) => ({ id: item.id, commit: item.commit })),
			...(options.subjectId ? { subjectId: options.subjectId } : {}),
			...(options.subjectCommit ? { subjectCommit: options.subjectCommit } : {}),
		},
	};
	try {
		withStateLock(stewardPaths(anchor, teamName), () => {
			writeJsonAtomic(recordFile(record.path, record.taskId), record);
		});
		projectWorktreeNodeModules(repo, record.path);
	} catch (error) {
		git(repo, ["worktree", "remove", "--force", record.path]);
		rmSync(record.path, { recursive: true, force: true });
		rmSync(recordFile(record.path, record.taskId), { force: true });
		throw error;
	}
	return record;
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

/**
 * Compare a materialized integration snapshot against live `base` and its recorded source inputs so callers know
 * objectively whether a verification run on `snap-*` still matches the exact tree that `finish_wf` would land.
 *
 * Strictly fail-closed:
 * - base identity compares full commit OIDs directly (`currentBaseCommit === record.baseCommit`), never relying on
 *   one-directional `rev-list --count A..B` (which returns 0 when the base branch moved backwards);
 * - any failed Git probe (`rev-parse`, `headCommitOf`, `dirtyProjectFiles`, or missing snapshot metadata) is recorded
 *   in `unknownProbes` and prevents `exact` from returning `true`.
 */
export function inspectSnapshotDrift(
	record: WorktreeRecord,
	lookupWorktree: (id: string) => WorktreeRecord | undefined,
): SnapshotDriftReport {
	const meta = record.snapshotMeta;
	let baseMatches = false;
	let baseState: SnapshotBaseState = "unknown";
	let baseAheadCommits = 0;
	let baseBehindCommits = 0;
	let currentBaseCommit: string | undefined;
	const unknownProbes: string[] = [];

	if (!record.base || !record.baseCommit) {
		unknownProbes.push("base branch/commit metadata missing");
	} else {
		const ref = `refs/heads/${record.base}`;
		const revRes = git(record.root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
		const liveBase = revRes.ok ? revRes.stdout.trim() : "";
		if (!liveBase) {
			unknownProbes.push(`base ${record.base} ref unknown`);
		} else {
			currentBaseCommit = liveBase;
			if (liveBase === record.baseCommit) {
				baseMatches = true;
				baseState = "same";
			} else {
				const lrRes = git(record.root, ["rev-list", "--left-right", "--count", `${record.baseCommit}...${liveBase}`]);
				const parts = lrRes.ok ? lrRes.stdout.trim().split(/\s+/) : [];
				const behind = parts.length === 2 ? Number(parts[0]) : Number.NaN;
				const ahead = parts.length === 2 ? Number(parts[1]) : Number.NaN;
				if (Number.isFinite(behind) && behind >= 0 && Number.isFinite(ahead) && ahead >= 0) {
					baseBehindCommits = behind;
					baseAheadCommits = ahead;
					if (ahead > 0 && behind === 0) baseState = "ahead";
					else if (ahead === 0 && behind > 0) baseState = "behind";
					else if (ahead > 0 && behind > 0) baseState = "diverged";
					else {
						baseState = "unknown";
						unknownProbes.push(`base ${record.base} distance unknown`);
					}
				} else {
					baseState = "unknown";
					unknownProbes.push(`base ${record.base} distance unknown`);
				}
			}
		}
	}

	const driftedInputs: string[] = [];
	if (!meta) {
		unknownProbes.push("snapshot metadata missing");
	} else if (meta.mode !== "linear") {
		for (const input of meta.inputs) {
			const live = lookupWorktree(input.id);
			if (!live || !existsSync(live.path)) {
				driftedInputs.push(`${input.id} (removed/settled)`);
				continue;
			}
			const liveHead = headCommitOf(live.path);
			const dirty = dirtyProjectFiles(live.path);
			if (!liveHead) {
				unknownProbes.push(`${input.id} (head commit unknown)`);
			} else if (liveHead !== input.commit) {
				driftedInputs.push(`${input.id} (${input.commit.slice(0, 8)} → ${liveHead.slice(0, 8)})`);
			}
			if (!dirty.ok) {
				unknownProbes.push(`${input.id} (working tree status unknown)`);
			} else if (dirty.files.length > 0) {
				driftedInputs.push(`${input.id} (${dirty.files.length + dirty.more} uncommitted)`);
			}
		}
	} else {
		if (!meta.subjectId) {
			unknownProbes.push("linear snapshot subjectId missing");
		} else {
			const deptLive = lookupWorktree(meta.subjectId);
			if (!deptLive || !existsSync(deptLive.path)) {
				driftedInputs.push(`${meta.subjectId} (removed/settled)`);
			} else {
				const liveHead = headCommitOf(deptLive.path);
				const dirty = dirtyProjectFiles(deptLive.path);
				if (!liveHead) {
					unknownProbes.push(`${meta.subjectId} (head commit unknown)`);
				} else if (!meta.subjectCommit) {
					unknownProbes.push(`${meta.subjectId} (recorded head commit missing)`);
				} else if (liveHead !== meta.subjectCommit) {
					driftedInputs.push(`${meta.subjectId} (${meta.subjectCommit.slice(0, 8)} → ${liveHead.slice(0, 8)})`);
				}
				if (!dirty.ok) {
					unknownProbes.push(`${meta.subjectId} (working tree status unknown)`);
				} else if (dirty.files.length > 0) {
					driftedInputs.push(`${meta.subjectId} (${dirty.files.length + dirty.more} uncommitted)`);
				}
			}
		}
	}

	const exact = baseMatches && driftedInputs.length === 0 && unknownProbes.length === 0;
	const parts: string[] = [];
	if (!baseMatches) {
		if (baseState === "ahead") {
			parts.push(`base ${record.base} moved (+${baseAheadCommits} ${baseAheadCommits === 1 ? "commit" : "commits"})`);
		} else if (baseState === "behind") {
			parts.push(
				`base ${record.base} rewound (-${baseBehindCommits} ${baseBehindCommits === 1 ? "commit" : "commits"}, ${record.baseCommit?.slice(0, 8) ?? "?"} → ${currentBaseCommit?.slice(0, 8) ?? "?"})`,
			);
		} else if (baseState === "diverged") {
			parts.push(
				`base ${record.base} diverged (+${baseAheadCommits}/-${baseBehindCommits}, ${record.baseCommit?.slice(0, 8) ?? "?"} → ${currentBaseCommit?.slice(0, 8) ?? "?"})`,
			);
		} else if (currentBaseCommit) {
			parts.push(
				`base ${record.base} moved (${record.baseCommit?.slice(0, 8) ?? "?"} → ${currentBaseCommit.slice(0, 8)}, distance unknown)`,
			);
		} else {
			parts.push(`base ${record.base || "?"} status unknown`);
		}
	}
	if (driftedInputs.length > 0) parts.push(`inputs changed: ${driftedInputs.join(", ")}`);
	if (unknownProbes.length > 0) parts.push(`probes failed: ${unknownProbes.join(", ")}`);

	const hasObservedDrift =
		(!baseMatches && (baseState !== "unknown" || Boolean(currentBaseCommit))) || driftedInputs.length > 0;
	const summary = exact
		? `exact match (base ${record.base}@${record.baseCommit?.slice(0, 8) ?? "?"} + ${meta?.inputs.length ?? 0} input(s) unchanged)`
		: hasObservedDrift
			? `drifted (${parts.join("; ")})`
			: `unknown (${parts.join("; ")})`;
	return {
		exact,
		baseMatches,
		baseState,
		baseAheadCommits,
		baseBehindCommits,
		...(currentBaseCommit ? { currentBaseCommit } : {}),
		driftedInputs,
		unknownProbes,
		summary,
	};
}

export function inspectWorktreeValidity(record: WorktreeRecord): WorktreeValidity {
	const dirExists = existsSync(record.path);
	if (isSnapshotWorktree(record)) {
		return {
			valid: false,
			reason: "disposable integration verification snapshot (safe to drop or prune when idle)",
			reasonZh: "一次性集成验证快照（空闲时可直接 drop 或 prune 清理）",
			exists: dirExists,
			dirty: false,
			aheadCommits: 0,
		};
	}
	if (!dirExists) {
		const branchProbe = record.branch ? probeRef(record.root, `refs/heads/${record.branch}`) : "absent";
		if (branchProbe === "unknown") {
			return {
				valid: true,
				reason: "the directory is gone but the branch state cannot be verified; keeping the branch conservatively",
				reasonZh: "目录已不存在但无法确认分支状态，保守保留分支",
				exists: false,
				dirty: false,
				aheadCommits: 0,
				unknownBaseline: true,
			};
		}
		if (branchProbe === "present") {
			const ahead = countAheadCommits(record.root, record, `refs/heads/${record.branch}`);
			if (ahead === undefined) {
				return {
					valid: true,
					reason: "the directory is gone but the baseline is unknown; keeping the branch conservatively",
					reasonZh: "目录已不存在但基线未知，保守保留分支",
					exists: false,
					dirty: false,
					aheadCommits: 0,
					unknownBaseline: true,
				};
			}
			if (ahead > 0) {
				return {
					valid: true,
					reason: `the directory is gone but the branch still has ${ahead} unmerged commit(s)`,
					reasonZh: `目录已不存在但分支仍有 ${ahead} 个未合入提交`,
					exists: false,
					dirty: false,
					aheadCommits: ahead,
				};
			}
		}
		return {
			valid: false,
			reason: "the isolation directory is gone and has no unmerged commits",
			reasonZh: "隔离目录已不存在且无未合入提交",
			exists: false,
			dirty: false,
			aheadCommits: 0,
		};
	}

	// As above: repoRoot(record.path) and record.path must be compared after normalization, otherwise symlink/case/separator differences are misjudged as a mismatch,
	// and an isolated directory still holding deliverables is treated as a "never cleanable" leftover (inspect yields valid: true).
	const identity = resolveWorktreeBranchIdentity(record);
	if (!identity.ok) {
		return {
			valid: true,
			reason: identity.reason,
			reasonZh: identity.reasonZh,
			exists: true,
			dirty: false,
			aheadCommits: 0,
		};
	}

	const status = git(record.path, ["status", "--porcelain", "--", ...PROJECT_PATHS]);
	if (!status.ok) {
		return {
			valid: true,
			reason: "cannot read the worktree status; keeping it conservatively",
			reasonZh: "无法读取 worktree 状态，保守保留",
			exists: true,
			dirty: true,
			aheadCommits: 0,
		};
	}
	const dirty = status.stdout.length > 0;
	const ahead = countAheadCommits(record.path, record, "HEAD");
	if (ahead === undefined) {
		return {
			valid: true,
			reason: "the baseline record is missing; keeping it conservatively",
			reasonZh: "缺少基线记录，保守保留",
			exists: true,
			dirty,
			aheadCommits: 0,
			unknownBaseline: true,
		};
	}
	if (dirty) {
		return {
			valid: true,
			reason: "there are uncommitted changes",
			reasonZh: "存在未提交改动",
			exists: true,
			dirty: true,
			aheadCommits: ahead,
		};
	}
	if (ahead > 0) {
		// `countAheadCommits` already proved with `base..HEAD` that this history is not in the baseline: keep it directly, with no extra ancestry or tree-content query.
		// Empty commits, add-then-delete net-zero changes and manual squashes can all make trees identical while the commit never entered the baseline; the more you query, the easier it is to "prove" the wrong thing.
		return {
			valid: true,
			reason: `${ahead} commit(s) are not merged into the baseline`,
			reasonZh: `存在 ${ahead} 个未合入基线的提交`,
			exists: true,
			dirty: false,
			aheadCommits: ahead,
		};
	}
	const ignored = ignoredArtifacts(record.path);
	if (shouldKeepWorktree(ignored)) {
		return {
			valid: true,
			reason: "there are ignored deliverables that never entered a commit (or the list cannot be confirmed); keeping it conservatively",
			reasonZh: "存在未纳入提交的被忽略交付物（或无法确认清单），保守保留",
			exists: true,
			dirty: false,
			aheadCommits: 0,
		};
	}
	return {
		valid: false,
		reason: "no uncommitted changes and no unmerged commits (empty or already merged)",
		reasonZh: "无未提交改动且无未合入提交（空或已合并）",
		exists: true,
		dirty: false,
		aheadCommits: 0,
	};
}

/**
 * Append deterministic landing receipts onto an existing `worktree-index/<slug>.json` record atomically.
 * Never throws if the index entry was already removed; returns the updated record when persisted.
 */
export function recordWorktreeLandings(
	record: WorktreeRecord,
	entries: readonly WorktreeLandingRecord[],
	options: { teamName?: string } = {},
): WorktreeRecord | undefined {
	const incoming = sanitizeWorktreeLandings(entries);
	if (incoming.length === 0) return undefined;
	const teamName = options.teamName ?? DEFAULT_TEAM;
	const indexPath = recordFile(record.path, record.taskId);
	if (!existsSync(indexPath)) return undefined;
	return withStateLock(stewardPaths(record.stateRoot ?? record.root, teamName), () => {
		const raw = readRegularFileSync(indexPath);
		if (raw === undefined) return undefined;
		let stored: Record<string, unknown>;
		try {
			const parsed = JSON.parse(raw);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
			stored = parsed as Record<string, unknown>;
		} catch {
			return undefined;
		}
		const existing = sanitizeWorktreeLandings(stored.landings);
		const merged = sanitizeWorktreeLandings([...existing, ...incoming]);
		const next = { ...stored, landings: merged };
		writeJsonAtomic(indexPath, next);
		return { ...record, landings: merged };
	});
}

/**
 * Fast-forward / align a standing department main-branch worktree onto `targetDir`'s current HEAD
 * after a full linear merge leaves zero unlanded project changes.
 *
 * Caller MUST hold the exclusive worktree lock on `record` and MUST have verified that zero child
 * worktrees depend on `record` and zero active resident members occupy `record.path`.
 */
export function realignDepartmentWorktreeToBase(
	record: WorktreeRecord,
	targetDir: string,
	options: { teamName?: string } = {},
): { ok: boolean; alignedTo?: string; reason?: string; reasonZh?: string } {
	if (!isDepartmentWorktree(record) || !existsSync(record.path) || !existsSync(targetDir)) {
		return {
			ok: false,
			reason: "cannot realign: department worktree or target directory is missing",
			reasonZh: "无法对齐基线：部门工作树或目标目录不存在",
		};
	}
	const identity = resolveWorktreeBranchIdentity(record);
	if (!identity.ok) {
		return { ok: false, reason: identity.reason, reasonZh: identity.reasonZh };
	}
	const pending = pendingGitState(record.path);
	if (pending) {
		return {
			ok: false,
			reason: `cannot realign ${record.taskId}: unfinished Git ${pending.kind}`,
			reasonZh: `无法对齐 ${record.taskId}：存在未完成的 Git ${pending.kind}`,
		};
	}
	const dirty = dirtyProjectFiles(record.path);
	if (!dirty.ok || dirty.files.length > 0) {
		return {
			ok: false,
			reason: `cannot realign ${record.taskId}: department worktree has uncommitted changes`,
			reasonZh: `无法对齐 ${record.taskId}：部门工作树存在未提交改动`,
		};
	}
	const targetHeadRes = git(targetDir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
	const deptHeadRes = git(record.path, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
	const targetHead = targetHeadRes.ok ? targetHeadRes.stdout.trim() : "";
	const deptHead = deptHeadRes.ok ? deptHeadRes.stdout.trim() : "";
	if (!targetHead || !deptHead) {
		return {
			ok: false,
			reason: "cannot realign: failed to resolve target or department HEAD",
			reasonZh: "无法对齐：无法解析目标或部门分支 HEAD",
		};
	}
	if (deptHead !== targetHead) {
		const diffEmpty = git(targetDir, ["diff", "--quiet", targetHead, deptHead, "--", ...PROJECT_PATHS]).ok;
		const equiv = diffEmpty || probeBranchTreeEquivalence(targetDir, targetHead, deptHead) === "equivalent";
		if (!equiv) {
			return {
				ok: false,
				reason: "cannot realign: department branch still has unlanded differences relative to target HEAD",
				reasonZh: "无法对齐：部门分支相对目标 HEAD 仍有未合入差异",
			};
		}
		const resetRes = git(record.path, ["reset", "--hard", targetHead]);
		if (!resetRes.ok) {
			return {
				ok: false,
				reason: `git reset --hard failed while realigning ${record.taskId}: ${resetRes.stderr || resetRes.stdout || "unknown"}`,
				reasonZh: `对齐 ${record.taskId} 时 git reset --hard 失败：${resetRes.stderr || resetRes.stdout || "未知错误"}`,
			};
		}
	}
	const teamName = options.teamName ?? DEFAULT_TEAM;
	const indexPath = recordFile(record.path, record.taskId);
	if (existsSync(indexPath)) {
		withStateLock(stewardPaths(record.stateRoot ?? record.root, teamName), () => {
			const raw = readRegularFileSync(indexPath);
			if (raw === undefined) return;
			try {
				const parsed = JSON.parse(raw);
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
				const next: Record<string, unknown> = { ...(parsed as Record<string, unknown>), baseCommit: targetHead };
				delete next.landings;
				writeJsonAtomic(indexPath, next);
			} catch {
				// Best-effort index refresh.
			}
		});
	}
	return { ok: true, alignedTo: targetHead };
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

function formatLandingRange(landings: readonly WorktreeLandingRecord[]): string {
	if (landings.length === 0) return "";
	const sorted = [...landings].sort((a, b) => a.at - b.at);
	const strategies = [...new Set(sorted.map((l) => l.strategy))];
	const stratLabel = strategies.length === 1 ? strategies[0]! : "merged";
	const first = sorted[0]!.targetCommit.slice(0, 7);
	const last = sorted[sorted.length - 1]!.targetCommit.slice(0, 7);
	const range = first === last ? first : `${first}..${last}`;
	return `${stratLabel} -> ${range}`;
}

/**
 * Unified 5-state worktree delivery provenance & cleanup inspection (`landed` / `equivalent` /
 * `partial` / `unmerged` / `unknown`).
 *
 * Enforces the hard safety floor first (pending Git ops, branch identity, dirty working tree,
 * missing baseline, ignored deliverables), then validates persisted `record.landings` via live
 * `git merge-base --is-ancestor` checks (defending against target branch rollbacks) and falls back
 * to zero-side-effect `git merge-tree --write-tree` equivalence checks when real branch changes
 * already exist on the target branch.
 */
export function inspectWorktreeDeliveryState(record: WorktreeRecord): WorktreeDeliveryInspection {
	const dirExists = existsSync(record.path);
	if (isSnapshotWorktree(record)) {
		return {
			state: "landed",
			safeToDrop: true,
			safeToPrune: true,
			safeToPruneSquashed: true,
			exists: dirExists,
			dirty: false,
			aheadCommits: 0,
			validLandings: [],
			badge: "snapshot · safe to drop",
			badgeZh: "快照 · 可清理",
			reason: "disposable integration verification snapshot (safe to drop or prune when idle)",
			reasonZh: "一次性集成验证快照（空闲时可直接 drop 或 prune 清理）",
		};
	}

	if (!dirExists) {
		const branchProbe = record.branch ? probeRef(record.root, `refs/heads/${record.branch}`) : "absent";
		if (branchProbe === "unknown") {
			return {
				state: "unknown",
				safeToDrop: false,
				safeToPrune: false,
				safeToPruneSquashed: false,
				exists: false,
				dirty: false,
				aheadCommits: 0,
				blocker: "probe_failed",
				unknownBaseline: true,
				validLandings: [],
				badge: "unknown (branch probe failed)",
				badgeZh: "未知（分支探测失败）",
				reason: "the directory is gone but the branch state cannot be verified; keeping the branch conservatively",
				reasonZh: "目录已不存在但无法确认分支状态，保守保留分支",
			};
		}
		if (branchProbe === "absent") {
			return {
				state: "landed",
				safeToDrop: true,
				safeToPrune: true,
				safeToPruneSquashed: true,
				exists: false,
				dirty: false,
				aheadCommits: 0,
				validLandings: [],
				badge: "gone · safe to drop",
				badgeZh: "目录已不存在 · 可清理",
				reason: "the isolation directory is gone and has no unmerged commits",
				reasonZh: "隔离目录已不存在且无未合入提交",
			};
		}
	}

	// Hard safety floor for live directories.
	let dirty = false;
	if (dirExists) {
		const pending = pendingGitState(record.path);
		if (pending) {
			return {
				state: "unknown",
				safeToDrop: false,
				safeToPrune: false,
				safeToPruneSquashed: false,
				exists: true,
				dirty: true,
				aheadCommits: 0,
				blocker: "pending_git",
				validLandings: [],
				badge: `pending git ${pending.kind}`,
				badgeZh: `未完成的 Git ${pending.kind}`,
				reason: `worktree has an unfinished Git ${pending.kind}`,
				reasonZh: `工作树存在未完成的 Git ${pending.kind}`,
			};
		}
		const identity = resolveWorktreeBranchIdentity(record);
		if (!identity.ok) {
			return {
				state: "unknown",
				safeToDrop: false,
				safeToPrune: false,
				safeToPruneSquashed: false,
				exists: true,
				dirty: false,
				aheadCommits: 0,
				blocker: "identity_mismatch",
				validLandings: [],
				badge: "unknown (branch mismatch)",
				badgeZh: "未知（分支不匹配）",
				reason: identity.reason,
				reasonZh: identity.reasonZh,
			};
		}
		const dirtyRes = dirtyProjectFiles(record.path);
		if (!dirtyRes.ok) {
			return {
				state: "unknown",
				safeToDrop: false,
				safeToPrune: false,
				safeToPruneSquashed: false,
				exists: true,
				dirty: true,
				aheadCommits: 0,
				blocker: "probe_failed",
				validLandings: [],
				badge: "unknown (status unreadable)",
				badgeZh: "未知（状态不可读）",
				reason: "cannot read the worktree status; keeping it conservatively",
				reasonZh: "无法读取 worktree 状态，保守保留",
			};
		}
		dirty = dirtyRes.files.length > 0;
	}

	const probeCwd = dirExists ? record.path : record.root;
	const branchRef = dirExists ? "HEAD" : `refs/heads/${record.branch}`;
	const ahead = countAheadCommits(probeCwd, record, branchRef);
	if (ahead === undefined) {
		return {
			state: "unknown",
			safeToDrop: false,
			safeToPrune: false,
			safeToPruneSquashed: false,
			exists: dirExists,
			dirty,
			aheadCommits: 0,
			blocker: "missing_baseline",
			unknownBaseline: true,
			validLandings: [],
			badge: "unknown (missing baseline)",
			badgeZh: "未知（缺少基线）",
			reason: dirExists
				? "the baseline record is missing; keeping it conservatively"
				: "the directory is gone but the baseline is unknown; keeping the branch conservatively",
			reasonZh: dirExists
				? "缺少基线记录，保守保留"
				: "目录已不存在但基线未知，保守保留分支",
		};
	}

	// Resolve live target head & branch head for provenance / drift / equivalence verification.
	const targetRef =
		record.base && probeRef(record.root, `refs/heads/${record.base}`) === "present"
			? `refs/heads/${record.base}`
			: record.baseCommit && git(record.root, ["rev-parse", "--verify", "--quiet", record.baseCommit]).ok
				? record.baseCommit
				: undefined;
	const targetName = record.base || "base";
	const targetHead = targetRef
		? (() => {
				const r = git(record.root, ["rev-parse", "--verify", "--quiet", `${targetRef}^{commit}`]);
				return r.ok ? r.stdout.trim() || undefined : undefined;
			})()
		: undefined;
	const branchHead = (() => {
		const r = git(probeCwd, ["rev-parse", "--verify", "--quiet", `${branchRef}^{commit}`]);
		return r.ok ? r.stdout.trim() || undefined : undefined;
	})();
	const baseAheadCommits =
		targetHead && branchHead
			? (() => {
					const r = git(record.root, ["rev-list", "--count", `${branchHead}..${targetHead}`]);
					if (!r.ok) return undefined;
					const n = Number(r.stdout.trim());
					return Number.isFinite(n) && n >= 0 ? n : undefined;
				})()
			: undefined;
	const driftSuffix = baseAheadCommits && baseAheadCommits > 0 ? ` · base +${baseAheadCommits}` : "";
	const driftSuffixZh = baseAheadCommits && baseAheadCommits > 0 ? ` · 基线 +${baseAheadCommits}` : "";

	// Validate recorded landings against the LIVE target branch (prevents false `landed` after `git reset --hard`).
	const validLandings: WorktreeLandingRecord[] = [];
	if (targetHead && Array.isArray(record.landings) && record.landings.length > 0) {
		const ancestorCache = new Map<string, boolean>();
		for (const landing of record.landings) {
			let stillOnTarget = ancestorCache.get(landing.targetCommit);
			if (stillOnTarget === undefined) {
				stillOnTarget = git(record.root, ["merge-base", "--is-ancestor", landing.targetCommit, targetHead]).ok;
				ancestorCache.set(landing.targetCommit, stillOnTarget);
			}
			if (stillOnTarget) validLandings.push(landing);
		}
	}

	if (dirty) {
		const isPartial = validLandings.length > 0;
		return {
			state: isPartial ? "partial" : "unmerged",
			safeToDrop: false,
			safeToPrune: false,
			safeToPruneSquashed: false,
			exists: true,
			dirty: true,
			aheadCommits: ahead,
			...(baseAheadCommits !== undefined ? { baseAheadCommits } : {}),
			blocker: "dirty",
			validLandings,
			badge: isPartial
				? `partial (${validLandings.length} landed, uncommitted changes)${driftSuffix}`
				: `unmerged (uncommitted changes)${driftSuffix}`,
			badgeZh: isPartial
				? `部分已合入（${validLandings.length} 项已落地，存在未提交改动）${driftSuffixZh}`
				: `未合入（存在未提交改动）${driftSuffixZh}`,
			reason: "there are uncommitted changes",
			reasonZh: "存在未提交改动",
		};
	}

	const hasIgnored = dirExists && shouldKeepWorktree(ignoredArtifacts(record.path));

	if (ahead === 0) {
		if (hasIgnored) {
			return {
				state: "landed",
				safeToDrop: false,
				safeToPrune: false,
				safeToPruneSquashed: false,
				exists: dirExists,
				dirty: false,
				aheadCommits: 0,
				...(baseAheadCommits !== undefined ? { baseAheadCommits } : {}),
				blocker: "ignored_artifacts",
				validLandings,
				badge: `landed · ignored deliverables${driftSuffix}`,
				badgeZh: `已合入 · 保留被忽略交付物${driftSuffixZh}`,
				reason: "there are ignored deliverables that never entered a commit (or the list cannot be confirmed); keeping it conservatively",
				reasonZh: "存在未纳入提交的被忽略交付物（或无法确认清单），保守保留",
			};
		}
		return {
			state: "landed",
			safeToDrop: true,
			safeToPrune: true,
			safeToPruneSquashed: true,
			exists: dirExists,
			dirty: false,
			aheadCommits: 0,
			...(baseAheadCommits !== undefined ? { baseAheadCommits } : {}),
			validLandings,
			badge: `landed · safe to drop${driftSuffix}`,
			badgeZh: `已合入 · 可安全清理${driftSuffixZh}`,
			reason: dirExists
				? "no uncommitted changes and no unmerged commits (empty or already merged)"
				: "the isolation directory is gone and has no unmerged commits",
			reasonZh: dirExists
				? "无未提交改动且无未合入提交（空或已合并）"
				: "隔离目录已不存在且无未合入提交",
		};
	}

	// ahead > 0
	if (!targetHead || !branchHead) {
		return {
			state: "unknown",
			safeToDrop: false,
			safeToPrune: false,
			safeToPruneSquashed: false,
			exists: dirExists,
			dirty: false,
			aheadCommits: ahead,
			blocker: "probe_failed",
			validLandings,
			badge: "unknown (commit probe failed)",
			badgeZh: "未知（提交探测失败）",
			reason: "cannot verify branch commits against the baseline; keeping it conservatively",
			reasonZh: "无法核对分支与基线的提交关系，保守保留",
		};
	}

	// Check whether the branch has real project file changes relative to its merge-base with target.
	// Empty commits (`--allow-empty`) and net-zero add+delete histories carry no content delta and must NOT
	// be treated as content-equivalent to a landed merge without a real landing receipt.
	const mergeBaseRes = git(record.root, ["merge-base", targetHead, branchHead]);
	const mergeBase = mergeBaseRes.ok ? mergeBaseRes.stdout.trim() : "";
	const hasRealContentDiff = mergeBase
		? !git(record.root, ["diff", "--quiet", mergeBase, branchHead, "--", ...PROJECT_PATHS]).ok
		: false;

	const treeEquiv = hasRealContentDiff
		? probeBranchTreeEquivalence(record.root, targetHead, branchHead)
		: "different";

	if (validLandings.length > 0) {
		const branchLandingCommits: string[] = [];
		const validSourceCommits = new Set<string>();
		let branchLandingCoversHead = false;
		for (const l of validLandings) {
			validSourceCommits.add(l.sourceCommit);
			const effectiveScope: WorktreeLandingScope = l.scope ?? (l.strategy === "linear" ? "unit" : "branch");
			if (effectiveScope === "branch") {
				branchLandingCommits.push(l.sourceCommit);
				if (l.sourceCommit === branchHead) branchLandingCoversHead = true;
			}
		}

		const fpRes = git(record.root, ["log", "--first-parent", "--format=%H", `${targetHead}..${branchHead}`]);
		const firstParentShas = fpRes.ok
			? fpRes.stdout
					.split(/\r?\n/)
					.map((s) => s.trim())
					.filter(Boolean)
			: [];
		let coveredCount = 0;
		for (const sha of firstParentShas) {
			if (validSourceCommits.has(sha)) {
				coveredCount += 1;
				continue;
			}
			if (branchLandingCommits.some((bc) => git(record.root, ["merge-base", "--is-ancestor", sha, bc]).ok)) {
				coveredCount += 1;
			}
		}
		const uncoveredCount = Math.max(0, firstParentShas.length - coveredCount);
		const allLanded =
			branchLandingCoversHead ||
			(firstParentShas.length > 0 && uncoveredCount === 0) ||
			treeEquiv === "equivalent";

		if (allLanded) {
			const landingSummary = formatLandingRange(validLandings);
			if (hasIgnored) {
				return {
					state: "landed",
					safeToDrop: false,
					safeToPrune: false,
					safeToPruneSquashed: false,
					exists: dirExists,
					dirty: false,
					aheadCommits: ahead,
					...(baseAheadCommits !== undefined ? { baseAheadCommits } : {}),
					blocker: "ignored_artifacts",
					validLandings,
					badge: `landed (${landingSummary}) · ignored deliverables${driftSuffix}`,
					badgeZh: `已合入（${landingSummary}）· 保留被忽略交付物${driftSuffixZh}`,
					reason: "there are ignored deliverables that never entered a commit (or the list cannot be confirmed); keeping it conservatively",
					reasonZh: "存在未纳入提交的被忽略交付物（或无法确认清单），保守保留",
				};
			}
			return {
				state: "landed",
				safeToDrop: true,
				safeToPrune: true,
				safeToPruneSquashed: true,
				exists: dirExists,
				dirty: false,
				aheadCommits: ahead,
				...(baseAheadCommits !== undefined ? { baseAheadCommits } : {}),
				validLandings,
				badge: `landed (${landingSummary}) · safe to drop${driftSuffix}`,
				badgeZh: `已合入（${landingSummary}）· 可安全清理${driftSuffixZh}`,
				reason: `all changes landed on ${targetName} (${landingSummary})`,
				reasonZh: `全部改动已合入 ${targetName}（${landingSummary}）`,
			};
		}

		const landedCount = Math.max(coveredCount, new Set(validLandings.map((l) => l.unitId)).size);
		const remainingCount = uncoveredCount > 0 ? uncoveredCount : ahead;
		return {
			state: "partial",
			safeToDrop: false,
			safeToPrune: false,
			safeToPruneSquashed: false,
			exists: dirExists,
			dirty: false,
			aheadCommits: ahead,
			...(baseAheadCommits !== undefined ? { baseAheadCommits } : {}),
			validLandings,
			unmergedUnitCount: remainingCount,
			badge: `partial: ${landedCount} landed, ${remainingCount} unmerged${driftSuffix}`,
			badgeZh: `部分已合入：${landedCount} 项已落地，${remainingCount} 项未合入${driftSuffixZh}`,
			reason: `${landedCount} landed on ${targetName}, ${remainingCount} unmerged commit(s) remain`,
			reasonZh: `${landedCount} 项已合入 ${targetName}，仍有 ${remainingCount} 个提交未合入`,
		};
	}

	if (treeEquiv === "equivalent") {
		if (hasIgnored) {
			return {
				state: "equivalent",
				safeToDrop: false,
				safeToPrune: false,
				safeToPruneSquashed: false,
				exists: dirExists,
				dirty: false,
				aheadCommits: ahead,
				...(baseAheadCommits !== undefined ? { baseAheadCommits } : {}),
				blocker: "ignored_artifacts",
				validLandings: [],
				badge: `equivalent on ${targetName} · ignored deliverables${driftSuffix}`,
				badgeZh: `内容已等价于 ${targetName} · 保留被忽略交付物${driftSuffixZh}`,
				reason: "there are ignored deliverables that never entered a commit (or the list cannot be confirmed); keeping it conservatively",
				reasonZh: "存在未纳入提交的被忽略交付物（或无法确认清单），保守保留",
			};
		}
		return {
			state: "equivalent",
			safeToDrop: true,
			safeToPrune: false,
			safeToPruneSquashed: true,
			exists: dirExists,
			dirty: false,
			aheadCommits: ahead,
			...(baseAheadCommits !== undefined ? { baseAheadCommits } : {}),
			validLandings: [],
			badge: `equivalent on ${targetName} · safe to drop${driftSuffix}`,
			badgeZh: `内容已等价于 ${targetName} · 可安全清理${driftSuffixZh}`,
			reason: `branch content is already equivalent to ${targetName} (0 net diff; safe to drop explicitly or prune with includeSquashed: true)`,
			reasonZh: `分支内容已与 ${targetName} 完全等价（零净差异；可直接 drop 或通过 prune --include-squashed 清理）`,
		};
	}

	return {
		state: "unmerged",
		safeToDrop: false,
		safeToPrune: false,
		safeToPruneSquashed: false,
		exists: dirExists,
		dirty: false,
		aheadCommits: ahead,
		...(baseAheadCommits !== undefined ? { baseAheadCommits } : {}),
		validLandings: [],
		unmergedUnitCount: ahead,
		badge: `unmerged (${ahead} commit${ahead === 1 ? "" : "s"})${driftSuffix}`,
		badgeZh: `未合入（${ahead} 个提交）${driftSuffixZh}`,
		reason: dirExists
			? `${ahead} commit(s) are not merged into the baseline`
			: `the directory is gone but the branch still has ${ahead} unmerged commit(s)`,
		reasonZh: dirExists
			? `存在 ${ahead} 个未合入基线的提交`
			: `目录已不存在但分支仍有 ${ahead} 个未合入提交`,
	};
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

/** Collect every local branch currently checked out by a registered worktree (main repo included) in this repository, so orphan cleanup never touches an active branch. */
function checkedOutBranches(root: string): { branches: Set<string>; probeFailure?: WorktreeProbeFailure } {
	const out = new Set<string>();
	const head = currentBranch(root);
	if (head) out.add(head);
	const listed = git(root, ["worktree", "list", "--porcelain", "-z"]);
	if (!listed.ok) {
		return {
			branches: out,
			probeFailure: {
				scope: "repository",
				subject: "checked-out-branches",
				detail: `cannot verify which branches are checked out in registered worktrees (${listed.stderr || "git worktree list failed"})`,
				detailZh: `无法确认已注册工作树中检出了哪些分支（${listed.stderr || "git worktree list 失败"}）`,
			},
		};
	}
	if (!listed.stdout) return { branches: out };
	for (const entry of listed.stdout.split("\0\0")) {
		for (const field of entry.split("\0")) {
			if (field.startsWith("branch refs/heads/")) {
				const name = field.slice("branch refs/heads/".length).trim();
				if (name) out.add(name);
			}
		}
	}
	return { branches: out };
}

/**
 * Whether a non-ancestor orphan branch's non-empty net changes were merged into `HEAD` via squash:
 * - Take `base = merge-base(HEAD, branch)`; if `branch^{tree} === base^{tree}` (empty commit or net-zero change) return `false` directly, never a false positive;
 * - Then build a temporary single-parent virtual squash commit with `git commit-tree` and compare patch ids via `git cherry HEAD <sq>`;
 *   return `true` only when git explicitly answers `- <sq>` (touching no ref, index or working tree).
 */
function isSquashMergedIntoHead(root: string, branch: string): boolean {
	const baseRes = git(root, ["merge-base", "HEAD", `refs/heads/${branch}`]);
	const base = baseRes.ok ? baseRes.stdout.trim() : "";
	if (!base) return false;
	const branchTreeRes = git(root, ["rev-parse", `refs/heads/${branch}^{tree}`]);
	const baseTreeRes = git(root, ["rev-parse", `${base}^{tree}`]);
	if (!branchTreeRes.ok || !baseTreeRes.ok) return false;
	const branchTree = branchTreeRes.stdout.trim();
	const baseTree = baseTreeRes.stdout.trim();
	if (!branchTree || !baseTree || branchTree === baseTree) return false;
	const virtualRes = git(root, ["commit-tree", branchTree, "-p", base, "-m", "_"]);
	const virtualCommit = virtualRes.ok ? virtualRes.stdout.trim() : "";
	if (!virtualCommit) return false;
	const cherry = git(root, ["cherry", "HEAD", virtualCommit]);
	if (!cherry.ok || !cherry.stdout) return false;
	return cherry.stdout.split(/\r?\n/).some((line) => line.trim() === `- ${virtualCommit}`);
}

/**
 * Scan and clean Steward orphan temporary branches no longer associated with any active worktree.
 * - Strictly conservative by default: delete only branches that are true ancestors of `HEAD` (`git branch -d`), never unmerged or externally squashed ones;
 * - By default also reclaim merged orphan branches of deregistered named teams whose team directory no longer exists (`includeDeletedTeams: true`);
 * - Only with an explicit `includeSquashed: true` are orphan branches deleted whose non-empty net changes `git cherry` confirms as squashed into `HEAD`;
 * - Only with an explicit `force: true` (used solely by `--force` clear/delete team) are all unchecked-out orphan branches under that team force-deleted.
 */
export function pruneOrphanStewardBranches(
	dir: string,
	activeBranches: ReadonlySet<string>,
	teamName: string = DEFAULT_TEAM,
	options: OrphanBranchPruneOptions = {},
): OrphanBranchPruneResult {
	const empty: OrphanBranchPruneResult = { prunedMerged: [], prunedSquashed: [], prunedForced: [], kept: [], probeFailures: [] };
	const repo = probeRepo(dir);
	if (repo.state === "unknown") {
		return {
			...empty,
			probeFailures: [{
				scope: "repository",
				subject: "temporary-branch-list",
				detail: `cannot verify the Git state of ${dir}; refusing to treat the temporary-branch list as empty (${repo.detail})`,
				detailZh: `无法确认 ${dir} 的 Git 状态，拒绝把临时分支列表当作空结果（${repo.detail}）`,
			}],
		};
	}
	if (repo.state !== "repo") return empty;
	const root = repo.root;
	const checkedOut = checkedOutBranches(root);
	if (checkedOut.probeFailure) return { ...empty, probeFailures: [checkedOut.probeFailure] };
	const protectedBranches = new Set<string>([...activeBranches, ...checkedOut.branches]);
	const currentPrefix = worktreeBranchPrefix(teamName);
	const includeDeletedTeams = options.includeDeletedTeams ?? true;
	let canPruneDeletedTeams = includeDeletedTeams;
	// Map branches to teams through the same encoding used by worktreeBranchPrefix: hashed illegal team names cannot be
	// decoded back to a raw team name, so resolve against the encoded segments of teams that still exist.
	const existingTeamSegments = new Set<string>();
	if (includeDeletedTeams) {
		for (const base of new Set([dir, root])) {
			try {
				for (const name of listTeamNames(base)) {
					if (name === DEFAULT_TEAM) continue;
					existingTeamSegments.add(teamBranchSegment(name));
				}
			} catch {
				// Unreadable team directory: fail closed and keep other teams' branches instead of treating them as deleted.
				canPruneDeletedTeams = false;
			}
		}
	}
	const allTeams = options.allTeams ?? false;
	const includeSquashed = options.includeSquashed ?? false;
	const dryRun = options.dryRun ?? false;
	const force = options.force ?? false;

	const listed = git(root, ["for-each-ref", "--format=%(refname:short)", "refs/heads/steward/", "refs/heads/steward-team/"]);
	if (!listed.ok) {
		return {
			...empty,
			probeFailures: [{
				scope: "repository",
				subject: "temporary-branch-list",
				detail: `cannot verify the temporary-branch list (${listed.stderr || "git for-each-ref failed"})`,
				detailZh: `无法确认临时分支列表（${listed.stderr || "git for-each-ref 失败"}）`,
			}],
		};
	}
	if (!listed.stdout) return empty;

	const prunedMerged: string[] = [];
	const prunedSquashed: string[] = [];
	const prunedForced: string[] = [];
	const kept: Array<{ branch: string; squashed: boolean }> = [];

	for (const line of listed.stdout.split(/\r?\n/)) {
		const branch = line.trim();
		if (!branch || protectedBranches.has(branch)) continue;
		let inScope = false;
		if (allTeams) {
			inScope = branch.startsWith("steward/") || branch.startsWith("steward-team/");
		} else if (branch.startsWith(currentPrefix)) {
			inScope = true;
		} else if (canPruneDeletedTeams && branch.startsWith("steward-team/")) {
			const otherTeam = branch.slice("steward-team/".length).split("/")[0]?.trim() ?? "";
			if (otherTeam && !existingTeamSegments.has(otherTeam)) {
				inScope = true;
			}
		}
		if (!inScope) continue;

		if (git(root, ["merge-base", "--is-ancestor", `refs/heads/${branch}`, "HEAD"]).ok) {
			if (dryRun) {
				prunedMerged.push(branch);
			} else if (git(root, ["branch", "-d", branch]).ok) {
				prunedMerged.push(branch);
			} else {
				kept.push({ branch, squashed: false });
			}
			continue;
		}

		const squashed = isSquashMergedIntoHead(root, branch);
		if (squashed && includeSquashed) {
			if (dryRun) {
				prunedSquashed.push(branch);
			} else if (git(root, ["branch", "-D", branch]).ok) {
				prunedSquashed.push(branch);
			} else {
				kept.push({ branch, squashed: true });
			}
			continue;
		}
		if (force) {
			if (dryRun) {
				prunedForced.push(branch);
			} else if (git(root, ["branch", "-D", branch]).ok) {
				prunedForced.push(branch);
			} else {
				kept.push({ branch, squashed });
			}
			continue;
		}
		kept.push({ branch, squashed });
	}
	return { prunedMerged, prunedSquashed, prunedForced, kept, probeFailures: [] };
}

/** Clean orphan temporary branches merged into current HEAD and no longer associated with any active worktree (compatible with old callers: current team prefix only). */
export function pruneMergedOrphanBranches(
	dir: string,
	activeBranches: ReadonlySet<string>,
	teamName: string = DEFAULT_TEAM,
): string[] {
	return pruneOrphanStewardBranches(dir, activeBranches, teamName, {
		includeDeletedTeams: false,
		allTeams: false,
		includeSquashed: false,
	}).prunedMerged;
}

/**
 * Clean the orphan temporary branches of a given team (cascaded reclaim by `/steward team clear` and `/steward team delete`):
 * - Default non-`--force` mode: reclaim merged branches and those whose net changes were squashed into HEAD, keeping branches with unmerged commits;
 * - `--force` mode: force-delete every unchecked-out temporary branch under that team prefix.
 */
export function pruneTeamOrphanBranches(
	dir: string,
	teamName: string,
	options: { force?: boolean; includeSquashed?: boolean; dryRun?: boolean } = {},
): OrphanBranchPruneResult {
	return pruneOrphanStewardBranches(dir, new Set(), teamName, {
		includeDeletedTeams: false,
		allTeams: false,
		includeSquashed: options.includeSquashed ?? true,
		force: options.force ?? false,
		dryRun: options.dryRun ?? false,
	});
}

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
