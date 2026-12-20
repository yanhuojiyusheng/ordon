/**
 * Unified Workflow Graph Execution Engine (`nodes + edges`).
 *
 * Every workflow is a directed control-flow graph that starts at `owner` (Boss or a sitting manager)
 * and returns to `owner`. Tokens travel along edges:
 * - Agent nodes dispatch tasks to individuals, pools, or department managers. Write agents fire their
 *   outgoing edges on delivery and stay `pending_review` until the owner settles them; read-only
 *   agents emit `pass` / `fail` and auto-close.
 * - Run nodes execute 0-token shell commands in the worktree inherited from the nearest upstream write
 *   node (or the owner checkout) and emit `pass` / `fail`.
 * - Owner checkpoints pause the graph and wake the owner; `workflow({ action: "resume" })` continues.
 *
 * Joins wait for every forward incoming edge (null `skipped` tokens prevent diamond deadlocks), back-edges
 * re-enter loops (in-place `rework_task` for an unmerged write node, a fresh task otherwise), forward
 * activation of a write node waits for upstream write nodes to merge, unhandled `fail` blocks the node,
 * unhandled `pass` returns to owner, and a single consolidated card is emitted whenever the graph goes
 * quiescent. The engine never merges: `finish_task({ merge: true })` keeps that authority.
 */

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { appendCrashLog } from "../project/crash-log.js";
import type { ContextMode } from "../rack/rack-protocol.js";
import { authorize, checkBossDirectCommandGate, locate } from "../team/authz.js";
import { departmentBy } from "../team/department.js";
import { resolvePoolInScope } from "../team/pool.js";
import { findMember } from "../team/team.js";
import type { Member, Team } from "../team/types.js";
import type { WorkflowToolParams } from "../tools/workflow-schema.js";
import type { AcceptanceCheckResult } from "./acceptance.js";
import { resolveTaskDeliveryWorktree } from "./acceptance-pipeline.js";
import { type AcceptanceRunner, computeIntegrationDrift, runIntegrationCandidateChecks } from "./acceptance-runner.js";
import type { WriteScopeEntry } from "./brief.js";
import { type DeliverableVerdict, resolveReviewVerdict } from "./deliverable.js";
import {
	checkpointBranches,
	compileWorkflowGraph,
	END_BRANCH,
	edgeMatchesOutcome,
	type GraphEdge,
	type GraphEdgeState,
	type GraphEdgeToken,
	type GraphNodeRecord,
	type GraphWorkflowHistoryRecord,
	type GraphWorkflowRecord,
	isTerminalNodeState,
	isVerdictNode,
	isWorkflowQuiescent,
	isWriteNode,
	loopBody,
	OWNER_NODE,
} from "./graph-model.js";
import { renderWorkflowGraph } from "./graph-render.js";
import { appendWorkflowHistory, mutateWorkflowLedger, readWorkflowLedger } from "./graph-store.js";
import { clipText, makeTaskId, redactCommandSecrets } from "./report.js";
import type { ReceiptDelivery, ReceiptMeta } from "./runtime-delivery.js";
import type { AssignedTaskRecord, FinishTaskResult, ReworkTaskResult, RuntimeHost, TalkResult } from "./runtime-types.js";
import { readTaskHistory, type TaskHistoryRecord } from "./task-history.js";
import { resolveTaskLineageForHost } from "./tasks/dispatch.js";
import { formatDeliverWorktreeDiffDetailed, isDepartmentWorktree, isScratchWorktree } from "./worktree.js";

const MAX_UPSTREAM_SUMMARY_CHARS = 400;
const MAX_UPSTREAM_FULL_CHARS = 4_000;
const MAX_WORKFLOW_NAME_CHARS = 48;

export interface WorkflowActionResult {
	ok: boolean;
	workflowId?: string;
	action: WorkflowToolParams["action"];
	message: string;
}

export interface WorkflowEngineHooks {
	readonly acceptanceRunner: AcceptanceRunner;
	dispatchWorkflowTask(options: {
		taskId?: string;
		actor: string;
		target: string;
		goal: string;
		title?: string;
		context?: string;
		files?: string[];
		writeScope?: WriteScopeEntry[];
		readOnly?: boolean;
		isolate?: boolean;
		contextMode?: ContextMode;
		independent?: boolean;
		parentTaskId?: string;
		workflowId: string;
		workflowNodeId: string;
		workflowNodeKind: "work" | "eval";
		excludeTargets?: string[];
		skipLegacyAcceptance: true;
	}): Promise<TalkResult>;
	reworkTask(from: string, taskId: string, text: string, options?: { automated?: boolean }): Promise<ReworkTaskResult>;
	finishTask(
		actor: string,
		taskId: string,
		outcome: "done" | "cancelled",
		options?: { summary?: string; merge?: boolean },
	): Promise<FinishTaskResult>;
	announceToBoss(text: string, urgent: boolean, meta?: ReceiptMeta): boolean;
	deliverReceipt(route: string, text: string, meta?: ReceiptMeta): ReceiptDelivery;
	onChange(): void;
}

export interface WorkflowDeliveryInput {
	taskId: string;
	workflowId: string;
	workflowNodeId: string;
	sender: Member;
	senderLabel: string;
	deliverableVersion: number;
	summary: string;
	body: string;
	deliverablePath?: string;
	explicitVerdict?: DeliverableVerdict;
}

export interface WorkflowDeliveryOutcome {
	suppressDefaultReceipt: boolean;
}

/** Side effects collected under the ledger lock and executed after it is released. */
interface Effects {
	dispatch: Array<{ nodeId: string; mode: "fresh" | "rework"; feedback?: string }>;
	runs: string[];
	abortRuns: string[];
	blocked: Array<{ nodeId: string; reason: string }>;
}

const newEffects = (): Effects => ({ dispatch: [], runs: [], abortRuns: [], blocked: [] });

interface EngineCtx {
	host: RuntimeHost;
	historyMap: Map<string, TaskHistoryRecord>;
	now: number;
}


function makeWorkflowId(): string {
	return `wf-${randomBytes(4).toString("hex")}`;
}

const runKey = (wfId: string, nodeId: string): string => `wf:${wfId}:${nodeId}`;

function edgeState(wf: GraphWorkflowRecord, e: GraphEdge): GraphEdgeState {
	let st = wf.edgeStates[e.id];
	if (!st) {
		st = { token: "none", runs: 0 };
		wf.edgeStates[e.id] = st;
	}
	return st;
}

// ---------------------------------------------------------------------------
// Scope & lookups
// ---------------------------------------------------------------------------

function resolveActorScope(
	team: Team,
	actor: string,
): { ok: true; owner: string; ownerDepartment: string } | { ok: false; message: string } {
	if (actor === "boss") return { ok: true, owner: "boss", ownerDepartment: "" };
	const loc = locate(team, actor);
	if (!loc) return { ok: false, message: `Refused: actor "${actor}" is not on the team roster.` };
	const verdict = authorize(team, { from: actor, action: "workflow", department: loc.department ?? "" });
	if (!verdict.ok) return { ok: false, message: verdict.reason ?? "workflow action refused" };
	return { ok: true, owner: loc.name, ownerDepartment: loc.department ?? "" };
}

function resolveTargetInScope(
	team: Team,
	actor: string,
	ownerDepartment: string,
	rawTarget: string,
): { ok: true; canonical: string; readOnlyRole: boolean } | { ok: false; message: string } {
	const trimmed = rawTarget.trim();
	if (!trimmed) return { ok: false, message: "Workflow node target must be non-empty." };
	const pool = resolvePoolInScope(team, trimmed, ownerDepartment);
	if (pool) return { ok: true, canonical: pool.name, readOnlyRole: pool.role === "reviewer" };
	const member = findMember(team, trimmed);
	if (!member) {
		return {
			ok: false,
			message: `Workflow target "${trimmed}" not found (must be an in-scope member, sub-department manager, or pool).`,
		};
	}
	const auth = authorize(team, { from: actor, action: "create_task", target: member.name });
	if (!auth.ok) return { ok: false, message: auth.reason ?? `Cannot target "${trimmed}" from ${actor}.` };
	if (actor === "boss") {
		const gateReason = checkBossDirectCommandGate(team, member.name, "create_task");
		if (gateReason) return { ok: false, message: gateReason };
	}
	return { ok: true, canonical: member.name, readOnlyRole: member.role === "reviewer" || member.role === "explorer" };
}

function buildHistoryMap(host: RuntimeHost): Map<string, TaskHistoryRecord> {
	const map = new Map<string, TaskHistoryRecord>();
	for (const rec of readTaskHistory(host.paths)) map.set(rec.taskId, rec);
	return map;
}

function lookupExternalTask(
	host: RuntimeHost,
	taskId: string,
	historyMap: Map<string, TaskHistoryRecord>,
): { live?: AssignedTaskRecord; history?: TaskHistoryRecord } {
	const live = host.assignedTasks.get(taskId);
	if (live) return { live };
	const history = historyMap.get(taskId);
	return history ? { history } : {};
}

function verdictMatches(when: string, verdict: string | undefined): boolean {
	if (when === "always") return true;
	if (when === "pass") return verdict !== "fail";
	if (when === "fail") return verdict === "fail";
	return false;
}

function evaluateExternalEdge(ctx: EngineCtx, e: GraphEdge): GraphEdgeToken {
	const ext = lookupExternalTask(ctx.host, e.from, ctx.historyMap);
	if (ext.live) {
		if (ext.live.state === "pending_review" && ext.live.reportedDone === true) {
			return verdictMatches(e.when, ext.live.deliverableVerdict) ? "fired" : "skipped";
		}
		return "none";
	}
	if (ext.history) {
		if (ext.history.outcome !== "done") return "skipped";
		return verdictMatches(e.when, undefined) ? "fired" : "skipped";
	}
	return "skipped";
}

