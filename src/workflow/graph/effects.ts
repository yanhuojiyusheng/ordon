/**
 * Asynchronous effect execution, archiving/closeout, agent dispatch, `{ run }` gate execution,
 * quiescence settlement, downstream workflow wakeups, and runtime task-event hooks for the
 * unified v3 workflow engine (`src/workflow/graph/*`).
 *
 * All ledger mutations delegate state-machine logic to pure synchronous helpers in `./transitions.js`
 * and run git/FS/network/IPC side effects strictly outside `mutateWorkflowLedger`.
 */

import { existsSync } from "node:fs";
import { relative } from "node:path";
import { appendCrashLog } from "../../project/crash-log.js";
import { resolvePoolInScope } from "../../team/pool.js";
import { findMember } from "../../team/team.js";
import { computeIntegrationDrift, computeWorktreeContentFingerprint, runIntegrationCandidateChecks } from "../acceptance-runner.js";
import { sanitizeDeliverableDecisionBrief } from "../deliverable.js";
import {
	archivedTopologyOf,
	finalizeNodeAttempt,
	formatContentRev,
	isTerminalNodeState,
	isWorkflowQuiescent,
	nodeRequiresExplicitVerdict,
	recordNodeAttemptStart,
	recordWorkflowContentRevision,
	updateNodeAttemptExecutor,
	workflowHasMutableContent,
	type GraphNodeRecord,
	type GraphWorkflowHistoryRecord,
	type GraphWorkflowRecord,
} from "../graph-model.js";
import {
	archiveWorkflowRecord,
	mutateWorkflowLedger,
	ownNode,
	ownWorkflow,
	readWorkflowLedgerDegraded,
	readWorkflowLedgerStrict,
} from "../graph-store.js";
import { sandboxAvailable, sandboxCommand, worktreeSandboxCommand } from "../readonly.js";
import { clipText, makeTaskId, redactCommandSecrets } from "../report.js";
import type { RuntimeHost } from "../runtime-types.js";
import { clearPendingWorktreeMergeMarker, lookupTaskHistoryById } from "../task-history.js";
import { recordWorkflowPoolRoute } from "../tasks/pool-scheduler.js";
import { formatOutputSchemaPromptBlock } from "../output-schema.js";
import { clearTaskVerification, recordTaskVerification } from "../verification-store.js";
import { computeActorReadScope } from "../wf-read-model.js";
import { resolveWorkflowRefsBlock } from "../wf-refs.js";
import { checkpointSharedWorktreeForStep } from "../worktree/coordinator-shared.js";
import {
	isDepartmentWorktree,
	isScratchWorktree,
	isSnapshotWorktree,
	listIndexedWorktrees,
	worktreePath,
	type WorktreeRecord,
} from "../worktree.js";
import {
	buildDownstreamGateBlock,
	buildPriorRoundBlock,
	buildSnapshotSubjectBlock,
	buildTaskHistoryMap,
	buildUpstreamPipeBlock,
	buildWfHistoryMap,
	buildWorkflowWorktreeSubjectBlock,
	createTransitionCtx,
	ensureWorkflowDrainSnapshot,
	ensureWorkflowPipelineWorktree,
	evictStaleWorkflowNotifications,
	firstBlockedNonBossRunCommand,
	formatBlockedCard,
	formatCancelledCard,
	formatCompletedOrSettlementCard,
	formatGateFailureDetail,
	formatGateSummary,
	hasPendingExternal,
	listChangedFilesSinceCommit,
	nodeIsNonReadOnlyManager,
	nodeUsesPipelineWorktree,
	notifyWorkflowOwner,
	resolveWorkflowEffectiveActor,
	resolveWorkflowNotificationRecipient,
	resolveWorkflowRunTarget,
	sampleIntegrationSnapshotTree,
	sampleNodeWorkspaceRef,
	sampleWorkflowLiveDigest,
	snapshotVerificationMetaOf,
	workflowNeedsPipelineWorktree,
	workflowOwnerOwnWorktreesDir,
	workflowParticipantMembers,
	workflowParticipantPools,
} from "./context.js";
import { closeOrphanedWorkflowStepTasksForHost } from "./orphan-tasks.js";
import {
	advanceInLock,
	applyRunOutcomeInLock,
	applyTaskDeliveredInLock,
	totalRoundLoopRuns,
	applyTaskFailedInLock,
	applyTaskSettledInLock,
	edgeState,
	newEffects,
	ownEdgeStateOf,
	settleQuiescenceInLock,
	summarizeRoundNodes,
	type Effects,
	type LateDrainFeedbackEffect,
	type PreSampledWorktreeStatus,
	type SiblingFailureNotice,
} from "./transitions.js";
import {
	MAX_UPSTREAM_SUMMARY_CHARS,
	runKey,
	type WorkflowDeliveryInput,
	type WorkflowDeliveryOutcome,
	type WorkflowEngineHooks,
} from "./types.js";

// ---------------------------------------------------------------------------
// Archiving, temporary participant release & closeout
// ---------------------------------------------------------------------------

export function archiveWorkflow(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
	status: "completed" | "cancelled",
	options: { reason?: string; mergedAt?: number; finishedAt?: number } = {},
): { ok: true } | { ok: false; message: string } {
	const finalLoopRuns = totalRoundLoopRuns(wf);
	const record: GraphWorkflowHistoryRecord = {
		version: 3,
		id: wf.id,
		...(wf.name ? { name: wf.name } : {}),
		owner: wf.owner,
		ownerDepartment: wf.ownerDepartment,
		...(wf.parentWfId ? { parentWfId: wf.parentWfId } : {}),
		round: wf.round,
		reworkCount: wf.reworkCount,
		...(wf.topologyVersion && wf.topologyVersion > 1 ? { topologyVersion: wf.topologyVersion } : {}),
		contributors: [...wf.contributors],
		...(wf.worktreeId ? { worktreeId: wf.worktreeId } : {}),
		...(wf.workspace ? { workspace: { ...wf.workspace } } : {}),
		...(options.mergedAt ? { mergedAt: options.mergedAt } : {}),
		status,
		nodeCount: wf.nodeOrder.length,
		edgeCount: wf.edges.length,
		createdAt: wf.createdAt,
		...(wf.enteredSettlementAt !== undefined ? { enteredSettlementAt: wf.enteredSettlementAt } : {}),
		// The terminal transition stamped updatedAt, so a retried/reconciled archive keeps the original finish time.
		finishedAt: options.finishedAt ?? wf.updatedAt,
		...(options.reason ? { reason: options.reason } : {}),
		nodeSummary: summarizeRoundNodes(wf),
		...(wf.roundsHistory?.length ? { roundsHistory: wf.roundsHistory } : {}),
		...(finalLoopRuns > 0 ? { loopRuns: finalLoopRuns } : {}),
		topology: archivedTopologyOf(wf),
	};
	try {
		// Single state-lock transaction (append history, then drop the ledger row); a throwing append keeps the ledger row intact.
		archiveWorkflowRecord(host.paths, record);
	} catch (error) {
		return { ok: false, message: error instanceof Error ? error.message : String(error) };
	}
	// Clean up per-workflow merge/verification artifacts (including prior rounds & steps) once durably archived.
	clearPendingWorktreeMergeMarker(host.paths, wf.id);
	const verIdsToClear = new Set<string>([wf.id]);
	if (wf.worktreeId) {
		clearPendingWorktreeMergeMarker(host.paths, wf.worktreeId);
		verIdsToClear.add(wf.worktreeId);
	}
	const deptWsId = wf.workspace?.kind === "department" ? wf.workspace.worktreeId?.trim() : undefined;
	if (deptWsId && !host.worktreeOf(deptWsId)) {
		clearPendingWorktreeMergeMarker(host.paths, deptWsId);
		verIdsToClear.add(deptWsId);
	}
	for (const n of Object.values(wf.nodes)) {
		if (n.taskId) verIdsToClear.add(n.taskId);
		for (const hid of n.historyTaskIds ?? []) verIdsToClear.add(hid);
	}
	for (const round of wf.roundsHistory ?? []) {
		for (const ns of round.nodeSummary) {
			if (ns.taskId) verIdsToClear.add(ns.taskId);
			for (const hid of ns.historyTaskIds ?? []) verIdsToClear.add(hid);
		}
	}
	for (const vid of verIdsToClear) {
		clearTaskVerification(host.paths, vid, { reason: "settled" });
	}
	// Idempotent terminal propagation: once a workflow is durably archived in `workflow-history.jsonl`,
	// close any non-pending lingering step tasks in `tasks.json` belonging to it so archived workflows
	// never strand `pending_review` rows that block Boss root closure.
	closeOrphanedWorkflowStepTasksForHost(host, { workflowIds: new Set([wf.id]) });
	return { ok: true };
}

export async function releaseTemporaryParticipantsForWorkflow(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
	actor: string,
): Promise<string[]> {
	// Paused teams must still run the release entries so their durable `autoReleasePending` holds are persisted for the
	// resume sweep (`autoRelease*` defers instead of releasing while paused); only a stopped/closing runtime skips them.
	if (host.stopped || host.closing) return [];
	const notes: string[] = [];
	const seenNotes = new Set<string>();
	const pools = workflowParticipantPools(host, wf);
	for (const memberName of workflowParticipantMembers(host, wf)) {
		const res = await host
			.releaseTemporaryAfterTask(memberName, { actor, triggeredByTaskId: wf.id })
			.catch(() => ({ released: false as const, note: undefined }));
		if (res.note && !seenNotes.has(res.note)) {
			seenNotes.add(res.note);
			notes.push(res.note);
		}
	}
	for (const poolName of pools) {
		await host.onPoolTaskSettled(poolName).catch(() => {});
	}
	return notes;
}

/**
 * Shared close-out for every successful terminal archive (`finish_wf` done/cancel, auto-completed/cancelled
 * quiescence, terminal-leftover retry and startup/resume reconciliation): evict stale buffered notifications,
 * wake downstream workflows bound to the settled workflow, release its temporary participants (the release guard
 * keeps any member still referenced by another open workflow, and passes this workflow id so its already-removed
 * ledger row never counts as an open reference), settle participant pools, then sweep deferred holds.
 */
const STALE_INTEGRATION_SNAPSHOT_TTL_MS = 2 * 3600_000;

async function cleanupWorkflowDrainSnapshots(
	host: RuntimeHost,
	wfId: string,
	onlySnapshotIds?: readonly string[],
): Promise<void> {
	if (onlySnapshotIds) {
		const liveWf = ownWorkflow(readWorkflowLedgerStrict(host.paths), wfId);
		for (const snapId of onlySnapshotIds) {
			if (!snapId) continue;
			if (liveWf && liveWf.status === "running") {
				const usedByNode = Object.values(liveWf.nodes).some(
					(n) => n.state === "running" && n.snapshotWorktreeId === snapId,
				);
				const usedByDrain = Boolean(liveWf.drainingTasks?.some((d) => d.snapshotWorktreeId === snapId));
				if (usedByNode || usedByDrain) continue;
			}
			const rec = host.worktreeOf(snapId);
			if (rec && isSnapshotWorktree(rec) && !rec.snapshotMeta) {
				await host.settleWorktree(snapId, "drop", { force: true }).catch(() => {});
			}
		}
		return;
	}
	if (!host.stopped && !host.closing && !host.isPaused) {
		host.worktrees.cleanupScratchWorktrees((entry) => {
			if (entry.ownerTaskId) {
				return !host.assignedTasks.has(entry.ownerTaskId) && !host.pending.has(entry.ownerTaskId);
			}
			return Boolean(entry.owner && !host.team.members[entry.owner]);
		});
	}
	const now = Date.now();
	for (const rec of listIndexedWorktrees(host.cwd, host.paths.teamName)) {
		if (!isSnapshotWorktree(rec)) continue;
		const isOwnedDrainSnap = !rec.snapshotMeta && rec.ownerTaskId === wfId;
		const isStaleSnap =
			!host.stopped &&
			!host.closing &&
			!host.isPaused &&
			typeof rec.createdAt === "number" &&
			now - rec.createdAt >= STALE_INTEGRATION_SNAPSHOT_TTL_MS;
		if (isOwnedDrainSnap || isStaleSnap) {
			await host.settleWorktree(rec.taskId, "drop", { force: true }).catch(() => {});
		}
	}
}

