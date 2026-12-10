import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import {
	loadConfigForHost,
	patchConfigFile,
	resolveConfigScopePath,
	type ConfigPatch,
	type ConfigScope,
	type GlobalConfigNotice,
} from "../project/config.js";
import { appendCrashLog } from "../project/crash-log.js";
import { ProjectBusyError, withPathLock, withStateLock } from "../project/lock.js";
import { assertSafeName, bossBufferFile, bossBufferOwnerFile, DEFAULT_TEAM, departmentBoardFile, notesFile, pauseStateFile, reportFile, stewardPaths, taskBodyHint, type StewardPaths } from "../project/paths.js";
import { DEFAULT_STALE_TMP_MS, sweepProjectTmpDir, sweepStaleTempDirs } from "../project/tmp-cleanup.js";
import { rolePrompt, upOf } from "../prompts/roles.js";
import { RackPool } from "../rack/host.js";
import { resolveMemberModelConfig } from "../rack/model-spec.js";
import { waitSkippedNotice, type MemberContextBlock, type MemberRpcPayload, type MemberRpcReply, type RoleDistillSpec } from "../rack/rack-protocol.js";
import { firstBatchNotice, reconcileApproval, type HireApplicant, type HireRequest } from "../team/approval.js";
import { authorize, locate } from "../team/authz.js";
import { alignDepartments, departmentOf, departmentTreeOrder, membersOf, migrateDirect, parentOf, vacancies } from "../team/department.js";
import type { ApprovalRecord } from "../team/hire.js";
import { ensureDirs, expireRecalls, bareRecord, loadTeam, readBoard, readDepartmentBoard, saveTeam, saveTeamNow, writeBoard, writeDepartmentBoard, writeJsonAtomic } from "../team/team.js";
import {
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
import { deriveTaskTitle, extractTaskGoal, formatTaskBrief, makeStoredBrief, type TaskBrief, type TaskPatchInput } from "./brief.js";
import { distillRoleSwitchSessionFile } from "./clone-seed.js";
import { clearFacts, formatFacts, markFactMerged, readFacts, removeFact } from "./facts.js";
import { FollowUpBatcher, SteerBatcher, type QueuedFollowUp } from "./followup-batch.js";
import { buildMemberState, type MemberTaskEntry, type StewardState } from "./inject.js";
import { normalizeUsage, readTaskMetrics, usageDelta, type CostReportRow, type TaskMetricRecord } from "./metrics.js";
import { appendTokenTrace, readTokenTrace, type TokenTraceRecord } from "./token-trace.js";
import { PlanState } from "./plan-state.js";
import { aggregatePreCrashTraceUsage, TaskUsageTracker } from "./task-usage.js";
import { planCounts, type TaskPlanSnapshot } from "./task-plan.js";
import { READ_ONLY_HINT, isReadOnlyCommand, sandboxAvailable, sandboxCommand } from "./readonly.js";
import { writeRepoSkeleton } from "./repo-map.js";
import { appendBoundedNote, notesLockName, writeNoteFile, type SnapshotMemory } from "./report.js";
import { DeliveryController } from "./runtime-delivery.js";
import { RosterController, type StoppedTargetIdentity } from "./runtime-roster.js";
import { TaskController } from "./runtime-tasks.js";
import {
	hasVisibleText,
	isRuntimeInstanceActive,
	messageFrom,
	registerRuntimeInstance,
	replyRoute,
	unregisterRuntimeInstance,
	type AssignedTaskRecord,
	type DelegateEvent,
	type BatchFinishTaskResult,
	type FinishTaskResult,
	type HireInput,
	type HireResult,
	type MemberIdentity,
	type NoteEvent,
	type PauseResult,
	type QueuedTask,
	type ReloadTask,
	type ResumeResult,
	type ReworkTaskResult,
	type RuntimeHost,
	type SendTalkResult,
	type StewardRuntimeOptions,
	type TalkResult,
	type UpdatePlanResult,
	type UpdateTaskResult,
	type UsageEvent,
} from "./runtime-types.js";
import { NOTE_STOPPED, StatusTracker } from "./status.js";
import {
	readTaskHistory,
	type InFlightTaskRecord,
	type TaskHistoryRecord,
} from "./task-history.js";
import { isTaskReportSettled, lockTaskSession, readTasks, type StoredTask } from "./task-journal.js";
import { TaskStore } from "./task-store.js";
import { detectWaitStalls, WaitBarrierManager, type WaitMode, type WaitRequest } from "./wait-barrier.js";
import { resolveMergeTarget, type WorktreeMergeStrategy, type WorktreeRecord } from "./worktree.js";
import { WorktreeCoordinator } from "./worktree-coordinator.js";

export type {
	AssignedTaskRecord,
	BatchFinishTaskResult,
	FinishTaskResult,
	HireInput,
	HireResult,
	PauseResult,
	ReloadTask,
	ResumeResult,
	SendTalkResult,
	StewardRuntimeOptions,
	TalkResult,
	UpdatePlanResult,
	UpdateTaskResult,
} from "./runtime-types.js";
export type { PendingTask } from "./task-journal.js";
export { isRuntimeInstanceActive, messageFrom, replyRoute };

/** 取文件的轻量元数据签名（inode + mtime + size）；writeJsonAtomic 每次换新 inode，跨进程即时感知变更。 */
function fileStatKey(path: string): string {
	try {
		const stat = statSync(path);
		return `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
	} catch {
		return "missing";
	}
}

/** 会话专属 Boss 缓冲文件（`boss-buffer.owner-*.json`）的过期清扫阈值：7 天无更新视为废弃会话残留。 */
export const DEFAULT_STALE_OWNER_BUFFER_MS = 7 * 24 * 60 * 60 * 1000;
const BOSS_OWNER_BUFFER_RE = /^boss-buffer\.owner-.+\.json$/;

/** 成员 RPC 已完成回执缓存上限：只够覆盖重投窗口，超出按插入顺序淘汰，不落盘。 */
const MEMBER_RPC_REPLY_CACHE_LIMIT = 200;

/**
 * 成员 RPC 的「同形请求」键：成员 + 除 `requestId` 外的完整载荷（键序归一）。
 *
 * `requestId` 每次工具调用都会换新（tools/member/request.ts 的 `nextRequestId`），模型超时后重发同样
 * 参数时编号不复用，所以只按 requestId 去重挡不住重试；同形键让仍在执行的第一次请求直接吸收第二次。
 * 只做在途合并、不缓存完成后的同形请求，完成之后再来的同形调用仍按真正的新请求执行。
 */
function memberRpcShapeKey(member: string, request: MemberRpcPayload): string {
	const canonical = (value: unknown, depth: number): unknown => {
		if (depth > 3 || value === null || typeof value !== "object") return value;
		if (Array.isArray(value)) return value.map((item) => canonical(item, depth + 1));
		const out: Record<string, unknown> = {};
		const rec = value as Record<string, unknown>;
		for (const key of Object.keys(rec).sort()) {
			if (key === "requestId") continue;
			out[key] = canonical(rec[key], depth + 1);
		}
		return out;
	};
	return `${member}\u0000${JSON.stringify(canonical(request, 0))}`;
}

/**
 * 清扫长期废弃会话遗留的 `boss-buffer.owner-*.json`：
 * - 跳过当前活跃会话自身的归属文件（`keepSessionId`）、公共 `boss-buffer.json` 及非普通文件（目录/软链）；
 * - 仅当文件 `mtimeMs` 与（若可读）JSON 内 `updatedAt` 均超过 `maxAgeMs` 时，在非阻塞 `state` 锁内二次复核后删除；
 * - 锁忙或文件系统异常时保守跳过，不影响正常前台运行。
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
			const parsed = JSON.parse(readFileSync(file, "utf8")) as { updatedAt?: unknown };
			if (typeof parsed?.updatedAt === "number" && Number.isFinite(parsed.updatedAt) && now - parsed.updatedAt < maxAgeMs) {
				return false;
			}
		} catch {
			// 已损坏且 mtime 超过阈值，允许按 mtime 清理。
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
						// 单条删除失败跳过。
					}
				}
			},
			{ timeoutMs: 0 },
		);
	} catch {
		// state 锁忙时本轮跳过，留待下轮清扫。
	}
	return removed;
}

/**
 * steward 的运行时总控：把配置、花名册、rack 池、状态跟踪与三大领域控制器串起来。
 *
 * - `roster`（[runtime-roster.ts](runtime-roster.ts)）：编制、审批、暂离/召回、部门与交接
 * - `delivery`（[runtime-delivery.ts](runtime-delivery.ts)）：回执路由、等待屏障、汇报与主管委派
 * - `tasks`（[runtime-tasks.ts](runtime-tasks.ts)）：任务账本、派活、隔离返工、取消、结单与执行管道
 */
export class StewardRuntime {
	readonly paths: StewardPaths;
	/** 这个运行时绑定的项目根：换目录要重建，否则会写进上一个项目的团队。 */
	readonly instanceId = randomUUID();
	readonly cwd: string;
	readonly config: StewardConfig;
	/** 全局配置读取失败的记录；只在启动时算一次，不进回合循环。 */
	readonly configNotice: GlobalConfigNotice | undefined;
	readonly pool: RackPool;
	readonly tracker: StatusTracker;
	team: Team;
	/** 最近一次审批记录，面板和日志用。 */
	lastApproval: ApprovalRecord | undefined;
	/** 待用户处理的雇佣申请（重启/切会话后从 `approval.json` 读回）。 */
	approval: HireRequest | undefined;
	private approvalDialog: AbortController | undefined;
	private pending = new Map<string, QueuedTask>();
	/** 非写角色在已有活跃回合上并行激活的任务集合（随当前回合或 report(done) 一起结算）。 */
	private concurrentTasks = new Set<string>();
	/** 每个已排入执行队列的任务对应的收尾 Promise（供 cancel 等待释放写锁与 worktree）。 */
	private taskPromises = new Map<string, Promise<void>>();
	/** 所有尚未被上级 `finish_task` 结单的统一任务账本（`tasks.json` v2，驱动恢复与成员 `[TASKS]` 块）。 */
	private readonly taskStore: TaskStore;
	readonly assignedTasks: Map<string, AssignedTaskRecord>;
	/** 前台 boss 当前状态（供成员 `[TEAM]` 首行展示）。 */
	private bossLiveState = "idle";
	private releaseTaskSession: (() => void) | undefined;
	private stoppingMembers = new Set<string>();
	private sendingHandovers = new Map<string, Promise<number>>();
	private stopped = false;
	private readonly worktrees: WorktreeCoordinator;
	private readonly planState: PlanState;
	private readonly waitBarriers = new WaitBarrierManager();
	private readonly awaitingReplyTargets = new Map<string, Set<string>>();
	private readonly talkDeliveriesInFlight = new Map<string, number>();
	/** 已完成成员 RPC 回执（`member\u0000requestId` → 同形键位与回执），同编号重投直接回放。 */
	private readonly memberRpcReplies = new Map<string, { shape: string; reply: MemberRpcReply }>();
	/** 在途成员 RPC（同形键 → 首轮 Promise），换号重试合并到这一轮，不再重复落盘/投递。 */
	private readonly memberRpcInFlight = new Map<string, Promise<MemberRpcReply>>();
	private readonly wakingWaiters = new Set<string>();
	private readonly followUpBatcher = new FollowUpBatcher();
	private readonly steerBatcher = new SteerBatcher();
	private readonly usageTracker = new TaskUsageTracker();
	/**
	 * reload 带回来、还没投出的 boss follow-up。
	 *
	 * 刻意**不**和常规缓冲共用队列：常规队列靠 `flush` 合并交付是既有契约，而重放条目
	 * 在会话刚重建时就要出队，两者混在一起会让常规条目被按条拆投、失败回填后又被重复 flush。
	 */
	private replayedBoss: QueuedFollowUp[] = [];
	private readonly memberSnapshots = new Map<string, SnapshotMemory>();
	private teamStatKey: string | undefined;
	private approvalStatKey: string | undefined;
	private defaultModel: { model?: string; thinkingLevel?: ThinkingLevel } | undefined;
	private dispatchBatch: Promise<void> | undefined;
	/** 单独在 Git 主目录开工的写者收工后，才能启动其他写者。 */
	private mainWriter: Promise<void> | undefined;
	private mainWriterMember: string | undefined;
	/** 非 Boss 主体触发的花名册/部门变更计数，纳入 Boss 强一致 scope 防止过期花名册滞后。 */
	private bossExternalRevision = 0;
	/** 包含排队及正在收尾的任务，用于等待清理。 */
	private draining = new Set<Promise<void>>();
	private taskQueues = new Map<string, Promise<void>>();
	/** 已关闸：clear 点了确认之后不再接新派活（M2）。 */
	private closing = false;
	/** 团队是否已暂停工作（pause 保存当前状态，resume 仅唤醒原工作成员并重锚状态块，idle 成员保持 idle）。 */
	private paused = false;
	private pausedReason: string | undefined;
	private pausedTasks: ReloadTask[] = [];
	private pausedTalkMembers: string[] = [];
	/**
	 * 唤醒失败、等待下一次 `resume` 重试的 talk 成员（name → 失败当时的成员代次）。
	 * 失败不能落成「已停止」语义：状态保持在 interrupted + 暂停文案，只把「这个人还没唤醒成功」记下来。
	 * 代次必须记失败那一刻的，靠它挡「同名允许了换代」后旧名字残留。
	 */
	private retryMembers = new Map<string, number>();
	/** pause/resume 的 FIFO 串行队列：同一时刻只允许一次在跑，后到者排队等前一个落定。 */
	private lifecycle: Promise<void> = Promise.resolve();
	/** 后台延迟清扫闲置临时目录的定时器（启动 15 秒后首次、之后每 30 分钟一次）。 */
	private tmpSweepTimer: NodeJS.Timeout | undefined;
	private tmpSweepInterval: NodeJS.Timeout | undefined;
	/** 当前对话对象：undefined = boss（默认），成员 name = 直接跟这个人说。 */
	private target: string | undefined;

	private readonly options: StewardRuntimeOptions;
	private readonly roster: RosterController;
	private readonly delivery: DeliveryController;
	private readonly tasks: TaskController;

	constructor(options: StewardRuntimeOptions) {
		this.options = options;
		this.cwd = options.cwd;
		this.paths = stewardPaths(options.cwd, options.teamName);
		const loaded = loadConfigForHost(this.paths);
		this.config = loaded.config;
		this.configNotice = loaded.globalError;
		this.defaultModel = options.defaultModel;
		// 目录降级（status/reports 被占成普通文件等）不是致命错误：按条交给前台告警，
		// 否则启动看起来正常、功能却静默缺席。回调自己抛错也要逐条隔离，绝不能挡住构造。
		for (const warning of ensureDirs(this.paths)) {
			try {
				this.options.onWarning?.(warning);
			} catch {
				// 告警回调坏了只丢这条提示，启动继续。
			}
		}
		this.team = loadTeam(this.paths);
		if (migrateDirect(this.team)) alignDepartments(this.team);
		this.teamStatKey = fileStatKey(this.paths.team);
		this.approval = reconcileApproval(this.paths, this.config);
		this.approvalStatKey = fileStatKey(this.paths.approval);
		this.pool = new RackPool({
			cwd: options.cwd,
			rackSize: this.config.rackSize,
			sessionsDir: this.paths.sessions,
			stewardRoot: this.paths.root,
			codemode: this.config.codemode,
			readonlySandbox: this.config.readonlySandbox,
			memberCompaction: this.config.memberCompaction,
			onWarning: (message) => this.options.onWarning?.(message),
		});
		this.worktrees = new WorktreeCoordinator(this.cwd, this.paths, this.pool);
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
		);

		const host = this.createHostBridge();
		this.taskStore = new TaskStore(this.paths, {
			// 启动时账本已存在但读不出来（0 字节/坏 JSON/缺字段）必须立刻告警，
			// 不能静默当成空账本等第一次写盘才暴露。
			onReadFault: (message) => this.options.onWarning?.(message),
		});
		this.assignedTasks = this.taskStore.records;
		this.roster = new RosterController(host);
		this.delivery = new DeliveryController(host);
		this.tasks = new TaskController(host);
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
			isCurrentTask: (task) => rt.isCurrentTask(task),
			hasPausedTask: (target, tasks) => rt.hasPausedTask(target, tasks),
			pausedTarget: (name) => rt.pausedTarget(name),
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
			fire: (names, actor) => rt.fire(names, actor),
			createDepartment: (name, manager, options) => rt.createDepartment(name, manager, options),
			moveMembers: (department, members, options) => rt.moveMembers(department, members, options),
			appointManager: (department, manager, options) => rt.appointManager(department, manager, options),
			dissolveEmptyDepartment: (department, options) => rt.dissolveEmptyDepartment(department, options),
			createTask: (target, text, assigner, source, brief) => rt.createTask(target, text, assigner, source, brief),
			updateTask: (actor, taskId, patch) => rt.updateTask(actor, taskId, patch),
			updatePlan: (actor, rawInput) => rt.updatePlan(actor, rawInput),
			refreshMemberPlanStatus: (memberName, treeLines) => rt.refreshMemberPlanStatus(memberName, treeLines),
			sendTalk: (from, targetRaw, text, taskId, signal) => rt.sendTalk(from, targetRaw, text, taskId, signal),
			reworkTask: (from, taskId, text, signal) => rt.reworkTask(from, taskId, text, signal),
			finishTask: (actor, taskId, opts) => rt.finishTask(actor, taskId, opts),
			finishTasks: (actor, taskIds, opts) => rt.finishTasks(actor, taskIds, opts),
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
			withReusedWorktree: <T>(taskId: string, expected: WorktreeRecord, run: () => T) => rt.withReusedWorktree(taskId, expected, run),
			departmentWorktreeOf: (department) => rt.departmentWorktreeOf(department),
			ensureDepartmentWorktree: (department, options) => rt.ensureDepartmentWorktree(department, options),
			mergeWorktree: (taskId, options) => rt.mergeWorktree(taskId, options),
			syncWorktree: (taskId, options) => rt.syncWorktree(taskId, options),
			readDepartmentBoard: (department) => rt.readDepartmentBoard(department),
			writeDepartmentBoard: (department, content) => rt.writeDepartmentBoard(department, content),
			inspectWorktree: (taskId) => rt.inspectWorktree(taskId),
			discardWorktree: (taskId, options) => rt.discardWorktree(taskId, options),
			pruneWorktrees: (options) => rt.pruneWorktrees(options),
			resolveWorktreeDepartment: (record) => rt.resolveWorktreeDepartment(record),
			isolationVerdict: (target, forceIsolate) => rt.isolationVerdict(target, forceIsolate),
			isolateFor: (taskId, target, verdict, existing, assigner) => rt.isolateFor(taskId, target, verdict, existing, assigner),
			deliverBossDirect: (text, urgent) => rt.delivery.deliverBossDirect(text, urgent),
			takeReplayedBoss: () => rt.takeReplayedBoss(),
			restoreReplayedBoss: (items) => rt.restoreReplayedBoss(items),
			acknowledgePersistedBossBuffer: (items) => rt.acknowledgePersistedBossBuffer(items),
			announceToBoss: (text, urgent) => rt.announceToBoss(text, urgent),
			deliverReceipt: (route, text, meta) => rt.deliverReceipt(route, text, meta),
			deliverMemberDirect: (route, text, meta) => rt.delivery.deliverMemberDirect(route, text, meta),
			deliverSuperiorFollowUp: (owner, item) => rt.delivery.deliverSuperiorFollowUp(owner, item),
			flushFollowUps: (owner) => rt.flushFollowUps(owner),
			flushSteers: (owner) => rt.flushSteers(owner),
			handoverWaitBarrier: (owner, dept, options) => rt.delivery.handoverWaitBarrier(owner, dept, options),
			deliverHandover: (dept) => rt.roster.deliverHandover(dept),
			queueHandover: (dept, item, options) => rt.roster.queueHandover(dept, item, options),
			noteAwaitingReply: (from, target) => rt.noteAwaitingReply(from, target),
			markTalkDeliveryInFlight: (target, active) => rt.markTalkDeliveryInFlight(target, active),
			checkWaitStalls: (justWoken) => rt.checkWaitStalls(justWoken),
			replyToManager: (actor, text) => rt.delivery.replyToManager(actor, text),
		};
	}

	/** 已经开工的写任务。排队的写任务从 pending 查。 */
	get writers(): Map<string, string> {
		return this.worktrees.writers;
	}

	start(): void {
		this.tracker.hydrate();
		this.tracker.start();
		if (expireRecalls(this.team).length > 0) this.save();
		for (const member of Object.values(this.team.members)) {
			this.wire(member);
			this.refreshMemberPlanStatus(member.name);
		}
		// 重启后绑定只在内存里会丢：已有部门主分支的现任部长自动驻留回去（未拉起的会话只登记目录，启动时生效）。
		for (const member of Object.values(this.team.members)) {
			if (member.role !== "manager") continue;
			void this.ensureHomeWorktree(member.name).catch(() => {});
		}
		this.pool.onMemberEvent((member, event) => {
			if (this.stopped) return;
			const generation = "generation" in event ? event.generation : undefined;
			if (
				event.kind === "report" ||
				event.kind === "delegate" ||
				event.kind === "note" ||
				event.kind === "talk" ||
				event.kind === "rework_task" ||
				event.kind === "finish_task" ||
				event.kind === "update_task" ||
				event.kind === "plan" ||
				event.kind === "board" ||
				event.kind === "worktree" ||
				event.kind === "dept" ||
				event.kind === "wait_timeout" ||
				event.kind === "wait_barrier"
			) {
				const sender = this.reload().members[member];
				if (!sender || (generation !== undefined && generation !== (sender.generation ?? 1))) return;
				const actor: MemberIdentity = { name: sender.name, generation: sender.generation ?? 1 };
				if (event.kind === "report") {
					this.delivery.deliverReport(sender, event);
				} else if (event.kind === "talk") {
					void this.delivery.handleMemberTalk(actor, event);
				} else if (event.kind === "rework_task") {
					void this.delivery.handleMemberReworkTask(actor, event);
				} else if (event.kind === "finish_task") {
					void this.delivery.handleMemberFinishTask(actor, event);
				} else if (event.kind === "update_task") {
					void this.delivery.handleMemberUpdateTask(actor, event);
				} else if (event.kind === "plan") {
					this.delivery.handleMemberPlan(actor, event);
				} else if (event.kind === "board") {
					void this.delivery.handleMemberBoard(actor, event);
				} else if (event.kind === "worktree") {
					void this.delivery.handleMemberWorktree(actor, event);
				} else if (event.kind === "dept") {
					void this.delivery.handleMemberDept(actor, event);
				} else if (event.kind === "wait_barrier") {
					const armed = this.armWaitBarrier(sender.name, { tasks: event.tasks, mode: "all" });
					if (armed.skipped && waitSkippedNotice(sender.role)) {
						void this.delivery.replyToManager(actor, "The tasks you were waiting for have all ended or none are in flight; check the receipt and keep going.");
					}
				} else if (event.kind === "wait_timeout") {
					const released = this.releaseWaitBarrier(sender.name, "timeout", true);
					if (!released.delivered) {
						const suffix = released.remaining.length ? ` (still in flight: ${released.remaining.join(", ")})` : "";
						const progress = this.formatActiveProgress(sender.name);
						const wakeText = progress
							? `Wait timed out${suffix}; current in-flight progress:\n${progress}\nFollow up as needed or keep going.`
							: `Wait timed out${suffix}; check the current progress and keep going.`;
						this.emitViz({
							kind: "message",
							from: "system",
							to: sender.name,
							toLabel: sender.codename,
							messageKind: "system",
							summary: `Wait timed out${suffix}`,
						});
						void this.delivery.replyToManager(actor, wakeText);
					}
				} else if (event.kind === "delegate") {
					void this.handleDelegate(actor, event);
				} else {
					const out = this.executeMemberNote(actor, event);
					void this.delivery.replyToManager(actor, out.text);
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
			if (event.kind === "turn_trace") {
				const taskId = this.tracker.get(member)?.taskId;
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
		});
		this.pool.onRackCrash((members) => this.handleRackCrash(members));
		this.pool.onMemberRecovered((member) => {
			this.tracker.markAlive(member);
			const department = this.team.members[member]?.department;
			if (department) void this.roster.deliverHandover(department);
			if (!this.paused && this.followUpBatcher.has(member)) {
				this.flushFollowUps(member);
			}
			this.options.onChange?.();
		});
		this.roster.replayHandovers();
		this.scheduleTempCleanup();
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
				// 后台清扫绝不影响正常工作。
			}
			try {
				sweepProjectTmpDir(this.paths.tmp);
			} catch {
				// 项目临时目录清扫失败不影响正常工作。
			}
			try {
				sweepStaleBossOwnerBuffers(this.paths, { keepSessionId: this.options.sessionId });
			} catch {
				// 废弃会话缓冲清扫失败不影响正常工作。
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
		// 第一行、早于 `stopped/closing` 置位：落盘路径绕过 `queueHandover`（它两个标志都挡），
		// 且 `flushActiveDurations()` 依赖 `persistMemberActiveMs()`（`closing=true` 后会早退）；
		// 同时先释放本实例未暂停的 worktreeClaim，避免同进程切会话/停机后长期锁死隔离目录。
		unregisterRuntimeInstance(this.instanceId);
		if (!this.paused) this.tasks.releaseOwnWorktreeClaims();
		this.roster.preserveFollowUps();
		this.tracker.flushActiveDurations();
		this.stopped = true;
		this.closing = true;
		this.paused = false;
		this.pausedReason = undefined;
		this.pausedTasks = [];
		this.pausedTalkMembers = [];
		this.retryMembers.clear();
		this.approvalDialog?.abort();
		this.waitBarriers.clear();
		this.awaitingReplyTargets.clear();
		this.talkDeliveriesInFlight.clear();
		this.wakingWaiters.clear();
		this.followUpBatcher.clear();
		this.steerBatcher.clear();
		// 重放队列**不清**：常规队列有 `preserveFollowUps()` 转交接簿，它没有等价物，
		// 必须在清空之前先由 `session_shutdown` 的 `takeBossBuffer()` 带走（reload 分支）。
		// quit 分支当下仍会丢掉它，属后续单范围。
		this.cancelTasks();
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

	/** 关闸、取消任务并等所有 rack 进程真正退出（`/steward clear` 用，报告 M2）。 */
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

	/**
	 * 让一次 pause/resume 独占生命周期队列：先把前一个的锁接过来，等它落定再跑自己，跑完才放行后到者。
	 *
	 * 用队列而不是「忙就拒绝」的守卫：`pause → resume → pause → resume` 会把布尔 `paused` 来回翻
	 * （ABA），提前返回等于丢掉请求；排队则两个方向都不会被吞。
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

	/** 暂停全部正在工作的成员并保留其任务、账本与 worktree 状态；空闲（idle）成员保持 idle。 */
	async pauseWork(reason?: string): Promise<PauseResult> {
		return this.withLifecycle(() => this.pauseWorkInner(reason));
	}

	private async pauseWorkInner(reason?: string): Promise<PauseResult> {
		if (this.closing || this.stopped) {
			return { ok: false, pausedTasks: 0, pausedMembers: [], message: "steward is shut down or shutting down; cannot pause." };
		}
		if (this.paused) {
			const members = this.pausedMemberNames();
			return {
				ok: true,
				pausedTasks: this.pausedTasks.length,
				pausedMembers: members,
				message: `The team is already paused (${members.length} working member(s) saved, ${this.pausedTasks.length} in-flight task(s); idle members stay idle). Call resume (or /steward resume) to continue.`,
			};
		}

		this.reload();
		const taskSnapshot = this.snapshotReloadTasks();
		const taskTargets = new Set<string>();
		const primaryTaskByMember = new Map<string, string>();
		const workingMembers = new Set<string>();
		// 代次快照：与 `workingMembers` 在同一处循环采集，保证「谁该被暂停」与「暂停哪一代」是同一集合。
		// 下面几个 await 期间成员可能被 fire + 同名重招，事后不能再去扫花名册补齐（集合会漂移）。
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
			if (state === "running" || state === "waiting" || state === "stuck") {
				workingMembers.add(name);
				if (!workingGenerations.has(name)) workingGenerations.set(name, member.generation ?? 1);
			}
		}

		// 上一轮遗留的待重试快照不能在本轮被整体覆盖：`taskSnapshot` 只含当前在途（`pending`），
		// 而等待重试的任务恰恰已不在 `pending` 里（登记失败/被 pause 摘空）。只算一次，下面合并与早退都用它。
		const carried = this.carriedRetryTasks();
		// 早退判据必须把「只剩遗留待重试项」算进来：那说明还有人等着下一次 resume 被拾起，
		// 不能回「无需暂停」把快照丢掉。
		// 只有待重试成员（`retryMembers`）时也不能早退：`hasPausedTasks()` 已为 true，回「无需暂停」会
		// 造出「isPaused=false 却仍待恢复」的矛盾态。候选先按代次/离册筛一遍，旧代残留不算「有活可恢复」。
		this.pruneRetryMembers();
		if (taskSnapshot.length === 0 && workingMembers.size === 0 && carried.length === 0 && this.retryMembers.size === 0) {
			return {
				ok: true,
				pausedTasks: 0,
				pausedMembers: [],
				message: "No member work is running or waiting; all members are idle, so there is nothing to pause.",
			};
		}

		const talkOnlyMembers = [...workingMembers].filter((name) => !taskTargets.has(name));
		const cleanReason = reason?.trim() || undefined;
		this.paused = true;
		this.pausedReason = cleanReason;
		// 并集只影响「恢复时该起哪些任务」，不参与 `workingMembers`/`taskTargets` —— 遗留快照的成员不一定在跑，
		// 不能因此多调一次 `pool.abort`。按 taskId 一次去重，同一 id 以本轮快照为准（它带本轮最新的 started/assigner）。
		// 不合并就等于丢任务：下一次 `resumeWorkInner` 在 `savedTasks` 非空时只把这份名单交给 `resumeTasks(ids)`。
		const merged = new Map<string, ReloadTask>();
		for (const task of taskSnapshot) merged.set(task.taskId, task);
		for (const task of carried) if (!merged.has(task.taskId)) merged.set(task.taskId, task);
		// 摘要报「本次暂停保存的条数」，在 await 之前定死：期间若有成员被 fire，`prunePausedMembers`
		// 会把它的条目从 `pausedTasks` 摘掉，事后读 `pausedTasks.length` 会少报（C10 的换代现场）。
		const savedCount = merged.size;
		this.pausedTasks = [...merged.values()];
		this.pausedTalkMembers = talkOnlyMembers;

		// 释放活跃的 waitBarriers，避免暂停期间屏障滞留或吞掉缓冲回执：
		// - Boss 侧屏障回执同步持久化至 `boss-buffer.json`（保留在内存重放队列中，投递成功后再清盘），防止暂停期间崩溃丢失；
		// - 成员侧屏障与 follow-up 以 silent 模式静默入库交接簿，绝不在暂停/切团队时唤醒 Boss 或正在暂停的部长。
		const releasedItems = this.drainBossBarrierBuffer();
		if (releasedItems.length > 0) {
			this.restoreBossBuffer(releasedItems);
			try {
				// 暂停/切团队时统一按归属落盘：同团队的新会话启动不投递，只有原会话回来才重放。
				this.writeBossBufferLocked(this.bossBufferStoreFile(), releasedItems);
			} catch {
				// 落盘失败时条目仍在 replayedBoss 内存队列中。
			}
		}
		for (const owner of Object.keys(this.team.members)) {
			if (owner === "boss") continue;
			if (this.waitBarriers.has(owner) || this.followUpBatcher.has(owner)) {
				this.delivery.handoverWaitBarrier(owner, this.team.members[owner]?.department, { silent: true });
			}
		}
		// 暂停前先把各工作成员截至此刻的累计用量刷入活跃分摊桶，随 pause.json 持久化以跨越 /reload 或重启。
		for (const name of workingMembers) {
			const gen = workingGenerations.get(name) ?? this.team.members[name]?.generation ?? 1;
			this.usageTracker.syncMember(name, gen, this.usageOf(name));
		}
		this.persistPauseState();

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
		// abort 过程可能产生最后一笔尾段用量或触发已交卷单的 settleDeliveredReport；同步后再更新 pause.json 快照。
		for (const name of workingMembers) {
			const gen = workingGenerations.get(name) ?? this.team.members[name]?.generation ?? 1;
			this.usageTracker.syncMember(name, gen, this.usageOf(name));
		}
		if (this.paused && !this.stopped && !this.closing) {
			this.persistPauseState();
		}
		await Promise.allSettled(
			[...workingMembers]
				.filter((name) => this.worktrees.isBound(name))
				.map((name) => this.releaseWorktree(name)),
		);

		// 上面的 await 之后必须重新读一次花名册：开头那次 `this.reload()` 拍在所有 await 之前，
		// 期间 fire + 同名重招落盘的新代它看不见，照着旧 team 写暂停态会写进新代身上。
		this.reload();
		const pausedNow: string[] = [];
		for (const name of workingMembers) {
			const member = this.team.members[name];
			if (!member) continue;
			if (this.stopped || this.closing) continue;
			// 代次变了就是另一代的人：它不承接上一代的中断态（新代状态由 fire 正常清过）。
			if ((member.generation ?? 1) !== workingGenerations.get(name)) continue;
			this.tracker.markPaused(name, primaryTaskByMember.get(name));
			pausedNow.push(name);
		}

		// 摘要只报真正写了暂停态的名字，否则会「已暂停 2 名」而 tracker 里只有 1 个 interrupted。
		const pausedList = pausedNow;
		const who = pausedList.map((name) => `${this.codenameOf(name)}(${name})`).join(", ");
		const whoText = pausedList.length > 0 ? ` (${who})` : "";
		const reasonSuffix = cleanReason ? ` (reason: ${cleanReason})` : "";
		// 计数报合并后的全集（本轮在途 + 上一轮遗留待重试）：它们都会在 resume 时被拾起，
		// 只报 `taskSnapshot.length` 会让「还有 1 条在等重试」在摘要里隐形。
		// 只有待重试、没有正在工作的成员时，摘要不能说成「全员空闲」：还有活等下一次「继续」重试。
		const waiting = this.retryMembers.size;
		const summary = pausedList.length > 0
					? `Paused ${pausedList.length} working member(s)${whoText}; kept ${savedCount} in-flight task(s) and the current state${reasonSuffix}${waiting > 0 ? `, plus ${waiting} member(s) awaiting retry` : ""}; idle members stay idle. Call resume (or /steward resume) to continue.`
					: `Paused (no member is running or waiting${waiting > 0 ? `; ${waiting} member(s) will retry on the next "continue"` : ""}); kept ${savedCount} in-flight task(s)${reasonSuffix}. Call resume (or /steward resume) to continue.`;
		this.emitViz({
			kind: "message",
			from: "system",
			to: "boss",
			messageKind: "system",
			summary,
		});
		this.options.onChange?.();
		return {
			ok: true,
			pausedTasks: savedCount,
			pausedMembers: pausedList,
			message: summary,
		};
	}

	/** 恢复暂停的工作：只唤醒暂停前在工作的成员（清除旧状态块并重新注入最新 `[STEWARD ACTIVE]` 块），空闲成员保持 idle。 */
	async resumeWork(): Promise<ResumeResult> {
		return this.withLifecycle(() => this.resumeWorkInner());
	}

	private async resumeWorkInner(): Promise<ResumeResult> {
		if (this.closing || this.stopped) {
			return { ok: false, resumedTasks: 0, resumedMembers: [], message: "steward is shut down or shutting down; cannot resume." };
		}

		this.reload();
		const savedTasks = [...this.pausedTasks];
		const savedTalkMembers = [...this.pausedTalkMembers];
		const retryNames = [...this.retryMembers.keys()];
		const diskTasks = this.resumableDiskTasks();

		if (
			!this.paused &&
			savedTasks.length === 0 &&
			savedTalkMembers.length === 0 &&
			retryNames.length === 0 &&
			diskTasks.length === 0
		) {
			const resetIdle = this.clearIdleInterruptedMembers();
			if (resetIdle > 0) this.options.onChange?.();
			return {
				ok: true,
				resumedTasks: 0,
				resumedMembers: [],
				message:
					resetIdle > 0
											? `Nothing paused needs resuming; reset ${resetIdle} leftover interrupted member(s) with no in-flight task back to idle.`
						: "Nothing paused needs resuming.",
			};
		}

		this.paused = false;
		this.pausedReason = undefined;
		this.pausedTasks = [];
		this.pausedTalkMembers = [];
		this.persistPauseState();

		const beforePending = new Set(this.pending.keys());
		const resumedTasks = this.resumeTasksCore(savedTasks.length > 0 ? savedTasks : undefined);
		const resumedMemberSet = new Set<string>();
		for (const [taskId, task] of this.pending) {
			if (!beforePending.has(taskId)) resumedMemberSet.add(task.target);
		}
		// `resumeTasks` 只回一个计数：没排上回合的任务要自己算，把失败项写回暂停快照等下一次 `resume`。
		// 判据必须按 taskId 精确匹配账本：用「该成员还有 active」代替会连坐同成员另一条在跑的任务、
		// 还会把 `queued` 的失败当成已恢复丢掉。
		// 只有无 sessionId 才需要内存兜底：有 sessionId 时 `resumeOne` 的失败分支已经把快照留在 tasks.json，
		// 再写回一份会让下一次 `resumeWork` 对同一条任务发两次恢复。
		// `attempted` 是本轮真正动过恢复的任务全集（快照 + 落盘兜底），两者是不同来源，不能相加：
		// 无 session 时 `savedTasks` 就是全部，有 session 时 `savedTasks` 已空、只剩 `diskTasks`。
		const attempted = savedTasks.length > 0 ? savedTasks : diskTasks;
		const retryTasks = attempted.filter((task) => !this.pending.has(task.taskId) && this.isCurrentTask(task) && this.ledgerLive(task));
		// 有 sessionId 时 `resumeOne` 的失败分支已把快照留在 tasks.json，再写回内存会让下一次 `resumeWork`
		// 对同一条任务发两次恢复。
		if (!this.options.sessionId && retryTasks.length > 0) this.pausedTasks = retryTasks;

		const wakePrompt = messageFrom("steward", "Work resumed; continue what was in progress before the pause (see the latest [STEWARD ACTIVE] block below for current state).");
		// 代次在拿到名单的这一刻就定死：循环里前面的成员要 await 唤醒，期间后面的成员可能已被 fire + 重招，
		// 那时再「现取 generation」就会把新代当成这次要唤醒的目标。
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
				// 已经换代：这次唤醒请求不属于新代，既不成功也不留待重试。
				this.retryMembers.delete(name);
				continue;
			}
			// 旧代名的残留就地 prune（同口径，见 `pruneRetryMembers`）。
			if (this.retryMembers.has(name) && this.retryMembers.get(name) !== (this.team.members[name].generation ?? 1)) {
				this.retryMembers.delete(name);
				continue;
			}
			if (!this.retryMembers.has(name) && this.tracker.get(name)?.state === "idle") {
				this.retryMembers.delete(name);
				continue;
			}
			// `begin` 排在状态同步 await 之后、真正唤醒之前：状态采集依赖条目存在，而它之前的唯一 await
			// 就是换代窗口（`fire` + 同名重招，C10-b 路 A）—— 过了那道闸，写下的 running 才属于当前这代。
			try {
				await this.syncMemberContext(name, true);
				// 唤醒请求只对拿到名单那一刻的那一代有效：上一处 await 里换代（fire + 同名重招）了就整条作废。
				// 换代分支的契约只有「不留痕」：`fire` 的 `drop()` 已删条目，这里既不写终局、也不替他补
				// idle（是否可见归入册流程的 `markAlive`/`hydrateMember`），更不能 `begin` 写成假活。
				const gen = savedGenerations.get(name) ?? 1;
				// 上一处 await 期间花名册可能已被改，比较代次前必须重读一次；同代才算这次要唤醒的目标。
				// 已离册必须单独判：成员缺失时 `undefined ?? 1` 与旧代 1 会判成同代，进而给一个不在册的人
				// 落 interrupted 条目。重读本身可能抛（读盘失败），兜住后沿用当前快照继续判定。
				try {
					this.reload();
				} catch {
					// 重读失败不影响判定：拿不到新快照就沿用当前这份。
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
				// 唤醒本身也可能发生在换代窗口里：旧 `insert` 成功返回不代表当前这代被唤醒过。
				// 拿不到新快照就沿用当前这份，判定必须执行（理由同 catch 里那段）。
				try {
					this.reload();
				} catch {
					// 沿用当前快照。
				}
				const after = this.team.members[name];
				if (!after || (after.generation ?? 1) !== gen) {
					// 这次唤醒送给的是已经不存在的旧代：既不计「恢复成功」，也不留待重试记录。
					this.retryMembers.delete(name);
					continue;
				}
				resumedMemberSet.add(name);
				this.retryMembers.delete(name);
			} catch (error) {
				// 失败只留待重试记录：`finish(name, ...)` 会写「已停止/last task failed」语义，这里不能吞掉重试机会。
				// 代次记失败那一刻的（`savedGenerations` 已定死），不用新代现取读数充当原代。
				const gen = savedGenerations.get(name) ?? 1;
				// 重读只是为了比代次：这里再抛一次异常就会冲出整个 `for` 循环，`retryMembers`/`markPaused`/
				// 告警三段全不执行 —— 正是本次要修的「新代被染 interrupted 且永久钉死」会原样复现。
				try {
					this.reload();
				} catch {
					// 兜住：判定必须永远执行。
				}
				const current = this.team.members[name];
				// 换代或已离册：这条重试记录属于不存在的旧代，写上只会把当前名字下的新代
				// （`markPaused` 按名字写条目）染成「已暂停」，下一次 resume 又当 stale 抹掉。
				// 同理不补 idle，也不告警：换代本身不是 boss 的问题，为此发「恢复失败」只是噪音。
				if (!current || (current.generation ?? 1) !== gen) {
					this.retryMembers.delete(name);
					continue;
				}
				this.retryMembers.set(name, gen);
				this.tracker.markPaused(name);
				this.options.onWarning?.(`恢复成员 ${name} 失败，已保留待重试：${(error as Error).message}`);
			}
		}

		// 恢复收口：凡当前处于 `interrupted`（不论来自 pause 快照还是上轮崩溃重启）且已无在途工单、
		// 无 pending、不在唤醒重试名单的空闲成员，一律复位为 `idle` 并清掉中断文案，避免与「空闲成员保持 idle」语义冲突。
		// `pending_review` 是「已交卷待验收」，不算在途 —— 此时成员手上没有活，不能继续挂着中断态。
		this.clearIdleInterruptedMembers(resumedMemberSet);


		// `resumeTasks` 只在真的续跑了任务时才 replay 交接簿；零任务续跑（暂停期间任务被结单、只有 talk）
		// 时不会，导致暂停中的部长恢复 idle 后没人把积压交接送出去。这里补一次成功收尾的 replay。
		// 判据必须是 `resumedTasks === 0`：`resumedMemberSet` 非空不代表交接已有人送（被唤醒的成员 ≠ 部长）。
		if (resumedTasks === 0) this.roster.replayHandovers();

		const resumedMembers = [...resumedMemberSet];
		const who = resumedMembers.map((name) => `${this.codenameOf(name)}(${name})`).join(", ");
		const pendingRetry = [...this.retryMembers.keys()];
		// 待重试任务数按本轮实际尝试过的集合算（不是 `pausedTasks.length`：有 sessionId 时它恒为 0）。
		const retryTaskCount = retryTasks.length;
		// A 恢复成功、B 仍待重试时，两条都要报：只报成员数会让「还有任务没起起来」在摘要里隐形。
		const retryNote = [
			pendingRetry.length > 0 ? `${pendingRetry.length} member(s) failed to wake` : "",
			retryTaskCount > 0 ? `${retryTaskCount} in-flight task(s) awaiting retry` : "",
		].filter((part) => part.length > 0).join("、");
		const retrySuffix = retryNote.length > 0 ? `; plus ${retryNote}` : "";
		const message = resumedMembers.length > 0
					? `Work resumed: re-injected the latest state block to wake ${resumedMembers.length} previously working member(s) (${who})${resumedTasks > 0 ? `, resumed ${resumedTasks} in-flight task(s)` : ""}${retrySuffix}; idle members stay idle.`
			: pendingRetry.length > 0 || retryTaskCount > 0
				? `Left the paused state, but ${pendingRetry.length} member(s) still failed to wake and ${retryTaskCount} in-flight task(s) are still awaiting retry; run resume again once fixed.`
				: "Left the paused state (the paused members or tasks have ended/been removed); nothing left to wake; idle members stay idle.";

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
			message,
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
	 * 按「`name` + 代次」摘暂停条目：只摘 `identities` 里那一位、且代次对得上的那一份。
	 *
	 * 为什么区分代次：同名重招后是另一个人，新代的重试记录不属于被摘掉的旧代（`pausedTasks` 自带
	 * `generation`，`retryMembers` 的值就是代次）。`pausedTalkMembers` 是全局单份暂停名单，一次暂停只有
	 * 一份，按名字摘即可。`generation` 缺省时退回名字级口径。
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
		for (const name of exact.keys()) {
			if (hit(name, this.retryMembers.get(name))) this.retryMembers.delete(name);
		}
		if (this.paused || existsSync(pauseStateFile(this.paths))) {
			this.persistPauseState();
		}
	}

	/**
	 * 丢掉已离册、或已换代的待重试记录：那属于「旧代的人」，不该再算作「有活可恢复」。
	 * `pauseWorkInner` 的早退判据与 `resumeWorkInner` 的唤醒循环共用这一份口径。
	 */
	private pruneRetryMembers(): void {
		for (const [name, generation] of this.retryMembers) {
			const member = this.team.members[name];
			if (!member || (member.generation ?? 1) !== generation) this.retryMembers.delete(name);
		}
	}

	/**
	 * 本次暂停/待重试快照里的成员身份，**带暂停那一刻的代次**：旧代的残留条目不算「这个人被暂停了」。
	 *
	 * 为什么要快照：`/steward stop` 成功后账本已按 taskId 精确清完，事后再问「他有没有活」永远是
	 * 「没有」；而暂停快照本身也会在收尾时被摘掉。两件事都必须先拍下来，才能在摘快照之前做完判定。
	 *
	 * 为什么要带代次、而不是回一个名字集合：`await roster.stopWork` 期间成员可能被 `fire` + 同名重招。
	 * 只留名字的话，收尾时只能读 `await` 之后的花名册（新代），于是「快照时是第 1 代、现在已是第 2 代」
	 * 会被当成同一人，把毫不相干的新代写成「已停止」（C10 那一族的同源问题）。
	 *
	 * 这里**不收窄名单**：请求里写的是代号，真正停谁由 `roster.stopWork` 在它自己的 reload 之后解析，
	 * 与请求这一刻 `locate()` 的结果可能不同（代号在等待中被改派给别人）。名单交给调用方与
	 * `roster.stopWork` 成功返回的实停身份取交集，配对用的永远是这里拍下的代次，不会拿新花名册的代次去认旧人。
	 */
	private pausedSnapshotIdentities(): Map<string, number> {
		const found = new Map<string, number>();
		const add = (name: string, generation: number | undefined) => {
			const member = this.team.members[name];
			if (!member) return;
			const current = member.generation ?? 1;
			// 快照带的是「暂停那一刻那一代」：与队列/账本里记的代次对不上的人，不属于本条快照。
			if ((generation ?? 1) !== current) return;
			found.set(name, current);
		};
		for (const task of this.pausedTasks) add(task.target, task.generation);
		for (const name of this.pausedTalkMembers) add(name, this.team.members[name]?.generation);
		for (const [name, generation] of this.retryMembers) add(name, generation);
		return found;
	}

	/**
	 * 刚被 stop 停完活的成员：**确实在本次暂停快照里**、且已无任何可恢复的在途工作，才把
	 * `markPaused` 写下的 interrupted 复位成 idle + 「已停止」。
	 *
	 * 为什么只认快照：`interrupted` 还有另一个来源 —— 上一轮进程重启时无法对账的遗留态。
	 * 那种成员从来没被本次暂停过，stop 顺带清掉它等于伪造「它被正常停止」。
	 * 为什么还要查账本：同一批里可能有成员手上还有别的在途活（停活只清本次抓到的 taskId），
	 * 把他复位成 idle 会让面板说「闲着」而实际还在跑。
	 * 不用 `|| state === "interrupted"`：那会把上面两类不该清的都清掉。
	 */
	private settlePausedAfterStop(candidates: ReadonlyMap<string, number>): Set<string> {
		const settled = new Set<string>();
		if (candidates.size === 0) return settled;
		// 账本代次只能从同一 taskId 的 `tasks.json` 快照里对：`AssignedTaskRecord` 本身不带成员代次
		// （`assignerGeneration` 是派活人的，拿来比会把两家搞反）。
		const generations = new Map(readTasks(this.paths).map((task) => [task.taskId, task.generation]));
		for (const [name, snapshotGeneration] of candidates) {
			// 逐条跳过而不是 return：停活途中被别人 stop all 打断时，前一条已算好的照旧生效。
			// 挡的是**整机**停机（`stopped`/`closing`，此时不再写任何状态）；「本次停活目标」不靠这个字段，
			// 靠的是下面三道身份闸：快照代次 + 同代在途登记 + 同代账本。
			if (this.stopped || this.closing) continue;
			// 身份闸（一）：快照里的那个人现在还在册。停活窗口中他被解雇、同名重招成新代时，这里会拦下来。
			const member = this.team.members[name];
			if (!member) continue;
			const generation = member.generation ?? 1;
			// 身份闸（二）：代次必须与暂停那一刻相等。隔代不是同一个人，不能拿新代继承旧代的暂停态。
			if (generation !== snapshotGeneration) continue;
			if (this.tracker.get(name)?.state !== "interrupted") continue;
			// 只认当前代的在途登记：旧代残留下来的 pending 不属于这个人，不该拦住复位。
			if ([...this.pending.values()].some((task) => task.target === name && (task.generation ?? 1) === generation)) continue;
			// 账本侧同样带代次闸；优先用统一账本记录的 generation，缺省时按 journal 兜底。
			if (this.assignedTasksOf(name).some((rec) => {
				if (rec.state !== "active" && rec.state !== "queued") return false;
				const recorded = rec.generation ?? generations.get(rec.taskId);
				return recorded === undefined ? true : recorded === generation;
			})) continue;
			// `finish` 的 `sessionStopped` 分支会连 interrupted 的「已暂停」note 一起清掉，这里紧跟一句「已停止」。
			this.tracker.finish(name, NOTE_STOPPED, true);
			settled.add(name);
		}
		return settled;
	}

	/**
	 * 仍有效、值得下一次 `resume` 再拾起的遗留暂停快照：成员还在、代次仍是当前代、账本还没结算。
	 * 「过期代次」与「已结单」的条目一律丢掉 —— 它们不该再被当成本次暂停要保存的工作。
	 *
	 * 有 sessionId 时首次恢复失败只把快照留在 `tasks.json`（内存的 `pausedTasks` 在那次 resume 里已清空），
	 * 所以盘上的有效未决项也是遗留来源：只看内存会让下一次 `pauseWork` 缺那一条，
	 * 随后 `resumeTasks(savedTasks)` 按名单里的 id 过滤磁盘就把它漏掉（B 永久 queued）。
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
	 * 这条任务在账本里是否仍是在途（`active` 或 `queued`）。
	 * 必须按 taskId 精确匹配：只按成员匹配会让同成员另一条在跑的任务把这条已失败的当成已恢复，
	 * 而 `queued` 整类会被错丢。
	 */
	private ledgerLive(task: ReloadTask): boolean {
		// 成员已离册（fire 掉了）时账本可能还没落盘清干净：此时不能把遗留快照当「有人还等着恢复」。
		if (!this.team.members[task.target]) return false;
		return this.assignedTasksOf(task.target).some(
			(rec) => rec.taskId === task.taskId && (rec.state === "active" || rec.state === "queued"),
		);
	}

	/** 等当前在途任务收尾，供运行时探针和测试使用。 */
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

	/** 更新前台 boss 当前模型与思考强度：未单独配置模型的成员下次派活或重拉时平滑同步。 */
	setDefaultModel(next: { model?: string; thinkingLevel?: ThinkingLevel } | undefined): void {
		if (this.defaultModel?.model === next?.model && this.defaultModel?.thinkingLevel === next?.thinkingLevel) return;
		this.defaultModel = next;
		for (const member of Object.values(this.team.members)) {
			if (member.role === "boss") continue;
			if (!member.model) this.wire(member);
		}
	}

	/**
	 * 写入配置并原地热生效：
	 * - 原子更新指定层级（项目 / 全局 / 命名团队）的 `config.json`；
	 * - 重新按三层继承合并后原地刷新 `this.config`（保持 `StatusTracker` 与全部子控制器引用一致）；
	 * - 将 `rackSize` / `codemode` / `readonlySandbox` / `memberCompaction` 热同步到 `RackPool` 与全部在运 rack，
	 *   并将受影响在岗成员标记为待平滑重绑（绝不打断正在运行的回合，下次派活或重连立即按新配置生效）；
	 * - 若 `roleModels` / `roleThinking` 变化，重新对全员 `wire()` 刷新模型/思考强度绑定。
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

		patchConfigFile(targetPath, patch, { clearWithNull: scope !== "global" });
		const loaded = loadConfigForHost(this.paths, options?.globalConfigPath);
		const next = loaded.config;

		// 原地更新 config 对象，确保 StatusTracker 等持有同一引用的子模块立即可见。
		Object.assign(this.config, next);
		if (next.roleModels) this.config.roleModels = { ...next.roleModels };
		else delete this.config.roleModels;
		if (next.roleThinking) this.config.roleThinking = { ...next.roleThinking };
		else delete this.config.roleThinking;
		if (next.managerModels) this.config.managerModels = { ...next.managerModels };
		else delete this.config.managerModels;
		if (next.managerThinking) this.config.managerThinking = { ...next.managerThinking };
		else delete this.config.managerThinking;
		if (next.view) this.config.view = { ...next.view };
		else delete this.config.view;

		this.pool.updateRuntimeSettings?.({
			rackSize: this.config.rackSize,
			codemode: this.config.codemode,
			readonlySandbox: this.config.readonlySandbox,
			memberCompaction: this.config.memberCompaction,
		});

		const codemodeChanged = this.config.codemode !== prevCodemode;
		const rackSessionChanged =
			codemodeChanged ||
			this.config.readonlySandbox !== prevSandbox ||
			JSON.stringify(this.config.memberCompaction) !== prevCompactionKey;
		const roleBindingChanged =
			JSON.stringify(this.config.roleModels ?? {}) !== prevRoleModelsKey ||
			JSON.stringify(this.config.roleThinking ?? {}) !== prevRoleThinkingKey ||
			JSON.stringify(this.config.managerModels ?? {}) !== prevManagerModelsKey ||
			JSON.stringify(this.config.managerThinking ?? {}) !== prevManagerThinkingKey;

		let dirtyMembers = 0;
		const members = Object.values(this.team.members);
		if (roleBindingChanged) {
			for (const member of members) {
				this.wire(member);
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

	/** 把成员的角色、提示词、代次与 session 文件一起绑到 pool。 */
	private wire(member: Member): void {
		const resolved = resolveMemberModelConfig(member, this.config, this.defaultModel, this.team);
		this.pool.bindGeneration(member.name, member.generation ?? 1);
		this.pool.bindRole(member.name, member.role, rolePrompt(this.team, member, this.paths), {
			codename: member.codename,
			up: upOf(this.team, member),
			department: member.department,
			parentDepartment: member.department ? (parentOf(this.team, member.department) ?? "") : "",
			...(resolved.model ? { model: resolved.model } : {}),
			...(resolved.thinkingLevel ? { thinkingLevel: resolved.thinkingLevel } : {}),
		});
		this.pool.bindSession(member.name, member.sessionFile);
		const ctx = this.memberContextOf(member.name, false);
		if (ctx) void this.pool.setContext(member.name, ctx).catch(() => {});
	}

	/** 职务变更后重建成员会话、执行跨角色历史蒸馏（保留全量计费）、对账部门常驻目录并刷新其动态状态块。 */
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

	/** 重新从磁盘读花名册与审批（仅在文件 stat 变化时解析 JSON）。 */
	reload(): Team {
		const nextTeamKey = fileStatKey(this.paths.team);
		if (nextTeamKey !== this.teamStatKey) {
			this.team = loadTeam(this.paths);
			if (migrateDirect(this.team)) alignDepartments(this.team);
			this.teamStatKey = nextTeamKey;
		}
		const nextApprovalKey = fileStatKey(this.paths.approval);
		if (nextApprovalKey !== this.approvalStatKey) {
			this.approval = reconcileApproval(this.paths, this.config);
			this.approvalStatKey = nextApprovalKey;
		}
		this.tasks.reloadAssignedTasks();
		return this.team;
	}

	/**
	 * 落盘花名册。
	 *
	 * 这是**通用**落盘点（部门变更、雇佣、召回、逾期归档）：改动在 `this.team` 上已经做完了，
	 * 交给 `saveTeam()` 走「已知身份磁盘胜 + 旧快照补新增成员」的合并。这里**不能**传
	 * `{ requireCurrent: true }`：revision 对不上只会抛「花名册刚刚更新」把整次改动静默丢掉。
	 *
	 * 需要「本次删除只按最新花名册执行一次」的入口（fire / 部门整批暂离）不走这里，走
	 * `RosterController.commitRosterChange()`：锁内重读最新花名册再执行本次变更，不靠时间戳推断。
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
	 * 花名册刚由别处（`saveTeamNow`）写定：刷新 stat 缓存，下一次 `reload()` 不重复解析。
	 *
	 * 只改缓存：调用方负责把最新的那份 `Object.assign` 回 `this.team`，否则缓存会对齐到
	 * 一个内存里没读过的版本。
	 */
	markRosterSaved(): void {
		this.teamStatKey = fileStatKey(this.paths.team);
	}

	// ---- 团队编制、审批、暂离/召回与交接（委派给 RosterController） ----

	createDepartment(
		name: string,
		manager: string,
		options?: { parent?: string; members?: string[]; actor?: string },
	): Promise<{ ok: boolean; message: string; department?: string }> {
		return this.roster.createDepartment(name, manager, options);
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

	departmentLines(): Array<{ name: string; parent?: string; depth: number; manager: string; members: string[]; vacancy: boolean }> {
		this.reload();
		return departmentTreeOrder(this.team).map(({ dept, depth }) => ({
			name: dept.name,
			...(dept.parent ? { parent: dept.parent } : {}),
			depth,
			manager: dept.manager ? this.codenameOf(dept.manager) : "",
			members: membersOf(this.team, dept.name).map((m) => `${m.codename}(${m.name})`),
			vacancy: !dept.manager || !this.team.members[dept.manager],
		}));
	}

	directMembers(): string[] {
		this.reload();
		return membersOf(this.team, "").map((m) => m.name);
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
		options?: { notifyDirectSpan?: boolean; nonBlockingApproval?: boolean },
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

	async stopWork(target: string): Promise<{ ok: boolean; message: string }> {
		const trimmed = target.trim();
		const all = trimmed === "all";
		// 谁在本次暂停快照里、各自是哪一代，必须在停活**之前**拍下来：`roster.stopWork` 成功返回时
		// 账本已按 taskId 精确清完，事后再问「他还有没有活」永远是「没有」，分不清「本来就清完了」与「刚被停掉」。
		const snapshot = this.pausedSnapshotIdentities();
		const result = await this.roster.stopWork(target);
		if (result.ok) {
			// 停活窗口里花名册可能被改过（重招/暂离）：代次校验要靠重新读进来的这一份。
			this.reload();
			// 「这次到底停了谁」只认 `roster.stopWork` 自己交出来的那份身份快照（它用的花名册与这里不同，
			// 事后 `locate` 猜不准：请求写代号时等待窗口里代号可能已被改派给别人）。候选 = 暂停快照 ∩ 实停身份，
			// 且**代次必须相等** —— 隔代不是同一个人，交集为空就一笔都不动。
			const acted = result.targets;
			const candidates = [...snapshot].reduce((found, [name, generation]) => {
				if (!acted?.some((target) => target.name === name && target.generation === generation)) return found;
				found.set(name, generation);
				return found;
			}, new Map<string, number>());
			// 顺序是硬要求：`clearStoppedLedger` 已在 `roster.stopWork` 的锁内跑过，此时才判「还有没有
			// 可恢复的活」；而暂停快照要到下面才摘，所以这一步仍能看见谁在快照里。两者都成立才复位。
			const settled = this.settlePausedAfterStop(candidates);
			if (all) {
				this.pausedTasks = [];
				this.pausedTalkMembers = [];
				this.retryMembers.clear();
			} else {
				// 只摘「这次真被复位成 idle 的那位」的暂停快照：仍有在途活（没改善的可能还要 resume）、
				// 或期间换代/被改派给别人，一笔都不动 —— 快照是下一次 resume 唯一的唤醒名单。
				this.prunePausedMembers(settled);
			}
		}
		// 对外仍只有 `{ ok, message }`：`targets` 是内部收尾用的实停身份，不外泄到命令层/视图层。
		return { ok: result.ok, message: result.message };
	}

	compactWork(target: string, instructions?: string): Promise<{ ok: boolean; message: string }> {
		return this.roster.compactWork(target, instructions);
	}

	async fire(names: string[], actor?: string): Promise<{ ok: boolean; message: string }> {
		// 摘暂停条目要用「真正被摘出花名册的那一位」的身份，不能在这里先 `locate`：
		// `roster.fire` 自己会先 `reload()` 再重新解析代号，等待窗口里代号可能已被改派给别人，
		// 两次定位分叉时这里算出来的就是**另一个人的**名字 —— 摘掉的会是还在册、仍在暂停的人的条目，
		// 他此后永远唤不起来（`prunePausedMembers` 纯内存，误摘即时生效）。
		const result = await this.roster.fire(names, actor);
		if (result.ok) this.prunePausedIdentities(result.targets ?? []);
		return result;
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
		// 同 `fire`：部门解散会把成员整批摘出花名册，他们名下的暂停条目（`pausedTasks`/`pausedTalkMembers`/
		// `retryMembers`）必须按「人 + 代次」一起摘掉，否则 `hasPausedTasks()` 会一直为真、
		// 面板上永远挂着「有暂停的工作待恢复」，`resume` 也永远在等这些已经不在册的人。
		const result = await this.roster.suspendDepartment(department, note);
		if (result.ok) this.prunePausedIdentities(result.targets ?? []);
		return result;
	}

	recall(target: string, options: { department?: boolean } = {}): Promise<{ ok: boolean; message: string; messageZh?: string }> {
		return this.roster.recall(target, options);
	}

	// ---- 通信、等待屏障与回执路由（委派给 DeliveryController） ----

	canTakeUserInput(): boolean {
		if (this.closing) return false;
		const target = this.target;
		if (!target || this.stoppingMembers.has(target)) return false;
		const member = this.team.members[target];
		if (!member) return false;
		const state = this.tracker.get(target)?.state;
		return state !== "dead";
	}

	async forwardToBoss(text: string): Promise<void> {
		this.options.deliverToBoss(messageFrom("user", text), "steer");
	}

	announceToBoss(text: string, urgent = false): void {
		this.delivery.announceToBoss(text, urgent);
	}

	flushFollowUps(owner: string): boolean {
		return this.delivery.flushFollowUps(owner);
	}

	flushSteers(owner: string): boolean {
		return this.delivery.flushSteers(owner);
	}

	/** 原子持久化当前团队的暂停态（跨 /reload 与重启保持暂停与 talk-only 成员名单），全程持状态锁防并发覆盖。 */
	private persistPauseState(): void {
		const file = pauseStateFile(this.paths);
		try {
			withStateLock(this.paths, () => {
				if (!this.paused && this.pausedTasks.length === 0 && this.pausedTalkMembers.length === 0) {
					rmSync(file, { force: true });
					return;
				}
				const usageSnapshot = this.usageTracker.exportSnapshot();
				writeJsonAtomic(file, {
					version: 1,
					paused: this.paused,
					...(this.pausedReason ? { reason: this.pausedReason } : {}),
					tasks: this.pausedTasks,
					talkMembers: this.pausedTalkMembers,
					...(usageSnapshot.members.length > 0 ? { usageSnapshot } : {}),
					updatedAt: Date.now(),
				});
			});
		} catch {
			// 暂停态落盘失败不阻断内存暂停/恢复流程。
		}
	}

	/** 启动/重载时恢复本团队未解除的暂停态。 */
	private loadPauseState(): void {
		const file = pauseStateFile(this.paths);
		if (!existsSync(file)) return;
		try {
			const raw = JSON.parse(readFileSync(file, "utf8")) as {
				version?: number;
				paused?: unknown;
				reason?: unknown;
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
			const talkMembers = Array.isArray(raw.talkMembers)
				? raw.talkMembers.filter((n): n is string => typeof n === "string" && Boolean(this.team.members[n]))
				: [];
			if (raw.usageSnapshot !== undefined) {
				this.usageTracker.importSnapshot(raw.usageSnapshot, (taskId) => {
					if (this.taskStore.readFault !== undefined) return true;
					const rec = this.assignedTasks.get(taskId);
					return Boolean(rec && rec.metricStatus !== "done");
				});
			}
			if (raw.paused === true || tasks.length > 0 || talkMembers.length > 0) {
				this.paused = raw.paused === true;
				this.pausedReason = typeof raw.reason === "string" && raw.reason.trim() ? raw.reason.trim() : undefined;
				this.pausedTasks = tasks;
				this.pausedTalkMembers = talkMembers;
			}
		} catch {
			// 损坏的暂停态文件不影响正常启动。
		}
	}

	/**
	 * 非优雅崩溃重启（SIGKILL / OOM / WSL 重启，无 `pause.json` 快照）后，从落盘的 `token-trace.jsonl`
	 * 回填仍未结单工单的崩溃前 Token/Cost 消耗与真实活跃耗时，避免重启后续跑只记重拉后增量、同时剔除停机空窗。
	 *
	 * - 已有桶（如刚从 `pause.json` 恢复）跳过，绝不双计；
	 * - 按 `metrics.jsonl` 中同 `(member, taskId)` 最近一次落盘的 `finishedAt` 截断，返工新轮不会重复回填旧轮；
	 * - 未交卷工单落入 `suspended` 桶（待续跑并入 `active` 或直接结单时结算），已交卷工单落入 `reported` 桶。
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
			// 读旧指标失败时保守继续，仅靠 createdAt 下界过滤。
		}

		for (const { rec, member, generation } of candidates) {
			const lastSettled = lastSettledByTask.get(`${rec.target}\0${rec.taskId}`);
			// 若 metrics.jsonl 已有同任务早期轮次落盘（含返工前或已写 done），只回填严格晚于 lastSettled 的增量 trace。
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

	/** 在状态锁保护下将 Boss 待投条目去重追加至指定缓冲文件（每条分配稳定 `persistedId`）。 */
	private writeBossBufferLocked(file: string, items: QueuedFollowUp[]): number {
		if (items.length === 0) return 0;
		return withStateLock(this.paths, () => {
			let existing: QueuedFollowUp[] = [];
			if (existsSync(file)) {
				try {
					const parsed = JSON.parse(readFileSync(file, "utf8")) as { version?: number; items?: QueuedFollowUp[] };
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

	/** 非 reload 停机/切团队时：有稳定 sessionId 就按原会话落盘（同协议，仅归属文件不同），只有原会话命中才重放；临时前台才退回团队公共文件。 */
	persistBossBuffer(): number {
		const items = this.takeBossBuffer();
		if (items.length === 0) return 0;
		try {
			this.writeBossBufferLocked(this.bossBufferStoreFile(), items);
			return items.length;
		} catch {
			// 落盘失败时回填内存，不吞掉消息。
			this.restoreBossBuffer(items);
			return 0;
		}
	}

	/** Boss 待投缓冲的落盘目标：有稳定 sessionId 走会话归属文件（只有原会话能重放），无会话才回退团队公共文件（兼容临时前台与历史记录）。 */
	bossBufferStoreFile(): string {
		const sessionId = this.options.sessionId;
		return sessionId ? bossBufferOwnerFile(this.paths, sessionId) : bossBufferFile(this.paths);
	}

	/**
	 * 启动/切回团队时加载先前持久化的 boss 待投缓冲。
	 *
	 * 公共 `boss-buffer.json` 保持旧语义（任何会话冷启动都可能载入，兼容历史记录）；
	 * 会话归属 `boss-buffer.owner-<sessionId>.json` 只有原会话构造时才会被读到，错会话读不到。
	 * 刻意不在构造期删除任何文件：若尚未投递即崩溃退出，磁盘缓冲依然完好；
	 * 仅在 `flushFollowUps("boss")` 真实投递成功后通过 `acknowledgePersistedBossBuffer` 按 `persistedId` 原子摘除。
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

	/** 读取一份 boss 缓冲文件（缺失/损坏返回空），并把缺 `persistedId` 的旧条目补上后回写。 */
	private readBossBufferFile(file: string): QueuedFollowUp[] {
		if (!existsSync(file)) return [];
		try {
			return withStateLock(this.paths, () => {
				if (!existsSync(file)) return [] as QueuedFollowUp[];
				const parsed = JSON.parse(readFileSync(file, "utf8")) as { version?: number; items?: QueuedFollowUp[] };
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
			// 缓冲文件损坏不阻断启动。
			return [];
		}
	}

	/** 投递给 Boss 成功后，在状态锁内按 `persistedId` 精准清理公共文件与本会话归属文件（保留并发追加的未投条目）。 */
	acknowledgePersistedBossBuffer(items: readonly QueuedFollowUp[]): void {
		const ackIds = new Set<string>();
		for (const item of items) {
			if (item.persistedId) ackIds.add(item.persistedId);
		}
		if (ackIds.size === 0) return;
		const files = [bossBufferFile(this.paths)];
		const sessionId = this.options.sessionId;
		if (sessionId) files.push(bossBufferOwnerFile(this.paths, sessionId));
		for (const file of files) this.prunePersistedBossBuffer(file, ackIds);
	}

	/** 从一份缓冲文件里按 `persistedId` 摘除已投条目；清空则删文件，并发追加的未投条目保留。 */
	private prunePersistedBossBuffer(file: string, ackIds: ReadonlySet<string>): void {
		if (!existsSync(file)) return;
		try {
			withStateLock(this.paths, () => {
				if (!existsSync(file)) return;
				const parsed = JSON.parse(readFileSync(file, "utf8")) as { version?: number; items?: QueuedFollowUp[] };
				if (parsed?.version !== 1 || !Array.isArray(parsed.items)) {
					rmSync(file, { force: true });
					return;
				}
				const remaining = parsed.items.filter((i) => !(i?.persistedId && ackIds.has(i.persistedId)));
				if (remaining.length === 0) {
					// 摘空即删文件：公共文件与归属文件同语义，原会话下次启动不再载入。
					rmSync(file, { force: true });
				} else {
					writeJsonAtomic(file, { version: 1, items: remaining, updatedAt: Date.now() });
				}
			});
		} catch {
			// 清理失败不影响已送达的消息。
		}
	}

	/** 暂停或停机前取出屏障已收回执，沿用 Boss 重放队列的标识和确认机制。 */
	private drainBossBarrierBuffer(): QueuedFollowUp[] {
		const released = this.waitBarriers.release("boss", "interrupted");
		return (released?.collected ?? []).map((item) => ({
			text: item.text,
			kind: "receipt",
			from: item.from,
			taskId: item.taskId,
			department: item.department,
			persistedId: randomUUID(),
		}));
	}

	/** 取走 Boss 尚未投出的原始条目，供 reload 交接或停机落盘。既有重放队列优先。 */
	takeBossBuffer(): QueuedFollowUp[] {
		const replayed = this.replayedBoss;
		this.replayedBoss = [];
		return [
			...replayed,
			...this.drainBossBarrierBuffer(),
			...this.steerBatcher.take("boss"),
			...this.followUpBatcher.take("boss"),
		];
	}

	/** 把 reload handoff 或持久化缓冲带回的条目放进重放队列（按 `persistedId` 去重、顺序不变），等会话重建后的那一次投递。 */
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

	/** 重放队列的取出与回填；投递语义在 `DeliveryController.flushFollowUps` 里统一处理。 */
	takeReplayedBoss(): QueuedFollowUp[] {
		const replayed = this.replayedBoss;
		this.replayedBoss = [];
		return replayed;
	}

	restoreReplayedBoss(items: readonly QueuedFollowUp[]): void {
		this.restoreBossBuffer(items);
	}

	/** 会话重建后的一次重放投递：与常规 flush 同一套语义（合并、失败回填、成功清队）。 */
	flushReplayedBoss(): boolean {
		return this.flushFollowUps("boss");
	}

	checkBossWait(
		request: Pick<WaitRequest, "tasks" | "mode">,
		awaitingReply = false,
	): { allowed: true } | { allowed: false; reason: string } {
		return this.delivery.checkBossWait(request, awaitingReply);
	}

	armWaitBarrier(owner: string, request: Pick<WaitRequest, "tasks" | "mode">): { armed: boolean; skipped?: boolean; tracking: string[] } {
		return this.delivery.armWaitBarrier(owner, request);
	}

	releaseWaitBarrier(owner: string, reason: "timeout" | "interrupted" = "interrupted", deliver = true): { hadBarrier: boolean; delivered: boolean; remaining: string[] } {
		return this.delivery.releaseWaitBarrier(owner, reason, deliver);
	}

	formatActiveProgress(owner = "boss"): string {
		return this.delivery.formatActiveProgress(owner);
	}

	deliverReceipt(
		route: string,
		text: string,
		meta: { from?: string; taskId?: string; department?: string; generation?: number; urgent?: boolean } = {},
	): void {
		this.delivery.deliverReceipt(route, text, meta);
	}

	private executeMemberNote(actor: MemberIdentity, event: NoteEvent): MemberRpcReply {
		const sender = this.reload().members[actor.name];
		if (!sender || sender.name === "boss" || (sender.generation ?? 1) !== actor.generation) {
			return { ok: false, text: "Member session has expired or its generation is stale" };
		}
		const verdict = authorize(this.team, { from: actor.name, action: "note", target: event.target });
		const target = verdict.ok ? locate(this.team, event.target) : undefined;
		if (!target) {
			return { ok: false, text: verdict.reason ?? "note refused" };
		}
		if (typeof event.text !== "string") {
			return { ok: false, text: "note content must be a string" };
		}
		if (!hasVisibleText(event.text)) {
			// 纯空白或只剩零宽字符的笔记落盘后只会剩一行署名，等于白记一条却回执「已记下」；
			// 判据与文案同 writeNotes()。
			return { ok: false, text: "note content cannot be empty" };
		}
		try {
			// 与 writeNotes 共用 notesLockName 那把路径锁：成员 note 事件和 boss 整份覆盖不会互相吃掉。
			const path = notesFile(this.paths, target.name);
			appendBoundedNote(
				path,
				`${event.text}\n\n—— ${sender.codename} · ${new Date().toISOString()}`,
				undefined,
				this.paths.locks,
			);
			this.emitViz({
				kind: "message",
				from: sender.name,
				fromLabel: sender.codename,
				to: target.name,
				toLabel: target.codename,
				messageKind: "note",
				summary: event.text,
			});
			return {
				ok: true,
				text: `Note recorded; it will be carried along with the next task for ${target.name}.`,
				details: { target: target.name, path },
			};
		} catch (error) {
			return { ok: false, text: `Cannot save the note: ${(error as Error).message}` };
		}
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
		// 重投去重只做两件事：同 requestId 回放已完成回执；换号但同形的重试并到仍在执行的第一次。
		// 迟到回帧仍交给调用方正常写回，这里不吞回帧、不改代次/权限校验顺序。
		const requestId = typeof request.requestId === "string" ? request.requestId : "";
		const shape = memberRpcShapeKey(member, request);
		const replyKey = `${member}\u0000${requestId}`;
		if (requestId) {
			const cached = this.memberRpcReplies.get(replyKey);
			if (cached && cached.shape === shape) return cached.reply;
		}
		const flying = this.memberRpcInFlight.get(shape);
		if (flying) {
			const reply = await flying;
			this.rememberMemberRpcReply(replyKey, shape, reply);
			return reply;
		}
		const pending = this.executeMemberRpc(actor, request);
		this.memberRpcInFlight.set(shape, pending);
		try {
			const reply = await pending;
			this.rememberMemberRpcReply(replyKey, shape, reply);
			return reply;
		} finally {
			if (this.memberRpcInFlight.get(shape) === pending) this.memberRpcInFlight.delete(shape);
		}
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

	private handleDelegate(actor: MemberIdentity, event: DelegateEvent): Promise<void> {
		return this.delivery.handleDelegate(actor, event);
	}

	// ---- 任务生命周期与执行引擎（委派给 TaskController） ----

	async createTask(
		target: string,
		text: string,
		assigner?: string,
		source?: "user",
		brief?: TaskBrief,
	): Promise<TalkResult> {
		// 先按原正文判空，再拼契约：`formatTaskBrief()` 只要有一项契约字段就会产出非空文本，
		// 空白正文若拖到 `insert()` 那里才被判空，等于被契约「救活」成工单。判空按**可见字符**：
		// 零宽字符不在 `trim()` 的空白集合里，只 trim 会漏过「视觉全空」的正文。
		// （`insert()` 的兜底仍是 `trim()`，只用来挡住拼完契约后仍为空的内部调用，不外露给用户。）
		if (!hasVisibleText(text)) throw new Error("task text cannot be empty");
		if (brief?.readOnly && brief?.isolate) {
			throw new Error("create_task cannot set both readOnly: true and isolate: true (a read-only analysis task gets no isolated worktree; pick one).");
		}
		const resolved = locate(this.team, target)?.name ?? target;
		const sender = source ?? (assigner ? this.codenameOf(assigner) : "boss");
		const payload = formatTaskBrief(text, brief, this.cwd);
		return this.insert(resolved, payload, {
			assigner,
			sender,
			// 落盘契约含 goal 原文：即使没有选填项也存，否则 goal 自带换行/字段样式行时只能靠正文反解。
			brief: makeStoredBrief(text, brief),
			...(brief?.title !== undefined ? { title: brief.title } : {}),
			...(brief?.parentTaskId?.trim() ? { parentTaskId: brief.parentTaskId.trim() } : {}),
			...(brief?.isolate ? { isolate: true } : {}),
			...(brief?.readOnly ? { readOnly: true } : {}),
			...(brief?.files?.length ? { files: brief.files } : {}),
		});
	}

	/** 兼容旧调用点：等价于 `createTask`；纯对话请使用 `sendTalk`。 */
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

	reworkTask(from: string, taskId: string, text: string, signal?: AbortSignal): Promise<ReworkTaskResult> {
		return this.tasks.reworkTask(from, taskId, text, signal);
	}

	finishTask(
		actor: string,
		taskId: string,
		options: { outcome?: "done" | "cancelled"; summary?: string } = {},
	): Promise<FinishTaskResult> {
		return this.tasks.finishTask(actor, taskId, options);
	}

	finishTasks(
		actor: string,
		taskIds: readonly string[],
		options: { outcome?: "done" | "cancelled"; summary?: string } = {},
	): Promise<BatchFinishTaskResult> {
		return this.tasks.finishTasks(actor, taskIds, options);
	}

	updateTask(
		actor: string,
		taskId: string,
		patch: TaskPatchInput,
	): Promise<UpdateTaskResult> {
		return this.tasks.updateTask(actor, taskId, patch).then((result) => {
			// boss 契约变更可能夹带直接写盘：成功后按最新工作树刷新骨架。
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

	updatePlan(actor: string, rawInput: unknown): UpdatePlanResult {
		return this.tasks.updatePlan(actor, rawInput);
	}

	refreshMemberPlanStatus(memberName: string, treeLines?: string[]): void {
		const activeTask =
			this.assignedTasksOf(memberName).find((rec) => rec.state === "active" && rec.plan?.steps.length) ??
			this.assignedTasksOf(memberName).find((rec) => rec.state === "queued" && rec.plan?.steps.length);
		if (!activeTask?.plan) {
			this.tracker.setPlan(memberName, undefined);
			return;
		}
		const counts = planCounts(activeTask.plan);
		this.tracker.setPlan(memberName, {
			done: counts.done,
			total: counts.total,
			...(counts.current ? { current: counts.current } : {}),
			...(treeLines ? { treeLines } : {}),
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
			isolate?: boolean;
			readOnly?: boolean;
			files?: string[];
			brief?: TaskBrief;
		} = {},
	): Promise<TalkResult> {
		return this.tasks.insert(target, text, opts);
	}

	executeTask(taskId: string, target: string, text: string, reportPath: string, assigner?: string, sender?: string): Promise<void> {
		return this.tasks.executeTask(taskId, target, text, reportPath, assigner, sender);
	}

	/** 将已无在途/排队工单且未挂重试的 `interrupted` 空闲成员复位为 `idle`（不唤醒会话，不改账本）。 */
	private clearIdleInterruptedMembers(skip?: ReadonlySet<string>): number {
		let cleared = 0;
		for (const name of Object.keys(this.team.members)) {
			if (skip?.has(name)) continue;
			if (this.retryMembers.has(name)) continue;
			if (this.tracker.get(name)?.state !== "interrupted") continue;
			if ([...this.pending.values()].some((task) => task.target === name)) continue;
			if (this.assignedTasksOf(name).some((rec) => rec.state === "active" || rec.state === "queued")) continue;
			this.tracker.finish(name, undefined, true);
			cleared += 1;
		}
		return cleared;
	}

	private resumeTasksCore(interrupted?: readonly ReloadTask[]): number {
		const resumed = this.tasks.resumeTasks(interrupted);
		if (resumed > 0) this.roster.replayHandovers();
		return resumed;
	}

	resumeTasks(interrupted?: readonly ReloadTask[]): number {
		const resumed = this.resumeTasksCore(interrupted);
		if (!this.paused && this.pausedTalkMembers.length === 0 && this.retryMembers.size === 0) {
			this.clearIdleInterruptedMembers();
		}
		return resumed;
	}

	assignedTasksOf(name: string): AssignedTaskRecord[] {
		return this.tasks.assignedTasksOf(name);
	}

	getTaskText(options: { taskId?: string; section?: "all" | "plan" | "assigned" } = {}): string {
		return this.tasks.getTaskText(options);
	}

	// ---- 成员动态 `[STEWARD ACTIVE]` 状态块与 rack 生命周期 ----

	setBossState(state: string): void {
		if (this.bossLiveState === state) return;
		const prev = this.bossLiveState;
		this.bossLiveState = state;
		this.wakingWaiters.delete("boss");
		if (state === "idle" || (state === "running" && prev === "waiting")) {
			this.awaitingReplyTargets.delete("boss");
		}
		if (state === "waiting" || state === "idle") {
			this.checkWaitStalls();
		}
		// boss 实时态不再写入成员 `[TEAM]` 与 scope，避免 boss 每轮开停都向全员广播并击穿成员缓存。
	}

	noteAwaitingReply(from: string, target: string): void {
		if (!from || !target || from === target) return;
		let set = this.awaitingReplyTargets.get(from);
		if (!set) {
			set = new Set<string>();
			this.awaitingReplyTargets.set(from, set);
		}
		set.add(target);
		// `from` 刚向 `target` 说话/回报：若 `target` 原本在等 `from` 回复，解除那条旧边。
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

	/**
	 * 事件驱动检查当前等待图中的两类停滞：
	 * 1. 循环等待死锁（如 `A -> B -> A`）：立刻唤醒环中层级最高的一方；
	 * 2. 孤立空等（等待的所有目标均已回 `idle`/离职且无待跑任务）：立刻唤醒空等方，避免挂满 1 小时兜底。
	 */
	checkWaitStalls(justWoken?: ReadonlySet<string>): void {
		if (justWoken) {
			for (const owner of justWoken) this.wakingWaiters.add(owner);
		}
		if (this.stopped || this.closing || this.paused) return;
		const waiters = new Set<string>();
		// boss 自身尚有待刷出的缓冲/重放回执时，不属于孤立空等（马上就会被结算唤醒）。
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
				!this.pausedTarget(st.name)
			) {
				waiters.add(st.name);
			}
		}
		if (waiters.size === 0) return;

		const activeNodes = new Set<string>();
		if (this.bossLiveState === "running") activeNodes.add("boss");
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
			if (this.followUpBatcher.has(name)) activeNodes.add(name);
		}

		const edges = new Map<string, string[]>();
		const priority = new Map<string, number>();
		const modes = new Map<string, WaitMode>();
		for (const owner of waiters) {
			priority.set(owner, owner === "boss" ? 3 : this.team.members[owner]?.role === "manager" ? 2 : 1);
			const barrier = this.waitBarriers.get(owner);
			// 有活跃屏障即 wait(all)（必须等齐全部目标）；无屏障的 waiting 一律按默认 wait(any) 语义，
			// 任一目标回执即可唤醒，环上只要还有别的可推进路径就不算死锁。
			modes.set(owner, barrier && barrier.remaining.size > 0 ? "all" : "any");
			edges.set(owner, this.waitTargetsOf(owner));
		}

		const stalls = detectWaitStalls({ waiters, activeNodes, edges, priority, modes });
		for (const stall of stalls) {
			const target = stall.kind === "deadlock" ? stall.breaker : stall.waiter;
			if (this.wakingWaiters.has(target)) continue;
			if (target !== "boss" && (this.stoppingMembers.has(target) || this.pausedTarget(target))) continue;
			this.wakingWaiters.add(target);

			const buffered = this.waitBarriers.release(target, "interrupted")?.text;
			let notice: string;
			if (stall.kind === "deadlock") {
				const chain = stall.cycle.map((n) => (n === "boss" ? "boss" : this.codenameOf(n))).join(" → ");
				notice = `[steward DEADLOCK WARNING] Circular wait detected (${chain}); all parties are waiting and will not advance on their own, so you were woken early to break the deadlock — decide, reply, or continue the task directly.`;
			} else {
				notice = "[steward WAIT OVER] The tasks or conversation partners you were waiting for are no longer in flight (they ended or are idle, so no further receipt will arrive); you were woken early — check the current state and continue.";
			}
			const payload = buffered ? `${notice}\n\n${buffered}` : notice;
			if (target === "boss") {
				this.delivery.deliverBossDirect(payload, true);
			} else {
				this.delivery.deliverMemberDirect(target, payload, {
					from: "steward",
					department: this.team.members[target]?.department,
				});
			}
		}
	}

	memberContextOf(name: string, reanchor = false): MemberContextBlock | null {
		const member = this.team.members[name];
		if (!member) return null;
		// 账本读坏状态必须每轮从盘上刷新：成员块的任务区也要显式标注「读不到」，修复后立刻退回正常块。
		this.tasks.reloadAssignedTasks();
		const dept = departmentOf(member);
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
		const notes = this.readNotes(name);
		let factsText = "";
		try {
			factsText = formatFacts(readFacts(this.paths));
		} catch {
			factsText = "";
		}
		let historyById: Map<string, { title?: string; text: string }> | undefined;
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
					historyById = new Map(readTaskHistory(this.paths).map((h) => [h.taskId, h]));
				} catch {
					historyById = new Map();
				}
			}
			const hist = historyById.get(parentTaskId);
			if (!hist) return {};
			const parentTitle = deriveTaskTitle(hist.title, hist.text);
			return parentTitle ? { parentTitle } : {};
		};
		const tasks: MemberTaskEntry[] = this.assignedTasksOf(name).map((rec) => {
			const parentMeta = resolveParentSummary(rec.parentTaskId);
			return {
				taskId: rec.taskId,
				assigner: rec.assigner,
				assignerLabel: rec.assignerLabel,
				...(rec.title ? { title: rec.title } : {}),
				...(rec.parentTaskId ? { parentTaskId: rec.parentTaskId } : {}),
				...parentMeta,
				text: rec.text,
				...(rec.lastReworkText ? { lastReworkText: rec.lastReworkText } : {}),
				state: rec.state,
				...(rec.taskFile ? { taskFile: rec.taskFile } : {}),
				...(rec.worktreeBranch ? { worktreeBranch: rec.worktreeBranch } : {}),
				...(rec.plan ? { plan: rec.plan } : {}),
			};
		});
		const built = buildMemberState({
			member,
			team: this.team,
			statuses: this.tracker.all(),
			bossState: this.bossLiveState,
			paths: this.paths,
			board,
			boardPath,
			...(parentBoard !== undefined ? { parentBoard, parentBoardLabel, parentBoardPath } : {}),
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
			// 纯任务收敛指纹必须原样透传：下游 `attachMemberCwdBlock` / `isPureTaskDrain` 靠这两个字段判定原地保缓存。
			...(built.taskScopeBase !== undefined ? { taskScopeBase: built.taskScopeBase } : {}),
			...(built.taskScopeEntries !== undefined ? { taskScopeEntries: built.taskScopeEntries } : {}),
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
		for (const member of members) {
			if (!this.team.members[member]) continue;
			const cur = this.tracker.get(member);
			const wasBusy =
				cur?.state === "running" ||
				cur?.state === "waiting" ||
				cur?.state === "stuck" ||
				Boolean(cur?.taskId) ||
				[...this.pending.values()].some((task) => task.target === member) ||
				this.assignedTasksOf(member).some((rec) => rec.state === "active" || rec.state === "queued");
			// 原本已空闲（无在途/排队工单）的成员后台子进程退出不标 dead，避免重启后被误折成 interrupted 产生歧义。
			if (!wasBusy) continue;
			this.tracker.markDead(member);
			affected.push(this.codenameOf(member));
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

	// ---- 任务会话与 worktree 辅助 ----

	private isCurrentTask(task: Pick<StoredTask, "target" | "generation">): boolean {
		const member = this.team.members[task.target];
		return Boolean(member && (member.generation ?? 1) === task.generation);
	}

	/**
	 * 该成员此刻是否处于「已证实被暂停」状态（投递闸门用：暂停中的目标不该被 `pool.insert` 唤醒）。
	 *
	 * 旧口径只看 `tasks.json`，于是三类暂停必然漏判：talk-only 成员根本没有工单、
	 * 无 sessionId 的正式任务不落 journal、唤醒失败的 retry 记录只在内存里。
	 * 必须逐 `target` 判定，不能退化成全局 `isPaused` 闸门（那会把没被暂停的成员也挡住）。
	 */
	private hasPausedTask(target: string, tasks: readonly StoredTask[] = readTasks(this.paths)): boolean {
		// ① talk-only 暂停成员：没有工单，journal 里永远查不到，只能看内存名单。
		if (this.pausedTalkMembers.includes(target)) return true;
		// ② retry-only 成员：只有同代才算（换代后旧记录已作废，不该再挡新代）。
		if (this.retryMembers.get(target) === (this.team.members[target]?.generation ?? 1)) return true;
		// ③ 暂停快照里的正式任务：排除已在 pending 跑的（那是本进程在途，不挡投递），排除已结单/已交卷的。
		const live = (task: { target: string; taskId: string; generation: number }) =>
			task.target === target && !this.pending.has(task.taskId) && this.isCurrentTask(task);
		if (this.pausedTasks.some((task) => live(task) && !isTaskReportSettled(this.paths, task))) return true;
		// ④ 落盘兜底（跨进程/跨会话场景）：`tasks` 默认取全量 journal、不加 session 过滤；
		//    他会话的暂停任务其 taskId 不在本进程 `pending` 里，自然会被保留保护。
		return tasks.some(live);
	}

	/**
	 * 该成员此刻是否「被本次暂停挂起来」（投递与交接回放的唯一判据，别处不许再写副本）。
	 *
	 * 两层并集，缺一不可：
	 * - 第一层复用 `hasPausedTask`（journal / tasks.json 口径）：管「还有暂停中的任务」，他会话落盘的
	 *   暂停任务也在这层被挡住；
	 * - 第二层是成员级归属：状态仍是 `interrupted`，且本次暂停的三份来源里有一份**同代**命中。工单在
	 *   暂停期被 `finish_task` 结单后第一层会松掉（报告已落盘即不再算「暂停中的任务」），但成员仍在等
	 *    resume，这一层必须继续挡住投递。
	 *
	 * 只按 `interrupted` 判会把换代后的旧代残影（C10 / F1 的旧代账目）一起挡住，所以三源都要比对代次；
	 * 成员已不在花名册时按「不挡」处理（`?.generation ?? 1` 会把人不在当成第 1 代，反而不安全）。
	 */
	pausedTarget(name: string): boolean {
		if (this.hasPausedTask(name)) return true;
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
	 * 本会话尚未完成的落盘任务：`hasPausedTasks()` 与 `resumeWorkInner` 共用这一份判据，
	 * 两处各写一节等价 filter 时只要漏掉一个分类（例如「成员还在、代次没变」），
	 * 就会出现「说有待恢复、恢复时又一条都不拾」的撕裂。`readTasks()` 已滤掉已结单的条目。
	 */
	private resumableDiskTasks(): ReloadTask[] {
		const { sessionId } = this.options;
		if (!sessionId) return [];
		// 账本损坏时按「没有待恢复任务」降级：状态提示与 `/steward resume` 都不该被一条
		// 坏 JSON 抛断，账本本身仍原样不动，读坏继续由 get_task/状态块显式报错。
		try {
			return readTasks(this.paths).filter(
				(task) => task.sessionId === sessionId && !this.pending.has(task.taskId) && this.isCurrentTask(task),
			);
		} catch (error) {
			this.options.onWarning?.(`任务账本不可读，暂按无待恢复任务处理：${(error as Error).message}`);
			return [];
		}
	}

	snapshotReloadTasks(): ReloadTask[] {
		return Array.from(this.pending, ([taskId, { cancellation: _cancellation, ...task }]) => ({ taskId, ...task }));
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

	worktreeList(): WorktreeRecord[] {
		return this.worktrees.worktreeList();
	}

	worktreeOf(taskId: string): WorktreeRecord | undefined {
		return this.worktrees.worktreeOf(taskId);
	}

	withReusedWorktree<T>(taskId: string, expected: WorktreeRecord, run: () => T): { ok: true; value: T } | { ok: false; reason: string } {
		return this.worktrees.withReusedWorktree(taskId, expected, run);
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

	syncWorktree(taskId: string, options?: { fromBranch?: string }): { ok: boolean; alreadyUpToDate?: boolean; message: string } {
		return this.worktrees.syncWorktree(taskId, options);
	}

	private async releaseWorktree(member: string, options?: { requireConfirmed?: boolean }): Promise<string | undefined> {
		return this.worktrees.releaseWorktree(member, options);
	}

	async bindMemberWorktree(member: string, record: WorktreeRecord): Promise<string | undefined> {
		return this.worktrees.bindMemberWorktree(member, record);
	}

	/** 让部长驻留其常驻部门工作树（幂等）；非部长或部门尚无部门主分支时返回 `{ bound: false }`。 */
	async ensureHomeWorktree(member: string): Promise<{ bound: boolean; warning?: string }> {
		return this.worktrees.ensureHomeBinding(member, this.team);
	}

	/** 按当前最新花名册对账成员的部门常驻工作树绑定：应驻留则绑定，卸任/调离则释放旧部门锁与目录。 */
	async reconcileHomeBinding(member: string): Promise<string | undefined> {
		try {
			this.reload();
		} catch {
			// 读盘失败沿用内存快照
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

	/**
	 * merge / drop 的统一安全入口（boss 工具、`/steward worktree` 与部长工具共用）：
	 * 先做只读预检，再仅对部门主分支工作树释放驻留部长，失败时自动重绑。
	 */
	async settleWorktree(
		taskId: string,
		action: "merge" | "drop",
		options: { force?: boolean; targetDir?: string; strategy?: WorktreeMergeStrategy; message?: string; requester?: string } = {},
	): Promise<{ ok: boolean; message: string; messageZh?: string }> {
		const targetDir = action === "merge" ? options.targetDir : undefined;
		const strategy = action === "merge" ? options.strategy : undefined;
		const message = action === "merge" ? options.message : undefined;
		const force = action === "drop" && options.force === true;
		const isMemberActive = (member: string): boolean => {
			const st = this.tracker.get(member)?.state;
			if (st === "running" || st === "waiting" || st === "stuck") return true;
			for (const job of this.pending.values()) {
				if (job.target === member) return true;
			}
			return readTasks(this.paths).some((t) => t.target === member);
		};
		return this.worktrees.settleWorktree(
			taskId,
			action,
			() =>
				action === "merge"
					? this.mergeWorktree(taskId, {
							...(targetDir ? { targetDir } : {}),
							...(strategy ? { strategy } : {}),
							...(message ? { message } : {}),
						})
					: this.discardWorktree(taskId, { force }),
			{
				...(force ? { force } : {}),
				...(targetDir ? { targetDir } : {}),
				...(strategy ? { strategy } : {}),
				...(this.mainWriterMember ? { mainWriter: this.mainWriterMember } : {}),
				...(options.requester ? { requester: options.requester } : {}),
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
	}

	inspectWorktree(taskId: string): { ok: boolean; message: string; messageZh?: string; diff?: string } {
		return this.worktrees.inspectWorktree(taskId);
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
			const hist = readTaskHistory(this.paths).find((item) => item.taskId === taskId);
			if (hist) {
				const title = deriveTaskTitle(hist.title, hist.text);
				if (title) {
					return /^(?:feat|fix|refactor|docs|test|chore|perf|ci|build)\b/i.test(title)
						? `${title} (${taskId})`
						: `steward: ${title} (${taskId})`;
				}
			}
		} catch {
			// 历史读取失败时回退底层默认提交信息。
		}
		return undefined;
	}

	mergeWorktree(
		taskId: string,
		options?: { targetDir?: string; strategy?: WorktreeMergeStrategy; message?: string },
	): { ok: boolean; message: string; messageZh?: string } {
		const record = this.worktrees.worktreeOf(taskId);
		if (!record) return { ok: false, message: `Task ${taskId} has no isolated checkout` };
		// 目标判定必须与实际合并同源：旧记录 `parentPath` 指向根别名（重复分隔符、软链）时仍是根目标，
		// 默认提交名与 map.md 刷新不得被跳过；嵌套 squash 也在任何 git/目录变更前就拒绝。
		const resolved = resolveMergeTarget(record, {
			...(options?.targetDir ? { targetDir: options.targetDir } : {}),
			...(options?.strategy ? { strategy: options.strategy } : {}),
		});
		if (!resolved.ok) return { ok: false, message: resolved.reason };
		const mergesIntoRoot = !resolved.plan.isNested;
		const resolvedMessage =
			options?.message?.trim() || (mergesIntoRoot ? this.defaultMergeCommitMessage(taskId, record) : undefined);
		const result = this.worktrees.mergeWorktree(taskId, {
			mainWriter: this.mainWriterMember,
			...(options?.targetDir ? { targetDir: options.targetDir } : {}),
			...(options?.strategy ? { strategy: options.strategy } : {}),
			...(resolvedMessage ? { message: resolvedMessage } : {}),
		});
		if (result.ok) {
			try {
				markFactMerged(this.paths, taskId);
			} catch {
				// ignore
			}
			// 合并目标可能是根仓，也可能是嵌套部门工作树：按实际合入目录刷新地图，
			// 避免只刷根仓时部门主分支的新文件永远进不了规划师骨架。
			try {
				writeRepoSkeleton(this.paths, resolved.plan.targetDir);
			} catch {
				// ignore
			}
		}
		return result;
	}

	discardWorktree(taskId: string, options?: { force?: boolean }): { ok: boolean; message: string; messageZh?: string } {
		const result = this.worktrees.discardWorktree(taskId, options);
		if (result.ok) {
			try {
				removeFact(this.paths, taskId);
			} catch {
				// ignore
			}
		}
		return result;
	}

	discardAllWorktrees(options?: { force?: boolean }): { ok: boolean; dropped: number; failed: string[]; message: string } {
		const result = this.worktrees.discardAllWorktrees(options);
		for (const taskId of result.droppedIds) {
			try {
				removeFact(this.paths, taskId);
			} catch {
				// ignore
			}
		}
		return { ok: result.ok, dropped: result.dropped, failed: result.failed, message: result.message };
	}

	async settleAllWorktrees(
		options?: { force?: boolean },
	): Promise<{ ok: boolean; dropped: number; failed: string[]; message: string; messageZh?: string }> {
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
		const result = this.worktrees.pruneWorktrees(options);
		if (!result.dryRun) {
			for (const taskId of result.prunedIds) {
				try {
					removeFact(this.paths, taskId);
				} catch {
					// ignore
				}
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

	writeNotes(name: string, content: string): string {
		this.reload();
		if (!hasVisibleText(content)) throw new Error("note content cannot be empty");
		const resolved = locate(this.team, name)?.name ?? name;
		assertSafeName(resolved, "member name");
		const path = notesFile(this.paths, resolved);
		// 原子写 + 路径锁：与 appendBoundedNote 共用同一把锁，避免读改写路径把这份整份覆盖冲掉。
		withPathLock({ locks: this.paths.locks }, notesLockName(path), () => writeNoteFile(path, content));
		void this.syncMemberContext(resolved, true).catch(() => {});
		this.emitViz({
			kind: "message",
			from: "boss",
			fromLabel: "boss",
			to: resolved,
			toLabel: this.codenameOf(resolved),
			messageKind: "note",
			summary: content,
		});
		return path;
	}

	/** 追加交接笔记（带署名与时间戳），与 `writeNotes` 共用同一把路径锁，避免并发覆盖。 */
	appendNotes(name: string, text: string, authorLabel = "boss"): string {
		this.reload();
		if (!hasVisibleText(text)) throw new Error("note content cannot be empty");
		const resolved = locate(this.team, name)?.name ?? name;
		assertSafeName(resolved, "member name");
		const path = notesFile(this.paths, resolved);
		appendBoundedNote(
			path,
			`${text}\n\n—— ${authorLabel} · ${new Date().toISOString()}`,
			undefined,
			this.paths.locks,
		);
		void this.syncMemberContext(resolved, true).catch(() => {});
		this.emitViz({
			kind: "message",
			from: authorLabel === "boss" ? "boss" : authorLabel,
			fromLabel: authorLabel,
			to: resolved,
			toLabel: this.codenameOf(resolved),
			messageKind: "note",
			summary: text,
		});
		return path;
	}

	/**
	 * 读取交接笔记（可选上下文）。文件缺失或读盘失败（权限、损坏、被目录占位）都返回 `undefined`：
	 * 笔记只是可选提示，绝不能因为一次读失败就拖垮状态块生成与派活；下一次刷新重新读，文件修好后自然恢复。
	 */
	readNotes(name: string): string | undefined {
		const path = notesFile(this.paths, name);
		if (!existsSync(path)) return undefined;
		try {
			return readFileSync(path, "utf8");
		} catch {
			return undefined;
		}
	}

	// ---- 用量与指标 ----

	/** 解析成员当前实际生效的模型与思考强度（成员专属 → 角色/部长层级 → boss 当前默认）。 */
	resolvedModelOf(member: Member): { model?: string; thinkingLevel?: ThinkingLevel } {
		return resolveMemberModelConfig(member, this.config, this.defaultModel, this.team);
	}

	/** 累加两份 token 用量。 */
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
			// 同一成员会话文件是追加式 JSONL，getSessionStats() 单调递增；收到更小的乱序旧事件直接忽略。
			if (incoming.total < watermark.usage.total) return undefined;
			const delta = usageDelta(watermark.usage, incoming);
			const costDelta = Math.max(0, incomingCost - watermark.cost);
			if (delta.total <= 0 && costDelta <= 0 && entry.usageWatermark) return undefined;

			prevSnapshot = { usage: prevTotal, cost: prevCost };
			entry.usage = StewardRuntime.sumUsage(prevTotal, delta);
			entry.cost = prevCost + costDelta;
			entry.usageWatermark = { usage: incoming, cost: incomingCost };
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
				// 兜底：经崩溃恢复/直聊/非标准唤醒产生首笔用量时，若记账器尚无活跃桶但账本存在活跃工单，先按本轮前水位线补建分摊桶。
				if (prevSnapshot) {
					this.tasks.ensureActiveUsageBuckets(member, activeGen, prevSnapshot, { onlyIfEmpty: true });
				}
				this.usageTracker.observeUsage(member, activeGen, currentSnapshot);
			}
			this.options.onChange?.();
		}
	}

	/** 读取已持久化的前台 boss 累计活跃时长与最近时间戳。 */
	bossTiming(): { totalActiveMs: number; lastEventAt?: number } {
		this.reload();
		return {
			totalActiveMs: this.team.bossActiveMs ?? 0,
			...(this.team.bossLastEventAt ? { lastEventAt: this.team.bossLastEventAt } : {}),
		};
	}

	/** 持久化成员累计活跃时长到 team.json（单调不减 + 校验 generation 防旧代污染同名新代）。 */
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
			// 旁路统计落盘失败（含短锁忙）不影响主流程，下一次片段结算会自动追平单调最大值。
		}
	}

	/** 持久化前台 boss 累计活跃时长与最近时间戳到 team.json。 */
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
			// 旁路统计落盘失败不影响主流程。
		}
	}

	/**
	 * 同步并持久化前台 boss 累计用量与费用（跨 reload / pause / 新会话持续累计，不重复计数）。
	 * 无变化时直接返回内存快照，避免渲染循环触发多余磁盘写。
	 *
	 * 身份缺失（`sessionId` 不可用）时不落持久水位线，只回退展示；
	 * 短暂争用状态锁也不算记账失败，下一轮同步会补上这段增量。
	 */
	syncBossUsage(
		sessionId: string | undefined,
		sessionStats: { usage: MemberUsage; cost: number } | undefined,
	): { usage: MemberUsage; cost: number } | undefined {
		this.reload();
		if (!sessionId) {
			// 缺 ID 的快照不能记到身份不明的水位线上：同一段用量会先在未识别水位线上计一次，
			// 真实 ID 出现后再按整段计入。这里只回退展示：已有累计就沿用，没有才展示当前快照（不写盘）。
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
				// 兼容旧 team.json：旧版只保留最近一个会话的水位线，先并进会话表。
				const legacy = team.bossSession;
				if (legacy && !sessions[legacy.id]) sessions[legacy.id] = legacy;
				const wm = sessions[sessionKey];

				// 已有水位线（含回访的旧会话）只补增量；新会话才整段计入。
				const delta = wm ? usageDelta(wm.usage, incoming) : incoming;
				const costDelta = wm ? Math.max(0, incomingCost - wm.cost) : incomingCost;
				const nextUsage = StewardRuntime.sumUsage(prevTotal, delta);
				const nextCost = prevCost + costDelta;
				// 水位线逐项取最大值：会话统计回退或重载时不会重复累计，也不会因回退后再增长而重复补。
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
			// 另一个 Steward 进程正占着状态锁：这一轮不落盘也不当成功，水位线不动；
			// 下一轮拿到锁时会按旧水位线把这段增量补上，视图先沿用已提交的总量。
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
				return {
					who: `${member.codename}(${member.name})`,
					name: member.name,
					role: member.role,
					tokens: usage.total,
					cost,
					usage,
					...(model ? { model } : {}),
				};
			})
			.sort((a, b) => b.cost - a.cost);
	}

	taskMetrics(): TaskMetricRecord[] {
		return readTaskMetrics(this.paths);
	}

	usageOf(member: string): { usage: MemberUsage; cost: MemberCost } {
		const entry = this.team.members[member];
		return {
			usage: { ...ZERO_USAGE, ...(entry?.usage ?? {}) },
			cost: entry?.cost ?? ZERO_COST,
		};
	}

	// ---- 草案门禁、焦点切换、黑板与 UI 快照 ----

	allowsReadOnlyCommand(command: string): boolean {
		return isReadOnlyCommand(command);
	}

	shellGate(command: string | undefined, sandbox = sandboxAvailable(this.cwd)): { allow: boolean; argv?: string[] } {
		if (!command?.trim()) return { allow: false };
		if (sandbox) {
			const argv = sandboxCommand(command, this.cwd);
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
		// boss 直接写盘不经过任务契约变更；立刻重刷骨架，避免 map 停在上一份快照。
		this.refreshRepoMap();
	}

	/** 按当前项目根重刷仓库骨架；供 boss 直写后的 tool_result 钩子与测试调用。 */
	refreshRepoMap(): void {
		try {
			writeRepoSkeleton(this.paths);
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
				fromLabel: "你",
				to: target,
				toLabel: this.codenameOf(target),
				messageKind: "user",
				taskId,
				summary: text,
			});
			await this.pool.insert(target, messageFrom("user", text), undefined, "steer");
			return { taskId, target, reply: "", reportPath: reportFile(this.paths, taskId) };
		}
		return this.talk(target, text, false, undefined, "user");
	}

	get focus(): string | undefined {
		return this.target;
	}

	focusOn(name: string | undefined): { ok: true; who: string } | { ok: false; message: string } {
		const want = name?.trim();
		if (!want || want === "boss") {
			this.target = undefined;
			this.options.onChange?.();
			return { ok: true, who: "boss" };
		}
		this.reload();
		const result = this.memberTarget(want, "switch");
		if ("message" in result) return { ok: false, message: result.message };
		this.target = result.member.name;
		this.options.onChange?.();
		return { ok: true, who: result.member.codename };
	}

	private memberTarget(want: string, command: "switch" | "stop" | "compact"): { member: Member } | { message: string } {
		const byName = this.team.members[want];
		if (byName) return { member: byName };
		const byCodename = Object.values(this.team.members).filter((member) => member.codename === want);
		if (byCodename.length > 1) {
			const names = byCodename.map((member) => member.name).join(", ");
			return { message: `Codename "${want}" is used by ${byCodename.length} member(s) (${names}); please use the internal name, e.g. /steward ${command} ${byCodename[0]?.name}` };
		}
		const [member] = byCodename;
		if (member) return { member };
		const known = Object.keys(this.team.members).join(", ") || "(none)";
		return { message: `No such member: ${want} (existing: ${known})` };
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
		return 'The team is still empty: create a task with create_task({ target: "boss", goal: "..." }), then submit the first batch of hires via hire; edit files or dispatch work to members only after the user approves them.';
	}

	blockedFromEditing(): string | undefined {
		const reason = this.firstBatchBlock();
		if (!reason) return undefined;
		return `${reason}\n\nAlso **do not edit files** this turn. ${READ_ONLY_HINT}`;
	}

	/** 从会话分支条目恢复 Boss 根任务的个人执行计划快照（支持 `/tree` 回滚）。 */
	restoreBossBranchPlan(entry: { taskId?: string; task?: string; bossPlan?: TaskPlanSnapshot | null } | undefined): void {
		if (!entry) return;
		if (entry.task !== undefined) {
			this.planState.task = entry.task;
		}
		if (entry.taskId && entry.bossPlan !== undefined) {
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
						markDirty();
					}
				});
			}
		}
		this.options.onChange?.();
	}

	/**
	 * `[TASKS] Current` 指向的那条根任务：账本顺序里第一条 active，没有 active 时退到第一条未结单。
	 *
	 * 界面游标、`currentTask` 标题、TUI 主计划、`plan` 省略 taskId 时的落点都从这里取 —— 各自另行挑选
	 * 就会出现「Current 是 A，步骤树却是 B 的」这种同屏各说各话。
	 */
	private bossCurrentRecord(): AssignedTaskRecord | undefined {
		this.tasks.reloadAssignedTasks();
		const own = this.assignedTasksOf("boss");
		return own.find((r) => r.state === "active") ?? own[0];
	}

	get currentTask(): string | undefined {
		const bossActive = this.bossCurrentRecord();
		return (bossActive ? extractTaskGoal(bossActive.text) : undefined) ?? this.planState.task;
	}

	/** 返回 Boss 当前主根任务的执行计划快照（供状态条与视图读取）；只认 Current，不借用其他根单的步骤。 */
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
		const bossTasks: MemberTaskEntry[] = this.assignedTasksOf("boss").map((rec) => ({
			taskId: rec.taskId,
			assigner: rec.assigner,
			assignerLabel: rec.assignerLabel,
			...(rec.title ? { title: rec.title } : {}),
			text: rec.text,
			state: rec.state,
			...(rec.taskFile ? { taskFile: rec.taskFile } : {}),
			...(rec.plan ? { plan: rec.plan } : {}),
		}));
		return this.planState.buildState({
			team: this.team,
			statuses: this.tracker.all(),
			paths: this.paths,
			board: this.readBoard(),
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
		// 仅同步受根看板影响的成员（boss 直属成员 + 一级部门成员）；二级及以上子部门不直看根看板。
		for (const member of Object.values(this.team.members)) {
			const dept = departmentOf(member);
			if (!dept || !parentOf(this.team, dept)) {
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
		// 仅同步本部门成员（本级正文，scope 生效）与直属子部门成员（上级大纲，lazyScope 搭便车）。
		for (const member of Object.values(this.team.members)) {
			const dept = departmentOf(member);
			if (dept === department || (dept && parentOf(this.team, dept) === department)) {
				void this.syncMemberContext(member.name, false).catch(() => {});
			}
		}
		this.options.onChange?.();
		return path;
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
	 * 返回当前全部未结单的在途/待验收任务明细（持久化于 `tasks.json`，支持跨重启查看）。
	 * 视图构建可传入本帧已读出的工作树分支映射，避免同一帧再次扫描工作树索引；
	 * 不传时仍自行读取，保留其它调用方的现行为。
	 */
	inFlightTasks(worktreeBranches?: ReadonlyMap<string, string>): InFlightTaskRecord[] {
		this.tasks.reloadAssignedTasks();
		const worktreeMap = worktreeBranches ?? new Map(this.worktreeList().map((rec) => [rec.taskId, rec.branch]));
		const resolveAssignerLabel = (assigner: string, fallback?: string): string => {
			if (assigner === "boss") return "boss";
			if (assigner === "user") return "用户";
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
			const startedAt = job?.started?.at ?? rec.run?.started?.at;
			out.push({
				taskId,
				assigner,
				assignerLabel: resolveAssignerLabel(assigner, rec.assignerLabel),
				target: rec.target,
				targetLabel,
				department: this.team.members[rec.target]?.department ?? rec.assignerDepartment ?? "",
				state: rec.state,
				...(rec.title ? { title: rec.title } : {}),
				...(rec.parentTaskId ? { parentTaskId: rec.parentTaskId } : {}),
				...(rec.rootTaskId ? { rootTaskId: rec.rootTaskId } : {}),
				text: rec.text,
				createdAt: rec.createdAt,
				...(startedAt !== undefined ? { startedAt } : {}),
				...(worktreeBranch ? { worktreeBranch } : {}),
				...(rec.reportPath ? { reportPath: rec.reportPath } : {}),
				...(rec.reportedDone ? { reportedDone: true } : {}),
				...(rec.lastReportText ? { lastReportText: rec.lastReportText } : {}),
				...(rec.plan ? { plan: rec.plan } : {}),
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

	/** 返回已持久化到本地的回合级 Token 追踪记录（默认合并轮转备份，旧 → 新顺序）。 */
	tokenTraces(limit?: number): TokenTraceRecord[] {
		return readTokenTrace(this.paths, limit !== undefined ? { limit } : {});
	}

	/** 返回已持久化到本地的已结单/停止任务历史（最新在前）。 */
	taskHistory(limit = 200): TaskHistoryRecord[] {
		return readTaskHistory(this.paths, limit).reverse();
	}

	/** 计算每个处于 waiting 状态的角色正在等待的目标成员名列表（供可视化视图弱提示与等待连线使用）。 */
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

	/** 等待检测和视图共用等待目标。显式 wait(all) 有余项时，范围外的工单和对话对象都不参与。 */
	private waitTargetsOf(owner: string): string[] {
		const targets = new Set<string>();
		const barrier = this.waitBarriers.get(owner);
		if (barrier && barrier.remaining.size > 0) {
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
			// 可视化回调异常不得干扰主任务流程。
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
			};
		});
	}
}

export { rolePrompt, upOf } from "../prompts/roles.js";
export { renderReport, withBoard, withNotes } from "./report.js";
