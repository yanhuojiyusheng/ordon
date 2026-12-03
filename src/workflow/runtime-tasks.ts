import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { assertSafeName, reportFile, sessionFile } from "../project/paths.js";
import { resolveMemberModelConfig } from "../rack/model-spec.js";
import type { TaskOutcome } from "../rack/host.js";
import { authorize, isSuperiorOf, locate } from "../team/authz.js";
import { ZERO_USAGE, type Member, type MemberCost, type MemberUsage, type Role } from "../team/types.js";
import { findFileOverlaps } from "./brief.js";
import { buildSharedFact, recordFact } from "./facts.js";
import { MEMBER_TASK_MAX_CHARS, type TaskLifecycleState } from "./inject.js";
import { appendTaskMetric, usageDelta } from "./metrics.js";
import { appendTaskHistory } from "./task-history.js";
import { renderFullPlanDetail, renderPlanStepDetail } from "./plan.js";
import { makeTaskId, renderReport, summarizeReceipt, type SnapshotMemory } from "./report.js";
import {
	hasVisibleText,
	messageFrom,
	type AssignedTaskRecord,
	type FinishTaskResult,
	type QueuedTask,
	type ReloadTask,
	type RuntimeHost,
	type SendTalkResult,
	type TalkResult,
} from "./runtime-types.js";
import { safeStatusNote } from "./status.js";
import { readReportDigest } from "./suspend.js";
import type { BufferedReceipt } from "./wait-barrier.js";
import {
	isTaskReportSettled,
	lockTaskSession,
	readTasks,
	reportStatKey,
	type StoredTask,
	type TaskStart,
} from "./task-journal.js";
import { toRunSnapshot, type TaskStoreMutateOptions, type TaskStoreMutation } from "./task-store.js";
import {
	diffWorkingTreeSnapshot,
	inspectWorktreeValidity,
	listChangedFiles,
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
 * 任务生命周期与执行引擎控制器：
 * - 持久化统一未结单任务账本（`tasks.json` v2，跨前台按锁读改写）
 * - 建单（含非写并行防死锁）、返工重绑 worktree、取消中止、结单
 * - 三阶段执行管道（工作区准备 → 触发拼装 → 结算落盘与兜底回执）
 */
export class TaskController {
	private readonly host: RuntimeHost;

	constructor(host: RuntimeHost) {
		this.host = host;
	}

	loadAssignedTasks(): void {
		this.host.taskStore.load();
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
		options?: Omit<TaskStoreMutateOptions, "closing">,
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
		const ids = new Set<string>();
		for (const [taskId, task] of [...this.host.pending]) {
			if (!taskIds.has(taskId)) continue;
			this.host.pending.delete(taskId);
			this.host.concurrentTasks.delete(taskId);
			if (!task.cancellation.signal.aborted) {
				task.cancellation.abort();
				ids.add(taskId);
				cancelled += 1;
			}
		}
		if (!this.host.stopped && !this.host.closing && ids.size > 0) {
			for (const entry of this.host.waitBarriers.notifyCancelled(ids)) {
				if (entry.owner === "boss") this.host.deliverBossDirect(entry.text, false);
				else this.host.deliverMemberDirect(entry.owner, entry.text, { from: "steward" });
			}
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

	async sendTalk(from: string, targetRaw: string, text: string): Promise<SendTalkResult> {
		this.host.reload();
		if (!hasVisibleText(text)) return { ok: false, message: "talk 内容不能为空" };
		const cleanText = text.trim();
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
		if (this.host.isPaused) {
			return { ok: false, message: "团队当前已暂停，请先调用 resume 或 /steward resume 恢复工作后再向成员发消息。" };
		}

		const ownTasks = this.assignedTasksOf(target.name).filter(
			(rec) => rec.assigner === from && (rec.state === "pending_review" || rec.state === "active"),
		);
		const liveWorktree = (rec: AssignedTaskRecord): { rec: AssignedTaskRecord; wt: WorktreeRecord } | undefined => {
			const wt = this.host.worktreeOf(rec.taskId);
			return wt && existsSync(wt.path) ? { rec, wt } : undefined;
		};
		const mentioned = ownTasks.filter(
			(rec) =>
				mentionsIdentifier(cleanText, rec.taskId) ||
				(rec.worktreeBranch ? mentionsIdentifier(cleanText, rec.worktreeBranch) : false),
		);

		// 存量孤儿：账本 `state` 停在 active，但它背后那一个回合其实已经失败收尾了。
		// 三段同时成立才算孤儿：报告是 `failed`、本进程没有它的在途登记、tasks.json 里没有它的未结条目。
		const failedOrphans = new Set<string>();
		try {
			// `readTasks()` 已按 `isTaskReportSettled` 过滤：`priorReportKey` 与当前报告一致 ⇒ 那一轮尚未写出新报告 ⇒
			// 仍在途、留在结果里；报告 stat 已变（或非返工任务已有报告）⇒ 已结算、被滤掉。首轮旧报告属无效残留。
			const journalIds = new Set(readTasks(this.host.paths).map((task) => task.taskId));
			for (const rec of ownTasks) {
				if (rec.state !== "active" || this.host.pending.has(rec.taskId) || journalIds.has(rec.taskId)) continue;
				const digest = existsSync(rec.reportPath) ? readReportDigest(rec.reportPath) : {};
				if (digest.status === "failed") failedOrphans.add(rec.taskId);
			}
		} catch {
			// 读不到账本/报告时一律不判孤儿：宁可让派活人再发一次带 taskId 的 talk，也不把可能仍在跑的活重新排队。
		}

		let toReactivateIds: Set<string>;
		let worktreeCandidate: { rec: AssignedTaskRecord; wt: WorktreeRecord } | undefined;
		if (mentioned.length > 0) {
			const mentionedWts = mentioned
				.map(liveWorktree)
				.filter((item): item is { rec: AssignedTaskRecord; wt: WorktreeRecord } => Boolean(item));
			if (mentionedWts.length > 1) {
				const ids = mentionedWts.map((item) => item.rec.taskId).join("、");
				return {
					ok: false,
					message: `一次 talk 不能同时返工多个隔离任务（${ids}），请分开发送并在每条消息中只写明一个 taskId。`,
				};
			}
			toReactivateIds = new Set(
				mentioned.filter((rec) => rec.state === "pending_review" || failedOrphans.has(rec.taskId)).map((rec) => rec.taskId),
			);
			worktreeCandidate = mentionedWts[0];
		} else {
			const pendingReview = ownTasks.filter((rec) => rec.state === "pending_review");
			const activeTasks = ownTasks.filter((rec) => rec.state === "active");
			// scope 保留原口径（先看待验收，再落到全部 active），不能先剔掉真 active：
			// 否则孤儿与真 active 同在时，下面「含隔离 worktree 必须写明 taskId」的防错会被绕过。
			const scope = pendingReview.length > 0 ? pendingReview : activeTasks;
			const scopeWts = scope
				.map(liveWorktree)
				.filter((item): item is { rec: AssignedTaskRecord; wt: WorktreeRecord } => Boolean(item));
			if (scopeWts.length > 1 || (scopeWts.length === 1 && scope.length > 1)) {
				const ids = scope.map((rec) => rec.taskId).join("、");
				return {
					ok: false,
					message: `${target.codename}(${target.name}) 当前有多个待跟进任务（${ids}）且含隔离 worktree，请在 talk 正文中写明具体 taskId 再打回返工，避免写错 worktree。`,
				};
			}
			// 只有失败孤儿会被重派（真 active 不重排，否则会重复入队）；无需指名时同样受上面的歧义保护约束。
			toReactivateIds = new Set(
				scope
					.filter((rec) => rec.state === "pending_review" || (failedOrphans.has(rec.taskId) && !this.host.pending.has(rec.taskId)))
					.map((rec) => rec.taskId),
			);
			worktreeCandidate = scopeWts[0];
		}

		const reactivation = toReactivateIds.size > 0
			? this.mutateAssignedTasks((tasks, markDirty) => {
				const matched: AssignedTaskRecord[] = [];
				for (const id of toReactivateIds) {
					const rec = tasks.get(id);
					// 正常 `pending_review` 返工不看 pending：原轮未结束就先 report(done) 的单必须照样能被打回
					// （账本回 active、reportedDone=false，后续由 idleReactivated 决定要不要排队）。
					// 只有「存量 active 孤儿」这条新分支才要 `!pending`：那是另一前台正在跑的同 id，不能重派。
					const activeOrphan = rec?.state === "active" && failedOrphans.has(id);
					const reworkable = rec ? rec.state === "pending_review" || (activeOrphan && !this.host.pending.has(id)) : false;
					if (rec && rec.target === target.name && rec.assigner === from && reworkable) {
						rec.state = "active";
						rec.reportedDone = false;
						markDirty();
						matched.push({ ...rec });
					}
				}
				return matched;
			})
			: undefined;
		const reactivatedRecords: AssignedTaskRecord[] = reactivation?.applied ? reactivation.value : [];
		const reactivated = reactivatedRecords.length > 0;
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

		const talkMessage = `[talk from ${fromLabel}]\n${cleanText}`;
		const superior = isSuperiorOf(this.host.team, from, target);
		const talkStreaming: "steer" | "followUp" = superior ? "steer" : "followUp";
		// 1) 隔离任务的返工必须重新切回对应任务的原 worktree 执行，绝不能在主目录或其它任务的 worktree 里改文件。
		if (worktreeCandidate && this.host.pool.memberDir(target.name) !== worktreeCandidate.wt.path) {
			this.enqueueTrackedRework(target.name, worktreeCandidate.rec, fromLabel, talkMessage, worktreeCandidate.wt);
		} else if (reactivatedRecords.length > 0) {
			// 2) 普通（非隔离）工单被打回返工：原回合已结束（不在 pending）时同样走可恢复返工入队路径，
			// 落盘 tasks.json（带 priorReportKey）以便重启或 /reload 完整恢复并在完工时覆写报告。
			const idleReactivated = reactivatedRecords.filter((rec) => !this.host.pending.has(rec.taskId));
			const reworkWork = (idleReactivated.length === 0 || !this.host.taskQueues.has(target.name) || this.host.isWriteTask(target.name))
				? undefined
				: (() => {
					const reworks = new Map<string, { pending: QueuedTask; reportPath: string }>();
					for (const rec of idleReactivated) {
						const reworkPending: QueuedTask = {
							...this.newPendingTask(target.name, rec.text, rec.assigner === "boss" ? undefined : rec.assigner, fromLabel, false),
							reworkPrompt: talkMessage,
							priorReportKey: reportStatKey(rec.reportPath),
						};
						reworks.set(rec.taskId, { pending: reworkPending, reportPath: rec.reportPath });
						this.host.pending.set(rec.taskId, reworkPending);
					}
					if (this.host.options.sessionId) {
						this.host.releaseTaskSession ??= lockTaskSession(this.host.paths, this.host.options.sessionId);
						const sessionId = this.host.options.sessionId;
						this.mutateAssignedTasks((tasks, markDirty) => {
							for (const [taskId, { pending }] of reworks) {
								const rec = tasks.get(taskId);
								if (!rec) continue;
								rec.generation = pending.generation;
								rec.run = toRunSnapshot(pending, sessionId);
								markDirty();
							}
						});
					}
					return reworks;
				})();
			if (idleReactivated.length > 0 && !reworkWork) {
				for (const rec of idleReactivated) {
					this.enqueueTrackedRework(target.name, rec, fromLabel, talkMessage, undefined);
				}
			} else if (reworkWork && idleReactivated.length > 0) {
				let inserted = false;
				try {
					await this.host.pool.insert(target.name, talkMessage, undefined, talkStreaming);
					inserted = true;
				} catch {
					inserted = false;
				}
				for (const [taskId, { pending, reportPath }] of reworkWork) {
					// 插入期间被取消/结单的工单不挂 concurrentTasks、不再调度。
					if (!this.host.pending.has(taskId) || pending.cancellation.signal.aborted) continue;
					if (inserted && this.host.taskQueues.has(target.name)) {
						this.host.concurrentTasks.add(taskId);
					} else {
						void this.queueTask(taskId, pending, reportPath).catch(() => {});
					}
				}
			} else {
				void this.host.pool.insert(target.name, talkMessage, undefined, talkStreaming).catch(() => {});
			}
		} else if (!superior && target.role === "manager") {
			this.host.deliverSuperiorFollowUp(target.name, {
				text: talkMessage,
				kind: "receipt",
				from: fromLabel,
				department: target.department,
			});
		} else {
			void this.host.pool.insert(target.name, talkMessage, undefined, talkStreaming).catch(() => {});
		}
		this.host.onChange();
		return {
			ok: true,
			target: target.name,
			codename: target.codename,
			message: `已发送对话给 ${target.codename}(${target.name})。`,
		};
	}

	/** 统一入队可恢复的返工任务（隔离返工与普通主目录/只读返工共用），在统一账本中更新 run 并携带 priorReportKey。 */
	private enqueueTrackedRework(
		targetName: string,
		rec: AssignedTaskRecord,
		fromLabel: string,
		talkMessage: string,
		wt: WorktreeRecord | undefined,
	): void {
		const existingPending = this.host.pending.get(rec.taskId);
		if (
			existingPending &&
			!existingPending.started &&
			(wt ? existingPending.reworkWorktree?.path === wt.path : !existingPending.reworkWorktree)
		) {
			existingPending.reworkPrompt = existingPending.reworkPrompt
				? `${existingPending.reworkPrompt}\n\n${talkMessage}`
				: talkMessage;
			if (this.host.options.sessionId) {
				this.mutateAssignedTasks((tasks, markDirty) => {
					const row = tasks.get(rec.taskId);
					if (!row?.run) return;
					row.run.reworkPrompt = existingPending.reworkPrompt;
					markDirty();
				});
			}
			return;
		}
		const reworkPending: QueuedTask = {
			...this.newPendingTask(targetName, rec.text, rec.assigner === "boss" ? undefined : rec.assigner, fromLabel, Boolean(wt)),
			reworkPrompt: talkMessage,
			...(wt ? { reworkWorktree: wt } : {}),
			priorReportKey: reportStatKey(rec.reportPath),
		};
		if (this.host.options.sessionId) {
			this.host.releaseTaskSession ??= lockTaskSession(this.host.paths, this.host.options.sessionId);
			const sessionId = this.host.options.sessionId;
			this.mutateAssignedTasks((tasks, markDirty) => {
				const row = tasks.get(rec.taskId);
				if (row) {
					row.generation = reworkPending.generation;
					row.run = toRunSnapshot(reworkPending, sessionId);
					markDirty();
				} else {
					tasks.set(rec.taskId, {
						...rec,
						state: "active",
						reportedDone: false,
						generation: reworkPending.generation,
						run: toRunSnapshot(reworkPending, sessionId),
					});
					markDirty();
				}
			});
		}
		void this.queueTask(rec.taskId, reworkPending, rec.reportPath).catch(() => {});
	}

	getTaskText(options: { taskId?: string; section?: "all" | "plan" | "assigned" } = {}): string {
		this.host.reload();
		const resolveOwner = (owner: string): string => {
			const byName = this.host.team.members[owner];
			if (byName?.codename) return byName.codename;
			const draftMember = this.host.planState.draft?.members.find((m) => m.name === owner);
			return draftMember?.codename || owner;
		};
		const cleanId = options.taskId?.trim();
		if (cleanId) {
			if (cleanId.toLowerCase() === "goal") {
				const goal = this.host.planState.draft?.task ?? this.host.planState.task;
				return goal?.trim() ? `[GOAL]\n${goal.trim()}` : "当前没有设定任务目标。";
			}
			const stepDetail = renderPlanStepDetail(this.host.planState.draft, cleanId, resolveOwner);
			if (stepDetail) return stepDetail;
			const rec = this.host.assignedTasks.get(cleanId);
			if (rec) {
				const wt = rec.worktreeBranch ? `\nworktree：${rec.worktreeBranch}` : "";
				const last = rec.lastReportText ? `\n\n[LAST REPORT]\n${rec.lastReportText}` : "";
				return `[TASK ${rec.taskId}]\n状态：${rec.state}\n负责人：${this.host.codenameOf(rec.target)}\n派活人：${rec.assignerLabel}${wt}\n报告：${rec.reportPath}\n\n${rec.text}${last}`;
			}
			const pending = this.host.pending.get(cleanId);
			if (pending) {
				return `[TASK ${cleanId}]\n状态：active\n负责人：${this.host.codenameOf(pending.target)}\n派活人：${pending.sender}\n\n${pending.text}`;
			}
			return `找不到任务或计划步骤：${cleanId}`;
		}

		const section = options.section ?? "all";
		const parts: string[] = [];
		if (section === "all" || section === "plan") {
			parts.push(renderFullPlanDetail(this.host.planState.draft, resolveOwner, this.host.planState.task));
		}
		if (section === "all" || section === "assigned") {
			const members = Object.values(this.host.team.members);
			if (members.length > 0) {
				const byStatus = new Map(this.host.tracker.all().map((s) => [s.name, s]));
				const pendingByMember = new Map<string, string[]>();
				for (const rec of this.host.assignedTasks.values()) {
					if (rec.state !== "pending_review") continue;
					const list = pendingByMember.get(rec.target) ?? [];
					list.push(rec.taskId);
					pendingByMember.set(rec.target, list);
				}
				const statusLines = ["[TEAM STATUS]"];
				for (const member of [...members].sort((a, b) => a.name.localeCompare(b.name))) {
					const st = byStatus.get(member.name);
					const state = st?.state ?? "idle";
					const dept = member.department?.trim() || "直属";
					const job = st?.taskId ? ` · ${st.taskId}` : "";
					const reviews = pendingByMember.get(member.name) ?? [];
					const reviewPart = reviews.length > 0 ? ` · pending_review: ${reviews.join(", ")}` : "";
					const note = st ? safeStatusNote(st.note) : undefined;
					const notePart = note && !(state === "idle" && note === "last task failed") ? ` · ${note}` : "";
					statusLines.push(`- ${this.host.codenameOf(member.name)}(${member.role}) · ${dept} · ${state}${job}${reviewPart}${notePart}`);
				}
				parts.push(statusLines.join("\n"));
			}
			const assigned = [...this.host.assignedTasks.values()];
			if (assigned.length === 0) {
				parts.push("[ASSIGNED TASKS]\n当前没有未结单的成员工单。");
			} else {
				const lines = [`[ASSIGNED TASKS ${assigned.length}]`];
				for (const rec of assigned) {
					const wt = rec.worktreeBranch ? ` worktree=${rec.worktreeBranch}` : "";
					const summary = rec.text.replace(/\s+/g, " ").trim();
					const short = summary.length > 140 ? `${summary.slice(0, 139)}…` : summary;
					lines.push(`- ${rec.taskId} [${rec.state}] ${this.host.codenameOf(rec.target)} ← ${rec.assignerLabel}${wt} · ${short}`);
				}
				parts.push(lines.join("\n"));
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
		const record = this.host.assignedTasks.get(cleanId);
		const pendingJob = this.host.pending.get(cleanId);
		if (!record && !pendingJob) {
			if (actor === "boss") {
				const outcome = options.outcome === "cancelled" ? "cancelled" : "done";
				const step = this.host.planState.completeStep(cleanId, outcome);
				if (step) {
					const actionLabel = step.status === "skipped" ? "跳过" : "完成";
					const summaryNote = options.summary ? `（${options.summary}）` : "";
					const tail = step.remaining === 0 ? "所有计划步骤已完成。" : `剩余 ${step.remaining} 步待完成。`;
					const draftStep = this.host.planState.draft?.steps.find((s) => s.id === step.id);
					const ownerMember = draftStep?.owner ? this.host.team.members[draftStep.owner] : undefined;
					this.host.emitViz({
						kind: "message",
						from: "boss",
						fromLabel: "boss",
						to: ownerMember ? ownerMember.name : "system",
						toLabel: ownerMember ? ownerMember.codename : "steward",
						messageKind: "finish",
						ok: outcome === "done",
						taskId: step.id,
						summary: `计划步骤 ${step.id}（${step.title}）${actionLabel}${summaryNote}`,
					});
					this.host.onChange();
					return {
						ok: true,
						taskId: step.id,
						target: "boss",
						codename: "boss",
						outcome,
						message: `已将计划步骤 ${step.id}（${step.title}）标记为${actionLabel}${summaryNote}。${tail}`,
					};
				}
			}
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
					message: `无法取消任务 ${cleanId}：该任务正由另一个在线前台会话执行，当前前台无法跨进程中止；请回到原前台取消或使用 /steward stop。`,
				};
			}
		}

		try {
			this.mutateAssignedTasks((tasks, markDirty) => {
				if (tasks.delete(cleanId)) markDirty();
			}, { strict: true });
		} catch (error) {
			return {
				ok: false,
				message: `结单失败：无法写入任务账本（${(error as Error).message}），请稍后重试。`,
			};
		}

		const wasConcurrent = this.host.concurrentTasks.delete(cleanId);
		if (outcome === "cancelled" && pendingJob) {
			const runningThisTask =
				!wasConcurrent &&
				(this.host.tracker.get(target)?.taskId === cleanId || this.host.worktrees.writers.get(cleanId) === target);
			const taskPromise = this.host.taskPromises.get(cleanId);
			pendingJob.cancellation.abort();
			this.host.pending.delete(cleanId);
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
		// 显式结单（验收 done / 取消 cancelled）都要结算关注该工单的屏障，同一个成功终局位置只结算一次：
		// 屏障登记的是工单号，结单后回执不会再由成员回合送达，只能在这里收口。
		// 放在上面两条分支之外，是因为暂停或跨会话时工单已不在 pending（pendingJob === undefined）。
		if (!this.host.stopped && !this.host.closing) {
			const kind = outcome === "cancelled" ? "cancelled" : "done";
			for (const entry of this.host.waitBarriers.settle(new Set([cleanId]), kind)) {
				this.releaseBarrierEntry(entry, cleanId);
			}
		}

		const finishedAt = Date.now();
		const wt = this.host.worktreeOf(cleanId);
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
					// 取消会把状态写成 `failed`，`renderReport` 那时只认 `delivery`；不传就等于把正式交付正文抹成诊断串。
					// 但只认账本上的正式交付标志：失败回合留下的 `失败：…` 文案不是交付物，抬进 `## Result` 就是伪造正文。
					// 判据用标志而不是文案前缀；`finalReply` 也不能用，它带着 `[验收结单 · …]` 验收尾注。
					delivery: record?.reportedDone === true ? record.lastReportText?.trim() || undefined : undefined,
					error: outcome === "cancelled" ? "cancelled by assigner" : undefined,
					startedAt: record?.createdAt ?? pendingJob?.acceptedAt ?? finishedAt,
					finishedAt,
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

		// 若本工单尚未在 metrics.jsonl 记录为 done（例如上级在回合结束前提前 finish_task、并发任务经 report(done) 摘除、
		// 或前置轮次曾记为 failed/unknown 后由上级直接验收通过），在此补记 done 指标；已记过前置轮次或无基线时使用零用量，避免重复计费。
		if (!this.host.closing && outcome === "done" && record?.metricStatus !== "done") {
			try {
				const baseline = pendingJob?.metricBaseline;
				const member = this.host.team.members[target];
				const startedAt =
					baseline?.startedAt ??
					pendingJob?.started?.at ??
					record?.run?.started?.at ??
					record?.createdAt ??
					pendingJob?.acceptedAt ??
					finishedAt;
				const role: Role = baseline?.memberRole ?? member?.role ?? "worker";
				const department = baseline?.memberDepartment ?? member?.department ?? record?.assignerDepartment ?? "";
				const model =
					baseline?.memberModel ??
					(member ? resolveMemberModelConfig(member, this.host.config, this.host.defaultModel).model : undefined);
				const shouldMeasureDelta = record?.metricStatus === undefined && baseline !== undefined;
				const afterUsage = shouldMeasureDelta ? this.host.usageOf(target) : undefined;
				const usage = shouldMeasureDelta && afterUsage
					? usageDelta(baseline.beforeUsage.usage, afterUsage.usage)
					: { ...ZERO_USAGE };
				const cost = shouldMeasureDelta && afterUsage
					? Math.max(0, afterUsage.cost - baseline.beforeUsage.cost)
					: 0;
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
					durationMs: Math.max(0, finishedAt - startedAt),
					usage,
					cost,
					worktree: baseline?.worktree ?? Boolean(record?.worktreeBranch || wt),
					retries: 0,
					...(model ? { model } : {}),
				});
			} catch {
				// 指标落盘失败不阻断结单。
			}
		}

		if (!this.host.closing) {
			try {
				const createdAt = record?.createdAt ?? pendingJob?.acceptedAt ?? finishedAt;
				const assignerLabel =
					assigner === "boss"
						? "boss"
						: assigner === "user"
							? "用户"
							: this.host.team.members[assigner]
								? this.host.codenameOf(assigner)
								: record?.assignerLabel || assigner;
				const worktreeBranch = record?.worktreeBranch ?? wt?.branch;
				const summaryText = options.summary?.trim() || record?.lastReportText?.trim() || undefined;
				appendTaskHistory(this.host.paths, {
					version: 1,
					taskId: cleanId,
					assigner,
					assignerLabel,
					target,
					targetLabel: codename,
					department: this.host.team.members[target]?.department ?? record?.assignerDepartment ?? "",
					text: record?.text ?? pendingJob?.text ?? "",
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
			summary: `${actionLabel} ${cleanId}（已移出任务目录）${summaryNote}`,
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

		let worktreeHint = "";
		if (wt) {
			const validity = inspectWorktreeValidity(wt);
			if (outcome === "cancelled") {
				worktreeHint = validity.valid
					? `\n[worktree] 任务已取消，关联隔离目录 ${wt.path}（分支 ${wt.branch || "无"}）仍有现场（${validity.reason}），确认无需保留请调用 worktree({ action: "drop", taskId: "${cleanId}" }) 清理。`
					: `\n[worktree] 关联隔离目录 ${wt.path}（分支 ${wt.branch || "无"}）已无效（${validity.reason}），请调用 worktree({ action: "drop", taskId: "${cleanId}" }) 或 worktree({ action: "prune" }) 清理。`;
			} else if (!validity.valid) {
				worktreeHint = `\n[worktree] 关联隔离目录 ${wt.path}（分支 ${wt.branch || "无"}）已无效（${validity.reason}），请调用 worktree({ action: "drop", taskId: "${cleanId}" }) 或 worktree({ action: "prune" }) 清理。`;
			} else if (actor === "boss") {
				worktreeHint = `\n[worktree] 关联隔离目录 ${wt.path}（分支 ${wt.branch || "无"}）仍有未合入内容（${validity.reason}），请用 worktree({ action: "show" | "merge" | "drop", taskId: "${cleanId}" }) 处理。`;
			} else {
				worktreeHint = `\n[worktree] 关联隔离目录 ${wt.path}（分支 ${wt.branch || "无"}）仍有未合入内容（${validity.reason}），请上报 boss 验收合并；若确认废弃可调用 worktree({ action: "drop", taskId: "${cleanId}" }) 清理。`;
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
			message: `已${actionLabel} ${codename} 的任务 ${cleanId}（已从其 [TASKS] 状态块移除，报告：${reportPath}）。${worktreeHint}`,
		};
	}

	async insert(
		target: string,
		text: string,
		opts: { taskId?: string; assigner?: string; sender?: string; isolate?: boolean; files?: string[] } = {},
	): Promise<TalkResult> {
		this.host.reload();
		if (!text.trim()) throw new Error("任务正文不能为空");
		assertSafeName(target, "member name");
		if (!this.host.team.members[target]) {
			const known = Object.keys(this.host.team.members).join(", ") || "(none)";
			throw new Error(`unknown member "${target}"; team: ${known}`);
		}
		this.host.assertOpen(target);
		if (this.host.isPaused) {
			throw new Error("团队当前已暂停，请先调用 resume 或 /steward resume 恢复工作后再派活。");
		}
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

		// 第一轮预检：只读盘上账本，不构造 pendingTask、不写任何东西。
		if (this.host.hasPausedTask(target)) throw new Error(`${target} 还有暂停的任务，请回到原 Pi 会话说「继续」。`);
		const concurrentNonWrite = !this.host.isWriteTask(target) && this.host.taskQueues.has(target);
		const initialState: TaskLifecycleState = this.host.isWriteTask(target) && this.host.taskQueues.has(target) ? "queued" : "active";
		const pendingTask = this.newPendingTask(target, text, opts.assigner, opts.sender, opts.isolate, opts.files);

		let running: Promise<void> | undefined;
		let taskFile: string | undefined;
		let taskFilePath: string | undefined;
		let assignedWritten = false;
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
				if (activeRuns.some((task) => task.taskId === taskId)) throw new Error(`任务 ${taskId} 已存在`);
				if (this.host.hasPausedTask(pendingTask.target, activeRuns)) {
					throw new Error(`${pendingTask.target} 还有暂停的任务，请回到原 Pi 会话说「继续」。`);
				}
				if (text.length > MEMBER_TASK_MAX_CHARS) {
					try {
						const tasksDir = join(this.host.paths.root, "tasks");
						mkdirSync(tasksDir, { recursive: true });
						taskFilePath = join(tasksDir, `${taskId}.md`);
						writeFileSync(taskFilePath, text, "utf8");
						taskFile = `.pi/steward/tasks/${taskId}.md`;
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
					text,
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

		if (!concurrentNonWrite) {
			// 登记已在上面同步完成（失败就在登记那里抛出去）；回合本身在后台跑，不 await 整张工单。
			announce();
			void this.host.syncMemberContext(target, true).catch(() => {});
			return { taskId, target, reply: "", reportPath, ...(warnings.length ? { warnings } : {}) };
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
			return { taskId, target, reply: "", reportPath, ...(warnings.length ? { warnings } : {}) };
		}
		if (this.host.assignedTasks.get(taskId)?.reportedDone) {
			this.host.pending.delete(taskId);
			if (this.host.options.sessionId) {
				this.mutateAssignedTasks((tasks, markDirty) => {
					const row = tasks.get(taskId);
					if (row?.run) {
						delete row.run;
						markDirty();
					}
				});
			}
			return { taskId, target, reply: "", reportPath, ...(warnings.length ? { warnings } : {}) };
		}
		if (!this.host.taskQueues.has(target)) {
			queueFallback();
		} else {
			const triggerText = messageFrom(opts.sender ?? fromLabel, `新增任务 ${taskId}（详情见下方最新状态块 [TASKS]）`);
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
				return { taskId, target, reply: "", reportPath, ...(warnings.length ? { warnings } : {}) };
			}
			if (this.host.assignedTasks.get(taskId)?.reportedDone) {
				this.host.pending.delete(taskId);
				if (this.host.options.sessionId) {
					this.mutateAssignedTasks((tasks, markDirty) => {
						const row = tasks.get(taskId);
						if (row?.run) {
							delete row.run;
							markDirty();
						}
					});
				}
				return { taskId, target, reply: "", reportPath, ...(warnings.length ? { warnings } : {}) };
			}
			if (inserted && this.host.taskQueues.has(target)) {
				this.host.concurrentTasks.add(taskId);
				announce();
			} else {
				queueFallback();
			}
		}
		this.host.onChange();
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
						delete row.run;
					}
					markDirty();
				}
			});
		}
		let resumed = 0;
		for (const { taskId, ...task } of pending) {
			if (invalid.has(taskId)) continue;
			const resumingPending: QueuedTask = { ...task, cancellation: new AbortController(), resuming: true };
			// 先同步登记再排回合：登记失败（账本 / tasks.json 写不进盘）只会少恢复这一条，
			// 快照与 pending 都不会留下已 abort 的僵尸，下一次 `resumeTasks` 能再拾起它。
			// 写盘故障在这里不能虚报成功，也不能把 n 条的错误混成一个计数。
			resumed += this.resumeOne(taskId, resumingPending, reportFile(this.host.paths, taskId));
		}
		return resumed;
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
				if (tasks.some((task) => task.taskId === taskId)) throw new Error(`任务 ${taskId} 已存在`);
				if (this.host.hasPausedTask(pending.target, tasks)) throw new Error(`${pending.target} 还有暂停的任务，请回到原 Pi 会话说「继续」。`);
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
						? "你"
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
							delete rec.run;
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

	/** 撤掉本条的内存占位（pending / concurrentTasks），只撤自己那一份，不碰成员队列。 */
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
		if (this.host.pending.has(taskId)) throw new Error(`任务 ${taskId} 已存在`);
		await this.acceptTask(taskId, this.newPendingTask(target, text, assigner, sender), reportPath);
	}

	queueTask(taskId: string, pending: QueuedTask, reportPath: string): Promise<void> {
		const { target } = pending;
		this.host.pending.set(taskId, pending);
		const previous = this.host.taskQueues.get(target);
		this.reloadAssignedTasks();
		if (!this.host.assignedTasks.has(taskId) || pending.resuming) {
			const assigner = pending.assigner ?? "boss";
			const assignerMember = pending.assigner ? this.host.team.members[pending.assigner] : undefined;
			const assignerLabel = pending.sender === "user" && !pending.assigner
				? "你"
				: assigner === "boss"
					? "boss"
					: this.host.codenameOf(assigner);
			// strict：这一行是「已开工」的唯一盘上凭据，必须真写进 `tasks.json` 统一账本。
			try {
				this.mutateAssignedTasks((tasks, markDirty) => {
					const existing = tasks.get(taskId);
					if (existing) {
						if (existing.state === "queued" && !previous) {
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
		const liveReworkWorktree = pending.reworkWorktree ? this.host.worktreeOf(taskId) : undefined;
		if (
			pending.reworkWorktree &&
			(!liveReworkWorktree ||
				liveReworkWorktree.path !== pending.reworkWorktree.path ||
				liveReworkWorktree.createdAt !== pending.reworkWorktree.createdAt ||
				!existsSync(liveReworkWorktree.path))
		) {
			throw new Error(`无法恢复返工任务的 worktree：${pending.reworkWorktree.path}`);
		}
		const existing = liveReworkWorktree ?? (pending.resuming && (!prior || savedCheckout) ? this.host.worktreeOf(taskId) : undefined);
		if (!pending.reworkWorktree && savedCheckout && (existing?.path !== savedCheckout.path || existing.createdAt !== savedCheckout.createdAt)) {
			throw new Error(`无法恢复原任务的 worktree：${savedCheckout.path}`);
		}
		const startedAt = prior?.at ?? Date.now();
		this.host.tracker.begin(target, taskId, { resuming: Boolean(prior), startedAt });
		this.host.onChange();

		let isolation: ReturnType<RuntimeHost["isolateFor"]> = { isolation: false, reason: "" };
		let releaseMainWriter: (() => void) | undefined;
		try {
			if (this.host.isWriteTask(target) || existing) {
				const verdict = this.host.isolationVerdict(target, Boolean(pending.isolate || pending.reworkWorktree));
				this.host.worktrees.writers.set(taskId, target);
				if (existing || (!prior && verdict.isolation)) {
					isolation = this.host.isolateFor(taskId, target, verdict, existing, pending.assigner ?? "boss");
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
					this.mutateAssignedTasks((tasks, markDirty) => {
						const row = tasks.get(taskId);
						if (!row) return;
						if (row.run) {
							row.run.started = started;
						} else {
							row.run = { ...toRunSnapshot(pending, this.host.options.sessionId), started };
						}
						markDirty();
					});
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
			const resumeNote = pending.reworkWorktree
				? `（注：上次返工因会话中断未完成，请先核对当前 worktree 已有改动再继续完成任务 ${taskId}。）`
				: `（注：上次返工因会话中断未完成，请先核对已有改动再继续完成任务 ${taskId}。）`;
			return {
				prompt: prior ? `${pending.reworkPrompt}\n\n${resumeNote}` : pending.reworkPrompt,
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
		const assigned = this.host.assignedTasks.get(taskId);
		// 只认已确证的正式交付：打回返工（`sendTalk` 复位 `reportedDone`）或从未交卷都不进。
		// 这里只读不推终态：报告写不进盘时必须保持 `active`，否则工单会被当成「已结算待验收」而不再重跑。
		if (!assigned || assigned.reportedDone !== true) return;
		const body = renderReport({
			taskId,
			member: target,
			task: pending.text,
			reply: assigned.lastReportText?.trim() || "",
			// `## Result` 的正文来源：交付正文优先（`report(done)` 那份），没有再退回本轮正文。
			// 注意 `renderReport` 只在 `status === "failed"` 时才用 `delivery`；这里的状态是 `done`，
			// 所以正文必须显式进 `reply` —— 把交付正文塞 `delivery` 会让报告印出「这一轮没有任何正文输出」。
			delivery: assigned.lastReportText?.trim() || undefined,
			startedAt,
			finishedAt: Date.now(),
			sessionFile: this.host.pool.sessionOf(target) ?? sessionFile(this.host.paths, target),
			selfEdits: this.host.planState.selfEditCount,
			// 绝不复用本回合的失败文本：abort 的 `outcome` 是 `cancelled`，它属于运行状态，不是交付内容。
			outcome: { status: "done", text: "" },
			cleanupWarning,
		});
		if (this.host.closing) return;
		try {
			mkdirSync(this.host.paths.reports, { recursive: true });
			const tmp = `${reportPath}.${process.pid}.tmp`;
			writeFileSync(tmp, body, "utf8");
			renameSync(tmp, reportPath);
		} catch {
			// 写不进盘就保持现状：恢复路径仍会按「未结算」再跑一次，不能静默吞掉工单。
			return;
		}
		const ownStarted = pending.started?.at;
		// 报告已落盘才算结算完成：此刻再推终态并按确切执行身份摘除 run 快照，写失败的一路在上面已经原样返回。
		this.mutateAssignedTasks((tasks, markDirty) => {
			const rec = tasks.get(taskId);
			if (!rec) return;
			if (rec.reportedDone === true && rec.state !== "pending_review") {
				rec.state = "pending_review";
				markDirty();
			}
			if (
				this.host.options.sessionId &&
				ownStarted !== undefined &&
				rec.run?.sessionId === this.host.options.sessionId &&
				rec.run.started?.at === ownStarted
			) {
				const live = this.host.pending.get(taskId);
				if (live === undefined || live.started?.at === ownStarted) {
					delete rec.run;
					markDirty();
				}
			}
		});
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
		const { taskId, pending, reportPath, startedAt, isolation, outcome, cleanupWarning } = input;
		const { target, text, assigner } = pending;
		const route = assigner ?? "boss";
		const record = isolation.isolation ? isolation.record : undefined;
		const reply = outcome.text;
		const error = outcome.status === "failed" ? (outcome.error ?? "failed") : undefined;

		this.host.tracker.finish(target, error ? `last task failed: ${error}` : undefined);
		// 只摘**自己这次登记**的那一条：`queueTask` 的 finally 也是这个判据。登记失败、或同 id 被
		// 重新登记过后，这里若无条件 delete，就会把别人的 / 快照里正在等恢复的那条摘掉 ——
		// 那正是「任务恢复快照丢失」的另一半。
		if (this.host.pending.get(taskId) === pending) this.host.pending.delete(taskId);
		// 纯函数：只算「这条工单该变成什么」，不碰任何外部状态；结果在回调真正作用到可信磁盘态后才可用。
		const applyOutcome = (tasks: Map<string, AssignedTaskRecord>, markDirty: () => void) => {
			const rec = tasks.get(taskId);
			const reported = rec?.reportedDone === true;
			// 成员已用 report(done) 提交正式交付物时，原回合末尾的礼貌回复不得覆盖交付正文。
			const finalText = reported && rec?.lastReportText?.trim() ? rec.lastReportText : reply;
			if (rec && !error) {
				rec.state = "pending_review";
				if (!reported && reply.trim()) rec.lastReportText = reply;
				if (rec.run) delete rec.run;
				markDirty();
			} else if (rec && error) {
				// 失败终局同样进 `pending_review`（= 等待派活人决定），这样同 taskId 的 talk 打回能真返工，
				// finish_task(cancelled) 也照旧可取消；停在 active 会把失败工单钉死在「在途」。
				// 判据必须看「摘掉自己之后仍无占位」：若把快照取在 delete 之前再否决，
				// 本次真正失败、占位就是自己这条的单反而被排除，永远推进不了 pending_review。
				if (!this.host.pending.has(taskId)) rec.state = "pending_review";
				if (!reported) rec.lastReportText = `失败：${error}`;
				if (rec.run) delete rec.run;
				markDirty();
			}
			return { record: rec, reported, text: finalText };
		};
		// `TaskStore.mutate` 内部已经同步重试过一轮（默认 ~500ms）；这里是同步收尾函数，不再叠加等待。
		// 告警只留下面那一条带 session 位置的：这里给 `onUnpersisted` 一个空实现，免同一故障双告警。
		const mutation = this.mutateAssignedTasks(applyOutcome, { onUnpersisted: () => {} });
		if (!mutation.applied) {
			// 账本这一步没落盘（`reason` = busy/read/write/callback）：本次交付**不结算**。
			// 正式报告保持原字节、不发 `[reply from …]`、不起 viz、不记 metric/fact、不推进状态、不摘 run ——
			// 只留一条明确告警，等派活人重试。绝不用本进程内存里的行兜底：那会凭空造出「已收报告 / 已待验收」
			// 的假象，而磁盘上一行都没变（stale 进程的数据一律不作数）。
			this.host.onWarning(
				`任务 ${taskId} 账本未落盘（reason=${mutation.reason}），本次交付未结算；正式报告未写入，成员会话输出保留在原 session 文件（${this.host.pool.sessionOf(target) ?? sessionFile(this.host.paths, target)}）。`,
			);
			this.host.onChange();
			return;
		}
		const { record: assigned, reported: alreadyReportedDone, text: effectiveReply } = mutation.value;
		void this.host.syncMemberContext(target, true).catch(() => {});
		if (!assigned) {
			// 工单已被本前台或另一前台提前 finish_task（结单/取消）或 stop/fire 移除：
			// 不得把已结单/已取消的报告覆写成 done，也不得补发完工回执。
			this.host.onChange();
			return;
		}

		const finishedAt = Date.now();
		const body = renderReport({
			taskId,
			member: target,
			task: text,
			reply: effectiveReply,
			// 只认已确证的正式交付正文：`effectiveReply` 在本回合已被换成末段正文，那正是失败的零碎输出。
			delivery: alreadyReportedDone ? assigned?.lastReportText?.trim() || undefined : undefined,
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
			try {
				const afterUsage = this.host.usageOf(target);
				// 成员已通过 report(done) 正式交卷时，不因末尾无输出或被收尾打断而错记为 unknown/failed。
				const metricStatus = alreadyReportedDone ? "done" : outcome.status;
				appendTaskMetric(this.host.paths, {
					version: 1,
					taskId,
					member: target,
					codename: this.host.codenameOf(target),
					role: input.memberRole,
					department: input.memberDepartment,
					status: metricStatus,
					startedAt,
					finishedAt,
					durationMs: Math.max(0, finishedAt - startedAt),
					usage: usageDelta(input.beforeUsage.usage, afterUsage.usage),
					cost: Math.max(0, afterUsage.cost - input.beforeUsage.cost),
					worktree: Boolean(record),
					retries: input.retries,
					...(input.memberModel ? { model: input.memberModel } : {}),
				});
				this.mutateAssignedTasks((tasks, markDirty) => {
					const rec = tasks.get(taskId);
					if (!rec) return;
					rec.metricStatus = metricStatus;
					markDirty();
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

	private async executeTaskBody(taskId: string, pending: QueuedTask, reportPath: string): Promise<void> {
		const { target, cancellation } = pending;
		const active = () => !this.host.stopped && !cancellation.signal.aborted && this.host.pending.get(taskId) === pending;
		if (!active() || this.host.closing) {
			if (cancellation.signal.aborted) this.requeueSurvivingConcurrentTasks(target);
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
			const prepared = await this.prepareTaskWorkspace(taskId, pending, active);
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
			memberModel = resolveMemberModelConfig(member, this.host.config, this.host.defaultModel).model;
			beforeUsage = this.host.usageOf(target);
			pending.metricBaseline = {
				startedAt,
				beforeUsage,
				memberRole,
				memberDepartment,
				memberModel,
				worktree: isolation.isolation,
			};

			const { prompt, nextSnapshot } = this.composeTaskPrompt(taskId, pending, member, prior);
			this.mutateAssignedTasks((tasks, markDirty) => {
				const assigned = tasks.get(taskId);
				if (!assigned) return;
				assigned.state = "active";
				if (isolation.isolation) assigned.worktreeBranch = isolation.record.branch;
				markDirty();
			});
			await this.host.syncMemberContext(target, true);
			if (isolation.isolation) await this.host.pool.setMemberDir(target, isolation.record.path, isolation.lockFile);
			else if (this.host.isWriteTask(target)) beforeMainTree = snapshotWorkingTree(this.host.cwd);
			if (!active()) {
				if (cancellation.signal.aborted) this.requeueSurvivingConcurrentTasks(target);
				return;
			}
			const taskAssigner = pending.assigner ?? (pending.sender === "user" ? "user" : "boss");
			const taskStreaming: "steer" | "followUp" = isSuperiorOf(this.host.team, taskAssigner, member)
				? "steer"
				: "followUp";
			try {
				outcome = await this.host.pool.runTask(
					target,
					prompt,
					this.host.config.taskTimeoutMs,
					cancellation.signal,
					this.host.config.maxTaskDurationMs,
					taskStreaming,
				);
			} catch {
				if (!active()) {
					if (cancellation.signal.aborted) this.requeueSurvivingConcurrentTasks(target);
					return;
				}
				retries += 1;
				this.host.tracker.markDead(target);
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
				!this.host.isPaused &&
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
