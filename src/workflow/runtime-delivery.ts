import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { MemberPathEscapeError, memberDeliverableFile, memberDeliverablesDir, reportFile, sessionFile } from "../project/paths.js";
import { upOf } from "../prompts/roles.js";
import { RackNotSentError } from "../rack/host.js";
import { resolveMemberModelConfig } from "../rack/model-spec.js";
import { waitBarrierOwnedBy, type MemberRpcPayload, type MemberRpcReply } from "../rack/rack-protocol.js";
import { authorize, locate } from "../team/authz.js";
import { actingSuperiorOfDepartment, departmentBy, departmentOf, isSameOrDirectChildDepartment, parentOf } from "../team/department.js";
import { writeJsonAtomic } from "../team/team.js";
import type { BossDelivery, Member, MemberStatus, Role } from "../team/types.js";
import { shouldRunAcceptancePipeline, type TaskAcceptanceSpec } from "./acceptance.js";
import { applyBoardMutation, formatBoardWriteNote, hasBoardWriteArgs } from "./board-edit.js";
import {
	findOutOfScopePaths,
	formatWriteScopeEntry,
	hasWriteScopeEntries,
	type DismissedFinding,
	type WriteScopeEntry,
} from "./brief.js";
import { formatDependencySummary, planBatchDependencyOrder, type TaskDependency } from "./task-deps.js";
import {
	createTailAlertWake,
	FooterDeltaTracker,
	formatReadyQueue,
	joinCapacityFooter,
	planCapacityFooter,
	TAIL_ALERT_WAKE_MAX_RETRIES,
	TAIL_ALERT_WAKE_RETRY_MS,
	stripCapacityFooter,
	TailAlertTracker,
	type CapacityInput,
	type CapacityTaskView,
	type PendingJobView,
} from "./capacity.js";
import { departmentOfVacated, loadHandover, push as pushHandover } from "./handover.js";
import {
	IDLE_COALESCE_MAX_MS,
	isNotificationStillValid,
	mergeFollowUpTexts,
	pruneQueuedNotification,
	type NotificationGuard,
	type QueuedFollowUp,
} from "./followup-batch.js";
import { stripMessageZh, type MessageZh } from "./message-zh.js";
import { profileStorageOf, recordMemberTaskCompletion } from "./member-profile.js";
import { formatDuration, readTaskMetrics } from "./metrics.js";
import { readTaskVerification } from "./verification-store.js";
import {
	DELIVERABLE_INLINE_MAX_CHARS,
	deliverableDigest,
	deliverableFileHash,
	formatDeliverableReceiptBody,
	readDeliverableDocumentBody,
	listDeliverableVersions,
	normalizeDeliverableFields,
	parseReviewVerdict,
	renderDeliverableBody,
	renderDeliverableDocument,
	validateDeliverable,
	verifyDeliverableFile,
	writeDeliverableAtomic,
	type DeliverableFields,
	type DeliverableFileCheck,
	type ReviewVerdictStatus,
} from "./deliverable.js";
import { clipText, redactCommandSecrets, renderReport, summarizeReceipt } from "./report.js";
import { appendTaskHistory } from "./task-history.js";
import {
	messageFrom,
	type AssignedTaskRecord,
	type BoardEvent,
	type DelegateEvent,
	type DeliverEvent,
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
import {
	autoCompleteFinalPlanStep,
	planCounts,
	renderPlanMarkdownSection,
	stampPlanEpoch,
	type TaskPlanSnapshot,
} from "./task-plan.js";
import { readTasks, updateTasks, type StoredTask } from "./task-journal.js";
import { bumpTaskStateRevision } from "./task-store.js";
import { formatBarrierBatch, resolveWaitMode, type BufferedReceipt, type WaitEventType, type WaitRequest } from "./wait-barrier.js";
import {
	fastWorktreeConflictMarker,
	formatDeliverWorktreeDiffDetailed,
	inspectWorktreeValidity,
	isDepartmentWorktree,
	isScratchWorktree,
	pendingGitState,
	type DeliverWorktreeDiffResult,
	type WorktreeRecord,
} from "./worktree.js";

/** Where a receipt actually went: `delivered`=handed to the session or buffered, `handover`=recipient unreachable, written to the department handover book, `unroutable`=not even the handover book could be written. */
/**
 * `delivered`=handed to the durable sink in this call, `parked`=still owed by an in-memory copy (boss queue while running, merge refill, batcher),
 * `handover`=recipient unreachable and written to the department handover book, `unroutable`=nothing could take it.
 */
export type ReceiptDelivery = "delivered" | "parked" | "handover" | "unroutable";

/**
 * Model-facing receipt text: return values from runtime org changes / worktree closures may carry `messageZh` (the human-side Chinese original).
 * It must be stripped before entering a tool `execute()`, otherwise the model context gets the receipt twice (English + Chinese).
 */
function modelText(result: { message: string } & MessageZh): string {
	return stripMessageZh(result).message;
}

/** Collapse a multi-line verification/blocker text into a single M13-redacted line for compact `[READY]` display. */
function compactOneLineSummary(raw: string | undefined, maxChars: number): string | undefined {
	if (!raw) return undefined;
	const cleaned = redactCommandSecrets(raw)
		.split(/\r?\n/)
		.map((line) => line.replace(/^\s*[-*•]+\s+/, "").trim())
		.filter(Boolean)
		.join("; ")
		.replace(/\s+/g, " ")
		.trim();
	if (!cleaned) return undefined;
	return clipText(cleaned, maxChars, "…");
}

interface ReceiptMeta {
	from?: string;
	taskId?: string;
	department?: string;
	generation?: number;
	urgent?: boolean;
	settlesTask?: boolean;
	deferrable?: boolean;
	eventType?: WaitEventType;
	/** The deliverable version whose durable "receipt not routed" marker is settled once this receipt really goes out (recovery path). */
	receiptVersion?: number;
	/** Versioned markers of receipts merged into this delivery (an aggregated barrier batch): settled only when this text really leaves. */
	receiptsDone?: readonly { taskId: string; version: number }[];
	/** Optional live-state validation guard checked before injecting this notification into the superior session. */
	guard?: NotificationGuard;
	/** Individual receipts carried by an aggregated barrier batch so stale parts can be evicted individually before send. */
	mergedItems?: QueuedFollowUp[];
}

/** In-lock result of the delivery registration: only `registered` means "in-lock, the sender really owned it and it is on disk". */
	// The success value only carries routing fields: the in-lock record's routing info (assigner/department) is not copied wholesale.
type DoneRegistration =
	| { registered: false }
	| {
		registered: true;
		/** An identical body was already committed: nothing was written and the committed version is replayed. */
		replayed?: boolean;
		record: {
			assigner: string;
			assignerDepartment?: string;
			deliverableVersion?: number;
			deliverablePath?: string;
			stateRevision?: number;
			reworkCount?: number;
			reviewOf?: string;
			reviewVerdictStatus?: ReviewVerdictStatus;
			acceptance?: TaskAcceptanceSpec;
		};
	};

/** The observable outcome of `deliver`: `ok` only once the deliverable file **and** the ledger pointer are committed. */
export type DeliverOutcome =
	| {
		ok: true;
		version: number;
		bodyChars: number;
		inline: boolean;
		renumbered: boolean;
		/** The identical deliverable was already committed: the committed version is replayed and nothing was written. */
		replayed?: boolean;
		expectedVersion?: number;
	}
	| { ok: false; text: string; version?: number };

/**
 * Controller for collaboration messaging, wait barriers, receipt routing and member events.
 */
export class DeliveryController {
	private readonly host: RuntimeHost;
	private readonly idleCoalesceTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; firstAt: number }>();
	private readonly tailAlerts = new TailAlertTracker();
	private readonly footerDelta = new FooterDeltaTracker();
	/** Single armed wake for the next boss-facing `[Tail-alert]` (see `armTailAlertWake`); re-armed by every outbound footer. */
	private tailWake: { dueAt: number; cancel: () => void } | undefined;
	/** Consecutive retries of a wake that rendered nothing or was refused; reset only by a real outbound footer or a delivered wake. */
	private tailWakeRetries = 0;
	/** `owner|taskId|version` of receipts whose sink call is in flight (taken from the batch, not yet settled): a replay must not queue a second copy. */
	private readonly receiptsInFlight = new Set<string>();

	constructor(host: RuntimeHost) {
		this.host = host;
	}

	private coalesceConfig(): { delayMs: number; maxWaitMs: number } {
		const rawDelay = this.host.options.idleCoalesceMs ?? 0;
		const delayMs = Number.isFinite(rawDelay) && rawDelay > 0 ? Math.floor(rawDelay) : 0;
		const rawMax = this.host.options.idleCoalesceMaxMs ?? IDLE_COALESCE_MAX_MS;
		const maxWaitMs = Number.isFinite(rawMax) && rawMax > 0 ? Math.max(delayMs, Math.floor(rawMax)) : delayMs;
		return { delayMs, maxWaitMs };
	}

	cancelIdleCoalesce(owner?: string): void {
		if (owner !== undefined) {
			const entry = this.idleCoalesceTimers.get(owner);
			if (!entry) return;
			clearTimeout(entry.timer);
			this.idleCoalesceTimers.delete(owner);
			return;
		}
		for (const entry of this.idleCoalesceTimers.values()) {
			clearTimeout(entry.timer);
		}
		this.idleCoalesceTimers.clear();
	}

	/** Drop the armed tail-alert wake (shutdown/stop); a survivor here would fire into a closed runtime or leak a timer. */
	cancelTailAlertWake(): void {
		if (!this.tailWake) return;
		this.tailWake.cancel();
		this.tailWake = undefined;
	}

	/** Reset outbound `[Capacity]` / `[READY Δ]` / `[Hint]` baseline for one owner (compaction/branch switch) or all owners (stop). */
	resetFooterDelta(owner?: string): void {
		this.footerDelta.reset(owner);
	}

	/**
	 * Arm exactly one wake for the next boss-facing `[Tail-alert]` due point, replacing any previous one.
	 *
	 * Until this existed, `nextTailAlertDueAt` / `createTailAlertWake` had no production caller, so a boss who stayed silent
	 * past the 15-minute crossing only learned about a straggler on their next unrelated message. The wake itself sends
	 * nothing but the re-rendered footer (and only when a `[Tail-alert]` is actually due), so ordinary capacity dedupe still
	 * applies; every outbound boss footer re-arms it from the freshest task state, the runtime arms it at startup and after
	 * each created task (a task can start without any boss-bound message when a manager dispatched it), and the timer is
	 * `unref`'d. Retries floor the delay at `TAIL_ALERT_WAKE_RETRY_MS` so a still-due-but-nothing-to-say wake never spins.
	 */
	armTailAlertWake(owner: string, retry = false): void {
		if (owner !== "boss") return;
		if (!retry) this.tailWakeRetries = 0;
		this.cancelTailAlertWake();
		if (this.host.closing || this.host.stopped || this.host.isPaused) return;
		// While boss is already running a turn, defer standalone wakes until boss leaves `running` (`setBossState`);
		// otherwise crossing timers bypass `followUpBatcher` and stack stale standalone follow-ups in Pi's TUI queue.
		if (this.host.bossState === "running") return;
		const input = this.buildCapacityInput(owner);
		if (!input) return;
		const wake = createTailAlertWake(
			input,
			() => {
				this.tailWake = undefined;
				this.fireTailAlertWake();
			},
			retry ? TAIL_ALERT_WAKE_RETRY_MS : 0,
		);
		if (wake) this.tailWake = { dueAt: wake.dueAt, cancel: wake.cancel };
	}

	private retryTailAlertWake(): void {
		// Bounded: a wake that rendered nothing or was refused retries a few times, then stays quiet until the next real
		// outbound footer (which resets the counter) re-arms it. This is what keeps the 0ms self-spin out.
		if (this.tailWakeRetries >= TAIL_ALERT_WAKE_MAX_RETRIES) return;
		this.tailWakeRetries += 1;
		this.armTailAlertWake("boss", true);
	}

	private fireTailAlertWake(): void {
		if (this.host.closing || this.host.stopped || this.host.isPaused) return;
		if (this.host.bossState === "running") {
			this.cancelTailAlertWake();
			return;
		}
		// `armWake: false`: this render is not a real footer, so it must not arm or reset the retry budget; this turn alone
		// decides the next arm below. `forceFull: true` gives a silent-stretch wake a fresh compact `[Capacity]` alongside `[Tail-alert]`.
		const decorated = this.decorateOutboundPayload("boss", "", { armWake: false, forceFull: true });
		// Defensive: drop any slot still armed from an earlier turn so this fire owns the next due point.
		this.cancelTailAlertWake();
		// The due point is deliberately conservative (it ignores the numeric idle-ratio/straggler-count thresholds), so a wake
		// that renders only `[Capacity]` has nothing to say: stay quiet and retry later instead of spinning.
		if (!decorated.footer.includes("[Tail-alert]")) {
			decorated.release();
			this.retryTailAlertWake();
			return;
		}
		if (this.host.options.deliverToBoss(decorated.text, "queue") === false) {
			// Front end refused the wake: release the alert lease so the retried/next-rendered footer keeps it, and retry later.
			decorated.release();
			this.retryTailAlertWake();
			return;
		}
		decorated.commit();
		// A delivered wake is a real rendering: the retry budget is spent and starts over.
		this.tailWakeRetries = 0;
		this.armTailAlertWake("boss");
	}

	private scheduleIdleCoalesce(owner: string, onFlush: () => void): void {
		const { delayMs, maxWaitMs } = this.coalesceConfig();
		if (delayMs <= 0) {
			onFlush();
			return;
		}
		const now = Date.now();
		const existing = this.idleCoalesceTimers.get(owner);
		const firstAt = existing?.firstAt ?? now;
		if (existing) clearTimeout(existing.timer);
		const remaining = Math.max(0, firstAt + maxWaitMs - now);
		const waitMs = Math.min(delayMs, remaining);
		const timer = setTimeout(() => {
			this.idleCoalesceTimers.delete(owner);
			onFlush();
		}, waitMs);
		timer.unref();
		this.idleCoalesceTimers.set(owner, { timer, firstAt });
	}

	private flushManagerIdleSteers(owner: string): void {
		if (this.host.closing || this.host.stopped) return;
		const steers = this.host.steerBatcher.flush(owner);
		const followUps = this.host.followUpBatcher.flush(owner);
		if (!steers && !followUps) return;
		const { live } = this.filterLiveNotifications(owner, [...(steers?.items ?? []), ...(followUps?.items ?? [])]);
		if (live.length === 0) return;
		const recipient = this.host.reload().members[owner];
		const department = recipient?.department ?? live[0]?.department;
		if (!recipient || this.host.stoppingMembers.has(owner) || this.host.pausedTarget(owner)) {
			this.handoverFollowUps(owner, live, department);
			return;
		}
		this.insertFollowUps(owner, live, "steer", department);
	}

	/** Merge surviving follow-up texts while stripping any stale pre-rendered `[Capacity]` / `[Tail-alert]` footers. */
	private mergeCleanFollowUpTexts(items: readonly QueuedFollowUp[]): string {
		return mergeFollowUpTexts(items.map((entry) => ({ text: stripCapacityFooter(entry.text) })));
	}

	/** Acknowledge persisted boss buffers and durable deliverable receipt markers for notifications dropped as stale. */
	private settleDroppedNotifications(owner: string, dropped: readonly QueuedFollowUp[]): void {
		if (dropped.length === 0) return;
		if (owner === "boss") {
			this.host.acknowledgePersistedBossBuffer(dropped);
		}
		this.markReceiptsDoneFor(dropped);
	}

	/**
	 * Unified pre-send staleness filter: reloads the live task ledger (failing open if `tasks.json` is corrupt/unreadable),
	 * evicts notifications whose task state has moved on (closed, reworked, or superseded), and settles their persisted buffer
	 * & durable receipt markers so they never resurrect on restart.
	 */
	private filterLiveNotifications(
		owner: string,
		items: readonly QueuedFollowUp[],
	): { live: QueuedFollowUp[]; dropped: QueuedFollowUp[] } {
		if (items.length === 0) return { live: [], dropped: [] };
		this.host.reloadAssignedTasks();
		if (this.host.taskStore.readFault !== undefined) {
			return { live: [...items], dropped: [] };
		}
		const live: QueuedFollowUp[] = [];
		const dropped: QueuedFollowUp[] = [];
		const validationOpts = { acknowledgedBgTasks: this.host.acknowledgedBgTasks };
		for (const item of items) {
			const res = pruneQueuedNotification(item, this.host.assignedTasks, stripCapacityFooter, validationOpts);
			if (res.keep) live.push(res.keep);
			if (res.dropped.length > 0) dropped.push(...res.dropped);
		}
		if (dropped.length > 0) {
			this.settleDroppedNotifications(owner, dropped);
		}
		return { live, dropped };
	}

	/** Filter collected wait-barrier receipts against the live ledger and settle durable markers for dropped stale entries. */
	private filterLiveBarrierReceipts(
		owner: string,
		collected: readonly BufferedReceipt[],
	): { live: BufferedReceipt[]; dropped: BufferedReceipt[] } {
		if (collected.length === 0) return { live: [], dropped: [] };
		this.host.reloadAssignedTasks();
		if (this.host.taskStore.readFault !== undefined) {
			return { live: [...collected], dropped: [] };
		}
		const live: BufferedReceipt[] = [];
		const dropped: BufferedReceipt[] = [];
		const validationOpts = { acknowledgedBgTasks: this.host.acknowledgedBgTasks };
		for (const item of collected) {
			if (isNotificationStillValid(item.guard, this.host.assignedTasks, validationOpts)) {
				live.push(item);
			} else {
				dropped.push(item);
			}
		}
		if (dropped.length > 0) {
			this.settleDroppedNotifications(
				owner,
				dropped.map((entry) => ({
					text: entry.text,
					...(entry.taskId ? { taskId: entry.taskId } : {}),
					...(entry.receiptVersion !== undefined ? { receiptVersion: entry.receiptVersion } : {}),
					...(entry.guard ? { guard: entry.guard } : {}),
				})),
			);
		}
		return { live, dropped };
	}

	/**
	 * Eagerly evict stale queued/buffered notifications referencing `taskId` across all in-memory queues (`replayedBoss`,
	 * `steerBatcher`, `followUpBatcher`, and `waitBarriers`) right after a lifecycle transition (`finish_task`, `rework_task`,
	 * `deliver`, or turn-end settlement), settling their persisted buffers and receipt markers.
	 */
	evictStaleNotificationsForTask(taskId: string): number {
		if (!taskId) return 0;
		this.host.reloadAssignedTasks();
		if (this.host.taskStore.readFault !== undefined) return 0;
		const liveTasks = this.host.assignedTasks;
		const validationOpts = { acknowledgedBgTasks: this.host.acknowledgedBgTasks };
		const referencesTask = (guard: NotificationGuard | undefined): boolean =>
			Boolean(guard && guard.taskId === taskId);
		const pruneEntry = (item: QueuedFollowUp) => {
			if (item.mergedItems && item.mergedItems.length > 0) {
				if (!item.mergedItems.some((part) => referencesTask(part.guard))) {
					return { keep: item, dropped: [] };
				}
				return pruneQueuedNotification(item, liveTasks, stripCapacityFooter, validationOpts);
			}
			if (!referencesTask(item.guard)) return { keep: item, dropped: [] };
			return pruneQueuedNotification(item, liveTasks, stripCapacityFooter, validationOpts);
		};

		let evicted = 0;
		const droppedReplay = this.host.pruneReplayedBoss(pruneEntry);
		if (droppedReplay.length > 0) {
			evicted += droppedReplay.length;
			this.settleDroppedNotifications("boss", droppedReplay);
		}
		const owners = new Set([
			...this.host.steerBatcher.owners(),
			...this.host.followUpBatcher.owners(),
		]);
		for (const owner of owners) {
			const droppedSteer = this.host.steerBatcher.prune(pruneEntry, owner);
			const droppedFollow = this.host.followUpBatcher.prune(pruneEntry, owner);
			const dropped = [...droppedSteer, ...droppedFollow];
			if (dropped.length > 0) {
				evicted += dropped.length;
				this.settleDroppedNotifications(owner, dropped);
			}
			if (!this.host.steerBatcher.has(owner) && !this.host.followUpBatcher.has(owner)) {
				this.cancelIdleCoalesce(owner);
			}
		}
		const droppedBarrier = this.host.waitBarriers.evictCollected(
			(receipt) => referencesTask(receipt.guard) && !isNotificationStillValid(receipt.guard, liveTasks, validationOpts),
		);
		if (droppedBarrier.length > 0) {
			evicted += droppedBarrier.length;
			this.markReceiptsDoneFor(
				droppedBarrier.map((entry) => ({
					text: entry.text,
					...(entry.taskId ? { taskId: entry.taskId } : {}),
					...(entry.receiptVersion !== undefined ? { receiptVersion: entry.receiptVersion } : {}),
				})),
			);
		}
		return evicted;
	}

	/**
	 * Eagerly evict queued `[BG TASK COMPLETE/FAILED/TIMED OUT]` notifications for a terminal `bg-*` task that the owner
	 * has already inspected (`bg_task({ action: "status" })`) or cancelled, preventing duplicate wakes after flush.
	 */
	evictBgCompleteNotifications(bgTaskId: string): number {
		if (!bgTaskId) return 0;
		const emptyTasks = new Map<string, never>();
		const validationOpts = { acknowledgedBgTasks: new Set([bgTaskId]) };
		const matchesBg = (guard: NotificationGuard | undefined): boolean =>
			Boolean(guard && guard.category === "bg_complete" && guard.taskId === bgTaskId);
		const pruneEntry = (item: QueuedFollowUp) => {
			if (item.mergedItems && item.mergedItems.length > 0) {
				if (!item.mergedItems.some((part) => matchesBg(part.guard))) {
					return { keep: item, dropped: [] };
				}
				return pruneQueuedNotification(item, emptyTasks, stripCapacityFooter, validationOpts);
			}
			if (!matchesBg(item.guard)) return { keep: item, dropped: [] };
			return pruneQueuedNotification(item, emptyTasks, stripCapacityFooter, validationOpts);
		};

		let evicted = 0;
		const droppedReplay = this.host.pruneReplayedBoss(pruneEntry);
		if (droppedReplay.length > 0) {
			evicted += droppedReplay.length;
			this.settleDroppedNotifications("boss", droppedReplay);
		}
		const owners = new Set([
			...this.host.steerBatcher.owners(),
			...this.host.followUpBatcher.owners(),
		]);
		for (const owner of owners) {
			const droppedSteer = this.host.steerBatcher.prune(pruneEntry, owner);
			const droppedFollow = this.host.followUpBatcher.prune(pruneEntry, owner);
			const dropped = [...droppedSteer, ...droppedFollow];
			if (dropped.length > 0) {
				evicted += dropped.length;
				this.settleDroppedNotifications(owner, dropped);
			}
			if (!this.host.steerBatcher.has(owner) && !this.host.followUpBatcher.has(owner)) {
				this.cancelIdleCoalesce(owner);
			}
		}
		const droppedBarrier = this.host.waitBarriers.evictCollected((receipt) => matchesBg(receipt.guard));
		evicted += droppedBarrier.length;
		return evicted;
	}

	/**
	 * Persist items the recipient can no longer take. When the caller already rendered a `[Capacity]` footer for one merged
	 * block (`capacity`), the replay must keep it: a single item carries the decorated text verbatim, while a multi-item block
	 * keeps its per-item text and appends the shared footer to the last entry, so the `[Tail-alert]` survives the handover without
	 * duplicating the `[Capacity]` block.
	 */
	private handoverFollowUps(
		owner: string,
		items: readonly QueuedFollowUp[],
		department?: string,
		capacity?: { text: string; footer: string },
	): void {
		const persisted: QueuedFollowUp[] = [];
		for (const [index, entry] of items.entries()) {
			const dept = entry.department ?? department;
			const text = capacity?.text && items.length === 1
				? capacity.text
				: capacity?.footer && index === items.length - 1
					? joinCapacityFooter(stripCapacityFooter(entry.text), capacity.footer)
					: entry.text;
			const item = {
				kind: entry.kind ?? "receipt",
				from: entry.from ?? "?",
				to: owner,
				taskId: entry.taskId,
				text,
				...(entry.receiptVersion !== undefined ? { receiptVersion: entry.receiptVersion } : {}),
				...(entry.receiptsDone?.length ? { receiptsDone: [...entry.receiptsDone] } : {}),
				...(entry.guard ? { guard: entry.guard } : {}),
			};
			if (this.host.closing || this.host.stopped) {
				// A pending startup can fail after shutdown has already drained the buffers. Persist without waking anyone.
				if (!dept) continue;
				try {
					pushHandover(this.host.paths, dept, item);
					persisted.push(entry);
				} catch (error) {
					this.host.onWarning(`failed to save unsent receipt for ${owner}: ${String(error)}`);
				}
			} else if (this.host.queueHandover(dept, item)) {
				persisted.push(entry);
			}
		}
		// Only a receipt that really landed in the durable handover book counts as routed; one without a department (or whose write fell back to boss)
		// keeps its marker, so a restart still recovers the notice instead of silently dropping it.
		this.markReceiptsDoneFor(persisted);
	}

	private buildCapacityInput(
		owner: string,
		options: { includeDeltaTracker?: boolean; forceFull?: boolean } = {},
	): CapacityInput | undefined {
		this.host.reloadAssignedTasks();
		if (this.host.taskStore.readFault !== undefined) {
			// Fail closed on capacity claims when `tasks.json` is corrupt/unreadable: never claim "0/N busy (idle)" or block receipt delivery.
			return undefined;
		}
		let storedTasks: readonly StoredTask[];
		try {
			storedTasks = readTasks(this.host.paths);
		} catch {
			// Fail closed on capacity claims when `tasks.json` is corrupt/unreadable: never claim "0/N busy (idle)" or block receipt delivery.
			return undefined;
		}
		const pending = new Map<string, PendingJobView>();
		for (const [taskId, job] of this.host.pending) {
			pending.set(taskId, {
				target: job.target,
				...(job.assigner ? { assigner: job.assigner } : {}),
				acceptedAt: job.acceptedAt,
				...(job.started?.at !== undefined ? { startedAt: job.started.at } : {}),
			});
		}
		const tasks: CapacityTaskView[] = [];
		for (const rec of this.host.assignedTasks.values()) {
			const wt = this.host.worktreeOf(rec.taskId);
			const isolatedWt = wt && !isDepartmentWorktree(wt) ? wt : undefined;
			const wtConflict = isolatedWt && existsSync(isolatedWt.path) ? fastWorktreeConflictMarker(isolatedWt.path) : undefined;
			const liveStatus = this.host.tracker.get(rec.target);
			const stalledNote =
				(liveStatus?.state === "stuck" || liveStatus?.state === "dead") &&
				(!liveStatus.taskId || liveStatus.taskId === rec.taskId)
					? liveStatus.note?.trim() || (liveStatus.state === "dead" ? "process exited" : "no progress")
					: undefined;
			const effectiveStartedAt = rec.startedAt ?? rec.run?.started?.at;
			const effectiveRoundStartedAt = rec.roundStartedAt ?? rec.run?.started?.at;
			const liveEventProgress =
				liveStatus &&
				(liveStatus.state === "running" || liveStatus.state === "waiting") &&
				(!liveStatus.taskId || liveStatus.taskId === rec.taskId) &&
				typeof liveStatus.lastEventAt === "number" &&
				liveStatus.lastEventAt > 0
					? liveStatus.lastEventAt
					: undefined;
			const candidateProgressTimes = [
				rec.lastProgressAt,
				rec.plan?.updatedAt,
				liveEventProgress,
			].filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0);
			const effectiveLastProgressAt =
				candidateProgressTimes.length > 0 ? Math.max(...candidateProgressTimes) : undefined;
			tasks.push({
				taskId: rec.taskId,
				target: rec.target,
				assigner: rec.assigner,
				...(rec.assignerDepartment ? { assignerDepartment: rec.assignerDepartment } : {}),
				state: rec.state,
				...(rec.title ? { title: rec.title } : {}),
				...(rec.text ? { goal: rec.text } : {}),
				...(rec.reviewOf ? { reviewOf: rec.reviewOf } : {}),
				...(rec.reviewOfVersion !== undefined ? { reviewOfVersion: rec.reviewOfVersion } : {}),
				...(rec.reviewVerdict ? { reviewVerdict: rec.reviewVerdict } : {}),
				...(rec.dependsOn?.length ? { dependsOn: rec.dependsOn } : {}),
				...(rec.waitingDependency ? { waitingDependency: true } : {}),
				...(rec.dependencyBlock ? { dependencyBlock: rec.dependencyBlock } : {}),
				...(rec.acceptanceState ? { acceptanceState: rec.acceptanceState } : {}),
				...(rec.reportedDone ? { reportedDone: true } : {}),
				...(rec.reworkCount !== undefined ? { reworkCount: rec.reworkCount } : {}),
				...(rec.deliverableVersion !== undefined ? { deliverableVersion: rec.deliverableVersion } : {}),
				...(isolatedWt || rec.worktreeBranch ? { hasWorktree: true } : {}),
				...(wtConflict ? { worktreeConflict: wtConflict } : {}),
				...(rec.deliverableDiffStat ? { deliverableDiffStat: rec.deliverableDiffStat } : {}),
				...(rec.deliverableVerifySummary ? { deliverableVerifySummary: rec.deliverableVerifySummary } : {}),
				...(rec.lastReportText ? { lastReportText: rec.lastReportText } : {}),
				...(rec.lastBlockerText ? { lastBlockerText: rec.lastBlockerText } : {}),
				...(rec.metricStatus ? { metricStatus: rec.metricStatus } : {}),
				...(stalledNote ? { stalledNote } : {}),
				createdAt: rec.createdAt,
				...(effectiveStartedAt !== undefined ? { startedAt: effectiveStartedAt } : {}),
				...(effectiveRoundStartedAt !== undefined ? { roundStartedAt: effectiveRoundStartedAt } : {}),
				...(effectiveLastProgressAt !== undefined ? { lastProgressAt: effectiveLastProgressAt } : {}),
				...(rec.deliveredAt !== undefined ? { deliveredAt: rec.deliveredAt } : {}),
				...(rec.reviewStartedAt !== undefined ? { reviewStartedAt: rec.reviewStartedAt } : {}),
				...(rec.reviewFinishedAt !== undefined ? { reviewFinishedAt: rec.reviewFinishedAt } : {}),
			});
		}
		return {
			owner,
			team: this.host.team,
			tasks,
			pending,
			runningBgTasks: this.host.runningBgTasksOf(owner),
			isUnavailable: (name) => this.host.stoppingMembers.has(name) || this.host.pausedTarget(name, storedTasks),
			alertTracker: this.tailAlerts,
			...(options.includeDeltaTracker !== false ? { deltaTracker: this.footerDelta } : {}),
			...(options.forceFull ? { forceFull: true } : {}),
		};
	}

	formatCapacityFooter(owner: string, options: { forceFull?: boolean } = {}): string {
		if (this.host.closing || this.host.stopped || this.host.isPaused) return "";
		try {
			const input = this.buildCapacityInput(owner, { forceFull: options.forceFull ?? true });
			if (!input) return "";
			const planned = planCapacityFooter(input);
			planned.commit();
			this.armTailAlertWake(owner);
			return planned.footer;
		} catch {
			return "";
		}
	}

	/** Render the standalone uncapped `[READY]` actionable queue + `[Capacity]` for `get_task({ section: "ready" })` (`undefined` if ledger unreadable). */
	formatReadyQueue(owner = "boss"): string | undefined {
		const input = this.buildCapacityInput(owner, { includeDeltaTracker: false });
		if (!input) return undefined;
		return formatReadyQueue(input, { maxRows: Number.POSITIVE_INFINITY, includeCapacity: true });
	}

	/**
	 * Decorate an outbound payload with the `[Capacity]` / `[READY]` / `[READY Δ]` footer. `commit()` settles the alert and delta
	 * leases after the send succeeded; `release()` must run on every refusal/failure path so the next flush (or a later macrotask
	 * retry) still carries the same delta, `[Hint]`, and `[Tail-alert]`.
	 */
	private decorateOutboundPayload(
		owner: string,
		payload: string,
		options: { armWake?: boolean; forceFull?: boolean } = {},
	): { text: string; commit: () => void; release: () => void; footer: string } {
		const clean = stripCapacityFooter(payload);
		if (this.host.closing || this.host.stopped || this.host.isPaused) {
			return { text: clean, commit: () => {}, release: () => {}, footer: "" };
		}
		try {
			const input = this.buildCapacityInput(owner, { forceFull: options.forceFull });
			if (!input) return { text: clean, commit: () => {}, release: () => {}, footer: "" };
			const planned = planCapacityFooter(input);
			// The wake fire path renders a payload without any addressee, so it must not count as a real outbound footer:
			// that would reset the retry budget on every single attempt and turn `MAX_RETRIES` into a no-op.
			if (options.armWake !== false) this.armTailAlertWake(owner);
			return {
				text: joinCapacityFooter(clean, planned.footer),
				commit: planned.commit,
				release: planned.release,
				footer: planned.footer,
			};
		} catch {
			return { text: clean, commit: () => {}, release: () => {}, footer: "" };
		}
	}

	private deliverToBossWithCapacity(payload: string, mode: BossDelivery): boolean {
		const decorated = this.decorateOutboundPayload("boss", payload);
		if (this.host.options.deliverToBoss(decorated.text, mode) === false) {
			// Front end refused the delivery: drop the alert lease so the retried payload keeps its `[Tail-alert]`.
			decorated.release();
			return false;
		}
		decorated.commit();
		return true;
	}

	private insertFollowUps(owner: string, items: readonly QueuedFollowUp[], mode: "steer" | "followUp", department?: string): void {
		const { live } = this.filterLiveNotifications(owner, items);
		if (live.length === 0) return;
		const decorated = this.decorateOutboundPayload(owner, this.mergeCleanFollowUpTexts(live));
		// From `take` to `insert` resolving the batch is invisible to the buffers: a same-version replay in this window would queue a second copy into the
		// very same insert, so the pair stays registered as in flight until the sink settles.
		const settleInFlight = this.trackInFlight(owner, live);
		void this.host.pool.insert(owner, decorated.text, undefined, mode).then(
			() => {
				decorated.commit();
				settleInFlight();
				this.markReceiptsDoneFor(live);
			},
			(error: unknown) => {
				decorated.release();
				settleInFlight();
				if (error instanceof RackNotSentError) {
					this.handoverFollowUps(owner, live, department, { text: decorated.text, footer: decorated.footer });
					return;
				}
				const ids = live.flatMap((entry) => (entry.taskId ? [entry.taskId] : []));
				this.noteUndelivered(live.length > 1 ? "aggregated receipt" : "receipt", owner, ids.join(", "));
			},
		);
	}

	/** Clear pending receipt markers for batched items whose text just went out (version-scoped when the item recorded one). */
	private markReceiptsDoneFor(items: readonly QueuedFollowUp[]): void {
		// The durable routing ledger records every pair that really reached a sink, so a restart recovers only markers whose notice never made it out.
		this.recordReceiptRoutes(this.receiptsDoneOf(items));
		for (const entry of items) {
			// An aggregated item only names one representative task: clearing by that bare id would also clear a newer version's marker (a v1 batch releasing
			// while v2 is still pending). Only a version-scoped id is safe here; precise id+version pairs travel in `receiptsDone`.
			if (entry.taskId && entry.receiptVersion !== undefined && !entry.receiptsDone?.length) {
				this.markDeliverableReceiptDone(entry.taskId, entry.receiptVersion);
			}
			for (const receipt of entry.receiptsDone ?? []) this.markDeliverableReceiptDone(receipt.taskId, receipt.version);
		}
	}

	/** Whether an identical receipt (same task and version) is already parked in a manager's in-memory batch or currently being inserted. */
	private hasBufferedReceipt(owner: string, taskId: string, version: number): boolean {
		if (this.receiptsInFlight.has(`${owner}|${taskId}|${version}`)) return true;
		const holds = (item: QueuedFollowUp): boolean =>
			(item.taskId === taskId && item.receiptVersion === version) ||
			Boolean(item.receiptsDone?.some((done) => done.taskId === taskId && done.version === version));
		if (owner === "boss" && this.host.peekReplayedBoss().some(holds)) return true;
		return this.host.followUpBatcher.items(owner).some(holds) || this.host.steerBatcher.items(owner).some(holds);
	}

	/** Mark every versioned receipt of these items as in flight until the caller's sink settles (so a replay cannot queue a second copy meanwhile). */
	private trackInFlight(owner: string, items: readonly QueuedFollowUp[]): () => void {
		const keys = this.receiptsDoneOf(items).map((pair) => `${owner}|${pair.taskId}|${pair.version}`);
		for (const key of keys) this.receiptsInFlight.add(key);
		return () => {
			for (const key of keys) this.receiptsInFlight.delete(key);
		};
	}

	/**
	 * Durable routing ledger (`receipt-routes.json`): every task+version pair that really reached a sink. Recovery reads it to tell "the notice went out and
	 * only the marker clearing was lost" (clear silently) from "the notice never left" (recover once). It is appended in the same synchronous step that clears
	 * the marker, so the only window left is a kill between the sink's own commit and this append — a live session insert has no idempotency key of its own.
	 */
	private routedReceipts(): Set<string> {
		try {
			const parsed = JSON.parse(readFileSync(this.receiptRoutesFile(), "utf8")) as {
				routes?: { taskId?: string; version?: number }[];
			};
			return new Set(
				(parsed?.routes ?? []).flatMap((route) =>
					route.taskId && typeof route.version === "number" ? [`${route.taskId}@${route.version}`] : [],
				),
			);
		} catch {
			return new Set();
		}
	}

	private receiptRoutesFile(): string {
		return join(this.host.paths.root, "receipt-routes.json");
	}

	private recordReceiptRoutes(pairs: readonly { taskId: string; version: number }[]): void {
		if (pairs.length === 0) return;
		const known = this.routedReceipts();
		const fresh = pairs.map((pair) => `${pair.taskId}@${pair.version}`).filter((key) => !known.has(key));
		if (fresh.length === 0) return;
		const merged = [...known, ...fresh].slice(-2000);
		const routes = merged.flatMap((key) => {
			const at = key.lastIndexOf("@");
			const version = Number(key.slice(at + 1));
			return at > 0 && Number.isFinite(version) ? [{ taskId: key.slice(0, at), version }] : [];
		});
		try {
			writeJsonAtomic(this.receiptRoutesFile(), { version: 1, routes, updatedAt: Date.now() });
		} catch (error) {
			this.host.onWarning(`failed to record the receipt routing ledger: ${(error as Error).message}`);
		}
	}

	private deferredFollowUpsFile(): string {
		return join(this.host.paths.root, "deferred-followups.json");
	}

	/**
	 * Orderly stop: boss buffers have their own durable channel (`persistBossBuffer`), member buffers do not. Any member item that could not be written into
	 * the handover book (or whose department has no book) would be cleared by `stop` and lost, so it is parked here and routed again at the next startup.
	 */
	persistLeftoverMemberBuffers(): void {
		const deferred: { owner: string; item: QueuedFollowUp }[] = [];
		for (const owner of new Set([...this.host.followUpBatcher.owners(), ...this.host.steerBatcher.owners()])) {
			if (owner === "boss") continue;
			for (const item of this.host.steerBatcher.take(owner)) deferred.push({ owner, item });
			for (const item of this.host.followUpBatcher.take(owner)) deferred.push({ owner, item });
		}
		this.parkDeferred(deferred, "leftover member messages");
	}

	/**
	 * Boss copies whose durable buffer write failed keep no restart channel of their own on the quit branch (the replay queue is dropped there), so an
	 * identical copy is parked here and routed once through `deliverSuperiorFollowUp("boss", …)` at the next startup. Only called when the buffer file
	 * write really failed, otherwise the file itself already owns them and parking would announce the same notice twice.
	 */
	persistBossCopies(items: readonly QueuedFollowUp[]): void {
		if (items.length === 0) return;
		this.parkDeferred(items.map((item) => ({ owner: "boss", item })), "boss copies whose buffer write failed");
	}

	private parkDeferred(deferred: readonly { owner: string; item: QueuedFollowUp }[], what: string): void {
		if (deferred.length === 0) return;
		try {
			const parsed = existsSync(this.deferredFollowUpsFile())
				? (JSON.parse(readFileSync(this.deferredFollowUpsFile(), "utf8")) as { entries?: { owner?: string; item?: QueuedFollowUp }[] })
				: undefined;
			const previous = (parsed?.entries ?? []).flatMap((entry) =>
				typeof entry.owner === "string" && entry.item && typeof entry.item.text === "string"
					? [{ owner: entry.owner, item: entry.item }]
					: [],
			);
			writeJsonAtomic(this.deferredFollowUpsFile(), { version: 1, entries: [...previous, ...deferred], updatedAt: Date.now() });
		} catch (error) {
			this.host.onWarning(`failed to park ${what} while stopping: ${(error as Error).message}`);
		}
	}

	/** Route messages parked by an orderly stop that could not be written into the handover book, once, through the normal path. */
	recoverDeferredFollowUps(): void {
		if (this.host.closing || this.host.stopped) return;
		if (!existsSync(this.deferredFollowUpsFile())) return;
		let entries: { owner: string; item: QueuedFollowUp }[] = [];
		try {
			const parsed = JSON.parse(readFileSync(this.deferredFollowUpsFile(), "utf8")) as {
				entries?: { owner?: string; item?: QueuedFollowUp }[];
			};
			entries = (parsed?.entries ?? []).flatMap((entry) =>
				typeof entry.owner === "string" && entry.item && typeof entry.item.text === "string"
					? [{ owner: entry.owner, item: entry.item }]
					: [],
			);
		} catch (error) {
			this.host.onWarning(`deferred member messages unreadable; left untouched: ${(error as Error).message}`);
			return;
		}
		if (entries.length === 0) {
			rmSync(this.deferredFollowUpsFile(), { force: true });
			return;
		}
		// Remove the file first: a crash while routing must never make the same entry route twice on the next start.
		rmSync(this.deferredFollowUpsFile(), { force: true });
		for (const entry of entries) this.deliverSuperiorFollowUp(entry.owner, entry.item);
	}

	/**
	 * A hard crash can leave the ledger's "receipt not routed" marker set with no durable copy anywhere (the boss queue and the in-memory batchers are
	 * process-local), so nothing would ever announce that submission again. After start every such marker gets one recovered notice routed through the
	 * normal path, whose real sink settles it by task+version: the same receipt never goes out twice, but it can never stay silent either. A task whose
	 * receipt already waits in the durable handover book is skipped — that delivery settles the marker itself.
	 */
	recoverPendingReceipts(): void {
		if (this.host.closing || this.host.stopped) return;
		this.host.reloadAssignedTasks();
		if (this.host.taskStore.readFault !== undefined) return;
		let pending: AssignedTaskRecord[];
		try {
			pending = [...this.host.assignedTasks.values()].filter(
				(rec) => rec.deliverableReceiptPending === true && typeof rec.deliverableVersion === "number",
			);
		} catch {
			return;
		}
		if (pending.length === 0) return;
		let booked: ReadonlySet<string> = new Set();
		try {
			booked = this.host.handoverTaskIds();
		} catch {
			this.host.onWarning("handover book unreadable; pending receipt recovery skipped for booked tasks only");
		}
		const routed = this.routedReceipts();
		for (const rec of pending) {
			if (booked.has(rec.taskId)) continue;
			const version = rec.deliverableVersion as number;
			// The routing ledger already saw this pair leave through a real sink: only the marker clearing was lost, so clearing it here must not re-announce.
			if (routed.has(`${rec.taskId}@${version}`)) {
				this.markDeliverableReceiptDone(rec.taskId, version);
				continue;
			}
			const route = rec.assigner === "boss" || !rec.assignerDepartment ? "boss" : rec.assigner;
			const recWt = this.host.worktreeOf(rec.taskId);
			const recHasIsolatedWt = Boolean(recWt && !isDepartmentWorktree(recWt));
			const acceptance = recHasIsolatedWt
				? `[next] finish_task({ taskId: "${rec.taskId}", merge: true }) | rework_task`
				: `[next] finish_task({ taskId: "${rec.taskId}" }) | rework_task`;
			const recoveryGuard: NotificationGuard | undefined =
				rec.state === "pending_review"
					? {
							category: "deliver",
							taskId: rec.taskId,
							...(rec.stateRevision !== undefined ? { taskRevision: rec.stateRevision } : {}),
							deliverableVersion: version,
							reworkCount: rec.reworkCount ?? 0,
							emittedAt: Date.now(),
						}
					: undefined;
			const announceRecovery = (text: string, settleVersion?: number): void => {
				if (route === "boss") {
					const delivered = this.announceToBoss(text, false, {
						taskId: rec.taskId,
						settlesTask: true,
						deferrable: true,
						eventType: "delivery",
						...(settleVersion === undefined ? {} : { receiptVersion: settleVersion }),
						...(recoveryGuard ? { guard: recoveryGuard } : {}),
					});
					if (delivered && settleVersion !== undefined) this.markDeliverableReceiptDone(rec.taskId, settleVersion);
				} else {
					// A verified notice settles at the manager sink; a withheld notice keeps its marker for a later verified pass.
					this.deliverReceipt(route, text, {
						from: "steward",
						taskId: rec.taskId,
						settlesTask: true,
						deferrable: true,
						eventType: "delivery",
						...(settleVersion === undefined ? {} : { receiptVersion: settleVersion }),
						department: rec.assignerDepartment,
						...(recoveryGuard ? { guard: recoveryGuard } : {}),
					});
				}
			};
			const refuseRecovery = (reason: string): void => {
				this.host.onWarning(`pending receipt for task ${rec.taskId} not recovered (${reason}); marker kept`);
				// The notice names why the body is withheld but never carries untrusted bytes or the ledger path itself; the marker stays set, so a later
				// lifecycle event can recover the real body once the file verifies.
				const text = `[deliver v${version} from ${rec.target}] (task ${rec.taskId}) (receipt recovered after an interrupted session; the committed deliverable could not be verified: ${reason})\n\n[steward] The submitted body is withheld until the committed deliverable verifies; the notification marker stays set.\n\n${acceptance}`;
				announceRecovery(text);
			};
			if (!rec.deliverablePath) {
				// No committed path to name: a notice would be a pointer to nothing, so only the warning and marker survive.
				this.host.onWarning(`pending receipt for task ${rec.taskId} not recovered (the ledger has no committed deliverable path); marker kept`);
				continue;
			}
			const pointer = verifyDeliverableFile(rec.deliverablePath, {
				membersRoot: this.host.paths.members,
				taskId: rec.taskId,
				version,
			});
			if (!pointer.ok) {
				refuseRecovery(`committed deliverable ${pointer.reason}`);
				continue;
			}
			const digestMismatch = rec.deliverableDigest !== undefined && pointer.digest !== rec.deliverableDigest;
			// The ledger's whole-file hash is the only trust anchor here: a missing hash is a legacy/incomplete row whose file can be rewritten while keeping
			// its self-asserted Digest line, so it fails closed instead of trusting that line.
			const recordedHash = rec.deliverableFileHash;
			if (recordedHash === undefined) {
				refuseRecovery("the ledger has no recorded file hash, so the committed content cannot be verified");
				continue;
			}
			const hashMismatch = pointer.fileHash !== recordedHash;
			if (digestMismatch || hashMismatch) {
				refuseRecovery("committed deliverable no longer matches the recorded digest/file hash");
				continue;
			}
			const recoveryBody = readDeliverableDocumentBody(rec.deliverablePath);
			if (!recoveryBody) {
				refuseRecovery("committed deliverable could not be re-read");
				continue;
			}
			const displayPath = relative(this.host.paths.projectRoot, rec.deliverablePath);
			// The file was verified as this task/version's regular file inside `members/`, so the recovered notice carries its real (redacted, bounded) body.
			const text = `[deliver v${version} from ${rec.target}] (task ${rec.taskId}) (submitted for acceptance · receipt recovered after an interrupted session; the deliverable was already committed at ${displayPath}, only the notification had been lost)\n\n${recoveryBody}\n\n${acceptance}`;
			announceRecovery(text, version);
		}
	}

	/** Settle the versioned markers of receipts that landed in a durable sink outside this controller (an orderly stop writing the handover book). */
	settleReceiptsRouted(items: readonly QueuedFollowUp[]): void {
		this.markReceiptsDoneFor(items);
	}

	/** Versioned markers carried by a released barrier batch; they settle only when the aggregated text really leaves this process. */
	private barrierReceiptsDone(
		collected: readonly Pick<BufferedReceipt, "taskId" | "receiptVersion">[],
	): { taskId: string; version: number }[] {
		const done: { taskId: string; version: number }[] = [];
		for (const item of collected) {
			if (item.taskId && item.receiptVersion !== undefined) done.push({ taskId: item.taskId, version: item.receiptVersion });
		}
		return done;
	}

	/**
	 * Deliver one released barrier batch to the boss without losing any buffered copy.
	 *
	 * Every collected receipt owns its own text and task+version pair, so a batch has to be deduplicated per receipt and never per batch: when one of them is
	 * already parked in memory (a batcher, the replay queue, or a sink still in flight) that parked copy owns its body and settles its own marker, while the
	 * freshly collected items still have to leave. Folding the whole aggregate as soon as the *trigger* pair was parked swallowed the other tasks' bodies and
	 * left their markers pending (the reviewer probe reproduced exactly this).
	 *
	 * `settleNow` is for `announceToBoss`, whose caller reads `true` as "really routed" and settles the markers here; `routeReceipt` settles at the sink's own
	 * acknowledgement instead and only asks for the text to be handed over.
	 */
	private deliverBarrierBatch(
		collected: readonly BufferedReceipt[],
		text: string,
		urgent: boolean,
		triggerMeta: ReceiptMeta,
		settleNow: boolean,
	): boolean {
		const filtered = this.filterLiveBarrierReceipts("boss", collected);
		if (collected.length > 0 && filtered.live.length === 0) return true;
		const activeCollected = filtered.live;
		const bodiesOfAll = collected.map((item) => item.text).join("\n\n---\n\n");
		const originalHeader = text === bodiesOfAll ? "" : text.slice(0, Math.max(0, text.length - bodiesOfAll.length));
		const activeText =
			filtered.dropped.length === 0
				? text
				: activeCollected.length === 1 && !originalHeader.includes("early wake") && !originalHeader.includes("timeout")
					? activeCollected[0]!.text
					: `${originalHeader}${activeCollected.map((item) => item.text).join("\n\n---\n\n")}`;
		const pairOf = (item: Pick<BufferedReceipt, "taskId" | "receiptVersion" | "guard">): ReceiptMeta => ({
			...(item.taskId ? { taskId: item.taskId } : {}),
			...(item.receiptVersion !== undefined ? { receiptVersion: item.receiptVersion } : {}),
			...(item.guard ? { guard: item.guard } : {}),
		});
		const parked = (item: Pick<BufferedReceipt, "taskId" | "receiptVersion">): boolean =>
			item.taskId !== undefined &&
			item.receiptVersion !== undefined &&
			this.hasBufferedReceipt("boss", item.taskId, item.receiptVersion);
		// One snapshot before any delivery: `deliverBossDirect` flushes the parked copies it merges into its own payload, so re-checking inside the loop
		// let an item that had already left inside a sibling payload look "fresh" again and be sent a second time.
		const parkedAtRelease = activeCollected.map((item) => parked(item));
		// Per receipt when any pair is parked, and also when an urgent receipt released a batch that still holds routine copies: merging them into one
		// aggregate would upgrade those routine receipts to a steer and interrupt the boss's current turn for an unrelated closeout.
		const split = parkedAtRelease.some(Boolean) || (urgent && activeCollected.some((item) => item.urgent !== true));
		if (split) {
			// The batch header (early wake / timeout / interrupted note plus the still-in-flight list) belongs to no single receipt, so it rides on the first
			// copy handed to the sink. It is burned on the first attempt, not on the first success: a parked/refused copy keeps that text and a second copy
			// carrying the header again made the boss read the same early-wake preamble twice.
			const header = originalHeader;
			const triggerPairKnown = triggerMeta.taskId !== undefined && triggerMeta.receiptVersion !== undefined;
			const isTrigger = (item: BufferedReceipt): boolean =>
				item.taskId === triggerMeta.taskId && item.receiptVersion === triggerMeta.receiptVersion;
			let sent = 0;
			let triggerSent = false;
			let headerUsed = false;
			for (const [index, item] of activeCollected.entries()) {
				// Its own parked copy delivers this body and settles its marker; a second copy here would duplicate the text.
				if (parkedAtRelease[index]) continue;
				const pair = pairOf(item);
				// Per-item urgency: an unrelated urgent receipt releasing this batch must not upgrade a routine one to a steer.
				const outgoing = !headerUsed && header ? (headerUsed = true, `${header}${item.text}`) : item.text;
				const delivered = this.deliverBossDirect(outgoing, item.urgent === true, pair);
				// A failed or parked delivery keeps its own marker: the merge refill or the parked copy still owns that text.
				if (!delivered) continue;
				sent += 1;
				if (isTrigger(item)) triggerSent = true;
				if (settleNow) this.markReceiptsDoneFor([{ text: item.text, ...pair }]);
			}
			// `true` means "the receipt that triggered this flush really left": an all-parked batch delivered nothing, a parked trigger may only be settled by
			// its parked copy, and a trigger refused while its siblings went out still owes its own body — claiming a routing in any of those cases let the
			// caller clear the trigger's marker, so a crash before the refill flushed lost both the body and the notice.
			if (triggerPairKnown) return triggerSent;
			return sent > 0;
		}
		const done = this.barrierReceiptsDone(activeCollected);
		const mergedParts: QueuedFollowUp[] | undefined =
			activeCollected.length > 1
				? activeCollected.map((entry) => ({
						text: entry.text,
						...(entry.taskId ? { taskId: entry.taskId } : {}),
						...(entry.receiptVersion !== undefined ? { receiptVersion: entry.receiptVersion } : {}),
						...(entry.guard ? { guard: entry.guard } : {}),
					}))
				: undefined;
		const singleGuard = activeCollected.length === 1 ? activeCollected[0]!.guard : undefined;
		const delivered = this.deliverBossDirect(activeText, urgent, {
			...triggerMeta,
			...(done.length ? { receiptsDone: done } : {}),
			...(mergedParts ? { mergedItems: mergedParts, guard: undefined } : singleGuard ? { guard: singleGuard } : {}),
		});
		if (delivered && settleNow) this.markReceiptsDoneFor([{ text: activeText, receiptsDone: done }]);
		return delivered;
	}

	/**
	 * On delivery failure, push the whole block of pending text back into the buffer in order: the boss side only consumes merged text (`mergeFollowUpTexts`
	 * inside `flushFollowUps`), so refilling with one synthetic payload loses neither content nor order.
	 *
	 * Why not refill one by one: the `items` handed out by the steer branch are usually already at the threshold; refilling item by item would push `count`
	 * back to >= threshold immediately, so the next message triggers another steer — the "fail → refill → fail again" flapping. A single synthetic
	 * item records `count` as 1 (the threshold count becomes inaccurate and steer firing is delayed), in exchange for losing nothing and not flapping.
	 */
	/** Union of the versioned receipt pairs carried by these items (item-level `taskId`+`receiptVersion` plus aggregated `receiptsDone`). */
	private receiptsDoneOf(items: readonly QueuedFollowUp[]): { taskId: string; version: number }[] {
		const done: { taskId: string; version: number }[] = [];
		const seen = new Set<string>();
		for (const entry of items) {
			const pairs: { taskId: string; version: number }[] = [];
			if (entry.taskId && entry.receiptVersion !== undefined) pairs.push({ taskId: entry.taskId, version: entry.receiptVersion });
			pairs.push(...(entry.receiptsDone ?? []));
			for (const pair of pairs) {
				const key = `${pair.taskId}@${pair.version}`;
				if (seen.has(key)) continue;
				seen.add(key);
			done.push(pair);
			}
		}
		return done;
	}

	/** Build a synthetic refill item preserving individual `guard` / `mergedItems` so stale parts can still be evicted before the next flush. */
	private buildSyntheticRefillItem(payload: string, carried: readonly QueuedFollowUp[]): QueuedFollowUp {
		const receipts = this.receiptsDoneOf(carried);
		const flatParts: QueuedFollowUp[] = [];
		for (const entry of carried) {
			if (entry.mergedItems && entry.mergedItems.length > 0) flatParts.push(...entry.mergedItems);
			else flatParts.push(entry);
		}
		const single = flatParts.length === 1 ? flatParts[0] : undefined;
		return {
			text: payload,
			...(single?.taskId ? { taskId: single.taskId } : {}),
			...(single?.receiptVersion !== undefined ? { receiptVersion: single.receiptVersion } : {}),
			...(single?.persistedId ? { persistedId: single.persistedId } : {}),
			...(single?.guard ? { guard: single.guard } : {}),
			...(receipts.length > 0 ? { receiptsDone: receipts } : {}),
			...(flatParts.length > 1 ? { mergedItems: flatParts } : {}),
		};
	}

	/** Refill a merged boss block as ONE synthetic item that still carries every versioned marker pair and guard it was made from. */
	private refillBossBuffer(payload: string, carried: readonly QueuedFollowUp[]): void {
		const item = this.buildSyntheticRefillItem(payload, carried);
		const outcome = this.host.followUpBatcher.enqueue("boss", item, { allowSteer: false });
		// Extreme edge: this refill pushes the existing buffer to the steer threshold; the handed-out merged text is merely buffered again (threshold >= 2),
		// so content, order and marker attribution still hold.
		if (outcome.action === "steer") {
			const combined = this.buildSyntheticRefillItem(outcome.text, outcome.items);
			const again = this.host.followUpBatcher.enqueue("boss", combined, { allowSteer: false });
			if (again.action === "steer") this.host.options.onWarning?.(`failed to backfill the boss receipt buffer; the receipt is lost: ${clipText(outcome.text, 80, "")}`);
		}
	}

	private requeueBossPayload(payload: string, carried: readonly QueuedFollowUp[] = []): void {
		const item = this.buildSyntheticRefillItem(payload, carried);
		const outcome = this.host.followUpBatcher.enqueue("boss", item);
		// Extreme edge: this refill pushes the existing buffer exactly to the threshold, so `enqueue` hands the whole queue out. The queue is empty then,
		// and pushing the handed-out merged text back as one item is merely buffered (threshold >= 2): content, order and attribution still hold.
		if (outcome.action === "steer") {
			const combined = this.buildSyntheticRefillItem(outcome.text, outcome.items);
			const again = this.host.followUpBatcher.enqueue("boss", combined);
			if (again.action === "steer") this.host.options.onWarning?.(`failed to backfill the boss receipt buffer; the receipt is lost: ${clipText(outcome.text, 80, "")}`);
		}
	}

	deliverBossDirect(text: string, urgent: boolean, meta: ReceiptMeta = {}): boolean {
		// Boss-side replay dedupe: the member path checks `hasBufferedReceipt` before parking, the boss branches used to skip it, so a same task+version
		// replay enqueued a second identical copy (the real text appeared twice in one flushed message). The first copy still owns the marker, so the
		// replay is folded into it and only that flush settles it.
		if (
			meta.taskId &&
			meta.receiptVersion !== undefined &&
			// A merged batch is never folded onto one parked copy: the aggregate carries other tasks' bodies and markers, and dropping it for its trigger pair
			// would lose exactly those (`deliverBarrierBatch` dedupes per receipt before it gets here; this is the last guard against a future caller).
			(meta.receiptsDone?.length ?? 0) <= 1 &&
			this.hasBufferedReceipt("boss", meta.taskId, meta.receiptVersion)
		) {
			// Folded into a copy that has not left this process yet (an in-memory batcher, the replay queue, or a sink still in flight): returning `true` here
			// let the caller clear the marker early, so a crash before that copy's flush lost the notice for good. Nothing was delivered now → `false`; the copy
			// that finally goes out settles the marker at its own sink.
			return false;
		}
		// The versioned markers travel with the item: parking it in an in-memory batcher settles nothing, the `flushFollowUps` that really delivers it does.
		const rawItem: QueuedFollowUp = {
			text,
			...(meta.taskId ? { taskId: meta.taskId } : {}),
			...(meta.receiptVersion !== undefined ? { receiptVersion: meta.receiptVersion } : {}),
			...(meta.receiptsDone?.length ? { receiptsDone: meta.receiptsDone } : {}),
			...(meta.guard ? { guard: meta.guard } : {}),
			...(meta.mergedItems?.length ? { mergedItems: meta.mergedItems } : {}),
		};
		const incoming = this.filterLiveNotifications("boss", [rawItem]);
		if (incoming.live.length === 0) return true;
		const item = incoming.live[0]!;
		const mode: BossDelivery = this.host.config.bossDelivery === "auto"
			? (urgent ? "steer" : "queue")
			: this.host.config.bossDelivery;
		if (mode === "steer") {
			if (this.host.bossState === "running") {
				// While the boss is running the current turn, stash multi-way steers and inject them merged at the turn_end boundary,
				// so several steers do not each break into their own turn, without adding latency.
				this.host.steerBatcher.enqueue("boss", item);
				return false;
			}
			if (this.coalesceConfig().delayMs > 0) {
				// While boss is idle/waiting, coalesce back-to-back report/steer bursts inside a short micro-window so they wake boss in one merged message.
				this.host.steerBatcher.enqueue("boss", item);
				this.scheduleIdleCoalesce("boss", () => {
					if (this.host.bossState === "running" || this.host.closing || this.host.stopped) return;
					this.flushFollowUps("boss");
				});
				return false;
			}
			const existing = this.host.steerBatcher.flush("boss");
			const { live } = this.filterLiveNotifications("boss", [...(existing?.items ?? []), item]);
			if (live.length === 0) return true;
			const payload = this.mergeCleanFollowUpTexts(live);
			// This message configured as steer cannot be swallowed if it cannot be delivered: keep it buffered as a fallback and let the next flush go through queue.
			if (!this.deliverToBossWithCapacity(payload, "steer")) {
				// The injected block keeps the swapped-out items' attribution: refilling with the text alone left their markers unreachable forever.
				this.requeueBossPayload(stripCapacityFooter(payload), live);
				return false;
			}
			this.host.acknowledgePersistedBossBuffer(live);
			// The merged payload carried the swapped-out items' bodies too (their markers pointed at the copy inside this payload), so settling only `item`
			// left them pending and the next restart replayed an already delivered v1 body as a generic notice.
			this.markReceiptsDoneFor(live);
			return true;
		}
		if (this.host.bossState === "running") {
			// Only auto mode upgrades to steer once 5 are batched; an explicit `bossDelivery: "queue"` is held to queue and never force-interrupted.
			const outcome = this.host.followUpBatcher.enqueue(
				"boss",
				item,
				{ allowSteer: this.host.config.bossDelivery === "auto" },
			);
			if (outcome.action === "steer") {
				// After upgrading to steer at 5 items it also enters steerBatcher, merging with other steers of this turn and injecting once at turn_end.
				for (const entry of outcome.items) {
					this.host.steerBatcher.enqueue("boss", entry);
				}
			}
			return false;
		}
		if (this.coalesceConfig().delayMs > 0) {
			this.host.followUpBatcher.enqueue("boss", item, { allowSteer: false });
			this.scheduleIdleCoalesce("boss", () => {
				if (this.host.bossState === "running" || this.host.closing || this.host.stopped) return;
				this.flushFollowUps("boss");
			});
			return false;
		}
		const existingSteer = this.host.steerBatcher.flush("boss");
		const existingFollowUp = this.host.followUpBatcher.flush("boss");
		const { live } = this.filterLiveNotifications("boss", [
			...(existingSteer?.items ?? []),
			...(existingFollowUp?.items ?? []),
			item,
		]);
		if (live.length === 0) return true;
		const payload = this.mergeCleanFollowUpTexts(live);
		// What is refilled is the merged block, not `existing.items`: the boss side only consumes the body; splitting it would shuffle order and
		// lose this `text`'s own attribution. After refilling, the buffer holds only this one item, so the next `flush`
		// runs `mergeFollowUpTexts([{ text: payload }])`, which is the original text for a single element — no second `---` appears.
		if (!this.deliverToBossWithCapacity(payload, "queue")) {
			this.requeueBossPayload(stripCapacityFooter(payload), live);
			return false;
		}
		this.host.acknowledgePersistedBossBuffer(live);
		// The boss queue/file is durable: this text really left this process, so the markers it carried are settled here exactly once — including the
		// already parked copies merged into this payload, whose markers still pointed at that copy.
		this.markReceiptsDoneFor(live);
		return true;
	}


	// The delivery gate calls the single paused-ownership predicate on host (implemented in `src/workflow/runtime.ts`):
	// there must be no second copy of it — manager-side handover replay uses the same method.

	deliverSuperiorFollowUp(owner: string, item: QueuedFollowUp): void {
		if (owner === "boss") {
			// The boss copy carries the same versioned markers: dropping them here would announce the notice and leave the marker pending forever.
			this.deliverBossDirect(item.text, false, {
				...(item.taskId ? { taskId: item.taskId } : {}),
				...(item.receiptVersion !== undefined ? { receiptVersion: item.receiptVersion } : {}),
				...(item.receiptsDone?.length ? { receiptsDone: item.receiptsDone } : {}),
				...(item.guard ? { guard: item.guard } : {}),
				...(item.mergedItems?.length ? { mergedItems: item.mergedItems } : {}),
			});
			return;
		}
		const filtered = this.filterLiveNotifications(owner, [item]);
		if (filtered.live.length === 0) return;
		const liveItem = filtered.live[0]!;
		const recipient = this.host.reload().members[owner];
		const department = liveItem.department || recipient?.department;
		if (!recipient || this.host.stoppingMembers.has(owner) || this.host.pausedTarget(owner)) {
			this.handoverFollowUps(owner, [liveItem], department);
			return;
		}
		const ownerBarrier = this.host.waitBarriers.get(owner);
		if (ownerBarrier?.events && ownerBarrier.events.size > 0) {
			const eventType: WaitEventType | undefined =
				liveItem.guard?.category === "talk"
					? "talk"
					: liveItem.guard?.category === "progress"
						? "progress"
						: liveItem.guard?.category === "deliver"
							? "delivery"
							: liveItem.guard?.category === "blocker"
								? "blocker"
								: undefined;
			const intercepted = this.host.waitBarriers.intercept(owner, {
				taskId: liveItem.taskId,
				from: liveItem.from,
				department,
				text: liveItem.text,
				urgent: false,
				settlesTask: false,
				eventType,
				...(liveItem.receiptVersion !== undefined ? { receiptVersion: liveItem.receiptVersion } : {}),
				...(liveItem.guard ? { guard: liveItem.guard } : {}),
			});
			if (intercepted.action === "buffered") return;
			if (intercepted.action === "flush") {
				const filteredFlush = this.filterLiveBarrierReceipts(owner, intercepted.collected);
				if (intercepted.collected.length > 0 && filteredFlush.live.length === 0) return;
				const payload =
					filteredFlush.dropped.length === 0
						? intercepted.text
						: filteredFlush.live.length === 1
							? filteredFlush.live[0]!.text
							: filteredFlush.live.map((entry) => entry.text).join("\n\n---\n\n");
				const flushedDone = this.barrierReceiptsDone(filteredFlush.live);
				const flushedMerged =
					filteredFlush.live.length > 1
						? filteredFlush.live.map((entry) => ({
								text: entry.text,
								...(entry.taskId ? { taskId: entry.taskId } : {}),
								...(entry.receiptVersion !== undefined ? { receiptVersion: entry.receiptVersion } : {}),
								...(entry.guard ? { guard: entry.guard } : {}),
							}))
						: undefined;
				const singleGuard = filteredFlush.live.length === 1 ? filteredFlush.live[0]!.guard : undefined;
				this.deliverMemberDirect(owner, payload, {
					from: liveItem.from,
					taskId: liveItem.taskId,
					department,
					urgent: intercepted.urgent,
					...(flushedDone.length ? { receiptsDone: flushedDone } : {}),
					...(flushedMerged ? { mergedItems: flushedMerged } : singleGuard ? { guard: singleGuard } : {}),
				});
				return;
			}
		}
		const isRunning = this.host.tracker.get(owner)?.state === "running";
		if (isRunning) {
			const outcome = this.host.followUpBatcher.enqueue(owner, liveItem);
			if (outcome.action === "steer") {
				this.insertFollowUps(owner, outcome.items, "steer", department);
			}
			return;
		}
		if (this.idleCoalesceTimers.has(owner)) {
			// An idle steer wake-up burst is already coalescing for this manager; fold this follow-up into the same batch.
			this.host.followUpBatcher.enqueue(owner, liveItem, { allowSteer: false });
			return;
		}
		const existing = this.host.followUpBatcher.flush(owner);
		this.insertFollowUps(owner, [...(existing?.items ?? []), liveItem], "followUp", department);
	}

	flushSteers(owner: string): boolean {
		if (owner !== "boss") return false;
		this.cancelIdleCoalesce("boss");
		const flushed = this.host.steerBatcher.flush("boss");
		if (!flushed) return false;
		const { live } = this.filterLiveNotifications("boss", flushed.items);
		if (live.length === 0) return false;
		const payload = this.mergeCleanFollowUpTexts(live);
		if (!this.deliverToBossWithCapacity(payload, "steer")) {
			// The whole batch refills as ONE synthetic item — the historical contract the extension suite pins (five buffered messages come back as a single
			// merged follow-up, never five items that immediately re-trigger a steer). Attribution is kept by folding every item's task/version pair into
			// `receiptsDone` and per-item guards into `mergedItems`, so the next real flush can still evict stale items and settles only the live markers.
			this.refillBossBuffer(stripCapacityFooter(payload), live);
			return false;
		}
		this.host.acknowledgePersistedBossBuffer(live);
		// The steer batch really landed in the durable boss queue: the versioned markers of every item settle exactly at this point.
		this.markReceiptsDoneFor(live);
		return true;
	}

	flushFollowUps(owner: string): boolean {
		this.cancelIdleCoalesce(owner);
		if (owner === "boss") {
			// The boss side has three sources: the replay queue brought back by reload (first), steer buffered past turn_end (middle), and the regular follow-up buffer (last).
			// All three must merge into **one** delivery: the merge contract of the regular queue (`\n\n---\n\n` joining, single delivery)
			// holds for replay and fallback steer items too; splitting into several deliveries turns one merge into a message flood.
			const replayed = this.host.takeReplayedBoss();
			const steers = this.host.steerBatcher.flush("boss");
			const flushed = this.host.followUpBatcher.flush("boss");
			if (replayed.length === 0 && !steers && !flushed) return false;
			const liveReplayed = this.filterLiveNotifications("boss", replayed).live;
			const liveSteers = this.filterLiveNotifications("boss", steers?.items ?? []).live;
			const liveFlushed = this.filterLiveNotifications("boss", flushed?.items ?? []).live;
			const deliveredItems = [...liveReplayed, ...liveSteers, ...liveFlushed];
			if (deliveredItems.length === 0) return false;
			const payload = this.mergeCleanFollowUpTexts(deliveredItems);
			const delivery: BossDelivery = liveSteers.length > 0 ? "steer" : "queue";
			// Only an explicit `false` from `deliverToBoss` means the front end is unreachable: all surviving sources must then be refilled in order,
			// otherwise dequeued items are lost for good (the old implementation always returning true was exactly this pitfall).
			if (!this.deliverToBossWithCapacity(payload, delivery)) {
				this.host.restoreReplayedBoss(liveReplayed);
				for (const entry of liveSteers) this.host.steerBatcher.enqueue("boss", entry);
				// On refill the auto-steer threshold must be disabled, otherwise with bossDelivery="queue" the 5th refill after >=5 items would drop the first 5 for good.
				for (const entry of liveFlushed) this.host.followUpBatcher.enqueue("boss", entry, { allowSteer: false });
				return false;
			}
			this.host.acknowledgePersistedBossBuffer(deliveredItems);
			// The whole batch really left: settle the markers it carried (a member receipt that had been merged into it, for instance).
			this.markReceiptsDoneFor(deliveredItems);
			return true;
		}
		const flushed = this.host.followUpBatcher.flush(owner);
		if (!flushed) return false;
		const { live } = this.filterLiveNotifications(owner, flushed.items);
		if (live.length === 0) return false;
		const recipient = this.host.reload().members[owner];
		const department = recipient?.department ?? live[0]?.department;
		if (!recipient || this.host.stoppingMembers.has(owner) || this.host.pausedTarget(owner)) {
			this.handoverFollowUps(owner, live, department);
			return false;
		}
		this.insertFollowUps(owner, live, "followUp", department);
		return true;
	}

	/**
	 * Route a message to the boss; returns whether it really left this process (false = only parked in an in-memory batcher, or the front end refused it).
	 * Callers settle durable receipt markers on `true` only.
	 */
	announceToBoss(
		text: string,
		urgent = false,
		opts: {
			taskId?: string;
			settlesTask?: boolean;
			deferrable?: boolean;
			receiptVersion?: number;
			guard?: NotificationGuard;
			eventType?: WaitEventType;
		} = {},
	): boolean {
		const barriers = this.host.waitBarriers;
		// The marker must travel on every route: handing the text to a bare `deliverBossDirect` dropped taskId/receiptVersion, so a same-version replay after this
		// notice had been parked looked unknown and enqueued a second identical copy (exactly the real-RPC path the barrier-batched tests missed).
		const meta: ReceiptMeta = {
			...(opts.taskId ? { taskId: opts.taskId } : {}),
			...(opts.receiptVersion !== undefined ? { receiptVersion: opts.receiptVersion } : {}),
			...(opts.guard ? { guard: opts.guard } : {}),
		};
		const bossBarrier = barriers.get("boss");
		const hasEventFilter = Boolean(bossBarrier?.events && bossBarrier.events.size > 0);
		// No barrier, or classic mode="all" without an event filter and neither urgent nor settling → keep existing delivery semantics.
		if (!bossBarrier || (!hasEventFilter && !urgent && !opts.settlesTask && !opts.deferrable)) {
			return this.deliverBossDirect(text, urgent, meta);
		}
		const receipt: BufferedReceipt = { from: "steward", text, urgent };
		if (opts.taskId) receipt.taskId = opts.taskId;
		if (opts.settlesTask !== undefined) receipt.settlesTask = opts.settlesTask;
		if (opts.deferrable !== undefined) receipt.deferrable = opts.deferrable;
		if (opts.receiptVersion !== undefined) receipt.receiptVersion = opts.receiptVersion;
		if (opts.guard) receipt.guard = opts.guard;
		if (opts.eventType) receipt.eventType = opts.eventType;
		const outcome = barriers.intercept("boss", receipt);
		if (outcome.action === "flush") {
			return this.deliverBarrierBatch(outcome.collected, outcome.text, outcome.urgent, meta, true);
		}
		if (outcome.action === "buffered") return false;
		return this.deliverBossDirect(text, urgent, meta);
	}

	/**
	 * True when `taskId` is waiting on dependencies owned by `owner` and can still auto-activate without human/superior
	 * intervention (every unmet edge is `delivered` on a live in-flight upstream or transitively auto-runnable upstream).
	 */
	private isAutoRunnableDependentTask(owner: string, taskId: string, visited = new Set<string>()): boolean {
		if (visited.has(taskId)) return false;
		visited.add(taskId);
		const rec = this.host.assignedTasks.get(taskId);
		if (!rec || !rec.waitingDependency || rec.dependencyBlock) return false;
		const owned = owner === "boss" ? rec.assigner === "boss" || rec.assigner === "user" : rec.assigner === owner;
		if (!owned || !rec.dependsOn?.length) return false;
		let hasActiveUpstream = false;
		for (const dep of rec.dependsOn) {
			const up = this.host.assignedTasks.get(dep.taskId);
			if (!up) continue;
			if (up.state === "pending_review" && up.reportedDone === true && dep.condition === "delivered") {
				continue;
			}
			// `accepted` / `merged` gates require superior action, so waiting solely on them cannot self-progress.
			if (dep.condition !== "delivered") return false;
			if (this.host.pending.has(dep.taskId) || this.isAutoRunnableDependentTask(owner, dep.taskId, visited)) {
				hasActiveUpstream = true;
				continue;
			}
			return false;
		}
		return hasActiveUpstream;
	}

	/**
	 * True when `taskId` is currently making automated progress inside the post-delivery acceptance pipeline
	 * (`verifying` checks, `waiting_reviewer`, or `reviewing` via an auto-dispatched reviewer).
	 */
	private isTaskInAcceptancePipeline(owner: string, taskId: string): boolean {
		const rec = this.host.assignedTasks.get(taskId);
		if (!rec || rec.state !== "pending_review" || !rec.acceptanceState) return false;
		if (rec.deliverableVersion && rec.acceptanceState.forVersion !== rec.deliverableVersion) return false;
		const stage = rec.acceptanceState.stage;
		if (stage !== "verifying" && stage !== "waiting_reviewer" && stage !== "reviewing") return false;
		return owner === "boss" ? rec.assigner === "boss" || rec.assigner === "user" : rec.assigner === owner;
	}

	/**
	 * Check whether the boss has anything in flight worth waiting for (in-flight tasks, running `bg_task`s, running/waiting members, pending hire approvals, or a talk sent in this turn).
	 * Forbids wait when nothing matching is pending, avoiding an empty timer and useless wake-up loops.
	 */
	checkBossWait(
		request: Pick<WaitRequest, "tasks" | "bgTasks" | "events" | "mode">,
		awaitingReply = false,
	): { allowed: true } | { allowed: false; reason: string } {
		if (this.host.isPaused) {
			return {
				allowed: false,
				reason: "The team is paused; no need to wait. Call resume (or /steward resume) to continue work.",
			};
		}
		this.host.reloadAssignedTasks();
		const requestedTasks = request.tasks?.map((id) => id.trim()).filter(Boolean);
		const requestedBgTasks = request.bgTasks?.map((id) => id.trim()).filter(Boolean);
		const requestedEvents = request.events?.filter(Boolean);
		const ownRunningBgIds = new Set(this.host.runningBgTaskIdsOf("boss"));

		const hasOwnActiveTask = Boolean(
			requestedTasks?.some(
				(id) =>
					waitBarrierOwnedBy("boss", this.host.pending.get(id)) ||
					this.isAutoRunnableDependentTask("boss", id) ||
					this.isTaskInAcceptancePipeline("boss", id),
			),
		);
		const hasOwnRunningBg = Boolean(requestedBgTasks?.some((id) => ownRunningBgIds.has(id)));
		if (requestedTasks?.length || requestedBgTasks?.length) {
			// Same rule as armWaitBarrier: only in-flight targets owned by the caller count, otherwise someone else's in-flight tasks would be released first
			// and then pruned by arm into skipped, while the receipt claims "all finished" — contrary to fact and inviting duplicate assignment.
			if (!hasOwnActiveTask && !hasOwnRunningBg) {
				const waitingOnManualDep = requestedTasks?.find((id) => this.host.assignedTasks.get(id)?.waitingDependency === true);
				if (waitingOnManualDep) {
					const rec = this.host.assignedTasks.get(waitingOnManualDep)!;
					const depText = rec.dependencyBlock
						? `blocked (${rec.dependencyBlock.reason})`
						: `waiting on ${formatDependencySummary(rec.dependsOn ?? [])}`;
					return {
						allowed: false,
						reason: `Task ${waitingOnManualDep} is ${depText} and cannot activate until its upstream task(s) are accepted/merged. Handle the upstream task first instead of waiting.`,
					};
				}
				const stillInFlight = Boolean(requestedTasks?.some((id) => this.host.pending.has(id)));
				if (stillInFlight) {
					return {
						allowed: false,
						reason:
							"The given task is still in flight but was not dispatched by you, so it is outside your wait scope; no need to wait. Wait for tasks you dispatched, or end this turn.",
					};
				}
				if (requestedBgTasks?.length && !requestedTasks?.length) {
					return {
						allowed: false,
						reason:
							'The given background task(s) are no longer running; no need to wait. Check bg_task({ action: "status" }), keep going, or end this turn.',
					};
				}
				return {
					allowed: false,
					reason: "The given tasks have all ended or are not in flight; no need to wait. Accept/settle them, keep going, or end this turn.",
				};
			}
		}

		const hasRunningBg = ownRunningBgIds.size > 0;
		const hasActiveMember = this.host.tracker.all().some((s) => s.state === "running" || s.state === "waiting");
		const hasPendingApproval = Boolean(this.host.pendingApproval());
		const hasActiveAcceptance = this.host.hasActiveAcceptanceForOwner("boss");
		const hasMemberActivity = this.host.pending.size > 0 || awaitingReply || hasActiveMember || hasActiveAcceptance;

		if (requestedEvents?.length) {
			const hasLiveSource = requestedEvents.some((ev) => {
				switch (ev) {
					case "delivery":
					case "progress":
					case "blocker":
						return requestedTasks?.length ? hasOwnActiveTask : hasMemberActivity;
					case "bg_complete":
					case "bg_failed":
						return requestedBgTasks?.length ? hasOwnRunningBg : hasRunningBg;
					case "talk":
						return awaitingReply || hasMemberActivity;
					case "approval":
						return hasPendingApproval;
				}
			});
			if (!hasLiveSource) {
				return {
					allowed: false,
					reason: `None of the requested wait events (${requestedEvents.join(", ")}) have an active source in flight; no need to wait. Check current state, start work, or end this turn.`,
				};
			}
			return { allowed: true };
		}

		if (requestedTasks?.length || requestedBgTasks?.length) return { allowed: true };
		if (this.host.pending.size > 0 || awaitingReply || hasRunningBg || hasActiveMember || hasPendingApproval || hasActiveAcceptance) {
			return { allowed: true };
		}

		this.host.reloadAssignedTasks();
		const pendingReview = [...this.host.assignedTasks.values()]
			.filter((rec) => rec.state === "pending_review")
			.map((rec) => rec.taskId);
		if (pendingReview.length > 0) {
			return {
				allowed: false,
				reason: `No member task is in flight or running, so there is nothing to wait for (${pendingReview.length} task(s) await acceptance: ${pendingReview.join(", ")}). Accept/settle them, keep going, or end this turn.`,
			};
		}
		return {
			allowed: false,
			reason: "No dispatched in-flight task, running background task, or pending approval exists, so there is nothing to wait for. To wait for user input, just reply and end this turn.",
		};
	}

	armWaitBarrier(
		owner: string,
		request: Pick<WaitRequest, "tasks" | "bgTasks" | "events" | "mode">,
	): { armed: boolean; skipped?: boolean; tracking: string[] } {
		const mode = resolveWaitMode(request);
		const requestedTasks = request.tasks?.map((id) => id.trim()).filter(Boolean);
		const requestedBgTasks = request.bgTasks?.map((id) => id.trim()).filter(Boolean);
		const requestedEvents = request.events?.filter(Boolean);
		const hasEventFilter = Boolean(requestedEvents && requestedEvents.length > 0);
		if (mode !== "all") {
			if (!hasEventFilter) return { armed: false, tracking: [] };
			const entry = this.host.waitBarriers.arm(owner, [], { mode: "any", events: requestedEvents });
			return { armed: Boolean(entry), tracking: [] };
		}
		// Explicit targets and the no-targets fallback use the same ownership rule: only aggregate in-flight member tasks and running bg_tasks owned by the caller.
		const ownedByOwner = (id: string) =>
			waitBarrierOwnedBy(owner, this.host.pending.get(id)) ||
			this.isAutoRunnableDependentTask(owner, id) ||
			this.isTaskInAcceptancePipeline(owner, id);
		const ownBgIds = new Set(this.host.runningBgTaskIdsOf(owner));
		const hasExplicitTargets = Boolean(requestedTasks?.length || requestedBgTasks?.length);
		const acceptanceOnlyTaskIds: string[] = [];
		if (!hasExplicitTargets) {
			for (const rec of this.host.assignedTasks.values()) {
				const st = rec.acceptanceState;
				if (!st || rec.state !== "pending_review") continue;
				if (rec.deliverableVersion && st.forVersion !== rec.deliverableVersion) continue;
				if (st.stage !== "verifying" && st.stage !== "waiting_reviewer") continue;
				if (owner === "boss" ? rec.assigner === "boss" || rec.assigner === "user" : rec.assigner === owner) {
					acceptanceOnlyTaskIds.push(rec.taskId);
				}
			}
		}
		const activeTaskIds = hasExplicitTargets
			? (requestedTasks ?? []).filter(ownedByOwner)
			: [...new Set([...[...this.host.pending.keys()].filter(ownedByOwner), ...acceptanceOnlyTaskIds])];
		const activeBgIds = hasExplicitTargets
			? (requestedBgTasks ?? []).filter((id) => ownBgIds.has(id))
			: [...ownBgIds];
		const combinedIds = [...activeTaskIds, ...activeBgIds];
		if (combinedIds.length === 0) return { armed: false, skipped: true, tracking: [] };
		const entry = this.host.waitBarriers.arm(owner, combinedIds, {
			mode: "all",
			...(hasEventFilter ? { events: requestedEvents } : {}),
		});
		// A re-arm over targets whose receipts are all already collected owes nothing more: release it here through the shared path instead of parking the
		// batch until the one-hour timeout (the replay path cannot retire a target that is no longer listed).
		if (entry && entry.remaining.size === 0 && entry.collected.length > 0) {
			const released = this.host.waitBarriers.release(owner, "completed");
			if (released?.text) {
				this.deliverBarrierRelease({ owner, text: released.text, collected: released.collected }, released.collected[0]?.taskId ?? "");
			}
			return { armed: false, tracking: [] };
		}
		return { armed: Boolean(entry), tracking: entry?.targets ?? [] };
	}

	releaseWaitBarrier(
		owner: string,
		reason: "timeout" | "interrupted" = "interrupted",
		deliver = true,
	): { hadBarrier: boolean; delivered: boolean; parked: boolean; remaining: string[] } {
		const released = this.host.waitBarriers.release(owner, reason);
		if (!released) return { hadBarrier: false, delivered: false, parked: false, remaining: [] };
		this.host.reloadAssignedTasks();
		const ledgerReadable = this.host.taskStore.readFault === undefined;
		const ownRunningBg = new Set(this.host.runningBgTaskIdsOf(owner));
		const liveRemaining = ledgerReadable
			? released.remaining.filter((id) => {
					if (ownRunningBg.has(id)) return true;
					const rec = this.host.assignedTasks.get(id);
					if (rec) {
						if (this.isTaskInAcceptancePipeline(owner, id)) return true;
						return (rec.state === "active" || rec.state === "queued") && rec.reportedDone !== true;
					}
					return this.host.pending.has(id);
				})
			: released.remaining;
		const filtered = this.filterLiveBarrierReceipts(owner, released.collected);
		if (deliver && filtered.live.length > 0) {
			let payload =
				filtered.dropped.length === 0 && liveRemaining.length === released.remaining.length && released.text
					? released.text
					: formatBarrierBatch(filtered.live, { reason, total: released.total, remaining: liveRemaining });
			if (reason === "timeout" && liveRemaining.length > 0) {
				const progress = this.formatActiveProgress(owner, new Set(liveRemaining));
				if (progress) payload = `${payload}\n\n[IN-FLIGHT PROGRESS]\n${progress}`;
			}
			// Route the released aggregate exactly like a barrier release does: the collected receipts keep their versioned markers until each real sink
			// settles them, so a manager parking the batch in memory still owes the notice after a crash.
			const routed = this.deliverBarrierRelease(
				{ owner, text: payload, collected: filtered.live },
				filtered.live[0]?.taskId ?? "",
			);
			// `delivered` must mirror the real route: a refused or unroutable release still owes its markers, so reporting `true` here let the caller
			// stop treating the batch as outstanding while the notice had never left. `parked` is the other half of that truth: the copy is owned by an
			// in-memory sink (a batcher that flushes on the next idle, or a merge refill), so a caller must not follow a park with its own fallback wake —
			// that wake and the later parked flush would wake the same reader twice for one closeout.
			return {
				hadBarrier: true,
				delivered: routed === "delivered",
				parked: routed === "parked",
				remaining: liveRemaining,
			};
		}
		return { hadBarrier: true, delivered: false, parked: false, remaining: liveRemaining };
	}

	formatActiveProgress(owner = "boss", onlyTaskIds?: ReadonlySet<string>): string {
		this.host.reloadAssignedTasks();
		const ledgerReadable = this.host.taskStore.readFault === undefined;
		const now = Date.now();
		const lines: string[] = [];
		for (const [taskId, task] of this.host.pending) {
			if (onlyTaskIds && !onlyTaskIds.has(taskId)) continue;
			const belongs = owner === "boss" ? !task.assigner || task.assigner === "boss" : task.assigner === owner;
			if (!belongs) continue;
			const rec = this.host.assignedTasks.get(taskId);
			if (ledgerReadable && (!rec || rec.state === "pending_review" || rec.reportedDone === true)) continue;
			const status = this.host.tracker.get(task.target);
			const who = `${this.host.codenameOf(task.target)}(${task.target})`;
			const state = status?.state ?? "queued";
			const elapsed = formatDuration(Math.max(0, now - (task.started?.at ?? task.acceptedAt)));
			const planPart = (() => {
				if (!rec?.plan || rec.plan.steps.length === 0) return "";
				const counts = planCounts(rec.plan);
				const age = formatDuration(Math.max(0, now - rec.plan.updatedAt));
				return ` · plan ${counts.done}/${counts.total}${counts.current ? ` ("${counts.current}")` : ""} (updated ${age} ago)`;
			})();
			const tool = status?.currentToolName ? ` · tool ${status.currentToolName}` : "";
			const preview = clipText((status?.preview?.text ?? status?.lastText ?? "").replace(/\s+/g, " ").trim(), 60, "");
			const tail = preview ? ` · latest: ${preview}` : "";
			lines.push(`- ${who} · ${taskId} · ${state} · elapsed ${elapsed}${planPart}${tool}${tail}`);
		}
		for (const bg of this.host.runningBgTasksOf(owner)) {
			if (onlyTaskIds && !onlyTaskIds.has(bg.id)) continue;
			const elapsed = formatDuration(Math.max(0, now - bg.startedAt));
			const label = bg.label ? ` (${bg.label})` : "";
			const cmd = clipText(bg.command.replace(/\s+/g, " ").trim(), 60, "…");
			const tainted = bg.tainted ? " · tainted by merge" : "";
			lines.push(`- bg_task ${bg.id}${label} · running · elapsed ${elapsed}${tainted} · cmd: ${cmd}`);
		}
		return lines.join("\n");
	}

	handoverWaitBarrier(owner: string, department: string | undefined, options?: { silent?: boolean }): void {
		this.cancelIdleCoalesce(owner);
		const released = this.host.waitBarriers.release(owner, "interrupted");
		const storedBarrierReceipts: QueuedFollowUp[] = [];
		if (released?.collected.length) {
			for (const item of released.collected) {
				const stored = this.persistHandoverItem(owner, item.department ?? department, item, options);
				if (stored) {
					storedBarrierReceipts.push({
						text: item.text,
						...(item.taskId ? { taskId: item.taskId } : {}),
						...(item.receiptVersion !== undefined ? { receiptVersion: item.receiptVersion } : {}),
					});
				} else {
					// The release already dropped the barrier, so a failed book write would lose the notice outright: re-enter it into the regular buffer so the
					// next drain owns it again (and the orderly-stop parking below can persist it if the book stays unwritable).
					this.host.followUpBatcher.enqueue(
						owner,
						{
							kind: "receipt",
							from: item.from ?? "?",
							text: item.text,
							...(item.taskId ? { taskId: item.taskId } : {}),
							...(item.receiptVersion !== undefined ? { receiptVersion: item.receiptVersion } : {}),
							...(item.guard ? { guard: item.guard } : {}),
						},
						{ allowSteer: false },
					);
				}
			}
		}
		const steers = this.host.steerBatcher.take(owner);
		const followUps = this.host.followUpBatcher.take(owner);
		const parkedStored: QueuedFollowUp[] = [];
		// A failed write keeps the marker AND the item: the receipt is pushed back into its own buffer so the next drain/restart still owns it.
		for (const item of steers) {
			if (this.persistHandoverItem(owner, item.department ?? department, item, options)) parkedStored.push(item);
			else this.host.steerBatcher.enqueue(owner, item);
		}
		for (const item of followUps) {
			if (this.persistHandoverItem(owner, item.department ?? department, item, options)) parkedStored.push(item);
			else this.host.followUpBatcher.enqueue(owner, item, { allowSteer: false });
		}
		// The handover book is durable, so only the receipts whose item really landed there count as routed: a marker left set would make the next replay
		// recover a second copy, while a write failure (or a fallback to boss) must keep it for the next recovery attempt.
		this.markReceiptsDoneFor([...parkedStored, ...storedBarrierReceipts]);
	}

	/** Persist one buffered/barrier receipt into the durable handover book; returns whether the write really landed. */
	private persistHandoverItem(
		owner: string,
		department: string | undefined,
		item: {
			kind?: "receipt" | "report";
			from?: string;
			taskId?: string;
			text: string;
			receiptVersion?: number;
			receiptsDone?: readonly { taskId: string; version: number }[];
			guard?: NotificationGuard;
		},
		options?: { silent?: boolean },
	): boolean {
		const entry = {
			kind: item.kind ?? "receipt",
			from: item.from ?? "?",
			to: owner,
			taskId: item.taskId,
			text: item.text,
			...(item.receiptVersion !== undefined ? { receiptVersion: item.receiptVersion } : {}),
			...(item.receiptsDone?.length ? { receiptsDone: [...item.receiptsDone] } : {}),
			...(item.guard ? { guard: item.guard } : {}),
		};
		// During shutdown `queueHandover` is a no-op by design; the buffer is already drained, so write straight to the book without waking anyone.
		if (this.host.closing || this.host.stopped) {
			if (!department) return false;
			try {
				pushHandover(this.host.paths, department, entry);
				return true;
			} catch (error) {
				this.host.onWarning(`failed to save unsent receipt for ${owner}: ${String(error)}`);
				return false;
			}
		}
		return this.host.queueHandover(department, entry, options);
	}

	/**
	 * Deliver the aggregated text of a released barrier (settle/timeout/stop settle) and settle the versioned markers of every receipt it carried,
	 * but only once the text really left this process (boss: handed to the durable boss queue; member: inserted or written to the durable handover book).
	 */
	/** Delivery verdict for a released barrier entry; `unroutable` keeps the merged receipts' markers set for the next recovery. */
	deliverBarrierRelease(
		entry: { owner: string; text: string | undefined; collected: readonly BufferedReceipt[] },
		taskId: string,
	): ReceiptDelivery {
		if (!entry.text) return "unroutable";
		const filtered = this.filterLiveBarrierReceipts(entry.owner, entry.collected);
		if (entry.collected.length > 0 && filtered.live.length === 0) return "delivered";
		const activeCollected = filtered.live;
		const effectiveText =
			filtered.dropped.length === 0
				? entry.text
				: activeCollected.length === 1
					? activeCollected[0]!.text
					: activeCollected.map((item) => item.text).join("\n\n---\n\n");
		const receipts = this.barrierReceiptsDone(activeCollected);
		const mergedParts: QueuedFollowUp[] | undefined =
			activeCollected.length > 1
				? activeCollected.map((item) => ({
						text: item.text,
						...(item.taskId ? { taskId: item.taskId } : {}),
						...(item.receiptVersion !== undefined ? { receiptVersion: item.receiptVersion } : {}),
						...(item.guard ? { guard: item.guard } : {}),
					}))
				: undefined;
		const singleGuard = activeCollected.length === 1 ? activeCollected[0]!.guard : undefined;
		// The merged text stands for every surviving receipt in the batch: route it through the normal receipt path carrying their versioned markers, so each
		// real sink (boss queue/file, manager insert, durable handover book) settles them and an in-memory park keeps them for the next recovery.
		return this.routeReceipt(entry.owner, effectiveText, {
			from: "steward",
			taskId: activeCollected[0]?.taskId ?? taskId,
			department: this.host.team.members[entry.owner]?.department,
			...(receipts.length > 0 ? { receiptsDone: receipts } : {}),
			...(mergedParts ? { mergedItems: mergedParts } : singleGuard ? { guard: singleGuard } : {}),
		});
	}

	/** Persist every member-side barrier's buffered receipts into the durable handover book before the runtime gate closes (boss has its own replay channel). */
	preserveWaitBarriers(): void {
		for (const owner of this.host.waitBarriers.owners()) {
			if (owner === "boss") continue;
			this.handoverWaitBarrier(owner, this.host.team.members[owner]?.department, { silent: true });
		}
	}

	/** After dispatch a lost acknowledgement can mean the session already accepted the message. Never replay blindly. */
	private noteUndelivered(what: string, route: string, taskId?: string): void {
		this.host.onWarning(
			`${what} not confirmed delivered to ${route}${taskId ? ` (task ${taskId})` : ""}: insert threw (it may have landed or not been delivered); not written to the handover book a second time.`,
		);
	}

	notifyStuck(status: MemberStatus): void {
		if (this.host.closing || this.host.stopped || this.host.stoppingMembers.has(status.name)) return;
		const member = this.host.reload().members[status.name];
		if (!member) return;
		const task = status.taskId ? this.host.pending.get(status.taskId) : undefined;
		const route = task ? (task.assigner ?? "boss") : upOf(this.host.team, member);
		const taskLabel = status.taskId ? ` (task ${status.taskId})` : "";
		const text = `Member ${member.codename} may be stuck${taskLabel}: ${status.note ?? "no progress for a long time"}. Check whether the task is still running.`;
		if (route === "boss") this.host.planState.pushStall(text);
		this.host.reloadAssignedTasks();
		const liveRec = status.taskId ? this.host.assignedTasks.get(status.taskId) : undefined;
		// Only attach a ledger-backed staleness guard when the task is tracked by the ledger or pending queue
		// (synthetic tracker-only stalls with no ledger row must not self-evict on entry).
		const stallGuard: NotificationGuard | undefined =
			status.taskId && (liveRec || task)
				? {
						category: "stall",
						taskId: status.taskId,
						...(liveRec?.stateRevision !== undefined ? { taskRevision: liveRec.stateRevision } : {}),
						...(liveRec?.deliverableVersion !== undefined ? { deliverableVersion: liveRec.deliverableVersion } : {}),
						...(liveRec ? { reworkCount: liveRec.reworkCount ?? 0 } : {}),
						emittedAt: Date.now(),
					}
				: undefined;
		// Deliver (or write to the handover book) before emitting: the manager's presence/deliverability is a dependency of this delivery, so the check must happen
		// before announcing "receipt out". An ambiguous delivery failure only warns to prevent duplicate handover.
		const delivered = this.routeReceipt(route, messageFrom("steward", text), {
			from: "steward",
			taskId: status.taskId,
			department: task?.assignerDepartment,
			generation: task?.assignerGeneration,
			urgent: true,
			settlesTask: false,
			eventType: "blocker",
			...(stallGuard ? { guard: stallGuard } : {}),
		});
		const routeNote =
			delivered === "handover"
				? ` (${route} is temporarily not deliverable; the receipt was saved to the handover book)`
				: delivered === "unroutable"
					? " (the receipt has no route and was not written to the handover book)"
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
	): ReceiptDelivery {
		return this.routeReceipt(route, text, meta);
	}

	/**
	 * Where the receipt actually went: `delivered`=handed to the session or buffered, `handover`=recipient unreachable, written to the department handover book,
	 * `unroutable`=not even the handover book could be written (warning only). Callers emit afterwards so the receipt text never claims "out" falsely.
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
			...(meta.deferrable === undefined ? {} : { deferrable: meta.deferrable }),
			...(meta.eventType ? { eventType: meta.eventType } : {}),
			// The buffered copy carries its own version: only that lets a released batch settle the right marker and makes a duplicate collection idempotent.
			...(meta.receiptVersion === undefined ? {} : { receiptVersion: meta.receiptVersion }),
			...(meta.guard ? { guard: meta.guard } : {}),
		});
		// A barrier-buffered text only lives in memory here: it is not a routing yet, so a versioned marker stays set until a real routing point settles it.
		if (intercepted.action === "buffered") return "delivered";
		const isUrgent = intercepted.action === "flush" ? intercepted.urgent : urgent;
		if (route === "boss") {
			// A flushed batch carries every collected receipt's marker and could contain a copy that is already parked elsewhere: the shared helper keeps both
			// facts straight (a real routing settles the batch markers; parked duplicates stay with their own copy).
			if (intercepted.action === "flush") {
				// A released batch whose trigger copy stayed parked did not really route that marker: reporting a plain `delivered` there would let the caller
				// treat the notice as out before the parked copy ever flushed, so the trigger's own sink acknowledgement decides.
				return this.deliverBarrierBatch(intercepted.collected, intercepted.text, isUrgent, meta, false) ? "delivered" : "parked";
			}
			// `deliverBossDirect` reports whether the payload really left this process; a copy parked in a batcher or refilled after a capacity refusal is
			// still owed (its marker stays set), so it must not be reported as delivered either — `parked` says "in memory, not routed yet".
			return this.deliverBossDirect(text, isUrgent, meta) ? "delivered" : "parked";
		}
		if (intercepted.action === "flush") {
			const filtered = this.filterLiveBarrierReceipts(route, intercepted.collected);
			if (intercepted.collected.length > 0 && filtered.live.length === 0) return "delivered";
			const payload =
				filtered.dropped.length === 0
					? intercepted.text
					: filtered.live.length === 1
						? filtered.live[0]!.text
						: filtered.live.map((entry) => entry.text).join("\n\n---\n\n");
			const flushedDone = this.barrierReceiptsDone(filtered.live);
			const mergedParts: QueuedFollowUp[] | undefined =
				filtered.live.length > 1
					? filtered.live.map((entry) => ({
							text: entry.text,
							...(entry.taskId ? { taskId: entry.taskId } : {}),
							...(entry.receiptVersion !== undefined ? { receiptVersion: entry.receiptVersion } : {}),
							...(entry.guard ? { guard: entry.guard } : {}),
						}))
					: undefined;
			const singleGuard = filtered.live.length === 1 ? filtered.live[0]!.guard : undefined;
			const routedMeta: ReceiptMeta = {
				...meta,
				...(flushedDone.length ? { receiptsDone: flushedDone } : {}),
				...(mergedParts ? { mergedItems: mergedParts, guard: undefined } : singleGuard ? { guard: singleGuard } : {}),
			};
			return this.deliverMemberDirect(route, payload, { ...routedMeta, urgent: isUrgent });
		}
		return this.deliverMemberDirect(route, text, { ...meta, urgent: isUrgent });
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
				this.host.onWarning(`handover book unreadable; original file kept: ${(error as Error).message}`);
			}
		}
		// Only when this delivery really is a "department assignment receipt" (the task's assigner === route and it belongs to that department)
		// and the original assigning manager no longer heads that department (whether demoted to a non-manager or transferred via dept lead to head another department)
		// is it redirected to the department's current manager or the handover book; direct messages to ordinary present/paused members are never affected.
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
		const rawItem = {
			kind: "receipt" as const,
			from: meta.from ?? "?",
			to: effectiveRoute || route,
			taskId: meta.taskId,
			text,
			...(meta.receiptVersion !== undefined ? { receiptVersion: meta.receiptVersion } : {}),
			...(meta.receiptsDone?.length ? { receiptsDone: meta.receiptsDone } : {}),
			...(meta.guard ? { guard: meta.guard } : {}),
			...(meta.mergedItems?.length ? { mergedItems: meta.mergedItems } : {}),
		};
		const filtered = this.filterLiveNotifications(effectiveRoute || route, [rawItem]);
		if (filtered.live.length === 0) return "delivered";
		const liveItem = filtered.live[0]!;
		const item = {
			...rawItem,
			text: liveItem.text,
			...(liveItem.receiptsDone ? { receiptsDone: liveItem.receiptsDone } : {}),
			...(liveItem.mergedItems ? { mergedItems: liveItem.mergedItems } : {}),
		};
		// A replayed receipt must not be parked twice: an identical copy already sitting in the manager's in-memory batch goes out once at the real flush,
		// and queueing the replay too would put the very same text into that insert. The marker stays set until that flush settles it by version.
		if (
			meta.taskId &&
			meta.receiptVersion !== undefined &&
			this.hasBufferedReceipt(effectiveRoute || route, meta.taskId, meta.receiptVersion)
		) {
			return "delivered";
		}
		if (
			recipient &&
			!this.host.stoppingMembers.has(effectiveRoute) &&
			!this.host.pausedTarget(effectiveRoute) &&
			(effectiveRoute !== route || meta.generation === undefined || recipient.generation === meta.generation)
		) {
			if (recipient.role === "manager") {
				if (meta.urgent === true) {
					const isRunning = this.host.tracker.get(effectiveRoute)?.state === "running";
					if (!isRunning && this.coalesceConfig().delayMs > 0) {
						this.host.steerBatcher.enqueue(effectiveRoute, {
							text: item.text,
							kind: "receipt",
							from: meta.from,
							taskId: meta.taskId,
							department,
							receiptVersion: meta.receiptVersion,
							...(item.receiptsDone?.length ? { receiptsDone: item.receiptsDone } : {}),
							...(item.guard ? { guard: item.guard } : {}),
							...(item.mergedItems?.length ? { mergedItems: item.mergedItems } : {}),
						});
						this.scheduleIdleCoalesce(effectiveRoute, () => this.flushManagerIdleSteers(effectiveRoute));
						return "delivered";
					}
					const existing = this.host.followUpBatcher.flush(effectiveRoute);
					this.insertFollowUps(effectiveRoute, [...(existing?.items ?? []), item], "steer", department ?? recipient.department);
					return "delivered";
				}
				this.deliverSuperiorFollowUp(effectiveRoute, item);
				return "delivered";
			}
			const settleInFlight = this.trackInFlight(effectiveRoute, [item]);
			void this.host.pool
				.insert(effectiveRoute, item.text, undefined, meta.urgent === true ? "steer" : "followUp")
				.then(
					() => {
						settleInFlight();
						this.markReceiptsDoneFor([item]);
					},
					() => {
						settleInFlight();
						this.noteUndelivered("receipt", effectiveRoute, meta.taskId);
					},
				);
			return "delivered";
		}
		// Only a handover item that really landed in the durable book counts as routed (its versioned markers are settled here, not before).
		const { mergedItems: _ignoredMerged, ...handoverItem } = item;
		if (this.host.queueHandover(department, handoverItem)) this.markReceiptsDoneFor([item]);
		return department ? "handover" : "unroutable";
	}

	deliverDeliverable(sender: Member, event: DeliverEvent): DeliverOutcome {
		const safeFields = normalizeDeliverableFields(event.fields);
		const safeBody = renderDeliverableBody(safeFields);
		const sink: { value?: DeliverOutcome } = {};
		this.deliverReport(
			sender,
			{
				kind: "report",
				generation: event.generation,
				text: safeBody,
				escalate: false,
				reportKind: "done",
				taskId: event.taskId,
			},
			{
				fields: safeFields,
				body: safeBody,
				...(event.expectedVersion !== undefined ? { expectedVersion: event.expectedVersion } : {}),
			},
			sink,
		);
		return (
			sink.value ?? {
				ok: false,
				text: `Deliverable for task ${event.taskId} was not recorded (the ledger row is unreadable or gone); nothing was persisted — re-check the task and call deliver again.`,
			}
		);
	}

	/**
	 * A member directory that resolves outside `members/` must degrade, never abort a delivery: fall back to the
	 * team-level file and record the reason as a warning.
	 */
	private safeReportPath(taskId: string, owner: string, generation: number, recordedSessionFile?: string): string {
		try {
			return reportFile(this.host.paths, taskId, owner, generation, recordedSessionFile);
		} catch (error) {
			if (!(error instanceof MemberPathEscapeError)) throw error;
			this.host.onWarning(
				`member "${owner}" directory resolves outside the members root; task ${taskId} report fell back to the team-level path`,
			);
			return reportFile(this.host.paths, taskId);
		}
	}

	/** The deliverable directory, or `undefined` when the member directory escapes `members/` (caller warns). */
	private safeMemberDeliverablesDir(owner: string, taskId: string, generation: number, recordedSessionFile?: string): string | undefined {
		try {
			return memberDeliverablesDir(this.host.paths, owner, generation, recordedSessionFile);
		} catch (error) {
			if (!(error instanceof MemberPathEscapeError)) throw error;
			this.host.onWarning(
				`member "${owner}" directory resolves outside the members root; task ${taskId} deliverable fell back to the team-level report`,
			);
			return undefined;
		}
	}

	deliverReport(
		sender: Member,
		event: ReportEvent,
		deliverable?: { fields: DeliverableFields; body: string; expectedVersion?: number },
		outcome?: { value?: DeliverOutcome },
	): void {
		const isProgress = event.reportKind === "progress";
		const isDone = event.reportKind === "done";
		const from = sender.codename;
		const dept = sender.department;
		const parentDept = dept ? parentOf(this.host.team, dept) : undefined;

		const roleCanAlwaysEscalate = sender.role === "reviewer";
		const workerCriticalEscalate =
			event.escalate &&
			(sender.role === "worker" || sender.role === "explorer") &&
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

		// `urgent` only decides "steer-interrupt the boss turn when no barrier is present", reusing the existing rule (failure/blocked/completion all steer);
		// stage progress is never urgent — even an escalated progress does not interrupt a wait-all barrier.
		// Whether a completion receipt enters the barrier buffer is decided separately by `settlesTask` / `deferrable`, independently:
		// an escalated done gets `deferrable: isDone && !escalate` = false and lands in the urgent branch, steering immediately even if unclaimed.
		const urgent = !isProgress;

		// Pre-reload snapshot: only if this task was originally assigned to the sender may this routing be reused as a fallback once the row is gone from disk.
		const priorLinkedTask = event.taskId ? this.host.assignedTasks.get(event.taskId) : undefined;
		this.host.reloadAssignedTasks();
		const linkedTask = event.taskId ? this.host.assignedTasks.get(event.taskId) : undefined;
		const taskMatchesSender = Boolean(linkedTask && linkedTask.target === sender.name);
		// Stale fallback: the row is gone from disk && the snapshot really belonged to the sender (same target).
		const staleOwnedTask = isDone && event.taskId && !linkedTask && priorLinkedTask?.target === sender.name ? priorLinkedTask : undefined;
		const routeTask = linkedTask ?? staleOwnedTask;
		// The routing snapshot obtained when the in-lock registration succeeded: routing/settlement after registration only trusts it,
		// never the pre-reload snapshot nor a re-read of shared memory. Non-empty means "registered / settled".
		let registeredRecord: {
			assigner: string;
			assignerDepartment?: string;
			deliverableVersion?: number;
			deliverablePath?: string;
			stateRevision?: number;
			reworkCount?: number;
			reviewOf?: string;
			reviewVerdictStatus?: ReviewVerdictStatus;
			acceptance?: TaskAcceptanceSpec;
		} | undefined;
		// Why not registered: the ledger was not persisted (busy|read|write|callback) or the callback wrote nothing (no-op).
		let unregisteredReason: string | undefined;
		const isExplorerDone = isDone && sender.role === "explorer";
		const senderGen = sender.generation ?? 1;
		let deliverableWriteError: string | undefined;
		let writtenDeliverablePath: string | undefined;
		let attemptedDeliverableVersion: number | undefined;
		let replayedDeliverableVersion: number | undefined;
		let replayedDeliverablePath: string | undefined;
		let replayedAssigner: string | undefined;
		let replayedReceiptPending = false;
		let replayedReceiptPendingVersion: number | undefined;
		// Fail-closed refusal: set when the deliverable must NOT be recorded at all (stale generation, orphan/stale version, persistence failure).
		let deliverableRefusal: { text: string; version?: number } | undefined;
		let cachedDeliverDiff: DeliverWorktreeDiffResult | undefined;
		let standaloneAutoClosedTask = false;
		let standaloneAutoCloseAssigner = "boss";
		// done + taskId always goes through registration: if that row was closed/reassigned on disk it must still reach the callback to be caught (no-op);
		// "I cannot see this row locally" must not skip registration and send the receipt out as already accepted.
		if (isDone && event.taskId) {
			const doneTaskId = event.taskId;
			const preIsolatedWt = !isExplorerDone ? this.host.worktreeOf(doneTaskId) : undefined;
			const hasPreIsolatedWt = Boolean(preIsolatedWt && !isDepartmentWorktree(preIsolatedWt));
			// Best-effort git diff + net stat computed strictly outside `withStateLock`, reused for both the receipt preview and cached ledger stat.
			const preDeliverDiff = hasPreIsolatedWt ? formatDeliverWorktreeDiffDetailed(preIsolatedWt!) : undefined;
			cachedDeliverDiff = preDeliverDiff;
			const preDeliverCachedVerify = (() => {
				try {
					const store = readTaskVerification(this.host.paths, doneTaskId);
					if (store.entries.length === 0) return undefined;
					return store.entries.every((e) => e.ok);
				} catch {
					return undefined;
				}
			})();
			let closedAutoSnapshot: {
				assigner: string;
				assignerLabel: string;
				assignerDepartment?: string;
				title?: string;
				parentTaskId?: string;
				rootTaskId?: string;
				reviewOf?: string;
				followUpOf?: string;
				findingRef?: string;
				reviewVerdict?: ReviewVerdictStatus;
				firstCheckPassed?: boolean;
				text: string;
				reportPath?: string;
				deliverableVersion?: number;
				deliverablePath?: string;
				reworkCount: number;
				briefFiles?: string[];
				touchedFiles?: string[];
				plan?: TaskPlanSnapshot;
				createdAt: number;
				startedAt?: number;
			} | undefined;
			const mutation = this.host.mutateAssignedTasks((tasks, markDirty): DoneRegistration => {
				const rec = tasks.get(doneTaskId);
				// no-op (row gone from disk / target mismatch): nothing was written, so it must never count as "registered".
				if (!rec || rec.target !== sender.name) return { registered: false };
				// A rehired name is a different person: the new generation must not bind or overwrite the predecessor's pending_review row
				// (the earlier deliverable stays where it is, and the superior keeps the ability to accept it by task id).
				if (rec.generation !== undefined && rec.generation !== senderGen) {
					deliverableRefusal = {
						text: `Refused: task ${doneTaskId} belongs to generation ${rec.generation} of ${sender.name}, not your generation ${senderGen}; a rehired generation may not deliver or bind its predecessor's task. Your superior can still accept that earlier deliverable by task id.`,
					};
					return { registered: false };
				}
				deliverableWriteError = undefined;
				writtenDeliverablePath = undefined;
				attemptedDeliverableVersion = undefined;
				const fallbackReportPath = this.safeReportPath(
					doneTaskId,
					sender.name,
					senderGen,
					sender.sessionFile,
				);
				// Order is authoritative version -> persist the file -> move the ledger pointer. A refusal in the first two steps records nothing at all
				// (no ledger change, no receipt to the superior), and only then is the member told "Delivered vN".
				let committed: { version: number; path: string; digest: string; fileHash: string } | undefined;
				if (deliverable) {
					if (this.host.closing) {
						deliverableRefusal = {
							text: `Refused: the host is shutting down, so the deliverable for task ${doneTaskId} was not persisted; nothing was recorded.`,
						};
						return { registered: false };
					}
					// The whole version allocation -> persist -> pointer move runs under one guard: a blocked/rootless deliverables directory is a
					// persistence failure exactly like EACCES on the file itself (fallback receipt, no version claimed), not a lost delivery.
					try {
						const delDir = this.safeMemberDeliverablesDir(sender.name, doneTaskId, senderGen, sender.sessionFile);
						if (!delDir) {
							// A member directory that resolves outside the members root is never a write target: fail exactly like a persistence failure
							// (fallback receipt, no version claimed) so the body still reaches the superior.
							throw new Error(`member "${sender.name}" directory resolves outside the members root`);
						}
						const existingVersions = listDeliverableVersions(delDir, doneTaskId);
						// Every entry occupies its version (allocation), but only a real file can be the previous deliverable (baseline): a directory or
						// a dangling symlink squatting on `v2` must not be cited as "supersedes v2" in the document.
						const lastEntryOnDisk = existingVersions.at(-1);
						const lastFileOnDisk = existingVersions.filter((entry) => entry.isFile).at(-1);
						const prevVersion = Math.max(rec.deliverableVersion ?? 0, lastEntryOnDisk?.version ?? 0);
						const delVersion = prevVersion + 1;
						attemptedDeliverableVersion = delVersion;
						// Durable idempotency: the ledger already committed a deliverable with the same content digest and the member's `expectedVersion` sits
						// at or behind that version — the signature of a retry made from a stale `[TASKS]` view after an "outcome unknown" cancellation. Replay the
						// committed version: no file, no ledger write, no second receipt. A rework or a deliberate next submission changes the body or fields
						// (or carries the next `expectedVersion`), so it never matches here.
						const digest = deliverableDigest(deliverable.fields, deliverable.body);
						const committedVersion = rec.deliverableVersion ?? 0;
						const expected = deliverable.expectedVersion;
						// A committed version is only replayable while its file still *is* the committed deliverable: `statSync` follow a link, so a symlink
						// pointing at any regular file (inside or outside the member's directory) and a same-named file whose content was replaced both
						// looked "intact" and answered "Delivered vN" for a deliverable nobody could read back. Verification therefore uses `lstat`
						// (regular file, no link), resolves the directory (an escaping link is rejected) and reads the embedded content digest.
						const pointerCheck: DeliverableFileCheck = rec.deliverablePath
							? verifyDeliverableFile(rec.deliverablePath, { membersRoot: this.host.paths.members, taskId: doneTaskId, version: committedVersion })
							: { ok: false, reason: "has no recorded path" };
						// A legacy row with no recorded content digest is never replayed from the file's own Digest line: that line is self-asserted and survives a body
						// rewrite, so only a ledger-recorded digest can prove the retry is the committed submission.
						const committedDigest = rec.deliverableDigest;
						// The retry of an already-committed submission is recognized by content, not by `expectedVersion`: at-or-behind the committed
						// version *and* the same digest, or (for a client that sends no `expectedVersion` at all) simply the same digest.
						const retryShaped = expected === undefined || expected <= committedVersion;
						// The pointer must also still *carry* the committed content: a file replaced in place (same name, different bytes) has to be
						// refused, because "Delivered vN" would point the superior at content nobody submitted.
						const pointerTampered =
							rec.deliverableDigest !== undefined &&
							pointerCheck.ok &&
							(pointerCheck.fileHash !== rec.deliverableFileHash ||
								(pointerCheck.digest !== undefined && pointerCheck.digest !== rec.deliverableDigest));
						if (committedVersion >= 1 && committedDigest !== undefined && committedDigest === digest) {
							if (pointerTampered) {
								deliverableRefusal = {
									text: `Refused: the ledger records v${committedVersion} as committed for task ${doneTaskId}, but its file ${relative(this.host.paths.projectRoot, rec.deliverablePath ?? "")} no longer carries the committed content (the file's digest differs from the recorded one), so this retry cannot be verified as an already-committed submission; nothing was recorded — call get_task to refresh the task, then deliver again so the version is persisted.`,
								};
								return { registered: false };
							}
							if (!pointerCheck.ok) {
								deliverableRefusal = {
									text: `Refused: the ledger records v${committedVersion} as committed for task ${doneTaskId} but its file ${rec.deliverablePath ? relative(this.host.paths.projectRoot, rec.deliverablePath) : "(no recorded path)"} ${pointerCheck.ok ? "" : pointerCheck.reason}, so this retry cannot be verified as an already-committed submission; nothing was recorded — call get_task to refresh the task, then deliver again so the version is persisted.`,
								};
								return { registered: false };
							}
							replayedDeliverableVersion = committedVersion;
							replayedDeliverablePath = rec.deliverablePath;
							replayedAssigner = rec.assigner;
							// The superior may never have been notified: the process can exit between the ledger commit and the receipt. The replay is the
							// only remaining delivery chance; the marker is only cleared *after* the recovered receipt really went out.
							replayedReceiptPending = rec.deliverableReceiptPending === true;
							replayedReceiptPendingVersion = committedVersion;
							attemptedDeliverableVersion = undefined;
							return {
								registered: true,
								replayed: true,
								record: {
									assigner: rec.assigner,
									assignerDepartment: rec.assignerDepartment,
									deliverableVersion: committedVersion,
									...(rec.deliverablePath ? { deliverablePath: rec.deliverablePath } : {}),
									...(rec.stateRevision !== undefined ? { stateRevision: rec.stateRevision } : {}),
									reworkCount: rec.reworkCount ?? 0,
								},
							};
						}
						// A retry from a stale view is unverifiable whenever its body cannot be shown to be the committed one: the pointer file is gone
						// or replaced, or the ledger row predates content digests and its file carries none. Such a retry is refused instead of silently
						// allocating a duplicate version; a submission with `expectedVersion` at the *next* version stays a legitimate new round.
						if (committedVersion >= 1 && retryShaped) {
							const why = pointerCheck.ok
								? rec.deliverableDigest === undefined
									? "that ledger row carries no content digest, so this retry cannot be verified as the same submission"
									: "this body differs from the committed version and your expectedVersion is not past it, so the submission looks like a stale retry of another version"
								: `its file ${pointerCheck.reason}, so this retry cannot be verified as an already-committed submission`;
							deliverableRefusal = {
								text: `Refused: task ${doneTaskId} already has v${committedVersion} committed, but ${why}; nothing was recorded — call get_task to see the committed version, then deliver again deliberately (expectedVersion v${committedVersion + 1} requests the next version).`,
							};
							return { registered: false };
						}
						// Enforce declared `writeScope` against the isolated worktree's real modified/untracked files before allocating/writing the deliverable:
						// catches out-of-scope edits made through bash (`sed -i`, `cp`, redirects) fail-closed so the member can revert them or ask the superior to expand `writeScope`.
						if (rec.brief?.writeScope?.length && preDeliverDiff?.touchedFiles?.length) {
							const outOfScope = findOutOfScopePaths(preDeliverDiff.touchedFiles, rec.brief.writeScope);
							if (outOfScope.length > 0) {
								const previewFiles =
									outOfScope.length <= 8
										? outOfScope.join(", ")
										: `${outOfScope.slice(0, 8).join(", ")} (+${outOfScope.length - 8} more)`;
								const formattedScope = rec.brief.writeScope.map(formatWriteScopeEntry).filter(Boolean);
								const previewScope =
									formattedScope.length <= 6
										? formattedScope.join(", ")
										: `${formattedScope.slice(0, 6).join(", ")} (+${formattedScope.length - 6} more)`;
								deliverableRefusal = {
									text: `Refused: task ${doneTaskId} restricts repository edits to writeScope (${previewScope}), but your isolated worktree modified file(s) outside writeScope: ${previewFiles}. Revert those out-of-scope edits before calling deliver, or call report({ kind: "blocker", ... }) to ask your superior to expand writeScope via update_task.`,
								};
								return { registered: false };
							}
						}
						// The member's `expectedVersion` can be stale (a sibling front end bumped the version, a crash orphaned a file on disk, or `[TASKS]`
						// was built from an older ledger): the rework/renumber rules are decided by the **authoritative** version, not by the member's copy.
						// A rework submission is decided by the **commit history** (or an already-reported `pending_review` row), never by the allocated number:
						// a leftover file from an interrupted attempt can push a first-ever submission to v2, which must not be mistaken for a second round that owes a `reworkResponse`,
						// while a task already reported done into `pending_review` must not be overwritten without an explicit `reworkResponse`.
						const recheck = validateDeliverable(deliverable.fields, {
							version: delVersion,
							requireReworkResponse:
								committedVersion >= 1 ||
								(rec.reworkCount ?? 0) > 0 ||
								(rec.state === "pending_review" && rec.reportedDone === true),
						});
						if (!recheck.ok) {
							const staleExpected = deliverable.expectedVersion !== undefined && deliverable.expectedVersion !== delVersion;
							const versionNote = staleExpected
								? committedVersion >= 1
									? `; your expectedVersion v${deliverable.expectedVersion} was stale, the authoritative version is v${delVersion}`
									: `; v${delVersion - 1} on disk is already occupied (a leftover file from an earlier attempt or another writer) while the ledger records no committed deliverable, so the next free version is v${delVersion} and this is still a first submission`
								: "";
							deliverableRefusal = {
								text: `Refused: ${recheck.error} Nothing was recorded (the ledger still points at v${committedVersion}${lastEntryOnDisk ? `, the newest entry on disk is v${lastEntryOnDisk.version}` : ""}${versionNote}), so call deliver again with the corrected fields.`,
								version: delVersion,
							};
							return { registered: false };
						}
						const delPath = memberDeliverableFile(this.host.paths, sender.name, doneTaskId, delVersion, senderGen, sender.sessionFile);
						const hasLedgerPrev =
							rec.deliverableVersion !== undefined && rec.deliverableVersion >= 1 && Boolean(rec.deliverablePath && existsSync(rec.deliverablePath));
						const previousVersion = hasLedgerPrev ? rec.deliverableVersion : lastFileOnDisk?.version;
						const previousPath = hasLedgerPrev ? rec.deliverablePath : lastFileOnDisk?.file;
						const wt = this.host.worktreeOf(doneTaskId);
						// Pure computation before write: if deliverable persistence fails or is refused below, `rec.plan` stays untouched.
						const deliveredPlan = autoCompleteFinalPlanStep(rec.plan);
						const planMd = renderPlanMarkdownSection(deliveredPlan);
						const doc = renderDeliverableDocument(deliverable.fields, {
							taskId: doneTaskId,
							title: rec.title,
							version: delVersion,
							...(previousVersion !== undefined ? { previousVersion } : {}),
							...(previousPath ? { previousPath: relative(this.host.paths.projectRoot, previousPath) } : {}),
							authorName: sender.name,
							authorCodename: sender.codename,
							authorRole: sender.role,
							...(wt?.branch || rec.worktreeBranch ? { worktreeBranch: wt?.branch ?? rec.worktreeBranch } : {}),
							...(wt?.path ? { worktreePath: wt.path } : {}),
							...(planMd ? { planMarkdown: planMd } : {}),
							digest,
						});
						// Exclusive create: an existing orphan at this version or a concurrent writer's file is never overwritten, and only a file this run
						// really created is recorded as rollback-ownable (`writtenDeliverablePath`).
						writeDeliverableAtomic(delPath, doc, { exclusive: true });
						writtenDeliverablePath = delPath;
						const writtenHash = deliverableFileHash(delPath);
						// The ledger's whole-file hash is the trust anchor for crash recovery; a write that cannot produce it must not claim a committed version.
						if (!writtenHash) throw new Error(`deliverable v${delVersion} was written but could not be hashed for the ledger`);
						committed = { version: delVersion, path: delPath, digest, fileHash: writtenHash };
					} catch (err) {
						// EEXIST only means "another writer owns this version" when an actual regular file sits at the version path; a blocked parent
						// directory (a plain file where the deliverables folder should be) or a directory occupying the version path is a plain persistence
						// failure, not a foreign deliverable.
						let foreignVersionFile = false;
						try {
							const blockedVersionPath = memberDeliverableFile(this.host.paths, sender.name, doneTaskId, attemptedDeliverableVersion ?? 0, senderGen, sender.sessionFile);
							foreignVersionFile = existsSync(blockedVersionPath) && statSync(blockedVersionPath).isFile();
						} catch {
							// An escaping member directory cannot own a foreign file either: fall through to the plain persistence failure.
						}
						if ((err as NodeJS.ErrnoException)?.code === "EEXIST" && foreignVersionFile) {
							// Not our file: another writer (or a pre-existing orphan) owns this version. Never overwrite, never delete it —
							// fail closed and let the member refresh the authoritative version.
							deliverableWriteError = undefined;
							deliverableRefusal = {
								text: `Refused: v${attemptedDeliverableVersion ?? 0} for task ${doneTaskId} already exists on disk (a pre-existing orphan or another writer won this version) and an existing deliverable is never overwritten; nothing was recorded — call get_task again to refresh the authoritative version, then deliver.`,
								...(attemptedDeliverableVersion !== undefined ? { version: attemptedDeliverableVersion } : {}),
							};
							return { registered: false };
						}
						// A persistence failure keeps the pre-existing fallback contract: the body still goes out as a plain receipt (nothing is lost), but the
						// ledger keeps its clean pointers and the member is told **no version was recorded** (never a fake "Delivered vN").
						deliverableWriteError = (err as Error).message;
					}
				}
				rec.lastReportText = redactCommandSecrets(event.text);
				rec.reportedDone = true;
				if (preDeliverDiff?.stat) rec.deliverableDiffStat = preDeliverDiff.stat;
				else delete rec.deliverableDiffStat;
				if (preDeliverDiff?.touchedFiles?.length) rec.deliverableTouchedFiles = preDeliverDiff.touchedFiles.slice(0, 200);
				else delete rec.deliverableTouchedFiles;
				const verifySummary = deliverable ? compactOneLineSummary(deliverable.fields.verification, 60) : undefined;
				if (verifySummary) rec.deliverableVerifySummary = verifySummary;
				else delete rec.deliverableVerifySummary;
				delete rec.lastBlockerText;
				delete rec.lastBlockerAt;
				if (!rec.reviewOf) {
					delete rec.reviewVerdict;
				}
				if (
					rec.firstCheckPassed === undefined &&
					!rec.acceptance?.checks?.length &&
					(committed?.version ?? rec.deliverableVersion ?? 1) === 1 &&
					preDeliverCachedVerify !== undefined
				) {
					rec.firstCheckPassed = preDeliverCachedVerify;
				}
				if (deliverable) {
					if (committed) {
						rec.deliverableVersion = committed.version;
						rec.deliverablePath = committed.path;
						rec.reportPath = committed.path;
						rec.deliverableDigest = committed.digest;
						rec.deliverableFileHash = committed.fileHash || undefined;
						// Durable "not routed yet" marker: only cleared once the superior's receipt really went out, so an interrupted process can still
						// recover the notification when the identical submission is replayed.
						rec.deliverableReceiptPending = true;
					} else if (!deliverableWriteError) {
						deliverableRefusal = { text: `Refused: the deliverable for task ${doneTaskId} was not committed; nothing was recorded.` };
						return { registered: false };
					} else if (!rec.reportPath || rec.reportPath === rec.deliverablePath) {
						// Write failure: keep the earlier version pointer intact and never invent a new one.
						rec.reportPath = fallbackReportPath;
					}
				} else if (!rec.reportPath || rec.reportPath === rec.deliverablePath) {
					rec.reportPath = fallbackReportPath;
				}
				// Commit the conservative final-step auto-close (`done === total - 1`) only once delivery registration itself is committing.
				const committedPlan = autoCompleteFinalPlanStep(rec.plan);
				if (committedPlan && committedPlan !== rec.plan) {
					rec.plan = committedPlan;
					stampPlanEpoch(rec);
				}
				let linkedReviewVerdict: ReviewVerdictStatus | undefined;
				if (rec.reviewOf) {
					const verdictSource = deliverable?.fields.summary ?? event.text;
					linkedReviewVerdict = parseReviewVerdict(verdictSource);
					const verdictSummary = compactOneLineSummary(verdictSource, 90);
					const subjectRec = tasks.get(rec.reviewOf);
					if (subjectRec) {
						const reviewedVer = rec.reviewOfVersion ?? 0;
						const currentSubjectVer = subjectRec.deliverableVersion ?? 0;
						if (reviewedVer === 0 || currentSubjectVer <= reviewedVer) {
							const verdictReportPath = committed?.path
								? relative(this.host.paths.projectRoot, committed.path)
								: rec.reportPath
									? relative(this.host.paths.projectRoot, rec.reportPath)
									: undefined;
							subjectRec.reviewVerdict = {
								status: linkedReviewVerdict,
								reviewer: sender.name,
								reviewerLabel: from,
								reviewerGeneration: senderGen,
								reviewTaskId: doneTaskId,
								...(currentSubjectVer >= 1
									? { forVersion: currentSubjectVer }
									: reviewedVer >= 1
										? { forVersion: reviewedVer }
										: {}),
								...(verdictSummary ? { summary: verdictSummary } : {}),
								...(verdictReportPath ? { reportPath: verdictReportPath } : {}),
								at: Date.now(),
							};
							subjectRec.reviewFinishedAt = subjectRec.reviewVerdict.at;
							bumpTaskStateRevision(subjectRec);
						}
					}
				}
				const standaloneAutoClose = (isExplorerDone || Boolean(rec.reviewOf)) && !this.host.pending.has(doneTaskId);
				if (standaloneAutoClose) {
					closedAutoSnapshot = {
						assigner: rec.assigner,
						assignerLabel: rec.assignerLabel,
						assignerDepartment: rec.assignerDepartment,
						title: rec.title,
						parentTaskId: rec.parentTaskId,
						rootTaskId: rec.rootTaskId,
						...(rec.reviewOf ? { reviewOf: rec.reviewOf } : {}),
						...(rec.followUpOf ? { followUpOf: rec.followUpOf } : {}),
						...(rec.findingRef ? { findingRef: rec.findingRef } : {}),
						...(linkedReviewVerdict
							? { reviewVerdict: linkedReviewVerdict }
							: sender.role === "reviewer"
								? { reviewVerdict: parseReviewVerdict(deliverable?.fields.summary ?? event.text) }
								: {}),
						...(rec.firstCheckPassed !== undefined ? { firstCheckPassed: rec.firstCheckPassed } : {}),
						text: rec.text,
						reportPath: rec.reportPath,
						deliverableVersion: rec.deliverableVersion,
						deliverablePath: rec.deliverablePath,
						reworkCount: rec.reworkCount ?? 0,
						...(rec.brief?.files?.length ? { briefFiles: rec.brief.files } : {}),
						...(rec.deliverableTouchedFiles?.length ? { touchedFiles: rec.deliverableTouchedFiles } : {}),
						...(rec.plan ? { plan: rec.plan } : {}),
						createdAt: rec.createdAt,
						...(rec.startedAt !== undefined ? { startedAt: rec.startedAt } : rec.run?.started?.at !== undefined ? { startedAt: rec.run.started.at } : {}),
					};
					standaloneAutoClosedTask = true;
					standaloneAutoCloseAssigner = rec.assigner;
					tasks.delete(doneTaskId);
				} else {
					rec.state = "pending_review";
					rec.deliveredAt = Date.now();
					bumpTaskStateRevision(rec);
				}
				markDirty();
				// Pass the in-lock snapshot: another front end may have changed assigner/reassigned the task inside the lock, so the pre-reload `routeTask` cannot be reused.
				return {
					registered: true,
					record: {
						assigner: rec.assigner,
						assignerDepartment: rec.assignerDepartment,
						...(committed !== undefined ? { deliverableVersion: committed.version } : {}),
						...(committed !== undefined ? { deliverablePath: committed.path } : {}),
						...(rec.stateRevision !== undefined ? { stateRevision: rec.stateRevision } : {}),
						reworkCount: rec.reworkCount ?? 0,
						...(rec.reviewOf ? { reviewOf: rec.reviewOf } : {}),
						...(rec.followUpOf ? { followUpOf: rec.followUpOf } : {}),
						...(rec.findingRef ? { findingRef: rec.findingRef } : {}),
						...(linkedReviewVerdict ? { reviewVerdictStatus: linkedReviewVerdict } : {}),
						...(rec.acceptance ? { acceptance: rec.acceptance } : {}),
					},
				};
			}, {
				afterWrite: (res) => {
					if (!res.registered || this.host.closing) return;
					if (!closedAutoSnapshot) return;
					const now = Date.now();
					const hasAutoDeliverable = Boolean(
						closedAutoSnapshot.deliverablePath &&
						closedAutoSnapshot.reportPath === closedAutoSnapshot.deliverablePath &&
						existsSync(closedAutoSnapshot.deliverablePath),
					);
					const reportPath = hasAutoDeliverable
						? closedAutoSnapshot.deliverablePath!
						: (closedAutoSnapshot.reportPath ??
							this.safeReportPath(doneTaskId, sender.name, senderGen, sender.sessionFile));
					if (!hasAutoDeliverable) {
						const reportBody = renderReport({
							taskId: doneTaskId,
							member: sender.name,
							task: closedAutoSnapshot.text,
							reply: event.text,
							delivery: event.text,
							startedAt: closedAutoSnapshot.createdAt,
							finishedAt: now,
							sessionFile:
								this.host.pool.sessionOf(sender.name) ??
								sessionFile(this.host.paths, sender.name, senderGen, sender.sessionFile),
							selfEdits: this.host.planState.selfEditCount,
							planMarkdown: renderPlanMarkdownSection(closedAutoSnapshot.plan),
							outcome: { status: "done", text: event.text },
						});
						try {
							mkdirSync(dirname(reportPath), { recursive: true });
							const tmp = `${reportPath}.${process.pid}.tmp`;
							writeFileSync(tmp, reportBody, "utf8");
							renameSync(tmp, reportPath);
						} catch {
							// Report file write failure must not block archiving or delivery.
						}
					}
					try {
						appendTaskHistory(this.host.paths, {
							version: 1,
							taskId: doneTaskId,
							assigner: closedAutoSnapshot.assigner,
							assignerLabel: closedAutoSnapshot.assignerLabel,
							target: sender.name,
							targetLabel: from,
							targetGeneration: senderGen,
							department: sender.department ?? closedAutoSnapshot.assignerDepartment ?? "",
							...(closedAutoSnapshot.title ? { title: closedAutoSnapshot.title } : {}),
							...(closedAutoSnapshot.parentTaskId ? { parentTaskId: closedAutoSnapshot.parentTaskId } : {}),
							...(closedAutoSnapshot.rootTaskId ? { rootTaskId: closedAutoSnapshot.rootTaskId } : {}),
							...(closedAutoSnapshot.reviewOf ? { reviewOf: closedAutoSnapshot.reviewOf } : {}),
							...(closedAutoSnapshot.followUpOf ? { followUpOf: closedAutoSnapshot.followUpOf } : {}),
							...(closedAutoSnapshot.findingRef ? { findingRef: closedAutoSnapshot.findingRef } : {}),
							text: closedAutoSnapshot.text,
							outcome: "done",
							createdAt: closedAutoSnapshot.createdAt,
							...(closedAutoSnapshot.startedAt !== undefined ? { startedAt: closedAutoSnapshot.startedAt } : {}),
							deliveredAt: now,
							acceptedAt: now,
							finishedAt: now,
							durationMs: Math.max(0, now - closedAutoSnapshot.createdAt),
							closedBy: sender.name,
							closedByLabel: from,
							reportPath,
							...(closedAutoSnapshot.deliverableVersion !== undefined
								? { deliverableVersion: closedAutoSnapshot.deliverableVersion }
								: {}),
							...(closedAutoSnapshot.deliverablePath
								? { deliverablePath: closedAutoSnapshot.deliverablePath }
								: {}),
							reworkCount: closedAutoSnapshot.reworkCount,
							...(closedAutoSnapshot.touchedFiles?.length ? { touchedFiles: closedAutoSnapshot.touchedFiles } : {}),
							...(closedAutoSnapshot.plan ? { plan: closedAutoSnapshot.plan } : {}),
							summary: summarizeReceipt(event.text, undefined, doneTaskId, basename(reportPath)),
						});
					} catch {
						// Best-effort history append.
					}
					try {
						let metricDuration = 0;
						let metricTokens = 0;
						try {
							for (const row of readTaskMetrics(this.host.paths)) {
								if (row.taskId !== doneTaskId || row.member !== sender.name) continue;
								if (row.durationMs > 0) metricDuration += row.durationMs;
								if (row.usage.total > 0) metricTokens += row.usage.total;
							}
						} catch {
							// Best-effort metrics lookup.
						}
						const fallbackDur = Math.max(0, now - (closedAutoSnapshot.startedAt ?? closedAutoSnapshot.createdAt));
						const durationMs = metricDuration > 0 ? metricDuration : fallbackDur > 0 ? fallbackDur : undefined;
						recordMemberTaskCompletion(profileStorageOf(this.host.paths), {
							taskId: doneTaskId,
							target: sender.name,
							generation: senderGen,
							role: sender.role,
							title: closedAutoSnapshot.title,
							text: closedAutoSnapshot.text,
							finishedAt: now,
							reworkCount: closedAutoSnapshot.reworkCount,
							touchedFiles: closedAutoSnapshot.touchedFiles,
							fallbackPaths: closedAutoSnapshot.briefFiles,
							...(durationMs !== undefined ? { durationMs } : {}),
							...(metricTokens > 0 ? { tokens: metricTokens } : {}),
							...(closedAutoSnapshot.firstCheckPassed !== undefined ? { firstCheckPassed: closedAutoSnapshot.firstCheckPassed } : {}),
							...(closedAutoSnapshot.reviewOf || sender.role === "reviewer" ? { isReview: true } : {}),
							...(closedAutoSnapshot.reviewVerdict ? { reviewVerdict: closedAutoSnapshot.reviewVerdict } : {}),
						});
					} catch {
						// Best-effort profile update.
					}
				},
			});
			if (mutation.applied && !this.host.closing) {
				this.host.reconcileDependentTasks(doneTaskId);
			}
			if (mutation.applied && standaloneAutoClosedTask && !this.host.closing) {
				void this.host
					.releaseTemporaryAfterTask(sender.name, { actor: standaloneAutoCloseAssigner, triggeredByTaskId: doneTaskId })
					.catch(() => {});
			}
			if (!mutation.applied && writtenDeliverablePath) {
				try {
					rmSync(writtenDeliverablePath, { force: true });
				} catch {
					// Best-effort rollback of unreferenced deliverable file when ledger commit failed.
				}
			}
			if (deliverableWriteError) {
				this.host.onWarning(
					`deliverable file for task ${doneTaskId} could not be persisted (${deliverableWriteError}); kept ledger pointers clean and delivered content inline in receipt.`,
				);
			}
			if (replayedDeliverableVersion !== undefined) {
				// The committed deliverable already reached the superior: nothing was rewritten, so no second receipt may be sent.
				if (outcome && !outcome.value) {
					const replayBodyChars = deliverable?.body.length ?? 0;
					outcome.value = {
						ok: true,
						version: replayedDeliverableVersion,
						bodyChars: replayBodyChars,
						inline: replayBodyChars <= DELIVERABLE_INLINE_MAX_CHARS,
						renumbered: deliverable?.expectedVersion !== undefined && deliverable.expectedVersion !== replayedDeliverableVersion,
						replayed: true,
						...(deliverable?.expectedVersion !== undefined ? { expectedVersion: deliverable.expectedVersion } : {}),
					};
				}
				if (replayedReceiptPending) {
					// The ledger says the version is committed, but the superior's receipt was never routed (the process exited between the commit and
					// the notification). This replay is the only remaining delivery chance: send the receipt once and only then clear the marker, so a
					// crash during this send still leaves one recovery notice behind.
					const version = replayedDeliverableVersion;
					const displayPath = replayedDeliverablePath ? relative(this.host.paths.projectRoot, replayedDeliverablePath) : undefined;
					const recoveredBody =
						deliverable && displayPath
							? formatDeliverableReceiptBody({ fields: deliverable.fields, body: deliverable.body, version, displayPath }).text
							: event.text;
					const replayedWt = event.taskId ? this.host.worktreeOf(event.taskId) : undefined;
					const replayedHasIsolatedWt = Boolean(replayedWt && !isDepartmentWorktree(replayedWt));
					const recoveredHint = event.taskId
						? replayedHasIsolatedWt
							? `\n[next] finish_task({ taskId: "${event.taskId}", merge: true }) | rework_task`
							: `\n[next] finish_task({ taskId: "${event.taskId}" }) | rework_task`
						: "";
					const recoveredText = `[deliver v${version} from ${from}]${event.taskId ? ` (task ${event.taskId})` : ""} (submitted for acceptance · receipt recovered after an interrupted session; the deliverable was already committed and nothing was rewritten)\n${recoveredBody}${recoveredHint}`;
					const recoveredRoute = replayedAssigner === "boss" || !dept ? "boss" : replayedAssigner || "boss";
					// A barrier may still hold this very receipt (collected once, its `remaining` entry already deleted): a replay must not hand a second copy to
					// anyone, and the marker stays set until that flush really routes it. Same guard for the boss and manager routes.
					const heldByBarrier = Boolean(
						this.host.waitBarriers
							.get(recoveredRoute)
							?.collected.some(
								(item) =>
									item.taskId === event.taskId &&
									(replayedReceiptPendingVersion === undefined || item.receiptVersion === replayedReceiptPendingVersion),
							),
					);
					if (heldByBarrier) {
						// It reaches the recipient when that batch flushes; the marker is settled by version at that routing point. A re-arm may still list the target as
						// unsettled, so retire it here and release the batch when it was the last one, otherwise the collected copy would never be delivered.
						const released = event.taskId ? this.host.waitBarriers.retireTarget(recoveredRoute, event.taskId) : undefined;
						if (released) this.deliverBarrierRelease(released, released.collected[0]?.taskId ?? "");
					} else {
						const replayedLive = event.taskId ? this.host.assignedTasks.get(event.taskId) : undefined;
						const replayedGuard: NotificationGuard | undefined =
							event.taskId && replayedLive?.state === "pending_review"
								? {
										category: "deliver",
										taskId: event.taskId,
										...(replayedLive.stateRevision !== undefined ? { taskRevision: replayedLive.stateRevision } : {}),
										deliverableVersion: version,
										reworkCount: replayedLive.reworkCount ?? 0,
										emittedAt: Date.now(),
									}
								: undefined;
						if (recoveredRoute === "boss") {
							const routed = this.announceToBoss(recoveredText, false, {
								...(event.taskId ? { taskId: event.taskId } : {}),
								settlesTask: true,
								deferrable: true,
								eventType: "delivery",
								...(replayedReceiptPendingVersion !== undefined ? { receiptVersion: replayedReceiptPendingVersion } : {}),
								...(replayedGuard ? { guard: replayedGuard } : {}),
							});
							// The boss queue is durable, so queueing already means routed; a barrier-buffered copy is not (it would be lost on a stop), so the marker stays.
							if (routed && event.taskId && replayedReceiptPendingVersion !== undefined) {
								this.markDeliverableReceiptDone(event.taskId, replayedReceiptPendingVersion);
							}
						} else {
							// A manager receipt can only sit in an in-memory batcher here: the marker stays set until the real routing point (insert success,
							// durable handover, or the batcher flush) settles it by version, so a crash before that still recovers the notice.
							this.deliverReceipt(recoveredRoute, recoveredText, {
								...(event.taskId ? { taskId: event.taskId } : {}),
								settlesTask: true,
								deferrable: true,
								eventType: "delivery",
								...(replayedReceiptPendingVersion !== undefined ? { receiptVersion: replayedReceiptPendingVersion } : {}),
								...(replayedGuard ? { guard: replayedGuard } : {}),
							});
						}
					}
				}
				return;
			}
			if (deliverableRefusal) {
				// Fail-closed: nothing was recorded (no ledger change, no file pointer) and the member gets an explicit refusal instead of a fake success.
				if (outcome && !outcome.value) {
					outcome.value = { ok: false, text: deliverableRefusal.text, ...(deliverableRefusal.version !== undefined ? { version: deliverableRefusal.version } : {}) };
				}
				return;
			}
			if (!mutation.applied) {
				// Ledger not persisted: the body is still delivered (delivery must not be swallowed), but "pending review" must not be claimed —
				// do not clear concurrent/pending, do not clean tasks.json, do not release the wait barrier, do not prompt finish_task.
				unregisteredReason = mutation.reason;
				this.host.onWarning(`delivery registration for task ${doneTaskId} was not persisted (reason=${mutation.reason}); this delivery was neither registered nor settled, though the body was delivered as usual.`);
				if (deliverable && outcome && !outcome.value) {
					outcome.value = {
						ok: false,
						text: `Refused: the deliverable for task ${doneTaskId} could NOT be recorded (the task ledger was not persisted: ${mutation.reason}); the versioned file was withdrawn and your superior has no deliverable yet — retry once the ledger is writable.`,
					};
				}
			} else if (!mutation.value.registered) {
				// The ledger is readable but this row is gone / target reassigned / already closed by another front end: the callback wrote nothing,
				// and `applied: true` does not mean registration succeeded.
				unregisteredReason = "no-op";
				this.host.onWarning(
					`delivery not registered for task ${doneTaskId}: the ledger row is gone (closed/cancelled by another front end) or its ownership changed (the target was reassigned to another member); this delivery was not settled and the body is delivery content only.`,
				);
				if (deliverable && outcome && !outcome.value) {
					outcome.value = {
						ok: false,
						text: `Refused: task ${doneTaskId} is no longer yours to deliver (the ledger row was closed/cancelled or reassigned by another front end); nothing was recorded.`,
					};
				}
			} else {
				registeredRecord = mutation.value.record;
				// A new delivery supersedes any still-buffered progress/blocker/stall (or older v1 deliver) for this task.
				this.evictStaleNotificationsForTask(doneTaskId);
				if (deliverable && outcome && !outcome.value && deliverableWriteError) {
					// Honest fallback: the receipt carries the body, but no version was recorded, so the member must retry instead of believing "Delivered vN".
					outcome.value = {
						ok: false,
						text: `Refused: the deliverable file for task ${doneTaskId} could not be persisted (${deliverableWriteError}), so no version was recorded; the body itself reached your superior as a plain unversioned receipt — fix the cause and call deliver again to get a versioned deliverable.`,
					};
				} else if (deliverable && outcome && !outcome.value && registeredRecord?.deliverableVersion !== undefined) {
					// The member's copy of the version is not the authority: report the stored version and flag a silent renumber explicitly.
					outcome.value = {
						ok: true,
						version: registeredRecord.deliverableVersion,
						bodyChars: deliverable.body.length,
						inline: deliverable.body.length <= DELIVERABLE_INLINE_MAX_CHARS,
						renumbered:
							deliverable.expectedVersion !== undefined && deliverable.expectedVersion !== registeredRecord.deliverableVersion,
						...(deliverable.expectedVersion !== undefined ? { expectedVersion: deliverable.expectedVersion } : {}),
					};
				}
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
							// A failing ledger cleanup does not block delivering the submission.
						}
					}
				}
				// A submission entering pending_review is the member's own pure task convergence and forces no re-anchor:
				// the member context tail already carries this turn's report(done) tool result; a forced re-anchor would shatter the 50k~96k prefix cache on the closing turn or the immediately following wait/board.
				void this.host.syncMemberContext(sender.name, false).catch(() => {});
			}
		} else if (isProgress && !isDone && event.taskId && taskMatchesSender && !this.host.closing) {
			const progressTaskId = event.taskId;
			const progressAt = Date.now();
			this.host.mutateAssignedTasks(
				(tasks, markDirty) => {
					const rec = tasks.get(progressTaskId);
					if (!rec || rec.target !== sender.name) return;
					rec.lastProgressAt = Math.max(rec.lastProgressAt ?? 0, progressAt);
					markDirty();
				},
				{ retry: { attempts: 0, intervalMs: 0 }, onUnpersisted: () => {} },
			);
		} else if (!isProgress && !isDone && event.taskId && taskMatchesSender && !this.host.closing) {
			const blockerTaskId = event.taskId;
			const blockerSummary = compactOneLineSummary(event.text, 80);
			if (blockerSummary) {
				const blockedAt = Date.now();
				this.host.mutateAssignedTasks(
					(tasks, markDirty) => {
						const rec = tasks.get(blockerTaskId);
						if (!rec || rec.target !== sender.name) return;
						rec.lastBlockerText = blockerSummary;
						rec.lastBlockerAt = blockedAt;
						markDirty();
					},
					{ retry: { attempts: 0, intervalMs: 0 }, onUnpersisted: () => {} },
				);
			}
		}
		// done: a successful registration only trusts the in-lock snapshot (it may come from a row rebuilt after reload whose assigner changed).
		// When not registered, only the routing of a snapshot that really belonged to the sender is reused: stale fallback (row deleted) or the current row is still the sender's;
		// a reassigned row never borrows the snapshot. Non-done keeps existing semantics (only when the current row belongs to the sender is the post-reload row used for routing).
		const ownedRouteSnapshot = routeTask && routeTask.target === sender.name ? routeTask : undefined;
		const ledgerTask = isDone && event.taskId ? (registeredRecord ?? ownedRouteSnapshot) : taskMatchesSender ? routeTask : undefined;
		// Settlement state only trusts the authoritative result "in-lock rec.target===sender && persisted":
		// never gated on the pre-reload taskMatchesSender snapshot (the row may have been rebuilt after reload).
		const settled = isDone && registeredRecord !== undefined;
		// The old form of "no task attached" has no exceptions any more: done + taskId must really register, otherwise it is unregistered.
		const unregistered = isDone && Boolean(event.taskId) && registeredRecord === undefined;
		const unregisteredNote = unregistered
			? `\n[steward] The delivery of this turn was not registered (reason=${unregisteredReason ?? "unknown"}), so this report/done was not settled; the body is only the delivery content.`
			: "";

		const directToBoss = !dept || (sender.role === "manager" && !parentDept);
		const shouldGoBoss = escalate || ledgerTask?.assigner === "boss" || (!ledgerTask && directToBoss);
		// Reports from second-level (and deeper) managers go to the parent department manager by default; if that manager is vacant, routeTarget is emptied to fall into the parent's handover book.
		const parentLead = parentDept ? departmentBy(this.host.team, parentDept)?.manager : undefined;
		let routeTarget = shouldGoBoss
			? "boss"
			: ledgerTask
				? ledgerTask.assigner
				: sender.role === "manager" && parentDept
					? (parentLead || "")
					: upOf(this.host.team, sender);
		// Guard against a demoted-but-retained (not fired) former manager wrongly receiving subordinate task reports: if the task carries assignerDepartment and the original assigner no longer heads that department,
		// redirect to that department's current manager (or empty the route to the handover book when vacant).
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
		const persistedThisTurn = Boolean(!deliverableWriteError && writtenDeliverablePath);
		const deliverableVersion = persistedThisTurn ? registeredRecord?.deliverableVersion : undefined;
		const deliverablePath = persistedThisTurn ? registeredRecord?.deliverablePath : undefined;
		const explorerReportFile = !deliverable && isExplorerDone && event.taskId ? `${event.taskId}.md` : "";
		const deliverableReceipt =
			deliverable && persistedThisTurn && deliverableVersion && deliverablePath
				? formatDeliverableReceiptBody({
						fields: deliverable.fields,
						body: deliverable.body,
						version: deliverableVersion,
						displayPath: relative(this.host.paths.projectRoot, deliverablePath),
					})
				: undefined;
		const writeFailNote = deliverableWriteError
			? `\n[steward] Deliverable file could not be persisted (${deliverableWriteError}); full deliverable text is included inline above.`
			: "";
		const deliveredBody = deliverableReceipt
			? redactCommandSecrets(deliverableReceipt.text)
			: explorerReportFile
				? summarizeReceipt(event.text, undefined, event.taskId!, explorerReportFile)
				: redactCommandSecrets(`${event.text}${writeFailNote}`);
		const donePrefix = deliverable
			? `[deliver v${deliverableVersion ?? attemptedDeliverableVersion ?? 1} from ${from}]`
			: `[report/done from ${from}]`;
		const linkedReviewOf = registeredRecord?.reviewOf ?? routeTask?.reviewOf;
		const isLinkedReviewDone = isDone && settled && Boolean(linkedReviewOf);
		const isAutoCloseDone = isExplorerDone || isLinkedReviewDone;
		const linkedVerdict = registeredRecord?.reviewVerdictStatus;
		const linkedVerdictLabel =
			linkedVerdict === "accepted"
				? "Accepted"
				: linkedVerdict === "changes_required"
					? "Changes Required"
					: linkedVerdict === "gaps_found"
						? "Gaps Found"
						: "Reviewed";
		const isolatedWt = isDone && settled && !isAutoCloseDone && event.taskId ? this.host.worktreeOf(event.taskId) : undefined;
		const hasIsolatedTaskWorktree = Boolean(isolatedWt && !isDepartmentWorktree(isolatedWt));
		// Best-effort git diff summary (full patch when <= 4 KB, always `--stat`) run strictly outside `withStateLock`,
		// letting the superior verify small patches directly from the receipt without an extra `worktree show` round.
		const worktreeDiffSection = hasIsolatedTaskWorktree
			? (cachedDeliverDiff?.text ?? formatDeliverWorktreeDiffDetailed(isolatedWt!)?.text)
			: undefined;
		const worktreeDiffBlock = worktreeDiffSection ? `\n\n${worktreeDiffSection}` : "";
		const doneHint = (() => {
			if (!settled) return "";
			if (isLinkedReviewDone && linkedReviewOf) {
				const subjectWt = this.host.worktreeOf(linkedReviewOf);
				const subjectHasIsolatedWt = Boolean(subjectWt && !isDepartmentWorktree(subjectWt));
				if (linkedVerdict === "accepted") {
					return subjectHasIsolatedWt
						? `\n[next] finish_task({ taskId: "${linkedReviewOf}", merge: true })`
						: `\n[next] finish_task({ taskId: "${linkedReviewOf}" })`;
				}
				if (linkedVerdict === "changes_required" || linkedVerdict === "gaps_found") {
					return `\n[next] rework_task({ taskId: "${linkedReviewOf}", text: "..." })`;
				}
				return subjectHasIsolatedWt
					? `\n[next] finish_task({ taskId: "${linkedReviewOf}", merge: true }) | rework_task`
					: `\n[next] finish_task({ taskId: "${linkedReviewOf}" }) | rework_task`;
			}
			if (isExplorerDone) return "";
			return hasIsolatedTaskWorktree
				? `\n[next] finish_task({ taskId: "${event.taskId}", merge: true }) | rework_task`
				: `\n[next] finish_task({ taskId: "${event.taskId}" }) | rework_task`;
		})();
		// The durable "receipt not routed" marker is cleared only once the receipt really left this process (a durable buffer counts as routed);
		// an interrupted run keeps it and the next identical replay recovers the notification.
		const markReceiptDone = (): void => {
			if (!settled || !event.taskId || deliverableVersion === undefined) return;
			this.markDeliverableReceiptDone(event.taskId, deliverableVersion);
		};

		// Configurable post-delivery acceptance pipeline: when enabled for this delivered task,
		// suppress the premature intermediate `[deliver vN]` wake and run checks + optional/auto review
		// asynchronously so the superior wakes once with a single `[ACCEPT]` (or `[ACCEPT BLOCKED]`) card.
		if (
			settled &&
			!isAutoCloseDone &&
			!escalate &&
			event.taskId &&
			shouldRunAcceptancePipeline(registeredRecord?.acceptance, this.host.config.acceptance, {
				hasWorktree: hasIsolatedTaskWorktree,
				isAutoCloseTask: isAutoCloseDone,
				isManagerTask: sender.role === "manager",
			})
		) {
			markReceiptDone();
			const pipelineOwner = shouldGoBoss ? "boss" : (routeTarget || "boss");
			this.host.emitViz({
				kind: "message",
				from: sender.name,
				fromLabel: from,
				to: pipelineOwner,
				toLabel: pipelineOwner === "boss" ? "boss" : this.host.codenameOf(pipelineOwner),
				messageKind: "report",
				taskId: event.taskId,
				department: dept || undefined,
				summary: `v${deliverableVersion ?? 1} entered acceptance pipeline`,
			});
			this.host.startAcceptancePipeline({
				taskId: event.taskId,
				version: deliverableVersion ?? 1,
				routeTarget: pipelineOwner,
				target: sender.name,
				targetLabel: from,
				...(dept ? { department: dept } : {}),
				hasWorktree: hasIsolatedTaskWorktree,
				...(isolatedWt?.path ? { worktreePath: isolatedWt.path } : {}),
				...(isolatedWt?.branch ? { worktreeBranch: isolatedWt.branch } : {}),
				...(cachedDeliverDiff?.stat ? { diffStat: cachedDeliverDiff.stat } : {}),
				...(cachedDeliverDiff?.touchedFiles ? { touchedFiles: cachedDeliverDiff.touchedFiles } : {}),
				...(deliverablePath ? { deliverableRelPath: relative(this.host.paths.projectRoot, deliverablePath) } : {}),
				...(registeredRecord?.acceptance ? { spec: registeredRecord.acceptance } : {}),
			});
			return;
		}

		// When a linked `reviewOf` task completes for a subject task managed by the acceptance pipeline,
		// update the subject's `acceptanceState` and replace the verbose review receipt with the crisp `[ACCEPT]` card on approval.
		const acceptanceReviewSettlement =
			isLinkedReviewDone && linkedReviewOf && event.taskId
				? this.host.onLinkedReviewSettledForAcceptance({
						subjectTaskId: linkedReviewOf,
						reviewTaskId: event.taskId,
						reviewer: sender.name,
						reviewerLabel: from,
						verdictStatus: linkedVerdict ?? "reviewed",
						...(deliverable?.fields?.summary ? { reviewSummary: deliverable.fields.summary } : {}),
						...(deliverablePath ? { reportPath: relative(this.host.paths.projectRoot, deliverablePath) } : {}),
					})
				: undefined;
		const acceptanceCardText = acceptanceReviewSettlement?.cardText;
		const liveTaskForGuard = event.taskId ? this.host.assignedTasks.get(event.taskId) : undefined;
		const reportGuard: NotificationGuard = isDone
			? settled && !isAutoCloseDone && event.taskId
				? {
						category: "deliver",
						taskId: event.taskId,
						...(registeredRecord?.stateRevision !== undefined
							? { taskRevision: registeredRecord.stateRevision }
							: liveTaskForGuard?.stateRevision !== undefined
								? { taskRevision: liveTaskForGuard.stateRevision }
								: {}),
						...(deliverableVersion !== undefined ? { deliverableVersion } : {}),
						reworkCount: registeredRecord?.reworkCount ?? liveTaskForGuard?.reworkCount ?? 0,
						emittedAt: Date.now(),
					}
				: {
						category: "system",
						...(event.taskId ? { taskId: event.taskId } : {}),
						emittedAt: Date.now(),
					}
			: {
					category: isProgress ? "progress" : "blocker",
					...(event.taskId ? { taskId: event.taskId } : {}),
					...(liveTaskForGuard?.stateRevision !== undefined ? { taskRevision: liveTaskForGuard.stateRevision } : {}),
					...(liveTaskForGuard?.deliverableVersion !== undefined ? { deliverableVersion: liveTaskForGuard.deliverableVersion } : {}),
					...(liveTaskForGuard ? { reworkCount: liveTaskForGuard.reworkCount ?? 0 } : {}),
					emittedAt: Date.now(),
				};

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
				summary: deliveredBody,
			});
			const criticalNote = criticalEscalate ? ` · critical escalation reason: ${redactCommandSecrets(event.reason!.trim())}` : "";
			const header = isDone
				? unregistered
					? `${donePrefix}${taskTag} (delivery unregistered · not settled${criticalNote})`
					: isLinkedReviewDone && linkedReviewOf
						? `${donePrefix}${taskTag} (review of ${linkedReviewOf} complete · ${linkedVerdictLabel} · auto-closed${criticalNote})`
						: isExplorerDone
							? `${donePrefix}${taskTag} (investigation complete · auto-closed${explorerReportFile ? ` · report ${explorerReportFile}` : ""}${criticalNote})`
							: `${donePrefix}${taskTag} (submitted for acceptance to boss${criticalNote})`
				: isProgress
					? `[progress from ${from}]${taskTag} (${escalate ? "escalated stage progress" : "stage progress"} · still running${criticalNote})`
					: `[reply from ${from}]${taskTag} (${escalate ? "critical escalation" : "reported to boss"}${criticalNote})`;
			if (!isProgress && !isDone) {
				this.host.noteAwaitingReply(sender.name, "boss");
			}
			const reportEventType: WaitEventType = isDone ? "delivery" : isProgress ? "progress" : "blocker";
			const bossPayload = acceptanceCardText ?? `${header}\n${deliveredBody}${worktreeDiffBlock}${doneHint}${unregisteredNote}`;
			const bossBarrier = this.host.waitBarriers.get("boss");
			const bossTaskIdForBarrier =
				acceptanceCardText && linkedReviewOf && bossBarrier?.remaining.has(linkedReviewOf)
					? linkedReviewOf
					: event.taskId;
			const bossSubjectRec = acceptanceCardText && linkedReviewOf ? this.host.assignedTasks.get(linkedReviewOf) : undefined;
			const bossGuard: NotificationGuard =
				acceptanceCardText && linkedReviewOf
					? {
							category: "deliver",
							taskId: linkedReviewOf,
							...(bossSubjectRec?.stateRevision !== undefined ? { taskRevision: bossSubjectRec.stateRevision } : {}),
							...(bossSubjectRec?.deliverableVersion !== undefined ? { deliverableVersion: bossSubjectRec.deliverableVersion } : {}),
							reworkCount: bossSubjectRec?.reworkCount ?? 0,
							emittedAt: Date.now(),
						}
					: reportGuard;
			const routed = this.announceToBoss(bossPayload, urgent, {
				...(bossTaskIdForBarrier ? { taskId: bossTaskIdForBarrier } : {}),
				// Only a completion receipt that "really belongs to this task" and whose registration persisted settles the barrier; unregistered ones are delivered in the old mode and the latch stays.
				settlesTask: settled,
				// A completion receipt is a settling kind and may wait for collection and merge without breaking the caller's current turn;
				// but an escalated alert (escalate) must arrive immediately and never be demoted to queued by isDone.
				deferrable: isDone && !escalate,
				eventType: reportEventType,
				// The buffered copy carries its own marker version, so only a real routing settles it.
				...(deliverableVersion !== undefined ? { receiptVersion: deliverableVersion } : {}),
				guard: bossGuard,
			});
			// A barrier-buffered receipt only lives in memory: it counts as routed only once `announceToBoss` really handed it over (or flushed the batch).
			if (routed) markReceiptDone();

			if (criticalEscalate && dept) {
				const mgrName = upOf(this.host.team, sender);
				const mgr = mgrName !== "boss" && !this.host.stoppingMembers.has(mgrName) ? this.host.team.members[mgrName] : undefined;
				if (mgr && !this.host.pausedTarget(mgr.name)) {
					const ccText = `[cc · critical escalation from ${from}] (escalated to boss · reason: ${redactCommandSecrets(event.reason!.trim())})\n${deliveredBody}`;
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
			toLabel: recipient?.codename ?? (targetDept ? `${targetDept} inbox` : "boss"),
			messageKind: "report",
			...(event.taskId ? { taskId: event.taskId } : {}),
			department: targetDept || undefined,
			summary: deliveredBody,
		});
		const recipientLabel = recipient?.codename ?? (targetDept ? `the department head of "${targetDept}"` : "boss");
		const header = isDone
			? unregistered
				? `${donePrefix}${taskTag} (delivery unregistered · not settled)`
				: isLinkedReviewDone && linkedReviewOf
					? `${donePrefix}${taskTag} (review of ${linkedReviewOf} complete · ${linkedVerdictLabel} · auto-closed)`
					: isExplorerDone
						? `${donePrefix}${taskTag} (investigation complete · auto-closed${explorerReportFile ? ` · report ${explorerReportFile}` : ""})`
						: `${donePrefix}${taskTag} (submitted for acceptance to ${recipientLabel})`
			: isProgress
				? `[progress from ${from}]${taskTag} (stage progress for ${recipientLabel} · still running)`
				: `[reply from ${from}]${taskTag} (reported to ${recipientLabel})`;
		const fullText = acceptanceCardText ?? `${header}\n${deliveredBody}${worktreeDiffBlock}${doneHint}${unregisteredNote}`;
		const mgrSubjectRec = acceptanceCardText && linkedReviewOf ? this.host.assignedTasks.get(linkedReviewOf) : undefined;
		const effectiveMgrGuard: NotificationGuard =
			acceptanceCardText && linkedReviewOf
				? {
						category: "deliver",
						taskId: linkedReviewOf,
						...(mgrSubjectRec?.stateRevision !== undefined ? { taskRevision: mgrSubjectRec.stateRevision } : {}),
						...(mgrSubjectRec?.deliverableVersion !== undefined ? { deliverableVersion: mgrSubjectRec.deliverableVersion } : {}),
						reworkCount: mgrSubjectRec?.reworkCount ?? 0,
						emittedAt: Date.now(),
					}
				: reportGuard;
		const item = {
			kind: "report" as const,
			from,
			to: recipient?.name ?? (routeTarget || "vacant"),
			...(event.taskId ? { taskId: event.taskId } : {}),
			text: fullText,
			// Version-scoped settlement: a batched receipt must not clear a marker that a newer submission set in the meantime.
			...(deliverableVersion !== undefined ? { receiptVersion: deliverableVersion } : {}),
			guard: effectiveMgrGuard,
		};
		if (!isProgress && !isDone) {
			this.host.noteAwaitingReply(sender.name, recipient?.name ?? "boss");
		}
		if (recipient && !this.host.pausedTarget(recipient.name)) {
			const recipientBarrier = this.host.waitBarriers.get(recipient.name);
			const recipientHasEventFilter = Boolean(recipientBarrier?.events && recipientBarrier.events.size > 0);
			const reportEventType: WaitEventType = isDone ? "delivery" : isProgress ? "progress" : "blocker";
			// Only regular progress that is neither urgent nor settling (and not under an active event filter) takes the manager's follow-up batcher (existing semantics).
			// Completion receipts (done) and event-filtered waits must enter intercept first: buffered/aggregated when the barrier is present; without one, intercept returns pass and the old direct path is used.
			const batchableFollowUp = !urgent && !isDone && recipient.role === "manager" && !recipientHasEventFilter;
			if (batchableFollowUp) {
				this.deliverSuperiorFollowUp(recipient.name, {
					text: fullText,
					kind: "report",
					from,
					taskId: event.taskId,
					department: targetDept,
					...(deliverableVersion !== undefined ? { receiptVersion: deliverableVersion } : {}),
					guard: reportGuard,
				});
				markReceiptDone();
				return;
			}
			const intercepted = urgent || isDone || recipientHasEventFilter
				? this.host.waitBarriers.intercept(recipient.name, {
					taskId:
						acceptanceCardText && linkedReviewOf && recipientBarrier?.remaining.has(linkedReviewOf)
							? linkedReviewOf
							: event.taskId,
					from,
					department: targetDept,
					text: fullText,
					urgent,
					// Likewise only a completion receipt that "really belongs to this task" and whose registration persisted settles the barrier; unregistered ones go direct and the latch stays.
					settlesTask: settled,
					// A completion receipt of an escalated alert must likewise arrive immediately.
					deferrable: isDone && !escalate,
					eventType: reportEventType,
					...(deliverableVersion !== undefined ? { receiptVersion: deliverableVersion } : {}),
					guard: effectiveMgrGuard,
				})
				: undefined;
			if (intercepted?.action === "buffered") {
				// A buffered copy only lives in this process's memory (a stop clears the barrier): it is not a routing yet, so the durable marker stays set and
				// a restart still recovers the acceptance notice. The batch's real release (flush/release/handover) settles it by version.
				return;
			}
			let payload = fullText;
			let flushedReceipts: { taskId: string; version: number }[] = [];
			let flushedMergedItems: QueuedFollowUp[] | undefined;
			let flushedGuard: NotificationGuard | undefined = reportGuard;
			if (intercepted && intercepted.action === "flush") {
				const filtered = this.filterLiveBarrierReceipts(recipient.name, intercepted.collected);
				if (intercepted.collected.length > 0 && filtered.live.length === 0) {
					markReceiptDone();
					return;
				}
				payload =
					filtered.dropped.length === 0
						? intercepted.text
						: filtered.live.length === 1
							? filtered.live[0]!.text
							: filtered.live.map((entry) => entry.text).join("\n\n---\n\n");
				flushedReceipts = this.barrierReceiptsDone(filtered.live);
				if (filtered.live.length > 1) {
					flushedMergedItems = filtered.live.map((entry) => ({
						text: entry.text,
						...(entry.taskId ? { taskId: entry.taskId } : {}),
						...(entry.receiptVersion !== undefined ? { receiptVersion: entry.receiptVersion } : {}),
						...(entry.guard ? { guard: entry.guard } : {}),
					}));
					flushedGuard = undefined;
				} else if (filtered.live.length === 1) {
					flushedGuard = filtered.live[0]!.guard;
				}
			} else {
				const singleCheck = this.filterLiveNotifications(recipient.name, [item]);
				if (singleCheck.live.length === 0) {
					markReceiptDone();
					return;
				}
			}
			// Every receipt merged into a flushed batch counts as routed exactly when that batch really leaves (or lands in a durable queue).
			const settleFlushed = (): void => {
				if (flushedReceipts.length > 0) this.markReceiptsDoneFor([{ text: payload, receiptsDone: flushedReceipts }]);
			};
			if (urgent && recipient.role === "manager") {
				const isRunning = this.host.tracker.get(recipient.name)?.state === "running";
				if (!isRunning && this.coalesceConfig().delayMs > 0) {
					this.host.steerBatcher.enqueue(recipient.name, {
						text: payload,
						kind: "report",
						from,
						...(event.taskId ? { taskId: event.taskId } : {}),
						department: targetDept,
						...(deliverableVersion !== undefined ? { receiptVersion: deliverableVersion } : {}),
						...(flushedReceipts.length > 0 ? { receiptsDone: flushedReceipts } : {}),
						...(flushedMergedItems ? { mergedItems: flushedMergedItems } : flushedGuard ? { guard: flushedGuard } : {}),
					});
					this.scheduleIdleCoalesce(recipient.name, () => this.flushManagerIdleSteers(recipient.name));
					// The marker stays set here on purpose: the item only lives in the in-memory batcher, and clearing it before the batch really reaches the
					// manager would lose the recovery notice if the process exits in between. `insertFollowUps` clears it once the batch went out.
					return;
				}
			}
			// An urgent blocker / critical report to a running manager must steer-interrupt immediately, never be queued into the regular followUp buffer.
			const deliveryMode = urgent ? "steer" : undefined;
			const decorated = recipient.role === "manager" ? this.decorateOutboundPayload(recipient.name, payload) : undefined;
			const outboundPayload = decorated ? decorated.text : payload;
			void this.host.pool.insert(recipient.name, outboundPayload, undefined, deliveryMode).then(
				() => {
					decorated?.commit();
					markReceiptDone();
					settleFlushed();
				},
				() => {
					decorated?.release();
					// Replay the decorated payload: the capacity footer (and its `[Tail-alert]`) must survive the handover.
					this.host.queueHandover(targetDept, {
						...item,
						text: outboundPayload,
						...(flushedReceipts.length > 0 ? { receiptsDone: flushedReceipts } : {}),
					});
					markReceiptDone();
					settleFlushed();
				},
			);
			return;
		}
		// No deliverable recipient: only a receipt that really landed in the durable handover book counts as routed. When the write falls back to boss
		// (closing, or no department) the marker stays set, so a restart still recovers the notice.
		if (this.host.queueHandover(targetDept, item)) markReceiptDone();
	}

	/** Clear the durable "receipt not routed" marker once the superior's receipt really left this process (best effort: a lost clear costs at most one extra notice on replay). */
	private markDeliverableReceiptDone(taskId: string, version?: number): void {
		// A receipt that already left this process must never stay pending, even while the host is closing: the next start would otherwise
		// announce the same submission a second time. The mutation is skipped only when the ledger is already unwritable (the catch below).
		try {
			this.host.mutateAssignedTasks((tasks, markDirty): { cleared: boolean } => {
				const rec = tasks.get(taskId);
				if (!rec || rec.deliverableReceiptPending !== true) return { cleared: false };
				if (version !== undefined && rec.deliverableVersion !== version) return { cleared: false };
				delete rec.deliverableReceiptPending;
				markDirty();
				return { cleared: true };
			});
		} catch {
			// A marker that cannot be cleared only weakens the recovery path; it must never block the delivery itself.
		}
	}

	private async executeMemberTalk(
		actor: MemberIdentity,
		event: TalkEvent,
	): Promise<MemberRpcReply & { stale?: boolean }> {
		const sender = this.host.reload().members[actor.name];
		if (!sender || sender.name === "boss" || (sender.generation ?? 1) !== actor.generation) {
			return { ok: false, text: "Member session has expired or its generation is stale", stale: true };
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
			return { ok: false, text: "Member session has expired or its generation is stale", stale: true };
		}
		const result = await this.host.reworkTask(actor.name, event.taskId, event.text, undefined, actor.generation);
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
			return { ok: false, text: "Member session has expired or its generation is stale", stale: true };
		}
		if (event.items !== undefined && (event.taskId !== undefined || event.taskIds !== undefined)) {
			return { ok: false, text: "finish_task cannot combine items with taskId or taskIds; pick one." };
		}
		let ids: string[];
		let itemOverrides: Map<string, { summary?: string; merge?: boolean; dismissedFindings?: DismissedFinding[] }> | undefined;
		if (event.items !== undefined) {
			if (event.items.length === 0) {
				return { ok: false, text: "finish_task items must be a non-empty array." };
			}
			ids = [];
			itemOverrides = new Map<string, { summary?: string; merge?: boolean; dismissedFindings?: DismissedFinding[] }>();
			for (const item of event.items) {
				const clean = String(item.taskId ?? "").trim();
				if (!clean) return { ok: false, text: "Every finish_task item requires a non-empty taskId." };
				if (itemOverrides.has(clean)) {
					return { ok: false, text: `Refused: duplicate taskId "${clean}" in finish_task items.` };
				}
				ids.push(clean);
				itemOverrides.set(clean, {
					...(item.summary !== undefined ? { summary: item.summary } : {}),
					...(item.merge !== undefined ? { merge: item.merge } : {}),
					...(item.dismissedFindings?.length ? { dismissedFindings: item.dismissedFindings } : {}),
				});
			}
		} else {
			ids = [];
			const seen = new Set<string>();
			for (const raw of [...(event.taskId ? [event.taskId] : []), ...(event.taskIds ?? [])]) {
				const clean = String(raw ?? "").trim();
				if (!clean || seen.has(clean)) continue;
				seen.add(clean);
				ids.push(clean);
			}
			if (ids.length === 0) {
				return { ok: false, text: "finish_task requires a taskId, taskIds, or a non-empty items list" };
			}
		}
		if (ids.length === 1) {
			const onlyId = ids[0]!;
			const override = itemOverrides?.get(onlyId);
			const singleMerge = override?.merge !== undefined ? override.merge : event.merge;
			const singleSummary = override?.summary !== undefined ? override.summary : event.summary;
			const singleDismissed = override?.dismissedFindings ?? event.dismissedFindings;
			const result = await this.host.finishTask(actor.name, onlyId, {
				outcome: event.outcome,
				summary: singleSummary,
				actorGeneration: actor.generation,
				...(event.cascade !== undefined ? { cascade: event.cascade } : {}),
				...(singleMerge ? { merge: true } : {}),
				...(singleDismissed?.length ? { dismissedFindings: singleDismissed } : {}),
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
			actorGeneration: actor.generation,
			...(event.cascade !== undefined ? { cascade: event.cascade } : {}),
			...(event.merge ? { merge: true } : {}),
			...(itemOverrides ? { itemOverrides } : {}),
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
			return { ok: false, text: "Member session has expired or its generation is stale", stale: true };
		}
		const result = await this.host.updateTask(actor.name, event.taskId, {
			...(event.title !== undefined ? { title: event.title } : {}),
			...(event.goal !== undefined ? { goal: event.goal } : {}),
			...(event.files !== undefined ? { files: event.files } : {}),
			...(event.writeScope !== undefined ? { writeScope: event.writeScope } : {}),
			...(event.context !== undefined ? { context: event.context } : {}),
			...(event.boundaries !== undefined ? { boundaries: event.boundaries } : {}),
			...(event.verify !== undefined ? { verify: event.verify } : {}),
		}, actor.generation);
		const warnBlock = result.ok && result.warnings?.length
			? `\n[Potential write overlap]\n${result.warnings.map((w) => `- ${w}`).join("\n")}`
			: "";
		const parallelBlock = result.ok && result.parallelNotes?.length
			? `\n[Same-file parallel (disjoint symbols)]\n${result.parallelNotes.map((n) => `- ${n}`).join("\n")}`
			: "";
		return {
			ok: result.ok,
			text: `${result.message}${warnBlock}${parallelBlock}`,
			...(result.ok
				? {
						details: {
							taskId: result.taskId,
							target: result.target,
							codename: result.codename,
							...(result.state ? { state: result.state } : {}),
							...(result.stateReloadFailed ? { stateReloadFailed: true } : {}),
							...(result.reactivated ? { reactivated: true } : {}),
							...(result.warnings?.length ? { warnings: result.warnings } : {}),
							...(result.parallelNotes?.length ? { parallelNotes: result.parallelNotes } : {}),
						},
					}
				: {}),
		};
	}

	async handleMemberUpdateTask(actor: MemberIdentity, event: UpdateTaskEvent): Promise<void> {
		const out = await this.executeMemberUpdateTask(actor, event);
		if (!out.stale) await this.replyToManager(actor, out.text);
	}

	private executeMemberPlan(actor: MemberIdentity, event: PlanEvent): MemberRpcReply & { stale?: boolean } {
		const sender = this.host.reload().members[actor.name];
		if (!sender || sender.name === "boss" || (sender.generation ?? 1) !== actor.generation) {
			return { ok: false, text: "Member session has expired or its generation is stale", stale: true };
		}
		this.host.reloadAssignedTasks();
		const ownTasks = this.host.assignedTasksOf(actor.name);
		const ownOpen = ownTasks.filter((rec) => rec.state === "active" || rec.state === "queued");
		const isAdvanceOrClose =
			(event.advance !== undefined && event.advance !== false) ||
			(Array.isArray(event.steps) &&
				(event.steps.length === 0 || event.steps.every((s) => s.status === "done")));
		const explicitId = event.taskId?.trim() || undefined;
		if (explicitId) {
			const openHit = ownOpen.find((rec) => rec.taskId === explicitId);
			if (!openHit) {
				const pendingHit = ownTasks.find((rec) => rec.taskId === explicitId && rec.state === "pending_review");
				if (isAdvanceOrClose && pendingHit) {
					return {
						ok: true,
						text: "Plan already archived on deliver",
						details: {
							planStatus: "archived",
							taskId: explicitId,
							...(pendingHit.plan ? { note: pendingHit.plan.note, steps: pendingHit.plan.steps } : { steps: [] }),
						},
					};
				}
			}
		} else if (ownOpen.length === 0) {
			const pendingHit = ownTasks.find((rec) => rec.state === "pending_review");
			if (isAdvanceOrClose && pendingHit) {
				return {
					ok: true,
					text: "Plan already archived on deliver",
					details: {
						planStatus: "archived",
						taskId: pendingHit.taskId,
						...(pendingHit.plan ? { note: pendingHit.plan.note, steps: pendingHit.plan.steps } : { steps: [] }),
					},
				};
			}
		}
		const payload: Record<string, unknown> = {
			...(explicitId ? { taskId: explicitId } : {}),
			...(event.note !== undefined ? { note: event.note } : {}),
			...(event.advance !== undefined && event.advance !== false
				? { advance: event.advance }
				: { steps: event.steps }),
		};
		const result = this.host.updatePlan(actor.name, payload);
		if (!result.ok) {
			return { ok: false, text: result.message };
		}
		return {
			ok: true,
			text: result.message,
			details: {
				planStatus: "updated",
				taskId: result.taskId,
				...(result.plan?.note ? { note: result.plan.note } : {}),
				steps: result.plan?.steps ?? [],
			},
		};
	}

	handleMemberPlan(actor: MemberIdentity, event: PlanEvent): void {
		const out = this.executeMemberPlan(actor, event);
		if (!out.ok && !out.stale) {
			void this.replyToManager(actor, `plan sync did not take effect: ${out.text}`);
		}
	}

	private executeMemberBoard(
		actor: MemberIdentity,
		event: BoardEvent,
	): MemberRpcReply & { stale?: boolean } {
		const team = this.host.reload();
		const sender = team.members[actor.name];
		if (!sender || sender.name === "boss" || (sender.generation ?? 1) !== actor.generation) {
			return { ok: false, text: "Member session has expired or its generation is stale", stale: true };
		}
		const rawDepartment = event.department;
		const trimmedDept = rawDepartment?.trim();
		if (rawDepartment !== undefined && rawDepartment !== "" && !trimmedDept) {
			return {
				ok: false,
				text: `Refused: department ${JSON.stringify(rawDepartment)} is blank after trimming; pass a department name, or omit department to read/write your own department board`,
			};
		}
		const targetDept = trimmedDept || departmentOf(sender);
		const isWrite = hasBoardWriteArgs(event);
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
			const applied = applyBoardMutation(this.host.readDepartmentBoard(targetDept), event);
			if (!applied.ok) {
				return { ok: false, text: applied.message };
			}
			const path = this.host.writeDepartmentBoard(targetDept, applied.next);
			return {
				ok: true,
				text: `Updated the "${targetDept}" department board (${path}) ${formatBoardWriteNote(applied.next.length)}; members of this department and direct sub-department managers were notified.`,
				details: { department: targetDept, path, mode: applied.mode, length: applied.next.length },
			};
		}
		const text = this.host.readDepartmentBoard(targetDept);
		return {
			ok: true,
			text: text.trim() ? `"${targetDept}" department board:\n${text}` : `(the "${targetDept}" department board is empty)`,
			details: { department: targetDept, length: text.length },
		};
	}

	async handleMemberBoard(actor: MemberIdentity, event: BoardEvent): Promise<void> {
		const out = this.executeMemberBoard(actor, event);
		if (!out.stale) await this.replyToManager(actor, out.text);
	}

	private async handleWorkerWorktreeRequest(
		actor: MemberIdentity,
		sender: Member,
		event: WorktreeEvent,
	): Promise<MemberRpcReply> {
		if (sender.role === "reviewer" || sender.role === "explorer") {
			return { ok: false, text: `Refused: ${sender.role} is a read-only role and cannot use the worktree tool.` };
		}
		if (event.action === "list") {
			const own = this.host.worktreeList().filter((record) => record.owner === actor.name);
			if (own.length === 0) {
				return { ok: true, text: "You currently have no isolated or experimental scratch worktrees.", details: { count: 0 } };
			}
			const lines = own.map((r) => {
				const validity = inspectWorktreeValidity(r);
				const tag = validity.valid ? `[valid: ${validity.reason}]` : `[invalid: ${validity.reason}]`;
				const kindTag = isScratchWorktree(r)
					? ` [experimental scratch${r.ownerTaskId ? ` for ${r.ownerTaskId}` : ""}]`
					: " [task]";
				return `${r.taskId}${kindTag}  ${r.branch || "(no branch)"}  base ${r.base || "unknown"}  ${tag}  ${r.path}`;
			});
			return {
				ok: true,
				text: `Your worktrees (${own.length} total):\n${lines.join("\n")}`,
				details: { count: own.length },
			};
		}
		if (event.action === "show") {
			if (event.taskId !== undefined && event.taskIds !== undefined) {
				return { ok: false, text: "Refused: worktree show cannot combine taskId and taskIds in the same call." };
			}
			if (event.taskIds !== undefined) {
				if (event.files !== undefined || event.offset !== undefined || event.limit !== undefined) {
					return { ok: false, text: "Refused: files, offset, and limit are only supported with single taskId (not batch taskIds); batch show supports detail and include." };
				}
				const ids = [...new Set(event.taskIds.map((id) => String(id ?? "").trim()).filter(Boolean))];
				if (ids.length === 0) return { ok: false, text: "worktree show taskIds must contain at least one non-empty taskId." };
				const detail = event.detail ?? "summary";
				const results: Array<{ taskId: string; ok: boolean; text: string }> = [];
				for (const id of ids) {
					const record = this.host.worktreeOf(id);
					if (!record) {
						results.push({ taskId: id, ok: false, text: `Worktree not found: ${id}` });
						continue;
					}
					if (record.owner !== actor.name) {
						results.push({ taskId: id, ok: false, text: `Refused: worktree ${id} does not belong to you.` });
						continue;
					}
					const inspected = this.host.inspectWorktree(id, {
						detail,
						...(event.include !== undefined ? { include: event.include } : {}),
					});
					const body = detail === "full" && inspected.diff ? `${inspected.message}\n\n${inspected.diff}` : inspected.message;
					results.push({ taskId: id, ok: inspected.ok, text: body });
				}
				const succeeded = results.filter((r) => r.ok).length;
				const failed = results.length - succeeded;
				const sections = results.map(
					(r, idx) => `=== [${idx + 1}/${results.length}] ${r.taskId} (${r.ok ? "OK" : "FAILED"}) ===\n${r.text}`,
				);
				return {
					ok: failed === 0,
					text: `Batch worktree show: ${succeeded}/${results.length} ok${failed > 0 ? `, ${failed} failed` : ""} (detail=${detail})\n\n${sections.join("\n\n")}`,
					details: { action: "show", detail, taskIds: ids, succeeded, failed, results },
				};
			}
			const taskId = event.taskId?.trim();
			if (!taskId) return { ok: false, text: "worktree show requires a taskId or taskIds" };
			const record = this.host.worktreeOf(taskId);
			if (!record) return { ok: false, text: `Worktree not found: ${taskId}` };
			if (record.owner !== actor.name) {
				return { ok: false, text: `Refused: worktree ${taskId} does not belong to you.` };
			}
			const detail = event.detail ?? "full";
			const inspected = this.host.inspectWorktree(taskId, {
				detail,
				...(event.files !== undefined ? { files: event.files } : {}),
				...(event.include !== undefined ? { include: event.include } : {}),
				...(event.offset !== undefined ? { offset: event.offset } : {}),
				...(event.limit !== undefined ? { limit: event.limit } : {}),
			});
			const text = detail === "full" && inspected.diff ? `${inspected.message}\n\n${inspected.diff}` : inspected.message;
			return { ok: inspected.ok, text };
		}
		if (event.action === "create") {
			this.host.reloadAssignedTasks();
			const ownOpen = [...this.host.assignedTasks.values()].filter((t) => t.target === actor.name);
			const requestedTaskId = event.taskId?.trim();
			let bound: AssignedTaskRecord | undefined;
			if (requestedTaskId) {
				bound = ownOpen.find((t) => t.taskId === requestedTaskId);
				if (!bound) {
					return { ok: false, text: `Refused: you do not have an open task "${requestedTaskId}".` };
				}
			} else {
				const writable = ownOpen.filter((t) => t.state === "active" && !t.reportedDone && !t.readOnly);
				if (writable.length === 1) {
					bound = writable[0];
				} else if (writable.length === 0) {
					const frozen = ownOpen.find((t) => t.state === "pending_review" || t.reportedDone);
					if (frozen) {
						return {
							ok: false,
							text: `Refused: task ${frozen.taskId} has already been delivered and is awaiting review; you cannot create new experimental worktrees until rework is requested or a new write task is assigned.`,
						};
					}
					const readOnly = ownOpen.find((t) => t.readOnly);
					if (readOnly) {
						return {
							ok: false,
							text: `Refused: task ${readOnly.taskId} is a read-only task and cannot create writable experimental worktrees.`,
						};
					}
					return { ok: false, text: "Refused: creating an experimental scratch worktree requires an active write task." };
				} else {
					const ids = writable.map((t) => t.taskId).join(", ");
					return {
						ok: false,
						text: `Multiple active write tasks are open (${ids}); pass taskId explicitly to worktree({ action: "create", taskId: "..." }).`,
					};
				}
			}
			if (!bound) {
				return { ok: false, text: "Refused: creating an experimental scratch worktree requires an active write task." };
			}
			if (bound.readOnly) {
				return {
					ok: false,
					text: `Refused: task ${bound.taskId} is a read-only task and cannot create writable experimental worktrees.`,
				};
			}
			if (bound.state !== "active" || bound.reportedDone) {
				return {
					ok: false,
					text: `Refused: task ${bound.taskId} is ${bound.reportedDone ? "already delivered and awaiting review" : bound.state}; experimental worktrees can only be created while the task is active.`,
				};
			}
			const taskWt = this.host.worktreeOf(bound.taskId);
			const baseDir = taskWt && existsSync(taskWt.path) ? taskWt.path : undefined;
			const created = this.host.worktrees.createScratchWorktree({
				owner: actor.name,
				ownerGeneration: sender.generation ?? 1,
				ownerSessionFile: sender.sessionFile || undefined,
				department: sender.department,
				assigner: bound.assigner,
				ownerTaskId: bound.taskId,
				tag: event.tag,
				from: event.from,
				...(baseDir ? { baseDir } : {}),
			});
			if (!created.ok) return { ok: false, text: created.message };
			return {
				ok: true,
				text: created.message,
				details: {
					taskId: created.record.taskId,
					ownerTaskId: bound.taskId,
					branch: created.record.branch,
					path: created.record.path,
				},
			};
		}
		if (event.action === "drop") {
			if (event.taskId !== undefined && event.taskIds !== undefined) {
				return { ok: false, text: "Refused: worktree drop cannot combine taskId and taskIds in the same call." };
			}
			if (event.taskIds !== undefined) {
				const ids = [...new Set(event.taskIds.map((id) => String(id ?? "").trim()).filter(Boolean))];
				if (ids.length === 0) return { ok: false, text: "worktree drop taskIds must contain at least one non-empty taskId." };
				const results: Array<{ taskId: string; ok: boolean; message: string }> = [];
				for (const id of ids) {
					const dropped = this.host.worktrees.dropScratchWorktree(id, { owner: actor.name });
					results.push({ taskId: id, ok: dropped.ok, message: dropped.message });
				}
				const succeeded = results.filter((r) => r.ok).length;
				const failed = results.length - succeeded;
				const lines = [
					`Batch worktree drop: ${succeeded}/${results.length} succeeded${failed > 0 ? `, ${failed} failed` : ""}`,
					...results.map((r, idx) => `- [${idx + 1}] ${r.ok ? "OK" : "FAILED"} ${r.taskId} · ${r.message}`),
				];
				return {
					ok: failed === 0,
					text: lines.join("\n"),
					details: { action: "drop", taskIds: ids, succeeded, failed, results },
				};
			}
			const taskId = event.taskId?.trim();
			if (!taskId) return { ok: false, text: "worktree drop requires a taskId or taskIds" };
			const dropped = this.host.worktrees.dropScratchWorktree(taskId, { owner: actor.name });
			return { ok: dropped.ok, text: dropped.message };
		}
		return {
			ok: false,
			text: `Refused: workers may only use worktree actions list, show, create, or drop (got "${event.action}").`,
		};
	}

	private async executeMemberWorktree(
		actor: MemberIdentity,
		event: WorktreeEvent,
		options?: { fromRpc?: boolean },
	): Promise<MemberRpcReply & { stale?: boolean }> {
		const team = this.host.reload();
		const sender = team.members[actor.name];
		if (!sender || sender.name === "boss" || (sender.generation ?? 1) !== actor.generation) {
			return { ok: false, text: "Member session has expired or its generation is stale", stale: true };
		}
		if (sender.role !== "manager") {
			return this.handleWorkerWorktreeRequest(actor, sender, event);
		}
		const baseVerdict = authorize(team, {
			from: actor.name,
			action: "worktree",
			department: sender.department || undefined,
		});
		if (!baseVerdict.ok) {
			return { ok: false, text: baseVerdict.reason ?? "worktree refused" };
		}
		if (event.action === "create") {
			return {
				ok: false,
				text: 'Refused: managers use worktree({ action: "init" }) for the department main branch and create_task for isolated worker checkouts.',
			};
		}
		const dept = sender.department;
		if (event.action === "init") {
			const existingDeptWt = this.host.departmentWorktreeOf(dept);
			if (existingDeptWt && !existsSync(existingDeptWt.path)) {
				const staleWarn = await this.host.releaseWorktreeHolders(existingDeptWt.taskId);
				if (staleWarn) {
					return {
						ok: false,
						text: `The department main-branch directory of "${dept}" is gone and its old hold could not be released (if this session is still running, end the turn and retry worktree init): ${staleWarn}`,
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
						// Fire-and-forget keeps the RPC reply off the child's idle wait, but the outcome must not disappear: a timed-out cwd switch is exactly the
						// case where the member keeps a ghost shared lock on the new department worktree, so surface it instead of silently dropping the promise.
						void this.bindDeferredHome(actor, ensured.record, dept).catch((error: Error) => {
							this.host.onWarning(
								`${actor.name} could not switch into the department worktree (${ensured.record.path}): ${error.message}. Run worktree({ action: "init" }) again to retry the switch and release any stale hold.`,
							);
						});
					});
				}
				const note = alreadyBound
					? "\nThis session already resides in its department worktree; you can operate on the department main branch directly."
					: "\nThe department main branch is ready (you can dispatch isolated write tasks to this department's workers right away; your own session's write directory switches into the department worktree automatically after this turn).";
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
			const note = bindWarn ? `\n[NOTE] ${bindWarn}` : "\nYour session directory was switched into the department worktree; you can operate on the department main branch directly.";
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
						? `worktree not found: ${targetId}`
						: `Department "${dept}" has no main branch yet, so there is nothing to sync (call worktree({ action: "init" }) first if you need to write code).`,
				};
			}
			if (!isDepartmentWorktree(deptWt) || deptWt.department !== dept) {
				return { ok: false, text: `Refused: worktree sync can only sync the main branch of your own department "${dept}".` };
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
				// Worktrees of historical tasks handed over to this manager by department creation/transfer (original base in the root repo or a parent department): listed as visible and showable read-only.
				if (!isDepartmentWorktree(record)) {
					const taskRec = this.host.assignedTasks.get(record.taskId);
					if (taskRec && taskRec.assigner === actor.name) return true;
				}
				return false;
			});
			if (own.length === 0) {
				return { ok: true, text: `Your department "${dept}" and its direct child departments currently have no isolated worktrees.`, details: { count: 0 } };
			}
			const lines = own.map((r) => {
				const validity = inspectWorktreeValidity(r);
				const tag = validity.valid ? `[valid: ${validity.reason}]` : `[invalid: ${validity.reason}]`;
				const wtDept = this.host.resolveWorktreeDepartment(r);
				const kindTag = isDepartmentWorktree(r)
					? " [department main branch]"
					: isScratchWorktree(r)
						? ` [experimental scratch${r.ownerTaskId ? ` for ${r.ownerTaskId}` : ""}]`
						: "";
				const deptTag = wtDept && wtDept !== dept ? ` [${wtDept}]` : "";
				return `${r.taskId}${kindTag}${deptTag}  ${r.branch || "(no branch)"}  base ${r.base || "unknown"}  ${tag}  ${r.path}`;
			});
			return {
				ok: true,
				text: `Isolated worktrees of department "${dept}" (${own.length} total):\n${lines.join("\n")}`,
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
			return { ok: result.ok, text: modelText(result) };
		}
		if (event.finish === true && event.action !== "merge") {
			return { ok: false, text: 'Refused: finish=true is only supported with action: "merge".' };
		}
		if (event.items !== undefined && event.action !== "merge") {
			return { ok: false, text: 'Refused: items is only supported with action: "merge".' };
		}
		const selectorCount =
			(event.taskId !== undefined ? 1 : 0) +
			(event.taskIds !== undefined ? 1 : 0) +
			(event.items !== undefined ? 1 : 0);
		if (selectorCount > 1) {
			return { ok: false, text: "Refused: worktree cannot combine taskId, taskIds, and items in the same call; pick one." };
		}

		const inspectSingleManagerWorktree = (
			taskId: string,
			detail: "summary" | "full",
			showOpts?: Pick<WorktreeEvent, "files" | "include" | "offset" | "limit">,
		): { ok: boolean; text: string } => {
			const record = this.host.worktreeList().find((r) => r.taskId === taskId);
			if (!record) return { ok: false, text: `Task ${taskId} has no isolated checkout` };
			const wtDept = this.host.resolveWorktreeDepartment(record);
			const targetVerdict = authorize(team, {
				from: actor.name,
				action: "worktree",
				department: wtDept,
			});
			const transferredAssignedTask = Boolean(
				!isDepartmentWorktree(record) && this.host.assignedTasks.get(record.taskId)?.assigner === actor.name,
			);
			if (!targetVerdict.ok && !transferredAssignedTask) {
				return { ok: false, text: targetVerdict.reason ?? "worktree refused" };
			}
			const inspected = this.host.inspectWorktree(taskId, {
				detail,
				...(showOpts?.files !== undefined ? { files: showOpts.files } : {}),
				...(showOpts?.include !== undefined ? { include: showOpts.include } : {}),
				...(showOpts?.offset !== undefined ? { offset: showOpts.offset } : {}),
				...(showOpts?.limit !== undefined ? { limit: showOpts.limit } : {}),
			});
			const text = detail === "full" && inspected.diff ? `${inspected.message}\n\n${inspected.diff}` : inspected.message;
			return { ok: inspected.ok, text };
		};

		if (event.action === "show") {
			if (event.taskIds !== undefined) {
				if (event.files !== undefined || event.offset !== undefined || event.limit !== undefined) {
					return { ok: false, text: "Refused: files, offset, and limit are only supported with single taskId (not batch taskIds); batch show supports detail and include." };
				}
				const ids = [...new Set(event.taskIds.map((id) => String(id ?? "").trim()).filter(Boolean))];
				if (ids.length === 0) {
					return { ok: false, text: "worktree show taskIds must contain at least one non-empty taskId." };
				}
				const detail = event.detail ?? "summary";
				const results = ids.map((id) => ({
					taskId: id,
					...inspectSingleManagerWorktree(id, detail, {
						...(event.include !== undefined ? { include: event.include } : {}),
					}),
				}));
				const succeeded = results.filter((r) => r.ok).length;
				const failed = results.length - succeeded;
				const sections = results.map(
					(r, idx) => `=== [${idx + 1}/${results.length}] ${r.taskId} (${r.ok ? "OK" : "FAILED"}) ===\n${r.text}`,
				);
				return {
					ok: failed === 0,
					text: `Batch worktree show: ${succeeded}/${results.length} ok${failed > 0 ? `, ${failed} failed` : ""} (detail=${detail})\n\n${sections.join("\n\n")}`,
					details: { action: "show", detail, taskIds: ids, succeeded, failed, results },
				};
			}
			const taskId = event.taskId?.trim();
			if (!taskId) return { ok: false, text: "worktree show requires a taskId or taskIds" };
			return inspectSingleManagerWorktree(taskId, event.detail ?? "full", {
				...(event.files !== undefined ? { files: event.files } : {}),
				...(event.include !== undefined ? { include: event.include } : {}),
				...(event.offset !== undefined ? { offset: event.offset } : {}),
				...(event.limit !== undefined ? { limit: event.limit } : {}),
			});
		}

		const mergeSingleManagerWorktree = async (
			entry: { taskId: string; keepWorktree?: boolean; commit?: string },
			finish: boolean,
		): Promise<{ ok: boolean; text: string; finished: boolean; leftConflict: boolean }> => {
			const taskId = entry.taskId.trim();
			if (!taskId) return { ok: false, text: "worktree merge item requires a non-empty taskId", finished: false, leftConflict: false };
			const keepWorktree = entry.keepWorktree === true;
			const commit = entry.commit?.trim() || undefined;
			if (finish && (keepWorktree || commit)) {
				return {
					ok: false,
					text: "Refused: worktree merge cannot combine finish=true with keepWorktree or commit (incremental merge keeps the sub-department worktree open).",
					finished: false,
					leftConflict: false,
				};
			}
			const record = this.host.worktreeList().find((r) => r.taskId === taskId);
			if (!record) return { ok: false, text: `Task ${taskId} has no isolated checkout`, finished: false, leftConflict: false };
			const wtDept = this.host.resolveWorktreeDepartment(record);
			const targetVerdict = authorize(team, {
				from: actor.name,
				action: "worktree",
				department: wtDept,
			});
			const transferredAssignedTask = Boolean(
				!isDepartmentWorktree(record) && this.host.assignedTasks.get(record.taskId)?.assigner === actor.name,
			);
			if (!targetVerdict.ok && !transferredAssignedTask) {
				return { ok: false, text: targetVerdict.reason ?? "worktree refused", finished: false, leftConflict: false };
			}
			if (isScratchWorktree(record)) {
				return {
					ok: false,
					text: `Refused: ${record.taskId} is an experimental scratch worktree and cannot be merged directly; ask the worker to move desired changes into their task worktree, or drop the scratch worktree.`,
					finished: false,
					leftConflict: false,
				};
			}
			if (isDepartmentWorktree(record) && record.department === dept) {
				return {
					ok: false,
					text: `Refused: you cannot merge your own department main branch ${record.branch} into a parent main branch yourself; keep the work and call deliver for the superior to accept and merge.`,
					finished: false,
					leftConflict: false,
				};
			}
			const deptWt = this.host.departmentWorktreeOf(dept);
			if (!deptWt) {
				return {
					ok: false,
					text: `Refused: department "${dept}" has no main branch yet, so ${taskId} cannot be merged inside the department (if its base is the root main branch, hand the merge to a superior).`,
					finished: false,
					leftConflict: false,
				};
			}
			if (record.base !== deptWt.branch) {
				return {
					ok: false,
					text: `Refused: the base of ${taskId} is ${record.base || "unknown"}, not the "${dept}" department main branch ${deptWt.branch}; merging a parent main branch would overstep your authority, so it was refused — hand it to the owner of that base.`,
					finished: false,
					leftConflict: false,
				};
			}
			if (finish) {
				const finished = await this.host.finishTask(actor.name, taskId, {
					outcome: "done",
					merge: true,
					actorGeneration: actor.generation,
				});
				const leftConflict = !finished.ok && Boolean(pendingGitState(deptWt.path));
				return { ok: finished.ok, text: modelText(finished), finished: finished.ok, leftConflict };
			}
			// Go through the safe entry: release the sub-department manager's residency only after prechecks (subordinate dependencies etc.) pass; rebind automatically on failure.
			// Passing keepWorktree/commit on a sub-department branch promotes verified commits incrementally without evicting the sub-department manager or blocking open child worktrees.
			const merged = await this.host.settleWorktree(taskId, "merge", {
				targetDir: deptWt.path,
				requester: actor.name,
				...(keepWorktree ? { keepWorktree: true } : {}),
				...(commit ? { commit } : {}),
			});
			const leftConflict = !merged.ok && Boolean(pendingGitState(deptWt.path));
			return { ok: merged.ok, text: modelText(merged), finished: false, leftConflict };
		};

		if (event.action === "merge") {
			const finish = event.finish === true;
			if (event.items !== undefined || event.taskIds !== undefined) {
				let entries: Array<{ taskId: string; keepWorktree?: boolean; commit?: string }>;
				if (event.items !== undefined) {
					if (event.items.length === 0) {
						return { ok: false, text: "worktree merge items must be a non-empty array." };
					}
					const seen = new Set<string>();
					entries = [];
					for (const item of event.items) {
						const cleanId = String(item.taskId ?? "").trim();
						if (!cleanId) return { ok: false, text: "Every worktree merge item requires a non-empty taskId." };
						if (seen.has(cleanId)) return { ok: false, text: `Refused: duplicate taskId "${cleanId}" in worktree merge items.` };
						seen.add(cleanId);
						entries.push({
							taskId: cleanId,
							...(item.keepWorktree ?? event.keepWorktree ? { keepWorktree: true } : {}),
							...(item.commit ?? event.commit ? { commit: item.commit ?? event.commit } : {}),
						});
					}
				} else {
					const ids = [...new Set((event.taskIds ?? []).map((id) => String(id ?? "").trim()).filter(Boolean))];
					if (ids.length === 0) {
						return { ok: false, text: "worktree merge taskIds must contain at least one non-empty taskId." };
					}
					entries = ids.map((id) => ({
						taskId: id,
						...(event.keepWorktree ? { keepWorktree: true } : {}),
						...(event.commit ? { commit: event.commit } : {}),
					}));
				}
				let conflictBlocker: string | undefined;
				const results: Array<{ taskId: string; ok: boolean; skipped?: boolean; finished?: boolean; message: string }> = [];
				for (const entry of entries) {
					if (conflictBlocker) {
						results.push({
							taskId: entry.taskId,
							ok: false,
							skipped: true,
							message: `skipped: stopped after ${conflictBlocker} left a merge conflict in department "${dept}"'s worktree; resolve or abort it first, then merge remaining item(s).`,
						});
						continue;
					}
					const res = await mergeSingleManagerWorktree(entry, finish);
					if (!res.ok && res.leftConflict) conflictBlocker = entry.taskId;
					results.push({
						taskId: entry.taskId,
						ok: res.ok,
						...(res.finished ? { finished: true } : {}),
						message: res.text,
					});
				}
				const succeeded = results.filter((r) => r.ok).length;
				const skipped = results.filter((r) => r.skipped).length;
				const failed = results.length - succeeded - skipped;
				const lines = [
					`Batch worktree merge${finish ? " + finish" : ""}: ${succeeded}/${results.length} succeeded${failed > 0 ? `, ${failed} failed` : ""}${skipped > 0 ? `, ${skipped} skipped` : ""}`,
					...results.map((r, idx) => {
						const tag = r.ok ? "OK" : r.skipped ? "SKIPPED" : "FAILED";
						return `- [${idx + 1}] ${tag} ${r.taskId} · ${r.message}`;
					}),
				];
				return {
					ok: failed === 0 && skipped === 0,
					text: lines.join("\n"),
					details: { action: "merge", finish, total: results.length, succeeded, failed, skipped, results },
				};
			}
			const taskId = event.taskId?.trim();
			if (!taskId) return { ok: false, text: "worktree merge requires taskId, taskIds, or items" };
			const res = await mergeSingleManagerWorktree(
				{
					taskId,
					...(event.keepWorktree ? { keepWorktree: true } : {}),
					...(event.commit ? { commit: event.commit } : {}),
				},
				finish,
			);
			return { ok: res.ok, text: res.text };
		}

		// action === "drop"
		const dropSingleManagerWorktree = async (taskId: string): Promise<{ ok: boolean; text: string }> => {
			const record = this.host.worktreeList().find((r) => r.taskId === taskId);
			if (!record) return { ok: false, text: `Task ${taskId} has no isolated checkout` };
			const wtDept = this.host.resolveWorktreeDepartment(record);
			const targetVerdict = authorize(team, {
				from: actor.name,
				action: "worktree",
				department: wtDept,
			});
			if (!targetVerdict.ok) {
				return { ok: false, text: targetVerdict.reason ?? "worktree refused" };
			}
			if (isDepartmentWorktree(record) && record.department === dept) {
				return {
					ok: false,
					text: `Refused: you cannot drop your own department main-branch worktree ${record.taskId} while your session is running; to clean up, finish this department's tasks and hand acceptance/merge or drop to a superior.`,
				};
			}
			const dropped = await this.host.settleWorktree(taskId, "drop", isScratchWorktree(record) ? { force: true } : undefined);
			return { ok: dropped.ok, text: modelText(dropped) };
		};
		if (event.taskIds !== undefined) {
			const ids = [...new Set(event.taskIds.map((id) => String(id ?? "").trim()).filter(Boolean))];
			if (ids.length === 0) return { ok: false, text: "worktree drop taskIds must contain at least one non-empty taskId." };
			const results: Array<{ taskId: string; ok: boolean; message: string }> = [];
			for (const id of ids) {
				const res = await dropSingleManagerWorktree(id);
				results.push({ taskId: id, ok: res.ok, message: res.text });
			}
			const succeeded = results.filter((r) => r.ok).length;
			const failed = results.length - succeeded;
			const lines = [
				`Batch worktree drop: ${succeeded}/${results.length} succeeded${failed > 0 ? `, ${failed} failed` : ""}`,
				...results.map((r, idx) => `- [${idx + 1}] ${r.ok ? "OK" : "FAILED"} ${r.taskId} · ${r.message}`),
			];
			return {
				ok: failed === 0,
				text: lines.join("\n"),
				details: { action: "drop", taskIds: ids, succeeded, failed, results },
			};
		}
		const taskId = event.taskId?.trim();
		if (!taskId) return { ok: false, text: "worktree drop requires a taskId or taskIds" };
		return dropSingleManagerWorktree(taskId);
	}

	/**
	 * Apply a deferred `worktree init` residency only if the reply window did not restructure the member away.
	 *
	 * The `setImmediate` gap can span an org change (`appointManager` demoting the starter while the new manager takes the department). A stale
	 * record must not outlive that: bind only when the same generation is still the incumbent manager of that very department main branch, otherwise
	 * the latest roster's own rebind/residency owns the binding (the old checkout is released by `reconcileHomeBinding`).
	 */
	private async bindDeferredHome(actor: MemberIdentity, record: WorktreeRecord, dept: string): Promise<void> {
		if (!this.deferredHomeCurrent(actor, record, dept)) return;
		// The coordinator resets an older binding before switching in; an org change landing inside that await is exactly the stale window,
		// so carry the same check across the boundary and let it re-verify before taking the new lock.
		const guarded = { ...record, stillCurrent: (): boolean => this.deferredHomeCurrent(actor, record, dept) };
		const warn = await this.host.bindMemberWorktree(actor.name, guarded);
		if (warn) this.host.onWarning(`${actor.name} could not switch into the department worktree (${record.path}): ${warn}`);
	}

	/** Whether the deferred reply is still the incumbent manager of that very department main branch (fresh disk snapshot, never a stale snapshot). */
	private deferredHomeCurrent(actor: MemberIdentity, record: WorktreeRecord, dept: string): boolean {
		// A disk read failure keeps only an in-memory snapshot that may already be outdated: skip rather than bind on an unverified position.
		try {
			this.host.reload();
		} catch {
			return false;
		}
		const latest = this.host.team.members[actor.name];
		const home = this.host.homeWorktreeOf(actor.name);
		return Boolean(
			latest &&
				latest.name !== "boss" &&
				(latest.generation ?? 1) === actor.generation &&
				latest.department?.trim() === dept &&
				home &&
				home.taskId === record.taskId &&
				home.path === record.path,
		);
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
			return { ok: false, text: "Member session has expired or its generation is stale", stale: true };
		}
		const verdict = authorize(team, { from: actor.name, action: "dept" });
		if (!verdict.ok) {
			return { ok: false, text: verdict.reason ?? "dept refused" };
		}
		if (event.action === "create") {
			const deptName = (event.name ?? event.department ?? "").trim();
			const manager = (event.manager ?? "").trim();
			if (!deptName || !manager) {
				return { ok: false, text: "dept create requires a child department name (name) and a manager" };
			}
			const result = await this.host.createDepartment(deptName, manager, {
				parent: sender.department,
				members: event.members,
				actor: actor.name,
				...(event.temporary !== undefined ? { temporary: event.temporary } : {}),
			});
			return { ok: result.ok, text: result.message, ...(result.department ? { details: { department: result.department } } : {}) };
		}
		if (event.action === "move") {
			const targetDept = (event.department ?? event.name ?? "").trim();
			const members = Array.isArray(event.members) ? event.members : [];
			if (!targetDept || members.length === 0) {
				return { ok: false, text: "dept move requires a target department (department) and a member list (members)" };
			}
			const result = await this.host.moveMembers(targetDept, members, { actor: actor.name });
			return { ok: result.ok, text: modelText(result), ...(result.moved ? { details: { moved: result.moved } } : {}) };
		}
		if (event.action === "dissolve") {
			const targetDept = (event.department ?? event.name ?? "").trim();
			if (!targetDept) {
				return { ok: false, text: "dept dissolve requires the name (department) of a direct empty child department" };
			}
			const result = await this.host.dissolveEmptyDepartment(targetDept, { actor: actor.name });
			return { ok: result.ok, text: result.message, ...(result.department ? { details: { department: result.department } } : {}) };
		}
		const targetDept = (event.department ?? event.name ?? "").trim();
		const manager = (event.manager ?? "").trim();
		if (!targetDept || !manager) {
			return { ok: false, text: "dept lead requires a direct child department (department) and a new manager" };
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
			await this.replyToManager(actor, `Request failed: ${(error as Error).message}`);
		}
	}

	private async executeDelegate(
		actor: MemberIdentity,
		event: DelegateEvent,
		options?: { fromRpc?: boolean },
	): Promise<MemberRpcReply & { stale?: boolean }> {
		// One roster read for the whole delegate: authorization, target lookup and the ledger write must all see the same generation (a same-name
		// rehire between two reads would let the old session dispatch on behalf of a member that no longer exists).
		const team = this.host.reload();
		const manager = team.members[actor.name];
		if (!manager || manager.name === "boss" || (manager.generation ?? 1) !== actor.generation) {
			return { ok: false, text: "Member session has expired or its generation is stale", stale: true };
		}
		// `hire: []` is an explicit empty hire request, not "no hire passed": the old implementation judged by length and fell into the create-task branch,
		// silently turning an empty hire + task into a task. Reject before semantic dispatch so the RPC and single-way event entries behave the same.
		if (event.hire !== undefined && event.hire.length === 0) {
			return { ok: false, text: "Refused: hire cannot be an empty array; name at least one member, or drop hire and use target + task instead." };
		}
		// `fire: []` is likewise an explicit empty fire request, not "no fire passed": without this check it falls into the create-task branch
		// and is judged against the empty sentinel target instead of telling the caller to name at least one member.
		if (event.fire !== undefined && event.fire.length === 0) {
			return { ok: false, text: "Refused: fire cannot be an empty array; name at least one member to fire." };
		}
		if (event.hire?.length) {
			const department = manager.department;
			const result = await this.host.hire(
				event.hire.map((member) => {
					const targetDept = member.department?.trim() || department;
					const explicitParent = member.parentDepartment?.trim();
					const parentDepartment = explicitParent || (targetDept !== department ? department : undefined);
					return {
						name: member.name,
						...(member.codename !== undefined ? { codename: member.codename } : {}),
						...(member.persona !== undefined ? { persona: member.persona } : {}),
						...(member.cloneFrom !== undefined ? { cloneFrom: member.cloneFrom } : {}),
						...(member.cloneFocus !== undefined ? { cloneFocus: member.cloneFocus } : {}),
						...(member.temporary !== undefined ? { temporary: member.temporary } : {}),
						...(member.departmentTemporary !== undefined ? { departmentTemporary: member.departmentTemporary } : {}),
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
			const targets = event.fire.map((name) => locate(team, name));
			for (const name of event.fire) {
				const verdict = authorize(team, { from: actor.name, action: "fire", target: name });
				if (!verdict.ok) {
					return { ok: false, text: verdict.reason ?? "fire refused" };
				}
			}
			const result = await this.host.fire(targets.map((target) => target!.name), actor.name);
			return { ok: result.ok, text: result.message };
		}

		if (event.tasks !== undefined) {
			if (event.tasks.length === 0) {
				return { ok: false, text: "Refused: create_task tasks must be a non-empty array." };
			}
			let plan: { order: number[]; keyToIndex: Map<string, number> };
			try {
				plan = planBatchDependencyOrder(event.tasks);
			} catch (error) {
				return { ok: false, text: (error as Error).message };
			}
			const resultsByIndex = new Array<{
				index: number;
				key?: string;
				target: string;
				ok: boolean;
				codename?: string;
				taskId?: string;
				reportPath?: string;
				waitingDependency?: boolean;
				unmetDependencies?: TaskDependency[];
				followUpOf?: string;
				findingRef?: string;
				sourceClosed?: boolean;
				warnings?: string[];
				parallelNotes?: string[];
				text: string;
			}>(event.tasks.length);
			const resolvedKeys = new Map<string, string>();
			const failedKeys = new Map<string, string>();
			for (const i of plan.order) {
				const rawItem = event.tasks[i]!;
				const itemKey = rawItem.key?.trim() || undefined;
				const itemTarget = String(rawItem.target ?? "").trim();
				const itemGoal = String(rawItem.goal ?? rawItem.task ?? "");
				const itemReviewOf = rawItem.reviewOf?.trim() || undefined;
				if (!itemTarget) {
					const fail = { index: i, ...(itemKey ? { key: itemKey } : {}), target: "", ok: false, text: "create_task requires a non-empty target." };
					resultsByIndex[i] = fail;
					if (itemKey) failedKeys.set(itemKey, fail.text);
					continue;
				}
				if (!itemGoal.trim() && !itemReviewOf) {
					const fail = { index: i, ...(itemKey ? { key: itemKey } : {}), target: itemTarget, ok: false, text: "create_task requires a non-empty goal (or reviewOf)." };
					resultsByIndex[i] = fail;
					if (itemKey) failedKeys.set(itemKey, fail.text);
					continue;
				}
				let failedUpstream: string | undefined;
				const resolvedDeps: TaskDependency[] | undefined = rawItem.dependsOn?.map((dep) => {
					const ref = dep.taskId.trim();
					if (failedKeys.has(ref)) {
						failedUpstream = `upstream batch key "${ref}" failed (${failedKeys.get(ref)})`;
						return dep;
					}
					const mapped = resolvedKeys.get(ref);
					return mapped ? { taskId: mapped, condition: dep.condition } : dep;
				});
				if (failedUpstream) {
					const fail = { index: i, ...(itemKey ? { key: itemKey } : {}), target: itemTarget, ok: false, text: `create_task skipped: ${failedUpstream}.` };
					resultsByIndex[i] = fail;
					if (itemKey) failedKeys.set(itemKey, fail.text);
					continue;
				}
				const item = resolvedDeps ? { ...rawItem, dependsOn: resolvedDeps } : rawItem;
				const liveTeam = this.host.reload();
				const liveManager = liveTeam.members[actor.name];
				if (!liveManager || liveManager.name === "boss" || (liveManager.generation ?? 1) !== actor.generation) {
					return { ok: false, text: "Member session has expired or its generation is stale", stale: true };
				}
				try {
					const single = await this.delegateSingleTask(actor, liveManager, liveTeam, item);
					const rec = {
						index: i,
						...(itemKey ? { key: itemKey } : {}),
						target: typeof single.details?.target === "string" ? single.details.target : itemTarget,
						ok: single.ok,
						...(typeof single.details?.codename === "string" ? { codename: single.details.codename } : {}),
						...(typeof single.details?.taskId === "string" ? { taskId: single.details.taskId } : {}),
						...(typeof single.details?.reportPath === "string" ? { reportPath: single.details.reportPath } : {}),
						...(single.details?.waitingDependency === true ? { waitingDependency: true } : {}),
						...(Array.isArray(single.details?.unmetDependencies)
							? { unmetDependencies: single.details.unmetDependencies as TaskDependency[] }
							: {}),
						...(typeof single.details?.followUpOf === "string" ? { followUpOf: single.details.followUpOf } : {}),
						...(typeof single.details?.findingRef === "string" ? { findingRef: single.details.findingRef } : {}),
						...(single.details?.sourceClosed === true ? { sourceClosed: true } : {}),
						...(Array.isArray(single.details?.warnings) ? { warnings: single.details.warnings as string[] } : {}),
						...(Array.isArray(single.details?.parallelNotes) ? { parallelNotes: single.details.parallelNotes as string[] } : {}),
						text: single.text,
					};
					resultsByIndex[i] = rec;
					if (itemKey) {
						if (rec.ok && rec.taskId) resolvedKeys.set(itemKey, rec.taskId);
						else failedKeys.set(itemKey, rec.text);
					}
				} catch (error) {
					const fail = {
						index: i,
						...(itemKey ? { key: itemKey } : {}),
						target: itemTarget,
						ok: false,
						text: `create_task failed: ${(error as Error).message}`,
					};
					resultsByIndex[i] = fail;
					if (itemKey) failedKeys.set(itemKey, fail.text);
				}
			}
			const results = resultsByIndex;
			const succeeded = results.filter((r) => r.ok).length;
			const failed = results.length - succeeded;
			const taskIds = results.filter((r) => r.ok && r.taskId).map((r) => r.taskId!);
			const lines = [
				`Batch create_task: ${succeeded}/${results.length} succeeded${failed > 0 ? `, ${failed} failed` : ""}`,
				...results.map((r) => {
					if (r.ok) {
						const keyPart = r.key ? ` [${r.key}]` : "";
						const followPart = r.followUpOf
							? ` (followUpOf=${r.followUpOf}${r.findingRef ? ` ${r.findingRef}` : ""}${r.sourceClosed ? ", source closed" : ""})`
							: "";
						const waitPart = r.waitingDependency
							? ` (waiting on: ${formatDependencySummary(r.unmetDependencies ?? [])})`
							: "";
						const warnPart = r.warnings?.length ? ` [Potential write overlap: ${r.warnings.join("; ")}]` : "";
						const parallelPart = r.parallelNotes?.length ? ` [Same-file parallel (disjoint symbols): ${r.parallelNotes.join("; ")}]` : "";
						return `- [${r.index + 1}]${keyPart} OK ${r.codename ?? r.target} · taskId=${r.taskId}${followPart}${waitPart}${warnPart}${parallelPart}`;
					}
					return `- [${r.index + 1}] FAILED ${r.target || "(empty)"} · ${r.text}`;
				}),
			];
			return {
				ok: failed === 0,
				text: lines.join("\n"),
				details: {
					batch: true,
					total: results.length,
					succeeded,
					failed,
					taskIds,
					results,
				},
			};
		}

		return this.delegateSingleTask(actor, manager, team, event);
	}

	private async delegateSingleTask(
		actor: MemberIdentity,
		manager: Member,
		team: ReturnType<RuntimeHost["reload"]>,
		item: {
			target: string;
			task: string;
			title?: string;
			parentTaskId?: string;
			reviewOf?: string;
			followUpOf?: string;
			findingRef?: string;
			closeSource?: boolean;
			dependsOn?: TaskDependency[];
			acceptance?: TaskAcceptanceSpec;
			goal?: string;
			files?: string[];
			writeScope?: WriteScopeEntry[];
			context?: string;
			boundaries?: string[] | string;
			verify?: string;
			isolate?: boolean;
			readOnly?: boolean;
		},
	): Promise<MemberRpcReply> {
		const verdict = authorize(team, { from: actor.name, action: "create_task", target: item.target });
		const target = verdict.ok ? locate(team, item.target) : undefined;
		if (!target) {
			return { ok: false, text: verdict.reason ?? "create_task refused" };
		}
		if (item.readOnly && item.isolate) {
			return { ok: false, text: "create_task cannot set both readOnly: true and isolate: true (a read-only analysis task gets no isolated worktree; pick one)." };
		}
		if (item.readOnly && hasWriteScopeEntries(item.writeScope)) {
			return { ok: false, text: "create_task cannot set both readOnly: true and writeScope (a read-only task cannot edit repository files; omit writeScope or drop readOnly)." };
		}
		const reviewOf = item.reviewOf?.trim() || undefined;
		const followUpOf = item.followUpOf?.trim() || undefined;
		const findingRef = item.findingRef?.trim() || undefined;
		const closeSource = item.closeSource === true;
		const dependsOn = item.dependsOn?.length ? item.dependsOn : undefined;
		const acceptance = item.acceptance;
		const brief = item.title || item.parentTaskId || reviewOf || followUpOf || findingRef || closeSource || dependsOn || acceptance || item.files || item.writeScope || item.context || item.boundaries || item.verify || item.isolate || item.readOnly
			? {
				...(item.title !== undefined ? { title: item.title } : {}),
				...(item.parentTaskId?.trim() ? { parentTaskId: item.parentTaskId.trim() } : {}),
				...(reviewOf ? { reviewOf } : {}),
				...(followUpOf ? { followUpOf } : {}),
				...(findingRef ? { findingRef } : {}),
				...(closeSource ? { closeSource: true } : {}),
				...(dependsOn ? { dependsOn } : {}),
				...(acceptance ? { acceptance } : {}),
				files: item.files,
				...(item.writeScope !== undefined ? { writeScope: item.writeScope } : {}),
				context: item.context,
				boundaries: item.boundaries,
				verify: item.verify,
				...(item.isolate ? { isolate: true } : {}),
				...(item.readOnly ? { readOnly: true } : {}),
			}
			: undefined;
		const goal = item.goal ?? item.task ?? "";
		const result = await this.host.createTask(target.name, goal, manager.name, undefined, brief, actor.generation);
		const warn = result.warnings?.length ? `\n[Potential write overlap]\n${result.warnings.map((w) => `- ${w}`).join("\n")}` : "";
		const parallel = result.parallelNotes?.length
			? `\n[Same-file parallel (disjoint symbols)]\n${result.parallelNotes.map((n) => `- ${n}`).join("\n")}`
			: "";
		const reverseTask = this.host.assignedTasksOf(manager.name).find((t) => t.assigner === target.name);
		const loopHint = reverseTask
			? `\nHint: you hold task ${reverseTask.taskId} dispatched by ${target.codename}; if this was meant to deliver your result to them, call deliver({ taskId: "${reverseTask.taskId}", summary, ... }) directly next time.`
			: "";
		const followUpTag = result.followUpOf
			? `; followUpOf=${result.followUpOf}${result.findingRef ? ` (${result.findingRef})` : ""}${result.sourceClosed ? ", source closed" : ""}`
			: "";
		const createdText = result.waitingDependency
			? `Queued task for ${target.codename} (task ${result.taskId}${followUpTag}; waiting on: ${formatDependencySummary(result.unmetDependencies ?? result.dependsOn ?? [])}).${warn}${parallel}${loopHint}`
			: result.reviewOf
				? `Created review task for ${target.codename} (task ${result.taskId}; reviewOf=${result.reviewOf}${result.reviewOfVersion ? ` v${result.reviewOfVersion}` : ""}, auto-closes on deliver).${warn}${parallel}${loopHint}`
				: `Created task for ${target.codename} (task ${result.taskId}${followUpTag}).${warn}${parallel}${loopHint}`;
		return {
			ok: true,
			text: createdText,
			details: {
				taskId: result.taskId,
				target: result.target,
				codename: target.codename,
				reportPath: result.reportPath,
				...(result.reviewOf ? { reviewOf: result.reviewOf } : {}),
				...(result.reviewOfVersion !== undefined ? { reviewOfVersion: result.reviewOfVersion } : {}),
				...(result.followUpOf ? { followUpOf: result.followUpOf } : {}),
				...(result.findingRef ? { findingRef: result.findingRef } : {}),
				...(result.sourceClosed ? { sourceClosed: true } : {}),
				...(result.waitingDependency ? { waitingDependency: true } : {}),
				...(result.unmetDependencies?.length ? { unmetDependencies: result.unmetDependencies } : {}),
				...(result.warnings?.length ? { warnings: result.warnings } : {}),
				...(result.parallelNotes?.length ? { parallelNotes: result.parallelNotes } : {}),
			},
		};
	}

	async handleMemberRpc(
		actor: MemberIdentity,
		request: Exclude<MemberRpcPayload, { kind: "note" }>,
	): Promise<MemberRpcReply> {
		try {
			switch (request.kind) {
				case "deliver": {
					const member = this.host.reload().members[actor.name];
					if (!member) return { ok: false, text: `Deliverable refused: no member named ${actor.name} in this team.` };
					if (member.generation !== actor.generation) {
						return { ok: false, text: `Deliverable refused: generation ${actor.generation} is stale (the current generation is ${member.generation}); nothing was recorded.` };
					}
					const outcome = this.deliverDeliverable(member, request);
					if (!outcome.ok) return { ok: false, text: outcome.text, details: { ...(outcome.version !== undefined ? { version: outcome.version } : {}) } };
					return {
						ok: true,
						text: `Delivered v${outcome.version} (${outcome.bodyChars} chars, ${outcome.inline ? "inline" : "versioned file"}) for task ${request.taskId}${outcome.replayed ? " (the identical deliverable was already committed, so this was recognized as a retry and nothing was rewritten)" : ""}`,
						details: {
							version: outcome.version,
							bodyChars: outcome.bodyChars,
							inline: outcome.inline,
							...(outcome.renumbered ? { renumbered: true, expectedVersion: outcome.expectedVersion } : {}),
						...(outcome.replayed ? { replayed: true } : {}),
						},
					};
				}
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
				case "plan": {
					const { stale: _s, ...reply } = this.executeMemberPlan(actor, request);
					return reply;
				}
				case "bg_task": {
					const res = this.host.runBgTask(
						actor.name,
						{
							...(request.action ? { action: request.action } : {}),
							...(request.command !== undefined ? { command: request.command } : {}),
							...(request.id !== undefined ? { id: request.id } : {}),
							...(request.label !== undefined ? { label: request.label } : {}),
							...(request.taskId !== undefined ? { taskId: request.taskId } : {}),
							...(request.timeoutSeconds !== undefined ? { timeoutSeconds: request.timeoutSeconds } : {}),
							...(request.tailLines !== undefined ? { tailLines: request.tailLines } : {}),
						},
						actor.generation,
					);
					const resolvedAction = request.action ?? (request.command ? "start" : "list");
					return {
						ok: res.ok,
						text: res.text,
						details: {
							bgTaskAction: resolvedAction,
							...(res.task ? { checkId: res.task.id, bgTaskStatus: res.task.status } : {}),
							...(res.runningIds ? { runningIds: res.runningIds } : {}),
						},
					};
				}
			}
		} catch (error) {
			return { ok: false, text: `Request failed: ${(error as Error).message}` };
		}
	}

	async replyToManager(actor: MemberIdentity, text: string): Promise<void> {
		const member = this.host.reload().members[actor.name];
		if (!member || this.host.stopped || this.host.stoppingMembers.has(actor.name) || member.generation !== actor.generation) return;
		const payload = messageFrom("steward", text);
		// A paused member is not delivered to directly (that would wake it out of the pause); but the receipt must not be dropped with a bare return as the old
		// implementation did: write the department handover book first and let replayHandovers replay it as-is after resume.
		if (this.host.pausedTarget(member.name)) {
			const saved = this.persistManagerReceipt(member, payload, true);
			if (!saved) {
				this.host.onWarning(`receipt delivery failed (${member.codename}): the member is paused and no department handover book can hold it, so the receipt was not persisted`);
			}
			return;
		}
		try {
			await this.host.pool.insert(member.name, payload);
		} catch (error) {
			// A failing `pool.insert` must not be swallowed silently: keep both the receipt body and the error reason on record and try the handover book,
			// so that after a process restart replayHandovers can still deliver it to the recipient.
			const saved = this.persistManagerReceipt(member, payload, false);
			this.host.onWarning(
				`receipt delivery failed (${member.codename}): ${(error as Error).message}${saved ? "; saved to the department handover book and replayed after restart" : "; no department handover book to fall back on, so the receipt was not persisted"}`,
			);
		}
	}

	/** Writes a manager-side receipt into the department handover book; returns whether a writable department was actually found. */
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
