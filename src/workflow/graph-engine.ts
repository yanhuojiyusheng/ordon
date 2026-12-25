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
import { actingSuperiorOfDepartment, activeManagerOfDepartment, ancestorManagersOf, departmentBy, resolveDepartmentManagerTarget } from "../team/department.js";
import { poolBy, resolvePoolInScope, stripPoolPrefix } from "../team/pool.js";
import { findMember } from "../team/team.js";
import type { Member, Role, Team } from "../team/types.js";
import {
	normalizeCreateWfRequest,
	parseWriteScopeShorthand,
	type BossCreateWfParams,
	type BossFinishWfParams,
	type BossUpdateWfParams,
	type MemberCreateWfParams,
	type MemberFinishWfParams,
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
	computeWorkflowContentDigest,
	edgeMatchesOutcome,
	effectiveEdgeMax,
	evaluateNodeContentFreshness,
	formatContentRev,
	lookupWorkflowContentRev,
	MAX_LOOP_BOUND,
	MAX_TOPOLOGY_HISTORY,
	MAX_TOTAL_LOOP_RUNS,
	nodeRequiresExplicitVerdict,
	recordWorkflowContentRevision,
	validateNodeId,
	workflowHasMutableContent,
	type CompiledComponent,
	type GraphEdge,
	type GraphEdgeOutcome,
	type GraphEdgeState,
	type GraphEdgeToken,
	type GraphNodeInput,
	type GraphNodeRecord,
	type GraphPendingLoopEntry,
	type GraphPendingLoopReentry,
	type GraphRoundArchive,
	type GraphRoundNodeSummary,
	type GraphTopologyRevision,
	type GraphWorkflowHistoryRecord,
	type GraphWorkflowLedger,
	type GraphWorkflowRecord,
	archivedTopologyOf,
	isTerminalNodeState,
	isVerdictNode,
	isWorkflowQuiescent,
	isWriteNode,
	loopBody,
} from "./graph-model.js";
import { renderWorkflowGraph } from "./graph-render.js";
import {
	archiveWorkflowRecord,
	mutateWorkflowLedger,
	ownNode,
	ownWorkflow,
	readWorkflowHistoryMap,
	readWorkflowLedger,
} from "./graph-store.js";
import { isReadOnlyCommand, sandboxAvailable, worktreeSandboxCommand } from "./readonly.js";
import { clipText, makeTaskId, readRegularFileSync, redactCommandSecrets } from "./report.js";
import type { ReceiptDelivery, ReceiptMeta } from "./runtime-delivery.js";
import type {
	AssignedTaskRecord,
	FinishTaskResult,
	RuntimeHost,
	TalkResult,
	UpdateTaskResult,
} from "./runtime-types.js";
import { clearPendingWorktreeMergeMarker, readTaskHistoryMap, type TaskHistoryRecord } from "./task-history.js";
import { collectWriteScopeOverlapWarningsForHost, resolveTaskLineageForHost } from "./tasks/dispatch.js";
import { recordWorkflowPoolRoute } from "./tasks/pool-scheduler.js";
import { sanitizeDeliverableDecisionBrief, type DeliverableDecisionBrief } from "./deliverable.js";
import { clearTaskVerification, readAllTaskVerifications } from "./verification-store.js";
import type { NotificationGuard } from "./wait-barrier.js";
import { parseWfNodeTarget } from "./wf-query-core.js";
import { computeActorReadScope } from "./wf-read-model.js";
import { resolveWorkflowRefsBlock } from "./wf-refs.js";
import { serializeArchivedWorkflowDefinition, serializeLiveWorkflowDefinition } from "./wf-snapshot.js";
import { checkpointSharedWorktreeForStep } from "./worktree-coordinator.js";
import {
	canonicalDir,
	formatDeliverWorktreeDiffDetailed,
	headTreeOf,
	ignoredArtifacts,
	inspectWorkingTreeDirtiness,
	isDepartmentWorktree,
	isScratchWorktree,
	isSnapshotWorktree,
	repoRoot,
	shouldKeepWorktree,
	type WorktreeMergeStrategy,
	type WorktreeRecord,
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
	code?: "PAUSED";
	warnings?: string[];
	parallelNotes?: string[];
	message: string;
}

