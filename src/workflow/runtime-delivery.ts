import { existsSync } from "node:fs";
import { upOf } from "../prompts/roles.js";
import { resolveMemberModelConfig } from "../rack/model-spec.js";
import { waitBarrierOwnedBy, type MemberRpcPayload, type MemberRpcReply } from "../rack/rack-protocol.js";
import { authorize, locate } from "../team/authz.js";
import { actingSuperiorOfDepartment, departmentBy, departmentOf, isSameOrDirectChildDepartment, parentOf } from "../team/department.js";
import type { BossDelivery, Member, MemberStatus, Role } from "../team/types.js";
import { departmentOfVacated, loadHandover } from "./handover.js";
import { mergeFollowUpTexts, type QueuedFollowUp } from "./followup-batch.js";
import { formatDuration } from "./metrics.js";
import { clipText } from "./report.js";
import {
	messageFrom,
	type BoardEvent,
	type DelegateEvent,
	type DeptEvent,
	type FinishTaskEvent,
	type MemberIdentity,
	type PlanEvent,
	type ReportEvent,
	type ReworkTaskEvent,
	type RuntimeHost,
	type TalkEvent,
	type UpdateTaskEvent,
	type WorktreeEvent,
} from "./runtime-types.js";
import { planCounts } from "./task-plan.js";
import { updateTasks } from "./task-journal.js";
import { resolveWaitMode, type BufferedReceipt, type WaitRequest } from "./wait-barrier.js";
import { inspectWorktreeValidity, isDepartmentWorktree } from "./worktree.js";

/** 回执实际去向：`delivered`=已交会话或已入缓冲，`handover`=收件人不可投递、已落部门交接簿，`unroutable`=连交接簿都写不进。 */
export type ReceiptDelivery = "delivered" | "handover" | "unroutable";

interface ReceiptMeta {
	from?: string;
	taskId?: string;
	department?: string;
	generation?: number;
	urgent?: boolean;
	settlesTask?: boolean;
}

/** 交付登记的锁内结果：只有 `registered` 才是「锁内确属发件人且已写盘」。 */
// 登记成功的返回值只带路由需要的字段：锁内那份记录的路由信息（派活人/部门），不搬整行。
type DoneRegistration = { registered: false } | { registered: true; record: { assigner: string; assignerDepartment?: string } };

/**
 * 协作通信、等待屏障、回执路由与成员事件处理控制器。
 */
export class DeliveryController {
	private readonly host: RuntimeHost;

	constructor(host: RuntimeHost) {
		this.host = host;
	}

	/**
	 * 投递失败时把整段待投文本按原序塞回缓冲： boss 侧只消费合并后的正文（`flushFollowUps` 里
	 * `mergeFollowUpTexts`），所以回填一条合成载荷就够了，内容与顺序都不丢。
	 *
	 * 为什么不逐条塞回：steer 分支交出来的 `items` 通常已经攒到阈值，逐条回填会让 `count` 立刻
	 * 再次 ≥ 阈值，下一条消息一到就又触发一次 steer，形成「失败 → 回填 → 又失败」的抖动。
	 * 合成一条只让 `count` 记成 1（阈值计数失真，steer 触发被推迟），换取不丢件、不抖动。
	 */
	private requeueBossPayload(payload: string): void {
		const outcome = this.host.followUpBatcher.enqueue("boss", { text: payload });
		// 极端边界：回填这一条正好把已有缓冲顶到阈值，`enqueue` 会把整队交出来。此时队列已空，
		// 再把交出的合并文本塞回一条就只是 buffered（阈值 ≥ 2），内容与顺序仍然保真。
		if (outcome.action === "steer") {
			const again = this.host.followUpBatcher.enqueue("boss", { text: outcome.text });
			if (again.action === "steer") this.host.options.onWarning?.(`boss 回执缓冲回填失败，已丢失：${clipText(outcome.text, 80, "")}`);
		}
	}

	deliverBossDirect(text: string, urgent: boolean): void {
		const mode: BossDelivery = this.host.config.bossDelivery === "auto"
			? (urgent ? "steer" : "queue")
			: this.host.config.bossDelivery;
		if (mode === "steer") {
			if (this.host.bossState === "running") {
				// boss 正在执行当前回合时暂存多路 steer，在 turn_end 边界一次性合并注入，
				// 避免多条 steer 逐条拆成多轮打断，且不引入额外延迟。
				this.host.steerBatcher.enqueue("boss", { text });
				return;
			}
			const existing = this.host.steerBatcher.flush("boss");
			const payload = existing ? `${existing.text}\n\n---\n\n${text}` : text;
			// 配置成 steer 的这条投不出去也不能吞掉：降级留在缓冲里，等下一次 flush 走 queue。
			if (this.host.options.deliverToBoss(payload, "steer") === false) this.requeueBossPayload(payload);
			return;
		}
		if (this.host.bossState === "running") {
			// 仅在 auto 模式下满 5 条自动升级 steer；用户显式配置 bossDelivery: "queue" 时严守 queue 不强行打断。
			const outcome = this.host.followUpBatcher.enqueue(
				"boss",
				{ text },
				{ allowSteer: this.host.config.bossDelivery === "auto" },
			);
			if (outcome.action === "steer") {
				// 满 5 条升级为 steer 后同样进入 steerBatcher，与本轮其它 steer 合并并在 turn_end 一次性注入。
				for (const entry of outcome.items) {
					this.host.steerBatcher.enqueue("boss", entry);
				}
			}
			return;
		}
		const existingSteer = this.host.steerBatcher.flush("boss");
		const existingFollowUp = this.host.followUpBatcher.flush("boss");
		const parts: string[] = [];
		if (existingSteer) parts.push(existingSteer.text);
		if (existingFollowUp) parts.push(existingFollowUp.text);
		parts.push(text);
		// 手写拼接与 `mergeFollowUpTexts` 同一分隔符；`existing*.text` 本身可能已是多次合并的结果。
		const payload = parts.join("\n\n---\n\n");
		// 回填的是合成后的整段，而不是 `existing.items`：boss 侧只消费正文，拆开反而会打乱顺序、
		// 让本次 `text` 单独的归属丢失。回填后缓冲里只有这一条，再 `flush` 时
		// `mergeFollowUpTexts([{ text: payload }])` 对单元素就是原文 —— 不会叠出第二个 `---`。
		if (this.host.options.deliverToBoss(payload, "queue") === false) this.requeueBossPayload(payload);
	}


	// 投递闸门统一调 host 上的单一暂停归属判据（实现在 `src/workflow/runtime.ts`）：
	// 这份判据不许有第二份副本，部长侧交接回放用的是同一个方法。

	deliverSuperiorFollowUp(owner: string, item: QueuedFollowUp): void {
		if (owner === "boss") {
			this.deliverBossDirect(item.text, false);
			return;
		}
		const recipient = this.host.reload().members[owner];
		const department = item.department || recipient?.department;
		const toHandover = (items: readonly QueuedFollowUp[]) => {
			for (const entry of items) {
				this.host.queueHandover(entry.department ?? department, {
					kind: entry.kind ?? "receipt",
					from: entry.from ?? "?",
					to: owner,
					taskId: entry.taskId,
					text: entry.text,
				});
			}
		};
		if (!recipient || this.host.stoppingMembers.has(owner) || this.host.pausedTarget(owner)) {
			toHandover([item]);
			return;
		}
		const isRunning = this.host.tracker.get(owner)?.state === "running";
		if (isRunning) {
			const outcome = this.host.followUpBatcher.enqueue(owner, item);
			if (outcome.action === "steer") {
				void this.host.pool.insert(owner, outcome.text, undefined, "steer").catch(() => {
					// `steer` 载荷可能已落地（reject 不保证未送达），再入交接簿就是重启后的重复回放。只留告警。
					this.noteUndelivered("部长 follow-up", owner, item.taskId);
				});
			}
			return;
		}
		const existing = this.host.followUpBatcher.flush(owner);
		const payload = existing ? `${existing.text}\n\n---\n\n${item.text}` : item.text;
		void this.host.pool.insert(owner, payload, undefined, "followUp").catch(() => {
			// 同上：只留一条可诊断告警，不写重复交接。
			this.noteUndelivered("部长 follow-up", owner, item.taskId);
		});
	}

	flushSteers(owner: string): boolean {
		if (owner !== "boss") return false;
		const flushed = this.host.steerBatcher.flush("boss");
		if (!flushed) return false;
		if (this.host.options.deliverToBoss(flushed.text, "steer") === false) {
			// 投递失败降级回填到 followUpBatcher（单条合成载荷），确保不丢失且不会反复触发 steer 抖动。
			this.requeueBossPayload(flushed.text);
			return false;
		}
		this.host.acknowledgePersistedBossBuffer(flushed.items);
		return true;
	}

