import type { NotPromise } from "../project/lock.js";
import type { OrdonPaths } from "../project/paths.js";
import type { RackPool } from "../rack/host.js";
import type {
	HireDepartmentExistingMove,
	HirePoolAttachment,
	MemberContextBlock,
	RackEvent,
	RoleDistillSpec,
} from "../rack/rack-protocol.js";
import type { HireRequest } from "../team/approval.js";
import type { ApprovalRecord } from "../team/hire.js";
import type {
	BossDelivery,
	Member,
	MemberUsage,
	Role,
	OrdonConfig,
	Team,
	ThinkingLevel,
} from "../team/types.js";
import type { VizEvent } from "../tui/view/types.js";
import type { BgTaskActionResult, BgTaskView } from "./bg-tasks.js";
import type { BoardMutationInput, BoardWriteMode } from "./board-edit.js";
import type { DismissedFinding, TaskBrief, TaskPatchInput } from "./brief.js";
import type { CapacityBgTaskView } from "./capacity.js";
import type { TaskPlanSnapshot } from "./task-plan.js";
import type { TaskDependency } from "./task-deps.js";
import type { TaskUsageTracker } from "./task-usage.js";
import type { FollowUpBatcher, FollowUpPruneResult, QueuedFollowUp, SteerBatcher } from "./followup-batch.js";
import type { HandoverItem } from "./handover.js";
import type { TaskLifecycleState } from "./inject.js";
import type { PlanState } from "./plan-state.js";
import type { SnapshotMemory } from "./report.js";
import type { StatusTracker } from "./status.js";
import type { PendingTask, StoredTask } from "./task-journal.js";
import type { WfChangesTracker } from "./wf-changes.js";
import type { LiveToolRegistrySnapshot } from "./wf-snapshot.js";
import type { TaskRunSnapshot, TaskStore, TaskStoreMutateOptions, TaskStoreMutation, UnifiedTaskRecord } from "./task-store.js";
import type { BufferedReceipt, NotificationGuard, WaitBarrierManager, WaitEventType } from "./wait-barrier.js";
import type { WorktreeMergeStrategy, WorktreeRecord, WorktreeShowOptions } from "./worktree.js";
import type { WorktreeCoordinator } from "./worktree-coordinator.js";

export type ReportEvent = Extract<RackEvent, { kind: "report" }>;
export type DeliverEvent = Extract<RackEvent, { kind: "deliver" }>;
export type UsageEvent = Extract<RackEvent, { kind: "usage" }>;
export type DelegateEvent = Extract<RackEvent, { kind: "delegate" }>;
export type TalkEvent = Extract<RackEvent, { kind: "talk" }>;
export type CreateWfEvent = Extract<RackEvent, { kind: "create_wf" }>;
export type UpdateWfEvent = Extract<RackEvent, { kind: "update_wf" }>;
export type FinishWfEvent = Extract<RackEvent, { kind: "finish_wf" }>;
export type WorktreeEvent = Extract<RackEvent, { kind: "worktree" }>;
export type BoardEvent = Extract<RackEvent, { kind: "board" }>;
export type DeptEvent = Extract<RackEvent, { kind: "dept" }>;
export type PoolEvent = Extract<RackEvent, { kind: "pool" }>;
export type NoteEvent = Extract<RackEvent, { kind: "note" }>;
export type PlanEvent = Extract<RackEvent, { kind: "plan" }>;
export type BgTaskEvent = Extract<RackEvent, { kind: "bg_task" }>;
export type BashAdmitEvent = Extract<RackEvent, { kind: "bash_admit" }>;

export interface BgTaskRequestParams {
	action?: "start" | "list" | "status" | "cancel";
	command?: string;
	id?: string;
	label?: string;
	wfId?: string;
	taskId?: string;
	snapshotId?: string;
	timeoutSeconds?: number;
	tailLines?: number;
}
export type MemberIdentity = Pick<Member, "name" | "generation">;

/** Task ledger row; `mergeCleanupIncomplete` is a runtime-visible marker persisted on the open row when a landed merge could not remove its leftover worktree record. */
export type AssignedTaskRecord = UnifiedTaskRecord & { mergeCleanupIncomplete?: boolean };
export type { TaskRunSnapshot };

export type WorkflowBoardReadResult =
	| { ok: true; wfId: string; content: string }
	| { ok: false; message: string };

export type WorkflowBoardWriteResult =
	| { ok: true; wfId: string; mode: BoardWriteMode; length: number; content: string }
	| { ok: false; message: string };

export type FinishTaskResult =
	| { ok: true; taskId: string; target: string; codename: string; outcome: "done" | "cancelled"; reportPath?: string; cascadedTaskIds?: string[]; message: string }
	/** `messageZh` is the Chinese original of a refusal the human-facing card may show; the model side only ever reads `message`. */
	| { ok: false; message: string; messageZh?: string };

/** Per-item override inside a batched `finishTasks` call (inherits top-level defaults for omitted fields). */
export interface FinishTaskItemOverride {
	summary?: string;
	merge?: boolean;
	strategy?: WorktreeMergeStrategy;
	message?: string;
	dismissedFindings?: DismissedFinding[];
}

export interface BatchFinishTaskItem {
	taskId: string;
	ok: boolean;
	target?: string;
	codename?: string;
	reportPath?: string;
	message: string;
	messageZh?: string;
}

export interface BatchFinishTaskResult {
	ok: boolean;
	outcome: "done" | "cancelled";
	results: BatchFinishTaskItem[];
	succeeded: number;
	failed: number;
	message: string;
	messageZh?: string;
}

export type UpdateTaskResult =
	| { ok: true; taskId: string; target: string; codename: string; reactivated?: boolean; state?: TaskLifecycleState; stateReloadFailed?: true; warnings?: string[]; parallelNotes?: string[]; message: string }
	| { ok: false; status?: "blocked" | "error"; message: string };

