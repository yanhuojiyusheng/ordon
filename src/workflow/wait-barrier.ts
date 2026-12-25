/**
 * Join barrier:
 *
 * after dispatching several tasks in parallel, a boss or manager calls `wait({ tasks?, mode: "all" })`;
 * the barrier buffers non-urgent routine completion receipts until every target task has ended (or the 1-hour fallback timeout / an urgent failure / user intervention),
 * then merges them into one batch receipt and wakes the caller, instead of waking the whole model turn once per completion.
 */

/* Built-in default fallback wake-up window: 60 minutes (3600 seconds), configurable via `waitTimeoutMs`. */
export const DEFAULT_WAIT_SECONDS = 60 * 60;
/** Default wait fallback timeout in milliseconds (`60 * 60_000` = 60m). */
export const DEFAULT_WAIT_TIMEOUT_MS = DEFAULT_WAIT_SECONDS * 1_000;
/** Minimum configurable wait fallback timeout in milliseconds (1 second). */
export const MIN_WAIT_TIMEOUT_MS = 1_000;
/** Maximum 32-bit `setTimeout`-safe duration in milliseconds. */
const MAX_WAIT_TIMEOUT_MS = 2_147_483_647;

/**
 * Returns the effective fallback wait in seconds:
 * 1. `PI_STEWARD_WAIT_SECONDS` environment override when set (used by tests);
 * 2. `configuredMs` from `StewardConfig.waitTimeoutMs` (when finite and >= 1000 ms);
 * 3. `DEFAULT_WAIT_SECONDS` (3600s = 60m).
 */
export function resolveWaitSeconds(configuredMs?: number): number {
	const override = Number(process.env.PI_STEWARD_WAIT_SECONDS);
	if (Number.isFinite(override) && override > 0) return override;
	if (typeof configuredMs === "number" && Number.isFinite(configuredMs) && configuredMs >= MIN_WAIT_TIMEOUT_MS) {
		return Math.min(configuredMs, MAX_WAIT_TIMEOUT_MS) / 1_000;
	}
	return DEFAULT_WAIT_SECONDS;
}

/** Human-readable label for a wait fallback duration in seconds (e.g. `60m`, `15m`, `90s`, `30s`). */
export function formatWaitFallbackWindow(seconds: number): string {
	const rounded = Math.max(1, Math.round(seconds));
	if (rounded % 60 === 0) return `${rounded / 60}m`;
	return `${rounded}s`;
}

export type WaitMode = "any" | "all";

/** Default activity-stall wakeup window when `wait({ events: [..., "stalled"] })` omits `idleTimeoutMs` (5 minutes). */
export const DEFAULT_WAIT_IDLE_TIMEOUT_MS = 5 * 60_000;
/** Minimum configurable activity-stall wakeup window in milliseconds (1 second). */
export const MIN_WAIT_IDLE_TIMEOUT_MS = 1_000;

export const WAIT_EVENT_TYPES = [
	"delivery",
	"progress",
	"blocker",
	"stalled",
	"bg_complete",
	"bg_failed",
	"talk",
	"approval",
] as const;

export type WaitEventType = (typeof WAIT_EVENT_TYPES)[number];

export interface WaitRequest {
	seconds: number;
	tasks?: string[];
	bgTasks?: string[];
	workflowId?: string;
	events?: WaitEventType[];
	mode?: WaitMode;
	/** Optional activity-stall threshold in ms (e.g. `300000` for 5m): wakes with `[STALLED]` when a watched member has no runtime activity for this long. */
	idleTimeoutMs?: number;
}

/** Resolve the effective activity-stall wakeup threshold in ms (`undefined` when neither `idleTimeoutMs` nor `"stalled"` event was requested). */
export function resolveWaitIdleTimeoutMs(request: Pick<WaitRequest, "events" | "idleTimeoutMs">): number | undefined {
	if (typeof request.idleTimeoutMs === "number" && Number.isFinite(request.idleTimeoutMs) && request.idleTimeoutMs >= MIN_WAIT_IDLE_TIMEOUT_MS) {
		return Math.min(Math.floor(request.idleTimeoutMs), MAX_WAIT_TIMEOUT_MS);
	}
	if (request.events?.includes("stalled")) {
		return DEFAULT_WAIT_IDLE_TIMEOUT_MS;
	}
	return undefined;
}

