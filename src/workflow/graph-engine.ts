/**
 * Unified v3 Workflow Execution Engine (`create_wf`, `update_wf`, `finish_wf`, `get_wf`).
 *
 * Every unit of delegated work is a one-shot directed pipeline (`wf-*`) owned by Boss or a sitting Manager:
 * - Single-node shortcuts (`{ target, goal, ... }`) and multi-step/parallel graphs (`{ nodes, edges?, output? }`)
 *   all execute on this single engine.
 * - Disjoint connected components compile into independent `wf-*` pipelines that return immediately without
 *   waiting on slower siblings.
 * - Any pipeline with >=1 write node lazily allocates ONE team-level worktree at `<state>/worktrees/<wfId>`
 *   (branch `steward/<wfId>`). Sequential write nodes share it with local checkpoint commits and incremental
 *   `writeScope` verification; `finish_wf({ wfId, merge: true })` squashes the branch into one clean commit.
 * - Every member step task auto-closes on `deliver` (preserving deliverables, history, metrics, and member
 *   profiles). Pure read-only pipelines auto-complete with zero `finish_wf` calls; write pipelines enter
 *   `awaiting_settlement` holding `wt/<wfId>` until `finish_wf({ wfId, merge: true })`,
 *   `finish_wf({ wfId, outcome: "cancelled" })`, or rework round `N+1` via `create_wf({ wfId, ... })`.
 */

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { appendCrashLog } from "../project/crash-log.js";
import { memberWorktreesDir } from "../project/paths.js";
import type { ContextMode } from "../rack/rack-protocol.js";
import {
	authorizeShellCommand,
	deriveExecutionPolicy,
	WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON,
} from "../rack/worktree-guard.js";
import { authorize, checkBossDirectCommandGate, checkBossDirectPoolGate, locate, verifyActorGeneration } from "../team/authz.js";
import { childDepartments, departmentBy, isDescendantDepartment, resolveDepartmentManagerTarget } from "../team/department.js";
import { poolBy, poolsInScope, resolvePoolInScope, stripPoolPrefix } from "../team/pool.js";
import { findMember } from "../team/team.js";
import type { Member, Role, Team } from "../team/types.js";
import {
	normalizeCreateWfRequest,
	parseWriteScopeShorthand,
	type BossCreateWfParams,
	type BossFinishWfParams,
	type BossGetWfParams,
	type BossUpdateWfParams,
	type MemberCreateWfParams,
	type MemberFinishWfParams,
	type MemberGetWfParams,
	type MemberUpdateWfParams,
} from "../tools/wf-schema.js";
import type { AcceptanceCheckResult } from "./acceptance.js";
import {
	type AcceptanceRunner,
	computeIntegrationDrift,
	runIntegrationCandidateChecks,
} from "./acceptance-runner.js";
import {
	deriveTaskTitle,
	findWriteScopeOverlaps,
	normalizeWriteScopeList,
	type ActiveWriteScope,
	type TaskPatchInput,
	type WriteScopeEntry,
} from "./brief.js";
import type { DeliverableVerdict } from "./deliverable.js";
import {
	compileWorkflowComponents,
	edgeMatchesOutcome,
	nodeRequiresExplicitVerdict,
	validateNodeId,
	type CompiledComponent,
	type GraphEdge,
	type GraphEdgeState,
	type GraphEdgeToken,
	type GraphNodeInput,
	type GraphNodeRecord,
	type GraphRoundArchive,
	type GraphRoundNodeSummary,
	type GraphWorkflowHistoryRecord,
	type GraphWorkflowRecord,
	archivedTopologyOf,
	isTerminalNodeState,
	isVerdictNode,
	isWorkflowQuiescent,
	isWriteNode,
	loopBody,
} from "./graph-model.js";
import { renderWorkflowGraph, renderWorkflowSummaryLine } from "./graph-render.js";
import {
	archiveWorkflowRecord,
	mutateWorkflowLedger,
	ownNode,
	ownWorkflow,
	readWorkflowHistory,
	readWorkflowLedger,
} from "./graph-store.js";
import { isReadOnlyCommand, sandboxAvailable, worktreeSandboxCommand } from "./readonly.js";
import { clipText, formatNumberedNotes, makeTaskId, readRegularFileSync, redactCommandSecrets } from "./report.js";
import type { ReceiptDelivery, ReceiptMeta } from "./runtime-delivery.js";
import type {
	AssignedTaskRecord,
	FinishTaskResult,
	RuntimeHost,
	TalkResult,
	UpdateTaskResult,
} from "./runtime-types.js";
import { clearPendingWorktreeMergeMarker, readTaskHistory, readTaskHistoryAll, type TaskHistoryRecord } from "./task-history.js";
import { collectWriteScopeOverlapWarningsForHost, resolveTaskLineageForHost } from "./tasks/dispatch.js";
import { recordWorkflowPoolRoute } from "./tasks/pool-scheduler.js";
import { computeWorktreeContentFingerprint } from "./acceptance-runner.js";
import { formatOrgOverviewTree } from "./capacity.js";
import { formatDepartmentOutputsForReady } from "./dept-delivery-units.js";
import {
	collectWorkflowVerificationIds,
	renderAwaitingSettlementWorkflowsBlock,
	type SettlementWorkflowInput,
} from "./settlement-summary.js";
import {
	serializeArchivedWorkflowDefinition,
	serializeArchivedWorkflowForJson,
	serializeLiveWorkflowDefinition,
	serializeLiveWorkflowForJson,
	WF_DEFINITION_REFUSED_PREFIX,
	type GetWfJsonDepartment,
	type GetWfJsonMember,
	type GetWfJsonPool,
	type GetWfJsonSnapshot,
	type GetWfJsonTask,
} from "./wf-snapshot.js";
import { bossVisibleMembers } from "./inject.js";
import { clearTaskVerification, readTaskVerification } from "./verification-store.js";
import { formatVerificationBlock } from "./verification.js";
import { checkpointSharedWorktreeForStep } from "./worktree-coordinator.js";
import {
	formatDeliverWorktreeDiffDetailed,
	ignoredArtifacts,
	isDepartmentWorktree,
	shouldKeepWorktree,
	type WorktreeMergeStrategy,
	worktreeChangeState,
	worktreePath,
} from "./worktree.js";

const MAX_UPSTREAM_SUMMARY_CHARS = 400;
const MAX_UPSTREAM_FULL_CHARS = 4_000;
const MAX_WORKFLOW_NAME_CHARS = 48;

export const WF_NOT_FOUND_PREFIX = "Workflow not found:";

export interface CreateWfResult {
	ok: boolean;
	preview?: boolean;
	wfId?: string;
	wfIds?: string[];
	round?: number;
	isBossRoot?: boolean;
	warnings?: string[];
	parallelNotes?: string[];
	message: string;
}

export interface UpdateWfResult {
	ok: boolean;
	wfId?: string;
	nodeId?: string;
	taskId?: string;
	target?: string;
	codename?: string;
	status?: "blocked" | "error";
	warnings?: string[];
	parallelNotes?: string[];
	message: string;
}

export interface FinishWfItemResult {
	wfId: string;
	ok: boolean;
	outcome: "done" | "cancelled";
	merged?: boolean;
	message: string;
	messageZh?: string;
}

export interface FinishWfResult {
	ok: boolean;
	outcome: "done" | "cancelled";
	results: FinishWfItemResult[];
	succeeded: number;
	failed: number;
	message: string;
	messageZh?: string;
}

export interface WorkflowEngineHooks {
	readonly acceptanceRunner: AcceptanceRunner;
	createBossRoot(options: {
		wfId: string;
		goal: string;
		title?: string;
		files?: string[];
		context?: string;
	}): Promise<TalkResult>;
	dispatchWorkflowTask(options: {
		taskId?: string;
		actor: string;
		/** Real session generation of a member-initiated dispatch (`undefined` for boss / internal host paths). */
		actorGeneration?: number;
		target: string;
		goal: string;
		title?: string;
		context?: string;
		files?: string[];
		writeScope?: WriteScopeEntry[];
		readOnly?: boolean;
		isolate?: boolean;
		worktreeId?: string;
		contextMode?: ContextMode;
		independent?: boolean;
		parentTaskId?: string;
		workflowId: string;
		workflowNodeId: string;
		workflowNodeKind: "work" | "eval";
		requireVerdict?: boolean;
		excludeTargets?: string[];
	}): Promise<TalkResult>;
	updateTask(actor: string, taskId: string, patch: TaskPatchInput, actorGeneration?: number): Promise<UpdateTaskResult>;
	finishTask(
		actor: string,
		taskId: string,
		outcome: "done" | "cancelled",
		options?: {
			summary?: string;
			merge?: boolean;
			strategy?: WorktreeMergeStrategy;
			message?: string;
			actorGeneration?: number;
		},
	): Promise<FinishTaskResult>;
	getTaskText(options?: {
		taskId?: string;
		section?: "all" | "plan" | "assigned" | "ready" | "decisions" | "profiles";
		member?: string;
		module?: string;
		compactOverview?: boolean;
		excludeWorkflowIds?: ReadonlySet<string>;
	}): string;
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
	selfVerifySummary?: string;
	risksCount?: number;
}

export interface WorkflowDeliveryOutcome {
	suppressDefaultReceipt: boolean;
}

/** Side effects collected under the ledger lock and executed after it is released. */
interface Effects {
	dispatch: Array<{ nodeId: string; feedback?: string }>;
	runs: string[];
	abortRuns: string[];
	cancelTasks: Array<{ nodeId: string; taskId: string }>;
	blocked: Array<{ nodeId: string; reason: string }>;
}

const newEffects = (): Effects => ({ dispatch: [], runs: [], abortRuns: [], cancelTasks: [], blocked: [] });

interface EngineCtx {
	host: RuntimeHost;
	wfHistoryMap: Map<string, GraphWorkflowHistoryRecord>;
	taskHistoryMap: Map<string, TaskHistoryRecord>;
	now: number;
}

export function makeWorkflowId(): string {
	return `wf-${randomBytes(4).toString("hex")}`;
}

const runKey = (wfId: string, nodeId: string): string => `wf:${wfId}:${nodeId}`;

const ownRecordValue = <T>(record: Record<string, T>, key: string): T | undefined =>
	Object.hasOwn(record, key) ? record[key] : undefined;
const ownEdgeStateOf = (wf: GraphWorkflowRecord, edgeId: string): GraphEdgeState | undefined =>
	ownRecordValue(wf.edgeStates, edgeId);

function edgeState(wf: GraphWorkflowRecord, e: GraphEdge): GraphEdgeState {
	let st = ownEdgeStateOf(wf, e.id);
	if (!st) {
		st = { token: "none", runs: 0 };
		wf.edgeStates[e.id] = st;
	}
	return st;
}

function summarizeRoundNodes(wf: GraphWorkflowRecord): GraphRoundNodeSummary[] {
	return wf.nodeOrder
		.map((id) => ownNode(wf, id))
		.filter((n): n is GraphNodeRecord => Boolean(n))
		.map((n) => ({
			id: n.id,
			kind: n.kind,
			state: n.state,
			...(n.assignedMember ? { assignedMember: n.assignedMember } : {}),
			...(n.taskId ? { taskId: n.taskId } : {}),
			...(n.historyTaskIds?.length ? { historyTaskIds: n.historyTaskIds } : {}),
			...(n.verdict ? { verdict: n.verdict } : {}),
			activations: n.activations,
			...(n.outputSummary ? { outputSummary: n.outputSummary } : {}),
			...(n.outputPath ? { outputPath: n.outputPath } : {}),
		}));
}

// ---------------------------------------------------------------------------
// Scope & external upstream lookups
// ---------------------------------------------------------------------------

/** Refusal reason when a session-bound workflow request comes from a stale generation (`undefined` = allowed / no session). */
function staleWorkflowActor(host: RuntimeHost, actor: string, actorGeneration?: number): string | undefined {
	if (actorGeneration === undefined) return undefined;
	const verdict = verifyActorGeneration(host.reload(), actor, actorGeneration);
	return verdict.ok ? undefined : (verdict.reason ?? "Refused: the member session belongs to a previous generation");
}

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
	overrideManager = false,
): { ok: true; canonical: string; readOnlyRole: boolean; role: string } | { ok: false; message: string } {
	const trimmed = rawTarget.trim();
	if (!trimmed) return { ok: false, message: "Workflow node target must be non-empty." };
	const pool = resolvePoolInScope(team, trimmed, ownerDepartment);
	const deptTarget = resolveDepartmentManagerTarget(team, trimmed);
	const member = locate(team, trimmed);
	const prefix = stripPoolPrefix(trimmed);
	// Member ids/codenames and pool names share one target namespace (same fail-closed rule as createTask): a legacy
	// roster holding both must refuse a bare target at workflow creation instead of writing a workflow whose dispatch fails.
	if (pool && member && !prefix.explicitPrefix) {
		return {
			ok: false,
			message: `Refused: workflow target "${trimmed}" matches both member ${member.codename}(${member.name}) and pool "${pool.name}"; use "pool:${pool.name}" to target the pool or rename one of them.`,
		};
	}
	if (pool) {
		if (actor === "boss") {
			const gateReason = checkBossDirectPoolGate(team, pool, "create_wf", overrideManager);
			if (gateReason) return { ok: false, message: gateReason };
		}
		return {
			ok: true,
			// Keep an explicit `pool:` prefix so dispatch resolves the pool rather than re-hitting the ambiguous bare name.
			canonical: prefix.explicitPrefix ? `pool:${pool.name}` : pool.name,
			readOnlyRole: pool.role === "reviewer" || pool.role === "explorer",
			role: pool.role,
		};
	}
	if (deptTarget) {
		if (
			!deptTarget.explicitPrefix &&
			member &&
			(!deptTarget.ok || deptTarget.manager.name !== member.name)
		) {
			return {
				ok: false,
				message: `Refused: workflow target "${trimmed}" matches both member ${member.codename}(${member.name}) and department "${deptTarget.department}"; use "${member.name}" for the member or "dept:${deptTarget.department}" to route to the department's manager.`,
			};
		}
		if (!deptTarget.ok) {
			return { ok: false, message: deptTarget.reason };
		}
		const mgr = deptTarget.manager;
		const auth = authorize(team, { from: actor, action: "create_task", target: mgr.name });
		if (!auth.ok) return { ok: false, message: auth.reason ?? `Cannot target department "${deptTarget.department}" from ${actor}.` };
		if (actor === "boss") {
			const gateReason = checkBossDirectCommandGate(team, mgr.name, "create_wf", overrideManager);
			if (gateReason) return { ok: false, message: gateReason };
		}
		return {
			ok: true,
			canonical: mgr.name,
			readOnlyRole: false,
			role: mgr.role,
		};
	}
	if (!member) {
		const known = Object.keys(team.members).join(", ") || "(none)";
		return {
			ok: false,
			message: `Workflow target "${trimmed}" not found (team: ${known}).`,
		};
	}
	const auth = authorize(team, { from: actor, action: "create_task", target: member.name });
	if (!auth.ok) return { ok: false, message: auth.reason ?? `Cannot target "${trimmed}" from ${actor}.` };
	if (actor === "boss") {
		const gateReason = checkBossDirectCommandGate(team, member.name, "create_wf", overrideManager);
		if (gateReason) return { ok: false, message: gateReason };
	}
	return {
		ok: true,
		canonical: member.name,
		readOnlyRole: member.role === "reviewer" || member.role === "explorer",
		role: member.role,
	};
}

function buildWfHistoryMap(host: RuntimeHost): Map<string, GraphWorkflowHistoryRecord> {
	const map = new Map<string, GraphWorkflowHistoryRecord>();
	for (const rec of readWorkflowHistory(host.paths)) map.set(rec.id, rec);
	return map;
}

function buildTaskHistoryMap(host: RuntimeHost): Map<string, TaskHistoryRecord> {
	const map = new Map<string, TaskHistoryRecord>();
	for (const rec of readTaskHistory(host.paths)) map.set(rec.taskId, rec);
	return map;
}

function lookupExternalSource(
	host: RuntimeHost,
	sourceId: string,
	wfHistoryMap: Map<string, GraphWorkflowHistoryRecord>,
	taskHistoryMap: Map<string, TaskHistoryRecord>,
): {
	liveWf?: GraphWorkflowRecord;
	histWf?: GraphWorkflowHistoryRecord;
	liveTask?: AssignedTaskRecord;
	histTask?: TaskHistoryRecord;
} {
	const liveWf = ownWorkflow(readWorkflowLedger(host.paths), sourceId);
	if (liveWf) return { liveWf };
	const histWf = wfHistoryMap.get(sourceId);
	if (histWf) return { histWf };
	const liveTask = host.assignedTasks.get(sourceId);
	if (liveTask) return { liveTask };
	const histTask = taskHistoryMap.get(sourceId);
	return histTask ? { histTask } : {};
}

function verdictMatches(when: string, verdict: string | undefined): boolean {
	if (when === "always") return true;
	if (when === "pass") return verdict !== "fail";
	if (when === "fail") return verdict === "fail";
	return false;
}

