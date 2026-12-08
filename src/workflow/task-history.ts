import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ProjectBusyError, withPathLock, withStateLock } from "../project/lock.js";
import { replaceFileAtomic } from "../project/atomic-file.js";
import { legacyLogFile, type StewardPaths } from "../project/paths.js";
import { normalizeTaskTitle } from "./brief.js";
import { clipText } from "./report.js";
import { readTaskLedger } from "./task-store.js";
import type { TaskLifecycleState } from "./inject.js";
import type { TaskPlanSnapshot } from "./task-plan.js";

const MAX_TASK_HISTORY = 500;
const COMPACT_THRESHOLD_LINES = 600;
const MAX_TASK_TEXT = 2_000;
const MAX_SUMMARY_TEXT = 1_500;
/** 锁忙时的同步重试预算：5ms 间隔、总时长不超过 500ms（默认值，可注入覆盖）。 */
const LOCK_RETRY_BUDGET_MS = 500;
const LOCK_RETRY_INTERVAL_MS = 5;
/** 历史写盘只抢自己的短锁，不与花名册/任务账本的主 `state.sqlite` 互斥。 */
const HISTORY_LOCK_FILE = "task-history.sqlite";
/** 重试间隔下限：`Atomics.wait(…, 0)` 是空转，会把 CPU 烧在锁上。 */
const MIN_RETRY_INTERVAL_MS = 1;

export type TaskHistoryOutcome = "done" | "cancelled" | "stopped";

/** 已结单或停止的历史任务记录（持久化于 `.pi/steward/task-history.jsonl`）。 */
export interface TaskHistoryRecord {
	version: 1;
	taskId: string;
	assigner: string;
	assignerLabel: string;
	target: string;
	targetLabel: string;
	department: string;
	title?: string;
	parentTaskId?: string;
	rootTaskId?: string;
	text: string;
	outcome: TaskHistoryOutcome;
	createdAt: number;
	finishedAt: number;
	durationMs: number;
	closedBy: string;
	closedByLabel: string;
	worktreeBranch?: string;
	reportPath?: string;
	summary?: string;
}

/** 当前仍在途或待验收的任务快照（由 `tasks.json` + 运行时状态汇总，支持跨重启读取）。 */
export interface InFlightTaskRecord {
	taskId: string;
	assigner: string;
	assignerLabel: string;
	target: string;
	targetLabel: string;
	department: string;
	state: TaskLifecycleState;
	title?: string;
	parentTaskId?: string;
	rootTaskId?: string;
	text: string;
	createdAt: number;
	startedAt?: number;
	worktreeBranch?: string;
	reportPath?: string;
	reportedDone?: boolean;
	lastReportText?: string;
	plan?: TaskPlanSnapshot;
}

/** 主线程同步睡眠（Node 允许对 SharedArrayBuffer 调用 Atomics.wait）。 */
const retrySleepCell = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms: number): void {
	Atomics.wait(retrySleepCell, 0, 0, ms);
}

/** 历史条目落盘前按预算裁剪：先 trim 再交给代理对安全的 `clipText`（不越预算、不劈半个 emoji）。 */
function clipHistory(value: string, maxChars: number): string {
	return clipText(value.trim(), maxChars);
}

function isValidOutcome(value: unknown): value is TaskHistoryOutcome {
	return value === "done" || value === "cancelled" || value === "stopped";
}

