/**
 * Pure synchronous state-machine transitions for the unified v3 workflow engine.
 *
 * Lock-free I/O boundary: this module MUST NEVER import `RuntimeHost`, `node:fs`,
 * `node:child_process`, worktree/git helpers, or perform async I/O. Every transition takes
 * plain workflow records plus pure pre-sampled lookups/callbacks and collects `Effects`
 * data synchronously so lock-held state transitions (`mutateWorkflowLedger`) can never run
 * git or disk I/O.
 */

import type { DeliverableDecisionBrief, DeliverableVerdict } from "../deliverable.js";
import {
	edgeMatchesOutcome,
	effectiveEdgeProgress,
	finalizeNodeAttempt,
	formatContentRev,
	isTerminalNodeState,
	isVerdictNode,
	isWorkflowQuiescent,
	latestWorkflowContentRevision,
	lookupWorkflowContentRev,
	loopBody,
	MAX_TOTAL_LOOP_RUNS,
	nodeBindingVersion,
	nodeRequiresExplicitVerdict,
	recordWorkflowContentRevision,
	workflowHasMutableContent,
	type CompiledComponent,
	type GraphDrainingTask,
	type GraphEdge,
	type GraphEdgeState,
	type GraphEdgeToken,
	type GraphLoopGroupState,
	type GraphNodeRecord,
	type GraphPendingLoopEntry,
	type GraphPendingLoopReentry,
	type GraphRoundArchive,
	type GraphRoundNodeSummary,
	type GraphWorkflowHistoryRecord,
	type GraphWorkflowLedger,
	type GraphWorkflowRecord,
	type GraphWorkspaceRef,
} from "../graph-model.js";
import { clipText, redactCommandSecrets } from "../report.js";

const MAX_UPSTREAM_SUMMARY_CHARS = 400;
const MAX_WORKFLOW_NAME_CHARS = 48;

export interface SiblingFailureNotice {
	nodeId: string;
	member: string;
	taskId?: string;
	fromNodeId: string;
	fromLabel: string;
	targetNodeId: string;
	summary: string;
	exhausted?: boolean;
	/** True when the sibling was detached onto a pinned `@cN` snapshot while `targetNodeId` already started rework. */
	draining?: boolean;
	snapshotRev?: number;
}

export interface LateDrainFeedbackEffect {
	fromNodeId: string;
	fromMember?: string;
	fromLabel: string;
	reworkTargetNodeId: string;
	liveExecutor?: string;
	liveReworkTaskId?: string;
	summary: string;
	deliverablePath?: string;
	sourceRev?: number;
	sourceCommit?: string;
	snapshotWorktreeId?: string;
}

/** Side effects collected under the ledger lock and executed after it is released. */
export interface Effects {
	dispatch: Array<{ nodeId: string; feedback?: string; preallocatedTaskId?: string }>;
	runs: Array<{ nodeId: string; triggerSender?: string }>;
	abortRuns: string[];
	cancelTasks: Array<{ nodeId: string; taskId: string }>;
	blocked: Array<{ nodeId: string; reason: string }>;
	siblingNotices: SiblingFailureNotice[];
	lateDrainFeedback: LateDrainFeedbackEffect[];
	cleanupSnapshotIds: string[];
}

export const newEffects = (): Effects => ({
	dispatch: [],
	runs: [],
	abortRuns: [],
	cancelTasks: [],
	blocked: [],
	siblingNotices: [],
	lateDrainFeedback: [],
	cleanupSnapshotIds: [],
});

export interface ExternalLiveTaskView {
	state: string;
	reportedDone?: boolean;
	deliverableVerdict?: string;
}

export interface ExternalHistTaskView {
	outcome: string;
	deliverableVerdict?: string;
}

export interface ExternalSourceView {
	liveWf?: GraphWorkflowRecord;
	histWf?: GraphWorkflowHistoryRecord;
	liveTask?: ExternalLiveTaskView;
	histTask?: ExternalHistTaskView;
}

/** Pure synchronous lookup context for in-lock state transitions (zero Host/FS/git I/O). */
export interface TransitionCtx {
	now: number;
	lookupExternal: (sourceId: string) => ExternalSourceView;
	codenameOf: (memberName: string) => string;
}

export interface PendingExternalCheckCtx {
	liveLedger: () => GraphWorkflowLedger;
	hasLiveTask: (sourceId: string) => boolean;
	hasHistWf: (sourceId: string) => boolean;
	hasHistTask: (sourceId: string) => boolean;
}

export interface PreSampledWorktreeStatus {
	taskId: string;
	/** Non-department worktree whose directory exists on disk. */
	isLiveNonDept: boolean;
	/** Non-department, non-scratch, non-snapshot worktree whose directory exists on disk. */
	isLivePipelineCandidate: boolean;
}

export type QuiescenceSettlementDecision =
	| {
			kind: "blocked";
			snapshot: GraphWorkflowRecord;
			blockedNode: GraphNodeRecord;
			reason: string;
	  }
	| {
			kind: "cancelled";
			snapshot: GraphWorkflowRecord;
			reason: string;
	  }
	| {
			kind: "awaiting_settlement";
			snapshot: GraphWorkflowRecord;
	  }
	| {
			kind: "completed";
			snapshot: GraphWorkflowRecord;
	  };

export const ownRecordValue = <T>(record: Record<string, T>, key: string): T | undefined =>
	Object.hasOwn(record, key) ? record[key] : undefined;

export const ownWorkflowEntry = (
	ledger: Pick<GraphWorkflowLedger, "workflows">,
	wfId: string,
): GraphWorkflowRecord | undefined => (Object.hasOwn(ledger.workflows, wfId) ? ledger.workflows[wfId] : undefined);

export const ownNodeEntry = (
	wf: Pick<GraphWorkflowRecord, "nodes">,
	nodeId: string,
): GraphNodeRecord | undefined => (Object.hasOwn(wf.nodes, nodeId) ? wf.nodes[nodeId] : undefined);

export const ownEdgeStateOf = (wf: GraphWorkflowRecord, edgeId: string): GraphEdgeState | undefined =>
	ownRecordValue(wf.edgeStates, edgeId);

export function edgeState(wf: GraphWorkflowRecord, e: GraphEdge): GraphEdgeState {
	let st = ownEdgeStateOf(wf, e.id);
	if (!st) {
		st = { token: "none", runs: 0 };
		wf.edgeStates[e.id] = st;
	}
	return st;
}

export function loopGroupState(wf: GraphWorkflowRecord, groupId: string): GraphLoopGroupState {
	wf.loopGroupStates ??= Object.create(null) as Record<string, GraphLoopGroupState>;
	let gst = ownRecordValue(wf.loopGroupStates, groupId);
	if (!gst) {
		gst = { runs: 0 };
		wf.loopGroupStates[groupId] = gst;
	}
	return gst;
}

function maybeQueueSnapshotCleanup(wf: GraphWorkflowRecord, snapId: string | undefined, fx: Effects): void {
	if (!snapId) return;
	const stillUsedByNode = Object.values(wf.nodes).some(
		(n) => n.state === "running" && n.snapshotWorktreeId === snapId,
	);
	if (stillUsedByNode) return;
	const stillUsedByDrain = Boolean(wf.drainingTasks?.some((d) => d.snapshotWorktreeId === snapId));
	if (stillUsedByDrain) return;
	if (!fx.cleanupSnapshotIds.includes(snapId)) {
		fx.cleanupSnapshotIds.push(snapId);
	}
}

function releaseNodeSnapshotRef(wf: GraphWorkflowRecord, node: GraphNodeRecord, fx: Effects): void {
	const snapId = node.snapshotWorktreeId;
	delete node.snapshotWorktreeId;
	delete node.snapshotCommit;
	delete node.snapshotRev;
	maybeQueueSnapshotCleanup(wf, snapId, fx);
}

function preemptRunningSiblings(ctx: TransitionCtx, wf: GraphWorkflowRecord, siblings: readonly GraphNodeRecord[], fx: Effects): void {
	for (const sib of siblings) {
		const prevSnap = sib.snapshotWorktreeId;
		delete sib.snapshotWorktreeId;
		delete sib.snapshotCommit;
		delete sib.snapshotRev;
		if (sib.state === "running" && sib.kind === "run") {
			fx.abortRuns.push(sib.id);
		}
		if (sib.kind === "agent" && sib.taskId) {
			if (sib.state === "running") {
				fx.cancelTasks.push({ nodeId: sib.id, taskId: sib.taskId });
				finalizeNodeAttempt(sib, sib.taskId, {
					status: "cancelled",
					finishedAt: ctx.now,
					executor: sib.assignedMember,
				});
			}
			sib.historyTaskIds = [...(sib.historyTaskIds ?? []), sib.taskId];
			delete sib.taskId;
			delete sib.assignedMember;
			delete sib.pendingHandoff;
		}
		sib.state = "skipped";
		clearRoundOutcome(sib);
		sib.updatedAt = ctx.now;
		skipOutgoing(wf, sib.id);
		maybeQueueSnapshotCleanup(wf, prevSnap, fx);
	}
}

/**
 * Detach running parallel read-only siblings into `wf.drainingTasks` so speculative rework starts immediately
 * on `wt/<wfId>` while each detached sibling finishes on its pinned `@cN` snapshot and steers late findings.
 */
function detachRunningSiblingsToDrain(
	ctx: TransitionCtx,
	wf: GraphWorkflowRecord,
	siblings: readonly GraphNodeRecord[],
	reworkTargetNodeId: string,
	reworkActivation: number,
	triggerNode: GraphNodeRecord,
	triggerSummary: string,
	fx: Effects,
): void {
	const fromLabel = nodeDisplayLabel(ctx.codenameOf, triggerNode);
	for (const sib of siblings) {
		if (sib.state !== "running") continue;
		if (sib.kind === "run") {
			const prevSnap = sib.snapshotWorktreeId;
			delete sib.snapshotWorktreeId;
			delete sib.snapshotCommit;
			delete sib.snapshotRev;
			fx.abortRuns.push(sib.id);
			sib.state = "waiting";
			clearRoundOutcome(sib);
			sib.updatedAt = ctx.now;
			maybeQueueSnapshotCleanup(wf, prevSnap, fx);
			continue;
		}
		if (sib.kind === "agent" && sib.taskId) {
			const sourceRev =
				sib.snapshotRev ??
				lookupWorkflowContentRev(wf, sib.startArtifactDigest) ??
				latestWorkflowContentRevision(wf)?.rev;
			const sourceCommit = sib.snapshotCommit ?? wf.workspace?.commit;
			const snapId = sib.snapshotWorktreeId;
			const drainEntry: GraphDrainingTask = {
				taskId: sib.taskId,
				nodeId: sib.id,
				reworkTargetNodeId,
				reworkActivation,
				...(sib.assignedMember ? { member: sib.assignedMember } : {}),
				...(sourceRev !== undefined ? { sourceRev } : {}),
				...(sib.startArtifactDigest ? { sourceDigest: sib.startArtifactDigest } : {}),
				...(sourceCommit ? { sourceCommit } : {}),
				...(snapId ? { snapshotWorktreeId: snapId } : {}),
				startedAt: ctx.now,
			};
			wf.drainingTasks = [...(wf.drainingTasks ?? []), drainEntry];
			if (sib.assignedMember) {
				fx.siblingNotices.push({
					nodeId: sib.id,
					member: sib.assignedMember,
					taskId: sib.taskId,
					fromNodeId: triggerNode.id,
					fromLabel,
					targetNodeId: reworkTargetNodeId,
					summary: triggerSummary || `${triggerNode.id} returned fail`,
					draining: true,
					...(sourceRev !== undefined ? { snapshotRev: sourceRev } : {}),
				});
			}
			sib.historyTaskIds = [...(sib.historyTaskIds ?? []), sib.taskId];
			delete sib.taskId;
			delete sib.assignedMember;
			delete sib.pendingHandoff;
			delete sib.snapshotWorktreeId;
			delete sib.snapshotCommit;
			delete sib.snapshotRev;
			sib.state = "waiting";
			clearRoundOutcome(sib);
			sib.updatedAt = ctx.now;
		}
	}
}

export function summarizeRoundNodes(wf: GraphWorkflowRecord): GraphRoundNodeSummary[] {
	return wf.nodeOrder
		.map((id) => ownNodeEntry(wf, id))
		.filter((n): n is GraphNodeRecord => Boolean(n))
		.map((n) => ({
			id: n.id,
			kind: n.kind,
			state: n.state,
			...(n.assignedMember ? { assignedMember: n.assignedMember } : {}),
			...(n.bindingVersion && n.bindingVersion > 1 ? { bindingVersion: n.bindingVersion } : {}),
			...(n.attempts?.length ? { attempts: n.attempts.map((a) => ({ ...a })) } : {}),
			...(n.taskId ? { taskId: n.taskId } : {}),
			...(n.historyTaskIds?.length ? { historyTaskIds: n.historyTaskIds } : {}),
			...(n.verdict ? { verdict: n.verdict } : {}),
			activations: n.activations,
			...(n.outputSummary ? { outputSummary: n.outputSummary } : {}),
			...(n.outputPath ? { outputPath: n.outputPath } : {}),
			...(n.outputData ? { outputData: n.outputData } : {}),
			...(typeof n.risksCount === "number" && n.risksCount > 0 ? { risksCount: n.risksCount } : {}),
			...(n.deliverableBrief ? { deliverableBrief: n.deliverableBrief } : {}),
			...(n.workspace ? { workspace: { ...n.workspace } } : {}),
		}));
}