export async function finishArchivedWorkflowCloseout(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	wf: GraphWorkflowRecord,
	actor: string,
): Promise<string[]> {
	evictStaleWorkflowNotifications(host, wf);
	await cleanupWorkflowDrainSnapshots(host, wf.id);
	await triggerDownstreamWorkflows(host, hooks, wf.id);
	const tempNotes = await releaseTemporaryParticipantsForWorkflow(host, wf, actor);
	const sweepNotes =
		!host.stopped && !host.closing && !host.isPaused
			? await host.sweepDeferredTemporaryReleases({ actor }).catch(() => [] as string[])
			: [];
	return [...new Set([...tempNotes, ...sweepNotes])];
}

// ---------------------------------------------------------------------------
// Effect execution (outside the lock)
// ---------------------------------------------------------------------------

function markNodeBlocked(
	host: RuntimeHost,
	wfId: string,
	nodeId: string,
	reason: string,
	clearPreallocatedTaskId?: string,
): boolean {
	return mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		const wf = ownWorkflow(ledger, wfId);
		const node = wf ? ownNode(wf, nodeId) : undefined;
		if (!wf || wf.status !== "running" || !node || isTerminalNodeState(node.state)) return false;
		if (clearPreallocatedTaskId && node.taskId === clearPreallocatedTaskId) {
			finalizeNodeAttempt(node, clearPreallocatedTaskId, {
				status: "failed",
				finishedAt: Date.now(),
				executor: node.assignedMember,
			});
			delete node.taskId;
		}
		delete node.pendingHandoff;
		delete node.pausedDispatch;
		node.state = "blocked";
		node.blockReason = reason;
		node.updatedAt = Date.now();
		markDirty();
		return true;
	});
}

function isTaskLive(host: RuntimeHost, taskId: string): boolean {
	return host.assignedTasks.has(taskId) || host.pending.has(taskId);
}

async function cancelStrandedDispatchTask(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	wf: GraphWorkflowRecord,
	nodeId: string,
	taskId: string,
): Promise<void> {
	if (!isTaskLive(host, taskId)) return;
	const summary = `Cancelled: workflow ${wf.id} node "${nodeId}" was cancelled or rebound while dispatch was in flight.`;
	try {
		const actor = resolveWorkflowEffectiveActor(host.reload(), wf);
		const res = await hooks.finishTask(actor, taskId, "cancelled", { summary });
		if (res.ok) return;
	} catch (error) {
		appendCrashLog({
			source: "workflow-dispatch",
			cwd: host.cwd,
			summary: `workflow ${wf.id} node "${nodeId}": failed to cancel stranded dispatch task ${taskId}`,
			error,
		});
	}
}

async function cancelLoopReentryTask(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	wfId: string,
	nodeId: string,
	taskId: string,
	options?: { actor?: string; actorGeneration?: number },
): Promise<{ ok: boolean; reason?: string }> {
	if (!isTaskLive(host, taskId)) return { ok: true };
	const wf = ownWorkflow(readWorkflowLedgerStrict(host.paths), wfId);
	if (!wf) return { ok: true };
	const summary = `Cancelled: workflow ${wf.id} re-entered the loop and replaced in-flight node "${nodeId}" task.`;
	const effectiveActor = options?.actor ?? resolveWorkflowEffectiveActor(host.reload(), wf);
	const effectiveGeneration = options?.actor !== undefined ? options.actorGeneration : undefined;
	try {
		const res = await hooks.finishTask(effectiveActor, taskId, "cancelled", {
			summary,
			...(effectiveGeneration !== undefined ? { actorGeneration: effectiveGeneration } : {}),
		});
		if (res.ok) return { ok: true };
		return { ok: false, reason: res.message };
	} catch (error) {
		appendCrashLog({
			source: "workflow-loop-reentry",
			cwd: host.cwd,
			summary: `workflow ${wf.id} node "${nodeId}": failed to cancel in-flight loop-body task ${taskId}`,
			error,
		});
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
}

function formatSiblingFailureNotice(wfId: string, item: SiblingFailureNotice): string {
	const budgetNote = item.exhausted ? " (loop budget reached)" : "";
	const summary = clipText(redactCommandSecrets(item.summary || "failed"), 400, "…");
	if (item.draining) {
		const revLabel = formatContentRev(item.snapshotRev);
		const snapTag = revLabel ? ` @${revLabel}` : "";
		return [
			`[PARALLEL SIBLING FAILED · DRAINING ON SNAPSHOT${snapTag} · ${wfId}/${item.fromNodeId}]`,
			`Parallel branch "${item.fromNodeId}" (${item.fromLabel}) already reported fail and immediately started rework on "${item.targetNodeId}".`,
			`Already reported: ${summary}`,
			`Your review continues on the pinned${snapTag} snapshot; skip duplicating the findings above and deliver() any distinct remaining issues so they can be steered into "${item.targetNodeId}".`,
		].join("\n");
	}
	return [
		`[PARALLEL SIBLING FAILED · ${wfId}/${item.fromNodeId}]`,
		`Parallel branch "${item.fromNodeId}" (${item.fromLabel}) already reported fail on this round${budgetNote}; re-entry to "${item.targetNodeId}" is waiting for in-flight parallel branches to finish so findings are merged cleanly.`,
		`Already reported: ${summary}`,
		`Do not duplicate the findings above; finish checking your remaining scope and call deliver() when done.`,
	].join("\n");
}

function formatLateDrainFeedbackCard(
	host: RuntimeHost,
	wfId: string,
	wf: GraphWorkflowRecord | undefined,
	item: LateDrainFeedbackEffect,
): string {
	const revTag =
		formatContentRev(item.sourceRev) ??
		(item.sourceCommit ? item.sourceCommit.slice(0, 8) : "snapshot");
	const commitPart = item.sourceCommit ? ` (commit ${item.sourceCommit.slice(0, 8)})` : "";
	const wtId = wf?.worktreeId ?? wf?.parentWorktreeId;
	const wt = wtId ? host.worktreeOf(wtId) : undefined;
	const changedFiles =
		wt && !isDepartmentWorktree(wt) && existsSync(wt.path)
			? listChangedFilesSinceCommit(wt.path, item.sourceCommit)
			: [];
	const versionLine =
		changedFiles.length > 0
			? (() => {
					const shown = changedFiles.slice(0, 8).join(", ");
					const more = changedFiles.length > 8 ? `, +${changedFiles.length - 8} more` : "";
					return `Version check: this report ran on snapshot @${revTag}${commitPart}, and [${shown}${more}] changed since @${revTag} — verify whether each @${revTag} issue still exists before editing.`;
				})()
			: `Version check: this report ran on snapshot @${revTag}${commitPart} (no project files modified since @${revTag} yet) — incorporate applicable fixes in your current pass.`;
	return [
		`[LATE PARALLEL REVIEW · ${wfId}/${item.fromNodeId} @${revTag}]`,
		`Parallel branch "${item.fromNodeId}" (${item.fromLabel}) finished draining on snapshot @${revTag} and reported additional issues:`,
		`Summary: ${clipText(redactCommandSecrets(item.summary || "failed"), 420, "…")}`,
		...(item.deliverablePath ? [`Deliverable: ${item.deliverablePath}`] : []),
		versionLine,
	].join("\n");
}

function canActorAttachToParentTask(host: RuntimeHost, actor: string, parentTaskId: string | undefined): boolean {
	const cleanParent = parentTaskId?.trim();
	if (!cleanParent) return false;
	const live = host.assignedTasks.get(cleanParent);
	if (live) {
		return actor === "boss" || live.target === actor;
	}
	try {
		const hist = lookupTaskHistoryById(host.paths, cleanParent, true);
		if (!hist) return false;
		return actor === "boss" || hist.target === actor;
	} catch {
		return false;
	}
}

function deferAgentDispatchForPause(
	host: RuntimeHost,
	wfId: string,
	item: { nodeId: string; feedback?: string },
): void {
	try {
		mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
			const liveWf = ownWorkflow(ledger, wfId);
			const cur = liveWf ? ownNode(liveWf, item.nodeId) : undefined;
			if (!liveWf || liveWf.status !== "running" || !cur || cur.kind !== "agent" || cur.state !== "running" || cur.taskId) {
				return;
			}
			cur.pausedDispatch = item.feedback ? { feedback: item.feedback } : {};
			cur.updatedAt = Date.now();
			markDirty();
		});
	} catch {
		// Best-effort durable deferral marker; if the ledger cannot be updated right now, resume reconciles from disk.
	}
}

export interface DeferredPostBindEntry {
	applyInLock: (ledger: ReturnType<typeof readWorkflowLedgerStrict>) => boolean;
	onUnbound: () => Promise<void>;
}

export function flushDeferredPostBinds(
	host: RuntimeHost,
	entries: readonly DeferredPostBindEntry[],
): Promise<void> {
	if (entries.length === 0) return Promise.resolve();
	const unbound: DeferredPostBindEntry[] = [];
	mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		let anyBound = false;
		for (const entry of entries) {
			if (entry.applyInLock(ledger)) anyBound = true;
			else unbound.push(entry);
		}
		if (anyBound) markDirty();
	});
	if (unbound.length === 0) return Promise.resolve();
	return (async () => {
		for (const entry of unbound) {
			await entry.onUnbound();
		}
	})();
}