function parseHistoryLine(line: string): TaskHistoryRecord | undefined {
	// 行首 BOM（写文件的人用的编辑器留下的）会让这一行整条解析失败：展示、压缩、父链回溯都会静默当它不存在。
	// 只剥行首那一个 BOM 字符，正文与其余行一个字节都不改。
	const text = line.charCodeAt(0) === 0xfeff ? line.slice(1) : line;
	if (!text.trim()) return undefined;
	try {
		const raw = JSON.parse(text) as Partial<TaskHistoryRecord>;
		if (!raw || typeof raw !== "object") return undefined;
		if (
			typeof raw.taskId !== "string" ||
			typeof raw.assigner !== "string" ||
			typeof raw.target !== "string" ||
			!isValidOutcome(raw.outcome) ||
			typeof raw.createdAt !== "number" ||
			typeof raw.finishedAt !== "number"
		) {
			return undefined;
		}
		return {
			version: 1,
			taskId: raw.taskId,
			assigner: raw.assigner,
			assignerLabel: typeof raw.assignerLabel === "string" && raw.assignerLabel ? raw.assignerLabel : raw.assigner,
			target: raw.target,
			targetLabel: typeof raw.targetLabel === "string" && raw.targetLabel ? raw.targetLabel : raw.target,
			department: typeof raw.department === "string" ? raw.department : "",
			...(normalizeTaskTitle(raw.title) ? { title: normalizeTaskTitle(raw.title) } : {}),
			...(typeof raw.parentTaskId === "string" && raw.parentTaskId.trim() ? { parentTaskId: raw.parentTaskId.trim() } : {}),
			...(typeof raw.rootTaskId === "string" && raw.rootTaskId.trim() ? { rootTaskId: raw.rootTaskId.trim() } : {}),
			text: typeof raw.text === "string" ? raw.text : "",
			outcome: raw.outcome,
			createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : raw.finishedAt,
			finishedAt: Number.isFinite(raw.finishedAt) ? raw.finishedAt : raw.createdAt,
			durationMs:
				typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs) && raw.durationMs >= 0
					? raw.durationMs
					: Math.max(0, raw.finishedAt - raw.createdAt),
			closedBy: typeof raw.closedBy === "string" && raw.closedBy ? raw.closedBy : raw.assigner,
			closedByLabel:
				typeof raw.closedByLabel === "string" && raw.closedByLabel
					? raw.closedByLabel
					: typeof raw.closedBy === "string" && raw.closedBy
						? raw.closedBy
						: raw.assigner,
			...(typeof raw.worktreeBranch === "string" && raw.worktreeBranch ? { worktreeBranch: raw.worktreeBranch } : {}),
			...(typeof raw.reportPath === "string" && raw.reportPath ? { reportPath: raw.reportPath } : {}),
			...(typeof raw.summary === "string" && raw.summary ? { summary: raw.summary } : {}),
		};
	} catch {
		return undefined;
	}
}

export interface AppendTaskHistoryOptions {
	/** 锁忙重试总预算（毫秒），默认 `LOCK_RETRY_BUDGET_MS`；单测可调小以压时间。 */
	retryBudgetMs?: number;
	/** 每次重试前的同步睡眠毫秒数，默认 `LOCK_RETRY_INTERVAL_MS`。 */
	retryIntervalMs?: number;
	/** 重试耗尽后的告警回调；不传时退回 `console.warn`（绝不静默）。 */
	onUnpersisted?: (message: string) => void;
}

function warnUnpersisted(options: AppendTaskHistoryOptions, message: string): void {
	if (options.onUnpersisted) {
		try {
			options.onUnpersisted(message);
		} catch {
			// 告警回调本身出错也不能阻断结单。
		}
		return;
	}
	console.warn(`[pi-steward] ${message}`);
}

/** 把非锁 IO 错误压成一行可判别的原因（code / errno / errcode / message）。 */
function describeError(error: unknown): string {
	const parts: string[] = [];
	if (error && typeof error === "object") {
		const fields = error as { code?: unknown; errno?: unknown; errcode?: unknown; message?: unknown };
		for (const key of ["code", "errno", "errcode"] as const) {
			const value = fields[key];
			if (value !== undefined && value !== null) parts.push(`${key}=${String(value)}`);
		}
		if (typeof fields.message === "string" && fields.message) parts.push(fields.message);
	}
	return parts.length ? parts.join(", ") : String(error);
}

/**
 * 追加一条已结单/停止的任务记录到 `.pi/steward/logs/task-history.jsonl`。
 *
 * 「追加 1 行 + 阈值压缩」整段都在同一把锁内（`paths.locks/task-history.sqlite`，只保任务历史、
 * 不与主 `state.sqlite` 互斥，因此不把历史写盘的同步延迟串进花名册/任务账本主链）：另一个进程
 * 的追加要么排在压缩前、要么排在 rename 之后，不会被「读全量→写 tmp→rename」覆盖掉（旧代码在
 * 锁外 rename，窗口内的追加会写进被替换的旧 inode 而永久丢失）。
 *
 * 锁忙（另一进程正持历史锁）时有界同步重试，间隔下限 1ms（`Atomics.wait(…, 0)` 会变成空转）；
 * 重试耗尽则明确告警后放弃本次写入。非锁的 IO 错误（EACCES/ENOSPC…）先告警再原样抛出。
 * 两条路径都不阻断结单、也不引入旁路状态。
 */
