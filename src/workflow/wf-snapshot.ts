/**
 * Shared structured JSON snapshot schema & M13-redacted builders for `get_wf({ format: "json" })`.
 *
 * Strictly strip-types safe (zero heavy dependencies; relative value imports keep the `.ts` suffix)
 * so both host-side Boss/Manager queries (`src/workflow/graph-engine.ts`) and disk-side Member/Manager
 * queries (`src/rack/member-tasks.ts`) emit the exact same stable, hierarchical-visibility-scoped schema
 * for codemode (`tools.getWf({ format: "json" })`) filtering and aggregation.
 */

import { isAbsolute, relative } from "node:path";
import {
	formatRuntimeDriftDelta,
	inspectRuntimeVersion,
	type RuntimeVersionSnapshot,
} from "../project/runtime-version.ts";
import { isBiliToolName, isMcpToolName } from "../rack/rack-protocol.ts";
import type { WriteScopeEntry } from "./brief.ts";
import type { SerializedDepartmentUnit } from "./dept-unit-inspect.ts";
import {
	readContainedDeliverableBody,
	sanitizeDeliverableDecisionBrief,
	type DeliverableDecisionBrief,
	type DeliverableItemBrief,
	type DeliverableVerificationItem,
} from "./deliverable.ts";
import {
	evaluateNodeContentFreshness,
	formatContentRev,
	isWorkflowVerificationStaleAfterSync,
	isWriteNode,
	latestWorkflowContentRevision,
	lookupWorkflowContentRev,
	nodeRequiresExplicitVerdict,
	type GraphEdge,
	type GraphJoinOnFailMode,
	type GraphJoinPolicy,
	type GraphNodeRecord,
	type GraphTopologyRevision,
	type GraphWorkflowBaseSync,
	type GraphWorkflowHistoryRecord,
	type GraphWorkflowRecord,
	type GraphWorkspaceRef,
	type NodeContentFreshness,
} from "./graph-model.ts";
import type { GetWfDetailLevel } from "../tools/wf-schema.ts";
import { isReadOnlyCommand } from "./readonly.ts";
import { clipText, redactCommandSecrets } from "./report.ts";
import type { SettlementWorkflowInput } from "./settlement-summary.ts";
import type { DeliveryTreeProvenance } from "./tree-provenance.ts";
import { isTrustworthyVerificationCommand } from "./verification.ts";

/**
 * Unified epistemic provenance for runtime facts surfaced to models:
 * - `observed`: directly measured/executed by host or Git (exit codes, diffs, merge-tree, authored graph edges)
 * - `reported`: self-reported by an agent (deliverable verification claims, evaluation verdicts)
 * - `derived`: heuristically inferred from other facts (patch-conflict dependency probes, file overlaps)
 * - `unknown`: cannot be determined (missing/unreadable worktree or failed probe)
 */
export type FactProvenance = "observed" | "reported" | "derived" | "unknown";

/** Validity/freshness of observed verification checks relative to the live workflow content digest/fingerprint. */
export type FactFreshness = "fresh" | "stale" | "mixed" | "unknown" | "none";

/** Stable machine-readable restriction/error codes surfaced by runtime guards and `get_wf({ section: "capabilities" })`. */
export type OrdonErrorCode =
	| "EMPTY_TEAM_BOOTSTRAP"
	| "ACTIVE_ISOLATED_WORKTREES"
	| "PAUSED"
	| "READ_ONLY_ROLE"
	| "READ_ONLY_TASK"
	| "WORKTREE_FROZEN_DELIVERED"
	| "DEPARTMENT_WORKTREE_REQUIRED"
	| "SKIP_LEVEL_MANAGER_GUARD"
	| "WORKTREE_OCCUPIED"
	| "SNAPSHOT_CONFLICT"
	| "CODEMODE_DISABLED";

/** Pi's tool exposure classification from `pi.getAllTools()`. */
export type PiToolExposure = "direct" | "model-only" | "codemode" | "deferred" | "hidden";

/** Minimal registered tool entry captured from Pi's live `getAllTools()`. */
export interface LiveToolRegistryEntry {
	name: string;
	exposure: PiToolExposure;
}

/** Live host/session tool registry snapshot (`getAllTools()` + `getActiveTools()`). */
export interface LiveToolRegistrySnapshot {
	allTools: readonly LiveToolRegistryEntry[];
	activeTools: readonly string[];
	/** Effective Pi codemode loadout mode (`"on"` default vs `"only"` which hides direct declarations from the model). */
	codemodeMode?: "on" | "only";
}

export interface GetWfJsonCapabilityTool {
	name: string;
	status: "available" | "restricted" | "unavailable" | "unknown";
	exposure: "model-only" | "model + codemode" | "codemode-only" | "none" | "unknown";
	code?: OrdonErrorCode;
	reason?: string;
	related?: string[];
}

export interface GetWfJsonCapabilities {
	role: string;
	department: string;
	/** `"live"` when intersected with Pi's real tool registry; `"unavailable"` when no live registry could be queried. */
	registrySource: "live" | "unavailable";
	codemode: boolean;
	paused: boolean;
	/** Process-level runtime version & extension source-checkout drift introspection. */
	runtime?: RuntimeVersionSnapshot;
	restrictions: Array<{
		code: OrdonErrorCode;
		summary: string;
		related?: string[];
	}>;
	tools: GetWfJsonCapabilityTool[];
}

export interface GetWfJsonNodeAttempt {
	attempt: number;
	taskId: string;
	bindingVersion: number;
	boundTarget: string;
	executor?: string;
	status: string;
	startedAt: number;
	finishedAt?: number;
	verdict?: "pass" | "fail";
	deliverablePath?: string;
	artifactRev?: string;
	handoffNote?: string;
}

export interface GetWfJsonGateFailure {
	exitCode: number | null;
	failedStep: number;
	totalSteps: number;
	command: string;
	durationMs: number;
	errorSnippet?: string;
	stderrTail?: string;
	logRef?: string;
}

export interface GetWfJsonNode {
	id: string;
	kind: "agent" | "run" | "join";
	state: string;
	target?: string;
	join?: GraphJoinPolicy;
	cancelRest?: boolean;
	onFail?: GraphJoinOnFailMode;
	assignedMember?: string;
	bindingVersion?: number;
	handingOffTo?: string;
	attempts?: GetWfJsonNodeAttempt[];
	readOnly: boolean;
	snapshotId?: string;
	verdict?: "pass" | "fail";
	taskId?: string;
	blockReason?: string;
	/** Structured failure payload for a failed `{ run }` gate step (exit code, step index, exact failing command, duration, stderr tail, and log path). */
	failedCheck?: GetWfJsonGateFailure;
	outputSummary?: string;
	outputPath?: string;
	/** Structured JSON object submitted via `deliver({ data })` (validated against `outputSchema` when declared). */
	outputData?: Record<string, unknown>;
	risksCount?: number;
	/** Bounded structured deliverable brief (populated in ready/decisions/single JSON views or when include=["deliverables"]). */
	deliverable?: DeliverableDecisionBrief;
	/** Full persisted deliverable Markdown body (populated only when include=["deliverables"]). */
	deliverableBody?: string;
	/** Readable monotonic content revision bound to this node (e.g. `"c4"`). */
	artifactRev?: string;
	/** Content digest bound to this node when it completed. */
	artifactDigest?: string;
	/** Objective freshness of this completed check/eval node relative to the workflow's live content. */
	freshness?: NodeContentFreshness;
	/** Explicit workspace & Git revision reference observed when this node produced its output. */
	workspace?: GraphWorkspaceRef;
	activations: number;
	updatedAt: number;
}

export interface GetWfJsonOutput {
	/** Node ID that produced this primary workflow output (avoids duplicating the same brief on `nodes[i].deliverable`). */
	sourceNodeId?: string;
	summary?: string;
	verdict?: "pass" | "fail";
	rootCause?: string;
	changes?: string;
	verification?: DeliverableVerificationItem[];
	verificationSummary?: string;
	risks?: string[];
	noKnownRisks?: boolean;
	remainingIssues?: string[];
	items?: DeliverableItemBrief[];
	path?: string;
}

export type WorkflowSettlementMode = "automatic" | "conditional" | "manual";

export interface DescribeWorkflowSettlementOptions {
	/** Optional live or standing `dept-*` worktree ID (`dept-<name>`). */
	departmentWorktreeId?: string;
	/** Whether the project workspace is inside a Git repository (defaults to `true` when omitted by standalone callers). */
	inGitRepo?: boolean;
	/** Predicate identifying a non-read-only manager node (matches runtime `nodeIsNonReadOnlyManager`). */
	isNonReadOnlyManager?: (node: GraphNodeRecord) => boolean;
	/** Base working directory used to classify `{ run }` commands with `isReadOnlyCommand`. */
	runBaseCwd?: string;
	/** When `true` (compile-time preview before launch), treat `entryNodes` as immediately starting on launch. */
	preview?: boolean;
}

export interface GetWfJsonSettlementMechanics {
	/** True when clean completion is guaranteed to auto-complete/archive without calling `finish_wf`. */
	automatic: boolean;
	/** True only when the workflow is currently in `awaiting_settlement` and ready for executable merge/settle tool calls. */
	readyToSettle: boolean;
	/** Predicted or realized settlement path: `"automatic"`, `"conditional"` (depends on whether a worktree or manager step runs), or `"manual"` (`finish_wf`). */
	settlementMode: WorkflowSettlementMode;
	/** Mechanical merge path when accepting changes: `"finish_wf"` (`wt/<wfId>`), `"worktree_then_finish_wf"` (`dept-*`), or `"none"`. */
	mergeMode: "finish_wf" | "worktree_then_finish_wf" | "none";
	/** Exact tool name that performs the merge (populated ONLY when `readyToSettle === true` and `mergeMode !== "none"`). */
	mergeTool?: "finish_wf" | "worktree";
	/** Exact target ID for `mergeTool` (populated ONLY when `readyToSettle === true` and `mergeMode !== "none"`). */
	mergeId?: string;
	/** Exact tool required to settle/close the workflow (populated ONLY when `readyToSettle === true`). */
	settleTool?: "finish_wf";
	/** Exact workflow ID for `settleTool` (populated ONLY when `readyToSettle === true`). */
	settleId?: string;
}

export interface GetWfJsonSettlement {
	/** Objective settlement/merge mechanics for this workflow (never a prescriptive recommendation to merge). */
	automatic?: boolean;
	readyToSettle?: boolean;
	settlementMode?: WorkflowSettlementMode;
	mergeMode?: "finish_wf" | "worktree_then_finish_wf" | "none";
	mergeTool?: "finish_wf" | "worktree";
	mergeId?: string;
	settleTool?: "finish_wf";
	settleId?: string;
	diff?: { files: number; added: number; deleted: number; binary?: number; touchedFiles?: string[]; provenance: "observed" };
	/** Set to `"unknown"` when the workflow has a worktree whose diff could not be observed. */
	diffStatus?: "unknown";
	drift?: { aheadCommits: number; diverged: boolean; overlappingFiles: string[]; summary?: string; provenance: "observed" };
	runtimeChecks?: {
		passed: number;
		failed: number;
		stale: number;
		unknown?: number;
		provenance: "observed";
		freshness: FactFreshness;
	};
	selfReportedChecks?: string;
	evaluation?: {
		status: "pass" | "fail" | "pending" | "blocked";
		provenance: "reported";
		artifactRev?: string;
		artifactDigest?: string;
		freshness?: NodeContentFreshness;
	};
	/** Content-addressed Git tree verification provenance across bg_task, run gates, and review attestations. */
	provenance?: DeliveryTreeProvenance;
}

export interface GetWfJsonIntegrationItem {
	status: "clean" | "conflict" | "unknown";
	overlappingFiles: string[];
	conflictingFiles: string[];
	dirty?: boolean;
	error?: string;
}

export type GetWfJsonIntegrationSkipReason =
	| "archived"
	| "no_worktree"
	| "worktree_missing"
	| "department_worktree"
	| "duplicate_worktree";

export interface GetWfJsonIntegrationSkippedItem {
	id: string;
	reason: GetWfJsonIntegrationSkipReason;
}

export interface GetWfJsonIntegrationPreview {
	ok: boolean;
	verdict: "clean" | "conflict" | "unknown" | "none";
	mode: "squash" | "no-ff" | "linear";
	baseBranch: string;
	baseHead?: string;
	baseDirty: boolean;
	/** Workflow IDs that actually participated in the integration preview (in preview order). */
	included: string[];
	/** Candidate/requested workflows excluded from the integration preview, with objective reasons. */
	skipped: GetWfJsonIntegrationSkippedItem[];
	sequence: string[];
	cleanOrder: string[];
	heldBack: string[];
	/** Per-workflow preview array (omitted when already attached directly onto `workflows[i].integration` to avoid duplication). */
	individual?: Array<GetWfJsonIntegrationItem & { id: string }>;
	combined: Array<{
		fromLabel: string;
		toId: string;
		status: "clean" | "conflict" | "unknown";
		overlappingFiles: string[];
		conflictingFiles: string[];
		error?: string;
	}>;
	error?: string;
}

export interface GetWfJsonWorkflow {
	id: string;
	name?: string;
	status: "running" | "awaiting_settlement" | "blocked" | "completed" | "cancelled";
	archived?: boolean;
	owner: string;
	ownerDepartment: string;
	parentWfId?: string;
	round: number;
	reworkCount: number;
	topologyVersion?: number;
	topologyHistory?: GraphTopologyRevision[];
	hasWorktree: boolean;
	/** Explicit workspace & Git revision reference produced by this workflow's latest write step. */
	workspace?: GraphWorkspaceRef;
	/** Current workflow content revision (`{ rev: "c5", digest: "git:..." }`), when tracked and readable. */
	currentRevision?: { rev?: string; digest: string };
	/** Set to `"unknown"` when a tracked worktree's live content could not be inspected. */
	contentFreshness?: "unknown";
	baseSync?: GraphWorkflowBaseSync & { checksStale: boolean };
	contributors: string[];
	createdAt: number;
	roundStartedAt?: number;
	updatedAt: number;
	idleMs: number;
	entryNodes: string[];
	outputNodes: string[];
	/** Node records (omitted in `detail: "compact"` overview/batch triage views). */
	nodes?: GetWfJsonNode[];
	/** Compact triage fields (populated in `detail: "compact"` or when structurally degraded by `maxChars`). */
	progress?: string;
	verdict?: "pass" | "fail";
	freshness?: FactFreshness;
	blocker?: string;
	risksCount?: number;
	drift?: string;
	diffSummary?: string;
	reason?: string;
	notes?: Record<string, string[]>;
	/** Aggregated structured deliverable output (populated in ready/decisions/single JSON views or when include=["deliverables"]). */
	output?: GetWfJsonOutput;
	settlement?: GetWfJsonSettlement;
	/** Per-workflow read-only merge-tree preview against base (populated when include=["integration"]). */
	integration?: GetWfJsonIntegrationItem;
}

