/**
 * Core types, constants, content-revision helpers, attempt tracking, and archived topology
 * serialization for the unified workflow graph model v3.
 *
 * Strictly strip-types safe (relative value imports keep the `.ts` suffix; zero heavy dependencies).
 */

import type { ContextMode } from "../rack/rack-protocol.ts";
import type { AcceptanceCheckResult, AcceptanceIntegrationMode } from "./acceptance.ts";
import type { WriteScopeEntry } from "./brief.ts";
import type { DeliverableDecisionBrief } from "./deliverable.ts";
import {
	computeNonGitArtifactsDigest,
	computeWorktreeContentDigest,
	type NonGitArtifactDigestNode,
	type WorktreeFingerprintOptions,
} from "./worktree-fingerprint.ts";

export const FORBIDDEN_OWNER_ENDPOINT = "owner";
export const RESERVED_NODE_IDS = new Set(["__proto__", "constructor", "prototype"]);

export const GRAPH_NODE_KINDS = ["agent", "run", "join"] as const;
export type GraphNodeKind = (typeof GRAPH_NODE_KINDS)[number];

/** Multi-input synchronization policy: `"all"` (every incoming branch must fire), `"any"` (1-of-N), `"settle"` (wait for every branch to terminate, pass if >=1 fired), or integer `K` (`1..MAX_GRAPH_NODES` quorum). */
export type GraphJoinPolicy = "all" | "any" | "settle" | number;

/** Failure-handling policy on a `join` gate when its required threshold becomes unreachable while siblings are still running. */
export const GRAPH_JOIN_ON_FAIL_MODES = ["collect", "cancel", "drain"] as const;
export type GraphJoinOnFailMode = (typeof GRAPH_JOIN_ON_FAIL_MODES)[number];

export function formatJoinPolicyLabel(join: GraphJoinPolicy, totalInputs?: number): string {
	if (join === "all") return totalInputs !== undefined ? `all (${totalInputs})` : "all";
	if (join === "any") return "any";
	if (join === "settle") return totalInputs !== undefined ? `settle (${totalInputs})` : "settle";
	return totalInputs !== undefined ? `quorum ${join}/${totalInputs}` : `quorum ${join}`;
}

export const GRAPH_NODE_STATES = [
	"waiting",
	"running",
	"passed",
	"failed",
	"done",
	"skipped",
	"blocked",
	"cancelled",
] as const;
export type GraphNodeState = (typeof GRAPH_NODE_STATES)[number];

export const GRAPH_NODE_ATTEMPT_STATUSES = [
	"running",
	"handing_off",
	"done",
	"failed",
	"handed_off",
	"cancelled",
] as const;
export type GraphNodeAttemptStatus = (typeof GRAPH_NODE_ATTEMPT_STATUSES)[number];

/** Maximum per-node execution attempts retained in the active node record. */
export const MAX_NODE_ATTEMPTS = 32;

/** Immutable per-activation execution record decoupling WHO ran each attempt from the node's current binding. */
export interface GraphNodeAttempt {
	attempt: number;
	taskId: string;
	bindingVersion: number;
	boundTarget: string;
	executor?: string;
	status: GraphNodeAttemptStatus;
	startedAt: number;
	finishedAt?: number;
	verdict?: "pass" | "fail";
	deliverablePath?: string;
	artifactRev?: number;
	handoffNote?: string;
}

/**
 * Explicit workspace & Git revision reference produced by a workflow or node execution.
 * Ensures downstream gates, read-only evaluators, and cross-workflow dependents (`wf-A -> wf-B`)
 * resolve the exact workspace and commit produced upstream — whether the executor was an individual,
 * a pool, or a department Manager working on a standing `dept-*` branch.
 */
export interface GraphWorkspaceRef {
	kind: "pipeline" | "department" | "root";
	/** Worktree id (`wf-*` or `dept-*`) when backed by a managed Ordon worktree. */
	worktreeId?: string;
	/** Canonical filesystem directory path of the workspace. */
	path: string;
	/** Git branch name at observation time (omitted in non-Git workspaces). */
	branch?: string;
	/** Git HEAD commit SHA at completion/checkpoint time (omitted in non-Git workspaces). */
	commit?: string;
	/** Monotonic content revision number (`cN`) when tracked on the owning workflow. */
	contentRev?: number;
}

/** Active cooperative handoff marker while the outgoing executor finishes wrapping up before transferring to `toTarget`. */
export interface GraphNodeHandoffState {
	fromTaskId: string;
	fromExecutor?: string;
	toTarget: string;
	toBindingVersion: number;
	requestedAt: number;
	note?: string;
}

export const GRAPH_EDGE_OUTCOMES = ["always", "pass", "fail"] as const;
export type GraphEdgeOutcome = (typeof GRAPH_EDGE_OUTCOMES)[number];

export const GRAPH_PIPE_MODES = ["summary", "full", "none"] as const;
export type GraphPipeMode = (typeof GRAPH_PIPE_MODES)[number];

export const GRAPH_WORKFLOW_STATUSES = [
	"running",
	"awaiting_settlement",
	"blocked",
	"completed",
	"cancelled",
] as const;
export type GraphWorkflowStatus = (typeof GRAPH_WORKFLOW_STATUSES)[number];

