import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { randomBytes } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";
import { stewardPaths, sessionFile, reportFile, notesFile, assertSafeName, type StewardPaths } from "../project/paths.js";
import { appendCrashLog } from "../project/crash-log.js";
import { loadConfig } from "../project/config.js";
import { withStateLock } from "../project/lock.js";
import {
	ensureDirs,
	loadTeam,
	saveTeam,
	hireMembers,
	fireMembers,
	addRecall,
	dissolveDepartment,
	reviveDepartment,
	expireRecalls,
	RECALL_WINDOW_MS,
	recallsOf,
	restoreMember,
	validateHireMembers,
	readBoard,
	writeBoard,
	writeJsonAtomic,
} from "../team/team.js";
import { RackPool, type TaskOutcome } from "../rack/host.js";
import { resolveMemberModelConfig } from "../rack/model-spec.js";
import { applyHire, authorize, locate } from "../team/authz.js";
import {
	alignDepartments,
	appointManager,
	checkDepartments,
	createDepartment as createDepartmentEntry,
	departmentLabel,
	membersOf,
	migrateDirect,
	vacancies,
} from "../team/department.js";
import { rolePrompt, upOf, writeMemberPersona } from "../prompts/roles.js";
import { findFileOverlaps, formatTaskBrief, type TaskBrief } from "./brief.js";
import { buildSharedFact, clearFacts, formatFacts, markFactMerged, readFacts, recordFact, removeFact } from "./facts.js";
import {
	buildMemberState,
	MEMBER_TASK_MAX_CHARS,
	type MemberTaskEntry,
	type StewardState,
	type TaskLifecycleState,
} from "./inject.js";
import { appendTaskMetric, formatDuration, readTaskMetrics, usageDelta, type CostReportRow, type TaskMetricRecord } from "./metrics.js";
import type { DraftPhase, PlanDraft } from "./plan.js";
import { PlanState } from "./plan-state.js";
import type { VizEvent } from "../tui/view/types.js";
import { writeRepoSkeleton } from "./repo-map.js";
import {
	appendBoundedNote,
	makeTaskId,
	renderReport,
	summarizeReceipt,
	type SnapshotMemory,
} from "./report.js";
import { StatusTracker } from "./status.js";
import { lockTaskSession, readTasks, updateTasks, type PendingTask, type StoredTask, type TaskStart } from "./task-journal.js";
import {
	type ArchiveFile,
	type ArchiveTask,
	readReportDigest,
	writeArchive,
	writeDepartmentArchive,
} from "./suspend.js";
import {
	acknowledgeHandover,
	backlog as handoverBacklog,
	departmentOfVacated,
	loadHandover,
	push as pushHandover,
	readHandover,
	renderHandover,
	vacate as vacateDepartment,
	type HandoverItem,
} from "./handover.js";
import { READ_ONLY_HINT, isReadOnlyCommand, sandboxAvailable, sandboxCommand } from "./readonly.js";
import { resolveWaitMode, WaitBarrierManager, type WaitRequest } from "./wait-barrier.js";
import {
	diffWorkingTreeSnapshot,
	listChangedFiles,
	snapshotWorkingTree,
	type WorkingTreeSnapshot,
	type WorktreeRecord,
} from "./worktree.js";
import { WorktreeCoordinator } from "./worktree-coordinator.js";
import { evaluateHire, type ApprovalRecord } from "../team/hire.js";
import {
	firstBatchNotice,
	isEmptyTeam,
	reconcileApproval,
	saveApproval,
	type HireApplicant,
	type HireRequest,
	type HireRequestMember,
} from "../team/approval.js";
import {
	ZERO_COST,
	ZERO_USAGE,
	isStaffRole,
	type BossDelivery,
	type Member,
	type MemberCost,
	type MemberStatus,
	type MemberUsage,
	type Role,
	type StewardConfig,
	type Team,
	type ThinkingLevel,
} from "../team/types.js";
import type { MemberContextBlock, RackEvent } from "../rack/rack-protocol.js";

type ReportEvent = Extract<RackEvent, { kind: "report" }>;
type UsageEvent = Extract<RackEvent, { kind: "usage" }>;
type DelegateEvent = Extract<RackEvent, { kind: "delegate" }>;
type TalkEvent = Extract<RackEvent, { kind: "talk" }>;
type FinishTaskEvent = Extract<RackEvent, { kind: "finish_task" }>;
type MemberIdentity = Pick<Member, "name" | "generation">;

export interface AssignedTaskRecord {
	taskId: string;
	target: string;
	assigner: string;
	assignerLabel: string;
	assignerDepartment?: string;
	assignerGeneration?: number;
	text: string;
	taskFile?: string;
	state: TaskLifecycleState;
	worktreeBranch?: string;
	reportPath: string;
	lastReportText?: string;
	reportedDone?: boolean;
	createdAt: number;
}

export type FinishTaskResult =
	| { ok: true; taskId: string; target: string; codename: string; outcome: "done" | "cancelled"; reportPath?: string; message: string }
	| { ok: false; message: string };

export type SendTalkResult =
	| { ok: true; target: string; codename: string; message: string }
	| { ok: false; message: string };

/** 一次 hire 请求里的一个人。 */
export interface HireInput {
	name: string;
	codename?: string;
	role?: Role;
	department?: string;
	persona?: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
}

export interface TalkResult {
	taskId: string;
	target: string;
	/** 保留旧调用兼容。结果稍后以 `[reply from …]` 的形式回给派活人。 */
	reply: string;
	reportPath: string;
	/** 派活时检测到的非阻断提醒（例如文件边界与其它在途写任务重叠）。 */
	warnings?: string[];
}

export type { PendingTask } from "./task-journal.js";

type QueuedTask = PendingTask & Pick<StoredTask, "sender" | "generation" | "acceptedAt" | "started"> & {
	cancellation: AbortController;
	resuming?: boolean;
	/** 隔离任务返工时注入的对话正文（替代「新增任务」触发句）。 */
	reworkPrompt?: string;
	/** 隔离任务返工时复用的既有 worktree 记录。 */
	reworkWorktree?: WorktreeRecord;
};

export type ReloadTask = Omit<QueuedTask, "cancellation"> & { taskId: string };

export function messageFrom(sender: string, text: string): string {
	return `[from ${sender}]\n${text}`;
}

