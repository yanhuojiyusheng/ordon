import { basename } from "node:path";
import { ProjectBusyError } from "../../project/lock.js";
import { readWorkflowLedger } from "../graph-store.js";
import { readTasks } from "../task-journal.js";
import { readTaskLedger } from "../task-store.js";
import {
	acquireWorktreeLock,
	createWorktree,
	inspectWorktreeDeliveryState,
	isDepartmentWorktree,
	isScratchWorktree,
	isSnapshotWorktree,
	pruneOrphanStewardBranches,
	pruneStaleWorktreeArtifactsDetailed,
	pruneStaleWorktreeLocks,
	removeHeldLockFile,
	removeWorktree,
	sanitizeScratchTag,
	scratchWorktreeId,
	worktreeLockFile,
	type WorktreeRecord,
} from "../worktree.js";
import { reviewWorktree } from "./coordinator-locks.js";
import {
	DROP_VERB,
	MAX_SCRATCH_WORKTREES_PER_MEMBER,
	MAX_SCRATCH_WORKTREES_PER_TASK,
	appendListProbeFailures,
	deepestFirst,
	dependentWorktrees,
	discardDeliveryRefusal,
	executionClaimRefusal,
	msg,
	type CoordinatorState,
} from "./coordinator-shared.js";

export function discardWorktree(
	state: CoordinatorState,
	taskId: string,
	options: { force?: boolean } = {},
): { ok: boolean; message: string; messageZh?: string } {
	return reviewWorktree(
		state,
		taskId,
		DROP_VERB,
		(record) => {
			const effectiveForce = options.force === true || isScratchWorktree(record) || isSnapshotWorktree(record);
			if (!effectiveForce) {
				const refusal = discardDeliveryRefusal(record);
				if (refusal) return { ok: false, message: refusal.en, messageZh: refusal.zh };
			}
			const cleaned = removeWorktree(record, { ...options, force: effectiveForce, teamName: state.paths.teamName });
			const kindLabelEn = isSnapshotWorktree(record)
				? "integration snapshot"
				: isScratchWorktree(record)
					? "experimental scratch worktree"
					: "isolated checkout";
			const kindLabelZh = isSnapshotWorktree(record)
				? "集成快照"
				: isScratchWorktree(record)
					? "实验性 scratch 工作树"
					: "隔离 checkout";
			return cleaned.ok
				? {
						ok: true,
						...msg(
							`dropped the ${kindLabelEn} of ${taskId} (branch ${record.branch || "none"})`,
							`已丢弃 ${taskId} 的${kindLabelZh}（分支 ${record.branch || "无"}）`,
						),
					}
				: {
						ok: false,
						...msg(
							`cleanup failed (the worktree is still at ${record.path}): ${cleaned.reason}`,
							`清理失败（现场仍在 ${record.path}）：${cleaned.reasonZh ?? cleaned.reason}`,
						),
					};
		},
		options,
	);
}

/**
 * Create a disposable experimental scratch worktree strictly inside the owning member's `members/<dir>/worktrees/` folder.
 * Enforces per-task and per-member caps and never blocks or alters the primary task worktree's residency.
 */