export const GRAPH_NODE_ID_RE = /^[A-Za-z0-9._-]{1,48}$/;
export const LOOP_GROUP_ID_RE = /^[A-Za-z0-9._-]{1,32}$/;
export const MAX_GRAPH_NODES = 128;
export const MAX_GRAPH_EDGES = 512;
export const MAX_RUN_COMMANDS = 16;
export const MAX_LOOP_BOUND = 5;
/** Hard cumulative per-edge loop run ceiling within a single round (static `edge.max` + all `update_wf({ extendCycles })` additions). */
export const MAX_TOTAL_LOOP_RUNS = 20;
/** Maximum number of cross-workflow deliverable references (`refs`) allowed on a single node. */
export const MAX_WORKFLOW_REFS = 8;

/** Model/tool-side node input (kind inferred from `target` vs `run` vs pure 0-token `join`). */
export interface GraphNodeInput {
	run?: string | string[];
	integration?: AcceptanceIntegrationMode;
	target?: string;
	goal?: string;
	title?: string;
	context?: string;
	files?: string[];
	writeScope?: string[];
	readOnly?: boolean;
	isolate?: boolean;
	snapshotId?: string;
	contextMode?: ContextMode;
	independent?: boolean;
	pipe?: GraphPipeMode;
	refs?: string[];
	outputSchema?: Record<string, unknown>;
	gate?: string | string[];
	join?: GraphJoinPolicy;
	cancelRest?: boolean;
	onFail?: GraphJoinOnFailMode;
}

export interface GraphEdgeObjectInput {
	from: string;
	to: string;
	when?: string;
	max?: number;
	pipe?: GraphPipeMode;
	ref?: string;
	failFast?: boolean;
	drain?: boolean;
	group?: string;
	loopGroup?: string;
	/** Internal provenance for edges synthesized by `expandAgentGates`; stripped from compiled workflow edges. */
	gateShorthand?: true;
}

export type GraphEdgeInput = string | GraphEdgeObjectInput;

export interface GraphEdge {
	id: string;
	from: string;
	to: string;
	when: GraphEdgeOutcome;
	max?: number;
	pipe?: GraphPipeMode;
	ref?: string;
	/** Immediate sibling cancellation on back-edge trigger instead of draining parallel loop siblings. */
	failFast?: boolean;
	/** Immediate loop re-entry on fail while keeping running read-only siblings draining on their pinned `@cN` snapshot to steer late findings into the rework target. */
	drain?: boolean;
	/** Shared cycle budget group across multiple loop edges (e.g. expanded from `{a, b} -> fix (fail, max=2)`). */
	loopGroup?: string;
	/** Closes a cycle along the DFS tree from `entryNodes` / external inputs (drives loop-body reset on re-entry). */
	back: boolean;
	/** `true` when `when` was omitted by the caller and defaulted by the compiler (`pass` from run/readOnly, `always` from writers). */
	whenInferred?: boolean;
}

export type GraphEdgeToken = "none" | "fired" | "skipped";

export interface GraphEdgeState {
	token: GraphEdgeToken;
	/** Number of times this edge has fired in the current round (checked against `effectiveEdgeMax`). */
	runs: number;
	/** Extra loop iterations granted via `update_wf({ extendCycles })` in this round (keeps static `edge.max` clean for definition export). */
	extraMax?: number;
}

/** Shared runtime cycle counter and runtime `extendCycles` delta for edges sharing `edge.loopGroup`. */
export interface GraphLoopGroupState {
	runs: number;
	extraMax?: number;
}

/** Effective loop limit for an edge in the current round (`edge.max + (state.extraMax ?? 0)`). */
export function effectiveEdgeMax(
	edge: Pick<GraphEdge, "max">,
	state?: Pick<GraphEdgeState, "extraMax">,
): number | undefined {
	if (edge.max === undefined) return undefined;
	const extra =
		typeof state?.extraMax === "number" && Number.isFinite(state.extraMax) && state.extraMax > 0
			? Math.floor(state.extraMax)
			: 0;
	return edge.max + extra;
}

/**
 * Resolve effective `(runs, max, extraMax)` for an edge, reading from `wf.loopGroupStates[edge.loopGroup]`
 * when the edge belongs to a shared loop group, or `wf.edgeStates[edge.id]` otherwise.
 */
export function effectiveEdgeProgress(
	wf: Pick<GraphWorkflowRecord, "edgeStates"> & { loopGroupStates?: Record<string, GraphLoopGroupState> },
	edge: Pick<GraphEdge, "id" | "max" | "loopGroup">,
): { runs: number; max?: number; extraMax: number } {
	if (edge.loopGroup) {
		const gst =
			wf.loopGroupStates && Object.hasOwn(wf.loopGroupStates, edge.loopGroup)
				? wf.loopGroupStates[edge.loopGroup]
				: undefined;
		const runs = gst?.runs ?? 0;
		const extraMax =
			typeof gst?.extraMax === "number" && Number.isFinite(gst.extraMax) && gst.extraMax > 0
				? Math.floor(gst.extraMax)
				: 0;
		return {
			runs,
			...(edge.max !== undefined ? { max: edge.max + extraMax } : {}),
			extraMax,
		};
	}
	const st = Object.hasOwn(wf.edgeStates, edge.id) ? wf.edgeStates[edge.id] : undefined;
	const runs = st?.runs ?? 0;
	const extraMax =
		typeof st?.extraMax === "number" && Number.isFinite(st.extraMax) && st.extraMax > 0
			? Math.floor(st.extraMax)
			: 0;
	return {
		runs,
		...(edge.max !== undefined ? { max: edge.max + extraMax } : {}),
		extraMax,
	};
}

