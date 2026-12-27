/**
 * Leaf helper for idempotent terminal propagation & cleanup of orphaned/superseded workflow step
 * rows in `tasks.json`.
 *
 * Strictly acyclic (never imports `graph/effects.ts` or `graph/reconcile.ts`) so `archiveWorkflow`,
 * `finish_wf`, startup recovery, and `state-reconcile.ts` can all share one single source of truth.
 */

import { existsSync } from "node:fs";
import { basename } from "node:path";
import { reportFile } from "../../project/paths.js";
import { isTerminalNodeState, type GraphWorkflowHistoryRecord, type GraphWorkflowRecord } from "../graph-model.js";
import { ownNode, readWorkflowHistoryMap, readWorkflowLedger } from "../graph-store.js";
import { appendTaskMetric } from "../metrics.js";
import { summarizeReceipt } from "../report.js";
import type { AssignedTaskRecord, RuntimeHost } from "../runtime-types.js";
import { appendTaskHistory, readTaskHistoryMap } from "../task-history.js";
import { settlePlanOnDone } from "../task-plan.js";
import { readTaskLedger } from "../task-store.js";

export type OrphanTaskReason = "archived_workflow" | "superseded_step" | "missing_workflow_delivered";

export interface OrphanTaskClassification {
	reason: OrphanTaskReason;
	outcome: "done" | "cancelled";
	detail: string;
	detailZh: string;
}

export interface CloseOrphanedWorkflowTasksResult {
	closed: Array<{
		taskId: string;
		workflowId: string;
		target: string;
		outcome: "done" | "cancelled";
		reason: OrphanTaskReason;
	}>;
}

