/**
 * Durable local ledger (`workflows.json`, version 3) and append-only archive
 * (`logs/workflow-history.jsonl`) for the unified workflow engine.
 *
 * Strictly obeys the synchronous `withStateLock` red line (never holds locks across `await`)
 * and M13 secret redaction on all persisted strings. Legacy version-1 and version-2 ledgers
 * predate the unified `wf-*` pipeline model and are dropped cleanly on load.
 */

import { appendFileSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pickLang, type OrdonLanguage } from "../i18n/index.js";
import { replaceFileAtomic } from "../project/atomic-file.js";
import { withStateLock, type NotPromise } from "../project/lock.js";
import type { OrdonPaths } from "../project/paths.js";
import { writeJsonAtomic } from "../team/team.js";
import { sanitizeDeliverableDecisionBrief } from "./deliverable.js";
import { readRegularFileDetailedSync } from "./safe-read-file.js";
import {
	GRAPH_EDGE_OUTCOMES,
	isValidHistoryNodeSummary,
	isValidRoundArchive,
	sanitizeStoredWorkflow,
	type GraphArchivedNode,
	type GraphArchivedTopology,
	type GraphEdgeState,
	type GraphLoopGroupState,
	type GraphNodeAttempt,
	type GraphNodeRecord,
	type GraphRoundArchive,
	type GraphWorkflowHistoryRecord,
	type GraphWorkflowLedger,
	type GraphWorkflowRecord,
} from "./graph-model.js";
import { redactCommandSecrets } from "./report.js";

const VALID_OUTCOMES = new Set<string>(GRAPH_EDGE_OUTCOMES);
const PROTOTYPE_UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const isPrototypeUnsafeKey = (key: string): boolean => PROTOTYPE_UNSAFE_KEYS.has(key);
const emptyRecord = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;

const emptyLedger = (): GraphWorkflowLedger => ({ version: 3, workflows: emptyRecord<GraphWorkflowRecord>() });

/** Read a workflow by caller-supplied id without ever resolving `Object.prototype` properties. */
export function ownWorkflow(
	ledger: Pick<GraphWorkflowLedger, "workflows">,
	wfId: string,
): GraphWorkflowRecord | undefined {
	return Object.hasOwn(ledger.workflows, wfId) ? ledger.workflows[wfId] : undefined;
}

/** Read a node on a workflow by caller-supplied node id without ever resolving `Object.prototype` properties. */
export function ownNode(
	wf: Pick<GraphWorkflowRecord, "nodes">,
	nodeId: string,
): GraphNodeRecord | undefined {
	return Object.hasOwn(wf.nodes, nodeId) ? wf.nodes[nodeId] : undefined;
}

/** Stable prefix shared by Host and Rack when `workflows.json` exists on disk but cannot be parsed/validated. */
export const WORKFLOW_LEDGER_UNREADABLE_PREFIX = "Workflow ledger corrupted";

/**
 * Thrown when `workflows.json` **exists but cannot be read** (0 bytes, broken JSON, invalid structure).
 *
 * Strictly distinguished from "file absent => empty ledger": silently treating corruption as an empty ledger
 * would let the next dirty `mutateWorkflowLedger` overwrite every active workflow permanently.
 */
export class WorkflowLedgerCorruptError extends Error {
	readonly path: string;
	readonly reason: string;

	constructor(path: string, reason: string) {
		super(`Workflow ledger is corrupt and cannot be read (${reason}): ${path}`);
		this.name = "WorkflowLedgerCorruptError";
		this.path = path;
		this.reason = reason;
	}
}

/** Format a consistent fail-closed error string matching Rack's `MEMBER_WORKFLOW_LEDGER_UNREADABLE_PREFIX` contract. */
export function formatWorkflowLedgerUnreadable(error: unknown, fallbackPath: string): string {
	const path = error instanceof WorkflowLedgerCorruptError ? error.path : fallbackPath;
	const reason =
		error instanceof WorkflowLedgerCorruptError
			? error.reason
			: error instanceof Error
				? error.message
				: String(error);
	return `${WORKFLOW_LEDGER_UNREADABLE_PREFIX} (${reason}): ${path}. The original file was left untouched; fix it and retry.`;
}

function redactAttempts(attempts: readonly GraphNodeAttempt[] | undefined): GraphNodeAttempt[] | undefined {
	if (!attempts?.length) return undefined;
	return attempts.map((a) => ({
		...a,
		...(a.handoffNote ? { handoffNote: redactCommandSecrets(a.handoffNote) } : {}),
	}));
}