	flushFollowUps(owner: string): boolean {
		if (owner === "boss") {
			// boss 侧有三个来源：reload 带回来的重放队列（先）、未能赶上 turn_end 的 steer 缓冲（中）与常规 follow-up 缓冲（后）。
			// 三者必须合成**一次**交付：常规队列的合并契约（`\n\n---\n\n` 拼接、一次投递）
			// 对重放与兜底 steer 条目同样成立，拆成多条投递会把一次合并变成一个消息洪流。
			const replayed = this.host.takeReplayedBoss();
			const steers = this.host.steerBatcher.flush("boss");
			const flushed = this.host.followUpBatcher.flush("boss");
			if (replayed.length === 0 && !steers && !flushed) return false;
			const deliveredItems = [...replayed, ...(steers?.items ?? []), ...(flushed?.items ?? [])];
			const payload = mergeFollowUpTexts(deliveredItems);
			const delivery: BossDelivery = steers ? "steer" : "queue";
			// `deliverToBoss` 明确返回 false 才说明前台已不可达：此时各来源都要按原序回填，
			// 否则出队的条目彻底丢失（旧实现无条件 return true 正是这个坑）。
			if (this.host.options.deliverToBoss(payload, delivery) === false) {
				this.host.restoreReplayedBoss(replayed);
				if (steers) for (const entry of steers.items) this.host.steerBatcher.enqueue("boss", entry);
				// 回填时必须关闭自动 steer 阈值，否则 bossDelivery="queue" 攒满 >=5 条后第 5 次回填会把前 5 条直接删空丢弃。
				if (flushed) for (const entry of flushed.items) this.host.followUpBatcher.enqueue("boss", entry, { allowSteer: false });
				return false;
			}
			this.host.acknowledgePersistedBossBuffer(deliveredItems);
			return true;
		}
		const flushed = this.host.followUpBatcher.flush(owner);
		if (!flushed) return false;
		const recipient = this.host.reload().members[owner];
		const department = recipient?.department ?? flushed.items[0]?.department;
		const toHandover = () => {
			for (const entry of flushed.items) {
				this.host.queueHandover(entry.department ?? department, {
					kind: entry.kind ?? "receipt",
					from: entry.from ?? "?",
					to: owner,
					taskId: entry.taskId,
					text: entry.text,
				});
			}
		};
		if (!recipient || this.host.stoppingMembers.has(owner) || this.host.pausedTarget(owner)) {
			toHandover();
			return false;
		}
		void this.host.pool.insert(owner, flushed.text, undefined, "followUp").catch(toHandover);
		return true;
	}

	announceToBoss(
		text: string,
		urgent = false,
		opts: { taskId?: string; settlesTask?: boolean; deferrable?: boolean } = {},
	): void {
		const barriers = this.host.waitBarriers;
		// 无屏障，或既不紧急也不结单（如分类进不了本批的 rejected 走原路）→ 维持原投递语义。
		if (!barriers.has("boss") || (!urgent && !opts.settlesTask && !opts.deferrable)) {
			this.deliverBossDirect(text, urgent);
			return;
		}
		const receipt: BufferedReceipt & { urgent?: boolean } = { from: "steward", text, urgent };
		if (opts.taskId) receipt.taskId = opts.taskId;
		if (opts.settlesTask !== undefined) receipt.settlesTask = opts.settlesTask;
		if (opts.deferrable !== undefined) receipt.deferrable = opts.deferrable;
		const outcome = barriers.intercept("boss", receipt);
		if (outcome.action === "flush") {
			this.deliverBossDirect(outcome.text, outcome.urgent);
			return;
		}
		if (outcome.action === "buffered") return;
		this.deliverBossDirect(text, urgent);
	}

	/**
	 * 检查 boss 当前是否有值得等待的在途事项（在途任务、运行/等待中的成员，或本轮刚发出的 talk）。
	 * 无任何待等事项时禁止 wait，避免空挂定时器与无效唤醒循环。
	 */
	checkBossWait(
		request: Pick<WaitRequest, "tasks" | "mode">,
		awaitingReply = false,
	): { allowed: true } | { allowed: false; reason: string } {
		if (this.host.isPaused) {
			return {
				allowed: false,
				reason: "团队当前已暂停，无需 wait。需要继续工作时请调用 resume 或 /steward resume。",
			};
		}
		const requested = request.tasks?.map((id) => id.trim()).filter(Boolean);
		if (requested?.length) {
			// 与 armWaitBarrier 同口径：只认归自己所有的在途单，否则他人在途单先被放行、
			// 再被 arm 剔除成 skipped，回执却称「均已结束」，与事实相反并诱导重复派活。
			const hasOwnActive = requested.some((id) => waitBarrierOwnedBy("boss", this.host.pending.get(id)));
			if (!hasOwnActive) {
				const stillInFlight = requested.some((id) => this.host.pending.has(id));
				return {
					allowed: false,
					reason: stillInFlight
						? "指定的任务仍在途，但并非由你派出、不在你的等待范围内，无需 wait。请等待自己派出的任务，或直接结束本轮。"
						: "指定的任务均已结束或不在途，无需 wait。请直接验收结单、继续推进或结束本轮。",
				};
			}
			return { allowed: true };
		}
		if (this.host.pending.size > 0 || awaitingReply) return { allowed: true };
		const hasActiveMember = this.host.tracker.all().some((s) => s.state === "running" || s.state === "waiting");
		if (hasActiveMember) return { allowed: true };

		this.host.reloadAssignedTasks();
		const pendingReview = [...this.host.assignedTasks.values()]
			.filter((rec) => rec.state === "pending_review")
			.map((rec) => rec.taskId);
		if (pendingReview.length > 0) {
			return {
				allowed: false,
				reason: `当前没有在途或运行中的成员任务，无需 wait（仍有 ${pendingReview.length} 条待验收工单：${pendingReview.join("、")}）。请直接验收结单、继续推进，或直接结束本轮。`,
			};
		}
		return {
			allowed: false,
			reason: "当前没有发出的在途任务或运行中的成员，无需 wait。如需等待用户输入，直接回复并结束本轮即可。",
		};
	}

	armWaitBarrier(
		owner: string,
		request: Pick<WaitRequest, "tasks" | "mode">,
	): { armed: boolean; skipped?: boolean; tracking: string[] } {
		if (resolveWaitMode(request) !== "all") return { armed: false, tracking: [] };
		const requested = request.tasks?.map((id) => id.trim()).filter(Boolean);
		// 显式 tasks 与无 tasks 兜底同口径：只汇聚归本人所有的在途单，
		// 否则混进他人的在途单会让 remaining 永不归零，己方结清后仍空等满 1 小时。
		const ownedByOwner = (id: string) => waitBarrierOwnedBy(owner, this.host.pending.get(id));
		const activeTaskIds = requested?.length
			? requested.filter(ownedByOwner)
			: [...this.host.pending.keys()].filter(ownedByOwner);
		if (activeTaskIds.length === 0) return { armed: false, skipped: true, tracking: [] };
		const entry = this.host.waitBarriers.arm(owner, activeTaskIds);
		return { armed: Boolean(entry), tracking: entry?.targets ?? [] };
	}

	releaseWaitBarrier(
		owner: string,
		reason: "timeout" | "interrupted" = "interrupted",
		deliver = true,
	): { hadBarrier: boolean; delivered: boolean; remaining: string[] } {
		const released = this.host.waitBarriers.release(owner, reason);
		if (!released) return { hadBarrier: false, delivered: false, remaining: [] };
		if (deliver && released.text) {
			let payload = released.text;
			if (reason === "timeout" && released.remaining.length > 0) {
				const progress = this.formatActiveProgress(owner, new Set(released.remaining));
				if (progress) payload = `${payload}\n\n[仍在途进度]\n${progress}`;
			}
			if (owner === "boss") {
				this.deliverBossDirect(payload, false);
			} else {
				this.deliverMemberDirect(owner, payload, {
					from: "steward",
					department: this.host.team.members[owner]?.department,
				});
			}
			return { hadBarrier: true, delivered: true, remaining: released.remaining };
		}
		return { hadBarrier: true, delivered: false, remaining: released.remaining };
	}

