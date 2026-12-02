/**
 * 汇聚等待屏障（Join Barrier）：
 *
 * boss 或 manager 并行派出多条任务后调用 `wait({ tasks?, mode: "all" })`，
 * 屏障会缓冲非紧急的常规完工回执，直到目标任务全部结束（或 15 分钟兜底超时 / 紧急失败 / 用户介入），
 * 再合并成一条批量回执唤醒调用方，避免每完工一条就唤醒一次整轮模型推理。
 */

/** 内置兜底唤醒时长：15 分钟（900 秒）。 */
export const DEFAULT_WAIT_SECONDS = 15 * 60;

/** 取生效的兜底等待秒数（生产固定 15 分钟；单测可通过 `PI_STEWARD_WAIT_SECONDS` 缩短）。 */
export function resolveWaitSeconds(): number {
	const override = Number(process.env.PI_STEWARD_WAIT_SECONDS);
	return Number.isFinite(override) && override > 0 ? override : DEFAULT_WAIT_SECONDS;
}

export type WaitMode = "any" | "all";

export interface WaitRequest {
	seconds: number;
	tasks?: string[];
	mode?: WaitMode;
}

export interface BufferedReceipt {
	taskId?: string;
	from?: string;
	department?: string;
	text: string;
	/**
	 * 这条回执是否代表「该工单已结束」——只有结单类回执才收缩 `remaining`。
	 * 调用方核过归属（`taskMatchesSender`）后传 `true`。
	 */
	settlesTask?: boolean;
	/**
	 * 是否可以「等待收齐再合并」，而不必打断调用方当前回合。
	 * 完工回执（done）传 `true`：属本批就进缓冲，不属本批按原模式直投（不破屏障）；
	 * 失败 / 阻塞 / 卡死等紧急告警不传，一律立即断屏。
	 */
	deferrable?: boolean;
}

export interface BarrierEntry {
	owner: string;
	/** 登记时的目标任务集合（按顺序保留，便于渲染汇总头）。 */
	targets: string[];
	/** 尚未收口的任务编号。 */
	remaining: Set<string>;
	/** 已缓冲待合并投递的非紧急回执。 */
	collected: BufferedReceipt[];
}

export type BarrierOutcome =
	/** 不进缓冲：调用方按原样直投（无屏障、非本批工单、无编号系统消息、只报进展的回执都走这里）。 */
	| { action: "pass" }
	| { action: "buffered"; remaining: number }
	| { action: "flush"; text: string; urgent: boolean; collected: BufferedReceipt[] };

/** 根据参数推导生效的等待模式：仅显式传 mode="all" 时开启汇聚屏障，默认一律 "any"（谁先完工/报进展立刻唤醒）。 */
export function resolveWaitMode(request: Pick<WaitRequest, "tasks" | "mode">): WaitMode {
	return request.mode === "all" ? "all" : "any";
}

/** 将多条缓冲回执合并成一条紧凑消息。 */
export function formatBarrierBatch(
	collected: readonly BufferedReceipt[],
	options: {
		reason: "completed" | "urgent" | "timeout" | "interrupted";
		total: number;
		remaining?: readonly string[];
	},
): string {
	const body = collected.map((item) => item.text).join("\n\n---\n\n");
	if (options.reason === "completed" && collected.length === 1) {
		return body;
	}
	const pendingNote = options.remaining?.length ? `（仍在途：${options.remaining.join("、")}）` : "";
	let header: string;
	switch (options.reason) {
		case "completed":
			header = `[steward 批量回执] 等待的 ${options.total} 项任务已全部完成（合并 ${collected.length} 条回执）：`;
			break;
		case "urgent":
			header = `[steward 批量回执 · 提前唤醒] 收到紧急告警，以下一并交付已收集的 ${collected.length} 条回执${pendingNote}：`;
			break;
		case "timeout":
			header = options.remaining?.length
				? `[steward 等待到期] 已收集 ${collected.length}/${options.total} 项回执${pendingNote}。请先处理/验收已收到的部分，其余在途任务可按需继续等待或跟进：`
				: `[steward 等待到期] 已收集 ${collected.length}/${options.total} 项回执，请核对当前进度并继续：`;
			break;
		case "interrupted":
			header = `[steward 批量回执] 等待提前结束，交付已缓冲的 ${collected.length} 条回执${pendingNote}：`;
			break;
	}
	return body ? `${header}\n\n${body}` : header;
}

