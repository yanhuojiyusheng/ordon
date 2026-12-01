import { existsSync } from "node:fs";
import { acquireProjectLock, ProjectBusyError } from "../project/lock.js";
import type { StewardPaths } from "../project/paths.js";
import type { RackPool } from "../rack/host.js";
import type { Team } from "../team/types.js";
import { readTasks } from "./task-journal.js";
import {
	createWorktree,
	loadWorktrees,
	mergeStat,
	mergeWorktree,
	needsIsolation,
	removeWorktree,
	shouldIsolateTask,
	shouldKeepWorktree,
	worktreeLockFile,
	type WorktreeRecord,
} from "./worktree.js";

/**
 * 协调并行写任务的隔离 worktree：分配锁、切换目录、预览、合并与丢弃。
 */
export class WorktreeCoordinator {
	/** 已经开工的写任务（taskId → member name）。 */
	readonly writers = new Map<string, string>();
	/** 成员切入隔离目录前加锁，收到复位确认后才释放。 */
	private readonly boundWorktrees = new Map<string, () => void>();

	private readonly cwd: string;
	private readonly paths: StewardPaths;
	private readonly pool: RackPool;

	constructor(cwd: string, paths: StewardPaths, pool: RackPool) {
		this.cwd = cwd;
		this.paths = paths;
		this.pool = pool;
	}

	isBound(member: string): boolean {
		return this.boundWorktrees.has(member);
	}

	releaseAllLocks(): void {
		for (const release of this.boundWorktrees.values()) release();
		this.boundWorktrees.clear();
	}

	/** 判定当前目标是否需要建临时 worktree。 */
	isolationVerdict(
		target: string,
		pendingTasks: Iterable<{ target: string }>,
		isWriteTask: (name: string) => boolean,
		forceIsolate = false,
	): ReturnType<typeof needsIsolation> {
		let hasWriter = forceIsolate;
		if (!hasWriter) {
			for (const name of this.writers.values()) {
				if (name !== target) {
					hasWriter = true;
					break;
				}
			}
		}
		if (!hasWriter) {
			for (const task of pendingTasks) {
				if (task.target !== target && isWriteTask(task.target)) {
					hasWriter = true;
					break;
				}
			}
		}
		return needsIsolation({ root: this.cwd, hasWriter });
	}

	/** 按需要申请或复用隔离 checkout，并持共享锁防止其他进程清理。 */
	isolateFor(
		taskId: string,
		target: string,
		team: Team,
		verdict: ReturnType<typeof needsIsolation>,
		existing?: WorktreeRecord,
	): { isolation: false; reason: string } | { isolation: true; record: WorktreeRecord; lockFile: string; reason: string } {
		const isolate = shouldIsolateTask({ role: team.members[target]?.role, onlyWriteTask: true, hasWriter: verdict.isolation });
		const repo = existing?.root ?? verdict.repo;
		if (!repo || (!existing && !isolate)) return { isolation: false, reason: verdict.reason };
		const lockFile = worktreeLockFile(repo, taskId);
		const release = acquireProjectLock(lockFile, "shared");
		try {
			if (existing && !existsSync(existing.path)) throw new Error(`原任务的 worktree 已不存在：${existing.path}`);
			const record = existing ?? createWorktree({ root: repo, taskId, allowDirty: true });
			this.boundWorktrees.set(target, release);
			return { isolation: true, record, lockFile, reason: `已在临时 worktree 里隔离：${record.path}（分支 ${record.branch}）` };
		} catch (error) {
			release();
			throw error;
		}
	}

	async releaseWorktree(member: string): Promise<void> {
		const current = this.boundWorktrees.get(member);
		if (!current) return;
		await this.pool.setMemberDir(member, undefined);
		if (this.boundWorktrees.get(member) !== current) return;
		this.boundWorktrees.delete(member);
		current();
	}

	worktreeList(): WorktreeRecord[] {
		return loadWorktrees(this.cwd);
	}

	worktreeOf(taskId: string): WorktreeRecord | undefined {
		return this.worktreeList().find((record) => record.taskId === taskId);
	}

