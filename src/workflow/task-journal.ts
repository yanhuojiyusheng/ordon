import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { acquireProjectLock, withStateLock } from "../project/lock.js";
import { assertSafeName, reportFile, type StewardPaths } from "../project/paths.js";
import { writeJsonAtomic } from "../team/team.js";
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

export function readTasks(paths: StewardPaths): StoredTask[] {
	let raw: { version?: number; tasks?: StoredTask[] };
	try {
		raw = JSON.parse(readFileSync(paths.tasks, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	if (raw?.version !== 1 || !Array.isArray(raw.tasks)) throw new Error(`无法读取任务记录：${paths.tasks}`);
	return raw.tasks.filter((task) => !isTaskReportSettled(paths, task));
}

export function updateTasks(paths: StewardPaths, update: (tasks: StoredTask[]) => StoredTask[]): void {
	withStateLock(paths, () => {
		writeJsonAtomic(paths.tasks, { version: 1, tasks: update(readTasks(paths)) });
	});
}

/** 同一个前台会话只能由一个 Pi 实例接管。等 rack 退出后释放。 */
export function lockTaskSession(paths: StewardPaths, sessionId: string): () => void {
	const key = createHash("sha256").update(sessionId).digest("hex");
	return acquireProjectLock(join(paths.locks, `session-${key}.sqlite`), "exclusive");
}