export type UpdatePlanResult =
	| { ok: true; taskId: string; plan: TaskPlanSnapshot | undefined; message: string; archived?: true }
	| { ok: false; message: string };

export type SendTalkResult =
	| { ok: true; target: string; codename: string; message: string }
	| { ok: false; status?: "blocked" | "error"; message: string };

import type { BossFault } from "./boss-fault.js";

export interface PauseWorkOptions {
	/** Pause boss alongside the team (e.g. manual `/ordon pause` while boss is active, or boss interruption auto-pause). */
	pauseBoss?: boolean;
	/** Structured foreground boss fault recorded when auto-pausing due to an abnormal boss interruption. */
	bossFault?: BossFault;
}

export interface PauseResult {
	ok: boolean;
	pausedTasks: number;
	pausedMembers: string[];
	/** Whether boss itself was included in this pause. */
	bossPaused?: boolean;
	message: string;
	/** The Chinese counterpart of `message` for the human-facing `/ordon pause` echo; the model side only ever reads `message`. */
	messageZh?: string;
}

export interface ResumeResult {
	ok: boolean;
	resumedTasks: number;
	resumedMembers: string[];
	/** Whether boss had been paused (or held an active fault) before this resume. */
	bossResumed?: boolean;
	message: string;
	/** The Chinese counterpart of `message` for the human-facing `/ordon resume` echo; the model side only ever reads `message`. */
	messageZh?: string;
}

/** /** One person in a single hire request. */
export interface HireInput {
	name: string;
	codename?: string;
	role?: Role;
	department?: string;
	/** /** Optional: the parent department name when a nested sub-department is created (passed in when hiring a whole department at once). */
	parentDepartment?: string;
	persona?: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	/** /** Optional: clone source (`"boss"` / `"self"`, or an existing member name/codename); after strict sanitization it inherits that source's read-only research and recent conclusions. */
	cloneFrom?: string;
	/** /** Optional: focus hint used when Pi compaction triggers above 50k tokens. */
	cloneFocus?: string;
	/** Optional: mark this member as temporary (standalone temporary members auto-release when their own tasks finish). */
	temporary?: boolean;
	/** Optional: mark the target department as a temporary task-force department (dissolves automatically when its manager's task finishes). */
	departmentTemporary?: boolean;
}

export interface HireResult {
	ok: boolean;
	status: "admitted" | "pending" | "rejected" | "error";
	message: string;
	members: Member[];
	requestId?: string;
}

export interface TalkResult {
	taskId: string;
	target: string;
	title?: string;
	parentTaskId?: string;
	rootTaskId?: string;
	reviewOf?: string;
	reviewOfVersion?: number;
	followUpOf?: string;
	findingRef?: string;
	sourceClosed?: boolean;
	dependsOn?: TaskDependency[];
	/** `true` when the task was persisted in `queued` state waiting for upstream dependencies instead of launching immediately. */
	waitingDependency?: boolean;
	/** Unmet upstream dependencies when `waitingDependency === true`. */
	unmetDependencies?: TaskDependency[];
	/** Originating pool name when dispatched to a homogeneous `MemberPool`. */
	pool?: string;
	/** `true` when queued on a pool's shared waiting queue awaiting an idle member. */
	waitingPool?: boolean;
	/** 1-based position in the pool waiting queue when `waitingPool === true`. */
	poolQueuePosition?: number;
	/** /** Kept for old-call compatibility. The result is later returned to the assigner as `[reply from …]`. */
	reply: string;
	reportPath: string;
	/** /** Non-blocking reminders detected at dispatch time (e.g. file boundaries overlapping another in-flight write task). */
	warnings?: string[];
	/** Informational notes when parallel tasks touch the same file with disjoint declared `symbols` (no overlap warning). */
	parallelNotes?: string[];
	/** Soft advisory nudge suggesting `contextMode: "fresh" | "distilled"` when the target has heavy session context on an unrelated module. */
	contextHint?: string;
}

export type QueuedTask = PendingTask &
	Pick<StoredTask, "sender" | "generation" | "acceptedAt" | "started" | "reworkPrompt" | "reworkWorktree" | "priorReportKey"> & {
	cancellation: AbortController;
	resuming?: boolean;
	/** /** Not yet `reportedDone` when this resume was enqueued: if the task submits early during a queue-head turn, dequeue goes through `settleDeliveredReport` instead of re-running. */
	resumedBeforeDelivery?: boolean;
	/** Set on `/reload` or shared-rack crash recovery only for the exact task the member was waiting on: re-arm its wait timer without sending a resume prompt or waking an LLM turn. `taskId` binds the stamp to that one task so a queued sibling task is never held in `resumeWait`. */
	resumeWait?: { seconds: number; notifyHost: boolean; taskId: string };
	/** /** The superior already called finish_task(done) before the original turn ended, so wrap-up must not overwrite the report or send an extra receipt. */
	settledByFinish?: boolean;
	/** Set when a superior sent `talk` while this task's turn was in flight (allows a single in-turn delivery nudge if the reply ends without `deliver`). */
	hadSuperiorTalk?: boolean;
	/** Deliverables registered during this run for **other** tasks (the member may deliver a task other than the job it is running); the turn-end receipt for this job must not claim that body. */
	foreignDeliveries?: { taskId: string; version?: number }[];
	/** /** Metric baseline for this run, memory only, used to record metrics when finish_task(done) arrives early. */
	metricBaseline?: {
		startedAt: number;
		beforeUsage: { usage: MemberUsage; cost: number };
		memberRole: Role;
		memberDepartment: string;
		memberModel?: string;
		worktree: boolean;
	};
};

export type ReloadTask = Omit<QueuedTask, "cancellation"> & { taskId: string };