	formatActiveProgress(owner = "boss", onlyTaskIds?: ReadonlySet<string>): string {
		const now = Date.now();
		const lines: string[] = [];
		for (const [taskId, task] of this.host.pending) {
			if (onlyTaskIds && !onlyTaskIds.has(taskId)) continue;
			const belongs = owner === "boss" ? !task.assigner || task.assigner === "boss" : task.assigner === owner;
			if (!belongs) continue;
			const status = this.host.tracker.get(task.target);
			const rec = this.host.assignedTasks.get(taskId);
			const who = `${this.host.codenameOf(task.target)}(${task.target})`;
			const state = status?.state ?? "queued";
			const elapsed = formatDuration(Math.max(0, now - (task.started?.at ?? task.acceptedAt)));
			const planPart = (() => {
				if (!rec?.plan || rec.plan.steps.length === 0) return "";
				const counts = planCounts(rec.plan);
				const age = formatDuration(Math.max(0, now - rec.plan.updatedAt));
				return ` · 计划 ${counts.done}/${counts.total}${counts.current ? `「${counts.current}」` : ""}（${age}前更新）`;
			})();
			const tool = status?.currentToolName ? ` · 工具 ${status.currentToolName}` : "";
			const preview = clipText((status?.preview?.text ?? status?.lastText ?? "").replace(/\s+/g, " ").trim(), 60, "");
			const tail = preview ? ` · 最近：${preview}` : "";
			lines.push(`- ${who} · ${taskId} · ${state} · 已耗时 ${elapsed}${planPart}${tool}${tail}`);
		}
		return lines.join("\n");
	}

	handoverWaitBarrier(owner: string, department: string | undefined, options?: { silent?: boolean }): void {
		const released = this.host.waitBarriers.release(owner, "interrupted");
		if (released?.collected.length) {
			for (const item of released.collected) {
				this.host.queueHandover(
					item.department ?? department,
					{
						kind: "receipt",
						from: item.from ?? "?",
						to: owner,
						taskId: item.taskId,
						text: item.text,
					},
					options,
				);
			}
		}
		for (const item of this.host.followUpBatcher.take(owner)) {
			this.host.queueHandover(
				item.department ?? department,
				{
					kind: item.kind ?? "receipt",
					from: item.from ?? "?",
					to: owner,
					taskId: item.taskId,
					text: item.text,
				},
				options,
			);
		}
	}

	/**
	 * 投递 promise 抛错后的唯一处置：只留一条可诊断告警，**不再往交接簿补一份同文**。
	 *
	 * `pool.insert` 的 reject 不保证「没落地」（会话可能已收到、只是回执超时/管道断开）。旧实现
	 * `insert(...).catch(() => queueHandover(...))` 在这种情况下会让同一条回执在交接簿里再躺一份，
	 * 部长补任/重启回放时就成了同一条消息的第二次投递。落地与否无法从 reject 区分，所以这里既不
	 * 谎报「已送达」，也不制造重复：只留一条指名收件人与工单的告警，以会话内实际消息与账本为准。
	 */
	private noteUndelivered(what: string, route: string, taskId?: string): void {
		this.host.onWarning(
			`${what}未确认送达 ${route}${taskId ? `（task ${taskId}）` : ""}：insert 抛错（可能已落地也可能未送达），未重复写入交接簿。`,
		);
	}

	notifyStuck(status: MemberStatus): void {
		if (this.host.closing || this.host.stopped || this.host.stoppingMembers.has(status.name)) return;
		const member = this.host.reload().members[status.name];
		if (!member) return;
		const task = status.taskId ? this.host.pending.get(status.taskId) : undefined;
		const route = task ? (task.assigner ?? "boss") : upOf(this.host.team, member);
		const taskLabel = status.taskId ? `（任务 ${status.taskId}）` : "";
		const text = `成员 ${member.codename} 可能卡住了${taskLabel}：${status.note ?? "长时间没有进展"}。请检查任务是否仍在执行。`;
		if (route === "boss") this.host.planState.pushStall(text);
		// 先投递（或先落交接簿）再 emit：部长的在岗/可投递性就是这次投递的依赖，检查必须发生在宣告
		// 「回执已出」之前；投递抛错只留一条可诊断告警（`noteUndelivered`），不再补一份同文交接。
		const delivered = this.routeReceipt(route, messageFrom("steward", text), {
			from: "steward",
			taskId: status.taskId,
			department: task?.assignerDepartment,
			generation: task?.assignerGeneration,
			urgent: true,
			settlesTask: false,
		});
		const routeNote =
			delivered === "handover"
				? `（${route} 当前不可投递，已存入交接簿）`
				: delivered === "unroutable"
					? "（回执无处可投，未写入交接簿）"
					: "";
		this.host.emitViz({
			kind: "message",
			from: "system",
			to: route,
			toLabel: route === "boss" ? "boss" : this.host.codenameOf(route),
			messageKind: "system",
			taskId: status.taskId,
			summary: `${text}${routeNote}`,
		});
	}

	deliverReceipt(
		route: string,
		text: string,
		meta: ReceiptMeta = {},
	): void {
		this.routeReceipt(route, text, meta);
	}

	/**
	 * 回执的实际去向：`delivered`=已交给会话或已进缓冲，`handover`=收件人不可投递、已落部门交接簿，
	 * `unroutable`=连交接簿都写不进（只留告警）。调用方据此再 emit，回执文案才不谎报「已出」。
	 */
	private routeReceipt(route: string, text: string, meta: ReceiptMeta = {}): ReceiptDelivery {
		const urgent = meta.urgent === true;
		const intercepted = this.host.waitBarriers.intercept(route, {
			taskId: meta.taskId,
			from: meta.from,
			department: meta.department,
			text,
			urgent,
			settlesTask: meta.settlesTask,
		});
		if (intercepted.action === "buffered") return "delivered";
		const payload = intercepted.action === "flush" ? intercepted.text : text;
		const isUrgent = intercepted.action === "flush" ? intercepted.urgent : urgent;
		if (route === "boss") {
			this.deliverBossDirect(payload, isUrgent);
			return "delivered";
		}
		return this.deliverMemberDirect(route, payload, { ...meta, urgent: isUrgent });
	}

	deliverMemberDirect(
		route: string,
		text: string,
		meta: ReceiptMeta = {},
	): ReceiptDelivery {
		const team = this.host.reload();
		let effectiveRoute = route;
		let recipient = team.members[effectiveRoute];
		let department = meta.department;
		if (!department) {
			try {
				department = departmentOfVacated(loadHandover(this.host.paths), route);
			} catch (error) {
				this.host.onWarning(`交接簿无法读取，已保留原文件：${(error as Error).message}`);
			}
		}
		// 仅当本次投递确为「部门派活工单回执」（taskId 对应工单的 assigner === route 且属该部门）
		// 且原派活部长已不再担任该部门部长（无论被降职为非部长，还是经 dept lead 跨部调任他部部长）时，
		// 才重定向到该部门现任部长或交接簿，绝不影响发给普通在岗/暂停成员自身的直投消息。
		if (department && meta.taskId && recipient) {
			const deptRec = departmentBy(team, department);
			const lostDeptManagerSeat = Boolean(
				recipient.role !== "manager" ||
					departmentOf(recipient) !== department ||
					(deptRec?.manager && deptRec.manager !== route),
			);
			if (lostDeptManagerSeat && deptRec) {
				const rec = this.host.assignedTasks.get(meta.taskId);
				const isFormerDeptAssigner = Boolean(rec && rec.assigner === route && rec.assignerDepartment === department);
				if (isFormerDeptAssigner) {
					effectiveRoute = deptRec.manager || "";
					recipient = effectiveRoute ? team.members[effectiveRoute] : undefined;
				}
			}
		}
		const item = { kind: "receipt" as const, from: meta.from ?? "?", to: effectiveRoute || route, taskId: meta.taskId, text };
		if (
			recipient &&
			!this.host.stoppingMembers.has(effectiveRoute) &&
			!this.host.pausedTarget(effectiveRoute) &&
			(effectiveRoute !== route || meta.generation === undefined || recipient.generation === meta.generation)
		) {
			if (recipient.role === "manager") {
				if (meta.urgent === true) {
					const existing = this.host.followUpBatcher.flush(effectiveRoute);
					const payload = existing ? `${existing.text}\n\n---\n\n${text}` : text;
					const fallbackItems = existing
						? [
								...existing.items.map((entry) => ({
									kind: (entry.kind ?? "receipt") as "report" | "receipt",
									from: entry.from ?? "?",
									to: effectiveRoute,
									taskId: entry.taskId,
									text: entry.text,
									department: entry.department ?? department,
								})),
								{ ...item, department },
							]
						: [{ ...item, department }];
					void this.host.pool.insert(effectiveRoute, payload, undefined, "steer").catch(() => {
						// 同一段聚合载荷已经可能落地：再往交接簿排一遍就是重启后的第二次投递。只留一条告警。
						this.noteUndelivered(fallbackItems.length > 1 ? "聚合回执" : "回执", effectiveRoute, meta.taskId);
					});
					return "delivered";
				}
				this.deliverSuperiorFollowUp(effectiveRoute, {
					text,
					kind: "receipt",
					from: meta.from,
					taskId: meta.taskId,
					department,
				});
				return "delivered";
			}
			void this.host.pool
				.insert(effectiveRoute, text, undefined, meta.urgent === true ? "steer" : "followUp")
				.catch(() => this.noteUndelivered("回执", effectiveRoute, meta.taskId));
			return "delivered";
		}
		this.host.queueHandover(department, item);
		return department ? "handover" : "unroutable";
	}

