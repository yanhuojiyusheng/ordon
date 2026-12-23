/**
 * DAG task dependency reconciliation & worktree merge/drop stamping extracted from `TaskController`.
 */

import type { NotPromise } from "../../project/lock.js";
import { poolBy } from "../../team/pool.js";
import { resolveTaskGoal, type WriteScopeEntry } from "../brief.js";
import type { TaskLifecycleState } from "../inject.js";
import type { AssignedTaskRecord, QueuedTask, RuntimeHost } from "../runtime-types.js";
import {
	evaluateTaskDependencies,
	type DependencyEvaluationContext,
	type DependencyUpstreamHistoryView,
} from "../task-deps.js";
import { patchTaskHistoryWorktreeStatus, readTaskHistoryAll, writePendingWorktreeMergeMarker } from "../task-history.js";
import {
	bumpTaskStateRevision,
	toRunSnapshot,
	type TaskStoreMutateOptions,
	type TaskStoreMutation,
} from "../task-store.js";

export interface DependencyReconcileHooks {
	reloadAssignedTasks: () => void;
	mutateAssignedTasks: <T = void>(
		mutator: (tasks: Map<string, AssignedTaskRecord>, markDirty: () => void) => T & NotPromise<T>,
		options?: TaskStoreMutateOptions<T>,
	) => TaskStoreMutation<T>;
	newPendingTask: (
		target: string,
		text: string,
		assigner?: string,
		sender?: string,
		isolate?: boolean,
		files?: string[],
		readOnly?: boolean,
		writeScope?: WriteScopeEntry[],
	) => QueuedTask;
	queueTask: (taskId: string, pending: QueuedTask, reportPath: string) => Promise<void>;
}

/** Build an in-memory map of archived task outcomes/worktree timestamps for dependency evaluation. */
export function buildDependencyHistoryMap(
	host: RuntimeHost,
): Map<string, DependencyUpstreamHistoryView & { assigner: string; department: string; assignerDepartment?: string }> {
	const map = new Map<string, DependencyUpstreamHistoryView & { assigner: string; department: string; assignerDepartment?: string }>();
	try {
		for (const h of readTaskHistoryAll(host.paths)) {
			map.set(h.taskId, {
				taskId: h.taskId,
				outcome: h.outcome,
				assigner: h.assigner,
				department: h.department,
				...(h.assignerDepartment ? { assignerDepartment: h.assignerDepartment } : {}),
				...(h.worktreeBranch ? { worktreeBranch: h.worktreeBranch } : {}),
				...(h.mergedAt !== undefined ? { mergedAt: h.mergedAt } : {}),
				...(h.droppedUnmergedAt !== undefined ? { droppedUnmergedAt: h.droppedUnmergedAt } : {}),
			});
		}
	} catch {
		// Best-effort history read.
	}
	return map;
}

/**
 * Stamp `mergedAt` on an open or archived task and immediately re-evaluate downstream `merged` dependents.
 * Returns whether the landed-merge status was durably persisted (open ledger row, archived history row, or the
 * independent pending-merge marker). During shutdown or a ledger write failure the marker is the fallback that keeps
 * `mergedAt` recoverable across a restart and a later retry close.
 */
