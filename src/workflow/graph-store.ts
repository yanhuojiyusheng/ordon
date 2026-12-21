/**
 * Durable local ledger (`workflows.json`, version 3) and append-only archive
 * (`logs/workflow-history.jsonl`) for the unified workflow engine.
 *
 * Strictly obeys the synchronous `withStateLock` red line (never holds locks across `await`)
 * and M13 secret redaction on all persisted strings. Legacy version-1 and version-2 ledgers
 * predate the unified `wf-*` pipeline model and are dropped cleanly on load.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { withStateLock, type NotPromise } from "../project/lock.js";
import type { StewardPaths } from "../project/paths.js";
import { writeJsonAtomic } from "../team/team.js";
import {
	GRAPH_EDGE_OUTCOMES,
	GRAPH_NODE_KINDS,
	GRAPH_NODE_STATES,
	GRAPH_WORKFLOW_STATUSES,
	type GraphEdge,
	type GraphArchivedNode,
	type GraphArchivedTopology,
	type GraphEdgeOutcome,
	type GraphEdgeState,
	type GraphNodeRecord,
	type GraphRoundArchive,
	type GraphWorkflowHistoryRecord,
	type GraphWorkflowLedger,
	type GraphWorkflowRecord,
} from "./graph-model.js";
import { redactCommandSecrets } from "./report.js";

const VALID_KINDS = new Set<string>(GRAPH_NODE_KINDS);
const VALID_STATES = new Set<string>(GRAPH_NODE_STATES);
const VALID_STATUSES = new Set<string>(GRAPH_WORKFLOW_STATUSES);
const VALID_OUTCOMES = new Set<string>(GRAPH_EDGE_OUTCOMES);
const PROTOTYPE_UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const isPrototypeUnsafeKey = (key: string): boolean => PROTOTYPE_UNSAFE_KEYS.has(key);
const ownEntry = <T>(record: Record<string, T>, key: string): T | undefined =>
	Object.hasOwn(record, key) ? record[key] : undefined;
const emptyRecord = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;

const emptyLedger = (): GraphWorkflowLedger => ({ version: 3, workflows: emptyRecord<GraphWorkflowRecord>() });

/** Read a workflow by caller-supplied id without ever resolving `Object.prototype` properties. */
export function ownWorkflow(
	ledger: Pick<GraphWorkflowLedger, "workflows">,
	wfId: string,
): GraphWorkflowRecord | undefined {
	return Object.hasOwn(ledger.workflows, wfId) ? ledger.workflows[wfId] : undefined;
}

/**
 * Thrown when `workflows.json` **exists but cannot be read** (0 bytes, broken JSON, invalid structure).
 *
 * Strictly distinguished from "file absent => empty ledger": silently treating corruption as an empty ledger
 * would let the next dirty `mutateWorkflowLedger` overwrite every active workflow permanently.
 */
export class WorkflowLedgerCorruptError extends Error {
	readonly path: string;

	constructor(path: string, reason: string) {
		super(`Workflow ledger is corrupt and cannot be read (${reason}): ${path}`);
		this.name = "WorkflowLedgerCorruptError";
		this.path = path;
	}
}

function redactNode(node: GraphNodeRecord): GraphNodeRecord {
	return {
		...node,
		...(node.goal ? { goal: redactCommandSecrets(node.goal) } : {}),
		...(node.title ? { title: redactCommandSecrets(node.title) } : {}),
		...(node.context ? { context: redactCommandSecrets(node.context) } : {}),
		...(node.run ? { run: node.run.map((c) => redactCommandSecrets(c)) } : {}),
		...(node.outputSummary ? { outputSummary: redactCommandSecrets(node.outputSummary) } : {}),
		...(node.blockReason ? { blockReason: redactCommandSecrets(node.blockReason) } : {}),
		...(node.gateResults
			? {
					gateResults: node.gateResults.map((r) => ({
						...r,
						command: redactCommandSecrets(r.command),
						...(r.errorSnippet ? { errorSnippet: redactCommandSecrets(r.errorSnippet) } : {}),
					})),
				}
			: {}),
	};
}