export interface ReloadWaitingMember {
	member: string;
	generation: number;
	/** The task the member is actually waiting on (tracker `taskId`), so only that task re-enters `resumeWait`. */
	taskId?: string;
	remainingSeconds: number;
	notifyHost: boolean;
	/** Effective activity-stall wakeup threshold of this wait, restored so the idle-stall timer survives `/reload`. */
	idleTimeoutMs?: number;
	/** Watched task/workflow scope of the idle-stall wake (omitted = all work owned by the waiter). */
	idleStallTasks?: string[];
}

export interface ReloadWaitState {
	members: ReloadWaitingMember[];
	barriers: import("./wait-barrier.js").WaitBarrierSnapshot[];
}

export interface OrdonRuntimeOptions {
	cwd: string;
	/** /** Team name to load (defaults to reading `PI_ORDON_TEAM` / `active-team` / `"default"`). */
	teamName?: string;
	/** /** Persisted foreground Pi session. Tasks from one-off sessions live in-process only. */
	sessionId?: string;
	/** /** Called after the approval request is written to disk. undefined means "handle it later". */
	requestHireApproval?: (request: HireRequest, signal: AbortSignal) => Promise<boolean | undefined>;
	/** /** Push a message back into the foreground session (boss receiving a worker's reply); the second argument is the delivery mode.
	 *  *  Returning `false` means the foreground is unreachable (session closed/switched); both `void` and `true` count as delivered. */
	deliverToBoss: (text: string, delivery?: BossDelivery) => boolean | void;
	/** Optional idle/waiting coalescing debounce window (ms) for merging back-to-back report/steer bursts before waking an idle superior (0 disables; foreground uses IDLE_COALESCE_MS). */
	idleCoalesceMs?: number;
	/** Hard cap (ms) from the first buffered item in an idle coalescing burst before forcing delivery (defaults to IDLE_COALESCE_MAX_MS). */
	idleCoalesceMaxMs?: number;
	/**
	 * When true (enabled by the foreground Boss extension), use `config.notifyCoalesceMs` (default 3s) for ordinary deferrable
	 * deliveries / `[ACCEPT]` / passed `bg_complete` while keeping blockers, escalations, `[ACCEPT BLOCKED]`, failed `bg_task`s,
	 * and completed `wait` barriers strictly 0ms immediate.
	 */
	useConfigNotifyCoalesce?: boolean;
	/** Optional debounce window (ms) for batching member `absorbUsage` writes to `team.json` (0 = immediate per-turn write; foreground extension uses 2000ms to prevent main-thread stalls under 10+ concurrent members). */
	usageFlushMs?: number;
	/** /** Hook fired when state or team changes, used to refresh the panel. */
	onChange?: () => void;
	/** Optional lightweight hook fired for high-frequency streaming events (`text_delta` / `tool_update` without state transition) so heavy overlays like `/ordon cost` are not dirtied on every token. */
	onStreamChange?: (member: string) => void;
	/** /** Optional visualization event callback (message routing, member activity, join/leave animations); the runtime never touches the UI. */
	onViz?: (event: VizEvent) => void;
	/** /** Non-blocking runtime warnings (e.g. a member's model config falling back to the default model). */
	onWarning?: (message: string) => void;
	/** Optional override for host-level provider API retry backoff delays (ms). Defaults to `[2000, 4000, 8000]` (3 retries); pass `[]` to disable retry/auto-pause. */
	providerRetryDelaysMs?: readonly number[];
	/** Fired after a member exhausts host provider retries and auto-pauses the whole team (used by the foreground extension to abort/notify Boss). */
	onProviderFaultPause?: (info: {
		actor: string;
		codename: string;
		taskId: string;
		fault: import("./boss-fault.js").BossFault;
		retries: number;
		result: PauseResult;
	}) => void;
	/** /** Optional: read the foreground Boss session's active entries (used by `hire(..., { cloneFrom: "boss" })` to extract read-only research and recent conclusions). */
	getBossSessionEntries?: () => readonly unknown[];
	/** /** Optional: read the foreground Boss session file path (written into the cloned session's `parentSession` metadata). */
	getBossSessionFile?: () => string | undefined;
	/** /** Optional: read cumulative foreground Boss usage and cost (used to record Boss root-task metrics into `metrics.jsonl`). */
	getBossUsage?: () => { usage: MemberUsage; cost: number; model?: string } | undefined;
	/** Optional: probe the foreground Boss Pi session's live registered & active tool table (`getAllTools()` + `getActiveTools()`). */
	getLiveToolRegistry?: () => LiveToolRegistrySnapshot | undefined;
	/** /** The model and thinking level the foreground boss currently uses: members without their own model/thinking config follow this value by default. */
	defaultModel?: { model?: string; thinkingLevel?: ThinkingLevel };
	/**
	 * Recovery mode: build with an empty roster and the default config instead of reading `team.json` / the project config.
	 * Only the recovery-class `/ordon team list|use|delete|clear` handler constructs such a runtime, precisely when the on-disk roster or
	 * config is what broke; every other command and every tool still goes through `ensureRuntime`, which rethrows, so writes stay fail-closed.
	 */
	recovery?: boolean;
}

export function messageFrom(sender: string, text: string): string {
	return `[from ${sender}]\n${text}`;
}

/**
 * * Who should receive this task's receipt (the first step of the accountability chain).
 *
*
 * * - dispatched by boss (or no assigner recorded) → `"boss"`: returns to the boss conversation as `[reply from X]`;
 * * - dispatched by a manager → that manager's name: the receipt returns to the supervisor session, which summarizes it before reporting up.
 * * - the assigner is no longer on the roster (fired) → falls back to boss: never leave a receipt with nowhere to go.
 */