function evaluateExternalEdge(ctx: EngineCtx, e: GraphEdge): GraphEdgeToken {
	const ext = lookupExternalSource(ctx.host, e.from, ctx.wfHistoryMap, ctx.taskHistoryMap);
	if (ext.liveWf) {
		if (ext.liveWf.status === "running") return "none";
		if (ext.liveWf.status === "cancelled") return "skipped";
		const singleNode =
			ext.liveWf.nodeOrder.length === 1 ? ownNode(ext.liveWf, ext.liveWf.nodeOrder[0]!) : undefined;
		const verdict = ext.liveWf.status === "blocked" || singleNode?.verdict === "fail" ? "fail" : "pass";
		return verdictMatches(e.when, verdict) ? "fired" : "skipped";
	}
	if (ext.histWf) {
		if (ext.histWf.status !== "completed") return "skipped";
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

function hasPendingExternal(host: RuntimeHost, wf: GraphWorkflowRecord): boolean {
	const liveLedger = readWorkflowLedger(host.paths);
	let wfHist: Map<string, GraphWorkflowHistoryRecord> | undefined;
	let taskHist: Map<string, TaskHistoryRecord> | undefined;
	return wf.edges.some((e) => {
		if (ownNode(wf, e.from)) return false;
		if ((ownEdgeStateOf(wf, e.id)?.token ?? "none") !== "none") return false;
		const extWf = ownWorkflow(liveLedger, e.from);
		if (extWf && extWf.status === "running") return true;
		if (host.pending.has(e.from) || host.assignedTasks.has(e.from)) return true;
		// Terminal sources (a non-running live workflow row, or a task/workflow already archived to history) still leave a
		// `token: "none"` edge when the settle wake was lost (crash/throw). `evaluateExternalEdge` can progress them, so the
		// workflow must stay reported active until reconciliation actually resolves the edge instead of stranding it inactive.
		if (extWf) return true;
		wfHist ??= buildWfHistoryMap(host);
		if (wfHist.has(e.from)) return true;
		taskHist ??= buildTaskHistoryMap(host);
		return taskHist.has(e.from);
	});
}

// ---------------------------------------------------------------------------
// Token routing (synchronous, inside the ledger lock)
// ---------------------------------------------------------------------------

function clearRoundOutcome(node: GraphNodeRecord): void {
	delete node.verdict;
	delete node.blockReason;
	delete node.selfVerifySummary;
	delete node.risksCount;
}

function activateNode(
	ctx: EngineCtx,
	wf: GraphWorkflowRecord,
	node: GraphNodeRecord,
	fx: Effects,
	feedback?: string,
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

	if (node.kind === "run") {
		node.state = "running";
		fx.runs.push(node.id);
		return true;
	}
	node.state = "running";
	fx.dispatch.push({ nodeId: node.id, ...(feedback ? { feedback } : {}) });
	return true;
}

/**
 * Re-enter the cycle closed by back-edge `back` (`back.from -> back.to`).
 *
 * Preserves `runs` counters on `back` and on any edge incident to `back.to` (such as an outer loop bound
 * like `audit -> fix (fail, max=2)`), while resetting strictly nested inner-loop counters so inner loops
 * start fresh on each outer iteration.
 */
function reenterLoop(
	ctx: EngineCtx,
	wf: GraphWorkflowRecord,
	back: GraphEdge,
	fx: Effects,
	feedback: string,
): void {
	const body = loopBody(wf, back.to, back.from);
	const forwardAdj = new Map<string, string[]>();
	for (const e of wf.edges) {
		if (e.back) continue;
		const list = forwardAdj.get(e.from);
		if (list) list.push(e.to);
		else forwardAdj.set(e.from, [e.to]);
	}
	const forwardClosure = (seeds: Iterable<string>): Set<string> => {
		const set = new Set(seeds);
		const queue = [...set];
		while (queue.length > 0) {
			const cur = queue.shift()!;
			for (const next of forwardAdj.get(cur) ?? []) {
				if (set.has(next)) continue;
				set.add(next);
				queue.push(next);
			}
		}
		return set;
	};
	const currentClosure = forwardClosure(body);
	// Nodes owned by an enclosing (outer) loop: re-entering a nested inner loop must not reset
	// outer-loop progress that is still in flight or already finished for this outer iteration.
	const outerOwned = new Set<string>();
	for (const e of wf.edges) {
		if (!e.back || e.id === back.id || !ownNode(wf, e.from) || !ownNode(wf, e.to)) continue;
		const outerClosure = forwardClosure(loopBody(wf, e.to, e.from));
		if (!outerClosure.has(back.to) || !currentClosure.has(e.from)) continue;
		for (const id of outerClosure) {
			if (!body.has(id)) outerOwned.add(id);
		}
	}
	// Nodes the new round can reach again: the forward path body plus any parallel side branches or
	// downstream chains reachable from it (excluding enclosing-loop nodes). Already-completed side
	// branches (e.g. `b -> d` next to the loop gate `b -> c`) would otherwise stay terminal and
	// silently drop the next round's token.
	const resetSet = new Set(body);
	for (const id of currentClosure) {
		if (resetSet.has(id) || outerOwned.has(id)) continue;
		resetSet.add(id);
	}
	// Adjacency restricted to the loop body and excluding the header `back.to`: an edge whose return path stays
	// inside this region belongs to a cycle strictly inside the current loop.
	const innerAdj = new Map<string, string[]>();
	// Full internal adjacency, used to detect edges that also lie on a cycle closed through the header.
	const graphAdj = new Map<string, string[]>();
	for (const e of wf.edges) {
		const all = graphAdj.get(e.from) ?? [];
		all.push(e.to);
		graphAdj.set(e.from, all);
		if (e.from === back.to || e.to === back.to) continue;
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
	// True when `e` also lies on a cycle closed through the header `back.to`: an overlapping loop that shares
	// this edge with the re-entered outer cycle (e.g. `y -> z` on both `h -> x -> y -> z -> h` and
	// `y -> z -> w -> y`). Such a shared edge must keep its `runs` counter because its bound spans the outer
	// loop too; resetting it on outer re-entry would let the outer cycle run without bound. Conservative: it
	// requires both a path from `e.to` back to the header avoiding `e.from` and a path from the header to
	// `e.from` avoiding `e.to` (a cycle through the header needs internally vertex-disjoint such paths).
	const liesOnHeaderCycle = (e: GraphEdge): boolean => {
		if (!reachable(graphAdj, e.to, back.to, new Set([e.from]))) return false;
		return reachable(graphAdj, back.to, e.from, new Set([e.to]));
	};
	for (const id of resetSet) {
		const n = ownNode(wf, id);
		if (!n || id === back.to) continue;
		if (n.state === "running" && n.kind === "run") {
			fx.abortRuns.push(id);
		}
		if (n.kind === "agent" && n.taskId) {
			if (n.state === "running") fx.cancelTasks.push({ nodeId: n.id, taskId: n.taskId });
			n.historyTaskIds = [...(n.historyTaskIds ?? []), n.taskId];
			delete n.taskId;
			delete n.assignedMember;
		}
		n.state = "waiting";
		clearRoundOutcome(n);
		n.updatedAt = ctx.now;
	}
	for (const e of wf.edges) {
		if (e.id === back.id) continue;
		const st = edgeState(wf, e);
		// Reset tokens on forward edges inside/leaving the reset set so they re-fire cleanly.
		if (!e.back && resetSet.has(e.from)) {
			st.token = "none";
		}
		// Reset run counters ONLY on strictly inner cycles: the edge must remain on a cycle inside the body
		// with `back.to` removed (so outer-loop bound edges, even when not adjacent to `back.to`, keep their
		// count), and must not also lie on a cycle through the header (overlapping loops sharing the edge).
		if (
			body.has(e.from) &&
			body.has(e.to) &&
			e.from !== back.to &&
			e.to !== back.to &&
			reachable(innerAdj, e.to, e.from) &&
			!liesOnHeaderCycle(e)
		) {
			st.runs = 0;
		}
	}
	const target = ownNode(wf, back.to);
	if (!target) return;
	if (target.state === "running" && target.kind === "run") {
		fx.abortRuns.push(target.id);
	}
	if (target.state === "running" && target.kind === "agent" && target.taskId) {
		fx.cancelTasks.push({ nodeId: target.id, taskId: target.taskId });
	}
	target.state = "waiting";
	target.enteredVia = back.id;
	activateNode(ctx, wf, target, fx, feedback);
}

/**
 * Route a completed node's outgoing edges based on its recorded outcome (`verdict`).
 *
 * Checks `max=N` budget on ANY matched edge (whether forward or back-edge!), so `audit -> fix (fail, max=2)`
 * stops cleanly after 2 failed fix rounds without launching a wasted 3rd fix.
 */
function routeCompletion(
	ctx: EngineCtx,
	wf: GraphWorkflowRecord,
	node: GraphNodeRecord,
	fx: Effects,
	failReason?: string,
): void {
	const outs = wf.edges.filter((e) => e.from === node.id);
	const matched = outs.filter((e) => edgeMatchesOutcome(e, node));

	// Check cycle budget on EVERY matched edge that carries `max=N` (forward OR back!).
	for (const e of matched) {
		if (e.max === undefined) continue;
		const st = edgeState(wf, e);
		if (st.runs >= e.max) {
			const reason = `loop limit reached on ${e.from} -> ${e.to} (${st.runs}/${e.max})${failReason ? `: ${failReason}` : ""}`;
			node.state = "blocked";
			node.blockReason = reason;
			fx.blocked.push({ nodeId: node.id, reason });
			return;
		}
	}

	const back = matched.find((e) => e.back);
	if (back) {
		const st = edgeState(wf, back);
		st.runs += 1;
		st.token = "fired";
		const bound = back.max !== undefined ? `${st.runs}/${back.max}` : `#${st.runs}`;
		const header = `[workflow ${wf.id} · loop ${back.from} → ${back.to} ${bound}]`;
		const detail = failReason ?? node.outputSummary ?? "";
		reenterLoop(ctx, wf, back, fx, `${header}\n${redactCommandSecrets(detail)}`.trim());
		return;
	}

	const isStandaloneReadOnlyEval =
		wf.nodeOrder.length === 1 && outs.length === 0 && node.kind === "agent" && node.readOnly === true && !wf.worktreeId;
	// A writable agent node with explicit pass/fail edges routes by verdict just like a verdict node
	// (`nodeRequiresExplicitVerdict`), so an unhandled fail verdict must block instead of settling.
	const isVerdictGate =
		isVerdictNode(node) || (node.kind === "agent" && outs.some((e) => e.when === "pass" || e.when === "fail"));
	if (matched.length === 0 && isVerdictGate && node.verdict === "fail" && !isStandaloneReadOnlyEval) {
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

/** Advance joins to a fixed point: resolve external edges, activate entry nodes, skip all-null joins, activate satisfied joins. */
function advanceInLock(ctx: EngineCtx, wf: GraphWorkflowRecord, fx: Effects, activateEntries = false): boolean {
	let dirty = false;
	if (activateEntries) {
		for (const id of wf.entryNodes) {
			const node = ownNode(wf, id);
			if (!node || node.state !== "waiting") continue;
			if (activateNode(ctx, wf, node, fx)) dirty = true;
		}
	}
	let changed = true;
	while (changed) {
		changed = false;
		for (const e of wf.edges) {
			if (ownNode(wf, e.from)) continue;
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
			const node = ownNode(wf, id);
			if (!node || node.state !== "waiting") continue;
			const fwdIn = wf.edges.filter((e) => e.to === id && !e.back);
			if (fwdIn.length === 0) continue;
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
	wfHistoryMap: Map<string, GraphWorkflowHistoryRecord>,
	taskHistoryMap: Map<string, TaskHistoryRecord>,
): string | undefined {
	const incoming = wf.edges.filter(
		(e) =>
			e.to === node.id &&
			ownEdgeStateOf(wf, e.id)?.token === "fired" &&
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

		const up = ownNode(wf, edge.from);
		let label = edge.from;
		let verdictText = "";
		let summaryText = "";
		let absPath: string | undefined;
		if (up) {
			const who = up.assignedMember ? host.codenameOf(up.assignedMember) : up.target;
			label = `${up.id} (${up.kind}${who ? ` · ${who}` : ""}${up.taskId ? ` · ${up.taskId}` : ""})`;
			if (up.verdict) verdictText = ` · verdict=${up.verdict}`;
			summaryText = up.outputSummary?.trim() ?? "";
			absPath = resolveAbsPath(host, up.outputPath);
		} else {
			const ext = lookupExternalSource(host, edge.from, wfHistoryMap, taskHistoryMap);
			if (ext.liveWf) {
				label = `${ext.liveWf.id}${ext.liveWf.name ? ` (${ext.liveWf.name})` : ""}`;
				const lastOut = ext.liveWf.outputNodes
					.map((nid) => ownNode(ext.liveWf!, nid))
					.find((n) => n?.outputSummary || n?.outputPath);
				summaryText = lastOut?.outputSummary ?? "";
				absPath = resolveAbsPath(host, lastOut?.outputPath);
			} else if (ext.histWf) {
				label = `${ext.histWf.id}${ext.histWf.name ? ` (${ext.histWf.name})` : ""}`;
				const lastOut = ext.histWf.nodeSummary.slice().reverse().find((n) => n.outputSummary || n.outputPath);
				summaryText = lastOut?.outputSummary ?? "";
				absPath = resolveAbsPath(host, lastOut?.outputPath);
			} else if (ext.liveTask) {
				label = `${ext.liveTask.taskId} (${host.codenameOf(ext.liveTask.target)})`;
				if (ext.liveTask.deliverableVerdict) verdictText = ` · verdict=${ext.liveTask.deliverableVerdict}`;
				summaryText = ext.liveTask.lastReportText?.trim() ?? "";
				absPath = resolveAbsPath(host, ext.liveTask.deliverablePath ?? ext.liveTask.reportPath);
			} else if (ext.histTask) {
				label = `${ext.histTask.taskId} (${ext.histTask.targetLabel})`;
				summaryText = ext.histTask.summary?.trim() ?? "";
				absPath = resolveAbsPath(host, ext.histTask.deliverablePath ?? ext.histTask.reportPath);
			}
		}
		const refTag = edge.ref ? ` · ref #${edge.ref}` : "";
		const loopTag = edge.back ? " · loop feedback" : "";
		const lines = [`- ${label}${verdictText}${refTag}${loopTag}`];
		if (mode === "full" && absPath) {
			const text = readRegularFileSync(absPath);
			const raw = text === undefined ? undefined : redactCommandSecrets(text.trim());
			if (raw) lines.push(`  output:\n${clipText(raw, MAX_UPSTREAM_FULL_CHARS, "\n… [truncated]")}`);
			else if (summaryText) lines.push(`  summary: ${clipText(redactCommandSecrets(summaryText), MAX_UPSTREAM_SUMMARY_CHARS, "…")}`);
		} else if (summaryText) {
			lines.push(`  summary: ${clipText(redactCommandSecrets(summaryText), MAX_UPSTREAM_SUMMARY_CHARS, "…")}`);
		}
		if (absPath) lines.push(`  deliverable: ${absPath}`);
		entries.push(lines.join("\n"));
	}
	return entries.length ? `[UPSTREAM]\n${entries.join("\n")}` : undefined;
}

function buildWorkflowWorktreeSubjectBlock(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
	files: string[],
): string | undefined {
	if (!wf.worktreeId) return undefined;
	const wt = host.worktreeOf(wf.worktreeId);
	if (!wt || isDepartmentWorktree(wt) || !existsSync(wt.path)) return undefined;
	const lines = [`[WORKFLOW WORKTREE] ${wf.id}${wf.contributors.length ? ` · writers: ${wf.contributors.join(", ")}` : ""}`];
	lines.push(`Worktree: ${wt.path} (branch: ${wt.branch}, base: ${wt.base})`);
	const diff = formatDeliverWorktreeDiffDetailed(wt);
	if (diff?.text) lines.push(clipText(redactCommandSecrets(diff.text), 2_400, "\n… [diff truncated]"));
	// Attach latest write node's deliverable as read-only reference if present.
	const lastWrite = [...wf.nodeOrder]
		.reverse()
		.map((id) => ownNode(wf, id))
		.find((n) => n && isWriteNode(n) && n.outputPath);
	const deliv = resolveAbsPath(host, lastWrite?.outputPath);
	if (deliv) {
		lines.push(`Latest write deliverable: ${deliv}`);
		if (!files.includes(deliv)) files.push(deliv);
	}
	return lines.join("\n");
}

function workflowOwnerOwnWorktreesDir(host: RuntimeHost, owner: string): string | undefined {
	if (owner === "boss") return undefined;
	try {
		const member = findMember(host.reload(), owner);
		if (!member) return undefined;
		return memberWorktreesDir(host.paths, member.name, member.generation, member.sessionFile);
	} catch {
		return undefined;
	}
}

function workflowRunGuardBaseCwd(
	host: RuntimeHost,
	wfId: string,
	ownerDepartment: string,
	existing?: GraphWorkflowRecord,
): string {
	if (existing) {
		const target = resolveWorkflowRunTarget(host, existing);
		if (target.isolated || target.cwd !== host.cwd) return target.cwd;
	}
	if (ownerDepartment) {
		const deptWt = host.departmentWorktreeOf(ownerDepartment);
		if (deptWt && existsSync(deptWt.path)) return deptWt.path;
	}
	return worktreePath(host.cwd, wfId, host.paths.teamName);
}

function firstBlockedNonBossRunCommand(
	host: RuntimeHost,
	owner: string,
	wfId: string,
	baseCwd: string,
	commands: readonly string[],
): { command: string; reason: string; isCrossWorktree: boolean } | undefined {
	if (owner === "boss") return undefined;
	const ownerMember = host.team.members[owner];
	const ownWorktreesDir = workflowOwnerOwnWorktreesDir(host, owner);
	const policy = deriveExecutionPolicy({
		actor: {
			kind: "member",
			name: owner,
			role: ownerMember?.role ?? "worker",
			...(ownerMember?.generation !== undefined ? { generation: ownerMember.generation } : {}),
		},
		cwd: baseCwd,
		repoRoot: host.cwd,
		hasWorktreeLock: true,
		boundWorktreeId: wfId,
		...(ownWorktreesDir ? { ownWorktreesDir } : {}),
		openTasks: [...host.assignedTasks.values()],
		enableReadonlySandbox: false,
	});
	for (const command of commands) {
		const auth = authorizeShellCommand(policy, command, { applyEnvPrefix: false });
		if (!auth.allow) {
			return {
				command,
				reason: auth.reason,
				isCrossWorktree: auth.reason === WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON,
			};
		}
	}
	return undefined;
}

function validateNonBossRunNodes(
	host: RuntimeHost,
	owner: string,
	ownerDepartment: string,
	wfId: string,
	nodes: Record<string, GraphNodeRecord>,
	existing?: GraphWorkflowRecord,
): { ok: true } | { ok: false; message: string } {
	if (owner === "boss") return { ok: true };
	const baseCwd = workflowRunGuardBaseCwd(host, wfId, ownerDepartment, existing);
	for (const node of Object.values(nodes)) {
		if (node.kind !== "run" || !node.run?.length) continue;
		const bad = firstBlockedNonBossRunCommand(host, owner, wfId, baseCwd, node.run);
		if (bad) {
			return {
				ok: false,
				message: bad.isCrossWorktree
					? `Refused: run node "${node.id}" attempts a cross-worktree write (main repository root or another worktree) from a non-boss workflow: ${clipText(redactCommandSecrets(bad.command), 120, "…")}`
					: `Refused: run node "${node.id}" blocked by execution policy: ${bad.reason}`,
			};
		}
	}
	return { ok: true };
}

function nodeUsesPipelineWorktree(host: RuntimeHost, node: GraphNodeRecord): boolean {
	if (node.kind !== "agent" || node.readOnly || node.isolate === false) return false;
	const targetMember = findMember(host.team, node.target ?? "");
	return targetMember?.role !== "manager";
}

function runNodeIsReadOnly(node: GraphNodeRecord, baseCwd: string): boolean {
	if (node.kind !== "run" || !node.run?.length) return false;
	return node.run.every((command) => isReadOnlyCommand(command, baseCwd));
}

function workflowHasMutatingRun(host: RuntimeHost, wf: GraphWorkflowRecord): boolean {
	const baseCwd = resolveWorkflowRunTarget(host, wf).cwd;
	return wf.nodeOrder.some((id) => {
		const node = ownNode(wf, id);
		if (!node || node.kind !== "run" || !node.run?.length) return false;
		return !runNodeIsReadOnly(node, baseCwd);
	});
}

/**
 * Whether a workflow runs inside its own pipeline worktree (`wf.worktreeId === wf.id`):
 * - any write agent step that dispatches into the shared pipeline worktree, or
 * - a non-boss workflow with a run node that is not purely read-only (its writes must stay in the
 *   workflow worktree instead of the department main-branch worktree).
 * Pure read-only pipelines and boss run-only pipelines keep their legacy directory semantics (no worktree).
 */
function workflowNeedsPipelineWorktree(host: RuntimeHost, wf: GraphWorkflowRecord): boolean {
	const hasWriteAgent = wf.nodeOrder.some((id) => {
		const node = ownNode(wf, id);
		return Boolean(node && nodeUsesPipelineWorktree(host, node));
	});
	if (hasWriteAgent) return true;
	if (wf.owner === "boss") return false;
	return workflowHasMutatingRun(host, wf);
}

type EnsureWorkflowWorktreeResult =
	| { ok: true; wf: GraphWorkflowRecord; nonGit?: boolean; message?: string; warning?: string }
	| { ok: false; message: string };

/** Allocate (idempotently) the shared pipeline worktree and persist `wf.worktreeId`; non-git repos are reported, not thrown. */
function ensureWorkflowPipelineWorktree(host: RuntimeHost, wf: GraphWorkflowRecord): EnsureWorkflowWorktreeResult {
	const existing = wf.worktreeId ? host.worktreeOf(wf.worktreeId) : undefined;
	if (existing && !isDepartmentWorktree(existing) && existsSync(existing.path)) {
		return { ok: true, wf };
	}
	const ensured = host.ensureWorkflowWorktree(wf.id, {
		owner: wf.owner,
		ownerDepartment: wf.ownerDepartment,
		assigner: wf.owner,
	});
	if (!ensured.ok) {
		if (ensured.message.includes("not inside a git repository")) {
			return { ok: true, wf, nonGit: true, message: ensured.message };
		}
		return { ok: false, message: ensured.message };
	}
	let next = wf;
	if (wf.worktreeId !== wf.id) {
		mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
			const live = ownWorkflow(ledger, wf.id);
			if (live && live.worktreeId !== wf.id) {
				live.worktreeId = wf.id;
				live.updatedAt = Date.now();
				markDirty();
			}
		});
		next = ownWorkflow(readWorkflowLedger(host.paths), wf.id) ?? { ...wf, worktreeId: wf.id };
	}
	return { ok: true, wf: next, ...(ensured.warning ? { warning: ensured.warning } : {}) };
}

function resolveWorkflowRunTarget(host: RuntimeHost, wf: GraphWorkflowRecord): {
	cwd: string;
	targetDir: string;
	baseBranch?: string;
	isolated: boolean;
} {
	if (wf.worktreeId) {
		const wt = host.worktreeOf(wf.worktreeId);
		if (wt && !isDepartmentWorktree(wt) && existsSync(wt.path)) {
			let targetDir = host.cwd;
			const deptName = host.resolveWorktreeDepartment(wt);
			const deptWt = deptName ? host.departmentWorktreeOf(deptName) : undefined;
			if (deptWt && existsSync(deptWt.path)) targetDir = deptWt.path;
			return {
				cwd: wt.path,
				targetDir,
				...(wt.base ? { baseBranch: wt.base } : {}),
				isolated: true,
			};
		}
	}
	if (wf.ownerDepartment) {
		const deptWt = host.departmentWorktreeOf(wf.ownerDepartment);
		if (deptWt && existsSync(deptWt.path)) {
			return { cwd: deptWt.path, targetDir: deptWt.path, isolated: false };
		}
	}
	return { cwd: host.cwd, targetDir: host.cwd, isolated: false };
}

// ---------------------------------------------------------------------------
// Cards & Rendering
// ---------------------------------------------------------------------------

function describeForRender(host: RuntimeHost): (node: GraphNodeRecord) => string | undefined {
	return (node) => {
		if (node.assignedMember && node.assignedMember !== node.target) {
			return `→ ${host.codenameOf(node.assignedMember)}`;
		}
		return undefined;
	};
}

function renderGraph(host: RuntimeHost, wf: GraphWorkflowRecord, compactSingle = false): string {
	return renderWorkflowGraph(wf, {
		describe: describeForRender(host),
		compactSingle,
	});
}

function formatGateSummary(results: readonly AcceptanceCheckResult[]): string {
	return results
		.map((r) => `${r.ok ? "✓" : "✗"} ${clipText(redactCommandSecrets(r.command), 56, "…")} (${(r.durationMs / 1000).toFixed(1)}s)`)
		.join(" · ");
}

function formatWorktreeSummaryLine(host: RuntimeHost, wf: GraphWorkflowRecord): string | undefined {
	if (!wf.worktreeId) return undefined;
	const wt = host.worktreeOf(wf.worktreeId);
	if (!wt || isDepartmentWorktree(wt) || !existsSync(wt.path)) return undefined;
	const diff = formatDeliverWorktreeDiffDetailed(wt);
	const parts: string[] = [`Worktree: ${wt.path} (${wt.branch})`];
	if (diff?.stat) {
		parts.push(`Diff: ${diff.stat.files} file(s) +${diff.stat.added}/-${diff.stat.deleted}`);
	}
	const targetInfo = resolveWorkflowRunTarget(host, wf);
	const drift = computeIntegrationDrift({
		worktreePath: wt.path,
		targetDir: targetInfo.targetDir,
		...(targetInfo.baseBranch ? { baseBranch: targetInfo.baseBranch } : {}),
		...(diff?.touchedFiles ? { taskFiles: diff.touchedFiles } : {}),
	});
	if (drift.overlappingFiles.length > 0) {
		parts.push(`Drift: OVERLAP (${drift.overlappingFiles.slice(0, 4).join(", ")})`);
	} else if (drift.aheadCommits > 0 || drift.diverged) {
		parts.push(`Drift: ${drift.summary}`);
	} else {
		parts.push("Drift: none");
	}
	return parts.join(" · ");
}

function buildSettlementWorkflowInput(host: RuntimeHost, wf: GraphWorkflowRecord): SettlementWorkflowInput {
	const wt = wf.worktreeId ? host.worktreeOf(wf.worktreeId) : host.worktreeOf(wf.id);
	const hasLiveWt = Boolean(wt && !isDepartmentWorktree(wt) && existsSync(wt.path));
	const diffDetail = hasLiveWt && wt ? formatDeliverWorktreeDiffDetailed(wt) : undefined;
	const targetInfo = hasLiveWt ? resolveWorkflowRunTarget(host, wf) : undefined;
	const drift =
		hasLiveWt && wt && targetInfo
			? computeIntegrationDrift({
					worktreePath: wt.path,
					targetDir: targetInfo.targetDir,
					...(targetInfo.baseBranch ? { baseBranch: targetInfo.baseBranch } : {}),
					...(diffDetail?.touchedFiles ? { taskFiles: diffDetail.touchedFiles } : {}),
				})
			: undefined;
	const verificationEntries = collectWorkflowVerificationIds(wf).flatMap(
		(vid) => readTaskVerification(host.paths, vid).entries,
	);
	const liveFingerprint =
		hasLiveWt && wt && verificationEntries.length > 0 ? computeWorktreeContentFingerprint(wt.path) : undefined;

	return {
		wf,
		formatMember: (name: string) => (name === "boss" ? "boss" : `${host.codenameOf(name)}(${name})`),
		projectRoot: host.paths.projectRoot,
		...(diffDetail?.stat
			? {
					diff: {
						files: diffDetail.stat.files,
						added: diffDetail.stat.added,
						deleted: diffDetail.stat.deleted,
						...(diffDetail.stat.binary ? { binary: diffDetail.stat.binary } : {}),
						...(diffDetail.touchedFiles?.length ? { touchedFiles: diffDetail.touchedFiles } : {}),
					},
				}
			: {}),
		...(drift
			? {
					drift: {
						aheadCommits: drift.aheadCommits,
						diverged: drift.diverged,
						overlappingFiles: drift.overlappingFiles,
						summary: drift.summary,
					},
				}
			: {}),
		...(verificationEntries.length > 0 ? { verificationEntries } : {}),
		...(liveFingerprint ? { liveFingerprint } : {}),
	};
}

function formatCompletedOrSettlementCard(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
	awaitingSettlement: boolean,
): string {
	const isSimpleSingle = wf.isSingleShortcut === true && wf.nodeOrder.length === 1 && wf.round === 1;
	const heading = awaitingSettlement ? "[WF DONE]" : "[WF COMPLETED]";
	const roundTag = wf.round > 1 ? ` · round #${wf.round}` : "";
	const singleNode = wf.nodeOrder.length === 1 ? ownNode(wf, wf.nodeOrder[0]!) : undefined;
	const verdictTag = !awaitingSettlement && singleNode?.verdict === "fail" ? " · verdict: fail" : "";
	const title = `${heading} ${wf.id}${wf.name ? ` · ${wf.name}` : ""}${roundTag}${verdictTag}`;
	const lines: string[] = [title];
	if (!isSimpleSingle) {
		lines.push(renderGraph(host, wf));
	}
	if (wf.contributors.length > 0) {
		const who = wf.contributors.map((m) => `${host.codenameOf(m)}(${m})`).join(", ");
		lines.push(`Writers: ${who}`);
	}
	const wtLine = formatWorktreeSummaryLine(host, wf);
	if (wtLine) lines.push(wtLine);

	const outputNodes = wf.outputNodes
		.map((id) => ownNode(wf, id))
		.filter((n): n is GraphNodeRecord => Boolean(n && n.state !== "skipped" && n.state !== "waiting"));
	const shownNodes =
		outputNodes.length > 0
			? outputNodes
			: wf.nodeOrder
					.map((id) => ownNode(wf, id))
					.filter((n): n is GraphNodeRecord => Boolean(n && (n.outputSummary || n.outputPath)));

	for (const n of shownNodes.slice(0, 6)) {
		const who = n.assignedMember ? `${host.codenameOf(n.assignedMember)}` : (n.target ?? "");
		const relPath = n.outputPath
			? ` · ${isAbsolute(n.outputPath) ? relative(host.paths.projectRoot, n.outputPath) : n.outputPath}`
			: "";
		const summary =
			n.kind === "run" && n.gateResults?.length
				? formatGateSummary(n.gateResults)
				: clipText(redactCommandSecrets(n.outputSummary ?? ""), 240, "…");
		const prefix = isSimpleSingle ? (who ? `${who}: ` : "") : `- ${n.id}${who ? ` (${who})` : ""}: `;
		lines.push(`${prefix}${summary || "(done)"}${relPath}`);
	}

	if (awaitingSettlement) {
		lines.push(
			`[next] finish_wf({ wfId: "${wf.id}", merge: true }) | create_wf({ wfId: "${wf.id}", ... }) | finish_wf({ wfId: "${wf.id}", outcome: "cancelled" })`,
		);
	} else {
		lines.push("(auto-completed; no finish_wf needed)");
	}
	return lines.join("\n");
}

function formatCancelledCard(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
	reason: string,
): string {
	const roundTag = wf.round > 1 ? ` · round #${wf.round}` : "";
	const isSimpleSingle = wf.isSingleShortcut === true && wf.nodeOrder.length === 1 && wf.round === 1;
	const lines = [`[WF CANCELLED] ${wf.id}${wf.name ? ` · ${wf.name}` : ""}${roundTag}`];
	if (!isSimpleSingle) lines.push(renderGraph(host, wf));
	if (wf.contributors.length > 0) {
		lines.push(`Writers: ${wf.contributors.map((m) => `${host.codenameOf(m)}(${m})`).join(", ")}`);
	}
	lines.push(`Reason: ${clipText(redactCommandSecrets(reason), 500, "…")}`);
	lines.push("[next] create_wf(...) (archived; omit wfId to start a new workflow)");
	return lines.join("\n");
}

function formatBlockedCard(host: RuntimeHost, wf: GraphWorkflowRecord, node: GraphNodeRecord, reason: string): string {
	const roundTag = wf.round > 1 ? ` · round #${wf.round}` : "";
	const lines = [`[WF BLOCKED] ${wf.id}${wf.name ? ` · ${wf.name}` : ""}${roundTag} · node "${node.id}" (${node.kind})`];
	if (wf.contributors.length > 0) {
		lines.push(`Writers: ${wf.contributors.map((m) => `${host.codenameOf(m)}(${m})`).join(", ")}`);
	}
	const wtLine = formatWorktreeSummaryLine(host, wf);
	if (wtLine) lines.push(wtLine);
	lines.push(`Reason: ${clipText(redactCommandSecrets(reason), 500, "…")}`);
	if (node.gateResults?.length) {
		lines.push(`Run: ${formatGateSummary(node.gateResults)}`);
		const failed = node.gateResults.find((r) => !r.ok);
		if (failed?.errorSnippet) lines.push(`Error: ${clipText(redactCommandSecrets(failed.errorSnippet), 320, "…")}`);
	}
	lines.push(
		`[next] create_wf({ wfId: "${wf.id}", ... }) | finish_wf({ wfId: "${wf.id}", outcome: "cancelled" })`,
	);
	return lines.join("\n");
}

function notifyWorkflowOwner(
	host: RuntimeHost,
	hooks: Pick<WorkflowEngineHooks, "announceToBoss" | "deliverReceipt">,
	wf: GraphWorkflowRecord,
	text: string,
	options: { urgent: boolean; eventType: "delivery" | "blocker" },
): void {
	if (wf.owner === "boss") {
		hooks.announceToBoss(text, options.urgent, {
			taskId: wf.id,
			settlesTask: true,
			deferrable: !options.urgent,
			eventType: options.eventType,
		});
		return;
	}
	let route = wf.owner;
	if (wf.ownerDepartment) {
		const dept = departmentBy(host.team, wf.ownerDepartment);
		if (dept?.manager && host.team.members[dept.manager] && !host.stoppingMembers.has(dept.manager)) {
			route = dept.manager;
		}
	}
	hooks.deliverReceipt(route, text, {
		taskId: wf.id,
		department: wf.ownerDepartment || undefined,
		urgent: options.urgent,
		settlesTask: true,
		deferrable: !options.urgent,
		eventType: options.eventType,
	});
}

function archiveWorkflow(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
	status: "completed" | "cancelled",
	options: { reason?: string; mergedAt?: number; finishedAt?: number } = {},
): { ok: true } | { ok: false; message: string } {
	const record: GraphWorkflowHistoryRecord = {
		version: 3,
		id: wf.id,
		...(wf.name ? { name: wf.name } : {}),
		owner: wf.owner,
		ownerDepartment: wf.ownerDepartment,
		...(wf.parentWfId ? { parentWfId: wf.parentWfId } : {}),
		round: wf.round,
		reworkCount: wf.reworkCount,
		contributors: [...wf.contributors],
		...(wf.worktreeId ? { worktreeId: wf.worktreeId } : {}),
		...(options.mergedAt ? { mergedAt: options.mergedAt } : {}),
		status,
		nodeCount: wf.nodeOrder.length,
		edgeCount: wf.edges.length,
		createdAt: wf.createdAt,
		...(wf.enteredSettlementAt !== undefined ? { enteredSettlementAt: wf.enteredSettlementAt } : {}),
		// The terminal transition stamped updatedAt, so a retried/reconciled archive keeps the original finish time.
		finishedAt: options.finishedAt ?? wf.updatedAt,
		...(options.reason ? { reason: options.reason } : {}),
		nodeSummary: summarizeRoundNodes(wf),
		...(wf.roundsHistory?.length ? { roundsHistory: wf.roundsHistory } : {}),
		topology: archivedTopologyOf(wf),
	};
	try {
		// Single state-lock transaction (append history, then drop the ledger row); a throwing append keeps the ledger row intact.
		archiveWorkflowRecord(host.paths, record);
	} catch (error) {
		return { ok: false, message: error instanceof Error ? error.message : String(error) };
	}
	// Clean up per-workflow merge/verification artifacts (including prior rounds & steps) once durably archived.
	clearPendingWorktreeMergeMarker(host.paths, wf.id);
	const verIdsToClear = new Set<string>([wf.id]);
	if (wf.worktreeId) {
		clearPendingWorktreeMergeMarker(host.paths, wf.worktreeId);
		verIdsToClear.add(wf.worktreeId);
	}
	for (const n of Object.values(wf.nodes)) {
		if (n.taskId) verIdsToClear.add(n.taskId);
		for (const hid of n.historyTaskIds ?? []) verIdsToClear.add(hid);
	}
	for (const round of wf.roundsHistory ?? []) {
		for (const ns of round.nodeSummary) {
			if (ns.taskId) verIdsToClear.add(ns.taskId);
			for (const hid of ns.historyTaskIds ?? []) verIdsToClear.add(hid);
		}
	}
	for (const vid of verIdsToClear) {
		clearTaskVerification(host.paths, vid);
	}
	return { ok: true };
}

function workflowParticipantMembers(host: RuntimeHost, wf: GraphWorkflowRecord): string[] {
	const team = host.reload();
	const names = new Set<string>();
	const add = (candidate: string | undefined): void => {
		if (!candidate || candidate === "boss") return;
		if (team.members[candidate]) names.add(candidate);
	};
	for (const c of wf.contributors) add(c);
	for (const n of Object.values(wf.nodes)) {
		add(n.assignedMember);
		if (n.kind === "agent") add(n.target);
	}
	return [...names];
}

function workflowParticipantPools(host: RuntimeHost, wf: GraphWorkflowRecord): string[] {
	const team = host.reload();
	const pools = new Set<string>();
	for (const n of Object.values(wf.nodes)) {
		const nodePool = n.kind === "agent" && n.target ? poolBy(team, n.target) : undefined;
		if (nodePool) pools.add(nodePool.name);
		if (n.assignedMember) {
			const memberPool = team.members[n.assignedMember]?.pool;
			if (memberPool && poolBy(team, memberPool)) pools.add(memberPool);
		}
	}
	return [...pools];
}

function clearAutoReleasePendingForWorkflow(host: RuntimeHost, wf: GraphWorkflowRecord): void {
	for (const memberName of workflowParticipantMembers(host, wf)) {
		host.clearAutoReleasePending(memberName);
	}
}

async function releaseTemporaryParticipantsForWorkflow(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
	actor: string,
): Promise<string[]> {
	if (host.stopped || host.closing || host.isPaused) return [];
	const notes: string[] = [];
	const seenNotes = new Set<string>();
	const pools = workflowParticipantPools(host, wf);
	for (const memberName of workflowParticipantMembers(host, wf)) {
		const res = await host
			.releaseTemporaryAfterTask(memberName, { actor, triggeredByTaskId: wf.id })
			.catch(() => ({ released: false as const, note: undefined }));
		if (res.note && !seenNotes.has(res.note)) {
			seenNotes.add(res.note);
			notes.push(res.note);
		}
	}
	for (const poolName of pools) {
		await host.onPoolTaskSettled(poolName).catch(() => {});
	}
	return notes;
}

function evictStaleWorkflowNotifications(host: RuntimeHost, wf: GraphWorkflowRecord): void {
	const ids = new Set<string>([wf.id]);
	for (const n of Object.values(wf.nodes)) {
		if (n.taskId) ids.add(n.taskId);
		for (const hid of n.historyTaskIds ?? []) ids.add(hid);
	}
	for (const round of wf.roundsHistory ?? []) {
		for (const ns of round.nodeSummary) {
			if (ns.taskId) ids.add(ns.taskId);
			for (const hid of ns.historyTaskIds ?? []) ids.add(hid);
		}
	}
	for (const id of ids) {
		host.evictStaleNotificationsForTask(id);
	}
}

/**
 * Shared close-out for every successful terminal archive (`finish_wf` done/cancel, auto-completed/cancelled
 * quiescence, terminal-leftover retry and startup/resume reconciliation): evict stale buffered notifications,
 * wake downstream workflows bound to the settled workflow, release its temporary participants (the release guard
 * keeps any member still referenced by another open workflow, and passes this workflow id so its already-removed
 * ledger row never counts as an open reference), settle participant pools, then sweep deferred holds.
 */
async function finishArchivedWorkflowCloseout(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	wf: GraphWorkflowRecord,
	actor: string,
): Promise<string[]> {
	evictStaleWorkflowNotifications(host, wf);
	await triggerDownstreamWorkflows(host, hooks, wf.id);
	const tempNotes = await releaseTemporaryParticipantsForWorkflow(host, wf, actor);
	const sweepNotes =
		!host.stopped && !host.closing && !host.isPaused
			? await host.sweepDeferredTemporaryReleases({ actor }).catch(() => [] as string[])
			: [];
	return [...new Set([...tempNotes, ...sweepNotes])];
}

// ---------------------------------------------------------------------------
// Effect execution (outside the lock)
// ---------------------------------------------------------------------------

function markNodeBlocked(
	host: RuntimeHost,
	wfId: string,
	nodeId: string,
	reason: string,
	clearPreallocatedTaskId?: string,
): boolean {
	return mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		const wf = ownWorkflow(ledger, wfId);
		const node = wf ? ownNode(wf, nodeId) : undefined;
		if (!wf || wf.status !== "running" || !node || isTerminalNodeState(node.state)) return false;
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

async function cancelStrandedDispatchTask(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	wf: GraphWorkflowRecord,
	nodeId: string,
	taskId: string,
): Promise<void> {
	if (!isTaskLive(host, taskId)) return;
	const summary = `Cancelled: workflow ${wf.id} node "${nodeId}" was cancelled or rebound while dispatch was in flight.`;
	try {
		const res = await hooks.finishTask(wf.owner, taskId, "cancelled", { summary });
		if (res.ok) return;
	} catch (error) {
		appendCrashLog({
			source: "workflow-dispatch",
			cwd: host.cwd,
			summary: `workflow ${wf.id} node "${nodeId}": failed to cancel stranded dispatch task ${taskId}`,
			error,
		});
	}
}

async function cancelLoopReentryTask(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	wfId: string,
	nodeId: string,
	taskId: string,
	actorGeneration?: number,
): Promise<{ ok: boolean; reason?: string }> {
	if (!isTaskLive(host, taskId)) return { ok: true };
	const wf = ownWorkflow(readWorkflowLedger(host.paths), wfId);
	if (!wf) return { ok: true };
	const summary = `Cancelled: workflow ${wf.id} re-entered the loop and replaced in-flight node "${nodeId}" task.`;
	try {
		const res = await hooks.finishTask(wf.owner, taskId, "cancelled", {
			summary,
			...(actorGeneration !== undefined ? { actorGeneration } : {}),
		});
		if (res.ok) return { ok: true };
		return { ok: false, reason: res.message };
	} catch (error) {
		appendCrashLog({
			source: "workflow-loop-reentry",
			cwd: host.cwd,
			summary: `workflow ${wf.id} node "${nodeId}": failed to cancel in-flight loop-body task ${taskId}`,
			error,
		});
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
}

async function dispatchAgent(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	wfId: string,
	item: Effects["dispatch"][number],
	actorGeneration?: number,
): Promise<{
	failure?: { nodeId: string; reason: string };
	warnings?: string[];
	parallelNotes?: string[];
}> {
	const wf = ownWorkflow(readWorkflowLedger(host.paths), wfId);
	const node = wf ? ownNode(wf, item.nodeId) : undefined;
	if (!wf || !node || wf.status !== "running" || node.state !== "running" || node.kind !== "agent") return {};

	// Allocate (or reuse) the team-level pipeline worktree when dispatching a write node in a git repo.
	let assignedWorktreeId = wf.worktreeId;
	const wantsPipelineWorktree = nodeUsesPipelineWorktree(host, node);

	if (wantsPipelineWorktree) {
		const ensured = ensureWorkflowPipelineWorktree(host, wf);
		if (ensured.ok) {
			if (!ensured.nonGit) assignedWorktreeId = wf.id;
			if (ensured.warning) host.onWarning(ensured.warning);
		} else {
			// Real worktree allocation failure (dirty/unreachable dept branch, etc.) -> fail-closed!
			const reason = `failed to allocate pipeline worktree for "${node.id}": ${ensured.message}`;
			return markNodeBlocked(host, wfId, node.id, reason) ? { failure: { nodeId: node.id, reason } } : {};
		}
	}

	const wfHistoryMap = buildWfHistoryMap(host);
	const taskHistoryMap = buildTaskHistoryMap(host);
	const pipe = buildUpstreamPipeBlock(host, wf, node, wfHistoryMap, taskHistoryMap);

	const preallocatedTaskId = makeTaskId();
	const preBound = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		const liveWf = ownWorkflow(ledger, wfId);
		const cur = liveWf ? ownNode(liveWf, node.id) : undefined;
		if (!liveWf || liveWf.status !== "running" || !cur || cur.state !== "running") return false;
		cur.taskId = preallocatedTaskId;
		cur.updatedAt = Date.now();
		markDirty();
		return true;
	});
	if (!preBound) return {};

	try {
		const files = [...(node.files ?? [])];
		const excludeTargets: string[] = [];
		const parts: string[] = [];
		if (pipe) parts.push(pipe);
		if (item.feedback) parts.push(`[LOOP FEEDBACK]\n${item.feedback}`);
		const refreshedWf = ownWorkflow(readWorkflowLedger(host.paths), wfId) ?? wf;
		if (node.readOnly) {
			for (const c of refreshedWf.contributors) {
				if (!excludeTargets.includes(c)) excludeTargets.push(c);
			}
			const subjectBlock = buildWorkflowWorktreeSubjectBlock(host, refreshedWf, files);
			if (subjectBlock) parts.push(subjectBlock);
		}
		if (node.context) parts.push(node.context);
		const requireVerdict = nodeRequiresExplicitVerdict(refreshedWf, node);
		const goal = requireVerdict
			? `${node.goal ?? ""}\n\nFinish with deliver({ verdict: "pass" | "fail" }) and concise evidence.`.trim()
			: (node.goal ?? "");
		const res = await hooks.dispatchWorkflowTask({
			taskId: preallocatedTaskId,
			actor: wf.owner,
			...(actorGeneration !== undefined ? { actorGeneration } : {}),
			target: node.target!,
			goal,
			...(node.title ? { title: node.title } : {}),
			...(parts.length ? { context: parts.join("\n\n") } : {}),
			...(files.length ? { files } : {}),
			...(node.writeScope?.length ? { writeScope: node.writeScope } : {}),
			...(node.readOnly ? { readOnly: true } : {}),
			...(assignedWorktreeId && !node.readOnly ? { worktreeId: assignedWorktreeId, isolate: true } : node.isolate !== undefined ? { isolate: node.isolate } : {}),
			...(node.contextMode ? { contextMode: node.contextMode } : {}),
			...(node.independent ? { independent: true } : {}),
			...(wf.parentWfId ? { parentTaskId: wf.parentWfId } : {}),
			workflowId: wf.id,
			workflowNodeId: node.id,
			workflowNodeKind: node.readOnly ? "eval" : "work",
			...(requireVerdict ? { requireVerdict: true } : {}),
			...(excludeTargets.length ? { excludeTargets } : {}),
		});
		const bound = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
			const liveWf = ownWorkflow(ledger, wfId);
			const cur = liveWf ? ownNode(liveWf, node.id) : undefined;
			if (
				!liveWf ||
				liveWf.status !== "running" ||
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
			if (!res.waitingPool && res.target && !res.target.startsWith("pool:")) {
				const targetPool = cur.target ? resolvePoolInScope(host.team, cur.target, liveWf.ownerDepartment) : undefined;
				if (targetPool) {
					recordWorkflowPoolRoute(liveWf, targetPool.name, node.id, res.target);
				}
			}
			cur.updatedAt = Date.now();
			markDirty();
			return true;
		});
		if (!bound) {
			await cancelStrandedDispatchTask(host, hooks, wf, node.id, res.taskId);
		}
		return {
			...(res.warnings?.length ? { warnings: res.warnings } : {}),
			...(res.parallelNotes?.length ? { parallelNotes: res.parallelNotes } : {}),
		};
	} catch (error) {
		const reason = `failed to dispatch node "${node.id}": ${(error as Error).message}`;
		return markNodeBlocked(host, wfId, node.id, reason, preallocatedTaskId) ? { failure: { nodeId: node.id, reason } } : {};
	}
}

function launchRun(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	wfId: string,
	nodeId: string,
): { failure?: { nodeId: string; reason: string } } {
	let wf = ownWorkflow(readWorkflowLedger(host.paths), wfId);
	let node = wf ? ownNode(wf, nodeId) : undefined;
	if (!wf || !node || wf.status !== "running" || node.kind !== "run" || node.state !== "running") return {};
	const activation = node.activations;
	const key = runKey(wf.id, node.id);
	const commands = node.run ?? [];

	// A write pipeline executes its run nodes inside the workflow's own pipeline worktree (never the repository root or
	// the department main-branch worktree). This check must run on every launch — including workflows whose worktree was
	// already allocated once (`wf.worktreeId === wf.id`) — because the directory can vanish while the ledger record/index
	// survives; a missing or unusable worktree fails closed instead of falling back to the main repository/department
	// directory. Outside a git repository (when no worktree was ever allocated), fall back to the main directory just
	// like `dispatchAgent`.
	const needsPipelineWorktree = workflowNeedsPipelineWorktree(host, wf) || wf.worktreeId === wf.id;
	let allowNonGitFallback = false;
	if (needsPipelineWorktree) {
		if (wf.owner !== "boss" && wf.worktreeId !== wf.id) {
			const prospectiveCwd = worktreePath(host.cwd, wf.id, host.paths.teamName);
			const preBad = firstBlockedNonBossRunCommand(host, wf.owner, wf.id, prospectiveCwd, commands);
			if (preBad) {
				const reason = preBad.isCrossWorktree
					? `Run command blocked: cross-worktree write from non-boss workflow: ${clipText(redactCommandSecrets(preBad.command), 160, "…")}`
					: `Run command blocked by execution policy: ${preBad.reason}`;
				return markNodeBlocked(host, wf.id, node.id, reason) ? { failure: { nodeId: node.id, reason } } : {};
			}
		}
		const ensured = ensureWorkflowPipelineWorktree(host, wf);
		if (!ensured.ok) {
			const reason = `failed to allocate isolated worktree for run node "${node.id}": ${ensured.message}`;
			return markNodeBlocked(host, wf.id, node.id, reason) ? { failure: { nodeId: node.id, reason } } : {};
		}
		if (ensured.nonGit) {
			if (wf.worktreeId === wf.id) {
				const reason = `failed to allocate isolated worktree for run node "${node.id}": ${ensured.message ?? "not inside a git repository"}`;
				return markNodeBlocked(host, wf.id, node.id, reason) ? { failure: { nodeId: node.id, reason } } : {};
			}
			allowNonGitFallback = true;
		}
		if (ensured.warning) host.onWarning(ensured.warning);
		wf = ensured.wf;
		node = ownNode(wf, nodeId) ?? node;
	}
	const target = resolveWorkflowRunTarget(host, wf);
	if (needsPipelineWorktree && !allowNonGitFallback && !target.isolated) {
		const reason = `failed to resolve isolated worktree for run node "${node.id}"`;
		return markNodeBlocked(host, wf.id, node.id, reason) ? { failure: { nodeId: node.id, reason } } : {};
	}
	if (wf.owner !== "boss") {
		const bad = firstBlockedNonBossRunCommand(host, wf.owner, wf.id, target.cwd, commands);
		if (bad) {
			const reason = bad.isCrossWorktree
				? `Run command blocked: cross-worktree write from non-boss workflow: ${clipText(redactCommandSecrets(bad.command), 160, "…")}`
				: `Run command blocked by execution policy: ${bad.reason}`;
			return markNodeBlocked(host, wf.id, node.id, reason) ? { failure: { nodeId: node.id, reason } } : {};
		}
	}

	const ownerOwnWorktreesDir = wf.owner !== "boss" ? workflowOwnerOwnWorktreesDir(host, wf.owner) : undefined;
	const nonBossSandboxWrap =
		wf.owner !== "boss" && target.isolated
			? (cmd: string, dir: string): string[] | undefined =>
					sandboxAvailable(dir)
						? worktreeSandboxCommand(cmd, dir, {
								projectRoot: host.cwd,
								...(ownerOwnWorktreesDir ? { ownWorktreesDir: ownerOwnWorktreesDir } : {}),
							})
						: undefined
			: undefined;

	void (async () => {
		const run = await hooks.acceptanceRunner.runChecks({
			paths: host.paths,
			taskId: key,
			version: wf.round,
			owner: wf.owner,
			cwd: target.cwd,
			checks: commands,
			logTag: "gate",
			...(nonBossSandboxWrap ? { sandboxWrap: nonBossSandboxWrap } : {}),
		});
		if (run.aborted) return;
		let ok = run.ok;
		let results = run.results;
		let failReason = run.firstFailure
			? `Run command failed: ${redactCommandSecrets(run.firstFailure.command)}${run.firstFailure.errorSnippet ? `\n${redactCommandSecrets(run.firstFailure.errorSnippet)}` : ""}`
			: "";
		if (ok && target.isolated && node.integration && node.integration !== "never") {
			const drift = computeIntegrationDrift({
				worktreePath: target.cwd,
				targetDir: target.targetDir,
				...(target.baseBranch ? { baseBranch: target.baseBranch } : {}),
			});
			const needsIntegration =
				node.integration === "always"
					? drift.diverged || drift.aheadCommits > 0
					: drift.overlappingFiles.length > 0 || drift.relatedModuleFiles.length > 0;
			if (needsIntegration) {
				const integ = await runIntegrationCandidateChecks({
					paths: host.paths,
					taskId: key,
					version: wf.round,
					owner: wf.owner,
					worktreePath: target.cwd,
					targetDir: target.targetDir,
					...(target.baseBranch ? { baseBranch: target.baseBranch } : {}),
					checks: commands,
					runner: hooks.acceptanceRunner,
					...(nonBossSandboxWrap ? { sandboxWrap: nonBossSandboxWrap } : {}),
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
		await applyRunOutcome(host, hooks, wfId, nodeId, activation, (n) => {
			n.verdict = ok ? "pass" : "fail";
			n.state = ok ? "passed" : "failed";
			n.evaluatedVersion = wf.round;
			n.gateResults = results;
			n.outputSummary = formatGateSummary(results);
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
	return {};
}

async function applyRunOutcome(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	wfId: string,
	nodeId: string,
	activation: number,
	apply: (node: GraphNodeRecord) => string | undefined,
): Promise<void> {
	const ctx: EngineCtx = {
		host,
		wfHistoryMap: buildWfHistoryMap(host),
		taskHistoryMap: buildTaskHistoryMap(host),
		now: Date.now(),
	};
	const fx = newEffects();
	const applied = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		const wf = ownWorkflow(ledger, wfId);
		const node = wf ? ownNode(wf, nodeId) : undefined;
		if (!wf || !node || wf.status !== "running" || node.state !== "running" || node.activations !== activation) {
			return false;
		}
		const failReason = apply(node);
		node.updatedAt = ctx.now;
		routeCompletion(ctx, wf, node, fx, failReason);
		advanceInLock(ctx, wf, fx);
		markDirty();
		return true;
	});
	if (applied) await executeEffects(host, hooks, wfId, fx);
}

/** Notify any other running workflows that depend on `sourceWfId` as an external upstream edge source. */
async function triggerDownstreamWorkflows(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	sourceWfId: string,
): Promise<void> {
	const ledger = readWorkflowLedger(host.paths);
	const dependents = Object.values(ledger.workflows)
		.filter((wf) => wf.status === "running" && wf.edges.some((e) => e.from === sourceWfId && !ownNode(wf, e.from)))
		.map((wf) => wf.id);
	if (dependents.length === 0) return;
	const ctx: EngineCtx = {
		host,
		wfHistoryMap: buildWfHistoryMap(host),
		taskHistoryMap: buildTaskHistoryMap(host),
		now: Date.now(),
	};
	for (const depId of dependents) {
		const fx = newEffects();
		const changed = mutateWorkflowLedger(host.paths, (next, markDirty) => {
			const wf = ownWorkflow(next, depId);
			if (!wf || wf.status !== "running") return false;
			if (!advanceInLock(ctx, wf, fx)) return false;
			markDirty();
			return true;
		});
		if (changed) await executeEffects(host, hooks, depId, fx);
	}
}

async function executeEffects(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	wfId: string,
	fx: Effects,
	options: { inline?: boolean; actorGeneration?: number } = {},
): Promise<{ notes: string[]; warnings: string[]; parallelNotes: string[] }> {
	for (const id of fx.abortRuns) hooks.acceptanceRunner.cancel(runKey(wfId, id));
	const cancelFailures: Array<{ nodeId: string; taskId: string; reason: string }> = [];
	for (const item of fx.cancelTasks) {
		const cancelled = await cancelLoopReentryTask(host, hooks, wfId, item.nodeId, item.taskId, options.actorGeneration);
		if (!cancelled.ok) cancelFailures.push({ ...item, reason: cancelled.reason ?? "cancellation refused" });
	}
	const blocked = [...fx.blocked];
	const warnings: string[] = [];
	const parallelNotes: string[] = [];
	if (cancelFailures.length > 0) {
		// Fail closed: an in-flight loop task could not be cancelled (e.g. still running in another live front-end
		// session). Do not dispatch the new activation on top of it; roll the queued activations back and block the
		// affected node so the workflow stays visible, the old task id stays tracked in node.historyTaskIds for a
		// later finish_wf(cancelled), and the worktree is never dropped while the old task is still live.
		const failureReason = `Loop re-entry aborted: could not cancel in-flight task(s) ${cancelFailures.map((f) => `${f.taskId} (${f.reason})`).join("; ")}`;
		const abortedActivations = new Set<string>([...fx.dispatch.map((d) => d.nodeId), ...fx.runs]);
		mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
			const wf = ownWorkflow(ledger, wfId);
			if (!wf || wf.status !== "running") return;
			let dirty = false;
			for (const nodeId of abortedActivations) {
				const n = ownNode(wf, nodeId);
				if (!n || n.state !== "running" || n.taskId) continue;
				n.state = "waiting";
				n.activations = Math.max(0, n.activations - 1);
				n.updatedAt = Date.now();
				dirty = true;
			}
			for (const f of cancelFailures) {
				const n = ownNode(wf, f.nodeId);
				if (!n) continue;
				n.state = "blocked";
				n.blockReason = failureReason;
				n.updatedAt = Date.now();
				dirty = true;
			}
			if (dirty) markDirty();
		});
		for (const f of cancelFailures) blocked.push({ nodeId: f.nodeId, reason: failureReason });
	} else {
		// Allocate the pipeline worktree before starting run nodes or dispatching write steps so every effect of this
		// batch resolves the same workflow worktree. Pure read-only steps of a write pipeline stay lazy (no worktree
		// until a run node or write step actually needs it), and a failure is handled per node by launchRun / dispatchAgent.
		if (fx.runs.length > 0 || fx.dispatch.length > 0) {
			const wf = ownWorkflow(readWorkflowLedger(host.paths), wfId);
			if (wf && wf.status === "running") {
				const needsWorktreeNow =
					(fx.runs.length > 0 && (workflowNeedsPipelineWorktree(host, wf) || wf.worktreeId === wf.id)) ||
					fx.dispatch.some((item) => {
						const node = ownNode(wf, item.nodeId);
						return Boolean(node && nodeUsesPipelineWorktree(host, node));
					});
				if (needsWorktreeNow) {
					const ensured = ensureWorkflowPipelineWorktree(host, wf);
					if (ensured.ok && ensured.warning) host.onWarning(ensured.warning);
				}
			}
		}
		for (const id of fx.runs) {
			const launched = launchRun(host, hooks, wfId, id);
			if (launched.failure) blocked.push(launched.failure);
		}
		for (const item of fx.dispatch) {
			const dispatched = await dispatchAgent(host, hooks, wfId, item, options.actorGeneration);
			if (dispatched.failure) blocked.push(dispatched.failure);
			if (dispatched.warnings?.length) warnings.push(...dispatched.warnings);
			if (dispatched.parallelNotes?.length) parallelNotes.push(...dispatched.parallelNotes);
		}
	}
	const inlineNotes: string[] = [];
	if (warnings.length > 0) {
		inlineNotes.push(`[Potential write overlap]\n${warnings.map((w) => `- ${w}`).join("\n")}`);
	}
	if (parallelNotes.length > 0) {
		inlineNotes.push(`[Same-file parallel (disjoint symbols)]\n${parallelNotes.map((n) => `- ${n}`).join("\n")}`);
	}
	const settled = settleQuiescence(host, wfId, blocked, options);
	if (settled.inlineNote) inlineNotes.push(settled.inlineNote);
	if (settled.cancelledSnapshot) {
		const cancelled = settled.cancelledSnapshot;
		const reason = settled.cancelledReason ?? "workflow cancelled";
		if (cancelled.worktreeId && host.worktreeOf(cancelled.worktreeId)) {
			const dropped = await host.settleWorktree(cancelled.worktreeId, "drop", { force: true });
			if (!dropped.ok) {
				// Fail closed: a cancelled workflow whose worktree could not be cleaned up must not be archived (archiving
				// removes it from the ledger and releases its worktree ownership guard, stranding the uncleaned worktree).
				// Put it back to awaiting_settlement with its worktree record intact so the cancel can be retried.
				mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
					const live = ownWorkflow(ledger, cancelled.id);
					if (!live) return;
					live.status = "awaiting_settlement";
					live.updatedAt = Date.now();
					markDirty();
				});
				const warning = `workflow ${cancelled.id} was cancelled but its worktree cleanup failed: ${dropped.message}`;
				host.onWarning(warning);
				warnings.push(warning);
				const card = [
					`[WF CANCEL INCOMPLETE] ${cancelled.id}${cancelled.name ? ` · ${cancelled.name}` : ""}`,
					`Reason: ${clipText(redactCommandSecrets(reason), 500, "…")}`,
					`Worktree cleanup failed: ${clipText(redactCommandSecrets(dropped.message), 300, "…")}`,
					`The workflow stays awaiting_settlement with its worktree record; retry finish_wf({ wfId: "${cancelled.id}", outcome: "cancelled" }) after the blocking condition clears.`,
				].join("\n");
				if (options.inline) inlineNotes.push(card);
				else notifyWorkflowOwner(host, hooks, cancelled, card, { urgent: false, eventType: "delivery" });
				hooks.onChange();
				return { notes: inlineNotes, warnings, parallelNotes };
			}
		}
		const archived = archiveWorkflow(host, cancelled, "cancelled", { reason });
		const cardBase = formatCancelledCard(host, cancelled, reason);
		const card = archived.ok
			? cardBase
			: `${cardBase}\n[archive pending] ${clipText(redactCommandSecrets(archived.message), 240, "…")} (the workflow stays cancelled in the ledger; retry finish_wf or restart to reconcile the archive)`;
		if (!archived.ok) {
			const warning = `workflow ${cancelled.id} was cancelled but its archive could not be written: ${archived.message}`;
			host.onWarning(warning);
			warnings.push(warning);
		}
		// State-Before-Notify: finish downstream wakeups, temporary member/department release, pool re-allocation,
		// and stale-notification eviction BEFORE emitting the owner notification so its attached `[Capacity]`/`[ORG]`/`[READY]`
		// footer reflects the settled post-transition state.
		const tempNotes = await finishArchivedWorkflowCloseout(host, hooks, cancelled, cancelled.owner);
		if (options.inline) {
			inlineNotes.push(card);
			if (tempNotes.length > 0) inlineNotes.push(...tempNotes);
		} else {
			const finalCard = tempNotes.length > 0 ? `${card}\n${tempNotes.join("\n")}` : card;
			notifyWorkflowOwner(host, hooks, cancelled, finalCard, { urgent: false, eventType: "delivery" });
		}
	} else if (settled.completedSnapshot) {
		// State-Before-Notify for auto-completed read-only / no-worktree workflows.
		const tempNotes = await finishArchivedWorkflowCloseout(
			host,
			hooks,
			settled.completedSnapshot,
			settled.completedSnapshot.owner,
		);
		if (options.inline) {
			if (tempNotes.length > 0) inlineNotes.push(...tempNotes);
		} else if (settled.pendingNotification) {
			const finalCard =
				tempNotes.length > 0
					? `${settled.pendingNotification.card}\n${tempNotes.join("\n")}`
					: settled.pendingNotification.card;
			notifyWorkflowOwner(host, hooks, settled.pendingNotification.snapshot, finalCard, {
				urgent: settled.pendingNotification.urgent,
				eventType: settled.pendingNotification.eventType,
			});
		}
	} else {
		// State-Before-Notify for `awaiting_settlement` and `blocked`: wake downstream workflows and drain
		// participant pools before rendering the notification footer.
		if (settled.triggerWfId) {
			await triggerDownstreamWorkflows(host, hooks, settled.triggerWfId);
		}
		if (settled.pendingNotification) {
			for (const poolName of workflowParticipantPools(host, settled.pendingNotification.snapshot)) {
				await host.onPoolTaskSettled(poolName).catch(() => {});
			}
			notifyWorkflowOwner(host, hooks, settled.pendingNotification.snapshot, settled.pendingNotification.card, {
				urgent: settled.pendingNotification.urgent,
				eventType: settled.pendingNotification.eventType,
			});
		}
	}
	hooks.onChange();
	return { notes: inlineNotes, warnings, parallelNotes };
}

function settleQuiescence(
	host: RuntimeHost,
	wfId: string,
	freshBlocked: Array<{ nodeId: string; reason: string }>,
	options: { inline?: boolean },
): {
	inlineNote?: string;
	pendingNotification?: {
		snapshot: GraphWorkflowRecord;
		card: string;
		urgent: boolean;
		eventType: "delivery" | "blocker";
	};
	triggerWfId?: string;
	completedSnapshot?: GraphWorkflowRecord;
	cancelledSnapshot?: GraphWorkflowRecord;
	cancelledReason?: string;
} {
	const out = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		const wf = ownWorkflow(ledger, wfId);
		if (!wf || wf.status !== "running") return undefined;
		if (!isWorkflowQuiescent(wf) || hasPendingExternal(host, wf)) return undefined;

		const nodes = Object.values(wf.nodes);
		const blockedNode = nodes.find((n) => n.state === "blocked");
		if (blockedNode) {
			wf.status = "blocked";
			wf.notifiedSeq = wf.activitySeq;
			wf.updatedAt = Date.now();
			markDirty();
			const reason =
				freshBlocked.find((b) => b.nodeId === blockedNode.id)?.reason ??
				blockedNode.blockReason ??
				"workflow blocked";
			return { kind: "blocked" as const, snapshot: structuredClone(wf), blockedNode: structuredClone(blockedNode), reason };
		}

		// A node task was cancelled (e.g. cascade cancellation) and nothing is running or blocked: settle the whole workflow as cancelled instead of treating it as a clean completion.
		const cancelledNodes = nodes.filter((n) => n.state === "cancelled");
		if (cancelledNodes.length > 0) {
			wf.status = "cancelled";
			wf.notifiedSeq = wf.activitySeq;
			wf.updatedAt = Date.now();
			markDirty();
			const reason = cancelledNodes
				.map((n) => `node "${n.id}": ${n.blockReason ?? "task was cancelled"}`)
				.join("; ");
			return { kind: "cancelled" as const, snapshot: structuredClone(wf), reason };
		}

		// Reached clean completion! Check whether this pipeline holds an active git worktree.
		const wt = wf.worktreeId ? host.worktreeOf(wf.worktreeId) : undefined;
		const hasLiveWt = Boolean(wt && !isDepartmentWorktree(wt) && existsSync(wt.path));
		// A running workflow cannot legitimately have its live worktree record cleaned up from under it; if its
		// pipeline worktree record or directory is missing, stop at awaiting_settlement instead of treating the
		// vanished worktree as "no worktree" and archiving the pipeline as completed.
		const ownsPipelineWorktree = Boolean(wf.worktreeId);
		if (hasLiveWt || ownsPipelineWorktree) {
			wf.status = "awaiting_settlement";
			wf.notifiedSeq = wf.activitySeq;
			wf.updatedAt = Date.now();
			wf.enteredSettlementAt = wf.updatedAt;
			markDirty();
			return { kind: "awaiting_settlement" as const, snapshot: structuredClone(wf) };
		}

		// Pure read-only (or no-worktree) pipeline: auto-complete and archive immediately (0 finish_wf calls!).
		wf.status = "completed";
		wf.notifiedSeq = wf.activitySeq;
		wf.updatedAt = Date.now();
		markDirty();
		return { kind: "completed" as const, snapshot: structuredClone(wf) };
	});

	if (!out) return {};

	if (out.kind === "blocked") {
		const card = formatBlockedCard(host, out.snapshot, out.blockedNode, out.reason);
		if (options.inline) return { inlineNote: card, triggerWfId: out.snapshot.id };
		return {
			triggerWfId: out.snapshot.id,
			pendingNotification: { snapshot: out.snapshot, card, urgent: true, eventType: "blocker" },
		};
	}

	if (out.kind === "cancelled") {
		// Worktree drop is async, so archive/notify/downstream wake-up run in executeEffects after the drop attempt.
		return { cancelledSnapshot: out.snapshot, cancelledReason: out.reason };
	}

	if (out.kind === "awaiting_settlement") {
		const card = formatCompletedOrSettlementCard(host, out.snapshot, true);
		if (options.inline) return { inlineNote: card, triggerWfId: out.snapshot.id };
		return {
			triggerWfId: out.snapshot.id,
			pendingNotification: { snapshot: out.snapshot, card, urgent: false, eventType: "delivery" },
		};
	}

	// kind === "completed" (auto-archived pure read-only / no-worktree workflow)
	const cardBase = formatCompletedOrSettlementCard(host, out.snapshot, false);
	const archived = archiveWorkflow(host, out.snapshot, "completed");
	const card = archived.ok
		? cardBase
		: `${cardBase}\n[archive pending] ${clipText(redactCommandSecrets(archived.message), 240, "…")} (the workflow stays completed in the ledger; retry finish_wf or restart to reconcile the archive)`;
	if (!archived.ok) {
		host.onWarning(`workflow ${out.snapshot.id} completed but its archive could not be written: ${archived.message}`);
	}
	if (options.inline) return { inlineNote: card, triggerWfId: out.snapshot.id, completedSnapshot: out.snapshot };
	return {
		triggerWfId: out.snapshot.id,
		completedSnapshot: out.snapshot,
		pendingNotification: { snapshot: out.snapshot, card, urgent: false, eventType: "delivery" },
	};
}

// ---------------------------------------------------------------------------
// Runtime event hooks
// ---------------------------------------------------------------------------

/**
 * Called by `submission.ts` whenever a step task bound to a workflow node calls `deliver`.
 * Returns `{ suppressDefaultReceipt: true }` when the workflow engine owns the notification lifecycle.
 */
export function onWorkflowTaskDeliveredForHost(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	input: WorkflowDeliveryInput,
): WorkflowDeliveryOutcome {
	const summaryLine = clipText(redactCommandSecrets(input.summary || input.body), MAX_UPSTREAM_SUMMARY_CHARS, "…");
	const before = ownWorkflow(readWorkflowLedger(host.paths), input.workflowId);
	const nodeBefore = before ? ownNode(before, input.workflowNodeId) : undefined;
	if (
		!before ||
		!nodeBefore ||
		before.status !== "running" ||
		nodeBefore.kind !== "agent" ||
		nodeBefore.historyTaskIds?.includes(input.taskId) ||
		(nodeBefore.taskId !== undefined && nodeBefore.taskId !== input.taskId)
	) {
		return { suppressDefaultReceipt: false };
	}
	const ctx: EngineCtx = {
		host,
		wfHistoryMap: buildWfHistoryMap(host),
		taskHistoryMap: buildTaskHistoryMap(host),
		now: Date.now(),
	};
	const fx = newEffects();
	const routed = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		const wf = ownWorkflow(ledger, input.workflowId);
		const node = wf ? ownNode(wf, input.workflowNodeId) : undefined;
		if (
			!wf ||
			!node ||
			wf.status !== "running" ||
			node.historyTaskIds?.includes(input.taskId) ||
			(node.taskId !== undefined && node.taskId !== input.taskId)
		) {
			return "ignore" as const;
		}
		node.taskId ??= input.taskId;
		node.assignedMember = input.sender.name;
		const deliveredPool = node.target ? resolvePoolInScope(host.team, node.target, wf.ownerDepartment) : undefined;
		if (deliveredPool) {
			recordWorkflowPoolRoute(wf, deliveredPool.name, node.id, input.sender.name);
		}
		node.outputSummary = summaryLine;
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
		node.evaluatedVersion = input.deliverableVersion;
		node.updatedAt = ctx.now;
		if (!node.readOnly && !wf.contributors.includes(input.sender.name)) {
			wf.contributors.push(input.sender.name);
		}
		markDirty();
		if (node.state !== "running") return "refreshed" as const;
		let failReason: string | undefined;
		const needsVerdict = nodeRequiresExplicitVerdict(wf, node);
		if (needsVerdict) {
			if (input.explicitVerdict === undefined) {
				const reason = `Node "${node.id}" drives conditional/gate workflow routing and completed without an explicit deliver({ verdict: "pass" | "fail" }).`;
				node.state = "blocked";
				node.blockReason = reason;
				fx.blocked.push({ nodeId: node.id, reason });
				advanceInLock(ctx, wf, fx);
				return "routed" as const;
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
 * Called by `execution.ts` when a workflow step turn ends with an error or without calling `deliver`:
 * blocks the node cleanly so the workflow returns `[WF BLOCKED]` instead of hanging silently.
 */
export function onWorkflowTaskFailedForHost(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	input: {
		taskId: string;
		workflowId: string;
		workflowNodeId: string;
		reason: string;
		fallbackText?: string;
		reportPath?: string;
		senderName?: string;
	},
): boolean {
	const wf = ownWorkflow(readWorkflowLedger(host.paths), input.workflowId);
	const node = wf ? ownNode(wf, input.workflowNodeId) : undefined;
	if (!wf || !node || wf.status !== "running" || node.state !== "running" || node.taskId !== input.taskId) {
		return false;
	}
	const fx = newEffects();
	const blocked = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		const liveWf = ownWorkflow(ledger, input.workflowId);
		const cur = liveWf ? ownNode(liveWf, input.workflowNodeId) : undefined;
		if (!liveWf || !cur || liveWf.status !== "running" || cur.state !== "running" || cur.taskId !== input.taskId) {
			return false;
		}
		if (input.senderName) cur.assignedMember = input.senderName;
		if (input.fallbackText) cur.outputSummary = clipText(redactCommandSecrets(input.fallbackText), MAX_UPSTREAM_SUMMARY_CHARS, "…");
		if (input.reportPath) cur.outputPath = input.reportPath;
		cur.state = "blocked";
		cur.blockReason = input.reason;
		cur.updatedAt = Date.now();
		fx.blocked.push({ nodeId: cur.id, reason: input.reason });
		markDirty();
		return true;
	});
	if (!blocked) return false;
	void executeEffects(host, hooks, input.workflowId, fx).catch((error) => {
		appendCrashLog({
			source: "workflow-failed",
			cwd: host.cwd,
			summary: `workflow failure handling error for ${input.workflowId}: ${(error as Error).message}`,
			error,
		});
	});
	return true;
}

/**
 * Called by `settlement.ts` when a direct/legacy task closes (`done` | `cancelled`), and by
 * `submission.ts` when a direct task is delivered (`done`): propagates cancellation to any running
 * workflow node bound to `taskId`, and wakes workflows referencing `taskId` as an upstream edge.
 * Because edge tokens are resolved once, calling it again on the later `finish_task` is idempotent.
 */
export function onWorkflowTaskSettledForHost(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	taskId: string,
	outcome: "done" | "cancelled",
): void {
	const ledger = readWorkflowLedger(host.paths);
	const affected = Object.values(ledger.workflows)
		.filter(
			(wf) =>
				wf.status === "running" &&
				(Object.values(wf.nodes).some((n) => n.taskId === taskId) ||
					wf.edges.some((e) => e.from === taskId && !ownNode(wf, e.from))),
		)
		.map((wf) => wf.id);
	if (affected.length === 0) return;
	const ctx: EngineCtx = {
		host,
		wfHistoryMap: buildWfHistoryMap(host),
		taskHistoryMap: buildTaskHistoryMap(host),
		now: Date.now(),
	};
	const pending: Array<{ id: string; fx: Effects }> = [];
	for (const id of affected) {
		const fx = newEffects();
		const changed = mutateWorkflowLedger(host.paths, (next, markDirty) => {
			const wf = ownWorkflow(next, id);
			if (!wf || wf.status !== "running") return false;
			let dirty = false;
			for (const node of Object.values(wf.nodes)) {
				if (node.taskId !== taskId) continue;
				if (outcome === "cancelled" && !isTerminalNodeState(node.state)) {
					node.state = "cancelled";
					node.blockReason = `Cancelled: task ${taskId} was cancelled`;
					node.updatedAt = ctx.now;
					skipOutgoing(wf, node.id);
					dirty = true;
				} else if (outcome === "done" && node.state === "running") {
					const hist = ctx.taskHistoryMap.get(taskId);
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
					routeCompletion(ctx, wf, node, fx, failReason);
					dirty = true;
				}
			}
			if (advanceInLock(ctx, wf, fx)) dirty = true;
			if (dirty) markDirty();
			return dirty;
		});
		if (changed) pending.push({ id, fx });
	}
	if (pending.length === 0) return;
	void (async () => {
		for (const p of pending) await executeEffects(host, hooks, p.id, p.fx);
	})().catch((error) => {
		appendCrashLog({
			source: "workflow-settle",
			cwd: host.cwd,
			summary: `workflow post-settle error for ${taskId}: ${(error as Error).message}`,
			error,
		});
	});
}

/** Return active (`status === "running"`) workflow ids currently owned by `owner`. */
export function activeWorkflowIdsForOwnerForHost(host: RuntimeHost, owner: string): string[] {
	const ledger = readWorkflowLedger(host.paths);
	const ids: string[] = [];
	for (const wf of Object.values(ledger.workflows)) {
		if (wf.status !== "running" || wf.owner !== owner) continue;
		if (!isWorkflowQuiescent(wf) || hasPendingExternal(host, wf)) ids.push(wf.id);
	}
	return ids;
}

/** Whether `owner` has any workflow currently executing (`status === "running"`). */
export function hasActiveWorkflowForOwnerForHost(host: RuntimeHost, owner: string, wfId?: string): boolean {
	const ledger = readWorkflowLedger(host.paths);
	for (const wf of Object.values(ledger.workflows)) {
		if (wf.status !== "running" || wf.owner !== owner) continue;
		if (wfId && wf.id !== wfId) continue;
		if (!isWorkflowQuiescent(wf) || hasPendingExternal(host, wf)) return true;
	}
	return false;
}

/**
 * Best-effort reconstruction of the terminal reason for a ledger row that reached a terminal status but never got
 * archived (crash or failed append between the terminal write and the archive). The cancelled node blockReasons are
 * the durable evidence left in the ledger; anything else simply omits the reason instead of inventing one.
 */
function terminalArchiveReasonOf(wf: GraphWorkflowRecord): string | undefined {
	if (wf.status !== "cancelled") return undefined;
	const cancelledNodes = Object.values(wf.nodes).filter((n) => n.state === "cancelled");
	const distinct = [...new Set(cancelledNodes.map((n) => n.blockReason?.trim() ?? "").filter(Boolean))];
	if (distinct.length === 1) return distinct[0];
	if (distinct.length === 0) return undefined;
	return cancelledNodes
		.map((n) => `node "${n.id}": ${n.blockReason?.trim() || "task was cancelled"}`)
		.join("; ");
}

/**
 * Why a terminal ledger row must not be archived yet (undefined = safe to archive now). A crash in the middle of a
 * cancel can leave the row cancelled while its step tasks are still active or its worktree is still on disk; archiving
 * would orphan the task and release the worktree ownership guard without cleanup, so such a row is demoted back to
 * `awaiting_settlement` and the operator retries `finish_wf({ outcome: "cancelled" })`.
 */
function terminalArchiveBlockedBy(host: RuntimeHost, wf: GraphWorkflowRecord): string | undefined {
	if (wf.status !== "cancelled") return undefined;
	if (wf.worktreeId && host.worktreeOf(wf.worktreeId)) return `its worktree ${wf.worktreeId} is still present`;
	for (const node of Object.values(wf.nodes)) {
		for (const taskId of [node.taskId, ...(node.historyTaskIds ?? [])]) {
			if (!taskId) continue;
			if (host.assignedTasks.has(taskId) || host.pending.has(taskId)) return `step task ${taskId} is still active`;
		}
	}
	return undefined;
}

/**
 * Startup/resume reconciliation for terminal-workflow archival. A `completed`/`cancelled` ledger row that is still live
 * means the process stopped (or the history append failed) between writing the terminal status and archiving it:
 * finish the archive idempotently now (no duplicate history line, no lost row on failure), or demote a cancelled row
 * whose tasks/worktree still need the explicit cancel pass. Returns true when the row was archived.
 */
function reconcileTerminalWorkflowForHost(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	wf: GraphWorkflowRecord,
): boolean {
	try {
		const status = wf.status;
		if (status !== "completed" && status !== "cancelled") return false;
		const blockedBy = terminalArchiveBlockedBy(host, wf);
		if (blockedBy) {
			mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
				const live = ownWorkflow(ledger, wf.id);
				if (!live || (live.status !== "completed" && live.status !== "cancelled")) return;
				live.status = "awaiting_settlement";
				live.updatedAt = Date.now();
				markDirty();
			});
			host.onWarning(
				`workflow ${wf.id} was left ${status} but ${blockedBy}; reset it to awaiting_settlement so finish_wf({ wfId: "${wf.id}", outcome: "cancelled" }) can be retried`,
			);
			return false;
		}
		const archived = archiveWorkflow(host, wf, status, {
			reason: terminalArchiveReasonOf(wf),
			finishedAt: wf.updatedAt,
		});
		if (!archived.ok) {
			host.onWarning(`workflow ${wf.id} is ${status} but its archive could not be completed: ${archived.message}; it stays in the ledger for a later retry`);
			return false;
		}
		void finishArchivedWorkflowCloseout(host, hooks, wf, "boss").catch((error) => {
			appendCrashLog({
				source: "workflow-reconcile",
				cwd: host.cwd,
				summary: `workflow archive reconciliation close-out failed for ${wf.id}: ${(error as Error).message}`,
				error,
			});
		});
		return true;
	} catch (error) {
		// Startup calls this through resumeRunningWorkflowGatesForHost (runtime.start()); a busy/failed state lock must
		// never abort startup. Keep the ledger row untouched for a later resume to retry.
		host.onWarning(
			`workflow ${wf.id} terminal archive reconciliation was skipped (kept in the ledger for a later retry): ${error instanceof Error ? error.message : String(error)}`,
		);
		return false;
	}
}

/**
 * Startup reconciliation for `agent` nodes still marked `running` whose step task row vanished before the workflow
 * engine was notified (crash or a busy/failed lock between the row auto-close + history append and
 * `onWorkflowTaskFailed` / `onWorkflowTaskDelivered`).
 *
 * Without this the node keeps a ghost `taskId` that no ledger row or pending job owns: `update_wf` has no task to
 * amend and `finish_wf(done)` refuses the still-running workflow. Each missing node is resolved from the task
 * history when its step really closed (`done` completes the node; any other terminal outcome marks it blocked), and
 * otherwise marked blocked with an explicit reason, so the workflow can be reworked or finished. A live ledger row
 * matching the node's workflow/node binding (dispatch pre-allocation crash) is rebound instead of being lost.
 */
function reconcileGhostAgentNodesForHost(host: RuntimeHost, hooks: WorkflowEngineHooks, wf: GraphWorkflowRecord): void {
	const runningAgents = Object.values(wf.nodes).filter((node) => node.kind === "agent" && node.state === "running");
	if (runningAgents.length === 0) return;
	let historyMap: Map<string, TaskHistoryRecord> | undefined;
	const historyOf = (taskId: string): TaskHistoryRecord | undefined => {
		if (!historyMap) {
			historyMap = new Map();
			try {
				for (const rec of readTaskHistoryAll(host.paths)) historyMap.set(rec.taskId, rec);
			} catch {
				// Unreadable history behaves like missing history: the node is blocked below instead of left running.
			}
		}
		return historyMap.get(taskId);
	};
	for (const node of runningAgents) {
		const taskId = node.taskId;
		if (taskId && (host.assignedTasks.has(taskId) || host.pending.has(taskId))) continue;
		try {
			const liveRow = [...host.assignedTasks.values()].find(
				(rec) => rec.workflowId === wf.id && rec.workflowNodeId === node.id,
			);
			if (liveRow) {
				if (taskId !== liveRow.taskId) {
					mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
						const liveWf = ownWorkflow(ledger, wf.id);
						const cur = liveWf ? ownNode(liveWf, node.id) : undefined;
						if (!liveWf || liveWf.status !== "running" || !cur || cur.state !== "running") return false;
						if (cur.taskId === liveRow.taskId) return false;
						cur.taskId = liveRow.taskId;
						cur.updatedAt = Date.now();
						markDirty();
						return true;
					});
				}
				continue;
			}
			const history = taskId ? historyOf(taskId) : undefined;
			if (taskId && history?.outcome === "done") {
				if (!node.readOnly && wf.worktreeId) {
					checkpointSharedWorktreeForStep({
						host,
						worktreeId: wf.worktreeId,
						workflowId: wf.id,
						workflowNodeId: node.id,
						workflowNodeKind: "work",
						taskId,
						senderName: history.target || node.assignedMember || node.target || "member",
						readOnly: false,
					});
				}
				// The step really completed before the notification was lost: replay the delivered settlement (idempotent).
				onWorkflowTaskSettledForHost(host, hooks, taskId, "done");
				continue;
			}
			const reason = history
				? `Startup reconciliation: step task ${taskId} for node "${node.id}" was already closed in task history (${history.outcome}) but the workflow was never notified; marked blocked so the workflow can be reworked or finished.`
				: `Startup reconciliation: step task ${taskId ?? "(unbound)"} for node "${node.id}" is missing from the task ledger and task history (the row was removed or never bound before the workflow notification); marked blocked so the workflow can be reworked or finished.`;
			const ctx: EngineCtx = {
				host,
				wfHistoryMap: buildWfHistoryMap(host),
				taskHistoryMap: buildTaskHistoryMap(host),
				now: Date.now(),
			};
			const fx = newEffects();
			const blocked = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
				const liveWf = ownWorkflow(ledger, wf.id);
				const cur = liveWf ? ownNode(liveWf, node.id) : undefined;
				if (!liveWf || liveWf.status !== "running" || !cur || cur.state !== "running") return false;
				if (taskId !== undefined && cur.taskId !== undefined && cur.taskId !== taskId) return false;
				cur.state = "blocked";
				cur.blockReason = reason;
				cur.updatedAt = ctx.now;
				fx.blocked.push({ nodeId: cur.id, reason });
				advanceInLock(ctx, liveWf, fx);
				markDirty();
				return true;
			});
			if (blocked) {
				void executeEffects(host, hooks, wf.id, fx).catch((error) => {
					appendCrashLog({
						source: "workflow-ghost-reconcile",
						cwd: host.cwd,
						summary: `workflow ghost-node reconciliation error for ${wf.id}: ${(error as Error).message}`,
						error,
					});
				});
			}
		} catch (error) {
			// A busy/failed state lock during startup must never abort StewardRuntime.start() before pool listeners wire up.
			host.onWarning(
				`workflow ${wf.id} ghost-node reconciliation for "${node.id}" skipped (kept for a later resume): ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
}

/**
 * Re-evaluate external edges of a still-running workflow on startup/resume: if the source task/workflow finished while the
 * `onWorkflowTaskSettled` wake was lost (crash or thrown callback), the edge token stayed `none` forever. `advanceInLock`
 * resolves terminal sources (fired/skipped) and activates waiting joins; `executeEffects` dispatches them and settles quiescence.
 */
function reconcileRunningWorkflowEdgesForHost(host: RuntimeHost, hooks: WorkflowEngineHooks, wfId: string): void {
	const ctx: EngineCtx = {
		host,
		wfHistoryMap: buildWfHistoryMap(host),
		taskHistoryMap: buildTaskHistoryMap(host),
		now: Date.now(),
	};
	const fx = newEffects();
	let changed = false;
	try {
		changed = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
			const live = ownWorkflow(ledger, wfId);
			if (!live || live.status !== "running") return false;
			const dirty = advanceInLock(ctx, live, fx);
			if (dirty) markDirty();
			return dirty;
		});
	} catch (error) {
		// A busy/failed state lock must never abort startup; the terminal source stays marked pending-external so a later
		// resume/settle retries instead of reporting the workflow inactive.
		host.onWarning(
			`workflow ${wfId} external-edge reconciliation skipped (kept for a later resume): ${error instanceof Error ? error.message : String(error)}`,
		);
		return;
	}
	if (!changed) return;
	void executeEffects(host, hooks, wfId, fx).catch((error) => {
		appendCrashLog({
			source: "workflow-reconcile-edges",
			cwd: host.cwd,
			summary: `workflow external-edge reconciliation failed for ${wfId}: ${(error as Error).message}`,
			error,
		});
	});
}

/** Relaunch `run` nodes that were executing when the process restarted, reconcile terminal-but-unarchived rows, resolve running agent nodes whose task vanished, and re-evaluate external edges. */
export function resumeRunningWorkflowGatesForHost(host: RuntimeHost, hooks: WorkflowEngineHooks): void {
	host.reloadAssignedTasks();
	const ledger = readWorkflowLedger(host.paths);
	for (const wf of Object.values(ledger.workflows)) {
		if (wf.status === "completed" || wf.status === "cancelled") {
			reconcileTerminalWorkflowForHost(host, hooks, wf);
			continue;
		}
		if (wf.status !== "running") continue;
		const runFailures: Array<{ nodeId: string; reason: string }> = [];
		for (const node of Object.values(wf.nodes)) {
			if (node.kind === "run" && node.state === "running") {
				try {
					const launched = launchRun(host, hooks, wf.id, node.id);
					if (launched.failure) runFailures.push(launched.failure);
				} catch (error) {
					host.onWarning(
						`workflow ${wf.id} run-node resume for "${node.id}" skipped (kept for a later resume): ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
		}
		if (runFailures.length > 0) {
			try {
				const settled = settleQuiescence(host, wf.id, runFailures, {});
				const finalizeResumeNotification = async () => {
					if (settled.triggerWfId) {
						await triggerDownstreamWorkflows(host, hooks, settled.triggerWfId);
					}
					if (settled.pendingNotification) {
						notifyWorkflowOwner(
							host,
							hooks,
							settled.pendingNotification.snapshot,
							settled.pendingNotification.card,
							{
								urgent: settled.pendingNotification.urgent,
								eventType: settled.pendingNotification.eventType,
							},
						);
					}
				};
				if (settled.triggerWfId || settled.pendingNotification) {
					void finalizeResumeNotification().catch((error) => {
						appendCrashLog({
							source: "workflow-resume-run-block",
							cwd: host.cwd,
							summary: `downstream trigger after resumed run block failed for ${wf.id}: ${(error as Error).message}`,
							error,
						});
					});
				}
			} catch (error) {
				host.onWarning(
					`workflow ${wf.id} quiescence settlement after resumed run block skipped: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		reconcileGhostAgentNodesForHost(host, hooks, wf);
		reconcileRunningWorkflowEdgesForHost(host, hooks, wf.id);
	}
}

// ---------------------------------------------------------------------------
// Public tool entry points: create_wf, update_wf, finish_wf, get_wf
// ---------------------------------------------------------------------------

function canonicalizeNodes(
	team: Team,
	actor: string,
	ownerDepartment: string,
	nodes: Record<string, GraphNodeInput>,
	overrideManager = false,
): { ok: true; nodes: Record<string, GraphNodeInput>; readOnlyTargets: Set<string> } | { ok: false; message: string } {
	const out: Record<string, GraphNodeInput> = Object.create(null);
	const readOnlyTargets = new Set<string>();
	for (const [rawId, def] of Object.entries(nodes)) {
		let id: string;
		try {
			id = validateNodeId(rawId);
		} catch (error) {
			return { ok: false, message: (error as Error).message };
		}
		const cloned = { ...def };
		if (cloned.target) {
			const resolved = resolveTargetInScope(team, actor, ownerDepartment, cloned.target, overrideManager);
			if (!resolved.ok) return { ok: false, message: `Node "${id}": ${resolved.message}` };
			cloned.target = resolved.canonical;
			if (resolved.readOnlyRole) readOnlyTargets.add(resolved.canonical);
		}
		out[id] = cloned;
	}
	return { ok: true, nodes: out, readOnlyTargets };
}

/** True when every live workflow node is read-only (run gates or read-only agents); undefined when empty. */
function liveWorkflowIsReadOnly(wf: Pick<GraphWorkflowRecord, "nodeOrder" | "nodes">): boolean | undefined {
	if (wf.nodeOrder.length === 0) return undefined;
	return !wf.nodeOrder.some((id) => isWriteNode(wf.nodes[id]));
}

/**
 * Read-only verdict for an archived workflow: the archived topology records each node's readOnly/run kind.
 * Legacy archives without topology only reveal run-only pipelines; anything else is unknown and keeps the old `always` default.
 */
function archivedWorkflowIsReadOnly(hist: GraphWorkflowHistoryRecord): boolean | undefined {
	if (hist.topology) {
		const nodes = Object.values(hist.topology.nodes);
		if (nodes.length > 0) return !nodes.some((node) => !node.readOnly && !(node.run && node.run.length > 0));
	}
	if (hist.nodeSummary.length > 0 && hist.nodeSummary.every((node) => node.kind === "run")) return true;
	return undefined;
}

/** Read-only verdict from the real task record/history markers (never from worktree presence). */
function taskIsReadOnly(
	rec: {
		readOnly?: boolean;
		run?: { readOnly?: boolean };
		independent?: boolean;
		reviewOf?: string;
		targetRole?: Role;
	},
	liveRole?: Role,
): boolean {
	if (rec.readOnly === true || rec.run?.readOnly === true) return true;
	if (rec.independent === true || rec.reviewOf !== undefined) return true;
	const role = rec.targetRole ?? liveRole;
	return role === "reviewer" || role === "explorer";
}

function externalWfResolver(
	host: RuntimeHost,
	wfHistoryMap: Map<string, GraphWorkflowHistoryRecord>,
	taskHistoryMap: Map<string, TaskHistoryRecord>,
) {
	return (sourceId: string): { readOnly?: boolean } | undefined => {
		const ext = lookupExternalSource(host, sourceId, wfHistoryMap, taskHistoryMap);
		if (ext.liveWf) return { readOnly: liveWorkflowIsReadOnly(ext.liveWf) === true };
		if (ext.histWf) return { readOnly: archivedWorkflowIsReadOnly(ext.histWf) === true };
		if (ext.liveTask) return { readOnly: taskIsReadOnly(ext.liveTask, host.team.members[ext.liveTask.target]?.role) };
		if (ext.histTask) return { readOnly: taskIsReadOnly(ext.histTask) };
		return undefined;
	};
}

function makeFreshWorkflowRecord(
	wfId: string,
	component: CompiledComponent,
	meta: {
		name?: string;
		owner: string;
		ownerDepartment: string;
		parentWfId?: string;
		isSingleShortcut?: boolean;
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

/** Compute forward DAG topological levels (ignoring cycle back-edges). */
function computePreviewTopologicalLevels(comp: CompiledComponent): string[][] {
	const forwardIncoming = new Map<string, string[]>();
	const forwardOutgoing = new Map<string, string[]>();
	for (const id of comp.nodeOrder) {
		forwardIncoming.set(id, []);
		forwardOutgoing.set(id, []);
	}
	for (const e of comp.edges) {
		if (e.back) continue;
		if (!comp.nodes[e.from] || !comp.nodes[e.to]) continue;
		forwardIncoming.get(e.to)!.push(e.from);
		forwardOutgoing.get(e.from)!.push(e.to);
	}
	const depth = new Map<string, number>();
	const inDegree = new Map<string, number>();
	for (const id of comp.nodeOrder) {
		inDegree.set(id, forwardIncoming.get(id)!.length);
	}
	const queue: string[] = comp.nodeOrder.filter((id) => (inDegree.get(id) ?? 0) === 0);
	for (const id of queue) depth.set(id, 0);
	let head = 0;
	while (head < queue.length) {
		const cur = queue[head++]!;
		const curDepth = depth.get(cur) ?? 0;
		for (const next of forwardOutgoing.get(cur) ?? []) {
			const candidate = curDepth + 1;
			if ((depth.get(next) ?? 0) < candidate) depth.set(next, candidate);
			const rem = (inDegree.get(next) ?? 1) - 1;
			inDegree.set(next, rem);
			if (rem === 0) queue.push(next);
		}
	}
	// Fallback if any node wasn't visited (defensive against unusual back-edge cycles).
	for (const id of comp.nodeOrder) {
		if (!depth.has(id)) depth.set(id, 0);
	}
	const maxLevel = Math.max(0, ...depth.values());
	const levels: string[][] = Array.from({ length: maxLevel + 1 }, () => []);
	for (const id of comp.nodeOrder) {
		levels[depth.get(id) ?? 0]!.push(id);
	}
	return levels.filter((level) => level.length > 0);
}

/** Pure, read-only `writeScope` overlap check for `create_wf({ preview: true })` (live tasks + cross-component batch collisions). */
function collectPreviewWriteScopeOverlaps(
	host: RuntimeHost,
	team: Team,
	actor: string,
	ownerDepartment: string,
	components: readonly CompiledComponent[],
	reworkExisting?: GraphWorkflowRecord,
): { warnings: string[]; parallelNotes: string[] } {
	const warnings: string[] = [];
	const parallelNotes: string[] = [];
	const seenWarnings = new Set<string>();
	const seenParallel = new Set<string>();
	const pushWarning = (line: string): void => {
		if (!seenWarnings.has(line)) {
			seenWarnings.add(line);
			warnings.push(line);
		}
	};
	const pushParallel = (line: string): void => {
		if (!seenParallel.has(line)) {
			seenParallel.add(line);
			parallelNotes.push(line);
		}
	};

	const filteredLiveTasks = new Map<string, AssignedTaskRecord>();
	for (const [tid, rec] of host.assignedTasks.entries()) {
		if (reworkExisting && rec.workflowId === reworkExisting.id) continue;
		filteredLiveTasks.set(tid, rec);
	}
	const livePoolActiveScopes: ActiveWriteScope[] = [];
	for (const rec of filteredLiveTasks.values()) {
		if (rec.target === "boss" || rec.readOnly === true || !host.isWriteTask(rec.target)) continue;
		const member = team.members[rec.target];
		const department = member?.department || rec.assignerDepartment || undefined;
		if (rec.state === "active" || rec.state === "queued") {
			const declared = normalizeWriteScopeList(
				rec.brief?.writeScope ?? rec.run?.writeScope ?? host.pending.get(rec.taskId)?.writeScope,
			);
			if (declared.length === 0) continue;
			livePoolActiveScopes.push({
				taskId: rec.taskId,
				target: rec.target,
				codename: host.codenameOf(rec.target),
				...(department ? { department } : {}),
				state: rec.state,
				writeScope: declared,
			});
		} else if (rec.state === "pending_review") {
			const wt = host.worktreeOf(rec.taskId);
			if (!wt || isDepartmentWorktree(wt)) continue;
			const declared = normalizeWriteScopeList(rec.brief?.writeScope);
			const touched = rec.deliverableTouchedFiles ?? [];
			if (declared.length === 0 && touched.length === 0) continue;
			livePoolActiveScopes.push({
				taskId: rec.taskId,
				target: rec.target,
				codename: host.codenameOf(rec.target),
				...(department ? { department } : {}),
				state: "pending_review",
				unmergedWorktree: true,
				writeScope: declared,
				...(touched.length > 0 ? { touchedFiles: touched } : {}),
			});
		}
	}

	const formatOverlapHits = (overlap: ReturnType<typeof findWriteScopeOverlaps>[number]): string =>
		overlap.hits
			.slice(0, 6)
			.map((h) => {
				const pathPart = h.incomingPattern === h.otherPath ? h.otherPath : `${h.incomingPattern} <-> ${h.otherPath}`;
				if (h.sharedSymbols?.length) return `${pathPart} [symbol: ${h.sharedSymbols.join(", ")}]`;
				if (h.otherSymbols?.length || h.incomingSymbols?.length) {
					const side = h.otherSymbols?.length
						? `other [${h.otherSymbols.join(", ")}]`
						: `incoming [${h.incomingSymbols!.join(", ")}]`;
					return `${pathPart} (${side} vs whole file)`;
				}
				return pathPart;
			})
			.join(", ");

	const priorBatchScopes: ActiveWriteScope[] = [];
	for (let i = 0; i < components.length; i += 1) {
		const comp = components[i]!;
		const compScopes: ActiveWriteScope[] = [];
		for (const id of comp.nodeOrder) {
			const node = comp.nodes[id];
			if (!node || node.kind !== "agent" || node.readOnly === true) continue;
			const declared = normalizeWriteScopeList(node.writeScope);
			if (declared.length === 0) continue;
			const rawTarget = node.target ?? "";
			const pool = resolvePoolInScope(team, rawTarget, ownerDepartment);
			const isWorkerPool = Boolean(pool && pool.role === "worker");
			const targetForOverlap = isWorkerPool ? `pool:${pool!.name}` : rawTarget;
			const ownerLabel = isWorkerPool ? `pool:${pool!.name}` : `${host.codenameOf(rawTarget)}(${rawTarget})`;

			if (isWorkerPool) {
				for (const overlap of findWriteScopeOverlaps(declared, livePoolActiveScopes, targetForOverlap)) {
					const line = `${overlap.taskId} (${overlap.codename}(${overlap.target}) · ${overlap.state}) -> ${formatOverlapHits(overlap)}`;
					if (overlap.severity === "disjoint_symbols") pushParallel(line);
					else pushWarning(line);
				}
			} else {
				const liveRes = collectWriteScopeOverlapWarningsForHost(host, actor, rawTarget, node.writeScope, {
					readOnly: node.readOnly,
					tasks: filteredLiveTasks,
				});
				for (const w of liveRes.warnings) pushWarning(w);
				for (const p of liveRes.parallelNotes) pushParallel(p);
			}

			// Cross-component batch check (nodes in the same component share one pipeline worktree and are NOT flagged).
			if (priorBatchScopes.length > 0) {
				for (const overlap of findWriteScopeOverlaps(declared, priorBatchScopes, targetForOverlap)) {
					const line = `Component ${i + 1}/${id} (${ownerLabel}) vs ${overlap.taskId} (${overlap.codename}) -> ${formatOverlapHits(overlap)}`;
					if (overlap.severity === "disjoint_symbols") pushParallel(line);
					else pushWarning(line);
				}
			}

			compScopes.push({
				taskId: `Component ${i + 1}/${id}`,
				target: targetForOverlap,
				codename: ownerLabel,
				...(ownerDepartment ? { department: ownerDepartment } : {}),
				state: "queued",
				unmergedWorktree: true,
				writeScope: declared,
			});
		}
		priorBatchScopes.push(...compScopes);
	}

	return { warnings, parallelNotes };
}

function appendPreviewOverlapBlocks(baseMessage: string, overlap: { warnings: string[]; parallelNotes: string[] }): string {
	const parts = [baseMessage];
	if (overlap.warnings.length > 0) {
		parts.push(`[Potential write overlap]\n${overlap.warnings.map((w) => `- ${w}`).join("\n")}`);
	}
	if (overlap.parallelNotes.length > 0) {
		parts.push(`[Same-file parallel (disjoint symbols)]\n${overlap.parallelNotes.map((n) => `- ${n}`).join("\n")}`);
	}
	return parts.join("\n\n");
}

/** Pure, side-effect-free compilation preview renderer shared by Boss and Manager `create_wf({ preview: true })`. */
function formatWorkflowPreview(
	host: RuntimeHost,
	team: Team,
	owner: string,
	ownerDepartment: string,
	components: readonly CompiledComponent[],
	rawNodes: Record<string, GraphNodeInput>,
	options: {
		topName?: string;
		reworkExisting?: GraphWorkflowRecord;
		paused?: boolean;
	} = {},
): string {
	const totalNodes = components.reduce((sum, c) => sum + c.nodeOrder.length, 0);
	const lines: string[] = ["[WORKFLOW PREVIEW]"];
	if (options.reworkExisting) {
		lines.push(
			`Mode: rework round #${options.reworkExisting.round + 1} on ${options.reworkExisting.id} · Nodes: ${totalNodes} · Validation: OK · Side effects: none`,
		);
	} else {
		lines.push(`Components: ${components.length} (${totalNodes} ${totalNodes === 1 ? "node" : "nodes"}) · Validation: OK · Side effects: none`);
	}
	if (options.paused) {
		lines.push("(note: team is currently paused; resume before launching)");
	}

	const now = Date.now();
	for (let i = 0; i < components.length; i += 1) {
		const comp = components[i]!;
		const entryId = comp.entryNodes[0] ?? comp.nodeOrder[0]!;
		const entryTitle = comp.nodes[entryId]?.title;
		const compLabel =
			components.length === 1
				? (options.topName ?? entryTitle)
				: options.topName
					? `${options.topName} · ${entryTitle ?? entryId}`
					: (entryTitle ?? entryId);

		// Build an ephemeral GraphWorkflowRecord strictly in memory so worktree & verdict rules run the EXACT live predicates.
		const tempWf = makeFreshWorkflowRecord(options.reworkExisting?.id ?? `wf-preview-${i + 1}`, comp, {
			...(compLabel ? { name: compLabel } : {}),
			owner,
			ownerDepartment,
			now,
		});
		if (options.reworkExisting?.worktreeId) tempWf.worktreeId = options.reworkExisting.worktreeId;

		const pipelineWriters = comp.nodeOrder.filter((id) => {
			const node = comp.nodes[id];
			return Boolean(node && nodeUsesPipelineWorktree(host, node));
		});
		const hasWritableAgent = comp.nodeOrder.some((id) => isWriteNode(comp.nodes[id]));
		const hasWritableRun = workflowHasMutatingRun(host, tempWf);
		const needsWt = Boolean(options.reworkExisting?.worktreeId) || workflowNeedsPipelineWorktree(host, tempWf);
		const wtDesc = options.reworkExisting?.worktreeId
			? `reuse wt/${options.reworkExisting.worktreeId}`
			: needsWt
				? pipelineWriters.length > 0
					? `lazy wt/<wfId> (shared writers: ${pipelineWriters.join(", ")})`
					: "lazy wt/<wfId> (for { run } gate)"
				: "none";
		const accessDesc = hasWritableAgent || hasWritableRun ? "writable" : "read-only";
		const settlementDesc = needsWt ? "manual (requires finish_wf)" : "automatic (auto-completes without finish_wf)";

		lines.push(
			"",
			`Component ${i + 1}${compLabel ? ` (${redactCommandSecrets(compLabel)})` : ""}`,
			`  Worktree: ${wtDesc}`,
			`  Access: ${accessDesc}`,
			`  Settlement: ${settlementDesc}`,
		);

		const levels = computePreviewTopologicalLevels(comp);
		lines.push("  Topological levels (ignoring loop back-edges):");
		for (let level = 0; level < levels.length; level += 1) {
			lines.push(`    ${level + 1}: ${levels[level]!.join(", ")}`);
		}

		const idWidth = Math.max(4, ...comp.nodeOrder.map((id) => id.length));
		const runBaseCwd = resolveWorkflowRunTarget(host, tempWf).cwd;
		lines.push("  Nodes:");
		for (const id of comp.nodeOrder) {
			const node = comp.nodes[id]!;
			const padId = id.padEnd(idWidth);
			if (node.kind === "run") {
				const cmds = node.run ?? [];
				const integ = node.integration ? `, integration=${node.integration}` : "";
				const runAccess = runNodeIsReadOnly(node, runBaseCwd) ? "read-only" : "writable";
				lines.push(`    ${padId}  -> run (${cmds.length} ${cmds.length === 1 ? "cmd" : "cmds"}${integ}, 0-token host gate, ${runAccess})`);
				continue;
			}
			const target = node.target ?? "?";
			const targetPool = resolvePoolInScope(team, target, ownerDepartment);
			const rawTarget = rawNodes[id]?.target?.trim();
			const routedDept = rawTarget && departmentBy(team, rawTarget) && departmentBy(team, rawTarget)?.manager === target ? rawTarget : undefined;
			const targetLabel = targetPool
				? `pool:${targetPool.name} (${targetPool.role}×${targetPool.members.length}${targetPool.temporary ? ", temp" : ""})`
				: routedDept
					? `dept:${routedDept} -> ${host.codenameOf(target)}(${target})`
					: `${host.codenameOf(target)}(${target})`;
			const tags: string[] = [];
			if (node.readOnly) tags.push("read-only");
			else tags.push("writer");
			if (!node.readOnly && node.isolate === false) tags.push("isolate=false");
			if (node.independent) tags.push("independent");
			if (nodeRequiresExplicitVerdict(tempWf, node)) tags.push("verdict required");
			if (node.writeScope && node.writeScope.length > 0) tags.push(`writeScope:${node.writeScope.length}`);
			lines.push(`    ${padId}  -> ${targetLabel} (${tags.join(", ")})`);
		}

		if (comp.edges.length > 0) {
			lines.push("  Edges:");
			for (const e of comp.edges) {
				const fromTag = e.ref ? `${e.from}#${e.ref}` : e.from;
				const guardTag = e.whenInferred ? `${e.when} [default]` : e.when;
				const maxTag = e.max !== undefined ? `, max=${e.max}` : "";
				const pipeTag = `, pipe=${e.pipe ?? "summary"}`;
				const flags: string[] = [];
				if (e.back) flags.push("[loop]");
				if (!comp.nodes[e.from]) flags.push("[external]");
				const flagTail = flags.length > 0 ? ` ${flags.join(" ")}` : "";
				lines.push(`    ${fromTag} -> ${e.to} (${guardTag}${maxTag}${pipeTag})${flagTail}`);
			}
		}

		lines.push(`  External deps: ${comp.externalRefs.length > 0 ? comp.externalRefs.join(", ") : "(none)"}`);
		const loops = comp.edges.filter((e) => e.max !== undefined || e.back);
		lines.push(
			`  Loops: ${
				loops.length > 0
					? loops.map((e) => `${e.from} -> ${e.to} (${e.when}${e.max !== undefined ? `, max=${e.max}` : ""})`).join("; ")
					: "(none)"
			}`,
		);
		lines.push(`  Outputs: ${comp.outputNodes.join(", ")} [${comp.outputInferred ? "inferred" : "explicit"}]`);
	}

	return lines.join("\n");
}

/** Unified `create_wf` entry point for Boss and sitting Managers. */
export async function createWfForHost(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	actor: string,
	rawParams: BossCreateWfParams | MemberCreateWfParams,
	options?: { actorGeneration?: number },
): Promise<CreateWfResult> {
	const team = host.reload();
	const scope = resolveActorScope(team, actor);
	if (!scope.ok) return { ok: false, message: scope.message };
	const staleActor = staleWorkflowActor(host, actor, options?.actorGeneration);
	if (staleActor) return { ok: false, message: staleActor };
	host.reloadAssignedTasks();

	let req: ReturnType<typeof normalizeCreateWfRequest>;
	try {
		const rawNodes = (rawParams as { nodes?: unknown }).nodes;
		if (rawNodes && typeof rawNodes === "object" && !Array.isArray(rawNodes)) {
			for (const id of Object.keys(rawNodes)) validateNodeId(id);
		}
		req = normalizeCreateWfRequest(rawParams, { allowBossRoot: actor === "boss" });
	} catch (error) {
		return { ok: false, message: `Refused: ${(error as Error).message}` };
	}

	// 1) Boss root objective (`create_wf({ target: "boss", goal })`)
	if (req.mode === "boss_root") {
		if (req.preview === true) {
			const lines = [
				"[WORKFLOW PREVIEW]",
				"Mode: boss root objective · Validation: OK · Side effects: none",
				`Target: boss${req.title ? ` · Title: ${redactCommandSecrets(req.title)}` : ""}`,
				...(req.files?.length ? [`Files: ${req.files.length}`] : []),
			];
			return { ok: true, preview: true, isBossRoot: true, message: lines.join("\n") };
		}
		const wfId = makeWorkflowId();
		try {
			const created = await hooks.createBossRoot({
				wfId,
				goal: req.goal,
				...(req.title ? { title: req.title } : {}),
				...(req.files?.length ? { files: req.files } : {}),
				...(req.context ? { context: req.context } : {}),
			});
			return {
				ok: true,
				wfId: created.taskId,
				wfIds: [created.taskId],
				isBossRoot: true,
				message: `Root workflow ${created.taskId} created${created.title ? ` (${created.title})` : ""}.`,
			};
		} catch (error) {
			return { ok: false, message: `Refused: ${(error as Error).message}` };
		}
	}

	if (host.isPaused && req.preview !== true) {
		return { ok: false, message: "The team is paused; call resume (or /steward resume) before creating workflows." };
	}

	// 2) Graph mode (covers 1-node shortcut, parallel disconnected nodes/subgraphs, multi-step pipelines, and same-wfId rework round N+1!)
	// A rework round on an existing workflow resolves targets (notably department pools) in that workflow's own
	// department scope: boss reworks have the root scope (""), so an eng pool would otherwise be unresolvable.
	const reworkExisting = req.wfId ? ownWorkflow(readWorkflowLedger(host.paths), req.wfId) : undefined;
	const canon = canonicalizeNodes(
		team,
		actor,
		reworkExisting ? reworkExisting.ownerDepartment : scope.ownerDepartment,
		req.nodes,
		req.overrideManager === true,
	);
	if (!canon.ok) return { ok: false, message: `Refused: ${canon.message}` };

	const now = Date.now();
	const wfHistoryMap = buildWfHistoryMap(host);
	const taskHistoryMap = buildTaskHistoryMap(host);

	let components: CompiledComponent[];
	try {
		components = compileWorkflowComponents(
			{
				nodes: canon.nodes,
				...(req.edges ? { edges: req.edges } : {}),
				...(req.output ? { output: req.output } : {}),
			},
			{
				now,
				isReadOnlyTarget: (t) => canon.readOnlyTargets.has(t),
				resolveExternalWf: externalWfResolver(host, wfHistoryMap, taskHistoryMap),
			},
		);
	} catch (error) {
		return { ok: false, message: `Refused: ${(error as Error).message}` };
	}

	// 2a) Rework round N+1 on an existing wfId!
	if (req.wfId) {
		if (components.length !== 1) {
			return {
				ok: false,
				message: `Refused: rework on existing wfId "${req.wfId}" must be a single connected pipeline bound to its worktree (got ${components.length} disconnected components); omit wfId to launch new parallel workflows.`,
			};
		}
		const component = components[0]!;
		const compIsSingle =
			component.nodeOrder.length === 1 &&
			component.edges.length === 0 &&
			component.nodes[component.nodeOrder[0]!]?.kind === "agent";
		const existing = ownWorkflow(readWorkflowLedger(host.paths), req.wfId);
		if (!existing) {
			const archived = wfHistoryMap.get(req.wfId);
			if (archived) {
				return {
					ok: false,
					message: `Refused: workflow "${req.wfId}" is already ${archived.status} and archived. Omit wfId to start a new workflow.`,
				};
			}
			return { ok: false, message: `Refused: workflow "${req.wfId}" not found.` };
		}
		if (existing.owner !== scope.owner && actor !== "boss") {
			return { ok: false, message: `Refused: workflow "${req.wfId}" belongs to ${existing.owner}.` };
		}
		if (existing.status === "running") {
			return {
				ok: false,
				message: `Refused: workflow "${req.wfId}" is still running (round #${existing.round}). Wait for it to return, amend its running node with update_wf({ wfId: "${req.wfId}", ... }), or cancel it with finish_wf({ wfId: "${req.wfId}", outcome: "cancelled" }).`,
			};
		}
		if (existing.status !== "awaiting_settlement" && existing.status !== "blocked") {
			return {
				ok: false,
				message: `Refused: workflow "${req.wfId}" has status "${existing.status}" and cannot start a rework round.`,
			};
		}
		const guard = validateNonBossRunNodes(
			host,
			existing.owner,
			existing.ownerDepartment,
			existing.id,
			component.nodes,
			existing,
		);
		if (!guard.ok) return { ok: false, message: guard.message };

		if (req.preview === true) {
			const overlap = collectPreviewWriteScopeOverlaps(
				host,
				team,
				actor,
				existing.ownerDepartment,
				[component],
				existing,
			);
			const baseMsg = formatWorkflowPreview(host, team, existing.owner, existing.ownerDepartment, [component], req.nodes, {
				topName: req.name ?? existing.name,
				reworkExisting: existing,
				paused: host.isPaused,
			});
			return {
				ok: true,
				preview: true,
				wfId: existing.id,
				round: existing.round + 1,
				...(overlap.warnings.length > 0 ? { warnings: overlap.warnings } : {}),
				...(overlap.parallelNotes.length > 0 ? { parallelNotes: overlap.parallelNotes } : {}),
				message: appendPreviewOverlapBlocks(baseMsg, overlap),
			};
		}

		const ctx: EngineCtx = { host, wfHistoryMap, taskHistoryMap, now };
		const fx = newEffects();
		const nextRoundResult = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
			const wf = ownWorkflow(ledger, req.wfId!);
			if (!wf || (wf.status !== "awaiting_settlement" && wf.status !== "blocked")) {
				return { ok: false as const, message: `Workflow "${req.wfId}" changed state concurrently; refresh with get_wf.` };
			}
			const roundArchive: GraphRoundArchive = {
				round: wf.round,
				startedAt: wf.roundStartedAt,
				endedAt: now,
				status: wf.status,
				nodeSummary: summarizeRoundNodes(wf),
			};
			wf.roundsHistory = [...(wf.roundsHistory ?? []), roundArchive];
			wf.round += 1;
			wf.reworkCount = wf.round - 1;
			if (req.name) wf.name = clipText(redactCommandSecrets(req.name), MAX_WORKFLOW_NAME_CHARS, "…");
			wf.nodes = component.nodes;
			wf.nodeOrder = component.nodeOrder;
			wf.edges = component.edges;
			const edgeStates = Object.create(null) as Record<string, GraphEdgeState>;
			for (const edge of component.edges) edgeStates[edge.id] = { token: "none", runs: 0 };
			wf.edgeStates = edgeStates;
			wf.edgeSeq = component.edgeSeq;
			wf.entryNodes = [...component.entryNodes];
			wf.outputNodes = [...component.outputNodes];
			wf.isSingleShortcut = compIsSingle;
			wf.status = "running";
			delete wf.enteredSettlementAt;
			wf.roundStartedAt = now;
			wf.updatedAt = now;
			advanceInLock(ctx, wf, fx, true);
			markDirty();
			return { ok: true as const, round: wf.round };
		});
		if (!nextRoundResult.ok) return { ok: false, message: `Refused: ${nextRoundResult.message}` };
		// Evict any still-buffered prior-round `[WF DONE]` / `[WF BLOCKED]` or old step notifications once Round N+1 is live.
		evictStaleWorkflowNotifications(host, existing);
		const nextRoundSnap = ownWorkflow(readWorkflowLedger(host.paths), req.wfId);
		if (nextRoundSnap) clearAutoReleasePendingForWorkflow(host, nextRoundSnap);

		const fxOut = await executeEffects(host, hooks, req.wfId, fx, {
			inline: true,
			...(options?.actorGeneration !== undefined ? { actorGeneration: options.actorGeneration } : {}),
		});
		const snap = ownWorkflow(readWorkflowLedger(host.paths), req.wfId);
		const header = `Started round #${nextRoundResult.round} on ${req.wfId}${snap?.worktreeId ? ` (reusing worktree ${snap.worktreeId})` : ""}:`;
		const body = snap ? renderGraph(host, snap, compIsSingle) : `Workflow ${req.wfId} completed immediately.`;
		return {
			ok: true,
			wfId: req.wfId,
			wfIds: [req.wfId],
			round: nextRoundResult.round,
			...(fxOut.warnings.length ? { warnings: fxOut.warnings } : {}),
			...(fxOut.parallelNotes.length ? { parallelNotes: fxOut.parallelNotes } : {}),
			message: [header, body, ...fxOut.notes].filter(Boolean).join("\n"),
		};
	}

	// 3b) New workflow(s): each disconnected component becomes its own independent wf-* pipeline!
	const explicitParentWfId = req.parentWfId?.trim() || undefined;
	if (explicitParentWfId) {
		try {
			resolveTaskLineageForHost(host, "wf-check", actor, true, explicitParentWfId, host.assignedTasks);
		} catch (error) {
			return { ok: false, message: `Refused: ${(error as Error).message}` };
		}
	}

	const componentWfIds = components.map(() => makeWorkflowId());
	for (let i = 0; i < components.length; i += 1) {
		const guard = validateNonBossRunNodes(
			host,
			scope.owner,
			scope.ownerDepartment,
			componentWfIds[i]!,
			components[i]!.nodes,
		);
		if (!guard.ok) return { ok: false, message: guard.message };
	}

	if (req.preview === true) {
		const overlap = collectPreviewWriteScopeOverlaps(
			host,
			team,
			actor,
			scope.ownerDepartment,
			components,
		);
		const baseMsg = formatWorkflowPreview(host, team, scope.owner, scope.ownerDepartment, components, req.nodes, {
			topName: req.name,
			paused: host.isPaused,
		});
		return {
			ok: true,
			preview: true,
			...(overlap.warnings.length > 0 ? { warnings: overlap.warnings } : {}),
			...(overlap.parallelNotes.length > 0 ? { parallelNotes: overlap.parallelNotes } : {}),
			message: appendPreviewOverlapBlocks(baseMsg, overlap),
		};
	}

	const createdIds: string[] = [];
	const renderedParts: string[] = [];
	const allWarnings: string[] = [];
	const allParallelNotes: string[] = [];
	let allSingleReceipts = true;
	const ctx: EngineCtx = { host, wfHistoryMap, taskHistoryMap, now };

	for (let i = 0; i < components.length; i += 1) {
		const comp = components[i]!;
		const wfId = componentWfIds[i]!;
		const compIsSingle =
			comp.nodeOrder.length === 1 &&
			comp.edges.length === 0 &&
			comp.nodes[comp.nodeOrder[0]!]?.kind === "agent";
		const entryId = comp.entryNodes[0] ?? comp.nodeOrder[0];
		const entryTitle = entryId ? comp.nodes[entryId]?.title?.trim() || undefined : undefined;
		let rawCompName: string | undefined;
		if (components.length === 1) {
			rawCompName = req.name ?? entryTitle;
		} else {
			const label = entryTitle ?? entryId;
			rawCompName = req.name && label ? `${req.name} · ${label}` : (req.name ?? label);
		}
		const compName = rawCompName
			? clipText(redactCommandSecrets(rawCompName), MAX_WORKFLOW_NAME_CHARS, "…")
			: undefined;
		const wf = makeFreshWorkflowRecord(wfId, comp, {
			...(compName ? { name: compName } : {}),
			owner: scope.owner,
			ownerDepartment: scope.ownerDepartment,
			...(explicitParentWfId ? { parentWfId: explicitParentWfId } : {}),
			isSingleShortcut: compIsSingle,
			now,
		});
		const fx = newEffects();
		mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
			ledger.workflows[wfId] = wf;
			advanceInLock(ctx, wf, fx, true);
			markDirty();
		});
		clearAutoReleasePendingForWorkflow(host, wf);
		const fxOut = await executeEffects(host, hooks, wfId, fx, {
			inline: true,
			...(options?.actorGeneration !== undefined ? { actorGeneration: options.actorGeneration } : {}),
		});
		if (fxOut.warnings.length) allWarnings.push(...fxOut.warnings);
		if (fxOut.parallelNotes.length) allParallelNotes.push(...fxOut.parallelNotes);
		const snap = ownWorkflow(readWorkflowLedger(host.paths), wfId);
		createdIds.push(wfId);
		if (compIsSingle) {
			const onlyRecord = snap ?? wf;
			const only = ownNode(onlyRecord, onlyRecord.nodeOrder[0]!)!;
			const who = only.assignedMember ? host.codenameOf(only.assignedMember) : (only.target ?? "?");
			const labelPart = components.length > 1 && onlyRecord.name ? ` (${onlyRecord.name})` : "";
			renderedParts.push(
				[
					`Created ${wfId}${labelPart} -> ${who}${only.readOnly ? " (read-only)" : ""}${snap?.worktreeId ? ` [wt:${snap.worktreeId}]` : ""}.`,
					...fxOut.notes,
				]
					.filter(Boolean)
					.join("\n"),
			);
		} else {
			allSingleReceipts = false;
			renderedParts.push(
				[
					snap ? renderGraph(host, snap) : `[${wfId}] completed immediately`,
					...fxOut.notes,
				]
					.filter(Boolean)
					.join("\n"),
			);
		}
	}

	return {
		ok: true,
		wfId: createdIds[0],
		wfIds: createdIds,
		round: 1,
		...(allWarnings.length ? { warnings: allWarnings } : {}),
		...(allParallelNotes.length ? { parallelNotes: allParallelNotes } : {}),
		message:
			createdIds.length === 1
				? renderedParts[0]!
				: allSingleReceipts
					? `Created ${createdIds.length} independent workflow pipeline(s) (${createdIds.join(", ")}):\n${renderedParts.map((p) => `- ${p}`).join("\n")}`
					: `Created ${createdIds.length} independent workflow pipeline(s) (${createdIds.join(", ")}):\n\n${renderedParts.join("\n\n")}`,
	};
}

