import { existsSync, readFileSync, rmSync } from "node:fs";
import { withStateLock } from "../project/lock.js";
import { reportFile, type StewardPaths } from "../project/paths.js";
import { writeJsonAtomic } from "../team/team.js";
import type { TaskLifecycleState } from "./inject.js";
import { reportStatKey, type PendingTask, type StoredTask, type TaskStart } from "./task-journal.js";
import type { WorktreeRecord } from "./worktree.js";

/** 单条任务在途运行快照（仅在当前执行回合未落盘结算前存在；结单前任务本身保留在统一账本中）。 */
export interface TaskRunSnapshot {
	sessionId?: string;
	sender: string;
	generation: number;
	acceptedAt: number;
	started?: TaskStart;
	isolate?: boolean;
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
	text: string;
	taskFile?: string;
	state: TaskLifecycleState;
	worktreeBranch?: string;
	reportPath: string;
	lastReportText?: string;
	reportedDone?: boolean;
	createdAt: number;
	/** 执行者入册代次（避免跨文件 join）。 */
	generation?: number;
	/** 最近一次写入 metrics.jsonl 的状态，用于避免重复计费及补记提前结单的 done 指标。 */
	metricStatus?: "done" | "unknown" | "failed";
	/** 在途执行快照；回合落盘结算后清除，任务仍保留至 `finish_task` 结单。 */
	run?: TaskRunSnapshot;
}

type LegacyAssignedRecord = Omit<UnifiedTaskRecord, "generation" | "run">;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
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
			...(task.files?.length ? { files: task.files } : {}),
			...(task.reworkPrompt ? { reworkPrompt: task.reworkPrompt } : {}),
			...(task.reworkWorktree ? { reworkWorktree: task.reworkWorktree } : {}),
			...(task.priorReportKey ? { priorReportKey: task.priorReportKey } : {}),
		},
	};
}

function mergeLegacyAssigned(
	tasks: Map<string, UnifiedTaskRecord>,
	legacyTasks: readonly LegacyAssignedRecord[],
	tasksVersion: 0 | 1 | 2,
): void {
	for (const rec of legacyTasks) {
		const existing = tasks.get(rec.taskId);
		if (!existing) {
			tasks.set(rec.taskId, { ...rec });
			continue;
		}
		// v2 的 tasks.json 已经是统一真相源，不让残留的旧 assigned-tasks.json 覆盖更新的状态。
		if (tasksVersion === 2) continue;
		tasks.set(rec.taskId, {
			...rec,
			...(existing.generation !== undefined ? { generation: existing.generation } : {}),
			...(existing.run ? { run: existing.run } : {}),
		});
	}
}

/**
 * 读取统一任务账本：
 * - 支持 `tasks.json` v2（统一格式）与 v1（旧运行快照）；
 * - 若存在旧 `assigned-tasks.json`，自动合并迁移并在下次写盘时移除旧文件。
 */
export function readTaskLedger(paths: StewardPaths): Map<string, UnifiedTaskRecord> {
	const map = new Map<string, UnifiedTaskRecord>();
	let tasksVersion: 0 | 1 | 2 = 0;

	let rawTasks: { version?: number; tasks?: unknown[] } | undefined;
	try {
		rawTasks = JSON.parse(readFileSync(paths.tasks, "utf8")) as { version?: number; tasks?: unknown[] };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			throw new Error(`无法读取任务记录：${paths.tasks}`);
		}
	}

	if (rawTasks !== undefined) {
		if (!isRecord(rawTasks) || (rawTasks.version !== 1 && rawTasks.version !== 2) || !Array.isArray(rawTasks.tasks)) {
			throw new Error(`无法读取任务记录：${paths.tasks}`);
		}
		tasksVersion = rawTasks.version;
		if (rawTasks.version === 2) {
			for (const entry of rawTasks.tasks) {
				if (!isRecord(entry) || typeof entry.taskId !== "string" || typeof entry.target !== "string") continue;
				map.set(entry.taskId, entry as unknown as UnifiedTaskRecord);
			}
		} else {
			for (const entry of rawTasks.tasks) {
				if (!isRecord(entry) || typeof entry.taskId !== "string" || typeof entry.target !== "string") continue;
				const lifted = liftLegacyJournal(paths, entry as unknown as StoredTask);
				map.set(lifted.taskId, lifted);
			}
		}
	}

	if (existsSync(paths.assignedTasks)) {
		try {
			const rawAssigned = JSON.parse(readFileSync(paths.assignedTasks, "utf8")) as {
				version?: number;
				tasks?: LegacyAssignedRecord[];
			};
			if (rawAssigned?.version === 1 && Array.isArray(rawAssigned.tasks)) {
				const valid = rawAssigned.tasks.filter(
					(entry): entry is LegacyAssignedRecord =>
						Boolean(entry && typeof entry.taskId === "string" && typeof entry.target === "string"),
				);
				mergeLegacyAssigned(map, valid, tasksVersion);
			}
		} catch {
			// 旧账本损坏时不阻断主任务表。
		}
	}

	return map;
}

