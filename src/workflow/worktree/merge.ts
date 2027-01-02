import { existsSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { redactCommandSecrets } from "../report.js";
import {
	dirtyProjectFiles,
	git,
	ignoredLocalOverwritePaths,
	pendingReason,
	pendingReasonPair,
	pendingState,
	PROJECT_PATHS,
	type BilingualMessage,
} from "../worktree-git-state.js";
import {
	countAheadCommits,
	currentBranch,
	headCommitOf,
	headTreeOf,
	ignoredArtifacts,
	probeRef,
	probeWorktreeBranch,
	resolveWorktreeBranchIdentity,
	reviewBaseOf,
	shouldKeepWorktree,
} from "./git-ops.js";
import { resolveIntegrationMergeTarget, simulateGitMergeTree } from "../worktree-integration-preview.js";
import { isAnyOrdonManagedBranch, isDepartmentWorktree, isScratchWorktree, isSnapshotWorktree } from "./paths.js";
import {
	STATE_PATHSPECS,
	type MergeTargetPlan,
	type SnapshotMergeVerification,
	type WorktreeMergeStrategy,
	type WorktreeRecord,
} from "./types.js";

/**
 * Single-source judgement of merge target and strategy: the actual merge, boss tool/runtime prechecks and CLI prechecks must all go through here,
 * so entries do not read `parentPath` or compare raw paths and reach different conclusions (especially old records whose parentPath points at a root alias).
 * The target directory is always canonicalized via canonicalDir (removing duplicate separators/symlinks) before comparing with the canonical root.
 */
export function resolveMergeTarget(
	record: WorktreeRecord,
	options: { targetDir?: string; strategy?: WorktreeMergeStrategy } = {},
): { ok: true; plan: MergeTargetPlan } | { ok: false; reason: string; reasonZh: string } {
	// The target/strategy judgement lives in the shared pure module so integration previews (Host, Rack disk,
	// `worktree show integration`, `worktree snapshot`) resolve exactly the same target as the real merge.
	return resolveIntegrationMergeTarget(record, options);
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

/**
 * Merge back to the baseline: first commit the isolated changes as one commit, then merge them into the main directory.
 *
 * On conflict **do not abort**: `git merge` stops, the conflict stays in the main directory, and the caller writes the scene path into the receipt
 * for boss to decide how to resolve. A silent abort would make "the report says done, the branch says otherwise" the norm.
 */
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
		/** Compare-And-Swap verification contract when landing a verified department integration snapshot (`snap-*`). */
		snapshotVerification?: SnapshotMergeVerification;
		/** Explicitly discard gitignored build artifacts (e.g. `dist/` created by `npm run build` gates) when cleaning up the worktree after landing tracked commits. */
		dropIgnored?: boolean;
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
	// `resolveMergeTarget` already carries the pre-migration Chinese original: pass it through so the `/ordon` command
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
	const snapshotMsg = customMsg || `ordon: ${record.taskId}`;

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
				reason: "the selected department commits touch Ordon state; merge refused. Clean those commits before merging.",
				reasonZh: "待合入的部门提交含有 Ordon 状态文件，已拒绝合并。请先处理这些提交后再合并。",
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
				reason: "the branch contains commits that touch Ordon state; the worktree was kept. Handle those commits before merging.",
				reasonZh: "分支含有 Ordon 状态的提交，已保留工作树。请处理这些提交后再合并。",
			};
		}
		// Record ignored deliverables first: add/commit cannot see them, and once the worktree is deleted after merging they are gone forever.
		// When the operator explicitly passes `dropIgnored: true`, skip keeping the worktree for disposable ignored build outputs (e.g. `dist/`).
		ignored = options.dropIgnored === true ? { ok: true, files: [], more: 0 } : ignoredArtifacts(record.path);
		const status = git(record.path, ["status", "--porcelain", "-uall", "--", ...PROJECT_PATHS]);
		if (!status.ok) {
			return { ok: false, reason: status.stderr || "cannot read worktree status", reasonZh: status.stderr || "读不到 worktree 状态" };
		}
		if (status.stdout) {
			if (options.snapshotVerification) {
				return {
					ok: false,
					reason: `Refused: snapshot ${options.snapshotVerification.snapshotId} is stale — ${record.taskId} has uncommitted changes that were not part of the verified snapshot. Commit/settle them and recreate the snapshot before merging.`,
					reasonZh: `拒绝：快照 ${options.snapshotVerification.snapshotId} 已过期——${record.taskId} 存在未提交改动，请先提交收口并重新生成快照后再合入。`,
				};
			}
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
	// Git's merge/cherry-pick overwrite-ignore default silently replaces an ignored local file when the incoming
	// branch adds that path. Detect the exact collision in the target checkout and refuse before touching it.
	const ignoredOverwrite = ignoredLocalOverwritePaths(targetDir, record.base, mergeRef);
	if (!ignoredOverwrite.ok) {
		return {
			ok: false,
			reason: `cannot inspect ignored local files in ${targetLabel}; merge aborted to avoid overwriting them (${ignoredOverwrite.error}).`,
			reasonZh: `无法检查${targetLabelZh}中被忽略的本地文件，为避免覆盖已中止合并（${ignoredOverwrite.error}）。`,
		};
	}
	if (ignoredOverwrite.files.length > 0) {
		const listed = ignoredOverwrite.files.slice(0, 20).map((file) => `- ${file}`).join("\n");
		const more = ignoredOverwrite.files.length > 20 ? `\n- ... (${ignoredOverwrite.files.length - 20} more files not listed)` : "";
		const moreZh = ignoredOverwrite.files.length > 20 ? `\n- ...（另有 ${ignoredOverwrite.files.length - 20} 个文件未列出）` : "";
		return {
			ok: false,
			reason: `${targetLabel} has ignored local files (${ignoredOverwrite.files.length}) that this merge would overwrite; merge refused to preserve them. Move, delete or un-ignore them in ${targetLabel} first, then retry:\n${listed}${more}`,
			reasonZh: `${targetLabelZh}存在被本次合并覆盖的已忽略本地文件（共 ${ignoredOverwrite.files.length} 个），为保留这些文件已拒绝合并。请先在${targetLabelZh}移走、删除或取消忽略后再重试：\n${listed}${moreZh}`,
		};
	}
	const effectiveStrategy: WorktreeMergeStrategy = resolved.plan.strategy;
	const sourceCommitRes = git(record.root, ["rev-parse", "--verify", "--quiet", `${mergeRef}^{commit}`]);
	const sourceCommitFull = sourceCommitRes.ok ? sourceCommitRes.stdout.trim() || undefined : undefined;
	const defaultNoFfMsg = `ordon: merge ${record.taskId}`;
	const defaultSquashMsg =
		record.kind === "department" && record.department
			? `ordon(${record.department}): merge the "${record.department}" department result (${record.taskId})`
			: `ordon: ${record.taskId}`;
	const baseCommitMessage = redactCommandSecrets(customMsg || (effectiveStrategy === "squash" ? defaultSquashMsg : defaultNoFfMsg));
	const trailerPattern = /(?:^|\n)Ordon-Unit:\s*\S+/;
	// Tag non-department task/workflow merges landing on a nested department branch so each first-parent
	// merge commit carries a durable unit identity (`wf-*`) for linear/selective Boss delivery.
	const commitMessage =
		isNestedTarget && !isDepartmentWorktree(record) && effectiveStrategy === "no-ff" && !trailerPattern.test(baseCommitMessage)
			? `${baseCommitMessage}\n\nOrdon-Unit: ${record.taskId}`
			: baseCommitMessage;
	// Whether squash really happened is decided entirely by locally visible state (staged difference / commit exit code); only no-ff needs a full OID comparison before and after.
	// Reading HEAD is only for display and the no-ff comparison; an unreadable HEAD never blocks the merge and takes no part in the squash judgement.
	const preOid =
		effectiveStrategy === "no-ff" || effectiveStrategy === "linear" || Boolean(options.snapshotVerification)
			? (() => {
					const headBefore = git(targetDir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
					return headBefore.ok ? headBefore.stdout.trim() : undefined;
				})()
			: undefined;
	if (options.snapshotVerification) {
		const sv = options.snapshotVerification;
		if (!preOid || preOid !== sv.expectedBaseCommit) {
			return {
				ok: false,
				reason: `Refused: snapshot ${sv.snapshotId} is stale — target ${record.base} moved (${sv.expectedBaseCommit.slice(0, 8)} → ${preOid?.slice(0, 8) ?? "unknown"}). Recreate the snapshot and re-verify before merging.`,
				reasonZh: `拒绝：快照 ${sv.snapshotId} 已过期——目标分支 ${record.base} 已变化（${sv.expectedBaseCommit.slice(0, 8)} → ${preOid?.slice(0, 8) ?? "未知"}），请重新生成快照并验证后再合入。`,
			};
		}
		if (sv.expectedSourceCommit && sourceCommitFull !== sv.expectedSourceCommit) {
			return {
				ok: false,
				reason: `Refused: snapshot ${sv.snapshotId} is stale — source ${record.taskId} moved (${sv.expectedSourceCommit.slice(0, 8)} → ${sourceCommitFull?.slice(0, 8) ?? "unknown"}). Recreate the snapshot and re-verify before merging.`,
				reasonZh: `拒绝：快照 ${sv.snapshotId} 已过期——源分支 ${record.taskId} 已变化（${sv.expectedSourceCommit.slice(0, 8)} → ${sourceCommitFull?.slice(0, 8) ?? "未知"}），请重新生成快照并验证后再合入。`,
			};
		}
		if (incremental && existsSync(record.path)) {
			const srcDirty = dirtyProjectFiles(record.path);
			if (!srcDirty.ok || srcDirty.files.length > 0) {
				return {
					ok: false,
					reason: `Refused: snapshot ${sv.snapshotId} is stale — ${record.taskId} has uncommitted changes. Commit/settle them and recreate the snapshot before merging.`,
					reasonZh: `拒绝：快照 ${sv.snapshotId} 已过期——${record.taskId} 存在未提交改动，请先提交收口并重新生成快照后再合入。`,
				};
			}
		}
	}
	const verifySnapshotTreeOrRollback = (
		actualTree: string | undefined,
	): { ok: false; reason: string; reasonZh: string; conflicting: string[] } | undefined => {
		const sv = options.snapshotVerification;
		if (!sv) return undefined;
		if (actualTree && actualTree === sv.expectedFinalTreeSha) return undefined;
		if (preOid) {
			git(targetDir, ["reset", "--hard", preOid]);
			const squashMsgPath = git(targetDir, ["rev-parse", "--git-path", "SQUASH_MSG"]);
			if (squashMsgPath.ok && squashMsgPath.stdout.trim()) {
				rmSync(resolve(targetDir, squashMsgPath.stdout.trim()), { force: true });
			}
		}
		return {
			ok: false,
			reason: `Refused: landed tree (${actualTree?.slice(0, 12) ?? "unknown"}) diverged from verified snapshot ${sv.snapshotId} tree (${sv.expectedFinalTreeSha.slice(0, 12)}); rolled back ${record.base} cleanly to ${preOid?.slice(0, 7) ?? "previous HEAD"}.`,
			reasonZh: `拒绝：实际落地树（${actualTree?.slice(0, 12) ?? "未知"}）与已验证快照 ${sv.snapshotId} 的树（${sv.expectedFinalTreeSha.slice(0, 12)}）不一致；已将 ${record.base} 干净回滚至 ${preOid?.slice(0, 7) ?? "原 HEAD"}。`,
			conflicting: [],
		};
	};
	// Commits the isolated branch still has uniquely after the merge: lets callers distinguish "the branch was empty/already merged" from "unique history remains, such as empty commits or net-zero changes".
	// squash never makes branch commits ancestors of the baseline, so this must be queried again after the merge and cannot reuse the pre-merge value.
	const unmergedCommits = (): number | undefined =>
		incremental
			? countAheadCommits(record.root, record, `refs/heads/${record.branch}`)
			: countAheadCommits(record.path, record, "HEAD");

	if (effectiveStrategy === "squash") {
		const squashed = git(targetDir, ["merge", "--squash", mergeRef]);
		if (squashed.ok) {
			// Look only at project paths: `.pi/ordon/*` pre-staged in the main directory is excluded by dirtyProjectFiles,
			// and judging "anything staged" over the whole index would drag state files the user never meant to commit into the squash commit.
			const hasStaged = !git(targetDir, ["diff", "--cached", "--quiet", "--", ...PROJECT_PATHS]).ok;
			if (!hasStaged) {
				const squashMsgPath = git(targetDir, ["rev-parse", "--git-path", "SQUASH_MSG"]);
				if (squashMsgPath.ok && squashMsgPath.stdout.trim()) {
					rmSync(resolve(targetDir, squashMsgPath.stdout.trim()), { force: true });
				}
				const treeMismatch = verifySnapshotTreeOrRollback(headTreeOf(targetDir));
				if (treeMismatch) return treeMismatch;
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
				const targetTreeFull = headTreeOf(targetDir);
				const treeMismatch = verifySnapshotTreeOrRollback(targetTreeFull);
				if (treeMismatch) return treeMismatch;
				const sha = git(targetDir, ["rev-parse", "--short", "HEAD"]);
				const headAfter = git(targetDir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
				const targetCommitFull = headAfter.ok ? headAfter.stdout.trim() || undefined : undefined;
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
				...pendingReasonPair(
					targetDir,
					after,
					true,
					detail,
					{ taskId: record.taskId, committed: committedNow, message: snapshotMsg },
					{
						en: targetLabel,
						zh: targetLabelZh,
					},
				),
				conflicting: after.conflicting,
			};
		}
		return { ok: false, reason: (squashed.stderr || squashed.stdout || "merge failed").trim(), conflicting: [] };
	}

	if (effectiveStrategy === "linear") {
		// Linear replay needs the pre-merge commit for atomic rollback and completeness verification;
		// without a readable HEAD neither can be guaranteed, so refuse before touching the target.
		if (!preOid) {
			return {
				ok: false,
				reason: `cannot read the current HEAD of ${targetLabel}; refusing linear replay because atomic rollback and content verification cannot be guaranteed.`,
				reasonZh: `读不到${targetLabelZh}当前 HEAD，无法保证原子回滚与内容完整性校验，已拒绝线性重放。`,
				conflicting: [],
			};
		}
		const revList = git(targetDir, ["rev-list", "--reverse", "--topo-order", "--parents", `HEAD..${mergeRef}`]);
		if (!revList.ok) {
			return {
				ok: false,
				reason: `cannot enumerate commits to replay linearly from ${mergeRef}: ${revList.stderr || revList.stdout}`,
				reasonZh: `无法列出 ${mergeRef} 待线性重放的提交：${revList.stderr || revList.stdout}`,
			};
		}
		const enumerated = revList.stdout
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter(Boolean)
			.map((line) => {
				const parts = line.split(/\s+/);
				return { sha: parts[0]!, parents: parts.slice(1) };
			});
		// Merge commits are skipped during replay: their combined diff carries the base-side changes too, so it cannot be
		// applied safely onto an already-updated target. Completeness is verified against the real three-way merge result
		// below, so unique content inside a merge commit (manual conflict resolution, extra files) fails explicitly instead
		// of being silently dropped while the source branch is cleaned up.
		const commits = enumerated.filter((c) => c.parents.length <= 1).map((c) => c.sha);
		const mergeCommits = enumerated.filter((c) => c.parents.length > 1).map((c) => c.sha);
		const mergeNote =
			mergeCommits.length > 0
				? ` (the branch range contains ${mergeCommits.length} merge commit(s), e.g. ${mergeCommits[0]!.slice(0, 7)}, whose unique changes a linear replay cannot safely apply)`
				: "";
		const mergeNoteZh =
			mergeCommits.length > 0
				? `（分支范围内含 ${mergeCommits.length} 个合并提交，例如 ${mergeCommits[0]!.slice(0, 7)}，其独有改动无法安全线性重放）`
				: "";
		const rollbackLinear = (): boolean => {
			const after = pendingState(targetDir);
			if (after?.kind === "cherry-pick") git(targetDir, ["cherry-pick", "--abort"]);
			else if (after) git(targetDir, ["reset", "--merge"]);
			const reset = git(targetDir, ["reset", "--hard", preOid]);
			const headNow = git(targetDir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
			return reset.ok && headNow.ok && headNow.stdout.trim() === preOid && !pendingState(targetDir);
		};
		const unverifiedRollback = (detailEn: string, detailZh: string): { reason: string; reasonZh: string } => ({
			reason: `${detailEn}; rollback to ${preOid.slice(0, 7)} could NOT be verified, so ${targetLabel} may still hold partially replayed commits or an unfinished cherry-pick — inspect and clean it manually before retrying (task branch ${record.branch} and worktree ${record.path} kept intact).`,
			reasonZh: `${detailZh}；未能确认回滚至 ${preOid.slice(0, 7)}，${targetLabelZh}可能仍残留部分重放提交或未完成的 cherry-pick，请手动检查清理后再重试（任务分支 ${record.branch} 与 worktree ${record.path} 原样保留）。`,
		});
		const failCompleteness = (detailEn: string, detailZh: string): ReturnType<typeof mergeWorktree> => {
			if (rollbackLinear()) {
				return {
					ok: false,
					reason: `${detailEn}; rolled back ${targetLabel} cleanly to ${preOid.slice(0, 7)} (task branch ${record.branch} and worktree ${record.path} kept intact).`,
					reasonZh: `${detailZh}；已将${targetLabelZh}干净回滚至 ${preOid.slice(0, 7)}（任务分支 ${record.branch} 与 worktree ${record.path} 原样保留）。`,
					conflicting: [],
				};
			}
			return { ok: false, ...unverifiedRollback(detailEn, detailZh), conflicting: [] };
		};
		const verifyLinearCompleteness = (): ReturnType<typeof mergeWorktree> | undefined => {
			const expectedMerge = simulateGitMergeTree(targetDir, preOid, mergeRef);
			if (expectedMerge.verdict !== "clean") {
				const whyEn =
					expectedMerge.verdict === "conflict"
						? `a three-way merge of ${targetLabel} and ${mergeRef} conflicts`
						: `a three-way merge of ${targetLabel} and ${mergeRef} could not be simulated (${expectedMerge.error})`;
				const whyZh =
					expectedMerge.verdict === "conflict"
						? `${targetLabelZh}与 ${mergeRef} 的三路合并存在冲突`
						: `无法模拟${targetLabelZh}与 ${mergeRef} 的三路合并（${expectedMerge.error}）`;
				return failCompleteness(
					`cannot verify that linear replay preserves the complete content of ${mergeRef}: ${whyEn}${mergeNote}`,
					`无法校验线性重放是否完整保留 ${mergeRef} 的内容：${whyZh}${mergeNoteZh}`,
				);
			}
			const actualTree = headTreeOf(targetDir);
			if (!actualTree || actualTree !== expectedMerge.treeSha) {
				return failCompleteness(
					`linear replay would lose content of ${mergeRef}${mergeNote}: replayed tree ${actualTree?.slice(0, 12) ?? "unknown"} does not match the complete three-way merge tree ${expectedMerge.treeSha.slice(0, 12)}`,
					`线性重放会丢失 ${mergeRef} 的内容${mergeNoteZh}：重放结果树 ${actualTree?.slice(0, 12) ?? "未知"} 与完整三路合并树 ${expectedMerge.treeSha.slice(0, 12)} 不一致`,
				);
			}
			return undefined;
		};
		if (commits.length === 0) {
			const incomplete = verifyLinearCompleteness();
			if (incomplete) return incomplete;
			const treeMismatch = verifySnapshotTreeOrRollback(headTreeOf(targetDir));
			if (treeMismatch) return treeMismatch;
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
		for (const sha of commits) {
			const picked = git(targetDir, ["cherry-pick", sha]);
			if (!picked.ok) {
				const detail = (picked.stderr || picked.stdout || "cherry-pick failed").trim();
				const after = pendingState(targetDir);
				const conflicting = after?.conflicting ?? [];
				const filesNote = conflicting.length > 0 ? ` (${conflicting.join(", ")})` : "";
				// A cherry-pick can also fail without any conflict (e.g. the change is already present, leaving an empty
				// pick, or Git refuses the commit); only real unmerged entries justify conflict wording and conflictAborted.
				const isConflict = conflicting.length > 0;
				// Linear replay is atomic: any failure (first commit or mid-sequence) rolls the target back cleanly,
				// so a failure never leaves half-applied commits or an unfinished cherry-pick behind.
				if (rollbackLinear()) {
					if (isConflict) {
						return {
							ok: false,
							conflictAborted: true,
							reason: `linear cherry-pick conflict on commit ${sha.slice(0, 7)} in ${targetLabel}${filesNote}${mergeNote}; rolled back cleanly to ${preOid.slice(0, 7)} (task branch ${record.branch} and worktree ${record.path} kept intact).\nraw output: ${detail}`,
							reasonZh: `在${targetLabelZh}线性重放提交 ${sha.slice(0, 7)} 时发生冲突${filesNote}${mergeNoteZh}；已干净回滚至 ${preOid.slice(0, 7)}（任务分支 ${record.branch} 与 worktree ${record.path} 原样保留）。\n原始信息：${detail}`,
							conflicting,
						};
					}
					return {
						ok: false,
						reason: `linear cherry-pick failed on commit ${sha.slice(0, 7)} in ${targetLabel} with no unmerged files (for example the change is already present or Git rejected the pick); rolled back cleanly to ${preOid.slice(0, 7)} (task branch ${record.branch} and worktree ${record.path} kept intact).\nraw output: ${detail}`,
						reasonZh: `在${targetLabelZh}线性重放提交 ${sha.slice(0, 7)} 时失败，没有未合并文件（例如该改动已存在或 Git 拒绝了该提交）；已干净回滚至 ${preOid.slice(0, 7)}（任务分支 ${record.branch} 与 worktree ${record.path} 原样保留）。\n原始信息：${detail}`,
						conflicting: [],
					};
				}
				if (after) {
					return {
						ok: false,
						...pendingReasonPair(
							targetDir,
							after,
							true,
							detail,
							{ taskId: record.taskId, committed: committedNow, message: snapshotMsg },
							{ en: targetLabel, zh: targetLabelZh },
						),
						conflicting,
					};
				}
				return {
					ok: false,
					...unverifiedRollback(
						`linear cherry-pick failed on commit ${sha.slice(0, 7)} in ${targetLabel}: ${detail}`,
						`在${targetLabelZh}线性重放提交 ${sha.slice(0, 7)} 时失败：${detail}`,
					),
					conflicting: [],
				};
			}
		}
		const incomplete = verifyLinearCompleteness();
		if (incomplete) return incomplete;
		const targetTreeFull = headTreeOf(targetDir);
		const treeMismatch = verifySnapshotTreeOrRollback(targetTreeFull);
		if (treeMismatch) return treeMismatch;
		const sha = git(targetDir, ["rev-parse", "--short", "HEAD"]);
		const headAfter = git(targetDir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
		const targetCommitFull = headAfter.ok ? headAfter.stdout.trim() || undefined : undefined;
		return {
			ok: true,
			commit: sha.stdout || undefined,
			...(resolvedCommit ? { resolvedCommit } : {}),
			...(sourceCommitFull ? { sourceCommit: sourceCommitFull } : {}),
			...(targetCommitFull ? { targetCommit: targetCommitFull } : {}),
			...(targetTreeFull ? { targetTree: targetTreeFull } : {}),
			targetBranch: record.base,
			strategy: effectiveStrategy,
			newCommit: Boolean(preOid && targetCommitFull && targetCommitFull !== preOid),
			unmergedCommits: unmergedCommits(),
			ignored: ignored.files,
			ignoredMore: ignored.more,
			ignoredOk: ignored.ok,
		};
	}

	const merged = git(targetDir, ["merge", "--no-ff", "-m", commitMessage, mergeRef]);
	if (merged.ok) {
		const targetTreeFull = headTreeOf(targetDir);
		const treeMismatch = verifySnapshotTreeOrRollback(targetTreeFull);
		if (treeMismatch) return treeMismatch;
		const sha = git(targetDir, ["rev-parse", "--short", "HEAD"]);
		// Only conclude when a complete OID was read both before and after; any unreadable state (e.g. a corrupt repo) means "unknown".
		const headAfter = git(targetDir, ["rev-parse", "HEAD"]);
		const afterOid = headAfter.ok ? headAfter.stdout.trim() : undefined;
		const newCommit = preOid && afterOid ? afterOid !== preOid : undefined;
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
			...pendingReasonPair(
				targetDir,
				after,
				true,
				detail,
				{ taskId: record.taskId, committed: committedNow, message: snapshotMsg },
				{
					en: targetLabel,
					zh: targetLabelZh,
				},
			),
			conflicting: after.conflicting,
		};
	}
	return { ok: false, reason: (merged.stderr || merged.stdout || "merge failed").trim(), conflicting: [] };
}

/** Validate a user/Boss-requested standalone branch name for `finish_wf({ exportBranch })` (fail-closed). */
export function validateExportBranchName(
	root: string,
	rawBranch: string,
): { ok: true; branch: string } | { ok: false; reason: string; reasonZh: string } {
	const branch = rawBranch.trim();
	if (!branch) {
		return {
			ok: false,
			reason: "exportBranch must be a non-empty Git branch name.",
			reasonZh: "exportBranch 必须是非空的 Git 分支名。",
		};
	}
	if (branch.startsWith("-") || branch === "HEAD" || branch.startsWith("refs/")) {
		return {
			ok: false,
			reason: `invalid exportBranch "${branch}": pass a plain branch name (e.g. "2026-12-31_fix-bug"), not HEAD, a flag, or a full refs/ path.`,
			reasonZh: `无效的 exportBranch「${branch}」：请传普通分支名（如 "2026-12-31_fix-bug"），不要传 HEAD、以 - 开头或带 refs/ 前缀。`,
		};
	}
	if (isAnyOrdonManagedBranch(branch)) {
		return {
			ok: false,
			reason: `invalid exportBranch "${branch}": "ordon/" and "ordon-team/" are reserved for Ordon internal worktree branches.`,
			reasonZh: `无效的 exportBranch「${branch}」："ordon/" 与 "ordon-team/" 为 Ordon 内部工作树分支保留前缀。`,
		};
	}
	const fmt = git(root, ["check-ref-format", "--branch", branch]);
	if (!fmt.ok) {
		return {
			ok: false,
			reason: `invalid Git branch name "${branch}": ${fmt.stderr || "failed git check-ref-format"}.`,
			reasonZh: `无效的 Git 分支名「${branch}」：${fmt.stderr || "未通过 git check-ref-format 校验"}。`,
		};
	}
	const existing = probeRef(root, `refs/heads/${branch}`);
	if (existing === "present") {
		return {
			ok: false,
			reason: `branch "${branch}" already exists; choose a fresh branch name (exportBranch never overwrites an existing branch).`,
			reasonZh: `分支「${branch}」已存在；请换一个新分支名（exportBranch 不会覆盖已有分支）。`,
		};
	}
	if (existing === "unknown") {
		return {
			ok: false,
			reason: `cannot verify whether branch "${branch}" already exists; refusing to export conservatively.`,
			reasonZh: `无法确认分支「${branch}」是否已存在，保守拒绝导出。`,
		};
	}
	return { ok: true, branch };
}

/**
 * Export an accepted isolated pipeline worktree (`wt/<wfId>`) onto a new standalone local branch
 * based on its baseline commit **without modifying the root checkout's HEAD, index, or working tree**.
 *
 * - Default (`strategy: "squash"`): creates one clean commit via `git commit-tree` parented on `baseCommit`.
 * - `strategy: "linear"` / `"no-ff"`: points the new branch directly at the worktree's HEAD commit chain.
 * - Creates `refs/heads/<exportBranch>` atomically with `git update-ref ... ""` so an existing branch is never overwritten.
 */
export function exportWorktreeToBranch(
	record: WorktreeRecord,
	rawBranch: string,
	options: {
		strategy?: WorktreeMergeStrategy;
		message?: string;
		dropIgnored?: boolean;
		snapshotVerification?: SnapshotMergeVerification;
	} = {},
):
	| {
			ok: true;
			branch: string;
			commit: string;
			fullCommit: string;
			baseCommit: string;
			strategy: WorktreeMergeStrategy;
	  }
	| { ok: false; reason: string; reasonZh: string } {
	if (isScratchWorktree(record) || isSnapshotWorktree(record) || isDepartmentWorktree(record)) {
		return {
			ok: false,
			reason: `exportBranch only supports isolated pipeline worktrees (wt/<wfId>); ${record.taskId} is a ${record.kind ?? "non-pipeline"} worktree.`,
			reasonZh: `exportBranch 仅支持隔离流水线工作树（wt/<wfId>）；${record.taskId} 是 ${record.kind ?? "非流水线"} 工作树。`,
		};
	}
	const validated = validateExportBranchName(record.root, rawBranch);
	if (!validated.ok) return validated;
	const exportBranch = validated.branch;

	if (!existsSync(record.path)) {
		return { ok: false, reason: `worktree is gone: ${record.path}`, reasonZh: `worktree 不见了：${record.path}` };
	}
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

	// Prefer `reviewBaseOf(record)` (live merge-base with the baseline branch) so a synced worktree exports
	// only its own changes parented on the synced baseline rather than bundling upstream commits into the PR diff.
	const baseCandidate = reviewBaseOf(record) || record.baseCommit?.trim() || (record.base ? `refs/heads/${record.base}` : "");
	const baseRes = baseCandidate ? git(record.root, ["rev-parse", "--verify", "--quiet", `${baseCandidate}^{commit}`]) : { ok: false, stdout: "", stderr: "" };
	const baseOid = baseRes.ok ? baseRes.stdout.trim() : "";
	if (!baseOid) {
		return {
			ok: false,
			reason: `cannot resolve baseline commit for worktree ${record.taskId} (base=${record.base || "unknown"}).`,
			reasonZh: `无法解析工作树 ${record.taskId} 的基线提交（base=${record.base || "未知"}）。`,
		};
	}

	const history = git(record.path, ["log", "--full-history", "-m", "-1", "--format=%H", `${baseOid}..HEAD`, "--", ...STATE_PATHSPECS]);
	if (!history.ok) {
		return {
			ok: false,
			reason: history.stderr || "cannot read the worktree commit history",
			reasonZh: history.stderr || "读不到 worktree 提交历史",
		};
	}
	if (history.stdout) {
		return {
			ok: false,
			reason: "the branch contains commits that touch Ordon state; refusing to export.",
			reasonZh: "分支含有 Ordon 状态的提交，已拒绝导出。",
		};
	}

	if (options.dropIgnored !== true) {
		const ignored = ignoredArtifacts(record.path);
		if (shouldKeepWorktree(ignored)) {
			const shown = ignored.files.slice(0, 5);
			const listedEn = ignored.ok
				? shown.length > 0
					? ` (${shown.join(", ")}${ignored.more > 0 ? ` +${ignored.more} more` : ""})`
					: ""
				: " (ignored deliverables could not be verified)";
			const listedZh = ignored.ok
				? shown.length > 0
					? `（${shown.join("、")}${ignored.more > 0 ? ` 等 ${shown.length + ignored.more} 个` : ""}）`
					: ""
				: "（无法确认被忽略的交付文件）";
			return {
				ok: false,
				reason: `worktree ${record.branch} has ignored deliverables that never entered a commit${listedEn}; refusing to export and clean up. Pass dropIgnored: true if these are disposable build outputs (e.g. dist/).`,
				reasonZh: `工作树 ${record.branch} 中存在未纳入提交的被忽略文件${listedZh}，已拒绝导出并清理。若这些只是临时构建产物（如 dist/），请传 dropIgnored: true 忽略并导出结单。`,
			};
		}
	}

	const status = git(record.path, ["status", "--porcelain", "-uall", "--", ...PROJECT_PATHS]);
	if (!status.ok) {
		return {
			ok: false,
			reason: status.stderr || "cannot read worktree status",
			reasonZh: status.stderr || "读不到 worktree 状态",
		};
	}
	const customMsg = options.message?.trim() ?? "";
	const commitMessage = redactCommandSecrets(customMsg || `ordon: ${record.taskId}`);
	if (status.stdout) {
		if (options.snapshotVerification) {
			return {
				ok: false,
				reason: `Refused: snapshot ${options.snapshotVerification.snapshotId} is stale — ${record.taskId} has uncommitted changes that were not part of the verified snapshot.`,
				reasonZh: `拒绝：快照 ${options.snapshotVerification.snapshotId} 已过期——${record.taskId} 存在未提交改动。`,
			};
		}
		const added = git(record.path, ["add", "-A", "--", ...PROJECT_PATHS]);
		if (!added.ok) {
			return { ok: false, reason: `git add failed: ${added.stderr}`, reasonZh: `git add 失败：${added.stderr}` };
		}
		const committed = git(record.path, ["commit", "--only", "-m", commitMessage, "--", ...PROJECT_PATHS]);
		if (!committed.ok) {
			return {
				ok: false,
				reason: `commit failed: ${committed.stderr || committed.stdout}`,
				reasonZh: `提交失败：${committed.stderr || committed.stdout}`,
			};
		}
	}

	const wtHead = headCommitOf(record.path);
	const wtTree = headTreeOf(record.path);
	const baseTreeRes = git(record.root, ["rev-parse", "--verify", "--quiet", `${baseOid}^{tree}`]);
	const baseTree = baseTreeRes.ok ? baseTreeRes.stdout.trim() : "";
	if (!wtHead || !wtTree || !baseTree) {
		return {
			ok: false,
			reason: `cannot read commit/tree SHA for worktree ${record.taskId} or baseline ${baseOid.slice(0, 9)}.`,
			reasonZh: `无法读取工作树 ${record.taskId} 或基线 ${baseOid.slice(0, 9)} 的提交/树对象。`,
		};
	}
	if (options.snapshotVerification && wtTree !== options.snapshotVerification.expectedFinalTreeSha) {
		return {
			ok: false,
			reason: `Refused: worktree ${record.taskId} tree ${wtTree.slice(0, 12)} does not match verified snapshot ${options.snapshotVerification.snapshotId} (${options.snapshotVerification.expectedFinalTreeSha.slice(0, 12)}).`,
			reasonZh: `拒绝：工作树 ${record.taskId} 的内容树 ${wtTree.slice(0, 12)} 与已验证快照 ${options.snapshotVerification.snapshotId} 不一致。`,
		};
	}

	const effectiveStrategy: WorktreeMergeStrategy = options.strategy ?? "squash";
	let targetCommitSha = wtHead;
	if (effectiveStrategy === "squash") {
		if (wtTree === baseTree) {
			return {
				ok: false,
				reason: `worktree ${record.taskId} has no file changes relative to baseline ${baseOid.slice(0, 9)}; nothing to export onto "${exportBranch}".`,
				reasonZh: `工作树 ${record.taskId} 相对基线 ${baseOid.slice(0, 9)} 无文件改动，无需导出到分支「${exportBranch}」。`,
			};
		}
		const created = git(record.root, ["commit-tree", wtTree, "-p", baseOid, "-m", commitMessage]);
		if (!created.ok || !created.stdout.trim()) {
			return {
				ok: false,
				reason: `git commit-tree failed while creating export commit for "${exportBranch}": ${created.stderr || created.stdout}`,
				reasonZh: `为分支「${exportBranch}」创建导出提交失败（git commit-tree）：${created.stderr || created.stdout}`,
			};
		}
		targetCommitSha = created.stdout.trim();
	} else {
		const ahead = git(record.root, ["rev-list", "--count", `${baseOid}..${wtHead}`]);
		if (!ahead.ok || Number(ahead.stdout.trim()) <= 0) {
			return {
				ok: false,
				reason: `worktree ${record.taskId} has no commits ahead of baseline ${baseOid.slice(0, 9)}; nothing to export onto "${exportBranch}".`,
				reasonZh: `工作树 ${record.taskId} 相对基线 ${baseOid.slice(0, 9)} 无新增提交，无需导出到分支「${exportBranch}」。`,
			};
		}
	}

	// Empty old-oid "" guarantees atomic create-only (fails cleanly if another process raced to create the branch).
	const refRes = git(record.root, ["update-ref", `refs/heads/${exportBranch}`, targetCommitSha, ""]);
	if (!refRes.ok) {
		return {
			ok: false,
			reason: `failed to create branch "${exportBranch}": ${refRes.stderr || refRes.stdout}`,
			reasonZh: `创建分支「${exportBranch}」失败：${refRes.stderr || refRes.stdout}`,
		};
	}

	return {
		ok: true,
		branch: exportBranch,
		commit: targetCommitSha.slice(0, 9),
		fullCommit: targetCommitSha,
		baseCommit: baseOid.slice(0, 9),
		strategy: effectiveStrategy,
	};
}
