/**
 * Unified workflow graph model v3: one-shot `nodes + edges` pipelines owned by Boss or a sitting Manager.
 *
 * Pure and dependency-light (strip-types safe): types, the chained-arrow edge parser, connected-component
 * decomposition, static compiler (typo / dead-end / arbitrary-edge cycle-bound / serial-write enforcement),
 * and pure graph predicates shared by the execution engine, capacity footer, and ASCII renderer.
 *
 * Key invariants:
 * - Only 2 node kinds: `agent` (`{ target, goal, ... }`) and `run` (`{ run: [...] }`).
 * - Only 3 edge outcomes: `always` | `pass` | `fail`.
 * - `"owner"` is strictly forbidden in `nodes` and `edges`; entry nodes and normal exit nodes (`outputNodes`)
 *   are inferred automatically (or validated against explicit `output`).
 * - Disjoint connected components compile into independent one-shot pipelines that return immediately without
 *   waiting on slower siblings.
 * - Every cycle must contain at least one `max=N` (`1..5`) edge (on ANY edge in the cycle), and `max=N` is
 *   forbidden on edges outside cycles.
 * - Within one component (one shared pipeline worktree), write nodes must be pairwise ordered or mutually
 *   exclusive via opposite `pass`/`fail` verdict guards; concurrent writes in one component are statically refused.
 */

import type { ContextMode } from "../rack/rack-protocol.ts";
import type { AcceptanceCheckResult, AcceptanceIntegrationMode } from "./acceptance.ts";
import { parseWriteScopeShorthand, type WriteScopeEntry } from "./brief.ts";
import { sanitizeDeliverableDecisionBrief, type DeliverableDecisionBrief } from "./deliverable.ts";
import { containsGitPushCommand } from "./git-push-guard.ts";
import {
	computeNonGitArtifactsDigest,
	computeWorktreeContentDigest,
	type NonGitArtifactDigestNode,
	type WorktreeFingerprintOptions,
} from "./worktree-fingerprint.ts";

export const FORBIDDEN_OWNER_ENDPOINT = "owner";
const RESERVED_NODE_IDS = new Set(["__proto__", "constructor", "prototype"]);

export const GRAPH_NODE_KINDS = ["agent", "run", "join"] as const;
export type GraphNodeKind = (typeof GRAPH_NODE_KINDS)[number];

/** Multi-input synchronization policy: `"all"` (every incoming branch must fire), `"any"` (1-of-N), or integer `K` (`1..MAX_GRAPH_NODES` quorum). */
export type GraphJoinPolicy = "all" | "any" | number;

/** Failure-handling policy on a `join` gate when its required threshold becomes unreachable while siblings are still running. */
export const GRAPH_JOIN_ON_FAIL_MODES = ["collect", "cancel", "drain"] as const;
export type GraphJoinOnFailMode = (typeof GRAPH_JOIN_ON_FAIL_MODES)[number];