export function createScratchWorktree(
	state: CoordinatorState,
	input: {
		owner: string;
		ownerGeneration?: number;
		ownerSessionFile?: string;
		department?: string;
		assigner?: string;
		ownerTaskId: string;
		tag?: string;
		from?: string;
		baseDir?: string;
	},
): { ok: true; record: WorktreeRecord; message: string } | { ok: false; message: string } {
	const existing = state.worktreeList();
	const memberScratches = existing.filter((entry) => isScratchWorktree(entry) && entry.owner === input.owner);
	const taskScratches = memberScratches.filter((entry) => entry.ownerTaskId === input.ownerTaskId);
	if (taskScratches.length >= MAX_SCRATCH_WORKTREES_PER_TASK) {
		const ids = taskScratches.map((entry) => entry.taskId).join(", ");
		return {
			ok: false,
			message: `Refused: task ${input.ownerTaskId} already has ${taskScratches.length} experimental scratch worktree(s) (${ids}), reaching the per-task limit of ${MAX_SCRATCH_WORKTREES_PER_TASK}. Drop an old one first with worktree({ action: "drop", taskId: "..." }).`,
		};
	}
	if (memberScratches.length >= MAX_SCRATCH_WORKTREES_PER_MEMBER) {
		const ids = memberScratches.map((entry) => entry.taskId).join(", ");
		return {
			ok: false,
			message: `Refused: you already have ${memberScratches.length} experimental scratch worktree(s) (${ids}), reaching the per-member limit of ${MAX_SCRATCH_WORKTREES_PER_MEMBER}. Drop an old one first with worktree({ action: "drop", taskId: "..." }).`,
		};
	}
	let tag = sanitizeScratchTag(input.tag);
	if (input.tag !== undefined && input.tag.trim() && !tag) {
		return {
			ok: false,
			message: `Refused: invalid tag ${JSON.stringify(input.tag)} (use letters, digits, ".", "_" or "-").`,
		};
	}
	if (!tag) {
		const usedIds = new Set(existing.map((entry) => entry.taskId));
		for (let n = 1; n <= MAX_SCRATCH_WORKTREES_PER_MEMBER + 10; n += 1) {
			const candidateTag = `exp${n}`;
			if (!usedIds.has(scratchWorktreeId(input.ownerTaskId, candidateTag))) {
				tag = candidateTag;
				break;
			}
		}
	}
	const scratchId = scratchWorktreeId(input.ownerTaskId, tag || "exp1");
	if (existing.some((entry) => entry.taskId === scratchId)) {
		return {
			ok: false,
			message: `Refused: experimental scratch worktree ${scratchId} already exists. Drop it first or choose a different tag.`,
		};
	}
	try {
		const record = createWorktree({
			root: state.cwd,
			taskId: scratchId,
			teamName: state.paths.teamName,
			allowDirty: true,
			owner: input.owner,
			ownerGeneration: input.ownerGeneration,
			ownerSessionFile: input.ownerSessionFile,
			department: input.department,
			assigner: input.assigner,
			kind: "scratch",
			ownerTaskId: input.ownerTaskId,
			...(input.baseDir ? { baseDir: input.baseDir } : {}),
			...(input.from?.trim() ? { startRef: input.from.trim() } : {}),
		});
		return {
			ok: true,
			record,
			message: `Created experimental scratch worktree ${record.taskId} for task ${input.ownerTaskId}\npath: ${record.path}\nbranch: ${record.branch}\nbase: ${record.base} (${record.baseCommit?.slice(0, 12) ?? "HEAD"})\nUse this path directly for experiments and delete it with worktree({ action: "drop", taskId: "${record.taskId}" }) when done (it is also auto-reclaimed when the task settles or closes).`,
		};
	} catch (error) {
		return { ok: false, message: (error as Error).message };
	}
}

/** Drop a single experimental scratch worktree (never allows dropping task or department worktrees). */
export function dropScratchWorktree(
	state: CoordinatorState,
	scratchId: string,
	options: { owner?: string } = {},
): { ok: boolean; message: string } {
	const record = state.worktreeOf(scratchId);
	if (!record) {
		return { ok: false, message: `Experimental scratch worktree not found: ${scratchId}` };
	}
	if (!isScratchWorktree(record)) {
		return {
			ok: false,
			message: `Refused: ${scratchId} is a ${isDepartmentWorktree(record) ? "department" : "task"} worktree, not an experimental scratch worktree. Employees may only delete their own experimental scratch worktrees; task worktrees are owned by your superior.`,
		};
	}
	if (options.owner && record.owner !== options.owner) {
		return {
			ok: false,
			message: `Refused: experimental scratch worktree ${scratchId} belongs to another member, not you.`,
		};
	}
	const lockPath = worktreeLockFile(record.stateRoot ?? state.cwd, record.taskId, state.paths.teamName);
	let release: (() => void) | undefined;
	try {
		release = acquireWorktreeLock(lockPath, "exclusive");
		const current = state.worktreeOf(scratchId);
		if (!current) {
			return { ok: true, message: `Experimental scratch worktree ${scratchId} was already removed.` };
		}
		const cleaned = removeWorktree(current, { force: true, teamName: state.paths.teamName });
		if (!cleaned.ok) {
			return { ok: false, message: `Failed to drop experimental scratch worktree ${scratchId}: ${cleaned.reason ?? "unknown"}` };
		}
		// removeHeldLockFile always releases the held lock exactly once (even when it returns false), so never release it again in `finally`.
		removeHeldLockFile(lockPath, release);
		release = undefined;
		return {
			ok: true,
			message: `Dropped experimental scratch worktree ${scratchId} (branch ${current.branch || "none"}).`,
		};
	} catch (error) {
		if (error instanceof ProjectBusyError) {
			return { ok: false, message: `Experimental scratch worktree ${scratchId} is busy in another process; retry shortly.` };
		}
		return { ok: false, message: `Failed to drop experimental scratch worktree ${scratchId}: ${(error as Error).message}` };
	} finally {
		release?.();
	}
}