function hasPendingExternal(host: RuntimeHost, wf: GraphWorkflowRecord): boolean {
	return wf.edges.some(
		(e) =>
			e.from !== OWNER_NODE &&
			!wf.nodes[e.from] &&
			(wf.edgeStates[e.id]?.token ?? "none") === "none" &&
			(host.pending.has(e.from) || host.assignedTasks.has(e.from)),
	);
}

/** Nearest upstream write task along fired forward edges (worktree / subject inheritance). */
function findSubject(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
	nodeId: string,
): { taskId: string; nodeId?: string; member?: string } | undefined {
	const seen = new Set<string>([nodeId]);
	const queue = [nodeId];
	while (queue.length) {
		const cur = queue.shift()!;
		for (const e of wf.edges) {
			if (e.to !== cur || e.back || e.from === OWNER_NODE) continue;
			if (wf.edgeStates[e.id]?.token !== "fired") continue;
			const up = wf.nodes[e.from];
			if (!up) {
				const live = host.assignedTasks.get(e.from);
				if (live && !live.readOnly && live.run?.readOnly !== true) return { taskId: e.from, member: live.target };
				continue;
			}
			if (isWriteNode(up) && up.taskId) {
				return { taskId: up.taskId, nodeId: up.id, ...(up.assignedMember ? { member: up.assignedMember } : {}) };
			}
			if (!seen.has(up.id)) {
				seen.add(up.id);
				queue.push(up.id);
			}
		}
	}
	return undefined;
}

function hasIsolatedTaskWorktree(host: RuntimeHost, taskId: string | undefined): boolean {
	if (!taskId) return false;
	const wt = host.worktreeOf(taskId);
	return Boolean(wt && !isDepartmentWorktree(wt) && !isScratchWorktree(wt) && existsSync(wt.path));
}

/** Upstream write tasks (along fired forward edges) that must merge before `nodeId` (a write node) may start fresh. */
function mergeHolds(host: RuntimeHost, wf: GraphWorkflowRecord, nodeId: string): string[] {
	const holds: string[] = [];
	const seen = new Set<string>([nodeId]);
	const stack = [nodeId];
	while (stack.length) {
		const cur = stack.pop()!;
		for (const e of wf.edges) {
			if (e.to !== cur || e.back || e.from === OWNER_NODE) continue;
			if (wf.edgeStates[e.id]?.token !== "fired") continue;
			const up = wf.nodes[e.from];
			if (!up) {
				const live = host.assignedTasks.get(e.from);
				if (hasIsolatedTaskWorktree(host, e.from) && (!live || live.state === "pending_review")) holds.push(e.from);
				continue;
			}
			if (seen.has(up.id)) continue;
			seen.add(up.id);
			if (isWriteNode(up)) {
				if (up.taskId && up.state !== "merged" && hasIsolatedTaskWorktree(host, up.taskId)) {
					const liveState = host.assignedTasks.get(up.taskId)?.state;
					if (liveState === "pending_review" || up.state === "done") {
						holds.push(`${up.id} (${up.taskId})`);
					}
				}
				continue;
			}
			stack.push(up.id);
		}
	}
	return holds;
}

// ---------------------------------------------------------------------------
// Token routing (synchronous, inside the ledger lock)
// ---------------------------------------------------------------------------

function clearRoundOutcome(node: GraphNodeRecord): void {
	delete node.verdict;
	delete node.branch;
	delete node.blockReason;
	delete node.holdReason;
}

/** Activate a node whose join is satisfied (or that a back-edge re-entered). Returns false when held. */
function activateNode(ctx: EngineCtx, wf: GraphWorkflowRecord, node: GraphNodeRecord, fx: Effects, feedback?: string): boolean {
	const bump = (): void => {
		node.activations += 1;
		node.updatedAt = ctx.now;
		wf.activitySeq += 1;
		clearRoundOutcome(node);
	};
	if (node.kind === "owner") {
		bump();
		node.state = "paused";
		return true;
	}
	if (node.kind === "run") {
		bump();
		node.state = "running";
		fx.runs.push(node.id);
		return true;
	}
	const liveTask = node.taskId ? ctx.host.assignedTasks.get(node.taskId) : undefined;
	if (liveTask && (liveTask.state === "active" || liveTask.state === "queued")) {
		const reason = `waits for ${liveTask.state} task ${node.taskId} to finish`;
		if (node.holdReason !== reason) {
			node.holdReason = reason;
			node.updatedAt = ctx.now;
		}
		return false;
	}
	if (!node.readOnly && node.taskId && liveTask?.state === "pending_review") {
		bump();
		node.state = "running";
		fx.dispatch.push({ nodeId: node.id, mode: "rework", ...(feedback ? { feedback } : {}) });
		return true;
	}
	if (!node.readOnly) {
		const holds = mergeHolds(ctx.host, wf, node.id);
		if (holds.length) {
			const reason = `waits for merge of ${holds.join(", ")}`;
			if (node.holdReason !== reason) {
				node.holdReason = reason;
				node.updatedAt = ctx.now;
			}
			return false;
		}
	}
	if (node.taskId) {
		node.historyTaskIds = [...(node.historyTaskIds ?? []), node.taskId];
		delete node.taskId;
		delete node.assignedMember;
	}
	bump();
	node.state = "running";
	fx.dispatch.push({ nodeId: node.id, mode: "fresh", ...(feedback ? { feedback } : {}) });
	return true;
}

/** Re-enter the loop closed by `back` (body = nodes on forward paths from its target to its source). */
function reenterLoop(ctx: EngineCtx, wf: GraphWorkflowRecord, back: GraphEdge, fx: Effects, feedback: string): void {
	const body = loopBody(wf, back.to, back.from);
	for (const id of body) {
		const n = wf.nodes[id];
		if (!n || id === back.to) continue;
		if (n.state === "running") {
			if (n.kind !== "run") continue;
			fx.abortRuns.push(id);
		}
		n.state = "waiting";
		clearRoundOutcome(n);
		n.updatedAt = ctx.now;
	}
	for (const e of wf.edges) {
		if (e.id === back.id) continue;
		if (e.back) {
			if (body.has(e.from) && body.has(e.to)) edgeState(wf, e).runs = 0;
			continue;
		}
		if (body.has(e.from)) edgeState(wf, e).token = "none";
	}
	const target = wf.nodes[back.to] as GraphNodeRecord | undefined;
	if (!target) return;
	if (target.state === "running" && target.kind !== "run") return;
	if (target.state === "running") fx.abortRuns.push(target.id);
	target.state = "waiting";
	target.enteredVia = back.id;
	activateNode(ctx, wf, target, fx, feedback);
}

/**
 * Route a completed node's outgoing edges based on its recorded outcome (`verdict` / `branch`).
 * Back-edges take precedence (loop re-entry); unhandled `fail` on a pass/fail node blocks it.
 */
function routeCompletion(ctx: EngineCtx, wf: GraphWorkflowRecord, node: GraphNodeRecord, fx: Effects, failReason?: string): void {
	const outs = wf.edges.filter((e) => e.from === node.id);
	const matched = outs.filter((e) => edgeMatchesOutcome(e, node));
	const back = matched.find((e) => e.back);
	if (back) {
		const st = edgeState(wf, back);
		if (back.max !== undefined && st.runs >= back.max) {
			const reason = `loop limit reached on ${back.from} -> ${back.to} (${st.runs}/${back.max})${failReason ? `: ${failReason}` : ""}`;
			node.state = "blocked";
			node.blockReason = reason;
			fx.blocked.push({ nodeId: node.id, reason });
			return;
		}
		st.runs += 1;
		st.token = "fired";
		const bound = back.max !== undefined ? `${st.runs}/${back.max}` : `#${st.runs}`;
		const header = `[workflow ${wf.id} · loop ${back.from} → ${back.to} ${bound}]`;
		const detail = failReason ?? node.outputSummary ?? "";
		reenterLoop(ctx, wf, back, fx, `${header}\n${redactCommandSecrets(detail)}`.trim());
		return;
	}
	if (matched.length === 0 && isVerdictNode(node) && node.verdict === "fail") {
		const reason = failReason ?? `"${node.id}" returned fail and no outgoing edge handles fail`;
		node.state = "blocked";
		node.blockReason = reason;
		fx.blocked.push({ nodeId: node.id, reason });
		return;
	}
	for (const e of outs) {
		if (e.back) continue;
		const st = edgeState(wf, e);
		if (matched.includes(e)) {
			st.token = "fired";
			st.runs += 1;
		} else {
			st.token = "skipped";
		}
	}
}

function skipOutgoing(wf: GraphWorkflowRecord, nodeId: string): void {
	for (const e of wf.edges) {
		if (e.from !== nodeId || e.back) continue;
		const st = edgeState(wf, e);
		if (st.token === "none") st.token = "skipped";
	}
}

