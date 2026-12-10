import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { ProjectBusyError, withStateLock } from "../project/lock.js";
import { legacyLogFile, reportFile, type StewardPaths } from "../project/paths.js";
import { writeJsonAtomic } from "../team/team.js";
import { normalizeTaskTitle, toStoredBrief, type StoredBrief } from "./brief.js";
import type { TaskLifecycleState } from "./inject.js";
import { reportStatKey, type PendingTask, type StoredTask, type TaskStart } from "./task-journal.js";
import { normalizeStoredPlan, type TaskPlanSnapshot } from "./task-plan.js";
import type { WorktreeRecord } from "./worktree.js";

/** 单条任务在途运行快照（仅在当前执行回合未落盘结算前存在；结单前任务本身保留在统一账本中）。 */
export interface TaskRunSnapshot {
	sessionId?: string;
	sender: string;
	generation: number;
	acceptedAt: number;
	started?: TaskStart;
	isolate?: boolean;
	readOnly?: boolean;
	files?: string[];
	reworkPrompt?: string;
	reworkWorktree?: WorktreeRecord;
	priorReportKey?: string;
}

/** 统一任务真相源记录（version=2，持久化于 `.pi/steward/tasks.json`）。 */
export interface UnifiedTaskRecord {
	taskId: string;
	target: string;
	assigner: string;
	assignerLabel: string;
	assignerDepartment?: string;
	assignerGeneration?: number;
	/** ≤20 字简短任务标题（选填，用于树形视图、等待树与成员上级摘要）。 */
	title?: string;
	/** 直属上级任务编号（形成多级任务树；根任务留空）。 */
	parentTaskId?: string;
	/** 所属顶层根任务编号（用于按大目标聚合历史与成本统计）。 */
	rootTaskId?: string;
	text: string;
	/**
	 * 派活时的结构化契约快照（新工单才写；旧账本无此字段）。
	 * 展示仍用紧凑的 `text`，`update_task` 的局部合并从这份字段出发，避免正文不可逆解析丢数据。
	 */
	brief?: StoredBrief;
	taskFile?: string;
	state: TaskLifecycleState;
	worktreeBranch?: string;
	/** 只读分析单标记：不建 worktree、不占主写锁，执行期启用只读守卫（仅允许写入 `.pi/steward/tmp/`）。 */
	readOnly?: boolean;
	reportPath: string;
	lastReportText?: string;
	/** 最近一次 rework_task 打回返工的要求正文（持久化于账本，随 [TASKS] Current 注入防压缩失忆）。 */
	lastReworkText?: string;
	reportedDone?: boolean;
	createdAt: number;
	/** 执行者入册代次（避免跨文件 join）。 */
	generation?: number;
	/** 最近一次写入 metrics.jsonl 的状态，用于避免重复计费及补记提前结单的 done 指标。 */
	metricStatus?: "done" | "unknown" | "failed";
	/** 执行人为该工单维护的个人自驱步骤清单（结单时归档至报告）。 */
	plan?: TaskPlanSnapshot;
	/** 在途执行快照；回合落盘结算后清除，任务仍保留至 `finish_task` 结单。 */
	run?: TaskRunSnapshot;
	/**
	 * 无 sessionId 返工登记的目录认领（执行凭据）：这类登记写不出 `run`（`toStoredTask` 只读 sessionId 行），
	 * 但这份活仍需要原隔离目录。清理条件：与 `run` 完全同生命周期 —— 交卷/失败/停止/结单/恢复清理时
	 * 由 `clearTaskRun` 一并删除；成员会话接跑写入 `run` 时也随之删除（此后由 `run` 充当凭据）。
	 */
	worktreeClaim?: WorktreeClaim;
}

/** 返工登记对原隔离目录的认领（路径 + 建树时间戳，用来拒绝已被替换的目录）。 */
export interface WorktreeClaim {
	path: string;
	createdAt: number;
	/**
	 * 认领者进程 pid（可选；旧账本没有这个字段）：跨前台/跨进程的恢复清理靠它判活。
	 * 缺失时按旧语义当孤儿清理；读盘对未知字段原样透传，不动读写通路。
	 */
	ownerPid?: number;
	/**
	 * 认领者运行时实例 ID（可选）：区分同进程内的多个 `StewardRuntime` 实例（如 `/new`、切团队、
	 * `stop()` 后重启新实例），避免同进程实例停机后遗留的 claim 因 `ownerPid === process.pid` 永不释放。
	 */
	ownerInstanceId?: string;
}

type LegacyAssignedRecord = Omit<UnifiedTaskRecord, "generation" | "run">;

/**
 * 账本合法状态：与 `inject.ts` 的 `TaskLifecycleState` 同一集合。
 *
 * `src/rack/member-tasks.ts` 的读盘校验带同一份字面量：rack 子进程钩 `--experimental-strip-types`，
 * 只能值导入带 `.ts` 后缀的模块，导不了这里的常量，故两处各置一份，由
 * `test/workflow/task-store-format-and-recovery.test.ts` / `task-store-legacy-package.test.ts` / `task-store-v1-snapshot-settle.test.ts` 的 F 系列用例锁住「同一坏账本两侧判定一致」。
 */
export const TASK_LEDGER_STATES: readonly TaskLifecycleState[] = ["active", "queued", "pending_review"];

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 账本文件**存在但读不出来**（0 字节、坏 JSON、版本/条目缺必需字段）时抛出。
 *
 * 必须与「文件不存在 ⇒ 空账本」严格区分：后者是正常首次运行，前者是用户数据损坏，
 * 静默当成空账本会让成员状态块、`get_task` 与下一次写盘把全部工单一起抹掉。
 */
export class TaskLedgerCorruptError extends Error {
	readonly path: string;

	constructor(path: string, reason: string) {
		super(`Task ledger is corrupt and cannot be read (${reason}): ${path}`);
		this.name = "TaskLedgerCorruptError";
		this.path = path;
	}
}

/** 账本里 `text` 可能是缺失/非字符串（旧版本写入、外部工具或手改过）：统一在读取边界收口成字符串。 */
function normalizeLedgerText(text: unknown): string {
	if (typeof text === "string") return text;
	if (typeof text === "number" || typeof text === "boolean") return String(text);
	return "";
}

function liftLegacyJournal(paths: StewardPaths, task: StoredTask): UnifiedTaskRecord {
	return {
		taskId: task.taskId,
		target: task.target,
		assigner: task.assigner ?? "boss",
		assignerLabel: task.sender || task.assigner || "boss",
		...(task.assignerDepartment !== undefined ? { assignerDepartment: task.assignerDepartment } : {}),
		...(task.assignerGeneration !== undefined ? { assignerGeneration: task.assignerGeneration } : {}),
		text: task.text,
		state: "active",
		reportPath: reportFile(paths, task.taskId),
		createdAt: task.acceptedAt,
		generation: task.generation,
		run: {
			...(task.sessionId ? { sessionId: task.sessionId } : {}),
			sender: task.sender,
			generation: task.generation,
			acceptedAt: task.acceptedAt,
			...(task.started ? { started: task.started } : {}),
			...(task.isolate ? { isolate: true } : {}),
			...(task.readOnly ? { readOnly: true } : {}),
			...(task.files?.length ? { files: task.files } : {}),
			...(task.reworkPrompt ? { reworkPrompt: task.reworkPrompt } : {}),
			...(task.reworkWorktree ? { reworkWorktree: task.reworkWorktree } : {}),
			...(task.priorReportKey ? { priorReportKey: task.priorReportKey } : {}),
		},
	};
}