export function classifyOrphanWorkflowStepTask(
	host: RuntimeHost,
	rec: AssignedTaskRecord,
	liveWorkflows: Readonly<Record<string, GraphWorkflowRecord>>,
	wfHistory: ReadonlyMap<string, GraphWorkflowHistoryRecord>,
	options: { allowReportedInFlight?: boolean } = {},
): OrphanTaskClassification | { manualMissing: true } | undefined {
	const wfId = rec.workflowId?.trim();
	if (!wfId) return undefined;
	const isPending = host.pending.has(rec.taskId);
	const canCloseDespitePending = options.allowReportedInFlight === true && rec.reportedDone === true;

	const liveWf = Object.hasOwn(liveWorkflows, wfId) ? liveWorkflows[wfId] : undefined;
	if (liveWf) {
		if (liveWf.status === "completed" || liveWf.status === "cancelled") {
			if (isPending && !canCloseDespitePending) return undefined;
			const outcome: "done" | "cancelled" =
				liveWf.status === "cancelled" && !rec.reportedDone ? "cancelled" : "done";
			return {
				reason: "superseded_step",
				outcome,
				detail: `workflow ${wfId} is already ${liveWf.status} while step task ${rec.taskId} remained ${rec.state}`,
				detailZh: `工作流 ${wfId} 已处于终态 ${liveWf.status}，但步骤任务 ${rec.taskId} 仍滞留在 ${rec.state}`,
			};
		}
		// An in-flight detached snapshot-draining task is still actively owned by `liveWf.drainingTasks` until it settles.
		if (
			liveWf.status === "running" &&
			!rec.reportedDone &&
			rec.state !== "pending_review" &&
			liveWf.drainingTasks?.some((d) => d.taskId === rec.taskId)
		) {
			return undefined;
		}
		const node = rec.workflowNodeId ? ownNode(liveWf, rec.workflowNodeId) : undefined;
		if (!node) {
			// While the step task is still actively executing in this process's `host.pending`,
			// leave ledger cleanup to turn-end wrap-up or workflow cancellation so concurrent
			// cascade-cancel never sees a vanished row for an in-flight `pending` entry.
			if (isPending) return undefined;
			const outcome: "done" | "cancelled" = rec.reportedDone ? "done" : "cancelled";
			return {
				reason: "superseded_step",
				outcome,
				detail: `step task ${rec.taskId} (${rec.state}) belongs to removed/previous-round node "${rec.workflowNodeId ?? "?"}" of ${wfId}`,
				detailZh: `步骤任务 ${rec.taskId}（${rec.state}）所属的 ${wfId} 节点「${rec.workflowNodeId ?? "?"}」已被移除或进入新轮次`,
			};
		}
		const inHistory = Boolean(node.historyTaskIds?.includes(rec.taskId));
		const movedToAnotherTask = node.taskId !== undefined && node.taskId !== rec.taskId;
		const nodeTerminal = isTerminalNodeState(node.state);
		if (inHistory || movedToAnotherTask || nodeTerminal) {
			if (isPending) return undefined;
			const outcome: "done" | "cancelled" =
				rec.reportedDone || node.state === "done" || node.state === "passed" || node.state === "failed"
					? "done"
					: "cancelled";
			return {
				reason: "superseded_step",
				outcome,
				detail: `step task ${rec.taskId} (${rec.state}) was superseded on ${wfId}/${node.id} (node=${node.state}${movedToAnotherTask ? `, active=${node.taskId}` : ""})`,
				detailZh: `步骤任务 ${rec.taskId}（${rec.state}）已被 ${wfId}/${node.id} 推进覆盖（节点状态 ${node.state}${movedToAnotherTask ? `，当前任务 ${node.taskId}` : ""}）`,
			};
		}
		return undefined;
	}

	const archivedWf = wfHistory.get(wfId);
	if (archivedWf) {
		if (isPending && !canCloseDespitePending) return undefined;
		const outcome: "done" | "cancelled" =
			archivedWf.status === "cancelled" && !rec.reportedDone ? "cancelled" : "done";
		return {
			reason: "archived_workflow",
			outcome,
			detail: `workflow ${wfId} is already ${archivedWf.status} (archived) while step task ${rec.taskId} remained ${rec.state}`,
			detailZh: `所属工作流 ${wfId} 已 ${archivedWf.status} 归档，但子任务 ${rec.taskId} 仍滞留在 ${rec.state}`,
		};
	}

	if (isPending) return undefined;
	if (rec.reportedDone === true) {
		return {
			reason: "missing_workflow_delivered",
			outcome: "done",
			detail: `step task ${rec.taskId} (${rec.state}, delivered) references missing workflow ${wfId}`,
			detailZh: `已交付步骤任务 ${rec.taskId}（${rec.state}）引用的工作流 ${wfId} 已不存在`,
		};
	}
	return { manualMissing: true };
}

