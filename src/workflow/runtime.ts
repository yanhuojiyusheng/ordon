import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { ActivityRosterEntry } from "./activity.js";
import { existsSync } from "node:fs";
import { basename, join, relative } from "node:path";
import {
	loadConfigForHost,
	patchConfigFile,
	resolveConfigScopePath,
	type ConfigPatch,
	type ConfigScope,
	type GlobalConfigNotice,
} from "../project/config.js";
import { appendCrashLog } from "../project/crash-log.js";
import { type NotPromise, withStateLock } from "../project/lock.js";
import { DEFAULT_TEAM, pauseStateFile, memberDeliverableFile, projectTmpDirs, reportFile, ORDON_LOCK_DIR, ordonPaths, taskBodyHint, type OrdonPaths } from "../project/paths.js";
import { DEFAULT_STALE_TMP_MS, sweepProjectTmpDir, sweepStaleTempDirs } from "../project/tmp-cleanup.js";
import { rolePrompt, upOf } from "../prompts/roles.js";
import { RackPool } from "../rack/host.js";
import { runBgTaskForHost, type BgTaskExecHost } from "./bg-task-exec.js";
import { resolveMemberModelConfig, resolveMemberSkillsConfig } from "../rack/model-spec.js";
import { waitSkippedNotice, type MemberContextBlock, type MemberRpcPayload, type MemberRpcReply, type RackEvent, type RoleDistillSpec } from "../rack/rack-protocol.js";
import { firstBatchNotice, reconcileApproval, type HireApplicant, type HireRequest } from "../team/approval.js";
import { actingSuperiorOfDepartment, activeManagerOfDepartment, alignDepartments, departmentOf, departmentTreeOrder, directReportsOf, membersOf, migrateDirect, parentOf, type PermanentDirectSpan, permanentDirectSpan, vacancies } from "../team/department.js";
import type { PoolToolParams } from "../tools/pool-schema.js";
import type {
	BossCreateWfParams,
	BossFinishWfParams,
	BossGetWfParams,
	BossUpdateWfParams,
	MemberCreateWfParams,
	MemberFinishWfParams,
	MemberGetWfParams,
	MemberUpdateWfParams,
} from "../tools/wf-schema.js";
import {
	mutateWorkflowLedger,
	ownWorkflow,
	readWorkflowHistory,
	readWorkflowLedgerDegraded,
	readWorkflowLedgerStrict,
} from "./graph-store.js";
import {
	activeWorkflowIdsForOwnerForHost,
	createWfForHost,
	finishWfForHost,
	hasActiveWorkflowForOwnerForHost,
	onWorkflowTaskDeliveredForHost,
	onWorkflowTaskFailedForHost,
	onWorkflowTaskSettledForHost,
	resumeRunningWorkflowGatesForHost,
	updateWfForHost,
	type CreateWfResult,
	type FinishWfResult,
	type UpdateWfResult,
	type WorkflowDeliveryInput,
	type WorkflowDeliveryOutcome,
	type WorkflowEngineHooks,
} from "./graph-engine.js";
import { clearDepartmentInspectShortMemos } from "./dept-unit-inspect.js";
import { disposeIdleDeptInspectWorker } from "./dept-unit-inspect-async.js";
import { getWfTextForHost } from "./graph-query.js";
import {
	inspectEnvironmentReadiness,
	type EnvDoctorProbes,
	type EnvDoctorReport,
} from "./env-doctor.js";
import {
	inspectRuntimeStateForHost,
	reconcileRuntimeStateForHost,
	type StateReconcileReport,
	type StateReconcileResult,
} from "./state-reconcile.js";
import { collectWorkflowVerificationIds } from "./settlement-summary.js";
import { clearTaskVerification } from "./verification-store.js";
import { WfChangesTracker } from "./wf-changes.js";
import { drainPoolQueueForHost, handlePoolActionForHost, markTemporaryPoolAutoReleasePending, sweepTemporaryPoolsForHost, type PoolActionResult, type PoolSchedulerHooks } from "./tasks/pool-scheduler.js";
import { createTaskForHost, type CreateTaskWorkflowMeta } from "./tasks/create-task.js";
import type { ApprovalRecord } from "../team/hire.js";
import { ensureDirs, loadTeam, saveTeam } from "../team/team.js";
import {
	DEFAULT_CONFIG,
	type Member,
	type MemberCost,
	type MemberStatus,
	type MemberUsage,
	type OrdonConfig,
	type Team,
	type ThinkingLevel,
} from "../team/types.js";
import type { VizEvent } from "../tui/view/types.js";
import {
	AcceptanceRunner,
	computeWorktreeContentDigest,
	computeWorktreeContentFingerprint,
	observeMemberVerificationAsyncForHost,
	observeMemberVerificationForHost,
} from "./acceptance-runner.js";
import { GateQueue, type GatePermit } from "./gate-queue.js";
import {
	DEFAULT_PROVIDER_RETRY_DELAYS_MS,
	formatMemberFaultPauseReason,
	type BossFault,
} from "./boss-fault.js";
import {
	BgTaskManager,
	extractBgCheckSummary,
	type BgTaskActionResult,
	type BgTaskCompletionEvent,
} from "./bg-tasks.js";
import { formatVerificationBlock, isTrustworthyVerificationCommand } from "./verification.js";
import { readAllTaskVerifications, readTaskVerification, recordTaskVerification } from "./verification-store.js";
import {
	formatDeliveryTreeProvenanceLines,
	resolveDeliveryTreeProvenance,
	type DeliveryTreeProvenance,
} from "./tree-provenance.js";
import { readMemberProfiles } from "./member-profile.js";
import { incrementOpsCounters, readOpsCounters, type TeamOpsCounters } from "./ops-counters.js";
import type { BoardMutationInput } from "./board-edit.js";
import { deriveTaskTitle, resolveTaskGoal, type DismissedFinding, type TaskBrief, type TaskPatchInput, type WriteScopeEntry } from "./brief.js";
import { distillRoleSwitchSessionFile } from "./clone-seed.js";
import { clearFacts } from "./facts.js";
import { FollowUpBatcher, SteerBatcher, type FollowUpPruneResult, type QueuedFollowUp } from "./followup-batch.js";
import { buildMemberState, type MemberTaskEntry, type OrdonState } from "./inject.js";
import { formatDuration, type CostReportRow, type TaskMetricRecord } from "./metrics.js";
import type { TokenTraceRecord } from "./token-trace.js";
import { PlanState } from "./plan-state.js";
import type { TaskUsageTracker } from "./task-usage.js";
import { planCounts, renderPlanTreeLines, type TaskPlanSnapshot } from "./task-plan.js";
import { READ_ONLY_HINT, isReadOnlyCommand, sandboxAvailable, sandboxCommand } from "./readonly.js";
import { refreshRepoSkeleton, writeRepoSkeleton } from "./repo-map.js";
import { clipText, redactCommandSecrets, type SnapshotMemory } from "./report.js";
import { verifyDeliverableFile } from "./deliverable.js";
import {
	clearStoppedLedgerForHost,
	collectArchiveForHost,
	commitRosterChangeForHost,
	flushArchivesForHost,
	flushStoppedTaskHistoryForHost,
	stopMemberWorkForHost,
} from "./roster/recall.js";
import { fireArchivedMembersForHost } from "./roster/temporary-release.js";
import {
	BossDeliveryBuffer,
	DEFAULT_STALE_OWNER_BUFFER_MS,
	sweepStaleBossOwnerBuffers,
} from "./delivery/boss-buffer.js";
import { fileStatKey, PauseController } from "./pause-controller.js";
import { UsageAccountant } from "./usage-accounting.js";
import { WaitStallInspector } from "./wait-stall-inspector.js";
import { WorkflowBoardService } from "./workflow-board.js";
import { DeliveryController } from "./runtime-delivery.js";
import { RosterController, type StoppedTargetIdentity } from "./runtime-roster.js";
import { TaskController, stampPlanEpoch } from "./runtime-tasks.js";
import {
	hasVisibleText,
	isRuntimeInstanceActive,
	messageFrom,
	registerRuntimeInstance,
	replyRoute,
	unregisterRuntimeInstance,
	type AssignedTaskRecord,
	type BashAdmitEvent,
	type BgTaskRequestParams,
	type DelegateEvent,
	type BatchFinishTaskResult,
	type FinishTaskResult,
	type HireInput,
	type FinishTaskItemOverride,
	type HireResult,
	type MemberIdentity,
	type NoteEvent,
	type PauseResult,
	type PauseWorkOptions,
	type QueuedTask,
	type ReloadTask,
	type ReloadWaitState,
	type ResumeResult,
	type RuntimeHost,
	type SendTalkResult,
	type OrdonRuntimeOptions,
	type TalkResult,
	type UpdatePlanResult,
	type UpdateTaskResult,
	type WorkflowBoardReadResult,
	type WorkflowBoardWriteResult,
} from "./runtime-types.js";
import { StatusTracker } from "./status.js";
import { lookupTaskHistoryById, MAX_TASK_HISTORY, readTaskHistory, readTaskHistoryMap, type InFlightTaskRecord, type TaskHistoryRecord } from "./task-history.js";
import { readTasks, type StoredTask } from "./task-journal.js";
import { readTaskLedger, TaskStore, type UnifiedTaskRecord } from "./task-store.js";
import { resolveWaitIdleTimeoutMs, resolveWaitSeconds, WaitBarrierManager, type NotificationGuard, type WaitEventType, type WaitRequest } from "./wait-barrier.js";
import {
	headTreeOf,
	inspectSnapshotDrift,
	inspectWorkingTreeDirtiness,
	isDepartmentWorktree,
	isScratchWorktree,
	isSnapshotWorktree,
	pendingGitState,
	resolveMergeTarget,
	type SnapshotMergeVerification,
	type WorktreeMergeStrategy,
	type WorktreeRecord,
	type WorktreeShowOptions,
} from "./worktree.js";
import { refreshWorkflowBaseSyncAfterMergeCompletion, WorktreeCoordinator } from "./worktree-coordinator.js";

export type {
	AssignedTaskRecord,
	BatchFinishTaskResult,
	FinishTaskItemOverride,
	FinishTaskResult,
	HireInput,
	HireResult,
	PauseResult,
	PauseWorkOptions,
	ReloadTask,
	ReloadWaitState,
	ReloadWaitingMember,
	ResumeResult,
	SendTalkResult,
	OrdonRuntimeOptions,
	TalkResult,
	UpdatePlanResult,
	UpdateTaskResult,
} from "./runtime-types.js";
export type { PendingTask } from "./task-journal.js";
export { DEFAULT_STALE_OWNER_BUFFER_MS, isRuntimeInstanceActive, messageFrom, replyRoute, sweepStaleBossOwnerBuffers };

/** /** Cap of the completed member RPC reply cache: only enough to cover the redelivery window; overflow evicts in insertion order, never persisted. */
const MEMBER_RPC_REPLY_CACHE_LIMIT = 200;

/** /** Busy timeout for the input-availability judgment: it runs inside the synchronous input hook, so waiting the full 500ms cross-process lock timeout would visibly stall the user's line. */
const INPUT_LOCK_TIMEOUT_MS = 100;

/** Short idempotency replay window (ms) for completed mutating member RPCs retried with a fresh `requestId` after a timeout or disconnect. */
export const MEMBER_RPC_SHAPE_REPLAY_TTL_MS = 15_000;

/**
 * Whether a completed `ok: true` member RPC may be safely replayed by shape within `MEMBER_RPC_SHAPE_REPLAY_TTL_MS`
 * when retried under a new `requestId`.
 *
 * Excluded so fresh reads, factory creations, and relative increments are never swallowed:
 * - read-only queries (`board` read, `worktree` list/show/snapshot, `pool` list, `create_wf` preview);
 * - factory/non-idempotent writes (new `create_wf` without `wfId`, `worktree` `create` and `sync`);
 * - relative increments (`update_wf` with `extendCycles`, `board` with `prepend`, `plan` with `advance`);
 * - repeatable conversations (`talk`, `note`), `bg_task`, and `deliver` (which has its own disk-verified pointer replay).
 */
export function isShapeReplayableMemberRpc(request: MemberRpcPayload): boolean {
	switch (request.kind) {
		case "delegate":
		case "dept":
			return true;
		case "finish_wf":
			return request.preview !== true;
		case "create_wf":
			return request.preview !== true && typeof request.wfId === "string" && request.wfId.trim().length > 0;
		case "update_wf":
			return request.extendCycles === undefined && request.target === undefined;
		case "pool":
			return request.action !== "list";
		case "worktree":
			return (
				request.action === "init" ||
				request.action === "merge" ||
				request.action === "drop" ||
				request.action === "prune"
			);
		case "board":
			return request.prepend === undefined && (request.content !== undefined || request.oldText !== undefined);
		case "plan":
			return Array.isArray(request.steps);
		case "talk":
		case "note":
		case "deliver":
		case "bg_task":
		case "bash_admit":
			return false;
	}
}

/** Whether a member RPC mutates state and therefore invalidates prior cached shape replies for that member/generation (prevents A → B → A over-replay). */
function isMutatingMemberRpc(request: MemberRpcPayload): boolean {
	switch (request.kind) {
		case "delegate":
		case "update_wf":
		case "dept":
		case "plan":
		case "deliver":
		case "note":
			return true;
		case "finish_wf":
			return request.preview !== true;
		case "create_wf":
			return request.preview !== true;
		case "pool":
			return request.action !== "list";
		case "worktree":
			return request.action !== "list" && request.action !== "show" && request.action !== "snapshot";
		case "board":
			return (
				request.content !== undefined ||
				request.prepend !== undefined ||
				request.oldText !== undefined ||
				request.newText !== undefined
			);
		case "bg_task":
			return request.action === "start" || request.action === "cancel" || request.action === undefined;
		case "talk":
		case "bash_admit":
			return false;
	}
}

/**
 * Canonical shape key for member RPC deduplication.
 *
 * `requestId` is regenerated on every tool call (tools/member/request.ts's `nextRequestId`), and `PlanEvent.updatedAt`
 * is stamped with `Date.now()` on every invocation. Stripping both lets an identical retry merge into an in-flight call
 * and lets idempotent mutating RPCs replay their completed reply inside the short `MEMBER_RPC_SHAPE_REPLAY_TTL_MS` window.
 */
export function memberRpcShapeKey(member: string, generation: number, request: MemberRpcPayload): string {
	const stripUpdatedAt = request.kind === "plan";
	const canonical = (value: unknown, depth: number): unknown => {
		if (depth > 3 || value === null || typeof value !== "object") return value;
		if (Array.isArray(value)) return value.map((item) => canonical(item, depth + 1));
		const out: Record<string, unknown> = {};
		const rec = value as Record<string, unknown>;
		for (const key of Object.keys(rec).sort()) {
			if (key === "requestId") continue;
			if (depth === 0 && stripUpdatedAt && key === "updatedAt") continue;
			out[key] = canonical(rec[key], depth + 1);
		}
		return out;
	};
	// The key carries the sender's generation: after a same-name rehire the old session's in-flight/cached shape must not absorb (nor reply for) the new member's call.
	return `${member}#${generation}\u0000${JSON.stringify(canonical(request, 0))}`;
}

/**
 *  * Ordon's runtime orchestrator: ties config, roster, the rack pool, state tracking and the domain controllers together.
 *
 *
 *  * - `roster` ([runtime-roster.ts](runtime-roster.ts)): headcount, approvals, recall, departments and handover
 *  * - `delivery` ([runtime-delivery.ts](runtime-delivery.ts)): receipt routing, wait barriers, reports and manager delegation
 *  * - `tasks` ([runtime-tasks.ts](runtime-tasks.ts)): task ledger, dispatch, isolated rework, cancellation, finish and the execution pipeline
 *  * - `pause` ([pause-controller.ts](pause-controller.ts)): team-wide pause/resume lifecycle and `pause.json` coordination
 *  * - `bossBuffer` ([delivery/boss-buffer.ts](delivery/boss-buffer.ts)): Boss undelivered buffer persistence, replay queue, and flush orchestration
 *  * - `usage` ([usage-accounting.ts](usage-accounting.ts)): token/cost/session usage watermarks, turn traces, and cost reporting
 *  * - `waitInspector` ([wait-stall-inspector.ts](wait-stall-inspector.ts)): wait-graph stall/deadlock detection and reload wait-state handoff
 *  * - `boards` ([workflow-board.ts](workflow-board.ts)): root/department/workflow boards and handover notes
 */
/** Concurrent running-member threshold to enter adaptive on-demand `focused` streaming (hysteresis upper bound). */
export const ADAPTIVE_STREAM_FOCUSED_ENTER = 6;
/** Concurrent running-member threshold to return to full `"all"` streaming (hysteresis lower bound). */
export const ADAPTIVE_STREAM_FOCUSED_EXIT = 4;

/** Empty roster placeholder for recovery mode: no members, no departments, nothing the recovery commands could accidentally write back. */
function recoveryRoster(paths: OrdonPaths): Team {
	return { version: 1, createdAt: new Date().toISOString(), root: paths.projectRoot, departments: [], members: {} };
}

export class OrdonRuntime {
	readonly paths: OrdonPaths;
	/** /** The project root this runtime is bound to: switching directories requires a rebuild, otherwise writes land in the previous project's team. */
	readonly instanceId = randomUUID();
	readonly cwd: string;
	readonly config: OrdonConfig;
	/** /** Record of a global-config read failure; computed once at startup and never inside the turn loop. */
	readonly configNotice: GlobalConfigNotice | undefined;
	readonly pool: RackPool;
	readonly tracker: StatusTracker;
	readonly gateQueue: GateQueue;
	readonly bgTasks: BgTaskManager;
	private readonly acceptanceRunner: AcceptanceRunner;
	private readonly host: RuntimeHost;
	team: Team;
	/** /** Most recent approval record, used by the panel and logs. */
	lastApproval: ApprovalRecord | undefined;
	/** /** Hire requests awaiting the user (read back from `approval.json` after a restart or a session switch). */
	approval: HireRequest | undefined;
	private approvalDialog: AbortController | undefined;
	private pending = new Map<string, QueuedTask>();
	/** /** Tasks a non-writing role activated in parallel on an existing active turn (settled together with that turn or with report(done)). */
	private concurrentTasks = new Set<string>();
	/** /** Wrap-up promise for each task already queued for execution (so cancel can wait for the write lock and worktree to be released). */
	private taskPromises = new Map<string, Promise<void>>();
	/** /** Unified ledger of every task not yet closed by a superior's `finish_task` (`tasks.json` v2; drives recovery and the member `[TASKS]` block). */
	private readonly taskStore: TaskStore;
	readonly assignedTasks: Map<string, AssignedTaskRecord>;
	/** /** Current state of the foreground boss (shown on the first line of a member's `[TEAM]` block). */
	private bossLiveState = "idle";
	private releaseTaskSession: (() => void) | undefined;
	private stoppingMembers = new Set<string>();
	private sendingHandovers = new Map<string, Promise<number>>();
	private started = false;
	private stopped = false;
	private readonly worktrees: WorktreeCoordinator;
	private readonly planState: PlanState;
	private readonly waitBarriers = new WaitBarrierManager();
	/** /** Completed member RPC replies (`member\u0000requestId` → shape key and reply); a redelivery with the same id is replayed directly. */
	private readonly memberRpcReplies = new Map<string, { shape: string; reply: MemberRpcReply }>();
	/** Short-TTL completed `ok: true` replies keyed by canonical shape for idempotent mutating RPCs retried under a fresh `requestId`. */
	private readonly memberRpcShapeReplies = new Map<string, { reply: MemberRpcReply; completedAt: number }>();
	/** Active and waiting non-slot OS-pressure leases for member non-lightweight `bash` commands (`member#gen:leaseId`). */
	private readonly bashLeases = new Map<
		string,
		{
			id: string;
			leaseId: string;
			gateKey: string;
			member: string;
			generation: number;
			department?: string;
			command: string;
			dir: string;
			dirLabel: string;
			enqueuedAt: number;
			startedAt?: number;
			abort: AbortController;
			permit?: GatePermit;
		}
	>();
	/** Recently finished/cancelled non-lightweight member `bash` leases (≥1s or cancelled, capped to 20) surfaced in `/ordon bg`. */
	private readonly recentBashLeases: import("./bg-tasks.js").BgTaskView[] = [];
	private bashLeaseViewSeq = 0;
	/** Adaptive streaming state: switches to on-demand `focused` mode when many members run concurrently. */
	private watchedStreamMembers: string[] = [];
	private adaptiveStreamMode: "all" | "focused" = "all";
	/** /** In-flight member RPCs (shape key → first-round promise); a retry with a new id joins this round instead of persisting and delivering again. */
	private readonly memberRpcInFlight = new Map<string, Promise<MemberRpcReply>>();
	private readonly followUpBatcher = new FollowUpBatcher();
	private readonly steerBatcher = new SteerBatcher();
	private readonly wfChangesTracker = new WfChangesTracker();
	private readonly memberSnapshots = new Map<string, SnapshotMemory>();
	private teamStatKey: string | undefined;
	private approvalStatKey: string | undefined;
	private defaultModel: { model?: string; thinkingLevel?: ThinkingLevel } | undefined;
	private dispatchBatch: Promise<void> | undefined;
	/** /** Other writers may only start once the writer working directly in the git main directory has finished. */
	private mainWriter: Promise<void> | undefined;
	private mainWriterMember: string | undefined;
	/** /** Counter of roster/department changes triggered by a non-Boss principal; folded into Boss's strong-consistency scope so a stale roster cannot lag behind. */
	private bossExternalRevision = 0;
	/** /** Tasks that are queued or wrapping up, used when waiting for cleanup. */
	private draining = new Set<Promise<void>>();
	private taskQueues = new Map<string, Promise<void>>();
	/** /** Gate closed: once clear is confirmed no new dispatch is accepted (M2). */
	private closing = false;
	/** /** Timer for the background sweep of idle temp directories (first run 15 seconds after startup, then every 30 minutes). */
	private tmpSweepTimer: NodeJS.Timeout | undefined;
	private tmpSweepInterval: NodeJS.Timeout | undefined;
	/** /** Current conversation target: undefined = boss (default), a member name = talk to that person directly. */
	private target: string | undefined;
	/** Generation of the focused member; a same-name rehire must not silently inherit the previous member's focus. */
	private targetGeneration: number | undefined;

	private readonly options: OrdonRuntimeOptions;
	private readonly usage: UsageAccountant;
	private readonly boards: WorkflowBoardService;
	private readonly waitInspector: WaitStallInspector;
	private readonly bossBuffer: BossDeliveryBuffer;
	private readonly pause: PauseController;
	private readonly roster: RosterController;
	private readonly delivery: DeliveryController;
	private readonly tasks: TaskController;
	/** Completed `bg-*` ids whose completion wake has already been routed (prevents duplicate completion delivery). */
	private readonly completedBgReceiptIds = new Set<string>();
	/** Terminal `bg-*` ids already inspected (`bg_task status`) or cancelled by their owner (evicts stale queued completion wakes). */
	private readonly acknowledgedBgTasks = new Set<string>();

	constructor(options: OrdonRuntimeOptions) {
		this.options = options;
		this.cwd = options.cwd;
		this.paths = ordonPaths(options.cwd, options.teamName);
		const loaded = options.recovery ? { config: DEFAULT_CONFIG } : loadConfigForHost(this.paths);
		this.config = loaded.config;
		this.gateQueue = new GateQueue({
			config: this.config.gateQueue,
			onMemoryPressure: () => {
				// Reclaim idle rack sessions (>= 60s inactive) when the host hits memory or swap pressure.
				this.pool?.evictIdleSessionsUnderPressure(60_000);
			},
		});
		this.acceptanceRunner = new AcceptanceRunner({ gateQueue: this.gateQueue });
		this.configNotice = options.recovery ? undefined : (loaded as { globalError?: GlobalConfigNotice }).globalError;
		this.defaultModel = options.defaultModel;
		// // A degraded directory layout (status/reports taken over by a regular file, etc.) is not fatal: each problem is handed to the foreground as a
		// // warning, otherwise startup looks fine while features silently go missing. A callback that throws must also be isolated per item; it must never block construction.
		// Recovery mode never touches the broken team directory: it must not create the directory scaffolding or an empty `board.md`, so the state
		// it cannot parse stays exactly as the user left it (and deleting/clearing then works on whatever is really there).
		if (!options.recovery) {
			for (const warning of ensureDirs(this.paths)) {
				try {
					this.options.onWarning?.(warning);
				} catch {
					// // A broken warning callback only drops this one notice; startup continues.
				}
			}
		}
		// Recovery mode never reads the roster: a corrupt `team.json` is exactly the thing the recovery commands have to survive.
		this.team = options.recovery ? recoveryRoster(this.paths) : this.loadRoster();
		if (migrateDirect(this.team)) alignDepartments(this.team);
		this.teamStatKey = fileStatKey(this.paths.team);
		// Recovery mode also skips `reconcileApproval`: its lock-protected body reloads `team.json` (approval.ts:144) and would rethrow TeamError for exactly
		// the corrupt roster this lane exists to survive (a pending approval plus a broken roster used to make list/use/delete/clear unreachable).
		this.approval = options.recovery ? undefined : reconcileApproval(this.paths, this.config);
		this.approvalStatKey = fileStatKey(this.paths.approval);
		this.pool = new RackPool({
			cwd: options.cwd,
			rackSize: this.config.rackSize,
			sessionsDir: this.paths.members,
			ordonRoot: this.paths.root,
			codemode: this.config.codemode,
			readonlySandbox: this.config.readonlySandbox,
			memberCompaction: this.config.memberCompaction,
			...(this.config.memberExtensions ? { memberExtensions: this.config.memberExtensions } : {}),
			...(this.config.rack?.env ? { rackEnv: this.config.rack.env } : {}),
			onWarning: (message) => this.options.onWarning?.(message),
			// A repaired sessions link must restore dispatch in the same process: the pool re-asks the roster right before it starts a marked member.
			refreshMemberAvailability: (member) => this.revalidateMemberSessionAvailability(member),
		});
		this.worktrees = new WorktreeCoordinator(this.cwd, this.paths, this.pool);
		this.bgTasks = new BgTaskManager(this.paths, (event) => this.handleBgTaskComplete(event), {
			gateQueue: this.gateQueue,
			onChange: () => this.options.onChange?.(),
			// A queued task skipped tail-alert scheduling while queued; once admitted it becomes a silent running command
			// candidate, so re-arm only its own owner's wake (Boss/sitting manager; leaf owners are filtered out).
			onAdmit: (owner) => this.delivery.armTailAlertWake(owner),
		});
		this.planState = new PlanState(this.paths, () => this.options.onChange?.());
		this.tracker = new StatusTracker(
			this.paths,
			this.config,
			() => this.options.onChange?.(),
			(status) => {
				try {
					this.delivery.notifyStuck(status);
				} catch (error) {
					appendCrashLog({
						source: "runtime-stuck-notify",
						cwd: this.cwd,
						members: [status.name],
						summary: `stuck-alert delivery failed (${status.name}): ${(error as Error).message}`,
						error,
					});
					if (process.env.PI_ORDON_DEBUG) console.error(`[ordon] stuck-alert delivery failed (${status.name}):`, (error as Error).message);
				}
			},
			(name, totalActiveMs) => {
				this.usage.persistMemberActiveMs(name, totalActiveMs);
			},
			// Roster notices from the status hydrate reach the same user-visible channel as every other runtime warning (once, not per poll).
			(message) => this.notifyWarning(message),
			(member) => this.options.onStreamChange?.(member),
		);

		this.usage = this.createUsageAccountant();
		this.boards = this.createWorkflowBoardService();
		this.waitInspector = this.createWaitStallInspector();
		this.bossBuffer = this.createBossDeliveryBuffer();
		this.pause = this.createPauseController();
		this.host = this.createHostBridge();
		this.taskStore = new TaskStore(this.paths, {
			// // The ledger exists at startup but cannot be read (0 bytes / bad JSON / missing field): warn immediately,
			// // never silently treat it as an empty ledger and let the first write be the thing that reveals it.
			onReadFault: (message) => this.options.onWarning?.(message),
		});
		this.assignedTasks = this.taskStore.records;
		this.roster = new RosterController(this.host);
		this.delivery = new DeliveryController(this.host);
		this.tasks = new TaskController(this.host);
		this.tasks.loadAssignedTasks();
		this.pause.loadPauseState();
		this.usage.rehydrateUsageFromTokenTrace();
		this.bossBuffer.hydratePersistedBossBuffer();
		this.pool.onMemberRpc((member, request) => this.handleMemberRpc(member, request));
		registerRuntimeInstance(this.instanceId);
	}

	/** Compatibility accessors delegating to collaborators for white-box tests. */
	private get usageTracker(): TaskUsageTracker {
		return this.usage.usageTracker;
	}

	private get paused(): boolean {
		return this.pause.paused;
	}

	private set paused(value: boolean) {
		this.pause.paused = value;
	}

	private get pausedTasks(): ReloadTask[] {
		return this.pause.pausedTasks;
	}

	private set pausedTasks(value: ReloadTask[]) {
		this.pause.pausedTasks = value;
	}

	private get pausedTalkMembers(): string[] {
		return this.pause.pausedTalkMembers;
	}

	private set pausedTalkMembers(value: string[]) {
		this.pause.pausedTalkMembers = value;
	}

	private get retryMembers(): Map<string, number> {
		return this.pause.retryMembers;
	}

	private createUsageAccountant(): UsageAccountant {
		const rt = this;
		return new UsageAccountant({
			get paths() { return rt.paths; },
			get config() { return rt.config; },
			get team() { return rt.team; },
			get tracker() { return rt.tracker; },
			get assignedTasks() { return rt.assignedTasks; },
			get defaultModel() { return rt.defaultModel; },
			get closing() { return rt.closing; },
			get usageFlushMs() { return rt.options.usageFlushMs; },
			reload: () => rt.reload(),
			markRosterSaved: () => rt.markRosterSaved(),
			worktreeOf: (taskId) => rt.worktreeOf(taskId),
			ensureActiveUsageBuckets: (member, generation, snapshot, options) =>
				rt.tasks.ensureActiveUsageBuckets(member, generation, snapshot, options),
			resetFooterDelta: (member) => rt.delivery.resetFooterDelta(member),
			onChange: () => { rt.options.onChange?.(); },
		});
	}

	private createWorkflowBoardService(): WorkflowBoardService {
		const rt = this;
		return new WorkflowBoardService({
			get paths() { return rt.paths; },
			get team() { return rt.team; },
			get assignedTasks() { return rt.assignedTasks; },
			reload: () => rt.reload(),
			reloadAssignedTasks: () => rt.tasks.reloadAssignedTasks(),
			mutateAssignedTasks: (mutate, options) => rt.tasks.mutateAssignedTasks(mutate, options),
			codenameOf: (name) => rt.codenameOf(name),
			syncMemberContext: (member, reanchor) => rt.syncMemberContext(member, reanchor),
			emitViz: (event) => rt.emitViz(event),
			onChange: () => { rt.options.onChange?.(); },
		});
	}

