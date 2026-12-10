import type { StewardPaths } from "../project/paths.js";
import type { RackPool } from "../rack/host.js";
import type { MemberContextBlock, RackEvent, RoleDistillSpec } from "../rack/rack-protocol.js";
import type { HireRequest } from "../team/approval.js";
import type { ApprovalRecord } from "../team/hire.js";
import type {
	BossDelivery,
	Member,
	MemberUsage,
	Role,
	StewardConfig,
	Team,
	ThinkingLevel,
} from "../team/types.js";
import type { VizEvent } from "../tui/view/types.js";
import type { TaskBrief, TaskPatchInput } from "./brief.js";
import type { TaskPlanSnapshot } from "./task-plan.js";
import type { TaskUsageTracker } from "./task-usage.js";
import type { FollowUpBatcher, QueuedFollowUp, SteerBatcher } from "./followup-batch.js";
import type { HandoverItem } from "./handover.js";
import type { TaskLifecycleState } from "./inject.js";
import type { PlanState } from "./plan-state.js";
import type { SnapshotMemory } from "./report.js";
import type { StatusTracker } from "./status.js";
import type { PendingTask, StoredTask } from "./task-journal.js";
import type { TaskRunSnapshot, TaskStore, TaskStoreMutateOptions, TaskStoreMutation, UnifiedTaskRecord } from "./task-store.js";
import type { WaitBarrierManager } from "./wait-barrier.js";
import type { WorktreeMergeStrategy, WorktreeRecord } from "./worktree.js";
import type { WorktreeCoordinator } from "./worktree-coordinator.js";

export type ReportEvent = Extract<RackEvent, { kind: "report" }>;
export type UsageEvent = Extract<RackEvent, { kind: "usage" }>;
export type DelegateEvent = Extract<RackEvent, { kind: "delegate" }>;
export type TalkEvent = Extract<RackEvent, { kind: "talk" }>;
export type ReworkTaskEvent = Extract<RackEvent, { kind: "rework_task" }>;
export type FinishTaskEvent = Extract<RackEvent, { kind: "finish_task" }>;
export type WorktreeEvent = Extract<RackEvent, { kind: "worktree" }>;
export type BoardEvent = Extract<RackEvent, { kind: "board" }>;
export type DeptEvent = Extract<RackEvent, { kind: "dept" }>;
export type NoteEvent = Extract<RackEvent, { kind: "note" }>;
export type PlanEvent = Extract<RackEvent, { kind: "plan" }>;
export type UpdateTaskEvent = Extract<RackEvent, { kind: "update_task" }>;
export type MemberIdentity = Pick<Member, "name" | "generation">;

export type AssignedTaskRecord = UnifiedTaskRecord;
export type { TaskRunSnapshot };

export type FinishTaskResult =
	| { ok: true; taskId: string; target: string; codename: string; outcome: "done" | "cancelled"; reportPath?: string; message: string }
	| { ok: false; message: string };

export interface BatchFinishTaskItem {
	taskId: string;
	ok: boolean;
	target?: string;
	codename?: string;
	reportPath?: string;
	message: string;
}

export interface BatchFinishTaskResult {
	ok: boolean;
	outcome: "done" | "cancelled";
	results: BatchFinishTaskItem[];
	succeeded: number;
	failed: number;
	message: string;
}

export type UpdateTaskResult =
	| { ok: true; taskId: string; target: string; codename: string; reactivated?: boolean; state?: TaskLifecycleState; stateReloadFailed?: true; warnings?: string[]; message: string }
	| { ok: false; status?: "blocked" | "error"; message: string };

export type UpdatePlanResult =
	| { ok: true; taskId: string; plan: TaskPlanSnapshot | undefined; message: string }
	| { ok: false; message: string };

export type SendTalkResult =
	| { ok: true; target: string; codename: string; message: string }
	| { ok: false; status?: "blocked" | "error"; message: string };

export type ReworkTaskResult =
	| { ok: true; taskId: string; target: string; codename: string; state?: TaskLifecycleState; message: string }
	| { ok: false; status?: "blocked" | "error"; message: string };

export interface PauseResult {
	ok: boolean;
	pausedTasks: number;
	pausedMembers: string[];
	message: string;
}

export interface ResumeResult {
	ok: boolean;
	resumedTasks: number;
	resumedMembers: string[];
	message: string;
}

/** 一次 hire 请求里的一个人。 */
export interface HireInput {
	name: string;
	codename?: string;
	role?: Role;
	department?: string;
	/** 可选：新建嵌套子部门时的上级部门名（按部门整建制招募时传入）。 */
	parentDepartment?: string;
	persona?: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	/** 可选：克隆来源（`"boss"` / `"self"` 或已有成员名/代号），严格清洗后继承其只读调研与近期结论。 */
	cloneFrom?: string;
	/** 可选：超 50k token 触发 Pi 压缩时的聚焦提示。 */
	cloneFocus?: string;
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
	/** 保留旧调用兼容。结果稍后以 `[reply from …]` 的形式回给派活人。 */
	reply: string;
	reportPath: string;
	/** 派活时检测到的非阻断提醒（例如文件边界与其它在途写任务重叠）。 */
	warnings?: string[];
}

