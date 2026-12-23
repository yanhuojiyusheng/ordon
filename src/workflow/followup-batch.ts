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

import type { NotificationCategory, NotificationGuard } from "./wait-barrier.js";

export type { NotificationCategory, NotificationGuard };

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
	/** Optional live-state guard validated before injecting this notification into the superior session. */
	guard?: NotificationGuard;
	/**
	 * Original individual items when multiple queued notifications were collapsed into one synthetic refill/batch item,
	 * allowing surgical per-part eviction if only some referenced tasks become stale before the next flush.
	 */
	mergedItems?: QueuedFollowUp[];
}

export interface NotificationTaskStateView {
	state: "active" | "queued" | "pending_review";
	reportedDone?: boolean;
	stateRevision?: number;
	deliverableVersion?: number;
	reworkCount?: number;
}

export interface NotificationWorkflowStateView {
	status: "running" | "awaiting_settlement" | "blocked" | "completed" | "cancelled";
	round: number;
	activitySeq?: number;
}

export interface NotificationValidationOptions {
	/** Terminal `bg_task` ids already inspected/cancelled by their owner, whose queued completion notices should be dropped. */
	acknowledgedBgTasks?: ReadonlySet<string>;
	/**
	 * Live active workflows from `workflows.json` keyed by `wfId`. When omitted (e.g. unreadable ledger or legacy
	 * callers), workflow guards fail open so notifications are never silently dropped without authoritative state.
	 */
	workflows?: ReadonlyMap<string, NotificationWorkflowStateView>;
	/**
	 * Narrow eviction to one guard category: notifications of every other category stay valid regardless of the task map, so
	 * evicting one notification kind never drops live sibling messages in the same batch.
	 */
	onlyDropCategory?: NotificationCategory;
}

/**
 * Pure validity predicate checked right before injecting a buffered notification (and during eager task/workflow transition eviction).
 *
 * - Untagged items (`guard === undefined`), `"talk"`, `"system"`, and `"workflow_terminal"` (already-archived read-only/cancelled) notices are always kept.
 * - `"workflow_ready"` is valid only while the live workflow still exists in `"awaiting_settlement"` on the same `workflowRound`.
 * - `"workflow_blocked"` is valid only while the live workflow still exists in `"blocked"` on the same `workflowRound`.
 * - `"bg_complete"` is dropped once its `bg-*` id has already been inspected (`status`) or cancelled by the owner.
 * - `"deliver"` is valid only while the task still exists in `pending_review` on the same deliverable version & rework round.
 * - `"progress"`, `"blocker"`, and `"stall"` are valid only while the task still exists in `"active"`/`"queued"` (`reportedDone !== true`)
 *   on the same rework round & deliverable version — once delivered into `pending_review`, reworked, or closed, they are dropped as stale.
 * - `"tail_alert"` with a `taskId` is valid only while the task still exists at the same revision.
 */
export function isNotificationStillValid(
	guard: NotificationGuard | undefined,
	tasks: ReadonlyMap<string, NotificationTaskStateView>,
	options?: NotificationValidationOptions,
): boolean {
	if (!guard) return true;
	if (guard.category === "talk" || guard.category === "system" || guard.category === "workflow_terminal") return true;
	if (options?.onlyDropCategory && guard.category !== options.onlyDropCategory) return true;
	if (guard.category === "workflow_ready" || guard.category === "workflow_blocked") {
		const wfId = guard.workflowId ?? guard.taskId;
		if (!wfId || !options?.workflows) return true;
		const liveWf = options.workflows.get(wfId);
		const expectedStatus = guard.category === "workflow_ready" ? "awaiting_settlement" : "blocked";
		if (!liveWf || liveWf.status !== expectedStatus) return false;
		if (guard.workflowRound !== undefined && liveWf.round !== guard.workflowRound) return false;
		return true;
	}
	if (!guard.taskId) return true;
	if (guard.category === "bg_complete") {
		return !options?.acknowledgedBgTasks?.has(guard.taskId);
	}
	const live = tasks.get(guard.taskId);
	if (guard.category === "deliver") {
		if (!live || live.state !== "pending_review") return false;
		if (guard.deliverableVersion !== undefined) {
			if (live.deliverableVersion !== guard.deliverableVersion) return false;
		} else if (
			live.deliverableVersion !== undefined &&
			guard.taskRevision !== undefined &&
			live.stateRevision !== undefined &&
			live.stateRevision > guard.taskRevision
		) {
			return false;
		}
		if (guard.reworkCount !== undefined && (live.reworkCount ?? 0) !== guard.reworkCount) return false;
		return true;
	}
	if (guard.category === "progress" || guard.category === "blocker" || guard.category === "stall") {
		if (!live) return false;
		if ((live.state !== "active" && live.state !== "queued") || live.reportedDone === true) return false;
		if (guard.reworkCount !== undefined && (live.reworkCount ?? 0) !== guard.reworkCount) return false;
		if (guard.deliverableVersion !== undefined && (live.deliverableVersion ?? 0) !== guard.deliverableVersion) return false;
		return true;
	}
	if (guard.category === "tail_alert") {
		if (!live) return false;
		if (guard.taskRevision !== undefined && live.stateRevision !== undefined && live.stateRevision !== guard.taskRevision) {
			return false;
		}
		return true;
	}
	return true;
}