function redactRoundArchive(archive: GraphRoundArchive): GraphRoundArchive {
	return {
		...archive,
		nodeSummary: archive.nodeSummary.map((n) => ({
			...n,
			...(n.outputSummary ? { outputSummary: redactCommandSecrets(n.outputSummary) } : {}),
		})),
	};
}

function redactTopology(topology: GraphArchivedTopology): GraphArchivedTopology {
	const nodes = emptyRecord<GraphArchivedNode>();
	for (const [id, node] of Object.entries(topology.nodes)) {
		if (isPrototypeUnsafeKey(id)) continue;
		nodes[id] = {
			...node,
			...(node.title ? { title: redactCommandSecrets(node.title) } : {}),
			...(node.run ? { run: node.run.map((c) => redactCommandSecrets(c)) } : {}),
		};
	}
	return {
		...topology,
		nodes,
		edges: topology.edges.map((e) => (e.ref ? { ...e, ref: redactCommandSecrets(e.ref) } : e)),
	};
}

function redactWorkflow(wf: GraphWorkflowRecord): GraphWorkflowRecord {
	const nodes = emptyRecord<GraphNodeRecord>();
	for (const [id, node] of Object.entries(wf.nodes)) {
		if (isPrototypeUnsafeKey(id)) continue;
		nodes[id] = redactNode(node);
	}
	const edges = wf.edges.map((edge) => (edge.ref ? { ...edge, ref: redactCommandSecrets(edge.ref) } : edge));
	const edgeStates = emptyRecord<GraphEdgeState>();
	for (const [id, st] of Object.entries(wf.edgeStates ?? {})) {
		if (isPrototypeUnsafeKey(id)) continue;
		edgeStates[id] = { token: st.token, runs: st.runs };
	}
	let redactedNotes: Record<string, string[]> | undefined;
	if (wf.notes && typeof wf.notes === "object" && !Array.isArray(wf.notes)) {
		const cleanNotes = emptyRecord<string[]>();
		let hasNotes = false;
		for (const [memberName, entries] of Object.entries(wf.notes)) {
			if (isPrototypeUnsafeKey(memberName) || !Array.isArray(entries)) continue;
			const cleanEntries = entries
				.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
				.map((item) => redactCommandSecrets(item));
			if (cleanEntries.length > 0) {
				cleanNotes[memberName] = cleanEntries;
				hasNotes = true;
			}
		}
		if (hasNotes) redactedNotes = cleanNotes;
	}
	const out: GraphWorkflowRecord = {
		...wf,
		...(wf.name ? { name: redactCommandSecrets(wf.name) } : {}),
		...(wf.roundsHistory?.length ? { roundsHistory: wf.roundsHistory.map(redactRoundArchive) } : {}),
		nodes,
		edges,
		edgeStates,
	};
	if (redactedNotes) out.notes = redactedNotes;
	else delete out.notes;
	return out;
}

const finiteOr = (value: unknown, fallback: number): number =>
	typeof value === "number" && Number.isFinite(value) ? value : fallback;

function sanitizeEdge(raw: unknown, wfKey: string, filePath: string): GraphEdge {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new WorkflowLedgerCorruptError(filePath, `workflow "${wfKey}" has an edge that is not an object`);
	}
	const e = raw as Partial<GraphEdge>;
	if (typeof e.id !== "string" || typeof e.from !== "string" || typeof e.to !== "string" || typeof e.when !== "string") {
		throw new WorkflowLedgerCorruptError(filePath, `workflow "${wfKey}" has an edge missing id/from/to/when`);
	}
	if (isPrototypeUnsafeKey(e.id)) {
		throw new WorkflowLedgerCorruptError(
			filePath,
			`workflow "${wfKey}" edge "${e.id}" uses a reserved JavaScript prototype property name`,
		);
	}
	if (!VALID_OUTCOMES.has(e.when)) {
		throw new WorkflowLedgerCorruptError(filePath, `workflow "${wfKey}" edge "${e.id}" has invalid when: ${e.when}`);
	}
	return {
		...(e as GraphEdge),
		when: e.when as GraphEdgeOutcome,
		back: e.back === true,
	};
}