export function makeFreshWorkflowRecord(
	wfId: string,
	component: CompiledComponent,
	meta: {
		name?: string;
		owner: string;
		ownerDepartment: string;
		parentWfId?: string;
		parentWorktreeId?: string;
		isSingleShortcut?: boolean;
		includeDeptChanges?: boolean;
		now: number;
	},
): GraphWorkflowRecord {
	const edgeStates = Object.create(null) as Record<string, GraphEdgeState>;
	for (const e of component.edges) edgeStates[e.id] = { token: "none", runs: 0 };
	return {
		version: 3,
		id: wfId,
		...(meta.name ? { name: meta.name } : {}),
		owner: meta.owner,
		ownerDepartment: meta.ownerDepartment,
		...(meta.parentWfId ? { parentWfId: meta.parentWfId } : {}),
		...(meta.parentWorktreeId ? { parentWorktreeId: meta.parentWorktreeId } : {}),
		...(meta.includeDeptChanges !== undefined ? { includeDeptChanges: meta.includeDeptChanges } : {}),
		round: 1,
		reworkCount: 0,
		contributors: [],
		entryNodes: [...component.entryNodes],
		outputNodes: [...component.outputNodes],
		...(meta.isSingleShortcut ? { isSingleShortcut: true } : {}),
		status: "running",
		nodes: component.nodes,
		nodeOrder: component.nodeOrder,
		edges: component.edges,
		edgeStates,
		edgeSeq: component.edgeSeq,
		activitySeq: 0,
		createdAt: meta.now,
		roundStartedAt: meta.now,
		updatedAt: meta.now,
	};
}

// ---------------------------------------------------------------------------
// External edge evaluation (pure)
// ---------------------------------------------------------------------------

export function verdictMatches(when: string, verdict: string | undefined): boolean {
	if (when === "always") return true;
	if (when === "pass") return verdict !== "fail";
	if (when === "fail") return verdict === "fail";
	return false;
}

export function evaluateExternalRefNode(
	e: GraphEdge,
	refNode: { state?: string; verdict?: string } | undefined,
): GraphEdgeToken {
	if (!refNode) return "skipped";
	if (
		refNode.state === "waiting" ||
		refNode.state === "running" ||
		refNode.state === "skipped" ||
		refNode.state === "cancelled"
	) {
		return "skipped";
	}
	const verdict =
		refNode.state === "blocked" || refNode.state === "failed" || refNode.verdict === "fail" ? "fail" : "pass";
	return verdictMatches(e.when, verdict) ? "fired" : "skipped";
}

export function evaluateExternalEdge(ctx: TransitionCtx, e: GraphEdge): GraphEdgeToken {
	const ext = ctx.lookupExternal(e.from);
	if (ext.liveWf) {
		if (ext.liveWf.status === "running") return "none";
		if (ext.liveWf.status === "cancelled") return "skipped";
		if (e.ref) return evaluateExternalRefNode(e, ownNodeEntry(ext.liveWf, e.ref));
		const singleNode =
			ext.liveWf.nodeOrder.length === 1 ? ownNodeEntry(ext.liveWf, ext.liveWf.nodeOrder[0]!) : undefined;
		const verdict = ext.liveWf.status === "blocked" || singleNode?.verdict === "fail" ? "fail" : "pass";
		return verdictMatches(e.when, verdict) ? "fired" : "skipped";
	}
	if (ext.histWf) {
		if (ext.histWf.status !== "completed") return "skipped";
		if (e.ref) return evaluateExternalRefNode(e, ext.histWf.nodeSummary.find((n) => n.id === e.ref));
		const singleFailed =
			ext.histWf.nodeCount === 1 &&
			ext.histWf.nodeSummary.length === 1 &&
			ext.histWf.nodeSummary[0]?.verdict === "fail";
		return verdictMatches(e.when, singleFailed ? "fail" : "pass") ? "fired" : "skipped";
	}
	if (ext.liveTask) {
		if (ext.liveTask.state === "pending_review" && ext.liveTask.reportedDone === true) {
			return verdictMatches(e.when, ext.liveTask.deliverableVerdict) ? "fired" : "skipped";
		}
		return "none";
	}
	if (ext.histTask) {
		if (ext.histTask.outcome !== "done") return "skipped";
		return verdictMatches(e.when, ext.histTask.deliverableVerdict) ? "fired" : "skipped";
	}
	return "skipped";
}

export function hasPendingExternalPure(wf: GraphWorkflowRecord, ctx: PendingExternalCheckCtx): boolean {
	return wf.edges.some((e) => {
		if (ownNodeEntry(wf, e.from)) return false;
		if ((ownEdgeStateOf(wf, e.id)?.token ?? "none") !== "none") return false;
		const extWf = ownWorkflowEntry(ctx.liveLedger(), e.from);
		if (extWf && extWf.status === "running") return true;
		if (ctx.hasLiveTask(e.from)) return true;
		// Terminal sources (a non-running live workflow row, or a task/workflow already archived to history) still leave a
		// `token: "none"` edge when the settle wake was lost (crash/throw). `evaluateExternalEdge` can progress them, so the
		// workflow must stay reported active until reconciliation actually resolves the edge instead of stranding it inactive.
		if (extWf) return true;
		if (ctx.hasHistWf(e.from)) return true;
		return ctx.hasHistTask(e.from);
	});
}

// ---------------------------------------------------------------------------
// Token routing & loop re-entry (synchronous, inside the ledger lock)
// ---------------------------------------------------------------------------

export function clearRoundOutcome(node: GraphNodeRecord): void {
	delete node.verdict;
	delete node.outputData;
	delete node.blockReason;
	delete node.blockedLoopEdges;
	delete node.selfVerifySummary;
	delete node.risksCount;
	delete node.artifactDigest;
	delete node.artifactRev;
	delete node.startArtifactDigest;
	delete node.artifactStaleOnComplete;
}

export function activateNode(
	ctx: TransitionCtx,
	wf: GraphWorkflowRecord,
	node: GraphNodeRecord,
	fx: Effects,
	feedback?: string,
	triggerSender?: string,
): boolean {
	if (node.taskId) {
		node.historyTaskIds = [...(node.historyTaskIds ?? []), node.taskId];
		delete node.taskId;
		delete node.assignedMember;
	}
	node.activations += 1;
	node.updatedAt = ctx.now;
	wf.activitySeq += 1;
	clearRoundOutcome(node);

	if (node.kind === "join") {
		node.state = "passed";
		node.verdict = "pass";
		routeCompletion(ctx, wf, node, fx);
		return true;
	}
	if (node.kind === "run") {
		node.state = "running";
		fx.runs.push({ nodeId: node.id, ...(triggerSender ? { triggerSender } : {}) });
		return true;
	}
	node.state = "running";
	fx.dispatch.push({ nodeId: node.id, ...(feedback ? { feedback } : {}) });
	return true;
}

export function buildForwardAdjacency(wf: GraphWorkflowRecord): {
	fwd: Map<string, string[]>;
	rev: Map<string, string[]>;
} {
	const fwd = new Map<string, string[]>();
	const rev = new Map<string, string[]>();
	for (const e of wf.edges) {
		if (e.back) continue;
		const fList = fwd.get(e.from);
		if (fList) fList.push(e.to);
		else fwd.set(e.from, [e.to]);
		const rList = rev.get(e.to);
		if (rList) rList.push(e.from);
		else rev.set(e.to, [e.from]);
	}
	return { fwd, rev };
}

export function reachableFrom(adj: ReadonlyMap<string, readonly string[]>, seeds: Iterable<string>): Set<string> {
	const set = new Set(seeds);
	const queue = [...set];
	while (queue.length > 0) {
		const cur = queue.shift()!;
		for (const next of adj.get(cur) ?? []) {
			if (set.has(next)) continue;
			set.add(next);
			queue.push(next);
		}
	}
	return set;
}

/**
 * Compute the loop body, strictly enclosing outer-loop exclusions, and reset scope for re-entering
 * `targetNodeId` via one or more triggering back-edges `backs` (all having `b.to === targetNodeId`).
 *
 * Only strictly enclosing outer loops (`e.to !== targetNodeId`) are added to `outerOwned`: sibling
 * back-edges sharing the same header (`e.to === targetNodeId`) belong to the SAME header cycle and
 * must never be treated as enclosing outer loops.
 */
export function computeLoopResetScope(
	wf: GraphWorkflowRecord,
	targetNodeId: string,
	backs: readonly GraphEdge[],
	fwd: ReadonlyMap<string, readonly string[]>,
): {
	body: Set<string>;
	currentClosure: Set<string>;
	outerOwned: Set<string>;
	resetSet: Set<string>;
} {
	const body = new Set<string>([targetNodeId]);
	for (const b of backs) {
		for (const id of loopBody(wf, targetNodeId, b.from)) body.add(id);
	}
	const currentClosure = reachableFrom(fwd, body);
	const backIdSet = new Set(backs.map((b) => b.id));
	// Nodes owned by a strictly enclosing (outer) loop: re-entering a nested inner loop must not reset
	// outer-loop progress that is still in flight or already finished for this outer iteration.
	const outerOwned = new Set<string>();
	for (const e of wf.edges) {
		if (
			!e.back ||
			backIdSet.has(e.id) ||
			e.to === targetNodeId ||
			!ownNodeEntry(wf, e.from) ||
			!ownNodeEntry(wf, e.to)
		) {
			continue;
		}
		const outerClosure = reachableFrom(fwd, loopBody(wf, e.to, e.from));
		if (!outerClosure.has(targetNodeId) || !currentClosure.has(e.from)) continue;
		for (const id of outerClosure) {
			if (!body.has(id)) outerOwned.add(id);
		}
	}
	// Nodes the new round can reach again: the forward path body plus any parallel side branches or
	// downstream chains reachable from it (excluding strictly enclosing-loop nodes).
	const resetSet = new Set(body);
	for (const id of currentClosure) {
		if (resetSet.has(id) || outerOwned.has(id)) continue;
		resetSet.add(id);
	}
	return { body, currentClosure, outerOwned, resetSet };
}

/**
 * Find parallel sibling nodes inside `resetSet` relative to the triggering source node(s) `fromNodeIds`:
 * nodes that are strictly incomparable in the forward DAG (neither ancestor nor descendant of any trigger).
 * Upstream inner-loop nodes (e.g. `x` when outer `v -> a` rejects) remain ancestors of `v` and are excluded
 * so outer rejection still cancels them immediately.
 */
export function findParallelSiblingsInResetSet(
	wf: GraphWorkflowRecord,
	targetNodeId: string,
	fromNodeIds: readonly string[],
	resetSet: ReadonlySet<string>,
	fwd: ReadonlyMap<string, readonly string[]>,
	rev: ReadonlyMap<string, readonly string[]>,
): { running: GraphNodeRecord[]; halted: GraphNodeRecord[] } {
	const related = new Set<string>([targetNodeId]);
	for (const srcId of fromNodeIds) {
		for (const id of reachableFrom(fwd, [srcId])) related.add(id);
		for (const id of reachableFrom(rev, [srcId])) related.add(id);
	}
	// Only parallel siblings that can themselves trigger a back-edge into `targetNodeId` (directly or via
	// their forward chain) are drained for merged feedback; plain side-branches without any back-edge to
	// `targetNodeId` (e.g. `x -> z` beside `x -> y -> x`) are cancelled immediately on loop re-entry.
	const peerBackSources = wf.edges
		.filter((e) => e.back && e.to === targetNodeId && ownNodeEntry(wf, e.from))
		.map((e) => e.from);
	const feedsTargetLoop = reachableFrom(rev, peerBackSources);
	const running: GraphNodeRecord[] = [];
	const halted: GraphNodeRecord[] = [];
	for (const id of wf.nodeOrder) {
		if (!resetSet.has(id) || related.has(id) || !feedsTargetLoop.has(id)) continue;
		const n = ownNodeEntry(wf, id);
		if (!n) continue;
		if (n.state === "running") running.push(n);
		else if (n.state === "blocked" || n.state === "cancelled") halted.push(n);
	}
	return { running, halted };
}

/**
 * Nodes whose forward activation is frozen while a deferred loop re-entry waits for parallel siblings
 * to finish (prevents launching brand-new downstream stages on stale code that is already queued for rework).
 */
export function computePendingReentryFrozenNodes(
	wf: GraphWorkflowRecord,
	fwd: ReadonlyMap<string, readonly string[]>,
): Set<string> {
	const frozen = new Set<string>();
	if (!wf.pendingLoopReentries) return frozen;
	const edgeById = new Map(wf.edges.map((e) => [e.id, e]));
	for (const [targetId, pending] of Object.entries(wf.pendingLoopReentries)) {
		if (!Object.hasOwn(wf.pendingLoopReentries, targetId) || !pending) continue;
		const backs = pending.entries
			.map((entry) => edgeById.get(entry.edgeId))
			.filter((e): e is GraphEdge => Boolean(e && e.back && e.to === targetId));
		if (backs.length === 0) continue;
		const { resetSet } = computeLoopResetScope(wf, targetId, backs, fwd);
		for (const id of resetSet) {
			if (id !== targetId) frozen.add(id);
		}
	}
	return frozen;
}

export function formatLoopFeedbackBlock(
	wf: Pick<GraphWorkflowRecord, "id" | "edgeStates" | "loopGroupStates">,
	back: GraphEdge,
	detail: string,
): string {
	const prog = effectiveEdgeProgress(wf, back);
	const bound = prog.max !== undefined ? `${prog.runs}/${prog.max}` : `#${prog.runs}`;
	const header = `[workflow ${wf.id} · loop ${back.from} → ${back.to} ${bound}]`;
	const clean = redactCommandSecrets(detail).trim();
	return clean ? `${header}\n${clean}` : header;
}

function nodeDisplayLabel(codenameOf: (memberName: string) => string, node: GraphNodeRecord): string {
	if (node.kind === "run") return "run gate";
	if (node.kind === "join") return `join (${node.join ?? "all"})`;
	const who = node.assignedMember ?? node.target;
	return who ? codenameOf(who) : node.id;
}

/**
 * Re-enter the cycle closed by one or more triggering back-edges `backs` (all targeting `targetNodeId`).
 *
 * Preserves `runs` counters on `backs` and on any edge incident to `targetNodeId` (such as an outer loop bound
 * like `audit -> fix (fail, max=2)`), while resetting strictly nested inner-loop counters so inner loops
 * start fresh on each outer iteration, and clearing stale `fired` tokens on all non-triggering edges leaving
 * `resetSet` so prior-round back-edges never linger as `✓ fired`.
 */