	deliverReport(sender: Member, event: ReportEvent): void {
		const isProgress = event.reportKind === "progress";
		const isDone = event.reportKind === "done";
		const from = sender.codename;
		const dept = sender.department;
		const parentDept = dept ? parentOf(this.host.team, dept) : undefined;

		const roleCanAlwaysEscalate = sender.role === "reviewer" || sender.role === "planner";
		const workerCriticalEscalate =
			event.escalate &&
			sender.role === "worker" &&
			event.severity === "critical" &&
			Boolean(event.reason?.trim());
		const subManagerCriticalEscalate =
			event.escalate &&
			sender.role === "manager" &&
			Boolean(parentDept) &&
			event.severity === "critical" &&
			Boolean(event.reason?.trim());
		const criticalEscalate = workerCriticalEscalate || subManagerCriticalEscalate;
		const escalate = event.escalate && (roleCanAlwaysEscalate || criticalEscalate);

		// `urgent` 只管「无屏障时是否 steer 打断 boss 回合」，沿用既有口径（失败/阻塞/完工都是 steer）；
		// 阶段进展恒非紧急 —— 越级的 progress 也不打断 wait-all 屏障。
		// 完工回执是否进屏障缓冲另由 `settlesTask` / `deferrable` 决定，互不影响：
		// 越级 done 靠 `deferrable: isDone && !escalate` 变假而落进急分支，即使无人认领也立即 steer。
		const urgent = !isProgress;

		// reload 前快照：仅当这条任务本来就派给发件人时，才允许在盘上消失后沿用它回退路由。
		const priorLinkedTask = event.taskId ? this.host.assignedTasks.get(event.taskId) : undefined;
		this.host.reloadAssignedTasks();
		const linkedTask = event.taskId ? this.host.assignedTasks.get(event.taskId) : undefined;
		const taskMatchesSender = Boolean(linkedTask && linkedTask.target === sender.name);
		// stale 回退：盘上已无该行 && 快照确属发件人（target 相同）。
		const staleOwnedTask = isDone && event.taskId && !linkedTask && priorLinkedTask?.target === sender.name ? priorLinkedTask : undefined;
		const routeTask = linkedTask ?? staleOwnedTask;
		// 锁内登记成功时拿到的那份路由快照：登记成功后的路由/结算只认它，
		// 既不回查 reload 前的快照，也不再重读共享内存。它非空就等于「已登记 / 已结算」。
		let registeredRecord: { assigner: string; assignerDepartment?: string } | undefined;
		// 未登记的原因：账本没落盘（busy|read|write|callback）或回调什么都没写（no-op）。
		let unregisteredReason: string | undefined;
		// done + taskId 无条件走登记：盘上那行已被结单/改派时也必须进到回调里被识破（no-op），
		// 不能因为「本地看不到这行」就跳过登记、把回执当成已验收发出去。
		if (isDone && event.taskId) {
			const doneTaskId = event.taskId;
			const mutation = this.host.mutateAssignedTasks((tasks, markDirty): DoneRegistration => {
				const rec = tasks.get(doneTaskId);
				// no-op（盘上已无该行 / target 不符）：什么都没写，绝不能被当成「已登记」。
				if (!rec || rec.target !== sender.name) return { registered: false };
				rec.state = "pending_review";
				rec.lastReportText = event.text;
				rec.reportedDone = true;
				markDirty();
				// 带上锁内快照：另一前台可能在锁内把 assigner 改掉/改派，路由不能再用 reload 前的 `routeTask`。
				return { registered: true, record: { assigner: rec.assigner, assignerDepartment: rec.assignerDepartment } };
			});
			if (!mutation.applied) {
				// 账本未落盘：正文照常投递（不能因此吞掉交付），但不能假装「已待验收」——
				// 不删 concurrent/pending、不清理 tasks.json、不收 wait 屏障、不提示 finish_task。
				unregisteredReason = mutation.reason;
				this.host.onWarning(`任务 ${doneTaskId} 的交付登记未落盘（reason=${mutation.reason}），本次 report/done 未登记 / 未结算；正文已照常投递。`);
			} else if (!mutation.value.registered) {
				// 账本读得到、但这一行已经不在 / target 已改派 / 已被别台结单：回调什么都没写，
				// `applied: true` 也不代表登记成功。
				unregisteredReason = "no-op";
				this.host.onWarning(
					`任务 ${doneTaskId} 的交付未登记：账本上该工单已不存在（已被其他前台结单/取消），或归属已变（target 已改派给别的成员），本次 report/done 未结算；正文仅为交付内容。`,
				);
			} else {
				registeredRecord = mutation.value.record;
				this.host.refreshMemberPlanStatus(sender.name);
				const pendingJob = this.host.pending.get(doneTaskId);
				const taskRec = this.host.assignedTasks.get(doneTaskId) ?? linkedTask;
				const senderGen = pendingJob?.generation ?? taskRec?.generation ?? sender.generation ?? 1;
				const fallbackModel = resolveMemberModelConfig(sender, this.host.config, this.host.defaultModel, this.host.team).model;
				this.host.usageTracker.markReportedDone(
					sender.name,
					senderGen,
					doneTaskId,
					{
						member: sender.name,
						generation: senderGen,
						role: sender.role,
						department: sender.department ?? "",
						...(fallbackModel ? { model: fallbackModel } : {}),
						worktree: Boolean(taskRec?.worktreeBranch || this.host.worktreeOf(doneTaskId)),
						startedAt:
							pendingJob?.metricBaseline?.startedAt ??
							pendingJob?.started?.at ??
							taskRec?.run?.started?.at ??
							taskRec?.createdAt ??
							pendingJob?.acceptedAt ??
							Date.now(),
					},
					this.host.usageOf(sender.name),
				);
				if (this.host.completeConcurrentTask(doneTaskId)) {
					if (this.host.options.sessionId) {
						try {
							updateTasks(this.host.paths, (tasks) => tasks.filter((t) => t.taskId !== doneTaskId));
						} catch {
							// 账本清理失败不阻断交卷投递。
						}
					}
				}
				// 交卷进入 pending_review 属于成员自身发起的纯任务收敛，不强制重锚：
				// 成员上下文尾部已有本轮 report(done) 工具结果，强重锚会在收尾轮次或紧接的 wait/board 击穿 50k~96k 前缀缓存。
				void this.host.syncMemberContext(sender.name, false).catch(() => {});
			}
		}
		// done：成功登记只认锁内那份快照（可能来自 reload 之后重建、assigner 已换的行）。
		// 未登记时只沿用「确属发件人」的路由快照：stale 回退（行被删）或当前行仍是自己的；
		// 已被改派的那行不借快照错投。非 done 仍沿用既有语义（当前行确属发件人才拿 reload 后的行定路由）。
		const ownedRouteSnapshot = routeTask && routeTask.target === sender.name ? routeTask : undefined;
		const ledgerTask = isDone && event.taskId ? (registeredRecord ?? ownedRouteSnapshot) : taskMatchesSender ? routeTask : undefined;
		// 结算态只认「锁内 rec.target===sender 且写盘成功」这一权威结果，
		// 不用 reload 前的 taskMatchesSender 快照做门（行可能在 reload 之后被重建）。
		const settled = isDone && registeredRecord !== undefined;
		// 「没关联工单」的既有形态不再有例外：done + taskId 一律要真登记，否则就是未登记。
		const unregistered = isDone && Boolean(event.taskId) && registeredRecord === undefined;
		const unregisteredNote = unregistered
			? `\n[steward] 本回合交付未登记（reason=${unregisteredReason ?? "unknown"}），本次 report/done 未结算，正文仅为交付内容。`
			: "";

		const directToBoss = !dept || (sender.role === "manager" && !parentDept);
		const shouldGoBoss = escalate || ledgerTask?.assigner === "boss" || (!ledgerTask && directToBoss);
		// 二级（及以上）子部门部长向上汇报时默认投给父部门部长；若父部门部长空缺，routeTarget 置空以转入父部门交接簿。
		const parentLead = parentDept ? departmentBy(this.host.team, parentDept)?.manager : undefined;
		let routeTarget = shouldGoBoss
			? "boss"
			: ledgerTask
				? ledgerTask.assigner
				: sender.role === "manager" && parentDept
					? (parentLead || "")
					: upOf(this.host.team, sender);
		// 防前部长降职留任（未 fire）误收下属工单汇报：若工单带 assignerDepartment 且原 assigner 已不再担任该部部长，
		// 改投该部现任部长（若已空缺则置空转交接簿）。
		if (!shouldGoBoss && ledgerTask?.assignerDepartment && routeTarget && routeTarget !== "boss") {
			const assignerDeptRec = departmentBy(this.host.team, ledgerTask.assignerDepartment);
			const assignerMember = this.host.team.members[routeTarget];
			const stillCurrentDeptMgr = Boolean(
				assignerDeptRec &&
				assignerDeptRec.manager === routeTarget &&
				assignerMember?.role === "manager" &&
				assignerMember.department === ledgerTask.assignerDepartment,
			);
			if (assignerDeptRec && !stillCurrentDeptMgr) {
				routeTarget = assignerDeptRec.manager || "";
			}
		}

		const taskTag = event.taskId ? ` (task ${event.taskId})` : "";
		const doneHint = settled
			? `\n\n[steward] 对方已提交验收，确认无误请调 finish_task({ taskId: "${event.taskId}" }) 结单；如需修改请调 rework_task({ taskId: "${event.taskId}", text }) 打回返工。`
			: "";

		if (shouldGoBoss) {
			this.host.emitViz({
				kind: "message",
				from: sender.name,
				fromLabel: from,
				to: "boss",
				toLabel: "boss",
				messageKind: escalate ? "escalate" : "report",
				...(event.taskId ? { taskId: event.taskId } : {}),
				department: dept || undefined,
				summary: event.text,
			});
			const criticalNote = criticalEscalate ? ` · 紧急越级原因：${event.reason!.trim()}` : "";
			const header = isDone
				? unregistered
					? `[report/done from ${from}]${taskTag} (交付未登记 · 未结算${criticalNote})`
					: `[report/done from ${from}]${taskTag} (提交验收给 boss${criticalNote})`
				: isProgress
					? `[progress from ${from}]${taskTag} (${escalate ? "越级阶段进展" : "阶段进展"} · 仍在执行中${criticalNote})`
					: `[reply from ${from}]${taskTag} (${escalate ? "越级上报" : "上报给 boss"}${criticalNote})`;
			if (!isProgress && !isDone) {
				this.host.noteAwaitingReply(sender.name, "boss");
			}
			this.announceToBoss(`${header}\n${event.text}${doneHint}${unregisteredNote}`, urgent, {
				...(event.taskId ? { taskId: event.taskId } : {}),
				// 只有「确属该工单」且登记真落盘的完工回执才收口屏障：未登记按原模式直投，门闩保留。
				settlesTask: settled,
				// 完工回执属结单类，可等收齐再合并，不必打断调用方当前回合；
				// 但越级告警（escalate）必须立即到达，不得被 isDone 降级成排队。
				deferrable: isDone && !escalate,
			});

			if (criticalEscalate && dept) {
				const mgrName = upOf(this.host.team, sender);
				const mgr = mgrName !== "boss" && !this.host.stoppingMembers.has(mgrName) ? this.host.team.members[mgrName] : undefined;
				if (mgr && !this.host.pausedTarget(mgr.name)) {
					const ccText = `[抄送 · 紧急越级上报 from ${from}] (已越级上报 boss · 原因：${event.reason!.trim()})\n${event.text}`;
					void this.host.pool.insert(mgr.name, ccText).catch(() => {});
				}
			}
			return;
		}

		const recipient = routeTarget && routeTarget !== "boss" && !this.host.stoppingMembers.has(routeTarget)
			? this.host.team.members[routeTarget]
			: undefined;
		const targetDept =
			recipient?.department ||
			(ledgerTask ? ledgerTask.assignerDepartment : undefined) ||
			(sender.role === "manager" && parentDept ? parentDept : dept);
		this.host.emitViz({
			kind: "message",
			from: sender.name,
			fromLabel: from,
			to: recipient?.name ?? (targetDept ? `dept:${targetDept}` : "boss"),
			toLabel: recipient?.codename ?? (targetDept ? `${targetDept}收件箱` : "boss"),
			messageKind: "report",
			...(event.taskId ? { taskId: event.taskId } : {}),
			department: targetDept || undefined,
			summary: event.text,
		});
		const recipientLabel = recipient?.codename ?? (targetDept ? `「${targetDept}」部长` : "boss");
		const header = isDone
			? unregistered
				? `[report/done from ${from}]${taskTag} (交付未登记 · 未结算)`
				: `[report/done from ${from}]${taskTag} (提交验收给 ${recipientLabel})`
			: isProgress
				? `[progress from ${from}]${taskTag} (阶段进展给 ${recipientLabel} · 仍在执行中)`
				: `[reply from ${from}]${taskTag} (上报给 ${recipientLabel})`;
		const fullText = `${header}\n${event.text}${doneHint}${unregisteredNote}`;
		const item = {
			kind: "report" as const,
			from,
			to: recipient?.name ?? (routeTarget || "vacant"),
			...(event.taskId ? { taskId: event.taskId } : {}),
			text: fullText,
		};
		if (!isProgress && !isDone) {
			this.host.noteAwaitingReply(sender.name, recipient?.name ?? "boss");
		}
		if (recipient && !this.host.pausedTarget(recipient.name)) {
			// 只有「非紧急且不结单」的常规进展才走部长的 follow-up 批量器（既有语义）。
			// 完工回执（done）必须先进 intercept：屏障在场时缓冲/聚合，无屏障时拦截返回 pass，照原路直投。
			const batchableFollowUp = !urgent && !isDone && recipient.role === "manager";
			if (batchableFollowUp) {
				this.deliverSuperiorFollowUp(recipient.name, {
					text: fullText,
					kind: "report",
					from,
					taskId: event.taskId,
					department: targetDept,
				});
				return;
			}
			const intercepted = urgent || isDone
				? this.host.waitBarriers.intercept(recipient.name, {
					taskId: event.taskId,
					from,
					department: targetDept,
					text: fullText,
					urgent,
					// 同样只让「确属该工单」且登记落盘的完工回执收口屏障；未登记直投，门闩保留。
					settlesTask: settled,
					// 越级告警的完工回执同样必须立即到达。
					deferrable: isDone && !escalate,
				})
				: undefined;
			if (intercepted?.action === "buffered") return;
			const payload = intercepted && intercepted.action === "flush" ? intercepted.text : fullText;
			// 紧急 blocker / critical 汇报向运行中部长必须以 steer 立即打断，不能压入普通 followUp 缓冲。
			const deliveryMode = urgent ? "steer" : undefined;
			void this.host.pool.insert(recipient.name, payload, undefined, deliveryMode).catch(() =>
				this.host.queueHandover(targetDept, { ...item, text: payload }),
			);
			return;
		}
		this.host.queueHandover(targetDept, item);
	}