async function dispatchAgent(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	wfId: string,
	item: Effects["dispatch"][number],
	options?: {
		actor?: string;
		actorGeneration?: number;
		vizSource?: { from: string; fromLabel: string; summaryPrefix?: string };
		sharedHistory?: {
			wfHistoryMap: ReturnType<typeof buildWfHistoryMap>;
			taskHistoryMap: ReturnType<typeof buildTaskHistoryMap>;
		};
		deferredPostBinds?: DeferredPostBindEntry[];
	},
): Promise<{
	failure?: { nodeId: string; reason: string };
	warnings?: string[];
	parallelNotes?: string[];
}> {
	if (host.isPaused) {
		deferAgentDispatchForPause(host, wfId, item);
		return {};
	}
	const wf = ownWorkflow(readWorkflowLedgerStrict(host.paths), wfId);
	const node = wf ? ownNode(wf, item.nodeId) : undefined;
	if (!wf || !node || wf.status !== "running" || node.state !== "running" || node.kind !== "agent") return {};

	// Allocate (or reuse) the team-level pipeline worktree when dispatching a write node in a git repo.
	let assignedWorktreeId = wf.worktreeId;
	const wantsPipelineWorktree = nodeUsesPipelineWorktree(host, node, wf);

	if (wantsPipelineWorktree) {
		const ensured = ensureWorkflowPipelineWorktree(host, wf);
		if (ensured.ok) {
			if (!ensured.nonGit) assignedWorktreeId = wf.id;
			if (ensured.warning) host.onWarning(ensured.warning);
		} else {
			// Real worktree allocation failure (dirty/unreachable dept branch, etc.) -> fail-closed!
			const reason = `failed to allocate pipeline worktree for "${node.id}": ${ensured.message}`;
			return markNodeBlocked(host, wfId, node.id, reason, item.preallocatedTaskId)
				? { failure: { nodeId: node.id, reason } }
				: {};
		}
	}

	const wfHistoryMap = options?.sharedHistory?.wfHistoryMap ?? buildWfHistoryMap(host);
	const taskHistoryMap = options?.sharedHistory?.taskHistoryMap ?? buildTaskHistoryMap(host);
	const pipe = buildUpstreamPipeBlock(host, wf, node, wfHistoryMap, taskHistoryMap);

	const alreadyPreBound = Boolean(item.preallocatedTaskId && node.taskId === item.preallocatedTaskId);
	const preallocatedTaskId = item.preallocatedTaskId ?? makeTaskId();
	if (!alreadyPreBound) {
		const preBound = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
			const liveWf = ownWorkflow(ledger, wfId);
			const cur = liveWf ? ownNode(liveWf, node.id) : undefined;
			if (!liveWf || liveWf.status !== "running" || !cur || cur.state !== "running") return false;
			if (cur.taskId && cur.taskId !== preallocatedTaskId) return false;
			const now = Date.now();
			cur.taskId = preallocatedTaskId;
			delete cur.pausedDispatch;
			recordNodeAttemptStart(cur, {
				taskId: preallocatedTaskId,
				boundTarget: cur.target ?? "",
				startedAt: now,
			});
			cur.updatedAt = now;
			markDirty();
			return true;
		});
		if (!preBound) return {};
	}

	try {
		const files = [...(node.files ?? [])];
		const excludeTargets: string[] = [];
		const parts: string[] = [];
		if (pipe) parts.push(pipe);
		if (item.feedback) parts.push(`[LOOP FEEDBACK]\n${item.feedback}`);
		const refreshedWf = ownWorkflow(readWorkflowLedgerStrict(host.paths), wfId) ?? wf;
		const refreshedNode = ownNode(refreshedWf, node.id) ?? node;
		if (refreshedNode.handoffContext?.trim()) parts.push(refreshedNode.handoffContext.trim());
		const priorRoundBlock = buildPriorRoundBlock(host, refreshedWf, node);
		if (priorRoundBlock) parts.push(priorRoundBlock);
		if (node.refs?.length && !node.independent) {
			const liveLedger = readWorkflowLedgerStrict(host.paths);
			const ownerActor = resolveWorkflowEffectiveActor(host.reload(), refreshedWf);
			const ownerRole = ownerActor === "boss" ? "boss" : findMember(host.team, ownerActor)?.role;
			const ownerScope = computeActorReadScope(host.team, ownerActor, ownerRole);
			const refsRes = resolveWorkflowRefsBlock({
				refs: node.refs,
				liveWorkflows: liveLedger.workflows,
				wfHistoryMap,
				canViewLiveWorkflow: (targetWf) => ownerScope.canViewWorkflow(targetWf),
				canViewArchivedWorkflow: (targetHist) => ownerScope.canViewArchivedWorkflow(targetHist),
				codenameOf: (m) => host.codenameOf(m),
				projectRoot: host.paths.projectRoot,
				membersDir: host.paths.members,
			});
			if (refsRes.ok && refsRes.block) parts.push(refsRes.block);
		}
		let pinnedSnapshot: ReturnType<typeof ensureWorkflowDrainSnapshot>;
		let explicitSnapshot: { record: WorktreeRecord; treeSha: string; headCommit?: string } | undefined;
		let pinnedPreStartDigest: string | undefined;
		if (node.readOnly) {
			for (const c of refreshedWf.contributors) {
				if (!excludeTargets.includes(c)) excludeTargets.push(c);
			}
			if (node.snapshotId) {
				const snapRec = host.worktreeOf(node.snapshotId);
				if (!snapRec || !isSnapshotWorktree(snapRec) || !snapRec.snapshotMeta) {
					throw new Error(`integration snapshot "${node.snapshotId}" is missing or no longer a valid snapshot.`);
				}
				const sampled = sampleIntegrationSnapshotTree(snapRec);
				if (!sampled.ok) {
					throw new Error(`integration snapshot "${node.snapshotId}" failed integrity check (${sampled.reason}).`);
				}
				explicitSnapshot = {
					record: snapRec,
					treeSha: sampled.treeSha,
					...(sampled.headCommit ? { headCommit: sampled.headCommit } : {}),
				};
				pinnedPreStartDigest = `git:${sampled.treeSha}`;
				parts.push(buildSnapshotSubjectBlock(snapRec, sampled.headCommit, sampled.treeSha));
			} else {
				pinnedSnapshot = ensureWorkflowDrainSnapshot(host, refreshedWf);
				if (pinnedSnapshot && workflowHasMutableContent(refreshedWf)) {
					pinnedPreStartDigest = sampleWorkflowLiveDigest(host, refreshedWf);
				}
				const subjectBlock = buildWorkflowWorktreeSubjectBlock(host, refreshedWf, files, wfHistoryMap, pinnedSnapshot);
				if (subjectBlock) parts.push(subjectBlock);
			}
		} else if (assignedWorktreeId && nodeIsNonReadOnlyManager(host, refreshedNode)) {
			parts.push(
				`[PIPELINE WORKTREE] Executing inside shared workflow worktree ${assignedWorktreeId}; child write workflows created under this task automatically branch from and merge back into ${assignedWorktreeId}.`,
			);
		}
		if (node.context) parts.push(node.context);
		if (node.outputSchema) parts.push(formatOutputSchemaPromptBlock(node.outputSchema));
		const downstreamGate = buildDownstreamGateBlock(refreshedWf, node);
		if (downstreamGate) parts.push(downstreamGate);
		const requireVerdict = nodeRequiresExplicitVerdict(refreshedWf, node);
		const goal = requireVerdict
			? `${node.goal ?? ""}\n\nFinish with deliver({ verdict: "pass" | "fail" }) and concise evidence.`.trim()
			: explicitSnapshot
				? `${node.goal ?? ""}\n\nOptional: pass deliver({ verdict: "pass" | "fail" }) to record your conclusion in snapshot ${explicitSnapshot.record.taskId}'s Tree Provenance.`.trim()
				: (node.goal ?? "");
		const effectiveActor = options?.actor ?? resolveWorkflowEffectiveActor(host.reload(), refreshedWf);
		const effectiveGeneration = options?.actor !== undefined ? options.actorGeneration : undefined;
		const res = await hooks.dispatchWorkflowTask({
			taskId: preallocatedTaskId,
			actor: effectiveActor,
			...(effectiveGeneration !== undefined ? { actorGeneration: effectiveGeneration } : {}),
			target: node.target!,
			goal,
			...(node.title ? { title: node.title } : {}),
			...(parts.length ? { context: parts.join("\n\n") } : {}),
			...(files.length ? { files } : {}),
			...(node.writeScope?.length ? { writeScope: node.writeScope } : {}),
			...(node.readOnly ? { readOnly: true } : {}),
			...(explicitSnapshot
				? { worktreeId: explicitSnapshot.record.taskId }
				: assignedWorktreeId && !node.readOnly
					? { worktreeId: assignedWorktreeId, isolate: true }
					: node.isolate !== undefined
						? { isolate: node.isolate }
						: {}),
			...(node.contextMode ? { contextMode: node.contextMode } : {}),
			...(node.independent ? { independent: true } : {}),
			...(refreshedWf.parentWfId && canActorAttachToParentTask(host, effectiveActor, refreshedWf.parentWfId)
				? { parentTaskId: refreshedWf.parentWfId }
				: {}),
			workflowId: wf.id,
			workflowNodeId: node.id,
			workflowNodeKind: node.readOnly ? "eval" : "work",
			ownerDepartment: refreshedWf.ownerDepartment,
			...(requireVerdict ? { requireVerdict: true } : {}),
			...(excludeTargets.length ? { excludeTargets } : {}),
			...(options?.vizSource ? { vizSource: options.vizSource } : {}),
		});
		// Sample the live content digest BEFORE entering `mutateWorkflowLedger` so git subprocesses and untracked-file
		// SHA-256 scans never execute inside the 500ms `state.sqlite` lock.
		const preStartDigest =
			pinnedPreStartDigest ??
			(node.readOnly === true && workflowHasMutableContent(refreshedWf)
				? sampleWorkflowLiveDigest(host, refreshedWf)
				: undefined);
		const applyPostBindInLock = (ledger: ReturnType<typeof readWorkflowLedgerStrict>): boolean => {
			const liveWf = ownWorkflow(ledger, wfId);
			const cur = liveWf ? ownNode(liveWf, node.id) : undefined;
			if (
				!liveWf ||
				liveWf.status !== "running" ||
				!cur ||
				cur.state !== "running" ||
				cur.taskId !== preallocatedTaskId
			) {
				return false;
			}
			cur.taskId = res.taskId;
			delete cur.handoffContext;
			if (explicitSnapshot) {
				cur.snapshotWorktreeId = explicitSnapshot.record.taskId;
				if (explicitSnapshot.headCommit) cur.snapshotCommit = explicitSnapshot.headCommit;
				cur.startArtifactDigest = `git:${explicitSnapshot.treeSha}`;
			} else if (pinnedSnapshot) {
				cur.snapshotWorktreeId = pinnedSnapshot.record.taskId;
				cur.snapshotCommit = pinnedSnapshot.commit;
				if (pinnedSnapshot.rev !== undefined) cur.snapshotRev = pinnedSnapshot.rev;
			}
			if (!explicitSnapshot && cur.readOnly === true && workflowHasMutableContent(liveWf) && preStartDigest) {
				recordWorkflowContentRevision(liveWf, preStartDigest, Date.now());
				cur.startArtifactDigest = preStartDigest;
			}
			const resolvedExecutor =
				!res.waitingPool && res.target && !res.target.startsWith("pool:") ? res.target : undefined;
			if (!cur.assignedMember && resolvedExecutor) {
				cur.assignedMember = resolvedExecutor;
			}
			updateNodeAttemptExecutor(cur, res.taskId, resolvedExecutor ?? "", preallocatedTaskId);
			if (resolvedExecutor) {
				const targetPool = cur.target ? resolvePoolInScope(host.team, cur.target, liveWf.ownerDepartment) : undefined;
				if (targetPool) {
					recordWorkflowPoolRoute(liveWf, targetPool.name, node.id, resolvedExecutor);
				}
			}
			cur.updatedAt = Date.now();
			return true;
		};
		const cleanupUnbound = async (): Promise<void> => {
			await cancelStrandedDispatchTask(host, hooks, wf, node.id, res.taskId);
			if (pinnedSnapshot) {
				await cleanupWorkflowDrainSnapshots(host, wfId, [pinnedSnapshot.record.taskId]);
			}
		};
		if (options?.deferredPostBinds) {
			options.deferredPostBinds.push({
				applyInLock: applyPostBindInLock,
				onUnbound: cleanupUnbound,
			});
		} else {
			const bound = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
				const ok = applyPostBindInLock(ledger);
				if (ok) markDirty();
				return ok;
			});
			if (!bound) {
				await cleanupUnbound();
			}
		}
		return {
			...(res.warnings?.length ? { warnings: res.warnings } : {}),
			...(res.parallelNotes?.length ? { parallelNotes: res.parallelNotes } : {}),
		};
	} catch (error) {
		const reason = `failed to dispatch node "${node.id}": ${(error as Error).message}`;
		return markNodeBlocked(host, wfId, node.id, reason, preallocatedTaskId) ? { failure: { nodeId: node.id, reason } } : {};
	}
}

// ---------------------------------------------------------------------------
// Visualization event emitters & `{ run }` gate execution
// ---------------------------------------------------------------------------

function resolveRunTriggerSenders(wf: GraphWorkflowRecord, node: GraphNodeRecord): string[] {
	if (node.enteredVia) {
		const via = wf.edges.find((e) => e.id === node.enteredVia);
		const src = via ? ownNode(wf, via.from) : undefined;
		if (src?.kind === "agent" && src.assignedMember) return [src.assignedMember];
	}
	const senders: string[] = [];
	for (const e of wf.edges) {
		if (e.back || e.to !== node.id) continue;
		if (edgeState(wf, e).token !== "fired") continue;
		const src = ownNode(wf, e.from);
		if (src?.kind === "agent" && src.assignedMember && !senders.includes(src.assignedMember)) {
			senders.push(src.assignedMember);
		}
	}
	return senders.length > 0 ? senders : [wf.owner];
}