export function formatJoinPolicyLabel(join: GraphJoinPolicy, totalInputs?: number): string {
	if (join === "all") return totalInputs !== undefined ? `all (${totalInputs})` : "all";
	if (join === "any") return "any";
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
	/** Worktree id (`wf-*` or `dept-*`) when backed by a managed Steward worktree. */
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
	contextMode?: ContextMode;
	independent?: boolean;
	pipe?: GraphPipeMode;
	refs?: string[];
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
	contextMode?: ContextMode;
	independent?: boolean;
	refs?: string[];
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
	activations: number;
	evaluatedVersion?: number;
	verdict?: "pass" | "fail";
	gateResults?: AcceptanceCheckResult[];
	outputSummary?: string;
	outputPath?: string;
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
	contextMode?: ContextMode;
	independent?: boolean;
	pipe?: GraphPipeMode;
	refs?: string[];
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
			...(n.contextMode ? { contextMode: n.contextMode } : {}),
			...(n.independent ? { independent: true } : {}),
			...(n.pipe && n.pipe !== "summary" ? { pipe: n.pipe } : {}),
			...(n.refs?.length ? { refs: [...n.refs] } : {}),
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

// ---------------------------------------------------------------------------
// Edge parsing
// ---------------------------------------------------------------------------

export interface ParsedEdge {
	from: string;
	to: string;
	when?: string;
	max?: number;
	pipe?: GraphPipeMode;
	ref?: string;
	failFast?: boolean;
	drain?: boolean;
	loopGroup?: string;
	/** Internal marker connecting multiple edges expanded from a single set-arrow `max=N` rule. */
	autoLoopGroupKey?: string;
}

/**
 * Effective non-identity edge annotations, used to tell an exact duplicate declaration apart from a
 * conflicting redeclaration of the same `(from, to, when, ref)` edge. Defaults (`pipe=summary`, absent
 * boolean flags) are normalized away so `"a -> b"` and `"a -> b (pipe=summary)"` count as the same edge.
 */
function edgeAnnotationTokens(p: Pick<ParsedEdge, "max" | "pipe" | "failFast" | "drain" | "loopGroup">): string[] {
	const tokens: string[] = [];
	if (p.max !== undefined) tokens.push(`max=${p.max}`);
	if (p.pipe && p.pipe !== "summary") tokens.push(`pipe=${p.pipe}`);
	if (p.failFast === true) tokens.push("failFast");
	if (p.drain === true) tokens.push("drain");
	if (p.loopGroup) tokens.push(`group=${p.loopGroup}`);
	return tokens;
}

const PIPE_SET = new Set<string>(GRAPH_PIPE_MODES);
const OUTCOME_SET = new Set<string>(GRAPH_EDGE_OUTCOMES);

function validateLoopGroupId(raw: string, source: string): string {
	const clean = raw.trim();
	if (RESERVED_NODE_IDS.has(clean) || !LOOP_GROUP_ID_RE.test(clean)) {
		throw new Error(`Edge "${source}": group must be 1..32 chars of [A-Za-z0-9._-] (got "${raw}").`);
	}
	return clean;
}

function parseEndpoint(raw: string, source: string): { id: string; ref?: string; hasHash?: boolean } {
	const text = raw.trim();
	if (!text) throw new Error(`Edge "${source}" has an empty endpoint.`);
	const hash = text.indexOf("#");
	const slash = text.indexOf("/");
	const sep = hash >= 0 && slash >= 0 ? Math.min(hash, slash) : hash >= 0 ? hash : slash;
	if (sep < 0) return { id: text };
	const sym = text[sep]!;
	const id = text.slice(0, sep).trim();
	const ref = text.slice(sep + 1).trim();
	if (!id) throw new Error(`Edge "${source}" is missing a node id before "${sym}".`);
	if (!ref) throw new Error(`Edge "${source}" has an empty reference after "${sym}".`);
	return { id, ref, ...(sym === "#" ? { hasHash: true } : {}) };
}

function splitArrowSegments(body: string, source: string): string[] {
	const segments: string[] = [];
	let braceDepth = 0;
	let segStart = 0;
	let i = 0;
	while (i < body.length) {
		const ch = body[i]!;
		if (ch === "{") {
			if (braceDepth > 0) {
				throw new Error(`Edge "${source}": nested "{" is not allowed in endpoint groups.`);
			}
			braceDepth = 1;
			i += 1;
			continue;
		}
		if (ch === "}") {
			if (braceDepth === 0) {
				throw new Error(`Edge "${source}": unmatched "}".`);
			}
			braceDepth = 0;
			i += 1;
			continue;
		}
		if (braceDepth === 0) {
			if (ch === "-" && body[i + 1] === ">") {
				segments.push(body.slice(segStart, i).trim());
				i += 2;
				segStart = i;
				continue;
			}
			if (ch === "→") {
				segments.push(body.slice(segStart, i).trim());
				i += 1;
				segStart = i;
				continue;
			}
		}
		i += 1;
	}
	if (braceDepth !== 0) {
		throw new Error(`Edge "${source}": unmatched "{".`);
	}
	segments.push(body.slice(segStart).trim());
	return segments;
}

function parseEndpointGroup(
	rawSeg: string,
	source: string,
	forbidHashRef: boolean,
): Array<{ id: string; ref?: string }> {
	const text = rawSeg.trim();
	if (!text) throw new Error(`Edge "${source}" has an empty endpoint.`);
	if (text.startsWith("{")) {
		if (!text.endsWith("}") || text.indexOf("}") !== text.length - 1) {
			throw new Error(`Edge "${source}": malformed endpoint group "${text}" (expected "{a, b}").`);
		}
		const inner = text.slice(1, -1).trim();
		if (!inner) {
			throw new Error(`Edge "${source}" has an empty endpoint group "{}".`);
		}
		const parts = inner.split(",");
		const out: Array<{ id: string; ref?: string }> = [];
		const seen = new Set<string>();
		for (const rawPart of parts) {
			const trimmed = rawPart.trim();
			if (!trimmed) {
				throw new Error(`Edge "${source}" has an empty endpoint inside "${text}".`);
			}
			if (trimmed.includes("{") || trimmed.includes("}") || trimmed.includes("->") || trimmed.includes("→")) {
				throw new Error(`Edge "${source}": invalid endpoint "${trimmed}" inside "${text}".`);
			}
			const ep = parseEndpoint(trimmed, source);
			if (forbidHashRef && ep.hasHash) {
				throw new Error(`Edge "${source}": "#ref" is only allowed on a source endpoint.`);
			}
			const dedupeKey = `${ep.id}\0${ep.ref ?? ""}`;
			if (seen.has(dedupeKey)) {
				throw new Error(`Edge "${source}": duplicate endpoint "${trimmed}" in group "${text}".`);
			}
			seen.add(dedupeKey);
			out.push({ id: ep.id, ...(ep.ref ? { ref: ep.ref } : {}) });
		}
		return out;
	}
	if (text.includes("{") || text.includes("}")) {
		throw new Error(`Edge "${source}": malformed endpoint group "${text}" (expected "{a, b}").`);
	}
	const ep = parseEndpoint(text, source);
	if (forbidHashRef && ep.hasHash) {
		throw new Error(`Edge "${source}": "#ref" is only allowed on a source endpoint.`);
	}
	return [{ id: ep.id, ...(ep.ref ? { ref: ep.ref } : {}) }];
}

function parseAnnotation(
	raw: string,
	source: string,
): Pick<ParsedEdge, "when" | "max" | "pipe" | "failFast" | "drain" | "loopGroup"> {
	const out: Pick<ParsedEdge, "when" | "max" | "pipe" | "failFast" | "drain" | "loopGroup"> = {};
	for (const part of raw.split(",")) {
		const token = part.trim();
		if (!token) continue;
		if (token === "failFast") {
			out.failFast = true;
			continue;
		}
		if (token === "drain") {
			out.drain = true;
			continue;
		}
		const eq = token.indexOf("=");
		if (eq >= 0) {
			const key = token.slice(0, eq).trim();
			const value = token.slice(eq + 1).trim();
			if (key === "max") {
				const n = Number(value);
				if (!Number.isInteger(n) || n < 1 || n > MAX_LOOP_BOUND) {
					throw new Error(`Edge "${source}": max must be an integer 1..${MAX_LOOP_BOUND} (got "${value}").`);
				}
				out.max = n;
			} else if (key === "pipe") {
				if (!PIPE_SET.has(value)) {
					throw new Error(`Edge "${source}": pipe must be summary | full | none (got "${value}").`);
				}
				out.pipe = value as GraphPipeMode;
			} else if (key === "failFast") {
				if (value === "true") out.failFast = true;
				else if (value === "false") out.failFast = false;
				else {
					throw new Error(`Edge "${source}": failFast must be true or false (got "${value}").`);
				}
			} else if (key === "drain") {
				if (value === "true") out.drain = true;
				else if (value === "false") out.drain = false;
				else {
					throw new Error(`Edge "${source}": drain must be true or false (got "${value}").`);
				}
			} else if (key === "group") {
				out.loopGroup = validateLoopGroupId(value, source);
			} else {
				throw new Error(
					`Edge "${source}": unknown annotation "${key}" (use max=N, pipe=..., failFast, drain, group=..., or pass/fail/always).`,
				);
			}
			continue;
		}
		if (out.when !== undefined) {
			throw new Error(`Edge "${source}" declares two outcomes ("${out.when}" and "${token}").`);
		}
		out.when = token;
	}
	if (out.failFast === true && out.drain === true) {
		throw new Error(
			`Edge "${source}" cannot combine failFast (cancel running siblings) and drain (keep siblings running on snapshot).`,
		);
	}
	return out;
}

/**
 * Expand one edge input into concrete hops.
 *
 * - `"a -> b"`, chained `"a -> b -> c"` (also `→`)
 * - Set-arrow groups: `"a -> {b, c} -> {d, e}"`, `"{checks, revA, revB} -> fix (fail, max=2, failFast)"`
 * - `"audit#F1 -> fix"` (source slice reference)
 * - `"audit -> fix (fail, max=2, pipe=summary, failFast, group=g1)"`: the annotation applies to the final hop
 * - `{ from, to, when?, max?, pipe?, ref?, failFast?, group? | loopGroup? }`
 */
export function parseGraphEdge(input: GraphEdgeInput, autoLoopGroupKey?: string): ParsedEdge[] {
	if (typeof input !== "string") {
		const edgeLabel = `${input.from} -> ${input.to}`;
		const fromList = parseEndpointGroup(String(input.from ?? ""), edgeLabel, false);
		const toList = parseEndpointGroup(String(input.to ?? ""), edgeLabel, false);
		for (const to of toList) {
			if (to.ref) throw new Error(`Edge "${edgeLabel}": "#ref" is only allowed on the source.`);
		}
		if (input.max !== undefined && (!Number.isInteger(input.max) || input.max < 1 || input.max > MAX_LOOP_BOUND)) {
			throw new Error(`Edge "${edgeLabel}": max must be an integer 1..${MAX_LOOP_BOUND}.`);
		}
		if (input.pipe !== undefined && !PIPE_SET.has(input.pipe)) {
			throw new Error(`Edge "${edgeLabel}": pipe must be summary | full | none.`);
		}
		if (input.failFast === true && input.drain === true) {
			throw new Error(
				`Edge "${edgeLabel}" cannot combine failFast (cancel running siblings) and drain (keep siblings running on snapshot).`,
			);
		}
		const rawGroup = input.group ?? input.loopGroup;
		const loopGroup = rawGroup !== undefined ? validateLoopGroupId(String(rawGroup), edgeLabel) : undefined;
		const explicitRef = input.ref?.trim();
		const assignAuto =
			input.max !== undefined && !loopGroup && Boolean(autoLoopGroupKey) && fromList.length * toList.length > 1;
		const out: ParsedEdge[] = [];
		for (const from of fromList) {
			for (const to of toList) {
				const ref = explicitRef || from.ref;
				out.push({
					from: from.id,
					to: to.id,
					...(input.when?.trim() ? { when: input.when.trim() } : {}),
					...(input.max !== undefined ? { max: input.max } : {}),
					...(input.pipe ? { pipe: input.pipe } : {}),
					...(ref ? { ref } : {}),
					...(input.failFast === true ? { failFast: true } : {}),
					...(input.drain === true ? { drain: true } : {}),
					...(loopGroup ? { loopGroup } : {}),
					...(assignAuto ? { autoLoopGroupKey } : {}),
				});
			}
		}
		return out;
	}

	const source = input.trim();
	if (!source) throw new Error("Edge string must not be empty.");
	let body = source;
	let annotation: Pick<ParsedEdge, "when" | "max" | "pipe" | "failFast" | "drain" | "loopGroup"> = {};
	const open = source.lastIndexOf("(");
	if (open >= 0) {
		if (!source.endsWith(")")) throw new Error(`Edge "${source}": annotation must end with ")".`);
		const rawAnnot = source.slice(open + 1, -1);
		if (rawAnnot.includes("{") || rawAnnot.includes("}")) {
			throw new Error(`Edge "${source}": annotation cannot contain "{...}".`);
		}
		annotation = parseAnnotation(rawAnnot, source);
		body = source.slice(0, open).trim();
	} else if (source.includes(")")) {
		throw new Error(`Edge "${source}": unmatched ")".`);
	}

	const segments = splitArrowSegments(body, source);
	if (segments.length < 2) {
		throw new Error(
			`Edge "${source}" must connect at least two endpoints with "->", e.g. "work -> gate" or "gate -> work (fail, max=2)".`,
		);
	}
	const segGroups = segments.map((seg, idx) =>
		parseEndpointGroup(seg, source, idx === segments.length - 1),
	);
	const hops: ParsedEdge[] = [];
	for (let i = 0; i < segGroups.length - 1; i += 1) {
		const fromList = segGroups[i]!;
		const toList = segGroups[i + 1]!;
		const last = i === segGroups.length - 2;
		const assignAuto =
			last &&
			annotation.max !== undefined &&
			!annotation.loopGroup &&
			Boolean(autoLoopGroupKey) &&
			fromList.length * toList.length > 1;
		for (const from of fromList) {
			for (const to of toList) {
				hops.push({
					from: from.id,
					to: to.id,
					...(from.ref ? { ref: from.ref } : {}),
					...(last
						? {
								...(annotation.when !== undefined ? { when: annotation.when } : {}),
								...(annotation.max !== undefined ? { max: annotation.max } : {}),
								...(annotation.pipe !== undefined ? { pipe: annotation.pipe } : {}),
								...(annotation.failFast === true ? { failFast: true } : {}),
								...(annotation.drain === true ? { drain: true } : {}),
								...(annotation.loopGroup !== undefined ? { loopGroup: annotation.loopGroup } : {}),
								...(assignAuto ? { autoLoopGroupKey } : {}),
							}
						: {}),
				});
			}
		}
	}
	return hops;
}

// ---------------------------------------------------------------------------
// Static compiler & component decomposition
// ---------------------------------------------------------------------------

export interface CompileGraphContext {
	now: number;
	/** Canonical target -> read-only role (reviewer / explorer / reviewer pool). */
	isReadOnlyTarget?: (target: string) => boolean;
	/** External upstream `wfId` lookup for edge sources that are not node ids (e.g. `wf-abc -> fix`). */
	resolveExternalWf?: (wfId: string) => { readOnly?: boolean } | undefined;
}

export interface CompiledComponent {
	nodes: Record<string, GraphNodeRecord>;
	nodeOrder: string[];
	edges: GraphEdge[];
	edgeSeq: number;
	entryNodes: string[];
	outputNodes: string[];
	/** `true` when `outputNodes` were auto-inferred by the compiler rather than explicitly listed in `output`. */
	outputInferred?: boolean;
	externalRefs: string[];
	hasWriteNodes: boolean;
}

export function levenshtein(a: string, b: string): number {
	if (a === b) return 0;
	if (!a.length) return b.length;
	if (!b.length) return a.length;
	let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 1; i <= a.length; i += 1) {
		const cur = [i];
		for (let j = 1; j <= b.length; j += 1) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			cur[j] = Math.min((prev[j] ?? 0) + 1, (cur[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
		}
		prev = cur;
	}
	return prev[b.length] ?? 0;
}

function suggest(name: string, candidates: readonly string[]): string {
	let best: string | undefined;
	let bestDist = Number.POSITIVE_INFINITY;
	for (const c of candidates) {
		const d = levenshtein(name.toLowerCase(), c.toLowerCase());
		if (d < bestDist) {
			bestDist = d;
			best = c;
		}
	}
	return best && bestDist <= 2 ? ` Did you mean "${best}"?` : "";
}

export function validateNodeId(id: string): string {
	const clean = id.trim();
	if (RESERVED_NODE_IDS.has(clean)) {
		throw new Error(
			`Invalid node id "${id}": "${clean}" is a reserved JavaScript prototype property name and cannot be used in workflow definitions.`,
		);
	}
	if (clean === FORBIDDEN_OWNER_ENDPOINT) {
		throw new Error(
			`"${FORBIDDEN_OWNER_ENDPOINT}" is forbidden in workflow definitions; workflows start at entry nodes and return to you automatically.`,
		);
	}
	if (!GRAPH_NODE_ID_RE.test(clean)) {
		throw new Error(`Invalid node id "${id}": use 1..48 chars of [A-Za-z0-9._-].`);
	}
	return clean;
}

function validateRunCommands(nodeId: string, commands: readonly string[]): string[] {
	if (commands.length === 0) throw new Error(`Node "${nodeId}": run requires at least 1 command.`);
	if (commands.length > MAX_RUN_COMMANDS) {
		throw new Error(`Node "${nodeId}": run supports at most ${MAX_RUN_COMMANDS} commands (got ${commands.length}).`);
	}
	return commands.map((raw) => {
		const cmd = String(raw ?? "").trim();
		if (!cmd) throw new Error(`Node "${nodeId}": run contains an empty command.`);
		if (containsGitPushCommand(cmd)) {
			throw new Error(`Node "${nodeId}": git push is forbidden in workflow run commands.`);
		}
		return cmd;
	});
}

function validateJoinPolicy(nodeId: string, raw: unknown): GraphJoinPolicy {
	if (raw === "all" || raw === "any") return raw;
	if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= MAX_GRAPH_NODES) {
		return raw;
	}
	throw new Error(
		`Node "${nodeId}": join must be "all", "any", or an integer quorum 1..${MAX_GRAPH_NODES} (got ${JSON.stringify(raw)}).`,
	);
}

const ON_FAIL_SET = new Set<string>(GRAPH_JOIN_ON_FAIL_MODES);

function compileNode(id: string, input: GraphNodeInput, ctx: CompileGraphContext): GraphNodeRecord {
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		throw new Error(`Node "${id}" must be an object.`);
	}
	if ("owner" in input && (input as { owner?: unknown }).owner !== undefined) {
		throw new Error(
			`Node "${id}": { owner: true } checkpoints are removed; workflows run one-shot and return automatically. To continue after reviewing results, call create_wf({ wfId, ... }).`,
		);
	}
	if (input.cancelRest !== undefined && typeof input.cancelRest !== "boolean") {
		throw new Error(`Node "${id}": cancelRest must be a boolean.`);
	}
	if (input.cancelRest === true && input.join === undefined) {
		throw new Error(
			`Node "${id}": cancelRest requires an explicit join policy ("all", "any", or quorum integer K).`,
		);
	}
	let onFailMode: GraphJoinOnFailMode | undefined;
	if (input.onFail !== undefined) {
		if (typeof input.onFail !== "string" || !ON_FAIL_SET.has(input.onFail)) {
			throw new Error(`Node "${id}": onFail must be "collect", "cancel", or "drain" (got ${JSON.stringify(input.onFail)}).`);
		}
		if (input.join === undefined) {
			throw new Error(`Node "${id}": onFail requires an explicit join policy ("all", "any", or quorum integer K).`);
		}
		if (input.cancelRest === true && input.onFail === "collect") {
			throw new Error(
				`Node "${id}": cannot combine cancelRest: true with onFail: "collect" (use onFail: "drain" to cancel on early pass while draining on early fail, or omit onFail).`,
			);
		}
		onFailMode = input.onFail as GraphJoinOnFailMode;
	}
	const joinPolicy = input.join !== undefined ? validateJoinPolicy(id, input.join) : undefined;
	const hasRun = input.run !== undefined;
	const target = input.target?.trim() || undefined;
	if (target && ["boss", "self", "me"].includes(target.toLowerCase())) {
		throw new Error(
			`Node "${id}": Target "boss" is only valid as a top-level root objective: create_wf({ target: "boss", goal }); never include "boss" inside nodes.`,
		);
	}
	const kinds = [hasRun, Boolean(target)].filter(Boolean).length;
	if (kinds > 1) {
		throw new Error(
			`Node "${id}" mixes node kinds; use either target (agent) or run (commands) — split into two nodes linked by edges: ["work -> gate", "gate -> work (fail, max=2)"].`,
		);
	}
	const base = { id, state: "waiting" as const, activations: 0, updatedAt: ctx.now };

	if (kinds === 0) {
		if (joinPolicy !== undefined) {
			const stray = ([
				"writeScope",
				"files",
				"readOnly",
				"isolate",
				"independent",
				"contextMode",
				"context",
				"refs",
				"goal",
				"integration",
			] as const).filter((k) => input[k] !== undefined);
			if (stray.length) {
				throw new Error(
					`Join node "${id}" only accepts join, cancelRest, onFail, title, and pipe (got ${stray.join(", ")}); add target or run to make it an agent or command node.`,
				);
			}
			const title = input.title?.trim() || undefined;
			return {
				...base,
				kind: "join",
				pipe: input.pipe ?? "summary",
				join: joinPolicy,
				...(input.cancelRest === true ? { cancelRest: true } : {}),
				...(onFailMode ? { onFail: onFailMode } : {}),
				...(title ? { title } : {}),
			};
		}
		throw new Error(
			`Node "${id}" needs target (agent), run (commands), or join (barrier), e.g. { target: "w1", goal: "..." } or { run: ["..."] } or { join: "all" }.`,
		);
	}
	const goal = input.goal?.trim() || undefined;

	if (hasRun) {
		const stray = ([
			"writeScope",
			"files",
			"readOnly",
			"isolate",
			"independent",
			"contextMode",
			"context",
			"pipe",
			"refs",
			"goal",
			"title",
		] as const).filter((k) => input[k] !== undefined);
		if (stray.length) {
			throw new Error(
				`Run node "${id}" only accepts run and integration (got ${stray.join(", ")}); put agent fields on a separate target node and link them via edges.`,
			);
		}
		const rawRun = typeof input.run === "string" ? [input.run] : Array.isArray(input.run) ? input.run : [];
		const run = validateRunCommands(id, rawRun);
		return {
			...base,
			kind: "run",
			pipe: "none",
			run,
			...(input.integration ? { integration: input.integration } : {}),
			...(joinPolicy !== undefined ? { join: joinPolicy } : {}),
			...(input.cancelRest === true ? { cancelRest: true } : {}),
			...(onFailMode ? { onFail: onFailMode } : {}),
		};
	}

	const independent = input.independent === true;
	if (independent && input.contextMode === "continue") {
		throw new Error(`Agent node "${id}": independent: true cannot be combined with contextMode: "continue".`);
	}
	if (independent && input.pipe !== undefined && input.pipe !== "none") {
		throw new Error(`Agent node "${id}": independent: true clean-room nodes require pipe="none" (got "${input.pipe}").`);
	}
	if (!goal && !independent) throw new Error(`Agent node "${id}" requires goal (unless independent: true).`);
	if (input.integration !== undefined) throw new Error(`Agent node "${id}" cannot set integration (run nodes only).`);
	const readOnly =
		input.readOnly === true || independent || (target ? ctx.isReadOnlyTarget?.(target) === true : false);
	const writeScope = input.writeScope ? parseWriteScopeShorthand(input.writeScope) : undefined;
	if (readOnly && writeScope?.length) {
		throw new Error(`Agent node "${id}" is read-only (readOnly / independent / reviewer target) and cannot declare writeScope.`);
	}
	if (readOnly && input.isolate === true) {
		throw new Error(`Agent node "${id}" is read-only and cannot request isolate.`);
	}
	const title = input.title?.trim() || undefined;
	const context = input.context?.trim() || undefined;
	const files = input.files?.map((f) => f.trim()).filter(Boolean);
	const refs = input.refs?.map((r) => r.trim()).filter(Boolean);
	if (independent && refs?.length) {
		throw new Error(`Agent node "${id}": independent: true clean-room nodes cannot declare refs.`);
	}
	return {
		...base,
		kind: "agent",
		pipe: input.pipe ?? (independent ? "none" : "summary"),
		target,
		...(goal ? { goal } : {}),
		...(title ? { title } : {}),
		...(context ? { context } : {}),
		...(files?.length ? { files } : {}),
		...(refs?.length ? { refs } : {}),
		...(writeScope?.length ? { writeScope } : {}),
		...(readOnly ? { readOnly: true } : {}),
		...(input.isolate !== undefined ? { isolate: input.isolate } : {}),
		...(input.contextMode ? { contextMode: input.contextMode } : {}),
		...(independent ? { independent: true } : {}),
		...(joinPolicy !== undefined ? { join: joinPolicy } : {}),
		...(input.cancelRest === true ? { cancelRest: true } : {}),
		...(onFailMode ? { onFail: onFailMode } : {}),
	};
}

