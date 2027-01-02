/**
 * Startup & crash-recovery reconciliation and cascade-cancellation helpers for the
 * unified v3 workflow engine (`src/workflow/graph/*`).
 *
 * Handles:
 * - terminal-but-unarchived workflow ledger rows (`reconcileTerminalWorkflowForHost`),
 * - ghost `agent` nodes whose step task vanished (`reconcileGhostAgentNodesForHost`),
 * - missed external-edge wakeups (`reconcileRunningWorkflowEdgesForHost`),
 * - relaunching `{ run }` gates and settling quiescent rows (`resumeRunningWorkflowGatesForHost`),
 * - bottom-up descendant workflow discovery for cascade cancellation (`collectDescendantOpenWorkflowIds`).
 */

import { appendCrashLog } from "../../project/crash-log.js";
import { isWorkflowQuiescent, type GraphWorkflowRecord } from "../graph-model.js";
import { mutateWorkflowLedger, ownNode, ownWorkflow, readWorkflowLedgerDegraded, readWorkflowLedgerStrict } from "../graph-store.js";
import type { AssignedTaskRecord, RuntimeHost } from "../runtime-types.js";
import { readPendingWorktreeMergeMarker, readTaskHistoryMap, type TaskHistoryRecord } from "../task-history.js";
import { checkpointSharedWorktreeForStep } from "../worktree-coordinator.js";
import {
	buildTaskHistoryMap,
	buildWfHistoryMap,
	createTransitionCtx,
	hasPendingExternal,
} from "./context.js";
import {
	archiveWorkflow,
	executeEffects,
	finishArchivedWorkflowCloseout,
	launchRun,
	onWorkflowTaskSettledForHost,
} from "./effects.js";
import { closeOrphanedWorkflowStepTasksForHost } from "./orphan-tasks.js";
import { advanceInLock, newEffects } from "./transitions.js";
import type { WorkflowEngineHooks } from "./types.js";

/**
 * Best-effort reconstruction of the terminal reason for a ledger row that reached a terminal status but never got
 * archived (crash or failed append between the terminal write and the archive). The cancelled node blockReasons are
 * the durable evidence left in the ledger; anything else simply omits the reason instead of inventing one.
 */
export function terminalArchiveReasonOf(wf: GraphWorkflowRecord): string | undefined {
	if (wf.status !== "cancelled") return undefined;
	const cancelledNodes = Object.values(wf.nodes).filter((n) => n.state === "cancelled");
	const distinct = [...new Set(cancelledNodes.map((n) => n.blockReason?.trim() ?? "").filter(Boolean))];
	if (distinct.length === 1) return distinct[0];
	if (distinct.length === 0) return undefined;
	return cancelledNodes
		.map((n) => `node "${n.id}": ${n.blockReason?.trim() || "task was cancelled"}`)
		.join("; ");
}

/**
 * Why a terminal ledger row must not be archived yet (undefined = safe to archive now). A crash in the middle of a
 * cancel can leave the row cancelled while its step tasks are still active or its worktree is still on disk; archiving
 * would orphan the task and release the worktree ownership guard without cleanup, so such a row is demoted back to
 * `awaiting_settlement` and the operator retries `finish_wf({ outcome: "cancelled" })`.
 */
export function terminalArchiveBlockedBy(host: RuntimeHost, wf: GraphWorkflowRecord): string | undefined {
	if (wf.status !== "cancelled") return undefined;
	if (wf.worktreeId && host.worktreeOf(wf.worktreeId)) return `its worktree ${wf.worktreeId} is still present`;
	for (const node of Object.values(wf.nodes)) {
		for (const taskId of [node.taskId, ...(node.historyTaskIds ?? [])]) {
			if (!taskId) continue;
			if (host.assignedTasks.has(taskId) || host.pending.has(taskId)) return `step task ${taskId} is still active`;
		}
	}
	return undefined;
}

/**
 * Startup/resume reconciliation for terminal-workflow archival. A `completed`/`cancelled` ledger row that is still live
 * means the process stopped (or the history append failed) between writing the terminal status and archiving it:
 * finish the archive idempotently now (no duplicate history line, no lost row on failure), or demote a cancelled row
 * whose tasks/worktree still need the explicit cancel pass. Returns true when the row was archived.
 */