export function reenterLoop(
	ctx: TransitionCtx,
	wf: GraphWorkflowRecord,
	targetNodeId: string,
	backs: readonly GraphEdge[],
	fx: Effects,
	feedback: string,
	triggerSender?: string,
): void {
	if (backs.length === 0) return;
	const { fwd } = buildForwardAdjacency(wf);
	const { body, resetSet } = computeLoopResetScope(wf, targetNodeId, backs, fwd);
	const backIdSet = new Set(backs.map((b) => b.id));
	// Adjacency restricted to the loop body and excluding the header `targetNodeId`: an edge whose return path stays
	// inside this region belongs to a cycle strictly inside the current loop.
	const innerAdj = new Map<string, string[]>();
	// Full internal adjacency, used to detect edges that also lie on a cycle closed through the header.
	const graphAdj = new Map<string, string[]>();
	for (const e of wf.edges) {
		const all = graphAdj.get(e.from) ?? [];
		all.push(e.to);
		graphAdj.set(e.from, all);
		if (e.from === targetNodeId || e.to === targetNodeId) continue;
		if (!body.has(e.from) || !body.has(e.to)) continue;
		const list = innerAdj.get(e.from) ?? [];
		list.push(e.to);
		innerAdj.set(e.from, list);
	}
	const reachable = (
		adj: Map<string, string[]>,
		from: string,
		to: string,
		blocked?: ReadonlySet<string>,
	): boolean => {
		if (from === to) return true;
		const seen = new Set<string>([from]);
		const queue = [from];
		while (queue.length > 0) {
			const cur = queue.shift()!;
			for (const next of adj.get(cur) ?? []) {
				if (blocked?.has(next)) continue;
				if (next === to) return true;
				if (!seen.has(next)) {
					seen.add(next);
					queue.push(next);
				}
			}
		}
		return false;
	};
	// True when `e` also lies on a cycle closed through the header `targetNodeId`: an overlapping loop that shares
	// this edge with the re-entered outer cycle (e.g. `y -> z` on both `h -> x -> y -> z -> h` and
	// `y -> z -> w -> y`). Such a shared edge must keep its `runs` counter because its bound spans the outer
	// loop too; resetting it on outer re-entry would let the outer cycle run without bound. Conservative: it
	// requires both a path from `e.to` back to the header avoiding `e.from` and a path from the header to
	// `e.from` avoiding `e.to` (a cycle through the header needs internally vertex-disjoint such paths).
	const liesOnHeaderCycle = (e: GraphEdge): boolean => {
		if (!reachable(graphAdj, e.to, targetNodeId, new Set([e.from]))) return false;
		return reachable(graphAdj, targetNodeId, e.from, new Set([e.to]));
	};
	for (const id of resetSet) {
		const n = ownNodeEntry(wf, id);
		if (!n || id === targetNodeId) continue;
		const prevSnap = n.snapshotWorktreeId;
		delete n.snapshotWorktreeId;
		delete n.snapshotCommit;
		delete n.snapshotRev;
		if (n.state === "running" && n.kind === "run") {
			fx.abortRuns.push(id);
		}
		if (n.kind === "agent" && n.taskId) {
			if (n.state === "running") {
				fx.cancelTasks.push({ nodeId: n.id, taskId: n.taskId });
				finalizeNodeAttempt(n, n.taskId, { status: "cancelled", finishedAt: ctx.now, executor: n.assignedMember });
			}
			n.historyTaskIds = [...(n.historyTaskIds ?? []), n.taskId];
			delete n.taskId;
			delete n.assignedMember;
			delete n.pendingHandoff;
		}
		delete n.pausedDispatch;
		n.state = "waiting";
		clearRoundOutcome(n);
		delete n.enteredVia;
		delete n.enteredViaEdges;
		n.updatedAt = ctx.now;
		maybeQueueSnapshotCleanup(wf, prevSnap, fx);
	}
	if (wf.pendingLoopReentries) {
		for (const pendingTarget of Object.keys(wf.pendingLoopReentries)) {
			if (pendingTarget !== targetNodeId && resetSet.has(pendingTarget)) {
				delete wf.pendingLoopReentries[pendingTarget];
			}
		}
		if (Object.keys(wf.pendingLoopReentries).length === 0) delete wf.pendingLoopReentries;
	}
	const isStrictlyInnerCycleEdge = (e: GraphEdge): boolean =>
		body.has(e.from) &&
		body.has(e.to) &&
		e.from !== targetNodeId &&
		e.to !== targetNodeId &&
		reachable(innerAdj, e.to, e.from) &&
		!liesOnHeaderCycle(e);

	for (const e of wf.edges) {
		if (backIdSet.has(e.id)) continue;
		const st = edgeState(wf, e);
		// Reset tokens on ALL non-triggering edges (forward AND prior-round back-edges) leaving `resetSet`
		// so stale `✓ fired` indicators never linger into later rounds (outer/shared-header `runs` stay intact).
		if (resetSet.has(e.from)) {
			st.token = "none";
		}
		// Reset run counters ONLY on strictly inner cycles: the edge must remain on a cycle inside the body
		// with `targetNodeId` removed (so outer-loop bound edges, even when not adjacent to `targetNodeId`, keep their
		// count), and must not also lie on a cycle through the header (overlapping loops sharing the edge).
		if (isStrictlyInnerCycleEdge(e)) {
			st.runs = 0;
			delete st.extraMax;
		}
	}
	if (wf.loopGroupStates) {
		const edgesByGroup = new Map<string, GraphEdge[]>();
		for (const e of wf.edges) {
			if (!e.loopGroup) continue;
			const list = edgesByGroup.get(e.loopGroup);
			if (list) list.push(e);
			else edgesByGroup.set(e.loopGroup, [e]);
		}
		for (const [gid, groupEdges] of edgesByGroup) {
			if (
				groupEdges.length > 0 &&
				groupEdges.every((e) => !backIdSet.has(e.id) && isStrictlyInnerCycleEdge(e)) &&
				Object.hasOwn(wf.loopGroupStates, gid)
			) {
				delete wf.loopGroupStates[gid];
			}
		}
		if (Object.keys(wf.loopGroupStates).length === 0) delete wf.loopGroupStates;
	}
	const target = ownNodeEntry(wf, targetNodeId);
	if (!target) return;
	if (target.state === "running" && target.kind === "run") {
		fx.abortRuns.push(target.id);
	}
	if (target.state === "running" && target.kind === "agent" && target.taskId) {
		fx.cancelTasks.push({ nodeId: target.id, taskId: target.taskId });
		finalizeNodeAttempt(target, target.taskId, {
			status: "cancelled",
			finishedAt: ctx.now,
			executor: target.assignedMember,
		});
		delete target.pendingHandoff;
	}
	target.state = "waiting";
	target.enteredVia = backs[backs.length - 1]!.id;
	if (backs.length > 1) target.enteredViaEdges = backs.map((b) => b.id);
	else delete target.enteredViaEdges;
	activateNode(ctx, wf, target, fx, feedback, triggerSender);
}

/**
 * Flush any deferred loop re-entry whose parallel siblings have finished cleanly:
 * - If all queued entries remain within budget, increments `runs` and fires `reenterLoop` ONCE with merged
 *   feedback (and `enteredViaEdges` piping every failed sibling's deliverable).
 * - If any queued entry exhausted its `max` budget, blocks the exhausted node(s) cleanly with a combined
 *   reason summarizing all sibling failures (without charging phantom runs to non-exhausted siblings).
 */
export function totalRoundLoopRuns(
	wf: Pick<GraphWorkflowRecord, "edges" | "edgeStates" | "loopGroupStates" | "retiredLoopRuns">,
): number {
	let sum = wf.retiredLoopRuns ?? 0;
	const seenGroups = new Set<string>();
	for (const e of wf.edges) {
		if (e.loopGroup) {
			if (!seenGroups.has(e.loopGroup)) {
				seenGroups.add(e.loopGroup);
				const gst = wf.loopGroupStates ? ownRecordValue(wf.loopGroupStates, e.loopGroup) : undefined;
				sum += gst?.runs ?? 0;
			}
			continue;
		}
		if (!e.back && e.max === undefined) continue;
		const st = ownRecordValue(wf.edgeStates, e.id);
		sum += st?.runs ?? 0;
	}
	return sum;
}

/** Distinct loop-budget units among `edges` (a shared loop group counts once, each standalone edge once). */
function loopBudgetUnitCount(edges: readonly GraphEdge[]): number {
	const units = new Set<string>();
	for (const e of edges) units.add(e.loopGroup ? `group:${e.loopGroup}` : `edge:${e.id}`);
	return units.size;
}

interface LoopBlockCandidate {
	edge: GraphEdge;
	fromNodeId: string;
	feedback: string;
}

/**
 * Block every firing back-edge entry whose loop budget is exhausted (or every entry when the round ceiling is
 * reached), naming the actually exhausted edge(s) and merging all sibling feedback into one block reason.
 * Shared by `flushPendingLoopReentries` and the `failFast` route so both block paths report identically.
 */
function applyLoopBudgetBlock(
	ctx: TransitionCtx,
	wf: GraphWorkflowRecord,
	fx: Effects,
	candidates: readonly LoopBlockCandidate[],
): boolean {
	// Always recompute exhaustion from the live edge progress: a running `extendCycles` may have raised the
	// budget after an entry was queued with a now-stale `exhausted` flag.
	const roundSpent = totalRoundLoopRuns(wf);
	const chargeableEdges = candidates
		.filter((item) => {
			const prog = effectiveEdgeProgress(wf, item.edge);
			return prog.max === undefined || prog.runs < prog.max;
		})
		.map((item) => item.edge);
	const projectedRoundSpent = roundSpent + loopBudgetUnitCount(chargeableEdges);
	const roundCeiling = projectedRoundSpent > MAX_TOTAL_LOOP_RUNS;
	const blockedItems: Array<LoopBlockCandidate & { runs: number; effMax: number; reason: string }> = [];
	for (const item of candidates) {
		const prog = effectiveEdgeProgress(wf, item.edge);
		if (prog.max !== undefined && prog.runs >= prog.max) {
			blockedItems.push({
				...item,
				runs: prog.runs,
				effMax: prog.max,
				reason: `loop limit reached on ${item.edge.from} -> ${item.edge.to} (${prog.runs}/${prog.max})`,
			});
		} else if (roundCeiling) {
			blockedItems.push({
				...item,
				runs: projectedRoundSpent,
				effMax: MAX_TOTAL_LOOP_RUNS,
				reason: `round loop ceiling reached (${projectedRoundSpent}/${MAX_TOTAL_LOOP_RUNS}) on ${item.edge.from} -> ${item.edge.to}`,
			});
		}
	}
	if (blockedItems.length === 0) return false;
	const first = blockedItems[0]!;
	const extraExhausted =
		blockedItems.length > 1
			? ` (+ ${blockedItems
					.slice(1)
					.map((x) => `${x.edge.from} -> ${x.edge.to} (${x.runs}/${x.effMax})`)
					.join(", ")})`
			: "";
	const detailParts = candidates
		.map((item) => {
			const text = redactCommandSecrets(item.feedback).trim();
			return text ? `[${item.fromNodeId}] ${text}` : undefined;
		})
		.filter((s): s is string => Boolean(s));
	const combinedReason =
		detailParts.length > 0
			? `loop limit reached on ${first.edge.from} -> ${first.edge.to} (${first.runs}/${first.effMax})${extraExhausted}: ${detailParts.join(" | ")}`
			: first.reason;
	for (const item of blockedItems) {
		const src = ownNodeEntry(wf, item.fromNodeId);
		if (!src) continue;
		src.state = "blocked";
		src.blockReason = combinedReason;
		src.blockedLoopEdges = [item.edge.id];
		src.updatedAt = ctx.now;
	}
	fx.blocked.push({ nodeId: first.fromNodeId, reason: combinedReason });
	return true;
}

export function flushPendingLoopReentries(ctx: TransitionCtx, wf: GraphWorkflowRecord, fx: Effects): boolean {
	if (!wf.pendingLoopReentries) return false;
	const { fwd, rev } = buildForwardAdjacency(wf);
	const edgeById = new Map(wf.edges.map((e) => [e.id, e]));
	let dirty = false;

	for (const targetId of Object.keys(wf.pendingLoopReentries)) {
		const pendingMap = wf.pendingLoopReentries;
		const pending = pendingMap ? ownRecordValue(pendingMap, targetId) : undefined;
		if (!pendingMap || !pending) continue;
		const validEntries: Array<{ entry: GraphPendingLoopEntry; edge: GraphEdge }> = [];
		for (const entry of pending.entries) {
			const edge = edgeById.get(entry.edgeId);
			if (edge && edge.back && edge.to === targetId && ownNodeEntry(wf, entry.fromNodeId)) {
				validEntries.push({ entry, edge });
			}
		}
		if (validEntries.length === 0) {
			delete pendingMap[targetId];
			if (Object.keys(pendingMap).length === 0) delete wf.pendingLoopReentries;
			dirty = true;
			continue;
		}
		const backs = validEntries.map((v) => v.edge);
		const { resetSet } = computeLoopResetScope(wf, targetId, backs, fwd);
		const siblings = findParallelSiblingsInResetSet(
			wf,
			targetId,
			validEntries.map((v) => v.entry.fromNodeId),
			resetSet,
			fwd,
			rev,
		);
		if (siblings.running.length > 0) continue;
		// If an unrelated parallel sibling crashed or was explicitly cancelled, preserve its halted state so
		// `settleQuiescence` surfaces the failure/cancellation instead of wiping it via a loop reset.
		if (siblings.halted.length > 0) continue;

		delete pendingMap[targetId];
		if (Object.keys(pendingMap).length === 0) delete wf.pendingLoopReentries;

		const blocked = applyLoopBudgetBlock(
			ctx,
			wf,
			fx,
			validEntries.map((v) => ({
				edge: v.edge,
				fromNodeId: v.entry.fromNodeId,
				feedback: v.entry.feedback,
			})),
		);
		if (blocked) {
			dirty = true;
			continue;
		}

		const chargedGroups = new Set<string>();
		let triggerSender: string | undefined;
		for (const item of validEntries) {
			const st = edgeState(wf, item.edge);
			st.runs += 1;
			st.token = "fired";
			if (item.edge.loopGroup && !chargedGroups.has(item.edge.loopGroup)) {
				chargedGroups.add(item.edge.loopGroup);
				loopGroupState(wf, item.edge.loopGroup).runs += 1;
			}
			if (item.entry.triggerSender) triggerSender = item.entry.triggerSender;
		}
		const blocks = validEntries.map((item) => formatLoopFeedbackBlock(wf, item.edge, item.entry.feedback));
		reenterLoop(ctx, wf, targetId, backs, fx, blocks.join("\n\n"), triggerSender);
		dirty = true;
	}
	return dirty;
}

