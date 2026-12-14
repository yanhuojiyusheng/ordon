/**
 * Message merge buffer for running sessions:
 *
 * - `FollowUpBatcher` (superiors `boss` and the sitting `manager`):
 *   - while the superior is mid-turn (`running`), non-urgent follow-up messages are held in arrival order;
 *   - merged messages keep their own original display format (prefixes and bodies are not rewritten), joined into one
 *     with `\n\n---\n\n`;
 *   - once the buffered count reaches the threshold (default 5, inclusive), merge immediately and turn it into a `steer`;
 *   - below threshold, deliver as one merged batch when the superior's current turn ends (boss `agent_settled` /
 *     manager `settled` or `waiting`).
 * - `SteerBatcher` (merging several `steer` paths while `boss` is running):
 *   - while `boss` is executing the current LLM turn (`running`), concurrent arriving `steer`s (plus batches escalated to
 *     `steer` at 5 items) are held;
 *   - at the current turn's `turn_end` boundary (or the `agent_settled` fallback) they are joined with `\n\n---\n\n` into a
 *     single `steer` injected in one shot, so multiple `steer`s do not interrupt as several separate turns, with no extra
 *     latency introduced.
 */

/** Follow-up count threshold (inclusive) that triggers immediate merged injection (steer). */
export const FOLLOWUP_STEER_THRESHOLD = 5;

/** Default idle/waiting coalescing debounce window (ms) for merging back-to-back report/steer bursts before waking an idle superior. */
export const IDLE_COALESCE_MS = 120;

/** Hard cap (ms) from the first item in an idle coalescing burst so continuous traffic never starves wake-up. */
export const IDLE_COALESCE_MAX_MS = 500;

export interface QueuedFollowUp {
	text: string;
	kind?: "report" | "receipt";
	from?: string;
	taskId?: string;
	department?: string;
	/** Dedup/confirm ID once persisted to `boss-buffer.json`; removed from disk only after a successful delivery. */
	persistedId?: string;
	/** Version whose durable "receipt not routed" marker this item settles once it actually goes out (unset = the task's marker is cleared regardless of version). */
	receiptVersion?: number;
	/**
	 * Versioned markers of the receipts merged into this item (an aggregated barrier batch, for instance). They are settled only together with this item,
	 * so buffering the aggregate never counts as a routing.
	 */
	receiptsDone?: readonly { taskId: string; version: number }[];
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
	 * Push a follow-up; when `allowSteer` is true (default) and the threshold is reached (≥ 5 items), clear and return the
	 * merged injection payload immediately. With `bossDelivery: "queue"` configured, pass `allowSteer: false` to stay
	 * queued until the turn settles and deliver as one batch.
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

	/** Take and clear all buffered follow-ups of a superior (used when the turn ends and delivers merged, or on handover). */
	flush(owner: string): { text: string; items: QueuedFollowUp[] } | undefined {
		const list = this.queues.get(owner);
		if (!list || list.length === 0) return undefined;
		this.queues.delete(owner);
		return { text: mergeFollowUpTexts(list), items: list };
	}

	/** Read-only view of the buffered items (duplicate detection: a replayed receipt already parked must not be queued a second time). */
	items(owner: string): readonly QueuedFollowUp[] {
		return this.queues.get(owner) ?? [];
	}

	/** Take only the raw item list and clear it (used when a manager leaves and hands over to the handover book). */
	take(owner: string): QueuedFollowUp[] {
		const list = this.queues.get(owner);
		if (!list || list.length === 0) return [];
		this.queues.delete(owner);
		return list;
	}

	/** Clear all buffers at shutdown. */
	clear(): void {
		this.queues.clear();
	}

	/**
	 * Names of superiors currently having buffers (boss and the sitting manager share one table).
	 *
	 * At shutdown, saving buffers needs the original text per owner, while `flush` joins several into one text and drops the
	 * `kind/from/taskId` structure; so this only exposes the names, and the caller still takes the content verbatim with `take`.
	 */
	owners(): string[] {
		return [...this.queues.keys()];
	}
}

/**
 * `steer` message merge buffer: shares the item format and the `\n\n---\n\n` separator with `FollowUpBatcher`, collects
 * `steer` messages from multiple people while a turn is in progress, and the caller injects them merged in one shot at
 * `turn_end` (or the `agent_settled` fallback).
 */
export class SteerBatcher {
	private readonly queues = new Map<string, QueuedFollowUp[]>();

	has(owner: string): boolean {
		return (this.queues.get(owner)?.length ?? 0) > 0;
	}

	count(owner: string): number {
		return this.queues.get(owner)?.length ?? 0;
	}

	/** Read-only view of the buffered items (duplicate detection for a replayed receipt). */
	items(owner: string): readonly QueuedFollowUp[] {
		return this.queues.get(owner) ?? [];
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