export function appendTaskHistory(
	paths: StewardPaths,
	record: TaskHistoryRecord,
	options: AppendTaskHistoryOptions = {},
): void {
	const summary = record.summary ? clipHistory(record.summary, MAX_SUMMARY_TEXT) : undefined;
	const normTitle = normalizeTaskTitle(record.title);
	const parentTaskId = record.parentTaskId?.trim() || undefined;
	const rootTaskId = record.rootTaskId?.trim() || undefined;
	const normalized: TaskHistoryRecord = {
		version: 1,
		taskId: record.taskId,
		assigner: record.assigner,
		assignerLabel: record.assignerLabel || record.assigner,
		target: record.target,
		targetLabel: record.targetLabel || record.target,
		department: record.department,
		...(normTitle ? { title: normTitle } : {}),
		...(parentTaskId ? { parentTaskId } : {}),
		...(rootTaskId ? { rootTaskId } : {}),
		text: clipHistory(record.text, MAX_TASK_TEXT),
		outcome: record.outcome,
		createdAt: record.createdAt,
		finishedAt: record.finishedAt,
		durationMs: Math.max(0, record.durationMs),
		closedBy: record.closedBy,
		closedByLabel: record.closedByLabel || record.closedBy,
		...(record.worktreeBranch ? { worktreeBranch: record.worktreeBranch } : {}),
		...(record.reportPath ? { reportPath: record.reportPath } : {}),
		...(summary ? { summary } : {}),
	};

	const line = `${JSON.stringify(normalized)}\n`;
	const budgetMs = Math.max(0, options.retryBudgetMs ?? LOCK_RETRY_BUDGET_MS);
	const intervalMs = Math.max(MIN_RETRY_INTERVAL_MS, options.retryIntervalMs ?? LOCK_RETRY_INTERVAL_MS);
	const deadline = Date.now() + budgetMs;

	let busy: ProjectBusyError | undefined;
	for (;;) {
		try {
			// 外部已有独立自旋重试循环（budgetMs），单次加锁用 timeoutMs: 0 避免与默认 500ms 锁等待叠加翻倍卡顿事件循环。
			withPathLock(paths, HISTORY_LOCK_FILE, () => {
				// 建目录也算写盘的一部分：放在锁内 + try 内，父路径不可建（ENOTDIR/EACCES）时才走
				// 下面的「先告警再抛」分支，而不是在锁外先抛、被调用点的静默 catch 吞掉。
				// `recursive: true` 幂等，重试时重复调用无害。
				mkdirSync(dirname(paths.taskHistory), { recursive: true });
				appendFileSync(paths.taskHistory, fileEndsWithNewline(paths.taskHistory) ? line : `\n${line}`, "utf8");
				compactTaskHistory(paths);
			}, { timeoutMs: 0 });
			return;
		} catch (error) {
			if (!(error instanceof ProjectBusyError)) {
				// 磁盘/权限等非锁错误：调用点会静默 catch，所以必须先把告警交出去再保持原有抛错行为。
				warnUnpersisted(
					options,
					`任务 ${record.taskId} 的结单历史写入 ${paths.taskHistory} 失败（非锁原因：${describeError(error)}）`,
				);
				throw error;
			}
			busy = error;
		}
		if (Date.now() >= deadline) break;
		sleepSync(intervalMs);
	}

	warnUnpersisted(
		options,
		`任务 ${record.taskId} 的结单历史未能写入 ${paths.taskHistory}（重试 ${budgetMs}ms 仍无法获取任务历史锁，已放弃本次写入）：${busy?.message ?? "锁被占用"}`,
	);
}

/** 检查非空 JSONL 文件末尾是否为 `\n`：仅 ENOENT/0 字节返回 true；任何异常或短读保守返回 false，宁可多一空行也不粘坏记录。 */
function fileEndsWithNewline(filePath: string): boolean {
	let size = 0;
	try {
		size = statSync(filePath).size;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
	if (size <= 0) return true;
	let fd: number | undefined;
	try {
		fd = openSync(filePath, "r");
		const buf = Buffer.allocUnsafe(1);
		const read = readSync(fd, buf, 0, 1, size - 1);
		return read === 1 && buf[0] === 0x0a;
	} catch {
		return false;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// 忽略关闭句柄异常。
			}
		}
	}
}

