/**
 * Durable local ledger (`workflows.json`, version 2) and append-only archive
 * (`logs/workflow-history.jsonl`) for the unified workflow graph engine.
 *
 * Strictly obeys the synchronous `withStateLock` red line (never holds locks across `await`)
 * and M13 secret redaction on all persisted strings. Legacy version-1 (DAG) records are dropped
 * on load: they predate the graph model and cannot be resumed safely.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { withStateLock, type NotPromise } from "../project/lock.js";
import type { StewardPaths } from "../project/paths.js";
import { writeJsonAtomic } from "../team/team.js";
import {
	GRAPH_NODE_KINDS,
	GRAPH_NODE_STATES,
	GRAPH_WORKFLOW_STATUSES,
	type GraphEdge,
	type GraphEdgeState,
	type GraphNodeRecord,
	type GraphWorkflowHistoryRecord,
	type GraphWorkflowLedger,
	type GraphWorkflowRecord,
} from "./graph-model.js";
import { redactCommandSecrets } from "./report.js";

const VALID_KINDS = new Set<string>(GRAPH_NODE_KINDS);
const VALID_STATES = new Set<string>(GRAPH_NODE_STATES);
const VALID_STATUSES = new Set<string>(GRAPH_WORKFLOW_STATUSES);

const emptyLedger = (): GraphWorkflowLedger => ({ version: 2, workflows: {} });

/**
 * Thrown when `workflows.json` **exists but cannot be read** (0 bytes, broken JSON, invalid structure).
 *
 * It must be strictly distinguished from "file absent => empty ledger": the latter is a normal first run,
 * the former is user data corruption, and silently treating it as an empty ledger would let the next dirty
 * `mutateWorkflowLedger` overwrite every active workflow permanently.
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
		...(node.holdReason ? { holdReason: redactCommandSecrets(node.holdReason) } : {}),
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

function redactWorkflow(wf: GraphWorkflowRecord): GraphWorkflowRecord {
	const nodes: Record<string, GraphNodeRecord> = {};
	for (const [id, node] of Object.entries(wf.nodes)) nodes[id] = redactNode(node);
	const edges = wf.edges.map((edge) => (edge.ref ? { ...edge, ref: redactCommandSecrets(edge.ref) } : edge));
	return { ...wf, ...(wf.name ? { name: redactCommandSecrets(wf.name) } : {}), nodes, edges };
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
	return {
		...(e as GraphEdge),
		back: e.back === true,
		...(e.implicit === true ? { implicit: true } : {}),
	};
}

function sanitizeWorkflow(raw: unknown, wfKey: string, filePath: string): GraphWorkflowRecord {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new WorkflowLedgerCorruptError(filePath, `workflow "${wfKey}" is not an object`);
	}
	const rec = raw as Partial<GraphWorkflowRecord> & { version?: unknown };
	if (rec.version !== 2) {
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

	const nodes: Record<string, GraphNodeRecord> = {};
	for (const [nodeId, rawNode] of Object.entries(rec.nodes)) {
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
			updatedAt: finiteOr(n.updatedAt, Date.now()),
		};
	}
	const nodeOrder = Array.isArray(rec.nodeOrder)
		? rec.nodeOrder.filter((nid): nid is string => typeof nid === "string" && Boolean(nodes[nid]))
		: [];
	for (const nid of Object.keys(nodes)) if (!nodeOrder.includes(nid)) nodeOrder.push(nid);

	const edges = rec.edges.map((rawEdge) => sanitizeEdge(rawEdge, wfKey, filePath));
	for (const e of edges) {
		// Sources may also be external taskIds; targets must be a node or the owner boundary.
		if (e.to !== "owner" && !nodes[e.to]) {
			throw new WorkflowLedgerCorruptError(filePath, `workflow "${wfKey}" edge "${e.id}" targets unknown node "${e.to}"`);
		}
	}
	const edgeStates: Record<string, GraphEdgeState> = {};
	const rawStates = rec.edgeStates && typeof rec.edgeStates === "object" ? rec.edgeStates : {};
	for (const e of edges) {
		const st = (rawStates as Record<string, Partial<GraphEdgeState>>)[e.id];
		edgeStates[e.id] = {
			token: st?.token === "fired" || st?.token === "skipped" ? st.token : "none",
			runs: finiteOr(st?.runs, 0),
		};
	}

	return {
		version: 2,
		id: rec.id,
		...(typeof rec.name === "string" && rec.name.trim() ? { name: rec.name } : {}),
		owner: rec.owner,
		ownerDepartment: typeof rec.ownerDepartment === "string" ? rec.ownerDepartment : "",
		...(typeof rec.parentTaskId === "string" && rec.parentTaskId.trim() ? { parentTaskId: rec.parentTaskId } : {}),
		status: typeof rec.status === "string" && VALID_STATUSES.has(rec.status) ? rec.status : "active",
		nodes,
		nodeOrder,
		edges,
		edgeStates,
		edgeSeq: finiteOr(rec.edgeSeq, edges.length),
		activitySeq: finiteOr(rec.activitySeq, 0),
		...(typeof rec.notifiedSeq === "number" && Number.isFinite(rec.notifiedSeq) ? { notifiedSeq: rec.notifiedSeq } : {}),
		createdAt: finiteOr(rec.createdAt, Date.now()),
		updatedAt: finiteOr(rec.updatedAt, Date.now()),
	};
}

function sanitizeLoadedLedger(raw: unknown, filePath: string): GraphWorkflowLedger {
	const ledger = emptyLedger();
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new WorkflowLedgerCorruptError(filePath, "invalid top-level structure (must be an object)");
	}
	const obj = raw as { version?: unknown; workflows?: unknown };
	if (obj.version !== 1 && obj.version !== 2) {
		throw new WorkflowLedgerCorruptError(filePath, `invalid top-level structure (version must be 2, read ${String(obj.version)})`);
	}
	if (!obj.workflows || typeof obj.workflows !== "object" || Array.isArray(obj.workflows)) {
		throw new WorkflowLedgerCorruptError(filePath, "invalid top-level structure (workflows must be an object)");
	}
	// Legacy version-1 (DAG) ledgers predate the graph model and cannot be resumed safely; drop them on load.
	if (obj.version === 1) return ledger;
	for (const [id, item] of Object.entries(obj.workflows as Record<string, unknown>)) {
		// A stray legacy v1 record inside a v2 ledger is likewise dropped instead of being treated as corruption.
		if (item && typeof item === "object" && !Array.isArray(item) && (item as { version?: unknown }).version === 1) continue;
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
		// Only "file absent" is a legal empty ledger; any other read failure is user data corruption.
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
 * Read the workflow ledger. A missing file is a normal empty ledger.
 *
 * A corrupt existing file degrades to an empty ledger for read-only callers (with a deduped warning and an exposed
 * `workflowLedgerReadFault`) so unrelated hot paths (startup, deliver, settlement, wait barriers) keep running.
 * Writers and strict callers pass `{ strict: true }` / use `mutateWorkflowLedger`, which still throws and preserves bytes.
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

/** Reason the last workflow ledger read failed, cleared after a successful read (mirrors `TaskStore.readFault`). */
export function workflowLedgerReadFault(paths: Pick<StewardPaths, "workflows">): Error | undefined {
	return readFaults.get(paths.workflows);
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
			for (const [id, wf] of Object.entries(ledger.workflows)) clean.workflows[id] = redactWorkflow(wf);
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
	};
	withStateLock(paths, () => {
		mkdirSync(dirname(paths.workflowHistory), { recursive: true });
		appendFileSync(paths.workflowHistory, `${JSON.stringify(safe)}\n`, "utf8");
	});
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
				const parsed = JSON.parse(trimmed) as GraphWorkflowHistoryRecord;
				if (parsed && typeof parsed.id === "string") out.push(parsed);
			} catch {
				// Ignore corrupt JSONL lines.
			}
		}
		return out;
	} catch {
		return [];
	}
}