export type PoolLifecycle = "standing" | "temporary";
export type PoolContextPolicy = "reset_per_task" | "cumulative" | "distilled_per_wf_affinity";

export interface GetWfJsonPoolReleaseBlockers {
	queuedTasks: number;
	openTasks: number;
	liveWorkflows: number;
	unmergedWorktrees: number;
	/** Active (queued + running) bg_task count blocking release. */
	runningBgTasks: number;
}

export interface GetWfJsonPoolRelease {
	/** `"department"` when inside a temporary department (stays warm across waves until the department dissolves); `"drain"` when standalone temporary. */
	scope: "drain" | "department";
	/** Holding temporary department name when `scope === "department"`. */
	department?: string;
	/** Whether at least one pool task has settled and armed the auto-dissolve sweep. */
	armed: boolean;
	/** Whether the pool can still accept new `create_wf` / rework dispatches right now. */
	acceptingWork: boolean;
	/** Live (`running` | `awaiting_settlement` | `blocked`) workflow IDs referencing this pool or its members. */
	liveWorkflowIds: string[];
	/** Exact blocker counts currently preventing auto-dissolution. */
	blockers: GetWfJsonPoolReleaseBlockers;
	/** Concise objective release-condition summary. */
	condition: string;
}

export interface GetWfJsonPool {
	name: string;
	role: "worker" | "reviewer" | "explorer";
	department: string;
	temporary: boolean;
	/** Explicit lifecycle axis (`"standing"` vs `"temporary"`), orthogonal to `role` and `contextPolicy`. */
	lifecycle: PoolLifecycle;
	/** Explicit context behavior axis for members of this pool (`explorer` resets per task even when `standing`). */
	contextPolicy: PoolContextPolicy;
	/** Whether this pool can accept new `create_wf` / rework dispatches right now. */
	acceptingWork: boolean;
	total: number;
	active: number;
	available: number;
	queued: number;
	members: string[];
	/** Populated for `temporary: true` pools: remaining live references, blocker counts, and auto-release condition. */
	release?: GetWfJsonPoolRelease;
}

export interface GetWfJsonDepartment {
	name: string;
	parent: string;
	manager?: string;
	managerCodename?: string;
	managerPaused?: boolean;
	/** Whether the sitting non-paused manager currently has an active task or owns a live workflow. */
	managerActive?: boolean;
	temporary: boolean;
	totalStaff: number;
	activeStaff: number;
	availableStaff: number;
	queuedPoolTasks: number;
	readyOutputs: number;
	readyUnitIds: string[];
	dirtyWorkingTree?: boolean;
	unknownUnitIds?: string[];
	units?: SerializedDepartmentUnit[];
	dependencies?: Array<{ from: string; to: string; provenance: "observed" | "derived"; reason: "workflow" | "patch" }>;
}

export interface GetWfJsonMember {
	name: string;
	codename: string;
	role: string;
	department: string;
	pool?: string;
	temporary: boolean;
	allocation: "assigned" | "available";
	execution: string;
	taskId?: string;
	activity?: string;
	silentMs?: number;
	paused?: boolean;
}

export interface GetWfJsonTask {
	taskId: string;
	workflowId?: string;
	workflowNodeId?: string;
	target: string;
	assigner: string;
	state: string;
	title?: string;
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
}

export interface GetWfJsonPlanStep {
	title: string;
	status: "pending" | "in_progress" | "done";
}

export interface GetWfJsonMissingWorkflow {
	id: string;
	code: "NOT_FOUND" | "OUT_OF_SCOPE";
}

export interface GetWfJsonVerificationRun {
	id: string;
	status: "queued" | "running" | "passed" | "failed" | "cancelled" | "timed_out";
	label?: string;
	command?: string;
	/** Target identifier (`snap-*`, `wf-*`, or `dirLabel`). */
	target: string;
	elapsedMs: number;
	/** Snapshot Git tree SHA (when targeting a `snap-*`). */
	tree?: string;
	/** Short Git commit SHA captured when the verification ran. */
	commit?: string;
	tainted?: boolean;
}

export interface GetWfJsonActiveMember {
	name: string;
	codename: string;
	role: string;
	taskId?: string;
	workflowId?: string;
	elapsedMs?: number;
}

export interface GetWfJsonDecisionChangesSummary {
	deliveries: number;
	newlyBlocked: number;
	workflowsAdded: number;
	workflowsRemoved: number;
	workflowsUpdated: number;
	departmentOutputsChanged: number;
	verificationsCompleted: number;
	lines: string[];
}

export interface GetWfJsonCapacity {
	workersBusy: number;
	workersTotal: number;
	bgRunning: number;
	poolQueued: number;
	/** Live workflows directly owned by the caller. */
	ownedWorkflows: number;
	/** Owned live workflows currently waiting on the caller (`awaiting_settlement` + `blocked`). */
	awaitingDecision: number;
	/** Owned live workflows currently in rework (`round > 1`, `reworkCount > 0`, or at least one fired loop back-edge). */
	reworkingWorkflows: number;
	/** Distinct live isolated pipeline worktrees held by the caller's owned workflows. */
	ownedWorktrees: number;
	/** Direct subordinate managers currently active (assigned a task or owning a live workflow). */
	managersActive: number;
	/** Direct subordinate managers currently seated and not paused. */
	managersTotal: number;
}

export interface OwnedWorkflowLoad {
	ownedWorkflows: number;
	readyWorkflows: number;
	blockedWorkflows: number;
	awaitingDecision: number;
	reworkingWorkflows: number;
	ownedWorktrees: number;
}

/** Objective orchestration & workflow-topology rollup surfaced on demand in `get_wf({ section: "decisions" })`. */
export interface GetWfJsonOrchestration {
	/** Window over which cumulative counts are aggregated (`"current_task"` when bounded by an active root/assigned task, else `"team_history"`). */
	window: "current_task" | "team_history";
	/** Epoch ms of the active task window start when `window === "current_task"`. */
	windowSince?: number;
	/** Live direct-tier reports under the caller (excluding staff inside delegated child departments). */
	directMembers: number;
	/** Live directly-owned workflows currently running. */
	activeWorkflows: number;
	/** Live directly-owned workflows currently awaiting settlement. */
	awaitingSettlement: number;
	/** Total actionable items awaiting caller decision right now (awaiting_settlement + blocked workflows + actionable standalone tasks). */
	pendingDecisions: number;
	/** Cumulative workflow topology breakdown over directly-owned workflows in the window (live + archived). */
	topology: {
		singleNode: number;
		multiNode: number;
		automaticGates: number;
		automaticRetries: number;
	};
	/** Cumulative manual rework rounds (`reworkCount` = `round - 1`) across directly-owned workflows in the window. */
	manualReworkRounds: number;
	/** Peak number of concurrently open directly-owned workflows observed within the window. */
	peakOpenWorkflows: number;
}

export interface GetWfJsonTemplateRebindIssue {
	nodeId: string;
	target: string;
	reason: "member_missing" | "pool_missing" | "dept_vacant" | "direct_chain_gated" | "out_of_scope";
}

export interface GetWfJsonTemplateEntry {
	wfId: string;
	name?: string;
	source: "live" | "archived";
	status: string;
	lastUsedAt: number;
	uses: number;
	nodeCount: number;
	edgeCount: number;
	loopCount: number;
	joinCount: number;
	/** Concise topological flow summary (e.g. `produce(alice) → check(run) → evaluate(pool:rev) [loop: evaluate→produce max=2]`). */
	flow: string;
	/** Node IDs in topological order. */
	nodes: string[];
	/** True when every non-independent agent node retains its static `goal` (directly cloneable via `fromWfId`). */
	complete: boolean;
	/** Agent node IDs missing `goal` on legacy archive skeletons (present only when `!complete`). */
	missingGoals?: string[];
	/** Supported override shape for `create_wf({ fromWfId })`. */
	overrideMode: "top_level_or_nodes" | "nodes";
	/** Sole entry agent node ID when `overrideMode === "top_level_or_nodes"`. */
	soleEntryAgent?: string;
	/** Agent node IDs that can be patched via `nodes: { <id>: { ... } }`. */
	agentNodes: string[];
	/** Targets that no longer resolve in the current team/scope and need rebinding before cloning. */
	rebindNeeded?: GetWfJsonTemplateRebindIssue[];
}

export interface GetWfJsonSnapshot {
	schemaVersion: 1;
	scope: { actor: string; role: string; department: string };
	section: string;
	generatedAt: number;
	/** Single-lookup workflow (only populated when `wfId` matches a workflow). */
	workflow?: GetWfJsonWorkflow;
	/** Single-node lookup (`wfId: "<wfId>/<nodeId>"` or `"<wfId>#<nodeId>"`). */
	node?: GetWfJsonNode & {
		wfId: string;
		workflowStatus: string;
		workflowName?: string;
		archived?: boolean;
		currentRevision?: { rev?: string; digest: string };
		contentFreshness?: "unknown";
	};
	/** Single-lookup task (only populated when `wfId` matches a direct/step task). */
	task?: GetWfJsonTask;
	/** Visible live (and, in `batch`, archived) workflows (filtered by `section` when `ready` / `decisions`). */
	workflows?: GetWfJsonWorkflow[];
	/** Missing or out-of-scope IDs reported on non-integration `wfIds` batch reads (omitted when empty). */
	missing?: GetWfJsonMissingWorkflow[];
	/** Compact capacity & objective coordination-load rollup (populated on lean `ready`/`decisions` or `detail: "compact"` snapshots). */
	capacity?: GetWfJsonCapacity;
	/** Visible pools in scope (direct-tier for Boss; own department for Manager; omitted in lean `ready`/`decisions`). */
	pools?: GetWfJsonPool[];
	/** Direct child departments in scope (hierarchically folded). */
	departments?: GetWfJsonDepartment[];
	/** Direct-tier visible members with Allocation × Execution separated (omitted in lean `ready`/`decisions`). */
	members?: GetWfJsonMember[];
	/** Visible open tasks in scope (excluding terminal/superseded/auto-closing ghost rows). */
	tasks?: GetWfJsonTask[];
	/** Running and recent background verification runs owned by the caller (populated in `section === "decisions"`). */
	verifications?: GetWfJsonVerificationRun[];
	/** Currently executing members in scope with task/workflow & elapsed time (populated in `section === "decisions"`). */
	activeMembers?: GetWfJsonActiveMember[];
	/** Compact objective delta summary since the caller's previous `get_wf` view (populated in `section === "decisions"` when changed). */
	changesSummary?: GetWfJsonDecisionChangesSummary;
	/** Objective orchestration & topology load rollup for Boss / sitting Manager (populated in `section === "decisions"`). */
	orchestration?: GetWfJsonOrchestration;
	/** Boss/member plan view (populated when `section === "plan"`). */
	plan?: {
		/** First active Boss root plan, or the only visible root plan (kept for compatibility with single-root consumers). */
		root?: { taskId: string; title?: string; steps: GetWfJsonPlanStep[] };
		/** All visible Boss root plans when several root tasks are open (omitted otherwise). */
		roots?: Array<{ taskId: string; title?: string; steps: GetWfJsonPlanStep[] }>;
		members: Array<{ member: string; taskId: string; title?: string; steps: GetWfJsonPlanStep[] }>;
	};
	/** Runtime capability & dynamic restriction view (populated when `section === "capabilities"`). */
	capabilities?: GetWfJsonCapabilities;
	/** Reusable recent workflow topologies in scope (populated when `section === "templates"`). */
	templates?: GetWfJsonTemplateEntry[];
	/** Process-level runtime drift snapshot (populated on overview snapshots ONLY when `runtime.drifted === true`). */
	runtime?: RuntimeVersionSnapshot;
	/** Ordered batch zero-side-effect integration preview (populated when `include` contains `"integration"`). */
	integration?: GetWfJsonIntegrationPreview;
	/** Host gate-queue load snapshot (when available). */
	gateQueue?: { running: number; maxConcurrency: number; queued: number; throttled: boolean };
	/** True when `maxChars` triggered structural degradation to stay within budget while preserving valid JSON. */
	truncated?: boolean;
	/** Sections/fields progressively omitted when `truncated === true`. */
	omitted?: string[];
}

export function serializeIntegrationPreviewForJson(
	preview: {
		ok: boolean;
		verdict: "clean" | "conflict" | "unknown" | "none";
		mode: "squash" | "no-ff" | "linear";
		baseBranch: string;
		baseHead?: string;
		baseDirty: boolean;
		sequence: string[];
		cleanOrder: string[];
		heldBack: string[];
		individual: ReadonlyArray<{
			id: string;
			status: "clean" | "conflict" | "unknown";
			overlappingFiles: string[];
			conflictingFiles: string[];
			dirty?: boolean;
			error?: string;
		}>;
		combined: ReadonlyArray<{
			fromLabel: string;
			toId: string;
			status: "clean" | "conflict" | "unknown";
			overlappingFiles: string[];
			conflictingFiles: string[];
			error?: string;
		}>;
		error?: string;
	},
	coverage?: {
		included?: readonly string[];
		skipped?: readonly GetWfJsonIntegrationSkippedItem[];
		omitIndividual?: boolean;
	},
): GetWfJsonIntegrationPreview {
	return {
		ok: preview.ok,
		verdict: preview.verdict,
		mode: preview.mode,
		baseBranch: preview.baseBranch,
		...(preview.baseHead ? { baseHead: preview.baseHead } : {}),
		baseDirty: preview.baseDirty,
		included: coverage?.included ? [...coverage.included] : [...preview.sequence],
		skipped: coverage?.skipped ? coverage.skipped.map((s) => ({ id: s.id, reason: s.reason })) : [],
		sequence: [...preview.sequence],
		cleanOrder: [...preview.cleanOrder],
		heldBack: [...preview.heldBack],
		...(coverage?.omitIndividual
			? {}
			: {
					individual: preview.individual.map((item) => ({
						id: item.id,
						status: item.status,
						overlappingFiles: [...item.overlappingFiles],
						conflictingFiles: [...item.conflictingFiles],
						...(item.dirty !== undefined ? { dirty: item.dirty } : {}),
						...(item.error ? { error: redactCommandSecrets(item.error) } : {}),
					})),
				}),
		combined: preview.combined.map((step) => ({
			fromLabel: step.fromLabel,
			toId: step.toId,
			status: step.status,
			overlappingFiles: [...step.overlappingFiles],
			conflictingFiles: [...step.conflictingFiles],
			...(step.error ? { error: redactCommandSecrets(step.error) } : {}),
		})),
		...(preview.error ? { error: redactCommandSecrets(preview.error) } : {}),
	};
}