/**
 * 旧包 `assigned-tasks.json`（`{version:1,tasks:[{taskId,target,…}]}`）的读取结果。
 *
 * 「无此文件」与「文件在但读不出来」必须分开：前者是正常首次运行，后者是用户数据还留在盘上但没法解析，
 * 一旦当成空包处理，下一次写盘就会把这份旧包直接删掉（不可恢复）。
 */
export type LegacyAssignedRead =
	| { status: "absent" }
	| { status: "parsed"; records: LegacyAssignedRecord[]; invalid: string[]; fingerprint: string }
	| { status: "broken"; reason: string; fingerprint: string };

/** 读取/写入账本时可选的诊断与迁移凭据落点（告警走后缀的 `host.onWarning`）。 */
export interface LegacyLedgerFaultSink {
	onLegacyFault?: (message: string) => void;
	/**
	 * v1 旧运行快照 `tasks.json` 里的记录级非法 state：按迁移兼容逐行跳过，只给一条诊断。
	 *
	 * 与 `onLegacyFault` 分开：去重键不同（主账本 vs 旧包），同一事件不会互相吞掉告警；
	 * 也不许把这份诊断当成「整本账读不出来」（主账本其余行仍然可读）。
	 */
	onSnapshotFault?: (message: string) => void;
	/**
	 * 本次读取对旧包的解析结果（即 `readLegacyAssigned` 的返回值）。
	 *
	 * 读改写链路（`TaskStore.commitOnce`）靠它把「这张 map 确实来自一次成功的旧包合并」传给随后的
	 * `writeTaskLedger`：此时 map 里缺席的旧记录是被**有意移除**的（停活/结单），可按已合并清理旧包；
	 * 没有该凭据的无读写盘仍要求每条旧记录都在主表里，避免把从没合并过的旧包删掉。
	 */
	onLegacyRead?: (read: LegacyAssignedRead) => void;
}

/** `writeTaskLedger` 的选项：带上本次写入 map 的读取凭据（见 `LegacyLedgerFaultSink.onLegacyRead`）。 */
export interface TaskLedgerWriteOptions extends LegacyLedgerFaultSink {
	legacyRead?: LegacyAssignedRead;
	/** 本次读账本读到的已迁移名单。缺省时写盘前回读 v2 头补齐，不会把已迁移证据写丢。 */
	legacyMigrated?: readonly string[];
	/**
	 * 本次读补回的无凭据孤儿（见 `TaskLedgerRead.legacyUnverified`）：可见，但不得当「已迁移」证据。
	 * 缺省时写盘前回读 v2 头 `legacyUnverified` 补齐，避免「首写不给证据、第二次写又给」的半截口径。
	 */
	legacyUnverified?: readonly string[];
}

/**
 * 只读解析旧包，不做任何迁移或删除。
 *
 * 记录级非法（缺 `taskId`/`target`）不算整包损坏：主账本照常加载，非法条目记进 `invalid` 供诊断；
 * 只有「解析不出结构」（0 字节、坏 JSON、顶层不是对象、version 不是 1、`tasks` 不是数组）才是 `broken`。
 */
export function readLegacyAssigned(paths: StewardPaths): LegacyAssignedRead {
	if (!existsSync(paths.assignedTasks)) return { status: "absent" };
	let bytes: Buffer;
	try {
		bytes = readFileSync(paths.assignedTasks);
	} catch (error) {
		return { status: "broken", reason: `file read failed: ${(error as Error).message}`, fingerprint: "" };
	}
	const raw = bytes.toString("utf8");
	// 指纹一律取「本次真读到的字节」：写侧删旧包前要靠它确认盘上还是同一份文件。
	// 必须是字节级（不是解码后的字符串）：换个非法 UTF-8 字节序列可能解出同一个字符串，字符串指纹会让门禁失效。
	const fingerprint = createHash("sha256").update(bytes).digest("hex");
	if (raw.trim().length === 0) return { status: "broken", reason: "file exists but is 0 bytes; nothing to parse", fingerprint };
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		return { status: "broken", reason: `JSON parse failed: ${(error as Error).message}`, fingerprint };
	}
	if (!isRecord(parsed)) return { status: "broken", reason: "top level is not an object", fingerprint };
	if (parsed.version !== 1) return { status: "broken", reason: `version is not 1 (read ${String(parsed.version)})`, fingerprint };
	if (!Array.isArray(parsed.tasks)) return { status: "broken", reason: "tasks is not an array", fingerprint };
	const records: LegacyAssignedRecord[] = [];
	const invalid: string[] = [];
	for (const [index, entry] of parsed.tasks.entries()) {
		if (!isRecord(entry)) {
			invalid.push(`record #${index + 1} is not an object`);
			continue;
		}
		const taskId = typeof entry.taskId === "string" ? entry.taskId.trim() : "";
		if (!taskId) {
			invalid.push(`record #${index + 1} is missing taskId`);
			continue;
		}
		if (typeof entry.target !== "string" || !entry.target.trim()) {
			invalid.push(`record #${index + 1} (taskId=${taskId}) is missing target`);
			continue;
		}
		// 旧包天然允许缺 `state`（迁移时归一 active）；显式写坏了属于该条非法，记进 invalid 而非整包报错。
		if (entry.state !== undefined && !TASK_LEDGER_STATES.includes(entry.state as TaskLifecycleState)) {
			invalid.push(`record #${index + 1} (taskId=${taskId}) has invalid state: ${String(entry.state)}`);
			continue;
		}
		records.push({ ...(entry as unknown as LegacyAssignedRecord), taskId, target: entry.target.trim() });
	}
	return { status: "parsed", records, invalid, fingerprint };
}

function legacyChangedMessage(paths: StewardPaths): string {
	return `legacy task ledger assigned-tasks.json changed after this read; the original file is kept and not cleaned up this time (the legacy package is only removed when its byte fingerprint still matches the one taken at read time): ${paths.assignedTasks}`;
}

/**
 * 已结单/停止的任务历史（`task-history.jsonl`，兼容旧位置文件）里的 taskId 集合。
 *
 * 它是「这一行迁入过且已终结」的独立证据：结单/停止会把行从 v2 删掉并向历史追加一条，旧包却可能还留着它。
 * 旧版本写的 v2 头没有 `legacyMigrated`，升级首读只能靠这份历史认出已终结的旧行，否则它们会复活。
 * 证据边界：只在旧包里存在孤儿行（主表没有、也从未迁入）时才读历史；只认**终结态**
 * `done`/`cancelled`/`stopped`（与 `task-history.ts:isValidOutcome` 同口径），缺 outcome/其他取值的行
 * 一律不算证据（不能把有效旧单隐去）；坏行跳过。`taskId` 全仓唯一不回收，角色与 target 不参与判定；
 * 历史按 500 行压缩，被裁掉的极旧结单记录无法凭历史识别 —— 那类行退回「从未迁入」可见，只补回不隐去、不删旧包。
 */