/** Advance joins to a fixed point: resolve external edges, skip all-null joins, activate satisfied ones. */
function advanceInLock(ctx: EngineCtx, wf: GraphWorkflowRecord, fx: Effects): boolean {
	let dirty = false;
	let changed = true;
	while (changed) {
		changed = false;
		for (const e of wf.edges) {
			if (e.from === OWNER_NODE || wf.nodes[e.from]) continue;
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
			const node = wf.nodes[id] as GraphNodeRecord | undefined;
			if (!node || node.state !== "waiting") continue;
			const fwdIn = wf.edges.filter((e) => e.to === id && !e.back);
			if (fwdIn.length === 0) continue;
			const tokens = fwdIn.map((e) => edgeState(wf, e).token);
			if (tokens.some((t) => t === "none")) continue;
			if (tokens.every((t) => t === "skipped")) {
				node.state = "skipped";
				delete node.holdReason;
				node.updatedAt = ctx.now;
				skipOutgoing(wf, id);
				changed = true;
				dirty = true;
				continue;
			}
			const prevHold = node.holdReason;
			// A held loop re-entry keeps its back-edge marker so the loop feedback is still piped once it starts.
			if (!prevHold) delete node.enteredVia;
			if (activateNode(ctx, wf, node, fx)) {
				changed = true;
				dirty = true;
			} else if (node.holdReason !== prevHold) {
				dirty = true;
			}
		}
	}
	if (dirty) wf.updatedAt = ctx.now;
	return dirty;
}

function isCompletedOutcomeState(node: GraphNodeRecord): boolean {
	return (
		node.state === "passed" ||
		node.state === "failed" ||
		node.state === "pending_review" ||
		node.state === "merged" ||
		node.state === "done"
	);
}

/** Initialize tokens for freshly added edges (owner edges fire; edges from completed nodes replay their outcome). */
function seedAddedEdges(wf: GraphWorkflowRecord, edgeIds: readonly string[]): void {
	const ids = new Set(edgeIds);
	for (const e of wf.edges) {
		if (!ids.has(e.id)) continue;
		const st = edgeState(wf, e);
		st.token = "none";
		st.runs = 0;
		if (e.back) continue;
		if (e.from === OWNER_NODE) {
			st.token = "fired";
			st.runs = 1;
			continue;
		}
		const from = wf.nodes[e.from];
		if (!from) continue;
		if (from.state === "skipped" || from.state === "cancelled") st.token = "skipped";
		else if (isCompletedOutcomeState(from)) st.token = edgeMatchesOutcome(e, from) ? "fired" : "skipped";
	}
}

// ---------------------------------------------------------------------------
// Context building (outside the lock)
// ---------------------------------------------------------------------------

function resolveAbsPath(host: RuntimeHost, rawPath: string | undefined): string | undefined {
	if (!rawPath?.trim()) return undefined;
	return isAbsolute(rawPath) ? rawPath : resolve(host.paths.projectRoot, rawPath);
}

function buildUpstreamPipeBlock(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
	node: GraphNodeRecord,
	historyMap: Map<string, TaskHistoryRecord>,
): string | undefined {
	const incoming = wf.edges.filter(
		(e) =>
			e.to === node.id &&
			e.from !== OWNER_NODE &&
			wf.edgeStates[e.id]?.token === "fired" &&
			(!e.back || e.id === node.enteredVia),
	);
	const entries: string[] = [];
	const seen = new Set<string>();
	for (const edge of incoming) {
		const mode = edge.pipe ?? node.pipe;
		if (mode === "none") continue;
		const key = `${edge.from}#${edge.ref ?? ""}`;
		if (seen.has(key)) continue;
		seen.add(key);

		const up = wf.nodes[edge.from];
		let label = edge.from;
		let verdictText = "";
		let summaryText = "";
		let absPath: string | undefined;
		if (up) {
			const who = up.assignedMember ? host.codenameOf(up.assignedMember) : up.target;
			const kindLabel = up.kind === "owner" ? "owner checkpoint" : up.kind;
			label = `${up.id} (${kindLabel}${who ? ` · ${who}` : ""}${up.taskId ? ` · ${up.taskId}` : ""})`;
			if (up.verdict) verdictText = ` · verdict=${up.verdict}`;
			if (up.branch) verdictText = ` · branch=${up.branch}`;
			summaryText = up.outputSummary?.trim() ?? "";
			absPath = resolveAbsPath(host, up.outputPath);
			if (!absPath && up.taskId) {
				const live = host.assignedTasks.get(up.taskId);
				absPath = resolveAbsPath(host, live?.deliverablePath ?? live?.reportPath);
			}
		} else {
			const ext = lookupExternalTask(host, edge.from, historyMap);
			if (ext.live) {
				label = `${ext.live.taskId} (${host.codenameOf(ext.live.target)})`;
				if (ext.live.deliverableVerdict) verdictText = ` · verdict=${ext.live.deliverableVerdict}`;
				summaryText = ext.live.lastReportText?.trim() ?? "";
				absPath = resolveAbsPath(host, ext.live.deliverablePath ?? ext.live.reportPath);
			} else if (ext.history) {
				label = `${ext.history.taskId} (${ext.history.targetLabel})`;
				summaryText = ext.history.summary?.trim() ?? "";
				absPath = resolveAbsPath(host, ext.history.deliverablePath ?? ext.history.reportPath);
			}
		}
		const refTag = edge.ref ? ` · ref #${edge.ref}` : "";
		const loopTag = edge.back ? " · loop feedback" : "";
		const lines = [`- ${label}${verdictText}${refTag}${loopTag}`];
		if (mode === "full" && absPath && existsSync(absPath)) {
			try {
				const raw = redactCommandSecrets(readFileSync(absPath, "utf8").trim());
				if (raw) lines.push(`  output:\n${clipText(raw, MAX_UPSTREAM_FULL_CHARS, "\n… [truncated]")}`);
			} catch {
				if (summaryText) lines.push(`  summary: ${clipText(redactCommandSecrets(summaryText), MAX_UPSTREAM_SUMMARY_CHARS, "…")}`);
			}
		} else if (summaryText) {
			lines.push(`  summary: ${clipText(redactCommandSecrets(summaryText), MAX_UPSTREAM_SUMMARY_CHARS, "…")}`);
		}
		if (absPath) lines.push(`  deliverable: ${absPath}`);
		entries.push(lines.join("\n"));
	}
	return entries.length ? `[UPSTREAM]\n${entries.join("\n")}` : undefined;
}