function redactNode(node: GraphNodeRecord): GraphNodeRecord {
	const safeBrief = node.deliverableBrief ? sanitizeDeliverableDecisionBrief(node.deliverableBrief) : undefined;
	const safeAttempts = redactAttempts(node.attempts);
	const safePendingHandoff = node.pendingHandoff
		? {
				...node.pendingHandoff,
				...(node.pendingHandoff.note ? { note: redactCommandSecrets(node.pendingHandoff.note) } : {}),
			}
		: undefined;
	const safePausedDispatch = node.pausedDispatch
		? {
				...(node.pausedDispatch.feedback ? { feedback: redactCommandSecrets(node.pausedDispatch.feedback) } : {}),
			}
		: undefined;
	return {
		...node,
		...(node.goal ? { goal: redactCommandSecrets(node.goal) } : {}),
		...(node.title ? { title: redactCommandSecrets(node.title) } : {}),
		...(node.context ? { context: redactCommandSecrets(node.context) } : {}),
		...(node.refs?.length ? { refs: node.refs.map((r) => redactCommandSecrets(r)) } : {}),
		...(node.run ? { run: node.run.map((c) => redactCommandSecrets(c)) } : {}),
		...(node.handoffContext ? { handoffContext: redactCommandSecrets(node.handoffContext) } : {}),
		...(safePendingHandoff ? { pendingHandoff: safePendingHandoff } : {}),
		...(safePausedDispatch ? { pausedDispatch: safePausedDispatch } : {}),
		...(safeAttempts ? { attempts: safeAttempts } : {}),
		...(node.outputSummary ? { outputSummary: redactCommandSecrets(node.outputSummary) } : {}),
		...(node.selfVerifySummary ? { selfVerifySummary: redactCommandSecrets(node.selfVerifySummary) } : {}),
		...(safeBrief ? { deliverableBrief: safeBrief } : {}),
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
		nodeSummary: archive.nodeSummary.map((n) => {
			const cleanBrief = n.deliverableBrief ? sanitizeDeliverableDecisionBrief(n.deliverableBrief) : undefined;
			const cleanAttempts = redactAttempts(n.attempts);
			return {
				...n,
				...(n.outputSummary ? { outputSummary: redactCommandSecrets(n.outputSummary) } : {}),
				...(cleanBrief ? { deliverableBrief: cleanBrief } : { deliverableBrief: undefined }),
				...(cleanAttempts ? { attempts: cleanAttempts } : {}),
			};
		}),
	};
}

