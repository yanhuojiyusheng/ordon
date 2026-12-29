import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, relative } from "node:path";
import { reportFile, sessionFile } from "../../project/paths.js";
import { redactCommandSecrets } from "../../rack/host.js";
import { resolveMemberModelConfig } from "../../rack/model-spec.js";
import { authorize, verifyActorGeneration } from "../../team/authz.js";
import { ZERO_USAGE, type Role } from "../../team/types.js";
import {
	resolveTaskGoal,
	mergeDismissedFindings,
	normalizeDismissedFindingsStrict,
	writeScopeEntryPath,
	type DismissedFinding,
} from "../brief.js";
import { resolveReviewVerdict } from "../deliverable.js";
import { buildSharedFact, markFactMerged, recordFact, removeFact } from "../facts.js";
import { removeHandoverByTaskId } from "../handover.js";
import {
	profileStorageOf,
	recordExplorerFindingAdopted,
	recordManagerDepartmentOutcome,
	recordMemberTaskCompletion,
	recordReviewerFindingAdopted,
} from "../member-profile.js";
import { appendTaskMetric, usageDelta } from "../metrics.js";
import { renderReport } from "../report.js";
import type {
	AssignedTaskRecord,
	BatchFinishTaskItem,
	BatchFinishTaskResult,
	FinishTaskItemOverride,
	FinishTaskResult,
	RuntimeHost,
} from "../runtime-types.js";
import {
	appendTaskHistory,
	clearPendingWorktreeMergeMarker,
	lookupTaskHistoryById,
	patchTaskHistoryWorktreeStatus,
	readPendingWorktreeMergeMarker,
	readTaskHistoryMap,
	recordHistoryDismissedFindings,
	writePendingWorktreeMergeMarker,
	type PendingWorktreeMergeMarker,
	type TaskHistoryRecord,
} from "../task-history.js";
import { lockTaskSession, readTasks } from "../task-journal.js";
import { renderPlanMarkdownSection, settlePlanOnDone } from "../task-plan.js";
import { isUserDirectDispatch } from "../user-origin.js";
import { summarizeDuplicateVerifications } from "../scheduling-cost.js";
import { clearTaskVerification, readAllTaskVerifications } from "../verification-store.js";
import {
	inspectWorktreeValidity,
	isDepartmentWorktree,
	isScratchWorktree,
	isSnapshotWorktree,
	pendingGitState,
	type WorktreeMergeStrategy,
} from "../worktree.js";
import {
	activeLinkedReviewsForSubject,
	activeReviewRefusalMessage,
	cleanupReportTmp,
	isPoolTarget,
	openLinkedReviewsForSubject,
	type MutateAssignedTasksFn,
} from "./shared.js";

/** Pool pseudo-targets (`pool:<name>`) address the queue, not a member: `tracker.get` validates member names and throws InvalidNameError on the colon. */
function memberTrackerOf(host: RuntimeHost, target: string): ReturnType<RuntimeHost["tracker"]["get"]> {
	return isPoolTarget(target) ? undefined : host.tracker.get(target);
}

/**
 * Row fingerprint from the finish stage 1 snapshot → in-lock recheck in stage 2 (only fields another foreground action can change):
 * when another foreground's `rework_task` just reactivated this row (state/run/rework body changed) or the member submitted another report in that window,
 * this foreground's deletion basis is stale; when the fingerprints differ, finish is abandoned, and an old snapshot never deletes a row someone just reactivated.
 */
function finishRowFingerprint(rec: AssignedTaskRecord): string {
	return JSON.stringify([
		rec.state ?? "",
		rec.reportedDone === true,
		rec.run ? `${rec.run.sessionId ?? ""}|${rec.run.generation}|${rec.run.acceptedAt}|${rec.run.started?.at ?? ""}` : "no-run",
		rec.lastReportText ?? "",
		rec.lastReworkText ?? "",
	]);
}

export interface FinishTaskOptions {
	outcome?: "done" | "cancelled";
	summary?: string;
	wrapUpWaitMs?: number;
	actorGeneration?: number;
	cascade?: boolean;
	cascadeFromParent?: string;
	merge?: boolean;
	strategy?: WorktreeMergeStrategy;
	message?: string;
	dismissedFindings?: DismissedFinding[];
	/** Internal batch-only flag: roll back conflicted merge attempts cleanly so non-conflicting sibling items proceed. */
	abortOnConflict?: boolean;
}

export interface FinishTasksBatchOptions {
	outcome?: "done" | "cancelled";
	summary?: string;
	actorGeneration?: number;
	cascade?: boolean;
	merge?: boolean;
	strategy?: WorktreeMergeStrategy;
	message?: string;
	itemOverrides?: ReadonlyMap<string, FinishTaskItemOverride>;
}

export interface BossRootMetricSpec {
	taskId: string;
	status: "done" | "cancelled";
	startedAt: number;
	title?: string;
	rootTaskId?: string;
}

export interface SettlementHooks {
	finishingTasks: Set<string>;
	unresumedTaskIds: Set<string>;
	mutateAssignedTasks: MutateAssignedTasksFn;
	assignedTasksOf(name: string): AssignedTaskRecord[];
	summarizeTaskProfileMetrics(taskId: string, target: string, fallbackDurationMs: number): { durationMs?: number; tokens?: number };
	notifyWaitersTaskEnded(
		items: ReadonlyArray<{ taskId: string; target: string; assigner?: string }>,
		options: {
			kind: "done" | "cancelled";
			reason: string;
			skipOwners?: ReadonlySet<string>;
		},
	): void;
	recordBossRootMetric(spec: BossRootMetricSpec, finishedAt: number): void;
	/** Stamp `mergedAt` on the still-open row (or archived history) and immediately re-evaluate downstream `merged` dependents; returns whether durable persistence succeeded. */
	recordTaskWorktreeMerged(taskId: string, options?: { cleanupIncomplete?: boolean }): boolean;
	reconcileDependentTasks(triggerTaskId?: string): {
		activated: Array<{ taskId: string; target: string; codename: string }>;
		blocked: Array<{ taskId: string; assigner: string; reason: string }>;
	};
}

/** Bulk-finish topological order: child tasks before parent/root tasks, non-boss member tasks before the boss root task; the same layer keeps call order. */
function orderBatchFinishIds(host: RuntimeHost, ids: readonly string[]): string[] {
	if (ids.length <= 1) return [...ids];
	const idSet = new Set(ids);
	const indexOf = new Map(ids.map((id, idx) => [id, idx]));
	const dependents = new Map<string, Set<string>>();
	const inDegree = new Map<string, number>();
	for (const id of ids) {
		dependents.set(id, new Set());
		inDegree.set(id, 0);
	}
	const addEdge = (before: string, after: string): void => {
		if (before === after || !idSet.has(before) || !idSet.has(after)) return;
		const next = dependents.get(before)!;
		if (next.has(after)) return;
		next.add(after);
		inDegree.set(after, (inDegree.get(after) ?? 0) + 1);
	};
	const bossRoots = ids.filter((id) => host.assignedTasks.get(id)?.target === "boss");
	for (const id of ids) {
		const rec = host.assignedTasks.get(id);
		if (!rec) continue;
		if (rec.parentTaskId) addEdge(id, rec.parentTaskId);
		if (rec.rootTaskId) addEdge(id, rec.rootTaskId);
		if (rec.target !== "boss") {
			for (const rootId of bossRoots) addEdge(id, rootId);
		}
	}
	const ready = ids.filter((id) => (inDegree.get(id) ?? 0) === 0);
	const ordered: string[] = [];
	const emitted = new Set<string>();
	while (ready.length > 0) {
		ready.sort((a, b) => (indexOf.get(a) ?? 0) - (indexOf.get(b) ?? 0));
		const current = ready.shift()!;
		ordered.push(current);
		emitted.add(current);
		for (const next of dependents.get(current) ?? []) {
			const rem = (inDegree.get(next) ?? 1) - 1;
			inDegree.set(next, rem);
			if (rem === 0) ready.push(next);
		}
	}
	for (const id of ids) {
		if (!emitted.has(id)) ordered.push(id);
	}
	return ordered;
}

export async function finishTaskForHost(
	host: RuntimeHost,
	hooks: SettlementHooks,
	actor: string,
	taskId: string,
	options: FinishTaskOptions = {},
): Promise<FinishTaskResult> {
	host.reload();
	const cleanId = taskId.trim();
	if (hooks.finishingTasks.has(cleanId)) {
		return { ok: false, message: `Task ${cleanId} is being settled; wait and do not call again.` };
	}
	hooks.finishingTasks.add(cleanId);
	try {
		const result = await finishTaskLocked(host, hooks, actor, cleanId, options);
		if (result.ok) {
			hooks.unresumedTaskIds.delete(cleanId);
			// A settled ticket is a real lifecycle transition: when the boss is not waiting, finish produces no boss-bound footer at all,
			// so without this a spent retry budget would leave the remaining stragglers silent for the rest of the session.
			host.armTailAlertWake();
		}
		return result;
	} finally {
		hooks.finishingTasks.delete(cleanId);
	}
}

/**
 * Finish several tasks in bulk: topologically sort by "child before parent / member ticket before the boss root ticket" and call `finishTask` one by one,
 * so the model can close several child tickets plus their parent/root in a single call; one failure does not block the others, and each outcome is reported.
 */