/**
 * Route a completed node's outgoing edges based on its recorded outcome (`verdict`).
 *
 * Checks `max=N` budget on ANY matched edge (whether forward or back-edge!), so `audit -> fix (fail, max=2)`
 * stops cleanly after 2 failed fix rounds without launching a wasted 3rd fix.
 * When a back-edge fires while parallel sibling nodes in the loop reset scope are still running, defers
 * re-entry until those siblings finish, sends them a live non-disruptive notice of what already failed,
 * and merges all collected sibling failure reports into a single re-entry of `back.to`.
 */
export function routeCompletion(
	ctx: TransitionCtx,
	wf: GraphWorkflowRecord,
	node: GraphNodeRecord,
	fx: Effects,
	failReason?: string,
): void {
	const outs = wf.edges.filter((e) => e.from === node.id);
	const matched = outs.filter((e) => edgeMatchesOutcome(e, node));

	const back = matched.find((e) => e.back);
	if (back) {
		const st = edgeState(wf, back);
		const prog = effectiveEdgeProgress(wf, back);
		const roundSpent = totalRoundLoopRuns(wf);
		const edgeExhausted = prog.max !== undefined && prog.runs >= prog.max;
		const roundExhausted = roundSpent >= MAX_TOTAL_LOOP_RUNS;
		const isExhausted = edgeExhausted || roundExhausted;
		const detail = redactCommandSecrets(failReason ?? node.outputSummary ?? "").trim();
		const exhaustedReason = edgeExhausted
			? `loop limit reached on ${back.from} -> ${back.to} (${prog.runs}/${prog.max})${detail ? `: ${detail}` : ""}`
			: roundExhausted
				? `round loop ceiling reached on ${back.from} -> ${back.to} (${roundSpent}/${MAX_TOTAL_LOOP_RUNS})${detail ? `: ${detail}` : ""}`
				: undefined;

		const { fwd, rev } = buildForwardAdjacency(wf);
		const existingPending = wf.pendingLoopReentries ? ownRecordValue(wf.pendingLoopReentries, back.to) : undefined;
		const edgeById = new Map(wf.edges.map((e) => [e.id, e]));
		const combinedBacks: GraphEdge[] = [];
		const combinedFromIds: string[] = [];
		if (existingPending) {
			for (const pe of existingPending.entries) {
				const prevEdge = edgeById.get(pe.edgeId);
				if (prevEdge && prevEdge.back && prevEdge.to === back.to && !combinedBacks.some((b) => b.id === prevEdge.id)) {
					combinedBacks.push(prevEdge);
					combinedFromIds.push(pe.fromNodeId);
				}
			}
		}
		if (!combinedBacks.some((b) => b.id === back.id)) {
			combinedBacks.push(back);
			combinedFromIds.push(node.id);
		}
		const { resetSet } = computeLoopResetScope(wf, back.to, combinedBacks, fwd);
		const siblings = findParallelSiblingsInResetSet(wf, back.to, combinedFromIds, resetSet, fwd, rev);

		const triggerSender = node.kind === "agent" ? node.assignedMember : undefined;
		if (siblings.running.length > 0 || existingPending) {
			if (back.failFast === true) {
				// `failFast` back-edge: immediately interrupt running parallel loop siblings instead of draining them.
				const pendingItems: Array<{ edge: GraphEdge; detail: string; sender?: string; fromNodeId: string }> = [];
				if (existingPending) {
					for (const pe of existingPending.entries) {
						const peEdge = edgeById.get(pe.edgeId);
						if (!peEdge || !peEdge.back || peEdge.to !== back.to || peEdge.id === back.id) continue;
						pendingItems.push({
							edge: peEdge,
							detail: pe.feedback,
							...(pe.triggerSender ? { sender: pe.triggerSender } : {}),
							fromNodeId: pe.fromNodeId,
						});
					}
					if (wf.pendingLoopReentries) {
						delete wf.pendingLoopReentries[back.to];
						if (Object.keys(wf.pendingLoopReentries).length === 0) delete wf.pendingLoopReentries;
					}
				}
				if (
					applyLoopBudgetBlock(ctx, wf, fx, [
						...pendingItems.map((p) => ({ edge: p.edge, fromNodeId: p.fromNodeId, feedback: p.detail })),
						{ edge: back, fromNodeId: node.id, feedback: detail },
					])
				) {
					preemptRunningSiblings(ctx, wf, siblings.running, fx);
					return;
				}
				const allFiring = [
					...pendingItems.map((p) => ({ edge: p.edge, detail: p.detail, sender: p.sender })),
					{ edge: back, detail, sender: triggerSender },
				];
				const chargedGroups = new Set<string>();
				let effectiveSender: string | undefined;
				for (const item of allFiring) {
					const itemSt = edgeState(wf, item.edge);
					itemSt.runs += 1;
					itemSt.token = "fired";
					if (item.edge.loopGroup && !chargedGroups.has(item.edge.loopGroup)) {
						chargedGroups.add(item.edge.loopGroup);
						loopGroupState(wf, item.edge.loopGroup).runs += 1;
					}
					if (item.sender) effectiveSender = item.sender;
				}
				const mergedFeedback = allFiring
					.map((item) => formatLoopFeedbackBlock(wf, item.edge, item.detail))
					.join("\n\n");
				reenterLoop(
					ctx,
					wf,
					back.to,
					allFiring.map((item) => item.edge),
					fx,
					mergedFeedback,
					effectiveSender,
				);
				return;
			}
			if (back.drain === true && !isExhausted) {
				// `drain` back-edge (`immediate` + `drain`): re-enter `back.to` immediately while detaching running
				// parallel read-only siblings onto their pinned `@cN` snapshot to steer late findings on completion.
				const pendingItems: Array<{ edge: GraphEdge; detail: string; sender?: string; exhausted?: boolean }> = [];
				if (existingPending) {
					for (const pe of existingPending.entries) {
						const peEdge = edgeById.get(pe.edgeId);
						if (!peEdge || !peEdge.back || peEdge.to !== back.to || peEdge.id === back.id) continue;
						const peProg = effectiveEdgeProgress(wf, peEdge);
						pendingItems.push({
							edge: peEdge,
							detail: pe.feedback,
							...(pe.triggerSender ? { sender: pe.triggerSender } : {}),
							exhausted: peProg.max !== undefined && peProg.runs >= peProg.max,
						});
					}
				}
				const allFiring = [
					...pendingItems.map((p) => ({ edge: p.edge, detail: p.detail, sender: p.sender })),
					{ edge: back, detail, sender: triggerSender },
				];
				const chargeableFiringEdges = [
					...pendingItems.filter((item) => item.exhausted !== true).map((item) => item.edge),
					...(edgeExhausted ? [] : [back]),
				];
				const projectedRoundSpent = roundSpent + loopBudgetUnitCount(chargeableFiringEdges);
				if (!pendingItems.some((item) => item.exhausted === true) && projectedRoundSpent <= MAX_TOTAL_LOOP_RUNS) {
					if (existingPending && wf.pendingLoopReentries) {
						delete wf.pendingLoopReentries[back.to];
						if (Object.keys(wf.pendingLoopReentries).length === 0) delete wf.pendingLoopReentries;
					}
					const nextActivation = (ownNodeEntry(wf, back.to)?.activations ?? 0) + 1;
					detachRunningSiblingsToDrain(
						ctx,
						wf,
						siblings.running,
						back.to,
						nextActivation,
						node,
						detail,
						fx,
					);
					const chargedGroups = new Set<string>();
					let effectiveSender: string | undefined;
					for (const item of allFiring) {
						const itemSt = edgeState(wf, item.edge);
						itemSt.runs += 1;
						itemSt.token = "fired";
						if (item.edge.loopGroup && !chargedGroups.has(item.edge.loopGroup)) {
							chargedGroups.add(item.edge.loopGroup);
							loopGroupState(wf, item.edge.loopGroup).runs += 1;
						}
						if (item.sender) effectiveSender = item.sender;
					}
					const mergedFeedback = allFiring
						.map((item) => formatLoopFeedbackBlock(wf, item.edge, item.detail))
						.join("\n\n");
					reenterLoop(
						ctx,
						wf,
						back.to,
						allFiring.map((item) => item.edge),
						fx,
						mergedFeedback,
						effectiveSender,
					);
					return;
				}
			}
			const entry: GraphPendingLoopEntry = {
				edgeId: back.id,
				fromNodeId: node.id,
				feedback: detail,
				...(triggerSender ? { triggerSender } : {}),
				...(isExhausted ? { exhausted: true, exhaustedReason } : {}),
				at: ctx.now,
			};
			if (!wf.pendingLoopReentries) {
				wf.pendingLoopReentries = Object.create(null) as Record<string, GraphPendingLoopReentry>;
			}
			const bucket = ownRecordValue(wf.pendingLoopReentries, back.to);
			if (bucket) {
				const idx = bucket.entries.findIndex((e) => e.edgeId === back.id);
				if (idx >= 0) bucket.entries[idx] = entry;
				else bucket.entries.push(entry);
			} else {
				wf.pendingLoopReentries[back.to] = {
					targetNodeId: back.to,
					entries: [entry],
					sinceAt: ctx.now,
				};
			}
			if (siblings.running.length > 0) {
				const fromLabel = nodeDisplayLabel(ctx.codenameOf, node);
				for (const sib of siblings.running) {
					if (sib.kind !== "agent" || !sib.assignedMember) continue;
					fx.siblingNotices.push({
						nodeId: sib.id,
						member: sib.assignedMember,
						...(sib.taskId ? { taskId: sib.taskId } : {}),
						fromNodeId: node.id,
						fromLabel,
						targetNodeId: back.to,
						summary: detail || `${node.id} returned fail`,
						...(isExhausted ? { exhausted: true } : {}),
					});
				}
			}
			return;
		}

		if (isExhausted) {
			const reason = exhaustedReason!;
			node.state = "blocked";
			node.blockReason = reason;
			node.blockedLoopEdges = [back.id];
			fx.blocked.push({ nodeId: node.id, reason });
			return;
		}

		st.runs += 1;
		st.token = "fired";
		if (back.loopGroup) loopGroupState(wf, back.loopGroup).runs += 1;
		const feedback = formatLoopFeedbackBlock(wf, back, detail);
		reenterLoop(ctx, wf, back.to, [back], fx, feedback, triggerSender);
		return;
	}

	// Check cycle budget on EVERY matched forward edge that carries `max=N` (e.g. `audit -> fix (fail, max=2)`).
	const boundedMatched: GraphEdge[] = [];
	const exhausted: Array<{ edge: GraphEdge; runs: number; effMax: number }> = [];
	for (const e of matched) {
		const prog = effectiveEdgeProgress(wf, e);
		if (prog.max === undefined) continue;
		boundedMatched.push(e);
		if (prog.runs >= prog.max) {
			exhausted.push({ edge: e, runs: prog.runs, effMax: prog.max });
		}
	}
	if (exhausted.length > 0) {
		const first = exhausted[0]!;
		const extraEdges =
			exhausted.length > 1
				? ` (+ ${exhausted.slice(1).map((x) => `${x.edge.from} -> ${x.edge.to} (${x.runs}/${x.effMax})`).join(", ")})`
				: "";
		const reason = `loop limit reached on ${first.edge.from} -> ${first.edge.to} (${first.runs}/${first.effMax})${extraEdges}${failReason ? `: ${failReason}` : ""}`;
		node.state = "blocked";
		node.blockReason = reason;
		node.blockedLoopEdges = exhausted.map((x) => x.edge.id);
		fx.blocked.push({ nodeId: node.id, reason });
		return;
	}
	if (boundedMatched.length > 0) {
		const projectedRoundSpent = totalRoundLoopRuns(wf) + loopBudgetUnitCount(boundedMatched);
		if (projectedRoundSpent > MAX_TOTAL_LOOP_RUNS) {
			const first = boundedMatched[0]!;
			const reason = `round loop ceiling reached on ${first.from} -> ${first.to} (${projectedRoundSpent}/${MAX_TOTAL_LOOP_RUNS})${failReason ? `: ${failReason}` : ""}`;
			node.state = "blocked";
			node.blockReason = reason;
			node.blockedLoopEdges = boundedMatched.map((e) => e.id);
			fx.blocked.push({ nodeId: node.id, reason });
			return;
		}
	}

	const isStandaloneReadOnlyEval =
		wf.nodeOrder.length === 1 && outs.length === 0 && node.kind === "agent" && node.readOnly === true && !wf.worktreeId;
	// A writable agent node with explicit pass/fail edges routes by verdict just like a verdict node
	// (`nodeRequiresExplicitVerdict`), so an unhandled fail verdict must block instead of settling.
	const isVerdictGate =
		isVerdictNode(node) || (node.kind === "agent" && outs.some((e) => e.when === "pass" || e.when === "fail"));
	// When an upstream verdict node feeds an explicit `join` consumer via a forward `pass` edge, do not
	// prematurely self-block on `fail`: mark the `pass` edge `"skipped"` so the downstream `join` evaluates
	// its `all` / `any` / `quorum(K)` policy (and `cancelRest` / `fail` routing or fail-closed block).
	const forwardsToExplicitJoin = outs.some((e) => {
		if (e.back || e.when !== "pass") return false;
		const dest = ownNodeEntry(wf, e.to);
		return Boolean(dest && dest.join !== undefined);
	});
	if (
		matched.length === 0 &&
		isVerdictGate &&
		node.verdict === "fail" &&
		!isStandaloneReadOnlyEval &&
		!forwardsToExplicitJoin
	) {
		const reason = failReason ?? `"${node.id}" returned fail and no outgoing edge handles fail`;
		node.state = "blocked";
		node.blockReason = reason;
		fx.blocked.push({ nodeId: node.id, reason });
		return;
	}

	const chargedGroups = new Set<string>();
	for (const e of outs) {
		const st = edgeState(wf, e);
		if (e.back) {
			// Node completed without taking this back-edge (e.g. passed on a later round): clear any stale
			// `fired` token from an earlier round while preserving its historical `runs` counter.
			st.token = "none";
			continue;
		}
		if (matched.includes(e)) {
			st.token = "fired";
			st.runs += 1;
			if (e.loopGroup && e.max !== undefined && !chargedGroups.has(e.loopGroup)) {
				chargedGroups.add(e.loopGroup);
				loopGroupState(wf, e.loopGroup).runs += 1;
			}
		} else {
			st.token = "skipped";
		}
	}
}

