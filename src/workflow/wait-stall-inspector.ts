/**
 * Wait-barrier stall inspection, deadlock/isolated-idle wake-up orchestration, wait-target visualization mapping,
 * wait-timeout diagnostic formatting, and `/reload` wait-state snapshot/restore.
 */

import type { OrdonPaths } from "../project/paths.js";
import type { RackPool } from "../rack/host.js";
import type { HireRequest } from "../team/approval.js";
import type { OrdonConfig, Team } from "../team/types.js";
import type { BgTaskManager } from "./bg-tasks.js";
import type { StalledTargetDiagnostic } from "./delivery/wait-barriers.js";
import type { FollowUpBatcher, SteerBatcher } from "./followup-batch.js";
import type { GraphWorkflowRecord } from "./graph-model.js";
import { readWorkflowLedgerDegraded } from "./graph-store.js";
import type { AssignedTaskRecord, QueuedTask, ReloadWaitState, ReloadWaitingMember } from "./runtime-types.js";
import type { StatusTracker } from "./status.js";
import { computeActorReadScope, managerOwnsDelegatedTask, type ActorReadScope } from "./wf-read-model.js";
import {
	detectWaitStalls,
	resolveWaitSeconds,
	type BarrierEntry,
	type WaitBarrierManager,
	type WaitMode,
} from "./wait-barrier.js";

export interface WaitStallInspectorHost {
	readonly paths: OrdonPaths;
	readonly config: OrdonConfig;
	readonly team: Team;
	readonly pool: RackPool;
	readonly tracker: StatusTracker;
	readonly bgTasks: BgTaskManager;
	readonly waitBarriers: WaitBarrierManager;
	readonly followUpBatcher: FollowUpBatcher;
	readonly steerBatcher: SteerBatcher;
	readonly pending: Map<string, QueuedTask>;
	readonly assignedTasks: Map<string, AssignedTaskRecord>;
	readonly stoppingMembers: Set<string>;
	readonly bossState: string;
	readonly stopped: boolean;
	readonly closing: boolean;
	readonly isPaused: boolean;

	hasBufferedBossDeliveries(): boolean;
	pausedTarget(name: string): boolean;
	pendingApproval(): HireRequest | undefined;
	codenameOf(name: string): string;
	hasIdleCoalesce(owner: string): boolean;
	deliverBossStallNotice(payload: string, receiptsDone?: readonly { taskId: string; version: number }[]): void;
	deliverMemberStallNotice(
		target: string,
		payload: string,
		department: string | undefined,
		receiptsDone?: readonly { taskId: string; version: number }[],
	): void;
	formatActiveProgress(owner: string): string;
	formatCapacityFooter(owner: string, options?: { forceFull?: boolean }): string;
	findIdleStalledTargets(
		owner: string,
		options: { idleTimeoutMs: number; tasks?: readonly string[] },
	): { targets: StalledTargetDiagnostic[]; text: string };
	hasActiveWorkflowForOwner(owner: string, workflowId?: string): boolean;
	releaseWaitBarrier(
		owner: string,
		reason?: "timeout" | "interrupted",
		deliver?: boolean,
	): { hadBarrier: boolean; delivered: boolean; parked: boolean; remaining: string[] };
}

interface IdleStallWatcher {
	timer: ReturnType<typeof setInterval>;
	idleTimeoutMs: number;
	tasks?: string[];
	generation?: number;
}

export class WaitStallInspector {
	private readonly host: WaitStallInspectorHost;
	private readonly awaitingReplyTargets = new Map<string, Set<string>>();
	private readonly talkDeliveriesInFlight = new Map<string, number>();
	private readonly workflowEffectsInFlight = new Map<string, { owner: string; count: number }>();
	private readonly wakingWaiters = new Set<string>();
	private readonly idleStallWatchers = new Map<string, IdleStallWatcher>();
	/** Barrier owners whose in-memory barriers were snapshotted for a `/reload` handoff (skip handover-book dump on shutdown). */
	private reloadPreservedBarrierOwners: Set<string> | undefined;

