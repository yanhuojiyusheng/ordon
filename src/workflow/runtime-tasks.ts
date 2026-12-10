import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { assertSafeName, reportFile, sessionFile, taskBodyFile } from "../project/paths.js";
import { resolveMemberModelConfig } from "../rack/model-spec.js";
import { validateReworkText, validateTalkText } from "../rack/rack-protocol.js";
import { formatTimeoutDiagnostic, redactCommandSecrets, type TaskOutcome, type TimeoutDiagnostic } from "../rack/host.js";
import { authorize, isSuperiorOf, locate } from "../team/authz.js";
import { writeTextAtomic } from "../team/team.js";
import { actingSuperiorOfDepartment, actingSuperiorOfMember } from "../team/department.js";
import { ZERO_USAGE, type Member, type MemberCost, type MemberUsage, type Role } from "../team/types.js";
import {
	extractTaskGoal,
	findFileOverlaps,
	mergeTaskBrief,
	normalizeTaskTitle,
	REWORK_SECTION_MARKER,
	toStoredBrief,
	type TaskBrief,
	type TaskPatchInput,
} from "./brief.js";
import { buildSharedFact, recordFact } from "./facts.js";
import { removeHandoverByTaskId } from "./handover.js";
import { bossVisibleMembers, MEMBER_TASK_MAX_CHARS, type TaskLifecycleState } from "./inject.js";
import { appendTaskMetric, formatDuration, usageDelta } from "./metrics.js";
import { appendTaskHistory, readTaskHistoryAll } from "./task-history.js";
import { clipText, makeTaskId, renderReport, summarizeReceipt, type SnapshotMemory } from "./report.js";
import {
	hasVisibleText,
	isRuntimeInstanceActive,
	messageFrom,
	type AssignedTaskRecord,
	type BatchFinishTaskItem,
	type BatchFinishTaskResult,
	type FinishTaskResult,
	type QueuedTask,
	type ReloadTask,
	type ReworkTaskResult,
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
	clearTaskRun,
	isTaskReportSettled,
	lockTaskSession,
	readTasks,
	reportSnapshot,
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
	type WorktreeClaim,
} from "./task-store.js";
import type { TaskMetricMeta, UsageSnapshot } from "./task-usage.js";
import {
	diffWorkingTreeSnapshot,
	inspectWorktreeValidity,
	listChangedFiles,
	reviewBaseOf,
	pendingGitState,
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
 * | R4 隔离切目录 | `active` 且成员不在该 worktree | 无论本轮是否已开跑都写 `lastReworkText`；未启动的 pending 才对齐 generation/run，活回合的 run 一律不动 |
 * | 窗口（任意 kind） | pending 已 `started` 但还没 `dirReady`（见 `PendingWithDir`） | 正文累加进 `pending.reworkPrompt`，并落进 `run.reworkPrompt`（崩溃边界）；判 `defer`，不投递 |
 * | R5 原地追加 | `active` 且已在该跑的位置（或非隔离） | 锁内什么都不写，根本不进 mutate；投递成功后另起单事务以投递前快照为 CAS 基准补写 `lastReworkText`（锁忙/先登记冲突/换轮都不覆盖、不回滚投递，只写进回执附注） |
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

const REWORK_OBSERVE_TIMEOUT_MS = 1_000;

/**
 * update_task 对待验收工单的返工只做**边界观察**：返工正文/状态已落账本后，reworkTask 还可能卡在 [TASKS]
 * 推送或活动回合 insert（无确认回执，甚至永不返回）。这里只短期等它给出正常结论：
 * - 超时/拒绝只结束等待，不取消、不二次触发，也不会留下未处理的 rejection；
 * - 调用方按「契约已保存、返工结果未确认」回报，绝不把已落盘的契约判成整体失败。
 */
type ReworkObservation =
	| { status: "settled"; result: ReworkTaskResult }
	| { status: "unconfirmed" };

function observeRework(promise: Promise<ReworkTaskResult>, timeoutMs = REWORK_OBSERVE_TIMEOUT_MS): Promise<ReworkObservation> {
	return new Promise((resolve) => {
		let finished = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = (observation: ReworkObservation) => {
			if (finished) return;
			finished = true;
			if (timer) clearTimeout(timer);
			resolve(observation);
		};
		timer = setTimeout(() => finish({ status: "unconfirmed" }), timeoutMs);
		timer.unref?.();
		promise.then(
			(result) => finish({ status: "settled", result }),
			() => finish({ status: "unconfirmed" }),
		);
	});
}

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

/**
 * 追加返工正文到 `reworkPrompt`：同一段要求在启动窗口内被换号/重试再次提交时保持幂等。
 * `reworkMessage` 是「[rework from x] (task id)\n正文」，重复提交的整段完全相同；
 * 已含本段就不再追加，否则那一轮开跑时会读到同一段要求两遍。
 */
function appendReworkPrompt(existing: string | undefined, message: string): string {
	if (!existing) return message;
	return existing.includes(message) ? existing : `${existing}\n\n${message}`;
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
/**
 * `getTaskText` 显式 taskId 未命中时回执的唯一前缀。
 *
 * 工具入口（`src/tools/boss/get-task.ts`）据此把回执标为失败态（`isError`）：
 * 只有纯文本「找不到任务」而没有错误标记时，模型会把查不到当成成功返回。
 */
export const TASK_NOT_FOUND_PREFIX = "Task not found: ";
/**
 * 账本文件存在但读不出来时 `getTaskText` 回执的前缀。
 *
 * 工具入口（`src/tools/boss/get-task.ts`）据此标 `isError`：读坏绝不能伪装成
 * 「没有任务」或「找不到任务」，否则模型会以为账本是空的。
 */
export const TASK_LEDGER_UNREADABLE_PREFIX = "Task ledger corrupted";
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
			return "another Steward process holds the project lock";
		case "read":
			return "task ledger is corrupt and cannot be read";
		case "write":
			return "task ledger write failed";
		case "callback":
			return "the rework write hit another Steward process's lock";
	}
}

/**
 * R5 投递后账本补写的结局。
 *
 * `registered`/`unchanged` 是已登记；`conflict` 表示同一工单另一条已接受投递先登记（本条不覆盖）；
 * `stale` 表示工单已换轮/状态或归属已变；`unpersisted` 表示事务没落盘（锁忙/读坏/写坏）。
 * 无论哪种，成员都已经收到了正文——调用者必须知道「已送达但哪类补写没登记」。
 */
type AcceptedReworkPersist =
	| { status: "registered" }
	| { status: "unchanged" }
	| { status: "conflict"; registered: string }
	| { status: "stale" }
	| { status: "unpersisted"; reason: TaskLedgerUnpersistedReason };

/** 这一轮在途回合的稳定身份：复用账本里已有的 run 快照（无 run 时只能靠旧正文 CAS 防陈旧覆盖）。 */
type ReworkRoundIdentity = string;

/**
 * 工单的可变归属指纹（投递前快照 → 补写时比对）：换派活人、换部门、换目标或 run 发送人都算归属已变。
 * 只收账本里实际会变的字段，不引入新字段；JSON 数组只作等值比对，不落盘。
 */
function reworkOwnerOf(rec: AssignedTaskRecord): string {
	return JSON.stringify([
		rec.target,
		rec.assigner,
		rec.assignerDepartment ?? "",
		rec.assignerGeneration ?? 0,
		rec.run?.sender ?? "",
	]);
}

function reworkRoundIdentityOf(rec: AssignedTaskRecord): ReworkRoundIdentity {
	const run = rec.run;
	if (!run) return "no-run";
	return `${run.sessionId ?? ""}|${run.generation}|${run.acceptedAt}`;
}

/**
 * 结单阶段 1 快照 → 阶段 2 锁内复核用的行指纹（只收会随另一前台动作变化的字段）：
 * 另一前台 `rework_task` 刚把这行重激活（state/run/返工正文变）或成员在该窗口又交了一版报告时，
 * 本前台的删除依据已过期；指纹不等即放弃结单，绝不用旧快照删掉别人刚重激活的行。
 */
function finishRowFingerprint(rec: AssignedTaskRecord): string {
	return JSON.stringify([
		rec.state ?? "",
		rec.reportedDone === true,
		rec.run ? `${rec.run.sessionId ?? ""}|${rec.run.generation}|${rec.run.acceptedAt}|${rec.run.started?.at ?? ""}` : "no-run",
		rec.lastReportText ?? "",
		rec.lastReworkText ?? "",
	]);
}

/** R5 补写结局 → 回执附注：投递已成功，但必须让调用方看见哪一类账本补写没登记。 */
function describeAcceptedReworkPersist(result: AcceptedReworkPersist, deferred = false): string {
	const deliveredLabel = deferred ? "body merged into the pending run" : "body delivered";
	switch (result.status) {
		case "registered":
		case "unchanged":
			return "";
		case "conflict": {
			const registered = result.registered;
			const preview = registered.length > 60 ? `${registered.slice(0, 60)}…` : registered;
			return ` (${deliveredLabel}; but this ledger write-back was not registered: another accepted rework for the same task registered the latest requirement first, so the current record follows the first-registered text "${preview || "(empty)"}" — cross-check get_task/[TASKS] before resending.)`;
		}
		case "stale":
			return ` (${deliveredLabel}; but this task changed run, state or owner, so this ledger write-back was not registered; cross-check get_task/[TASKS] before handling.)`;
		case "unpersisted":
			return ` (${deliveredLabel}; but the ledger write-back was not registered (${describeUnpersistedReason(result.reason)}); the latest rework requirement was not persisted — cross-check get_task/[TASKS] and do not blindly resend the same request.)`;
	}
}

/** Linux 下僵尸进程（Z/X）已结束运行但 `kill(pid, 0)` 仍返回 0，按已退出判定。 */
function isLinuxZombieProcess(pid: number): boolean {
	if (process.platform !== "linux") return false;
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const rparen = stat.lastIndexOf(")");
		if (rparen === -1) return false;
		const state = stat.slice(rparen + 2, rparen + 3);
		return state === "Z" || state === "X";
	} catch {
		return false;
	}
}

/**
 * claim 认领者的存活判定。
 *
 * - 同进程且带 `ownerInstanceId`：本实例自身不在 `keep` 里的残留（`selfInstanceId` 命中）或已停机实例 → 按已结束清理；
 *   同进程另一仍在运行的实例 → 视为活着，严禁误清。
 * - 同进程但不带 `ownerInstanceId`（旧账本或手工固件）：保守按活着保留。
 * - 跨进程：`kill(pid, 0)` 仍能命中（含 `EPERM`）且非 Linux 僵尸态 → 视为活着；`ESRCH` 或僵尸态视为已退出。
 * - 缺少合法 `ownerPid` 的旧记录按旧语义当孤儿清理。
 */