	inspectWorktree(taskId: string): { ok: boolean; message: string; diff?: string } {
		const record = this.worktreeOf(taskId);
		if (!record) return { ok: false, message: `任务 ${taskId} 没有隔离 checkout（它可能就在主目录跑的）` };
		if (!existsSync(record.path)) return { ok: false, message: `checkout 已不在 ${record.path}，剩余分支 ${record.branch} 可以单独检查或丢弃。` };
		const stat = mergeStat(record.path, record.baseCommit);
		return { ok: true, message: `worktree: ${record.path}\n分支: ${record.branch}（基线 ${record.base || "未知"}）\n${stat.summary}`, diff: stat.diff };
	}

	mergeWorktree(taskId: string): { ok: boolean; message: string } {
		return this.reviewWorktree(taskId, (record) => {
			const merged = mergeWorktree(record);
			if (!merged.ok) {
				const conflicts = merged.conflicting?.length ? `\n冲突文件：\n${merged.conflicting.map((f) => `- ${f}`).join("\n")}` : "";
				return {
					ok: false,
					message: `合并失败，现场保留在 ${record.root}（分支 ${record.branch}，worktree ${record.path}）：\n${merged.reason ?? "未知原因"}${conflicts}`,
				};
			}
			// 有未合并的交付物或无法确认清单时，留给用户从隔离目录取回。
			if (shouldKeepWorktree({ ok: merged.ignoredOk ?? true, files: merged.ignored ?? [] })) {
				const detected = merged.ignoredOk === false
					? "无法检测被忽略的交付物，已保留现场：以下信息不代表完整交付清单。"
					: `以下文件在被忽略的路径下，没有进入合并提交（共 ${merged.ignored?.length ?? 0} 项${merged.ignoredMore ? `，另有 ${merged.ignoredMore} 项未列出` : ""}）：`;
				const listed = (merged.ignored ?? []).map((file) => `- ${file}`).join("\n");
				return {
					ok: true,
					message: `已合并回 ${record.base}（${merged.commit ?? "?"}）。\n${detected}${listed ? `\n${listed}` : ""}\n隔离目录已保留：${record.path}（分支 ${record.branch}）。取回所需文件后，用 action=drop 清理。`,
				};
			}
			const cleaned = removeWorktree(record);
			return {
				ok: cleaned.ok,
				message: cleaned.ok
					? `已合并回 ${record.base}（${merged.commit ?? "?"}），worktree 与分支已清理。`
					: `已合并回 ${record.base}（${merged.commit ?? "?"}），但清理没干净：${cleaned.reason ?? "未知"}`,
			};
		});
	}

	discardWorktree(taskId: string): { ok: boolean; message: string } {
		return this.reviewWorktree(taskId, (record) => {
			const cleaned = removeWorktree(record);
			return cleaned.ok
				? { ok: true, message: `已丢弃 ${taskId} 的隔离 checkout（分支 ${record.branch}）` }
				: { ok: false, message: `清理失败（现场仍在 ${record.path}）：${cleaned.reason}` };
		});
	}

	private reviewWorktree(
		taskId: string,
		review: (record: WorktreeRecord) => { ok: boolean; message: string },
	): { ok: boolean; message: string } {
		const record = this.worktreeOf(taskId);
		if (!record) return { ok: false, message: `任务 ${taskId} 没有隔离 checkout` };
		let release: (() => void) | undefined;
		try {
			release = acquireProjectLock(worktreeLockFile(record.root, taskId), "exclusive");
			const current = this.worktreeOf(taskId);
			if (!current || current.path !== record.path || current.createdAt !== record.createdAt) {
				return { ok: false, message: `任务 ${taskId} 的隔离记录已变化，请刷新后重试。` };
			}
			if (readTasks(this.paths).some((task) => task.taskId === taskId)) {
				return { ok: false, message: `任务 ${taskId} 还未完成。请恢复原会话继续任务，或先停止该任务。` };
			}
			return review(current);
		} catch (error) {
			const message = error instanceof ProjectBusyError
				? `任务 ${taskId} 的隔离目录正在使用或验收，稍后再试。`
				: (error as Error).message;
			return { ok: false, message };
		} finally {
			release?.();
		}
	}
}