/** Unconditionally reclaim matching experimental scratch worktrees (called on task settle/close, member fire, and prune). */
export function cleanupScratchWorktrees(
	state: CoordinatorState,
	predicate: (record: WorktreeRecord) => boolean,
): { removed: string[]; failed: string[] } {
	const removed: string[] = [];
	const failed: string[] = [];
	let candidates: WorktreeRecord[] = [];
	try {
		candidates = state.worktreeList().filter((entry) => isScratchWorktree(entry) && predicate(entry));
	} catch {
		return { removed, failed };
	}
	for (const record of candidates) {
		const lockPath = worktreeLockFile(record.stateRoot ?? state.cwd, record.taskId, state.paths.teamName);
		let release: (() => void) | undefined;
		try {
			release = acquireWorktreeLock(lockPath, "exclusive");
			const current = state.worktreeOf(record.taskId);
			if (!current || !isScratchWorktree(current)) continue;
			const cleaned = removeWorktree(current, { force: true, teamName: state.paths.teamName });
			if (cleaned.ok) {
				removed.push(current.taskId);
				// removeHeldLockFile always releases the held lock exactly once (even when it returns false), so never release it again in `finally`.
				removeHeldLockFile(lockPath, release);
				release = undefined;
			} else {
				failed.push(`${current.taskId}: ${cleaned.reason ?? "cleanup failed"}`);
			}
		} catch (error) {
			failed.push(`${record.taskId}: ${(error as Error).message}`);
		} finally {
			release?.();
		}
	}
	return { removed, failed };
}

/** Drop every isolated directory in a batch (orphan directories and corrupt indexes included); directories occupied by another process are skipped and reported. */
export function discardAllWorktrees(
	state: CoordinatorState,
	options: { force?: boolean } = {},
): {
	ok: boolean;
	dropped: number;
	droppedIds: string[];
	failed: string[];
	/** The pre-migration Chinese original of `failed` (the model side takes only `failed`). */
	failedZh?: string[];
	message: string;
	messageZh?: string;
} {
	// Deepest first: drop subordinates before the parent worktree so it is not blocked by "still has subordinate dependencies".
	// The detailed list keeps the array fast path while surfacing probe failures: without this, a failed `git worktree list` reads as "no isolation directories".
	const list = state.worktreeListDetailed();
	const records = deepestFirst(list.records);
	const droppedIds: string[] = [];
	const failed: string[] = [];
	const failedZh: string[] = [];
	appendListProbeFailures(failed, failedZh, list.probeFailures, "worktree-list", "工作树列表");
	for (const record of records) {
		// A directory with members still resident (holding the shared lock): the batch cleanup skips it and names who occupies it, instead of reporting a generic "in use" busy error.
		const holders = state.holdersOf(record.path);
		if (holders.length > 0) {
			failed.push(
				`${record.taskId}: members are still resident in this worktree (${holders.join(", ")}); batch cleanup skipped it — make them leave first or drop it individually.`,
			);
			failedZh.push(`${record.taskId}：仍有成员驻留该工作树（${holders.join("、")}），批量清理已跳过；请先让这些成员离开或用单条 drop 处理。`);
			continue;
		}
		const res = discardWorktree(state, record.taskId, options);
		if (res.ok) droppedIds.push(record.taskId);
		else {
			failed.push(`${record.taskId}: ${res.message}`);
			failedZh.push(`${record.taskId}：${res.messageZh ?? res.message}`);
		}
	}
	const artifacts = options.force ? pruneStaleWorktreeArtifactsDetailed(state.cwd, state.paths.teamName) : undefined;
	const pruned = artifacts?.removed ?? 0;
	if (artifacts) {
		for (const failure of artifacts.probeFailures) {
			const subject = failure.subject ? `${failure.subject}: ` : "worktree artifacts: ";
			const subjectZh = failure.subject ? `${failure.subject}：` : "工作树产物：";
			failed.push(`${subject}${failure.detail}`);
			failedZh.push(`${subjectZh}${failure.detailZh ?? failure.detail}`);
		}
	}
	if (options.force) {
		pruneStaleWorktreeLocks(state.cwd, {
			activeTaskIds: new Set(readTasks(state.paths).map((task) => task.taskId)),
			teamName: state.paths.teamName,
		});
	}
	const dropped = droppedIds.length + pruned;
	if (failed.length > 0) {
		return {
			ok: false,
			dropped,
			droppedIds,
			failed,
			...(failedZh.length > 0 ? { failedZh } : {}),
			...msg(
				`dropped ${dropped} items, but ${failed.length} items still failed to clean up:\n${failed.join("\n")}`,
				`已丢弃 ${dropped} 项，但仍有 ${failed.length} 项清理失败：\n${(failedZh.length > 0 ? failedZh : failed).join("\n")}`,
			),
		};
	}
	return {
		ok: true,
		dropped,
		droppedIds,
		failed,
		...(failedZh.length > 0 ? { failedZh } : {}),
		...msg(
			dropped > 0 ? `batch-dropped ${dropped} isolation directories/index entries and temporary branches` : "no isolation directories to clean up",
			dropped > 0 ? `已批量丢弃 ${dropped} 项隔离目录/索引及临时分支` : "没有待清理的隔离目录",
		),
	};
}