export type FollowUpPruneResult = { keep?: QueuedFollowUp; dropped: QueuedFollowUp[] };

/** Recursively validate one queued item (or each part of a synthetic `mergedItems` block) against live task state. */
export function pruneQueuedNotification(
	item: QueuedFollowUp,
	tasks: ReadonlyMap<string, NotificationTaskStateView>,
	stripFooter?: (text: string) => string,
	options?: NotificationValidationOptions,
): FollowUpPruneResult {
	if (item.mergedItems && item.mergedItems.length > 0) {
		const liveParts: QueuedFollowUp[] = [];
		const droppedParts: QueuedFollowUp[] = [];
		for (const part of item.mergedItems) {
			const res = pruneQueuedNotification(part, tasks, stripFooter, options);
			if (res.keep) liveParts.push(res.keep);
			if (res.dropped.length > 0) droppedParts.push(...res.dropped);
		}
		if (liveParts.length === 0) {
			return { dropped: [item, ...droppedParts] };
		}
		if (droppedParts.length === 0) {
			return { keep: item, dropped: [] };
		}
		const remainingReceipts: { taskId: string; version: number }[] = [];
		const seen = new Set<string>();
		for (const part of liveParts) {
			const pairs: { taskId: string; version: number }[] = [];
			if (part.taskId && part.receiptVersion !== undefined) {
				pairs.push({ taskId: part.taskId, version: part.receiptVersion });
			}
			if (part.receiptsDone?.length) pairs.push(...part.receiptsDone);
			for (const pair of pairs) {
				const key = `${pair.taskId}@${pair.version}`;
				if (seen.has(key)) continue;
				seen.add(key);
				remainingReceipts.push(pair);
			}
		}
		const cleanText = mergeFollowUpTexts(
			liveParts.map((part) => ({ text: stripFooter ? stripFooter(part.text) : part.text })),
		);
		const rebuilt: QueuedFollowUp = {
			...item,
			text: cleanText,
			mergedItems: liveParts,
		};
		if (remainingReceipts.length > 0) rebuilt.receiptsDone = remainingReceipts;
		else delete rebuilt.receiptsDone;
		return { keep: rebuilt, dropped: droppedParts };
	}
	if (!isNotificationStillValid(item.guard, tasks, options)) {
		return { dropped: [item] };
	}
	return { keep: item, dropped: [] };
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

	/** Transform or evict buffered items (for one owner or all owners) and return every dropped item. */
	prune(
		transform: (item: QueuedFollowUp, owner: string) => FollowUpPruneResult,
		owner?: string,
	): QueuedFollowUp[] {
		const dropped: QueuedFollowUp[] = [];
		const targetOwners = owner !== undefined ? [owner] : [...this.queues.keys()];
		for (const key of targetOwners) {
			const list = this.queues.get(key);
			if (!list || list.length === 0) continue;
			const kept: QueuedFollowUp[] = [];
			for (const item of list) {
				const res = transform(item, key);
				if (res.keep) kept.push(res.keep);
				if (res.dropped.length > 0) dropped.push(...res.dropped);
			}
			if (kept.length > 0) this.queues.set(key, kept);
			else this.queues.delete(key);
		}
		return dropped;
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

	/** Transform or evict buffered steer items (for one owner or all owners) and return every dropped item. */
	prune(
		transform: (item: QueuedFollowUp, owner: string) => FollowUpPruneResult,
		owner?: string,
	): QueuedFollowUp[] {
		const dropped: QueuedFollowUp[] = [];
		const targetOwners = owner !== undefined ? [owner] : [...this.queues.keys()];
		for (const key of targetOwners) {
			const list = this.queues.get(key);
			if (!list || list.length === 0) continue;
			const kept: QueuedFollowUp[] = [];
			for (const item of list) {
				const res = transform(item, key);
				if (res.keep) kept.push(res.keep);
				if (res.dropped.length > 0) dropped.push(...res.dropped);
			}
			if (kept.length > 0) this.queues.set(key, kept);
			else this.queues.delete(key);
		}
		return dropped;
	}

	clear(): void {
		this.queues.clear();
	}

	owners(): string[] {
		return [...this.queues.keys()];
	}
}