	constructor(host: WaitStallInspectorHost) {
		this.host = host;
	}

	/** Reset all transient wait-inspection maps during runtime shutdown. */
	clear(): void {
		for (const watcher of this.idleStallWatchers.values()) clearInterval(watcher.timer);
		this.idleStallWatchers.clear();
		this.awaitingReplyTargets.clear();
		this.talkDeliveriesInFlight.clear();
		this.workflowEffectsInFlight.clear();
		this.wakingWaiters.clear();
		this.reloadPreservedBarrierOwners = undefined;
	}

	/** Arm the per-owner activity-stall wakeup poller for a member `wait({ idleTimeoutMs })` (replaces any previous watcher). */
	armIdleStallWake(
		owner: string,
		options: { idleTimeoutMs: number; tasks?: readonly string[]; generation?: number },
	): void {
		this.clearIdleStallWake(owner);
		const idleMs = Math.floor(options.idleTimeoutMs);
		if (!Number.isFinite(idleMs) || idleMs <= 0) return;
		const pollMs = Math.min(5_000, Math.max(500, Math.floor(idleMs / 4)));
		const tasks = options.tasks?.map((id) => id.trim()).filter(Boolean);
		let watcher!: IdleStallWatcher;
		const timer = setInterval(() => this.tickIdleStallWake(owner, watcher), pollMs);
		timer.unref?.();
		watcher = {
			timer,
			idleTimeoutMs: idleMs,
			...(tasks && tasks.length > 0 ? { tasks: [...new Set(tasks)] } : {}),
			...(options.generation !== undefined ? { generation: options.generation } : {}),
		};
		this.idleStallWatchers.set(owner, watcher);
	}

	clearIdleStallWake(owner: string): void {
		const watcher = this.idleStallWatchers.get(owner);
		if (!watcher) return;
		clearInterval(watcher.timer);
		this.idleStallWatchers.delete(owner);
	}

	private tickIdleStallWake(owner: string, watcher: IdleStallWatcher): void {
		if (this.idleStallWatchers.get(owner) !== watcher) return;
		if (this.host.stopped || this.host.closing) {
			this.clearIdleStallWake(owner);
			return;
		}
		if (this.host.isPaused) return;
		const member = this.host.team.members[owner];
		if (
			!member ||
			(watcher.generation !== undefined && (member.generation ?? 1) !== watcher.generation) ||
			this.host.stoppingMembers.has(owner) ||
			this.host.pausedTarget(owner)
		) {
			this.clearIdleStallWake(owner);
			return;
		}
		const stalled = this.host.findIdleStalledTargets(owner, {
			idleTimeoutMs: watcher.idleTimeoutMs,
			...(watcher.tasks?.length ? { tasks: watcher.tasks } : {}),
		});
		if (stalled.targets.length === 0) return;
		this.clearIdleStallWake(owner);
		const released = this.host.releaseWaitBarrier(owner, "interrupted", true);
		// A released barrier batch (delivered or parked) already owns the wake: a separate stall card would wake the waiter twice.
		if (released.delivered || released.parked) return;
		this.host.deliverMemberStallNotice(owner, stalled.text, member.department);
	}

	clearAwaitingReply(owner: string): void {
		this.awaitingReplyTargets.delete(owner);
	}

	clearWakingWaiter(owner: string): void {
		this.wakingWaiters.delete(owner);
	}

	isBossBarrierPreservedForReload(): boolean {
		return this.reloadPreservedBarrierOwners?.has("boss") === true;
	}

	takeReloadPreservedBarrierOwners(): Set<string> | undefined {
		const owners = this.reloadPreservedBarrierOwners;
		this.reloadPreservedBarrierOwners = undefined;
		return owners;
	}