/** 取文件的轻量元数据签名（inode + mtime + size）；writeJsonAtomic 每次换新 inode，跨进程即时感知变更。 */
function fileStatKey(path: string): string {
	try {
		const stat = statSync(path);
		return `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
	} catch {
		return "missing";
	}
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
	// 只认花名册里自己的键：`team.members["constructor"]` 拿到的是原型函数，
	// 当成「派活人还在岗」就会把回执路由到一个不存在的会话，用户那边什么都收不到。
	if (!Object.hasOwn(team.members, assigner)) return "boss";
	const member = team.members[assigner];
	if (!member || member.role === "boss") return "boss";
	return assigner;
}

export interface StewardRuntimeOptions {
	cwd: string;
	/** 持久化的前台 Pi 会话。一次性会话的任务只在进程内保留。 */
	sessionId?: string;
	/** 审批申请写盘后调用。undefined 表示暂不处理。 */
	requestHireApproval?: (request: HireRequest, signal: AbortSignal) => Promise<boolean | undefined>;
	/** 把一条消息塞回前台会话（boss 收到 worker 的回复）；第二参是投递方式。 */
	deliverToBoss: (text: string, delivery?: BossDelivery) => void;
	/** 状态或团队发生变化时的钩子，用于刷面板。 */
	onChange?: () => void;
	/** 可选：可视化事件回调（消息路由、成员活跃度与入职/暂离动画），runtime 不碰 UI。 */
	onViz?: (event: VizEvent) => void;
	/** 非阻断运行时告警（例如成员模型配置回退到默认模型）。 */
	onWarning?: (message: string) => void;
	/** 前台 boss 当前使用的模型与思考强度：未单独配置模型/思考的成员默认跟随此值。 */
	defaultModel?: { model?: string; thinkingLevel?: ThinkingLevel };
}

/**
 * steward 的运行时：把配置、花名册、rack 池、状态跟踪串起来。
 *
 * 这里不碰任何 UI，UI 通过回调注入，方便单独测试。
 */
export class StewardRuntime {
	readonly paths: StewardPaths;
	/** 这个运行时绑定的项目根：换目录要重建，否则会写进上一个项目的团队。 */
	readonly cwd: string;
	readonly config: StewardConfig;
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
	/** 所有尚未被上级 `finish_task` 结单的任务账本（驱动成员 `[STEWARD ACTIVE]` 的 `[TASKS]` 块）。 */
	private assignedTasks = new Map<string, AssignedTaskRecord>();
	/** 前台 boss 当前状态（供成员 `[TEAM]` 首行展示）。 */
	private bossLiveState = "idle";
	private releaseTaskSession: (() => void) | undefined;
	private stoppingMembers = new Set<string>();
	private sendingHandovers = new Map<string, Promise<number>>();
	private stopped = false;
	private readonly worktrees: WorktreeCoordinator;
	private readonly planState: PlanState;
	private readonly waitBarriers = new WaitBarrierManager();
	private readonly memberSnapshots = new Map<string, SnapshotMemory>();
	private teamStatKey: string | undefined;
	private approvalStatKey: string | undefined;
	private defaultModel: { model?: string; thinkingLevel?: ThinkingLevel } | undefined;
	private dispatchBatch: Promise<void> | undefined;
	/** 单独在 Git 主目录开工的写者收工后，才能启动其他写者。 */
	private mainWriter: Promise<void> | undefined;
	/** 包含排队及正在收尾的任务，用于等待清理。 */
	private draining = new Set<Promise<void>>();
	private taskQueues = new Map<string, Promise<void>>();
	/** 已关闸：clear 点了确认之后不再接新派活（M2）。 */
	private closing = false;
	/**
	 * 当前对话对象：undefined = boss（默认），成员 name = 直接跟这个人说。
	 *
	 * `/steward switch <name>` 只换「输入给谁」，不改团队与任务；boss 仍然在后台
	 * 收报告。这样用户可以跳过 boss 直接指挥某个人（调试、追问细节）。
	 */
	private target: string | undefined;

	private readonly options: StewardRuntimeOptions;

	constructor(options: StewardRuntimeOptions) {
		this.options = options;
		this.cwd = options.cwd;
		this.paths = stewardPaths(options.cwd);
		this.config = loadConfig(this.paths);
		this.defaultModel = options.defaultModel;
		ensureDirs(this.paths);
		this.team = loadTeam(this.paths);
		if (migrateDirect(this.team)) alignDepartments(this.team);
		this.teamStatKey = fileStatKey(this.paths.team);
		this.approval = reconcileApproval(this.paths);
		this.approvalStatKey = fileStatKey(this.paths.approval);
		this.loadAssignedTasks();
		this.pool = new RackPool({
			cwd: options.cwd,
			rackSize: this.config.rackSize,
			sessionsDir: this.paths.sessions,
			codemode: this.config.codemode,
		});
		this.worktrees = new WorktreeCoordinator(this.cwd, this.paths, this.pool);
		this.planState = new PlanState(this.paths, () => this.options.onChange?.());
		this.tracker = new StatusTracker(
			this.paths,
			this.config,
			() => this.options.onChange?.(),
			(status) => {
				try {
					this.notifyStuck(status);
				} catch (error) {
					appendCrashLog({
						source: "runtime-stuck-notify",
						cwd: this.cwd,
						members: [status.name],
						summary: `卡死提醒投递失败（${status.name}）：${(error as Error).message}`,
						error,
					});
					if (process.env.PI_STEWARD_DEBUG) console.error(`[steward] 卡死提醒投递失败（${status.name}）:`, (error as Error).message);
				}
			},
		);
	}

	/** 已经开工的写任务。排队的写任务从 pending 查。 */
	get writers(): Map<string, string> {
		return this.worktrees.writers;
	}

	/** 启动：给已有成员绑 session 文件、恢复状态、开始双时钟。 */
	start(): void {
		// 召回窗口按**实际时间**算：重启/隔天打开项目时，过期的暂离必须当场离职，
		// 否则用户会看到「明明说过期了，还能召回」。
		const expired = expireRecalls(this.team);
		if (expired.length > 0) {
			this.save();
			this.options.onChange?.();
		}
		for (const member of Object.values(this.team.members)) this.wire(member);
		this.broadcastMemberContexts(false);
		this.tracker.hydrate();
		this.tracker.start();
		this.pool.onMemberEvent((member, event) => {
			const generation = typeof event.generation === "number" ? event.generation : undefined;
			if (this.stopped || this.stoppingMembers.has(member)) return;
			if (
				event.kind === "delegate" ||
				event.kind === "note" ||
				event.kind === "report" ||
				event.kind === "talk" ||
				event.kind === "finish_task" ||
				event.kind === "wait_barrier" ||
				event.kind === "wait_timeout"
			) {
				const sender = this.reload().members[member];
				if (!sender || sender.name === "boss" || generation !== (sender.generation ?? 1)) return;
				const actor = { name: sender.name, generation };
				if (event.kind === "report") {
					this.deliverReport(sender, event);
				} else if (event.kind === "talk") {
					void this.handleMemberTalk(actor, event);
				} else if (event.kind === "finish_task") {
					void this.handleMemberFinishTask(actor, event);
				} else if (event.kind === "wait_barrier") {
					const armed = this.armWaitBarrier(sender.name, { tasks: event.tasks, mode: "all" });
					if (armed.skipped) {
						void this.replyToManager(actor, "等待的目标任务均已结束或当前无在途任务，请核对回执并继续。");
					}
				} else if (event.kind === "wait_timeout") {
					const released = this.releaseWaitBarrier(sender.name, "timeout", true);
					if (!released.delivered) {
						const suffix = released.remaining.length ? `（仍在途：${released.remaining.join("、")}）` : "";
						const progress = this.formatActiveProgress(sender.name);
						const wakeText = progress
							? `等待到期${suffix}，当前在途进度：\n${progress}\n请按需跟进或继续。`
							: `等待到期${suffix}，请检查当前进度并继续。`;
						this.emitViz({
							kind: "message",
							from: "system",
							to: sender.name,
							toLabel: sender.codename,
							messageKind: "system",
							summary: `等待到期${suffix}`,
						});
						void this.replyToManager(actor, wakeText);
					}
				} else if (event.kind === "delegate") {
					void this.handleDelegate(actor, event);
				} else {
					const verdict = authorize(this.team, { from: actor.name, action: "note", target: event.target });
					const target = verdict.ok ? locate(this.team, event.target) : undefined;
					let result = verdict.reason ?? "note refused";
					if (target) {
						try {
							appendBoundedNote(
								notesFile(this.paths, target.name),
								`${event.text}\n\n—— ${sender.codename} · ${new Date().toISOString()}`,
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
							result = `笔记已记下，会随下一次给 ${target.name} 的活带过去。`;
						} catch (error) {
							result = `笔记无法保存：${(error as Error).message}`;
						}
					}
					void this.replyToManager(actor, result);
				}
				return;
			}
			const active = this.team.members[member];
			if (!active || (generation !== undefined && generation !== (active.generation ?? 1))) return;
			if (event.kind === "request_start" && this.waitBarriers.has(member)) {
				this.releaseWaitBarrier(member, "interrupted", true);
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
			if (event.kind === "usage") {
				// 旁路统计：absorbUsage 落盘与 tracker 写 status 都在 stdout.data 同步链上，
				// 任何一步抛出都是前台 uncaughtException。失败只丢这一条统计。
				try {
					this.absorbUsage(member, event, generation);
					this.tracker.observe(member, event);
				} catch (error) {
					appendCrashLog({
						source: "runtime-usage",
						cwd: this.cwd,
						members: [member],
						summary: `usage 落盘失败（${member}）：${(error as Error)?.message ?? String(error)}`,
						error,
					});
					if (process.env.PI_STEWARD_DEBUG) console.error(`[steward] usage 丢弃（${member}）:`, (error as Error)?.message);
				}
				return;
			}
			if (event.kind === "text_delta" || event.kind === "tool_start" || event.kind === "tool_end") {
				this.emitViz({ kind: "member_activity", name: member });
			}
			this.tracker.observe(member, event);
		});
		// rack 崩了：先报死，再把没跑完的活重派（重派会唤醒已重拉的进程）。
		this.pool.onRackCrash((members) => this.handleRackCrash(members));
	
		// 成员被重拉回来：dead → idle，面板上看得到「先死再活」。
		this.pool.onMemberRecovered((member) => {
			this.tracker.markAlive(member);
			const department = this.team.members[member]?.department;
			if (department) void this.deliverHandover(department);
			this.options.onChange?.();
		});
		this.replayHandovers();
	}

	private cancelTasks(targets?: ReadonlySet<string>): number {
		let cancelled = 0;
		const cancelledIds = new Set<string>();
		for (const [taskId, task] of this.pending) {
			if (targets && !targets.has(task.target)) continue;
			this.pending.delete(taskId);
			this.concurrentTasks.delete(taskId);
			task.cancellation.abort();
			cancelledIds.add(taskId);
			cancelled += 1;
		}
		if (!this.stopped && !this.closing && cancelledIds.size > 0) {
			for (const entry of this.waitBarriers.notifyCancelled(cancelledIds)) {
				if (targets?.has(entry.owner)) continue;
				if (entry.owner === "boss") {
					this.deliverBossDirect(entry.text, false);
				} else {
					this.deliverMemberDirect(entry.owner, entry.text, { from: "steward" });
				}
			}
		}
		return cancelled;
	}

	private stopScheduling(): void {
		this.stopped = true;
		this.waitBarriers.clear();
		this.cancelTasks();
		this.approvalDialog?.abort();
		this.tracker.stop();
	}

	private releaseCheckoutLocks(): void {
		this.worktrees.releaseAllLocks();
	}

	stop(): void {
		void this.stopAndWait().catch(() => {});
	}

	/** 退出时保留未完成任务；等 rack 退出后再释放工作目录与会话锁。 */
	async stopAndWait(): Promise<void> {
		this.closing = true;
		this.stopScheduling();
		await this.pool.shutdownAndWait();
		this.releaseCheckoutLocks();
		this.releaseTaskSession?.();
		this.releaseTaskSession = undefined;
	}

	/** 是否已经进入停机流程（clear 已经点了确认）。 */
	get isClosing(): boolean {
		return this.closing;
	}

	/** 等当前在途任务收尾，供运行时探针和测试使用。 */
	async settlePending(timeoutMs = 30_000): Promise<{ settled: number; abandoned: string[] }> {
		const total = this.pending.size;
		if (this.draining.size > 0) {
			let timeout: ReturnType<typeof setTimeout> | undefined;
			const timer = new Promise<void>((resolve) => { timeout = setTimeout(resolve, timeoutMs); });
			try {
				await Promise.race([Promise.allSettled([...this.draining]), timer]);
			} finally {
				clearTimeout(timeout);
			}
		}
		return { settled: total - this.pending.size, abandoned: [...this.pending.keys()] };
	}

	/**
	 * 把花名册里的一条成员接到 pool 上：会话文件 + 角色 + 专属 prompt。
	 *
	 * 角色决定工具集（SDK 层 allowlist），直属上级决定 report 默认投给谁；
	 * 两者都随会话记住，进程被重拉后照原样重建。
	 */
	/** 更新前台 boss 当前模型与思考强度，未单独配置模型的成员下次派活前自动同步切换。 */
	setDefaultModel(next: { model?: string; thinkingLevel?: ThinkingLevel } | undefined): void {
		const model = next?.model?.trim() || undefined;
		const thinkingLevel = next?.thinkingLevel;
		if (this.defaultModel?.model === model && this.defaultModel?.thinkingLevel === thinkingLevel) return;
		this.defaultModel = model || thinkingLevel ? { ...(model ? { model } : {}), ...(thinkingLevel ? { thinkingLevel } : {}) } : undefined;
		for (const member of Object.values(this.team.members)) this.wire(member);
	}

	private wire(member: Member): void {
		const modelConfig = resolveMemberModelConfig(member, this.config, this.defaultModel);
		this.pool.bindGeneration(member.name, member.generation);
		this.pool.bindSession(member.name, member.sessionFile);
		this.pool.bindRole(member.name, member.role, rolePrompt(this.team, member, this.paths), {
			codename: member.codename,
			up: upOf(this.team, member),
			department: member.department ?? "",
			...modelConfig,
		});
	}

	/**
	 * 重新把某人的身份接到会话上（角色 / 上级 / 部门 / 首行归属）。
	 *
	 * 什么时候需要显式调：`wire()` 只在启动、入册、召回时跑；建部、补任这类
	 * 「人还在，但角色和归属变了」的动作不改会话就等于只改了一张纸。
	 */
	private async rebind(name: string): Promise<string> {
		const member = this.team.members[name];
		if (!member) return "";
		this.wire(member);
		try {
			await this.pool.rebindRole(name);
			return "";
		} catch (error) {
			return `${member.codename} 的会话将于下次连接时重绑（${(error as Error).message}）。`;
		}
	}

	/** 重新读花名册与审批状态；按文件 stat 签名缓存，未变化时跳过重复读盘与 JSON 解析。 */
	reload(force = false): Team {
		const teamKey = fileStatKey(this.paths.team);
		const approvalKey = fileStatKey(this.paths.approval);
		const teamChanged = force || teamKey !== this.teamStatKey;
		const approvalChanged = force || teamChanged || approvalKey !== this.approvalStatKey;
		if (teamChanged) {
			this.team = loadTeam(this.paths);
			// 老数据里人人都挂在一个叫 general 的兜底部门上：现在空串才是「直属 boss」，迁移一次。
			if (migrateDirect(this.team)) alignDepartments(this.team);
			this.teamStatKey = teamKey;
		}
		if (approvalChanged) {
			// 审批申请可能被别的实例或上一轮进程写过，仅在任一状态文件变化时复核。
			this.approval = reconcileApproval(this.paths);
			this.approvalStatKey = fileStatKey(this.paths.approval);
		}
		return this.team;
	}

	private save(): void {
		saveTeam(this.paths, this.team, { requireCurrent: true });
		this.teamStatKey = fileStatKey(this.paths.team);
	}

	/**
	 * 建部：boss 指定部门名和部长（唯 boss 才能做，manager 无权凭空造部门扩权）。
	 *
	 * 部长必须是已在岗的成员：建部就要有人负责，否则部门是块没人认领的招牌。
	 */
	async createDepartment(name: string, manager: string): Promise<{ ok: boolean; message: string; department?: string }> {
		this.reload();
		try {
			const dept = createDepartmentEntry(this.team, this.paths, { name, manager });
			this.save();
			// 建部就是任命：这个人现在必须按 manager 的身份干活 —— 重绑一次会话身份
			// （角色决定工具集、上级决定 report 往哪投、首行写部门归属）。
			// 只改 team.json 不改会话，用户会得到一个「叫部长、却没有派活权限」的人。
			const warning = await this.rebind(dept.manager);
			this.options.onChange?.();
			return { ok: true, message: `已建部门「${dept.name}」，部长 ${this.codenameOf(dept.manager)}(${dept.manager})。${warning}`, department: dept.name };
		} catch (error) {
			return { ok: false, message: (error as Error).message };
		}
	}

	/** 补任部长（原部长离任后由 boss 指定）。 */
	async appointManager(department: string, manager: string): Promise<{ ok: boolean; message: string }> {
		this.reload();
		try {
			const { dept, previous } = appointManager(this.team, this.paths, department, manager);
			this.save();
			const warnings = await Promise.all([dept.manager, previous].filter((name): name is string => Boolean(name)).map((name) => this.rebind(name)));
			const delivered = warnings[0] ? 0 : await this.deliverHandover(dept.name);
			const summary = this.handoverSummary(dept.name, delivered);
			this.options.onChange?.();
			return { ok: true, message: `「${dept.name}」的部长已换成 ${this.codenameOf(dept.manager)}(${dept.manager})。${warnings.join("")}${summary}` };
		} catch (error) {
			return { ok: false, message: (error as Error).message };
		}
	}

	private handoverSummary(department: string, delivered: number): string {
		const remaining = readHandover(this.paths, department).length;
		return `${delivered ? `已交接 ${delivered} 条。` : ""}${remaining ? `仍有 ${remaining} 条待交接。` : ""}`;
	}

	private handoverManager(department: string): Member | undefined {
		const team = this.reload();
		const name = team.departments.find((dept) => dept.name === department)?.manager;
		return name && !this.stoppingMembers.has(name) ? team.members[name] : undefined;
	}

	private replayHandovers(): void {
		let entries: ReturnType<StewardRuntime["handoverBacklog"]>;
		try {
			entries = this.handoverBacklog();
		} catch (error) {
			this.options.onWarning?.(`交接簿无法读取，已保留原文件：${(error as Error).message}`);
			return;
		}
		for (const { department, count } of entries) {
			if (count > 0) void this.deliverHandover(department);
		}
	}

	private deliverHandover(department: string): Promise<number> {
		const current = this.sendingHandovers.get(department);
		if (current) return current;
		const deliver = async () => {
			let delivered = 0;
			while (!this.stopped && !this.closing) {
				let item: HandoverItem | undefined;
				try {
					[item] = readHandover(this.paths, department);
				} catch (error) {
					this.options.onWarning?.(`交接簿无法读取，已保留原文件：${(error as Error).message}`);
					break;
				}
				if (!item) break;
				const manager = this.handoverManager(department);
				if (!manager) break;
				try {
					if (this.hasPausedTask(manager.name)) break;
					await this.pool.insert(manager.name, renderHandover(item), `${department}:${item.id}`);
					const stillCurrent = this.handoverManager(department);
					if (this.stopped || this.closing) break;
					if (stillCurrent?.name !== manager.name || stillCurrent.generation !== manager.generation) continue;
					// 锁被别的实例占着时消息还在盘上，不能先把它当成投递完成。
					if (!acknowledgeHandover(this.paths, department, item.id)) break;
					this.emitViz({
						kind: "message",
						from: `dept:${department}`,
						fromLabel: `${department}收件箱`,
						to: manager.name,
						toLabel: manager.codename,
						messageKind: "handover",
						taskId: item.taskId,
						department,
						summary: item.text,
					});
					delivered += 1;
				} catch {
					break;
				}
			}
			if (delivered) this.options.onChange?.();
			return delivered;
		};
		const running = Promise.resolve().then(deliver).finally(() => this.sendingHandovers.delete(department));
		this.sendingHandovers.set(department, running);
		return running;
	}

	/** 部门里还压着多少条待交接（面板与注入块用）。 */
	handoverBacklog(): Array<{ department: string; count: number; vacated: string[] }> {
		return handoverBacklog(this.paths).filter((entry) =>
			entry.count > 0 || this.team.departments.some((dept) => dept.name === entry.department && !dept.manager),
		);
	}

	/** 部门一行的摘要（面板与 `/steward status` 用）。 */
	departmentLines(): Array<{ name: string; manager: string; members: string[]; vacancy: boolean }> {
		this.reload();
		return this.team.departments.map((dept) => ({
			name: dept.name,
			manager: dept.manager ? this.codenameOf(dept.manager) : "",
			members: membersOf(this.team, dept.name).map((m) => `${m.codename}(${m.name})`),
			vacancy: !dept.manager || !this.team.members[dept.manager],
		}));
	}

	/** 直属 boss 的成员（不在任何部门里）。 */
	directMembers(): string[] {
		this.reload();
		return membersOf(this.team, "").map((m) => m.name);
	}

	/** 部长空缺的部门名（补任提示用）。 */
	vacancies(): string[] {
		this.reload();
		return vacancies(this.team);
	}

	members(): string[] {
		return Object.keys(this.team.members);
	}

	/** 是否有成员正在干活（面板据此决定 esc 能不能退出）。 */
	busy(): boolean {
		return this.tracker.all().some((status) => status.state === "running" || status.state === "waiting");
	}

	/**
	 * 批量雇佣。整批过一次审批（阈值按批次总量算），任何一条不合法就整批不动。
	 *
	 * 需要审批时先写入 `.pi/steward/approval.json`，再打开审批框。暂不处理时保留申请。
	 */
	async hire(inputs: HireInput[], applicant?: HireApplicant): Promise<HireResult> {
		let staged: HireResult | HireRequest;
		try {
			staged = withStateLock(this.paths, () => this.stageHire(inputs, applicant));
		} catch (error) {
			return { ok: false, status: "error", message: (error as Error).message, members: [] };
		}
		if ("ok" in staged) return this.publishHireResult(staged);
		this.options.onChange?.();
		return (await this.reviewHireApproval(staged.id)) ?? {
			ok: false,
			status: "pending",
			requestId: staged.id,
			message: `雇佣申请已提交，等用户批准。申请保存在 ${this.paths.approval}，可用 /steward status 重新打开审批框。`,
			members: [],
		};
	}

	private stageHire(inputs: HireInput[], applicant?: HireApplicant): HireResult | HireRequest {
		if (this.stopped) return { ok: false, status: "error", message: "steward 已关闭", members: [] };
		this.reload();
		if (inputs.length === 0) return { ok: false, status: "error", message: "hire 需要至少一个人", members: [] };
		const existing = this.pendingHireBlock();
		if (existing) return { ok: false, status: "error", message: existing, members: [] };

		const pending = inputs.map((input) => ({
			...input,
			role: input.role ?? ("worker" as const),
			department: (input.department ?? "").trim(),
		}));
		try {
			validateHireMembers(this.team, this.paths, pending);
		} catch (error) {
			return { ok: false, status: "error", message: (error as Error).message, members: [] };
		}

		const permission = applicant && this.managedHireBlock(applicant, pending);
		if (permission) return { ok: false, status: "error", message: permission, members: [] };

		// 部门规则先查：新建部门必须同批带部长，且不许再用 general 这类兜底名。
		// 放在审批之前 —— 不该为一批注定落不了盘的名单去打扰用户。
		const guard = checkDepartments(this.team, pending);
		if (!guard.ok) return { ok: false, status: "error", message: guard.reason, members: [] };

		const verdict = evaluateHire(this.team, this.config, pending.length);
		if (!verdict.allowed) return { ok: false, status: "error", message: `hire refused: ${verdict.reason}`, members: [] };

		// 免审的小额度：直接入册（没有任何要人等的东西）。
		if (!verdict.needsApproval) {
			this.lastApproval = { kind: "hire", member: pending.map((p) => p.name).join(", "), batch: pending.map((p) => p.name), requestedAt: Date.now(), outcome: "auto-approved", detail: verdict.reason };
			return this.admit(pending, verdict.reason);
		}

		return this.raiseRequest(pending, verdict.reason, applicant);
	}

	/** 打开已落盘的审批申请。Esc 或关闭会话时保留待审批状态。 */
	async reviewHireApproval(requestId?: string): Promise<HireResult | undefined> {
		const request = this.pendingApproval();
		const prompt = this.options.requestHireApproval;
		if (!request || (requestId && request.id !== requestId) || !prompt || this.approvalDialog || this.closing || this.stopped) return undefined;
		const dialog = new AbortController();
		this.approvalDialog = dialog;
		try {
			const decision = await prompt(request, dialog.signal);
			if (decision === undefined || dialog.signal.aborted || this.closing) return undefined;
			if (decision) return await this.approveHire(request.id);
			const rejected = this.rejectHire("用户拒绝", request.id);
			return { ...rejected, ok: false, status: rejected.ok ? "rejected" : "error", requestId: request.id, members: [] };
		} finally {
			this.approvalDialog = undefined;
		}
	}

	private managedHireBlock(applicant: HireApplicant, members: HireRequestMember[]): string | undefined {
		const member = this.team.members[applicant.name];
		if (!member || member.name === "boss" || (member.generation ?? 1) !== applicant.generation) {
			return "拒绝：原申请人已离岗或身份已变";
		}
		const verdict = authorize(this.team, { from: member.name, action: "hire", department: applicant.department });
		if (!verdict.ok) return verdict.reason ?? "拒绝：原申请人无招聘权限";
		if (members.some((entry) => !isStaffRole(entry.role) || entry.department !== applicant.department)) {
			return "拒绝：现任主管只能为本部门招聘 worker、reviewer 或 planner";
		}
		return undefined;
	}

	/** 写一份待批准的雇佣申请。 */
	private raiseRequest(members: HireRequestMember[], reason: string, applicant?: HireApplicant): HireRequest {
		const request: HireRequest = {
			version: 1,
			id: `hire-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`,
			kind: "hire",
			status: "pending",
			requestedAt: Date.now(),
			reason,
			first: isEmptyTeam(Object.keys(this.team.members).length),
			members,
			...(applicant ? { applicant } : {}),
		};
		saveApproval(this.paths, request);
		this.approval = request;
		return request;
	}

	/** 待用户处理的雇佣申请（没有则 undefined）。跨重启从磁盘读。 */
	pendingApproval(): HireRequest | undefined {
		// 磁盘是唯一真相：申请可能被别的实例/上一轮进程写过（用户也可能手工批准）。
		// 只在构造时读一次会让本实例一直停在「等批准」，而文件早已 approved/rejected。
		this.approval = reconcileApproval(this.paths);
		return this.approval?.status === "pending" ? this.approval : undefined;
	}

	/** 最近一份申请（含已完成/已拒绝的，面板与日志用）。 */
	get lastRequest(): HireRequest | undefined {
		return this.approval;
	}

	/**
	 * 用户批准待处理申请：入册。
	 *
	 * 落地前照旧复核（额度、重名、容量）：申请是几分钟前立的，花名册可能已经变了。
	 * 复核不过就把申请标成 rejected（等用户重新发起），并把原因说清楚。
	 */
	async approveHire(requestId?: string): Promise<HireResult> {
		let result: HireResult;
		try {
			result = withStateLock(this.paths, () => {
				this.reload();
				const request = this.pendingApproval();
				if (!request || (requestId && request.id !== requestId)) {
					return { ok: false, status: "error", message: "这份雇佣申请已不再待批，请用 /steward status 查看最新状态。", members: [] };
				}
				const permission = request.applicant && this.managedHireBlock(request.applicant, request.members);
				if (permission) return this.rejectRequest(request, permission);
				const recheck = evaluateHire(this.team, this.config, request.members.length);
				if (!recheck.allowed) return this.rejectRequest(request, recheck.reason);
				return this.admit(request.members, recheck.reason, { ...request, reason: recheck.reason });
			});
		} catch (error) {
			return { ok: false, status: "error", message: (error as Error).message, members: [] };
		}
		return this.publishHireResult(result);
	}

	/** 用户拒绝待处理申请：标记终态，团队不动。 */
	rejectHire(note = "用户拒绝", requestId?: string): { ok: boolean; message: string } {
		let result: { ok: boolean; message: string };
		try {
			result = withStateLock(this.paths, () => {
				const request = this.pendingApproval();
				if (!request || (requestId && request.id !== requestId)) {
					return { ok: false, message: "这份雇佣申请已不再待批，请用 /steward status 查看最新状态。" };
				}
				this.rejectRequest(request, note, "user");
				return { ok: true, message: `已拒绝 ${request.id}：${note}。本批成员未入册。` };
			});
		} catch (error) {
			return { ok: false, message: (error as Error).message };
		}
		this.options.onChange?.();
		return result;
	}

	private rejectRequest(
		request: HireRequest,
		note: string,
		decidedBy: "user" | "recheck" = "recheck",
	): HireResult {
		const rejected: HireRequest = { ...request, status: "rejected", decidedAt: Date.now(), decidedBy, note };
		saveApproval(this.paths, rejected);
		this.approval = rejected;
		return { ok: false, status: "rejected", requestId: request.id, message: `申请 ${request.id} 未通过：${note}`, members: [] };
	}

	/** 真正入册（免审与批准共用一条路）。 */
	private admit(pending: HireRequestMember[], detail: string, request?: HireRequest): HireResult {
		const team = structuredClone(this.team);
		let added: Member[];
		try {
			added = applyHire(team, this.paths, pending, hireMembers);
		} catch (error) {
			const reason = (error as Error).message;
			return request ? this.rejectRequest(request, reason) : { ok: false, status: "error", message: reason, members: [] };
		}
		if (request) for (const member of added) member.hireRequestId = request.id;
		try {
			saveTeam(this.paths, team, { requireCurrent: true });
		} catch (error) {
			return { ok: false, status: "error", message: (error as Error).message, members: [] };
		}
		this.team = team;
		const hired = added.map(({ name }) => team.members[name]!);
		if (request) {
			// 花名册和审批都落盘后才触发界面重读。中断时按花名册中的批次 ID 对账。
			const approved: HireRequest = { ...request, status: "approved", decidedAt: Date.now(), decidedBy: "user" };
			saveApproval(this.paths, approved);
			this.approval = approved;
			const batch = hired.map((member) => member.name);
			this.lastApproval = { kind: "hire", member: batch.join(", "), batch, requestedAt: request.requestedAt, outcome: "approved", detail };
		}
		const personas = new Map(pending.map((p) => [p.name, p.persona?.trim()]));
		for (const member of hired) {
			const persona = personas.get(member.name);
			if (persona) writeMemberPersona(this.paths, member.name, persona);
		}
		const who = hired.map((m) => `${m.codename}(${m.name})`).join("、");
		return {
			ok: true,
			status: "admitted",
			requestId: request?.id,
			message: `hired ${hired.length}: ${who} → ${departmentLabel({ department: pending[0]?.department ?? "" })} (${detail})`,
			members: hired,
		};
	}

	private publishHireResult(result: HireResult): HireResult {
		for (const member of result.members) {
			this.wire(member);
			this.tracker.markAlive(member.name);
		}
		if (result.members.length > 0) {
			this.emitViz({ kind: "roster_event", action: "hired", names: result.members.map((m) => m.name) });
			this.broadcastMemberContexts(false);
		}
		this.options.onChange?.();
		return result;
	}


	/**
	 * 暂离一个成员要交接的东西：手上在跑的活、排队没开的活、已出的报告。
	 *
	 * 「在跑」从 `pending` + tracker 里取，「排队」取已派但还没开跑的那批 ——
	 * 都是停下来那一刻的真实现场，不是事后补写的总结。
	 */
	private collectArchive(member: Member, reason: "fire" | "suspend", firedAt: number, deadline: number): { file: ArchiveFile; path: string } {
		const tasks: ArchiveTask[] = [];
		const reports: string[] = [];
		const status = this.tracker.get(member.name);
		const assigned = new Map<string, PendingTask>();
		for (const task of readTasks(this.paths)) {
			if (this.isCurrentTask(task)) assigned.set(task.taskId, task);
		}
		for (const [id, task] of this.pending) assigned.set(id, task);
		for (const [taskId, pending] of assigned) {
			if (pending.target !== member.name) continue;
			const reportPath = reportFile(this.paths, taskId);
			const digest = existsSync(reportPath) ? readReportDigest(reportPath) : {};
			const running = status?.taskId === taskId && (status.state === "running" || status.state === "stuck" || status.state === "waiting");
			tasks.push({
				taskId,
				target: pending.target,
				text: pending.text,
				status: running ? "running" : digest.status === "done" ? "done" : digest.status === "failed" ? "failed" : "queued",
				...(existsSync(reportPath) ? { report: `reports/${basename(reportPath)}` } : {}),
				...(digest.result ? { note: digest.result.slice(0, 300) } : {}),
			});
			if (existsSync(reportPath)) reports.push(basename(reportPath));
		}
		const file: ArchiveFile = {
			version: 1,
			name: member.name,
			codename: member.codename,
			role: member.role,
			department: member.department ?? "",
			reason,
			firedAt,
			deadline,
			sessionFile: member.sessionFile,
			tasks,
			reports,
			summary:
				reason === "suspend"
					? `部门解散，${member.codename} 随部门一起暂离。`
					: `${member.codename} 被解雇（暂离），${Math.round((deadline - firedAt) / 60000)} 分钟内可召回。`,
		};
		return { file, path: writeArchive(this.paths, file) };
	}

	/**
	 * 停下成员手上的活，先撤销运行中和排队的任务，再请求 rack 停止会话。
	 * 停活尚未确认时阻止新任务进入。
	 */
	private async stopMemberWork<T>(names: string[], finish: (cancelled: number) => T): Promise<T> {
		const snapshots = names.map((name) => {
			this.assertOpen(name);
			const member = this.team.members[name];
			if (!member) throw new Error(`unknown member: ${name}`);
			return member;
		});
		for (const name of names) this.stoppingMembers.add(name);
		try {
			const targets = new Set(names);
			const paused = readTasks(this.paths).filter((task) => targets.has(task.target) && !this.pending.has(task.taskId));
			const release = this.lockPausedSessions(paused);
			let cancelled: number;
			try {
				const stopped = new Set(paused.map(({ taskId }) => taskId));
				for (const [id, task] of this.pending) if (targets.has(task.target)) stopped.add(id);
				if (stopped.size && (this.options.sessionId || paused.length)) {
					updateTasks(this.paths, (tasks) => tasks.filter(({ taskId }) => !stopped.has(taskId)));
				}
				this.cancelTasks(targets);
				cancelled = stopped.size;
			} finally {
				release();
			}
			const results = await Promise.allSettled(names.map(async (name) => {
				await this.pool.abort(name);
				if (this.stopped) return;
				await this.releaseWorktree(name);
				const state = this.tracker.get(name)?.state;
				if (state === "running" || state === "stuck" || state === "waiting") this.tracker.finish(name, "已停止", true);
			}));
			if (this.stopped) throw new Error("steward 已关闭");
			const failures = results.flatMap((result, index) => result.status === "rejected"
				? [`${names[index]}：${(result.reason as Error).message}`] : []);
			if (failures.length) throw new Error(`未能确认停活：${failures.join("、")}`);
			const team = this.reload();
			for (const snapshot of snapshots) {
				const member = team.members[snapshot.name];
				if (!member || member.generation !== snapshot.generation || member.department !== snapshot.department || member.role !== snapshot.role) {
					throw new Error(`${snapshot.name} 的花名册已变化，请重新确认成员名单`);
				}
			}
			return finish(cancelled);
		} finally {
			for (const name of names) this.stoppingMembers.delete(name);
		}
	}

	/** 取消当前任务，成员和会话仍可继续接活。 */
	async stopWork(target: string): Promise<{ ok: boolean; message: string }> {
		this.reload();
		const all = target === "all";
		const selected = all ? undefined : this.memberTarget(target, "stop");
		if (selected && "message" in selected) return { ok: false, message: selected.message };
		const names = selected ? [selected.member.name] : Object.keys(this.team.members).filter((name) => name !== "boss");
		if (!names.length) return { ok: true, message: "没有成员任务可停止" };
		const who = selected ? selected.member.codename : "全体成员";
		return this.stopMemberWork(names, (cancelled) => ({ ok: true, message: `已停止${who}的工作（取消 ${cancelled} 条任务）` }))
			.catch((error: Error) => ({ ok: false, message: error.message }));
	}

	/** 压缩成员会话历史并重置该成员的快照去重指纹，方便跨任务轻量复用。 */
	async compactWork(target: string, instructions?: string): Promise<{ ok: boolean; message: string }> {
		this.reload();
		const all = target === "all";
		const selected = all ? undefined : this.memberTarget(target, "compact");
		if (selected && "message" in selected) return { ok: false, message: selected.message };
		const names = selected ? [selected.member.name] : Object.keys(this.team.members).filter((name) => name !== "boss");
		if (!names.length) return { ok: true, message: "团队为空，没有可压缩的成员会话" };

		const results: string[] = [];
		let failures = 0;
		for (const name of names) {
			const who = `${this.codenameOf(name)}(${name})`;
			const state = this.tracker.get(name)?.state;
			if (state === "running" || state === "waiting" || state === "stuck") {
				failures += 1;
				results.push(`${who}：正在 ${state}，请等完工或先 /steward stop ${name}`);
				continue;
			}
			try {
				const out = await this.pool.compact(name, instructions);
				this.memberSnapshots.delete(name);
				const before = typeof out.tokensBefore === "number" ? `（压缩前 ${out.tokensBefore} tok）` : "";
				results.push(`${who}：已压缩${before}`);
			} catch (error) {
				failures += 1;
				results.push(`${who}：压缩失败（${(error as Error).message}）`);
			}
		}
		return { ok: failures === 0, message: results.join("\n") };
	}

	/**
	 * 解雇 = 暂离：人从花名册下来、活停下、现场归档，30 分钟内可召回。
	 *
	 * 为什么不是真删：事业部里「今天先让他停手」和「让他离职」是两件事。
	 * 召回要恢复同一个人的身份和会话（`RecallEntry.member` 是整份快照），
	 * 只留名字等于召回时重新招一个新人 —— 他接不到自己的会话，也就不是同一个人了。
	 */
	async fire(names: string[]): Promise<{ ok: boolean; message: string }> {
		this.reload();
		if (names.length === 0) return { ok: false, message: "fire 需要至少一个名字" };
		// 报告 M7：先统一去重再整体预检。以前重复目标（fire([a, a])）会：
		// 预检两次都过 → abort 两次 → 第二次 fireMember 抛「unknown member: a」
		// → 结果第一个人被删了、队列也被 abort 了，调用方却收到「失败」。
		const unique = [...new Set(names)];
		for (const name of unique) {
			assertSafeName(name, "member name");
			if (!this.team.members[name]) return { ok: false, message: `unknown member: ${name}` };
		}
		const firedAt = Date.now();
		const deadline = firedAt + RECALL_WINDOW_MS;
		// 现场先归档（读的是「还没停」的那一刻），再停活、再改花名册。
		const archives = unique.map((name) => {
			const member = this.team.members[name];
			if (!member) throw new Error(`unknown member: ${name}`);
			return this.collectArchive(member, "fire", firedAt, deadline);
		});
		return this.stopMemberWork(unique, (cancelled) => {
			const vacated = this.team.departments.filter((dept) => unique.includes(dept.manager)).map(({ name, manager }) => ({ name, manager }));
			const fired = fireMembers(this.team, this.paths, unique);
			for (const member of fired) addRecall(this.team, member, "fire", { now: firedAt, windowMs: RECALL_WINDOW_MS });
			this.save();
			for (const dept of vacated) vacateDepartment(this.paths, dept.name, dept.manager);
			for (const member of fired) {
				this.handoverWaitBarrier(member.name, member.department);
				this.memberSnapshots.delete(member.name);
				this.pool.forget(member.name);
				this.tracker.drop(member.name);
			}
			this.emitViz({ kind: "roster_event", action: "fired", names: fired.map((m) => m.name) });
			for (const member of fired) {
				for (const [id, rec] of this.assignedTasks) {
					if (rec.target === member.name) this.assignedTasks.delete(id);
				}
			}
			this.saveAssignedTasks();
			this.broadcastMemberContexts(false);
			this.options.onChange?.();
			const list = fired.map((member) => `${member.codename}(${member.name})`).join("、");
			return { ok: true, message: [
				`已暂离 ${list}（停掉在跑的活${cancelled ? `，取消 ${cancelled} 条任务` : ""}）`,
				`归档：${archives.map((entry) => entry.path).join("、")}`,
				`${Math.round(RECALL_WINDOW_MS / 60000)} 分钟内可以召回：${fired.map((member) => `/steward recall ${member.name}`).join("、")}；逾期自动离职。`,
			].join("\n") };
		}).catch((error: Error) => ({ ok: false, message: error.message }));
	}

	/** 暂离窗口内的名单（面板与状态命令用）。 */
	recalls(): Array<{ name: string; codename: string; department: string; deadline: number; reason: "fire" | "suspend" }> {
		this.reload();
		return recallsOf(this.team).map((entry) => ({
			name: entry.name,
			codename: entry.member.codename,
			department: entry.member.department ?? "",
			deadline: entry.deadline,
			reason: entry.reason,
		}));
	}

	/**
	 * 解散部门：整部门成员一起暂离，停掉运行中与排队中的任务，返回归档路径。
	 *
	 * 「整部门」是按**部门成员**算的，部长也在内：部门不存在了，部长自然也没了辖。
	 */
	async suspendDepartment(department: string, note = ""): Promise<{ ok: boolean; message: string; archive?: string }> {
		this.reload();
		const dept = this.team.departments.find((d) => d.name === department);
		if (!dept) return { ok: false, message: `没有部门「${department}」` };
		const names = membersOf(this.team, department).map((member) => member.name);
		if (names.length === 0) {
			// 空部门也要能解散：没人可暂离，直接把部门摘掉。
			dissolveDepartment(this.team, department);
			this.save();
			this.options.onChange?.();
			return { ok: true, message: `已解散空部门「${department}」` };
		}
		const firedAt = Date.now();
		const deadline = firedAt + RECALL_WINDOW_MS;
		const archives = names.map((name) => {
			const member = this.team.members[name];
			if (!member) throw new Error(`unknown member: ${name}`);
			return this.collectArchive(member, "suspend", firedAt, deadline);
		});
		return this.stopMemberWork(names, (cancelled) => {
			const current = membersOf(this.team, department);
			if (current.length !== names.length || current.some((member) => !names.includes(member.name))) {
				throw new Error(`「${department}」的花名册已变化，请重新确认解散名单`);
			}
			const manager = this.team.departments.find((entry) => entry.name === department)?.manager;
			const archive = writeDepartmentArchive(this.paths, department, archives, note || "部门解散，成员整批暂离");
			const fired = fireMembers(this.team, this.paths, names);
			for (const member of fired) addRecall(this.team, member, "suspend", { now: firedAt, windowMs: RECALL_WINDOW_MS });
			dissolveDepartment(this.team, department);
			this.save();
			if (manager) vacateDepartment(this.paths, department, manager);
			for (const member of fired) {
				this.handoverWaitBarrier(member.name, member.department);
				this.memberSnapshots.delete(member.name);
				this.pool.forget(member.name);
				this.tracker.drop(member.name);
			}
			this.emitViz({ kind: "roster_event", action: "fired", names: fired.map((m) => m.name) });
			for (const member of fired) {
				for (const [id, rec] of this.assignedTasks) {
					if (rec.target === member.name) this.assignedTasks.delete(id);
				}
			}
			this.saveAssignedTasks();
			this.broadcastMemberContexts(false);
			this.options.onChange?.();
			const list = fired.map((member) => `${member.codename}(${member.name})`).join("、");
			return {
				ok: true,
				message: [
					`已解散「${department}」，${list} 一起暂离（停掉在跑的活${cancelled ? `，取消 ${cancelled} 条任务` : ""}）`,
					`归档：${archive}`,
					`${Math.round(RECALL_WINDOW_MS / 60000)} 分钟内可整部门召回：/steward recall --dept ${department}；逾期自动离职。`,
				].join("\n"),
				archive,
			};
		}).catch((error: Error) => ({ ok: false, message: error.message }));
	}

	/**
	 * 召回：窗口内可以按个人或整部门把人请回来。
	 *
	 * 只校验**在岗人数硬上限**（`maxTeamSize`），不再走雇佣审批 —— 召回是「把原来的人
	 * 放回去」，不是扩编；为它再弹一次审批等于把 30 分钟的窗口耗在等人点确认上。
	 */
	async recall(target: string, options: { department?: boolean } = {}): Promise<{ ok: boolean; message: string }> {
		this.reload();
		// 先按实际时间清一遍：过期的当场离职，免得「召回成功」但记录已死。
		const expired = expireRecalls(this.team);
		if (expired.length > 0) this.save();
		const wanted = options.department
			? recallsOf(this.team).filter((entry) => (entry.member.department ?? "") === target)
			: recallsOf(this.team).filter((entry) => entry.name === target || entry.member.codename === target);
		if (wanted.length === 0) {
			const why = expired.length > 0 ? `（${expired.map((e) => e.name).join("、")} 的 ${Math.round(RECALL_WINDOW_MS / 60000)} 分钟窗口已过，已自动离职）` : "";
			return { ok: false, message: `没有可召回的成员「${target}」${why}` };
		}
		const active = Object.keys(this.team.members).length;
		if (active + wanted.length > this.config.maxTeamSize) {
			return { ok: false, message: `召回会超过在岗硬上限 ${this.config.maxTeamSize}（现在 ${active}，要召回 ${wanted.length}）` };
		}
		const restored: Member[] = [];
		// 整部门召回：先把部门壳子立起来，再按「部长先、工人后」放人。
		// 为什么不能靠逐个 `restoreMember()` 现建：只有 manager 才会重建部门，
		// 于是工人先恢复时他的部门「还不存在」→ 被改成直属 boss，结果取决于名字排序。
		// 审计正是用 worker `a1` + manager `z1` 复现了这个「看运气」的归属。
		if (options.department) {
			const names = [...new Set(wanted.map((entry) => entry.member.department ?? "").filter(Boolean))];
			for (const name of names) {
				reviveDepartment(this.team, name);
				if (!this.team.departments.some((dept) => dept.name === name)) {
					// 空部长的部门是显式状态（`vacancies()` 会列出来，召回消息里提示补任）。
					this.team.departments.push({ name, manager: "", members: [] });
				}
			}
		}
		const ordered = [...wanted].sort((a, b) => Number(b.member.role === "manager") - Number(a.member.role === "manager"));
		for (const entry of ordered) {
			try {
				// 单独召回一个人时**不**复活原部门 —— 原部门已解散就让他直属 boss，
				// 否则会出现「一个没有部长的空部门 + 一个对着它汇报的人」。
				restored.push(restoreMember(this.team, entry));
			} catch (error) {
				return { ok: false, message: (error as Error).message };
			}
		}
		this.save();
		for (const member of restored) {
			this.wire(member);
			this.tracker.markAlive(member.name);
			this.tracker.hydrateMember(member);
		}
		if (restored.length > 0) {
			this.emitViz({ kind: "roster_event", action: "recalled", names: restored.map((m) => m.name) });
			this.broadcastMemberContexts(false);
		}
		this.options.onChange?.();
		const who = restored.map((m) => `${m.codename}(${m.name})`).join("、");
		// 单独召回时部门没跟着回来的人，直属 boss：消息里要说明白，别让人以为「部门还在」。
		const direct = restored.filter((m) => !m.department).map((m) => m.codename);
		// 整部门召回时，若原部长也在其中，`restoreMember()` 会把它补回部门部长；
		// 只有部长缺（他没被召回）时才提示 boss 补任。
		const depts = [...new Set(restored.map((m) => m.department).filter(Boolean))] as string[];
		const hints: string[] = [];
		for (const name of depts) {
			const dept = this.team.departments.find((d) => d.name === name);
			if (dept && !dept.manager) hints.push(`「${name}」还没有部长：/steward dept lead ${name} <成员>`);
		}
		const head =
			direct.length > 0
				? `已召回 ${who}（原代号、原会话；原部门未恢复，现在直属 boss）`
				: `已召回 ${who}（恢复原部门、原代号、原会话）`;
		// 复任：部长的会话是「因为离任而被塞进暂离表」的，回来就是原岗位。
		// 只恢复身份不交付积压，等于「人回来了、活没交」，而交接本只有在补任时才被取走。
		for (const member of restored) {
			if (member.role !== "manager" || !member.department) continue;
			const dept = this.team.departments.find((d) => d.name === member.department);
			if (!dept || dept.manager !== member.name) continue;
			const delivered = await this.deliverHandover(dept.name);
			const summary = this.handoverSummary(dept.name, delivered);
			if (summary) hints.push(`「${dept.name}」${summary}`);
		}
		return { ok: true, message: [head, ...hints].join("\n") };
	}

	/**
	 * 现在还能不能把「用户这句话」派给聚焦成员（报告 M11 的延伸）。
	 *
	 * 收尾中、或者聚焦的那个成员已经不是可派活的对象时返回 false：
	 * 让调用方退回 boss，而不是把任务扔进一个没人收的口袋。
	 */
	canTakeUserInput(): boolean {
		if (this.closing) return false;
		const target = this.target;
		if (!target || this.stoppingMembers.has(target)) return false;
		const member = this.team.members[target];
		if (!member) return false;
		return this.tracker.get(target)?.state !== "dead";
	}

	/** 用户的话退回到 boss（聚焦对象没了的时候）。 */
	async forwardToBoss(text: string): Promise<void> {
		this.focusOn(undefined);
		this.announceToBoss(messageFrom("user", text));
	}

	/** 直接投递消息到 boss 会话（不经过汇聚屏障拦截）。 */
	private deliverBossDirect(text: string, urgent = false): void {
		const mode: BossDelivery = this.config.bossDelivery === "auto"
			? (urgent ? "steer" : "queue")
			: this.config.bossDelivery;
		this.options.deliverToBoss(text, mode);
	}

	/** 把消息送进 boss 会话；`auto` 模式下仅紧急消息（失败/阻塞/卡死）立刻插入，常规完工排队交付。 */
	announceToBoss(text: string, urgent = false): void {
		if (urgent && this.waitBarriers.has("boss")) {
			const outcome = this.waitBarriers.intercept("boss", { from: "steward", text, urgent: true });
			if (outcome.action === "flush") {
				this.deliverBossDirect(outcome.text, true);
				return;
			}
		}
		this.deliverBossDirect(text, urgent);
	}

	/** 为 boss 或 manager 登记汇聚等待屏障（mode="all"）；目标任务均已结束时返回 skipped=true。 */
	armWaitBarrier(
		owner: string,
		request: Pick<WaitRequest, "tasks" | "mode">,
	): { armed: boolean; skipped?: boolean; tracking: string[] } {
		if (resolveWaitMode(request) !== "all") return { armed: false, tracking: [] };
		const requested = request.tasks?.map((id) => id.trim()).filter(Boolean);
		const activeTaskIds = requested?.length
			? requested.filter((id) => this.pending.has(id))
			: [...this.pending.entries()]
				.filter(([, task]) => (owner === "boss" ? !task.assigner || task.assigner === "boss" : task.assigner === owner))
				.map(([id]) => id);
		if (activeTaskIds.length === 0) return { armed: false, skipped: true, tracking: [] };
		const entry = this.waitBarriers.arm(owner, activeTaskIds);
		return { armed: Boolean(entry), tracking: entry?.targets ?? [] };
	}

	/** 释放汇聚屏障并按需把已缓冲的回执投递给调用方（到期 / 提前打断用）。 */
	releaseWaitBarrier(
		owner: string,
		reason: "timeout" | "interrupted" = "interrupted",
		deliver = true,
	): { hadBarrier: boolean; delivered: boolean; remaining: string[] } {
		const released = this.waitBarriers.release(owner, reason);
		if (!released) return { hadBarrier: false, delivered: false, remaining: [] };
		if (deliver && released.text) {
			if (owner === "boss") {
				this.deliverBossDirect(released.text, false);
			} else {
				this.deliverMemberDirect(owner, released.text, {
					from: "steward",
					department: this.team.members[owner]?.department,
				});
			}
			return { hadBarrier: true, delivered: true, remaining: released.remaining };
		}
		return { hadBarrier: true, delivered: false, remaining: released.remaining };
	}

	/**
	 * 渲染某位派活人名下所有仍在途任务的实时进度摘要（用于 wait 到期巡检，避免空唤醒）。
	 */
	formatActiveProgress(owner = "boss"): string {
		const now = Date.now();
		const lines: string[] = [];
		for (const [taskId, task] of this.pending) {
			const belongs = owner === "boss" ? !task.assigner || task.assigner === "boss" : task.assigner === owner;
			if (!belongs) continue;
			const status = this.tracker.get(task.target);
			const who = `${this.codenameOf(task.target)}(${task.target})`;
			const state = status?.state ?? "queued";
			const elapsed = formatDuration(Math.max(0, now - (task.started?.at ?? task.acceptedAt)));
			const tool = status?.currentToolName ? ` · 工具 ${status.currentToolName}` : "";
			const preview = (status?.preview?.text ?? status?.lastText ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
			const tail = preview ? ` · 最近：${preview}` : "";
			lines.push(`- ${who} · ${taskId} · ${state} · 已耗时 ${elapsed}${tool}${tail}`);
		}
		return lines.join("\n");
	}

	/** 成员暂离或部门解散时，把其屏障内尚未投递的回执转入部门交接簿，确保不丢回执。 */
	private handoverWaitBarrier(owner: string, department: string | undefined): void {
		const released = this.waitBarriers.release(owner, "interrupted");
		if (!released?.collected.length) return;
		for (const item of released.collected) {
			this.queueHandover(item.department ?? department, {
				kind: "receipt",
				from: item.from ?? "?",
				to: owner,
				taskId: item.taskId,
				text: item.text,
			});
		}
	}

	/** 正式创建并派发任务：写进目标 `[TASKS]` 状态块并推送极简触发消息唤醒。 */
	async createTask(
		target: string,
		text: string,
		assigner?: string,
		source?: "user",
		brief?: TaskBrief,
	): Promise<TalkResult> {
		const resolved = locate(this.team, target)?.name ?? target;
		const sender = source ?? (assigner ? this.codenameOf(assigner) : "boss");
		const payload = formatTaskBrief(text, brief, this.cwd);
		return this.insert(resolved, payload, {
			assigner,
			sender,
			...(brief?.isolate ? { isolate: true } : {}),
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

	/**
	 * 非阻塞纯对话：不创建任务、不占工单队列、不切 worktree，按角色权限直达并唤醒对方。
	 */
	async sendTalk(from: string, targetRaw: string, text: string): Promise<SendTalkResult> {
		this.reload();
		const cleanText = text.trim();
		if (!cleanText) return { ok: false, message: "talk 内容不能为空" };
		const verdict = authorize(this.team, { from, action: "talk", target: targetRaw });
		if (!verdict.ok) return { ok: false, message: verdict.reason ?? "talk refused" };

		const fromLabel = from === "boss" ? "boss" : this.codenameOf(from);
		if (targetRaw.trim() === "boss") {
			this.emitViz({
				kind: "message",
				from,
				fromLabel,
				to: "boss",
				toLabel: "boss",
				messageKind: "talk",
				summary: cleanText,
			});
			this.announceToBoss(`[talk from ${fromLabel}]\n${cleanText}`, false);
			return { ok: true, target: "boss", codename: "boss", message: "已将对话发送给 boss。" };
		}

		const target = locate(this.team, targetRaw);
		if (!target) return { ok: false, message: `找不到成员 "${targetRaw}"` };
		this.assertOpen(target.name);

		// 若上级对已提交验收的成员发起 talk（例如打回修改），把其派出的 pending_review 任务恢复为 active。
		const reactivatedRecords: AssignedTaskRecord[] = [];
		for (const rec of this.assignedTasks.values()) {
			if (rec.target === target.name && rec.assigner === from && rec.state === "pending_review") {
				rec.state = "active";
				rec.reportedDone = false;
				reactivatedRecords.push(rec);
			}
		}
		const reactivated = reactivatedRecords.length > 0;
		if (reactivated) this.saveAssignedTasks();
		await this.syncMemberContext(target.name, reactivated);

		this.emitViz({
			kind: "message",
			from,
			fromLabel,
			to: target.name,
			toLabel: target.codename,
			messageKind: "talk",
			summary: cleanText,
		});

		// 隔离任务的返工必须重新切回原 worktree 执行，绝不能在主目录里改文件。
		const worktreeCandidate = (
			reactivatedRecords.length > 0
				? reactivatedRecords
				: this.assignedTasksOf(target.name).filter((rec) => rec.assigner === from && rec.state === "active")
		)
			.map((rec) => ({ rec, wt: this.worktreeOf(rec.taskId) }))
			.find((item): item is { rec: AssignedTaskRecord; wt: WorktreeRecord } => Boolean(item.wt && existsSync(item.wt.path)));

		const talkMessage = `[talk from ${fromLabel}]\n${cleanText}`;
		if (worktreeCandidate && this.pool.memberDir(target.name) !== worktreeCandidate.wt.path) {
			const { rec, wt } = worktreeCandidate;
			const reworkPending: QueuedTask = {
				...this.newPendingTask(target.name, rec.text, rec.assigner === "boss" ? undefined : rec.assigner, fromLabel, true),
				reworkPrompt: talkMessage,
				reworkWorktree: wt,
			};
			void this.queueTask(rec.taskId, reworkPending, rec.reportPath).catch(() => {});
		} else {
			void this.pool.insert(target.name, talkMessage).catch(() => {});
		}
		this.options.onChange?.();
		return {
			ok: true,
			target: target.name,
			codename: target.codename,
			message: `已发送对话给 ${target.codename}(${target.name})。`,
		};
	}

	/**
	 * 上级正式验收结单（单条与多条任务统一走它）：
	 * - 校验权限（boss 可结任意单，部长只能结自己派出的单）；
	 * - 从执行者 `[TASKS]` 删除该任务，写任务报告、沉淀共享事实；
	 * - 向执行者重锚最新 `[STEWARD ACTIVE]` 状态块（清空后提示可保持空闲）。
	 */
	async finishTask(
		actor: string,
		taskId: string,
		options: { outcome?: "done" | "cancelled"; summary?: string } = {},
	): Promise<FinishTaskResult> {
		this.reload();
		const cleanId = taskId.trim();
		const record = this.assignedTasks.get(cleanId);
		const pendingJob = this.pending.get(cleanId);
		if (!record && !pendingJob) {
			return { ok: false, message: `找不到在途或待验收的任务 ${cleanId}（可能已结单或编号有误）` };
		}
		const target = record?.target ?? pendingJob!.target;
		const assigner = record?.assigner ?? pendingJob?.assigner ?? "boss";
		const verdict = authorize(this.team, { from: actor, action: "finish_task", assigner });
		if (!verdict.ok) return { ok: false, message: verdict.reason ?? "finish_task refused" };

		const outcome = options.outcome === "cancelled" ? "cancelled" : "done";
		const codename = this.codenameOf(target);
		const actorLabel = actor === "boss" ? "boss" : this.codenameOf(actor);
		const reportPath = record?.reportPath ?? reportFile(this.paths, cleanId);

		// 从活跃任务表移除并持久化。
		this.assignedTasks.delete(cleanId);
		this.saveAssignedTasks();

		// 若该任务仍在执行队列中且被取消，立刻中止后台执行并等待释放写锁与 worktree。
		const wasConcurrent = this.concurrentTasks.delete(cleanId);
		if (outcome === "cancelled" && pendingJob) {
			const runningThisTask =
				!wasConcurrent &&
				(this.tracker.get(target)?.taskId === cleanId || this.writers.get(cleanId) === target);
			const taskPromise = this.taskPromises.get(cleanId);
			pendingJob.cancellation.abort();
			this.pending.delete(cleanId);
			if (!this.stopped && !this.closing) {
				for (const entry of this.waitBarriers.notifyCancelled(new Set([cleanId]))) {
					if (entry.owner === "boss") {
						this.deliverBossDirect(entry.text, false);
					} else {
						this.deliverMemberDirect(entry.owner, entry.text, { from: "steward" });
					}
				}
			}
			if (runningThisTask) {
				await this.pool.abort(target).catch(() => {});
			}
			if (taskPromise) {
				await Promise.race([
					taskPromise.catch(() => {}),
					new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
				]);
			}
		} else if (wasConcurrent && pendingJob) {
			this.pending.delete(cleanId);
		}
		if (this.options.sessionId && !this.pending.has(cleanId)) {
			try {
				updateTasks(this.paths, (tasks) => tasks.filter((t) => t.taskId !== cleanId));
			} catch {
				// 账本清理失败不阻断结单。
			}
		}

		// 写/更新报告文件（如果已有报告且本次无新 summary 则保留，否则落盘最终交付正文）。
		const finalReply = [record?.lastReportText, options.summary ? `[验收结单 · ${actorLabel}] ${options.summary}` : ""]
			.filter(Boolean)
			.join("\n\n");
		if (!this.closing && (finalReply || !existsSync(reportPath))) {
			try {
				mkdirSync(this.paths.reports, { recursive: true });
				const body = renderReport({
					taskId: cleanId,
					member: target,
					task: record?.text ?? pendingJob?.text ?? "",
					reply: finalReply || (outcome === "cancelled" ? "任务已由上级取消。" : "任务已由上级验收结单。"),
					error: outcome === "cancelled" ? "cancelled by assigner" : undefined,
					startedAt: record?.createdAt ?? pendingJob?.acceptedAt ?? Date.now(),
					finishedAt: Date.now(),
					sessionFile: this.pool.sessionOf(target) ?? sessionFile(this.paths, target),
					selfEdits: this.planState.selfEditCount,
					outcome: {
						status: outcome === "cancelled" ? "failed" : "done",
						text: finalReply,
						...(outcome === "cancelled" ? { error: "cancelled" } : {}),
					},
				});
				const tmp = `${reportPath}.${process.pid}.tmp`;
				writeFileSync(tmp, body, "utf8");
				renameSync(tmp, reportPath);
			} catch {
				// 报告落盘失败不阻断结单。
			}
		}

		// 验收通过时沉淀共享事实，供同任务后续/并行派活共享。
		if (!this.closing && outcome === "done" && finalReply.trim()) {
			try {
				recordFact(
					this.paths,
					buildSharedFact({
						taskId: cleanId,
						member: target,
						codename,
						taskText: record?.text ?? pendingJob?.text ?? "",
						reply: finalReply,
						reportFileName: basename(reportPath),
						worktreeBranch: record?.worktreeBranch,
					}),
				);
			} catch {
				// 共享事实写入失败不阻断结单。
			}
		}

		// 重锚执行者的状态块（删掉已结单任务；若无剩余任务，状态块写明「暂时无任务，可保持空闲」）。
		const remainingForTarget = this.assignedTasksOf(target);
		await this.syncMemberContext(target, true);
		this.broadcastMemberContexts(false);

		const summaryNote = options.summary ? `：${options.summary}` : "";
		const actionLabel = outcome === "cancelled" ? "取消" : "验收结单";
		this.emitViz({
			kind: "message",
			from: actor,
			fromLabel: actorLabel,
			to: target,
			toLabel: codename,
			messageKind: "finish",
			ok: outcome === "done",
			taskId: cleanId,
			summary: `${actionLabel}${summaryNote}`,
		});

		// 通知执行者（已空闲且无剩余任务时仅静默追加历史，不无故唤醒烧 token）。
		const memberStatus = this.tracker.get(target)?.state ?? "idle";
		const notice = `[steward] 任务 ${cleanId} 已由 ${actorLabel} ${actionLabel}${summaryNote}。${remainingForTarget.length === 0 ? "当前已无剩余任务，可保持空闲。" : `当前仍有 ${remainingForTarget.length} 项在途任务（见最新状态块 [TASKS]）。`}`;
		if (this.team.members[target] && !this.stoppingMembers.has(target)) {
			if (memberStatus === "running" || (memberStatus === "waiting" && remainingForTarget.length > 0)) {
				void this.pool.insert(target, notice).catch(() => {});
			} else {
				void this.pool.say(target, notice).catch(() => {});
			}
		}

		this.options.onChange?.();
		return {
			ok: true,
			taskId: cleanId,
			target,
			codename,
			outcome,
			reportPath,
			message: `已${actionLabel} ${codename} 的任务 ${cleanId}（已从其 [TASKS] 状态块移除，报告：${reportPath}）。`,
		};
	}

	/** 更新前台 boss 当前状态并同步给在线成员的 `[TEAM]` 状态块。 */
	setBossState(state: string): void {
		if (this.bossLiveState === state) return;
		this.bossLiveState = state;
		this.broadcastMemberContexts(false);
	}

	/** 启动时从 `.pi/steward/assigned-tasks.json` 恢复尚未结单（含 pending_review）的任务账本。 */
	private loadAssignedTasks(): void {
		try {
			if (!existsSync(this.paths.assignedTasks)) return;
			const raw = JSON.parse(readFileSync(this.paths.assignedTasks, "utf8")) as {
				version?: number;
				tasks?: AssignedTaskRecord[];
			};
			if (raw?.version !== 1 || !Array.isArray(raw.tasks)) return;
			for (const entry of raw.tasks) {
				if (!entry || typeof entry.taskId !== "string" || typeof entry.target !== "string") continue;
				if (!this.assignedTasks.has(entry.taskId)) {
					this.assignedTasks.set(entry.taskId, entry);
				}
			}
		} catch {
			// 账本损坏不阻塞启动。
		}
	}

	/** 持久化所有未结单任务账本（跨重启保留 pending_review 与 active 状态，直至 finish_task 结单）。 */
	private saveAssignedTasks(): void {
		if (this.closing) return;
		try {
			withStateLock(this.paths, () => {
				writeJsonAtomic(this.paths.assignedTasks, {
					version: 1,
					tasks: [...this.assignedTasks.values()],
				});
			});
		} catch {
			// 旁路持久化失败不阻断当前流程。
		}
	}

	/** 读取某成员名下尚未 `finish_task` 结单的所有任务。 */
	assignedTasksOf(name: string): AssignedTaskRecord[] {
		const out: AssignedTaskRecord[] = [];
		for (const rec of this.assignedTasks.values()) {
			if (rec.target === name) out.push(rec);
		}
		return out;
	}

	/** 构造指定成员的 `[STEWARD ACTIVE]` 动态状态块（纯快照读取，便于单测）。 */
	memberContextOf(name: string, reanchor = false): MemberContextBlock | null {
		const member = this.team.members[name];
		if (!member) return null;
		let facts = "";
		try {
			facts = formatFacts(readFacts(this.paths));
		} catch {
			// 共享事实损坏时不阻断状态块生成。
		}
		const tasks: MemberTaskEntry[] = this.assignedTasksOf(name).map((rec) => ({
			taskId: rec.taskId,
			assigner: rec.assigner,
			assignerLabel: rec.assignerLabel,
			state: rec.state,
			text: rec.text,
			...(rec.taskFile ? { taskFile: rec.taskFile } : {}),
			...(rec.worktreeBranch ? { worktreeBranch: rec.worktreeBranch } : {}),
		}));
		const built = buildMemberState({
			member,
			team: this.team,
			statuses: this.tracker.all(),
			bossState: this.bossLiveState,
			board: readBoard(this.paths),
			notes: this.readNotes(name),
			facts,
			tasks,
			reanchor,
		});
		return {
			state: built.state,
			scope: built.scope,
			...(built.reanchor ? { reanchor: true } : {}),
		};
	}

	/** 同步单个成员的最新 `[STEWARD ACTIVE]` 动态状态块到 rack。 */
	async syncMemberContext(name: string, reanchor = false): Promise<void> {
		const ctx = this.memberContextOf(name, reanchor);
		await this.pool.setContext(name, ctx);
	}

	/** 同步全员最新 `[STEWARD ACTIVE]` 状态块（仅热推已上线会话，不冷启空闲成员）。 */
	broadcastMemberContexts(reanchor = false): void {
		for (const name of Object.keys(this.team.members)) {
			void this.syncMemberContext(name, reanchor).catch(() => {});
		}
	}

	/**
	 * rack 崩溃后的收尾：把该进程里的成员标成 dead。
	 *
	 * 未完成的活不用在这里重派——崩溃会让在途的 prompt 立刻失败，
	 * runTask 的 catch 分支本来就是「标 dead + 自动重拉重试同一 taskId」，
	 * 两边都做会跑两遍。
	 */
	private handleRackCrash(members: string[]): void {
		const affected: string[] = [];
		for (const member of members) {
			if (!this.team.members[member]) continue;
			// 受影响成员（进程里已经开过会话的那批）先标 dead，等重放 spawn 成功后恢复 idle。
			this.tracker.markDead(member);
			affected.push(this.codenameOf(member));
		}
		if (affected.length > 0) {
			this.emitViz({
				kind: "message",
				from: "system",
				to: "boss",
				messageKind: "system",
				summary: `成员进程中断并重拉：${affected.join("、")}`,
			});
		}
		this.options.onChange?.();
	}

	/** 接收任务并立即返回编号，同一成员按顺序执行和复位目录。 */
	async insert(
		target: string,
		text: string,
		opts: { taskId?: string; assigner?: string; sender?: string; isolate?: boolean; files?: string[] } = {},
	): Promise<TalkResult> {
		this.reload();
		assertSafeName(target, "member name");
		if (!this.team.members[target]) {
			const known = this.members().join(", ") || "(none)";
			throw new Error(`unknown member "${target}"; team: ${known}`);
		}
		this.assertOpen(target);
		const taskId = assertSafeName(opts.taskId ?? makeTaskId(), "task id");
		const reportPath = reportFile(this.paths, taskId);
		if (this.pending.has(taskId) || existsSync(reportPath) || (opts.taskId && this.worktreeOf(taskId))) {
			throw new Error(`任务 ${taskId} 已存在`);
		}
		const warnings = this.collectFileOverlapWarnings(target, opts.files);
		const isUserDirect = opts.sender === "user" && !opts.assigner;
		const fromId = isUserDirect ? "user" : (opts.assigner ?? "boss");
		const fromLabel = isUserDirect ? "你" : fromId === "boss" ? "boss" : this.codenameOf(fromId);
		const assignerMember = opts.assigner ? this.team.members[opts.assigner] : undefined;

		// 超长任务正文落盘到 `.pi/steward/tasks/<taskId>.md`，供状态块截断时指路按需 read。
		let taskFile: string | undefined;
		if (text.length > MEMBER_TASK_MAX_CHARS) {
			try {
				const tasksDir = join(this.paths.root, "tasks");
				mkdirSync(tasksDir, { recursive: true });
				const fullTaskPath = join(tasksDir, `${taskId}.md`);
				writeFileSync(fullTaskPath, text, "utf8");
				taskFile = `.pi/steward/tasks/${taskId}.md`;
			} catch {
				// 落盘失败不阻断派活。
			}
		}

		const concurrentNonWrite = !this.isWriteTask(target) && this.taskQueues.has(target);
		const initialState: TaskLifecycleState = this.isWriteTask(target) && this.taskQueues.has(target) ? "queued" : "active";
		this.assignedTasks.set(taskId, {
			taskId,
			target,
			assigner: opts.assigner ?? "boss",
			assignerLabel: fromLabel,
			assignerDepartment: assignerMember?.department,
			assignerGeneration: assignerMember?.generation,
			text,
			...(taskFile ? { taskFile } : {}),
			state: initialState,
			reportPath,
			createdAt: Date.now(),
		});
		this.saveAssignedTasks();

		this.emitViz({
			kind: "message",
			from: fromId,
			fromLabel,
			to: target,
			toLabel: this.codenameOf(target),
			messageKind: isUserDirect ? "user" : "assign",
			taskId,
			summary: text,
		});

		if (concurrentNonWrite) {
			// 非写角色（部长 / 审查 / 规划）支持多任务并行激活：
			// 同步登记到 pending 与 tasks.json（保证 wait / 兜底回执 / 重载均能感知），同时不堵串行队列消除 AB-BA 死锁。
			const pendingTask = this.newPendingTask(target, text, opts.assigner, opts.sender, opts.isolate, opts.files);
			this.pending.set(taskId, pendingTask);
			this.concurrentTasks.add(taskId);
			if (this.options.sessionId) {
				this.releaseTaskSession ??= lockTaskSession(this.paths, this.options.sessionId);
				const { cancellation: _cancellation, ...stored } = pendingTask;
				updateTasks(this.paths, (tasks) => (
					tasks.some((t) => t.taskId === taskId)
						? tasks
						: [...tasks, { ...stored, sessionId: this.options.sessionId!, taskId }]
				));
			}
			await this.syncMemberContext(target, true);
			if (!this.pending.has(taskId) || pendingTask.cancellation.signal.aborted) {
				return { taskId, target, reply: "", reportPath, ...(warnings.length ? { warnings } : {}) };
			}
			if (!this.taskQueues.has(target)) {
				// 同步状态块期间前序回合恰好已结束：无缝退回常规队列执行，避免任务悬空。
				this.concurrentTasks.delete(taskId);
				void this.queueTask(taskId, pendingTask, reportPath).catch(() => {});
			} else {
				const triggerText = messageFrom(opts.sender ?? fromLabel, `新增任务 ${taskId}（详情见下方最新状态块 [TASKS]）`);
				void this.pool.insert(target, triggerText).catch(() => {});
			}
			this.options.onChange?.();
			return { taskId, target, reply: "", reportPath, ...(warnings.length ? { warnings } : {}) };
		}

		// 先同步登记到 pending（确保同 tick 并行派活能互相看见并触发 worktree 隔离），再后台推送状态块。
		void this.acceptTask(
			taskId,
			this.newPendingTask(target, text, opts.assigner, opts.sender, opts.isolate, opts.files),
			reportPath,
		).catch(() => {});
		void this.syncMemberContext(target, true).catch(() => {});
		return { taskId, target, reply: "", reportPath, ...(warnings.length ? { warnings } : {}) };
	}

	private collectFileOverlapWarnings(target: string, incomingFiles: readonly string[] | undefined): string[] {
		if (!incomingFiles?.length || !this.isWriteTask(target)) return [];
		const activeScopes = [...this.pending.entries()]
			.filter(([, task]) => task.files?.length && this.isWriteTask(task.target))
			.map(([taskId, task]) => ({
				taskId,
				target: task.target,
				codename: this.codenameOf(task.target),
				files: task.files!,
			}));
		return findFileOverlaps(incomingFiles, activeScopes, target).map(
			(overlap) => `与 ${overlap.codename}(${overlap.target}) 的在途任务 ${overlap.taskId} 在路径「${overlap.paths.join("、")}」上存在重叠，并行修改可能引发合并冲突。`,
		);
	}

	private newPendingTask(
		target: string,
		text: string,
		assigner?: string,
		sender?: string,
		isolate?: boolean,
		files?: string[],
	): QueuedTask {
		const member = assigner ? this.team.members[assigner] : undefined;
		const cleanFiles = files?.map((f) => f.trim()).filter(Boolean);
		return {
			target, text, assigner, assignerGeneration: member?.generation, assignerDepartment: member?.department,
			...(isolate ? { isolate: true } : {}),
			...(cleanFiles?.length ? { files: cleanFiles } : {}),
			sender: sender ?? (member?.codename || assigner || "boss"),
			generation: this.team.members[target]?.generation ?? 1,
			acceptedAt: Date.now(),
			cancellation: new AbortController(),
		};
	}

	private isCurrentTask(task: Pick<StoredTask, "target" | "generation" | "acceptedAt">): boolean {
		const member = this.team.members[task.target];
		return Boolean(member && (member.generation ?? 1) === task.generation && (this.team.revived?.[task.target] ?? 0) <= task.acceptedAt);
	}

	private hasPausedTask(target: string, tasks = readTasks(this.paths)): boolean {
		return tasks.some((task) => task.target === target && this.isCurrentTask(task) && !this.pending.has(task.taskId));
	}

	private lockPausedSessions(tasks: StoredTask[]): () => void {
		const releases: Array<() => void> = [];
		const release = () => releases.forEach((unlock) => unlock());
		try {
			for (const id of new Set(tasks.map((task) => task.sessionId))) {
				if (id !== this.options.sessionId || !this.releaseTaskSession) releases.push(lockTaskSession(this.paths, id));
			}
			return release;
		} catch (error) {
			release();
			throw error;
		}
	}

	hasPausedTasks(): boolean {
		return Boolean(this.options.sessionId && readTasks(this.paths).some((task) => task.sessionId === this.options.sessionId && !this.pending.has(task.taskId)));
	}

	snapshotReloadTasks(): ReloadTask[] {
		return Array.from(this.pending, ([taskId, { cancellation: _cancellation, ...task }]) => ({ taskId, ...task }));
	}

	/** 手动恢复原会话的暂停任务。扩展重载只恢复这次中断的任务。 */
	resumeTasks(interrupted?: readonly ReloadTask[]): number {
		const { sessionId } = this.options;
		if (interrupted ? !interrupted.length : !sessionId || !this.hasPausedTasks()) return 0;
		this.assertOpen("boss");
		if (sessionId) this.releaseTaskSession ??= lockTaskSession(this.paths, sessionId);
		this.reload();
		const ids = interrupted && new Set(interrupted.map(({ taskId }) => taskId));
		const pending = (sessionId ? readTasks(this.paths).filter((task) => task.sessionId === sessionId) : interrupted ?? [])
			.filter(({ taskId }) => !this.pending.has(taskId) && (!ids || ids.has(taskId)) && !existsSync(reportFile(this.paths, taskId)));
		const invalid = new Set(pending.filter((task) => !this.isCurrentTask(task)).map((task) => task.taskId));
		if (sessionId && invalid.size) updateTasks(this.paths, (tasks) => tasks.filter(({ taskId }) => !invalid.has(taskId)));
		for (const { taskId, ...task } of pending) {
			if (invalid.has(taskId)) continue;
			void this.queueTask(taskId, { ...task, cancellation: new AbortController(), resuming: true }, reportFile(this.paths, taskId)).catch(() => {});
		}
		this.replayHandovers();
		return pending.length - invalid.size;
	}

	private acceptTask(taskId: string, pending: QueuedTask, reportPath: string): Promise<void> {
		const { sessionId } = this.options;
		const verify = (tasks: StoredTask[]) => {
			if (tasks.some((task) => task.taskId === taskId)) throw new Error(`任务 ${taskId} 已存在`);
			if (this.hasPausedTask(pending.target, tasks)) throw new Error(`${pending.target} 还有暂停的任务，请回到原 Pi 会话说「继续」。`);
		};
		if (sessionId) {
			this.releaseTaskSession ??= lockTaskSession(this.paths, sessionId);
			const { cancellation: _cancellation, ...task } = pending;
			updateTasks(this.paths, (tasks) => {
				verify(tasks);
				return [...tasks, { ...task, sessionId, taskId }];
			});
		} else {
			verify(readTasks(this.paths));
		}
		return this.queueTask(taskId, pending, reportPath);
	}

	/** 和 talk 使用同一条执行链路，调用方可等待报告落盘。 */
	async executeTask(taskId: string, target: string, text: string, reportPath: string, assigner?: string, sender?: string): Promise<void> {
		this.assertOpen(target);
		if (this.pending.has(taskId)) throw new Error(`任务 ${taskId} 已存在`);
		await this.acceptTask(taskId, this.newPendingTask(target, text, assigner, sender), reportPath);
	}

	private queueTask(taskId: string, pending: QueuedTask, reportPath: string): Promise<void> {
		const { target } = pending;
		this.pending.set(taskId, pending);
		const previous = this.taskQueues.get(target);
		if (!this.assignedTasks.has(taskId)) {
			const assigner = pending.assigner ?? "boss";
			const assignerMember = pending.assigner ? this.team.members[pending.assigner] : undefined;
			const assignerLabel = pending.sender === "user" && !pending.assigner
				? "你"
				: assigner === "boss"
					? "boss"
					: this.codenameOf(assigner);
			this.assignedTasks.set(taskId, {
				taskId,
				target,
				assigner,
				assignerLabel,
				assignerDepartment: pending.assignerDepartment ?? assignerMember?.department,
				assignerGeneration: pending.assignerGeneration ?? assignerMember?.generation,
				text: pending.text,
				state: previous && this.isWriteTask(target) ? "queued" : "active",
				reportPath,
				createdAt: Date.now(),
			});
			this.saveAssignedTasks();
		}
		const tracked = (previous?.catch(() => {}) ?? Promise.resolve())
			.then(() => this.executeTaskBody(taskId, pending, reportPath))
			.finally(() => {
				if (this.pending.get(taskId) === pending) this.pending.delete(taskId);
				if (this.taskPromises.get(taskId) === tracked) this.taskPromises.delete(taskId);
				if (this.taskQueues.get(target) === tracked) this.taskQueues.delete(target);
				this.draining.delete(tracked);
			});
		this.draining.add(tracked);
		this.taskPromises.set(taskId, tracked);
		this.taskQueues.set(target, tracked);
		return tracked;
	}

	private isolationVerdict(target: string, forceIsolate = false) {
		return this.worktrees.isolationVerdict(target, this.pending.values(), (name) => this.isWriteTask(name), forceIsolate);
	}

	private isolateFor(taskId: string, target: string, verdict = this.isolationVerdict(target), existing?: WorktreeRecord) {
		return this.worktrees.isolateFor(taskId, target, this.team, verdict, existing);
	}

	/** 这条活是不是写任务（按角色判：只有 worker 的活会改文件）。 */
	private isWriteTask(target: string): boolean {
		return this.team.members[target]?.role === "worker";
	}

	/** 当前还活着的隔离 checkout（验收、`/steward worktrees` 用）。 */
	worktreeList(): WorktreeRecord[] {
		return this.worktrees.worktreeList();
	}

	/** 某个任务的隔离 checkout（没有则 undefined）。 */
	worktreeOf(taskId: string): WorktreeRecord | undefined {
		return this.worktrees.worktreeOf(taskId);
	}

	private async releaseWorktree(member: string): Promise<void> {
		await this.worktrees.releaseWorktree(member);
	}

	/**
	 * boss 验收一条隔离任务：先看它到底改了什么，再由 boss 决定合不合。
	 *
	 * 返回的 `diff` 是「相对基线分支」的缩略文本，进回执给 boss 看；
	 * 不自动合并——合并是 `mergeWorktree()` 的事，得有人（boss）明确要求。
	 */
	inspectWorktree(taskId: string): { ok: boolean; message: string; diff?: string } {
		return this.worktrees.inspectWorktree(taskId);
	}

	/**
	 * 合并一条隔离任务回基线分支，成功后清理现场。
	 *
	 * 失败（冲突）时**不删现场**：worktree 与分支都留着，`message` 里写明到哪里看。
	 */
	mergeWorktree(taskId: string): { ok: boolean; message: string } {
		const result = this.worktrees.mergeWorktree(taskId);
		if (result.ok) {
			try {
				markFactMerged(this.paths, taskId);
			} catch {
				// 合并已完成，事实状态更新失败不影响结果。
			}
			try {
				writeRepoSkeleton(this.paths);
			} catch {
				// 合并已完成，刷新代码骨架失败不影响结果。
			}
		}
		return result;
	}

	/** 丢掉一条隔离任务（不合并）：成员跑完了但 boss 不要这份改动。 */
	discardWorktree(taskId: string): { ok: boolean; message: string } {
		const result = this.worktrees.discardWorktree(taskId);
		if (result.ok) {
			try {
				removeFact(this.paths, taskId);
			} catch {
				// 清理已完成，事实状态更新失败不影响结果。
			}
		}
		return result;
	}

	/** 阶段 1：处理批派屏障、主目录写者互斥与 worktree 分配/恢复，返回执行上下文或 undefined（已取消）。 */
	private async prepareTaskWorkspace(
		taskId: string,
		pending: QueuedTask,
		active: () => boolean,
	): Promise<{
		member: Member;
		startedAt: number;
		prior: TaskStart | undefined;
		isolation: ReturnType<StewardRuntime["isolateFor"]>;
		releaseMainWriter: (() => void) | undefined;
	} | undefined> {
		const { target } = pending;
		this.reload();
		if (this.isWriteTask(target)) {
			// 同一轮派出的写任务一起决定工作目录。
			await (this.dispatchBatch ??= nextTurn().then(() => { this.dispatchBatch = undefined; }));
		}
		if (!active() || this.closing) return undefined;
		if (this.worktrees.isBound(target)) await this.releaseWorktree(target);
		while (active() && this.isWriteTask(target) && !pending.isolate && !pending.reworkWorktree && this.mainWriter) {
			await this.mainWriter;
		}
		this.reload();
		const member = this.team.members[target];
		if (!active() || this.closing || !member || (member.generation ?? 1) !== pending.generation) return undefined;

		const prior = pending.started;
		const savedCheckout = prior?.worktree;
		const existing = pending.reworkWorktree ?? (pending.resuming && (!prior || savedCheckout) ? this.worktreeOf(taskId) : undefined);
		if (!pending.reworkWorktree && savedCheckout && (existing?.path !== savedCheckout.path || existing.createdAt !== savedCheckout.createdAt)) {
			throw new Error(`无法恢复原任务的 worktree：${savedCheckout.path}`);
		}
		const startedAt = prior?.at ?? Date.now();
		this.tracker.begin(target, taskId);
		this.options.onChange?.();

		let isolation: ReturnType<StewardRuntime["isolateFor"]> = { isolation: false, reason: "" };
		let releaseMainWriter: (() => void) | undefined;
		if (this.isWriteTask(target) || existing) {
			const verdict = this.isolationVerdict(target, Boolean(pending.isolate || pending.reworkWorktree));
			this.writers.set(taskId, target);
			if (existing || (!prior && verdict.isolation)) {
				isolation = this.isolateFor(taskId, target, verdict, existing);
			} else if (verdict.branch) {
				this.mainWriter = new Promise<void>((resolve) => {
					releaseMainWriter = () => {
						this.mainWriter = undefined;
						resolve();
					};
				});
			}
		}
		if (!prior) {
			const worktree = isolation.isolation ? { path: isolation.record.path, createdAt: isolation.record.createdAt } : undefined;
			const started: TaskStart = { at: startedAt, worktree };
			if (this.options.sessionId) {
				updateTasks(this.paths, (tasks) => tasks.map((task) => task.taskId === taskId ? { ...task, started } : task));
			}
			pending.started = started;
		}
		return { member, startedAt, prior, isolation, releaseMainWriter };
	}

	/** 阶段 2：生成发给成员的极简触发消息（黑板、团队、笔记、共享事实与任务详情均由成员 `[STEWARD ACTIVE]` 动态块承载）。 */
	private composeTaskPrompt(
		taskId: string,
		pending: QueuedTask,
		member: Member,
		prior: TaskStart | undefined,
	): { prompt: string; nextSnapshot: SnapshotMemory } {
		if (pending.reworkPrompt) {
			return {
				prompt: pending.reworkPrompt,
				nextSnapshot: { generation: member.generation ?? 1 },
			};
		}
		const trigger = prior
			? `继续原任务 ${taskId}（先核对中断前的操作结果，完整任务与背景见下方最新状态块 [TASKS]）`
			: `新增任务 ${taskId}（详情见下方最新状态块 [TASKS]）`;
		return {
			prompt: messageFrom(pending.sender, trigger),
			nextSnapshot: { generation: member.generation ?? 1 },
		};
	}

	/** 阶段 3：任务结算——写报告、清理任务账本、记指标、写共享事实并路由回执。 */
	private settleTaskOutcome(input: {
		taskId: string;
		pending: QueuedTask;
		reportPath: string;
		startedAt: number;
		memberRole: Role;
		memberDepartment: string;
		memberModel: string | undefined;
		beforeUsage: { usage: MemberUsage; cost: MemberCost };
		isolation: ReturnType<StewardRuntime["isolateFor"]>;
		beforeMainTree: WorkingTreeSnapshot | undefined;
		outcome: TaskOutcome;
		cleanupWarning: string | undefined;
		retries: number;
	}): void {
		const { taskId, pending, reportPath, startedAt, isolation, outcome, cleanupWarning } = input;
		const { target, text, assigner } = pending;
		const route = assigner ?? "boss";
		const record = isolation.isolation ? isolation.record : undefined;
		const reply = outcome.text;
		const error = outcome.status === "failed" ? (outcome.error ?? "failed") : undefined;

		// 任务失败后回到 idle；状态只保留短摘要，报告保留详细错误（报告 H4）。
		this.tracker.finish(target, error ? `last task failed: ${error}` : undefined);
		this.pending.delete(taskId);
		const assigned = this.assignedTasks.get(taskId);
		const alreadyReportedDone = assigned?.reportedDone === true;
		if (assigned && !error) {
			assigned.state = "pending_review";
			if (reply.trim()) assigned.lastReportText = reply;
			this.saveAssignedTasks();
		} else if (assigned && error) {
			// 执行异常失败：保留在任务表待上级处理或 cancel，记下错误。
			assigned.lastReportText = `失败：${error}`;
			this.saveAssignedTasks();
		}
		void this.syncMemberContext(target, true).catch(() => {});

		const finishedAt = Date.now();
		const body = renderReport({
			taskId,
			member: target,
			task: text,
			reply,
			error,
			startedAt,
			finishedAt,
			sessionFile: this.pool.sessionOf(target) ?? sessionFile(this.paths, target),
			selfEdits: this.planState.selfEditCount,
			outcome,
			cleanupWarning,
		});
		let reportError: string | undefined;
		if (!this.closing) {
			const tmp = `${reportPath}.${process.pid}.tmp`;
			try {
				mkdirSync(this.paths.reports, { recursive: true });
				writeFileSync(tmp, body, "utf8");
				renameSync(tmp, reportPath);
			} catch (err) {
				reportError = (err as Error).message;
			}
			if (this.options.sessionId) {
				try {
					updateTasks(this.paths, (tasks) => tasks.filter((task) => task.taskId !== taskId));
				} catch {
					// 任务已结算，任务记录清理失败也继续投递回执。
				}
			}
			try {
				const afterUsage = this.usageOf(target);
				appendTaskMetric(this.paths, {
					version: 1,
					taskId,
					member: target,
					codename: this.codenameOf(target),
					role: input.memberRole,
					department: input.memberDepartment,
					status: outcome.status,
					startedAt,
					finishedAt,
					durationMs: Math.max(0, finishedAt - startedAt),
					usage: usageDelta(input.beforeUsage.usage, afterUsage.usage),
					cost: Math.max(0, afterUsage.cost - input.beforeUsage.cost),
					worktree: Boolean(record),
					retries: input.retries,
					...(input.memberModel ? { model: input.memberModel } : {}),
				});
			} catch {
				// 指标落盘失败不阻断回执投递。
			}
		}
		this.options.onChange?.();

		const summary = summarizeReceipt(reply, error, taskId, basename(reportPath));
		// 对话里一律用代号称呼人；name 是文件系统用的 id，不该露给用户看。
		const who = this.codenameOf(target);
		if (!this.closing && !error && reply.trim()) {
			try {
				const touchedFiles = record
					? listChangedFiles(record.path, record.baseCommit)
					: input.beforeMainTree
						? diffWorkingTreeSnapshot(this.cwd, input.beforeMainTree)
						: undefined;
				recordFact(
					this.paths,
					buildSharedFact({
						taskId,
						member: target,
						codename: who,
						taskText: text,
						reply,
						reportFileName: basename(reportPath),
						worktreeBranch: record?.branch,
						touchedFiles,
					}),
				);
				this.broadcastMemberContexts(false);
			} catch {
				// 共享事实写入失败不阻断回执投递。
			}
		}
		const reportNote = reportError ? `，报告未能落盘：${reportError}` : route === "boss" ? `, report ${basename(reportPath)}` : "";
		const routeNote = route === "boss" ? "" : `, 回执给你 ${this.codenameOf(route)}：汇总后上报 boss`;
		const header = `[reply from ${who}] (task ${taskId}${routeNote}${reportNote})`;
		// 隔离的任务：告诉收件人改动在哪里、还等着验收（不自动合并 —— 合并是 boss 的决定）。
		const isolationNote = record
			? `\n\n[worktree] 改动在 ${record.path}（分支 ${record.branch}，基线 ${record.base}），等 boss 验收后用 worktree 工具（taskId: "${taskId}"）或 /steward worktree merge ${taskId} 合并`
			: isolation.reason
				? `\n\n[worktree] ${isolation.reason}`
				: "";
		const finishReminder = !error && !alreadyReportedDone && assigned
			? `\n\n[steward] 任务 ${taskId} 尚未结单，确认无误请调 finish_task({ taskId: "${taskId}" })，需修改请用 talk 打回。`
			: "";
		if (!this.closing && !alreadyReportedDone) {
			const warning = cleanupWarning ? `\n\n[worktree] ${cleanupWarning}` : "";
			this.emitViz({
				kind: "message",
				from: target,
				fromLabel: this.codenameOf(target),
				to: route,
				toLabel: route === "boss" ? "boss" : this.codenameOf(route),
				messageKind: "receipt",
				ok: !error,
				taskId,
				summary: error ? `失败：${error}` : summary,
			});
			this.deliverReceipt(route, `${header}\n${summary}${isolationNote}${warning}${finishReminder}`, {
				from: this.codenameOf(target),
				taskId,
				department: pending.assignerDepartment,
				generation: pending.assignerGeneration,
				urgent: Boolean(error || cleanupWarning),
			});
		}
	}

	private async executeTaskBody(taskId: string, pending: QueuedTask, reportPath: string): Promise<void> {
		const { target, cancellation } = pending;
		const active = () => !this.stopped && !cancellation.signal.aborted && this.pending.get(taskId) === pending;
		if (!active() || this.closing) return;

		let startedAt = Date.now();
		let releaseMainWriter: (() => void) | undefined;
		let isolation: ReturnType<StewardRuntime["isolateFor"]> = { isolation: false, reason: "" };
		let outcome: TaskOutcome = { status: "failed", text: "", error: "not started" };
		let cleanupWarning: string | undefined;
		let retries = 0;
		let beforeUsage = this.usageOf(target);
		let memberRole: Role = "worker";
		let memberDepartment = "";
		let memberModel: string | undefined;
		let beforeMainTree: WorkingTreeSnapshot | undefined;
		try {
			const prepared = await this.prepareTaskWorkspace(taskId, pending, active);
			if (!prepared) return;
			const { member, prior } = prepared;
			startedAt = prepared.startedAt;
			isolation = prepared.isolation;
			releaseMainWriter = prepared.releaseMainWriter;
			memberRole = member.role;
			memberDepartment = member.department;
			memberModel = resolveMemberModelConfig(member, this.config, this.defaultModel).model;
			beforeUsage = this.usageOf(target);

			const { prompt, nextSnapshot } = this.composeTaskPrompt(taskId, pending, member, prior);
			const assigned = this.assignedTasks.get(taskId);
			if (assigned) {
				assigned.state = "active";
				if (isolation.isolation) assigned.worktreeBranch = isolation.record.branch;
				this.saveAssignedTasks();
			}
			await this.syncMemberContext(target, true);
			if (isolation.isolation) await this.pool.setMemberDir(target, isolation.record.path, isolation.lockFile);
			else if (this.isWriteTask(target)) beforeMainTree = snapshotWorkingTree(this.cwd);
			if (!active()) return;
			try {
				outcome = await this.pool.runTask(
					target,
					prompt,
					this.config.taskTimeoutMs,
					cancellation.signal,
					this.config.maxTaskDurationMs,
				);
			} catch {
				if (!active()) return;
				retries += 1;
				this.tracker.markDead(target);
				outcome = await this.pool.runTask(
					target,
					prompt,
					this.config.taskTimeoutMs,
					cancellation.signal,
					this.config.maxTaskDurationMs,
				);
			}
			if (outcome.status !== "failed") {
				this.memberSnapshots.set(target, nextSnapshot);
			}
		} catch (error) {
			outcome = { status: "failed", text: "", error: (error as Error).message };
		} finally {
			if (isolation.isolation && !this.stopped) {
				try {
					await this.releaseWorktree(target);
				} catch (error) {
					cleanupWarning = `成员目录未能复位：${(error as Error).message}。隔离目录仍受保护，待成员离开后再验收。`;
				}
			}
			this.writers.delete(taskId);
			releaseMainWriter?.();
			if (cancellation.signal.aborted && !this.stopped && this.tracker.get(target)?.taskId === taskId) {
				this.tracker.finish(target, "cancelled");
			}
		}
		if (!active()) return;
		this.settleTaskOutcome({
			taskId,
			pending,
			reportPath,
			startedAt,
			memberRole,
			memberDepartment,
			memberModel,
			beforeUsage,
			isolation,
			beforeMainTree,
			outcome,
			cleanupWarning,
			retries,
		});
		// 结算搭车在本次非写回合上的其他并行任务（未自行 report(done) 时生成兜底报告与回执）。
		for (const otherId of [...this.concurrentTasks]) {
			const otherPending = this.pending.get(otherId);
			if (!otherPending || otherPending.target !== target) continue;
			this.concurrentTasks.delete(otherId);
			this.pending.delete(otherId);
			if (otherPending.cancellation.signal.aborted || this.closing || this.stopped) continue;
			const otherAssigned = this.assignedTasks.get(otherId);
			const otherReportPath = otherAssigned?.reportPath ?? reportFile(this.paths, otherId);
			this.settleTaskOutcome({
				taskId: otherId,
				pending: otherPending,
				reportPath: otherReportPath,
				startedAt: otherAssigned?.createdAt ?? otherPending.acceptedAt,
				memberRole,
				memberDepartment,
				memberModel,
				beforeUsage: this.usageOf(target),
				isolation: { isolation: false, reason: "" },
				beforeMainTree: undefined,
				outcome,
				cleanupWarning: undefined,
				retries: 0,
			});
		}
	}

	private notifyStuck(status: MemberStatus): void {
		if (this.closing || this.stopped || this.stoppingMembers.has(status.name)) return;
		const member = this.reload().members[status.name];
		if (!member) return;
		const task = status.taskId ? this.pending.get(status.taskId) : undefined;
		const route = task ? (task.assigner ?? "boss") : upOf(this.team, member);
		const taskLabel = status.taskId ? `（任务 ${status.taskId}）` : "";
		const text = `成员 ${member.codename} 可能卡住了${taskLabel}：${status.note ?? "长时间没有进展"}。请检查任务是否仍在执行。`;
		if (route === "boss") this.planState.pushStall(text);
		this.emitViz({
			kind: "message",
			from: "system",
			to: route,
			toLabel: route === "boss" ? "boss" : this.codenameOf(route),
			messageKind: "system",
			taskId: status.taskId,
			summary: text,
		});
		this.deliverReceipt(route, messageFrom("steward", text), {
			from: "steward",
			taskId: status.taskId,
			department: task?.assignerDepartment,
			generation: task?.assignerGeneration,
			urgent: true,
		});
	}

	/**
	 * 回执和任务告警的逐级投递。
	 *
	 * - `boss`：走 `deliverToBoss`，照旧变成 boss 对话里的一条 `[reply from X]`；
	 * - 成员（派活的主管）：以 `pool.insert` 推进它的会话（followUp），空闲时会**立刻醒来**
	 *   把回执读进去、汇总后再 report 上来 —— 这就是「谁派的活回执先回给谁」。
	 *   用 `say` 只写不醒，空闲主管会一直不汇总，回执就掉在半路（审计指出）。
	 * - 收件人中途被开除：退回 boss，别让回执掉进空洞。
	 */
	deliverReceipt(
		route: string,
		text: string,
		meta: { from?: string; taskId?: string; department?: string; generation?: number; urgent?: boolean } = {},
	): void {
		const urgent = meta.urgent === true;
		const intercepted = this.waitBarriers.intercept(route, {
			taskId: meta.taskId,
			from: meta.from,
			department: meta.department,
			text,
			urgent,
		});
		if (intercepted.action === "buffered") return;
		const payload = intercepted.action === "flush" ? intercepted.text : text;
		const isUrgent = intercepted.action === "flush" ? intercepted.urgent : urgent;
		if (route === "boss") {
			this.deliverBossDirect(payload, isUrgent);
			return;
		}
		this.deliverMemberDirect(route, payload, meta);
	}

	private deliverMemberDirect(
		route: string,
		text: string,
		meta: { from?: string; taskId?: string; department?: string; generation?: number } = {},
	): void {
		const recipient = this.reload().members[route];
		let department = meta.department;
		if (!department) {
			try {
				department = departmentOfVacated(loadHandover(this.paths), route);
			} catch (error) {
				this.options.onWarning?.(`交接簿无法读取，已保留原文件：${(error as Error).message}`);
			}
		}
		const item = { kind: "receipt" as const, from: meta.from ?? "?", to: route, taskId: meta.taskId, text };
		if (recipient && !this.stoppingMembers.has(route) && !this.hasPausedTask(route) && (meta.generation === undefined || recipient.generation === meta.generation)) {
			void this.pool.insert(route, text).catch(() => this.queueHandover(department, item));
			return;
		}
		this.queueHandover(department, item);
	}

	private queueHandover(department: string | undefined, item: Omit<HandoverItem, "id" | "at">): void {
		if (this.closing || this.stopped) return;
		let saved: ReturnType<typeof pushHandover>;
		try {
			saved = department ? pushHandover(this.paths, department, item) : undefined;
		} catch (error) {
			// 锁定被另一个实例短暂占用时不能把汇报丢了：原文直接交给 boss。
			this.announceToBoss(`${item.text}\n\n[交接] 「${department}」的交接框暂时打不开（${(error as Error).message}），这条消息先交给你处理。`);
			return;
		}
		this.emitViz({
			kind: "message",
			from: "system",
			to: "boss",
			messageKind: "system",
			department,
			summary: saved
				? `交接入库「${department}」(${saved.id})：${item.from}`
				: `收件人不可用，交接兜底转给 boss：${item.from}`,
		});
		this.announceToBoss(saved
			? `${item.text}\n\n[交接] 消息已保存到「${department}」（${saved.id}），将交给现任部长。`
			: `${item.text}\n\n[交接] 收件人当前不可用，这条消息交给你处理。`);
		if (department && saved) void this.deliverHandover(department);
	}

	/** 清理中和停活中的成员不再接活。 */
	private assertOpen(target: string): void {
		if (this.closing) throw new Error("steward 正在清理（/steward clear 进行中），不再接新任务");
		if (this.stopped) throw new Error("steward 已关闭，不再接新任务");
		if (this.stoppingMembers.has(target)) throw new Error(`${target} 正在停活，不再接新任务`);
	}

	/** 成员的对外称呼：codename 优先，缺了才退回 name。 */
	codenameOf(name: string): string {
		const member = this.team.members[name];
		return member?.codename?.trim() || name;
	}

	/** 成员交接笔记（boss 写）。 */
	writeNotes(name: string, content: string): string {
		assertSafeName(name, "member name");
		const path = notesFile(this.paths, name);
		mkdirSync(this.paths.notes, { recursive: true });
		writeFileSync(path, content, "utf8");
		void this.syncMemberContext(name, true).catch(() => {});
		this.emitViz({
			kind: "message",
			from: "boss",
			fromLabel: "boss",
			to: name,
			toLabel: this.codenameOf(name),
			messageKind: "note",
			summary: content,
		});
		return path;
	}

	readNotes(name: string): string | undefined {
		const path = notesFile(this.paths, name);
		return existsSync(path) ? readFileSync(path, "utf8") : undefined;
	}

	/**
	 * 投递一条 report。
	 *
	 * - 带 `taskId` 且任务属于该成员时：
	 *   - `kind === "done"` 将任务置为 `pending_review` 并记录交付正文，唤醒派活人验收并调用 `finish_task`；
	 *   - 除显式合法越级外，精准路由回该任务的派活人（如某部门部长或 boss）。
	 * - 越级 `to: "boss"`：
	 *   - `reviewer` / `planner` / `manager` / 直属 boss 随时可发给 boss；
	 *   - 部门内普通 `worker` 仅当 `severity === "critical"` 且携带非空 `reason` 时放行，并抄送本部门在岗部长。
	 */
	private deliverReport(sender: Member, event: ReportEvent): void {
		const isProgress = event.reportKind === "progress";
		const isDone = event.reportKind === "done";
		const urgent = !isProgress;
		const from = sender.codename;
		const dept = sender.department;

		const roleCanAlwaysEscalate = sender.role === "reviewer" || sender.role === "planner";
		const workerCriticalEscalate =
			event.escalate &&
			sender.role === "worker" &&
			event.severity === "critical" &&
			Boolean(event.reason?.trim());
		const escalate = event.escalate && (roleCanAlwaysEscalate || workerCriticalEscalate);

		// 若关联了本人的任务，更新其待验收状态并按任务派活人路由。
		const linkedTask = event.taskId ? this.assignedTasks.get(event.taskId) : undefined;
		const taskMatchesSender = Boolean(linkedTask && linkedTask.target === sender.name);
		if (taskMatchesSender && linkedTask && isDone) {
			linkedTask.state = "pending_review";
			linkedTask.lastReportText = event.text;
			linkedTask.reportedDone = true;
			this.saveAssignedTasks();
			if (event.taskId && this.concurrentTasks.delete(event.taskId)) {
				this.pending.delete(event.taskId);
				if (this.options.sessionId) {
					try {
						updateTasks(this.paths, (tasks) => tasks.filter((t) => t.taskId !== event.taskId));
					} catch {
						// 账本清理失败不阻断交卷投递。
					}
				}
			}
			void this.syncMemberContext(sender.name, true).catch(() => {});
		}

		// 计算目标收件人：合法越级 → boss；否则有绑定任务 → 任务派活人；否则直属上级。
		// 注意：部门内普通成员（非 manager 且有 dept）无任务绑定时，即便部长已缺位（upOf 返回 "boss"），
		// 也必须走部门交接档，不能绕过交接直发 boss。
		const directToBoss = !dept || sender.role === "manager";
		const shouldGoBoss = escalate || (taskMatchesSender && linkedTask?.assigner === "boss") || (!taskMatchesSender && directToBoss);
		const routeTarget = shouldGoBoss
			? "boss"
			: taskMatchesSender && linkedTask
				? linkedTask.assigner
				: upOf(this.team, sender);

		const taskTag = event.taskId ? ` (task ${event.taskId})` : "";
		const doneHint = isDone && event.taskId
			? `\n\n[steward] 对方已提交验收，确认无误请调 finish_task({ taskId: "${event.taskId}" }) 结单；如需修改请用 talk 打回。`
			: "";

		if (shouldGoBoss) {
			this.emitViz({
				kind: "message",
				from: sender.name,
				fromLabel: from,
				to: "boss",
				toLabel: "boss",
				messageKind: escalate ? "escalate" : "report",
				...(event.taskId ? { taskId: event.taskId } : {}),
				department: dept || undefined,
				summary: event.text,
			});
			const criticalNote = workerCriticalEscalate ? ` · 紧急越级原因：${event.reason!.trim()}` : "";
			const header = isDone
				? `[report/done from ${from}]${taskTag} (提交验收给 boss${criticalNote})`
				: isProgress
					? `[progress from ${from}]${taskTag} (${escalate ? "越级阶段进展" : "阶段进展"} · 仍在执行中${criticalNote})`
					: `[reply from ${from}]${taskTag} (${escalate ? "越级上报" : "上报给 boss"}${criticalNote})`;
			this.announceToBoss(`${header}\n${event.text}${doneHint}`, urgent);

			// 部门内普通 worker 紧急越级上报 boss 时，抄送一份给本部门在岗部长。
			if (workerCriticalEscalate && dept) {
				const mgrName = upOf(this.team, sender);
				const mgr = mgrName !== "boss" && !this.stoppingMembers.has(mgrName) ? this.team.members[mgrName] : undefined;
				if (mgr && !this.hasPausedTask(mgr.name)) {
					const ccText = `[抄送 · 紧急越级上报 from ${from}] (已越级上报 boss · 原因：${event.reason!.trim()})\n${event.text}`;
					void this.pool.insert(mgr.name, ccText).catch(() => {});
				}
			}
			return;
		}

		const recipient = routeTarget !== "boss" && !this.stoppingMembers.has(routeTarget)
			? this.team.members[routeTarget]
			: undefined;
		const targetDept = recipient?.department || (taskMatchesSender ? linkedTask?.assignerDepartment : undefined) || dept;
		this.emitViz({
			kind: "message",
			from: sender.name,
			fromLabel: from,
			to: recipient?.name ?? (targetDept ? `dept:${targetDept}` : "boss"),
			toLabel: recipient?.codename ?? (targetDept ? `${targetDept}收件箱` : "boss"),
			messageKind: "report",
			...(event.taskId ? { taskId: event.taskId } : {}),
			department: targetDept || undefined,
			summary: event.text,
		});
		const recipientLabel = recipient?.codename ?? (targetDept ? `「${targetDept}」部长` : "boss");
		const header = isDone
			? `[report/done from ${from}]${taskTag} (提交验收给 ${recipientLabel})`
			: isProgress
				? `[progress from ${from}]${taskTag} (阶段进展给 ${recipientLabel} · 仍在执行中)`
				: `[reply from ${from}]${taskTag} (上报给 ${recipientLabel})`;
		const fullText = `${header}\n${event.text}${doneHint}`;
		const item = {
			kind: "report" as const,
			from,
			to: recipient?.name ?? routeTarget,
			...(event.taskId ? { taskId: event.taskId } : {}),
			text: fullText,
		};
		if (recipient && !this.hasPausedTask(recipient.name)) {
			// 阶段进展不打破汇聚屏障，也不被屏障吞掉：直接排队/空闲立即唤醒上级。
			const payload = urgent
				? (() => {
					const intercepted = this.waitBarriers.intercept(recipient.name, {
						taskId: event.taskId,
						from,
						department: targetDept,
						text: fullText,
						urgent: true,
					});
					return intercepted.action === "flush" ? intercepted.text : fullText;
				})()
				: fullText;
			void this.pool.insert(recipient.name, payload).catch(() => this.queueHandover(targetDept, { ...item, text: payload }));
			return;
		}
		this.queueHandover(targetDept, item);
	}

	private async handleMemberTalk(actor: MemberIdentity, event: TalkEvent): Promise<void> {
		const sender = this.reload().members[actor.name];
		if (!sender || sender.name === "boss" || (sender.generation ?? 1) !== actor.generation) return;
		const result = await this.sendTalk(actor.name, event.target, event.text);
		if (!result.ok) {
			await this.replyToManager(actor, result.message);
		}
	}

	private async handleMemberFinishTask(actor: MemberIdentity, event: FinishTaskEvent): Promise<void> {
		const sender = this.reload().members[actor.name];
		if (!sender || sender.name === "boss" || (sender.generation ?? 1) !== actor.generation) return;
		const result = await this.finishTask(actor.name, event.taskId, {
			outcome: event.outcome,
			summary: event.summary,
		});
		await this.replyToManager(actor, result.message);
	}

	/**
	 * 处理 manager 的派活请求。
	 *
	 * 所有管理动作**先过 `authorize()`**（报告 H2：以前 hire/fire/note/talk 各写一套
	 * 校验，于是能给别的部门招人、能解雇别的部门的人）。授权在落盘与派活之前，
	 * 所以越权请求不产生任何副作用。
	 */
	private async handleDelegate(actor: MemberIdentity, event: DelegateEvent): Promise<void> {
		try {
			await this.runDelegate(actor, event);
		} catch (error) {
			await this.replyToManager(actor, `请求未完成：${(error as Error).message}`);
		}
	}

	private async runDelegate(actor: MemberIdentity, event: DelegateEvent): Promise<void> {
		const manager = this.team.members[actor.name];
		if (!manager || manager.name === "boss" || (manager.generation ?? 1) !== actor.generation) return;
		if (event.hire?.length) {
			const department = manager.department;
			const result = await this.hire(
				event.hire.map((member) => ({ ...member, role: (member.role as Role | undefined) ?? "worker", department })),
				{ ...actor, department },
			);
			await this.replyToManager(actor, result.message);
			return;
		}
		if (event.fire?.length) {
			const targets = event.fire.map((name) => locate(this.team, name));
			for (const name of event.fire) {
				const verdict = authorize(this.team, { from: actor.name, action: "fire", target: name });
				if (!verdict.ok) {
					await this.replyToManager(actor, verdict.reason ?? "fire refused");
					return;
				}
			}
			const result = await this.fire(targets.map((target) => target!.name));
			await this.replyToManager(actor, result.message);
			return;
		}

		const verdict = authorize(this.team, { from: actor.name, action: "create_task", target: event.target });
		const target = verdict.ok ? locate(this.team, event.target) : undefined;
		if (!target) {
			await this.replyToManager(actor, verdict.reason ?? "create_task refused");
			return;
		}
		const brief = event.files || event.context || event.boundaries || event.verify || event.isolate
			? {
				files: event.files,
				context: event.context,
				boundaries: event.boundaries,
				verify: event.verify,
				...(event.isolate ? { isolate: true } : {}),
			}
			: undefined;
		const result = await this.createTask(target.name, event.task, manager.name, undefined, brief);
		const warn = result.warnings?.length ? `\n注意：${result.warnings.join("；")}` : "";
		const reverseTask = this.assignedTasksOf(manager.name).find((t) => t.assigner === target.name);
		const loopHint = reverseTask
			? `\n提示：你名下正有 ${target.codename} 派出的任务 ${reverseTask.taskId}；若本次是为了向对方交卷，下次直接调 report({ taskId: "${reverseTask.taskId}", kind: "done", text }) 即可。`
			: "";
		await this.replyToManager(actor, `已为 ${target.codename} 创建任务（task ${result.taskId}）；对方提交验收后请调用 finish_task 结单。${warn}${loopHint}`);
	}

	/** 给发起请求的那个成员会话投递结果。 */
	private async replyToManager(actor: MemberIdentity, text: string): Promise<void> {
		const member = this.reload().members[actor.name];
		if (!member || this.stopped || this.stoppingMembers.has(actor.name) || member.generation !== actor.generation || this.hasPausedTask(actor.name)) return;
		await this.pool.insert(member.name, messageFrom("steward", text)).catch(() => {});
	}

	/** 累计成员用量；事件入口负责隔离写盘失败。 */
	private absorbUsage(member: string, event: UsageEvent, generation?: number): void {
		const team = loadTeam(this.paths);
		const entry = team.members[member];
		if (!entry || (generation !== undefined && (entry.generation ?? 1) !== generation)) return;
		const usage = { ...ZERO_USAGE, ...event.usage };
		if (usage.total < (entry.usage?.total ?? 0)) return;
		entry.usage = usage;
		entry.cost = event.cost ?? 0;
		saveTeam(this.paths, team, { requireCurrent: true });
		this.team = team;
		this.teamStatKey = fileStatKey(this.paths.team);
	}

	/** `/steward cost` 的行：每成员累计 token、分项用量、费用与模型配置。 */
	costReport(): CostReportRow[] {
		this.reload();
		return Object.values(this.team.members)
			.map((member) => {
				const { usage, cost } = this.usageOf(member.name);
				const model = resolveMemberModelConfig(member, this.config, this.defaultModel).model;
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

	/** 读取 `.pi/steward/metrics.jsonl` 中持久化的任务级指标。 */
	taskMetrics(): TaskMetricRecord[] {
		return readTaskMetrics(this.paths);
	}

	/** 每成员累计用量（面板 / `/steward cost` 用）。 */
	usageOf(member: string): { usage: MemberUsage; cost: MemberCost } {
		const entry = this.team.members[member];
		return {
			usage: { ...ZERO_USAGE, ...(entry?.usage ?? {}) },
			cost: entry?.cost ?? ZERO_COST,
		};
	}

	/**
	 * 草案期这条 bash/powershell 命令能不能放行（只读命令放行，写命令拦）。
	 *
	 * 调研几乎全走 bash（`git log`、`rg`、`pnpm typecheck`），整条拦掉会把调研的路堵死，
	 * 而提示词正是要求它「先调研」。具体判定在 `readonly.ts`（保守：拿不准就当写）。
	 */
	allowsReadOnlyCommand(command: string): boolean {
		return isReadOnlyCommand(command);
	}

	/**
	 * 草案期这条 bash/powershell 命令能不能跑。
	 *
	 * **沙箱优先**：沙箱可用时，草案期的每一条 shell 命令都进 `bwrap --ro-bind / / …` 跑，
	 * 由内核保证写不动文件（`git log` / `rg` / `pnpm typecheck` 照常出结果）。
	 * 白名单**不是**快速通道：它只能判命令名与常见参数，判不出 `git grep -O'cmd'`、
	 * `less -o FILE`、`rg --pre`、`fd -x` 这一类隐藏在参数里的写/执行能力
	 * （审计就是拿这些打穿的）。为毫秒级开销留一条旁路不值得。
	 *
	 * 沙箱不可用（非 Linux / 没 bwrap / 容器禁 user namespace）→ 退回「严格白名单」：
	 * 只有 `isReadOnlyCommand()` 放行，其余一律拦。降级是安全的，不会因为没沙箱就敞开门。
	 *
	 * @returns `{ allow: true, argv }` 进沙箱跑；`{ allow: true }` 原样跑（仅无沙箱档）；
	 *          `{ allow: false }` 拦。
	 */
	shellGate(command: string | undefined, sandbox = sandboxAvailable(this.cwd)): { allow: boolean; argv?: string[] } {
		if (!command?.trim()) return { allow: false };
		// 沙箱可用 → **所有** shell 命令都进沙箱。白名单不做快速通道：它只能保证「这条命令
		// 名字听起来只读」，保证不了参数（审计用 `git grep -O'touch x'` 打穿过白名单档，
		// `less -o`、`rg --pre`、`fd -x` 都是同一类）。bwrap 的开销是毫秒级，没必要为它
		// 留一个「便宜但可能写文件」的旁路。
		if (sandbox) {
			const argv = sandboxCommand(command, this.cwd);
			if (argv) return { allow: true, argv };
		}
		// 沙箱不可用 → 退回严格白名单（只有这条命令名字和参数都像只读才放行，否则拦）。
		// 首批审批期间同样用这条闸：只读调研照常，写命令要等成员入册（那时沙箱通常已可用）。
		if (isReadOnlyCommand(command)) return { allow: true };
		return { allow: false };
	}

	/** 沙箱能不能用（面板/提示词要用这个数字说真话）。 */
	get sandboxed(): boolean {
		return sandboxAvailable(this.cwd);
	}

	/** boss 现在能不能自己动手改文件（草案期 / 取消后 / 收尾中都不行）。 */
	canEditFiles(): boolean {
		return this.blockedFromEditing() === undefined;
	}

	/** 计划是否未列出成员。团队是否已组建由花名册判断。 */
	planIsSoloOnly(): boolean {
		return this.planState.planIsSoloOnly();
	}

	/** 仅在没有已确认计划且允许编辑文件时提醒 boss 的修改操作。 */
	shouldWarnSelfEdit(): boolean {
		return this.blockedFromEditing() === undefined && this.planState.phase !== "confirmed";
	}

	/** 记录无计划约束的修改，调用方先用 `shouldWarnSelfEdit()` 判定。 */
	noteSelfEdit(tool: string, path?: string): void {
		this.planState.noteSelfEdit(tool, path);
	}

	/** 最近一次 boss 亲自动手的痕迹（给注入用；太旧就不提了）。 */
	recentSelfEdit(): { tool: string; path?: string } | undefined {
		return this.planState.recentSelfEdit();
	}

	get selfEdits(): number {
		return this.planState.selfEditCount;
	}

	/** 当前任务（`/steward <任务>` 的那句话）。接新任务时刷新本地仓库骨架并重置旧任务共享事实。 */
	setTask(task: string | undefined): void {
		if (task?.trim()) {
			writeRepoSkeleton(this.paths);
			clearFacts(this.paths);
		}
		this.restoreDraft(undefined, task ? "drafting" : "idle", task);
	}

	/**
	 * 把用户输入交给当前对话对象。
	 *
	 * 焦点是成员时，等待中的任务直接接收用户消息，沿用已有的 taskId 和报告；
	 * 其余输入按 talk 的同一套投递链路排队派活，实际说话人记为用户。
	 */
	async sayFocused(text: string): Promise<TalkResult> {
		const target = this.target;
		if (!target) throw new Error("focus 是 boss，不该走 sayFocused");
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
			await this.pool.insert(target, messageFrom("user", text));
			return { taskId, target, reply: "", reportPath: reportFile(this.paths, taskId) };
		}
		return this.talk(target, text, false, undefined, "user");
	}

	/** 当前对话对象（undefined = boss）。 */
	get focus(): string | undefined {
		return this.target;
	}

	/** 切换对话对象；传成员名，或 undefined / "boss" 回到 boss。 */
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

	/** 内部名优先，代号重名时要求用户明确选择。 */
	private memberTarget(want: string, command: "switch" | "stop" | "compact"): { member: Member } | { message: string } {
		const byName = this.team.members[want];
		if (byName) return { member: byName };
		const byCodename = Object.values(this.team.members).filter((member) => member.codename === want);
		if (byCodename.length > 1) {
			const names = byCodename.map((member) => member.name).join("、");
			return { message: `代号「${want}」有 ${byCodename.length} 个人在用（${names}）：请用内部 name，例如 /steward ${command} ${byCodename[0]?.name}` };
		}
		const [member] = byCodename;
		if (member) return { member };
		const known = Object.keys(this.team.members).join(", ") || "(none)";
		return { message: `没有这个成员：${want}（现有：${known}）` };
	}

	/** 草案阶段。 */
	get draftPhase(): DraftPhase {
		return this.planState.phase;
	}

	/** 当前草案（没有则 undefined）。 */
	get currentDraft(): PlanDraft | undefined {
		return this.planState.draft;
	}

	/**
	 * 草案期里 hire / talk 一律不可用。
	 *
	 * 返回拦截原因（给工具回话用）；允许则返回 undefined。
	 * 硬拦而不是软提示：软提示下模型会「先说计划再立刻招人」，等于没确认。
	 */
	blockedByDraft(): string | undefined {
		return this.planState.phaseBlock() ?? this.firstBatchBlock();
	}

	/**
	 * `hire` 工具的专用门禁。
	 *
	 * 与 `blockedByDraft()` 的区别只在最后一段：首批还没入册时**必须**放行 hire，
	 * 否则就自相矛盾了——「去申请组队」这件事本身被「还没组队」拦住。
	 * 但已经有一份待批准的申请时不必再立一份（覆盖旧申请等于悄悄改名单）。
	 */
	hireBlock(): string | undefined {
		return this.planState.phaseBlock() ?? this.pendingHireBlock();
	}

	private pendingHireBlock(): string | undefined {
		const pending = this.pendingApproval();
		if (pending) {
			const who = pending.members.map((m) => (m.codename ? `${m.name}（${m.codename}）` : m.name)).join("、");
			return `已经有一份待批准的雇佣申请（${pending.id}：${who}），正在等用户在审批框处理，暂勿重复提交。`;
		}
		return undefined;
	}

	/**
	 * 首批还没获批时的拦截原因；团队非空或申请已处理则为 undefined。
	 *
	 * 覆盖的是「计划确认了，但首批成员还在等用户点头」这段时间：
	 * 这时候派活只会得到「没有这个成员」，而 boss 真正的错误是先动手再等审批。
	 */
	firstBatchBlock(): string | undefined {
		if (Object.keys(this.team.members).length > 0) return undefined;
		const request = this.pendingApproval();
		if (request) return firstBatchNotice();
		// 没有申请、团队又空着：计划确认了就必须先发起组队（不许绕过审批自己开工）。
		if (this.planState.phase === "confirmed") {
			return "计划已确认，但团队还是空的：按计划调 hire 提交首批雇佣申请，等用户批准入册后再实施。";
		}
		return undefined;
	}

	/**
	 * `finish` 的门禁：收尾比改文件更容易把「什么都没做」记成完成。
	 *
	 * 除了既有的草案/首批两道闸，空团队 + `idle`（连计划都还没交）也要拦：
	 * 那时收尾等于把一张空花名册、没做过的活写成交付。
	 */
	finishBlock(): string | undefined {
		const why = this.blockedByDraft();
		if (why) return why;
		if (this.planState.phase === "idle" && Object.keys(this.team.members).length === 0) {
			return "还没有已确认的计划，团队也空着：先用 propose_plan 交编制计划、等用户确认，再按计划组队并实施，最后才收尾。";
		}
		return undefined;
	}

	/**
	 * 会改变仓库的动作在「没有已确认计划」或「首批未入册」时都拦下；允许则 undefined。
	 *
	 * 两个理由合在一个门里：前者是「计划没过目就动手」，后者是「组队没获批就开工」。
	 * 两者都只拦写与派活，只读调研照常放行（调研是出计划的前提）。
	 */
	blockedFromEditing(): string | undefined {
		const draft = this.blockedByDraft();
		const reason = draft ?? this.firstBatchBlock();
		if (!reason) return undefined;
		return `${reason}\n\n这一轮也**不要改文件**。${READ_ONLY_HINT}`;
	}

	/**
	 * 暂存草案（还没确认）。**先校验、再暂存**（报告 M4）。
	 *
	 * 校验不过就完全不改运行时状态（不设 draft、不动 phase），
	 * 否则一份坏草案会把 phase 卡在 drafting，后续 hire/talk 全被拦死。
	 */
	stageDraft(raw: unknown): { ok: true; draft: PlanDraft } | { ok: false; message: string } {
		return this.planState.stageDraft(raw);
	}

	/** 用户确认：落盘 plan.md + 写入运行时状态。 */
	confirmDraft(): { ok: true; path: string } | { ok: false; message: string } {
		return this.planState.confirmDraft();
	}

	/**
	 * 用户取消：明确记成 cancelled（报告 M4）。
	 *
	 * 取消不是「回到什么都不记得的 idle」：那是终态，hire/talk 继续被拦，
	 * 直到用户或 boss 交一份新草案。草案正文留在内存与 plan.draft.md 里，
	 * 方便用户说「刚才那版我想改成 X」。
	 */
	cancelDraft(): void {
		this.planState.cancelDraft();
	}

	/** 取消时间（面板/日志用）。 */
	get cancelledAtText(): string | undefined {
		return this.planState.cancelledAt;
	}

	/** 从会话 entry 恢复草案 / 已确认状态（压缩、切树、重启之后）。 */
	restoreDraft(draft: PlanDraft | undefined, phase: DraftPhase, task = draft?.task): void {
		this.planState.restoreDraft(draft, phase, task);
	}

	get currentTask(): string | undefined {
		return this.planState.task;
	}

	/**
	 * 本轮的 boss 状态块（注入用）。
	 *
	 * 返回 undefined = 这一轮不用注入。调用方把 undefined 交给 `LiveContext.apply`，
	 * 它会顺手清掉上一轮保留的副本。
	 */
	stewardState(): StewardState | undefined {
		return this.planState.buildState({
			team: this.team,
			statuses: this.tracker.all(),
			board: this.readBoard(),
			tasks: new Map([...this.pending].map(([id, job]) => [id, job.text])),
			lastRequest: this.lastRequest,
			revisionCount: this.tracker.revisionCount,
		});
	}

	/** 状态是否变过（没被注入块消费过的事件）。 */
	get stateDirty(): boolean {
		return this.planState.isDirty(this.tracker.revisionCount);
	}

	/** 收尾：不再催活。 */
	finish(): void {
		this.planState.finish();
	}

	get isFinished(): boolean {
		return this.planState.finished;
	}

	/** 读共享黑板（全队可见）。 */
	readBoard(): string {
		return readBoard(this.paths);
	}

	/** 写共享黑板：目标 / 约束 / 进度，立刻同步到全体成员最新的 `[STEWARD ACTIVE]` 状态块。 */
	writeBoard(content: string): string {
		const path = writeBoard(this.paths, content);
		this.broadcastMemberContexts(true);
		this.options.onChange?.();
		return path;
	}

	/** 供可视化快照读取当前在途与待验收任务的只读摘要。 */
	pendingTaskSummaries(): Map<string, { target: string; text: string; assigner?: string }> {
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

	private emitViz(event: VizEvent): void {
		try {
			this.options.onViz?.(event);
		} catch {
			// 可视化回调异常不得干扰主任务流程。
		}
	}

	/** 面板数据：一行一个成员。 */
	lines(): Array<{
		name: string;
		codename: string;
		role: string;
		department: string;
		state: string;
		currentTool?: string;
		lastText?: string;
		/** 已完成的原始输出行，切到某人时显示。 */
		recent?: string[];
		preview?: MemberStatus["preview"];
	}> {
		this.reload();
		return Object.values(this.team.members).map((member) => {
			const status = this.tracker.get(member.name);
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
			};
		});
	}
}

export { rolePrompt, upOf } from "../prompts/roles.js";
export { renderReport, withBoard, withNotes } from "./report.js";

type HireResult = { message: string; members: Member[]; requestId?: string } & (
	| { ok: true; status: "admitted" }
	| { ok: false; status: "pending" | "rejected" | "error" }
);