export function skipOutgoing(wf: GraphWorkflowRecord, nodeId: string): void {
	for (const e of wf.edges) {
		if (e.from !== nodeId || e.back) continue;
		const st = edgeState(wf, e);
		if (st.token === "none") st.token = "skipped";
	}
}

function collectExclusiveJoinPendingUpstream(
	wf: GraphWorkflowRecord,
	joinNodeId: string,
	pendingEdges: readonly GraphEdge[],
): Set<string> {
	const rev = new Map<string, string[]>();
	for (const e of wf.edges) {
		if (e.back) continue;
		const list = rev.get(e.to);
		if (list) list.push(e.from);
		else rev.set(e.to, [e.from]);
	}
	const candidates = new Set<string>();
	const queue: string[] = [];
	for (const pe of pendingEdges) {
		const src = ownNodeEntry(wf, pe.from);
		if (src && (src.state === "running" || src.state === "waiting") && pe.from !== joinNodeId && !candidates.has(pe.from)) {
			candidates.add(pe.from);
			queue.push(pe.from);
		}
	}
	while (queue.length > 0) {
		const cur = queue.shift()!;
		for (const prevId of rev.get(cur) ?? []) {
			if (prevId === joinNodeId || candidates.has(prevId)) continue;
			const prevNode = ownNodeEntry(wf, prevId);
			if (prevNode && (prevNode.state === "running" || prevNode.state === "waiting")) {
				candidates.add(prevId);
				queue.push(prevId);
			}
		}
	}
	let pruned = true;
	while (pruned) {
		pruned = false;
		for (const uid of [...candidates]) {
			const neededElsewhere = wf.edges.some((e) => {
				if (e.back || e.from !== uid || e.to === joinNodeId) return false;
				if (edgeState(wf, e).token === "skipped") return false;
				if (candidates.has(e.to)) return false;
				const dest = ownNodeEntry(wf, e.to);
				return Boolean(dest && dest.state !== "skipped" && dest.state !== "cancelled");
			});
			if (neededElsewhere) {
				candidates.delete(uid);
				pruned = true;
			}
		}
	}
	return candidates;
}

/**
 * Cancel/skip remaining pending upstream branches feeding `joinNodeId` when `cancelRest: true` resolves early.
 * Only preempts upstream running/waiting nodes that exclusively serve `joinNodeId` (preserving shared ancestors
 * that also feed other active/waiting downstream branches).
 */
function preemptJoinPendingUpstream(
	ctx: TransitionCtx,
	wf: GraphWorkflowRecord,
	joinNodeId: string,
	pendingEdges: readonly GraphEdge[],
	fx: Effects,
): void {
	for (const pe of pendingEdges) {
		edgeState(wf, pe).token = "skipped";
	}
	const candidates = collectExclusiveJoinPendingUpstream(wf, joinNodeId, pendingEdges);
	if (candidates.size === 0) return;

	const runningVictims: GraphNodeRecord[] = [];
	for (const uid of candidates) {
		const u = ownNodeEntry(wf, uid);
		if (!u) continue;
		if (u.state === "running") {
			runningVictims.push(u);
		} else if (u.state === "waiting") {
			u.state = "skipped";
			clearRoundOutcome(u);
			u.updatedAt = ctx.now;
			skipOutgoing(wf, u.id);
		}
	}
	if (runningVictims.length > 0) {
		preemptRunningSiblings(ctx, wf, runningVictims, fx);
	}
}

function detachJoinPendingUpstreamToDrain(
	ctx: TransitionCtx,
	wf: GraphWorkflowRecord,
	joinNode: GraphNodeRecord,
	pendingEdges: readonly GraphEdge[],
	reworkTargetNodeId: string,
	reworkActivation: number,
	triggerNode: GraphNodeRecord,
	triggerSummary: string,
	fx: Effects,
): void {
	for (const pe of pendingEdges) {
		edgeState(wf, pe).token = "skipped";
	}
	const candidates = collectExclusiveJoinPendingUpstream(wf, joinNode.id, pendingEdges);
	if (candidates.size === 0) return;
	const runningDrainers: GraphNodeRecord[] = [];
	for (const uid of candidates) {
		const u = ownNodeEntry(wf, uid);
		if (!u) continue;
		if (u.state === "running") {
			runningDrainers.push(u);
		} else if (u.state === "waiting") {
			u.state = "skipped";
			clearRoundOutcome(u);
			u.updatedAt = ctx.now;
			skipOutgoing(wf, u.id);
		}
	}
	if (runningDrainers.length > 0) {
		detachRunningSiblingsToDrain(
			ctx,
			wf,
			runningDrainers,
			reworkTargetNodeId,
			reworkActivation,
			triggerNode,
			triggerSummary,
			fx,
		);
	}
}

function evaluateExplicitJoinNode(
	ctx: TransitionCtx,
	wf: GraphWorkflowRecord,
	node: GraphNodeRecord,
	fwdIn: readonly GraphEdge[],
	fx: Effects,
): boolean {
	const total = fwdIn.length;
	const firedEdges: GraphEdge[] = [];
	const skippedEdges: GraphEdge[] = [];
	const pendingEdges: GraphEdge[] = [];
	for (const e of fwdIn) {
		const tok = edgeState(wf, e).token;
		if (tok === "fired") firedEdges.push(e);
		else if (tok === "skipped") skippedEdges.push(e);
		else pendingEdges.push(e);
	}

	// Pure untaken-branch cascade: when every incoming edge was skipped solely because its upstream branch
	// was skipped (never executed), propagate `skipped` without treating it as a verdict failure.
	if (
		pendingEdges.length === 0 &&
		firedEdges.length === 0 &&
		skippedEdges.length > 0 &&
		skippedEdges.every((e) => {
			const src = ownNodeEntry(wf, e.from);
			return Boolean(src && src.state === "skipped");
		})
	) {
		node.state = "skipped";
		node.updatedAt = ctx.now;
		skipOutgoing(wf, node.id);
		return true;
	}

	const policy = node.join ?? "all";
	const isSettle = policy === "settle";
	const required =
		policy === "all"
			? total
			: policy === "any" || isSettle
				? 1
				: Math.min(total, Math.max(1, Math.floor(policy)));
	const thresholdMet = firedEdges.length >= required;
	const thresholdImpossible = firedEdges.length + pendingEdges.length < required;
	const effectiveOnFail = isSettle ? "collect" : (node.onFail ?? (node.cancelRest === true ? "cancel" : "collect"));
	const winImmediate = !isSettle && node.cancelRest === true && thresholdMet;
	const failImmediate = !isSettle && effectiveOnFail !== "collect" && thresholdImpossible;
	const canResolve = winImmediate || failImmediate || pendingEdges.length === 0;
	if (!canResolve) return false;

	const policyLabel = policy === "all" ? "all" : policy === "any" ? "any" : isSettle ? "settle" : `quorum ${required}`;

	if (!thresholdMet && pendingEdges.length > 0 && effectiveOnFail === "drain") {
		// Match `routeCompletion`: a matching back-edge takes priority over forward `fail`/`always` edges,
		// so drain target, budget check, and late-finding routing all follow the actual fail route.
		const failVerdict = { kind: node.kind, verdict: "fail" as const };
		const matchedFailEdges = wf.edges.filter((e) => e.from === node.id && edgeMatchesOutcome(e, failVerdict));
		const failBack = matchedFailEdges.find((e) => e.back);
		const failOut = failBack ?? matchedFailEdges[0];
		const forwardBudgetExhausted =
			!failBack &&
			matchedFailEdges.some((e) => {
				const prog = effectiveEdgeProgress(wf, e);
				return prog.max !== undefined && prog.runs >= prog.max;
			});
		const failProg = failOut ? effectiveEdgeProgress(wf, failOut) : undefined;
		const canReenterNow = Boolean(
			failOut &&
				!forwardBudgetExhausted &&
				(failProg?.max === undefined || failProg.runs < failProg.max) &&
				totalRoundLoopRuns(wf) < MAX_TOTAL_LOOP_RUNS,
		);
		if (!canReenterNow) {
			// Loop budget exhausted (or no fail route): wait for remaining branches to finish so all findings collect into [WF BLOCKED].
			return false;
		}
		let firstFailedNode: GraphNodeRecord = node;
		let firstFailedSummary = "";
		for (const se of skippedEdges) {
			const src = ownNodeEntry(wf, se.from);
			if (src && src.state !== "skipped") {
				firstFailedNode = src;
				firstFailedSummary = (src.outputSummary ?? src.blockReason ?? "").trim();
				break;
			}
		}
		const nextAct = (ownNodeEntry(wf, failOut!.to)?.activations ?? 0) + 1;
		detachJoinPendingUpstreamToDrain(
			ctx,
			wf,
			node,
			pendingEdges,
			failOut!.to,
			nextAct,
			firstFailedNode,
			firstFailedSummary,
			fx,
		);
	} else if (pendingEdges.length > 0) {
		preemptJoinPendingUpstream(ctx, wf, node.id, pendingEdges, fx);
	}

	delete node.enteredVia;
	delete node.enteredViaEdges;

	if (thresholdMet) {
		if (node.kind === "join") {
			node.activations += 1;
			node.updatedAt = ctx.now;
			wf.activitySeq += 1;
			clearRoundOutcome(node);
			node.verdict = "pass";
			node.state = "passed";
			const passParts: string[] = [];
			let sharedWs: GraphWorkspaceRef | undefined;
			let wsConflict = false;
			for (const fe of firedEdges) {
				const src = ownNodeEntry(wf, fe.from);
				if (src?.outputSummary?.trim() && passParts.length < 3) {
					passParts.push(`[${src.id}] ${clipText(redactCommandSecrets(src.outputSummary.trim()), 140, "…")}`);
				}
				if (src?.workspace && !wsConflict) {
					if (!sharedWs) sharedWs = src.workspace;
					else if (sharedWs.path !== src.workspace.path) {
						sharedWs = undefined;
						wsConflict = true;
					}
				}
			}
			const failedNoteParts: string[] = [];
			if (isSettle && skippedEdges.length > 0) {
				for (const se of skippedEdges) {
					const src = ownNodeEntry(wf, se.from);
					if (!src || src.state === "skipped") continue;
					const reason = (src.blockReason ?? src.outputSummary ?? "failed").trim();
					if (failedNoteParts.length < 3) {
						failedNoteParts.push(`[${src.id} FAILED] ${clipText(redactCommandSecrets(reason), 100, "…")}`);
					}
				}
			}
			const combinedParts = [...passParts, ...failedNoteParts];
			const summaryBody =
				combinedParts.length > 0 ? combinedParts.join(" | ") : `${policyLabel}: ${firedEdges.length}/${total} passed`;
			node.outputSummary = clipText(summaryBody, MAX_UPSTREAM_SUMMARY_CHARS, "…");
			if (sharedWs) node.workspace = { ...sharedWs };
			else if (wf.workspace) node.workspace = { ...wf.workspace };
			routeCompletion(ctx, wf, node, fx);
			return true;
		}
		return activateNode(ctx, wf, node, fx);
	}

	const failedParts: string[] = [];
	for (const se of skippedEdges) {
		const src = ownNodeEntry(wf, se.from);
		if (!src || src.state === "skipped") continue;
		const text = (src.outputSummary ?? src.blockReason ?? "failed").trim();
		if (text && failedParts.length < 4) {
			failedParts.push(`[${src.id}] ${clipText(redactCommandSecrets(text), 160, "…")}`);
		}
	}
	const failDetail = `join "${node.id}" (${policyLabel}: ${firedEdges.length}/${total} passed) failed${failedParts.length > 0 ? `: ${failedParts.join(" | ")}` : ""}`;
	if (node.kind === "join") node.activations += 1;
	node.updatedAt = ctx.now;
	wf.activitySeq += 1;
	clearRoundOutcome(node);
	node.verdict = "fail";
	node.state = "failed";
	node.outputSummary = clipText(failDetail, MAX_UPSTREAM_SUMMARY_CHARS, "…");
	routeCompletion(ctx, wf, node, fx, failDetail);
	return true;
}
/** Advance joins to a fixed point: resolve external edges, activate entry nodes, skip all-null joins, activate satisfied joins. */
export function advanceInLock(
	ctx: TransitionCtx,
	wf: GraphWorkflowRecord,
	fx: Effects,
	activateEntries = false,
	options?: {
		/**
		 * Forward-edge target nodes explicitly unlocked by `update_wf({ extendCycles })`: activate ready ones
		 * BEFORE `flushPendingLoopReentries` so a pending sibling back-edge cannot pre-emptively reset their
		 * freshly fired forward token before they start running.
		 */
		unfreezeNodeIds?: ReadonlySet<string>;
	},
): boolean {
	let dirty = false;
	if (activateEntries) {
		for (const id of wf.entryNodes) {
			const node = ownNodeEntry(wf, id);
			if (!node || node.state !== "waiting") continue;
			if (activateNode(ctx, wf, node, fx)) dirty = true;
		}
	}
	if (options?.unfreezeNodeIds && options.unfreezeNodeIds.size > 0) {
		for (const id of wf.nodeOrder) {
			if (!options.unfreezeNodeIds.has(id)) continue;
			const node = ownNodeEntry(wf, id);
			if (!node || node.state !== "waiting") continue;
			const fwdIn = wf.edges.filter((e) => e.to === id && !e.back);
			if (fwdIn.length === 0) continue;
			if (node.join !== undefined || node.kind === "join") {
				if (evaluateExplicitJoinNode(ctx, wf, node, fwdIn, fx)) {
					dirty = true;
				}
				continue;
			}
			const tokens = fwdIn.map((e) => edgeState(wf, e).token);
			if (tokens.some((t) => t === "none") || tokens.every((t) => t === "skipped")) continue;
			delete node.enteredVia;
			delete node.enteredViaEdges;
			if (activateNode(ctx, wf, node, fx)) dirty = true;
		}
	}
	let changed = true;
	while (changed) {
		changed = false;
		if (flushPendingLoopReentries(ctx, wf, fx)) {
			changed = true;
			dirty = true;
		}
		const { fwd } = buildForwardAdjacency(wf);
		const frozenByPending = computePendingReentryFrozenNodes(wf, fwd);
		for (const e of wf.edges) {
			if (ownNodeEntry(wf, e.from)) continue;
			const st = edgeState(wf, e);
			if (st.token !== "none") continue;
			const token = evaluateExternalEdge(ctx, e);
			if (token === "none") continue;
			st.token = token;
			if (token === "fired") st.runs += 1;
			changed = true;
			dirty = true;
		}
		for (const id of wf.nodeOrder) {
			const node = ownNodeEntry(wf, id);
			if (!node || node.state !== "waiting") continue;
			if (frozenByPending.has(id)) continue;
			const fwdIn = wf.edges.filter((e) => e.to === id && !e.back);
			if (fwdIn.length === 0) continue;
			if (node.join !== undefined || node.kind === "join") {
				if (evaluateExplicitJoinNode(ctx, wf, node, fwdIn, fx)) {
					changed = true;
					dirty = true;
				}
				continue;
			}
			const tokens = fwdIn.map((e) => edgeState(wf, e).token);
			if (tokens.some((t) => t === "none")) continue;
			if (tokens.every((t) => t === "skipped")) {
				node.state = "skipped";
				node.updatedAt = ctx.now;
				skipOutgoing(wf, id);
				changed = true;
				dirty = true;
				continue;
			}
			delete node.enteredVia;
			delete node.enteredViaEdges;
			if (activateNode(ctx, wf, node, fx)) {
				changed = true;
				dirty = true;
			}
		}
	}
	if (dirty) wf.updatedAt = ctx.now;
	return dirty;
}