function settledTaskIds(paths: StewardPaths): Set<string> {
	const ids = new Set<string>();
	const legacy = legacyLogFile(paths, "task-history.jsonl");
	const files = legacy === paths.taskHistory ? [paths.taskHistory] : [legacy, paths.taskHistory];
	for (const file of files) {
		let content: string;
		try {
			content = readFileSync(file, "utf8");
		} catch {
			// 没有历史文件/读不出来不影响迁移主路径：没有证据就按「从未迁入」处理。
			continue;
		}
		// 首行 BOM（外部编辑器/Windows 工具留下）会让 JSON.parse 整行失败：唯一那条终结证据就这么丢了，
		// 已结单孤儿随即复活。只剥文件首个字符，其余行一个字节都不许改。
		if (content.charCodeAt(0) === 0xfeff) content = content.slice(1);
		for (const line of content.split("\n")) {
			if (!line.trim()) continue;
			try {
				const row = JSON.parse(line) as { taskId?: unknown; outcome?: unknown };
				if (!isRecord(row) || typeof row.taskId !== "string" || !row.taskId.trim()) continue;
				// 只认终结态：普通/非终结历史行不得把有效旧单隐去（与 `task-history.ts` 的 `isValidOutcome` 同口径）。
				if (row.outcome !== "done" && row.outcome !== "cancelled" && row.outcome !== "stopped") continue;
				ids.add(row.taskId.trim());
			} catch {
				// 坏行跳过：历史整体可用性不靠单行。
			}
		}
	}
	return ids;
}

/** 回读盘上 v2 头里的已迁移名单（写盘侧缺省补齐用；读不到/坏账本时返回空，不影响主路径）。 */
function readMigratedHeader(paths: StewardPaths): string[] {
	try {
		const raw = JSON.parse(readFileSync(paths.tasks, "utf8")) as { legacyMigrated?: unknown };
		if (!isRecord(raw) || !Array.isArray(raw.legacyMigrated)) return [];
		return raw.legacyMigrated
			.filter((taskId): taskId is string => typeof taskId === "string" && taskId.trim().length > 0)
			.map((taskId) => taskId.trim());
	} catch {
		return [];
	}
}

/** 回读盘上 v2 头的无凭据孤儿名单（写盘侧缺省补齐用；读不到/坏账本时返回空）。 */
function readUnverifiedHeader(paths: StewardPaths): string[] {
	try {
		const raw = JSON.parse(readFileSync(paths.tasks, "utf8")) as { legacyUnverified?: unknown };
		if (!isRecord(raw) || !Array.isArray(raw.legacyUnverified)) return [];
		return raw.legacyUnverified
			.filter((taskId): taskId is string => typeof taskId === "string" && taskId.trim().length > 0)
			.map((taskId) => taskId.trim());
	} catch {
		return [];
	}
}

function legacyBrokenMessage(paths: StewardPaths, reason: string): string {
	return `legacy task ledger assigned-tasks.json cannot be read (${reason}); the original file is kept and excluded from the merge; the main ledger tasks.json loads as usual: ${paths.assignedTasks}`;
}

function legacyUnmergedMessage(
	paths: StewardPaths,
	invalid: readonly string[],
	unmerged: readonly string[],
	unproven: readonly string[] = [],
): string {
	const parts: string[] = [];
	if (invalid.length > 0) parts.push(`${invalid.length} invalid record(s) (${invalid.join("; ")})`);
	if (unmerged.length > 0) parts.push(`${unmerged.length} record(s) did not make it into the main ledger (${unmerged.join(", ")})`);
	// 非法行与无凭据孤儿经常同存于同一份旧包：两类问题必须并进同一条诊断，别让「没有迁移证据」被非法行分支吞掉。
	if (unproven.length > 0) parts.push(`${unproven.length} record(s) have no migration evidence (${unproven.join(", ")}): re-added as visible but not recorded in the migrated list`);
	return `legacy task ledger assigned-tasks.json could not be fully merged (${parts.join("; ")}); the original file is kept for manual confirmation: ${paths.assignedTasks}`;
}

function legacyUnverifiedMessage(paths: StewardPaths, unproven: readonly string[]): string {
	return `legacy task ledger assigned-tasks.json has ${unproven.length} record(s) without migration evidence (${unproven.join(", ")}): re-added as visible but not recorded in the migrated list; the legacy package is kept for manual confirmation: ${paths.assignedTasks}`;
}

function snapshotUnmergedMessage(paths: StewardPaths, invalid: readonly string[]): string {
	return `legacy snapshot tasks.json (v1) has ${invalid.length} record(s) with an invalid state (${invalid.join("; ")}); migration compatibility skips those rows and loads the rest, and they will no longer be included when written as v2: ${paths.tasks}`;
}

function mergeLegacyAssigned(
	tasks: Map<string, UnifiedTaskRecord>,
	legacyTasks: readonly LegacyAssignedRecord[],
	tasksVersion: 0 | 1 | 2,
	path: string,
): void {
	for (const rec of legacyTasks) {
		// 旧包（v1 `assigned-tasks.json`、旧 `tasks.json` 快照）天然没有 `state`：归一成 `active` 才不会被
		// 状态块与列表当成非法状态而整条隐去。已带 state 但值不在合法集合里属于真损坏，显式报错。
		const state = rec.state === undefined ? "active" : rec.state;
		if (!TASK_LEDGER_STATES.includes(state)) {
			throw new TaskLedgerCorruptError(path, `legacy ledger record (taskId=${rec.taskId}) has invalid state: ${String(state)}`);
		}
		const existing = tasks.get(rec.taskId);
		if (!existing) {
			tasks.set(rec.taskId, { ...rec, state });
			continue;
		}
		// v2 的 tasks.json 已经是统一真相源，不让残留的旧 assigned-tasks.json 覆盖更新的状态。
		if (tasksVersion === 2) continue;
		tasks.set(rec.taskId, {
			...rec,
			state,
			...(existing.generation !== undefined ? { generation: existing.generation } : {}),
			...(existing.run ? { run: existing.run } : {}),
		});
	}
}

/**
 * 读取统一任务账本：
 * - 支持 `tasks.json` v2（统一格式）与 v1（旧运行快照）；
 * - 若存在旧 `assigned-tasks.json`，**只补「从未迁入过」的行**（以 v2 头 `legacyMigrated` 为准）；
 *   只有真正写盘成功且旧包每条记录都已迁移时才由 `writeTaskLedger` 清理旧文件（读坏时保留字节 + 诊断）。
 */
export interface TaskLedgerRead {
	tasks: Map<string, UnifiedTaskRecord>;
	/** 已记录「迁入过」的旧包编号（旧包只补这份名单之外的行）。 */
	legacyMigrated: string[];
	/**
	 * 本次读补回、却没有任何迁移证据的孤儿行（旧包有、主表没有、结单历史也认不出来）。
	 *
	 * 它们照常进主表可见，但不是「迁入过」的证据：写盘不得把它们写进 `legacyMigrated`，
	 * 也不得因为它们触动旧包清理（旧包字节是这类行唯一的修复依据）。
	 */
	legacyUnverified: string[];
}