/**
 * Strict allowlist for the first team build on an empty roster: only read-only investigation, Ordon team control,
 * `codemode` (its inner sub-calls still re-enter `tool_call`) and strictly non-writing context-management tools are let
 * through; any unlisted external/third-party tool is blocked before the first members are on the roster.
 * Shared as a single source of truth between `draftToolGate` and `buildCapabilitiesSnapshot`.
 */
export const FIRST_BATCH_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
	"read",
	"grep",
	"find",
	"ls",
	"codemode",
	"create_wf",
	"update_wf",
	"get_wf",
	"finish_wf",
	"plan",
	"hire",
	"fire",
	"dept",
	"pool",
	"talk",
	"wait",
	"pause",
	"resume",
	"board",
	"note",
	"worktree",
	"compress",
	"search_context",
	"acp_status",
	"acp_cache",
	"acp_rule",
]);

export interface CapabilitiesSnapshotInput {
	role: string;
	department: string;
	codemode: boolean;
	paused: boolean;
	emptyTeamBootstrap?: boolean;
	activeIsolatedWorktrees?: readonly string[];
	departmentWorktreeRequired?: boolean;
	readOnlyTask?: boolean;
	deliveredFrozenTaskId?: string;
	/** Live Pi tool registry (`getAllTools()` + `getActiveTools()`); when omitted, unverified tools report `"unknown"`. */
	liveRegistry?: LiveToolRegistrySnapshot;
	/** Optional runtime version introspection override (defaults to live `inspectRuntimeVersion()`). */
	runtime?: RuntimeVersionSnapshot;
}

const ORDON_TOOLS_BY_ROLE: Readonly<Record<string, readonly string[]>> = {
	boss: [
		"create_wf",
		"update_wf",
		"finish_wf",
		"get_wf",
		"talk",
		"board",
		"note",
		"plan",
		"hire",
		"fire",
		"dept",
		"pool",
		"worktree",
		"bg_task",
		"pause",
		"resume",
		"wait",
	],
	manager: [
		"create_wf",
		"update_wf",
		"finish_wf",
		"get_wf",
		"talk",
		"board",
		"note",
		"plan",
		"hire",
		"fire",
		"dept",
		"pool",
		"worktree",
		"bg_task",
		"deliver",
		"report",
		"wait",
	],
	worker: ["get_wf", "talk", "plan", "worktree", "deliver", "report", "wait"],
	reviewer: ["get_wf", "talk", "plan", "deliver", "report", "wait"],
	explorer: ["get_wf", "talk", "plan", "deliver", "report", "wait"],
};

const BASE_READ_TOOLS = ["read", "grep", "find", "ls"] as const;
const BASE_WRITE_TOOLS = ["write", "edit"] as const;
const CORE_HOST_TOOLS = ["read", "grep", "find", "ls", "write", "edit", "bash", "powershell", "codemode"] as const;

function applyOrdonToolPolicy(
	name: string,
	baseExposure: GetWfJsonCapabilityTool["exposure"],
	ctx: {
		role: string;
		isReadOnlyRole: boolean;
		paused: boolean;
		emptyTeamBootstrap: boolean;
		activeWts: readonly string[];
		departmentWorktreeRequired: boolean;
		deliveredFrozenTaskId?: string;
		readOnlyTask: boolean;
	},
): Omit<GetWfJsonCapabilityTool, "name"> | undefined {
	if (ctx.isReadOnlyRole) {
		if (name === "write" || name === "edit") {
			return { status: "unavailable", exposure: "none", code: "READ_ONLY_ROLE", reason: `${ctx.role} is read-only` };
		}
		if (isMcpToolName(name)) {
			return { status: "unavailable", exposure: "none", code: "READ_ONLY_ROLE", reason: `${ctx.role} cannot call external MCP tools` };
		}
		if (ctx.role === "explorer" && isBiliToolName(name)) {
			return { status: "unavailable", exposure: "none", code: "READ_ONLY_ROLE", reason: "explorer disables bili tools" };
		}
		if (name === "bash" || name === "powershell") {
			return { status: "restricted", exposure: baseExposure, code: "READ_ONLY_ROLE", reason: "read-only sandbox" };
		}
	}

	if (ctx.paused && (name === "create_wf" || name === "bg_task")) {
		return { status: "restricted", exposure: baseExposure, code: "PAUSED", reason: "team paused" };
	}

	if (ctx.emptyTeamBootstrap) {
		if (name === "create_wf") {
			return {
				status: "restricted",
				exposure: baseExposure,
				code: "EMPTY_TEAM_BOOTSTRAP",
				reason: 'only target="boss" root creation allowed before hire',
			};
		}
		if (name === "talk" || name === "worktree" || name === "bg_task") {
			return { status: "restricted", exposure: baseExposure, code: "EMPTY_TEAM_BOOTSTRAP", reason: "blocked before first hire" };
		}
		if (name === "write" || name === "edit") {
			return { status: "restricted", exposure: baseExposure, code: "EMPTY_TEAM_BOOTSTRAP", reason: "team is empty" };
		}
		if (name === "bash" || name === "powershell") {
			return { status: "restricted", exposure: baseExposure, code: "EMPTY_TEAM_BOOTSTRAP", reason: "read-only sandbox before hire" };
		}
		if (!FIRST_BATCH_ALLOWED_TOOLS.has(name)) {
			return { status: "restricted", exposure: baseExposure, code: "EMPTY_TEAM_BOOTSTRAP", reason: "blocked before first hire" };
		}
	}

	if (ctx.role === "boss" && ctx.activeWts.length > 0 && (name === "write" || name === "edit")) {
		return {
			status: "restricted",
			exposure: baseExposure,
			code: "ACTIVE_ISOLATED_WORKTREES",
			reason: `${ctx.activeWts.length} active isolated worktree(s) exist`,
			related: [...ctx.activeWts],
		};
	}

	if (ctx.role === "manager" && ctx.departmentWorktreeRequired) {
		if (name === "write" || name === "edit") {
			return {
				status: "restricted",
				exposure: baseExposure,
				code: "DEPARTMENT_WORKTREE_REQUIRED",
				reason: "department worktree not initialized",
			};
		}
		if (name === "bash" || name === "powershell") {
			return {
				status: "restricted",
				exposure: baseExposure,
				code: "DEPARTMENT_WORKTREE_REQUIRED",
				reason: "read-only on root until worktree init",
			};
		}
	}

	if (ctx.deliveredFrozenTaskId) {
		if (name === "write" || name === "edit") {
			return {
				status: "restricted",
				exposure: baseExposure,
				code: "WORKTREE_FROZEN_DELIVERED",
				reason: "worktree frozen after deliver",
				related: [ctx.deliveredFrozenTaskId],
			};
		}
		if (name === "bash" || name === "powershell") {
			return {
				status: "restricted",
				exposure: baseExposure,
				code: "WORKTREE_FROZEN_DELIVERED",
				reason: "read-only after deliver",
				related: [ctx.deliveredFrozenTaskId],
			};
		}
	}

	if (ctx.readOnlyTask) {
		if (name === "write" || name === "edit") {
			return { status: "restricted", exposure: baseExposure, code: "READ_ONLY_TASK", reason: "active task is read-only" };
		}
		if (name === "bash" || name === "powershell") {
			return { status: "restricted", exposure: baseExposure, code: "READ_ONLY_TASK", reason: "read-only task" };
		}
	}

	return undefined;
}

export function buildCapabilitiesSnapshot(input: CapabilitiesSnapshotInput): GetWfJsonCapabilities {
	const role = input.role || "worker";
	const department = input.department.trim();
	const paused = input.paused === true;
	const runtime = input.runtime ?? inspectRuntimeVersion();
	const isReadOnlyRole = role === "reviewer" || role === "explorer";
	const activeWts = [...(input.activeIsolatedWorktrees ?? [])];
	const restrictions: GetWfJsonCapabilities["restrictions"] = [];

	if (input.emptyTeamBootstrap) {
		restrictions.push({
			code: "EMPTY_TEAM_BOOTSTRAP",
			summary: "Team is empty: root write/edit and mutating shell commands are blocked until hire() forms the team.",
		});
	}
	if (paused) {
		restrictions.push({
			code: "PAUSED",
			summary: "Team is paused: creating new workflows or starting bg_task is blocked until resume().",
		});
	}
	if (activeWts.length > 0 && role === "boss") {
		restrictions.push({
			code: "ACTIVE_ISOLATED_WORKTREES",
			summary: `${activeWts.length} active isolated worktree(s) restrict direct root write/edit.`,
			related: activeWts,
		});
	}
	if (isReadOnlyRole) {
		restrictions.push({
			code: "READ_ONLY_ROLE",
			summary: `${role} is a read-only role: write/edit are unavailable and bash is restricted read-only.`,
		});
	}
	if (input.departmentWorktreeRequired && role === "manager") {
		restrictions.push({
			code: "DEPARTMENT_WORKTREE_REQUIRED",
			summary: 'Department has no active worktree yet: root write/edit and mutating bash are blocked until worktree({ action: "init" }).',
		});
	}
	if (input.readOnlyTask) {
		restrictions.push({
			code: "READ_ONLY_TASK",
			summary: "Active task is marked read-only: write/edit and mutating bash are blocked.",
		});
	}
	if (input.deliveredFrozenTaskId) {
		restrictions.push({
			code: "WORKTREE_FROZEN_DELIVERED",
			summary: `Delivered task ${input.deliveredFrozenTaskId} worktree is frozen read-only awaiting settlement.`,
			related: [input.deliveredFrozenTaskId],
		});
	}

	const ordonNames = ORDON_TOOLS_BY_ROLE[role] ?? ORDON_TOOLS_BY_ROLE.worker!;
	const policyCtx = {
		role,
		isReadOnlyRole,
		paused,
		emptyTeamBootstrap: input.emptyTeamBootstrap === true,
		activeWts,
		departmentWorktreeRequired: input.departmentWorktreeRequired === true,
		...(input.deliveredFrozenTaskId ? { deliveredFrozenTaskId: input.deliveredFrozenTaskId } : {}),
		readOnlyTask: input.readOnlyTask === true,
	};

	const tools: GetWfJsonCapabilityTool[] = [];

	if (input.liveRegistry) {
		// Authoritative path: intersect Pi's live registered tool table (`getAllTools`) + active set (`getActiveTools`)
		// with Pi's codemode reachability rules and Ordon's role/dynamic guards.
		const registered = new Map<string, LiveToolRegistryEntry>();
		for (const entry of input.liveRegistry.allTools) {
			if (entry && typeof entry.name === "string" && entry.name.trim()) {
				registered.set(entry.name, entry);
			}
		}
		const activeSet = new Set(input.liveRegistry.activeTools);
		const cmEntry = registered.get("codemode");
		const effectiveCodemode = Boolean(cmEntry && cmEntry.exposure !== "hidden" && activeSet.has("codemode"));
		const codemodeOnlyMode = effectiveCodemode && input.liveRegistry.codemodeMode === "only";

		const orderedNames: string[] = [];
		const seen = new Set<string>();
		const pushIfRegistered = (name: string) => {
			if (!seen.has(name) && registered.has(name)) {
				seen.add(name);
				orderedNames.push(name);
			}
		};
		for (const name of ordonNames) pushIfRegistered(name);
		for (const name of CORE_HOST_TOOLS) pushIfRegistered(name);
		const extraNames = [...registered.keys()].filter((n) => !seen.has(n)).sort();
		for (const name of extraNames) pushIfRegistered(name);

		for (const name of orderedNames) {
			const entry = registered.get(name)!;
			const isActive = activeSet.has(name);
			const rawExp = entry.exposure;
			// Exact Pi AgentSession._getCallableTools + prepareCodemodeLoadout semantics:
			// - codemode calls active `direct` tools plus registered `codemode`/`deferred` tools (never `codemode` itself).
			// - model calls active non-`hidden` tools, except `direct` tools hidden under `codemode.mode === "only"`.
			const callableInCodemode =
				effectiveCodemode &&
				name !== "codemode" &&
				(rawExp === "codemode" || rawExp === "deferred" || (rawExp === "direct" && isActive));
			const declaredToModel =
				isActive && rawExp !== "hidden" && !(codemodeOnlyMode && rawExp === "direct" && callableInCodemode);

			const exposure: GetWfJsonCapabilityTool["exposure"] =
				declaredToModel && callableInCodemode
					? "model + codemode"
					: declaredToModel
						? "model-only"
						: callableInCodemode
							? "codemode-only"
							: "none";

			if (exposure === "none") {
				const roleBlock = isReadOnlyRole ? applyOrdonToolPolicy(name, "none", policyCtx) : undefined;
				if (roleBlock?.status === "unavailable") {
					tools.push({ name, ...roleBlock });
				} else if (rawExp === "hidden") {
					tools.push({ name, status: "unavailable", exposure: "none", reason: "hidden in host session" });
				} else if ((rawExp === "codemode" || rawExp === "deferred") && !effectiveCodemode) {
					tools.push({
						name,
						status: "unavailable",
						exposure: "none",
						code: "CODEMODE_DISABLED",
						reason: "codemode inactive",
					});
				} else {
					tools.push({ name, status: "unavailable", exposure: "none", reason: "not active in current session" });
				}
				continue;
			}

			const policy = applyOrdonToolPolicy(name, exposure, policyCtx);
			if (policy) {
				tools.push({ name, ...policy });
			} else {
				tools.push({ name, status: "available", exposure });
			}
		}

		return {
			role,
			department,
			registrySource: "live",
			codemode: effectiveCodemode,
			paused,
			runtime,
			restrictions,
			tools,
		};
	}

	// Fallback when no live Pi tool registry is reachable (e.g., headless runtime or host querying a remote member):
	// never claim `"available"` for tools whose registration/activation cannot be verified; report `"unknown"` honestly
	// while still surfacing Ordon's known role and dynamic restrictions.
	const codemode = input.codemode !== false;
	const ordonSet = new Set(ordonNames);
	const fallbackNames = [...ordonNames, ...BASE_READ_TOOLS, ...BASE_WRITE_TOOLS, "bash"];

	for (const name of fallbackNames) {
		const isOrdonModelOnly = ordonSet.has(name) && name !== "get_wf";
		const fallbackExposure: GetWfJsonCapabilityTool["exposure"] = isOrdonModelOnly
			? "model-only"
			: name === "get_wf" && !codemode
				? "model-only"
				: "unknown";
		const policy = applyOrdonToolPolicy(name, fallbackExposure, policyCtx);
		if (policy) {
			tools.push({ name, ...policy });
		} else {
			tools.push({
				name,
				status: "unknown",
				exposure: fallbackExposure,
				reason: "host tool registry unavailable",
			});
		}
	}

	return {
		role,
		department,
		registrySource: "unavailable",
		codemode,
		paused,
		runtime,
		restrictions,
		tools,
	};
}