export async function finishTasksForHost(
	host: RuntimeHost,
	hooks: SettlementHooks,
	actor: string,
	taskIds: readonly string[],
	options: FinishTasksBatchOptions = {},
): Promise<BatchFinishTaskResult> {
	const outcome: "done" | "cancelled" = options.outcome === "cancelled" ? "cancelled" : "done";
	const unique: string[] = [];
	const seen = new Set<string>();
	for (const raw of taskIds) {
		const clean = String(raw ?? "").trim();
		if (!clean || seen.has(clean)) continue;
		seen.add(clean);
		unique.push(clean);
	}
	if (unique.length === 0) {
		return {
			ok: false,
			outcome,
			results: [],
			succeeded: 0,
			failed: 0,
			message: "finish_wf requires at least one valid wfId.",
		};
	}

	host.reload();
	const ordered = orderBatchFinishIds(host, unique);
	const results: BatchFinishTaskItem[] = [];
	const alreadyCascadedBy = new Map<string, string>();
	const conflictedMergeDirs = new Map<string, string>();
	let succeeded = 0;
	let failed = 0;
	for (const id of ordered) {
		const cascadedParent = alreadyCascadedBy.get(id);
		if (cascadedParent && !host.assignedTasks.has(id) && !host.pending.has(id)) {
			succeeded += 1;
			results.push({
				taskId: id,
				ok: true,
				message: `Already cascade-cancelled with parent task ${cascadedParent}.`,
			});
			continue;
		}
		const override = options.itemOverrides?.get(id);
		const itemMerge = override?.merge !== undefined ? override.merge : options.merge;
		const itemStrategy = override?.strategy !== undefined ? override.strategy : options.strategy;
		const itemMessage = override?.message !== undefined ? override.message : options.message;
		const itemSummary = override?.summary !== undefined ? override.summary : options.summary;
		const itemDismissed = override?.dismissedFindings;
		const itemOptions: FinishTaskOptions = {
			outcome,
			...(itemSummary !== undefined ? { summary: itemSummary } : {}),
			...(options.actorGeneration !== undefined ? { actorGeneration: options.actorGeneration } : {}),
			...(options.cascade !== undefined ? { cascade: options.cascade } : {}),
			...(itemMerge ? { merge: true } : {}),
			...(itemStrategy !== undefined ? { strategy: itemStrategy } : {}),
			...(itemMessage !== undefined ? { message: itemMessage } : {}),
			...(itemDismissed?.length ? { dismissedFindings: itemDismissed } : {}),
		};
		const wtBefore = itemMerge === true ? host.worktreeOf(id) : undefined;
		const targetDir = wtBefore ? (wtBefore.parentPath?.trim() || host.cwd) : undefined;
		const conflictBlocker = targetDir ? conflictedMergeDirs.get(targetDir) : undefined;
		if (conflictBlocker) {
			failed += 1;
			const label = targetDir === host.cwd ? "the root repository" : targetDir;
			results.push({
				taskId: id,
				ok: false,
				message: `Skipped merge + close: ${conflictBlocker} left a merge conflict in ${label}; resolve or abort that conflict first, then settle ${id}.`,
			});
			continue;
		}
		if (ordered.length > 1 && itemMerge === true && targetDir && !pendingGitState(targetDir)) {
			itemOptions.abortOnConflict = true;
		}
		const res = await finishTaskForHost(host, hooks, actor, id, itemOptions);
		if (res.ok) {
			succeeded += 1;
			for (const cid of res.cascadedTaskIds ?? []) alreadyCascadedBy.set(cid, res.taskId);
			results.push({
				taskId: res.taskId,
				ok: true,
				target: res.target,
				codename: res.codename,
				...(res.reportPath ? { reportPath: res.reportPath } : {}),
				message: res.message,
			});
		} else {
			if (targetDir && pendingGitState(targetDir)) {
				conflictedMergeDirs.set(targetDir, id);
			}
			failed += 1;
			results.push({
				taskId: id,
				ok: false,
				message: res.message,
				...(res.messageZh ? { messageZh: res.messageZh } : {}),
			});
		}
	}

	const actionLabel = outcome === "cancelled" ? "cancelled" : "settled";
	const header =
		failed === 0
			? `${succeeded} task(s) ${actionLabel} in batch:`
			: succeeded > 0
				? `Batch partially ${actionLabel} (succeeded ${succeeded} / failed ${failed}):`
				: `Batch ${actionLabel} failed (${failed} task(s) total):`;
	const lines = results.map((item) => {
		const mark = failed === 0 ? "-" : item.ok ? "✓" : "✗";
		const who = item.codename ? ` (${item.codename})` : "";
		return `${mark} ${item.taskId}${who}: ${item.message}`;
	});
	// Chinese counterpart of the whole receipt, built only when a failed item actually carries a refusal copy (the human card picks it on a zh UI).
	const linesZh = results.map((item) => {
		const mark = failed === 0 ? "-" : item.ok ? "✓" : "✗";
		const who = item.codename ? ` (${item.codename})` : "";
		return `${mark} ${item.taskId}${who}: ${item.messageZh ?? item.message}`;
	});
	const headerZh =
		failed === 0
			? `本批 ${outcome === "cancelled" ? "已取消" : "已结单"} ${succeeded} 项：`
			: succeeded > 0
				? `本批部分${outcome === "cancelled" ? "取消" : "结单"}（成功 ${succeeded} / 失败 ${failed}）：`
				: `本批${outcome === "cancelled" ? "取消" : "结单"}失败（共 ${failed} 项）：`;
	return {
		ok: failed === 0,
		outcome,
		results,
		succeeded,
		failed,
		message: `${header}\n${lines.join("\n")}`,
		...(results.some((item) => item.messageZh !== undefined) ? { messageZh: `${headerZh}\n${linesZh.join("\n")}` } : {}),
	};
}

/** Recover a landed-merge marker whose task row was already closed by another front-end (or whose closeout history append failed). */
function recoverClosedTaskPendingMerge(
	host: RuntimeHost,
	hooks: SettlementHooks,
	actor: string,
	cleanId: string,
	marker: PendingWorktreeMergeMarker,
	options: FinishTaskOptions,
): FinishTaskResult | undefined {
	let historyRow: TaskHistoryRecord | undefined;
	try {
		historyRow = lookupTaskHistoryById(host.paths, cleanId, true);
	} catch {
		historyRow = undefined;
	}
	const authRow = historyRow ?? marker.historyRecord;
	if (!authRow) return undefined;
	const verdict = authorize(host.team, {
		from: actor,
		action: "finish_task",
		assigner: authRow.assigner,
		assignerDepartment: authRow.assignerDepartment?.trim() ?? "",
	});
	if (!verdict.ok) return { ok: false, message: verdict.reason ?? "finish_wf refused" };
	const actorVerdict = verifyActorGeneration(host.team, actor, options.actorGeneration);
	if (!actorVerdict.ok) return { ok: false, message: actorVerdict.reason ?? "finish_wf refused" };
	if (historyRow) {
		if (historyRow.mergedAt === undefined) {
			let patched = false;
			try {
				patched = patchTaskHistoryWorktreeStatus(host.paths, cleanId, { mergedAt: marker.mergedAt }, {
					onUnpersisted: (message) => host.onWarning(message),
				});
			} catch {
				patched = false;
			}
			if (!patched) {
				return {
					ok: false,
					message: `Landed merge recovery for already-closed task ${cleanId} could not patch task history (history lock busy or unwritable); the pending merge marker was kept — retry finish_wf({ wfId: "${cleanId}", outcome: "done" }) later.`,
				};
			}
		}
		try {
			markFactMerged(host.paths, cleanId);
		} catch {
			// Best-effort FACTS cleanup on recovery.
		}
		clearPendingWorktreeMergeMarker(host.paths, cleanId);
		hooks.reconcileDependentTasks(cleanId);
		return {
			ok: true,
			taskId: cleanId,
			target: historyRow.target,
			codename: historyRow.targetLabel,
			outcome: historyRow.outcome === "cancelled" ? "cancelled" : "done",
			message: `Recovered landed merge for already-closed task ${cleanId}: restored mergedAt in task history, cleared the FACTS pending-merge marker, and re-evaluated downstream merged dependencies.`,
		};
	}
	if (marker.historyRecord) {
		if (host.closing) {
			return {
				ok: false,
				message: `Ordon is shutting down; landed-merge history recovery for closed task ${cleanId} was not persisted (pending marker kept).`,
			};
		}
		let appended = false;
		try {
			appended = appendTaskHistory(host.paths, marker.historyRecord, {
				onUnpersisted: (message) => host.onWarning(message),
			});
		} catch {
			appended = false;
		}
		if (!appended) {
			return {
				ok: false,
				message: `Landed merge recovery for already-closed task ${cleanId} could not append task history (history lock busy or unwritable); the pending merge marker was kept — retry finish_wf({ wfId: "${cleanId}", outcome: "done" }) later.`,
			};
		}
		try {
			markFactMerged(host.paths, cleanId);
		} catch {
			// Best-effort FACTS cleanup on recovery.
		}
		clearPendingWorktreeMergeMarker(host.paths, cleanId);
		hooks.reconcileDependentTasks(cleanId);
		return {
			ok: true,
			taskId: cleanId,
			target: marker.historyRecord.target,
			codename: marker.historyRecord.targetLabel ?? marker.historyRecord.target,
			outcome: marker.historyRecord.outcome === "cancelled" ? "cancelled" : "done",
			message: `Recovered landed merge for already-closed task ${cleanId}: appended its pending task-history row with mergedAt and re-evaluated downstream merged dependencies.`,
		};
	}
	return undefined;
}