export function readTaskLedgerState(paths: StewardPaths, options: LegacyLedgerFaultSink = {}): TaskLedgerRead {
	const map = new Map<string, UnifiedTaskRecord>();
	// 已迁移事实：迁入过、之后又被结单/停活删掉的单，不能因为旧包里还留着就复活。
	const migrated = new Set<string>();
	// 补回可见、但没有迁移证据的孤儿：持久化在 v2 头 `legacyUnverified`，跨重启也不得被当成证据。
	const unverified = new Set<string>();
	let tasksVersion: 0 | 1 | 2 = 0;

	let rawTasks: { version?: number; tasks?: unknown[]; legacyMigrated?: unknown[]; legacyUnverified?: unknown[] } | undefined;
	let rawText: string | undefined;
	try {
		rawText = readFileSync(paths.tasks, "utf8");
	} catch (error) {
		// 只有「文件不存在」才是合法的空账本；其余读失败（权限、EISDIR…）都是用户数据坏掉。
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			throw new TaskLedgerCorruptError(paths.tasks, `file read failed: ${(error as Error).message}`);
		}
	}
	if (rawText !== undefined) {
		if (rawText.trim().length === 0) {
			throw new TaskLedgerCorruptError(paths.tasks, "file exists but is 0 bytes; nothing to parse");
		}
		try {
			rawTasks = JSON.parse(rawText) as { version?: number; tasks?: unknown[]; legacyMigrated?: unknown[] };
		} catch (error) {
			throw new TaskLedgerCorruptError(paths.tasks, `JSON parse failed: ${(error as Error).message}`);
		}
	}

	if (rawTasks !== undefined) {
		if (!isRecord(rawTasks) || (rawTasks.version !== 1 && rawTasks.version !== 2) || !Array.isArray(rawTasks.tasks)) {
			throw new TaskLedgerCorruptError(paths.tasks, "invalid top-level structure (version must be 1/2 and tasks must be an array)");
		}
		tasksVersion = rawTasks.version;
		if (rawTasks.version === 2 && Array.isArray(rawTasks.legacyMigrated)) {
			for (const taskId of rawTasks.legacyMigrated) {
				if (typeof taskId === "string" && taskId.trim()) migrated.add(taskId.trim());
			}
		}
		if (rawTasks.version === 2 && Array.isArray(rawTasks.legacyUnverified)) {
			for (const taskId of rawTasks.legacyUnverified) {
				if (typeof taskId === "string" && taskId.trim() && !migrated.has(taskId.trim())) unverified.add(taskId.trim());
			}
		}
		if (rawTasks.version === 2) {
			for (const [index, entry] of rawTasks.tasks.entries()) {
				// 缺字段不能 `continue`：内存少一条，下次写盘就把它从盘上永久抹掉。宁可整份读失败，
				// 也要让用户看到「第几条坏了、原文件没动」，由人手工修复后再继续。
				if (!isRecord(entry)) {
					throw new TaskLedgerCorruptError(paths.tasks, `record #${index + 1} is not an object`);
				}
				const taskId = typeof entry.taskId === "string" ? entry.taskId.trim() : "";
				if (!taskId) {
					throw new TaskLedgerCorruptError(paths.tasks, `record #${index + 1} is missing taskId`);
				}
				if (typeof entry.target !== "string" || !entry.target.trim()) {
					throw new TaskLedgerCorruptError(paths.tasks, `record #${index + 1} (taskId=${taskId}) is missing target`);
				}
				// state 是调度/列表/结单的硬依据：显式写了非法值（手改、旧版本残留）会让这条任务在所有视图里同时
				// 「消失」却又不能被 finish_task 结束，变成永久僵尸 —— 与缺 taskId/target 同口径整份报错。
				// 旧包（v1 assigned-tasks.json）迁移过来的行天然没有 state，属兼容缺省字段，归一成 active。
				const state = entry.state === undefined ? "active" : entry.state;
				if (typeof state !== "string" || !state.trim() || !TASK_LEDGER_STATES.includes(state as TaskLifecycleState)) {
					throw new TaskLedgerCorruptError(
						paths.tasks,
						`record #${index + 1} (taskId=${taskId}) has invalid state: ${typeof state === "string" ? state : JSON.stringify(state)} (allowed: ${TASK_LEDGER_STATES.join("/")})`,
					);
				}
				const rec = { ...(entry as unknown as UnifiedTaskRecord), state: state as TaskLifecycleState };
				// 手工改过或旧版本残留的畸形 brief 不带进内存：`update_task` 会用它覆盖正文。
				if (entry.brief !== undefined) {
					const brief = toStoredBrief(entry.brief);
					if (brief) rec.brief = brief;
					else delete rec.brief;
				}
				if (entry.plan !== undefined) {
					const parsedPlan = normalizeStoredPlan(entry.plan);
					if (parsedPlan) rec.plan = parsedPlan;
					else delete rec.plan;
				}
				const normTitle = normalizeTaskTitle(entry.title);
				if (normTitle) rec.title = normTitle;
				else delete rec.title;
				if (typeof entry.parentTaskId === "string" && entry.parentTaskId.trim()) {
					rec.parentTaskId = entry.parentTaskId.trim();
				} else {
					delete rec.parentTaskId;
				}
				if (typeof entry.rootTaskId === "string" && entry.rootTaskId.trim()) {
					rec.rootTaskId = entry.rootTaskId.trim();
				} else {
					delete rec.rootTaskId;
				}
				if (typeof entry.lastReworkText === "string" && entry.lastReworkText.trim()) {
					rec.lastReworkText = entry.lastReworkText.trim();
				} else {
					delete rec.lastReworkText;
				}
				map.set(rec.taskId, rec);
			}
		} else {
			// v1 是引入统一账本之前的旧运行快照：契约上记录可以没有 `state`（缺省归一 `active`），
			// 显式写了合法 state 的（迁移期手写/旧工具写入）照旧保留；写了非法值属手改/迁移残留，
			// 按迁移兼容逐行跳过 + 一条诊断，不整份报坏（v2 主账本仍严格，见上一分支）。
			const snapshotInvalid: string[] = [];
			for (const [index, entry] of rawTasks.tasks.entries()) {
				if (!isRecord(entry)) {
					throw new TaskLedgerCorruptError(paths.tasks, `record #${index + 1} is not an object`);
				}
				const taskId = typeof entry.taskId === "string" ? entry.taskId.trim() : "";
				if (!taskId) {
					throw new TaskLedgerCorruptError(paths.tasks, `record #${index + 1} is missing taskId`);
				}
				if (typeof entry.target !== "string" || !entry.target.trim()) {
					throw new TaskLedgerCorruptError(paths.tasks, `record #${index + 1} (taskId=${taskId}) is missing target`);
				}
				const state = entry.state === undefined ? "active" : entry.state;
				if (typeof state !== "string" || !state.trim() || !TASK_LEDGER_STATES.includes(state as TaskLifecycleState)) {
					snapshotInvalid.push(
						`record #${index + 1} (taskId=${taskId}) has invalid state: ${typeof state === "string" ? state : JSON.stringify(state)}`,
					);
					continue;
				}
				const lifted = liftLegacyJournal(paths, entry as unknown as StoredTask);
				map.set(lifted.taskId, { ...lifted, state: state as TaskLifecycleState });
			}
			if (snapshotInvalid.length > 0) options.onSnapshotFault?.(snapshotUnmergedMessage(paths, snapshotInvalid));
		}
	}

	// 旧包读坏/记录非法不能阻断主账本：照常返回已解析的部分，并给出可读诊断（同一份坏文件只报一次由调用方去重）。
	const legacy = readLegacyAssigned(paths);
	options.onLegacyRead?.(legacy);
	if (legacy.status === "parsed") {
		// 升级首读（旧版本写的 v2 头没有 `legacyMigrated`）：旧包里那些已结单/停止、v2 已删掉的行，
		// 只能靠结单历史（跨重启留存的独立证据）认出「迁入过且已终结」，不靠它就会在首读复活。
		// 只在存在孤儿行时才读历史：没有孤儿行就不碰这份文件。
		const orphans = legacy.records.filter((rec) => !map.has(rec.taskId) && !migrated.has(rec.taskId));
		if (orphans.length > 0) {
			const settled = settledTaskIds(paths);
			// 主账本压根不是 v2（文件不存在或还是 v1 旧快照）时，旧包是唯一真相源：根本不存在 v2 头的
			// 已迁移名单，这些行**不可能**已经迁入过 v2，合并它们本身就叫迁移，可以直接记账
			// （否则正常升级的旧包永远无法清理）。
			// 反之 v2 账本已存在（哪怕只是空表）就无法判断旧行迁没迁过，一律按「无迁移证据」保守处理。
			const firstMigration = tasksVersion !== 2;
			for (const rec of orphans) {
				if (settled.has(rec.taskId)) {
					migrated.add(rec.taskId);
					unverified.delete(rec.taskId);
				} else if (!firstMigration) {
					// 没有迁移证据：照常补回可见（P3 保持现状），但不盖章——盖章会让旧包失去修复依据。
					// 首次迁移不在此列：那些行会被下面的「可解析旧行全算已记账」一并记账。
					unverified.add(rec.taskId);
				}
			}
		}
		// 权威边界：v2 表里已经没有这条、但它已经迁入过（`migrated`）—— 那是结单/停活后被有意删掉的，
		// 保留的旧包不得把它复活；旧包只补从未迁入过的行。已在主表里的照旧交给 mergeLegacyAssigned 按版本规则处理。
		const pending = legacy.records.filter((rec) => map.has(rec.taskId) || !migrated.has(rec.taskId));
		mergeLegacyAssigned(map, pending, tasksVersion, paths.assignedTasks);
		// 本次看到的可解析旧行都算「已记账」：合并进去的和被 v2 真相源覆盖的都不会再迁移第二次。
		// 无凭据孤儿除外：它们只是被补回可见，从没被证明「迁入过」，写侧不得拿它们当证据。
		for (const rec of legacy.records) {
			if (unverified.has(rec.taskId)) continue;
			migrated.add(rec.taskId);
		}
		if (legacy.invalid.length > 0) {
			// 混合旧包（非法行 + 无凭据孤儿）只报一条诊断，但两类问题都得点名：
			// 否则用户看到「记录非法」就修，修好再读才发现「已丢失修复依据/未盖章」的孤儿，白跑一轮。
			const unproven = legacy.records.map((rec) => rec.taskId).filter((taskId) => unverified.has(taskId));
			options.onLegacyFault?.(legacyUnmergedMessage(paths, legacy.invalid, [], unproven));
		}
	} else if (legacy.status === "broken") {
		options.onLegacyFault?.(legacyBrokenMessage(paths, legacy.reason));
	}

	// 正文取自 `task.text`，`currentTask`/`get_task`/TUI 摘要都会拿它跑 `extractTaskGoal`（字符串切分）。
	// 缺字段或非字符串的记录不能带着原值流出去：一处没判就抛 TypeError，整块视图/入口直接崩。
	for (const [taskId, rec] of map) {
		if (typeof rec.text === "string") continue;
		map.set(taskId, { ...rec, text: normalizeLedgerText(rec.text) });
	}

	return { tasks: map, legacyMigrated: [...migrated], legacyUnverified: [...unverified] };
}