function emitRunLaunchViz(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
	node: GraphNodeRecord,
	commands: readonly string[],
	triggerSender?: string,
): void {
	const firstCmd = commands[0] ? redactCommandSecrets(commands[0]).replace(/\s+/g, " ").trim() : "";
	const more = commands.length > 1 ? ` (+${commands.length - 1})` : "";
	const summary = firstCmd ? `[${wf.id}/${node.id}] $ ${clipText(firstCmd, 72, "…")}${more}` : `[${wf.id}/${node.id}] run gate`;
	const senders = triggerSender ? [triggerSender] : resolveRunTriggerSenders(wf, node);
	for (const sender of senders) {
		const senderLabel = sender === "boss" ? "boss" : host.codenameOf(sender);
		const senderDept = sender !== "boss" ? host.team.members[sender]?.department || undefined : undefined;
		host.emitViz({
			kind: "message",
			from: sender,
			fromLabel: senderLabel,
			to: "system",
			toLabel: "⚙ ordon",
			messageKind: "system",
			taskId: `${wf.id}:${node.id}`,
			summary,
			...(senderDept ? { department: senderDept } : {}),
		});
	}
}

function emitRunOutcomeViz(
	host: RuntimeHost,
	wf: Pick<GraphWorkflowRecord, "id" | "owner" | "ownerDepartment">,
	nodeId: string,
	ok: boolean,
	detail?: string,
): void {
	const verdictTag = ok ? "PASS" : "FAIL";
	const { to, toLabel } = resolveWorkflowOwnerVizTarget(host, wf);
	const ownerDept = to !== "boss" && !to.startsWith("dept:") ? host.team.members[to]?.department || undefined : (wf.ownerDepartment || undefined);
	const cleanDetail = detail ? clipText(redactCommandSecrets(detail).replace(/\s+/g, " ").trim(), 80, "…") : "";
	host.emitViz({
		kind: "message",
		from: "system",
		fromLabel: "⚙ ordon",
		to,
		toLabel,
		messageKind: "receipt",
		ok,
		taskId: `${wf.id}:${nodeId}`,
		summary: `[${wf.id}/${nodeId} ${verdictTag}]${cleanDetail ? ` · ${cleanDetail}` : ""}`,
		...(ownerDept ? { department: ownerDept } : {}),
	});
}

function resolveWorkflowOwnerVizTarget(
	host: RuntimeHost,
	wf: Pick<GraphWorkflowRecord, "owner" | "ownerDepartment">,
): { to: string; toLabel: string } {
	const route = resolveWorkflowNotificationRecipient(host, wf);
	if (route === "boss") return { to: "boss", toLabel: "boss" };
	const recipient = host.team.members[route];
	if (recipient) return { to: recipient.name, toLabel: recipient.codename };
	if (wf.ownerDepartment) return { to: `dept:${wf.ownerDepartment}`, toLabel: `${wf.ownerDepartment} inbox` };
	return { to: "boss", toLabel: "boss" };
}

function emitAgentDeliveryViz(
	host: RuntimeHost,
	wf: Pick<GraphWorkflowRecord, "id" | "owner" | "ownerDepartment">,
	nodeId: string,
	sender: { name: string; label: string; department?: string },
	taskId: string,
	summary: string,
	verdict?: "pass" | "fail",
): void {
	const { to, toLabel } = resolveWorkflowOwnerVizTarget(host, wf);
	const verdictTag = verdict ? ` ${verdict.toUpperCase()}` : "";
	const cleanSummary = clipText(redactCommandSecrets(summary).replace(/\s+/g, " ").trim(), 120, "…");
	const formattedSummary = verdictTag
		? `[${wf.id}/${nodeId}${verdictTag}]${cleanSummary ? ` · ${cleanSummary}` : ""}`
		: cleanSummary || `[${wf.id}/${nodeId}] delivered`;
	host.emitViz({
		kind: "message",
		from: sender.name,
		fromLabel: sender.label,
		to,
		toLabel,
		messageKind: "report",
		...(verdict ? { ok: verdict === "pass" } : {}),
		taskId,
		...(sender.department ? { department: sender.department } : {}),
		summary: formattedSummary,
	});
}

function emitAgentFailureViz(
	host: RuntimeHost,
	wf: Pick<GraphWorkflowRecord, "id" | "owner" | "ownerDepartment">,
	nodeId: string,
	senderName: string | undefined,
	taskId: string,
	reason: string,
): void {
	const { to, toLabel } = resolveWorkflowOwnerVizTarget(host, wf);
	const from = senderName && senderName !== "boss" ? senderName : "system";
	const fromLabel = from === "system" ? "⚙ ordon" : host.codenameOf(from);
	const senderDept = from !== "system" ? host.team.members[from]?.department || undefined : undefined;
	const cleanReason = clipText(redactCommandSecrets(reason).replace(/\s+/g, " ").trim(), 120, "…");
	host.emitViz({
		kind: "message",
		from,
		fromLabel,
		to,
		toLabel,
		messageKind: "receipt",
		ok: false,
		taskId,
		...(senderDept ? { department: senderDept } : {}),
		summary: `[${wf.id}/${nodeId} FAILED]${cleanReason ? ` · ${cleanReason}` : ""}`,
	});
}