export function formatCapabilitiesText(cap: GetWfJsonCapabilities): string {
	const lines: string[] = [
		"[CAPABILITIES]",
		`Role: ${cap.role} · Dept: ${cap.department || "(root)"} · Codemode: ${cap.codemode ? "on" : "off"} · Paused: ${cap.paused ? "yes" : "no"} · Registry: ${cap.registrySource}`,
	];
	if (cap.runtime) {
		if (cap.runtime.drifted) {
			const loadedShort = cap.runtime.loadedCommit?.slice(0, 8) ?? "unknown";
			const headShort = cap.runtime.sourceHead?.slice(0, 8) ?? "unknown";
			const dirtyTag = cap.runtime.loadedDirty ? ", dirty at load" : "";
			lines.push(
				`Runtime loaded: ${loadedShort} (v${cap.runtime.packageVersion}, ${cap.runtime.loadedFrom}${dirtyTag})`,
				`Source HEAD:    ${headShort}`,
				`Runtime drift:  ${formatRuntimeDriftDelta(cap.runtime)}`,
			);
		} else {
			lines.push(`Runtime: ${cap.runtime.summary}`);
		}
	}
	if (cap.restrictions.length > 0) {
		lines.push("", "Active restrictions:");
		for (const r of cap.restrictions) {
			const rel = r.related?.length ? ` (${r.related.slice(0, 6).join(", ")}${r.related.length > 6 ? ` +${r.related.length - 6} more` : ""})` : "";
			lines.push(`- [${r.code}] ${r.summary}${rel}`);
		}
	}
	lines.push("", "Tools:");
	for (const tool of cap.tools) {
		const nameCol = tool.name.padEnd(11);
		const statusCol = tool.status.padEnd(11);
		const expCol = tool.exposure.padEnd(16);
		const codePart = tool.code ? `[${tool.code}]` : "";
		const reasonPart = tool.reason ? (codePart ? ` ${tool.reason}` : tool.reason) : "";
		const relPart = tool.related?.length
			? ` (${tool.related.slice(0, 4).join(", ")}${tool.related.length > 4 ? ` +${tool.related.length - 4}` : ""})`
			: "";
		const detail = codePart || reasonPart || relPart ? `  ${codePart}${reasonPart}${relPart}` : "";
		lines.push(`- ${nameCol} ${statusCol} ${expCol}${detail}`);
	}
	return lines.join("\n");
}

function redactShort(text: string | undefined, maxChars = 240): string | undefined {
	if (!text?.trim()) return undefined;
	return clipText(redactCommandSecrets(text.trim()), maxChars, "…");
}

/** Normalize a displayed path to a project-root-relative form when it is absolute (both Host and Rack `get_wf` path fields). */
export function relOutputPath(path: string | undefined, projectRoot: string | undefined): string | undefined {
	if (!path?.trim()) return undefined;
	const clean = path.trim();
	return projectRoot && isAbsolute(clean) ? relative(projectRoot, clean) : clean;
}

function summarizeRuntimeChecks(input: SettlementWorkflowInput): GetWfJsonSettlement["runtimeChecks"] {
	let passed = 0;
	let failed = 0;
	let stale = 0;
	let unknown = 0;
	const coveredRunCmds = new Set<string>();
	const roundChecksStale = isWorkflowVerificationStaleAfterSync(input.wf);
	const liveDigest = input.liveContentDigest?.trim() || undefined;
	const unreadable = input.contentDigestUnreadable === true;
	for (const id of input.wf.nodeOrder) {
		const n = Object.hasOwn(input.wf.nodes, id) ? input.wf.nodes[id] : undefined;
		if (!n || n.kind !== "run" || !n.gateResults?.length) continue;
		const hasDigestStamp = Boolean(n.artifactDigest || n.artifactStaleOnComplete);
		const runFreshness = unreadable
			? "unknown"
			: roundChecksStale
				? "stale"
				: hasDigestStamp
					? evaluateNodeContentFreshness(input.wf, n, liveDigest)
					: "fresh";
		for (const r of n.gateResults) {
			if (runFreshness === "unknown") {
				unknown += 1;
				continue;
			}
			if (runFreshness === "stale") {
				stale += 1;
				continue;
			}
			coveredRunCmds.add(r.command.trim().replace(/\s+/g, " "));
			if (r.ok) passed += 1;
			else failed += 1;
		}
	}
	const liveFp = input.liveFingerprint?.trim() || undefined;
	const latestByKey = new Map<string, NonNullable<SettlementWorkflowInput["verificationEntries"]>[number]>();
	for (const entry of input.verificationEntries ?? []) {
		if (!isTrustworthyVerificationCommand(entry.command)) continue;
		const key = `${entry.relCwd}\0${entry.normalizedCommand}`;
		const prev = latestByKey.get(key);
		if (!prev || entry.at >= prev.at) latestByKey.set(key, entry);
	}
	for (const entry of latestByKey.values()) {
		if (unreadable) {
			unknown += 1;
			continue;
		}
		let freshness: "fresh" | "stale" | "unknown";
		if (liveDigest && entry.contentDigest) {
			freshness = entry.contentDigest === liveDigest ? "fresh" : "stale";
		} else if (liveFp) {
			freshness = entry.fingerprint === liveFp ? "fresh" : "stale";
		} else if (input.wf.worktreeId) {
			freshness = "unknown";
		} else {
			freshness = liveDigest ? "unknown" : "fresh";
		}
		if (freshness === "unknown") {
			unknown += 1;
			continue;
		}
		if (freshness === "stale") {
			stale += 1;
			continue;
		}
		if (coveredRunCmds.has(entry.normalizedCommand)) continue;
		if (entry.ok) passed += 1;
		else failed += 1;
	}
	if (passed === 0 && failed === 0 && stale === 0 && unknown === 0) return undefined;
	const freshTotal = passed + failed;
	const freshness: FactFreshness =
		unknown > 0 && freshTotal === 0 && stale === 0
			? "unknown"
			: stale === 0 && unknown === 0
				? "fresh"
				: freshTotal === 0 && unknown === 0
					? "stale"
					: "mixed";
	return {
		passed,
		failed,
		stale,
		...(unknown > 0 ? { unknown } : {}),
		provenance: "observed",
		freshness,
	};
}

function summarizeEvaluation(
	wf: GraphWorkflowRecord,
	liveContentDigest?: string,
	contentDigestUnreadable?: boolean,
): GetWfJsonSettlement["evaluation"] {
	let hasPass = false;
	let hasFail = false;
	let hasBlocked = false;
	let hasPending = false;
	const evalNodes: GraphNodeRecord[] = [];
	for (const id of wf.nodeOrder) {
		const node = Object.hasOwn(wf.nodes, id) ? wf.nodes[id] : undefined;
		if (!node || node.kind !== "agent" || node.state === "skipped") continue;
		const isEval = node.verdict !== undefined || nodeRequiresExplicitVerdict(wf, node);
		if (!isEval) continue;
		evalNodes.push(node);
		if (node.verdict === "fail" || node.state === "failed") hasFail = true;
		else if (node.verdict === "pass" || node.state === "passed") hasPass = true;
		else if (node.state === "blocked") hasBlocked = true;
		else if (node.state !== "done") hasPending = true;
	}
	const status = hasFail ? "fail" : hasBlocked ? "blocked" : hasPending ? "pending" : hasPass ? "pass" : undefined;
	if (!status) return undefined;
	const stampedNodes = evalNodes.filter(
		(n) =>
			(n.verdict === "pass" || n.verdict === "fail" || n.state === "passed" || n.state === "failed") &&
			(n.artifactDigest !== undefined || n.artifactStaleOnComplete === true),
	);
	if (stampedNodes.length === 0) {
		return { status, provenance: "reported" };
	}
	const liveDigest = liveContentDigest?.trim() || undefined;
	const latestEval = stampedNodes[stampedNodes.length - 1]!;
	const freshnesses = stampedNodes.map((n) =>
		contentDigestUnreadable ? "unknown" : evaluateNodeContentFreshness(wf, n, liveDigest),
	);
	const freshness: NodeContentFreshness = freshnesses.includes("stale")
		? "stale"
		: freshnesses.includes("unknown")
			? "unknown"
			: "fresh";
	const revLabel = formatContentRev(latestEval.artifactRev);
	return {
		status,
		provenance: "reported",
		...(revLabel ? { artifactRev: revLabel } : {}),
		...(latestEval.artifactDigest ? { artifactDigest: latestEval.artifactDigest } : {}),
		freshness,
	};
}

function buildWorkflowJsonOutput(
	wf: GraphWorkflowRecord,
	options: {
		projectRoot?: string;
	},
): { output?: GetWfJsonOutput; primaryNodeId?: string } {
	const rawOutputNodes = wf.outputNodes
		.map((id) => (Object.hasOwn(wf.nodes, id) ? wf.nodes[id] : undefined))
		.filter((n): n is GraphNodeRecord => Boolean(n && n.state !== "skipped" && n.state !== "waiting"));
	const outputNodes: GraphNodeRecord[] = [];
	const pushExpandedOutput = (n: GraphNodeRecord, visited: Set<string>): void => {
		if (n.kind === "join" && !visited.has(n.id)) {
			const nextVisited = new Set(visited);
			nextVisited.add(n.id);
			let expandedAny = false;
			for (const e of wf.edges) {
				if (e.back || e.to !== n.id || wf.edgeStates[e.id]?.token !== "fired") continue;
				const src = Object.hasOwn(wf.nodes, e.from) ? wf.nodes[e.from] : undefined;
				if (src && src.state !== "skipped" && src.state !== "waiting") {
					pushExpandedOutput(src, nextVisited);
					expandedAny = true;
				}
			}
			if (expandedAny) {
				outputNodes.push(n);
				return;
			}
		}
		outputNodes.push(n);
	};
	for (const n of rawOutputNodes) pushExpandedOutput(n, new Set());
	const candidates =
		outputNodes.length > 0
			? outputNodes
			: wf.nodeOrder
					.map((id) => (Object.hasOwn(wf.nodes, id) ? wf.nodes[id] : undefined))
					.filter((n): n is GraphNodeRecord =>
						Boolean(n && (n.deliverableBrief || n.outputSummary || n.outputPath)),
					);
	const primary =
		[...candidates].reverse().find((n) => n.kind === "agent" && (n.deliverableBrief || n.outputSummary || n.outputPath)) ??
		candidates[candidates.length - 1];

	const primaryBrief = primary?.deliverableBrief ? sanitizeDeliverableDecisionBrief(primary.deliverableBrief) : undefined;
	const risksSet = new Set<string>();
	const remainingSet = new Set<string>();
	let sawNoKnownRisks = false;
	let fallbackBrief: DeliverableDecisionBrief | undefined;
	for (const id of wf.nodeOrder) {
		const n = Object.hasOwn(wf.nodes, id) ? wf.nodes[id] : undefined;
		if (!n || n.kind !== "agent" || n.state === "skipped") continue;
		const brief = n.deliverableBrief ? sanitizeDeliverableDecisionBrief(n.deliverableBrief) : undefined;
		if (!brief) continue;
		fallbackBrief = brief;
		for (const item of brief.risks ?? []) risksSet.add(item);
		for (const item of brief.remainingIssues ?? []) remainingSet.add(item);
		if (brief.noKnownRisks) sawNoKnownRisks = true;
	}
	const chosenBrief = primaryBrief ?? fallbackBrief;
	const summary = chosenBrief?.summary ?? redactShort(primary?.outputSummary, 240);
	const verdict = chosenBrief?.verdict ?? primary?.verdict;
	const path = relOutputPath(primary?.outputPath, options.projectRoot);
	const risks = [...risksSet];
	const remainingIssues = [...remainingSet];
	const noKnownRisks = risks.length === 0 && remainingIssues.length === 0 && sawNoKnownRisks ? true : undefined;

	if (
		!summary &&
		!verdict &&
		!chosenBrief?.rootCause &&
		!chosenBrief?.changes &&
		!chosenBrief?.verification?.length &&
		!chosenBrief?.verificationSummary &&
		risks.length === 0 &&
		remainingIssues.length === 0 &&
		!noKnownRisks &&
		!chosenBrief?.items?.length &&
		!path
	) {
		return {};
	}
	return {
		primaryNodeId: primary?.id,
		output: {
			...(primary?.id ? { sourceNodeId: primary.id } : {}),
			...(summary ? { summary } : {}),
			...(verdict ? { verdict } : {}),
			...(chosenBrief?.rootCause ? { rootCause: chosenBrief.rootCause } : {}),
			...(chosenBrief?.changes ? { changes: chosenBrief.changes } : {}),
			...(chosenBrief?.verification?.length ? { verification: chosenBrief.verification } : {}),
			...(chosenBrief?.verificationSummary ? { verificationSummary: chosenBrief.verificationSummary } : {}),
			...(risks.length > 0 ? { risks } : {}),
			...(noKnownRisks ? { noKnownRisks: true } : {}),
			...(remainingIssues.length > 0 ? { remainingIssues } : {}),
			...(chosenBrief?.items?.length ? { items: chosenBrief.items } : {}),
			...(path ? { path } : {}),
		},
	};
}