function sanitizeWorkflow(raw: unknown, wfKey: string, filePath: string): GraphWorkflowRecord {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new WorkflowLedgerCorruptError(filePath, `workflow "${wfKey}" is not an object`);
	}
	const rec = raw as Partial<GraphWorkflowRecord> & { version?: unknown };
	if (rec.version !== 3) {
		throw new WorkflowLedgerCorruptError(filePath, `workflow "${wfKey}" has invalid version: ${String(rec.version)}`);
	}
	if (typeof rec.id !== "string" || !rec.id.trim()) {
		throw new WorkflowLedgerCorruptError(filePath, `workflow "${wfKey}" is missing id`);
	}
	if (rec.id !== wfKey) {
		throw new WorkflowLedgerCorruptError(filePath, `workflow "${wfKey}" has id "${rec.id}" that does not match its key`);
	}
	if (typeof rec.owner !== "string" || !rec.owner.trim()) {
		throw new WorkflowLedgerCorruptError(filePath, `workflow "${wfKey}" is missing owner`);
	}
	if (!rec.nodes || typeof rec.nodes !== "object" || Array.isArray(rec.nodes)) {
		throw new WorkflowLedgerCorruptError(filePath, `workflow "${wfKey}" has invalid nodes`);
	}
	if (!Array.isArray(rec.edges)) {
		throw new WorkflowLedgerCorruptError(filePath, `workflow "${wfKey}" has invalid edges`);
	}

	const now = Date.now();
	const nodes = emptyRecord<GraphNodeRecord>();
	for (const [nodeId, rawNode] of Object.entries(rec.nodes)) {
		if (isPrototypeUnsafeKey(nodeId)) {
			throw new WorkflowLedgerCorruptError(
				filePath,
				`workflow "${wfKey}" node "${nodeId}" uses a reserved JavaScript prototype property name`,
			);
		}
		if (!Object.hasOwn(rec.nodes, nodeId)) {
			throw new WorkflowLedgerCorruptError(filePath, `workflow "${wfKey}" node "${nodeId}" is not an own property`);
		}
		if (!rawNode || typeof rawNode !== "object" || Array.isArray(rawNode)) {
			throw new WorkflowLedgerCorruptError(filePath, `workflow "${wfKey}" node "${nodeId}" is not an object`);
		}
		const n = rawNode as Partial<GraphNodeRecord>;
		if (typeof n.id !== "string" || n.id !== nodeId) {
			throw new WorkflowLedgerCorruptError(filePath, `workflow "${wfKey}" node "${nodeId}" has a missing or mismatched id`);
		}
		if (typeof n.kind !== "string" || !VALID_KINDS.has(n.kind)) {
			throw new WorkflowLedgerCorruptError(filePath, `workflow "${wfKey}" node "${nodeId}" has invalid kind: ${String(n.kind)}`);
		}
		nodes[nodeId] = {
			...(n as GraphNodeRecord),
			state: typeof n.state === "string" && VALID_STATES.has(n.state) ? n.state : "waiting",
			pipe: n.pipe === "full" || n.pipe === "none" ? n.pipe : "summary",
			activations: finiteOr(n.activations, 0),
			updatedAt: finiteOr(n.updatedAt, now),
		};
	}
	const nodeOrder = Array.isArray(rec.nodeOrder)
		? rec.nodeOrder.filter((nid): nid is string => typeof nid === "string" && Boolean(ownEntry(nodes, nid)))
		: [];
	for (const nid of Object.keys(nodes)) if (!nodeOrder.includes(nid)) nodeOrder.push(nid);

	const edges = rec.edges.map((rawEdge) => sanitizeEdge(rawEdge, wfKey, filePath));
	for (const e of edges) {
		if (!ownEntry(nodes, e.to)) {
			throw new WorkflowLedgerCorruptError(filePath, `workflow "${wfKey}" edge "${e.id}" targets unknown node "${e.to}"`);
		}
	}
	const edgeStates = emptyRecord<GraphEdgeState>();
	const rawStates =
		rec.edgeStates && typeof rec.edgeStates === "object" && !Array.isArray(rec.edgeStates)
			? (rec.edgeStates as Record<string, unknown>)
			: {};
	for (const key of Object.keys(rawStates)) {
		if (isPrototypeUnsafeKey(key)) {
			throw new WorkflowLedgerCorruptError(
				filePath,
				`workflow "${wfKey}" edgeStates key "${key}" uses a reserved JavaScript prototype property name`,
			);
		}
	}
	for (const e of edges) {
		const st = ownEntry(rawStates as Record<string, Partial<GraphEdgeState>>, e.id);
		edgeStates[e.id] = {
			token: st?.token === "fired" || st?.token === "skipped" ? st.token : "none",
			runs: finiteOr(st?.runs, 0),
		};
	}

	const round = Math.max(1, Math.floor(finiteOr(rec.round, 1)));
	const reworkCount = Math.max(0, Math.floor(finiteOr(rec.reworkCount, round - 1)));
	const entryNodes = Array.isArray(rec.entryNodes)
		? rec.entryNodes.filter((nid): nid is string => typeof nid === "string" && Boolean(ownEntry(nodes, nid)))
		: [];
	const outputNodes = Array.isArray(rec.outputNodes)
		? rec.outputNodes.filter((nid): nid is string => typeof nid === "string" && Boolean(ownEntry(nodes, nid)))
		: [];
	const contributors = Array.isArray(rec.contributors)
		? [...new Set(rec.contributors.filter((c): c is string => typeof c === "string" && c.trim().length > 0))]
		: [];
	let notes: Record<string, string[]> | undefined;
	if (rec.notes !== undefined) {
		if (!rec.notes || typeof rec.notes !== "object" || Array.isArray(rec.notes)) {
			throw new WorkflowLedgerCorruptError(filePath, `workflow "${wfKey}" has invalid notes`);
		}
		const cleanNotes = emptyRecord<string[]>();
		let hasNotes = false;
		for (const [memberName, rawEntries] of Object.entries(rec.notes as Record<string, unknown>)) {
			if (!Object.hasOwn(rec.notes, memberName) || isPrototypeUnsafeKey(memberName)) {
				throw new WorkflowLedgerCorruptError(
					filePath,
					`workflow "${wfKey}" notes key "${memberName}" uses a reserved JavaScript prototype property name`,
				);
			}
			if (!Array.isArray(rawEntries)) continue;
			const cleanEntries = rawEntries.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
			if (cleanEntries.length > 0) {
				cleanNotes[memberName] = cleanEntries;
				hasNotes = true;
			}
		}
		if (hasNotes) notes = cleanNotes;
	}
	const createdAt = finiteOr(rec.createdAt, now);

	return {
		version: 3,
		id: rec.id,
		...(typeof rec.name === "string" && rec.name.trim() ? { name: rec.name } : {}),
		owner: rec.owner,
		ownerDepartment: typeof rec.ownerDepartment === "string" ? rec.ownerDepartment : "",
		...(typeof rec.parentWfId === "string" && rec.parentWfId.trim() ? { parentWfId: rec.parentWfId } : {}),
		round,
		reworkCount,
		...(typeof rec.worktreeId === "string" && rec.worktreeId.trim() ? { worktreeId: rec.worktreeId.trim() } : {}),
		...(notes ? { notes } : {}),
		contributors,
		entryNodes,
		outputNodes,
		...(rec.isSingleShortcut === true ? { isSingleShortcut: true } : {}),
		status: typeof rec.status === "string" && VALID_STATUSES.has(rec.status) ? rec.status : "running",
		nodes,
		nodeOrder,
		edges,
		edgeStates,
		edgeSeq: finiteOr(rec.edgeSeq, edges.length),
		activitySeq: finiteOr(rec.activitySeq, 0),
		...(typeof rec.notifiedSeq === "number" && Number.isFinite(rec.notifiedSeq) ? { notifiedSeq: rec.notifiedSeq } : {}),
		...(Array.isArray(rec.roundsHistory) && rec.roundsHistory.length > 0
			? { roundsHistory: rec.roundsHistory as GraphRoundArchive[] }
			: {}),
		createdAt,
		roundStartedAt: finiteOr(rec.roundStartedAt, createdAt),
		updatedAt: finiteOr(rec.updatedAt, now),
	};
}