export function launchRun(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	wfId: string,
	nodeId: string,
	triggerSender?: string,
): { failure?: { nodeId: string; reason: string } } {
	if (host.isPaused) return {};
	let wf = ownWorkflow(readWorkflowLedgerStrict(host.paths), wfId);
	let node = wf ? ownNode(wf, nodeId) : undefined;
	if (!wf || !node || wf.status !== "running" || node.kind !== "run" || node.state !== "running") return {};
	const activation = node.activations;
	const key = runKey(wf.id, node.id);
	const commands = node.run ?? [];
	const blockRun = (reason: string): { failure?: { nodeId: string; reason: string } } => {
		if (!markNodeBlocked(host, wf!.id, node!.id, reason)) return {};
		emitRunOutcomeViz(host, wf!, node!.id, false, reason);
		return { failure: { nodeId: node!.id, reason } };
	};

	const explicitSnapId = node.snapshotId?.trim() || undefined;
	let explicitSnapRec: WorktreeRecord | undefined;
	let explicitSnapPreTree: string | undefined;
	if (explicitSnapId) {
		const rec = host.worktreeOf(explicitSnapId);
		if (!rec || !isSnapshotWorktree(rec) || !rec.snapshotMeta) {
			return blockRun(
				`integration snapshot "${explicitSnapId}" for run node "${node.id}" is missing or no longer a valid snapshot.`,
			);
		}
		const sampled = sampleIntegrationSnapshotTree(rec);
		if (!sampled.ok) {
			return blockRun(
				`integration snapshot "${explicitSnapId}" for run node "${node.id}" failed integrity check (${sampled.reason}).`,
			);
		}
		explicitSnapRec = rec;
		explicitSnapPreTree = sampled.treeSha;
	}

	// A write pipeline executes its run nodes inside the workflow's own pipeline worktree (never the repository root or
	// the department main-branch worktree). This check must run on every launch — including workflows whose worktree was
	// already allocated once (`wf.worktreeId === wf.id`) — because the directory can vanish while the ledger record/index
	// survives; a missing or unusable worktree fails closed instead of falling back to the main repository/department
	// directory. Outside a git repository (when no worktree was ever allocated), fall back to the main directory just
	// like `dispatchAgent`.
	const effectiveRunOwner =
		wf.owner === "boss" ? "boss" : resolveWorkflowEffectiveActor(host.team, wf);
	const runPolicyActor = effectiveRunOwner === "boss" ? wf.owner : effectiveRunOwner;
	const needsPipelineWorktree = !explicitSnapRec && (workflowNeedsPipelineWorktree(host, wf) || wf.worktreeId === wf.id);
	let allowNonGitFallback = false;
	if (needsPipelineWorktree) {
		if (wf.owner !== "boss" && wf.worktreeId !== wf.id) {
			const prospectiveCwd = worktreePath(host.cwd, wf.id, host.paths.teamName);
			const preBad = firstBlockedNonBossRunCommand(host, runPolicyActor, wf.id, prospectiveCwd, commands);
			if (preBad) {
				const reason = preBad.isCrossWorktree
					? `Run command blocked: cross-worktree write from non-boss workflow: ${clipText(redactCommandSecrets(preBad.command), 160, "…")}`
					: `Run command blocked by execution policy: ${preBad.reason}`;
				return blockRun(reason);
			}
		}
		const ensured = ensureWorkflowPipelineWorktree(host, wf);
		if (!ensured.ok) {
			const reason = `failed to allocate isolated worktree for run node "${node.id}": ${ensured.message}`;
			return blockRun(reason);
		}
		if (ensured.nonGit) {
			if (wf.worktreeId === wf.id) {
				const reason = `failed to allocate isolated worktree for run node "${node.id}": ${ensured.message ?? "not inside a git repository"}`;
				return blockRun(reason);
			}
			allowNonGitFallback = true;
		}
		if (ensured.warning) host.onWarning(ensured.warning);
		wf = ensured.wf;
		node = ownNode(wf, nodeId) ?? node;
	}
	const target = explicitSnapRec
		? {
				cwd: explicitSnapRec.path,
				targetDir: explicitSnapRec.parentPath ?? explicitSnapRec.root,
				isolated: false as const,
				baseBranch: explicitSnapRec.base,
			}
		: resolveWorkflowRunTarget(host, wf);
	if (needsPipelineWorktree && !allowNonGitFallback && !target.isolated) {
		const reason = `failed to resolve isolated worktree for run node "${node.id}"`;
		return blockRun(reason);
	}
	if (wf.owner !== "boss") {
		const bad = firstBlockedNonBossRunCommand(host, runPolicyActor, wf.id, target.cwd, commands);
		if (bad) {
			const reason = bad.isCrossWorktree
				? `Run command blocked: cross-worktree write from non-boss workflow: ${clipText(redactCommandSecrets(bad.command), 160, "…")}`
				: `Run command blocked by execution policy: ${bad.reason}`;
			return blockRun(reason);
		}
	}

	emitRunLaunchViz(host, wf, node, commands, triggerSender);
	const runStartDigest = explicitSnapPreTree ? `git:${explicitSnapPreTree}` : sampleWorkflowLiveDigest(host, wf);

	const ownerOwnWorktreesDir = wf.owner !== "boss" ? workflowOwnerOwnWorktreesDir(host, runPolicyActor) : undefined;
	const nonBossSandboxWrap =
		wf.owner !== "boss" && host.config.readonlySandbox !== false
			? target.isolated
				? (cmd: string, dir: string): string[] | undefined =>
						sandboxAvailable(dir)
							? worktreeSandboxCommand(cmd, dir, {
									projectRoot: host.cwd,
									...(ownerOwnWorktreesDir ? { ownWorktreesDir: ownerOwnWorktreesDir } : {}),
									cacheKey: runPolicyActor,
									teamName: host.paths.teamName,
								})
							: undefined
				: !allowNonGitFallback
					? (cmd: string, dir: string): string[] | undefined =>
							sandboxAvailable(dir)
								? sandboxCommand(cmd, dir, {
										projectRoot: host.cwd,
										cacheKey: runPolicyActor,
										teamName: host.paths.teamName,
									})
								: undefined
					: undefined
			: undefined;

	const runDirLabel = explicitSnapRec
		? explicitSnapRec.taskId
		: target.isolated && wf.worktreeId
			? `wt/${wf.worktreeId}`
			: relative(host.cwd, target.cwd).replace(/\\/g, "/") || "repo";
	void (async () => {
		const run = await hooks.acceptanceRunner.runChecks({
			paths: host.paths,
			taskId: key,
			version: wf.round,
			owner: wf.owner,
			cwd: target.cwd,
			dirLabel: runDirLabel,
			...(node.title ? { label: node.title } : {}),
			checks: commands,
			logTag: "gate",
			...(nonBossSandboxWrap ? { sandboxWrap: nonBossSandboxWrap } : {}),
		});
		if (run.aborted) return;
		let ok = run.ok;
		let results = run.results;
		let failReason = run.firstFailure
			? formatGateFailureDetail(run.firstFailure, "Run command failed")
			: "";
		if (ok && target.isolated && node.integration && node.integration !== "never") {
			const drift = computeIntegrationDrift({
				worktreePath: target.cwd,
				targetDir: target.targetDir,
				...(target.baseBranch ? { baseBranch: target.baseBranch } : {}),
			});
			const needsIntegration =
				node.integration === "always"
					? drift.diverged || drift.aheadCommits > 0
					: drift.overlappingFiles.length > 0 || drift.relatedModuleFiles.length > 0;
			if (needsIntegration) {
				const integ = await runIntegrationCandidateChecks({
					paths: host.paths,
					taskId: key,
					version: wf.round,
					owner: wf.owner,
					worktreePath: target.cwd,
					targetDir: target.targetDir,
					...(target.baseBranch ? { baseBranch: target.baseBranch } : {}),
					checks: commands,
					runner: hooks.acceptanceRunner,
					...(nonBossSandboxWrap ? { sandboxWrap: nonBossSandboxWrap } : {}),
				});
				if (integ.aborted) return;
				if (integ.status !== "passed") {
					ok = false;
					if (integ.results.length) results = integ.results;
					failReason =
						integ.status === "conflict"
							? `Integration trial-merge conflict on ${integ.conflictFiles?.join(", ") || "base branch"}`
							: integ.firstFailure
								? formatGateFailureDetail(integ.firstFailure, "Integration check failed")
								: integ.errorMessage || "Integration candidate check failed";
				}
			}
		}
		let runEndDigest: string | undefined;
		let explicitSnapDriftReason: string | undefined;
		if (explicitSnapRec && explicitSnapPreTree) {
			const postSnap = sampleIntegrationSnapshotTree(explicitSnapRec);
			if (postSnap.ok && postSnap.treeSha === explicitSnapPreTree) {
				runEndDigest = `git:${postSnap.treeSha}`;
				if (results.length > 0) {
					const nowAt = Date.now();
					const snapMeta = snapshotVerificationMetaOf(explicitSnapRec, wf.owner);
					for (const checkRes of results) {
						recordTaskVerification(
							host.paths,
							explicitSnapRec.taskId,
							{
								verificationId: `${wfId}/${nodeId}`,
								command: checkRes.command,
								relCwd: ".",
								fingerprint: runEndDigest,
								contentDigest: runEndDigest,
								ok: checkRes.ok,
								exitCode: checkRes.exitCode ?? null,
								durationMs: checkRes.durationMs,
								source: "host",
								verificationScope: "git_tree",
								actor: wf.owner,
								...(checkRes.summary?.length ? { summary: checkRes.summary } : {}),
								...(checkRes.errorSnippet ? { errorSnippet: checkRes.errorSnippet } : {}),
								at: nowAt,
							},
							snapMeta,
						);
					}
				}
			} else {
				explicitSnapDriftReason = postSnap.ok
					? `snapshot tree changed during check (${explicitSnapPreTree.slice(0, 12)} -> ${postSnap.treeSha.slice(0, 12)})`
					: postSnap.reason;
				runEndDigest = `drifted:${explicitSnapDriftReason}`;
				host.onWarning(
					`Workflow ${wfId}/${nodeId}: integration snapshot ${explicitSnapRec.taskId} changed during run (${explicitSnapDriftReason}); tree attestation skipped.`,
				);
			}
		} else {
			runEndDigest = sampleWorkflowLiveDigest(host, wf);
			if (runEndDigest?.startsWith("git:") && (!runStartDigest || runStartDigest === runEndDigest) && results.length > 0) {
				const wtRec = wf.worktreeId ? host.worktreeOf(wf.worktreeId) : host.worktreeOf(wf.id);
				const fp = (wtRec && existsSync(wtRec.path) ? computeWorktreeContentFingerprint(wtRec.path) : undefined) ?? runEndDigest;
				const ledgerTargetId = wf.worktreeId ?? wf.id;
				const nowAt = Date.now();
				for (const checkRes of results) {
					recordTaskVerification(host.paths, ledgerTargetId, {
						verificationId: `${wfId}/${nodeId}`,
						command: checkRes.command,
						relCwd: ".",
						fingerprint: fp,
						contentDigest: runEndDigest,
						ok: checkRes.ok,
						exitCode: checkRes.exitCode ?? null,
						durationMs: checkRes.durationMs,
						source: "host",
						verificationScope: "git_tree",
						actor: wf.owner,
						...(checkRes.summary?.length ? { summary: checkRes.summary } : {}),
						...(checkRes.errorSnippet ? { errorSnippet: checkRes.errorSnippet } : {}),
						at: nowAt,
					});
				}
			}
		}
		await applyRunOutcome(host, hooks, wfId, nodeId, activation, (n, liveWf, now) => {
			n.verdict = ok ? "pass" : "fail";
			n.state = ok ? "passed" : "failed";
			n.evaluatedVersion = liveWf.round;
			n.gateResults = results;
			n.outputSummary = explicitSnapDriftReason
				? `${formatGateSummary(results)} [snapshot drifted: ${explicitSnapDriftReason}]`
				: formatGateSummary(results);
			if (runStartDigest && runEndDigest && runStartDigest !== runEndDigest) {
				n.artifactStaleOnComplete = true;
				delete n.artifactDigest;
				delete n.artifactRev;
			} else if (runEndDigest && runEndDigest.startsWith("git:")) {
				if (explicitSnapRec) {
					n.artifactDigest = runEndDigest;
					delete n.artifactStaleOnComplete;
				} else {
					const rev = recordWorkflowContentRevision(liveWf, runEndDigest, now);
					n.artifactDigest = runEndDigest;
					if (rev !== undefined) n.artifactRev = rev;
					delete n.artifactStaleOnComplete;
				}
			} else if (runEndDigest) {
				const rev = recordWorkflowContentRevision(liveWf, runEndDigest, now);
				n.artifactDigest = runEndDigest;
				if (rev !== undefined) n.artifactRev = rev;
				delete n.artifactStaleOnComplete;
			} else {
				delete n.artifactDigest;
				delete n.artifactRev;
				delete n.artifactStaleOnComplete;
			}
			return ok ? undefined : failReason || "Run command failed.";
		});
	})().catch((error) => {
		appendCrashLog({
			source: "workflow-run",
			cwd: host.cwd,
			summary: `workflow run error for ${wfId}/${nodeId}: ${(error as Error).message}`,
			error,
		});
	});
	return {};
}

async function applyRunOutcome(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	wfId: string,
	nodeId: string,
	activation: number,
	apply: (node: GraphNodeRecord, wf: GraphWorkflowRecord, now: number) => string | undefined,
): Promise<void> {
	const wfHistoryMap = buildWfHistoryMap(host);
	const taskHistoryMap = buildTaskHistoryMap(host);
	const now = Date.now();
	const fx = newEffects();
	const applied = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		const wf = ownWorkflow(ledger, wfId);
		if (!wf) return undefined;
		const ctx = createTransitionCtx(host, ledger, wfHistoryMap, taskHistoryMap, now);
		const res = applyRunOutcomeInLock(ctx, wf, nodeId, activation, apply, fx);
		if (!res) return undefined;
		markDirty();
		return res;
	});
	if (!applied) return;
	const recipient = resolveWorkflowNotificationRecipient(host, {
		owner: applied.owner,
		ownerDepartment: ownWorkflow(readWorkflowLedgerStrict(host.paths), wfId)?.ownerDepartment ?? "",
	});
	const hadBarrier = host.waitBarriers.has(recipient);
	const afterRunCheckStalls = (): void => {
		const liveAfter = ownWorkflow(readWorkflowLedgerStrict(host.paths), wfId);
		const wfSettledNow = !liveAfter || liveAfter.status !== "running";
		const stillBuffered = hadBarrier && host.waitBarriers.has(recipient);
		const justWoken = wfSettledNow && !stillBuffered ? new Set([recipient]) : undefined;
		host.checkWaitStalls(justWoken);
	};
	host.markWorkflowEffectInFlight?.(wfId, applied.owner, true);
	try {
		const verdictTag = applied.ok ? "PASS" : "FAIL";
		if (fx.dispatch.length > 0) {
			const gateVizSource = {
				from: "system",
				fromLabel: "⚙ ordon",
				summaryPrefix: `[${applied.id}/${nodeId} ${verdictTag}] `,
			};
			const res = await executeEffects(host, hooks, wfId, fx, { vizSource: gateVizSource });
			if (res.dispatchedCount === 0) {
				emitRunOutcomeViz(host, applied, nodeId, applied.ok, applied.detail);
			}
			return;
		}
		emitRunOutcomeViz(host, applied, nodeId, applied.ok, applied.detail);
		await executeEffects(host, hooks, wfId, fx);
	} finally {
		host.markWorkflowEffectInFlight?.(wfId, applied.owner, false);
		afterRunCheckStalls();
	}
}

/** Notify any other running workflows that depend on `sourceWfId` as an external upstream edge source. */
export async function triggerDownstreamWorkflows(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	sourceWfId: string,
): Promise<void> {
	const ledgerRead = readWorkflowLedgerDegraded(host.paths);
	if (!ledgerRead.ok) return;
	const ledger = ledgerRead.ledger;
	const dependents = Object.values(ledger.workflows)
		.filter((wf) => wf.status === "running" && wf.edges.some((e) => e.from === sourceWfId && !ownNode(wf, e.from)))
		.map((wf) => wf.id);
	if (dependents.length === 0) return;
	const wfHistoryMap = buildWfHistoryMap(host);
	const taskHistoryMap = buildTaskHistoryMap(host);
	const now = Date.now();
	for (const depId of dependents) {
		const fx = newEffects();
		const changed = mutateWorkflowLedger(host.paths, (next, markDirty) => {
			const wf = ownWorkflow(next, depId);
			if (!wf || wf.status !== "running") return false;
			const ctx = createTransitionCtx(host, next, wfHistoryMap, taskHistoryMap, now);
			if (!advanceInLock(ctx, wf, fx)) return false;
			markDirty();
			return true;
		});
		if (changed) await executeEffects(host, hooks, depId, fx);
	}
}