/**
 * Project a serialized workflow down into a flat 1-object compact triage record (used by
 * `detail: "compact"` and by `maxChars` JSON progressive degradation).
 */
export function toCompactJsonWorkflow(wf: GetWfJsonWorkflow, options?: { keepSlimNodes?: boolean }): GetWfJsonWorkflow {
	const nodeList = wf.nodes ?? [];
	const activeNodes = nodeList.filter((n) => n.state !== "skipped" && n.state !== "cancelled");
	const doneCount = activeNodes.filter((n) => n.state === "done" || n.state === "passed" || n.state === "failed").length;
	const progress = wf.progress ?? (activeNodes.length > 0 ? `${doneCount}/${activeNodes.length} done` : undefined);
	const blockedNode = nodeList.find((n) => n.state === "blocked");
	const blocker = wf.blocker ?? blockedNode?.blockReason ?? wf.reason;
	const verdict =
		wf.verdict ??
		wf.output?.verdict ??
		(wf.settlement?.evaluation?.status === "pass" || wf.settlement?.evaluation?.status === "fail"
			? wf.settlement.evaluation.status
			: undefined);
	const freshness: FactFreshness | undefined =
		wf.freshness ??
		wf.settlement?.runtimeChecks?.freshness ??
		(wf.settlement?.evaluation?.freshness as FactFreshness | undefined) ??
		(wf.contentFreshness === "unknown" ? "unknown" : undefined);
	const risksCount =
		wf.risksCount ??
		((wf.output?.risks?.length ?? 0) + (wf.output?.remainingIssues?.length ?? 0) ||
			nodeList.reduce((acc, n) => acc + (n.risksCount ?? 0), 0) ||
			undefined);
	const diffSummary =
		wf.diffSummary ??
		(wf.settlement?.diff
			? `${wf.settlement.diff.files}f +${wf.settlement.diff.added}/-${wf.settlement.diff.deleted}`
			: wf.settlement?.diffStatus === "unknown"
				? "unknown"
				: undefined);
	const drift =
		wf.drift ??
		(wf.settlement?.drift
			? wf.settlement.drift.overlappingFiles.length > 0
				? `overlap(${wf.settlement.drift.overlappingFiles.slice(0, 2).join(",")})`
				: wf.settlement.drift.aheadCommits > 0 || wf.settlement.drift.diverged
					? `+${wf.settlement.drift.aheadCommits}`
					: "clean"
			: undefined);
	const slimNodes: GetWfJsonNode[] | undefined = options?.keepSlimNodes
		? nodeList.map((n) => ({
				id: n.id,
				kind: n.kind,
				state: n.state,
				readOnly: n.readOnly,
				...(n.assignedMember ? { assignedMember: n.assignedMember } : n.target ? { target: n.target } : {}),
				...(n.verdict ? { verdict: n.verdict } : {}),
				...(n.artifactRev ? { artifactRev: n.artifactRev } : {}),
				...(n.freshness ? { freshness: n.freshness } : {}),
				...(n.blockReason ? { blockReason: n.blockReason } : {}),
				...(n.failedCheck ? { failedCheck: n.failedCheck } : {}),
				...(n.risksCount ? { risksCount: n.risksCount } : {}),
				activations: n.activations,
				updatedAt: n.updatedAt,
			}))
		: undefined;
	return {
		id: wf.id,
		...(wf.name ? { name: wf.name } : {}),
		status: wf.status,
		...(wf.archived ? { archived: true } : {}),
		owner: wf.owner,
		ownerDepartment: wf.ownerDepartment,
		round: wf.round,
		reworkCount: wf.reworkCount,
		hasWorktree: wf.hasWorktree,
		...(wf.workspace && wf.workspace.kind !== "root" ? { workspace: wf.workspace } : {}),
		...(wf.currentRevision ? { currentRevision: wf.currentRevision } : {}),
		...(wf.contentFreshness ? { contentFreshness: wf.contentFreshness } : {}),
		contributors: wf.contributors,
		createdAt: wf.createdAt,
		updatedAt: wf.updatedAt,
		idleMs: wf.idleMs,
		entryNodes: wf.entryNodes,
		outputNodes: wf.outputNodes,
		...(slimNodes ? { nodes: slimNodes } : {}),
		...(progress ? { progress } : {}),
		...(verdict ? { verdict } : {}),
		...(freshness ? { freshness } : {}),
		...(blocker ? { blocker } : {}),
		...(risksCount ? { risksCount } : {}),
		...(drift ? { drift } : {}),
		...(diffSummary ? { diffSummary } : {}),
		...(wf.status === "awaiting_settlement" && wf.settlement?.mergeMode !== undefined
			? {
					settlement: {
						...(wf.settlement.automatic !== undefined ? { automatic: wf.settlement.automatic } : {}),
						...(wf.settlement.readyToSettle !== undefined ? { readyToSettle: wf.settlement.readyToSettle } : {}),
						...(wf.settlement.settlementMode !== undefined ? { settlementMode: wf.settlement.settlementMode } : {}),
						mergeMode: wf.settlement.mergeMode,
						...(wf.settlement.mergeTool ? { mergeTool: wf.settlement.mergeTool } : {}),
						...(wf.settlement.mergeId ? { mergeId: wf.settlement.mergeId } : {}),
						...(wf.settlement.settleTool ? { settleTool: wf.settlement.settleTool } : {}),
						...(wf.settlement.settleId ? { settleId: wf.settlement.settleId } : {}),
					},
				}
			: {}),
		...(wf.integration ? { integration: wf.integration } : {}),
	};
}

export function serializeLiveWorkflowForJson(
	wf: GraphWorkflowRecord,
	options: {
		now: number;
		projectRoot?: string;
		membersRoot?: string;
		includeOutput?: boolean;
		includeDeliverableBodies?: boolean;
		includeNotesFor?: { actor: string; isOwner: boolean };
		settlementInput?: SettlementWorkflowInput;
		/** Optional runtime environment context (`inGitRepo`, manager predicate, `runBaseCwd`) for live settlement prediction. */
		settlementPrediction?: DescribeWorkflowSettlementOptions;
		/** Optional live `dept-*` worktree ID fallback when `wf.workspace` was not persisted on a legacy manager workflow. */
		departmentWorktreeId?: string;
		liveContentDigest?: string;
		contentDigestUnreadable?: boolean;
		detail?: GetWfDetailLevel;
	},
): GetWfJsonWorkflow {
	const detail: GetWfDetailLevel = options.detail ?? "standard";
	const includeStructured = options.includeOutput === true || options.includeDeliverableBodies === true;
	const liveDigest =
		(options.liveContentDigest ?? options.settlementInput?.liveContentDigest)?.trim() || undefined;
	const contentUnreadable =
		options.contentDigestUnreadable === true || options.settlementInput?.contentDigestUnreadable === true;
	const effectiveDigest = contentUnreadable ? undefined : (liveDigest ?? latestWorkflowContentRevision(wf)?.digest);
	const currentRevNum = lookupWorkflowContentRev(wf, effectiveDigest);
	const currentRevLabel = formatContentRev(currentRevNum);

	const builtOutput = includeStructured
		? buildWorkflowJsonOutput(wf, { projectRoot: options.projectRoot })
		: {};
	const output = builtOutput.output;
	const primaryNodeId = builtOutput.primaryNodeId;

	const nodes: GetWfJsonNode[] = [];
	for (const id of wf.nodeOrder) {
		const n: GraphNodeRecord | undefined = Object.hasOwn(wf.nodes, id) ? wf.nodes[id] : undefined;
		if (!n) continue;
		const outSummary = redactShort(n.outputSummary, 240);
		const blockReason = redactShort(n.blockReason, 240);
		const outPath = relOutputPath(n.outputPath, options.projectRoot);
		const rawDeliverable =
			includeStructured && n.deliverableBrief ? sanitizeDeliverableDecisionBrief(n.deliverableBrief) : undefined;
		// Dedupe: in `standard` mode, the primary output node's structured brief is already represented by
		// `workflow.output` (with `sourceNodeId`), so don't serialize the exact same brief twice.
		const deliverable =
			detail === "full" || !output || id !== primaryNodeId ? rawDeliverable : undefined;
		// Dedupe: omit `outputSummary` when `deliverable.summary` or primary `output.summary` already carries it.
		const effectiveOutSummary =
			detail === "full" ||
			(!deliverable?.summary && !(id === primaryNodeId && output?.summary))
				? outSummary
				: undefined;
		const deliverableBody =
			options.includeDeliverableBodies && options.membersRoot
				? readContainedDeliverableBody(options.membersRoot, n.outputPath)
				: undefined;
		const nodeRevLabel = formatContentRev(n.artifactRev);
		const isCheckOrReadOnly = n.kind === "run" || n.readOnly === true;
		const nodeFreshness: NodeContentFreshness | undefined =
			isCheckOrReadOnly &&
			(n.artifactDigest !== undefined || n.artifactStaleOnComplete === true) &&
			n.state !== "waiting" &&
			n.state !== "running" &&
			n.state !== "skipped" &&
			n.state !== "cancelled"
				? contentUnreadable
					? "unknown"
					: evaluateNodeContentFreshness(wf, n, effectiveDigest)
				: undefined;
		const attempts: GetWfJsonNodeAttempt[] | undefined = n.attempts?.length
			? n.attempts.map((a) => {
					const aPath = relOutputPath(a.deliverablePath, options.projectRoot);
					const aRev = formatContentRev(a.artifactRev);
					const aNote = redactShort(a.handoffNote, 160);
					return {
						attempt: a.attempt,
						taskId: a.taskId,
						bindingVersion: a.bindingVersion,
						boundTarget: a.boundTarget,
						...(a.executor ? { executor: a.executor } : {}),
						status: a.status,
						startedAt: a.startedAt,
						...(a.finishedAt !== undefined ? { finishedAt: a.finishedAt } : {}),
						...(a.verdict ? { verdict: a.verdict } : {}),
						...(aPath ? { deliverablePath: aPath } : {}),
						...(aRev ? { artifactRev: aRev } : {}),
						...(aNote ? { handoffNote: aNote } : {}),
					};
				})
			: undefined;
		const failedGateIdx = n.kind === "run" && n.gateResults?.length ? n.gateResults.findIndex((r) => !r.ok) : -1;
		const failedGate = failedGateIdx >= 0 ? n.gateResults![failedGateIdx]! : undefined;
		const failedLogRef = failedGate?.logPath ? relOutputPath(failedGate.logPath, options.projectRoot) : undefined;
		const failedCheck: GetWfJsonGateFailure | undefined = failedGate
			? {
					exitCode: failedGate.exitCode ?? null,
					failedStep: failedGate.stepIndex ?? failedGateIdx + 1,
					totalSteps: failedGate.totalSteps ?? n.gateResults!.length,
					command: redactCommandSecrets(failedGate.command),
					durationMs: failedGate.durationMs,
					...(failedGate.errorSnippet ? { errorSnippet: redactCommandSecrets(failedGate.errorSnippet) } : {}),
					...(failedGate.stderrTail ? { stderrTail: redactCommandSecrets(failedGate.stderrTail) } : {}),
					...(failedLogRef ? { logRef: failedLogRef } : {}),
				}
			: undefined;
		nodes.push({
			id: n.id,
			kind: n.kind,
			state: n.state,
			...(n.target ? { target: n.target } : {}),
			...(n.join !== undefined ? { join: n.join } : {}),
			...(n.cancelRest ? { cancelRest: true } : {}),
			...(n.onFail ? { onFail: n.onFail } : {}),
			...(n.assignedMember ? { assignedMember: n.assignedMember } : {}),
			...(n.bindingVersion && n.bindingVersion > 1 ? { bindingVersion: n.bindingVersion } : {}),
			...(n.pendingHandoff ? { handingOffTo: n.pendingHandoff.toTarget } : {}),
			...(attempts ? { attempts } : {}),
			readOnly: n.kind === "run" || n.kind === "join" ? true : n.readOnly === true,
			...(n.snapshotId ? { snapshotId: n.snapshotId } : {}),
			...(n.verdict ? { verdict: n.verdict } : {}),
			...(n.taskId ? { taskId: n.taskId } : {}),
			...(blockReason ? { blockReason } : {}),
			...(failedCheck ? { failedCheck } : {}),
			...(effectiveOutSummary ? { outputSummary: effectiveOutSummary } : {}),
			...(outPath ? { outputPath: outPath } : {}),
			...(n.outputData ? { outputData: n.outputData } : {}),
			...(typeof n.risksCount === "number" && n.risksCount > 0 ? { risksCount: n.risksCount } : {}),
			...(deliverable ? { deliverable } : {}),
			...(deliverableBody ? { deliverableBody } : {}),
			...(nodeRevLabel ? { artifactRev: nodeRevLabel } : {}),
			...(n.artifactDigest ? { artifactDigest: n.artifactDigest } : {}),
			...(nodeFreshness ? { freshness: nodeFreshness } : {}),
			...(n.workspace ? { workspace: { ...n.workspace } } : {}),
			activations: n.activations,
			updatedAt: n.updatedAt,
		});
	}

	let notes: Record<string, string[]> | undefined;
	if (options.includeNotesFor && wf.notes) {
		const filtered: Record<string, string[]> = {};
		for (const [memberName, entries] of Object.entries(wf.notes)) {
			if (!Object.hasOwn(wf.notes, memberName) || !entries?.length) continue;
			if (!options.includeNotesFor.isOwner && memberName !== options.includeNotesFor.actor) continue;
			filtered[memberName] = entries.map((e) => redactCommandSecrets(e));
		}
		if (Object.keys(filtered).length > 0) notes = filtered;
	}

	const basePred = options.settlementPrediction ?? options.settlementInput?.settlementPrediction;
	const deptWtId =
		options.departmentWorktreeId ??
		options.settlementInput?.departmentWorktreeId ??
		basePred?.departmentWorktreeId;
	const settlementOpts: DescribeWorkflowSettlementOptions | undefined =
		basePred || deptWtId
			? {
					...(basePred ?? {}),
					...(deptWtId ? { departmentWorktreeId: deptWtId } : {}),
				}
			: undefined;
	const settlementMechanics =
		wf.status === "awaiting_settlement" || options.settlementInput
			? describeWorkflowSettlementMechanics(wf, settlementOpts)
			: undefined;

	let settlement: GetWfJsonSettlement | undefined;
	if (options.settlementInput) {
		const s = options.settlementInput;
		const runtimeChecks = summarizeRuntimeChecks(s);
		const evaluation = summarizeEvaluation(wf, liveDigest, contentUnreadable);
		const selfReports = wf.nodeOrder
			.map((id) => (Object.hasOwn(wf.nodes, id) ? wf.nodes[id]?.selfVerifySummary?.trim() : undefined))
			.filter((x): x is string => Boolean(x));
		const selfReportedChecks = selfReports.length > 0 ? redactShort([...new Set(selfReports)].join(" ; "), 160) : undefined;
		settlement = {
			...(settlementMechanics ?? {}),
			...(s.diff
				? {
						diff: {
							files: s.diff.files,
							added: s.diff.added,
							deleted: s.diff.deleted,
							...(s.diff.binary ? { binary: s.diff.binary } : {}),
							...(s.diff.touchedFiles?.length ? { touchedFiles: [...s.diff.touchedFiles] } : {}),
							provenance: "observed" as const,
						},
					}
				: wf.worktreeId
					? { diffStatus: "unknown" as const }
					: {}),
			...(s.drift
				? {
						drift: {
							aheadCommits: s.drift.aheadCommits,
							diverged: s.drift.diverged,
							overlappingFiles: [...s.drift.overlappingFiles],
							...(s.drift.summary ? { summary: redactCommandSecrets(s.drift.summary) } : {}),
							provenance: "observed" as const,
						},
					}
				: {}),
			...(runtimeChecks ? { runtimeChecks } : {}),
			...(selfReportedChecks ? { selfReportedChecks } : {}),
			...(evaluation ? { evaluation } : {}),
			...(s.provenance ? { provenance: s.provenance } : {}),
		};
	} else if (settlementMechanics) {
		settlement = { ...settlementMechanics };
	}

	const name = redactShort(wf.name, 80);
	const fullRecord: GetWfJsonWorkflow = {
		id: wf.id,
		...(name ? { name } : {}),
		status: wf.status,
		owner: wf.owner,
		ownerDepartment: wf.ownerDepartment,
		...(wf.parentWfId ? { parentWfId: wf.parentWfId } : {}),
		round: wf.round,
		reworkCount: wf.reworkCount,
		...(wf.topologyVersion && wf.topologyVersion > 1 ? { topologyVersion: wf.topologyVersion } : {}),
		...(wf.topologyHistory?.length ? { topologyHistory: wf.topologyHistory } : {}),
		hasWorktree: Boolean(wf.worktreeId),
		...(wf.workspace ? { workspace: { ...wf.workspace } } : {}),
		...(effectiveDigest
			? {
					currentRevision: {
						...(currentRevLabel ? { rev: currentRevLabel } : {}),
						digest: effectiveDigest,
					},
				}
			: contentUnreadable
				? { contentFreshness: "unknown" as const }
				: {}),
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
						checksStale: isWorkflowVerificationStaleAfterSync(wf),
					},
				}
			: {}),
		contributors: [...wf.contributors],
		createdAt: wf.createdAt,
		roundStartedAt: wf.roundStartedAt,
		updatedAt: wf.updatedAt,
		idleMs: Math.max(0, options.now - wf.updatedAt),
		entryNodes: [...wf.entryNodes],
		outputNodes: [...wf.outputNodes],
		nodes,
		...(notes ? { notes } : {}),
		...(output ? { output } : {}),
		...(settlement ? { settlement } : {}),
	};
	return detail === "compact" ? toCompactJsonWorkflow(fullRecord) : fullRecord;
}