// ---------------------------------------------------------------------------
// Pure in-lock lifecycle transitions (quiescence, delivery, run, failure, settle, rework, cancel)
// ---------------------------------------------------------------------------

/** Pure quiescence settlement state transition using pre-sampled worktree and external-edge status. */
export function settleQuiescenceInLock(
	wf: GraphWorkflowRecord,
	options: {
		now: number;
		hasPendingExternal: boolean;
		freshBlocked: ReadonlyArray<{ nodeId: string; reason: string }>;
		lookupWorktree: (id: string) => PreSampledWorktreeStatus | undefined;
		isNonReadOnlyManager: (node: GraphNodeRecord) => boolean;
	},
): QuiescenceSettlementDecision | undefined {
	if (wf.status !== "running") return undefined;
	if (!isWorkflowQuiescent(wf) || options.hasPendingExternal) {
		return undefined;
	}

	const nodes = Object.values(wf.nodes);
	const blockedNode = nodes.find((n) => n.state === "blocked");
	if (blockedNode) {
		wf.status = "blocked";
		wf.notifiedSeq = wf.activitySeq;
		wf.updatedAt = options.now;
		const reason =
			options.freshBlocked.find((b) => b.nodeId === blockedNode.id)?.reason ??
			blockedNode.blockReason ??
			"workflow blocked";
		return {
			kind: "blocked",
			snapshot: structuredClone(wf),
			blockedNode: structuredClone(blockedNode),
			reason,
		};
	}

	// A node task was cancelled (e.g. cascade cancellation) and nothing is running or blocked: settle the whole workflow as cancelled instead of treating it as a clean completion.
	const cancelledNodes = nodes.filter((n) => n.state === "cancelled");
	if (cancelledNodes.length > 0) {
		wf.status = "cancelled";
		delete wf.pendingLoopReentries;
		wf.notifiedSeq = wf.activitySeq;
		wf.updatedAt = options.now;
		const reason = cancelledNodes
			.map((n) => `node "${n.id}": ${n.blockReason ?? "task was cancelled"}`)
			.join("; ");
		return { kind: "cancelled", snapshot: structuredClone(wf), reason };
	}

	// Reached clean completion! Check whether this pipeline holds an active git worktree.
	let wt = wf.worktreeId ? options.lookupWorktree(wf.worktreeId) : undefined;
	// Defensive invariant: if any step task of this workflow unexpectedly holds a live non-department worktree
	// on disk while `wf.worktreeId` is unset, NEVER auto-archive as `completed` and strand an orphan worktree.
	if (!wt && !wf.worktreeId) {
		const stepIds = new Set<string>();
		for (const n of nodes) {
			if (n.taskId) stepIds.add(n.taskId);
			if (n.historyTaskIds) {
				for (const hid of n.historyTaskIds) stepIds.add(hid);
			}
		}
		for (const stepId of stepIds) {
			const candidate = options.lookupWorktree(stepId);
			if (!candidate || !candidate.isLivePipelineCandidate) continue;
			wt = candidate;
			wf.worktreeId = candidate.taskId;
			break;
		}
	}
	const hasLiveWt = Boolean(wt && wt.isLiveNonDept);
	// A running workflow cannot legitimately have its live worktree record cleaned up from under it; if its
	// pipeline worktree record or directory is missing, stop at awaiting_settlement instead of treating the
	// vanished worktree as "no worktree" and archiving the pipeline as completed.
	const ownsPipelineWorktree = Boolean(wf.worktreeId);
	// Non-read-only manager steps run on their standing `dept-*` branch (or non-Git workspace) rather than a
	// pipeline worktree (`wf.worktreeId` is unset). Hold them in `awaiting_settlement` so the superior can
	// accept, request rework round #2 via `create_wf({ wfId })`, or cancel via `finish_wf` before archiving
	// or auto-dissolving a temporary department.
	const hasExecutedNonReadOnlyManager = nodes.some(
		(n) => n.state !== "skipped" && options.isNonReadOnlyManager(n),
	);
	if (hasLiveWt || ownsPipelineWorktree || hasExecutedNonReadOnlyManager) {
		wf.status = "awaiting_settlement";
		wf.notifiedSeq = wf.activitySeq;
		wf.updatedAt = options.now;
		wf.enteredSettlementAt = wf.updatedAt;
		return { kind: "awaiting_settlement", snapshot: structuredClone(wf) };
	}

	// Pure read-only (or no-worktree) pipeline: auto-complete and archive immediately (0 finish_wf calls!).
	wf.status = "completed";
	wf.notifiedSeq = wf.activitySeq;
	wf.updatedAt = options.now;
	return { kind: "completed", snapshot: structuredClone(wf) };
}

export function applyRunOutcomeInLock(
	ctx: TransitionCtx,
	wf: GraphWorkflowRecord,
	nodeId: string,
	activation: number,
	apply: (node: GraphNodeRecord, wf: GraphWorkflowRecord, now: number) => string | undefined,
	fx: Effects,
): { id: string; owner: string; ownerDepartment: string; ok: boolean; detail: string | undefined } | undefined {
	const node = ownNodeEntry(wf, nodeId);
	if (!node || wf.status !== "running" || node.state !== "running" || node.activations !== activation) {
		return undefined;
	}
	const failReason = apply(node, wf, ctx.now);
	const ok = node.verdict === "pass";
	const detail = ok ? node.outputSummary : failReason || node.outputSummary;
	releaseNodeSnapshotRef(wf, node, fx);
	node.updatedAt = ctx.now;
	routeCompletion(ctx, wf, node, fx, failReason);
	advanceInLock(ctx, wf, fx);
	return { id: wf.id, owner: wf.owner, ownerDepartment: wf.ownerDepartment, ok, detail };
}

export interface TaskDeliveredTransitionInput {
	taskId: string;
	workflowNodeId: string;
	senderName: string;
	senderLabel: string;
	deliverableVersion: number;
	summaryLine: string;
	summary: string;
	body: string;
	deliverablePath?: string;
	explicitVerdict?: DeliverableVerdict;
	selfVerifySummary?: string;
	outputData?: Record<string, unknown>;
	risksCount?: number;
	safeBrief?: DeliverableDecisionBrief;
	preEndDigest?: string;
	preWorkspace?: GraphWorkspaceRef;
	recordPoolRoute?: (wf: GraphWorkflowRecord, node: GraphNodeRecord, senderName: string) => void;
}

export type TaskDeliveredTransitionResult =
	| "ignore"
	| "refreshed"
	| {
			status: "routed";
			wf: { id: string; owner: string; ownerDepartment: string };
			verdict?: "pass" | "fail";
			/** Evaluated content digest bound to the node at delivery time (e.g. `"git:<treeSha>"`). */
			artifactDigest?: string;
			/** True when the bound content or integration snapshot drifted/changed during execution. */
			artifactStaleOnComplete?: boolean;
			/** Workflow worktree ID associated with this workflow when isolated. */
			worktreeId?: string;
			/** Present when this delivery completed a cooperative `effective: "handoff"` and re-dispatched the same node to `handoffTo`. */
			handoffTo?: string;
	  };

const MAX_LATE_DRAIN_NOTES_PER_KEY = 12;

function appendWorkflowLateDrainNote(wf: GraphWorkflowRecord, recipientKey: string, noteLine: string): void {
	if (!recipientKey) return;
	wf.notes ??= Object.create(null) as Record<string, string[]>;
	const existing = Object.hasOwn(wf.notes, recipientKey) ? wf.notes[recipientKey]! : [];
	wf.notes[recipientKey] = [noteLine, ...existing].slice(0, MAX_LATE_DRAIN_NOTES_PER_KEY);
}

function applyDrainedTaskDeliveredInLock(
	ctx: TransitionCtx,
	wf: GraphWorkflowRecord,
	drainIdx: number,
	input: TaskDeliveredTransitionInput,
	fx: Effects,
): TaskDeliveredTransitionResult {
	const list = wf.drainingTasks ?? [];
	const drainEntry = list[drainIdx]!;
	const remaining = list.filter((_, i) => i !== drainIdx);
	if (remaining.length > 0) wf.drainingTasks = remaining;
	else delete wf.drainingTasks;

	const origNode = ownNodeEntry(wf, drainEntry.nodeId);
	const verdict: "pass" | "fail" = input.explicitVerdict === "fail" ? "fail" : "pass";
	if (origNode) {
		finalizeNodeAttempt(origNode, input.taskId, {
			status: verdict === "fail" ? "failed" : "done",
			finishedAt: ctx.now,
			executor: input.senderName,
			verdict,
			deliverablePath: input.deliverablePath,
			artifactRev: drainEntry.sourceRev,
		});
	}
	maybeQueueSnapshotCleanup(wf, drainEntry.snapshotWorktreeId, fx);

	if (verdict === "fail") {
		const reworkNode = ownNodeEntry(wf, drainEntry.reworkTargetNodeId);
		const reworkStillRunning = Boolean(reworkNode && reworkNode.state === "running");
		const revTag = formatContentRev(drainEntry.sourceRev) ?? (drainEntry.sourceCommit ? drainEntry.sourceCommit.slice(0, 8) : "snapshot");
		const cleanSummary = clipText(redactCommandSecrets((input.summary || input.body || "failed").trim()), 320, "…");
		const noteRecipient = reworkNode?.assignedMember ?? reworkNode?.target ?? wf.owner;
		appendWorkflowLateDrainNote(
			wf,
			noteRecipient,
			`[late @${revTag} · ${drainEntry.nodeId}(${input.senderLabel})] ${cleanSummary}${input.deliverablePath ? ` (${input.deliverablePath})` : ""}`,
		);
		fx.lateDrainFeedback.push({
			fromNodeId: drainEntry.nodeId,
			fromMember: input.senderName,
			fromLabel: input.senderLabel,
			reworkTargetNodeId: drainEntry.reworkTargetNodeId,
			...(reworkStillRunning && reworkNode?.assignedMember ? { liveExecutor: reworkNode.assignedMember } : {}),
			...(reworkStillRunning && reworkNode?.taskId ? { liveReworkTaskId: reworkNode.taskId } : {}),
			summary: input.summary || input.body,
			...(input.deliverablePath ? { deliverablePath: input.deliverablePath } : {}),
			...(drainEntry.sourceRev !== undefined ? { sourceRev: drainEntry.sourceRev } : {}),
			...(drainEntry.sourceCommit ? { sourceCommit: drainEntry.sourceCommit } : {}),
			...(drainEntry.snapshotWorktreeId ? { snapshotWorktreeId: drainEntry.snapshotWorktreeId } : {}),
		});
	}

	wf.updatedAt = ctx.now;
	advanceInLock(ctx, wf, fx);
	return {
		status: "routed",
		wf: { id: wf.id, owner: wf.owner, ownerDepartment: wf.ownerDepartment },
		verdict,
	};
}