async function finishTaskLocked(
	host: RuntimeHost,
	hooks: SettlementHooks,
	actor: string,
	cleanId: string,
	options: FinishTaskOptions = {},
): Promise<FinishTaskResult> {
	let normalizedDismissed: DismissedFinding[] | undefined;
	try {
		normalizedDismissed = normalizeDismissedFindingsStrict(options.dismissedFindings, redactCommandSecrets);
	} catch (error) {
		return { ok: false, message: (error as Error).message };
	}
	let record = host.assignedTasks.get(cleanId);
	let pendingJob = host.pending.get(cleanId);
	const pendingMergeMarker = readPendingWorktreeMergeMarker(host.paths, cleanId);
	if (!record && !pendingJob) {
		if (pendingMergeMarker) {
			const recovered = recoverClosedTaskPendingMerge(host, hooks, actor, cleanId, pendingMergeMarker, options);
			if (recovered) return recovered;
		}
		if (normalizedDismissed?.length) {
			let histRow: TaskHistoryRecord | undefined;
			try {
				histRow = lookupTaskHistoryById(host.paths, cleanId, true);
			} catch {
				histRow = undefined;
			}
			if (histRow) {
				const histVerdict = authorize(host.team, {
					from: actor,
					action: "finish_task",
					assigner: histRow.assigner,
					assignerDepartment: histRow.assignerDepartment?.trim() ?? "",
				});
				if (!histVerdict.ok) return { ok: false, message: histVerdict.reason ?? "finish_wf refused" };
				const actorGenVerdict = verifyActorGeneration(host.team, actor, options.actorGeneration);
				if (!actorGenVerdict.ok) return { ok: false, message: actorGenVerdict.reason ?? "finish_wf refused" };
				if (host.closing) {
					return { ok: false, message: `Ordon is shutting down; dismissed findings for ${cleanId} were not persisted.` };
				}
				const patched = recordHistoryDismissedFindings(host.paths, cleanId, normalizedDismissed);
				if (!patched) {
					return { ok: false, message: `Could not persist dismissed findings onto closed task ${cleanId}.` };
				}
				return {
					ok: true,
					taskId: cleanId,
					target: histRow.target,
					codename: histRow.targetLabel,
					outcome: histRow.outcome === "cancelled" ? "cancelled" : "done",
					message: `Recorded ${normalizedDismissed.length} dismissed finding(s) on closed task ${cleanId} (${normalizedDismissed.map((d) => d.ref).join(", ")}).`,
				};
			}
		}
		return { ok: false, message: `No in-flight or pending-review task ${cleanId} (it may be settled already or the id is wrong)` };
	}
	const landedMergeMarker: PendingWorktreeMergeMarker | undefined = pendingMergeMarker;
	const applyPendingMerge = (rec: AssignedTaskRecord | undefined): AssignedTaskRecord | undefined => {
		if (!rec || !landedMergeMarker) return rec;
		return {
			...rec,
			...(rec.mergedAt === undefined ? { mergedAt: landedMergeMarker.mergedAt } : {}),
			...(landedMergeMarker.cleanupIncomplete === true ? { mergeCleanupIncomplete: true } : {}),
		};
	};
	record = applyPendingMerge(record);
	const target = record?.target ?? pendingJob!.target;
	const assigner = record?.assigner ?? pendingJob?.assigner ?? "boss";
	const assignerDepartment = record?.assignerDepartment ?? pendingJob?.assignerDepartment;
	if (!options.cascadeFromParent) {
		const verdict = authorize(host.team, { from: actor, action: "finish_task", assigner, assignerDepartment });
		if (!verdict.ok) return { ok: false, message: verdict.reason ?? "finish_wf refused" };
	}
	// Stage 0 generation check (lock-free snapshot, first line of defence): the authoritative recheck runs inside the stage-2 lock, right before the row
	// is deleted, so a same-name rehire during the up-to-5s abort wait cannot let the old session settle the new member's ticket.
	const actorVerdict = verifyActorGeneration(host.team, actor, options.actorGeneration);
	if (!actorVerdict.ok) return { ok: false, message: actorVerdict.reason ?? "finish_wf refused" };

	// Gate closed (process exiting): TaskStore's closing branch only changes memory and persists nothing, so going through two-phase finish as usual
	// would reply "finished/persisted" while the tasks remain on disk and revive after a reopen, tearing reports/history apart from the ledger.
	// No finish during exit: disk stays untouched, and an honest non-success receipt saying "not persisted" is returned; after a restart the task is still there and can be finished again.
	if (host.closing) {
		return {
			ok: false,
			message: `Settlement skipped: ordon is shutting down, so the task ledger was not written (disk untouched; report/history not persisted either); the task still exists after restart — settle it again then.`,
		};
	}

	const outcome = options.outcome === "cancelled" ? "cancelled" : "done";
	if (options.merge && outcome === "cancelled") {
		return {
			ok: false,
			message: 'Refused: merge: true cannot be combined with outcome: "cancelled"; drop the worktree separately or omit merge to cancel.',
		};
	}
	if ((options.strategy || options.message?.trim()) && !options.merge) {
		return {
			ok: false,
			message: "Refused: strategy and message on finish_wf require merge: true.",
		};
	}
	const reviewLabelOf = (t: string): string => (t === "boss" ? "boss" : host.codenameOf(t));
	if (outcome === "done") {
		const activeReviews = activeLinkedReviewsForSubject(host.assignedTasks, cleanId);
		if (activeReviews.length > 0) {
			return {
				ok: false,
				message: activeReviewRefusalMessage("finish", cleanId, activeReviews, reviewLabelOf),
			};
		}
	}
	if (actor !== "boss" && (options.strategy || options.message?.trim())) {
		return {
			ok: false,
			message: "Refused: strategy and message on finish_wf are reserved for boss root-branch merges; managers merge into their department main branch with no-ff.",
		};
	}
	const shouldCascadeCancel = outcome === "cancelled" && options.cascade !== false && !options.cascadeFromParent;
	const collectOpenDescendants = (
		allOpen: ReadonlyMap<string, AssignedTaskRecord>,
		liveTarget: string,
	): { ok: true; descendants: AssignedTaskRecord[] } | { ok: false; error: string } => {
		const openBossRoots = [...allOpen.values()].filter((r) => r.target === "boss");
		const soleBossRoot = liveTarget === "boss" && openBossRoots.length === 1;
		// If an intermediate ticket was already cancelled or finished early (moved out of tasks.json into task-history.jsonl),
		// checking only allOpen would break the parent chain in the middle and let still-in-flight grandchild tickets escape; lazily load the historical parent chain on demand to cover multi-level task trees.
		let historyById: ReadonlyMap<string, TaskHistoryRecord> | undefined;
		// A failed history read must not silently degrade to "only the live ledger": in-flight grandchild tickets whose parent chain lives in history would be misjudged as non-descendants,
		// and finish_task would then fail open (measured: with the history file occupied by a directory, an active grandchild still returned ok:true).
		let historyReadError: unknown;
		const lookupParentId = (id: string): string | undefined => {
			const openParent = allOpen.get(id)?.parentTaskId?.trim();
			if (openParent) return openParent;
			if (allOpen.has(id)) return undefined;
			if (!historyById) {
				try {
					historyById = readTaskHistoryMap(host.paths, true);
				} catch (error) {
					historyReadError = error;
					return undefined;
				}
			}
			return historyById.get(id)?.parentTaskId?.trim() || undefined;
		};
		const isDescendant = (rec: AssignedTaskRecord): boolean => {
			if (rec.taskId === cleanId || rec.target === "boss") return false;
			// Sibling-manager AB-BA mutual dispatch (e.g. A dispatches to B, B dispatches a re-test back to A):
			// a reverse child ticket landing on the caller itself must not deadlock the caller's finish; avoid an unsolvable deadlock.
			if (actor !== "boss" && rec.target === actor) return false;
			// The rootTaskId short-circuit is not limited to the boss root ticket: a root ticket under a member's name can also hold old ledger descendants carrying only rootTaskId.
			if (rec.rootTaskId === cleanId) return true;
			let cursor = rec.parentTaskId?.trim();
			const seen = new Set<string>([rec.taskId]);
			while (cursor && !seen.has(cursor)) {
				if (cursor === cleanId) return true;
				seen.add(cursor);
				cursor = lookupParentId(cursor);
			}
			// Compatible with historical ledger records lacking rootTaskId/parentTaskId: intercept old non-user-dispatched tickets only when there is a single boss root task.
			// Note that user-dispatched tickets such as sayFocused persist assigner as "boss" and assignerLabel as one of the user-label literals (see src/i18n zh/en labels), and must not be intercepted by mistake; the shared helper covers every such literal ("you" / "user" and both zh renderings) so none is left out.
			const isUserDirect = isUserDirectDispatch(rec);
			if (soleBossRoot && !rec.rootTaskId && !rec.parentTaskId && !isUserDirect) {
				return true;
			}
			return false;
		};
		const descendants = [...allOpen.values()].filter(isDescendant);
		if (historyReadError) {
			const detail = historyReadError instanceof Error ? historyReadError.message : String(historyReadError);
			return {
				ok: false,
				error: `Cannot read task history (${host.paths.taskHistory}: ${detail}); settlement is blocked to avoid losing in-flight child tasks — fix the file and retry.`,
			};
		}
		return { ok: true, descendants };
	};
	const checkOpenDescendants = (allOpen: ReadonlyMap<string, AssignedTaskRecord>, liveTarget: string): string | undefined => {
		if (outcome !== "done") return undefined;
		if (liveTarget === "boss" && Object.keys(host.team.members).length === 0 && host.pendingApproval()) {
			return "The initial hiring request is still awaiting user approval; the root task cannot be settled yet.";
		}
		const collected = collectOpenDescendants(allOpen, liveTarget);
		if (!collected.ok) return collected.error;
		const openDescendants = collected.descendants;
		if (openDescendants.length === 0) return undefined;
		const describe = (r: AssignedTaskRecord): string => {
			const m = host.team.members[r.target];
			const dept = m?.department?.trim() || r.assignerDepartment?.trim() || "direct";
			const owner = r.target === "boss" ? "boss" : host.codenameOf(r.target);
			const assignerLabel = r.assignerLabel === "用户" ? "user" : r.assignerLabel === "你" ? "you" : r.assignerLabel;
			return `${r.taskId}[${r.state} · ${dept} · ${owner} ← ${assignerLabel}]`;
		};
		if (liveTarget === "boss") {
			return `This root task still has ${openDescendants.length} unsettled member task(s) (${openDescendants.map(describe).join(", ")}); accept or cancel the child tasks first (use get_wf({ wfId }) for details, or contact the owning department head to close them out).`;
		}
		return `Task ${cleanId} still has ${openDescendants.length} unsettled child task(s) (${openDescendants.map(describe).join(", ")}); accept or cancel them before marking this one done (pass outcome: "cancelled" to void it).`;
	};
	const preCheckBlock = checkOpenDescendants(host.assignedTasks, target);
	if (preCheckBlock) return { ok: false, message: preCheckBlock };
	// For cascading cancellation, snapshot open descendants BEFORE deleting the parent so fail-closed history errors block early
	// and sole-boss-root / multi-level descendants are preserved even if the parent's own history write fails.
	let preCancelDescendantIds: string[] = [];
	if (shouldCascadeCancel) {
		const preCollected = collectOpenDescendants(host.assignedTasks, target);
		if (!preCollected.ok) return { ok: false, message: preCollected.error };
		preCancelDescendantIds = preCollected.descendants.map((d) => d.taskId);
	}
	let preCancelReviewIds: string[] = [];
	if (outcome === "cancelled") {
		preCancelReviewIds = openLinkedReviewsForSubject(host.assignedTasks, cleanId).map((r) => r.taskId);
	}

	const checkUnsettledWorktree = (liveTarget: string, taskRecord?: AssignedTaskRecord): string | undefined => {
		if (outcome !== "done" || liveTarget === "boss") return undefined;
		const liveWt = host.worktreeOf(cleanId);
		if (!liveWt || isDepartmentWorktree(liveWt)) return undefined;
		// A manager cannot merge a root-based worktree (no `parentTaskId`); only Boss can merge into root main.
		// Block whenever the caller CAN settle the worktree itself (Boss for any worktree, or a manager for a department-branch child worktree).
		if (actor !== "boss" && !liveWt.parentTaskId) return undefined;
		// A direct `worktree merge` that landed but could not remove its leftover record persists this marker (only together with mergedAt).
		// Merges that intentionally keep unmerged history or ignored deliverables never set it, so the unmerged-work protection stays intact.
		const rec = taskRecord ?? host.assignedTasks.get(cleanId);
		if (rec?.mergeCleanupIncomplete === true && rec.mergedAt !== undefined) return undefined;
		const validity = inspectWorktreeValidity(liveWt);
		if (!validity.valid) return undefined;
		return `Cannot mark task ${cleanId} done: its isolated worktree (${liveWt.branch} at ${liveWt.path}) still has unsettled changes (${validity.reason}). Merge and close in one call with finish_wf({ wfId: "${cleanId}", merge: true }) — or handle it separately with worktree({ action: "merge" | "drop", taskId: "${cleanId}" }).`;
	};

	const codename = target === "boss" ? "boss" : host.codenameOf(target);
	const actorLabel = actor === "boss" ? "boss" : host.codenameOf(actor);
	const targetGen = target === "boss" ? 1 : (record?.generation ?? pendingJob?.generation ?? host.team.members[target]?.generation ?? 1);
	const targetSessionFile = target === "boss" ? undefined : host.team.members[target]?.sessionFile;
	const isUnclaimedPoolTarget = record?.waitingPool === true || target.startsWith("pool:");
	const fallbackCloseReportPath = isUnclaimedPoolTarget
		? reportFile(host.paths, cleanId)
		: reportFile(host.paths, cleanId, target, targetGen, targetSessionFile);
	const reportPath = record?.reportPath?.trim() ? record.reportPath : fallbackCloseReportPath;

	// Cross-foreground cancellation protection: if the ticket is running in another foreground session that is still online, this foreground cannot abort its turn, so refuse directly instead of faking a successful cancellation.
	if (outcome === "cancelled" && !pendingJob) {
		let foreignRunning = false;
		try {
			const stored = readTasks(host.paths).find((t) => t.taskId === cleanId);
			if (stored) {
				if (stored.sessionId !== host.options.sessionId) {
					try {
						const release = lockTaskSession(host.paths, stored.sessionId);
						release();
					} catch {
						foreignRunning = true;
					}
				}
			}
		} catch {
			// A failed tasks.json read falls back to the strict ledger write lock below.
		}
		if (foreignRunning) {
			return {
				ok: false,
				message: `Cannot cancel task ${cleanId}: it is running in another live front-end session and cannot be aborted across processes; cancel it from that session or use /ordon stop.`,
			};
		}
	}

	// If the member already called `report(kind="done")` and is only finishing its closing stop turn (no next queued
	// write task forcing an abort, not waiting), wait briefly for `taskPromise` to settle naturally BEFORE snapshotting
	// and consuming metrics: this lets the rack emit final turn usage (avoiding truncated metrics.jsonl) and release the
	// worktree lock cleanly.
	const initialConcurrent = host.concurrentTasks.has(cleanId);
	const initialMemberTracker = memberTrackerOf(host, target);
	const initialRunningThisTask = Boolean(
		pendingJob &&
			!initialConcurrent &&
			(initialMemberTracker?.taskId === cleanId || host.worktrees.writers.get(cleanId) === target),
	);
	const initialMemberState = initialMemberTracker?.state;
	const initialHasNextQueued = Boolean(
		pendingJob && [...host.pending.values()].some((p) => p !== pendingJob && p.target === target),
	);
	const initialNeedsAbort = Boolean(
		pendingJob &&
			(outcome === "cancelled" ||
				(initialRunningThisTask &&
					(initialMemberState === "waiting" ||
						(host.isSerialTask(target) && record?.reportedDone === true && initialHasNextQueued)))),
	);
	if (outcome === "done" && initialRunningThisTask && !initialNeedsAbort && record?.reportedDone === true) {
		const inFlightWrapUp = host.taskPromises.get(cleanId);
		const waitMs = typeof options.wrapUpWaitMs === "number" && options.wrapUpWaitMs >= 0 ? options.wrapUpWaitMs : 15_000;
		if (inFlightWrapUp && waitMs > 0) {
			const priorReportText = record.lastReportText ?? "";
			const priorReworkText = record.lastReworkText ?? "";
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					inFlightWrapUp.catch(() => {}),
					new Promise<void>((resolve) => {
						timer = setTimeout(resolve, waitMs);
						timer.unref?.();
					}),
				]);
			} finally {
				if (timer) clearTimeout(timer);
			}
			host.reload();
			const refreshed = host.assignedTasks.get(cleanId);
			if (!refreshed) {
				return {
					ok: false,
					message: `Settlement skipped: task ${cleanId} was already settled or removed while awaiting wrap-up.`,
				};
			}
			if (
				refreshed.state !== "pending_review" ||
				refreshed.reportedDone !== true ||
				(refreshed.lastReworkText ?? "") !== priorReworkText ||
				(refreshed.lastReportText ?? "") !== priorReportText
			) {
				return {
					ok: false,
					message: `Settlement re-check conflict: task ${cleanId} was reworked or updated while awaiting wrap-up; refresh and re-confirm.`,
				};
			}
			record = applyPendingMerge(refreshed);
			pendingJob = host.pending.get(cleanId);
		}
	}

	if (record?.waitingDependency && outcome === "done") {
		return {
			ok: false,
			message: `Cannot mark task ${cleanId} done: it is still waiting on dependencies and has not executed yet. Cancel it with outcome: "cancelled" if no longer needed.`,
		};
	}
	if (record?.waitingPool && outcome === "done") {
		return {
			ok: false,
			message: `Cannot mark task ${cleanId} done: it is still queued in pool "${record.pool ?? "unknown"}" waiting for an idle member. Cancel it with outcome: "cancelled" if no longer needed.`,
		};
	}

	let mergeReceiptNote = "";
	let mergeReceiptNoteZh = "";
	let mergedWorktreeBranch: string | undefined;
	let mergeApplied = false;
	let mergeCleanupIncomplete = false;
	if (options.merge && outcome === "done" && target !== "boss") {
		// Pre-merge gates: everything cheap and non-worktree-dependent must refuse BEFORE the worktree merge lands,
		// because a merge cannot be rolled back afterwards (a post-merge refusal would leave the worktree merged yet the task open).
		if (host.closing) {
			return {
				ok: false,
				message: `Settlement skipped: ordon is shutting down, so the task ledger was not written (disk untouched; report/history not persisted either); the task still exists after restart — settle it again then.`,
			};
		}
		const preMergeUnreportedConcurrent = Boolean(
			record?.reportedDone !== true &&
				pendingJob &&
				!pendingJob.cancellation.signal.aborted &&
				!pendingJob.settledByFinish &&
				host.concurrentTasks.has(cleanId),
		);
		if (preMergeUnreportedConcurrent) {
			return {
				ok: false,
				message: `Cannot mark task ${cleanId} done: ${codename} is still running it in the shared turn and has not reported done yet. Wait for the report (then settle it), or stop it with outcome: "cancelled".`,
			};
		}
		// Ledger preflight: the authoritative stage-1 probe still runs inside the abort path, but a stale actor generation,
		// a vanished row or an unwritable ledger must block before merging rather than after.
		let preflightRefusal: { message: string; messageZh?: string } | undefined;
		try {
			const probe = hooks.mutateAssignedTasks(
				(tasks) => {
					const probeGeneration = verifyActorGeneration(host.reload(), actor, options.actorGeneration);
					if (!probeGeneration.ok) {
						preflightRefusal = {
							message: `Settlement refused: ${probeGeneration.reason ?? "finish_wf refused"}`,
							...(probeGeneration.reasonZh ? { messageZh: `结单被拒：${probeGeneration.reasonZh}` } : {}),
						};
						throw new Error(preflightRefusal.message);
					}
					const preflightReviews = activeLinkedReviewsForSubject(tasks, cleanId);
					if (preflightReviews.length > 0) {
						preflightRefusal = {
							message: activeReviewRefusalMessage("finish", cleanId, preflightReviews, reviewLabelOf),
						};
						throw new Error(preflightRefusal.message);
					}
					return tasks.has(cleanId);
				},
				{ strict: true },
			);
			if (preflightRefusal) return { ok: false, ...preflightRefusal };
			if (!probe.applied || probe.value !== true) {
				host.reload();
				return {
					ok: false,
					message: `Settlement failed: task ${cleanId} was already settled or cancelled by another front-end (the row is gone from the ledger); no report, history or metrics were written — refresh and verify.`,
				};
			}
		} catch (error) {
			if (preflightRefusal) return { ok: false, ...preflightRefusal };
			return {
				ok: false,
				message: `Settlement failed: could not write the task ledger (${(error as Error).message}); retry later.`,
			};
		}
	}
	// Any failure after a successful merge (closing, stage-1 ledger probe, stage-2 recheck/conflict, ledger write error) must
	// tell the caller the merge already landed and was NOT rolled back, plus how to retry. Git state is never reverted.
	// The landed merge must also leave a durable `mergedAt`: the retry close (without `merge: true`) has no worktree left
	// to merge and the deferred merge record is only written by a successful finish. Without it, history archives the
	// task as closed without merging its worktree and downstream `merged` dependencies stay blocked. Reuse the runtime's
	// `recordTaskWorktreeMerged` (stamps the open row or patches archived history, then re-evaluates dependents) exactly
	// once per failure, independent of the message language.
	let mergeLandedRecorded = false;
	let mergeLandedPersisted = false;
	const postMergeFailure = (message: string, messageZh?: string): FinishTaskResult => {
		if (mergeApplied && !mergeLandedRecorded) {
			mergeLandedRecorded = true;
			try {
				mergeLandedPersisted = hooks.recordTaskWorktreeMerged(cleanId, mergeCleanupIncomplete ? { cleanupIncomplete: true } : {}) === true;
			} catch {
				mergeLandedPersisted = false;
			}
		}
		const notPersistedNote =
			mergeApplied && !mergeLandedPersisted
				? "\n[merge state not recorded] The landed merge could NOT be persisted to the task ledger, task history, or the pending-merge marker (state storage is unwritable or locked). The changes ARE in the target branch, but retrying without repairing state storage may archive the task without mergedAt and leave FACTS/downstream `merged` dependencies incomplete; repair the state path first, then retry close."
				: "";
		const notPersistedNoteZh =
			mergeApplied && !mergeLandedPersisted
				? "\n[合入状态未落盘] 合入已生效但无法写入任务账本、历史或待补记标记（状态目录不可写或被锁）；改动已在目标分支上，但未修复状态存储前重试结单可能丢失 mergedAt，导致 FACTS/下游 merged 依赖不完整，请先修复状态路径再重试。"
				: "";
		const mergeReceipt = mergeApplied ? mergeReceiptNote.trim() : "";
		const mergeReceiptZh = mergeApplied ? mergeReceiptNoteZh.trim() || mergeReceipt : "";
		const mergeReceiptNoteEn = mergeReceipt ? `\n[merge] ${mergeReceipt}` : "";
		const mergeReceiptNoteZhText = mergeReceiptZh ? `\n[merge] ${mergeReceiptZh}` : "";
		// Only claim the worktree was already settled when no kept scene/cleanup record remains.
		const worktreeCleaned = mergeApplied && !mergeCleanupIncomplete && !host.worktreeOf(cleanId);
		const mergeAppliedGuidanceEn = worktreeCleaned
			? `Fix the cause above, then retry finish_wf({ wfId: "${cleanId}", outcome: "done" }) to close the task (the worktree is already settled, so no second merge is needed).`
			: `The worktree is still kept, so retrying finish_wf({ wfId: "${cleanId}", outcome: "done" }) will be refused until you follow the recovery path in the [merge] receipt above and the worktree is cleaned up.`;
		const mergeAppliedGuidanceZh = worktreeCleaned
			? `排除上述原因后用 finish_wf({ wfId: "${cleanId}", outcome: "done" }) 重试结单即可（工作树已结算，无需再次合并）。`
			: `工作树仍未清理，按上方 [merge] 回执中的原因和恢复路径清理现场前，重试 finish_wf({ wfId: "${cleanId}", outcome: "done" }) 仍会被拒绝。`;
		return {
			ok: false,
			message: mergeApplied
				? `${message}${notPersistedNote}${mergeReceiptNoteEn}\n[merge already applied] The worktree merge succeeded before this settlement failed and was NOT rolled back; the changes are already in the target branch. ${mergeAppliedGuidanceEn}`
				: message,
			...(mergeApplied && messageZh
				? { messageZh: `${messageZh}${notPersistedNoteZh}${mergeReceiptNoteZhText}\n[合入已生效] 工作树合并已成功且未回滚，改动已在目标分支上；${mergeAppliedGuidanceZh}` }
				: messageZh
					? { messageZh }
					: {}),
		};
	};
	if (options.merge && outcome === "done" && target !== "boss") {
		const liveWt = host.worktreeOf(cleanId);
		if (liveWt) {
			if (isScratchWorktree(liveWt)) {
				return {
					ok: false,
					message: `Cannot finish task ${cleanId}: ${liveWt.taskId} is an experimental scratch worktree and cannot be merged directly.`,
				};
			}
			if (isSnapshotWorktree(liveWt)) {
				return {
					ok: false,
					message: `Cannot finish task ${cleanId}: ${liveWt.taskId} is an integration snapshot and cannot be merged directly.`,
				};
			}
			if (isDepartmentWorktree(liveWt)) {
				return {
					ok: false,
					message: `Cannot finish task ${cleanId}: ${liveWt.taskId} is a department main-branch worktree; merge it via worktree({ action: "merge", taskId: "${liveWt.taskId}" }).`,
				};
			}
			const currentRecord = applyPendingMerge(host.assignedTasks.get(cleanId)) ?? record;
			if (currentRecord?.mergedAt !== undefined && currentRecord.mergeCleanupIncomplete === true) {
				// A previous merge already landed and only its cleanup failed (leaving a mergedAt + mergeCleanupIncomplete
				// row); retrying with merge:true must close as merged instead of attempting a second merge, whose leftover
				// directory is typically already gone.
				mergedWorktreeBranch = liveWt.branch;
				mergeReceiptNote = `the worktree merge already landed earlier; no second merge was attempted and the task closed as merged (cleanup of the leftover worktree record ${liveWt.path}, branch ${liveWt.branch || "none"}, was incomplete)`;
				mergeReceiptNoteZh = "";
				mergeApplied = true;
				mergeCleanupIncomplete = true;
			} else if (actor === "boss") {
				const editBlocked = host.blockedFromEditing();
				if (editBlocked) return { ok: false, message: editBlocked };
				const merged = await host.settleWorktree(cleanId, "merge", {
					...(options.strategy ? { strategy: options.strategy } : {}),
					...(options.message?.trim() ? { message: options.message.trim() } : {}),
					...(options.wrapUpWaitMs !== undefined ? { wrapUpWaitMs: options.wrapUpWaitMs } : {}),
					deferMergedRecord: true,
					...(options.abortOnConflict ? { abortOnConflict: true } : {}),
				});
				if (!merged.ok) {
					return {
						ok: false,
						message: `Cannot finish task ${cleanId}: merge failed (task kept open) — ${merged.message}`,
						...(merged.messageZh ? { messageZh: `无法结单 ${cleanId}：合并失败（任务仍保留） — ${merged.messageZh}` } : {}),
					};
				}
				mergedWorktreeBranch = liveWt.branch;
				mergeReceiptNote = merged.message;
				mergeReceiptNoteZh = merged.messageZh ?? "";
				mergeApplied = true;
				mergeCleanupIncomplete = (merged as { cleanupIncomplete?: boolean }).cleanupIncomplete === true;
			} else {
				const liveTeam = host.reload();
				const sender = liveTeam.members[actor];
				const dept = sender?.department?.trim() ?? "";
				if (!sender || sender.role !== "manager" || !dept) {
					return {
						ok: false,
						message: `Refused: ${actor} is not a serving department manager and cannot merge worktrees.`,
					};
				}
				const wtDept = host.resolveWorktreeDepartment(liveWt);
				const targetVerdict = authorize(liveTeam, {
					from: actor,
					action: "worktree",
					department: wtDept,
				});
				const transferredAssignedTask = record?.assigner === actor;
				if (!targetVerdict.ok && !transferredAssignedTask) {
					return { ok: false, message: targetVerdict.reason ?? "worktree merge refused" };
				}
				const deptWt = host.departmentWorktreeOf(dept);
				if (!deptWt) {
					return {
						ok: false,
						message: `Refused: department "${dept}" has no main branch yet, so ${cleanId} cannot be merged inside the department (if its base is the root main branch, hand the merge to a superior).`,
					};
				}
				if (liveWt.base !== deptWt.branch) {
					return {
						ok: false,
						message: `Refused: the base of ${cleanId} is ${liveWt.base || "unknown"}, not the "${dept}" department main branch ${deptWt.branch}; merging a parent main branch would overstep your authority, so hand it to the owner of that base.`,
					};
				}
				const merged = await host.settleWorktree(cleanId, "merge", {
					targetDir: deptWt.path,
					requester: actor,
					...(options.wrapUpWaitMs !== undefined ? { wrapUpWaitMs: options.wrapUpWaitMs } : {}),
					deferMergedRecord: true,
					...(options.abortOnConflict ? { abortOnConflict: true } : {}),
				});
				if (!merged.ok) {
					return {
						ok: false,
						message: `Cannot finish task ${cleanId}: merge failed (task kept open) — ${merged.message}`,
						...(merged.messageZh ? { messageZh: `无法结单 ${cleanId}：合并失败（任务仍保留） — ${merged.messageZh}` } : {}),
					};
				}
				mergedWorktreeBranch = liveWt.branch;
				mergeReceiptNote = merged.message;
				mergeReceiptNoteZh = merged.messageZh ?? "";
				mergeApplied = true;
				mergeCleanupIncomplete = (merged as { cleanupIncomplete?: boolean }).cleanupIncomplete === true;
			}
		}
	}

	const preWorktreeBlock = mergeCleanupIncomplete ? undefined : checkUnsettledWorktree(target, record);
	if (preWorktreeBlock) return postMergeFailure(preWorktreeBlock);

	const finishSnapshot = record ? finishRowFingerprint(record) : undefined;

	const isConcurrent = host.concurrentTasks.has(cleanId);
	const memberTracker = memberTrackerOf(host, target);
	const runningThisTask = Boolean(
		pendingJob &&
			!isConcurrent &&
			(memberTracker?.taskId === cleanId || host.worktrees.writers.get(cleanId) === target),
	);
	const memberState = memberTracker?.state;
	const hasNextQueued = Boolean(pendingJob && [...host.pending.values()].some((p) => p !== pendingJob && p.target === target));
	const liveRunState = memberState === "running" || memberState === "stuck";
	const sharedTurnByTarget = [...host.pending.entries()].some(
		([id, p]) => id !== cleanId && p.target === target && host.concurrentTasks.has(id),
	);
	const loneRunningTurn = runningThisTask && liveRunState && !sharedTurnByTarget;
	const unreportedLiveRun = Boolean(
		record?.reportedDone !== true &&
			pendingJob &&
			!pendingJob.cancellation.signal.aborted &&
			!pendingJob.settledByFinish &&
			loneRunningTurn,
	);
	const unreportedConcurrent = Boolean(
		record?.reportedDone !== true &&
			pendingJob &&
			!pendingJob.cancellation.signal.aborted &&
			!pendingJob.settledByFinish &&
			isConcurrent,
	);
	if (outcome === "done" && unreportedConcurrent) {
		return postMergeFailure(
			`Cannot mark task ${cleanId} done: ${codename} is still running it in the shared turn and has not reported done yet. Wait for the report (then settle it), or stop it with outcome: "cancelled".`,
		);
	}
	const needsAbort = Boolean(
		pendingJob &&
			(outcome === "cancelled" ||
				(outcome === "done" && unreportedLiveRun) ||
				(runningThisTask && (memberState === "waiting" || (host.isSerialTask(target) && record?.reportedDone === true && hasNextQueued)))),
	);
	let abortedFinishedTurn = false;
	if (needsAbort && pendingJob) {
		let stillPresent = false;
		let generationRefusal: { message: string; messageZh?: string } | undefined;
		try {
			const probe = hooks.mutateAssignedTasks(
				(tasks) => {
					const probeGeneration = verifyActorGeneration(host.reload(), actor, options.actorGeneration);
					if (!probeGeneration.ok) {
						generationRefusal = {
							message: `Settlement refused: ${probeGeneration.reason ?? "finish_wf refused"}`,
							...(probeGeneration.reasonZh ? { messageZh: `结单被拒：${probeGeneration.reasonZh}` } : {}),
						};
						throw new Error(generationRefusal.message);
					}
					return tasks.has(cleanId);
				},
				{ strict: true },
			);
			stillPresent = probe.applied && probe.value === true;
		} catch (error) {
			if (generationRefusal) {
				return postMergeFailure(generationRefusal.message, generationRefusal.messageZh);
			}
			return postMergeFailure(`Settlement failed: could not write the task ledger (${(error as Error).message}); retry later.`);
		}
		if (!stillPresent) {
			host.reload();
			return postMergeFailure(
				`Settlement failed: task ${cleanId} was already settled or cancelled by another front-end (the row is gone from the ledger); no report, history or metrics were written — refresh and verify.`,
			);
		}
		const taskPromise = host.taskPromises.get(cleanId);
		pendingJob.settledByFinish = true;
		pendingJob.cancellation.abort();
		if (runningThisTask) {
			abortedFinishedTurn = true;
			await host.pool.abort(target).catch(() => {});
		}
		if (taskPromise) {
			await Promise.race([
				taskPromise.catch(() => {}),
				new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
			]);
		}
		if (outcome === "cancelled" && memberTrackerOf(host, target)?.taskId === cleanId) {
			host.tracker.finish(target, "cancelled");
		}
	}

	const metricGen = pendingJob?.generation ?? record?.generation ?? host.team.members[target]?.generation ?? 1;
	const finishedAt = Date.now();
	const wt = host.worktreeOf(cleanId);

	let removedRecord: AssignedTaskRecord | undefined;
	let rejectedReason: string | undefined;
	let finalReply = "";
	let planAutoClosedSteps = 0;
	let closeReportWarning: string | undefined;
	let historyPersistWarning = "";
	const rollbackPhase1Abort = (): void => {
		if (!pendingJob) return;
		pendingJob.settledByFinish = false;
		if (abortedFinishedTurn && host.pending.get(cleanId) === pendingJob) {
			host.pending.delete(cleanId);
			host.concurrentTasks.delete(cleanId);
		}
	};
	if (host.closing) {
		rollbackPhase1Abort();
		return postMergeFailure(
			`Settlement skipped: ordon is shutting down, so the task ledger was not written (disk untouched; report/history not persisted either); the task still exists after restart — settle it again then.`,
		);
	}
	try {
		const mutation = hooks.mutateAssignedTasks((tasks, markDirty) => {
			const live = tasks.get(cleanId);
			if (!live) return undefined;
			if (finishSnapshot !== undefined && finishRowFingerprint(live) !== finishSnapshot) {
				rejectedReason = `Settlement re-check conflict: task ${cleanId} was sent back for rework / reactivated by another front-end, or received a new report, during the settlement window (state, run turn or body changed); no report, history or metrics were written — refresh and re-confirm.`;
				return undefined;
			}
			const liveTeam = host.reload();
			const liveGeneration = verifyActorGeneration(liveTeam, actor, options.actorGeneration);
			if (!liveGeneration.ok) {
				rejectedReason = liveGeneration.reason ?? "finish_wf refused";
				return undefined;
			}
			if (!options.cascadeFromParent) {
				const liveVerdict = authorize(liveTeam, {
					from: actor,
					action: "finish_task",
					assigner: live.assigner,
					assignerDepartment: live.assignerDepartment,
				});
				if (!liveVerdict.ok) {
					rejectedReason = liveVerdict.reason ?? "finish_wf refused";
					return undefined;
				}
			}
			if (outcome === "done") {
				const liveReviews = activeLinkedReviewsForSubject(tasks, cleanId);
				if (liveReviews.length > 0) {
					rejectedReason = activeReviewRefusalMessage("finish", cleanId, liveReviews, reviewLabelOf);
					return undefined;
				}
			}
			const liveDescendantBlock = checkOpenDescendants(tasks, live.target);
			if (liveDescendantBlock) {
				rejectedReason = liveDescendantBlock;
				return undefined;
			}
			const effectiveLive = applyPendingMerge(live) ?? live;
			const liveWorktreeBlock = mergeCleanupIncomplete ? undefined : checkUnsettledWorktree(live.target, effectiveLive);
			if (liveWorktreeBlock) {
				rejectedReason = liveWorktreeBlock;
				return undefined;
			}
			const settledPlan = outcome === "done" ? settlePlanOnDone(live.plan, finishedAt) : { plan: live.plan, autoClosedSteps: 0 };
			planAutoClosedSteps = settledPlan.autoClosedSteps;
			const closedPlan = settledPlan.plan;
			const snap: AssignedTaskRecord = {
				...effectiveLive,
				...(closedPlan ? { plan: closedPlan } : {}),
			};
			tasks.delete(cleanId);
			markDirty();
			return snap;
		}, {
			strict: true,
			afterWrite: (snap) => {
				if (!snap || host.closing) return;
				const replyStr = [snap.lastReportText, options.summary ? `[accept & settle · ${actorLabel}] ${options.summary}` : ""]
					.filter(Boolean)
					.join("\n\n");
				finalReply = replyStr;
				const hasCurrentDeliverable = Boolean(
					outcome === "done" &&
						snap.reportedDone === true &&
						snap.deliverablePath &&
						snap.reportPath === snap.deliverablePath &&
						existsSync(snap.deliverablePath),
				);
				const closeWritePath = hasCurrentDeliverable ? snap.deliverablePath! : fallbackCloseReportPath;
				if ((replyStr || !existsSync(closeWritePath)) && !hasCurrentDeliverable) {
					try {
						mkdirSync(dirname(closeWritePath), { recursive: true });
						const body = renderReport({
							taskId: cleanId,
							member: target,
							task: snap.text ?? pendingJob?.text ?? "",
							reply: replyStr || (outcome === "cancelled" ? "The task was cancelled by the assigner." : "The task was accepted and settled by the assigner."),
							delivery: snap.reportedDone === true ? snap.lastReportText?.trim() || undefined : undefined,
							error: outcome === "cancelled" ? "cancelled by assigner" : undefined,
							startedAt: snap.createdAt ?? pendingJob?.acceptedAt ?? finishedAt,
							finishedAt,
							sessionFile: target === "boss" ? "boss" : (host.pool.sessionOf(target) ?? sessionFile(host.paths, target, targetGen, targetSessionFile)),
							selfEdits: host.planState.selfEditCount,
							planMarkdown: renderPlanMarkdownSection(snap.plan),
							outcome: {
								status: outcome === "cancelled" ? "failed" : "done",
								text: replyStr,
								...(outcome === "cancelled" ? { error: "cancelled" } : {}),
							},
						});
						const tmp = `${closeWritePath}.${process.pid}.tmp`;
						writeFileSync(tmp, body, "utf8");
						renameSync(tmp, closeWritePath);
					} catch (error) {
						closeReportWarning = `Close report for ${cleanId} could not be written to ${closeWritePath} (${
							error instanceof Error ? error.message : String(error)
						}); the ticket is settled, but no report file exists.`;
						cleanupReportTmp(closeWritePath);
					}
				}
				const hasUnsettledBucket =
					target !== "boss" ? host.usageTracker.hasUnsettledBucket(target, metricGen, cleanId) : false;
				const shouldSettleStaffMetric =
					target !== "boss" &&
					(outcome === "done"
						? snap.metricStatus !== "done" || hasUnsettledBucket
						: hasUnsettledBucket || (pendingJob?.metricBaseline !== undefined && snap.metricStatus === undefined));
				if (shouldSettleStaffMetric) {
					try {
						const baseline = pendingJob?.metricBaseline;
						const member = host.team.members[target];
						const settled = host.usageTracker.consumeTask(target, metricGen, cleanId, host.usageOf(target), finishedAt);
						let usage = { ...ZERO_USAGE };
						let cost = 0;
						if (snap.metricStatus === undefined || hasUnsettledBucket) {
							if (settled) {
								usage = settled.usage;
								cost = settled.cost;
							} else if (baseline !== undefined && snap.metricStatus === undefined) {
								const afterUsage = host.usageOf(target);
								usage = usageDelta(baseline.beforeUsage.usage, afterUsage.usage);
								cost = Math.max(0, afterUsage.cost - baseline.beforeUsage.cost);
							}
						}
						const skipMetricRow =
							outcome === "done"
								? snap.metricStatus === "done" && settled && settled.usage.total === 0 && settled.cost === 0
								: usage.total <= 0 && cost <= 0;
						if (!skipMetricRow) {
							const rawStartedAt =
								settled?.meta.startedAt ??
								baseline?.startedAt ??
								pendingJob?.started?.at ??
								snap.run?.started?.at ??
								snap.createdAt ??
								pendingJob?.acceptedAt ??
								finishedAt;
							const startedAt = Math.min(rawStartedAt, finishedAt);
							const role: Role = settled?.meta.role ?? baseline?.memberRole ?? member?.role ?? "worker";
							const department = settled?.meta.department ?? baseline?.memberDepartment ?? member?.department ?? snap.assignerDepartment ?? "";
							const model =
								settled?.meta.model ??
								baseline?.memberModel ??
								(member ? resolveMemberModelConfig(member, host.config, host.defaultModel, host.team).model : undefined);
							const round = Math.max(1, (snap.reworkCount ?? 0) + 1, pendingJob?.reworkPrompt !== undefined ? 2 : 1);
							appendTaskMetric(host.paths, {
								version: 1,
								taskId: cleanId,
								member: target,
								codename,
								role,
								department,
								status: outcome === "cancelled" ? "cancelled" : "done",
								startedAt,
								finishedAt,
								durationMs: settled?.durationMs ?? Math.max(0, finishedAt - startedAt),
								usage,
								cost,
								worktree: settled?.meta.worktree ?? baseline?.worktree ?? Boolean(snap.worktreeBranch || wt),
								retries: 0,
								round,
								...(round >= 2 ? { rework: true } : {}),
								...(model ? { model } : {}),
								...(snap.title ? { title: snap.title } : {}),
								...(snap.parentTaskId ? { parentTaskId: snap.parentTaskId } : {}),
								...(snap.rootTaskId ? { rootTaskId: snap.rootTaskId } : {}),
							});
						}
					} catch {
						// A failed metrics persist does not block finish.
					}
				} else if (target === "boss") {
					hooks.recordBossRootMetric(
						{
							taskId: cleanId,
							status: outcome === "cancelled" ? "cancelled" : "done",
							startedAt: snap.createdAt ?? finishedAt,
							...(snap.title ? { title: snap.title } : {}),
							...(snap.rootTaskId ? { rootTaskId: snap.rootTaskId } : {}),
						},
						finishedAt,
					);
				}
			},
		});
		removedRecord = mutation.applied ? mutation.value : undefined;
	} catch (error) {
		rollbackPhase1Abort();
		return postMergeFailure(`Settlement failed: could not write the task ledger (${(error as Error).message}); retry later.`);
	}
	if (rejectedReason !== undefined) {
		rollbackPhase1Abort();
		return postMergeFailure(rejectedReason);
	}
	if (!removedRecord) {
		rollbackPhase1Abort();
		host.reload();
		return postMergeFailure(
			`Settlement failed: task ${cleanId} was already settled or cancelled by another front-end (the row is gone from the ledger); no report, history or metrics were written — refresh and verify.`,
		);
	}

	const finalRec = removedRecord;
	host.evictStaleNotificationsForTask(cleanId);
	if (finalRec.assignerDepartment) {
		try {
			removeHandoverByTaskId(host.paths, finalRec.assignerDepartment, cleanId);
		} catch {
			// Failure to clean stale handover entries does not block an already effective finish.
		}
	}
	if (!finalReply) {
		finalReply = [finalRec.lastReportText, options.summary ? `[accept & settle · ${actorLabel}] ${options.summary}` : ""]
			.filter(Boolean)
			.join("\n\n");
	}
	host.concurrentTasks.delete(cleanId);
	if (pendingJob) {
		pendingJob.settledByFinish = true;
		if (host.pending.get(cleanId) === pendingJob) host.pending.delete(cleanId);
	}
	if (outcome === "cancelled" && target !== "boss") {
		host.usageTracker.cancelTask(target, metricGen, cleanId, host.usageOf(target));
		// Leaf members bind bg_task strictly to their current task workspace; cancel it when their task is cancelled.
		if (host.team.members[target]?.role !== "manager") {
			host.cancelBgTasksOf(target, `task ${cleanId} cancelled`);
		}
	}
	const kind = outcome === "cancelled" ? "cancelled" : "done";
	hooks.notifyWaitersTaskEnded([{ taskId: cleanId, target, assigner }], {
		kind,
		reason: outcome === "cancelled" ? `cancelled by ${actorLabel}` : `settled by ${actorLabel}`,
		skipOwners: new Set([actor]),
	});

	if (!host.closing) {
		try {
			const createdAt = finalRec.createdAt ?? pendingJob?.acceptedAt ?? finishedAt;
			const assignerLabel =
				assigner === "boss"
					? "boss"
					: assigner === "user"
						? "user"
						: host.team.members[assigner]
							? host.codenameOf(assigner)
							: finalRec.assignerLabel || assigner;
			const worktreeBranch = finalRec.worktreeBranch ?? mergedWorktreeBranch ?? wt?.branch;
			const summaryText = options.summary?.trim() || finalRec.lastReportText?.trim() || undefined;
			const settledReportPath =
				outcome === "done" &&
				finalRec.reportedDone === true &&
				finalRec.deliverablePath &&
				finalRec.reportPath === finalRec.deliverablePath &&
				existsSync(finalRec.deliverablePath)
					? finalRec.deliverablePath
					: fallbackCloseReportPath;
			const targetGeneration = finalRec.generation ?? host.team.members[target]?.generation ?? 1;
			const reworkCount = finalRec.reworkCount ?? 0;
			const completedTouchedFiles = finalRec.deliverableTouchedFiles?.length ? finalRec.deliverableTouchedFiles : undefined;
			const profileFallbackPaths = [
				...(finalRec.brief?.writeScope ?? [])
					.map(writeScopeEntryPath)
					.filter((p): p is string => Boolean(p)),
				...(finalRec.brief?.files ?? []),
			];
			// Capture aggregate verification numbers (including cross-task duplicates with other live ledgers)
			// before the ledger is cleared below.
			const allVerifications = readAllTaskVerifications(host.paths);
			const beforeClose = summarizeDuplicateVerifications(allVerifications, []);
			const afterClose = summarizeDuplicateVerifications(
				allVerifications.filter((ledger) => ledger.taskId !== cleanId),
				[],
			);
			const verificationStats = {
				totalVerifyRuns: Math.max(0, beforeClose.totalVerifyRuns - afterClose.totalVerifyRuns),
				totalVerifyDurationMs: Math.max(0, beforeClose.totalVerifyDurationMs - afterClose.totalVerifyDurationMs),
				duplicateVerifyRuns: Math.max(0, beforeClose.duplicateVerifyRuns - afterClose.duplicateVerifyRuns),
				duplicateVerifyDurationMs: Math.max(
					0,
					beforeClose.duplicateVerifyDurationMs - afterClose.duplicateVerifyDurationMs,
				),
			};
			const historyRecord: TaskHistoryRecord = {
				version: 1,
				taskId: cleanId,
				assigner,
				assignerLabel,
				target,
				targetLabel: codename,
				...(target === "boss" ? { targetRole: "boss" as const } : host.team.members[target]?.role ? { targetRole: host.team.members[target]!.role } : {}),
				...(target !== "boss" ? { targetGeneration } : {}),
				department: host.team.members[target]?.department ?? finalRec.assignerDepartment ?? "",
				...(finalRec.assignerDepartment ? { assignerDepartment: finalRec.assignerDepartment } : {}),
				...(finalRec.title ? { title: finalRec.title } : {}),
				...(finalRec.parentTaskId ? { parentTaskId: finalRec.parentTaskId } : {}),
				...(finalRec.rootTaskId ? { rootTaskId: finalRec.rootTaskId } : {}),
				...(finalRec.reviewOf ? { reviewOf: finalRec.reviewOf } : {}),
				...(finalRec.followUpOf ? { followUpOf: finalRec.followUpOf } : {}),
				...(finalRec.findingRef ? { findingRef: finalRec.findingRef } : {}),
				...(finalRec.independent ? { independent: true } : {}),
				...(finalRec.readOnly === true || finalRec.run?.readOnly === true ? { readOnly: true } : {}),
				...(() => {
					const mergedDismissed = mergeDismissedFindings(finalRec.dismissedFindings, normalizedDismissed);
					return mergedDismissed?.length ? { dismissedFindings: mergedDismissed } : {};
				})(),
				...(finalRec.dependsOn?.length ? { dependsOn: finalRec.dependsOn } : {}),
				...(finalRec.mergedAt !== undefined
					? { mergedAt: finalRec.mergedAt }
					: mergeReceiptNote
						? { mergedAt: finishedAt }
						: {}),
				...(finalRec.droppedUnmergedAt !== undefined ? { droppedUnmergedAt: finalRec.droppedUnmergedAt } : {}),
				text: finalRec.text ?? pendingJob?.text ?? "",
				outcome,
				createdAt,
				...(finalRec.dependenciesSatisfiedAt !== undefined
					? { dependenciesSatisfiedAt: finalRec.dependenciesSatisfiedAt }
					: {}),
				...(finalRec.startedAt !== undefined ? { startedAt: finalRec.startedAt } : {}),
				...(finalRec.deliveredAt !== undefined ? { deliveredAt: finalRec.deliveredAt } : {}),
				...(finalRec.reviewStartedAt !== undefined ? { reviewStartedAt: finalRec.reviewStartedAt } : {}),
				...(finalRec.reviewFinishedAt !== undefined ? { reviewFinishedAt: finalRec.reviewFinishedAt } : {}),
				...(outcome === "done" ? { acceptedAt: finishedAt } : {}),
				finishedAt,
				durationMs: Math.max(0, finishedAt - createdAt),
				closedBy: actor,
				closedByLabel: actorLabel,
				...(worktreeBranch ? { worktreeBranch } : {}),
				...(settledReportPath ? { reportPath: settledReportPath } : {}),
				...(finalRec.deliverableVersion !== undefined ? { deliverableVersion: finalRec.deliverableVersion } : {}),
				...(finalRec.deliverablePath ? { deliverablePath: finalRec.deliverablePath } : {}),
				...(finalRec.deliverableVerdict ? { deliverableVerdict: finalRec.deliverableVerdict } : {}),
				reworkCount,
				...(verificationStats.totalVerifyRuns > 0 ? verificationStats : {}),
				...(completedTouchedFiles ? { touchedFiles: completedTouchedFiles } : {}),
				...(finalRec.plan ? { plan: finalRec.plan } : {}),
				...(planAutoClosedSteps > 0 ? { planAutoClosedSteps } : {}),
				...(summaryText ? { summary: summaryText } : {}),
			};
			const historyMergedAt = historyRecord.mergedAt;
			if (historyMergedAt !== undefined) {
				try {
					writePendingWorktreeMergeMarker(host.paths, cleanId, {
						mergedAt: historyMergedAt,
						...(landedMergeMarker?.cleanupIncomplete === true || finalRec.mergeCleanupIncomplete === true
							? { cleanupIncomplete: true }
							: {}),
						historyRecord,
					});
				} catch {
					// If the marker snapshot cannot be written, the append below still reports its own failure.
				}
			}
			let historyPersisted = false;
			try {
				historyPersisted = appendTaskHistory(host.paths, historyRecord, {
					onUnpersisted: (message) => host.onWarning(message),
				});
			} catch (error) {
				host.onWarning(`closeout history of task ${cleanId} failed: ${(error as Error).message}`);
				historyPersisted = false;
			}
			if (historyPersisted) {
				try {
					clearPendingWorktreeMergeMarker(host.paths, cleanId);
				} catch {
					// Marker cleanup is best-effort after the archived history row is safely persisted.
				}
			} else if (historyMergedAt !== undefined) {
				historyPersistWarning = `\n[history not persisted] Task ${cleanId} was removed from the task ledger but its task-history row could not be written (history lock busy or unwritable); the landed-merge pending marker was kept. Retry finish_wf({ wfId: "${cleanId}", outcome: "done" }) once task-history storage is writable to archive mergedAt and release downstream merged dependencies.`;
				host.onWarning(historyPersistWarning.trim());
			}
			if (outcome === "done" && target !== "boss") {
				try {
					const targetRole = host.team.members[target]?.role;
					const phaseFallbackDur =
						finalRec.deliveredAt !== undefined && finalRec.startedAt !== undefined && finalRec.deliveredAt > finalRec.startedAt
							? finalRec.deliveredAt - finalRec.startedAt
							: Math.max(0, finishedAt - (finalRec.startedAt ?? createdAt));
					const profMetrics = hooks.summarizeTaskProfileMetrics(cleanId, target, phaseFallbackDur);
					const isReview = Boolean(finalRec.reviewOf) || targetRole === "reviewer";
					recordMemberTaskCompletion(profileStorageOf(host.paths), {
						taskId: cleanId,
						target,
						generation: targetGeneration,
						...(targetRole ? { role: targetRole } : {}),
						title: finalRec.title,
						text: finalRec.text ?? pendingJob?.text ?? "",
						finishedAt,
						reworkCount,
						touchedFiles: completedTouchedFiles,
						fallbackPaths: profileFallbackPaths.length > 0 ? profileFallbackPaths : undefined,
						...(summaryText ?? finalReply ? { fallbackText: summaryText ?? finalReply } : {}),
						...(profMetrics.durationMs !== undefined ? { durationMs: profMetrics.durationMs } : {}),
						...(profMetrics.tokens !== undefined ? { tokens: profMetrics.tokens } : {}),
						...(finalRec.firstCheckPassed !== undefined ? { firstCheckPassed: finalRec.firstCheckPassed } : {}),
						...(isReview
							? {
									isReview: true,
									reviewVerdict: resolveReviewVerdict(summaryText ?? finalReply, finalRec.deliverableVerdict),
								}
							: {}),
					});
					// Manager department leadership attribution: subordinate task resolved internally by a sitting manager.
					if (actor !== "boss" && actor !== target) {
						const settlingMgr = host.team.members[actor];
						if (settlingMgr && settlingMgr.role === "manager") {
							recordManagerDepartmentOutcome(profileStorageOf(host.paths), {
								manager: settlingMgr.name,
								generation: settlingMgr.generation ?? 1,
								kind: "resolved",
								taskId: cleanId,
								...(profMetrics.durationMs !== undefined ? { durationMs: profMetrics.durationMs } : {}),
								at: finishedAt,
							});
						}
					}
					// Explorer finding adoption attribution: follow-up fix task linked to an explorer task settled `done`.
					if (finalRec.followUpOf) {
						const srcLive = host.assignedTasks.get(finalRec.followUpOf);
						const srcHist = srcLive
							? undefined
							: lookupTaskHistoryById(host.paths, finalRec.followUpOf, true);
						const srcTarget = srcLive?.target ?? srcHist?.target;
						const srcRole =
							(srcTarget ? host.team.members[srcTarget]?.role : undefined) ?? srcHist?.targetRole;
						if (srcTarget && srcRole === "explorer") {
							recordExplorerFindingAdopted(profileStorageOf(host.paths), {
								explorer: srcTarget,
								generation:
									srcLive?.generation ??
									srcHist?.targetGeneration ??
									host.team.members[srcTarget]?.generation ??
									1,
								followUpTaskId: cleanId,
								at: finishedAt,
							});
						}
					}
				} catch {
					// Best-effort profile update must not block closeout.
				}
			} else if (outcome === "cancelled" && target !== "boss" && finalRec.state === "pending_review") {
				const rv = finalRec.reviewVerdict;
				if (
					rv &&
					(rv.status === "changes_required" || rv.status === "gaps_found") &&
					(!rv.forVersion || !finalRec.deliverableVersion || rv.forVersion === finalRec.deliverableVersion)
				) {
					try {
						recordReviewerFindingAdopted(profileStorageOf(host.paths), {
							reviewer: rv.reviewer,
							generation: rv.reviewerGeneration ?? host.team.members[rv.reviewer]?.generation ?? 1,
							reviewTaskId: rv.reviewTaskId,
						});
					} catch {
						// Best-effort profile update.
					}
				}
			}
		} catch {
			// A failed task-history persist does not block finish.
		}
	}

	// Worktree-settled tasks must not advertise a pending-merge marker in FACTS: a merge already landed
	// (`merge: true` in this call or an earlier `mergedAt`) writes the fact without its branch marker, while a
	// worktree dropped unmerged keeps its fact removed instead of resurrecting it at closeout.
	const factWorktreeMerged = finalRec.mergedAt !== undefined || mergeApplied;
	const factWorktreeDropped = !factWorktreeMerged && finalRec.droppedUnmergedAt !== undefined;
	if (!host.closing && factWorktreeMerged) {
		try {
			markFactMerged(host.paths, cleanId);
		} catch {
			// A failed shared-fact cleanup does not block closeout.
		}
	}
	if (!host.closing && outcome === "done" && finalReply.trim()) {
		try {
			if (factWorktreeDropped) {
				removeFact(host.paths, cleanId);
			} else {
				const factReportTarget =
					finalRec.reportedDone === true &&
					finalRec.deliverablePath &&
					finalRec.reportPath === finalRec.deliverablePath &&
					existsSync(finalRec.deliverablePath)
						? finalRec.deliverablePath
						: fallbackCloseReportPath;
				const relFactReport =
					relative(host.paths.projectRoot, factReportTarget) || basename(factReportTarget);
				recordFact(
					host.paths,
					buildSharedFact({
						taskId: cleanId,
						member: target,
						codename,
						taskText: finalRec.text ?? pendingJob?.text ?? "",
						reply: finalReply,
						reportFileName: relFactReport,
						worktreeBranch: factWorktreeMerged ? undefined : finalRec.worktreeBranch,
					}),
				);
			}
		} catch {
			// A failed shared-fact write does not block finish.
		}
	}

	const cascadedTaskIds: string[] = [];
	const cascadeFailures: string[] = [];
	if (shouldCascadeCancel) {
		host.reload();
		const postCollected = collectOpenDescendants(host.assignedTasks, target);
		const unionIds = new Set<string>(preCancelDescendantIds);
		if (postCollected.ok) {
			for (const d of postCollected.descendants) unionIds.add(d.taskId);
		} else {
			cascadeFailures.push(postCollected.error);
		}
		unionIds.delete(cleanId);
		if (unionIds.size > 0) {
			const orderedDesc = orderBatchFinishIds(host, [...unionIds]);
			const childSummary = options.summary
				? `Parent task ${cleanId} cancelled: ${options.summary}`
				: `Parent task ${cleanId} cancelled by ${actorLabel}`;
			for (const descId of orderedDesc) {
				if (!host.assignedTasks.has(descId) && !host.pending.has(descId)) continue;
				const childRes = await finishTaskForHost(host, hooks, actor, descId, {
					outcome: "cancelled",
					summary: childSummary,
					wrapUpWaitMs: options.wrapUpWaitMs,
					actorGeneration: options.actorGeneration,
					cascade: false,
					cascadeFromParent: cleanId,
				});
				if (childRes.ok) {
					cascadedTaskIds.push(descId);
				} else {
					cascadeFailures.push(`${descId}: ${childRes.message}`);
				}
			}
		}
	}
	const cancelledReviewTaskIds: string[] = [];
	const reviewCancelFailures: string[] = [];
	if (outcome === "cancelled") {
		host.reload();
		const reviewIds = new Set<string>(preCancelReviewIds);
		for (const r of openLinkedReviewsForSubject(host.assignedTasks, cleanId)) reviewIds.add(r.taskId);
		reviewIds.delete(cleanId);
		for (const id of cascadedTaskIds) reviewIds.delete(id);
		if (reviewIds.size > 0) {
			const orderedReviews = orderBatchFinishIds(host, [...reviewIds]);
			const reviewSummary = `Reviewed task ${cleanId} was cancelled by ${actorLabel}`;
			for (const reviewId of orderedReviews) {
				if (!host.assignedTasks.has(reviewId) && !host.pending.has(reviewId)) continue;
				const reviewRes = await finishTaskForHost(host, hooks, actor, reviewId, {
					outcome: "cancelled",
					summary: reviewSummary,
					wrapUpWaitMs: options.wrapUpWaitMs,
					actorGeneration: options.actorGeneration,
					cascade: false,
					cascadeFromParent: cleanId,
				});
				if (reviewRes.ok) cancelledReviewTaskIds.push(reviewId);
				else reviewCancelFailures.push(`${reviewId}: ${reviewRes.message}`);
			}
		}
	}
	const cascadedTaskIdsAll = [...cascadedTaskIds, ...cancelledReviewTaskIds];
	const cascadeNoteParts: string[] = [];
	if (cascadedTaskIds.length > 0) {
		cascadeNoteParts.push(`Cascade-cancelled ${cascadedTaskIds.length} descendant task(s): ${cascadedTaskIds.join(", ")}.`);
	}
	if (cancelledReviewTaskIds.length > 0) {
		cascadeNoteParts.push(`Cancelled ${cancelledReviewTaskIds.length} linked review task(s): ${cancelledReviewTaskIds.join(", ")}.`);
	}
	if (cascadeFailures.length > 0) {
		const preview = cascadeFailures.slice(0, 3).join("; ");
		cascadeNoteParts.push(
			`WARNING: ${cascadeFailures.length} descendant task(s) could not be cascade-cancelled (${preview}${cascadeFailures.length > 3 ? "…" : ""}).`,
		);
		host.onWarning(`Cascade cancellation for ${cleanId} left ${cascadeFailures.length} descendant(s) open: ${preview}`);
	}
	if (reviewCancelFailures.length > 0) {
		const preview = reviewCancelFailures.slice(0, 3).join("; ");
		cascadeNoteParts.push(
			`WARNING: ${reviewCancelFailures.length} linked review task(s) could not be cancelled (${preview}${reviewCancelFailures.length > 3 ? "…" : ""}).`,
		);
		host.onWarning(`Cancelling ${cleanId} left ${reviewCancelFailures.length} linked review task(s) open: ${preview}`);
	}
	const cascadeNote = cascadeNoteParts.length > 0 ? `\n${cascadeNoteParts.join(" ")}` : "";

	const summaryNote = options.summary ? `: ${options.summary}` : "";
	const actionLabel = outcome === "cancelled" ? "cancelled" : "settled";
	if (target === "boss") {
		const remainingBoss = hooks.assignedTasksOf("boss");
		const nextBoss = remainingBoss.find((r) => r.state === "active") ?? remainingBoss[0];
		host.planState.task = nextBoss ? resolveTaskGoal(nextBoss) : undefined;
		if (remainingBoss.length === 0) {
			host.planState.finished = true;
		}
		let cleanupNote = "";
		if (remainingBoss.length === 0 && host.assignedTasks.size === 0) {
			try {
				const pruned = host.pruneWorktrees({ pruneOrphanBranches: true });
				const notes: string[] = [];
				if (pruned.ok && (pruned.prunedIds.length > 0 || pruned.prunedBranches.length > 0)) {
					const cleaned: string[] = [];
					if (pruned.prunedIds.length > 0) cleaned.push(`${pruned.prunedIds.length} invalid worktree(s)`);
					if (pruned.prunedBranches.length > 0) cleaned.push(`${pruned.prunedBranches.length} merged temporary branch(es)`);
					notes.push(`Auto-cleaned ${cleaned.join(", ")}`);
				}
				const orphanBranches = pruned.keptOrphanBranches ?? [];
				const failedItems = pruned.failed ?? [];
				if (!pruned.ok && failedItems.length > 0) {
					const preview = failedItems.slice(0, 3).join("; ");
					notes.push(
						`Wrap-up cleanup could not be completed for ${failedItems.length} item(s) (nothing was force-deleted): ${preview}${failedItems.length > 3 ? "…" : ""}. Handle them with worktree list/merge/drop/prune`,
					);
					host.onWarning(
						`Automatic wrap-up cleanup could not be completed (${failedItems.length} item(s) left in place): ${preview}`,
					);
				}
				if (pruned.kept.length > 0 || orphanBranches.length > 0) {
					const remain: string[] = [];
					if (pruned.kept.length > 0) {
						const ids = pruned.kept.slice(0, 5).map((item) => item.taskId).join(", ");
						remain.push(`${pruned.kept.length} worktree(s) (${ids}${pruned.kept.length > 5 ? "…" : ""})`);
					}
					if (orphanBranches.length > 0) {
						const squashedCount = orphanBranches.filter((item) => item.squashed).length;
						const sqHint = squashedCount > 0 ? `, of which ${squashedCount} with net changes were squash-merged; pass includeSquashed: true to clean` : "";
						remain.push(`${orphanBranches.length} orphan temporary branch(es)${sqHint}`);
					}
					notes.push(`Still not cleaned: ${remain.join("; ")} (handle them with worktree list/merge/drop/prune)`);
				}
				if (notes.length > 0) cleanupNote = `\n${notes.join("; ")}.`;
			} catch (error) {
				cleanupNote = `\nWrap-up cleanup failed: ${error instanceof Error ? error.message : String(error)} (nothing was force-deleted; run worktree list/prune by hand).`;
				host.onWarning(`Automatic wrap-up cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		host.emitViz({
			kind: "message",
			from: "boss",
			fromLabel: "boss",
			to: "system",
			toLabel: "ordon",
			messageKind: "finish",
			ok: outcome === "done",
			taskId: cleanId,
			summary: `Root task ${actionLabel}${summaryNote}`,
		});
		if (!host.closing) {
			host.onWorkflowTaskSettled(cleanId, outcome);
		}
		host.onChange();
		if (closeReportWarning) host.onWarning(closeReportWarning);
		return {
			ok: true,
			taskId: cleanId,
			target: "boss",
			codename: "boss",
			outcome,
			...(closeReportWarning ? {} : { reportPath }),
			...(cascadedTaskIdsAll.length > 0 ? { cascadedTaskIds: cascadedTaskIdsAll } : {}),
			message: `Root task ${cleanId} ${actionLabel}${closeReportWarning ? "" : ` (report: ${reportPath})`}.${cascadeNote}${cleanupNote}`,
		};
	}

	host.worktrees.cleanupScratchWorktrees((entry) => entry.ownerTaskId === cleanId);
	clearTaskVerification(host.paths, cleanId);

	const remainingForTarget = hooks.assignedTasksOf(target);
	if (!isPoolTarget(target)) host.refreshMemberPlanStatus(target);

	host.emitViz({
		kind: "message",
		from: actor,
		fromLabel: actorLabel,
		to: target,
		toLabel: isPoolTarget(target) ? `⊞ ${target.slice(5)}` : codename,
		messageKind: "finish",
		ok: outcome === "done",
		taskId: cleanId,
		summary: `${actionLabel} (moved out of the task directory)${summaryNote}`,
	});

	const tempRelease =
		outcome === "done"
			? await host.releaseTemporaryAfterTask(target, { actor, triggeredByTaskId: cleanId })
			: { released: false };

	if (!tempRelease.released) {
		if (!isPoolTarget(target)) await host.syncMemberContext(target, outcome === "cancelled");
		host.broadcastMemberContexts(false);

		const memberTracker = memberTrackerOf(host, target);
		const memberStatus = memberTracker?.state ?? "idle";
		const runningFinishedTask = memberTracker?.taskId === cleanId;
		const hasActiveRemaining = remainingForTarget.some((r) => r.state === "active");
		const hasQueuedOnlyOnFinishedTurn = runningFinishedTask && !hasActiveRemaining && remainingForTarget.length > 0;
		const notice = `[ordon] Task ${cleanId} was ${actionLabel} by ${actorLabel}${summaryNote}. ${remainingForTarget.length === 0 ? "No tasks remain; you may stay idle." : `${remainingForTarget.length} task(s) of yours are still in flight (see the latest [TASKS] status block).`}`;
		if (host.team.members[target] && !host.stoppingMembers.has(target)) {
			const shouldWake =
				outcome === "cancelled" &&
				!abortedFinishedTurn &&
				!hasQueuedOnlyOnFinishedTurn &&
				(memberStatus === "running" || (memberStatus === "waiting" && !runningFinishedTask && hasActiveRemaining));
			if (shouldWake) {
				void host.pool.insert(target, notice).catch(() => {});
			} else {
				void host.pool.say(target, notice).catch(() => {});
			}
		}
	}

	let worktreeHint = "";
	const remainingWt = wt ? host.worktreeOf(cleanId) : undefined;
	if (remainingWt) {
		const validity = inspectWorktreeValidity(remainingWt);
		const cleanupIncomplete = mergeCleanupIncomplete || (finalRec.mergeCleanupIncomplete === true && finalRec.mergedAt !== undefined);
		if (cleanupIncomplete) {
			worktreeHint = `\n[worktree] The merge already landed, but cleanup of the leftover worktree record ${remainingWt.path} (branch ${remainingWt.branch || "none"}) was incomplete; clean it up later with worktree({ action: "drop", taskId: "${cleanId}", force: true }) (or worktree({ action: "prune" }) when its branch has no unmerged commits).`;
		} else if (outcome === "cancelled") {
			worktreeHint = validity.valid
				? actor === "boss"
					? `\n[worktree] The task was cancelled but its isolated directory ${remainingWt.path} (branch ${remainingWt.branch || "none"}) still holds work (${validity.reason}); if you are sure nothing needs keeping, call worktree({ action: "drop", taskId: "${cleanId}", force: true }) to force a cleanup.`
					: `\n[worktree] The task was cancelled but its isolated directory ${remainingWt.path} (branch ${remainingWt.branch || "none"}) still holds work (${validity.reason}); if you are sure nothing needs keeping, report to boss for a forced drop.`
				: `\n[worktree] The isolated directory ${remainingWt.path} (branch ${remainingWt.branch || "none"}) is invalid (${validity.reason}); call worktree({ action: "drop", taskId: "${cleanId}" }) or worktree({ action: "prune" }) to clean it up.`;
		} else if (!validity.valid) {
			worktreeHint = `\n[worktree] The isolated directory ${remainingWt.path} (branch ${remainingWt.branch || "none"}) is invalid (${validity.reason}); call worktree({ action: "drop", taskId: "${cleanId}" }) or worktree({ action: "prune" }) to clean it up.`;
		} else if (actor === "boss") {
			worktreeHint = `\n[worktree] The isolated directory ${remainingWt.path} (branch ${remainingWt.branch || "none"}) has unmerged content (${validity.reason}); handle it with worktree({ action: "show" | "merge" | "drop", taskId: "${cleanId}" }) (pass force: true for a forced drop).`;
		} else {
			worktreeHint = `\n[worktree] The isolated directory ${remainingWt.path} (branch ${remainingWt.branch || "none"}) has unmerged content (${validity.reason}); report to boss for acceptance/merge, or let boss force a drop.`;
		}
	}

	const depReconcile = hooks.reconcileDependentTasks(cleanId);
	const depParts: string[] = [];
	if (depReconcile.activated.length > 0) {
		depParts.push(
			`auto-activated ${depReconcile.activated.map((a) => `${a.taskId}(${a.target})`).join(", ")}`,
		);
	}
	if (depReconcile.blocked.length > 0) {
		depParts.push(
			`blocked ${depReconcile.blocked.map((b) => `${b.taskId}`).join(", ")}`,
		);
	}
	const depNote = depParts.length > 0 ? `\n[dependencies] ${depParts.join("; ")}.` : "";
	if (!host.closing) {
		host.onWorkflowTaskSettled(cleanId, outcome);
		const settledPool = record?.pool ?? host.team.members[target]?.pool;
		if (settledPool) {
			host.drainPoolQueue(settledPool);
			await host.onPoolTaskSettled(settledPool);
		}
	}

	host.onChange();
	if (closeReportWarning) host.onWarning(closeReportWarning);
	const mergeNote = mergeReceiptNote ? `\n[merge] ${mergeReceiptNote}` : "";
	const tempNote = tempRelease.note ? `\n${tempRelease.note}` : "";
	return {
		ok: true,
		taskId: cleanId,
		target,
		codename,
		outcome,
		...(closeReportWarning ? {} : { reportPath }),
		...(cascadedTaskIdsAll.length > 0 ? { cascadedTaskIds: cascadedTaskIdsAll } : {}),
		message: `Task ${cleanId} of ${codename} ${actionLabel}${
			closeReportWarning ? "" : ` (removed from their [TASKS] status block; report: ${reportPath})`
		}.${mergeNote}${cascadeNote}${depNote}${worktreeHint}${tempNote}${historyPersistWarning}`,
	};
}