export interface ArmBarrierOptions {
	mode?: WaitMode;
	events?: readonly WaitEventType[];
}

/**
 * Whether a receipt with `eventType` satisfies an active `wait({ events })` subscription.
 * - Unfiltered waits (`events` empty/undefined) match everything.
 * - Unlabeled system alerts (`eventType` undefined) always wake so critical notices are never swallowed.
 * - `"bg_complete"` matches both passed (`"bg_complete"`) and failed/timed-out (`"bg_failed"`) background tasks.
 */
export function matchesWaitEvent(
	events: ReadonlySet<WaitEventType> | undefined,
	eventType: WaitEventType | undefined,
): boolean {
	if (!events || events.size === 0) return true;
	if (!eventType) return true;
	if (events.has(eventType)) return true;
	if (eventType === "bg_failed" && events.has("bg_complete")) return true;
	if (eventType === "stalled" && events.has("blocker")) return true;
	return false;
}

export type NotificationCategory =
	| "deliver"
	| "progress"
	| "blocker"
	| "stall"
	| "tail_alert"
	| "bg_complete"
	| "workflow_ready"
	| "workflow_blocked"
	| "workflow_terminal"
	| "talk"
	| "system";

/**
 * Lightweight state-validation metadata attached to queued/buffered notifications so stale reminders
 * (e.g. "task A awaits acceptance" or "[WF DONE] wf-A" after wf-A was already settled, cancelled, or reworked)
 * are evicted before injection.
 */
export interface NotificationGuard {
	category: NotificationCategory;
	taskId?: string;
	taskRevision?: number;
	deliverableVersion?: number;
	reworkCount?: number;
	/** Workflow subject id (`wf-*`) for workflow-level notifications. */
	workflowId?: string;
	/** 1-based workflow round captured when the notification was emitted. */
	workflowRound?: number;
	/** Monotonic workflow activity sequence captured when the notification was emitted. */
	workflowActivitySeq?: number;
	emittedAt: number;
}

export interface BufferedReceipt {
	taskId?: string;
	from?: string;
	department?: string;
	text: string;
	/**
	 * Durable "receipt not routed" marker version carried by this buffered receipt. The buffer itself only lives in memory, so its marker stays set
	 * until the batch really leaves (flush/release/handover); a restart in between must still recover the acceptance notice.
	 */
	receiptVersion?: number;
	/** Optional state-validation guard used to drop stale buffered receipts before flush/release. */
	guard?: NotificationGuard;
	/**
  * Whether this receipt means "that task has ended" - only closeout-style receipts shrink `remaining`.
  * The caller passes `true` after verifying attribution (`taskMatchesSender`).
	 */
	settlesTask?: boolean;
	/**
  * Whether the receipt may be merged after the batch completes instead of interrupting the caller's current turn.
  * Completion receipts (done) pass `true`: in this batch they are buffered, outside it they are delivered directly in the original mode (the barrier survives);
  * failures / blockers / stalls and other urgent alerts pass nothing and always break the screen immediately.
	 */
	deferrable?: boolean;
	/**
  * Whether this single receipt must interrupt the caller's turn when it leaves on its own.
  * Recorded per item at collection time: a routine receipt released together with an unrelated urgent one must not be upgraded to a steer.
	 */
	urgent?: boolean;
	/** Optional event category for `wait({ events })` filtering. */
	eventType?: WaitEventType;
}

export interface BarrierEntry {
	owner: string;
	/** `"all"` converges every target in `remaining`; `"any"` wakes on the first receipt matching `events`. */
	mode: WaitMode;
 /* The registered target task/bg_task id set (order preserved for the summary header). */
	targets: string[];
 /* Target ids that have not settled yet (populated for `mode: "all"`). */
	remaining: Set<string>;
	/** Optional event-type subscription set for `wait({ events })`. */
	events?: ReadonlySet<WaitEventType>;
 /* Non-urgent receipts buffered for merged delivery. */
	collected: BufferedReceipt[];
}

export type BarrierOutcome =
 /* Not buffered: delivered directly as-is (no active barrier, task outside this batch, system message without id, progress-only receipt). */
	| { action: "pass" }
	| { action: "buffered"; remaining: number }
	| { action: "flush"; text: string; urgent: boolean; collected: BufferedReceipt[] };

