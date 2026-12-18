/**
 * Durable local ledger (`workflows.json`) and append-only archive (`logs/workflow-history.jsonl`)
 * for the live-DAG workflow engine.
 *
 * Strictly obeys the synchronous `withStateLock` red line (never holds locks across `await`)
 * and M13 secret redaction on all persisted strings.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { withStateLock, type NotPromise } from "../project/lock.js";
import type { StewardPaths } from "../project/paths.js";
import { writeJsonAtomic } from "../team/team.js";
import {
	WORKFLOW_NODE_KINDS,
	WORKFLOW_NODE_STATES,
	WORKFLOW_STATUSES,
	type WorkflowHistoryRecord,
	type WorkflowLedger,
	type WorkflowNodeRecord,
	type WorkflowRecord,
} from "./graph-types.js";
import { redactCommandSecrets } from "./report.js";

const VALID_KINDS = new Set<string>(WORKFLOW_NODE_KINDS);
const VALID_STATES = new Set<string>(WORKFLOW_NODE_STATES);
const VALID_STATUSES = new Set<string>(WORKFLOW_STATUSES);

function redactNode(node: WorkflowNodeRecord): WorkflowNodeRecord {
	return {
		...node,
		...(node.goal ? { goal: redactCommandSecrets(node.goal) } : {}),
		...(node.title ? { title: redactCommandSecrets(node.title) } : {}),
		...(node.context ? { context: redactCommandSecrets(node.context) } : {}),
		...(node.commands ? { commands: node.commands.map((c) => redactCommandSecrets(c)) } : {}),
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

function redactWorkflow(wf: WorkflowRecord): WorkflowRecord {
	const nodes: Record<string, WorkflowNodeRecord> = {};
	for (const [id, node] of Object.entries(wf.nodes)) {
		nodes[id] = redactNode(node);
	}
	return {
		...wf,
		...(wf.name ? { name: redactCommandSecrets(wf.name) } : {}),
		nodes,
	};
}

function sanitizeLoadedLedger(raw: unknown): WorkflowLedger {
	const empty: WorkflowLedger = { version: 1, workflows: {} };
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return empty;
	const obj = raw as { workflows?: unknown };
	if (!obj.workflows || typeof obj.workflows !== "object" || Array.isArray(obj.workflows)) return empty;

	const workflows: Record<string, WorkflowRecord> = {};
	for (const [id, item] of Object.entries(obj.workflows as Record<string, unknown>)) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const rec = item as Partial<WorkflowRecord>;
		if (typeof rec.id !== "string" || !rec.id.trim()) continue;
		if (typeof rec.owner !== "string" || !rec.owner.trim()) continue;
		const status = typeof rec.status === "string" && VALID_STATUSES.has(rec.status) ? rec.status : "active";
		if (!rec.nodes || typeof rec.nodes !== "object" || Array.isArray(rec.nodes)) continue;

		const cleanNodes: Record<string, WorkflowNodeRecord> = {};
		for (const [nodeId, rawNode] of Object.entries(rec.nodes)) {
			if (!rawNode || typeof rawNode !== "object" || Array.isArray(rawNode)) continue;
			const n = rawNode as Partial<WorkflowNodeRecord>;
			if (typeof n.id !== "string" || !n.id.trim()) continue;
			if (typeof n.kind !== "string" || !VALID_KINDS.has(n.kind)) continue;
			const state = typeof n.state === "string" && VALID_STATES.has(n.state) ? n.state : "waiting";
			cleanNodes[nodeId] = {
				...(n as WorkflowNodeRecord),
				id: n.id,
				kind: n.kind,
				state,
				after: Array.isArray(n.after) ? n.after : [],
				pipe: n.pipe === "full" || n.pipe === "none" ? n.pipe : "summary",
				reworkRoundsUsed: typeof n.reworkRoundsUsed === "number" && Number.isFinite(n.reworkRoundsUsed) ? n.reworkRoundsUsed : 0,
				waveId: typeof n.waveId === "number" && Number.isFinite(n.waveId) ? n.waveId : 1,
				updatedAt: typeof n.updatedAt === "number" && Number.isFinite(n.updatedAt) ? n.updatedAt : Date.now(),
			};
		}

		const nodeOrder = Array.isArray(rec.nodeOrder)
			? rec.nodeOrder.filter((nid): nid is string => typeof nid === "string" && Boolean(cleanNodes[nid]))
			: Object.keys(cleanNodes);
		for (const nid of Object.keys(cleanNodes)) {
			if (!nodeOrder.includes(nid)) nodeOrder.push(nid);
		}

		workflows[id] = {
			version: 1,
			id: rec.id,
			...(typeof rec.name === "string" && rec.name.trim() ? { name: rec.name } : {}),
			owner: rec.owner,
			ownerDepartment: typeof rec.ownerDepartment === "string" ? rec.ownerDepartment : "",
			...(typeof rec.parentTaskId === "string" && rec.parentTaskId.trim() ? { parentTaskId: rec.parentTaskId } : {}),
			status,
			waveSeq: typeof rec.waveSeq === "number" && Number.isFinite(rec.waveSeq) ? rec.waveSeq : 1,
			...(Array.isArray(rec.notifiedWaves)
				? { notifiedWaves: rec.notifiedWaves.filter((w): w is number => typeof w === "number") }
				: {}),
			nodes: cleanNodes,
			nodeOrder,
			createdAt: typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt) ? rec.createdAt : Date.now(),
			updatedAt: typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : Date.now(),
		};
	}

	return { version: 1, workflows };
}

function readLedgerUnlocked(filePath: string): WorkflowLedger {
	if (!existsSync(filePath)) return { version: 1, workflows: {} };
	try {
		const text = readFileSync(filePath, "utf8");
		if (!text.trim()) return { version: 1, workflows: {} };
		return sanitizeLoadedLedger(JSON.parse(text));
	} catch {
		return { version: 1, workflows: {} };
	}
}

export function readWorkflowLedger(paths: Pick<StewardPaths, "workflows">): WorkflowLedger {
	return readLedgerUnlocked(paths.workflows);
}

/**
 * Synchronously read-modify-write `workflows.json` under the team state lock.
 * Never pass an `async` callback.
 */