	private createWaitStallInspector(): WaitStallInspector {
		const rt = this;
		return new WaitStallInspector({
			get paths() { return rt.paths; },
			get config() { return rt.config; },
			get team() { return rt.team; },
			get pool() { return rt.pool; },
			get tracker() { return rt.tracker; },
			get bgTasks() { return rt.bgTasks; },
			get waitBarriers() { return rt.waitBarriers; },
			get followUpBatcher() { return rt.followUpBatcher; },
			get steerBatcher() { return rt.steerBatcher; },
			get pending() { return rt.pending; },
			get assignedTasks() { return rt.assignedTasks; },
			get stoppingMembers() { return rt.stoppingMembers; },
			get bossState() { return rt.bossLiveState; },
			get stopped() { return rt.stopped; },
			get closing() { return rt.closing; },
			get isPaused() { return rt.pause.isPaused; },
			hasBufferedBossDeliveries: () => rt.bossBuffer.hasBufferedBossDeliveries(),
			pausedTarget: (name) => rt.pausedTarget(name),
			pendingApproval: () => rt.pendingApproval(),
			codenameOf: (name) => rt.codenameOf(name),
			hasIdleCoalesce: (owner) => rt.delivery.hasIdleCoalesce(owner),
			deliverBossStallNotice: (payload, receiptsDone) => {
				incrementOpsCounters(rt.paths, { notificationsEmitted: 1 });
				rt.delivery.deliverBossDirect(payload, true, receiptsDone ? { receiptsDone } : undefined);
			},
			deliverMemberStallNotice: (target, payload, department, receiptsDone) => {
				rt.delivery.deliverMemberDirect(target, payload, {
					from: "ordon",
					department,
					...(receiptsDone ? { receiptsDone } : {}),
				});
			},
			formatActiveProgress: (owner) => rt.formatActiveProgress(owner),
			formatCapacityFooter: (owner, options) => rt.formatCapacityFooter(owner, options),
			findIdleStalledTargets: (owner, options) => rt.findIdleStalledTargets(owner, options),
			hasActiveWorkflowForOwner: (owner, workflowId) => rt.hasActiveWorkflowForOwner(owner, workflowId),
			releaseWaitBarrier: (owner, reason, deliver) => rt.releaseWaitBarrier(owner, reason, deliver),
		});
	}

	private createBossDeliveryBuffer(): BossDeliveryBuffer {
		const rt = this;
		return new BossDeliveryBuffer({
			get paths() { return rt.paths; },
			get options() { return rt.options; },
			get waitBarriers() { return rt.waitBarriers; },
			get followUpBatcher() { return rt.followUpBatcher; },
			get steerBatcher() { return rt.steerBatcher; },
			isBossBarrierPreservedForReload: () => rt.waitInspector.isBossBarrierPreservedForReload(),
			cancelBossIdleCoalesce: () => rt.delivery.cancelIdleCoalesce("boss"),
			announceViaDelivery: (text, urgent, opts) => rt.delivery.announceToBoss(text, urgent, opts),
			flushFollowUpsViaDelivery: (owner) => rt.delivery.flushFollowUps(owner),
			flushSteersViaDelivery: (owner) => rt.delivery.flushSteers(owner),
		});
	}

	private createPauseController(): PauseController {
		const rt = this;
		return new PauseController({
			get paths() { return rt.paths; },
			get options() { return rt.options; },
			get team() { return rt.team; },
			get pool() { return rt.pool; },
			get tracker() { return rt.tracker; },
			get worktrees() { return rt.worktrees; },
			get waitBarriers() { return rt.waitBarriers; },
			get followUpBatcher() { return rt.followUpBatcher; },
			get steerBatcher() { return rt.steerBatcher; },
			get usageTracker() { return rt.usage.usageTracker; },
			get bgTasks() { return rt.bgTasks; },
			get acceptanceRunner() { return rt.acceptanceRunner; },
			get pending() { return rt.pending; },
			get assignedTasks() { return rt.assignedTasks; },
			get taskStore() { return rt.taskStore; },
			get stopped() { return rt.stopped; },
			get closing() { return rt.closing; },
			reload: () => rt.reload(),
			codenameOf: (name) => rt.codenameOf(name),
			usageOf: (name) => rt.usageOf(name),
			isCurrentTask: (task) => rt.isCurrentTask(task),
			assignedTasksOf: (name) => rt.assignedTasksOf(name),
			snapshotReloadTasks: () => rt.snapshotReloadTasks(),
			pausePendingTasks: (taskIds) => rt.tasks.pausePendingTasks(taskIds),
			resumeTasksCore: (interrupted, waitState) => rt.resumeTasksCore(interrupted, waitState),
			ensureActiveUsageBuckets: (member, generation, snapshot) =>
				rt.tasks.ensureActiveUsageBuckets(member, generation, snapshot),
			drainBossBarrierBuffer: () => rt.bossBuffer.drainBossBarrierBuffer(),
			restoreBossBuffer: (items) => rt.restoreBossBuffer(items),
			persistBossBarrierItems: (items) => { rt.bossBuffer.persistItemsToStore(items); },
			handoverWaitBarrier: (owner, department, options) => {
				rt.waitInspector.clearIdleStallWake(owner);
				rt.delivery.handoverWaitBarrier(owner, department, options);
			},
			releaseWorktree: (member) => rt.releaseWorktree(member),
			syncMemberContext: (name, reanchor) => rt.syncMemberContext(name, reanchor),
			reconcileHomeBinding: (name) => rt.reconcileHomeBinding(name),
			replayHandovers: () => rt.roster.replayHandovers(),
			recoverPendingReceipts: () => rt.delivery.recoverPendingReceipts(),
			retryDeferredTemporaryReleases: () => rt.retryDeferredTemporaryReleases(),
			emitViz: (event) => rt.emitViz(event),
		});
	}

	private createHostBridge(): RuntimeHost {
		const rt = this;
		return {
			get instanceId() { return rt.instanceId; },
			get cwd() { return rt.cwd; },
			get paths() { return rt.paths; },
			get config() { return rt.config; },
			get pool() { return rt.pool; },
			get tracker() { return rt.tracker; },
			get worktrees() { return rt.worktrees; },
			get planState() { return rt.planState; },
			get waitBarriers() { return rt.waitBarriers; },
			get followUpBatcher() { return rt.followUpBatcher; },
			get steerBatcher() { return rt.steerBatcher; },
			get wfChangesTracker() { return rt.wfChangesTracker; },
			get usageTracker() { return rt.usageTracker; },
			get options() { return rt.options; },
			get pending() { return rt.pending; },
			get concurrentTasks() { return rt.concurrentTasks; },
			get taskPromises() { return rt.taskPromises; },
			get assignedTasks() { return rt.assignedTasks; },
			get taskStore() { return rt.taskStore; },
			get stoppingMembers() { return rt.stoppingMembers; },
			get sendingHandovers() { return rt.sendingHandovers; },
			get memberSnapshots() { return rt.memberSnapshots; },
			get draining() { return rt.draining; },
			armTailAlertWake: (owner?: string) => {
				if (owner) rt.delivery?.armTailAlertWake(owner);
				else rt.delivery?.armAllTailAlertWakes();
			},
			armMemberLongTaskNudge: (member: string) => { rt.delivery?.armMemberLongTaskNudge(member); },
			cancelMemberLongTaskNudge: (member?: string) => { rt.delivery?.cancelMemberLongTaskNudge(member); },
			get taskQueues() { return rt.taskQueues; },
			get team() { return rt.team; },
			set team(value) { rt.team = value; },
			get approval() { return rt.approval; },
			set approval(value) { rt.approval = value; },
			get lastApproval() { return rt.lastApproval; },
			set lastApproval(value) { rt.lastApproval = value; },
			get approvalDialog() { return rt.approvalDialog; },
			set approvalDialog(value) { rt.approvalDialog = value; },
			get releaseTaskSession() { return rt.releaseTaskSession; },
			set releaseTaskSession(value) { rt.releaseTaskSession = value; },
			get dispatchBatch() { return rt.dispatchBatch; },
			set dispatchBatch(value) { rt.dispatchBatch = value; },
			get mainWriter() { return rt.mainWriter; },
			set mainWriter(value) { rt.mainWriter = value; },
			get mainWriterMember() { return rt.mainWriterMember; },
			set mainWriterMember(value) { rt.mainWriterMember = value; },
			get defaultModel() { return rt.defaultModel; },
			get bossState() { return rt.bossLiveState; },
			get stopped() { return rt.stopped; },
			get closing() { return rt.closing; },
			get isPaused() { return rt.pause.isPaused; },

			reload: () => rt.reload(),
			save: () => rt.save(),
			markRosterSaved: () => rt.markRosterSaved(),
			flushPendingMemberUsage: () => rt.usage.flushPendingMemberUsage(),
			wire: (member) => rt.wire(member),
			rebind: (name, roleDistill) => rt.rebind(name, roleDistill),
			assertOpen: (target) => rt.assertOpen(target),
			codenameOf: (name) => rt.codenameOf(name),
			usageOf: (name) => rt.usageOf(name),
			isWriteTask: (target) => rt.isWriteTask(target),
			isSerialTask: (target) => rt.isSerialTask(target),
			isCurrentTask: (task) => rt.isCurrentTask(task),
			hasPausedTask: (target, tasks) => rt.hasPausedTask(target, tasks),
			pausedTarget: (name, tasks) => rt.pausedTarget(name, tasks),
			lockPausedSessions: (tasks) => rt.lockPausedSessions(tasks),
			pendingHireBlock: () => rt.pendingHireBlock(),
			memberTarget: (want, cmd) => rt.memberTarget(want, cmd as "switch" | "stop" | "compact"),
			memberContextOf: (name, reanchor) => rt.memberContextOf(name, reanchor),
			syncMemberContext: (name, reanchor) => rt.syncMemberContext(name, reanchor),
			broadcastMemberContexts: (reanchor) => rt.broadcastMemberContexts(reanchor),
			markBossExternalStateChange: () => { rt.bossExternalRevision += 1; },
			emitViz: (event) => rt.emitViz(event),
			onChange: () => { rt.options.onChange?.(); },
			onWarning: (msg) => { rt.options.onWarning?.(msg); },

			hire: (inputs, applicant, options) => rt.hire(inputs, applicant, options),
			hireWithExistingMoves: (inputs, existingMoves, applicant, options, poolAttachments) =>
				rt.hireWithExistingMoves(inputs, existingMoves, applicant, options, poolAttachments),
			fire: (names, actor) => rt.fire(names, actor),
			createDepartment: (name, manager, options) => rt.createDepartment(name, manager, options),
			moveMembers: (department, members, options) => rt.moveMembers(department, members, options),
			appointManager: (department, manager, options) => rt.appointManager(department, manager, options),
			dissolveEmptyDepartment: (department, options) => rt.dissolveEmptyDepartment(department, options),
			transferToDepartment: (request) => rt.transferToDepartment(request),
			createTask: (target, text, assigner, source, brief, actorGeneration) => rt.createTask(target, text, assigner, source, brief, actorGeneration),
			updateTask: (actor, taskId, patch, actorGeneration) => rt.updateTask(actor, taskId, patch, actorGeneration),
			updatePlan: (actor, rawInput, actorGeneration) => rt.updatePlan(actor, rawInput, actorGeneration),
			refreshMemberPlanStatus: (memberName, treeLines) => rt.refreshMemberPlanStatus(memberName, treeLines),
			sendTalk: (from, targetRaw, text, taskId, signal) => rt.sendTalk(from, targetRaw, text, taskId, signal),
			finishTask: (actor, taskId, opts) => rt.finishTask(actor, taskId, opts),
			finishTasks: (actor, taskIds, opts) => rt.finishTasks(actor, taskIds, opts),
			formatCapacityLine: (owner) => rt.formatCapacityLine(owner),
			blockedFromEditing: () => rt.blockedFromEditing(),
			pendingApproval: () => rt.pendingApproval(),
			cancelTasks: (targets) => rt.cancelTasks(targets),
			quiesceTasks: (taskIds) => rt.tasks.quiesceTasks(taskIds),
			notifyStoppedTasks: (items) => rt.tasks.notifyStoppedTasks(items),
			recoverQuiesced: (taskIds, generations) => rt.tasks.recoverQuiesced(taskIds, generations),
			dropTaskTracking: (taskId) => {
				rt.pending.delete(taskId);
				return rt.concurrentTasks.delete(taskId);
			},
			completeConcurrentTask: (taskId) => {
				if (!rt.concurrentTasks.delete(taskId)) return false;
				rt.pending.delete(taskId);
				return true;
			},
			rebindPendingAssigner: (taskId, next) => {
				const pending = rt.pending.get(taskId);
				if (!pending) return;
				pending.assigner = next.assigner;
				pending.sender = next.sender;
				pending.assignerDepartment = next.assignerDepartment;
				pending.assignerGeneration = next.assignerGeneration;
			},
			reloadAssignedTasks: (force) => rt.tasks.reloadAssignedTasks(force),
			mutateAssignedTasks: (mutate, opts) => rt.tasks.mutateAssignedTasks(mutate, opts),
			assignedTasksOf: (name) => rt.assignedTasksOf(name),
			releaseWorktree: (member, options) => rt.releaseWorktree(member, options),
			bindMemberWorktree: (member, record) => rt.bindMemberWorktree(member, record),
			ensureHomeWorktree: (member) => rt.ensureHomeWorktree(member),
			homeWorktreeOf: (member) => rt.worktrees.homeWorktreeOf(member, rt.team),
			reconcileHomeBinding: (member) => rt.reconcileHomeBinding(member),
			requiresDepartmentIsolation: (target, assigner) => rt.worktrees.requiresDepartmentIsolation(target, rt.team, assigner),
			releaseWorktreeHolders: (taskId) => rt.releaseWorktreeHolders(taskId),
			settleWorktree: (taskId, action, options) => rt.settleWorktree(taskId, action, options),
			worktreeList: () => rt.worktreeList(),
			worktreeOf: (taskId) => rt.worktreeOf(taskId),
			withReusedWorktree: <T>(taskId: string, expected: WorktreeRecord, run: () => T & NotPromise<T>) => rt.withReusedWorktree<T>(taskId, expected, run),
			departmentWorktreeOf: (department) => rt.departmentWorktreeOf(department),
			ensureDepartmentWorktree: (department, options) => rt.ensureDepartmentWorktree(department, options),
			ensureWorkflowWorktree: (wfId, options) => rt.ensureWorkflowWorktree(wfId, options),
			bindSharedWorktree: (worktreeId, target, record) => rt.bindSharedWorktree(worktreeId, target, record),
			mergeWorktree: (taskId, options) => rt.mergeWorktree(taskId, options),
			syncWorktree: (taskId, options) => rt.syncWorktree(taskId, options),
			commitWorktree: (taskId, message, options) => rt.commitWorktree(taskId, message, options),
			readDepartmentBoard: (department) => rt.readDepartmentBoard(department),
			writeDepartmentBoard: (department, content) => rt.writeDepartmentBoard(department, content),
			readWorkflowBoard: (wfId, actor) => rt.readWorkflowBoard(wfId, actor),
			mutateWorkflowBoard: (wfId, mutation, actor) => rt.mutateWorkflowBoard(wfId, mutation, actor),
			inspectWorktree: (taskId, options) => rt.inspectWorktree(taskId, options),
			previewWorktreeIntegration: (ids, options) => rt.previewWorktreeIntegration(ids, options),
			createIntegrationSnapshot: (ids, options) => rt.createIntegrationSnapshot(ids, options),
			listDepartmentDeliveryReports: (options) => rt.listDepartmentDeliveryReports(options),
			prewarmDepartmentDeliveryReportsAsync: (options) => rt.prewarmDepartmentDeliveryReportsAsync(options),
			prewarmDepartmentWorktreesAsync: (ids, options) => rt.prewarmDepartmentWorktreesAsync(ids, options),
			linearMergeDepartmentWorktree: (taskId, options) => rt.linearMergeDepartmentWorktree(taskId, options),
			mergeDepartmentSnapshot: (snapshotId, options) => rt.mergeDepartmentSnapshot(snapshotId, options),
			discardWorktree: (taskId, options) => rt.discardWorktree(taskId, options),
			pruneWorktrees: (options) => rt.pruneWorktrees(options),
			resolveWorktreeDepartment: (record) => rt.resolveWorktreeDepartment(record),
			isolationVerdict: (target, forceIsolate) => rt.isolationVerdict(target, forceIsolate),
			isolateFor: (taskId, target, verdict, existing, assigner) => rt.isolateFor(taskId, target, verdict, existing, assigner),
			deliverBossDirect: (text, urgent, meta) => {
				incrementOpsCounters(rt.paths, { notificationsEmitted: 1 });
				return rt.delivery.deliverBossDirect(text, urgent, meta);
			},
			takeReplayedBoss: () => rt.takeReplayedBoss(),
			restoreReplayedBoss: (items) => rt.restoreReplayedBoss(items),
			peekReplayedBoss: () => rt.peekReplayedBoss(),
			pruneReplayedBoss: (transform) => rt.pruneReplayedBoss(transform),
			acknowledgePersistedBossBuffer: (items) => rt.acknowledgePersistedBossBuffer(items),
			evictStaleNotificationsForTask: (taskId) => rt.delivery.evictStaleNotificationsForTask(taskId),
			announceToBoss: (text, urgent, opts) => rt.announceToBoss(text, urgent, opts),
			/** Deliver a released barrier aggregate and settle the markers of the receipts it carried (only once it really left or landed durably). */
			deliverBarrierRelease: (entry, taskId) => rt.delivery.deliverBarrierRelease(entry, taskId),
			deliverReceipt: (route, text, meta) => rt.deliverReceipt(route, text, meta),
			deliverMemberDirect: (route, text, meta) => rt.delivery.deliverMemberDirect(route, text, meta),
			deliverSuperiorFollowUp: (owner, item) => rt.delivery.deliverSuperiorFollowUp(owner, item),
			flushFollowUps: (owner) => rt.flushFollowUps(owner),
			flushSteers: (owner) => rt.flushSteers(owner),
			handoverWaitBarrier: (owner, dept, options) => {
				rt.waitInspector.clearIdleStallWake(owner);
				rt.delivery.handoverWaitBarrier(owner, dept, options);
			},
			deliverHandover: (dept) => rt.roster.deliverHandover(dept),
			queueHandover: (dept, item, options) => rt.roster.queueHandover(dept, item, options),
			handoverTaskIds: () => rt.roster.handoverTaskIds(),
			/** Orderly-stop handover writes settle the versioned receipt markers once the book really holds the item. */
			settleReceiptMarkers: (items) => rt.delivery.settleReceiptsRouted(items),
			noteAwaitingReply: (from, target) => rt.noteAwaitingReply(from, target),
			markTalkDeliveryInFlight: (target, active) => rt.markTalkDeliveryInFlight(target, active),
			markWorkflowEffectInFlight: (wfId, owner, active) => rt.markWorkflowEffectInFlight(wfId, owner, active),
			checkWaitStalls: (justWoken) => rt.checkWaitStalls(justWoken),
			replyToManager: (actor, text) => rt.delivery.replyToManager(actor, text),
			formatReadyQueue: (owner) => rt.delivery.formatReadyQueue(owner),
			formatDecisionsQueue: (owner) => rt.delivery.formatDecisionsQueue(owner),
			hasRunningBgTasks: (owner) => rt.bgTasks.hasRunning(owner),
			runningBgTaskIdsOf: (owner) => rt.bgTasks.runningIdsOf(owner),
			runningBgTasksOf: (owner) => rt.bgTasks.runningSummariesOf(owner),
			recentBgTasksOf: (owner, maxCompleted) => rt.bgTasks.recentViewsOf(owner, maxCompleted),
			get acknowledgedBgTasks() {
				return rt.acknowledgedBgTasks;
			},
			noteAcknowledgedBgTask: (id) => rt.noteAcknowledgedBgTask(id),
			cancelBgTasksOf: (owner, reason) => rt.bgTasks.cancelOwner(owner, reason),
			runBgTask: (owner, params, actorGeneration) => rt.runBgTask(owner, params, actorGeneration),
			releaseTemporaryAfterTask: (target, options) => rt.roster.releaseTemporaryAfterTask(target, options),
			clearAutoReleasePending: (target) => rt.roster.clearAutoReleasePending(target),
			sweepDeferredTemporaryReleases: (options) => rt.roster.sweepDeferredTemporaryReleases(options),
			handlePoolAction: (actor, params, opts) => rt.handlePoolAction(actor, params, opts),
			drainPoolQueue: (poolName) => rt.drainPoolQueue(poolName),
			onPoolTaskSettled: (poolName) => rt.onPoolTaskSettled(poolName),
			createWf: (actor, params, options) => rt.createWf(actor, params, options),
			updateWf: (actor, params, options) => rt.updateWf(actor, params, options),
			finishWf: (actor, params, options) => rt.finishWf(actor, params, options),
			getWfText: (actor, params) => rt.getWfText(actor, params),
			onWorkflowTaskDelivered: (input) => rt.onWorkflowTaskDelivered(input),
			onWorkflowTaskFailed: (input) => rt.onWorkflowTaskFailed(input),
			onWorkflowTaskSettled: (taskId, outcome) => rt.onWorkflowTaskSettled(taskId, outcome),
			hasActiveWorkflowForOwner: (owner, workflowId) => rt.hasActiveWorkflowForOwner(owner, workflowId),
			activeWorkflowIdsForOwner: (owner) => rt.activeWorkflowIdsForOwner(owner),
			reconcileDependentTasks: (triggerTaskId) => rt.tasks.reconcileDependentTasks(triggerTaskId),
			providerRetryDelaysMs: () => rt.providerRetryDelaysMs(),
			triggerProviderFaultPause: (actor, taskId, fault, retries) =>
				rt.triggerProviderFaultPause(actor, taskId, fault, retries),
		};
	}

	/** Prevents overlapping member provider-fault auto-pause triggers during concurrent 402/429 storms. */
	private providerFaultPauseInFlight = false;
	private providerFaultPausePromise?: Promise<void>;

	/** Await any in-flight automatic pause triggered by exhausted member provider retries (useful in tests and shutdown). */
	async whenProviderFaultPauseSettled(): Promise<void> {
		if (this.providerFaultPausePromise) await this.providerFaultPausePromise;
	}

	private providerRetryDelaysMs(): readonly number[] {
		return this.options.providerRetryDelaysMs ?? DEFAULT_PROVIDER_RETRY_DELAYS_MS;
	}

	private triggerProviderFaultPause(actor: string, taskId: string, fault: BossFault, retries: number): boolean {
		if (this.closing || this.stopped) return false;
		if (this.pause.isPaused || this.providerFaultPauseInFlight) return true;
		this.providerFaultPauseInFlight = true;
		const codename = this.codenameOf(actor);
		const reason = formatMemberFaultPauseReason(codename, fault, retries);
		const pauseTask = this.pauseWork(reason, { pauseBoss: true, bossFault: fault })
			.then((result) => {
				if (result.ok) {
					this.options.onProviderFaultPause?.({ actor, codename, taskId, fault, retries, result });
				}
			})
			.catch((error) => {
				this.options.onWarning?.(`Auto-pause after provider fault failed: ${(error as Error).message}`);
			})
			.finally(() => {
				this.providerFaultPauseInFlight = false;
				if (this.providerFaultPausePromise === pauseTask) {
					this.providerFaultPausePromise = undefined;
				}
			});
		this.providerFaultPausePromise = pauseTask;
		return true;
	}

	/** /** Write tasks that have already started. Queued write tasks are looked up from pending. */
	get writers(): Map<string, string> {
		return this.worktrees.writers;
	}

	/** Keep a rack-pushed member event callback from escaping into the host's IPC/stream listener; failures are logged and warned instead. */
	private guardMemberEventHandler(
		source: string,
		handler: (member: string, event: RackEvent) => void,
	): (member: string, event: RackEvent) => void {
		return (member, event) => {
			try {
				handler(member, event);
			} catch (error) {
				this.reportMemberCallbackFailure(source, member, error);
			}
		};
	}

	/** Attach the member-callback error boundary to a fire-and-forget promise spawned inside an event handler. */
	private trackMemberCallbackPromise(source: string, member: string, promise: Promise<unknown>): void {
		void promise.catch((error: unknown) => this.reportMemberCallbackFailure(source, member, error));
	}

	private reportMemberCallbackFailure(source: string, member: string, error: unknown): void {
		const rawMessage = error instanceof Error ? error.message || error.name : String(error);
		const message = redactCommandSecrets(rawMessage);
		appendCrashLog({
			source,
			cwd: this.cwd,
			members: [member],
			summary: `${source} callback failed for ${member}: ${message}`,
			error,
		});
		try {
			this.options.onWarning?.(`${source} callback failed for ${member}: ${message}`);
		} catch {
			// A throwing warning sink must not turn a contained callback failure back into a host crash.
		}
	}

	start(): void {
		this.started = true;
		this.tracker.hydrate();
		this.tracker.start();
		// Drop handover inboxes of dissolved departments (and heal any crash window where the roster was persisted
		// before inbox cleanup ran).
		this.roster.cleanupOrphanedHandovers();
		for (const member of Object.values(this.team.members)) {
			this.wire(member);
			this.refreshMemberPlanStatus(member.name);
		}
		// // After a restart a binding kept only in memory is lost: incumbent managers of an existing department main branch become resident again automatically (unstarted sessions only register the directory, effective at startup).
		for (const member of Object.values(this.team.members)) {
			if (member.role !== "manager") continue;
			// Fire-and-forget must not hide a failed residency: a timed-out cwd switch leaves a ghost hold on the department worktree, so report it and let the
			// next `worktree({ action: "init" })` / settle re-release it instead of leaving the failure to a silent catch.
			void this.ensureHomeWorktree(member.name)
				.then((result) => {
					if (result.warning) {
						this.options.onWarning?.(`${member.name} could not become resident in the department worktree at startup: ${result.warning}`);
					}
				})
				.catch((error: Error) => {
					this.options.onWarning?.(`${member.name}: restoring the department worktree residency failed: ${error.message}`);
				});
		}
		// A runtime that stays silent (no boss/manager-bound message at all) still has to wake at the next tail-alert crossing,
		// and active ordinary employees need their single-task long-run system reminder armed.
		this.delivery.armAllTailAlertWakes();
		this.delivery.rearmAllMemberLongTaskNudges();
		this.tasks.reconcileDependentTasks();
		this.drainPoolQueue();
		if (!this.isPaused) resumeRunningWorkflowGatesForHost(this.host, this.workflowEngineHooks());
		this.pool.onMemberEvent(this.guardMemberEventHandler("runtime-member-event", (member, event) => {
			if (this.stopped) return;
			const generation = "generation" in event ? event.generation : undefined;
			if (
				event.kind === "report" ||
				event.kind === "deliver" ||
				event.kind === "delegate" ||
				event.kind === "note" ||
				event.kind === "talk" ||
				event.kind === "create_wf" ||
				event.kind === "update_wf" ||
				event.kind === "finish_wf" ||
				event.kind === "plan" ||
				event.kind === "board" ||
				event.kind === "worktree" ||
				event.kind === "dept" ||
				event.kind === "pool" ||
				event.kind === "wait_timeout" ||
				event.kind === "wait_barrier"
			) {
				const sender = this.reload().members[member];
				if (!sender || (generation !== undefined && generation !== (sender.generation ?? 1))) return;
				const actor: MemberIdentity = { name: sender.name, generation: sender.generation ?? 1 };
				if (event.kind === "report") {
					this.delivery.deliverReport(sender, event);
				} else if (event.kind === "deliver") {
					this.delivery.deliverDeliverable(sender, event);
				} else if (event.kind === "talk") {
					this.trackMemberCallbackPromise("runtime-member-event", member, this.delivery.handleMemberTalk(actor, event));
				} else if (event.kind === "create_wf") {
					this.trackMemberCallbackPromise(
						"runtime-member-event",
						member,
						this.createWf(actor.name, event, { actorGeneration: actor.generation }).then((res) =>
							this.delivery.replyToManager(actor, res.message),
						),
					);
				} else if (event.kind === "update_wf") {
					this.trackMemberCallbackPromise(
						"runtime-member-event",
						member,
						this.updateWf(actor.name, event, { actorGeneration: actor.generation }).then((res) =>
							this.delivery.replyToManager(actor, res.message),
						),
					);
				} else if (event.kind === "finish_wf") {
					this.trackMemberCallbackPromise(
						"runtime-member-event",
						member,
						this.finishWf(actor.name, event, { actorGeneration: actor.generation }).then((res) =>
							this.delivery.replyToManager(actor, res.message),
						),
					);
				} else if (event.kind === "plan") {
					this.delivery.handleMemberPlan(actor, event);
				} else if (event.kind === "board") {
					this.trackMemberCallbackPromise("runtime-member-event", member, this.delivery.handleMemberBoard(actor, event));
				} else if (event.kind === "worktree") {
					this.trackMemberCallbackPromise("runtime-member-event", member, this.delivery.handleMemberWorktree(actor, event));
				} else if (event.kind === "dept") {
					this.trackMemberCallbackPromise("runtime-member-event", member, this.delivery.handleMemberDept(actor, event));
				} else if (event.kind === "pool") {
					this.trackMemberCallbackPromise(
						"runtime-member-event",
						member,
						this.handlePoolAction(actor.name, event, { actorGeneration: actor.generation }).then((res) =>
							this.delivery.replyToManager(actor, res.message),
						),
					);
				} else if (event.kind === "wait_barrier") {
					const armed = this.armWaitBarrier(sender.name, {
						tasks: event.tasks,
						bgTasks: event.bgTasks,
						events: event.events,
						mode: event.mode,
					});
					const idleTimeoutMs = resolveWaitIdleTimeoutMs({
						events: event.events,
						...(event.idleTimeoutMs !== undefined ? { idleTimeoutMs: event.idleTimeoutMs } : {}),
					});
					// A bg-only wait watches commands, not member activity; the stall poller must never scan unrelated member tasks for it.
					const bgOnlyWait = Boolean(event.bgTasks?.length && !event.tasks?.length);
					if (armed.skipped) {
						this.waitInspector.clearIdleStallWake(sender.name);
					} else if (idleTimeoutMs !== undefined && !bgOnlyWait) {
						this.waitInspector.armIdleStallWake(sender.name, {
							idleTimeoutMs,
							...(event.tasks?.length ? { tasks: event.tasks } : {}),
							generation: sender.generation ?? 1,
						});
					} else {
						this.waitInspector.clearIdleStallWake(sender.name);
					}
					if (armed.skipped && waitSkippedNotice(sender.role)) {
						this.trackMemberCallbackPromise(
							"runtime-member-event",
							member,
							this.delivery.replyToManager(actor, "The tasks you were waiting for have all ended or none are in flight; check the receipt and keep going."),
						);
					} else if (sender.role === "manager") {
						// A waiting manager counts as working for its superior's low-concurrency check and may itself receive tail alerts.
						this.delivery.armAllTailAlertWakes();
					}
				} else if (event.kind === "wait_timeout") {
					this.waitInspector.clearIdleStallWake(sender.name);
					const released = this.releaseWaitBarrier(sender.name, "timeout", true);
					// A parked copy is already owned by the caller's own sink and will flush; a fallback wake on top of it double-wakes the reader.
					if (!released.delivered && !released.parked) {
						const wake = this.waitInspector.formatWaitTimeoutWake(sender.name, released.remaining);
						this.emitViz({
							kind: "message",
							from: "system",
							to: sender.name,
							toLabel: sender.codename,
							messageKind: "system",
							summary: wake.summary,
						});
						this.trackMemberCallbackPromise("runtime-member-event", member, this.delivery.replyToManager(actor, wake.text));
					}
				} else if (event.kind === "delegate") {
					this.trackMemberCallbackPromise("runtime-member-event", member, this.handleDelegate(actor, event));
				} else {
					const out = this.executeMemberNote(actor, event);
					this.trackMemberCallbackPromise("runtime-member-event", member, this.delivery.replyToManager(actor, out.text));
				}
				return;
			}
			const active = this.team.members[member];
			if (!active || (generation !== undefined && generation !== (active.generation ?? 1))) return;
			if (event.kind === "agent_start") {
				this.waitInspector.clearAwaitingReply(member);
				this.waitInspector.clearWakingWaiter(member);
				this.waitInspector.clearIdleStallWake(member);
				if (active.role === "manager") {
					this.delivery.cancelTailAlertWake(member);
				} else if (active.role !== "boss") {
					this.delivery.armMemberLongTaskNudge(member);
				}
			}
			if (event.kind === "request_start") {
				this.waitInspector.clearWakingWaiter(member);
				this.waitInspector.clearIdleStallWake(member);
				if (this.waitBarriers.has(member)) {
					this.releaseWaitBarrier(member, "interrupted", true);
				}
				if (active.role === "manager") {
					this.delivery.cancelTailAlertWake(member);
				}
			}
			if (event.kind === "log" && event.level === "warning" && typeof event.text === "string") {
				this.emitViz({
					kind: "message",
					from: "system",
					to: member,
					toLabel: active.codename,
					messageKind: "system",
					summary: event.text,
				});
				this.options.onWarning?.(event.text);
				return;
			}
			if (event.kind === "model_info") {
				this.tracker.setActualModel(member, {
					...(event.model ? { model: event.model } : {}),
					...(event.thinkingLevel ? { thinkingLevel: event.thinkingLevel } : {}),
					...(event.fallback ? { fallback: true } : {}),
				});
				return;
			}
			if (event.kind === "verification_observed") {
				this.trackMemberCallbackPromise(
					"runtime-verification-observed",
					member,
					observeMemberVerificationAsyncForHost(this.host, member, active, event),
				);
				return;
			}
			if (event.kind === "turn_trace") {
				this.usage.recordTurnTrace(member, active, event.trace);
				return;
			}
			if (event.kind === "usage") {
				try {
					this.usage.absorbUsage(member, event, generation);
					this.tracker.observe(member, event);
				} catch (error) {
					appendCrashLog({
						source: "runtime-usage",
						cwd: this.cwd,
						members: [member],
						summary: `usage persist failed (${member}): ${(error as Error)?.message ?? String(error)}`,
						error,
					});
					if (process.env.PI_ORDON_DEBUG) console.error(`[ordon] usage dropped (${member}):`, (error as Error)?.message);
				}
				return;
			}
			if (
				event.kind === "text_delta" ||
				event.kind === "stream_heartbeat" ||
				event.kind === "tool_start" ||
				event.kind === "tool_end"
			) {
				this.emitViz({ kind: "member_activity", name: member });
			}
			this.tracker.observe(member, event);
			if (
				event.kind === "agent_start" ||
				event.kind === "settled" ||
				event.kind === "waiting" ||
				event.kind === "agent_end"
			) {
				this.syncRackStreamMode();
			}
			if (event.kind === "settled" && typeof event.id !== "string") {
				this.usage.flushUnboundTalkMetric(member, active);
				this.waitInspector.clearAwaitingReply(member);
				this.waitInspector.clearWakingWaiter(member);
				this.waitInspector.clearIdleStallWake(member);
				if (active.role === "manager") {
					this.delivery.armAllTailAlertWakes();
				}
			} else if (event.kind === "waiting") {
				this.waitInspector.clearWakingWaiter(member);
				if (active.role === "manager") {
					this.delivery.armAllTailAlertWakes();
				} else if (active.role !== "boss") {
					this.delivery.cancelMemberLongTaskNudge(member);
				}
			}
			let flushedOnEvent = false;
			if (
				!this.paused &&
				((event.kind === "settled" && typeof event.id !== "string") || event.kind === "waiting") &&
				this.followUpBatcher.has(member)
			) {
				flushedOnEvent = this.flushFollowUps(member);
			}
			if (
				!flushedOnEvent &&
				(event.kind === "waiting" || (event.kind === "settled" && typeof event.id !== "string"))
			) {
				this.checkWaitStalls();
			}
			// A non-task turn (talk reply, interactive message) can be the turn that leaves a pool member idle after a
			// task-settlement drain was skipped while it was busy. When follow-ups were flushed, the new turn will emit
			// its own settled event, so avoid racing that insert with a pool dispatch.
			if (event.kind === "settled" && typeof event.id !== "string" && !flushedOnEvent) {
				const poolName = this.reload().members[member]?.pool;
				if (poolName) this.drainPoolQueue(poolName);
			}
		}));
		this.pool.onRackCrash((members) => this.handleRackCrash(members));
		this.pool.onMemberRecovered((member) => {
			try {
				this.tracker.markAlive(member);
				const department = this.reload().members[member]?.department;
				if (department) {
					this.trackMemberCallbackPromise("runtime-member-recovered", member, this.roster.deliverHandover(department));
				}
				if (!this.paused && this.followUpBatcher.has(member)) {
					this.flushFollowUps(member);
				}
				this.options.onChange?.();
			} catch (error) {
				this.reportMemberCallbackFailure("runtime-member-recovered", member, error);
			}
		});
		this.roster.replayHandovers();
		// Member messages parked by an orderly stop (their handover write failed) are routed once through the normal path before any marker recovery.
		this.delivery.recoverDeferredFollowUps();
		// A crash can leave the "receipt not routed" marker set with nothing durable holding the notice (boss queue and batchers are in-memory): recover it
		// once per pending task, routed through the normal path so the real sink settles the marker by task+version.
		this.delivery.recoverPendingReceipts();
		this.emitInterruptedBgTaskNotices();
		this.scheduleTempCleanup();
		// A restart may find durable temporary-release holds whose bg_task/worktree blocker is already gone; retry once after wiring is complete.
		void this.retryDeferredTemporaryReleases();
	}

