import { createHash } from "node:crypto";
import { lstatSync, type Stats } from "node:fs";
import { join } from "node:path";
import { acquireProjectLock, withStateLock } from "../project/lock.js";
import { assertSafeName, reportFile, type StewardPaths } from "../project/paths.js";
import {
	readTaskLedger,
	readTaskLedgerState,
	writeTaskLedger,
	type LegacyAssignedRead,
	type UnifiedTaskRecord,
} from "./task-store.js";
import type { WorktreeRecord } from "./worktree.js";

/** 任务正文和派活时的汇报关系。 */
export interface PendingTask {
	target: string;
	text: string;
	assigner?: string;
	assignerGeneration?: number;
	assignerDepartment?: string;
	isolate?: boolean;
	readOnly?: boolean;
	files?: string[];
}

export interface TaskStart {
	at: number;
	worktree?: Pick<WorktreeRecord, "path" | "createdAt">;
}

/** 按派活顺序保存未完成任务。模型等待及其计时只在内存里。 */
export interface StoredTask extends PendingTask {
	sessionId: string;
	taskId: string;
	sender: string;
	generation: number;
	acceptedAt: number;
	started?: TaskStart;
	/** 隔离任务返工时注入的对话正文（替代「新增任务」触发句）。 */
	reworkPrompt?: string;
	/** 隔离任务返工时复用的既有 worktree 记录。 */
	reworkWorktree?: WorktreeRecord;
	/** 返工开始前既有报告文件的 stat 签名，用于区分首轮报告与返工结算报告。 */
	priorReportKey?: string;
}

/**
 * 报告路径的 lstat：只有**可读的普通文件**才算报告。
 *
 * `reportPath` 被占成目录或是指向别处的符号链接时都返回 `undefined` —— 报告是用
 * `writeFile + renameSync` 落成的普通文件；目录的 ino/mtime/size 也能装成「报告已更新」，
 * 拿它当凭据会把还在跑的回合误结算成已交卷。`lstat` 不跟随链接，链接同样不算。
 */
function reportFileStat(path: string): Stats | undefined {
	try {
		const stat = lstatSync(path);
		return stat.isFile() ? stat : undefined;
	} catch {
		return undefined;
	}
}

/** 一次报告快照：同一份 lstat 既当「有可读普通文件」的证据，又给出 key 与 mtime。 */
export interface ReportSnapshot {
	key: string;
	mtimeMs: number;
}

/**
 * 取报告路径的单次 lstat 快照；目录/符号链接/stat 失败一律 `undefined`。
 *
 * 结算判定必须只用这一份快照：先验证存在性、再单独 stat 一次算 key 会留出窗口 ——
 * 文件恰好在两次 stat 之间消失时，第二次会给出 `"missing"` 与旧 `priorReportKey` 比成「已结算」。
 */
export function reportSnapshot(path: string): ReportSnapshot | undefined {
	const stat = reportFileStat(path);
	if (!stat) return undefined;
	return { key: `${stat.ino}:${stat.mtimeMs}:${stat.size}`, mtimeMs: stat.mtimeMs };
}

/** 取报告文件的轻量 stat 签名（writeFile + renameSync 每次换新 inode）；目录/链接/stat 失败一律 `"missing"`。 */
export function reportStatKey(path: string): string {
	return reportSnapshot(path)?.key ?? "missing";
}

/**
 * 判断某条在途任务是否已经写出本次结算报告。返工任务允许首轮报告已存在，直到报告文件变更才算本次已结算。
 *
 * 旧版账本（merge/窗口分支只写 `reworkPrompt`）没有 `priorReportKey` 基线：此时用报告写入时间与本轮起跑
 * 时间对照判定归属 —— 报告早于起跑必然是上一轮的旧报告（仍需重跑）；晚于起跑则是本轮已经交卷，不能
 * 再被 `resumeTasks` 误恢复成在途任务。
 */
export function isTaskReportSettled(
	paths: StewardPaths,
	task: Pick<
		StoredTask,
		"taskId" | "reworkPrompt" | "reworkWorktree" | "priorReportKey" | "acceptedAt" | "started"
	>,
): boolean {
	const file = reportFile(paths, assertSafeName(task.taskId, "task id"));
	// 只做一次 lstat 快照：它既证明「有可读普通文件」，又提供 key/mtime，避免两次 stat 之间文件消失
	// 导致 "missing" 与旧 priorReportKey 比成「已结算」。
	const snap = reportSnapshot(file);
	if (!snap) return false;
	if (task.reworkPrompt || task.reworkWorktree) {
		if (task.priorReportKey) return snap.key !== task.priorReportKey;
		return snap.mtimeMs > (task.started?.at ?? task.acceptedAt);
	}
	return true;
}

/**
 * 已交卷待验收：成员已用 `report(done)` 登记交付（账本行被翻成 `pending_review`）。
 *
 * 这种行上的 `run` / `worktreeClaim` 只能是**未回收的残留凭据**：交付登记与收尾是两步，任何一步被跳过
 * （返工轮尚未起跑就交卷、收尾被归属判定拒绝等）都会把它留在行上。它绝不能再当「在途」用 —— 否则
 * merge/drop/prune 被「任务 X 还未完成」永久拒绝，重启还会被 `resumeTasks` 当成未结算中断整轮重跑。
 *
 * 为什么看「报告文件在盘上」而不看它新旧：`isTaskReportSettled` 回答的是「收尾报告是否**本轮**落盘」，
 * 报告没刷新的返工轮残留恰好永远为假，而待验收的人已能凭 `lastReportText` 决定返工还是结单。
 * 但「根本没有报告文件」是另一回事 —— 那是收尾被中断（写失败/abort 还没补写），必须留在在途里让
 * `resumeTasks` 补一轮写报告，不能当成已交付。
 */