export function recordTaskWorktreeMergedForHost(
	host: RuntimeHost,
	hooks: DependencyReconcileHooks,
	taskId: string,
	at = Date.now(),
	options: { cleanupIncomplete?: boolean } = {},
): boolean {
	const cleanId = taskId.trim();
	if (!cleanId) return false;
	const mergedAt = Math.floor(at);
	let stampedOpen = false;
	// TaskStore's closing mode mutates only in-memory records and returns applied:true without writing disk; skip it so
	// durability is judged by a real open-row write or the independent marker below.
	if (!host.closing) {
		try {
			const mutation = hooks.mutateAssignedTasks((tasks, markDirty) => {
				const rec = tasks.get(cleanId);
				if (!rec) return false;
				rec.mergedAt = mergedAt;
				delete rec.droppedUnmergedAt;
				// Only a landed merge whose cleanup failed is marked; a merge that keeps unmerged history/deliverables leaves the guard intact.
				if (options.cleanupIncomplete === true) rec.mergeCleanupIncomplete = true;
				else delete rec.mergeCleanupIncomplete;
				bumpTaskStateRevision(rec);
				markDirty();
				return true;
			});
			stampedOpen = mutation.applied && mutation.value === true;
		} catch {
			stampedOpen = false;
		}
	}
	let patchedHistory = false;
	if (!stampedOpen) {
		try {
			patchedHistory = patchTaskHistoryWorktreeStatus(host.paths, cleanId, { mergedAt });
		} catch {
			patchedHistory = false;
		}
	}
	let persistedMarker = false;
	if (!stampedOpen && !patchedHistory) {
		persistedMarker = writePendingWorktreeMergeMarker(host.paths, cleanId, {
			mergedAt,
			...(options.cleanupIncomplete === true ? { cleanupIncomplete: true } : {}),
		});
	}
	reconcileDependentTasksForHost(host, hooks, cleanId);
	return stampedOpen || patchedHistory || persistedMarker;
}

/** Stamp `droppedUnmergedAt` on an unmerged task and immediately block any downstream waiting on `merged`. */
export function recordTaskWorktreeDroppedUnmergedForHost(
	host: RuntimeHost,
	hooks: DependencyReconcileHooks,
	taskId: string,
	at = Date.now(),
): void {
	const cleanId = taskId.trim();
	if (!cleanId) return;
	let stampedOpen = false;
	// TaskStore's closing mode mutates only in-memory records and returns applied:true without writing disk; skip it so
	// durability is judged by a real open-row write or the history patch below.
	if (!host.closing) {
		try {
			const mutation = hooks.mutateAssignedTasks((tasks, markDirty) => {
				const rec = tasks.get(cleanId);
				if (!rec) return false;
				if (rec.mergedAt === undefined) {
					rec.droppedUnmergedAt = Math.floor(at);
					bumpTaskStateRevision(rec);
					markDirty();
				}
				return true;
			});
			// A non-strict mutate returns {applied:false} without syncing memory: the callback stamp is discarded, so it
			// must not suppress the history fallback or the drop stamp would be lost entirely (downstream `merged` waits forever).
			stampedOpen = mutation.applied && mutation.value === true;
		} catch {
			stampedOpen = false;
		}
	}
	if (!stampedOpen) {
		try {
			patchTaskHistoryWorktreeStatus(host.paths, cleanId, { droppedUnmergedAt: at });
		} catch {
			// Best-effort history patch.
		}
	}
	reconcileDependentTasksForHost(host, hooks, cleanId);
}

/**
 * Re-evaluate every open task currently waiting on `dependsOn`.
 * - Satisfied tasks atomically drop `waitingDependency` and launch via `queueTask` (cutting fresh worktrees off the current HEAD).
 * - Blocked tasks persist `dependencyBlock` and notify their assigner once so `[READY]` `BLOCKED` surfaces them immediately.
 * - Previously blocked tasks whose upstream recovered (e.g. via `rework_task`) return cleanly to waiting.
 */
export interface DependencyBlockedNotice {
	taskId: string;
	assigner: string;
	assignerDepartment?: string;
	assignerGeneration?: number;
	target: string;
	reason: string;
}

/** Notify a waiting task's assigner that its upstream dependency is blocked (boss/user via announcement, members via receipt). */
export function notifyDependencyBlockedForHost(host: RuntimeHost, notice: DependencyBlockedNotice): void {
	const text = `[steward] Dependent task ${notice.taskId} (${host.codenameOf(notice.target)}) is blocked: ${notice.reason}. Rework the upstream task or cancel ${notice.taskId} with finish_wf({ wfId: "${notice.taskId}", outcome: "cancelled" }).`;
	if (notice.assigner === "boss" || notice.assigner === "user") {
		host.announceToBoss(text, false, {
			taskId: notice.taskId,
			eventType: "blocker",
			guard: { category: "system", taskId: notice.taskId, emittedAt: Date.now() },
		});
	} else {
		host.deliverReceipt(notice.assigner, text, {
			taskId: notice.taskId,
			from: "steward",
			department: notice.assignerDepartment,
			generation: notice.assignerGeneration,
			urgent: false,
			eventType: "blocker",
			guard: { category: "system", taskId: notice.taskId, emittedAt: Date.now() },
		});
	}
}

