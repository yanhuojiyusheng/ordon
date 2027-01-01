import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { teamStateDirs } from "../../project/paths.js";
import { redactCommandSecrets } from "../report.js";
import {
	dirtyProjectFiles,
	git,
	pendingReason,
	pendingState,
	PROJECT_PATHS,
	splitNul,
	verifyLinkedWorktreeGitIntegrity,
} from "../worktree-git-state.js";
import { canonicalDir, isAnyOrdonManagedBranch, isProtectedTrunkBranch, listedPathMayExist } from "./paths.js";
import {
	DEPENDENCY_PATHSPECS,
	IGNORED_DELIVERY_LIMIT,
	STATE_PATHSPECS,
	WorktreeError,
	type RepoProbe,
	type WorktreeBranchProbe,
	type WorktreeChangeState,
	type WorktreeRecord,
} from "./types.js";

/**
 * Distinguish "the ref is definitely absent" from "the query itself failed".
 *
 * `git show-ref --verify --quiet` exits 1 only when the ref is absent; any other failure (git missing, dubious ownership,
 * a broken repository, an injected shim) means the ref may still exist. Treating the latter as absent deletes live branches
 * and indexes, so every cleanup decision must use this probe instead of `git(...).ok`.
 */
export type RefProbe = "present" | "absent" | "unknown";

export function probeRef(root: string, ref: string): RefProbe {
	const res = git(root, ["show-ref", "--verify", "--quiet", ref]);
	if (res.ok) return "present";
	return res.status === 1 ? "absent" : "unknown";
}

/**
 * Three-state Git ancestry probe (`git merge-base --is-ancestor`).
 * Exits 0 => `"yes"`, 1 => `"no"`, anything else (missing git/corrupt repo) => `"unknown"` (fail closed).
 */