/** Unified `update_wf`: amend an in-flight running node contract or Boss root objective. Refuses already-returned workflows. */
export async function updateWfForHost(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	actor: string,
	params: BossUpdateWfParams | MemberUpdateWfParams,
	options?: { actorGeneration?: number },
): Promise<UpdateWfResult> {
	const team = host.reload();
	const scope = resolveActorScope(team, actor);
	if (!scope.ok) return { ok: false, status: "blocked", message: scope.message };
	const staleActor = staleWorkflowActor(host, actor, options?.actorGeneration);
	if (staleActor) return { ok: false, status: "blocked", message: staleActor };
	host.reloadAssignedTasks();

	const cleanId = params.wfId.trim();
	if (!cleanId) return { ok: false, status: "error", message: "update_wf requires a non-empty wfId." };

	let parsedWriteScope: WriteScopeEntry[] | undefined;
	try {
		parsedWriteScope = parseWriteScopeShorthand(params.writeScope);
	} catch (error) {
		return { ok: false, status: "error", message: `update_wf failed: ${(error as Error).message}` };
	}

	const patch: TaskPatchInput = {
		...(params.title !== undefined ? { title: params.title } : {}),
		...(params.goal !== undefined ? { goal: params.goal } : {}),
		...(params.files !== undefined ? { files: params.files } : {}),
		...(parsedWriteScope !== undefined ? { writeScope: parsedWriteScope } : {}),
		...(params.context !== undefined ? { context: params.context } : {}),
	};

	// 1) Boss root task in tasks.json
	const rootRow = host.assignedTasks.get(cleanId);
	if (rootRow && rootRow.target === "boss") {
		if (actor !== "boss") {
			return { ok: false, status: "blocked", message: "Refused: only boss can update the boss root workflow." };
		}
		const updated = await hooks.updateTask("boss", cleanId, patch, options?.actorGeneration);
		if (!updated.ok) return { ok: false, status: updated.status ?? "error", message: updated.message };
		return {
			ok: true,
			wfId: cleanId,
			taskId: cleanId,
			target: "boss",
			codename: "boss",
			message: updated.message,
		};
	}

	// 2) Live workflow in workflows.json
	const wf = ownWorkflow(readWorkflowLedger(host.paths), cleanId);
	if (!wf) {
		return { ok: false, status: "error", message: `${WF_NOT_FOUND_PREFIX} "${cleanId}".` };
	}
	if (wf.owner !== scope.owner && actor !== "boss") {
		return { ok: false, status: "blocked", message: `Refused: workflow "${cleanId}" belongs to ${wf.owner}.` };
	}
	if (wf.status !== "running") {
		return {
			ok: false,
			status: "blocked",
			message: `Refused: workflow "${cleanId}" is "${wf.status}" (not running). To start rework round #${wf.round + 1} on this workflow, call create_wf({ wfId: "${cleanId}", ... }).`,
		};
	}

	const runningAgents = wf.nodeOrder
		.map((id) => ownNode(wf, id))
		.filter((n): n is GraphNodeRecord => Boolean(n && n.kind === "agent" && n.state === "running" && n.taskId));
	const explicitNodeId = params.nodeId?.trim() || undefined;
	const targetNode = explicitNodeId
		? ownNode(wf, explicitNodeId)
		: runningAgents.length === 1
			? runningAgents[0]
			: undefined;

	if (!targetNode) {
		if (explicitNodeId) {
			return { ok: false, status: "error", message: `Node "${explicitNodeId}" not found in workflow "${cleanId}".` };
		}
		if (runningAgents.length === 0) {
			return {
				ok: false,
				status: "blocked",
				message: `Workflow "${cleanId}" has no running agent node to amend right now.`,
			};
		}
		return {
			ok: false,
			status: "error",
			message: `Workflow "${cleanId}" has multiple running agent nodes (${runningAgents.map((n) => n.id).join(", ")}); specify nodeId.`,
		};
	}
	if (targetNode.kind !== "agent" || targetNode.state !== "running" || !targetNode.taskId) {
		return {
			ok: false,
			status: "blocked",
			message: `Node "${targetNode.id}" in workflow "${cleanId}" is "${targetNode.state}" (only running agent nodes can be amended via update_wf).`,
		};
	}
	if (actor === "boss") {
		const liveTarget = host.assignedTasks.get(targetNode.taskId)?.target ?? targetNode.assignedMember ?? targetNode.target;
		const override = (params as BossUpdateWfParams).overrideManager === true;
		const blocked = liveTarget ? checkBossDirectCommandGate(team, liveTarget, "update_wf", override) : undefined;
		if (blocked) return { ok: false, status: "blocked", message: blocked };
		// A pool node whose task is still waiting in the shared queue stores the pseudo-target `pool:<name>` (not a member),
		// so the member gate above cannot see the department behind it. Resolve the pool in this workflow's own department
		// scope (with a fail-closed `pool:` fallback) and apply the direct-pool skip-level gate as well.
		const targetPool =
			(targetNode.target?.trim() ? resolvePoolInScope(team, targetNode.target, wf.ownerDepartment) : undefined) ??
			(liveTarget?.trim().toLowerCase().startsWith("pool:") ? poolBy(team, liveTarget) : undefined);
		if (targetPool) {
			const poolBlocked = checkBossDirectPoolGate(team, targetPool, "update_wf", override);
			if (poolBlocked) return { ok: false, status: "blocked", message: poolBlocked };
		}
	}

	const targetTaskId = targetNode.taskId;
	const res = await hooks.updateTask(actor, targetTaskId, patch, options?.actorGeneration);
	if (!res.ok) return { ok: false, status: res.status ?? "error", message: res.message };

	// Mirror updated fields onto the workflow node record, unless the node settled or was rebuilt during the await; a same-name
	// rehire during the await also refuses the mirror, so a stale session cannot mutate the rehired generation's workflow.
	let mirrorStale: string | undefined;
	const mirrored = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		if (options?.actorGeneration !== undefined) {
			const liveGeneration = verifyActorGeneration(host.reload(), actor, options.actorGeneration);
			if (!liveGeneration.ok) {
				mirrorStale = liveGeneration.reason ?? "Refused: the member session belongs to a previous generation";
				return false;
			}
		}
		const liveWf = ownWorkflow(ledger, cleanId);
		if (!liveWf || liveWf.status !== "running") return false;
		const cur = ownNode(liveWf, targetNode.id);
		if (!cur || cur.state !== "running" || cur.taskId !== targetTaskId) return false;
		if (params.title !== undefined) {
			if (params.title.trim()) cur.title = params.title.trim();
			else delete cur.title;
		}
		if (params.goal !== undefined) cur.goal = params.goal.trim();
		if (params.files !== undefined) cur.files = params.files;
		if (parsedWriteScope !== undefined) cur.writeScope = parsedWriteScope;
		if (params.context !== undefined) {
			if (params.context.trim()) cur.context = params.context.trim();
			else delete cur.context;
		}
		cur.updatedAt = Date.now();
		liveWf.updatedAt = cur.updatedAt;
		markDirty();
		return true;
	});
	if (!mirrored) {
		return {
			ok: false,
			status: "blocked",
			wfId: cleanId,
			nodeId: targetNode.id,
			taskId: targetTaskId,
			message:
				mirrorStale ??
				`Refused to mirror the update onto workflow "${cleanId}" node "${targetNode.id}": the workflow or node changed state while the task was being updated.`,
		};
	}

	return {
		ok: true,
		wfId: cleanId,
		nodeId: targetNode.id,
		taskId: targetTaskId,
		target: res.target,
		codename: res.codename,
		...(res.warnings ? { warnings: res.warnings } : {}),
		...(res.parallelNotes ? { parallelNotes: res.parallelNotes } : {}),
		message: `Updated ${cleanId} (node "${targetNode.id}" · ${res.codename}): ${res.message}`,
	};
}