/** Pass/fail node: run commands, 0-token join/quorum gates, or read-only agent evaluations. */
export function isVerdictNode(node: Pick<GraphNodeRecord, "kind" | "readOnly"> | undefined): boolean {
	return Boolean(
		node && (node.kind === "run" || node.kind === "join" || (node.kind === "agent" && node.readOnly === true)),
	);
}

/**
 * True when an agent workflow node drives conditional (`pass`/`fail`) routing or gates a multi-node/worktree workflow
 * as a read-only evaluation step, and therefore MUST deliver an explicit structured `verdict: "pass" | "fail"`.
 * Standalone single-node read-only tasks without outgoing edges or a worktree (e.g. research/investigation), and
 * pure unconditional fan-in/pipeline read-only nodes whose outgoing edges are all `(always)`, do not require a verdict.
 */
export function nodeRequiresExplicitVerdict(
	wf: Pick<GraphWorkflowRecord, "nodeOrder" | "edges" | "worktreeId">,
	node: Pick<GraphNodeRecord, "id" | "kind" | "readOnly"> | undefined,
): boolean {
	if (!node || node.kind !== "agent") return false;
	const outs = wf.edges.filter((e) => e.from === node.id);
	if (outs.some((e) => e.when === "pass" || e.when === "fail")) return true;
	if (node.readOnly === true) {
		if (outs.length > 0 && outs.every((e) => e.when === "always")) return false;
		const isStandaloneReadOnly = wf.nodeOrder.length === 1 && outs.length === 0 && !wf.worktreeId;
		return !isStandaloneReadOnly;
	}
	return false;
}

export function isWriteNode(node: Pick<GraphNodeRecord, "kind" | "readOnly"> | undefined): boolean {
	return Boolean(node && node.kind === "agent" && node.readOnly !== true);
}

function defaultWhen(fromNode: GraphNodeRecord | undefined, externalReadOnly = false): GraphEdgeOutcome {
	if (fromNode) return isVerdictNode(fromNode) ? "pass" : "always";
	return externalReadOnly ? "pass" : "always";
}

function hasUnhandledNormalExit(outs: readonly GraphEdge[]): boolean {
	return !outs.some((e) => e.when === "pass" || e.when === "always");
}

function bfsReach(seeds: readonly string[], adj: ReadonlyMap<string, readonly string[]>): Set<string> {
	const seen = new Set<string>(seeds);
	const queue = [...seeds];
	while (queue.length > 0) {
		const cur = queue.shift()!;
		for (const next of adj.get(cur) ?? []) {
			if (!seen.has(next)) {
				seen.add(next);
				queue.push(next);
			}
		}
	}
	return seen;
}

function buildAdjacency(edges: readonly Pick<GraphEdge, "from" | "to">[], reverse = false): Map<string, string[]> {
	const map = new Map<string, string[]>();
	for (const e of edges) {
		const [a, b] = reverse ? [e.to, e.from] : [e.from, e.to];
		const list = map.get(a);
		if (list) list.push(b);
		else map.set(a, [b]);
	}
	return map;
}

/** Classify back-edges with a deterministic DFS from `roots` in declaration order. */
export function classifyBackEdges(
	nodeIds: readonly string[],
	edges: readonly Pick<GraphEdge, "from" | "to">[],
	roots: readonly string[],
): boolean[] {
	const out = new Map<string, number[]>();
	edges.forEach((e, idx) => {
		const list = out.get(e.from) ?? [];
		list.push(idx);
		out.set(e.from, list);
	});
	const back = edges.map(() => false);
	const color = new Map<string, 0 | 1 | 2>();
	const visit = (start: string): void => {
		const stack: Array<{ id: string; cursor: number }> = [{ id: start, cursor: 0 }];
		color.set(start, 1);
		while (stack.length > 0) {
			const top = stack[stack.length - 1]!;
			const list = out.get(top.id) ?? [];
			if (top.cursor >= list.length) {
				color.set(top.id, 2);
				stack.pop();
				continue;
			}
			const idx = list[top.cursor]!;
			top.cursor += 1;
			const to = edges[idx]!.to;
			const c = color.get(to) ?? 0;
			if (c === 1) {
				back[idx] = true;
			} else if (c === 0) {
				color.set(to, 1);
				stack.push({ id: to, cursor: 0 });
			}
		}
	};
	for (const r of roots) {
		if ((color.get(r) ?? 0) === 0) visit(r);
	}
	for (const id of nodeIds) {
		if ((color.get(id) ?? 0) === 0) visit(id);
	}
	return back;
}

/** Return the first cycle found in a directed graph (empty array when acyclic). */
function findDirectedCycle(nodeIds: readonly string[], edges: readonly Pick<GraphEdge, "from" | "to">[]): string[] {
	const out = buildAdjacency(edges, false);
	const color = new Map<string, 0 | 1 | 2>();
	const parent = new Map<string, string>();
	for (const start of nodeIds) {
		if ((color.get(start) ?? 0) !== 0) continue;
		const stack: Array<{ id: string; cursor: number }> = [{ id: start, cursor: 0 }];
		color.set(start, 1);
		while (stack.length > 0) {
			const top = stack[stack.length - 1]!;
			const neighbors = out.get(top.id) ?? [];
			if (top.cursor >= neighbors.length) {
				color.set(top.id, 2);
				stack.pop();
				continue;
			}
			const next = neighbors[top.cursor]!;
			top.cursor += 1;
			const c = color.get(next) ?? 0;
			if (c === 1) {
				const cycle = [next];
				let cur = top.id;
				while (cur && cur !== next) {
					cycle.push(cur);
					cur = parent.get(cur) ?? "";
				}
				cycle.push(next);
				cycle.reverse();
				return cycle;
			}
			if (c === 0) {
				parent.set(next, top.id);
				color.set(next, 1);
				stack.push({ id: next, cursor: 0 });
			}
		}
	}
	return [];
}

/** Nodes on any forward path from `start` to `end` (inclusive), i.e. the body of the loop closed by `end -> start`. */
export function loopBody(wf: Pick<GraphWorkflowRecord, "edges">, start: string, end: string): Set<string> {
	const fwd = new Map<string, string[]>();
	const rev = new Map<string, string[]>();
	for (const e of wf.edges) {
		if (e.back) continue;
		fwd.set(e.from, [...(fwd.get(e.from) ?? []), e.to]);
		rev.set(e.to, [...(rev.get(e.to) ?? []), e.from]);
	}
	const down = bfsReach([start], fwd);
	const up = bfsReach([end], rev);
	const body = new Set<string>([start, end]);
	for (const n of down) if (up.has(n)) body.add(n);
	return body;
}

/**
 * Enforce static serial-write safety inside a single connected component:
 * every pair of write nodes `(u, v)` must either be ordered in the forward DAG (`u ->* v` or `v ->* u`)
 * or mutually exclusive via opposite `pass`/`fail` guards of a common ancestor verdict node.
 * A forward order alone is not enough across a loop re-entry: a back-edge can re-activate a write
 * node inside its loop body while a downstream write outside that body is still running.
 */
function assertSerialWritesInComponent(
	nodeOrder: readonly string[],
	nodes: Readonly<Record<string, GraphNodeRecord>>,
	internalEdges: readonly GraphEdge[],
): void {
	const writeIds = nodeOrder.filter((id) => isWriteNode(nodes[id]));
	if (writeIds.length <= 1) return;

	// A write agent node with explicit `pass`/`fail` outgoing edges routes by verdict exactly like a verdict
	// node at runtime (`nodeRequiresExplicitVerdict`), so its branches are mutually exclusive guards too.
	// Keep the global `isVerdictNode` untouched so `defaultWhen` still defaults write-node edges to `always`.
	const verdictRoutedIds = new Set<string>();
	for (const e of internalEdges) {
		if (e.when === "pass" || e.when === "fail") verdictRoutedIds.add(e.from);
	}
	const actsAsVerdict = (id: string): boolean => {
		const n = nodes[id];
		if (!n) return false;
		if (isVerdictNode(n)) return true;
		return n.kind === "agent" && verdictRoutedIds.has(id);
	};

	const fwdEdges = internalEdges.filter((e) => !e.back);
	const fwdAdj = buildAdjacency(fwdEdges, false);
	const fwdIn = new Map<string, GraphEdge[]>();
	const indeg = new Map<string, number>(nodeOrder.map((id) => [id, 0]));
	for (const e of fwdEdges) {
		const list = fwdIn.get(e.to) ?? [];
		list.push(e);
		fwdIn.set(e.to, list);
		indeg.set(e.to, (indeg.get(e.to) ?? 0) + 1);
	}

	// Topological sort of the forward DAG to compute sound `mustGuards` sets (every path from entry passes through these verdict outcomes).
	const rank = new Map(nodeOrder.map((id, i) => [id, i]));
	const ready = nodeOrder.filter((id) => (indeg.get(id) ?? 0) === 0);
	const topo: string[] = [];
	while (ready.length > 0) {
		ready.sort((a, b) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0));
		const cur = ready.shift()!;
		topo.push(cur);
		for (const next of fwdAdj.get(cur) ?? []) {
			const d = (indeg.get(next) ?? 0) - 1;
			indeg.set(next, d);
			if (d === 0) ready.push(next);
		}
	}
	for (const id of nodeOrder) if (!topo.includes(id)) topo.push(id);

	const mustGuards = new Map<string, Set<string>>();
	for (const id of topo) {
		const incoming = fwdIn.get(id) ?? [];
		if (incoming.length === 0) {
			mustGuards.set(id, new Set());
			continue;
		}
		let intersection: Set<string> | undefined;
		for (const e of incoming) {
			const srcGuards = new Set<string>(mustGuards.get(e.from) ?? []);
			if (actsAsVerdict(e.from) && (e.when === "pass" || e.when === "fail")) {
				srcGuards.add(`${e.from}:${e.when}`);
			}
			if (!intersection) {
				intersection = srcGuards;
			} else {
				for (const g of [...intersection]) {
					if (!srcGuards.has(g)) intersection.delete(g);
				}
			}
		}
		mustGuards.set(id, intersection ?? new Set());
	}

	const reachCache = new Map<string, Set<string>>();
	const reaches = (from: string, to: string): boolean => {
		let set = reachCache.get(from);
		if (!set) {
			set = bfsReach([from], fwdAdj);
			reachCache.set(from, set);
		}
		return set.has(to);
	};

	const oppositeGuard = (guard: string): string | undefined => {
		const idx = guard.lastIndexOf(":");
		if (idx < 0) return undefined;
		const node = guard.slice(0, idx);
		const verdict = guard.slice(idx + 1);
		if (verdict === "pass") return `${node}:fail`;
		if (verdict === "fail") return `${node}:pass`;
		return undefined;
	};

	const areMutuallyExclusive = (u: string, v: string): boolean => {
		const gu = mustGuards.get(u) ?? new Set<string>();
		const gv = mustGuards.get(v) ?? new Set<string>();
		for (const guard of gu) {
			const opposite = oppositeGuard(guard);
			if (opposite && gv.has(opposite)) return true;
		}
		return false;
	};

	const throwConcurrent = (u: string, v: string, loop?: { from: string; to: string }): never => {
		const loopNote = loop
			? ` Loop re-entry on "${loop.from} -> ${loop.to}" can re-activate "${u}" while "${v}" is still running.`
			: "";
		throw new Error(
			`Concurrent write nodes "${u}" and "${v}" cannot share one pipeline worktree.${loopNote} Either add an edge ("${u} -> ${v}") to serialize them on the shared worktree, place them on opposite pass/fail branches, or remove connecting edges so they become disconnected subgraphs in the same create_wf call (each gets its own independent worktree).`,
		);
	};

	for (let i = 0; i < writeIds.length; i += 1) {
		const u = writeIds[i]!;
		for (let j = i + 1; j < writeIds.length; j += 1) {
			const v = writeIds[j]!;
			if (reaches(u, v) || reaches(v, u) || areMutuallyExclusive(u, v)) continue;
			throwConcurrent(u, v);
		}
	}

	// A forward edge `u ->* v` only proves serialization on a single pass. When a back-edge
	// re-activates the loop body, a write inside the body can run again while a downstream
	// write outside the body is still in flight; only proven mutual exclusion makes that safe.
	for (const back of internalEdges) {
		if (!back.back) continue;
		const body = loopBody({ edges: [...internalEdges] }, back.to, back.from);
		const bodyWrites = writeIds.filter((id) => body.has(id));
		if (bodyWrites.length === 0) continue;
		const reentryGuard =
			actsAsVerdict(back.from) && (back.when === "pass" || back.when === "fail")
				? `${back.from}:${back.when}`
				: undefined;
		const reentryOpposite = reentryGuard ? oppositeGuard(reentryGuard) : undefined;
		for (const u of bodyWrites) {
			for (const v of writeIds) {
				if (body.has(v)) continue;
				if (!reaches(u, v) && !reaches(back.to, v)) continue;
				if (areMutuallyExclusive(u, v)) continue;
				// Re-entry happens only on the back-edge outcome; a downstream write guarded by the opposite
				// verdict outcome (e.g. `r -> v (pass)` when `r -> u (fail)` re-enters) cannot overlap.
				if (reentryOpposite && (mustGuards.get(v) ?? new Set<string>()).has(reentryOpposite)) continue;
				throwConcurrent(u, v, { from: back.from, to: back.to });
			}
		}
	}
}

