import { existsSync } from "node:fs";
import { isCleanSyncMergeCommit } from "../dept-unit-inspect.js";
import {
	dirtyProjectFiles,
	git,
	pendingGitState,
	probeBranchTreeEquivalence,
	PROJECT_PATHS,
	type WorktreeLandingRecord,
	type WorktreeLandingScope,
} from "../worktree-git-state.js";
import {
	countAheadCommits,
	headCommitOf,
	ignoredArtifacts,
	probeRef,
	resolveWorktreeBranchIdentity,
	shouldKeepWorktree,
} from "./git-ops.js";
import { isSnapshotWorktree } from "./paths.js";
import { buildProjectContentTree } from "../worktree-integration-preview.js";
import type {
	SnapshotBaseState,
	SnapshotDriftReport,
	WorktreeDeliveryInspection,
	WorktreeRecord,
	WorktreeValidity,
} from "./types.js";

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
			if (input.treeOid) {
				// Dirty input captured at snapshot time: the recorded virtual commit lives on no ref and the input was uncommitted by design,
				// so compare the real HEAD and the content tree OID rebuilt with the same temporary-index logic used at capture time.
				// Rebuilding is read-only: object writes go to a temporary object directory, never the repository object store.
				if (!liveHead) {
					unknownProbes.push(`${input.id} (head commit unknown)`);
				} else {
					if (!input.head) {
						unknownProbes.push(`${input.id} (recorded head commit missing)`);
					} else if (liveHead !== input.head) {
						driftedInputs.push(`${input.id} (${input.head.slice(0, 8)} → ${liveHead.slice(0, 8)})`);
					}
					const rebuilt = buildProjectContentTree(live.path, liveHead, { isolatedObjects: true });
					if (!rebuilt.ok) {
						unknownProbes.push(`${input.id} (content tree unknown)`);
					} else if (rebuilt.treeOid !== input.treeOid) {
						driftedInputs.push(
							`${input.id} (tree ${input.treeOid.slice(0, 8)} → ${rebuilt.treeOid.slice(0, 8)})`,
						);
					}
				}
				continue;
			}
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

/**
 * Check whether an isolated worktree is still "valid" (uncommitted changes, commits not merged into the baseline, or ignored deliverables).
 *
 * The judgement is conservative: a missing baseline, branch mismatch or failed git query all yield `valid: true` and keep the scene, never deleting unmerged results.
 */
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

	const status = git(record.path, ["status", "--porcelain", "-uall", "--", ...PROJECT_PATHS]);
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

		// First-parent delivery units on targetHead..branchHead. Clean base-sync merges (`worktree sync` merging the
		// baseline into the branch without conflict resolution) deliver no unit of their own, so they are excluded
		// from the coverage count instead of inflating the unmerged unit count (same judgement as dept-unit-inspect
		// via `isCleanSyncMergeCommit`, keyed on the live target baseline head). Only clean sync merges are excluded:
		// parentless (orphan) commits stay counted (`isCleanSyncMergeCommit` is false for fewer than two parents).
		const fpRes = git(record.root, ["log", "--first-parent", "--format=%H%x1f%P", `${targetHead}..${branchHead}`]);
		const unitShas = fpRes.ok
			? fpRes.stdout
					.split(/\r?\n/)
					.map((line) => line.trim())
					.filter(Boolean)
					.map((line) => {
						const [sha = "", parentsRaw = ""] = line.split("\x1f");
						return { sha: sha.trim(), parents: parentsRaw.trim().split(/\s+/).filter(Boolean) };
					})
					.filter(({ sha }) => sha.length > 0)
					.filter(({ sha, parents }) => !isCleanSyncMergeCommit(record.root, sha, parents, targetHead))
					.map(({ sha }) => sha)
			: [];
		let coveredCount = 0;
		for (const sha of unitShas) {
			if (validSourceCommits.has(sha)) {
				coveredCount += 1;
				continue;
			}
			if (branchLandingCommits.some((bc) => git(record.root, ["merge-base", "--is-ancestor", sha, bc]).ok)) {
				coveredCount += 1;
			}
		}
		const uncoveredCount = Math.max(0, unitShas.length - coveredCount);
		const allLanded =
			branchLandingCoversHead ||
			(unitShas.length > 0 && uncoveredCount === 0) ||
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