	private async executeMemberTalk(
		actor: MemberIdentity,
		event: TalkEvent,
	): Promise<MemberRpcReply & { stale?: boolean }> {
		const sender = this.host.reload().members[actor.name];
		if (!sender || sender.name === "boss" || (sender.generation ?? 1) !== actor.generation) {
			return { ok: false, text: "成员会话已失效或代次已过期", stale: true };
		}
		const result = await this.host.sendTalk(actor.name, event.target, event.text, event.taskId);
		return {
			ok: result.ok,
			text: result.message,
			...(result.ok ? { details: { target: result.target, codename: result.codename } } : {}),
		};
	}

	async handleMemberTalk(actor: MemberIdentity, event: TalkEvent): Promise<void> {
		const out = await this.executeMemberTalk(actor, event);
		if (!out.stale && !out.ok) {
			await this.replyToManager(actor, out.text);
		}
	}

	private async executeMemberReworkTask(
		actor: MemberIdentity,
		event: ReworkTaskEvent,
	): Promise<MemberRpcReply & { stale?: boolean }> {
		const sender = this.host.reload().members[actor.name];
		if (!sender || sender.name === "boss" || (sender.generation ?? 1) !== actor.generation) {
			return { ok: false, text: "成员会话已失效或代次已过期", stale: true };
		}
		const result = await this.host.reworkTask(actor.name, event.taskId, event.text);
		return {
			ok: result.ok,
			text: result.message,
			...(result.ok ? { details: { taskId: result.taskId, target: result.target, codename: result.codename } } : {}),
		};
	}