export const WF_DEFINITION_REFUSED_PREFIX = "Refused: ";

const REDACTED_MARKER_RE = /\[REDACTED(?:_PEM_KEY)?\]/;

const ARCHIVED_MISSING_NODE_FIELDS = [
	"goal",
	"files",
	"writeScope",
	"context",
	"isolate",
	"contextMode",
	"independent",
	"pipe",
	"integration",
] as const;

export interface GetWfDefinitionNode {
	target?: string;
	goal?: string;
	title?: string;
	files?: string[];
	writeScope?: string[];
	readOnly?: boolean;
	context?: string;
	isolate?: boolean;
	snapshotId?: string;
	contextMode?: string;
	independent?: boolean;
	pipe?: string;
	refs?: string[];
	run?: string[];
	integration?: string;
	join?: GraphJoinPolicy;
	cancelRest?: boolean;
	onFail?: GraphJoinOnFailMode;
	outputSchema?: Record<string, unknown>;
}

export interface GetWfDefinitionPayload {
	name?: string;
	nodes: Record<string, GetWfDefinitionNode>;
	edges?: string[];
	output?: string | string[];
}

export interface GetWfDefinitionSnapshot {
	schemaVersion: 1;
	wfId: string;
	source: "live" | "archived";
	/** `true` when every `create_wf` definition field is present; `false` for archived topology skeletons or legacy records. */
	complete: boolean;
	/** Fields not retained on archived records (never fabricated). */
	missingFields?: string[];
	/** `true` when any command/text field contains M13 redaction placeholders (`[REDACTED]`); review before re-submitting to `create_wf`. */
	containsRedactedValues?: boolean;
	note?: string;
	definition: GetWfDefinitionPayload;
}