/* Derives the effective wait mode from the arguments: the join barrier is enabled only when `mode="all"` is passed explicitly, the default being `"any"` (wake as soon as anyone finishes or reports progress). */
export function resolveWaitMode(request: Pick<WaitRequest, "tasks" | "bgTasks" | "mode">): WaitMode {
	return request.mode === "all" ? "all" : "any";
}

/* Merges several buffered receipts into one compact message. */
export function formatBarrierBatch(
	collected: readonly BufferedReceipt[],
	options: {
		reason: "completed" | "matched" | "urgent" | "timeout" | "interrupted";
		total: number;
		remaining?: readonly string[];
	},
): string {
	const body = collected.map((item) => item.text).join("\n\n---\n\n");
	if ((options.reason === "completed" || options.reason === "matched") && collected.length === 1) {
		return body;
	}
	const pendingNote = options.remaining?.length ? ` (still in flight: ${options.remaining.join(", ")})` : "";
	let header: string;
	switch (options.reason) {
		case "completed":
			header = `[steward batch receipt] all ${options.total} awaited tasks completed (merged ${collected.length} receipts):`;
			break;
		case "matched":
			header = `[steward wait wake] awaited event arrived (delivering ${collected.length} receipts including buffered updates):`;
			break;
		case "urgent":
			header = `[steward batch receipt · early wake] urgent alert received; delivering the ${collected.length} buffered receipts${pendingNote}:`;
			break;
		case "timeout":
			header = options.remaining?.length
				? `[steward wait timeout] collected ${collected.length}/${options.total} receipts${pendingNote}. Handle/verify what has arrived first; keep waiting or follow up on the rest as needed:`
				: options.total > 0
					? `[steward wait timeout] collected ${collected.length}/${options.total} receipts; check current progress and continue:`
					: `[steward wait timeout] delivering ${collected.length} buffered update(s); check current progress and continue:`;
			break;
		case "interrupted":
			header = `[steward batch receipt] wait ended early; delivering the ${collected.length} buffered receipts${pendingNote}:`;
			break;
	}
	return body ? `${header}\n\n${body}` : header;
}

export interface WaitBarrierSnapshot {
	owner: string;
	mode: WaitMode;
	targets: string[];
	remaining: string[];
	events?: WaitEventType[];
	collected: BufferedReceipt[];
}

/**
 * Owns the join barrier of every waiter (`"boss"` and each `manager` member).
 * Pure in-memory data structure with zero disk I/O, so tests can drive it directly.
 */
export class WaitBarrierManager {
	private readonly barriers = new Map<string, BarrierEntry>();

	has(owner: string): boolean {
		return this.barriers.has(owner);
	}

	/** Every owner currently holding a barrier (used to persist member-side buffers before shutdown). */
	owners(): string[] {
		return [...this.barriers.keys()];
	}

	get(owner: string): BarrierEntry | undefined {
		return this.barriers.get(owner);
	}

	/** Capture all active wait barriers for seamless `/reload` handoff (preserving remaining targets and buffered receipts). */
	snapshotAll(): WaitBarrierSnapshot[] {
		const out: WaitBarrierSnapshot[] = [];
		for (const entry of this.barriers.values()) {
			out.push({
				owner: entry.owner,
				mode: entry.mode,
				targets: [...entry.targets],
				remaining: [...entry.remaining],
				...(entry.events && entry.events.size > 0 ? { events: [...entry.events] } : {}),
				collected: entry.collected.map((item) => ({ ...item })),
			});
		}
		return out;
	}

	/** Restore a previously snapshotted wait barrier without losing buffered receipts. */
	restore(snap: WaitBarrierSnapshot): BarrierEntry | undefined {
		const targets = [...new Set(snap.targets.filter(Boolean))];
		const remaining = new Set(snap.remaining.filter(Boolean));
		const eventList = snap.events?.filter(Boolean);
		const events = eventList && eventList.length > 0 ? new Set<WaitEventType>(eventList) : undefined;
		if (snap.mode === "all" && targets.length === 0 && snap.collected.length === 0) return undefined;
		if (snap.mode === "any" && !events && targets.length === 0) return undefined;
		const entry: BarrierEntry = {
			owner: snap.owner,
			mode: snap.mode,
			targets,
			remaining: snap.mode === "all" ? remaining : new Set(),
			...(events ? { events } : {}),
			collected: snap.collected.map((item) => ({ ...item })),
		};
		this.barriers.set(snap.owner, entry);
		return entry;
	}

