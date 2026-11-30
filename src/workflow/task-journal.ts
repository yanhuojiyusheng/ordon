import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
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
	return raw.tasks.filter(({ taskId }) => !existsSync(reportFile(paths, assertSafeName(taskId, "task id"))));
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
