import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { ActivityRosterEntry } from "./activity.js";
import { existsSync, lstatSync, readdirSync, rmSync, statSync } from "node:fs";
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
import { type NotPromise, ProjectBusyError, withStateLock } from "../project/lock.js";
import { assertSafeName, bossBufferFile, bossBufferOwnerFile, DEFAULT_TEAM, departmentBoardFile, pauseStateFile, memberDeliverableFile, reportFile, STEWARD_LOCK_DIR, stewardPaths, taskBodyHint, type StewardPaths } from "../project/paths.js";
import { DEFAULT_STALE_TMP_MS, sweepProjectTmpDir, sweepStaleTempDirs } from "../project/tmp-cleanup.js";
import { rolePrompt, upOf } from "../prompts/roles.js";
import { RackPool } from "../rack/host.js";
import { runBgTaskForHost, type BgTaskExecHost } from "./bg-task-exec.js";
import {
	executeMemberNoteForHost,
	prependNotesForHost,
	readNotesForHost,
	writeNotesForHost,
	type RuntimeNotesHost,
} from "./runtime-notes.js";
import { isThinkingLevel, resolveMemberModelConfig, resolveMemberSkillsConfig } from "../rack/model-spec.js";
import { waitSkippedNotice, type MemberContextBlock, type MemberRpcPayload, type MemberRpcReply, type RackEvent, type RoleDistillSpec } from "../rack/rack-protocol.js";
import { firstBatchNotice, reconcileApproval, type HireApplicant, type HireRequest } from "../team/approval.js";
import { actingSuperiorOfDepartment, activeManagerOfDepartment, alignDepartments, departmentBy, departmentOf, departmentTreeOrder, directReportsOf, isSameOrDirectChildDepartment, membersOf, migrateDirect, parentOf, permanentDirectSpan, vacancies } from "../team/department.js";
import { locate } from "../team/authz.js";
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
import { mutateWorkflowLedger, ownWorkflow, readWorkflowHistory, readWorkflowLedger } from "./graph-store.js";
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
import { getWfTextForHost } from "./graph-query.js";
import { collectWorkflowVerificationIds } from "./settlement-summary.js";
import { clearTaskVerification } from "./verification-store.js";
import { WfChangesTracker } from "./wf-changes.js";
import { drainPoolQueueForHost, handlePoolActionForHost, markTemporaryPoolAutoReleasePending, sweepTemporaryPoolsForHost, type PoolActionResult, type PoolSchedulerHooks } from "./tasks/pool-scheduler.js";
import { createTaskForHost, type CreateTaskWorkflowMeta } from "./tasks/create-task.js";
import type { ApprovalRecord } from "../team/hire.js";
import { ensureDirs, expireRecalls, bareRecord, fireMembers, loadTeam, readBoard, readDepartmentBoard, saveTeam, saveTeamNow, writeBoard, writeDepartmentBoard, writeJsonAtomic } from "../team/team.js";
import {
	DEFAULT_CONFIG,
	ZERO_COST,
	ZERO_USAGE,
	maxUsage,
	type Member,
	type MemberCost,
	type MemberStatus,
	type MemberUsage,
	type StewardConfig,
	type Team,
	type ThinkingLevel,
} from "../team/types.js";
import type { VizEvent } from "../tui/view/types.js";
import { sanitizeCellText } from "../tui/view/canvas.js";
import {
	AcceptanceRunner,
	computeWorktreeContentDigest,
	computeWorktreeContentFingerprint,
	observeMemberVerificationForHost,
} from "./acceptance-runner.js";
import { type BossFault, sanitizeBossFault } from "./boss-fault.js";
import {
	BgTaskManager,
	extractBgCheckSummary,
	type BgTaskActionResult,
	type BgTaskCompletionEvent,
} from "./bg-tasks.js";
import { formatVerificationBlock, isTrustworthyVerificationCommand } from "./verification.js";
import { readAllTaskVerifications, readTaskVerification, recordTaskVerification } from "./verification-store.js";
import { readMemberProfiles } from "./member-profile.js";
import { incrementOpsCounters, readOpsCounters, type TeamOpsCounters } from "./ops-counters.js";
import { applyBoardMutation, type BoardMutationInput } from "./board-edit.js";
import { deriveTaskTitle, resolveTaskGoal, type DismissedFinding, type TaskBrief, type TaskPatchInput, type WriteScopeEntry } from "./brief.js";
import { distillRoleSwitchSessionFile } from "./clone-seed.js";
import { clearFacts, formatFacts, markFactMerged, readFacts, removeFact } from "./facts.js";
import { FollowUpBatcher, SteerBatcher, type FollowUpPruneResult, type QueuedFollowUp } from "./followup-batch.js";
import { buildMemberState, type MemberTaskEntry, type StewardState, type WorkflowBoardEntry } from "./inject.js";
import { normalizeUsage, readTaskMetrics, usageDelta, type CostReportRow, type TaskMetricRecord } from "./metrics.js";
import { appendTokenTrace, readTokenTrace, type TokenTraceRecord } from "./token-trace.js";
import { PlanState } from "./plan-state.js";
import { aggregatePreCrashTraceUsage, TaskUsageTracker } from "./task-usage.js";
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
	type ReloadWaitingMember,
	type ResumeResult,
	type RuntimeHost,
	type SendTalkResult,
	type StewardRuntimeOptions,
	type TalkResult,
	type UpdatePlanResult,
	type UpdateTaskResult,
	type UsageEvent,
} from "./runtime-types.js";
import { NOTE_STOPPED, StatusTracker } from "./status.js";
import { lookupTaskHistoryById, MAX_TASK_HISTORY, readTaskHistory, readTaskHistoryMap, type InFlightTaskRecord, type TaskHistoryRecord } from "./task-history.js";
import { readRegularFileSync } from "./safe-read-file.js";
import { isTaskReportSettled, lockTaskSession, readTasks, type StoredTask } from "./task-journal.js";
import { readTaskLedger, TaskStore, type UnifiedTaskRecord } from "./task-store.js";
import { detectWaitStalls, resolveWaitSeconds, WaitBarrierManager, type BarrierEntry, type NotificationGuard, type WaitEventType, type WaitMode, type WaitRequest } from "./wait-barrier.js";
import {
	headTreeOf,
	inspectSnapshotDrift,
	inspectWorkingTreeDirtiness,
	isDepartmentWorktree,
	isSnapshotWorktree,
	pendingGitState,
	resolveMergeTarget,
	type WorktreeMergeStrategy,
	type WorktreeRecord,
	type WorktreeShowOptions,
} from "./worktree.js";
import { WorktreeCoordinator } from "./worktree-coordinator.js";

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
	StewardRuntimeOptions,
	TalkResult,
	UpdatePlanResult,
	UpdateTaskResult,
} from "./runtime-types.js";
export type { PendingTask } from "./task-journal.js";
export { isRuntimeInstanceActive, messageFrom, replyRoute };

/** /** Lightweight metadata signature of a file (inode + mtime + size); writeJsonAtomic swaps in a new inode each time, so cross-process changes are seen instantly. */
/** Readable one-liner for a failed pause-file write (the lock's `ProjectBusyError` and filesystem errors already carry their own message). */
function pausePersistMessage(error: unknown): string {
	const text = error instanceof Error ? error.message.trim() : String(error).trim();
	return text.length > 0 ? text : "unknown error";
}