type InternalCompilingEdge = GraphEdge & { autoLoopGroupKey?: string };

/**
 * Pick one entry node per uncovered source strongly connected component of the internal graph.
 *
 * A cycle-only component has no zero-in-degree node, so its entry must be chosen *inside* the source SCC instead of
 * taking the earliest declared node of the whole component (which could be a downstream node declared first). When the
 * source SCC carries marked loop edges (`drain` / `failFast` / shared `loopGroup` failure edges) the entry must be a
 * root that classifies every one of them as a back-edge (only back-edges honor those flags). A lone agent rework
 * marker names the loop header directly, so its target wins; shared loop groups and run-gate markers can belong to a
 * nested loop, where the declared-order head already classifies every marker as back and keeps the outer entry. An SCC
 * without marked loop edges keeps its declared-order head. The rule is purely structural (independent of whether a
 * default `when` was spelled out) so definition serialization / recompilation never flips it.
 */
function sourceComponentEntryNodes(
	compNodeOrder: readonly string[],
	nodes: Readonly<Record<string, GraphNodeRecord>>,
	internalEdges: readonly GraphEdge[],
	fullAdj: ReadonlyMap<string, readonly string[]>,
	externalRefs: readonly string[],
	initialEntries: readonly string[],
): string[] {
	const orderIndex = new Map(compNodeOrder.map((id, i) => [id, i]));
	const internal = internalEdges.filter((e) => orderIndex.has(e.from) && orderIndex.has(e.to));
	const adj = buildAdjacency(internal, false);

	// Tarjan SCC over the internal graph (members sorted by declaration order keeps the result deterministic).
	const indexOf = new Map<string, number>();
	const lowLink = new Map<string, number>();
	const onStack = new Set<string>();
	const stack: string[] = [];
	const sccOf = new Map<string, number>();
	const sccs: string[][] = [];
	let nextIndex = 0;
	const strongConnect = (v: string): void => {
		indexOf.set(v, nextIndex);
		lowLink.set(v, nextIndex);
		nextIndex += 1;
		stack.push(v);
		onStack.add(v);
		for (const w of adj.get(v) ?? []) {
			if (!indexOf.has(w)) {
				strongConnect(w);
				lowLink.set(v, Math.min(lowLink.get(v)!, lowLink.get(w)!));
			} else if (onStack.has(w)) {
				lowLink.set(v, Math.min(lowLink.get(v)!, indexOf.get(w)!));
			}
		}
		if (lowLink.get(v) !== indexOf.get(v)) return;
		const members: string[] = [];
		for (;;) {
			const w = stack.pop()!;
			onStack.delete(w);
			sccOf.set(w, sccs.length);
			members.push(w);
			if (w === v) break;
		}
		members.sort((a, b) => orderIndex.get(a)! - orderIndex.get(b)!);
		sccs.push(members);
	};
	for (const id of compNodeOrder) {
		if (!indexOf.has(id)) strongConnect(id);
	}

	const sccHasIncoming = new Set<number>();
	for (const e of internal) {
		const from = sccOf.get(e.from);
		const to = sccOf.get(e.to);
		if (from !== undefined && to !== undefined && from !== to) sccHasIncoming.add(to);
	}
	const pickRepresentative = (members: readonly string[]): string => {
		const memberSet = new Set(members);
		const inScc = internal.filter((e) => memberSet.has(e.from) && memberSet.has(e.to));
		const isMarkedLoopEdge = (e: GraphEdge): boolean =>
			e.drain === true || e.failFast === true || (e.loopGroup !== undefined && e.when === "fail");
		const marked = inScc.filter(isMarkedLoopEdge);
		if (marked.length === 0) return members[0]!;
		// `routeCompletion` honors `drain`/`failFast` only on edges classified `back`, so the entry must be a DFS root that
		// turns every marked loop edge of the SCC into a back-edge.
		const qualifies = (root: string): boolean => {
			const flags = classifyBackEdges(members, inScc, [root]);
			return inScc.every((e, i) => !isMarkedLoopEdge(e) || flags[i] === true);
		};
		// A single agent rework marker (`reviewA -> fix (fail, max=2, failFast)`) names the loop header directly, so its
		// target wins even when a downstream sink was declared first. Markers that are a shared loop group (fan-in from
		// parallel reviewers) or that leave a 0-token run gate (inner verification bound) may belong to a nested loop,
		// where the declared-order head already classifies every marker as back (`audit` in `audit -> fix -> check ->
		// audit`) and must keep the outer entry.
		const headCanStayOuter = marked.some((e) => e.loopGroup !== undefined || nodes[e.from]?.kind === "run");
		if (headCanStayOuter && qualifies(members[0]!)) return members[0]!;
		const targets = [...new Set(marked.map((e) => e.to))].sort((a, b) => orderIndex.get(a)! - orderIndex.get(b)!);
		for (const target of targets) {
			if (qualifies(target)) return target;
		}
		return members[0]!;
	};

	// Source SCCs have no incoming internal edges, so reaching one entry cannot cover another source SCC: a single
	// pass over the uncovered source SCCs is enough.
	const reach = bfsReach([...initialEntries, ...externalRefs], fullAdj);
	const uncoveredSourceSccs = sccs
		.filter((members, idx) => !sccHasIncoming.has(idx) && members.some((id) => !reach.has(id)))
		.sort((a, b) => orderIndex.get(a[0]!)! - orderIndex.get(b[0]!)!);
	const entries: string[] = [];
	for (const members of uncoveredSourceSccs) {
		const pick = pickRepresentative(members);
		if (!entries.includes(pick)) entries.push(pick);
	}
	return entries;
}

function compileSingleComponent(
	compNodeOrder: string[],
	allNodes: Readonly<Record<string, GraphNodeRecord>>,
	rawCompEdges: InternalCompilingEdge[],
	explicitOutput: readonly string[] | undefined,
): CompiledComponent {
	const compSet = new Set(compNodeOrder);
	const nodes: Record<string, GraphNodeRecord> = {};
	for (const id of compNodeOrder) nodes[id] = allNodes[id]!;

	// Resolve auto-assigned loop groups for set-arrow `max=N` expansions (e.g. `{a, b} -> fix (fail, max=2)` -> `g1`).
	const usedGroups = new Set<string>();
	const autoCounts = new Map<string, number>();
	for (const e of rawCompEdges) {
		if (e.loopGroup) usedGroups.add(e.loopGroup);
		if (e.autoLoopGroupKey) {
			autoCounts.set(e.autoLoopGroupKey, (autoCounts.get(e.autoLoopGroupKey) ?? 0) + 1);
		}
	}
	const resolvedAutoGroups = new Map<string, string>();
	let groupSeq = 1;
	for (const [autoKey, count] of autoCounts) {
		if (count < 2) continue;
		while (usedGroups.has(`g${groupSeq}`)) groupSeq += 1;
		const gid = `g${groupSeq}`;
		usedGroups.add(gid);
		resolvedAutoGroups.set(autoKey, gid);
		groupSeq += 1;
	}
	const compEdges: GraphEdge[] = rawCompEdges.map(({ autoLoopGroupKey, ...rest }) => {
		const autoGid = autoLoopGroupKey ? resolvedAutoGroups.get(autoLoopGroupKey) : undefined;
		const loopGroup = rest.loopGroup ?? autoGid;
		return {
			...rest,
			...(loopGroup ? { loopGroup } : {}),
		};
	});

	const internalEdges = compEdges.filter((e) => compSet.has(e.from) && compSet.has(e.to));
	const externalRefs = [...new Set(compEdges.filter((e) => !compSet.has(e.from)).map((e) => e.from))];

	// 1) Entry nodes: nodes with no incoming edges at all, plus one representative per uncovered source strongly
	//    connected component (a cycle-only component has no zero-in-degree node, so its entry is picked inside the
	//    source SCC — preferring explicit `drain`/`failFast` targets, then shared loop-group failure back-edge
	//    targets — and never from a downstream SCC declared earlier).
	const hasIn = new Set(compEdges.map((e) => e.to));
	const sourceEntries = compNodeOrder.filter((id) => !hasIn.has(id));
	const fullAdj = buildAdjacency(compEdges, false);
	const entryNodes = [
		...sourceEntries,
		...sourceComponentEntryNodes(compNodeOrder, nodes, internalEdges, fullAdj, externalRefs, sourceEntries),
	];

	// 2) Cycle validation:
	//    (a) every edge carrying `max=N` / `failFast` / `loopGroup` must actually belong to a cycle;
	//    (b) all edges sharing `loopGroup` must declare the same `max=N`;
	//    (c) removing all `max`-bounded edges must leave a DAG (so EVERY cycle is bounded!).
	const internalAdj = buildAdjacency(internalEdges, false);
	const groupMaxById = new Map<string, number>();
	for (const e of compEdges) {
		if (e.loopGroup !== undefined && e.max === undefined) {
			throw new Error(
				`Edge "${e.from} -> ${e.to}" declares group="${e.loopGroup}" without max=N; add max=1..${MAX_LOOP_BOUND}.`,
			);
		}
		if (e.failFast === true && e.drain === true) {
			throw new Error(
				`Edge "${e.from} -> ${e.to}" cannot combine failFast and drain.`,
			);
		}
		if (e.failFast === true || e.drain === true) {
			const flagName = e.drain === true ? "drain" : "failFast";
			if (!compSet.has(e.from)) {
				throw new Error(
					`Edge "${e.from} -> ${e.to}" has ${flagName} on an external input edge; ${flagName} is only valid on cycle/loop edges.`,
				);
			}
			const reachFromTo = bfsReach([e.to], internalAdj);
			if (!reachFromTo.has(e.from)) {
				throw new Error(
					`Edge "${e.from} -> ${e.to}" has ${flagName} outside a cycle; ${flagName} is only valid on cycle/loop edges.`,
				);
			}
		}
		if (e.max === undefined) continue;
		if (!compSet.has(e.from)) {
			throw new Error(`Edge "${e.from} -> ${e.to}" has max=${e.max} on an external input edge; max=N is only valid on edges inside a cycle.`);
		}
		const reachFromTo = bfsReach([e.to], internalAdj);
		if (!reachFromTo.has(e.from)) {
			throw new Error(
				`Edge "${e.from} -> ${e.to}" has max=${e.max} but is not part of any cycle (add a back-edge like "${e.to} -> ${e.from} (fail, max=2)" or remove max).`,
			);
		}
		if (e.loopGroup !== undefined) {
			const prevMax = groupMaxById.get(e.loopGroup);
			if (prevMax !== undefined && prevMax !== e.max) {
				throw new Error(
					`Loop group "${e.loopGroup}" declares conflicting max bounds (${prevMax} vs ${e.max}); all edges sharing group="${e.loopGroup}" must declare the same max=N.`,
				);
			}
			groupMaxById.set(e.loopGroup, e.max);
		}
	}
	const unboundedEdges = internalEdges.filter((e) => e.max === undefined);
	const unboundedCycle = findDirectedCycle(compNodeOrder, unboundedEdges);
	if (unboundedCycle.length > 0) {
		const path = unboundedCycle.join(" -> ");
		const lastFrom = unboundedCycle[unboundedCycle.length - 2]!;
		const lastTo = unboundedCycle[unboundedCycle.length - 1]!;
		throw new Error(
			`Unbounded cycle (${path}). Add max=N (1..${MAX_LOOP_BOUND}) to at least one edge in the cycle, e.g. "${lastFrom} -> ${lastTo} (fail, max=2)".`,
		);
	}

	// 3) Back-edge classification (DFS from entryNodes + externalRefs) & join/quorum cardinality validation.
	const backFlags = classifyBackEdges(compNodeOrder, compEdges, [...entryNodes, ...externalRefs]);
	const edges = compEdges.map((e, i) => ({ ...e, back: backFlags[i] === true }));
	for (const id of compNodeOrder) {
		const n = nodes[id]!;
		const fwdIn = edges.filter((e) => e.to === id && !e.back);
		if (n.kind === "join" && fwdIn.length === 0) {
			throw new Error(
				`Join node "${id}" requires at least one incoming forward edge (e.g. "{a, b} -> ${id}").`,
			);
		}
		if (typeof n.join === "number") {
			if (fwdIn.length === 0) {
				throw new Error(`Node "${id}" declares quorum join=${n.join} but has no incoming forward edges.`);
			}
			if (n.join > fwdIn.length) {
				throw new Error(
					`Node "${id}" declares quorum join=${n.join}, which exceeds its ${fwdIn.length} incoming forward edge(s) (${fwdIn.map((e) => e.from).join(", ")}).`,
				);
			}
		}
	}

	// 4) Output (normal exit) inference & validation + dead-end check.
	const outsByNode = new Map<string, GraphEdge[]>();
	for (const e of edges) {
		const list = outsByNode.get(e.from) ?? [];
		list.push(e);
		outsByNode.set(e.from, list);
	}
	let outputNodes: string[];
	if (explicitOutput && explicitOutput.length > 0) {
		for (const outId of explicitOutput) {
			const outs = outsByNode.get(outId) ?? [];
			if (!hasUnhandledNormalExit(outs)) {
				const normalEdge = outs.find((e) => e.when === "always" || e.when === "pass");
				throw new Error(
					`Output node "${outId}" already forwards its normal outcome to "${normalEdge?.to ?? "?"}"; remove that outgoing edge or specify the actual exit node in output.`,
				);
			}
		}
		outputNodes = [...explicitOutput];
	} else {
		outputNodes = compNodeOrder.filter((id) => hasUnhandledNormalExit(outsByNode.get(id) ?? []));
	}
	if (outputNodes.length === 0) {
		throw new Error(
			`Pipeline (${compNodeOrder.join(", ")}) has no exit node that can return to you. Give a verdict/review node an unhandled pass exit, drop a cycle edge, or specify output explicitly.`,
		);
	}

	const revInternal = buildAdjacency(
		edges.filter((e) => compSet.has(e.from) && compSet.has(e.to)),
		true,
	);
	const canReachExit = bfsReach(outputNodes, revInternal);
	const deadEnds = compNodeOrder.filter((id) => !canReachExit.has(id));
	if (deadEnds.length > 0) {
		throw new Error(
			`Dead-end node(s): ${deadEnds.join(", ")} can never reach an exit node (${outputNodes.join(", ")}).`,
		);
	}

	// 5) Static serial-write enforcement within this connected component.
	assertSerialWritesInComponent(
		compNodeOrder,
		nodes,
		edges.filter((e) => compSet.has(e.from) && compSet.has(e.to)),
	);

	return {
		nodes,
		nodeOrder: compNodeOrder,
		edges,
		edgeSeq: edges.length,
		entryNodes,
		outputNodes,
		outputInferred: !(explicitOutput && explicitOutput.length > 0),
		externalRefs,
		hasWriteNodes: compNodeOrder.some((id) => isWriteNode(nodes[id])),
	};
}