	/**
  * Registers a wait barrier for the caller:
  * - `mode: "all"` (default when omitted): requires non-empty `activeTaskIds` (member tasks, workflows, and/or `bg_task` ids); returns `undefined` when empty.
  * - `mode: "any"`: used for `wait({ events })` and/or explicit `wait({ targets })` filtering; requires non-empty `options.events` or `activeTaskIds`.
	 */
	arm(owner: string, activeTaskIds: readonly string[], options?: ArmBarrierOptions): BarrierEntry | undefined {
		const mode: WaitMode = options?.mode ?? "all";
		const unique = [...new Set(activeTaskIds.filter(Boolean))];
		const eventList = options?.events?.filter(Boolean);
		const events = eventList && eventList.length > 0 ? new Set<WaitEventType>(eventList) : undefined;
		if (mode === "all" && unique.length === 0) return undefined;
		if (mode === "any" && !events && unique.length === 0) return undefined;
		const existing = this.barriers.get(owner);
		// A re-arm starts a new wait call, but a receipt already collected for a target will never be collected again: listing that target as unsettled
		// would leave the batch waiting for a copy the barrier itself holds, so it would never flush (silently, until the timeout/urgent break).
		const held = new Set(
			(existing?.collected ?? []).flatMap((item) =>
				item.taskId && item.settlesTask !== false ? [item.taskId] : [],
			),
		);
		const entry: BarrierEntry = {
			owner,
			mode,
			targets: unique,
			remaining: mode === "all" ? new Set(unique.filter((id) => !held.has(id))) : new Set(),
			...(events ? { events } : {}),
			// Keeps the previous unflushed buffer (extremely rare in theory) and never drops a receipt.
			collected: existing ? [...existing.collected] : [],
		};
		this.barriers.set(owner, entry);
		return entry;
	}