/** 数历史文件的换行字节数（读到该上限即提前停）：压缩判定不能把整本历史解码切分。 */
function countHistoryNewlines(filePath: string): number {
	const fd = openSync(filePath, "r");
	try {
		const chunk = Buffer.allocUnsafe(64 * 1024);
		let count = 0;
		for (;;) {
			const read = readSync(fd, chunk, 0, chunk.length, null);
			if (read <= 0) return count;
			for (let i = 0; i < read; i += 1) if (chunk[i] === 0x0a) count += 1;
			if (count > COMPACT_THRESHOLD_LINES) return count;
		}
	} finally {
		closeSync(fd);
	}
}

/** 超过阈值时把文件压缩到最近 `MAX_TASK_HISTORY` 条（需在调用方持有的任务历史锁内执行）。 */
function compactTaskHistory(paths: StewardPaths): void {
	try {
		// 追加路径每次都在锁内调用本函数，所以压缩判定必须是 O(行数) 的字节扫描，不能整本 UTF-8 解码 +
		// 切分成字符串数组：历史最多 ~3MB，旧写法单次持锁 p50 就 ~9ms，四个进程同时结单时这把短锁几乎
		// 一直被占着，后来的追加会在 500ms 重试预算里整轮落空（被放弃的结单历史）。
		// 换行数是非空行数的上界（空行会高估）；真正的阈值判定仍在 `compactTaskHistoryLocked()` 里按原文
		// 精确复核，两者不一致只多触发一次锁内复核，压缩语义不变。
		if (countHistoryNewlines(paths.taskHistory) <= COMPACT_THRESHOLD_LINES) return;
		// 加锁顺序固定为「历史锁 → state 锁」且 state 侧用 `timeoutMs: 0` 非阻塞：
		// 另一个前台正持有 state 锁做读改写的工单提交时，本轮压缩直接跳过（下次追加再压），
		// 绝不排队等待，否则会与「state 锁内写账本、锁外追加历史」的路径反向等待成环。
		// 拿锁后再读账本，保证保护集合基于与写盘同一时刻的已提交账本快照（避免读到落账前的旧快照，
		// 把刚挂接的活跃父单裁掉）。
		withStateLock(paths, () => compactTaskHistoryLocked(paths), { timeoutMs: 0 });
	} catch {
		// state 锁忙（或压缩失败）：本轮跳过压缩，不影响历史记录追加。
	}
}

/** 原子覆写历史文件并在写盘/rename 失败时清理半成品 `.tmp`，避免在 `logs/` 下遗留无主临时文件。 */
export function replaceTaskHistoryAtomic(targetPath: string, content: string): void {
	replaceFileAtomic(`${targetPath}.${process.pid}.tmp`, targetPath, (tmpPath) => {
		writeFileSync(tmpPath, content, "utf8");
	});
}

/** 真正执行裁剪（调用方已同时持有任务历史锁与 state 锁）。 */
function compactTaskHistoryLocked(paths: StewardPaths): void {
	const content = readFileSync(paths.taskHistory, "utf8");
	const lines = content.split(/\r?\n/).filter((line) => line.trim().length > 0);
	if (lines.length <= COMPACT_THRESHOLD_LINES) return;
	const kept: TaskHistoryRecord[] = [];
	for (const line of lines) {
		const parsed = parseHistoryLine(line);
		if (parsed) kept.push(parsed);
	}
	const keepIds = protectedAncestryIds(paths);
	// 账本不可读时无从判断活跃父链，宁可暂时超过阈值也不裁：等账本恢复后的下一轮再压缩。
	if (!keepIds) return;
	const recentFrom = Math.max(0, kept.length - MAX_TASK_HISTORY);
	const trimmed = kept.filter((row, index) => index >= recentFrom || keepIds.has(row.taskId));
	replaceTaskHistoryAtomic(paths.taskHistory, `${trimmed.map((item) => JSON.stringify(item)).join("\n")}\n`);
}

/**
 * 读取单个历史文件。
 *
 * - 文件不存在（含旧位置未迁移）：返回空数组，属于正常情况；
 * - `strict: true` 时读失败**抛出**，供结单守卫拒绝 fail-open（EISDIR/EACCES 等不能静默当成「没有历史」）；
 * - 默认宽松模式供展示路径使用，读失败退回空数组，不打断 TUI。
 */