export interface GraphNodeRecord {
	id: string;
	kind: GraphNodeKind;
	state: GraphNodeState;
	pipe: GraphPipeMode;
	target?: string;
	goal?: string;
	title?: string;
	context?: string;
	files?: string[];
	writeScope?: WriteScopeEntry[];
	readOnly?: boolean;
	isolate?: boolean;
	/** Explicit user-created integration snapshot (`snap-*`) bound for read-only evaluation or `{ run }` verification. */
	snapshotId?: string;
	contextMode?: ContextMode;
	independent?: boolean;
	refs?: string[];
	/** Optional JSON Schema (`type: "object"` root) validated against `deliver({ data })`. */
	outputSchema?: Record<string, unknown>;
	run?: string[];
	integration?: AcceptanceIntegrationMode;
	/** Optional multi-input synchronization/quorum policy (required on `kind === "join"`, optional on `agent`/`run`). */
	join?: GraphJoinPolicy;
	/** When true alongside `join`, cancels remaining in-flight upstream sibling branches on early pass (`race`/`quorum`) or early fail (`failFast`). */
	cancelRest?: boolean;
	/** Failure-remaining policy when `join` fails early: `"collect"` (wait for all), `"cancel"` (abort remaining), or `"drain"` (rework immediately while remaining finish on pinned `@cN` snapshot and steer late findings). */
	onFail?: GraphJoinOnFailMode;
	/** Ephemeral pinned `kind: "snapshot"` worktree id bound while a drain-enabled read-only evaluation is running. */
	snapshotWorktreeId?: string;
	/** Git commit SHA captured when `snapshotWorktreeId` was bound. */
	snapshotCommit?: string;
	/** Monotonic content revision (`cN`) captured when `snapshotWorktreeId` was bound. */
	snapshotRev?: number;
	/** Live step task bound to the current activation (agent nodes). */
	taskId?: string;
	/** Earlier step task ids from previous activations in this round. */
	historyTaskIds?: string[];
	/** Actual member who executed this node (important when `target` is a pool). */
	assignedMember?: string;
	/** Monotonic execution-binding version (starts at 1; incremented on each `update_wf` target rebind). */
	bindingVersion?: number;
	/** Immutable per-activation execution history (capped at `MAX_NODE_ATTEMPTS`). */
	attempts?: GraphNodeAttempt[];
	/** Active cooperative handoff state while the outgoing attempt wraps up before switching to the rebound target. */
	pendingHandoff?: GraphNodeHandoffState;
	/** Transient M13-redacted handoff context injected once into the next attempt's prompt, then cleared. */
	handoffContext?: string;
	/** Set when an agent node became runnable while the team was paused; dispatched and cleared on resume. */
	pausedDispatch?: { feedback?: string };
	activations: number;
	evaluatedVersion?: number;
	verdict?: "pass" | "fail";
	gateResults?: AcceptanceCheckResult[];
	outputSummary?: string;
	outputPath?: string;
	/** M13-redacted structured JSON payload submitted via `deliver({ data })` (validated against `outputSchema` when declared). */
	outputData?: Record<string, unknown>;
	/** Compact M13-redacted summary of the member's self-reported `deliver({ verification })` (unverified by host). */
	selfVerifySummary?: string;
	/** Count of non-empty risks / remainingIssues reported by the member in `deliver`. */
	risksCount?: number;
	/** Bounded, M13-redacted structured deliverable brief captured at `deliver` time (for on-demand `get_wf` extraction). */
	deliverableBrief?: DeliverableDecisionBrief;
	blockReason?: string;
	/** Edge id(s) whose loop limit caused this node to block (cleared on unlock or loop reset). */
	blockedLoopEdges?: string[];
	/** Edge id that triggered the current loop activation (for piping feedback). */
	enteredVia?: string;
	/** All back-edge ids that jointly triggered the current loop activation (when parallel sibling failures merged). */
	enteredViaEdges?: string[];
	/** Content digest observed when this node completed (write: post-checkpoint; run/readOnly: start===end). */
	artifactDigest?: string;
	/** Monotonic readable content revision number corresponding to `artifactDigest` (e.g. 4 -> `"c4"`). */
	artifactRev?: number;
	/** Content digest sampled when a run/readOnly node started (detects concurrent edits during execution). */
	startArtifactDigest?: string;
	/** True when workflow content mutated while this run/readOnly node was running (`startDigest !== endDigest`). */
	artifactStaleOnComplete?: boolean;
	/** Explicit workspace & Git revision reference observed when this node produced its output. */
	workspace?: GraphWorkspaceRef;
	updatedAt: number;
}

export const MAX_CONTENT_REVISIONS = 32;

export interface GraphContentRevision {
	rev: number;
	digest: string;
	at: number;
}

