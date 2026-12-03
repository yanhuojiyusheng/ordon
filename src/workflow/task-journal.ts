import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { acquireProjectLock, withStateLock } from "../project/lock.js";
import { assertSafeName, reportFile, type StewardPaths } from "../project/paths.js";
import { readTaskLedger, writeTaskLedger, type UnifiedTaskRecord } from "./task-store.js";
import type { WorktreeRecord } from "./worktree.js";

/** 任务正文和派活时的汇报关系。 */
export interface PendingTask {
	target: string;
	text: string;
	assigner?: string;
	assignerGeneration?: number;
	assignerDepartment?: string;
	isolate?: boolean;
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

/** 取报告文件的轻量 stat 签名（writeFile + renameSync 每次换新 inode）。 */
export function reportStatKey(path: string): string {
	try {
		const stat = statSync(path);
		return `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
	} catch {
		return "missing";
	}
}

/** 判断某条在途任务是否已经写出本次结算报告。返工任务允许首轮报告已存在，直到报告文件变更才算本次已结算。 */
export function isTaskReportSettled(
	paths: StewardPaths,
	task: Pick<StoredTask, "taskId" | "reworkPrompt" | "reworkWorktree" | "priorReportKey">,
): boolean {
	const file = reportFile(paths, assertSafeName(task.taskId, "task id"));
	if (!existsSync(file)) return false;
	if (task.reworkPrompt || task.reworkWorktree) {
		return Boolean(task.priorReportKey && reportStatKey(file) !== task.priorReportKey);
	}
	return true;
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
		if (stored && !isTaskReportSettled(paths, stored)) out.push(stored);
	}
	return out;
}

export function updateTasks(paths: StewardPaths, update: (tasks: StoredTask[]) => StoredTask[]): void {
	withStateLock(paths, () => {
		const ledger = readTaskLedger(paths);
		const current: StoredTask[] = [];
		for (const rec of ledger.values()) {
			const stored = toStoredTask(rec);
			if (stored && !isTaskReportSettled(paths, stored)) current.push(stored);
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
				delete rec.run;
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
				...(task.files?.length ? { files: task.files } : {}),
				...(task.reworkPrompt ? { reworkPrompt: task.reworkPrompt } : {}),
				...(task.reworkWorktree ? { reworkWorktree: task.reworkWorktree } : {}),
				...(task.priorReportKey ? { priorReportKey: task.priorReportKey } : {}),
			};
			if (existing) {
				existing.generation = task.generation;
				existing.run = run;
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

		writeTaskLedger(paths, ledger);
	});
}

/** 同一个前台会话只能由一个 Pi 实例接管。等 rack 退出后释放。 */
export function lockTaskSession(paths: StewardPaths, sessionId: string): () => void {
	const key = createHash("sha256").update(sessionId).digest("hex");
	return acquireProjectLock(join(paths.locks, `session-${key}.sqlite`), "exclusive");
}