	/**
  * Intercepts one receipt or urgent message about to be delivered to `owner`.
	 *
  * - no active barrier -> `pass` (the caller delivers as usual);
  * - urgent non-deferrable message (failure / stall / blocker report / failed bg_task) -> breaks the barrier immediately and returns the buffered receipts as `flush`;
  * - `mode: "any"` with `events` -> buffers non-matching routine receipts without waking early, and flushes everything on the first matching event;
  * - `mode: "all"` -> buffers routine closeout receipts for awaited targets until `remaining` reaches zero (and if `events` is also set, buffers non-matching non-target routine updates instead of waking early);
  * - other receipts (foreign task, progress that does not settle, system message without id) -> `pass`, delivered as-is with the latch kept.
	 */
	intercept(owner: string, receipt: BufferedReceipt): BarrierOutcome {
		const entry = this.barriers.get(owner);
		if (!entry) return { action: "pass" };

		const taskId = receipt.taskId;
		const inBatch = typeof taskId === "string" && entry.remaining.has(taskId);
		const settles = receipt.settlesTask ?? true;
		const pushCollected = (itemUrgent: boolean): void => {
			const alreadyHeld =
				receipt.receiptVersion !== undefined &&
				entry.collected.some(
					(item) =>
						item.taskId === taskId && item.receiptVersion === receipt.receiptVersion && item.text === receipt.text,
				);
			if (alreadyHeld) return;
			entry.collected.push({
				taskId,
				from: receipt.from,
				department: receipt.department,
				text: receipt.text,
				urgent: itemUrgent,
				...(receipt.settlesTask === undefined ? {} : { settlesTask: receipt.settlesTask }),
				...(receipt.receiptVersion === undefined ? {} : { receiptVersion: receipt.receiptVersion }),
				...(receipt.guard ? { guard: receipt.guard } : {}),
				...(receipt.eventType ? { eventType: receipt.eventType } : {}),
			});
		};

  // Genuinely urgent receipts always break the barrier first, attribution ignored: a failure/blocker of a foreign task must wake the caller too.
  // The exception is a completion receipt (`deferrable`): it is closeout-style, so it can wait for the batch and need not interrupt the turn.
		if (receipt.urgent && !receipt.deferrable) {
   // Only urgent receipts whose id is known and that really settle their task are removed from `remaining` (e.g. the automatic failure settlement of a dead task);
   // anything else (e.g. a still-active blocker report) stays in `remaining` and must still show as in flight in the summary header.
			if (inBatch && settles) entry.remaining.delete(taskId!);
			pushCollected(true);
			this.barriers.delete(owner);
			const remaining = [...entry.remaining];
			const reason =
				entry.mode === "any" && matchesWaitEvent(entry.events, receipt.eventType) ? "matched" : "urgent";
			const text = entry.collected.length === 1
				? receipt.text
				: formatBarrierBatch(entry.collected, {
						reason,
						total: entry.mode === "all" ? entry.targets.length : entry.collected.length,
						remaining,
					});
			return { action: "flush", text, urgent: true, collected: entry.collected };
		}

		if (entry.mode === "any") {
			const isUnlabeledSystem =
				!receipt.eventType && !taskId && !receipt.guard?.workflowId;
			const targetMatches =
				entry.targets.length === 0 ||
				(typeof taskId === "string" && entry.targets.includes(taskId)) ||
				(typeof receipt.guard?.workflowId === "string" && entry.targets.includes(receipt.guard.workflowId));
			if (isUnlabeledSystem || (targetMatches && matchesWaitEvent(entry.events, receipt.eventType))) {
				const hadBuffered = entry.collected.length > 0;
				pushCollected(!hadBuffered && Boolean(receipt.urgent));
				this.barriers.delete(owner);
				if (entry.collected.length === 1) {
					return { action: "flush", text: receipt.text, urgent: Boolean(receipt.urgent), collected: entry.collected };
				}
				const text = formatBarrierBatch(entry.collected, {
					reason: "matched",
					total: entry.collected.length,
				});
				return { action: "flush", text, urgent: false, collected: entry.collected };
			}
			pushCollected(false);
			return { action: "buffered", remaining: 0 };
		}

  // A routine receipt is buffered only if it is both still in the unsettled list and really settles that task:
  // `targets` is a snapshot taken at registration time, so `includes` stays true after the task settled earlier and cannot decide this batch;
  // attribution is verified by the caller (`taskMatchesSender` / `routeTarget`) and expressed as `settlesTask`.
		if (!inBatch || !settles) {
			// When `mode: "all"` is combined with an `events` filter, non-matching routine chatter (e.g. progress/talk) buffers instead of waking early.
			if (entry.events && entry.events.size > 0 && !matchesWaitEvent(entry.events, receipt.eventType)) {
				pushCollected(false);
				return { action: "buffered", remaining: entry.remaining.size };
			}
			return { action: "pass" };
		}

		entry.remaining.delete(taskId!);
		// A retried/replayed delivery of the very same receipt must not be collected twice: one marker version is one notice, and a duplicate copy would
		// reach the superior a second time when the batch flushes. A newer submission carries a newer version and is collected on its own.
		pushCollected(false);

		if (entry.remaining.size === 0) {
			this.barriers.delete(owner);
			const text = formatBarrierBatch(entry.collected, { reason: "completed", total: entry.targets.length });
			return { action: "flush", text, urgent: false, collected: entry.collected };
		}

		return { action: "buffered", remaining: entry.remaining.size };
	}

	/**
	 * A receipt replayed for a target the barrier already collected settles that target without a second copy (a replay never goes through `intercept`):
	 * when it was the last unsettled target the batch is released here, so a re-arm can never park the collected copy forever.
	 */
	retireTarget(owner: string, taskId: string): { owner: string; text: string; collected: BufferedReceipt[] } | undefined {
		const entry = this.barriers.get(owner);
		if (!entry || !entry.remaining.has(taskId)) return undefined;
		entry.remaining.delete(taskId);
		if (entry.remaining.size > 0) return undefined;
		this.barriers.delete(owner);
		return {
			owner,
			text: formatBarrierBatch(entry.collected, { reason: "completed", total: entry.targets.length }),
			collected: entry.collected,
		};
	}

