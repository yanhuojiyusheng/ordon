import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { withStateLock } from "../../project/lock.js";
import { DEFAULT_TEAM, stewardPaths, stewardRoot } from "../../project/paths.js";
import { writeJsonAtomic } from "../../team/team.js";
import { redactCommandSecrets } from "../report.js";
import { readRegularFileSync } from "../safe-read-file.js";
import { dirtyProjectFiles, git, pendingGitState, probeBranchTreeEquivalence, PROJECT_PATHS } from "../worktree-git-state.js";
import { isDirty, probeRef, probeWorktreeBranch, repoRoot, resolveWorktreeBranchIdentity } from "./git-ops.js";
import { claimWorktree, releaseClaim, sleepSync } from "./locks.js";
import { projectWorktreeNodeModules } from "./node-modules.js";
import {
	assertMemberWorktreeInside,
	canonicalDir,
	isDepartmentWorktree,
	isWorktreeBranch,
	recordFile,
	worktreeBranch,
	worktreePath,
} from "./paths.js";
import { WorktreeError, type WorktreeRecord, type WorktreeSnapshotInput } from "./types.js";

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
		throw new WorktreeError(
			`worktree already awaiting review: ${path} (claim file: ${path}.claim)`,
			`已有待验收 worktree：${path}（占位文件：${path}.claim）`,
		);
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
		: {
				ok: false,
				reason: retried.stderr || deleted.stderr || "branch delete failed",
				reasonZh: retried.stderr || deleted.stderr || "分支删除失败",
			};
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
			inputs: options.inputs.map((item) => ({
				id: item.id,
				commit: item.commit,
				...(item.head ? { head: item.head } : {}),
				...(item.treeOid ? { treeOid: item.treeOid } : {}),
			})),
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

/**
 * Materialize an immutable detached-HEAD `kind: "snapshot"` worktree pinned to an existing commit
 * (`commitSha`) of a workflow's pipeline worktree so `drain`-enabled read-only evaluators remain
 * isolated from concurrent speculative rework on `wt/<wfId>`.
 *
 * Intentionally omits `snapshotMeta` (which tracks multi-workflow `merge-tree` integration previews)
 * and binds `ownerTaskId: options.workflowId` so lifecycle closeout can sweep all pinned snapshots of `workflowId`.
 */
export function createCommitSnapshotWorktree(options: {
	root: string;
	stateRoot?: string;
	teamName?: string;
	snapshotId: string;
	sourceDir: string;
	commitSha: string;
	baseBranch: string;
	baseCommit: string;
	workflowId: string;
	owner: string;
	department?: string;
	parentPath?: string;
}): WorktreeRecord {
	const repo = repoRoot(options.root);
	if (!repo) {
		throw new WorktreeError("not inside a git repository; cannot create commit snapshot.", "不在 git 仓库中，无法创建提交快照。");
	}
	const anchor = options.stateRoot ?? repo;
	const teamName = options.teamName ?? DEFAULT_TEAM;
	const checkoutPath = worktreePath(anchor, options.snapshotId, teamName);
	mkdirSync(dirname(checkoutPath), { recursive: true });
	const added = git(options.sourceDir, ["worktree", "add", "--detach", checkoutPath, options.commitSha]);
	if (!added.ok) {
		throw new WorktreeError(
			`failed to materialize pinned workflow snapshot worktree: ${added.stderr || added.stdout || "git worktree add failed"}`,
			`落盘工作流固定快照工作树失败：${added.stderr || added.stdout || "git worktree add 失败"}`,
		);
	}
	const canonicalCheckout = canonicalDir(checkoutPath);
	const canonicalRepo = canonicalDir(repo);
	const canonicalParent = options.parentPath ? canonicalDir(options.parentPath) : undefined;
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
		ownerTaskId: options.workflowId,
		...(options.department !== undefined ? { department: options.department.trim() } : {}),
		kind: "snapshot",
		...(canonicalParent && canonicalParent !== canonicalRepo ? { parentPath: canonicalParent } : {}),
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