	async handleMemberReworkTask(actor: MemberIdentity, event: ReworkTaskEvent): Promise<void> {
		const out = await this.executeMemberReworkTask(actor, event);
		if (!out.stale) await this.replyToManager(actor, out.text);
	}

	private async executeMemberFinishTask(
		actor: MemberIdentity,
		event: FinishTaskEvent,
	): Promise<MemberRpcReply & { stale?: boolean }> {
		const sender = this.host.reload().members[actor.name];
		if (!sender || sender.name === "boss" || (sender.generation ?? 1) !== actor.generation) {
			return { ok: false, text: "成员会话已失效或代次已过期", stale: true };
		}
		const ids: string[] = [];
		const seen = new Set<string>();
		for (const raw of [...(event.taskId ? [event.taskId] : []), ...(event.taskIds ?? [])]) {
			const clean = String(raw ?? "").trim();
			if (!clean || seen.has(clean)) continue;
			seen.add(clean);
			ids.push(clean);
		}
		if (ids.length === 0) {
			return { ok: false, text: "finish_task 需要提供 taskId 或非空的 taskIds 列表" };
		}
		if (ids.length === 1) {
			const result = await this.host.finishTask(actor.name, ids[0]!, {
				outcome: event.outcome,
				summary: event.summary,
			});
			return {
				ok: result.ok,
				text: result.message,
				...(result.ok
					? {
							details: {
								taskId: result.taskId,
								target: result.target,
								codename: result.codename,
								outcome: result.outcome,
								...(result.reportPath ? { reportPath: result.reportPath } : {}),
							},
						}
					: {}),
			};
		}
		const batch = await this.host.finishTasks(actor.name, ids, {
			outcome: event.outcome,
			summary: event.summary,
		});
		return {
			ok: batch.ok,
			text: batch.message,
			details: {
				taskIds: ids,
				outcome: batch.outcome,
				succeeded: batch.succeeded,
				failed: batch.failed,
			},
		};
	}

	async handleMemberFinishTask(actor: MemberIdentity, event: FinishTaskEvent): Promise<void> {
		const out = await this.executeMemberFinishTask(actor, event);
		if (!out.stale) await this.replyToManager(actor, out.text);
	}

	private async executeMemberUpdateTask(
		actor: MemberIdentity,
		event: UpdateTaskEvent,
	): Promise<MemberRpcReply & { stale?: boolean }> {
		const sender = this.host.reload().members[actor.name];
		if (!sender || sender.name === "boss" || (sender.generation ?? 1) !== actor.generation) {
			return { ok: false, text: "成员会话已失效或代次已过期", stale: true };
		}
		const result = await this.host.updateTask(actor.name, event.taskId, {
			...(event.title !== undefined ? { title: event.title } : {}),
			...(event.goal !== undefined ? { goal: event.goal } : {}),
			...(event.files !== undefined ? { files: event.files } : {}),
			...(event.context !== undefined ? { context: event.context } : {}),
			...(event.boundaries !== undefined ? { boundaries: event.boundaries } : {}),
			...(event.verify !== undefined ? { verify: event.verify } : {}),
		});
		const warnBlock = result.ok && result.warnings?.length
			? `\n[注意 · 文件边界重叠]\n${result.warnings.map((w) => `- ${w}`).join("\n")}`
			: "";
		return {
			ok: result.ok,
			text: `${result.message}${warnBlock}`,
			...(result.ok
				? {
						details: {
							taskId: result.taskId,
							target: result.target,
							codename: result.codename,
							...(result.state ? { state: result.state } : {}),
							...(result.stateReloadFailed ? { stateReloadFailed: true } : {}),
							...(result.reactivated ? { reactivated: true } : {}),
						},
					}
				: {}),
		};
	}

	async handleMemberUpdateTask(actor: MemberIdentity, event: UpdateTaskEvent): Promise<void> {
		const out = await this.executeMemberUpdateTask(actor, event);
		if (!out.stale) await this.replyToManager(actor, out.text);
	}

	handleMemberPlan(actor: MemberIdentity, event: PlanEvent): void {
		const sender = this.host.reload().members[actor.name];
		if (!sender || sender.name === "boss" || (sender.generation ?? 1) !== actor.generation) return;
		const result = this.host.updatePlan(actor.name, {
			...(event.taskId ? { taskId: event.taskId } : {}),
			...(event.note ? { note: event.note } : {}),
			steps: event.steps,
		});
		if (!result.ok) {
			void this.replyToManager(actor, `plan 同步未生效：${result.message}`);
		}
	}

	private executeMemberBoard(
		actor: MemberIdentity,
		event: BoardEvent,
	): MemberRpcReply & { stale?: boolean } {
		const team = this.host.reload();
		const sender = team.members[actor.name];
		if (!sender || sender.name === "boss" || (sender.generation ?? 1) !== actor.generation) {
			return { ok: false, text: "成员会话已失效或代次已过期", stale: true };
		}
		const targetDept = event.department?.trim() || departmentOf(sender);
		const isWrite = event.content !== undefined;
		const verdict = authorize(team, {
			from: actor.name,
			action: "board",
			department: targetDept,
			boardMode: isWrite ? "write" : "read",
		});
		if (!verdict.ok) {
			return { ok: false, text: verdict.reason ?? "board refused" };
		}
		if (isWrite) {
			const path = this.host.writeDepartmentBoard(targetDept, event.content ?? "");
			return {
				ok: true,
				text: `已更新「${targetDept}」部门看板（${path}），已同步本部门及直属子部门成员。`,
				details: { department: targetDept, path },
			};
		}
		const text = this.host.readDepartmentBoard(targetDept);
		return {
			ok: true,
			text: text.trim() ? `「${targetDept}」部门看板：\n${text}` : `(「${targetDept}」部门看板为空)`,
			details: { department: targetDept, length: text.length },
		};
	}

	async handleMemberBoard(actor: MemberIdentity, event: BoardEvent): Promise<void> {
		const out = this.executeMemberBoard(actor, event);
		if (!out.stale) await this.replyToManager(actor, out.text);
	}