function readHistoryFile(filePath: string, strict = false): TaskHistoryRecord[] {
	if (!existsSync(filePath)) return [];
	let raw = "";
	try {
		raw = readFileSync(filePath, "utf8");
	} catch (error) {
		if (strict) throw error;
		return [];
	}
	const out: TaskHistoryRecord[] = [];
	for (const line of raw.split(/\r?\n/)) {
		const parsed = parseHistoryLine(line);
		if (parsed) out.push(parsed);
	}
	return out;
}

/** 读取两处历史文件的全部行（旧位置在前、当前文件在后，保持旧 → 新顺序；`strict` 透传给单文件读取）。 */
function readAllHistoryRows(paths: Pick<StewardPaths, "root" | "taskHistory">, strict = false): TaskHistoryRecord[] {
	const legacy = legacyLogFile(paths, "task-history.jsonl");
	const legacyRows = legacy !== paths.taskHistory ? readHistoryFile(legacy, strict) : [];
	const currentRows = readHistoryFile(paths.taskHistory, strict);
	return legacyRows.length > 0 ? [...legacyRows, ...currentRows] : currentRows;
}

/** 读取 `.pi/steward/logs/task-history.jsonl`（兼容合并旧位置 `.pi/steward/task-history.jsonl`，旧 → 新顺序，默认最多返回最近 200 条）。 */
export function readTaskHistory(paths: Pick<StewardPaths, "root" | "taskHistory">, limit = 200): TaskHistoryRecord[] {
	if (limit <= 0) return [];
	const out = readAllHistoryRows(paths);
	return out.length > limit ? out.slice(-limit) : out;
}

/**
 * 读取全部任务历史（不截断）。
 *
 * 显式挂接/推导旧父单不能只看最近 200 条：历史一旦超过窗口，仍合法的旧父链会被误报
 * 「找不到指定的父任务」，`rootTaskId` 也会推成中间单而不是根。
 */
export function readTaskHistoryAll(paths: Pick<StewardPaths, "root" | "taskHistory">): TaskHistoryRecord[] {
	// 严格模式：读失败（EISDIR/EACCES…）抛出而不是静默当空历史。结单守卫与父链回溯依赖这里，
	// 静默退化成「历史里没有这条父单」会把仍在途的孙单漏判成非后代，进而 fail-open 放行结单。
	return readAllHistoryRows(paths, true);
}

/**
 * 落盘压缩时额外保留「活跃任务父链闭包」：活跃账本里每个 `parentTaskId` 沿历史（含旧位置文件）向上回溯到的已结单父单，
 * 即使落在最近 `MAX_TASK_HISTORY` 条之外也留在盘上，否则跨压缩后父链照样断。
 *
 * 锁复用结论：`readTaskLedger` 是无锁纯读（`tasks.json` 由 `writeJsonAtomic` 原子 rename，读到的必是完整快照），
 * 在任务历史锁内调用不会反向等 `state.sqlite`，两把锁之间不存在环，可安全复用。
 *
 * 返回 `undefined` 表示账本不可读：此时无法确定活跃父链，压缩必须保守跳过本轮，否则会把仍被活跃工单引用的
 * 已结单父单裁掉，恢复账本后结单守卫就查不到孙单（实测 601 行被裁到 500 行、中间父单永久丢失、finish 放跑）。
 */
function protectedAncestryIds(paths: StewardPaths): Set<string> | undefined {
	const keep = new Set<string>();
	try {
		// 父链回溯必须读「历史全量」并含旧位置文件（旧版本写在团队根目录的 task-history.jsonl）：
		// 只读当前 logs 文件时，链「活跃单 → 旧文件里的中间父 → 当前文件里的祖先」会在中间停住，祖先照样被裁。
		const historyById = new Map<string, TaskHistoryRecord>(readTaskHistoryAll(paths).map((row) => [row.taskId, row]));
		const ledger = readTaskLedger(paths);
		const liveIds = new Set(ledger.keys());
		for (const rec of ledger.values()) {
			let cursor = rec.parentTaskId?.trim();
			const seen = new Set<string>();
			// 活账本里的行自身仍在盘上（tasks.json），无需在历史里保护；只在历史段里向上收集闭包。
			while (cursor && !seen.has(cursor) && !liveIds.has(cursor)) {
				seen.add(cursor);
				keep.add(cursor);
				cursor = historyById.get(cursor)?.parentTaskId?.trim();
			}
		}
	} catch {
		// 账本不可读：保守延后压缩（本轮不裁），保住结单守卫对活跃父链的拦截；写历史本身不受影响。
		return undefined;
	}
	return keep;
}
