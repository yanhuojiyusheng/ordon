import { existsSync } from "node:fs";
import { dirtyProjectFiles, git, pendingReasonPair, pendingState } from "../worktree-git-state.js";
import { checkpointWorktreeCommit, probeRef, resolveWorktreeBranchIdentity } from "./git-ops.js";
import { projectWorktreeNodeModules } from "./node-modules.js";
import type { WorktreeRecord } from "./types.js";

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