/** Asynchronously drop every isolated directory in a batch (deepest first, releasing idle resident manager bindings before cleanup to avoid a ProjectBusyError on the department main branch). */
export async function settleAllWorktrees(
	state: CoordinatorState,
	dropOne: (taskId: string) => Promise<{ ok: boolean; message: string; messageZh?: string }>,
	options: { force?: boolean } = {},
): Promise<{
	ok: boolean;
	dropped: number;
	droppedIds: string[];
	failed: string[];
	failedZh?: string[];
	message: string;
	messageZh?: string;
}> {
	// The detailed list keeps the array fast path while surfacing probe failures: without this, a failed `git worktree list` reads as "no isolation directories".
	const list = state.worktreeListDetailed();
	const records = deepestFirst(list.records);
	const droppedIds: string[] = [];
	const failed: string[] = [];
	const failedZh: string[] = [];
	appendListProbeFailures(failed, failedZh, list.probeFailures, "worktree-list", "工作树列表");
	for (const record of records) {
		const res = await dropOne(record.taskId);
		if (res.ok) droppedIds.push(record.taskId);
		else {
			failed.push(`${record.taskId}: ${res.message}`);
			failedZh.push(`${record.taskId}：${res.messageZh ?? res.message}`);
		}
	}
	const artifacts = options.force ? pruneStaleWorktreeArtifactsDetailed(state.cwd, state.paths.teamName) : undefined;
	const pruned = artifacts?.removed ?? 0;
	if (artifacts) {
		for (const failure of artifacts.probeFailures) {
			const subject = failure.subject ? `${failure.subject}: ` : "worktree artifacts: ";
			const subjectZh = failure.subject ? `${failure.subject}：` : "工作树产物：";
			failed.push(`${subject}${failure.detail}`);
			failedZh.push(`${subjectZh}${failure.detailZh ?? failure.detail}`);
		}
	}
	if (options.force) {
		pruneStaleWorktreeLocks(state.cwd, {
			activeTaskIds: new Set(readTasks(state.paths).map((task) => task.taskId)),
			teamName: state.paths.teamName,
		});
	}
	const dropped = droppedIds.length + pruned;
	if (failed.length > 0) {
		return {
			ok: false,
			dropped,
			droppedIds,
			failed,
			...(failedZh.length > 0 ? { failedZh } : {}),
			...msg(
				`dropped ${dropped} items, but ${failed.length} items still failed to clean up:\n${failed.join("\n")}`,
				`已丢弃 ${dropped} 项，但仍有 ${failed.length} 项清理失败：\n${(failedZh.length > 0 ? failedZh : failed).join("\n")}`,
			),
		};
	}
	return {
		ok: true,
		dropped,
		droppedIds,
		failed,
		...(failedZh.length > 0 ? { failedZh } : {}),
		...msg(
			dropped > 0 ? `batch-dropped ${dropped} isolation directories/index entries and temporary branches` : "no isolation directories to clean up",
			dropped > 0 ? `已批量丢弃 ${dropped} 项隔离目录/索引及临时分支` : "没有待清理的隔离目录",
		),
	};
}