/** Unified `finish_wf`: settle/merge returned write workflows, cancel running/blocked workflows, or close Boss root. */
export async function finishWfForHost(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	actor: string,
	params: BossFinishWfParams | MemberFinishWfParams,
	options?: { actorGeneration?: number },
): Promise<FinishWfResult> {
	const team = host.reload();
	const scope = resolveActorScope(team, actor);
	const outcome: "done" | "cancelled" = params.outcome === "cancelled" ? "cancelled" : "done";
	if (!scope.ok) {
		return { ok: false, outcome, results: [], succeeded: 0, failed: 1, message: scope.message };
	}
	const staleActor = staleWorkflowActor(host, actor, options?.actorGeneration);
	if (staleActor) {
		return { ok: false, outcome, results: [], succeeded: 0, failed: 1, message: staleActor };
	}
	host.reloadAssignedTasks();

	if ((params as Record<string, unknown>).wfIds !== undefined) {
		return {
			ok: false,
			outcome,
			results: [],
			succeeded: 0,
			failed: 1,
			message: 'Refused: "wfIds" is removed; use items: [{ wfId: "..." }, ...] (with optional top-level merge/outcome).',
		};
	}

	if (params.items !== undefined && params.wfId !== undefined) {
		return {
			ok: false,
			outcome,
			results: [],
			succeeded: 0,
			failed: 1,
			message: "finish_wf cannot combine wfId and items; pick one.",
		};
	}

	type Entry = {
		wfId: string;
		outcome?: "done" | "cancelled";
		summary?: string;
		merge?: boolean;
		strategy?: WorktreeMergeStrategy;
		message?: string;
	};
	const bossParams = params as BossFinishWfParams;
	const entries: Entry[] = [];
	const seen = new Set<string>();

	if (params.items !== undefined) {
		for (const item of params.items) {
			const clean = String(item.wfId ?? "").trim();
			if (!clean) {
				return { ok: false, outcome, results: [], succeeded: 0, failed: 1, message: "Every finish_wf item requires a non-empty wfId." };
			}
			if (seen.has(clean)) {
				return { ok: false, outcome, results: [], succeeded: 0, failed: 1, message: `Refused: duplicate wfId "${clean}" in finish_wf items.` };
			}
			seen.add(clean);
			const bossItem = item as NonNullable<BossFinishWfParams["items"]>[number];
			entries.push({
				wfId: clean,
				...(item.outcome !== undefined ? { outcome: item.outcome } : {}),
				summary: item.summary?.trim() || params.summary?.trim() || undefined,
				merge: item.merge !== undefined ? item.merge : params.merge,
				strategy: bossItem.strategy ?? bossParams.strategy,
				message: bossItem.message?.trim() || bossParams.message?.trim() || undefined,
			});
		}
	} else {
		const clean = String(params.wfId ?? "").trim();
		if (clean) {
			entries.push({
				wfId: clean,
				summary: params.summary?.trim() || undefined,
				merge: params.merge,
				strategy: bossParams.strategy,
				message: bossParams.message?.trim() || undefined,
			});
		}
	}

	if (entries.length === 0) {
		return { ok: false, outcome, results: [], succeeded: 0, failed: 1, message: "finish_wf requires wfId or items." };
	}

	// Always settle subordinate workflows before Boss root so batch calls like `finish_wf({ items: [{ wfId: root }, { wfId: sub1 }, { wfId: sub2 }] })` work cleanly.
	entries.sort((a, b) => {
		const aRoot = host.assignedTasks.get(a.wfId)?.target === "boss" ? 1 : 0;
		const bRoot = host.assignedTasks.get(b.wfId)?.target === "boss" ? 1 : 0;
		return aRoot - bRoot;
	});

	const isBatch = entries.length > 1;
	const results: FinishWfItemResult[] = [];

	for (const entry of entries) {
		host.reloadAssignedTasks();
		const entryOutcome: "done" | "cancelled" = entry.outcome ?? outcome;
		// A same-name rehire during a previous entry's await (or the caller's own await) invalidates the whole session: refuse the
		// remaining entries instead of letting the previous generation mutate the rehired member's workflows and tasks.
		const staleEntry = staleWorkflowActor(host, actor, options?.actorGeneration);
		if (staleEntry) {
			results.push({ wfId: entry.wfId, ok: false, outcome: entryOutcome, message: staleEntry });
			continue;
		}
		const wf = ownWorkflow(readWorkflowLedger(host.paths), entry.wfId);

		if (wf) {
			if (wf.owner !== scope.owner && actor !== "boss") {
				results.push({
					wfId: entry.wfId,
					ok: false,
					outcome: entryOutcome,
					message: `Refused: workflow "${entry.wfId}" belongs to ${wf.owner}.`,
				});
				continue;
			}

			// A terminal row still in the ledger means an earlier archive attempt stopped half-way (failed append or crash):
			// finish the archive idempotently instead of re-running merge/drop and appending a second history line. A cancelled
			// row whose tasks/worktree still need the cancel pass must not be archived here (R5 fail-closed): demote it so the
			// retry runs cancel/drop instead of silently stranding the live task and worktree.
			if (wf.status === "completed" || wf.status === "cancelled") {
				const blockedBy = terminalArchiveBlockedBy(host, wf);
				if (blockedBy) {
					mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
						const live = ownWorkflow(ledger, entry.wfId);
						if (!live || (live.status !== "completed" && live.status !== "cancelled")) return;
						live.status = "awaiting_settlement";
						live.updatedAt = Date.now();
						markDirty();
					});
					results.push({
						wfId: entry.wfId,
						ok: false,
						outcome: entryOutcome,
						message: `Cancel incomplete for ${entry.wfId}: ${blockedBy}; the workflow is reset to awaiting_settlement with its tasks/worktree intact. Retry finish_wf({ wfId: "${entry.wfId}", outcome: "cancelled" }) after the blocking condition clears.`,
					});
					continue;
				}
				const archivedNow = archiveWorkflow(host, wf, wf.status, {
					reason: terminalArchiveReasonOf(wf),
					finishedAt: wf.updatedAt,
				});
				if (!archivedNow.ok) {
					results.push({
						wfId: entry.wfId,
						ok: false,
						outcome: entryOutcome,
						message: `Workflow "${entry.wfId}" is ${wf.status} but archiving failed: ${archivedNow.message}. It stays in the ledger for a later retry.`,
					});
					continue;
				}
				const releaseNotes = await finishArchivedWorkflowCloseout(host, hooks, wf, actor);
				const tempSuffix = releaseNotes.length > 0 ? `\n${releaseNotes.join("\n")}` : "";
				results.push({
					wfId: entry.wfId,
					ok: true,
					outcome: entryOutcome,
					message: `Workflow "${entry.wfId}" was already ${wf.status} and is now archived (no finish_wf needed).${tempSuffix}`,
				});
				continue;
			}

			if (entryOutcome === "cancelled") {
				const reason = entry.summary ?? "Cancelled by owner";
				const tasksToCancel: string[] = [];
				const runsToAbort: string[] = [];
				const preCancelSnapshot = wf;
				const archivedSnapshot = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
					const live = ownWorkflow(ledger, entry.wfId);
					if (!live) return undefined;
					for (const n of Object.values(live.nodes)) {
						if (n.kind === "run" && n.state === "running") runsToAbort.push(n.id);
						// A loop re-entry that could not cancel its in-flight task moved the old task id into historyTaskIds;
						// cancellation must still find any live task there instead of archiving the workflow and dropping its worktree.
						for (const tid of [n.taskId, ...(n.historyTaskIds ?? [])]) {
							if (!tid || tasksToCancel.includes(tid)) continue;
							if (host.assignedTasks.has(tid) || host.pending.has(tid)) tasksToCancel.push(tid);
						}
						if (!isTerminalNodeState(n.state)) {
							n.state = "cancelled";
							n.blockReason = reason;
							n.updatedAt = Date.now();
						}
					}
					live.status = "cancelled";
					live.updatedAt = Date.now();
					const snap = structuredClone(live);
					markDirty();
					return snap;
				});
				// Every bound step task must really cancel: if any cancellation is refused (for example a task still
				// running in another live front-end session), keep the workflow unarchived and its worktree intact
				// instead of orphaning an active task outside the workflow ledger's ownership guard.
				const cancelFailures: string[] = [];
				const cancelledTaskIds = new Set<string>();
				for (const tid of tasksToCancel) {
					let failure: string | undefined;
					try {
						const cancelling = await hooks.finishTask(actor, tid, "cancelled", {
						summary: reason,
						...(options?.actorGeneration !== undefined ? { actorGeneration: options.actorGeneration } : {}),
					});
						if (cancelling.ok) cancelledTaskIds.add(tid);
						else failure = cancelling.message;
					} catch (error) {
						failure = error instanceof Error ? error.message : String(error);
					}
					if (failure !== undefined) cancelFailures.push(`${tid}: ${failure}`);
				}
				if (cancelFailures.length > 0 && preCancelSnapshot) {
					mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
						const live = ownWorkflow(ledger, entry.wfId);
						if (!live) return;
						live.status = preCancelSnapshot.status;
						live.updatedAt = preCancelSnapshot.updatedAt;
						for (const [nid, prev] of Object.entries(preCancelSnapshot.nodes)) {
							const cur = live.nodes[nid];
							if (!cur) continue;
							// Tasks that really were cancelled keep their terminal binding; every other node returns to its pre-cancel state.
							if (cur.taskId && cancelledTaskIds.has(cur.taskId)) continue;
							if (!isTerminalNodeState(prev.state)) {
								cur.state = prev.state;
								if (prev.blockReason !== undefined) cur.blockReason = prev.blockReason;
								else delete cur.blockReason;
								cur.updatedAt = prev.updatedAt;
							}
						}
						markDirty();
					});
					results.push({
						wfId: entry.wfId,
						ok: false,
						outcome: "cancelled",
						message: `Cancel refused for ${entry.wfId}: could not cancel ${cancelFailures.length} step task(s) (${cancelFailures.join("; ")}); the workflow and its worktree are kept. Retry from the owning session or after the blocking condition clears.`,
					});
					continue;
				}
				for (const nid of runsToAbort) hooks.acceptanceRunner.cancel(runKey(entry.wfId, nid));
				if (wf.worktreeId && host.worktreeOf(wf.worktreeId)) {
					const dropped = await host.settleWorktree(wf.worktreeId, "drop", { force: true });
					if (!dropped.ok) {
						// Fail closed: archiving a cancelled workflow releases its worktree ownership guard and strands the
						// uncleaned worktree. Keep the workflow in the ledger as awaiting_settlement with its worktree record
						// so the operator can retry the cancel once the blocking condition clears.
						mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
							const live = ownWorkflow(ledger, entry.wfId);
							if (!live) return;
							live.status = "awaiting_settlement";
							live.updatedAt = Date.now();
							markDirty();
						});
						results.push({
							wfId: entry.wfId,
							ok: false,
							outcome: "cancelled",
							message: `Cancel incomplete for ${entry.wfId}: could not clean up its worktree; the workflow and worktree are kept (stays awaiting_settlement): ${dropped.message}. Retry finish_wf after the blocking condition clears.`,
							...(dropped.messageZh ? { messageZh: dropped.messageZh } : {}),
						});
						continue;
					}
				}
				if (archivedSnapshot) {
					const staleBeforeArchive = staleWorkflowActor(host, actor, options?.actorGeneration);
					if (staleBeforeArchive) {
						results.push({ wfId: entry.wfId, ok: false, outcome: "cancelled", message: staleBeforeArchive });
						continue;
					}
					const archivedNow = archiveWorkflow(host, archivedSnapshot, "cancelled", { reason });
					if (!archivedNow.ok) {
						results.push({
							wfId: entry.wfId,
							ok: false,
							outcome: "cancelled",
							message: `Cancel of ${entry.wfId} finished but archiving failed: ${archivedNow.message}. The workflow stays cancelled in the ledger; retry finish_wf or restart to reconcile the archive.`,
						});
						continue;
					}
				}
				const releaseNotes = await finishArchivedWorkflowCloseout(host, hooks, archivedSnapshot ?? wf, actor);
				const tempSuffix = releaseNotes.length > 0 ? `\n${releaseNotes.join("\n")}` : "";
				results.push({
					wfId: entry.wfId,
					ok: true,
					outcome: "cancelled",
					message: `Cancelled workflow ${entry.wfId}.${tempSuffix}`,
				});
				continue;
			}

			// outcome === "done"
			if (wf.status === "running") {
				results.push({
					wfId: entry.wfId,
					ok: false,
					outcome: entryOutcome,
					message: `Refused: workflow "${entry.wfId}" is still running; wait for it to return or cancel with finish_wf({ wfId: "${entry.wfId}", outcome: "cancelled" }).`,
				});
				continue;
			}

			const wt = wf.worktreeId ? host.worktreeOf(wf.worktreeId) : undefined;
			const hasLiveWt = Boolean(wt && !isDepartmentWorktree(wt) && existsSync(wt.path));
			// Fail closed only when the worktree record is still tracked but its directory vanished: that is the
			// anomaly where the pipeline branch may still hold unmerged commits. A missing record on an
			// awaiting_settlement row is the crash-recovery window after a successful merge/drop already cleaned it
			// up (ledger update interrupted by lock timeout/crash/stale actor), which must stay retryable.
			if (wt && !isDepartmentWorktree(wt) && !existsSync(wt.path)) {
				// The workflow owns a pipeline worktree (`worktreeId` set) but its directory is gone: fail closed
				// instead of treating it as "no worktree" and archiving while unmerged commits stay on the branch.
				results.push({
					wfId: entry.wfId,
					ok: false,
					outcome: entryOutcome,
					message:
						entry.merge === true
							? `Merge failed for ${entry.wfId}: pipeline worktree "${wf.worktreeId}" is missing on disk (${wt.path}) while its record is still tracked; the workflow stays awaiting_settlement and its branch is preserved. Restore the worktree directory or settle with outcome: "cancelled" to discard.`
							: `Refused: workflow "${entry.wfId}" still tracks pipeline worktree "${wf.worktreeId}" (${wt.path}), but its directory is missing, so unmerged changes cannot be verified; the workflow stays awaiting_settlement and its branch is preserved. Restore the worktree directory or settle with outcome: "cancelled" to discard.`,
				});
				continue;
			}
			let merged = false;
			let mergeNote = "";

			if (hasLiveWt && wt) {
				if (entry.merge === true) {
					const firstWrite = wf.nodeOrder.map((id) => ownNode(wf, id)).find((n) => n && isWriteNode(n));
					const derivedTitle = deriveTaskTitle(wf.name ?? firstWrite?.title, firstWrite?.goal ?? wf.id);
					const commitMsg = redactCommandSecrets(
						entry.message ??
							(derivedTitle
								? /^(?:feat|fix|refactor|docs|test|chore|perf|ci|build)\b/i.test(derivedTitle)
									? `${derivedTitle} (${wf.id})`
									: `steward: ${derivedTitle} (${wf.id})`
								: `steward: merge ${wf.id}`),
					);
					const mergeRes = await host.settleWorktree(wf.worktreeId!, "merge", {
						// A resident department manager merging its own department pipeline is in flight inside its own turn, so it must be exempted as the verified requester (boss carries no member identity and stays unset).
						...(actor !== "boss" ? { requester: actor } : {}),
						...(entry.strategy ? { strategy: entry.strategy } : {}),
						message: commitMsg,
						abortOnConflict: isBatch,
					});
					if (!mergeRes.ok) {
						results.push({
							wfId: entry.wfId,
							ok: false,
							outcome: entryOutcome,
							message: `Merge failed for ${entry.wfId}: ${mergeRes.message}`,
							...(mergeRes.messageZh ? { messageZh: mergeRes.messageZh } : {}),
						});
						continue;
					}
					// A kept-scene merge (unmerged branch history, ignored deliverables, or an unconfirmed list) reports ok:true
					// while leaving the worktree/branch in place. Do not archive it as completed/mergedAt: keep the workflow
					// awaiting_settlement so the operator can retry with strategy "no-ff" or drop with force: true.
					const remainingWt = host.worktreeOf(wf.worktreeId!);
					const keptScene =
						mergeRes.cleanupIncomplete !== true && Boolean(remainingWt && existsSync(remainingWt.path));
					if (keptScene) {
						results.push({
							wfId: entry.wfId,
							ok: false,
							outcome: "done",
							message: `Merge kept the worktree for ${entry.wfId} (workflow stays awaiting_settlement): ${mergeRes.message}`,
							...(mergeRes.messageZh ? { messageZh: mergeRes.messageZh } : {}),
						});
						continue;
					}
					merged = true;
					mergeNote = ` · ${mergeRes.message}`;
				} else {
					const changeState = worktreeChangeState(wt);
					if (changeState === "dirty") {
						results.push({
							wfId: entry.wfId,
							ok: false,
							outcome: entryOutcome,
							message: `Refused: workflow "${entry.wfId}" still has unmerged changes in worktree ${wt.branch}. Pass merge: true to merge and settle, or outcome: "cancelled" to discard.`,
						});
						continue;
					}
					if (changeState === "unknown") {
						results.push({
							wfId: entry.wfId,
							ok: false,
							outcome: entryOutcome,
							message: `Refused: cannot verify whether workflow "${entry.wfId}" has unmerged changes in worktree ${wt.branch} (git status/HEAD probe failed); the worktree and branch are kept. Pass merge: true to merge and settle, or outcome: "cancelled" to discard.`,
						});
						continue;
					}
					// Ignored deliverables are invisible to `git status --porcelain` and never enter a commit: dropping
					// the worktree here would silently delete them. Keep the scene and direct the operator to merge/cancel.
					const ignored = ignoredArtifacts(wt.path);
					if (shouldKeepWorktree(ignored)) {
						const listed = ignored.ok
							? ignored.files.length > 0
								? ` (${ignored.files.slice(0, 5).join(", ")}${ignored.more > 0 ? ` +${ignored.more} more` : ""})`
								: ""
							: " (ignored deliverables could not be verified)";
						results.push({
							wfId: entry.wfId,
							ok: false,
							outcome: entryOutcome,
							message: `Refused: workflow "${entry.wfId}" has ignored deliverables that never entered a commit${listed} in worktree ${wt.branch}; the worktree and branch are kept. Pass merge: true to merge and settle, or outcome: "cancelled" to discard.`,
						});
						continue;
					}
					const dropped = await host.settleWorktree(wf.worktreeId!, "drop", { force: true });
					if (!dropped.ok) {
						results.push({
							wfId: entry.wfId,
							ok: false,
							outcome: entryOutcome,
							message: `Refused: could not clean up worktree for workflow "${entry.wfId}"; the workflow and worktree are kept (stays awaiting_settlement): ${dropped.message}. Retry finish_wf after the blocking condition clears, or pass outcome: "cancelled" to discard.`,
							...(dropped.messageZh ? { messageZh: dropped.messageZh } : {}),
						});
						continue;
					}
				}
			}

			const staleBeforeComplete = staleWorkflowActor(host, actor, options?.actorGeneration);
			if (staleBeforeComplete) {
				results.push({ wfId: entry.wfId, ok: false, outcome: entryOutcome, message: staleBeforeComplete });
				continue;
			}
			const archivedSnapshot = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
				const live = ownWorkflow(ledger, entry.wfId);
				if (!live) return undefined;
				live.status = "completed";
				live.updatedAt = Date.now();
				const snap = structuredClone(live);
				markDirty();
				return snap;
			});
			if (archivedSnapshot) {
				const archivedNow = archiveWorkflow(host, archivedSnapshot, "completed", {
					...(entry.summary ? { reason: entry.summary } : {}),
					...(merged ? { mergedAt: Date.now() } : {}),
				});
				if (!archivedNow.ok) {
					results.push({
						wfId: entry.wfId,
						ok: false,
						outcome: entryOutcome,
						message: `Workflow "${entry.wfId}" completed but archiving failed: ${archivedNow.message}. It stays completed in the ledger; retry finish_wf or restart to reconcile the archive.`,
					});
					continue;
				}
			}
			const releaseNotes = await finishArchivedWorkflowCloseout(host, hooks, archivedSnapshot ?? wf, actor);
			const tempSuffix = releaseNotes.length > 0 ? `\n${releaseNotes.join("\n")}` : "";
			results.push({
				wfId: entry.wfId,
				ok: true,
				outcome: entryOutcome,
				...(merged ? { merged: true } : {}),
				message: `Settled workflow ${entry.wfId}${wf.round > 1 ? ` (round #${wf.round})` : ""}${mergeNote}.${tempSuffix}`,
			});
			continue;
		}

		// Not in workflows.json -> check Boss root (or direct task row) in tasks.json
		const row = host.assignedTasks.get(entry.wfId);
		if (row?.workflowId) {
			results.push({
				wfId: entry.wfId,
				ok: false,
				outcome: entryOutcome,
				message: `Refused: "${entry.wfId}" is a step task of workflow "${row.workflowId}". Call finish_wf({ wfId: "${row.workflowId}", ... }) to settle the workflow instead.`,
			});
			continue;
		}
		if (row && row.target === "boss") {
			const openWfs = Object.values(readWorkflowLedger(host.paths).workflows).filter(
				(w) => w.status === "running" || w.status === "awaiting_settlement" || w.status === "blocked",
			);
			if (openWfs.length > 0 && entryOutcome === "done") {
				const list = openWfs.map((w) => `${w.id}(${w.status})`).join(", ");
				results.push({
					wfId: entry.wfId,
					ok: false,
					outcome: entryOutcome,
					message: `Refused: cannot close boss root workflow "${entry.wfId}" while ${openWfs.length} workflow(s) remain open: ${list}. Settle or cancel them first.`,
				});
				continue;
			}
			const fin = await hooks.finishTask(actor, entry.wfId, entryOutcome, {
				...(entry.summary ? { summary: entry.summary } : {}),
				...(options?.actorGeneration !== undefined ? { actorGeneration: options.actorGeneration } : {}),
			});
			results.push({
				wfId: entry.wfId,
				ok: fin.ok,
				outcome: entryOutcome,
				message: fin.message,
				...(!fin.ok && fin.messageZh ? { messageZh: fin.messageZh } : {}),
			});
			continue;
		}

		if (row) {
			const fin = await hooks.finishTask(actor, entry.wfId, entryOutcome, {
				...(entry.summary ? { summary: entry.summary } : {}),
				...(entry.merge ? { merge: true } : {}),
				...(entry.strategy ? { strategy: entry.strategy } : {}),
				...(entry.message ? { message: entry.message } : {}),
				...(options?.actorGeneration !== undefined ? { actorGeneration: options.actorGeneration } : {}),
			});
			results.push({
				wfId: entry.wfId,
				ok: fin.ok,
				outcome: entryOutcome,
				message: fin.message,
				...(!fin.ok && fin.messageZh ? { messageZh: fin.messageZh } : {}),
			});
			continue;
		}

		// Already auto-completed read-only workflow in history? Give a clear helpful message.
		const archived = readWorkflowHistory(host.paths).find((h) => h.id === entry.wfId);
		if (archived) {
			results.push({
				wfId: entry.wfId,
				ok: false,
				outcome: entryOutcome,
				message: `Workflow "${entry.wfId}" is already ${archived.status} and archived (no finish_wf needed).`,
			});
			continue;
		}

		results.push({
			wfId: entry.wfId,
			ok: false,
			outcome: entryOutcome,
			message: `${WF_NOT_FOUND_PREFIX} "${entry.wfId}".`,
		});
	}

	hooks.onChange();
	const succeeded = results.filter((r) => r.ok).length;
	const failed = results.length - succeeded;
	const message =
		results.length === 1
			? results[0]!.message
			: `finish_wf (${outcome}): ${succeeded}/${results.length} succeeded${failed > 0 ? `, ${failed} failed` : ""}:\n${results.map((r) => `- ${r.wfId}: ${r.ok ? "ok" : "FAILED"} — ${r.message}`).join("\n")}`;

	return {
		ok: failed === 0,
		outcome,
		results,
		succeeded,
		failed,
		message,
	};
}