export function recordReconciledTaskHistory(
	host: RuntimeHost,
	closed: AssignedTaskRecord,
	outcome: "done" | "cancelled",
	existingTaskHistory: ReadonlyMap<string, unknown>,
	reasonNote: string,
): void {
	if (existingTaskHistory.has(closed.taskId)) return;
	const target = closed.target;
	const member = host.team.members[target];
	const finishedAt = Date.now();
	const closedGen = closed.generation ?? member?.generation ?? 1;
	const closedReworkCount = closed.reworkCount ?? 0;
	const fallbackReport = reportFile(host.paths, closed.taskId, target, closedGen, member?.sessionFile);
	const closedHasDeliverable = Boolean(
		closed.deliverablePath &&
			closed.reportPath === closed.deliverablePath &&
			existsSync(closed.deliverablePath),
	);
	const closedReportPath = closedHasDeliverable
		? closed.deliverablePath!
		: closed.reportPath && existsSync(closed.reportPath)
			? closed.reportPath
			: fallbackReport;
	const closedTouched = closed.deliverableTouchedFiles?.length ? closed.deliverableTouchedFiles : undefined;
	const closedStartedAt = closed.startedAt ?? closed.run?.started?.at;
	const settledPlan = outcome === "done" ? settlePlanOnDone(closed.plan, finishedAt).plan : closed.plan;
	try {
		appendTaskHistory(host.paths, {
			version: 1,
			taskId: closed.taskId,
			assigner: closed.assigner,
			assignerLabel: closed.assignerLabel,
			target,
			targetLabel: host.codenameOf(target),
			...(member?.role ? { targetRole: member.role } : {}),
			targetGeneration: closedGen,
			department: member?.department ?? closed.assignerDepartment ?? "",
			...(closed.assignerDepartment ? { assignerDepartment: closed.assignerDepartment } : {}),
			...(closed.title ? { title: closed.title } : {}),
			...(closed.parentTaskId ? { parentTaskId: closed.parentTaskId } : {}),
			...(closed.rootTaskId ? { rootTaskId: closed.rootTaskId } : {}),
			...(closed.reviewOf ? { reviewOf: closed.reviewOf } : {}),
			...(closed.followUpOf ? { followUpOf: closed.followUpOf } : {}),
			...(closed.findingRef ? { findingRef: closed.findingRef } : {}),
			...(closed.independent ? { independent: true } : {}),
			...(closed.readOnly === true || closed.run?.readOnly === true ? { readOnly: true } : {}),
			...(closed.dependsOn?.length ? { dependsOn: closed.dependsOn } : {}),
			text: closed.text,
			outcome,
			createdAt: closed.createdAt,
			...(closed.dependenciesSatisfiedAt !== undefined
				? { dependenciesSatisfiedAt: closed.dependenciesSatisfiedAt }
				: {}),
			...(closedStartedAt !== undefined ? { startedAt: closedStartedAt } : {}),
			...(closed.deliveredAt !== undefined ? { deliveredAt: closed.deliveredAt } : {}),
			...(closed.reviewStartedAt !== undefined ? { reviewStartedAt: closed.reviewStartedAt } : {}),
			...(closed.reviewFinishedAt !== undefined ? { reviewFinishedAt: closed.reviewFinishedAt } : {}),
			acceptedAt: finishedAt,
			finishedAt,
			durationMs: Math.max(0, finishedAt - closed.createdAt),
			closedBy: "system",
			closedByLabel: "system (reconcile)",
			reportPath: closedReportPath,
			...(closed.deliverableVersion !== undefined ? { deliverableVersion: closed.deliverableVersion } : {}),
			...(closed.deliverablePath ? { deliverablePath: closed.deliverablePath } : {}),
			...(closed.deliverableVerdict ? { deliverableVerdict: closed.deliverableVerdict } : {}),
			reworkCount: closedReworkCount,
			...(closedTouched ? { touchedFiles: closedTouched } : {}),
			...(settledPlan ? { plan: settledPlan } : {}),
			summary: closed.lastReportText?.trim()
				? summarizeReceipt(closed.lastReportText, undefined, closed.taskId, basename(closedReportPath))
				: reasonNote,
		});
	} catch {
		// Best-effort history append; ledger deletion already converged state.
	}
}

export function flushUnsettledUsageMetric(
	host: RuntimeHost,
	closed: AssignedTaskRecord,
	outcome: "done" | "cancelled",
): void {
	if (host.closing) return;
	const target = closed.target;
	const gen = closed.generation ?? host.team.members[target]?.generation ?? 1;
	if (!host.usageTracker.hasUnsettledBucket(target, gen, closed.taskId)) return;
	try {
		const finishedAt = Date.now();
		const settled = host.usageTracker.consumeIfNonZero(target, gen, closed.taskId, host.usageOf(target), finishedAt);
		if (!settled) return;
		const metricStart = Math.min(settled.meta.startedAt, finishedAt);
		const round = Math.max(1, (closed.reworkCount ?? 0) + 1);
		appendTaskMetric(host.paths, {
			version: 1,
			taskId: closed.taskId,
			member: target,
			codename: host.codenameOf(target),
			role: settled.meta.role,
			department: settled.meta.department,
			status: outcome === "done" ? "done" : "cancelled",
			startedAt: metricStart,
			finishedAt,
			durationMs: settled.durationMs ?? Math.max(0, finishedAt - metricStart),
			usage: settled.usage,
			cost: settled.cost,
			worktree: settled.meta.worktree,
			retries: 0,
			round,
			...(round >= 2 ? { rework: true } : {}),
			...(settled.meta.model ? { model: settled.meta.model } : {}),
			...(closed.title ? { title: closed.title } : {}),
			...(closed.parentTaskId ? { parentTaskId: closed.parentTaskId } : {}),
			...(closed.rootTaskId ? { rootTaskId: closed.rootTaskId } : {}),
		});
	} catch {
		// Best-effort metrics flush.
	}
}