	private emitInterruptedBgTaskNotices(): void {
		const grouped = this.bgTasks.peekInterruptedByOwner();
		if (grouped.size === 0) return;
		const team = this.reload();
		const acked: Array<{ id: string; logFile: string }> = [];
		const formatNotice = (tasks: readonly { id: string; label?: string; command: string; logFile: string }[], note?: string): string => {
			const noun = tasks.length === 1 ? "1 background task was" : `${tasks.length} background tasks were`;
			return [
				"[INTERRUPTED]",
				`${noun} cancelled during runtime restart.${note ? ` ${note}` : ""}`,
				...tasks.map((t) => {
					const title = t.label ?? clipText(t.command, 48, "…");
					const relLog = relative(this.paths.projectRoot, t.logFile) || t.logFile;
					const logNote = existsSync(t.logFile) ? `log available (${relLog})` : "no log";
					return `${t.id} · ${title} · ${logNote}`;
				}),
			].join("\n");
		};
		const pushAck = (tasks: readonly { id: string; logFile: string }[]): void => {
			for (const t of tasks) acked.push({ id: t.id, logFile: t.logFile });
		};

		for (const [owner, ownerTasks] of grouped) {
			if (ownerTasks.length === 0) continue;
			if (owner === "boss") {
				if (this.announceToBoss(formatNotice(ownerTasks), false, { deferrable: true, bypassCoalesce: true })) {
					pushAck(ownerTasks);
				}
				continue;
			}
			const member = team.members[owner];
			const directTasks = member
				? ownerTasks.filter((t) => t.ownerGeneration === undefined || (member.generation ?? 1) === t.ownerGeneration)
				: [];
			const reroutedTasks = ownerTasks.filter((t) => !directTasks.includes(t));

			if (directTasks.length > 0 && member) {
				const outcome = this.delivery.deliverReceipt(owner, formatNotice(directTasks), {
					from: "ordon",
					department: member.department,
					generation: member.generation,
					deferrable: true,
				});
				if (outcome === "delivered" || outcome === "handover") {
					pushAck(directTasks);
				}
			}

			if (reroutedTasks.length > 0) {
				const byDept = new Map<string, typeof reroutedTasks>();
				for (const t of reroutedTasks) {
					const dept = (t.ownerDepartment ?? "").trim();
					const list = byDept.get(dept) ?? [];
					list.push(t);
					byDept.set(dept, list);
				}
				for (const [dept, deptTasks] of byDept) {
					const note = dept ? `(original owner: ${owner}, department: ${dept})` : `(original owner: ${owner})`;
					const text = formatNotice(deptTasks, note);
					if (dept) {
						const acting = actingSuperiorOfDepartment(team, dept) ?? activeManagerOfDepartment(team, dept);
						if (acting && acting !== "boss" && team.members[acting]) {
							const outcome = this.delivery.deliverReceipt(acting, text, {
								from: "ordon",
								department: dept,
								deferrable: true,
							});
							if (outcome === "delivered" || outcome === "handover") {
								pushAck(deptTasks);
							}
							continue;
						}
					}
					if (this.announceToBoss(text, false, { deferrable: true, bypassCoalesce: true })) {
						pushAck(deptTasks);
					}
				}
			}
		}

		if (acked.length > 0) {
			this.bgTasks.acknowledgeInterrupted(acked);
		}
	}

	private clearTempCleanupTimers(): void {
		if (this.tmpSweepTimer) clearTimeout(this.tmpSweepTimer);
		if (this.tmpSweepInterval) clearInterval(this.tmpSweepInterval);
		this.tmpSweepTimer = undefined;
		this.tmpSweepInterval = undefined;
	}

	private scheduleTempCleanup(): void {
		this.clearTempCleanupTimers();
		if (process.env.PI_ORDON_DISABLE_TMP_CLEANUP === "1") return;
		const runSweep = (): void => {
			if (this.stopped || this.closing) return;
			try {
				sweepStaleTempDirs({
					maxAgeMs: DEFAULT_STALE_TMP_MS,
					maxDelete: 200,
					maxDurationMs: 100,
					exclude: [this.cwd],
				});
			} catch {
				// // A background sweep never interferes with normal work.
			}
			try {
				let removedIntegrationWorktree = false;
				for (const tmpDir of projectTmpDirs(this.paths.projectRoot)) {
					const swept = sweepProjectTmpDir(tmpDir, { lockRoot: join(this.paths.projectRoot, ORDON_LOCK_DIR) });
					if (swept.removed.some((p) => basename(p).startsWith("ordon-integration-"))) removedIntegrationWorktree = true;
				}
				if (removedIntegrationWorktree) {
					try {
						execFileSync("git", ["worktree", "prune"], {
							cwd: this.cwd,
							timeout: 5_000,
							stdio: ["ignore", "ignore", "ignore"],
						});
					} catch {
						// Non-git workspace or git unavailable.
					}
				}
			} catch {
				// // Failure to sweep the project temp directory does not affect normal work.
			}
			try {
				sweepStaleBossOwnerBuffers(this.paths, { keepSessionId: this.options.sessionId });
			} catch {
				// // Failure to sweep abandoned session buffers does not affect normal work.
			}
		};
		this.tmpSweepTimer = setTimeout(() => {
			this.tmpSweepTimer = undefined;
			runSweep();
		}, 15_000);
		this.tmpSweepTimer.unref?.();
		this.tmpSweepInterval = setInterval(runSweep, DEFAULT_STALE_TMP_MS);
		this.tmpSweepInterval.unref?.();
	}

	private cancelTasks(targets?: ReadonlySet<string>): number {
		return this.tasks.cancelTasks(targets);
	}

	private stopScheduling(persist = true): void {
		// // First line, set before `stopped/closing`: the persistence path bypasses `queueHandover` (which both flags gate),
		// // and `flushActiveDurations()` depends on `persistMemberActiveMs()` (it returns early once `closing=true`);
		// // releasing this instance's non-paused worktreeClaim first also stops the isolated directory from staying locked long after a same-process session switch or shutdown.
		unregisterRuntimeInstance(this.instanceId);
		if (persist) {
			if (!this.pause.isPaused) this.tasks.releaseOwnWorktreeClaims();
			this.roster.preserveFollowUps();
			// Member-side barriers have no replay channel of their own: persist their buffered receipts into the durable handover book before the gate closes,
			// otherwise a stop would drop an acceptance notice whose marker the ledger still keeps. It must run BEFORE the parking below: a failed book write
			// re-enters the item into the batchers, and parking afterwards is the only chance to keep its original text instead of a generic recovery notice.
			this.delivery.preserveWaitBarriers(this.waitInspector.takeReloadPreservedBarrierOwners());
			// Boss undelivered entries have their own durable channel: park them before the batchers are cleared below, so a stop neither loses a receipt
			// nor leaves the ledger marker dangling. Member leftovers that could not reach the handover book are parked in the deferred file and re-routed once
			// at the next startup.
			try {
				this.persistBossBuffer();
			} catch {
				this.delivery.persistLeftoverMemberBuffers();
			}
			// A failed buffer write restores the entries into the replay queue, which the quit branch drops: park identical copies for the next startup.
			const leftoverBoss = this.bossBuffer.peekReplayedBoss();
			if (leftoverBoss.length > 0) this.delivery.persistBossCopies(leftoverBoss);
			this.delivery.persistLeftoverMemberBuffers();
			this.tasks.flushPendingBossMetrics();
			this.usage.flushPendingMemberUsage();
			this.usage.flushAllUnboundTalkMetrics();
			this.tracker.flushActiveDurations();
		}
		this.started = false;
		this.stopped = true;
		this.closing = true;
		this.pause.resetOnStop();
		this.approvalDialog?.abort();
		this.waitBarriers.clear();
		this.waitInspector.clear();
		this.delivery.cancelIdleCoalesce();
		this.delivery.cancelTailAlertWake();
		this.delivery.cancelMemberLongTaskNudge();
		this.delivery.resetFooterDelta();
		this.wfChangesTracker.reset();
		this.completedBgReceiptIds.clear();
		this.acknowledgedBgTasks.clear();
		this.followUpBatcher.clear();
		this.steerBatcher.clear();
		// // The replay queue is **not** cleared: the regular queue has `preserveFollowUps()` to move entries into the handover ledger, this one has no equivalent,
		// // so `session_shutdown`'s `takeBossBuffer()` must take it away before the reset (reload branch).
		// // The quit branch still drops it for now; that is left to a later scope.
		this.cancelTasks();
		this.acceptanceRunner.cancelAll();
		this.bgTasks.cancelAll("runtime stopped", { persist });
		this.releaseMemberBashLeases();
		this.recentBashLeases.length = 0;
		this.watchedStreamMembers = [];
		this.adaptiveStreamMode = "all";
		this.gateQueue.clear();
		this.clearTempCleanupTimers();
		this.tracker.stop();
	}

	private releaseCheckoutLocks(): void {
		this.worktrees.releaseAllLocks();
	}

	stop(options?: { persist?: boolean }): void {
		this.stopScheduling(options?.persist !== false);
		this.pool.shutdown();
		this.releaseCheckoutLocks();
		this.releaseTaskSession?.();
		this.releaseTaskSession = undefined;
		clearDepartmentInspectShortMemos();
		void disposeIdleDeptInspectWorker();
	}

	/** /** Close the gate, cancel tasks and wait until every rack process has really exited (used by `/ordon clear`, report M2). */
	async stopAndWait(options?: { persist?: boolean }): Promise<void> {
		this.stopScheduling(options?.persist !== false);
		try {
			await this.pool.shutdownAndWait();
		} finally {
			this.releaseCheckoutLocks();
			this.releaseTaskSession?.();
			this.releaseTaskSession = undefined;
			clearDepartmentInspectShortMemos();
			await disposeIdleDeptInspectWorker();
		}
	}

	get isClosing(): boolean {
		return this.closing;
	}

	get isPaused(): boolean {
		return this.pause.isPaused;
	}

	get pauseReason(): string | undefined {
		return this.pause.pauseReason;
	}

	get isBossPaused(): boolean {
		return this.pause.isBossPaused;
	}

	get currentBossFault(): BossFault | undefined {
		return this.pause.currentBossFault;
	}

	get bossState(): string {
		return this.bossLiveState;
	}

	/** Record or replace the current foreground boss abnormal interruption for UI display. */
	setBossFault(fault: BossFault | undefined): void {
		this.pause.setBossFault(fault);
	}

	/** Clear the foreground boss interruption notice (e.g. when a new boss turn starts or resume finishes). */
	clearBossFault(): void {
		this.pause.clearBossFault();
	}

	/** Whether any member work, retry queue, foreign foreground task, or background command is currently active and needs pausing. */
	hasActiveWorkToPause(): boolean {
		return this.pause.hasActiveWorkToPause();
	}

	/** Pause every working member (and optionally boss) while keeping tasks, ledger and worktree state; idle members stay idle. */
	async pauseWork(reason?: string, options?: PauseWorkOptions): Promise<PauseResult> {
		this.usage.flushPendingMemberUsage();
		const res = await this.pause.pauseWork(reason, options);
		if (this.pause.isPaused) {
			this.releaseMemberBashLeases();
			this.syncRackStreamMode();
			this.delivery.cancelTailAlertWake();
			this.delivery.cancelMemberLongTaskNudge();
			this.delivery.cancelIdleCoalesce();
		}
		return res;
	}

	/** Resume paused work: only wake the members that were working before the pause (clear their old status block and inject the latest `[ORDON ACTIVE]` block); idle members stay idle. */
	async resumeWork(): Promise<ResumeResult> {
		const res = await this.pause.resumeWork();
		if (!this.pause.isPaused && this.started && !this.stopped && !this.closing) {
			this.delivery.armAllTailAlertWakes();
			this.delivery.rearmAllMemberLongTaskNudges();
		}
		return res;
	}

	/** /** Wait for the current in-flight tasks to wrap up, used by the runtime probes and tests. */
	async settlePending(timeoutMs = 30_000): Promise<{ settled: number; abandoned: string[] }> {
		const total = this.pending.size;
		if (this.draining.size > 0) {
			let timeout: ReturnType<typeof setTimeout> | undefined;
			const timer = new Promise<void>((resolve) => {
				timeout = setTimeout(resolve, timeoutMs);
				timeout.unref?.();
			});
			try {
				await Promise.race([Promise.allSettled([...this.draining]), timer]);
			} finally {
				clearTimeout(timeout);
			}
		}
		return { settled: total - this.pending.size, abandoned: [...this.pending.keys()] };
	}

	/** /** Update the foreground boss's current model and thinking level: members without their own model config pick it up smoothly on the next dispatch or re-pull. */
	setDefaultModel(next: { model?: string; thinkingLevel?: ThinkingLevel } | undefined): void {
		if (this.defaultModel?.model === next?.model && this.defaultModel?.thinkingLevel === next?.thinkingLevel) return;
		this.defaultModel = next;
		for (const member of Object.values(this.team.members)) {
			if (member.role === "boss") continue;
			if (!member.model) {
				this.wire(member);
				if ((this.tracker.get(member.name)?.state ?? "idle") === "idle") {
					this.tracker.clearActualModel(member.name);
				}
			}
		}
	}

	/**
	 *  * Write config and hot-apply in place:
	 *  * - atomically update `config.json` at the given level (project / global / named team);
	 *  * - re-merge the three-level inheritance and refresh `this.config` in place (keeping `StatusTracker` and every sub-controller on the same reference);
	 *  * - hot-sync `rackSize` / `codemode` / `readonlySandbox` / `memberCompaction` into `RackPool` and every running rack,
	 *  *   and mark the affected on-duty members for a smooth rebind (never interrupt a running turn; the new config takes effect on the next dispatch or reconnect);
	 *  * - if `roleModels` / `roleThinking` changed, re-run `wire()` over everyone to refresh the model/thinking binding.
	 */
	updateConfig(
		patch: ConfigPatch,
		options?: { scope?: ConfigScope; globalConfigPath?: string },
	): {
		config: OrdonConfig;
		path: string;
		scope: ConfigScope;
		dirtyMembers: number;
		codemodeChanged: boolean;
	} {
		const scope: ConfigScope = options?.scope ?? (this.paths.teamName !== DEFAULT_TEAM ? "team" : "project");
		const targetPath = resolveConfigScopePath(this.paths, scope, options?.globalConfigPath);
		const prevCodemode = this.config.codemode;
		const prevSandbox = this.config.readonlySandbox;
		const prevLowConcurrencyAlertMs = this.config.lowConcurrencyAlertMs;
		const prevMemberLongTaskAlertMs = this.config.memberLongTaskAlertMs;
		const prevCompactionKey = JSON.stringify(this.config.memberCompaction);
		const prevMemberExtensionsKey = JSON.stringify(this.config.memberExtensions ?? []);
		const prevRoleModelsKey = JSON.stringify(this.config.roleModels ?? {});
		const prevRoleThinkingKey = JSON.stringify(this.config.roleThinking ?? {});
		const prevManagerModelsKey = JSON.stringify(this.config.managerModels ?? {});
		const prevManagerThinkingKey = JSON.stringify(this.config.managerThinking ?? {});
		const prevRoleSkillsKey = JSON.stringify(this.config.roleSkills ?? {});
		const prevManagerSkillsKey = JSON.stringify(this.config.managerSkills ?? {});

		patchConfigFile(targetPath, patch, { clearWithNull: scope !== "global" });
		const loaded = loadConfigForHost(this.paths, options?.globalConfigPath);
		const next = loaded.config;

		// // Update the config object in place so sub-modules such as StatusTracker that hold the same reference see it immediately.
		Object.assign(this.config, next);
		if (next.roleModels) this.config.roleModels = { ...next.roleModels };
		else delete this.config.roleModels;
		if (next.roleThinking) this.config.roleThinking = { ...next.roleThinking };
		else delete this.config.roleThinking;
		if (next.managerModels) this.config.managerModels = { ...next.managerModels };
		else delete this.config.managerModels;
		if (next.managerThinking) this.config.managerThinking = { ...next.managerThinking };
		else delete this.config.managerThinking;
		if (next.roleSkills) this.config.roleSkills = { ...next.roleSkills };
		else delete this.config.roleSkills;
		if (next.managerSkills) this.config.managerSkills = { ...next.managerSkills };
		else delete this.config.managerSkills;
		if (next.memberExtensions) this.config.memberExtensions = [...next.memberExtensions];
		else delete this.config.memberExtensions;
		if (next.view) this.config.view = { ...next.view };
		else delete this.config.view;
		if (next.rack?.env) this.config.rack = { env: { ...next.rack.env } };
		else delete this.config.rack;
		if (next.gateQueue) this.config.gateQueue = { ...next.gateQueue };
		else delete this.config.gateQueue;
		this.gateQueue.updateConfig(this.config.gateQueue);

		this.pool.updateRuntimeSettings?.({
			rackSize: this.config.rackSize,
			codemode: this.config.codemode,
			readonlySandbox: this.config.readonlySandbox,
			memberCompaction: this.config.memberCompaction,
			memberExtensions: this.config.memberExtensions,
			rackEnv: this.config.rack?.env,
		});

		const codemodeChanged = this.config.codemode !== prevCodemode;
		const rackSessionChanged =
			codemodeChanged ||
			this.config.readonlySandbox !== prevSandbox ||
			JSON.stringify(this.config.memberCompaction) !== prevCompactionKey ||
			JSON.stringify(this.config.memberExtensions ?? []) !== prevMemberExtensionsKey;
		const modelBindingChanged =
			JSON.stringify(this.config.roleModels ?? {}) !== prevRoleModelsKey ||
			JSON.stringify(this.config.roleThinking ?? {}) !== prevRoleThinkingKey ||
			JSON.stringify(this.config.managerModels ?? {}) !== prevManagerModelsKey ||
			JSON.stringify(this.config.managerThinking ?? {}) !== prevManagerThinkingKey;
		const skillsBindingChanged =
			JSON.stringify(this.config.roleSkills ?? {}) !== prevRoleSkillsKey ||
			JSON.stringify(this.config.managerSkills ?? {}) !== prevManagerSkillsKey;
		const roleBindingChanged = modelBindingChanged || skillsBindingChanged;

		let dirtyMembers = 0;
		const members = Object.values(this.team.members);
		if (roleBindingChanged) {
			for (const member of members) {
				this.wire(member);
				if (modelBindingChanged && (this.tracker.get(member.name)?.state ?? "idle") === "idle") {
					this.tracker.clearActualModel(member.name);
				}
			}
		}
		if (rackSessionChanged) {
			for (const member of members) {
				this.pool.markRoleDirty?.(member.name);
				dirtyMembers += 1;
			}
		} else if (roleBindingChanged) {
			dirtyMembers = members.length;
		}
		if (this.started && !this.stopped && !this.closing && !this.isPaused) {
			if (this.config.lowConcurrencyAlertMs !== prevLowConcurrencyAlertMs) {
				this.delivery.armAllTailAlertWakes();
			}
			if (this.config.memberLongTaskAlertMs !== prevMemberLongTaskAlertMs) {
				this.delivery.rearmAllMemberLongTaskNudges();
			}
		}
		this.options.onChange?.();
		return {
			config: this.config,
			path: targetPath,
			scope,
			dirtyMembers,
			codemodeChanged,
		};
	}

	/** /** Bind a member's role, prompt, generation and session file to the pool together. */
	private wire(member: Member): void {
		const resolved = resolveMemberModelConfig(member, this.config, this.defaultModel, this.team);
		const allowedSkills = resolveMemberSkillsConfig(member, this.config, this.team);
		this.pool.bindGeneration(member.name, member.generation ?? 1);
		const dept = departmentOf(member);
		this.pool.bindRole(
			member.name,
			member.role,
			rolePrompt(this.team, member, this.paths, {
				directSpanRemindThreshold: this.config.directSpanRemindThreshold,
			}),
			{
			codename: member.codename,
			up: upOf(this.team, member),
			department: dept,
			parentDepartment: dept ? (parentOf(this.team, dept) ?? "") : "",
			...(resolved.model ? { model: resolved.model } : {}),
			...(resolved.thinkingLevel ? { thinkingLevel: resolved.thinkingLevel } : {}),
			skills: allowedSkills,
		});
		this.pool.bindSession(member.name, member.sessionFile, member.sessionFileUnavailable);
		const ctx = this.memberContextOf(member.name, false);
		if (ctx) void this.pool.setContext(member.name, ctx).catch(() => {});
	}

	/** /** After a role change, rebuild the member session, run cross-role history distillation (keeping full billing), reconcile the department's resident directory and refresh its dynamic status block. */
	private async rebind(name: string, roleDistill?: RoleDistillSpec): Promise<string> {
		const member = this.team.members[name];
		if (!member) return "";
		this.wire(member);
		try {
			const reboundLive = await this.pool.rebindRole(name, roleDistill);
			if (roleDistill && roleDistill.fromRole !== roleDistill.toRole && !reboundLive && member.sessionFile) {
				distillRoleSwitchSessionFile(
					member.sessionFile,
					{
						sourceName: member.name,
						sourceCodename: member.codename,
						sourceRole: roleDistill.fromRole,
						targetName: member.name,
						targetCodename: member.codename,
						targetRole: roleDistill.toRole,
						mode: "role_switch",
					},
					{ inlineTokenLimit: roleDistill.inlineTokenLimit ?? this.config.cloneInlineTokenLimit },
				);
				this.pool.clearPendingRoleDistill?.(name);
			}
			await this.reconcileHomeBinding(name);
			this.broadcastMemberContexts(false);
			return "";
		} catch (error) {
			return ` (${member.codename}'s session is not reconnected yet: ${(error as Error).message}; it will be switched on the next dispatch)`;
		}
	}

	/** Re-read the roster, forwarding load-time anomalies (dropped roster entries, dangling departments, unseated managers) as warnings. */
	private loadRoster(): Team {
		const warnings: string[] = [];
		const team = loadTeam(this.paths, warnings);
		for (const warning of warnings) this.notifyWarning(warning);
		return team;
	}

	/** Notices the user has already been shown; the same roster anomaly is re-detected by every load, yet belongs in the channel once. */
	private readonly warnedOnce = new Set<string>();

	private notifyWarning(message: string): void {
		if (this.warnedOnce.has(message)) return;
		if (this.warnedOnce.size >= 32) this.warnedOnce.delete(this.warnedOnce.values().next().value as string);
		this.warnedOnce.add(message);
		try {
			this.options.onWarning?.(message);
		} catch {
			// A broken warning callback only drops this one notice.
		}
	}

	/**
	 * Answer whether a roster member's session path is usable *now* (the pool asks right before it starts a member marked unavailable).
	 *
	 * Re-reads the roster so a repaired `sessions` link clears the refusal in the running process instead of waiting for a restart; the healed
	 * path is adopted into the live roster so prompts and relaunches use it too. Nothing is written back to disk: the marker is derived data.
	 */
	private revalidateMemberSessionAvailability(name: string): { sessionFile?: string; unavailable?: string } | undefined {
		const fresh = this.loadRoster();
		const freshMember = fresh.members[name];
		if (!freshMember) return undefined;
		const live = this.team.members[name];
		if (live && !freshMember.sessionFileUnavailable) {
			live.sessionFile = freshMember.sessionFile;
			delete live.sessionFileUnavailable;
		}
		return freshMember.sessionFileUnavailable
			? { sessionFile: freshMember.sessionFile || undefined, unavailable: freshMember.sessionFileUnavailable }
			: { sessionFile: freshMember.sessionFile || undefined };
	}

	/**
	 * Keep focus bound to the exact roster identity the user selected: firing, department suspension, temporary auto-release
	 * and a same-name rehire (new generation) all invalidate the old focus instead of silently retargeting another member.
	 */
	private reconcileFocus(): void {
		if (!this.target) {
			this.targetGeneration = undefined;
			return;
		}
		const member = this.team.members[this.target];
		if (!member || (member.generation ?? 1) !== (this.targetGeneration ?? 1)) {
			this.target = undefined;
			this.targetGeneration = undefined;
			// Focus can be invalidated from the `focus` getter during rendering; defer the change notification so the UI
			// refreshes to the boss view without re-entering the render that triggered the reconcile.
			queueMicrotask(() => this.options.onChange?.());
		}
	}

	/** Re-read the roster when its file stat changed, then reconcile the focused member against the latest roster. */
	private syncRosterFromDisk(): void {
		const nextTeamKey = fileStatKey(this.paths.team);
		if (nextTeamKey !== this.teamStatKey) {
			this.team = this.loadRoster();
			if (migrateDirect(this.team)) alignDepartments(this.team);
			// Re-overlay still-unflushed debounced member usage / activeMs so a disk reload never regresses memory watermarks.
			this.usage.reapplyPendingMemberUsageInMemory(this.team);
			this.teamStatKey = nextTeamKey;
		}
		this.reconcileFocus();
	}

	/** /** Re-read the roster and approvals from disk (parse JSON only when the file stat changed). */
	reload(): Team {
		this.syncRosterFromDisk();
		const nextApprovalKey = fileStatKey(this.paths.approval);
		if (nextApprovalKey !== this.approvalStatKey) {
			this.approval = reconcileApproval(this.paths, this.config);
			this.approvalStatKey = nextApprovalKey;
		}
		this.tasks.reloadAssignedTasks();
		this.pause.reloadPauseState();
		return this.team;
	}

