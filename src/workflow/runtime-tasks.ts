import { existsSync, mkdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { assertSafeName, reportFile, sessionFile, taskBodyFile } from "../project/paths.js";
import { resolveMemberModelConfig } from "../rack/model-spec.js";
import { validateTalkText } from "../rack/rack-protocol.js";
import { formatTimeoutDiagnostic, redactCommandSecrets, type TaskOutcome, type TimeoutDiagnostic } from "../rack/host.js";
import { authorize, isSuperiorOf, locate } from "../team/authz.js";
import { ZERO_USAGE, type Member, type MemberCost, type MemberUsage, type Role } from "../team/types.js";
import {
	extractTaskGoal,
	findFileOverlaps,
	mergeTaskBrief,
	normalizeTaskTitle,
	toStoredBrief,
	type TaskBrief,
	type TaskPatchInput,
} from "./brief.js";
import { buildSharedFact, recordFact } from "./facts.js";
import { bossVisibleMembers, MEMBER_TASK_MAX_CHARS, type TaskLifecycleState } from "./inject.js";
import { appendTaskMetric, formatDuration, usageDelta } from "./metrics.js";
import { appendTaskHistory, readTaskHistory } from "./task-history.js";
import { clipText, makeTaskId, renderReport, summarizeReceipt, type SnapshotMemory } from "./report.js";
import {
	hasVisibleText,
	messageFrom,
	type AssignedTaskRecord,
	type FinishTaskResult,
	type QueuedTask,
	type ReloadTask,
	type RuntimeHost,
	type SendTalkResult,
	type TalkResult,
	type UpdatePlanResult,
	type UpdateTaskResult,
} from "./runtime-types.js";
import { safeStatusNote } from "./status.js";
import { readReportDigest } from "./suspend.js";
import {
	formatPlanReceipt,
	planCounts,
	renderPlanMarkdownSection,
	renderPlanTreeLines,
	validatePlanInput,
	type TaskPlanSnapshot,
} from "./task-plan.js";
import type { BufferedReceipt } from "./wait-barrier.js";
import {
	isTaskReportSettled,
	lockTaskSession,
	readTasks,
	reportStatKey,
	type StoredTask,
	type TaskStart,
} from "./task-journal.js";
import {
	readTaskLedger,
	toRunSnapshot,
	type TaskLedgerUnpersistedReason,
	type TaskStoreMutateOptions,
	type TaskStoreMutation,
} from "./task-store.js";
import {
	diffWorkingTreeSnapshot,
	inspectWorktreeValidity,
	listChangedFiles,
	snapshotWorkingTree,
	type WorkingTreeSnapshot,
	type WorktreeRecord,
} from "./worktree.js";

/** 检查正文中是否明确提到了某个编号/分支名（避免 t1 误命中 t10）。 */
function mentionsIdentifier(text: string, id: string): boolean {
	if (!id) return false;
	const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`).test(text);
}

/**
 * 这一轮的 pending 是否已经**真正就绪**：本轮的会话上下文已注入、隔离目录已切好。
 *
 * `started` 只代表「准备阶段开始跑」，它在切目录之前就置位；这一段窗口里往成员会话 insert 正文，
 * 会打进**还没切过去**的那一轮（主目录里跑到一半的回合）。所以正文只能在 `dirReady` 之后投递。
 * 字段只存内存、不落账本（`runtime-types.ts` 不在本轮改动范围，故用局部类型拓宽）。
 */
type PendingWithDir = QueuedTask & { dirReady?: boolean };

/** 一次返工激活的计划：要么把正文并进已存在的未启动 pending，要么新建可恢复的返工 pending。 */
type ReworkPlan = {
	pending: QueuedTask;
	/** 要交给成员的那份正文（`merge` 时是并进旧 pending 的合并正文，并进了活回合则是累加后的正文）。 */
	prompt: string;
	/** 隔离返工要切回的 worktree。 */
	wt?: WorktreeRecord;
	/** 正文已经并进某条 pending（新建的那条或锁内重取的活 pending）：不再新建入队，只回写正文。 */
	merge: boolean;
	/** 本轮只追加正文、置为 defer：账本不动，开跑的那一轮会从 `pending.reworkPrompt` 读到正文。 */
	appendOnly: boolean;
	/** 这条工单的报告路径（`queueTask` 失败时要用它回报）。 */
	reportPath: string;
};

/**
 * 返工动作的判定结果：**锁内按当前行**决定到底是哪一种，锁外只执行内存/投递。
 *
 * | 情形 | 判定 | 锁内动作 |
 * | --- | --- | --- |
 * | R1 全新返工 | `pending_review`（或可重派孤儿）且本进程没有它的 pending | state/reportedDone/generation/run 全写 |
 * | R2 待启动追加 | `pending_review`、pending 存在未启动、行有 run | 只 `run.reworkPrompt = 合并正文` |
 * | R2b 待启动但无 run | 同上但行没有 run | 只 `state=active`/`reportedDone=false`，不造 run |
 * | R3 原轮仍在跑（目录已就绪） | `pending_review`、pending 已启动且 `dirReady` | 只 state/reportedDone，generation/run 不动 |
 * | R4 隔离切目录 | `active` 且成员不在该 worktree 且本轮未就绪 | 未启动的 pending 才对齐 generation/run，活回合的 run 一律不动 |
 * | 窗口（任意 kind） | pending 已 `started` 但还没 `dirReady`（见 `PendingWithDir`） | 正文累加进 `pending.reworkPrompt`，并落进 `run.reworkPrompt`（崩溃边界）；判 `defer`，不投递 |
 * | R5 原地追加 | `active` 且已在该跑的位置（或非隔离） | 锁内什么都不写，根本不进 mutate |
 * | R6 行没了/归属不符 | 锁内读不到行或 target/assigner 不符 | 不计入成功；全部落这里就 `ok:false` |
 */
type ReworkKind = "R1" | "R2" | "R2b" | "R3" | "R4" | "R5" | "R6";
/**
 * 锁外怎么把正文送到成员手里 —— 由锁内按「行状态 + pending 绑的目录 + 成员当前目录 + 就绪位」判定，不靠 kind 反推：
 * 判据只看「这条 pending 有没有驱动者、目录是否就绪」，与成员此刻在哪个目录无关（目录由 `reworkWorktree` 在开跑时自己切）：
 * `started` 但未 `dirReady` → `defer`（那一轮还在切目录/注入上下文，正文并进 `reworkPrompt` 由它开跑时读）；
 * `started` 且 `dirReady` → `join`（原轮已经在正确的目录里跑，正文只能 steer 进那个回合）；
 * `taskPromises.has(id)` → `defer`（已排了独立回合，开跑时会读 `pending.reworkPrompt`）；
 * `concurrentTasks.has(id)` 且有 pending → `join`（正文当初是靠 insert 进别人那一轮的，没人再读 `pending.reworkPrompt`，
 * 既不能 `defer` 也不能 `schedule`，否则丢正文或双执行）；
 * 其余（没有 pending，或 pending 没有任何驱动者）→ `schedule`（新建的 pending 必须靠 `startRework` 真入队）。
 */
type ReworkDelivery = "schedule" | "join" | "defer";

/** 判投递方式只需要的几件事实：都是「此刻内存里能看到的状态」，锁内锁外取法相同。 */
/** `sendTalk` 一次投递里「没送到」的汇总：理由文案 + 涉及的 taskId。 */
type DeliveryMisses = { reasons: string[]; ids: Set<string>; ledger: Map<string, AssignedTaskRecord> };

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) {
		void promise.catch(() => {});
		return Promise.reject(new DOMException("The operation was aborted", "AbortError"));
	}
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => {
			void promise.catch(() => {});
			reject(new DOMException("The operation was aborted", "AbortError"));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

type DeliveryInput = {
	pending?: PendingWithDir;
	/** 这条 pending 已挂在独立回合上（`taskPromises` 有链）：它开跑时会读 `reworkPrompt`。 */
	hasTaskPromise: boolean;
	/** 这条 pending 的正文当初是 insert 进别人那一轮（`concurrentTasks` 有它）：没人会再读 `reworkPrompt`。 */
	hasConcurrent: boolean;
	/** 隔离返工要切回的 worktree。 */
	wtPath?: string;
	/** 成员此刻所在的目录（锁内必须重取）。 */
	memberDir?: string;
	/** 这一轮（`pending`）的目录/上下文是否已经就绪。 */
	dirReady: boolean;
};

/**
 * 正文该投到哪儿 —— **唯一判定入口**，锁内与锁外都调它，避免两处各写一份然后慢慢漂移。
 *
 * - `pending` 已 `started`：那一轮正在跑。目录就绪 → 直接 `join` 进去；还没就绪（窗口，见 `PendingWithDir`）
 *   → `defer`：正文并进 `pending.reworkPrompt`，由它开跑时读进提示词，此刻投递会打进还没切过去的会话；
 * - 已排独立回合（`taskPromises`）→ `defer`，等它自己开跑；
 * - 正文当初靠 insert 驱动（`concurrentTasks`）→ 只能再 `join` 一条，既不能 `defer`（没人读正文）也不能 `schedule`（双执行）；
 * - 没有 pending 但成员不在该 worktree → `schedule`：要新起一轮来切目录；
 * - 其余有 pending → `schedule`（真入队），完全没有 pending → `join`（纯对话，正文直接送一条）。
 */
function decideDelivery(input: DeliveryInput): ReworkDelivery {
	if (input.pending?.started !== undefined) return input.dirReady ? "join" : "defer";
	if (input.hasTaskPromise) return "defer";
	if (input.pending && input.hasConcurrent) return "join";
	if (!input.pending && input.wtPath && input.memberDir !== input.wtPath) return "schedule";
	return input.pending ? "schedule" : "join";
}

/** 窗口：这一轮已经 `started`，但目录/上下文还没就绪（正文只能并进 `reworkPrompt`）。 */
function inStartupWindow(pending: PendingWithDir | undefined): boolean {
	return pending?.started !== undefined && pending.dirReady !== true;
}
/** 起跑/收尾时锁内发现这一行已不属于本次调度：抛给上层做统一静默收尾（不写报告、不投递、不推状态）。 */
class OwnershipRefused extends Error {
	readonly reason: string;

	constructor(reason: string) {
		super(reason);
		this.reason = reason;
		this.name = "OwnershipRefused";
	}
}

/** 调度起跑窗口允许的行状态：write 任务排队时是 `queued`，其余是 `active`。 */
const START_STATES: readonly TaskLifecycleState[] = ["active", "queued"];
/** 收尾窗口允许的行状态：成员已 `report(done)` 会把行翻成 `pending_review`，那也是本次回合的合法终态。 */
const SETTLE_STATES: readonly TaskLifecycleState[] = ["active", "queued", "pending_review"];

type ReworkOutcome = {
	id: string;
	kind: ReworkKind;
	plan: ReworkPlan;
	delivery: ReworkDelivery;
	why?: string;
};

/** 把未落盘的英文 reason 翻成人话：调用方看到的必须是能行动的结论，不是裸码。 */
function describeUnpersistedReason(reason: TaskLedgerUnpersistedReason): string {
	switch (reason) {
		case "busy":
			return "另一个 Steward 进程正占用项目锁";
		case "read":
			return "任务账本损坏、读不出来";
		case "write":
			return "任务账本写盘失败";
		case "callback":
			return "返工写入撞上了另一个 Steward 进程的锁";
	}
}

/**
 * 任务生命周期与执行引擎控制器：
 * - 持久化统一未结单任务账本（`tasks.json` v2，跨前台按锁读改写）
 * - 建单（含非写并行防死锁）、返工重绑 worktree、取消中止、结单
 * - 三阶段执行管道（工作区准备 → 触发拼装 → 结算落盘与兜底回执）
 */
export class TaskController {
	private readonly host: RuntimeHost;
	/**
	 * 成员最近一次因超时被中止的脱敏现场（仅驻留内存，按 generation 隔离）。
	 * 下一次给同一成员派新单或打回返工时自动附带一次，避免成员只见到 `Command aborted` 而原样重跑死锁命令。
	 */
	private lastTimeoutByMember = new Map<string, { taskId: string; generation: number; error: string; detail: string }>();

	constructor(host: RuntimeHost) {
		this.host = host;
	}

	loadAssignedTasks(): void {
		this.host.taskStore.load();
	}

	reloadAssignedTasks(force = false): void {
		this.host.taskStore.reload(force);
	}

	/**
	 * 跨前台安全变更统一任务账本（`tasks.json` v2）：拿项目锁后读盘→局部变更→原子写盘→同步本进程内存。
	 *
	 * 账本没落盘时的两种语义（见 `TaskStore.mutate`）：
	 * - `strict: true`：抛 `TaskLedgerUnpersistedError`（调用方必须处理，如建单/结单/回滚删除）；
	 * - 非 strict：不抛，打一条 `onWarning` 并返回 `{ applied: false, reason }` —— 这些调用点几乎都在
	 *   成员进程与回执的 async 主流程里，抛出去会打断派活/交卷主链。
	 *
	 * 返回 `TaskStoreMutation<T>`：`applied: false` 表示这次变更**没有落盘**，调用方不得当成功用。
	 */
	mutateAssignedTasks<T>(
		mutate: (tasks: Map<string, AssignedTaskRecord>, markDirty: () => void) => T,
		options?: Omit<TaskStoreMutateOptions, "closing">,
	): TaskStoreMutation<T> {
		return this.host.taskStore.mutate(mutate, {
			...options,
			closing: this.host.closing,
			onUnpersisted: options?.onUnpersisted ?? ((message) => this.host.onWarning(message)),
		});
	}

	assignedTasksOf(name: string): AssignedTaskRecord[] {
		return this.host.taskStore.ofMember(name);
	}

	/**
	 * 任务被强停、取消或异常早退时的统一等待收口：
	 * - `mode="all"`（有 `waitBarrier`）：从屏障 `remaining` 摘除对应 `taskId`，全部收口时立刻释放；
	 * - `mode="any"`（无屏障，策略 A1）：只要派活人当前处于 `waiting`（且非暂停/停活/本人主动取消），
	 *   立刻发系统通知唤醒，避免空等满 1 小时兜底。
	 */
	private notifyWaitersTaskEnded(
		items: ReadonlyArray<{ taskId: string; target: string; assigner?: string }>,
		options: {
			kind: "done" | "cancelled";
			reason?: string;
			skipOwners?: ReadonlySet<string>;
			skipBarrierOwners?: ReadonlySet<string>;
		},
	): void {
		if (this.host.stopped || this.host.closing || items.length === 0) return;
		const ids = new Set(items.map((item) => item.taskId));
		const wokenOwners = new Set<string>();
		const barrierOwners = new Set<string>();
		// 1) mode="all" 屏障必须照既有语义结算（含 paused 成员经 releaseBarrierEntry → deliverMemberDirect 转交接簿）。
		for (const entry of this.host.waitBarriers.settle(ids, options.kind)) {
			barrierOwners.add(entry.owner);
			if (options.skipBarrierOwners?.has(entry.owner)) continue;
			this.releaseBarrierEntry(entry, items[0]!.taskId);
			wokenOwners.add(entry.owner);
		}
		if (this.host.isPaused) return;
		// 2) mode="any"（策略 A1）：对当前正处于 waiting 且无活跃屏障的派活人，按派活人合并后立刻唤醒。
		const byAssigner = new Map<string, Array<{ taskId: string; target: string }>>();
		for (const item of items) {
			const owner = item.assigner ?? "boss";
			if (owner === "user") continue;
			if (options.skipOwners?.has(owner) || options.skipBarrierOwners?.has(owner)) continue;
			if (barrierOwners.has(owner) || this.host.waitBarriers.has(owner)) continue;
			const isWaiting = owner === "boss"
				? this.host.bossState === "waiting"
				: this.host.tracker.get(owner)?.state === "waiting";
			if (!isWaiting) continue;
			if (owner !== "boss" && (this.host.stoppingMembers.has(owner) || this.host.pausedTarget(owner))) continue;
			const list = byAssigner.get(owner) ?? [];
			list.push({ taskId: item.taskId, target: item.target });
			byAssigner.set(owner, list);
		}
		for (const [owner, stoppedList] of byAssigner) {
			const remainingCount = [...this.host.pending.values()].filter((job) => (job.assigner ?? "boss") === owner).length;
			const label = options.kind === "done" ? "已结单" : "已停止/取消";
			const reasonNote = options.reason ? `（${options.reason}）` : "";
			const summary = stoppedList
				.map((entry) => `${entry.taskId}（${this.host.codenameOf(entry.target)}）`)
				.join("、");
			const tail = remainingCount > 0 ? `当前仍有 ${remainingCount} 项在途任务，请决定是否调整或继续等待。` : "当前已无其他在途任务，请决定下一步动作。";
			const notice = `[steward] 你派出的任务 ${summary} ${label}${reasonNote}。${tail}`;
			if (owner === "boss") {
				this.host.deliverBossDirect(notice, true);
			} else {
				this.host.deliverMemberDirect(owner, notice, {
					from: "steward",
					taskId: stoppedList[0]!.taskId,
					department: this.host.team.members[owner]?.department,
				});
			}
			wokenOwners.add(owner);
		}
		this.host.checkWaitStalls(wokenOwners);
	}

	cancelTasks(targets?: ReadonlySet<string>): number {
		let cancelled = 0;
		const interrupted: Array<{ taskId: string; target: string; assigner?: string }> = [];
		for (const [taskId, task] of this.host.pending) {
			if (targets && !targets.has(task.target)) continue;
			this.host.pending.delete(taskId);
			this.host.concurrentTasks.delete(taskId);
			task.cancellation.abort();
			interrupted.push({ taskId, target: task.target, assigner: task.assigner });
			cancelled += 1;
		}
		if (interrupted.length > 0) {
			this.notifyWaitersTaskEnded(interrupted, {
				kind: "cancelled",
				reason: "任务已停止",
				skipBarrierOwners: targets,
			});
		}
		return cancelled;
	}

	/**
	 * 暂停用停活：摘掉 pending / concurrentTasks 身份并 abort 信号，但**不动** `tasks.json`、
	 * `assigned-tasks.json` 与 `waitBarriers`（不发「任务已取消」通知，保留状态供 `resumeWork` 恢复）。
	 */
	pausePendingTasks(taskIds: ReadonlySet<string>): Promise<void>[] {
		const promises: Promise<void>[] = [];
		for (const [taskId, task] of [...this.host.pending]) {
			if (!taskIds.has(taskId)) continue;
			const running = this.host.taskPromises.get(taskId);
			if (running) promises.push(running);
			this.host.pending.delete(taskId);
			this.host.concurrentTasks.delete(taskId);
			if (!task.cancellation.signal.aborted) {
				task.cancellation.abort();
			}
		}
		return promises;
	}

	/**
	 * 只掐「结果通道」：**摘掉 pending 身份 + abort 信号 + 取消通知**，账本一个字不动。
	 *
	 * 与 `cancelTasks` 的区别在匹配键：这里按 **taskId** 精确，而不是按 `task.target` 名字匹配 ——
	 * 停活窗口里同名新代已经登记的 pending 绝不能被按名字波及。
	 * 为什么要连同 `pending` 身份一起摘：`queueTask` 里 `pending.set(taskId, pending)` 与
	 * `.then(() => this.executeTaskBody(taskId, pending, reportPath))` 捕获的是**同一个引用**，
	 * 而 `executeTaskBody` 开头 `const { target, cancellation } = pending;` 是惰性解构 ——
	 * 只 abort 信号、把旧对象留在 `pending` 里，复核失败后再在旧对象上换新 `AbortController`，
	 * 尚未开跑的已排队回合会在恢复后读到新 controller、`active()` 变真，**旧回合复活**。
	 * 所以这里就把旧身份摘干净（旧回合下次 checkpoint 必因 `pending.get(taskId) !== pending` 退出），
	 * 复核失败时由 `recoverQuiesced` 用**新对象**重新排队。
	 */
	quiesceTasks(taskIds: ReadonlySet<string>): number {
		let cancelled = 0;
		const interrupted: Array<{ taskId: string; target: string; assigner?: string }> = [];
		const stoppedTargets = new Set<string>();
		for (const [taskId, task] of [...this.host.pending]) {
			if (!taskIds.has(taskId)) continue;
			this.host.pending.delete(taskId);
			this.host.concurrentTasks.delete(taskId);
			if (!task.cancellation.signal.aborted) {
				task.cancellation.abort();
				interrupted.push({ taskId, target: task.target, assigner: task.assigner });
				stoppedTargets.add(task.target);
				cancelled += 1;
			}
		}
		if (interrupted.length > 0) {
			this.notifyWaitersTaskEnded(interrupted, {
				kind: "cancelled",
				reason: "成员停活",
				skipOwners: stoppedTargets,
			});
		}
		return cancelled;
	}

	/**
	 * 复核失败：把早段掐灭的**同代**任务恢复成可继续处理的样子（新代一律不接管）。
	 *
	 * 入参两个都是**最新**口径，不是停活前的快照：
	 * - `quiesced` 是停活前抓的条目引用快照。abort 成功后回合收尾会把条目从 `pending` 摘掉
	 *   （`queueTask` 的 finally），光有 taskId 放不回去，必须靠这份引用 `set` 回 map。
	 * - `generations` 是**当前磁盘花名册**的代次（调用方 reload 后传入），不是停活前拍的：
	 *   停活窗口里成员可能已被重招成新代、被暂离或改部门，按旧快照恢复等于复活别人已经作废的活。
	 *   成员已不在最新花名册（`get` 拿不到）一律不恢复。
	 * 信号复位与重新排队只发生在「同代」分支，且**必须走 `queueTask`**：
	 * - 原地换 `cancellation`（`task.cancellation = new AbortController()`）是**假复活**——
	 *   `executeTaskBody` 在入口就把 `const { cancellation } = pending` 解构走了，换控制器改不到它手里那份，
	 *   旧回合下次 checkpoint 仍按「已 abort」退出；而 `pending` 里换成新信号的对象又没有任何 promise 驱动，
	 *   账本永远是 `active`、进程里永远不跑，就是僵尸。
	 * - 所以先把旧身份从 `pending`/`concurrentTasks` 摘掉（让仍在跑的旧回合立刻失去凭证、安静退出），
	 *   再用**新任务身份**（新对象 + 新 `AbortController` + `resuming: true`）真调 `queueTask`，
	 *   由它重新 `pending.set`、接在该成员既有队尾之后真的再跑一遍。
	 *   `resuming: true` 让 `prepareTaskWorkspace` 走「恢复已有 worktree」那条路径，与 `resumeTasks` 同一形状。
	 */
	recoverQuiesced(quiesced: ReadonlyMap<string, QueuedTask>, generations: ReadonlyMap<string, number>): number {
		let resumed = 0;
		for (const [taskId, task] of quiesced) {
			const current = this.host.pending.get(taskId);
			// 已被别的对象顶替：不抢（那可能是停活窗口里的新代或别人重新排的队）。
			if (current && current !== task) continue;
			const generation = generations.get(task.target);
			const sameGeneration = generation !== undefined && (task.generation === undefined || task.generation === generation);
			const ours = current === task;
			if (ours) {
				// 旧身份一律摘掉：异代是不接管（这批活属于已被替换/暂离的那一代），
				// 同代是为了让 `queueTask` 用新身份重新挂上，别留下「无 promise 驱动」的僵尸。
				this.host.pending.delete(taskId);
				this.host.concurrentTasks.delete(taskId);
			}
			if (!sameGeneration) continue;
			try {
				void this.queueTask(taskId, { ...task, cancellation: new AbortController(), resuming: true }, reportFile(this.host.paths, taskId)).catch(() => {});
				resumed += 1;
			} catch (error) {
				this.host.onWarning(`恢复任务 ${taskId} 失败：${(error as Error).message}`);
			}
		}
		return resumed;
	}

	async sendTalk(
		from: string,
		targetRaw: string,
		text: string,
		taskIdRaw?: string,
		signal?: AbortSignal,
	): Promise<SendTalkResult> {
		if (signal?.aborted) return { ok: false, status: "blocked", message: "talk 已取消。" };
		this.host.reload();
		const checkedText = validateTalkText(text);
		if (!checkedText.ok) return { ok: false, status: "blocked", message: checkedText.message };
		const cleanText = checkedText.text;
		const explicitTaskId = taskIdRaw?.trim() || undefined;
		const verdict = authorize(this.host.team, { from, action: "talk", target: targetRaw });
		if (!verdict.ok) return { ok: false, status: "blocked", message: verdict.reason ?? "talk refused" };

		const fromLabel = from === "boss" ? "boss" : this.host.codenameOf(from);
		if (targetRaw.trim() === "boss") {
			this.host.emitViz({
				kind: "message",
				from,
				fromLabel,
				to: "boss",
				toLabel: "boss",
				messageKind: "talk",
				...(explicitTaskId ? { taskId: explicitTaskId } : {}),
				summary: cleanText,
			});
			const taskTag = explicitTaskId && !mentionsIdentifier(cleanText, explicitTaskId) ? ` (task ${explicitTaskId})` : "";
			this.host.noteAwaitingReply(from, "boss");
			this.host.announceToBoss(`[talk from ${fromLabel}]${taskTag}\n${cleanText}`, false);
			return { ok: true, target: "boss", codename: "boss", message: "已将对话发送给 boss。" };
		}

		const target = locate(this.host.team, targetRaw);
		if (!target) return { ok: false, status: "error", message: `找不到成员 "${targetRaw}"` };
		this.host.assertOpen(target.name);
		if (this.host.isPaused) {
			return { ok: false, status: "blocked", message: "团队当前已暂停，请先调用 resume 或 /steward resume 恢复工作后再向成员发消息。" };
		}

		if (explicitTaskId) {
			this.reloadAssignedTasks();
			const recordById = this.host.assignedTasks.get(explicitTaskId);
			if (recordById && recordById.target !== target.name) {
				return {
					ok: false,
					status: "blocked",
					message: `任务 ${explicitTaskId} 的负责人是 ${this.host.codenameOf(recordById.target)}(${recordById.target})，不是 ${target.codename}(${target.name})，消息未发出。`,
				};
			}
			if (!recordById && (from === "boss" || this.host.team.members[from]?.role === "manager")) {
				return {
					ok: false,
					status: "blocked",
					message: `任务 ${explicitTaskId} 不存在或已结单，返工消息未发出；若只需日常沟通请去掉 taskId。`,
				};
			}
		}

		// 归属口径见 `canReworkRow`：派活人本人，或点名了 taskId 的 boss（普通 talk 不动他人工单）。
		const explicitRework = explicitTaskId !== undefined;
		const ownTasks = this.assignedTasksOf(target.name).filter(
			(rec) => this.canReworkRow(from, rec, explicitRework) && (rec.state === "pending_review" || rec.state === "active"),
		);
		const liveWorktree = (rec: AssignedTaskRecord): { rec: AssignedTaskRecord; wt: WorktreeRecord } | undefined => {
			const wt = this.host.worktreeOf(rec.taskId);
			return wt && existsSync(wt.path) ? { rec, wt } : undefined;
		};
		const textMentioned = ownTasks.filter(
			(rec) =>
				mentionsIdentifier(cleanText, rec.taskId) ||
				(rec.worktreeBranch ? mentionsIdentifier(cleanText, rec.worktreeBranch) : false),
		);
		const explicitOwn = explicitTaskId ? ownTasks.find((rec) => rec.taskId === explicitTaskId) : undefined;
		const mentioned = explicitOwn
			? [explicitOwn, ...textMentioned.filter((rec) => rec.taskId !== explicitOwn.taskId)]
			: textMentioned;

		// 存量孤儿：账本 `state` 停在 active，但它背后那一个回合其实已经失败收尾了。
		// 三段同时成立才算孤儿：报告是 `failed`、本进程没有它的在途登记、tasks.json 里没有它的未结条目。
		const failedOrphans = new Set<string>();
		try {
			// `readTasks()` 已按 `isTaskReportSettled` 过滤：`priorReportKey` 与当前报告一致 ⇒ 那一轮尚未写出新报告 ⇒
			// 仍在途、留在结果里；报告 stat 已变（或非返工任务已有报告）⇒ 已结算、被滤掉。首轮旧报告属无效残留。
			const journalIds = new Set(readTasks(this.host.paths).map((task) => task.taskId));
			for (const rec of ownTasks) {
				if (rec.state !== "active" || this.host.pending.has(rec.taskId) || journalIds.has(rec.taskId)) continue;
				const digest = existsSync(rec.reportPath) ? readReportDigest(rec.reportPath) : {};
				if (digest.status === "failed") failedOrphans.add(rec.taskId);
			}
		} catch {
			// 读不到账本/报告时一律不判孤儿：宁可让派活人再发一次带 taskId 的 talk，也不把可能仍在跑的活重新排队。
		}

		let toReactivateIds: Set<string>;
		let worktreeCandidate: { rec: AssignedTaskRecord; wt: WorktreeRecord } | undefined;
		if (mentioned.length > 0) {
			const mentionedWts = mentioned
				.map(liveWorktree)
				.filter((item): item is { rec: AssignedTaskRecord; wt: WorktreeRecord } => Boolean(item));
			if (mentionedWts.length > 1) {
				const ids = mentionedWts.map((item) => item.rec.taskId).join("、");
				return {
					ok: false,
					status: "blocked",
					message: `一次 talk 不能同时返工多个隔离任务（${ids}），请分开发送并在每条消息中只写明一个 taskId。`,
				};
			}
			toReactivateIds = new Set(
				mentioned.filter((rec) => rec.state === "pending_review" || failedOrphans.has(rec.taskId)).map((rec) => rec.taskId),
			);
			worktreeCandidate = mentionedWts[0];
		} else {
			const pendingReview = ownTasks.filter((rec) => rec.state === "pending_review");
			const activeTasks = ownTasks.filter((rec) => rec.state === "active");
			// scope 保留原口径（先看待验收，再落到全部 active），不能先剔掉真 active：
			// 否则孤儿与真 active 同在时，下面「含隔离 worktree 必须写明 taskId」的防错会被绕过。
			const scope = pendingReview.length > 0 ? pendingReview : activeTasks;
			const scopeWts = scope
				.map(liveWorktree)
				.filter((item): item is { rec: AssignedTaskRecord; wt: WorktreeRecord } => Boolean(item));
			if (scopeWts.length > 1 || (scopeWts.length === 1 && scope.length > 1)) {
				const ids = scope.map((rec) => rec.taskId).join("、");
				return {
					ok: false,
					status: "blocked",
					message: `${target.codename}(${target.name}) 当前有多个待跟进任务（${ids}）且含隔离 worktree，请传入 taskId（或在 talk 正文中写明具体 taskId）再打回返工，避免写错 worktree。`,
				};
			}
			// 只有失败孤儿会被重派（真 active 不重排，否则会重复入队）；无需指名时同样受上面的歧义保护约束。
			toReactivateIds = new Set(
				scope
					.filter((rec) => rec.state === "pending_review" || (failedOrphans.has(rec.taskId) && !this.host.pending.has(rec.taskId)))
					.map((rec) => rec.taskId),
			);
			worktreeCandidate = scopeWts[0];
		}

		const talkTaskHeader = explicitTaskId && !mentionsIdentifier(cleanText, explicitTaskId) ? ` (task ${explicitTaskId})` : "";
		const talkMessage = `[talk from ${fromLabel}]${talkTaskHeader}\n${cleanText}`;
		const sessionId = this.host.options.sessionId;
		// 一次锁内持久化：激活返工所需的 `active`/`reportedDone`/`generation`/`run`（含 `priorReportKey`）
		// 必须与「这条返工要跑什么」一起写进同一个账本事务，落盘成功之后才发消息、才挂内存队列。
		// 反过来（先发消息再补写账本）会出现「账本还是 pending_review，成员却在未激活的工单上返工」。
		const memberDirNow = this.host.pool.memberDir(target.name);
		const planFor = (rec: AssignedTaskRecord): ReworkPlan => {
			const wt = worktreeCandidate && worktreeCandidate.rec.taskId === rec.taskId ? worktreeCandidate.wt : undefined;
			const existingPending = this.host.pending.get(rec.taskId);
			// 同一条还没启动、且目录一致的 pending：只把新正文并进去，绝不重复入队。
			const sameDir = wt ? existingPending?.reworkWorktree?.path === wt.path : !existingPending?.reworkWorktree;
			const mergeable = existingPending !== undefined && existingPending.started === undefined && sameDir;
			// 没有能并的 pending（未启动同目录）时：本轮正文由**另外两条路**交付，账本里能不能 merge 是另一回事：
			// - 进去之后发现活 pending 还没开跑（`dirReady` 就绪）→ 累加进 `reworkPrompt`（`appendOnly`）；
			// - 否则先排一条新 pending（`reworkWorktree` 在起跑时才切目录），`schedule` 由它把正文带给成员。
			if (existingPending && mergeable) {
				return {
					pending: existingPending,
					prompt: existingPending.reworkPrompt ? `${existingPending.reworkPrompt}\n\n${talkMessage}` : talkMessage,
					...(wt ? { wt } : {}),
					merge: true,
					appendOnly: false,
					reportPath: rec.reportPath,
				};
			}
			const reworkPending = this.newPendingTask(target.name, rec.text, rec.assigner === "boss" ? undefined : rec.assigner, fromLabel, Boolean(wt));
			reworkPending.reworkPrompt = talkMessage;
			if (wt) reworkPending.reworkWorktree = wt;
			reworkPending.priorReportKey = reportStatKey(rec.reportPath);
			return {
				pending: reworkPending,
				prompt: talkMessage,
				...(wt ? { wt } : {}),
				merge: false,
				appendOnly: false,
				reportPath: rec.reportPath,
			};
		};
		const candidateIds = new Set<string>(toReactivateIds);
		// 隔离工单即使这一轮不用重新激活（成员已经在那个 worktree 里跑），也要算进来判 R4/R5，
		// 否则追加的正文会被投到主目录去。
		if (worktreeCandidate) candidateIds.add(worktreeCandidate.rec.taskId);
		const candidates: Array<{ id: string; rec: AssignedTaskRecord; plan: ReworkPlan }> = [];
		for (const id of candidateIds) {
			const rec = this.host.assignedTasks.get(id);
			if (rec) candidates.push({ id, rec, plan: planFor(rec) });
		}
		// 进锁之前先按内存快照粗判：只有可能真要写账本的才进 mutate。
		// R5（原地追加）根本不写账本，一旦进 mutate 就会被别的进程持锁误拒 —— 那是「无关锁忙挡住正常 talk」。
		const needsLedgerWrite = candidates.some(({ id, rec, plan }) => {
			if (rec.target !== target.name || !this.canReworkRow(from, rec, explicitRework)) return false;
			// `pending_review` 一律要写：R2/R2b 现在也要翻 active，错目录时还要补 run —— 粗判漏了正文就会丢。
			if (rec.state === "pending_review") return true;
			if (rec.state !== "active") return false;
			if (failedOrphans.has(id) && !this.host.pending.has(id)) return true;
			// 窗口（已 `started`、目录还没就绪）里正文只能并进活 pending 并落盘，必须进锁处理：
			// 锁外判窗口等于把正文交给一个没人回写的 defer。
			if (inStartupWindow(this.host.pending.get(id) as PendingWithDir | undefined)) return true;
			// 隔离工单已有活 pending、还没开跑，且成员已经在那个 worktree 里（R5 原地追加）：追加的正文必须
			// 一起写进 `run.reworkPrompt` —— 只落内存的话，崩溃后 `recoverQuiesced` 恢复的是旧 run，这段正文永久丢。
			// 非隔离的原地追加不进锁（旧 scope 不动：不能因为别的进程持锁就拒掉普通 talk）。
			const livePending = this.host.pending.get(id) as PendingWithDir | undefined;
			if (Boolean(plan.wt) && livePending !== undefined && livePending.started === undefined && memberDirNow === plan.wt?.path) {
				return true;
			}
			if (!(Boolean(plan.wt) && memberDirNow !== plan.wt?.path)) return false;
			// R4 一律要写：没有活 pending 时用新排的那条写 run（恢复时才切得回该 worktree），
			// 有未启动的活 pending 时把正文并进它的 run；只有窗口（已 started 未就绪）才不写 run。
			return true;
		});
		if (signal?.aborted) {
			return { ok: false, status: "blocked", message: "talk 已取消。" };
		}
		if (sessionId && needsLedgerWrite) {
			this.host.releaseTaskSession ??= lockTaskSession(this.host.paths, sessionId);
		}
		// 一次锁内判定 + 持久化：激活返工所需的 `active`/`reportedDone`/`generation`/`run`（含 `priorReportKey`）
		// 必须与「这条返工要跑什么」写在同一个账本事务里，落盘成功之后才发消息、才挂内存队列。
		// 反过来（先发消息再补写账本）会出现「账本还是 pending_review，成员却在未激活的工单上返工」。
		const mutation = needsLedgerWrite
			? this.mutateAssignedTasks((tasks, markDirty): ReworkOutcome[] => {
					const outcomes: ReworkOutcome[] = [];
					for (const { id, plan } of candidates) {
						const rec = tasks.get(id);
						// R6：行没了（别的前台刚结单/取消）或归属已变 —— 绝不用旧快照把行重建回来。
						if (!rec) {
							outcomes.push({ id, kind: "R6", plan, delivery: "defer", why: "missing" });
							continue;
						}
						if (rec.target !== target.name || !this.canReworkRow(from, rec, explicitRework)) {
							outcomes.push({ id, kind: "R6", plan, delivery: "defer", why: "mismatch" });
							continue;
						}
						const pending = this.host.pending.get(id) as PendingWithDir | undefined;
						const started = pending?.started !== undefined;
						// 正文只允许投给**目录已就绪**的那一轮：`started` 早于 `setMemberDir` 置位（见 `PendingWithDir`）。
						const dirReady = pending?.dirReady === true;
						const activeOrphan = rec.state === "active" && failedOrphans.has(id) && !pending;
						// 成员此刻所在的目录也在锁内重取：锁外的 `memberDirNow` 只用于「要不要进锁」的粗判。
						const memberDirInLock = this.host.pool.memberDir(target.name);
						// 投递方式只看这条 pending 有没有驱动者（驱动者标记必须在锁内取，锁外读会跟别的回合竞态）：
						// 原轮在跑 → steer；已排独立回合 → 它开跑时读 `pending.reworkPrompt`；被 insert 驱动 → 只能再 insert 一条；
						// 没人驱动（或压根没有 pending）→ 必须入队。目录匹配在这条链上从来不是判据。
						const delivery = decideDelivery({
							...(pending ? { pending } : {}),
							hasTaskPromise: this.host.taskPromises.has(id),
							hasConcurrent: this.host.concurrentTasks.has(id),
							...(plan.wt ? { wtPath: plan.wt.path } : {}),
							...(memberDirInLock ? { memberDir: memberDirInLock } : {}),
							dirReady,
						});
						// 窗口（`started` 但目录还没就绪）里正文**只能**交给那一轮自己读：判 `defer`、只追加不投递。
						// 行是 active 时窗口与 R4/R5 无关（成员在不在 worktree 都要等这一轮先把目录切好）：
						// 周宁实测旧口径下这条会判 `join` 再 insert，正文进了会话却没进提示词，静默丢。
						if (inStartupWindow(pending) && rec.state === "active") {
							// 注意：这条分支之后**只登记正文**（`plan.appendOnly`），投递交给 `decideDelivery` 判成 `defer` 的那一侧，
							// 任何 insert 都不该由它触发。
							plan.pending = pending as PendingWithDir;
							plan.merge = true;
							plan.appendOnly = true;
							plan.prompt = pending?.reworkPrompt ? `${pending.reworkPrompt}\n\n${talkMessage}` : talkMessage;
							// 窗口里正文只活在内存 pending：进程在 compose 之前崩掉，重启时 `recoverQuiesced` 要靠 run
							// 把 `reworkPrompt` 还原回来。所以只覆写这一个字段，`started`/`generation`/`acceptedAt`/
							// `sender`/`priorReportKey` 一字不动（活回合的恢复凭据不许动）；没有 run 就照旧不造（R2b 口径）。
							if (rec.run) rec.run.reworkPrompt = plan.prompt;
							markDirty();
							outcomes.push({ id, kind: "R5", plan, delivery: "defer" });
							continue;
						}
						if (rec.state === "pending_review") {
							if (pending && started && dirReady) {
								// R3：原轮还在跑，generation/run 是那个回合的活凭据，只翻状态。
								rec.state = "active";
								rec.reportedDone = false;
								markDirty();
								outcomes.push({ id, kind: "R3", plan, delivery });
							} else if (pending && started) {
								// R3/R4 窗口（已 started 但目录还没就绪）：那一轮马上会按 `pending.reworkPrompt` 组合提示词，
								// 正文只能累加进去，账本与 generation/run 一律不动（活回合的凭据它自己会写）。
								plan.pending = pending;
								plan.merge = true;
								plan.appendOnly = true;
								plan.prompt = pending.reworkPrompt
									? `${pending.reworkPrompt}\n\n${talkMessage}`
									: talkMessage;
								rec.state = "active";
								rec.reportedDone = false;
								// 窗口里正文只活在内存 pending：进程在 compose 之前崩掉，重启时 `recoverQuiesced` 要靠 run
								// 把 `reworkPrompt` 还原回来。所以只覆写这一个字段，`started`/`generation`/`acceptedAt`/
								// `sender`/`priorReportKey` 一字不动（活回合的恢复凭据不许动）；没有 run 就照旧不造（R2b 口径）。
								if (rec.run) rec.run.reworkPrompt = plan.prompt;
								markDirty();
								outcomes.push({ id, kind: "R4", plan, delivery: "defer" });
							} else if (pending && rec.run) {
								// R2：待启动的返工把正文并进 run 快照 —— 同时必须真激活（state/reportedDone），
								// 否则成员跑完会被 `settleTaskOutcome` 认成「已报告过」，整轮返工既不结算也不发回执。
								// `plan.pending` 可能是另建的一份，回写/快照都只认真正那条 pending，故这里换成它。
								plan.pending = pending;
								plan.merge = true;
								rec.state = "active";
								rec.reportedDone = false;
								rec.run.reworkPrompt = plan.prompt;
								// pending 绑着 worktree 时 run 也要记下来，恢复时才切得回那个目录（新正文不能丢）。
								if (!rec.run.reworkWorktree && pending.reworkWorktree) rec.run.reworkWorktree = pending.reworkWorktree;
								markDirty();
								outcomes.push({ id, kind: "R2", plan, delivery });
							} else if (pending) {
								// R2b：待启动但没有 run 快照，只翻状态 + 把正文交给内存 pending，另起一轮会重复入队。
								plan.pending = pending;
								plan.merge = true;
								rec.state = "active";
								rec.reportedDone = false;
								// 只翻状态：不造 run（口径如此），正文交给内存 pending —— `defer` 时它开跑会读它，
								// `schedule` 时由 `queueTask` 挂链后带着这份正文跑。
								markDirty();
								outcomes.push({ id, kind: "R2b", plan, delivery });
							} else {
								// R1：原回合确实已结束，重建可恢复 run + 返工凭据。
								rec.state = "active";
								rec.reportedDone = false;
								rec.generation = plan.pending.generation;
								if (sessionId) rec.run = toRunSnapshot(plan.pending, sessionId);
								markDirty();
								outcomes.push({ id, kind: "R1", plan, delivery: "schedule" });
							}
							continue;
						}
						if (activeOrphan) {
							// R1（孤儿重派）：账本是 active，但原回合早没了，run 也要按新 pending 重写。
							rec.state = "active";
							rec.reportedDone = false;
							rec.generation = plan.pending.generation;
							if (sessionId) rec.run = toRunSnapshot(plan.pending, sessionId);
							markDirty();
							outcomes.push({ id, kind: "R1", plan, delivery: "schedule" });
							continue;
						}
						if (rec.state === "active" && plan.wt && memberDirInLock !== plan.wt.path) {
							// R4：成员不在该任务的 worktree 里（另一个前台刚跑完/进程重启），切回去之前先把 run 对齐，
							// 否则会留下「账本说 active 但没有 run」这种恢复不了的半状态。
							// 快照来源统一成**锁内重取的活 pending**，不再依赖 `plan.merge`：`planFor` 的合并要求
							// 「未启动且同目录」，pending 一旦开跑就必然是新建对象，用它会盖掉活回合的 `started`/
							// `generation`/`acceptedAt`/`priorReportKey` —— 账本看起来「没开跑」，`recoverQuiesced` 就会再起一轮。
							const live = this.host.pending.get(id) as PendingWithDir | undefined;
							if (live) {
								plan.pending = live;
								// 未启动的那条 pending 开跑时读 `reworkPrompt`：正文必须并进去，否则新指令会丢。
								if (live.started === undefined) plan.merge = true;
							}
							// 活回合自己的 run 就是它唯一的恢复凭据：本轮只是 join 进那一条，没有要修的东西。
							if (!live?.started && sessionId) {
								rec.generation = plan.pending.generation;
								rec.run = toRunSnapshot({ ...plan.pending, reworkPrompt: plan.prompt }, sessionId);
								markDirty();
							}
							// 写不出 run 就只登记状态（状态与 run 必须相符），正文靠内存 pending 在开跑时带上。
							outcomes.push({ id, kind: "R4", plan, delivery });
							continue;
						}
						if (rec.state === "active" && plan.wt && memberDirInLock === plan.wt.path) {
							// R5 原地追加。隔离工单的正文要在已排的那条 pending 开跑之前落进 run 快照，
							// 否则崩溃恢复读到的是旧 run（这段追加正文永久丢）；非隔离仍一个字节都不写。
							const live = this.host.pending.get(id) as PendingWithDir | undefined;
							// 早排的隔离 pending 可能一条 `reworkPrompt` 都没有（`createTask(..., {isolate:true})` 只带 `text`）：
							// 那种现场也必须写 run，否则这一轮 mutate 空转、盘上一个字节不变，崩溃后恢复的是旧 run。
							if (live && live.started === undefined && rec.run) {
								plan.pending = live;
								plan.merge = true;
								rec.run.reworkPrompt = plan.prompt;
								markDirty();
							}
							outcomes.push({ id, kind: "R5", plan, delivery });
							continue;
						}
						// R5：原地追加（已经在该跑的位置），账本一个字节都不改。
						outcomes.push({ id, kind: "R5", plan, delivery });
					}
					return outcomes;
				})
			: undefined;
		if (mutation && !mutation.applied) {
			// 账本没落盘：不投递、不挂队列、不改内存，把结论原样回给派活人（成员走 replyToManager）。
			return {
				ok: false,
				message: `任务 ${[...candidateIds].join("、")} 的返工未生效：${describeUnpersistedReason(mutation.reason)}，账本未落盘，消息未发出。请稍后重试。`,
			};
		}
		// 返工权威核验读：整批只读一次盘（`reloadAssignedTasks` 只用于内存对齐，判定归属/存在性一律以它为准）。
		let authoritative: Map<string, AssignedTaskRecord> = new Map();
		if (candidates.length > 0) {
			try {
				authoritative = readTaskLedger(this.host.paths);
				this.reloadAssignedTasks();
			} catch (error) {
				return {
					ok: false,
					message: `任务 ${[...candidateIds].join("、")} 的返工正文未发出：账本读失败（${(error as Error).message}）。`,
				};
			}
		}
		// 不进 mutate 的那批（R5 与「R4 但没有活 pending」）用同一个纯函数算投递方式：
		// 一律当 `join` 会把「该起新一轮来切目录」的工单当成 steer 投进主目录，正文就落错了地方。
		// 窗口候选已经在 `needsLedgerWrite` 里被强制进锁（正文由锁内 append + 落盘），所以这里不会拿到 `defer`；
		// 真拿到了就放弃执行（`defer` 必须有锁内那一步回写正文，锁外执行只会静默丢正文）。
		const deliveryOutsideLock = (id: string, plan: ReworkPlan): ReworkDelivery => {
			const pending = this.host.pending.get(id) as PendingWithDir | undefined;
			return decideDelivery({
				...(pending ? { pending } : {}),
				hasTaskPromise: this.host.taskPromises.has(id),
				hasConcurrent: this.host.concurrentTasks.has(id),
				...(plan.wt ? { wtPath: plan.wt.path } : {}),
				...(memberDirNow ? { memberDir: memberDirNow } : {}),
				dirReady: pending?.dirReady === true,
			});
		};
		const outcomes: ReworkOutcome[] = mutation
			? mutation.value
			: candidates.map(({ id, plan }) => ({
					id,
					kind: "R5" as ReworkKind,
					plan,
					delivery: deliveryOutsideLock(id, plan),
				}));
		const rejected = outcomes.filter((item) => item.kind === "R6");
		if (rejected.length > 0 && rejected.length === outcomes.length) {
			// 全都落到 R6：已被别台结单或改派，绝不拿旧快照复活。
			const why = rejected[0]?.why === "mismatch" ? "归属已变、已改派" : "已被其他前台结单";
			return {
				ok: false,
				message: `任务 ${rejected.map((item) => item.id).join("、")} 未能在账本上激活返工（${why}），消息未发出。`,
			};
		}
		// 隔离目标行在锁内已经消失：连投递都不能做，否则成员会被指去一个已结算的任务。
		if (worktreeCandidate && rejected.some((item) => item.id === worktreeCandidate?.rec.taskId)) {
			return {
				ok: false,
				message: `任务 ${worktreeCandidate.rec.taskId} 已在账本上消失（可能已被其他前台结单），返工未入队，消息未发出。`,
			};
		}
		// 到这里才允许动内存：失败路径的内存必须零改动。
		// 兜底「没送到」的结论：正文一条都没投出去 / 投出去了但没登记，文案在 `reworkDeliveryGate` 里分三态。
		const misses: DeliveryMisses = { reasons: [], ids: new Set<string>(), ledger: authoritative };
		// 凡是「并进已有 pending」的（R2/R2b/R4-merge）都要把正文回写到内存 pending ——
		// 成员提示词读的是 `pending.reworkPrompt`，漏了等于把新指令丢了（defer 时这是唯一的正文载体）。
		for (const item of outcomes) {
			if (item.plan.merge) item.plan.pending.reworkPrompt = item.plan.prompt;
			if (item.delivery !== "schedule") continue;
			// 非隔离：先同步登记 pending（正文载体），投递在下面由 insert 驱动。
			// `merge` 且没人驱动的那条（成员手里没队列、正文只并进内存）也必须真入队，否则正文没人读。
			if (!this.isIsolatedRework(item)) {
				this.host.pending.set(item.id, item.plan.pending);
				continue;
			}
			// 隔离返工：**在第一个 `await` 之前**就把唯一驱动链建起来（`startRework`→`queueTask` 同步
			// `taskPromises.set`），这样同任务的后续 talk 进锁时 `hasTaskPromise` 已经为真 → 判 `defer`、
			// 只并正文，不会再各造一份 pending（重复投递 / 正文互顶）。正文仍由那一轮在 `setMemberDir` +
			// `syncMemberContext` 之后读 `pending.reworkPrompt`，不需要这里 insert。
			if (!this.mayDeliver(item, { sent: false, owner: true }, misses)) continue;
			const failed = this.startRework(item.id, item.plan, item.plan.reportPath);
			if (failed) this.dropDelivery(item, failed, misses);
		}
		// 窗口（`appendOnly` 的 defer）不需要动成员上下文：它那一轮已经在跑，正文由 `composeTaskPrompt` 读进提示词。
		const activated = outcomes.filter((item) => item.kind !== "R5" && item.kind !== "R6" && !item.plan.appendOnly);
		if (activated.length > 0) await this.host.syncMemberContext(target.name, true);

		const superior = isSuperiorOf(this.host.team, from, target);
		const talkStreaming: "steer" | "followUp" = superior ? "steer" : "followUp";
		// 投递方式完全由锁内判定（`delivery`），不再按 kind 反推：
		// `schedule` 新建了 pending 要入队；`join` 并进成员当前目录里已排队/正在跑的那条（只投递一次）；
		// `defer` 的 pending 已经排在正确 worktree 上、成员此刻不在那儿 —— 只登记不投递，等它开跑时自己切目录。
		const schedule = outcomes.filter((item) => item.delivery === "schedule");
		const join = outcomes.filter((item) => item.delivery === "join");
		// 隔离的 `schedule` 已经在上面（第一个 `await` 之前）靠 `startRework` 真入队，这里只剩主目录那批。
		// 隔离返工不许靠 insert 驱动：`executeTaskBody` 是先 `await syncMemberContext`、之后才 `setMemberDir`，
		// 这时 insert 会把正文塞进**主目录**那一轮的会话里（成员还没切过去），正文必须由
		// `pending.reworkPrompt` 带进 `setMemberDir` 之后那一轮。隔离性判定见 `isIsolatedRework`。
		const mainSchedule = schedule.filter((item) => !this.isIsolatedRework(item));
		// 非隔离的 `schedule` 保持原样：成员手里还有队列时先 insert 一条，插入的这条就归那一轮驱动，
		// 其余的挂 `concurrentTasks`（不另起回合）；没有队列时才真入队。
		let delivered = false;
		// 投前的权威重读：`await syncMemberContext` 期间别台可能已经 `finishTask` 把行删掉/结单，
		// `misses.ledger` 还是激活时那份快照，拿它放行会把旧正文送给一条已结算的工单。
		// 本阶段整批只读一次（每条一读等于把竞争窗口再放大一遍），读失败就 fail closed：一条都不发。
		const ledgerReady = mainSchedule.length === 0 || this.refreshReworkLedger(misses);
		if (mainSchedule.length > 0 && !ledgerReady) {
			for (const item of mainSchedule) {
				this.dropDelivery(item, `任务 ${item.id} 的返工未发出：账本读失败（无法确认工单仍有效）。`, misses);
			}
		} else if (mainSchedule.length > 0 && this.host.taskQueues.has(target.name) && !this.host.isWriteTask(target.name)) {
			// 登记身份要在**入队/挂并发之前**比一次：另一个 talk 已经把对象换掉时不许覆盖，也不许挂并发。
			const sending = mainSchedule.filter((item) => this.mayDeliver(item, { sent: false, owner: true }, misses));
			if (sending.length > 0) {
				for (const item of sending) this.host.pending.set(item.id, item.plan.pending);
				let inserted = false;
				try {
					await this.host.pool.insert(target.name, talkMessage, undefined, talkStreaming);
					inserted = true;
				} catch {
					inserted = false;
				}
				delivered = inserted;
				const refreshed = this.refreshReworkLedger(misses);
				for (const item of sending) {
					// 插入期间被取消/结单的工单不挂 concurrentTasks、不再调度，也不得把 pending 挂回来。
					// 二次校验发生在 insert 之后：此刻正文确实已经交出去了，文案不能再说「未发出」。
					if (!refreshed) {
						this.dropDelivery(
							item,
							`任务 ${item.id} 的返工未登记：账本读失败（${inserted ? "正文已送达" : "正文未发出"}）。`,
							misses,
						);
						continue;
					}
					if (!this.mayDeliver(item, { sent: inserted, owner: true }, misses)) continue;
					if (inserted && this.host.taskQueues.has(target.name)) {
						this.host.concurrentTasks.add(item.id);
						const model = resolveMemberModelConfig(target, this.host.config, this.host.defaultModel).model;
						this.host.usageTracker.activateConcurrent(
							item.id,
							{
								member: target.name,
								generation: item.plan.pending.generation,
								role: target.role,
								department: target.department ?? "",
								...(model ? { model } : {}),
								worktree: false,
								startedAt: Date.now(),
							},
							this.host.usageOf(target.name),
						);
						continue;
					}
					const failed = this.startRework(item.id, item.plan, item.plan.reportPath);
					if (failed) return { ok: false, status: "error", message: failed };
				}
			}
		} else if (mainSchedule.length > 0) {
			for (const item of mainSchedule) {
				if (!this.mayDeliver(item, { sent: false, owner: true }, misses)) continue;
				const failed = this.startRework(item.id, item.plan, item.plan.reportPath);
				if (failed) this.dropDelivery(item, failed, misses);
			}
		}
		// join = 正文并进成员当前目录里已经排队/正在跑的那条（R3 打回走的正是这条路）：只投一条，
		// 投前投后都要复核 —— 取消窗口里这条 insert 一样会把旧正文送给已取消的工单。
		if (join.length > 0 && !delivered) {
			// `join` 阶段同样在投前重读一次：`mainSchedule` 可能是空的（这条分支没读），不能复用上面的结果。
			// `finishTask(done)` 删行时不会 abort 回合，取消信号在这里靠不住，只能看盘上这一行还在不在。
			const joinFresh = this.refreshReworkLedger(misses);
			if (!joinFresh) {
				for (const item of join) {
					this.dropDelivery(item, `任务 ${item.id} 的返工未发出：账本读失败（无法确认工单仍有效）。`, misses);
				}
			}
			const live = joinFresh ? join.filter((item) => this.mayDeliver(item, { sent: false }, misses)) : [];
			let sent = false;
			if (live.length > 0) {
				try {
					const insertCall = this.host.pool.insert(target.name, talkMessage, undefined, talkStreaming);
					await (!mutation && schedule.length === 0 ? raceAbort(insertCall, signal) : insertCall);
					sent = true;
				} catch {
					if (!mutation && schedule.length === 0 && signal?.aborted) {
						return { ok: false, status: "blocked", message: "talk 已取消。" };
					}
					sent = false;
				}
			}
			// 投递失败不回落到入队：`join` 的那一轮本来就在跑，再排一轮就是同一段正文跑两遍（重复交付）。
			// 所以按「未发出」计入 misses 并撤掉本条内存占位，由调用方显式失败，绝不说「已送达」。
			const refreshed = sent ? this.refreshReworkLedger(misses) : false;
			for (const item of live) {
				if (!sent) {
					this.dropDelivery(item, `任务 ${item.id} 的返工正文投递失败（成员会话不可用），返工正文未发出。`, misses);
					continue;
				}
				if (!refreshed) {
					this.dropDelivery(item, `任务 ${item.id} 的返工未登记：账本读失败（正文已送达）。`, misses);
					continue;
				}
				this.mayDeliver(item, { sent: true }, misses);
				if ((item.kind === "R3" || item.kind === "R4") && !misses.ids.has(item.id)) {
					const model = resolveMemberModelConfig(target, this.host.config, this.host.defaultModel).model;
					this.host.usageTracker.reopenTask(
						item.id,
						{
							member: target.name,
							generation: item.plan.pending.generation,
							role: target.role,
							department: target.department ?? "",
							...(model ? { model } : {}),
							worktree: Boolean(item.plan.wt),
							startedAt: item.plan.pending.metricBaseline?.startedAt ?? Date.now(),
						},
						this.host.usageOf(target.name),
					);
				}
			}
			delivered = sent;
		} else if (schedule.length === 0 && outcomes.length === 0 && !superior && target.role === "manager") {
			// 纯对话才走「部长不在时先落成回执」；只要这一轮动了某条工单，正文就必须当成那条工单的指令立刻送达。
			this.host.deliverSuperiorFollowUp(target.name, {
				text: talkMessage,
				kind: "receipt",
				from: fromLabel,
				department: target.department,
			});
		} else if (join.length === 0 && schedule.length === 0 && outcomes.length === 0) {
			this.host.markTalkDeliveryInFlight(target.name, true);
			try {
				await raceAbort(this.host.pool.insert(target.name, talkMessage, undefined, talkStreaming), signal);
			} catch (error) {
				if (signal?.aborted) {
					return { ok: false, status: "blocked", message: "talk 已取消。" };
				}
				return {
					ok: false,
					status: "error",
					message: `对话投递失败（成员会话不可用）：${(error as Error).message}`,
				};
			} finally {
				this.host.markTalkDeliveryInFlight(target.name, false);
			}
		}
		this.host.noteAwaitingReply(from, target.name);
		this.host.onChange();
		// 落空的那些只在「整条 talk 一无所得」时把整体判成失败：多条打回里有一条被取消时，
		// 其余工单的返工照常生效（既有契约：`task-model/r2-5-multi-nonwrite-rework-cancel-during-insert`
		// 要求这种批次仍 `ok:true`）；只有全落空才必须显式失败，让派活人看到「未发出 / 未登记」。
		// R6 是「行没了/归属变了」——它本来就没送出去，不能算落地。
		const landed = outcomes.filter((item) => item.kind !== "R6" && !misses.ids.has(item.id)).length;
		if (misses.reasons.length > 0 && landed === 0) {
			return { ok: false, status: "error", message: [...new Set(misses.reasons)].join("；") };
		}
		this.host.emitViz({
			kind: "message",
			from,
			fromLabel,
			to: target.name,
			toLabel: target.codename,
			messageKind: "talk",
			...(explicitTaskId ? { taskId: explicitTaskId } : {}),
			summary: cleanText,
		});
		return {
			ok: true,
			target: target.name,
			codename: target.codename,
			message: `已发送对话给 ${target.codename}(${target.name})。`,
		};
	}

	/**
	 * 这条 talk 能不能动 `rec` 的返工状态（打回 / 重激活）：派活人本人，或**显式点名了 taskId 的 boss**。
	 *
	 * boss 为什么要额外要求显式 taskId：`authorize` 给 boss 全权，但没点名工单的 talk 只是对话；
	 * 顺带把部长派出的 `pending_review` 单翻成 active，等于没经协商就改了别人的排期。
	 * 为什么又不能只认 `rec.assigner === from`：`updateTask` 会带 taskId 调 `sendTalk`，旧口径把 boss 点名
	 * 修订部长单当成纯对话 —— 账本停在 `pending_review`（成员看不到可执行工单），`updateTask` 却回
	 * 「已重激活为 active」；正文里带 taskId 也匹配不上返工候选，会掉进「全部 pending_review」兜底分支去激活**另一条**工单。
	 */
	private canReworkRow(from: string, rec: AssignedTaskRecord, explicit: boolean): boolean {
		return rec.assigner === from || (from === "boss" && explicit);
	}

	/**
	 * 把已落盘 run 快照的返工挂到内存队列并启动。
	 *
	 * 账本写入已经在激活那一步一次完成，这里只剩内存：所以 `requireExistingRow` 是必须的 ——
	 * 激活与入队之间有 `await syncMemberContext`，另一前台完全可能刚把这一单结单，缺行时只能放弃，
	 * 不能拿 reload 前的旧快照把已结算的工单重建回来。返回值是给 `sendTalk` 的失败文案。
	 */
	private startRework(taskId: string, plan: ReworkPlan | undefined, reportPath: string): string | undefined {
		// 只在「没有 pending 计划」时放弃：`plan.merge` 的 pending 若**没有任何驱动者**，分派侧会走 `schedule`，
		// 这时必须真入队 —— 早退会让那条正文静默丢掉。`queueTask` 对未驱动的 pending 是幂等的
		// （`pending.set` 同一实例 + 挂链一次），已驱动的那些在分派侧就走 `join`/`defer`，不会到这里。
		if (!plan) return undefined;
		// 窗口（只追加正文、那一轮已经在跑）不能入队：再排一轮就是同一段正文跑两遍。
		if (plan.appendOnly) return undefined;
		// 复核只在调用方那一处做（`reworkDeliveryGate` 每次都要重读账本）：`queueTask` 的 `requireExistingRow`
		// 仍兜住「缺行」这一路，绝不拿旧快照把已结算的工单重新入队。
		// `queueTask` 不是 async：`requireExistingRow` 那条校验是**同步 throw**，`.catch()` 接不住，
		// 不裹 try/catch 就会让整条 sendTalk 以 rejected 形式炸掉（成员侧拿到未处理拒绝而不是 ok:false 文案）。
		try {
			void this.queueTask(taskId, plan.pending, reportPath, { requireExistingRow: true }).catch(() => {});
		} catch (error) {
			return `任务 ${taskId} 返工入队失败：${error instanceof Error ? error.message : String(error)}，消息未发出。`;
		}
		return undefined;
	}

	/**
	 * 投递/入队前的最后一道复核（锁外）：账本行还在、归属没变、这条登记没被取消或替换掉。
	 *
	 * `finishTask` 的取消是个同步动作（删账本行 + `pending.cancellation.abort()`），而 `sendTalk` 在激活之后
	 * 还要跨过 `await syncMemberContext` / `await pool.insert`。这两处之间如果不复核，取消成功之后正文仍会
	 * 送达成员（成员会去改一条已经结单的活），同时把 pending/concurrent 挂回来 —— 复活一条已结算的工单。
	 *
	 * 返回 `undefined` = 可以递送；返回字符串 = 不递送的理由（直接给派活人看的结论）。
	 *
	 * `state.sent` 决定文案说的是哪一态 —— 三态必须分清，否则会对派活人说假话：
	 * - 未发送（`sent: false`）：正文一条都没交出去 → 「返工正文未发出」，调用方 `ok:false`；
	 * - 已发送但未登记（`sent: true`，即 `insert`/入队已成功之后才发现被取消/结单/改派）→
	 *   「正文已送达，但返工未登记」，调用方 `ok:false`（不追回已交付的消息，也不谎报成功）；
	 * - 已登记：放行（`undefined`），调用方按成功返回。
	 */
	private mayDeliver(
		item: { id: string; plan: ReworkPlan },
		state: { sent: boolean; owner?: boolean },
		misses: DeliveryMisses,
	): boolean {
		const reason = this.reworkDeliveryGate(item.id, item.plan, state, misses.ledger);
		if (!reason) return true;
		this.dropDelivery(item, reason, misses);
		return false;
	}

	/**
	 * 投出之后再读一次权威账本（整批共用同一份快照）：投前那份快照已经过期，投递窗口里的结单/改派
	 * 只能靠这一次看到。读失败返回 false —— 调用方必须按「未发出」处理，不能凭旧快照放行。
	 */
	private refreshReworkLedger(misses: DeliveryMisses): boolean {
		try {
			misses.ledger = readTaskLedger(this.host.paths);
			this.reloadAssignedTasks();
			return true;
		} catch {
			return false;
		}
	}

	/** 记下一条「没送到」的理由并撤掉本条的内存占位：`landed` 只数没进 `misses.ids` 的项。 */
	private dropDelivery(item: { id: string; plan: ReworkPlan }, reason: string, misses: DeliveryMisses): void {
		misses.reasons.push(reason);
		misses.ids.add(item.id);
		this.releaseAbandonedPending(item.id, item.plan);
	}

	private reworkDeliveryGate(
		taskId: string,
		plan: ReworkPlan,
		state: { sent: boolean; owner?: boolean },
		ledger: Map<string, AssignedTaskRecord>,
	): string | undefined {
		const pending = plan.pending as PendingWithDir;
		const suffix = state.sent ? "正文已送达，但返工未登记，请以最新指令为准。" : "返工正文未发出。";
		if (pending.cancellation.signal.aborted) return `任务 ${taskId} 已被取消，${suffix}`;
		// 登记身份：这条 talk 的登记对象必须还是内存里那一条。`owner` 只在「本条要入队/挂并发」的路径上要求，
		// `join`/`steer` 用的本来就是那一轮活 pending，`plan.pending` 是这一轮新造的对象，身份不同是正常的。
		const registered = this.host.pending.get(taskId) as PendingWithDir | undefined;
		if (state.owner && registered !== undefined && registered !== pending) {
			return `任务 ${taskId} 的返工登记已被另一条 talk 接手，${suffix}`;
		}
		// 权威行只认盘上这份快照：`reloadAssignedTasks()` 读盘失败会沿用内存旧快照，那样「行还在、归属没变」
		// 可能是假的，正文会发给盘上已结单/已改派的工单。快照由调用方整批读一次，读失败已统一 fail closed。
		const rec = ledger.get(taskId);
		if (!rec) return `任务 ${taskId} 已被结单（账本上已没有该工单），${suffix}`;
		// 归属也算账本：被改派/换了派活人的行，旧指令一律不能送到原成员手里。
		if (rec.target !== pending.target || rec.assigner !== (pending.assigner ?? "boss")) {
			return `任务 ${taskId} 的归属已变（已改派），${suffix}`;
		}
		return undefined;
	}

	/**
	 * 隔离性只认「活 pending」。
	 *
	 * `plan.pending` 可能是 `planFor` 新建的候补对象：它只看「有没有未启动的同目录 pending」，不看
	 * `taskPromise`/`concurrent`，而且成员已经在 `wt.path` 里时 `liveWorktree()` 返回 undefined，
	 * 新对象就不会带 `reworkWorktree` —— 拿它推断隔离性会把「隔离活 pending」误判成主目录单，
	 * 于是用 insert 驱动：正文进了主目录那一轮的会话，`run.reworkPrompt` 一个字都没写，重启即丢。
	 */
	private isIsolatedRework(item: ReworkOutcome): boolean {
		const live = this.host.pending.get(item.id) as QueuedTask | undefined;
		return item.plan.pending.reworkWorktree !== undefined || live?.reworkWorktree !== undefined;
	}

	/**
	 * 权威读账本 + 归属判定（**只作「值不值得动」的凭据，不作写入凭据**：真正的写入判定在各 mutate 回调内
	 * 用 `ownershipOfRow` 对锁内行再判一次，锁外预读随时可能过期）。读盘失败一律 fail closed。
	 */
	private ledgerOwnership(
		taskId: string,
		pending: QueuedTask,
		states: readonly TaskLifecycleState[] = START_STATES,
		startedAt?: number,
	): string | undefined {
		let row: AssignedTaskRecord | undefined;
		try {
			row = readTaskLedger(this.host.paths).get(taskId);
		} catch (error) {
			return `账本读失败（${(error as Error).message}），无法确认归属`;
		}
		return this.ownershipOfRow(row, pending, states, startedAt);
	}

	/**
	 * 这次调度还认不认锁内这一行：目标/派活人/成员代次逐项比对，状态必须停在本次调度应有的那一档。
	 *
	 * `generation` 只有两边都是数字时才比（旧账本没有这个字段，跳过以保持兼容）；`startedAt` 传入时额外校验
	 * `run.started` 确实是本轮写的 —— 同一 session 里别人重写过的 run 快照不能拿来当自己的收尾凭据。
	 */
	ownershipOfRow(
		row: AssignedTaskRecord | undefined,
		pending: QueuedTask,
		states: readonly TaskLifecycleState[] = START_STATES,
		startedAt?: number,
	): string | undefined {
		if (!row) return "账本上已没有该工单（可能已被其他前台结单）";
		if (row.target !== pending.target) return `归属已变（已改派给 ${row.target}）`;
		if (row.assigner !== (pending.assigner ?? "boss")) return "派活人已变（已改派）";
		if (typeof row.generation === "number" && typeof pending.generation === "number" && row.generation !== pending.generation) {
			return `成员代次已变（账本 ${row.generation}，本次 ${pending.generation}）`;
		}
		if (!states.includes(row.state)) return `账本状态是 ${row.state}，本轮已不属于这次调度`;
		const runStarted = row.run?.started?.at;
		if (
			startedAt !== undefined &&
			runStarted !== undefined &&
			row.run?.sessionId === this.host.options.sessionId &&
			runStarted !== startedAt
		) {
			return "run 快照已被换成本轮以外的回合";
		}
		return undefined;
	}

	/**
	 * 被取消/落空的那条登记：撤掉本次新建的内存占位，绝不把已结算的工单复活。
	 *
	 * 并进别人活 pending 的（`merge`）正文不动：那条 pending 自有驱动者，去留由它定（取消方大概率已经删了它）。
	 */
	private releaseAbandonedPending(taskId: string, plan: ReworkPlan): void {
		if (plan.merge) return;
		if (this.host.pending.get(taskId) !== plan.pending) return;
		this.host.pending.delete(taskId);
		this.host.concurrentTasks.delete(taskId);
		plan.pending.cancellation.abort();
	}

	getTaskText(options: { taskId?: string; section?: "all" | "plan" | "assigned" } = {}): string {
		this.host.reload();
		const now = Date.now();
		const formatInlinePlan = (plan: TaskPlanSnapshot | undefined): string => {
			if (!plan || plan.steps.length === 0) return "";
			const counts = planCounts(plan);
			const cur = counts.current ? ` · ${counts.current}` : "";
			return ` [plan ${counts.done}/${counts.total}${cur}]`;
		};
		const cleanId = options.taskId?.trim();
		if (cleanId) {
			if (cleanId.toLowerCase() === "goal") {
				const bossActive = this.assignedTasksOf("boss").find((r) => r.state === "active") ?? this.assignedTasksOf("boss")[0];
				const goal = bossActive ? extractTaskGoal(bossActive.text) : this.host.planState.task;
				return goal?.trim() ? `[GOAL]\n${goal.trim()}` : "当前没有设定任务目标。";
			}
			const rec = this.host.assignedTasks.get(cleanId);
			if (rec) {
				const wt = rec.worktreeBranch ? `\nworktree：${rec.worktreeBranch}` : "";
				const titleLine = rec.title ? `\n标题：${rec.title}` : "";
				const parentLine = rec.parentTaskId ? `\n上级任务：${rec.parentTaskId}` : "";
				const planBlock = rec.plan && rec.plan.steps.length > 0
					? (() => {
							const counts = planCounts(rec.plan);
							const age = formatDuration(Math.max(0, now - rec.plan.updatedAt));
							return `\n\n[PLAN ${counts.done}/${counts.total} · ${age}前更新]\n${renderPlanTreeLines(rec.plan).join("\n")}`;
						})()
					: "";
				const last = rec.lastReportText ? `\n\n[LAST REPORT]\n${rec.lastReportText}` : "";
				const ownerLabel = rec.target === "boss" ? "boss" : this.host.codenameOf(rec.target);
				return `[TASK ${rec.taskId}]${titleLine}\n状态：${rec.state}\n负责人：${ownerLabel}\n派活人：${rec.assignerLabel}${parentLine}${wt}\n报告：${rec.reportPath}\n\n${rec.text}${planBlock}${last}`;
			}
			const pending = this.host.pending.get(cleanId);
			if (pending) {
				return `[TASK ${cleanId}]\n状态：active\n负责人：${this.host.codenameOf(pending.target)}\n派活人：${pending.sender}\n\n${pending.text}`;
			}
			return `找不到任务：${cleanId}`;
		}

		const allRecords = [...this.host.assignedTasks.values()];
		const bossRecords = allRecords.filter((rec) => rec.target === "boss");
		const visibleBossMemberNames = new Set(bossVisibleMembers(this.host.team).allVisible.map((m) => m.name));
		// boss 概览仅展示两级可见成员的工单与状态（以及 boss 亲自派出的工单），第三级底层执行细节保持透明；
		// 显式按 taskId 查询（上方分支）不受限制，保障 boss 验收合并任意 worktree。
		const memberRecords = allRecords.filter(
			(rec) => rec.target !== "boss" && (visibleBossMemberNames.has(rec.target) || rec.assigner === "boss"),
		);
		const visiblePlanRecords = allRecords.filter(
			(rec) => rec.target === "boss" || visibleBossMemberNames.has(rec.target) || rec.assigner === "boss",
		);
		const rawGoal = this.host.planState.task?.trim();
		const section = options.section ?? "assigned";
		const parts: string[] = [];

		if (section === "assigned" && options.section === undefined && bossRecords.length === 0 && rawGoal) {
			parts.push(`[GOAL]\n${rawGoal}`);
		}

		if (section === "all" || section === "plan") {
			const withPlan = visiblePlanRecords.filter((rec) => rec.plan && rec.plan.steps.length > 0);
			if (withPlan.length === 0) {
				if (rawGoal && bossRecords.length === 0) {
					parts.push(`[GOAL]\n${rawGoal}\n\n[ACTIVE PLANS]\n当前暂无登记中的执行计划（plan）。`);
				} else {
					parts.push("[ACTIVE PLANS]\n当前暂无登记中的执行计划（plan）。");
				}
			} else {
				const planBlocks = [`[ACTIVE PLANS ${withPlan.length}]`];
				for (const rec of withPlan) {
					const ownerLabel = rec.target === "boss" ? "boss" : `${this.host.codenameOf(rec.target)}(${rec.target})`;
					const age = formatDuration(Math.max(0, now - rec.plan!.updatedAt));
					const goal = extractTaskGoal(rec.text).replace(/\s+/g, " ").trim();
					const shortGoal = clipText(goal, 80);
					planBlocks.push(`- ${ownerLabel} · ${rec.taskId}（${age}前更新）· ${shortGoal}`);
					for (const line of renderPlanTreeLines(rec.plan!, { indent: "  " })) {
						planBlocks.push(line);
					}
				}
				parts.push(planBlocks.join("\n"));
			}
		}

		if (section === "all" || section === "assigned") {
			if (bossRecords.length > 0) {
				const bossLines = [`[BOSS TASKS ${bossRecords.length}]`];
				for (const rec of bossRecords) {
					const summary = rec.title ? rec.title : clipText(extractTaskGoal(rec.text).replace(/\s+/g, " ").trim(), 140);
					bossLines.push(`- ${rec.taskId} [${rec.state}]${formatInlinePlan(rec.plan)} · ${summary}`);
				}
				parts.push(bossLines.join("\n"));
			}
			const members = bossVisibleMembers(this.host.team).allVisible;
			if (members.length > 0) {
				const byStatus = new Map(this.host.tracker.all().map((s) => [s.name, s]));
				const pendingByMember = new Map<string, string[]>();
				const planByMember = new Map<string, TaskPlanSnapshot>();
				for (const rec of memberRecords) {
					if (rec.state === "pending_review") {
						const list = pendingByMember.get(rec.target) ?? [];
						list.push(rec.taskId);
						pendingByMember.set(rec.target, list);
					} else if (rec.state === "active" && rec.plan && !planByMember.has(rec.target)) {
						planByMember.set(rec.target, rec.plan);
					}
				}
				const statusLines = ["[TEAM STATUS]"];
				for (const member of [...members].sort((a, b) => a.name.localeCompare(b.name))) {
					const st = byStatus.get(member.name);
					const state = st?.state ?? "idle";
					const dept = member.department?.trim() || "直属";
					const job = st?.taskId ? ` · ${st.taskId}` : "";
					const activePlan = planByMember.get(member.name);
					const planPart = activePlan
						? (() => {
								const c = planCounts(activePlan);
								return ` · plan ${c.done}/${c.total}${c.current ? `(${c.current})` : ""}`;
							})()
						: st?.planTotal
							? ` · plan ${st.planDone ?? 0}/${st.planTotal}`
							: "";
					const reviews = pendingByMember.get(member.name) ?? [];
					const reviewPart = reviews.length > 0 ? ` · pending_review: ${reviews.join(", ")}` : "";
					const note = st ? safeStatusNote(st.note) : undefined;
					const notePart = note && !(state === "idle" && note === "last task failed") ? ` · ${note}` : "";
					statusLines.push(`- ${this.host.codenameOf(member.name)}(${member.role}) · ${dept} · ${state}${job}${planPart}${reviewPart}${notePart}`);
				}
				parts.push(statusLines.join("\n"));
			}
			if (memberRecords.length === 0) {
				parts.push("[ASSIGNED TASKS]\n当前没有未结单的成员工单。");
			} else {
				const lines = [`[ASSIGNED TASKS ${memberRecords.length}]`];
				for (const rec of memberRecords) {
					const wt = rec.worktreeBranch ? ` worktree=${rec.worktreeBranch}` : "";
					const parentTag = rec.parentTaskId ? ` parent=${rec.parentTaskId}` : "";
					const summary = rec.title ? rec.title : clipText(extractTaskGoal(rec.text).replace(/\s+/g, " ").trim(), 140);
					lines.push(`- ${rec.taskId} [${rec.state}] ${this.host.codenameOf(rec.target)} ← ${rec.assignerLabel}${parentTag}${wt}${formatInlinePlan(rec.plan)} · ${summary}`);
				}
				parts.push(lines.join("\n"));
			}
			if (section === "assigned" && options.section === undefined && allRecords.some((r) => r.plan?.steps.length)) {
				parts.push('全队执行计划树：get_task({ section: "plan" })');
			}
		}
		return parts.join("\n\n");
	}

	/**
	 * 把屏障结算结果投给登记方：boss 直投；成员一律复用 `deliverMemberDirect` 的现有路由，
	 * 由它自己处理「不在册 / 已停活 / 暂停中 / 正常」四路（含离任部门交接簿兜底）。
	 *
	 * 已知限制（F6 遗留，本单不修）：`hasPausedTask` 只读盘 tasks.json，挡不住「只有 talk、无工单」
	 * 的暂停主管 —— 这种部长仍会被 `pool.insert` 唤醒；真正的暂停投递收口留给 F6/F9。
	 */
	private releaseBarrierEntry(
		entry: { owner: string; text: string; collected: BufferedReceipt[] },
		taskId: string,
	): void {
		const owner = entry.owner;
		if (owner === "boss") {
			this.host.deliverBossDirect(entry.text, false);
			return;
		}
		this.host.deliverMemberDirect(owner, entry.text, {
			from: "steward",
			taskId,
			department: this.host.team.members[owner]?.department,
		});
	}

	async finishTask(
		actor: string,
		taskId: string,
		options: { outcome?: "done" | "cancelled"; summary?: string } = {},
	): Promise<FinishTaskResult> {
		this.host.reload();
		const cleanId = taskId.trim();
		const record = this.host.assignedTasks.get(cleanId);
		const pendingJob = this.host.pending.get(cleanId);
		if (!record && !pendingJob) {
			return { ok: false, message: `找不到在途或待验收的任务 ${cleanId}（可能已结单或编号有误）` };
		}
		const target = record?.target ?? pendingJob!.target;
		const assigner = record?.assigner ?? pendingJob?.assigner ?? "boss";
		const verdict = authorize(this.host.team, { from: actor, action: "finish_task", assigner });
		if (!verdict.ok) return { ok: false, message: verdict.reason ?? "finish_task refused" };

		const outcome = options.outcome === "cancelled" ? "cancelled" : "done";
		if (target === "boss" && outcome === "done") {
			if (Object.keys(this.host.team.members).length === 0 && this.host.pendingApproval()) {
				return { ok: false, message: "首批雇佣申请仍在等用户批准，暂不能将根任务结单。" };
			}
			const openMemberTasks = [...this.host.assignedTasks.values()].filter(
				(rec) => rec.target !== "boss" && rec.taskId !== cleanId,
			);
			if (openMemberTasks.length > 0) {
				return {
					ok: false,
					message: `还有 ${openMemberTasks.length} 条成员工单未结单（${openMemberTasks.map((r) => r.taskId).join("、")}），请先验收或取消子工单后再结单根任务。`,
				};
			}
		}

		const codename = target === "boss" ? "boss" : this.host.codenameOf(target);
		const actorLabel = actor === "boss" ? "boss" : this.host.codenameOf(actor);
		const reportPath = record?.reportPath ?? reportFile(this.host.paths, cleanId);

		// 跨前台取消保护：若工单正在另一个仍在线的前台会话运行，当前前台无法发 abort 中止对方回合，直接拒绝而非假报取消成功。
		if (outcome === "cancelled" && !pendingJob) {
			let foreignRunning = false;
			try {
				const stored = readTasks(this.host.paths).find((t) => t.taskId === cleanId);
				if (stored) {
					if (stored.sessionId !== this.host.options.sessionId) {
						try {
							const release = lockTaskSession(this.host.paths, stored.sessionId);
							release();
						} catch {
							foreignRunning = true;
						}
					}
				}
			} catch {
				// 读 tasks.json 失败时由下面的严格账本写锁兜底。
			}
			if (foreignRunning) {
				return {
					ok: false,
					message: `无法取消任务 ${cleanId}：该任务正由另一个在线前台会话执行，当前前台无法跨进程中止；请回到原前台取消或使用 /steward stop。`,
				};
			}
		}

		let removed = false;
		try {
			// 结单是账本上的**删除事务**：只有本次在写锁内真的删掉了这一行才算结单成功。
			// 锁内重读的盘上账本若已无此行（另一个前台抢先结单/取消），`delete` 返回 false、`dirty`
			// 不置位，本次不能拿 `applied: true` 当成功——否则报告/历史/指标/屏障会重复跑一遍并
			// 覆盖先到者的成果。"记录不存在"与"报告文件已存在"都不是可靠判据：对方删账本与写报告
			// 之间本来就有窗口，所以这里不再有任何 "ok=true" 的例外分支。
			const mutation = this.mutateAssignedTasks((tasks, markDirty) => {
				if (!tasks.delete(cleanId)) return false;
				markDirty();
				return true;
			}, { strict: true });
			removed = mutation.applied && mutation.value === true;
		} catch (error) {
			return {
				ok: false,
				message: `结单失败：无法写入任务账本（${(error as Error).message}），请稍后重试。`,
			};
		}
		if (!removed) {
			// 锁内没删到这一行：这张单已被另一个前台结单/取消（或已不在盘上账本里）。一律不做任何
			// 副作用，并把本地视图同步回盘上真相，让调用方明确知道这次结单没有生效。
			this.host.reload();
			return {
				ok: false,
				message: `结单失败：任务 ${cleanId} 已被另一个前台结单或取消（盘上账本已无此行），本次未写入报告、历史与指标，请刷新后确认。`,
			};
		}

		const wasConcurrent = this.host.concurrentTasks.delete(cleanId);
		const metricGen = pendingJob?.generation ?? record?.generation ?? this.host.team.members[target]?.generation ?? 1;
		if (outcome === "cancelled" && target !== "boss") {
			this.host.usageTracker.cancelTask(target, metricGen, cleanId, this.host.usageOf(target));
		}
		let abortedFinishedTurn = false;
		if (outcome === "cancelled" && pendingJob) {
			const runningThisTask =
				!wasConcurrent &&
				(this.host.tracker.get(target)?.taskId === cleanId || this.host.worktrees.writers.get(cleanId) === target);
			const taskPromise = this.host.taskPromises.get(cleanId);
			// `pendingJob` 就是 `this.host.pending.get(cleanId)`（上面按同一 id 取的），abort 只作用到本对象；
			// 后续清理一律不用它的 `cancellation` 去摘别处的对象（同 id 后来重建的 pending 有自己的 signal）。
			pendingJob.cancellation.abort();
			this.host.pending.delete(cleanId);
			if (runningThisTask) {
				abortedFinishedTurn = true;
				await this.host.pool.abort(target).catch(() => {});
			}
			if (taskPromise) {
				await Promise.race([
					taskPromise.catch(() => {}),
					new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
				]);
			}
		} else if (pendingJob) {
			// 上级在原回合自然结束前已完成验收结单：摘出 pending 并打标，避免原回合收尾覆写已验收报告或补发重复回执。
			pendingJob.settledByFinish = true;
			this.host.pending.delete(cleanId);
			// 若该成员正挂在当前已结单任务的 `wait` 上，或写者已交卷并有排队新单等待出队，主动中止旧回合：
			// 立即释放旧 worktree 与队头，让排队新单走正规 executeTaskBody 切 worktree 并采集真实 metrics 基线，
			// 绝不留着僵尸回合继续运行或偷跑后续工单。
			const runningThisTask =
				!wasConcurrent &&
				(this.host.tracker.get(target)?.taskId === cleanId || this.host.worktrees.writers.get(cleanId) === target);
			const memberState = this.host.tracker.get(target)?.state;
			const hasNextQueued = [...this.host.pending.values()].some((p) => p !== pendingJob && p.target === target);
			if (
				runningThisTask &&
				(memberState === "waiting" || (this.host.isWriteTask(target) && record?.reportedDone === true && hasNextQueued))
			) {
				abortedFinishedTurn = true;
				const taskPromise = this.host.taskPromises.get(cleanId);
				pendingJob.cancellation.abort();
				await this.host.pool.abort(target).catch(() => {});
				if (taskPromise) {
					await Promise.race([
						taskPromise.catch(() => {}),
						new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
					]);
				}
			}
		}
		// 显式结单（验收 done / 取消 cancelled）都要结算关注该工单的屏障，同时唤醒处于 mode="any" 等待的派活人：
		// 屏障登记的是工单号，结单后回执不会再由成员回合送达，只能在这里收口。
		// 放在上面两条分支之外，是因为暂停或跨会话时工单已不在 pending（pendingJob === undefined）。
		const kind = outcome === "cancelled" ? "cancelled" : "done";
		this.notifyWaitersTaskEnded([{ taskId: cleanId, target, assigner }], {
			kind,
			reason: outcome === "cancelled" ? `由 ${actorLabel} 取消` : `由 ${actorLabel} 结单`,
			skipOwners: new Set([actor]),
		});

		const finishedAt = Date.now();
		const wt = this.host.worktreeOf(cleanId);
		const finalReply = [record?.lastReportText, options.summary ? `[验收结单 · ${actorLabel}] ${options.summary}` : ""]
			.filter(Boolean)
			.join("\n\n");
		if (!this.host.closing && (finalReply || !existsSync(reportPath))) {
			try {
				mkdirSync(this.host.paths.reports, { recursive: true });
				const body = renderReport({
					taskId: cleanId,
					member: target,
					task: record?.text ?? pendingJob?.text ?? "",
					reply: finalReply || (outcome === "cancelled" ? "任务已由上级取消。" : "任务已由上级验收结单。"),
					// 取消会把状态写成 `failed`，`renderReport` 那时只认 `delivery`；不传就等于把正式交付正文抹成诊断串。
					// 但只认账本上的正式交付标志：失败回合留下的 `失败：…` 文案不是交付物，抬进 `## Result` 就是伪造正文。
					// 判据用标志而不是文案前缀；`finalReply` 也不能用，它带着 `[验收结单 · …]` 验收尾注。
					delivery: record?.reportedDone === true ? record.lastReportText?.trim() || undefined : undefined,
					error: outcome === "cancelled" ? "cancelled by assigner" : undefined,
					startedAt: record?.createdAt ?? pendingJob?.acceptedAt ?? finishedAt,
					finishedAt,
					sessionFile: target === "boss" ? "boss" : (this.host.pool.sessionOf(target) ?? sessionFile(this.host.paths, target)),
					selfEdits: this.host.planState.selfEditCount,
					planMarkdown: renderPlanMarkdownSection(record?.plan),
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

		// 若本工单尚未在 metrics.jsonl 记录为 done（或返工轮次持有未结算桶），在此补记 done 指标；
		// 并行任务与提前偷跑排队单均从 `usageTracker` 提取真实归账用量，不再写成 0。
		const hasUnsettledBucket = target !== "boss" && outcome === "done"
			? this.host.usageTracker.hasUnsettledBucket(target, metricGen, cleanId)
			: false;
		if (!this.host.closing && target !== "boss" && outcome === "done" && (record?.metricStatus !== "done" || hasUnsettledBucket)) {
			try {
				const baseline = pendingJob?.metricBaseline;
				const member = this.host.team.members[target];
				const settled = this.host.usageTracker.consumeTask(target, metricGen, cleanId, this.host.usageOf(target), finishedAt);
				const skipEmptyDuplicate = record?.metricStatus === "done" && settled && settled.usage.total === 0 && settled.cost === 0;
				if (!skipEmptyDuplicate) {
					const startedAt =
						settled?.meta.startedAt ??
						baseline?.startedAt ??
						pendingJob?.started?.at ??
						record?.run?.started?.at ??
						record?.createdAt ??
						pendingJob?.acceptedAt ??
						finishedAt;
					const role: Role = settled?.meta.role ?? baseline?.memberRole ?? member?.role ?? "worker";
					const department = settled?.meta.department ?? baseline?.memberDepartment ?? member?.department ?? record?.assignerDepartment ?? "";
					const model =
						settled?.meta.model ??
						baseline?.memberModel ??
						(member ? resolveMemberModelConfig(member, this.host.config, this.host.defaultModel).model : undefined);
					let usage = { ...ZERO_USAGE };
					let cost = 0;
					if (record?.metricStatus === undefined || hasUnsettledBucket) {
						if (settled) {
							usage = settled.usage;
							cost = settled.cost;
						} else if (baseline !== undefined && record?.metricStatus === undefined) {
							const afterUsage = this.host.usageOf(target);
							usage = usageDelta(baseline.beforeUsage.usage, afterUsage.usage);
							cost = Math.max(0, afterUsage.cost - baseline.beforeUsage.cost);
						}
					}
					appendTaskMetric(this.host.paths, {
						version: 1,
						taskId: cleanId,
						member: target,
						codename,
						role,
						department,
						status: "done",
						startedAt,
						finishedAt,
						durationMs: Math.max(0, finishedAt - startedAt),
						usage,
						cost,
						worktree: settled?.meta.worktree ?? baseline?.worktree ?? Boolean(record?.worktreeBranch || wt),
						retries: 0,
						...(model ? { model } : {}),
						...(record?.title ? { title: record.title } : {}),
						...(record?.parentTaskId ? { parentTaskId: record.parentTaskId } : {}),
						...(record?.rootTaskId ? { rootTaskId: record.rootTaskId } : {}),
					});
				}
			} catch {
				// 指标落盘失败不阻断结单。
			}
		}

		if (!this.host.closing) {
			try {
				const createdAt = record?.createdAt ?? pendingJob?.acceptedAt ?? finishedAt;
				const assignerLabel =
					assigner === "boss"
						? "boss"
						: assigner === "user"
							? "用户"
							: this.host.team.members[assigner]
								? this.host.codenameOf(assigner)
								: record?.assignerLabel || assigner;
				const worktreeBranch = record?.worktreeBranch ?? wt?.branch;
				const summaryText = options.summary?.trim() || record?.lastReportText?.trim() || undefined;
				appendTaskHistory(this.host.paths, {
					version: 1,
					taskId: cleanId,
					assigner,
					assignerLabel,
					target,
					targetLabel: codename,
					department: this.host.team.members[target]?.department ?? record?.assignerDepartment ?? "",
					...(record?.title ? { title: record.title } : {}),
					...(record?.parentTaskId ? { parentTaskId: record.parentTaskId } : {}),
					...(record?.rootTaskId ? { rootTaskId: record.rootTaskId } : {}),
					text: record?.text ?? pendingJob?.text ?? "",
					outcome,
					createdAt,
					finishedAt,
					durationMs: Math.max(0, finishedAt - createdAt),
					closedBy: actor,
					closedByLabel: actorLabel,
					...(worktreeBranch ? { worktreeBranch } : {}),
					...(reportPath ? { reportPath } : {}),
					...(summaryText ? { summary: summaryText } : {}),
				}, {
					// 告警必须经 host 转发到 UI：进程内的 console.warn 只进 rack 的 stderr 尾巴，用户看不见。
					onUnpersisted: (message) => this.host.onWarning(message),
				});
			} catch {
				// 任务历史落盘失败不阻断结单。
			}
		}

		if (!this.host.closing && outcome === "done" && finalReply.trim()) {
			try {
				recordFact(
					this.host.paths,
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

		const summaryNote = options.summary ? `：${options.summary}` : "";
		const actionLabel = outcome === "cancelled" ? "取消" : "验收结单";
		if (target === "boss") {
			const remainingBoss = this.assignedTasksOf("boss");
			const nextBoss = remainingBoss.find((r) => r.state === "active") ?? remainingBoss[0];
			this.host.planState.task = nextBoss ? extractTaskGoal(nextBoss.text) : undefined;
			if (remainingBoss.length === 0) {
				this.host.planState.finished = true;
			}
			this.host.emitViz({
				kind: "message",
				from: "boss",
				fromLabel: "boss",
				to: "system",
				toLabel: "steward",
				messageKind: "finish",
				ok: outcome === "done",
				taskId: cleanId,
				summary: `根任务${actionLabel}${summaryNote}`,
			});
			this.host.onChange();
			return {
				ok: true,
				taskId: cleanId,
				target: "boss",
				codename: "boss",
				outcome,
				reportPath,
				message: `已${actionLabel}根任务 ${cleanId}（报告：${reportPath}）。`,
			};
		}

		const remainingForTarget = this.assignedTasksOf(target);
		this.host.refreshMemberPlanStatus(target);
		await this.host.syncMemberContext(target, true);
		this.host.broadcastMemberContexts(false);

		this.host.emitViz({
			kind: "message",
			from: actor,
			fromLabel: actorLabel,
			to: target,
			toLabel: codename,
			messageKind: "finish",
			ok: outcome === "done",
			taskId: cleanId,
			summary: `${actionLabel}（已移出任务目录）${summaryNote}`,
		});

		const memberTracker = this.host.tracker.get(target);
		const memberStatus = memberTracker?.state ?? "idle";
		const runningFinishedTask = memberTracker?.taskId === cleanId;
		const hasActiveRemaining = remainingForTarget.some((r) => r.state === "active");
		const hasQueuedOnlyOnFinishedTurn = runningFinishedTask && !hasActiveRemaining && remainingForTarget.length > 0;
		const notice = `[steward] 任务 ${cleanId} 已由 ${actorLabel} ${actionLabel}${summaryNote}。${remainingForTarget.length === 0 ? "当前已无剩余任务，可保持空闲。" : `当前仍有 ${remainingForTarget.length} 项在途任务（见最新状态块 [TASKS]）。`}`;
		if (this.host.team.members[target] && !this.host.stoppingMembers.has(target)) {
			// 若刚中止了 `cleanId` 的旧回合（可能刚由 `requeueSurvivingConcurrentTasks` 排起下一单），
			// 或成员正在收尾刚结掉的 `cleanId` 且剩余任务全在队列里等待出队，一律走 `pool.say` 只记历史不唤醒，
			// 避免与新出队任务的 `pool.runTask` 抢跑开新回合或把成员唤醒在已结单任务的僵尸回合里；
			// 仅在运行中且无上述竞态风险，或正在等待另一条已激活任务时才用 `pool.insert`。
			const shouldWake =
				!abortedFinishedTurn &&
				!hasQueuedOnlyOnFinishedTurn &&
				(memberStatus === "running" || (memberStatus === "waiting" && !runningFinishedTask && hasActiveRemaining));
			if (shouldWake) {
				void this.host.pool.insert(target, notice).catch(() => {});
			} else {
				void this.host.pool.say(target, notice).catch(() => {});
			}
		}

		let worktreeHint = "";
		if (wt) {
			const validity = inspectWorktreeValidity(wt);
			if (outcome === "cancelled") {
				worktreeHint = validity.valid
					? actor === "boss"
						? `\n[worktree] 任务已取消，关联隔离目录 ${wt.path}（分支 ${wt.branch || "无"}）仍有现场（${validity.reason}），确认无需保留请调用 worktree({ action: "drop", taskId: "${cleanId}", force: true }) 强制清理。`
						: `\n[worktree] 任务已取消，关联隔离目录 ${wt.path}（分支 ${wt.branch || "无"}）仍有现场（${validity.reason}），确认无需保留请上报 boss 强制丢弃。`
					: `\n[worktree] 关联隔离目录 ${wt.path}（分支 ${wt.branch || "无"}）已无效（${validity.reason}），请调用 worktree({ action: "drop", taskId: "${cleanId}" }) 或 worktree({ action: "prune" }) 清理。`;
			} else if (!validity.valid) {
				worktreeHint = `\n[worktree] 关联隔离目录 ${wt.path}（分支 ${wt.branch || "无"}）已无效（${validity.reason}），请调用 worktree({ action: "drop", taskId: "${cleanId}" }) 或 worktree({ action: "prune" }) 清理。`;
			} else if (actor === "boss") {
				worktreeHint = `\n[worktree] 关联隔离目录 ${wt.path}（分支 ${wt.branch || "无"}）仍有未合入内容（${validity.reason}），请用 worktree({ action: "show" | "merge" | "drop", taskId: "${cleanId}" }) 处理（强制丢弃需传 force: true）。`;
			} else {
				worktreeHint = `\n[worktree] 关联隔离目录 ${wt.path}（分支 ${wt.branch || "无"}）仍有未合入内容（${validity.reason}），请上报 boss 验收合并或由 boss 强制丢弃。`;
			}
		}

		this.host.onChange();
		return {
			ok: true,
			taskId: cleanId,
			target,
			codename,
			outcome,
			reportPath,
			message: `已${actionLabel} ${codename} 的任务 ${cleanId}（已从其 [TASKS] 状态块移除，报告：${reportPath}）。${worktreeHint}`,
		};
	}

	async updateTask(
		actor: string,
		taskIdRaw: string,
		patch: TaskPatchInput,
	): Promise<UpdateTaskResult> {
		this.host.reload();
		const cleanId = taskIdRaw.trim();
		if (!cleanId) return { ok: false, status: "blocked", message: "update_task 的 taskId 不能为空" };
		const hasAnyField =
			patch.title !== undefined ||
			patch.goal !== undefined ||
			patch.files !== undefined ||
			patch.context !== undefined ||
			patch.boundaries !== undefined ||
			patch.verify !== undefined;
		if (!hasAnyField) {
			return { ok: false, status: "blocked", message: "update_task 至少需要提供一项要修改的字段（title / goal / files / context / boundaries / verify）" };
		}
		if (patch.goal !== undefined && !hasVisibleText(patch.goal)) {
			return { ok: false, status: "blocked", message: "update_task 的 goal 不能为空" };
		}

		this.reloadAssignedTasks();
		const record = this.host.assignedTasks.get(cleanId);
		if (!record) {
			return { ok: false, status: "blocked", message: `找不到未结单的任务 ${cleanId}（可能已结单或编号有误）` };
		}
		const verdict = authorize(this.host.team, { from: actor, action: "update_task", assigner: record.assigner });
		if (!verdict.ok) {
			return { ok: false, status: "blocked", message: verdict.reason ?? "update_task refused" };
		}
		if (record.target !== "boss" && this.host.isPaused) {
			return { ok: false, status: "blocked", message: "团队当前已暂停，请先调用 resume 恢复工作后再修改成员任务。" };
		}

		// 新工单优先用落盘的结构化契约合并（无损）；旧账本没有 `brief` 才回落到解析正文。
		const merged = mergeTaskBrief(record.text, patch, record.brief);
		const { text: nextText, files: nextFiles } = merged;
		const warnings =
			record.target !== "boss" && patch.files !== undefined
				? this.collectFileOverlapWarnings(record.target, nextFiles)
				: [];

		let prevState: TaskLifecycleState = record.state;
		try {
			this.mutateAssignedTasks((tasks, markDirty) => {
				const rec = tasks.get(cleanId);
				if (!rec) throw new Error(`任务 ${cleanId} 已不存在`);
				prevState = rec.state;
				if (patch.title !== undefined) {
					const nextTitle = normalizeTaskTitle(patch.title);
					if (nextTitle) rec.title = nextTitle;
					else delete rec.title;
				}
				rec.text = nextText;
				rec.brief = merged.brief;
				if (rec.run) {
					if (nextFiles.length > 0) rec.run.files = nextFiles;
					else delete rec.run.files;
				}
				const taskFilePath = taskBodyFile(this.host.paths, cleanId);
				if (nextText.length > MEMBER_TASK_MAX_CHARS) {
					try {
						mkdirSync(dirname(taskFilePath), { recursive: true });
						writeFileSync(taskFilePath, nextText, "utf8");
						// 账本存绝对路径：成员在隔离 checkout 里也只有绝对路径能打开本团队的状态目录。
						rec.taskFile = taskFilePath;
					} catch {
						// 落盘失败不阻断修改。
					}
				} else if (rec.taskFile) {
					delete rec.taskFile;
					try {
						unlinkSync(taskFilePath);
					} catch {
						// ignore
					}
				}
				markDirty();
			}, { strict: true });
		} catch (error) {
			return { ok: false, status: "error", message: `修改任务失败：${(error as Error).message}` };
		}

		const pendingJob = this.host.pending.get(cleanId);
		if (pendingJob) {
			pendingJob.text = nextText;
			if (nextFiles.length > 0) pendingJob.files = nextFiles;
			else delete pendingJob.files;
		}

		const actorLabel = actor === "boss" ? "boss" : this.host.codenameOf(actor);
		if (record.target === "boss") {
			this.host.planState.task = extractTaskGoal(nextText);
			this.host.emitViz({
				kind: "message",
				from: actor,
				fromLabel: actorLabel,
				to: "boss",
				toLabel: "boss",
				messageKind: "assign",
				taskId: cleanId,
				summary: `更新根任务：${extractTaskGoal(nextText)}`,
			});
			this.host.onChange();
			return {
				ok: true,
				taskId: cleanId,
				target: "boss",
				codename: "boss",
				message: `已更新根任务 ${cleanId}（已同步至最新 [TASKS]）。`,
			};
		}

		const codename = this.host.codenameOf(record.target);
		// 待验收单的契约修订必须真把工单打回返工（成员才会看到可执行的 Current）；
		// `sendTalk` 也会拒（暂停/账本未落盘/会话不可用），那时不能对上级假报「已重激活」。
		let reactivateError: string | undefined;
		if (prevState === "pending_review") {
			const reactivated = await this.sendTalk(
				actor,
				record.target,
				`任务 ${cleanId} 契约已更新，请按最新状态块 [TASKS] 完成调整后重新提交验收。`,
				cleanId,
			);
			if (!reactivated.ok) {
				reactivateError = reactivated.message ?? "返工未激活";
				await this.host.syncMemberContext(record.target, true).catch(() => {});
			}
		} else {
			await this.host.syncMemberContext(record.target, true).catch(() => {});
			if (prevState === "active") {
				const targetMember = this.host.team.members[record.target];
				const streaming = targetMember && isSuperiorOf(this.host.team, actor, targetMember) ? "steer" : "followUp";
				void this.host.pool
					.insert(
						record.target,
						`[from ${actorLabel}]\n任务 ${cleanId} 契约已更新（见下方最新状态块 [TASKS]），请按新契约推进。`,
						undefined,
						streaming,
					)
					.catch(() => {});
			}
		}
		this.host.emitViz({
			kind: "message",
			from: actor,
			fromLabel: actorLabel,
			to: record.target,
			toLabel: codename,
			messageKind: "assign",
			taskId: cleanId,
			summary: `更新任务：${extractTaskGoal(nextText)}`,
		});
		this.host.onChange();
		return {
			ok: true,
			taskId: cleanId,
			target: record.target,
			codename,
			...(prevState === "pending_review" && !reactivateError ? { reactivated: true } : {}),
			...(warnings.length > 0 ? { warnings } : {}),
			message:
				prevState !== "pending_review"
					? `已更新 ${codename} 的任务 ${cleanId}（状态：${prevState}）。`
					: reactivateError
						? `已更新 ${codename} 的任务 ${cleanId}，但返工未激活（${reactivateError}）；成员没有按新契约重做，请稍后重试或改派。`
						: `已更新 ${codename} 的任务 ${cleanId}（状态：已重激活为 active）。`,
		};
	}

	updatePlan(actor: string, rawInput: unknown): UpdatePlanResult {
		const checked = validatePlanInput(rawInput);
		if (!checked.ok) return { ok: false, message: checked.message };

		this.reloadAssignedTasks();
		const ownOpen = this.assignedTasksOf(actor).filter(
			(rec) => rec.state === "active" || rec.state === "queued",
		);
		let targetTaskId = checked.taskId;
		if (targetTaskId) {
			const exact = this.host.assignedTasks.get(targetTaskId);
			if (!exact) {
				return { ok: false, message: `找不到未结单任务 ${targetTaskId}` };
			}
			if (exact.target !== actor) {
				return { ok: false, message: `任务 ${targetTaskId} 不属于你，不能为其写入 plan` };
			}
		} else {
			const activeOwn = ownOpen.filter((rec) => rec.state === "active");
			const candidates = activeOwn.length > 0 ? activeOwn : ownOpen;
			if (candidates.length === 0) {
				return {
					ok: false,
					message:
						actor === "boss"
							? '当前没有激活的根任务：请先调用 create_task({ target: "boss", goal: "..." }) 创建根任务后再制定 plan。'
							: "你当前没有激活的任务，无需调用 plan。",
				};
			}
			if (candidates.length > 1) {
				if (actor === "boss") {
					// 省略 taskId 一律跟着界面 `[TASKS] Current` 走（active 优先，同序第一条）；
					// 取最后一条会让 boss 想接着做 A 的 plan 静默写到后建的 B 上，而块里仍展示 A 的步骤树。
					targetTaskId = candidates[0]!.taskId;
				} else {
					return {
						ok: false,
						message: `你当前有 ${candidates.length} 条并行任务（${candidates.map((r) => r.taskId).join("、")}），请在 plan 中显式传 taskId。`,
					};
				}
			} else {
				targetTaskId = candidates[0]!.taskId;
			}
		}

		const resolvedId = targetTaskId;
		let savedPlan: TaskPlanSnapshot | undefined;
		const mutation = this.mutateAssignedTasks((tasks, markDirty): { ok: boolean; reason?: string } => {
			const rec = tasks.get(resolvedId);
			if (!rec || rec.target !== actor) {
				return { ok: false, reason: `任务 ${resolvedId} 已不在你的未结单列表中` };
			}
			if (checked.steps.length === 0) {
				if (rec.plan) {
					delete rec.plan;
					markDirty();
				}
				savedPlan = undefined;
				return { ok: true };
			}
			const unchanged =
				rec.plan !== undefined &&
				(rec.plan.note ?? undefined) === checked.note &&
				rec.plan.steps.length === checked.steps.length &&
				rec.plan.steps.every(
					(step, idx) => step.title === checked.steps[idx]?.title && step.status === checked.steps[idx]?.status,
				);
			if (unchanged) {
				savedPlan = rec.plan;
				return { ok: true };
			}
			const nextPlan: TaskPlanSnapshot = {
				...(checked.note ? { note: checked.note } : {}),
				steps: checked.steps,
				updatedAt: Date.now(),
				revision: (rec.plan?.revision ?? 0) + 1,
			};
			rec.plan = nextPlan;
			savedPlan = nextPlan;
			markDirty();
			return { ok: true };
		});

		if (!mutation.applied) {
			return { ok: false, message: `plan 未能写入任务账本（reason=${mutation.reason}），请稍后重试。` };
		}
		if (!mutation.value.ok) {
			return { ok: false, message: mutation.value.reason ?? "plan 更新失败" };
		}

		if (actor !== "boss") {
			this.host.refreshMemberPlanStatus(actor, savedPlan ? renderPlanTreeLines(savedPlan) : undefined);
			// 严守零重锚：仅更新宿主缓存块供后续压缩/重启使用，reanchor=false 绝不触发 LiveContext 重锚。
			void this.host.syncMemberContext(actor, false).catch(() => {});
		} else {
			this.host.onChange();
		}

		return {
			ok: true,
			taskId: resolvedId,
			plan: savedPlan,
			message: formatPlanReceipt(savedPlan, resolvedId),
		};
	}

	private resolveTaskLineage(
		taskId: string,
		assignerId: string,
		isUserDirect: boolean,
		explicitParentId: string | undefined,
		tasks: ReadonlyMap<string, AssignedTaskRecord>,
	): { parentTaskId?: string; rootTaskId: string } {
		let cachedHistory: Map<string, { taskId: string; target: string; parentTaskId?: string; rootTaskId?: string }> | undefined;
		const lookup = (id: string): { taskId: string; target: string; parentTaskId?: string; rootTaskId?: string } | undefined => {
			const live = tasks.get(id);
			if (live) return live;
			if (!cachedHistory) {
				cachedHistory = new Map(readTaskHistory(this.host.paths).map((h) => [h.taskId, h]));
			}
			return cachedHistory.get(id);
		};

		let parentId: string | undefined;
		const rawExplicit = explicitParentId?.trim();
		if (rawExplicit) {
			if (rawExplicit === taskId) throw new Error("父任务不能指向自身");
			const found = lookup(rawExplicit);
			if (!found) throw new Error(`找不到指定的父任务：${rawExplicit}`);
			if (assignerId !== "boss" && found.target !== assignerId) {
				throw new Error(`指定的父任务 ${rawExplicit} 不属于你名下的任务，无法挂接子任务`);
			}
			parentId = found.taskId;
		} else if (!isUserDirect) {
			const candidates = [...tasks.values()].filter(
				(rec) => rec.target === assignerId && (rec.state === "active" || rec.state === "queued"),
			);
			candidates.sort((a, b) => {
				const rankA = a.state === "active" ? 0 : 1;
				const rankB = b.state === "active" ? 0 : 1;
				return rankA - rankB || b.createdAt - a.createdAt;
			});
			parentId = candidates[0]?.taskId;
		}

		if (!parentId) return { rootTaskId: taskId };

		let rootId = parentId;
		const visited = new Set<string>([taskId]);
		let cursor: string | undefined = parentId;
		while (cursor && !visited.has(cursor)) {
			visited.add(cursor);
			const node = lookup(cursor);
			if (!node) {
				rootId = cursor;
				break;
			}
			if (node.rootTaskId) {
				rootId = node.rootTaskId;
				break;
			}
			rootId = node.taskId;
			cursor = node.parentTaskId;
		}
		return { parentTaskId: parentId, rootTaskId: rootId };
	}

	async insert(
		targetRaw: string,
		text: string,
		opts: {
			taskId?: string;
			assigner?: string;
			sender?: string;
			title?: string;
			parentTaskId?: string;
			isolate?: boolean;
			files?: string[];
			brief?: TaskBrief;
		} = {},
	): Promise<TalkResult> {
		this.host.reload();
		if (!text.trim()) throw new Error("任务正文不能为空");
		// 与展示正文同源落盘：局部更新只改这一个字段，不再反解正文。
		const storedBrief = toStoredBrief(opts.brief);
		const normTitle = normalizeTaskTitle(opts.title ?? opts.brief?.title);
		const explicitParentId = (opts.parentTaskId ?? opts.brief?.parentTaskId)?.trim() || undefined;
		const trimmedTarget = targetRaw.trim();
		const isSelfBoss = ["boss", "self", "me"].includes(trimmedTarget.toLowerCase());
		if (isSelfBoss) {
			if (opts.assigner && opts.assigner !== "boss") {
				throw new Error("拒绝：不能给 boss 创建任务，向上级汇报请用 report");
			}
			const taskId = assertSafeName(opts.taskId ?? makeTaskId(), "task id");
			const reportPath = reportFile(this.host.paths, taskId);
			if (this.host.assignedTasks.has(taskId) || existsSync(reportPath)) {
				throw new Error(`任务 ${taskId} 已存在`);
			}
			let taskFile: string | undefined;
			if (text.length > MEMBER_TASK_MAX_CHARS) {
				try {
					const bodyPath = taskBodyFile(this.host.paths, taskId);
					mkdirSync(dirname(bodyPath), { recursive: true });
					writeFileSync(bodyPath, text, "utf8");
					taskFile = bodyPath;
				} catch {
					// 落盘失败不阻断立项。
				}
			}
			this.mutateAssignedTasks((tasks, markDirty) => {
				if (tasks.has(taskId)) throw new Error(`任务 ${taskId} 已存在`);
				tasks.set(taskId, {
					taskId,
					target: "boss",
					assigner: "user",
					assignerLabel: "user",
					...(normTitle ? { title: normTitle } : {}),
					rootTaskId: taskId,
					text,
					...(storedBrief ? { brief: storedBrief } : {}),
					...(taskFile ? { taskFile } : {}),
					state: "active",
					reportPath,
					createdAt: Date.now(),
				});
				markDirty();
			}, { strict: true });
			const pureGoal = extractTaskGoal(text);
			this.host.planState.task = pureGoal;
			this.host.planState.finished = false;
			this.host.emitViz({
				kind: "message",
				from: "user",
				fromLabel: "你",
				to: "boss",
				toLabel: "boss",
				messageKind: "assign",
				taskId,
				summary: normTitle ?? pureGoal,
			});
			this.host.onChange();
			return {
				taskId,
				target: "boss",
				...(normTitle ? { title: normTitle } : {}),
				rootTaskId: taskId,
				reply: "",
				reportPath,
			};
		}

		const target = trimmedTarget;
		assertSafeName(target, "member name");
		if (!this.host.team.members[target]) {
			const known = Object.keys(this.host.team.members).join(", ") || "(none)";
			throw new Error(`unknown member "${target}"; team: ${known}`);
		}
		this.host.assertOpen(target);
		if (this.host.isPaused) {
			throw new Error("团队当前已暂停，请先调用 resume 或 /steward resume 恢复工作后再派活。");
		}
		const taskId = assertSafeName(opts.taskId ?? makeTaskId(), "task id");
		const reportPath = reportFile(this.host.paths, taskId);
		if (this.host.pending.has(taskId) || existsSync(reportPath) || (opts.taskId && this.host.worktreeOf(taskId))) {
			throw new Error(`任务 ${taskId} 已存在`);
		}
		const warnings = this.collectFileOverlapWarnings(target, opts.files);
		const isUserDirect = opts.sender === "user" && !opts.assigner;
		const fromId = isUserDirect ? "user" : (opts.assigner ?? "boss");
		const fromLabel = isUserDirect ? "你" : fromId === "boss" ? "boss" : this.host.codenameOf(fromId);
		const assignerMember = opts.assigner ? this.host.team.members[opts.assigner] : undefined;

		// 第一轮预检：只读盘上账本，不构造 pendingTask、不写任何东西。
		if (this.host.hasPausedTask(target)) throw new Error(`${target} 还有暂停的任务，请回到原 Pi 会话说「继续」。`);
		const concurrentNonWrite = !this.host.isWriteTask(target) && this.host.taskQueues.has(target);
		const initialState: TaskLifecycleState = this.host.isWriteTask(target) && this.host.taskQueues.has(target) ? "queued" : "active";
		const pendingTask = this.newPendingTask(target, text, opts.assigner, opts.sender, opts.isolate, opts.files);

		let running: Promise<void> | undefined;
		let taskFile: string | undefined;
		let taskFilePath: string | undefined;
		let assignedWritten = false;
		let resolvedLineage: { parentTaskId?: string; rootTaskId: string } = { rootTaskId: taskId };
		const { sessionId } = this.host.options;
		if (sessionId) this.host.releaseTaskSession ??= lockTaskSession(this.host.paths, sessionId);
		try {
			this.mutateAssignedTasks((tasks, markDirty) => {
				const activeRuns: StoredTask[] = [];
				for (const rec of tasks.values()) {
					if (!rec.run?.sessionId) continue;
					const st: StoredTask = {
						taskId: rec.taskId,
						target: rec.target,
						text: rec.text,
						assigner: rec.assigner === "boss" ? undefined : rec.assigner,
						assignerDepartment: rec.assignerDepartment,
						assignerGeneration: rec.assignerGeneration,
						isolate: rec.run.isolate,
						files: rec.run.files,
						sessionId: rec.run.sessionId,
						sender: rec.run.sender,
						generation: rec.run.generation ?? rec.generation ?? 1,
						acceptedAt: rec.run.acceptedAt,
						started: rec.run.started,
						reworkPrompt: rec.run.reworkPrompt,
						reworkWorktree: rec.run.reworkWorktree,
						priorReportKey: rec.run.priorReportKey,
					};
					if (!isTaskReportSettled(this.host.paths, st)) activeRuns.push(st);
				}
				if (activeRuns.some((task) => task.taskId === taskId)) throw new Error(`任务 ${taskId} 已存在`);
				if (this.host.hasPausedTask(pendingTask.target, activeRuns)) {
					throw new Error(`${pendingTask.target} 还有暂停的任务，请回到原 Pi 会话说「继续」。`);
				}
				resolvedLineage = this.resolveTaskLineage(
					taskId,
					opts.assigner ?? "boss",
					isUserDirect,
					explicitParentId,
					tasks,
				);
				if (text.length > MEMBER_TASK_MAX_CHARS) {
					try {
						taskFilePath = taskBodyFile(this.host.paths, taskId);
						mkdirSync(dirname(taskFilePath), { recursive: true });
						writeFileSync(taskFilePath, text, "utf8");
						taskFile = taskFilePath;
					} catch {
						// 落盘失败不阻断派活。
					}
				}
				tasks.set(taskId, {
					taskId,
					target,
					assigner: opts.assigner ?? "boss",
					assignerLabel: fromLabel,
					assignerDepartment: assignerMember?.department,
					assignerGeneration: assignerMember?.generation,
					...(normTitle ? { title: normTitle } : {}),
					...(resolvedLineage.parentTaskId ? { parentTaskId: resolvedLineage.parentTaskId } : {}),
					rootTaskId: resolvedLineage.rootTaskId,
					text,
					...(storedBrief ? { brief: storedBrief } : {}),
					...(taskFile ? { taskFile } : {}),
					state: initialState,
					reportPath,
					createdAt: Date.now(),
					generation: pendingTask.generation,
					...(sessionId ? { run: toRunSnapshot(pendingTask, sessionId) } : {}),
				});
				markDirty();
			}, { strict: true });
			assignedWritten = true;
			this.host.pending.set(taskId, pendingTask);

			if (!concurrentNonWrite) {
				running = this.queueTask(taskId, pendingTask, reportPath);
				void running.catch(() => {});
			}
		} catch (error) {
			this.rollbackInsert(taskId, pendingTask, taskFilePath, assignedWritten);
			throw error;
		}

		// 事件发布是整个派活流程里**最后一个**副作用，必须落在各段 try/catch 之外：
		// 正常分支等 `queueTask` 真登记完、忙碌非写分支等真实交付或回退排队成功才发。
		// 这样界面观察者抛错只丢一条 viz，不会把已经入账、已经排上回合的工单按「失败」回滚掉；
		// 反过来，被拒或已回滚的派活一条 assign 都不会漏出去。
		const announce = () =>
			this.host.emitViz({
				kind: "message",
				from: fromId,
				fromLabel,
				to: target,
				toLabel: this.host.codenameOf(target),
				messageKind: isUserDirect ? "user" : "assign",
				taskId,
				summary: text,
			});

		// 成员正忙（非写任务）：回退独立排队。`queueTask` 的副作用都排在入队之后，同步抛出时
		// 队尾还没被碰过，所以失败只回滚本次登记，绝不 `taskQueues.delete(target)` 连既有队尾一起摘。
		const queueFallback = () => {
			let queued: Promise<void>;
			try {
				queued = this.queueTask(taskId, pendingTask, reportPath);
			} catch (error) {
				this.rollbackInsert(taskId, pendingTask, taskFilePath, true);
				throw error;
			}
			void queued.catch(() => {});
			announce();
		};

		const talkResult: TalkResult = {
			taskId,
			target,
			...(normTitle ? { title: normTitle } : {}),
			...(resolvedLineage.parentTaskId ? { parentTaskId: resolvedLineage.parentTaskId } : {}),
			rootTaskId: resolvedLineage.rootTaskId,
			reply: "",
			reportPath,
			...(warnings.length ? { warnings } : {}),
		};

		if (!concurrentNonWrite) {
			// 登记已在上面同步完成（失败就在登记那里抛出去）；回合本身在后台跑，不 await 整张工单。
			announce();
			void this.host.syncMemberContext(target, true).catch(() => {});
			return talkResult;
		}

		// 尚未把触发消息送进成员当前回合前，绝不能加入 concurrentTasks，
		// 避免前一条任务在 syncMemberContext 期间结束时误用前一条回复把本任务提前结算。
		try {
			await this.host.syncMemberContext(target, true);
		} catch (error) {
			// 推送上下文失败 = 这次派活没有送达，账本/pending/tasks.json/正文必须一起撤掉。
			this.rollbackInsert(taskId, pendingTask, taskFilePath, assignedWritten);
			throw error;
		}
		if (!this.host.pending.has(taskId) || pendingTask.cancellation.signal.aborted) {
			return talkResult;
		}
		if (this.host.assignedTasks.get(taskId)?.reportedDone) {
			this.host.pending.delete(taskId);
			if (this.host.options.sessionId) {
				this.mutateAssignedTasks((tasks, markDirty) => {
					const row = tasks.get(taskId);
					if (row?.run) {
						delete row.run;
						markDirty();
					}
				});
			}
			return talkResult;
		}
		if (!this.host.taskQueues.has(target)) {
			queueFallback();
		} else {
			const triggerText = messageFrom(opts.sender ?? fromLabel, `新增任务 ${taskId}（详情见下方最新状态块 [TASKS]）`);
			const targetMember = this.host.team.members[target];
			const triggerStreaming: "steer" | "followUp" = targetMember && isSuperiorOf(this.host.team, fromId, targetMember)
				? "steer"
				: "followUp";
			let inserted = false;
			try {
				await this.host.pool.insert(target, triggerText, undefined, triggerStreaming);
				inserted = true;
			} catch {
				inserted = false;
			}
			if (!this.host.pending.has(taskId) || pendingTask.cancellation.signal.aborted) {
				return talkResult;
			}
			if (this.host.assignedTasks.get(taskId)?.reportedDone) {
				this.host.pending.delete(taskId);
				if (this.host.options.sessionId) {
					this.mutateAssignedTasks((tasks, markDirty) => {
						const row = tasks.get(taskId);
						if (row?.run) {
							delete row.run;
							markDirty();
						}
					});
				}
				return talkResult;
			}
			if (inserted && this.host.taskQueues.has(target)) {
				this.host.concurrentTasks.add(taskId);
				const targetMember = this.host.team.members[target];
				const model = targetMember ? resolveMemberModelConfig(targetMember, this.host.config, this.host.defaultModel).model : undefined;
				this.host.usageTracker.activateConcurrent(
					taskId,
					{
						member: target,
						generation: pendingTask.generation,
						role: targetMember?.role ?? "worker",
						department: targetMember?.department ?? "",
						...(model ? { model } : {}),
						worktree: false,
						startedAt: Date.now(),
					},
					this.host.usageOf(target),
				);
				announce();
			} else {
				queueFallback();
			}
		}
		this.host.onChange();
		return talkResult;
	}

	private collectFileOverlapWarnings(target: string, incomingFiles: readonly string[] | undefined): string[] {
		if (!incomingFiles?.length || !this.host.isWriteTask(target)) return [];
		const activeScopes = [...this.host.pending.entries()]
			.filter(([, task]) => task.files?.length && this.host.isWriteTask(task.target))
			.map(([taskId, task]) => ({
				taskId,
				target: task.target,
				codename: this.host.codenameOf(task.target),
				files: task.files!,
			}));
		return findFileOverlaps(incomingFiles, activeScopes, target).map(
			(overlap) => `与 ${overlap.codename}(${overlap.target}) 的在途任务 ${overlap.taskId} 在路径「${overlap.paths.join("、")}」上存在重叠，并行修改可能引发合并冲突。`,
		);
	}

	newPendingTask(
		target: string,
		text: string,
		assigner?: string,
		sender?: string,
		isolate?: boolean,
		files?: string[],
	): QueuedTask {
		const member = assigner ? this.host.team.members[assigner] : undefined;
		const cleanFiles = files?.map((f) => f.trim()).filter(Boolean);
		return {
			target,
			text,
			assigner,
			assignerGeneration: member?.generation,
			assignerDepartment: member?.department,
			...(isolate ? { isolate: true } : {}),
			...(cleanFiles?.length ? { files: cleanFiles } : {}),
			sender: sender ?? (member?.codename || assigner || "boss"),
			generation: this.host.team.members[target]?.generation ?? 1,
			acceptedAt: Date.now(),
			cancellation: new AbortController(),
		};
	}

	resumeTasks(interrupted?: readonly ReloadTask[]): number {
		const { sessionId } = this.host.options;
		if (interrupted ? !interrupted.length : !sessionId || !readTasks(this.host.paths).some((t) => t.sessionId === sessionId)) {
			return 0;
		}
		this.host.assertOpen("boss");
		if (sessionId) this.host.releaseTaskSession ??= lockTaskSession(this.host.paths, sessionId);
		this.host.reload();
		const ids = interrupted && new Set(interrupted.map(({ taskId }) => taskId));
		const pending = (sessionId ? readTasks(this.host.paths).filter((task) => task.sessionId === sessionId) : interrupted ?? [])
			.filter((task) => !this.host.pending.has(task.taskId) && (!ids || ids.has(task.taskId)) && !isTaskReportSettled(this.host.paths, task));
		const invalid = new Set(pending.filter((task) => !this.host.isCurrentTask(task)).map((task) => task.taskId));
		if (sessionId && invalid.size) {
			this.mutateAssignedTasks((tasks, markDirty) => {
				for (const id of invalid) {
					const row = tasks.get(id);
					if (!row?.run) continue;
					if (row.state !== "pending_review" && !row.reportedDone && !row.lastReportText) {
						tasks.delete(id);
					} else {
						delete row.run;
					}
					markDirty();
				}
			});
		}
		let resumed = 0;
		for (const { taskId, ...task } of pending) {
			if (invalid.has(taskId)) continue;
			const resumingPending: QueuedTask = { ...task, cancellation: new AbortController(), resuming: true };
			// 先同步登记再排回合：登记失败（账本 / tasks.json 写不进盘）只会少恢复这一条，
			// 快照与 pending 都不会留下已 abort 的僵尸，下一次 `resumeTasks` 能再拾起它。
			// 写盘故障在这里不能虚报成功，也不能把 n 条的错误混成一个计数。
			resumed += this.resumeOne(taskId, resumingPending, reportFile(this.host.paths, taskId));
		}
		return resumed;
	}

	/** 恢复一条中断的工单：返回是否真的排上了回合（写盘失败/已撤回一律计为未恢复）。 */
	private resumeOne(taskId: string, pending: QueuedTask, reportPath: string): number {
		try {
			// 快照已经在盘上（就是它把我们叫起来的），这里只重新校验 + 占位。
			this.registerTask(taskId, pending, { resume: true });
		} catch (error) {
			this.host.onWarning(`恢复任务 ${taskId} 失败，已保留任务快照供重试：${(error as Error).message}`);
			return 0;
		}
		try {
			void this.queueTask(taskId, pending, reportPath).catch(() => {});
		} catch (error) {
			// 账本没写成就没开工：撤掉本次登记的内存占位，快照原样留给下次恢复。
			this.releaseQueueSlot(taskId, pending);
			this.host.onWarning(`恢复任务 ${taskId} 失败，已保留任务快照供重试：${(error as Error).message}`);
			return 0;
		}
		return 1;
	}

	/**
	 * 同步登记一条派活：校验 +（落 tasks.json）+ 记入 pending。
	 *
	 * **同步**是硬要求：校验拒绝时异常必须原地抛给调用方。写成 async 只会把 throw 变成
	 * rejection，一旦调用方 fire-and-forget 就永远没人看见 —— 那正是「假成功」的来源。
	 * `resume: true` 用于恢复路线：那条工单的 `tasks.json` 快照早就落盘了（就是它把我们叫醒
	 * 的），所以不再重写快照、也不把它自己当成「已存在」或「还有暂停的任务」拦下来 —— 调用方
	 * 已在上游过滤过重复与会话归属。重新登记只做占位，失败了照常抛给恢复路线逐条计数。
	 */
	private registerTask(
		taskId: string,
		pending: QueuedTask,
		options?: { resume?: boolean },
	): void {
		const { sessionId } = this.host.options;
		// 恢复路线（`resume`）跳过重写与校验：快照已在盘上，重复/暂停拦的是本单自己。
		if (!options?.resume) {
			const verify = (tasks: readonly StoredTask[]) => {
				if (tasks.some((task) => task.taskId === taskId)) throw new Error(`任务 ${taskId} 已存在`);
				if (this.host.hasPausedTask(pending.target, tasks)) throw new Error(`${pending.target} 还有暂停的任务，请回到原 Pi 会话说「继续」。`);
			};
			if (sessionId) {
				this.host.releaseTaskSession ??= lockTaskSession(this.host.paths, sessionId);
				this.mutateAssignedTasks((ledger, markDirty) => {
					const activeRuns: StoredTask[] = [];
					for (const rec of ledger.values()) {
						if (!rec.run?.sessionId) continue;
						const st: StoredTask = {
							taskId: rec.taskId,
							target: rec.target,
							text: rec.text,
							assigner: rec.assigner === "boss" ? undefined : rec.assigner,
							assignerDepartment: rec.assignerDepartment,
							assignerGeneration: rec.assignerGeneration,
							isolate: rec.run.isolate,
							files: rec.run.files,
							sessionId: rec.run.sessionId,
							sender: rec.run.sender,
							generation: rec.run.generation ?? rec.generation ?? 1,
							acceptedAt: rec.run.acceptedAt,
							started: rec.run.started,
							reworkPrompt: rec.run.reworkPrompt,
							reworkWorktree: rec.run.reworkWorktree,
							priorReportKey: rec.run.priorReportKey,
						};
						if (!isTaskReportSettled(this.host.paths, st)) activeRuns.push(st);
					}
					verify(activeRuns);
					const assigner = pending.assigner ?? "boss";
					const assignerMember = pending.assigner ? this.host.team.members[pending.assigner] : undefined;
					const assignerLabel = pending.sender === "user" && !pending.assigner
						? "你"
						: assigner === "boss"
							? "boss"
							: this.host.codenameOf(assigner);
					const existing = ledger.get(taskId);
					if (existing) {
						existing.generation = pending.generation;
						existing.run = toRunSnapshot(pending, sessionId);
					} else {
						ledger.set(taskId, {
							taskId,
							target: pending.target,
							assigner,
							assignerLabel,
							...(assignerMember?.department !== undefined ? { assignerDepartment: assignerMember.department } : {}),
							...(assignerMember?.generation !== undefined ? { assignerGeneration: assignerMember.generation } : {}),
							text: pending.text,
							state: "active",
							reportPath: reportFile(this.host.paths, taskId),
							createdAt: Date.now(),
							generation: pending.generation,
							run: toRunSnapshot(pending, sessionId),
						});
					}
					markDirty();
				}, { strict: true });
			} else {
				verify(readTasks(this.host.paths));
			}
		}
		this.host.pending.set(taskId, pending);
	}

	private rollbackRegistration(taskId: string, pending: QueuedTask, taskFilePath: string | undefined, options?: { resume?: boolean }): void {
		this.releaseQueueSlot(taskId, pending);
		if (this.host.options.sessionId && !options?.resume) {
			try {
				this.mutateAssignedTasks((tasks, markDirty) => {
					const rec = tasks.get(taskId);
					if (!rec) return;
					if (rec.reportedDone || rec.state === "pending_review") {
						if (rec.run) {
							delete rec.run;
							markDirty();
						}
					} else {
						tasks.delete(taskId);
						markDirty();
					}
				}, { strict: true });
			} catch {
				// 登记都失败了，清理失败也不该盖住原始错误。
			}
		}
		if (taskFilePath) {
			try {
				rmSync(taskFilePath, { force: true });
			} catch {
				// 同上：正文清理失败不盖住原始错误。
			}
		}
	}

	/**
	 * 撤掉本条的内存占位（pending / concurrentTasks），只撤自己那一份，不碰成员队列。
	 *
	 * `cancellation` 是**待入队对象自有的字段**（每次 `newPendingTask` 各一份），abort 只作用到传进来的这个实例；
	 * 同一个 taskId 后来重建的 pending 是另一个实例、另一个 signal，不会被误伤。pending/concurrent 的删除
	 * 仍然按 `=== pending` 的身份校验：别处重建的同 id 登记不能被本次收尾顺手摘掉。
	 */
	private releaseQueueSlot(taskId: string, pending: QueuedTask): void {
		if (this.host.pending.get(taskId) === pending) {
			this.host.pending.delete(taskId);
			this.host.concurrentTasks.delete(taskId);
		}
		pending.cancellation.abort();
	}

	/**
	 * 整次派活失败时的回滚：pending / tasks.json 快照 / 超长正文文件 / 账本行。
	 *
	 * 账本行只在**仍是本次登记的原样**（`active`/`queued` 且未 `reportedDone`）时才删：成员已经
	 * 合法交卷、或别的路径把它推进到 `pending_review` 的记录，不能因为一次失败收尾被抹掉。
	 * 队列与 `concurrentTasks` 一概不动 —— 失败点都排在 `queueTask` 真正入队之前，此时摘队尾只会
	 * 连该成员既有的队尾一起摘掉。
	 */
	private rollbackInsert(
		taskId: string,
		pending: QueuedTask,
		taskFilePath: string | undefined,
		assignedWritten: boolean,
	): void {
		this.releaseQueueSlot(taskId, pending);
		if (taskFilePath) {
			try {
				rmSync(taskFilePath, { force: true });
			} catch {
				// 正文清理失败不盖住原始错误。
			}
		}
		if (!assignedWritten) return;
		const removeRow = (tasks: Map<string, AssignedTaskRecord>, markDirty: () => void) => {
			const rec = tasks.get(taskId);
			if (!rec || rec.reportedDone || rec.state === "pending_review") return;
			tasks.delete(taskId);
			markDirty();
		};
		try {
			// 回滚也要 strict：账本那一行确实写进盘就必须确实删掉，否则重启后会出现
			// 「已 reject 但账本还在」的僵尸行。
			this.mutateAssignedTasks(removeRow, { strict: true });
		} catch {
			// 连回滚写盘都失败：退回非严格，至少把本进程内存态对齐，且不盖住原始错误。
			this.mutateAssignedTasks(removeRow);
		}
	}

	acceptTask(taskId: string, pending: QueuedTask, reportPath: string): Promise<void> {
		this.registerTask(taskId, pending);
		try {
			return this.queueTask(taskId, pending, reportPath);
		} catch (error) {
			// `queueTask` 同步抛出只可能是账本真写不进盘：这条登记从没开工，整条撤回再抛。
			// 撤的是**本次**登记（tasks.json 快照 + pending + 正文），所以同一个 taskId
			// 之后重试时不会撞「任务已存在」；`assigned-tasks.json` 里本来就没写成过。
			try {
				this.rollbackRegistration(taskId, pending, undefined);
			} catch {
				// 回滚自身（通常是同一故障让 tasks.json 也写不进）失败不盖住原始错误，
				// 调用方仍能拿到「账本写失败」这条真因。
			}
			throw error;
		}
	}

	async executeTask(taskId: string, target: string, text: string, reportPath: string, assigner?: string, sender?: string): Promise<void> {
		this.host.assertOpen(target);
		if (this.host.pending.has(taskId)) throw new Error(`任务 ${taskId} 已存在`);
		await this.acceptTask(taskId, this.newPendingTask(target, text, assigner, sender), reportPath);
	}

	queueTask(
		taskId: string,
		pending: QueuedTask,
		reportPath: string,
		options?: { requireExistingRow?: boolean },
	): Promise<void> {
		const { target } = pending;
		// 既有契约：同一 taskId 只能有一份在途 pending，这里就是它。谁有资格入队、要不要并正文，
		// 由返工入口（`sendTalk` 的锁内判定 + `reworkDeliveryGate`）负责；**不在这里按字符串合并正文**——
		// 那会把另一个对象/过时 generation 的正文复制进来，造成串台。
		this.host.pending.set(taskId, pending);
		const previous = this.host.taskQueues.get(target);
		this.reloadAssignedTasks();
		if (options?.requireExistingRow && !this.host.assignedTasks.has(taskId)) {
			// 只给返工入队用：缺行说明这一单已被另一个前台结单/取消，绝不能借 `rec` 旧快照把它重建回来。
			this.releaseQueueSlot(taskId, pending);
			throw new Error("账本上已没有该工单（可能已被其他前台结单），返工未入队");
		}
		if (!this.host.assignedTasks.has(taskId) || pending.resuming) {
			const assigner = pending.assigner ?? "boss";
			const assignerMember = pending.assigner ? this.host.team.members[pending.assigner] : undefined;
			const assignerLabel = pending.sender === "user" && !pending.assigner
				? "你"
				: assigner === "boss"
					? "boss"
					: this.host.codenameOf(assigner);
			// strict：这一行是「已开工」的唯一盘上凭据，必须真写进 `tasks.json` 统一账本。
			try {
				this.mutateAssignedTasks((tasks, markDirty) => {
					const existing = tasks.get(taskId);
					if (existing) {
						if (existing.state === "queued" && !previous) {
							existing.state = "active";
						}
						markDirty();
						return;
					}
					tasks.set(taskId, {
						taskId,
						target,
						assigner,
						assignerLabel,
						assignerDepartment: pending.assignerDepartment ?? assignerMember?.department,
						assignerGeneration: pending.assignerGeneration ?? assignerMember?.generation,
						text: pending.text,
						state: previous && this.host.isWriteTask(target) ? "queued" : "active",
						reportPath,
						createdAt: Date.now(),
						generation: pending.generation,
						...(this.host.options.sessionId ? { run: toRunSnapshot(pending, this.host.options.sessionId) } : {}),
					});
					markDirty();
				}, { strict: true });
			} catch (error) {
				// 账本没写成就没有「已开工」，本条的内存占位必须撤掉，否则它会变成一个
				// 已 abort、无人驱动、也挡着同一 taskId 重试的僵尸。`tasks.json` 快照**不动**：
				// 那是这条工单唯一的记录，恢复路线正是靠它重拾。
				this.releaseQueueSlot(taskId, pending);
				throw error;
			}
		}
		const tracked = (previous?.catch(() => {}) ?? Promise.resolve())
			.then(() => this.executeTaskBody(taskId, pending, reportPath))
			.finally(() => {
				this.releaseQueueSlot(taskId, pending);
				if (this.host.taskPromises.get(taskId) === tracked) this.host.taskPromises.delete(taskId);
				if (this.host.taskQueues.get(target) === tracked) this.host.taskQueues.delete(target);
				this.host.draining.delete(tracked);
			});
		this.host.draining.add(tracked);
		this.host.taskPromises.set(taskId, tracked);
		this.host.taskQueues.set(target, tracked);
		return tracked;
	}

	private async prepareTaskWorkspace(
		taskId: string,
		pending: QueuedTask,
		active: () => boolean,
	): Promise<{
		member: Member;
		startedAt: number;
		prior: TaskStart | undefined;
		isolation: ReturnType<RuntimeHost["isolateFor"]>;
		releaseMainWriter: (() => void) | undefined;
	} | undefined> {
		const { target } = pending;
		this.host.reload();
		if (this.host.isWriteTask(target)) {
			await (this.host.dispatchBatch ??= nextTurn().then(() => { this.host.dispatchBatch = undefined; }));
		}
		if (!active() || this.host.closing) {
			return undefined;
		}
		if (this.host.worktrees.isBound(target)) await this.host.releaseWorktree(target, { requireConfirmed: true });
		while (active() && this.host.isWriteTask(target) && !pending.isolate && !pending.reworkWorktree && this.host.mainWriter) {
			await this.host.mainWriter;
		}
		this.host.reload();
		const member = this.host.team.members[target];
		if (!active() || this.host.closing || !member || (member.generation ?? 1) !== pending.generation) return undefined;

		const prior = pending.started;
		const savedCheckout = prior?.worktree;
		const liveReworkWorktree = pending.reworkWorktree ? this.host.worktreeOf(taskId) : undefined;
		if (
			pending.reworkWorktree &&
			(!liveReworkWorktree ||
				liveReworkWorktree.path !== pending.reworkWorktree.path ||
				liveReworkWorktree.createdAt !== pending.reworkWorktree.createdAt ||
				!existsSync(liveReworkWorktree.path))
		) {
			throw new Error(`无法恢复返工任务的 worktree：${pending.reworkWorktree.path}`);
		}
		const existing = liveReworkWorktree ?? (pending.resuming && (!prior || savedCheckout) ? this.host.worktreeOf(taskId) : undefined);
		if (!pending.reworkWorktree && savedCheckout && (existing?.path !== savedCheckout.path || existing.createdAt !== savedCheckout.createdAt)) {
			throw new Error(`无法恢复原任务的 worktree：${savedCheckout.path}`);
		}
		const startedAt = prior?.at ?? Date.now();
		// 权威读第 1 处（只作「值不值得起跑」的早退凭据，**不作写入凭据**）：登记到现在跨了 `dispatchBatch`/
		// `releaseWorktree`/`mainWriter` 三个 await，这一行可能已被别台结单或改派。读失败/归属不符一律不起跑，
		// 且必须在 `tracker.begin`/`writers.set`/`isolateFor` **之前** —— 它们会真的占用 writer 位并建出 worktree。
		// 这里只判归属（行在、target、assigner、代次），不判状态：恢复/暂停后的行本来就可能是 `pending_review`。
		const earlyRefusal = pending.reworkPrompt !== undefined ? this.ledgerOwnership(taskId, pending, SETTLE_STATES) : undefined;
		if (earlyRefusal !== undefined) {
			if (!active()) return undefined;
			this.host.onWarning(`任务 ${taskId} 本轮未执行：${earlyRefusal}`);
			return undefined;
		}
		this.host.tracker.begin(target, taskId, { resuming: Boolean(prior), startedAt });
		this.host.onChange();

		let isolation: ReturnType<RuntimeHost["isolateFor"]> = { isolation: false, reason: "" };
		let releaseMainWriter: (() => void) | undefined;
		try {
			if (this.host.isWriteTask(target) || existing) {
				const verdict = this.host.isolationVerdict(target, Boolean(pending.isolate || pending.reworkWorktree));
				this.host.worktrees.writers.set(taskId, target);
				if (existing || (!prior && verdict.isolation)) {
					isolation = this.host.isolateFor(taskId, target, verdict, existing, pending.assigner ?? "boss");
				} else if (verdict.branch) {
					this.host.mainWriter = new Promise<void>((resolve) => {
						releaseMainWriter = () => {
							this.host.mainWriter = undefined;
							resolve();
						};
					});
				}
			}
			if (!prior) {
				const worktree = isolation.isolation ? { path: isolation.record.path, createdAt: isolation.record.createdAt } : undefined;
				const started: TaskStart = { at: startedAt, worktree };
				if (this.host.options.sessionId) {
					// 写入判定只看**锁内**这一行：`isolateFor` 可能刚建/带了 worktree，别台也可能在这期间改派。
					// 归属不符就不写 `run`（尤其不许把 `run.started` 记到别人行上），并回滚本次刚建的隔离 checkout？
					// 不必：`catch` 里已有的 `releaseWorktree` + `writers.delete` 会在下面 `throw` 时统一收拾。
					let refused: string | undefined;
					this.mutateAssignedTasks((tasks, markDirty) => {
						const row = tasks.get(taskId);
						refused = this.ownershipOfRow(row, pending);
						if (refused !== undefined || !row) return;
						if (row.run) {
							row.run.started = started;
						} else {
							row.run = { ...toRunSnapshot(pending, this.host.options.sessionId), started };
						}
						markDirty();
					});
					if (refused !== undefined) throw new OwnershipRefused(refused);
				}
				pending.started = started;
			}
			// 新一轮起跑：就绪位先清零，`executeTaskBody` 在目录切好（或非隔离注入完上下文）之后才置位。
			(pending as PendingWithDir).dirReady = false;
			return { member, startedAt, prior, isolation, releaseMainWriter };
		} catch (error) {
			if (isolation.isolation) {
				await this.host.releaseWorktree(target).catch(() => {});
			}
			this.host.worktrees.writers.delete(taskId);
			releaseMainWriter?.();
			throw error;
		}
	}

	private composeTaskPrompt(
		taskId: string,
		pending: QueuedTask,
		member: Member,
		prior: TaskStart | undefined,
	): { prompt: string; nextSnapshot: SnapshotMemory; consumedTimeout?: { taskId: string; generation: number; error: string; detail: string } } {
		const generation = member.generation ?? 1;
		const prevTimeout = this.lastTimeoutByMember.get(pending.target);
		const consumedTimeout = prevTimeout && prevTimeout.generation === generation ? prevTimeout : undefined;
		const timeoutNote = consumedTimeout
			? `[上一轮超时现场] 上一轮任务 ${consumedTimeout.taskId} 因「${consumedTimeout.error}」被中止。\n${consumedTimeout.detail}`
			: undefined;

		if (pending.reworkPrompt) {
			const resumeNote = pending.reworkWorktree
				? `（注：上次返工因会话中断未完成，请先核对当前 worktree 已有改动再继续完成任务 ${taskId}。）`
				: `（注：上次返工因会话中断未完成，请先核对已有改动再继续完成任务 ${taskId}。）`;
			const parts = [pending.reworkPrompt, prior ? resumeNote : undefined, timeoutNote].filter(Boolean);
			return {
				prompt: parts.join("\n\n"),
				nextSnapshot: { generation },
				consumedTimeout,
			};
		}
		const trigger = prior
			? `继续原任务 ${taskId}（先核对中断前的操作结果，完整任务与背景见下方最新状态块 [TASKS]）`
			: `新增任务 ${taskId}（详情见下方最新状态块 [TASKS]）`;
		const body = timeoutNote ? `${trigger}\n\n${timeoutNote}` : trigger;
		return {
			prompt: messageFrom(pending.sender, body),
			nextSnapshot: { generation },
			consumedTimeout,
		};
	}

	/**
	 * 已交卷但回合被 abort 时的最小收尾：只补「报告落盘 + 摘 pending 自己那条」。
	 * 不调 `tracker.finish`（成员在暂停中必须保持「已暂停」note）、不发回执（`report(done)` 已经发过）、
	 * 不 `recordFact`、不新增调度 —— 后半段的 `requeueSurvivingConcurrentTasks` 保持唯一出口。
	 */
	private settleDeliveredReport(input: {
		taskId: string;
		pending: QueuedTask;
		reportPath: string;
		startedAt: number;
		cleanupWarning: string | undefined;
	}): void {
		const { taskId, pending, reportPath, startedAt, cleanupWarning } = input;
		const target = pending.target;
		// 零成本早退：内存里已经不是「已交卷」就不必进锁（这不是发布凭据，只是省一次锁）。
		const assigned = this.host.assignedTasks.get(taskId);
		if (!assigned || assigned.reportedDone !== true) return;
		if (this.host.closing) return;
		const ownStarted = pending.started?.at;
		const tmp = `${reportPath}.${process.pid}.tmp`;
		const metricGen = pending.generation ?? this.host.team.members[target]?.generation ?? 1;
		const hasTrackedBucket = this.host.usageTracker.hasUnsettledBucket(target, metricGen, taskId);
		const peekedMetric = hasTrackedBucket
			? this.host.usageTracker.peekTask(target, metricGen, taskId, this.host.usageOf(target))
			: undefined;
		const shouldWriteNonZeroMetric = Boolean(peekedMetric && (peekedMetric.usage.total > 0 || peekedMetric.cost > 0));
		let refused: string | undefined;
		let published = false;
		let wroteMetricDone = false;
		// **一次**锁内提交，把「判归属 → 写报告（发布）→ 推终态」全部放在同一把锁里：
		// 分开做必然留缝 —— 锁外的 `rename` 与锁内的状态推进之间，别的前台完全可以把这一单结单或改派，
		// 那就会发布一份属于旧回合的报告、再去推别人的行；而锁忙/写坏时回调根本没跑，`refused` 仍是
		// `undefined`，任何「回调外先判、回调外再发」的写法都会在锁忙时把旧报告发布出去。
		const mutation = this.mutateAssignedTasks(
			(tasks, markDirty) => {
				const rec = tasks.get(taskId);
				// 判据只认**锁内**这一行；只拦返工档（`createTask` 首跑 / `resume` / `recoverQuiesced` 保持老语义）。
				if (pending.reworkPrompt !== undefined) {
					refused = this.ownershipOfRow(rec, pending, SETTLE_STATES, ownStarted);
					if (refused !== undefined) return;
				}
				// 与上面同一份判据：打回返工（`sendTalk` 复位 `reportedDone`）或从未交卷都不发布。
				if (!rec || rec.reportedDone !== true) return;
				// 正文必须取**锁内**这行的 `lastReportText`：回调外那份可能已被别台改写过。
				const deliveryText = rec.lastReportText?.trim() || "";
				const body = renderReport({
					taskId,
					member: target,
					task: pending.text,
					reply: deliveryText,
					// `renderReport` 只在 `status === "failed"` 时用 `delivery`；这里状态是 `done`，
					// 所以正文必须显式进 `reply` —— 塞 `delivery` 会让报告印出「这一轮没有任何正文输出」。
					delivery: deliveryText || undefined,
					startedAt,
					finishedAt: Date.now(),
					sessionFile: this.host.pool.sessionOf(target) ?? sessionFile(this.host.paths, target),
					selfEdits: this.host.planState.selfEditCount,
					// 绝不复用本回合的失败文本：abort 的 `outcome` 是 `cancelled`，它属于运行状态，不是交付内容。
					outcome: { status: "done", text: "" },
					cleanupWarning,
				});
				// 发布就在锁内做：写不进盘就什么都不改（不 `markDirty`），保持「未结算」让恢复路径再跑一次。
				// 注意这里**不能**因为写失败而 `unlink` 已有报告：那是别台那一版，删掉等于破坏别人的结算。
				try {
					mkdirSync(this.host.paths.reports, { recursive: true });
					writeFileSync(tmp, body, "utf8");
					renameSync(tmp, reportPath);
				} catch {
					try {
						unlinkSync(tmp);
					} catch {}
					return;
				}
				published = true;
				// 发布成功后才推终态：`pending_review`（= 等待派活人决定）并按**本次** `run.started.at` 摘自己的 run 快照。
				if (rec.state !== "pending_review") {
					rec.state = "pending_review";
					markDirty();
				}
				if (shouldWriteNonZeroMetric && rec.metricStatus !== "done") {
					rec.metricStatus = "done";
					wroteMetricDone = true;
					markDirty();
				}
				if (
					this.host.options.sessionId &&
					ownStarted !== undefined &&
					rec.run?.sessionId === this.host.options.sessionId &&
					rec.run.started?.at === ownStarted
				) {
					const live = this.host.pending.get(taskId);
					if (live === undefined || live.started?.at === ownStarted) {
						delete rec.run;
						markDirty();
					}
				}
			},
			// 告警由这里统一发一条：`TaskStore` 的通用「未落盘」告警会让同一故障出现两条。
			{ onUnpersisted: () => {} },
		);
		if (!mutation.applied) {
			// 锁真忙或写坏到 `TaskStore` 放弃：回调可能根本没跑。保持原恢复语义 ——
			// 报告若已发布（发布后写账本失败）**不回滚、不 unlink**，下次恢复重跑会重写同一份并结算。
			this.host.onWarning(
				`任务 ${taskId} 的交付未结算（账本未落盘，reason=${mutation.reason}）${published ? "，报告已发布，待下次恢复重结算" : "，报告未发布"}`,
			);
		} else if (refused !== undefined) {
			this.host.onWarning(`任务 ${taskId} 的交付未结算：${refused}`);
		} else if (published && wroteMetricDone) {
			try {
				const finishedAt = Date.now();
				const settled = this.host.usageTracker.consumeIfNonZero(target, metricGen, taskId, this.host.usageOf(target), finishedAt);
				if (settled) {
					const metricStart = Math.min(settled.meta.startedAt, finishedAt);
					const ledgerRec = this.host.assignedTasks.get(taskId);
					appendTaskMetric(this.host.paths, {
						version: 1,
						taskId,
						member: target,
						codename: this.host.codenameOf(target),
						role: settled.meta.role,
						department: settled.meta.department,
						status: "done",
						startedAt: metricStart,
						finishedAt,
						durationMs: Math.max(0, finishedAt - metricStart),
						usage: settled.usage,
						cost: settled.cost,
						worktree: settled.meta.worktree,
						retries: 0,
						...(settled.meta.model ? { model: settled.meta.model } : {}),
						...(ledgerRec?.title ? { title: ledgerRec.title } : {}),
						...(ledgerRec?.parentTaskId ? { parentTaskId: ledgerRec.parentTaskId } : {}),
						...(ledgerRec?.rootTaskId ? { rootTaskId: ledgerRec.rootTaskId } : {}),
					});
				}
			} catch {
				// 指标落盘失败不阻断交付结算。
			}
		}
		if (this.host.pending.get(taskId) === pending) this.host.pending.delete(taskId);
		// 暂停记录在这里**不摘**：它就是「这条工单在暂停期里等着」的唯一凭据，摘掉会让摘要虚报
		// 「已恢复 0 条」并把成员从暂停闸门里放出来。收尾统一交给下一次 `resume` 的既有落盘过滤
		// （报告已写盘 ⇒ `isTaskReportSettled` 为真 ⇒ 不会再被排上）。
		this.host.onChange();
	}

	private settleTaskOutcome(input: {
		taskId: string;
		pending: QueuedTask;
		reportPath: string;
		startedAt: number;
		memberRole: Role;
		memberDepartment: string;
		memberModel: string | undefined;
		beforeUsage: { usage: MemberUsage; cost: MemberCost };
		isolation: ReturnType<RuntimeHost["isolateFor"]>;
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

		// 兼容测试替身或未带 timeoutContext 的超时失败：在 tracker.finish 清空 currentTool 前先尝试兜底抓拍一次。
		let resolvedTimeoutContext: TimeoutDiagnostic | undefined = outcome.timeoutContext;
		if (!resolvedTimeoutContext && outcome.status === "failed" && error && /^no settle\b/.test(error)) {
			const liveStatus = this.host.tracker.get(target);
			const secMatch = /(\d+)s\b/.exec(error);
			const elapsedSeconds = secMatch ? Number(secMatch[1]) : Math.round(this.host.config.taskTimeoutMs / 1000);
			const kind: TimeoutDiagnostic["kind"] = error.includes("(max duration ")
				? "max"
				: error.includes("(idle ")
					? "idle"
					: "overall";
			if (liveStatus?.currentTool || liveStatus?.currentToolName) {
				resolvedTimeoutContext = {
					kind,
					elapsedSeconds,
					...(liveStatus.currentToolName ? { toolName: liveStatus.currentToolName } : {}),
					...(liveStatus.currentTool ? { toolSummary: redactCommandSecrets(liveStatus.currentTool), toolActive: true } : {}),
				};
			}
		}
		const effectiveOutcome: TaskOutcome = resolvedTimeoutContext && !outcome.timeoutContext
			? { ...outcome, timeoutContext: resolvedTimeoutContext }
			: outcome;
		const timeoutDetail = effectiveOutcome.status === "failed" && effectiveOutcome.timeoutContext
			? formatTimeoutDiagnostic(effectiveOutcome.timeoutContext)
			: undefined;

		if (timeoutDetail && error) {
			const gen = pending.generation ?? this.host.team.members[target]?.generation ?? 1;
			this.lastTimeoutByMember.set(target, { taskId, generation: gen, error, detail: timeoutDetail });
		} else if (!error) {
			this.lastTimeoutByMember.delete(target);
		}

		this.host.tracker.finish(target, error ? `last task failed: ${error}` : undefined);
		// 只摘**自己这次登记**的那一条：`queueTask` 的 finally 也是这个判据。登记失败、或同 id 被
		// 重新登记过后，这里若无条件 delete，就会把别人的 / 快照里正在等恢复的那条摘掉 ——
		// 那正是「任务恢复快照丢失」的另一半。
		if (this.host.pending.get(taskId) === pending) this.host.pending.delete(taskId);
		// 纯函数：只算「这条工单该变成什么」，不碰任何外部状态；结果在回调真正作用到可信磁盘态后才可用。
		const applyOutcome = (tasks: Map<string, AssignedTaskRecord>, markDirty: () => void) => {
			const rec = tasks.get(taskId);
			// 收尾判定同样在锁内：回合跑完时这一行可能已被另一个前台结单/改派（成员代次也可能变了）。
			// 零写入 —— 不推 `pending_review`、不写 `lastReportText`、不清别人的 `run`；只摘自己这条 pending，
			// 由调用方给一条告警。「成功」与「失败」两种终局都走这一条守卫。
			const refused = this.ownershipOfRow(rec, pending, SETTLE_STATES, startedAt);
			if (refused !== undefined) return { record: undefined, reported: false, text: reply, refused };
			const reported = rec?.reportedDone === true;
			// 成员已用 report(done) 提交正式交付物时，原回合末尾的礼貌回复不得覆盖交付正文。
			const finalText = reported && rec?.lastReportText?.trim() ? rec.lastReportText : reply;
			if (rec && !error) {
				rec.state = "pending_review";
				if (!reported && reply.trim()) rec.lastReportText = reply;
				if (rec.run) delete rec.run;
				markDirty();
			} else if (rec && error) {
				// 失败终局同样进 `pending_review`（= 等待派活人决定），这样同 taskId 的 talk 打回能真返工，
				// finish_task(cancelled) 也照旧可取消；停在 active 会把失败工单钉死在「在途」。
				// 判据必须看「摘掉自己之后仍无占位」：若把快照取在 delete 之前再否决，
				// 本次真正失败、占位就是自己这条的单反而被排除，永远推进不了 pending_review。
				if (!this.host.pending.has(taskId)) rec.state = "pending_review";
				if (!reported) rec.lastReportText = timeoutDetail ? `失败：${error}；${timeoutDetail}` : `失败：${error}`;
				if (rec.run) delete rec.run;
				markDirty();
			}
			return { record: rec, reported, text: finalText, refused: undefined };
		};
		// `TaskStore.mutate` 内部已经同步重试过一轮（默认 ~500ms）；这里是同步收尾函数，不再叠加等待。
		// 告警只留下面那一条带 session 位置的：这里给 `onUnpersisted` 一个空实现，免同一故障双告警。
		const mutation = this.mutateAssignedTasks(applyOutcome, { onUnpersisted: () => {} });
		if (!mutation.applied) {
			// 账本这一步没落盘（`reason` = busy/read/write/callback）：本次交付**不结算**。
			// 正式报告保持原字节、不发 `[reply from …]`、不起 viz、不记 metric/fact、不推进状态、不摘 run ——
			// 只留一条明确告警，等派活人重试。绝不用本进程内存里的行兜底：那会凭空造出「已收报告 / 已待验收」
			// 的假象，而磁盘上一行都没变（stale 进程的数据一律不作数）。
			this.host.onWarning(
				`任务 ${taskId} 账本未落盘（reason=${mutation.reason}），本次交付未结算；正式报告未写入，成员会话输出保留在原 session 文件（${this.host.pool.sessionOf(target) ?? sessionFile(this.host.paths, target)}）。`,
			);
			this.notifyWaitersTaskEnded([{ taskId, target, assigner: route }], {
				kind: "cancelled",
				reason: `账本未落盘（reason=${mutation.reason}），交付未结算`,
			});
			this.host.onChange();
			return;
		}
		const { record: assigned, reported: alreadyReportedDone, text: effectiveReply, refused } = mutation.value;
		void this.host.syncMemberContext(target, true).catch(() => {});
		if (refused !== undefined) {
			// 锁内判定：这一行已不属于本次回合（被其他前台结单/改派，或成员代次已变）。收尾零写入，
			// 只摘自己这条 pending 并告警一条 —— 既不写报告、也不发回执、也不推状态；同时释放等待方避免空等 1 小时。
			if (this.host.pending.get(taskId) === pending) this.host.pending.delete(taskId);
			this.host.onWarning(`任务 ${taskId} 本轮产出未结算：${refused}`);
			this.notifyWaitersTaskEnded([{ taskId, target, assigner: route }], {
				kind: "cancelled",
				reason: refused,
			});
			this.host.onChange();
			return;
		}
		if (!assigned) {
			// 工单已被本前台或另一前台提前 finish_task（结单/取消）或 stop/fire 移除：
			// 不得把已结单/已取消的报告覆写成 done，也不得补发完工回执；只释放可能仍挂着的等待方。
			this.notifyWaitersTaskEnded([{ taskId, target, assigner: route }], {
				kind: "cancelled",
				reason: "工单已被结单或移除",
			});
			this.host.onChange();
			return;
		}

		const finishedAt = Date.now();
		const body = renderReport({
			taskId,
			member: target,
			task: text,
			reply: effectiveReply,
			// 只认已确证的正式交付正文：`effectiveReply` 在本回合已被换成末段正文，那正是失败的零碎输出。
			delivery: alreadyReportedDone ? assigned?.lastReportText?.trim() || undefined : undefined,
			error,
			startedAt,
			finishedAt,
			sessionFile: this.host.pool.sessionOf(target) ?? sessionFile(this.host.paths, target),
			selfEdits: this.host.planState.selfEditCount,
			outcome: alreadyReportedDone && effectiveReply !== reply ? { ...effectiveOutcome, text: effectiveReply } : effectiveOutcome,
			cleanupWarning,
		});
		let reportError: string | undefined;
		if (!this.host.closing) {
			try {
				mkdirSync(this.host.paths.reports, { recursive: true });
				const tmp = `${reportPath}.${process.pid}.tmp`;
				writeFileSync(tmp, body, "utf8");
				renameSync(tmp, reportPath);
			} catch (err) {
				reportError = (err as Error).message;
			}
			try {
				const afterUsage = this.host.usageOf(target);
				const tracked = this.host.usageTracker.consumeTask(target, input.pending.generation, taskId, afterUsage, finishedAt);
				// 成员已通过 report(done) 正式交卷时，不因末尾无输出或被收尾打断而错记为 unknown/failed。
				const metricStatus = alreadyReportedDone ? "done" : outcome.status;
				const ledgerRec = this.host.assignedTasks.get(taskId);
				appendTaskMetric(this.host.paths, {
					version: 1,
					taskId,
					member: target,
					codename: this.host.codenameOf(target),
					role: input.memberRole,
					department: input.memberDepartment,
					status: metricStatus,
					startedAt,
					finishedAt,
					durationMs: Math.max(0, finishedAt - startedAt),
					usage: tracked ? tracked.usage : usageDelta(input.beforeUsage.usage, afterUsage.usage),
					cost: tracked ? tracked.cost : Math.max(0, afterUsage.cost - input.beforeUsage.cost),
					worktree: Boolean(record),
					retries: input.retries,
					...(input.memberModel ? { model: input.memberModel } : {}),
					...(ledgerRec?.title ? { title: ledgerRec.title } : {}),
					...(ledgerRec?.parentTaskId ? { parentTaskId: ledgerRec.parentTaskId } : {}),
					...(ledgerRec?.rootTaskId ? { rootTaskId: ledgerRec.rootTaskId } : {}),
				});
				this.mutateAssignedTasks((tasks, markDirty) => {
					const rec = tasks.get(taskId);
					if (!rec) return;
					rec.metricStatus = metricStatus;
					markDirty();
				});
			} catch {
				// 指标落盘失败不阻断回执投递。
			}
		}
		this.host.onChange();

		const summary = summarizeReceipt(reply, error, taskId, basename(reportPath), undefined, timeoutDetail);
		const who = this.host.codenameOf(target);
		if (!this.host.closing && !error && reply.trim()) {
			try {
				const touchedFiles = record
					? listChangedFiles(record.path, record.baseCommit)
					: input.beforeMainTree
						? diffWorkingTreeSnapshot(this.host.cwd, input.beforeMainTree)
						: undefined;
				recordFact(
					this.host.paths,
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
				this.host.broadcastMemberContexts(false);
			} catch {
				// 共享事实写入失败不阻断回执投递。
			}
		}
		const reportNote = reportError ? `，报告未能落盘：${reportError}` : route === "boss" ? `, report ${basename(reportPath)}` : "";
		const routeNote = route === "boss" ? "" : `, 回执给你 ${this.host.codenameOf(route)}：汇总后上报 boss`;
		const header = `[reply from ${who}] (task ${taskId}${routeNote}${reportNote})`;
		const isolationNote = record
			? `\n\n[worktree] 改动在 ${record.path}（分支 ${record.branch}，基线 ${record.base}），等 boss 验收后用 worktree 工具（taskId: "${taskId}"）或 /steward worktree merge ${taskId} 合并`
			: isolation.reason
				? `\n\n[worktree] ${isolation.reason}`
				: "";
		const finishReminder = !error && !alreadyReportedDone && assigned
			? `\n\n[steward] 任务 ${taskId} 尚未结单，确认无误请调 finish_task({ taskId: "${taskId}" })，需修改请用 talk 打回。`
			: "";
		if (!this.host.closing && !alreadyReportedDone) {
			const warning = cleanupWarning ? `\n\n[worktree] ${cleanupWarning}` : "";
			this.host.emitViz({
				kind: "message",
				from: target,
				fromLabel: this.host.codenameOf(target),
				to: route,
				toLabel: route === "boss" ? "boss" : this.host.codenameOf(route),
				messageKind: "receipt",
				ok: !error,
				taskId,
				summary: error ? `失败：${error}` : summary,
			});
			this.host.deliverReceipt(route, `${header}\n${summary}${isolationNote}${warning}${finishReminder}`, {
				from: this.host.codenameOf(target),
				taskId,
				department: pending.assignerDepartment,
				generation: pending.assignerGeneration,
				urgent: Boolean(error || cleanupWarning),
			});
		}
	}

	/** 共享回合因主任务取消而中止时，把搭载在该回合上、未被取消的并发非写任务重新排入独立回合执行。 */
	private requeueSurvivingConcurrentTasks(target: string): void {
		if (this.host.stopped || this.host.closing || this.host.isPaused || this.host.stoppingMembers.has(target)) return;
		for (const otherId of [...this.host.concurrentTasks]) {
			const otherPending = this.host.pending.get(otherId);
			if (!otherPending || otherPending.target !== target) continue;
			this.host.concurrentTasks.delete(otherId);
			if (otherPending.cancellation.signal.aborted || otherPending.settledByFinish) {
				if (this.host.pending.get(otherId) === otherPending) this.host.pending.delete(otherId);
				continue;
			}
			const otherAssigned = this.host.assignedTasks.get(otherId);
			if (otherAssigned?.reportedDone) {
				if (this.host.pending.get(otherId) === otherPending) this.host.pending.delete(otherId);
				continue;
			}
			const otherReportPath = otherAssigned?.reportPath ?? reportFile(this.host.paths, otherId);
			void this.queueTask(otherId, otherPending, otherReportPath).catch(() => {});
		}
	}

	private async executeTaskBody(taskId: string, pending: QueuedTask, reportPath: string): Promise<void> {
		const { target, cancellation } = pending;
		const active = () => !this.host.stopped && !cancellation.signal.aborted && this.host.pending.get(taskId) === pending;
		if (!active() || this.host.closing) {
			if (cancellation.signal.aborted) this.requeueSurvivingConcurrentTasks(target);
			return;
		}
		if (!pending.reworkPrompt && !pending.resuming && this.host.assignedTasks.get(taskId)?.reportedDone === true) {
			// 该排队新单在出队前已被成员提前 report(done) 交卷：补写报告并释放队列槽，
			// 不再覆写回 active 空转或写入 0-token 假指标。
			this.settleDeliveredReport({ taskId, pending, reportPath, startedAt: pending.acceptedAt, cleanupWarning: undefined });
			this.releaseQueueSlot(taskId, pending);
			this.host.onChange();
			return;
		}

		let startedAt = Date.now();
		let releaseMainWriter: (() => void) | undefined;
		let isolation: ReturnType<RuntimeHost["isolateFor"]> = { isolation: false, reason: "" };
		let outcome: TaskOutcome = { status: "failed", text: "", error: "not started" };
		let cleanupWarning: string | undefined;
		let retries = 0;
		let beforeUsage = this.host.usageOf(target);
		let memberRole: Role = "worker";
		let memberDepartment = "";
		let memberModel: string | undefined;
		let beforeMainTree: WorkingTreeSnapshot | undefined;
		try {
			const prepared = await this.prepareTaskWorkspace(taskId, pending, active).catch((error: unknown) => {
				if (!(error instanceof OwnershipRefused)) throw error;
				return error;
			});
			if (prepared instanceof OwnershipRefused) {
				// 归属在起跑前就被别台改掉：静默收尾（正常取消会被 `active()` 先拦下，那种情况不告警）。
				if (!active()) return;
				this.host.onWarning(`任务 ${taskId} 本轮未执行：${prepared.reason}`);
				this.releaseQueueSlot(taskId, pending);
				this.notifyWaitersTaskEnded([{ taskId, target, assigner: pending.assigner }], {
					kind: "cancelled",
					reason: prepared.reason,
				});
				this.host.onChange();
				return;
			}
			if (!prepared) {
				if (cancellation.signal.aborted) this.requeueSurvivingConcurrentTasks(target);
				return;
			}
			const { member, prior } = prepared;
			startedAt = prepared.startedAt;
			isolation = prepared.isolation;
			releaseMainWriter = prepared.releaseMainWriter;
			memberRole = member.role;
			memberDepartment = member.department;
			memberModel = resolveMemberModelConfig(member, this.host.config, this.host.defaultModel).model;
			beforeUsage = this.host.usageOf(target);
			pending.metricBaseline = {
				startedAt,
				beforeUsage,
				memberRole,
				memberDepartment,
				memberModel,
				worktree: isolation.isolation,
			};
			this.host.usageTracker.activatePrimary(
				taskId,
				{
					member: target,
					generation: pending.generation,
					role: memberRole,
					department: memberDepartment,
					...(memberModel ? { model: memberModel } : {}),
					worktree: isolation.isolation,
					startedAt,
				},
				beforeUsage,
				startedAt,
			);

			// 提示词必须在**目录就绪之后**才组合：窗口里（`prepareTaskWorkspace` 已置 `started`、还没切目录）
			// 并进 `pending.reworkPrompt` 的正文，要由这一次组合读进提示词 —— 恰好一次、在正确的目录上。
			// `composeTaskPrompt` 只读 pending/member，与目录无关，挪到这里是安全的。
			// 执行期窗口的权威校验（第一处，赶在下面这次 mutate 之前）：从登记到这一刻要跨好几个 await
			// （`prepareTaskWorkspace`），期间另一个前台完全可能把这一单结单或改派。这次 mutate 会把行写成
			// `active`，若行已被改派给别人，那就是「把别台刚写下的行强行改回活」—— 所以先校验再写。
			// 只拦「返工」这一档：`createTask` 首跑、`resume`/`recoverQuiesced` 恢复与普通任务保持老兼容
			// （返工标记取 `reworkPrompt`：返工一定带正文，首跑与恢复的 pending 不带）。
			// 写入位也带归属判定：行已被别台改派/结单时绝不能把它写回 `active`（那等于把别人的结果强行改回活）。
			let refusedState: string | undefined;
			this.mutateAssignedTasks((tasks, markDirty) => {
				const assigned = tasks.get(taskId);
				refusedState = this.ownershipOfRow(assigned, pending, SETTLE_STATES);
				if (refusedState !== undefined || !assigned) return;
				assigned.state = "active";
				if (isolation.isolation) assigned.worktreeBranch = isolation.record.branch;
				markDirty();
			});
			if (refusedState !== undefined) {
				if (!active()) return;
				this.host.onWarning(`任务 ${taskId} 本轮未执行：${refusedState}`);
				this.releaseQueueSlot(taskId, pending);
				this.notifyWaitersTaskEnded([{ taskId, target, assigner: pending.assigner }], {
					kind: "cancelled",
					reason: refusedState,
				});
				this.host.onChange();
				return;
			}
			await this.host.syncMemberContext(target, true);
			if (isolation.isolation) await this.host.pool.setMemberDir(target, isolation.record.path, isolation.lockFile);
			else if (this.host.isWriteTask(target)) beforeMainTree = snapshotWorkingTree(this.host.cwd);
			// 目录/上下文都就绪了：从这一刻起，`sendTalk` 的 `started` 才能判成 `join`（正文可以 steer 进这一轮）。
			(pending as PendingWithDir).dirReady = true;
			// 执行期窗口的权威校验（第二处，`syncMemberContext`/`setMemberDir` 之后、组合提示词之前）：
			// 这两次 await 才是真正的窗口 —— 卡在这里时另一个前台完全可能把行结单或改派。`sendTalk` 的 gate
			// 管不到（这个回合是 `queueTask` 早就注册好的），所以只认盘上的行：归属/派活人/状态对不上就不跑，
			// 绝不把旧正文送给已被改派走的成员。读盘失败同样 fail closed（宁可不跑）。
			const { prompt, nextSnapshot, consumedTimeout } = this.composeTaskPrompt(taskId, pending, member, prior);
			if (!active()) {
				if (cancellation.signal.aborted) this.requeueSurvivingConcurrentTasks(target);
				return;
			}
			const taskAssigner = pending.assigner ?? (pending.sender === "user" ? "user" : "boss");
			const taskStreaming: "steer" | "followUp" = isSuperiorOf(this.host.team, taskAssigner, member)
				? "steer"
				: "followUp";
			// 第三处（也是最后一处）权威读：每次**真实投递**前各读一次（这里 + 下面首轮异常后的重试）。
			// 它与前面那次「副作用前预读」隔着 `syncMemberContext`/`setMemberDir`，正是沈岚复现的执行期窗口；
			// 只拦返工档（`reworkPrompt` 存在的才算返工），`createTask` 首跑 / `resume` / `recoverQuiesced` 保持老兼容。
			const beforeRun = pending.reworkPrompt !== undefined ? this.ledgerOwnership(taskId, pending, START_STATES) : undefined;
			if (beforeRun) {
				if (!active()) return;
				this.host.onWarning(`任务 ${taskId} 本轮未执行：${beforeRun}`);
				this.releaseQueueSlot(taskId, pending);
				this.notifyWaitersTaskEnded([{ taskId, target, assigner: pending.assigner }], {
					kind: "cancelled",
					reason: beforeRun,
				});
				this.host.onChange();
				return;
			}
			if (consumedTimeout && this.lastTimeoutByMember.get(target) === consumedTimeout) {
				this.lastTimeoutByMember.delete(target);
			}
			try {
				outcome = await this.host.pool.runTask(
					target,
					prompt,
					this.host.config.taskTimeoutMs,
					cancellation.signal,
					this.host.config.maxTaskDurationMs,
					taskStreaming,
				);
			} catch {
				if (!active()) {
					if (cancellation.signal.aborted) this.requeueSurvivingConcurrentTasks(target);
					return;
				}
				retries += 1;
				this.host.tracker.markDead(target);
				// 重试就是第二次真实投递：首轮异常期间别的前台完全可能把这一单结单/改派，所以再读一次。
				const beforeRetry = pending.reworkPrompt !== undefined ? this.ledgerOwnership(taskId, pending, START_STATES) : undefined;
				if (beforeRetry) {
					this.host.onWarning(`任务 ${taskId} 本轮未重跑：${beforeRetry}`);
					this.releaseQueueSlot(taskId, pending);
					this.notifyWaitersTaskEnded([{ taskId, target, assigner: pending.assigner }], {
						kind: "cancelled",
						reason: beforeRetry,
					});
					this.host.onChange();
					return;
				}
				outcome = await this.host.pool.runTask(
					target,
					prompt,
					this.host.config.taskTimeoutMs,
					cancellation.signal,
					this.host.config.maxTaskDurationMs,
					taskStreaming,
				);
			}
			if (outcome.status !== "failed") {
				this.host.memberSnapshots.set(target, nextSnapshot);
			}
		} catch (error) {
			outcome = { status: "failed", text: "", error: (error as Error).message };
		} finally {
			if (isolation.isolation && !this.host.stopped) {
				try {
					cleanupWarning = await this.host.releaseWorktree(target);
				} catch (error) {
					cleanupWarning = `成员目录未能复位：${(error as Error).message}。隔离目录仍受保护，待成员离开后再验收。`;
				}
			}
			this.host.worktrees.writers.delete(taskId);
			releaseMainWriter?.();
			if (
				(cancellation.signal.aborted || pending.settledByFinish) &&
				!this.host.stopped &&
				!this.host.isPaused &&
				this.host.tracker.get(target)?.taskId === taskId
			) {
				this.host.tracker.finish(target, cancellation.signal.aborted && !pending.settledByFinish ? "cancelled" : undefined);
			}
		}
		if (active() && !pending.settledByFinish) {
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
		} else if (
			!pending.settledByFinish &&
			cancellation.signal.aborted &&
			// 只在「同一 taskId 已被真实地重新 pending」时放弃补写：那说明新一轮已在跑，
			// 本轮报告落盘归新一轮管。pending 为空（暂停/停活摘走）不算顶替，照旧补写。
			!(this.host.pending.get(taskId) !== undefined && this.host.pending.get(taskId) !== pending)
		) {
			// 已交卷 + 回合被 abort（暂停/取消）：`settleTaskOutcome` 整块按 `active()` 跳过，报告永远不落盘，
			// 恢复时又因 `isTaskReportSettled` 只看文件而被当成「未结算中断」整轮重跑。这里只补落盘，不重跑。
			this.settleDeliveredReport({ taskId, pending, reportPath, startedAt, cleanupWarning });
		}
		if (this.host.stopped || this.host.closing) return;
		// 正常结束与取消走同一条尾部：搭乘进来的并行工单（`insert` 只投了一条「新增任务 …」触发消息）
		// 在同一轮里没有属于它自己的产出 —— 主回合的 `outcome.text` 是主单那一段，直接拿它结算会让
		// 两条工单的正文逐字节相同、谁也认不出是谁的交付。统一交给 `requeueSurvivingConcurrentTasks`
		// 排成独立回合，由各自那一轮正常结算；它已有的 `stoppingMembers`/`isPaused`/`settledByFinish`/
		// `reportedDone` 三类跳过条件就是这里需要的全部判据，不要在尾部另写一份。
		this.requeueSurvivingConcurrentTasks(target);
	}
}