function redactTopology(topology: GraphArchivedTopology): GraphArchivedTopology {
	const nodes = emptyRecord<GraphArchivedNode>();
	for (const [id, node] of Object.entries(topology.nodes)) {
		if (isPrototypeUnsafeKey(id)) continue;
		nodes[id] = {
			...node,
			...(node.goal !== undefined ? { goal: redactCommandSecrets(node.goal) } : {}),
			...(node.title ? { title: redactCommandSecrets(node.title) } : {}),
			...(node.files ? { files: [...node.files] } : {}),
			...(node.writeScope ? { writeScope: [...node.writeScope] } : {}),
			...(node.refs?.length ? { refs: node.refs.map((r) => redactCommandSecrets(r)) } : {}),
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
		const extraMax =
			typeof st.extraMax === "number" && Number.isFinite(st.extraMax) && st.extraMax > 0
				? Math.floor(st.extraMax)
				: 0;
		edgeStates[id] = {
			token: st.token,
			runs: st.runs,
			...(extraMax > 0 ? { extraMax } : {}),
		};
	}
	let cleanLoopGroups: Record<string, GraphLoopGroupState> | undefined;
	if (wf.loopGroupStates && typeof wf.loopGroupStates === "object" && !Array.isArray(wf.loopGroupStates)) {
		const groups = emptyRecord<GraphLoopGroupState>();
		let hasGroups = false;
		for (const [gid, gst] of Object.entries(wf.loopGroupStates)) {
			if (!Object.hasOwn(wf.loopGroupStates, gid) || isPrototypeUnsafeKey(gid) || !gst) continue;
			const extraMax =
				typeof gst.extraMax === "number" && Number.isFinite(gst.extraMax) && gst.extraMax > 0
					? Math.floor(gst.extraMax)
					: 0;
			groups[gid] = {
				runs: typeof gst.runs === "number" && Number.isFinite(gst.runs) && gst.runs > 0 ? Math.floor(gst.runs) : 0,
				...(extraMax > 0 ? { extraMax } : {}),
			};
			hasGroups = true;
		}
		if (hasGroups) cleanLoopGroups = groups;
	}
	let redactedNotes: Record<string, string[]> | undefined;
	if (wf.notes && typeof wf.notes === "object" && !Array.isArray(wf.notes)) {
		const cleanNotes = emptyRecord<string[]>();
		let hasNotes = false;
		for (const [memberName, entries] of Object.entries(wf.notes)) {
			// Keyed by legal member name (which may be `constructor` / `prototype`); cleanNotes is null-prototype,
			// so only non-array values are skipped — prototype-key names must persist like any other member.
			if (!Array.isArray(entries)) continue;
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
		...(wf.baseSync
			? {
					baseSync: {
						branch: redactCommandSecrets(wf.baseSync.branch),
						commit: redactCommandSecrets(wf.baseSync.commit),
						at: wf.baseSync.at,
						afterRound: wf.baseSync.afterRound,
						...(wf.baseSync.conflictPending === true ? { conflictPending: true } : {}),
						...(wf.baseSync.conflicting?.length
							? { conflicting: wf.baseSync.conflicting.map((f) => redactCommandSecrets(f)) }
							: {}),
					},
				}
			: {}),
		...(wf.roundsHistory?.length ? { roundsHistory: wf.roundsHistory.map(redactRoundArchive) } : {}),
		nodes,
		edges,
		edgeStates,
	};
	if (cleanLoopGroups) out.loopGroupStates = cleanLoopGroups;
	else delete out.loopGroupStates;
	if (typeof wf.board === "string" && wf.board.trim().length > 0) {
		out.board = redactCommandSecrets(wf.board);
	} else {
		delete out.board;
	}
	if (redactedNotes) out.notes = redactedNotes;
	else delete out.notes;
	let cleanRoutes: Record<string, string> | undefined;
	if (wf.poolRoutes && typeof wf.poolRoutes === "object" && !Array.isArray(wf.poolRoutes)) {
		const routes = emptyRecord<string>();
		let hasRoutes = false;
		for (const [routeKey, memberName] of Object.entries(wf.poolRoutes)) {
			// Keyed by legal pool name / `<pool>:<nodeId>` (pool names may be `constructor` / `prototype`);
			// routes is null-prototype, so keep every string-valued route.
			if (typeof memberName === "string" && memberName.trim().length > 0) {
				routes[routeKey] = memberName.trim();
				hasRoutes = true;
			}
		}
		if (hasRoutes) cleanRoutes = routes;
	}
	if (cleanRoutes) out.poolRoutes = cleanRoutes;
	else delete out.poolRoutes;
	return out;
}

function sanitizeWorkflow(raw: unknown, wfKey: string, filePath: string): GraphWorkflowRecord {
	const result = sanitizeStoredWorkflow(raw, wfKey);
	if (!result.ok) throw new WorkflowLedgerCorruptError(filePath, result.reason);
	return result.workflow;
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
const WORKFLOW_LEDGER_CACHE_LIMIT = 16;
const workflowLedgerReadCache = new Map<string, { stamp: string; ledger: GraphWorkflowLedger }>();

/** Deep-clone a JSON/ledger value while preserving `Object.create(null)` prototype-less dictionaries (`workflows`, `nodes`, `notes`, `poolRoutes`, etc.). */
function cloneNullProtoDeep<T>(value: T): T {
	if (value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) return value.map((item) => cloneNullProtoDeep(item)) as unknown as T;
	const proto = Object.getPrototypeOf(value);
	const out = (proto === null ? Object.create(null) : {}) as Record<string, unknown>;
	for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
		if (v === undefined) continue;
		out[k] = cloneNullProtoDeep(v);
	}
	return out as T;
}

function regularLedgerStamp(filePath: string): string | "missing" | undefined {
	try {
		const st = lstatSync(filePath, { bigint: true });
		if (!st.isFile() || st.size <= 0n) return undefined;
		return `${st.dev}:${st.ino}:${st.mtimeNs}:${st.ctimeNs}:${st.size}`;
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return "missing";
		return undefined;
	}
}

function rememberWorkflowLedgerCache(filePath: string, stamp: string, ledger: GraphWorkflowLedger): void {
	workflowLedgerReadCache.delete(filePath);
	workflowLedgerReadCache.set(filePath, { stamp, ledger: cloneNullProtoDeep(ledger) });
	while (workflowLedgerReadCache.size > WORKFLOW_LEDGER_CACHE_LIMIT) {
		const oldest = workflowLedgerReadCache.keys().next().value;
		if (oldest === undefined) break;
		workflowLedgerReadCache.delete(oldest);
	}
}

/** Clear the process-local stat-validated `workflows.json` read cache (for testing/diagnostics). */
export function clearWorkflowLedgerCache(): void {
	workflowLedgerReadCache.clear();
}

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
	console.warn(`[ordon] ${message}`);
}

function readLedgerUnlocked(filePath: string): GraphWorkflowLedger {
	const beforeStamp = regularLedgerStamp(filePath);
	if (beforeStamp === "missing") {
		workflowLedgerReadCache.delete(filePath);
		return emptyLedger();
	}
	if (beforeStamp !== undefined) {
		const cached = workflowLedgerReadCache.get(filePath);
		if (cached && cached.stamp === beforeStamp) {
			return cloneNullProtoDeep(cached.ledger);
		}
	}
	const read = readRegularFileDetailedSync(filePath);
	if (!read.ok) {
		workflowLedgerReadCache.delete(filePath);
		// Missing files and FIFO placeholders both degrade to an empty ledger without blocking.
		if (read.reason === "missing" || read.reason === "fifo") return emptyLedger();
		if (read.reason === "error") {
			throw new WorkflowLedgerCorruptError(filePath, `file read failed: ${(read.error as Error).message}`);
		}
		throw new WorkflowLedgerCorruptError(filePath, `file is not a regular file (${read.detail})`);
	}
	const text = read.text;
	if (text.trim().length === 0) {
		workflowLedgerReadCache.delete(filePath);
		throw new WorkflowLedgerCorruptError(filePath, "file exists but is 0 bytes; nothing to parse");
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		workflowLedgerReadCache.delete(filePath);
		throw new WorkflowLedgerCorruptError(filePath, `JSON parse failed: ${(error as Error).message}`);
	}
	const sanitized = sanitizeLoadedLedger(parsed, filePath);
	if (beforeStamp !== undefined) {
		const afterStamp = regularLedgerStamp(filePath);
		if (afterStamp === beforeStamp) {
			rememberWorkflowLedgerCache(filePath, beforeStamp, sanitized);
		} else {
			workflowLedgerReadCache.delete(filePath);
		}
	} else {
		workflowLedgerReadCache.delete(filePath);
	}
	return sanitized;
}

export interface ReadWorkflowLedgerOptions {
	/** When true, rethrow `WorkflowLedgerCorruptError` instead of degrading to an empty ledger. */
	strict?: boolean;
	/** Optional warning sink; defaults to one `console.warn` per distinct corrupt file state. */
	onFault?: (message: string) => void;
}

/** Explicit discriminated union returned by `readWorkflowLedgerDegraded()` so UI/display callers must acknowledge corruption faults. */
export type DegradedWorkflowLedgerRead =
	| { ok: true; ledger: GraphWorkflowLedger; fault?: undefined }
	| { ok: false; ledger: GraphWorkflowLedger; fault: WorkflowLedgerCorruptError };

/**
 * Default strict workflow ledger reader for state-machine transitions, cleanup, lifecycle teardown,
 * worktree guards, doctor/reconcile, and `get_wf` queries.
 * Missing file => empty ledger; corrupt/unreadable file => throws `WorkflowLedgerCorruptError`.
 */
export function readWorkflowLedgerStrict(paths: Pick<OrdonPaths, "workflows">): GraphWorkflowLedger {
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
		throw corrupt;
	}
}