function buildSubjectBlock(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
	subject: { taskId: string; nodeId?: string; member?: string },
	files: string[],
): string {
	const subNode = subject.nodeId ? wf.nodes[subject.nodeId] : undefined;
	const live = host.assignedTasks.get(subject.taskId);
	const label = subNode ? `${subNode.id} (${subject.taskId})` : subject.taskId;
	const lines = [`[SUBJECT] ${label}`];
	const goal = subNode?.goal ?? live?.brief?.goal;
	if (goal) lines.push(`Goal: ${clipText(redactCommandSecrets(goal), 300, "…")}`);
	const delivery = resolveTaskDeliveryWorktree(host, subject.taskId, live?.target ?? subject.member);
	if (delivery.isolated && delivery.record?.path) {
		lines.push(`Worktree: ${delivery.record.path} (branch: ${delivery.record.branch})`);
		const diff = formatDeliverWorktreeDiffDetailed(delivery.record);
		if (diff?.text) lines.push(clipText(redactCommandSecrets(diff.text), 2_400, "\n… [diff truncated]"));
	}
	const deliverable = resolveAbsPath(host, subNode?.outputPath ?? live?.deliverablePath ?? live?.reportPath);
	if (deliverable) {
		lines.push(`Deliverable: ${deliverable}`);
		if (!files.includes(deliverable)) files.push(deliverable);
	}
	return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Cards
// ---------------------------------------------------------------------------

function describeForRender(host: RuntimeHost): (node: GraphNodeRecord) => string | undefined {
	return (node) => {
		const parts: string[] = [];
		if (node.assignedMember && node.assignedMember !== node.target) parts.push(`→ ${host.codenameOf(node.assignedMember)}`);
		const live = node.taskId ? host.assignedTasks.get(node.taskId) : undefined;
		if (live?.deliverableVersion) parts.push(`v${live.deliverableVersion}`);
		return parts.length ? parts.join(" ") : undefined;
	};
}

function renderGraph(host: RuntimeHost, wf: GraphWorkflowRecord): string {
	return renderWorkflowGraph(wf, { describe: describeForRender(host) });
}

function formatGateSummary(results: readonly AcceptanceCheckResult[]): string {
	return results
		.map((r) => `${r.ok ? "✓" : "✗"} ${clipText(redactCommandSecrets(r.command), 56, "…")} (${(r.durationMs / 1000).toFixed(1)}s)`)
		.join(" · ");
}

function settleLine(host: RuntimeHost, node: GraphNodeRecord): string {
	const taskId = node.taskId!;
	const live = host.assignedTasks.get(taskId);
	const who = node.assignedMember ? host.codenameOf(node.assignedMember) : (node.target ?? "");
	const parts = [`- ${node.id} · ${taskId}${who ? ` · ${who}` : ""}${live?.deliverableVersion ? ` · v${live.deliverableVersion}` : ""}`];
	const wt = host.worktreeOf(taskId);
	if (wt && !isDepartmentWorktree(wt)) {
		const diff = formatDeliverWorktreeDiffDetailed(wt);
		if (diff?.stat) parts.push(`Diff ${diff.stat.files} file(s) +${diff.stat.added}/-${diff.stat.deleted}`);
		const delivery = resolveTaskDeliveryWorktree(host, taskId, node.assignedMember);
		const drift = computeIntegrationDrift({
			worktreePath: wt.path,
			targetDir: delivery.targetDir,
			...(delivery.baseBranch ? { baseBranch: delivery.baseBranch } : {}),
			...(diff?.touchedFiles ? { taskFiles: diff.touchedFiles } : {}),
		});
		parts.push(
			drift.overlappingFiles.length
				? `Drift: OVERLAP (${drift.overlappingFiles.slice(0, 4).join(", ")})`
				: drift.diverged
					? `Drift: base ahead ${drift.aheadCommits}`
					: "Drift: none",
		);
	}
	if (node.outputSummary) parts.push(clipText(redactCommandSecrets(node.outputSummary), 140, "…"));
	return parts.join(" · ");
}

/** Consolidated quiescence card: paused checkpoints, delivered write tasks to settle, outputs, holds, blocks. */
function formatQuiescentBody(host: RuntimeHost, wf: GraphWorkflowRecord): { heading: string; body: string[] } {
	const nodes = wf.nodeOrder.map((id) => wf.nodes[id]).filter((n): n is GraphNodeRecord => Boolean(n));
	const paused = nodes.filter((n) => n.state === "paused");
	const settle = nodes.filter((n) => n.state === "pending_review" && n.taskId && host.assignedTasks.has(n.taskId));
	const held = nodes.filter((n) => n.state === "waiting" && n.holdReason);
	const blocked = nodes.filter((n) => n.state === "blocked");
	const outputs = nodes.filter(
		(n) => n.kind !== "owner" && (n.state === "passed" || n.state === "failed") && (n.outputSummary || n.outputPath),
	);
	const heading = paused.length ? "[WORKFLOW CHECKPOINT]" : "[WORKFLOW READY]";
	const body: string[] = [];
	for (const p of paused) {
		const branches = checkpointBranches(wf, p.id);
		const choice = branches.length ? `branch: ${[...branches, END_BRANCH].map((b) => `"${b}"`).join(" | ")}` : `branch?: "${END_BRANCH}"`;
		body.push(`Paused: ${p.id}${p.goal ? ` — ${clipText(redactCommandSecrets(p.goal), 120, "…")}` : ""}`);
		body.push(`  → workflow({ action: "resume", workflowId: "${wf.id}", nodeId: "${p.id}", ${choice}, note? })`);
	}
	if (settle.length) {
		body.push("Delivered (awaiting settlement):");
		for (const n of settle) body.push(settleLine(host, n));
	}
	if (outputs.length) {
		body.push("Outputs:");
		for (const n of outputs.slice(0, 8)) {
			const path = n.outputPath ? ` · ${isAbsolute(n.outputPath) ? relative(host.paths.projectRoot, n.outputPath) : n.outputPath}` : "";
			const gate = n.kind === "run" && n.gateResults?.length ? formatGateSummary(n.gateResults) : clipText(redactCommandSecrets(n.outputSummary ?? ""), 160, "…");
			body.push(`- ${n.id} (${n.verdict ?? n.state}): ${gate}${path}`);
		}
	}
	for (const h of held) body.push(`Held: ${h.id} ${h.holdReason}`);
	for (const b of blocked) body.push(`Blocked: ${b.id} — ${clipText(redactCommandSecrets(b.blockReason ?? ""), 160, "…")}`);
	const settleIds = settle.map((n) => n.taskId!);
	if (settleIds.length === 1) {
		const wt = host.worktreeOf(settleIds[0]!);
		body.push(`[next] finish_task({ taskId: "${settleIds[0]}"${wt && !isDepartmentWorktree(wt) ? ", merge: true" : ""} }) | rework_task`);
	} else if (settleIds.length > 1) {
		body.push(`[next] finish_task({ taskIds: ${JSON.stringify(settleIds)}, merge: true }) | rework_task`);
	}
	return { heading, body };
}

function formatBlockedCard(host: RuntimeHost, wf: GraphWorkflowRecord, node: GraphNodeRecord, reason: string): string {
	const lines = [`[WORKFLOW BLOCKED] ${wf.id}${wf.name ? ` · ${wf.name}` : ""} · node "${node.id}" (${node.kind})`];
	const subject = findSubject(host, wf, node.id);
	if (subject) {
		const who = subject.member ? ` · ${host.codenameOf(subject.member)}` : "";
		lines.push(`Subject: ${subject.nodeId ?? subject.taskId} (${subject.taskId}${who})`);
	} else if (node.taskId) {
		lines.push(`Task: ${node.taskId}${node.assignedMember ? ` · ${host.codenameOf(node.assignedMember)}` : ""}`);
	}
	lines.push(`Reason: ${clipText(redactCommandSecrets(reason), 500, "…")}`);
	if (node.gateResults?.length) {
		lines.push(`Run: ${formatGateSummary(node.gateResults)}`);
		const failed = node.gateResults.find((r) => !r.ok);
		if (failed?.errorSnippet) lines.push(`Error: ${clipText(redactCommandSecrets(failed.errorSnippet), 320, "…")}`);
	}
	lines.push(
		`[next] workflow({ action: "retry", workflowId: "${wf.id}", nodeIds: ["${node.id}"], resetRounds: true }) | rework_task | workflow({ action: "cancel", workflowId: "${wf.id}" })`,
	);
	return lines.join("\n");
}

function notifyWorkflowOwner(
	host: RuntimeHost,
	hooks: Pick<WorkflowEngineHooks, "announceToBoss" | "deliverReceipt">,
	wf: GraphWorkflowRecord,
	text: string,
	options: { urgent: boolean; eventType: "delivery" | "blocker"; taskId?: string },
): void {
	if (wf.owner === "boss") {
		hooks.announceToBoss(text, options.urgent, {
			...(options.taskId ? { taskId: options.taskId } : {}),
			settlesTask: true,
			deferrable: !options.urgent,
			eventType: options.eventType,
		});
		return;
	}
	let route = wf.owner;
	if (wf.ownerDepartment) {
		const dept = departmentBy(host.team, wf.ownerDepartment);
		if (dept?.manager && host.team.members[dept.manager] && !host.stoppingMembers.has(dept.manager)) route = dept.manager;
	}
	hooks.deliverReceipt(route, text, {
		...(options.taskId ? { taskId: options.taskId } : {}),
		department: wf.ownerDepartment || undefined,
		urgent: options.urgent,
		settlesTask: true,
		deferrable: !options.urgent,
		eventType: options.eventType,
	});
}

function archiveWorkflow(host: RuntimeHost, wf: GraphWorkflowRecord, status: "completed" | "cancelled", reason?: string): void {
	const record: GraphWorkflowHistoryRecord = {
		version: 2,
		id: wf.id,
		...(wf.name ? { name: wf.name } : {}),
		owner: wf.owner,
		ownerDepartment: wf.ownerDepartment,
		...(wf.parentTaskId ? { parentTaskId: wf.parentTaskId } : {}),
		status,
		nodeCount: wf.nodeOrder.length,
		edgeCount: wf.edges.length,
		createdAt: wf.createdAt,
		finishedAt: Date.now(),
		...(reason ? { reason } : {}),
		nodeSummary: wf.nodeOrder
			.map((id) => wf.nodes[id])
			.filter((n): n is GraphNodeRecord => Boolean(n))
			.map((n) => ({
				id: n.id,
				kind: n.kind,
				state: n.state,
				...(n.taskId ? { taskId: n.taskId } : {}),
				...(n.historyTaskIds?.length ? { historyTaskIds: n.historyTaskIds } : {}),
				...(n.verdict ? { verdict: n.verdict } : {}),
				activations: n.activations,
			})),
	};
	appendWorkflowHistory(host.paths, record);
	mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		if (ledger.workflows[wf.id]) {
			delete ledger.workflows[wf.id];
			markDirty();
		}
	});
}

// ---------------------------------------------------------------------------
// Effect execution (outside the lock)
// ---------------------------------------------------------------------------

function isBlockableNodeState(state: GraphNodeRecord["state"]): boolean {
	return state === "waiting" || state === "running" || state === "pending_review" || state === "paused";
}

/**
 * Mark a node blocked only while its workflow is still active and the node is in a blockable
 * non-terminal state. Stale async failures (after cancellation/completion) are ignored silently.
 */