	/**
	 *  * Persist the roster.
	 *
 *
	 *  * This is the **generic** persistence point (department changes, hire, recall, overdue archival): the change is already applied on `this.team`,
	 *  * and `saveTeam()` merges it as "disk wins for known identities + the old snapshot fills in new members". `{ requireCurrent: true }`
	 *  * must **not** be passed here: a revision mismatch would only throw "roster was just updated" and silently drop the whole change.
	 *
 *
	 *  * Entries that need "this deletion runs once against the latest roster" (fire / a department's bulk pause) do not come through here; they go through
	 *  * `RosterController.commitRosterChange()`: re-read the latest roster inside the lock and then apply this change, instead of inferring from timestamps.
	 */
	save(): void {
		try {
			this.usage.flushPendingMemberUsage();
			saveTeam(this.paths, this.team);
		} catch (error) {
			throw new Error(`Cannot save the roster: ${(error as Error).message}`);
		}
		this.teamStatKey = fileStatKey(this.paths.team);
		this.reconcileFocus();
	}

	/**
	 *  * The roster was just written elsewhere (`saveTeamNow`): refresh the stat cache so the next `reload()` does not parse it again.
	 *
 *
	 *  * Cache only: the caller is responsible for `Object.assign`ing the latest copy back onto `this.team`, otherwise the cache would align with
	 *  * a version that was never read into memory.
	 */
	markRosterSaved(): void {
		this.teamStatKey = fileStatKey(this.paths.team);
		this.reconcileFocus();
	}

	// // ---- Team headcount, approvals, pause/recall and handover (delegated to RosterController) ----

	createDepartment(
		name: string,
		manager: string,
		options?: { parent?: string; members?: string[]; actor?: string; temporary?: boolean },
	): Promise<{ ok: boolean; message: string; department?: string }> {
		return this.roster.createDepartment(name, manager, options);
	}

	hireWithExistingMoves(
		inputs: HireInput[],
		existingMoves: readonly import("../rack/rack-protocol.js").HireDepartmentExistingMove[],
		applicant?: { name: string; generation: number; department: string },
		options?: { notifyDirectSpan?: boolean; nonBlockingApproval?: boolean },
		poolAttachments?: readonly import("../rack/rack-protocol.js").HirePoolAttachment[],
	): Promise<HireResult> {
		return this.roster.hireWithExistingMoves(inputs, existingMoves, applicant, options, poolAttachments);
	}

	moveMembers(
		department: string,
		members: string[],
		options?: { actor?: string },
	): Promise<{ ok: boolean; message: string; moved?: string[] }> {
		return this.roster.moveMembers(department, members, options);
	}

	appointManager(
		department: string,
		manager: string,
		options?: { actor?: string },
	): Promise<{ ok: boolean; message: string }> {
		return this.roster.appointManager(department, manager, options);
	}

	dissolveEmptyDepartment(
		department: string,
		options?: { actor?: string },
	): Promise<{ ok: boolean; message: string; department?: string }> {
		return this.roster.dissolveEmptyDepartment(department, options);
	}

	transferToDepartment(
		request: import("./roster/transfer.js").DepartmentTransferRequest,
	): Promise<import("./roster/transfer.js").DepartmentTransferResult> {
		return this.roster.transferToDepartment(request);
	}

	handoverBacklog(): Array<{ department: string; count: number; vacated: string[] }> {
		return this.roster.handoverBacklog();
	}

	departmentLines(): Array<{ name: string; parent?: string; depth: number; manager: string; members: string[]; vacancy: boolean; temporary?: boolean }> {
		this.reload();
		return departmentTreeOrder(this.team).map(({ dept, depth }) => ({
			name: dept.name,
			...(dept.parent ? { parent: dept.parent } : {}),
			depth,
			manager: dept.manager ? this.codenameOf(dept.manager) : "",
			members: membersOf(this.team, dept.name).map((m) => `${m.codename}(${m.name})${m.temporary ? " [temp]" : ""}`),
			vacancy: !dept.manager || !this.team.members[dept.manager],
			...(dept.temporary ? { temporary: true } : {}),
		}));
	}

	directMembers(): string[] {
		this.reload();
		return membersOf(this.team, "").map((m) => m.name);
	}

	/** Ungrouped permanent boss-direct members (excludes temporary staff and pooled members from span-of-control reminders). */
	permanentDirectMembers(): string[] {
		this.reload();
		return membersOf(this.team, "").filter((m) => !m.temporary && !m.pool).map((m) => m.name);
	}

	/** Effective permanent direct span breakdown for boss (unpooled direct staff + standing L1 managers + standing direct pools at 80%). */
	permanentDirectSpanSummary(): PermanentDirectSpan {
		this.reload();
		return permanentDirectSpan(this.team, "", directReportsOf(this.team, "boss"));
	}

	/** Effective permanent direct span for boss (unpooled direct staff + standing L1 managers + standing direct pools at 80%). */
	permanentDirectSpanCount(): number {
		return this.permanentDirectSpanSummary().spanCount;
	}

	vacancies(): string[] {
		this.reload();
		return vacancies(this.team);
	}

	members(): string[] {
		return Object.keys(this.team.members);
	}

	busy(): boolean {
		return this.tracker.all().some((status) => status.state === "running" || status.state === "waiting");
	}

	hire(
		inputs: HireInput[],
		applicant?: HireApplicant,
		options?: { notifyDirectSpan?: boolean; nonBlockingApproval?: boolean; suppressDirectSpanCheck?: boolean },
	): Promise<HireResult> {
		return this.roster.hire(inputs, applicant, options);
	}

	reviewHireApproval(requestId?: string): Promise<HireResult | undefined> {
		return this.roster.reviewHireApproval(requestId);
	}

	pendingApproval(): HireRequest | undefined {
		return this.roster.pendingApproval();
	}

	get lastRequest(): HireRequest | undefined {
		return this.approval;
	}

	approveHire(requestId?: string): Promise<HireResult> {
		return this.roster.approveHire(requestId);
	}

	rejectHire(note = "user rejected", requestId?: string): { ok: boolean; message: string } {
		return this.roster.rejectHire(note, requestId);
	}

	async stopWork(target: string): Promise<{ ok: boolean; message: string; messageZh?: string }> {
		const trimmed = target.trim();
		const all = trimmed === "all";
		// Capture pause snapshot + generation before stopping work so wrap-up can distinguish stopped vs already finished.
		const snapshot = this.pause.pausedSnapshotIdentities();
		const result = await this.roster.stopWork(target);
		if (result.ok) {
			this.reload();
			const acted = result.targets;
			const candidates = [...snapshot].reduce((found, [name, generation]) => {
				if (!acted?.some((entry) => entry.name === name && entry.generation === generation)) return found;
				found.set(name, generation);
				return found;
			}, new Map<string, number>());
			const settled = this.pause.settlePausedAfterStop(candidates);
			if (all) {
				const persisted = this.pause.clearSnapshotsForStopAll();
				if (!persisted.ok) {
					return {
						ok: result.ok,
						message: `${result.message} Warning: the pause state could not be updated on disk (${persisted.error}); a new foreground may still try to resume the cancelled work.`,
						...(result.messageZh ? { messageZh: `${result.messageZh} 警告：暂停状态更新磁盘失败（${persisted.error}）；新的前台可能仍会尝试恢复已取消的工作。` } : {}),
					};
				}
			} else {
				this.pause.prunePausedMembers(settled);
			}
		}
		return { ok: result.ok, message: result.message, ...(result.messageZh ? { messageZh: result.messageZh } : {}) };
	}

	compactWork(target: string, instructions?: string): Promise<{ ok: boolean; message: string; messageZh?: string }> {
		return this.roster.compactWork(target, instructions);
	}

	async fire(
		names: string[],
		actor?: string,
		options: { archive?: boolean; note?: string; beforeCommit?: (disk: Team) => void } = {},
	): Promise<{ ok: boolean; message: string }> {
		if (options.archive === true) return this.fireArchived(names, actor, options.note, options.beforeCommit);
		const result = await this.roster.fire(names, actor);
		if (result.ok) this.pause.prunePausedIdentities(result.targets ?? []);
		return result;
	}

	/**
	 * Fire members with temporary-release archive semantics (temporary pool auto-dissolution and `pool dissolve releaseMembers`):
	 * delegates to the shared `fireArchivedMembersForHost` helper in `roster/temporary-release.ts`.
	 */
	private async fireArchived(
		names: string[],
		actor = "boss",
		note?: string,
		beforeCommit?: (disk: Team) => void,
	): Promise<{ ok: boolean; message: string }> {
		const out = await fireArchivedMembersForHost(
			this.host,
			{
				commitRosterChange: (apply, afterSave) => commitRosterChangeForHost(this.host, apply, afterSave),
				collectArchive: (member, reason, firedAt, summary) =>
					collectArchiveForHost(this.host, member, reason, firedAt, summary),
				flushArchives: (files) => flushArchivesForHost(this.host, files),
				stopMemberWork: (targetNames, finish) => stopMemberWorkForHost(this.host, targetNames, finish),
				clearStoppedLedger: (stopped, assigned) => clearStoppedLedgerForHost(this.host, stopped, assigned),
				flushStoppedTaskHistory: (removed, reason) => flushStoppedTaskHistoryForHost(this.host, removed, reason),
			},
			names,
			{
				actor,
				...(note !== undefined ? { note } : {}),
				...(beforeCommit ? { beforeCommit } : {}),
			},
		);
		if (out.ok) this.pause.prunePausedIdentities(out.targets);
		return { ok: out.ok, message: out.message };
	}

	async dissolveDepartment(department: string, note = ""): Promise<{
		ok: boolean;
		message: string;
		messageZh?: string;
		archive?: string;
		targets?: readonly StoppedTargetIdentity[];
	}> {
		const result = await this.roster.dissolveDepartment(department, note);
		if (result.ok) this.pause.prunePausedIdentities(result.targets ?? []);
		return result;
	}

	// // ---- Messaging, wait barriers and receipt routing (delegated to DeliveryController) ----

	canTakeUserInput(): boolean {
		if (this.closing) return false;
		// Re-read the roster *before* taking the state lock: another foreground may have fired the focused member
		// since this session's last reload, and the stale copy would still list it as available.
		try {
			this.reload();
		} catch {
			// A failed re-read must fail closed: guessing availability could steer the user's line to a dead end.
			return false;
		}
		let available = false;
		try {
			withStateLock(
				this.paths,
				() => {
					// Pause-state written by another foreground (including a single member's own pause) is only visible after re-reading the file.
					this.pause.loadPauseState();
					available = this.targetTakesUserInput();
				},
				// Fail closed fast when another process holds the state lock: the user is waiting on this keystroke, not on a retry loop.
				{ timeoutMs: INPUT_LOCK_TIMEOUT_MS },
			);
		} catch {
			return false;
		}
		return available;
	}

	/**
	 *  * Whether the focused member may receive the user's line: a paused team refuses dispatch (see the task dispatcher's paused guard), and a
	 *  * paused member (talk-only / retry / formal paused ticket) refuses it too, so neither may be advertised as available; interactive input then
	 *  * resumes instead of being steered to a dead end. Callers must re-read the roster and pause state first (see `canTakeUserInput`).
	 */
	private targetTakesUserInput(): boolean {
		if (this.paused) return false;
		const target = this.target;
		if (!target || this.stoppingMembers.has(target)) return false;
		if (!this.team.members[target]) return false;
		if (this.pausedTarget(target)) return false;
		const state = this.tracker.get(target)?.state;
		return state !== "dead";
	}

	async forwardToBoss(text: string): Promise<void> {
		return this.bossBuffer.forwardToBoss(text);
	}

	announceToBoss(
		text: string,
		urgent = false,
		opts?: {
			taskId?: string;
			settlesTask?: boolean;
			deferrable?: boolean;
			bypassCoalesce?: boolean;
			receiptVersion?: number;
			guard?: NotificationGuard;
			eventType?: WaitEventType;
		},
	): boolean {
		return this.bossBuffer.announceToBoss(text, urgent, opts);
	}

	flushFollowUps(owner: string): boolean {
		return this.bossBuffer.flushFollowUps(owner);
	}

	flushSteers(owner: string): boolean {
		return this.bossBuffer.flushSteers(owner);
	}

	/** On a non-reload shutdown or team switch: persist Boss's undelivered buffer to its session-owned or team-wide file. */
	persistBossBuffer(): number {
		return this.bossBuffer.persistBossBuffer();
	}

	/** Persistence target for the Boss undelivered buffer. */
	bossBufferStoreFile(): string {
		return this.bossBuffer.bossBufferStoreFile();
	}

	/** After successful delivery to Boss, remove delivered entries by `persistedId` from the shared and session-owned buffer files. */
	acknowledgePersistedBossBuffer(items: readonly QueuedFollowUp[]): void {
		this.bossBuffer.acknowledgePersistedBossBuffer(items);
	}

	/** Take Boss's raw undelivered entries for reload handover or shutdown persistence. The existing replay queue takes priority. */
	takeBossBuffer(options?: { keepBarrier?: boolean }): QueuedFollowUp[] {
		return this.bossBuffer.takeBossBuffer(options);
	}

	/** Put entries brought back by reload handoff or a persisted buffer into the replay queue (deduplicated by `persistedId`, order preserved). */
	restoreBossBuffer(items: readonly QueuedFollowUp[]): void {
		this.bossBuffer.restoreBossBuffer(items);
	}

	/** Take and refill of the replay queue; delivery semantics are handled uniformly in `DeliveryController.flushFollowUps`. */
	takeReplayedBoss(): QueuedFollowUp[] {
		return this.bossBuffer.takeReplayedBoss();
	}

	restoreReplayedBoss(items: readonly QueuedFollowUp[]): void {
		this.bossBuffer.restoreReplayedBoss(items);
	}

	/** Read-only view of the replay queue (replay dedupe must see copies that already sit there). */
	peekReplayedBoss(): readonly QueuedFollowUp[] {
		return this.bossBuffer.peekReplayedBoss();
	}

	/** Transform or evict items from the Boss replay queue and return dropped items. */
	pruneReplayedBoss(transform: (item: QueuedFollowUp) => FollowUpPruneResult): QueuedFollowUp[] {
		return this.bossBuffer.pruneReplayedBoss(transform);
	}

	/** One replay delivery after the session is rebuilt: the same semantics as a regular flush (merge, backfill on failure, clear on success). */
	flushReplayedBoss(): boolean {
		return this.bossBuffer.flushReplayedBoss();
	}

	checkBossWait(
		request: Pick<WaitRequest, "tasks" | "bgTasks" | "events" | "mode">,
		awaitingReply = false,
	): { allowed: true } | { allowed: false; reason: string } {
		return this.delivery.checkBossWait(request, awaitingReply);
	}

	armWaitBarrier(
		owner: string,
		request: Pick<WaitRequest, "tasks" | "bgTasks" | "events" | "mode">,
	): { armed: boolean; skipped?: boolean; tracking: string[] } {
		return this.delivery.armWaitBarrier(owner, request);
	}

	releaseWaitBarrier(
		owner: string,
		reason: "timeout" | "interrupted" = "interrupted",
		deliver = true,
	): { hadBarrier: boolean; delivered: boolean; parked: boolean; remaining: string[] } {
		return this.delivery.releaseWaitBarrier(owner, reason, deliver);
	}

	formatActiveProgress(owner = "boss"): string {
		return this.delivery.formatActiveProgress(owner);
	}

	findIdleStalledTargets(
		owner = "boss",
		options: { idleTimeoutMs: number; tasks?: readonly string[]; now?: number },
	) {
		return this.delivery.findIdleStalledTargets(owner, options);
	}

	formatCapacityLine(owner = "boss"): string {
		return this.delivery.formatCapacityLine(owner);
	}

	formatCapacityFooter(owner = "boss", options?: { forceFull?: boolean }): string {
		return this.delivery.formatCapacityFooter(owner, options);
	}

	/** Reset incremental outbound `[Capacity]` / `[READY Δ]` / `[Hint]` delta state and `get_wf({ section: "changes" })` baselines after compaction or session-tree switch. */
	resetFooterDelta(owner?: string): void {
		this.delivery.resetFooterDelta(owner);
		this.wfChangesTracker.reset(owner);
	}

	formatReadyQueue(owner = "boss"): string | undefined {
		return this.delivery.formatReadyQueue(owner);
	}

	/** Render the standalone uncapped `[DECISIONS]` batch decision queue (`get_task({ section: "decisions" })`). */
	formatDecisionsQueue(owner = "boss"): string | undefined {
		return this.delivery.formatDecisionsQueue(owner);
	}

	private noteAcknowledgedBgTask(bgTaskId: string): void {
		if (!bgTaskId) return;
		if (this.acknowledgedBgTasks.size >= 256 && !this.acknowledgedBgTasks.has(bgTaskId)) {
			const oldest = this.acknowledgedBgTasks.values().next();
			if (!oldest.done) this.acknowledgedBgTasks.delete(oldest.value);
		}
		this.acknowledgedBgTasks.add(bgTaskId);
		this.delivery.evictBgCompleteNotifications(bgTaskId);
	}

	private handleBgTaskComplete(event: BgTaskCompletionEvent): void {
		if (this.closing || this.stopped) return;
		const { task, receiptText } = event;
		let notifiedReceipt = receiptText;
		const snapWt = task.taskId ? this.worktreeOf(task.taskId) : undefined;
		if (snapWt && isSnapshotWorktree(snapWt)) {
			try {
				const drift = inspectSnapshotDrift(snapWt, (id) => this.worktreeOf(id));
				notifiedReceipt = `${receiptText}\n[Snapshot ${snapWt.taskId}] ${drift.summary}`;
			} catch {
				// Best-effort snapshot freshness reporting.
			}
			const meta = snapWt.snapshotMeta;
			if (
				meta?.treeSha &&
				!task.taintedByMerge &&
				(task.status === "passed" || task.status === "failed") &&
				isTrustworthyVerificationCommand(task.command)
			) {
				const fp = computeWorktreeContentFingerprint(task.dir);
				const commitMatches = Boolean(
					task.startFullCommit && task.endFullCommit && task.startFullCommit === task.endFullCommit,
				);
				const fingerprintMatches = Boolean(fp && task.startFingerprint && fp === task.startFingerprint);
				const liveTree = headTreeOf(snapWt.path);
				const treeMatches = Boolean(liveTree && liveTree === meta.treeSha);
				if (fp && task.startFingerprint && commitMatches && fingerprintMatches && treeMatches) {
					const endDirtiness = inspectWorkingTreeDirtiness(snapWt.path);
					const cleanThroughout =
						task.startDirty === false &&
						task.endDirty === false &&
						endDirtiness.ok &&
						endDirtiness.count === 0;
					const statusUnknown =
						task.startDirty === undefined ||
						task.endDirty === undefined ||
						!endDirtiness.ok;
					const verificationScope = cleanThroughout ? "git_tree" : "working_dir";
					const contentDigest = computeWorktreeContentDigest(snapWt.path);
					const bgSummary = extractBgCheckSummary(`${task.command}\n${receiptText}`, task.exitCode);
					recordTaskVerification(
						this.paths,
						snapWt.taskId,
						{
							verificationId: task.id,
							command: task.command,
							relCwd: ".",
							fingerprint: fp,
							...(contentDigest ? { contentDigest } : {}),
							ok: task.status === "passed",
							exitCode: task.exitCode ?? null,
							durationMs: Math.max(0, (task.finishedAt ?? Date.now()) - task.startedAt),
							source: "bg",
							verificationScope,
							actor: task.owner,
							...(bgSummary.length > 0 ? { summary: bgSummary } : {}),
							...(task.logFile ? { logPath: relative(this.cwd, task.logFile) } : {}),
							at: task.finishedAt ?? Date.now(),
						},
						{
							snapshot: {
								treeSha: meta.treeSha,
								mode: meta.mode,
								baseBranch: snapWt.base,
								baseCommit: snapWt.baseCommit ?? "",
								targetDir: snapWt.parentPath ?? snapWt.root,
								owner: snapWt.owner ?? task.owner,
								...(snapWt.department ? { department: snapWt.department } : {}),
								inputs: meta.inputs.map((item) => ({ id: item.id, commit: item.commit })),
								...(meta.subjectId ? { subjectId: meta.subjectId } : {}),
							},
						},
					);
					if (!cleanThroughout) {
						notifiedReceipt = statusUnknown
							? `${notifiedReceipt}\n[ordon] Recorded as working-directory verification only: snapshot working tree cleanliness could not be confirmed (not attributed to Git tree ${meta.treeSha.slice(0, 8)}).`
							: `${notifiedReceipt}\n[ordon] Recorded as working-directory verification only: snapshot working tree had uncommitted changes (not attributed to clean Git tree ${meta.treeSha.slice(0, 8)}).`;
					}
				} else if (fp && task.startFingerprint && (!commitMatches || !fingerprintMatches || !treeMatches)) {
					notifiedReceipt = `${notifiedReceipt}\n[ordon] Verification not recorded: snapshot content changed while ${task.id} was running.`;
					incrementOpsCounters(this.paths, { verificationsExpired: 1 });
				}
			}
		} else if (
			task.taskId &&
			!task.taintedByMerge &&
			(task.status === "passed" || task.status === "failed") &&
			isTrustworthyVerificationCommand(task.command)
		) {
			const fp = computeWorktreeContentFingerprint(task.dir);
			const commitMatches = !task.startFullCommit || !task.endFullCommit || task.startFullCommit === task.endFullCommit;
			const fingerprintMatches = Boolean(fp && task.startFingerprint && fp === task.startFingerprint);
			if (fp && task.startFingerprint && commitMatches && fingerprintMatches) {
				const contentDigest = computeWorktreeContentDigest(task.dir);
				const bgSummary = extractBgCheckSummary(`${task.command}\n${receiptText}`, task.exitCode);
				const endDirtiness = inspectWorkingTreeDirtiness(task.dir);
				const cleanThroughout =
					task.startDirty === false &&
					task.endDirty === false &&
					endDirtiness.ok &&
					endDirtiness.count === 0;
				const verificationScope = cleanThroughout && contentDigest?.startsWith("git:") ? "git_tree" : "working_dir";
				recordTaskVerification(this.paths, task.taskId, {
					verificationId: task.id,
					command: task.command,
					relCwd: ".",
					fingerprint: fp,
					...(contentDigest ? { contentDigest } : {}),
					ok: task.status === "passed",
					exitCode: task.exitCode ?? null,
					durationMs: Math.max(0, (task.finishedAt ?? Date.now()) - task.startedAt),
					source: "bg",
					verificationScope,
					actor: task.owner,
					...(bgSummary.length > 0 ? { summary: bgSummary } : {}),
					...(task.logFile ? { logPath: relative(this.cwd, task.logFile) } : {}),
					at: task.finishedAt ?? Date.now(),
				});
			} else if (fp && task.startFingerprint && (!commitMatches || !fingerprintMatches)) {
				// The worktree content changed mid-run: never record a PASS/FAIL for content the command did not execute.
				notifiedReceipt = `${receiptText}\n[ordon] Verification not recorded: worktree content changed while ${task.id} was running.`;
				incrementOpsCounters(this.paths, { verificationsExpired: 1 });
			}
		}
		if (this.completedBgReceiptIds.has(task.id) || this.acknowledgedBgTasks.has(task.id)) {
			// Even when the notification is suppressed (already inspected or acknowledged on deliver), a finished
			// bg_task can unblock a deferred temporary-member release waiting on `hasRunningBgTasks(owner)`.
			this.options.onChange?.();
			void this.retryDeferredTemporaryReleases();
			return;
		}
		if (this.completedBgReceiptIds.size >= 256) {
			const oldest = this.completedBgReceiptIds.values().next();
			if (!oldest.done) this.completedBgReceiptIds.delete(oldest.value);
		}
		this.completedBgReceiptIds.add(task.id);
		if (task.owner !== "boss") {
			const ownerMember = this.reload().members[task.owner];
			// Never emit a stale `[BG TASK COMPLETE]` wakeup for a member that was already released/fired or is only
			// waiting on this background task to exit before completing its deferred temporary auto-release.
			if (!ownerMember || ownerMember.autoReleasePending === true) {
				this.options.onChange?.();
				void this.retryDeferredTemporaryReleases();
				return;
			}
		}
		const bgFailed = task.status !== "passed";
		const eventType: WaitEventType = bgFailed ? "bg_failed" : "bg_complete";
		const hadBarrier = this.waitBarriers.has(task.owner);
		const bgGuard: NotificationGuard = { category: "bg_complete", taskId: task.id, emittedAt: Date.now() };
		if (task.owner === "boss") {
			this.emitViz({
				kind: "message",
				from: "system",
				to: "boss",
				toLabel: "boss",
				messageKind: "system",
				...(task.taskId ? { taskId: task.taskId } : {}),
				summary: notifiedReceipt,
			});
			this.announceToBoss(notifiedReceipt, bgFailed, {
				taskId: task.id,
				settlesTask: true,
				deferrable: !bgFailed,
				eventType,
				guard: bgGuard,
			});
		} else {
			this.emitViz({
				kind: "message",
				from: "system",
				to: task.owner,
				toLabel: this.codenameOf(task.owner),
				messageKind: "system",
				...(task.taskId ? { taskId: task.taskId } : {}),
				department: task.ownerDepartment || undefined,
				summary: notifiedReceipt,
			});
			this.deliverReceipt(task.owner, notifiedReceipt, {
				taskId: task.id,
				from: "ordon",
				department: task.ownerDepartment,
				generation: task.ownerGeneration,
				urgent: bgFailed,
				settlesTask: true,
				deferrable: !bgFailed,
				eventType,
				guard: bgGuard,
			});
		}
		const stillBufferedInBarrier = hadBarrier && this.waitBarriers.has(task.owner);
		const justWoken = stillBufferedInBarrier ? undefined : new Set([task.owner]);
		this.options.onChange?.();
		this.checkWaitStalls(justWoken);
		void this.retryDeferredTemporaryReleases();
	}

	/**
	 * Re-check durable temporary-release holds (`autoReleasePending`) after a blocker disappears or a new runtime resumes.
	 * No-op while shutting down or paused, so a stop's `cancelAll` and a pause's `cancelAll` never trigger a release themselves.
	 */
	private async retryDeferredTemporaryReleases(actor = "boss", announce = true): Promise<string[]> {
		if (this.closing || this.stopped || this.paused || existsSync(pauseStateFile(this.paths))) return [];
		let notes: string[] = [];
		try {
			notes = await this.roster.sweepDeferredTemporaryReleases({ actor });
		} catch {
			notes = [];
		}
		// Temporary pools hold their own deferred marker (`autoReleasePending`), so the same retry sweep must also drain them
		// (startup, resume, worktree settlement, and bg_task completion all funnel through this helper).
		try {
			const { dissolved } = await sweepTemporaryPoolsForHost(this.host, this.poolSchedulerHooks());
			for (const poolName of dissolved) {
				notes.push(
					`[temp released] Temporary pool "${poolName}" auto-dissolved (deliverables, archives, and history preserved).`,
				);
			}
		} catch {
			// Best-effort pool sweep; a failure must not block the department/member sweep result.
		}
		if (announce && notes.length > 0 && !this.closing && !this.stopped && !this.paused) {
			this.announceToBoss(notes.join("\n"), false, {
				guard: { category: "system", emittedAt: Date.now() },
			});
		}
		return notes;
	}

	private bgTaskExecHost(): BgTaskExecHost {
		const rt = this;
		return {
			cwd: rt.cwd,
			paths: rt.paths,
			get team() {
				return rt.team;
			},
			get assignedTasks() {
				return rt.assignedTasks;
			},
			get closing() {
				return rt.closing;
			},
			get stopped() {
				return rt.stopped;
			},
			get isPaused() {
				return rt.isPaused;
			},
			get sandboxed() {
				return rt.sandboxed;
			},
			bgTasks: rt.bgTasks,
			waitBarriers: rt.waitBarriers,
			reload: () => rt.reload(),
			reloadAssignedTasks: () => rt.tasks.reloadAssignedTasks(),
			worktreeOf: (id) => rt.worktrees.worktreeOf(id),
			departmentWorktreeOf: (dept) => rt.worktrees.departmentWorktreeOf(dept),
			resolveWorktreeDepartment: (wt) => rt.resolveWorktreeDepartment(wt),
			memberDirOf: (member) => rt.pool.memberDirOf(member),
			blockedFromEditing: () => rt.blockedFromEditing(),
			shellGate: (cmd, sandboxed) => rt.shellGate(cmd, sandboxed),
			noteAcknowledgedBgTask: (id) => rt.noteAcknowledgedBgTask(id),
			deliverBarrierRelease: (entry, triggerId) => rt.delivery.deliverBarrierRelease(entry, triggerId),
			onChange: () => rt.options.onChange?.(),
			checkWaitStalls: (skipOwners) => rt.checkWaitStalls(skipOwners),
			retryDeferredTemporaryReleases: (owner) => rt.retryDeferredTemporaryReleases(owner),
		};
	}

	/**
	 * Execute a managed asynchronous background command (`bg_task`) for Boss or a sitting Manager.
	 * Enforces role authorization, directory isolation, empty-team / root-repo read-only sandboxing,
	 * concurrency caps, Git commit-drift tracking, and process-group lifecycle cleanup.
	 */
	runBgTask(owner: string, params: BgTaskRequestParams, actorGeneration?: number): BgTaskActionResult {
		return runBgTaskForHost(this.bgTaskExecHost(), owner, params, actorGeneration);
	}

	deliverReceipt(
		route: string,
		text: string,
		meta: {
			from?: string;
			taskId?: string;
			department?: string;
			generation?: number;
			urgent?: boolean;
			settlesTask?: boolean;
			deferrable?: boolean;
			eventType?: WaitEventType;
			receiptVersion?: number;
			guard?: NotificationGuard;
		} = {},
	): void {
		this.delivery.deliverReceipt(route, text, meta);
	}

	private executeMemberNote(actor: MemberIdentity, event: NoteEvent): MemberRpcReply {
		return this.boards.executeMemberNote(actor, event);
	}

	/** Current adaptive streaming mode (`"all"` for small active counts, `"focused"` when busy). */
	get currentStreamMode(): "all" | "focused" {
		return this.adaptiveStreamMode;
	}

	/** Update the set of members currently focused in `/ordon view` so adaptive `focused` mode streams them live. */
	setWatchedStreamMembers(members: readonly string[]): void {
		const next = [...new Set(members.filter((m) => m && m !== "boss"))].sort();
		const unchanged =
			next.length === this.watchedStreamMembers.length &&
			next.every((name, idx) => name === this.watchedStreamMembers[idx]);
		if (unchanged) return;
		this.watchedStreamMembers = next;
		this.syncRackStreamMode();
	}

	/** Recompute adaptive streaming mode with hysteresis (`>= 6` enter focused, `<= 4` return to all) and sync racks. */
	syncRackStreamMode(): void {
		if (this.stopped || this.closing) return;
		let runningCount = 0;
		for (const st of this.tracker.all()) {
			if (st.name !== "boss" && st.state === "running") runningCount += 1;
		}
		if (this.adaptiveStreamMode === "all" && runningCount >= ADAPTIVE_STREAM_FOCUSED_ENTER) {
			this.adaptiveStreamMode = "focused";
		} else if (this.adaptiveStreamMode === "focused" && runningCount <= ADAPTIVE_STREAM_FOCUSED_EXIT) {
			this.adaptiveStreamMode = "all";
		}
		this.pool.setStreamMode(
			this.adaptiveStreamMode,
			this.adaptiveStreamMode === "focused" ? this.watchedStreamMembers : [],
		);
	}