export type NodeContentFreshness = "fresh" | "stale" | "unknown";

/** Format a positive content revision number as `"cN"`. */
export function formatContentRev(rev: number | undefined): string | undefined {
	return typeof rev === "number" && Number.isFinite(rev) && rev > 0 ? `c${Math.floor(rev)}` : undefined;
}

/** Look up the monotonic revision number (`cN`) already assigned to `digest`, if any. */
export function lookupWorkflowContentRev(
	wf: Pick<GraphWorkflowRecord, "contentRevisions">,
	digest: string | undefined,
): number | undefined {
	if (!digest || !wf.contentRevisions?.length) return undefined;
	for (let i = wf.contentRevisions.length - 1; i >= 0; i -= 1) {
		const entry = wf.contentRevisions[i]!;
		if (entry.digest === digest) return entry.rev;
	}
	return undefined;
}

/** Return the most recently recorded content revision on `wf`. */
export function latestWorkflowContentRevision(
	wf: Pick<GraphWorkflowRecord, "contentRevisions">,
): GraphContentRevision | undefined {
	const list = wf.contentRevisions;
	return list && list.length > 0 ? list[list.length - 1] : undefined;
}

/**
 * Record `digest` on `wf`'s monotonic content revision ledger (reusing the same `cN` when an
 * identical digest was already observed — e.g. no-op round or exact revert). Capped at 32 entries.
 */
export function recordWorkflowContentRevision(
	wf: Pick<GraphWorkflowRecord, "contentSeq" | "contentRevisions">,
	digest: string | undefined,
	now: number,
): number | undefined {
	const clean = digest?.trim();
	if (!clean) return undefined;
	const existing = lookupWorkflowContentRev(wf, clean);
	if (existing !== undefined) return existing;
	const maxRev = (wf.contentRevisions ?? []).reduce((m, r) => Math.max(m, r.rev), 0);
	const nextRev = Math.max(wf.contentSeq ?? 0, maxRev) + 1;
	wf.contentSeq = nextRev;
	const list = wf.contentRevisions ? [...wf.contentRevisions] : [];
	list.push({ rev: nextRev, digest: clean, at: now });
	wf.contentRevisions = list.length > MAX_CONTENT_REVISIONS ? list.slice(-MAX_CONTENT_REVISIONS) : list;
	return nextRev;
}

/** True when a workflow tracks mutable content (either via a Git worktree or via non-readOnly write nodes). */
export function workflowHasMutableContent(wf: Pick<GraphWorkflowRecord, "worktreeId" | "nodeOrder" | "nodes">): boolean {
	if (wf.worktreeId) return true;
	for (const id of wf.nodeOrder) {
		const n = Object.hasOwn(wf.nodes, id) ? wf.nodes[id] : undefined;
		if (n && n.kind === "agent" && n.readOnly !== true) return true;
	}
	return false;
}

/**
 * Compute the live content digest for a workflow:
 * - When `worktreePath` is provided (or `wf.worktreeId` is set): uses `computeWorktreeContentDigest`
 *   (`git:<HEAD^{tree}>` when clean, `dirty:<sha256>` when dirty, `undefined` when missing/unreadable).
 * - Otherwise (non-Git / worktree-less pipeline with write nodes): aggregates write nodes' deliverable
 *   hashes and declared literal `writeScope`/`files` target file hashes (`artifact:<sha256>`).
 */
export function computeWorkflowContentDigest(
	wf: Pick<GraphWorkflowRecord, "worktreeId" | "nodeOrder" | "nodes">,
	options: {
		worktreePath?: string;
		worktreeProbe?: WorktreeFingerprintOptions;
		projectRoot?: string;
		membersRoot?: string;
	} = {},
): string | undefined {
	if (wf.worktreeId || options.worktreePath) {
		if (!options.worktreePath) return undefined;
		return computeWorktreeContentDigest(options.worktreePath, options.worktreeProbe);
	}
	const writeNodes: NonGitArtifactDigestNode[] = [];
	for (const id of wf.nodeOrder) {
		const n = Object.hasOwn(wf.nodes, id) ? wf.nodes[id] : undefined;
		if (!n || n.kind !== "agent" || n.readOnly === true || n.state === "skipped") continue;
		const targetFiles: string[] = [];
		for (const f of n.files ?? []) targetFiles.push(f);
		for (const ws of n.writeScope ?? []) {
			if (typeof ws === "string") targetFiles.push(ws);
			else {
				if (ws.file) targetFiles.push(ws.file);
				if (ws.path) targetFiles.push(ws.path);
			}
		}
		writeNodes.push({
			nodeId: n.id,
			...(n.outputPath ? { outputPath: n.outputPath } : {}),
			...(n.outputSummary ? { outputSummary: n.outputSummary } : {}),
			...(targetFiles.length > 0 ? { targetFiles } : {}),
		});
	}
	return computeNonGitArtifactsDigest(writeNodes, {
		...(options.projectRoot ? { projectRoot: options.projectRoot } : {}),
		...(options.membersRoot ? { membersRoot: options.membersRoot } : {}),
	});
}

/**
 * Evaluate objective three-state freshness (`"fresh" | "stale" | "unknown"`) of a completed
 * `{ run }` gate or read-only evaluation node against the workflow's live content digest.
 */