	noteAwaitingReply(from: string, target: string): void {
		if (!from || !target || from === target) return;
		let set = this.awaitingReplyTargets.get(from);
		if (!set) {
			set = new Set<string>();
			this.awaitingReplyTargets.set(from, set);
		}
		set.add(target);
		// `from` has just talked to / reported to `target`: if `target` was waiting for `from`'s reply, drop that old edge.
		const reverse = this.awaitingReplyTargets.get(target);
		if (reverse) {
			reverse.delete(from);
			if (reverse.size === 0) this.awaitingReplyTargets.delete(target);
		}
	}

	markTalkDeliveryInFlight(target: string, active: boolean): void {
		if (!target) return;
		const cur = this.talkDeliveriesInFlight.get(target) ?? 0;
		if (active) {
			this.talkDeliveriesInFlight.set(target, cur + 1);
		} else if (cur <= 1) {
			this.talkDeliveriesInFlight.delete(target);
		} else {
			this.talkDeliveriesInFlight.set(target, cur - 1);
		}
	}

	markWorkflowEffectInFlight(wfId: string, owner: string, active: boolean): void {
		if (!wfId) return;
		const cur = this.workflowEffectsInFlight.get(wfId);
		if (active) {
			this.workflowEffectsInFlight.set(wfId, { owner: owner || cur?.owner || "boss", count: (cur?.count ?? 0) + 1 });
		} else if (!cur || cur.count <= 1) {
			this.workflowEffectsInFlight.delete(wfId);
		} else {
			this.workflowEffectsInFlight.set(wfId, { owner: cur.owner, count: cur.count - 1 });
		}
	}

	/** Build the diagnostic wake-up text and summary when a member's `wait` timer expires without a buffered barrier release. */
	formatWaitTimeoutWake(owner: string, remaining: readonly string[]): { summary: string; text: string } {
		const suffix = remaining.length ? ` (still in flight: ${remaining.join(", ")})` : "";
		const progress = this.host.formatActiveProgress(owner);
		const capacityFooter = this.host.formatCapacityFooter(owner, { forceFull: true });
		const text = progress
			? `Wait timed out${suffix}; current in-flight progress:\n${progress}\nFollow up as needed or keep going.${capacityFooter}`
			: `Wait timed out${suffix}; check the current progress and keep going.${capacityFooter}`;
		return { summary: `Wait timed out${suffix}`, text };
	}

	/**
	 * Capture all currently waiting members and active wait barriers right before `/reload` shutdown
	 * so waiting roles stay in `wait` across reload instead of being woken with a resume prompt.
	 */
	snapshotReloadWaitState(): ReloadWaitState {
		const now = Date.now();
		const fallbackSec = resolveWaitSeconds(this.host.config.waitTimeoutMs);
		const members: ReloadWaitingMember[] = [];
		for (const member of Object.values(this.host.team.members)) {
			const status = this.host.tracker.get(member.name);
			if (!status || status.state !== "waiting" || this.host.tracker.isForeignRun(member.name)) continue;
			const deadlineAt = this.host.tracker.waitDeadlineOf(member.name);
			const remainingSeconds =
				deadlineAt !== undefined ? Math.max(1, (deadlineAt - now) / 1000) : fallbackSec;
			const watcher = this.idleStallWatchers.get(member.name);
			members.push({
				member: member.name,
				generation: member.generation ?? 1,
				...(status.taskId ? { taskId: status.taskId } : {}),
				remainingSeconds,
				notifyHost: member.role === "manager" || this.host.waitBarriers.has(member.name),
				...(watcher ? { idleTimeoutMs: watcher.idleTimeoutMs } : {}),
				...(watcher?.tasks?.length ? { idleStallTasks: [...watcher.tasks] } : {}),
			});
		}
		const barriers = this.host.waitBarriers.snapshotAll();
		this.reloadPreservedBarrierOwners = new Set(barriers.map((b) => b.owner));
		return { members, barriers };
	}