/**
 * 管理所有等待者（`"boss"` 与各 `manager` 成员）的汇聚屏障。
 * 纯内存数据结构，零磁盘 IO，方便单测直接驱动。
 */
export class WaitBarrierManager {
	private readonly barriers = new Map<string, BarrierEntry>();

	has(owner: string): boolean {
		return this.barriers.has(owner);
	}

	get(owner: string): BarrierEntry | undefined {
		return this.barriers.get(owner);
	}

	/**
	 * 为调用方登记一个 `mode: "all"` 屏障。
	 * 若目标任务均不在途（`activeTaskIds` 为空），不登记屏障，返回 `undefined`。
	 */
	arm(owner: string, activeTaskIds: readonly string[]): BarrierEntry | undefined {
		const unique = [...new Set(activeTaskIds.filter(Boolean))];
		if (unique.length === 0) return undefined;
		const existing = this.barriers.get(owner);
		const entry: BarrierEntry = {
			owner,
			targets: unique,
			remaining: new Set(unique),
			// 保留前一个未刷出的缓冲（理论上极少发生），绝不丢回执。
			collected: existing ? [...existing.collected] : [],
		};
		this.barriers.set(owner, entry);
		return entry;
	}

	/**
	 * 拦截投递给 `owner` 的一条回执或紧急消息。
	 *
	 * - 没有活跃屏障 → `pass`（调用方照常投递）；
	 * - 紧急消息（失败 / 卡死 / 阻塞 report）→ 立刻打破屏障并合并已缓冲回执返回 `flush`（不看归属）；
	 * - 常规结单回执 → 缓冲并扣减 `remaining`，全部收口时返回 `flush`，否则返回 `buffered`；
	 * - 其它回执（外来工单 / 不结单的进展 / 无编号系统消息）→ `pass`，调用方原样直投且门闩保留。
	 */
	intercept(owner: string, receipt: BufferedReceipt & { urgent?: boolean }): BarrierOutcome {
		const entry = this.barriers.get(owner);
		if (!entry) return { action: "pass" };

		const taskId = receipt.taskId;
		const inBatch = typeof taskId === "string" && entry.remaining.has(taskId);
		const settles = receipt.settlesTask ?? true;

		// 真正紧急的回执一律先打破屏障，不看归属：外来工单的失败/阻塞同样要把调用方立刻唤醒。
		// 例外是完工回执（`deferrable`）：它属于「结单类」，可以等收齐合并，不必打断回合。
		if (receipt.urgent && !receipt.deferrable) {
			// 只有「已知 id 且确属结单」的紧急回执才从 `remaining` 摘下（如已终止任务的自动失败结算），
			// 否则（如仍活跃的阻塞 report）继续留在 `remaining`，聚合头里仍应显示为在途。
			if (inBatch && settles) entry.remaining.delete(taskId!);
			entry.collected.push({
				taskId,
				from: receipt.from,
				department: receipt.department,
				text: receipt.text,
				...(receipt.settlesTask === undefined ? {} : { settlesTask: receipt.settlesTask }),
			});
			this.barriers.delete(owner);
			const remaining = [...entry.remaining];
			const text = entry.collected.length === 1
				? receipt.text
				: formatBarrierBatch(entry.collected, { reason: "urgent", total: entry.targets.length, remaining });
			return { action: "flush", text, urgent: true, collected: entry.collected };
		}

		// 普通回执必须同时满足「仍在收口清单里」和「确属该工单的结单回执」才进缓冲：
		// `targets` 是登记时的快照，工单早前已收口时 `includes` 仍为真，不能当本批判据；
		// 归属由调用方（`taskMatchesSender` / `routeTarget`）核过后以 `settlesTask` 表达。
		// 不属于本屏障 → `pass`：调用方按原 route/紧急度直投，屏障原样保留。
		if (!inBatch || !settles) return { action: "pass" };

		entry.remaining.delete(taskId!);
		entry.collected.push({
			taskId,
			from: receipt.from,
			department: receipt.department,
			text: receipt.text,
		});

		if (entry.remaining.size === 0) {
			this.barriers.delete(owner);
			const text = formatBarrierBatch(entry.collected, { reason: "completed", total: entry.targets.length });
			return { action: "flush", text, urgent: false, collected: entry.collected };
		}

		return { action: "buffered", remaining: entry.remaining.size };
	}

