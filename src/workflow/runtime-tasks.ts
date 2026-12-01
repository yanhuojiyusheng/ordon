import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { withStateLock } from "../project/lock.js";
import { assertSafeName, reportFile, sessionFile } from "../project/paths.js";
import { resolveMemberModelConfig } from "../rack/model-spec.js";
import type { TaskOutcome } from "../rack/host.js";
import { authorize, locate } from "../team/authz.js";
import { writeJsonAtomic } from "../team/team.js";
import type { Member, MemberCost, MemberUsage, Role } from "../team/types.js";
import { findFileOverlaps } from "./brief.js";
import { buildSharedFact, recordFact } from "./facts.js";
import { MEMBER_TASK_MAX_CHARS, type TaskLifecycleState } from "./inject.js";
import { appendTaskMetric, usageDelta } from "./metrics.js";
import { makeTaskId, renderReport, summarizeReceipt, type SnapshotMemory } from "./report.js";
import {
	messageFrom,
	type AssignedTaskRecord,
	type FinishTaskResult,
	type QueuedTask,
	type ReloadTask,
	type RuntimeHost,
	type SendTalkResult,
	type TalkResult,
} from "./runtime-types.js";
import { lockTaskSession, readTasks, updateTasks, type StoredTask, type TaskStart } from "./task-journal.js";
import {
	diffWorkingTreeSnapshot,
	listChangedFiles,
	snapshotWorkingTree,
	type WorkingTreeSnapshot,
	type WorktreeRecord,
} from "./worktree.js";

/**
 * 任务生命周期与执行引擎控制器：
 * - 持久化未结单任务账本（`assigned-tasks.json`）
 * - 建单（含非写并行防死锁）、返工重绑 worktree、取消中止、结单
 * - 三阶段执行管道（工作区准备 → 触发拼装 → 结算落盘与兜底回执）
 */
export class TaskController {
	private readonly host: RuntimeHost;

	constructor(host: RuntimeHost) {
		this.host = host;
	}

	loadAssignedTasks(): void {
		try {
			if (!existsSync(this.host.paths.assignedTasks)) return;
			const raw = JSON.parse(readFileSync(this.host.paths.assignedTasks, "utf8")) as {
				version?: number;
				tasks?: AssignedTaskRecord[];
			};
			if (raw?.version !== 1 || !Array.isArray(raw.tasks)) return;
			for (const entry of raw.tasks) {
				if (!entry || typeof entry.taskId !== "string" || typeof entry.target !== "string") continue;
				if (!this.host.assignedTasks.has(entry.taskId)) {
					this.host.assignedTasks.set(entry.taskId, entry);
				}
			}
		} catch {
			// 账本损坏不阻塞启动。
		}
	}

	saveAssignedTasks(): void {
		if (this.host.closing) return;
		try {
			withStateLock(this.host.paths, () => {
				writeJsonAtomic(this.host.paths.assignedTasks, {
					version: 1,
					tasks: [...this.host.assignedTasks.values()],
				});
			});
		} catch {
			// 旁路持久化失败不阻断当前流程。
		}
	}

	assignedTasksOf(name: string): AssignedTaskRecord[] {
		const out: AssignedTaskRecord[] = [];
		for (const rec of this.host.assignedTasks.values()) {
			if (rec.target === name) out.push(rec);
		}
		return out;
	}

	cancelTasks(targets?: ReadonlySet<string>): number {
		let cancelled = 0;
		const cancelledIds = new Set<string>();
		for (const [taskId, task] of this.host.pending) {
			if (targets && !targets.has(task.target)) continue;
			this.host.pending.delete(taskId);
			this.host.concurrentTasks.delete(taskId);
			task.cancellation.abort();
			cancelledIds.add(taskId);
			cancelled += 1;
		}
		if (!this.host.stopped && !this.host.closing && cancelledIds.size > 0) {
			for (const entry of this.host.waitBarriers.notifyCancelled(cancelledIds)) {
				if (targets?.has(entry.owner)) continue;
				if (entry.owner === "boss") {
					this.host.deliverBossDirect(entry.text, false);
				} else {
					this.host.deliverMemberDirect(entry.owner, entry.text, { from: "steward" });
				}
			}
		}
		return cancelled;
	}