export async function executeEffects(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	wfId: string,
	fx: Effects,
	options: {
		inline?: boolean;
		actor?: string;
		actorGeneration?: number;
		vizSource?: { from: string; fromLabel: string; summaryPrefix?: string };
		sharedHistory?: {
			wfHistoryMap: ReturnType<typeof buildWfHistoryMap>;
			taskHistoryMap: ReturnType<typeof buildTaskHistoryMap>;
		};
		deferredPostBinds?: DeferredPostBindEntry[];
		deferOnChange?: boolean;
	} = {},
): Promise<{ notes: string[]; warnings: string[]; parallelNotes: string[]; dispatchedCount: number }> {
	for (const id of fx.abortRuns) hooks.acceptanceRunner.cancel(runKey(wfId, id));
	const cancelFailures: Array<{ nodeId: string; taskId: string; reason: string }> = [];
	for (const item of fx.cancelTasks) {
		const cancelled = await cancelLoopReentryTask(host, hooks, wfId, item.nodeId, item.taskId, options);
		if (!cancelled.ok) cancelFailures.push({ ...item, reason: cancelled.reason ?? "cancellation refused" });
	}
	const blocked = [...fx.blocked];
	const warnings: string[] = [];
	const parallelNotes: string[] = [];
	let dispatchedCount = 0;
	if (cancelFailures.length > 0) {
		// Fail closed: an in-flight loop task could not be cancelled (e.g. still running in another live front-end
		// session). Do not dispatch the new activation on top of it; roll the queued activations back and block the
		// affected node so the workflow stays visible, the old task id stays tracked in node.historyTaskIds for a
		// later finish_wf(cancelled), and the worktree is never dropped while the old task is still live.
		const failureReason = `Loop re-entry aborted: could not cancel in-flight task(s) ${cancelFailures.map((f) => `${f.taskId} (${f.reason})`).join("; ")}`;
		const abortedActivations = new Set<string>([
			...fx.dispatch.map((d) => d.nodeId),
			...fx.runs.map((r) => r.nodeId),
		]);
		mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
			const wf = ownWorkflow(ledger, wfId);
			if (!wf || wf.status !== "running") return;
			let dirty = false;
			for (const nodeId of abortedActivations) {
				const n = ownNode(wf, nodeId);
				if (!n || n.state !== "running" || n.taskId) continue;
				n.state = "waiting";
				delete n.pausedDispatch;
				n.activations = Math.max(0, n.activations - 1);
				n.updatedAt = Date.now();
				dirty = true;
			}
			for (const f of cancelFailures) {
				const n = ownNode(wf, f.nodeId);
				if (!n) continue;
				n.state = "blocked";
				delete n.pausedDispatch;
				n.blockReason = failureReason;
				n.updatedAt = Date.now();
				dirty = true;
			}
			if (dirty) markDirty();
		});
		for (const f of cancelFailures) blocked.push({ nodeId: f.nodeId, reason: failureReason });
	} else if (host.isPaused) {
		// While paused, never allocate new worktrees, launch `{ run }` gates, dispatch new agent turns, or push
		// sibling/rework chatter. Mark any newly runnable agent nodes so `/ordon resume` dispatches them instead of
		// treating them as crash ghosts; cleanup (`abortRuns`, `cancelTasks`, `cleanupSnapshotIds`) and quiescence
		// settlement still run below.
		for (const item of fx.dispatch) {
			deferAgentDispatchForPause(host, wfId, item);
		}
	} else {
		// Allocate the pipeline worktree before starting run nodes or dispatching write steps so every effect of this
		// batch resolves the same workflow worktree. Pure read-only steps of a write pipeline stay lazy (no worktree
		// until a run node or write step actually needs it), and a failure is handled per node by launchRun / dispatchAgent.
		if (fx.runs.length > 0 || fx.dispatch.length > 0) {
			const wf = ownWorkflow(readWorkflowLedgerStrict(host.paths), wfId);
			if (wf && wf.status === "running") {
				const hasNonSnapshotRun = fx.runs.some((run) => {
					const node = ownNode(wf, run.nodeId);
					return Boolean(node && !node.snapshotId);
				});
				const needsWorktreeNow =
					(hasNonSnapshotRun && (workflowNeedsPipelineWorktree(host, wf) || wf.worktreeId === wf.id)) ||
					fx.dispatch.some((item) => {
						const node = ownNode(wf, item.nodeId);
						return Boolean(node && nodeUsesPipelineWorktree(host, node, wf));
					});
				if (needsWorktreeNow) {
					const ensured = ensureWorkflowPipelineWorktree(host, wf);
					if (ensured.ok && ensured.warning) host.onWarning(ensured.warning);
				}
			}
		}
		for (const run of fx.runs) {
			const launched = launchRun(host, hooks, wfId, run.nodeId, run.triggerSender);
			if (launched.failure) blocked.push(launched.failure);
		}
		if (fx.dispatch.length <= 1) {
			for (const item of fx.dispatch) {
				const dispatched = await dispatchAgent(host, hooks, wfId, item, options);
				if (dispatched.failure) blocked.push(dispatched.failure);
				else if (!host.isPaused) dispatchedCount += 1;
				if (dispatched.warnings?.length) warnings.push(...dispatched.warnings);
				if (dispatched.parallelNotes?.length) parallelNotes.push(...dispatched.parallelNotes);
			}
		} else {
			const DISPATCH_BATCH_CONCURRENCY = 8;
			const dispatchedResults: Array<Awaited<ReturnType<typeof dispatchAgent>>> = new Array(fx.dispatch.length);
			const localPostBinds = options.deferredPostBinds ? undefined : ([] as DeferredPostBindEntry[]);
			const batchDispatchOptions = localPostBinds
				? { ...options, deferredPostBinds: localPostBinds }
				: options;
			let nextIdx = 0;
			const workerCount = Math.min(DISPATCH_BATCH_CONCURRENCY, fx.dispatch.length);
			await Promise.all(
				Array.from({ length: workerCount }, async () => {
					while (nextIdx < fx.dispatch.length) {
						const idx = nextIdx;
						nextIdx += 1;
						dispatchedResults[idx] = await dispatchAgent(host, hooks, wfId, fx.dispatch[idx]!, batchDispatchOptions);
					}
				}),
			);
			if (localPostBinds && localPostBinds.length > 0) {
				await flushDeferredPostBinds(host, localPostBinds);
			}
			for (const dispatched of dispatchedResults) {
				if (!dispatched) continue;
				if (dispatched.failure) blocked.push(dispatched.failure);
				else if (!host.isPaused) dispatchedCount += 1;
				if (dispatched.warnings?.length) warnings.push(...dispatched.warnings);
				if (dispatched.parallelNotes?.length) parallelNotes.push(...dispatched.parallelNotes);
			}
		}
		for (const item of fx.siblingNotices) {
			if (host.isPaused) break;
			const liveWf = ownWorkflow(readWorkflowLedgerStrict(host.paths), wfId);
			if (!liveWf || liveWf.status !== "running") continue;
			let recipient: string | undefined;
			if (item.draining) {
				const drainHit = item.taskId
					? liveWf.drainingTasks?.find((d) => d.taskId === item.taskId)
					: undefined;
				if (!drainHit) continue;
				recipient = drainHit.member ?? item.member;
			} else {
				const liveSib = ownNode(liveWf, item.nodeId);
				if (!liveSib || liveSib.state !== "running") continue;
				if (item.taskId && liveSib.taskId && liveSib.taskId !== item.taskId) continue;
				recipient = liveSib.assignedMember ?? item.member;
			}
			if (!recipient) continue;
			const notice = formatSiblingFailureNotice(wfId, item);
			void host.pool.say(recipient, notice, { spawn: false }).catch(() => {});
		}
		for (const item of fx.lateDrainFeedback) {
			if (host.isPaused) break;
			const liveWf = ownWorkflow(readWorkflowLedgerStrict(host.paths), wfId);
			const card = formatLateDrainFeedbackCard(host, wfId, liveWf, item);
			if (item.liveReworkTaskId) {
				const liveRow = host.assignedTasks.get(item.liveReworkTaskId);
				if (liveRow?.waitingPool && liveRow.brief) {
					try {
						host.mutateAssignedTasks((tasks, markDirty) => {
							const cur = tasks.get(item.liveReworkTaskId!);
							if (!cur || !cur.waitingPool || !cur.brief) return;
							cur.brief = {
								...cur.brief,
								context: cur.brief.context ? `${cur.brief.context}\n\n${card}` : card,
							};
							markDirty();
						});
					} catch {
						// Best-effort pool-brief enrichment; wf.notes already holds the durable note.
					}
				}
			}
			const liveRework = liveWf ? ownNode(liveWf, item.reworkTargetNodeId) : undefined;
			const targetExecutor =
				(liveRework?.state === "running" ? liveRework.assignedMember : undefined) ?? item.liveExecutor;
			if (targetExecutor) {
				void host.pool.say(targetExecutor, card, { spawn: false }).catch(() => {});
				const revTag =
					formatContentRev(item.sourceRev) ??
					(item.sourceCommit ? item.sourceCommit.slice(0, 8) : "snapshot");
				host.emitViz({
					kind: "message",
					from: item.fromMember ?? "system",
					fromLabel: item.fromLabel,
					to: targetExecutor,
					toLabel: host.codenameOf(targetExecutor),
					messageKind: "talk",
					taskId: wfId,
					summary: `[${wfId}/${item.fromNodeId} @${revTag} -> ${item.reworkTargetNodeId}] ${clipText(redactCommandSecrets(item.summary || "late review"), 72, "…")}`,
				});
			}
		}
	}
	if (fx.cleanupSnapshotIds.length > 0) {
		await cleanupWorkflowDrainSnapshots(host, wfId, fx.cleanupSnapshotIds);
	}
	const inlineNotes: string[] = [];
	if (warnings.length > 0) {
		inlineNotes.push(`[Potential write overlap]\n${warnings.map((w) => `- ${w}`).join("\n")}`);
	}
	if (parallelNotes.length > 0) {
		inlineNotes.push(`[Same-file parallel (disjoint symbols)]\n${parallelNotes.map((n) => `- ${n}`).join("\n")}`);
	}
	const settled = settleQuiescence(host, wfId, blocked, options);
	if (settled.inlineNote) inlineNotes.push(settled.inlineNote);
	if (settled.cancelledSnapshot) {
		const cancelled = settled.cancelledSnapshot;
		const reason = settled.cancelledReason ?? "workflow cancelled";
		if (cancelled.worktreeId && host.worktreeOf(cancelled.worktreeId)) {
			const dropped = await host.settleWorktree(cancelled.worktreeId, "drop", { force: true });
			if (!dropped.ok) {
				// Fail closed: a cancelled workflow whose worktree could not be cleaned up must not be archived (archiving
				// removes it from the ledger and releases its worktree ownership guard, stranding the uncleaned worktree).
				// Put it back to awaiting_settlement with its worktree record intact so the cancel can be retried.
				mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
					const live = ownWorkflow(ledger, cancelled.id);
					if (!live) return;
					live.status = "awaiting_settlement";
					live.updatedAt = Date.now();
					markDirty();
				});
				const warning = `workflow ${cancelled.id} was cancelled but its worktree cleanup failed: ${dropped.message}`;
				host.onWarning(warning);
				warnings.push(warning);
				const card = [
					`[WF CANCEL INCOMPLETE] ${cancelled.id}${cancelled.name ? ` · ${cancelled.name}` : ""}`,
					`Reason: ${clipText(redactCommandSecrets(reason), 500, "…")}`,
					`Worktree cleanup failed: ${clipText(redactCommandSecrets(dropped.message), 300, "…")}`,
					`The workflow stays awaiting_settlement with its worktree record; retry finish_wf({ wfId: "${cancelled.id}", outcome: "cancelled" }) after the blocking condition clears.`,
				].join("\n");
				if (options.inline) inlineNotes.push(card);
				else notifyWorkflowOwner(host, hooks, { ...cancelled, status: "awaiting_settlement" }, card, { urgent: false, eventType: "delivery" });
				hooks.onChange();
				return { notes: inlineNotes, warnings, parallelNotes, dispatchedCount };
			}
		}
		const archived = archiveWorkflow(host, cancelled, "cancelled", { reason });
		const cardBase = formatCancelledCard(host, cancelled, reason);
		const card = archived.ok
			? cardBase
			: `${cardBase}\n[archive pending] ${clipText(redactCommandSecrets(archived.message), 240, "…")} (the workflow stays cancelled in the ledger; retry finish_wf or restart to reconcile the archive)`;
		if (!archived.ok) {
			const warning = `workflow ${cancelled.id} was cancelled but its archive could not be written: ${archived.message}`;
			host.onWarning(warning);
			warnings.push(warning);
		}
		// State-Before-Notify: finish downstream wakeups, temporary member/department release, pool re-allocation,
		// and stale-notification eviction BEFORE emitting the owner notification so its attached `[Capacity]`/`[ORG]`/`[READY]`
		// footer reflects the settled post-transition state.
		const tempNotes = await finishArchivedWorkflowCloseout(host, hooks, cancelled, cancelled.owner);
		if (options.inline) {
			inlineNotes.push(card);
			if (tempNotes.length > 0) inlineNotes.push(...tempNotes);
		} else {
			const finalCard = tempNotes.length > 0 ? `${card}\n${tempNotes.join("\n")}` : card;
			notifyWorkflowOwner(host, hooks, cancelled, finalCard, { urgent: false, eventType: "delivery" });
		}
	} else if (settled.completedSnapshot) {
		// State-Before-Notify for auto-completed read-only / no-worktree workflows.
		const tempNotes = await finishArchivedWorkflowCloseout(
			host,
			hooks,
			settled.completedSnapshot,
			settled.completedSnapshot.owner,
		);
		if (options.inline) {
			if (tempNotes.length > 0) inlineNotes.push(...tempNotes);
		} else if (settled.pendingNotification) {
			const finalCard =
				tempNotes.length > 0
					? `${settled.pendingNotification.card}\n${tempNotes.join("\n")}`
					: settled.pendingNotification.card;
			notifyWorkflowOwner(host, hooks, settled.pendingNotification.snapshot, finalCard, {
				urgent: settled.pendingNotification.urgent,
				eventType: settled.pendingNotification.eventType,
			});
		}
	} else {
		// State-Before-Notify for `awaiting_settlement` and `blocked`: wake downstream workflows and drain
		// participant pools before rendering the notification footer.
		if (settled.triggerWfId) {
			await triggerDownstreamWorkflows(host, hooks, settled.triggerWfId);
		}
		if (settled.pendingNotification) {
			for (const poolName of workflowParticipantPools(host, settled.pendingNotification.snapshot)) {
				await host.onPoolTaskSettled(poolName).catch(() => {});
			}
			notifyWorkflowOwner(host, hooks, settled.pendingNotification.snapshot, settled.pendingNotification.card, {
				urgent: settled.pendingNotification.urgent,
				eventType: settled.pendingNotification.eventType,
			});
		}
	}
	if (!options.deferOnChange) hooks.onChange();
	return { notes: inlineNotes, warnings, parallelNotes, dispatchedCount };
}