export function reconcileTerminalWorkflowForHost(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	wf: GraphWorkflowRecord,
): boolean {
	try {
		const status = wf.status;
		if (status !== "completed" && status !== "cancelled") return false;
		const blockedBy = terminalArchiveBlockedBy(host, wf);
		if (blockedBy) {
			mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
				const live = ownWorkflow(ledger, wf.id);
				if (!live || (live.status !== "completed" && live.status !== "cancelled")) return;
				live.status = "awaiting_settlement";
				live.updatedAt = Date.now();
				markDirty();
			});
			host.onWarning(
				`workflow ${wf.id} was left ${status} but ${blockedBy}; reset it to awaiting_settlement so finish_wf({ wfId: "${wf.id}", outcome: "cancelled" }) can be retried`,
			);
			return false;
		}
		let recoveredMergedAt: number | undefined;
		if (status === "completed") {
			const pendingMarker =
				readPendingWorktreeMergeMarker(host.paths, wf.id) ??
				(wf.worktreeId ? readPendingWorktreeMergeMarker(host.paths, wf.worktreeId) : undefined);
			recoveredMergedAt = pendingMarker?.mergedAt;
		}
		const archived = archiveWorkflow(host, wf, status, {
			reason: terminalArchiveReasonOf(wf),
			finishedAt: wf.updatedAt,
			...(recoveredMergedAt !== undefined ? { mergedAt: recoveredMergedAt } : {}),
		});
		if (!archived.ok) {
			host.onWarning(`workflow ${wf.id} is ${status} but its archive could not be completed: ${archived.message}; it stays in the ledger for a later retry`);
			return false;
		}
		void finishArchivedWorkflowCloseout(host, hooks, wf, "boss").catch((error) => {
			appendCrashLog({
				source: "workflow-reconcile",
				cwd: host.cwd,
				summary: `workflow archive reconciliation close-out failed for ${wf.id}: ${(error as Error).message}`,
				error,
			});
		});
		return true;
	} catch (error) {
		// Startup calls this through resumeRunningWorkflowGatesForHost (runtime.start()); a busy/failed state lock must
		// never abort startup. Keep the ledger row untouched for a later resume to retry.
		host.onWarning(
			`workflow ${wf.id} terminal archive reconciliation was skipped (kept in the ledger for a later retry): ${error instanceof Error ? error.message : String(error)}`,
		);
		return false;
	}
}

/**
 * Startup reconciliation for `agent` nodes still marked `running` whose step task row vanished before the workflow
 * engine was notified (crash or a busy/failed lock between the row auto-close + history append and
 * `onWorkflowTaskFailed` / `onWorkflowTaskDelivered`).
 *
 * Without this the node keeps a ghost `taskId` that no ledger row or pending job owns: `update_wf` has no task to
 * amend and `finish_wf(done)` refuses the still-running workflow. Each missing node is resolved from the task
 * history when its step really closed (`done` completes the node; any other terminal outcome marks it blocked), and
 * otherwise marked blocked with an explicit reason, so the workflow can be reworked or finished. A live ledger row
 * matching the node's workflow/node binding (dispatch pre-allocation crash) is rebound instead of being lost.
 */