/**
 * Safely clean invalid worktrees (no uncommitted changes, no unmerged commits, or the directory is gone), optionally cleaning merged orphan `steward/*` branches.
 * Worktrees that are executing, locked, have uncommitted changes or have unmerged commits are always kept.
 */
export function pruneWorktrees(
	state: CoordinatorState,
	options: {
		filter?: (record: WorktreeRecord) => boolean;
		pruneOrphanBranches?: boolean;
		includeDeletedTeams?: boolean;
		allTeams?: boolean;
		includeSquashed?: boolean;
		dryRun?: boolean;
		busySnapshotIds?: ReadonlySet<string>;
		workflowSnapshotIds?: ReadonlySet<string>;
		/** Running workflow ids read from the same ledger snapshot as `busySnapshotIds`; skips a second ledger read when provided. */
		runningWorkflowIds?: ReadonlySet<string>;
	} = {},
): {
	ok: boolean;
	prunedIds: string[];
	prunedBranches: string[];
	prunedLocks: string[];
	kept: Array<{ taskId: string; reason: string }>;
	keptOrphanBranches: Array<{ branch: string; squashed: boolean }>;
	failed: string[];
	failedZh?: string[];
	dryRun?: boolean;
	message: string;
	messageZh?: string;
} {
	const dryRun = options.dryRun === true;
	const busySnapshotKept = (taskId: string): { reason: string; reasonZh: string } =>
		options.workflowSnapshotIds?.has(taskId)
			? {
					reason: "integration snapshot is in use by a running workflow node or draining task",
					reasonZh: "集成快照仍被运行中的 workflow 节点或排空任务使用",
				}
			: {
					reason: "integration snapshot is running a bg_task",
					reasonZh: "集成快照仍有正在运行的 bg_task",
				};
	const inFlightIds = new Set(readTasks(state.paths).map((task) => task.taskId));
	const openTaskLedger = readTaskLedger(state.paths);
	for (const row of openTaskLedger.values()) {
		if (row.worktreeId && row.state !== "pending_review" && !row.reportedDone) {
			inFlightIds.add(row.worktreeId);
		}
	}
	let workflowLedgerFault: string | undefined;
	if (options.runningWorkflowIds) {
		for (const id of options.runningWorkflowIds) inFlightIds.add(id);
	} else {
		try {
			const wfLedger = readWorkflowLedger(state.paths, { strict: true });
			for (const wf of Object.values(wfLedger.workflows)) {
				if (wf.status !== "completed" && wf.status !== "cancelled") {
					if (Object.values(wf.nodes).some((n) => n.state === "running")) {
						inFlightIds.add(wf.id);
					}
				}
			}
		} catch (error) {
			workflowLedgerFault = error instanceof Error ? error.message : String(error);
		}
	}
	const isActiveScratchParent = (ownerTaskId: string | undefined): boolean => {
		if (!ownerTaskId) return false;
		if (inFlightIds.has(ownerTaskId)) return true;
		const row = openTaskLedger.get(ownerTaskId);
		return Boolean(row && row.state !== "pending_review" && !row.reportedDone);
	};
	const listed = state.worktreeListDetailed();
	// Deepest first: once subordinates are cleaned, an empty parent worktree can be safely reclaimed in the same round.
	const records = deepestFirst(listed.records);
	const prunedIds: string[] = [];
	const prunedIdSet = new Set<string>();
	let prunedLocks: string[] = [];
	const kept: Array<{ taskId: string; reason: string; reasonZh?: string }> = [];
	const failed: string[] = listed.probeFailures.map((failure) => `${failure.subject ? `${failure.subject}: ` : ""}${failure.detail}`);
	const failedZh: string[] = listed.probeFailures.map((failure) => `${failure.subject ? `${failure.subject}：` : ""}${failure.detailZh ?? failure.detail}`);
	if (workflowLedgerFault) {
		failed.push(`workflows.json: ${workflowLedgerFault}`);
		failedZh.push(`workflows.json：${workflowLedgerFault}`);
	}

	for (const record of records) {
		if (options.filter && !options.filter(record)) continue;
		if (workflowLedgerFault) {
			if (isSnapshotWorktree(record) && !options.busySnapshotIds) {
				kept.push({
					taskId: record.taskId,
					reason: "workflow ledger is unreadable; skipped to protect active workflow snapshots",
					reasonZh: "工作流账本无法读取，已跳过以保护在途工作流快照",
				});
				continue;
			}
			if (!isSnapshotWorktree(record) && !isScratchWorktree(record)) {
				kept.push({
					taskId: record.taskId,
					reason: "workflow ledger is unreadable; skipped to protect active workflows",
					reasonZh: "工作流账本无法读取，已跳过以保护在途工作流",
				});
				continue;
			}
			if (isScratchWorktree(record) && record.ownerTaskId?.startsWith("wf-")) {
				kept.push({
					taskId: record.taskId,
					reason: "workflow ledger is unreadable; skipped to protect active workflow scratch worktree",
					reasonZh: "工作流账本无法读取，已跳过以保护在途工作流实验工作树",
				});
				continue;
			}
		}
		if (isSnapshotWorktree(record)) {
			if (options.busySnapshotIds?.has(record.taskId)) {
				kept.push({ taskId: record.taskId, ...busySnapshotKept(record.taskId) });
				continue;
			}
		} else if (isScratchWorktree(record)) {
			if (isActiveScratchParent(record.ownerTaskId)) {
				kept.push({
					taskId: record.taskId,
					reason: `experimental scratch worktree for active task ${record.ownerTaskId}`,
					reasonZh: `在途任务 ${record.ownerTaskId} 的实验性 scratch 工作树`,
				});
				continue;
			}
		} else if (inFlightIds.has(record.taskId)) {
			kept.push({ taskId: record.taskId, reason: "the task is still running", reasonZh: "任务仍在执行中" });
			continue;
		}
		const lockPath = worktreeLockFile(record.stateRoot ?? state.cwd, record.taskId, state.paths.teamName);
		let release: (() => void) | undefined;
		try {
			release = acquireWorktreeLock(lockPath, "exclusive");
			const current = state.worktreeOf(record.taskId);
			if (!current) continue;
			if (isSnapshotWorktree(current)) {
				if (options.busySnapshotIds?.has(current.taskId)) {
					kept.push({ taskId: current.taskId, ...busySnapshotKept(current.taskId) });
					continue;
				}
				if (dryRun) {
					prunedIds.push(current.taskId);
					prunedIdSet.add(current.taskId);
					continue;
				}
				const cleaned = removeWorktree(current, { force: true, teamName: state.paths.teamName });
				if (cleaned.ok) {
					prunedIds.push(current.taskId);
					prunedIdSet.add(current.taskId);
					if (removeHeldLockFile(lockPath, release)) {
						prunedLocks.push(basename(lockPath));
					}
					release = undefined;
				} else {
					failed.push(`${current.taskId}: ${cleaned.reason ?? "cleanup failed"}`);
					failedZh.push(`${current.taskId}：${cleaned.reasonZh ?? cleaned.reason ?? "清理失败"}`);
				}
				continue;
			}
			if (isScratchWorktree(current)) {
				const freshParentRow = current.ownerTaskId ? readTaskLedger(state.paths).get(current.ownerTaskId) : undefined;
				if (
					current.ownerTaskId &&
					(executionClaimRefusal(state, current.ownerTaskId) ||
						(freshParentRow && freshParentRow.state !== "pending_review" && !freshParentRow.reportedDone))
				) {
					inFlightIds.add(current.ownerTaskId);
					kept.push({
						taskId: current.taskId,
						reason: `experimental scratch worktree for active task ${current.ownerTaskId}`,
						reasonZh: `在途任务 ${current.ownerTaskId} 的实验性 scratch 工作树`,
					});
					continue;
				}
				if (dryRun) {
					prunedIds.push(current.taskId);
					prunedIdSet.add(current.taskId);
					continue;
				}
				const cleaned = removeWorktree(current, { force: true, teamName: state.paths.teamName });
				if (cleaned.ok) {
					prunedIds.push(current.taskId);
					prunedIdSet.add(current.taskId);
					if (removeHeldLockFile(lockPath, release)) {
						prunedLocks.push(basename(lockPath));
					}
					release = undefined;
				} else {
					failed.push(`${current.taskId}: ${cleaned.reason ?? "cleanup failed"}`);
					failedZh.push(`${current.taskId}：${cleaned.reasonZh ?? cleaned.reason ?? "清理失败"}`);
				}
				continue;
			}
			// The snapshot was read before taking the lock: another process may have re-registered this worktree between "snapshot" and "exclusive lock" as the
			// required directory for rework/recovery (e.g. pending_review pushed back to active with its original reworkWorktree).
			// The ledger must be re-read inside the exclusive lock, or the stale snapshot deletes a just-reused directory and `isolateFor` reports "the original task's worktree no longer exists".
			const claim = executionClaimRefusal(state, current.taskId);
			if (claim) {
				inFlightIds.add(current.taskId);
				kept.push({ taskId: current.taskId, reason: "the task is still running", reasonZh: "任务仍在执行中" });
				continue;
			}
			const dependents = dependentWorktrees(state, current.taskId).filter((entry) => !prunedIdSet.has(entry.taskId));
			if (dependents.length > 0) {
				kept.push({
					taskId: current.taskId,
					reason: `still has dependent worktrees (${dependents.map((entry) => entry.taskId).join(", ")})`,
					reasonZh: `仍有下级工作树依赖（${dependents.map((entry) => entry.taskId).join("、")}）`,
				});
				continue;
			}
			const delivery = inspectWorktreeDeliveryState(current);
			const canPrune = options.includeSquashed ? delivery.safeToPruneSquashed : delivery.safeToPrune;
			if (!canPrune) {
				kept.push({ taskId: current.taskId, reason: delivery.reason, reasonZh: delivery.reasonZh });
				continue;
			}
			if (dryRun) {
				prunedIds.push(current.taskId);
				prunedIdSet.add(current.taskId);
				continue;
			}
			const cleaned = removeWorktree(current, { force: !delivery.exists, teamName: state.paths.teamName });
			if (cleaned.ok) {
				prunedIds.push(current.taskId);
				prunedIdSet.add(current.taskId);
				if (removeHeldLockFile(lockPath, release)) {
					prunedLocks.push(basename(lockPath));
				}
				release = undefined;
			} else {
				failed.push(`${current.taskId}: ${cleaned.reason ?? "cleanup failed"}`);
				failedZh.push(`${current.taskId}：${cleaned.reasonZh ?? cleaned.reason ?? "清理失败"}`);
			}
		} catch (error) {
			if (error instanceof ProjectBusyError) {
				kept.push({ taskId: record.taskId, reason: "the isolation directory is in use or under review", reasonZh: "隔离目录正在使用或验收中" });
			} else {
				failed.push(`${record.taskId}: ${(error as Error).message}`);
				failedZh.push(`${record.taskId}：${(error as Error).message}`);
			}
		} finally {
			release?.();
		}
	}

	let prunedBranches: string[] = [];
	let keptOrphanBranches: Array<{ branch: string; squashed: boolean }> = [];
	if (options.pruneOrphanBranches) {
		const activeBranches = new Set(
			state
				.worktreeList()
				.filter((r) => !prunedIdSet.has(r.taskId))
				.map((r) => r.branch)
				.filter(Boolean),
		);
		const branchRes = pruneOrphanStewardBranches(state.cwd, activeBranches, state.paths.teamName, {
			includeDeletedTeams: options.includeDeletedTeams ?? true,
			allTeams: options.allTeams ?? false,
			includeSquashed: options.includeSquashed ?? false,
			dryRun,
		});
		prunedBranches = [...branchRes.prunedMerged, ...branchRes.prunedSquashed];
		keptOrphanBranches = branchRes.kept;
		for (const failure of branchRes.probeFailures) {
			const subject = failure.subject ? `${failure.subject}: ` : "temporary branches: ";
			const subjectZh = failure.subject ? `${failure.subject}：` : "临时分支：";
			failed.push(`${subject}${failure.detail}`);
			failedZh.push(`${subjectZh}${failure.detailZh ?? failure.detail}`);
		}
		if (!dryRun) {
			const artifacts = pruneStaleWorktreeArtifactsDetailed(state.cwd, state.paths.teamName);
			for (const failure of artifacts.probeFailures) {
				const subject = failure.subject ? `${failure.subject}: ` : "worktree artifacts: ";
				const subjectZh = failure.subject ? `${failure.subject}：` : "工作树产物：";
				failed.push(`${subject}${failure.detail}`);
				failedZh.push(`${subjectZh}${failure.detailZh ?? failure.detail}`);
			}
		}
	}
	if (!options.filter && !dryRun) {
		prunedLocks = [
			...new Set([
				...prunedLocks,
				...pruneStaleWorktreeLocks(state.cwd, { activeTaskIds: inFlightIds, teamName: state.paths.teamName }),
			]),
		].sort();
	}

	const verb = dryRun ? "will prune" : "pruned";
	const verbZh = dryRun ? "将清理" : "已清理";
	const parts: string[] = [];
	const partsZh: string[] = [];
	if (prunedIds.length > 0) {
		parts.push(`${verb} ${prunedIds.length} invalid worktree(s) (${prunedIds.join(", ")})`);
		partsZh.push(`${verbZh} ${prunedIds.length} 项无效 worktree（${prunedIds.join("、")}）`);
	} else {
		parts.push("no invalid worktrees to prune");
		partsZh.push("没有可清理的无效 worktree");
	}
	if (prunedBranches.length > 0) {
		parts.push(`${verb} ${prunedBranches.length} merged orphan branch(es) (${prunedBranches.join(", ")})`);
		partsZh.push(`${verbZh} ${prunedBranches.length} 条已合入孤儿分支（${prunedBranches.join("、")}）`);
	}
	if (prunedLocks.length > 0) {
		parts.push(`reclaimed ${prunedLocks.length} orphaned stale worktree lock(s)`);
		partsZh.push(`已回收 ${prunedLocks.length} 个无主陈旧 worktree 锁`);
	}
	if (kept.length > 0) {
		parts.push(`kept ${kept.length} valid/in-flight worktree(s):\n${kept.map((item) => `- ${item.taskId}: ${item.reason}`).join("\n")}`);
		partsZh.push(
			`保留 ${kept.length} 项有效/在途 worktree：\n${kept.map((item) => `- ${item.taskId}：${item.reasonZh ?? item.reason}`).join("\n")}`,
		);
	}
	if (keptOrphanBranches.length > 0) {
		const squashedCount = keptOrphanBranches.filter((item) => item.squashed).length;
		const sqHint =
			squashedCount > 0 && !options.includeSquashed
				? ` (${squashedCount} of them have net changes already squashed into HEAD; pass --include-squashed to prune them after confirming)`
				: "";
		const sqHintZh =
			squashedCount > 0 && !options.includeSquashed
				? `（其中 ${squashedCount} 条净改动已 squash 合入 HEAD，确认后可用 --include-squashed 清理）`
				: "";
		const maxShow = 15;
		const shown = keptOrphanBranches
			.slice(0, maxShow)
			.map((item) => `- ${item.branch}${item.squashed ? " [already squashed]" : " [not merged]"}`)
			.join("\n");
		const shownZh = keptOrphanBranches
			.slice(0, maxShow)
			.map((item) => `- ${item.branch}${item.squashed ? " [已 squash 合入]" : " [未合入]"}`)
			.join("\n");
		const more = keptOrphanBranches.length > maxShow ? `\n- ... ${keptOrphanBranches.length - maxShow} more not listed` : "";
		const moreZh = keptOrphanBranches.length > maxShow ? `\n- … 另有 ${keptOrphanBranches.length - maxShow} 条未列出` : "";
		parts.push(`kept ${keptOrphanBranches.length} orphan temporary branch(es)${sqHint}:\n${shown}${more}`);
		partsZh.push(`保留 ${keptOrphanBranches.length} 条孤儿临时分支${sqHintZh}：\n${shownZh}${moreZh}`);
	}
	if (failed.length > 0) {
		parts.push(`cleanup failed for ${failed.length} item(s):\n${failed.map((item) => `- ${item}`).join("\n")}`);
		partsZh.push(`清理失败 ${failed.length} 项：\n${(failedZh.length > 0 ? failedZh : failed).map((item) => `- ${item}`).join("\n")}`);
	}

	return {
		ok: failed.length === 0,
		prunedIds,
		prunedBranches,
		prunedLocks,
		kept,
		keptOrphanBranches,
		failed,
		...(failedZh.length > 0 ? { failedZh } : {}),
		...(dryRun ? { dryRun: true } : {}),
		...msg(
			dryRun ? `[dry run: nothing was deleted]\n${parts.join("\n")}` : parts.join("\n"),
			dryRun ? `[演练未执行删除]\n${partsZh.join("\n")}` : partsZh.join("\n"),
		),
	};
}