function markBlocked(
	host: RuntimeHost,
	wfId: string,
	nodeId: string,
	reason: string,
	clearPreallocatedTaskId?: string,
): boolean {
	return mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		const wf = ledger.workflows[wfId];
		const node = wf?.nodes[nodeId];
		if (!wf || wf.status !== "active" || !node || !isBlockableNodeState(node.state)) return false;
		if (clearPreallocatedTaskId && node.taskId === clearPreallocatedTaskId) {
			delete node.taskId;
		}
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

function warnStrandedDispatchTask(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	wf: GraphWorkflowRecord,
	nodeId: string,
	taskId: string,
	detail: string,
	error?: unknown,
): void {
	const message = redactCommandSecrets(detail);
	const summary = `workflow ${wf.id} node "${nodeId}": failed to cancel stranded dispatch task ${taskId}: ${message}`;
	appendCrashLog({
		source: "workflow-dispatch",
		cwd: host.cwd,
		summary,
		detail: message,
		...(error !== undefined ? { error } : {}),
	});
	try {
		notifyWorkflowOwner(host, hooks, wf, `[Workflow: ${wf.id}] Warning: ${summary}`, {
			urgent: true,
			eventType: "blocker",
		});
	} catch {
		// Best-effort owner warning: the crash log above already recorded the failure.
	}
}

/** Cancel a task created by an in-flight dispatch that lost its workflow/node binding while awaiting dispatch. */
async function cancelStrandedDispatchTask(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	wf: GraphWorkflowRecord,
	nodeId: string,
	taskId: string,
): Promise<void> {
	if (!isTaskLive(host, taskId)) return;
	const summary = `Cancelled: workflow ${wf.id} node "${nodeId}" was cancelled or rebound while its dispatch was in flight.`;
	let failure: string | undefined;
	let thrown: unknown;
	try {
		const res = await hooks.finishTask(wf.owner, taskId, "cancelled", { summary });
		if (res.ok) return;
		failure = res.message;
	} catch (error) {
		thrown = error;
		failure = error instanceof Error ? error.message : String(error);
	}
	// Idempotent: when another path already settled the task, the refusal is expected and leaves no orphan.
	if (!isTaskLive(host, taskId)) return;
	warnStrandedDispatchTask(host, hooks, wf, nodeId, taskId, failure || "unknown error", thrown);
}

async function dispatchAgent(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	wfId: string,
	item: Effects["dispatch"][number],
): Promise<{ nodeId: string; reason: string } | undefined> {
	const wf = readWorkflowLedger(host.paths).workflows[wfId];
	const node = wf?.nodes[item.nodeId] as GraphNodeRecord | undefined;
	if (!wf || !node || wf.status !== "active" || node.state !== "running" || node.kind !== "agent") return undefined;
	const historyMap = buildHistoryMap(host);
	const pipe = buildUpstreamPipeBlock(host, wf, node, historyMap);

	if (item.mode === "rework" && node.taskId) {
		const text = [
			item.feedback ?? `[workflow ${wf.id} · "${node.id}" re-activated]`,
			pipe,
			"Continue in your current worktree and call deliver again when verified.",
		]
			.filter(Boolean)
			.join("\n\n");
		const res = await hooks.reworkTask(wf.owner, node.taskId, text, { automated: true });
		if (!res.ok) {
			const reason = `automatic rework of "${node.id}" (${node.taskId}) failed: ${res.message}`;
			return markBlocked(host, wfId, node.id, reason) ? { nodeId: node.id, reason } : undefined;
		}
		return undefined;
	}

	const preallocatedTaskId = makeTaskId();
	const bound = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		const cur = ledger.workflows[wfId]?.nodes[node.id];
		if (!cur || ledger.workflows[wfId]?.status !== "active" || cur.state !== "running") return false;
		cur.taskId = preallocatedTaskId;
		cur.updatedAt = Date.now();
		markDirty();
		return true;
	});
	if (!bound) return undefined;

	try {
		const files = [...(node.files ?? [])];
		const excludeTargets: string[] = [];
		const parts: string[] = [];
		if (pipe) parts.push(pipe);
		if (item.feedback) parts.push(`[LOOP FEEDBACK]\n${item.feedback}`);
		if (node.readOnly) {
			const subject = findSubject(host, wf, node.id);
			if (subject) {
				if (subject.member) excludeTargets.push(subject.member);
				parts.push(buildSubjectBlock(host, wf, subject, files));
			}
		}
		if (node.context) parts.push(node.context);
		const goal = node.readOnly
			? `${node.goal ?? ""}\n\nFinish with deliver({ verdict: "pass" | "fail" }) and concise evidence.`
			: (node.goal ?? "");
		const res = await hooks.dispatchWorkflowTask({
			taskId: preallocatedTaskId,
			actor: wf.owner,
			target: node.target!,
			goal,
			...(node.title ? { title: node.title } : {}),
			...(parts.length ? { context: parts.join("\n\n") } : {}),
			...(files.length ? { files } : {}),
			...(node.writeScope?.length ? { writeScope: node.writeScope } : {}),
			...(node.readOnly ? { readOnly: true } : {}),
			...(node.isolate !== undefined ? { isolate: node.isolate } : {}),
			...(node.contextMode ? { contextMode: node.contextMode } : {}),
			...(node.independent ? { independent: true } : {}),
			...(wf.parentTaskId ? { parentTaskId: wf.parentTaskId } : {}),
			workflowId: wf.id,
			workflowNodeId: node.id,
			workflowNodeKind: node.readOnly ? "eval" : "work",
			...(excludeTargets.length ? { excludeTargets } : {}),
			skipLegacyAcceptance: true,
		});
		const bound = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
			const liveWf = ledger.workflows[wfId];
			const cur = liveWf?.nodes[node.id];
			if (
				!liveWf ||
				liveWf.status !== "active" ||
				!cur ||
				cur.state !== "running" ||
				cur.taskId !== preallocatedTaskId
			) {
				return false;
			}
			cur.taskId = res.taskId;
			if (!cur.assignedMember && !res.waitingPool && res.target && !res.target.startsWith("pool:")) {
				cur.assignedMember = res.target;
			}
			cur.updatedAt = Date.now();
			markDirty();
			return true;
		});
		if (!bound) {
			await cancelStrandedDispatchTask(host, hooks, wf, node.id, res.taskId);
		}
		return undefined;
	} catch (error) {
		const reason = `failed to dispatch node "${node.id}": ${(error as Error).message}`;
		return markBlocked(host, wfId, node.id, reason, preallocatedTaskId) ? { nodeId: node.id, reason } : undefined;
	}
}

function launchRun(host: RuntimeHost, hooks: WorkflowEngineHooks, wfId: string, nodeId: string): void {
	const wf = readWorkflowLedger(host.paths).workflows[wfId];
	const node = wf?.nodes[nodeId];
	if (!wf || !node || node.kind !== "run" || node.state !== "running") return;
	const subject = findSubject(host, wf, nodeId);
	const live = subject ? host.assignedTasks.get(subject.taskId) : undefined;
	const evaluatedVersion = live?.deliverableVersion ?? 1;
	const activation = node.activations;

	let cwd = host.cwd;
	let targetDir = host.cwd;
	let baseBranch: string | undefined;
	let isolated = false;
	if (subject) {
		const delivery = resolveTaskDeliveryWorktree(host, subject.taskId, live?.target ?? subject.member);
		cwd = delivery.root;
		targetDir = delivery.targetDir;
		baseBranch = delivery.baseBranch;
		isolated = delivery.isolated;
	} else if (wf.ownerDepartment) {
		const deptWt = host.departmentWorktreeOf(wf.ownerDepartment);
		if (deptWt && existsSync(deptWt.path)) {
			cwd = deptWt.path;
			targetDir = deptWt.path;
		}
	}
	const key = runKey(wf.id, node.id);
	const commands = node.run ?? [];

	void (async () => {
		const run = await hooks.acceptanceRunner.runChecks({
			paths: host.paths,
			taskId: key,
			version: evaluatedVersion,
			owner: wf.owner,
			cwd,
			checks: commands,
			logTag: "gate",
		});
		if (run.aborted) return;
		let ok = run.ok;
		let results = run.results;
		let failReason = run.firstFailure
			? `Run command failed: ${redactCommandSecrets(run.firstFailure.command)}${run.firstFailure.errorSnippet ? `\n${redactCommandSecrets(run.firstFailure.errorSnippet)}` : ""}`
			: "";
		if (ok && isolated && subject && node.integration && node.integration !== "never") {
			const drift = computeIntegrationDrift({ worktreePath: cwd, targetDir, ...(baseBranch ? { baseBranch } : {}) });
			const needsIntegration =
				node.integration === "always" ? drift.diverged : drift.overlappingFiles.length > 0 || drift.relatedModuleFiles.length > 0;
			if (needsIntegration) {
				const integ = await runIntegrationCandidateChecks({
					paths: host.paths,
					taskId: key,
					version: evaluatedVersion,
					owner: wf.owner,
					worktreePath: cwd,
					targetDir,
					...(baseBranch ? { baseBranch } : {}),
					checks: commands,
					runner: hooks.acceptanceRunner,
				});
				if (integ.aborted) return;
				if (integ.status !== "passed") {
					ok = false;
					if (integ.results.length) results = integ.results;
					failReason =
						integ.status === "conflict"
							? `Integration trial-merge conflict on ${integ.conflictFiles?.join(", ") || "base branch"}`
							: integ.firstFailure
								? `Integration check failed: ${redactCommandSecrets(integ.firstFailure.command)}${integ.firstFailure.errorSnippet ? `\n${redactCommandSecrets(integ.firstFailure.errorSnippet)}` : ""}`
								: integ.errorMessage || "Integration candidate check failed";
				}
			}
		}
		await applyNodeOutcome(host, hooks, wfId, nodeId, activation, (node) => {
			node.verdict = ok ? "pass" : "fail";
			node.state = ok ? "passed" : "failed";
			node.evaluatedVersion = evaluatedVersion;
			node.gateResults = results;
			node.outputSummary = formatGateSummary(results);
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
}

/** Record an asynchronous node outcome (run commands) and route it. */
async function applyNodeOutcome(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	wfId: string,
	nodeId: string,
	activation: number,
	apply: (node: GraphNodeRecord) => string | undefined,
): Promise<void> {
	const ctx: EngineCtx = { host, historyMap: buildHistoryMap(host), now: Date.now() };
	const fx = newEffects();
	const applied = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		const wf = ledger.workflows[wfId];
		const node = wf?.nodes[nodeId];
		if (!wf || !node || wf.status !== "active" || node.state !== "running" || node.activations !== activation) return false;
		const failReason = apply(node);
		node.updatedAt = ctx.now;
		routeCompletion(ctx, wf, node, fx, failReason);
		advanceInLock(ctx, wf, fx);
		markDirty();
		return true;
	});
	if (applied) await executeEffects(host, hooks, wfId, fx);
}

/**
 * Run collected effects, then emit the quiescence card / archive if the graph went idle.
 * With `inline`, blocked notices and the card are returned for the caller's tool result instead.
 */
async function executeEffects(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	wfId: string,
	fx: Effects,
	options: { inline?: boolean; forceArchive?: boolean } = {},
): Promise<string[]> {
	for (const id of fx.abortRuns) hooks.acceptanceRunner.cancel(runKey(wfId, id));
	for (const id of fx.runs) launchRun(host, hooks, wfId, id);
	const blocked = [...fx.blocked];
	for (const item of fx.dispatch) {
		const failure = await dispatchAgent(host, hooks, wfId, item);
		if (failure) blocked.push(failure);
	}
	const inlineNotes: string[] = [];
	if (blocked.length) {
		const snap = readWorkflowLedger(host.paths).workflows[wfId];
		for (const b of blocked) {
			const node = snap?.nodes[b.nodeId];
			if (!snap || snap.status !== "active" || !node || node.state !== "blocked") continue;
			if (options.inline) inlineNotes.push(`Blocked: ${b.nodeId} — ${clipText(redactCommandSecrets(b.reason), 300, "…")}`);
			else notifyWorkflowOwner(host, hooks, snap, formatBlockedCard(host, snap, node, b.reason), { urgent: true, eventType: "blocker" });
		}
	}
	const card = settleQuiescence(host, hooks, wfId, options);
	if (card) inlineNotes.push(card);
	hooks.onChange();
	return inlineNotes;
}

function settleQuiescence(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	wfId: string,
	options: { inline?: boolean; forceArchive?: boolean },
): string | undefined {
	const out = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		const wf = ledger.workflows[wfId];
		if (!wf || wf.status !== "active") return undefined;
		if (!isWorkflowQuiescent(wf) || hasPendingExternal(host, wf)) return undefined;
		const nodes = Object.values(wf.nodes);
		const openTasks = nodes.some((n) => n.taskId && host.assignedTasks.has(n.taskId));
		const finished = !openTasks && (options.forceArchive === true || nodes.every((n) => isTerminalNodeState(n.state)));
		let card: { heading: string; body: string[] } | undefined;
		if (wf.notifiedSeq !== wf.activitySeq) {
			const onlyBlocked =
				nodes.some((n) => n.state === "blocked") &&
				!nodes.some((n) => n.state === "paused" || n.state === "pending_review" || (n.state === "waiting" && n.holdReason));
			if (!onlyBlocked) {
				card = formatQuiescentBody(host, wf);
				wf.notifiedSeq = wf.activitySeq;
				markDirty();
			}
		}
		let archived: GraphWorkflowRecord | undefined;
		if (finished) {
			wf.status = "completed";
			wf.updatedAt = Date.now();
			markDirty();
			archived = structuredClone(wf);
		}
		return { card, archived, snapshot: structuredClone(wf) };
	});
	if (!out) return undefined;
	let inlineText: string | undefined;
	if (out.card) {
		if (options.inline) {
			inlineText = [out.card.heading, ...out.card.body].join("\n");
		} else {
			const text = [`${out.card.heading} ${out.snapshot.id}${out.snapshot.name ? ` · ${out.snapshot.name}` : ""}`, renderGraph(host, out.snapshot), ...out.card.body].join(
				"\n",
			);
			notifyWorkflowOwner(host, hooks, out.snapshot, text, { urgent: false, eventType: "delivery" });
		}
	}
	if (out.archived) archiveWorkflow(host, out.archived, "completed");
	return inlineText;
}