/** 将统一任务账本原子写入 `tasks.json`（v2），并清理已迁移的旧 `assigned-tasks.json`。 */
export function writeTaskLedger(paths: StewardPaths, tasks: ReadonlyMap<string, UnifiedTaskRecord>): void {
	writeJsonAtomic(paths.tasks, {
		version: 2,
		tasks: [...tasks.values()],
	});
	if (existsSync(paths.assignedTasks)) {
		try {
			rmSync(paths.assignedTasks, { force: true });
		} catch {
			// 旧文件清理失败不影响新账本一致性。
		}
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
		...(pending.files?.length ? { files: pending.files } : {}),
		...(pending.reworkPrompt ? { reworkPrompt: pending.reworkPrompt } : {}),
		...(pending.reworkWorktree ? { reworkWorktree: pending.reworkWorktree } : {}),
		...(pending.priorReportKey ? { priorReportKey: pending.priorReportKey } : {}),
	};
}

/**
 * 统一任务账本管理器：
 * - 单一真相源 `.pi/steward/tasks.json`（version=2）
 * - 跨前台按 `withStateLock` 同步读改写并同步本进程内存 Map
 */
export class TaskStore {
	readonly records = new Map<string, UnifiedTaskRecord>();
	private readonly paths: StewardPaths;
	private statKey: string | undefined;

	constructor(paths: StewardPaths) {
		this.paths = paths;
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

	reload(force = false): void {
		const nextKey = this.currentStatKey();
		if (!force && nextKey === this.statKey) return;
		try {
			const disk = readTaskLedger(this.paths);
			this.syncMemory(disk);
		} catch {
			// 读盘暂时失败时保留当前内存态，不静默清空。
		}
		this.statKey = nextKey;
	}

	mutate<T>(
		mutate: (tasks: Map<string, UnifiedTaskRecord>, markDirty: () => void) => T,
		options?: { strict?: boolean; closing?: boolean },
	): T {
		if (options?.closing) {
			return mutate(this.records, () => {});
		}
		let ran = false;
		let result!: T;
		let diskMap: Map<string, UnifiedTaskRecord> | undefined;
		try {
			withStateLock(this.paths, () => {
				try {
					diskMap = readTaskLedger(this.paths);
				} catch (error) {
					if (options?.strict) throw error;
					diskMap = new Map([...this.records.entries()].map(([id, rec]) => [id, { ...rec }]));
				}
				let dirty = false;
				result = mutate(diskMap, () => {
					dirty = true;
				});
				ran = true;
				if (dirty) {
					writeTaskLedger(this.paths, diskMap);
				}
				this.syncMemory(diskMap);
				this.statKey = this.currentStatKey();
			});
			return result;
		} catch (error) {
			if (options?.strict) throw error;
			if (!ran) {
				return mutate(this.records, () => {});
			}
			if (diskMap) this.syncMemory(diskMap);
			return result;
		}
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