/**
 * Explicit fault-aware degraded workflow ledger reader for display/telemetry paths (e.g. TUI render loop,
 * status-block sync, best-effort compaction pinning) that must remain responsive while handling `fault` explicitly.
 */
export function readWorkflowLedgerDegraded(
	paths: Pick<OrdonPaths, "workflows"> | undefined,
	options: { onFault?: (message: string) => void } = {},
): DegradedWorkflowLedgerRead {
	if (!paths?.workflows) {
		const corrupt = new WorkflowLedgerCorruptError("<workflows.json>", "Workflow ledger path is unavailable");
		return { ok: false, ledger: emptyLedger(), fault: corrupt };
	}
	try {
		return { ok: true, ledger: readWorkflowLedgerStrict(paths) };
	} catch (error) {
		const corrupt =
			error instanceof WorkflowLedgerCorruptError
				? error
				: new WorkflowLedgerCorruptError(paths.workflows, error instanceof Error ? error.message : String(error));
		reportReadFault(paths.workflows, corrupt, options.onFault);
		return { ok: false, ledger: emptyLedger(), fault: corrupt };
	}
}

/**
 * @deprecated Prefer `readWorkflowLedgerStrict(paths)` (default for all runtime/state-machine paths) or
 * `readWorkflowLedgerDegraded(paths)` (explicit `{ ok, ledger, fault }` for UI/display surfaces).
 */
export function readWorkflowLedger(
	paths: Pick<OrdonPaths, "workflows">,
	options: ReadWorkflowLedgerOptions = {},
): GraphWorkflowLedger {
	if (options.strict) return readWorkflowLedgerStrict(paths);
	return readWorkflowLedgerDegraded(paths, options).ledger;
}

export function workflowLedgerReadFault(paths: Pick<OrdonPaths, "workflows">): Error | undefined {
	return readFaults.get(paths.workflows);
}

const ACTIVE_WORKFLOW_OWNERSHIP_STATUSES = new Set(["running", "awaiting_settlement", "blocked"]);

/**
 * Fail-closed guard refusing direct `worktree(merge | drop)` operations on a worktree owned by an active/unsettled
 * workflow in `workflows.json` (matched by `wf.id` or `wf.worktreeId`), directing the caller to `finish_wf`.
 * Defaults to English so model-facing callers (tools, member RPC) keep their language-neutral copy; the human `/ordon`
 * command path passes the UI language for its localized notice.
 */
export function workflowWorktreeOwnershipBlockReason(
	paths: Pick<OrdonPaths, "workflows"> | undefined,
	targetId: string,
	lang: OrdonLanguage = "en",
): string | undefined {
	if (!paths?.workflows) return undefined;
	const cleanId = targetId.trim();
	if (!cleanId) return undefined;
	let ledger: GraphWorkflowLedger;
	try {
		ledger = readWorkflowLedgerStrict(paths);
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		return pickLang(lang, {
			en: `Refused: workflow ledger could not be read to verify ownership of "${cleanId}" (${msg}); resolve the ledger fault or settle via finish_wf.`,
			zh: `拒绝：无法读取 workflow 台账，无法校验 "${cleanId}" 的归属（${msg}）；请先解决台账故障，或通过 finish_wf 结算。`,
		});
	}
	const direct = ownWorkflow(ledger, cleanId);
	const owner =
		direct && ACTIVE_WORKFLOW_OWNERSHIP_STATUSES.has(direct.status)
			? direct
			: Object.values(ledger.workflows).find(
					(wf) => wf.worktreeId === cleanId && ACTIVE_WORKFLOW_OWNERSHIP_STATUSES.has(wf.status),
				);
	if (!owner) return undefined;
	return pickLang(lang, {
		en: `Refused: "${owner.id}" is owned by an active/unsettled workflow; call finish_wf({ wfId: "${owner.id}", merge: true }) to merge & settle, or finish_wf({ wfId: "${owner.id}", outcome: "cancelled" }) to discard.`,
		zh: `拒绝："${owner.id}" 属于活跃/未结算的 workflow；请调用 finish_wf({ wfId: "${owner.id}", merge: true }) 合并并结算，或调用 finish_wf({ wfId: "${owner.id}", outcome: "cancelled" }) 丢弃。`,
	});
}

/**
 * Synchronously read-modify-write `workflows.json` under the team state lock.
 * Never pass an `async` callback.
 */