	async sendTalk(from: string, targetRaw: string, text: string): Promise<SendTalkResult> {
		this.host.reload();
		const cleanText = text.trim();
		if (!cleanText) return { ok: false, message: "talk 内容不能为空" };
		const verdict = authorize(this.host.team, { from, action: "talk", target: targetRaw });
		if (!verdict.ok) return { ok: false, message: verdict.reason ?? "talk refused" };

		const fromLabel = from === "boss" ? "boss" : this.host.codenameOf(from);
		if (targetRaw.trim() === "boss") {
			this.host.emitViz({
				kind: "message",
				from,
				fromLabel,
				to: "boss",
				toLabel: "boss",
				messageKind: "talk",
				summary: cleanText,
			});
			this.host.announceToBoss(`[talk from ${fromLabel}]\n${cleanText}`, false);
			return { ok: true, target: "boss", codename: "boss", message: "已将对话发送给 boss。" };
		}

		const target = locate(this.host.team, targetRaw);
		if (!target) return { ok: false, message: `找不到成员 "${targetRaw}"` };
		this.host.assertOpen(target.name);

		const reactivatedRecords: AssignedTaskRecord[] = [];
		for (const rec of this.host.assignedTasks.values()) {
			if (rec.target === target.name && rec.assigner === from && rec.state === "pending_review") {
				rec.state = "active";
				rec.reportedDone = false;
				reactivatedRecords.push(rec);
			}
		}
		const reactivated = reactivatedRecords.length > 0;
		if (reactivated) this.saveAssignedTasks();
		await this.host.syncMemberContext(target.name, reactivated);

		this.host.emitViz({
			kind: "message",
			from,
			fromLabel,
			to: target.name,
			toLabel: target.codename,
			messageKind: "talk",
			summary: cleanText,
		});

		// 隔离任务的返工必须重新切回原 worktree 执行，绝不能在主目录里改文件。
		const worktreeCandidate = (
			reactivatedRecords.length > 0
				? reactivatedRecords
				: this.assignedTasksOf(target.name).filter((rec) => rec.assigner === from && rec.state === "active")
		)
			.map((rec) => ({ rec, wt: this.host.worktreeOf(rec.taskId) }))
			.find((item): item is { rec: AssignedTaskRecord; wt: WorktreeRecord } => Boolean(item.wt && existsSync(item.wt.path)));

		const talkMessage = `[talk from ${fromLabel}]\n${cleanText}`;
		if (worktreeCandidate && this.host.pool.memberDir(target.name) !== worktreeCandidate.wt.path) {
			const { rec, wt } = worktreeCandidate;
			const reworkPending: QueuedTask = {
				...this.newPendingTask(target.name, rec.text, rec.assigner === "boss" ? undefined : rec.assigner, fromLabel, true),
				reworkPrompt: talkMessage,
				reworkWorktree: wt,
			};
			void this.queueTask(rec.taskId, reworkPending, rec.reportPath).catch(() => {});
		} else {
			void this.host.pool.insert(target.name, talkMessage).catch(() => {});
		}
		this.host.onChange();
		return {
			ok: true,
			target: target.name,
			codename: target.codename,
			message: `已发送对话给 ${target.codename}(${target.name})。`,
		};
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
		const codename = this.host.codenameOf(target);
		const actorLabel = actor === "boss" ? "boss" : this.host.codenameOf(actor);
		const reportPath = record?.reportPath ?? reportFile(this.host.paths, cleanId);

		this.host.assignedTasks.delete(cleanId);
		this.saveAssignedTasks();

		const wasConcurrent = this.host.concurrentTasks.delete(cleanId);
		if (outcome === "cancelled" && pendingJob) {
			const runningThisTask =
				!wasConcurrent &&
				(this.host.tracker.get(target)?.taskId === cleanId || this.host.worktrees.writers.get(cleanId) === target);
			const taskPromise = this.host.taskPromises.get(cleanId);
			pendingJob.cancellation.abort();
			this.host.pending.delete(cleanId);
			if (!this.host.stopped && !this.host.closing) {
				for (const entry of this.host.waitBarriers.notifyCancelled(new Set([cleanId]))) {
					if (entry.owner === "boss") {
						this.host.deliverBossDirect(entry.text, false);
					} else {
						this.host.deliverMemberDirect(entry.owner, entry.text, { from: "steward" });
					}
				}
			}
			if (runningThisTask) {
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
		}
		if (this.host.options.sessionId && !this.host.pending.has(cleanId)) {
			try {
				updateTasks(this.host.paths, (tasks) => tasks.filter((t) => t.taskId !== cleanId));
			} catch {
				// 账本清理失败不阻断结单。
			}
		}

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
					error: outcome === "cancelled" ? "cancelled by assigner" : undefined,
					startedAt: record?.createdAt ?? pendingJob?.acceptedAt ?? Date.now(),
					finishedAt: Date.now(),
					sessionFile: this.host.pool.sessionOf(target) ?? sessionFile(this.host.paths, target),
					selfEdits: this.host.planState.selfEditCount,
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

		const remainingForTarget = this.assignedTasksOf(target);
		await this.host.syncMemberContext(target, true);
		this.host.broadcastMemberContexts(false);

		const summaryNote = options.summary ? `：${options.summary}` : "";
		const actionLabel = outcome === "cancelled" ? "取消" : "验收结单";
		this.host.emitViz({
			kind: "message",
			from: actor,
			fromLabel: actorLabel,
			to: target,
			toLabel: codename,
			messageKind: "finish",
			ok: outcome === "done",
			taskId: cleanId,
			summary: `${actionLabel}${summaryNote}`,
		});

		const memberStatus = this.host.tracker.get(target)?.state ?? "idle";
		const notice = `[steward] 任务 ${cleanId} 已由 ${actorLabel} ${actionLabel}${summaryNote}。${remainingForTarget.length === 0 ? "当前已无剩余任务，可保持空闲。" : `当前仍有 ${remainingForTarget.length} 项在途任务（见最新状态块 [TASKS]）。`}`;
		if (this.host.team.members[target] && !this.host.stoppingMembers.has(target)) {
			if (memberStatus === "running" || (memberStatus === "waiting" && remainingForTarget.length > 0)) {
				void this.host.pool.insert(target, notice).catch(() => {});
			} else {
				void this.host.pool.say(target, notice).catch(() => {});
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
			message: `已${actionLabel} ${codename} 的任务 ${cleanId}（已从其 [TASKS] 状态块移除，报告：${reportPath}）。`,
		};
	}

	async insert(
		target: string,
		text: string,
		opts: { taskId?: string; assigner?: string; sender?: string; isolate?: boolean; files?: string[] } = {},
	): Promise<TalkResult> {
		this.host.reload();
		assertSafeName(target, "member name");
		if (!this.host.team.members[target]) {
			const known = Object.keys(this.host.team.members).join(", ") || "(none)";
			throw new Error(`unknown member "${target}"; team: ${known}`);
		}
		this.host.assertOpen(target);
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

		let taskFile: string | undefined;
		if (text.length > MEMBER_TASK_MAX_CHARS) {
			try {
				const tasksDir = join(this.host.paths.root, "tasks");
				mkdirSync(tasksDir, { recursive: true });
				const fullTaskPath = join(tasksDir, `${taskId}.md`);
				writeFileSync(fullTaskPath, text, "utf8");
				taskFile = `.pi/steward/tasks/${taskId}.md`;
			} catch {
				// 落盘失败不阻断派活。
			}
		}

		const concurrentNonWrite = !this.host.isWriteTask(target) && this.host.taskQueues.has(target);
		const initialState: TaskLifecycleState = this.host.isWriteTask(target) && this.host.taskQueues.has(target) ? "queued" : "active";
		this.host.assignedTasks.set(taskId, {
			taskId,
			target,
			assigner: opts.assigner ?? "boss",
			assignerLabel: fromLabel,
			assignerDepartment: assignerMember?.department,
			assignerGeneration: assignerMember?.generation,
			text,
			...(taskFile ? { taskFile } : {}),
			state: initialState,
			reportPath,
			createdAt: Date.now(),
		});
		this.saveAssignedTasks();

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

		if (concurrentNonWrite) {
			const pendingTask = this.newPendingTask(target, text, opts.assigner, opts.sender, opts.isolate, opts.files);
			this.host.pending.set(taskId, pendingTask);
			this.host.concurrentTasks.add(taskId);
			if (this.host.options.sessionId) {
				this.host.releaseTaskSession ??= lockTaskSession(this.host.paths, this.host.options.sessionId);
				const { cancellation: _cancellation, ...stored } = pendingTask;
				updateTasks(this.host.paths, (tasks) => (
					tasks.some((t) => t.taskId === taskId)
						? tasks
						: [...tasks, { ...stored, sessionId: this.host.options.sessionId!, taskId }]
				));
			}
			await this.host.syncMemberContext(target, true);
			if (!this.host.pending.has(taskId) || pendingTask.cancellation.signal.aborted) {
				return { taskId, target, reply: "", reportPath, ...(warnings.length ? { warnings } : {}) };
			}
			if (!this.host.taskQueues.has(target)) {
				this.host.concurrentTasks.delete(taskId);
				void this.queueTask(taskId, pendingTask, reportPath).catch(() => {});
			} else {
				const triggerText = messageFrom(opts.sender ?? fromLabel, `新增任务 ${taskId}（详情见下方最新状态块 [TASKS]）`);
				void this.host.pool.insert(target, triggerText).catch(() => {});
			}
			this.host.onChange();
			return { taskId, target, reply: "", reportPath, ...(warnings.length ? { warnings } : {}) };
		}

		void this.acceptTask(
			taskId,
			this.newPendingTask(target, text, opts.assigner, opts.sender, opts.isolate, opts.files),
			reportPath,
		).catch(() => {});
		void this.host.syncMemberContext(target, true).catch(() => {});
		return { taskId, target, reply: "", reportPath, ...(warnings.length ? { warnings } : {}) };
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
			.filter(({ taskId }) => !this.host.pending.has(taskId) && (!ids || ids.has(taskId)) && !existsSync(reportFile(this.host.paths, taskId)));
		const invalid = new Set(pending.filter((task) => !this.host.isCurrentTask(task)).map((task) => task.taskId));
		if (sessionId && invalid.size) updateTasks(this.host.paths, (tasks) => tasks.filter(({ taskId }) => !invalid.has(taskId)));
		for (const { taskId, ...task } of pending) {
			if (invalid.has(taskId)) continue;
			void this.queueTask(taskId, { ...task, cancellation: new AbortController(), resuming: true }, reportFile(this.host.paths, taskId)).catch(() => {});
		}
		return pending.length - invalid.size;
	}

	acceptTask(taskId: string, pending: QueuedTask, reportPath: string): Promise<void> {
		const { sessionId } = this.host.options;
		const verify = (tasks: StoredTask[]) => {
			if (tasks.some((task) => task.taskId === taskId)) throw new Error(`任务 ${taskId} 已存在`);
			if (this.host.hasPausedTask(pending.target, tasks)) throw new Error(`${pending.target} 还有暂停的任务，请回到原 Pi 会话说「继续」。`);
		};
		if (sessionId) {
			this.host.releaseTaskSession ??= lockTaskSession(this.host.paths, sessionId);
			const { cancellation: _cancellation, ...task } = pending;
			updateTasks(this.host.paths, (tasks) => {
				verify(tasks);
				return [...tasks, { ...task, sessionId, taskId }];
			});
		} else {
			verify(readTasks(this.host.paths));
		}
		return this.queueTask(taskId, pending, reportPath);
	}

	async executeTask(taskId: string, target: string, text: string, reportPath: string, assigner?: string, sender?: string): Promise<void> {
		this.host.assertOpen(target);
		if (this.host.pending.has(taskId)) throw new Error(`任务 ${taskId} 已存在`);
		await this.acceptTask(taskId, this.newPendingTask(target, text, assigner, sender), reportPath);
	}

	queueTask(taskId: string, pending: QueuedTask, reportPath: string): Promise<void> {
		const { target } = pending;
		this.host.pending.set(taskId, pending);
		const previous = this.host.taskQueues.get(target);
		if (!this.host.assignedTasks.has(taskId)) {
			const assigner = pending.assigner ?? "boss";
			const assignerMember = pending.assigner ? this.host.team.members[pending.assigner] : undefined;
			const assignerLabel = pending.sender === "user" && !pending.assigner
				? "你"
				: assigner === "boss"
					? "boss"
					: this.host.codenameOf(assigner);
			this.host.assignedTasks.set(taskId, {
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
			});
			this.saveAssignedTasks();
		}
		const tracked = (previous?.catch(() => {}) ?? Promise.resolve())
			.then(() => this.executeTaskBody(taskId, pending, reportPath))
			.finally(() => {
				if (this.host.pending.get(taskId) === pending) this.host.pending.delete(taskId);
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
		if (!active() || this.host.closing) return undefined;
		if (this.host.worktrees.isBound(target)) await this.host.releaseWorktree(target);
		while (active() && this.host.isWriteTask(target) && !pending.isolate && !pending.reworkWorktree && this.host.mainWriter) {
			await this.host.mainWriter;
		}
		this.host.reload();
		const member = this.host.team.members[target];
		if (!active() || this.host.closing || !member || (member.generation ?? 1) !== pending.generation) return undefined;

		const prior = pending.started;
		const savedCheckout = prior?.worktree;
		const existing = pending.reworkWorktree ?? (pending.resuming && (!prior || savedCheckout) ? this.host.worktreeOf(taskId) : undefined);
		if (!pending.reworkWorktree && savedCheckout && (existing?.path !== savedCheckout.path || existing.createdAt !== savedCheckout.createdAt)) {
			throw new Error(`无法恢复原任务的 worktree：${savedCheckout.path}`);
		}
		const startedAt = prior?.at ?? Date.now();
		this.host.tracker.begin(target, taskId);
		this.host.onChange();

		let isolation: ReturnType<RuntimeHost["isolateFor"]> = { isolation: false, reason: "" };
		let releaseMainWriter: (() => void) | undefined;
		try {
			if (this.host.isWriteTask(target) || existing) {
				const verdict = this.host.isolationVerdict(target, Boolean(pending.isolate || pending.reworkWorktree));
				this.host.worktrees.writers.set(taskId, target);
				if (existing || (!prior && verdict.isolation)) {
					isolation = this.host.isolateFor(taskId, target, verdict, existing);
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
					updateTasks(this.host.paths, (tasks) => tasks.map((task) => task.taskId === taskId ? { ...task, started } : task));
				}
				pending.started = started;
			}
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
	): { prompt: string; nextSnapshot: SnapshotMemory } {
		if (pending.reworkPrompt) {
			return {
				prompt: pending.reworkPrompt,
				nextSnapshot: { generation: member.generation ?? 1 },
			};
		}
		const trigger = prior
			? `继续原任务 ${taskId}（先核对中断前的操作结果，完整任务与背景见下方最新状态块 [TASKS]）`
			: `新增任务 ${taskId}（详情见下方最新状态块 [TASKS]）`;
		return {
			prompt: messageFrom(pending.sender, trigger),
			nextSnapshot: { generation: member.generation ?? 1 },
		};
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

		this.host.tracker.finish(target, error ? `last task failed: ${error}` : undefined);
		this.host.pending.delete(taskId);
		const assigned = this.host.assignedTasks.get(taskId);
		const alreadyReportedDone = assigned?.reportedDone === true;
		// 成员已用 report(done) 提交正式交付物时，原回合末尾的礼貌回复不得覆盖交付正文。
		const effectiveReply = alreadyReportedDone && assigned?.lastReportText?.trim() ? assigned.lastReportText : reply;
		if (assigned && !error) {
			assigned.state = "pending_review";
			if (!alreadyReportedDone && reply.trim()) assigned.lastReportText = reply;
			this.saveAssignedTasks();
		} else if (assigned && error) {
			assigned.lastReportText = `失败：${error}`;
			this.saveAssignedTasks();
		}
		void this.host.syncMemberContext(target, true).catch(() => {});

		const finishedAt = Date.now();
		const body = renderReport({
			taskId,
			member: target,
			task: text,
			reply: effectiveReply,
			error,
			startedAt,
			finishedAt,
			sessionFile: this.host.pool.sessionOf(target) ?? sessionFile(this.host.paths, target),
			selfEdits: this.host.planState.selfEditCount,
			outcome: alreadyReportedDone && effectiveReply !== reply ? { ...outcome, text: effectiveReply } : outcome,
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
			if (this.host.options.sessionId) {
				try {
					updateTasks(this.host.paths, (tasks) => tasks.filter((task) => task.taskId !== taskId));
				} catch {
					// 任务已结算，任务记录清理失败也继续投递回执。
				}
			}
			try {
				const afterUsage = this.host.usageOf(target);
				appendTaskMetric(this.host.paths, {
					version: 1,
					taskId,
					member: target,
					codename: this.host.codenameOf(target),
					role: input.memberRole,
					department: input.memberDepartment,
					status: outcome.status,
					startedAt,
					finishedAt,
					durationMs: Math.max(0, finishedAt - startedAt),
					usage: usageDelta(input.beforeUsage.usage, afterUsage.usage),
					cost: Math.max(0, afterUsage.cost - input.beforeUsage.cost),
					worktree: Boolean(record),
					retries: input.retries,
					...(input.memberModel ? { model: input.memberModel } : {}),
				});
			} catch {
				// 指标落盘失败不阻断回执投递。
			}
		}
		this.host.onChange();

		const summary = summarizeReceipt(reply, error, taskId, basename(reportPath));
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

	private async executeTaskBody(taskId: string, pending: QueuedTask, reportPath: string): Promise<void> {
		const { target, cancellation } = pending;
		const active = () => !this.host.stopped && !cancellation.signal.aborted && this.host.pending.get(taskId) === pending;
		if (!active() || this.host.closing) return;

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
			const prepared = await this.prepareTaskWorkspace(taskId, pending, active);
			if (!prepared) return;
			const { member, prior } = prepared;
			startedAt = prepared.startedAt;
			isolation = prepared.isolation;
			releaseMainWriter = prepared.releaseMainWriter;
			memberRole = member.role;
			memberDepartment = member.department;
			memberModel = resolveMemberModelConfig(member, this.host.config, this.host.defaultModel).model;
			beforeUsage = this.host.usageOf(target);

			const { prompt, nextSnapshot } = this.composeTaskPrompt(taskId, pending, member, prior);
			const assigned = this.host.assignedTasks.get(taskId);
			if (assigned) {
				assigned.state = "active";
				if (isolation.isolation) assigned.worktreeBranch = isolation.record.branch;
				this.saveAssignedTasks();
			}
			await this.host.syncMemberContext(target, true);
			if (isolation.isolation) await this.host.pool.setMemberDir(target, isolation.record.path, isolation.lockFile);
			else if (this.host.isWriteTask(target)) beforeMainTree = snapshotWorkingTree(this.host.cwd);
			if (!active()) return;
			try {
				outcome = await this.host.pool.runTask(
					target,
					prompt,
					this.host.config.taskTimeoutMs,
					cancellation.signal,
					this.host.config.maxTaskDurationMs,
				);
			} catch {
				if (!active()) return;
				retries += 1;
				this.host.tracker.markDead(target);
				outcome = await this.host.pool.runTask(
					target,
					prompt,
					this.host.config.taskTimeoutMs,
					cancellation.signal,
					this.host.config.maxTaskDurationMs,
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
					await this.host.releaseWorktree(target);
				} catch (error) {
					cleanupWarning = `成员目录未能复位：${(error as Error).message}。隔离目录仍受保护，待成员离开后再验收。`;
				}
			}
			this.host.worktrees.writers.delete(taskId);
			releaseMainWriter?.();
			if (
				(cancellation.signal.aborted || pending.settledByFinish) &&
				!this.host.stopped &&
				this.host.tracker.get(target)?.taskId === taskId
			) {
				this.host.tracker.finish(target, cancellation.signal.aborted ? "cancelled" : undefined);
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
		}
		if (this.host.stopped || this.host.closing || cancellation.signal.aborted) return;
		for (const otherId of [...this.host.concurrentTasks]) {
			const otherPending = this.host.pending.get(otherId);
			if (!otherPending || otherPending.target !== target) continue;
			this.host.concurrentTasks.delete(otherId);
			this.host.pending.delete(otherId);
			if (otherPending.cancellation.signal.aborted || this.host.closing || this.host.stopped) continue;
			const otherAssigned = this.host.assignedTasks.get(otherId);
			const otherReportPath = otherAssigned?.reportPath ?? reportFile(this.host.paths, otherId);
			this.settleTaskOutcome({
				taskId: otherId,
				pending: otherPending,
				reportPath: otherReportPath,
				startedAt: otherAssigned?.createdAt ?? otherPending.acceptedAt,
				memberRole,
				memberDepartment,
				memberModel,
				beforeUsage: this.host.usageOf(target),
				isolation: { isolation: false, reason: "" },
				beforeMainTree: undefined,
				outcome,
				cleanupWarning: undefined,
				retries: 0,
			});
		}
	}
}