// ---------------------------------------------------------------------------
// Runtime hooks
// ---------------------------------------------------------------------------

/**
 * Called by `submission.ts` whenever a task bound to a workflow node calls `deliver`.
 * Returns `{ suppressDefaultReceipt: true }` when the engine owns the notification lifecycle.
 */
export function onWorkflowTaskDeliveredForHost(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	input: WorkflowDeliveryInput,
): WorkflowDeliveryOutcome {
	const summaryLine = clipText(redactCommandSecrets(input.summary || input.body), MAX_UPSTREAM_SUMMARY_CHARS, "…");
	const before = readWorkflowLedger(host.paths).workflows[input.workflowId];
	const nodeBefore = before?.nodes[input.workflowNodeId];
	if (!before || !nodeBefore || before.status !== "active" || nodeBefore.kind !== "agent" || (nodeBefore.taskId !== undefined && nodeBefore.taskId !== input.taskId)) {
		return { suppressDefaultReceipt: false };
	}
	const ctx: EngineCtx = { host, historyMap: buildHistoryMap(host), now: Date.now() };
	const fx = newEffects();
	const routed = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		const wf = ledger.workflows[input.workflowId];
		const node = wf?.nodes[input.workflowNodeId];
		if (!wf || !node || wf.status !== "active" || (node.taskId !== undefined && node.taskId !== input.taskId)) return "ignore" as const;
		node.taskId ??= input.taskId;
		node.assignedMember = input.sender.name;
		node.outputSummary = summaryLine;
		if (input.deliverablePath) node.outputPath = input.deliverablePath;
		node.evaluatedVersion = input.deliverableVersion;
		node.updatedAt = ctx.now;
		markDirty();
		// A re-delivery outside the engine's control (e.g. a manual rework_task) only refreshes outputs.
		if (node.state !== "running") return "refreshed" as const;
		let failReason: string | undefined;
		if (node.readOnly) {
			const status = resolveReviewVerdict(input.body || input.summary, input.explicitVerdict);
			const passed =
				input.explicitVerdict !== undefined
					? input.explicitVerdict === "pass"
					: status !== "changes_required" && status !== "gaps_found";
			node.verdict = passed ? "pass" : "fail";
			node.state = passed ? "passed" : "failed";
			if (!passed) {
				failReason = `Evaluation by ${input.senderLabel} returned fail: ${clipText(redactCommandSecrets(input.summary || input.body), 420, "…")}`;
			}
		} else {
			if (input.explicitVerdict) node.verdict = input.explicitVerdict;
			node.state = "pending_review";
		}
		routeCompletion(ctx, wf, node, fx, failReason);
		advanceInLock(ctx, wf, fx);
		return "routed" as const;
	});
	if (routed !== "routed") return { suppressDefaultReceipt: false };
	void executeEffects(host, hooks, input.workflowId, fx).catch((error) => {
		appendCrashLog({
			source: "workflow-advance",
			cwd: host.cwd,
			summary: `workflow advance error for ${input.workflowId}: ${(error as Error).message}`,
			error,
		});
	});
	return { suppressDefaultReceipt: true };
}

/**
 * Called by `settlement.ts` when any task closes (`done` | `cancelled`): settles write nodes
 * (`merged`), propagates cancellations as null tokens, releases merge holds, and archives finished graphs.
 */
export function onWorkflowTaskSettledForHost(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	taskId: string,
	outcome: "done" | "cancelled",
	options?: { merged?: boolean },
): void {
	const ledger = readWorkflowLedger(host.paths);
	const affected = Object.values(ledger.workflows)
		.filter(
			(wf) =>
				wf.status === "active" &&
				(wf.parentTaskId === taskId ||
					Object.values(wf.nodes).some((n) => n.taskId === taskId) ||
					wf.edges.some((e) => e.from === taskId)),
		)
		.map((wf) => ({ id: wf.id, parentClosed: wf.parentTaskId === taskId }));
	if (affected.length === 0) return;
	const ctx: EngineCtx = { host, historyMap: buildHistoryMap(host), now: Date.now() };
	const didMerge = options?.merged === true;
	const pending: Array<{ id: string; fx: Effects; parentClosed: boolean }> = [];
	for (const item of affected) {
		const fx = newEffects();
		mutateWorkflowLedger(host.paths, (next, markDirty) => {
			const wf = next.workflows[item.id];
			if (!wf || wf.status !== "active") return;
			for (const node of Object.values(wf.nodes)) {
				if (node.taskId !== taskId) continue;
				if (outcome === "cancelled") {
					if (!isTerminalNodeState(node.state)) {
						node.state = "cancelled";
						node.updatedAt = ctx.now;
						skipOutgoing(wf, node.id);
					}
				} else if (node.state === "pending_review") {
					node.state = didMerge ? "merged" : "done";
					node.updatedAt = ctx.now;
				} else if (node.state === "done" && didMerge) {
					node.state = "merged";
					node.updatedAt = ctx.now;
				} else if (node.state === "running") {
					// The owner closed an in-flight task directly: treat it as a passing completion.
					node.verdict ??= "pass";
					node.state = node.readOnly ? "passed" : didMerge ? "merged" : "done";
					node.updatedAt = ctx.now;
					routeCompletion(ctx, wf, node, fx);
				}
			}
			advanceInLock(ctx, wf, fx);
			markDirty();
		});
		pending.push({ id: item.id, fx, parentClosed: item.parentClosed });
	}
	void (async () => {
		for (const p of pending) await executeEffects(host, hooks, p.id, p.fx, { forceArchive: p.parentClosed });
	})().catch((error) => {
		appendCrashLog({
			source: "workflow-settle",
			cwd: host.cwd,
			summary: `workflow post-settle error for ${taskId}: ${(error as Error).message}`,
			error,
		});
	});
}

/** Whether `owner` has workflow work actually executing (never true when only paused at its own checkpoint). */
export function hasActiveWorkflowForOwnerForHost(host: RuntimeHost, owner: string, workflowId?: string): boolean {
	const ledger = readWorkflowLedger(host.paths);
	for (const wf of Object.values(ledger.workflows)) {
		if (wf.status !== "active" || wf.owner !== owner) continue;
		if (workflowId && wf.id !== workflowId) continue;
		if (!isWorkflowQuiescent(wf) || hasPendingExternal(host, wf)) return true;
	}
	return false;
}

/** Relaunch run nodes that were executing when the process restarted. */
export function resumeRunningWorkflowGatesForHost(host: RuntimeHost, hooks: WorkflowEngineHooks): void {
	const ledger = readWorkflowLedger(host.paths);
	for (const wf of Object.values(ledger.workflows)) {
		if (wf.status !== "active") continue;
		for (const node of Object.values(wf.nodes)) {
			if (node.kind === "run" && node.state === "running") launchRun(host, hooks, wf.id, node.id);
		}
	}
}

// ---------------------------------------------------------------------------
// Tool actions
// ---------------------------------------------------------------------------