export function mutateWorkflowLedger<T>(
	paths: Pick<OrdonPaths, "locks" | "workflows">,
	fn: (ledger: GraphWorkflowLedger, markDirty: () => void) => T & NotPromise<T>,
): T {
	let result!: T;
	withStateLock(paths, () => {
		const ledger = readWorkflowLedgerStrict(paths);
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
			const postWriteStamp = regularLedgerStamp(paths.workflows);
			if (postWriteStamp && postWriteStamp !== "missing") {
				try {
					rememberWorkflowLedgerCache(paths.workflows, postWriteStamp, sanitizeLoadedLedger(clean, paths.workflows));
				} catch {
					workflowLedgerReadCache.delete(paths.workflows);
				}
			} else {
				workflowLedgerReadCache.delete(paths.workflows);
			}
		}
	});
	return result;
}

/** Redact every free-text field of an archived history record (M13) before it is persisted. */
function redactHistoryRecord(record: GraphWorkflowHistoryRecord): GraphWorkflowHistoryRecord {
	return {
		...record,
		...(record.name ? { name: redactCommandSecrets(record.name) } : {}),
		...(record.reason ? { reason: redactCommandSecrets(record.reason) } : {}),
		nodeSummary: record.nodeSummary.map((n) => {
			const cleanBrief = n.deliverableBrief ? sanitizeDeliverableDecisionBrief(n.deliverableBrief) : undefined;
			const cleanAttempts = redactAttempts(n.attempts);
			return {
				...n,
				...(n.outputSummary ? { outputSummary: redactCommandSecrets(n.outputSummary) } : {}),
				...(cleanBrief ? { deliverableBrief: cleanBrief } : { deliverableBrief: undefined }),
				...(cleanAttempts ? { attempts: cleanAttempts } : {}),
			};
		}),
		...(record.roundsHistory?.length ? { roundsHistory: record.roundsHistory.map(redactRoundArchive) } : {}),
		...(record.topology ? { topology: redactTopology(record.topology) } : {}),
	};
}

/**
 * Identity of one archived workflow round. A workflow round can only terminate once (rework starts a new round
 * from awaiting_settlement/blocked, never from a terminal status), so `(id, round, status)` is the dedupe key
 * that makes a retried or reconciled archive never append the same round twice.
 */
function archiveRecordIdentity(record: Pick<GraphWorkflowHistoryRecord, "id" | "round" | "status">): string {
	return `${record.id}\u0000${record.round}\u0000${record.status}`;
}

/** Maximum archived workflow history records retained before on-disk compaction drops the oldest unpinned entries. */
export const MAX_WORKFLOW_HISTORY_ENTRIES = 2_000;
/** Maximum byte size of `logs/workflow-history.jsonl` before on-disk compaction trims older entries. */
export const MAX_WORKFLOW_HISTORY_BYTES = 16 * 1024 * 1024;

export interface WorkflowHistoryCompactOptions {
	maxEntries?: number;
	maxBytes?: number;
}

