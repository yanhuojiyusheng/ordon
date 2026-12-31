/**
 * Stored workflow ledger & history record sanitizers shared by `graph-store.ts` and Rack `member-tasks-disk.ts`.
 *
 * Strictly strip-types safe (relative value imports keep the `.ts` suffix; zero heavy dependencies).
 */

import type { ContextMode } from "../rack/rack-protocol.ts";
import type { AcceptanceCheckResult, AcceptanceIntegrationMode } from "./acceptance.ts";
import type { WriteScopeEntry } from "./brief.ts";
import { sanitizeDeliverableDecisionBrief } from "./deliverable.ts";
import {
	GRAPH_EDGE_OUTCOMES,
	GRAPH_JOIN_ON_FAIL_MODES,
	GRAPH_NODE_ATTEMPT_STATUSES,
	GRAPH_NODE_KINDS,
	GRAPH_NODE_STATES,
	GRAPH_PIPE_MODES,
	GRAPH_WORKFLOW_STATUSES,
	LOOP_GROUP_ID_RE,
	MAX_CONTENT_REVISIONS,
	MAX_GRAPH_NODES,
	MAX_NODE_ATTEMPTS,
	MAX_TOPOLOGY_HISTORY,
	type GraphContentRevision,
	type GraphDrainingTask,
	type GraphEdge,
	type GraphEdgeOutcome,
	type GraphEdgeState,
	type GraphJoinOnFailMode,
	type GraphLoopGroupState,
	type GraphNodeAttempt,
	type GraphNodeAttemptStatus,
	type GraphNodeHandoffState,
	type GraphNodeKind,
	type GraphNodeRecord,
	type GraphNodeState,
	type GraphPendingLoopEntry,
	type GraphPendingLoopReentry,
	type GraphPipeMode,
	type GraphRoundArchive,
	type GraphTopologyRevision,
	type GraphWorkflowBaseSync,
	type GraphWorkflowRecord,
	type GraphWorkspaceRef,
} from "./graph-types.ts";

const ON_FAIL_SET = new Set<string>(GRAPH_JOIN_ON_FAIL_MODES);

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
	if (raw.outputData !== undefined && !storedIsPlainObject(raw.outputData)) return false;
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
	if (raw.loopRuns !== undefined && (typeof raw.loopRuns !== "number" || !Number.isFinite(raw.loopRuns) || raw.loopRuns < 0)) {
		return false;
	}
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
		n.join === "settle" ||
		(typeof n.join === "number" && Number.isInteger(n.join) && n.join >= 1 && n.join <= MAX_GRAPH_NODES)
	) {
		node.join = n.join;
	}
	if (typeof n.onFail === "string" && ON_FAIL_SET.has(n.onFail)) {
		node.onFail = n.onFail as GraphJoinOnFailMode;
	}
	if (typeof n.snapshotId === "string" && n.snapshotId.trim()) {
		node.snapshotId = n.snapshotId.trim();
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
	if (storedIsPlainObject(n.outputSchema)) node.outputSchema = n.outputSchema;
	if (storedIsPlainObject(n.outputData)) node.outputData = n.outputData;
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
	if (storedIsPlainObject(n.pausedDispatch)) {
		const pd = n.pausedDispatch as { feedback?: unknown };
		node.pausedDispatch =
			typeof pd.feedback === "string" && pd.feedback ? { feedback: pd.feedback } : {};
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