	private async executeMemberWorktree(
		actor: MemberIdentity,
		event: WorktreeEvent,
		options?: { fromRpc?: boolean },
	): Promise<MemberRpcReply & { stale?: boolean }> {
		const team = this.host.reload();
		const sender = team.members[actor.name];
		if (!sender || sender.name === "boss" || (sender.generation ?? 1) !== actor.generation) {
			return { ok: false, text: "成员会话已失效或代次已过期", stale: true };
		}
		const baseVerdict = authorize(team, {
			from: actor.name,
			action: "worktree",
			department: sender.department || undefined,
		});
		if (!baseVerdict.ok) {
			return { ok: false, text: baseVerdict.reason ?? "worktree refused" };
		}
		const dept = sender.department;
		if (event.action === "init") {
			const existingDeptWt = this.host.departmentWorktreeOf(dept);
			if (existingDeptWt && !existsSync(existingDeptWt.path)) {
				const staleWarn = await this.host.releaseWorktreeHolders(existingDeptWt.taskId);
				if (staleWarn) {
					return {
						ok: false,
						text: `部门「${dept}」主分支目录已失联，释放旧目录占用失败（若当前会话正在运行请先结束本轮后重试 worktree init）：${staleWarn}`,
					};
				}
			}
			const ensured = this.host.ensureDepartmentWorktree(dept, { owner: actor.name });
			if (!ensured.ok) return { ok: false, text: ensured.message };
			if (options?.fromRpc) {
				const alreadyBound = this.host.pool.memberDir(actor.name) === ensured.record.path;
				if (!alreadyBound) {
					setImmediate(() => {
						if (this.host.stopped || this.host.closing) return;
						void this.host.bindMemberWorktree(actor.name, ensured.record);
					});
				}
				const note = alreadyBound
					? "\n当前会话已驻留在本部门工作树中，可直接在部门主分支内操作。"
					: "\n部门主分支已就绪（同轮可立即向本部门 worker 派发隔离写单；你自身会话的写目录将在本轮结束后自动切入部门工作树）。";
				return {
					ok: true,
					text: `${ensured.message}${note}`,
					details: {
						taskId: ensured.record.taskId,
						branch: ensured.record.branch,
						path: ensured.record.path,
					},
				};
			}
			const bindWarn = await this.host.bindMemberWorktree(actor.name, ensured.record);
			const note = bindWarn ? `\n[提示] ${bindWarn}` : "\n已将你的会话目录切入本部门工作树，可在部门主分支内直接操作。";
			return {
				ok: true,
				text: `${ensured.message}${note}`,
				details: { taskId: ensured.record.taskId, branch: ensured.record.branch, path: ensured.record.path },
			};
		}
		if (event.action === "sync") {
			const targetId = event.taskId?.trim();
			const deptWt = targetId ? this.host.worktreeOf(targetId) : this.host.departmentWorktreeOf(dept);
			if (!deptWt) {
				return {
					ok: false,
					text: targetId
						? `未找到工作树 ${targetId}`
						: `「${dept}」部门尚未建立部门主分支，无需 sync（如需改代码请先调 worktree({ action: "init" })）。`,
				};
			}
			if (!isDepartmentWorktree(deptWt) || deptWt.department !== dept) {
				return { ok: false, text: `拒绝：worktree sync 只能同步你所在的「${dept}」部门主分支。` };
			}
			const synced = this.host.syncWorktree(deptWt.taskId);
			return { ok: synced.ok, text: synced.message };
		}
		if (event.action === "list") {
			const own = this.host.worktreeList().filter((record) => {
				const wtDept = this.host.resolveWorktreeDepartment(record);
				if (wtDept && (isSameOrDirectChildDepartment(team, wtDept, dept) || actingSuperiorOfDepartment(team, wtDept) === actor.name)) {
					return true;
				}
				// 建部/调动移交到本部长名下的历史任务 worktree（原基线在根仓或父部门）：允许在 list 中可见并只读 show。
				if (!isDepartmentWorktree(record)) {
					const taskRec = this.host.assignedTasks.get(record.taskId);
					if (taskRec && taskRec.assigner === actor.name) return true;
				}
				return false;
			});
			if (own.length === 0) {
				return { ok: true, text: `你所在的「${dept}」部门及直属子部门当前没有隔离中的 worktree。`, details: { count: 0 } };
			}
			const lines = own.map((r) => {
				const validity = inspectWorktreeValidity(r);
				const tag = validity.valid ? `[有效：${validity.reason}]` : `[无效：${validity.reason}]`;
				const wtDept = this.host.resolveWorktreeDepartment(r);
				const kindTag = isDepartmentWorktree(r) ? " [部门主分支]" : "";
				const deptTag = wtDept && wtDept !== dept ? ` [${wtDept}]` : "";
				return `${r.taskId}${kindTag}${deptTag}  ${r.branch || "(无分支)"}  基线 ${r.base || "未知"}  ${tag}  ${r.path}`;
			});
			return {
				ok: true,
				text: `「${dept}」部门隔离 worktree（共 ${own.length} 项）：\n${lines.join("\n")}`,
				details: { count: own.length },
			};
		}
		if (event.action === "prune") {
			const result = this.host.pruneWorktrees({
				filter: (record) => {
					const wtDept = this.host.resolveWorktreeDepartment(record);
					return Boolean(
						wtDept && (isSameOrDirectChildDepartment(team, wtDept, dept) || actingSuperiorOfDepartment(team, wtDept) === actor.name),
					);
				},
				pruneOrphanBranches: false,
			});
			return { ok: result.ok, text: result.message };
		}
		const taskId = event.taskId?.trim();
		if (!taskId) {
			return { ok: false, text: `worktree ${event.action} 需要传入 taskId` };
		}
		const record = this.host.worktreeList().find((r) => r.taskId === taskId);
		if (!record) {
			return { ok: false, text: `任务 ${taskId} 没有隔离 checkout` };
		}
		const wtDept = this.host.resolveWorktreeDepartment(record);
		const targetVerdict = authorize(team, {
			from: actor.name,
			action: "worktree",
			department: wtDept,
		});
		const transferredAssignedTask = Boolean(
			!isDepartmentWorktree(record) && this.host.assignedTasks.get(record.taskId)?.assigner === actor.name,
		);
		// 对移交到本部长验收的历史工单工作树：放行只读 show（便于验收 diff），并让 merge 走下方基线校验给出明确提示；drop 仍严守部门边界。
		if (!targetVerdict.ok && !(transferredAssignedTask && (event.action === "show" || event.action === "merge"))) {
			return { ok: false, text: targetVerdict.reason ?? "worktree refused" };
		}
		if (event.action === "show") {
			const inspected = this.host.inspectWorktree(taskId);
			const text = inspected.diff ? `${inspected.message}\n\n${inspected.diff}` : inspected.message;
			return { ok: inspected.ok, text };
		}
		if (event.action === "merge") {
			if (isDepartmentWorktree(record) && record.department === dept) {
				return {
					ok: false,
					text: `拒绝：不能自行将本部门主分支 ${record.branch} 合入上级主分支；请保留现场并调 report(kind="done") 交由上级验收合并。`,
				};
			}
			const deptWt = this.host.departmentWorktreeOf(dept);
			if (!deptWt) {
				return {
					ok: false,
					text: `拒绝：「${dept}」部门尚未建立部门主分支，无法在部门内合并 ${taskId}（若该任务基线为根主分支请交由上级合并）。`,
				};
			}
			if (record.base !== deptWt.branch) {
				return {
					ok: false,
					text: `拒绝：${taskId} 的基线为 ${record.base || "未知"}，并非「${dept}」部门主分支 ${deptWt.branch}；为防止越权合并上级主分支已拒绝，请交由对应基线负责人合并。`,
				};
			}
			// 统一走安全入口：预检（下级依赖等）通过后才释放子部门部长的驻留，失败自动重绑。
			const merged = await this.host.settleWorktree(taskId, "merge", { targetDir: deptWt.path, requester: actor.name });
			return { ok: merged.ok, text: merged.message };
		}
		if (isDepartmentWorktree(record) && record.department === dept) {
			return {
				ok: false,
				text: `拒绝：不能在自身会话运行期间自行丢弃本部门主分支工作树 ${record.taskId}；如需清理请结束本部门任务并交由上级验收合并或 drop。`,
			};
		}
		const dropped = await this.host.settleWorktree(taskId, "drop");
		return { ok: dropped.ok, text: dropped.message };
	}

	async handleMemberWorktree(actor: MemberIdentity, event: WorktreeEvent): Promise<void> {
		const out = await this.executeMemberWorktree(actor, event);
		if (!out.stale) await this.replyToManager(actor, out.text);
	}

	private async executeMemberDept(
		actor: MemberIdentity,
		event: DeptEvent,
	): Promise<MemberRpcReply & { stale?: boolean }> {
		const team = this.host.reload();
		const sender = team.members[actor.name];
		if (!sender || sender.name === "boss" || (sender.generation ?? 1) !== actor.generation) {
			return { ok: false, text: "成员会话已失效或代次已过期", stale: true };
		}
		const verdict = authorize(team, { from: actor.name, action: "dept" });
		if (!verdict.ok) {
			return { ok: false, text: verdict.reason ?? "dept refused" };
		}
		if (event.action === "create") {
			const deptName = (event.name ?? event.department ?? "").trim();
			const manager = (event.manager ?? "").trim();
			if (!deptName || !manager) {
				return { ok: false, text: "dept create 需要提供子部门名 name 和部长 manager" };
			}
			const result = await this.host.createDepartment(deptName, manager, {
				parent: sender.department,
				members: event.members,
				actor: actor.name,
			});
			return { ok: result.ok, text: result.message, ...(result.department ? { details: { department: result.department } } : {}) };
		}
		if (event.action === "move") {
			const targetDept = (event.department ?? event.name ?? "").trim();
			const members = Array.isArray(event.members) ? event.members : [];
			if (!targetDept || members.length === 0) {
				return { ok: false, text: "dept move 需要提供目标部门 department 和成员列表 members" };
			}
			const result = await this.host.moveMembers(targetDept, members, { actor: actor.name });
			return { ok: result.ok, text: result.message, ...(result.moved ? { details: { moved: result.moved } } : {}) };
		}
		if (event.action === "dissolve") {
			const targetDept = (event.department ?? event.name ?? "").trim();
			if (!targetDept) {
				return { ok: false, text: "dept dissolve 需要提供要解散的直属空子部门名 department" };
			}
			const result = await this.host.dissolveEmptyDepartment(targetDept, { actor: actor.name });
			return { ok: result.ok, text: result.message, ...(result.department ? { details: { department: result.department } } : {}) };
		}
		const targetDept = (event.department ?? event.name ?? "").trim();
		const manager = (event.manager ?? "").trim();
		if (!targetDept || !manager) {
			return { ok: false, text: "dept lead 需要提供直属子部门 department 和新部长 manager" };
		}
		const result = await this.host.appointManager(targetDept, manager, { actor: actor.name });
		return { ok: result.ok, text: result.message, details: { department: targetDept } };
	}