	restoreWaitStateAfterReload(waitState: ReloadWaitState): void {
		const waitingByMember = new Map<string, ReloadWaitingMember>();
		for (const wm of waitState.members) {
			const member = this.host.team.members[wm.member];
			if (!member || (member.generation ?? 1) !== wm.generation) continue;
			waitingByMember.set(wm.member, wm);
		}
		for (const snap of waitState.barriers) {
			if (snap.owner !== "boss" && !waitingByMember.has(snap.owner)) continue;
			const runningBgIds = new Set(this.host.bgTasks.runningIdsOf(snap.owner));
			const activeRemaining = snap.remaining.filter(
				(id) =>
					this.host.pending.has(id) ||
					this.host.hasActiveWorkflowForOwner(snap.owner, id) ||
					runningBgIds.has(id),
			);
			const restored = this.host.waitBarriers.restore({ ...snap, remaining: activeRemaining });
			if (restored && snap.mode === "all" && activeRemaining.length === 0) {
				// All awaited targets already settled before/during reload: release any buffered receipts cleanly.
				this.host.releaseWaitBarrier(snap.owner, "interrupted", true);
			}
		}
		for (const wm of waitingByMember.values()) {
			if (wm.idleTimeoutMs === undefined) continue;
			this.armIdleStallWake(wm.member, {
				idleTimeoutMs: wm.idleTimeoutMs,
				...(wm.idleStallTasks?.length ? { tasks: wm.idleStallTasks } : {}),
				generation: wm.generation,
			});
		}
		// Restore wait timers for waiting members who have no pending task (e.g. a wait entered during a direct `talk` turn).
		const pendingTargets = new Set<string>();
		for (const task of this.host.pending.values()) pendingTargets.add(task.target);
		for (const wm of waitingByMember.values()) {
			if (pendingTargets.has(wm.member)) continue;
			const memberScope = computeActorReadScope(
				this.host.team,
				wm.member,
				this.host.team.members[wm.member]?.role,
			);
			const hasSubordinateWork =
				this.host.waitBarriers.has(wm.member) ||
				this.host.hasActiveWorkflowForOwner(wm.member) ||
				[...this.host.pending.values()].some((t) =>
					managerOwnsDelegatedTask(t, wm.member, memberScope.actingVacantDepts),
				);
			if (!hasSubordinateWork) continue;
			void this.host.pool.restoreBareWait?.(wm.member, wm.remainingSeconds, wm.notifyHost).catch(() => {});
		}
	}