export function reconcileGhostAgentNodesForHost(host: RuntimeHost, hooks: WorkflowEngineHooks, wf: GraphWorkflowRecord): void {
	if (wf.drainingTasks?.length) {
		const stillLiveDraining = wf.drainingTasks.filter(
			(d) => host.assignedTasks.has(d.taskId) || host.pending.has(d.taskId),
		);
		if (stillLiveDraining.length !== wf.drainingTasks.length) {
			mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
				const liveWf = ownWorkflow(ledger, wf.id);
				if (!liveWf || !liveWf.drainingTasks?.length) return;
				const filtered = liveWf.drainingTasks.filter(
					(d) => host.assignedTasks.has(d.taskId) || host.pending.has(d.taskId),
				);
				if (filtered.length === liveWf.drainingTasks.length) return;
				if (filtered.length > 0) liveWf.drainingTasks = filtered;
				else delete liveWf.drainingTasks;
				liveWf.updatedAt = Date.now();
				markDirty();
			});
		}
	}
	const runningAgents = Object.values(wf.nodes).filter((node) => node.kind === "agent" && node.state === "running");
	if (runningAgents.length === 0) return;
	let historyMap: ReadonlyMap<string, TaskHistoryRecord> | undefined;
	const historyOf = (taskId: string): TaskHistoryRecord | undefined => {
		if (!historyMap) {
			try {
				historyMap = readTaskHistoryMap(host.paths, true);
			} catch {
				// Unreadable history behaves like missing history: the node is blocked below instead of left running.
				historyMap = new Map();
			}
		}
		return historyMap.get(taskId);
	};
	for (const node of runningAgents) {
		const taskId = node.taskId;
		if (!taskId && node.pausedDispatch) continue;
		if (taskId && (host.assignedTasks.has(taskId) || host.pending.has(taskId))) continue;
		try {
			const liveRow = [...host.assignedTasks.values()].find(
				(rec) =>
					rec.workflowId === wf.id &&
					rec.workflowNodeId === node.id &&
					!node.historyTaskIds?.includes(rec.taskId) &&
					!wf.drainingTasks?.some((d) => d.taskId === rec.taskId),
			);
			if (liveRow) {
				if (taskId !== liveRow.taskId) {
					mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
						const liveWf = ownWorkflow(ledger, wf.id);
						const cur = liveWf ? ownNode(liveWf, node.id) : undefined;
						if (!liveWf || liveWf.status !== "running" || !cur || cur.state !== "running") return false;
						if (cur.taskId === liveRow.taskId) return false;
						cur.taskId = liveRow.taskId;
						cur.updatedAt = Date.now();
						markDirty();
						return true;
					});
				}
				continue;
			}
			const history = taskId ? historyOf(taskId) : undefined;
			if (taskId && history?.outcome === "done") {
				if (!node.readOnly && wf.worktreeId) {
					checkpointSharedWorktreeForStep({
						host,
						worktreeId: wf.worktreeId,
						workflowId: wf.id,
						workflowNodeId: node.id,
						workflowNodeKind: "work",
						taskId,
						senderName: history.target || node.assignedMember || node.target || "member",
						readOnly: false,
					});
				}
				// The step really completed before the notification was lost: replay the delivered settlement (idempotent).
				onWorkflowTaskSettledForHost(host, hooks, taskId, "done");
				continue;
			}
			const reason = history
				? `Startup reconciliation: step task ${taskId} for node "${node.id}" was already closed in task history (${history.outcome}) but the workflow was never notified; marked blocked so the workflow can be reworked or finished.`
				: `Startup reconciliation: step task ${taskId ?? "(unbound)"} for node "${node.id}" is missing from the task ledger and task history (the row was removed or never bound before the workflow notification); marked blocked so the workflow can be reworked or finished.`;
			const wfHistoryMap = buildWfHistoryMap(host);
			const taskHistoryMap = buildTaskHistoryMap(host);
			const now = Date.now();
			const fx = newEffects();
			const blocked = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
				const liveWf = ownWorkflow(ledger, wf.id);
				const cur = liveWf ? ownNode(liveWf, node.id) : undefined;
				if (!liveWf || liveWf.status !== "running" || !cur || cur.state !== "running") return false;
				if (taskId !== undefined && cur.taskId !== undefined && cur.taskId !== taskId) return false;
				cur.state = "blocked";
				cur.blockReason = reason;
				cur.updatedAt = now;
				fx.blocked.push({ nodeId: cur.id, reason });
				const ctx = createTransitionCtx(host, ledger, wfHistoryMap, taskHistoryMap, now);
				advanceInLock(ctx, liveWf, fx);
				markDirty();
				return true;
			});
			if (blocked) {
				void executeEffects(host, hooks, wf.id, fx).catch((error) => {
					appendCrashLog({
						source: "workflow-ghost-reconcile",
						cwd: host.cwd,
						summary: `workflow ghost-node reconciliation error for ${wf.id}: ${(error as Error).message}`,
						error,
					});
				});
			}
		} catch (error) {
			// A busy/failed state lock during startup must never abort OrdonRuntime.start() before pool listeners wire up.
			host.onWarning(
				`workflow ${wf.id} ghost-node reconciliation for "${node.id}" skipped (kept for a later resume): ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
}

/**
 * Re-evaluate external edges of a still-running workflow on startup/resume: if the source task/workflow finished while the
 * `onWorkflowTaskSettled` wake was lost (crash or thrown callback), the edge token stayed `none` forever. `advanceInLock`
 * resolves terminal sources (fired/skipped) and activates waiting joins; `executeEffects` dispatches them and settles quiescence.
 */
export function reconcileRunningWorkflowEdgesForHost(host: RuntimeHost, hooks: WorkflowEngineHooks, wfId: string): void {
	const wfHistoryMap = buildWfHistoryMap(host);
	const taskHistoryMap = buildTaskHistoryMap(host);
	const now = Date.now();
	const fx = newEffects();
	let changed = false;
	try {
		changed = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
			const live = ownWorkflow(ledger, wfId);
			if (!live || live.status !== "running") return false;
			const ctx = createTransitionCtx(host, ledger, wfHistoryMap, taskHistoryMap, now);
			const dirty = advanceInLock(ctx, live, fx);
			if (dirty) markDirty();
			return dirty;
		});
	} catch (error) {
		// A busy/failed state lock must never abort startup; the terminal source stays marked pending-external so a later
		// resume/settle retries instead of reporting the workflow inactive.
		host.onWarning(
			`workflow ${wfId} external-edge reconciliation skipped (kept for a later resume): ${error instanceof Error ? error.message : String(error)}`,
		);
		return;
	}
	if (!changed) return;
	void executeEffects(host, hooks, wfId, fx).catch((error) => {
		appendCrashLog({
			source: "workflow-reconcile-edges",
			cwd: host.cwd,
			summary: `workflow external-edge reconciliation failed for ${wfId}: ${(error as Error).message}`,
			error,
		});
	});
}

/** Relaunch `run` nodes that were executing when the process restarted, reconcile terminal-but-unarchived rows, resolve running agent nodes whose task vanished, re-evaluate external edges, close orphaned/superseded workflow step rows, and settle any workflow left quiescent in `running` after a crash or busy lock between Tx 1 and Tx 2. */
export function resumeRunningWorkflowGatesForHost(host: RuntimeHost, hooks: WorkflowEngineHooks): void {
	if (host.closing || host.stopped || host.isPaused) return;
	host.reloadAssignedTasks();
	const ledgerRead = readWorkflowLedgerDegraded(host.paths);
	if (!ledgerRead.ok) {
		host.onWarning(
			`workflow startup recovery skipped because workflows.json is unreadable: ${ledgerRead.fault.message}`,
		);
		return;
	}
	const ledger = ledgerRead.ledger;
	for (const wf of Object.values(ledger.workflows)) {
		if (wf.status === "completed" || wf.status === "cancelled") {
			reconcileTerminalWorkflowForHost(host, hooks, wf);
			continue;
		}
		if (wf.status !== "running") continue;
		const runFailures: Array<{ nodeId: string; reason: string }> = [];
		const deferredAgents: Array<{ nodeId: string; feedback?: string }> = [];
		for (const node of Object.values(wf.nodes)) {
			if (node.kind === "run" && node.state === "running") {
				try {
					const launched = launchRun(host, hooks, wf.id, node.id);
					if (launched.failure) runFailures.push(launched.failure);
				} catch (error) {
					host.onWarning(
						`workflow ${wf.id} run-node resume for "${node.id}" skipped (kept for a later resume): ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			} else if (node.kind === "agent" && node.state === "running" && !node.taskId && node.pausedDispatch) {
				deferredAgents.push({
					nodeId: node.id,
					...(node.pausedDispatch.feedback ? { feedback: node.pausedDispatch.feedback } : {}),
				});
			}
		}
		if (deferredAgents.length > 0) {
			const deferredFx = newEffects();
			deferredFx.dispatch.push(...deferredAgents);
			host.markWorkflowEffectInFlight?.(wf.id, wf.owner, true);
			void executeEffects(host, hooks, wf.id, deferredFx)
				.catch((error) => {
					host.onWarning(
						`workflow ${wf.id} deferred agent dispatch on resume skipped: ${error instanceof Error ? error.message : String(error)}`,
					);
					appendCrashLog({
						source: "workflow-resume-dispatch",
						cwd: host.cwd,
						summary: `workflow resume deferred dispatch failed for ${wf.id}: ${(error as Error).message}`,
						error,
					});
				})
				.finally(() => {
					host.markWorkflowEffectInFlight?.(wf.id, wf.owner, false);
				});
		}
		reconcileGhostAgentNodesForHost(host, hooks, wf);
		reconcileRunningWorkflowEdgesForHost(host, hooks, wf.id);
		try {
			const liveWf = ownWorkflow(readWorkflowLedgerStrict(host.paths), wf.id);
			if (
				liveWf &&
				liveWf.status === "running" &&
				(runFailures.length > 0 || (isWorkflowQuiescent(liveWf) && !hasPendingExternal(host, liveWf)))
			) {
				const resumeFx = newEffects();
				resumeFx.blocked.push(...runFailures);
				host.markWorkflowEffectInFlight?.(wf.id, liveWf.owner, true);
				void executeEffects(host, hooks, wf.id, resumeFx)
					.catch((error) => {
						host.onWarning(
							`workflow ${wf.id} quiescence settlement on startup skipped: ${error instanceof Error ? error.message : String(error)}`,
						);
						appendCrashLog({
							source: "workflow-resume-quiescence",
							cwd: host.cwd,
							summary: `workflow startup quiescence settlement failed for ${wf.id}: ${(error as Error).message}`,
							error,
						});
					})
					.finally(() => {
						host.markWorkflowEffectInFlight?.(wf.id, liveWf.owner, false);
					});
			}
		} catch (error) {
			host.onWarning(
				`workflow ${wf.id} quiescence recovery check skipped (kept for a later resume): ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	// Startup consistency pass: sweep any lingering `tasks.json` step tasks belonging to already-archived
	// workflows or superseded live workflow nodes (e.g. crash/reload between `deliver()` and turn-end cleanup).
	const swept = closeOrphanedWorkflowStepTasksForHost(host);
	if (swept.closed.length > 0) {
		const summary = swept.closed.map((c) => `${c.taskId}(${c.workflowId})`).join(", ");
		host.onWarning(
			`Startup state reconciliation closed ${swept.closed.length} orphaned workflow step task(s): ${summary}`,
		);
	}
}

/** Collect open child workflows (`running` | `awaiting_settlement` | `blocked`) in bottom-up order for cascade cancellation. */
export function collectDescendantOpenWorkflowIds(
	host: RuntimeHost,
	seedIds: ReadonlySet<string>,
	isBossRoot: boolean,
): string[] {
	const allOpen = Object.values(readWorkflowLedgerStrict(host.paths).workflows).filter(
		(w) => w.status === "running" || w.status === "awaiting_settlement" || w.status === "blocked",
	);
	const soleBossRoot =
		isBossRoot && [...host.assignedTasks.values()].filter((r) => r.target === "boss").length <= 1;
	const liveTasksByWf = new Map<string, AssignedTaskRecord[]>();
	for (const rec of host.assignedTasks.values()) {
		if (!rec.workflowId) continue;
		const bucket = liveTasksByWf.get(rec.workflowId) ?? [];
		bucket.push(rec);
		liveTasksByWf.set(rec.workflowId, bucket);
	}
	const frontier = new Set<string>(seedIds);
	const discovered: string[] = [];
	const seen = new Set<string>(seedIds);
	const markDiscovered = (cand: GraphWorkflowRecord): void => {
		seen.add(cand.id);
		discovered.push(cand.id);
		frontier.add(cand.id);
		for (const n of Object.values(cand.nodes)) {
			if (n.taskId) frontier.add(n.taskId);
			for (const hid of n.historyTaskIds ?? []) frontier.add(hid);
		}
	};
	const propagate = (): void => {
		let progressed = true;
		while (progressed) {
			progressed = false;
			for (const cand of allOpen) {
				if (seen.has(cand.id)) continue;
				const linkedByParentWf = Boolean(cand.parentWfId && frontier.has(cand.parentWfId));
				const linkedByLiveTask = (liveTasksByWf.get(cand.id) ?? []).some(
					(rec) =>
						(rec.parentTaskId !== undefined && frontier.has(rec.parentTaskId)) ||
						(rec.rootTaskId !== undefined && frontier.has(rec.rootTaskId)),
				);
				if (!linkedByParentWf && !linkedByLiveTask) continue;
				markDiscovered(cand);
				progressed = true;
			}
		}
	};
	propagate();
	if (soleBossRoot) {
		// Also capture legacy/unlinked workflows when cancelling the sole open Boss root,
		// propagating each unlinked workflow's descendants so children still cancel before parents.
		for (const cand of allOpen) {
			if (seen.has(cand.id)) continue;
			markDiscovered(cand);
			propagate();
		}
	}
	// Cancel deepest descendants before their parents so parent cancellation sees settled children.
	return discovered.reverse();
}