	async handleMemberDept(actor: MemberIdentity, event: DeptEvent): Promise<void> {
		const out = await this.executeMemberDept(actor, event);
		if (!out.stale) await this.replyToManager(actor, out.text);
	}

	async handleDelegate(actor: MemberIdentity, event: DelegateEvent): Promise<void> {
		try {
			const out = await this.executeDelegate(actor, event);
			if (!out.stale) await this.replyToManager(actor, out.text);
		} catch (error) {
			await this.replyToManager(actor, `请求未完成：${(error as Error).message}`);
		}
	}

	private async executeDelegate(
		actor: MemberIdentity,
		event: DelegateEvent,
		options?: { fromRpc?: boolean },
	): Promise<MemberRpcReply & { stale?: boolean }> {
		const manager = this.host.team.members[actor.name];
		if (!manager || manager.name === "boss" || (manager.generation ?? 1) !== actor.generation) {
			return { ok: false, text: "成员会话已失效或代次已过期", stale: true };
		}
		// `hire: []` 是显式的空雇佣请求，不是「没传 hire」：旧实现按 length 判空后落到建单分支，
		// 会把一次空 hire + task 静默建成任务。这里在语义分派前拒绝，RPC 与单向事件两条入口一致。
		if (event.hire !== undefined && event.hire.length === 0) {
			return { ok: false, text: "拒绝：hire 不能是空数组；请至少指定一名成员，或去掉 hire 改用 target + task 建任务。" };
		}
		if (event.hire?.length) {
			const department = manager.department;
			const result = await this.host.hire(
				event.hire.map((member) => {
					const targetDept = member.department?.trim() || department;
					const explicitParent = member.parentDepartment?.trim();
					const parentDepartment = explicitParent || (targetDept !== department ? department : undefined);
					return {
						...member,
						role: (member.role as Role | undefined) ?? "worker",
						department: targetDept,
						...(parentDepartment ? { parentDepartment } : {}),
					};
				}),
				{ ...actor, department },
				options?.fromRpc ? { nonBlockingApproval: true } : undefined,
			);
			if (result.status === "pending") {
				return {
					ok: false,
					text: result.message,
					details: { status: "pending", ...(result.requestId ? { approvalId: result.requestId } : {}) },
				};
			}
			return {
				ok: result.ok,
				text: result.message,
				...(result.ok ? { details: { members: result.members.map((m) => m.name), count: result.members.length } } : {}),
			};
		}
		if (event.fire?.length) {
			const targets = event.fire.map((name) => locate(this.host.team, name));
			for (const name of event.fire) {
				const verdict = authorize(this.host.team, { from: actor.name, action: "fire", target: name });
				if (!verdict.ok) {
					return { ok: false, text: verdict.reason ?? "fire refused" };
				}
			}
			const result = await this.host.fire(targets.map((target) => target!.name), actor.name);
			return { ok: result.ok, text: result.message };
		}

		const verdict = authorize(this.host.team, { from: actor.name, action: "create_task", target: event.target });
		const target = verdict.ok ? locate(this.host.team, event.target) : undefined;
		if (!target) {
			return { ok: false, text: verdict.reason ?? "create_task refused" };
		}
		if (event.readOnly && event.isolate) {
			return { ok: false, text: "create_task 不能同时指定 readOnly: true 与 isolate: true（只读分析单不建隔离 worktree，请二选一）。" };
		}
		const brief = event.title || event.parentTaskId || event.files || event.context || event.boundaries || event.verify || event.isolate || event.readOnly
			? {
				...(event.title !== undefined ? { title: event.title } : {}),
				...(event.parentTaskId?.trim() ? { parentTaskId: event.parentTaskId.trim() } : {}),
				files: event.files,
				context: event.context,
				boundaries: event.boundaries,
				verify: event.verify,
				...(event.isolate ? { isolate: true } : {}),
				...(event.readOnly ? { readOnly: true } : {}),
			}
			: undefined;
		const goal = event.goal ?? event.task;
		const result = await this.host.createTask(target.name, goal, manager.name, undefined, brief);
		const warn = result.warnings?.length ? `\n注意：${result.warnings.join("；")}` : "";
		const reverseTask = this.host.assignedTasksOf(manager.name).find((t) => t.assigner === target.name);
		const loopHint = reverseTask
			? `\n提示：你名下正有 ${target.codename} 派出的任务 ${reverseTask.taskId}；若本次是为了向对方交卷，下次直接调 report({ taskId: "${reverseTask.taskId}", kind: "done", text }) 即可。`
			: "";
		return {
			ok: true,
			text: `已为 ${target.codename} 创建任务（task ${result.taskId}）；对方提交验收后请调用 finish_task 结单。${warn}${loopHint}`,
			details: {
				taskId: result.taskId,
				target: result.target,
				codename: target.codename,
				reportPath: result.reportPath,
				...(result.warnings?.length ? { warnings: result.warnings } : {}),
			},
		};
	}

	async handleMemberRpc(
		actor: MemberIdentity,
		request: Exclude<MemberRpcPayload, { kind: "note" }>,
	): Promise<MemberRpcReply> {
		try {
			switch (request.kind) {
				case "talk": {
					const { stale: _s, ...reply } = await this.executeMemberTalk(actor, request);
					return reply;
				}
				case "rework_task": {
					const { stale: _s, ...reply } = await this.executeMemberReworkTask(actor, request);
					return reply;
				}
				case "finish_task": {
					const { stale: _s, ...reply } = await this.executeMemberFinishTask(actor, request);
					return reply;
				}
				case "update_task": {
					const { stale: _s, ...reply } = await this.executeMemberUpdateTask(actor, request);
					return reply;
				}
				case "board": {
					const { stale: _s, ...reply } = this.executeMemberBoard(actor, request);
					return reply;
				}
				case "worktree": {
					const { stale: _s, ...reply } = await this.executeMemberWorktree(actor, request, { fromRpc: true });
					return reply;
				}
				case "dept": {
					const { stale: _s, ...reply } = await this.executeMemberDept(actor, request);
					return reply;
				}
				case "delegate": {
					const { stale: _s, ...reply } = await this.executeDelegate(actor, request, { fromRpc: true });
					return reply;
				}
			}
		} catch (error) {
			return { ok: false, text: `请求未完成：${(error as Error).message}` };
		}
	}

	async replyToManager(actor: MemberIdentity, text: string): Promise<void> {
		const member = this.host.reload().members[actor.name];
		if (!member || this.host.stopped || this.host.stoppingMembers.has(actor.name) || member.generation !== actor.generation) return;
		const payload = messageFrom("steward", text);
		// 暂停中的成员不直投（会把它从暂停态唤醒）；但不能像旧实现那样直接 return 丢掉回执：
		// 先落部门交接簿，恢复后由 replayHandovers 原样回放。
		if (this.host.pausedTarget(member.name)) {
			const saved = this.persistManagerReceipt(member, payload, true);
			if (!saved) {
				this.host.onWarning(`回执投递失败（${member.codename}）：成员处于暂停态且无部门交接簿可兜底，回执未落盘`);
			}
			return;
		}
		try {
			await this.host.pool.insert(member.name, payload);
		} catch (error) {
			// `pool.insert` 失败不能静默吞掉：回执正文与错误原因都留痕，并尝试转交接簿，
			// 让进程重启后仍能由 replayHandovers 送到收件人。
			const saved = this.persistManagerReceipt(member, payload, false);
			this.host.onWarning(
				`回执投递失败（${member.codename}）：${(error as Error).message}${saved ? "；已保存到部门交接簿，重启后回放" : "；无部门交接簿可兜底，回执未落盘"}`,
			);
		}
	}

	/** 把管理侧回执落到部门交接簿；返回是否真的找到可落盘的部门。 */
	private persistManagerReceipt(member: Member, payload: string, silent: boolean): boolean {
		const department = member.department;
		if (!department) return false;
		this.host.queueHandover(
			department,
			{ kind: "receipt", from: "steward", to: member.name, text: payload },
			{ silent },
		);
		return true;
	}
}
