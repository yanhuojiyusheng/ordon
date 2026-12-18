/**
 * Durable local ledger (`workflows.json`, version 2) and append-only archive
 * (`logs/workflow-history.jsonl`) for the unified workflow graph engine.
 *
 * Strictly obeys the synchronous `withStateLock` red line (never holds locks across `await`)
 * and M13 secret redaction on all persisted strings. Legacy version-1 (DAG) records are dropped
 * on load: they predate the graph model and cannot be resumed safely.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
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
	return { ...wf, ...(wf.name ? { name: redactCommandSecrets(wf.name) } : {}), nodes };
}

const finiteOr = (value: unknown, fallback: number): number =>
	typeof value === "number" && Number.isFinite(value) ? value : fallback;

function sanitizeEdge(raw: unknown): GraphEdge | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const e = raw as Partial<GraphEdge>;
	if (typeof e.id !== "string" || typeof e.from !== "string" || typeof e.to !== "string" || typeof e.when !== "string") {
		return undefined;
	}
	return {
		...(e as GraphEdge),
		back: e.back === true,
		...(e.implicit === true ? { implicit: true } : {}),
	};
}

function sanitizeWorkflow(raw: unknown): GraphWorkflowRecord | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const rec = raw as Partial<GraphWorkflowRecord> & { version?: unknown };
	if (rec.version !== 2) return undefined;
	if (typeof rec.id !== "string" || !rec.id.trim()) return undefined;
	if (typeof rec.owner !== "string" || !rec.owner.trim()) return undefined;
	if (!rec.nodes || typeof rec.nodes !== "object" || Array.isArray(rec.nodes)) return undefined;
	if (!Array.isArray(rec.edges)) return undefined;

	const nodes: Record<string, GraphNodeRecord> = {};
	for (const [nodeId, rawNode] of Object.entries(rec.nodes)) {
		if (!rawNode || typeof rawNode !== "object" || Array.isArray(rawNode)) continue;
		const n = rawNode as Partial<GraphNodeRecord>;
		if (typeof n.id !== "string" || n.id !== nodeId) continue;
		if (typeof n.kind !== "string" || !VALID_KINDS.has(n.kind)) continue;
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

	const edges = rec.edges
		.map(sanitizeEdge)
		.filter((e): e is GraphEdge => Boolean(e))
		// Sources may also be external taskIds; targets must be a node or the owner boundary.
		.filter((e) => e.to === "owner" || Boolean(nodes[e.to]));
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

function sanitizeLoadedLedger(raw: unknown): GraphWorkflowLedger {
	const ledger = emptyLedger();
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return ledger;
	const obj = raw as { workflows?: unknown };
	if (!obj.workflows || typeof obj.workflows !== "object" || Array.isArray(obj.workflows)) return ledger;
	for (const [id, item] of Object.entries(obj.workflows as Record<string, unknown>)) {
		const wf = sanitizeWorkflow(item);
		if (wf && wf.id === id) ledger.workflows[id] = wf;
	}
	return ledger;
}

function readLedgerUnlocked(filePath: string): GraphWorkflowLedger {
	if (!existsSync(filePath)) return emptyLedger();
	try {
		const text = readFileSync(filePath, "utf8");
		if (!text.trim()) return emptyLedger();
		return sanitizeLoadedLedger(JSON.parse(text));
	} catch {
		return emptyLedger();
	}
}

export function readWorkflowLedger(paths: Pick<StewardPaths, "workflows">): GraphWorkflowLedger {
	return readLedgerUnlocked(paths.workflows);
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
		const ledger = readLedgerUnlocked(paths.workflows);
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