export function isCommitAncestorOf(
	root: string,
	ancestorCommit: string,
	descendantRef: string,
): "yes" | "no" | "unknown" {
	const anc = ancestorCommit.trim();
	const desc = descendantRef.trim();
	if (!anc || !desc) return "unknown";
	const res = git(root, ["merge-base", "--is-ancestor", anc, desc]);
	if (res.ok) return "yes";
	return res.status === 1 ? "no" : "unknown";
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
 * Verify a worktree's repository/branch identity and return the effective branch checked out at HEAD.
 *
 * A failed `repoRoot`/`symbolic-ref` probe must not be reported as "the branch does not match": that wording hides a probe failure
 * and pushes the user toward manual branch surgery. For isolated task worktrees (`kind !== "department"`), member-created local
 * replay/candidate branches (e.g. `ret/...`, `replay-...`, `candidate/...`, `b-chain`) are accepted safely while still hard-blocking
 * detached HEADs, department-worktree branch drift, protected trunk/baseline branches (`record.base`, `main`, `master`, root HEAD),
 * and any other Ordon-managed temporary or department branch (`ordon/*`, `ordon-team/*`).
 */
export function resolveWorktreeBranchIdentity(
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
		isAnyOrdonManagedBranch(actualBranch)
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

export function candidateRoots(dir: string): string[] {
	return rootSnapshot(dir).roots;
}

export function candidateStateDirs(dir: string, teamName: string): string[] {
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

/**
 * Probe whether the isolated checkout has commits or working-tree changes.
 * Fail-closed: a failed `git status` or a HEAD probe that cannot be compared against `baseCommit` returns "unknown" instead of claiming the worktree is clean.
 */
export function worktreeChangeState(record: WorktreeRecord): WorktreeChangeState {
	const status = git(record.path, ["status", "--porcelain", "-uall"]);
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

/** Inspect whether a git worktree directory has uncommitted/untracked project files (excluding `.pi/ordon*`). */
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
 * Create a local checkpoint commit on a pipeline-owned shared worktree (`ordon/<wfId>`),
 * staging only `PROJECT_PATHS` (never `.pi/ordon/` state directories).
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
	const integrity = verifyLinkedWorktreeGitIntegrity(worktreePath);
	if (!integrity.ok) {
		return {
			ok: false,
			reason: integrity.reason,
			reasonZh: integrity.reasonZh,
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
		// Never commit Ordon state directories into the merge commit even if something pre-staged them.
		git(worktreePath, ["reset", "-q", "HEAD", "--", ...STATE_PATHSPECS]);
		const committed = git(worktreePath, ["commit", "--no-edit"]);
		if (!committed.ok) {
			const cleanMsg = redactCommandSecrets(message).replace(/[\r\n]+/g, " ").trim() || "ordon: complete sync merge";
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
	const status = git(worktreePath, ["status", "--porcelain", "-uall", "--", ...PROJECT_PATHS]);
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
	const cleanMsg = redactCommandSecrets(message).replace(/[\r\n]+/g, " ").trim() || "ordon: checkpoint";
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

export type CommitWorktreeChangesResult =
	| {
			ok: true;
			commit: string;
			fullCommit: string;
			filesCommitted: string[];
			remainingDirty: string[];
			remainingMore: number;
			mergeCompleted?: boolean;
	  }
	| { ok: false; reason: string; reasonZh: string };

const FORBIDDEN_COMMIT_PREFIXES = [".pi/ordon", ".pi/ordon-locks", ".git"];
const FORBIDDEN_COMMIT_BASENAMES = new Set([".ordon-tmp-owner.json"]);

function normalizeCommitFilePaths(
	worktreePath: string,
	rawFiles: readonly string[],
): { ok: true; files: string[] } | { ok: false; reason: string; reasonZh: string } {
	const rootReal = canonicalDir(worktreePath);
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of rawFiles) {
		const trimmed = String(raw ?? "").trim();
		if (!trimmed) {
			return {
				ok: false,
				reason: "commit files list contains an empty path.",
				reasonZh: "提交文件列表中包含空路径。",
			};
		}
		const resolved = isAbsolute(trimmed) ? resolve(trimmed) : resolve(rootReal, trimmed);
		const rel = relative(rootReal, resolved).replace(/\\/g, "/").replace(/\/+$/, "");
		if (!rel || rel === "." || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) {
			return {
				ok: false,
				reason: `commit path "${trimmed}" escapes the worktree (${worktreePath}).`,
				reasonZh: `提交路径「${trimmed}」越出了当前工作树目录（${worktreePath}）。`,
			};
		}
		if (rel.startsWith("-")) {
			return {
				ok: false,
				reason: `invalid commit path "${trimmed}".`,
				reasonZh: `无效的提交路径「${trimmed}」。`,
			};
		}
		const segments = rel.split("/");
		const last = segments.at(-1) ?? "";
		const isForbidden =
			FORBIDDEN_COMMIT_BASENAMES.has(last) ||
			FORBIDDEN_COMMIT_PREFIXES.some((prefix) => rel === prefix || rel.startsWith(`${prefix}/`));
		if (isForbidden) {
			return {
				ok: false,
				reason: `refusing to commit internal Ordon/Git state path "${rel}".`,
				reasonZh: `拒绝提交 Ordon/Git 内部状态路径「${rel}」。`,
			};
		}
		if (!seen.has(rel)) {
			seen.add(rel);
			out.push(rel);
		}
	}
	return { ok: true, files: out };
}

/**
 * Parse `git status --porcelain -z` output into the full changed path list: both sides of renames/copies are kept,
 * so writeScope validation covers every path the commit will touch.
 */
function parsePorcelainZPaths(raw: string): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	const tokens = splitNul(raw);
	for (let i = 0; i < tokens.length; i += 1) {
		const tok = tokens[i]!;
		if (!tok || tok.length < 4) continue;
		const statusCode = tok.slice(0, 2);
		const add = (path: string | undefined) => {
			if (path && !seen.has(path)) {
				seen.add(path);
				out.push(path);
			}
		};
		add(tok.slice(3));
		if (statusCode.includes("R") || statusCode.includes("C")) {
			add(tokens[i + 1]);
			i += 1;
		}
	}
	return out;
}

/**
 * Full dirty project file list (no display cap, `-uall` expands untracked directories): the validation set must equal
 * the actual files the commit lands, including pending merge completion.
 */
function fullDirtyProjectFiles(
	worktreePath: string,
	pathspecs: readonly string[] = PROJECT_PATHS,
): { ok: true; files: string[] } | { ok: false; stderr: string } {
	const status = git(worktreePath, ["status", "--porcelain", "-z", "-uall", "--", ...pathspecs]);
	if (!status.ok) return { ok: false, stderr: status.stderr };
	return { ok: true, files: parsePorcelainZPaths(status.stdout) };
}

/**
 * Create an explicit host-proxied commit inside a Ordon-managed worktree (`wf-*`, `dept-*`, or `scratch-*`),
 * allowing sandboxed workers and managers to make clean atomic commits on their own branch without ever opening
 * shared `.git/objects` or `.git/refs` inside Linux `bwrap`.
 */
export function commitWorktreeChanges(
	worktreePath: string,
	message: string,
	options: {
		files?: readonly string[];
		validateFiles?: (files: readonly string[], worktreePath: string) => string | undefined;
	} = {},
): CommitWorktreeChangesResult {
	if (!worktreePath || !existsSync(worktreePath)) {
		return {
			ok: false,
			reason: `worktree directory does not exist: ${worktreePath}`,
			reasonZh: `工作树目录不存在：${worktreePath}`,
		};
	}
	const integrity = verifyLinkedWorktreeGitIntegrity(worktreePath);
	if (!integrity.ok) {
		return {
			ok: false,
			reason: integrity.reason,
			reasonZh: integrity.reasonZh,
		};
	}
	const cleanMsg = redactCommandSecrets(message).trim();
	if (!cleanMsg) {
		return {
			ok: false,
			reason: "commit message cannot be empty.",
			reasonZh: "提交说明不能为空。",
		};
	}

	const pending = pendingState(worktreePath);
	if (pending && pending.kind !== "merge") {
		const reason = pendingReason(worktreePath, pending, false);
		return { ok: false, reason: reason.en, reasonZh: reason.zh };
	}

	let normalizedFiles: string[] | undefined;
	if (options.files !== undefined) {
		if (options.files.length === 0) {
			return {
				ok: false,
				reason: "files must contain at least one path (or omit files to commit all project changes).",
				reasonZh: "files 至少需要包含一个文件路径（或省略 files 以提交全部项目改动）。",
			};
		}
		const norm = normalizeCommitFilePaths(worktreePath, options.files);
		if (!norm.ok) return norm;
		normalizedFiles = norm.files;
	}

	if (pending?.kind === "merge") {
		if (normalizedFiles) {
			return {
				ok: false,
				reason: "cannot commit a subset of files while a sync merge is in progress; resolve conflicts and omit files to complete the merge commit.",
				reasonZh: "同步合并进行中不能仅提交部分文件；请解决冲突后省略 files 完成合并提交。",
			};
		}
		const check = findUnresolvedMergeConflicts(worktreePath);
		if (check.unresolvedFiles.length > 0) {
			const files = check.unresolvedFiles.join(", ");
			return {
				ok: false,
				reason: `cannot complete pending sync merge: unresolved conflict markers remain in ${files}`,
				reasonZh: `无法完成待决的同步合并：以下文件仍存在未解决的冲突标记：${files}`,
			};
		}
		if (options.validateFiles) {
			const dirty = fullDirtyProjectFiles(worktreePath);
			if (!dirty.ok) {
				return {
					ok: false,
					reason: `cannot verify dirty files before completing merge: ${dirty.stderr}`,
					reasonZh: `完成合并前无法校验待提交文件列表：${dirty.stderr}`,
				};
			}
			const scopeErr = options.validateFiles(dirty.files, worktreePath);
			if (scopeErr) return { ok: false, reason: scopeErr, reasonZh: scopeErr };
		}
		const added = git(worktreePath, ["add", "-A", "--", ...PROJECT_PATHS]);
		if (!added.ok) {
			return {
				ok: false,
				reason: `git add failed while completing merge: ${added.stderr}`,
				reasonZh: `完成合并时 git add 失败：${added.stderr}`,
			};
		}
		git(worktreePath, ["reset", "-q", "HEAD", "--", ...STATE_PATHSPECS]);
		const committed = git(worktreePath, ["commit", "-m", cleanMsg]);
		if (!committed.ok) {
			return {
				ok: false,
				reason: `merge completion commit failed: ${committed.stderr || committed.stdout}`,
				reasonZh: `完成合并提交失败：${committed.stderr || committed.stdout}`,
			};
		}
		const fullCommit = headCommitOf(worktreePath) ?? "";
		const filesOut = git(worktreePath, ["diff-tree", "--no-commit-id", "--name-only", "-r", "-m", "--first-parent", "HEAD"]);
		const filesCommitted = filesOut.ok
			? filesOut.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
			: [];
		const rem = dirtyProjectFiles(worktreePath);
		return {
			ok: true,
			commit: fullCommit.slice(0, 7) || "HEAD",
			fullCommit,
			filesCommitted,
			remainingDirty: rem.ok ? rem.files : [],
			remainingMore: rem.ok ? rem.more : 0,
			mergeCompleted: true,
		};
	}

	// Explicit files are literal paths (never Git pathspec patterns), so a glob cannot expand past the validated set.
	const literalPathspecs = normalizedFiles?.map((file) => `:(literal)${file}`);
	const dirty = fullDirtyProjectFiles(worktreePath, literalPathspecs ?? PROJECT_PATHS);
	if (!dirty.ok) {
		return {
			ok: false,
			reason: literalPathspecs
				? `cannot read worktree status for specified file(s): ${dirty.stderr}`
				: `cannot enumerate full dirty file list for writeScope validation: ${dirty.stderr}`,
			reasonZh: literalPathspecs
				? `读不到指定文件的 worktree 状态：${dirty.stderr}`
				: `无法列出完整改动文件列表以校验 writeScope：${dirty.stderr}`,
		};
	}
	if (dirty.files.length === 0) {
		return {
			ok: false,
			reason: normalizedFiles
				? `nothing to commit in specified file(s): ${normalizedFiles.join(", ")}`
				: "nothing to commit (working tree is clean).",
			reasonZh: normalizedFiles
				? `指定文件没有可提交的改动：${normalizedFiles.join(", ")}`
				: "没有可提交的改动（工作区干净）。",
		};
	}
	if (options.validateFiles) {
		const scopeErr = options.validateFiles(dirty.files, worktreePath);
		if (scopeErr) return { ok: false, reason: scopeErr, reasonZh: scopeErr };
	}
	// Explicit files commit exactly the literal changed paths that were validated; omitting files commits all project changes.
	const pathspecs = literalPathspecs ? dirty.files.map((file) => `:(literal)${file}`) : [...PROJECT_PATHS];
	const added = git(worktreePath, ["add", "-A", "--", ...pathspecs]);
	if (!added.ok) {
		return {
			ok: false,
			reason: `git add failed: ${added.stderr}`,
			reasonZh: `git add 失败：${added.stderr}`,
		};
	}
	const committed = git(worktreePath, ["commit", "--only", "-m", cleanMsg, "--", ...pathspecs]);
	if (!committed.ok) {
		return {
			ok: false,
			reason: `commit failed: ${committed.stderr || committed.stdout}`,
			reasonZh: `提交失败：${committed.stderr || committed.stdout}`,
		};
	}
	const fullCommit = headCommitOf(worktreePath) ?? "";
	const filesOut = git(worktreePath, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]);
	const filesCommitted = filesOut.ok
		? filesOut.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
		: [];
	const rem = dirtyProjectFiles(worktreePath);
	return {
		ok: true,
		commit: fullCommit.slice(0, 7) || "HEAD",
		fullCommit,
		filesCommitted,
		remainingDirty: rem.ok ? rem.files : [],
		remainingMore: rem.ok ? rem.more : 0,
	};
}

/** Generated cache files/directories that never count as ignored deliverables. */
const GENERATED_CACHE_DIRS = new Set([
	"__pycache__",
	".pytest_cache",
	".mypy_cache",
	".ruff_cache",
	".cache",
	".turbo",
	".vite",
	".vite-temp",
	".parcel-cache",
]);

function isGeneratedCacheArtifact(path: string): boolean {
	const segments = path.split("/");
	const name = segments.at(-1) ?? "";
	if (
		name.endsWith(".pyc") ||
		name.endsWith(".pyo") ||
		name.endsWith(".tsbuildinfo") ||
		name === ".eslintcache" ||
		name === ".stylelintcache" ||
		name === ".DS_Store"
	) {
		return true;
	}
	return segments.some((segment) => GENERATED_CACHE_DIRS.has(segment));
}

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

export function countAheadCommits(cwd: string, record: WorktreeRecord, targetRef: string): number | undefined {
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