export function evaluateNodeContentFreshness(
	wf: Pick<GraphWorkflowRecord, "round" | "baseSync" | "worktreeId">,
	node: Pick<GraphNodeRecord, "kind" | "artifactDigest" | "artifactStaleOnComplete">,
	liveDigest: string | undefined,
): NodeContentFreshness {
	if (node.artifactStaleOnComplete === true) return "stale";
	if (node.kind === "run" && isWorkflowVerificationStaleAfterSync(wf)) return "stale";
	const live = liveDigest?.trim() || undefined;
	const stamped = node.artifactDigest?.trim() || undefined;
	if (!live || !stamped) return "unknown";
	return stamped === live ? "fresh" : "stale";
}

export interface GraphRoundNodeSummary {
	id: string;
	kind: GraphNodeKind;
	state: GraphNodeState;
	assignedMember?: string;
	bindingVersion?: number;
	attempts?: GraphNodeAttempt[];
	taskId?: string;
	historyTaskIds?: string[];
	verdict?: "pass" | "fail";
	activations: number;
	outputSummary?: string;
	outputPath?: string;
	outputData?: Record<string, unknown>;
	risksCount?: number;
	deliverableBrief?: DeliverableDecisionBrief;
	workspace?: GraphWorkspaceRef;
}

/** Current binding version of a workflow node (defaults to 1). */
export function nodeBindingVersion(node: Pick<GraphNodeRecord, "bindingVersion">): number {
	return typeof node.bindingVersion === "number" && Number.isFinite(node.bindingVersion) && node.bindingVersion >= 1
		? Math.floor(node.bindingVersion)
		: 1;
}

/** Record the start of a new execution attempt on `node` (idempotent per `taskId`, capped at `MAX_NODE_ATTEMPTS`). */
export function recordNodeAttemptStart(
	node: GraphNodeRecord,
	input: {
		taskId: string;
		boundTarget: string;
		executor?: string;
		startedAt: number;
		handoffNote?: string;
	},
): GraphNodeAttempt {
	const list = node.attempts ? [...node.attempts] : [];
	const existing = list.find((a) => a.taskId === input.taskId);
	if (existing) {
		if (input.executor && !existing.executor) existing.executor = input.executor;
		if (input.handoffNote && !existing.handoffNote) existing.handoffNote = input.handoffNote;
		node.attempts = list;
		return existing;
	}
	const prevMax = list.reduce((m, a) => Math.max(m, a.attempt), 0);
	const nextAttempt = Math.max(prevMax + 1, node.activations > 0 ? node.activations : 1);
	const entry: GraphNodeAttempt = {
		attempt: nextAttempt,
		taskId: input.taskId,
		bindingVersion: nodeBindingVersion(node),
		boundTarget: input.boundTarget,
		...(input.executor ? { executor: input.executor } : {}),
		status: "running",
		startedAt: input.startedAt,
		...(input.handoffNote ? { handoffNote: input.handoffNote } : {}),
	};
	list.push(entry);
	node.attempts = list.length > MAX_NODE_ATTEMPTS ? list.slice(-MAX_NODE_ATTEMPTS) : list;
	return entry;
}

/** Update the concrete executing member on an attempt once claimed (e.g. from a pool) or rebound. */
export function updateNodeAttemptExecutor(
	node: GraphNodeRecord,
	taskId: string,
	executor: string,
	replaceTaskId?: string,
): void {
	if (!node.attempts?.length) return;
	for (let i = node.attempts.length - 1; i >= 0; i -= 1) {
		const a = node.attempts[i]!;
		if (a.taskId === taskId || (replaceTaskId && a.taskId === replaceTaskId)) {
			if (replaceTaskId && a.taskId === replaceTaskId) a.taskId = taskId;
			if (executor) a.executor = executor;
			return;
		}
	}
}

/** Mark the active attempt as cooperatively handing off before cutting over to a new target. */
export function markNodeAttemptHandingOff(node: GraphNodeRecord, taskId: string, note?: string): void {
	if (!node.attempts?.length) return;
	for (let i = node.attempts.length - 1; i >= 0; i -= 1) {
		const a = node.attempts[i]!;
		if (a.taskId === taskId && a.status === "running") {
			a.status = "handing_off";
			if (note) a.handoffNote = note;
			return;
		}
	}
}

/** Finalize an execution attempt with its terminal status and observed metadata. */
export function finalizeNodeAttempt(
	node: GraphNodeRecord,
	taskId: string,
	input: {
		status: "done" | "failed" | "handed_off" | "cancelled";
		finishedAt: number;
		executor?: string;
		verdict?: "pass" | "fail";
		deliverablePath?: string;
		artifactRev?: number;
		handoffNote?: string;
	},
): void {
	if (!node.attempts?.length) return;
	for (let i = node.attempts.length - 1; i >= 0; i -= 1) {
		const a = node.attempts[i]!;
		if (a.taskId !== taskId) continue;
		if (a.status !== "running" && a.status !== "handing_off") return;
		a.status = input.status;
		a.finishedAt = input.finishedAt;
		if (input.executor) a.executor = input.executor;
		if (input.verdict) a.verdict = input.verdict;
		if (input.deliverablePath) a.deliverablePath = input.deliverablePath;
		if (typeof input.artifactRev === "number" && Number.isFinite(input.artifactRev) && input.artifactRev > 0) {
			a.artifactRev = Math.floor(input.artifactRev);
		}
		if (input.handoffNote) a.handoffNote = input.handoffNote;
		return;
	}
}