export function applyTaskDeliveredInLock(
	ctx: TransitionCtx,
	wf: GraphWorkflowRecord,
	input: TaskDeliveredTransitionInput,
	fx: Effects,
): TaskDeliveredTransitionResult {
	if (wf.status === "running" && wf.drainingTasks?.length) {
		const drainIdx = wf.drainingTasks.findIndex((d) => d.taskId === input.taskId);
		if (drainIdx >= 0) {
			return applyDrainedTaskDeliveredInLock(ctx, wf, drainIdx, input, fx);
		}
	}
	const node = ownNodeEntry(wf, input.workflowNodeId);
	if (
		!node ||
		wf.status !== "running" ||
		node.historyTaskIds?.includes(input.taskId) ||
		(node.taskId !== undefined && node.taskId !== input.taskId)
	) {
		return "ignore";
	}
	node.taskId ??= input.taskId;
	node.assignedMember = input.senderName;
	node.updatedAt = ctx.now;
	if (!node.readOnly && !wf.contributors.includes(input.senderName)) {
		wf.contributors.push(input.senderName);
	}
	// Cooperative handoff interception: when `pendingHandoff.fromTaskId === input.taskId`, treat this delivery as
	// an in-place handover to the rebound target (do NOT advance downstream edges, burn loop counts, or demand a
	// final pass/fail verdict from the outgoing executor).
	if (node.state === "running" && node.pendingHandoff?.fromTaskId === input.taskId) {
		const pending = node.pendingHandoff;
		let rev: number | undefined;
		if (workflowHasMutableContent(wf) && input.preEndDigest) {
			rev = recordWorkflowContentRevision(wf, input.preEndDigest, ctx.now);
		}
		if (input.preWorkspace) {
			const ws: GraphWorkspaceRef = {
				...input.preWorkspace,
				...(rev !== undefined ? { contentRev: rev } : {}),
			};
			node.workspace = ws;
			wf.workspace = ws;
		}
		const prevAttempt =
			node.attempts?.find((a) => a.taskId === input.taskId)?.attempt ?? Math.max(1, node.activations);
		finalizeNodeAttempt(node, input.taskId, {
			status: "handed_off",
			finishedAt: ctx.now,
			executor: input.senderName,
			deliverablePath: input.deliverablePath,
			...(rev !== undefined ? { artifactRev: rev } : {}),
			...(pending.note ? { handoffNote: pending.note } : {}),
		});
		node.historyTaskIds = [...(node.historyTaskIds ?? []), input.taskId];
		delete node.taskId;
		delete node.assignedMember;
		delete node.pendingHandoff;
		clearRoundOutcome(node);
		const revLabel = formatContentRev(rev);
		const handoffLines = [
			`[HANDOFF FROM ${input.senderLabel} (attempt #${prevAttempt} -> binding v${nodeBindingVersion(node)})]`,
			...(pending.note ? [`Supervisor handoff note: ${clipText(redactCommandSecrets(pending.note), 400, "…")}`] : []),
			...(revLabel ? [`Current worktree content revision: ${revLabel}`] : []),
			...(input.deliverablePath ? [`Outgoing handover deliverable: ${input.deliverablePath}`] : []),
			`Outgoing progress summary:\n${input.summaryLine}`,
			"Continue this node from the checkpointed state above and call deliver() when finished.",
		];
		node.handoffContext = handoffLines.join("\n");
		node.activations += 1;
		wf.updatedAt = ctx.now;
		fx.dispatch.push({ nodeId: node.id });
		return {
			status: "routed",
			wf: { id: wf.id, owner: wf.owner, ownerDepartment: wf.ownerDepartment },
			handoffTo: node.target,
		};
	}
	input.recordPoolRoute?.(wf, node, input.senderName);
	node.outputSummary = input.summaryLine;
	if (input.outputData) node.outputData = input.outputData;
	else delete node.outputData;
	if (input.deliverablePath) node.outputPath = input.deliverablePath;
	const cleanSelfVerify = input.selfVerifySummary?.trim()
		? clipText(redactCommandSecrets(input.selfVerifySummary.trim()), 160, "…")
		: undefined;
	if (cleanSelfVerify) node.selfVerifySummary = cleanSelfVerify;
	else delete node.selfVerifySummary;
	if (typeof input.risksCount === "number" && Number.isFinite(input.risksCount) && input.risksCount > 0) {
		node.risksCount = Math.floor(input.risksCount);
	} else {
		delete node.risksCount;
	}
	if (input.safeBrief) node.deliverableBrief = input.safeBrief;
	else delete node.deliverableBrief;
	node.evaluatedVersion = input.deliverableVersion;
	if (node.readOnly && node.snapshotId) {
		const startDigest = node.startArtifactDigest;
		const endDigest = input.preEndDigest;
		if (startDigest && endDigest && startDigest === endDigest && endDigest.startsWith("git:")) {
			node.artifactDigest = endDigest;
			delete node.artifactStaleOnComplete;
		} else if (startDigest || endDigest) {
			node.artifactStaleOnComplete = true;
			delete node.artifactDigest;
			delete node.artifactRev;
		} else {
			delete node.artifactDigest;
			delete node.artifactRev;
			delete node.artifactStaleOnComplete;
		}
		delete node.startArtifactDigest;
	} else if (workflowHasMutableContent(wf)) {
		const pinnedOnSnapshot = Boolean(node.snapshotWorktreeId);
		const endDigest = pinnedOnSnapshot ? (node.startArtifactDigest ?? input.preEndDigest) : input.preEndDigest;
		if (node.readOnly) {
			const startDigest = node.startArtifactDigest;
			if (startDigest && endDigest && startDigest !== endDigest) {
				node.artifactStaleOnComplete = true;
				delete node.artifactDigest;
				delete node.artifactRev;
			} else if (endDigest) {
				const rev = recordWorkflowContentRevision(wf, endDigest, ctx.now);
				node.artifactDigest = endDigest;
				if (rev !== undefined) node.artifactRev = rev;
				delete node.artifactStaleOnComplete;
			} else {
				delete node.artifactDigest;
				delete node.artifactRev;
				delete node.artifactStaleOnComplete;
			}
			delete node.startArtifactDigest;
		} else {
			if (endDigest) {
				const rev = recordWorkflowContentRevision(wf, endDigest, ctx.now);
				node.artifactDigest = endDigest;
				if (rev !== undefined) node.artifactRev = rev;
			} else {
				delete node.artifactDigest;
				delete node.artifactRev;
			}
			delete node.artifactStaleOnComplete;
			delete node.startArtifactDigest;
		}
	}
	if (!node.readOnly && input.preWorkspace) {
		const ws: GraphWorkspaceRef = {
			...input.preWorkspace,
			...(node.artifactRev !== undefined ? { contentRev: node.artifactRev } : {}),
		};
		node.workspace = ws;
		wf.workspace = ws;
	}
	releaseNodeSnapshotRef(wf, node, fx);
	if (node.state !== "running") return "refreshed";
	let failReason: string | undefined;
	const needsVerdict = nodeRequiresExplicitVerdict(wf, node);
	if (needsVerdict) {
		if (input.explicitVerdict === undefined) {
			const reason = `Node "${node.id}" drives conditional/gate workflow routing and completed without an explicit deliver({ verdict: "pass" | "fail" }).`;
			node.state = "blocked";
			node.blockReason = reason;
			finalizeNodeAttempt(node, input.taskId, {
				status: "failed",
				finishedAt: ctx.now,
				executor: input.senderName,
				deliverablePath: node.outputPath,
				artifactRev: node.artifactRev,
			});
			fx.blocked.push({ nodeId: node.id, reason });
			advanceInLock(ctx, wf, fx);
			return {
				status: "routed",
				wf: { id: wf.id, owner: wf.owner, ownerDepartment: wf.ownerDepartment },
				verdict: node.verdict,
			};
		}
		const passed = input.explicitVerdict === "pass";
		node.verdict = input.explicitVerdict;
		node.state = passed ? "passed" : "failed";
		if (!passed) {
			failReason = `Evaluation by ${input.senderLabel} returned fail: ${clipText(redactCommandSecrets(input.summary || input.body), 420, "…")}`;
		}
	} else {
		if (input.explicitVerdict) {
			node.verdict = input.explicitVerdict;
			node.state = node.readOnly ? (input.explicitVerdict === "pass" ? "passed" : "failed") : "done";
		} else {
			node.state = "done";
		}
	}
	finalizeNodeAttempt(node, input.taskId, {
		status: node.state === "failed" ? "failed" : "done",
		finishedAt: ctx.now,
		executor: input.senderName,
		verdict: node.verdict,
		deliverablePath: node.outputPath,
		artifactRev: node.artifactRev,
	});
	routeCompletion(ctx, wf, node, fx, failReason);
	advanceInLock(ctx, wf, fx);
	return {
		status: "routed",
		wf: { id: wf.id, owner: wf.owner, ownerDepartment: wf.ownerDepartment },
		verdict: node.verdict,
		...(node.artifactDigest ? { artifactDigest: node.artifactDigest } : {}),
		...(node.artifactStaleOnComplete ? { artifactStaleOnComplete: true } : {}),
		...(wf.worktreeId ? { worktreeId: wf.worktreeId } : {}),
	};
}

export function applyTaskFailedInLock(
	wf: GraphWorkflowRecord,
	input: {
		taskId: string;
		workflowNodeId: string;
		reason: string;
		fallbackText?: string;
		reportPath?: string;
		senderName?: string;
		senderLabel?: string;
		preEndDigest?: string;
	},
	fx: Effects,
	now: number,
	ctx?: TransitionCtx,
): { wf: { id: string; owner: string; ownerDepartment: string }; senderName?: string; handoffTo?: string; absorbedBySettle?: boolean } | undefined {
	if (wf.status === "running" && wf.drainingTasks?.length) {
		const drainIdx = wf.drainingTasks.findIndex((d) => d.taskId === input.taskId);
		if (drainIdx >= 0) {
			const drainEntry = wf.drainingTasks[drainIdx]!;
			const remaining = wf.drainingTasks.filter((_, i) => i !== drainIdx);
			if (remaining.length > 0) wf.drainingTasks = remaining;
			else delete wf.drainingTasks;
			const origNode = ownNodeEntry(wf, drainEntry.nodeId);
			if (origNode) {
				finalizeNodeAttempt(origNode, input.taskId, {
					status: "failed",
					finishedAt: now,
					executor: input.senderName ?? drainEntry.member,
					deliverablePath: input.reportPath,
				});
			}
			maybeQueueSnapshotCleanup(wf, drainEntry.snapshotWorktreeId, fx);
			wf.updatedAt = now;
			return {
				wf: { id: wf.id, owner: wf.owner, ownerDepartment: wf.ownerDepartment },
				senderName: input.senderName ?? drainEntry.member,
			};
		}
	}
	const cur = ownNodeEntry(wf, input.workflowNodeId);
	if (!cur || wf.status !== "running" || cur.state !== "running" || cur.taskId !== input.taskId) {
		return undefined;
	}
	releaseNodeSnapshotRef(wf, cur, fx);
	const executor = input.senderName ?? cur.assignedMember;
	if (executor) cur.assignedMember = executor;
	// Cooperative handoff fallback: if the outgoing executor fails/times out/aborts while handing off,
	// transfer execution to the rebound target cleanly from the checkpointed state instead of deadlocking.
	if (cur.pendingHandoff?.fromTaskId === input.taskId) {
		const pending = cur.pendingHandoff;
		let rev: number | undefined;
		if (workflowHasMutableContent(wf) && input.preEndDigest) {
			rev = recordWorkflowContentRevision(wf, input.preEndDigest, now);
		}
		if (executor && !cur.readOnly && !wf.contributors.includes(executor)) {
			wf.contributors.push(executor);
		}
		const prevAttempt =
			cur.attempts?.find((a) => a.taskId === input.taskId)?.attempt ?? Math.max(1, cur.activations);
		finalizeNodeAttempt(cur, input.taskId, {
			status: "handed_off",
			finishedAt: now,
			executor,
			deliverablePath: input.reportPath,
			...(rev !== undefined ? { artifactRev: rev } : {}),
			handoffNote: pending.note
				? `${pending.note} (fallback after outgoing error)`
				: "fallback after outgoing error",
		});
		cur.historyTaskIds = [...(cur.historyTaskIds ?? []), input.taskId];
		delete cur.taskId;
		delete cur.assignedMember;
		delete cur.pendingHandoff;
		clearRoundOutcome(cur);
		const who = input.senderLabel || executor || "previous executor";
		const revLabel = formatContentRev(rev);
		const cleanReason = clipText(redactCommandSecrets(input.reason), 300, "…");
		const cleanFallback = input.fallbackText
			? clipText(redactCommandSecrets(input.fallbackText), 500, "…")
			: undefined;
		cur.handoffContext = [
			`[HANDOFF FROM ${who} (attempt #${prevAttempt} · fallback after abort/error -> binding v${nodeBindingVersion(cur)})]`,
			...(pending.note ? [`Supervisor handoff note: ${clipText(redactCommandSecrets(pending.note), 400, "…")}`] : []),
			...(revLabel ? [`Current worktree content revision: ${revLabel}`] : []),
			`Outgoing executor stopped before formal delivery: ${cleanReason}`,
			...(cleanFallback ? [`Last captured output:\n${cleanFallback}`] : []),
			...(input.reportPath ? [`Last report path: ${input.reportPath}`] : []),
			"Continue this node from the checkpointed worktree state and call deliver() when finished.",
		].join("\n");
		cur.activations += 1;
		cur.updatedAt = now;
		wf.updatedAt = now;
		fx.dispatch.push({ nodeId: cur.id });
		return {
			wf: { id: wf.id, owner: wf.owner, ownerDepartment: wf.ownerDepartment },
			senderName: executor,
			handoffTo: cur.target,
		};
	}
	if (input.fallbackText) cur.outputSummary = clipText(redactCommandSecrets(input.fallbackText), MAX_UPSTREAM_SUMMARY_CHARS, "…");
	if (input.reportPath) cur.outputPath = input.reportPath;
	const forwardOuts = wf.edges.filter((e) => e.from === cur.id && !e.back);
	const absorbedBySettleJoin =
		cur.readOnly === true &&
		forwardOuts.length > 0 &&
		forwardOuts.every((e) => {
			const dest = ownNodeEntry(wf, e.to);
			return Boolean(dest && dest.join === "settle");
		});
	if (absorbedBySettleJoin) {
		// Read-only branch feeding exclusively into a `join: "settle"` node: mark this branch terminal `"failed"`
		// instead of blocking the entire workflow, skip outgoing edges, and let the settle join converge once all siblings finish.
		cur.state = "failed";
		cur.verdict = "fail";
		cur.blockReason = input.reason;
		cur.updatedAt = now;
		finalizeNodeAttempt(cur, input.taskId, {
			status: "failed",
			finishedAt: now,
			executor,
			deliverablePath: cur.outputPath,
		});
		skipOutgoing(wf, cur.id);
		if (ctx) advanceInLock(ctx, wf, fx);
		return {
			wf: { id: wf.id, owner: wf.owner, ownerDepartment: wf.ownerDepartment },
			senderName: executor,
			absorbedBySettle: true,
		};
	}
	cur.state = "blocked";
	cur.blockReason = input.reason;
	cur.updatedAt = now;
	finalizeNodeAttempt(cur, input.taskId, {
		status: "failed",
		finishedAt: now,
		executor,
		deliverablePath: cur.outputPath,
	});
	fx.blocked.push({ nodeId: cur.id, reason: input.reason });
	return {
		wf: { id: wf.id, owner: wf.owner, ownerDepartment: wf.ownerDepartment },
		senderName: executor,
	};
}

export interface SettledTaskHistoryView {
	target?: string;
	targetLabel?: string;
	summary?: string;
	deliverablePath?: string;
	reportPath?: string;
	deliverableVersion?: number;
	deliverableVerdict?: DeliverableVerdict;
}