export interface UpdateWfItemResult {
	wfId: string;
	nodeId?: string;
	taskId?: string;
	target?: string;
	codename?: string;
	ok: boolean;
	status?: "blocked" | "error";
	code?: "PAUSED";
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
	code?: "PAUSED";
	warnings?: string[];
	parallelNotes?: string[];
	results?: UpdateWfItemResult[];
	succeeded?: number;
	failed?: number;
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

export interface ContentIdentityCheck {
	command: string;
	ok: boolean;
	exitCode: number | null;
	at: number;
}

export interface ContentIdentityVerificationSummary {
	status: "passed" | "partial" | "failed" | "unverified";
	passed: number;
	failed: number;
	checks: ContentIdentityCheck[];
	/** Checks run on a dirty or status-unknown snapshot working directory (never attributed to the clean Git tree). */
	workingDirChecks?: ContentIdentityCheck[];
}

export interface ContentIdentityReport {
	snapshotId: string;
	verificationStatus: "passed" | "partial" | "failed" | "unverified";
	verification: ContentIdentityVerificationSummary;
	verifiedCommand?: string;
	verifiedAt?: number;
	verifiedTree: string;
	landedTree?: string;
	contentMatch: "yes" | "no" | "unknown";
	contentMatches?: boolean;
	targetDirtyFiles?: number;
	targetDirtyUnknown?: boolean;
	snapshotInputs: string[];
	landedWfIds: string[];
	summary: string;
}

export interface FinishWfResult {
	ok: boolean;
	outcome: "done" | "cancelled";
	results: FinishWfItemResult[];
	succeeded: number;
	failed: number;
	message: string;
	messageZh?: string;
	contentIdentity?: ContentIdentityReport;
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
		/** Workflow department scope for resolving `pool:<name>` targets when boss or an acting superior dispatches. */
		ownerDepartment?: string;
		requireVerdict?: boolean;
		excludeTargets?: string[];
		vizSource?: { from: string; fromLabel: string; summaryPrefix?: string };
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
	deliverableBrief?: DeliverableDecisionBrief;
}

export interface WorkflowDeliveryOutcome {
	suppressDefaultReceipt: boolean;
}

interface SiblingFailureNotice {
	nodeId: string;
	member: string;
	taskId?: string;
	fromNodeId: string;
	fromLabel: string;
	targetNodeId: string;
	summary: string;
	exhausted?: boolean;
}

/** Side effects collected under the ledger lock and executed after it is released. */
interface Effects {
	dispatch: Array<{ nodeId: string; feedback?: string }>;
	runs: Array<{ nodeId: string; triggerSender?: string }>;
	abortRuns: string[];
	cancelTasks: Array<{ nodeId: string; taskId: string }>;
	blocked: Array<{ nodeId: string; reason: string }>;
	siblingNotices: SiblingFailureNotice[];
}

const newEffects = (): Effects => ({
	dispatch: [],
	runs: [],
	abortRuns: [],
	cancelTasks: [],
	blocked: [],
	siblingNotices: [],
});

interface EngineCtx {
	host: RuntimeHost;
	wfHistoryMap: ReadonlyMap<string, GraphWorkflowHistoryRecord>;
	taskHistoryMap: ReadonlyMap<string, TaskHistoryRecord>;
	now: number;
}

export function makeWorkflowId(): string {
	return `wf-${randomBytes(4).toString("hex")}`;
}

export const runKey = (wfId: string, nodeId: string): string => `wf:${wfId}:${nodeId}`;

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

function formatRelativeProjectPath(projectRoot: string, filePath: string | undefined): string | undefined {
	if (!filePath?.trim()) return undefined;
	const rel = relative(projectRoot, filePath);
	return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : filePath;
}

const PRIOR_ROUND_MAX_CHARS = 600;
const PRIOR_ROUND_MAX_RISKS = 3;

/**
 * Render a bounded, M13-redacted `[PRIOR ROUND #N]` summary from `wf.roundsHistory.at(-1)` for entry
 * agent nodes starting round N+1 (skipped for `independent: true` clean-room nodes and intra-round loop
 * re-entries, which already receive `[LOOP FEEDBACK]`).
 */
function buildPriorRoundBlock(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
	node: GraphNodeRecord,
): string | undefined {
	if (wf.round <= 1 || !wf.roundsHistory?.length) return undefined;
	if (node.independent === true) return undefined;
	if (node.activations > 1) return undefined;
	if (!wf.entryNodes.includes(node.id)) return undefined;

	const prev = wf.roundsHistory[wf.roundsHistory.length - 1];
	if (!prev || prev.nodeSummary.length === 0) return undefined;

	const lines: string[] = [`[PRIOR ROUND #${prev.round} · ${prev.status}]`];
	const riskEntries: Array<{ nodeId: string; priority: number; risk: string }> = [];

	for (const ns of prev.nodeSummary) {
		const who = ns.assignedMember
			? `${host.codenameOf(ns.assignedMember)}`
			: ns.kind === "run"
				? "run"
				: ns.kind;
		const statusTag = ns.verdict ?? ns.state;
		const rawSummary = ns.deliverableBrief?.summary ?? ns.outputSummary ?? "";
		const cleanSummary = rawSummary ? clipText(redactCommandSecrets(rawSummary.replace(/\s+/g, " ").trim()), 110, "…") : "";
		const relPath = formatRelativeProjectPath(host.paths.projectRoot, ns.outputPath);
		const pathTag = relPath ? ` (${redactCommandSecrets(relPath)})` : "";
		const detail = cleanSummary ? `: ${cleanSummary}` : "";
		lines.push(`- ${ns.id} (${who} · ${statusTag})${detail}${pathTag}`);
		const priority = ns.verdict === "fail" || ns.state === "blocked" || ns.state === "failed" ? 0 : 1;
		for (const risk of ns.deliverableBrief?.risks ?? []) {
			const cleanRisk = redactCommandSecrets(risk.replace(/\s+/g, " ").trim());
			if (cleanRisk) riskEntries.push({ nodeId: ns.id, priority, risk: cleanRisk });
		}
	}

	if (riskEntries.length > 0) {
		riskEntries.sort((a, b) => a.priority - b.priority);
		const chosen = riskEntries.slice(0, PRIOR_ROUND_MAX_RISKS);
		lines.push("  risks:");
		for (const item of chosen) {
			lines.push(`  • [${item.nodeId}] ${clipText(item.risk, 100, "…")}`);
		}
		if (riskEntries.length > chosen.length) {
			lines.push(`  • … +${riskEntries.length - chosen.length} more risk(s)`);
		}
	}

	const rendered = lines.join("\n");
	return rendered.length <= PRIOR_ROUND_MAX_CHARS
		? rendered
		: clipText(rendered, PRIOR_ROUND_MAX_CHARS, "…");
}

function cloneLiveWorkflowDefinitionNodes(existing: GraphWorkflowRecord): {
	nodes: Record<string, GraphNodeInput>;
	edges?: string[];
	output?: string[];
	name?: string;
} {
	const { definition } = serializeLiveWorkflowDefinition(existing);
	const nodes: Record<string, GraphNodeInput> = Object.create(null);
	for (const [nid, defNode] of Object.entries(definition.nodes)) {
		const origNode = ownNode(existing, nid);
		nodes[nid] = {
			...(defNode.target !== undefined ? { target: defNode.target } : {}),
			...(defNode.goal !== undefined ? { goal: defNode.goal } : {}),
			...(defNode.run !== undefined ? { run: [...defNode.run] } : {}),
			...(origNode?.integration !== undefined ? { integration: origNode.integration } : {}),
			...(defNode.title !== undefined ? { title: defNode.title } : {}),
			...(defNode.context !== undefined ? { context: defNode.context } : {}),
			...(defNode.files !== undefined ? { files: [...defNode.files] } : {}),
			...(defNode.writeScope !== undefined ? { writeScope: [...defNode.writeScope] } : {}),
			...(defNode.readOnly !== undefined ? { readOnly: defNode.readOnly } : {}),
			...(defNode.isolate !== undefined ? { isolate: defNode.isolate } : {}),
			...(origNode?.contextMode !== undefined ? { contextMode: origNode.contextMode } : {}),
			...(defNode.independent !== undefined ? { independent: defNode.independent } : {}),
			// `pipe` is an agent-only field: run nodes carry `pipe: "none"` in the record, and re-injecting it here would make
			// untouched run nodes fail compileNode ("only accepts run and integration") on any graph edit or clone.
			...(defNode.run === undefined && origNode?.pipe && origNode.pipe !== "summary" ? { pipe: origNode.pipe } : {}),
			...(defNode.refs !== undefined ? { refs: [...defNode.refs] } : {}),
		};
	}
	const output = Array.isArray(definition.output)
		? definition.output
		: definition.output
			? [definition.output]
			: undefined;
	return {
		nodes,
		...(definition.edges?.length ? { edges: definition.edges } : {}),
		...(output?.length ? { output } : {}),
		...(definition.name ? { name: definition.name } : {}),
	};
}

/**
 * Field-level partial patch of named nodes over a cloned workflow topology:
 * unmentioned nodes keep their full definitions, and mentioned nodes inherit any omitted fields.
 */
function mergePartialWorkflowNodes(
	baseNodes: Record<string, GraphNodeInput>,
	patchNodes: Record<string, GraphNodeInput>,
): Record<string, GraphNodeInput> {
	const merged: Record<string, GraphNodeInput> = Object.create(null);
	for (const [nid, base] of Object.entries(baseNodes)) {
		merged[nid] = {
			...base,
			...(base.files ? { files: [...base.files] } : {}),
			...(base.writeScope ? { writeScope: [...base.writeScope] } : {}),
			...(Array.isArray(base.run) ? { run: [...base.run] } : {}),
		};
	}
	for (const [nid, patch] of Object.entries(patchNodes)) {
		const base = merged[nid];
		if (!base) {
			merged[nid] = { ...patch };
			continue;
		}
		if (patch.run !== undefined) {
			const nextIntegration = patch.integration ?? base.integration;
			merged[nid] = {
				run: Array.isArray(patch.run) ? [...patch.run] : patch.run,
				...(nextIntegration !== undefined ? { integration: nextIntegration } : {}),
			};
			continue;
		}
		if (base.run !== undefined && patch.target !== undefined) {
			merged[nid] = { ...patch };
			continue;
		}
		const next: GraphNodeInput = { ...base };
		if (patch.target !== undefined) next.target = patch.target;
		if (patch.goal !== undefined) next.goal = patch.goal;
		if (patch.title !== undefined) {
			if (patch.title.trim()) next.title = patch.title.trim();
			else delete next.title;
		}
		if (patch.context !== undefined) {
			if (patch.context.trim()) next.context = patch.context.trim();
			else delete next.context;
		}
		if (patch.files !== undefined) next.files = [...patch.files];
		if (patch.writeScope !== undefined) next.writeScope = [...patch.writeScope];
		if (patch.refs !== undefined) next.refs = [...patch.refs];
		if (patch.readOnly !== undefined) next.readOnly = patch.readOnly;
		if (patch.isolate !== undefined) next.isolate = patch.isolate;
		if (patch.contextMode !== undefined) next.contextMode = patch.contextMode;
		if (patch.independent !== undefined) next.independent = patch.independent;
		if (patch.pipe !== undefined) next.pipe = patch.pipe;
		if (patch.integration !== undefined) next.integration = patch.integration;
		merged[nid] = next;
	}
	return merged;
}

function cloneArchivedWorkflowDefinitionNodes(hist: GraphWorkflowHistoryRecord):
	| {
			ok: true;
			nodes: Record<string, GraphNodeInput>;
			edges?: string[];
			output?: string[];
			name?: string;
			entryNodes: string[];
	  }
	| { ok: false; message: string } {
	if (!hist.topology) {
		return {
			ok: false,
			message: `Archived workflow "${hist.id}" predates topology snapshots and cannot be cloned via fromWfId.`,
		};
	}
	const snap = serializeArchivedWorkflowDefinition(hist);
	const nodes: Record<string, GraphNodeInput> = Object.create(null);
	for (const [nid, defNode] of Object.entries(snap.definition.nodes)) {
		const origNode = Object.hasOwn(hist.topology.nodes, nid) ? hist.topology.nodes[nid] : undefined;
		nodes[nid] = {
			...(defNode.target !== undefined ? { target: defNode.target } : {}),
			...(defNode.goal !== undefined ? { goal: defNode.goal } : {}),
			...(defNode.run !== undefined ? { run: [...defNode.run] } : {}),
			...(origNode?.integration !== undefined ? { integration: origNode.integration } : {}),
			...(defNode.title !== undefined ? { title: defNode.title } : {}),
			...(defNode.files !== undefined ? { files: [...defNode.files] } : {}),
			...(defNode.writeScope !== undefined ? { writeScope: [...defNode.writeScope] } : {}),
			...(defNode.readOnly !== undefined ? { readOnly: defNode.readOnly } : {}),
			...(defNode.isolate !== undefined ? { isolate: defNode.isolate } : {}),
			...(origNode?.contextMode !== undefined ? { contextMode: origNode.contextMode } : {}),
			...(defNode.independent !== undefined ? { independent: defNode.independent } : {}),
			// `pipe` is an agent-only field: run nodes carry `pipe: "none"` in the record, and re-injecting it here would make
			// untouched run nodes fail compileNode ("only accepts run and integration") on any graph edit or clone.
			...(defNode.run === undefined && origNode?.pipe && origNode.pipe !== "summary" ? { pipe: origNode.pipe } : {}),
			...(defNode.refs !== undefined ? { refs: [...defNode.refs] } : {}),
		};
	}
	const output = Array.isArray(snap.definition.output)
		? snap.definition.output
		: snap.definition.output
			? [snap.definition.output]
			: undefined;
	return {
		ok: true,
		nodes,
		...(snap.definition.edges?.length ? { edges: snap.definition.edges } : {}),
		...(output?.length ? { output } : {}),
		...(snap.definition.name ? { name: snap.definition.name } : {}),
		entryNodes: [...hist.topology.entryNodes],
	};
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
			...(typeof n.risksCount === "number" && n.risksCount > 0 ? { risksCount: n.risksCount } : {}),
			...(n.deliverableBrief ? { deliverableBrief: n.deliverableBrief } : {}),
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

function buildWfHistoryMap(host: RuntimeHost): ReadonlyMap<string, GraphWorkflowHistoryRecord> {
	return readWorkflowHistoryMap(host.paths);
}

function buildTaskHistoryMap(host: RuntimeHost): ReadonlyMap<string, TaskHistoryRecord> {
	try {
		// Full history: external upstream edges, refs and late step-settlement lookups must resolve task ids older than the
		// bounded display window (`readTaskHistory` keeps only the newest 200 rows).
		return readTaskHistoryMap(host.paths, true);
	} catch {
		// Unreadable history degrades like before instead of aborting workflow creation/wake-up; a genuinely missing
		// source stays unresolved rather than being resolved from a truncated window.
		return readTaskHistoryMap(host.paths, false);
	}
}

function lookupExternalSource(
	host: RuntimeHost,
	sourceId: string,
	wfHistoryMap: ReadonlyMap<string, GraphWorkflowHistoryRecord>,
	taskHistoryMap: ReadonlyMap<string, TaskHistoryRecord>,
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

function evaluateExternalRefNode(
	e: GraphEdge,
	refNode: { state?: string; verdict?: string } | undefined,
): GraphEdgeToken {
	if (!refNode) return "skipped";
	if (
		refNode.state === "waiting" ||
		refNode.state === "running" ||
		refNode.state === "skipped" ||
		refNode.state === "cancelled"
	) {
		return "skipped";
	}
	const verdict =
		refNode.state === "blocked" || refNode.state === "failed" || refNode.verdict === "fail" ? "fail" : "pass";
	return verdictMatches(e.when, verdict) ? "fired" : "skipped";
}

function evaluateExternalEdge(ctx: EngineCtx, e: GraphEdge): GraphEdgeToken {
	const ext = lookupExternalSource(ctx.host, e.from, ctx.wfHistoryMap, ctx.taskHistoryMap);
	if (ext.liveWf) {
		if (ext.liveWf.status === "running") return "none";
		if (ext.liveWf.status === "cancelled") return "skipped";
		if (e.ref) return evaluateExternalRefNode(e, ownNode(ext.liveWf, e.ref));
		const singleNode =
			ext.liveWf.nodeOrder.length === 1 ? ownNode(ext.liveWf, ext.liveWf.nodeOrder[0]!) : undefined;
		const verdict = ext.liveWf.status === "blocked" || singleNode?.verdict === "fail" ? "fail" : "pass";
		return verdictMatches(e.when, verdict) ? "fired" : "skipped";
	}
	if (ext.histWf) {
		if (ext.histWf.status !== "completed") return "skipped";
		if (e.ref) return evaluateExternalRefNode(e, ext.histWf.nodeSummary.find((n) => n.id === e.ref));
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

function hasPendingExternal(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
	snapshots?: {
		liveLedger?: GraphWorkflowLedger;
		wfHist?: ReadonlyMap<string, GraphWorkflowHistoryRecord>;
		taskHist?: ReadonlyMap<string, TaskHistoryRecord>;
	},
): boolean {
	let liveLedger = snapshots?.liveLedger;
	let wfHist = snapshots?.wfHist;
	let taskHist = snapshots?.taskHist;
	return wf.edges.some((e) => {
		if (ownNode(wf, e.from)) return false;
		if ((ownEdgeStateOf(wf, e.id)?.token ?? "none") !== "none") return false;
		liveLedger ??= readWorkflowLedger(host.paths);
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
	delete node.blockedLoopEdges;
	delete node.selfVerifySummary;
	delete node.risksCount;
	delete node.artifactDigest;
	delete node.artifactRev;
	delete node.startArtifactDigest;
	delete node.artifactStaleOnComplete;
}

export function sampleWorkflowLiveDigest(host: RuntimeHost, wf: GraphWorkflowRecord): string | undefined {
	if (wf.worktreeId) {
		const wt = host.worktreeOf(wf.worktreeId);
		if (!wt || isDepartmentWorktree(wt) || !existsSync(wt.path)) return undefined;
		return computeWorkflowContentDigest(wf, { worktreePath: wt.path });
	}
	if (!workflowHasMutableContent(wf)) return undefined;
	return computeWorkflowContentDigest(wf, {
		projectRoot: host.paths.projectRoot,
		membersRoot: host.paths.members,
	});
}

function buildStaleSettlementAuditNote(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
): string | undefined {
	if (!workflowHasMutableContent(wf)) return undefined;
	const liveDigest = sampleWorkflowLiveDigest(host, wf);
	const currentRev =
		lookupWorkflowContentRev(wf, liveDigest) ??
		wf.contentRevisions?.[wf.contentRevisions.length - 1]?.rev;
	const currentLabel = formatContentRev(currentRev);
	const staleChecks: string[] = [];
	const staleEvals: string[] = [];
	for (const id of wf.nodeOrder) {
		const n = ownNode(wf, id);
		if (!n || n.state === "skipped" || n.state === "waiting" || n.state === "cancelled") continue;
		if (n.kind === "run" && n.gateResults?.length) {
			const freshness = evaluateNodeContentFreshness(wf, n, liveDigest);
			if (freshness === "stale") {
				const revLabel = formatContentRev(n.artifactRev);
				staleChecks.push(revLabel ? `${n.id} @${revLabel}` : n.id);
			}
			continue;
		}
		if (n.kind === "agent" && n.readOnly && (n.verdict !== undefined || nodeRequiresExplicitVerdict(wf, n))) {
			const freshness = evaluateNodeContentFreshness(wf, n, liveDigest);
			if (freshness === "stale") {
				const revLabel = formatContentRev(n.artifactRev);
				staleEvals.push(revLabel ? `${n.id} @${revLabel}` : n.id);
			}
		}
	}
	if (staleChecks.length === 0 && staleEvals.length === 0) return undefined;
	const parts: string[] = [];
	if (staleChecks.length > 0) parts.push(`stale check (${staleChecks.join(", ")})`);
	if (staleEvals.length > 0) parts.push(`stale evaluation (${staleEvals.join(", ")})`);
	const atPart = currentLabel ? ` at ${currentLabel}` : "";
	return `Note: landed${atPart} with ${parts.join(" and ")}`;
}

function activateNode(
	ctx: EngineCtx,
	wf: GraphWorkflowRecord,
	node: GraphNodeRecord,
	fx: Effects,
	feedback?: string,
	triggerSender?: string,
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
		fx.runs.push({ nodeId: node.id, ...(triggerSender ? { triggerSender } : {}) });
		return true;
	}
	node.state = "running";
	fx.dispatch.push({ nodeId: node.id, ...(feedback ? { feedback } : {}) });
	return true;
}

function buildForwardAdjacency(wf: GraphWorkflowRecord): {
	fwd: Map<string, string[]>;
	rev: Map<string, string[]>;
} {
	const fwd = new Map<string, string[]>();
	const rev = new Map<string, string[]>();
	for (const e of wf.edges) {
		if (e.back) continue;
		const fList = fwd.get(e.from);
		if (fList) fList.push(e.to);
		else fwd.set(e.from, [e.to]);
		const rList = rev.get(e.to);
		if (rList) rList.push(e.from);
		else rev.set(e.to, [e.from]);
	}
	return { fwd, rev };
}

function reachableFrom(adj: ReadonlyMap<string, readonly string[]>, seeds: Iterable<string>): Set<string> {
	const set = new Set(seeds);
	const queue = [...set];
	while (queue.length > 0) {
		const cur = queue.shift()!;
		for (const next of adj.get(cur) ?? []) {
			if (set.has(next)) continue;
			set.add(next);
			queue.push(next);
		}
	}
	return set;
}

/**
 * Compute the loop body, strictly enclosing outer-loop exclusions, and reset scope for re-entering
 * `targetNodeId` via one or more triggering back-edges `backs` (all having `b.to === targetNodeId`).
 *
 * Only strictly enclosing outer loops (`e.to !== targetNodeId`) are added to `outerOwned`: sibling
 * back-edges sharing the same header (`e.to === targetNodeId`) belong to the SAME header cycle and
 * must never be treated as enclosing outer loops.
 */
function computeLoopResetScope(
	wf: GraphWorkflowRecord,
	targetNodeId: string,
	backs: readonly GraphEdge[],
	fwd: ReadonlyMap<string, readonly string[]>,
): {
	body: Set<string>;
	currentClosure: Set<string>;
	outerOwned: Set<string>;
	resetSet: Set<string>;
} {
	const body = new Set<string>([targetNodeId]);
	for (const b of backs) {
		for (const id of loopBody(wf, targetNodeId, b.from)) body.add(id);
	}
	const currentClosure = reachableFrom(fwd, body);
	const backIdSet = new Set(backs.map((b) => b.id));
	// Nodes owned by a strictly enclosing (outer) loop: re-entering a nested inner loop must not reset
	// outer-loop progress that is still in flight or already finished for this outer iteration.
	const outerOwned = new Set<string>();
	for (const e of wf.edges) {
		if (
			!e.back ||
			backIdSet.has(e.id) ||
			e.to === targetNodeId ||
			!ownNode(wf, e.from) ||
			!ownNode(wf, e.to)
		) {
			continue;
		}
		const outerClosure = reachableFrom(fwd, loopBody(wf, e.to, e.from));
		if (!outerClosure.has(targetNodeId) || !currentClosure.has(e.from)) continue;
		for (const id of outerClosure) {
			if (!body.has(id)) outerOwned.add(id);
		}
	}
	// Nodes the new round can reach again: the forward path body plus any parallel side branches or
	// downstream chains reachable from it (excluding strictly enclosing-loop nodes).
	const resetSet = new Set(body);
	for (const id of currentClosure) {
		if (resetSet.has(id) || outerOwned.has(id)) continue;
		resetSet.add(id);
	}
	return { body, currentClosure, outerOwned, resetSet };
}

/**
 * Find parallel sibling nodes inside `resetSet` relative to the triggering source node(s) `fromNodeIds`:
 * nodes that are strictly incomparable in the forward DAG (neither ancestor nor descendant of any trigger).
 * Upstream inner-loop nodes (e.g. `x` when outer `v -> a` rejects) remain ancestors of `v` and are excluded
 * so outer rejection still cancels them immediately.
 */
function findParallelSiblingsInResetSet(
	wf: GraphWorkflowRecord,
	targetNodeId: string,
	fromNodeIds: readonly string[],
	resetSet: ReadonlySet<string>,
	fwd: ReadonlyMap<string, readonly string[]>,
	rev: ReadonlyMap<string, readonly string[]>,
): { running: GraphNodeRecord[]; halted: GraphNodeRecord[] } {
	const related = new Set<string>([targetNodeId]);
	for (const srcId of fromNodeIds) {
		for (const id of reachableFrom(fwd, [srcId])) related.add(id);
		for (const id of reachableFrom(rev, [srcId])) related.add(id);
	}
	// Only parallel siblings that can themselves trigger a back-edge into `targetNodeId` (directly or via
	// their forward chain) are drained for merged feedback; plain side-branches without any back-edge to
	// `targetNodeId` (e.g. `x -> z` beside `x -> y -> x`) are cancelled immediately on loop re-entry.
	const peerBackSources = wf.edges
		.filter((e) => e.back && e.to === targetNodeId && ownNode(wf, e.from))
		.map((e) => e.from);
	const feedsTargetLoop = reachableFrom(rev, peerBackSources);
	const running: GraphNodeRecord[] = [];
	const halted: GraphNodeRecord[] = [];
	for (const id of wf.nodeOrder) {
		if (!resetSet.has(id) || related.has(id) || !feedsTargetLoop.has(id)) continue;
		const n = ownNode(wf, id);
		if (!n) continue;
		if (n.state === "running") running.push(n);
		else if (n.state === "blocked" || n.state === "cancelled") halted.push(n);
	}
	return { running, halted };
}

/**
 * Nodes whose forward activation is frozen while a deferred loop re-entry waits for parallel siblings
 * to finish (prevents launching brand-new downstream stages on stale code that is already queued for rework).
 */
function computePendingReentryFrozenNodes(
	wf: GraphWorkflowRecord,
	fwd: ReadonlyMap<string, readonly string[]>,
): Set<string> {
	const frozen = new Set<string>();
	if (!wf.pendingLoopReentries) return frozen;
	const edgeById = new Map(wf.edges.map((e) => [e.id, e]));
	for (const [targetId, pending] of Object.entries(wf.pendingLoopReentries)) {
		if (!Object.hasOwn(wf.pendingLoopReentries, targetId) || !pending) continue;
		const backs = pending.entries
			.map((entry) => edgeById.get(entry.edgeId))
			.filter((e): e is GraphEdge => Boolean(e && e.back && e.to === targetId));
		if (backs.length === 0) continue;
		const { resetSet } = computeLoopResetScope(wf, targetId, backs, fwd);
		for (const id of resetSet) {
			if (id !== targetId) frozen.add(id);
		}
	}
	return frozen;
}

function formatLoopFeedbackBlock(wfId: string, back: GraphEdge, st: GraphEdgeState, detail: string): string {
	const effMax = effectiveEdgeMax(back, st);
	const bound = effMax !== undefined ? `${st.runs}/${effMax}` : `#${st.runs}`;
	const header = `[workflow ${wfId} · loop ${back.from} → ${back.to} ${bound}]`;
	const clean = redactCommandSecrets(detail).trim();
	return clean ? `${header}\n${clean}` : header;
}

function formatSiblingFailureNotice(wfId: string, item: SiblingFailureNotice): string {
	const budgetNote = item.exhausted ? " (loop budget reached)" : "";
	const summary = clipText(redactCommandSecrets(item.summary || "failed"), 400, "…");
	return [
		`[PARALLEL SIBLING FAILED · ${wfId}/${item.fromNodeId}]`,
		`Parallel branch "${item.fromNodeId}" (${item.fromLabel}) already reported fail on this round${budgetNote}; re-entry to "${item.targetNodeId}" is waiting for in-flight parallel branches to finish so findings are merged cleanly.`,
		`Already reported: ${summary}`,
		`Do not duplicate the findings above; finish checking your remaining scope and call deliver() when done.`,
	].join("\n");
}

function nodeDisplayLabel(host: RuntimeHost, node: GraphNodeRecord): string {
	if (node.kind === "run") return "run gate";
	const who = node.assignedMember ?? node.target;
	return who ? host.codenameOf(who) : node.id;
}

/**
 * Re-enter the cycle closed by one or more triggering back-edges `backs` (all targeting `targetNodeId`).
 *
 * Preserves `runs` counters on `backs` and on any edge incident to `targetNodeId` (such as an outer loop bound
 * like `audit -> fix (fail, max=2)`), while resetting strictly nested inner-loop counters so inner loops
 * start fresh on each outer iteration, and clearing stale `fired` tokens on all non-triggering edges leaving
 * `resetSet` so prior-round back-edges never linger as `✓ fired`.
 */
function reenterLoop(
	ctx: EngineCtx,
	wf: GraphWorkflowRecord,
	targetNodeId: string,
	backs: readonly GraphEdge[],
	fx: Effects,
	feedback: string,
	triggerSender?: string,
): void {
	if (backs.length === 0) return;
	const { fwd } = buildForwardAdjacency(wf);
	const { body, resetSet } = computeLoopResetScope(wf, targetNodeId, backs, fwd);
	const backIdSet = new Set(backs.map((b) => b.id));
	// Adjacency restricted to the loop body and excluding the header `targetNodeId`: an edge whose return path stays
	// inside this region belongs to a cycle strictly inside the current loop.
	const innerAdj = new Map<string, string[]>();
	// Full internal adjacency, used to detect edges that also lie on a cycle closed through the header.
	const graphAdj = new Map<string, string[]>();
	for (const e of wf.edges) {
		const all = graphAdj.get(e.from) ?? [];
		all.push(e.to);
		graphAdj.set(e.from, all);
		if (e.from === targetNodeId || e.to === targetNodeId) continue;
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
	// True when `e` also lies on a cycle closed through the header `targetNodeId`: an overlapping loop that shares
	// this edge with the re-entered outer cycle (e.g. `y -> z` on both `h -> x -> y -> z -> h` and
	// `y -> z -> w -> y`). Such a shared edge must keep its `runs` counter because its bound spans the outer
	// loop too; resetting it on outer re-entry would let the outer cycle run without bound. Conservative: it
	// requires both a path from `e.to` back to the header avoiding `e.from` and a path from the header to
	// `e.from` avoiding `e.to` (a cycle through the header needs internally vertex-disjoint such paths).
	const liesOnHeaderCycle = (e: GraphEdge): boolean => {
		if (!reachable(graphAdj, e.to, targetNodeId, new Set([e.from]))) return false;
		return reachable(graphAdj, targetNodeId, e.from, new Set([e.to]));
	};
	for (const id of resetSet) {
		const n = ownNode(wf, id);
		if (!n || id === targetNodeId) continue;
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
		delete n.enteredVia;
		delete n.enteredViaEdges;
		n.updatedAt = ctx.now;
	}
	if (wf.pendingLoopReentries) {
		for (const pendingTarget of Object.keys(wf.pendingLoopReentries)) {
			if (pendingTarget !== targetNodeId && resetSet.has(pendingTarget)) {
				delete wf.pendingLoopReentries[pendingTarget];
			}
		}
		if (Object.keys(wf.pendingLoopReentries).length === 0) delete wf.pendingLoopReentries;
	}
	for (const e of wf.edges) {
		if (backIdSet.has(e.id)) continue;
		const st = edgeState(wf, e);
		// Reset tokens on ALL non-triggering edges (forward AND prior-round back-edges) leaving `resetSet`
		// so stale `✓ fired` indicators never linger into later rounds (outer/shared-header `runs` stay intact).
		if (resetSet.has(e.from)) {
			st.token = "none";
		}
		// Reset run counters ONLY on strictly inner cycles: the edge must remain on a cycle inside the body
		// with `targetNodeId` removed (so outer-loop bound edges, even when not adjacent to `targetNodeId`, keep their
		// count), and must not also lie on a cycle through the header (overlapping loops sharing the edge).
		if (
			body.has(e.from) &&
			body.has(e.to) &&
			e.from !== targetNodeId &&
			e.to !== targetNodeId &&
			reachable(innerAdj, e.to, e.from) &&
			!liesOnHeaderCycle(e)
		) {
			st.runs = 0;
			delete st.extraMax;
		}
	}
	const target = ownNode(wf, targetNodeId);
	if (!target) return;
	if (target.state === "running" && target.kind === "run") {
		fx.abortRuns.push(target.id);
	}
	if (target.state === "running" && target.kind === "agent" && target.taskId) {
		fx.cancelTasks.push({ nodeId: target.id, taskId: target.taskId });
	}
	target.state = "waiting";
	target.enteredVia = backs[backs.length - 1]!.id;
	if (backs.length > 1) target.enteredViaEdges = backs.map((b) => b.id);
	else delete target.enteredViaEdges;
	activateNode(ctx, wf, target, fx, feedback, triggerSender);
}

/**
 * Flush any deferred loop re-entry whose parallel siblings have finished cleanly:
 * - If all queued entries remain within budget, increments `runs` and fires `reenterLoop` ONCE with merged
 *   feedback (and `enteredViaEdges` piping every failed sibling's deliverable).
 * - If any queued entry exhausted its `max` budget, blocks the exhausted node(s) cleanly with a combined
 *   reason summarizing all sibling failures (without charging phantom runs to non-exhausted siblings).
 */
function flushPendingLoopReentries(ctx: EngineCtx, wf: GraphWorkflowRecord, fx: Effects): boolean {
	if (!wf.pendingLoopReentries) return false;
	const { fwd, rev } = buildForwardAdjacency(wf);
	const edgeById = new Map(wf.edges.map((e) => [e.id, e]));
	let dirty = false;

	for (const targetId of Object.keys(wf.pendingLoopReentries)) {
		const pendingMap = wf.pendingLoopReentries;
		const pending = pendingMap ? ownRecordValue(pendingMap, targetId) : undefined;
		if (!pendingMap || !pending) continue;
		const validEntries: Array<{ entry: GraphPendingLoopEntry; edge: GraphEdge }> = [];
		for (const entry of pending.entries) {
			const edge = edgeById.get(entry.edgeId);
			if (edge && edge.back && edge.to === targetId && ownNode(wf, entry.fromNodeId)) {
				validEntries.push({ entry, edge });
			}
		}
		if (validEntries.length === 0) {
			delete pendingMap[targetId];
			if (Object.keys(pendingMap).length === 0) delete wf.pendingLoopReentries;
			dirty = true;
			continue;
		}
		const backs = validEntries.map((v) => v.edge);
		const { resetSet } = computeLoopResetScope(wf, targetId, backs, fwd);
		const siblings = findParallelSiblingsInResetSet(
			wf,
			targetId,
			validEntries.map((v) => v.entry.fromNodeId),
			resetSet,
			fwd,
			rev,
		);
		if (siblings.running.length > 0) continue;
		// If an unrelated parallel sibling crashed or was explicitly cancelled, preserve its halted state so
		// `settleQuiescence` surfaces the failure/cancellation instead of wiping it via a loop reset.
		if (siblings.halted.length > 0) continue;

		delete pendingMap[targetId];
		if (Object.keys(pendingMap).length === 0) delete wf.pendingLoopReentries;

		const exhaustedItems: Array<{ entry: GraphPendingLoopEntry; edge: GraphEdge; runs: number; effMax: number }> = [];
		for (const item of validEntries) {
			const st = edgeState(wf, item.edge);
			const effMax = effectiveEdgeMax(item.edge, st);
			if (item.entry.exhausted === true || (effMax !== undefined && st.runs >= effMax)) {
				exhaustedItems.push({
					...item,
					runs: st.runs,
					effMax: effMax ?? st.runs,
				});
			}
		}

		if (exhaustedItems.length > 0) {
			const first = exhaustedItems[0]!;
			const extraExhausted =
				exhaustedItems.length > 1
					? ` (+ ${exhaustedItems
							.slice(1)
							.map((x) => `${x.edge.from} -> ${x.edge.to} (${x.runs}/${x.effMax})`)
							.join(", ")})`
					: "";
			const detailParts = validEntries
				.map((v) => {
					const text = redactCommandSecrets(v.entry.feedback).trim();
					return text ? `[${v.entry.fromNodeId}] ${text}` : undefined;
				})
				.filter((s): s is string => Boolean(s));
			const combinedReason =
				detailParts.length > 0
					? `loop limit reached on ${first.edge.from} -> ${first.edge.to} (${first.runs}/${first.effMax})${extraExhausted}: ${detailParts.join(" | ")}`
					: first.entry.exhaustedReason ??
						`loop limit reached on ${first.edge.from} -> ${first.edge.to} (${first.runs}/${first.effMax})${extraExhausted}`;
			for (const ex of exhaustedItems) {
				const src = ownNode(wf, ex.entry.fromNodeId);
				if (!src) continue;
				src.state = "blocked";
				src.blockReason = combinedReason;
				src.blockedLoopEdges = [ex.edge.id];
				src.updatedAt = ctx.now;
			}
			fx.blocked.push({ nodeId: first.entry.fromNodeId, reason: combinedReason });
			dirty = true;
			continue;
		}

		const blocks: string[] = [];
		let triggerSender: string | undefined;
		for (const item of validEntries) {
			const st = edgeState(wf, item.edge);
			st.runs += 1;
			st.token = "fired";
			blocks.push(formatLoopFeedbackBlock(wf.id, item.edge, st, item.entry.feedback));
			if (item.entry.triggerSender) triggerSender = item.entry.triggerSender;
		}
		reenterLoop(ctx, wf, targetId, backs, fx, blocks.join("\n\n"), triggerSender);
		dirty = true;
	}
	return dirty;
}

/**
 * Route a completed node's outgoing edges based on its recorded outcome (`verdict`).
 *
 * Checks `max=N` budget on ANY matched edge (whether forward or back-edge!), so `audit -> fix (fail, max=2)`
 * stops cleanly after 2 failed fix rounds without launching a wasted 3rd fix.
 * When a back-edge fires while parallel sibling nodes in the loop reset scope are still running, defers
 * re-entry until those siblings finish, sends them a live non-disruptive notice of what already failed,
 * and merges all collected sibling failure reports into a single re-entry of `back.to`.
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

	const back = matched.find((e) => e.back);
	if (back) {
		const st = edgeState(wf, back);
		const effMax = effectiveEdgeMax(back, st);
		const isExhausted = effMax !== undefined && st.runs >= effMax;
		const detail = redactCommandSecrets(failReason ?? node.outputSummary ?? "").trim();
		const exhaustedReason = isExhausted
			? `loop limit reached on ${back.from} -> ${back.to} (${st.runs}/${effMax})${detail ? `: ${detail}` : ""}`
			: undefined;

		const { fwd, rev } = buildForwardAdjacency(wf);
		const existingPending = wf.pendingLoopReentries ? ownRecordValue(wf.pendingLoopReentries, back.to) : undefined;
		const edgeById = new Map(wf.edges.map((e) => [e.id, e]));
		const combinedBacks: GraphEdge[] = [];
		const combinedFromIds: string[] = [];
		if (existingPending) {
			for (const pe of existingPending.entries) {
				const prevEdge = edgeById.get(pe.edgeId);
				if (prevEdge && prevEdge.back && prevEdge.to === back.to && !combinedBacks.some((b) => b.id === prevEdge.id)) {
					combinedBacks.push(prevEdge);
					combinedFromIds.push(pe.fromNodeId);
				}
			}
		}
		if (!combinedBacks.some((b) => b.id === back.id)) {
			combinedBacks.push(back);
			combinedFromIds.push(node.id);
		}
		const { resetSet } = computeLoopResetScope(wf, back.to, combinedBacks, fwd);
		const siblings = findParallelSiblingsInResetSet(wf, back.to, combinedFromIds, resetSet, fwd, rev);

		const triggerSender = node.kind === "agent" ? node.assignedMember : undefined;
		if (siblings.running.length > 0 || existingPending) {
			const entry: GraphPendingLoopEntry = {
				edgeId: back.id,
				fromNodeId: node.id,
				feedback: detail,
				...(triggerSender ? { triggerSender } : {}),
				...(isExhausted ? { exhausted: true, exhaustedReason } : {}),
				at: ctx.now,
			};
			if (!wf.pendingLoopReentries) {
				wf.pendingLoopReentries = Object.create(null) as Record<string, GraphPendingLoopReentry>;
			}
			const bucket = ownRecordValue(wf.pendingLoopReentries, back.to);
			if (bucket) {
				const idx = bucket.entries.findIndex((e) => e.edgeId === back.id);
				if (idx >= 0) bucket.entries[idx] = entry;
				else bucket.entries.push(entry);
			} else {
				wf.pendingLoopReentries[back.to] = {
					targetNodeId: back.to,
					entries: [entry],
					sinceAt: ctx.now,
				};
			}
			if (siblings.running.length > 0) {
				const fromLabel = nodeDisplayLabel(ctx.host, node);
				for (const sib of siblings.running) {
					if (sib.kind !== "agent" || !sib.assignedMember) continue;
					fx.siblingNotices.push({
						nodeId: sib.id,
						member: sib.assignedMember,
						...(sib.taskId ? { taskId: sib.taskId } : {}),
						fromNodeId: node.id,
						fromLabel,
						targetNodeId: back.to,
						summary: detail || `${node.id} returned fail`,
						...(isExhausted ? { exhausted: true } : {}),
					});
				}
			}
			return;
		}

		if (isExhausted) {
			const reason = exhaustedReason!;
			node.state = "blocked";
			node.blockReason = reason;
			node.blockedLoopEdges = [back.id];
			fx.blocked.push({ nodeId: node.id, reason });
			return;
		}

		st.runs += 1;
		st.token = "fired";
		const feedback = formatLoopFeedbackBlock(wf.id, back, st, detail);
		reenterLoop(ctx, wf, back.to, [back], fx, feedback, triggerSender);
		return;
	}

	// Check cycle budget on EVERY matched forward edge that carries `max=N` (e.g. `audit -> fix (fail, max=2)`).
	const exhausted: Array<{ edge: GraphEdge; runs: number; effMax: number }> = [];
	for (const e of matched) {
		const st = edgeState(wf, e);
		const effMax = effectiveEdgeMax(e, st);
		if (effMax === undefined) continue;
		if (st.runs >= effMax) {
			exhausted.push({ edge: e, runs: st.runs, effMax });
		}
	}
	if (exhausted.length > 0) {
		const first = exhausted[0]!;
		const extraEdges =
			exhausted.length > 1
				? ` (+ ${exhausted.slice(1).map((x) => `${x.edge.from} -> ${x.edge.to} (${x.runs}/${x.effMax})`).join(", ")})`
				: "";
		const reason = `loop limit reached on ${first.edge.from} -> ${first.edge.to} (${first.runs}/${first.effMax})${extraEdges}${failReason ? `: ${failReason}` : ""}`;
		node.state = "blocked";
		node.blockReason = reason;
		node.blockedLoopEdges = exhausted.map((x) => x.edge.id);
		fx.blocked.push({ nodeId: node.id, reason });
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
		const st = edgeState(wf, e);
		if (e.back) {
			// Node completed without taking this back-edge (e.g. passed on a later round): clear any stale
			// `fired` token from an earlier round while preserving its historical `runs` counter.
			st.token = "none";
			continue;
		}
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
		if (flushPendingLoopReentries(ctx, wf, fx)) {
			changed = true;
			dirty = true;
		}
		const { fwd } = buildForwardAdjacency(wf);
		const frozenByPending = computePendingReentryFrozenNodes(wf, fwd);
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
			if (frozenByPending.has(id)) continue;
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
			delete node.enteredViaEdges;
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
	wfHistoryMap: ReadonlyMap<string, GraphWorkflowHistoryRecord>,
	taskHistoryMap: ReadonlyMap<string, TaskHistoryRecord>,
): string | undefined {
	const incoming = wf.edges.filter(
		(e) =>
			e.to === node.id &&
			ownEdgeStateOf(wf, e.id)?.token === "fired" &&
			(!e.back || e.id === node.enteredVia || Boolean(node.enteredViaEdges?.includes(e.id))),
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
				const refNode = edge.ref ? ownNode(ext.liveWf, edge.ref) : undefined;
				if (refNode) {
					const who = refNode.assignedMember ? host.codenameOf(refNode.assignedMember) : refNode.target;
					label = `${ext.liveWf.id}/${refNode.id}${who ? ` (${who})` : ""}`;
					if (refNode.verdict) verdictText = ` · verdict=${refNode.verdict}`;
					summaryText = refNode.deliverableBrief?.summary ?? refNode.outputSummary ?? "";
					absPath = resolveAbsPath(host, refNode.outputPath);
				} else {
					label = `${ext.liveWf.id}${ext.liveWf.name ? ` (${ext.liveWf.name})` : ""}`;
					const lastOut = ext.liveWf.outputNodes
						.map((nid) => ownNode(ext.liveWf!, nid))
						.find((n) => n?.outputSummary || n?.outputPath);
					summaryText = lastOut?.outputSummary ?? "";
					absPath = resolveAbsPath(host, lastOut?.outputPath);
				}
			} else if (ext.histWf) {
				const refNode = edge.ref ? ext.histWf.nodeSummary.find((n) => n.id === edge.ref) : undefined;
				if (refNode) {
					const who = refNode.assignedMember ? host.codenameOf(refNode.assignedMember) : undefined;
					label = `${ext.histWf.id}/${refNode.id}${who ? ` (${who})` : ""}`;
					if (refNode.verdict) verdictText = ` · verdict=${refNode.verdict}`;
					summaryText = refNode.deliverableBrief?.summary ?? refNode.outputSummary ?? "";
					absPath = resolveAbsPath(host, refNode.outputPath);
				} else {
					label = `${ext.histWf.id}${ext.histWf.name ? ` (${ext.histWf.name})` : ""}`;
					const lastOut = ext.histWf.nodeSummary.slice().reverse().find((n) => n.outputSummary || n.outputPath);
					summaryText = lastOut?.outputSummary ?? "";
					absPath = resolveAbsPath(host, lastOut?.outputPath);
				}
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
		workflowRunGate: true,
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

function nodeIsNonReadOnlyManager(host: RuntimeHost, node: GraphNodeRecord | undefined): boolean {
	if (!node || node.kind !== "agent" || node.readOnly) return false;
	const targetMember = findMember(host.team, node.assignedMember ?? node.target ?? "");
	return targetMember?.role === "manager";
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

export function resolveWorkflowRunTarget(host: RuntimeHost, wf: GraphWorkflowRecord): {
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

export function renderGraph(host: RuntimeHost, wf: GraphWorkflowRecord, compactSingle = false): string {
	let liveDigest: string | null | undefined;
	if (wf.worktreeId || wf.contentRevisions?.length) {
		const sampled = sampleWorkflowLiveDigest(host, wf);
		liveDigest = sampled ?? (wf.worktreeId ? null : undefined);
	}
	return renderWorkflowGraph(wf, {
		describe: describeForRender(host),
		compactSingle,
		...(liveDigest !== undefined ? { liveDigest } : {}),
	});
}

function formatGateSummary(results: readonly AcceptanceCheckResult[]): string {
	return results
		.map((r) => `${r.ok ? "✓" : "✗"} ${clipText(redactCommandSecrets(r.command), 56, "…")} (${(r.durationMs / 1000).toFixed(1)}s)`)
		.join(" · ");
}

export function formatWorktreeSummaryLine(host: RuntimeHost, wf: GraphWorkflowRecord): string | undefined {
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
		const settleCall = wf.worktreeId
			? `finish_wf({ wfId: "${wf.id}", merge: true })`
			: `finish_wf({ wfId: "${wf.id}" })`;
		lines.push(
			`[next] ${settleCall} | create_wf({ wfId: "${wf.id}", ... }) | finish_wf({ wfId: "${wf.id}", outcome: "cancelled" })`,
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
	const isLoopBlocked = Boolean(node.blockedLoopEdges?.length) || /^loop limit reached on\b/i.test(reason);
	lines.push(
		isLoopBlocked
			? `[next] update_wf({ wfId: "${wf.id}", extendCycles: 2 }) | create_wf({ wfId: "${wf.id}", ... }) | finish_wf({ wfId: "${wf.id}", outcome: "cancelled" })`
			: `[next] create_wf({ wfId: "${wf.id}", ... }) | finish_wf({ wfId: "${wf.id}", outcome: "cancelled" })`,
	);
	return lines.join("\n");
}

/**
 * Resolve the effective ledger actor for workflow dispatch/cancel operations when no explicit caller
 * is provided (async step advancement, stranded dispatch cleanup, notification routing).
 *
 * Preserves `wf.owner` when valid; falls back to the department's sitting manager, then its Option A
 * acting superior, then `"boss"` so a fired or demoted former owner never crashes `create-task` or
 * fails `authorize()`.
 */
function resolveWorkflowEffectiveActor(team: Team, wf: Pick<GraphWorkflowRecord, "owner" | "ownerDepartment">): string {
	if (wf.owner === "boss") return "boss";
	const ownerDept = (wf.ownerDepartment ?? "").trim();
	if (ownerDept) {
		const sitting = activeManagerOfDepartment(team, ownerDept);
		if (sitting) return sitting;
		const acting = actingSuperiorOfDepartment(team, ownerDept);
		if (acting) return acting;
	}
	return team.members[wf.owner] ? wf.owner : "boss";
}

function resolveWorkflowNotificationRecipient(
	host: RuntimeHost,
	wf: Pick<GraphWorkflowRecord, "owner" | "ownerDepartment">,
): string {
	const route = resolveWorkflowEffectiveActor(host.team, wf);
	if (route === "boss" || !host.team.members[route]) return "boss";
	if (!host.stoppingMembers.has(route)) return route;
	// The effective owner is in the middle of a stop/fire: hand the notice to the nearest on-duty
	// ancestor manager (Option A acting superior) instead of routing into the stopping member's inbox.
	const member = host.team.members[route];
	if (member) {
		for (const ancestor of ancestorManagersOf(host.team, member)) {
			const candidate = ancestor.manager;
			if (candidate && candidate.name !== route && !host.stoppingMembers.has(candidate.name)) {
				return candidate.name;
			}
		}
	}
	return "boss";
}

function workflowNotificationGuard(wf: GraphWorkflowRecord): NotificationGuard {
	const category =
		wf.status === "awaiting_settlement"
			? "workflow_ready"
			: wf.status === "blocked"
				? "workflow_blocked"
				: "workflow_terminal";
	return {
		category,
		taskId: wf.id,
		workflowId: wf.id,
		workflowRound: wf.round,
		workflowActivitySeq: wf.activitySeq,
		emittedAt: Date.now(),
	};
}

function notifyWorkflowOwner(
	host: RuntimeHost,
	hooks: Pick<WorkflowEngineHooks, "announceToBoss" | "deliverReceipt">,
	wf: GraphWorkflowRecord,
	text: string,
	options: { urgent: boolean; eventType: "delivery" | "blocker" },
): void {
	const guard = workflowNotificationGuard(wf);
	if (wf.owner === "boss") {
		hooks.announceToBoss(text, options.urgent, {
			taskId: wf.id,
			settlesTask: true,
			deferrable: !options.urgent,
			eventType: options.eventType,
			guard,
		});
		return;
	}
	const route = resolveWorkflowNotificationRecipient(host, wf);
	if (route === "boss") {
		hooks.announceToBoss(text, options.urgent, {
			taskId: wf.id,
			settlesTask: true,
			deferrable: !options.urgent,
			eventType: options.eventType,
			guard,
		});
		return;
	}
	hooks.deliverReceipt(route, text, {
		taskId: wf.id,
		department: wf.ownerDepartment || undefined,
		urgent: options.urgent,
		settlesTask: true,
		deferrable: !options.urgent,
		eventType: options.eventType,
		guard,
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
		...(wf.topologyVersion && wf.topologyVersion > 1 ? { topologyVersion: wf.topologyVersion } : {}),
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
		const actor = resolveWorkflowEffectiveActor(host.reload(), wf);
		const res = await hooks.finishTask(actor, taskId, "cancelled", { summary });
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
	options?: { actor?: string; actorGeneration?: number },
): Promise<{ ok: boolean; reason?: string }> {
	if (!isTaskLive(host, taskId)) return { ok: true };
	const wf = ownWorkflow(readWorkflowLedger(host.paths), wfId);
	if (!wf) return { ok: true };
	const summary = `Cancelled: workflow ${wf.id} re-entered the loop and replaced in-flight node "${nodeId}" task.`;
	const effectiveActor = options?.actor ?? resolveWorkflowEffectiveActor(host.reload(), wf);
	const effectiveGeneration = options?.actor !== undefined ? options.actorGeneration : undefined;
	try {
		const res = await hooks.finishTask(effectiveActor, taskId, "cancelled", {
			summary,
			...(effectiveGeneration !== undefined ? { actorGeneration: effectiveGeneration } : {}),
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

function buildDownstreamGateBlock(
	wf: GraphWorkflowRecord,
	node: GraphNodeRecord,
): string | undefined {
	if (node.kind !== "agent") return undefined;
	const gates: GraphNodeRecord[] = [];
	const seenGates = new Set<string>();
	const queue: string[] = [node.id];

	while (queue.length > 0) {
		const curId = queue.shift()!;
		const isOrigin = curId === node.id;
		for (const e of wf.edges) {
			if (e.back || e.from !== curId) continue;
			if (!isOrigin && e.when === "fail") continue;
			const target = ownNode(wf, e.to);
			if (!target || target.kind !== "run" || !target.run?.length) continue;
			if (!seenGates.has(target.id)) {
				seenGates.add(target.id);
				gates.push(target);
				queue.push(target.id);
			}
		}
	}
	if (gates.length === 0) return undefined;

	const lines: string[] = [
		"[DOWNSTREAM GATE]",
		"Forbidden to run yourself (executed automatically after deliver()):",
	];
	for (const gate of gates) {
		const cmds = (gate.run ?? [])
			.map((cmd) => `\`${redactCommandSecrets(cmd).replace(/\s+/g, " ").trim()}\``)
			.join(", ");
		lines.push(`- ${gate.id}: ${cmds}`);
	}
	return lines.join("\n");
}

async function dispatchAgent(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	wfId: string,
	item: Effects["dispatch"][number],
	options?: {
		actor?: string;
		actorGeneration?: number;
		vizSource?: { from: string; fromLabel: string; summaryPrefix?: string };
	},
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
		const priorRoundBlock = buildPriorRoundBlock(host, refreshedWf, node);
		if (priorRoundBlock) parts.push(priorRoundBlock);
		if (node.refs?.length && !node.independent) {
			const liveLedger = readWorkflowLedger(host.paths);
			const ownerActor = resolveWorkflowEffectiveActor(host.reload(), refreshedWf);
			const ownerRole = ownerActor === "boss" ? "boss" : findMember(host.team, ownerActor)?.role;
			const ownerScope = computeActorReadScope(host.team, ownerActor, ownerRole);
			const refsRes = resolveWorkflowRefsBlock({
				refs: node.refs,
				liveWorkflows: liveLedger.workflows,
				wfHistoryMap,
				canViewLiveWorkflow: (targetWf) => ownerScope.canViewWorkflow(targetWf),
				canViewArchivedWorkflow: (targetHist) => ownerScope.canViewArchivedWorkflow(targetHist),
				codenameOf: (m) => host.codenameOf(m),
				projectRoot: host.paths.projectRoot,
				membersDir: host.paths.members,
			});
			if (refsRes.ok && refsRes.block) parts.push(refsRes.block);
		}
		if (node.readOnly) {
			for (const c of refreshedWf.contributors) {
				if (!excludeTargets.includes(c)) excludeTargets.push(c);
			}
			const subjectBlock = buildWorkflowWorktreeSubjectBlock(host, refreshedWf, files);
			if (subjectBlock) parts.push(subjectBlock);
		}
		if (node.context) parts.push(node.context);
		const downstreamGate = buildDownstreamGateBlock(refreshedWf, node);
		if (downstreamGate) parts.push(downstreamGate);
		const requireVerdict = nodeRequiresExplicitVerdict(refreshedWf, node);
		const goal = requireVerdict
			? `${node.goal ?? ""}\n\nFinish with deliver({ verdict: "pass" | "fail" }) and concise evidence.`.trim()
			: (node.goal ?? "");
		const effectiveActor = options?.actor ?? resolveWorkflowEffectiveActor(host.reload(), refreshedWf);
		const effectiveGeneration = options?.actor !== undefined ? options.actorGeneration : undefined;
		const res = await hooks.dispatchWorkflowTask({
			taskId: preallocatedTaskId,
			actor: effectiveActor,
			...(effectiveGeneration !== undefined ? { actorGeneration: effectiveGeneration } : {}),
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
			...(wf.parentWfId && (effectiveActor === wf.owner || effectiveActor === "boss")
				? { parentTaskId: wf.parentWfId }
				: {}),
			workflowId: wf.id,
			workflowNodeId: node.id,
			workflowNodeKind: node.readOnly ? "eval" : "work",
			ownerDepartment: refreshedWf.ownerDepartment,
			...(requireVerdict ? { requireVerdict: true } : {}),
			...(excludeTargets.length ? { excludeTargets } : {}),
			...(options?.vizSource ? { vizSource: options.vizSource } : {}),
		});
		// Sample the live content digest BEFORE entering `mutateWorkflowLedger` so git subprocesses and untracked-file
		// SHA-256 scans never execute inside the 500ms `state.sqlite` lock.
		const preStartDigest =
			node.readOnly === true && workflowHasMutableContent(refreshedWf)
				? sampleWorkflowLiveDigest(host, refreshedWf)
				: undefined;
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
			if (cur.readOnly === true && workflowHasMutableContent(liveWf) && preStartDigest) {
				recordWorkflowContentRevision(liveWf, preStartDigest, Date.now());
				cur.startArtifactDigest = preStartDigest;
			}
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

function resolveRunTriggerSenders(wf: GraphWorkflowRecord, node: GraphNodeRecord): string[] {
	if (node.enteredVia) {
		const via = wf.edges.find((e) => e.id === node.enteredVia);
		const src = via ? ownNode(wf, via.from) : undefined;
		if (src?.kind === "agent" && src.assignedMember) return [src.assignedMember];
	}
	const senders: string[] = [];
	for (const e of wf.edges) {
		if (e.back || e.to !== node.id) continue;
		if (edgeState(wf, e).token !== "fired") continue;
		const src = ownNode(wf, e.from);
		if (src?.kind === "agent" && src.assignedMember && !senders.includes(src.assignedMember)) {
			senders.push(src.assignedMember);
		}
	}
	return senders.length > 0 ? senders : [wf.owner];
}

function emitRunLaunchViz(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
	node: GraphNodeRecord,
	commands: readonly string[],
	triggerSender?: string,
): void {
	const firstCmd = commands[0] ? redactCommandSecrets(commands[0]).replace(/\s+/g, " ").trim() : "";
	const more = commands.length > 1 ? ` (+${commands.length - 1})` : "";
	const summary = firstCmd ? `[${wf.id}/${node.id}] $ ${clipText(firstCmd, 72, "…")}${more}` : `[${wf.id}/${node.id}] run gate`;
	const senders = triggerSender ? [triggerSender] : resolveRunTriggerSenders(wf, node);
	for (const sender of senders) {
		const senderLabel = sender === "boss" ? "boss" : host.codenameOf(sender);
		const senderDept = sender !== "boss" ? host.team.members[sender]?.department || undefined : undefined;
		host.emitViz({
			kind: "message",
			from: sender,
			fromLabel: senderLabel,
			to: "system",
			toLabel: "⚙ steward",
			messageKind: "system",
			taskId: `${wf.id}:${node.id}`,
			summary,
			...(senderDept ? { department: senderDept } : {}),
		});
	}
}

function emitRunOutcomeViz(
	host: RuntimeHost,
	wf: Pick<GraphWorkflowRecord, "id" | "owner">,
	nodeId: string,
	ok: boolean,
	detail?: string,
): void {
	const verdictTag = ok ? "PASS" : "FAIL";
	const ownerLabel = wf.owner === "boss" ? "boss" : host.codenameOf(wf.owner);
	const ownerDept = wf.owner !== "boss" ? host.team.members[wf.owner]?.department || undefined : undefined;
	const cleanDetail = detail ? clipText(redactCommandSecrets(detail).replace(/\s+/g, " ").trim(), 80, "…") : "";
	host.emitViz({
		kind: "message",
		from: "system",
		fromLabel: "⚙ steward",
		to: wf.owner,
		toLabel: ownerLabel,
		messageKind: "receipt",
		ok,
		taskId: `${wf.id}:${nodeId}`,
		summary: `[${wf.id}/${nodeId} ${verdictTag}]${cleanDetail ? ` · ${cleanDetail}` : ""}`,
		...(ownerDept ? { department: ownerDept } : {}),
	});
}

function resolveWorkflowOwnerVizTarget(
	host: RuntimeHost,
	wf: Pick<GraphWorkflowRecord, "owner" | "ownerDepartment">,
): { to: string; toLabel: string } {
	const route = resolveWorkflowNotificationRecipient(host, wf);
	if (route === "boss") return { to: "boss", toLabel: "boss" };
	const recipient = host.team.members[route];
	if (recipient) return { to: recipient.name, toLabel: recipient.codename };
	if (wf.ownerDepartment) return { to: `dept:${wf.ownerDepartment}`, toLabel: `${wf.ownerDepartment} inbox` };
	return { to: "boss", toLabel: "boss" };
}

function emitAgentDeliveryViz(
	host: RuntimeHost,
	wf: Pick<GraphWorkflowRecord, "id" | "owner" | "ownerDepartment">,
	nodeId: string,
	sender: { name: string; label: string; department?: string },
	taskId: string,
	summary: string,
	verdict?: "pass" | "fail",
): void {
	const { to, toLabel } = resolveWorkflowOwnerVizTarget(host, wf);
	const verdictTag = verdict ? ` ${verdict.toUpperCase()}` : "";
	const cleanSummary = clipText(redactCommandSecrets(summary).replace(/\s+/g, " ").trim(), 120, "…");
	const formattedSummary = verdictTag
		? `[${wf.id}/${nodeId}${verdictTag}]${cleanSummary ? ` · ${cleanSummary}` : ""}`
		: cleanSummary || `[${wf.id}/${nodeId}] delivered`;
	host.emitViz({
		kind: "message",
		from: sender.name,
		fromLabel: sender.label,
		to,
		toLabel,
		messageKind: "report",
		...(verdict ? { ok: verdict === "pass" } : {}),
		taskId,
		...(sender.department ? { department: sender.department } : {}),
		summary: formattedSummary,
	});
}

function emitAgentFailureViz(
	host: RuntimeHost,
	wf: Pick<GraphWorkflowRecord, "id" | "owner" | "ownerDepartment">,
	nodeId: string,
	senderName: string | undefined,
	taskId: string,
	reason: string,
): void {
	const { to, toLabel } = resolveWorkflowOwnerVizTarget(host, wf);
	const from = senderName && senderName !== "boss" ? senderName : "system";
	const fromLabel = from === "system" ? "⚙ steward" : host.codenameOf(from);
	const senderDept = from !== "system" ? host.team.members[from]?.department || undefined : undefined;
	const cleanReason = clipText(redactCommandSecrets(reason).replace(/\s+/g, " ").trim(), 120, "…");
	host.emitViz({
		kind: "message",
		from,
		fromLabel,
		to,
		toLabel,
		messageKind: "receipt",
		ok: false,
		taskId,
		...(senderDept ? { department: senderDept } : {}),
		summary: `[${wf.id}/${nodeId} FAILED]${cleanReason ? ` · ${cleanReason}` : ""}`,
	});
}

function launchRun(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	wfId: string,
	nodeId: string,
	triggerSender?: string,
): { failure?: { nodeId: string; reason: string } } {
	let wf = ownWorkflow(readWorkflowLedger(host.paths), wfId);
	let node = wf ? ownNode(wf, nodeId) : undefined;
	if (!wf || !node || wf.status !== "running" || node.kind !== "run" || node.state !== "running") return {};
	const activation = node.activations;
	const key = runKey(wf.id, node.id);
	const commands = node.run ?? [];
	const blockRun = (reason: string): { failure?: { nodeId: string; reason: string } } => {
		if (!markNodeBlocked(host, wf!.id, node!.id, reason)) return {};
		emitRunOutcomeViz(host, wf!, node!.id, false, reason);
		return { failure: { nodeId: node!.id, reason } };
	};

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
				return blockRun(reason);
			}
		}
		const ensured = ensureWorkflowPipelineWorktree(host, wf);
		if (!ensured.ok) {
			const reason = `failed to allocate isolated worktree for run node "${node.id}": ${ensured.message}`;
			return blockRun(reason);
		}
		if (ensured.nonGit) {
			if (wf.worktreeId === wf.id) {
				const reason = `failed to allocate isolated worktree for run node "${node.id}": ${ensured.message ?? "not inside a git repository"}`;
				return blockRun(reason);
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
		return blockRun(reason);
	}
	if (wf.owner !== "boss") {
		const bad = firstBlockedNonBossRunCommand(host, wf.owner, wf.id, target.cwd, commands);
		if (bad) {
			const reason = bad.isCrossWorktree
				? `Run command blocked: cross-worktree write from non-boss workflow: ${clipText(redactCommandSecrets(bad.command), 160, "…")}`
				: `Run command blocked by execution policy: ${bad.reason}`;
			return blockRun(reason);
		}
	}

	emitRunLaunchViz(host, wf, node, commands, triggerSender);
	const runStartDigest = sampleWorkflowLiveDigest(host, wf);

	const ownerOwnWorktreesDir = wf.owner !== "boss" ? workflowOwnerOwnWorktreesDir(host, wf.owner) : undefined;
	const nonBossSandboxWrap =
		wf.owner !== "boss" && target.isolated && host.config.readonlySandbox !== false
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
		const runEndDigest = sampleWorkflowLiveDigest(host, wf);
		await applyRunOutcome(host, hooks, wfId, nodeId, activation, (n, liveWf, now) => {
			n.verdict = ok ? "pass" : "fail";
			n.state = ok ? "passed" : "failed";
			n.evaluatedVersion = liveWf.round;
			n.gateResults = results;
			n.outputSummary = formatGateSummary(results);
			if (runStartDigest && runEndDigest && runStartDigest !== runEndDigest) {
				n.artifactStaleOnComplete = true;
				delete n.artifactDigest;
				delete n.artifactRev;
			} else if (runEndDigest) {
				const rev = recordWorkflowContentRevision(liveWf, runEndDigest, now);
				n.artifactDigest = runEndDigest;
				if (rev !== undefined) n.artifactRev = rev;
				delete n.artifactStaleOnComplete;
			} else {
				delete n.artifactDigest;
				delete n.artifactRev;
				delete n.artifactStaleOnComplete;
			}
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
	apply: (node: GraphNodeRecord, wf: GraphWorkflowRecord, now: number) => string | undefined,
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
			return undefined;
		}
		const failReason = apply(node, wf, ctx.now);
		const ok = node.verdict === "pass";
		const detail = ok ? node.outputSummary : failReason || node.outputSummary;
		node.updatedAt = ctx.now;
		routeCompletion(ctx, wf, node, fx, failReason);
		advanceInLock(ctx, wf, fx);
		markDirty();
		return { id: wf.id, owner: wf.owner, ok, detail };
	});
	if (!applied) return;
	const recipient = resolveWorkflowNotificationRecipient(host, {
		owner: applied.owner,
		ownerDepartment: ownWorkflow(readWorkflowLedger(host.paths), wfId)?.ownerDepartment ?? "",
	});
	const hadBarrier = host.waitBarriers.has(recipient);
	const afterRunCheckStalls = (): void => {
		const liveAfter = ownWorkflow(readWorkflowLedger(host.paths), wfId);
		const wfSettledNow = !liveAfter || liveAfter.status !== "running";
		const stillBuffered = hadBarrier && host.waitBarriers.has(recipient);
		const justWoken = wfSettledNow && !stillBuffered ? new Set([recipient]) : undefined;
		host.checkWaitStalls(justWoken);
	};
	host.markWorkflowEffectInFlight?.(wfId, applied.owner, true);
	try {
		const verdictTag = applied.ok ? "PASS" : "FAIL";
		if (fx.dispatch.length > 0) {
			const gateVizSource = {
				from: "system",
				fromLabel: "⚙ steward",
				summaryPrefix: `[${applied.id}/${nodeId} ${verdictTag}] `,
			};
			const res = await executeEffects(host, hooks, wfId, fx, { vizSource: gateVizSource });
			if (res.dispatchedCount === 0) {
				emitRunOutcomeViz(host, applied, nodeId, applied.ok, applied.detail);
			}
			return;
		}
		emitRunOutcomeViz(host, applied, nodeId, applied.ok, applied.detail);
		await executeEffects(host, hooks, wfId, fx);
	} finally {
		host.markWorkflowEffectInFlight?.(wfId, applied.owner, false);
		afterRunCheckStalls();
	}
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
	options: {
		inline?: boolean;
		actor?: string;
		actorGeneration?: number;
		vizSource?: { from: string; fromLabel: string; summaryPrefix?: string };
	} = {},
): Promise<{ notes: string[]; warnings: string[]; parallelNotes: string[]; dispatchedCount: number }> {
	for (const id of fx.abortRuns) hooks.acceptanceRunner.cancel(runKey(wfId, id));
	const cancelFailures: Array<{ nodeId: string; taskId: string; reason: string }> = [];
	for (const item of fx.cancelTasks) {
		const cancelled = await cancelLoopReentryTask(host, hooks, wfId, item.nodeId, item.taskId, options);
		if (!cancelled.ok) cancelFailures.push({ ...item, reason: cancelled.reason ?? "cancellation refused" });
	}
	const blocked = [...fx.blocked];
	const warnings: string[] = [];
	const parallelNotes: string[] = [];
	let dispatchedCount = 0;
	if (cancelFailures.length > 0) {
		// Fail closed: an in-flight loop task could not be cancelled (e.g. still running in another live front-end
		// session). Do not dispatch the new activation on top of it; roll the queued activations back and block the
		// affected node so the workflow stays visible, the old task id stays tracked in node.historyTaskIds for a
		// later finish_wf(cancelled), and the worktree is never dropped while the old task is still live.
		const failureReason = `Loop re-entry aborted: could not cancel in-flight task(s) ${cancelFailures.map((f) => `${f.taskId} (${f.reason})`).join("; ")}`;
		const abortedActivations = new Set<string>([
			...fx.dispatch.map((d) => d.nodeId),
			...fx.runs.map((r) => r.nodeId),
		]);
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
		for (const run of fx.runs) {
			const launched = launchRun(host, hooks, wfId, run.nodeId, run.triggerSender);
			if (launched.failure) blocked.push(launched.failure);
		}
		for (const item of fx.dispatch) {
			const dispatched = await dispatchAgent(host, hooks, wfId, item, options);
			if (dispatched.failure) blocked.push(dispatched.failure);
			else dispatchedCount += 1;
			if (dispatched.warnings?.length) warnings.push(...dispatched.warnings);
			if (dispatched.parallelNotes?.length) parallelNotes.push(...dispatched.parallelNotes);
		}
		for (const item of fx.siblingNotices) {
			const liveWf = ownWorkflow(readWorkflowLedger(host.paths), wfId);
			const liveSib = liveWf ? ownNode(liveWf, item.nodeId) : undefined;
			if (!liveWf || liveWf.status !== "running" || !liveSib || liveSib.state !== "running") continue;
			if (item.taskId && liveSib.taskId && liveSib.taskId !== item.taskId) continue;
			const recipient = liveSib.assignedMember ?? item.member;
			if (!recipient) continue;
			const notice = formatSiblingFailureNotice(wfId, item);
			void host.pool.say(recipient, notice, { spawn: false }).catch(() => {});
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
				else notifyWorkflowOwner(host, hooks, { ...cancelled, status: "awaiting_settlement" }, card, { urgent: false, eventType: "delivery" });
				hooks.onChange();
				return { notes: inlineNotes, warnings, parallelNotes, dispatchedCount };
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
	return { notes: inlineNotes, warnings, parallelNotes, dispatchedCount };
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
	// Pre-sample history maps and worktree records BEFORE entering `mutateWorkflowLedger` so quiescence checks never
	// scan workflow/task JSONL histories or invoke `git worktree list` while holding the 500ms `state.sqlite` lock.
	const preLedger = readWorkflowLedger(host.paths);
	const preWf = ownWorkflow(preLedger, wfId);
	if (!preWf || preWf.status !== "running") return {};
	const hasUnresolvedExternal = preWf.edges.some(
		(e) => !ownNode(preWf, e.from) && (ownEdgeStateOf(preWf, e.id)?.token ?? "none") === "none",
	);
	const preWfHist = hasUnresolvedExternal ? buildWfHistoryMap(host) : undefined;
	const preTaskHist = hasUnresolvedExternal ? buildTaskHistoryMap(host) : undefined;
	const preWorktreeById = new Map<string, WorktreeRecord | undefined>();
	const lookupWorktree = (id: string): WorktreeRecord | undefined => {
		if (preWorktreeById.has(id)) return preWorktreeById.get(id);
		const found = host.worktreeOf(id);
		preWorktreeById.set(id, found);
		return found;
	};
	if (preWf.worktreeId) {
		lookupWorktree(preWf.worktreeId);
	} else {
		for (const n of Object.values(preWf.nodes)) {
			if (n.taskId) lookupWorktree(n.taskId);
			if (n.historyTaskIds) {
				for (const hid of n.historyTaskIds) lookupWorktree(hid);
			}
		}
	}

	const out = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		const wf = ownWorkflow(ledger, wfId);
		if (!wf || wf.status !== "running") return undefined;
		if (!isWorkflowQuiescent(wf) || hasPendingExternal(host, wf, { liveLedger: ledger, wfHist: preWfHist, taskHist: preTaskHist })) {
			return undefined;
		}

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
			delete wf.pendingLoopReentries;
			wf.notifiedSeq = wf.activitySeq;
			wf.updatedAt = Date.now();
			markDirty();
			const reason = cancelledNodes
				.map((n) => `node "${n.id}": ${n.blockReason ?? "task was cancelled"}`)
				.join("; ");
			return { kind: "cancelled" as const, snapshot: structuredClone(wf), reason };
		}

		// Reached clean completion! Check whether this pipeline holds an active git worktree.
		let wt = wf.worktreeId ? lookupWorktree(wf.worktreeId) : undefined;
		// Defensive invariant: if any step task of this workflow unexpectedly holds a live non-department worktree
		// on disk while `wf.worktreeId` is unset, NEVER auto-archive as `completed` and strand an orphan worktree.
		if (!wt && !wf.worktreeId) {
			const stepIds = new Set<string>();
			for (const n of nodes) {
				if (n.taskId) stepIds.add(n.taskId);
				if (n.historyTaskIds) {
					for (const hid of n.historyTaskIds) stepIds.add(hid);
				}
			}
			for (const stepId of stepIds) {
				const candidate = lookupWorktree(stepId);
				if (!candidate || isDepartmentWorktree(candidate) || isScratchWorktree(candidate) || isSnapshotWorktree(candidate)) {
					continue;
				}
				if (existsSync(candidate.path)) {
					wt = candidate;
					wf.worktreeId = candidate.taskId;
					break;
				}
			}
		}
		const hasLiveWt = Boolean(wt && !isDepartmentWorktree(wt) && existsSync(wt.path));
		// A running workflow cannot legitimately have its live worktree record cleaned up from under it; if its
		// pipeline worktree record or directory is missing, stop at awaiting_settlement instead of treating the
		// vanished worktree as "no worktree" and archiving the pipeline as completed.
		const ownsPipelineWorktree = Boolean(wf.worktreeId);
		// Non-read-only manager steps run on their standing `dept-*` branch (or non-Git workspace) rather than a
		// pipeline worktree (`wf.worktreeId` is unset). Hold them in `awaiting_settlement` so the superior can
		// accept, request rework round #2 via `create_wf({ wfId })`, or cancel via `finish_wf` before archiving
		// or auto-dissolving a temporary department.
		const hasExecutedNonReadOnlyManager = nodes.some(
			(n) => n.state !== "skipped" && nodeIsNonReadOnlyManager(host, n),
		);
		if (hasLiveWt || ownsPipelineWorktree || hasExecutedNonReadOnlyManager) {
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
	// Sample the live content digest BEFORE entering `mutateWorkflowLedger` so git subprocesses and SHA-256 scans
	// never execute inside the 500ms `state.sqlite` lock (for non-Git write nodes, include the new deliverablePath
	// in the pre-lock view so artifact hashing matches the post-update node record identically).
	const digestView: GraphWorkflowRecord =
		input.deliverablePath && nodeBefore.outputPath !== input.deliverablePath
			? {
					...before,
					nodes: {
						...before.nodes,
						[input.workflowNodeId]: { ...nodeBefore, outputPath: input.deliverablePath },
					},
				}
			: before;
	const preEndDigest = workflowHasMutableContent(digestView) ? sampleWorkflowLiveDigest(host, digestView) : undefined;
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
		const safeBrief = input.deliverableBrief ? sanitizeDeliverableDecisionBrief(input.deliverableBrief) : undefined;
		if (safeBrief) node.deliverableBrief = safeBrief;
		else delete node.deliverableBrief;
		node.evaluatedVersion = input.deliverableVersion;
		node.updatedAt = ctx.now;
		if (!node.readOnly && !wf.contributors.includes(input.sender.name)) {
			wf.contributors.push(input.sender.name);
		}
		if (workflowHasMutableContent(wf)) {
			const endDigest = preEndDigest;
			if (node.readOnly) {
				const startDigest = node.startArtifactDigest;
				if (startDigest && endDigest && startDigest !== endDigest) {
					node.artifactStaleOnComplete = true;
					delete node.artifactDigest;
					delete node.artifactRev;
				} else if (endDigest) {
					const rev = recordWorkflowContentRevision(wf, endDigest, ctx.now);
					node.artifactDigest = endDigest;
					if (rev !== undefined) node.artifactRev = rev;
					delete node.artifactStaleOnComplete;
				} else {
					delete node.artifactDigest;
					delete node.artifactRev;
					delete node.artifactStaleOnComplete;
				}
				delete node.startArtifactDigest;
			} else {
				if (endDigest) {
					const rev = recordWorkflowContentRevision(wf, endDigest, ctx.now);
					node.artifactDigest = endDigest;
					if (rev !== undefined) node.artifactRev = rev;
				} else {
					delete node.artifactDigest;
					delete node.artifactRev;
				}
				delete node.artifactStaleOnComplete;
				delete node.startArtifactDigest;
			}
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
				return {
					status: "routed" as const,
					wf: { id: wf.id, owner: wf.owner, ownerDepartment: wf.ownerDepartment },
					verdict: node.verdict,
				};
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
		return {
			status: "routed" as const,
			wf: { id: wf.id, owner: wf.owner, ownerDepartment: wf.ownerDepartment },
			verdict: node.verdict,
		};
	});
	if (typeof routed !== "object" || routed.status !== "routed") return { suppressDefaultReceipt: false };
	const effectOwner = routed.wf.owner;
	const senderDept = input.sender.department || undefined;
	const senderInfo = {
		name: input.sender.name,
		label: input.senderLabel,
		...(senderDept ? { department: senderDept } : {}),
	};
	const deliveryText = input.summary || input.body;
	const hasDownstreamDispatch = fx.dispatch.length > 0;
	const hasDownstreamRun = fx.runs.length > 0;
	const handoffVizSource = hasDownstreamDispatch
		? {
				from: input.sender.name,
				fromLabel: input.senderLabel,
				summaryPrefix: `[${routed.wf.id}/${input.workflowNodeId}${routed.verdict ? ` ${routed.verdict.toUpperCase()}` : ""}] `,
			}
		: undefined;
	if (!hasDownstreamDispatch && !hasDownstreamRun) {
		// Terminal step, 1-node workflow (including pool tasks), or join branch waiting on siblings:
		// record the member's upward delivery on the timeline BEFORE executeEffects (so any temporary auto-release follows it).
		emitAgentDeliveryViz(host, routed.wf, input.workflowNodeId, senderInfo, input.taskId, deliveryText, routed.verdict);
	}
	host.markWorkflowEffectInFlight?.(input.workflowId, effectOwner, true);
	void executeEffects(host, hooks, input.workflowId, fx, handoffVizSource ? { vizSource: handoffVizSource } : {})
		.then((res) => {
			if (hasDownstreamDispatch && res.dispatchedCount === 0 && !hasDownstreamRun) {
				emitAgentDeliveryViz(host, routed.wf, input.workflowNodeId, senderInfo, input.taskId, deliveryText, routed.verdict);
			}
		})
		.catch((error) => {
			appendCrashLog({
				source: "workflow-advance",
				cwd: host.cwd,
				summary: `workflow advance error for ${input.workflowId}: ${(error as Error).message}`,
				error,
			});
		})
		.finally(() => {
			host.markWorkflowEffectInFlight?.(input.workflowId, effectOwner, false);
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
			return undefined;
		}
		if (input.senderName) cur.assignedMember = input.senderName;
		if (input.fallbackText) cur.outputSummary = clipText(redactCommandSecrets(input.fallbackText), MAX_UPSTREAM_SUMMARY_CHARS, "…");
		if (input.reportPath) cur.outputPath = input.reportPath;
		cur.state = "blocked";
		cur.blockReason = input.reason;
		cur.updatedAt = Date.now();
		fx.blocked.push({ nodeId: cur.id, reason: input.reason });
		markDirty();
		return {
			wf: { id: liveWf.id, owner: liveWf.owner, ownerDepartment: liveWf.ownerDepartment },
			senderName: input.senderName ?? cur.assignedMember,
		};
	});
	if (!blocked) return false;
	emitAgentFailureViz(host, blocked.wf, input.workflowNodeId, blocked.senderName, input.taskId, input.reason);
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

function workflowOwnedByWaiter(host: RuntimeHost, owner: string, wf: GraphWorkflowRecord): boolean {
	if (owner === "boss") {
		if (wf.owner === "boss") return true;
		return Boolean(wf.ownerDepartment && resolveWorkflowNotificationRecipient(host, wf) === "boss");
	}
	const team = host.reload();
	const scope = computeActorReadScope(team, owner, team.members[owner]?.role);
	return scope.canOwnWorkflow(wf);
}

/** Return active (`status === "running"`) workflow ids currently owned by `owner` (including replaced/acting-vacant managers). */
export function activeWorkflowIdsForOwnerForHost(host: RuntimeHost, owner: string): string[] {
	const ledger = readWorkflowLedger(host.paths);
	const ids: string[] = [];
	for (const wf of Object.values(ledger.workflows)) {
		if (wf.status !== "running" || !workflowOwnedByWaiter(host, owner, wf)) continue;
		if (!isWorkflowQuiescent(wf) || hasPendingExternal(host, wf)) ids.push(wf.id);
	}
	return ids;
}

/** Whether `owner` (including replaced/acting-vacant managers) has any workflow currently executing (`status === "running"`). */
export function hasActiveWorkflowForOwnerForHost(host: RuntimeHost, owner: string, wfId?: string): boolean {
	const ledger = readWorkflowLedger(host.paths);
	for (const wf of Object.values(ledger.workflows)) {
		if (wf.status !== "running" || !workflowOwnedByWaiter(host, owner, wf)) continue;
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
	let historyMap: ReadonlyMap<string, TaskHistoryRecord> | undefined;
	const historyOf = (taskId: string): TaskHistoryRecord | undefined => {
		if (!historyMap) {
			try {
				historyMap = readTaskHistoryMap(host.paths, true);
			} catch {
				// Unreadable history behaves like missing history: the node is blocked below instead of left running.
				historyMap = new Map();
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

/** Relaunch `run` nodes that were executing when the process restarted, reconcile terminal-but-unarchived rows, resolve running agent nodes whose task vanished, re-evaluate external edges, and settle any workflow left quiescent in `running` after a crash or busy lock between Tx 1 and Tx 2. */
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
		reconcileGhostAgentNodesForHost(host, hooks, wf);
		reconcileRunningWorkflowEdgesForHost(host, hooks, wf.id);
		try {
			const liveWf = ownWorkflow(readWorkflowLedger(host.paths), wf.id);
			if (
				liveWf &&
				liveWf.status === "running" &&
				(runFailures.length > 0 || (isWorkflowQuiescent(liveWf) && !hasPendingExternal(host, liveWf)))
			) {
				const resumeFx = newEffects();
				resumeFx.blocked.push(...runFailures);
				host.markWorkflowEffectInFlight?.(wf.id, liveWf.owner, true);
				void executeEffects(host, hooks, wf.id, resumeFx)
					.catch((error) => {
						host.onWarning(
							`workflow ${wf.id} quiescence settlement on startup skipped: ${error instanceof Error ? error.message : String(error)}`,
						);
						appendCrashLog({
							source: "workflow-resume-quiescence",
							cwd: host.cwd,
							summary: `workflow startup quiescence settlement failed for ${wf.id}: ${(error as Error).message}`,
							error,
						});
					})
					.finally(() => {
						host.markWorkflowEffectInFlight?.(wf.id, liveWf.owner, false);
					});
			}
		} catch (error) {
			host.onWarning(
				`workflow ${wf.id} quiescence recovery check skipped (kept for a later resume): ${error instanceof Error ? error.message : String(error)}`,
			);
		}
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
	wfHistoryMap: ReadonlyMap<string, GraphWorkflowHistoryRecord>,
	taskHistoryMap: ReadonlyMap<string, TaskHistoryRecord>,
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
		const reusesWt = Boolean(options.reworkExisting?.worktreeId);
		const needsWt = reusesWt || workflowNeedsPipelineWorktree(host, tempWf);
		// Mirrors runtime lazy allocation (lines 1920-1925): a worktree is guaranteed at start only when
		// reusing an existing worktree or when an entry node is a `run` node or pipeline writer. If entry
		// nodes are all read-only agents and writers only sit downstream (e.g. `review -> fix (fail)`),
		// normal completion auto-completes whenever no worktree-allocating node is reached.
		const entryAllocatesWt = comp.entryNodes.some((id) => {
			const node = comp.nodes[id];
			if (!node) return false;
			return node.kind === "run" || nodeUsesPipelineWorktree(host, node);
		});
		const wtDesc = reusesWt
			? `reuse wt/${options.reworkExisting!.worktreeId}`
			: needsWt
				? pipelineWriters.length > 0
					? `lazy wt/<wfId> (shared writers: ${pipelineWriters.join(", ")})`
					: "lazy wt/<wfId> (for { run } gate)"
				: "none";
		const accessDesc = hasWritableAgent || hasWritableRun ? "writable" : "read-only";
		const hasNonReadOnlyManager = comp.nodeOrder.some((id) => nodeIsNonReadOnlyManager(host, comp.nodes[id]));
		const entryRequiresManual =
			(needsWt && entryAllocatesWt) || comp.entryNodes.some((id) => nodeIsNonReadOnlyManager(host, comp.nodes[id]));
		const settlementDesc =
			reusesWt || entryRequiresManual
				? "manual (requires finish_wf)"
				: needsWt && hasNonReadOnlyManager
					? "conditional (manual if a worktree or non-read-only manager step runs, otherwise automatic)"
					: needsWt
						? "conditional (manual if a worktree is created, otherwise automatic)"
						: hasNonReadOnlyManager
							? "conditional (manual if a non-read-only manager step runs, otherwise automatic)"
							: "automatic (auto-completes without finish_wf)";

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

/**
 * Guard against unsafe `isolate: false` on writable workflow nodes inside a Git repository:
 * - Rework on an existing workflow that already owns a pipeline worktree must stay on that worktree;
 * - Parallel writable batches, pool targets, department-isolated members, or launches while other write tasks /
 *   isolated worktrees are already active cannot safely bypass `wf-*` worktree isolation (doing so previously caused
 *   `execution.ts` to silently allocate orphan step-level `t-*` worktrees while the workflow auto-archived on deliver).
 */
function validateWorkflowIsolateFalse(
	host: RuntimeHost,
	team: Team,
	actor: string,
	components: readonly CompiledComponent[],
	existingReworkWf?: GraphWorkflowRecord,
): { ok: true } | { ok: false; message: string } {
	if (!repoRoot(host.cwd)) return { ok: true };
	const writableComponents: Array<{ comp: CompiledComponent; noIsolateNodes: GraphNodeRecord[] }> = [];
	for (const comp of components) {
		const writableNodes = comp.nodeOrder
			.map((id) => ownNode(comp, id))
			.filter((n): n is GraphNodeRecord => {
				if (!n || n.kind !== "agent" || n.readOnly) return false;
				const targetMember = findMember(team, n.target ?? "");
				return targetMember?.role !== "manager";
			});
		if (writableNodes.length > 0) {
			writableComponents.push({
				comp,
				noIsolateNodes: writableNodes.filter((n) => n.isolate === false),
			});
		}
	}
	const allNoIsolate = writableComponents.flatMap((entry) => entry.noIsolateNodes);
	if (allNoIsolate.length === 0) return { ok: true };

	if (existingReworkWf?.worktreeId) {
		return {
			ok: false,
			message: `Refused: workflow "${existingReworkWf.id}" already owns pipeline worktree "${existingReworkWf.worktreeId}"; omit isolate (or pass isolate: true) so rework stays on its worktree.`,
		};
	}

	if (writableComponents.length > 1) {
		const ids = allNoIsolate.map((n) => n.id).join(", ");
		return {
			ok: false,
			message: `Refused: isolate: false cannot be used when launching multiple parallel writable workflows (${ids}); omit isolate so each workflow gets an isolated wf-* worktree (supports snapshot verification and finish_wf merge).`,
		};
	}

	for (const node of allNoIsolate) {
		const target = node.target ?? "";
		if (poolBy(team, stripPoolPrefix(target).name)) {
			return {
				ok: false,
				message: `Refused: isolate: false is not allowed on pool target "${target}" (node "${node.id}"); omit isolate so pool workflows use isolated wf-* worktrees.`,
			};
		}
		if (host.requiresDepartmentIsolation(target, actor)) {
			return {
				ok: false,
				message: `Refused: isolate: false is not allowed for department member "${target}" (node "${node.id}"); omit isolate so the workflow branches off the department worktree.`,
			};
		}
	}

	const activeWorktrees = host
		.worktreeList()
		.filter((wt) => !isScratchWorktree(wt) && !isSnapshotWorktree(wt) && !isDepartmentWorktree(wt));
	if (activeWorktrees.length > 0) {
		const preview = activeWorktrees.slice(0, 4).map((wt) => wt.taskId).join(", ");
		const more = activeWorktrees.length > 4 ? ` +${activeWorktrees.length - 4} more` : "";
		return {
			ok: false,
			message: `Refused: isolate: false cannot write directly to the main repository while ${activeWorktrees.length} active isolated worktree(s) exist (${preview}${more}); omit isolate so this workflow uses an isolated wf-* worktree.`,
		};
	}

	const activeWriters: string[] = [];
	for (const rec of host.assignedTasks.values()) {
		if (rec.target === "boss" || rec.readOnly === true || rec.waitingDependency === true) continue;
		if (rec.state !== "active" && rec.state !== "queued") continue;
		if (!host.isWriteTask(rec.target)) continue;
		activeWriters.push(rec.workflowId ?? rec.taskId);
	}
	if (activeWriters.length > 0) {
		const unique = [...new Set(activeWriters)];
		const preview = unique.slice(0, 4).join(", ");
		const more = unique.length > 4 ? ` +${unique.length - 4} more` : "";
		return {
			ok: false,
			message: `Refused: isolate: false cannot write directly to the main repository while other write task(s) are already in flight (${preview}${more}); omit isolate so this workflow uses an isolated wf-* worktree.`,
		};
	}

	return { ok: true };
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
		return { ok: false, code: "PAUSED", message: "The team is paused; call resume (or /steward resume) before creating workflows." };
	}

	// 1b) Topology-clone rework (`create_wf({ wfId, context?, ... })` without nodes/target):
	//     clones the existing workflow's clean definition (resetting all edge counts) for round N+1,
	//     and optionally applies top-level overrides onto its sole entry agent node.
	if (req.mode === "rework_clone") {
		const existing = ownWorkflow(readWorkflowLedger(host.paths), req.wfId);
		if (!existing) {
			const archived = buildWfHistoryMap(host).get(req.wfId);
			if (archived) {
				return {
					ok: false,
					message: `Refused: workflow "${req.wfId}" is already ${archived.status} and archived. Omit wfId to start a new workflow.`,
				};
			}
			return { ok: false, message: `Refused: workflow "${req.wfId}" not found.` };
		}
		const actorReadScope = computeActorReadScope(team, actor, actor === "boss" ? "boss" : findMember(team, actor)?.role);
		if (!actorReadScope.canOwnWorkflow(existing)) {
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
		const cloned = cloneLiveWorkflowDefinitionNodes(existing);
		const clonedNodes = cloned.nodes;
		const overrideKeys: string[] = [];
		if (req.title !== undefined) overrideKeys.push("title");
		if (req.goal !== undefined) overrideKeys.push("goal");
		if (req.files !== undefined) overrideKeys.push("files");
		if (req.writeScope !== undefined) overrideKeys.push("writeScope");
		if (req.context !== undefined) overrideKeys.push("context");
		if (req.refs !== undefined) overrideKeys.push("refs");
		if (overrideKeys.length > 0) {
			const entryAgents = existing.entryNodes.filter((id) => ownNode(existing, id)?.kind === "agent");
			if (entryAgents.length !== 1) {
				return {
					ok: false,
					message: `Refused: workflow "${existing.id}" has ${entryAgents.length} entry agent node(s) (${entryAgents.join(", ") || "none"}); cannot apply top-level ${overrideKeys.join("/")} unambiguously. Pass nodes explicitly to reshape, or omit top-level overrides to re-run the existing topology verbatim.`,
				};
			}
			const entryNode = clonedNodes[entryAgents[0]!]!;
			if (req.goal !== undefined) {
				const cleanGoal = req.goal.trim();
				if (!cleanGoal) return { ok: false, message: "Refused: create_wf goal must be a non-empty string." };
				entryNode.goal = cleanGoal;
			}
			if (req.title !== undefined) {
				const cleanTitle = req.title.trim();
				if (cleanTitle) entryNode.title = cleanTitle;
				else delete entryNode.title;
			}
			if (req.context !== undefined) {
				const cleanContext = req.context.trim();
				if (cleanContext) entryNode.context = cleanContext;
				else delete entryNode.context;
			}
			if (req.files !== undefined) entryNode.files = req.files;
			if (req.writeScope !== undefined) entryNode.writeScope = req.writeScope;
			if (req.refs !== undefined) entryNode.refs = req.refs;
		}
		const clonedName = req.name ?? cloned.name;
		req = {
			mode: "graph",
			wfId: existing.id,
			...(clonedName ? { name: clonedName } : {}),
			nodes: clonedNodes,
			...(cloned.edges?.length ? { edges: cloned.edges } : {}),
			...(cloned.output?.length ? { output: cloned.output } : {}),
			...(req.overrideManager ? { overrideManager: true } : {}),
			...(req.preview ? { preview: true } : {}),
		};
	}

	// 1c) Cross-workflow template clone (`create_wf({ fromWfId, nodes?, ... })`):
	//     clones a live or archived workflow's topology into a brand-new independent workflow & worktree,
	//     merging any named node patches and inheriting all unmentioned nodes and edges.
	if (req.mode === "template_clone") {
		const liveSrc = ownWorkflow(readWorkflowLedger(host.paths), req.fromWfId);
		const histSrc = liveSrc ? undefined : buildWfHistoryMap(host).get(req.fromWfId);
		if (!liveSrc && !histSrc) {
			return { ok: false, message: `Refused: template workflow "${req.fromWfId}" not found.` };
		}
		const actorReadScope = computeActorReadScope(team, actor, actor === "boss" ? "boss" : findMember(team, actor)?.role);
		const canViewTemplate = liveSrc
			? actorReadScope.canViewWorkflow(liveSrc)
			: actorReadScope.canViewArchivedWorkflow(histSrc!);
		if (!canViewTemplate) {
			return {
				ok: false,
				message: `Refused: template workflow "${req.fromWfId}" is outside your visible department scope.`,
			};
		}
		let baseNodes: Record<string, GraphNodeInput>;
		let baseEdges: string[] | undefined;
		let baseOutput: string[] | undefined;
		let baseName: string | undefined;
		let baseEntryNodes: string[];
		if (liveSrc) {
			const cloned = cloneLiveWorkflowDefinitionNodes(liveSrc);
			baseNodes = cloned.nodes;
			baseEdges = cloned.edges;
			baseOutput = cloned.output;
			baseName = cloned.name;
			baseEntryNodes = [...liveSrc.entryNodes];
		} else {
			const cloned = cloneArchivedWorkflowDefinitionNodes(histSrc!);
			if (!cloned.ok) return { ok: false, message: `Refused: ${cloned.message}` };
			baseNodes = cloned.nodes;
			baseEdges = cloned.edges;
			baseOutput = cloned.output;
			baseName = cloned.name;
			baseEntryNodes = cloned.entryNodes;
		}

		let finalNodes: Record<string, GraphNodeInput>;
		const finalEdges = req.hasExplicitEdges ? req.edges : baseEdges;
		const finalOutput = req.output ?? baseOutput;
		if (req.nodes) {
			if (!req.hasExplicitEdges && !req.output) {
				const unknown = Object.keys(req.nodes).filter((nid) => !Object.hasOwn(baseNodes, nid));
				if (unknown.length > 0) {
					return {
						ok: false,
						message: `Refused: node(s) ${unknown.map((id) => `"${id}"`).join(", ")} do not exist in template workflow "${req.fromWfId}" (existing nodes: ${Object.keys(baseNodes).join(", ")}); pass edges explicitly if adding new nodes.`,
					};
				}
			}
			finalNodes = mergePartialWorkflowNodes(baseNodes, req.nodes);
		} else {
			finalNodes = baseNodes;
			const overrideKeys: string[] = [];
			if (req.title !== undefined) overrideKeys.push("title");
			if (req.goal !== undefined) overrideKeys.push("goal");
			if (req.files !== undefined) overrideKeys.push("files");
			if (req.writeScope !== undefined) overrideKeys.push("writeScope");
			if (req.context !== undefined) overrideKeys.push("context");
			if (req.refs !== undefined) overrideKeys.push("refs");
			if (overrideKeys.length > 0) {
				const entryAgents = baseEntryNodes.filter((id) => {
					const n = Object.hasOwn(finalNodes, id) ? finalNodes[id] : undefined;
					return Boolean(n && n.run === undefined);
				});
				if (entryAgents.length !== 1) {
					return {
						ok: false,
						message: `Refused: template workflow "${req.fromWfId}" has ${entryAgents.length} entry agent node(s) (${entryAgents.join(", ") || "none"}); pass nodes: { nodeId: { ... } } to apply ${overrideKeys.join("/")} unambiguously.`,
					};
				}
				const entryNode = finalNodes[entryAgents[0]!]!;
				if (req.goal !== undefined) {
					const cleanGoal = req.goal.trim();
					if (!cleanGoal) return { ok: false, message: "Refused: create_wf goal must be a non-empty string." };
					entryNode.goal = cleanGoal;
				}
				if (req.title !== undefined) {
					const cleanTitle = req.title.trim();
					if (cleanTitle) entryNode.title = cleanTitle;
					else delete entryNode.title;
				}
				if (req.context !== undefined) {
					const cleanContext = req.context.trim();
					if (cleanContext) entryNode.context = cleanContext;
					else delete entryNode.context;
				}
				if (req.files !== undefined) entryNode.files = req.files;
				if (req.writeScope !== undefined) entryNode.writeScope = req.writeScope;
				if (req.refs !== undefined) entryNode.refs = req.refs;
			}
		}

		const missingGoalNodes = Object.entries(finalNodes)
			.filter(([, def]) => def.run === undefined && (!def.goal || !def.goal.trim()))
			.map(([nid]) => nid);
		if (missingGoalNodes.length > 0) {
			return {
				ok: false,
				message: `Refused: template workflow "${req.fromWfId}" is missing goal on agent node(s) ${missingGoalNodes.join(", ")} (legacy archive); supply goal inside nodes: { ${missingGoalNodes[0]}: { goal: "..." } }.`,
			};
		}

		const clonedName = req.name ?? baseName;
		req = {
			mode: "graph",
			...(clonedName ? { name: clonedName } : {}),
			...(req.parentWfId ? { parentWfId: req.parentWfId } : {}),
			nodes: finalNodes,
			...(finalEdges?.length ? { edges: finalEdges } : {}),
			...(finalOutput?.length ? { output: finalOutput } : {}),
			...(req.overrideManager ? { overrideManager: true } : {}),
			...(req.preview ? { preview: true } : {}),
		};
	}

	// 2) Graph mode (covers 1-node shortcut, parallel disconnected nodes/subgraphs, multi-step pipelines, and same-wfId rework round N+1!)
	// A rework round on an existing workflow resolves targets (notably department pools) in that workflow's own
	// department scope: boss reworks have the root scope (""), so an eng pool would otherwise be unresolvable.
	const reworkExisting = req.wfId ? ownWorkflow(readWorkflowLedger(host.paths), req.wfId) : undefined;

	// Partial-patch rework: when `wfId` is given with `nodes` whose keys all exist in `reworkExisting` and
	// `edges`/`output` are omitted, merge patched fields onto the existing nodes and inherit all unmentioned nodes + edges!
	if (
		reworkExisting &&
		!req.isSingleShortcut &&
		!req.hasExplicitEdges &&
		!req.output &&
		reworkExisting.nodeOrder.length > 0 &&
		Object.keys(req.nodes).every((nid) => Boolean(ownNode(reworkExisting, nid)))
	) {
		const actorReadScope = computeActorReadScope(team, actor, actor === "boss" ? "boss" : findMember(team, actor)?.role);
		if (actorReadScope.canOwnWorkflow(reworkExisting)) {
			const base = cloneLiveWorkflowDefinitionNodes(reworkExisting);
			const mergedNodes = mergePartialWorkflowNodes(base.nodes, req.nodes);
			req = {
				...req,
				...(req.name ? {} : base.name ? { name: base.name } : {}),
				nodes: mergedNodes,
				...(base.edges?.length ? { edges: base.edges } : {}),
				...(base.output?.length ? { output: base.output } : {}),
			};
		}
	}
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

	// Upfront fail-closed validation of all cross-workflow `refs` across every compiled node (syntax, existence, round, visibility).
	{
		const liveLedgerForRefs = readWorkflowLedger(host.paths);
		const refActorRole = actor === "boss" ? "boss" : findMember(team, actor)?.role;
		const refActorScope = computeActorReadScope(team, actor, refActorRole);
		for (const comp of components) {
			for (const nid of comp.nodeOrder) {
				const n = comp.nodes[nid];
				if (!n?.refs?.length) continue;
				const checkedRefs = resolveWorkflowRefsBlock({
					refs: n.refs,
					liveWorkflows: liveLedgerForRefs.workflows,
					wfHistoryMap,
					canViewLiveWorkflow: (targetWf) => refActorScope.canViewWorkflow(targetWf),
					canViewArchivedWorkflow: (targetHist) => refActorScope.canViewArchivedWorkflow(targetHist),
					codenameOf: (m) => host.codenameOf(m),
					projectRoot: host.paths.projectRoot,
					membersDir: host.paths.members,
				});
				if (!checkedRefs.ok) {
					return { ok: false, message: `Refused: node "${nid}": ${checkedRefs.error}` };
				}
			}
		}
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
		const actorReadScope = computeActorReadScope(team, actor, actor === "boss" ? "boss" : findMember(team, actor)?.role);
		if (!actorReadScope.canOwnWorkflow(existing)) {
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
		const isoGuard = validateWorkflowIsolateFalse(host, team, actor, [component], existing);
		if (!isoGuard.ok) return { ok: false, message: isoGuard.message };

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
			delete wf.pendingLoopReentries;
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
			actor,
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
	const isoGuard = validateWorkflowIsolateFalse(host, team, actor, components);
	if (!isoGuard.ok) return { ok: false, message: isoGuard.message };
	const explicitParentWfId = req.parentWfId?.trim() || undefined;
	if (explicitParentWfId) {
		try {
			resolveTaskLineageForHost(host, "wf-check", actor, true, explicitParentWfId, host.assignedTasks);
		} catch (error) {
			return { ok: false, message: `Refused: ${(error as Error).message}` };
		}
	}
	// When no explicit parentWfId was passed, infer the unambiguous single active/queued task of `actor`
	// (matching `resolveTaskLineageForHost`) so parent->child workflow lineage survives even when child
	// workflows are in `{ run }` gates or `awaiting_settlement` with no live `tasks.json` rows.
	let effectiveParentWfId = explicitParentWfId;
	if (!effectiveParentWfId) {
		const ownTasks = [...host.assignedTasks.values()].filter(
			(rec) => rec.target === actor && (rec.state === "active" || rec.state === "queued"),
		);
		const activeOwn = ownTasks.filter((rec) => rec.state === "active");
		const ownPool = activeOwn.length > 0 ? activeOwn : ownTasks;
		if (ownPool.length === 1) {
			effectiveParentWfId = ownPool[0]!.taskId;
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
			...(effectiveParentWfId ? { parentWfId: effectiveParentWfId } : {}),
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
			actor,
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

const LEGACY_LOOP_BLOCK_RE = /^loop limit reached on ([^\s]+) -> ([^\s]+)\b/i;

function loopBlockedEdgesOfNode(wf: GraphWorkflowRecord, node: GraphNodeRecord): GraphEdge[] {
	if (node.state !== "blocked") return [];
	if (node.blockedLoopEdges?.length) {
		const idSet = new Set(node.blockedLoopEdges);
		return wf.edges.filter((e) => idSet.has(e.id) && e.from === node.id && e.max !== undefined);
	}
	if (node.blockReason) {
		const m = LEGACY_LOOP_BLOCK_RE.exec(node.blockReason);
		if (m) {
			const [, from, to] = m;
			if (from === node.id && to) {
				return wf.edges.filter((e) => e.from === from && e.to === to && e.max !== undefined);
			}
		}
	}
	return [];
}

function parseExtendEdgeKey(rawKey: string): { from: string; to: string; when?: GraphEdgeOutcome } | undefined {
	const trimmed = rawKey.trim();
	const m = /^([^\s]+)\s*(?:->|→)\s*([^\s(]+)(?:\s*\(\s*(always|pass|fail)\s*\))?$/i.exec(trimmed);
	if (!m) return undefined;
	const from = m[1]!.trim();
	const to = m[2]!.trim();
	const when = m[3] ? (m[3].toLowerCase() as GraphEdgeOutcome) : undefined;
	return { from, to, ...(when ? { when } : {}) };
}

function formatEdgeProgress(wf: GraphWorkflowRecord, e: GraphEdge): string {
	const st = ownEdgeStateOf(wf, e.id);
	const runs = st?.runs ?? 0;
	const effMax = effectiveEdgeMax(e, st);
	return `"${e.from} -> ${e.to}" (${runs}/${effMax ?? "?"})`;
}

/** Find max-bounded edge(s) lying on a common directed cycle with an unbounded edge (for self-healing hints). */
function findCycleBoundedEdges(wf: GraphWorkflowRecord, seed: GraphEdge): GraphEdge[] {
	const adj = new Map<string, string[]>();
	for (const e of wf.edges) {
		const list = adj.get(e.from);
		if (list) list.push(e.to);
		else adj.set(e.from, [e.to]);
	}
	const canReach = (start: string, goal: string): boolean => {
		if (start === goal) return true;
		const seen = new Set<string>([start]);
		const queue = [start];
		while (queue.length > 0) {
			const cur = queue.shift()!;
			for (const next of adj.get(cur) ?? []) {
				if (next === goal) return true;
				if (!seen.has(next)) {
					seen.add(next);
					queue.push(next);
				}
			}
		}
		return false;
	};
	return wf.edges.filter(
		(e) => e.max !== undefined && canReach(seed.to, e.from) && canReach(e.to, seed.from),
	);
}

interface ExtendEdgeEntry {
	edge: GraphEdge;
	delta: number;
}

function resolveExtendCyclesPlan(
	wf: GraphWorkflowRecord,
	extendCycles: number | Record<string, number>,
	loopBlockedByNode: ReadonlyMap<string, GraphEdge[]>,
): { ok: true; plan: ExtendEdgeEntry[] } | { ok: false; status: "blocked" | "error"; message: string } {
	const boundedEdges = wf.edges.filter((e) => e.max !== undefined);
	if (boundedEdges.length === 0) {
		return {
			ok: false,
			status: "blocked",
			message: `Refused: workflow "${wf.id}" has no max-bounded loop edges to extend.`,
		};
	}

	const validateDelta = (val: unknown, label: string): number | string => {
		if (typeof val !== "number" || !Number.isInteger(val) || val < 1 || val > MAX_LOOP_BOUND) {
			return `extendCycles ${label} must be an integer between 1 and ${MAX_LOOP_BOUND}.`;
		}
		return val;
	};

	const planByEdgeId = new Map<string, ExtendEdgeEntry>();

	if (typeof extendCycles === "number") {
		const delta = validateDelta(extendCycles, "value");
		if (typeof delta === "string") return { ok: false, status: "error", message: `Refused: ${delta}` };
		let targets: GraphEdge[] = [];
		if (wf.status === "blocked") {
			const seen = new Set<string>();
			for (const edges of loopBlockedByNode.values()) {
				for (const e of edges) {
					if (!seen.has(e.id)) {
						seen.add(e.id);
						targets.push(e);
					}
				}
			}
		} else {
			const exhausted = boundedEdges.filter((e) => {
				const st = ownEdgeStateOf(wf, e.id);
				const effMax = effectiveEdgeMax(e, st);
				return effMax !== undefined && (st?.runs ?? 0) >= effMax;
			});
			if (exhausted.length > 0) {
				targets = exhausted;
			} else if (boundedEdges.length === 1) {
				targets = [boundedEdges[0]!];
			} else {
				return {
					ok: false,
					status: "error",
					message: `Workflow "${wf.id}" has multiple bounded loop edges (${boundedEdges.map((e) => formatEdgeProgress(wf, e)).join(", ")}); specify extendCycles as a map { "from -> to": N }.`,
				};
			}
		}
		for (const edge of targets) planByEdgeId.set(edge.id, { edge, delta });
	} else if (extendCycles && typeof extendCycles === "object" && !Array.isArray(extendCycles)) {
		const entries = Object.entries(extendCycles);
		if (entries.length === 0) {
			return {
				ok: false,
				status: "error",
				message: 'Refused: extendCycles map must specify at least one edge (e.g. { "from -> to": 2 }).',
			};
		}
		for (const [rawKey, rawVal] of entries) {
			const delta = validateDelta(rawVal, `for "${rawKey}"`);
			if (typeof delta === "string") return { ok: false, status: "error", message: `Refused: ${delta}` };
			const parsed = parseExtendEdgeKey(rawKey);
			if (!parsed) {
				return {
					ok: false,
					status: "error",
					message: `Refused: invalid extendCycles edge key "${rawKey}" (expected "from -> to"). Bounded loop edges: ${boundedEdges.map((e) => formatEdgeProgress(wf, e)).join(", ")}.`,
				};
			}
			const matchedAny = wf.edges.filter(
				(e) => e.from === parsed.from && e.to === parsed.to && (parsed.when === undefined || e.when === parsed.when),
			);
			if (matchedAny.length === 0) {
				return {
					ok: false,
					status: "error",
					message: `Refused: edge "${rawKey}" not found in workflow "${wf.id}". Bounded loop edges: ${boundedEdges.map((e) => formatEdgeProgress(wf, e)).join(", ")}.`,
				};
			}
			const matchedBounded = matchedAny.filter((e) => e.max !== undefined);
			if (matchedBounded.length === 0) {
				const cycleBounds = findCycleBoundedEdges(wf, matchedAny[0]!);
				const hint =
					cycleBounds.length > 0
						? `the cycle bound is on ${cycleBounds.map((e) => formatEdgeProgress(wf, e)).join(", ")}.`
						: `bounded loop edges in "${wf.id}": ${boundedEdges.map((e) => formatEdgeProgress(wf, e)).join(", ")}.`;
				return {
					ok: false,
					status: "error",
					message: `Refused: edge "${parsed.from} -> ${parsed.to}" carries no max bound; ${hint}`,
				};
			}
			for (const edge of matchedBounded) {
				const prev = planByEdgeId.get(edge.id);
				const combined = (prev?.delta ?? 0) + delta;
				if (combined > MAX_LOOP_BOUND) {
					return {
						ok: false,
						status: "error",
						message: `Refused: extendCycles for "${edge.from} -> ${edge.to}" exceeds the single-call maximum of +${MAX_LOOP_BOUND}.`,
					};
				}
				planByEdgeId.set(edge.id, { edge, delta: combined });
			}
		}
	} else {
		return {
			ok: false,
			status: "error",
			message: `Refused: extendCycles must be an integer 1..${MAX_LOOP_BOUND} or a map { "from -> to": 1..${MAX_LOOP_BOUND} }.`,
		};
	}

	const plan = [...planByEdgeId.values()];
	for (const { edge, delta } of plan) {
		const st = ownEdgeStateOf(wf, edge.id);
		const currentEff = effectiveEdgeMax(edge, st)!;
		const nextEff = currentEff + delta;
		if (nextEff > MAX_TOTAL_LOOP_RUNS) {
			return {
				ok: false,
				status: "blocked",
				message: `Refused: extending "${edge.from} -> ${edge.to}" by +${delta} would reach ${nextEff} total loop runs (hard per-round ceiling is ${MAX_TOTAL_LOOP_RUNS}). Stop to redesign or start round #${wf.round + 1} via create_wf({ wfId: "${wf.id}", ... }).`,
			};
		}
	}

	if (wf.status === "blocked") {
		const uncovered: string[] = [];
		for (const [nodeId, edges] of loopBlockedByNode.entries()) {
			for (const e of edges) {
				const st = ownEdgeStateOf(wf, e.id);
				const runs = st?.runs ?? 0;
				const currentEff = effectiveEdgeMax(e, st)!;
				const granted = planByEdgeId.get(e.id)?.delta ?? 0;
				if (runs >= currentEff + granted) {
					uncovered.push(`node "${nodeId}" (${formatEdgeProgress(wf, e)})`);
				}
			}
		}
		if (uncovered.length > 0) {
			return {
				ok: false,
				status: "blocked",
				message: `Refused: extendCycles leaves loop-blocked edge(s) still exhausted: ${uncovered.join(", ")}. Extend every exhausted edge together so the workflow can resume cleanly.`,
			};
		}
	}

	return { ok: true, plan };
}

function extractBlockedFailReason(node: GraphNodeRecord): string | undefined {
	if (node.gateResults?.length) {
		const summary = formatGateSummary(node.gateResults);
		const failed = node.gateResults.find((r) => !r.ok);
		if (failed?.errorSnippet) return `${summary}\n${failed.errorSnippet}`;
		if (summary) return summary;
	}
	if (node.outputSummary?.trim()) return node.outputSummary.trim();
	if (node.blockReason) {
		const idx = node.blockReason.indexOf("): ");
		if (idx >= 0) {
			const tail = node.blockReason.slice(idx + 3).trim();
			if (tail) return tail;
		}
	}
	return undefined;
}

function checkBossNodeUpdateGate(
	host: RuntimeHost,
	team: Team,
	wf: GraphWorkflowRecord,
	node: GraphNodeRecord,
	override: boolean,
): string | undefined {
	const liveTarget =
		(node.taskId ? host.assignedTasks.get(node.taskId)?.target : undefined) ??
		node.assignedMember ??
		node.target;
	const blocked = liveTarget ? checkBossDirectCommandGate(team, liveTarget, "update_wf", override) : undefined;
	if (blocked) return blocked;
	const targetPool =
		(node.target?.trim() ? resolvePoolInScope(team, node.target, wf.ownerDepartment) : undefined) ??
		(liveTarget?.trim().toLowerCase().startsWith("pool:") ? poolBy(team, liveTarget) : undefined);
	if (targetPool) {
		return checkBossDirectPoolGate(team, targetPool, "update_wf", override);
	}
	return undefined;
}

function applyNodeContractPatch(
	cur: GraphNodeRecord,
	params: BossUpdateWfParams | MemberUpdateWfParams,
	parsedWriteScope: WriteScopeEntry[] | undefined,
	now: number,
): void {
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
	if (params.refs !== undefined) {
		const cleanedRefs = params.refs.map((r) => r.trim()).filter(Boolean);
		if (cleanedRefs.length > 0) cur.refs = cleanedRefs;
		else delete cur.refs;
	}
	cur.updatedAt = now;
}

interface ParsedUpdateWfTarget {
	raw: string;
	wfId: string;
	nodeId?: string;
}

function parseUpdateWfTargets(
	rawWfId: string | readonly string[],
	rawExplicitNodeId: string | undefined,
): { ok: true; targets: ParsedUpdateWfTarget[] } | { ok: false; message: string } {
	const explicitNodeId = rawExplicitNodeId?.trim() || undefined;
	const rawList: string[] = Array.isArray(rawWfId) ? [...rawWfId] : [rawWfId];
	if (Array.isArray(rawWfId) && rawList.length === 0) {
		return { ok: false, message: "update_wf wfId array must contain at least one non-empty wfId." };
	}

	const targets: ParsedUpdateWfTarget[] = [];
	const seenKeys = new Set<string>();
	const modesByWf = new Map<string, Set<"auto" | "explicit">>();

	for (const entry of rawList) {
		const trimmed = typeof entry === "string" ? entry.trim() : "";
		if (!trimmed) {
			return {
				ok: false,
				message: Array.isArray(rawWfId)
					? "Every wfId entry in update_wf must be a non-empty string."
					: "update_wf requires a non-empty wfId.",
			};
		}
		const parsed = parseWfNodeTarget(trimmed);
		const wfId = parsed?.wfId ?? trimmed;
		const inlineNodeId = parsed?.nodeId;
		if (inlineNodeId && explicitNodeId && inlineNodeId !== explicitNodeId) {
			return {
				ok: false,
				message: `Refused: target "${trimmed}" specifies node "${inlineNodeId}" which conflicts with nodeId="${explicitNodeId}".`,
			};
		}
		const effectiveNodeId = inlineNodeId ?? explicitNodeId;
		const dedupeKey = `${wfId}\0${effectiveNodeId ?? ""}`;
		if (seenKeys.has(dedupeKey)) {
			return { ok: false, message: `Refused: duplicate target "${trimmed}" in update_wf.` };
		}
		seenKeys.add(dedupeKey);

		const mode: "auto" | "explicit" = effectiveNodeId ? "explicit" : "auto";
		let modes = modesByWf.get(wfId);
		if (!modes) {
			modes = new Set();
			modesByWf.set(wfId, modes);
		}
		modes.add(mode);
		if (modes.size > 1) {
			return {
				ok: false,
				message: `Refused: ambiguous targets for workflow "${wfId}" (cannot mix implicit wfId with explicit node target).`,
			};
		}

		targets.push({
			raw: trimmed,
			wfId,
			...(effectiveNodeId ? { nodeId: effectiveNodeId } : {}),
		});
	}
	return { ok: true, targets };
}

type SingleUpdateWfParams = Omit<BossUpdateWfParams | MemberUpdateWfParams, "wfId"> & {
	wfId: string;
	overrideManager?: boolean;
};

function edgeSemanticKey(edge: Pick<GraphEdge, "from" | "to" | "when">): string {
	return `${edge.from}\0${edge.to}\0${edge.when}`;
}

function formatGraphEdgeLabel(
	edge: Pick<GraphEdge, "from" | "to" | "when" | "max" | "pipe" | "ref">,
	fromNode?: Pick<GraphNodeRecord, "kind" | "readOnly">,
): string {
	const src = edge.ref ? `${edge.from}/${edge.ref}` : edge.from;
	const mods: string[] = [];
	if (edge.when !== "always" || isVerdictNode(fromNode)) mods.push(edge.when);
	if (edge.max !== undefined) mods.push(`max=${edge.max}`);
	if (edge.pipe) mods.push(`pipe=${edge.pipe}`);
	return mods.length > 0 ? `${src} -> ${edge.to} (${mods.join(", ")})` : `${src} -> ${edge.to}`;
}

interface InFlightGraphTransitionPlan {
	mergedNodes: Record<string, GraphNodeRecord>;
	nextEdgeStates: Record<string, GraphEdgeState>;
	nextPendingLoopReentries?: Record<string, GraphPendingLoopReentry>;
	addedEdges: string[];
	removedEdges: string[];
	hasStructuralDiff: boolean;
}

function planInFlightGraphTransition(
	liveWf: GraphWorkflowRecord,
	compiled: CompiledComponent,
	touched: {
		addedNodes: readonly string[];
		updatedNodes: readonly string[];
		removedNodes: readonly string[];
	},
): { ok: true; plan: InFlightGraphTransitionPlan } | { ok: false; status: "blocked" | "error"; message: string } {
	// 1) Re-check node mutability against the live workflow state (protects against races with concurrent step completion).
	for (const id of touched.removedNodes) {
		const cur = ownNode(liveWf, id);
		if (!cur) {
			return { ok: false, status: "blocked", message: `Node "${id}" no longer exists on workflow "${liveWf.id}"; refresh with get_wf.` };
		}
		if (cur.state !== "waiting") {
			return {
				ok: false,
				status: "blocked",
				message: `Refused: cannot remove node "${id}" because its live state is "${cur.state}" (only waiting nodes can be removed).`,
			};
		}
	}
	for (const id of touched.updatedNodes) {
		const cur = ownNode(liveWf, id);
		if (!cur) {
			return { ok: false, status: "blocked", message: `Node "${id}" no longer exists on workflow "${liveWf.id}"; refresh with get_wf.` };
		}
		if (cur.state !== "waiting") {
			return {
				ok: false,
				status: "blocked",
				message: `Refused: cannot modify node "${id}" in graph edit because its live state is "${cur.state}" (completed/blocked nodes are immutable; use single-node update_wf({ wfId: "${liveWf.id}", nodeId: "${id}", ... }) for running nodes).`,
			};
		}
	}
	for (const id of touched.addedNodes) {
		if (ownNode(liveWf, id)) {
			return { ok: false, status: "blocked", message: `Node "${id}" already exists on workflow "${liveWf.id}"; refresh with get_wf.` };
		}
	}

	const oldEdgeByKey = new Map<string, { edge: GraphEdge; state: GraphEdgeState }>();
	for (const edge of liveWf.edges) {
		oldEdgeByKey.set(edgeSemanticKey(edge), {
			edge,
			state: ownEdgeStateOf(liveWf, edge.id) ?? { token: "none", runs: 0 },
		});
	}
	const newEdgeByKey = new Map<string, GraphEdge>();
	for (const edge of compiled.edges) {
		newEdgeByKey.set(edgeSemanticKey(edge), edge);
	}

	// 2) Protect running nodes from retroactive verdict-requirement flips.
	const nextWfView = {
		nodeOrder: compiled.nodeOrder,
		edges: compiled.edges,
		worktreeId: liveWf.worktreeId,
	};
	for (const id of liveWf.nodeOrder) {
		const cur = ownNode(liveWf, id);
		if (!cur || cur.state !== "running") continue;
		if (!nodeRequiresExplicitVerdict(liveWf, cur) && nodeRequiresExplicitVerdict(nextWfView, cur)) {
			return {
				ok: false,
				status: "blocked",
				message: `Refused: changing outgoing edges of running node "${cur.id}" would retroactively require an explicit verdict after it already started.`,
			};
		}
	}

	// 3) Migrate existing edge states by semantic key (tracking old->new edge IDs for node metadata remap)
	// and validate/initialize newly added edges. Previously fired/traversed edges may be removed or rewired
	// by the workflow owner (e.g. modifying a join/summary path after a loop iteration) as long as the graph
	// remains a single connected component and running/completed node immutability holds.
	const nextEdgeStates = Object.create(null) as Record<string, GraphEdgeState>;
	const oldEdgeIdToNewEdgeId = new Map<string, string>();
	const addedEdges: string[] = [];
	let edgeMetaChanged = false;

	for (const newEdge of compiled.edges) {
		const key = edgeSemanticKey(newEdge);
		const prev = oldEdgeByKey.get(key);
		if (prev) {
			oldEdgeIdToNewEdgeId.set(prev.edge.id, newEdge.id);
			const effMax = effectiveEdgeMax(newEdge, prev.state);
			if (effMax !== undefined && prev.state.runs > effMax) {
				const extraNote = (prev.state.extraMax ?? 0) > 0 ? ` (base ${newEdge.max} + ${prev.state.extraMax} extended)` : "";
				return {
					ok: false,
					status: "blocked",
					message: `Refused: edge "${formatGraphEdgeLabel(newEdge)}" already ran ${prev.state.runs} time(s), exceeding effective max=${effMax}${extraNote}.`,
				};
			}
			if (
				prev.edge.max !== newEdge.max ||
				prev.edge.pipe !== newEdge.pipe ||
				prev.edge.ref !== newEdge.ref ||
				prev.edge.back !== newEdge.back
			) {
				edgeMetaChanged = true;
			}
			nextEdgeStates[newEdge.id] = { ...prev.state };
			continue;
		}

		addedEdges.push(formatGraphEdgeLabel(newEdge));
		const fromNode = ownNode(liveWf, newEdge.from);
		const toNode = ownNode(liveWf, newEdge.to);

		if (newEdge.back) {
			if (fromNode && fromNode.state !== "waiting" && fromNode.state !== "running") {
				return {
					ok: false,
					status: "blocked",
					message: `Refused: cannot add back-edge "${formatGraphEdgeLabel(newEdge)}" from already-finished node "${fromNode.id}" (${fromNode.state}).`,
				};
			}
			nextEdgeStates[newEdge.id] = { token: "none", runs: 0 };
			continue;
		}

		if (toNode && toNode.state !== "waiting") {
			return {
				ok: false,
				status: "blocked",
				message: `Refused: cannot add forward incoming edge "${formatGraphEdgeLabel(newEdge)}" to non-waiting node "${toNode.id}" (${toNode.state}).`,
			};
		}

		if (fromNode) {
			if (fromNode.state === "done" || fromNode.state === "passed" || fromNode.state === "failed") {
				const effectiveVerdict =
					fromNode.verdict ??
					(fromNode.state === "passed" ? "pass" : fromNode.state === "failed" ? "fail" : undefined);
				const matched = edgeMatchesOutcome(newEdge, { kind: fromNode.kind, verdict: effectiveVerdict });
				nextEdgeStates[newEdge.id] = matched ? { token: "fired", runs: 1 } : { token: "skipped", runs: 0 };
			} else if (fromNode.state === "skipped" || fromNode.state === "cancelled") {
				nextEdgeStates[newEdge.id] = { token: "skipped", runs: 0 };
			} else {
				nextEdgeStates[newEdge.id] = { token: "none", runs: 0 };
			}
		} else {
			nextEdgeStates[newEdge.id] = { token: "none", runs: 0 };
		}
	}

	const removedEdges: string[] = [];
	for (const [key, { edge }] of oldEdgeByKey) {
		if (!newEdgeByKey.has(key)) {
			removedEdges.push(formatGraphEdgeLabel(edge));
		}
	}

	// 4) Build merged node map preserving untouched runtime node records while remapping/clearing edge-ID pointers.
	const touchedSet = new Set([...touched.addedNodes, ...touched.updatedNodes]);
	const mergedNodes = Object.create(null) as Record<string, GraphNodeRecord>;
	for (const id of compiled.nodeOrder) {
		if (touchedSet.has(id)) {
			mergedNodes[id] = { ...compiled.nodes[id]! };
		} else {
			const existing = ownNode(liveWf, id);
			if (!existing) {
				mergedNodes[id] = { ...compiled.nodes[id]! };
			} else {
				const clonedNode: GraphNodeRecord = { ...existing };
				if (clonedNode.enteredVia) {
					const remapped = oldEdgeIdToNewEdgeId.get(clonedNode.enteredVia);
					if (remapped) clonedNode.enteredVia = remapped;
					else delete clonedNode.enteredVia;
				}
				if (clonedNode.enteredViaEdges?.length) {
					const remapped = clonedNode.enteredViaEdges
						.map((oldId) => oldEdgeIdToNewEdgeId.get(oldId))
						.filter((newId): newId is string => Boolean(newId));
					if (remapped.length > 0) clonedNode.enteredViaEdges = remapped;
					else delete clonedNode.enteredViaEdges;
				}
				if (clonedNode.blockedLoopEdges?.length) {
					const remapped = clonedNode.blockedLoopEdges
						.map((oldId) => oldEdgeIdToNewEdgeId.get(oldId))
						.filter((newId): newId is string => Boolean(newId));
					if (remapped.length > 0) clonedNode.blockedLoopEdges = remapped;
					else delete clonedNode.blockedLoopEdges;
				}
				mergedNodes[id] = clonedNode;
			}
		}
	}

	let nextPendingLoopReentries: Record<string, GraphPendingLoopReentry> | undefined;
	if (liveWf.pendingLoopReentries) {
		const newEdgeById = new Map(compiled.edges.map((e) => [e.id, e]));
		const remapped = Object.create(null) as Record<string, GraphPendingLoopReentry>;
		let hasPending = false;
		for (const [targetId, bucket] of Object.entries(liveWf.pendingLoopReentries)) {
			if (!Object.hasOwn(liveWf.pendingLoopReentries, targetId) || !bucket || !Object.hasOwn(mergedNodes, targetId)) {
				continue;
			}
			const entries: GraphPendingLoopEntry[] = [];
			for (const entry of bucket.entries) {
				const newEdgeId = oldEdgeIdToNewEdgeId.get(entry.edgeId);
				const newEdge = newEdgeId ? newEdgeById.get(newEdgeId) : undefined;
				if (!newEdge || !newEdge.back || newEdge.to !== targetId || !Object.hasOwn(mergedNodes, entry.fromNodeId)) {
					continue;
				}
				entries.push({ ...entry, edgeId: newEdge.id });
			}
			if (entries.length > 0) {
				remapped[targetId] = { targetNodeId: targetId, entries, sinceAt: bucket.sinceAt };
				hasPending = true;
			}
		}
		if (hasPending) nextPendingLoopReentries = remapped;
	}

	const outputChanged =
		liveWf.outputNodes.length !== compiled.outputNodes.length ||
		liveWf.outputNodes.some((id, idx) => compiled.outputNodes[idx] !== id);
	const hasStructuralDiff =
		touched.addedNodes.length > 0 ||
		touched.updatedNodes.length > 0 ||
		touched.removedNodes.length > 0 ||
		addedEdges.length > 0 ||
		removedEdges.length > 0 ||
		edgeMetaChanged ||
		outputChanged;

	return {
		ok: true,
		plan: {
			mergedNodes,
			nextEdgeStates,
			...(nextPendingLoopReentries ? { nextPendingLoopReentries } : {}),
			addedEdges,
			removedEdges,
			hasStructuralDiff,
		},
	};
}

function summarizeTopologyDiff(parts: {
	addedNodes: readonly string[];
	updatedNodes: readonly string[];
	removedNodes: readonly string[];
	addedEdges: readonly string[];
	removedEdges: readonly string[];
}): string {
	const chunks: string[] = [];
	if (parts.addedNodes.length > 0) chunks.push(`+nodes(${parts.addedNodes.join(", ")})`);
	if (parts.updatedNodes.length > 0) chunks.push(`~nodes(${parts.updatedNodes.join(", ")})`);
	if (parts.removedNodes.length > 0) chunks.push(`-nodes(${parts.removedNodes.join(", ")})`);
	if (parts.addedEdges.length > 0) chunks.push(`+${parts.addedEdges.length} edge${parts.addedEdges.length === 1 ? "" : "s"}`);
	if (parts.removedEdges.length > 0) chunks.push(`-${parts.removedEdges.length} edge${parts.removedEdges.length === 1 ? "" : "s"}`);
	return chunks.join(" · ") || "output/edges updated";
}

async function applyInFlightGraphPatchForHost(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	actor: string,
	params: SingleUpdateWfParams,
	options?: { actorGeneration?: number },
): Promise<UpdateWfResult> {
	const team = host.reload();
	const scope = resolveActorScope(team, actor);
	if (!scope.ok) return { ok: false, status: "blocked", message: scope.message };
	const staleActor = staleWorkflowActor(host, actor, options?.actorGeneration);
	if (staleActor) return { ok: false, status: "blocked", message: staleActor };
	host.reloadAssignedTasks();

	const cleanId = params.wfId.trim();
	const forbiddenMixed: string[] = [];
	if (params.nodeId !== undefined) forbiddenMixed.push("nodeId");
	if (params.title !== undefined) forbiddenMixed.push("title");
	if (params.goal !== undefined) forbiddenMixed.push("goal");
	if (params.files !== undefined) forbiddenMixed.push("files");
	if (params.writeScope !== undefined) forbiddenMixed.push("writeScope");
	if (params.context !== undefined) forbiddenMixed.push("context");
	if (params.refs !== undefined) forbiddenMixed.push("refs");
	if (params.extendCycles !== undefined) forbiddenMixed.push("extendCycles");
	if (forbiddenMixed.length > 0) {
		return {
			ok: false,
			status: "error",
			wfId: cleanId,
			message: `Refused: in-flight graph edits (nodes/edges/output/preview) cannot be combined with single-node fields (${forbiddenMixed.join(", ")}).`,
		};
	}
	if (params.nodes === undefined && params.edges === undefined && params.output === undefined) {
		return {
			ok: false,
			status: "error",
			wfId: cleanId,
			message: "Refused: in-flight graph preview requires at least one of nodes, edges, or output.",
		};
	}
	if (host.isPaused && params.preview !== true) {
		return {
			ok: false,
			status: "blocked",
			code: "PAUSED",
			wfId: cleanId,
			message: "The team is paused; call resume (or /steward resume) before editing a running workflow graph.",
		};
	}

	const rootRow = host.assignedTasks.get(cleanId);
	if (rootRow && rootRow.target === "boss") {
		return {
			ok: false,
			status: "error",
			wfId: cleanId,
			message: "Refused: in-flight graph edits only apply to workflow graphs, not the boss root objective.",
		};
	}

	const wf = ownWorkflow(readWorkflowLedger(host.paths), cleanId);
	if (!wf) {
		return { ok: false, status: "error", message: `${WF_NOT_FOUND_PREFIX} "${cleanId}".` };
	}
	const actorReadScope = computeActorReadScope(team, actor, actor === "boss" ? "boss" : findMember(team, actor)?.role);
	if (!actorReadScope.canOwnWorkflow(wf)) {
		return { ok: false, status: "blocked", message: `Refused: workflow "${cleanId}" belongs to ${wf.owner}.` };
	}
	if (wf.status !== "running") {
		return {
			ok: false,
			status: "blocked",
			wfId: cleanId,
			message: `Refused: workflow "${cleanId}" is "${wf.status}" (not running). To reshape a returned/blocked workflow for round #${wf.round + 1}, call create_wf({ wfId: "${cleanId}", ... }).`,
		};
	}

	// Build merged static node inputs: untouched nodes keep their original static definitions;
	// touched nodes (added / updated waiting nodes) are validated & canonicalized in-scope.
	const baseDef = cloneLiveWorkflowDefinitionNodes(wf);
	const mergedNodeInputs: Record<string, GraphNodeInput> = Object.create(null);
	for (const [nid, def] of Object.entries(baseDef.nodes)) {
		mergedNodeInputs[nid] = { ...def };
	}
	const addedNodes: string[] = [];
	const updatedNodes: string[] = [];
	const removedNodes: string[] = [];

	if (params.nodes !== undefined) {
		for (const [rawId, patch] of Object.entries(params.nodes)) {
			if (!Object.hasOwn(params.nodes, rawId)) continue;
			let id: string;
			try {
				id = validateNodeId(rawId);
			} catch (error) {
				return { ok: false, status: "error", wfId: cleanId, message: `Refused: ${(error as Error).message}` };
			}
			const existing = ownNode(wf, id);
			if (patch === null) {
				if (!existing) {
					return { ok: false, status: "error", wfId: cleanId, message: `Node "${id}" not found in workflow "${cleanId}".` };
				}
				if (existing.state !== "waiting") {
					return {
						ok: false,
						status: "blocked",
						wfId: cleanId,
						message: `Refused: cannot remove node "${id}" because its state is "${existing.state}" (only waiting nodes can be removed).`,
					};
				}
				delete mergedNodeInputs[id];
				removedNodes.push(id);
				continue;
			}
			if (existing) {
				if (existing.state !== "waiting") {
					return {
						ok: false,
						status: "blocked",
						wfId: cleanId,
						message: `Refused: cannot modify node "${id}" in graph edit because its state is "${existing.state}" (completed/blocked nodes are immutable; use single-node update_wf({ wfId: "${cleanId}", nodeId: "${id}", ... }) for running nodes).`,
					};
				}
				const switchesKind =
					(patch.run !== undefined && existing.kind === "agent") ||
					(patch.target !== undefined && existing.kind === "run");
				if (switchesKind) {
					mergedNodeInputs[id] = { ...(patch as GraphNodeInput) };
				} else {
					const mergedSingle = mergePartialWorkflowNodes(
						{ [id]: baseDef.nodes[id]! },
						{ [id]: patch as GraphNodeInput },
					);
					mergedNodeInputs[id] = mergedSingle[id]!;
				}
				updatedNodes.push(id);
			} else {
				mergedNodeInputs[id] = { ...(patch as GraphNodeInput) };
				addedNodes.push(id);
			}
		}
	}

	if (Object.keys(mergedNodeInputs).length === 0) {
		return { ok: false, status: "error", wfId: cleanId, message: "Refused: workflow must retain at least one node." };
	}

	// Canonicalize and authorize ONLY newly added / modified waiting nodes so historical nodes whose temporary
	// member already auto-released or paused never block editing future steps.
	const touchedIds = [...addedNodes, ...updatedNodes];
	const touchedInputs: Record<string, GraphNodeInput> = Object.create(null);
	for (const id of touchedIds) touchedInputs[id] = mergedNodeInputs[id]!;

	const override = actor === "boss" && params.overrideManager === true;
	const canon = canonicalizeNodes(team, actor, wf.ownerDepartment, touchedInputs, override);
	if (!canon.ok) {
		return { ok: false, status: "blocked", wfId: cleanId, message: `Refused: ${canon.message}` };
	}

	const combinedInputs: Record<string, GraphNodeInput> = Object.create(null);
	const readOnlyTargets = new Set<string>(canon.readOnlyTargets);
	for (const [id, def] of Object.entries(mergedNodeInputs)) {
		if (Object.hasOwn(canon.nodes, id)) {
			combinedInputs[id] = canon.nodes[id]!;
		} else {
			combinedInputs[id] = def;
			const orig = ownNode(wf, id);
			if (orig?.readOnly === true && orig.target) readOnlyTargets.add(orig.target);
		}
	}

	const effectiveEdges = params.edges !== undefined ? params.edges : baseDef.edges;
	const effectiveOutput =
		params.output !== undefined
			? Array.isArray(params.output)
				? params.output
				: [params.output]
			: params.edges === undefined && addedNodes.length === 0 && removedNodes.length === 0
				? baseDef.output
				: undefined;

	const now = Date.now();
	const wfHistoryMap = buildWfHistoryMap(host);
	const taskHistoryMap = buildTaskHistoryMap(host);

	let compiled: CompiledComponent;
	try {
		const components = compileWorkflowComponents(
			{
				nodes: combinedInputs,
				...(effectiveEdges ? { edges: effectiveEdges } : {}),
				...(effectiveOutput ? { output: effectiveOutput } : {}),
			},
			{
				now,
				isReadOnlyTarget: (t) => readOnlyTargets.has(t),
				resolveExternalWf: externalWfResolver(host, wfHistoryMap, taskHistoryMap),
			},
		);
		if (components.length !== 1) {
			return {
				ok: false,
				status: "error",
				wfId: cleanId,
				message: `Refused: in-flight graph edits must keep the workflow as a single connected component (got ${components.length} disconnected components: ${components.map((c) => c.nodeOrder.join("+")).join(", ")}).`,
			};
		}
		compiled = components[0]!;
	} catch (error) {
		return { ok: false, status: "error", wfId: cleanId, message: `Refused: ${(error as Error).message}` };
	}

	// Enforce run-node execution guards & worktree isolation red lines on newly added/modified nodes.
	const touchedCompiledNodes: Record<string, GraphNodeRecord> = Object.create(null);
	for (const id of touchedIds) touchedCompiledNodes[id] = compiled.nodes[id]!;
	const runGuard = validateNonBossRunNodes(
		host,
		wf.owner,
		wf.ownerDepartment,
		wf.id,
		touchedCompiledNodes,
	);
	if (!runGuard.ok) {
		return { ok: false, status: "blocked", wfId: cleanId, message: runGuard.message };
	}
	for (const id of touchedIds) {
		const n = compiled.nodes[id]!;
		if (!wf.worktreeId && isWriteNode(n)) {
			return {
				ok: false,
				status: "blocked",
				wfId: cleanId,
				message: `Refused: workflow "${cleanId}" has no isolated pipeline worktree (read-only/non-isolated); cannot add write node "${id}" in-flight. Launch a separate write workflow via create_wf.`,
			};
		}
		if (wf.worktreeId && isWriteNode(n) && n.isolate === false) {
			return {
				ok: false,
				status: "blocked",
				wfId: cleanId,
				message: `Refused: workflow "${cleanId}" already owns pipeline worktree "${wf.worktreeId}"; omit isolate (or keep isolate: true) on write node "${id}".`,
			};
		}
	}

	// Validate cross-workflow `refs` on newly added / modified nodes.
	{
		const liveLedgerForRefs = readWorkflowLedger(host.paths);
		const refRole = actor === "boss" ? "boss" : findMember(team, actor)?.role;
		const refScope = computeActorReadScope(team, actor, refRole);
		for (const id of touchedIds) {
			const n = compiled.nodes[id];
			if (!n?.refs?.length) continue;
			const checkedRefs = resolveWorkflowRefsBlock({
				refs: n.refs,
				liveWorkflows: liveLedgerForRefs.workflows,
				wfHistoryMap,
				canViewLiveWorkflow: (targetWf) => refScope.canViewWorkflow(targetWf),
				canViewArchivedWorkflow: (targetHist) => refScope.canViewArchivedWorkflow(targetHist),
				codenameOf: (m) => host.codenameOf(m),
				projectRoot: host.paths.projectRoot,
				membersDir: host.paths.members,
			});
			if (!checkedRefs.ok) {
				return { ok: false, status: "error", wfId: cleanId, message: `Refused: node "${id}": ${checkedRefs.error}` };
			}
		}
	}

	const touchedInfo = { addedNodes, updatedNodes, removedNodes };
	const prePlan = planInFlightGraphTransition(wf, compiled, touchedInfo);
	if (!prePlan.ok) {
		return { ok: false, status: prePlan.status, wfId: cleanId, message: prePlan.message };
	}
	if (!prePlan.plan.hasStructuralDiff) {
		return {
			ok: true,
			wfId: cleanId,
			message: `No topology changes on ${cleanId} (v${wf.topologyVersion ?? 1}).`,
		};
	}

	const nextVersion = (wf.topologyVersion ?? 1) + 1;
	const diffSummary = summarizeTopologyDiff({
		...touchedInfo,
		addedEdges: prePlan.plan.addedEdges,
		removedEdges: prePlan.plan.removedEdges,
	});

	if (params.preview === true) {
		const previewWf: GraphWorkflowRecord = {
			...wf,
			topologyVersion: nextVersion,
			nodes: prePlan.plan.mergedNodes,
			nodeOrder: [...compiled.nodeOrder],
			entryNodes: [...compiled.entryNodes],
			outputNodes: [...compiled.outputNodes],
			edges: compiled.edges.map((e) => ({ ...e })),
			edgeStates: prePlan.plan.nextEdgeStates,
			isSingleShortcut: false,
		};
		return {
			ok: true,
			wfId: cleanId,
			message: `[PREVIEW] ${cleanId} topology v${nextVersion} (${diffSummary}) · Side effects: none\n${renderGraph(host, previewWf)}`,
		};
	}

	// Single-lock CAS: re-verify live workflow state inside the lock, apply topology revision, and advance cleanly.
	const ctx: EngineCtx = { host, wfHistoryMap, taskHistoryMap, now };
	const fx = newEffects();
	const casResult = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		if (options?.actorGeneration !== undefined) {
			const liveGeneration = verifyActorGeneration(host.reload(), actor, options.actorGeneration);
			if (!liveGeneration.ok) {
				return {
					ok: false as const,
					status: "blocked" as const,
					message: liveGeneration.reason ?? "Refused: the member session belongs to a previous generation",
				};
			}
		}
		const liveWf = ownWorkflow(ledger, cleanId);
		if (!liveWf || liveWf.status !== "running") {
			return {
				ok: false as const,
				status: "blocked" as const,
				message: `Workflow "${cleanId}" changed state concurrently; refresh with get_wf.`,
			};
		}
		const livePlan = planInFlightGraphTransition(liveWf, compiled, touchedInfo);
		if (!livePlan.ok) return livePlan;

		const ver = (liveWf.topologyVersion ?? 1) + 1;
		liveWf.nodes = livePlan.plan.mergedNodes;
		liveWf.nodeOrder = [...compiled.nodeOrder];
		liveWf.entryNodes = [...compiled.entryNodes];
		liveWf.outputNodes = [...compiled.outputNodes];
		liveWf.edges = compiled.edges.map((e) => ({ ...e }));
		liveWf.edgeStates = livePlan.plan.nextEdgeStates;
		if (livePlan.plan.nextPendingLoopReentries) {
			liveWf.pendingLoopReentries = livePlan.plan.nextPendingLoopReentries;
		} else {
			delete liveWf.pendingLoopReentries;
		}
		liveWf.edgeSeq = Math.max(liveWf.edgeSeq, compiled.edges.length);
		liveWf.isSingleShortcut = false;
		liveWf.topologyVersion = ver;
		const revEntry: GraphTopologyRevision = {
			version: ver,
			at: now,
			actor,
			...(addedNodes.length > 0 ? { addedNodes: [...addedNodes] } : {}),
			...(updatedNodes.length > 0 ? { updatedNodes: [...updatedNodes] } : {}),
			...(removedNodes.length > 0 ? { removedNodes: [...removedNodes] } : {}),
			...(livePlan.plan.addedEdges.length > 0 ? { addedEdges: [...livePlan.plan.addedEdges] } : {}),
			...(livePlan.plan.removedEdges.length > 0 ? { removedEdges: [...livePlan.plan.removedEdges] } : {}),
		};
		const prevHist = liveWf.topologyHistory ? [...liveWf.topologyHistory] : [];
		prevHist.push(revEntry);
		liveWf.topologyHistory = prevHist.length > MAX_TOPOLOGY_HISTORY ? prevHist.slice(-MAX_TOPOLOGY_HISTORY) : prevHist;
		liveWf.updatedAt = now;

		advanceInLock(ctx, liveWf, fx, true);
		markDirty();
		return {
			ok: true as const,
			version: ver,
			summary: summarizeTopologyDiff({
				...touchedInfo,
				addedEdges: livePlan.plan.addedEdges,
				removedEdges: livePlan.plan.removedEdges,
			}),
		};
	});

	if (!casResult.ok) {
		return { ok: false, status: casResult.status, wfId: cleanId, message: casResult.message };
	}

	const fxOut = await executeEffects(host, hooks, cleanId, fx, {
		inline: true,
		actor,
		...(options?.actorGeneration !== undefined ? { actorGeneration: options.actorGeneration } : {}),
	});
	const afterSnap = ownWorkflow(readWorkflowLedger(host.paths), cleanId);
	const header = `Patched ${cleanId} topology (v${casResult.version}: ${casResult.summary}):`;
	const body = afterSnap ? renderGraph(host, afterSnap) : "";
	return {
		ok: true,
		wfId: cleanId,
		...(fxOut.warnings.length ? { warnings: fxOut.warnings } : {}),
		...(fxOut.parallelNotes.length ? { parallelNotes: fxOut.parallelNotes } : {}),
		message: [header, body, ...fxOut.notes].filter(Boolean).join("\n"),
	};
}

/** Unified `update_wf`: amend running workflow node(s) (or Boss root) in-flight, edit future graph topology, or extend bounded loop budgets (auto-resuming loop-blocked workflows). */
export async function updateWfForHost(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	actor: string,
	params: BossUpdateWfParams | MemberUpdateWfParams,
	options?: { actorGeneration?: number },
): Promise<UpdateWfResult> {
	const parsedTargets = parseUpdateWfTargets(params.wfId, params.nodeId);
	if (!parsedTargets.ok) {
		return { ok: false, status: "error", message: parsedTargets.message };
	}
	const { targets } = parsedTargets;

	const hasGraphEdit =
		params.nodes !== undefined ||
		params.edges !== undefined ||
		params.output !== undefined ||
		params.preview === true;

	if (hasGraphEdit) {
		if (targets.length !== 1 || targets[0]!.nodeId !== undefined) {
			return {
				ok: false,
				status: "error",
				message: "Refused: in-flight graph edits (nodes/edges/output/preview) require a single whole wfId (not an array or wfId/nodeId).",
			};
		}
		return applyInFlightGraphPatchForHost(
			host,
			hooks,
			actor,
			{
				...params,
				wfId: targets[0]!.wfId,
			},
			options,
		);
	}

	if (targets.length === 1) {
		const single = targets[0]!;
		return updateSingleWfForHost(
			host,
			hooks,
			actor,
			{
				...params,
				wfId: single.wfId,
				...(single.nodeId ? { nodeId: single.nodeId } : {}),
			},
			options,
		);
	}

	// Fast-fail shared input & actor checks before running the batch loop.
	const initialTeam = host.reload();
	const initialScope = resolveActorScope(initialTeam, actor);
	if (!initialScope.ok) return { ok: false, status: "blocked", message: initialScope.message };
	const initialStale = staleWorkflowActor(host, actor, options?.actorGeneration);
	if (initialStale) return { ok: false, status: "blocked", message: initialStale };

	let parsedWriteScope: WriteScopeEntry[] | undefined;
	try {
		parsedWriteScope = parseWriteScopeShorthand(params.writeScope);
	} catch (error) {
		return { ok: false, status: "error", message: `update_wf failed: ${(error as Error).message}` };
	}
	if (params.goal !== undefined && !params.goal.trim()) {
		return { ok: false, status: "error", message: "update_wf goal must be a non-empty string." };
	}

	let renderedRefsBlock: string | undefined;
	if (params.refs !== undefined) {
		const cleanedRefs = params.refs.map((r) => r.trim()).filter(Boolean);
		if (cleanedRefs.length > 0) {
			const refRole = actor === "boss" ? "boss" : findMember(initialTeam, actor)?.role;
			const refScope = computeActorReadScope(initialTeam, actor, refRole);
			const checked = resolveWorkflowRefsBlock({
				refs: cleanedRefs,
				liveWorkflows: readWorkflowLedger(host.paths).workflows,
				wfHistoryMap: buildWfHistoryMap(host),
				canViewLiveWorkflow: (targetWf) => refScope.canViewWorkflow(targetWf),
				canViewArchivedWorkflow: (targetHist) => refScope.canViewArchivedWorkflow(targetHist),
				codenameOf: (m) => host.codenameOf(m),
				projectRoot: host.paths.projectRoot,
				membersDir: host.paths.members,
			});
			if (!checked.ok) {
				return { ok: false, status: "error", message: `Refused: ${checked.error}` };
			}
			renderedRefsBlock = checked.block;
		}
	}

	const results: UpdateWfItemResult[] = [];
	const warningsSet = new Set<string>();
	const parallelNotesSet = new Set<string>();

	for (const target of targets) {
		const itemRes = await updateSingleWfForHost(
			host,
			hooks,
			actor,
			{
				...params,
				wfId: target.wfId,
				...(target.nodeId ? { nodeId: target.nodeId } : {}),
			},
			options,
			{
				parsedWriteScope,
				renderedRefsBlock,
				refsAlreadyValidated: true,
			},
		);
		results.push({
			wfId: target.wfId,
			...(itemRes.nodeId ?? target.nodeId ? { nodeId: itemRes.nodeId ?? target.nodeId } : {}),
			...(itemRes.taskId ? { taskId: itemRes.taskId } : {}),
			...(itemRes.target ? { target: itemRes.target } : {}),
			...(itemRes.codename ? { codename: itemRes.codename } : {}),
			ok: itemRes.ok,
			...(itemRes.status ? { status: itemRes.status } : {}),
			...(itemRes.code ? { code: itemRes.code } : {}),
			message: itemRes.message,
		});
		for (const w of itemRes.warnings ?? []) warningsSet.add(w);
		for (const p of itemRes.parallelNotes ?? []) parallelNotesSet.add(p);
	}

	const succeeded = results.filter((r) => r.ok).length;
	const failed = results.length - succeeded;
	const failedItems = results.filter((r) => !r.ok);
	const batchStatus: "blocked" | "error" | undefined =
		failed === 0
			? undefined
			: failedItems.every((r) => r.status === "blocked")
				? "blocked"
				: "error";
	const batchCode: "PAUSED" | undefined = failedItems.some((r) => r.code === "PAUSED") ? "PAUSED" : undefined;
	const lines = results.map((r) => {
		const label = r.nodeId ? `${r.wfId}/${r.nodeId}` : r.wfId;
		return `- ${label}: ${r.ok ? "ok" : "FAILED"} — ${r.message}`;
	});
	const message = `update_wf: ${succeeded}/${results.length} succeeded${failed > 0 ? `, ${failed} failed` : ""}:\n${lines.join("\n")}`;

	return {
		ok: failed === 0,
		...(batchStatus ? { status: batchStatus } : {}),
		...(batchCode ? { code: batchCode } : {}),
		...(warningsSet.size > 0 ? { warnings: [...warningsSet] } : {}),
		...(parallelNotesSet.size > 0 ? { parallelNotes: [...parallelNotesSet] } : {}),
		results,
		succeeded,
		failed,
		message,
	};
}

async function updateSingleWfForHost(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	actor: string,
	params: SingleUpdateWfParams,
	options?: { actorGeneration?: number },
	precomputed?: {
		parsedWriteScope?: WriteScopeEntry[];
		renderedRefsBlock?: string;
		refsAlreadyValidated?: boolean;
	},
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
	if (precomputed) {
		parsedWriteScope = precomputed.parsedWriteScope;
	} else {
		try {
			parsedWriteScope = parseWriteScopeShorthand(params.writeScope);
		} catch (error) {
			return { ok: false, status: "error", message: `update_wf failed: ${(error as Error).message}` };
		}
	}
	if (params.goal !== undefined && !params.goal.trim()) {
		return { ok: false, status: "error", message: "update_wf goal must be a non-empty string." };
	}

	const hasContractPatch =
		params.title !== undefined ||
		params.goal !== undefined ||
		params.files !== undefined ||
		parsedWriteScope !== undefined ||
		params.context !== undefined ||
		params.refs !== undefined;
	const hasExtendCycles = params.extendCycles !== undefined;
	let renderedRefsBlock: string | undefined = precomputed?.renderedRefsBlock;
	if (!precomputed?.refsAlreadyValidated && params.refs !== undefined) {
		const cleanedRefs = params.refs.map((r) => r.trim()).filter(Boolean);
		if (cleanedRefs.length > 0) {
			const refRole = actor === "boss" ? "boss" : findMember(team, actor)?.role;
			const refScope = computeActorReadScope(team, actor, refRole);
			const checked = resolveWorkflowRefsBlock({
				refs: cleanedRefs,
				liveWorkflows: readWorkflowLedger(host.paths).workflows,
				wfHistoryMap: buildWfHistoryMap(host),
				canViewLiveWorkflow: (targetWf) => refScope.canViewWorkflow(targetWf),
				canViewArchivedWorkflow: (targetHist) => refScope.canViewArchivedWorkflow(targetHist),
				codenameOf: (m) => host.codenameOf(m),
				projectRoot: host.paths.projectRoot,
				membersDir: host.paths.members,
			});
			if (!checked.ok) {
				return { ok: false, status: "error", wfId: cleanId, message: `Refused: ${checked.error}` };
			}
			renderedRefsBlock = checked.block;
		}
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
		if (hasExtendCycles || params.refs !== undefined) {
			return {
				ok: false,
				status: "error",
				message: "Refused: extendCycles and refs only apply to workflow graph nodes, not the boss root objective.",
			};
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
	const actorReadScope = computeActorReadScope(team, actor, actor === "boss" ? "boss" : findMember(team, actor)?.role);
	if (!actorReadScope.canOwnWorkflow(wf)) {
		return { ok: false, status: "blocked", message: `Refused: workflow "${cleanId}" belongs to ${wf.owner}.` };
	}

	if (wf.status !== "running" && wf.status !== "blocked") {
		return {
			ok: false,
			status: "blocked",
			message: `Refused: workflow "${cleanId}" is "${wf.status}" (not running). To start rework round #${wf.round + 1} on this workflow, call create_wf({ wfId: "${cleanId}", ... }).`,
		};
	}

	const loopBlockedByNode = new Map<string, GraphEdge[]>();
	if (wf.status === "blocked") {
		if (!hasExtendCycles) {
			return {
				ok: false,
				status: "blocked",
				message: `Refused: workflow "${cleanId}" is "blocked" (not running). Pass extendCycles to resume a loop-blocked workflow, or call create_wf({ wfId: "${cleanId}", ... }) to start rework round #${wf.round + 1}.`,
			};
		}
		if (host.isPaused) {
			return {
				ok: false,
				status: "blocked",
				code: "PAUSED",
				wfId: cleanId,
				message: "The team is paused; call resume (or /steward resume) before resuming a loop-blocked workflow.",
			};
		}
		const blockedNodes = wf.nodeOrder
			.map((id) => ownNode(wf, id))
			.filter((n): n is GraphNodeRecord => Boolean(n && n.state === "blocked"));
		if (blockedNodes.length === 0) {
			return {
				ok: false,
				status: "blocked",
				message: `Refused: workflow "${cleanId}" is blocked with no resumable loop-blocked node; start rework round #${wf.round + 1} via create_wf({ wfId: "${cleanId}", ... }).`,
			};
		}
		for (const bn of blockedNodes) {
			const edges = loopBlockedEdgesOfNode(wf, bn);
			if (edges.length === 0) {
				return {
					ok: false,
					status: "blocked",
					message: `Refused: workflow "${cleanId}" is blocked on node "${bn.id}" by a non-loop failure (${bn.blockReason ?? "unknown"}); extendCycles can only resume loop-limit blocks. Call create_wf({ wfId: "${cleanId}", ... }) or finish_wf({ wfId: "${cleanId}", outcome: "cancelled" }).`,
				};
			}
			loopBlockedByNode.set(bn.id, edges);
		}
	}

	let extendPlan: ExtendEdgeEntry[] | undefined;
	if (hasExtendCycles) {
		const resolved = resolveExtendCyclesPlan(wf, params.extendCycles!, loopBlockedByNode);
		if (!resolved.ok) return { ok: false, status: resolved.status, wfId: cleanId, message: resolved.message };
		extendPlan = resolved.plan;
	}

	const override = actor === "boss" && (params as BossUpdateWfParams).overrideManager === true;
	const explicitNodeId = params.nodeId?.trim() || undefined;

	// 2a) Loop-blocked workflow unlock (`blocked -> running`) with optional atomic node contract patch
	if (wf.status === "blocked" && extendPlan) {
		let targetNode: GraphNodeRecord | undefined;
		if (explicitNodeId || hasContractPatch) {
			if (explicitNodeId) {
				targetNode = ownNode(wf, explicitNodeId);
				if (!targetNode) {
					return { ok: false, status: "error", message: `Node "${explicitNodeId}" not found in workflow "${cleanId}".` };
				}
				if (targetNode.kind !== "agent") {
					return {
						ok: false,
						status: "blocked",
						message: `Node "${targetNode.id}" in workflow "${cleanId}" is a "${targetNode.kind}" node (only agent nodes accept contract fields via update_wf).`,
					};
				}
			} else {
				const uniqueTargets = [
					...new Set(
						extendPlan
							.map((entry) => ownNode(wf, entry.edge.to))
							.filter((n): n is GraphNodeRecord => Boolean(n && n.kind === "agent"))
							.map((n) => n.id),
					),
				];
				if (uniqueTargets.length === 1) {
					targetNode = ownNode(wf, uniqueTargets[0]!);
				} else {
					return {
						ok: false,
						status: "error",
						message: `Workflow "${cleanId}" has ${uniqueTargets.length} unlocked agent loop target(s) (${uniqueTargets.join(", ") || "none"}); specify nodeId to apply contract amendments alongside extendCycles.`,
					};
				}
			}
		}

		if (targetNode && params.refs !== undefined && params.refs.some((r) => r.trim()) && targetNode.independent === true) {
			return {
				ok: false,
				status: "blocked",
				wfId: cleanId,
				nodeId: targetNode.id,
				message: `Refused: node "${targetNode.id}" is an independent clean-room node and cannot attach refs.`,
			};
		}

		if (actor === "boss") {
			const gateNodes = new Map<string, GraphNodeRecord>();
			if (targetNode) gateNodes.set(targetNode.id, targetNode);
			for (const entry of extendPlan) {
				const dest = ownNode(wf, entry.edge.to);
				if (dest && dest.kind === "agent") gateNodes.set(dest.id, dest);
			}
			for (const gn of gateNodes.values()) {
				const blocked = checkBossNodeUpdateGate(host, team, wf, gn, override);
				if (blocked) return { ok: false, status: "blocked", message: blocked };
			}
		}

		const now = Date.now();
		const ctx: EngineCtx = {
			host,
			wfHistoryMap: buildWfHistoryMap(host),
			taskHistoryMap: buildTaskHistoryMap(host),
			now,
		};
		const fx = newEffects();
		const unlockResult = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
			if (options?.actorGeneration !== undefined) {
				const liveGeneration = verifyActorGeneration(host.reload(), actor, options.actorGeneration);
				if (!liveGeneration.ok) {
					return {
						ok: false as const,
						status: "blocked" as const,
						message: liveGeneration.reason ?? "Refused: the member session belongs to a previous generation",
					};
				}
			}
			const liveWf = ownWorkflow(ledger, cleanId);
			if (!liveWf || liveWf.status !== "blocked") {
				return {
					ok: false as const,
					status: "blocked" as const,
					message: `Workflow "${cleanId}" changed state concurrently; refresh with get_wf.`,
				};
			}
			const liveBlockedNodes = liveWf.nodeOrder
				.map((id) => ownNode(liveWf, id))
				.filter((n): n is GraphNodeRecord => Boolean(n && n.state === "blocked"));
			if (liveBlockedNodes.length === 0) {
				return {
					ok: false as const,
					status: "blocked" as const,
					message: `Workflow "${cleanId}" has no blocked node left to resume; refresh with get_wf.`,
				};
			}
			const liveLoopBlocked = new Map<string, GraphEdge[]>();
			for (const bn of liveBlockedNodes) {
				const edges = loopBlockedEdgesOfNode(liveWf, bn);
				if (edges.length === 0) {
					return {
						ok: false as const,
						status: "blocked" as const,
						message: `Refused: node "${bn.id}" is blocked by a non-loop failure (${bn.blockReason ?? "unknown"}).`,
					};
				}
				liveLoopBlocked.set(bn.id, edges);
			}
			const rechecked = resolveExtendCyclesPlan(liveWf, params.extendCycles!, liveLoopBlocked);
			if (!rechecked.ok) return rechecked;

			const extendedSummaries: string[] = [];
			for (const { edge, delta } of rechecked.plan) {
				const st = edgeState(liveWf, edge);
				st.extraMax = (st.extraMax ?? 0) + delta;
				extendedSummaries.push(`${edge.from} -> ${edge.to}: ${st.runs}/${effectiveEdgeMax(edge, st)} (+${delta})`);
			}

			if (targetNode && hasContractPatch) {
				const cur = ownNode(liveWf, targetNode.id);
				if (!cur || cur.kind !== "agent") {
					return {
						ok: false as const,
						status: "blocked" as const,
						message: `Node "${targetNode.id}" disappeared while updating workflow "${cleanId}".`,
					};
				}
				applyNodeContractPatch(cur, params, parsedWriteScope, now);
			}

			for (const bn of liveBlockedNodes) {
				if (bn.state !== "blocked") continue;
				const failReason = extractBlockedFailReason(bn);
				bn.state = bn.verdict === "fail" ? "failed" : bn.verdict === "pass" ? "passed" : "done";
				delete bn.blockReason;
				delete bn.blockedLoopEdges;
				bn.updatedAt = now;
				routeCompletion(ctx, liveWf, bn, fx, failReason);
			}

			liveWf.status = "running";
			delete liveWf.enteredSettlementAt;
			liveWf.updatedAt = now;
			advanceInLock(ctx, liveWf, fx, false);
			markDirty();
			return { ok: true as const, extendedSummaries };
		});

		if (!unlockResult.ok) {
			return { ok: false, status: unlockResult.status, wfId: cleanId, message: unlockResult.message };
		}

		evictStaleWorkflowNotifications(host, wf);
		const unlockedSnap = ownWorkflow(readWorkflowLedger(host.paths), cleanId);
		if (unlockedSnap) clearAutoReleasePendingForWorkflow(host, unlockedSnap);

		const fxOut = await executeEffects(host, hooks, cleanId, fx, {
			inline: true,
			actor,
			...(options?.actorGeneration !== undefined ? { actorGeneration: options.actorGeneration } : {}),
		});
		const afterSnap = ownWorkflow(readWorkflowLedger(host.paths), cleanId);
		const patchTag = targetNode && hasContractPatch ? ` · amended node "${targetNode.id}"` : "";
		const header = `Resumed ${cleanId} (extended ${unlockResult.extendedSummaries.join(", ")}${patchTag}):`;
		const body = afterSnap ? renderGraph(host, afterSnap, afterSnap.isSingleShortcut === true) : "";
		return {
			ok: true,
			wfId: cleanId,
			...(targetNode ? { nodeId: targetNode.id } : {}),
			...(fxOut.warnings.length ? { warnings: fxOut.warnings } : {}),
			...(fxOut.parallelNotes.length ? { parallelNotes: fxOut.parallelNotes } : {}),
			message: [header, body, ...fxOut.notes].filter(Boolean).join("\n"),
		};
	}

	// 2b) Running workflow: pure `extendCycles` (no nodeId and no contract patch)
	if (extendPlan && !explicitNodeId && !hasContractPatch) {
		if (actor === "boss") {
			for (const entry of extendPlan) {
				const dest = ownNode(wf, entry.edge.to);
				if (dest && dest.kind === "agent") {
					const blocked = checkBossNodeUpdateGate(host, team, wf, dest, override);
					if (blocked) return { ok: false, status: "blocked", message: blocked };
				}
			}
		}
		const extResult = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
			if (options?.actorGeneration !== undefined) {
				const liveGeneration = verifyActorGeneration(host.reload(), actor, options.actorGeneration);
				if (!liveGeneration.ok) {
					return {
						ok: false as const,
						status: "blocked" as const,
						message: liveGeneration.reason ?? "Refused: the member session belongs to a previous generation",
					};
				}
			}
			const liveWf = ownWorkflow(ledger, cleanId);
			if (!liveWf || liveWf.status !== "running") {
				return {
					ok: false as const,
					status: "blocked" as const,
					message: `Workflow "${cleanId}" changed state concurrently; refresh with get_wf.`,
				};
			}
			const rechecked = resolveExtendCyclesPlan(liveWf, params.extendCycles!, new Map());
			if (!rechecked.ok) return rechecked;
			const summaries: string[] = [];
			for (const { edge, delta } of rechecked.plan) {
				const st = edgeState(liveWf, edge);
				st.extraMax = (st.extraMax ?? 0) + delta;
				summaries.push(`${edge.from} -> ${edge.to}: ${st.runs}/${effectiveEdgeMax(edge, st)} (+${delta})`);
			}
			liveWf.updatedAt = Date.now();
			markDirty();
			return { ok: true as const, summaries };
		});
		if (!extResult.ok) {
			return { ok: false, status: extResult.status, wfId: cleanId, message: extResult.message };
		}
		return {
			ok: true,
			wfId: cleanId,
			message: `Extended loop budget on ${cleanId}: ${extResult.summaries.join(", ")}.`,
		};
	}

	// 2c) Running workflow: node contract patch (with optional concurrent `extendCycles`)
	const runningAgents = wf.nodeOrder
		.map((id) => ownNode(wf, id))
		.filter((n): n is GraphNodeRecord => Boolean(n && n.kind === "agent" && n.state === "running" && n.taskId));
	const targetNode = explicitNodeId
		? ownNode(wf, explicitNodeId)
		: runningAgents.length === 1
			? runningAgents[0]
			: extendPlan && runningAgents.length === 0
				? (() => {
						const uniqueTargets = [
							...new Set(
								extendPlan
									.map((entry) => ownNode(wf, entry.edge.to))
									.filter((n): n is GraphNodeRecord => Boolean(n && n.kind === "agent"))
									.map((n) => n.id),
							),
						];
						return uniqueTargets.length === 1 ? ownNode(wf, uniqueTargets[0]!) : undefined;
					})()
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
	if (targetNode.kind !== "agent") {
		return {
			ok: false,
			status: "blocked",
			message: `Node "${targetNode.id}" in workflow "${cleanId}" is "${targetNode.state}" (only running agent nodes can be amended via update_wf).`,
		};
	}
	const isRunningAgent = targetNode.state === "running" && Boolean(targetNode.taskId);
	if (!isRunningAgent && !extendPlan) {
		return {
			ok: false,
			status: "blocked",
			message: `Node "${targetNode.id}" in workflow "${cleanId}" is "${targetNode.state}" (only running agent nodes can be amended via update_wf).`,
		};
	}
	if (params.refs !== undefined && params.refs.some((r) => r.trim()) && targetNode.independent === true) {
		return {
			ok: false,
			status: "blocked",
			wfId: cleanId,
			nodeId: targetNode.id,
			message: `Refused: node "${targetNode.id}" is an independent clean-room node and cannot attach refs.`,
		};
	}
	if (actor === "boss") {
		const blocked = checkBossNodeUpdateGate(host, team, wf, targetNode, override);
		if (blocked) return { ok: false, status: "blocked", message: blocked };
		if (extendPlan) {
			for (const entry of extendPlan) {
				const dest = ownNode(wf, entry.edge.to);
				if (dest && dest.kind === "agent" && dest.id !== targetNode.id) {
					const destBlocked = checkBossNodeUpdateGate(host, team, wf, dest, override);
					if (destBlocked) return { ok: false, status: "blocked", message: destBlocked };
				}
			}
		}
	}

	// Non-running agent node pre-patch alongside `extendCycles` (takes effect on its next loop activation)
	if (!isRunningAgent && extendPlan) {
		const now = Date.now();
		const prePatch = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
			if (options?.actorGeneration !== undefined) {
				const liveGeneration = verifyActorGeneration(host.reload(), actor, options.actorGeneration);
				if (!liveGeneration.ok) {
					return {
						ok: false as const,
						status: "blocked" as const,
						message: liveGeneration.reason ?? "Refused: the member session belongs to a previous generation",
					};
				}
			}
			const liveWf = ownWorkflow(ledger, cleanId);
			if (!liveWf || liveWf.status !== "running") {
				return {
					ok: false as const,
					status: "blocked" as const,
					message: `Workflow "${cleanId}" changed state concurrently; refresh with get_wf.`,
				};
			}
			const cur = ownNode(liveWf, targetNode.id);
			if (!cur || cur.kind !== "agent") {
				return {
					ok: false as const,
					status: "blocked" as const,
					message: `Node "${targetNode.id}" disappeared while updating workflow "${cleanId}".`,
				};
			}
			const rechecked = resolveExtendCyclesPlan(liveWf, params.extendCycles!, new Map());
			if (!rechecked.ok) return rechecked;
			const summaries: string[] = [];
			for (const { edge, delta } of rechecked.plan) {
				const st = edgeState(liveWf, edge);
				st.extraMax = (st.extraMax ?? 0) + delta;
				summaries.push(`${edge.from} -> ${edge.to}: ${st.runs}/${effectiveEdgeMax(edge, st)} (+${delta})`);
			}
			if (hasContractPatch) applyNodeContractPatch(cur, params, parsedWriteScope, now);
			liveWf.updatedAt = now;
			markDirty();
			return { ok: true as const, summaries };
		});
		if (!prePatch.ok) {
			return { ok: false, status: prePatch.status, wfId: cleanId, nodeId: targetNode.id, message: prePatch.message };
		}
		return {
			ok: true,
			wfId: cleanId,
			nodeId: targetNode.id,
			message: `Updated ${cleanId} (node "${targetNode.id}" queued for next activation; extended ${prePatch.summaries.join(", ")}).`,
		};
	}

	const targetTaskId = targetNode.taskId!;
	const taskPatch: TaskPatchInput =
		renderedRefsBlock !== undefined
			? {
					...patch,
					context: [renderedRefsBlock, params.context !== undefined ? params.context : targetNode.context ?? ""]
						.map((s) => s.trim())
						.filter(Boolean)
						.join("\n\n"),
				}
			: patch;
	const res = await hooks.updateTask(actor, targetTaskId, taskPatch, options?.actorGeneration);
	if (!res.ok) return { ok: false, status: res.status ?? "error", message: res.message };

	// Mirror updated fields (and any concurrent `extendCycles`) onto the workflow node record, unless the node settled or was rebuilt during the await;
	// a same-name rehire during the await also refuses the mirror, so a stale session cannot mutate the rehired generation's workflow.
	let mirrorStale: string | undefined;
	let extendedSummaries: string[] = [];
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
		if (extendPlan) {
			const rechecked = resolveExtendCyclesPlan(liveWf, params.extendCycles!, new Map());
			if (!rechecked.ok) {
				mirrorStale = rechecked.message;
				return false;
			}
			extendedSummaries = [];
			for (const { edge, delta } of rechecked.plan) {
				const st = edgeState(liveWf, edge);
				st.extraMax = (st.extraMax ?? 0) + delta;
				extendedSummaries.push(`${edge.from} -> ${edge.to}: ${st.runs}/${effectiveEdgeMax(edge, st)} (+${delta})`);
			}
		}
		const now = Date.now();
		applyNodeContractPatch(cur, params, parsedWriteScope, now);
		liveWf.updatedAt = now;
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

	const extSuffix = extendedSummaries.length > 0 ? ` (extended ${extendedSummaries.join(", ")})` : "";
	return {
		ok: true,
		wfId: cleanId,
		nodeId: targetNode.id,
		taskId: targetTaskId,
		target: res.target,
		codename: res.codename,
		...(res.warnings ? { warnings: res.warnings } : {}),
		...(res.parallelNotes ? { parallelNotes: res.parallelNotes } : {}),
		message: `Updated ${cleanId} (node "${targetNode.id}" · ${res.codename})${extSuffix}: ${res.message}`,
	};
}

/** Collect open child workflows (`running` | `awaiting_settlement` | `blocked`) in bottom-up order for cascade cancellation. */
function collectDescendantOpenWorkflowIds(
	host: RuntimeHost,
	seedIds: ReadonlySet<string>,
	isBossRoot: boolean,
): string[] {
	const allOpen = Object.values(readWorkflowLedger(host.paths).workflows).filter(
		(w) => w.status === "running" || w.status === "awaiting_settlement" || w.status === "blocked",
	);
	const soleBossRoot =
		isBossRoot && [...host.assignedTasks.values()].filter((r) => r.target === "boss").length <= 1;
	const liveTasksByWf = new Map<string, AssignedTaskRecord[]>();
	for (const rec of host.assignedTasks.values()) {
		if (!rec.workflowId) continue;
		const bucket = liveTasksByWf.get(rec.workflowId) ?? [];
		bucket.push(rec);
		liveTasksByWf.set(rec.workflowId, bucket);
	}
	const frontier = new Set<string>(seedIds);
	const discovered: string[] = [];
	const seen = new Set<string>(seedIds);
	const markDiscovered = (cand: GraphWorkflowRecord): void => {
		seen.add(cand.id);
		discovered.push(cand.id);
		frontier.add(cand.id);
		for (const n of Object.values(cand.nodes)) {
			if (n.taskId) frontier.add(n.taskId);
			for (const hid of n.historyTaskIds ?? []) frontier.add(hid);
		}
	};
	const propagate = (): void => {
		let progressed = true;
		while (progressed) {
			progressed = false;
			for (const cand of allOpen) {
				if (seen.has(cand.id)) continue;
				const linkedByParentWf = Boolean(cand.parentWfId && frontier.has(cand.parentWfId));
				const linkedByLiveTask = (liveTasksByWf.get(cand.id) ?? []).some(
					(rec) =>
						(rec.parentTaskId !== undefined && frontier.has(rec.parentTaskId)) ||
						(rec.rootTaskId !== undefined && frontier.has(rec.rootTaskId)),
				);
				if (!linkedByParentWf && !linkedByLiveTask) continue;
				markDiscovered(cand);
				progressed = true;
			}
		}
	};
	propagate();
	if (soleBossRoot) {
		// Also capture legacy/unlinked workflows when cancelling the sole open Boss root,
		// propagating each unlinked workflow's descendants so children still cancel before parents.
		for (const cand of allOpen) {
			if (seen.has(cand.id)) continue;
			markDiscovered(cand);
			propagate();
		}
	}
	// Cancel deepest descendants before their parents so parent cancellation sees settled children.
	return discovered.reverse();
}

/** Unified `finish_wf`: settle/merge returned write workflows, cancel running/blocked workflows, or close Boss root. */
export async function finishWfForHost(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	actor: string,
	params: BossFinishWfParams | MemberFinishWfParams,
	options?: { actorGeneration?: number; cascade?: boolean },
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
	const landedByTarget = new Map<string, string[]>();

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
		// A previous entry's await can change the actor's same-generation authority (role/department/manager seat)
		// without changing its generation: re-read the roster and re-authorize each item against the live team.
		const liveTeam = host.reload();
		const liveScope = resolveActorScope(liveTeam, actor);
		if (!liveScope.ok) {
			results.push({ wfId: entry.wfId, ok: false, outcome: entryOutcome, message: liveScope.message });
			continue;
		}
		const wf = ownWorkflow(readWorkflowLedger(host.paths), entry.wfId);

		if (wf) {
			const actorReadScope = computeActorReadScope(liveTeam, actor, actor === "boss" ? "boss" : findMember(liveTeam, actor)?.role);
			if (!options?.cascade && !actorReadScope.canOwnWorkflow(wf)) {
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
				// Cascade-cancel any open descendant `wf-*` workflows (including those running `{ run }` gates or
				// waiting in `awaiting_settlement` without an active `tasks.json` row) before cancelling this parent.
				const parentSeeds = new Set<string>([entry.wfId]);
				for (const n of Object.values(wf.nodes)) {
					if (n.taskId) parentSeeds.add(n.taskId);
					for (const hid of n.historyTaskIds ?? []) parentSeeds.add(hid);
				}
				const childWfIds = collectDescendantOpenWorkflowIds(host, parentSeeds, false);
				const childCancelFailures: string[] = [];
				for (const childId of childWfIds) {
					if (!ownWorkflow(readWorkflowLedger(host.paths), childId)) continue;
					const childRes = await finishWfForHost(
						host,
						hooks,
						actor,
						{ wfId: childId, outcome: "cancelled", summary: `Parent workflow ${entry.wfId} cancelled: ${reason}` },
						{ ...(options?.actorGeneration !== undefined ? { actorGeneration: options.actorGeneration } : {}), cascade: true },
					);
					if (!childRes.ok) {
						childCancelFailures.push(`${childId}: ${childRes.message}`);
					}
				}
				if (childCancelFailures.length > 0) {
					results.push({
						wfId: entry.wfId,
						ok: false,
						outcome: "cancelled",
						message: `Cancel refused for ${entry.wfId}: could not cancel ${childCancelFailures.length} child workflow(s) (${childCancelFailures.join("; ")}); the parent workflow is kept.`,
					});
					continue;
				}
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
					delete live.pendingLoopReentries;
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
			let staleAuditNote: string | undefined;

			if (hasLiveWt && wt) {
				if (entry.merge === true) {
					staleAuditNote = buildStaleSettlementAuditNote(host, wf);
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
					const landedTarget = canonicalDir(wt.parentPath ?? wt.root);
					const list = landedByTarget.get(landedTarget) ?? [];
					list.push(entry.wfId);
					landedByTarget.set(landedTarget, list);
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
			const extraLines = [
				...(merged && staleAuditNote ? [staleAuditNote] : []),
				...releaseNotes,
			];
			const tempSuffix = extraLines.length > 0 ? `\n${extraLines.join("\n")}` : "";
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
			if (openWfs.length > 0 && entryOutcome === "cancelled") {
				// Cascade-cancel all open workflows (including those with active `{ run }` gates or in `awaiting_settlement`
				// that have no live `tasks.json` row) before closing the Boss root task.
				const rootCancelReason = entry.summary ?? `Boss root workflow ${entry.wfId} cancelled`;
				const cascadeFailures: string[] = [];
				const childIds = collectDescendantOpenWorkflowIds(host, new Set([entry.wfId]), true);
				for (const childId of childIds) {
					if (!ownWorkflow(readWorkflowLedger(host.paths), childId)) continue;
					const childRes = await finishWfForHost(
						host,
						hooks,
						actor,
						{ wfId: childId, outcome: "cancelled", summary: rootCancelReason },
						{ ...(options?.actorGeneration !== undefined ? { actorGeneration: options.actorGeneration } : {}), cascade: true },
					);
					if (!childRes.ok) cascadeFailures.push(`${childId}: ${childRes.message}`);
				}
				if (cascadeFailures.length > 0) {
					results.push({
						wfId: entry.wfId,
						ok: false,
						outcome: "cancelled",
						message: `Cancel incomplete for boss root workflow "${entry.wfId}": could not cancel ${cascadeFailures.length} open workflow(s) (${cascadeFailures.join("; ")}).`,
					});
					continue;
				}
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
		const archived = readWorkflowHistoryMap(host.paths).get(entry.wfId);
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
	let message =
		results.length === 1
			? results[0]!.message
			: `finish_wf (${outcome}): ${succeeded}/${results.length} succeeded${failed > 0 ? `, ${failed} failed` : ""}:\n${results.map((r) => `- ${r.wfId}: ${r.ok ? "ok" : "FAILED"} — ${r.message}`).join("\n")}`;

	const contentIdentities: ContentIdentityReport[] = [];
	if (landedByTarget.size > 0) {
		const latestTeam = host.reload();
		const actorDept = actor === "boss" ? "" : (findMember(latestTeam, actor)?.department ?? "").trim();
		for (const [targetDir, landedWfIds] of landedByTarget) {
			const identity = resolveFinishWfContentIdentity(host, actor, actorDept, targetDir, landedWfIds);
			if (identity) contentIdentities.push(identity);
		}
	}
	if (contentIdentities.length > 0) {
		message = `${message}\n\n${contentIdentities.map((item) => item.summary).join("\n\n")}`;
	}

	return {
		ok: failed === 0,
		outcome,
		results,
		succeeded,
		failed,
		message,
		...(contentIdentities.length > 0 ? { contentIdentity: contentIdentities[0] } : {}),
	};
}

interface SnapshotCandidate {
	snapshotId: string;
	treeSha: string;
	targetDir: string;
	owner: string;
	department?: string;
	inputs: string[];
	createdAt: number;
	verificationStatus: ContentIdentityVerificationSummary["status"];
	checks: ContentIdentityCheck[];
	workingDirChecks: ContentIdentityCheck[];
	passed: number;
	failed: number;
	verifiedCommand?: string;
	verifiedAt?: number;
}

const MAX_CONTENT_IDENTITY_CHECKS_SHOWN = 8;

function formatContentIdentityCheckLines(
	checks: readonly ContentIdentityCheck[],
	suffix = "",
): string[] {
	let selected: ContentIdentityCheck[];
	if (checks.length <= MAX_CONTENT_IDENTITY_CHECKS_SHOWN) {
		selected = [...checks];
	} else {
		// Never hide a failing check when truncating a long check list.
		const failing = checks.filter((c) => !c.ok);
		const passing = checks.filter((c) => c.ok);
		const keptFail = failing.slice(-MAX_CONTENT_IDENTITY_CHECKS_SHOWN);
		const remainingSlots = Math.max(0, MAX_CONTENT_IDENTITY_CHECKS_SHOWN - keptFail.length);
		const keptPass = remainingSlots > 0 ? passing.slice(-remainingSlots) : [];
		selected = [...keptFail, ...keptPass].sort((a, b) => a.at - b.at);
	}
	const out = selected.map((c) => `  ${c.ok ? "PASS" : "FAIL"}  ${c.command}${suffix}`);
	const omitted = checks.length - selected.length;
	if (omitted > 0) {
		out.push(`  … +${omitted} more check${omitted === 1 ? "" : "s"}`);
	}
	return out;
}

function resolveFinishWfContentIdentity(
	host: RuntimeHost,
	actor: string,
	actorDept: string,
	targetDir: string,
	landedWfIds: readonly string[],
): ContentIdentityReport | undefined {
	const canonicalTarget = canonicalDir(targetDir);
	const byId = new Map<string, SnapshotCandidate>();

	// 1) Persisted snapshot verification ledgers (survive snapshot drop/eviction).
	for (const ledger of readAllTaskVerifications(host.paths)) {
		const meta = ledger.snapshot;
		if (!meta || !meta.treeSha) continue;
		if (canonicalDir(meta.targetDir) !== canonicalTarget) continue;
		if (actor !== "boss" && meta.owner !== actor && (!actorDept || meta.department !== actorDept)) continue;

		// Only entries confirmed on a clean working tree (`verificationScope === "git_tree"`) may be attributed
		// to the snapshot's Git tree SHA. Dirty or status-unknown runs stay isolated as working-dir-only facts.
		const gitTreeByKey = new Map<string, ContentIdentityCheck>();
		const workingDirByKey = new Map<string, ContentIdentityCheck>();
		for (const entry of ledger.entries) {
			const key = `${entry.relCwd}\0${entry.normalizedCommand}`;
			const bucket = entry.verificationScope === "git_tree" ? gitTreeByKey : workingDirByKey;
			const prev = bucket.get(key);
			if (!prev || entry.at >= prev.at) {
				bucket.set(key, {
					command: entry.command,
					ok: entry.ok,
					exitCode: entry.exitCode,
					at: entry.at,
				});
			}
		}

		const checks = [...gitTreeByKey.values()].sort((a, b) => a.at - b.at);
		const workingDirChecks = [...workingDirByKey.values()].sort((a, b) => a.at - b.at);
		let passed = 0;
		let failed = 0;
		let latestCheck: ContentIdentityCheck | undefined;
		for (const check of checks) {
			if (check.ok) passed += 1;
			else failed += 1;
			if (!latestCheck || check.at >= latestCheck.at) latestCheck = check;
		}
		const latestWorkingDir = workingDirChecks[workingDirChecks.length - 1];
		const verificationStatus: SnapshotCandidate["verificationStatus"] =
			passed > 0 && failed === 0
				? "passed"
				: passed > 0 && failed > 0
					? "partial"
					: failed > 0
						? "failed"
						: "unverified";
		byId.set(ledger.taskId, {
			snapshotId: ledger.taskId,
			treeSha: meta.treeSha,
			targetDir: canonicalTarget,
			owner: meta.owner,
			...(meta.department ? { department: meta.department } : {}),
			inputs: meta.inputs.map((i) => i.id),
			createdAt: latestCheck?.at ?? latestWorkingDir?.at ?? 0,
			verificationStatus,
			checks,
			workingDirChecks,
			passed,
			failed,
			...(verificationStatus === "passed" && latestCheck ? { verifiedCommand: latestCheck.command } : {}),
			...(latestCheck ? { verifiedAt: latestCheck.at } : {}),
		});
	}

	// 2) Live snapshot worktrees (captures unverified snapshots too, and preserves createdAt).
	for (const rec of host.worktrees.worktreeList()) {
		if (!isSnapshotWorktree(rec) || !rec.snapshotMeta?.treeSha) continue;
		const recTarget = canonicalDir(rec.parentPath ?? rec.root);
		if (recTarget !== canonicalTarget) continue;
		if (actor !== "boss" && rec.owner !== actor && (!actorDept || rec.department !== actorDept)) continue;

		const existing = byId.get(rec.taskId);
		if (existing) {
			if (!existing.createdAt) existing.createdAt = rec.createdAt;
		} else {
			byId.set(rec.taskId, {
				snapshotId: rec.taskId,
				treeSha: rec.snapshotMeta.treeSha,
				targetDir: canonicalTarget,
				owner: rec.owner ?? actor,
				...(rec.department ? { department: rec.department } : {}),
				inputs: rec.snapshotMeta.inputs.map((i) => i.id),
				createdAt: rec.createdAt,
				verificationStatus: "unverified",
				checks: [],
				workingDirChecks: [],
				passed: 0,
				failed: 0,
			});
		}
	}

	if (byId.size === 0) return undefined;

	const landedTree = headTreeOf(canonicalTarget);
	const dirtiness = inspectWorkingTreeDirtiness(canonicalTarget);
	const landedSet = new Set(landedWfIds);

	const scored: Array<{
		candidate: SnapshotCandidate;
		exactTree: boolean;
		exactInputs: boolean;
		overlap: number;
		tier: number;
		statusRank: number;
		recency: number;
	}> = [];

	for (const candidate of byId.values()) {
		const exactTree = Boolean(landedTree && candidate.treeSha === landedTree);
		let overlap = 0;
		for (const id of candidate.inputs) {
			if (landedSet.has(id)) overlap += 1;
		}
		if (!exactTree && overlap === 0) continue;

		const exactInputs = candidate.inputs.length === landedSet.size && overlap === landedSet.size;
		const isAllPassed = candidate.verificationStatus === "passed";
		const statusRank =
			candidate.verificationStatus === "passed"
				? 3
				: candidate.verificationStatus === "partial"
					? 2
					: candidate.verificationStatus === "failed"
						? 1
						: 0;
		const tier = isAllPassed
			? exactTree
				? 5
				: exactInputs
					? 4
					: 3
			: exactTree
				? 2
				: exactInputs
					? 1
					: 0;
		scored.push({
			candidate,
			exactTree,
			exactInputs,
			overlap,
			tier,
			statusRank,
			recency: candidate.verifiedAt ?? candidate.createdAt,
		});
	}

	if (scored.length === 0) return undefined;

	scored.sort((a, b) => {
		if (b.tier !== a.tier) return b.tier - a.tier;
		if (b.overlap !== a.overlap) return b.overlap - a.overlap;
		if (b.statusRank !== a.statusRank) return b.statusRank - a.statusRank;
		return b.recency - a.recency;
	});

	const best = scored[0]!;
	const c = best.candidate;
	const contentMatch: ContentIdentityReport["contentMatch"] = !landedTree
		? "unknown"
		: best.exactTree
			? "yes"
			: "no";

	let matchLine = `Content match:     ${contentMatch}`;
	if (contentMatch === "no" && c.inputs.length > 0 && !best.exactInputs) {
		matchLine += ` (snapshot inputs: ${c.inputs.join(", ")}; landed in this call: ${landedWfIds.join(", ")})`;
	}

	const lines = [
		"[CONTENT IDENTITY]",
		`Snapshot:          ${c.snapshotId}`,
		`Snapshot tree:     ${c.treeSha}`,
		`Landed tree:       ${landedTree ?? "unknown"}`,
		matchLine,
	];
	if (c.checks.length > 0) {
		lines.push(`Verification:      ${c.passed} passed · ${c.failed} failed`);
		lines.push(...formatContentIdentityCheckLines(c.checks));
	} else {
		lines.push("Verification:      none recorded on clean Git tree");
	}
	if (c.workingDirChecks.length > 0) {
		lines.push(
			`Working-dir only:  ${c.workingDirChecks.length} check${c.workingDirChecks.length === 1 ? "" : "s"} ran on dirty/unconfirmed working tree (not attributed to Git tree)`,
		);
		lines.push(...formatContentIdentityCheckLines(c.workingDirChecks, "  [working-dir only]"));
	}
	if (!dirtiness.ok) {
		lines.push("Note:              target working tree status unknown (untracked/uncommitted files could not be inspected)");
	} else if (dirtiness.count > 0) {
		lines.push(
			`Note:              target working tree has ${dirtiness.count} untracked/uncommitted file(s) not covered by Git tree SHA`,
		);
	}

	const verification: ContentIdentityVerificationSummary = {
		status: c.verificationStatus,
		passed: c.passed,
		failed: c.failed,
		checks: c.checks,
		...(c.workingDirChecks.length > 0 ? { workingDirChecks: c.workingDirChecks } : {}),
	};

	return {
		snapshotId: c.snapshotId,
		verificationStatus: c.verificationStatus,
		verification,
		...(c.verifiedCommand ? { verifiedCommand: c.verifiedCommand } : {}),
		...(c.verifiedAt ? { verifiedAt: c.verifiedAt } : {}),
		verifiedTree: c.treeSha,
		...(landedTree ? { landedTree } : {}),
		contentMatch,
		...(contentMatch !== "unknown" ? { contentMatches: contentMatch === "yes" } : {}),
		...(dirtiness.ok && dirtiness.count > 0 ? { targetDirtyFiles: dirtiness.count } : {}),
		...(!dirtiness.ok ? { targetDirtyUnknown: true } : {}),
		snapshotInputs: c.inputs,
		landedWfIds: [...landedWfIds],
		summary: lines.join("\n"),
	};
}