function collectLiveReferencedWorkflowIds(
	paths: Pick<OrdonPaths, "workflowHistory"> & Partial<Pick<OrdonPaths, "workflows">>,
): Set<string> | undefined {
	const pinned = new Set<string>();
	if (!paths.workflows) return pinned;
	const read = readWorkflowLedgerDegraded({ workflows: paths.workflows });
	if (!read.ok) {
		// Fail-closed on compaction: when workflows.json is unreadable, skip pruning older history entries
		// rather than dropping records that live workflows may still reference.
		return undefined;
	}
	for (const wf of Object.values(read.ledger.workflows)) {
		if (wf.parentWfId) pinned.add(wf.parentWfId);
		for (const edge of wf.edges) {
			if (!ownNode(wf, edge.from)) pinned.add(edge.from);
		}
		for (const node of Object.values(wf.nodes)) {
			for (const ref of node.refs ?? []) {
				const wfPart = ref.split(/[/@#:]/)[0]?.trim();
				if (wfPart) pinned.add(wfPart);
			}
		}
	}
	return pinned;
}

function compactWorkflowHistoryEntries(
	records: readonly GraphWorkflowHistoryRecord[],
	pinnedIds: ReadonlySet<string>,
	maxEntries: number,
	maxBytes: number,
): GraphWorkflowHistoryRecord[] {
	const limitEntries = Math.max(1, Math.floor(maxEntries));
	const limitBytes = Math.max(256, Math.floor(maxBytes));
	const recentFrom = Math.max(0, records.length - limitEntries);
	const kept: Array<{ rec: GraphWorkflowHistoryRecord; line: string; bytes: number; pinned: boolean }> = [];
	let totalBytes = 0;
	for (let i = 0; i < records.length; i += 1) {
		const rec = records[i]!;
		const pinned = pinnedIds.has(rec.id);
		if (i < recentFrom && !pinned) continue;
		const line = `${JSON.stringify(rec)}\n`;
		const bytes = Buffer.byteLength(line, "utf8");
		kept.push({ rec, line, bytes, pinned });
		totalBytes += bytes;
	}
	// If byte cap is still exceeded, drop oldest unpinned entries first, then oldest pinned entries,
	// always preserving at least the newest single record.
	while (totalBytes > limitBytes && kept.length > 1) {
		const dropIdx = kept.findIndex((item, idx) => idx < kept.length - 1 && !item.pinned);
		const victim = dropIdx >= 0 ? dropIdx : 0;
		totalBytes -= kept[victim]!.bytes;
		kept.splice(victim, 1);
	}
	return kept.map((k) => k.rec);
}

function appendHistoryRecordLocked(
	paths: Pick<OrdonPaths, "locks" | "workflowHistory"> & Partial<Pick<OrdonPaths, "workflows">>,
	record: GraphWorkflowHistoryRecord,
	options?: WorkflowHistoryCompactOptions,
): boolean {
	const key = archiveRecordIdentity(record);
	const cached = loadWorkflowHistoryCache(paths.workflowHistory);
	if (cached.identityKeys.has(key)) return false;
	mkdirSync(dirname(paths.workflowHistory), { recursive: true });
	appendFileSync(paths.workflowHistory, `${JSON.stringify(record)}\n`, "utf8");

	const maxEntries = options?.maxEntries ?? MAX_WORKFLOW_HISTORY_ENTRIES;
	const maxBytes = options?.maxBytes ?? MAX_WORKFLOW_HISTORY_BYTES;
	let fileSize = 0;
	try {
		fileSize = statSync(paths.workflowHistory).size;
	} catch {
		fileSize = 0;
	}
	if (cached.records.length + 1 > maxEntries || fileSize > maxBytes) {
		try {
			const pinned = collectLiveReferencedWorkflowIds(paths);
			if (pinned) {
				const combined = [...cached.records, record];
				const compacted = compactWorkflowHistoryEntries(combined, pinned, maxEntries, maxBytes);
				const content = compacted.map((r) => `${JSON.stringify(r)}\n`).join("");
				replaceFileAtomic(`${paths.workflowHistory}.compact.${process.pid}.tmp`, paths.workflowHistory, (tmp) => {
					writeFileSync(tmp, content, "utf8");
				});
				workflowHistoryCache.delete(paths.workflowHistory);
			}
		} catch {
			// Compaction is best-effort; the freshly appended record is already durable on disk.
		}
	}
	return true;
}

/** Append an archived completed/cancelled workflow record to `logs/workflow-history.jsonl` (M13 redacted, idempotent, auto-compacted). */
export function appendWorkflowHistory(
	paths: Pick<OrdonPaths, "locks" | "workflowHistory"> & Partial<Pick<OrdonPaths, "workflows">>,
	record: GraphWorkflowHistoryRecord,
	options?: WorkflowHistoryCompactOptions,
): void {
	const safe = redactHistoryRecord(record);
	withStateLock(paths, () => {
		appendHistoryRecordLocked(paths, safe, options);
	});
}

/**
 * Archive one finished workflow: append its history line and drop its live ledger row inside a single state-lock
 * transaction. Idempotent, so a crashed or failed archive can simply be retried: the history append is deduped by
 * `(id, round, status)` (a retry after a partial success never duplicates the line), and the append runs before the
 * ledger write (a failing append throws while the ledger row is still intact instead of losing the archive).
 */
export function archiveWorkflowRecord(
	paths: Pick<OrdonPaths, "locks" | "workflows" | "workflowHistory">,
	record: GraphWorkflowHistoryRecord,
): { appended: boolean; deletedRow: boolean } {
	const safe = redactHistoryRecord(record);
	return withStateLock(paths, () => {
		const appended = appendHistoryRecordLocked(paths, safe);
		let deletedRow = false;
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			if (ownWorkflow(ledger, safe.id)) {
				delete ledger.workflows[safe.id];
				deletedRow = true;
				markDirty();
			}
		});
		return { appended, deletedRow };
	});
}