	private formatBashLeaseDirLabel(dir: string | undefined): string {
		if (!dir) return "root";
		const rel = relative(this.cwd, dir).replace(/\\/g, "/");
		if (!rel || rel === ".") return "root";
		const wfMatch = /(?:^|\/)worktrees\/(wf-[^/]+|t-[^/]+|[^/]+)$/.exec(rel);
		if (wfMatch) return `wt:${wfMatch[1]}`;
		const deptMatch = /(?:^|\/)departments\/([^/]+)\/worktree$/.exec(rel);
		if (deptMatch) return `dept:${deptMatch[1]}`;
		return basename(dir) || rel;
	}

	private recordCompletedBashLease(
		entry: {
			id: string;
			member: string;
			generation: number;
			department?: string;
			command: string;
			dir: string;
			dirLabel: string;
			enqueuedAt: number;
			startedAt?: number;
		},
		outcome: "passed" | "cancelled",
		cancelledReason?: string,
	): void {
		const finishedAt = Date.now();
		const elapsedMs = finishedAt - entry.enqueuedAt;
		// Skip sub-second completed bash commands from the history list so fast invocations do not crowd out bg_task / { run } gates.
		if (outcome === "passed" && elapsedMs < 1_000) return;
		const view: import("./bg-tasks.js").BgTaskView = {
			id: entry.id,
			owner: entry.member,
			...(entry.department ? { ownerDepartment: entry.department } : {}),
			ownerGeneration: entry.generation,
			command: entry.command,
			label: "bash",
			dir: entry.dir,
			dirLabel: entry.dirLabel,
			status: outcome,
			enqueuedAt: entry.enqueuedAt,
			startedAt: entry.startedAt ?? entry.enqueuedAt,
			lastOutputAt: finishedAt,
			finishedAt,
			exitCode: outcome === "passed" ? 0 : null,
			taintedByMerge: false,
			taintReasons: [],
			logFile: "",
			logTruncated: false,
			...(cancelledReason ? { cancelledReason } : {}),
		};
		this.recentBashLeases.unshift(view);
		if (this.recentBashLeases.length > 20) this.recentBashLeases.length = 20;
	}

	/** Abort waiting and release held member `bash` pressure-gate leases (all members if `member` is omitted). */
	releaseMemberBashLeases(member?: string, reason = "cancelled"): void {
		let changed = false;
		for (const [key, entry] of [...this.bashLeases.entries()]) {
			if (member !== undefined && entry.member !== member) continue;
			this.bashLeases.delete(key);
			entry.abort.abort();
			entry.permit?.release();
			this.recordCompletedBashLease(entry, "cancelled", reason);
			changed = true;
		}
		if (changed) this.options.onChange?.();
	}

	private releaseBashLeaseByKey(leaseKey: string, outcome: "passed" | "cancelled" = "passed", reason?: string): void {
		const entry = this.bashLeases.get(leaseKey);
		if (!entry) return;
		this.bashLeases.delete(leaseKey);
		entry.abort.abort();
		entry.permit?.release();
		this.recordCompletedBashLease(entry, outcome, reason);
		this.options.onChange?.();
	}

	private async handleMemberBashAdmit(actor: MemberIdentity, request: BashAdmitEvent): Promise<MemberRpcReply> {
		const leaseKey = `${actor.name}#${actor.generation}:${request.leaseId}`;
		if (request.action === "release") {
			this.releaseBashLeaseByKey(leaseKey, "passed");
			return { ok: true, text: "released" };
		}
		if (this.stopped || this.closing || this.stoppingMembers.has(actor.name) || this.pausedTarget(actor.name)) {
			return { ok: false, text: "bash admission cancelled", details: { cancelled: true } };
		}
		this.releaseBashLeaseByKey(leaseKey, "cancelled", "superseded");
		const abort = new AbortController();
		const memberRec = this.team.members[actor.name];
		const dir = typeof request.cwd === "string" && request.cwd.trim() ? request.cwd.trim() : this.cwd;
		const cmdText =
			typeof request.command === "string" && request.command.trim()
				? redactCommandSecrets(request.command).replace(/\s+/g, " ").trim().slice(0, 240)
				: "bash";
		const enqueuedAt = Date.now();
		const gateKey = `bash:${leaseKey}`;
		const entry: {
			id: string;
			leaseId: string;
			gateKey: string;
			member: string;
			generation: number;
			department?: string;
			command: string;
			dir: string;
			dirLabel: string;
			enqueuedAt: number;
			startedAt?: number;
			abort: AbortController;
			permit?: GatePermit;
		} = {
			id: `bash-${++this.bashLeaseViewSeq}`,
			leaseId: request.leaseId,
			gateKey,
			member: actor.name,
			generation: actor.generation,
			...(memberRec?.department ? { department: memberRec.department } : {}),
			command: cmdText,
			dir,
			dirLabel: this.formatBashLeaseDirLabel(dir),
			enqueuedAt,
			abort,
		};
		this.bashLeases.set(leaseKey, entry);
		this.options.onChange?.();
		const permit = await this.gateQueue.acquirePressureGate(gateKey, abort.signal);
		const liveMember = this.reload().members[actor.name];
		const stillValid =
			this.bashLeases.get(leaseKey) === entry &&
			!this.stopped &&
			!this.closing &&
			!abort.signal.aborted &&
			!this.stoppingMembers.has(actor.name) &&
			!this.pausedTarget(actor.name) &&
			Boolean(liveMember) &&
			(liveMember!.generation ?? 1) === actor.generation;
		if (!stillValid) {
			permit?.release();
			if (this.bashLeases.get(leaseKey) === entry) {
				this.bashLeases.delete(leaseKey);
				this.recordCompletedBashLease(entry, "cancelled", "cancelled before execution");
				this.options.onChange?.();
			}
			return { ok: false, text: "bash admission cancelled", details: { cancelled: true } };
		}
		if (!permit) {
			this.bashLeases.delete(leaseKey);
			this.recordCompletedBashLease(entry, "cancelled", "cancelled before execution");
			this.options.onChange?.();
			return { ok: false, text: "bash admission cancelled", details: { cancelled: true } };
		}
		entry.permit = permit;
		entry.startedAt = Date.now();
		this.options.onChange?.();
		return { ok: true, text: "admitted" };
	}

	/** Live and recent non-lightweight member `bash` admissions formatted for `/ordon bg`. */
	listBashLeaseViews(): import("./bg-tasks.js").BgTaskView[] {
		const active: import("./bg-tasks.js").BgTaskView[] = [];
		for (const entry of this.bashLeases.values()) {
			const isRunning = entry.permit !== undefined;
			const queuePosition = isRunning ? undefined : this.gateQueue.pressureQueuePosition(entry.gateKey);
			active.push({
				id: entry.id,
				owner: entry.member,
				...(entry.department ? { ownerDepartment: entry.department } : {}),
				ownerGeneration: entry.generation,
				command: entry.command,
				label: "bash",
				dir: entry.dir,
				dirLabel: entry.dirLabel,
				status: isRunning ? "running" : "queued",
				enqueuedAt: entry.enqueuedAt,
				...(queuePosition !== undefined ? { queuePosition } : {}),
				startedAt: entry.startedAt ?? entry.enqueuedAt,
				lastOutputAt: entry.startedAt ?? entry.enqueuedAt,
				taintedByMerge: false,
				taintReasons: [],
				logFile: "",
				logTruncated: false,
			});
		}
		return [...active, ...this.recentBashLeases];
	}

	async handleMemberRpc(member: string, request: MemberRpcPayload): Promise<MemberRpcReply> {
		if (request.kind === "bash_admit" && request.action === "release") {
			const gen = request.generation ?? 1;
			this.releaseBashLeaseByKey(`${member}#${gen}:${request.leaseId}`);
			return { ok: true, text: "released" };
		}
		if (this.stopped || this.closing) {
			return {
				ok: false,
				text: "ordon is shut down",
				...(request.kind === "bash_admit" ? { details: { cancelled: true } } : {}),
			};
		}
		const sender = this.reload().members[member];
		if (!sender || (request.generation !== undefined && request.generation !== (sender.generation ?? 1))) {
			return {
				ok: false,
				text: "Member session has expired or its generation is stale",
				...(request.kind === "bash_admit" ? { details: { cancelled: true } } : {}),
			};
		}
		const actor: MemberIdentity = { name: sender.name, generation: sender.generation ?? 1 };
		if (request.kind === "bash_admit") {
			return this.handleMemberBashAdmit(actor, request);
		}
		// // Redelivery dedup does exactly two things: replay a completed reply for the same requestId; merge a retry with a new id but the same shape into the still-running first call.
		// // A late reply frame is still handed back to the caller normally: nothing is swallowed here, and the generation/permission check order is unchanged.
		const requestId = typeof request.requestId === "string" ? request.requestId : "";
		const generation = sender.generation ?? 1;
		const shape = memberRpcShapeKey(member, generation, request);
		const replyKey = `${member}#${generation}\u0000${requestId}`;
		if (requestId) {
			const cached = this.memberRpcReplies.get(replyKey);
			if (cached && cached.shape === shape) return cached.reply;
		}
		const flying = this.memberRpcInFlight.get(shape);
		if (flying) {
			const reply = await flying;
			this.rememberMemberRpcReply(replyKey, shape, reply);
			return this.noteCrossDelivery(actor, request, reply);
		}
		// A resubmission of an **already completed** deliverable with a fresh requestId (e.g. after an "unknown" cancellation) must not write a second version:
		// the identical shape is answered with the committed reply.
		// Lifecycle of the key (deliberately narrow, so a legitimate next submission is never swallowed):
		// - the shape is the whole payload minus `requestId` (kind fields, body, `expectedVersion`, `reworkResponse`), member and generation included, so a
		//   rework round or a deliberate resubmission from a fresh `[TASKS]` view differs by `expectedVersion`/`reworkResponse` and stays a new version;
		// - only an ok reply that carries `details.version` counts as committed, so a refusal (stale expectedVersion, ledger failure) never becomes a replay;
		// - the window is the completed-reply cache (bounded, same generation); once the entry is evicted a stale-view retry falls back to the authority check,
		//   which refuses ("expectedVersion … was stale, nothing was recorded") instead of writing a duplicate — conservative, never a second version.
		if (request.kind === "deliver") {
			const completedTaskId = typeof request.taskId === "string" ? request.taskId.trim() : "";
			const completed = this.findCommittedDeliverReply(shape, member, generation, completedTaskId);
			if (completed) {
				this.rememberMemberRpcReply(replyKey, shape, completed);
				return completed;
			}
		} else if (isShapeReplayableMemberRpc(request)) {
			const replayed = this.lookupRecentShapeReply(shape);
			if (replayed) {
				this.rememberMemberRpcReply(replyKey, shape, replayed);
				return replayed;
			}
		}
		if (isMutatingMemberRpc(request)) {
			// Clear cached shape replies across all members (not just caller): another member/superior mutating a
			// shared board/workflow/roster must prevent stale 15s shape replays by any member.
			this.clearAllMemberRpcShapeReplies();
		}
		const pending = this.executeMemberRpc(actor, request);
		this.memberRpcInFlight.set(shape, pending);
		try {
			const reply = await pending;
			this.rememberMemberRpcReply(replyKey, shape, reply);
			if (reply.ok && isShapeReplayableMemberRpc(request)) {
				this.rememberMemberRpcShapeReply(shape, reply);
			}
			return this.noteCrossDelivery(actor, request, reply);
		} finally {
			if (this.memberRpcInFlight.get(shape) === pending) this.memberRpcInFlight.delete(shape);
		}
	}

	/** The committed reply of an identical earlier deliver (ok with an authoritative version). Replayed only inside one generation and inside the reply cache,
	 * and only while the authoritative pointer file still exists: a cached "Delivered vN" for a deleted/missing file would claim a deliverable nobody can read. */
	private findCommittedDeliverReply(shape: string, member: string, generation: number, taskId: string): MemberRpcReply | undefined {
		let row: UnifiedTaskRecord | undefined;
		let loaded = false;
		for (const entry of this.memberRpcReplies.values()) {
			if (entry.shape !== shape || !entry.reply.ok || typeof entry.reply.details?.version !== "number") continue;
			if (!loaded) {
				this.tasks.reloadAssignedTasks();
				row = this.assignedTasks.get(taskId);
				loaded = true;
			}
			// A committed version whose receipt was never routed must fall through to the authoritative delivery path, which re-verifies the pointer
			// and recovers the superior's notification; replaying the cached reply here would answer "Delivered" and drop that notification forever.
			if (row?.deliverableReceiptPending === true) return undefined;
			if (this.committedDeliverablePointerVerifies(member, generation, taskId, entry.reply.details.version, row)) return entry.reply;
		}
		return undefined;
	}

	/**
	 * Whether the committed deliverable for this member/generation/task/version still verifies on disk. Existence alone is not enough: the cache must
	 * not answer "Delivered vN" for a pointer that became a symlink or a file whose bytes no longer match the committed digest/file hash.
	 */
	private committedDeliverablePointerVerifies(
		member: string,
		generation: number,
		taskId: string,
		version: number,
		row?: UnifiedTaskRecord,
	): boolean {
		if (!taskId || version < 1) return false;
		const recorded = row && row.deliverableVersion === version ? row : undefined;
		const path = recorded?.deliverablePath ?? memberDeliverableFile(this.paths, member, taskId, version, generation);
		const check = verifyDeliverableFile(path, { membersRoot: this.paths.members, taskId, version });
		if (!check.ok) return false;
		if (recorded?.deliverableDigest !== undefined && check.digest !== recorded.deliverableDigest) return false;
		if (recorded?.deliverableFileHash !== undefined && check.fileHash !== recorded.deliverableFileHash) return false;
		return true;
	}

	/** A `deliver` for a task other than this member's running job: the run records it, so its turn-end receipt never borrows that body for its own task. */
	private noteCrossDelivery(actor: MemberIdentity, request: MemberRpcPayload, reply: MemberRpcReply): MemberRpcReply {
		if (request.kind !== "deliver" || !reply.ok) return reply;
		const deliveredTaskId = typeof request.taskId === "string" ? request.taskId.trim() : "";
		if (!deliveredTaskId) return reply;
		const version = typeof reply.details?.version === "number" ? reply.details.version : undefined;
		for (const [pendingTaskId, pending] of this.pending) {
			if (pending.target !== actor.name) continue;
			if ((pending.generation ?? 1) !== actor.generation) continue;
			if (pendingTaskId === deliveredTaskId) continue;
			const recorded = (pending.foreignDeliveries ??= []);
			if (recorded.some((item) => item.taskId === deliveredTaskId)) continue;
			recorded.push({ taskId: deliveredTaskId, ...(version !== undefined ? { version } : {}) });
		}
		return reply;
	}

	private async executeMemberRpc(actor: MemberIdentity, request: MemberRpcPayload): Promise<MemberRpcReply> {
		if (request.kind === "note") {
			return this.executeMemberNote(actor, request);
		}
		if (request.kind === "bash_admit") {
			return this.handleMemberBashAdmit(actor, request);
		}
		return this.delivery.handleMemberRpc(actor, request);
	}

	private rememberMemberRpcReply(replyKey: string, shape: string, reply: MemberRpcReply): void {
		if (replyKey.endsWith("\u0000")) return;
		this.memberRpcReplies.delete(replyKey);
		this.memberRpcReplies.set(replyKey, { shape, reply });
		while (this.memberRpcReplies.size > MEMBER_RPC_REPLY_CACHE_LIMIT) {
			const oldest = this.memberRpcReplies.keys().next().value;
			if (oldest === undefined) break;
			this.memberRpcReplies.delete(oldest);
		}
	}

	private lookupRecentShapeReply(shape: string, now = Date.now()): MemberRpcReply | undefined {
		const entry = this.memberRpcShapeReplies.get(shape);
		if (!entry) return undefined;
		if (now - entry.completedAt > MEMBER_RPC_SHAPE_REPLAY_TTL_MS) {
			this.memberRpcShapeReplies.delete(shape);
			return undefined;
		}
		return entry.reply;
	}

	private clearAllMemberRpcShapeReplies(): void {
		this.memberRpcShapeReplies.clear();
	}

	private rememberMemberRpcShapeReply(shape: string, reply: MemberRpcReply, now = Date.now()): void {
		this.memberRpcShapeReplies.delete(shape);
		this.memberRpcShapeReplies.set(shape, { reply, completedAt: now });
		while (this.memberRpcShapeReplies.size > MEMBER_RPC_REPLY_CACHE_LIMIT) {
			const oldest = this.memberRpcShapeReplies.keys().next().value;
			if (oldest === undefined) break;
			this.memberRpcShapeReplies.delete(oldest);
		}
	}

	private handleDelegate(actor: MemberIdentity, event: DelegateEvent): Promise<void> {
		return this.delivery.handleDelegate(actor, event);
	}

	// // ---- Task lifecycle and the execution engine (delegated to TaskController) ----

	/** @internal Also used by white-box verification-reuse tests. */
	/** @internal Synchronous white-box verification helper retained for deterministic unit tests (live events use `observeMemberVerificationAsyncForHost`). */
	observeMemberVerification(
		member: string,
		active: Member,
		event: { command: string; cwd: string; ok: boolean; durationMs: number; outputTail?: string },
	): void {
		observeMemberVerificationForHost(this.host, member, active, event);
	}

	private poolSchedulerHooks(): PoolSchedulerHooks {
		return {
			reloadAssignedTasks: () => {
				this.tasks.reloadAssignedTasks();
				return this.assignedTasks;
			},
			mutateAssignedTasks: (mutate, opts) => this.tasks.mutateAssignedTasks(mutate, opts),
			newPendingTask: (target, text, assigner, sender, isolate, files, readOnly, writeScope) =>
				this.tasks.newPendingTask(target, text, assigner, sender, isolate, files, readOnly, writeScope),
			queueTask: (taskId, pending, reportPath) =>
				this.tasks.queueTask(taskId, pending as QueuedTask, reportPath ?? ""),
			fireMembers: async (names, opts) => {
				const res = await this.fire(names, opts?.actor ?? "boss", {
					archive: opts?.archive === true,
					...(opts?.note ? { note: opts.note } : {}),
					...(opts?.beforeCommit ? { beforeCommit: opts.beforeCommit } : {}),
				});
				return { ok: res.ok, message: res.message };
			},
			syncMemberContext: (member, force) => this.syncMemberContext(member, force),
			onChange: () => this.options.onChange?.(),
		};
	}

	handlePoolAction(
		actor: string,
		params: PoolToolParams,
		options?: { actorGeneration?: number },
	): Promise<PoolActionResult> {
		return handlePoolActionForHost(this.host, this.poolSchedulerHooks(), actor, params, options);
	}

	drainPoolQueue(poolName?: string): { claimed: Array<{ taskId: string; pool: string; member: string }> } {
		return drainPoolQueueForHost(this.host, this.poolSchedulerHooks(), poolName);
	}

	async onPoolTaskSettled(poolName?: string): Promise<void> {
		this.drainPoolQueue(poolName);
		if (poolName) markTemporaryPoolAutoReleasePending(this.host, poolName);
		await sweepTemporaryPoolsForHost(this.host, this.poolSchedulerHooks());
		// A pool owned by a temporary department never dissolves on its own (`sweepTemporaryPoolsForHost` skips
		// department-owned pools), so settling or cancelling the queued unclaimed pool ticket that held the department's
		// deferred release must retry those holds here — the same retry trigger as bg_task cancellation — or the held
		// department (and its departure-marked or empty-shell roster) lingers until restart or an unrelated sweep.
		await this.retryDeferredTemporaryReleases();
	}

	private workflowEngineHooks(): WorkflowEngineHooks {
		return {
			acceptanceRunner: this.acceptanceRunner,
			createBossRoot: async (opts) => {
				const brief: TaskBrief = {
					...(opts.title ? { title: opts.title } : {}),
					...(opts.files?.length ? { files: opts.files } : {}),
					...(opts.context ? { context: opts.context } : {}),
				};
				return this.createTask("boss", opts.goal, "boss", undefined, brief, undefined, {
					taskId: opts.wfId,
					workflowId: opts.wfId,
					workflowNodeId: "root",
					workflowNodeKind: "work",
				});
			},
			dispatchWorkflowTask: async (opts) => {
				const assigner = opts.actor === "boss" ? undefined : opts.actor;
				const targetMember = this.team.members[opts.target];
				const isReadOnly =
					opts.readOnly === true ||
					opts.workflowNodeKind === "eval" ||
					targetMember?.role === "reviewer" ||
					targetMember?.role === "explorer";
				const effectiveIsolate =
					isReadOnly
						? false
						: opts.worktreeId
							? true
							: opts.isolate !== undefined
								? opts.isolate
								: targetMember?.role === "manager"
									? false
									: true;
				const brief: TaskBrief = {
					...(opts.title ? { title: opts.title } : {}),
					...(opts.context ? { context: opts.context } : {}),
					...(opts.files?.length ? { files: opts.files } : {}),
					...(opts.writeScope?.length ? { writeScope: opts.writeScope } : {}),
					...(isReadOnly ? { readOnly: true } : {}),
					...(!isReadOnly ? { isolate: effectiveIsolate } : {}),
					...(opts.contextMode ? { contextMode: opts.contextMode } : {}),
					...(opts.independent ? { independent: true } : {}),
					...(opts.parentTaskId ? { parentTaskId: opts.parentTaskId } : {}),
				};
				return this.createTask(
					opts.target,
					opts.goal,
					assigner,
					undefined,
					brief,
					opts.actorGeneration,
					{
						...(opts.taskId ? { taskId: opts.taskId } : {}),
						...(opts.worktreeId ? { worktreeId: opts.worktreeId } : {}),
						workflowId: opts.workflowId,
						workflowNodeId: opts.workflowNodeId,
						workflowNodeKind: opts.workflowNodeKind,
						...(opts.ownerDepartment !== undefined ? { ownerDepartment: opts.ownerDepartment } : {}),
						...(opts.requireVerdict ? { requireVerdict: true } : {}),
						...(opts.excludeTargets?.length ? { excludeTargets: opts.excludeTargets } : {}),
						...(opts.vizSource ? { vizSource: opts.vizSource } : {}),
					},
				);
			},
			updateTask: (actor, taskId, patch, actorGeneration) => this.updateTask(actor, taskId, patch, actorGeneration),
			finishTask: (actor, taskId, outcome, options) =>
				this.finishTask(actor, taskId, {
					outcome,
					...(options?.summary ? { summary: options.summary } : {}),
					...(options?.merge !== undefined ? { merge: options.merge } : {}),
					...(options?.strategy ? { strategy: options.strategy } : {}),
					...(options?.message ? { message: options.message } : {}),
					...(options?.actorGeneration !== undefined ? { actorGeneration: options.actorGeneration } : {}),
				}),
			getTaskText: (options) => this.getTaskText(options),
			announceToBoss: (text, urgent, meta) => this.delivery.announceToBoss(text, urgent, meta),
			deliverReceipt: (route, text, meta) => this.delivery.deliverReceipt(route, text, meta),
			onChange: () => {
				// Any workflow/gate state transition (including `{ run }` gate pass/fail) invalidates cached shape replies.
				this.clearAllMemberRpcShapeReplies();
				this.options.onChange?.();
			},
		};
	}

	createWf(
		actor: string,
		params: BossCreateWfParams | MemberCreateWfParams,
		options?: { actorGeneration?: number },
	): Promise<CreateWfResult> {
		if (params.preview !== true) this.clearAllMemberRpcShapeReplies();
		return createWfForHost(this.host, this.workflowEngineHooks(), actor, params, options);
	}

	updateWf(
		actor: string,
		params: BossUpdateWfParams | MemberUpdateWfParams,
		options?: { actorGeneration?: number },
	): Promise<UpdateWfResult> {
		this.clearAllMemberRpcShapeReplies();
		return updateWfForHost(this.host, this.workflowEngineHooks(), actor, params, options);
	}

	finishWf(
		actor: string,
		params: BossFinishWfParams | MemberFinishWfParams,
		options?: { actorGeneration?: number },
	): Promise<FinishWfResult> {
		if (params.preview !== true) this.clearAllMemberRpcShapeReplies();
		return finishWfForHost(this.host, this.workflowEngineHooks(), actor, params, options);
	}

	getWfText(actor = "boss", params: BossGetWfParams | MemberGetWfParams = {}): string {
		return getWfTextForHost(this.host, this.workflowEngineHooks(), actor, params);
	}

	/**
	 * Async `get_wf` entry point for foreground Boss TUI tools: pre-warms department delivery-unit
	 * Git caches off the main event loop in a `worker_threads` Worker before running `getWfText`.
	 */
	async getWfTextAsync(actor = "boss", params: BossGetWfParams | MemberGetWfParams = {}): Promise<string> {
		const wfId = params.wfId?.trim();
		const hasWfIds = Boolean(params.wfIds?.some((id) => id.trim()));
		const format = params.format ?? "text";
		const section = params.section;
		const isProfileLookup =
			section === "profiles" ||
			(!section && Boolean((params as BossGetWfParams).member?.trim() || (params as BossGetWfParams).module?.trim()));
		if (
			!wfId &&
			!hasWfIds &&
			format !== "definition" &&
			!isProfileLookup &&
			section !== "capabilities" &&
			section !== "templates"
		) {
			const detail = params.detail ?? "standard";
			const skipDependencyProbe =
				section === "changes" ||
				(format === "text" && (detail === "compact" || (section !== "ready" && section !== "decisions")));
			let ownerDepartment: string | undefined;
			if (actor !== "boss") {
				const team = this.reload();
				const member = team.members[actor];
				if (member?.role === "manager" && member.department) {
					ownerDepartment = member.department;
				}
			}
			if (actor === "boss" || ownerDepartment) {
				await this.prewarmDepartmentDeliveryReportsAsync({
					...(ownerDepartment ? { ownerDepartment } : {}),
					skipDependencyProbe,
					primeDirtyMemo: true,
				});
			}
		}
		return this.getWfText(actor, params);
	}

	/** Read-only local environment readiness check (Node, TS runtime, Git/worktree, config, runtime drift, role models, sandbox). */
	inspectEnvironment(probes?: EnvDoctorProbes): EnvDoctorReport {
		return inspectEnvironmentReadiness(this.paths, probes);
	}

	/** Read-only cross-ledger consistency inspection (`tasks.json` / `workflows.json` / history / worktrees). */
	inspectState(): StateReconcileReport {
		return inspectRuntimeStateForHost(this.host);
	}

	/** Preview (`apply: false`, default) or idempotently apply (`apply: true`) safe cross-ledger state repairs. */
	reconcileState(options: { apply?: boolean } = {}): Promise<StateReconcileResult> {
		return reconcileRuntimeStateForHost(this.host, this.workflowEngineHooks(), options);
	}

	onWorkflowTaskDelivered(input: WorkflowDeliveryInput): WorkflowDeliveryOutcome {
		return onWorkflowTaskDeliveredForHost(this.host, this.workflowEngineHooks(), input);
	}

	onWorkflowTaskFailed(input: {
		taskId: string;
		workflowId: string;
		workflowNodeId: string;
		reason: string;
		fallbackText?: string;
		reportPath?: string;
		senderName?: string;
	}): boolean {
		return onWorkflowTaskFailedForHost(this.host, this.workflowEngineHooks(), input);
	}

	onWorkflowTaskSettled(taskId: string, outcome: "done" | "cancelled"): void {
		onWorkflowTaskSettledForHost(this.host, this.workflowEngineHooks(), taskId, outcome);
	}

	hasActiveWorkflowForOwner(owner: string, workflowId?: string): boolean {
		return hasActiveWorkflowForOwnerForHost(this.host, owner, workflowId);
	}

	activeWorkflowIdsForOwner(owner: string): string[] {
		return activeWorkflowIdsForOwnerForHost(this.host, owner);
	}

	async createTask(
		target: string,
		text: string,
		assigner?: string,
		source?: "user",
		brief?: TaskBrief,
		actorGeneration?: number,
		workflowMeta?: CreateTaskWorkflowMeta,
	): Promise<TalkResult> {
		return createTaskForHost(
			this.host,
			{
				getTeam: () => this.team,
				isPaused: () => this.isPaused,
				reload: () => this.reload(),
				reloadAssignedTasks: (force) => this.tasks.reloadAssignedTasks(force),
				codenameOf: (name) => this.codenameOf(name),
				flushPendingBossMetrics: (finishedAt) => this.tasks.flushPendingBossMetrics(finishedAt),
				poolSchedulerHooks: () => this.poolSchedulerHooks(),
				insert: (dest, payload, opts) => this.insert(dest, payload, opts),
				finishTask: (actor, id, opts) => this.finishTask(actor, id, opts),
				clearAutoReleasePending: (member) => this.roster.clearAutoReleasePending(member),
				armBossTailAlertWake: () => this.delivery.armAllTailAlertWakes(),
			},
			target,
			text,
			{
				...(assigner !== undefined ? { assigner } : {}),
				...(source !== undefined ? { source } : {}),
				...(brief !== undefined ? { brief } : {}),
				...(actorGeneration !== undefined ? { actorGeneration } : {}),
				...(workflowMeta !== undefined ? { workflowMeta } : {}),
			},
		);
	}

	/** /** Kept for old call sites: equivalent to `createTask`; for pure conversation please use `sendTalk`. */
	async talk(
		target: string,
		text: string,
		_needReply = false,
		assigner?: string,
		source?: "user",
		brief?: TaskBrief,
	): Promise<TalkResult> {
		return this.createTask(target, text, assigner, source, brief);
	}

	sendTalk(from: string, targetRaw: string, text: string, taskId?: string, signal?: AbortSignal): Promise<SendTalkResult> {
		return this.tasks.sendTalk(from, targetRaw, text, taskId, signal);
	}

	finishTask(
		actor: string,
		taskId: string,
		options: {
			outcome?: "done" | "cancelled";
			summary?: string;
			wrapUpWaitMs?: number;
			actorGeneration?: number;
			cascade?: boolean;
			merge?: boolean;
			strategy?: WorktreeMergeStrategy;
			message?: string;
			dismissedFindings?: DismissedFinding[];
		} = {},
	): Promise<FinishTaskResult> {
		return this.tasks.finishTask(actor, taskId, options);
	}

	finishTasks(
		actor: string,
		taskIds: readonly string[],
		options: {
			outcome?: "done" | "cancelled";
			summary?: string;
			actorGeneration?: number;
			cascade?: boolean;
			merge?: boolean;
			strategy?: WorktreeMergeStrategy;
			message?: string;
			itemOverrides?: ReadonlyMap<string, FinishTaskItemOverride>;
		} = {},
	): Promise<BatchFinishTaskResult> {
		return this.tasks.finishTasks(actor, taskIds, options);
	}

	updateTask(
		actor: string,
		taskId: string,
		patch: TaskPatchInput,
		actorGeneration?: number,
	): Promise<UpdateTaskResult> {
		return this.tasks.updateTask(actor, taskId, patch, actorGeneration).then((result) => {
			// // A boss contract change may carry a direct write to disk: refresh the skeleton from the latest worktree once it succeeds.
			if (result.ok && actor === "boss") {
				try {
					writeRepoSkeleton(this.paths);
				} catch {
					// ignore
				}
			}
			return result;
		});
	}