function serializeTaskRecordForJson(rec: {
	taskId: string;
	workflowId?: string;
	workflowNodeId?: string;
	target: string;
	assigner: string;
	state: string;
	title?: string;
	text?: string;
	pool?: string;
	waitingPool?: boolean;
	waitingDependency?: boolean;
	readOnly?: boolean;
	reportedDone?: boolean;
	deliverableVersion?: number;
	deliverablePath?: string;
	reworkCount?: number;
	createdAt: number;
	lastBlockerText?: string;
}, projectRoot: string): GetWfJsonTask {
	const rawTitle = rec.title?.trim() || (rec.text ? deriveTaskTitle(undefined, rec.text) : undefined);
	const title = rawTitle ? clipText(redactCommandSecrets(rawTitle), 80, "…") : undefined;
	const blocker = rec.lastBlockerText?.trim() ? clipText(redactCommandSecrets(rec.lastBlockerText.trim()), 160, "…") : undefined;
	const delivPath = rec.deliverablePath?.trim()
		? isAbsolute(rec.deliverablePath.trim())
			? relative(projectRoot, rec.deliverablePath.trim())
			: rec.deliverablePath.trim()
		: undefined;
	return {
		taskId: rec.taskId,
		...(rec.workflowId ? { workflowId: rec.workflowId } : {}),
		...(rec.workflowNodeId ? { workflowNodeId: rec.workflowNodeId } : {}),
		target: rec.target,
		assigner: rec.assigner,
		state: rec.state,
		...(title ? { title } : {}),
		...(rec.pool ? { pool: rec.pool } : {}),
		...(rec.waitingPool ? { waitingPool: true } : {}),
		...(rec.waitingDependency ? { waitingDependency: true } : {}),
		...(rec.readOnly ? { readOnly: true } : {}),
		...(rec.reportedDone ? { reportedDone: true } : {}),
		...(rec.deliverableVersion !== undefined ? { deliverableVersion: rec.deliverableVersion } : {}),
		...(delivPath ? { deliverablePath: delivPath } : {}),
		...(rec.reworkCount !== undefined && rec.reworkCount > 0 ? { reworkCount: rec.reworkCount } : {}),
		createdAt: rec.createdAt,
		...(blocker ? { lastBlockerText: blocker } : {}),
	};
}