export function replyRoute(pending: PendingTask | undefined, team: Team): "boss" | string {
	const assigner = pending?.assigner;
	if (!assigner || assigner === "boss") return "boss";
	if (!Object.hasOwn(team.members, assigner)) return "boss";
	const member = team.members[assigner];
	if (!member || member.role === "boss") return "boss";
	return assigner;
}

/**
 * * Zero-width character set (regex character-class source, without the brackets): emptiness checks and status-block line-start guarding share one definition,
 * * so the character set cannot drift between "emptiness counts zero width" and "line-start formatting does not".
 */
export const INVISIBLE_CHARS = "\\u200b\\u200c\\u200d\\u2060";

/** /** Zero-width set: U+200B zero-width space, U+200C zero-width non-joiner, U+200D zero-width joiner, U+2060 word joiner (BOM has already been stripped by trim). */
const INVISIBLE = new RegExp(`[${INVISIBLE_CHARS}]`, "gu");

/**
 * * Whether the body contains any visible characters.
 *
*
 * * `String.prototype.trim()` strips only Unicode whitespace (space, tab, newline…); zero-width characters are not in that set:
 * * `"\\u200b".trim()` is still `"\\u200b"`. So we strip zero width first and then trim, and use this **only** for emptiness checks; the body itself is never altered
 * * (a legitimate body that contains zero width must be persisted byte for byte).
 */
export function hasVisibleText(text: string): boolean {
	return text.replace(INVISIBLE, "").trim().length > 0;
}

/** /** Set of OrdonRuntime instances still alive in this process, so same-process `worktreeClaim` liveness checks can tell stopped instances apart. */
const activeRuntimeInstances = new Set<string>();

export function registerRuntimeInstance(instanceId: string): void {
	activeRuntimeInstances.add(instanceId);
}

export function unregisterRuntimeInstance(instanceId: string): void {
	activeRuntimeInstances.delete(instanceId);
}

export function isRuntimeInstanceActive(instanceId: string): boolean {
	return activeRuntimeInstances.has(instanceId);
}


/**
 * * Controlled context shared by the runtime sub-controllers (Roster / Delivery / Tasks) and the `OrdonRuntime` shell.
 *
*
 * * Single source of truth: all mutable state still lives on the `OrdonRuntime` instance and is read and written through strongly typed host interfaces.
 */
export interface RuntimeHost {
	readonly instanceId: string;
	readonly cwd: string;
	readonly paths: OrdonPaths;
	readonly config: OrdonConfig;
	readonly pool: RackPool;
	readonly tracker: StatusTracker;
	readonly worktrees: WorktreeCoordinator;
	readonly planState: PlanState;
	readonly waitBarriers: WaitBarrierManager;
	readonly followUpBatcher: FollowUpBatcher;
	readonly steerBatcher: SteerBatcher;
	readonly usageTracker: TaskUsageTracker;
	readonly options: OrdonRuntimeOptions;

	readonly pending: Map<string, QueuedTask>;
	readonly concurrentTasks: Set<string>;
	readonly taskPromises: Map<string, Promise<void>>;
	readonly assignedTasks: Map<string, AssignedTaskRecord>;
	readonly taskStore: TaskStore;
	readonly stoppingMembers: Set<string>;
	readonly sendingHandovers: Map<string, Promise<number>>;
	readonly memberSnapshots: Map<string, SnapshotMemory>;
	readonly draining: Set<Promise<void>>;
	/** Re-arm the tail-alert wake(s) after a real lifecycle transition (a settled ticket or a finished member run); omit `owner` to refresh boss and all sitting managers. */
	armTailAlertWake: (owner?: string) => void;
	/** Arm or refresh the per-employee single-task long-run system steer reminder (ordinary leaf members only). */
	armMemberLongTaskNudge?: (member: string) => void;
	/** Cancel an armed per-employee single-task long-run system steer reminder (`member` omitted cancels all). */
	cancelMemberLongTaskNudge?: (member?: string) => void;
	readonly taskQueues: Map<string, Promise<void>>;

	team: Team;
	approval: HireRequest | undefined;
	lastApproval: ApprovalRecord | undefined;
	approvalDialog: AbortController | undefined;
	releaseTaskSession: (() => void) | undefined;
	dispatchBatch: Promise<void> | undefined;
	mainWriter: Promise<void> | undefined;
	mainWriterMember: string | undefined;
	readonly defaultModel: { model?: string; thinkingLevel?: ThinkingLevel } | undefined;
	readonly bossState: string;
	readonly stopped: boolean;
	readonly closing: boolean;
	readonly isPaused: boolean;
	/** Per-actor latest `get_wf` semantic baseline tracker powering `get_wf({ section: "changes" })`. */
	readonly wfChangesTracker?: WfChangesTracker;

	reload(): Team;
	save(): void;
	/** /** The roster was just written by `saveTeamNow()`: refresh only the stat cache, so the next reload does not parse it again. */
	markRosterSaved(): void;
	/** Flush any debounced member usage / activeMs deltas to `team.json` before roster mutations or departures. */
	flushPendingMemberUsage?(): void;
	wire(member: Member): void;
	rebind(name: string, roleDistill?: RoleDistillSpec): Promise<string>;
	assertOpen(target: string): void;
	codenameOf(name: string): string;
	usageOf(name: string): { usage: MemberUsage; cost: number };
	isWriteTask(target: string): boolean;
	isSerialTask(target: string): boolean;
	isCurrentTask(task: Pick<StoredTask, "target" | "generation">): boolean;
	hasPausedTask(target: string, tasks?: readonly StoredTask[]): boolean;
/**
 * * Ownership snapshot for "this process's pause" (delivery gate only).
 *
*
 * * Two different questions from `hasPausedTask`: that one reads journal / tasks.json to decide whether a task is still paused, and flips to false as soon as a ticket is
 * * closed by `finish_task` during the pause; this one only answers "was this member suspended by this pause".
 */
	pausedTarget(name: string, tasks?: readonly StoredTask[]): boolean;
	lockPausedSessions(tasks: readonly StoredTask[]): () => void;
	pendingHireBlock(): string | undefined;
	memberTarget(input: string, command: string): { member: Member } | { message: string; messageZh?: string };
	memberContextOf(name: string, reanchor?: boolean): MemberContextBlock | null;
	syncMemberContext(name: string, reanchor?: boolean): Promise<void>;
	broadcastMemberContexts(reanchor?: boolean): void;
	/** /** Mark that a non-Boss principal triggered an org change, so Boss re-anchors its status block on the next turn (without disturbing Boss's own tool cache). */
	markBossExternalStateChange(): void;
	emitViz(event: VizEvent): void;
	onChange(): void;
	onWarning(message: string): void;