function formatWriteScopeShorthand(entries: readonly WriteScopeEntry[] | undefined): string[] | undefined {
	if (!entries || entries.length === 0) return undefined;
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

function formatEdgeArrowDsl(
	edge: Pick<GraphEdge, "from" | "to" | "when" | "max" | "pipe" | "ref" | "failFast" | "drain" | "loopGroup">,
): string {
	const fromPart = edge.ref ? `${edge.from}#${edge.ref}` : edge.from;
	const mods: string[] = [edge.when];
	if (edge.max !== undefined) mods.push(`max=${edge.max}`);
	if (edge.failFast) mods.push("failFast");
	if (edge.drain) mods.push("drain");
	if (edge.loopGroup) mods.push(`group=${edge.loopGroup}`);
	if (edge.pipe && edge.pipe !== "summary") mods.push(`pipe=${edge.pipe}`);
	return `${fromPart} -> ${edge.to} (${mods.join(", ")})`;
}

function payloadHasRedactedMarker(payload: GetWfDefinitionPayload): boolean {
	if (payload.name && REDACTED_MARKER_RE.test(payload.name)) return true;
	for (const node of Object.values(payload.nodes)) {
		if (node.goal && REDACTED_MARKER_RE.test(node.goal)) return true;
		if (node.title && REDACTED_MARKER_RE.test(node.title)) return true;
		if (node.context && REDACTED_MARKER_RE.test(node.context)) return true;
		if (node.run?.some((cmd) => REDACTED_MARKER_RE.test(cmd))) return true;
	}
	return false;
}

/**
 * Serialize a live workflow (`workflows.json`) into a clean `create_wf`-compatible definition.
 * Every free-text/command field is M13-redacted and checked for `[REDACTED]` placeholders.
 */
export function serializeLiveWorkflowDefinition(wf: GraphWorkflowRecord): GetWfDefinitionSnapshot {
	const nodes: Record<string, GetWfDefinitionNode> = {};
	for (const id of wf.nodeOrder) {
		const n: GraphNodeRecord | undefined = Object.hasOwn(wf.nodes, id) ? wf.nodes[id] : undefined;
		if (!n) continue;
		if (n.kind === "join") {
			nodes[id] = {
				join: n.join ?? "all",
				...(n.cancelRest === true ? { cancelRest: true } : {}),
			...(n.onFail ? { onFail: n.onFail } : {}),
				...(n.title ? { title: redactCommandSecrets(n.title) } : {}),
				...(n.pipe && n.pipe !== "summary" ? { pipe: n.pipe } : {}),
			};
			continue;
		}
		if (n.kind === "run") {
			nodes[id] = {
				run: (n.run ?? []).map((cmd) => redactCommandSecrets(cmd)),
				...(n.title ? { title: redactCommandSecrets(n.title) } : {}),
				...(n.integration ? { integration: n.integration } : {}),
				...(n.snapshotId ? { snapshotId: n.snapshotId } : {}),
				...(n.join !== undefined ? { join: n.join } : {}),
				...(n.cancelRest === true ? { cancelRest: true } : {}),
				...(n.onFail ? { onFail: n.onFail } : {}),
			};
			continue;
		}
		const writeScope = formatWriteScopeShorthand(n.writeScope);
		nodes[id] = {
			...(n.target ? { target: n.target } : {}),
			...(n.goal !== undefined ? { goal: redactCommandSecrets(n.goal) } : {}),
			...(n.title ? { title: redactCommandSecrets(n.title) } : {}),
			...(n.files?.length ? { files: [...n.files] } : {}),
			...(writeScope?.length ? { writeScope } : {}),
			...(n.readOnly === true ? { readOnly: true } : {}),
			...(n.context ? { context: redactCommandSecrets(n.context) } : {}),
			...(n.isolate !== undefined ? { isolate: n.isolate } : {}),
			...(n.snapshotId ? { snapshotId: n.snapshotId } : {}),
			...(n.contextMode ? { contextMode: n.contextMode } : {}),
			...(n.independent === true ? { independent: true } : {}),
			...(n.pipe && n.pipe !== "summary" ? { pipe: n.pipe } : {}),
			...(n.refs?.length ? { refs: [...n.refs] } : {}),
			...(n.join !== undefined ? { join: n.join } : {}),
			...(n.cancelRest === true ? { cancelRest: true } : {}),
			...(n.onFail ? { onFail: n.onFail } : {}),
			...(n.outputSchema !== undefined ? { outputSchema: structuredClone(n.outputSchema) } : {}),
		};
	}

	const edges = wf.edges.map((e) => formatEdgeArrowDsl(e));
	const output =
		wf.outputNodes.length === 1 ? wf.outputNodes[0] : wf.outputNodes.length > 1 ? [...wf.outputNodes] : undefined;
	const definition: GetWfDefinitionPayload = {
		...(wf.name ? { name: redactCommandSecrets(wf.name) } : {}),
		nodes,
		...(edges.length > 0 ? { edges } : {}),
		...(output !== undefined ? { output } : {}),
	};
	const containsRedactedValues = payloadHasRedactedMarker(definition);
	return {
		schemaVersion: 1,
		wfId: wf.id,
		source: "live",
		complete: true,
		...(containsRedactedValues ? { containsRedactedValues: true } : {}),
		definition,
	};
}

/**
 * Serialize an archived workflow (`workflow-history.jsonl`) honestly as a partial topology skeleton
 * (never fabricating omitted fields or bypassing M13 redaction).
 */
export function serializeArchivedWorkflowDefinition(hist: GraphWorkflowHistoryRecord): GetWfDefinitionSnapshot {
	if (!hist.topology) {
		const definition: GetWfDefinitionPayload = {
			...(hist.name ? { name: redactCommandSecrets(hist.name) } : {}),
			nodes: {},
		};
		const containsRedactedValues = payloadHasRedactedMarker(definition);
		return {
			schemaVersion: 1,
			wfId: hist.id,
			source: "archived",
			complete: false,
			missingFields: ["nodes", "edges", "output"],
			...(containsRedactedValues ? { containsRedactedValues: true } : {}),
			note: "Archived workflow predates topology snapshots; no static definition was retained.",
			definition,
		};
	}

	const nodes: Record<string, GetWfDefinitionNode> = {};
	let hasLegacySkeletonNode = false;
	for (const [id, n] of Object.entries(hist.topology.nodes)) {
		if (!Object.hasOwn(hist.topology.nodes, id) || !n) continue;
		if (!n.target && !n.run?.length && n.join !== undefined) {
			nodes[id] = {
				join: n.join,
				...(n.cancelRest === true ? { cancelRest: true } : {}),
			...(n.onFail ? { onFail: n.onFail } : {}),
				...(n.title ? { title: redactCommandSecrets(n.title) } : {}),
				...(n.pipe && n.pipe !== "summary" ? { pipe: n.pipe } : {}),
			};
		} else if (n.run?.length) {
			nodes[id] = {
				run: n.run.map((cmd) => redactCommandSecrets(cmd)),
				...(n.integration ? { integration: n.integration } : {}),
				...(n.snapshotId ? { snapshotId: n.snapshotId } : {}),
				...(n.join !== undefined ? { join: n.join } : {}),
				...(n.cancelRest === true ? { cancelRest: true } : {}),
			...(n.onFail ? { onFail: n.onFail } : {}),
			};
		} else {
			if (n.goal === undefined) hasLegacySkeletonNode = true;
			nodes[id] = {
				...(n.target ? { target: n.target } : {}),
				...(n.goal !== undefined ? { goal: redactCommandSecrets(n.goal) } : {}),
				...(n.title ? { title: redactCommandSecrets(n.title) } : {}),
				...(n.files?.length ? { files: [...n.files] } : {}),
				...(n.writeScope?.length ? { writeScope: [...n.writeScope] } : {}),
				...(n.readOnly === true ? { readOnly: true } : {}),
				...(n.isolate !== undefined ? { isolate: n.isolate } : {}),
				...(n.snapshotId ? { snapshotId: n.snapshotId } : {}),
				...(n.contextMode ? { contextMode: n.contextMode } : {}),
				...(n.independent === true ? { independent: true } : {}),
				...(n.pipe && n.pipe !== "summary" ? { pipe: n.pipe } : {}),
				...(n.refs?.length ? { refs: [...n.refs] } : {}),
				...(n.join !== undefined ? { join: n.join } : {}),
				...(n.cancelRest === true ? { cancelRest: true } : {}),
			...(n.onFail ? { onFail: n.onFail } : {}),
			...(n.outputSchema !== undefined ? { outputSchema: structuredClone(n.outputSchema) } : {}),
			};
		}
	}
	const edges = hist.topology.edges.map((e) => formatEdgeArrowDsl(e));
	const outputNodes = hist.topology.outputNodes;
	const output = outputNodes.length === 1 ? outputNodes[0] : outputNodes.length > 1 ? [...outputNodes] : undefined;
	const definition: GetWfDefinitionPayload = {
		...(hist.name ? { name: redactCommandSecrets(hist.name) } : {}),
		nodes,
		...(edges.length > 0 ? { edges } : {}),
		...(output !== undefined ? { output } : {}),
	};
	const containsRedactedValues = payloadHasRedactedMarker(definition);
	if (!hasLegacySkeletonNode) {
		return {
			schemaVersion: 1,
			wfId: hist.id,
			source: "archived",
			complete: true,
			...(containsRedactedValues ? { containsRedactedValues: true } : {}),
			definition,
		};
	}
	return {
		schemaVersion: 1,
		wfId: hist.id,
		source: "archived",
		complete: false,
		missingFields: [...ARCHIVED_MISSING_NODE_FIELDS],
		...(containsRedactedValues ? { containsRedactedValues: true } : {}),
		note: "Archived workflows retain topology skeleton only (target/title/readOnly/run, edges, output); supply missing fields before calling create_wf.",
		definition,
	};
}

function buildArchivedWorkflowJsonOutput(
	hist: GraphWorkflowHistoryRecord,
	options: {
		projectRoot?: string;
	},
): { output?: GetWfJsonOutput; primaryNodeId?: string } {
	const summaryById = new Map(hist.nodeSummary.map((n) => [n.id, n] as const));
	const outputIds = hist.topology?.outputNodes ?? [];
	const outputNodes = outputIds
		.map((id) => summaryById.get(id))
		.filter((n): n is NonNullable<typeof n> => Boolean(n && n.state !== "skipped" && n.state !== "waiting"));
	const candidates =
		outputNodes.length > 0
			? outputNodes
			: hist.nodeSummary.filter((n) => Boolean(n.deliverableBrief || n.outputSummary || n.outputPath));
	const primary =
		[...candidates]
			.reverse()
			.find((n) => n.kind === "agent" && (n.deliverableBrief || n.outputSummary || n.outputPath)) ??
		candidates[candidates.length - 1];

	const primaryBrief = primary?.deliverableBrief ? sanitizeDeliverableDecisionBrief(primary.deliverableBrief) : undefined;
	const risksSet = new Set<string>();
	const remainingSet = new Set<string>();
	let sawNoKnownRisks = false;
	let fallbackBrief: DeliverableDecisionBrief | undefined;
	for (const n of hist.nodeSummary) {
		if (n.kind !== "agent" || n.state === "skipped") continue;
		const brief = n.deliverableBrief ? sanitizeDeliverableDecisionBrief(n.deliverableBrief) : undefined;
		if (!brief) continue;
		fallbackBrief = brief;
		for (const item of brief.risks ?? []) risksSet.add(item);
		for (const item of brief.remainingIssues ?? []) remainingSet.add(item);
		if (brief.noKnownRisks) sawNoKnownRisks = true;
	}
	const chosenBrief = primaryBrief ?? fallbackBrief;
	const summary = chosenBrief?.summary ?? redactShort(primary?.outputSummary, 240);
	const verdict = chosenBrief?.verdict ?? primary?.verdict;
	const path = relOutputPath(primary?.outputPath, options.projectRoot);
	const risks = [...risksSet];
	const remainingIssues = [...remainingSet];
	const noKnownRisks = risks.length === 0 && remainingIssues.length === 0 && sawNoKnownRisks ? true : undefined;

	if (
		!summary &&
		!verdict &&
		!chosenBrief?.rootCause &&
		!chosenBrief?.changes &&
		!chosenBrief?.verification?.length &&
		!chosenBrief?.verificationSummary &&
		risks.length === 0 &&
		remainingIssues.length === 0 &&
		!noKnownRisks &&
		!chosenBrief?.items?.length &&
		!path
	) {
		return {};
	}
	return {
		primaryNodeId: primary?.id,
		output: {
			...(primary?.id ? { sourceNodeId: primary.id } : {}),
			...(summary ? { summary } : {}),
			...(verdict ? { verdict } : {}),
			...(chosenBrief?.rootCause ? { rootCause: chosenBrief.rootCause } : {}),
			...(chosenBrief?.changes ? { changes: chosenBrief.changes } : {}),
			...(chosenBrief?.verification?.length ? { verification: chosenBrief.verification } : {}),
			...(chosenBrief?.verificationSummary ? { verificationSummary: chosenBrief.verificationSummary } : {}),
			...(risks.length > 0 ? { risks } : {}),
			...(noKnownRisks ? { noKnownRisks: true } : {}),
			...(remainingIssues.length > 0 ? { remainingIssues } : {}),
			...(chosenBrief?.items?.length ? { items: chosenBrief.items } : {}),
			...(path ? { path } : {}),
		},
	};
}

export function serializeArchivedWorkflowForJson(
	hist: GraphWorkflowHistoryRecord,
	options: {
		now: number;
		projectRoot?: string;
		membersRoot?: string;
		includeOutput?: boolean;
		includeDeliverableBodies?: boolean;
		detail?: GetWfDetailLevel;
	},
): GetWfJsonWorkflow {
	const detail: GetWfDetailLevel = options.detail ?? "standard";
	const includeStructured = options.includeOutput === true || options.includeDeliverableBodies === true;
	const name = redactShort(hist.name, 80);
	const reason = redactShort(hist.reason, 240);
	const builtOutput = includeStructured
		? buildArchivedWorkflowJsonOutput(hist, { projectRoot: options.projectRoot })
		: {};
	const output = builtOutput.output;
	const primaryNodeId = builtOutput.primaryNodeId;
	const fullRecord: GetWfJsonWorkflow = {
		id: hist.id,
		...(name ? { name } : {}),
		status: hist.status,
		archived: true,
		owner: hist.owner,
		ownerDepartment: hist.ownerDepartment,
		...(hist.parentWfId ? { parentWfId: hist.parentWfId } : {}),
		round: hist.round,
		reworkCount: hist.reworkCount,
		...(hist.topologyVersion && hist.topologyVersion > 1 ? { topologyVersion: hist.topologyVersion } : {}),
		hasWorktree: Boolean(hist.worktreeId),
		...(hist.workspace ? { workspace: { ...hist.workspace } } : {}),
		contributors: [...hist.contributors],
		createdAt: hist.createdAt,
		updatedAt: hist.finishedAt,
		idleMs: Math.max(0, options.now - hist.finishedAt),
		entryNodes: hist.topology?.entryNodes ? [...hist.topology.entryNodes] : [],
		outputNodes: hist.topology?.outputNodes ? [...hist.topology.outputNodes] : [],
		nodes: hist.nodeSummary.map((n) => {
			const outSummary = redactShort(n.outputSummary, 240);
			const outPath = relOutputPath(n.outputPath, options.projectRoot);
			const topoNode = hist.topology?.nodes[n.id];
			const rawDeliverable =
				includeStructured && n.deliverableBrief ? sanitizeDeliverableDecisionBrief(n.deliverableBrief) : undefined;
			const deliverable =
				detail === "full" || !output || n.id !== primaryNodeId ? rawDeliverable : undefined;
			const effectiveOutSummary =
				detail === "full" ||
				(!deliverable?.summary && !(n.id === primaryNodeId && output?.summary))
					? outSummary
					: undefined;
			const deliverableBody =
				options.includeDeliverableBodies && options.membersRoot
					? readContainedDeliverableBody(options.membersRoot, n.outputPath)
					: undefined;
			const risksCount =
				typeof n.risksCount === "number" && n.risksCount > 0
					? n.risksCount
					: rawDeliverable?.risks?.length
						? rawDeliverable.risks.length
						: undefined;
			return {
				id: n.id,
				kind: n.kind,
				state: n.state,
				...(topoNode?.target ? { target: topoNode.target } : {}),
				...(topoNode?.join !== undefined ? { join: topoNode.join } : {}),
				...(topoNode?.cancelRest ? { cancelRest: true } : {}),
				...(topoNode?.onFail ? { onFail: topoNode.onFail } : {}),
				...(n.assignedMember ? { assignedMember: n.assignedMember } : {}),
				readOnly: n.kind === "run" || n.kind === "join" ? true : Boolean(topoNode?.readOnly),
				...(topoNode?.snapshotId ? { snapshotId: topoNode.snapshotId } : {}),
				...(n.verdict ? { verdict: n.verdict } : {}),
				...(n.taskId ? { taskId: n.taskId } : {}),
				...(effectiveOutSummary ? { outputSummary: effectiveOutSummary } : {}),
				...(outPath ? { outputPath: outPath } : {}),
				...(n.outputData ? { outputData: n.outputData } : {}),
				...(risksCount ? { risksCount } : {}),
				...(deliverable ? { deliverable } : {}),
				...(deliverableBody ? { deliverableBody } : {}),
				...(n.workspace ? { workspace: { ...n.workspace } } : {}),
				activations: n.activations,
				updatedAt: hist.finishedAt,
			};
		}),
		...(output ? { output } : {}),
		...(reason ? { reason } : {}),
	};
	return detail === "compact" ? toCompactJsonWorkflow(fullRecord) : fullRecord;
}

/** Whether a live workflow is currently in rework (rework round 2+ or already traversed a loop back-edge). */
export function isWorkflowReworking(wf: GraphWorkflowRecord): boolean {
	if (wf.reworkCount > 0 || wf.round > 1) return true;
	return wf.edges.some((e) => e.back === true && (wf.edgeStates[e.id]?.runs ?? 0) > 0);
}

/** Compute objective direct coordination-load counts from a caller's owned live workflows. */
export function computeOwnedWorkflowLoad(ownedWorkflows: readonly GraphWorkflowRecord[]): OwnedWorkflowLoad {
	let liveCount = 0;
	let readyWorkflows = 0;
	let blockedWorkflows = 0;
	let reworkingWorkflows = 0;
	const worktrees = new Set<string>();
	for (const wf of ownedWorkflows) {
		if (wf.status === "completed" || wf.status === "cancelled") continue;
		liveCount += 1;
		if (wf.status === "awaiting_settlement") readyWorkflows += 1;
		else if (wf.status === "blocked") blockedWorkflows += 1;
		if (isWorkflowReworking(wf)) reworkingWorkflows += 1;
		if (wf.worktreeId?.trim()) worktrees.add(wf.worktreeId.trim());
	}
	return {
		ownedWorkflows: liveCount,
		readyWorkflows,
		blockedWorkflows,
		awaitingDecision: readyWorkflows + blockedWorkflows,
		reworkingWorkflows,
		ownedWorktrees: worktrees.size,
	};
}

/** Collect owners and owning non-boss departments that currently hold at least one live workflow. */
export function collectActiveWorkflowOwners(workflows: Iterable<GraphWorkflowRecord>): {
	owners: Set<string>;
	departments: Set<string>;
} {
	const owners = new Set<string>();
	const departments = new Set<string>();
	for (const wf of workflows) {
		if (wf.status === "completed" || wf.status === "cancelled") continue;
		if (wf.owner) owners.add(wf.owner);
		const dept = wf.ownerDepartment?.trim();
		if (dept && wf.owner !== "boss") departments.add(dept);
	}
	return { owners, departments };
}

/**
 * Derive exact, Schema-aligned mechanical settlement metadata for a workflow, sharing the exact same
 * runtime decision criteria as `settleQuiescenceInLock`, `dispatchAgent`, `launchRun`, and `create_wf({ preview: true })`:
 * 1) `settlementMode`: `"automatic"` (clean completion auto-archives), `"conditional"` (auto-completes unless a
 *    reachable worktree-allocating step or non-read-only manager runs), or `"manual"` (requires `finish_wf`);
 * 2) `automatic`: true ONLY when `settlementMode === "automatic"`;
 * 3) `readyToSettle`: true ONLY when `wf.status === "awaiting_settlement"`;
 * 4) Executable tool hints (`mergeTool`/`mergeId`/`settleTool`/`settleId`): emitted ONLY when
 *    `readyToSettle === true` so running/blocked workflows never advertise unexecutable `finish_wf` calls.
 *
 * Pure and strip-types safe so Preview, Host `get_wf`, Rack `get_wf`, `[WF DONE]` cards, and `AWAITING SETTLEMENT`
 * dossiers all agree 100% with actual runtime settlement behavior.
 */
export function describeWorkflowSettlementMechanics(
	wf: Pick<GraphWorkflowRecord, "id" | "status" | "worktreeId" | "workspace"> &
		Partial<Pick<GraphWorkflowRecord, "owner" | "parentWorktreeId" | "nodeOrder" | "entryNodes" | "nodes">>,
	options?: DescribeWorkflowSettlementOptions,
): GetWfJsonSettlementMechanics {
	if (wf.status === "completed" || wf.status === "cancelled") {
		return { automatic: true, readyToSettle: false, settlementMode: "automatic", mergeMode: "none" };
	}

	const hasPipelineWt = Boolean(wf.worktreeId?.trim());
	const recordedDeptWtId = wf.workspace?.kind === "department" ? wf.workspace.worktreeId?.trim() || undefined : undefined;
	const inGitRepo = options?.inGitRepo ?? true;
	const deptWtId =
		recordedDeptWtId || (inGitRepo || wf.status === "awaiting_settlement" ? options?.departmentWorktreeId?.trim() || undefined : undefined);

	if (wf.status === "awaiting_settlement") {
		if (hasPipelineWt) {
			return {
				automatic: false,
				readyToSettle: true,
				settlementMode: "manual",
				mergeMode: "finish_wf",
				mergeTool: "finish_wf",
				mergeId: wf.id,
				settleTool: "finish_wf",
				settleId: wf.id,
			};
		}
		if (deptWtId) {
			return {
				automatic: false,
				readyToSettle: true,
				settlementMode: "manual",
				mergeMode: "finish_wf",
				mergeTool: "finish_wf",
				mergeId: wf.id,
				settleTool: "finish_wf",
				settleId: wf.id,
			};
		}
		return {
			automatic: false,
			readyToSettle: true,
			settlementMode: "manual",
			mergeMode: "none",
			settleTool: "finish_wf",
			settleId: wf.id,
		};
	}

	// Still `running` or `blocked` (or compile-time preview): never emit executable `mergeTool`/`settleTool` hints.
	// Mirror exact runtime rules from `nodeUsesPipelineWorktree`, `workflowNeedsPipelineWorktree`, `launchRun`, and `settleQuiescenceInLock`.
	const allNodes: GraphNodeRecord[] = [];
	if (wf.nodes) {
		const ids = wf.nodeOrder?.length ? wf.nodeOrder : Object.keys(wf.nodes);
		for (const id of ids) {
			const node = Object.hasOwn(wf.nodes, id) ? wf.nodes[id] : undefined;
			if (node) allNodes.push(node);
		}
	}
	const nonSkippedNodes = allNodes.filter((n) => n.state !== "skipped");
	const nodeCount = wf.nodeOrder?.length ?? allNodes.length;
	const isMgr = options?.isNonReadOnlyManager;
	const nodeIsMgr = (n: GraphNodeRecord): boolean => Boolean(isMgr && isMgr(n));
	const usesPipelineWt = (n: GraphNodeRecord): boolean => {
		if (!isWriteNode(n) || n.isolate === false) return false;
		if (hasPipelineWt || Boolean(wf.parentWorktreeId) || nodeCount > 1) return true;
		return !nodeIsMgr(n);
	};

	const hasReachablePipelineWriter = nonSkippedNodes.some((n) => usesPipelineWt(n));
	const hasReachableMutatingRun =
		wf.owner !== undefined &&
		wf.owner !== "boss" &&
		nonSkippedNodes.some(
			(n) =>
				n.kind === "run" &&
				!n.snapshotId &&
				Array.isArray(n.run) &&
				n.run.length > 0 &&
				!n.run.every((cmd) => isReadOnlyCommand(cmd, options?.runBaseCwd)),
		);
	const canAllocatePipelineWt = inGitRepo && (hasPipelineWt || hasReachablePipelineWriter || hasReachableMutatingRun);

	const entrySet = new Set(wf.entryNodes ?? []);
	const hasStarted = (n: GraphNodeRecord): boolean =>
		options?.preview === true ? entrySet.has(n.id) : n.state !== "waiting" && n.state !== "skipped";

	const guaranteedPipelineWt =
		hasPipelineWt ||
		(canAllocatePipelineWt &&
			nonSkippedNodes.some((n) => hasStarted(n) && ((n.kind === "run" && !n.snapshotId) || usesPipelineWt(n))));
	const hasStartedNonReadOnlyManager =
		Boolean(recordedDeptWtId) ||
		(!isMgr && Boolean(deptWtId)) ||
		nonSkippedNodes.some((n) => hasStarted(n) && nodeIsMgr(n));
	const hasPendingNonReadOnlyManager = nonSkippedNodes.some((n) => !hasStarted(n) && nodeIsMgr(n));

	const settlementMode: WorkflowSettlementMode =
		guaranteedPipelineWt || hasStartedNonReadOnlyManager
			? "manual"
			: canAllocatePipelineWt || hasPendingNonReadOnlyManager
				? "conditional"
				: "automatic";
	const automatic = settlementMode === "automatic";
	const mergeMode: GetWfJsonSettlementMechanics["mergeMode"] =
		hasPipelineWt || (settlementMode === "manual" && guaranteedPipelineWt) || (!automatic && deptWtId)
			? "finish_wf"
			: "none";

	return {
		automatic,
		readyToSettle: false,
		settlementMode,
		mergeMode,
	};
}

/** Orthogonal Role -> context behavior policy for homogeneous pools (`explorer` resets per task even when `standing`). */
export function poolContextPolicyForRole(role: "worker" | "reviewer" | "explorer"): PoolContextPolicy {
	if (role === "explorer") return "reset_per_task";
	if (role === "reviewer") return "cumulative";
	return "distilled_per_wf_affinity";
}

/** Human-readable label for a pool role's context behavior (`compact: true` for 1-line `[ORG]` rows). */
export function poolContextPolicyLabel(role: "worker" | "reviewer" | "explorer", compact = false): string {
	if (role === "explorer") return compact ? "reset/task" : "reset per task";
	if (role === "reviewer") return "cumulative";
	return compact ? "distilled/wf" : "distilled per wf, rework affinity";
}

/** Walk `deptName` and its ancestor chain to find the nearest temporary department (or `undefined` if permanent). */
export function findTemporaryDepartmentAncestor(
	departments: ReadonlyArray<{ name?: string; parent?: string; temporary?: boolean }> | undefined,
	deptName: string | undefined,
): string | undefined {
	const clean = deptName?.trim();
	if (!clean || !departments?.length) return undefined;
	const byName = new Map<string, { name: string; parent: string; temporary: boolean }>();
	for (const d of departments) {
		const n = d.name?.trim();
		if (!n) continue;
		byName.set(n, { name: n, parent: (d.parent ?? "").trim(), temporary: d.temporary === true });
	}
	const visited = new Set<string>();
	let cur = clean;
	while (cur && !visited.has(cur)) {
		visited.add(cur);
		const rec = byName.get(cur);
		if (!rec) break;
		if (rec.temporary) return rec.name;
		cur = rec.parent;
	}
	return undefined;
}

function matchesPoolTargetName(rawTarget: string | undefined, poolName: string): boolean {
	const clean = rawTarget?.trim();
	if (!clean) return false;
	const stripped = clean.toLowerCase().startsWith("pool:") ? clean.slice(5).trim() : clean;
	return stripped.toLowerCase() === poolName.toLowerCase();
}

export interface PoolSnapshotInput {
	name: string;
	role: "worker" | "reviewer" | "explorer";
	department: string;
	temporary: boolean;
	autoReleasePending?: boolean;
	/** All seated members registered in the pool (for live workflow/reference checks). */
	allMembers: readonly string[];
	/** Live non-paused members eligible to claim work right now. */
	liveMembers: readonly string[];
	/** Count of currently allocated/busy live members. */
	active: number;
	/** Count of waitingPool tasks queued for this pool. */
	queued: number;
	/** Live (non-archived) workflows used to compute remaining references holding a temporary pool alive. */
	liveWorkflows?: Iterable<GraphWorkflowRecord>;
	/** Count of open tasks directly assigned to any member of this pool (excluding waitingPool). */
	openMemberTasks?: number;
	/** Count of unmerged task/pipeline worktrees owned by any member of this pool. */
	unmergedWorktrees?: number;
	/** Count of currently running `bg_task`s owned by any member of this pool. */
	runningBgTasks?: number;
	/** Holding temporary department name if this pool lives inside a temporary department subtree. */
	temporaryDepartment?: string;
	/** Whether the team is currently paused (`acceptingWork` becomes `false` while paused). */
	teamPaused?: boolean;
}

/**
 * Pure, strip-types-safe builder for `GetWfJsonPool` shared symmetrically by Host `get_wf`, Rack `get_wf`,
 * and `pool({ action: "list" })`. Explicitly separates Role (`role` + `contextPolicy`), Topology (`department`),
 * and Lifecycle (`lifecycle` + temporary `release` blockers/conditions).
 */
export function buildPoolSnapshot(input: PoolSnapshotInput): GetWfJsonPool {
	const liveMembers = [...input.liveMembers];
	const total = liveMembers.length;
	const active = Math.min(total, Math.max(0, input.active));
	const available = Math.max(0, total - active);
	const queued = Math.max(0, input.queued);
	const lifecycle: PoolLifecycle = input.temporary ? "temporary" : "standing";
	const contextPolicy = poolContextPolicyForRole(input.role);
	const acceptingWork = !input.teamPaused && total > 0;

	let release: GetWfJsonPoolRelease | undefined;
	if (input.temporary) {
		const memberSet = new Set(input.allMembers);
		const liveWorkflowIds: string[] = [];
		if (input.liveWorkflows) {
			for (const wf of input.liveWorkflows) {
				if (wf.status !== "running" && wf.status !== "awaiting_settlement" && wf.status !== "blocked") continue;
				const referenced =
					memberSet.has(wf.owner) ||
					wf.contributors.some((c) => memberSet.has(c)) ||
					Object.values(wf.nodes).some(
						(n) =>
							(n.assignedMember && memberSet.has(n.assignedMember)) ||
							(n.kind === "agent" &&
								n.target &&
								(matchesPoolTargetName(n.target, input.name) || memberSet.has(n.target))),
					);
				if (referenced) liveWorkflowIds.push(wf.id);
			}
		}
		liveWorkflowIds.sort();
		const blockers: GetWfJsonPoolReleaseBlockers = {
			queuedTasks: queued,
			openTasks: Math.max(0, input.openMemberTasks ?? 0),
			liveWorkflows: liveWorkflowIds.length,
			unmergedWorktrees: Math.max(0, input.unmergedWorktrees ?? 0),
			runningBgTasks: Math.max(0, input.runningBgTasks ?? 0),
		};
		const tempDept = input.temporaryDepartment?.trim() || undefined;
		if (tempDept) {
			release = {
				scope: "department",
				department: tempDept,
				armed: false,
				acceptingWork,
				liveWorkflowIds,
				blockers,
				condition: `follows temporary department "${tempDept}" (stays warm across waves until department dissolves)`,
			};
		} else {
			const armed = input.autoReleasePending === true;
			release = {
				scope: "drain",
				armed,
				acceptingWork,
				liveWorkflowIds,
				blockers,
				condition: armed
					? "armed — temporary members auto-release individually when idle; empty pool auto-dissolves once 0 queued, 0 open tasks, 0 live workflows, 0 unmerged worktrees, 0 bg_tasks"
					: "per-task temporary — members auto-release individually when their tasks finish and the pool auto-dissolves when empty (use a standing pool for reusable work)",
			};
		}
	}

	return {
		name: input.name,
		role: input.role,
		department: input.department,
		temporary: input.temporary,
		lifecycle,
		contextPolicy,
		acceptingWork,
		total,
		active,
		available,
		queued,
		members: liveMembers,
		...(release ? { release } : {}),
	};
}

/** Format non-zero blockers holding a temporary pool alive (`undefined` when all blockers are 0). */
export function formatPoolHeldBySummary(
	release: GetWfJsonPoolRelease,
	options: { compact?: boolean } = {},
): string | undefined {
	const compact = options.compact === true;
	const b = release.blockers;
	const parts: string[] = [];
	if (b.liveWorkflows > 0) {
		if (compact) {
			parts.push(`${b.liveWorkflows} live wf`);
		} else {
			const shown = release.liveWorkflowIds.slice(0, 4).join(", ");
			const more = release.liveWorkflowIds.length > 4 ? ` +${release.liveWorkflowIds.length - 4} more` : "";
			const idPart = shown ? ` (${shown}${more})` : "";
			parts.push(`${b.liveWorkflows} live ${b.liveWorkflows === 1 ? "workflow" : "workflows"}${idPart}`);
		}
	}
	if (b.queuedTasks > 0) {
		parts.push(compact ? `${b.queuedTasks} queued` : `${b.queuedTasks} queued ${b.queuedTasks === 1 ? "task" : "tasks"}`);
	}
	if (b.openTasks > 0) {
		parts.push(compact ? `${b.openTasks} open` : `${b.openTasks} open ${b.openTasks === 1 ? "task" : "tasks"}`);
	}
	if (b.unmergedWorktrees > 0) {
		parts.push(
			compact
				? `${b.unmergedWorktrees} unmerged wt`
				: `${b.unmergedWorktrees} unmerged ${b.unmergedWorktrees === 1 ? "worktree" : "worktrees"}`,
		);
	}
	if (b.runningBgTasks > 0) {
		parts.push(
			compact
				? `${b.runningBgTasks} bg`
				: `${b.runningBgTasks} active ${b.runningBgTasks === 1 ? "bg_task" : "bg_tasks"}`,
		);
	}
	return parts.length > 0 ? parts.join(", ") : undefined;
}

/** Concise trailing metadata appended to 1-line `[ORG]` / `[DEPTS]` pool rows (preserves existing prefixes). */
export function formatPoolOrgMetadata(
	pool: Pick<GetWfJsonPool, "role" | "temporary" | "lifecycle" | "acceptingWork" | "release">,
): string[] {
	const lifecycle = pool.lifecycle ?? (pool.temporary ? "temporary" : "standing");
	const parts: string[] = [lifecycle, poolContextPolicyLabel(pool.role, true)];
	if (pool.temporary) {
		parts.push(pool.acceptingWork ? "accepting" : "paused");
		if (pool.release) {
			if (pool.release.scope === "department" && pool.release.department) {
				parts.push(`follows dept "${pool.release.department}"`);
			} else {
				const held = formatPoolHeldBySummary(pool.release, { compact: true });
				if (held) parts.push(`held by ${held}`);
				else parts.push(pool.release.armed ? "draining" : "per-task");
			}
		}
	}
	return parts;
}

/** Multi-line structured pool inspection card rendered by `pool({ action: "list", name? })`. */
export function formatPoolDetailCard(
	pool: GetWfJsonPool,
	formatMember: (name: string) => string = (name) => name,
): string {
	const scopeLabel = pool.department ? `dept "${pool.department}"` : "boss direct";
	const memberList = pool.members.map(formatMember).join(", ") || "(empty)";
	const lines: string[] = [
		`- ${pool.name}`,
		`  role: ${pool.role} · topology: pool (${scopeLabel}) · lifecycle: ${pool.lifecycle}`,
		`  context: ${poolContextPolicyLabel(pool.role)} · accepting: ${pool.acceptingWork ? "yes" : "no"} · idle: ${pool.available}/${pool.total} · queued: ${pool.queued}`,
	];
	if (pool.release) {
		lines.push(`  release: ${pool.release.condition}`);
		const held = formatPoolHeldBySummary(pool.release, { compact: false });
		if (held) {
			lines.push(`  held by: ${held}`);
		} else if (pool.release.scope === "drain") {
			lines.push(
				pool.release.armed
					? "  held by: none (eligible for next auto-dissolve sweep)"
					: "  held by: none (members auto-release per task; use a standing pool for reusable work)",
			);
		}
	}
	lines.push(`  members: ${memberList}`);
	return lines.join("\n");
}
