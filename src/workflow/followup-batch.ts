/**
 * 运行中会话的消息合并缓冲器：
 *
 * - `FollowUpBatcher`（上级 `boss` 与现任 `manager`）：
 *   - 当上级正在执行回合（`running`）时，将非紧急 follow-up 消息按到达顺序暂存；
 *   - 多条消息合并时保留各自原始展示格式（不改写前缀或正文），以 `\n\n---\n\n` 拼接为一条；
 *   - 缓冲数量达到阈值（默认 5 条，含 5 条）时立刻合并并转为 `steer`；
 *   - 未达阈值时，待上级当前回合结束（boss `agent_settled` / 部长 `settled` 或 `waiting`）一次性合并投递。
 * - `SteerBatcher`（`boss` 运行中合并多路 `steer`）：
 *   - 当 `boss` 正在执行当前 LLM 回合（`running`）时，将多路并发到达的 `steer`（以及满 5 条升级为 `steer` 的批次）暂存；
 *   - 在当前回合的 `turn_end` 边界（或兜底 `agent_settled`）以 `\n\n---\n\n` 合并为一条 `steer` 一次性注入，
 *     避免多条 `steer` 逐条拆成多轮打断，且不引入任何额外延迟。
 */

/** 触发立即合并注入（steer）的 follow-up 数量阈值（含该值）。 */
export const FOLLOWUP_STEER_THRESHOLD = 5;

export interface QueuedFollowUp {
	text: string;
	kind?: "report" | "receipt";
	from?: string;
	taskId?: string;
	department?: string;
	/** 已落盘至 `boss-buffer.json` 时的去重与确认 ID，仅在成功投递后从磁盘摘除。 */
	persistedId?: string;
}

export function mergeFollowUpTexts(items: readonly Pick<QueuedFollowUp, "text">[]): string {
	return items.map((item) => item.text).join("\n\n---\n\n");
}

export class FollowUpBatcher {
	private readonly queues = new Map<string, QueuedFollowUp[]>();
	private readonly threshold: number;

	constructor(threshold = FOLLOWUP_STEER_THRESHOLD) {
		this.threshold = Math.max(1, threshold);
	}

	has(owner: string): boolean {
		return (this.queues.get(owner)?.length ?? 0) > 0;
	}

	count(owner: string): number {
		return this.queues.get(owner)?.length ?? 0;
	}

	/**
	 * 压入一条 follow-up；`allowSteer` 为真（默认）且达到阈值（≥ 5 条）时立即清空并返回合并后的注入载荷；
	 * 显式配置 `bossDelivery: "queue"` 时传 `allowSteer: false`，始终留在队列等回合结算统一投递。
	 */
	enqueue(
		owner: string,
		item: QueuedFollowUp,
		options?: { allowSteer?: boolean },
	): { action: "buffered"; count: number } | { action: "steer"; text: string; items: QueuedFollowUp[] } {
		const list = this.queues.get(owner) ?? [];
		list.push(item);
		if (options?.allowSteer !== false && list.length >= this.threshold) {
			this.queues.delete(owner);
			return { action: "steer", text: mergeFollowUpTexts(list), items: list };
		}
		this.queues.set(owner, list);
		return { action: "buffered", count: list.length };
	}

	/** 取出并清空某上级的全部缓冲 follow-up（回合结束合并投递或交接时使用）。 */
	flush(owner: string): { text: string; items: QueuedFollowUp[] } | undefined {
		const list = this.queues.get(owner);
		if (!list || list.length === 0) return undefined;
		this.queues.delete(owner);
		return { text: mergeFollowUpTexts(list), items: list };
	}

	/** 仅取出原始条目列表并清空（供部长离任转交接簿使用）。 */
	take(owner: string): QueuedFollowUp[] {
		const list = this.queues.get(owner);
		if (!list || list.length === 0) return [];
		this.queues.delete(owner);
		return list;
	}

	/** 停机时清空全部缓冲。 */
	clear(): void {
		this.queues.clear();
	}

	/**
	 * 当前有缓冲的上级名（boss 与现任部长混在同一张表里）。
	 *
	 * 停机保存缓冲时需要逐个 owner 取原文落盘，`flush` 会把多条拼成一段文本、丢掉
	 * `kind/from/taskId` 结构，所以这里只暴露名字，内容仍由调用方用 `take` 原样取走。
	 */
	owners(): string[] {
		return [...this.queues.keys()];
	}
}

/**
 * `steer` 消息合并缓冲器：与 `FollowUpBatcher` 共用条目格式与 `\n\n---\n\n` 分隔符，
 * 在回合进行中收集来自多人的 `steer` 消息，由调用方在 `turn_end`（或兜底 `agent_settled`）一次性合并注入。
 */
export class SteerBatcher {
	private readonly queues = new Map<string, QueuedFollowUp[]>();

	has(owner: string): boolean {
		return (this.queues.get(owner)?.length ?? 0) > 0;
	}

	count(owner: string): number {
		return this.queues.get(owner)?.length ?? 0;
	}

	enqueue(owner: string, item: QueuedFollowUp): number {
		const list = this.queues.get(owner) ?? [];
		list.push(item);
		this.queues.set(owner, list);
		return list.length;
	}

	flush(owner: string): { text: string; items: QueuedFollowUp[] } | undefined {
		const list = this.queues.get(owner);
		if (!list || list.length === 0) return undefined;
		this.queues.delete(owner);
		return { text: mergeFollowUpTexts(list), items: list };
	}

	take(owner: string): QueuedFollowUp[] {
		const list = this.queues.get(owner);
		if (!list || list.length === 0) return [];
		this.queues.delete(owner);
		return list;
	}

	clear(): void {
		this.queues.clear();
	}

	owners(): string[] {
		return [...this.queues.keys()];
	}
}