	/**
	 * Event-driven check for the two kinds of stall in the current wait graph:
	 * 1. Circular-wait deadlock (e.g. `A -> B -> A`): immediately wake the highest-ranked party in the cycle;
	 * 2. Isolated idle wait (every target being waited on is back to `idle`/gone and has no task to run): immediately wake the idle waiter instead of letting it sit up to the 1-hour fallback.
	 */
	checkWaitStalls(justWoken?: ReadonlySet<string>): void {
		if (justWoken) {
			for (const owner of justWoken) this.wakingWaiters.add(owner);
		}
		if (this.host.stopped || this.host.closing || this.host.isPaused) return;
		const waiters = new Set<string>();
		// When boss itself still has buffered/replay receipts waiting to be flushed, this is not an isolated idle wait (it will be woken by settlement shortly).
		if (this.host.bossState === "waiting" && !this.host.hasBufferedBossDeliveries()) {
			waiters.add("boss");
		}
		for (const st of this.host.tracker.all()) {
			if (
				st.state === "waiting" &&
				this.host.team.members[st.name] &&
				!this.host.stoppingMembers.has(st.name) &&
				!this.host.pausedTarget(st.name) &&
				!this.host.steerBatcher.has(st.name) &&
				!this.host.followUpBatcher.has(st.name)
			) {
				waiters.add(st.name);
			}
		}
		if (waiters.size === 0) return;

		const activeNodes = new Set<string>();
		if (
			this.host.bossState === "running" ||
			this.host.steerBatcher.has("boss") ||
			this.host.followUpBatcher.has("boss")
		) {
			activeNodes.add("boss");
		}
		for (const st of this.host.tracker.all()) {
			if (st.state === "running" && this.host.team.members[st.name]) activeNodes.add(st.name);
		}
		for (const job of this.host.pending.values()) {
			if (this.host.team.members[job.target]) activeNodes.add(job.target);
		}
		for (const [target, count] of this.talkDeliveriesInFlight) {
			if (count > 0 && (target === "boss" || this.host.team.members[target])) activeNodes.add(target);
		}
		for (const name of Object.keys(this.host.team.members)) {
			if (this.host.followUpBatcher.has(name) || this.host.steerBatcher.has(name)) activeNodes.add(name);
		}

		const pendingApp = this.host.pendingApproval();
		if (pendingApp) {
			activeNodes.add("__approval__");
		}
		const ownerBgIds = new Map<string, string[]>();
		for (const owner of waiters) {
			const bgIds = this.host.bgTasks.runningIdsOf(owner);
			ownerBgIds.set(owner, bgIds);
			for (const bgId of bgIds) {
				activeNodes.add(`__bg__:${owner}:${bgId}`);
			}
		}
		for (const [wfId, fxState] of this.workflowEffectsInFlight) {
			if (fxState.count > 0) activeNodes.add(`__wf_fx__:${wfId}`);
		}

		const wfRead = readWorkflowLedgerDegraded(this.host.paths);
		const liveWorkflows: Record<string, GraphWorkflowRecord> = wfRead.ledger.workflows;

		const edges = new Map<string, string[]>();
		const priority = new Map<string, number>();
		const modes = new Map<string, WaitMode>();
		for (const owner of waiters) {
			priority.set(owner, owner === "boss" ? 3 : this.host.team.members[owner]?.role === "manager" ? 2 : 1);
			const barrier = this.host.waitBarriers.get(owner);
			// An active mode="all" barrier must wait for every target; a default wait or mode="any" event filter follows wait(any) semantics,
			// where one advancing target wakes it, so as long as another advancing path exists on the cycle it is not a deadlock.
			modes.set(owner, barrier && barrier.mode === "all" && barrier.remaining.size > 0 ? "all" : "any");
			edges.set(
				owner,
				this.waitStallTargetsOf(owner, barrier, ownerBgIds.get(owner) ?? [], pendingApp, liveWorkflows, activeNodes),
			);
		}

		const stalls = detectWaitStalls({ waiters, activeNodes, edges, priority, modes });
		for (const stall of stalls) {
			const target = stall.kind === "deadlock" ? stall.breaker : stall.waiter;
			if (this.wakingWaiters.has(target)) continue;
			if (this.host.hasIdleCoalesce(target)) continue;
			if (target !== "boss" && (this.host.stoppingMembers.has(target) || this.host.pausedTarget(target))) continue;
			this.wakingWaiters.add(target);

			const released = this.host.waitBarriers.release(target, "interrupted");
			const buffered = released?.text;
			const releasedDone = (released?.collected ?? [])
				.filter((item): item is typeof item & { taskId: string; receiptVersion: number } =>
					Boolean(item.taskId) && item.receiptVersion !== undefined,
				)
				.map((item) => ({ taskId: item.taskId, version: item.receiptVersion }));
			let notice: string;
			if (stall.kind === "deadlock") {
				const chain = stall.cycle.map((n) => (n === "boss" ? "boss" : this.host.codenameOf(n))).join(" → ");
				notice = `[ordon DEADLOCK WARNING] Circular wait detected (${chain}); all parties are waiting and will not advance on their own, so you were woken early to break the deadlock — decide, reply, or continue the task directly.`;
			} else {
				notice = "[ordon WAIT OVER] The tasks or conversation partners you were waiting for are no longer in flight (they ended or are idle, so no further receipt will arrive); you were woken early — check the current state and continue.";
			}
			const payload = buffered ? `${notice}\n\n${buffered}` : notice;
			if (target === "boss") {
				this.host.deliverBossStallNotice(payload, releasedDone.length ? releasedDone : undefined);
			} else {
				this.host.deliverMemberStallNotice(
					target,
					payload,
					this.host.team.members[target]?.department,
					releasedDone.length ? releasedDone : undefined,
				);
			}
		}
	}

