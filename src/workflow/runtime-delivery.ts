import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { upOf } from "../prompts/roles.js";
import { RackNotSentError } from "../rack/host.js";
import { waitBarrierOwnedBy, type MemberRpcPayload, type MemberRpcReply } from "../rack/rack-protocol.js";
import { departmentBy, departmentOf } from "../team/department.js";
import { writeJsonAtomic } from "../team/team.js";
import type { BossDelivery, Member, MemberStatus } from "../team/types.js";
import { formatDependencySummary } from "./task-deps.js";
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
import { formatDuration } from "./metrics.js";
import {
	readDeliverableDocumentBody,
	verifyDeliverableFile,
	type DeliverableFields,
} from "./deliverable.js";
import { clipText } from "./report.js";
import {
	deliverDeliverableForHost,
	deliverReportForHost,
	markDeliverableReceiptDoneForHost,
	type DeliverOutcome,
	type SubmissionHooks,
} from "./delivery/submission.js";
export type { DeliverOutcome };
import {
	executeDelegateForHost,
	handleDelegateForHost,
	handleMemberBoardForHost,
	handleMemberDeptForHost,
	handleMemberFinishTaskForHost,
	handleMemberPlanForHost,
	handleMemberReworkTaskForHost,
	handleMemberRpcForHost,
	handleMemberTalkForHost,
	handleMemberUpdateTaskForHost,
	handleMemberWorktreeForHost,
	replyToManagerForHost,
} from "./delivery/member-rpc.js";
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
import { planCounts } from "./task-plan.js";
import { readTasks, type StoredTask } from "./task-journal.js";
import { formatBarrierBatch, resolveWaitMode, type BufferedReceipt, type WaitEventType, type WaitRequest } from "./wait-barrier.js";
import { fastWorktreeConflictMarker, isDepartmentWorktree } from "./worktree.js";

/** Where a receipt actually went: `delivered`=handed to the session or buffered, `handover`=recipient unreachable, written to the department handover book, `unroutable`=not even the handover book could be written. */
/**
 * `delivered`=handed to the durable sink in this call, `parked`=still owed by an in-memory copy (boss queue while running, merge refill, batcher),
 * `handover`=recipient unreachable and written to the department handover book, `unroutable`=nothing could take it.
 */
export type ReceiptDelivery = "delivered" | "parked" | "handover" | "unroutable";

export interface ReceiptMeta {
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

	private submissionHooks(): SubmissionHooks {
		return {
			deliverBarrierRelease: (entry, taskId) => this.deliverBarrierRelease(entry, taskId),
			announceToBoss: (text, urgent, meta) => this.announceToBoss(text, urgent, meta),
			deliverReceipt: (route, text, meta) => this.deliverReceipt(route, text, meta),
			evictStaleNotificationsForTask: (taskId) => this.evictStaleNotificationsForTask(taskId),
			deliverSuperiorFollowUp: (owner, item) => this.deliverSuperiorFollowUp(owner, item),
			filterLiveBarrierReceipts: (owner, collected) => this.filterLiveBarrierReceipts(owner, collected),
			barrierReceiptsDone: (collected) => this.barrierReceiptsDone(collected),
			filterLiveNotifications: (owner, items) => this.filterLiveNotifications(owner, items),
			markReceiptsDoneFor: (items) => this.markReceiptsDoneFor(items),
			coalesceConfig: () => this.coalesceConfig(),
			scheduleIdleSteerFlush: (owner) => this.scheduleIdleCoalesce(owner, () => this.flushManagerIdleSteers(owner)),
			decorateOutboundPayload: (owner, payload) => this.decorateOutboundPayload(owner, payload),
		};
	}

	deliverDeliverable(sender: Member, event: DeliverEvent): DeliverOutcome {
		return deliverDeliverableForHost(this.host, this.submissionHooks(), sender, event);
	}

	deliverReport(
		sender: Member,
		event: ReportEvent,
		deliverable?: { fields: DeliverableFields; body: string; expectedVersion?: number },
		outcome?: { value?: DeliverOutcome },
	): void {
		deliverReportForHost(this.host, this.submissionHooks(), sender, event, deliverable, outcome);
	}

	private markDeliverableReceiptDone(taskId: string, version?: number): void {
		markDeliverableReceiptDoneForHost(this.host, taskId, version);
	}

	private memberRpcHooks() {
		return {
			deliverDeliverable: (member: Member, req: DeliverEvent) => this.deliverDeliverable(member, req),
			replyToManager: (actor: MemberIdentity, text: string) => this.replyToManager(actor, text),
		};
	}

	handleMemberTalk(actor: MemberIdentity, event: TalkEvent): Promise<void> {
		return handleMemberTalkForHost(this.host, this.memberRpcHooks(), actor, event);
	}

	handleMemberReworkTask(actor: MemberIdentity, event: ReworkTaskEvent): Promise<void> {
		return handleMemberReworkTaskForHost(this.host, this.memberRpcHooks(), actor, event);
	}

	handleMemberFinishTask(actor: MemberIdentity, event: FinishTaskEvent): Promise<void> {
		return handleMemberFinishTaskForHost(this.host, this.memberRpcHooks(), actor, event);
	}

	handleMemberUpdateTask(actor: MemberIdentity, event: UpdateTaskEvent): Promise<void> {
		return handleMemberUpdateTaskForHost(this.host, this.memberRpcHooks(), actor, event);
	}

	handleMemberPlan(actor: MemberIdentity, event: PlanEvent): void {
		handleMemberPlanForHost(this.host, this.memberRpcHooks(), actor, event);
	}

	handleMemberBoard(actor: MemberIdentity, event: BoardEvent): Promise<void> {
		return handleMemberBoardForHost(this.host, this.memberRpcHooks(), actor, event);
	}

	handleMemberWorktree(actor: MemberIdentity, event: WorktreeEvent): Promise<void> {
		return handleMemberWorktreeForHost(this.host, this.memberRpcHooks(), actor, event);
	}

	handleMemberDept(actor: MemberIdentity, event: DeptEvent): Promise<void> {
		return handleMemberDeptForHost(this.host, this.memberRpcHooks(), actor, event);
	}

	handleDelegate(actor: MemberIdentity, event: DelegateEvent): Promise<void> {
		return handleDelegateForHost(this.host, this.memberRpcHooks(), actor, event);
	}

	/** @internal White-box test compatibility wrapper (delegates to `src/workflow/delivery/member-rpc.ts`). */
	executeDelegate(
		actor: MemberIdentity,
		event: DelegateEvent,
		options?: { fromRpc?: boolean },
	): Promise<MemberRpcReply & { stale?: boolean }> {
		return executeDelegateForHost(this.host, actor, event, options);
	}

	handleMemberRpc(
		actor: MemberIdentity,
		request: Exclude<MemberRpcPayload, { kind: "note" }>,
	): Promise<MemberRpcReply> {
		return handleMemberRpcForHost(this.host, this.memberRpcHooks(), actor, request);
	}

	replyToManager(actor: MemberIdentity, text: string): Promise<void> {
		return replyToManagerForHost(this.host, actor, text);
	}
}