/** Remove stale pool affinity entries tied to `nodeId` (and the bare pool key if no other node targets that pool). */
export function clearWorkflowPoolRouteForNode(
	wf: Pick<GraphWorkflowRecord, "poolRoutes" | "nodes">,
	nodeId: string,
): void {
	if (!wf.poolRoutes) return;
	const suffix = `:${nodeId}`;
	const touchedPools = new Set<string>();
	for (const key of Object.keys(wf.poolRoutes)) {
		if (!Object.hasOwn(wf.poolRoutes, key)) continue;
		if (key.endsWith(suffix)) {
			const poolName = key.slice(0, -suffix.length);
			delete wf.poolRoutes[key];
			if (poolName) touchedPools.add(poolName);
		}
	}
	for (const poolName of touchedPools) {
		const stillUsed = Object.values(wf.nodes).some(
			(n) =>
				n.id !== nodeId &&
				n.kind === "agent" &&
				(n.target === poolName || n.target === `pool:${poolName}`),
		);
		if (!stillUsed && Object.hasOwn(wf.poolRoutes, poolName)) {
			delete wf.poolRoutes[poolName];
		}
	}
	if (Object.keys(wf.poolRoutes).length === 0) delete wf.poolRoutes;
}

export interface GraphRoundArchive {
	round: number;
	startedAt: number;
	endedAt: number;
	status: "awaiting_settlement" | "blocked" | "completed" | "cancelled";
	nodeSummary: GraphRoundNodeSummary[];
	/** Total automatic loop retries executed during this round (omitted when 0). */
	loopRuns?: number;
}

export interface GraphWorkflowBaseSync {
	branch: string;
	commit: string;
	at: number;
	afterRound: number;
	/** True while a conflict-kept sync merge (`MERGE_HEAD`) awaits rework resolution or explicit abort. */
	conflictPending?: boolean;
	conflicting?: string[];
}

/** True when a workflow's worktree was synced after its current round ran, making that round's prior gate checks stale. */
export function isWorkflowVerificationStaleAfterSync(
	wf: Pick<GraphWorkflowRecord, "round" | "baseSync">,
): boolean {
	return Boolean(wf.baseSync && wf.baseSync.afterRound >= wf.round);
}

export const MAX_TOPOLOGY_HISTORY = 16;

export interface GraphTopologyRevision {
	version: number;
	at: number;
	actor: string;
	addedNodes?: string[];
	updatedNodes?: string[];
	removedNodes?: string[];
	addedEdges?: string[];
	removedEdges?: string[];
}

export interface GraphPendingLoopEntry {
	/** Back-edge ID (`e.id`) that triggered. */
	edgeId: string;
	/** Source node ID (`e.from`) that failed/triggered the back-edge. */
	fromNodeId: string;
	/** Redacted, bounded trigger feedback block (header + detail). */
	feedback: string;
	/** Actual member who triggered this entry (if agent node). */
	triggerSender?: string;
	/** True when this trigger hit its `effectiveEdgeMax` loop budget (flushed as `blocked` once siblings finish). */
	exhausted?: boolean;
	/** Exhaustion reason when `exhausted === true`. */
	exhaustedReason?: string;
	/** Timestamp when queued. */
	at: number;
}

export interface GraphPendingLoopReentry {
	/** Target node ID (`back.to`) waiting to be re-entered once running parallel siblings settle. */
	targetNodeId: string;
	/** Accumulated triggers in arrival order (1 per failed parallel sibling targeting `targetNodeId`). */
	entries: GraphPendingLoopEntry[];
	/** Timestamp when the first trigger entered pending state. */
	sinceAt: number;
}

/**
 * In-flight parallel read-only evaluation detached by `drain` / `onFail: "drain"` so speculative rework
 * starts immediately on `wt/<wfId>` while this task finishes on its pinned `@cN` snapshot and steers any
 * additional findings into `reworkTargetNodeId`.
 */
export interface GraphDrainingTask {
	taskId: string;
	nodeId: string;
	reworkTargetNodeId: string;
	reworkActivation: number;
	member?: string;
	sourceRev?: number;
	sourceDigest?: string;
	sourceCommit?: string;
	snapshotWorktreeId?: string;
	startedAt: number;
}