	/** Compute which target member names each role in `waiting` state is waiting on (for weak hints and wait edges in the visualization view). */
	waitingTargetsMap(): Map<string, string[]> {
		const out = new Map<string, string[]>();
		const liveWorkflows = readWorkflowLedgerDegraded(this.host.paths).ledger.workflows;
		const record = (owner: string): void => {
			const { targets, explicit } = this.waitTargetsOf(owner, undefined, liveWorkflows);
			// An explicit wait whose targets resolve to no member (bg-only/gate-only) keeps an empty entry so views never
			// fall back to listing unrelated pending/running work.
			if (targets.length > 0 || explicit) out.set(owner, targets);
		};
		if (this.host.bossState === "waiting") record("boss");
		for (const st of this.host.tracker.all()) {
			if (
				st.state !== "waiting" ||
				!this.host.team.members[st.name] ||
				this.host.stoppingMembers.has(st.name) ||
				this.host.pausedTarget(st.name)
			) {
				continue;
			}
			record(st.name);
		}
		return out;
	}

	/**
	 * Resolve concrete stall-graph targets for a live running workflow (`{ run }` gates, running agent steps,
	 * queued pool steps, and unfired external upstream workflows).
	 *
	 * - Running/gate-queued `{ run }` nodes execute asynchronously on the host without waiting on any member,
	 *   so they seed a synthetic active node `__wf_run__:<wfId>`.
	 * - Running agent steps resolve to their real member target so circular `manager <-> worker` deadlocks
	 *   and crashed/idle orphan workers are still detected accurately.
	 */
	private collectWorkflowStallTargets(
		wfId: string,
		liveWorkflows: Readonly<Record<string, GraphWorkflowRecord>>,
		activeNodes: Set<string>,
		out: Set<string>,
		visited = new Set<string>(),
	): void {
		if (visited.has(wfId)) return;
		visited.add(wfId);
		const wf = Object.hasOwn(liveWorkflows, wfId) ? liveWorkflows[wfId] : undefined;
		if (!wf || wf.status !== "running") return;

		for (const node of Object.values(wf.nodes)) {
			if (node.state !== "running") continue;
			if (node.kind === "run") {
				const runNode = `__wf_run__:${wf.id}`;
				activeNodes.add(runNode);
				out.add(runNode);
				continue;
			}
			const stepRec = node.taskId ? this.host.assignedTasks.get(node.taskId) : undefined;
			const stepJob = node.taskId ? this.host.pending.get(node.taskId) : undefined;
			if (stepRec?.waitingPool === true) {
				const poolName = stepRec.pool?.trim();
				const pool = poolName
					? (this.host.team.pools ?? []).find(
							(p) => p.name === poolName && (p.department === wf.ownerDepartment || !wf.ownerDepartment),
						) ?? (this.host.team.pools ?? []).find((p) => p.name === poolName)
					: undefined;
				let addedPoolMember = false;
				for (const memberName of pool?.members ?? []) {
					if (
						!this.host.team.members[memberName] ||
						this.host.stoppingMembers.has(memberName) ||
						this.host.pausedTarget(memberName)
					) {
						continue;
					}
					const st = this.host.tracker.get(memberName)?.state;
					if (st === "running" || st === "waiting" || activeNodes.has(memberName)) {
						out.add(memberName);
						addedPoolMember = true;
					}
				}
				if (!addedPoolMember && stepJob?.target && this.host.team.members[stepJob.target]) {
					out.add(stepJob.target);
				}
				continue;
			}
			const member =
				stepJob?.target ??
				node.assignedMember ??
				(stepRec && !stepRec.target.startsWith("pool:") ? stepRec.target : undefined) ??
				(node.target && this.host.team.members[node.target] ? node.target : undefined);
			if (member && (member === "boss" || this.host.team.members[member])) {
				out.add(member);
			}
		}

		for (const edge of wf.edges) {
			if (Object.hasOwn(wf.nodes, edge.from)) continue;
			if ((wf.edgeStates[edge.id]?.token ?? "none") !== "none") continue;
			if (Object.hasOwn(liveWorkflows, edge.from) && liveWorkflows[edge.from]?.status === "running") {
				this.collectWorkflowStallTargets(edge.from, liveWorkflows, activeNodes, out, visited);
				continue;
			}
			const extTarget = this.host.pending.get(edge.from)?.target ?? this.host.assignedTasks.get(edge.from)?.target;
			if (extTarget && (extTarget === "boss" || this.host.team.members[extTarget])) {
				out.add(extTarget);
			}
		}
	}