/**
 * Idempotently close & archive orphaned or superseded workflow step tasks sitting in `tasks.json`.
 *
 * - Pre-reads workflow ledger, workflow history, and task history strictly OUTSIDE `withStateLock`.
 * - Re-validates each candidate inside `mutateAssignedTasks` so a concurrent re-dispatch is never touched.
 * - Deduplicates `task-history.jsonl` appends by `taskId` so repeated calls are 100% idempotent.
 */
export function closeOrphanedWorkflowStepTasksForHost(
	host: RuntimeHost,
	options: {
		workflowIds?: ReadonlySet<string>;
		taskIds?: ReadonlySet<string>;
		allowReportedInFlight?: boolean;
	} = {},
): CloseOrphanedWorkflowTasksResult {
	if (host.closing) return { closed: [] };
	host.reloadAssignedTasks();
	let liveTasks: Map<string, AssignedTaskRecord>;
	try {
		liveTasks = readTaskLedger(host.paths);
	} catch {
		return { closed: [] };
	}
	if (liveTasks.size === 0) return { closed: [] };

	let wfLedger: ReturnType<typeof readWorkflowLedger>;
	try {
		wfLedger = readWorkflowLedger(host.paths, { strict: true });
	} catch {
		return { closed: [] };
	}
	const wfHistory = readWorkflowHistoryMap(host.paths);
	const candidates = new Map<string, OrphanTaskClassification>();
	for (const rec of liveTasks.values()) {
		if (!rec.workflowId) continue;
		if (options.workflowIds && !options.workflowIds.has(rec.workflowId)) continue;
		if (options.taskIds && !options.taskIds.has(rec.taskId)) continue;
		const cls = classifyOrphanWorkflowStepTask(host, rec, wfLedger.workflows, wfHistory, {
			allowReportedInFlight: options.allowReportedInFlight,
		});
		if (!cls || "manualMissing" in cls) continue;
		candidates.set(rec.taskId, cls);
	}
	if (candidates.size === 0) return { closed: [] };

	let existingTaskHistory: ReadonlyMap<string, unknown>;
	try {
		existingTaskHistory = readTaskHistoryMap(host.paths, true);
	} catch {
		existingTaskHistory = new Map();
	}

	const removed: Array<{ rec: AssignedTaskRecord; cls: OrphanTaskClassification }> = [];
	try {
		host.mutateAssignedTasks((tasks, markDirty) => {
			for (const [taskId, cls] of candidates) {
				const rec = tasks.get(taskId);
				if (!rec || !rec.workflowId) continue;
				if (host.pending.has(taskId) && !(options.allowReportedInFlight === true && rec.reportedDone === true)) {
					continue;
				}
				const snap = { ...rec };
				tasks.delete(taskId);
				removed.push({ rec: snap, cls });
				markDirty();
			}
		});
	} catch {
		return { closed: [] };
	}
	if (removed.length === 0) return { closed: [] };

	const touchedMembers = new Set<string>();
	const closed: CloseOrphanedWorkflowTasksResult["closed"] = [];
	for (const { rec, cls } of removed) {
		flushUnsettledUsageMetric(host, rec, cls.outcome);
		recordReconciledTaskHistory(host, rec, cls.outcome, existingTaskHistory, `Reconciled: ${cls.detail}`);
		touchedMembers.add(rec.target);
		closed.push({
			taskId: rec.taskId,
			workflowId: rec.workflowId!,
			target: rec.target,
			outcome: cls.outcome,
			reason: cls.reason,
		});
	}
	for (const member of touchedMembers) {
		void host.syncMemberContext(member, false).catch(() => {});
	}
	return { closed };
}