export function mutateWorkflowLedger<T>(
	paths: Pick<StewardPaths, "locks" | "workflows">,
	fn: (ledger: WorkflowLedger, markDirty: () => void) => T & NotPromise<T>,
): T {
	let result!: T;
	withStateLock(paths, () => {
		const ledger = readLedgerUnlocked(paths.workflows);
		let dirty = false;
		result = fn(ledger, () => {
			dirty = true;
		});
		if (dirty) {
			const clean: WorkflowLedger = { version: 1, workflows: {} };
			for (const [id, wf] of Object.entries(ledger.workflows)) {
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
	record: WorkflowHistoryRecord,
): void {
	const safe: WorkflowHistoryRecord = {
		...record,
		...(record.name ? { name: redactCommandSecrets(record.name) } : {}),
		...(record.reason ? { reason: redactCommandSecrets(record.reason) } : {}),
	};
	withStateLock(paths, () => {
		mkdirSync(dirname(paths.workflowHistory), { recursive: true });
		appendFileSync(paths.workflowHistory, `${JSON.stringify(safe)}\n`, "utf8");
	});
}

export function readWorkflowHistory(paths: Pick<StewardPaths, "workflowHistory">): WorkflowHistoryRecord[] {
	if (!existsSync(paths.workflowHistory)) return [];
	try {
		const raw = readFileSync(paths.workflowHistory, "utf8");
		const out: WorkflowHistoryRecord[] = [];
		for (const line of raw.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			try {
				const parsed = JSON.parse(trimmed) as WorkflowHistoryRecord;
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