	/** Wait targets for stall detection: extends real member targets with synthetic active nodes for running `bg_task`s, running workflow `{ run }` nodes, and pending human approvals, honoring `targets`, `mode="all"`, and `events` filters. */
	private waitStallTargetsOf(
		owner: string,
		barrier: BarrierEntry | undefined,
		bgIds: readonly string[],
		pendingApp: HireRequest | undefined,
		liveWorkflows: Readonly<Record<string, GraphWorkflowRecord>>,
		activeNodes: Set<string>,
	): string[] {
		const targets = new Set<string>();
		const bgSet = new Set(bgIds);
		const canWaitApproval = Boolean(pendingApp && (owner === "boss" || pendingApp.applicant?.name === owner));
		const ownerScope = this.ownerScopeOf(owner);
		const explicitTargets =
			barrier && barrier.mode === "all" && barrier.remaining.size > 0
				? [...barrier.remaining]
				: barrier && barrier.mode === "any" && barrier.targets.length > 0
					? barrier.targets
					: undefined;
		if (explicitTargets) {
			for (const id of explicitTargets) {
				if (bgSet.has(id)) {
					targets.add(`__bg__:${owner}:${id}`);
					continue;
				}
				if ((this.workflowEffectsInFlight.get(id)?.count ?? 0) > 0) {
					targets.add(`__wf_fx__:${id}`);
					continue;
				}
				if (Object.hasOwn(liveWorkflows, id) && liveWorkflows[id]?.status === "running") {
					this.collectWorkflowStallTargets(id, liveWorkflows, activeNodes, targets);
					continue;
				}
				const target = this.host.pending.get(id)?.target ?? this.host.assignedTasks.get(id)?.target;
				if (target && (target === "boss" || this.host.team.members[target])) targets.add(target);
			}
			return [...targets];
		}
		const events = barrier?.events;
		const hasEventFilter = Boolean(events && events.size > 0);
		const includeMembers =
			!hasEventFilter ||
			events!.has("delivery") ||
			events!.has("progress") ||
			events!.has("blocker") ||
			events!.has("stalled") ||
			events!.has("talk");
		const includeBg = !hasEventFilter || events!.has("bg_complete") || events!.has("bg_failed");
		const includeApproval = !hasEventFilter || events!.has("approval");
		if (includeMembers) {
			for (const target of this.waitTargetsOf(owner, ownerScope, liveWorkflows).targets) targets.add(target);
			for (const [wfId, fxState] of this.workflowEffectsInFlight) {
				if (fxState.count > 0 && (fxState.owner === owner || owner === "boss")) {
					targets.add(`__wf_fx__:${wfId}`);
				}
			}
			for (const wf of Object.values(liveWorkflows)) {
				if (wf.status !== "running") continue;
				const wfDept = (wf.ownerDepartment ?? "").trim();
				const ownsWf =
					wf.owner === owner ||
					(owner === "boss"
						? Boolean(wfDept && ownerScope.actingVacantDepts.has(wfDept))
						: ownerScope.canOwnWorkflow(wf));
				if (ownsWf) {
					this.collectWorkflowStallTargets(wf.id, liveWorkflows, activeNodes, targets);
					continue;
				}
				// Department workflows running under a subordinate manager: if Boss (or an upper manager) has an open
				// task delegated to that manager — or Boss has an unfiltered wait with a live department `{ run }` gate —
				// keep the superior's wait alive even if the manager ended its turn idle without calling `wait()`.
				if (owner === "boss") {
					const hasOpenTaskForManager = [...this.host.assignedTasks.values()].some(
						(rec) =>
							rec.target === wf.owner &&
							(rec.assigner === "boss" || rec.assigner === "user") &&
							(rec.state === "active" || rec.state === "queued") &&
							rec.reportedDone !== true,
					);
					const hasRunningDeptRunNode = Object.values(wf.nodes).some(
						(n) => n.kind === "run" && n.state === "running",
					);
					if (hasOpenTaskForManager || hasRunningDeptRunNode) {
						this.collectWorkflowStallTargets(wf.id, liveWorkflows, activeNodes, targets);
					}
				}
			}
		}
		if (includeBg) {
			for (const bgId of bgIds) targets.add(`__bg__:${owner}:${bgId}`);
		}
		if (includeApproval && canWaitApproval) {
			targets.add("__approval__");
		}
		return [...targets];
	}