/** 只要任务表的调用方入口（旧包已迁移名单由写盘侧按需回读/透传，见 `TaskLedgerWriteOptions.legacyMigrated`）。 */
export function readTaskLedger(paths: StewardPaths, options: LegacyLedgerFaultSink = {}): Map<string, UnifiedTaskRecord> {
	return readTaskLedgerState(paths, options).tasks;
}

/**
 * 将统一任务账本原子写入 `tasks.json`（v2，含已迁移名单），并在**确认旧包已被成功解析且每条都已迁移**后
 * 清理旧 `assigned-tasks.json`。
 *
 * 删除是不可恢复的：读坏、version 不符、记录非法时一律保留字节并上报诊断 ——
 * 「解析失败 ⇒ 当成空包删掉」会让用户的旧工单在无人知晓的情况下永久消失。
 * 「完整合并」的判定：有本次读的凭据（`options.legacyRead`，即这张 map 就是那次读旧包读出来的）时，
 * 把旧包合并进去后又在 map 里缺席的记录只可能是被有意移除（停活/结单），可以直接清理；
 * 没凭据（调用方自备 map）则要求每条旧记录都在主表里，否则保留旧包。
 * 无凭据孤儿（`options.legacyUnverified`，本次读补回可见、从没被证明「迁入过」的行）既不当证据、
 * 也不触动删包：它们还在旧包里就保留旧包（那是唯一的修复依据），名单里不盖章。
 * 删之前还会核对旧包字节指纹是否仍是读取时那一份：读后被别人改过的旧包一律保留。
 */