const VALID_HISTORY_STATUSES = new Set<string>(["completed", "cancelled"]);
const VALID_EDGE_TOKENS = new Set<string>(["none", "fired", "skipped"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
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
		if (node.goal !== undefined && typeof node.goal !== "string") return false;
		if (node.title !== undefined && typeof node.title !== "string") return false;
		if (node.files !== undefined && (!Array.isArray(node.files) || !node.files.every((f) => typeof f === "string"))) return false;
		if (node.writeScope !== undefined && (!Array.isArray(node.writeScope) || !node.writeScope.every((w) => typeof w === "string"))) return false;
		if (node.readOnly !== undefined && typeof node.readOnly !== "boolean") return false;
		if (node.isolate !== undefined && typeof node.isolate !== "boolean") return false;
		if (node.contextMode !== undefined && typeof node.contextMode !== "string") return false;
		if (node.independent !== undefined && typeof node.independent !== "boolean") return false;
		if (node.pipe !== undefined && typeof node.pipe !== "string") return false;
		if (node.refs !== undefined && (!Array.isArray(node.refs) || !node.refs.every((r) => typeof r === "string"))) return false;
		if (node.integration !== undefined && typeof node.integration !== "string") return false;
		if (node.snapshotId !== undefined && typeof node.snapshotId !== "string") return false;
		if (node.run !== undefined && (!Array.isArray(node.run) || !node.run.every((c) => typeof c === "string"))) return false;
		if (
			node.join !== undefined &&
			node.join !== "all" &&
			node.join !== "any" &&
			node.join !== "settle" &&
			!(isFiniteNumber(node.join) && Number.isInteger(node.join) && node.join >= 1)
		) {
			return false;
		}
		if (node.cancelRest !== undefined && typeof node.cancelRest !== "boolean") return false;
		if (
			node.onFail !== undefined &&
			node.onFail !== "collect" &&
			node.onFail !== "cancel" &&
			node.onFail !== "drain"
		) {
			return false;
		}
	}
	if (!Array.isArray(raw.edges)) return false;
	for (const edge of raw.edges) {
		if (!isPlainObject(edge)) return false;
		if (typeof edge.from !== "string" || typeof edge.to !== "string") return false;
		if (typeof edge.when !== "string" || !VALID_OUTCOMES.has(edge.when)) return false;
		if (typeof edge.back !== "boolean") return false;
		if (edge.max !== undefined && !isFiniteNumber(edge.max)) return false;
		if (edge.extraMax !== undefined && !isFiniteNumber(edge.extraMax)) return false;
		if (edge.pipe !== undefined && typeof edge.pipe !== "string") return false;
		if (edge.ref !== undefined && typeof edge.ref !== "string") return false;
		if (edge.failFast !== undefined && typeof edge.failFast !== "boolean") return false;
		if (edge.drain !== undefined && typeof edge.drain !== "boolean") return false;
		if (edge.loopGroup !== undefined && typeof edge.loopGroup !== "string") return false;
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
	if (raw.enteredSettlementAt !== undefined && !isFiniteNumber(raw.enteredSettlementAt)) return false;
	if (raw.loopRuns !== undefined && (!isFiniteNumber(raw.loopRuns) || raw.loopRuns < 0)) return false;
	if (
		raw.roundsHistory !== undefined &&
		(!Array.isArray(raw.roundsHistory) || !raw.roundsHistory.every(isValidRoundArchive))
	) {
		return false;
	}
	if (raw.topology !== undefined && !isValidArchivedTopology(raw.topology)) return false;
	return true;
}

interface CachedWorkflowHistory {
	ino: number;
	size: number;
	mtimeMs: number;
	ctimeMs: number;
	committedOffset: number;
	records: GraphWorkflowHistoryRecord[];
	byId: Map<string, GraphWorkflowHistoryRecord>;
	identityKeys: Set<string>;
}

const WF_HISTORY_CACHE_MAX_FILES = 16;
const EMPTY_WF_HISTORY_ENTRY: CachedWorkflowHistory = {
	ino: -1,
	size: 0,
	mtimeMs: 0,
	ctimeMs: 0,
	committedOffset: 0,
	records: [],
	byId: new Map(),
	identityKeys: new Set(),
};

/**
 * Per-file `(ino, size, mtimeMs, ctimeMs)` + incremental byte-offset hash cache for `logs/workflow-history.jsonl`.
 * - Unchanged file: O(1) memory lookup (0 disk I/O).
 * - Monotonic append on same inode: reads only newly appended bytes `[committedOffset, size)` and updates `byId` / `identityKeys`.
 * - Compaction / atomic replace / truncation / same-size rewrite: falls back to one full scan and rebuilds the hash map.
 */
const workflowHistoryCache = new Map<string, CachedWorkflowHistory>();

function parseHistoryLines(text: string): GraphWorkflowHistoryRecord[] {
	const out: GraphWorkflowHistoryRecord[] = [];
	if (!text) return out;
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (isWorkflowHistoryRecord(parsed)) out.push(parsed);
		} catch {
			// Ignore corrupt or incomplete JSONL lines.
		}
	}
	return out;
}

function tryIncrementalWorkflowHistoryRead(
	filePath: string,
	cached: CachedWorkflowHistory,
): CachedWorkflowHistory | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
		const st = fstatSync(fd);
		if (!st.isFile() || st.ino !== cached.ino || st.size < cached.committedOffset || st.size <= cached.size) {
			return undefined;
		}
		const len = st.size - cached.committedOffset;
		if (len <= 0) {
			return { ...cached, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs };
		}
		const buf = Buffer.allocUnsafe(len);
		let totalRead = 0;
		while (totalRead < len) {
			const n = readSync(fd, buf, totalRead, len - totalRead, cached.committedOffset + totalRead);
			if (n <= 0) break;
			totalRead += n;
		}
		if (totalRead !== len) return undefined;
		const lastNl = buf.lastIndexOf(0x0a);
		const committedLen = lastNl >= 0 ? lastNl + 1 : 0;
		const trailingText = committedLen < buf.length ? buf.subarray(committedLen).toString("utf8") : "";
		// If the file ends with an unterminated non-empty line, fall back to a full read so a later append never duplicates it.
		if (trailingText.trim().length > 0) return undefined;
		const committedText = committedLen > 0 ? buf.subarray(0, committedLen).toString("utf8") : "";
		const committedNew = parseHistoryLines(committedText);

		if (committedNew.length === 0) {
			return {
				...cached,
				size: st.size,
				mtimeMs: st.mtimeMs,
				ctimeMs: st.ctimeMs,
				committedOffset: cached.committedOffset + committedLen,
			};
		}

		// Clone arrays/maps when appending so earlier snapshots held by readers (e.g. view memoization) stay immutable.
		const nextRecords = [...cached.records, ...committedNew];
		const nextById = new Map(cached.byId);
		const nextKeys = new Set(cached.identityKeys);
		for (const rec of committedNew) {
			nextById.set(rec.id, rec);
			nextKeys.add(archiveRecordIdentity(rec));
		}

		return {
			ino: st.ino,
			size: st.size,
			mtimeMs: st.mtimeMs,
			ctimeMs: st.ctimeMs,
			committedOffset: cached.committedOffset + committedLen,
			records: nextRecords,
			byId: nextById,
			identityKeys: nextKeys,
		};
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// ignore
			}
		}
	}
}