export type QueuedTask = PendingTask &
	Pick<StoredTask, "sender" | "generation" | "acceptedAt" | "started" | "reworkPrompt" | "reworkWorktree" | "priorReportKey"> & {
	cancellation: AbortController;
	resuming?: boolean;
	/** 恢复入队那一刻尚未 `reportedDone`：排队期间若在队首回合内提前交卷，出队时走 `settleDeliveredReport` 而不是重跑。 */
	resumedBeforeDelivery?: boolean;
	/** 上级已在原回合结束前调用 finish_task(done) 结单，收尾时不得覆写报告或补发回执。 */
	settledByFinish?: boolean;
	/** 本次执行的指标基线，仅存内存，供提前 finish_task(done) 时补记 metrics。 */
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

export interface StewardRuntimeOptions {
	cwd: string;
	/** 指定要加载的团队名（默认读 `PI_STEWARD_TEAM` / `active-team` / `"default"`）。 */
	teamName?: string;
	/** 持久化的前台 Pi 会话。一次性会话的任务只在进程内保留。 */
	sessionId?: string;
	/** 审批申请写盘后调用。undefined 表示暂不处理。 */
	requestHireApproval?: (request: HireRequest, signal: AbortSignal) => Promise<boolean | undefined>;
	/** 把一条消息塞回前台会话（boss 收到 worker 的回复）；第二参是投递方式。
	 *  返回 `false` 表示前台已不可达（会话关闭/切换）；`void` 或 `true` 都按投出处理。 */
	deliverToBoss: (text: string, delivery?: BossDelivery) => boolean | void;
	/** 状态或团队发生变化时的钩子，用于刷面板。 */
	onChange?: () => void;
	/** 可选：可视化事件回调（消息路由、成员活跃度与入职/暂离动画），runtime 不碰 UI。 */
	onViz?: (event: VizEvent) => void;
	/** 非阻断运行时告警（例如成员模型配置回退到默认模型）。 */
	onWarning?: (message: string) => void;
	/** 可选：读取前台 Boss 当前会话活跃条目（供 `hire(..., { cloneFrom: "boss" })` 提取只读调研与近期结论）。 */
	getBossSessionEntries?: () => readonly unknown[];
	/** 可选：读取前台 Boss 当前会话文件路径（写入克隆会话的 `parentSession` 元数据）。 */
	getBossSessionFile?: () => string | undefined;
	/** 前台 boss 当前使用的模型与思考强度：未单独配置模型/思考的成员默认跟随此值。 */
	defaultModel?: { model?: string; thinkingLevel?: ThinkingLevel };
}

export function messageFrom(sender: string, text: string): string {
	return `[from ${sender}]\n${text}`;
}

/**
 * 这条活的回执该给谁（逐级权责的第一步）。
 *
 * - boss 派的（或没记派活人）→ `"boss"`：以 `[reply from X]` 回到老板对话；
 * - manager 派的 → 该 manager 的 name：回执回到主管会话，由它汇总后再上报。
 * - 派活人已经不在花名册里（被开除）→ 退回 boss：不留无处可去的回执。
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
 * 零宽字符集合（正则字符类源码，不含方括号）：判空与状态块行首防伪共用同一口径，
 * 避免「判空认零宽、行首格式化不认」的字符集漂移。
 */
export const INVISIBLE_CHARS = "\\u200b\\u200c\\u200d\\u2060";

/** 零宽集合：U+200B 零宽空格、U+200C 零宽非连接符、U+200D 零宽连接符、U+2060 词连接符（BOM 已被 trim 剥掉）。 */
const INVISIBLE = new RegExp(`[${INVISIBLE_CHARS}]`, "gu");

/**
 * 正文里有没有可见字符。
 *
 * `String.prototype.trim()` 只剥 Unicode 空白（空格、制表、换行…），零宽字符不在它的集合里：
 * `"\u200b".trim()` 仍是 `"\u200b"`。这里先剥零宽再 trim，**只用来判空**，不改正文本身
 * （夹杂零宽的合法正文落盘必须逐字节保留原字符）。
 */
export function hasVisibleText(text: string): boolean {
	return text.replace(INVISIBLE, "").trim().length > 0;
}

/** 当前进程内仍活跃的 StewardRuntime 实例集合，供同进程 `worktreeClaim` 判活区分已停机实例。 */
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
 * 运行时子控制器（Roster / Delivery / Tasks）与 `StewardRuntime` 主壳共享的受控上下文。
 *
 * 保持单一真相：所有可变状态仍驻留在 `StewardRuntime` 实例上，通过强类型宿主接口读写。
 */
export interface RuntimeHost {
	readonly instanceId: string;
	readonly cwd: string;
	readonly paths: StewardPaths;
	readonly config: StewardConfig;
	readonly pool: RackPool;
	readonly tracker: StatusTracker;
	readonly worktrees: WorktreeCoordinator;
	readonly planState: PlanState;
	readonly waitBarriers: WaitBarrierManager;
	readonly followUpBatcher: FollowUpBatcher;
	readonly steerBatcher: SteerBatcher;
	readonly usageTracker: TaskUsageTracker;
	readonly options: StewardRuntimeOptions;

	readonly pending: Map<string, QueuedTask>;
	readonly concurrentTasks: Set<string>;
	readonly taskPromises: Map<string, Promise<void>>;
	readonly assignedTasks: Map<string, AssignedTaskRecord>;
	readonly taskStore: TaskStore;
	readonly stoppingMembers: Set<string>;
	readonly sendingHandovers: Map<string, Promise<number>>;
	readonly memberSnapshots: Map<string, SnapshotMemory>;
	readonly draining: Set<Promise<void>>;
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

	reload(): Team;
	save(): void;
	/** 花名册刚由 `saveTeamNow()` 写定：只刷新 stat 缓存，下一次 reload 不重复解析。 */
	markRosterSaved(): void;
	wire(member: Member): void;
	rebind(name: string, roleDistill?: RoleDistillSpec): Promise<string>;
	assertOpen(target: string): void;
	codenameOf(name: string): string;
	usageOf(name: string): { usage: MemberUsage; cost: number };
	isWriteTask(target: string): boolean;
	isCurrentTask(task: Pick<StoredTask, "target" | "generation">): boolean;
	hasPausedTask(target: string, tasks?: readonly StoredTask[]): boolean;
/**
 * 「本进程这一次暂停」的归属快照（投递闸门专用）。
 *
 * 与 `hasPausedTask` 是两件事：后者读 journal / tasks.json 判断任务是否还在暂停中，工单在暂停期被
 * `finish_task` 结单后它立刻转 false；这里只回答「这个成员是不是被这次暂停挂起来的」。
 */
	pausedTarget(name: string): boolean;
	lockPausedSessions(tasks: readonly StoredTask[]): () => void;
	pendingHireBlock(): string | undefined;
	memberTarget(input: string, command: string): { member: Member } | { message: string };
	memberContextOf(name: string, reanchor?: boolean): MemberContextBlock | null;
	syncMemberContext(name: string, reanchor?: boolean): Promise<void>;
	broadcastMemberContexts(reanchor?: boolean): void;
	/** 标记非 Boss 主体触发了组织变更，推动 Boss 下轮立即重锚状态块（不误伤 Boss 自身工具缓存）。 */
	markBossExternalStateChange(): void;
	emitViz(event: VizEvent): void;
	onChange(): void;
	onWarning(message: string): void;

	// 跨子控制器协作入口（通过 runtime 转发，保持单测对 runtime 方法的 spy 依然生效）。
	hire(
		inputs: HireInput[],
		applicant?: { name: string; generation: number; department: string },
		options?: { notifyDirectSpan?: boolean; nonBlockingApproval?: boolean },
	): Promise<HireResult>;
	fire(names: string[], actor?: string): Promise<{ ok: boolean; message: string }>;
	createDepartment(
		name: string,
		manager: string,
		options?: { parent?: string; members?: string[]; actor?: string },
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
	createTask(target: string, text: string, assigner?: string, source?: "user", brief?: TaskBrief): Promise<TalkResult>;
	updateTask(actor: string, taskId: string, patch: TaskPatchInput): Promise<UpdateTaskResult>;
	updatePlan(actor: string, rawInput: unknown): UpdatePlanResult;
	refreshMemberPlanStatus(memberName: string, treeLines?: string[]): void;
	sendTalk(from: string, targetRaw: string, text: string, taskId?: string, signal?: AbortSignal): Promise<SendTalkResult>;
	reworkTask(from: string, taskId: string, text: string, signal?: AbortSignal): Promise<ReworkTaskResult>;
	finishTask(actor: string, taskId: string, opts?: { outcome?: "done" | "cancelled"; summary?: string }): Promise<FinishTaskResult>;
	finishTasks(
		actor: string,
		taskIds: readonly string[],
		opts?: { outcome?: "done" | "cancelled"; summary?: string },
	): Promise<BatchFinishTaskResult>;
	pendingApproval(): HireRequest | undefined;
	cancelTasks(targets?: ReadonlySet<string>): number;
	/** 只掐结果通道（abort 信号 + 取消通知），按 taskId 精确，不摘 pending。 */
	quiesceTasks(taskIds: ReadonlySet<string>): number;
	/** 复核失败后把同代任务恢复成可继续处理（按停活前的条目引用快照，新代不接管）。 */
	recoverQuiesced(quiesced: ReadonlyMap<string, QueuedTask>, generations: ReadonlyMap<string, number>): number;
	/** 收口跨控制器对 pending/concurrentTasks 的写入：按 taskId 清理内存追踪条目。 */
	dropTaskTracking(taskId: string): boolean;
	/** 收口并发工单交卷：若 taskId 在 concurrentTasks 中则一并摘除 pending 并返回 true。 */
	completeConcurrentTask(taskId: string): boolean;
	/** 换任过户时同步更新内存中在途 pending 条目的派活人元数据。 */
	rebindPendingAssigner(
		taskId: string,
		next: { assigner?: string; sender: string; assignerDepartment?: string; assignerGeneration?: number },
	): void;
	reloadAssignedTasks(force?: boolean): void;
	mutateAssignedTasks<T>(
		mutate: (tasks: Map<string, AssignedTaskRecord>, markDirty: () => void) => T,
		// `closing` 只能由 host 注入（进程关闭=不落盘也不告警），调用方不得覆盖。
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
		options?: { force?: boolean; targetDir?: string; strategy?: WorktreeMergeStrategy; message?: string; requester?: string },
	): Promise<{ ok: boolean; message: string; messageZh?: string }>;
	worktreeList(): WorktreeRecord[];
	worktreeOf(taskId: string): WorktreeRecord | undefined;
	withReusedWorktree<T>(taskId: string, expected: WorktreeRecord, run: () => T): { ok: true; value: T } | { ok: false; reason: string };
	departmentWorktreeOf(department: string): WorktreeRecord | undefined;
	ensureDepartmentWorktree(
		department: string,
		options?: { owner?: string; assigner?: string },
	): { ok: true; record: WorktreeRecord; created: boolean; message: string } | { ok: false; message: string };
	mergeWorktree(
		taskId: string,
		options?: { targetDir?: string; strategy?: WorktreeMergeStrategy; message?: string },
	): { ok: boolean; message: string; messageZh?: string };
	syncWorktree(taskId: string, options?: { fromBranch?: string }): { ok: boolean; alreadyUpToDate?: boolean; message: string };
	readDepartmentBoard(department: string): string;
	writeDepartmentBoard(department: string, content: string): string;
	inspectWorktree(taskId: string): { ok: boolean; message: string; messageZh?: string; diff?: string };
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
	deliverBossDirect(text: string, urgent: boolean): void;
	/** 取出重放队列（供 `flushFollowUps` 合并投递）；失败时用 `restoreReplayedBoss` 原序回填。 */
	takeReplayedBoss(): QueuedFollowUp[];
	restoreReplayedBoss(items: readonly QueuedFollowUp[]): void;
	/** 确认已成功投递给 Boss 的缓冲条目，并从持久化 `boss-buffer.json` 中原子摘除对应记录。 */
	acknowledgePersistedBossBuffer(items: readonly QueuedFollowUp[]): void;
	announceToBoss(text: string, urgent?: boolean): void;
	deliverReceipt(
		route: string,
		text: string,
		meta?: { from?: string; taskId?: string; department?: string; generation?: number; urgent?: boolean },
	): void;
	deliverMemberDirect(
		route: string,
		text: string,
		meta?: { from?: string; taskId?: string; department?: string; generation?: number; urgent?: boolean },
	): void;
	deliverSuperiorFollowUp(
		owner: string,
		item: QueuedFollowUp,
	): void;
	flushFollowUps(owner: string): boolean;
	flushSteers(owner: string): boolean;
	handoverWaitBarrier(owner: string, department: string | undefined, options?: { silent?: boolean }): void;
	deliverHandover(department: string): Promise<number>;
	queueHandover(department: string | undefined, item: Omit<HandoverItem, "id" | "at">, options?: { silent?: boolean }): void;
	/** 记录 `from` 向 `target` 发出了等待回复的对话/阻塞上报，同时解除 `target` 对 `from` 的等待期待。 */
	noteAwaitingReply(from: string, target: string): void;
	/** 标记对 `target` 的 `talk` 投递正在进行中，避免 IPC 窗口期被误判为孤立空等。 */
	markTalkDeliveryInFlight(target: string, active: boolean): void;
	/** 检查当前等待图中的死锁环与孤立空等，并即时唤醒打破；`justWoken` 里的节点刚被唤醒，跳过防重发。 */
	checkWaitStalls(justWoken?: ReadonlySet<string>): void;
	/** 向部门部长会话投递单条系统回执（用于异步审批拍板或兼容旧单向事件路径）。 */
	replyToManager(actor: MemberIdentity, text: string): Promise<void>;
}