export function writeTaskLedger(
	paths: StewardPaths,
	tasks: ReadonlyMap<string, UnifiedTaskRecord>,
	options: TaskLedgerWriteOptions = {},
): void {
	const legacy = options.legacyRead ?? readLegacyAssigned(paths);
	// 已迁移名单是持久证据：缺省时回读盘上 v2 头补齐，任何调用方都不会把它写丢（丢了就会让结单的单复活）。
	const priorMigrated = new Set(options.legacyMigrated ?? readMigratedHeader(paths));
	// 无凭据孤儿名单同样持久化：它们从没被证明「迁入过」，写侧既不能盖章，也不能凭它们删旧包。
	const unverified = new Set(options.legacyUnverified ?? readUnverifiedHeader(paths));
	for (const taskId of priorMigrated) unverified.delete(taskId);
	const evidence = new Set(priorMigrated);
	if (legacy.status === "parsed") {
		// 标记是「迁入过」的持久证据，只认两种来源：本次读凭据（这张 map 就是那次读旧包读出来的），
		// 或该行确实已经在主表里（已合并/已在 v2）。否则首写就会给从未合并的行盖上「已迁移」章，
		// 下一次两侧读取把它隐去、再写一次就删掉原包（丢活）。无凭据孤儿连这两种都不算：
		// 它们在主表里只是因为本次读把它们补回可见，把它当证据就是自我证明。
		for (const rec of legacy.records) {
			if (unverified.has(rec.taskId)) continue;
			if (options.legacyRead || tasks.has(rec.taskId)) evidence.add(rec.taskId);
		}
	}
	// 读不出来的旧包宁可让清单保持原样，也不能写伪造证据。
	writeJsonAtomic(paths.tasks, {
		version: 2,
		tasks: [...tasks.values()],
		...(evidence.size > 0 ? { legacyMigrated: [...evidence].sort() } : {}),
		...(unverified.size > 0 ? { legacyUnverified: [...unverified].sort() } : {}),
	});
	if (legacy.status === "absent") return;
	if (legacy.status === "broken") {
		options.onLegacyFault?.(legacyBrokenMessage(paths, legacy.reason));
		return;
	}
	// 无凭据孤儿不被证明迁入：旧包字节是它们唯一的修复依据，一律保留（名单不盖章、头不扩写）。
	// 与非法行同时先算出来，两类问题一起并进同一条诊断（否则非法行分支 return 会把「没有迁移证据」吞掉）。
	const unproven = legacy.records.map((rec) => rec.taskId).filter((taskId) => unverified.has(taskId));
	if (legacy.invalid.length > 0) {
		options.onLegacyFault?.(legacyUnmergedMessage(paths, legacy.invalid, [], unproven));
		return;
	}
	if (unproven.length > 0) {
		options.onLegacyFault?.(legacyUnverifiedMessage(paths, unproven));
		return;
	}
	if (!options.legacyRead) {
		// 没有读凭据 = 这张 map 不是这次读旧包读出来的：任何一条旧记录不在主表里就说明没合并过，删了就是丢活。
		// 已迁入过（名单里）的旧行不在主表里只可能是被有意删掉的；从未迁入过的行缺席才是「没合并」。
		const unmerged = legacy.records
			.map((rec) => rec.taskId)
			.filter((taskId) => !tasks.has(taskId) && !priorMigrated.has(taskId));
		if (unmerged.length > 0) {
			options.onLegacyFault?.(legacyUnmergedMessage(paths, [], unmerged));
			return;
		}
	}
	// 第二道门禁：旧包字节必须仍是读取时那一份。读后被追加/替换/删空的旧包一律保留（v2 已先落盘，不丢本次改动）。
	let fingerprint: string;
	try {
		fingerprint = createHash("sha256").update(readFileSync(paths.assignedTasks)).digest("hex");
	} catch {
		return;
	}
	if (fingerprint !== legacy.fingerprint) {
		options.onLegacyFault?.(legacyChangedMessage(paths));
		return;
	}
	try {
		rmSync(paths.assignedTasks, { force: true });
	} catch {
		// 旧文件清理失败不影响新账本一致性。
	}
}

/** 构造用于写入 `UnifiedTaskRecord.run` 的运行快照。 */
export function toRunSnapshot(
	pending: PendingTask & { sender: string; generation: number; acceptedAt: number; started?: TaskStart; reworkPrompt?: string; reworkWorktree?: WorktreeRecord; priorReportKey?: string },
	sessionId?: string,
): TaskRunSnapshot {
	return {
		...(sessionId ? { sessionId } : {}),
		sender: pending.sender,
		generation: pending.generation,
		acceptedAt: pending.acceptedAt,
		...(pending.started ? { started: pending.started } : {}),
		...(pending.isolate ? { isolate: true } : {}),
		...(pending.readOnly ? { readOnly: true } : {}),
		...(pending.files?.length ? { files: pending.files } : {}),
		...(pending.reworkPrompt ? { reworkPrompt: pending.reworkPrompt } : {}),
		...(pending.reworkWorktree ? { reworkWorktree: pending.reworkWorktree } : {}),
		...(pending.priorReportKey ? { priorReportKey: pending.priorReportKey } : {}),
	};
}

/** 账本未落盘的原因：锁忙（可重试）、读盘/解析损坏、写盘 IO 失败。 */
/**
 * 未落盘的原因：
 * - `busy`：锁一直被别的 Steward 进程占着，重试预算耗尽（回调一次都没执行）；
 * - `read`：账本读不出来或 JSON 损坏（fail-closed，回调一次都没执行）；
 * - `write`：回调执行了但写盘失败（内存不前进，内存与磁盘仍然一致）；
 * - `callback`：回调自身抛错（含回调内部抢锁被拒），不可能靠重试救回来。
 */
export type TaskLedgerUnpersistedReason = "busy" | "read" | "write" | "callback";

/**
 * `mutate` 的返回：要么真的落盘了并给出回调结果，要么明确说「没落盘 + 为什么」。
 *
 * 调用方必须按 `applied` 分支处理，不允许把 `{ applied: false }` 当成功用；
 * 只有 `closing`（进程正在退出，有意不落盘）会返回 `applied: true`。
 */
export type TaskStoreMutation<T> =
	| { applied: true; value: T }
	| { applied: false; reason: TaskLedgerUnpersistedReason };

/**
 * 账本本次未落盘的统一错误。
 *
 * `strict` 调用点（建单、已开工凭据、回滚删除、结单删除）必须拿到确定的失败，不能被
 * 「非 strict 降级」掩盖成一次成功；`cause` 保留原始的 `ProjectBusyError` 或 IO 错误，
 * 调用方据此判断是否值得重试。
 */
export class TaskLedgerUnpersistedError extends Error {
	readonly reason: TaskLedgerUnpersistedReason;

	constructor(reason: TaskLedgerUnpersistedReason, message: string, cause?: unknown) {
		super(message, cause === undefined ? undefined : { cause });
		this.name = "TaskLedgerUnpersistedError";
		this.reason = reason;
	}
}

/** 锁忙同步重试预算：5ms 间隔 × 约 100 次 ≈ 500ms（真实竞争通常只占一个写盘的几毫秒）。 */
export const TASK_LEDGER_RETRY_DEFAULTS = { attempts: 100, intervalMs: 5 } as const;

/** 同步睡眠：只阻塞本进程这几毫秒，比在同步读改写里塞 await 安全（锁回调必须是同步的）。 */
const sleepCell = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
	if (ms <= 0) return;
	Atomics.wait(sleepCell, 0, 0, ms);
}

/** `mutate` 的可选参数：关闭关闸、重试预算、告警落点都从这里注入。 */
export interface TaskStoreMutateOptions<T = unknown> {
	/** 写盘失败（含读坏、锁忙重试耗尽）直接抛 `TaskLedgerUnpersistedError`。 */
	strict?: boolean;
	/** 关闸后有意不再落盘：保持既有语义，不重试、不告警。 */
	closing?: boolean;
	/** 锁忙同步重试预算，覆盖构造期默认值（单测用它走快路径）。 */
	retry?: { attempts?: number; intervalMs?: number };
	/** 未落盘告警落点（宿主接到 `host.onWarning`）。 */
	onUnpersisted?: (message: string) => void;
	/**
	 * `writeTaskLedger` 成功且仍持有 `state.sqlite` 独占锁时同步执行（如原子 `renameSync` 报告与追加指标），
	 * 消除锁外盲覆写与跨文件竞态；回调异常不会回滚已落盘的账本，由调用方内部采集处理。
	 */
	afterWrite?: (value: T) => void;
	/**
	 * 回滚回调/写盘失败时仍在 `state.sqlite` 独占锁内执行（用于撤销本次回调已经落地的伴生文件），
	 * 绝不能在释放锁后补偿，否则会覆盖别人的后写。
	 */
	onFailure?: (error: unknown) => void;
}