function fileStatKey(path: string): string {
	try {
		const stat = statSync(path);
		return `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
	} catch {
		return "missing";
	}
}

/** /** Expiry threshold for the session-owned Boss buffer files (`boss-buffer.owner-*.json`): 7 days without an update counts as leftover from an abandoned session. */
export const DEFAULT_STALE_OWNER_BUFFER_MS = 7 * 24 * 60 * 60 * 1000;
const BOSS_OWNER_BUFFER_RE = /^boss-buffer\.owner-.+\.json$/;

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
 * Read-only queries (`board` read, `worktree` list/show/snapshot, `pool` list, `create_wf` preview), repeatable
 * conversations (`talk`, `note`), relative increments (`plan({ advance })`), `bg_task`, and `deliver` (which has its
 * own disk-verified pointer replay in `findCommittedDeliverReply`) are excluded so fresh reads and legitimate repeats
 * are never swallowed.
 */
export function isShapeReplayableMemberRpc(request: MemberRpcPayload): boolean {
	switch (request.kind) {
		case "delegate":
		case "update_wf":
		case "finish_wf":
		case "dept":
			return true;
		case "create_wf":
			return request.preview !== true;
		case "pool":
			return request.action !== "list";
		case "worktree":
			return (
				request.action === "init" ||
				request.action === "create" ||
				request.action === "merge" ||
				request.action === "sync" ||
				request.action === "drop" ||
				request.action === "prune"
			);
		case "board":
			return (
				request.content !== undefined ||
				request.prepend !== undefined ||
				request.oldText !== undefined ||
				request.newText !== undefined
			);
		case "plan":
			return Array.isArray(request.steps);
		case "talk":
		case "note":
		case "deliver":
		case "bg_task":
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
 *  * Sweep `boss-buffer.owner-*.json` left behind by long-abandoned sessions:
 *  * - skip this active session's own owner file (`keepSessionId`), the shared `boss-buffer.json`, and non-regular files (directories/symlinks);
 *  * - delete only when both the file's `mtimeMs` and (if readable) the JSON's `updatedAt` exceed `maxAgeMs`, after a second check inside the non-blocking `state` lock;
 *  * - when the lock is busy or the filesystem throws, skip conservatively: normal foreground operation is unaffected.
 */
export function sweepStaleBossOwnerBuffers(
	paths: Pick<StewardPaths, "root" | "locks">,
	options: { keepSessionId?: string; maxAgeMs?: number; now?: number } = {},
): string[] {
	if (!existsSync(paths.root)) return [];
	const maxAgeMs = Math.max(0, options.maxAgeMs ?? DEFAULT_STALE_OWNER_BUFFER_MS);
	const now = options.now ?? Date.now();
	const keepFile = options.keepSessionId ? bossBufferOwnerFile(paths, options.keepSessionId) : undefined;
	let names: string[];
	try {
		names = readdirSync(paths.root);
	} catch {
		return [];
	}
	const isStaleOwnerBuffer = (file: string): boolean => {
		let st: ReturnType<typeof lstatSync>;
		try {
			st = lstatSync(file);
		} catch {
			return false;
		}
		if (!st.isFile() || st.isSymbolicLink()) return false;
		if (now - st.mtimeMs < maxAgeMs) return false;
		try {
			const text = readRegularFileSync(file);
			if (text !== undefined) {
				const parsed = JSON.parse(text) as { updatedAt?: unknown };
				if (typeof parsed?.updatedAt === "number" && Number.isFinite(parsed.updatedAt) && now - parsed.updatedAt < maxAgeMs) {
					return false;
				}
			}
		} catch {
			// // Corrupted and mtime past the threshold: cleanup by mtime is allowed.
		}
		return true;
	};
	const candidates: string[] = [];
	for (const name of names) {
		if (!BOSS_OWNER_BUFFER_RE.test(name)) continue;
		const file = join(paths.root, name);
		if (keepFile && file === keepFile) continue;
		if (isStaleOwnerBuffer(file)) candidates.push(file);
	}
	if (candidates.length === 0) return [];
	const removed: string[] = [];
	try {
		withStateLock(
			paths,
			() => {
				for (const file of candidates) {
					if (!isStaleOwnerBuffer(file)) continue;
					try {
						rmSync(file, { force: true });
						removed.push(file);
					} catch {
						// // A single failed deletion is skipped.
					}
				}
			},
			{ timeoutMs: 0 },
		);
	} catch {
		// // State lock is busy: skip this round and leave it to the next sweep.
	}
	return removed;
}

/**
 *  * Steward's runtime orchestrator: ties config, roster, the rack pool, state tracking and the three domain controllers together.
 *
 *
 *  * - `roster` ([runtime-roster.ts](runtime-roster.ts)): headcount, approvals, pause/recall, departments and handover
 *  * - `delivery` ([runtime-delivery.ts](runtime-delivery.ts)): receipt routing, wait barriers, reports and manager delegation
 *  * - `tasks` ([runtime-tasks.ts](runtime-tasks.ts)): task ledger, dispatch, isolated rework, cancellation, finish and the execution pipeline
 */
/** Empty roster placeholder for recovery mode: no members, no departments, nothing the recovery commands could accidentally write back. */
function recoveryRoster(paths: StewardPaths): Team {
	return { version: 1, createdAt: new Date().toISOString(), root: paths.projectRoot, departments: [], members: {} };
}

export class StewardRuntime {
	readonly paths: StewardPaths;
	/** /** The project root this runtime is bound to: switching directories requires a rebuild, otherwise writes land in the previous project's team. */
	readonly instanceId = randomUUID();
	readonly cwd: string;
	readonly config: StewardConfig;
	/** /** Record of a global-config read failure; computed once at startup and never inside the turn loop. */
	readonly configNotice: GlobalConfigNotice | undefined;
	readonly pool: RackPool;
	readonly tracker: StatusTracker;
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
	private readonly awaitingReplyTargets = new Map<string, Set<string>>();
	private readonly talkDeliveriesInFlight = new Map<string, number>();
	private readonly workflowEffectsInFlight = new Map<string, { owner: string; count: number }>();
	/** /** Completed member RPC replies (`member\u0000requestId` → shape key and reply); a redelivery with the same id is replayed directly. */
	private readonly memberRpcReplies = new Map<string, { shape: string; reply: MemberRpcReply }>();
	/** Short-TTL completed `ok: true` replies keyed by canonical shape for idempotent mutating RPCs retried under a fresh `requestId`. */
	private readonly memberRpcShapeReplies = new Map<string, { reply: MemberRpcReply; completedAt: number }>();
	/** /** In-flight member RPCs (shape key → first-round promise); a retry with a new id joins this round instead of persisting and delivering again. */
	private readonly memberRpcInFlight = new Map<string, Promise<MemberRpcReply>>();
	private readonly wakingWaiters = new Set<string>();
	private readonly followUpBatcher = new FollowUpBatcher();
	private readonly steerBatcher = new SteerBatcher();
	private readonly wfChangesTracker = new WfChangesTracker();
	private readonly usageTracker = new TaskUsageTracker();
	/**
	 *  * Boss follow-ups carried back by reload and not yet delivered.
	 *
 *
	 *  * Deliberately **not** sharing the queue with the regular buffer: the regular queue's existing contract is that `flush` merges deliveries, whereas replay
	 *  * entries must leave the queue right when the session is rebuilt; mixing them would make regular entries delivered one by one, and re-flushed after a failed backfill.
	 */
	private replayedBoss: QueuedFollowUp[] = [];
	private readonly memberSnapshots = new Map<string, SnapshotMemory>();
	private teamStatKey: string | undefined;
	private approvalStatKey: string | undefined;
	/** Stat key of the shared `pause.json` last read, so `reload()` can notice another foreground's pause/resume without re-parsing on every call. */
	private pauseStatKey: string | undefined;
	/** Last failed attempt to write the shared pause file: the pause is then only in memory, so the next entry check retries the write via compare-and-write against the failure baseline instead of blindly resurrecting a pause another foreground already resumed. */
	private pausePersistFailure: string | undefined;
	/** Baseline snapshot of `(pause.json, pause.json.resumed)` captured when `persistPauseState()` failed; a retry only writes when both still match verbatim under the state lock. */
	private pausePersistBaseline: { pauseContent: string | undefined; tombstoneContent: string | undefined } | undefined;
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
	/** /** Whether the team has paused work (pause saves the current state; resume only wakes the members that were working and re-anchors their status blocks, idle members stay idle). */
	private paused = false;
	private pausedReason: string | undefined;
	/** Whether boss itself was paused along with the team (so `/steward resume` wakes boss too). */
	private bossPaused = false;
	/** Latest foreground boss abnormal interruption (persisted in `pause.json` when auto-paused, cleared on resume or next boss turn). */
	private bossFault: BossFault | undefined;
	private pausedTasks: ReloadTask[] = [];
	private pausedTalkMembers: string[] = [];
	// * Owner tag of each talk-only pause entry as loaded from or written to `pause.json`; a name absent here is the legacy untagged form.
	private pausedTalkOwners = new Map<string, string>();
	/**
	 *  * talk members whose wake-up failed and are waiting for the next `resume` to retry (name → member generation at the moment of failure).
	 *  * A failure must not collapse into "stopped" semantics: the state stays interrupted with the paused wording, and only "this person has not been woken yet" is recorded.
	 *  * The generation must be the one at the moment of failure; it guards against leftovers of the old name after "same name allowed a new generation".
	 */
	private retryMembers = new Map<string, number>();
	/** /** FIFO serial queue for pause/resume: only one may run at a time, later callers queue behind the previous one until it settles. */
	private lifecycle: Promise<void> = Promise.resolve();
	/** Barrier owners whose in-memory barriers were snapshotted for a `/reload` handoff (skip handover-book dump on shutdown). */
	private reloadPreservedBarrierOwners: Set<string> | undefined;
	/** /** Timer for the background sweep of idle temp directories (first run 15 seconds after startup, then every 30 minutes). */
	private tmpSweepTimer: NodeJS.Timeout | undefined;
	private tmpSweepInterval: NodeJS.Timeout | undefined;
	/** /** Current conversation target: undefined = boss (default), a member name = talk to that person directly. */
	private target: string | undefined;

	private readonly options: StewardRuntimeOptions;
	private readonly roster: RosterController;
	private readonly delivery: DeliveryController;
	private readonly tasks: TaskController;
	/** Completed `bg-*` ids whose completion wake has already been routed (prevents duplicate completion delivery). */
	private readonly completedBgReceiptIds = new Set<string>();
	/** Terminal `bg-*` ids already inspected (`bg_task status`) or cancelled by their owner (evicts stale queued completion wakes). */
	private readonly acknowledgedBgTasks = new Set<string>();

	constructor(options: StewardRuntimeOptions) {
		this.options = options;
		this.cwd = options.cwd;
		this.paths = stewardPaths(options.cwd, options.teamName);
		const loaded = options.recovery ? { config: DEFAULT_CONFIG } : loadConfigForHost(this.paths);
		this.config = loaded.config;
		this.acceptanceRunner = new AcceptanceRunner({ config: this.config.gateQueue });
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
			stewardRoot: this.paths.root,
			codemode: this.config.codemode,
			readonlySandbox: this.config.readonlySandbox,
			memberCompaction: this.config.memberCompaction,
			...(this.config.rack?.env ? { rackEnv: this.config.rack.env } : {}),
			onWarning: (message) => this.options.onWarning?.(message),
			// A repaired sessions link must restore dispatch in the same process: the pool re-asks the roster right before it starts a marked member.
			refreshMemberAvailability: (member) => this.revalidateMemberSessionAvailability(member),
		});
		this.worktrees = new WorktreeCoordinator(this.cwd, this.paths, this.pool);
		this.bgTasks = new BgTaskManager(this.paths, (event) => this.handleBgTaskComplete(event));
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
					if (process.env.PI_STEWARD_DEBUG) console.error(`[steward] stuck-alert delivery failed (${status.name}):`, (error as Error).message);
				}
			},
			(name, totalActiveMs) => {
				this.persistMemberActiveMs(name, totalActiveMs);
			},
			// Roster notices from the status hydrate reach the same user-visible channel as every other runtime warning (once, not per poll).
			(message) => this.notifyWarning(message),
		);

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
		this.loadPauseState();
		this.rehydrateUsageFromTokenTrace();
		this.hydratePersistedBossBuffer();
		this.pool.onMemberRpc((member, request) => this.handleMemberRpc(member, request));
		registerRuntimeInstance(this.instanceId);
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
			armTailAlertWake: () => { rt.delivery?.armTailAlertWake("boss"); },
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
			get isPaused() { return rt.paused; },

			reload: () => rt.reload(),
			save: () => rt.save(),
			markRosterSaved: () => rt.markRosterSaved(),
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
			createTask: (target, text, assigner, source, brief, actorGeneration) => rt.createTask(target, text, assigner, source, brief, actorGeneration),
			updateTask: (actor, taskId, patch, actorGeneration) => rt.updateTask(actor, taskId, patch, actorGeneration),
			updatePlan: (actor, rawInput, actorGeneration) => rt.updatePlan(actor, rawInput, actorGeneration),
			refreshMemberPlanStatus: (memberName, treeLines) => rt.refreshMemberPlanStatus(memberName, treeLines),
			sendTalk: (from, targetRaw, text, taskId, signal) => rt.sendTalk(from, targetRaw, text, taskId, signal),
			finishTask: (actor, taskId, opts) => rt.finishTask(actor, taskId, opts),
			finishTasks: (actor, taskIds, opts) => rt.finishTasks(actor, taskIds, opts),
			blockedFromEditing: () => rt.blockedFromEditing(),
			pendingApproval: () => rt.pendingApproval(),
			cancelTasks: (targets) => rt.cancelTasks(targets),
			quiesceTasks: (taskIds) => rt.tasks.quiesceTasks(taskIds),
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
			readDepartmentBoard: (department) => rt.readDepartmentBoard(department),
			writeDepartmentBoard: (department, content) => rt.writeDepartmentBoard(department, content),
			readWorkflowBoard: (wfId, actor) => rt.readWorkflowBoard(wfId, actor),
			mutateWorkflowBoard: (wfId, mutation, actor) => rt.mutateWorkflowBoard(wfId, mutation, actor),
			inspectWorktree: (taskId, options) => rt.inspectWorktree(taskId, options),
			previewWorktreeIntegration: (ids, options) => rt.previewWorktreeIntegration(ids, options),
			createIntegrationSnapshot: (ids, options) => rt.createIntegrationSnapshot(ids, options),
			listDepartmentDeliveryReports: (options) => rt.listDepartmentDeliveryReports(options),
			linearMergeDepartmentWorktree: (taskId, options) => rt.linearMergeDepartmentWorktree(taskId, options),
			discardWorktree: (taskId, options) => rt.discardWorktree(taskId, options),
			pruneWorktrees: (options) => rt.pruneWorktrees(options),
			resolveWorktreeDepartment: (record) => rt.resolveWorktreeDepartment(record),
			isolationVerdict: (target, forceIsolate) => rt.isolationVerdict(target, forceIsolate),
			isolateFor: (taskId, target, verdict, existing, assigner) => rt.isolateFor(taskId, target, verdict, existing, assigner),
			deliverBossDirect: (text, urgent, meta) => rt.delivery.deliverBossDirect(text, urgent, meta),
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
			handoverWaitBarrier: (owner, dept, options) => rt.delivery.handoverWaitBarrier(owner, dept, options),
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
			get acknowledgedBgTasks() {
				return rt.acknowledgedBgTasks;
			},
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
		};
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
		if (expireRecalls(this.team).length > 0) this.save();
		// Expired department recalls archive their members above; drop the matching handover inboxes now (and heal any
		// crash window where the roster was persisted but the inbox cleanup was not).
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
		// A runtime that stays silent (no boss-bound message at all) still has to wake at the next tail-alert crossing.
		this.delivery.armTailAlertWake("boss");
		this.tasks.reconcileDependentTasks();
		this.drainPoolQueue();
		resumeRunningWorkflowGatesForHost(this.host, this.workflowEngineHooks());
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
					if (armed.skipped && waitSkippedNotice(sender.role)) {
						this.trackMemberCallbackPromise(
							"runtime-member-event",
							member,
							this.delivery.replyToManager(actor, "The tasks you were waiting for have all ended or none are in flight; check the receipt and keep going."),
						);
					}
				} else if (event.kind === "wait_timeout") {
					const released = this.releaseWaitBarrier(sender.name, "timeout", true);
					// A parked copy is already owned by the caller's own sink and will flush; a fallback wake on top of it double-wakes the reader.
					if (!released.delivered && !released.parked) {
						const suffix = released.remaining.length ? ` (still in flight: ${released.remaining.join(", ")})` : "";
						const progress = this.formatActiveProgress(sender.name);
						const capacityFooter = this.formatCapacityFooter(sender.name, { forceFull: true });
						const wakeText = progress
							? `Wait timed out${suffix}; current in-flight progress:\n${progress}\nFollow up as needed or keep going.${capacityFooter}`
							: `Wait timed out${suffix}; check the current progress and keep going.${capacityFooter}`;
						this.emitViz({
							kind: "message",
							from: "system",
							to: sender.name,
							toLabel: sender.codename,
							messageKind: "system",
							summary: `Wait timed out${suffix}`,
						});
						this.trackMemberCallbackPromise("runtime-member-event", member, this.delivery.replyToManager(actor, wakeText));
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
				this.awaitingReplyTargets.delete(member);
				this.wakingWaiters.delete(member);
			}
			if (event.kind === "request_start") {
				this.wakingWaiters.delete(member);
				if (this.waitBarriers.has(member)) {
					this.releaseWaitBarrier(member, "interrupted", true);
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
				this.observeMemberVerification(member, active, event);
				return;
			}
			if (event.kind === "turn_trace") {
				const st = this.tracker.get(member);
				const taskId = st?.taskId;
				const traceModel = event.trace.model;
				if (!st?.actualModel && traceModel?.provider && (traceModel.requestedId || traceModel.id)) {
					const actual = `${traceModel.provider}/${traceModel.requestedId ?? traceModel.id}`;
					const thinking = isThinkingLevel(traceModel.thinkingLevel) ? traceModel.thinkingLevel : undefined;
					this.tracker.setActualModel(member, {
						model: actual,
						...(thinking ? { thinkingLevel: thinking } : {}),
					});
				}
				if (event.trace.compression?.kind && event.trace.compression.kind !== "none") {
					this.delivery.resetFooterDelta(member);
				}
				appendTokenTrace(this.paths, {
					version: 1,
					agent: {
						name: member,
						codename: active.codename || member,
						role: active.role,
						department: active.department ?? "",
						generation: active.generation ?? 1,
					},
					...(taskId ? { taskId } : {}),
					...event.trace,
				});
				this.options.onChange?.();
				return;
			}
			if (event.kind === "usage") {
				try {
					this.absorbUsage(member, event, generation);
					this.tracker.observe(member, event);
				} catch (error) {
					appendCrashLog({
						source: "runtime-usage",
						cwd: this.cwd,
						members: [member],
						summary: `usage persist failed (${member}): ${(error as Error)?.message ?? String(error)}`,
						error,
					});
					if (process.env.PI_STEWARD_DEBUG) console.error(`[steward] usage dropped (${member}):`, (error as Error)?.message);
				}
				return;
			}
			if (event.kind === "text_delta" || event.kind === "tool_start" || event.kind === "tool_end") {
				this.emitViz({ kind: "member_activity", name: member });
			}
			this.tracker.observe(member, event);
			if (event.kind === "settled" && typeof event.id !== "string") {
				this.awaitingReplyTargets.delete(member);
				this.wakingWaiters.delete(member);
			} else if (event.kind === "waiting") {
				this.wakingWaiters.delete(member);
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
					from: "steward",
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
								from: "steward",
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
		if (process.env.PI_STEWARD_DISABLE_TMP_CLEANUP === "1") return;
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
				const swept = sweepProjectTmpDir(this.paths.tmp, { lockRoot: join(this.paths.projectRoot, STEWARD_LOCK_DIR) });
				if (swept.removed.some((p) => basename(p).startsWith("steward-integration-"))) {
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

	private stopScheduling(): void {
		// // First line, set before `stopped/closing`: the persistence path bypasses `queueHandover` (which both flags gate),
		// // and `flushActiveDurations()` depends on `persistMemberActiveMs()` (it returns early once `closing=true`);
		// // releasing this instance's non-paused worktreeClaim first also stops the isolated directory from staying locked long after a same-process session switch or shutdown.
		unregisterRuntimeInstance(this.instanceId);
		if (!this.paused) this.tasks.releaseOwnWorktreeClaims();
		this.roster.preserveFollowUps();
		// Member-side barriers have no replay channel of their own: persist their buffered receipts into the durable handover book before the gate closes,
		// otherwise a stop would drop an acceptance notice whose marker the ledger still keeps. It must run BEFORE the parking below: a failed book write
		// re-enters the item into the batchers, and parking afterwards is the only chance to keep its original text instead of a generic recovery notice.
		this.delivery.preserveWaitBarriers(this.reloadPreservedBarrierOwners);
		this.reloadPreservedBarrierOwners = undefined;
		// Boss undelivered entries have their own durable channel: park them before the batchers are cleared below, so a stop neither loses a receipt
		// nor leaves the ledger marker dangling. Member leftovers that could not reach the handover book are parked in the deferred file and re-routed once
		// at the next startup.
		try {
			this.persistBossBuffer();
		} catch {
			this.delivery.persistLeftoverMemberBuffers();
		}
		// A failed buffer write restores the entries into the replay queue, which the quit branch drops: park identical copies for the next startup.
		if (this.replayedBoss.length > 0) this.delivery.persistBossCopies(this.replayedBoss);
		this.delivery.persistLeftoverMemberBuffers();
		this.tasks.flushPendingBossMetrics();
		this.tracker.flushActiveDurations();
		this.started = false;
		this.stopped = true;
		this.closing = true;
		this.paused = false;
		this.pausedReason = undefined;
		this.bossPaused = false;
		this.bossFault = undefined;
		this.pausedTasks = [];
		this.pausedTalkMembers = [];
		this.pausedTalkOwners.clear();
		this.retryMembers.clear();
		this.approvalDialog?.abort();
		this.waitBarriers.clear();
		this.awaitingReplyTargets.clear();
		this.talkDeliveriesInFlight.clear();
		this.wakingWaiters.clear();
		this.delivery.cancelIdleCoalesce();
		this.delivery.cancelTailAlertWake();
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
		this.bgTasks.cancelAll("runtime stopped");
		this.clearTempCleanupTimers();
		this.tracker.stop();
	}

	private releaseCheckoutLocks(): void {
		this.worktrees.releaseAllLocks();
	}

	stop(): void {
		this.stopScheduling();
		this.pool.shutdown();
		this.releaseCheckoutLocks();
		this.releaseTaskSession?.();
		this.releaseTaskSession = undefined;
	}

	/** /** Close the gate, cancel tasks and wait until every rack process has really exited (used by `/steward clear`, report M2). */
	async stopAndWait(): Promise<void> {
		this.stopScheduling();
		try {
			await this.pool.shutdownAndWait();
		} finally {
			this.releaseCheckoutLocks();
			this.releaseTaskSession?.();
			this.releaseTaskSession = undefined;
		}
	}

	get isClosing(): boolean {
		return this.closing;
	}

	get isPaused(): boolean {
		return this.paused;
	}

	get pauseReason(): string | undefined {
		return this.pausedReason;
	}

	get isBossPaused(): boolean {
		return this.bossPaused;
	}

	get currentBossFault(): BossFault | undefined {
		return this.bossFault;
	}

	get bossState(): string {
		return this.bossLiveState;
	}

	/** Record or replace the current foreground boss abnormal interruption for UI display. */
	setBossFault(fault: BossFault | undefined): void {
		this.bossFault = fault ? sanitizeBossFault(fault) : undefined;
		this.options.onChange?.();
	}

	/** Clear the foreground boss interruption notice (e.g. when a new boss turn starts or resume finishes). */
	clearBossFault(): void {
		if (this.bossFault === undefined) return;
		this.bossFault = undefined;
		this.options.onChange?.();
	}

	/** Whether any member work, retry queue, foreign foreground task, or background command is currently active and needs pausing. */
	hasActiveWorkToPause(): boolean {
		if (this.closing || this.stopped) return false;
		this.reload();
		this.pruneRetryMembers();
		if (this.pending.size > 0 || this.retryMembers.size > 0 || this.bgTasks.runningCountAll() > 0) return true;
		if (this.carriedRetryTasks().length > 0) return true;
		const working = new Set<string>();
		for (const name of Object.keys(this.team.members)) {
			const state = this.tracker.get(name)?.state;
			if (state === "running" || state === "waiting" || state === "stuck") {
				working.add(name);
				if (!this.tracker.isForeignRun(name)) return true;
			}
		}
		return this.foreignRunningMembers(working).length > 0;
	}

	/**
	 *  * Let one pause/resume own the lifecycle queue: first take over the previous one's lock, wait for it to settle, run itself, and only then let later callers through.
	 *
 *
	 *  * A queue instead of a "reject while busy" guard: `pause → resume → pause → resume` flips the boolean `paused` back and forth
	 *  * (ABA), so returning early would drop a request; with queueing neither direction gets swallowed.
	 */
	private async withLifecycle<T>(run: () => Promise<T>): Promise<T> {
		const previous = this.lifecycle;
		let release: () => void = () => {};
		this.lifecycle = new Promise<void>((resolve) => {
			release = resolve;
		});
		await previous;
		try {
			return await run();
		} finally {
			release();
		}
	}

	/** /** Pause every working member (and optionally boss) while keeping tasks, ledger and worktree state; idle members stay idle. */
	async pauseWork(reason?: string, options?: PauseWorkOptions): Promise<PauseResult> {
		return this.withLifecycle(() => this.pauseWorkInner(reason, options));
	}

	private async pauseWorkInner(reason?: string, options?: PauseWorkOptions): Promise<PauseResult> {
		if (this.closing || this.stopped) {
			return {
				ok: false,
				pausedTasks: 0,
				pausedMembers: [],
				message: "steward is shut down or shutting down; cannot pause.",
				messageZh: "steward 已关闭或正在清理，无法暂停。",
			};
		}
		const pauseBoss = options?.pauseBoss === true;
		const incomingFault = options?.bossFault ? sanitizeBossFault(options.bossFault) : undefined;
		// * The "already paused" answer must be checked against the file, not against memory: another foreground may have resumed meanwhile
		// * (its resume removes `pause.json`), and answering "already paused" without writing anything would silently lose this pause request.
		this.reloadPauseState();
		// * A pause recorded elsewhere does not excuse skipping our own in-flight work: the full flow below re-pauses it and merges both snapshots.
		const bgRunning = this.bgTasks.runningCountAll();
		const localWork =
			this.pending.size > 0 ||
			this.retryMembers.size > 0 ||
			bgRunning > 0 ||
			Object.keys(this.team.members).some((name) => {
				const status = this.tracker.get(name);
				const state = status?.state;
				return (state === "running" || state === "waiting" || state === "stuck") && !this.tracker.isForeignRun(name);
			});
		if (this.paused && !localWork) {
			let updatedMeta = false;
			if (pauseBoss && !this.bossPaused) {
				this.bossPaused = true;
				updatedMeta = true;
			}
			if (incomingFault) {
				this.bossFault = incomingFault;
				const trimmed = reason?.trim();
				if (trimmed) this.pausedReason = redactCommandSecrets(trimmed);
				updatedMeta = true;
			}
			if (updatedMeta && !this.stopped && !this.closing) {
				this.persistPauseState();
				this.options.onChange?.();
			}
			const members = this.pausedMemberNames();
			return {
				ok: true,
				pausedTasks: this.pausedTasks.length,
				pausedMembers: members,
				...(this.bossPaused ? { bossPaused: true } : {}),
				message: `The team is already paused (${members.length} working member(s) saved, ${this.pausedTasks.length} in-flight task(s); idle members stay idle). Call resume (or /steward resume) to continue.`,
				messageZh: `团队已处于暂停状态（已保存 ${members.length} 名工作成员、${this.pausedTasks.length} 条在途任务；空闲成员保持 idle）。需要恢复时请调用 resume 或 /steward resume。`,
			};
		}

		this.reload();
		const taskSnapshot = this.snapshotReloadTasks();
		const taskTargets = new Set<string>();
		const primaryTaskByMember = new Map<string, string>();
		const workingMembers = new Set<string>();
		// // Generation snapshot: collected in the same loop as `workingMembers`, so "who should be paused" and "which generation gets paused" are the same set.
		// // During the awaits below a member can be fired and re-hired under the same name, so afterwards we must not re-scan the roster to fill gaps (the set would drift).
		const workingGenerations = new Map<string, number>();

		for (const task of taskSnapshot) {
			if (!this.team.members[task.target]) continue;
			taskTargets.add(task.target);
			workingMembers.add(task.target);
			if (!workingGenerations.has(task.target)) workingGenerations.set(task.target, task.generation);
			if (!primaryTaskByMember.has(task.target)) primaryTaskByMember.set(task.target, task.taskId);
		}
		for (const name of Object.keys(this.team.members)) {
			const member = this.team.members[name];
			if (!member) continue;
			const state = this.tracker.get(name)?.state;
			if ((state === "running" || state === "waiting" || state === "stuck") && !this.tracker.isForeignRun(name)) {
				workingMembers.add(name);
				if (!workingGenerations.has(name)) workingGenerations.set(name, member.generation ?? 1);
			}
		}

		// // The retry snapshot left over from a previous round must not be overwritten wholesale this round: `taskSnapshot` only holds what is currently in flight (`pending`),
		// // while the tasks awaiting retry are precisely no longer in `pending` (their registration failed or pause emptied them). Compute it once: the merge below and the early return both use it.
		const carried = this.carriedRetryTasks();
		// // Work that lives in *another* foreground: its ledger rows are `active`/`queued` while nothing in this process's `pending`/tracker owns them.
		// // Since `pause` is a team-wide switch, this instance must still record the pause instead of answering "all members are idle"; the turns
		// // themselves cannot be aborted from here, so they are named in the message and left to their owning foreground.
		const foreignRunning = this.foreignRunningMembers(workingMembers);
		// // The early-return test must include "only leftover retry items remain": that means somebody still waits to be picked up by the next resume,
		// // so we must not answer "nothing to pause" and discard the snapshot.
		// // With only retry members (`retryMembers`) we also cannot return early: `hasPausedTasks()` is already true, and answering "nothing to pause" would
		// // create a contradictory "isPaused=false yet something still waits to resume" state. Filter candidates by generation/roster first; old-generation leftovers do not count as "work to recover".
		this.pruneRetryMembers();
		if (
			!pauseBoss &&
			bgRunning === 0 &&
			taskSnapshot.length === 0 &&
			workingMembers.size === 0 &&
			carried.length === 0 &&
			this.retryMembers.size === 0 &&
			foreignRunning.length === 0
		) {
			return {
				ok: true,
				pausedTasks: 0,
				pausedMembers: [],
				message: "No member work is running or waiting; all members are idle, so there is nothing to pause.",
				messageZh: "当前没有运行中或等待中的成员工作，所有成员均为空闲（idle），无需暂停。",
			};
		}

		const talkOnlyMembers = [...workingMembers].filter((name) => !taskTargets.has(name));
		// * The pause reason is user/model-supplied text that reaches pause.json and the injected state block, so M13 redaction applies before it is kept anywhere.
		const trimmedReason = reason?.trim();
		const cleanReason = trimmedReason ? redactCommandSecrets(trimmedReason) : undefined;
		this.paused = true;
		this.pausedReason = cleanReason;
		if (pauseBoss) this.bossPaused = true;
		if (incomingFault) this.bossFault = incomingFault;
		this.acceptanceRunner.cancelAll();
		this.bgTasks.cancelAll("team paused");
		// // The union only affects "which tasks to start on resume"; it does not feed `workingMembers`/`taskTargets` — leftover-snapshot members are not necessarily running,
		// // so we must not call `pool.abort` for them. Deduplicate by taskId once; for the same id the current round's snapshot wins (it carries this round's latest started/assigner).
		// // Skipping the merge simply loses tasks: `resumeWorkInner` next time only hands this list to `resumeTasks(ids)` when `savedTasks` is non-empty.
		const merged = new Map<string, ReloadTask>();
		for (const task of taskSnapshot) merged.set(task.taskId, task);
		for (const task of carried) if (!merged.has(task.taskId)) merged.set(task.taskId, task);
		// // The summary reports "how many entries this pause saved", fixed before the await: if a member is fired meanwhile, `prunePausedMembers`
		// // removes its entry from `pausedTasks`, and reading `pausedTasks.length` afterwards would under-report (the C10 re-hire scene).
		const savedCount = merged.size;
		this.pausedTasks = [...merged.values()];
		this.pausedTalkMembers = talkOnlyMembers;
		this.pausedTalkOwners.clear();
		if (this.options.sessionId) for (const name of talkOnlyMembers) this.pausedTalkOwners.set(name, this.options.sessionId);

		// // Release active waitBarriers so barriers neither linger during the pause nor swallow buffered receipts:
		// // - Boss-side barrier receipts are persisted synchronously to `boss-buffer.json` (kept in the in-memory replay queue and only cleared from disk after successful delivery), so a crash during the pause cannot lose them;
		// // - member-side barriers and follow-ups enter the handover ledger silently in silent mode, and must never wake Boss or a pausing manager on pause or team switch.
		const releasedItems = this.drainBossBarrierBuffer();
		if (releasedItems.length > 0) {
			this.restoreBossBuffer(releasedItems);
			try {
				// // On pause or team switch everything is persisted per owner: a new session of the same team does not deliver it, only the original session replays it.
				this.writeBossBufferLocked(this.bossBufferStoreFile(), releasedItems);
			} catch {
				// // When persistence fails the entry still sits in the in-memory replayedBoss queue.
			}
		}
		for (const owner of Object.keys(this.team.members)) {
			if (owner === "boss") continue;
			if (this.waitBarriers.has(owner) || this.followUpBatcher.has(owner) || this.steerBatcher.has(owner)) {
				this.delivery.handoverWaitBarrier(owner, this.team.members[owner]?.department, { silent: true });
			}
		}
		// // Before pausing, flush each working member's usage so far into the active apportionment bucket, persisted with pause.json so it survives /reload or a restart.
		for (const name of workingMembers) {
			const gen = workingGenerations.get(name) ?? this.team.members[name]?.generation ?? 1;
			this.usageTracker.syncMember(name, gen, this.usageOf(name));
		}
		this.persistPauseState();

		// // Reported as part of the pause result: those turns keep running in their own foreground until it sees the shared pause.
		const foreignNote =
			foreignRunning.length > 0
				? ` ${foreignRunning.length} task(s) (${foreignRunning.join(", ")}) are running in another foreground; they cannot be aborted from here and keep running until that foreground notices the pause.`
				: "";
		const foreignNoteZh =
			foreignRunning.length > 0
				? ` ${foreignRunning.length} 项任务（${foreignRunning.join("、")}）正在另一个前台运行；本处无法中止，它们会继续运行直到该前台注意到暂停。`
				: "";

		const runningPromises = this.tasks.pausePendingTasks(new Set(taskSnapshot.map((t) => t.taskId)));
		const waitRunning = runningPromises.length > 0
			? new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, 10_000);
				timer.unref?.();
				void Promise.allSettled(runningPromises).finally(() => {
					clearTimeout(timer);
					resolve();
				});
			})
			: Promise.resolve();

		await Promise.allSettled([
			waitRunning,
			...talkOnlyMembers.map((name) => this.pool.abort(name)),
		]);
		await Promise.allSettled([...taskTargets].map((name) => this.pool.abort(name)));
		// // The abort may produce a final trailing usage or trigger settleDeliveredReport for a submitted ticket; after this sync, refresh the pause.json snapshot.
		for (const name of workingMembers) {
			const gen = workingGenerations.get(name) ?? this.team.members[name]?.generation ?? 1;
			this.usageTracker.syncMember(name, gen, this.usageOf(name));
		}
		let persistFailure: string | undefined;
		if (this.paused && !this.stopped && !this.closing) {
			const persisted = this.persistPauseState();
			if (!persisted.ok) persistFailure = persisted.error;
		}
		await Promise.allSettled(
			[...workingMembers]
				.filter((name) => this.worktrees.isBound(name))
				.map((name) => this.releaseWorktree(name)),
		);

		// // The roster must be re-read after the awaits above: the `this.reload()` at the top was placed before every await,
		// // so a new generation persisted by fire + same-name re-hire during that window is invisible to it, and writing the pause state from the stale team would land on the new generation.
		this.reload();
		const pausedNow: string[] = [];
		for (const name of workingMembers) {
			const member = this.team.members[name];
			if (!member) continue;
			if (this.stopped || this.closing) continue;
			// // A different generation is a different person: it does not inherit the previous generation's interrupted state (fire has already cleared the new generation's state normally).
			if ((member.generation ?? 1) !== workingGenerations.get(name)) continue;
			this.tracker.markPaused(name, primaryTaskByMember.get(name));
			pausedNow.push(name);
		}

		// // The summary only reports names whose pause state was really written, otherwise it would say "2 paused" while the tracker holds one interrupted.
		const pausedList = pausedNow;
		// Same notify path as the other summaries: codenames may come from a hand-edited team.json, so both halves are sanitized.
		const whoNames = pausedList.map((name) => `${sanitizeCellText(this.codenameOf(name))}(${sanitizeCellText(name)})`);
		const whoText = whoNames.length > 0 ? ` (${whoNames.join(", ")})` : "";
		const whoTextZh = whoNames.length > 0 ? `（${whoNames.join("、")}）` : "";
		const reasonSuffix = cleanReason ? ` (reason: ${cleanReason})` : "";
		const reasonSuffixZh = cleanReason ? `（原因：${cleanReason}）` : "";
		// // The count reports the merged full set (this round's in-flight plus last round's retry leftovers): all of them will be picked up on resume,
		// // and reporting only `taskSnapshot.length` would hide "1 item still waiting for retry" from the summary.
		// // With only retry members and nobody working, the summary must not say "everyone idle": work still waits for the next "continue" retry.
		const waiting = this.retryMembers.size;
		const summary = pausedList.length > 0
					? `Paused ${pausedList.length} working member(s)${whoText}; kept ${savedCount} in-flight task(s) and the current state${reasonSuffix}${waiting > 0 ? `, plus ${waiting} member(s) awaiting retry` : ""}; idle members stay idle. Call resume (or /steward resume) to continue.`
					: pauseBoss && savedCount === 0 && waiting === 0
						? `Paused boss${bgRunning > 0 ? ` and cancelled ${bgRunning} background task(s)` : ""}${reasonSuffix}. Call resume (or /steward resume) to continue.`
						: `Paused (nothing is running in this session${waiting > 0 ? `; ${waiting} member(s) will retry on the next "continue"` : ""}); kept ${savedCount} in-flight task(s)${reasonSuffix}. Call resume (or /steward resume) to continue.`;
		// The Chinese counterpart is built alongside the English `message` (which stays the only model-facing text): the zh CLI echo shows it verbatim.
		const summaryZh = pausedList.length > 0
					? `已暂停 ${pausedList.length} 名工作成员${whoTextZh}，保留 ${savedCount} 条在途任务与当前状态${reasonSuffixZh}${waiting > 0 ? `，另有 ${waiting} 名成员待重试` : ""}；空闲成员保持 idle。恢复时请调用 resume 或 /steward resume。`
					: pauseBoss && savedCount === 0 && waiting === 0
						? `已暂停 boss${bgRunning > 0 ? `并取消 ${bgRunning} 个后台任务` : ""}${reasonSuffixZh}。恢复时请调用 resume 或 /steward resume。`
						: `已暂停（本会话当前没有正在运行的工作${waiting > 0 ? `，另有 ${waiting} 名成员将在下次「继续」时重试` : ""}），保留 ${savedCount} 条在途任务${reasonSuffixZh}。恢复时请调用 resume 或 /steward resume。`;
		// * A pause that never reached the disk is still in effect for this session, but it dies with it: say so instead of reporting a clean pause.
		const persistNote = persistFailure
			? ` Warning: the pause state could not be written to disk (${persistFailure}); it only applies to this session and can be lost on restart.`
			: "";
		const persistNoteZh = persistFailure
			? ` 警告：暂停状态写入磁盘失败（${persistFailure}）；它只在本次会话内生效，重启后可能丢失。`
			: "";
		const finalSummary = `${summary}${foreignNote}${persistNote}`;
		const finalSummaryZh = `${summaryZh}${foreignNoteZh}${persistNoteZh}`;
		this.emitViz({
			kind: "message",
			from: "system",
			to: "boss",
			messageKind: "system",
			summary: finalSummary,
		});
		this.options.onChange?.();
		return {
			ok: true,
			pausedTasks: savedCount,
			pausedMembers: pausedList,
			...(this.bossPaused ? { bossPaused: true } : {}),
			message: finalSummary,
			messageZh: finalSummaryZh,
		};
	}

	/**
	 * Members whose ledger row is `active`/`queued` while nothing in this process owns them: their turn runs in another foreground.
	 *
	 * The local `pending` snapshot and the tracker both reflect only this process (a stale local `idle` is exactly the false "all members are idle"
	 * pause used to answer), so the ledger is the one cross-process evidence of running work. An unreadable ledger or a generation mismatch proves
	 * nothing and counts as idle.
	 */
	private foreignRunningMembers(locallyWorking: ReadonlySet<string>): string[] {
		const names: string[] = [];
		for (const name of Object.keys(this.team.members)) {
			if (locallyWorking.has(name) || !this.tracker.isForeignRun(name)) continue;
			const state = this.tracker.get(name)?.state;
			if (state === "running" || state === "waiting" || state === "stuck") names.push(name);
		}
		if (this.taskStore.readFault !== undefined) return names;
		const locallyPaused = new Set(this.pausedTasks.map((task) => task.taskId));
		for (const rec of this.assignedTasks.values()) {
			if (rec.state !== "active" && rec.state !== "queued") continue;
			// * A task this foreground already paused/aborted, or a run whose session id is ours, is local even when the tracker row has
			// * already gone idle: it must not be reported back as another foreground's in-flight work.
			if (locallyPaused.has(rec.taskId) || (this.options.sessionId !== undefined && rec.run?.sessionId === this.options.sessionId)) continue;
			const member = this.team.members[rec.target];
			if (!member || locallyWorking.has(rec.target) || names.includes(rec.target)) continue;
			if (rec.generation !== undefined && rec.generation !== (member.generation ?? 1)) continue;
			names.push(rec.target);
		}
		return names;
	}

	/** /** Resume paused work: only wake the members that were working before the pause (clear their old status block and inject the latest `[STEWARD ACTIVE]` block); idle members stay idle. */
	async resumeWork(): Promise<ResumeResult> {
		return this.withLifecycle(() => this.resumeWorkInner());
	}

	private async resumeWorkInner(): Promise<ResumeResult> {
		if (this.closing || this.stopped) {
			return {
				ok: false,
				resumedTasks: 0,
				resumedMembers: [],
				message: "steward is shut down or shutting down; cannot resume.",
				messageZh: "steward 已关闭或正在清理，无法恢复。",
			};
		}

		this.reload();
		const wasBossPaused = this.bossPaused;
		const hadBossFault = this.bossFault !== undefined;
		const savedTasks = [...this.pausedTasks];
		const savedTalkMembers = [...this.pausedTalkMembers];
		const retryNames = [...this.retryMembers.keys()];
		const diskTasks = this.resumableDiskTasks();

		if (
			!this.paused &&
			!wasBossPaused &&
			!hadBossFault &&
			savedTasks.length === 0 &&
			savedTalkMembers.length === 0 &&
			retryNames.length === 0 &&
			diskTasks.length === 0
		) {
			const resetIdle = this.clearIdleInterruptedMembers();
			if (resetIdle > 0) this.options.onChange?.();
			await this.retryDeferredTemporaryReleases();
			return {
				ok: true,
				resumedTasks: 0,
				resumedMembers: [],
				message:
					resetIdle > 0
											? `Nothing paused needs resuming; reset ${resetIdle} leftover interrupted member(s) with no in-flight task back to idle.`
						: "Nothing paused needs resuming.",
				messageZh:
					resetIdle > 0
						? `当前没有已暂停的工作需要恢复；已将 ${resetIdle} 名无在途工单的遗留中断成员复位为 idle。`
						: "当前没有已暂停的工作需要恢复。",
			};
		}

		// * A resume clears the team-wide switch for every foreground: the whole file goes, not only our own entries. It must succeed **before**
		// * anything is resumed: returning ok while the file is still on disk would leave the next foreground paused over work this session already
		// * woke up. Nothing is cleared in memory until the deletion is confirmed.
		const cleared = this.persistPauseState(true);
		if (!cleared.ok) {
			return {
				ok: false,
				resumedTasks: 0,
				resumedMembers: [],
				message: `Could not resume: the shared pause file could not be removed (${cleared.error}); the team stays paused and nothing was resumed.`,
				messageZh: `无法恢复：共享暂停文件删除失败（${cleared.error}）；团队保持暂停，未恢复任何工作。`,
			};
		}
		this.paused = false;
		this.pausedReason = undefined;
		this.bossPaused = false;
		this.bossFault = undefined;
		this.pausedTasks = [];
		this.pausedTalkMembers = [];
		this.pausedTalkOwners.clear();

		const beforePending = new Set(this.pending.keys());
		const resumedTasks = this.resumeTasksCore(savedTasks.length > 0 ? savedTasks : undefined);
		const resumedMemberSet = new Set<string>();
		for (const [taskId, task] of this.pending) {
			if (!beforePending.has(taskId)) resumedMemberSet.add(task.target);
		}
		// // `resumeTasks` only returns a count: tasks that never got a turn must be counted here, and failures written back into the pause snapshot for the next `resume`.
		// // The test must match the ledger precisely by taskId: using "this member still has an active task" would implicate another running task of the same member,
		// // and would also treat a `queued` failure as already resumed and drop it.
		// // The in-memory fallback is only needed without a sessionId: with a sessionId, `resumeOne`'s failure branch has already left the snapshot in tasks.json,
		// // and writing another copy back would make the next `resumeWork` resume the same task twice.
		// // `attempted` is the full set of tasks this round actually attempted to resume (snapshot + on-disk fallback); the two have different sources and must not be added up:
		// // without a session `savedTasks` is everything, with a session `savedTasks` is already empty and only `diskTasks` remains.
		const attempted = savedTasks.length > 0 ? savedTasks : diskTasks;
		const retryTasks = attempted.filter((task) => !this.pending.has(task.taskId) && this.isCurrentTask(task) && this.ledgerLive(task));
		// // With a sessionId, `resumeOne`'s failure branch has already left the snapshot in tasks.json; writing it back into memory would make the next `resumeWork`
		// // resume the same task twice.
		if (!this.options.sessionId && retryTasks.length > 0) this.pausedTasks = retryTasks;

		const wakePrompt = messageFrom("steward", "Work resumed; continue what was in progress before the pause (see the latest [STEWARD ACTIVE] block below for current state).");
		// // The generation is fixed the moment the list is obtained: earlier members in the loop need to await their wake-up, and later members may have been fired and re-hired
		// // meanwhile, so reading the generation "live" at that point would target the new generation instead.
		const savedGenerations = new Map<string, number>();
		for (const name of new Set([...savedTalkMembers, ...retryNames])) {
			const member = this.team.members[name];
			if (member) savedGenerations.set(name, member.generation ?? 1);
		}
		for (const name of savedGenerations.keys()) {
			if (!this.team.members[name] || resumedMemberSet.has(name)) {
				this.retryMembers.delete(name);
				continue;
			}
			if ((this.team.members[name].generation ?? 1) !== savedGenerations.get(name)) {
				// // Already re-hired: this wake-up request does not belong to the new generation; it neither succeeds nor stays for retry.
				this.retryMembers.delete(name);
				continue;
			}
			// // Leftovers of the old generation's name are pruned in place (same rule as `pruneRetryMembers`).
			if (this.retryMembers.has(name) && this.retryMembers.get(name) !== (this.team.members[name].generation ?? 1)) {
				this.retryMembers.delete(name);
				continue;
			}
			if (!this.retryMembers.has(name) && this.tracker.get(name)?.state === "idle") {
				this.retryMembers.delete(name);
				continue;
			}
			// // `begin` is placed after the state-sync await and before the real wake-up: state collection needs the entry to exist, and the only await before it
			// // is the re-hire window (`fire` + same-name re-hire, C10-b path A) — past that gate, the running state written belongs to the current generation.
			try {
				await this.syncMemberContext(name, true);
				// // The wake-up request is only valid for the generation captured when the list was obtained: if a re-hire (fire + same-name re-hire) happened during the previous await, the whole request is void.
				// // The contract of the re-hire branch is only "leave no trace": `fire`'s `drop()` has already removed the entry, so nothing writes a final state here, nothing fills in idle on its behalf
				// // (visibility belongs to the join flow's `markAlive`/`hydrateMember`), and above all `begin` must not write a fake running state.
				const gen = savedGenerations.get(name) ?? 1;
				// // The roster may have changed during the previous await, so it must be re-read before comparing generations; only the same generation is the target of this wake-up.
				// // "Off the roster" must be checked separately: when the member is missing, `undefined ?? 1` compares equal to the old generation 1 and would write an interrupted
				// // entry for someone who is not on the roster. The re-read itself can throw (disk read failure); catch it and keep deciding with the current snapshot.
				try {
					this.reload();
				} catch {
					// // A failed re-read does not change the decision: without a fresh snapshot we keep the current one.
				}
				const fresh = this.team.members[name];
				if (!fresh || (fresh.generation ?? 1) !== gen) {
					this.retryMembers.delete(name);
					continue;
				}
				await this.reconcileHomeBinding(name);
				this.tasks.ensureActiveUsageBuckets(name, gen, this.usageOf(name));
				this.tracker.begin(name, undefined, { resuming: true });
				await this.pool.insert(name, wakePrompt);
				// // The wake-up itself may also land in a re-hire window: a successful return from the old `insert` does not mean the current generation was woken.
				// // Without a fresh snapshot we keep the current one; the check must still run (same reason as the catch block above).
				try {
					this.reload();
				} catch {
					// // Keep using the current snapshot.
				}
				const after = this.team.members[name];
				if (!after || (after.generation ?? 1) !== gen) {
					// // This wake-up went to an old generation that no longer exists: it counts neither as "resumed" nor as a record for retry.
					this.retryMembers.delete(name);
					continue;
				}
				resumedMemberSet.add(name);
				this.retryMembers.delete(name);
			} catch (error) {
				// // A failure only leaves a retry record: `finish(name, ...)` would write "stopped/last task failed" semantics, so the retry chance must not be swallowed here.
				// // The generation is the one at the moment of failure (`savedGenerations` is already fixed); never use a live read of the new generation in place of the original one.
				const gen = savedGenerations.get(name) ?? 1;
				// // The re-read only compares generations: one more throw here would escape the whole `for` loop, leaving `retryMembers`/`markPaused`/
				// // the warning section all unexecuted — exactly reproducing the "new generation stained interrupted and pinned forever" bug this change fixes.
				try {
					this.reload();
				} catch {
					// // Caught: the check must always run.
				}
				const current = this.team.members[name];
				// // Re-hired or off the roster: this retry record belongs to an old generation that no longer exists; writing it would stain the current generation
				// // under the same name (`markPaused` writes entries by name) as "paused", and the next resume would wipe it as stale again.
				// // Likewise nothing fills in idle and no warning is raised: a re-hire is not the boss's problem, and a "resume failed" notice would be pure noise.
				if (!current || (current.generation ?? 1) !== gen) {
					this.retryMembers.delete(name);
					continue;
				}
				this.retryMembers.set(name, gen);
				this.tracker.markPaused(name);
				this.options.onWarning?.(`Restoring member ${name} failed; kept for retry: ${(error as Error).message}`);
			}
		}

		// // Resume wrap-up: any idle member currently `interrupted` (whether from a pause snapshot or from an unreconciled crash restart) with no in-flight tickets,
		// // no pending entry and not on the wake-up retry list is reset to `idle` with the interrupted wording cleared, so it cannot conflict with "idle members stay idle".
		// // `pending_review` means "submitted, awaiting review" and does not count as in flight — the member holds no work, so the interrupted state must not linger.
		this.clearIdleInterruptedMembers(resumedMemberSet);


		// // `resumeTasks` replays the handover ledger only when it really resumed tasks; a zero-task resume (tasks closed while paused, only talk)
		// // does not, so a paused manager returning to idle leaves the backlogged handovers undelivered. Replay here once on a successful wrap-up.
		// // The test must be `resumedTasks === 0`: a non-empty `resumedMemberSet` does not prove the ledger was delivered (a woken member is not a manager).
		if (resumedTasks === 0) {
			this.roster.replayHandovers();
			this.delivery.recoverPendingReceipts();
		}

		// Retry deferred temporary releases only after paused tasks/members above have been restored, so the retry cannot release a member that still owns resumed work.
		await this.retryDeferredTemporaryReleases();

		const resumedMembers = [...resumedMemberSet];
		const whoNames = resumedMembers.map((name) => `${sanitizeCellText(this.codenameOf(name))}(${sanitizeCellText(name)})`);
		const who = whoNames.join(", ");
		const whoZh = whoNames.join("、");
		const pendingRetry = [...this.retryMembers.keys()];
		// // The retry task count uses the set actually attempted this round (not `pausedTasks.length`, which is always 0 with a sessionId).
		const retryTaskCount = retryTasks.length;
		// // When A resumed and B still awaits retry both must be reported: reporting only the member count would hide "some tasks never started" from the summary.
		const retryNote = [
			pendingRetry.length > 0 ? `${pendingRetry.length} member(s) failed to wake` : "",
			retryTaskCount > 0 ? `${retryTaskCount} in-flight task(s) awaiting retry` : "",
		].filter((part) => part.length > 0).join(", ");
		const retryNoteZh = [
			pendingRetry.length > 0 ? `${pendingRetry.length} 名成员唤醒失败` : "",
			retryTaskCount > 0 ? `${retryTaskCount} 条在途任务待重试` : "",
		].filter((part) => part.length > 0).join("、");
		const retrySuffix = retryNote.length > 0 ? `; plus ${retryNote}` : "";
		const retrySuffixZh = retryNoteZh.length > 0 ? `；另有 ${retryNoteZh}` : "";
		const message = resumedMembers.length > 0
					? `Work resumed: re-injected the latest state block to wake ${resumedMembers.length} previously working member(s) (${who})${resumedTasks > 0 ? `, resumed ${resumedTasks} in-flight task(s)` : ""}${retrySuffix}; idle members stay idle.`
			: pendingRetry.length > 0 || retryTaskCount > 0
				? `Left the paused state, but ${pendingRetry.length} member(s) still failed to wake and ${retryTaskCount} in-flight task(s) are still awaiting retry; run resume again once fixed.`
				: wasBossPaused || hadBossFault
					? "Work resumed (boss resumed); idle members stay idle."
					: "Left the paused state (the paused members or tasks have ended/been removed); nothing left to wake; idle members stay idle.";
		// The Chinese counterpart is built alongside the English `message` (which stays the only model-facing text): the zh CLI echo shows it verbatim.
		const messageZh = resumedMembers.length > 0
			? `已恢复工作：重新注入最新状态块唤醒 ${resumedMembers.length} 名原工作成员（${whoZh}）${resumedTasks > 0 ? `，续跑 ${resumedTasks} 条在途任务` : ""}${retrySuffixZh}；空闲成员保持 idle。`
			: pendingRetry.length > 0 || retryTaskCount > 0
				? `已退出暂停，但仍有 ${pendingRetry.length} 名成员唤醒失败、${retryTaskCount} 条在途任务待重试；修好后请再次执行 resume。`
				: wasBossPaused || hadBossFault
					? "已恢复工作（boss 已恢复）；空闲成员保持 idle。"
					: "已退出暂停状态（暂停前的成员或任务已结束/移除），当前无待唤醒成员；空闲成员保持 idle。";

		this.emitViz({
			kind: "message",
			from: "system",
			to: "boss",
			messageKind: "system",
			summary: message,
		});
		this.options.onChange?.();
		return {
			ok: true,
			resumedTasks,
			resumedMembers,
			...(wasBossPaused || hadBossFault ? { bossResumed: true } : {}),
			message,
			messageZh,
		};
	}

	private pausedMemberNames(): string[] {
		const names = new Set<string>();
		for (const task of this.pausedTasks) {
			if (this.team.members[task.target]) names.add(task.target);
		}
		for (const name of this.pausedTalkMembers) {
			if (this.team.members[name]) names.add(name);
		}
		for (const name of this.retryMembers.keys()) {
			if (this.team.members[name]) names.add(name);
		}
		return [...names];
	}

	private prunePausedMembers(names: ReadonlySet<string>): void {
		this.prunePausedIdentities([...names].map((name) => ({ name })));
	}

	/**
	 *  * Drop paused entries by "`name` + generation": only the one in `identities`, and only the copy whose generation matches.
	 *
 *
	 *  * Why generations matter: after a same-name re-hire it is another person, and the new generation's retry record does not belong to the old generation being dropped
	 *  * (`pausedTasks` carries its own `generation`, and the value of `retryMembers` is the generation). `pausedTalkMembers` is a single global pause list, one pause has
	 *  * only one copy, so dropping by name is enough. When `generation` is omitted the name-level rule applies.
	 */
	private prunePausedIdentities(identities: readonly { name: string; generation?: number }[]): void {
		if (identities.length === 0) return;
		const exact = new Map(identities.map((identity) => [identity.name, identity.generation]));
		const hit = (name: string, generation: number | undefined): boolean => {
			if (!exact.has(name)) return false;
			const wanted = exact.get(name);
			return wanted === undefined || wanted === (generation ?? 1);
		};
		this.pausedTasks = this.pausedTasks.filter((task) => !hit(task.target, task.generation));
		this.pausedTalkMembers = this.pausedTalkMembers.filter((name) => !exact.has(name));
		for (const name of [...this.pausedTalkOwners.keys()]) if (!this.pausedTalkMembers.includes(name)) this.pausedTalkOwners.delete(name);
		for (const name of exact.keys()) {
			if (hit(name, this.retryMembers.get(name))) this.retryMembers.delete(name);
		}
		if (this.paused || existsSync(pauseStateFile(this.paths))) {
			this.persistPauseState();
		}
	}

	/**
	 *  * Drop retry records of members who left the roster or were re-hired: they belong to "the old generation's person" and must not count as "work to recover".
	 *  * `pauseWorkInner`'s early-return test and `resumeWorkInner`'s wake-up loop share this single rule.
	 */
	private pruneRetryMembers(): void {
		for (const [name, generation] of this.retryMembers) {
			const member = this.team.members[name];
			if (!member || (member.generation ?? 1) !== generation) this.retryMembers.delete(name);
		}
	}

	/**
	 *  * Member identities in this pause/retry snapshot, **with the generation at the moment of the pause**: leftovers of an old generation do not count as "this person was paused".
	 *
 *
	 *  * Why snapshot: after `/steward stop` succeeds the ledger has already been cleared precisely by taskId, so asking "does he have work" afterwards always answers
	 *  * "no"; and the pause snapshot itself is dropped during wrap-up. Both must be captured first, so the decision can be made before dropping the snapshot.
	 *
 *
	 *  * Why generations instead of a name set: during `await roster.stopWork` a member may be `fire`d and re-hired under the same name.
	 *  * With names only, wrap-up could only read the roster after the `await` (the new generation), so "generation 1 at snapshot time, generation 2 now"
	 *  * would be treated as one person and an unrelated new generation would be written as "stopped" (the same root cause as the C10 family).
	 *
 *
	 *  * This does **not** narrow the list: the request names codenames, and who is really stopped is resolved by `roster.stopWork` after its own reload,
	 *  * which may differ from what `locate()` saw at request time (a codename can be reassigned to someone else while waiting). The list is handed to the caller and
	 *  * intersected with the identities `roster.stopWork` really stopped; pairing always uses the generation captured here and never the new roster's generation to recognize an old person.
	 */
	private pausedSnapshotIdentities(): Map<string, number> {
		const found = new Map<string, number>();
		const add = (name: string, generation: number | undefined) => {
			const member = this.team.members[name];
			if (!member) return;
			const current = member.generation ?? 1;
			// // The snapshot carries "the generation at the pause moment": anyone whose generation does not match the queue/ledger record is not part of this snapshot.
			if ((generation ?? 1) !== current) return;
			found.set(name, current);
		};
		for (const task of this.pausedTasks) add(task.target, task.generation);
		for (const name of this.pausedTalkMembers) add(name, this.team.members[name]?.generation);
		for (const [name, generation] of this.retryMembers) add(name, generation);
		return found;
	}

	/**
	 *  * Members whose work was just stopped by stop: reset the interrupted written by `markPaused` to idle + "stopped" only when they are
	 *  * **really in this pause snapshot** and have no recoverable in-flight work left.
	 *
 *
	 *  * Why only the snapshot: `interrupted` has another source — leftovers from a previous process restart that cannot be reconciled.
	 *  * Such members were never paused by this round, and clearing them on stop would fake "they were stopped normally".
	 *  * Why still check the ledger: members of the same batch may hold other in-flight work (stopping clears only the taskIds caught this time),
	 *  * and resetting them to idle would make the panel say "idle" while they are actually running.
	 *  * Not using `|| state === "interrupted"`: that would also clear the two classes that must not be cleared.
	 */
	private settlePausedAfterStop(candidates: ReadonlyMap<string, number>): Set<string> {
		const settled = new Set<string>();
		if (candidates.size === 0) return settled;
		// // The ledger generation can only be matched from the `tasks.json` snapshot of the same taskId: `AssignedTaskRecord` itself carries no member generation
		// // (`assignerGeneration` is the dispatcher's; comparing it would swap the two sides).
		// // An unreadable ledger must not throw out of `stopWork`: by now `roster.stopWork` has already cleared the stopped rows, and the pause snapshot is the
		// // only thing left to prune — so degrade to an empty map (warn + skip this gate's fallback) instead of aborting the wrap-up and leaving cancelled
		// // tasks resumable on disk.
		let generations = new Map<string, number>();
		try {
			generations = new Map(readTasks(this.paths).map((task) => [task.taskId, task.generation]));
		} catch (error) {
			this.options.onWarning?.(`Task ledger unreadable; settling stop without the ledger generation gate: ${(error as Error).message}`);
		}
		for (const [name, snapshotGeneration] of candidates) {
			// // Skip one by one rather than returning: when another stop all interrupts this stop, entries already computed stay effective.
			// // What this gates is a **whole-process** shutdown (`stopped`/`closing`, when no state is written any more); "the target of this stop" does not rely on this field,
			// // it relies on the three identity gates below: snapshot generation + same-generation in-flight registration + same-generation ledger.
			if (this.stopped || this.closing) continue;
			// // Identity gate (one): the person from the snapshot is still on the roster. If he is fired and re-hired as a new generation during the stop window, this stops him.
			const member = this.team.members[name];
			if (!member) continue;
			const generation = member.generation ?? 1;
			// // Identity gate (two): the generation must equal the one at the pause moment. A different generation is not the same person and must not inherit the old generation's paused state.
			if (generation !== snapshotGeneration) continue;
			if (this.tracker.get(name)?.state !== "interrupted") continue;
			// // Only the current generation's in-flight registrations count: a pending entry left by an old generation is not this person and must not block the reset.
			if ([...this.pending.values()].some((task) => task.target === name && (task.generation ?? 1) === generation)) continue;
			// // The ledger side carries a generation gate too; prefer the unified ledger's `generation` and fall back to the journal when absent.
			if (this.assignedTasksOf(name).some((rec) => {
				if (rec.state !== "active" && rec.state !== "queued") return false;
				const recorded = rec.generation ?? generations.get(rec.taskId);
				return recorded === undefined ? true : recorded === generation;
			})) continue;
			// // `finish`'s `sessionStopped` branch clears the interrupted "paused" note along with it, so a "stopped" note follows right here.
			this.tracker.finish(name, NOTE_STOPPED, true);
			settled.add(name);
		}
		return settled;
	}

	/**
	 *  * Leftover pause snapshots that are still valid and worth picking up by the next `resume`: the member still exists, the generation is still current, the ledger is not settled.
	 *  * Entries with a "stale generation" or "already closed" are dropped — they must not count as work to save in this pause.
	 *
 *
	 *  * With a sessionId, a first resume failure only leaves the snapshot in `tasks.json` (the in-memory `pausedTasks` was emptied by that resume),
	 *  * so valid unresolved items on disk are a leftover source too: looking at memory alone would make the next `pauseWork` miss that entry,
	 *  * and the following `resumeTasks(savedTasks)` would filter the disk by the ids in the list and miss it (B permanently queued).
	 */
	private carriedRetryTasks(): ReloadTask[] {
		const valid = (task: ReloadTask) =>
			Boolean(this.team.members[task.target]) && this.isCurrentTask(task) && this.ledgerLive(task);
		const merged = new Map<string, ReloadTask>();
		for (const task of this.pausedTasks) if (valid(task)) merged.set(task.taskId, task);
		if (this.options.sessionId) {
			for (const task of this.resumableDiskTasks()) if (valid(task) && !merged.has(task.taskId)) merged.set(task.taskId, task);
		}
		return [...merged.values()];
	}

	/**
	 *  * Whether this task is still in flight in the ledger (`active` or `queued`).
	 *  * It must match precisely by taskId: matching only by member would let another running task of the same member make this failed one look resumed,
	 *  * and the whole `queued` class would be dropped by mistake.
	 */
	private ledgerLive(task: ReloadTask): boolean {
		// // When the member has left the roster (was fired) the ledger may not be cleaned on disk yet: a leftover snapshot must not count as "somebody still waits to resume".
		if (!this.team.members[task.target]) return false;
		return this.assignedTasksOf(task.target).some(
			(rec) => rec.taskId === task.taskId && (rec.state === "active" || rec.state === "queued"),
		);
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
		config: StewardConfig;
		path: string;
		scope: ConfigScope;
		dirtyMembers: number;
		codemodeChanged: boolean;
	} {
		const scope: ConfigScope = options?.scope ?? (this.paths.teamName !== DEFAULT_TEAM ? "team" : "project");
		const targetPath = resolveConfigScopePath(this.paths, scope, options?.globalConfigPath);
		const prevCodemode = this.config.codemode;
		const prevSandbox = this.config.readonlySandbox;
		const prevCompactionKey = JSON.stringify(this.config.memberCompaction);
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
		if (next.view) this.config.view = { ...next.view };
		else delete this.config.view;
		if (next.rack?.env) this.config.rack = { env: { ...next.rack.env } };
		else delete this.config.rack;
		if (next.gateQueue) this.config.gateQueue = { ...next.gateQueue };
		else delete this.config.gateQueue;
		this.acceptanceRunner.updateGateQueueConfig(this.config.gateQueue);

		this.pool.updateRuntimeSettings?.({
			rackSize: this.config.rackSize,
			codemode: this.config.codemode,
			readonlySandbox: this.config.readonlySandbox,
			memberCompaction: this.config.memberCompaction,
			rackEnv: this.config.rack?.env,
		});

		const codemodeChanged = this.config.codemode !== prevCodemode;
		const rackSessionChanged =
			codemodeChanged ||
			this.config.readonlySandbox !== prevSandbox ||
			JSON.stringify(this.config.memberCompaction) !== prevCompactionKey;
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

	/** /** Re-read the roster and approvals from disk (parse JSON only when the file stat changed). */
	reload(): Team {
		const nextTeamKey = fileStatKey(this.paths.team);
		if (nextTeamKey !== this.teamStatKey) {
			this.team = this.loadRoster();
			if (migrateDirect(this.team)) alignDepartments(this.team);
			this.teamStatKey = nextTeamKey;
		}
		const nextApprovalKey = fileStatKey(this.paths.approval);
		if (nextApprovalKey !== this.approvalStatKey) {
			this.approval = reconcileApproval(this.paths, this.config);
			this.approvalStatKey = nextApprovalKey;
		}
		this.tasks.reloadAssignedTasks();
		this.reloadPauseState();
		return this.team;
	}

	/**
	 * * Re-read the shared pause snapshot when another foreground changed it.
	 *
	 * `pause.json` is the team's only pause truth: this process's memory is a snapshot of it, so a resume done elsewhere must drop it here too
	 * (otherwise this session refuses dispatch/talk forever with nothing on disk backing it), and a pause done elsewhere must become visible here
	 * at the next entry check rather than only after a restart.
	 */
	private reloadPauseState(): void {
		const file = pauseStateFile(this.paths);
		const key = fileStatKey(file);
		// * The last write failed, so the file is stale or missing while this session really holds a pause: retry via compare-and-write
		// * against the failure baseline so we persist when nobody else touched the shared pause state, and abandon the stale retry
		// * (adopting disk truth) if another foreground paused or resumed in the meantime.
		const needsRetry = Boolean(this.pausePersistFailure) && (this.paused || this.pausedTasks.length > 0 || this.pausedTalkMembers.length > 0);
		if (key === this.pauseStatKey && !needsRetry) return;
		if (needsRetry) {
			const retried = this.persistPauseState(false, this.pausePersistBaseline);
			if (retried.ok && retried.abandoned) {
				this.pauseStatKey = fileStatKey(file);
				this.loadPauseState();
			}
			return;
		}
		this.pauseStatKey = key;
		this.loadPauseState();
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
			saveTeam(this.paths, this.team);
		} catch (error) {
			throw new Error(`Cannot save the roster: ${(error as Error).message}`);
		}
		this.teamStatKey = fileStatKey(this.paths.team);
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

	/** Effective permanent direct span for boss (unpooled direct staff + standing L1 managers + standing direct pools). */
	permanentDirectSpanCount(): number {
		this.reload();
		return permanentDirectSpan(this.team, "", directReportsOf(this.team, "boss")).spanCount;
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
		// // Who is in this pause snapshot, and with which generation, must be captured **before** stopping work: when `roster.stopWork` returns success the
		// // ledger has already been cleared precisely by taskId, and asking "does he still have work" afterwards always answers "no", unable to tell "already finished" from "just stopped".
		const snapshot = this.pausedSnapshotIdentities();
		const result = await this.roster.stopWork(target);
		if (result.ok) {
			// // The roster may have been changed during the stop window (re-hire/pause): the generation check depends on this freshly re-read copy.
			this.reload();
			// // "Who was really stopped this time" only trusts the identity snapshot `roster.stopWork` hands back itself (it uses a different roster than this one, so a
			// // later `locate` would guess wrong: when the request names a codename, the codename may have been reassigned during the wait). Candidates = pause snapshot ∩ really stopped identities,
			// // and **generations must be equal** — a different generation is not the same person; an empty intersection changes nothing at all.
			const acted = result.targets;
			const candidates = [...snapshot].reduce((found, [name, generation]) => {
				if (!acted?.some((target) => target.name === name && target.generation === generation)) return found;
				found.set(name, generation);
				return found;
			}, new Map<string, number>());
			// // The order is a hard requirement: `clearStoppedLedger` has already run inside `roster.stopWork`'s lock, so only now can we decide "is any
			// // recoverable work left"; the pause snapshot is dropped only further below, so this step can still see who is in it. Only reset when both hold.
			const settled = this.settlePausedAfterStop(candidates);
			if (all) {
				this.pausedTasks = [];
				this.pausedTalkMembers = [];
				this.pausedTalkOwners.clear();
				this.retryMembers.clear();
				// * Clearing the snapshot in memory alone leaves the shared file listing tasks that no longer exist: the next foreground reads it as
				// * "paused with N task(s) to resume" and wakes work that was just cancelled. The pause flag itself is kept - the team is still paused.
				const persisted = this.persistPauseState();
				if (!persisted.ok) {
					return {
						ok: result.ok,
						message: `${result.message} Warning: the pause state could not be updated on disk (${persisted.error}); a new foreground may still try to resume the cancelled work.`,
						...(result.messageZh ? { messageZh: `${result.messageZh} 警告：暂停状态更新磁盘失败（${persisted.error}）；新的前台可能仍会尝试恢复已取消的工作。` } : {}),
					};
				}
			} else {
				// // Drop the pause snapshot only for "the one really reset to idle": entries that still have in-flight work (and may still need resume),
				// // or that were re-hired/reassigned meanwhile, are left untouched — the snapshot is the only wake-up list for the next resume.
				this.prunePausedMembers(settled);
			}
		}
		// // Externally still only `{ ok, message, messageZh }`: `targets` holds the really stopped identities for internal wrap-up and never leaks to the command or view layer.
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
		// // Dropping the paused entry must use the identity of "the one really removed from the roster"; `locate` must not be called here first:
		// // `roster.fire` reloads and re-resolves the codename itself, and the codename may have been reassigned during the wait; when the two lookups diverge
		// // the name computed here is **somebody else's** — the dropped entry would belong to a member still on the roster and still paused,
		// // who could then never be woken again (`prunePausedMembers` is purely in memory, so a wrong drop takes effect immediately).
		if (options.archive === true) return this.fireArchived(names, actor, options.note, options.beforeCommit);
		const result = await this.roster.fire(names, actor);
		if (result.ok) this.prunePausedIdentities(result.targets ?? []);
		return result;
	}

	/**
	 * Fire members with temporary-release archive semantics (temporary pool auto-dissolution and `pool dissolve releaseMembers`):
	 * the same roster/ledger cleanup as `fire`, but the members are recorded in `archived` instead of a 30-min `recall` entry,
	 * matching temporary member / temporary department auto-release, so they cannot be recalled back.
	 */
	private async fireArchived(
		names: string[],
		actor = "boss",
		note?: string,
		beforeCommit?: (disk: Team) => void,
	): Promise<{ ok: boolean; message: string }> {
		this.reload();
		if (names.length === 0) return { ok: false, message: "fire needs at least one name" };
		const unique = [...new Set(names.map((raw) => locate(this.team, raw)?.name ?? raw))];
		for (const name of unique) {
			assertSafeName(name, "member name");
			if (!this.team.members[name]) return { ok: false, message: `unknown member: ${name}` };
		}
		const now = Date.now();
		const generations = unique.map((name) => ({ name, generation: this.team.members[name]?.generation ?? 1 }));
		const archives = unique.map((name) => {
			const member = this.team.members[name];
			if (!member) throw new Error(`unknown member: ${name}`);
			return collectArchiveForHost(
				this.host,
				member,
				"fire",
				now,
				now,
				`Temporary pool released ${member.codename}(${member.name}); archived without recall.`,
			);
		});
		const out = await stopMemberWorkForHost(this.host, unique, (stopped, assigned, targets) => {
			let fired: Member[] = [];
			let removedStopped: UnifiedTaskRecord[] = [];
			const cleanup = commitRosterChangeForHost(this.host, (disk) => {
				for (const target of generations) {
					const live = disk.members[target.name];
					if (!live || (live.generation ?? 1) !== target.generation) {
						throw new Error(`Roster changed: ${target.name} is now a different generation; temporary release was not executed`);
					}
				}
				beforeCommit?.(disk);
				fired = fireMembers(disk, this.paths, unique);
				const archivedMap = Object.assign(Object.create(null) as Record<string, number>, disk.archived);
				for (const member of fired) archivedMap[member.name] = now;
				disk.archived = archivedMap;
			}, () => {
				removedStopped = clearStoppedLedgerForHost(this.host, stopped, assigned);
			});
			flushStoppedTaskHistoryForHost(this.host, removedStopped, "member released with temporary pool; task stopped");
			const archived = flushArchivesForHost(this.host, archives);
			for (const member of fired) {
				this.host.handoverWaitBarrier(member.name, member.department);
				this.memberSnapshots.delete(member.name);
				this.wfChangesTracker.reset(member.name);
				this.pool.forget(member.name);
				this.tracker.drop(member.name);
			}
			const firedNames = new Set(fired.map((m) => m.name));
			this.worktrees.cleanupScratchWorktrees((entry) => Boolean(entry.owner && firedNames.has(entry.owner)));
			const actorLabel = actor === "system" ? "⚙ steward" : actor === "boss" ? "boss" : this.codenameOf(actor);
			this.host.emitViz({
				kind: "roster_event",
				action: "fired",
				names: [...firedNames],
				actor,
				actorLabel,
				details: fired.map((m) => ({ name: m.name, codename: m.codename, role: m.role, department: m.department })),
				note: note ?? (actor === "system" ? "temporary pool auto-dissolved" : "temporary pool release"),
			});
			if (actor !== "boss" && actor !== "system") this.host.markBossExternalStateChange();
			this.host.broadcastMemberContexts(false);
			this.host.checkWaitStalls();
			this.host.onChange();
			const list = fired.map((member) => `${member.codename}(${member.name})`).join(", ");
			return {
				ok: true as const,
				targets,
				message: [
					`Released ${list} (stopped running work${stopped.size ? `, cancelled ${stopped.size} task(s)` : ""})`,
					`Archived: ${archived.map((entry) => entry.path).join(", ")}`,
					...(cleanup ? [`⚠ Ledger cleanup incomplete (roster already applied; late/stale tasks may still sit in the ledger): ${cleanup.message}`] : []),
				].join("\n"),
			};
		}).catch((error: Error) => ({ ok: false as const, message: error.message }));
		if (out.ok) this.prunePausedIdentities(out.targets ?? []);
		return { ok: out.ok, message: out.message };
	}

	recalls(): Array<{ name: string; codename: string; department: string; deadline: number; reason: "fire" | "suspend" }> {
		return this.roster.recalls();
	}

	async suspendDepartment(department: string, note = ""): Promise<{
		ok: boolean;
		message: string;
		messageZh?: string;
		archive?: string;
		targets?: readonly StoppedTargetIdentity[];
	}> {
		// // Same as `fire`: dissolving a department removes members from the roster in bulk, so their paused entries (`pausedTasks`/`pausedTalkMembers`/
		// // `retryMembers`) must be dropped together by "person + generation", otherwise `hasPausedTasks()` stays true forever,
		// // the panel keeps showing "paused work waiting to resume", and `resume` keeps waiting for people no longer on the roster.
		const result = await this.roster.suspendDepartment(department, note);
		if (result.ok) this.prunePausedIdentities(result.targets ?? []);
		return result;
	}

	recall(target: string, options: { department?: boolean } = {}): Promise<{ ok: boolean; message: string; messageZh?: string }> {
		return this.roster.recall(target, options);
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
					this.loadPauseState();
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
		this.options.deliverToBoss(messageFrom("user", text), "steer");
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
		return this.delivery.announceToBoss(text, urgent, opts);
	}

	flushFollowUps(owner: string): boolean {
		return this.delivery.flushFollowUps(owner);
	}

	flushSteers(owner: string): boolean {
		return this.delivery.flushSteers(owner);
	}

	private readOptionalPauseFile(path: string): string | undefined {
		return readRegularFileSync(path);
	}

	/** /** Atomically persist the team's current pause state (keeping the pause and the talk-only member list across /reload and restarts), holding the state lock throughout so concurrent writes cannot overwrite it. */
	private persistPauseState(
		clearWholeFile = false,
		expectedBaseline?: { pauseContent: string | undefined; tombstoneContent: string | undefined },
	): { ok: true; abandoned?: boolean } | { ok: false; error: string } {
		const file = pauseStateFile(this.paths);
		const tombstone = `${file}.resumed`;
		try {
			let abandoned = false;
			withStateLock(this.paths, () => {
				// * Resume is a team-wide switch (there is one boolean, not a per-owner set): clearing it removes the file for every foreground
				// * and stamps a unique resume-generation tombstone so another foreground's failed pause write cannot replay and resurrect the pause.
				if (clearWholeFile) {
					rmSync(file, { force: true });
					try {
						writeJsonAtomic(tombstone, { version: 1, generation: randomUUID(), resumedAt: Date.now() });
					} catch {
						// Best-effort tombstone: pause.json is already deleted.
					}
					return;
				}
				// * Compare-and-write for failed-write replays: if another foreground modified `pause.json` or stamped a newer resume tombstone
				// * since our failure baseline, drop this stale replay and let the caller adopt the newer shared disk truth.
				if (expectedBaseline !== undefined) {
					const currentPause = this.readOptionalPauseFile(file);
					const currentTombstone = this.readOptionalPauseFile(tombstone);
					if (currentPause !== expectedBaseline.pauseContent || currentTombstone !== expectedBaseline.tombstoneContent) {
						abandoned = true;
						return;
					}
				}
				// * Pause merges with what the other foregrounds already wrote under the same lock instead of replacing it: two instances pausing
				// * different members at the same time must both end up in the file, otherwise the later write silently drops the earlier members
				// * and a new runtime can only resume the survivor.
				const merged = this.mergeForeignPauseEntries();
				// * Anything that is not a resume must only drop the entries of the members it pruned: with the team-wide flag off and our own
				// * snapshot empty, the file can still carry another foreground's entries or a legacy `talkMembers` list, and deleting the whole
				// * file would erase them. Only a truly empty union removes the file.
				if (!this.paused && merged.tasks.length === 0 && merged.talkMembers.length === 0) {
					rmSync(file, { force: true });
					return;
				}
				const usageSnapshot = this.usageTracker.exportSnapshot();
				writeJsonAtomic(file, {
					version: 1,
					paused: this.paused,
					...(this.pausedReason ? { reason: redactCommandSecrets(this.pausedReason) } : {}),
					...(this.bossPaused ? { bossPaused: true } : {}),
					...(this.bossFault ? { bossFault: sanitizeBossFault(this.bossFault) } : {}),
					tasks: merged.tasks,
					// * Preserve the owner tag each entry already carries: a legacy untagged talk member must stay untagged, and an entry written by another foreground keeps its own `by` instead of being re-labelled as ours.
					talkMembers: merged.talkMembers,
					...(usageSnapshot.members.length > 0 ? { usageSnapshot } : {}),
					updatedAt: Date.now(),
				});
				// * Later decisions (resume, `hasPausedTasks`) must see the same union that was just written, otherwise our own snapshot and the
				// * shared file disagree about who is paused.
				if (merged.added) {
					this.pausedTasks = merged.tasks;
					this.pausedTalkMembers = merged.talkMembers.map((entry) => entry.name);
					this.pausedTalkOwners.clear();
					for (const entry of merged.talkMembers) if (entry.by !== undefined) this.pausedTalkOwners.set(entry.name, entry.by);
				}
			});
			// * The key may only move on a real write: advancing it after a failed attempt would make `reloadPauseState` treat the stale (or
			// * missing) file as "already read" and leave the in-memory pause with nothing on disk behind it.
			this.pauseStatKey = fileStatKey(file);
			this.pausePersistFailure = undefined;
			this.pausePersistBaseline = undefined;
			return abandoned ? { ok: true, abandoned: true } : { ok: true };
		} catch (error) {
			// // The in-memory pause/resume flow still works without the file, but the caller must tell the user: this state dies with the session.
			this.pausePersistFailure = pausePersistMessage(error);
			// * Every failed write needs a baseline for the next retry's compare-and-write, including a failed clear: without it a retry would
			// * blindly rewrite the paused snapshot after another foreground already resumed (foreign tombstone) and resurrect the pause.
			if (expectedBaseline === undefined) {
				this.pausePersistBaseline = {
					pauseContent: this.readOptionalPauseFile(file),
					tombstoneContent: this.readOptionalPauseFile(tombstone),
				};
			}
			return { ok: false, error: this.pausePersistFailure };
		}
	}

	/** Tag one pause entry with the foreground that owns it; entries from the shared file keep the `by` they were written with. */
	private pauseEntryBy<T extends { by?: string }>(entry: T): T {
		const sessionId = this.options.sessionId;
		if (entry.by !== undefined || !sessionId) return entry;
		return { ...entry, by: sessionId };
	}

	/**
	 * Merge the entries this foreground paused with the ones already in `pause.json` (read inside the state lock by the caller).
	 *
	 * Ownership is "same task / same member name + generation": our snapshot wins for entries we own, the other foregrounds' entries are kept as-is.
	 * A corrupted or unreadable file is treated as empty - failing to persist the union must not turn a pause into an error.
	 */
	private mergeForeignPauseEntries(): { tasks: ReloadTask[]; talkMembers: { name: string; by?: string }[]; added: boolean } {
		const ours = this.pausedTasks.map((task) => this.pauseEntryBy(task as ReloadTask & { by?: string })) as ReloadTask[];
		const talk: { name: string; by?: string }[] = this.pausedTalkMembers.map((name) => {
			const by = this.pausedTalkOwners.get(name);
			return by !== undefined ? { name, by } : { name };
		});
		let foreign: { tasks: ReloadTask[]; talkMembers: { name: string; by?: string }[] } = { tasks: [], talkMembers: [] };
		try {
			const text = readRegularFileSync(pauseStateFile(this.paths));
			const raw = text === undefined ? undefined : (JSON.parse(text) as { version?: unknown; tasks?: unknown; talkMembers?: unknown });
			if (raw?.version === 1) {
				const other = (task: ReloadTask & { by?: string }): boolean =>
					typeof task?.taskId === "string" && typeof task?.target === "string" && Boolean(this.team.members[task.target]) && task.by !== this.options.sessionId;
				const talkName = (n: unknown): { name: string; by?: string } | undefined =>
					typeof n === "string"
						? { name: n }
						: n && typeof n === "object" && typeof (n as { name?: unknown }).name === "string"
							? { name: (n as { name: string }).name, by: (n as { by?: string }).by }
							: undefined;
				foreign = {
					tasks: Array.isArray(raw.tasks) ? (raw.tasks as ReloadTask[]).filter(other) : [],
					// * Same owner rule as the tasks: entries this foreground wrote are not re-merged (a fired member must stay dropped),
					// * entries from another foreground (or the legacy untagged form) are preserved.
					talkMembers: Array.isArray(raw.talkMembers)
						? (raw.talkMembers as unknown[])
								.map(talkName)
								.filter((e): e is { name: string; by?: string } => Boolean(e && this.team.members[e.name] && e.by !== this.options.sessionId))
						: [],
				};
			}
		} catch {
			// // Unreadable shared file: keep our own snapshot only.
		}
		const taskById = new Map<string, ReloadTask>();
		for (const task of ours) taskById.set(task.taskId, task);
		const talkByName = new Map<string, { name: string; by?: string }>();
		for (const entry of talk) talkByName.set(entry.name, entry);
		let added = false;
		for (const task of foreign.tasks) {
			if (taskById.has(task.taskId)) continue;
			taskById.set(task.taskId, task);
			added = true;
		}
		for (const entry of foreign.talkMembers) {
			if (!talkByName.has(entry.name)) {
				talkByName.set(entry.name, entry);
				added = true;
			}
		}
		return { tasks: [...taskById.values()], talkMembers: [...talkByName.values()], added };
	}

	/** /** Restore this team's unresolved pause state at startup or reload. */
	private loadPauseState(): void {
		const file = pauseStateFile(this.paths);
		// * A missing file is the truth "nothing is paused": keeping the old snapshot would leave this session paused forever after another
		// * foreground resumed (its resume removes the file), and a fresh pause would be overwritten by that stale snapshot.
		if (!existsSync(file)) {
			this.paused = false;
			this.pausedReason = undefined;
			this.bossPaused = false;
			this.bossFault = undefined;
			this.pausedTasks = [];
			this.pausedTalkMembers = [];
			this.pausedTalkOwners.clear();
			return;
		}
		const pauseText = readRegularFileSync(file);
		if (pauseText === undefined) {
			// A FIFO placeholder (or vanished file) reads as "nothing paused" without blocking.
			this.paused = false;
			this.pausedReason = undefined;
			this.bossPaused = false;
			this.bossFault = undefined;
			this.pausedTasks = [];
			this.pausedTalkMembers = [];
			this.pausedTalkOwners.clear();
			return;
		}
		try {
			const raw = JSON.parse(pauseText) as {
				version?: number;
				paused?: unknown;
				reason?: unknown;
				bossPaused?: unknown;
				bossFault?: unknown;
				tasks?: unknown;
				talkMembers?: unknown;
				usageSnapshot?: unknown;
			};
			if (raw?.version !== 1) return;
			const tasks = Array.isArray(raw.tasks)
				? (raw.tasks as ReloadTask[]).filter(
						(t) =>
							t &&
							typeof t.taskId === "string" &&
							typeof t.target === "string" &&
							Boolean(this.team.members[t.target]),
					)
				: [];
			// * Talk-only pause entries carry the foreground that wrote them (`{ name, by }`); plain strings are the legacy single-instance form.
			const talkEntries = Array.isArray(raw.talkMembers)
				? (raw.talkMembers as unknown[])
						.map((n): { name: string; by?: string } | undefined =>
							typeof n === "string"
								? { name: n }
								: n && typeof n === "object" && typeof (n as { name?: unknown }).name === "string"
									? { name: (n as { name: string }).name, ...(typeof (n as { by?: unknown }).by === "string" ? { by: (n as { by: string }).by } : {}) }
									: undefined,
						)
						.filter((e): e is { name: string; by?: string } => Boolean(e && this.team.members[e.name]))
				: [];
			const talkMembers = talkEntries.map((entry) => entry.name);
			if (raw.usageSnapshot !== undefined) {
				this.usageTracker.importSnapshot(raw.usageSnapshot, (taskId) => {
					if (this.taskStore.readFault !== undefined) return true;
					const rec = this.assignedTasks.get(taskId);
					return Boolean(rec && rec.metricStatus !== "done");
				});
			}
			// * The team-wide switch is `paused` alone: a file that only carries member entries (a member's own talk-only/retry pause) must not turn
			// * the whole team paused, while a pause written by any foreground still must. Entries from other foregrounds load exactly like our own, so a
			// * fresh instance can resume everything the file lists. An explicit `paused: false` with empty live entries also clears stale in-memory state.
			this.paused = raw.paused === true;
			// * Redact on read as well: a pause.json written by an older build (or another foreground) may still carry a raw secret, and its reason is injected into context verbatim.
			const rawReason = typeof raw.reason === "string" ? raw.reason.trim() : "";
			this.pausedReason = rawReason ? redactCommandSecrets(rawReason) : undefined;
			this.bossPaused = raw.bossPaused === true;
			this.bossFault = sanitizeBossFault(raw.bossFault);
			this.pausedTasks = tasks;
			this.pausedTalkMembers = talkMembers;
			this.pausedTalkOwners.clear();
			for (const entry of talkEntries) if (entry.by !== undefined) this.pausedTalkOwners.set(entry.name, entry.by);
		} catch {
			// // A corrupted pause-state file does not affect normal startup.
		}
	}

	/**
	 *  * After an ungraceful crash and restart (SIGKILL / OOM / WSL restart, no `pause.json` snapshot), backfill from the persisted `token-trace.jsonl`
	 *  * the pre-crash Token/Cost usage and real active time of tickets that are still open, so a resumed run does not record only the post-restart increment,
	 *
 * while the downtime gap is excluded at the same time.
	 *  *
	 *  * - Existing buckets (e.g. just restored from `pause.json`) are skipped and never double-counted;
	 *  * - truncated by the last `finishedAt` persisted in `metrics.jsonl` for the same `(member, taskId)`, so a rework round never backfills an old round twice;
	 *  * - tickets not yet submitted fall into the `suspended` bucket (settled when they resume into `active` or are closed directly), submitted tickets into the `reported` bucket.
	 */
	private rehydrateUsageFromTokenTrace(): void {
		if (this.assignedTasks.size === 0) return;
		const candidates: Array<{
			rec: AssignedTaskRecord;
			member: Member;
			generation: number;
		}> = [];
		for (const rec of this.assignedTasks.values()) {
			if (rec.target === "boss") continue;
			const member = this.team.members[rec.target];
			if (!member) continue;
			const generation = member.generation ?? 1;
			if (rec.generation !== undefined && rec.generation !== generation) continue;
			if (this.usageTracker.hasUnsettledBucket(rec.target, generation, rec.taskId)) continue;
			candidates.push({ rec, member, generation });
		}
		if (candidates.length === 0) return;

		let traces: TokenTraceRecord[];
		try {
			traces = readTokenTrace(this.paths);
		} catch {
			return;
		}
		if (traces.length === 0) return;

		const lastSettledByTask = new Map<string, number>();
		try {
			for (const m of readTaskMetrics(this.paths)) {
				const key = `${m.member}\0${m.taskId}`;
				const prev = lastSettledByTask.get(key);
				if (prev === undefined || m.finishedAt > prev) {
					lastSettledByTask.set(key, m.finishedAt);
				}
			}
		} catch {
			// // Conserve when old metrics cannot be read: only the createdAt lower bound is used for filtering.
		}

		for (const { rec, member, generation } of candidates) {
			const lastSettled = lastSettledByTask.get(`${rec.target}\0${rec.taskId}`);
			// // If metrics.jsonl already holds an earlier round of the same task (before rework, or with done already written), only backfill increments strictly later than lastSettled.
			const rehydrated = aggregatePreCrashTraceUsage(traces, {
				member: rec.target,
				generation,
				taskId: rec.taskId,
				...(lastSettled !== undefined ? { afterTs: lastSettled } : {}),
				...(rec.createdAt !== undefined ? { createdAt: rec.createdAt } : {}),
			});
			if (!rehydrated) continue;
			const startedAt = rec.run?.started?.at ?? rec.createdAt ?? rehydrated.startedAt;
			const model = resolveMemberModelConfig(member, this.config, this.defaultModel, this.team).model;
			this.usageTracker.seedRehydratedTask(
				rec.taskId,
				{
					member: rec.target,
					generation,
					role: member.role,
					department: member.department ?? "",
					...(model ? { model } : {}),
					worktree: Boolean(rec.worktreeBranch || this.worktreeOf(rec.taskId)),
					startedAt,
				},
				{ usage: rehydrated.usage, cost: rehydrated.cost },
				this.usageOf(rec.target),
				{
					priorDurationMs: rehydrated.activeDurationMs,
					reportedDone: rec.reportedDone === true,
				},
			);
		}
	}

	/** /** Under the state lock, deduplicate and append Boss's undelivered entries to the given buffer file (each entry gets a stable `persistedId`). */
	private writeBossBufferLocked(file: string, items: QueuedFollowUp[]): number {
		if (items.length === 0) return 0;
		return withStateLock(this.paths, () => {
			let existing: QueuedFollowUp[] = [];
			const text = readRegularFileSync(file);
			if (text !== undefined) {
				try {
					const parsed = JSON.parse(text) as { version?: number; items?: QueuedFollowUp[] };
					if (parsed?.version === 1 && Array.isArray(parsed.items)) {
						existing = parsed.items.filter((i) => i && typeof i.text === "string" && i.text.trim().length > 0);
					}
				} catch {
					existing = [];
				}
			}
			const existingIds = new Set<string>();
			for (const entry of existing) {
				if (!entry.persistedId) entry.persistedId = randomUUID();
				existingIds.add(entry.persistedId);
			}
			let added = 0;
			for (const item of items) {
				if (!item.persistedId) item.persistedId = randomUUID();
				if (existingIds.has(item.persistedId)) continue;
				existingIds.add(item.persistedId);
				existing.push({ ...item });
				added++;
			}
			writeJsonAtomic(file, { version: 1, items: existing, updatedAt: Date.now() });
			return added;
		});
	}

	/** /** On a non-reload shutdown or team switch: with a stable sessionId persist to the original session's file (same protocol, only the owning file differs), replayed only when the original session matches; an ad-hoc foreground falls back to the team-wide file. */
	persistBossBuffer(): number {
		const items = this.takeBossBuffer();
		if (items.length === 0) return 0;
		try {
			this.writeBossBufferLocked(this.bossBufferStoreFile(), items);
			return items.length;
		} catch {
			// // When persistence fails, put it back into memory instead of swallowing the message.
			this.restoreBossBuffer(items);
			return 0;
		}
	}

	/** /** Persistence target for the Boss undelivered buffer: with a stable sessionId use the session-owned file (only the original session can replay it), otherwise fall back to the team-wide file (compatible with ad-hoc foreground and historical records). */
	bossBufferStoreFile(): string {
		const sessionId = this.options.sessionId;
		return sessionId ? bossBufferOwnerFile(this.paths, sessionId) : bossBufferFile(this.paths);
	}

	/**
	 *  * Load the previously persisted boss undelivered buffer at startup or when switching back to a team.
	 *
 *
	 *  * The shared `boss-buffer.json` keeps its old semantics (any session's cold start may load it, for historical compatibility);
	 *  * the session-owned `boss-buffer.owner-<sessionId>.json` is only read when the original session constructs, a wrong session cannot see it.
	 *  * Deliberately nothing is deleted during construction: if the process crashes before delivery the on-disk buffer stays intact;
	 *  * entries are removed atomically by `persistedId` through `acknowledgePersistedBossBuffer` only after `flushFollowUps("boss")` really delivered them.
	 */
	private hydratePersistedBossBuffer(): void {
		const files = [bossBufferFile(this.paths)];
		const sessionId = this.options.sessionId;
		if (sessionId) files.push(bossBufferOwnerFile(this.paths, sessionId));
		for (const file of files) {
			const loaded = this.readBossBufferFile(file);
			if (loaded.length > 0) this.restoreBossBuffer(loaded);
		}
	}

	/** /** Read one boss buffer file (missing/corrupted returns empty), fill in old entries that lack `persistedId` and write it back. */
	private readBossBufferFile(file: string): QueuedFollowUp[] {
		try {
			return withStateLock(this.paths, () => {
				const text = readRegularFileSync(file);
				if (text === undefined) return [] as QueuedFollowUp[];
				const parsed = JSON.parse(text) as { version?: number; items?: QueuedFollowUp[] };
				if (parsed?.version !== 1 || !Array.isArray(parsed.items) || parsed.items.length === 0) {
					return [] as QueuedFollowUp[];
				}
				const valid = parsed.items.filter((i) => i && typeof i.text === "string" && i.text.trim().length > 0);
				let needsIdUpgrade = false;
				for (const item of valid) {
					if (!item.persistedId) {
						item.persistedId = randomUUID();
						needsIdUpgrade = true;
					}
				}
				if (needsIdUpgrade) {
					writeJsonAtomic(file, { version: 1, items: valid, updatedAt: Date.now() });
				}
				return valid;
			});
		} catch {
			// // A corrupted buffer file does not block startup.
			return [];
		}
	}

	/** /** After successful delivery to Boss, remove exactly the delivered entries by `persistedId` from the shared file and this session's owned file inside the state lock (concurrently appended undelivered entries are kept). */
	acknowledgePersistedBossBuffer(items: readonly QueuedFollowUp[]): void {
		const ackIds = new Set<string>();
		const collectIds = (list: readonly QueuedFollowUp[]): void => {
			for (const item of list) {
				if (item.persistedId) ackIds.add(item.persistedId);
				if (item.mergedItems?.length) collectIds(item.mergedItems);
			}
		};
		collectIds(items);
		if (ackIds.size === 0) return;
		const files = [bossBufferFile(this.paths)];
		const sessionId = this.options.sessionId;
		if (sessionId) files.push(bossBufferOwnerFile(this.paths, sessionId));
		for (const file of files) this.prunePersistedBossBuffer(file, ackIds);
	}

	/** /** Remove delivered entries by `persistedId` from one buffer file; an emptied file is deleted, concurrently appended undelivered entries are kept. */
	private prunePersistedBossBuffer(file: string, ackIds: ReadonlySet<string>): void {
		try {
			withStateLock(this.paths, () => {
				const text = readRegularFileSync(file);
				if (text === undefined) return;
				const parsed = JSON.parse(text) as { version?: number; items?: QueuedFollowUp[] };
				if (parsed?.version !== 1 || !Array.isArray(parsed.items)) {
					rmSync(file, { force: true });
					return;
				}
				const remaining = parsed.items.filter((i) => !(i?.persistedId && ackIds.has(i.persistedId)));
				if (remaining.length === 0) {
					// // Emptied means deleted: the shared file and the owned file share the same semantics, so the original session does not load it next time.
					rmSync(file, { force: true });
				} else {
					writeJsonAtomic(file, { version: 1, items: remaining, updatedAt: Date.now() });
				}
			});
		} catch {
			// // Cleanup failure does not affect messages already delivered.
		}
	}

	/** /** Take the barriers' collected receipts before pausing or shutting down, reusing the Boss replay queue's identity and acknowledgement mechanism. */
	private drainBossBarrierBuffer(): QueuedFollowUp[] {
		const released = this.waitBarriers.release("boss", "interrupted");
		return (released?.collected ?? []).map((item) => ({
			text: item.text,
			kind: "receipt",
			from: item.from,
			...(item.taskId ? { taskId: item.taskId } : {}),
			// The versioned marker must survive a queue switch / orderly stop: a version-less projection made the flush clear nothing and a restart double it.
			...(item.receiptVersion === undefined ? {} : { receiptVersion: item.receiptVersion }),
			...(item.department === undefined ? {} : { department: item.department }),
			...(item.guard ? { guard: item.guard } : {}),
			persistedId: randomUUID(),
		}));
	}

	/** Take Boss's raw undelivered entries for reload handover or shutdown persistence. The existing replay queue takes priority. */
	takeBossBuffer(options?: { keepBarrier?: boolean }): QueuedFollowUp[] {
		this.delivery.cancelIdleCoalesce("boss");
		const replayed = this.replayedBoss;
		this.replayedBoss = [];
		const keepBarrier = options?.keepBarrier === true || this.reloadPreservedBarrierOwners?.has("boss") === true;
		return [
			...replayed,
			...(keepBarrier ? [] : this.drainBossBarrierBuffer()),
			...this.steerBatcher.take("boss"),
			...this.followUpBatcher.take("boss"),
		];
	}

	/** /** Put entries brought back by reload handoff or a persisted buffer into the replay queue (deduplicated by `persistedId`, order preserved), waiting for the single delivery after the session is rebuilt. */
	restoreBossBuffer(items: readonly QueuedFollowUp[]): void {
		const seenIds = new Set<string>();
		for (const existing of this.replayedBoss) {
			if (existing.persistedId) seenIds.add(existing.persistedId);
		}
		for (const item of items) {
			if (item.persistedId && seenIds.has(item.persistedId)) continue;
			if (item.persistedId) seenIds.add(item.persistedId);
			this.replayedBoss.push(item);
		}
	}

	/** /** Take and refill of the replay queue; delivery semantics are handled uniformly in `DeliveryController.flushFollowUps`. */
	takeReplayedBoss(): QueuedFollowUp[] {
		const replayed = this.replayedBoss;
		this.replayedBoss = [];
		return replayed;
	}

	restoreReplayedBoss(items: readonly QueuedFollowUp[]): void {
		this.restoreBossBuffer(items);
	}

	/** Read-only view of the replay queue (replay dedupe must see copies that already sit there). */
	peekReplayedBoss(): readonly QueuedFollowUp[] {
		return this.replayedBoss;
	}

	/** Transform or evict items from the Boss replay queue and return dropped items. */
	pruneReplayedBoss(transform: (item: QueuedFollowUp) => FollowUpPruneResult): QueuedFollowUp[] {
		if (this.replayedBoss.length === 0) return [];
		const kept: QueuedFollowUp[] = [];
		const dropped: QueuedFollowUp[] = [];
		for (const item of this.replayedBoss) {
			const res = transform(item);
			if (res.keep) kept.push(res.keep);
			if (res.dropped.length > 0) dropped.push(...res.dropped);
		}
		this.replayedBoss = kept;
		return dropped;
	}

	/** /** One replay delivery after the session is rebuilt: the same semantics as a regular flush (merge, backfill on failure, clear on success). */
	flushReplayedBoss(): boolean {
		return this.flushFollowUps("boss");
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
							},
						},
					);
					if (!cleanThroughout) {
						notifiedReceipt = statusUnknown
							? `${notifiedReceipt}\n[steward] Recorded as working-directory verification only: snapshot working tree cleanliness could not be confirmed (not attributed to Git tree ${meta.treeSha.slice(0, 8)}).`
							: `${notifiedReceipt}\n[steward] Recorded as working-directory verification only: snapshot working tree had uncommitted changes (not attributed to clean Git tree ${meta.treeSha.slice(0, 8)}).`;
					}
				} else if (fp && task.startFingerprint && (!commitMatches || !fingerprintMatches || !treeMatches)) {
					notifiedReceipt = `${notifiedReceipt}\n[steward] Verification not recorded: snapshot content changed while ${task.id} was running.`;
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
				recordTaskVerification(this.paths, task.taskId, {
					command: task.command,
					relCwd: ".",
					fingerprint: fp,
					...(contentDigest ? { contentDigest } : {}),
					ok: task.status === "passed",
					exitCode: task.exitCode ?? null,
					durationMs: Math.max(0, (task.finishedAt ?? Date.now()) - task.startedAt),
					source: "bg",
					actor: task.owner,
					...(bgSummary.length > 0 ? { summary: bgSummary } : {}),
					...(task.logFile ? { logPath: relative(this.cwd, task.logFile) } : {}),
					at: task.finishedAt ?? Date.now(),
				});
			} else if (fp && task.startFingerprint && (!commitMatches || !fingerprintMatches)) {
				// The worktree content changed mid-run: never record a PASS/FAIL for content the command did not execute.
				notifiedReceipt = `${receiptText}\n[steward] Verification not recorded: worktree content changed while ${task.id} was running.`;
				incrementOpsCounters(this.paths, { verificationsExpired: 1 });
			}
		}
		if (this.completedBgReceiptIds.has(task.id) || this.acknowledgedBgTasks.has(task.id)) return;
		if (this.completedBgReceiptIds.size >= 256) {
			const oldest = this.completedBgReceiptIds.values().next();
			if (!oldest.done) this.completedBgReceiptIds.delete(oldest.value);
		}
		this.completedBgReceiptIds.add(task.id);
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
				from: "steward",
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
		return {
			cwd: this.cwd,
			paths: this.paths,
			team: this.team,
			assignedTasks: this.assignedTasks,
			closing: this.closing,
			stopped: this.stopped,
			isPaused: this.isPaused,
			sandboxed: this.sandboxed,
			bgTasks: this.bgTasks,
			waitBarriers: this.waitBarriers,
			reload: () => this.reload(),
			reloadAssignedTasks: () => this.tasks.reloadAssignedTasks(),
			worktreeOf: (id) => this.worktrees.worktreeOf(id),
			departmentWorktreeOf: (dept) => this.worktrees.departmentWorktreeOf(dept),
			resolveWorktreeDepartment: (wt) => this.resolveWorktreeDepartment(wt),
			blockedFromEditing: () => this.blockedFromEditing(),
			shellGate: (cmd, sandboxed) => this.shellGate(cmd, sandboxed),
			noteAcknowledgedBgTask: (id) => this.noteAcknowledgedBgTask(id),
			deliverBarrierRelease: (entry, triggerId) => this.delivery.deliverBarrierRelease(entry, triggerId),
			onChange: () => this.options.onChange?.(),
			checkWaitStalls: (skipOwners) => this.checkWaitStalls(skipOwners),
			retryDeferredTemporaryReleases: (owner) => this.retryDeferredTemporaryReleases(owner),
		};
	}

	private notesHost(): RuntimeNotesHost {
		return {
			paths: this.paths,
			team: this.team,
			assignedTasks: this.assignedTasks,
			reload: () => this.reload(),
			reloadAssignedTasks: () => this.tasks.reloadAssignedTasks(),
			mutateAssignedTasks: (mutate, options) => this.tasks.mutateAssignedTasks(mutate, options),
			codenameOf: (name) => this.codenameOf(name),
			syncMemberContext: (member, force) => this.syncMemberContext(member, force),
			emitViz: (event) => this.emitViz(event),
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
		return executeMemberNoteForHost(this.notesHost(), actor, event);
	}

	async handleMemberRpc(member: string, request: MemberRpcPayload): Promise<MemberRpcReply> {
		if (this.stopped || this.closing) {
			return { ok: false, text: "steward is shut down" };
		}
		const sender = this.reload().members[member];
		if (!sender || (request.generation !== undefined && request.generation !== (sender.generation ?? 1))) {
			return { ok: false, text: "Member session has expired or its generation is stale" };
		}
		const actor: MemberIdentity = { name: sender.name, generation: sender.generation ?? 1 };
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
	private observeMemberVerification(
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
			onChange: () => this.options.onChange?.(),
		};
	}

	createWf(
		actor: string,
		params: BossCreateWfParams | MemberCreateWfParams,
		options?: { actorGeneration?: number },
	): Promise<CreateWfResult> {
		return createWfForHost(this.host, this.workflowEngineHooks(), actor, params, options);
	}

	updateWf(
		actor: string,
		params: BossUpdateWfParams | MemberUpdateWfParams,
		options?: { actorGeneration?: number },
	): Promise<UpdateWfResult> {
		return updateWfForHost(this.host, this.workflowEngineHooks(), actor, params, options);
	}

	finishWf(
		actor: string,
		params: BossFinishWfParams | MemberFinishWfParams,
		options?: { actorGeneration?: number },
	): Promise<FinishWfResult> {
		return finishWfForHost(this.host, this.workflowEngineHooks(), actor, params, options);
	}

	getWfText(actor = "boss", params: BossGetWfParams | MemberGetWfParams = {}): string {
		return getWfTextForHost(this.host, this.workflowEngineHooks(), actor, params);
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
				armBossTailAlertWake: () => this.delivery.armTailAlertWake("boss"),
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

	/** /** Reset `interrupted` idle members that have no in-flight/queued ticket and no retry registration back to `idle` (no session wake-up, no ledger change). */
	private clearIdleInterruptedMembers(skip?: ReadonlySet<string>): number {
		let cleared = 0;
		for (const name of Object.keys(this.team.members)) {
			if (skip?.has(name)) continue;
			if (this.retryMembers.has(name)) continue;
			if (this.tracker.get(name)?.state !== "interrupted") continue;
			if ([...this.pending.values()].some((task) => task.target === name)) continue;
			if (this.assignedTasksOf(name).some((rec) => !rec.waitingDependency && (rec.state === "active" || rec.state === "queued"))) continue;
			this.tracker.finish(name, undefined, true);
			cleared += 1;
		}
		return cleared;
	}

	hasWaitBarrier(owner: string): boolean {
		return this.waitBarriers.has(owner);
	}

	private restoreWaitStateAfterReload(waitState: ReloadWaitState): void {
		const waitingByMember = new Map<string, ReloadWaitingMember>();
		for (const wm of waitState.members) {
			const member = this.team.members[wm.member];
			if (!member || (member.generation ?? 1) !== wm.generation) continue;
			waitingByMember.set(wm.member, wm);
		}
		for (const snap of waitState.barriers) {
			if (snap.owner !== "boss" && !waitingByMember.has(snap.owner)) continue;
			const runningBgIds = new Set(this.bgTasks.runningIdsOf(snap.owner));
			const activeRemaining = snap.remaining.filter(
				(id) =>
					this.pending.has(id) ||
					this.hasActiveWorkflowForOwner(snap.owner, id) ||
					runningBgIds.has(id),
			);
			const restored = this.waitBarriers.restore({ ...snap, remaining: activeRemaining });
			if (restored && snap.mode === "all" && activeRemaining.length === 0) {
				// All awaited targets already settled before/during reload: release any buffered receipts cleanly.
				this.releaseWaitBarrier(snap.owner, "interrupted", true);
			}
		}
		// Restore wait timers for waiting members who have no pending task (e.g. a wait entered during a direct `talk` turn).
		const pendingTargets = new Set<string>();
		for (const task of this.pending.values()) pendingTargets.add(task.target);
		for (const wm of waitingByMember.values()) {
			if (pendingTargets.has(wm.member)) continue;
			const hasSubordinateWork =
				this.waitBarriers.has(wm.member) ||
				this.hasActiveWorkflowForOwner(wm.member) ||
				[...this.pending.values()].some((t) => t.assigner === wm.member);
			if (!hasSubordinateWork) continue;
			void this.pool.restoreBareWait?.(wm.member, wm.remainingSeconds, wm.notifyHost).catch(() => {});
		}
	}

	private resumeTasksCore(interrupted?: readonly ReloadTask[], waitState?: ReloadWaitState): number {
		const resumed = this.tasks.resumeTasks(interrupted, waitState);
		this.tasks.reconcileDependentTasks();
		this.drainPoolQueue();
		resumeRunningWorkflowGatesForHost(this.host, this.workflowEngineHooks());
		if (waitState) {
			// Restore wait barriers BEFORE replaying handovers / pending receipts so buffered receipts stay held.
			this.restoreWaitStateAfterReload(waitState);
		}
		if (resumed > 0) {
			this.roster.replayHandovers();
			this.delivery.recoverPendingReceipts();
		}
		return resumed;
	}

	resumeTasks(interrupted?: readonly ReloadTask[], waitState?: ReloadWaitState): number {
		const resumed = this.resumeTasksCore(interrupted, waitState);
		if (!this.paused && this.pausedTalkMembers.length === 0 && this.retryMembers.size === 0) {
			this.clearIdleInterruptedMembers();
		}
		return resumed;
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

	// // ---- Member dynamic `[STEWARD ACTIVE]` status blocks and rack lifecycle ----

	setBossState(state: string, options?: { skipTailWake?: boolean }): void {
		if (state === "running") {
			this.delivery.cancelIdleCoalesce("boss");
			this.delivery.cancelTailAlertWake();
		}
		if (this.bossLiveState === state) return;
		const prev = this.bossLiveState;
		this.bossLiveState = state;
		this.wakingWaiters.delete("boss");
		if (state === "idle" || (state === "running" && prev === "waiting")) {
			this.awaitingReplyTargets.delete("boss");
		}
		if (state === "waiting" || state === "idle") {
			this.checkWaitStalls();
			if (this.started && prev === "running" && !options?.skipTailWake) {
				this.delivery.armTailAlertWake("boss");
			}
		}
		// // Boss's live state is no longer written into the member `[TEAM]` or the scope, so boss starting and stopping every turn does not broadcast to everyone and break the member cache.
	}

	noteAwaitingReply(from: string, target: string): void {
		if (!from || !target || from === target) return;
		let set = this.awaitingReplyTargets.get(from);
		if (!set) {
			set = new Set<string>();
			this.awaitingReplyTargets.set(from, set);
		}
		set.add(target);
		// // `from` has just talked to / reported to `target`: if `target` was waiting for `from`'s reply, drop that old edge.
		const reverse = this.awaitingReplyTargets.get(target);
		if (reverse) {
			reverse.delete(from);
			if (reverse.size === 0) this.awaitingReplyTargets.delete(target);
		}
	}

	markTalkDeliveryInFlight(target: string, active: boolean): void {
		if (!target) return;
		const cur = this.talkDeliveriesInFlight.get(target) ?? 0;
		if (active) {
			this.talkDeliveriesInFlight.set(target, cur + 1);
		} else if (cur <= 1) {
			this.talkDeliveriesInFlight.delete(target);
		} else {
			this.talkDeliveriesInFlight.set(target, cur - 1);
		}
	}

	markWorkflowEffectInFlight(wfId: string, owner: string, active: boolean): void {
		if (!wfId) return;
		const cur = this.workflowEffectsInFlight.get(wfId);
		if (active) {
			this.workflowEffectsInFlight.set(wfId, { owner: owner || cur?.owner || "boss", count: (cur?.count ?? 0) + 1 });
		} else if (!cur || cur.count <= 1) {
			this.workflowEffectsInFlight.delete(wfId);
		} else {
			this.workflowEffectsInFlight.set(wfId, { owner: cur.owner, count: cur.count - 1 });
		}
	}

	/**
	 *  * Event-driven check for the two kinds of stall in the current wait graph:
	 *  * 1. Circular-wait deadlock (e.g. `A -> B -> A`): immediately wake the highest-ranked party in the cycle;
	 *  * 2. Isolated idle wait (every target being waited on is back to `idle`/gone and has no task to run): immediately wake the idle waiter instead of letting it sit up to the 1-hour fallback.
	 */
	checkWaitStalls(justWoken?: ReadonlySet<string>): void {
		if (justWoken) {
			for (const owner of justWoken) this.wakingWaiters.add(owner);
		}
		if (this.stopped || this.closing || this.paused) return;
		const waiters = new Set<string>();
		// // When boss itself still has buffered/replay receipts waiting to be flushed, this is not an isolated idle wait (it will be woken by settlement shortly).
		if (
			this.bossLiveState === "waiting" &&
			!this.steerBatcher.has("boss") &&
			!this.followUpBatcher.has("boss") &&
			this.replayedBoss.length === 0
		) {
			waiters.add("boss");
		}
		for (const st of this.tracker.all()) {
			if (
				st.state === "waiting" &&
				this.team.members[st.name] &&
				!this.stoppingMembers.has(st.name) &&
				!this.pausedTarget(st.name) &&
				!this.steerBatcher.has(st.name) &&
				!this.followUpBatcher.has(st.name)
			) {
				waiters.add(st.name);
			}
		}
		if (waiters.size === 0) return;

		const activeNodes = new Set<string>();
		if (this.bossLiveState === "running" || this.steerBatcher.has("boss") || this.followUpBatcher.has("boss")) {
			activeNodes.add("boss");
		}
		for (const st of this.tracker.all()) {
			if (st.state === "running" && this.team.members[st.name]) activeNodes.add(st.name);
		}
		for (const job of this.pending.values()) {
			if (this.team.members[job.target]) activeNodes.add(job.target);
		}
		for (const [target, count] of this.talkDeliveriesInFlight) {
			if (count > 0 && (target === "boss" || this.team.members[target])) activeNodes.add(target);
		}
		for (const name of Object.keys(this.team.members)) {
			if (this.followUpBatcher.has(name) || this.steerBatcher.has(name)) activeNodes.add(name);
		}

		const pendingApp = this.pendingApproval();
		if (pendingApp) {
			activeNodes.add("__approval__");
		}
		const ownerBgIds = new Map<string, string[]>();
		for (const owner of waiters) {
			const bgIds = this.bgTasks.runningIdsOf(owner);
			ownerBgIds.set(owner, bgIds);
			for (const bgId of bgIds) {
				activeNodes.add(`__bg__:${owner}:${bgId}`);
			}
		}
		for (const [wfId, fxState] of this.workflowEffectsInFlight) {
			if (fxState.count > 0) activeNodes.add(`__wf_fx__:${wfId}`);
		}

		let liveWorkflows: Record<string, import("./graph-model.js").GraphWorkflowRecord> = {};
		try {
			liveWorkflows = readWorkflowLedger(this.paths).workflows;
		} catch {
			// Best-effort ledger read; fall back to member/bg stall detection.
		}

		const edges = new Map<string, string[]>();
		const priority = new Map<string, number>();
		const modes = new Map<string, WaitMode>();
		for (const owner of waiters) {
			priority.set(owner, owner === "boss" ? 3 : this.team.members[owner]?.role === "manager" ? 2 : 1);
			const barrier = this.waitBarriers.get(owner);
			// // An active mode="all" barrier must wait for every target; a default wait or mode="any" event filter follows wait(any) semantics,
			// // where one advancing target wakes it, so as long as another advancing path exists on the cycle it is not a deadlock.
			modes.set(owner, barrier && barrier.mode === "all" && barrier.remaining.size > 0 ? "all" : "any");
			edges.set(
				owner,
				this.waitStallTargetsOf(owner, barrier, ownerBgIds.get(owner) ?? [], pendingApp, liveWorkflows, activeNodes),
			);
		}

		const stalls = detectWaitStalls({ waiters, activeNodes, edges, priority, modes });
		for (const stall of stalls) {
			const target = stall.kind === "deadlock" ? stall.breaker : stall.waiter;
			if (this.wakingWaiters.has(target)) continue;
			if (this.delivery.hasIdleCoalesce(target)) continue;
			if (target !== "boss" && (this.stoppingMembers.has(target) || this.pausedTarget(target))) continue;
			this.wakingWaiters.add(target);

			const released = this.waitBarriers.release(target, "interrupted");
			const buffered = released?.text;
			const releasedDone = (released?.collected ?? [])
				.filter((item): item is typeof item & { taskId: string; receiptVersion: number } =>
					Boolean(item.taskId) && item.receiptVersion !== undefined,
				)
				.map((item) => ({ taskId: item.taskId, version: item.receiptVersion }));
			let notice: string;
			if (stall.kind === "deadlock") {
				const chain = stall.cycle.map((n) => (n === "boss" ? "boss" : this.codenameOf(n))).join(" → ");
				notice = `[steward DEADLOCK WARNING] Circular wait detected (${chain}); all parties are waiting and will not advance on their own, so you were woken early to break the deadlock — decide, reply, or continue the task directly.`;
			} else {
				notice = "[steward WAIT OVER] The tasks or conversation partners you were waiting for are no longer in flight (they ended or are idle, so no further receipt will arrive); you were woken early — check the current state and continue.";
			}
			const payload = buffered ? `${notice}\n\n${buffered}` : notice;
			if (target === "boss") {
				this.delivery.deliverBossDirect(payload, true, releasedDone.length ? { receiptsDone: releasedDone } : undefined);
			} else {
				this.delivery.deliverMemberDirect(target, payload, {
					from: "steward",
					department: this.team.members[target]?.department,
					...(releasedDone.length ? { receiptsDone: releasedDone } : {}),
				});
			}
		}
	}

	memberContextOf(name: string, reanchor = false): MemberContextBlock | null {
		const member = this.team.members[name];
		if (!member) return null;
		// // The ledger's unreadable state must be refreshed from disk every turn: the member block's task area must also say "unreadable" explicitly, and revert to the normal block as soon as it is repaired.
		this.tasks.reloadAssignedTasks();
		const dept = departmentOf(member);
		const isHead = Boolean(dept && member.role === "manager" && departmentBy(this.team, dept)?.manager === member.name);
		let board: string;
		let boardPath: string;
		let parentBoard: string | undefined;
		let parentBoardLabel: string | undefined;
		let parentBoardPath: string | undefined;
		if (!dept) {
			board = this.readBoard();
			boardPath = this.paths.board;
		} else {
			board = this.readDepartmentBoard(dept);
			boardPath = departmentBoardFile(this.paths, dept);
			if (isHead) {
				const parentDept = parentOf(this.team, dept);
				if (parentDept) {
					parentBoard = this.readDepartmentBoard(parentDept);
					parentBoardLabel = `superior "${parentDept}" board`;
					parentBoardPath = departmentBoardFile(this.paths, parentDept);
				} else {
					parentBoard = this.readBoard();
					parentBoardLabel = "root board";
					parentBoardPath = this.paths.board;
				}
			}
		}
		const notes = this.readNotes(name);
		let factsText = "";
		try {
			factsText = formatFacts(readFacts(this.paths));
		} catch {
			factsText = "";
		}
		let historyById: ReadonlyMap<string, { title?: string; text: string }> | undefined;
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
			if (!historyById) {
				try {
					// Full history: an old parent task must still resolve its title after the 200-row display window.
					historyById = readTaskHistoryMap(this.paths, true);
				} catch {
					historyById = new Map();
				}
			}
			const hist = historyById.get(parentTaskId);
			if (!hist) return {};
			const parentTitle = deriveTaskTitle(hist.title, hist.text);
			return parentTitle ? { parentTitle } : {};
		};
		const wfLedger = readWorkflowLedger(this.paths);
		const visibleRows = this.assignedTasksOf(name)
			// A rehired generation must not see the predecessor's unclosed rows in its own `[TASKS]` block (they stay in the ledger and the
			// superior can still accept the earlier deliverable by task id); legacy rows without a generation stay visible.
			// Tasks still waiting on upstream dependencies (`waitingDependency === true`) are hidden from the target until activated.
			.filter((rec) => rec.waitingDependency !== true && (rec.generation === undefined || rec.generation === member.generation));
		const workflowBoards: WorkflowBoardEntry[] = [];
		if (member.role !== "explorer") {
			const seenBoardIds = new Set<string>();
			const addWorkflowBoard = (candidateId: string | undefined): void => {
				const id = candidateId?.trim();
				if (!id || seenBoardIds.has(id)) return;
				const wfEntry = ownWorkflow(wfLedger, id);
				const content = wfEntry?.board?.trim() || this.assignedTasks.get(id)?.board?.trim() || "";
				if (!content) return;
				seenBoardIds.add(id);
				workflowBoards.push({ wfId: id, content });
			};
			const orderedActionable = [
				...visibleRows.filter((r) => r.state === "active"),
				...visibleRows.filter((r) => r.state === "queued"),
			];
			for (const rec of orderedActionable) {
				if (rec.independent === true) continue;
				addWorkflowBoard(rec.workflowId);
				addWorkflowBoard(rec.parentTaskId);
				addWorkflowBoard(rec.rootTaskId);
				if (!rec.workflowId) addWorkflowBoard(rec.taskId);
			}
		}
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
			statuses: this.tracker.all(),
			bossState: this.bossLiveState,
			paths: this.paths,
			board,
			boardPath,
			...(parentBoard !== undefined ? { parentBoard, parentBoardLabel, parentBoardPath } : {}),
			...(workflowBoards.length > 0 ? { workflowBoards } : {}),
			notes,
			facts: factsText,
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
		for (const name of Object.keys(this.team.members)) {
			void this.syncMemberContext(name, reanchor).catch(() => {});
		}
	}

	private handleRackCrash(members: string[]): void {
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
			const pendingForMember = [...this.pending.values()].filter(
				(task) => task.target === member && task.generation === memberGen,
			);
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
					for (const task of pendingForMember) {
						task.resumeWait = { seconds: remainingSeconds, notifyHost };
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
	private safeJournalTasks(): readonly StoredTask[] {
		try {
			return readTasks(this.paths);
		} catch (error) {
			this.options.onWarning?.(`Task ledger unreadable; treating it as no formal tasks: ${(error as Error).message}`);
			return [];
		}
	}

	private hasPausedTask(target: string, tasks: readonly StoredTask[] = this.safeJournalTasks()): boolean {
		// // ① talk-only paused members: no ticket, never findable in the journal, only the in-memory list can tell.
		if (this.pausedTalkMembers.includes(target)) return true;
		// // ② retry-only members: only the same generation counts (a re-hire voids the old record, which must not block the new generation).
		if (this.retryMembers.get(target) === (this.team.members[target]?.generation ?? 1)) return true;
		// // ③ formal tasks in the pause snapshot: exclude those already running in pending (in flight in this process, no delivery block) and those already closed/submitted.
		const live = (task: { target: string; taskId: string; generation: number }) =>
			task.target === target && !this.pending.has(task.taskId) && this.isCurrentTask(task);
		if (this.pausedTasks.some((task) => live(task) && !isTaskReportSettled(this.paths, task))) return true;
		// // ④ On-disk fallback (cross-process/cross-session cases): `tasks` defaults to the full journal without a session filter;
		// //    paused tasks persisted by another session have taskIds outside this process's `pending`, so they are naturally preserved and protected.
		return tasks.some(live);
	}

	/**
	 *  * Whether this member is currently "held by this pause" (the single test for delivery and handover replay; no copies may be written elsewhere).
	 *
 *
	 *  * Two unioned layers, both required:
	 *  * - The first reuses `hasPausedTask` (journal / tasks.json rule): it covers "there are still paused tasks", and paused tasks persisted
	 *  *   by another session are blocked here too;
	 *  * - The second is member-level ownership: the state is still `interrupted`, and one of this pause's three sources matches **on the same generation**.
	 *  *   Once a ticket is closed by `finish_task` during the pause the first layer loosens (a persisted report no longer counts as "a paused task"), but the
	 *  *   member still awaits resume, so this layer must keep blocking delivery.
	 *
 *
	 *  * Judging by `interrupted` alone would also block old-generation remnants after a re-hire (the old-generation accounting of C10 / F1), so all three sources compare generations;
	 *  * when the member is no longer on the roster treat it as "no block" (`?.generation ?? 1` would take a missing person as generation 1, which is the unsafe direction).
	 */
	pausedTarget(name: string, tasks?: readonly StoredTask[]): boolean {
		if (this.hasPausedTask(name, tasks)) return true;
		const member = this.team.members[name];
		if (!member || this.tracker.get(name)?.state !== "interrupted") return false;
		const generation = member.generation ?? 1;
		if (this.pausedTalkMembers.includes(name)) return true;
		if (this.retryMembers.get(name) === generation) return true;
		return this.pausedTasks.some((task) => task.target === name && (task.generation ?? 1) === generation);
	}

	private lockPausedSessions(tasks: readonly StoredTask[]): () => void {
		const releases: Array<() => void> = [];
		try {
			for (const sessionId of new Set(tasks.map((task) => task.sessionId))) {
				if (sessionId !== this.options.sessionId) releases.push(lockTaskSession(this.paths, sessionId));
			}
		} catch (error) {
			for (const release of releases) release();
			throw error;
		}
		return () => {
			for (const release of releases) release();
		};
	}

	hasPausedTasks(): boolean {
		if (this.retryMembers.size > 0) return true;
		if (this.pausedTasks.length > 0 || this.pausedTalkMembers.length > 0) return true;
		return this.resumableDiskTasks().length > 0;
	}

	/**
	 *  * On-disk tasks this session has not finished yet: `hasPausedTasks()` and `resumeWorkInner` share this single test,
	 *  * because two separately written equivalent filters tear apart as soon as one category is missed (for example "member still there, generation unchanged"):
	 *  * the state would say "work awaits resume" while resume picks up nothing. `readTasks()` has already filtered out closed entries.
	 */
	private resumableDiskTasks(): ReloadTask[] {
		const { sessionId } = this.options;
		if (!sessionId) return [];
		// // A corrupted ledger degrades to "no tasks awaiting resume": status hints and `/steward resume` must not be thrown off by one
		// // bad JSON, the ledger itself stays untouched, and the unreadable state keeps being reported explicitly by get_task/the status block.
		try {
			return readTasks(this.paths).filter(
				(task) => task.sessionId === sessionId && !this.pending.has(task.taskId) && this.isCurrentTask(task),
			);
		} catch (error) {
			this.options.onWarning?.(`Task ledger unreadable; treating it as no tasks awaiting recovery: ${(error as Error).message}`);
			return [];
		}
	}

	snapshotReloadTasks(): ReloadTask[] {
		// // Memory-only bookkeeping: the pause/retry snapshot must not carry the foreign task ids of an unfinished run (they are used once, for the turn-end receipt).
		return Array.from(this.pending, ([taskId, { cancellation: _cancellation, foreignDeliveries: _foreignDeliveries, ...task }]) => ({ taskId, ...task }));
	}

	/**
	 * Capture all currently waiting members and active wait barriers right before `/reload` shutdown
	 * so waiting roles stay in `wait` across reload instead of being woken with a resume prompt.
	 */
	snapshotReloadWaitState(): ReloadWaitState {
		const now = Date.now();
		const fallbackSec = resolveWaitSeconds(this.config.waitTimeoutMs);
		const members: ReloadWaitingMember[] = [];
		for (const member of Object.values(this.team.members)) {
			const status = this.tracker.get(member.name);
			if (!status || status.state !== "waiting" || this.tracker.isForeignRun(member.name)) continue;
			const deadlineAt = this.tracker.waitDeadlineOf(member.name);
			const remainingSeconds =
				deadlineAt !== undefined ? Math.max(1, (deadlineAt - now) / 1000) : fallbackSec;
			members.push({
				member: member.name,
				generation: member.generation ?? 1,
				remainingSeconds,
				notifyHost: member.role === "manager" || this.waitBarriers.has(member.name),
			});
		}
		const barriers = this.waitBarriers.snapshotAll();
		this.reloadPreservedBarrierOwners = new Set(barriers.map((b) => b.owner));
		return { members, barriers };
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
		return this.worktrees.isolateFor(taskId, target, this.team, verdict, existing, assigner);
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
		options: { owner: string; ownerDepartment?: string; assigner?: string },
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
			const isDeptDir = this.worktrees.worktreeList().some((wt) => wt.kind === "department" && wt.path === currentDir);
			if (isDeptDir) return this.worktrees.releaseWorktree(member);
		}
		return undefined;
	}

	async releaseWorktreeHolders(taskId: string): Promise<string | undefined> {
		return this.worktrees.releaseWorktreeHolders(taskId);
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
	 *  * The unified safe entry for merge / drop (shared by boss tools, `/steward worktree` and manager tools):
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
			const wf = ownWorkflow(readWorkflowLedger(this.paths), taskId);
			if (wf && wf.status !== "running") {
				const seen = new Set<string>();
				for (const node of Object.values(wf.nodes)) {
					const stepIds = [node.taskId, ...(node.historyTaskIds ?? [])];
					for (const stepId of stepIds) {
						if (!stepId || seen.has(stepId)) continue;
						seen.add(stepId);
						const stepPromise = this.taskPromises.get(stepId);
						if (stepPromise) waitPromises.push(stepPromise.catch(() => {}));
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
				...(action === "drop" ? { busySnapshotIds: this.runningSnapshotIds() } : {}),
				isMemberActive,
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

	inspectWorktree(taskId: string, options?: WorktreeShowOptions): { ok: boolean; message: string; messageZh?: string; diff?: string } {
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

	private runningSnapshotIds(): Set<string> {
		const busy = new Set<string>();
		for (const task of this.bgTasks.allTasks()) {
			if (task.status !== "running" || !task.taskId) continue;
			const wt = this.worktreeOf(task.taskId);
			if (wt && isSnapshotWorktree(wt)) busy.add(wt.taskId);
		}
		return busy;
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
		const res = this.worktrees.createIntegrationSnapshot(ids, {
			...options,
			busySnapshotIds: this.runningSnapshotIds(),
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

	listDepartmentDeliveryReports(options?: { ownerDepartment?: string }): ReturnType<WorktreeCoordinator["listDepartmentDeliveryReports"]> {
		return this.worktrees.listDepartmentDeliveryReports(options);
	}

	async linearMergeDepartmentWorktree(
		taskId: string,
		options: { targetDir?: string; units?: readonly string[]; keepWorktree?: boolean; requester?: string } = {},
	): Promise<{
		ok: boolean;
		landedUnits: Array<{ unitId: string; title: string; commit: string }>;
		heldBackUnits: string[];
		keepWorktree: boolean;
		message: string;
		messageZh?: string;
	}> {
		const res = this.worktrees.linearMergeDepartmentWorktree(taskId, {
			...options,
			...(this.mainWriterMember ? { mainWriter: this.mainWriterMember } : {}),
			isMemberActive: (member) => this.isMemberActiveForSettlement(member),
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
				const aligned = this.worktrees.realignDepartmentWorktree(taskId, res.targetDir, {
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
			message: res.message,
			messageZh: res.messageZh,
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
			const wf = ownWorkflow(readWorkflowLedger(this.paths), wfId);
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
			return `steward(${record.department}): merge the "${record.department}" department result (${taskId})`;
		}
		this.tasks.reloadAssignedTasks();
		const live = this.assignedTasks.get(taskId);
		if (live) {
			const title = deriveTaskTitle(live.title, live.text);
			if (title) {
				return /^(?:feat|fix|refactor|docs|test|chore|perf|ci|build)\b/i.test(title)
					? `${title} (${taskId})`
					: `steward: ${title} (${taskId})`;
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
						: `steward: ${title} (${taskId})`;
				}
			}
		} catch {
			// // On failure to read history, fall back to the underlying default commit subject.
		}
		return undefined;
	}

	mergeWorktree(
		taskId: string,
		options?: { targetDir?: string; strategy?: WorktreeMergeStrategy; message?: string; keepWorktree?: boolean; commit?: string; deferMergedRecord?: boolean; abortOnConflict?: boolean },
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
		});
		if (result.ok) {
			const tainted = this.bgTasks.markDirectoryMutated(resolved.plan.targetDir, `merged ${taskId}`);
			if (tainted > 0) incrementOpsCounters(this.paths, { verificationsExpired: tainted });
			try {
				markFactMerged(this.paths, taskId);
			} catch {
				// ignore
			}
			// // The merge target may be the root repo or a nested department worktree: refresh the map by the directory actually merged into,
			// // so new files on department main branches do not stay out of the repo map skeleton forever because only the root repo is refreshed.
			try {
				writeRepoSkeleton(this.paths, resolved.plan.targetDir);
			} catch {
				// ignore
			}
			if (!options?.deferMergedRecord) {
				this.tasks.recordTaskWorktreeMerged(taskId, Date.now(), result.cleanupIncomplete ? { cleanupIncomplete: true } : {});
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
			try {
				removeFact(this.paths, taskId);
			} catch {
				// ignore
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
			try {
				removeFact(this.paths, taskId);
			} catch {
				// ignore
			}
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
		for (const taskId of result.droppedIds) {
			try {
				removeFact(this.paths, taskId);
			} catch {
				// ignore
			}
		}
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
		const result = this.worktrees.pruneWorktrees({
			...options,
			busySnapshotIds: options?.busySnapshotIds ?? this.runningSnapshotIds(),
		});
		if (!result.dryRun) {
			let prunedSnapshots = 0;
			for (const taskId of result.prunedIds) {
				if (taskId.startsWith("snap-")) prunedSnapshots += 1;
				try {
					removeFact(this.paths, taskId);
				} catch {
					// ignore
				}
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
		if (this.closing) throw new Error("steward is clearing (/steward clear in progress) and no longer accepts new tasks");
		if (this.stopped) throw new Error("steward is shut down and no longer accepts new tasks");
		if (this.stoppingMembers.has(target)) throw new Error(`${target} is being stopped and no longer accepts new tasks`);
	}

	codenameOf(name: string): string {
		const member = this.team.members[name];
		return member?.codename?.trim() || name;
	}

	writeNotes(name: string, content: string, wfId?: string): string {
		return writeNotesForHost(this.notesHost(), name, content, wfId);
	}

	/** Prepend a numbered handover note (`1. ...`, newest first, bounded to 4,000 chars) to a member's project notes or a live workflow/task's notes. */
	prependNotes(name: string, text: string, authorLabel = "boss", wfId?: string): string {
		return prependNotesForHost(this.notesHost(), name, text, authorLabel, wfId);
	}

	/**
	 * Read handover notes (optional context). A missing file or a read failure returns `undefined`.
	 */
	readNotes(name: string): string | undefined {
		return readNotesForHost(this, name);
	}

	// // ---- Usage and metrics ----

	/** /** Resolve the model and thinking level a member actually uses (member-specific → role/manager level → boss's current default). */
	resolvedModelOf(member: Member): { model?: string; thinkingLevel?: ThinkingLevel } {
		return resolveMemberModelConfig(member, this.config, this.defaultModel, this.team);
	}

	/** /** Accumulate two token usage records. */
	private static sumUsage(a: MemberUsage, b: MemberUsage): MemberUsage {
		return {
			input: a.input + b.input,
			output: a.output + b.output,
			cacheRead: a.cacheRead + b.cacheRead,
			cacheWrite: a.cacheWrite + b.cacheWrite,
			total: a.total + b.total,
		};
	}

	private absorbUsage(member: string, event: UsageEvent, generation?: number): void {
		const incoming = normalizeUsage(event.usage);
		const incomingCost = typeof event.cost === "number" && Number.isFinite(event.cost) && event.cost >= 0 ? event.cost : 0;
		if (incoming.total <= 0 && incomingCost <= 0) return;

		let updated = false;
		let prevSnapshot: { usage: MemberUsage; cost: number } | undefined;
		const next = withStateLock(this.paths, () => {
			const team = loadTeam(this.paths);
			const entry = team.members[member];
			if (!entry || (generation !== undefined && (entry.generation ?? 1) !== generation)) return undefined;

			const prevTotal = normalizeUsage(entry.usage);
			const prevCost = entry.cost ?? 0;
			const watermark = entry.usageWatermark ?? { usage: prevTotal, cost: prevCost };
			const delta = usageDelta(watermark.usage, incoming);
			const costDelta = Math.max(0, incomingCost - watermark.cost);
			if (delta.total <= 0 && costDelta <= 0 && entry.usageWatermark) return undefined;

			prevSnapshot = { usage: prevTotal, cost: prevCost };
			entry.usage = StewardRuntime.sumUsage(prevTotal, delta);
			entry.cost = prevCost + costDelta;
			entry.usageWatermark = {
				usage: maxUsage(watermark.usage, incoming),
				cost: Math.max(watermark.cost, incomingCost),
			};
			saveTeamNow(this.paths, team);
			updated = true;
			return team;
		});

		if (updated && next) {
			Object.assign(this.team, next);
			this.markRosterSaved();
			const activeEntry = next.members[member];
			if (activeEntry) {
				const activeGen = activeEntry.generation ?? 1;
				const currentSnapshot = {
					usage: normalizeUsage(activeEntry.usage),
					cost: activeEntry.cost ?? ZERO_COST,
				};
				// // Fallback: when the first usage arrives via crash recovery / direct chat / a non-standard wake-up, and the accountant has no active bucket but the ledger has an active ticket, first rebuild the apportionment bucket from this round's prior watermark.
				if (prevSnapshot) {
					this.tasks.ensureActiveUsageBuckets(member, activeGen, prevSnapshot, { onlyIfEmpty: true });
				}
				this.usageTracker.observeUsage(member, activeGen, currentSnapshot);
			}
			this.options.onChange?.();
		}
	}

	/** /** Read the persisted cumulative active time and latest timestamp of the foreground boss. */
	bossTiming(): { totalActiveMs: number; lastEventAt?: number } {
		this.reload();
		return {
			totalActiveMs: this.team.bossActiveMs ?? 0,
			...(this.team.bossLastEventAt ? { lastEventAt: this.team.bossLastEventAt } : {}),
		};
	}

	/** /** Persist a member's cumulative active time to team.json (monotonic, plus a generation check so an old generation cannot pollute a same-name new one). */
	private persistMemberActiveMs(name: string, totalActiveMs: number): void {
		if (this.closing || !name || name === "boss") return;
		if (!Number.isFinite(totalActiveMs) || totalActiveMs <= 0) return;
		const local = this.team.members[name];
		if (!local || totalActiveMs <= (local.totalActiveMs ?? 0)) return;
		const expectedGeneration = local.generation ?? 1;
		try {
			const next = withStateLock(this.paths, () => {
				const team = loadTeam(this.paths);
				const diskMember = team.members[name];
				if (!diskMember || (diskMember.generation ?? 1) !== expectedGeneration) return undefined;
				const merged = Math.max(diskMember.totalActiveMs ?? 0, totalActiveMs);
				if (merged === (diskMember.totalActiveMs ?? 0)) return undefined;
				diskMember.totalActiveMs = merged;
				saveTeamNow(this.paths, team);
				return team;
			}, { timeoutMs: 0 });
			if (next) {
				Object.assign(this.team, next);
				this.markRosterSaved();
			}
		} catch {
			// // A failed side-channel stat write (including a briefly busy lock) does not affect the main flow; the next fragment settlement catches up to the monotonic maximum.
		}
	}

	/** /** Persist the foreground boss's cumulative active time and latest timestamp to team.json. */
	persistBossTiming(input: { totalActiveMs?: number; lastEventAt?: number }): void {
		const nextActive = typeof input.totalActiveMs === "number" && Number.isFinite(input.totalActiveMs) && input.totalActiveMs > 0
			? input.totalActiveMs
			: 0;
		const nextLast = typeof input.lastEventAt === "number" && Number.isFinite(input.lastEventAt) && input.lastEventAt > 0
			? input.lastEventAt
			: 0;
		const curActive = this.team.bossActiveMs ?? 0;
		const curLast = this.team.bossLastEventAt ?? 0;
		if (nextActive <= curActive && nextLast <= curLast) return;
		try {
			const next = withStateLock(this.paths, () => {
				const team = loadTeam(this.paths);
				const mergedActive = Math.max(team.bossActiveMs ?? 0, nextActive);
				const mergedLast = Math.max(team.bossLastEventAt ?? 0, nextLast);
				if (mergedActive === (team.bossActiveMs ?? 0) && mergedLast === (team.bossLastEventAt ?? 0)) return undefined;
				if (mergedActive > 0) team.bossActiveMs = mergedActive;
				if (mergedLast > 0) team.bossLastEventAt = mergedLast;
				saveTeamNow(this.paths, team);
				return team;
			});
			if (next) {
				Object.assign(this.team, next);
				this.markRosterSaved();
			}
		} catch {
			// // A failed side-channel stat write does not affect the main flow.
		}
	}

	/**
	 *  * Sync and persist the foreground boss's cumulative usage and cost (accumulated across reload / pause / new sessions, never double-counted).
	 *  * When nothing changed, return the in-memory snapshot directly, so the render loop does not trigger needless disk writes.
	 *
 *
	 *  * When identity is missing (`sessionId` unavailable) no persistent watermark is written, only a display fallback;
	 *  * a brief state-lock contention also does not count as accounting failure, and the next sync makes up that increment.
	 */
	syncBossUsage(
		sessionId: string | undefined,
		sessionStats: { usage: MemberUsage; cost: number } | undefined,
	): { usage: MemberUsage; cost: number } | undefined {
		this.reload();
		if (!sessionId) {
			// // A snapshot without an ID must not be booked onto an unidentified watermark: the same usage would be counted once on the unidentified watermark
			// // and again in full once the real ID appears. Here we only fall back for display: keep the existing totals, show the current snapshot only when there are none (no disk write).
			const persisted = normalizeUsage(this.team.bossUsage);
			const persistedCost = this.team.bossCost ?? 0;
			if (persisted.total > 0 || persistedCost > 0) return { usage: persisted, cost: persistedCost };
			if (!sessionStats || (sessionStats.usage.total <= 0 && sessionStats.cost <= 0)) return undefined;
			return {
				usage: normalizeUsage(sessionStats.usage),
				cost: Number.isFinite(sessionStats.cost) && sessionStats.cost > 0 ? sessionStats.cost : 0,
			};
		}
		const sessionKey = sessionId;
		if (!sessionStats || (sessionStats.usage.total <= 0 && sessionStats.cost <= 0)) {
			const persisted = normalizeUsage(this.team.bossUsage);
			const persistedCost = this.team.bossCost ?? 0;
			return persisted.total > 0 || persistedCost > 0 ? { usage: persisted, cost: persistedCost } : undefined;
		}

		const incoming = normalizeUsage(sessionStats.usage);
		const incomingCost = Number.isFinite(sessionStats.cost) && sessionStats.cost >= 0 ? sessionStats.cost : 0;
		const existingSession = this.team.bossSessions?.[sessionKey];
		if (
			existingSession &&
			existingSession.usage.total === incoming.total &&
			existingSession.usage.input === incoming.input &&
			existingSession.usage.output === incoming.output &&
			existingSession.usage.cacheRead === incoming.cacheRead &&
			existingSession.usage.cacheWrite === incoming.cacheWrite &&
			existingSession.cost === incomingCost
		) {
			const persisted = normalizeUsage(this.team.bossUsage);
			const persistedCost = this.team.bossCost ?? 0;
			return persisted.total > 0 || persistedCost > 0 ? { usage: persisted, cost: persistedCost } : undefined;
		}

		let next: Team | undefined;
		try {
			next = withStateLock(this.paths, () => {
				const team = loadTeam(this.paths);
				const prevTotal = normalizeUsage(team.bossUsage);
				const prevCost = team.bossCost ?? 0;
				const sessions: NonNullable<Team["bossSessions"]> = bareRecord(team.bossSessions);
				// // Compatible with older team.json: the old version kept the watermark of only the most recent session, so merge it into the session table first.
				const legacy = team.bossSession;
				if (legacy && !sessions[legacy.id]) sessions[legacy.id] = legacy;
				const wm = sessions[sessionKey];

				// // An existing watermark (including a returning old session) only takes the increment; only a new session is counted in full.
				const delta = wm ? usageDelta(wm.usage, incoming) : incoming;
				const costDelta = wm ? Math.max(0, incomingCost - wm.cost) : incomingCost;
				const nextUsage = StewardRuntime.sumUsage(prevTotal, delta);
				const nextCost = prevCost + costDelta;
				// // Watermarks take the max per item: session stats that roll back or reload are never double-counted, and growth after a rollback is not re-added.
				const watermark = {
					id: sessionKey,
					usage: maxUsage(wm?.usage, incoming),
					cost: Math.max(wm?.cost ?? 0, incomingCost),
				};
				sessions[sessionKey] = watermark;

				team.bossUsage = nextUsage;
				team.bossCost = nextCost;
				team.bossSession = watermark;
				team.bossSessions = sessions;
				saveTeamNow(this.paths, team);
				return team;
			});
		} catch (error) {
			if (!(error instanceof ProjectBusyError)) throw error;
			// // Another Steward process holds the state lock: this round neither persists nor counts as success, and the watermark stays put;
			// // the next round that gets the lock makes up this increment from the old watermark, and the view keeps using the committed total for now.
			const committed = normalizeUsage(this.team.bossUsage);
			const committedCost = this.team.bossCost ?? 0;
			return committed.total > 0 || committedCost > 0 ? { usage: committed, cost: committedCost } : undefined;
		}

		Object.assign(this.team, next);
		this.markRosterSaved();
		return {
			usage: normalizeUsage(this.team.bossUsage),
			cost: this.team.bossCost ?? 0,
		};
	}

	costReport(): CostReportRow[] {
		this.reload();
		return Object.values(this.team.members)
			.map((member) => {
				const { usage, cost } = this.usageOf(member.name);
				const model = resolveMemberModelConfig(member, this.config, this.defaultModel, this.team).model;
				const parsedHired = Date.parse(member.hiredAt);
				return {
					// The report row is rendered straight into `/steward cost` notify text, and a hand-edited team.json can put ESC/C1 in either field,
					// so both halves are sanitized here, the same way every other dynamic value is.
					who: `${sanitizeCellText(member.codename)}(${sanitizeCellText(member.name)})`,
					name: member.name,
					role: member.role,
					...(member.department ? { department: member.department } : {}),
					...(Number.isFinite(parsedHired) ? { hiredAt: parsedHired } : {}),
					tokens: usage.total,
					cost,
					usage,
					...(model ? { model } : {}),
				};
			})
			.sort((a, b) => b.tokens - a.tokens || b.cost - a.cost);
	}

	costRoster(): ActivityRosterEntry[] {
		this.reload();
		const entries: ActivityRosterEntry[] = [];
		const activeNames = new Set<string>();
		for (const member of Object.values(this.team.members)) {
			activeNames.add(member.name);
			const parsedHired = Date.parse(member.hiredAt);
			entries.push({
				name: member.name,
				codename: sanitizeCellText(member.codename),
				role: member.role,
				department: member.department,
				...(Number.isFinite(parsedHired) ? { hiredAt: parsedHired } : {}),
			});
		}
		for (const [name, retiredAt] of Object.entries(this.team.tombstones ?? {})) {
			if (activeNames.has(name) || !Number.isFinite(retiredAt)) continue;
			entries.push({ name, retiredAt });
		}
		return entries;
	}

	taskMetrics(): TaskMetricRecord[] {
		return readTaskMetrics(this.paths);
	}

	flushPendingBossMetrics(finishedAt?: number): boolean {
		return this.tasks.flushPendingBossMetrics(finishedAt);
	}

	usageOf(member: string): { usage: MemberUsage; cost: MemberCost } {
		const entry = this.team.members[member];
		return {
			usage: { ...ZERO_USAGE, ...(entry?.usage ?? {}) },
			cost: entry?.cost ?? ZERO_COST,
		};
	}

	// // ---- Draft gates, focus switching, blackboard and UI snapshots ----

	allowsReadOnlyCommand(command: string): boolean {
		return isReadOnlyCommand(command);
	}

	shellGate(command: string | undefined, sandbox = sandboxAvailable(this.cwd)): { allow: boolean; argv?: string[] } {
		if (!command?.trim()) return { allow: false };
		if (sandbox) {
			const argv = sandboxCommand(command, this.cwd, { projectRoot: this.cwd });
			if (argv) return { allow: true, argv };
		}
		if (isReadOnlyCommand(command)) return { allow: true };
		return { allow: false };
	}

	get sandboxed(): boolean {
		return sandboxAvailable(this.cwd);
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
		return this.target;
	}

	focusOn(name: string | undefined): { ok: true; who: string } | { ok: false; message: string; messageZh?: string } {
		const want = name?.trim();
		if (!want || want === "boss") {
			this.target = undefined;
			this.options.onChange?.();
			return { ok: true, who: "boss" };
		}
		this.reload();
		const result = this.memberTarget(want, "switch");
		if ("message" in result) return { ok: false, message: result.message, ...(result.messageZh ? { messageZh: result.messageZh } : {}) };
		this.target = result.member.name;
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
				message: `Codename "${want}" is used by ${byCodename.length} member(s) (${names}); please use the internal name, e.g. /steward ${command} ${byCodename[0]?.name}`,
				messageZh: `代号「${want}」被 ${byCodename.length} 名成员使用（${names}）；请改用内部名，例如 /steward ${command} ${byCodename[0]?.name}`,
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

	stewardState(): StewardState | undefined {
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
		const bossWorkflowBoards: WorkflowBoardEntry[] = bossRecords
			.filter((rec) => Boolean(rec.board?.trim()))
			.map((rec) => ({ wfId: rec.taskId, content: rec.board!.trim() }));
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
			...(this.paused
				? {
					paused: true,
					pausedTasks: this.pausedTasks.length,
					pausedMembers: this.pausedMemberNames().length,
					...(this.pausedReason ? { pausedReason: this.pausedReason } : {}),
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
		return readBoard(this.paths);
	}

	writeBoard(content: string): string {
		const path = writeBoard(this.paths, content);
		// Sync only the members that read the root board (boss's direct reports and sitting level-1 department managers); ordinary department workers and deeper sub-departments do not read the root board directly.
		for (const member of Object.values(this.team.members)) {
			const dept = departmentOf(member);
			const isL1Manager = Boolean(
				dept &&
				!parentOf(this.team, dept) &&
				member.role === "manager" &&
				departmentBy(this.team, dept)?.manager === member.name,
			);
			if (!dept || isL1Manager) {
				void this.syncMemberContext(member.name, false).catch(() => {});
			}
		}
		this.options.onChange?.();
		return path;
	}

	readDepartmentBoard(department: string): string {
		return readDepartmentBoard(this.paths, department);
	}

	writeDepartmentBoard(department: string, content: string): string {
		const path = writeDepartmentBoard(this.paths, department, content);
		// Sync this department's members (ordinary staff: strong scope; sitting manager: lazyScope own-board cache) and sitting managers of direct sub-departments (superior board: strong scope).
		for (const member of Object.values(this.team.members)) {
			const dept = departmentOf(member);
			const isDirectSubManager = Boolean(
				dept &&
				parentOf(this.team, dept) === department &&
				member.role === "manager" &&
				departmentBy(this.team, dept)?.manager === member.name,
			);
			if (dept === department || isDirectSubManager) {
				void this.syncMemberContext(member.name, false).catch(() => {});
			}
		}
		this.options.onChange?.();
		return path;
	}

	private actorParticipatesInWorkflow(actor: string, wfId: string): boolean {
		for (const rec of this.assignedTasks.values()) {
			if (rec.target !== actor || (rec.state !== "active" && rec.state !== "queued")) continue;
			if (
				rec.taskId === wfId ||
				rec.workflowId === wfId ||
				rec.parentTaskId === wfId ||
				rec.rootTaskId === wfId
			) {
				return true;
			}
		}
		return false;
	}

	private canManageWorkflowScope(actor: string, owner: string, ownerDepartment: string): boolean {
		if (actor === "boss") return true;
		if (owner === actor) return true;
		const actorMember = this.team.members[actor];
		const actorDept = (actorMember?.department ?? "").trim();
		const wfDept = ownerDepartment.trim();
		if (!actorDept || !wfDept) return false;
		return (
			wfDept === actorDept ||
			isSameOrDirectChildDepartment(this.team, wfDept, actorDept) ||
			actingSuperiorOfDepartment(this.team, wfDept) === actor
		);
	}

	private syncWorkflowBoardMembers(wfId: string): void {
		const affected = new Set<string>();
		for (const rec of this.assignedTasks.values()) {
			if (!rec.target || rec.target === "boss") continue;
			if (rec.state !== "active" && rec.state !== "queued") continue;
			if (
				rec.taskId === wfId ||
				rec.workflowId === wfId ||
				rec.parentTaskId === wfId ||
				rec.rootTaskId === wfId
			) {
				if (this.team.members[rec.target]) affected.add(rec.target);
			}
		}
		for (const memberName of affected) {
			void this.syncMemberContext(memberName, false).catch(() => {});
		}
	}

	readWorkflowBoard(wfId: string, actor = "boss"): import("./runtime-types.js").WorkflowBoardReadResult {
		const cleanId = wfId.trim();
		if (!cleanId) return { ok: false, message: "Refused: wfId cannot be empty." };
		this.reload();
		this.tasks.reloadAssignedTasks();
		const wfLedger = readWorkflowLedger(this.paths);
		const directWf = ownWorkflow(wfLedger, cleanId);
		if (directWf) {
			const allowed =
				this.canManageWorkflowScope(actor, directWf.owner, directWf.ownerDepartment) ||
				this.actorParticipatesInWorkflow(actor, cleanId);
			if (!allowed) {
				return { ok: false, message: `Refused: workflow ${cleanId} is outside your department's scope.` };
			}
			return { ok: true, wfId: cleanId, content: directWf.board ?? "" };
		}
		const rec = this.assignedTasks.get(cleanId);
		if (rec) {
			if (rec.workflowId && ownWorkflow(wfLedger, rec.workflowId)) {
				return this.readWorkflowBoard(rec.workflowId, actor);
			}
			const allowed =
				actor === "boss" ||
				rec.assigner === actor ||
				rec.target === actor ||
				this.actorParticipatesInWorkflow(actor, cleanId);
			if (!allowed) {
				return { ok: false, message: `Refused: workflow ${cleanId} is outside your scope.` };
			}
			return { ok: true, wfId: cleanId, content: rec.board ?? "" };
		}
		return {
			ok: false,
			message: `Workflow ${cleanId} not found or already finished (omit wfId to access the persistent board).`,
		};
	}

	mutateWorkflowBoard(
		wfId: string,
		mutation: BoardMutationInput,
		actor = "boss",
	): import("./runtime-types.js").WorkflowBoardWriteResult {
		const cleanId = wfId.trim();
		if (!cleanId) return { ok: false, message: "Refused: wfId cannot be empty." };
		this.reload();
		this.tasks.reloadAssignedTasks();
		const wfLedger = readWorkflowLedger(this.paths);
		const directWf = ownWorkflow(wfLedger, cleanId);
		const stepRec = !directWf ? this.assignedTasks.get(cleanId) : undefined;
		const resolvedWfId =
			directWf?.id ??
			(stepRec?.workflowId && ownWorkflow(wfLedger, stepRec.workflowId) ? stepRec.workflowId : undefined);

		if (resolvedWfId) {
			let outcome: import("./runtime-types.js").WorkflowBoardWriteResult = {
				ok: false,
				message: `Workflow ${resolvedWfId} not found or already finished (omit wfId to access the persistent board).`,
			};
			mutateWorkflowLedger(this.paths, (ledger, markDirty) => {
				const wf = ownWorkflow(ledger, resolvedWfId);
				if (!wf) return;
				if (!this.canManageWorkflowScope(actor, wf.owner, wf.ownerDepartment)) {
					outcome = {
						ok: false,
						message: `Refused: workflow ${resolvedWfId} is outside your department's scope.`,
					};
					return;
				}
				const applied = applyBoardMutation(wf.board ?? "", mutation);
				if (!applied.ok) {
					outcome = { ok: false, message: applied.message };
					return;
				}
				if (applied.next.trim().length > 0) wf.board = applied.next;
				else delete wf.board;
				wf.updatedAt = Date.now();
				markDirty();
				outcome = {
					ok: true,
					wfId: resolvedWfId,
					mode: applied.mode,
					length: applied.next.length,
					content: applied.next,
				};
			});
			if (outcome.ok) {
				this.syncWorkflowBoardMembers(resolvedWfId);
				this.options.onChange?.();
			}
			return outcome;
		}

		if (stepRec) {
			let outcome: import("./runtime-types.js").WorkflowBoardWriteResult = {
				ok: false,
				message: `Workflow ${cleanId} not found or already finished (omit wfId to access the persistent board).`,
			};
			this.tasks.mutateAssignedTasks((tasks, markDirty) => {
				const live = tasks.get(cleanId);
				if (!live) return;
				const allowed = actor === "boss" || live.assigner === actor || (live.target === actor && live.target !== "boss");
				if (!allowed) {
					outcome = {
						ok: false,
						message: `Refused: workflow ${cleanId} is outside your authority to edit.`,
					};
					return;
				}
				const applied = applyBoardMutation(live.board ?? "", mutation);
				if (!applied.ok) {
					outcome = { ok: false, message: applied.message };
					return;
				}
				if (applied.next.trim().length > 0) live.board = applied.next;
				else delete live.board;
				markDirty();
				outcome = {
					ok: true,
					wfId: cleanId,
					mode: applied.mode,
					length: applied.next.length,
					content: applied.next,
				};
			});
			if (outcome.ok) {
				this.syncWorkflowBoardMembers(cleanId);
				this.options.onChange?.();
			}
			return outcome;
		}

		return {
			ok: false,
			message: `Workflow ${cleanId} not found or already finished (omit wfId to access the persistent board).`,
		};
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
		return readTokenTrace(this.paths, limit !== undefined ? { limit } : {});
	}

	/** Return all persisted per-task worktree verification ledgers (read-only, used for duplicate verification stats). */
	taskVerifications(): import("./verification.js").WorktreeVerificationLedger[] {
		return readAllTaskVerifications(this.paths);
	}

	/** Return durable team-level operational event counters (read-only, for `/steward cost`). */
	opsCounters(): TeamOpsCounters {
		return readOpsCounters(this.paths);
	}

	/** Return durable per-member profiles (read-only, for `/steward cost` objective execution facts). */
	memberProfiles(): Record<string, import("./member-profile.js").MemberProfileRecord> {
		try {
			return readMemberProfiles(this.paths.root).profiles;
		} catch {
			return {};
		}
	}

	/** Return all live v3 workflows from `workflows.json` (read-only, for `/steward cost` orchestration diagnostics). */
	liveWorkflows(): import("./graph-model.js").GraphWorkflowRecord[] {
		try {
			return Object.values(readWorkflowLedger(this.paths).workflows);
		} catch {
			return [];
		}
	}

	/** Return archived v3 workflows from `workflow-history.jsonl` (read-only, for `/steward cost` orchestration diagnostics). */
	workflowHistory(): import("./graph-model.js").GraphWorkflowHistoryRecord[] {
		try {
			return readWorkflowHistory(this.paths);
		} catch {
			return [];
		}
	}

	/** Return live host GateQueue running/queued state entries for `/steward view`. */
	gateStates(): Map<string, import("./gate-queue.js").GateQueueEntryInfo> {
		return this.acceptanceRunner.gateStates();
	}

	/** /** Return the locally persisted history of closed/stopped tasks (newest first). */
	taskHistory(limit = MAX_TASK_HISTORY): TaskHistoryRecord[] {
		return readTaskHistory(this.paths, limit).reverse();
	}

	/** /** Compute which target member names each role in `waiting` state is waiting on (for weak hints and wait edges in the visualization view). */
	waitingTargetsMap(): Map<string, string[]> {
		const out = new Map<string, string[]>();
		if (this.bossLiveState === "waiting") {
			const targets = this.waitTargetsOf("boss");
			if (targets.length > 0) out.set("boss", targets);
		}
		for (const st of this.tracker.all()) {
			if (st.state !== "waiting" || !this.team.members[st.name] || this.stoppingMembers.has(st.name) || this.pausedTarget(st.name)) continue;
			const targets = this.waitTargetsOf(st.name);
			if (targets.length > 0) out.set(st.name, targets);
		}
		return out;
	}

	/**
	 * Resolve concrete stall-graph targets for a live running workflow (`{ run }` gates, running agent steps,
	 * queued pool steps, and unfired external upstream workflows).
	 *
	 * - Running/gate-queued `{ run }` nodes execute asynchronously on the host without waiting on any member,
	 *   so they seed a synthetic active node `__wf_run__:<wfId>`.
	 * - Running agent steps resolve to their real member target so circular `manager <-> worker` deadlocks
	 *   and crashed/idle orphan workers are still detected accurately.
	 */
	private collectWorkflowStallTargets(
		wfId: string,
		liveWorkflows: Readonly<Record<string, import("./graph-model.js").GraphWorkflowRecord>>,
		activeNodes: Set<string>,
		out: Set<string>,
		visited = new Set<string>(),
	): void {
		if (visited.has(wfId)) return;
		visited.add(wfId);
		const wf = Object.hasOwn(liveWorkflows, wfId) ? liveWorkflows[wfId] : undefined;
		if (!wf || wf.status !== "running") return;

		for (const node of Object.values(wf.nodes)) {
			if (node.state !== "running") continue;
			if (node.kind === "run") {
				const runNode = `__wf_run__:${wf.id}`;
				activeNodes.add(runNode);
				out.add(runNode);
				continue;
			}
			const stepRec = node.taskId ? this.assignedTasks.get(node.taskId) : undefined;
			const stepJob = node.taskId ? this.pending.get(node.taskId) : undefined;
			if (stepRec?.waitingPool === true) {
				const poolName = stepRec.pool?.trim();
				const pool = poolName
					? (this.team.pools ?? []).find(
							(p) => p.name === poolName && (p.department === wf.ownerDepartment || !wf.ownerDepartment),
						) ?? (this.team.pools ?? []).find((p) => p.name === poolName)
					: undefined;
				let addedPoolMember = false;
				for (const memberName of pool?.members ?? []) {
					if (!this.team.members[memberName] || this.stoppingMembers.has(memberName) || this.pausedTarget(memberName)) {
						continue;
					}
					const st = this.tracker.get(memberName)?.state;
					if (st === "running" || st === "waiting" || activeNodes.has(memberName)) {
						out.add(memberName);
						addedPoolMember = true;
					}
				}
				if (!addedPoolMember && stepJob?.target && this.team.members[stepJob.target]) {
					out.add(stepJob.target);
				}
				continue;
			}
			const member =
				stepJob?.target ??
				node.assignedMember ??
				(stepRec && !stepRec.target.startsWith("pool:") ? stepRec.target : undefined) ??
				(node.target && this.team.members[node.target] ? node.target : undefined);
			if (member && (member === "boss" || this.team.members[member])) {
				out.add(member);
			}
		}

		for (const edge of wf.edges) {
			if (Object.hasOwn(wf.nodes, edge.from)) continue;
			if ((wf.edgeStates[edge.id]?.token ?? "none") !== "none") continue;
			if (Object.hasOwn(liveWorkflows, edge.from) && liveWorkflows[edge.from]?.status === "running") {
				this.collectWorkflowStallTargets(edge.from, liveWorkflows, activeNodes, out, visited);
				continue;
			}
			const extTarget = this.pending.get(edge.from)?.target ?? this.assignedTasks.get(edge.from)?.target;
			if (extTarget && (extTarget === "boss" || this.team.members[extTarget])) {
				out.add(extTarget);
			}
		}
	}

	/** Wait targets for stall detection: extends real member targets with synthetic active nodes for running `bg_task`s, running workflow `{ run }` nodes, and pending human approvals, honoring `targets`, `mode="all"`, and `events` filters. */
	private waitStallTargetsOf(
		owner: string,
		barrier: BarrierEntry | undefined,
		bgIds: readonly string[],
		pendingApp: HireRequest | undefined,
		liveWorkflows: Readonly<Record<string, import("./graph-model.js").GraphWorkflowRecord>>,
		activeNodes: Set<string>,
	): string[] {
		const targets = new Set<string>();
		const bgSet = new Set(bgIds);
		const canWaitApproval = Boolean(pendingApp && (owner === "boss" || pendingApp.applicant?.name === owner));
		const explicitTargets =
			barrier && barrier.mode === "all" && barrier.remaining.size > 0
				? [...barrier.remaining]
				: barrier && barrier.mode === "any" && barrier.targets.length > 0
					? barrier.targets
					: undefined;
		if (explicitTargets) {
			for (const id of explicitTargets) {
				if (bgSet.has(id)) {
					targets.add(`__bg__:${owner}:${id}`);
					continue;
				}
				if ((this.workflowEffectsInFlight.get(id)?.count ?? 0) > 0) {
					targets.add(`__wf_fx__:${id}`);
					continue;
				}
				if (Object.hasOwn(liveWorkflows, id) && liveWorkflows[id]?.status === "running") {
					this.collectWorkflowStallTargets(id, liveWorkflows, activeNodes, targets);
					continue;
				}
				const target = this.pending.get(id)?.target ?? this.assignedTasks.get(id)?.target;
				if (target && (target === "boss" || this.team.members[target])) targets.add(target);
			}
			return [...targets];
		}
		const events = barrier?.events;
		const hasEventFilter = Boolean(events && events.size > 0);
		const includeMembers =
			!hasEventFilter ||
			events!.has("delivery") ||
			events!.has("progress") ||
			events!.has("blocker") ||
			events!.has("stalled") ||
			events!.has("talk");
		const includeBg = !hasEventFilter || events!.has("bg_complete") || events!.has("bg_failed");
		const includeApproval = !hasEventFilter || events!.has("approval");
		if (includeMembers) {
			for (const target of this.waitTargetsOf(owner)) targets.add(target);
			for (const [wfId, fxState] of this.workflowEffectsInFlight) {
				if (fxState.count > 0 && (fxState.owner === owner || owner === "boss")) {
					targets.add(`__wf_fx__:${wfId}`);
				}
			}
			for (const wf of Object.values(liveWorkflows)) {
				if (wf.status !== "running") continue;
				if (wf.owner === owner) {
					this.collectWorkflowStallTargets(wf.id, liveWorkflows, activeNodes, targets);
					continue;
				}
				// Department workflows running under a subordinate manager: if Boss (or an upper manager) has an open
				// task delegated to that manager — or Boss has an unfiltered wait with a live department `{ run }` gate —
				// keep the superior's wait alive even if the manager ended its turn idle without calling `wait()`.
				if (owner === "boss") {
					const hasOpenTaskForManager = [...this.assignedTasks.values()].some(
						(rec) =>
							rec.target === wf.owner &&
							(rec.assigner === "boss" || rec.assigner === "user") &&
							(rec.state === "active" || rec.state === "queued") &&
							rec.reportedDone !== true,
					);
					const hasRunningDeptRunNode = Object.values(wf.nodes).some(
						(n) => n.kind === "run" && n.state === "running",
					);
					if (hasOpenTaskForManager || hasRunningDeptRunNode) {
						this.collectWorkflowStallTargets(wf.id, liveWorkflows, activeNodes, targets);
					}
				}
			}
		}
		if (includeBg) {
			for (const bgId of bgIds) targets.add(`__bg__:${owner}:${bgId}`);
		}
		if (includeApproval && canWaitApproval) {
			targets.add("__approval__");
		}
		return [...targets];
	}

	/** /** Real member/boss wait targets used by visualization views (never emits synthetic `__bg__:` or `__approval__` nodes). */
	private waitTargetsOf(owner: string): string[] {
		const targets = new Set<string>();
		const barrier = this.waitBarriers.get(owner);
		if (barrier && barrier.mode === "all" && barrier.remaining.size > 0) {
			for (const taskId of barrier.remaining) {
				const target = this.pending.get(taskId)?.target ?? this.assignedTasks.get(taskId)?.target;
				if (target && (target === "boss" || this.team.members[target])) targets.add(target);
			}
			return [...targets];
		}
		for (const job of this.pending.values()) {
			const jobOwner = job.assigner || "boss";
			if (jobOwner === owner && this.team.members[job.target]) targets.add(job.target);
		}
		for (const target of this.awaitingReplyTargets.get(owner) ?? []) {
			if (target === "boss" || this.team.members[target]) targets.add(target);
		}
		if (owner === "boss" && targets.size === 0) {
			for (const st of this.tracker.all()) {
				if ((st.state === "running" || st.state === "waiting") && this.team.members[st.name]) {
					targets.add(st.name);
				}
			}
		}
		return [...targets];
	}

	private emitViz(event: VizEvent): void {
		try {
			this.options.onViz?.(event);
		} catch {
			// // An exception from the visualization callback must not disturb the main task flow.
		}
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
		return Object.values(this.team.members).map((member) => {
			const status = this.tracker.get(member.name);
			const activePlan =
				this.assignedTasksOf(member.name).find((r) => r.state === "active" && r.plan?.steps.length)?.plan ??
				this.assignedTasksOf(member.name).find((r) => Boolean(r.plan?.steps.length))?.plan;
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