/** Structured scoped JSON snapshot for `get_wf({ format: "json" })` (Boss and host-side queries). */
function getWfJsonForHost(
	host: RuntimeHost,
	hooks: Pick<WorkflowEngineHooks, "getTaskText"> & Partial<Pick<WorkflowEngineHooks, "acceptanceRunner">>,
	actor: string,
	params: BossGetWfParams | MemberGetWfParams,
): string {
	const team = host.reload();
	host.reloadAssignedTasks();
	if (host.taskStore.readFault !== undefined) {
		return hooks.getTaskText({ section: "assigned" });
	}
	const now = Date.now();
	const actorMember = actor === "boss" ? undefined : team.members[actor];
	const isBoss = actor === "boss";
	const ownerDept = isBoss ? "" : (actorMember?.department ?? "").trim();
	const scope = {
		actor,
		role: isBoss ? "boss" : (actorMember?.role ?? "member"),
		department: ownerDept,
	};
	const wfId = params.wfId?.trim() || undefined;
	const ledger = readWorkflowLedger(host.paths);

	// 1) Single-ID lookup (`wfId` passed)
	if (wfId) {
		const wf = ownWorkflow(ledger, wfId);
		if (wf) {
			const isOwner = isBoss || wf.owner === actor || (actorMember?.role === "manager" && Boolean(ownerDept) && wf.ownerDepartment === ownerDept);
			const isParticipant = Object.values(wf.nodes).some((n) => {
				if (n.assignedMember === actor) return true;
				const target = n.target?.trim();
				if (!target) return false;
				return target === actor || Boolean(poolBy(team, target)?.members.includes(actor));
			});
			if (!isOwner && !isParticipant) {
				return `${WF_NOT_FOUND_PREFIX} "${wfId}" (outside your visibility scope).`;
			}
			const snapshot: GetWfJsonSnapshot = {
				schemaVersion: 1,
				scope,
				section: "single",
				generatedAt: now,
				workflow: serializeLiveWorkflowForJson(wf, {
					now,
					projectRoot: host.paths.projectRoot,
					includeNotesFor: { actor, isOwner },
					...(wf.status === "awaiting_settlement" ? { settlementInput: buildSettlementWorkflowInput(host, wf) } : {}),
				}),
			};
			return JSON.stringify(snapshot);
		}
		const archived = readWorkflowHistory(host.paths).find((h) => h.id === wfId);
		if (
			archived &&
			(isBoss ||
				archived.owner === actor ||
				(actorMember?.role === "manager" && Boolean(ownerDept) && archived.ownerDepartment === ownerDept))
		) {
			const snapshot: GetWfJsonSnapshot = {
				schemaVersion: 1,
				scope,
				section: "single",
				generatedAt: now,
				workflow: serializeArchivedWorkflowForJson(archived, {
					now,
					projectRoot: host.paths.projectRoot,
				}),
			};
			return JSON.stringify(snapshot);
		}
		const liveTask = host.assignedTasks.get(wfId);
		if (liveTask && (isBoss || liveTask.target === actor || liveTask.assigner === actor)) {
			const snapshot: GetWfJsonSnapshot = {
				schemaVersion: 1,
				scope,
				section: "single",
				generatedAt: now,
				task: serializeTaskRecordForJson(liveTask, host.paths.projectRoot),
			};
			return JSON.stringify(snapshot);
		}
		return `${WF_NOT_FOUND_PREFIX} "${wfId}".`;
	}

	const section = params.section ?? (isBoss ? "assigned" : "all");
	if (section === "profiles" || params.member?.trim() || params.module?.trim()) {
		// Delegate profile errors/filtering verbatim for now (keep error prefixes intact).
		const profileText = hooks.getTaskText({ section: "profiles", member: params.member, module: params.module });
		if (profileText.startsWith("Member profile") || profileText.startsWith("Task ledger")) return profileText;
		return JSON.stringify({
			schemaVersion: 1,
			scope,
			section: "profiles",
			generatedAt: now,
			profilesText: redactCommandSecrets(profileText),
		});
	}

	if (section === "plan") {
		const rootRec = [...host.assignedTasks.values()].find((r) => r.target === "boss" && r.state === "active");
		const visibleMemberNames = new Set(
			isBoss
				? bossVisibleMembers(team).direct.map((m) => m.name)
				: Object.values(team.members)
						.filter((m) => (m.department ?? "").trim() === ownerDept)
						.map((m) => m.name),
		);
		const memberPlans = [...host.assignedTasks.values()]
			.filter((r) => r.target !== "boss" && r.state === "active" && r.plan && visibleMemberNames.has(r.target))
			.map((r) => ({
				member: r.target,
				taskId: r.taskId,
				...(r.title ? { title: redactCommandSecrets(r.title) } : {}),
				steps: r.plan!.steps.map((s) => ({ title: redactCommandSecrets(s.title), status: s.status })),
			}));
		const snapshot: GetWfJsonSnapshot = {
			schemaVersion: 1,
			scope,
			section: "plan",
			generatedAt: now,
			plan: {
				...(rootRec?.plan
					? {
							root: {
								taskId: rootRec.taskId,
								...(rootRec.title ? { title: redactCommandSecrets(rootRec.title) } : {}),
								steps: rootRec.plan.steps.map((s) => ({ title: redactCommandSecrets(s.title), status: s.status })),
							},
						}
					: {}),
				members: memberPlans,
			},
		};
		return JSON.stringify(snapshot);
	}

	// Build authoritative Allocation map (identical to `[ORG]` and `[TEAM STATUS]`).
	const allocatedTaskByMember = new Map<string, string>();
	for (const rec of host.assignedTasks.values()) {
		if (
			rec.target !== "boss" &&
			rec.waitingDependency !== true &&
			rec.waitingPool !== true &&
			rec.reportedDone !== true &&
			(rec.state === "active" || rec.state === "queued")
		) {
			if (!allocatedTaskByMember.has(rec.target) || rec.state === "active") {
				allocatedTaskByMember.set(rec.target, rec.taskId);
			}
		}
	}
	for (const [taskId, pendingJob] of host.pending) {
		const existing = host.assignedTasks.get(taskId);
		if (existing && (existing.reportedDone === true || existing.state === "pending_review")) continue;
		if (pendingJob.target && pendingJob.target !== "boss" && !allocatedTaskByMember.has(pendingJob.target)) {
			allocatedTaskByMember.set(pendingJob.target, taskId);
		}
	}

	const isUnavailable = (name: string): boolean => host.stoppingMembers.has(name) || host.pausedTarget(name);

	// 2) Visible workflows
	const isOwnedWf = (wf: GraphWorkflowRecord): boolean =>
		isBoss ||
		wf.owner === actor ||
		Boolean(actorMember?.role === "manager" && ownerDept && wf.ownerDepartment === ownerDept);
	const visibleWfs = Object.values(ledger.workflows).filter((wf) => {
		if (isOwnedWf(wf)) return true;
		return Object.values(wf.nodes).some(
			(n) =>
				n.assignedMember === actor ||
				n.target === actor ||
				Boolean(n.target && poolBy(team, n.target)?.members.includes(actor)),
		);
	});
	const filteredWfs =
		section === "ready" || section === "decisions"
			? visibleWfs.filter((wf) => isOwnedWf(wf) && (wf.status === "awaiting_settlement" || wf.status === "blocked"))
			: visibleWfs;
	const workflows = filteredWfs.map((wf) =>
		serializeLiveWorkflowForJson(wf, {
			now,
			projectRoot: host.paths.projectRoot,
			...(wf.status === "awaiting_settlement" ? { settlementInput: buildSettlementWorkflowInput(host, wf) } : {}),
		}),
	);

	// 3) Visible pools in scope (direct-tier for Boss; own department for Manager)
	const canManageScope = isBoss || actorMember?.role === "manager";
	const pools: GetWfJsonPool[] = canManageScope
		? poolsInScope(team, ownerDept).map((p) => {
				const liveMembers = p.members.filter((m) => Boolean(team.members[m]) && !isUnavailable(m));
				const active = liveMembers.filter((m) => allocatedTaskByMember.has(m)).length;
				const queued = [...host.assignedTasks.values()].filter(
					(t) => t.waitingPool === true && t.pool === p.name,
				).length;
				return {
					name: p.name,
					role: p.role,
					department: p.department,
					temporary: p.temporary === true,
					total: liveMembers.length,
					active,
					available: Math.max(0, liveMembers.length - active),
					queued,
					members: [...liveMembers],
				};
			})
		: [];

	// 4) Direct child departments (hierarchically folded)
	const deptReports = isBoss
		? host.listDepartmentDeliveryReports()
		: actorMember?.role === "manager" && ownerDept
			? host.listDepartmentDeliveryReports({ ownerDepartment: ownerDept })
			: [];
	const reportByDept = new Map(deptReports.map((r) => [r.department, r] as const));
	const directDepts = isBoss
		? team.departments.filter((d) => !(d.parent ?? "").trim())
		: actorMember?.role === "manager" && ownerDept
			? childDepartments(team, ownerDept)
			: [];
	const departments: GetWfJsonDepartment[] = directDepts.map((d) => {
		const subtreeStaff = Object.values(team.members).filter((m) => {
			if (m.role === "manager" || isUnavailable(m.name)) return false;
			const md = (m.department ?? "").trim();
			return md === d.name || isDescendantDepartment(team, md, d.name);
		});
		const activeStaff = subtreeStaff.filter((m) => allocatedTaskByMember.has(m.name)).length;
		const subtreePoolNames = new Set(
			(team.pools ?? [])
				.filter((p) => p.department === d.name || isDescendantDepartment(team, p.department, d.name))
				.map((p) => p.name),
		);
		const queuedPoolTasks = [...host.assignedTasks.values()].filter(
			(t) => t.waitingPool === true && Boolean(t.pool) && subtreePoolNames.has(t.pool!),
		).length;
		const mgrName = d.manager?.trim() || undefined;
		const mgrMember = mgrName ? team.members[mgrName] : undefined;
		const rep = reportByDept.get(d.name);
		return {
			name: d.name,
			parent: d.parent ?? "",
			...(mgrName ? { manager: mgrName } : {}),
			...(mgrMember?.codename ? { managerCodename: mgrMember.codename } : {}),
			...(mgrName && isUnavailable(mgrName) ? { managerPaused: true } : {}),
			temporary: d.temporary === true,
			totalStaff: subtreeStaff.length,
			activeStaff,
			availableStaff: Math.max(0, subtreeStaff.length - activeStaff),
			queuedPoolTasks,
			readyOutputs: rep?.readyUnits.length ?? 0,
			readyUnitIds: rep ? rep.readyUnits.map((u) => u.unitId) : [],
			...(rep?.unknownUnits?.length ? { unknownUnitIds: [...rep.unknownUnits] } : {}),
			...(rep?.dependencies.length
				? {
						dependencies: rep.dependencies.map((dep) => ({
							from: dep.from,
							to: dep.to,
							provenance: dep.provenance,
							reason: dep.reason,
						})),
					}
				: {}),
		};
	});
	const filteredDepartments =
		section === "ready" || section === "decisions" ? departments.filter((d) => d.readyOutputs > 0) : departments;

	// 5) Direct-tier visible members (respecting hierarchical folding + Allocation × Execution separation)
	const visibleMemberObjs: Member[] = isBoss
		? bossVisibleMembers(team).direct
		: actorMember?.role === "manager" && ownerDept
			? Object.values(team.members).filter((m) => {
					if (m.name === actor) return false;
					const md = (m.department ?? "").trim();
					if (md === ownerDept) return true;
					const directChild = directDepts.find((d) => d.name === md);
					if (!directChild) return false;
					return m.role === "manager" || !directChild.manager;
				})
			: actorMember
				? [actorMember]
				: [];

	const members: GetWfJsonMember[] = [...visibleMemberObjs]
		.sort((a, b) => a.name.localeCompare(b.name))
		.map((m) => {
			const st = host.tracker.get(m.name);
			const trackerState = st?.state ?? "idle";
			const allocatedTaskId = allocatedTaskByMember.get(m.name);
			const allocation: "assigned" | "available" =
				allocatedTaskId || trackerState === "running" || trackerState === "stuck" ? "assigned" : "available";
			const execution = allocatedTaskId && trackerState === "idle" ? "starting" : trackerState;
			const displayTaskId = st?.taskId ?? allocatedTaskId;
			const silentMs =
				st && typeof st.lastEventAt === "number" && st.lastEventAt > 0 && (trackerState === "running" || trackerState === "stuck")
					? Math.max(0, now - st.lastEventAt)
					: undefined;
			const paused = host.pausedTarget(m.name);
			return {
				name: m.name,
				codename: host.codenameOf(m.name),
				role: m.role,
				department: m.department ?? "",
				...(m.pool ? { pool: m.pool } : {}),
				temporary: m.temporary === true,
				allocation,
				execution,
				...(displayTaskId ? { taskId: displayTaskId } : {}),
				...(st?.activityPhase ? { activity: st.activityPhase } : {}),
				...(silentMs !== undefined ? { silentMs } : {}),
				...(paused ? { paused: true } : {}),
			};
		});

	// 6) Open visible tasks (excluding terminal/superseded/auto-closing delivered workflow steps)
	const visibleMemberSet = new Set(visibleMemberObjs.map((m) => m.name));
	const visiblePoolSet = new Set(pools.map((p) => p.name));
	const tasks: GetWfJsonTask[] = [];
	for (const rec of host.assignedTasks.values()) {
		if (rec.workflowId) {
			const wf = ownWorkflow(ledger, rec.workflowId);
			const node = rec.workflowNodeId && wf ? ownNode(wf, rec.workflowNodeId) : undefined;
			const workflowTerminal =
				(wf !== undefined && (wf.status === "completed" || wf.status === "cancelled")) ||
				(!wf && rec.reportedDone === true);
			const stepSuperseded = Boolean(
				wf &&
					rec.workflowNodeId &&
					(!node || (node.taskId !== undefined && node.taskId !== rec.taskId) || node.historyTaskIds?.includes(rec.taskId)),
			);
			if ((workflowTerminal || stepSuperseded) && (rec.state === "pending_review" || rec.reportedDone === true)) {
				continue;
			}
			if (rec.state === "pending_review" && rec.reportedDone === true) continue;
		}
		if (isBoss) {
			if (rec.target === "boss" && section !== "all") continue;
		} else if (actorMember?.role === "manager") {
			const inScope =
				rec.target === actor ||
				rec.assigner === actor ||
				visibleMemberSet.has(rec.target) ||
				(rec.waitingPool === true && Boolean(rec.pool) && visiblePoolSet.has(rec.pool!));
			if (!inScope) continue;
		} else {
			if (rec.target !== actor || rec.waitingDependency === true) continue;
		}
		if ((section === "ready" || section === "decisions") && rec.state !== "pending_review" && !rec.lastBlockerText) {
			continue;
		}
		tasks.push(serializeTaskRecordForJson(rec, host.paths.projectRoot));
	}

	const gateSnap = hooks.acceptanceRunner?.gateQueueSnapshot();
	const snapshot: GetWfJsonSnapshot = {
		schemaVersion: 1,
		scope,
		section,
		generatedAt: now,
		workflows,
		pools,
		departments: filteredDepartments,
		members,
		tasks,
		...(gateSnap
			? {
					gateQueue: {
						running: gateSnap.runningCount,
						maxConcurrency: gateSnap.maxConcurrency,
						queued: gateSnap.queuedCount,
						throttled: gateSnap.throttled,
					},
				}
			: {}),
	};
	return JSON.stringify(snapshot);
}