function formatStatus(host: RuntimeHost, wf: GraphWorkflowRecord): string {
	const header = `owner: ${wf.owner}${wf.ownerDepartment ? ` / ${wf.ownerDepartment}` : ""} · ${wf.nodeOrder.length} node(s) · ${wf.edges.length} edge(s)`;
	return `${renderGraph(host, wf)}\n  ${header}`;
}

function canonicalizeNodes(
	team: Team,
	actor: string,
	ownerDepartment: string,
	nodes: NonNullable<WorkflowToolParams["nodes"]>,
): { ok: true; nodes: NonNullable<WorkflowToolParams["nodes"]>; readOnlyTargets: Set<string> } | { ok: false; message: string } {
	const out: NonNullable<WorkflowToolParams["nodes"]> = {};
	const readOnlyTargets = new Set<string>();
	for (const [id, def] of Object.entries(nodes)) {
		const cloned = { ...def };
		if (cloned.target) {
			const resolved = resolveTargetInScope(team, actor, ownerDepartment, cloned.target);
			if (!resolved.ok) return { ok: false, message: `Node "${id}": ${resolved.message}` };
			cloned.target = resolved.canonical;
			if (resolved.readOnlyRole) readOnlyTargets.add(resolved.canonical);
		}
		out[id] = cloned;
	}
	return { ok: true, nodes: out, readOnlyTargets };
}

function externalResolver(host: RuntimeHost, historyMap: Map<string, TaskHistoryRecord>) {
	return (taskId: string): { readOnly?: boolean } | undefined => {
		const ext = lookupExternalTask(host, taskId, historyMap);
		if (ext.live) return { readOnly: ext.live.readOnly === true || ext.live.run?.readOnly === true };
		if (ext.history) return { readOnly: !ext.history.worktreeBranch };
		return undefined;
	};
}

function activatedSince(before: GraphWorkflowRecord | undefined, after: GraphWorkflowRecord | undefined): string[] {
	if (!after) return [];
	return after.nodeOrder.filter((id) => (after.nodes[id]?.activations ?? 0) > (before?.nodes[id]?.activations ?? 0));
}