export function reconcileDependentTasksForHost(
	host: RuntimeHost,
	hooks: DependencyReconcileHooks,
	_triggerTaskId?: string,
): {
	activated: Array<{ taskId: string; target: string; codename: string }>;
	blocked: Array<{ taskId: string; assigner: string; reason: string }>;
} {
	const activated: Array<{ taskId: string; target: string; codename: string }> = [];
	const blocked: Array<{ taskId: string; assigner: string; reason: string }> = [];
	if (host.closing || host.stopped || host.isPaused) {
		return { activated, blocked };
	}
	host.reload();
	hooks.reloadAssignedTasks();
	if (host.taskStore.readFault !== undefined) {
		return { activated, blocked };
	}
	const hasWaiting = [...host.assignedTasks.values()].some((r) => r.waitingDependency === true);
	if (!hasWaiting) {
		host.drainPoolQueue?.();
		return { activated, blocked };
	}

	const historyById = buildDependencyHistoryMap(host);
	const ctxBase = (): DependencyEvaluationContext => ({
		openTasks: host.assignedTasks,
		historyById,
		hasLiveWorktree: (id) => Boolean(host.worktreeOf(id)),
		now: Date.now(),
	});

	const pendingNotices: DependencyBlockedNotice[] = [];
	const { sessionId } = host.options;

	// Continue as long as a pass makes progress; the bound only guards against a cycle and scales with the waiting set
	// (a fixed 32-pass cap left the tail of dependency chains deeper than 32 hanging forever).
	const maxPasses = Math.max(32, [...host.assignedTasks.values()].filter((r) => r.waitingDependency === true).length + 1);
	for (let pass = 0; pass < maxPasses; pass += 1) {
		let progressed = false;
		const waitingRows = [...host.assignedTasks.values()]
			.filter((r) => r.waitingDependency === true)
			.sort((a, b) => a.createdAt - b.createdAt);
		if (waitingRows.length === 0) break;

		for (const row of waitingRows) {
			const evalRes = evaluateTaskDependencies(row.dependsOn, ctxBase());
			if (evalRes.status === "satisfied") {
				const targetMember = host.team.members[row.target];
				if (!targetMember || host.stoppingMembers.has(row.target)) {
					const reason = `target member ${row.target} is no longer active`;
					const prevReason = row.dependencyBlock?.reason;
					if (prevReason !== reason) {
						try {
							hooks.mutateAssignedTasks((tasks, markDirty) => {
								const live = tasks.get(row.taskId);
								if (!live || !live.waitingDependency) return;
								live.dependencyBlock = {
									upstreamTaskId: row.dependsOn?.[0]?.taskId ?? row.taskId,
									condition: row.dependsOn?.[0]?.condition ?? "accepted",
									reason,
									at: Date.now(),
								};
								bumpTaskStateRevision(live);
								markDirty();
							});
						} catch {
							// Best-effort block mark.
						}
						blocked.push({ taskId: row.taskId, assigner: row.assigner, reason });
						pendingNotices.push({
							taskId: row.taskId,
							assigner: row.assigner,
							assignerDepartment: row.assignerDepartment,
							assignerGeneration: row.assignerGeneration,
							target: row.target,
							reason,
						});
						progressed = true;
					}
					continue;
				}
				const spec = row.dispatchSpec;
				const assignerForPending = row.assigner === "boss" || row.assigner === "user" ? undefined : row.assigner;
				const pendingTask = hooks.newPendingTask(
					row.target,
					row.text,
					assignerForPending,
					spec?.sender ?? row.assignerLabel,
					spec?.isolate,
					spec?.files ?? row.brief?.files,
					spec?.readOnly ?? row.readOnly,
					spec?.writeScope ?? row.brief?.writeScope,
				);
				const effectiveContextMode = spec?.contextMode ?? row.contextMode;
				if (effectiveContextMode) pendingTask.contextMode = effectiveContextMode;
				const needsContextReset = effectiveContextMode === "fresh" || effectiveContextMode === "distilled";
				const nextState: TaskLifecycleState =
					(needsContextReset || host.isSerialTask(row.target)) && host.taskQueues.has(row.target) ? "queued" : "active";
				let claimed = false;
				try {
					hooks.mutateAssignedTasks((tasks, markDirty) => {
						const live = tasks.get(row.taskId);
						if (!live || !live.waitingDependency) return;
						delete live.waitingDependency;
						delete live.dependencyBlock;
						delete live.dispatchSpec;
						live.dependenciesSatisfiedAt = Date.now();
						live.state = nextState;
						live.generation = pendingTask.generation;
						if (sessionId) live.run = toRunSnapshot(pendingTask, sessionId);
						bumpTaskStateRevision(live);
						claimed = true;
						markDirty();
					}, { strict: true });
				} catch {
					claimed = false;
				}
				if (!claimed) continue;
				try {
					host.pending.set(row.taskId, pendingTask);
					const running = hooks.queueTask(row.taskId, pendingTask, row.reportPath);
					void running.catch(() => {});
					host.clearAutoReleasePending(row.target);
					const codename = host.codenameOf(row.target);
					activated.push({ taskId: row.taskId, target: row.target, codename });
					const fromPool = row.pool?.trim();
					const fromPoolDept = fromPool ? poolBy(host.team, fromPool)?.department || undefined : undefined;
					host.emitViz({
						kind: "message",
						from: fromPool ? `pool:${fromPool}` : row.assigner,
						fromLabel: fromPool ? `⊞ ${fromPool}` : row.assignerLabel,
						to: row.target,
						toLabel: codename,
						messageKind: "assign",
						taskId: row.taskId,
						summary: `Auto-activated after dependencies satisfied: ${row.title ?? resolveTaskGoal(row)}`,
						...(fromPoolDept ? { department: fromPoolDept } : {}),
					});
					void host.syncMemberContext(row.target, true).catch(() => {});
					progressed = true;
				} catch (error) {
					host.onWarning(`Failed to auto-activate dependent task ${row.taskId}: ${(error as Error).message}`);
				}
				continue;
			}
			if (evalRes.status === "blocked") {
				const prevReason = row.dependencyBlock?.reason;
				if (prevReason !== evalRes.block.reason) {
					try {
						hooks.mutateAssignedTasks((tasks, markDirty) => {
							const live = tasks.get(row.taskId);
							if (!live || !live.waitingDependency) return;
							live.dependencyBlock = evalRes.block;
							bumpTaskStateRevision(live);
							markDirty();
						});
					} catch {
						// Best-effort block persist.
					}
					blocked.push({ taskId: row.taskId, assigner: row.assigner, reason: evalRes.block.reason });
					pendingNotices.push({
						taskId: row.taskId,
						assigner: row.assigner,
						assignerDepartment: row.assignerDepartment,
						assignerGeneration: row.assignerGeneration,
						target: row.target,
						reason: evalRes.block.reason,
					});
					progressed = true;
				}
				continue;
			}
			// `waiting`: clear stale `dependencyBlock` if the upstream recovered (e.g. failed upstream reworked back to active)
			if (row.dependencyBlock) {
				try {
					hooks.mutateAssignedTasks((tasks, markDirty) => {
						const live = tasks.get(row.taskId);
						if (!live || !live.waitingDependency || !live.dependencyBlock) return;
						delete live.dependencyBlock;
						bumpTaskStateRevision(live);
						markDirty();
					});
					progressed = true;
				} catch {
					// Best-effort clear.
				}
			}
		}

		if (!progressed) break;
	}

	for (const notice of pendingNotices) {
		notifyDependencyBlockedForHost(host, notice);
	}

	// Dependency transitions (direct-member deliver, cross-pool deliver, worktree merge) must also wake pool waiting rows.
	host.drainPoolQueue?.();

	if (activated.length > 0 || blocked.length > 0) {
		host.armTailAlertWake();
		host.onChange();
	}
	return { activated, blocked };
}