export function isDeliveredAwaitingReview(
	paths: StewardPaths,
	rec: Pick<UnifiedTaskRecord, "state" | "reportedDone" | "taskId" | "reportPath">,
): boolean {
	if (rec.state !== "pending_review" || rec.reportedDone !== true) return false;
	return reportSnapshot(rec.reportPath ?? reportFile(paths, rec.taskId)) !== undefined;
}

function toStoredTask(rec: UnifiedTaskRecord): StoredTask | undefined {
	const run = rec.run;
	if (!run?.sessionId) return undefined;
	return {
		taskId: rec.taskId,
		target: rec.target,
		text: rec.text,
		...(rec.assigner && rec.assigner !== "boss" ? { assigner: rec.assigner } : {}),
		...(rec.assignerGeneration !== undefined ? { assignerGeneration: rec.assignerGeneration } : {}),
		...(rec.assignerDepartment !== undefined ? { assignerDepartment: rec.assignerDepartment } : {}),
		...(run.isolate ? { isolate: true } : {}),
		...(run.readOnly || rec.readOnly ? { readOnly: true } : {}),
		...(run.files?.length ? { files: run.files } : {}),
		sessionId: run.sessionId,
		sender: run.sender,
		generation: run.generation ?? rec.generation ?? 1,
		acceptedAt: run.acceptedAt,
		...(run.started ? { started: run.started } : {}),
		...(run.reworkPrompt ? { reworkPrompt: run.reworkPrompt } : {}),
		...(run.reworkWorktree ? { reworkWorktree: run.reworkWorktree } : {}),
		...(run.priorReportKey ? { priorReportKey: run.priorReportKey } : {}),
	};
}

export function readTasks(paths: StewardPaths): StoredTask[] {
	const ledger = readTaskLedger(paths);
	const out: StoredTask[] = [];
	for (const rec of ledger.values()) {
		const stored = toStoredTask(rec);
		if (stored && !isDeliveredAwaitingReview(paths, rec) && !isTaskReportSettled(paths, stored)) out.push(stored);
	}
	return out;
}

/**
 * 清掉一份在途执行凭据（`run` 快照 + 无 sessionId 返工登记留下的 `worktreeClaim`）。
 *
 * 两者是同一凭据的两种落点，必须同时清除：否则旧 active 行会凭残留凭据永久挡住
 * prune / merge / drop（僵尸保护）。交卷、失败、停止、恢复清理、结单都走这里。
 */
export function clearTaskRun(rec: Pick<UnifiedTaskRecord, "run" | "worktreeClaim">): boolean {
	let changed = false;
	if (rec.run !== undefined) {
		delete rec.run;
		changed = true;
	}
	if (rec.worktreeClaim !== undefined) {
		delete rec.worktreeClaim;
		changed = true;
	}
	return changed;
}

export function updateTasks(paths: StewardPaths, update: (tasks: StoredTask[]) => StoredTask[]): void {
	withStateLock(paths, () => {
		// 同一把锁内读后写：把本次读旧包的凭据与已迁移名单一起交给写盘，
		// 完整合并后才能正常清理旧包，已删的行也不会被贴上新标记。
		let legacyRead: LegacyAssignedRead | undefined;
		const state = readTaskLedgerState(paths, {
			onLegacyRead: (read) => {
				legacyRead = read;
			},
		});
		const ledger = state.tasks;
		const current: StoredTask[] = [];
		for (const rec of ledger.values()) {
			const stored = toStoredTask(rec);
			if (stored && !isDeliveredAwaitingReview(paths, rec) && !isTaskReportSettled(paths, stored)) current.push(stored);
		}
		const next = update(current);
		const nextMap = new Map(next.map((task) => [task.taskId, task]));

		for (const [taskId, rec] of [...ledger]) {
			if (!rec.run?.sessionId) continue;
			if (nextMap.has(taskId)) continue;
			// 若该条记录没有进入 pending_review 且未交卷、也未保存正式交付结果，兼容旧「直接移除快照」语义整行删掉；
			// 否则只清除 run 快照，保留待验收工单。
			if (rec.state !== "pending_review" && !rec.reportedDone && !rec.lastReportText) {
				ledger.delete(taskId);
			} else {
				clearTaskRun(rec);
			}
		}

		for (const task of next) {
			const existing = ledger.get(task.taskId);
			const run = {
				sessionId: task.sessionId,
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
			};
			if (existing) {
				existing.generation = task.generation;
				existing.run = run;
				// 成员会话接跑后 `run` 就是凭据本体，不再留着无 sessionId 时的目录认领。
				delete existing.worktreeClaim;
			} else {
				ledger.set(task.taskId, {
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
					run,
				});
			}
		}

		writeTaskLedger(paths, ledger, {
			...(legacyRead ? { legacyRead } : {}),
			legacyMigrated: state.legacyMigrated,
			// 无凭据孤儿（旧包有、主表没有、结单历史也认不出）读过就得原样交回写盘：漏传会让写侧按
			// 「回读 v2 头」拿到空名单，再配上本次 `legacyRead` 凭据就把它们盖章成 `legacyMigrated`、
			// 顺带删掉旧包（孤儿唯一的修复依据跟着没）—— 这一步不可逆。
			...(state.legacyUnverified.length > 0 ? { legacyUnverified: state.legacyUnverified } : {}),
		});
	});
}

/** 同一个前台会话只能由一个 Pi 实例接管。等 rack 退出后释放。 */
export function lockTaskSession(paths: StewardPaths, sessionId: string): () => void {
	const key = createHash("sha256").update(sessionId).digest("hex");
	return acquireProjectLock(join(paths.locks, `session-${key}.sqlite`), "exclusive");
}