	updatePlan(actor: string, rawInput: unknown, actorGeneration?: number): UpdatePlanResult {
		return this.tasks.updatePlan(actor, rawInput, actorGeneration);
	}

	/**
	 * Syncs the member's plan counters to the status tracker (does not bump `revision`, so the status block is never re-anchored).
	 * `treeLines` is only a signal that a real plan write just landed on the task the counters come from: the appended
	 * tree is rendered here from that same plan, so the counters and the focus-log tree can never describe two different tasks.
	 */
	refreshMemberPlanStatus(memberName: string, treeLines?: string[]): void {
		const activeTask =
			this.assignedTasksOf(memberName).find((rec) => rec.state === "active" && rec.plan?.steps.length) ??
			this.assignedTasksOf(memberName).find((rec) => rec.state === "queued" && rec.plan?.steps.length);
		if (!activeTask?.plan) {
			this.tracker.setPlan(memberName, undefined);
			return;
		}
		const counts = planCounts(activeTask.plan);
		const appended = treeLines && treeLines.length > 0 ? renderPlanTreeLines(activeTask.plan) : undefined;
		this.tracker.setPlan(memberName, {
			done: counts.done,
			total: counts.total,
			...(counts.current ? { current: counts.current } : {}),
			...(appended && appended.length > 0 ? { treeLines: appended } : {}),
		});
	}

	insert(
		target: string,
		text: string,
		opts: {
			taskId?: string;
			assigner?: string;
			sender?: string;
			title?: string;
			parentTaskId?: string;
			reviewOf?: string;
			reviewOfVersion?: number;
			followUpOf?: string;
			findingRef?: string;
			isolate?: boolean;
			readOnly?: boolean;
			files?: string[];
			writeScope?: WriteScopeEntry[];
			brief?: TaskBrief;
			pool?: string;
			workflowId?: string;
			workflowNodeId?: string;
			actorGeneration?: number;
		} = {},
	): Promise<TalkResult> {
		return this.tasks.insert(target, text, opts);
	}

	executeTask(taskId: string, target: string, text: string, reportPath: string, assigner?: string, sender?: string): Promise<void> {
		return this.tasks.executeTask(taskId, target, text, reportPath, assigner, sender);
	}

	hasWaitBarrier(owner: string): boolean {
		return this.waitBarriers.has(owner);
	}

	private resumeTasksCore(interrupted?: readonly ReloadTask[], waitState?: ReloadWaitState): number {
		const resumed = this.tasks.resumeTasks(interrupted, waitState);
		this.tasks.reconcileDependentTasks();
		this.drainPoolQueue();
		if (!this.pause.isPaused) resumeRunningWorkflowGatesForHost(this.host, this.workflowEngineHooks());
		if (waitState) {
			// Restore wait barriers BEFORE replaying handovers / pending receipts so buffered receipts stay held.
			this.waitInspector.restoreWaitStateAfterReload(waitState);
		}
		if (resumed > 0) {
			this.roster.replayHandovers();
			this.delivery.recoverPendingReceipts();
		}
		if (this.started && !this.stopped && !this.closing && !this.isPaused) {
			this.delivery.armAllTailAlertWakes();
			this.delivery.rearmAllMemberLongTaskNudges();
		}
		return resumed;
	}

	resumeTasks(interrupted?: readonly ReloadTask[], waitState?: ReloadWaitState): number {
		const resumed = this.resumeTasksCore(interrupted, waitState);
		if (!this.pause.isPaused && this.pause.pausedTalkMembers.length === 0 && this.pause.retryMembers.size === 0) {
			this.pause.clearIdleInterruptedMembers();
		}
		return resumed;
	}

	snapshotReloadRetryMembers(): Array<[string, number]> {
		return this.pause.snapshotReloadRetryMembers();
	}

	restoreReloadRetryMembers(entries: readonly [string, number][] | undefined): void {
		this.pause.restoreReloadRetryMembers(entries);
	}

	assignedTasksOf(name: string): AssignedTaskRecord[] {
		return this.tasks.assignedTasksOf(name);
	}

	getTaskText(
		options: {
			taskId?: string;
			section?: "all" | "plan" | "assigned" | "ready" | "decisions" | "profiles";
			member?: string;
			module?: string;
			lang?: "en" | "zh";
			compactOverview?: boolean;
			excludeWorkflowIds?: ReadonlySet<string>;
		} = {},
	): string {
		return this.tasks.getTaskText(options);
	}

	getMemberProfilesText(
		options: { member?: string; module?: string; lang?: "en" | "zh"; includeAll?: boolean } = {},
	): string {
		return this.tasks.getMemberProfilesText(options);
	}

	resetMemberProfiles(target: "all" | string): { ok: boolean; target: string; clearedCount: number; message: string } {
		return this.tasks.resetMemberProfiles(target);
	}

	// // ---- Member dynamic `[ORDON ACTIVE]` status blocks and rack lifecycle ----

	setBossState(state: string, options?: { skipTailWake?: boolean }): void {
		if (state === "running") {
			this.delivery.cancelIdleCoalesce("boss");
			this.delivery.cancelTailAlertWake("boss");
		}
		if (this.bossLiveState === state) return;
		const prev = this.bossLiveState;
		this.bossLiveState = state;
		this.waitInspector.clearWakingWaiter("boss");
		if (state === "idle" || (state === "running" && prev === "waiting")) {
			this.waitInspector.clearAwaitingReply("boss");
		}
		if (state === "waiting" || state === "idle") {
			this.checkWaitStalls();
			if (this.started && prev === "running" && !options?.skipTailWake) {
				this.delivery.armTailAlertWake("boss");
			}
		}
		// Boss's live state is no longer written into the member `[TEAM]` or the scope, so boss starting and stopping every turn does not broadcast to everyone and break the member cache.
	}

	noteAwaitingReply(from: string, target: string): void {
		this.waitInspector.noteAwaitingReply(from, target);
	}

	markTalkDeliveryInFlight(target: string, active: boolean): void {
		this.waitInspector.markTalkDeliveryInFlight(target, active);
	}

	markWorkflowEffectInFlight(wfId: string, owner: string, active: boolean): void {
		this.waitInspector.markWorkflowEffectInFlight(wfId, owner, active);
	}

	checkWaitStalls(justWoken?: ReadonlySet<string>): void {
		this.waitInspector.checkWaitStalls(justWoken);
	}

	memberContextOf(
		name: string,
		reanchor = false,
		shared?: {
			wfLedger?: ReturnType<typeof readWorkflowLedgerDegraded>["ledger"];
			statuses?: MemberStatus[];
			historyById?: { value?: ReadonlyMap<string, { title?: string; text: string }> };
			boardCache?: Map<string, string>;
			tasksByTarget?: ReadonlyMap<string, readonly AssignedTaskRecord[]>;
			skipReloadTasks?: boolean;
		},
	): MemberContextBlock | null {
		const member = this.team.members[name];
		if (!member) return null;
		// // The ledger's unreadable state must be refreshed from disk every turn: the member block's task area must also say "unreadable" explicitly, and revert to the normal block as soon as it is repaired.
		if (!shared?.skipReloadTasks) this.tasks.reloadAssignedTasks();
		const notes = this.readNotes(name);
		const historyBox = shared?.historyById ?? {};
		const resolveParentSummary = (parentTaskId: string | undefined): { parentTitle?: string; parentTaskFile?: string } => {
			if (!parentTaskId) return {};
			const live = this.assignedTasks.get(parentTaskId);
			if (live) {
				const parentTitle = deriveTaskTitle(live.title, live.text);
				const parentTaskFile = taskBodyHint(this.paths, live.taskId, live.text);
				return {
					...(parentTitle ? { parentTitle } : {}),
					...(parentTaskFile ? { parentTaskFile } : {}),
				};
			}
			if (!historyBox.value) {
				try {
					// Full history: an old parent task must still resolve its title after the 200-row display window.
					historyBox.value = readTaskHistoryMap(this.paths, true);
				} catch {
					historyBox.value = new Map();
				}
			}
			const hist = historyBox.value.get(parentTaskId);
			if (!hist) return {};
			const parentTitle = deriveTaskTitle(hist.title, hist.text);
			return parentTitle ? { parentTitle } : {};
		};
		const wfLedger =
			shared?.wfLedger ??
			readWorkflowLedgerDegraded(this.paths, { onFault: (msg) => this.options.onWarning?.(msg) }).ledger;
		const ownTasks = shared?.tasksByTarget ? (shared.tasksByTarget.get(name) ?? []) : this.assignedTasksOf(name);
		const visibleRows = ownTasks
			// A rehired generation must not see the predecessor's unclosed rows in its own `[TASKS]` block (they stay in the ledger and the
			// superior can still accept the earlier deliverable by task id); legacy rows without a generation stay visible.
			// Tasks still waiting on upstream dependencies (`waitingDependency === true`) are hidden from the target until activated.
			.filter((rec) => rec.waitingDependency !== true && (rec.generation === undefined || rec.generation === member.generation));
		const boardCtx = this.boards.resolveMemberBoardContext(member, visibleRows, wfLedger, shared?.boardCache);
		const { board, boardPath, parentBoard, parentBoardLabel, parentBoardPath, workflowBoards } = boardCtx;
		const tasks: MemberTaskEntry[] = visibleRows.map((rec) => {
			const parentMeta = resolveParentSummary(rec.parentTaskId);
			const wf = rec.workflowId ? ownWorkflow(wfLedger, rec.workflowId) : undefined;
			const wfNotes = wf?.notes && Object.hasOwn(wf.notes, name) ? wf.notes[name] : undefined;
			const combinedNotes = [...(wfNotes ?? []), ...(rec.notes ?? [])];
			return {
				taskId: rec.taskId,
				...(rec.workflowId ? { workflowId: rec.workflowId } : {}),
				assigner: rec.assigner,
				assignerLabel: rec.assignerLabel,
				...(rec.title ? { title: rec.title } : {}),
				...(rec.parentTaskId ? { parentTaskId: rec.parentTaskId } : {}),
				...parentMeta,
				text: rec.text,
				...(rec.goal ? { goal: rec.goal } : {}),
				...(rec.lastReworkText ? { lastReworkText: rec.lastReworkText } : {}),
				...(combinedNotes.length ? { notes: combinedNotes } : {}),
				state: rec.state,
				...(rec.taskFile ? { taskFile: rec.taskFile } : {}),
				...(rec.worktreeBranch ? { worktreeBranch: rec.worktreeBranch } : {}),
				...(rec.plan ? { plan: rec.plan } : {}),
			};
		});
		const built = buildMemberState({
			spanConfig: this.config,
			member,
			team: this.team,
			statuses: shared?.statuses ?? this.tracker.all(),
			bossState: this.bossLiveState,
			paths: this.paths,
			board,
			boardPath,
			...(parentBoard !== undefined ? { parentBoard, parentBoardLabel, parentBoardPath } : {}),
			...(workflowBoards.length > 0 ? { workflowBoards } : {}),
			notes,
			tasks,
			reanchor,
			tasksReadFault: this.taskStore.readFault !== undefined,
			ledgerLoadedOnce: this.taskStore.hasLoadedLedger,
		});
		return {
			state: built.state,
			scope: built.scope,
			...(built.lazyScope !== undefined ? { lazyScope: built.lazyScope } : {}),
			// // A pure task-drain fingerprint must be passed through verbatim: downstream `attachMemberCwdBlock` / `isPureTaskDrain` rely on these two fields to decide in-place cache preservation.
			...(built.taskScopeBase !== undefined ? { taskScopeBase: built.taskScopeBase } : {}),
			...(built.taskScopeEntries !== undefined ? { taskScopeEntries: built.taskScopeEntries } : {}),
			...(built.notesSig !== undefined ? { notesSig: built.notesSig } : {}),
			...(built.reanchor ? { reanchor: true } : {}),
		};
	}

	async syncMemberContext(name: string, reanchor = false): Promise<void> {
		const ctx = this.memberContextOf(name, reanchor);
		await this.pool.setContext(name, ctx);
	}

	broadcastMemberContexts(reanchor = false): void {
		const memberNames = Object.keys(this.team.members);
		if (memberNames.length === 0) return;
		// Read shared ledgers, index tasks by target in O(T), and cache board reads ONCE per broadcast
		// instead of O(M * T) scans and O(M) repeated board/JSON file reads across 50-100+ members.
		this.tasks.reloadAssignedTasks();
		const wfLedger = readWorkflowLedgerDegraded(this.paths, {
			onFault: (msg) => this.options.onWarning?.(msg),
		}).ledger;
		const statuses = this.tracker.all();
		const boardCache = new Map<string, string>();
		const tasksByTarget = new Map<string, AssignedTaskRecord[]>();
		for (const rec of this.assignedTasks.values()) {
			let list = tasksByTarget.get(rec.target);
			if (!list) {
				list = [];
				tasksByTarget.set(rec.target, list);
			}
			list.push(rec);
		}
		const shared = { wfLedger, statuses, historyById: {}, boardCache, tasksByTarget, skipReloadTasks: true };
		for (const name of memberNames) {
			const ctx = this.memberContextOf(name, reanchor, shared);
			void this.pool.setContext(name, ctx).catch(() => {});
		}
	}

	private handleRackCrash(members: string[]): void {
		for (const member of members) this.releaseMemberBashLeases(member);
		const affected: string[] = [];
		const bareWaitsToRestore: Array<{ member: string; generation: number; seconds: number; notifyHost: boolean }> = [];
		const now = Date.now();
		const fallbackWaitSec = resolveWaitSeconds(this.config.waitTimeoutMs);
		for (const member of members) {
			const rec = this.team.members[member];
			if (!rec) continue;
			const cur = this.tracker.get(member);
			const deadlineAt = this.tracker.waitDeadlineOf(member);
			const wasWaiting =
				cur?.state === "waiting" ||
				this.waitBarriers.has(member) ||
				deadlineAt !== undefined;
			const memberGen = rec.generation ?? 1;
			const pendingForMember = [...this.pending.entries()]
				.filter(([, task]) => task.target === member && task.generation === memberGen)
				.map(([taskId, task]) => ({ taskId, task }));
			const wasBusy =
				cur?.state === "running" ||
				cur?.state === "waiting" ||
				cur?.state === "stuck" ||
				this.waitBarriers.has(member) ||
				Boolean(cur?.taskId) ||
				pendingForMember.length > 0 ||
				this.assignedTasksOf(member).some((r) => !r.waitingDependency && (r.state === "active" || r.state === "queued"));
			// Preserve active `wait()` timers across shared-rack crashes:
			// - For task-backed waits (e.g. a Manager waiting on sub-workflows), stamp `resumeWait` onto the pending
			//   task so `execution.ts`'s crash retry re-enters `resumeWait` instead of re-feeding `[TASK ...]`.
			// - For bare `talk`-turn waits (no active pending task), re-arm the timeout timer in the respawned rack
			//   via `restoreBareWait` so the waiter does not hang indefinitely without a timeout.
			if (
				wasWaiting &&
				!this.stopped &&
				!this.closing &&
				!this.paused &&
				!this.stoppingMembers.has(member) &&
				!this.pausedTarget(member)
			) {
				const remainingSeconds =
					deadlineAt !== undefined ? Math.max(1, (deadlineAt - now) / 1000) : fallbackWaitSec;
				const notifyHost = rec.role === "manager" || this.waitBarriers.has(member);
				if (pendingForMember.length > 0) {
					// Only the exact task the member was waiting on re-enters `resumeWait`: queued sibling tasks of the same
					// member must stay unstamped and be delivered normally once their turn comes.
					const waitingTaskId = cur?.state === "waiting" ? cur.taskId : undefined;
					const waitingTask =
						waitingTaskId !== undefined
							? pendingForMember.find((entry) => entry.taskId === waitingTaskId)
							: pendingForMember.length === 1
								? pendingForMember[0]
								: undefined;
					if (waitingTask) {
						waitingTask.task.resumeWait = { seconds: remainingSeconds, notifyHost, taskId: waitingTask.taskId };
					}
				} else {
					bareWaitsToRestore.push({ member, generation: memberGen, seconds: remainingSeconds, notifyHost });
				}
			}
			// // The background child process of a member that was already idle (no in-flight/queued ticket) exiting is not marked dead, so a restart cannot fold it into interrupted and create ambiguity.
			if (!wasBusy) continue;
			this.tracker.markDead(member);
			affected.push(this.codenameOf(member));
		}
		this.syncRackStreamMode();
		for (const bw of bareWaitsToRestore) {
			void this.pool.restoreBareWait?.(bw.member, bw.seconds, bw.notifyHost).catch((error) => {
				if (this.stopped || this.closing || this.paused) return;
				const live = this.team.members[bw.member];
				if (!live || (live.generation ?? 1) !== bw.generation) return;
				this.options.onWarning?.(
					`Failed to restore wait timer for ${this.codenameOf(bw.member)} (${bw.member}) after rack crash: ${(error as Error).message}`,
				);
			});
		}
		if (affected.length > 0) {
			this.emitViz({
				kind: "message",
				from: "system",
				to: "boss",
				messageKind: "system",
				summary: `Member processes died and were relaunched: ${affected.join(", ")}`,
			});
		}
		this.options.onChange?.();
	}

	// // ---- Task sessions and worktree helpers ----

	private isCurrentTask(task: Pick<StoredTask, "target" | "generation">): boolean {
		const member = this.team.members[task.target];
		return Boolean(member && (member.generation ?? 1) === task.generation);
	}

	/**
	 *  * Whether this member is currently "confirmed paused" (the delivery gate: a paused target must not be woken by `pool.insert`).
	 *
 *
	 *  * The old rule only looked at `tasks.json`, so three kinds of pause were inevitably missed: talk-only members hold no ticket at all,
	 *  * formal tasks without a sessionId never reach the journal, and failed wake-ups are recorded only in memory.
	 *  * The decision must be made per `target`; it must not degrade into a global `isPaused` gate (which would also block members that were never paused).
	 */
	/**
	 *  * The journal read behind `hasPausedTask`'s default argument: a corrupt/unreadable `tasks.json` degrades to "no formal tasks"
	 *  * with an explicit warning (the same rule as `resumableDiskTasks`) instead of throwing out of the delivery gate. A missing ledger
	 *  * is already an empty ledger inside `readTaskLedger`, so it needs no special case here.
	 */
	private hasPausedTask(target: string, tasks?: readonly StoredTask[]): boolean {
		return this.pause.hasPausedTask(target, tasks);
	}

	pausedTarget(name: string, tasks?: readonly StoredTask[]): boolean {
		return this.pause.pausedTarget(name, tasks);
	}

	private lockPausedSessions(tasks: readonly StoredTask[]): () => void {
		return this.pause.lockPausedSessions(tasks);
	}

	hasPausedTasks(): boolean {
		if (this.retryMembers.size > 0) return true;
		if (this.pausedTasks.length > 0 || this.pausedTalkMembers.length > 0) return true;
		return this.resumableDiskTasks().length > 0;
	}

	private resumableDiskTasks(): ReloadTask[] {
		return this.pause.resumableDiskTasks();
	}

	snapshotReloadTasks(): ReloadTask[] {
		// Memory-only bookkeeping: the pause/retry snapshot must not carry the foreign task ids of an unfinished run (they are used once, for the turn-end receipt).
		return Array.from(this.pending, ([taskId, { cancellation: _cancellation, foreignDeliveries: _foreignDeliveries, ...task }]) => ({ taskId, ...task }));
	}

	snapshotReloadWaitState(): ReloadWaitState {
		return this.waitInspector.snapshotReloadWaitState();
	}

	private isolationVerdict(target: string, forceIsolate = false) {
		return this.worktrees.isolationVerdict(target, this.pending.values(), (name) => this.isWriteTask(name), forceIsolate);
	}

	private isolateFor(
		taskId: string,
		target: string,
		verdict = this.isolationVerdict(target),
		existing?: WorktreeRecord,
		assigner?: string,
	) {
		return this.worktrees.isolateFor(taskId, target, this.team, verdict, existing, assigner, {
			autoCheckpointBase: this.config.deptAutoCheckpoint,
		});
	}

	private isWriteTask(target: string): boolean {
		return this.team.members[target]?.role === "worker";
	}

	private isSerialTask(target: string): boolean {
		const role = this.team.members[target]?.role;
		return role === "worker" || role === "explorer";
	}

	worktreeList(): WorktreeRecord[] {
		return this.worktrees.worktreeList();
	}

	worktreeOf(taskId: string): WorktreeRecord | undefined {
		return this.worktrees.worktreeOf(taskId);
	}

	withReusedWorktree<T>(taskId: string, expected: WorktreeRecord, run: () => T & NotPromise<T>): { ok: true; value: T } | { ok: false; reason: string } {
		return this.worktrees.withReusedWorktree<T>(taskId, expected, run);
	}

	departmentWorktreeOf(department: string): WorktreeRecord | undefined {
		return this.worktrees.departmentWorktreeOf(department);
	}

	ensureDepartmentWorktree(
		department: string,
		options?: { owner?: string; assigner?: string },
	): { ok: true; record: WorktreeRecord; created: boolean; message: string } | { ok: false; message: string } {
		return this.worktrees.ensureDepartmentWorktree(department, this.team, options);
	}

	ensureWorkflowWorktree(
		wfId: string,
		options: {
			owner: string;
			ownerDepartment?: string;
			assigner?: string;
			parentWorktreeId?: string;
			autoCheckpointBase?: boolean;
		},
	): ReturnType<WorktreeCoordinator["ensureWorkflowWorktree"]> {
		return this.worktrees.ensureWorkflowWorktree(wfId, { ...options, team: this.team });
	}

	bindSharedWorktree(
		worktreeId: string,
		target: string,
		record: WorktreeRecord,
	): ReturnType<WorktreeCoordinator["bindSharedWorktree"]> {
		return this.worktrees.bindSharedWorktree(worktreeId, target, record);
	}

	commitWorktree(
		taskId: string,
		message: string,
		options?: Parameters<WorktreeCoordinator["commitWorktree"]>[2],
	): ReturnType<WorktreeCoordinator["commitWorktree"]> {
		const result = this.worktrees.commitWorktree(taskId, message, options);
		if (result.ok && result.mergeCompleted) {
			// An explicit commit that completed a pending sync merge must refresh baseSync just like the deliver-path
			// checkpoint: clear conflictPending and mark this round's gates fresh. The worktree id is the workflow id for
			// shared wf-* worktrees; a step task's worktree carries its workflowId in rebindTaskIds.
			refreshWorkflowBaseSyncAfterMergeCompletion(
				this.paths,
				[taskId, ...(options?.rebindTaskIds ?? [])],
				result.fullCommit ?? result.commit,
				(messageText) => this.options.onWarning?.(messageText),
			);
		}
		if (result.ok) this.options.onChange?.();
		return result;
	}