export function settleQuiescence(
	host: RuntimeHost,
	wfId: string,
	freshBlocked: Array<{ nodeId: string; reason: string }>,
	options: { inline?: boolean },
): {
	inlineNote?: string;
	pendingNotification?: {
		snapshot: GraphWorkflowRecord;
		card: string;
		urgent: boolean;
		eventType: "delivery" | "blocker";
	};
	triggerWfId?: string;
	completedSnapshot?: GraphWorkflowRecord;
	cancelledSnapshot?: GraphWorkflowRecord;
	cancelledReason?: string;
} {
	// Pre-sample history maps and worktree records (including directory existence) BEFORE entering
	// `mutateWorkflowLedger` so quiescence checks never scan workflow/task JSONL histories, touch
	// `existsSync`, or invoke `git worktree list` while holding the 500ms `state.sqlite` lock.
	const preLedger = readWorkflowLedgerStrict(host.paths);
	const preWf = ownWorkflow(preLedger, wfId);
	if (!preWf || preWf.status !== "running") return {};
	if (freshBlocked.length === 0 && !isWorkflowQuiescent(preWf)) return {};
	const hasUnresolvedExternal = preWf.edges.some(
		(e) => !ownNode(preWf, e.from) && (ownEdgeStateOf(preWf, e.id)?.token ?? "none") === "none",
	);
	const preWfHist = hasUnresolvedExternal ? buildWfHistoryMap(host) : undefined;
	const preTaskHist = hasUnresolvedExternal ? buildTaskHistoryMap(host) : undefined;
	const preWorktreeById = new Map<string, PreSampledWorktreeStatus | undefined>();
	const toWorktreeStatus = (found: WorktreeRecord | undefined): PreSampledWorktreeStatus | undefined => {
		if (!found) return undefined;
		const nonDept = !isDepartmentWorktree(found);
		const pathExists = nonDept && existsSync(found.path);
		return {
			taskId: found.taskId,
			isLiveNonDept: nonDept && pathExists,
			isLivePipelineCandidate: nonDept && !isScratchWorktree(found) && !isSnapshotWorktree(found) && pathExists,
		};
	};
	const lookupWorktree = (id: string): PreSampledWorktreeStatus | undefined => {
		if (preWorktreeById.has(id)) return preWorktreeById.get(id);
		const status = toWorktreeStatus(host.worktreeOf(id));
		preWorktreeById.set(id, status);
		return status;
	};
	if (preWf.worktreeId) {
		lookupWorktree(preWf.worktreeId);
	} else {
		for (const n of Object.values(preWf.nodes)) {
			if (n.taskId) lookupWorktree(n.taskId);
			if (n.historyTaskIds) {
				for (const hid of n.historyTaskIds) lookupWorktree(hid);
			}
		}
	}

	const out = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		const wf = ownWorkflow(ledger, wfId);
		if (!wf || wf.status !== "running") return undefined;
		const pendingExternal = hasPendingExternal(host, wf, {
			liveLedger: ledger,
			wfHist: preWfHist,
			taskHist: preTaskHist,
		});
		const decision = settleQuiescenceInLock(wf, {
			now: Date.now(),
			hasPendingExternal: pendingExternal,
			freshBlocked,
			lookupWorktree,
			isNonReadOnlyManager: (n) => nodeIsNonReadOnlyManager(host, n),
		});
		if (!decision) return undefined;
		markDirty();
		return decision;
	});

	if (!out) return {};

	if (out.kind === "blocked") {
		const card = formatBlockedCard(host, out.snapshot, out.blockedNode, out.reason);
		if (options.inline) return { inlineNote: card, triggerWfId: out.snapshot.id };
		return {
			triggerWfId: out.snapshot.id,
			pendingNotification: { snapshot: out.snapshot, card, urgent: true, eventType: "blocker" },
		};
	}

	if (out.kind === "cancelled") {
		// Worktree drop is async, so archive/notify/downstream wake-up run in executeEffects after the drop attempt.
		return { cancelledSnapshot: out.snapshot, cancelledReason: out.reason };
	}

	if (out.kind === "awaiting_settlement") {
		const card = formatCompletedOrSettlementCard(host, out.snapshot, true);
		if (options.inline) return { inlineNote: card, triggerWfId: out.snapshot.id };
		return {
			triggerWfId: out.snapshot.id,
			pendingNotification: { snapshot: out.snapshot, card, urgent: false, eventType: "delivery" },
		};
	}

	// kind === "completed" (auto-archived pure read-only / no-worktree workflow)
	const cardBase = formatCompletedOrSettlementCard(host, out.snapshot, false);
	const archived = archiveWorkflow(host, out.snapshot, "completed");
	const card = archived.ok
		? cardBase
		: `${cardBase}\n[archive pending] ${clipText(redactCommandSecrets(archived.message), 240, "…")} (the workflow stays completed in the ledger; retry finish_wf or restart to reconcile the archive)`;
	if (!archived.ok) {
		host.onWarning(`workflow ${out.snapshot.id} completed but its archive could not be written: ${archived.message}`);
	}
	if (options.inline) return { inlineNote: card, triggerWfId: out.snapshot.id, completedSnapshot: out.snapshot };
	return {
		triggerWfId: out.snapshot.id,
		completedSnapshot: out.snapshot,
		pendingNotification: { snapshot: out.snapshot, card, urgent: false, eventType: "delivery" },
	};
}

// ---------------------------------------------------------------------------
// Runtime event hooks
// ---------------------------------------------------------------------------

/**
 * Called by `submission.ts` whenever a step task bound to a workflow node calls `deliver`.
 * Returns `{ suppressDefaultReceipt: true }` when the workflow engine owns the notification lifecycle.
 */