function claimOwnerAlive(claim: WorktreeClaim | undefined, selfInstanceId?: string): boolean {
	const pid = claim?.ownerPid;
	if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
	if (pid === process.pid) {
		if (!claim?.ownerInstanceId) return true;
		if (selfInstanceId && claim.ownerInstanceId === selfInstanceId) return false;
		return isRuntimeInstanceActive(claim.ownerInstanceId);
	}
	try {
		process.kill(pid, 0);
		return !isLinuxZombieProcess(pid);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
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
	/** 同进程防重入结单集合：两阶段结单（先停回合再删活账本）期间拦住同任务并发二次 finish_task。 */
	private readonly finishingTasks = new Set<string>();

	constructor(host: RuntimeHost) {
		this.host = host;
	}

	loadAssignedTasks(): void {
		this.host.taskStore.load();
	}

	/**
	 * 把成员当前账本里仍处于活跃执行态（`state === "active"` 且未 `reportedDone`）的同代工单补齐到
	 * `usageTracker.active` 分摊集，防止 pause/resume、重载或单条返工重激活后，其余并行活跃单被漏记成 0。
	 *
	 * - 非写角色（manager/reviewer/planner）：同回合并行可见所有活跃单，始终补齐全部缺失的活跃兄弟单；
	 * - 写角色（worker）：串行执行，仅在当前尚无任何活跃桶（如崩溃/暂停后经 talkOnly 或首条用量唤醒）时补齐。
	 */
	ensureActiveUsageBuckets(
		memberName: string,
		generation: number,
		current: UsageSnapshot,
		options?: { now?: number; onlyIfEmpty?: boolean },
	): void {
		const member = this.host.team.members[memberName];
		if (!member || (member.generation ?? 1) !== generation) return;
		const hasActive = this.host.usageTracker.hasActiveBuckets(memberName, generation);
		if (hasActive && (options?.onlyIfEmpty || this.host.isWriteTask(memberName))) return;
		const now = options?.now ?? Date.now();
		const model = resolveMemberModelConfig(member, this.host.config, this.host.defaultModel, this.host.team).model;
		const entries: Array<{ taskId: string; meta: TaskMetricMeta }> = [];
		for (const rec of this.host.assignedTasks.values()) {
			if (rec.target !== memberName) continue;
			if (rec.state !== "active" || rec.reportedDone === true) continue;
			if (rec.generation !== undefined && rec.generation !== generation) continue;
			entries.push({
				taskId: rec.taskId,
				meta: {
					member: memberName,
					generation,
					role: member.role,
					department: member.department ?? "",
					...(model ? { model } : {}),
					worktree: Boolean(rec.worktreeBranch || this.host.worktreeOf(rec.taskId)),
					startedAt: rec.run?.started?.at ?? rec.createdAt ?? now,
				},
			});
		}
		if (entries.length === 0) return;
		this.host.usageTracker.ensureConcurrentActive(memberName, generation, entries, current, now);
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
		options?: Omit<TaskStoreMutateOptions<T>, "closing">,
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
			const label = options.kind === "done" ? "settled" : "stopped/cancelled";
			const reasonNote = options.reason ? ` (${options.reason})` : "";
			const summary = stoppedList
				.map((entry) => `${entry.taskId} (${this.host.codenameOf(entry.target)})`)
				.join(", ");
			const tail = remainingCount > 0 ? `${remainingCount} task(s) of yours are still in flight; decide whether to adjust or keep waiting.` : "No other in-flight tasks remain; decide the next action.";
			const notice = `[steward] The task(s) ${summary} you dispatched are now ${label}${reasonNote}. ${tail}`;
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
				reason: "task stopped",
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
				reason: "member paused",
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

	/**
	 * 纯对话消息原语（不改工单状态、不重激活 pending_review、不挂 worktree、不入返工队列）。
	 * 打回返工请显式调用 `reworkTask(from, taskId, text)`。
	 */
	async sendTalk(
		from: string,
		targetRaw: string,
		text: string,
		taskIdRaw?: string,
		signal?: AbortSignal,
	): Promise<SendTalkResult> {
		if (signal?.aborted) return { ok: false, status: "blocked", message: "talk was cancelled." };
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
			return { ok: true, target: "boss", codename: "boss", message: "Message sent to boss." };
		}

		const target = locate(this.host.team, targetRaw);
		if (!target) return { ok: false, status: "error", message: `Member not found: "${targetRaw}"` };
		this.host.assertOpen(target.name);
		if (this.host.isPaused) {
			return { ok: false, status: "blocked", message: "The team is paused; call resume (or /steward resume) before messaging members." };
		}

		this.reloadAssignedTasks();
		if (explicitTaskId) {
			const recordById = this.host.assignedTasks.get(explicitTaskId);
			const taskRelatedToTalk =
				!recordById ||
				recordById.target === target.name ||
				recordById.target === from ||
				recordById.assigner === target.name;
			if (!taskRelatedToTalk) {
				return {
					ok: false,
					status: "blocked",
					message: `Task ${explicitTaskId} is owned by ${this.host.codenameOf(recordById.target)}(${recordById.target}), which is unrelated to this conversation, so the message was not sent; omit taskId for general communication.`,
				};
			}
		}

		const talkTaskHeader = explicitTaskId && !mentionsIdentifier(cleanText, explicitTaskId) ? ` (task ${explicitTaskId})` : "";
		const talkMessage = `[talk from ${fromLabel}]${talkTaskHeader}\n${cleanText}`;
		const superior = isSuperiorOf(this.host.team, from, target);
		const pendingReviewIds: string[] = [];
		if (superior) {
			if (explicitTaskId) {
				const linked = this.host.assignedTasks.get(explicitTaskId);
				if (linked && linked.target === target.name && linked.state === "pending_review") {
					pendingReviewIds.push(linked.taskId);
				}
			} else {
				const targetTasks = this.assignedTasksOf(target.name);
				const hasActiveOrQueued = targetTasks.some((r) => r.state === "active" || r.state === "queued");
				if (!hasActiveOrQueued) {
					for (const r of targetTasks) {
						if (r.state === "pending_review") pendingReviewIds.push(r.taskId);
					}
				}
			}
		}
		const talkStreaming: "steer" | "followUp" = superior ? "steer" : "followUp";

		if (!superior && target.role === "manager") {
			this.host.deliverSuperiorFollowUp(target.name, {
				text: talkMessage,
				kind: "receipt",
				from: fromLabel,
				department: target.department,
			});
		} else {
			this.host.markTalkDeliveryInFlight(target.name, true);
			try {
				await raceAbort(this.host.pool.insert(target.name, talkMessage, undefined, talkStreaming), signal);
			} catch (error) {
				if (signal?.aborted) {
					return { ok: false, status: "blocked", message: "talk was cancelled." };
				}
				return {
					ok: false,
					status: "error",
					message: `Message delivery failed (member session unavailable): ${(error as Error).message}`,
				};
			} finally {
				this.host.markTalkDeliveryInFlight(target.name, false);
			}
		}

		this.host.noteAwaitingReply(from, target.name);
		this.host.onChange();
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
		const pendingReviewNotice =
			pendingReviewIds.length > 0
				? `\n[NOTE] ${target.codename} has task(s) (${pendingReviewIds.join(", ")}) in pending review (pending_review, already detached from the isolated worktree); talk only asks factual questions and will not re-attach the worktree or reactivate the task — to change code or add tests, call rework_task({ taskId: "${pendingReviewIds[0]}", text }).`
				: "";
		return {
			ok: true,
			target: target.name,
			codename: target.codename,
			message: `Message sent to ${target.codename}(${target.name}).${pendingReviewNotice}`,
		};
	}

	/**
	 * merge/窗口分支只追加正文、不新建 run 快照时，在事务内补一份「这次返工开始前的报告基线」。
	 *
	 * `isTaskReportSettled` 对带 `reworkPrompt` 的行要求 `priorReportKey` 才能判结算；缺基线时只要报告文件
	 * 存在就会被永远判成「未结算」→ `readTasks` 保留它、`resumeTasks` 每次重启重跑（误恢复）。
	 * 只在字段为空时补，已有基线（含部分追加前的原有凭据）一字不动；本次返工还没写过报告时补 `"missing"`，
	 * 等它真正写出新报告后 stat 必然不同，恰好结算一次。
	 *
	 * 只动事务内的账本副本；内存里活 `pending` 的基线由调用方在账本确认落盘后再继承（见 reworkTask），
	 * 避免写盘失败/重试时提前污染这一轮的凭据。
	 */
	private backfillPriorReportKey(rec: AssignedTaskRecord): void {
		const key = reportStatKey(rec.reportPath ?? reportFile(this.host.paths, rec.taskId));
		if (rec.run && !rec.run.priorReportKey) rec.run.priorReportKey = key;
	}

	/**
	 * R5 原地追加投递成功后补持久化最新返工正文（独立单事务，不参与投递闸门）。
	 *
	 * 投递已经成功，所以任何一类补写失败都不能回滚、不能重发；返回值必须把「哪类没登记」带回回执。
	 * CAS 同时校验工单行、同一轮 run 身份与旧正文：并发打回/换轮/结单时放弃写入，并以已登记文本报告冲突，
	 * 绝不用陈旧正文覆盖别人刚登记的新要求。不引入全局序号，也不跨 await 持锁：没有可靠全序时
	 * 以「先成功登记」的那条为准。
	 */
	private persistAcceptedReworkText(
		taskId: string,
		target: string,
		previous: string | undefined,
		text: string,
		round: ReworkRoundIdentity,
		owner: string | undefined,
	): AcceptedReworkPersist {
		const mutation = this.mutateAssignedTasks<AcceptedReworkPersist>(
			(tasks, markDirty) => {
				const rec = tasks.get(taskId);
				if (!rec || rec.target !== target || rec.state !== "active") return { status: "stale" };
				// 归属必须按「投递前」快照比对：投递等待期部长迁移会改派活人/部门/run 发送人，
				// 此时仍声称 registered 等于把新归属的登记算到旧派活人头上。
				if (owner !== undefined && reworkOwnerOf(rec) !== owner) return { status: "stale" };
				if (reworkRoundIdentityOf(rec) !== round) return { status: "stale" };
				// 同文也不得事务外早退：等待期别人可能已写进不同正文，必须进事务按旧值 CAS 再判一次。
				if (rec.lastReworkText === text) return { status: "unchanged" };
				if (rec.lastReworkText !== previous) return { status: "conflict", registered: rec.lastReworkText ?? "" };
				rec.lastReworkText = text;
				markDirty();
				return { status: "registered" };
			},
			{ retry: { attempts: 0, intervalMs: 0 } },
		);
		return mutation.applied ? mutation.value : { status: "unpersisted", reason: mutation.reason };
	}

	/**
	 * 显式工单打回返工原语：
	 * 按指定 `taskId` 执行事务性账本激活（R1～R6）、隔离 worktree 重挂与投递调度；
	 * 彻底与 `sendTalk` 解耦，避免纯对话误触发重跑或靠正文猜测意图。
	 */
	async reworkTask(
		from: string,
		taskIdRaw: string,
		text: string,
		signal?: AbortSignal,
	): Promise<ReworkTaskResult> {
		if (signal?.aborted) return { ok: false, status: "blocked", message: "rework_task was cancelled." };
		this.host.reload();
		const taskId = taskIdRaw.trim();
		if (!taskId) return { ok: false, status: "blocked", message: "rework_task requires a non-empty taskId." };
		const checkedText = validateReworkText(text);
		if (!checkedText.ok) return { ok: false, status: "blocked", message: checkedText.message };
		const cleanText = checkedText.text;

		if (this.host.isPaused) {
			return { ok: false, status: "blocked", message: "The team is paused; call resume (or /steward resume) before sending work back for rework." };
		}

		this.reloadAssignedTasks();
		const initialRec = this.host.assignedTasks.get(taskId);
		if (!initialRec) {
			return {
				ok: false,
				status: "blocked",
				message: `Task ${taskId} does not exist or is already settled; rework was not sent.`,
			};
		}
		if (initialRec.target === "boss") {
			return {
				ok: false,
				status: "blocked",
				message: `Task ${taskId} is the boss root task; it cannot be sent back for rework — use update_task to adjust the goal.`,
			};
		}

		const verdict = authorize(this.host.team, {
			from,
			action: "rework_task",
			assigner: initialRec.assigner,
			assignerDepartment: initialRec.assignerDepartment,
		});
		if (!verdict.ok) return { ok: false, status: "blocked", message: verdict.reason ?? "rework_task refused" };

		const target = this.host.team.members[initialRec.target];
		if (!target) {
			return { ok: false, status: "error", message: `Task ${taskId} is owned by "${initialRec.target}", who is no longer on the roster; rework is not possible.` };
		}
		this.host.assertOpen(target.name);

		if (initialRec.state !== "pending_review" && initialRec.state !== "active") {
			return {
				ok: false,
				status: "blocked",
				message: `Task ${taskId} is in state ${initialRec.state} and has not started; use update_task to change the requirements.`,
			};
		}

		const wtRecord = this.host.worktreeOf(taskId);
		const wt = wtRecord && existsSync(wtRecord.path) ? wtRecord : undefined;

		// 存量孤儿：账本 `state` 停在 active，但它背后那一个回合其实已经失败收尾了。
		// 三段同时成立才算孤儿：报告是 `failed`、本进程没有它的在途登记、tasks.json 里没有它的未结条目。
		let isFailedOrphan = false;
		if (initialRec.state === "active" && !this.host.pending.has(taskId)) {
			try {
				const journalIds = new Set(readTasks(this.host.paths).map((task) => task.taskId));
				if (!journalIds.has(taskId)) {
					const digest = existsSync(initialRec.reportPath) ? readReportDigest(initialRec.reportPath) : {};
					if (digest.status === "failed") isFailedOrphan = true;
				}
			} catch {
				// 读不到账本/报告时一律不判孤儿：宁可稍后重试，也不把可能仍在跑的活重新排队。
			}
		}

		const fromLabel = from === "boss" ? "boss" : this.host.codenameOf(from);
		const taskHeader = mentionsIdentifier(cleanText, taskId) ? "" : ` (task ${taskId})`;
		const reworkMessage = `[rework from ${fromLabel}]${taskHeader}\n${cleanText}`;
		const sessionId = this.host.options.sessionId;
		const memberDirNow = this.host.pool.memberDir(target.name);

		const makePlan = (rec: AssignedTaskRecord): ReworkPlan => {
			const existingPending = this.host.pending.get(rec.taskId);
			const sameDir = wt ? existingPending?.reworkWorktree?.path === wt.path : !existingPending?.reworkWorktree;
			const mergeable = existingPending !== undefined && existingPending.started === undefined && sameDir;
			if (existingPending && mergeable) {
				return {
					pending: existingPending,
					prompt: appendReworkPrompt(existingPending.reworkPrompt, reworkMessage),
					...(wt ? { wt } : {}),
					merge: true,
					appendOnly: false,
					reportPath: rec.reportPath,
				};
			}
			const reworkPending = this.newPendingTask(
				target.name,
				rec.text,
				rec.assigner === "boss" ? undefined : rec.assigner,
				fromLabel,
				Boolean(wt),
				undefined,
				rec.readOnly === true,
			);
			// 保留原工单登记的派活部门，防止前部长降职或跨部调任后 newPendingTask 按当前花名册丢掉 assignerDepartment。
			if (rec.assignerDepartment) reworkPending.assignerDepartment = rec.assignerDepartment;
			reworkPending.reworkPrompt = reworkMessage;
			if (wt) reworkPending.reworkWorktree = wt;
			reworkPending.priorReportKey = reportStatKey(rec.reportPath);
			return {
				pending: reworkPending,
				prompt: reworkMessage,
				...(wt ? { wt } : {}),
				merge: false,
				appendOnly: false,
				reportPath: rec.reportPath,
			};
		};

		const plan = makePlan(initialRec);
		const livePendingBeforeLock = this.host.pending.get(taskId) as PendingWithDir | undefined;
		const needsLedgerWrite = (() => {
			if (initialRec.state === "pending_review") return true;
			if (initialRec.state !== "active") return false;
			if (isFailedOrphan && !livePendingBeforeLock) return true;
			if (inStartupWindow(livePendingBeforeLock)) return true;
			if (Boolean(plan.wt) && livePendingBeforeLock !== undefined && livePendingBeforeLock.started === undefined && memberDirNow === plan.wt?.path) {
				return true;
			}
			return Boolean(plan.wt) && memberDirNow !== plan.wt?.path;
		})();

		if (signal?.aborted) {
			return { ok: false, status: "blocked", message: "rework_task was cancelled." };
		}
		const sessionLockedHere = Boolean(sessionId && needsLedgerWrite && !this.host.releaseTaskSession);
		if (sessionId && needsLedgerWrite) {
			this.host.releaseTaskSession ??= lockTaskSession(this.host.paths, sessionId);
		}

		// 一次锁内判定 + 持久化：激活返工所需的 `active`/`reportedDone`/`generation`/`run`（含 `priorReportKey`）
		// 必须与「这条返工要跑什么」写在同一个账本事务里，落盘成功之后才发消息、才挂内存队列。
		// 复用既有隔离目录的登记必须在目录共享锁内完成（见 `withReusedWorktree`）：否则 prune 的独占锁
		// 清理能落在「账本快照之后、本次登记落盘之前」，用旧快照把刚复用的目录删掉。
		let persistedReworkText = false;
		const writeMutation = () =>
			this.mutateAssignedTasks((tasks, markDirty): ReworkOutcome => {
					persistedReworkText = false;
					const rec = tasks.get(taskId);
					if (!rec) {
						return { id: taskId, kind: "R6", plan, delivery: "defer", why: "missing" };
					}
					if (rec.target !== target.name || !this.canReworkRow(from, rec, true)) {
						return { id: taskId, kind: "R6", plan, delivery: "defer", why: "mismatch" };
					}
					// 执行凭据：无 sessionId 的返工登记写不出 `run`（`toStoredTask` 只读 sessionId 行），
					// 用账本上的目录认领代替，让 prune / merge / drop 看见这份活仍占着原隔离目录。
					// 清理条件与 `run` 完全一致：交卷/失败/停止/结单/恢复清理时由 `clearTaskRun` 删除；
					// 有 sessionId 的登记仍以 `run` 为凭据，不写认领。
					if (sessionId) delete rec.worktreeClaim;
					// 认领带 owner pid 与本进程实例 id：跨进程与同进程切会话恢复都靠它们判活。
					else if (plan.wt && !rec.run) {
						rec.worktreeClaim = {
							path: plan.wt.path,
							createdAt: plan.wt.createdAt,
							ownerPid: process.pid,
							ownerInstanceId: this.host.instanceId,
						};
					}
					const pending = this.host.pending.get(taskId) as PendingWithDir | undefined;
					const started = pending?.started !== undefined;
					const dirReady = pending?.dirReady === true;
					// 同一成员还有在跑的回合时，隔离返工只能接在队尾：这一格必须落 `queued`，
					// 否则账本会在成员仍停留在 B 的 worktree 时就宣称 A 已 active（rework/update 入口随之谎报）。
					// 只认隔离返工（`plan.wt`/`reworkWorktree`）：非隔离走 insert 搭车，没有可还原状态的排队回合。
					const isolatedQueue = plan.wt !== undefined || pending?.reworkWorktree !== undefined;
					const queuedBehind = isolatedQueue && !started && this.host.taskQueues.has(target.name);
					const activeOrphan = rec.state === "active" && isFailedOrphan && !pending;
					const memberDirInLock = this.host.pool.memberDir(target.name);
					const delivery = decideDelivery({
						...(pending ? { pending } : {}),
						hasTaskPromise: this.host.taskPromises.has(taskId),
						hasConcurrent: this.host.concurrentTasks.has(taskId),
						...(plan.wt ? { wtPath: plan.wt.path } : {}),
						...(memberDirInLock ? { memberDir: memberDirInLock } : {}),
						dirReady,
					});
					if (inStartupWindow(pending) && rec.state === "active") {
						plan.pending = pending as PendingWithDir;
						plan.merge = true;
						plan.appendOnly = true;
						plan.prompt = appendReworkPrompt(pending?.reworkPrompt, reworkMessage);
						if (rec.run) rec.run.reworkPrompt = plan.prompt;
						rec.lastReworkText = cleanText;
						persistedReworkText = true;
						this.backfillPriorReportKey(rec);
						markDirty();
						return { id: taskId, kind: "R5", plan, delivery: "defer" };
					}
					if (rec.state === "pending_review") {
						if (pending && started && dirReady) {
							rec.state = "active";
							rec.reportedDone = false;
							rec.lastReworkText = cleanText;
							markDirty();
							return { id: taskId, kind: "R3", plan, delivery };
						}
						if (pending && started) {
							plan.pending = pending;
							plan.merge = true;
							plan.appendOnly = true;
							plan.prompt = appendReworkPrompt(pending.reworkPrompt, reworkMessage);
							rec.state = "active";
							rec.reportedDone = false;
							rec.lastReworkText = cleanText;
							if (rec.run) rec.run.reworkPrompt = plan.prompt;
							this.backfillPriorReportKey(rec);
							markDirty();
							return { id: taskId, kind: "R4", plan, delivery: "defer" };
						}
						if (pending && rec.run) {
							plan.pending = pending;
							plan.merge = true;
							rec.state = queuedBehind ? "queued" : "active";
							rec.reportedDone = false;
							rec.lastReworkText = cleanText;
							rec.run.reworkPrompt = plan.prompt;
							if (!rec.run.reworkWorktree && pending.reworkWorktree) rec.run.reworkWorktree = pending.reworkWorktree;
							this.backfillPriorReportKey(rec);
							markDirty();
							return { id: taskId, kind: "R2", plan, delivery };
						}
						if (pending) {
							plan.pending = pending;
							plan.merge = true;
							rec.state = queuedBehind ? "queued" : "active";
							rec.reportedDone = false;
							rec.lastReworkText = cleanText;
							markDirty();
							return { id: taskId, kind: "R2b", plan, delivery };
						}
						rec.state = queuedBehind ? "queued" : "active";
						rec.reportedDone = false;
						rec.lastReworkText = cleanText;
						rec.generation = plan.pending.generation;
						if (sessionId) rec.run = toRunSnapshot(plan.pending, sessionId);
						markDirty();
						return { id: taskId, kind: "R1", plan, delivery: "schedule" };
					}
					if (activeOrphan) {
						rec.state = queuedBehind ? "queued" : "active";
						rec.reportedDone = false;
						rec.lastReworkText = cleanText;
						rec.generation = plan.pending.generation;
						if (sessionId) rec.run = toRunSnapshot(plan.pending, sessionId);
						markDirty();
						return { id: taskId, kind: "R1", plan, delivery: "schedule" };
					}
					if (rec.state === "active" && plan.wt && memberDirInLock !== plan.wt.path) {
						// 返工指令要等前一条活收尾才轮到，账本不能提前把它写成 active。
						if (queuedBehind) {
							rec.state = "queued";
							markDirty();
						}
						const live = this.host.pending.get(taskId) as PendingWithDir | undefined;
						if (live) {
							plan.pending = live;
							if (live.started === undefined) plan.merge = true;
						}
						// 无论那一轮是否已经开跑，最新返工要求都要与本次激活写在同一个账本事务里；
						// 已开跑时只追加正文、不碰 generation/run（活回合的凭据属于它自己）。
						rec.lastReworkText = cleanText;
						markDirty();
						if (!live?.started && sessionId) {
							rec.generation = plan.pending.generation;
							rec.run = toRunSnapshot({ ...plan.pending, reworkPrompt: plan.prompt }, sessionId);
							this.backfillPriorReportKey(rec);
						}
						return { id: taskId, kind: "R4", plan, delivery };
					}
					if (rec.state === "active" && plan.wt && memberDirInLock === plan.wt.path) {
						const live = this.host.pending.get(taskId) as PendingWithDir | undefined;
						if (live && live.started === undefined) {
							plan.pending = live;
							plan.merge = true;
							if (rec.run) {
								rec.run.reworkPrompt = plan.prompt;
								this.backfillPriorReportKey(rec);
							}
							rec.lastReworkText = cleanText;
							persistedReworkText = true;
							markDirty();
						}
						return { id: taskId, kind: "R5", plan, delivery };
					}
					return { id: taskId, kind: "R5", plan, delivery };
				});

		let mutation: TaskStoreMutation<ReworkOutcome> | undefined;
		if (needsLedgerWrite) {
			if (plan.wt) {
				const guarded = this.host.withReusedWorktree(taskId, plan.wt, writeMutation);
				if (!guarded.ok) {
					if (sessionLockedHere) {
						this.host.releaseTaskSession?.();
						this.host.releaseTaskSession = undefined;
					}
					return { ok: false, status: "blocked", message: guarded.reason };
				}
				mutation = guarded.value;
			} else {
				mutation = writeMutation();
			}
		}

		if (mutation && !mutation.applied) {
			return {
				ok: false,
				message: `Rework for task ${taskId} did not take effect: ${describeUnpersistedReason(mutation.reason)}; the ledger was not persisted and the message was not sent. Retry later.`,
			};
		}

		let authoritative: Map<string, AssignedTaskRecord>;
		try {
			authoritative = readTaskLedger(this.host.paths);
			this.reloadAssignedTasks();
		} catch (error) {
			return {
				ok: false,
				message: `Rework body for task ${taskId} was not sent: ledger read failed (${(error as Error).message}).`,
			};
		}
		// R5 投递后的补写以「投递前」这一版为 CAS 基准：投递期间另一条已接受返工可能先登记，
		// 用投递后的新快照去比对会把那次登记当成“旧值”而覆盖掉它（并发丢最新要求）。
		const persistBase = authoritative.get(taskId);
		const persistRound = persistBase ? reworkRoundIdentityOf(persistBase) : "no-run";

		const outcome: ReworkOutcome = mutation
			? mutation.value
			: {
					id: taskId,
					kind: "R5",
					plan,
					delivery: decideDelivery({
						...(livePendingBeforeLock ? { pending: livePendingBeforeLock } : {}),
						hasTaskPromise: this.host.taskPromises.has(taskId),
						hasConcurrent: this.host.concurrentTasks.has(taskId),
						...(plan.wt ? { wtPath: plan.wt.path } : {}),
						...(memberDirNow ? { memberDir: memberDirNow } : {}),
						dirReady: livePendingBeforeLock?.dirReady === true,
					}),
				};

		if (outcome.kind === "R6") {
			const why = outcome.why === "mismatch" ? "ownership changed / reassigned" : "already settled by another front-end";
			return {
				ok: false,
				message: `Could not activate rework for task ${taskId} on the ledger (${why}); the message was not sent.`,
			};
		}

		const misses: DeliveryMisses = { reasons: [], ids: new Set<string>(), ledger: authoritative };
		// pending 上的基线只在账本确认落盘之后才继承：写盘失败/重试时回调已经跑过一次，
		// 但内存里的活回合凭据不能先带上没落盘的基线（否则重试或后续快照会把它当成本轮已结算的证据）。
		if (mutation?.applied && outcome.plan.pending && !outcome.plan.pending.priorReportKey) {
			const persistedKey = authoritative.get(taskId)?.run?.priorReportKey;
			if (persistedKey) outcome.plan.pending.priorReportKey = persistedKey;
		}
		if (outcome.plan.merge) outcome.plan.pending.reworkPrompt = outcome.plan.prompt;
		if (outcome.delivery === "schedule") {
			if (!this.isIsolatedRework(outcome)) {
				this.host.pending.set(outcome.id, outcome.plan.pending);
			} else if (this.mayDeliver(outcome, { sent: false, owner: true }, misses)) {
				const failed = this.startRework(outcome.id, outcome.plan, outcome.plan.reportPath);
				if (failed) this.dropDelivery(outcome, failed, misses);
			}
		}

		if (outcome.kind !== "R5" && !outcome.plan.appendOnly) {
			await this.host.syncMemberContext(target.name, true);
		}

		const superior = isSuperiorOf(this.host.team, from, target);
		const talkStreaming: "steer" | "followUp" = superior ? "steer" : "followUp";
		let delivered = false;

		if (outcome.delivery === "schedule" && !this.isIsolatedRework(outcome)) {
			const ledgerReady = this.refreshReworkLedger(misses);
			if (!ledgerReady) {
				this.dropDelivery(outcome, `Rework for task ${outcome.id} was not sent: ledger read failed (cannot confirm the task is still valid).`, misses);
			} else if (this.host.taskQueues.has(target.name) && !this.host.isWriteTask(target.name)) {
				if (this.mayDeliver(outcome, { sent: false, owner: true }, misses)) {
					this.host.pending.set(outcome.id, outcome.plan.pending);
					let inserted = false;
					try {
						await this.host.pool.insert(target.name, reworkMessage, undefined, talkStreaming);
						inserted = true;
					} catch {
						inserted = false;
					}
					delivered = inserted;
					const refreshed = this.refreshReworkLedger(misses);
					if (!refreshed) {
						this.dropDelivery(
							outcome,
							`Rework for task ${outcome.id} was not registered: ledger read failed (${inserted ? "body was delivered" : "body was not sent"}).`,
							misses,
						);
					} else if (this.mayDeliver(outcome, { sent: inserted, owner: true }, misses)) {
						if (inserted && this.host.taskQueues.has(target.name)) {
							this.host.concurrentTasks.add(outcome.id);
							const model = resolveMemberModelConfig(target, this.host.config, this.host.defaultModel, this.host.team).model;
							const usageNow = this.host.usageOf(target.name);
							this.host.usageTracker.activateConcurrent(
								outcome.id,
								{
									member: target.name,
									generation: outcome.plan.pending.generation,
									role: target.role,
									department: target.department ?? "",
									...(model ? { model } : {}),
									worktree: false,
									startedAt: Date.now(),
								},
								usageNow,
							);
							if (!this.host.isWriteTask(target.name)) {
								this.ensureActiveUsageBuckets(target.name, outcome.plan.pending.generation, usageNow);
							}
						} else {
							const failed = this.startRework(outcome.id, outcome.plan, outcome.plan.reportPath);
							if (failed) return { ok: false, status: "error", message: failed };
						}
					}
				}
			} else if (this.mayDeliver(outcome, { sent: false, owner: true }, misses)) {
				const failed = this.startRework(outcome.id, outcome.plan, outcome.plan.reportPath);
				if (failed) this.dropDelivery(outcome, failed, misses);
			}
		}

		if (outcome.delivery === "join" && !delivered) {
			const joinFresh = this.refreshReworkLedger(misses);
			if (!joinFresh) {
				this.dropDelivery(outcome, `Rework for task ${outcome.id} was not sent: ledger read failed (cannot confirm the task is still valid).`, misses);
			} else if (this.mayDeliver(outcome, { sent: false }, misses)) {
				let sent = false;
				try {
					const insertCall = this.host.pool.insert(target.name, reworkMessage, undefined, talkStreaming);
					await (!mutation ? raceAbort(insertCall, signal) : insertCall);
					sent = true;
				} catch {
					if (!mutation && signal?.aborted) {
						return { ok: false, status: "blocked", message: "rework_task was cancelled." };
					}
					sent = false;
				}
				const refreshed = sent ? this.refreshReworkLedger(misses) : false;
				if (!sent) {
					this.dropDelivery(outcome, `Rework body for task ${outcome.id} could not be delivered (member session unavailable); the rework body was not sent.`, misses);
				} else if (!refreshed) {
					this.dropDelivery(outcome, `Rework for task ${outcome.id} was not registered: ledger read failed (body was delivered).`, misses);
				} else {
					this.mayDeliver(outcome, { sent: true }, misses);
					if ((outcome.kind === "R3" || outcome.kind === "R4") && !misses.ids.has(outcome.id)) {
						const model = resolveMemberModelConfig(target, this.host.config, this.host.defaultModel, this.host.team).model;
						const usageNow = this.host.usageOf(target.name);
						this.host.usageTracker.reopenTask(
							outcome.id,
							{
								member: target.name,
								generation: outcome.plan.pending.generation,
								role: target.role,
								department: target.department ?? "",
								...(model ? { model } : {}),
								worktree: Boolean(outcome.plan.wt),
								startedAt: outcome.plan.pending.metricBaseline?.startedAt ?? Date.now(),
							},
							usageNow,
						);
						if (!this.host.isWriteTask(target.name)) {
							this.ensureActiveUsageBuckets(target.name, outcome.plan.pending.generation, usageNow);
						}
					}
				}
			}
		}

		this.host.noteAwaitingReply(from, target.name);
		this.host.onChange();

		if (misses.reasons.length > 0 && misses.ids.has(outcome.id)) {
			return { ok: false, status: "error", message: [...new Set(misses.reasons)].join("; ") };
		}

		// R5 原地追加根本不进基础事务（锁忙绝不能拦住这一轮 steer，见 ReworkKind 表）：投递成功后
		// 再单独补一次「只写 lastReworkText」的单事务；若本次基础事务已经把 `lastReworkText` 落盘
		// （`persistedReworkText`），不再重复无重试补写，避免锁忙误报「暂未落盘」。
		let persistNote = "";
		if (outcome.kind === "R5" && !outcome.plan.appendOnly && !(persistedReworkText && mutation?.applied)) {
			const persisted = this.persistAcceptedReworkText(
				taskId,
				target.name,
				persistBase?.lastReworkText,
				cleanText,
				persistRound,
				persistBase ? reworkOwnerOf(persistBase) : undefined,
			);
			persistNote = describeAcceptedReworkPersist(persisted, outcome.delivery === "defer");
		}

		this.host.emitViz({
			kind: "message",
			from,
			fromLabel,
			to: target.name,
			toLabel: target.codename,
			messageKind: "talk",
			taskId,
			summary: cleanText,
		});
		// 回执必须是账本上的真实状态：隔离返工接在别人队尾时是 `queued`，不能对派活人谎报「已 active」。
		const finalState = authoritative.get(taskId)?.state;
		const stateNote = finalState === "queued" ? " (queued; it switches back to the worktree automatically once the member's current task finishes)" : "";
		return {
			ok: true,
			taskId,
			target: target.name,
			codename: target.codename,
			...(finalState ? { state: finalState } : {}),
			message: `Sent task ${taskId} back to ${target.codename}(${target.name}) for rework${stateNote}. ${persistNote}`,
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
		if (rec.assigner === from || (from === "boss" && explicit)) return true;
		return Boolean(
			rec.assignerDepartment && actingSuperiorOfDepartment(this.host.team, rec.assignerDepartment) === from,
		);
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
			return `Failed to enqueue rework for task ${taskId}: ${error instanceof Error ? error.message : String(error)}; the message was not sent.`;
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
		const suffix = state.sent ? "body was delivered but rework was not registered; follow the latest instructions." : "rework body was not sent.";
		if (pending.cancellation.signal.aborted) return `Task ${taskId} was cancelled; ${suffix}`;
		// 登记身份：这条 talk 的登记对象必须还是内存里那一条。`owner` 只在「本条要入队/挂并发」的路径上要求，
		// `join`/`steer` 用的本来就是那一轮活 pending，`plan.pending` 是这一轮新造的对象，身份不同是正常的。
		const registered = this.host.pending.get(taskId) as PendingWithDir | undefined;
		if (state.owner && registered !== undefined && registered !== pending) {
			return `Rework registration for task ${taskId} was taken over by another talk; ${suffix}`;
		}
		// 权威行只认盘上这份快照：`reloadAssignedTasks()` 读盘失败会沿用内存旧快照，那样「行还在、归属没变」
		// 可能是假的，正文会发给盘上已结单/已改派的工单。快照由调用方整批读一次，读失败已统一 fail closed。
		const rec = ledger.get(taskId);
		if (!rec) return `Task ${taskId} is already settled (no longer on the ledger); ${suffix}`;
		// 归属也算账本：被改派/换了派活人的行，旧指令一律不能送到原成员手里。
		if (rec.target !== pending.target || rec.assigner !== (pending.assigner ?? "boss")) {
			return `Ownership of task ${taskId} changed (reassigned); ${suffix}`;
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
			return `ledger read failed (${(error as Error).message}); cannot confirm ownership`;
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
		if (!row) return "the task is no longer on the ledger (possibly settled by another front-end)";
		if (row.target !== pending.target) return `ownership changed (reassigned to ${row.target})`;
		if (row.assigner !== (pending.assigner ?? "boss")) return "assigner changed (reassigned)";
		if (typeof row.generation === "number" && typeof pending.generation === "number" && row.generation !== pending.generation) {
			return `member generation changed (ledger ${row.generation}, this run ${pending.generation})`;
		}
		if (!states.includes(row.state)) return `ledger state is ${row.state}; this run no longer belongs to this dispatch`;
		const runStarted = row.run?.started?.at;
		if (startedAt !== undefined) {
			if (this.host.options.sessionId && row.run?.sessionId && row.run.sessionId !== this.host.options.sessionId) {
				return `the task was taken over by another front-end session (${row.run.sessionId})`;
			}
			if (runStarted !== undefined && runStarted !== startedAt) {
				return "the run snapshot was replaced by a turn outside this run";
			}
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
		if (this.host.pending.get(taskId) === plan.pending) {
			this.host.pending.delete(taskId);
			this.host.concurrentTasks.delete(taskId);
			plan.pending.cancellation.abort();
		}
		// 仅当本实例对该 taskId 已无任何在途/排队 pending 时才释放无 sessionId 认领，
		// 避免 R5 join 失败或并发落败方误清同实例另一条活回合的 worktreeClaim。
		if (plan.wt && !this.host.options.sessionId && !this.host.pending.has(taskId)) {
			try {
				this.mutateAssignedTasks((tasks, markDirty) => {
					const rec = tasks.get(taskId);
					if (!rec || rec.run || rec.worktreeClaim?.ownerInstanceId !== this.host.instanceId) return;
					clearTaskRun(rec);
					markDirty();
				});
			} catch {
				// 落空释放失败不影响主路径，后续恢复或停机会按 ownerInstanceId 补清。
			}
		}
	}

	getTaskText(options: { taskId?: string; section?: "all" | "plan" | "assigned" } = {}): string {
		this.host.reload();
		// 读坏 ≠ 空账本：先回一条可辨认的读错，而不是在空/旧内存快照上回答「找不到任务」。
		const ledgerFault = this.host.taskStore.readFault;
		if (ledgerFault) {
			// 底层账本报错文案可能仍是中文：统一在英文前缀之后复述原因，入口据此标 isError。
			return ledgerFault.message.startsWith(TASK_LEDGER_UNREADABLE_PREFIX)
				? ledgerFault.message
				: `${TASK_LEDGER_UNREADABLE_PREFIX}: ${ledgerFault.message}`;
		}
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
				return goal?.trim() ? `[GOAL]\n${goal.trim()}` : "No task goal has been set.";
			}
			const rec = this.host.assignedTasks.get(cleanId);
			if (rec) {
				const wt = rec.worktreeBranch ? `\nworktree: ${rec.worktreeBranch}` : "";
				const titleLine = rec.title ? `\nTitle: ${rec.title}` : "";
				const parentLine = rec.parentTaskId ? `\nParent task: ${rec.parentTaskId}` : "";
				const planBlock = rec.plan && rec.plan.steps.length > 0
					? (() => {
							const counts = planCounts(rec.plan);
							const age = formatDuration(Math.max(0, now - rec.plan.updatedAt));
							return `\n\n[PLAN ${counts.done}/${counts.total} · updated ${age} ago]\n${renderPlanTreeLines(rec.plan).join("\n")}`;
						})()
					: "";
				const reworkBlock = rec.lastReworkText ? `\n\n[${REWORK_SECTION_MARKER}]\n${rec.lastReworkText}` : "";
				const last = rec.lastReportText ? `\n\n[LAST REPORT]\n${rec.lastReportText}` : "";
				const ownerLabel = rec.target === "boss" ? "boss" : this.host.codenameOf(rec.target);
				return `[TASK ${rec.taskId}]${titleLine}\nStatus: ${rec.state}\nOwner: ${ownerLabel}\nAssigner: ${rec.assignerLabel}${parentLine}${wt}\nReport: ${rec.reportPath}\n\n${rec.text}${reworkBlock}${planBlock}${last}`;
			}
			const pending = this.host.pending.get(cleanId);
			if (pending) {
				return `[TASK ${cleanId}]\nStatus: active\nOwner: ${this.host.codenameOf(pending.target)}\nAssigner: ${pending.sender}\n\n${pending.text}`;
			}
			return `${TASK_NOT_FOUND_PREFIX}${cleanId}`;
		}

		const allRecords = [...this.host.assignedTasks.values()];
		const bossRecords = allRecords.filter((rec) => rec.target === "boss");
		const visibleBossMemberNames = new Set(bossVisibleMembers(this.host.team).allVisible.map((m) => m.name));
		const bossActingMembers = Object.values(this.host.team.members).filter(
			(m) => m.role !== "boss" && !visibleBossMemberNames.has(m.name) && actingSuperiorOfMember(this.host.team, m) === "boss",
		);
		for (const m of bossActingMembers) visibleBossMemberNames.add(m.name);
		const isBossActingOnTask = (rec: AssignedTaskRecord): boolean => {
			const assignerDept = rec.assignerDepartment?.trim();
			if (assignerDept && actingSuperiorOfDepartment(this.host.team, assignerDept) === "boss") return true;
			const targetDept = this.host.team.members[rec.target]?.department?.trim();
			if (targetDept && actingSuperiorOfDepartment(this.host.team, targetDept) === "boss") return true;
			return false;
		};
		// boss 概览仅展示两级可见成员的工单与状态（以及 boss 亲自派出或因多级空缺由 boss 代理兜底的工单），第三级底层执行细节保持透明；
		// 显式按 taskId 查询（上方分支）不受限制，保障 boss 验收合并任意 worktree。
		const memberRecords = allRecords.filter(
			(rec) => rec.target !== "boss" && (visibleBossMemberNames.has(rec.target) || rec.assigner === "boss" || isBossActingOnTask(rec)),
		);
		const visiblePlanRecords = allRecords.filter(
			(rec) => rec.target === "boss" || visibleBossMemberNames.has(rec.target) || rec.assigner === "boss" || isBossActingOnTask(rec),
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
					parts.push(`[GOAL]\n${rawGoal}\n\n[ACTIVE PLANS]\nNo active plans registered.`);
				} else {
					parts.push("[ACTIVE PLANS]\nNo active plans registered.");
				}
			} else {
				const planBlocks = [`[ACTIVE PLANS ${withPlan.length}]`];
				for (const rec of withPlan) {
					const ownerLabel = rec.target === "boss" ? "boss" : `${this.host.codenameOf(rec.target)}(${rec.target})`;
					const age = formatDuration(Math.max(0, now - rec.plan!.updatedAt));
					const goal = extractTaskGoal(rec.text).replace(/\s+/g, " ").trim();
					const shortGoal = clipText(goal, 80);
					planBlocks.push(`- ${ownerLabel} · ${rec.taskId} (updated ${age} ago) · ${shortGoal}`);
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
			const members = [...bossVisibleMembers(this.host.team).allVisible, ...bossActingMembers];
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
					const dept = member.department?.trim() || "direct";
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
				parts.push("[ASSIGNED TASKS]\nNo unclosed member tasks.");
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
				parts.push('Team-wide plan tree: get_task({ section: "plan" })');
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
		if (this.finishingTasks.has(cleanId)) {
			return { ok: false, message: `Task ${cleanId} is being settled; wait and do not call again.` };
		}
		this.finishingTasks.add(cleanId);
		try {
			return await this.finishTaskLocked(actor, cleanId, options);
		} finally {
			this.finishingTasks.delete(cleanId);
		}
	}

	/**
	 * 批量结单多条任务：按「子单优先于父单 / 成员单优先于 boss 根单」拓扑排序后逐条调用 `finishTask`，
	 * 允许模型在单次调用里把多条子单连同父单/根单一次收口；单条失败不阻断其余任务，逐项回报成败。
	 */
	async finishTasks(
		actor: string,
		taskIds: readonly string[],
		options: { outcome?: "done" | "cancelled"; summary?: string } = {},
	): Promise<BatchFinishTaskResult> {
		const outcome: "done" | "cancelled" = options.outcome === "cancelled" ? "cancelled" : "done";
		const unique: string[] = [];
		const seen = new Set<string>();
		for (const raw of taskIds) {
			const clean = String(raw ?? "").trim();
			if (!clean || seen.has(clean)) continue;
			seen.add(clean);
			unique.push(clean);
		}
		if (unique.length === 0) {
			return {
				ok: false,
				outcome,
				results: [],
				succeeded: 0,
				failed: 0,
				message: "finish_task requires at least one valid taskId.",
			};
		}

		this.host.reload();
		const ordered = this.orderBatchFinishIds(unique);
		const results: BatchFinishTaskItem[] = [];
		let succeeded = 0;
		let failed = 0;
		for (const id of ordered) {
			const res = await this.finishTask(actor, id, options);
			if (res.ok) {
				succeeded += 1;
				results.push({
					taskId: res.taskId,
					ok: true,
					target: res.target,
					codename: res.codename,
					...(res.reportPath ? { reportPath: res.reportPath } : {}),
					message: res.message,
				});
			} else {
				failed += 1;
				results.push({
					taskId: id,
					ok: false,
					message: res.message,
				});
			}
		}

		const actionLabel = outcome === "cancelled" ? "cancelled" : "settled";
		const header =
			failed === 0
				? `${succeeded} task(s) ${actionLabel} in batch:`
				: succeeded > 0
					? `Batch partially ${actionLabel} (succeeded ${succeeded} / failed ${failed}):`
					: `Batch ${actionLabel} failed (${failed} task(s) total):`;
		const lines = results.map((item) => {
			const mark = failed === 0 ? "-" : item.ok ? "✓" : "✗";
			const who = item.codename ? ` (${item.codename})` : "";
			return `${mark} ${item.taskId}${who}: ${item.message}`;
		});
		return {
			ok: failed === 0,
			outcome,
			results,
			succeeded,
			failed,
			message: `${header}\n${lines.join("\n")}`,
		};
	}

	/** 批量结单拓扑排序：子任务先于父任务/根任务、非 boss 成员任务先于 boss 根任务，同层保持调用顺序。 */
	private orderBatchFinishIds(ids: readonly string[]): string[] {
		if (ids.length <= 1) return [...ids];
		const idSet = new Set(ids);
		const indexOf = new Map(ids.map((id, idx) => [id, idx]));
		const dependents = new Map<string, Set<string>>();
		const inDegree = new Map<string, number>();
		for (const id of ids) {
			dependents.set(id, new Set());
			inDegree.set(id, 0);
		}
		const addEdge = (before: string, after: string): void => {
			if (before === after || !idSet.has(before) || !idSet.has(after)) return;
			const next = dependents.get(before)!;
			if (next.has(after)) return;
			next.add(after);
			inDegree.set(after, (inDegree.get(after) ?? 0) + 1);
		};
		const bossRoots = ids.filter((id) => this.host.assignedTasks.get(id)?.target === "boss");
		for (const id of ids) {
			const rec = this.host.assignedTasks.get(id);
			if (!rec) continue;
			if (rec.parentTaskId) addEdge(id, rec.parentTaskId);
			if (rec.rootTaskId) addEdge(id, rec.rootTaskId);
			if (rec.target !== "boss") {
				for (const rootId of bossRoots) addEdge(id, rootId);
			}
		}
		const ready = ids.filter((id) => (inDegree.get(id) ?? 0) === 0);
		const ordered: string[] = [];
		const emitted = new Set<string>();
		while (ready.length > 0) {
			ready.sort((a, b) => (indexOf.get(a) ?? 0) - (indexOf.get(b) ?? 0));
			const current = ready.shift()!;
			ordered.push(current);
			emitted.add(current);
			for (const next of dependents.get(current) ?? []) {
				const rem = (inDegree.get(next) ?? 1) - 1;
				inDegree.set(next, rem);
				if (rem === 0) ready.push(next);
			}
		}
		for (const id of ids) {
			if (!emitted.has(id)) ordered.push(id);
		}
		return ordered;
	}

	private async finishTaskLocked(
		actor: string,
		cleanId: string,
		options: { outcome?: "done" | "cancelled"; summary?: string } = {},
	): Promise<FinishTaskResult> {
		const record = this.host.assignedTasks.get(cleanId);
		const pendingJob = this.host.pending.get(cleanId);
		if (!record && !pendingJob) {
			return { ok: false, message: `No in-flight or pending-review task ${cleanId} (it may be settled already or the id is wrong)` };
		}
		const target = record?.target ?? pendingJob!.target;
		const assigner = record?.assigner ?? pendingJob?.assigner ?? "boss";
		const assignerDepartment = record?.assignerDepartment ?? pendingJob?.assignerDepartment;
		const verdict = authorize(this.host.team, { from: actor, action: "finish_task", assigner, assignerDepartment });
		if (!verdict.ok) return { ok: false, message: verdict.reason ?? "finish_task refused" };

		// 关闸（进程退出中）：TaskStore 的 closing 分支只改内存不落盘，若照常走两阶段结单，
		// 对外会回「已结单/已持久化」，而盘上任务仍在、重开后会复活，报告/历史也会与账本撕开。
		// 退出期不结单：磁盘原样不动，如实回一个「未落盘」的非成功回执，重启后任务仍在、重新结单即可。
		if (this.host.closing) {
			return {
				ok: false,
				message: `Settlement skipped: steward is shutting down, so the task ledger was not written (disk untouched; report/history not persisted either); the task still exists after restart — settle it again then.`,
			};
		}

		const outcome = options.outcome === "cancelled" ? "cancelled" : "done";
		const checkOpenDescendants = (allOpen: ReadonlyMap<string, AssignedTaskRecord>, liveTarget: string): string | undefined => {
			if (outcome !== "done") return undefined;
			if (liveTarget === "boss" && Object.keys(this.host.team.members).length === 0 && this.host.pendingApproval()) {
				return "The initial hiring request is still awaiting user approval; the root task cannot be settled yet.";
			}
			const openBossRoots = [...allOpen.values()].filter((r) => r.target === "boss");
			const soleBossRoot = liveTarget === "boss" && openBossRoots.length === 1;
			// 中间层工单若已被取消或提前结单（移出 tasks.json 进入 task-history.jsonl），
			// 仅查 allOpen 会导致父链在中间断裂、放跑仍在途的孙单；按需懒加载历史父链兜住多层任务树。
			let historyParentById: Map<string, string> | undefined;
			// 历史读失败不能静默退化为「只查活账本」：父链在历史里的在途孙单会被漏判成非后代，
			// finish_task 随后 fail-open 放行（实测历史文件被目录占位时孙单仍 active 却返回 ok:true）。
			let historyReadError: unknown;
			const lookupParentId = (id: string): string | undefined => {
				const openParent = allOpen.get(id)?.parentTaskId?.trim();
				if (openParent) return openParent;
				if (allOpen.has(id)) return undefined;
				if (!historyParentById) {
					historyParentById = new Map();
					try {
						for (const h of readTaskHistoryAll(this.host.paths)) {
							const p = h.parentTaskId?.trim();
							if (p) historyParentById.set(h.taskId, p);
						}
					} catch (error) {
						historyReadError = error;
						return undefined;
					}
				}
				return historyParentById.get(id);
			};
			const isDescendant = (rec: AssignedTaskRecord): boolean => {
				if (rec.taskId === cleanId || rec.target === "boss") return false;
				// 兄弟部长 AB-BA 互派场景（如 A 派单给 B，B 反向给 A 派复测单）：
				// 落在调用者自己身上的反向子单不得反过来卡死调用者结单，避免无解死锁。
				if (actor !== "boss" && rec.target === actor) return false;
				// rootTaskId 短路不限于 boss 根单：成员名下的根单同样可能挂着只带 rootTaskId 的旧账本孙单。
				if (rec.rootTaskId === cleanId) return true;
				let cursor = rec.parentTaskId?.trim();
				const seen = new Set<string>([rec.taskId]);
				while (cursor && !seen.has(cursor)) {
					if (cursor === cleanId) return true;
					seen.add(cursor);
					cursor = lookupParentId(cursor);
				}
				// 兼容无 rootTaskId/parentTaskId 的历史旧账本记录：仅在唯一 boss 根任务时兜底拦截非用户直派的旧单。
				// 注意 sayFocused 等用户直派工单落盘时 assigner 为 "boss"、assignerLabel 为 "你"（或 "用户"/"user"），不得误拦。
				const isUserDirect =
					rec.assigner === "user" ||
					rec.assignerLabel === "你" ||
					rec.assignerLabel === "用户" ||
					rec.assignerLabel === "user";
				if (soleBossRoot && !rec.rootTaskId && !rec.parentTaskId && !isUserDirect) {
					return true;
				}
				return false;
			};
			const openDescendants = [...allOpen.values()].filter(isDescendant);
			if (historyReadError) {
				const detail = historyReadError instanceof Error ? historyReadError.message : String(historyReadError);
				return `Cannot read task history (${this.host.paths.taskHistory}: ${detail}); settlement is blocked to avoid losing in-flight child tasks — fix the file and retry.`;
			}
			if (openDescendants.length === 0) return undefined;
			const describe = (r: AssignedTaskRecord): string => {
				const m = this.host.team.members[r.target];
				const dept = m?.department?.trim() || r.assignerDepartment?.trim() || "direct";
				const owner = r.target === "boss" ? "boss" : this.host.codenameOf(r.target);
				const assignerLabel = r.assignerLabel === "用户" ? "user" : r.assignerLabel === "你" ? "you" : r.assignerLabel;
				return `${r.taskId}[${r.state} · ${dept} · ${owner} ← ${assignerLabel}]`;
			};
			if (liveTarget === "boss") {
				return `This root task still has ${openDescendants.length} unsettled member task(s) (${openDescendants.map(describe).join(", ")}); accept or cancel the child tasks first (use get_task with a taskId for details, or contact the owning department head to close them out).`;
			}
			return `Task ${cleanId} still has ${openDescendants.length} unsettled child task(s) (${openDescendants.map(describe).join(", ")}); accept or cancel them before marking this one done (pass outcome: "cancelled" to void it).`;
		};
		const preCheckBlock = checkOpenDescendants(this.host.assignedTasks, target);
		if (preCheckBlock) return { ok: false, message: preCheckBlock };

		const codename = target === "boss" ? "boss" : this.host.codenameOf(target);
		const actorLabel = actor === "boss" ? "boss" : this.host.codenameOf(actor);
		const reportPath = record?.reportPath ?? reportFile(this.host.paths, cleanId);
		// 阶段 1 快照：Phase 2 锁内复核必须确认「这行还是启动结单时那一行」。
		// 5s 中止窗口里另一前台可能已 `rework_task` 重激活（state/run/返工正文变）或收到新报告；
		// 只查行在不在会把刚重激活的行当成旧行删掉（双前台 A 结单 / B 打回丢返工）。
		const finishSnapshot = record ? finishRowFingerprint(record) : undefined;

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
					message: `Cannot cancel task ${cleanId}: it is running in another live front-end session and cannot be aborted across processes; cancel it from that session or use /steward stop.`,
				};
			}
		}

		const isConcurrent = this.host.concurrentTasks.has(cleanId);
		const runningThisTask = Boolean(
			pendingJob &&
				!isConcurrent &&
				(this.host.tracker.get(target)?.taskId === cleanId || this.host.worktrees.writers.get(cleanId) === target),
		);
		const memberState = this.host.tracker.get(target)?.state;
		const hasNextQueued = Boolean(pendingJob && [...this.host.pending.values()].some((p) => p !== pendingJob && p.target === target));
		const needsAbort = Boolean(
			pendingJob &&
				(outcome === "cancelled" ||
					(runningThisTask && (memberState === "waiting" || (this.host.isWriteTask(target) && record?.reportedDone === true && hasNextQueued)))),
		);

		let abortedFinishedTurn = false;
		// 两阶段终结 · 阶段 1：若需中止在跑回合（最多 await 5 秒），必须在删除 tasks.json 活行**之前**完成，
		// 防止 await 期间崩溃导致工单从活账本蒸发且报告/历史/指标全丢。
		// 中止前先在状态锁内快检账本可写且该行仍在，避免账本忙/损坏或已被别台结单时误杀在跑回合。
		if (needsAbort && pendingJob) {
			let stillPresent = false;
			try {
				const probe = this.mutateAssignedTasks((tasks) => tasks.has(cleanId), { strict: true });
				stillPresent = probe.applied && probe.value === true;
			} catch (error) {
				return {
					ok: false,
					message: `Settlement failed: could not write the task ledger (${(error as Error).message}); retry later.`,
				};
			}
			if (!stillPresent) {
				this.host.reload();
				return {
					ok: false,
					message: `Settlement failed: task ${cleanId} was already settled or cancelled by another front-end (the row is gone from the ledger); no report, history or metrics were written — refresh and verify.`,
				};
			}
			const taskPromise = this.host.taskPromises.get(cleanId);
			pendingJob.settledByFinish = true;
			pendingJob.cancellation.abort();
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
			if (outcome === "cancelled" && this.host.tracker.get(target)?.taskId === cleanId) {
				this.host.tracker.finish(target, "cancelled");
			}
		}

		const metricGen = pendingJob?.generation ?? record?.generation ?? this.host.team.members[target]?.generation ?? 1;
		const finishedAt = Date.now();
		const wt = this.host.worktreeOf(cleanId);
		const hasUnsettledBucket = target !== "boss" && outcome === "done"
			? this.host.usageTracker.hasUnsettledBucket(target, metricGen, cleanId)
			: false;

		// 两阶段终结 · 阶段 2：在单次 `state.sqlite` 独占锁内复核权限与未结子单后原子删活行 + 落盘终版报告（renameSync）+ 补记指标，
		// 消除 Phase 1（最多 await 5s）与 Phase 2 之间的 TOCTOU 窗口及崩溃蒸发/覆写竞态。
		let removedRecord: AssignedTaskRecord | undefined;
		let rejectedReason: string | undefined;
		let finalReply = "";
		const rollbackPhase1Abort = (): void => {
			if (!pendingJob) return;
			pendingJob.settledByFinish = false;
			if (abortedFinishedTurn && this.host.pending.get(cleanId) === pendingJob) {
				this.host.pending.delete(cleanId);
				this.host.concurrentTasks.delete(cleanId);
			}
		};
		// 阶段 1 的 await 窗口（最多 5s）里可能刚好进入退出窗口：此时再改账本只会命中 TaskStore
		// 的 closing 内存分支，外部却拿到成功。先回滚阶段 1 的中止标记，再如实回「退出期未落盘」。
		if (this.host.closing) {
			rollbackPhase1Abort();
			return {
				ok: false,
				message: `Settlement skipped: steward is shutting down, so the task ledger was not written (disk untouched; report/history not persisted either); the task still exists after restart — settle it again then.`,
			};
		}
		try {
			const mutation = this.mutateAssignedTasks((tasks, markDirty) => {
				const live = tasks.get(cleanId);
				if (!live) return undefined;
				// 阶段 1→2 行身份复核：等待期被另一前台打回重激活/换轮/改写交付正文或返工正文时，
				// 本前台的删除依据已失效（参照 persistAcceptedReworkText 的「锁内按快照比对」写法）。
				if (finishSnapshot !== undefined && finishRowFingerprint(live) !== finishSnapshot) {
					rejectedReason = `Settlement re-check conflict: task ${cleanId} was sent back for rework / reactivated by another front-end, or received a new report, during the settlement window (state, run turn or body changed); no report, history or metrics were written — refresh and re-confirm.`;
					return undefined;
				}
				// 阶段 1→2 锁内二次复核权限与未结子单（防止 5s await 窗口内新派子单或换任导致的 TOCTOU）。
				const liveTeam = this.host.reload();
				const liveVerdict = authorize(liveTeam, {
					from: actor,
					action: "finish_task",
					assigner: live.assigner,
					assignerDepartment: live.assignerDepartment,
				});
				if (!liveVerdict.ok) {
					rejectedReason = liveVerdict.reason ?? "finish_task refused";
					return undefined;
				}
				const liveDescendantBlock = checkOpenDescendants(tasks, live.target);
				if (liveDescendantBlock) {
					rejectedReason = liveDescendantBlock;
					return undefined;
				}
				const snap: AssignedTaskRecord = { ...live };
				tasks.delete(cleanId);
				markDirty();
				return snap;
			}, {
				strict: true,
				afterWrite: (snap) => {
					if (!snap || this.host.closing) return;
					const replyStr = [snap.lastReportText, options.summary ? `[accept & settle · ${actorLabel}] ${options.summary}` : ""]
						.filter(Boolean)
						.join("\n\n");
					finalReply = replyStr;
					if (replyStr || !existsSync(reportPath)) {
						try {
							mkdirSync(this.host.paths.reports, { recursive: true });
							const body = renderReport({
								taskId: cleanId,
								member: target,
								task: snap.text ?? pendingJob?.text ?? "",
								reply: replyStr || (outcome === "cancelled" ? "The task was cancelled by the assigner." : "The task was accepted and settled by the assigner."),
								delivery: snap.reportedDone === true ? snap.lastReportText?.trim() || undefined : undefined,
								error: outcome === "cancelled" ? "cancelled by assigner" : undefined,
								startedAt: snap.createdAt ?? pendingJob?.acceptedAt ?? finishedAt,
								finishedAt,
								sessionFile: target === "boss" ? "boss" : (this.host.pool.sessionOf(target) ?? sessionFile(this.host.paths, target)),
								selfEdits: this.host.planState.selfEditCount,
								planMarkdown: renderPlanMarkdownSection(snap.plan),
								outcome: {
									status: outcome === "cancelled" ? "failed" : "done",
									text: replyStr,
									...(outcome === "cancelled" ? { error: "cancelled" } : {}),
								},
							});
							const tmp = `${reportPath}.${process.pid}.tmp`;
							writeFileSync(tmp, body, "utf8");
							renameSync(tmp, reportPath);
						} catch {
							// 报告落盘失败不阻断结单；失败路径（报告路径被目录占位/rename 失败）必须清掉半成品 tmp，
							// 否则重试成功前会在 reports/ 里留一个无主 *.tmp。
							cleanupReportTmp(reportPath);
						}
					}
					if (target !== "boss" && outcome === "done" && (snap.metricStatus !== "done" || hasUnsettledBucket)) {
						try {
							const baseline = pendingJob?.metricBaseline;
							const member = this.host.team.members[target];
							const settled = this.host.usageTracker.consumeTask(target, metricGen, cleanId, this.host.usageOf(target), finishedAt);
							const skipEmptyDuplicate = snap.metricStatus === "done" && settled && settled.usage.total === 0 && settled.cost === 0;
							if (!skipEmptyDuplicate) {
								const startedAt =
									settled?.meta.startedAt ??
									baseline?.startedAt ??
									pendingJob?.started?.at ??
									snap.run?.started?.at ??
									snap.createdAt ??
									pendingJob?.acceptedAt ??
									finishedAt;
								const role: Role = settled?.meta.role ?? baseline?.memberRole ?? member?.role ?? "worker";
								const department = settled?.meta.department ?? baseline?.memberDepartment ?? member?.department ?? snap.assignerDepartment ?? "";
								const model =
									settled?.meta.model ??
									baseline?.memberModel ??
									(member ? resolveMemberModelConfig(member, this.host.config, this.host.defaultModel, this.host.team).model : undefined);
								let usage = { ...ZERO_USAGE };
								let cost = 0;
								if (snap.metricStatus === undefined || hasUnsettledBucket) {
									if (settled) {
										usage = settled.usage;
										cost = settled.cost;
									} else if (baseline !== undefined && snap.metricStatus === undefined) {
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
									durationMs: settled?.durationMs ?? Math.max(0, finishedAt - startedAt),
									usage,
									cost,
									worktree: settled?.meta.worktree ?? baseline?.worktree ?? Boolean(snap.worktreeBranch || wt),
									retries: 0,
									...(model ? { model } : {}),
									...(snap.title ? { title: snap.title } : {}),
									...(snap.parentTaskId ? { parentTaskId: snap.parentTaskId } : {}),
									...(snap.rootTaskId ? { rootTaskId: snap.rootTaskId } : {}),
								});
							}
						} catch {
							// 指标落盘失败不阻断结单。
						}
					}
				},
			});
			removedRecord = mutation.applied ? mutation.value : undefined;
		} catch (error) {
			rollbackPhase1Abort();
			return {
				ok: false,
				message: `Settlement failed: could not write the task ledger (${(error as Error).message}); retry later.`,
			};
		}
		if (rejectedReason !== undefined) {
			rollbackPhase1Abort();
			return { ok: false, message: rejectedReason };
		}
		if (!removedRecord) {
			// 锁内没删到这一行：这张单已被另一个前台结单/取消（或已不在盘上账本里）。一律不做任何
			// 副作用，并把本地视图同步回盘上真相，让调用方明确知道这次结单没有生效。
			rollbackPhase1Abort();
			this.host.reload();
			return {
				ok: false,
				message: `Settlement failed: task ${cleanId} was already settled or cancelled by another front-end (the row is gone from the ledger); no report, history or metrics were written — refresh and verify.`,
			};
		}

		const finalRec = removedRecord;
		if (finalRec.assignerDepartment) {
			try {
				removeHandoverByTaskId(this.host.paths, finalRec.assignerDepartment, cleanId);
			} catch {
				// 交接簿陈旧条目清理失败不阻断已生效的结单。
			}
		}
		if (!finalReply) {
			finalReply = [finalRec.lastReportText, options.summary ? `[accept & settle · ${actorLabel}] ${options.summary}` : ""]
				.filter(Boolean)
				.join("\n\n");
		}
		this.host.concurrentTasks.delete(cleanId);
		if (pendingJob) {
			pendingJob.settledByFinish = true;
			if (this.host.pending.get(cleanId) === pendingJob) this.host.pending.delete(cleanId);
		}
		if (outcome === "cancelled" && target !== "boss") {
			this.host.usageTracker.cancelTask(target, metricGen, cleanId, this.host.usageOf(target));
		}
		// 显式结单（验收 done / 取消 cancelled）都要结算关注该工单的屏障，同时唤醒处于 mode="any" 等待的派活人：
		// 屏障登记的是工单号，结单后回执不会再由成员回合送达，只能在这里收口。
		// 放在上面两条分支之外，是因为暂停或跨会话时工单已不在 pending（pendingJob === undefined）。
		const kind = outcome === "cancelled" ? "cancelled" : "done";
		this.notifyWaitersTaskEnded([{ taskId: cleanId, target, assigner }], {
			kind,
			reason: outcome === "cancelled" ? `cancelled by ${actorLabel}` : `settled by ${actorLabel}`,
			skipOwners: new Set([actor]),
		});

		if (!this.host.closing) {
			try {
				const createdAt = finalRec.createdAt ?? pendingJob?.acceptedAt ?? finishedAt;
				const assignerLabel =
					assigner === "boss"
						? "boss"
						: assigner === "user"
							? "用户"
							: this.host.team.members[assigner]
								? this.host.codenameOf(assigner)
								: finalRec.assignerLabel || assigner;
				const worktreeBranch = finalRec.worktreeBranch ?? wt?.branch;
				const summaryText = options.summary?.trim() || finalRec.lastReportText?.trim() || undefined;
				appendTaskHistory(this.host.paths, {
					version: 1,
					taskId: cleanId,
					assigner,
					assignerLabel,
					target,
					targetLabel: codename,
					department: this.host.team.members[target]?.department ?? finalRec.assignerDepartment ?? "",
					...(finalRec.title ? { title: finalRec.title } : {}),
					...(finalRec.parentTaskId ? { parentTaskId: finalRec.parentTaskId } : {}),
					...(finalRec.rootTaskId ? { rootTaskId: finalRec.rootTaskId } : {}),
					text: finalRec.text ?? pendingJob?.text ?? "",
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
						taskText: finalRec.text ?? pendingJob?.text ?? "",
						reply: finalReply,
						reportFileName: basename(reportPath),
						worktreeBranch: finalRec.worktreeBranch,
					}),
				);
			} catch {
				// 共享事实写入失败不阻断结单。
			}
		}

		const summaryNote = options.summary ? `: ${options.summary}` : "";
		const actionLabel = outcome === "cancelled" ? "cancelled" : "settled";
		if (target === "boss") {
			const remainingBoss = this.assignedTasksOf("boss");
			const nextBoss = remainingBoss.find((r) => r.state === "active") ?? remainingBoss[0];
			this.host.planState.task = nextBoss ? extractTaskGoal(nextBoss.text) : undefined;
			if (remainingBoss.length === 0) {
				this.host.planState.finished = true;
			}
			// 全部根单与子单均已结清收工时，自动跑一次严格保守的安全清理（只清无效 worktree 与真祖先已合入分支），
			// 并把清理结果及仍保留的未合入 worktree/临时分支直接汇报给 boss，避免收工后忘记收尾。
			let cleanupNote = "";
			if (remainingBoss.length === 0 && this.host.assignedTasks.size === 0) {
				try {
					const pruned = this.host.pruneWorktrees({ pruneOrphanBranches: true });
					const notes: string[] = [];
					if (pruned.prunedIds.length > 0 || pruned.prunedBranches.length > 0) {
						const cleaned: string[] = [];
						if (pruned.prunedIds.length > 0) cleaned.push(`${pruned.prunedIds.length} invalid worktree(s)`);
						if (pruned.prunedBranches.length > 0) cleaned.push(`${pruned.prunedBranches.length} merged temporary branch(es)`);
						notes.push(`Auto-cleaned ${cleaned.join(", ")}`);
					}
					const orphanBranches = pruned.keptOrphanBranches ?? [];
					if (pruned.kept.length > 0 || orphanBranches.length > 0) {
						const remain: string[] = [];
						if (pruned.kept.length > 0) {
							const ids = pruned.kept.slice(0, 5).map((item) => item.taskId).join(", ");
							remain.push(`${pruned.kept.length} worktree(s) (${ids}${pruned.kept.length > 5 ? "…" : ""})`);
						}
						if (orphanBranches.length > 0) {
							const squashedCount = orphanBranches.filter((item) => item.squashed).length;
							const sqHint = squashedCount > 0 ? `, of which ${squashedCount} with net changes were squash-merged; pass includeSquashed: true to clean` : "";
							remain.push(`${orphanBranches.length} orphan temporary branch(es)${sqHint}`);
						}
						notes.push(`Still not cleaned: ${remain.join("; ")} (handle them with worktree list/merge/drop/prune)`);
					}
					if (notes.length > 0) cleanupNote = `\n${notes.join("; ")}.`;
				} catch {
					// 自动收尾清理失败不影响根任务结单。
				}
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
				summary: `Root task ${actionLabel}${summaryNote}`,
			});
			this.host.onChange();
			return {
				ok: true,
				taskId: cleanId,
				target: "boss",
				codename: "boss",
				outcome,
				reportPath,
				message: `Root task ${cleanId} ${actionLabel} (report: ${reportPath}). ${cleanupNote}`,
			};
		}

		const remainingForTarget = this.assignedTasksOf(target);
		this.host.refreshMemberPlanStatus(target);
		// 仅取消作废（cancelled）需要立刻强重锚打断旧目标；常规验收结单（done）属于纯收敛，
		// 走不强重锚同步，避免在成员刚交卷收尾的最后一轮击穿 50k~96k 前缀缓存。
		await this.host.syncMemberContext(target, outcome === "cancelled");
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
			summary: `${actionLabel} (moved out of the task directory)${summaryNote}`,
		});

		const memberTracker = this.host.tracker.get(target);
		const memberStatus = memberTracker?.state ?? "idle";
		const runningFinishedTask = memberTracker?.taskId === cleanId;
		const hasActiveRemaining = remainingForTarget.some((r) => r.state === "active");
		const hasQueuedOnlyOnFinishedTurn = runningFinishedTask && !hasActiveRemaining && remainingForTarget.length > 0;
		const notice = `[steward] Task ${cleanId} was ${actionLabel} by ${actorLabel}${summaryNote}. ${remainingForTarget.length === 0 ? "No tasks remain; you may stay idle." : `${remainingForTarget.length} task(s) of yours are still in flight (see the latest [TASKS] status block).`}`;
		if (this.host.team.members[target] && !this.host.stoppingMembers.has(target)) {
			// 常规验收结单（done）一律走静默 `pool.say` 只记历史不唤醒：成员已交卷，无需再拉起一轮空跑去回复“知道了”，
			// 也不会打断正在并发执行的下一条任务；仅取消作废（cancelled）且成员仍在运行/等待其它活跃任务时才 `pool.insert` 叫停纠偏。
			const shouldWake =
				outcome === "cancelled" &&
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
						? `\n[worktree] The task was cancelled but its isolated directory ${wt.path} (branch ${wt.branch || "none"}) still holds work (${validity.reason}); if you are sure nothing needs keeping, call worktree({ action: "drop", taskId: "${cleanId}", force: true }) to force a cleanup.`
						: `\n[worktree] The task was cancelled but its isolated directory ${wt.path} (branch ${wt.branch || "none"}) still holds work (${validity.reason}); if you are sure nothing needs keeping, report to boss for a forced drop.`
					: `\n[worktree] The isolated directory ${wt.path} (branch ${wt.branch || "none"}) is invalid (${validity.reason}); call worktree({ action: "drop", taskId: "${cleanId}" }) or worktree({ action: "prune" }) to clean it up.`;
			} else if (!validity.valid) {
				worktreeHint = `\n[worktree] The isolated directory ${wt.path} (branch ${wt.branch || "none"}) is invalid (${validity.reason}); call worktree({ action: "drop", taskId: "${cleanId}" }) or worktree({ action: "prune" }) to clean it up.`;
			} else if (actor === "boss") {
				worktreeHint = `\n[worktree] The isolated directory ${wt.path} (branch ${wt.branch || "none"}) has unmerged content (${validity.reason}); handle it with worktree({ action: "show" | "merge" | "drop", taskId: "${cleanId}" }) (pass force: true for a forced drop).`;
			} else {
				worktreeHint = `\n[worktree] The isolated directory ${wt.path} (branch ${wt.branch || "none"}) has unmerged content (${validity.reason}); report to boss for acceptance/merge, or let boss force a drop.`;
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
			message: `Task ${cleanId} of ${codename} ${actionLabel} (removed from their [TASKS] status block; report: ${reportPath}). ${worktreeHint}`,
		};
	}

	async updateTask(
		actor: string,
		taskIdRaw: string,
		patch: TaskPatchInput,
	): Promise<UpdateTaskResult> {
		if (this.host.closing) {
			// 关闭期是「只收尾、不落新账」：绝不能走 TaskStore.mutate(closing) 的回调+afterWrite，
			// 否则长转短会删掉旧账本仍在引用的正文，长转长会写出账本未提交的错配正文却假报成功。
			return { ok: false, status: "blocked", message: "Team is shutting down; update_task was refused (no new ledger writes during shutdown)." };
		}
		this.host.reload();
		const cleanId = taskIdRaw.trim();
		if (!cleanId) return { ok: false, status: "blocked", message: "update_task requires a non-empty taskId" };
		const hasAnyField =
			patch.title !== undefined ||
			patch.goal !== undefined ||
			patch.files !== undefined ||
			patch.context !== undefined ||
			patch.boundaries !== undefined ||
			patch.verify !== undefined;
		if (!hasAnyField) {
			return { ok: false, status: "blocked", message: "update_task needs at least one field to change (title / goal / files / context / boundaries / verify)" };
		}
		if (patch.goal !== undefined && !hasVisibleText(patch.goal)) {
			return { ok: false, status: "blocked", message: "update_task goal cannot be empty" };
		}

		this.reloadAssignedTasks();
		const record = this.host.assignedTasks.get(cleanId);
		if (!record) {
			return { ok: false, status: "blocked", message: `No unsettled task ${cleanId} (it may be settled already or the id is wrong)` };
		}
		const verdict = authorize(this.host.team, {
			from: actor,
			action: "update_task",
			assigner: record.assigner,
			assignerDepartment: record.assignerDepartment,
		});
		if (!verdict.ok) {
			return { ok: false, status: "blocked", message: verdict.reason ?? "update_task refused" };
		}
		if (record.target !== "boss" && this.host.isPaused) {
			return { ok: false, status: "blocked", message: "The team is paused; call resume before editing member tasks." };
		}

		// 锁内基于最新 `rec.text/rec.brief` 重算：锁外快照可能已被另一进程改写，
		// 拿旧快照拼正文再盲写会把对方刚写入的 context/files 抹掉（跨进程后写覆盖）。
		let prevState: TaskLifecycleState = record.state;
		let nextText = record.text;
		let nextFiles: string[] = [];
		let warnings: string[] = [];
		let bodyRollback: { path: string; previous: string | undefined } | undefined;
		let oldBodyPath: string | undefined;
		const restoreBody = (): void => {
			if (!bodyRollback) return;
			try {
				if (bodyRollback.previous === undefined) rmSync(bodyRollback.path, { force: true });
				else writeTextAtomic(bodyRollback.path, bodyRollback.previous);
			} catch (error) {
				this.host.onWarning(`更新任务正文失败，且回滚旧正文失败：${(error as Error).message}`);
			}
		};
		try {
			this.mutateAssignedTasks((tasks, markDirty) => {
				const rec = tasks.get(cleanId);
				if (!rec) throw new Error(`Task ${cleanId} no longer exists`);
				prevState = rec.state;
				const merged = mergeTaskBrief(rec.text, patch, rec.brief);
				nextText = merged.text;
				nextFiles = merged.files;
				warnings =
					rec.target !== "boss" && patch.files !== undefined
						? this.collectFileOverlapWarnings(rec.target, nextFiles)
						: [];
				if (patch.title !== undefined) {
					const nextTitle = normalizeTaskTitle(patch.title);
					if (nextTitle) rec.title = nextTitle;
					else delete rec.title;
				}
				rec.text = nextText;
				rec.brief = merged.brief;
				// `patch.files` 未传时正文里的 files 也可能来自对方刚写入的契约，
				// 这里只同步正文，绝不顺手改写（或删掉）`run.files`。
				if (rec.run && patch.files !== undefined) {
					if (nextFiles.length > 0) rec.run.files = nextFiles;
					else delete rec.run.files;
				}
				const taskFilePath = taskBodyFile(this.host.paths, cleanId);
				if (nextText.length > MEMBER_TASK_MAX_CHARS) {
					// 账本是权威：先把旧正文留在内存，再原子替换正文并记 rollback，账本写失败时
					// 在同一把锁内恢复，读者不会看到「新正文 + 旧账本」。
					const previous = existsSync(taskFilePath) ? readFileSync(taskFilePath, "utf8") : undefined;
					writeTextAtomic(taskFilePath, nextText);
					bodyRollback = { path: taskFilePath, previous };
					// 账本存绝对路径：成员在隔离 checkout 里也只有绝对路径能打开本团队的状态目录。
					rec.taskFile = taskFilePath;
				} else if (rec.taskFile) {
					delete rec.taskFile;
					// 旧正文等账本真正落盘后再删；账本失败时旧账本仍要能指向旧正文。
					oldBodyPath = taskFilePath;
				}
				markDirty();
			}, {
				strict: true,
				onFailure: restoreBody,
				afterWrite: () => {
					if (!oldBodyPath) return;
					try {
						unlinkSync(oldBodyPath);
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
							this.host.onWarning(`任务正文已改短，但旧正文清理失败：${(error as Error).message}`);
						}
					}
				},
			});
		} catch (error) {
			return { ok: false, status: "error", message: `Failed to update the task: ${(error as Error).message}` };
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
				summary: `Update root task: ${extractTaskGoal(nextText)}`,
			});
			this.host.onChange();
			return {
				ok: true,
				taskId: cleanId,
				target: "boss",
				codename: "boss",
				message: `Root task ${cleanId} updated (contract saved to the task ledger; [TASKS] refreshes next turn).`,
			};
		}

		const codename = this.host.codenameOf(record.target);
		// 待验收单的契约修订必须真把工单打回返工（成员才会看到可执行的 Current）；
		// `sendTalk` 也会拒（暂停/账本未落盘/会话不可用），那时不能对上级假报「已重激活」。
		// 契约已经落账本；[TASKS] 热推送与活动回合唤醒都只是尽力而为：
		// setContext 在没有 rack 时直接返回、吞掉 push 错误，insert 也可能等完整个空闲回合（默认 900s）。
		// 这里只后台发起，不让更新回执等它们，也不把「无人确认」说成「已同步」。
		let reactivateError: string | undefined;
		let reworkConfirmed = false;
		let reworkUnconfirmed = false;
		let reloadError: string | undefined;
		let settledState: TaskLifecycleState | undefined;
		if (prevState === "pending_review") {
			// 返工正文/状态可能已经落账，而 reworkTask 还卡在无确认的同步/唤醒上；边界只短期观察，
			// 超时或异常不能被当成「整个更新失败」，也不能据此再触发一次返工。
			const observation = await observeRework(
				this.reworkTask(
					actor,
					cleanId,
					`The contract of task ${cleanId} was updated; adjust per the latest [TASKS] status block, then resubmit for acceptance.`,
				),
			);
			if (observation.status === "settled") {
				try {
					this.reloadAssignedTasks(true);
					const readFault = this.host.taskStore.readFault;
					if (readFault) {
						reloadError = readFault.message;
					} else {
						settledState = this.host.assignedTasks.get(cleanId)?.state;
					}
				} catch (error) {
					// 账本读失败不影响已保存的契约：按未确认回报，但必须显式标记「重读失败」——
					// 只留一个缺席的 `state` 会让调用方把它误读成「状态正常」。
					reloadError = error instanceof Error ? error.message : String(error);
				}
				if (observation.result.ok && (settledState === "active" || settledState === "queued")) {
					reworkConfirmed = true;
				} else if (!observation.result.ok && settledState === "pending_review") {
					// 账本仍停在 pending_review：这是明确拒绝，不是投递异常。
					reactivateError = observation.result.message ?? "rework not activated";
					void this.host.syncMemberContext(record.target, true).catch(() => {});
				} else {
					// reworkTask 已报错但账本已变成 active/queued，或成功却未见状态：不硬判成功/失败。
					reworkUnconfirmed = true;
				}
			} else {
				reworkUnconfirmed = true;
			}
		} else {
			void this.host.syncMemberContext(record.target, true).catch(() => {});
			if (prevState === "active") {
				const targetMember = this.host.team.members[record.target];
				const streaming = targetMember && isSuperiorOf(this.host.team, actor, targetMember) ? "steer" : "followUp";
				// 状态块是否已推到活动会话无从确认（也没有确认回执），唤醒必须指向账本而不是未经确认的 [TASKS]。
				void this.host.pool
					.insert(
						record.target,
						`[from ${actorLabel}]\nThe contract of task ${cleanId} was updated on the ledger; call get_task({ taskId: "${cleanId}" }) to read the latest body, then proceed under the new contract.`,
						undefined,
						streaming,
					)
					.catch(() => {});
			}
		}
		const syncNote = prevState === "active"
			? `[TASKS] live sync and mid-turn wake-ups are best effort; if delivery is not confirmed, the member's next turn / reconnect or get_task({ taskId: "${cleanId}" }) will read the latest contract`
			: `[TASKS] live sync is best effort; if delivery is not confirmed, the member's next turn / reconnect or get_task({ taskId: "${cleanId}" }) will read the latest contract`;
		const confirmedState = settledState === "queued" ? "queued" : "active";
		this.host.emitViz({
			kind: "message",
			from: actor,
			fromLabel: actorLabel,
			to: record.target,
			toLabel: codename,
			messageKind: "assign",
			taskId: cleanId,
			summary: `Update task: ${extractTaskGoal(nextText)}`,
		});
		this.host.onChange();
		return {
			ok: true,
			taskId: cleanId,
			target: record.target,
			codename,
			state: prevState === "pending_review" ? settledState : prevState,
			...(reloadError ? { stateReloadFailed: true as const } : {}),
			...(reworkConfirmed ? { reactivated: true } : {}),
			...(warnings.length > 0 ? { warnings } : {}),
			message:
				prevState !== "pending_review"
					? `Task ${cleanId} of ${codename} updated (state: ${prevState}); the contract was saved to the task ledger, ${syncNote}, no need to call update_task again.`
					: reworkConfirmed
						? `Task ${cleanId} of ${codename} updated (state: ${confirmedState === "queued" ? "requeued as queued; it switches back to the worktree automatically once the member's current task finishes" : "reactivated as active"}); the contract was saved to the task ledger and the rework was confirmed.`
						: reworkUnconfirmed
							? reloadError
								? `Task ${cleanId} of ${codename} updated; the contract was saved but the ledger re-read failed (${reloadError}), so the current state is unknown — call get_task({ taskId: "${cleanId}" }) to verify, and do not trigger rework_task again.`
								: `Task ${cleanId} of ${codename} updated; the contract was saved but the rework result is unconfirmed — call get_task({ taskId: "${cleanId}" }) to verify, and do not trigger rework_task again.`
							: `Task ${cleanId} of ${codename} updated; the contract was saved to the task ledger but the rework was not activated (${reactivateError}); to continue, check the cause and call rework_task or reassign — no need to call update_task again.`,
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
				return { ok: false, message: `No unsettled task ${targetTaskId}` };
			}
			if (exact.target !== actor) {
				return { ok: false, message: `Task ${targetTaskId} is not yours, so you cannot write a plan for it` };
			}
		} else {
			const activeOwn = ownOpen.filter((rec) => rec.state === "active");
			const candidates = activeOwn.length > 0 ? activeOwn : ownOpen;
			if (candidates.length === 0) {
				return {
					ok: false,
					message:
						actor === "boss"
							? 'No active root task: call create_task({ target: "boss", goal: "..." }) to create one before making a plan.'
							: "You have no active task, so there is no need to call plan.",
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
						message: `You have ${candidates.length} parallel tasks (${candidates.map((r) => r.taskId).join(", ")}); pass taskId explicitly to plan.`,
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
				return { ok: false, reason: `Task ${resolvedId} is no longer in your unsettled task list` };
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
			return { ok: false, message: `plan could not be written to the task ledger (reason=${mutation.reason}); retry later.` };
		}
		if (!mutation.value.ok) {
			return { ok: false, message: mutation.value.reason ?? "plan update failed" };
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
				// 挂接/推导旧父单必须读全量历史：默认 200 条窗口会把合法旧父链误判成「找不到父任务」。
				cachedHistory = new Map(readTaskHistoryAll(this.host.paths).map((h) => [h.taskId, h]));
			}
			return cachedHistory.get(id);
		};

		let parentId: string | undefined;
		const rawExplicit = explicitParentId?.trim();
		if (rawExplicit) {
			if (rawExplicit === taskId) throw new Error("a task cannot be its own parent");
			const found = lookup(rawExplicit);
			if (!found) throw new Error(`Parent task not found: ${rawExplicit}`);
			if (assignerId !== "boss" && found.target !== assignerId) {
				throw new Error(`The given parent task ${rawExplicit} is not one of your tasks, so a child task cannot be attached to it`);
			}
			parentId = found.taskId;
		} else if (!isUserDirect) {
			const candidates = [...tasks.values()].filter(
				(rec) => rec.target === assignerId && (rec.state === "active" || rec.state === "queued"),
			);
			// 活跃优先于排队；只有唯一候选才允许静默挂载。多个候选无法判断真实意图，
			// 必须让调用方显式指定 parentTaskId，避免“静默选最新”把子单挂到错误父单。
			const activeCandidates = candidates.filter((rec) => rec.state === "active");
			const queuedCandidates = candidates.filter((rec) => rec.state === "queued");
			const pool = activeCandidates.length > 0 ? activeCandidates : queuedCandidates;
			if (pool.length > 1) {
				const stateLabel = activeCandidates.length > 0 ? "active" : "queued";
				throw new Error(
					`Found multiple ${stateLabel} parent tasks (${pool.map((rec) => rec.taskId).join(", ")}); parentTaskId must be specified explicitly to attach a child task.`,
				);
			}
			parentId = pool[0]?.taskId;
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
			readOnly?: boolean;
			files?: string[];
			brief?: TaskBrief;
		} = {},
	): Promise<TalkResult> {
		this.host.reload();
		if (!text.trim()) throw new Error("task body cannot be empty");
		if (opts.readOnly && opts.isolate) {
			throw new Error("create_task cannot set both readOnly: true and isolate: true (a read-only analysis task gets no isolated worktree; pick one).");
		}
		// 与展示正文同源落盘：局部更新只改这一个字段，不再反解正文。
		const storedBrief = toStoredBrief(opts.brief);
		const normTitle = normalizeTaskTitle(opts.title ?? opts.brief?.title);
		const explicitParentId = (opts.parentTaskId ?? opts.brief?.parentTaskId)?.trim() || undefined;
		const trimmedTarget = targetRaw.trim();
		const isSelfBoss = ["boss", "self", "me"].includes(trimmedTarget.toLowerCase());
		if (isSelfBoss) {
			if (opts.assigner && opts.assigner !== "boss") {
				throw new Error("Refused: tasks cannot be created for boss; use report to brief a superior");
			}
			const taskId = assertSafeName(opts.taskId ?? makeTaskId(), "task id");
			const reportPath = reportFile(this.host.paths, taskId);
			if (this.host.assignedTasks.has(taskId) || existsSync(reportPath)) {
				throw new Error(`Task ${taskId} already exists`);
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
				if (tasks.has(taskId)) throw new Error(`Task ${taskId} already exists`);
				tasks.set(taskId, {
					taskId,
					target: "boss",
					assigner: "user",
					assignerLabel: "user",
					...(normTitle ? { title: normTitle } : {}),
					rootTaskId: taskId,
					text,
					...(storedBrief ? { brief: storedBrief } : {}),
					...(opts.readOnly ? { readOnly: true } : {}),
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
				fromLabel: "you",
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
			throw new Error("The team is paused; call resume (or /steward resume) before dispatching tasks.");
		}
		const taskId = assertSafeName(opts.taskId ?? makeTaskId(), "task id");
		const reportPath = reportFile(this.host.paths, taskId);
		if (this.host.pending.has(taskId) || existsSync(reportPath) || (opts.taskId && this.host.worktreeOf(taskId))) {
			throw new Error(`Task ${taskId} already exists`);
		}
		const warnings = this.collectFileOverlapWarnings(target, opts.files);
		const isUserDirect = opts.sender === "user" && !opts.assigner;
		const fromId = isUserDirect ? "user" : (opts.assigner ?? "boss");
		const fromLabel = isUserDirect ? "you" : fromId === "boss" ? "boss" : this.host.codenameOf(fromId);
		const assignerMember = opts.assigner ? this.host.team.members[opts.assigner] : undefined;

		// 第一轮预检：只读盘上账本，不构造 pendingTask、不写任何东西。
		if (this.host.hasPausedTask(target)) throw new Error(`${target} still has a paused task; go back to the original Pi session and say "continue".`);
		const concurrentNonWrite = !this.host.isWriteTask(target) && this.host.taskQueues.has(target);
		const initialState: TaskLifecycleState = this.host.isWriteTask(target) && this.host.taskQueues.has(target) ? "queued" : "active";
		const pendingTask = this.newPendingTask(target, text, opts.assigner, opts.sender, opts.isolate, opts.files, opts.readOnly);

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
						...(rec.run.readOnly || rec.readOnly ? { readOnly: true } : {}),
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
				if (activeRuns.some((task) => task.taskId === taskId)) throw new Error(`Task ${taskId} already exists`);
				if (this.host.hasPausedTask(pendingTask.target, activeRuns)) {
					throw new Error(`${pendingTask.target} still has a paused task; go back to the original Pi session and say "continue".`);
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
					...(opts.readOnly ? { readOnly: true } : {}),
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
						clearTaskRun(row);
						markDirty();
					}
				});
			}
			return talkResult;
		}
		if (!this.host.taskQueues.has(target)) {
			queueFallback();
		} else {
			const triggerText = messageFrom(opts.sender ?? fromLabel, `New task ${taskId} (details in the latest [TASKS] state block below)`);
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
							clearTaskRun(row);
							markDirty();
						}
					});
				}
				return talkResult;
			}
			if (inserted && this.host.taskQueues.has(target)) {
				this.host.concurrentTasks.add(taskId);
				const targetMember = this.host.team.members[target];
				const model = targetMember ? resolveMemberModelConfig(targetMember, this.host.config, this.host.defaultModel, this.host.team).model : undefined;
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
			(overlap) => `Overlaps with the in-flight task ${overlap.taskId} of ${overlap.codename}(${overlap.target}) on path(s) "${overlap.paths.join(", ")}"; parallel edits may cause merge conflicts.`,
		);
	}

	newPendingTask(
		target: string,
		text: string,
		assigner?: string,
		sender?: string,
		isolate?: boolean,
		files?: string[],
		readOnly?: boolean,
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
			...(readOnly ? { readOnly: true } : {}),
			...(cleanFiles?.length ? { files: cleanFiles } : {}),
			sender: sender ?? (member?.codename || assigner || "boss"),
			generation: this.host.team.members[target]?.generation ?? 1,
			acceptedAt: Date.now(),
			cancellation: new AbortController(),
		};
	}

	resumeTasks(interrupted?: readonly ReloadTask[]): number {
		// 账本损坏时整轮崩溃恢复都必须降级成「跳过 + 告警」：724249e 起读坏会抛
		// TaskLedgerCorruptError，若直接冒到 reload/resume 主链，连后面的 boss 缓冲回放
		// 一起断掉。fail-closed 口径不变：账本原样不动，读坏由 get_task/状态块继续报错。
		try {
			return this.resumeTasksInner(interrupted);
		} catch (error) {
			this.host.onWarning(`任务账本不可读，本轮中断恢复已暂停并保留现场：${(error as Error).message}`);
			return 0;
		}
	}

	private resumeTasksInner(interrupted?: readonly ReloadTask[]): number {
		// 崩溃恢复：只写过 `worktreeClaim`、没有 `run` 的行没有可重投的 session 快照，
		// 但认领会永久挡住 prune/merge/drop。这里在恢复入口先安全释放孤儿认领；
		// handoff 里仍在内存中的任务必须保留，只有真正无人接管的 claim-only 行才清。
		this.releaseOrphanedWorktreeClaims(interrupted);
		// 报告已先于账本发布、但进程在清 run 前被杀：报告新于本轮起跑，即视为已结算，
		// 清掉残留 run 并推进 pending_review，避免完成后仍占着 worktree 凭据。
		this.reconcilePublishedRuns(interrupted);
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
						clearTaskRun(row);
					}
					markDirty();
				}
			});
		}
		// 非写角色恢复多条并发活跃单时，先一次性同步全部活跃分摊桶，避免队尾单在队首回合内交卷时因尚未出队被记 0。
		const activatedTargets = new Set<string>();
		let resumed = 0;
		for (const { taskId, ...task } of pending) {
			if (invalid.has(taskId)) continue;
			if (!this.host.isWriteTask(task.target)) {
				const key = `${task.target}\0${task.generation}`;
				if (!activatedTargets.has(key)) {
					activatedTargets.add(key);
					this.ensureActiveUsageBuckets(task.target, task.generation, this.host.usageOf(task.target));
				}
			}
			const alreadyReportedAtResume = this.host.assignedTasks.get(taskId)?.reportedDone === true;
			const resumingPending: QueuedTask = {
				...task,
				cancellation: new AbortController(),
				resuming: true,
				...(!alreadyReportedAtResume ? { resumedBeforeDelivery: true } : {}),
			};
			// 先同步登记再排回合：登记失败（账本 / tasks.json 写不进盘）只会少恢复这一条，
			// 快照与 pending 都不会留下已 abort 的僵尸，下一次 `resumeTasks` 能再拾起它。
			// 写盘故障在这里不能虚报成功，也不能把 n 条的错误混成一个计数。
			resumed += this.resumeOne(taskId, resumingPending, reportFile(this.host.paths, taskId));
		}
		return resumed;
	}

	/**
	 * 实例停机（非暂停）时释放本实例认领且无 `run` 的 `worktreeClaim`，
	 * 避免同进程 `/new` 或切团队后遗留假活认领长期锁住隔离工作树。
	 */
	releaseOwnWorktreeClaims(): void {
		if (!existsSync(this.host.paths.tasks)) return;
		const selfId = this.host.instanceId;
		const isOwn = (rec: { run?: unknown; worktreeClaim?: WorktreeClaim }): boolean =>
			rec.worktreeClaim?.ownerInstanceId === selfId && !rec.run;
		let hasOwn = false;
		try {
			hasOwn = [...readTaskLedger(this.host.paths).values()].some(isOwn);
		} catch {
			return;
		}
		if (!hasOwn) return;
		try {
			this.mutateAssignedTasks((tasks, markDirty) => {
				let changed = false;
				for (const rec of tasks.values()) {
					if (!isOwn(rec)) continue;
					clearTaskRun(rec);
					markDirty();
					changed = true;
				}
				return changed;
			});
		} catch {
			// 锁忙或写盘失败不阻断停机：本实例已从活跃表注销，后续恢复会按 ownerInstanceId 补清。
		}
	}

	/**
	 * 释放没有 `run`、且认领者已经不在的孤儿 `worktreeClaim`；仍在 handoff/pending 里的、
	 * 以及认领者（`ownerPid`/`ownerInstanceId`）仍活着的任务必须保留。
	 */
	private releaseOrphanedWorktreeClaims(interrupted?: readonly ReloadTask[]): void {
		const keep = new Set<string>((interrupted ?? []).map((task) => task.taskId));
		for (const taskId of this.host.pending.keys()) keep.add(taskId);
		const selfId = this.host.instanceId;
		const orphaned = (rec: { taskId: string; run?: unknown; worktreeClaim?: WorktreeClaim }): boolean =>
			Boolean(rec.worktreeClaim) && !rec.run && !keep.has(rec.taskId) && !claimOwnerAlive(rec.worktreeClaim, selfId);
		// 先无锁扫一遍：没有候选时不写账本，避免恢复入口凭空多出一次写盘失败告警。
		// 读坏时只跳过这一步（后面还有账本读，顶层 resumeTasks 会统一收口告警）。
		let hasCandidate = false;
		try {
			hasCandidate = [...readTaskLedger(this.host.paths).values()].some(orphaned);
		} catch (error) {
			this.host.onWarning(`任务账本不可读，跳过无主 worktree 认领清理：${(error as Error).message}`);
			return;
		}
		if (!hasCandidate) return;
		try {
			this.mutateAssignedTasks((tasks, markDirty) => {
				let changed = false;
				for (const rec of tasks.values()) {
					if (!orphaned(rec)) continue;
					clearTaskRun(rec);
					markDirty();
					changed = true;
				}
				return changed;
			});
		} catch (error) {
			this.host.onWarning(`清理无主 worktree 认领失败，保留现场供下次恢复：${(error as Error).message}`);
		}
	}

	/** 报告已发布但账本还留着旧 run 的崩溃窗口：按「本会话已报完 + 报告新于本轮起跑」补齐 pending_review 并清 run。 */
	private reconcilePublishedRuns(interrupted?: readonly ReloadTask[]): void {
		const keep = new Set<string>((interrupted ?? []).map((task) => task.taskId));
		for (const taskId of this.host.pending.keys()) keep.add(taskId);
		const isReconcilable = (rec: AssignedTaskRecord): boolean => {
			const run = rec.run;
			if (!run || keep.has(rec.taskId)) return false;
			// 仅 `settleDeliveredReport`（`report(done)` 后）存在「先发布报告、再写账本清 run」的崩溃窗口；
			// 普通收尾先写账本再在 afterWrite 发布报告，绝不能把未报完的在途回合提前推成 pending_review。
			if (rec.reportedDone !== true) return false;
			// 多前台并发下只收口本会话的 run，避免误抢另一活跃前台正在收尾的任务。
			if (this.host.options.sessionId && run.sessionId && run.sessionId !== this.host.options.sessionId) return false;
			const startedAt = run.started?.at;
			if (startedAt === undefined) return false;
			const snap = reportSnapshot(reportFile(this.host.paths, rec.taskId));
			return snap !== undefined && snap.mtimeMs > startedAt;
		};
		// 同样先扫候选报告：没有命中行就不进锁写账本。
		let hasPublished = false;
		try {
			hasPublished = [...readTaskLedger(this.host.paths).values()].some(isReconcilable);
		} catch (error) {
			this.host.onWarning(`任务账本不可读，跳过已发布报告对齐：${(error as Error).message}`);
			return;
		}
		if (!hasPublished) return;
		try {
			this.mutateAssignedTasks((tasks, markDirty) => {
				let changed = false;
				for (const rec of tasks.values()) {
					if (!isReconcilable(rec)) continue;
					const run = rec.run!;
					if (run.reworkPrompt || run.reworkWorktree || run.priorReportKey) {
						if (!isTaskReportSettled(this.host.paths, {
							taskId: rec.taskId,
							...(run.reworkPrompt ? { reworkPrompt: run.reworkPrompt } : {}),
							...(run.reworkWorktree ? { reworkWorktree: run.reworkWorktree } : {}),
							...(run.priorReportKey ? { priorReportKey: run.priorReportKey } : {}),
							acceptedAt: run.acceptedAt,
							...(run.started ? { started: run.started } : {}),
						})) continue;
					}
					rec.state = "pending_review";
					clearTaskRun(rec);
					markDirty();
					changed = true;
				}
				return changed;
			});
		} catch (error) {
			this.host.onWarning(`对齐已发布报告失败，保留现场供下次恢复：${(error as Error).message}`);
		}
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
				if (tasks.some((task) => task.taskId === taskId)) throw new Error(`Task ${taskId} already exists`);
				if (this.host.hasPausedTask(pending.target, tasks)) throw new Error(`${pending.target} still has a paused task; go back to the original Pi session and say "continue".`);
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
						? "you"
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
							clearTaskRun(rec);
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
		if (this.host.pending.has(taskId)) throw new Error(`Task ${taskId} already exists`);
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
			throw new Error("the task is no longer on the ledger (possibly settled by another front-end); rework was not enqueued");
		}
		if (!this.host.assignedTasks.has(taskId) || pending.resuming) {
			const assigner = pending.assigner ?? "boss";
			const assignerMember = pending.assigner ? this.host.team.members[pending.assigner] : undefined;
			const assignerLabel = pending.sender === "user" && !pending.assigner
				? "you"
				: assigner === "boss"
					? "boss"
					: this.host.codenameOf(assigner);
			// strict：这一行是重启恢复的唯一盘上凭据，必须真写进 `tasks.json` 统一账本。
			try {
				const isolatedRework = pending.reworkPrompt !== undefined && pending.reworkWorktree !== undefined;
				this.mutateAssignedTasks((tasks, markDirty) => {
					const existing = tasks.get(taskId);
					if (existing) {
						// 隔离返工在恢复时也要等真正切目录；此前保持 queued，避免重启后先亮 active。
						if (isolatedRework && pending.resuming && existing.state === "active") {
							existing.state = "queued";
						} else if (existing.state === "queued" && !previous && !isolatedRework) {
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
		while (active() && !this.host.closing && this.host.worktrees.isSettling?.()) {
			await this.host.worktrees.waitForSettling();
		}
		if (!active() || this.host.closing) {
			return undefined;
		}
		// 部长的常驻目录是本部门主分支工作树：已有且非返工/恢复原隔离任务时起跑前驻留进去；
		// 其余成员（或尚无部门主分支的部长、或正在返工原任务隔离目录的升任部长）照旧在起跑前确认上一个 checkout 已放手。
		// 先同步判定有无常驻目录：没有时不引入额外 await，起跑时序与原先完全一致。
		const hasExplicitTaskWorktree = Boolean(pending.reworkWorktree || pending.started?.worktree);
		const home = hasExplicitTaskWorktree
			? undefined
			: this.host.homeWorktreeOf(target) ??
				(pending.readOnly === true
					? (() => {
							const dept = this.host.team.members[target]?.department?.trim();
							const deptWt = dept ? this.host.worktrees.departmentWorktreeOf(dept) : undefined;
							return deptWt && existsSync(deptWt.path) ? deptWt : undefined;
						})()
					: undefined);
		const homeWarning = home ? await this.host.bindMemberWorktree(target, home) : undefined;
		if (homeWarning) this.host.onWarning(`${target} 未能驻留部门工作树：${homeWarning}`);
		if ((!home || homeWarning) && this.host.worktrees.isBound(target)) await this.host.releaseWorktree(target, { requireConfirmed: true });
		// 只读分析单（`readOnly: true`）：跳过子部门/并行 worktree 隔离与主写锁，允许同部门多 worker 并行只读调研，
		// 由 rack 侧只读守卫硬拦仓库文件改写（仅放行 `.pi/steward/tmp/` 落设计稿）。
		const effectiveWriteTask = this.host.isWriteTask(target) && pending.readOnly !== true;
		// 部门 worker 的写任务一律从部门主分支切出隔离 worktree，由部长验收后合入部门主分支：
		// 否则「只有一个写者」时会直接写根主目录、绕过部门主分支与部长验收。它不落主目录，也就不必等主目录写者。
		const departmentIsolate = effectiveWriteTask && this.host.requiresDepartmentIsolation(target, pending.assigner ?? "boss");
		while (
			active() &&
			!this.host.closing &&
			(this.host.worktrees.isSettling?.() ||
				(effectiveWriteTask && !pending.isolate && !pending.reworkWorktree && !departmentIsolate && this.host.mainWriter))
		) {
			if (this.host.worktrees.isSettling?.()) {
				await this.host.worktrees.waitForSettling();
			} else if (this.host.mainWriter) {
				await this.host.mainWriter;
			}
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
			throw new Error(`Cannot restore the rework task's worktree: ${pending.reworkWorktree.path}`);
		}
		const existing = liveReworkWorktree ?? (pending.resuming && (!prior || savedCheckout) ? this.host.worktreeOf(taskId) : undefined);
		if (!pending.reworkWorktree && savedCheckout && (existing?.path !== savedCheckout.path || existing.createdAt !== savedCheckout.createdAt)) {
			throw new Error(`Cannot restore the original task's worktree: ${savedCheckout.path}`);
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
			if (effectiveWriteTask || existing) {
				const verdict = this.host.isolationVerdict(target, Boolean(pending.isolate || pending.reworkWorktree || departmentIsolate));
				this.host.worktrees.writers.set(taskId, target);
				if (existing || (!prior && verdict.isolation)) {
					isolation = this.host.isolateFor(taskId, target, verdict, existing, pending.assigner ?? "boss");
					if (isolation.isolation && isolation.warning) {
						this.host.onWarning(isolation.warning);
					}
				} else if (verdict.repo) {
					// 只要是 git 仓库且写任务落入主目录（含 detached HEAD / git rebase 冲突态）：
					// 0) 即使起跑前以为会走隔离（如 detached HEAD 退回主目录），也必须先等现有主目录写者退出；
					while (active() && this.host.mainWriter) {
						await this.host.mainWriter;
					}
					if (!active() || this.host.closing) {
						this.host.worktrees.writers.delete(taskId);
						return undefined;
					}
					// 1) 必须先拦截任何未完成的 merge/rebase/am/cherry-pick/revert 冲突现场；
					// 2) 登记 mainWriter 互斥位，防止 detached HEAD 或主目录单写与后续合并/写者并发互踩。
					// （非 git 目录无 worktree 隔离机制，保持直接并行回退主目录，避免多写者死锁。）
					const mainPending = pendingGitState(verdict.repo);
					if (mainPending) {
						throw new Error(
							`The main directory has an unfinished Git operation in progress (${mainPending.kind}); a write task must not land there. Fix or abort it in the main directory first, or run with isolate: true inside an isolated worktree.\n${mainPending.reason}`,
						);
					}
					this.host.mainWriterMember = target;
					this.host.mainWriter = new Promise<void>((resolve) => {
						releaseMainWriter = () => {
							if (this.host.mainWriterMember === target) this.host.mainWriterMember = undefined;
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
			if (!isolation.isolation && !this.host.stopped && this.host.worktrees.isBound(target)) {
				const realHome = this.host.homeWorktreeOf(target);
				if (!realHome || this.host.worktrees.boundDirOf(target) !== realHome.path) {
					await this.host.reconcileHomeBinding(target).catch(() => {});
				}
			}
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
			? `[Previous-round timeout] The previous round's task ${consumedTimeout.taskId} was aborted due to "${consumedTimeout.error}".\n${consumedTimeout.detail}`
			: undefined;

		if (pending.reworkPrompt) {
			const resumeNote = pending.reworkWorktree
				? `(Note: the last rework did not finish because the session was interrupted; verify the existing changes in the current worktree before continuing task ${taskId}.)`
				: `(Note: the last rework did not finish because the session was interrupted; verify the existing changes before continuing task ${taskId}.)`;
			// 起跑提示指向最新契约，不重贴排队时暂存的旧正文：最新一段返工正文已由 `reworkTask` 落进
			// `lastReworkText`（[TASKS] 的「最新返工要求」/`get_task` 可读），开跑那一刻以账本为准；
			// 更早的合并段账本只保留最后一段，仍随提示词带上，避免窗口期正文被静默吞掉。
			const latest = this.host.assignedTasks.get(taskId)?.lastReworkText?.trim();
			const segments = pending.reworkPrompt.split("\n\n");
			// 只有确认末段就是账本里的最新返工正文才省掉它；对不上（契约又被改过）时宁可整段带上，不静默丢正文。
			const keep = !latest || segments.at(-1)?.includes(latest) === false ? segments : segments.slice(0, -1);
			const supplemental = keep.join("\n\n").trim();
			const trigger = `Rework task ${taskId}: the latest contract governs the rework requirements (see the latest [TASKS] state block below; call get_task({ taskId: "${taskId}" }) for the full text).`;
			const readOnlyReworkNote = pending.readOnly
				? "[Read-only analysis task] Repository files may not be modified (writing design drafts or temporary artifacts under .pi/steward/tmp/ is allowed; if code changes are needed, report to the assigner and ask for a write task)."
				: undefined;
			const parts = [messageFrom(pending.sender, trigger), readOnlyReworkNote, supplemental || undefined, prior ? resumeNote : undefined, timeoutNote].filter(Boolean);
			return {
				prompt: parts.join("\n\n"),
				nextSnapshot: { generation },
				consumedTimeout,
			};
		}
		const readOnlyNote = pending.readOnly
			? "[Read-only analysis task] Repository files may not be modified (writing design drafts or temporary artifacts under .pi/steward/tmp/ is allowed; if code changes are needed, report to the assigner and ask for a write task)."
			: undefined;
		const trigger = prior
			? `Resume task ${taskId} (verify the outcome of the interrupted operation first; the full task and background are in the latest [TASKS] state block below)`
			: `New task ${taskId} (details in the latest [TASKS] state block below)`;
		const body = [trigger, readOnlyNote, timeoutNote].filter(Boolean).join("\n\n");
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
		// 单次 `state.sqlite` 独占锁内先验证归属并原子发布报告（`renameSync`），再推进
		// `tasks.json` 至 `pending_review` 并清 `run`；指标仍留在 `afterWrite`。
		// 这样两步之间被杀也只会留下「报告在、run 未清」，可在下次启动按报告 mtime 自愈。
		const mutation = this.mutateAssignedTasks(
			(tasks, markDirty) => {
				const rec = tasks.get(taskId);
				// 判据只认**锁内**这一行；只拦返工档（`createTask` 首跑 / `resume` / `recoverQuiesced` 保持老语义）。
				if (pending.reworkPrompt !== undefined) {
					refused = this.ownershipOfRow(rec, pending, SETTLE_STATES, ownStarted);
					if (refused !== undefined) return undefined;
				}
				// 与上面同一份判据：打回返工（`reworkTask` 复位 `reportedDone`）或从未交卷都不发布。
				if (!rec || rec.reportedDone !== true) return undefined;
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
				// 先在锁内原子发布报告，再推进 `pending_review` 并清 `run`：
				// 若报告落盘失败，账本保持原样（`run` 仍在）供恢复重结算；
				// 绝不再出现「账本已清 run、报告还没 rename」的丢报告窗口。
				try {
					if (existsSync(reportPath) && statSync(reportPath).isDirectory()) return undefined;
					mkdirSync(this.host.paths.reports, { recursive: true });
					writeFileSync(tmp, body, "utf8");
					renameSync(tmp, reportPath);
					published = true;
				} catch {
					try {
						unlinkSync(tmp);
					} catch {}
					return undefined;
				}
				// 暂存成功后才推终态：`pending_review`（= 等待派活人决定）并按**本次** `run.started.at` 摘自己的 run 快照。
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
					rec.run?.sessionId === this.host.options.sessionId &&
					// 排队中（`ownStarted` 还没写）的返工轮也要清：交卷已登记、这一轮不再跑，
					// 残留 run 只会把这条已可验收的工单钉成「在途」；但不能拿 `ownStarted === undefined`
					// 去误伤已起跑或已换轮的新 run。
					(ownStarted === undefined ? rec.run.started === undefined : rec.run.started?.at === ownStarted)
				) {
					const live = this.host.pending.get(taskId);
					// 多一个 `live === pending`：`ownStarted` 还没写时，同名工单上可能已经挂了一条**新一轮**登记，
					// 不能拿「两边都没 started」把它认成自己。
					if (live === pending || live === undefined || (ownStarted !== undefined && live.started?.at === ownStarted)) {
						clearTaskRun(rec);
						markDirty();
					}
				}
				return { recSnap: { ...rec } };
			},
			// 告警由这里统一发一条：`TaskStore` 的通用「未落盘」告警会让同一故障出现两条。
			{
				onUnpersisted: () => {},
				afterWrite: (res) => {
					if (!res) return;
					// 与成员回合收尾（:3841）同一守卫：进程已在 closing，链路会整体停掉，
					// 这里补记指标只会和重启后的自愈重结算叠加成重复 done。
					if (this.host.closing) return;
					if (wroteMetricDone) {
						try {
							const finishedAt = Date.now();
							const settled = this.host.usageTracker.consumeIfNonZero(target, metricGen, taskId, this.host.usageOf(target), finishedAt);
							if (settled) {
								const metricStart = Math.min(settled.meta.startedAt, finishedAt);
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
									durationMs: settled.durationMs ?? Math.max(0, finishedAt - metricStart),
									usage: settled.usage,
									cost: settled.cost,
									worktree: settled.meta.worktree,
									retries: 0,
									...(settled.meta.model ? { model: settled.meta.model } : {}),
									...(res.recSnap.title ? { title: res.recSnap.title } : {}),
									...(res.recSnap.parentTaskId ? { parentTaskId: res.recSnap.parentTaskId } : {}),
									...(res.recSnap.rootTaskId ? { rootTaskId: res.recSnap.rootTaskId } : {}),
								});
							}
						} catch {
							// 指标落盘失败不阻断交付结算。
						}
					}
				},
			},
		);
		if (!mutation.applied) {
			try {
				unlinkSync(tmp);
			} catch {
				// 清理未发布的暂存文件失败不影响恢复语义。
			}
			this.host.onWarning(
				`任务 ${taskId} 的交付未结算（账本未落盘，reason=${mutation.reason}）${published ? "，报告已发布，待下次恢复重结算" : "，报告未发布"}`,
			);
		} else if (refused !== undefined) {
			this.host.onWarning(`任务 ${taskId} 的交付未结算：${refused}`);
		} else if (mutation.value && !published) {
			this.host.onWarning(`任务 ${taskId} 账本已推至待验收，但报告文件发布失败：${reportPath}`);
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
		const { taskId, pending, reportPath, startedAt, isolation, outcome } = input;
		const cleanupWarning = input.cleanupWarning ? redactCommandSecrets(input.cleanupWarning) : undefined;
		const { target, text, assigner } = pending;
		const route = assigner ?? "boss";
		const record = isolation.isolation ? isolation.record : undefined;
		const reply = outcome.text;
		// M13 脱敏收口：失败错误会进入 tracker 状态、报告、回执与 timeline.jsonl，在入口统一遮蔽凭据。
		const error = outcome.status === "failed" ? redactCommandSecrets(outcome.error ?? "failed") : undefined;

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
		const finishedAt = Date.now();
		// 纯函数：只算「这条工单该变成什么」，不碰任何外部状态；结果在回调真正作用到可信磁盘态后才可用。
		// metricStatus 同步随本次 tasks.json 一次写入，不再放锁后二次抢锁回写（消除崩溃双计窗口）。
		const applyOutcome = (tasks: Map<string, AssignedTaskRecord>, markDirty: () => void) => {
			const rec = tasks.get(taskId);
			// 收尾判定同样在锁内：回合跑完时这一行可能已被另一个前台结单/改派（成员代次也可能变了）。
			// 零写入 —— 不推 `pending_review`、不写 `lastReportText`、不清别人的 `run`；只摘自己这条 pending，
			// 由调用方给一条告警。「成功」与「失败」两种终局都走这一条守卫。
			const refused = this.ownershipOfRow(rec, pending, SETTLE_STATES, startedAt);
			if (refused !== undefined) return { record: undefined, reported: false, text: reply, metricStatus: outcome.status, refused };
			const reported = rec?.reportedDone === true;
			// 成员已用 report(done) 提交正式交付物时，原回合末尾的礼貌回复不得覆盖交付正文。
			const finalText = reported && rec?.lastReportText?.trim() ? rec.lastReportText : reply;
			const metricStatus = reported ? "done" as const : outcome.status;
			if (rec && !error) {
				rec.state = "pending_review";
				if (!reported && reply.trim()) rec.lastReportText = reply;
				if (!this.host.closing) rec.metricStatus = metricStatus;
				clearTaskRun(rec);
				markDirty();
			} else if (rec && error) {
				// 失败终局同样进 `pending_review`（= 等待派活人决定），这样同 taskId 的 rework_task 打回能真返工，
				// finish_task(cancelled) 也照旧可取消；停在 active 会把失败工单钉死在「在途」。
				// 判据必须看「摘掉自己之后仍无占位」：若把快照取在 delete 之前再否决，
				// 本次真正失败、占位就是自己这条的单反而被排除，永远推进不了 pending_review。
				if (!this.host.pending.has(taskId)) rec.state = "pending_review";
				// 失败正文也会写进账本（tasks.json）永久落盘：上游 reason 可能带着未脱敏 headline，幂等再盖一遍。
				if (!reported)
					rec.lastReportText = timeoutDetail
						? `Failed: ${redactCommandSecrets(error)}; ${timeoutDetail}`
						: `Failed: ${redactCommandSecrets(error)}`;
				if (!this.host.closing) rec.metricStatus = metricStatus;
				clearTaskRun(rec);
				markDirty();
			}
			return { record: rec ? { ...rec } : undefined, reported, text: finalText, metricStatus, refused: undefined };
		};
		let reportError: string | undefined;
		// `TaskStore.mutate` 内部已经同步重试过一轮（默认 ~500ms）；这里是同步收尾函数，不再叠加等待。
		// 报告 `renameSync` 与 `appendTaskMetric` 全部收口在 `afterWrite`（仍在同一把 `state.sqlite` 独占锁内）：
		// 1) 若 `tasks.json` 落盘失败，afterWrite 不会运行，正式报告保持原字节；
		// 2) 若落盘成功，锁内立刻 rename 报告，杜绝另一前台在锁缝里抢先返工/结单后被旧进程盲覆写终版报告。
		const mutation = this.mutateAssignedTasks(applyOutcome, {
			onUnpersisted: () => {},
			afterWrite: (res) => {
				if (this.host.closing || res.refused !== undefined || !res.record) return;
				const body = renderReport({
					taskId,
					member: target,
					task: text,
					reply: res.text,
					// 只认已确证的正式交付正文：`res.text` 在本回合已被换成末段正文，那正是失败的零碎输出。
					delivery: res.reported ? res.record.lastReportText?.trim() || undefined : undefined,
					error,
					startedAt,
					finishedAt,
					sessionFile: this.host.pool.sessionOf(target) ?? sessionFile(this.host.paths, target),
					selfEdits: this.host.planState.selfEditCount,
					outcome: res.reported && res.text !== reply ? { ...effectiveOutcome, text: res.text } : effectiveOutcome,
					cleanupWarning,
				});
				try {
					mkdirSync(this.host.paths.reports, { recursive: true });
					const tmp = `${reportPath}.${process.pid}.tmp`;
					writeFileSync(tmp, body, "utf8");
					renameSync(tmp, reportPath);
				} catch (err) {
					reportError = (err as Error).message;
					// 发布失败（报告路径被目录占位/rename 失败）同样不能留 *.tmp 残骸。
					cleanupReportTmp(reportPath);
				}
				try {
					const afterUsage = this.host.usageOf(target);
					const tracked = this.host.usageTracker.consumeTask(target, input.pending.generation, taskId, afterUsage, finishedAt);
					const metricStart = tracked ? Math.min(tracked.meta.startedAt, finishedAt) : startedAt;
					appendTaskMetric(this.host.paths, {
						version: 1,
						taskId,
						member: target,
						codename: this.host.codenameOf(target),
						role: input.memberRole,
						department: this.host.team.members[target]?.department ?? input.memberDepartment,
						status: res.metricStatus,
						startedAt: metricStart,
						finishedAt,
						durationMs: tracked?.durationMs ?? Math.max(0, finishedAt - metricStart),
						usage: tracked ? tracked.usage : usageDelta(input.beforeUsage.usage, afterUsage.usage),
						cost: tracked ? tracked.cost : Math.max(0, afterUsage.cost - input.beforeUsage.cost),
						worktree: Boolean(record),
						retries: input.retries,
						...(input.memberModel ? { model: input.memberModel } : {}),
						...(res.record.title ? { title: res.record.title } : {}),
						...(res.record.parentTaskId ? { parentTaskId: res.record.parentTaskId } : {}),
						...(res.record.rootTaskId ? { rootTaskId: res.record.rootTaskId } : {}),
					});
				} catch {
					// 指标落盘失败不阻断回执投递。
				}
			},
		});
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
				reason: `ledger not persisted (reason=${mutation.reason}); delivery unsettled`,
			});
			this.host.onChange();
			return;
		}
		const { record: assigned, reported: alreadyReportedDone, refused } = mutation.value;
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
				reason: "the task was settled or removed",
			});
			this.host.onChange();
			return;
		}
		this.host.onChange();

		const summary = summarizeReceipt(reply, error, taskId, basename(reportPath), undefined, timeoutDetail);
		const who = this.host.codenameOf(target);
		if (!this.host.closing && !error && reply.trim()) {
			try {
				const touchedFiles = record
					? listChangedFiles(record.path, reviewBaseOf(record))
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
		const reportNote = reportError ? `, report not persisted: ${reportError}` : route === "boss" ? `, report ${basename(reportPath)}` : "";
		const routeNote = route === "boss" ? "" : `, receipt goes to you ${this.host.codenameOf(route)}: summarize and report to boss`;
		const header = `[reply from ${who}] (task ${taskId}${routeNote}${reportNote})`;
		const isolationNote = record
			? record.parentPath
				? `\n\n[worktree] Changes are in ${record.path} (branch ${record.branch}, department base ${record.base}); after acceptance, merge them into the department main branch with worktree({ action: "merge", taskId: "${taskId}" })`
				: `\n\n[worktree] Changes are in ${record.path} (branch ${record.branch}, base ${record.base}); after boss accepts them, merge with the worktree tool (taskId: "${taskId}") or /steward worktree merge ${taskId}`
			: isolation.reason
				? `\n\n[worktree] ${isolation.reason}`
				: "";
		const finishReminder = !error && !alreadyReportedDone && assigned
			? `\n\n[steward] Task ${taskId} is not settled yet; if everything looks right, call finish_task({ taskId: "${taskId}" }), or rework_task({ taskId: "${taskId}", text }) to send it back for changes.`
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
				summary: error ? `Failed: ${error}` : summary,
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

	/** 起跑前发现账本归属已变：告警、摘掉本条占位并通知等待者，绝不补写结果。 */
	private abandonScheduledRun(taskId: string, pending: QueuedTask, reason: string): void {
		const target = pending.target;
		this.host.onWarning(`任务 ${taskId} 本轮未执行：${reason}`);
		this.releaseQueueSlot(taskId, pending);
		this.notifyWaitersTaskEnded([{ taskId, target, assigner: pending.assigner }], {
			kind: "cancelled",
			reason,
		});
		this.host.onChange();
	}

	private async executeTaskBody(taskId: string, pending: QueuedTask, reportPath: string): Promise<void> {
		const { target, cancellation } = pending;
		const active = () => !this.host.stopped && !cancellation.signal.aborted && this.host.pending.get(taskId) === pending;
		if (!active() || this.host.closing) {
			if (cancellation.signal.aborted) this.requeueSurvivingConcurrentTasks(target);
			return;
		}
		const assignedBeforeStart = this.host.assignedTasks.get(taskId);
		// 交卷已登记（`pending_review` + `reportedDone`）而这一轮还没起跑：再跑一遍就是重跑，且这一轮的
		// 收尾也永远不会发生 —— 起跑的 `ownershipOfRow(..., START_STATES)` 只认 active/queued，必然拒绝。
		// 返工档同样走这条短路（原先只短路首跑/恢复）：只补「报告落盘 + 清 run + 摘自己这条 pending」。
		const deliveredBeforeStart =
			assignedBeforeStart?.reportedDone === true &&
			(pending.reworkPrompt === undefined || assignedBeforeStart.state === "pending_review");
		if ((!pending.resuming || pending.resumedBeforeDelivery) && deliveredBeforeStart) {
			// 该排队单（含 pause/resume 恢复后排在队尾的并发单）在出队前已被成员提前 report(done) 交卷：
			// 补写报告、结算非零用量桶并释放队列槽，不再覆写回 active 重跑或写入 0-token 假指标。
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
			memberModel = resolveMemberModelConfig(member, this.host.config, this.host.defaultModel, this.host.team).model;
			beforeUsage = this.host.usageOf(target);
			pending.metricBaseline = {
				startedAt,
				beforeUsage,
				memberRole,
				memberDepartment,
				memberModel,
				worktree: isolation.isolation,
			};
			const activatedAt = Date.now();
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
				activatedAt,
			);
			if (!this.host.isWriteTask(target)) {
				this.ensureActiveUsageBuckets(target, pending.generation, beforeUsage, { now: activatedAt });
			}

			// 提示词必须在**目录就绪之后**才组合：窗口里（`prepareTaskWorkspace` 已置 `started`、还没切目录）
			// 并进 `pending.reworkPrompt` 的正文，要由这一次组合读进提示词 —— 恰好一次、在正确的目录上。
			// `composeTaskPrompt` 只读 pending/member，与目录无关，挪到这里是安全的。
			// 执行期窗口的权威校验（第一处，赶在下面 `syncMemberContext`/`setMemberDir` 之前）：从登记到这一刻要跨好几个 await
			// （`prepareTaskWorkspace`），期间另一个前台完全可能把这一单结单或改派。这里只做**只读**预检；
			// 真正写 active 移到目录切换完成之后，避免隔离返工在 worktree 尚未切过去时提前变 active。
			// 只拦「返工」这一档：`createTask` 首跑、`resume`/`recoverQuiesced` 恢复与普通任务保持老兼容
			// （返工标记取 `reworkPrompt`：返工一定带正文，首跑与恢复的 pending 不带）。
			const earlyRefusal = pending.reworkPrompt !== undefined ? this.ledgerOwnership(taskId, pending, SETTLE_STATES) : undefined;
			if (earlyRefusal !== undefined) {
				if (!active()) return;
				this.abandonScheduledRun(taskId, pending, earlyRefusal);
				return;
			}
			if (isolation.isolation) await this.host.pool.setMemberDir(target, isolation.record.path, isolation.lockFile);
			else if (this.host.isWriteTask(target) && pending.readOnly !== true) beforeMainTree = snapshotWorkingTree(this.host.cwd);
			if (pending.readOnly) {
				await this.host.pool.setMemberTaskReadOnly?.(target, true);
			}
			if (!active()) {
				if (cancellation.signal.aborted) this.requeueSurvivingConcurrentTasks(target);
				return;
			}
			// 目录已切换后再把账本从 queued 翻到 active，并补齐隔离任务的 `worktreeBranch`；
			// 放在 `syncMemberContext` 与 `dirReady = true` 之前，确保单次推送即带最新 active/worktree，
			// 且 `dirReady = true` / `beforeRun` 到 `pool.runTask` 之间保持完全同步、无额外 await 窗口。
			const currentAssigned = this.host.assignedTasks.get(taskId);
			const needsWorktreeBranch =
				isolation.isolation && currentAssigned?.worktreeBranch !== isolation.record.branch;
			const needsActivation =
				pending.reworkPrompt !== undefined || currentAssigned?.state === "queued" || needsWorktreeBranch;
			if (needsActivation) {
				let activateRefusal: string | undefined;
				this.mutateAssignedTasks((tasks, markDirty) => {
					const assigned = tasks.get(taskId);
					activateRefusal = this.ownershipOfRow(assigned, pending, START_STATES);
					if (activateRefusal !== undefined || !assigned) return;
					assigned.state = "active";
					if (isolation.isolation) assigned.worktreeBranch = isolation.record.branch;
					markDirty();
				});
				if (activateRefusal !== undefined) {
					if (!active()) return;
					this.abandonScheduledRun(taskId, pending, activateRefusal);
					return;
				}
			}
			await this.host.syncMemberContext(target, true);
			// 目录/上下文都就绪了：从这一刻起，`sendTalk` 的 `started` 才能判成 `join`（正文可以 steer 进这一轮）。
			(pending as PendingWithDir).dirReady = true;
			// 执行期窗口的权威校验（第二处，`setMemberDir`/`syncMemberContext` 之后、组合提示词之前）：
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
			// 它与前面那次「副作用前预读」隔着 `setMemberDir`/`syncMemberContext`，正是沈岚复现的执行期窗口；
			// 只拦返工档（`reworkPrompt` 存在的才算返工），`createTask` 首跑 / `resume` / `recoverQuiesced` 保持老兼容。
			const beforeRun = pending.reworkPrompt !== undefined ? this.ledgerOwnership(taskId, pending, START_STATES) : undefined;
			if (beforeRun) {
				if (!active()) return;
				this.abandonScheduledRun(taskId, pending, beforeRun);
				return;
			}
			if (consumedTimeout && this.lastTimeoutByMember.get(target) === consumedTimeout) {
				this.lastTimeoutByMember.delete(target);
			}
			let crashedOnFirstTry = false;
			try {
				outcome = await this.host.pool.runTask(
					target,
					prompt,
					this.host.config.taskTimeoutMs,
					cancellation.signal,
					this.host.config.maxTaskDurationMs,
					taskStreaming,
				);
				if (outcome.status === "failed" && outcome.crash === true) {
					crashedOnFirstTry = true;
				}
			} catch {
				crashedOnFirstTry = true;
			}
			if (crashedOnFirstTry) {
				if (!active()) {
					if (cancellation.signal.aborted) this.requeueSurvivingConcurrentTasks(target);
					return;
				}
				retries += 1;
				this.host.tracker.markDead(target);
				// 重试就是第二次真实投递：首轮崩溃期间别的前台完全可能把这一单结单/改派，所以再读一次。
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
					cleanupWarning = `The member directory could not be restored: ${(error as Error).message}. The isolated directory stays protected; accept it after the member leaves.`;
				}
			}
			if (pending.readOnly) {
				await this.host.pool.setMemberTaskReadOnly?.(target, false).catch(() => {});
			}
			this.host.worktrees.writers.delete(taskId);
			if (!isolation.isolation && !this.host.stopped && this.host.worktrees.isBound(target)) {
				// 运行期间若部长被降职/调离，任务结束后立即对账释放旧部门工作树绑定。
				const home = this.host.homeWorktreeOf(target);
				if (!home || this.host.worktrees.boundDirOf(target) !== home.path) {
					await this.host.reconcileHomeBinding(target).catch(() => {});
				}
			}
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

/** 清理报告落盘的半成品 tmp（rename 失败或进程内其它发布失败时调用）；删除失败不影响结单/交付语义。 */
function cleanupReportTmp(reportPath: string): void {
	try {
		unlinkSync(`${reportPath}.${process.pid}.tmp`);
	} catch {
		// tmp 本就不存在或已被清理：无需处理。
	}
}