/** 构造期依赖：单测可以注入告警回调与更短的重试预算。 */
export interface TaskStoreDeps {
	onUnpersisted?: (message: string) => void;
	/**
	 * 账本文件存在但读不出来（损坏/0 字节/缺字段）时上报一次。
	 *
	 * 与 `onUnpersisted` 分开：读坏不是「本次变更没落盘」，而是「现有盘上数据不可信」，
	 * 启动时就必须让用户看见，不能等到第一次写盘才暴露。
	 */
	onReadFault?: (message: string) => void;
	retry?: { attempts?: number; intervalMs?: number };
}

/**
 * 统一任务账本管理器：
 * - 单一真相源 `.pi/steward/tasks.json`（version=2）
 * - 跨前台按 `withStateLock` 同步读改写并同步本进程内存 Map
 *
 * 写盘的唯一合法顺序是：**拿锁 → 读盘 → 回调执行一次 → 写盘 → 成功后才同步内存**。
 * 所以内存永远只会收敛到「最近一次成功读/写的磁盘态」，不会出现「内存有、盘上无」的幽灵；
 * 任何一步失败都不写盘、也不动内存，只给出告警或抛错。
 */
export class TaskStore {
	readonly records = new Map<string, UnifiedTaskRecord>();
	private readonly paths: StewardPaths;
	private readonly deps: TaskStoreDeps;
	private statKey: string | undefined;
	/** 最近一次读盘失败的原因；成功读到后清空。`getTaskText` 等入口据此回可见错误而不是空账本。 */
	private readFaultError: Error | undefined;
	/** 已经上报过读坏的 `statKey`：同一份坏文件反复 reload 只告警一次。 */
	private readFaultKey: string | undefined;
	/** 旧包（`assigned-tasks.json`）告警去重：同一份坏/未合并旧包反复读只报一次，内容变了再报。 */
	private legacyFaultKey: string | undefined;
	/** v1 旧快照记录级非法 state 的告警去重：同一份 `tasks.json` 反复读只报一次，内容变了再报。 */
	private snapshotFaultKey: string | undefined;
	/** 同一条未落盘告警 5 秒内只报一次，避免一次锁忙把 20 多处调用点刷成告警风暴。 */
	private lastWarning: { message: string; at: number } | undefined;

	constructor(paths: StewardPaths, deps: TaskStoreDeps = {}) {
		this.paths = paths;
		this.deps = deps;
	}

	private currentStatKey(): string {
		return `${reportStatKey(this.paths.tasks)}|${reportStatKey(this.paths.assignedTasks)}`;
	}

	private syncMemory(next: Map<string, UnifiedTaskRecord>): void {
		this.records.clear();
		for (const [id, rec] of next) this.records.set(id, rec);
	}

	load(): void {
		this.reload(true);
	}

	/** 当前盘上账本是否处于「存在但读不出来」状态（undefined = 正常或尚无账本）。 */
	get readFault(): Error | undefined {
		return this.readFaultError;
	}

	/** 本进程是否至少成功读过一次账本（`statKey` 仅在成功读盘后推进）。读坏时用来区分「旧快照/曾读到空」与真正冷启动，不落盘。 */
	get hasLoadedLedger(): boolean {
		return this.statKey !== undefined;
	}

	private clearReadFault(): void {
		this.readFaultError = undefined;
		this.readFaultKey = undefined;
	}

	private reportReadFault(error: Error, statKey: string): void {
		this.readFaultError = error;
		// 同一份坏文件（statKey 不变）只报一次；修好或再坏一次（内容变化）会重新上报。
		if (this.readFaultKey === statKey) return;
		this.readFaultKey = statKey;
		this.deps.onReadFault?.(
			`Task ledger is corrupt; showing the last successfully read in-memory snapshot (possibly stale); the file on disk was left untouched: ${error.message}`,
		);
	}

	/**
	 * 旧包 `assigned-tasks.json` 读坏/未完整合并的告警：只与旧包自己的 statKey 去重。
	 *
	 * 与 `onReadFault` 共用宿主告警通道，但**不**写入 `readFaultError`：主账本本身仍然可读，
	 * 拿它当「整本账读不出来」会让 GET_TASK / 状态块误报故障快照。
	 */
	private reportLegacyFault(message: string): void {
		const key = reportStatKey(this.paths.assignedTasks);
		if (this.legacyFaultKey === key) return;
		this.legacyFaultKey = key;
		this.deps.onReadFault?.(message);
	}

	/**
	 * v1 旧快照里被迁移兼容跳过的行：只与 `tasks.json` 自己的 statKey 去重，且不写 `readFaultError`
	 * （其余行照常可读，拿它当「整本账读不出来」会让 GET_TASK / 状态块误报故障快照）。
	 */
	private reportSnapshotFault(message: string): void {
		const key = reportStatKey(this.paths.tasks);
		if (this.snapshotFaultKey === key) return;
		this.snapshotFaultKey = key;
		this.deps.onReadFault?.(message);
	}

	reload(force = false): void {
		const nextKey = this.currentStatKey();
		// 读坏时缓存命中也要重读：修复方式可能是「删掉坏文件/内容改回旧键」，键相同并不代表已恢复。
		if (!force && this.readFaultError === undefined && nextKey === this.statKey) return;
		try {
			const disk = readTaskLedger(this.paths, {
				onLegacyFault: (message) => this.reportLegacyFault(message),
				onSnapshotFault: (message) => this.reportSnapshotFault(message),
			});
			this.syncMemory(disk);
			this.statKey = nextKey;
			this.clearReadFault();
		} catch (error) {
			// 读盘失败时保留当前内存态（不静默清空），但绝不把它当「没有任务」：
			// 记录故障并上报，让启动告警 / get_task 回执都能看见；也不推进 statKey，
			// 否则同一文件状态下的后续普通 reload 会被缓存命中跳过、永远读不到恢复后的账本。
			this.reportReadFault(error instanceof Error ? error : new Error(String(error)), nextKey);
		}
	}