export function onWorkflowTaskDeliveredForHost(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	input: WorkflowDeliveryInput,
): WorkflowDeliveryOutcome {
	const summaryLine = clipText(redactCommandSecrets(input.summary || input.body), MAX_UPSTREAM_SUMMARY_CHARS, "…");
	const beforeRead = readWorkflowLedgerDegraded(host.paths);
	if (!beforeRead.ok) return { suppressDefaultReceipt: false };
	const before = ownWorkflow(beforeRead.ledger, input.workflowId);
	const nodeBefore = before ? ownNode(before, input.workflowNodeId) : undefined;
	const isDrainingTask = Boolean(
		before && before.status === "running" && before.drainingTasks?.some((d) => d.taskId === input.taskId),
	);
	if (
		!before ||
		before.status !== "running" ||
		(!isDrainingTask &&
			(!nodeBefore ||
				nodeBefore.kind !== "agent" ||
				nodeBefore.historyTaskIds?.includes(input.taskId) ||
				(nodeBefore.taskId !== undefined && nodeBefore.taskId !== input.taskId)))
	) {
		return { suppressDefaultReceipt: false };
	}
	const wfHistoryMap = buildWfHistoryMap(host);
	const taskHistoryMap = buildTaskHistoryMap(host);
	const now = Date.now();
	// Sample the live content digest BEFORE entering `mutateWorkflowLedger` so git subprocesses and SHA-256 scans
	// never execute inside the 500ms `state.sqlite` lock (for non-Git write nodes, include the new deliverablePath
	// in the pre-lock view so artifact hashing matches the post-update node record identically).
	const digestView: GraphWorkflowRecord =
		!isDrainingTask && nodeBefore && input.deliverablePath && nodeBefore.outputPath !== input.deliverablePath
			? {
					...before,
					nodes: {
						...before.nodes,
						[input.workflowNodeId]: { ...nodeBefore, outputPath: input.deliverablePath },
					},
				}
			: before;
	let preEndDigest: string | undefined;
	let explicitSnapDriftReason: string | undefined;
	if (!isDrainingTask && nodeBefore?.readOnly && nodeBefore.snapshotId) {
		const snapRec = host.worktreeOf(nodeBefore.snapshotId);
		if (!snapRec || !isSnapshotWorktree(snapRec) || !snapRec.snapshotMeta) {
			explicitSnapDriftReason = `integration snapshot "${nodeBefore.snapshotId}" vanished during review`;
			preEndDigest = `drifted:${explicitSnapDriftReason}`;
		} else {
			const sampled = sampleIntegrationSnapshotTree(snapRec);
			if (sampled.ok) {
				preEndDigest = `git:${sampled.treeSha}`;
				if (nodeBefore.startArtifactDigest && nodeBefore.startArtifactDigest !== preEndDigest) {
					explicitSnapDriftReason = `snapshot tree changed during review (${nodeBefore.startArtifactDigest.slice(4, 16)} -> ${sampled.treeSha.slice(0, 12)})`;
				}
			} else {
				explicitSnapDriftReason = sampled.reason;
				preEndDigest = `drifted:${sampled.reason}`;
			}
		}
	} else if (!isDrainingTask && workflowHasMutableContent(digestView)) {
		preEndDigest = sampleWorkflowLiveDigest(host, digestView);
	}
	const preWorkspace =
		!isDrainingTask && nodeBefore && !nodeBefore.readOnly
			? sampleNodeWorkspaceRef(host, before, input.sender.name)
			: undefined;
	const safeBrief = input.deliverableBrief ? sanitizeDeliverableDecisionBrief(input.deliverableBrief) : undefined;
	const fx = newEffects();
	const routed = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		const wf = ownWorkflow(ledger, input.workflowId);
		if (!wf) return "ignore" as const;
		const ctx = createTransitionCtx(host, ledger, wfHistoryMap, taskHistoryMap, now);
		const res = applyTaskDeliveredInLock(
			ctx,
			wf,
			{
				taskId: input.taskId,
				workflowNodeId: input.workflowNodeId,
				senderName: input.sender.name,
				senderLabel: input.senderLabel,
				deliverableVersion: input.deliverableVersion,
				summaryLine,
				summary: input.summary,
				body: input.body,
				...(input.deliverablePath ? { deliverablePath: input.deliverablePath } : {}),
				...(input.explicitVerdict ? { explicitVerdict: input.explicitVerdict } : {}),
				...(input.outputData ? { outputData: input.outputData } : {}),
				...(input.selfVerifySummary ? { selfVerifySummary: input.selfVerifySummary } : {}),
				...(input.risksCount !== undefined ? { risksCount: input.risksCount } : {}),
				...(safeBrief ? { safeBrief } : {}),
				...(preEndDigest ? { preEndDigest } : {}),
				...(preWorkspace ? { preWorkspace } : {}),
				recordPoolRoute: (liveWf, node, senderName) => {
					const deliveredPool = node.target
						? resolvePoolInScope(host.team, node.target, liveWf.ownerDepartment)
						: undefined;
					if (deliveredPool) {
						recordWorkflowPoolRoute(liveWf, deliveredPool.name, node.id, senderName);
					}
				},
			},
			fx,
		);
		if (res !== "ignore") markDirty();
		return res;
	});
	if (typeof routed !== "object" || routed.status !== "routed") return { suppressDefaultReceipt: false };
	if (!isDrainingTask && nodeBefore?.readOnly && nodeBefore.snapshotId && routed.artifactStaleOnComplete) {
		host.onWarning(
			`Workflow ${input.workflowId}/${input.workflowNodeId}: integration snapshot ${nodeBefore.snapshotId} drifted during review (${explicitSnapDriftReason ?? "tree digest changed"}); tree attestation skipped.`,
		);
	}
	if (
		!isDrainingTask &&
		nodeBefore?.readOnly &&
		(routed.verdict === "pass" || routed.verdict === "fail") &&
		routed.artifactDigest?.startsWith("git:")
	) {
		const reviewEntry = {
			verificationId: `${input.workflowId}/${input.workflowNodeId}`,
			command: `review: ${clipText(summaryLine || routed.verdict, 120, "…")}`,
			normalizedCommand: `review:${input.workflowId}/${input.workflowNodeId}`,
			relCwd: ".",
			fingerprint: routed.artifactDigest,
			contentDigest: routed.artifactDigest,
			ok: routed.verdict === "pass",
			exitCode: routed.verdict === "pass" ? 0 : 1,
			durationMs: 0,
			source: "reviewer" as const,
			verificationScope: "git_tree" as const,
			actor: input.sender.name,
			at: now,
		};
		if (nodeBefore.snapshotId) {
			const snapRec = host.worktreeOf(nodeBefore.snapshotId);
			if (snapRec && isSnapshotWorktree(snapRec) && snapRec.snapshotMeta?.treeSha) {
				recordTaskVerification(
					host.paths,
					snapRec.taskId,
					reviewEntry,
					snapshotVerificationMetaOf(snapRec, routed.wf.owner),
				);
			}
		} else {
			const attestationTargetId = routed.worktreeId ?? input.workflowId;
			recordTaskVerification(host.paths, attestationTargetId, reviewEntry);
			if (nodeBefore.snapshotWorktreeId && nodeBefore.snapshotWorktreeId !== attestationTargetId) {
				const snapRec = host.worktreeOf(nodeBefore.snapshotWorktreeId);
				if (snapRec && isSnapshotWorktree(snapRec) && snapRec.snapshotMeta?.treeSha) {
					recordTaskVerification(
						host.paths,
						snapRec.taskId,
						reviewEntry,
						snapshotVerificationMetaOf(snapRec, routed.wf.owner),
					);
				}
			}
		}
	}
	const effectOwner = routed.wf.owner;
	const senderDept = input.sender.department || undefined;
	const senderInfo = {
		name: input.sender.name,
		label: input.senderLabel,
		...(senderDept ? { department: senderDept } : {}),
	};
	const deliveryText = input.summary || input.body;
	const hasDownstreamDispatch = fx.dispatch.length > 0;
	const hasDownstreamRun = fx.runs.length > 0;
	const handoffVizSource = hasDownstreamDispatch
		? {
				from: input.sender.name,
				fromLabel: input.senderLabel,
				summaryPrefix: routed.handoffTo
					? `[${routed.wf.id}/${input.workflowNodeId} HANDOFF] `
					: `[${routed.wf.id}/${input.workflowNodeId}${routed.verdict ? ` ${routed.verdict.toUpperCase()}` : ""}] `,
			}
		: undefined;
	if (!hasDownstreamDispatch && !hasDownstreamRun) {
		// Terminal step, 1-node workflow (including pool tasks), or join branch waiting on siblings:
		// record the member's upward delivery on the timeline BEFORE executeEffects (so any temporary auto-release follows it).
		emitAgentDeliveryViz(host, routed.wf, input.workflowNodeId, senderInfo, input.taskId, deliveryText, routed.verdict);
	}
	host.markWorkflowEffectInFlight?.(input.workflowId, effectOwner, true);
	void executeEffects(host, hooks, input.workflowId, fx, handoffVizSource ? { vizSource: handoffVizSource } : {})
		.then((res) => {
			if (hasDownstreamDispatch && res.dispatchedCount === 0 && !hasDownstreamRun) {
				emitAgentDeliveryViz(host, routed.wf, input.workflowNodeId, senderInfo, input.taskId, deliveryText, routed.verdict);
			}
		})
		.catch((error) => {
			appendCrashLog({
				source: "workflow-advance",
				cwd: host.cwd,
				summary: `workflow advance error for ${input.workflowId}: ${(error as Error).message}`,
				error,
			});
		})
		.finally(() => {
			host.markWorkflowEffectInFlight?.(input.workflowId, effectOwner, false);
		});
	return { suppressDefaultReceipt: true };
}

/**
 * Called by `execution.ts` when a workflow step turn ends with an error or without calling `deliver`:
 * blocks the node cleanly so the workflow returns `[WF BLOCKED]` instead of hanging silently.
 */
export function onWorkflowTaskFailedForHost(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	input: {
		taskId: string;
		workflowId: string;
		workflowNodeId: string;
		reason: string;
		fallbackText?: string;
		reportPath?: string;
		senderName?: string;
	},
): boolean {
	const wf = ownWorkflow(readWorkflowLedgerStrict(host.paths), input.workflowId);
	const node = wf ? ownNode(wf, input.workflowNodeId) : undefined;
	const isDrainingTask = Boolean(
		wf && wf.status === "running" && wf.drainingTasks?.some((d) => d.taskId === input.taskId),
	);
	if (
		!wf ||
		wf.status !== "running" ||
		(!isDrainingTask && (!node || node.state !== "running" || node.taskId !== input.taskId))
	) {
		return false;
	}
	const isPendingHandoff = Boolean(!isDrainingTask && node && node.pendingHandoff?.fromTaskId === input.taskId);
	let preEndDigest: string | undefined;
	if (isPendingHandoff && node) {
		const sender = input.senderName ?? node.assignedMember ?? "member";
		if (wf.worktreeId && !node.readOnly) {
			checkpointSharedWorktreeForStep({
				host,
				worktreeId: wf.worktreeId,
				workflowId: wf.id,
				workflowNodeId: node.id,
				workflowNodeKind: "work",
				taskId: input.taskId,
				senderName: sender,
				readOnly: false,
			});
		}
		if (workflowHasMutableContent(wf)) {
			preEndDigest = sampleWorkflowLiveDigest(host, wf);
		}
	}
	const wfHistoryMap = buildWfHistoryMap(host);
	const taskHistoryMap = buildTaskHistoryMap(host);
	const fx = newEffects();
	const failedOut = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		const liveWf = ownWorkflow(ledger, input.workflowId);
		if (!liveWf) return undefined;
		const sender = input.senderName ?? ownNode(liveWf, input.workflowNodeId)?.assignedMember;
		const now = Date.now();
		const res = applyTaskFailedInLock(
			liveWf,
			{
				...input,
				...(sender ? { senderLabel: host.codenameOf(sender) } : {}),
				...(preEndDigest ? { preEndDigest } : {}),
			},
			fx,
			now,
			createTransitionCtx(host, ledger, wfHistoryMap, taskHistoryMap, now),
		);
		if (!res) return undefined;
		markDirty();
		return res;
	});
	if (!failedOut) return false;
	if (failedOut.handoffTo) {
		const fromName = failedOut.senderName ?? "system";
		const fromLabel = fromName === "system" ? "⚙ ordon" : host.codenameOf(fromName);
		void executeEffects(host, hooks, input.workflowId, fx, {
			vizSource: {
				from: fromName,
				fromLabel,
				summaryPrefix: `[${failedOut.wf.id}/${input.workflowNodeId} HANDOFF] `,
			},
		}).catch((error) => {
			appendCrashLog({
				source: "workflow-handoff-fallback",
				cwd: host.cwd,
				summary: `workflow handoff fallback error for ${input.workflowId}: ${(error as Error).message}`,
				error,
			});
		});
		return true;
	}
	emitAgentFailureViz(host, failedOut.wf, input.workflowNodeId, failedOut.senderName, input.taskId, input.reason);
	void executeEffects(host, hooks, input.workflowId, fx).catch((error) => {
		appendCrashLog({
			source: "workflow-failed",
			cwd: host.cwd,
			summary: `workflow failure handling error for ${input.workflowId}: ${(error as Error).message}`,
			error,
		});
	});
	return true;
}

/**
 * Called by `settlement.ts` when a direct/legacy task closes (`done` | `cancelled`), and by
 * `submission.ts` when a direct task is delivered (`done`): propagates cancellation to any running
 * workflow node bound to `taskId`, and wakes workflows referencing `taskId` as an upstream edge.
 * Because edge tokens are resolved once, calling it again on the later `finish_task` is idempotent.
 */
export function onWorkflowTaskSettledForHost(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	taskId: string,
	outcome: "done" | "cancelled",
): void {
	const ledgerRead = readWorkflowLedgerDegraded(host.paths);
	if (!ledgerRead.ok) return;
	const ledger = ledgerRead.ledger;
	const affected = Object.values(ledger.workflows)
		.filter(
			(wf) =>
				wf.status === "running" &&
				(Object.values(wf.nodes).some((n) => n.taskId === taskId) ||
					Boolean(wf.drainingTasks?.some((d) => d.taskId === taskId)) ||
					wf.edges.some((e) => e.from === taskId && !ownNode(wf, e.from))),
		)
		.map((wf) => wf.id);
	if (affected.length === 0) return;
	const wfHistoryMap = buildWfHistoryMap(host);
	const taskHistoryMap = buildTaskHistoryMap(host);
	const now = Date.now();
	const taskHist = taskHistoryMap.get(taskId);
	const pending: Array<{ id: string; fx: Effects }> = [];
	for (const id of affected) {
		const fx = newEffects();
		const changed = mutateWorkflowLedger(host.paths, (next, markDirty) => {
			const wf = ownWorkflow(next, id);
			if (!wf || wf.status !== "running") return false;
			const ctx = createTransitionCtx(host, next, wfHistoryMap, taskHistoryMap, now);
			const dirty = applyTaskSettledInLock(ctx, wf, taskId, outcome, taskHist, fx);
			if (dirty) markDirty();
			return dirty;
		});
		if (changed) pending.push({ id, fx });
	}
	if (pending.length === 0) return;
	void (async () => {
		for (const p of pending) await executeEffects(host, hooks, p.id, p.fx);
	})().catch((error) => {
		appendCrashLog({
			source: "workflow-settle",
			cwd: host.cwd,
			summary: `workflow post-settle error for ${taskId}: ${(error as Error).message}`,
			error,
		});
	});
}