	/** Owner workflow/delegation scope, including boss-backed and manager-backed vacant departments. */
	private ownerScopeOf(owner: string): ActorReadScope {
		return computeActorReadScope(this.host.team, owner, this.host.team.members[owner]?.role);
	}

	/** Real member/boss wait targets used by visualization views (never emits synthetic `__bg__:` or `__approval__` nodes). */
	private waitTargetsOf(
		owner: string,
		ownerScope: ActorReadScope = this.ownerScopeOf(owner),
		liveWorkflows?: Readonly<Record<string, GraphWorkflowRecord>>,
	): { targets: string[]; explicit: boolean } {
		const targets = new Set<string>();
		const barrier = this.host.waitBarriers.get(owner);
		const explicitTargets =
			barrier && barrier.mode === "all" && barrier.remaining.size > 0
				? [...barrier.remaining]
				: barrier && barrier.mode === "any" && barrier.targets.length > 0
					? barrier.targets
					: undefined;
		if (explicitTargets) {
			const workflows = liveWorkflows ?? readWorkflowLedgerDegraded(this.host.paths).ledger.workflows;
			const activeNodes = new Set<string>();
			for (const id of explicitTargets) {
				if (Object.hasOwn(workflows, id) && workflows[id]?.status === "running") {
					const resolved = new Set<string>();
					this.collectWorkflowStallTargets(id, workflows, activeNodes, resolved);
					for (const target of resolved) {
						if (target === "boss" || this.host.team.members[target]) targets.add(target);
					}
					continue;
				}
				const target = this.host.pending.get(id)?.target ?? this.host.assignedTasks.get(id)?.target;
				if (target && (target === "boss" || this.host.team.members[target])) targets.add(target);
			}
			return { targets: [...targets], explicit: true };
		}
		for (const job of this.host.pending.values()) {
			const jobOwner = job.assigner || "boss";
			const ownsJob =
				owner === "boss"
					? jobOwner === owner || managerOwnsDelegatedTask(job, owner, ownerScope.actingVacantDepts)
					: managerOwnsDelegatedTask(job, owner, ownerScope.actingVacantDepts);
			if (ownsJob && this.host.team.members[job.target]) targets.add(job.target);
		}
		for (const target of this.awaitingReplyTargets.get(owner) ?? []) {
			if (target === "boss" || this.host.team.members[target]) targets.add(target);
		}
		if (owner === "boss" && targets.size === 0) {
			for (const st of this.host.tracker.all()) {
				if ((st.state === "running" || st.state === "waiting") && this.host.team.members[st.name]) {
					targets.add(st.name);
				}
			}
		}
		return { targets: [...targets], explicit: false };
	}
}