	mutate<T>(
		mutate: (tasks: Map<string, UnifiedTaskRecord>, markDirty: () => void) => T,
		options?: TaskStoreMutateOptions<T>,
	): TaskStoreMutation<T> {
		if (options?.closing) {
			// 关闸后有意不落盘（进程正在退出，盘上文件由下次启动重新读）：不重试、不告警。
			const value = mutate(this.records, () => {});
			options.afterWrite?.(value);
			return { applied: true, value };
		}
		const attempts = Math.max(0, options?.retry?.attempts ?? this.deps.retry?.attempts ?? TASK_LEDGER_RETRY_DEFAULTS.attempts);
		const intervalMs = Math.max(0, options?.retry?.intervalMs ?? this.deps.retry?.intervalMs ?? TASK_LEDGER_RETRY_DEFAULTS.intervalMs);
		let busy: ProjectBusyError | undefined;
		for (let attempt = 0; attempt <= attempts; attempt += 1) {
			if (attempt > 0) sleepSync(intervalMs);
			try {
				return this.commitOnce(mutate, options);
			} catch (error) {
				if (!(error instanceof ProjectBusyError)) {
					if (error instanceof TaskLedgerUnpersistedError && !options?.strict) {
						// 读坏、写坏、回调抛错：重试救不回来，直接告警降级 —— 但返回值明确写「没落盘」，
						// 调用方拿不到假结果。
						this.warn(options, error.message);
						return { applied: false, reason: error.reason };
					}
					throw error;
				}
				// 只有锁忙值得重试；读坏/写坏重试也没用，已经在上面的分支里抛出了。
				busy = error;
			}
		}
		const message = `task ledger is busy (another Steward process holds the lock); nothing was persisted this time, please retry later: ${busy?.message ?? ""}`;
		// strict 也要告警：调用方拿到的是一条可重试错误，用户/前台还需一条「这次真没落盘」的提示；
		// 只有 `closing` 是有意不落盘，永不告警。
		this.warn(options, message);
		if (options?.strict) throw new TaskLedgerUnpersistedError("busy", message, busy);
		// 非 strict：回调从未执行，内存账本也不前进 —— 与磁盘保持一致，不制造幽灵任务。
		return { applied: false, reason: "busy" };
	}

	/** 拿锁后的一次完整提交：读盘 → 回调一次 → 写盘 → 写成功后才同步内存。 */
	private commitOnce<T>(
		mutate: (tasks: Map<string, UnifiedTaskRecord>, markDirty: () => void) => T,
		options?: TaskStoreMutateOptions<T>,
	): TaskStoreMutation<T> {
		// `withStateLock` 的泛型要求回调同步且不可 thenable；这里把锁内结果当 unknown 收窄，再断言回 `T`。
		// TaskStore.mutate 外层已自带可配置重试循环，单次尝试显式传 timeoutMs: 0 避免重试与 busy_timeout 叠加放大。
		const committed = withStateLock(this.paths, (): unknown => {
			let disk: Map<string, UnifiedTaskRecord>;
			let legacyRead: LegacyAssignedRead | undefined;
			let legacyMigrated: string[] | undefined;
			let legacyUnverified: string[] | undefined;
			try {
				const ledger = readTaskLedgerState(this.paths, {
					onLegacyFault: (message) => this.reportLegacyFault(message),
					onSnapshotFault: (message) => this.reportSnapshotFault(message),
					onLegacyRead: (read) => {
						legacyRead = read;
					},
				});
				disk = ledger.tasks;
				legacyMigrated = ledger.legacyMigrated;
				legacyUnverified = ledger.legacyUnverified;
				// 本次读成功：无论之前报过什么读坏，都视为账本已恢复。
				this.clearReadFault();
			} catch (error) {
				// fail-closed：绝不拿本进程内存当基底整份覆盖。那会把另一个前台刚写的工单
				// （含 pending_review 与 lastReportText）连同回滚路线一起静默抹掉。
				throw new TaskLedgerUnpersistedError(
					"read",
					`Task ledger is corrupt; nothing was persisted this time: ${(error as Error).message}`,
					error,
				);
			}
			let dirty = false;
			// 回调可能改了记录却漏调 markDirty（71 处调用点全靠人工纪律，批量改多行时最易漏）。
			// 漏调时旧实现照样 syncMemory(disk) 并返回 applied:true：内存停在盘上旧值、盘上没写，
			// 调用方却拿着「已生效」继续跑。所以 `dirty` 只能当「疑似需要写」的提速提示，
			// 不是「是否落盘」的语义开关——回调前后快照一变就照常写盘。
			const before = JSON.stringify([...disk.entries()]);
			let result: T;
			try {
				result = mutate(disk, () => {
					dirty = true;
				});
			} catch (error) {
				// 回调**只能执行一次**：从回调里冒出来的锁忙绝不能被外层循环当成「没拿到锁」而
				// sleep 后重跑回调（那会让回调带着半截变更再执行一次）。统一归成不可重试的 callback 失败。
				try {
					options?.onFailure?.(error);
				} catch {
					// 补偿是尽力而为，保留原始回调错误。
				}
				if (error instanceof ProjectBusyError) {
					throw new TaskLedgerUnpersistedError(
						"callback",
						`task ledger callback failed to acquire the lock; nothing was persisted this time, please retry later: ${error.message}`,
						error,
					);
				}
				// 回调里的非锁错误（如 `insert` 的「任务 X 已存在」「…还有暂停的任务」）是调用方自己的
				// 业务失败，两种模式都原样上抛 —— 包装成持久化失败会被降级路径吞成静默。
				throw error;
			}
			if (!dirty && JSON.stringify([...disk.entries()]) !== before) dirty = true;
			if (dirty) {
				try {
					writeTaskLedger(this.paths, disk, {
						onLegacyFault: (message) => this.reportLegacyFault(message),
						...(legacyRead ? { legacyRead } : {}),
						...(legacyMigrated ? { legacyMigrated } : {}),
						...(legacyUnverified ? { legacyUnverified } : {}),
					});
				} catch (error) {
					try {
						options?.onFailure?.(error);
					} catch {
						// 补偿是尽力而为，保留原始写盘错误。
					}
					if (options?.strict) {
						throw new TaskLedgerUnpersistedError(
							"write",
							`task ledger write failed; nothing was persisted this time, please retry later: ${(error as Error).message}`,
							error,
						);
					}
					// 非 strict：一个字节都不改内存（内存与磁盘仍然一致），并明确返回「未应用」——
					// 回调确实执行过一次，但结果没落盘，调用方绝不能把它当成功。
					this.warn(options, `task ledger write failed; nothing was persisted this time, please retry later: ${(error as Error).message}`);
					return { applied: false, reason: "write" };
				}
			}
			// 只有真写进盘（或本就无需写）才同步内存：内存与磁盘一致只从这里收敛。
			this.syncMemory(disk);
			this.statKey = this.currentStatKey();
			if (options?.afterWrite) {
				try {
					options.afterWrite(result);
				} catch {
					// afterWrite 属于账本已提交后的同锁伴生落盘，异常由调用方内部采集，不伪造账本未落盘。
				}
			}
			return { applied: true, value: result };
		}, { timeoutMs: 0 });
		return committed as TaskStoreMutation<T>;
	}

	/** 一条未落盘告警：同一文案 5 秒内只打一次，避免刷屏。 */
	private warn(options: Pick<TaskStoreMutateOptions, "onUnpersisted"> | undefined, message: string): void {
		const onUnpersisted = options?.onUnpersisted ?? this.deps.onUnpersisted;
		if (!onUnpersisted) return;
		const now = Date.now();
		if (this.lastWarning && this.lastWarning.message === message && now - this.lastWarning.at < 5_000) return;
		this.lastWarning = { message, at: now };
		onUnpersisted(message);
	}

	get(taskId: string): UnifiedTaskRecord | undefined {
		return this.records.get(taskId);
	}

	ofMember(name: string): UnifiedTaskRecord[] {
		this.reload();
		const out: UnifiedTaskRecord[] = [];
		for (const rec of this.records.values()) {
			if (rec.target === name) out.push(rec);
		}
		return out;
	}

	all(): UnifiedTaskRecord[] {
		this.reload();
		return [...this.records.values()];
	}
}