/** Owner-only static `create_wf` definition lookup (`get_wf({ wfId, format: "definition" })`). */
function getWfDefinitionForHost(
	host: RuntimeHost,
	actor: string,
	params: BossGetWfParams | MemberGetWfParams,
): string {
	const wfId = params.wfId?.trim() || undefined;
	if (!wfId) {
		return `${WF_DEFINITION_REFUSED_PREFIX}get_wf with format="definition" requires wfId.`;
	}
	const team = host.reload();
	const isBoss = actor === "boss";
	const actorMember = isBoss ? undefined : team.members[actor];
	const ownerDept = isBoss ? "" : (actorMember?.department ?? "").trim();
	const isOwnerOf = (owner: string, ownerDepartment: string): boolean =>
		isBoss ||
		(actorMember?.role === "manager" &&
			(owner === actor || (Boolean(ownerDept) && ownerDepartment === ownerDept)));

	const ledger = readWorkflowLedger(host.paths);
	const wf = ownWorkflow(ledger, wfId);
	if (wf) {
		if (!isOwnerOf(wf.owner, wf.ownerDepartment)) {
			return `${WF_DEFINITION_REFUSED_PREFIX}only the workflow owner may read the full definition of "${wfId}".`;
		}
		return JSON.stringify(serializeLiveWorkflowDefinition(wf));
	}
	const history = readWorkflowHistory(host.paths);
	let archived: GraphWorkflowHistoryRecord | undefined;
	for (let i = history.length - 1; i >= 0; i--) {
		if (history[i]?.id === wfId) {
			archived = history[i];
			break;
		}
	}
	if (archived) {
		if (!isOwnerOf(archived.owner, archived.ownerDepartment)) {
			return `${WF_DEFINITION_REFUSED_PREFIX}only the workflow owner may read the full definition of "${wfId}".`;
		}
		return JSON.stringify(serializeArchivedWorkflowDefinition(archived));
	}
	return `${WF_NOT_FOUND_PREFIX} "${wfId}".`;
}