/** Main entry point for Boss and sitting Manager `workflow` tool calls. */
export async function handleWorkflowActionForHost(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	actor: string,
	params: WorkflowToolParams,
): Promise<WorkflowActionResult> {
	const team = host.reload();
	const scope = resolveActorScope(team, actor);
	if (!scope.ok) return { ok: false, action: params.action, message: scope.message };
	host.reloadAssignedTasks();
	const action = params.action;
	const fail = (message: string, workflowId?: string): WorkflowActionResult => ({
		ok: false,
		action,
		...(workflowId ? { workflowId } : {}),
		message,
	});

	if (action === "status") {
		const ledger = readWorkflowLedger(host.paths);
		const wfId = params.workflowId?.trim();
		if (wfId) {
			const wf = ledger.workflows[wfId];
			if (!wf) return fail(`Workflow "${wfId}" not found in active workflows.`, wfId);
			if (wf.owner !== scope.owner && actor !== "boss") return fail(`Refused: workflow "${wfId}" belongs to ${wf.owner}.`, wfId);
			return { ok: true, action, workflowId: wf.id, message: formatStatus(host, wf) };
		}
		const visible = Object.values(ledger.workflows).filter((wf) => actor === "boss" || wf.owner === scope.owner);
		if (visible.length === 0) return { ok: true, action, message: "No active workflows." };
		return { ok: true, action, message: visible.map((wf) => formatStatus(host, wf)).join("\n\n") };
	}

	if (action === "create") {
		if (!params.nodes || Object.keys(params.nodes).length === 0) {
			return fail('workflow create requires nodes: { id: { target, goal } | { run: [...] } | { owner: true } }.');
		}
		const canon = canonicalizeNodes(team, actor, scope.ownerDepartment, params.nodes);
		if (!canon.ok) return fail(canon.message);
		const now = Date.now();
		const historyMap = buildHistoryMap(host);
		let compiled: ReturnType<typeof compileWorkflowGraph>;
		try {
			compiled = compileWorkflowGraph(
				{ nodes: canon.nodes, ...(params.edges ? { edges: params.edges } : {}) },
				{ now, isReadOnlyTarget: (t) => canon.readOnlyTargets.has(t), resolveExternalTask: externalResolver(host, historyMap) },
			);
		} catch (error) {
			return fail(`Refused: ${(error as Error).message}`);
		}
		const wfId = makeWorkflowId();
		const explicitParentTaskId = params.parentTaskId?.trim() || undefined;
		if (explicitParentTaskId) {
			try {
				// Workflow creation only attaches an explicitly named parent; validate existence and ownership with the same rules as direct dispatch.
				resolveTaskLineageForHost(host, wfId, actor, true, explicitParentTaskId, host.assignedTasks);
			} catch (error) {
				return fail(`Refused: ${(error as Error).message}`);
			}
		}
		const name = params.name?.trim() ? clipText(redactCommandSecrets(params.name.trim()), MAX_WORKFLOW_NAME_CHARS, "…") : undefined;
		const wf: GraphWorkflowRecord = {
			version: 2,
			id: wfId,
			...(name ? { name } : {}),
			owner: scope.owner,
			ownerDepartment: scope.ownerDepartment,
			...(explicitParentTaskId ? { parentTaskId: explicitParentTaskId } : {}),
			status: "active",
			nodes: compiled.nodes,
			nodeOrder: compiled.nodeOrder,
			edges: compiled.edges,
			edgeStates: {},
			edgeSeq: compiled.edgeSeq,
			activitySeq: 0,
			createdAt: now,
			updatedAt: now,
		};
		seedAddedEdges(wf, compiled.edges.map((e) => e.id));
		const ctx: EngineCtx = { host, historyMap, now };
		const fx = newEffects();
		mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
			ledger.workflows[wfId] = wf;
			advanceInLock(ctx, wf, fx);
			markDirty();
		});
		const notes = await executeEffects(host, hooks, wfId, fx, { inline: true });
		const snap = readWorkflowLedger(host.paths).workflows[wfId];
		const started = activatedSince(undefined, snap ?? wf);
		return {
			ok: true,
			action,
			workflowId: wfId,
			message: [
				`Created workflow ${wfId}${name ? ` (${name})` : ""}: ${compiled.nodeOrder.length} node(s), ${compiled.edges.length} edge(s); activated: ${started.join(", ") || "(none)"}.`,
				renderGraph(host, snap ?? wf),
				...notes,
			].join("\n"),
		};
	}

	const wfId = params.workflowId?.trim();
	if (!wfId) return fail(`workflow ${action} requires workflowId.`);
	const before = readWorkflowLedger(host.paths).workflows[wfId];
	if (!before || before.status !== "active") return fail(`Active workflow "${wfId}" not found.`, wfId);
	if (before.owner !== scope.owner) return fail(`Refused: workflow "${wfId}" is owned by ${before.owner}.`, wfId);

	if (action === "resume") {
		const paused = before.nodeOrder.filter((id) => before.nodes[id]?.state === "paused");
		if (paused.length === 0) return fail(`Workflow "${wfId}" has no paused checkpoint.`, wfId);
		const nodeId = params.nodeId?.trim() || (paused.length === 1 ? paused[0] : undefined);
		if (!nodeId) return fail(`Several checkpoints are paused (${paused.join(", ")}); pass nodeId.`, wfId);
		if (!paused.includes(nodeId)) return fail(`Node "${nodeId}" is not a paused checkpoint (paused: ${paused.join(", ")}).`, wfId);
		const labels = checkpointBranches(before, nodeId);
		const hasAlways = before.edges.some((e) => e.from === nodeId && e.when === "always");
		let branch = params.branch?.trim() || undefined;
		if (!branch && !hasAlways) {
			if (labels.length === 1) branch = labels[0];
			else if (labels.length > 1) {
				return fail(`Checkpoint "${nodeId}" needs a branch: ${[...labels, END_BRANCH].map((b) => `"${b}"`).join(" | ")}.`, wfId);
			}
		}
		if (branch && branch !== END_BRANCH && !labels.includes(branch)) {
			return fail(`Unknown branch "${branch}" on "${nodeId}"; use ${[...labels, END_BRANCH].map((b) => `"${b}"`).join(" | ")}.`, wfId);
		}
		const exhausted = before.edges.find(
			(e) =>
				e.from === nodeId &&
				e.back &&
				e.max !== undefined &&
				(branch ? e.when === branch : e.when === "always") &&
				(before.edgeStates[e.id]?.runs ?? 0) >= e.max,
		);
		if (exhausted) {
			return fail(
				`Loop limit reached on ${exhausted.from} -> ${exhausted.to} (${exhausted.max}/${exhausted.max}); choose another branch or "${END_BRANCH}".`,
				wfId,
			);
		}
		const note = params.note?.trim() ? clipText(redactCommandSecrets(params.note.trim()), MAX_UPSTREAM_SUMMARY_CHARS, "…") : undefined;
		const ctx: EngineCtx = { host, historyMap: buildHistoryMap(host), now: Date.now() };
		const fx = newEffects();
		const ok = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
			const wf = ledger.workflows[wfId];
			const node = wf?.nodes[nodeId];
			if (!wf || !node || node.state !== "paused") return false;
			node.state = "done";
			if (branch) node.branch = branch;
			if (note) node.outputSummary = note;
			else delete node.outputSummary;
			node.updatedAt = ctx.now;
			routeCompletion(ctx, wf, node, fx);
			advanceInLock(ctx, wf, fx);
			markDirty();
			return true;
		});
		if (!ok) return fail(`Checkpoint "${nodeId}" is no longer paused.`, wfId);
		const notes = await executeEffects(host, hooks, wfId, fx, { inline: true });
		const after = readWorkflowLedger(host.paths).workflows[wfId];
		const started = activatedSince(before, after);
		return {
			ok: true,
			action,
			workflowId: wfId,
			message: [
				`Resumed ${nodeId}${branch ? ` via "${branch}"` : ""}; activated: ${started.join(", ") || "(none)"}.`,
				after ? renderGraph(host, after) : `Workflow ${wfId} finished and was archived.`,
				...notes,
			].join("\n"),
		};
	}

	if (action === "add") {
		if ((!params.nodes || Object.keys(params.nodes).length === 0) && !params.edges?.length) {
			return fail("workflow add requires nodes and/or edges.", wfId);
		}
		const canon = canonicalizeNodes(team, actor, scope.ownerDepartment, params.nodes ?? {});
		if (!canon.ok) return fail(canon.message, wfId);
		const historyMap = buildHistoryMap(host);
		const compileCtx = (existing: GraphWorkflowRecord) => ({
			now: Date.now(),
			existing,
			isReadOnlyTarget: (t: string) => canon.readOnlyTargets.has(t),
			resolveExternalTask: externalResolver(host, historyMap),
		});
		try {
			compileWorkflowGraph({ nodes: canon.nodes, ...(params.edges ? { edges: params.edges } : {}) }, compileCtx(before));
		} catch (error) {
			return fail(`Refused: ${(error as Error).message}`, wfId);
		}
		const ctx: EngineCtx = { host, historyMap: buildHistoryMap(host), now: Date.now() };
		const fx = newEffects();
		const res = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
			const wf = ledger.workflows[wfId];
			if (!wf || wf.status !== "active") return { ok: false as const, message: `Workflow "${wfId}" is no longer active.` };
			let compiled: ReturnType<typeof compileWorkflowGraph>;
			try {
				compiled = compileWorkflowGraph({ nodes: canon.nodes, ...(params.edges ? { edges: params.edges } : {}) }, compileCtx(wf));
			} catch (error) {
				return { ok: false as const, message: `Refused: ${(error as Error).message}` };
			}
			wf.nodes = compiled.nodes;
			wf.nodeOrder = compiled.nodeOrder;
			wf.edges = compiled.edges;
			wf.edgeSeq = compiled.edgeSeq;
			const live = new Set(compiled.edges.map((e) => e.id));
			for (const id of Object.keys(wf.edgeStates)) if (!live.has(id)) delete wf.edgeStates[id];
			seedAddedEdges(wf, compiled.addedEdges);
			advanceInLock(ctx, wf, fx);
			wf.updatedAt = ctx.now;
			markDirty();
			return { ok: true as const, added: compiled.addedNodes, externalRefs: compiled.externalRefs };
		});
		if (!res.ok) return fail(res.message, wfId);

		// Only close consumed source tasks after the locked recompile + node write committed: a concurrent
		// ledger change (cancel/edit) that makes the add fail must never close the source task without a
		// replacement node. Close failures are surfaced as warnings instead of being swallowed.
		const closed: string[] = [];
		const closeWarnings: string[] = [];
		if (params.closeSources !== false) {
			for (const srcId of res.externalRefs) {
				const rec = host.assignedTasks.get(srcId);
				if (!rec || rec.state !== "pending_review" || !rec.reportedDone) continue;
				if (!(rec.readOnly === true || rec.run?.readOnly === true || !host.worktreeOf(srcId))) continue;
				try {
					const fin = await hooks.finishTask(actor, srcId, "done", { summary: `Consumed by workflow ${wfId}` });
					if (fin.ok) {
						closed.push(srcId);
					} else {
						const warning = `Failed to close consumed source task ${srcId} for workflow ${wfId}: ${clipText(redactCommandSecrets(fin.message || "unknown refusal"), 300, "…")}`;
						closeWarnings.push(warning);
						host.onWarning(warning);
					}
				} catch (error) {
					const detail = error instanceof Error ? error.message : String(error);
					const warning = `Failed to close consumed source task ${srcId} for workflow ${wfId}: ${clipText(redactCommandSecrets(detail), 300, "…")}`;
					closeWarnings.push(warning);
					host.onWarning(warning);
				}
			}
		}
		const notes = await executeEffects(host, hooks, wfId, fx, { inline: true });
		const after = readWorkflowLedger(host.paths).workflows[wfId];
		const started = activatedSince(before, after);
		const closedNote = closed.length ? ` Closed read-only source task(s): ${closed.join(", ")}.` : "";
		const warningNote = closeWarnings.length ? ` Warnings: ${closeWarnings.join(" | ")}` : "";
		return {
			ok: true,
			action,
			workflowId: wfId,
			message: [
				`Added ${res.added.length} node(s) to ${wfId}; activated: ${started.join(", ") || "(none)"}.${closedNote}${warningNote}`,
				after ? renderGraph(host, after) : `Workflow ${wfId} finished and was archived.`,
				...notes,
			].join("\n"),
		};
	}

	if (action === "retry") {
		const ctx: EngineCtx = { host, historyMap: buildHistoryMap(host), now: Date.now() };
		const fx = newEffects();
		const res = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
			const wf = ledger.workflows[wfId];
			if (!wf || wf.status !== "active") return { ok: false as const, message: `Active workflow "${wfId}" not found.` };
			const requested = params.nodeIds?.map((s) => s.trim()).filter(Boolean);
			const targets = requested?.length ? requested : wf.nodeOrder.filter((id) => wf.nodes[id]?.state === "blocked");
			if (targets.length === 0) return { ok: false as const, message: `No blocked nodes to retry in workflow "${wfId}".` };
			for (const id of targets) {
				const node = wf.nodes[id];
				if (!node) return { ok: false as const, message: `Node "${id}" not found in workflow "${wfId}".` };
				if (node.state !== "blocked") {
					return { ok: false as const, message: `Node "${id}" is "${node.state}"; only blocked nodes can be retried.` };
				}
			}
			for (const id of targets) {
				const node = wf.nodes[id]!;
				node.state = "waiting";
				clearRoundOutcome(node);
				node.updatedAt = ctx.now;
				if (params.resetRounds) {
					for (const e of wf.edges) if (e.back && (e.from === id || e.to === id)) edgeState(wf, e).runs = 0;
				}
			}
			advanceInLock(ctx, wf, fx);
			markDirty();
			return { ok: true as const, retried: targets };
		});
		if (!res.ok) return fail(res.message, wfId);
		const notes = await executeEffects(host, hooks, wfId, fx, { inline: true });
		const after = readWorkflowLedger(host.paths).workflows[wfId];
		return {
			ok: true,
			action,
			workflowId: wfId,
			message: [`Retried ${res.retried.join(", ")} in ${wfId}.`, after ? renderGraph(host, after) : "", ...notes]
				.filter(Boolean)
				.join("\n"),
		};
	}

	// action === "cancel"
	const reason = params.reason?.trim() || "Cancelled by owner";
	const ctx: EngineCtx = { host, historyMap: buildHistoryMap(host), now: Date.now() };
	const fx = newEffects();
	const plan = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		const wf = ledger.workflows[wfId];
		if (!wf || wf.status !== "active") return { ok: false as const, message: `Active workflow "${wfId}" not found.` };
		const requested = params.nodeIds?.map((s) => s.trim()).filter(Boolean);
		const whole = !requested?.length;
		const toCancel = new Set<string>();
		if (whole) {
			for (const id of wf.nodeOrder) toCancel.add(id);
		} else {
			for (const id of requested!) {
				if (!wf.nodes[id]) return { ok: false as const, message: `Node "${id}" not found in workflow "${wfId}".` };
				// Cancel the node and every forward descendant.
				const stack = [id];
				while (stack.length) {
					const cur = stack.pop()!;
					if (toCancel.has(cur)) continue;
					toCancel.add(cur);
					for (const e of wf.edges) if (e.from === cur && !e.back && wf.nodes[e.to]) stack.push(e.to);
				}
			}
		}
		const tasks: string[] = [];
		const aborts: string[] = [];
		const cancelled: string[] = [];
		for (const id of toCancel) {
			const node = wf.nodes[id];
			if (!node || isTerminalNodeState(node.state)) continue;
			if (node.kind === "run" && node.state === "running") aborts.push(id);
			if (node.taskId && host.assignedTasks.has(node.taskId)) tasks.push(node.taskId);
			node.state = "cancelled";
			node.blockReason = reason;
			node.updatedAt = ctx.now;
			skipOutgoing(wf, id);
			cancelled.push(id);
		}
		if (!whole) advanceInLock(ctx, wf, fx);
		let archived: GraphWorkflowRecord | undefined;
		if (whole || Object.values(wf.nodes).every((n) => isTerminalNodeState(n.state))) {
			wf.status = "cancelled";
			archived = structuredClone(wf);
		}
		wf.updatedAt = ctx.now;
		markDirty();
		return { ok: true as const, tasks, aborts, cancelled, archived };
	});
	if (!plan.ok) return fail(plan.message, wfId);
	for (const id of plan.aborts) hooks.acceptanceRunner.cancel(runKey(wfId, id));
	for (const tid of plan.tasks) await hooks.finishTask(actor, tid, "cancelled", { summary: reason });
	if (plan.archived) {
		archiveWorkflow(host, plan.archived, "cancelled", reason);
		hooks.onChange();
		return {
			ok: true,
			action,
			workflowId: wfId,
			message: `Cancelled and archived workflow ${wfId} (${plan.cancelled.length} node(s) cancelled).`,
		};
	}
	const notes = await executeEffects(host, hooks, wfId, fx, { inline: true });
	return {
		ok: true,
		action,
		workflowId: wfId,
		message: [`Cancelled ${plan.cancelled.length} node(s) in ${wfId}: ${plan.cancelled.join(", ")}.`, ...notes].join("\n"),
	};
}