export function applyTaskSettledInLock(
	ctx: TransitionCtx,
	wf: GraphWorkflowRecord,
	taskId: string,
	outcome: "done" | "cancelled",
	hist: SettledTaskHistoryView | undefined,
	fx: Effects,
): boolean {
	if (wf.status !== "running") return false;
	let dirty = false;
	if (wf.drainingTasks?.length) {
		const drainIdx = wf.drainingTasks.findIndex((d) => d.taskId === taskId);
		if (drainIdx >= 0) {
			const drainEntry = wf.drainingTasks[drainIdx]!;
			const remaining = wf.drainingTasks.filter((_, i) => i !== drainIdx);
			if (remaining.length > 0) wf.drainingTasks = remaining;
			else delete wf.drainingTasks;
			const origNode = ownNodeEntry(wf, drainEntry.nodeId);
			if (origNode) {
				finalizeNodeAttempt(origNode, taskId, {
					status: outcome === "cancelled" ? "cancelled" : hist?.deliverableVerdict === "fail" ? "failed" : "done",
					finishedAt: ctx.now,
					executor: hist?.target ?? drainEntry.member,
					...(hist?.deliverableVerdict ? { verdict: hist.deliverableVerdict } : {}),
					...(hist?.deliverablePath || hist?.reportPath
						? { deliverablePath: hist.deliverablePath || hist.reportPath }
						: {}),
					...(drainEntry.sourceRev !== undefined ? { artifactRev: drainEntry.sourceRev } : {}),
				});
			}
			maybeQueueSnapshotCleanup(wf, drainEntry.snapshotWorktreeId, fx);
			if (outcome === "done" && hist?.deliverableVerdict === "fail") {
				const reworkNode = ownNodeEntry(wf, drainEntry.reworkTargetNodeId);
				const reworkStillRunning = Boolean(reworkNode && reworkNode.state === "running");
				const senderLabel = hist.targetLabel ?? drainEntry.member ?? drainEntry.nodeId;
				const revTag =
					formatContentRev(drainEntry.sourceRev) ??
					(drainEntry.sourceCommit ? drainEntry.sourceCommit.slice(0, 8) : "snapshot");
				const cleanSummary = clipText(redactCommandSecrets((hist.summary || "failed").trim()), 320, "…");
				const delivPath = hist.deliverablePath || hist.reportPath;
				appendWorkflowLateDrainNote(
					wf,
					reworkNode?.assignedMember ?? reworkNode?.target ?? wf.owner,
					`[late @${revTag} · ${drainEntry.nodeId}(${senderLabel})] ${cleanSummary}${delivPath ? ` (${delivPath})` : ""}`,
				);
				fx.lateDrainFeedback.push({
					fromNodeId: drainEntry.nodeId,
					...(hist.target ?? drainEntry.member ? { fromMember: hist.target ?? drainEntry.member } : {}),
					fromLabel: senderLabel,
					reworkTargetNodeId: drainEntry.reworkTargetNodeId,
					...(reworkStillRunning && reworkNode?.assignedMember ? { liveExecutor: reworkNode.assignedMember } : {}),
					...(reworkStillRunning && reworkNode?.taskId ? { liveReworkTaskId: reworkNode.taskId } : {}),
					summary: hist.summary ?? "failed",
					...(delivPath ? { deliverablePath: delivPath } : {}),
					...(drainEntry.sourceRev !== undefined ? { sourceRev: drainEntry.sourceRev } : {}),
					...(drainEntry.sourceCommit ? { sourceCommit: drainEntry.sourceCommit } : {}),
					...(drainEntry.snapshotWorktreeId ? { snapshotWorktreeId: drainEntry.snapshotWorktreeId } : {}),
				});
			}
			dirty = true;
		}
	}
	for (const node of Object.values(wf.nodes)) {
		if (node.taskId !== taskId) continue;
		releaseNodeSnapshotRef(wf, node, fx);
		if (outcome === "cancelled" && !isTerminalNodeState(node.state)) {
			// When a host-driven `effective: "now"` cutover (or cooperative handoff) owns this cancellation,
			// do not cancel the workflow node or skip outgoing edges — the handoff controller re-dispatches it.
			if (node.pendingHandoff?.fromTaskId === taskId) continue;
			node.state = "cancelled";
			node.blockReason = `Cancelled: task ${taskId} was cancelled`;
			node.updatedAt = ctx.now;
			delete node.pendingHandoff;
			delete node.pausedDispatch;
			finalizeNodeAttempt(node, taskId, {
				status: "cancelled",
				finishedAt: ctx.now,
				executor: node.assignedMember,
			});
			skipOutgoing(wf, node.id);
			dirty = true;
		} else if (outcome === "done" && node.state === "running") {
			if (hist) {
				if (hist.target && !node.assignedMember) node.assignedMember = hist.target;
				if (hist.summary && !node.outputSummary) {
					node.outputSummary = clipText(redactCommandSecrets(hist.summary), MAX_UPSTREAM_SUMMARY_CHARS, "…");
				}
				if ((hist.deliverablePath || hist.reportPath) && !node.outputPath) {
					node.outputPath = hist.deliverablePath || hist.reportPath;
				}
				if (hist.deliverableVersion !== undefined && node.evaluatedVersion === undefined) {
					node.evaluatedVersion = hist.deliverableVersion;
				}
				if (hist.deliverableVerdict && node.verdict === undefined) {
					node.verdict = hist.deliverableVerdict;
				}
				if (!node.readOnly && hist.target && !wf.contributors.includes(hist.target)) {
					wf.contributors.push(hist.target);
				}
			}
			// Step settled without a separate deliver RPC: fail closed on verdict nodes instead of silently assuming pass.
			const needsVerdict = nodeRequiresExplicitVerdict(wf, node);
			if (needsVerdict && node.verdict === undefined) {
				const reason = `Node "${node.id}" drives conditional/gate workflow routing and settled without an explicit deliver({ verdict: "pass" | "fail" }).`;
				node.state = "blocked";
				node.blockReason = reason;
				node.updatedAt = ctx.now;
				finalizeNodeAttempt(node, taskId, {
					status: "failed",
					finishedAt: ctx.now,
					executor: node.assignedMember,
					deliverablePath: node.outputPath,
				});
				fx.blocked.push({ nodeId: node.id, reason });
				dirty = true;
				continue;
			}
			let failReason: string | undefined;
			if (needsVerdict && node.verdict) {
				const passed = node.verdict === "pass";
				node.state = passed ? "passed" : "failed";
				if (!passed) {
					const who = hist?.targetLabel || node.assignedMember || node.target || node.id;
					failReason = `Evaluation by ${who} returned fail: ${clipText(redactCommandSecrets(hist?.summary || node.outputSummary || "failed"), 420, "…")}`;
				}
			} else if (node.verdict) {
				node.state = node.readOnly ? (node.verdict === "fail" ? "failed" : "passed") : "done";
			} else {
				node.state = "done";
			}
			node.updatedAt = ctx.now;
			finalizeNodeAttempt(node, taskId, {
				status: node.state === "failed" ? "failed" : "done",
				finishedAt: ctx.now,
				executor: node.assignedMember,
				verdict: node.verdict,
				deliverablePath: node.outputPath,
				artifactRev: node.artifactRev,
			});
			routeCompletion(ctx, wf, node, fx, failReason);
			dirty = true;
		}
	}
	if (advanceInLock(ctx, wf, fx)) dirty = true;
	return dirty;
}

export function applyReworkRoundInLock(
	ctx: TransitionCtx,
	wf: GraphWorkflowRecord,
	component: CompiledComponent,
	options: { name?: string; compIsSingle: boolean },
	fx: Effects,
): { ok: true; round: number } | { ok: false; message: string } {
	if (wf.status !== "awaiting_settlement" && wf.status !== "blocked") {
		return { ok: false, message: `Workflow "${wf.id}" changed state concurrently; refresh with get_wf.` };
	}
	const roundLoopRuns = totalRoundLoopRuns(wf);
	const roundArchive: GraphRoundArchive = {
		round: wf.round,
		startedAt: wf.roundStartedAt,
		endedAt: ctx.now,
		status: wf.status,
		nodeSummary: summarizeRoundNodes(wf),
		...(roundLoopRuns > 0 ? { loopRuns: roundLoopRuns } : {}),
	};
	wf.roundsHistory = [...(wf.roundsHistory ?? []), roundArchive];
	wf.round += 1;
	wf.reworkCount = wf.round - 1;
	if (options.name) wf.name = clipText(redactCommandSecrets(options.name), MAX_WORKFLOW_NAME_CHARS, "…");
	wf.nodes = component.nodes;
	wf.nodeOrder = component.nodeOrder;
	wf.edges = component.edges;
	const edgeStates = Object.create(null) as Record<string, GraphEdgeState>;
	for (const edge of component.edges) edgeStates[edge.id] = { token: "none", runs: 0 };
	wf.edgeStates = edgeStates;
	delete wf.loopGroupStates;
	delete wf.retiredLoopRuns;
	delete wf.pendingLoopReentries;
	delete wf.drainingTasks;
	wf.edgeSeq = component.edgeSeq;
	wf.entryNodes = [...component.entryNodes];
	wf.outputNodes = [...component.outputNodes];
	wf.isSingleShortcut = options.compIsSingle;
	wf.status = "running";
	delete wf.enteredSettlementAt;
	wf.roundStartedAt = ctx.now;
	wf.updatedAt = ctx.now;
	advanceInLock(ctx, wf, fx, true);
	return { ok: true, round: wf.round };
}

export function applyCancelWorkflowInLock(
	wf: GraphWorkflowRecord,
	reason: string,
	isTaskLive: (taskId: string) => boolean,
	now: number,
): { snapshot: GraphWorkflowRecord; tasksToCancel: string[]; runsToAbort: string[] } {
	const tasksToCancel: string[] = [];
	const runsToAbort: string[] = [];
	for (const n of Object.values(wf.nodes)) {
		if (n.kind === "run" && n.state === "running") runsToAbort.push(n.id);
		// A loop re-entry that could not cancel its in-flight task moved the old task id into historyTaskIds;
		// cancellation must still find any live task there instead of archiving the workflow and dropping its worktree.
		for (const tid of [n.taskId, ...(n.historyTaskIds ?? [])]) {
			if (!tid || tasksToCancel.includes(tid)) continue;
			if (isTaskLive(tid)) tasksToCancel.push(tid);
		}
		if (!isTerminalNodeState(n.state)) {
			n.state = "cancelled";
			n.blockReason = reason;
			n.updatedAt = now;
			delete n.pendingHandoff;
			delete n.pausedDispatch;
			if (n.taskId) {
				finalizeNodeAttempt(n, n.taskId, {
					status: "cancelled",
					finishedAt: now,
					executor: n.assignedMember,
				});
			}
		}
	}
	for (const d of wf.drainingTasks ?? []) {
		if (d.taskId && !tasksToCancel.includes(d.taskId) && isTaskLive(d.taskId)) {
			tasksToCancel.push(d.taskId);
		}
	}
	wf.status = "cancelled";
	delete wf.pendingLoopReentries;
	delete wf.drainingTasks;
	wf.updatedAt = now;
	return { snapshot: structuredClone(wf), tasksToCancel, runsToAbort };
}

export function revertCancelWorkflowInLock(
	live: GraphWorkflowRecord,
	preCancelSnapshot: GraphWorkflowRecord,
	cancelledTaskIds: ReadonlySet<string>,
): void {
	const cancelledAt = live.updatedAt;
	live.status = preCancelSnapshot.status;
	live.updatedAt = preCancelSnapshot.updatedAt;
	// Restore workflow-level pending runtime state deleted by applyCancelWorkflowInLock, excluding draining entries
	// whose detached task really was cancelled (a partial cancel failure must not resurrect dead draining tasks).
	if (preCancelSnapshot.pendingLoopReentries) {
		live.pendingLoopReentries = structuredClone(preCancelSnapshot.pendingLoopReentries);
	} else {
		delete live.pendingLoopReentries;
	}
	const keptDrainingTasks = (preCancelSnapshot.drainingTasks ?? []).filter((d) => !cancelledTaskIds.has(d.taskId));
	if (keptDrainingTasks.length > 0) {
		live.drainingTasks = structuredClone(keptDrainingTasks);
	} else {
		delete live.drainingTasks;
	}
	const cancelledDrainTasksByNode = new Map<string, string[]>();
	for (const d of preCancelSnapshot.drainingTasks ?? []) {
		if (!cancelledTaskIds.has(d.taskId)) continue;
		cancelledDrainTasksByNode.set(d.nodeId, [...(cancelledDrainTasksByNode.get(d.nodeId) ?? []), d.taskId]);
	}
	for (const [nid, prev] of Object.entries(preCancelSnapshot.nodes)) {
		const cur = live.nodes[nid];
		if (!cur) continue;
		// Tasks that really were cancelled keep their terminal binding; every other node returns to its pre-cancel state.
		const currentTaskCancelled = Boolean(cur.taskId && cancelledTaskIds.has(cur.taskId));
		if (!currentTaskCancelled && !isTerminalNodeState(prev.state)) {
			cur.state = prev.state;
			if (prev.blockReason !== undefined) cur.blockReason = prev.blockReason;
			else delete cur.blockReason;
			cur.updatedAt = prev.updatedAt;
			if (prev.pendingHandoff) cur.pendingHandoff = structuredClone(prev.pendingHandoff);
			else delete cur.pendingHandoff;
			if (prev.pausedDispatch) cur.pausedDispatch = structuredClone(prev.pausedDispatch);
			else delete cur.pausedDispatch;
			if (prev.attempts) cur.attempts = structuredClone(prev.attempts);
			else delete cur.attempts;
		}
		// Detached draining tasks that really were cancelled stay cancelled in attempts even when the node itself is
		// restored, kept terminal, or later re-entered with another bound task.
		const cancelledDrainTasks = cancelledDrainTasksByNode.get(nid);
		if (cancelledDrainTasks) {
			for (const taskId of cancelledDrainTasks) {
				finalizeNodeAttempt(cur, taskId, { status: "cancelled", finishedAt: cancelledAt });
			}
		}
	}
}