function sanitizeLoadedLedger(raw: unknown, filePath: string): GraphWorkflowLedger {
	const ledger = emptyLedger();
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new WorkflowLedgerCorruptError(filePath, "invalid top-level structure (must be an object)");
	}
	const obj = raw as { version?: unknown; workflows?: unknown };
	if (obj.version !== 1 && obj.version !== 2 && obj.version !== 3) {
		throw new WorkflowLedgerCorruptError(
			filePath,
			`invalid top-level structure (version must be 3, read ${String(obj.version)})`,
		);
	}
	if (!obj.workflows || typeof obj.workflows !== "object" || Array.isArray(obj.workflows)) {
		throw new WorkflowLedgerCorruptError(filePath, "invalid top-level structure (workflows must be an object)");
	}
	// Legacy v1/v2 ledgers predate the unified v3 pipeline model and cannot be resumed safely; drop on load.
	if (obj.version === 1 || obj.version === 2) return ledger;
	for (const [id, item] of Object.entries(obj.workflows as Record<string, unknown>)) {
		if (!Object.hasOwn(obj.workflows, id) || isPrototypeUnsafeKey(id)) {
			throw new WorkflowLedgerCorruptError(
				filePath,
				`workflows key "${id}" uses a reserved JavaScript prototype property name`,
			);
		}
		if (
			item &&
			typeof item === "object" &&
			!Array.isArray(item) &&
			((item as { version?: unknown }).version === 1 || (item as { version?: unknown }).version === 2)
		) {
			continue;
		}
		ledger.workflows[id] = sanitizeWorkflow(item, id, filePath);
	}
	return ledger;
}

