import { existsSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { ProjectBusyError, withStateLock } from "../project/lock.js";
import { RackNotSentError } from "../rack/host.js";
import type { MemberRpcPayload, MemberRpcReply } from "../rack/rack-protocol.js";
import { departmentBy, departmentOf } from "../team/department.js";
import { writeJsonAtomic } from "../team/team.js";
import type { BossDelivery, Member, MemberStatus } from "../team/types.js";
import { resolveTaskGoal } from "./brief.js";
import {
	createTailAlertWake,
	extractReceiptPayloadContext,
	FooterDeltaTracker,
	formatCapacityLine,
	formatDecisionsQueue,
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
	type ReceiptPayloadContext,
} from "./capacity.js";
import { departmentOfVacated, loadHandover, push as pushHandover } from "./handover.js";
import { isWorkflowQuiescent } from "./graph-model.js";
import { readWorkflowLedgerStrict } from "./graph-store.js";
import { formatDuration } from "./metrics.js";
import { incrementOpsCounters } from "./ops-counters.js";
import { readRegularFileSync } from "./safe-read-file.js";
import { classifyWorkflowStepRow, computeActorReadScope } from "./wf-read-model.js";
import { collectActiveWorkflowOwners, computeOwnedWorkflowLoad } from "./wf-snapshot.js";
import {
	IDLE_COALESCE_MAX_MS,
	isNotificationStillValid,
	mergeFollowUpTexts,
	pruneQueuedNotification,
	type NotificationGuard,
	type NotificationWorkflowStateView,
	type QueuedFollowUp,
} from "./followup-batch.js";
import {
	readDeliverableDocumentBody,
	verifyDeliverableFile,
	type DeliverableFields,
} from "./deliverable.js";
import { clipText } from "./report.js";
import {
	armWaitBarrierForHost,
	checkBossWaitForHost,
	deliverBarrierReleaseForHost,
	findIdleStalledTargetsForHost,
	formatActiveProgressForHost,
	formatStalledCard,
	handoverWaitBarrierForHost,
	notifyStuckForHost,
	preserveWaitBarriersForHost,
	releaseWaitBarrierForHost,
	replaceBarrierBodies,
	type StalledTargetDiagnostic,
	type WaitBarrierHooks,
} from "./delivery/wait-barriers.js";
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
	executeMemberWorktree as executeMemberWorktreeForHost,
	handleDelegateForHost,
	handleMemberBoardForHost,
	handleMemberDeptForHost,
	handleMemberPlanForHost,
	handleMemberRpcForHost,
	handleMemberTalkForHost,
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
	type MemberIdentity,
	type PlanEvent,
	type ReportEvent,
	type RuntimeHost,
	type TalkEvent,
	type WorktreeEvent,
} from "./runtime-types.js";
import { readTasks, type StoredTask } from "./task-journal.js";
import type { BufferedReceipt, WaitEventType, WaitRequest } from "./wait-barrier.js";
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
	/** Force 0ms immediate delivery even when `notifyCoalesceMs` is enabled (e.g. completed `wait(all)` barriers). */
	bypassCoalesce?: boolean;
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
	/** Armed per-owner wakes (`"boss"` and sitting managers) for the next `[Tail-alert]` due point; re-armed by outbound footers and lifecycle transitions. */
	private readonly tailWakes = new Map<string, { dueAt: number; cancel: () => void }>();
	/** Per-owner consecutive retries of a wake that rendered nothing or was refused; reset by a real outbound footer or delivered wake. */
	private readonly tailWakeRetriesMap = new Map<string, number>();
	/** Boss-focused read-only views for runtime diagnostics/tests inspecting the boss wake slot. */
	get tailWake(): { dueAt: number; cancel: () => void } | undefined {
		return this.tailWakes.get("boss");
	}
	get tailWakeRetries(): number {
		return this.tailWakeRetriesMap.get("boss") ?? 0;
	}
	/** Armed per-employee single-task long-run system steer nudges (`worker` / `reviewer` / `explorer` only; never boss/managers). */
	private readonly memberLongTaskTimers = new Map<string, { taskId: string; dueAt: number; cancel: () => void }>();
	/** Last nudge active-elapsed watermark keyed by `${member}|${taskId}` so repeats occur at most once per active `memberLongTaskAlertMs`. */
	private readonly memberLongTaskNudged = new Map<string, { roundStartAt: number; activeElapsedMs: number }>();
	/** `owner|taskId|version` of receipts whose sink call is in flight (taken from the batch, not yet settled): a replay must not queue a second copy. */
	private readonly receiptsInFlight = new Set<string>();

	constructor(host: RuntimeHost) {
		this.host = host;
	}

	/**
	 * Resolve the idle-coalescing window for a delivery target. `boss` uses the user-facing `config.notifyCoalesceMs`
	 * (ordinary deferrable deliveries only; blockers/escalations/barriers stay 0ms immediate), while `manager` idle
	 * steer micro-batches always use the internal `idleCoalesceMs` window. A resolved `0` always means "off / deliver
	 * immediately" — `notifyCoalesceMs = 0` is an explicit off and never falls back to `idleCoalesceMs`.
	 */
	private coalesceConfig(
		scope: "boss" | "manager",
		options?: { ordinaryDeferrable?: boolean },
	): { delayMs: number; maxWaitMs: number } {
		if (this.host.options.useConfigNotifyCoalesce && scope === "boss") {
			if (options?.ordinaryDeferrable !== true) return { delayMs: 0, maxWaitMs: 0 };
			const cfgDelay = this.host.config.notifyCoalesceMs;
			const delayMs = Number.isFinite(cfgDelay) && cfgDelay > 0 ? Math.floor(cfgDelay) : 0;
			const maxWaitMs = delayMs > 0 ? Math.min(Math.max(delayMs * 2, delayMs + 1_000), 10_000) : 0;
			return { delayMs, maxWaitMs };
		}
		// `idleCoalesceMs` absent/0 disables idle micro-coalescing (immediate flush).
		const rawDelay = this.host.options.idleCoalesceMs ?? 0;
		const delayMs = Number.isFinite(rawDelay) && rawDelay > 0 ? Math.floor(rawDelay) : 0;
		const rawMax = this.host.options.idleCoalesceMaxMs ?? IDLE_COALESCE_MAX_MS;
		const maxWaitMs = Number.isFinite(rawMax) && rawMax > 0 ? Math.max(delayMs, Math.floor(rawMax)) : delayMs;
		return { delayMs, maxWaitMs };
	}

	hasIdleCoalesce(owner: string): boolean {
		return this.idleCoalesceTimers.has(owner);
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

	/** Drop one owner's armed tail-alert wake, or all armed wakes when `owner` is omitted (shutdown/stop/pause). */
	cancelTailAlertWake(owner?: string): void {
		if (owner !== undefined) {
			const entry = this.tailWakes.get(owner);
			if (!entry) return;
			entry.cancel();
			this.tailWakes.delete(owner);
			return;
		}
		for (const entry of this.tailWakes.values()) {
			entry.cancel();
		}
		this.tailWakes.clear();
	}

	/** Cancel one employee's armed long-task system nudge, or all when `member` is omitted (shutdown/stop/pause). */
	cancelMemberLongTaskNudge(member?: string): void {
		if (member !== undefined) {
			const entry = this.memberLongTaskTimers.get(member);
			if (!entry) return;
			entry.cancel();
			this.memberLongTaskTimers.delete(member);
			return;
		}
		for (const entry of this.memberLongTaskTimers.values()) {
			entry.cancel();
		}
		this.memberLongTaskTimers.clear();
	}

	/** Reset outbound `[Capacity]` / `[READY Δ]` / `[Hint]` baseline for one owner (compaction/branch switch) or all owners (stop). */
	resetFooterDelta(owner?: string): void {
		this.footerDelta.reset(owner);
	}

	private isMemberPausedSafely(name: string): boolean {
		let storedTasks: readonly StoredTask[];
		try {
			storedTasks = readTasks(this.host.paths);
		} catch {
			// Fail closed on corrupt/unreadable tasks.json without re-emitting duplicate ledger warnings.
			return true;
		}
		return this.host.pausedTarget(name, storedTasks);
	}

	private isTailWakeOwnerEligible(owner: string): boolean {
		if (owner === "boss") return true;
		const member = this.host.team.members[owner];
		if (!member || member.role !== "manager") return false;
		if (this.host.stoppingMembers.has(owner) || this.isMemberPausedSafely(owner)) return false;
		return Boolean((member.department ?? "").trim());
	}

	/**
	 * Whether `owner` is actively streaming a turn (defer standalone wakes until they settle or enter `wait()`).
	 * A sitting manager suspended inside `wait()` is NOT streaming a turn — it MUST stay eligible so low-concurrency
	 * `[Tail-alert]` reminders can wake it out of `wait()`.
	 */
	private isTailWakeOwnerRunningTurn(owner: string): boolean {
		if (owner === "boss") return this.host.bossState === "running";
		if (this.host.waitBarriers.has(owner)) return false;
		const state = this.host.tracker.get(owner)?.state;
		return state === "running";
	}

	/** Arm tail-alert wakes for Boss and every sitting Manager, pruning stale owners no longer on the roster. */
	armAllTailAlertWakes(): void {
		const validOwners = new Set<string>(["boss"]);
		for (const member of Object.values(this.host.team.members)) {
			if (member.role === "manager" && (member.department ?? "").trim()) {
				validOwners.add(member.name);
			}
		}
		for (const owner of [...this.tailWakes.keys()]) {
			if (!validOwners.has(owner)) {
				this.cancelTailAlertWake(owner);
				this.tailWakeRetriesMap.delete(owner);
			}
		}
		for (const owner of validOwners) {
			this.armTailAlertWake(owner);
			if (this.host.taskStore.readFault !== undefined) break;
		}
	}

	/**
	 * Arm exactly one wake for `owner`'s (`"boss"` or a sitting `manager`) next `[Tail-alert]` due point, replacing any
	 * previous wake for that owner. The timer is `unref`'d; retries floor the delay at `TAIL_ALERT_WAKE_RETRY_MS` so a
	 * still-due-but-nothing-to-say wake never spins.
	 */
	armTailAlertWake(owner: string, retry = false): void {
		if (!this.isTailWakeOwnerEligible(owner)) {
			this.cancelTailAlertWake(owner);
			this.tailWakeRetriesMap.delete(owner);
			return;
		}
		if (!retry) this.tailWakeRetriesMap.set(owner, 0);
		this.cancelTailAlertWake(owner);
		if (this.host.closing || this.host.stopped || this.host.isPaused) return;
		if (this.isTailWakeOwnerRunningTurn(owner)) return;
		const input = this.buildCapacityInput(owner);
		if (!input) return;
		const wake = createTailAlertWake(
			input,
			() => {
				this.tailWakes.delete(owner);
				if (owner === "boss") this.fireTailAlertWake();
				else this.fireOwnerTailAlertWake(owner);
			},
			retry ? TAIL_ALERT_WAKE_RETRY_MS : 0,
		);
		if (wake) this.tailWakes.set(owner, { dueAt: wake.dueAt, cancel: wake.cancel });
	}

	private retryTailAlertWake(owner: string): void {
		// Bounded: a wake that rendered nothing or was refused retries a few times, then stays quiet until the next real
		// outbound footer (which resets the counter) re-arms it. This is what keeps the 0ms self-spin out.
		const count = this.tailWakeRetriesMap.get(owner) ?? 0;
		if (count >= TAIL_ALERT_WAKE_MAX_RETRIES) return;
		this.tailWakeRetriesMap.set(owner, count + 1);
		this.armTailAlertWake(owner, true);
	}

	private fireTailAlertWake(): void {
		this.fireOwnerTailAlertWake("boss");
	}

	private fireOwnerTailAlertWake(owner: string): void {
		if (this.host.closing || this.host.stopped || this.host.isPaused) return;
		if (!this.isTailWakeOwnerEligible(owner)) {
			this.cancelTailAlertWake(owner);
			return;
		}
		if (this.isTailWakeOwnerRunningTurn(owner)) {
			this.cancelTailAlertWake(owner);
			return;
		}
		// `armWake: false`: this render is not a real footer, so it must not arm or reset the retry budget; this turn alone
		// decides the next arm below. `forceFull: true` gives a silent-stretch wake a fresh compact `[Capacity]` alongside `[Tail-alert]`.
		const decorated = this.decorateOutboundPayload(owner, "", { armWake: false, forceFull: true });
		// Defensive: drop any slot still armed from an earlier turn so this fire owns the next due point.
		this.cancelTailAlertWake(owner);
		// The due point is deliberately conservative (it ignores the numeric idle-ratio/straggler-count thresholds), so a wake
		// that renders only `[Capacity]` has nothing to say: stay quiet and retry later instead of spinning.
		if (!decorated.footer.includes("[Tail-alert]")) {
			decorated.release();
			this.retryTailAlertWake(owner);
			return;
		}
		const alertLine = decorated.footer.split("\n").find((line) => line.startsWith("[Tail-alert]")) ?? "[Tail-alert]";
		if (owner === "boss") {
			if (this.host.options.deliverToBoss(decorated.text, "queue") === false) {
				// Front end refused the wake: release the alert lease so the retried/next-rendered footer keeps it, and retry later.
				decorated.release();
				this.retryTailAlertWake("boss");
				return;
			}
			decorated.commit();
			this.host.emitViz({
				kind: "message",
				from: "system",
				to: "boss",
				toLabel: "Boss",
				messageKind: "system",
				summary: clipText(alertLine, 120),
			});
			// A delivered wake is a real rendering: the retry budget is spent and starts over.
			this.tailWakeRetriesMap.set("boss", 0);
			this.armTailAlertWake("boss");
			return;
		}
		const targetMember = this.host.team.members[owner];
		void this.host.pool.insert(owner, messageFrom("ordon", decorated.text), undefined, "steer").then(
			() => {
				decorated.commit();
				this.tailWakeRetriesMap.set(owner, 0);
				if (targetMember) {
					this.host.emitViz({
						kind: "message",
						from: "system",
						to: owner,
						toLabel: targetMember.codename,
						messageKind: "system",
						...(targetMember.department?.trim() ? { department: targetMember.department.trim() } : {}),
						summary: clipText(alertLine, 120),
					});
				}
				this.armTailAlertWake(owner);
			},
			() => {
				decorated.release();
				this.retryTailAlertWake(owner);
			},
		);
	}

	/**
	 * Arm a single-task long-run system steer reminder for an ordinary employee (`worker` / `reviewer` / `explorer`).
	 * Never arms for `boss` or `manager`s, never fires when `config.memberLongTaskAlertMs <= 0`, and repeats at most
	 * once per `memberLongTaskAlertMs` while the same active non-delivered task keeps running.
	 */
	armMemberLongTaskNudge(member: string): void {
		this.cancelMemberLongTaskNudge(member);
		if (this.host.closing || this.host.stopped || this.host.isPaused) return;
		const thresholdMs = this.host.config.memberLongTaskAlertMs;
		if (!Number.isFinite(thresholdMs) || thresholdMs <= 0) return;
		const info = this.host.team.members[member];
		if (!info || info.role === "boss" || info.role === "manager") return;
		if (this.host.stoppingMembers.has(member)) return;
		const liveState = this.host.tracker.get(member)?.state;
		if (liveState === "waiting") return;
		const hasPendingForMember = [...this.host.pending.values()].some((p) => p.target === member);
		if (!hasPendingForMember && liveState !== "running") return;
		if (this.isMemberPausedSafely(member)) return;
		this.host.reloadAssignedTasks();
		if (this.host.taskStore.readFault !== undefined) return;
		let activeRec: AssignedTaskRecord | undefined;
		for (const rec of this.host.assignedTasks.values()) {
			if (
				rec.target === member &&
				rec.state === "active" &&
				rec.reportedDone !== true &&
				!rec.waitingDependency &&
				!rec.waitingPool
			) {
				if (!activeRec || (rec.roundStartedAt ?? rec.startedAt ?? rec.createdAt) < (activeRec.roundStartedAt ?? activeRec.startedAt ?? activeRec.createdAt)) {
					activeRec = rec;
				}
			}
		}
		if (!activeRec) return;
		if (!this.host.pending.has(activeRec.taskId) && liveState !== "running") return;
		const startAt = activeRec.roundStartedAt ?? activeRec.startedAt ?? activeRec.run?.started?.at ?? activeRec.createdAt;
		const pausedMs = activeRec.pausedDurationMs ?? 0;
		const now = Date.now();
		const activeElapsedMs = Math.max(0, now - startAt - pausedMs);
		const nudgeKey = `${member}|${activeRec.taskId}`;
		const lastNudge = this.memberLongTaskNudged.get(nudgeKey);
		const nextDueElapsedMs =
			lastNudge !== undefined && lastNudge.roundStartAt === startAt
				? lastNudge.activeElapsedMs + thresholdMs
				: thresholdMs;
		const delay = Math.max(0, nextDueElapsedMs - activeElapsedMs);
		const expectedGen = info.generation ?? 1;
		const taskId = activeRec.taskId;
		const timer = setTimeout(() => {
			this.memberLongTaskTimers.delete(member);
			this.fireMemberLongTaskNudge(member, taskId, expectedGen);
		}, delay);
		timer.unref();
		this.memberLongTaskTimers.set(member, { taskId, dueAt: now + delay, cancel: () => clearTimeout(timer) });
	}

	/** Refresh long-task system nudge timers for all ordinary employees (startup, resume, config hot-reload). */
	rearmAllMemberLongTaskNudges(): void {
		this.cancelMemberLongTaskNudge();
		if (this.host.closing || this.host.stopped || this.host.isPaused) return;
		const thresholdMs = this.host.config.memberLongTaskAlertMs;
		if (!Number.isFinite(thresholdMs) || thresholdMs <= 0) return;
		for (const member of Object.values(this.host.team.members)) {
			if (member.role === "boss" || member.role === "manager") continue;
			this.armMemberLongTaskNudge(member.name);
		}
	}

	private fireMemberLongTaskNudge(member: string, taskId: string, expectedGen: number): void {
		if (this.host.closing || this.host.stopped || this.host.isPaused) return;
		const thresholdMs = this.host.config.memberLongTaskAlertMs;
		if (!Number.isFinite(thresholdMs) || thresholdMs <= 0) return;
		const info = this.host.reload().members[member];
		if (!info || info.role === "boss" || info.role === "manager") return;
		if ((info.generation ?? 1) !== expectedGen) return;
		if (this.host.stoppingMembers.has(member) || this.isMemberPausedSafely(member)) return;
		const liveState = this.host.tracker.get(member)?.state;
		if (liveState === "waiting") return;
		this.host.reloadAssignedTasks();
		if (this.host.taskStore.readFault !== undefined) return;
		const rec = this.host.assignedTasks.get(taskId);
		if (
			!rec ||
			rec.target !== member ||
			rec.state !== "active" ||
			rec.reportedDone === true ||
			rec.waitingDependency === true ||
			rec.waitingPool === true
		) {
			return;
		}
		if (!this.host.pending.has(taskId) && liveState !== "running") return;
		const now = Date.now();
		const startAt = rec.roundStartedAt ?? rec.startedAt ?? rec.run?.started?.at ?? rec.createdAt;
		const pausedMs = rec.pausedDurationMs ?? 0;
		const elapsedMs = Math.max(0, now - startAt - pausedMs);
		if (elapsedMs < thresholdMs) {
			this.armMemberLongTaskNudge(member);
			return;
		}
		const nudgeKey = `${member}|${taskId}`;
		const ref = rec.workflowId
			? rec.workflowNodeId
				? `${rec.workflowId}/${rec.workflowNodeId}`
				: rec.workflowId
			: taskId;
		const text = `[Time check] You have been working on ${ref} for ${formatDuration(elapsedMs)} without delivering. Please wrap up and deliver() your completed findings/changes, or call report({ kind: "progress" | "blocker", ... }) to update your superior if you are blocked or need scope split.`;
		if (this.memberLongTaskNudged.size >= 256 && !this.memberLongTaskNudged.has(nudgeKey)) {
			const oldest = this.memberLongTaskNudged.keys().next();
			if (!oldest.done) this.memberLongTaskNudged.delete(oldest.value);
		}
		this.memberLongTaskNudged.set(nudgeKey, { roundStartAt: startAt, activeElapsedMs: elapsedMs });
		void this.host.pool.insert(member, messageFrom("ordon", text), undefined, "steer").then(
			() => {
				this.host.emitViz({
					kind: "message",
					from: "system",
					to: member,
					toLabel: info.codename,
					messageKind: "system",
					taskId,
					...(info.department?.trim() ? { department: info.department.trim() } : {}),
					summary: `[Time check] ${ref} running ${formatDuration(elapsedMs)}`,
				});
				this.armMemberLongTaskNudge(member);
			},
			() => {
				// Avoid tight retry loops on transport failures; next lifecycle transition or interval will re-arm.
			},
		);
	}

	private scheduleIdleCoalesce(
		owner: string,
		onFlush: () => void,
		scope: "boss" | "manager",
		options?: { ordinaryDeferrable?: boolean },
	): void {
		const { delayMs, maxWaitMs } = this.coalesceConfig(scope, options);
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
		incrementOpsCounters(this.host.paths, { notificationsSuppressed: dropped.length });
	}

	/**
	 * Load a live workflow state map from `workflows.json` for pre-send staleness validation.
	 * Fails open (`undefined`) when the ledger is temporarily unreadable/corrupt so messages are never dropped blindly.
	 */
	private loadLiveWorkflowValidationMap(): Map<string, NotificationWorkflowStateView> | undefined {
		try {
			const ledger = readWorkflowLedgerStrict(this.host.paths);
			const map = new Map<string, NotificationWorkflowStateView>();
			for (const [id, wf] of Object.entries(ledger.workflows)) {
				if (!Object.hasOwn(ledger.workflows, id) || !wf) continue;
				map.set(id, { status: wf.status, round: wf.round, activitySeq: wf.activitySeq });
			}
			return map;
		} catch {
			return undefined;
		}
	}

	/**
	 * Unified pre-send staleness filter: reloads the live task & workflow ledgers (failing open if unreadable/corrupt),
	 * evicts notifications whose task or workflow state has moved on (closed, settled, cancelled, reworked, or superseded),
	 * and settles their persisted buffer & durable receipt markers so they never resurrect on restart.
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
		const workflows = this.loadLiveWorkflowValidationMap();
		const validationOpts = {
			acknowledgedBgTasks: this.host.acknowledgedBgTasks,
			...(workflows ? { workflows } : {}),
		};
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

	/** Filter collected wait-barrier receipts against the live task & workflow ledgers and settle durable markers for dropped stale entries. */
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
		const workflows = this.loadLiveWorkflowValidationMap();
		const validationOpts = {
			acknowledgedBgTasks: this.host.acknowledgedBgTasks,
			...(workflows ? { workflows } : {}),
		};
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
	 * Eagerly evict stale queued/buffered notifications referencing `taskId` (or `wfId`) across all in-memory queues
	 * (`replayedBoss`, `steerBatcher`, `followUpBatcher`, and `waitBarriers`) right after a lifecycle transition
	 * (`finish_wf`, `create_wf` rework, `deliver`, or turn-end settlement), settling their persisted buffers and receipt markers.
	 */
	evictStaleNotificationsForTask(taskId: string): number {
		if (!taskId) return 0;
		this.host.reloadAssignedTasks();
		if (this.host.taskStore.readFault !== undefined) return 0;
		const liveTasks = this.host.assignedTasks;
		const workflows = this.loadLiveWorkflowValidationMap();
		const validationOpts = {
			acknowledgedBgTasks: this.host.acknowledgedBgTasks,
			...(workflows ? { workflows } : {}),
		};
		const referencesTask = (guard: NotificationGuard | undefined): boolean =>
			Boolean(guard && (guard.taskId === taskId || guard.workflowId === taskId));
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
			incrementOpsCounters(this.host.paths, { notificationsSuppressed: droppedBarrier.length });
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
		// Only `bg_complete` notices for this id may be dropped: sibling `deliver` parts in the same merged block must survive
		// (otherwise the empty task map invalidates them and wrongly settles their pending receipt markers).
		const validationOpts = {
			acknowledgedBgTasks: new Set([bgTaskId]),
			onlyDropCategory: "bg_complete" as const,
		};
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
		if (droppedBarrier.length > 0) {
			evicted += droppedBarrier.length;
			incrementOpsCounters(this.host.paths, { notificationsSuppressed: droppedBarrier.length });
		}
		return evicted;
	}

	/**
	 * Eagerly evict all queued `[BG TASK COMPLETE/FAILED/TIMED OUT]` notifications for a leaf member that just
	 * delivered its work and has no remaining active tasks, preventing post-deliver zombie wakeups.
	 */
	evictOwnerBgCompleteNotifications(owner: string): number {
		if (!owner || owner === "boss") return 0;
		const emptyTasks = new Map<string, never>();
		const matchesBg = (guard: NotificationGuard | undefined): boolean =>
			Boolean(guard && guard.category === "bg_complete");
		const bgIds = new Set<string>();
		const collectBgIds = (item: QueuedFollowUp): void => {
			if (item.mergedItems && item.mergedItems.length > 0) {
				for (const part of item.mergedItems) collectBgIds(part);
				return;
			}
			if (matchesBg(item.guard) && item.guard?.taskId) bgIds.add(item.guard.taskId);
		};
		for (const item of this.host.steerBatcher.items(owner)) collectBgIds(item);
		for (const item of this.host.followUpBatcher.items(owner)) collectBgIds(item);
		const validationOpts = {
			acknowledgedBgTasks: bgIds,
			onlyDropCategory: "bg_complete" as const,
		};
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
		const droppedBarrier = this.host.waitBarriers.evictCollected((receipt) => matchesBg(receipt.guard), owner);
		if (droppedBarrier.length > 0) {
			evicted += droppedBarrier.length;
			incrementOpsCounters(this.host.paths, { notificationsSuppressed: droppedBarrier.length });
		}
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
			const dept = entry.department?.trim() || department?.trim() || undefined;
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
		// Only a receipt that really landed in a durable sink counts as routed: the handover book, or a durable boss fallback
		// (boss queue/file or a live insert). One whose boss fallback was only parked in memory (no department, closing/stopped,
		// or buffered) keeps its marker, so a restart still recovers the notice instead of silently dropping it.
		this.markReceiptsDoneFor(persisted);
	}

	private buildCapacityInput(
		owner: string,
		options: { includeDeltaTracker?: boolean; forceFull?: boolean; mergedCount?: number; payloadContext?: ReceiptPayloadContext } = {},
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
		const tasks: CapacityTaskView[] = [];
		const suppressedTaskIds = new Set<string>();
		let cachedWorkflows: ReturnType<typeof readWorkflowLedgerStrict>["workflows"] | undefined;
		try {
			cachedWorkflows = readWorkflowLedgerStrict(this.host.paths).workflows;
		} catch {
			// Fail closed on capacity claims when `workflows.json` is corrupt/unreadable, matching `tasks.json`.
			return undefined;
		}
		for (const rec of this.host.assignedTasks.values()) {
			let workflowManagedInFlight = false;
			let autoClosing = false;
			if (rec.workflowId) {
				const wf = cachedWorkflows[rec.workflowId];
				// Lifecycle consistency guard: once a workflow has already auto-completed, settled, or been cancelled
				// (removed from the live ledger or marked terminal), or a rework round / loop re-entry has already
				// superseded this step task, its transient mid-turn ledger row must never leak into `[READY]`,
				// `[DECISIONS]`, `[Capacity]`, or `[ORG]`.
				const cls = classifyWorkflowStepRow(rec, wf, {
					isWorkflowQuiescent: wf ? isWorkflowQuiescent(wf) : false,
				});
				if (cls.suppressedFromQueues) {
					suppressedTaskIds.add(rec.taskId);
					continue;
				}
				autoClosing = cls.autoClosing;
				workflowManagedInFlight = cls.workflowManagedInFlight;
			}
			const wt = this.host.worktreeOf(rec.taskId);
			const isolatedWt = wt && !isDepartmentWorktree(wt) ? wt : undefined;
			const wtConflict = isolatedWt && existsSync(isolatedWt.path) ? fastWorktreeConflictMarker(isolatedWt.path) : undefined;
			const liveStatus = rec.waitingPool || rec.target.startsWith("pool:") ? undefined : this.host.tracker.get(rec.target);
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
				...(rec.workflowId ? { workflowId: rec.workflowId } : {}),
				...(rec.workflowNodeId ? { workflowNodeId: rec.workflowNodeId } : {}),
				target: rec.target,
				assigner: rec.assigner,
				...(rec.assignerDepartment ? { assignerDepartment: rec.assignerDepartment } : {}),
				state: rec.state,
				...(rec.title ? { title: rec.title } : {}),
				...(resolveTaskGoal(rec) ? { goal: resolveTaskGoal(rec) } : {}),
				...(rec.reviewOf ? { reviewOf: rec.reviewOf } : {}),
				...(rec.reviewOfVersion !== undefined ? { reviewOfVersion: rec.reviewOfVersion } : {}),
				...(rec.reviewVerdict ? { reviewVerdict: rec.reviewVerdict } : {}),
				...(rec.dependsOn?.length ? { dependsOn: rec.dependsOn } : {}),
				...(rec.waitingDependency ? { waitingDependency: true } : {}),
				...(rec.pool ? { pool: rec.pool } : {}),
				...(rec.waitingPool ? { waitingPool: true } : {}),
				...(rec.dependencyBlock ? { dependencyBlock: rec.dependencyBlock } : {}),
				...(workflowManagedInFlight ? { workflowManagedInFlight: true } : {}),
				...(autoClosing ? { autoClosing: true } : {}),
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
		const pending = new Map<string, PendingJobView>();
		for (const [taskId, job] of this.host.pending) {
			if (suppressedTaskIds.has(taskId)) continue;
			pending.set(taskId, {
				target: job.target,
				...(job.assigner ? { assigner: job.assigner } : {}),
				acceptedAt: job.acceptedAt,
				...(job.started?.at !== undefined ? { startedAt: job.started.at } : {}),
			});
		}
		const liveWorkflows = Object.values(cachedWorkflows);
		const ownerRole = owner === "boss" ? "boss" : this.host.team.members[owner]?.role;
		const actorScope = computeActorReadScope(this.host.team, owner, ownerRole);
		const directlyOwnedWfs = liveWorkflows.filter((wf) => actorScope.isDirectlyOwnedWorkflow(wf));
		const wfLoad = computeOwnedWorkflowLoad(directlyOwnedWfs);
		const runningWorkflows = Math.max(0, wfLoad.ownedWorkflows - wfLoad.readyWorkflows - wfLoad.blockedWorkflows);
		const awaitingWorkflowIds = directlyOwnedWfs
			.filter((wf) => wf.status === "awaiting_settlement")
			.map((wf) => wf.id);
		const blockedWorkflowIds = directlyOwnedWfs
			.filter((wf) => wf.status === "blocked")
			.map((wf) => wf.id);
		const activeWfOwners = collectActiveWorkflowOwners(liveWorkflows);
		const waitingMembers = new Set<string>();
		for (const name of Object.keys(this.host.team.members)) {
			if (this.host.tracker.get(name)?.state === "waiting" || this.host.waitBarriers.has(name)) {
				waitingMembers.add(name);
			}
		}
		return {
			owner,
			team: this.host.team,
			tasks,
			pending,
			runningBgTasks: this.host.runningBgTasksOf(owner),
			isUnavailable: (name) => this.host.stoppingMembers.has(name) || this.host.pausedTarget(name, storedTasks),
			alertTracker: this.tailAlerts,
			lowConcurrencyAlertMs: this.host.config.lowConcurrencyAlertMs,
			waitingMembers,
			ownedWorkflows: wfLoad.ownedWorkflows,
			runningWorkflows,
			awaitingWorkflows: wfLoad.readyWorkflows,
			awaitingWorkflowIds,
			blockedWorkflows: wfLoad.blockedWorkflows,
			blockedWorkflowIds,
			reworkingWorkflows: wfLoad.reworkingWorkflows,
			ownedWorktrees: wfLoad.ownedWorktrees,
			activeWorkflowOwners: activeWfOwners.owners,
			activeWorkflowDepartments: activeWfOwners.departments,
			...(options.includeDeltaTracker !== false ? { deltaTracker: this.footerDelta } : {}),
			...(options.forceFull ? { forceFull: true } : {}),
			...(options.mergedCount !== undefined ? { mergedCount: options.mergedCount } : {}),
			...(options.payloadContext ? { payloadContext: options.payloadContext } : {}),
		};
	}

	formatCapacityLine(owner: string): string {
		if (this.host.closing || this.host.stopped || this.host.isPaused) return "";
		try {
			const input = this.buildCapacityInput(owner, { includeDeltaTracker: false });
			if (!input) return "";
			return formatCapacityLine(input, true);
		} catch {
			return "";
		}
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

	/** Render the standalone uncapped `[DECISIONS]` batch decision queue (`MERGE READY` / `REWORK` / `NEEDS DECISION` / `IN PROGRESS`) for `get_task({ section: "decisions" })`. */
	formatDecisionsQueue(owner = "boss"): string | undefined {
		const input = this.buildCapacityInput(owner, { includeDeltaTracker: false });
		if (!input) return undefined;
		return formatDecisionsQueue(input, { maxRows: Number.POSITIVE_INFINITY, includeCapacity: true });
	}

	/**
	 * Decorate an outbound payload with the `[Capacity]` / `[READY]` / `[READY Δ]` footer (and compact `[DECISIONS]` when batchable). `commit()` settles the alert and delta
	 * leases after the send succeeded; `release()` must run on every refusal/failure path so the next flush (or a later macrotask
	 * retry) still carries the same delta, `[Hint]`, and `[Tail-alert]`.
	 */
	private decorateOutboundPayload(
		owner: string,
		payload: string,
		options: { armWake?: boolean; forceFull?: boolean; mergedCount?: number } = {},
	): { text: string; commit: () => void; release: () => void; footer: string } {
		const clean = stripCapacityFooter(payload);
		if (this.host.closing || this.host.stopped || this.host.isPaused) {
			return { text: clean, commit: () => {}, release: () => {}, footer: "" };
		}
		try {
			const payloadContext = extractReceiptPayloadContext(clean);
			const input = this.buildCapacityInput(owner, {
				forceFull: options.forceFull,
				...(options.mergedCount !== undefined ? { mergedCount: options.mergedCount } : {}),
				payloadContext,
			});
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

	private deliverToBossWithCapacity(
		payload: string,
		mode: BossDelivery,
		options: { mergedCount?: number } = {},
	): boolean {
		const decorated = this.decorateOutboundPayload("boss", payload, options);
		if (this.host.options.deliverToBoss(decorated.text, mode) === false) {
			// Front end refused the delivery: drop the alert lease so the retried payload keeps its `[Tail-alert]`.
			decorated.release();
			return false;
		}
		decorated.commit();
		incrementOpsCounters(this.host.paths, { notificationsDelivered: Math.max(1, options.mergedCount ?? 1) });
		return true;
	}

	private insertFollowUps(owner: string, items: readonly QueuedFollowUp[], mode: "steer" | "followUp", department?: string): void {
		const { live } = this.filterLiveNotifications(owner, items);
		if (live.length === 0) return;
		const ownerRole = owner === "boss" ? "boss" : this.host.team.members[owner]?.role;
		const attachCapacity = owner === "boss" || ownerRole === "manager";
		const merged = this.mergeCleanFollowUpTexts(live);
		const decorated = attachCapacity
			? this.decorateOutboundPayload(owner, merged, { mergedCount: live.length })
			: { text: merged, commit: () => {}, release: () => {}, footer: "" };
		// From `take` to `insert` resolving the batch is invisible to the buffers: a same-version replay in this window would queue a second copy into the
		// very same insert, so the pair stays registered as in flight until the sink settles.
		const settleInFlight = this.trackInFlight(owner, live);
		void this.host.pool.insert(owner, decorated.text, undefined, mode).then(
			() => {
				decorated.commit();
				settleInFlight();
				this.markReceiptsDoneFor(live);
				incrementOpsCounters(this.host.paths, { notificationsDelivered: live.length });
			},
			(error: unknown) => {
				decorated.release();
				settleInFlight();
				if (error instanceof RackNotSentError) {
					this.handoverFollowUps(
						owner,
						live,
						department,
						attachCapacity ? { text: decorated.text, footer: decorated.footer } : undefined,
					);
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
			const text = readRegularFileSync(this.receiptRoutesFile());
			if (text === undefined) return new Set();
			const parsed = JSON.parse(text) as {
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
		try {
			withStateLock(this.host.paths, () => {
				const known = this.routedReceipts();
				const fresh = pairs.map((pair) => `${pair.taskId}@${pair.version}`).filter((key) => !known.has(key));
				if (fresh.length === 0) return;
				const merged = [...known, ...fresh].slice(-2000);
				const routes = merged.flatMap((key) => {
					const at = key.lastIndexOf("@");
					const version = Number(key.slice(at + 1));
					return at > 0 && Number.isFinite(version) ? [{ taskId: key.slice(0, at), version }] : [];
				});
				writeJsonAtomic(this.receiptRoutesFile(), { version: 1, routes, updatedAt: Date.now() });
			});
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
			withStateLock(this.host.paths, () => {
				const text = readRegularFileSync(this.deferredFollowUpsFile());
				const parsed =
					text === undefined
						? undefined
						: (JSON.parse(text) as { entries?: { owner?: string; item?: QueuedFollowUp }[] });
				const previous = (parsed?.entries ?? []).flatMap((entry) =>
					typeof entry.owner === "string" && entry.item && typeof entry.item.text === "string"
						? [{ owner: entry.owner, item: entry.item }]
						: [],
				);
				writeJsonAtomic(this.deferredFollowUpsFile(), { version: 1, entries: [...previous, ...deferred], updatedAt: Date.now() });
			});
		} catch (error) {
			this.host.onWarning(`failed to park ${what} while stopping: ${(error as Error).message}`);
		}
	}

	/** Route messages parked by an orderly stop that could not be written into the handover book, once, through the normal path. */
	recoverDeferredFollowUps(): void {
		if (this.host.closing || this.host.stopped) return;
		let entries: { owner: string; item: QueuedFollowUp }[] = [];
		try {
			// Read and remove under the same state lock as `parkDeferred`: otherwise a concurrent park could be deleted
			// before it is read (lost message) or land between read and delete and disappear without ever being routed.
			entries = withStateLock(this.host.paths, () => {
				const text = readRegularFileSync(this.deferredFollowUpsFile());
				if (text === undefined) return [];
				const parsed = JSON.parse(text) as {
					entries?: { owner?: string; item?: QueuedFollowUp }[];
				};
				const parsedEntries = (parsed?.entries ?? []).flatMap((entry) =>
					typeof entry.owner === "string" && entry.item && typeof entry.item.text === "string"
						? [{ owner: entry.owner, item: entry.item }]
						: [],
				);
				// Remove the file before releasing the lock: a crash while routing must never make the same entry route twice
				// on the next start, and a concurrent park must wait until this removal is committed.
				rmSync(this.deferredFollowUpsFile(), { force: true });
				return parsedEntries;
			});
		} catch (error) {
			if (error instanceof ProjectBusyError) {
				this.host.onWarning(`deferred member messages state lock busy; left untouched for retry on next start: ${error.message}`);
				return;
			}
			this.host.onWarning(`deferred member messages unreadable; left untouched: ${(error as Error).message}`);
			return;
		}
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
				? `[next] finish_wf({ wfId: "${rec.workflowId ?? rec.taskId}", merge: true }) | create_wf({ wfId: "${rec.workflowId ?? rec.taskId}", ... })`
				: `[next] finish_wf({ wfId: "${rec.workflowId ?? rec.taskId}" }) | create_wf({ wfId: "${rec.workflowId ?? rec.taskId}", ... })`;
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
						from: "ordon",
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
				const text = `[deliver v${version} from ${rec.target}] (task ${rec.taskId}) (receipt recovered after an interrupted session; the committed deliverable could not be verified: ${reason})\n\n[ordon] The submitted body is withheld until the committed deliverable verifies; the notification marker stays set.\n\n${acceptance}`;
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
			bypassCoalesce: true,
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
		if (this.host.isPaused) {
			// While the team is paused, never wake Boss: park the message until resume.
			this.cancelIdleCoalesce("boss");
			this.host.followUpBatcher.enqueue("boss", item, { allowSteer: false });
			return false;
		}
		const isOrdinaryDeferrable =
			meta.deferrable === true &&
			meta.eventType !== "blocker" &&
			meta.eventType !== "bg_failed" &&
			meta.bypassCoalesce !== true;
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
			if (this.coalesceConfig("boss", { ordinaryDeferrable: isOrdinaryDeferrable }).delayMs > 0) {
				// While boss is idle/waiting, coalesce back-to-back ordinary deliveries inside the configured window so they wake boss in one merged message.
				this.host.steerBatcher.enqueue("boss", item);
				this.scheduleIdleCoalesce(
					"boss",
					() => {
						if (this.host.bossState === "running" || this.host.closing || this.host.stopped || this.host.isPaused) return;
						this.flushFollowUps("boss");
					},
					"boss",
					{ ordinaryDeferrable: isOrdinaryDeferrable },
				);
				return false;
			}
			this.cancelIdleCoalesce("boss");
			const existingSteer = this.host.steerBatcher.flush("boss");
			const existingFollowUp = this.host.followUpBatcher.flush("boss");
			const { live } = this.filterLiveNotifications("boss", [
				...(existingSteer?.items ?? []),
				...(existingFollowUp?.items ?? []),
				item,
			]);
			if (live.length === 0) return true;
			const payload = this.mergeCleanFollowUpTexts(live);
			// This message configured as steer cannot be swallowed if it cannot be delivered: keep it buffered as a fallback and let the next flush go through queue.
			if (!this.deliverToBossWithCapacity(payload, "steer", { mergedCount: live.length })) {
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
		if (this.coalesceConfig("boss", { ordinaryDeferrable: isOrdinaryDeferrable }).delayMs > 0) {
			this.host.followUpBatcher.enqueue("boss", item, { allowSteer: false });
			this.scheduleIdleCoalesce(
				"boss",
				() => {
					if (this.host.bossState === "running" || this.host.closing || this.host.stopped || this.host.isPaused) return;
					this.flushFollowUps("boss");
				},
				"boss",
				{ ordinaryDeferrable: isOrdinaryDeferrable },
			);
			return false;
		}
		this.cancelIdleCoalesce("boss");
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
		if (!this.deliverToBossWithCapacity(payload, "queue", { mergedCount: live.length })) {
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
						: liveItem.guard?.category === "deliver" ||
								liveItem.guard?.category === "workflow_ready" ||
								liveItem.guard?.category === "workflow_terminal"
							? "delivery"
							: liveItem.guard?.category === "blocker" || liveItem.guard?.category === "workflow_blocked"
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
						: replaceBarrierBodies(intercepted.text, intercepted.collected, filteredFlush.live);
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
		if (this.host.isPaused) return false;
		const flushed = this.host.steerBatcher.flush("boss");
		if (!flushed) return false;
		const { live } = this.filterLiveNotifications("boss", flushed.items);
		if (live.length === 0) return false;
		const payload = this.mergeCleanFollowUpTexts(live);
		if (!this.deliverToBossWithCapacity(payload, "steer", { mergedCount: live.length })) {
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
		if (this.host.isPaused) return false;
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
			if (!this.deliverToBossWithCapacity(payload, delivery, { mergedCount: deliveredItems.length })) {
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
			bypassCoalesce?: boolean;
			receiptVersion?: number;
			guard?: NotificationGuard;
			eventType?: WaitEventType;
		} = {},
	): boolean {
		const barriers = this.host.waitBarriers;
		incrementOpsCounters(this.host.paths, { notificationsEmitted: 1 });
		// The marker must travel on every route: handing the text to a bare `deliverBossDirect` dropped taskId/receiptVersion, so a same-version replay after this
		// notice had been parked looked unknown and enqueued a second identical copy (exactly the real-RPC path the barrier-batched tests missed).
		const meta: ReceiptMeta = {
			...(opts.taskId ? { taskId: opts.taskId } : {}),
			...(opts.deferrable !== undefined ? { deferrable: opts.deferrable } : {}),
			...(opts.bypassCoalesce !== undefined ? { bypassCoalesce: opts.bypassCoalesce } : {}),
			...(opts.eventType ? { eventType: opts.eventType } : {}),
			...(opts.receiptVersion !== undefined ? { receiptVersion: opts.receiptVersion } : {}),
			...(opts.guard ? { guard: opts.guard } : {}),
		};
		const bossBarrier = barriers.get("boss");
		const hasEventFilter = Boolean(bossBarrier?.events && bossBarrier.events.size > 0);
		// No barrier, or classic mode="all" without an event filter and neither urgent nor settling → keep existing delivery semantics.
		if (!bossBarrier || (!hasEventFilter && !urgent && !opts.settlesTask && !opts.deferrable)) {
			return this.deliverBossDirect(text, urgent, meta);
		}
		const receipt: BufferedReceipt = { from: "ordon", text, urgent };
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

	private waitBarrierHooks(): WaitBarrierHooks {
		return {
			cancelIdleCoalesce: (owner) => this.cancelIdleCoalesce(owner),
			filterLiveBarrierReceipts: (owner, collected) => this.filterLiveBarrierReceipts(owner, collected),
			barrierReceiptsDone: (collected) => this.barrierReceiptsDone(collected),
			markReceiptsDoneFor: (items) => this.markReceiptsDoneFor(items),
			routeReceipt: (route, text, meta) => this.routeReceipt(route, text, meta, { alreadyCountedEmitted: true }),
		};
	}

	checkBossWait(
		request: Pick<WaitRequest, "tasks" | "bgTasks" | "events" | "mode">,
		awaitingReply = false,
	): { allowed: true } | { allowed: false; reason: string } {
		return checkBossWaitForHost(this.host, request, awaitingReply);
	}

	armWaitBarrier(
		owner: string,
		request: Pick<WaitRequest, "tasks" | "bgTasks" | "events" | "mode">,
	): { armed: boolean; skipped?: boolean; tracking: string[] } {
		return armWaitBarrierForHost(this.host, this.waitBarrierHooks(), owner, request);
	}

	releaseWaitBarrier(
		owner: string,
		reason: "timeout" | "interrupted" = "interrupted",
		deliver = true,
	): { hadBarrier: boolean; delivered: boolean; parked: boolean; remaining: string[] } {
		return releaseWaitBarrierForHost(this.host, this.waitBarrierHooks(), owner, reason, deliver);
	}

	formatActiveProgress(owner = "boss", onlyTaskIds?: ReadonlySet<string>): string {
		return formatActiveProgressForHost(this.host, owner, onlyTaskIds);
	}

	findIdleStalledTargets(
		owner = "boss",
		options: { idleTimeoutMs: number; tasks?: readonly string[]; now?: number },
	): { targets: StalledTargetDiagnostic[]; text: string } {
		const targets = findIdleStalledTargetsForHost(this.host, owner, options);
		const text = targets.map(formatStalledCard).join("\n\n---\n\n");
		return { targets, text };
	}

	handoverWaitBarrier(owner: string, department: string | undefined, options?: { silent?: boolean }): void {
		handoverWaitBarrierForHost(this.host, this.waitBarrierHooks(), owner, department, options);
	}

	deliverBarrierRelease(
		entry: { owner: string; text: string | undefined; collected: readonly BufferedReceipt[] },
		taskId: string,
	): ReceiptDelivery {
		return deliverBarrierReleaseForHost(this.host, this.waitBarrierHooks(), entry, taskId);
	}

	preserveWaitBarriers(skipOwners?: ReadonlySet<string>): void {
		preserveWaitBarriersForHost(this.host, this.waitBarrierHooks(), skipOwners);
	}

	/** After dispatch a lost acknowledgement can mean the session already accepted the message. Never replay blindly. */
	private noteUndelivered(what: string, route: string, taskId?: string): void {
		this.host.onWarning(
			`${what} not confirmed delivered to ${route}${taskId ? ` (task ${taskId})` : ""}: insert threw (it may have landed or not been delivered); not written to the handover book a second time.`,
		);
	}


	notifyStuck(status: MemberStatus): void {
		notifyStuckForHost(this.host, this.waitBarrierHooks(), status);
	}

	deliverReceipt(
		route: string,
		text: string,
		meta: ReceiptMeta = {},
	): ReceiptDelivery {
		incrementOpsCounters(this.host.paths, { notificationsEmitted: 1 });
		return this.routeReceipt(route, text, meta, { alreadyCountedEmitted: true });
	}

	/**
	 * Where the receipt actually went: `delivered`=handed to the session or buffered, `handover`=recipient unreachable, written to the department handover book,
	 * `unroutable`=not even the handover book could be written (warning only). Callers emit afterwards so the receipt text never claims "out" falsely.
	 */
	private routeReceipt(
		route: string,
		text: string,
		meta: ReceiptMeta = {},
		options: { alreadyCountedEmitted?: boolean } = {},
	): ReceiptDelivery {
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
					: replaceBarrierBodies(intercepted.text, intercepted.collected, filtered.live);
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
			return this.deliverMemberDirect(route, payload, { ...routedMeta, urgent: isUrgent }, { alreadyCountedEmitted: true });
		}
		return this.deliverMemberDirect(route, text, { ...meta, urgent: isUrgent }, {
			alreadyCountedEmitted: options.alreadyCountedEmitted === true,
		});
	}

	deliverMemberDirect(
		route: string,
		text: string,
		meta: ReceiptMeta = {},
		options: { alreadyCountedEmitted?: boolean } = {},
	): ReceiptDelivery {
		const team = this.host.reload();
		let effectiveRoute = route;
		let recipient = team.members[effectiveRoute];
		let department = meta.department?.trim() || undefined;
		if (!department) {
			try {
				department = departmentOfVacated(loadHandover(this.host.paths), route)?.trim() || undefined;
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
				const isFormerDeptAssigner = Boolean(rec && rec.assigner === route && rec.assignerDepartment?.trim() === department);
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
		if (!options.alreadyCountedEmitted) {
			incrementOpsCounters(this.host.paths, { notificationsEmitted: 1 });
		}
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
					if (!isRunning && this.coalesceConfig("manager").delayMs > 0) {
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
						this.scheduleIdleCoalesce(effectiveRoute, () => this.flushManagerIdleSteers(effectiveRoute), "manager");
						return "delivered";
					}
					const existing = this.host.followUpBatcher.flush(effectiveRoute);
					this.insertFollowUps(effectiveRoute, [...(existing?.items ?? []), item], "steer", department ?? recipient.department);
					return "delivered";
				}
				this.deliverSuperiorFollowUp(effectiveRoute, item);
				return "delivered";
			}
			// Leaf roles (worker / reviewer / explorer): buffer non-urgent notifications in the host `followUpBatcher`
			// while a turn is running so (a) multiple `[BG TASK COMPLETE]` notices coalesce into one turn,
			// (b) `evictBgCompleteNotifications` (on `bg_task status`) and post-`deliver` eviction can revoke stale
			// notices before they enter the child rack's AgentSession queue, and (c) `insertFollowUps` consistently
			// accounts for `notificationsDelivered` without attaching manager `[Capacity]` footers.
			if (meta.urgent === true) {
				const existing = this.host.followUpBatcher.flush(effectiveRoute);
				this.insertFollowUps(effectiveRoute, [...(existing?.items ?? []), item], "steer", department ?? recipient.department);
				return "delivered";
			}
			const isRunning = this.host.tracker.get(effectiveRoute)?.state === "running";
			if (isRunning) {
				this.host.followUpBatcher.enqueue(effectiveRoute, item, { allowSteer: false });
				return "delivered";
			}
			const existing = this.host.followUpBatcher.flush(effectiveRoute);
			this.insertFollowUps(effectiveRoute, [...(existing?.items ?? []), item], "followUp", department ?? recipient.department);
			return "delivered";
		}
		// Only a handover item that is durably routed (landed in the book, or a boss fallback that really left this process) counts as routed; its
		// versioned markers settle here, never before. A fallback merely parked in memory keeps the marker, so the next startup recovers it once.
		const { mergedItems: _ignoredMerged, ...handoverItem } = item;
		const handedOver = this.host.queueHandover(department, handoverItem);
		if (handedOver) {
			this.markReceiptsDoneFor([item]);
			// Without a department the fallback boss notice itself is the durable sink, so the receipt really is out.
			if (!department) return "delivered";
		}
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
			coalesceConfig: () => this.coalesceConfig("manager"),
			scheduleIdleSteerFlush: (owner) => this.scheduleIdleCoalesce(owner, () => this.flushManagerIdleSteers(owner), "manager"),
			decorateOutboundPayload: (owner, payload) => this.decorateOutboundPayload(owner, payload),
		};
	}

	deliverDeliverable(sender: Member, event: DeliverEvent): DeliverOutcome {
		const outcome = deliverDeliverableForHost(this.host, this.submissionHooks(), sender, event);
		if (outcome.ok) {
			this.cancelMemberLongTaskNudge(sender.name);
			if (sender.role !== "manager" && sender.role !== "boss") {
				this.host.reloadAssignedTasks();
				const hasRemainingActiveTask = [...this.host.assignedTasks.values()].some(
					(rec) =>
						rec.target === sender.name &&
						(rec.state === "active" || rec.state === "queued") &&
						!rec.reportedDone,
				);
				if (!hasRemainingActiveTask) {
					this.evictOwnerBgCompleteNotifications(sender.name);
					if (this.host.noteAcknowledgedBgTask) {
						for (const bg of this.host.recentBgTasksOf(sender.name, 64)) {
							this.host.noteAcknowledgedBgTask(bg.id);
						}
					}
				}
			}
			this.armAllTailAlertWakes();
		}
		return outcome;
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

	handleMemberPlan(actor: MemberIdentity, event: PlanEvent): void {
		handleMemberPlanForHost(this.host, this.memberRpcHooks(), actor, event);
	}

	handleMemberBoard(actor: MemberIdentity, event: BoardEvent): Promise<void> {
		return handleMemberBoardForHost(this.host, this.memberRpcHooks(), actor, event);
	}

	handleMemberWorktree(actor: MemberIdentity, event: WorktreeEvent): Promise<void> {
		return handleMemberWorktreeForHost(this.host, this.memberRpcHooks(), actor, event);
	}

	/** @internal White-box test compatibility wrapper (delegates to `src/workflow/delivery/member-rpc.ts`). */
	executeMemberWorktree(
		actor: MemberIdentity,
		event: WorktreeEvent,
		options?: { fromRpc?: boolean },
	): Promise<MemberRpcReply & { stale?: boolean }> {
		return executeMemberWorktreeForHost(this.host, actor, event, options);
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
		request: Exclude<MemberRpcPayload, { kind: "note" | "bash_admit" }>,
	): Promise<MemberRpcReply> {
		return handleMemberRpcForHost(this.host, this.memberRpcHooks(), actor, request);
	}

	replyToManager(actor: MemberIdentity, text: string): Promise<void> {
		return replyToManagerForHost(this.host, actor, text);
	}
}