export interface GraphWorkflowRecord {
	version: 3;
	id: string;
	name?: string;
	owner: string;
	ownerDepartment: string;
	parentWfId?: string;
	/** 1-based execution round on this `wfId` (`reworkCount === round - 1`). */
	round: number;
	reworkCount: number;
	/** 1-based in-flight graph topology revision (incremented by `update_wf` structural edits). */
	topologyVersion?: number;
	/** Bounded audit trail of in-flight topology edits (capped at `MAX_TOPOLOGY_HISTORY`). */
	topologyHistory?: GraphTopologyRevision[];
	/** Shared pipeline worktree id (`wf.id`) once any write node allocates a worktree. */
	worktreeId?: string;
	/** Inherited parent pipeline worktree id when a Manager spawns child workflows inside a parent `wt/<wfId>` (children branch from & merge back into this worktree instead of `dept-*`). */
	parentWorktreeId?: string;
	/** Explicit workspace & Git revision reference produced by this workflow's latest write step (for downstream gates, reviewers, and cross-workflow dependents). */
	workspace?: GraphWorkspaceRef;
	/** Optional explicit override for auto-checkpointing a dirty department/parent base worktree before branching (unset inherits `config.deptAutoCheckpoint`). */
	includeDeptChanges?: boolean;
	/** Monotonic content revision counter (`1 -> "c1"`, `2 -> "c2"`, ...). */
	contentSeq?: number;
	/** Bounded content digest -> revision mapping (newest last, capped at `MAX_CONTENT_REVISIONS`). */
	contentRevisions?: GraphContentRevision[];
	/** Most recent baseline sync metadata for this workflow's worktree (objective provenance; marks prior-round checks stale). */
	baseSync?: GraphWorkflowBaseSync;
	/** Workflow-scoped shared board (<= 2,000 chars, M13 redacted; survives inner loops and rework rounds, auto-cleaned on archive). */
	board?: string;
	/** Workflow-scoped handover notes keyed by target member name (newest-first, M13 redacted; survives inner loops and rework rounds, auto-cleaned on archive). */
	notes?: Record<string, string[]>;
	/** Pool rework-affinity routing table (`"<pool>"` and `"<pool>:<nodeId>"` -> last claiming member name; survives inner fail-loops and rework rounds, auto-cleaned on archive). */
	poolRoutes?: Record<string, string>;
	/** Distinct members who executed write steps across all rounds of this `wfId`. */
	contributors: string[];
	/** Entry nodes activated when the round starts (no internal/external forward incoming edges, or cycle entries). */
	entryNodes: string[];
	/** Normal exit nodes of the current round (inferred or explicit `output`). */
	outputNodes: string[];
	/** True when created from the single-node shortcut (`create_wf({ target, goal })`). */
	isSingleShortcut?: boolean;
	status: GraphWorkflowStatus;
	nodes: Record<string, GraphNodeRecord>;
	nodeOrder: string[];
	edges: GraphEdge[];
	edgeStates: Record<string, GraphEdgeState>;
	/** Shared runtime counters for edges carrying `edge.loopGroup`. */
	loopGroupStates?: Record<string, GraphLoopGroupState>;
	/** Loop runs already spent in this round on back/bounded edges later deleted via `update_wf` (prevents delete+re-add bypass of `MAX_TOTAL_LOOP_RUNS`). */
	retiredLoopRuns?: number;
	/** Deferred loop re-entries waiting for in-flight parallel siblings to finish before re-entering `targetNodeId` once with merged feedback. */
	pendingLoopReentries?: Record<string, GraphPendingLoopReentry>;
	/** Detached parallel read-only evaluations still draining on pinned `@cN` snapshots after an immediate `drain` loop re-entry. */
	drainingTasks?: GraphDrainingTask[];
	edgeSeq: number;
	activitySeq: number;
	notifiedSeq?: number;
	roundsHistory?: GraphRoundArchive[];
	createdAt: number;
	roundStartedAt: number;
	enteredSettlementAt?: number;
	updatedAt: number;
}

export interface GraphWorkflowLedger {
	version: 3;
	workflows: Record<string, GraphWorkflowRecord>;
}

export interface GraphWorkflowHistoryRecord {
	version: 3;
	id: string;
	name?: string;
	owner: string;
	ownerDepartment: string;
	parentWfId?: string;
	round: number;
	reworkCount: number;
	topologyVersion?: number;
	contributors: string[];
	worktreeId?: string;
	/** Explicit workspace & Git revision reference produced by this workflow before archiving. */
	workspace?: GraphWorkspaceRef;
	mergedAt?: number;
	status: "completed" | "cancelled";
	nodeCount: number;
	edgeCount: number;
	createdAt: number;
	enteredSettlementAt?: number;
	finishedAt: number;
	reason?: string;
	nodeSummary: GraphRoundNodeSummary[];
	roundsHistory?: GraphRoundArchive[];
	/** Total automatic loop retries executed during the final round before archiving (omitted when 0). */
	loopRuns?: number;
	/** Display-only static topology of the final round (absent on records archived before it was introduced). */
	topology?: GraphArchivedTopology;
}

/** Static per-node descriptor kept in archived topology (M13 redacted on write; enables both graph rendering and `fromWfId` template cloning). */
export interface GraphArchivedNode {
	target?: string;
	goal?: string;
	title?: string;
	files?: string[];
	writeScope?: string[];
	readOnly?: boolean;
	isolate?: boolean;
	snapshotId?: string;
	contextMode?: ContextMode;
	independent?: boolean;
	pipe?: GraphPipeMode;
	refs?: string[];
	outputSchema?: Record<string, unknown>;
	run?: string[];
	integration?: AcceptanceIntegrationMode;
	join?: GraphJoinPolicy;
	cancelRest?: boolean;
	onFail?: GraphJoinOnFailMode;
}