const readFaults = new Map<string, WorkflowLedgerCorruptError>();
const reportedFaultKeys = new Map<string, string>();

function ledgerStatKey(filePath: string): string {
	try {
		const st = statSync(filePath);
		return `${st.size}|${st.mtimeMs}`;
	} catch {
		return "unstatable";
	}
}

function reportReadFault(filePath: string, error: WorkflowLedgerCorruptError, onFault?: (message: string) => void): void {
	readFaults.set(filePath, error);
	const key = ledgerStatKey(filePath);
	if (reportedFaultKeys.get(filePath) === key) return;
	reportedFaultKeys.set(filePath, key);
	const message = `Workflow ledger is corrupt; treating it as empty for reads; the file on disk was left untouched: ${error.message}`;
	if (onFault) {
		try {
			onFault(message);
		} catch {
			// A failing warning callback must not break the degraded read.
		}
		return;
	}
	console.warn(`[pi-steward] ${message}`);
}

function readLedgerUnlocked(filePath: string): GraphWorkflowLedger {
	let text: string;
	try {
		text = readFileSync(filePath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyLedger();
		throw new WorkflowLedgerCorruptError(filePath, `file read failed: ${(error as Error).message}`);
	}
	if (text.trim().length === 0) {
		throw new WorkflowLedgerCorruptError(filePath, "file exists but is 0 bytes; nothing to parse");
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw new WorkflowLedgerCorruptError(filePath, `JSON parse failed: ${(error as Error).message}`);
	}
	return sanitizeLoadedLedger(parsed, filePath);
}

export interface ReadWorkflowLedgerOptions {
	/** When true, rethrow `WorkflowLedgerCorruptError` instead of degrading to an empty ledger. */
	strict?: boolean;
	/** Optional warning sink; defaults to one `console.warn` per distinct corrupt file state. */
	onFault?: (message: string) => void;
}

/**
 * Read the workflow ledger. Missing file => empty ledger; corrupt file degrades on non-strict reads
 * while preserving bytes on disk and exposing `workflowLedgerReadFault`.
 */
export function readWorkflowLedger(
	paths: Pick<StewardPaths, "workflows">,
	options: ReadWorkflowLedgerOptions = {},
): GraphWorkflowLedger {
	try {
		const ledger = readLedgerUnlocked(paths.workflows);
		readFaults.delete(paths.workflows);
		reportedFaultKeys.delete(paths.workflows);
		return ledger;
	} catch (error) {
		const corrupt =
			error instanceof WorkflowLedgerCorruptError
				? error
				: new WorkflowLedgerCorruptError(paths.workflows, error instanceof Error ? error.message : String(error));
		readFaults.set(paths.workflows, corrupt);
		if (options.strict) throw corrupt;
		reportReadFault(paths.workflows, corrupt, options.onFault);
		return emptyLedger();
	}
}

export function workflowLedgerReadFault(paths: Pick<StewardPaths, "workflows">): Error | undefined {
	return readFaults.get(paths.workflows);
}

const ACTIVE_WORKFLOW_OWNERSHIP_STATUSES = new Set(["running", "awaiting_settlement", "blocked"]);

/**
 * Fail-closed guard refusing direct `worktree(merge | drop)` operations on a worktree owned by an active/unsettled
 * workflow in `workflows.json` (matched by `wf.id` or `wf.worktreeId`), directing the caller to `finish_wf`.
 */
export function workflowWorktreeOwnershipBlockReason(
	paths: Pick<StewardPaths, "workflows"> | undefined,
	targetId: string,
): string | undefined {
	if (!paths?.workflows) return undefined;
	const cleanId = targetId.trim();
	if (!cleanId) return undefined;
	let ledger: GraphWorkflowLedger;
	try {
		ledger = readWorkflowLedger(paths, { strict: true });
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		return `Refused: workflow ledger could not be read to verify ownership of "${cleanId}" (${msg}); resolve the ledger fault or settle via finish_wf.`;
	}
	const direct = ownWorkflow(ledger, cleanId);
	const owner =
		direct && ACTIVE_WORKFLOW_OWNERSHIP_STATUSES.has(direct.status)
			? direct
			: Object.values(ledger.workflows).find(
					(wf) => wf.worktreeId === cleanId && ACTIVE_WORKFLOW_OWNERSHIP_STATUSES.has(wf.status),
				);
	if (!owner) return undefined;
	return `Refused: "${owner.id}" is owned by an active/unsettled workflow; call finish_wf({ wfId: "${owner.id}", merge: true }) to merge & settle, or finish_wf({ wfId: "${owner.id}", outcome: "cancelled" }) to discard.`;
}

/**
 * Synchronously read-modify-write `workflows.json` under the team state lock.
 * Never pass an `async` callback.
 */
export function mutateWorkflowLedger<T>(
	paths: Pick<StewardPaths, "locks" | "workflows">,
	fn: (ledger: GraphWorkflowLedger, markDirty: () => void) => T & NotPromise<T>,
): T {
	let result!: T;
	withStateLock(paths, () => {
		const ledger = readWorkflowLedger(paths, { strict: true });
		let dirty = false;
		result = fn(ledger, () => {
			dirty = true;
		});
		if (dirty) {
			const clean = emptyLedger();
			for (const [id, wf] of Object.entries(ledger.workflows)) {
				if (isPrototypeUnsafeKey(id)) continue;
				clean.workflows[id] = redactWorkflow(wf);
			}
			writeJsonAtomic(paths.workflows, clean);
		}
	});
	return result;
}

/** Append an archived completed/cancelled workflow record to `logs/workflow-history.jsonl` (M13 redacted). */
export function appendWorkflowHistory(
	paths: Pick<StewardPaths, "locks" | "workflowHistory">,
	record: GraphWorkflowHistoryRecord,
): void {
	const safe: GraphWorkflowHistoryRecord = {
		...record,
		...(record.name ? { name: redactCommandSecrets(record.name) } : {}),
		...(record.reason ? { reason: redactCommandSecrets(record.reason) } : {}),
		nodeSummary: record.nodeSummary.map((n) => ({
			...n,
			...(n.outputSummary ? { outputSummary: redactCommandSecrets(n.outputSummary) } : {}),
		})),
		...(record.roundsHistory?.length ? { roundsHistory: record.roundsHistory.map(redactRoundArchive) } : {}),
		...(record.topology ? { topology: redactTopology(record.topology) } : {}),
	};
	withStateLock(paths, () => {
		mkdirSync(dirname(paths.workflowHistory), { recursive: true });
		appendFileSync(paths.workflowHistory, `${JSON.stringify(safe)}\n`, "utf8");
	});
}

const VALID_HISTORY_STATUSES = new Set<string>(["completed", "cancelled"]);
const VALID_ROUND_STATUSES = new Set<string>(["awaiting_settlement", "blocked", "completed", "cancelled"]);
const VALID_EDGE_TOKENS = new Set<string>(["none", "fired", "skipped"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function isValidHistoryNodeSummary(raw: unknown): boolean {
	if (!isPlainObject(raw)) return false;
	if (typeof raw.id !== "string" || !raw.id.trim()) return false;
	if (typeof raw.kind !== "string" || !VALID_KINDS.has(raw.kind)) return false;
	if (typeof raw.state !== "string" || !VALID_STATES.has(raw.state)) return false;
	if (!isFiniteNumber(raw.activations)) return false;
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
	return true;
}

function isValidRoundArchive(raw: unknown): boolean {
	if (!isPlainObject(raw)) return false;
	if (!isFiniteNumber(raw.round) || !isFiniteNumber(raw.startedAt) || !isFiniteNumber(raw.endedAt)) return false;
	if (typeof raw.status !== "string" || !VALID_ROUND_STATUSES.has(raw.status)) return false;
	return Array.isArray(raw.nodeSummary) && raw.nodeSummary.every(isValidHistoryNodeSummary);
}

function isValidArchivedTopology(raw: unknown): boolean {
	if (!isPlainObject(raw)) return false;
	if (!Array.isArray(raw.entryNodes) || !raw.entryNodes.every((n) => typeof n === "string")) return false;
	if (!Array.isArray(raw.outputNodes) || !raw.outputNodes.every((n) => typeof n === "string")) return false;
	if (!isPlainObject(raw.nodes)) return false;
	for (const [nodeId, node] of Object.entries(raw.nodes)) {
		if (!Object.hasOwn(raw.nodes, nodeId) || isPrototypeUnsafeKey(nodeId)) return false;
		if (!isPlainObject(node)) return false;
		if (node.target !== undefined && typeof node.target !== "string") return false;
		if (node.title !== undefined && typeof node.title !== "string") return false;
		if (node.readOnly !== undefined && typeof node.readOnly !== "boolean") return false;
		if (node.run !== undefined && (!Array.isArray(node.run) || !node.run.every((c) => typeof c === "string"))) return false;
	}
	if (!Array.isArray(raw.edges)) return false;
	for (const edge of raw.edges) {
		if (!isPlainObject(edge)) return false;
		if (typeof edge.from !== "string" || typeof edge.to !== "string") return false;
		if (typeof edge.when !== "string" || !VALID_OUTCOMES.has(edge.when)) return false;
		if (typeof edge.back !== "boolean") return false;
		if (edge.max !== undefined && !isFiniteNumber(edge.max)) return false;
		if (edge.ref !== undefined && typeof edge.ref !== "string") return false;
		if (edge.token !== undefined && (typeof edge.token !== "string" || !VALID_EDGE_TOKENS.has(edge.token))) return false;
		if (edge.runs !== undefined && !isFiniteNumber(edge.runs)) return false;
	}
	return true;
}

function isWorkflowHistoryRecord(raw: unknown): raw is GraphWorkflowHistoryRecord {
	if (!isPlainObject(raw)) return false;
	if (raw.version !== 3) return false;
	if (typeof raw.id !== "string" || !raw.id.trim()) return false;
	if (typeof raw.owner !== "string" || !raw.owner.trim()) return false;
	if (typeof raw.ownerDepartment !== "string") return false;
	if (typeof raw.status !== "string" || !VALID_HISTORY_STATUSES.has(raw.status)) return false;
	for (const key of ["round", "reworkCount", "nodeCount", "edgeCount", "createdAt", "finishedAt"] as const) {
		if (!isFiniteNumber(raw[key])) return false;
	}
	if (!Array.isArray(raw.contributors) || !raw.contributors.every((c) => typeof c === "string")) return false;
	if (!Array.isArray(raw.nodeSummary) || !raw.nodeSummary.every(isValidHistoryNodeSummary)) return false;
	if (raw.name !== undefined && typeof raw.name !== "string") return false;
	if (raw.parentWfId !== undefined && typeof raw.parentWfId !== "string") return false;
	if (raw.worktreeId !== undefined && typeof raw.worktreeId !== "string") return false;
	if (raw.reason !== undefined && typeof raw.reason !== "string") return false;
	if (raw.mergedAt !== undefined && !isFiniteNumber(raw.mergedAt)) return false;
	if (
		raw.roundsHistory !== undefined &&
		(!Array.isArray(raw.roundsHistory) || !raw.roundsHistory.every(isValidRoundArchive))
	) {
		return false;
	}
	if (raw.topology !== undefined && !isValidArchivedTopology(raw.topology)) return false;
	return true;
}

export function readWorkflowHistory(paths: Pick<StewardPaths, "workflowHistory">): GraphWorkflowHistoryRecord[] {
	if (!existsSync(paths.workflowHistory)) return [];
	try {
		const raw = readFileSync(paths.workflowHistory, "utf8");
		const out: GraphWorkflowHistoryRecord[] = [];
		for (const line of raw.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			try {
				const parsed: unknown = JSON.parse(trimmed);
				if (isWorkflowHistoryRecord(parsed)) out.push(parsed);
			} catch {
				// Ignore corrupt JSONL lines.
			}
		}
		return out;
	} catch {
		return [];
	}
}

/**
 * Read-only, stat-cached reader of the live ledger and the archive for display surfaces (`/steward view`):
 * each file is re-parsed only when its `mtimeMs`/`size` changes, so a 20fps render loop never re-reads unchanged JSON.
 * Corrupt ledgers degrade to an empty list (non-strict read); never writes.
 */
export function createWorkflowViewReader(
	paths: Pick<StewardPaths, "workflows" | "workflowHistory">,
): () => { live: GraphWorkflowRecord[]; history: GraphWorkflowHistoryRecord[] } {
	const stamp = (file: string): string => {
		try {
			const st = statSync(file);
			return `${st.mtimeMs}:${st.size}`;
		} catch {
			return "missing";
		}
	};
	let liveStamp = "";
	let historyStamp = "";
	let live: GraphWorkflowRecord[] = [];
	let history: GraphWorkflowHistoryRecord[] = [];
	return () => {
		const ls = stamp(paths.workflows);
		if (ls !== liveStamp) {
			liveStamp = ls;
			live = ls === "missing" ? [] : Object.values(readWorkflowLedger(paths).workflows);
		}
		const hs = stamp(paths.workflowHistory);
		if (hs !== historyStamp) {
			historyStamp = hs;
			history = hs === "missing" ? [] : readWorkflowHistory(paths);
		}
		return { live, history };
	};
}