	/**
  * Notifies every barrier that watches a task when it is cancelled or stopped (same implementation as an explicit `cancelled` closeout).
  * If a barrier thereby loses its last in-flight target, it is released immediately and its pending delivery is returned.
	 */
	notifyCancelled(taskIds: ReadonlySet<string>): Array<{ owner: string; text: string; collected: BufferedReceipt[] }> {
		return this.settle(taskIds, "cancelled");
	}

	/**
  * Settles every barrier watching the task on an explicit closeout (`finish_task` accepted done / cancelled).
  * Mirrors `notifyCancelled`, only distinguishing the receipt text by `kind`:
  * acceptance closeout records "accepted" (reason `completed`), stop/cancel records "stopped/cancelled" (reason `interrupted`).
  * Only task ids still in `entry.remaining` count; while anything is unsettled the receipts stay buffered and the barrier is released only when `remaining` hits zero.
	 */
	settle(
		taskIds: ReadonlySet<string>,
		kind: "done" | "cancelled" | "transferred",
	): Array<{ owner: string; text: string; collected: BufferedReceipt[] }> {
		const released: Array<{ owner: string; text: string; collected: BufferedReceipt[] }> = [];
		for (const [owner, entry] of this.barriers) {
			let touched = false;
			for (const id of taskIds) {
    // `remaining` is authoritative (`targets` is only the registration snapshot, still containing tasks that settled earlier);
    // settling the same id twice records one buffered receipt only, so `collected` never exceeds `targets`.
				if (!entry.remaining.has(id)) continue;
				entry.remaining.delete(id);
				touched = true;
				const isBg = id.startsWith("bg-");
				entry.collected.push({
					taskId: id,
					from: "steward",
					// A closeout notice is a routine, closeout-style receipt: recording the urgency here keeps every collected item's urgency defined, so a
					// sibling urgent alert releasing this batch can never upgrade this notice into a steer.
					urgent: false,
					text:
						kind === "done"
							? isBg
								? `[steward] background task ${id} completed.`
								: `[steward] task ${id} settled and accepted.`
							: kind === "transferred"
								? `[steward] task ${id} handed over to the new manager after an org change.`
								: isBg
									? `[steward] background task ${id} cancelled.`
									: `[steward] task ${id} stopped/cancelled.`,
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

 /* Releases the barrier voluntarily and takes its buffered receipts (used for timeouts, user intervention, handover, and a re-arm that owes nothing). */
	release(
		owner: string,
		reason: "completed" | "timeout" | "interrupted" = "interrupted",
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

	/**
	 * Remove stale already-collected receipts matching `shouldDrop` (without modifying `remaining`, which `settle()` owns)
	 * and return the dropped entries so callers can settle their durable receipt markers.
	 */
	evictCollected(
		shouldDrop: (receipt: BufferedReceipt, owner: string) => boolean,
		owner?: string,
	): BufferedReceipt[] {
		const dropped: BufferedReceipt[] = [];
		const targetOwners = owner !== undefined ? [owner] : [...this.barriers.keys()];
		for (const key of targetOwners) {
			const entry = this.barriers.get(key);
			if (!entry || entry.collected.length === 0) continue;
			const kept: BufferedReceipt[] = [];
			for (const receipt of entry.collected) {
				if (shouldDrop(receipt, key)) dropped.push(receipt);
				else kept.push(receipt);
			}
			entry.collected = kept;
		}
		return dropped;
	}

 /* Clears every barrier on shutdown without delivering. */
	clear(): void {
		this.barriers.clear();
	}
}

export interface WaitGraphSnapshot {
 /* Every node currently in the waiting state (`"boss"` or a member name). */
	waiters: ReadonlySet<string>;
 /* Every node currently active (running, holding pending tasks, or delivering a talk). */
	activeNodes: ReadonlySet<string>;
 /* The target nodes each waiting node waits for. */
	edges: ReadonlyMap<string, ReadonlyArray<string>>;
 /* Node priority (used to pick the preferred breaker in a deadlock cycle: higher wins, e.g. boss=3, manager=2, others=1). */
	priority?: ReadonlyMap<string, number>;
	/**
  * Wait semantics of each waiting node: `"any"` (default wait, any target receipt wakes it) or `"all"` (barrier,
  * must collect every target). Missing entries fall back to `"all"` conservatively (better a spurious wake than a missed real deadlock).
	 */
	modes?: ReadonlyMap<string, WaitMode>;
}

export type WaitStall =
	| { kind: "deadlock"; cycle: string[]; breaker: string }
	| { kind: "orphan"; waiter: string };

/**
 * Pure function checking the current wait graph for the two kinds of stall:
 * 1. `deadlock`: a cyclic dependency in which every node is `waiting` (e.g. `A -> B -> A`); the highest-priority member is picked as the `breaker` to wake;
 * but if some node on the cycle still has a wakeable path to progress (any reachable-active target under `any` semantics, all targets under `all`),
 * it is not really stuck and the cycle is not a deadlock.
 * 2. `orphan`: a `waiting` node with neither an active target (`activeNodes`) nor a path to another `waiting` node that could still progress
 * (that is, its dependencies all returned to `idle`/left, and it is not part of a cycle already covered by deadlock detection).
 *
 * Chained waits (e.g. `boss(waiting) -> m1(waiting) -> w1(idle)`) wake only the tail `m1`, avoiding a pointless wake-up of the whole chain.
 */
export function detectWaitStalls(snapshot: WaitGraphSnapshot): WaitStall[] {
	const { waiters, activeNodes, edges, priority, modes } = snapshot;
	if (waiters.size === 0) return [];

 // First compute the "can progress" fixed point: only nodes that are really running (not blocked waiting) can seed progress,
 // and a waiting node counted in activeNodes merely because it holds pending tasks cannot revive a deadlock cycle on its own.
	const progressable = new Set<string>();
	for (const node of activeNodes) {
		if (!waiters.has(node)) progressable.add(node);
	}
	let grown = true;
	while (grown) {
		grown = false;
		for (const waiter of waiters) {
			if (progressable.has(waiter)) continue;
			const targets = edges.get(waiter) ?? [];
			if (targets.length === 0) continue;
			const mode = modes?.get(waiter) ?? "all";
			const canProceed = mode === "any"
				? targets.some((target) => progressable.has(target))
				: targets.every((target) => progressable.has(target));
			if (canProceed) {
				progressable.add(waiter);
				grown = true;
			}
		}
	}

 // Search for cycles only in the subgraph induced by non-progressing nodes: a progressing node must not take part in the DFS even if it shares a member with the cycle,
 // otherwise it would mark cycle members on its path as finished and a real deadlock sharing that node would be missed.
	const stuckWaiters = new Set<string>();
	for (const waiter of waiters) {
		if (!progressable.has(waiter)) stuckWaiters.add(waiter);
	}

	const stalls: WaitStall[] = [];
	const inDeadlock = new Set<string>();
	const color = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=on stack, 2=done
	const stack: string[] = [];
	const seenCycleKeys = new Set<string>();

	const dfs = (node: string): void => {
		color.set(node, 1);
		stack.push(node);
		for (const next of edges.get(node) ?? []) {
			if (!stuckWaiters.has(next)) continue;
			const c = color.get(next) ?? 0;
			if (c === 1) {
				const idx = stack.indexOf(next);
				if (idx >= 0) {
					const ring = stack.slice(idx);
					const key = [...ring].sort().join("\0");
					if (!seenCycleKeys.has(key)) {
						seenCycleKeys.add(key);
						let breaker = ring[0]!;
						let bestPri = priority?.get(breaker) ?? 0;
						for (let i = 1; i < ring.length; i += 1) {
							const cand = ring[i]!;
							const pri = priority?.get(cand) ?? 0;
							if (pri > bestPri) {
								bestPri = pri;
								breaker = cand;
							}
						}
						for (const member of ring) inDeadlock.add(member);
						stalls.push({ kind: "deadlock", cycle: [...ring, ring[0]!], breaker });
					}
				}
				continue;
			}
			if (c === 0) dfs(next);
		}
		stack.pop();
		color.set(node, 2);
	};

	for (const waiter of waiters) {
		if (stuckWaiters.has(waiter) && (color.get(waiter) ?? 0) === 0) dfs(waiter);
	}

	for (const waiter of waiters) {
		if (inDeadlock.has(waiter)) continue;
		const targets = edges.get(waiter) ?? [];
		const hasLiveDependency = targets.some((target) => target !== waiter && (activeNodes.has(target) || waiters.has(target)));
		if (!hasLiveDependency) {
			stalls.push({ kind: "orphan", waiter });
		}
	}

	return stalls;
}