	syncWorktree(
		taskId: string,
		options?: Parameters<WorktreeCoordinator["syncWorktree"]>[1],
	): ReturnType<WorktreeCoordinator["syncWorktree"]> {
		const record = this.worktrees.worktreeOf(taskId);
		const result = this.worktrees.syncWorktree(taskId, options);
		const mutated = Boolean(
			(result.ok && !result.alreadyUpToDate) ||
				result.conflictKept ||
				result.aborted ||
				(!result.ok && record?.path && Boolean(pendingGitState(record.path))),
		);
		const taintedBySync =
			record?.path && mutated
				? this.bgTasks.markDirectoryMutated(record.path, result.aborted ? `aborted sync ${taskId}` : `synced ${taskId}`)
				: 0;
		const hasSyncConflict = Boolean(
			result.conflictKept ||
				result.conflictAborted ||
				(!result.ok && ((result.conflicting?.length ?? 0) > 0 || /conflict/i.test(result.message))),
		);
		if (result.ok || hasSyncConflict || mutated || taintedBySync > 0) {
			incrementOpsCounters(this.paths, {
				...(result.ok || mutated || hasSyncConflict ? { worktreeSyncs: 1 } : {}),
				...(hasSyncConflict ? { integrationConflicts: 1 } : {}),
				...(taintedBySync > 0 ? { verificationsExpired: taintedBySync } : {}),
			});
		}
		if ((!record || !isDepartmentWorktree(record)) && mutated) {
			let verIdsToClear: string[] = [];
			try {
				mutateWorkflowLedger(this.paths, (ledger, markDirty) => {
					const wf = ownWorkflow(ledger, taskId);
					if (!wf) return;
					const now = Date.now();
					if (result.aborted) {
						if (wf.baseSync?.conflictPending) {
							delete wf.baseSync;
							wf.updatedAt = now;
							markDirty();
						}
						return;
					}
					verIdsToClear = collectWorkflowVerificationIds(wf);
					const branch = result.fromBranch ?? record?.base ?? "HEAD";
					const commit = result.fromCommit ?? result.commit ?? "HEAD";
					if (result.conflictKept) {
						wf.baseSync = {
							branch,
							commit,
							at: now,
							afterRound: wf.round,
							conflictPending: true,
							...(result.conflicting?.length ? { conflicting: [...result.conflicting] } : {}),
						};
						wf.updatedAt = now;
						markDirty();
					} else if (result.ok && !result.alreadyUpToDate) {
						wf.baseSync = {
							branch,
							commit,
							at: now,
							afterRound: wf.round,
						};
						wf.updatedAt = now;
						markDirty();
					}
				});
			} catch (error) {
				this.options.onWarning?.(
					`Workflow ${taskId} baseSync metadata update skipped after sync: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			for (const vid of verIdsToClear) {
				clearTaskVerification(this.paths, vid);
			}
		}
		return result;
	}

	private async releaseWorktree(member: string, options?: { requireConfirmed?: boolean }): Promise<string | undefined> {
		return this.worktrees.releaseWorktree(member, options);
	}

	async bindMemberWorktree(member: string, record: WorktreeRecord): Promise<string | undefined> {
		return this.worktrees.bindMemberWorktree(member, record);
	}

	/** /** Make a manager resident in their permanent department worktree (idempotent); returns `{ bound: false }` for non-managers or when the department has no main branch yet. */
	async ensureHomeWorktree(member: string): Promise<{ bound: boolean; warning?: string }> {
		return this.worktrees.ensureHomeBinding(member, this.team);
	}

	/** /** Reconcile a member's permanent department worktree binding against the latest roster: bind when residency is due, release the old department lock and directory on resignation or transfer. */
	async reconcileHomeBinding(member: string): Promise<string | undefined> {
		try {
			this.reload();
		} catch {
			// // Disk read failure keeps the in-memory snapshot
		}
		const isActiveTaskWriter = [...this.worktrees.writers.values()].includes(member);
		const home = this.worktrees.homeWorktreeOf(member, this.team);
		const currentDir = this.worktrees.boundDirOf(member);
		if (home) {
			if (currentDir === home.path || isActiveTaskWriter) return undefined;
			return this.worktrees.bindMemberWorktree(member, home);
		}
		if (currentDir && !isActiveTaskWriter) {
			const isDeptOrSnapDir = this.worktrees
				.worktreeList()
				.some((wt) => (wt.kind === "department" || wt.kind === "snapshot") && wt.path === currentDir);
			if (isDeptOrSnapDir) return this.worktrees.releaseWorktree(member);
		}
		return undefined;
	}

	async releaseWorktreeHolders(taskId: string): Promise<string | undefined> {
		return this.worktrees.releaseWorktreeHolders(taskId);
	}

	/** Read-only roles (`explorer`/`reviewer`) never write to a merge target directory and must not block target merges. */
	private isReadOnlyResident(member: string): boolean {
		const role = this.team.members[member]?.role ?? this.reload().members[member]?.role;
		return role === "explorer" || role === "reviewer";
	}

	/** Unified member-activity predicate for worktree settlement/linear prechecks. */
	private isMemberActiveForSettlement(member: string): boolean {
		const st = this.tracker.get(member)?.state;
		if (st === "running" || st === "waiting" || st === "stuck") return true;
		for (const job of this.pending.values()) {
			if (job.target === member) return true;
		}
		return readTasks(this.paths).some((t) => t.target === member);
	}

	/**
	 *  * The unified safe entry for merge / drop (shared by boss tools, `/ordon worktree` and manager tools):
	 *  * run a read-only pre-check first, then release resident managers only for department main-branch worktrees, and rebind automatically on failure.
	 */
	async settleWorktree(
		taskId: string,
		action: "merge" | "drop",
		options: {
			force?: boolean;
			targetDir?: string;
			strategy?: WorktreeMergeStrategy;
			message?: string;
			keepWorktree?: boolean;
			commit?: string;
			requester?: string;
			wrapUpWaitMs?: number;
			skipTempSweep?: boolean;
			deferMergedRecord?: boolean;
			abortOnConflict?: boolean;
			snapshotVerification?: SnapshotMergeVerification;
			dropIgnored?: boolean;
		} = {},
	): Promise<{ ok: boolean; cleanupIncomplete?: boolean; conflictAborted?: boolean; message: string; messageZh?: string }> {
		const waitPromises: Promise<unknown>[] = [];
		const inFlight = this.taskPromises.get(taskId);
		if (inFlight) {
			const row = readTaskLedger(this.paths).get(taskId);
			if (row && (row.reportedDone === true || row.state === "pending_review")) {
				waitPromises.push(inFlight.catch(() => {}));
			}
		}
		try {
			const wf = ownWorkflow(readWorkflowLedgerStrict(this.paths), taskId);
			if (wf && wf.status !== "running") {
				const seen = new Set<string>();
				const pushStepId = (stepId: string | undefined): void => {
					if (!stepId || seen.has(stepId)) return;
					seen.add(stepId);
					const stepPromise = this.taskPromises.get(stepId);
					if (stepPromise) waitPromises.push(stepPromise.catch(() => {}));
				};
				for (const node of Object.values(wf.nodes)) {
					pushStepId(node.taskId);
					for (const hid of node.historyTaskIds ?? []) pushStepId(hid);
				}
				for (const d of wf.drainingTasks ?? []) pushStepId(d.taskId);
				for (const round of wf.roundsHistory ?? []) {
					for (const ns of round.nodeSummary) {
						pushStepId(ns.taskId);
						for (const hid of ns.historyTaskIds ?? []) pushStepId(hid);
					}
				}
			}
		} catch {
			// Best-effort workflow step wrap-up wait.
		}
		if (waitPromises.length > 0) {
			// The member already called `deliver` (or the workflow cancelled/blocked) while its turn is still finishing its
			// closing sentence and releasing the worktree lock (`releaseWorktree`). Wait briefly so an immediate
			// `finish_wf({ merge: true })` or `worktree(merge|drop)` succeeds in one shot.
			const waitMs = typeof options.wrapUpWaitMs === "number" && options.wrapUpWaitMs >= 0 ? options.wrapUpWaitMs : 15_000;
			if (waitMs > 0) {
				let timer: ReturnType<typeof setTimeout> | undefined;
				try {
					await Promise.race([
						Promise.all(waitPromises),
						new Promise<void>((resolve) => {
							timer = setTimeout(resolve, waitMs);
							timer.unref?.();
						}),
					]);
				} finally {
					if (timer) clearTimeout(timer);
				}
			}
		}
		const targetDir = action === "merge" ? options.targetDir : undefined;
		const strategy = action === "merge" ? options.strategy : undefined;
		const message = action === "merge" ? options.message : undefined;
		const keepWorktree = action === "merge" && options.keepWorktree === true;
		const commit = action === "merge" ? options.commit?.trim() || undefined : undefined;
		const force = action === "drop" && options.force === true;
		const isMemberActive = (member: string): boolean => this.isMemberActiveForSettlement(member);
		const snapshotLiveness = action === "drop" ? this.snapshotLiveness() : undefined;
		const out = await this.worktrees.settleWorktree(
			taskId,
			action,
			() =>
				action === "merge"
					? this.mergeWorktree(taskId, {
							...(targetDir ? { targetDir } : {}),
							...(strategy ? { strategy } : {}),
							...(message ? { message } : {}),
							...(keepWorktree ? { keepWorktree: true } : {}),
							...(commit ? { commit } : {}),
							...(options.deferMergedRecord ? { deferMergedRecord: true } : {}),
							...(options.abortOnConflict ? { abortOnConflict: true } : {}),
							...(options.snapshotVerification ? { snapshotVerification: options.snapshotVerification } : {}),
							...(options.dropIgnored ? { dropIgnored: true } : {}),
						})
					: this.discardWorktree(taskId, { force }),
			{
				...(force ? { force } : {}),
				...(targetDir ? { targetDir } : {}),
				...(strategy ? { strategy } : {}),
				...(keepWorktree ? { keepWorktree: true } : {}),
				...(commit ? { commit } : {}),
				...(this.mainWriterMember ? { mainWriter: this.mainWriterMember } : {}),
				...(options.requester ? { requester: options.requester } : {}),
				...(snapshotLiveness
					? { busySnapshotIds: snapshotLiveness.busy, workflowSnapshotIds: snapshotLiveness.workflow }
					: {}),
				isMemberActive,
				isReadOnlyResident: (member) => this.isReadOnlyResident(member),
				shouldRebind: (member, record) => {
					try {
						this.reload();
					} catch {
						// ignore
					}
					return this.worktrees.homeWorktreeOf(member, this.team)?.path === record.path;
				},
			},
		);
		if (out.ok && !options.skipTempSweep && !keepWorktree) {
			const releasedNotes = await this.retryDeferredTemporaryReleases(options.requester ?? "boss", false);
			if (releasedNotes.length > 0) {
				const suffix = `\n${releasedNotes.join("\n")}`;
				return {
					...out,
					message: `${out.message}${suffix}`,
					...(out.messageZh ? { messageZh: `${out.messageZh}${suffix}` } : {}),
				};
			}
		}
		return out;
	}

	inspectWorktree(
		taskId: string,
		options?: WorktreeShowOptions,
	): { ok: boolean; message: string; messageZh?: string; diff?: string; provenance?: DeliveryTreeProvenance } {
		const result = this.worktrees.inspectWorktree(taskId, options);
		if (!result.ok) return result;
		const wt = this.worktreeOf(taskId);
		if (!wt || isDepartmentWorktree(wt) || isSnapshotWorktree(wt) || !existsSync(wt.path)) return result;
		const ledger = readTaskVerification(this.paths, taskId);
		const stepTaskIds = this.workflowStepTaskIdsForVerification(taskId);
		const entries =
			stepTaskIds.length > 0
				? [...ledger.entries, ...stepTaskIds.flatMap((id) => readTaskVerification(this.paths, id).entries)]
				: ledger.entries;
		if (entries.length === 0) {
			return result;
		}
		const liveFp = computeWorktreeContentFingerprint(wt.path);
		const block = formatVerificationBlock({
			entries,
			...(liveFp ? { liveFingerprint: liveFp } : {}),
		});
		if (!block) return result;
		return {
			...result,
			message: `${result.message}\n\n${block}`,
			...(result.messageZh ? { messageZh: `${result.messageZh}\n\n${block}` } : {}),
		};
	}

	previewWorktreeIntegration(
		ids: readonly string[],
		options?: {
			targetDir?: string;
			strategy?: WorktreeMergeStrategy | "linear";
			units?: readonly string[];
			errors?: ReadonlyMap<string, string>;
		},
	): ReturnType<WorktreeCoordinator["previewIntegration"]> {
		return this.worktrees.previewIntegration(ids, options);
	}

	/**
	 * Snapshot worktree liveness derived from ONE workflow-ledger read: `busy` protects snapshots from prune/drop/eviction
	 * (running `bg_task`, running workflow node, or detached draining task), `workflow` is the workflow-held subset used for
	 * workflow-specific refusal wording, and `runningWorkflowIds` are non-terminal workflows with a running node.
	 *
	 * Fail-closed: when the ledger cannot be read (corrupt/unreadable), every snapshot worktree is treated as busy so
	 * prune/drop/eviction keep them until the ledger is readable again.
	 */
	private snapshotLiveness(): { busy: Set<string>; workflow: Set<string>; runningWorkflowIds?: Set<string> } {
		const workflow = new Set<string>();
		let runningWorkflowIds: Set<string> | undefined = new Set<string>();
		try {
			for (const wf of Object.values(readWorkflowLedgerStrict(this.paths).workflows)) {
				if (wf.status === "completed" || wf.status === "cancelled") continue;
				let runningNode = false;
				for (const node of Object.values(wf.nodes)) {
					if (node.state === "running") {
						runningNode = true;
						if (node.snapshotWorktreeId) workflow.add(node.snapshotWorktreeId);
						if (node.snapshotId) workflow.add(node.snapshotId);
					} else if (node.state === "waiting" && node.snapshotId) {
						workflow.add(node.snapshotId);
					}
				}
				if (runningNode) runningWorkflowIds.add(wf.id);
				for (const drain of wf.drainingTasks ?? []) {
					if (drain.snapshotWorktreeId) workflow.add(drain.snapshotWorktreeId);
				}
			}
		} catch {
			// Fail-closed: an unreadable workflow ledger must never pass an empty `runningWorkflowIds` set (which would
			// bypass `pruneWorktrees`'s own strict ledger guard) or let prune/drop/eviction delete a pinned snapshot.
			runningWorkflowIds = undefined;
			try {
				for (const wt of this.worktreeList()) {
					if (isSnapshotWorktree(wt)) workflow.add(wt.taskId);
				}
			} catch {
				// Even the worktree index is unreadable: callers fail on their own index reads/locks rather than deleting blind.
			}
		}
		const busy = new Set<string>(workflow);
		for (const task of this.bgTasks.allTasks()) {
			if (task.status !== "running" || !task.taskId) continue;
			const wt = this.worktreeOf(task.taskId);
			if (wt && isSnapshotWorktree(wt)) busy.add(wt.taskId);
		}
		return {
			busy,
			workflow,
			...(runningWorkflowIds ? { runningWorkflowIds } : {}),
		};
	}

	createIntegrationSnapshot(
		ids: readonly string[],
		options: {
			owner: string;
			department?: string;
			targetDir?: string;
			strategy?: WorktreeMergeStrategy | "linear";
			units?: readonly string[];
			errors?: ReadonlyMap<string, string>;
		},
	): ReturnType<WorktreeCoordinator["createIntegrationSnapshot"]> {
		const snapshotLiveness = this.snapshotLiveness();
		const res = this.worktrees.createIntegrationSnapshot(ids, {
			...options,
			busySnapshotIds: snapshotLiveness.busy,
			workflowSnapshotIds: snapshotLiveness.workflow,
		});
		if (res.ok) {
			incrementOpsCounters(this.paths, {
				snapshotsCreated: 1,
				...(res.evictedSnapshotId ? { snapshotsCleaned: 1 } : {}),
			});
		} else if (res.preview?.verdict === "conflict") {
			incrementOpsCounters(this.paths, { integrationConflicts: 1 });
		}
		return res;
	}

	listDepartmentDeliveryReports(
		options?: { ownerDepartment?: string; skipDependencyProbe?: boolean },
	): ReturnType<WorktreeCoordinator["listDepartmentDeliveryReports"]> {
		return this.worktrees.listDepartmentDeliveryReports(options);
	}

	prewarmDepartmentDeliveryReportsAsync(
		options?: { ownerDepartment?: string; skipDependencyProbe?: boolean; primeDirtyMemo?: boolean },
	): Promise<number> {
		return this.worktrees.prewarmDepartmentDeliveryReportsAsync(options);
	}

	prewarmDepartmentWorktreesAsync(
		ids?: readonly string[],
		options?: { skipDependencyProbe?: boolean; primeDirtyMemo?: boolean },
	): Promise<number> {
		return this.worktrees.prewarmDepartmentWorktreesAsync(ids, options);
	}

	async linearMergeDepartmentWorktree(
		taskId: string,
		options: {
			targetDir?: string;
			units?: readonly string[];
			mode?: "linear" | "squash";
			message?: string;
			keepWorktree?: boolean;
			requester?: string;
			snapshotVerification?: SnapshotMergeVerification;
		} = {},
	): Promise<{
		ok: boolean;
		landedUnits: Array<{ unitId: string; title: string; commit: string }>;
		heldBackUnits: string[];
		keepWorktree: boolean;
		baseHead?: string;
		resultTree?: string;
		message: string;
		messageZh?: string;
	}> {
		clearDepartmentInspectShortMemos();
		await this.prewarmDepartmentWorktreesAsync([taskId], { primeDirtyMemo: false });
		const res = await this.worktrees.linearMergeDepartmentWorktree(taskId, {
			...options,
			...(this.mainWriterMember ? { mainWriter: this.mainWriterMember } : {}),
			isMemberActive: (member) => this.isMemberActiveForSettlement(member),
			isReadOnlyResident: (member) => this.isReadOnlyResident(member),
		});
		if (!res.ok) {
			if (/conflict/i.test(res.message)) {
				incrementOpsCounters(this.paths, { integrationConflicts: 1 });
			}
			return {
				ok: false,
				landedUnits: res.landedUnits,
				heldBackUnits: res.heldBackUnits,
				keepWorktree: res.keepWorktree,
				message: res.message,
				messageZh: res.messageZh,
			};
		}
		if (res.targetDir && res.landedUnits.length > 0) {
			const tainted = this.bgTasks.markDirectoryMutated(res.targetDir, `linear merge ${taskId}`);
			if (tainted > 0) incrementOpsCounters(this.paths, { verificationsExpired: tainted });
		}
		// Only tear down the department worktree when the caller did NOT request keepWorktree, zero units were
		// held back, zero unlanded project diff remains against base, and no active residents/child worktrees exist.
		// Unified delivery provenance (`record.landings`) authorizes standard `drop` without any private bypass flag.
		if (!res.keepWorktree && res.heldBackUnits.length === 0 && res.diffEmptyAfterMerge && res.record) {
			try {
				const dropRes = await this.settleWorktree(taskId, "drop", {
					...(options.requester ? { requester: options.requester } : {}),
				});
				if (dropRes.ok) {
					this.options.onChange?.();
					return {
						ok: true,
						landedUnits: res.landedUnits,
						heldBackUnits: res.heldBackUnits,
						keepWorktree: false,
						...(res.baseHead ? { baseHead: res.baseHead } : {}),
						...(res.resultTree ? { resultTree: res.resultTree } : {}),
						message: `${res.message} Department worktree ${taskId} cleaned up.`,
						messageZh: `${res.messageZh} 部门工作树 ${taskId} 已清理。`,
					};
				}
			} catch {
				// Best-effort cleanup after linear commits already landed; keep worktree open safely.
			}
		} else if (res.keepWorktree && res.heldBackUnits.length === 0 && res.diffEmptyAfterMerge && res.record && res.targetDir) {
			// Standing department kept open with all units landed: safely realign the department branch baseline
			// to target HEAD when zero child worktrees and zero active residents exist (eliminates ghost ahead branches).
			try {
				const aligned = await this.worktrees.realignDepartmentWorktree(taskId, res.targetDir, {
					isMemberActive: (member) => this.isMemberActiveForSettlement(member),
				});
				if (aligned.ok && aligned.alignedTo) {
					const shortAligned = aligned.alignedTo.slice(0, 7);
					this.options.onChange?.();
					return {
						ok: true,
						landedUnits: res.landedUnits,
						heldBackUnits: res.heldBackUnits,
						keepWorktree: true,
						...(res.baseHead ? { baseHead: res.baseHead } : {}),
						...(res.resultTree ? { resultTree: res.resultTree } : {}),
						message: `${res.message} Realigned ${taskId} branch baseline to ${shortAligned} (0 ahead).`,
						messageZh: `${res.messageZh} 已将 ${taskId} 分支基线对齐到 ${shortAligned}（领先 0 个提交）。`,
					};
				}
			} catch {
				// Best-effort baseline alignment; landings provenance is already persisted.
			}
		}
		this.options.onChange?.();
		return {
			ok: true,
			landedUnits: res.landedUnits,
			heldBackUnits: res.heldBackUnits,
			keepWorktree: true,
			...(res.baseHead ? { baseHead: res.baseHead } : {}),
			...(res.resultTree ? { resultTree: res.resultTree } : {}),
			message: res.message,
			messageZh: res.messageZh,
		};
	}

	/**
	 * Atomically land a verified department integration snapshot (`snap-*`):
	 * validates liveness, zero baseline/source drift, and bit-for-bit final tree equality against
	 * `snapshotMeta.treeSha` (rolling back cleanly on any mismatch), then auto-cleans the consumed snapshot.
	 */
	async mergeDepartmentSnapshot(
		snapshotId: string,
		options: { targetDir?: string; message?: string; keepWorktree?: boolean; requester?: string } = {},
	): Promise<{
		ok: boolean;
		snapshotId: string;
		sourceId?: string;
		strategy?: "squash" | "no-ff" | "linear";
		baseHead?: string;
		resultTree?: string;
		commits?: number;
		landedUnits: Array<{ unitId: string; title: string; commit: string }>;
		heldBackUnits: string[];
		keepWorktree: boolean;
		snapshotCleaned?: boolean;
		provenance?: DeliveryTreeProvenance;
		message: string;
		messageZh?: string;
	}> {
		const liveness = this.snapshotLiveness();
		const plan = this.worktrees.resolveDepartmentSnapshotMergePlan(snapshotId, {
			busySnapshotIds: liveness.busy,
			workflowSnapshotIds: liveness.workflow,
		});
		if (!plan.ok) {
			return {
				ok: false,
				snapshotId,
				landedUnits: [],
				heldBackUnits: [],
				keepWorktree: true,
				message: plan.message,
				messageZh: plan.messageZh,
			};
		}

		const { deptRecord, mode, units, snapshotVerification } = plan;
		let mergeOk = false;
		let mergeMessage = "";
		let mergeMessageZh: string | undefined;
		let landedUnits: Array<{ unitId: string; title: string; commit: string }> = [];
		let heldBackUnits: string[] = [];
		let keepWorktree = options.keepWorktree === true;
		let commits = mode === "linear" ? 0 : 1;

		if (mode === "linear") {
			const res = await this.linearMergeDepartmentWorktree(deptRecord.taskId, {
				...(options.targetDir ? { targetDir: options.targetDir } : {}),
				...(units ? { units } : {}),
				...(options.keepWorktree === true ? { keepWorktree: true } : {}),
				...(options.requester ? { requester: options.requester } : {}),
				snapshotVerification,
			});
			mergeOk = res.ok;
			mergeMessage = res.message;
			mergeMessageZh = res.messageZh;
			landedUnits = res.landedUnits;
			heldBackUnits = res.heldBackUnits;
			keepWorktree = res.keepWorktree;
			commits = res.landedUnits.length;
		} else {
			const res = await this.settleWorktree(deptRecord.taskId, "merge", {
				force: false,
				strategy: mode,
				...(options.targetDir ? { targetDir: options.targetDir } : {}),
				...(options.message?.trim() ? { message: options.message.trim() } : {}),
				...(options.keepWorktree === true ? { keepWorktree: true } : {}),
				...(options.requester ? { requester: options.requester } : {}),
				snapshotVerification,
			});
			mergeOk = res.ok;
			mergeMessage = res.message;
			mergeMessageZh = res.messageZh;
			keepWorktree = options.keepWorktree === true || Boolean(this.worktreeOf(deptRecord.taskId));
		}

		if (!mergeOk) {
			return {
				ok: false,
				snapshotId,
				sourceId: deptRecord.taskId,
				strategy: mode,
				baseHead: snapshotVerification.expectedBaseCommit,
				resultTree: snapshotVerification.expectedFinalTreeSha,
				landedUnits,
				heldBackUnits,
				keepWorktree,
				message: mergeMessage,
				...(mergeMessageZh ? { messageZh: mergeMessageZh } : {}),
			};
		}

		let snapshotCleaned = false;
		let snapCleanupNoteEn = "";
		let snapCleanupNoteZh = "";
		try {
			const dropSnap = await this.settleWorktree(snapshotId, "drop", {
				force: true,
				skipTempSweep: true,
				...(options.requester ? { requester: options.requester } : {}),
			});
			snapshotCleaned = dropSnap.ok;
			if (dropSnap.ok) {
				snapCleanupNoteEn = ` Verified snapshot ${snapshotId} (tree ${snapshotVerification.expectedFinalTreeSha.slice(0, 12)}) matched and cleaned up.`;
				snapCleanupNoteZh = ` 已核验快照 ${snapshotId}（tree ${snapshotVerification.expectedFinalTreeSha.slice(0, 12)}）一致并自动清理。`;
			} else {
				snapCleanupNoteEn = ` Verified snapshot ${snapshotId} (tree ${snapshotVerification.expectedFinalTreeSha.slice(0, 12)}) matched; snapshot cleanup note: ${dropSnap.message}`;
				snapCleanupNoteZh = ` 已核验快照 ${snapshotId}（tree ${snapshotVerification.expectedFinalTreeSha.slice(0, 12)}）一致；快照清理提示：${dropSnap.messageZh ?? dropSnap.message}`;
			}
		} catch {
			snapCleanupNoteEn = ` Verified snapshot ${snapshotId} (tree ${snapshotVerification.expectedFinalTreeSha.slice(0, 12)}) matched; clean it up later with worktree({ action: "drop", id: "${snapshotId}" }).`;
			snapCleanupNoteZh = ` 已核验快照 ${snapshotId}（tree ${snapshotVerification.expectedFinalTreeSha.slice(0, 12)}）一致；请稍后通过 worktree({ action: "drop", id: "${snapshotId}" }) 清理。`;
		}

		const sourceRevision = snapshotVerification.expectedUnitShas?.length
			? snapshotVerification.expectedUnitShas.map((u) => `${u.unitId}@${u.sha.slice(0, 8)}`).join(", ")
			: snapshotVerification.expectedSourceCommit
				? `${deptRecord.taskId}@${snapshotVerification.expectedSourceCommit.slice(0, 8)}`
				: deptRecord.taskId;
		const provenance = resolveDeliveryTreeProvenance({
			ordonRoot: this.paths.root,
			resultTree: snapshotVerification.expectedFinalTreeSha,
			baseRevision: `${deptRecord.base}@${snapshotVerification.expectedBaseCommit.slice(0, 8)}`,
			sourceRevision,
			subjectIds: [snapshotId, deptRecord.taskId, ...(units ?? [])],
		});
		const provNote = `\n${formatDeliveryTreeProvenanceLines(provenance).join("\n")}`;

		return {
			ok: true,
			snapshotId,
			sourceId: deptRecord.taskId,
			strategy: mode,
			baseHead: snapshotVerification.expectedBaseCommit,
			resultTree: snapshotVerification.expectedFinalTreeSha,
			commits,
			landedUnits,
			heldBackUnits,
			keepWorktree,
			snapshotCleaned,
			provenance,
			message: `${mergeMessage}${snapCleanupNoteEn}${provNote}`,
			...(mergeMessageZh ? { messageZh: `${mergeMessageZh}${snapCleanupNoteZh}${provNote}` } : {}),
		};
	}

	private workflowStepTaskIdsForVerification(wfId: string): string[] {
		const ids: string[] = [];
		const seen = new Set<string>();
		const add = (id: string | undefined): void => {
			if (!id || seen.has(id)) return;
			seen.add(id);
			ids.push(id);
		};
		try {
			const wf = ownWorkflow(readWorkflowLedgerStrict(this.paths), wfId);
			if (!wf) return ids;
			for (const node of Object.values(wf.nodes)) {
				add(node.taskId);
				for (const id of node.historyTaskIds ?? []) add(id);
			}
			for (const round of wf.roundsHistory ?? []) {
				for (const node of round.nodeSummary) {
					add(node.taskId);
					for (const id of node.historyTaskIds ?? []) add(id);
				}
			}
		} catch {
			// Best-effort: fall back to the worktree-id ledger.
		}
		return ids;
	}

	private defaultMergeCommitMessage(taskId: string, record: WorktreeRecord | undefined): string | undefined {
		if (record?.kind === "department" && record.department) {
			return `ordon(${record.department}): merge the "${record.department}" department result (${taskId})`;
		}
		this.tasks.reloadAssignedTasks();
		const live = this.assignedTasks.get(taskId);
		if (live) {
			const title = deriveTaskTitle(live.title, live.text);
			if (title) {
				return /^(?:feat|fix|refactor|docs|test|chore|perf|ci|build)\b/i.test(title)
					? `${title} (${taskId})`
					: `ordon: ${title} (${taskId})`;
			}
		}
		try {
			// Full history: an archived task merged long after closeout must keep its title in the default commit subject.
			const hist = lookupTaskHistoryById(this.paths, taskId, true);
			if (hist) {
				const title = deriveTaskTitle(hist.title, hist.text);
				if (title) {
					return /^(?:feat|fix|refactor|docs|test|chore|perf|ci|build)\b/i.test(title)
						? `${title} (${taskId})`
						: `ordon: ${title} (${taskId})`;
				}
			}
		} catch {
			// // On failure to read history, fall back to the underlying default commit subject.
		}
		return undefined;
	}

	mergeWorktree(
		taskId: string,
		options?: {
			targetDir?: string;
			strategy?: WorktreeMergeStrategy;
			message?: string;
			keepWorktree?: boolean;
			commit?: string;
			deferMergedRecord?: boolean;
			abortOnConflict?: boolean;
			snapshotVerification?: SnapshotMergeVerification;
			dropIgnored?: boolean;
		},
	): { ok: boolean; cleanupIncomplete?: boolean; conflictAborted?: boolean; message: string; messageZh?: string } {
		const record = this.worktrees.worktreeOf(taskId);
		if (!record) return { ok: false, message: `Task ${taskId} has no isolated checkout`, messageZh: `任务 ${taskId} 没有隔离 checkout` };
		// // Target detection must come from the same source as the actual merge: when an old record's `parentPath` points at a root alias (duplicate separators, symlink) it is still a root target,
		// // so neither the default commit subject nor the map.md refresh may be skipped; nested squash is also rejected before any git/directory change.
		const resolved = resolveMergeTarget(record, {
			...(options?.targetDir ? { targetDir: options.targetDir } : {}),
			...(options?.strategy ? { strategy: options.strategy } : {}),
		});
		// Keep `resolveMergeTarget`'s Chinese original: dropping it here is what degraded the Chinese command path to English.
		if (!resolved.ok) return { ok: false, message: resolved.reason, messageZh: resolved.reasonZh };
		const mergesIntoRoot = !resolved.plan.isNested;
		const resolvedMessage =
			options?.message?.trim() || (mergesIntoRoot ? this.defaultMergeCommitMessage(taskId, record) : undefined);
		const result = this.worktrees.mergeWorktree(taskId, {
			mainWriter: this.mainWriterMember,
			...(options?.targetDir ? { targetDir: options.targetDir } : {}),
			...(options?.strategy ? { strategy: options.strategy } : {}),
			...(resolvedMessage ? { message: resolvedMessage } : {}),
			...(options?.keepWorktree ? { keepWorktree: true } : {}),
			...(options?.commit?.trim() ? { commit: options.commit.trim() } : {}),
			...(options?.abortOnConflict ? { abortOnConflict: true } : {}),
			...(options?.snapshotVerification ? { snapshotVerification: options.snapshotVerification } : {}),
			...(options?.dropIgnored ? { dropIgnored: true } : {}),
		});
		if (result.ok) {
			const tainted = this.bgTasks.markDirectoryMutated(resolved.plan.targetDir, `merged ${taskId}`);
			if (tainted > 0) incrementOpsCounters(this.paths, { verificationsExpired: tainted });
			// // The merge target may be the root repo or a nested department worktree: refresh the map by the directory actually merged into,
			// // so new files on department main branches do not stay out of the repo map skeleton forever because only the root repo is refreshed.
			try {
				writeRepoSkeleton(this.paths, resolved.plan.targetDir);
			} catch {
				// ignore
			}
			if (!options?.deferMergedRecord) {
				if (!isDepartmentWorktree(record) && !isSnapshotWorktree(record) && !isScratchWorktree(record)) {
					this.tasks.recordTaskWorktreeMerged(taskId, Date.now(), result.cleanupIncomplete ? { cleanupIncomplete: true } : {});
				}
				if (!this.closing) {
					this.onWorkflowTaskSettled(taskId, "done");
				}
			}
		} else if (pendingGitState(resolved.plan.targetDir) || /conflict/i.test(result.message)) {
			// A merge conflict still mutates the target checkout with conflict markers; mark any running bg_task tainted.
			const tainted = pendingGitState(resolved.plan.targetDir)
				? this.bgTasks.markDirectoryMutated(resolved.plan.targetDir, `merge conflict ${taskId}`)
				: 0;
			incrementOpsCounters(this.paths, {
				integrationConflicts: 1,
				...(tainted > 0 ? { verificationsExpired: tainted } : {}),
			});
		}
		return result;
	}

	discardWorktree(
		taskId: string,
		options?: { force?: boolean },
	): { ok: boolean; message: string; messageZh?: string } {
		const prior = this.worktrees.worktreeOf(taskId);
		const wasSnapshot = Boolean(prior && isSnapshotWorktree(prior));
		const result = this.worktrees.discardWorktree(taskId, options);
		if (result.ok) {
			if (wasSnapshot) {
				incrementOpsCounters(this.paths, { snapshotsCleaned: 1 });
			}
			this.tasks.recordTaskWorktreeDroppedUnmerged(taskId);
			if (!this.closing) {
				this.onWorkflowTaskSettled(taskId, "done");
			}
		}
		return result;
	}

	discardAllWorktrees(options?: { force?: boolean }): {
		ok: boolean;
		dropped: number;
		failed: string[];
		/** The pre-migration Chinese original of `failed` (the model side takes only `failed`). */
		failedZh?: string[];
		message: string;
		messageZh?: string;
	} {
		const result = this.worktrees.discardAllWorktrees(options);
		for (const taskId of result.droppedIds) {
			this.tasks.recordTaskWorktreeDroppedUnmerged(taskId);
			if (!this.closing) {
				this.onWorkflowTaskSettled(taskId, "done");
			}
		}
		return {
			ok: result.ok,
			dropped: result.dropped,
			failed: result.failed,
			// Both bilingual halves come straight from the coordinator: dropping them made the Chinese cleanup receipt fall back to English.
			...(result.failedZh ? { failedZh: result.failedZh } : {}),
			message: result.message,
			...(result.messageZh ? { messageZh: result.messageZh } : {}),
		};
	}

	async settleAllWorktrees(
		options?: { force?: boolean },
	): Promise<{ ok: boolean; dropped: number; failed: string[]; failedZh?: string[]; message: string; messageZh?: string }> {
		const force = options?.force === true;
		const result = await this.worktrees.settleAllWorktrees(
			(taskId) => this.settleWorktree(taskId, "drop", { force }),
			options,
		);
		return {
			ok: result.ok,
			dropped: result.dropped,
			failed: result.failed,
			...(result.failedZh ? { failedZh: result.failedZh } : {}),
			message: result.message,
			...(result.messageZh ? { messageZh: result.messageZh } : {}),
		};
	}

	resolveWorktreeDepartment(record: WorktreeRecord): string | undefined {
		this.reload();
		this.tasks.reloadAssignedTasks();
		return this.worktrees.resolveWorktreeDepartment(record, this.team, this.taskStore);
	}

	pruneWorktrees(options?: Parameters<WorktreeCoordinator["pruneWorktrees"]>[0]): ReturnType<WorktreeCoordinator["pruneWorktrees"]> {
		const hasCustomBusy = options?.busySnapshotIds !== undefined;
		const snapshotLiveness = hasCustomBusy ? undefined : this.snapshotLiveness();
		const result = this.worktrees.pruneWorktrees({
			...options,
			busySnapshotIds: options?.busySnapshotIds ?? snapshotLiveness!.busy,
			workflowSnapshotIds: options?.workflowSnapshotIds ?? (hasCustomBusy ? new Set<string>() : snapshotLiveness!.workflow),
			...(options?.runningWorkflowIds === undefined && snapshotLiveness?.runningWorkflowIds !== undefined
				? { runningWorkflowIds: snapshotLiveness.runningWorkflowIds }
				: {}),
		});
		if (!result.dryRun) {
			let prunedSnapshots = 0;
			for (const taskId of result.prunedIds) {
				if (taskId.startsWith("snap-")) prunedSnapshots += 1;
				if (!this.closing) {
					this.onWorkflowTaskSettled(taskId, "done");
				}
			}
			if (prunedSnapshots > 0) {
				incrementOpsCounters(this.paths, { snapshotsCleaned: prunedSnapshots });
			}
		}
		return result;
	}

	private assertOpen(target: string): void {
		if (this.closing) throw new Error("ordon is clearing (/ordon clear in progress) and no longer accepts new tasks");
		if (this.stopped) throw new Error("ordon is shut down and no longer accepts new tasks");
		if (this.stoppingMembers.has(target)) throw new Error(`${target} is being stopped and no longer accepts new tasks`);
	}

	codenameOf(name: string): string {
		const member = this.team.members[name];
		return member?.codename?.trim() || name;
	}

	writeNotes(name: string, content: string, wfId?: string): string {
		return this.boards.writeNotes(name, content, wfId);
	}

	/** Prepend a numbered handover note (`1. ...`, newest first, bounded to 4,000 chars) to a member's project notes or a live workflow/task's notes. */
	prependNotes(name: string, text: string, authorLabel = "boss", wfId?: string): string {
		return this.boards.prependNotes(name, text, authorLabel, wfId);
	}

	/** Read handover notes (optional context). A missing file or a read failure returns `undefined`. */
	readNotes(name: string): string | undefined {
		return this.boards.readNotes(name);
	}

	// // ---- Usage and metrics (delegated to UsageAccountant) ----

	/** Resolve the model and thinking level a member actually uses (member-specific -> role/manager level -> boss's current default). */
	resolvedModelOf(member: Member): { model?: string; thinkingLevel?: ThinkingLevel } {
		return resolveMemberModelConfig(member, this.config, this.defaultModel, this.team);
	}

	/** Read the persisted cumulative active time and latest timestamp of the foreground boss. */
	bossTiming(): { totalActiveMs: number; lastEventAt?: number } {
		return this.usage.bossTiming();
	}

	/** Persist the foreground boss's cumulative active time and latest timestamp to team.json. */
	persistBossTiming(input: { totalActiveMs?: number; lastEventAt?: number }): void {
		this.usage.persistBossTiming(input);
	}

	/** Sync and persist the foreground boss's cumulative usage and cost (accumulated across reload / pause / new sessions, never double-counted). */
	syncBossUsage(
		sessionId: string | undefined,
		sessionStats: { usage: MemberUsage; cost: number } | undefined,
		options?: { throwOnBusy?: boolean },
	): { usage: MemberUsage; cost: number } | undefined {
		return this.usage.syncBossUsage(sessionId, sessionStats, options);
	}

	costReport(): CostReportRow[] {
		return this.usage.costReport();
	}

	costRoster(): ActivityRosterEntry[] {
		return this.usage.costRoster();
	}

	taskMetrics(): TaskMetricRecord[] {
		return this.usage.taskMetrics();
	}

	flushPendingBossMetrics(finishedAt?: number): boolean {
		return this.tasks.flushPendingBossMetrics(finishedAt);
	}

	usageOf(member: string): { usage: MemberUsage; cost: MemberCost } {
		return this.usage.usageOf(member);
	}

	// // ---- Draft gates, focus switching, blackboard and UI snapshots ----

	allowsReadOnlyCommand(command: string): boolean {
		return isReadOnlyCommand(command);
	}

	shellGate(command: string | undefined, sandbox = sandboxAvailable(this.cwd)): { allow: boolean; argv?: string[] } {
		if (!command?.trim()) return { allow: false };
		if (sandbox) {
			const argv = sandboxCommand(command, this.cwd, {
				projectRoot: this.cwd,
				cacheKey: "boss",
				teamName: this.paths.teamName,
			});
			if (argv) return { allow: true, argv };
		}
		if (isReadOnlyCommand(command)) return { allow: true };
		return { allow: false };
	}

	get sandboxed(): boolean {
		return this.config.readonlySandbox !== false && sandboxAvailable(this.cwd);
	}

	canEditFiles(): boolean {
		return this.blockedFromEditing() === undefined;
	}

	shouldWarnSelfEdit(): boolean {
		return this.blockedFromEditing() === undefined && this.assignedTasksOf("boss").length === 0;
	}

	noteSelfEdit(tool: string, path?: string): void {
		this.planState.noteSelfEdit(tool, path);
		// // Boss writing to disk directly does not go through a task contract change; keep the skeleton fresh, but only when this path can really change it (the post-write tool_result refresh covers new files).
		this.refreshRepoMap(path);
	}

	/** Refresh the repository skeleton against the current project root; called from the self-edit hooks and by tests. `hintPath` lets the dirty check skip the full rebuild when a write/edit cannot change the map. */
	refreshRepoMap(hintPath?: string): void {
		try {
			refreshRepoSkeleton(this.paths, this.paths.projectRoot, { hintPath });
		} catch {
			// ignore
		}
	}

	recentSelfEdit(): { tool: string; path?: string } | undefined {
		return this.planState.recentSelfEdit();
	}

	get selfEdits(): number {
		return this.planState.selfEditCount;
	}

	setTask(task: string | undefined): void {
		if (task?.trim()) {
			writeRepoSkeleton(this.paths);
			clearFacts(this.paths);
		}
		const next = task?.trim() ? task.trim() : undefined;
		this.planState.task = next;
		this.planState.finished = false;
		this.options.onChange?.();
	}

	async sayFocused(text: string): Promise<TalkResult> {
		const target = this.target;
		if (!target) throw new Error("focus target is boss; sayFocused must not be used");
		if (!hasVisibleText(text)) throw new Error("task text cannot be empty");
		const status = this.tracker.get(target);
		const taskId = status?.taskId;
		if (status?.state === "waiting" && taskId && this.pending.get(taskId)?.target === target) {
			this.assertOpen(target);
			this.emitViz({
				kind: "message",
				from: "user",
				fromLabel: "you",
				to: target,
				toLabel: this.codenameOf(target),
				messageKind: "user",
				taskId,
				summary: text,
			});
			await this.pool.insert(target, messageFrom("user", text), undefined, "steer");
			const targetMember = this.team.members[target];
			const targetGen = targetMember?.generation ?? 1;
			return {
				taskId,
				target,
				reply: "",
				reportPath:
					this.assignedTasks.get(taskId)?.reportPath ??
					reportFile(this.paths, taskId, target, targetGen, targetMember?.sessionFile),
			};
		}
		return this.talk(target, text, false, undefined, "user");
	}

	get focus(): string | undefined {
		if (this.target) {
			// Rendering/input routing reads `focus` outside `reload()`, so pick up roster changes written by another foreground
			// before returning it. A transiently unreadable roster keeps the last known focus here; `canTakeUserInput()` fails closed.
			try {
				this.syncRosterFromDisk();
			} catch {
				// Leave the stored focus untouched; callers that need hard availability still reload and fail closed.
			}
		}
		return this.target;
	}

	focusOn(name: string | undefined): { ok: true; who: string } | { ok: false; message: string; messageZh?: string } {
		const want = name?.trim();
		if (!want || want === "boss") {
			this.target = undefined;
			this.targetGeneration = undefined;
			this.options.onChange?.();
			return { ok: true, who: "boss" };
		}
		this.reload();
		const result = this.memberTarget(want, "switch");
		if ("message" in result) return { ok: false, message: result.message, ...(result.messageZh ? { messageZh: result.messageZh } : {}) };
		this.target = result.member.name;
		this.targetGeneration = result.member.generation ?? 1;
		this.options.onChange?.();
		return { ok: true, who: result.member.codename };
	}

	private memberTarget(
		want: string,
		command: "switch" | "stop" | "compact",
	): { member: Member } | { message: string; messageZh?: string } {
		const byName = this.team.members[want];
		if (byName) return { member: byName };
		const byCodename = Object.values(this.team.members).filter((member) => member.codename === want);
		if (byCodename.length > 1) {
			const names = byCodename.map((member) => member.name).join(", ");
			return {
				message: `Codename "${want}" is used by ${byCodename.length} member(s) (${names}); please use the internal name, e.g. /ordon ${command} ${byCodename[0]?.name}`,
				messageZh: `代号「${want}」被 ${byCodename.length} 名成员使用（${names}）；请改用内部名，例如 /ordon ${command} ${byCodename[0]?.name}`,
			};
		}
		const [member] = byCodename;
		if (member) return { member };
		const known = Object.keys(this.team.members).join(", ") || "(none)";
		return { message: `No such member: ${want} (existing: ${known})`, messageZh: `没有这个成员：${want}（现有：${known}）` };
	}

	blockedByDraft(): string | undefined {
		return this.firstBatchBlock();
	}

	hireBlock(): string | undefined {
		return this.pendingHireBlock();
	}

	private pendingHireBlock(): string | undefined {
		const pending = this.pendingApproval();
		if (pending) {
			const who = pending.members.map((m) => (m.codename ? `${m.name} (${m.codename})` : m.name)).join(", ");
			return `An employment request is already pending approval (${pending.id}: ${who}); wait for the user to handle it in the approval dialog and do not submit again.`;
		}
		return undefined;
	}

	firstBatchBlock(): string | undefined {
		if (Object.keys(this.team.members).length === 0) this.reload();
		if (Object.keys(this.team.members).length > 0) return undefined;
		const request = this.pendingApproval();
		if (request) return firstBatchNotice();
		return 'The team is still empty: create a workflow with create_wf({ target: "boss", goal: "..." }), then recruit your initial team via hire (hires within maxTeamSize join directly); edit files or dispatch work to members only after members have joined.';
	}

	blockedFromEditing(): string | undefined {
		const reason = this.firstBatchBlock();
		if (!reason) return undefined;
		return `${reason}\n\nAlso **do not edit files** this turn. ${READ_ONLY_HINT}`;
	}

	/** /** Restore the Boss root task's personal execution-plan snapshot from a session branch entry (supports `/tree` rollback). */
	restoreBossBranchPlan(
		entry: { taskId?: string; task?: string; cleared?: boolean; bossPlan?: TaskPlanSnapshot | null } | undefined,
	): void {
		const cleared = !entry || entry.cleared === true || entry.task === undefined;
		// No matching branch snapshot or an explicit clear resets the task title instead of retaining the previous branch's currentTask.
		this.planState.task = cleared ? undefined : entry.task;
		if (entry && entry.taskId && entry.bossPlan !== undefined) {
			this.tasks.reloadAssignedTasks();
			const existing = this.assignedTasks.get(entry.taskId);
			if (existing && existing.target === "boss") {
				this.tasks.mutateAssignedTasks((tasks, markDirty) => {
					const rec = tasks.get(entry.taskId!);
					if (!rec || rec.target !== "boss") return;
					if (entry.bossPlan === null || entry.bossPlan === undefined || entry.bossPlan.steps.length === 0) {
						if (rec.plan) {
							delete rec.plan;
							markDirty();
						}
					} else {
						rec.plan = structuredClone(entry.bossPlan);
						// Every real plan write advances the per-row write identity, this restore included: otherwise a restored boss checklist
						// identical to an older round could still pass the rework snapshot comparison.
						stampPlanEpoch(rec);
						markDirty();
					}
				});
			}
		} else if (cleared) {
			// No matching snapshot or an explicit clear also drops the previous branch's plan instead of leaving it beside the reset title.
			this.tasks.reloadAssignedTasks();
			const targetId = (entry?.cleared || entry?.task === undefined ? entry?.taskId : undefined) ?? this.bossCurrentRecord()?.taskId;
			const existing = targetId ? this.assignedTasks.get(targetId) : undefined;
			if (targetId && existing?.target === "boss" && existing.plan) {
				this.tasks.mutateAssignedTasks((tasks, markDirty) => {
					const rec = tasks.get(targetId);
					if (!rec || rec.target !== "boss" || !rec.plan) return;
					delete rec.plan;
					markDirty();
				});
			}
		}
		this.options.onChange?.();
	}

	/**
	 *  * The root task `[TASKS] Current` points at: the first active one in ledger order, falling back to the first unclosed one when there is no active.
	 *
 *
	 *  * The UI cursor, the `currentTask` title, the TUI main plan and where `plan` lands when taskId is omitted all read from here — picking
	 *  * separately would reproduce the on-screen disagreement "Current is A while the step tree is B's".
	 */
	private bossCurrentRecord(): AssignedTaskRecord | undefined {
		this.tasks.reloadAssignedTasks();
		const own = this.assignedTasksOf("boss");
		return own.find((r) => r.state === "active") ?? own[0];
	}

	get currentTask(): string | undefined {
		const bossActive = this.bossCurrentRecord();
		return (bossActive ? resolveTaskGoal(bossActive) : undefined) ?? this.planState.task;
	}

	/** /** Return the execution-plan snapshot of Boss's current main root task (read by the status bar and views); only Current counts, steps of other root tickets are never borrowed. */
	bossActivePlan(): { taskId: string; plan: TaskPlanSnapshot } | undefined {
		const bossTask = this.bossCurrentRecord();
		return bossTask?.plan ? { taskId: bossTask.taskId, plan: bossTask.plan } : undefined;
	}

	ordonState(): OrdonState | undefined {
		this.tasks.reloadAssignedTasks();
		const tasksReadFault = this.taskStore.readFault !== undefined;
		const ledgerLoadedOnce = this.taskStore.hasLoadedLedger;
		const pendingReview = new Map<string, string[]>();
		for (const rec of this.assignedTasks.values()) {
			if (rec.target === "boss" || rec.state !== "pending_review") continue;
			const list = pendingReview.get(rec.target) ?? [];
			list.push(rec.taskId);
			pendingReview.set(rec.target, list);
		}
		const bossRecords = this.assignedTasksOf("boss");
		const bossTasks: MemberTaskEntry[] = bossRecords.map((rec) => ({
			taskId: rec.taskId,
			assigner: rec.assigner,
			assignerLabel: rec.assignerLabel,
			...(rec.title ? { title: rec.title } : {}),
			text: rec.text,
			...(rec.goal ? { goal: rec.goal } : {}),
			state: rec.state,
			...(rec.taskFile ? { taskFile: rec.taskFile } : {}),
			...(rec.plan ? { plan: rec.plan } : {}),
		}));
		const bossWorkflowBoards = this.boards.collectBossWorkflowBoards(bossRecords);
		return this.planState.buildState({
			spanConfig: this.config,
			team: this.team,
			statuses: this.tracker.all(),
			paths: this.paths,
			board: this.readBoard(),
			...(bossWorkflowBoards.length > 0 ? { workflowBoards: bossWorkflowBoards } : {}),
			bossTasks,
			tasksReadFault,
			ledgerLoadedOnce,
			tasks: new Map([...this.pending].map(([id, job]) => [id, job.text])),
			pendingReview,
			lastRequest: this.lastRequest,
			revisionCount: this.tracker.revisionCount,
			externalRevision: this.bossExternalRevision,
			...(this.pause.isPaused
				? {
					paused: true,
					pausedTasks: this.pause.pausedTasks.length,
					pausedMembers: this.pause.pausedMemberNames().length,
					...(this.pause.pauseReason ? { pausedReason: this.pause.pauseReason } : {}),
				}
				: {}),
		});
	}

	get stateDirty(): boolean {
		return this.planState.isDirty(this.tracker.revisionCount);
	}

	finish(): void {
		this.planState.finish();
	}

	get isFinished(): boolean {
		return this.planState.finished;
	}

	readBoard(): string {
		return this.boards.readBoard();
	}

	writeBoard(content: string): string {
		this.clearAllMemberRpcShapeReplies();
		return this.boards.writeBoard(content);
	}

	readDepartmentBoard(department: string): string {
		return this.boards.readDepartmentBoard(department);
	}

	writeDepartmentBoard(department: string, content: string): string {
		this.clearAllMemberRpcShapeReplies();
		return this.boards.writeDepartmentBoard(department, content);
	}

	readWorkflowBoard(wfId: string, actor = "boss"): WorkflowBoardReadResult {
		return this.boards.readWorkflowBoard(wfId, actor);
	}

	mutateWorkflowBoard(
		wfId: string,
		mutation: BoardMutationInput,
		actor = "boss",
	): WorkflowBoardWriteResult {
		this.clearAllMemberRpcShapeReplies();
		return this.boards.mutateWorkflowBoard(wfId, mutation, actor);
	}

	pendingTaskSummaries(): Map<string, { target: string; text: string; assigner?: string }> {
		this.tasks.reloadAssignedTasks();
		const out = new Map<string, { target: string; text: string; assigner?: string }>();
		for (const [taskId, rec] of this.assignedTasks) {
			out.set(taskId, {
				target: rec.target,
				text: rec.text,
				...(rec.assigner && rec.assigner !== "boss" ? { assigner: rec.assigner } : {}),
			});
		}
		for (const [taskId, job] of this.pending) {
			if (out.has(taskId)) continue;
			out.set(taskId, {
				target: job.target,
				text: job.text,
				...(job.assigner ? { assigner: job.assigner } : {}),
			});
		}
		return out;
	}

	/**
	 *  * Return the details of all unclosed in-flight/awaiting-review tasks (persisted in `tasks.json`, viewable across restarts).
	 *  * View construction may pass the worktree branch mapping already read in this frame, avoiding a second worktree index scan in the same frame;
	 *  * when not passed it still reads on its own, preserving the current behaviour of other callers.
	 */
	inFlightTasks(worktreeBranches?: ReadonlyMap<string, string>): InFlightTaskRecord[] {
		this.tasks.reloadAssignedTasks();
		const worktreeMap = worktreeBranches ?? new Map(this.worktreeList().map((rec) => [rec.taskId, rec.branch]));
		const resolveAssignerLabel = (assigner: string, fallback?: string): string => {
			if (assigner === "boss") return "boss";
			if (assigner === "user") return "user";
			if (this.team.members[assigner]) return this.codenameOf(assigner);
			return fallback || assigner;
		};
		const out: InFlightTaskRecord[] = [];
		const seen = new Set<string>();
		for (const [taskId, rec] of this.assignedTasks) {
			seen.add(taskId);
			const job = this.pending.get(taskId);
			const assigner = rec.assigner || "boss";
			const targetLabel = this.team.members[rec.target] ? this.codenameOf(rec.target) : rec.target;
			const worktreeBranch = rec.worktreeBranch ?? worktreeMap.get(taskId);
			const startedAt = rec.startedAt ?? job?.started?.at ?? rec.run?.started?.at;
			out.push({
				taskId,
				assigner,
				assignerLabel: resolveAssignerLabel(assigner, rec.assignerLabel),
				target: rec.target,
				targetLabel,
				department: this.team.members[rec.target]?.department ?? rec.assignerDepartment ?? "",
				...(rec.assignerDepartment ? { assignerDepartment: rec.assignerDepartment } : {}),
				state: rec.state,
				...(rec.title ? { title: rec.title } : {}),
				...(rec.parentTaskId ? { parentTaskId: rec.parentTaskId } : {}),
				...(rec.rootTaskId ? { rootTaskId: rec.rootTaskId } : {}),
				...(rec.dependsOn?.length ? { dependsOn: rec.dependsOn } : {}),
				text: rec.text,
				createdAt: rec.createdAt,
				...(rec.dependenciesSatisfiedAt !== undefined ? { dependenciesSatisfiedAt: rec.dependenciesSatisfiedAt } : {}),
				...(startedAt !== undefined ? { startedAt } : {}),
				...(rec.deliveredAt !== undefined ? { deliveredAt: rec.deliveredAt } : {}),
				...(worktreeBranch ? { worktreeBranch } : {}),
				...(rec.reportPath ? { reportPath: rec.reportPath } : {}),
				...(rec.deliverableVersion !== undefined ? { deliverableVersion: rec.deliverableVersion } : {}),
				...(rec.deliverablePath ? { deliverablePath: rec.deliverablePath } : {}),
				...(rec.reportedDone ? { reportedDone: true } : {}),
				...(rec.lastReportText ? { lastReportText: rec.lastReportText } : {}),
				...(rec.plan ? { plan: rec.plan } : {}),
				...(rec.pool ? { poolName: rec.pool } : {}),
				...(rec.waitingPool ? { waitingPool: true } : {}),
				...(rec.waitingDependency ? { waitingDependency: true } : {}),
				...(rec.workflowId ? { workflowId: rec.workflowId } : {}),
			});
		}
		for (const [taskId, job] of this.pending) {
			if (seen.has(taskId)) continue;
			const assigner = job.assigner ?? (job.sender === "user" ? "user" : "boss");
			const targetLabel = this.team.members[job.target] ? this.codenameOf(job.target) : job.target;
			const worktreeBranch = worktreeMap.get(taskId);
			const startedAt = job.started?.at;
			out.push({
				taskId,
				assigner,
				assignerLabel: resolveAssignerLabel(assigner, job.sender),
				target: job.target,
				targetLabel,
				department: this.team.members[job.target]?.department ?? job.assignerDepartment ?? "",
				...(job.assignerDepartment ? { assignerDepartment: job.assignerDepartment } : {}),
				state: startedAt !== undefined ? "active" : "queued",
				text: job.text,
				createdAt: job.acceptedAt,
				...(startedAt !== undefined ? { startedAt } : {}),
				...(worktreeBranch ? { worktreeBranch } : {}),
			});
		}
		const order: Record<string, number> = { active: 0, pending_review: 1, queued: 2 };
		out.sort((a, b) => {
			const oa = order[a.state] ?? 3;
			const ob = order[b.state] ?? 3;
			if (oa !== ob) return oa - ob;
			return b.createdAt - a.createdAt;
		});
		return out;
	}

	/** Return the turn-level Token trace records persisted locally (rotation backups merged by default, oldest → newest). */
	tokenTraces(limit?: number): TokenTraceRecord[] {
		return this.usage.tokenTraces(limit);
	}

	/** Read-only cached view of turn-level Token traces (zero deep-clone overhead for read-only `/ordon cost` rendering). */
	tokenTracesReadonly(limit?: number): readonly TokenTraceRecord[] {
		return this.usage.tokenTracesReadonly(limit);
	}

	/** Return all persisted per-task worktree verification ledgers (read-only, used for duplicate verification stats). */
	taskVerifications(): import("./verification.js").WorktreeVerificationLedger[] {
		return readAllTaskVerifications(this.paths);
	}

	/** Return durable team-level operational event counters (read-only, for `/ordon cost`). */
	opsCounters(): TeamOpsCounters {
		return readOpsCounters(this.paths);
	}

	/** Return durable per-member profiles (read-only, for `/ordon cost` objective execution facts). */
	memberProfiles(): Record<string, import("./member-profile.js").MemberProfileRecord> {
		try {
			return readMemberProfiles(this.paths.root).profiles;
		} catch {
			return {};
		}
	}

	/** Return all live v3 workflows from `workflows.json` (read-only, for `/ordon cost` orchestration diagnostics). */
	liveWorkflows(): import("./graph-model.js").GraphWorkflowRecord[] {
		const read = readWorkflowLedgerDegraded(this.paths);
		return Object.values(read.ledger.workflows);
	}

	/** Return archived v3 workflows from `workflow-history.jsonl` (read-only, for `/ordon cost` orchestration diagnostics). */
	workflowHistory(): import("./graph-model.js").GraphWorkflowHistoryRecord[] {
		try {
			return readWorkflowHistory(this.paths);
		} catch {
			return [];
		}
	}

	/** Return live host GateQueue running/queued state entries for `/ordon view`. */
	gateStates(): Map<string, import("./gate-queue.js").GateQueueEntryInfo> {
		return this.acceptanceRunner.gateStates();
	}

	/**
	 * Combined read-only task list for `/ordon bg` (both `bg_task` commands and workflow `{ run }` gates
	 * sharing the host `GateQueue`): running first, then queued in FIFO position order, then newest finished.
	 */
	listOverlayBgTasks(): import("./bg-tasks.js").BgTaskView[] {
		const combined = [
			...this.bgTasks.allTasks(),
			...this.acceptanceRunner.listRunViews(),
			...this.listBashLeaseViews(),
		];
		const rank = (s: import("./bg-tasks.js").BgTaskStatus): number => (s === "running" ? 0 : s === "queued" ? 1 : 2);
		return combined.sort((a, b) => {
			const dr = rank(a.status) - rank(b.status);
			if (dr !== 0) return dr;
			if (a.status === "queued" && b.status === "queued") {
				const pa = a.queuePosition ?? Number.MAX_SAFE_INTEGER;
				const pb = b.queuePosition ?? Number.MAX_SAFE_INTEGER;
				if (pa !== pb) return pa - pb;
				return (a.enqueuedAt ?? a.startedAt) - (b.enqueuedAt ?? b.startedAt);
			}
			if (a.status === "running" && b.status === "running") {
				return b.startedAt - a.startedAt;
			}
			return (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt);
		});
	}

	/** Read redacted output lines for either a `bg_task` (`bg-N`) or a workflow `{ run }` gate (`wf-xxxx/nodeId`). */
	readOverlayBgOutput(
		id: string,
		maxLines = 2_000,
	): { lines: string[]; totalLines: number; truncated: boolean } {
		if (id.startsWith("bash-")) {
			const item = this.listBashLeaseViews().find((t) => t.id === id);
			if (!item) return { lines: [], totalLines: 0, truncated: false };
			const lines = [
				`# member bash admission ${item.id}`,
				`# owner: ${this.codenameOf(item.owner)} (${item.owner})`,
				`# dir: ${item.dirLabel} (${item.dir})`,
				`# status: ${item.status}${item.queuePosition !== undefined ? ` (#${item.queuePosition} in pressure queue)` : ""}`,
				`# command: ${item.command}`,
				"",
				"Direct member bash tool call admitted via GateQueue pressure channel.",
				"Live stdout/stderr streams inside the member's own session (/ordon view -> select member).",
			];
			return { lines, totalLines: lines.length, truncated: false };
		}
		if (this.acceptanceRunner.hasRun(id)) {
			return this.acceptanceRunner.readOutputLines(id, maxLines);
		}
		return this.bgTasks.readOutputLines(id, maxLines);
	}

	/** Plain-text listing for `/ordon bg --plain`, including both `bg_task` and workflow `{ run }` gates. */
	listAllBgTasksPlain(ownerLabel: (owner: string) => string = (o) => o): string {
		const all = this.listOverlayBgTasks();
		if (all.length === 0) {
			return "[BG TASKS]\nNo running or recent background tasks.";
		}
		const runningOnly = all.filter((t) => t.status === "running").length;
		const queuedOnly = all.filter((t) => t.status === "queued").length;
		const activeSummary = queuedOnly > 0 ? `${runningOnly} running · ${queuedOnly} queued` : `${runningOnly} running`;
		const now = Date.now();
		const lines = [`[BG TASKS ${all.length} · ${activeSummary}]`];
		for (const task of all) {
			const elapsed = formatDuration(Math.max(0, (task.finishedAt ?? now) - (task.enqueuedAt ?? task.startedAt)));
			const who = ownerLabel(task.owner);
			const name = task.label ? `${task.label} (${clipText(task.command, 44, "…")})` : clipText(task.command, 56, "…");
			const statusPart =
				task.status === "queued"
					? `queued${task.queuePosition !== undefined ? ` #${task.queuePosition}` : ""}`
					: task.status;
			const active = task.status === "running" || task.status === "queued";
			const exitPart = active
				? ""
				: task.status === "cancelled" && task.cancelledReason
					? ` · ${task.cancelledReason}`
					: task.exitCode !== null && task.exitCode !== undefined
						? ` exit=${task.exitCode}`
						: "";
			lines.push(`- ${task.id} [${statusPart}${exitPart} · ${elapsed}] ${who} · ${task.dirLabel} · ${name}`);
		}
		return lines.join("\n");
	}

	/** Plain-text single-task inspection for `/ordon bg <id> --plain` across both `bg_task` and `{ run }` gates. */
	statusAnyBgTask(
		idRaw: string,
		tailLinesRaw?: number,
		ownerLabel: (owner: string) => string = (o) => o,
	): import("./bg-tasks.js").BgTaskActionResult {
		if (idRaw.startsWith("bash-")) {
			const item = this.listBashLeaseViews().find((t) => t.id === idRaw);
			if (!item) return { ok: false, text: `Background bash admission not found: ${idRaw}` };
			const elapsed = formatDuration(Math.max(0, (item.finishedAt ?? Date.now()) - (item.enqueuedAt ?? item.startedAt)));
			return {
				ok: true,
				task: item,
				text: `[BASH ${item.id}] ${item.status}${item.queuePosition !== undefined ? ` #${item.queuePosition}` : ""} · ${elapsed} · ${ownerLabel(item.owner)} · ${item.dirLabel}\ncommand: ${item.command}`,
			};
		}
		if (this.acceptanceRunner.hasRun(idRaw)) {
			return this.acceptanceRunner.statusPlain(idRaw, tailLinesRaw, ownerLabel);
		}
		return this.bgTasks.statusAny(idRaw, tailLinesRaw, ownerLabel);
	}

	/** /** Return the locally persisted history of closed/stopped tasks (newest first). */
	taskHistory(limit = MAX_TASK_HISTORY): TaskHistoryRecord[] {
		return readTaskHistory(this.paths, limit).reverse();
	}

	/** Compute which target member names each role in `waiting` state is waiting on (for weak hints and wait edges in the visualization view). */
	waitingTargetsMap(): Map<string, string[]> {
		return this.waitInspector.waitingTargetsMap();
	}

	private emitViz(event: VizEvent): void {
		try {
			this.options.onViz?.(event);
		} catch {
			// // An exception from the visualization callback must not disturb the main task flow.
		}
	}

	/** Fast O(M) status counts for the Boss main-screen status bar (stat-checks team.json so corrupt-roster fallback stays live without building full PanelRow objects). */
	panelStatusCounts(): { total: number; running: number; alerts: number } {
		this.syncRosterFromDisk();
		let total = 0;
		let running = 0;
		let alerts = 0;
		for (const name of Object.keys(this.team.members)) {
			total += 1;
			const state = this.tracker.get(name)?.state ?? "idle";
			if (state === "running") running += 1;
			else if (state === "stuck" || state === "dead") alerts += 1;
		}
		return { total, running, alerts };
	}

	/**
	 * Cheap in-memory fingerprint of everything rendered by `OrdonPanel` when focused on Boss (`focus === undefined`).
	 * `OrdonUI.refresh()` compares this signature before calling `tui.requestRender()` so high-frequency background
	 * member events (`tool_start`, `usage`, `turn_trace`, `text_delta`) never trigger redundant full-screen Pi redraws
	 * while the Boss status bar and plan are unchanged.
	 */
	bossPanelSignature(): string {
		let counts: { total: number; running: number; alerts: number };
		try {
			counts = this.panelStatusCounts();
		} catch (error) {
			return `err:${error instanceof Error ? error.message : String(error)}`;
		}
		const { total, running, alerts } = counts;
		const bgRunning = this.bgTasks?.runningCountAll?.() ?? 0;
		const bossRec = this.bossCurrentRecord();
		const bossPlan = bossRec?.plan;
		const currentTask = (bossRec ? resolveTaskGoal(bossRec) : undefined) ?? this.planState.task;
		const planSig = bossPlan
			? `${bossPlan.note ?? ""}|${bossPlan.steps.map((s) => `${s.status}:${s.title}`).join("\x1f")}`
			: "";
		const fault = this.currentBossFault;
		return [
			total,
			running,
			alerts,
			this.isPaused ? 1 : 0,
			this.pauseReason ?? "",
			fault ? `${fault.kind}:${fault.at}:${fault.en}` : "",
			bgRunning,
			currentTask ?? "",
			this.bossLiveState,
			this.config.language ?? "en",
			this.paths.teamName,
			planSig,
		].join("\x1e");
	}

	lines(): Array<{
		name: string;
		codename: string;
		role: string;
		department: string;
		state: string;
		currentTool?: string;
		lastText?: string;
		recent?: string[];
		preview?: MemberStatus["preview"];
		planDone?: number;
		planTotal?: number;
		planCurrent?: string;
		plan?: TaskPlanSnapshot;
		temporary?: boolean;
	}> {
		this.reload();
		this.tasks.reloadAssignedTasks();
		// Pre-index member plans in one O(T) pass instead of scanning all assigned tasks twice per member (O(M * T)).
		const activePlanByMember = new Map<string, TaskPlanSnapshot>();
		const fallbackPlanByMember = new Map<string, TaskPlanSnapshot>();
		for (const rec of this.assignedTasks.values()) {
			if (!rec.plan?.steps.length) continue;
			if (rec.state === "active" && !activePlanByMember.has(rec.target)) {
				activePlanByMember.set(rec.target, rec.plan);
			} else if (!fallbackPlanByMember.has(rec.target)) {
				fallbackPlanByMember.set(rec.target, rec.plan);
			}
		}
		return Object.values(this.team.members).map((member) => {
			const status = this.tracker.get(member.name);
			const activePlan = activePlanByMember.get(member.name) ?? fallbackPlanByMember.get(member.name);
			const counts = activePlan ? planCounts(activePlan) : undefined;
			const planTotal = status?.planTotal ?? counts?.total;
			const planDone = status?.planDone ?? counts?.done;
			const planCurrent = status?.planCurrent ?? counts?.current;
			return {
				name: member.name,
				codename: member.codename || member.name,
				role: member.role,
				department: member.department,
				state: status?.state ?? "idle",
				...(status?.currentTool ? { currentTool: status.currentTool } : {}),
				...(status?.lastText ? { lastText: status.lastText } : {}),
				...(status?.recent ? { recent: status.recent } : {}),
				...(status?.preview ? { preview: status.preview } : {}),
				...(planTotal && planTotal > 0 ? { planDone: planDone ?? 0, planTotal } : {}),
				...(planCurrent ? { planCurrent } : {}),
				...(activePlan ? { plan: activePlan } : {}),
				...(member.temporary ? { temporary: true } : {}),
			};
		});
	}
}

export { rolePrompt, upOf } from "../prompts/roles.js";
export { renderReport, withBoard, withNotes } from "./report.js";