/** Archived edge with its static bound (`max`) plus optional runtime extension (`extraMax`) and final token/run counters. */
export interface GraphArchivedEdge {
	from: string;
	to: string;
	when: GraphEdgeOutcome;
	back: boolean;
	max?: number;
	extraMax?: number;
	pipe?: GraphPipeMode;
	ref?: string;
	failFast?: boolean;
	drain?: boolean;
	loopGroup?: string;
	token?: GraphEdgeToken;
	runs?: number;
}

/** Static topology snapshot appended to workflow history so archived workflows can be drawn as graphs or cloned via `fromWfId`. */
export interface GraphArchivedTopology {
	entryNodes: string[];
	outputNodes: string[];
	nodes: Record<string, GraphArchivedNode>;
	edges: GraphArchivedEdge[];
}

function archivedWriteScopeShorthand(entries: readonly WriteScopeEntry[] | undefined): string[] | undefined {
	if (!entries?.length) return undefined;
	const out: string[] = [];
	for (const entry of entries) {
		if (typeof entry === "string") {
			if (entry.trim()) out.push(entry.trim());
			continue;
		}
		const syms = entry.symbols?.length ? `#${entry.symbols.join(",")}` : "";
		if (entry.dir) {
			out.push(`${entry.dir.replace(/\/+$/, "")}/`);
		} else if (entry.file) {
			out.push(`file:${entry.file}${syms}`);
		} else if (entry.path) {
			out.push(`${entry.path}${syms}`);
		}
	}
	return out.length > 0 ? out : undefined;
}

/** Build the archived topology of a workflow's current round (pure; callers redact on write). */
export function archivedTopologyOf(
	wf: Pick<GraphWorkflowRecord, "entryNodes" | "outputNodes" | "nodes" | "nodeOrder" | "edges" | "edgeStates"> & {
		loopGroupStates?: Record<string, GraphLoopGroupState>;
	},
): GraphArchivedTopology {
	const nodes: Record<string, GraphArchivedNode> = {};
	for (const id of wf.nodeOrder) {
		const n = wf.nodes[id];
		if (!n) continue;
		if (n.kind === "join") {
			nodes[id] = {
				join: n.join ?? "all",
				...(n.cancelRest ? { cancelRest: true } : {}),
				...(n.onFail ? { onFail: n.onFail } : {}),
				...(n.title ? { title: n.title } : {}),
				...(n.pipe && n.pipe !== "summary" ? { pipe: n.pipe } : {}),
			};
			continue;
		}
		if (n.kind === "run") {
			nodes[id] = {
				...(n.run?.length ? { run: [...n.run] } : {}),
				...(n.integration !== undefined ? { integration: n.integration } : {}),
				...(n.snapshotId ? { snapshotId: n.snapshotId } : {}),
				...(n.join !== undefined ? { join: n.join } : {}),
				...(n.cancelRest ? { cancelRest: true } : {}),
				...(n.onFail ? { onFail: n.onFail } : {}),
			};
			continue;
		}
		const ws = archivedWriteScopeShorthand(n.writeScope);
		nodes[id] = {
			...(n.target ? { target: n.target } : {}),
			...(n.goal !== undefined ? { goal: n.goal } : {}),
			...(n.title ? { title: n.title } : {}),
			...(n.files?.length ? { files: [...n.files] } : {}),
			...(ws?.length ? { writeScope: ws } : {}),
			...(n.readOnly ? { readOnly: true } : {}),
			...(n.isolate !== undefined ? { isolate: n.isolate } : {}),
			...(n.snapshotId ? { snapshotId: n.snapshotId } : {}),
			...(n.contextMode ? { contextMode: n.contextMode } : {}),
			...(n.independent ? { independent: true } : {}),
			...(n.pipe && n.pipe !== "summary" ? { pipe: n.pipe } : {}),
			...(n.refs?.length ? { refs: [...n.refs] } : {}),
			...(n.outputSchema ? { outputSchema: structuredClone(n.outputSchema) } : {}),
			...(n.join !== undefined ? { join: n.join } : {}),
			...(n.cancelRest ? { cancelRest: true } : {}),
			...(n.onFail ? { onFail: n.onFail } : {}),
		};
	}
	return {
		entryNodes: [...wf.entryNodes],
		outputNodes: [...wf.outputNodes],
		nodes,
		edges: wf.edges.map((e) => {
			const st = wf.edgeStates[e.id];
			const prog = effectiveEdgeProgress(wf, e);
			return {
				from: e.from,
				to: e.to,
				when: e.when,
				back: e.back,
				...(e.max !== undefined ? { max: e.max } : {}),
				...(prog.extraMax > 0 ? { extraMax: prog.extraMax } : {}),
				...(e.pipe && e.pipe !== "summary" ? { pipe: e.pipe } : {}),
				...(e.ref ? { ref: e.ref } : {}),
				...(e.failFast ? { failFast: true } : {}),
				...(e.drain ? { drain: true } : {}),
				...(e.loopGroup ? { loopGroup: e.loopGroup } : {}),
				...(st && st.token !== "none" ? { token: st.token } : {}),
				...(prog.runs > 0 ? { runs: prog.runs } : {}),
			};
		}),
	};
}