/**
 * Compile, validate, and split a `nodes + edges` definition into independent connected components.
 * Each returned component becomes its own one-shot `wf-*` pipeline returning immediately on completion.
 */
export function compileWorkflowComponents(
	input: {
		nodes: Record<string, GraphNodeInput>;
		edges?: GraphEdgeInput | readonly GraphEdgeInput[];
		output?: readonly string[];
	},
	ctx: CompileGraphContext,
): CompiledComponent[] {
	const entries = Object.entries(input.nodes ?? {});
	if (entries.length === 0) {
		throw new Error("Workflow requires at least one node.");
	}
	const nodes: Record<string, GraphNodeRecord> = Object.create(null);
	const nodeOrder: string[] = [];
	for (const [rawId, def] of entries) {
		const id = validateNodeId(rawId);
		if (nodes[id]) throw new Error(`Duplicate node id "${id}".`);
		nodes[id] = compileNode(id, def, ctx);
		nodeOrder.push(id);
	}
	if (nodeOrder.length > MAX_GRAPH_NODES) {
		throw new Error(`Workflow cannot exceed ${MAX_GRAPH_NODES} nodes (got ${nodeOrder.length}).`);
	}

	const explicitOutput = input.output ? [...new Set(input.output.map((s) => s.trim()).filter(Boolean))] : undefined;
	if (explicitOutput) {
		for (const outId of explicitOutput) {
			if (outId === FORBIDDEN_OWNER_ENDPOINT) {
				throw new Error(`"${FORBIDDEN_OWNER_ENDPOINT}" cannot appear in output; list actual node id(s).`);
			}
			validateNodeId(outId);
			if (!nodes[outId]) {
				throw new Error(`Unknown output node "${outId}".${suggest(outId, nodeOrder)}`);
			}
		}
	}

	// Parse and validate all explicit edges.
	const rawEdges: readonly GraphEdgeInput[] =
		input.edges === undefined ? [] : Array.isArray(input.edges) ? input.edges : [input.edges as GraphEdgeInput];
	const parsed: ParsedEdge[] = [];
	rawEdges.forEach((raw, ruleIdx) => {
		parsed.push(...parseGraphEdge(raw, `auto_${ruleIdx}`));
	});
	if (parsed.length > MAX_GRAPH_EDGES) {
		throw new Error(`Workflow cannot exceed ${MAX_GRAPH_EDGES} edges (got ${parsed.length}).`);
	}

	// Edge identity is (from, to, when, ref): `ref` selects a node inside an external upstream workflow, so
	// `wf-a#scan -> fix` and `wf-a#tests -> fix` are two distinct edges that must both be preserved.
	// Repeating the exact same edge is idempotent; repeating it with conflicting annotations is an error.
	const seenByKey = new Map<string, string>();
	const allEdges: InternalCompilingEdge[] = [];
	let seq = 0;

	for (const p of parsed) {
		const label = `${p.from} -> ${p.to}`;
		if (p.from === FORBIDDEN_OWNER_ENDPOINT || p.to === FORBIDDEN_OWNER_ENDPOINT) {
			throw new Error(
				`Edge "${label}": "${FORBIDDEN_OWNER_ENDPOINT}" is forbidden in edges — workflows start at entry nodes and return automatically at exit nodes.`,
			);
		}
		const fromId = validateNodeId(p.from);
		const toId = validateNodeId(p.to);
		if (!nodes[toId]) {
			throw new Error(`Edge "${label}" references unknown target "${toId}".${suggest(toId, nodeOrder)}`);
		}
		const fromNode = nodes[fromId];
		const externalSource = fromNode ? undefined : ctx.resolveExternalWf?.(fromId);
		if (!fromNode && !externalSource) {
			throw new Error(`Edge "${label}" references unknown source "${fromId}".${suggest(fromId, nodeOrder)}`);
		}
		const whenRaw = p.when ?? defaultWhen(fromNode, externalSource?.readOnly === true);
		if (!OUTCOME_SET.has(whenRaw)) {
			throw new Error(`Edge "${label}": "${whenRaw}" is not valid; use always | pass | fail.`);
		}
		const when = whenRaw as GraphEdgeOutcome;
		const key = `${fromId}\0${toId}\0${when}\0${p.ref ?? ""}`;
		const annotationSig = edgeAnnotationTokens(p).join(", ");
		const prevAnnotationSig = seenByKey.get(key);
		if (prevAnnotationSig !== undefined) {
			if (prevAnnotationSig === annotationSig) continue;
			const refSuffix = p.ref ? `#${p.ref}` : "";
			throw new Error(
				`Edge "${fromId}${refSuffix} -> ${toId}" (${when}) is declared more than once with conflicting annotations (${prevAnnotationSig || "none"} vs ${annotationSig || "none"}); merge them into one edge or remove the duplicate.`,
			);
		}
		seenByKey.set(key, annotationSig);
		seq += 1;
		allEdges.push({
			id: `e${seq}`,
			from: fromId,
			to: toId,
			when,
			...(p.when === undefined ? { whenInferred: true } : {}),
			...(p.max !== undefined ? { max: p.max } : {}),
			...(p.pipe ? { pipe: p.pipe } : {}),
			...(p.ref ? { ref: p.ref } : {}),
			...(p.failFast === true ? { failFast: true } : {}),
			...(p.drain === true ? { drain: true } : {}),
			...(p.loopGroup ? { loopGroup: p.loopGroup } : {}),
			...(p.autoLoopGroupKey ? { autoLoopGroupKey: p.autoLoopGroupKey } : {}),
			back: false,
		});
	}

	// Partition into undirected connected components over internal edges (preserving declaration order).
	const undirected = new Map<string, string[]>();
	for (const id of nodeOrder) undirected.set(id, []);
	for (const e of allEdges) {
		if (nodes[e.from] && nodes[e.to]) {
			undirected.get(e.from)!.push(e.to);
			undirected.get(e.to)!.push(e.from);
		}
	}
	const visited = new Set<string>();
	const components: CompiledComponent[] = [];
	const orderIndex = new Map(nodeOrder.map((id, i) => [id, i]));

	for (const start of nodeOrder) {
		if (visited.has(start)) continue;
		const comp = bfsReach([start], undirected);
		for (const id of comp) visited.add(id);
		const compOrder = [...comp].sort((a, b) => (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0));
		const compEdges = allEdges
			.filter((e) => comp.has(e.to) && (comp.has(e.from) || !nodes[e.from]))
			.map((e, idx) => ({ ...e, id: `e${idx + 1}` }));
		let compOutput: string[] | undefined;
		if (explicitOutput) {
			compOutput = explicitOutput.filter((id) => comp.has(id));
			if (compOutput.length === 0) {
				throw new Error(
					`output does not specify an exit node for disconnected pipeline component (${compOrder.join(", ")}). Include an output node for every component or omit output to infer exits automatically.`,
				);
			}
		}
		components.push(compileSingleComponent(compOrder, nodes, compEdges, compOutput));
	}

	return components;
}

/**
 * Convenience wrapper compiling a single connected workflow graph (throws if input splits into >1 component).
 */
export function compileWorkflowGraph(
	input: {
		nodes: Record<string, GraphNodeInput>;
		edges?: GraphEdgeInput | readonly GraphEdgeInput[];
		output?: readonly string[];
	},
	ctx: CompileGraphContext,
): CompiledComponent {
	const components = compileWorkflowComponents(input, ctx);
	if (components.length !== 1) {
		throw new Error(
			`Expected a single connected workflow component, got ${components.length} disconnected components (${components.map((c) => c.nodeOrder.join("+")).join(", ")}).`,
		);
	}
	return components[0]!;
}

// ---------------------------------------------------------------------------
// Pure runtime predicates
// ---------------------------------------------------------------------------

export function isTerminalNodeState(state: GraphNodeState): boolean {
	return (
		state === "passed" ||
		state === "failed" ||
		state === "done" ||
		state === "skipped" ||
		state === "cancelled"
	);
}

/** Whether an edge leaving `node` matches the node's recorded outcome. */
export function edgeMatchesOutcome(
	edge: Pick<GraphEdge, "when">,
	node: Pick<GraphNodeRecord, "kind" | "verdict">,
): boolean {
	if (edge.when === "always") return true;
	if (edge.when === "pass") return node.verdict === "pass";
	if (edge.when === "fail") return node.verdict === "fail";
	return false;
}

/** No node is executing (agents dispatched / run commands in flight / detached snapshot-draining tasks running). */
export function isWorkflowQuiescent(
	wf: Pick<GraphWorkflowRecord, "nodes"> & { drainingTasks?: readonly GraphDrainingTask[] },
): boolean {
	if (wf.drainingTasks && wf.drainingTasks.length > 0) return false;
	return !Object.values(wf.nodes).some((n) => n.state === "running");
}