	// // Cross-sub-controller entry points (forwarded through the runtime so unit tests can still spy on runtime methods).
	hire(
		inputs: HireInput[],
		applicant?: { name: string; generation: number; department: string },
		options?: { notifyDirectSpan?: boolean; nonBlockingApproval?: boolean; suppressDirectSpanCheck?: boolean },
	): Promise<HireResult>;
	hireWithExistingMoves(
		inputs: HireInput[],
		existingMoves: readonly HireDepartmentExistingMove[],
		applicant?: { name: string; generation: number; department: string },
		options?: { notifyDirectSpan?: boolean; nonBlockingApproval?: boolean },
		poolAttachments?: readonly HirePoolAttachment[],
	): Promise<HireResult>;
	fire(names: string[], actor?: string): Promise<{ ok: boolean; message: string }>;
	createDepartment(
		name: string,
		manager: string,
		options?: { parent?: string; members?: string[]; actor?: string; temporary?: boolean },
	): Promise<{ ok: boolean; message: string; messageZh?: string; department?: string }>;
	moveMembers(
		department: string,
		members: string[],
		options?: { actor?: string },
	): Promise<{ ok: boolean; message: string; messageZh?: string; moved?: string[] }>;
	appointManager(
		department: string,
		manager: string,
		options?: { actor?: string },
	): Promise<{ ok: boolean; message: string; messageZh?: string }>;
	dissolveEmptyDepartment(
		department: string,
		options?: { actor?: string },
	): Promise<{ ok: boolean; message: string; department?: string }>;
	transferToDepartment(
		request: import("./roster/transfer.js").DepartmentTransferRequest,
	): Promise<import("./roster/transfer.js").DepartmentTransferResult>;
	createTask(target: string, text: string, assigner?: string, source?: "user", brief?: TaskBrief, actorGeneration?: number): Promise<TalkResult>;
	/** `actorGeneration` is the caller session generation: the ledger write re-checks it against the roster read inside the lock (same-name rehire). */
	updateTask(actor: string, taskId: string, patch: TaskPatchInput, actorGeneration?: number): Promise<UpdateTaskResult>;
	/** `actorGeneration` is the caller session generation: the plan write re-checks it against the roster read inside the lock (same-name rehire). */
	updatePlan(actor: string, rawInput: unknown, actorGeneration?: number): UpdatePlanResult;
	refreshMemberPlanStatus(memberName: string, treeLines?: string[]): void;
	sendTalk(from: string, targetRaw: string, text: string, taskId?: string, signal?: AbortSignal): Promise<SendTalkResult>;
	finishTask(
		actor: string,
		taskId: string,
		opts?: {
			outcome?: "done" | "cancelled";
			summary?: string;
			wrapUpWaitMs?: number;
			actorGeneration?: number;
			cascade?: boolean;
			merge?: boolean;
			strategy?: WorktreeMergeStrategy;
			message?: string;
		},
	): Promise<FinishTaskResult>;
	finishTasks(
		actor: string,
		taskIds: readonly string[],
		opts?: {
			outcome?: "done" | "cancelled";
			summary?: string;
			actorGeneration?: number;
			cascade?: boolean;
			merge?: boolean;
			strategy?: WorktreeMergeStrategy;
			message?: string;
			itemOverrides?: ReadonlyMap<string, FinishTaskItemOverride>;
		},
	): Promise<BatchFinishTaskResult>;
	formatCapacityLine?(owner: string): string;
	blockedFromEditing(): string | undefined;
	pendingApproval(): HireRequest | undefined;
	cancelTasks(targets?: ReadonlySet<string>): number;
	/** /** Cut only the result channel (abort signal), keyed precisely by taskId; pending entries are left alone and waiters are not notified until the stop is confirmed. */
	quiesceTasks(taskIds: ReadonlySet<string>): number;
	/** /** Waiter wrap-up (barrier settle + assigner wake) for tasks whose stop is confirmed; must run only after roster validation/commit succeeds. */
	notifyStoppedTasks(items: ReadonlyArray<{ taskId: string; target: string; assigner?: string }>): void;
	/** /** After a failed review, restore same-generation tasks to a resumable state (from the entry snapshot taken before they were stopped; newer generations do not take over). */
	recoverQuiesced(quiesced: ReadonlyMap<string, QueuedTask>, generations: ReadonlyMap<string, number>): Promise<number>;
	/** /** Single choke point for cross-controller writes to pending/concurrentTasks: clear the in-memory tracking entry by taskId. */
	dropTaskTracking(taskId: string): boolean;
	/** /** Settle a concurrent ticket: if taskId is in concurrentTasks, drop its pending entry as well and return true. */
	completeConcurrentTask(taskId: string): boolean;
	/** /** When a succession hands a ticket over, update the assigner metadata of the in-flight pending entry in memory. */
	rebindPendingAssigner(
		taskId: string,
		next: { assigner?: string; sender: string; assignerDepartment?: string; assignerGeneration?: number },
	): void;
	reloadAssignedTasks(force?: boolean): void;
	mutateAssignedTasks<T>(
		mutate: (tasks: Map<string, AssignedTaskRecord>, markDirty: () => void) => T & NotPromise<T>,
		// // `closing` may only be injected by the host (process shutdown = no persistence and no warnings); callers must not override it.
		options?: Omit<TaskStoreMutateOptions<T>, "closing">,
	): TaskStoreMutation<T>;
	assignedTasksOf(name: string): AssignedTaskRecord[];
	releaseWorktree(member: string, options?: { requireConfirmed?: boolean }): Promise<string | undefined>;
	bindMemberWorktree(member: string, record: WorktreeRecord): Promise<string | undefined>;
	ensureHomeWorktree(member: string): Promise<{ bound: boolean; warning?: string }>;
	homeWorktreeOf(member: string): WorktreeRecord | undefined;
	reconcileHomeBinding(member: string): Promise<string | undefined>;
	requiresDepartmentIsolation(target: string, assigner?: string): boolean;
	releaseWorktreeHolders(taskId: string): Promise<string | undefined>;
	settleWorktree(
		taskId: string,
		action: "merge" | "drop",
		options?: {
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
			snapshotVerification?: import("./worktree.js").SnapshotMergeVerification;
			dropIgnored?: boolean;
		},
	): Promise<{ ok: boolean; cleanupIncomplete?: boolean; conflictAborted?: boolean; message: string; messageZh?: string }>;
	worktreeList(): WorktreeRecord[];
	worktreeOf(taskId: string): WorktreeRecord | undefined;
	withReusedWorktree<T>(taskId: string, expected: WorktreeRecord, run: () => T & NotPromise<T>): { ok: true; value: T } | { ok: false; reason: string };
	departmentWorktreeOf(department: string): WorktreeRecord | undefined;
	ensureDepartmentWorktree(
		department: string,
		options?: { owner?: string; assigner?: string },
	): { ok: true; record: WorktreeRecord; created: boolean; message: string } | { ok: false; message: string };
	ensureWorkflowWorktree(
		wfId: string,
		options: {
			owner: string;
			ownerDepartment?: string;
			assigner?: string;
			parentWorktreeId?: string;
			autoCheckpointBase?: boolean;
		},
	): ReturnType<WorktreeCoordinator["ensureWorkflowWorktree"]>;
	bindSharedWorktree(
		worktreeId: string,
		target: string,
		record: WorktreeRecord,
	): ReturnType<WorktreeCoordinator["bindSharedWorktree"]>;
	mergeWorktree(
		taskId: string,
		options?: { targetDir?: string; strategy?: WorktreeMergeStrategy; message?: string; abortOnConflict?: boolean },
	): { ok: boolean; cleanupIncomplete?: boolean; conflictAborted?: boolean; message: string; messageZh?: string };
	syncWorktree(
		taskId: string,
		options?: Parameters<WorktreeCoordinator["syncWorktree"]>[1],
	): ReturnType<WorktreeCoordinator["syncWorktree"]>;
	commitWorktree(
		taskId: string,
		message: string,
		options?: Parameters<WorktreeCoordinator["commitWorktree"]>[2],
	): ReturnType<WorktreeCoordinator["commitWorktree"]>;
	readDepartmentBoard(department: string): string;
	writeDepartmentBoard(department: string, content: string): string;
	readWorkflowBoard(wfId: string, actor?: string): WorkflowBoardReadResult;
	mutateWorkflowBoard(wfId: string, mutation: BoardMutationInput, actor?: string): WorkflowBoardWriteResult;
	inspectWorktree(taskId: string, options?: WorktreeShowOptions): { ok: boolean; message: string; messageZh?: string; diff?: string };
	previewWorktreeIntegration(
		ids: readonly string[],
		options?: {
			targetDir?: string;
			strategy?: WorktreeMergeStrategy | "linear";
			units?: readonly string[];
			errors?: ReadonlyMap<string, string>;
		},
	): ReturnType<WorktreeCoordinator["previewIntegration"]>;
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
	): ReturnType<WorktreeCoordinator["createIntegrationSnapshot"]>;
	listDepartmentDeliveryReports(
		options?: { ownerDepartment?: string; skipDependencyProbe?: boolean },
	): ReturnType<WorktreeCoordinator["listDepartmentDeliveryReports"]>;
	prewarmDepartmentDeliveryReportsAsync?(
		options?: { ownerDepartment?: string; skipDependencyProbe?: boolean; primeDirtyMemo?: boolean },
	): Promise<number>;
	prewarmDepartmentWorktreesAsync?(
		ids?: readonly string[],
		options?: { skipDependencyProbe?: boolean; primeDirtyMemo?: boolean },
	): Promise<number>;
	linearMergeDepartmentWorktree(
		taskId: string,
		options?: {
			targetDir?: string;
			units?: readonly string[];
			mode?: "linear" | "squash";
			message?: string;
			keepWorktree?: boolean;
			requester?: string;
			snapshotVerification?: import("./worktree.js").SnapshotMergeVerification;
		},
	): Promise<{
		ok: boolean;
		landedUnits: Array<{ unitId: string; title: string; commit: string }>;
		heldBackUnits: string[];
		keepWorktree: boolean;
		baseHead?: string;
		resultTree?: string;
		message: string;
		messageZh?: string;
	}>;
	mergeDepartmentSnapshot(
		snapshotId: string,
		options?: { targetDir?: string; message?: string; keepWorktree?: boolean; requester?: string },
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
		provenance?: import("./tree-provenance.js").DeliveryTreeProvenance;
		message: string;
		messageZh?: string;
	}>;
	discardWorktree(taskId: string, options?: { force?: boolean }): { ok: boolean; message: string; messageZh?: string };
	pruneWorktrees(options?: Parameters<WorktreeCoordinator["pruneWorktrees"]>[0]): ReturnType<WorktreeCoordinator["pruneWorktrees"]>;
	resolveWorktreeDepartment(record: WorktreeRecord): string | undefined;
	isolationVerdict(target: string, forceIsolate?: boolean): ReturnType<WorktreeCoordinator["isolationVerdict"]>;
	isolateFor(
		taskId: string,
		target: string,
		verdict?: ReturnType<WorktreeCoordinator["isolationVerdict"]>,
		existing?: WorktreeRecord,
		assigner?: string,
	): ReturnType<WorktreeCoordinator["isolateFor"]>;
	deliverBossDirect(text: string, urgent: boolean, meta?: { guard?: NotificationGuard; taskId?: string }): boolean;
	/** /** Take the replay queue (so `flushFollowUps` can merge deliveries); on failure, put the entries back in original order with `restoreReplayedBoss`. */
	takeReplayedBoss(): QueuedFollowUp[];
	/** Read-only view of the replay queue: replay dedupe must also see a copy that already sits there. */
	peekReplayedBoss(): readonly QueuedFollowUp[];
	/** Transform or evict items from the Boss replay queue and return dropped items. */
	pruneReplayedBoss(transform: (item: QueuedFollowUp) => FollowUpPruneResult): QueuedFollowUp[];
	restoreReplayedBoss(items: readonly QueuedFollowUp[]): void;
	/** /** Acknowledge buffer entries already delivered to Boss, and atomically remove the matching records from the persisted `boss-buffer.json`. */
	acknowledgePersistedBossBuffer(items: readonly QueuedFollowUp[]): void;
	/** Eagerly evict stale queued/buffered notifications referencing `taskId` across all queues and settle their markers/buffers. */
	evictStaleNotificationsForTask(taskId: string): number;
	/** `false` = only parked in an in-memory batcher or refused by the front end, so a durable receipt marker must stay set. */
	announceToBoss(
		text: string,
		urgent?: boolean,
		opts?: {
			taskId?: string;
			settlesTask?: boolean;
			deferrable?: boolean;
			bypassCoalesce?: boolean;
			receiptVersion?: number;
			guard?: NotificationGuard;
			eventType?: WaitEventType;
		},
	): boolean;
	/** Deliver a released barrier aggregate and settle the markers of the receipts it carried, but only when it really left or landed durably. */
	deliverBarrierRelease(entry: { owner: string; text: string | undefined; collected: readonly BufferedReceipt[] }, taskId: string): void;
	deliverReceipt(
		route: string,
		text: string,
		meta?: {
			from?: string;
			taskId?: string;
			department?: string;
			generation?: number;
			urgent?: boolean;
			settlesTask?: boolean;
			deferrable?: boolean;
			eventType?: WaitEventType;
			guard?: NotificationGuard;
		},
	): void;
	deliverMemberDirect(
		route: string,
		text: string,
		meta?: { from?: string; taskId?: string; department?: string; generation?: number; urgent?: boolean; guard?: NotificationGuard },
	): void;
	deliverSuperiorFollowUp(
		owner: string,
		item: QueuedFollowUp,
	): void;
	flushFollowUps(owner: string): boolean;
	flushSteers(owner: string): boolean;
	handoverWaitBarrier(owner: string, department: string | undefined, options?: { silent?: boolean }): void;
	deliverHandover(department: string): Promise<number>;
	/** `true` = the item really landed in the durable handover book; a durable marker may only be settled then. */
	queueHandover(department: string | undefined, item: Omit<HandoverItem, "id" | "at">, options?: { silent?: boolean }): boolean;
	/** Settle the versioned "receipt not routed" markers of items that really landed in a durable sink (the handover book written during an orderly stop). */
	settleReceiptMarkers?(items: readonly QueuedFollowUp[]): void;
	/** Task ids currently waiting in the durable handover book; their own delivery settles the markers, so startup recovery skips them. */
	handoverTaskIds(): ReadonlySet<string>;
	/** /** Record that `from` sent `target` a conversation/blocking report that awaits a reply, and clear `target`'s expectation of waiting on `from`. */
	noteAwaitingReply(from: string, target: string): void;
	/** /** Mark that a `talk` delivery to `target` is in flight, so the IPC window is not misjudged as an isolated idle wait. */
	markTalkDeliveryInFlight(target: string, active: boolean): void;
	/** Mark that an async workflow effect (`executeEffects`) for `wfId` is in flight, preventing `checkWaitStalls` from firing premature `WAIT OVER` between step settle and workflow notification/dispatch. */
	markWorkflowEffectInFlight?(wfId: string, owner: string, active: boolean): void;
	/** /** Check the current wait graph for deadlock cycles and isolated idle waits, and wake them immediately to break the stall; nodes in `justWoken` were just woken, so skip duplicate sends. */
	checkWaitStalls(justWoken?: ReadonlySet<string>): void;
	/** /** Deliver a single system receipt into a department manager's session (for asynchronous approval decisions, or the legacy one-way event path). */
	replyToManager(actor: MemberIdentity, text: string): Promise<void>;
	/** Render the standalone uncapped `[READY]` actionable queue + `[Capacity]` for `get_task({ section: "ready" })` (`undefined` if ledger unreadable). */
	formatReadyQueue(owner?: string): string | undefined;
	/** Render the standalone uncapped `[DECISIONS]` batch decision queue (`undefined` when the ledger is unreadable). */
	formatDecisionsQueue(owner?: string): string | undefined;
	/** Whether `owner` (`"boss"` or a sitting manager) currently has any running `bg_task`. */
	hasRunningBgTasks(owner: string): boolean;
	/** Currently running `bg_task` ids owned by `owner`. */
	runningBgTaskIdsOf(owner: string): string[];
	/** Compact summaries of currently running `bg_task`s owned by `owner` for `[Capacity]` display. */
	runningBgTasksOf(owner: string): CapacityBgTaskView[];
	/** Running + most recent completed `bg_task` views owned by `owner` for decision-dashboard display. */
	recentBgTasksOf(owner: string, maxCompleted?: number): BgTaskView[];
	/** Terminal `bg_task` ids already inspected/cancelled by their owner, whose queued completion notices should be dropped. */
	readonly acknowledgedBgTasks: ReadonlySet<string>;
	/** Mark a `bg_task` id as acknowledged by its owner and eagerly evict any queued completion notices for it. */
	noteAcknowledgedBgTask?(bgTaskId: string): void;
	/** Cancel all running `bg_task`s owned by `owner` (e.g. when a manager is suspended/fired). */
	cancelBgTasksOf(owner: string, reason: string): number;
	/** Execute a `bg_task` start/list/status/cancel request on behalf of `owner` (`"boss"` or a sitting manager). */
	runBgTask(owner: string, params: BgTaskRequestParams, actorGeneration?: number): BgTaskActionResult;
	/** Attempt automatic release of a standalone temporary member or automatic dissolve of a temporary department after a task finishes (`outcome === "done"`). */
	releaseTemporaryAfterTask(
		target: string,
		options?: { actor?: string; triggeredByTaskId?: string },
	): Promise<{ released: boolean; deferred?: boolean; note?: string }>;
	/** Clear any deferred auto-release marker on a temporary member or temporary department when new work is dispatched to them. */
	clearAutoReleasePending(target: string): void;
	/** Re-check deferred temporary releases after a worktree settles or a background task finishes. */
	sweepDeferredTemporaryReleases(options?: { actor?: string; members?: readonly string[]; departments?: readonly string[] }): Promise<string[]>;
	/** Run a `pool` management action (`create` / `add` / `remove` / `dissolve` / `list`) for Boss or a sitting Manager. */
	handlePoolAction(
		actor: string,
		params: import("../tools/pool-schema.js").PoolToolParams,
		options?: { actorGeneration?: number },
	): Promise<{ ok: boolean; name?: string; members?: string[]; message: string }>;
	/** Drain FIFO waiting tasks for `poolName` (or all pools when omitted) into newly idle members. */
	drainPoolQueue(poolName?: string): { claimed: Array<{ taskId: string; pool: string; member: string }> };
	/** Mark a temporary pool as ready to auto-dissolve once all its tasks & worktrees settle, then sweep. */
	onPoolTaskSettled(poolName?: string): Promise<void>;
	/** Create/launch one or more unified `wf-*` workflows (or rework round N+1 on an existing `wfId`). */
	createWf(
		actor: string,
		params: import("../tools/wf-schema.js").BossCreateWfParams | import("../tools/wf-schema.js").MemberCreateWfParams,
		options?: { actorGeneration?: number },
	): Promise<import("./graph-engine.js").CreateWfResult>;
	/** Amend an in-flight running workflow node contract (or Boss root workflow). */
	updateWf(
		actor: string,
		params: import("../tools/wf-schema.js").BossUpdateWfParams | import("../tools/wf-schema.js").MemberUpdateWfParams,
		options?: { actorGeneration?: number },
	): Promise<import("./graph-engine.js").UpdateWfResult>;
	/** Settle/merge returned write workflows, cancel running/blocked workflows, or close Boss root. */
	finishWf(
		actor: string,
		params: import("../tools/wf-schema.js").BossFinishWfParams | import("../tools/wf-schema.js").MemberFinishWfParams,
		options?: { actorGeneration?: number },
	): Promise<import("./graph-engine.js").FinishWfResult>;
	/** Inspect a single workflow/task or render overview sections. */
	getWfText(
		actor: string,
		params?: import("../tools/wf-schema.js").BossGetWfParams | import("../tools/wf-schema.js").MemberGetWfParams,
	): string;
	/** Notify the workflow engine when a workflow-bound task calls `deliver`. Returns whether default receipt routing should be suppressed. */
	onWorkflowTaskDelivered(
		input: import("./graph-engine.js").WorkflowDeliveryInput,
	): import("./graph-engine.js").WorkflowDeliveryOutcome;
	/** Notify the workflow engine when a workflow step fails or ends without calling `deliver`. */
	onWorkflowTaskFailed(input: {
		taskId: string;
		workflowId: string;
		workflowNodeId: string;
		reason: string;
		fallbackText?: string;
		reportPath?: string;
		senderName?: string;
	}): boolean;
	/** Notify the workflow engine when any task settles via `finish_task` (`done` / `cancelled`). */
	onWorkflowTaskSettled(taskId: string, outcome: "done" | "cancelled"): void;
	/** Whether `owner` (`"boss"` or sitting manager) currently has any active in-flight workflow node (including running gates or waitingPool tasks). */
	hasActiveWorkflowForOwner(owner: string, workflowId?: string): boolean;
	/** Active (`status === "running"`) workflow ids currently owned by `owner`. */
	activeWorkflowIdsForOwner?(owner: string): string[];
	/** Re-evaluate tasks waiting on `dependsOn` after an upstream deliver/merge/finish/rework/fail/drop transition. */
	reconcileDependentTasks(triggerTaskId?: string): {
		activated: Array<{ taskId: string; target: string; codename: string }>;
		blocked: Array<{ taskId: string; assigner: string; reason: string }>;
	};
	providerRetryDelaysMs(): readonly number[];
	triggerProviderFaultPause(actor: string, taskId: string, fault: import("./boss-fault.js").BossFault, retries: number): boolean;
}