/** Unified `get_wf`: inspect one workflow/task or view live workflows + triage/plan/profile sections. */
export function getWfTextForHost(
	host: RuntimeHost,
	hooks: Pick<WorkflowEngineHooks, "getTaskText"> & Partial<Pick<WorkflowEngineHooks, "acceptanceRunner">>,
	actor: string,
	params: BossGetWfParams | MemberGetWfParams = {},
): string {
	if (params.format === "definition") {
		return getWfDefinitionForHost(host, actor, params);
	}
	if (params.format === "json") {
		return getWfJsonForHost(host, hooks, actor, params);
	}
	const team = host.reload();
	host.reloadAssignedTasks();
	const wfId = params.wfId?.trim() || undefined;
	const ledger = readWorkflowLedger(host.paths);

	if (wfId) {
		const wf = ownWorkflow(ledger, wfId);
		if (wf) {
			const isOwner = actor === "boss" || wf.owner === actor;
			const isParticipant = Object.values(wf.nodes).some((n) => {
				if (n.assignedMember === actor) return true;
				const target = n.target?.trim();
				if (!target) return false;
				return target === actor || Boolean(poolBy(team, target)?.members.includes(actor));
			});
			if (!isOwner && !isParticipant) {
				return `${WF_NOT_FOUND_PREFIX} "${wfId}" (outside your visibility scope).`;
			}
			const lines: string[] = [renderGraph(host, wf)];
			lines.push(
				`Owner: ${wf.owner}${wf.ownerDepartment ? ` (${wf.ownerDepartment})` : ""} · Round: #${wf.round} (${wf.reworkCount} rework)${wf.parentWfId ? ` · Parent: ${wf.parentWfId}` : ""}`,
			);
			if (wf.contributors.length > 0) {
				lines.push(`Writers: ${wf.contributors.map((m) => `${host.codenameOf(m)}(${m})`).join(", ")}`);
			}
			const wtLine = formatWorktreeSummaryLine(host, wf);
			if (wtLine) lines.push(wtLine);
			for (const id of wf.nodeOrder) {
				const n = ownNode(wf, id)!;
				if (n.kind === "run" && n.state === "running" && hooks.acceptanceRunner) {
					const qPos = hooks.acceptanceRunner.queuePosition(runKey(wf.id, id));
					if (qPos !== undefined) {
						const snap = hooks.acceptanceRunner.gateQueueSnapshot();
						const loadNote = snap.throttled ? ", waiting for host headroom" : "";
						lines.push(
							`  [${id}] queued in gate queue (#${qPos}/${snap.queuedCount} · ${snap.runningCount}/${snap.maxConcurrency} running${loadNote})`,
						);
						continue;
					}
				}
				if (!n.outputSummary && !n.outputPath && !n.blockReason) continue;
				const relPath = n.outputPath
					? ` (${isAbsolute(n.outputPath) ? relative(host.paths.projectRoot, n.outputPath) : n.outputPath})`
					: "";
				const detail = n.blockReason
					? `BLOCKED: ${n.blockReason}`
					: (n.outputSummary ?? "");
				lines.push(`  [${id}] ${detail}${relPath}`);
			}
			if (wf.roundsHistory?.length) {
				lines.push(`Previous rounds: ${wf.roundsHistory.map((r) => `#${r.round} (${r.status})`).join(" -> ")}`);
			}
			if (wf.notes) {
				const noteBlocks: string[] = [];
				for (const [memberName, entries] of Object.entries(wf.notes)) {
					if (!Object.hasOwn(wf.notes, memberName) || !entries?.length) continue;
					if (!isOwner && memberName !== actor) continue;
					noteBlocks.push(`- ${host.codenameOf(memberName)}(${memberName}):\n${formatNumberedNotes(entries)}`);
				}
				if (noteBlocks.length > 0) {
					lines.push("", "[WORKFLOW NOTES]", ...noteBlocks);
				}
			}
			const verEntries = collectWorkflowVerificationIds(wf).flatMap(
				(vid) => readTaskVerification(host.paths, vid).entries,
			);
			if (verEntries.length > 0) {
				const wt = wf.worktreeId ? host.worktreeOf(wf.worktreeId) : host.worktreeOf(wf.id);
				const liveFp = wt && existsSync(wt.path) ? computeWorktreeContentFingerprint(wt.path) : undefined;
				const verBlock = formatVerificationBlock({
					entries: verEntries,
					...(liveFp ? { liveFingerprint: liveFp } : {}),
				});
				if (verBlock) lines.push("", verBlock);
			}
			return lines.join("\n");
		}
		const archived = readWorkflowHistory(host.paths).find((h) => h.id === wfId);
		if (archived && (actor === "boss" || archived.owner === actor)) {
			const lines = [
				`[WF ${archived.id}${archived.name ? ` · ${archived.name}` : ""}] ${archived.status} (archived)`,
				`Owner: ${archived.owner} · Round: #${archived.round} (${archived.reworkCount} rework)${archived.contributors.length ? ` · Writers: ${archived.contributors.join(", ")}` : ""}`,
			];
			if (archived.reason) lines.push(`Reason: ${archived.reason}`);
			for (const n of archived.nodeSummary) {
				lines.push(`  - ${n.id} (${n.state}${n.verdict ? ` · ${n.verdict}` : ""}${n.assignedMember ? ` · ${n.assignedMember}` : ""})${n.outputSummary ? `: ${n.outputSummary}` : ""}`);
			}
			return lines.join("\n");
		}
		// Fall back to direct task lookup (Boss root wf-* or individual live step task).
		const taskText = hooks.getTaskText({ taskId: wfId });
		if (taskText.startsWith("Task not found:")) {
			return `${WF_NOT_FOUND_PREFIX} "${wfId}".`;
		}
		return taskText;
	}

	// Section-based overview
	const section = params.section;
	if (section === "profiles" || params.member?.trim() || params.module?.trim()) {
		return hooks.getTaskText({ section: "profiles", member: params.member, module: params.module });
	}
	if (section === "plan") {
		return hooks.getTaskText({ section: "plan" });
	}

	const visibleWfs = Object.values(ledger.workflows).filter((wf) => {
		if (actor === "boss") return true;
		if (wf.owner === actor) return true;
		const actorMember = team.members[actor];
		if (actorMember?.role === "manager" && actorMember.department && wf.ownerDepartment === actorMember.department) {
			return true;
		}
		return false;
	});

	const awaiting = visibleWfs.filter((w) => w.status === "awaiting_settlement");
	const blocked = visibleWfs.filter((w) => w.status === "blocked");
	const running = visibleWfs.filter((w) => w.status === "running");

	if (section === "decisions" || section === "ready") {
		const baseReady = hooks.getTaskText({ section });
		if (baseReady.startsWith("Task ledger unreadable")) return baseReady;
		const actorMember = actor === "boss" ? undefined : team.members[actor];
		const deptReports =
			actor === "boss"
				? host.listDepartmentDeliveryReports()
				: actorMember?.role === "manager" && actorMember.department
					? host.listDepartmentDeliveryReports({ ownerDepartment: actorMember.department })
					: [];
		const deptOutputsBlock = formatDepartmentOutputsForReady(deptReports);
		if (visibleWfs.length === 0 && !deptOutputsBlock) return baseReady;
		const header = section === "decisions" ? "[DECISIONS]" : "[READY]";
		// Keep the task-level queue body from the standalone renderer, dropping its own header and trailing
		// `[Capacity]` footer so the merged output carries one header and one capacity tail.
		const capIdx = baseReady.indexOf("\n[Capacity]");
		const capTail = capIdx >= 0 ? baseReady.slice(capIdx) : "";
		const baseBody = capIdx >= 0 ? baseReady.slice(0, capIdx) : baseReady;
		const bodyLines = baseBody.split("\n");
		if (bodyLines[0] === header) bodyLines.shift();
		const taskQueue = bodyLines.join("\n").trim();
		const wfLines: string[] = [];
		if (awaiting.length > 0) {
			wfLines.push(...renderAwaitingSettlementWorkflowsBlock(awaiting.map((wf) => buildSettlementWorkflowInput(host, wf))));
		}
		if (blocked.length > 0) {
			wfLines.push(`BLOCKED (${blocked.length})`);
			for (const wf of blocked) {
				const bNode = Object.values(wf.nodes).find((n) => n.state === "blocked");
				wfLines.push(`  ${wf.id}${wf.name ? `  ${wf.name}` : ""}  ${bNode?.blockReason ? clipText(bNode.blockReason, 80, "…") : "blocked"}`);
			}
		}
		if (running.length > 0) {
			wfLines.push(`IN PROGRESS (${running.length}): ${running.map((w) => w.id).join(", ")}`);
		}
		const blocks = [taskQueue, wfLines.join("\n"), deptOutputsBlock].filter(Boolean);
		return blocks.length > 0 ? `${header}\n${blocks.join("\n\n")}${capTail}` : `${header}${capTail}`;
	}

	const isCompactOverview = section !== "all";
	const visibleWfIds = isCompactOverview && visibleWfs.length > 0 ? new Set(visibleWfs.map((w) => w.id)) : undefined;
	const baseView = hooks.getTaskText({
		...(section ? { section } : {}),
		compactOverview: isCompactOverview,
		...(visibleWfIds ? { excludeWorkflowIds: visibleWfIds } : {}),
	});
	// Fail-closed on corrupt task ledger: never prepend `[ORG]` (which would mask `isError` prefix checks and show misleading idle counts).
	if (host.taskStore.readFault !== undefined || baseView.startsWith("Task ledger ")) {
		return baseView;
	}
	const actorMember = actor === "boss" ? undefined : team.members[actor];
	const deptReports =
		actor === "boss"
			? host.listDepartmentDeliveryReports()
			: actorMember?.role === "manager" && actorMember.department
				? host.listDepartmentDeliveryReports({ ownerDepartment: actorMember.department })
				: [];
	const readyOutputsByDept = new Map(deptReports.map((r) => [r.department, r.readyUnits.length] as const));
	const orgOverview = formatOrgOverviewTree({
		owner: actor,
		team,
		tasks: [...host.assignedTasks.values()],
		pending: host.pending,
		readyOutputsByDept,
		awaitingWorkflows: awaiting.length,
		blockedWorkflows: blocked.length,
	});
	// Tier-2 overview renders 1-line workflow summaries (full ASCII topology stays in Tier-3 `get_wf({ wfId })`).
	const wfSection =
		visibleWfs.length > 0
			? `[WORKFLOWS (${visibleWfs.length})]\n${visibleWfs
					.map((wf) =>
						renderWorkflowSummaryLine(wf, {
							describe: (node) => (node.assignedMember ? host.codenameOf(node.assignedMember) : undefined),
						}),
					)
					.join("\n")}`
			: "";
	const gateSnap = hooks.acceptanceRunner?.gateQueueSnapshot();
	const gateLine =
		gateSnap && gateSnap.queuedCount > 0
			? `[GATE QUEUE] ${gateSnap.runningCount}/${gateSnap.maxConcurrency} running · ${gateSnap.queuedCount} queued${gateSnap.throttled ? " (host load high)" : ""}`
			: "";
	return [orgOverview, wfSection, gateLine, baseView].filter(Boolean).join("\n\n");
}