/** True when `wf` configures `drain` loop re-entry or `onFail: "drain"` join gates, requiring pinned `@cN` read-only snapshots. */
export function workflowUsesDrainSnapshots(wf: Pick<GraphWorkflowRecord, "nodes" | "edges">): boolean {
	if (wf.edges.some((e) => e.drain === true)) return true;
	return Object.values(wf.nodes).some((n) => n.onFail === "drain");
}

// ---------------------------------------------------------------------------
// Stored ledger sanitization (shared by graph-store and rack readDiskWorkflows)
// ---------------------------------------------------------------------------

const STORED_VALID_KINDS = new Set<string>(GRAPH_NODE_KINDS);
const STORED_VALID_STATES = new Set<string>(GRAPH_NODE_STATES);
const STORED_VALID_OUTCOMES = new Set<string>(GRAPH_EDGE_OUTCOMES);
const STORED_VALID_STATUSES = new Set<string>(GRAPH_WORKFLOW_STATUSES);
const STORED_VALID_PIPES = new Set<string>(GRAPH_PIPE_MODES);
const STORED_VALID_CONTEXT_MODES = new Set<string>(["continue", "fresh", "distilled"]);
const STORED_VALID_INTEGRATIONS = new Set<string>(["never", "on-overlap", "always"]);
const STORED_VALID_ROUND_STATUSES = new Set<string>(["awaiting_settlement", "blocked", "completed", "cancelled"]);

function storedIsPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function storedFiniteOr(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function storedPrototypeUnsafe(key: string): boolean {
	return key === "__proto__" || key === "constructor" || key === "prototype";
}

export function isValidHistoryNodeSummary(raw: unknown): boolean {
	if (!storedIsPlainObject(raw)) return false;
	if (typeof raw.id !== "string" || !raw.id.trim()) return false;
	if (typeof raw.kind !== "string" || !STORED_VALID_KINDS.has(raw.kind)) return false;
	if (typeof raw.state !== "string" || !STORED_VALID_STATES.has(raw.state)) return false;
	if (typeof raw.activations !== "number" || !Number.isFinite(raw.activations)) return false;
	if (raw.assignedMember !== undefined && typeof raw.assignedMember !== "string") return false;
	if (raw.taskId !== undefined && typeof raw.taskId !== "string") return false;
	if (
		raw.historyTaskIds !== undefined &&
		(!Array.isArray(raw.historyTaskIds) || !raw.historyTaskIds.every((id) => typeof id === "string"))
	) {
		return false;
	}
	if (raw.verdict !== undefined && raw.verdict !== "pass" && raw.verdict !== "fail") return false;
	if (raw.outputSummary !== undefined && typeof raw.outputSummary !== "string") return false;
	if (raw.outputPath !== undefined && typeof raw.outputPath !== "string") return false;
	if (raw.risksCount !== undefined && (typeof raw.risksCount !== "number" || !Number.isFinite(raw.risksCount))) {
		return false;
	}
	if (raw.deliverableBrief !== undefined && !storedIsPlainObject(raw.deliverableBrief)) return false;
	return true;
}

export function isValidRoundArchive(raw: unknown): boolean {
	if (!storedIsPlainObject(raw)) return false;
	if (
		typeof raw.round !== "number" ||
		!Number.isFinite(raw.round) ||
		typeof raw.startedAt !== "number" ||
		!Number.isFinite(raw.startedAt) ||
		typeof raw.endedAt !== "number" ||
		!Number.isFinite(raw.endedAt)
	) {
		return false;
	}
	if (typeof raw.status !== "string" || !STORED_VALID_ROUND_STATUSES.has(raw.status)) return false;
	return Array.isArray(raw.nodeSummary) && raw.nodeSummary.every(isValidHistoryNodeSummary);
}

function sanitizeStoredWriteScope(raw: unknown): WriteScopeEntry[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const out: WriteScopeEntry[] = [];
	for (const entry of raw) {
		if (typeof entry === "string") {
			if (entry.trim()) out.push(entry);
			continue;
		}
		if (!storedIsPlainObject(entry)) continue;
		const spec: { file?: string; dir?: string; path?: string; symbols?: string[] } = {};
		if (typeof entry.file === "string" && entry.file.trim()) spec.file = entry.file;
		if (typeof entry.dir === "string" && entry.dir.trim()) spec.dir = entry.dir;
		if (typeof entry.path === "string" && entry.path.trim()) spec.path = entry.path;
		if (Array.isArray(entry.symbols)) {
			const symbols = entry.symbols.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
			if (symbols.length > 0) spec.symbols = symbols;
		}
		if (spec.file !== undefined || spec.dir !== undefined || spec.path !== undefined) out.push(spec);
	}
	return out.length > 0 ? out : undefined;
}

function sanitizeStoredGateResults(raw: unknown): AcceptanceCheckResult[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const out: AcceptanceCheckResult[] = [];
	for (const item of raw) {
		if (!storedIsPlainObject(item)) continue;
		if (typeof item.command !== "string" || typeof item.ok !== "boolean" || typeof item.durationMs !== "number" || !Number.isFinite(item.durationMs)) {
			continue;
		}
		const result: AcceptanceCheckResult = {
			command: item.command,
			ok: item.ok,
			durationMs: item.durationMs,
		};
		if (item.exitCode === null || (typeof item.exitCode === "number" && Number.isFinite(item.exitCode))) {
			result.exitCode = item.exitCode;
		}
		if (typeof item.stepIndex === "number" && Number.isFinite(item.stepIndex) && item.stepIndex >= 1) {
			result.stepIndex = Math.floor(item.stepIndex);
		}
		if (typeof item.totalSteps === "number" && Number.isFinite(item.totalSteps) && item.totalSteps >= 1) {
			result.totalSteps = Math.floor(item.totalSteps);
		}
		if (Array.isArray(item.summary)) {
			const summary = item.summary
				.filter((entry): entry is { name: string; status: string } =>
					storedIsPlainObject(entry) && typeof entry.name === "string" && typeof entry.status === "string",
				)
				.map((entry) => ({ name: entry.name, status: entry.status }));
			if (summary.length > 0) result.summary = summary;
		}
		if (typeof item.errorSnippet === "string") result.errorSnippet = item.errorSnippet;
		if (typeof item.stderrTail === "string") result.stderrTail = item.stderrTail;
		if (typeof item.logPath === "string") result.logPath = item.logPath;
		if (typeof item.cached === "boolean") result.cached = item.cached;
		if (item.cachedFrom === "worker" || item.cachedFrom === "reviewer" || item.cachedFrom === "host" || item.cachedFrom === "bg") {
			result.cachedFrom = item.cachedFrom;
		}
		if (typeof item.cachedAt === "number" && Number.isFinite(item.cachedAt)) result.cachedAt = item.cachedAt;
		out.push(result);
	}
	return out.length > 0 ? out : undefined;
}

const STORED_VALID_WORKSPACE_KINDS = new Set(["pipeline", "department", "root"]);

function sanitizeStoredWorkspaceRef(raw: unknown): GraphWorkspaceRef | undefined {
	if (!storedIsPlainObject(raw)) return undefined;
	const ws = raw as Partial<GraphWorkspaceRef>;
	if (typeof ws.kind !== "string" || !STORED_VALID_WORKSPACE_KINDS.has(ws.kind)) return undefined;
	if (typeof ws.path !== "string" || !ws.path.trim()) return undefined;
	return {
		kind: ws.kind as GraphWorkspaceRef["kind"],
		...(typeof ws.worktreeId === "string" && ws.worktreeId.trim() ? { worktreeId: ws.worktreeId.trim() } : {}),
		path: ws.path.trim(),
		...(typeof ws.branch === "string" && ws.branch.trim() ? { branch: ws.branch.trim() } : {}),
		...(typeof ws.commit === "string" && ws.commit.trim() ? { commit: ws.commit.trim() } : {}),
		...(typeof ws.contentRev === "number" && Number.isFinite(ws.contentRev) && ws.contentRev > 0
			? { contentRev: Math.floor(ws.contentRev) }
			: {}),
	};
}

function sanitizeStoredNode(
	rawNode: unknown,
	nodeId: string,
	wfKey: string,
	now: number,
): { ok: true; node: GraphNodeRecord } | { ok: false; reason: string } {
	if (!storedIsPlainObject(rawNode)) {
		return { ok: false, reason: `workflow "${wfKey}" node "${nodeId}" is not an object` };
	}
	const n = rawNode as Partial<GraphNodeRecord>;
	if (typeof n.id !== "string" || n.id !== nodeId) {
		return { ok: false, reason: `workflow "${wfKey}" node "${nodeId}" has a missing or mismatched id` };
	}
	if (typeof n.kind !== "string" || !STORED_VALID_KINDS.has(n.kind)) {
		return { ok: false, reason: `workflow "${wfKey}" node "${nodeId}" has invalid kind: ${String(n.kind)}` };
	}
	const node: GraphNodeRecord = {
		id: nodeId,
		kind: n.kind as GraphNodeKind,
		state: typeof n.state === "string" && STORED_VALID_STATES.has(n.state) ? (n.state as GraphNodeState) : "waiting",
		pipe: n.pipe === "full" || n.pipe === "none" ? n.pipe : "summary",
		activations: storedFiniteOr(n.activations, 0),
		updatedAt: storedFiniteOr(n.updatedAt, now),
	};
	for (const key of [
		"target",
		"goal",
		"title",
		"context",
		"taskId",
		"assignedMember",
		"outputSummary",
		"outputPath",
		"selfVerifySummary",
		"blockReason",
		"enteredVia",
		"artifactDigest",
		"startArtifactDigest",
	] as const) {
		if (typeof n[key] === "string") node[key] = n[key];
	}
	const stringList = (value: unknown): string[] | undefined => {
		if (!Array.isArray(value)) return undefined;
		const list = value.filter((item): item is string => typeof item === "string");
		return list.length > 0 ? list : undefined;
	};
	const files = stringList(n.files);
	if (files) node.files = files;
	const refs = stringList(n.refs);
	if (refs) node.refs = refs;
	const historyTaskIds = stringList(n.historyTaskIds);
	if (historyTaskIds) node.historyTaskIds = historyTaskIds;
	const blockedLoopEdges = stringList(n.blockedLoopEdges);
	if (blockedLoopEdges) node.blockedLoopEdges = blockedLoopEdges;
	const enteredViaEdges = stringList(n.enteredViaEdges);
	if (enteredViaEdges) node.enteredViaEdges = enteredViaEdges;
	const run = stringList(n.run);
	if (run) node.run = run;
	const writeScope = sanitizeStoredWriteScope(n.writeScope);
	if (writeScope) node.writeScope = writeScope;
	for (const key of ["readOnly", "isolate", "independent", "artifactStaleOnComplete", "cancelRest"] as const) {
		if (typeof n[key] === "boolean") node[key] = n[key];
	}
	if (
		n.join === "all" ||
		n.join === "any" ||
		(typeof n.join === "number" && Number.isInteger(n.join) && n.join >= 1 && n.join <= MAX_GRAPH_NODES)
	) {
		node.join = n.join;
	}
	if (typeof n.onFail === "string" && ON_FAIL_SET.has(n.onFail)) {
		node.onFail = n.onFail as GraphJoinOnFailMode;
	}
	if (typeof n.snapshotWorktreeId === "string" && n.snapshotWorktreeId.trim()) {
		node.snapshotWorktreeId = n.snapshotWorktreeId.trim();
	}
	if (typeof n.snapshotCommit === "string" && n.snapshotCommit.trim()) {
		node.snapshotCommit = n.snapshotCommit.trim();
	}
	if (typeof n.snapshotRev === "number" && Number.isFinite(n.snapshotRev) && n.snapshotRev > 0) {
		node.snapshotRev = Math.floor(n.snapshotRev);
	}
	if (typeof n.artifactRev === "number" && Number.isFinite(n.artifactRev) && n.artifactRev > 0) {
		node.artifactRev = Math.floor(n.artifactRev);
	}
	if (typeof n.contextMode === "string" && STORED_VALID_CONTEXT_MODES.has(n.contextMode)) {
		node.contextMode = n.contextMode as ContextMode;
	}
	if (typeof n.integration === "string" && STORED_VALID_INTEGRATIONS.has(n.integration)) {
		node.integration = n.integration as AcceptanceIntegrationMode;
	}
	if (typeof n.evaluatedVersion === "number" && Number.isFinite(n.evaluatedVersion) && n.evaluatedVersion >= 0) {
		node.evaluatedVersion = Math.floor(n.evaluatedVersion);
	}
	if (typeof n.risksCount === "number" && Number.isFinite(n.risksCount) && n.risksCount > 0) {
		node.risksCount = Math.floor(n.risksCount);
	}
	const deliverableBrief = sanitizeDeliverableDecisionBrief(n.deliverableBrief);
	if (deliverableBrief) node.deliverableBrief = deliverableBrief;
	const nodeWorkspace = sanitizeStoredWorkspaceRef(n.workspace);
	if (nodeWorkspace) node.workspace = nodeWorkspace;
	if (n.verdict === "pass" || n.verdict === "fail") node.verdict = n.verdict;
	const gateResults = sanitizeStoredGateResults(n.gateResults);
	if (gateResults) node.gateResults = gateResults;
	if (typeof n.bindingVersion === "number" && Number.isFinite(n.bindingVersion) && n.bindingVersion >= 1) {
		node.bindingVersion = Math.floor(n.bindingVersion);
	}
	if (typeof n.handoffContext === "string" && n.handoffContext.trim()) {
		node.handoffContext = n.handoffContext;
	}
	if (storedIsPlainObject(n.pendingHandoff)) {
		const ph = n.pendingHandoff as Partial<GraphNodeHandoffState>;
		if (typeof ph.fromTaskId === "string" && ph.fromTaskId && typeof ph.toTarget === "string" && ph.toTarget) {
			node.pendingHandoff = {
				fromTaskId: ph.fromTaskId,
				...(typeof ph.fromExecutor === "string" && ph.fromExecutor ? { fromExecutor: ph.fromExecutor } : {}),
				toTarget: ph.toTarget,
				toBindingVersion:
					typeof ph.toBindingVersion === "number" && Number.isFinite(ph.toBindingVersion) && ph.toBindingVersion >= 1
						? Math.floor(ph.toBindingVersion)
						: (node.bindingVersion ?? 1),
				requestedAt: storedFiniteOr(ph.requestedAt, now),
				...(typeof ph.note === "string" && ph.note.trim() ? { note: ph.note } : {}),
			};
		}
	}
	if (Array.isArray(n.attempts)) {
		const validStatuses = new Set<string>(GRAPH_NODE_ATTEMPT_STATUSES);
		const sanitizedAttempts: GraphNodeAttempt[] = [];
		for (const rawAttempt of n.attempts) {
			if (!storedIsPlainObject(rawAttempt)) continue;
			const a = rawAttempt as Partial<GraphNodeAttempt>;
			if (
				typeof a.attempt !== "number" ||
				!Number.isFinite(a.attempt) ||
				a.attempt < 1 ||
				typeof a.taskId !== "string" ||
				!a.taskId ||
				typeof a.boundTarget !== "string" ||
				typeof a.status !== "string" ||
				!validStatuses.has(a.status)
			) {
				continue;
			}
			sanitizedAttempts.push({
				attempt: Math.floor(a.attempt),
				taskId: a.taskId,
				bindingVersion:
					typeof a.bindingVersion === "number" && Number.isFinite(a.bindingVersion) && a.bindingVersion >= 1
						? Math.floor(a.bindingVersion)
						: 1,
				boundTarget: a.boundTarget,
				...(typeof a.executor === "string" && a.executor ? { executor: a.executor } : {}),
				status: a.status as GraphNodeAttemptStatus,
				startedAt: storedFiniteOr(a.startedAt, now),
				...(typeof a.finishedAt === "number" && Number.isFinite(a.finishedAt) ? { finishedAt: a.finishedAt } : {}),
				...(a.verdict === "pass" || a.verdict === "fail" ? { verdict: a.verdict } : {}),
				...(typeof a.deliverablePath === "string" && a.deliverablePath ? { deliverablePath: a.deliverablePath } : {}),
				...(typeof a.artifactRev === "number" && Number.isFinite(a.artifactRev) && a.artifactRev > 0
					? { artifactRev: Math.floor(a.artifactRev) }
					: {}),
				...(typeof a.handoffNote === "string" && a.handoffNote.trim() ? { handoffNote: a.handoffNote } : {}),
			});
		}
		if (sanitizedAttempts.length > 0) {
			node.attempts =
				sanitizedAttempts.length > MAX_NODE_ATTEMPTS
					? sanitizedAttempts.slice(-MAX_NODE_ATTEMPTS)
					: sanitizedAttempts;
		}
	}
	return { ok: true, node };
}

function sanitizeStoredEdge(raw: unknown, wfKey: string): { ok: true; edge: GraphEdge } | { ok: false; reason: string } {
	if (!storedIsPlainObject(raw)) {
		return { ok: false, reason: `workflow "${wfKey}" has an edge that is not an object` };
	}
	const e = raw as Partial<GraphEdge>;
	if (typeof e.id !== "string" || typeof e.from !== "string" || typeof e.to !== "string" || typeof e.when !== "string") {
		return { ok: false, reason: `workflow "${wfKey}" has an edge missing id/from/to/when` };
	}
	if (storedPrototypeUnsafe(e.id)) {
		return { ok: false, reason: `workflow "${wfKey}" edge "${e.id}" uses a reserved JavaScript prototype property name` };
	}
	if (!STORED_VALID_OUTCOMES.has(e.when)) {
		return { ok: false, reason: `workflow "${wfKey}" edge "${e.id}" has invalid when: ${e.when}` };
	}
	const edge: GraphEdge = {
		id: e.id,
		from: e.from,
		to: e.to,
		when: e.when as GraphEdgeOutcome,
		back: e.back === true,
	};
	if (typeof e.max === "number" && Number.isFinite(e.max)) edge.max = e.max;
	if (typeof e.pipe === "string" && STORED_VALID_PIPES.has(e.pipe)) edge.pipe = e.pipe as GraphPipeMode;
	if (typeof e.ref === "string") edge.ref = e.ref;
	if (e.failFast === true) edge.failFast = true;
	if (e.drain === true && !edge.failFast) edge.drain = true;
	if (typeof e.loopGroup === "string" && !storedPrototypeUnsafe(e.loopGroup) && LOOP_GROUP_ID_RE.test(e.loopGroup)) {
		edge.loopGroup = e.loopGroup;
	}
	return { ok: true, edge };
}

/**
 * Validate and normalize one stored v3 workflow record from `workflows.json`.
 * Shared by the host ledger reader and the member-side rack reader; returns a reason instead of throwing
 * so callers can decide between `WorkflowLedgerCorruptError` and best-effort skipping.
 */
export function sanitizeStoredWorkflow(
	raw: unknown,
	wfKey: string,
): { ok: true; workflow: GraphWorkflowRecord } | { ok: false; reason: string } {
	if (!storedIsPlainObject(raw)) {
		return { ok: false, reason: `workflow "${wfKey}" is not an object` };
	}
	const rec = raw as Partial<GraphWorkflowRecord> & { version?: unknown };
	if (rec.version !== 3) {
		return { ok: false, reason: `workflow "${wfKey}" has invalid version: ${String(rec.version)}` };
	}
	if (typeof rec.id !== "string" || !rec.id.trim()) {
		return { ok: false, reason: `workflow "${wfKey}" is missing id` };
	}
	if (rec.id !== wfKey) {
		return { ok: false, reason: `workflow "${wfKey}" has id "${rec.id}" that does not match its key` };
	}
	if (typeof rec.owner !== "string" || !rec.owner.trim()) {
		return { ok: false, reason: `workflow "${wfKey}" is missing owner` };
	}
	if (!rec.nodes || typeof rec.nodes !== "object" || Array.isArray(rec.nodes)) {
		return { ok: false, reason: `workflow "${wfKey}" has invalid nodes` };
	}
	if (!Array.isArray(rec.edges)) {
		return { ok: false, reason: `workflow "${wfKey}" has invalid edges` };
	}
	const now = Date.now();
	const nodes: Record<string, GraphNodeRecord> = Object.create(null) as Record<string, GraphNodeRecord>;
	for (const [nodeId, rawNode] of Object.entries(rec.nodes)) {
		if (storedPrototypeUnsafe(nodeId)) {
			return {
				ok: false,
				reason: `workflow "${wfKey}" node "${nodeId}" uses a reserved JavaScript prototype property name`,
			};
		}
		if (!Object.hasOwn(rec.nodes, nodeId)) {
			return { ok: false, reason: `workflow "${wfKey}" node "${nodeId}" is not an own property` };
		}
		const sanitizedNode = sanitizeStoredNode(rawNode, nodeId, wfKey, now);
		if (!sanitizedNode.ok) return sanitizedNode;
		nodes[nodeId] = sanitizedNode.node;
	}
	const nodeOrder = Array.isArray(rec.nodeOrder)
		? rec.nodeOrder.filter((nid): nid is string => typeof nid === "string" && Boolean(Object.hasOwn(nodes, nid)))
		: [];
	for (const nid of Object.keys(nodes)) if (!nodeOrder.includes(nid)) nodeOrder.push(nid);

	const edges: GraphEdge[] = [];
	for (const rawEdge of rec.edges) {
		const sanitizedEdge = sanitizeStoredEdge(rawEdge, wfKey);
		if (!sanitizedEdge.ok) return sanitizedEdge;
		if (!Object.hasOwn(nodes, sanitizedEdge.edge.to)) {
			return { ok: false, reason: `workflow "${wfKey}" edge "${sanitizedEdge.edge.id}" targets unknown node "${sanitizedEdge.edge.to}"` };
		}
		edges.push(sanitizedEdge.edge);
	}
	const edgeStates: Record<string, GraphEdgeState> = Object.create(null) as Record<string, GraphEdgeState>;
	const rawStates = rec.edgeStates && typeof rec.edgeStates === "object" && !Array.isArray(rec.edgeStates)
		? (rec.edgeStates as Record<string, unknown>)
		: {};
	for (const key of Object.keys(rawStates)) {
		if (storedPrototypeUnsafe(key)) {
			return {
				ok: false,
				reason: `workflow "${wfKey}" edgeStates key "${key}" uses a reserved JavaScript prototype property name`,
			};
		}
	}
	for (const e of edges) {
		const st = Object.hasOwn(rawStates, e.id) ? (rawStates[e.id] as Partial<GraphEdgeState> | undefined) : undefined;
		const extraMax =
			typeof st?.extraMax === "number" && Number.isFinite(st.extraMax) && st.extraMax > 0
				? Math.floor(st.extraMax)
				: 0;
		edgeStates[e.id] = {
			token: st?.token === "fired" || st?.token === "skipped" ? st.token : "none",
			runs: storedFiniteOr(st?.runs, 0),
			...(extraMax > 0 ? { extraMax } : {}),
		};
	}
	let loopGroupStates: Record<string, GraphLoopGroupState> | undefined;
	if (storedIsPlainObject(rec.loopGroupStates)) {
		for (const key of Object.keys(rec.loopGroupStates)) {
			if (storedPrototypeUnsafe(key)) {
				return {
					ok: false,
					reason: `workflow "${wfKey}" loopGroupStates key "${key}" uses a reserved JavaScript prototype property name`,
				};
			}
		}
		const cleanGroups = Object.create(null) as Record<string, GraphLoopGroupState>;
		let hasGroups = false;
		const activeGroups = new Set(edges.map((e) => e.loopGroup).filter((g): g is string => Boolean(g)));
		for (const gid of activeGroups) {
			const rawGst = Object.hasOwn(rec.loopGroupStates, gid) ? rec.loopGroupStates[gid] : undefined;
			if (!storedIsPlainObject(rawGst)) continue;
			const gst = rawGst as Partial<GraphLoopGroupState>;
			const extraMax =
				typeof gst.extraMax === "number" && Number.isFinite(gst.extraMax) && gst.extraMax > 0
					? Math.floor(gst.extraMax)
					: 0;
			const runs = Math.max(0, Math.floor(storedFiniteOr(gst.runs, 0)));
			if (runs > 0 || extraMax > 0) {
				cleanGroups[gid] = {
					runs,
					...(extraMax > 0 ? { extraMax } : {}),
				};
				hasGroups = true;
			}
		}
		if (hasGroups) loopGroupStates = cleanGroups;
	}

	const round = Math.max(1, Math.floor(storedFiniteOr(rec.round, 1)));
	const reworkCount = Math.max(0, Math.floor(storedFiniteOr(rec.reworkCount, round - 1)));
	const entryNodes = Array.isArray(rec.entryNodes)
		? rec.entryNodes.filter((nid): nid is string => typeof nid === "string" && Object.hasOwn(nodes, nid))
		: [];
	const outputNodes = Array.isArray(rec.outputNodes)
		? rec.outputNodes.filter((nid): nid is string => typeof nid === "string" && Object.hasOwn(nodes, nid))
		: [];
	const contributors = Array.isArray(rec.contributors)
		? [...new Set(rec.contributors.filter((c): c is string => typeof c === "string" && c.trim().length > 0))]
		: [];
	let board: string | undefined;
	if (rec.board !== undefined) {
		if (typeof rec.board !== "string") {
			return { ok: false, reason: `workflow "${wfKey}" has invalid board` };
		}
		if (rec.board.trim().length > 0) board = rec.board;
	}
	let notes: Record<string, string[]> | undefined;
	if (rec.notes !== undefined) {
		if (!storedIsPlainObject(rec.notes)) {
			return { ok: false, reason: `workflow "${wfKey}" has invalid notes` };
		}
		const cleanNotes = Object.create(null) as Record<string, string[]>;
		let hasNotes = false;
		for (const [memberName, rawEntries] of Object.entries(rec.notes)) {
			// Notes are keyed by member name, and legal member ids may be `constructor` / `prototype` (the
			// name regex allows them and the roster tables are null-prototype): cleanNotes is null-prototype too,
			// so keeping these keys is safe and dropping them would silently lose a real member's note.
			if (!Object.hasOwn(rec.notes, memberName)) continue;
			if (!Array.isArray(rawEntries)) continue;
			const cleanEntries = rawEntries.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
			if (cleanEntries.length > 0) {
				cleanNotes[memberName] = cleanEntries;
				hasNotes = true;
			}
		}
		if (hasNotes) notes = cleanNotes;
	}
	let poolRoutes: Record<string, string> | undefined;
	if (rec.poolRoutes !== undefined) {
		if (!storedIsPlainObject(rec.poolRoutes)) {
			return { ok: false, reason: `workflow "${wfKey}" has invalid poolRoutes` };
		}
		const cleanRoutes = Object.create(null) as Record<string, string>;
		let hasRoutes = false;
		for (const [routeKey, memberName] of Object.entries(rec.poolRoutes)) {
			// Route keys are pool names (or `<pool>:<nodeId>`), and legal pool names may be `constructor` /
			// `prototype`: cleanRoutes is null-prototype, so these keys stay safe and rework affinity survives.
			if (!Object.hasOwn(rec.poolRoutes, routeKey)) continue;
			if (typeof memberName === "string" && memberName.trim().length > 0) {
				cleanRoutes[routeKey] = memberName.trim();
				hasRoutes = true;
			}
		}
		if (hasRoutes) poolRoutes = cleanRoutes;
	}
	const roundsHistory: GraphRoundArchive[] = [];
	if (Array.isArray(rec.roundsHistory)) {
		for (const rawArchive of rec.roundsHistory) {
			if (isValidRoundArchive(rawArchive)) roundsHistory.push(rawArchive as GraphRoundArchive);
		}
	}
	const createdAt = storedFiniteOr(rec.createdAt, now);
	let baseSync: GraphWorkflowBaseSync | undefined;
	if (storedIsPlainObject(rec.baseSync)) {
		const rawSync = rec.baseSync as Partial<GraphWorkflowBaseSync>;
		const branch = typeof rawSync.branch === "string" ? rawSync.branch.trim() : "";
		const commit = typeof rawSync.commit === "string" ? rawSync.commit.trim() : "";
		if (branch && commit) {
			const conflicting = Array.isArray(rawSync.conflicting)
				? rawSync.conflicting.filter((f): f is string => typeof f === "string" && f.trim().length > 0)
				: undefined;
			baseSync = {
				branch,
				commit,
				at: storedFiniteOr(rawSync.at, now),
				afterRound: Math.max(0, Math.floor(storedFiniteOr(rawSync.afterRound, round))),
				...(rawSync.conflictPending === true ? { conflictPending: true } : {}),
				...(conflicting?.length ? { conflicting } : {}),
			};
		}
	}

	let contentRevisions: GraphContentRevision[] | undefined;
	if (Array.isArray(rec.contentRevisions)) {
		const cleanRevs: GraphContentRevision[] = [];
		for (const item of rec.contentRevisions) {
			if (!storedIsPlainObject(item)) continue;
			const rev = typeof item.rev === "number" && Number.isFinite(item.rev) && item.rev > 0 ? Math.floor(item.rev) : 0;
			const digest = typeof item.digest === "string" ? item.digest.trim() : "";
			const at = storedFiniteOr(item.at, now);
			if (rev > 0 && digest) cleanRevs.push({ rev, digest, at });
		}
		if (cleanRevs.length > 0) {
			contentRevisions = cleanRevs.length > MAX_CONTENT_REVISIONS ? cleanRevs.slice(-MAX_CONTENT_REVISIONS) : cleanRevs;
		}
	}
	const contentSeq =
		typeof rec.contentSeq === "number" && Number.isFinite(rec.contentSeq) && rec.contentSeq > 0
			? Math.floor(rec.contentSeq)
			: contentRevisions?.reduce((m, r) => Math.max(m, r.rev), 0) || undefined;

	let topologyHistory: GraphTopologyRevision[] | undefined;
	if (Array.isArray(rec.topologyHistory)) {
		const cleanHist: GraphTopologyRevision[] = [];
		const cleanStrList = (raw: unknown): string[] | undefined => {
			if (!Array.isArray(raw)) return undefined;
			const items = raw.filter((s): s is string => typeof s === "string" && s.trim().length > 0).map((s) => s.trim());
			return items.length > 0 ? items : undefined;
		};
		for (const item of rec.topologyHistory) {
			if (!storedIsPlainObject(item)) continue;
			const ver = typeof item.version === "number" && Number.isFinite(item.version) && item.version >= 2 ? Math.floor(item.version) : 0;
			const actor = typeof item.actor === "string" ? item.actor.trim() : "";
			if (ver < 2 || !actor) continue;
			const addedNodes = cleanStrList(item.addedNodes);
			const updatedNodes = cleanStrList(item.updatedNodes);
			const removedNodes = cleanStrList(item.removedNodes);
			const addedEdges = cleanStrList(item.addedEdges);
			const removedEdges = cleanStrList(item.removedEdges);
			cleanHist.push({
				version: ver,
				at: storedFiniteOr(item.at, now),
				actor,
				...(addedNodes ? { addedNodes } : {}),
				...(updatedNodes ? { updatedNodes } : {}),
				...(removedNodes ? { removedNodes } : {}),
				...(addedEdges ? { addedEdges } : {}),
				...(removedEdges ? { removedEdges } : {}),
			});
		}
		if (cleanHist.length > 0) {
			topologyHistory = cleanHist.length > MAX_TOPOLOGY_HISTORY ? cleanHist.slice(-MAX_TOPOLOGY_HISTORY) : cleanHist;
		}
	}
	const topologyVersion =
		typeof rec.topologyVersion === "number" && Number.isFinite(rec.topologyVersion) && rec.topologyVersion >= 2
			? Math.floor(rec.topologyVersion)
			: topologyHistory?.reduce((m, r) => Math.max(m, r.version), 0) || undefined;

	const edgeIdSet = new Set(edges.map((e) => e.id));
	let pendingLoopReentries: Record<string, GraphPendingLoopReentry> | undefined;
	if (storedIsPlainObject(rec.pendingLoopReentries)) {
		const cleanPending = Object.create(null) as Record<string, GraphPendingLoopReentry>;
		let hasPending = false;
		for (const [targetId, rawEntry] of Object.entries(rec.pendingLoopReentries)) {
			if (storedPrototypeUnsafe(targetId) || !Object.hasOwn(rec.pendingLoopReentries, targetId)) continue;
			if (!Object.hasOwn(nodes, targetId) || !storedIsPlainObject(rawEntry)) continue;
			const rawList = Array.isArray(rawEntry.entries) ? rawEntry.entries : [];
			const cleanEntries: GraphPendingLoopEntry[] = [];
			for (const item of rawList) {
				if (!storedIsPlainObject(item)) continue;
				const edgeId = typeof item.edgeId === "string" ? item.edgeId : "";
				const fromNodeId = typeof item.fromNodeId === "string" ? item.fromNodeId : "";
				const feedback = typeof item.feedback === "string" ? item.feedback : "";
				if (!edgeId || !edgeIdSet.has(edgeId) || !fromNodeId || !Object.hasOwn(nodes, fromNodeId)) continue;
				cleanEntries.push({
					edgeId,
					fromNodeId,
					feedback,
					...(typeof item.triggerSender === "string" && item.triggerSender.trim() ? { triggerSender: item.triggerSender } : {}),
					...(item.exhausted === true ? { exhausted: true } : {}),
					...(typeof item.exhaustedReason === "string" && item.exhaustedReason.trim()
						? { exhaustedReason: item.exhaustedReason }
						: {}),
					at: storedFiniteOr(item.at, now),
				});
			}
			if (cleanEntries.length > 0) {
				cleanPending[targetId] = {
					targetNodeId: targetId,
					entries: cleanEntries,
					sinceAt: storedFiniteOr(rawEntry.sinceAt, cleanEntries[0]!.at),
				};
				hasPending = true;
			}
		}
		if (hasPending) pendingLoopReentries = cleanPending;
	}
	let drainingTasks: GraphDrainingTask[] | undefined;
	if (Array.isArray(rec.drainingTasks)) {
		const cleanDraining: GraphDrainingTask[] = [];
		for (const item of rec.drainingTasks) {
			if (!storedIsPlainObject(item)) continue;
			const dt = item as Partial<GraphDrainingTask>;
			if (
				typeof dt.taskId !== "string" ||
				!dt.taskId.trim() ||
				typeof dt.nodeId !== "string" ||
				!Object.hasOwn(nodes, dt.nodeId) ||
				typeof dt.reworkTargetNodeId !== "string" ||
				!Object.hasOwn(nodes, dt.reworkTargetNodeId)
			) {
				continue;
			}
			cleanDraining.push({
				taskId: dt.taskId.trim(),
				nodeId: dt.nodeId,
				reworkTargetNodeId: dt.reworkTargetNodeId,
				reworkActivation: Math.max(1, Math.floor(storedFiniteOr(dt.reworkActivation, 1))),
				...(typeof dt.member === "string" && dt.member.trim() ? { member: dt.member.trim() } : {}),
				...(typeof dt.sourceRev === "number" && Number.isFinite(dt.sourceRev) && dt.sourceRev > 0
					? { sourceRev: Math.floor(dt.sourceRev) }
					: {}),
				...(typeof dt.sourceDigest === "string" && dt.sourceDigest.trim() ? { sourceDigest: dt.sourceDigest.trim() } : {}),
				...(typeof dt.sourceCommit === "string" && dt.sourceCommit.trim() ? { sourceCommit: dt.sourceCommit.trim() } : {}),
				...(typeof dt.snapshotWorktreeId === "string" && dt.snapshotWorktreeId.trim()
					? { snapshotWorktreeId: dt.snapshotWorktreeId.trim() }
					: {}),
				startedAt: storedFiniteOr(dt.startedAt, now),
			});
		}
		if (cleanDraining.length > 0) drainingTasks = cleanDraining;
	}

	const wfWorkspace = sanitizeStoredWorkspaceRef(rec.workspace);
	return {
		ok: true,
		workflow: {
			version: 3,
			id: rec.id,
			...(typeof rec.name === "string" && rec.name.trim() ? { name: rec.name } : {}),
			owner: rec.owner,
			ownerDepartment: typeof rec.ownerDepartment === "string" ? rec.ownerDepartment : "",
			...(typeof rec.parentWfId === "string" && rec.parentWfId.trim() ? { parentWfId: rec.parentWfId } : {}),
			round,
			reworkCount,
			...(topologyVersion ? { topologyVersion } : {}),
			...(topologyHistory ? { topologyHistory } : {}),
			...(typeof rec.worktreeId === "string" && rec.worktreeId.trim() ? { worktreeId: rec.worktreeId.trim() } : {}),
			...(typeof rec.parentWorktreeId === "string" && rec.parentWorktreeId.trim()
				? { parentWorktreeId: rec.parentWorktreeId.trim() }
				: {}),
			...(wfWorkspace ? { workspace: wfWorkspace } : {}),
			...(typeof rec.includeDeptChanges === "boolean" ? { includeDeptChanges: rec.includeDeptChanges } : {}),
			...(contentSeq ? { contentSeq } : {}),
			...(contentRevisions ? { contentRevisions } : {}),
			...(baseSync ? { baseSync } : {}),
			...(board ? { board } : {}),
			...(notes ? { notes } : {}),
			...(poolRoutes ? { poolRoutes } : {}),
			contributors,
			entryNodes,
			outputNodes,
			...(rec.isSingleShortcut === true ? { isSingleShortcut: true } : {}),
			status: typeof rec.status === "string" && STORED_VALID_STATUSES.has(rec.status) ? rec.status : "running",
			nodes,
			nodeOrder,
			edges,
			edgeStates,
			...(loopGroupStates ? { loopGroupStates } : {}),
			...(typeof rec.retiredLoopRuns === "number" && Number.isFinite(rec.retiredLoopRuns) && rec.retiredLoopRuns > 0
				? { retiredLoopRuns: Math.floor(rec.retiredLoopRuns) }
				: {}),
			...(pendingLoopReentries ? { pendingLoopReentries } : {}),
			...(drainingTasks ? { drainingTasks } : {}),
			edgeSeq: storedFiniteOr(rec.edgeSeq, edges.length),
			activitySeq: storedFiniteOr(rec.activitySeq, 0),
			...(typeof rec.notifiedSeq === "number" && Number.isFinite(rec.notifiedSeq) ? { notifiedSeq: rec.notifiedSeq } : {}),
			...(roundsHistory.length > 0 ? { roundsHistory } : {}),
			createdAt,
			roundStartedAt: storedFiniteOr(rec.roundStartedAt, createdAt),
			...(typeof rec.enteredSettlementAt === "number" && Number.isFinite(rec.enteredSettlementAt)
				? { enteredSettlementAt: rec.enteredSettlementAt }
				: {}),
			updatedAt: storedFiniteOr(rec.updatedAt, now),
		},
	};
}