function loadWorkflowHistoryCache(filePath: string): CachedWorkflowHistory {
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(filePath);
	} catch {
		workflowHistoryCache.delete(filePath);
		return EMPTY_WF_HISTORY_ENTRY;
	}
	if (!st.isFile()) {
		workflowHistoryCache.delete(filePath);
		return EMPTY_WF_HISTORY_ENTRY;
	}
	const cached = workflowHistoryCache.get(filePath);
	if (
		cached &&
		cached.ino === st.ino &&
		cached.size === st.size &&
		cached.mtimeMs === st.mtimeMs &&
		cached.ctimeMs === st.ctimeMs
	) {
		return cached;
	}
	if (cached && cached.ino === st.ino && cached.committedOffset >= 0 && st.size > cached.size && st.size >= cached.committedOffset) {
		const incremental = tryIncrementalWorkflowHistoryRead(filePath, cached);
		if (incremental) {
			workflowHistoryCache.set(filePath, incremental);
			return incremental;
		}
	}

	const read = readRegularFileDetailedSync(filePath);
	if (!read.ok) {
		workflowHistoryCache.delete(filePath);
		return EMPTY_WF_HISTORY_ENTRY;
	}
	const records = parseHistoryLines(read.text);
	const byId = new Map<string, GraphWorkflowHistoryRecord>();
	const identityKeys = new Set<string>();
	for (const rec of records) {
		byId.set(rec.id, rec);
		identityKeys.add(archiveRecordIdentity(rec));
	}
	const lastNl = read.bytes.lastIndexOf(0x0a);
	const committedOffset = read.bytes.length === 0 || lastNl === read.bytes.length - 1 ? read.bytes.length : -1;
	let cacheable = false;
	try {
		const freshSt = statSync(filePath);
		cacheable =
			freshSt.isFile() &&
			freshSt.ino === st.ino &&
			freshSt.size === read.bytes.length &&
			freshSt.mtimeMs === st.mtimeMs &&
			freshSt.ctimeMs === st.ctimeMs;
	} catch {
		cacheable = false;
	}
	const entry: CachedWorkflowHistory = {
		ino: st.ino,
		size: read.bytes.length,
		mtimeMs: st.mtimeMs,
		ctimeMs: st.ctimeMs,
		committedOffset,
		records,
		byId,
		identityKeys,
	};
	if (cacheable) {
		if (workflowHistoryCache.size >= WF_HISTORY_CACHE_MAX_FILES && !workflowHistoryCache.has(filePath)) {
			const oldestKey = workflowHistoryCache.keys().next().value;
			if (oldestKey !== undefined) workflowHistoryCache.delete(oldestKey);
		}
		workflowHistoryCache.set(filePath, entry);
	} else {
		workflowHistoryCache.delete(filePath);
	}
	return entry;
}

export function readWorkflowHistory(paths: Pick<OrdonPaths, "workflowHistory">): GraphWorkflowHistoryRecord[] {
	return [...loadWorkflowHistoryCache(paths.workflowHistory).records];
}

/** O(1) cached `wfId -> GraphWorkflowHistoryRecord` hash map (incrementally updated on append, rebuilt on compaction). */
export function readWorkflowHistoryMap(
	paths: Pick<OrdonPaths, "workflowHistory">,
): ReadonlyMap<string, GraphWorkflowHistoryRecord> {
	return loadWorkflowHistoryCache(paths.workflowHistory).byId;
}

/** O(1) cached archived workflow lookup by `wfId`. */
export function lookupWorkflowHistoryById(
	paths: Pick<OrdonPaths, "workflowHistory">,
	wfId: string,
): GraphWorkflowHistoryRecord | undefined {
	return loadWorkflowHistoryCache(paths.workflowHistory).byId.get(wfId);
}

/**
 * Read-only, stat-cached reader of the live ledger and the archive for display surfaces (`/ordon view`):
 * each file is re-parsed only when its `mtimeMs`/`size` changes, so a 20fps render loop never re-reads unchanged JSON.
 * Corrupt ledgers degrade to an empty list (non-strict read); never writes.
 */
export function createWorkflowViewReader(
	paths: Pick<OrdonPaths, "workflows" | "workflowHistory">,
): () => { live: GraphWorkflowRecord[]; history: GraphWorkflowHistoryRecord[]; fault?: WorkflowLedgerCorruptError } {
	const stamp = (file: string): string => {
		try {
			const st = statSync(file);
			return `${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
		} catch {
			return "missing";
		}
	};
	let liveStamp = "";
	let live: GraphWorkflowRecord[] = [];
	let fault: WorkflowLedgerCorruptError | undefined;
	return () => {
		const ls = stamp(paths.workflows);
		if (ls !== liveStamp) {
			liveStamp = ls;
			if (ls === "missing") {
				live = [];
				fault = undefined;
			} else {
				const read = readWorkflowLedgerDegraded(paths);
				live = Object.values(read.ledger.workflows);
				fault = read.ok ? undefined : read.fault;
			}
		}
		// Reuse the immutable cached `records` reference directly so `viewWorkflowsCache` hits across unchanged frames.
		const history = loadWorkflowHistoryCache(paths.workflowHistory).records;
		return fault ? { live, history, fault } : { live, history };
	};
}