	/**
	 * 任务被取消或停活时通知所有关注它的屏障（与显式 `cancelled` 结单同一实现）。
	 * 若某屏障因此再无在途目标，立即释放并返回待投递内容。
	 */
	notifyCancelled(taskIds: ReadonlySet<string>): Array<{ owner: string; text: string; collected: BufferedReceipt[] }> {
		return this.settle(taskIds, "cancelled");
	}

	/**
	 * 显式结单（`finish_task` 验收 done / 取消 cancelled）时结算所有关注该工单的屏障。
	 * 与 `notifyCancelled` 同构，只是按 `kind` 区分回执文案：
	 * 验收结单记「已验收结单」（reason `completed`），停止/取消记「已停止/取消」（reason `interrupted`）。
	 * 只对仍在 `entry.remaining` 里的工单号生效；未收齐时留在缓冲，`remaining` 归零才释放。
	 */
	settle(
		taskIds: ReadonlySet<string>,
		kind: "done" | "cancelled",
	): Array<{ owner: string; text: string; collected: BufferedReceipt[] }> {
		const released: Array<{ owner: string; text: string; collected: BufferedReceipt[] }> = [];
		for (const [owner, entry] of this.barriers) {
			let touched = false;
			for (const id of taskIds) {
				// 以 `remaining` 为准（`targets` 只是登记快照，工单早前收口后仍在快照里）；
				// 同一 id 重复 settle 只记一条缓冲，collected 长度不会溢出 targets 长度。
				if (!entry.remaining.has(id)) continue;
				entry.remaining.delete(id);
				touched = true;
				entry.collected.push({
					taskId: id,
					from: "steward",
					text: kind === "done" ? `[steward] 任务 ${id} 已验收结单。` : `[steward] 任务 ${id} 已停止/取消。`,
				});
			}
			if (!touched || entry.remaining.size > 0) continue;
			this.barriers.delete(owner);
			const text = formatBarrierBatch(entry.collected, {
				reason: kind === "done" ? "completed" : "interrupted",
				total: entry.targets.length,
			});
			released.push({ owner, text, collected: entry.collected });
		}
		return released;
	}

	/** 主动释放并取出已缓冲的回执（超时、用户介入、成员被解雇交接时用）。 */
	release(
		owner: string,
		reason: "timeout" | "interrupted" = "interrupted",
	): { text?: string; collected: BufferedReceipt[]; remaining: string[]; total: number } | undefined {
		const entry = this.barriers.get(owner);
		if (!entry) return undefined;
		this.barriers.delete(owner);
		const remaining = [...entry.remaining];
		const text = entry.collected.length > 0
			? formatBarrierBatch(entry.collected, { reason, total: entry.targets.length, remaining })
			: undefined;
		return { text, collected: entry.collected, remaining, total: entry.targets.length };
	}

	/** 停机清空全部屏障，不投递。 */
	clear(): void {
		this.barriers.clear();
	}
}
