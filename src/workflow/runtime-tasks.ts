import type { NotPromise } from "../project/lock.js";
import { reportFile } from "../project/paths.js";
import type { TaskOutcome } from "../rack/host.js";
import { resolveMemberModelConfig } from "../rack/model-spec.js";
import type { ContextMode } from "../rack/rack-protocol.js";
import { ZERO_USAGE, type Member, type MemberCost, type MemberUsage, type Role } from "../team/types.js";
import type { TaskPatchInput, WriteScopeEntry } from "./brief.js";
import type { TaskLifecycleState } from "./inject.js";
import { appendTaskMetric, usageDelta } from "./metrics.js";
import type { SnapshotMemory } from "./report.js";
import type { DependencyUpstreamHistoryView, TaskDependency } from "./task-deps.js";
import {
	buildDependencyHistoryMap,
	reconcileDependentTasksForHost,
	recordTaskWorktreeDroppedUnmergedForHost,
	recordTaskWorktreeMergedForHost,
} from "./tasks/dependencies.js";
import {
	collectWriteScopeOverlapWarningsForHost,
	insertTaskForHost,
	newPendingTaskForHost,
	registerTaskForHost,
	releaseQueueSlotForHost,
	resolveTaskLineageForHost,
	rollbackRegistrationForHost,
	type DispatchInsertOptions,
} from "./tasks/dispatch.js";
import {
	composeTaskPromptForHost,
	describeForeignDeliveries,
	executeTaskBodyForHost,
	isUpstreamApiOrPolicyError,
	queueTaskForHost,
	requeueSurvivingConcurrentTasksForHost,
	settleDeliveredReportForHost,
	settleTaskOutcomeForHost,
	type ExecutionHooks,
	type TimeoutRecord,
} from "./tasks/execution.js";
import {
	getMemberProfilesTextForHost,
	getTaskTextForHost,
	resetMemberProfilesForHost,
	summarizeTaskProfileMetrics,
	TASK_LEDGER_UNREADABLE_PREFIX,
	TASK_NOT_FOUND_PREFIX,
} from "./tasks/query.js";
import { releaseOwnWorktreeClaimsForHost, resumeTasksForHost } from "./tasks/recovery.js";
import {
	releaseAbandonedPendingForHost,
	reworkTaskForHost,
	sendTalkForHost,
	startReworkForHost,
	type ReworkPlan,
} from "./tasks/rework.js";
import {
	finishTaskForHost,
	finishTasksForHost,
	type BossRootMetricSpec,
	type FinishTaskOptions,
	type FinishTasksBatchOptions,
} from "./tasks/settlement.js";
import {
	SETTLE_STATES,
	START_STATES,
	type StartGate,
} from "./tasks/shared.js";
import { updatePlanForHost, updateTaskForHost } from "./tasks/update.js";
import type {
	AssignedTaskRecord,
	BatchFinishTaskResult,
	FinishTaskResult,
	QueuedTask,
	ReloadTask,
	ReworkTaskResult,
	RuntimeHost,
	SendTalkResult,
	TalkResult,
	UpdatePlanResult,
	UpdateTaskResult,
} from "./runtime-types.js";
import type { TaskStart } from "./task-journal.js";
import { stampPlanEpoch } from "./task-plan.js";
import type { WorkingTreeSnapshot } from "./worktree.js";
import type { BufferedReceipt } from "./wait-barrier.js";
import {
	readTaskLedger,
	type TaskStoreMutateOptions,
	type TaskStoreMutation,
} from "./task-store.js";
import type { TaskMetricMeta, UsageSnapshot } from "./task-usage.js";

export { describeForeignDeliveries, isUpstreamApiOrPolicyError, SETTLE_STATES, START_STATES, type StartGate };
/**
 * Sole prefix of a `getTaskText` receipt when an explicit taskId does not match.
 *
 * The tool entry (`src/tools/boss/get-task.ts`) marks the receipt as failed (`isError`) based on it:
 * with plain text "task not found" and no error flag, the model treats a miss as a successful return.
 */
export { TASK_LEDGER_UNREADABLE_PREFIX, TASK_NOT_FOUND_PREFIX };
/** Moves the write identity inside the same `plan` transaction that writes the checklist (an unpersisted transaction leaves both untouched). */
export { stampPlanEpoch };

/**
 * Task lifecycle and execution-engine controller:
 * - persists the unified open-tasks ledger (`tasks.json` v2, read-modify-write per lock across foregrounds)
 * - delegates lifecycle concerns to focused modules under `src/workflow/tasks/`
 */
export class TaskController {
	private readonly host: RuntimeHost;
	/**
	 * The sanitized scene of a member's most recent timeout abort (memory only, isolated by generation).
	 * It is attached automatically once on the next new dispatch or rework to the same member, so the member does not see only `Command aborted` and re-run the deadlocking command verbatim.
	 */
	private lastTimeoutByMember = new Map<string, TimeoutRecord>();
	/** Same-process finish re-entry set: blocks a concurrent second finish_task for the same task during two-phase finish (stop the turn first, then delete the live ledger row); also read by the acceptance pipeline so deferred checks cannot race a finishing task. */
	readonly finishingTasks = new Set<string>();
	/**
	 * Ticket ids whose latest `resumeOne` failed: their ledger row stays `active` for the next recovery, but they have not been
	 * enqueued in this process, so every backfill entry (`resumeTasks`, task-body activation, reload) must skip them or an empty
	 * bucket would dilute the surviving tickets. Cleared once any later enqueue/resume succeeds (or the ticket settles).
	 */
	private readonly unresumedTaskIds = new Set<string>();
	/** Cumulative foreground Boss usage watermark already written to `metrics.jsonl` by previous root task settlements. */
	private bossMetricWatermark: { usage: MemberUsage; cost: number } | undefined;
	/**
	 * Deferred Boss root-task metric awaiting the end of the foreground turn (`agent_settled`): when Boss calls
	 * `finish_task` mid-turn, the trailing user-summary LLM turn runs immediately afterwards, so flushing on settle
	 * bills the summary turn to the settled root task instead of omitting it or leaking it into the next root task.
	 */
	private pendingBossRootMetric:
		| { taskId: string; status: "done" | "cancelled"; startedAt: number; title?: string; rootTaskId?: string }
		| undefined;

	constructor(host: RuntimeHost) {
		this.host = host;
	}

	private writeBossRootMetric(
		pending: { taskId: string; status: "done" | "cancelled"; startedAt: number; title?: string; rootTaskId?: string },
		finishedAt: number,
	): "written" | "no-delta" | "failed" {
		try {
			const bossAfter = this.host.options.getBossUsage?.();
			if (!bossAfter) {
				console.warn(
					`[pi-steward] boss metric of ${pending.taskId} could not be written: Boss usage is unavailable; pending state is kept for retry`,
				);
				return "failed";
			}
			const before = this.bossMetricWatermark ?? { usage: { ...ZERO_USAGE }, cost: 0 };
			const deltaUsage = usageDelta(before.usage, bossAfter.usage);
			const deltaCost = Math.max(0, bossAfter.cost - before.cost);
			if (deltaUsage.total <= 0 && deltaCost <= 0) {
				this.bossMetricWatermark = { usage: { ...bossAfter.usage }, cost: bossAfter.cost };
				return "no-delta";
			}
			const startedAt = Math.min(pending.startedAt, finishedAt);
			appendTaskMetric(this.host.paths, {
				version: 1,
				taskId: pending.taskId,
				member: "boss",
				codename: "boss",
				role: "boss",
				department: "",
				status: pending.status,
				startedAt,
				finishedAt,
				durationMs: Math.max(0, finishedAt - startedAt),
				usage: deltaUsage,
				cost: deltaCost,
				worktree: false,
				retries: 0,
				round: 1,
				...(bossAfter.model ? { model: bossAfter.model } : {}),
				...(pending.title ? { title: pending.title } : {}),
				...(pending.rootTaskId ? { rootTaskId: pending.rootTaskId } : {}),
			});
			// Only advance the watermark after the metric append succeeded; a thrown fs error must not lose this delta.
			this.bossMetricWatermark = { usage: { ...bossAfter.usage }, cost: bossAfter.cost };
			return "written";
		} catch (error) {
			// A failed Boss metrics persist does not block finish or settle, but keep the delta for a later retry.
			console.warn(
				`[pi-steward] boss metric of ${pending.taskId} could not be written: ${error instanceof Error ? error.message : String(error)}; pending state is kept for retry`,
			);
			return "failed";
		}
	}

	flushPendingBossMetrics(finishedAt = Date.now()): boolean {
		const pending = this.pendingBossRootMetric;
		if (!pending) return false;
		const result = this.writeBossRootMetric(pending, finishedAt);
		if (result === "failed") return false;
		// Clear only on success or an explicit no-delta determination; failures retain pending (and the watermark) for retry.
		this.pendingBossRootMetric = undefined;
		return result === "written";
	}

	private recordBossRootMetric(spec: BossRootMetricSpec, finishedAt: number): void {
		this.flushPendingBossMetrics(finishedAt);
		// If an earlier pending metric still failed to flush, keep it as the sole owner of the unadvanced watermark
		// instead of issuing a second direct write that could bill the earlier delta to `spec` while leaving pending set.
		if (this.pendingBossRootMetric) return;
		if (this.host.bossState === "running") {
			this.pendingBossRootMetric = spec;
		} else {
			const result = this.writeBossRootMetric(spec, finishedAt);
			if (result === "failed") this.pendingBossRootMetric = spec;
		}
	}

	loadAssignedTasks(): void {
		this.host.taskStore.load();
	}

	/**
	 * Backfill this member's same-generation tickets still in an active execution state (`state === "active"` and not `reportedDone`)
	 * into the `usageTracker.active` apportionment set, so that after pause/resume, a reload or a single rework reactivation the other parallel active tickets are not recorded as 0.
	 *
	 * - Non-writing roles (manager/reviewer): all active tickets are visible in parallel in the same turn, so always backfill every missing active sibling ticket;
	 * - Writing roles (worker): serial execution, so backfill only when there is still no active bucket (e.g. woken by talkOnly or the first usage after a crash/pause).
	 */
	ensureActiveUsageBuckets(
		memberName: string,
		generation: number,
		current: UsageSnapshot,
		options?: { now?: number; onlyIfEmpty?: boolean },
	): void {
		const member = this.host.team.members[memberName];
		if (!member || (member.generation ?? 1) !== generation) return;
		const hasActive = this.host.usageTracker.hasActiveBuckets(memberName, generation);
		if (hasActive && (options?.onlyIfEmpty || this.host.isSerialTask(memberName))) return;
		const now = options?.now ?? Date.now();
		const model = resolveMemberModelConfig(member, this.host.config, this.host.defaultModel, this.host.team).model;
		const entries: Array<{ taskId: string; meta: TaskMetricMeta }> = [];
		for (const rec of this.host.assignedTasks.values()) {
			if (rec.target !== memberName) continue;
			if (rec.state !== "active" || rec.reportedDone === true) continue;
			if (rec.generation !== undefined && rec.generation !== generation) continue;
			// A failed recovery keeps the row active for a retry but never enqueued it: skip it here, whichever entry (resume backfill
			// or a sibling's task-body activation) triggers the backfill, so it cannot come back as an empty apportionment bucket.
			if (this.unresumedTaskIds.has(rec.taskId)) continue;
			entries.push({
				taskId: rec.taskId,
				meta: {
					member: memberName,
					generation,
					role: member.role,
					department: member.department ?? "",
					...(model ? { model } : {}),
					worktree: Boolean(rec.worktreeBranch || this.host.worktreeOf(rec.taskId)),
					startedAt: rec.run?.started?.at ?? rec.createdAt ?? now,
				},
			});
		}
		if (entries.length === 0) return;
		this.host.usageTracker.ensureConcurrentActive(memberName, generation, entries, current, now);
	}

	reloadAssignedTasks(force = false): void {
		this.host.taskStore.reload(force);
	}

	/**
	 * Safe cross-foreground change of the unified task ledger (`tasks.json` v2): take the project lock, read from disk → local change → atomic write → sync this process's memory.
	 *
	 * Two semantics when the ledger is not persisted (see `TaskStore.mutate`):
	 * - `strict: true`: throw `TaskLedgerUnpersistedError` (the caller must handle it, e.g. create/finish/rollback delete);
	 * - non-strict: do not throw, emit an `onWarning` and return `{ applied: false, reason }` — these call sites are almost all in the
	 *   async main flow of member processes and receipts, where throwing would break the dispatch/submission main chain.
	 *
	 * Returns `TaskStoreMutation<T>`: `applied: false` means this change was **not persisted**, and the caller must not treat it as success.
	 *
	 * The callback is a passthrough into `TaskStore.mutate`'s `withStateLock` transaction, so it keeps the same
	 * `T & NotPromise<T>` constraint: an async/thenable callback must stay a compile error at this boundary too.
	 */
	mutateAssignedTasks<T>(
		mutate: (tasks: Map<string, AssignedTaskRecord>, markDirty: () => void) => T & NotPromise<T>,
		options?: Omit<TaskStoreMutateOptions<T>, "closing">,
	): TaskStoreMutation<T> {
		return this.host.taskStore.mutate(mutate, {
			...options,
			closing: this.host.closing,
			onUnpersisted: options?.onUnpersisted ?? ((message) => this.host.onWarning(message)),
		});
	}

	assignedTasksOf(name: string): AssignedTaskRecord[] {
		return this.host.taskStore.ofMember(name);
	}

	/**
	 * Unified wait wrap-up when a task is force-stopped, cancelled or exits early with an error:
	 * - `mode="all"` (with a `waitBarrier`): remove the matching `taskId` from the barrier's `remaining`, and release immediately once everything is wrapped up;
	 * - `mode="any"` (no barrier, strategy A1): as long as the dispatcher is currently `waiting` (and not paused/stopped, and not cancelled by the person themselves),
	 *   send a system notification wake-up at once, instead of idling up to the 1-hour fallback.
	 */
	private notifyWaitersTaskEnded(
		items: ReadonlyArray<{ taskId: string; target: string; assigner?: string }>,
		options: {
			kind: "done" | "cancelled";
			reason?: string;
			skipOwners?: ReadonlySet<string>;
			skipBarrierOwners?: ReadonlySet<string>;
		},
	): void {
		if (this.host.stopped || this.host.closing || items.length === 0) return;
		const ids = new Set(items.map((item) => item.taskId));
		const wokenOwners = new Set<string>();
		const barrierOwners = new Set<string>();
		// 1) The mode="all" barrier must settle under the existing semantics (including paused members going through releaseBarrierEntry → deliverMemberDirect into the handover ledger).
		for (const entry of this.host.waitBarriers.settle(ids, options.kind)) {
			barrierOwners.add(entry.owner);
			if (options.skipBarrierOwners?.has(entry.owner)) continue;
			// Use the task id this barrier itself just collected: a batch can carry ends from different assigners, so
			// items[0] may belong to another barrier/owner and would mislabel the receipt metadata and handover entry.
			const taskId = entry.collected.at(-1)?.taskId ?? items[0]!.taskId;
			this.releaseBarrierEntry(entry, taskId);
			wokenOwners.add(entry.owner);
		}
		if (this.host.isPaused) return;
		// 2) mode="any" (strategy A1): for dispatchers currently in waiting without an active barrier, merge per dispatcher and wake immediately.
		const byAssigner = new Map<string, Array<{ taskId: string; target: string }>>();
		for (const item of items) {
			const owner = item.assigner ?? "boss";
			if (owner === "user") continue;
			if (options.skipOwners?.has(owner) || options.skipBarrierOwners?.has(owner)) continue;
			if (barrierOwners.has(owner) || this.host.waitBarriers.has(owner)) continue;
			const isWaiting = owner === "boss"
				? this.host.bossState === "waiting"
				: this.host.tracker.get(owner)?.state === "waiting";
			if (!isWaiting) continue;
			if (owner !== "boss" && (this.host.stoppingMembers.has(owner) || this.host.pausedTarget(owner))) continue;
			const list = byAssigner.get(owner) ?? [];
			list.push({ taskId: item.taskId, target: item.target });
			byAssigner.set(owner, list);
		}
		for (const [owner, stoppedList] of byAssigner) {
			const remainingCount = [...this.host.pending.values()].filter((job) => (job.assigner ?? "boss") === owner).length;
			const label = options.kind === "done" ? "settled" : "stopped/cancelled";
			const reasonNote = options.reason ? ` (${options.reason})` : "";
			const summary = stoppedList
				.map((entry) => `${entry.taskId} (${this.host.codenameOf(entry.target)})`)
				.join(", ");
			const tail = remainingCount > 0 ? `${remainingCount} task(s) of yours are still in flight; decide whether to adjust or keep waiting.` : "No other in-flight tasks remain; decide the next action.";
			const notice = `[steward] The task(s) ${summary} you dispatched are now ${label}${reasonNote}. ${tail}`;
			if (owner === "boss") {
				this.host.deliverBossDirect(notice, true);
			} else {
				this.host.deliverMemberDirect(owner, notice, {
					from: "steward",
					taskId: stoppedList[0]!.taskId,
					department: this.host.team.members[owner]?.department,
				});
			}
			wokenOwners.add(owner);
		}
		this.host.checkWaitStalls(wokenOwners);
	}

	cancelTasks(targets?: ReadonlySet<string>): number {
		let cancelled = 0;
		const interrupted: Array<{ taskId: string; target: string; assigner?: string }> = [];
		for (const [taskId, task] of this.host.pending) {
			if (targets && !targets.has(task.target)) continue;
			this.host.pending.delete(taskId);
			this.host.concurrentTasks.delete(taskId);
			task.cancellation.abort();
			interrupted.push({ taskId, target: task.target, assigner: task.assigner });
			cancelled += 1;
		}
		if (interrupted.length > 0) {
			this.notifyWaitersTaskEnded(interrupted, {
				kind: "cancelled",
				reason: "task stopped",
				skipBarrierOwners: targets,
			});
		}
		return cancelled;
	}

	/**
	 * Pause via stop-work: drop the pending / concurrentTasks identity and abort the signal, but **do not touch** `tasks.json`,
	 * `assigned-tasks.json` or `waitBarriers` (no "task cancelled" notice; keep the state so `resumeWork` can restore it).
	 */
	pausePendingTasks(taskIds: ReadonlySet<string>): Promise<void>[] {
		const promises: Promise<void>[] = [];
		for (const [taskId, task] of [...this.host.pending]) {
			if (!taskIds.has(taskId)) continue;
			const running = this.host.taskPromises.get(taskId);
			if (running) promises.push(running);
			this.host.pending.delete(taskId);
			this.host.concurrentTasks.delete(taskId);
			if (!task.cancellation.signal.aborted) {
				task.cancellation.abort();
			}
		}
		return promises;
	}

	/**
	 * Cut only the "result channel": **drop the pending identity + abort the signal + cancellation notice**, not a single word of the ledger changes.
	 *
	 * The difference from `cancelTasks` is the match key: here it is precise by **taskId** rather than `task.target`'s name —
	 * a same-name new generation already registered in pending during the stop window must never be hit by name.
	 * Why the `pending` identity is dropped too: in `queueTask`, `pending.set(taskId, pending)` and
	 * `.then(() => this.executeTaskBody(taskId, pending, reportPath))` capture **the same reference**, and
	 * `executeTaskBody`'s opening `const { target, cancellation } = pending;` destructures lazily —
	 * if only the signal is aborted and the old object is left in `pending`, a later recovery puts a new `AbortController` on the old object,
	 * the queued turn that has not started yet reads the new controller after resume, `active()` becomes true, and **the old turn revives**.
	 * So the old identity is cleaned out here (the old turn's next checkpoint necessarily exits on `pending.get(taskId) !== pending`),
	 * and on recovery failure `recoverQuiesced` re-queues with a **new object**.
	 */
	quiesceTasks(taskIds: ReadonlySet<string>): number {
		let cancelled = 0;
		const interrupted: Array<{ taskId: string; target: string; assigner?: string }> = [];
		const stoppedTargets = new Set<string>();
		for (const [taskId, task] of [...this.host.pending]) {
			if (!taskIds.has(taskId)) continue;
			this.host.pending.delete(taskId);
			this.host.concurrentTasks.delete(taskId);
			if (!task.cancellation.signal.aborted) {
				task.cancellation.abort();
				interrupted.push({ taskId, target: task.target, assigner: task.assigner });
				stoppedTargets.add(task.target);
				cancelled += 1;
			}
		}
		if (interrupted.length > 0) {
			this.notifyWaitersTaskEnded(interrupted, {
				kind: "cancelled",
				reason: "member paused",
				skipOwners: stoppedTargets,
			});
		}
		return cancelled;
	}

	/**
	 * Recovery failure: restore the same-generation tasks extinguished in the early phase to a resumable shape (a new generation never takes over).
	 *
	 * Both inputs are **latest** values, not the pre-stop snapshot:
	 * - `quiesced` is the entry-reference snapshot taken before stopping. After a successful abort the turn wrap-up removes the entry from `pending`
	 *   (`queueTask`'s finally), so a taskId alone cannot put it back; this reference must be `set` back into the map.
	 * - `generations` are the generations of the **current on-disk roster** (passed in by the caller after reload), not captured before stopping:
	 *   during the stop window a member may have been re-hired as a new generation, paused or moved to another department, and restoring from an old snapshot would revive work someone already voided.
	 *   A member no longer in the latest roster (`get` misses) is never restored.
	 * Signal reset and re-queueing only happen on the "same generation" branch, and **must go through `queueTask`**:
	 * - swapping `cancellation` in place (`task.cancellation = new AbortController()`) is a **fake revival** —
	 *   `executeTaskBody` destructures `const { cancellation } = pending` at its entry, so swapping the controller does not reach that copy,
	 *   the old turn still exits as "aborted" at its next checkpoint; and the object in `pending` with the new signal has no promise driving it,
	 *   so the ledger stays `active` forever while nothing runs in the process — a zombie.
	 * - So the old identity is first removed from `pending`/`concurrentTasks` (so the still-running old turn loses its credential immediately and exits quietly),
	 *   then `queueTask` is really called with a **new task identity** (new object + new `AbortController` + `resuming: true`),
	 *   which re-`set`s `pending` and really runs it once more behind the member's existing queue tail.
	 *   `resuming: true` makes `prepareTaskWorkspace` take the "restore an existing worktree" path, the same shape as `resumeTasks`.
	 *
	 * Returns the number of attempts **accepted by the queue**: a synchronous `queueTask` throw (e.g. `RowVanished`) is the only failure observable
	 * before returning and is not counted (it only warns), while the queue promise settles when the resumed run finishes — potentially long after
	 * this count is already in the caller's hands — so a later rejection never mutates the count and is reported through `onWarning` instead.
	 */
	async recoverQuiesced(quiesced: ReadonlyMap<string, QueuedTask>, generations: ReadonlyMap<string, number>): Promise<number> {
		let resumed = 0;
		for (const [taskId, task] of quiesced) {
			const current = this.host.pending.get(taskId);
			// Already replaced by another object: do not grab it (it may be a new generation from the stop window or someone else's re-queue).
			if (current && current !== task) continue;
			const generation = generations.get(task.target);
			const sameGeneration = generation !== undefined && (task.generation === undefined || task.generation === generation);
			const ours = current === task;
			if (ours) {
				// The old identity is always removed: a different generation is not taken over (these tasks belong to the generation that was replaced/paused),
				// and for the same generation it is so that `queueTask` can attach a new identity, leaving no "no promise driving it" zombie.
				this.host.pending.delete(taskId);
				this.host.concurrentTasks.delete(taskId);
			}
			if (!sameGeneration) continue;
			try {
				// `requireExistingRow` is mandatory here, exactly like `startRework`/`resumeOne`: the quiesce+abort window spans an `await`, so another
				// front-end may already have settled this ticket; rebuilding it from this stale snapshot would resurrect a settled row, run one more
				// round and overwrite the report that front-end just published. A missing row instead throws `RowVanished`, which drops the slot above.
				const queued = this.queueTask(
					taskId,
					{ ...task, cancellation: new AbortController(), resuming: true },
					this.host.assignedTasks.get(taskId)?.reportPath ??
						reportFile(
							this.host.paths,
							taskId,
							task.target,
							task.generation,
							this.host.team.members[task.target]?.sessionFile,
						),
					{ requireExistingRow: true },
				);
				// Accepted: count it now. The queue promise cannot settle within this call (it tracks the whole resumed run behind the
				// member's queue tail), so awaiting a microtask to "classify" it could only ever see `pending` and pretend to succeed/fail.
				resumed += 1;
				void queued.catch((error) => {
					this.host.onWarning(`Restore task ${taskId} failed: ${(error as Error).message}`);
				});
			} catch (error) {
				this.host.onWarning(`Restore task ${taskId} failed: ${(error as Error).message}`);
			}
		}
		return resumed;
	}

	/**
	 * Pure conversation message primitive (does not change ticket state, does not reactivate pending_review, does not attach a worktree, does not enter the rework queue).
	 * To send work back for rework call `reworkTask(from, taskId, text)` explicitly.
	 */
	sendTalk(
		from: string,
		targetRaw: string,
		text: string,
		taskIdRaw?: string,
		signal?: AbortSignal,
	): Promise<SendTalkResult> {
		return sendTalkForHost(
			this.host,
			{
				reloadAssignedTasks: (force) => this.reloadAssignedTasks(force),
				mutateAssignedTasks: (mutate, options) => this.mutateAssignedTasks(mutate, options),
				assignedTasksOf: (name) => this.assignedTasksOf(name),
			},
			from,
			targetRaw,
			text,
			taskIdRaw,
			signal,
		);
	}

	reworkTask(
		from: string,
		taskIdRaw: string,
		text: string,
		signal?: AbortSignal,
		actorGeneration?: number,
		options?: { automated?: boolean; contextMode?: ContextMode },
	): Promise<ReworkTaskResult> {
		return reworkTaskForHost(
			this.host,
			{
				reloadAssignedTasks: (force) => this.reloadAssignedTasks(force),
				mutateAssignedTasks: (mutate, opts) => this.mutateAssignedTasks(mutate, opts),
				assignedTasksOf: (name) => this.assignedTasksOf(name),
				newPendingTask: (t, txt, a, s, i, f, ro, ws) => this.newPendingTask(t, txt, a, s, i, f, ro, ws),
				queueTask: (id, p, r, opts) => this.queueTask(id, p, r, opts),
				ensureActiveUsageBuckets: (m, g, c) => this.ensureActiveUsageBuckets(m, g, c),
				reconcileDependentTasks: (id) => this.reconcileDependentTasks(id),
			},
			from,
			taskIdRaw,
			text,
			signal,
			actorGeneration,
			options,
		);
	}

	/** @internal White-box test compatibility wrapper (delegates to `src/workflow/tasks/rework.ts`). */
	startRework(taskId: string, plan: ReworkPlan | undefined, reportPath: string): string | undefined {
		return startReworkForHost(
			{ queueTask: (id, p, r, opts) => this.queueTask(id, p, r, opts) },
			taskId,
			plan,
			reportPath,
		);
	}

	/** @internal White-box test compatibility wrapper (delegates to `src/workflow/tasks/rework.ts`). */
	releaseAbandonedPending(taskId: string, plan: ReworkPlan): void {
		releaseAbandonedPendingForHost(
			this.host,
			{ mutateAssignedTasks: (mutate, opts) => this.mutateAssignedTasks(mutate, opts) },
			taskId,
			plan,
		);
	}

	/**
	 * The credential a real delivery must hold before the body is handed to the member: a rework keeps its strict ownership gate, a first
	 * dispatch or crash retry uses `startCredential`, and a recovery re-run (`resume`/`recoverQuiesced`) keeps the old compatibility — its row
	 * may legitimately be `pending_review` with `reportedDone` (exactly why the rerun is allowed to backfill the report).
	 */
	private startRefusal(
		taskId: string,
		pending: QueuedTask,
		states: readonly TaskLifecycleState[],
		options: { allowReportedDone?: boolean } = {},
	): StartGate {
		if (pending.reworkPrompt !== undefined) {
			const refusal = this.ledgerOwnership(taskId, pending, states);
			return refusal === undefined ? undefined : { kind: "stale", reason: refusal };
		}
		if (pending.resuming === true) return undefined;
		return this.startCredential(taskId, pending, options.allowReportedDone !== false);
	}

	/**
	 * The credential a **first** dispatch (and a crash retry) must hold on the on-disk ledger: the row still exists, still belongs to this member,
	 * is still dispatchable, and — when the member already delivered `report(done)` — settles that delivery instead of running or dropping it.
	 * Only those four checks are made on purpose: a full `ownershipOfRow` would refuse a legitimate first run
	 * (user-direct rows store `assigner: "user"` while `pending.assigner` is undefined) and old ledgers lack `generation`/`run` snapshots.
	 * Read failures fail closed, exactly like `ledgerOwnership`.
	 */
	private startCredential(taskId: string, pending: QueuedTask, allowReportedDone: boolean): StartGate {
		let row: AssignedTaskRecord | undefined;
		try {
			row = readTaskLedger(this.host.paths).get(taskId);
		} catch (error) {
			return { kind: "stale", reason: `ledger read failed (${(error as Error).message}); cannot confirm ownership` };
		}
		if (!row) return { kind: "stale", reason: "the task is no longer on the ledger (possibly settled by another front-end); this dispatch is stale" };
		if (row.target !== pending.target) return { kind: "stale", reason: `ownership changed (reassigned to ${row.target})` };
		// A report on the row is the member's own delivery (`report(done)` from its live turn, possibly before this round dequeued), not a foreign
		// settlement: the ticket is delivered, so a first dispatch keeps the old compatibility and lets the delivery settle it (the same result the
		// in-memory `deliveredBeforeStart` path reaches), while a crash retry must not run the turn again at all.
		if (row.reportedDone === true) return allowReportedDone ? undefined : { kind: "delivered" };
		if (!(START_STATES as readonly TaskLifecycleState[]).includes(row.state)) return { kind: "stale", reason: `ledger state is ${row.state}; this dispatch is stale` };
		return undefined;
	}

	/**
	 * Authoritative ledger read + ownership decision (**only as the credential for "is it worth acting", never as a write credential**: the real write decision is made
	 * inside each mutate callback by re-checking `ownershipOfRow` against the row inside the lock; the outside pre-read may expire at any time). Read failures always fail closed.
	 */
	private ledgerOwnership(
		taskId: string,
		pending: QueuedTask,
		states: readonly TaskLifecycleState[] = START_STATES,
		startedAt?: number,
	): string | undefined {
		let row: AssignedTaskRecord | undefined;
		try {
			row = readTaskLedger(this.host.paths).get(taskId);
		} catch (error) {
			return `ledger read failed (${(error as Error).message}); cannot confirm ownership`;
		}
		return this.ownershipOfRow(row, pending, states, startedAt);
	}

	/**
	 * Whether this dispatch still recognizes the row inside the lock: target/assigner/member generation compared item by item, and the state must still be the one this dispatch expects.
	 *
	 * `generation` is only compared when both sides are numbers (old ledgers lack the field; skipping keeps compatibility); when `startedAt` is passed, `run.started`
	 * is additionally verified to be the one written this round — a run snapshot rewritten by someone else in the same session must not serve as our own wrap-up credential.
	 */
	ownershipOfRow(
		row: AssignedTaskRecord | undefined,
		pending: QueuedTask,
		states: readonly TaskLifecycleState[] = START_STATES,
		startedAt?: number,
	): string | undefined {
		if (!row) return "the task is no longer on the ledger (possibly settled by another front-end)";
		if (row.target !== pending.target) return `ownership changed (reassigned to ${row.target})`;
		if (row.assigner !== (pending.assigner ?? "boss")) return "assigner changed (reassigned)";
		if (typeof row.generation === "number" && typeof pending.generation === "number" && row.generation !== pending.generation) {
			return `member generation changed (ledger ${row.generation}, this run ${pending.generation})`;
		}
		if (!states.includes(row.state)) return `ledger state is ${row.state}; this run no longer belongs to this dispatch`;
		const runStarted = row.run?.started?.at;
		if (startedAt !== undefined) {
			if (this.host.options.sessionId && row.run?.sessionId && row.run.sessionId !== this.host.options.sessionId) {
				return `the task was taken over by another front-end session (${row.run.sessionId})`;
			}
			if (runStarted !== undefined && runStarted !== startedAt) {
				return "the run snapshot was replaced by a turn outside this run";
			}
		}
		return undefined;
	}

	private summarizeTaskProfileMetrics(
		taskId: string,
		target: string,
		fallbackDurationMs?: number,
	): { durationMs?: number; tokens?: number } {
		return summarizeTaskProfileMetrics(this.host, taskId, target, fallbackDurationMs);
	}

	getMemberProfilesText(
		options: { member?: string; module?: string; lang?: "en" | "zh"; includeAll?: boolean } = {},
	): string {
		return getMemberProfilesTextForHost(this.host, options);
	}

	/** Reset/clear stored objective profiles (human CLI only; never touches `task-history.jsonl` or cost metrics). */
	resetMemberProfiles(target: "all" | string): { ok: boolean; target: string; clearedCount: number; message: string } {
		return resetMemberProfilesForHost(this.host, target);
	}

	getTaskText(
		options: { taskId?: string; section?: "all" | "plan" | "assigned" | "ready" | "decisions" | "profiles"; member?: string; module?: string } = {},
	): string {
		return getTaskTextForHost(this.host, (t) => this.assignedTasksOf(t), options);
	}

	/**
	 * Deliver the barrier settlement result to its registrant: boss is delivered directly; members always reuse `deliverMemberDirect`'s existing routing,
	 * which itself handles "off roster / stopped / paused / normal" (including the handover-ledger fallback for a departed department).
	 *
	 * Known limitation (F6 leftover, not fixed in this ticket): `hasPausedTask` only reads tasks.json from disk, so it cannot block a paused manager who has
	 * "only talk, no ticket" — such a manager is still woken by `pool.insert`; the real closing of paused delivery is left to F6/F9.
	 */
	private releaseBarrierEntry(
		entry: { owner: string; text: string; collected: BufferedReceipt[] },
		taskId: string,
	): void {
		// The delivery controller owns the routing (including the paused/stopped/handover cases) and, crucially, settles the versioned receipt markers of
		// everything this batch carried only once it really left or landed in a durable queue; a barrier buffered merely in memory never clears a marker.
		this.host.deliverBarrierRelease(entry, taskId);
	}

	private settlementHooks() {
		return {
			finishingTasks: this.finishingTasks,
			unresumedTaskIds: this.unresumedTaskIds,
			mutateAssignedTasks: <T>(
				mutate: (tasks: Map<string, AssignedTaskRecord>, markDirty: () => void) => T & NotPromise<T>,
				options?: Omit<TaskStoreMutateOptions<T>, "closing">,
			) => this.mutateAssignedTasks(mutate, options),
			assignedTasksOf: (name: string) => this.assignedTasksOf(name),
			summarizeTaskProfileMetrics: (taskId: string, target: string, fallbackDurationMs: number) =>
				this.summarizeTaskProfileMetrics(taskId, target, fallbackDurationMs),
			notifyWaitersTaskEnded: (
				items: ReadonlyArray<{ taskId: string; target: string; assigner?: string }>,
				options: { kind: "done" | "cancelled"; reason: string; skipOwners?: ReadonlySet<string> },
			) => this.notifyWaitersTaskEnded(items, options),
			recordBossRootMetric: (spec: BossRootMetricSpec, finishedAt: number) => this.recordBossRootMetric(spec, finishedAt),
			recordTaskWorktreeMerged: (taskId: string, options?: { cleanupIncomplete?: boolean }) =>
				this.recordTaskWorktreeMerged(taskId, Date.now(), options),
			reconcileDependentTasks: (triggerTaskId?: string) => this.reconcileDependentTasks(triggerTaskId),
		};
	}

	finishTask(actor: string, taskId: string, options: FinishTaskOptions = {}): Promise<FinishTaskResult> {
		return finishTaskForHost(this.host, this.settlementHooks(), actor, taskId, options);
	}

	finishTasks(
		actor: string,
		taskIds: readonly string[],
		options: FinishTasksBatchOptions = {},
	): Promise<BatchFinishTaskResult> {
		return finishTasksForHost(this.host, this.settlementHooks(), actor, taskIds, options);
	}

	updateTask(
		actor: string,
		taskIdRaw: string,
		patch: TaskPatchInput,
		actorGeneration?: number,
	): Promise<UpdateTaskResult> {
		return updateTaskForHost(
			this.host,
			{
				reloadAssignedTasks: (force) => this.reloadAssignedTasks(force),
				mutateAssignedTasks: (mutate, options) => this.mutateAssignedTasks(mutate, options),
				assignedTasksOf: (name) => this.assignedTasksOf(name),
				collectWriteScopeOverlapWarnings: (a, t, ws, opts) => this.collectWriteScopeOverlapWarnings(a, t, ws, opts),
				reworkTask: (from, taskId, message) => this.reworkTask(from, taskId, message),
			},
			actor,
			taskIdRaw,
			patch,
			actorGeneration,
		);
	}

	updatePlan(actor: string, rawInput: unknown): UpdatePlanResult {
		return updatePlanForHost(
			this.host,
			{
				reloadAssignedTasks: (force) => this.reloadAssignedTasks(force),
				mutateAssignedTasks: (mutate, options) => this.mutateAssignedTasks(mutate, options),
				assignedTasksOf: (name) => this.assignedTasksOf(name),
			},
			actor,
			rawInput,
		);
	}

	/** @internal White-box test compatibility wrapper (delegates to `src/workflow/tasks/dispatch.ts`). */
	resolveTaskLineage(
		taskId: string,
		assignerId: string,
		isUserDirect: boolean,
		explicitParentId: string | undefined,
		tasks: ReadonlyMap<string, AssignedTaskRecord>,
	): { parentTaskId?: string; rootTaskId: string } {
		return resolveTaskLineageForHost(this.host, taskId, assignerId, isUserDirect, explicitParentId, tasks);
	}

	insert(targetRaw: string, text: string, opts: DispatchInsertOptions = {}): Promise<TalkResult> {
		return insertTaskForHost(
			this.host,
			{
				reloadAssignedTasks: (force) => this.reloadAssignedTasks(force),
				mutateAssignedTasks: (mutate, options) => this.mutateAssignedTasks(mutate, options),
				buildDependencyHistoryMap: () => this.buildDependencyHistoryMap(),
				queueTask: (id, p, r, options) => this.queueTask(id, p, r, options),
			},
			targetRaw,
			text,
			opts,
		);
	}

	private collectWriteScopeOverlapWarnings(
		actor: string,
		target: string,
		incomingWriteScope: readonly WriteScopeEntry[] | undefined,
		options: {
			excludeTaskId?: string;
			readOnly?: boolean;
			dependsOn?: readonly TaskDependency[];
			tasks?: ReadonlyMap<string, AssignedTaskRecord>;
		} = {},
	): { warnings: string[]; parallelNotes: string[] } {
		return collectWriteScopeOverlapWarningsForHost(this.host, actor, target, incomingWriteScope, options);
	}

	newPendingTask(
		target: string,
		text: string,
		assigner?: string,
		sender?: string,
		isolate?: boolean,
		files?: string[],
		readOnly?: boolean,
		writeScope?: WriteScopeEntry[],
	): QueuedTask {
		return newPendingTaskForHost(this.host, target, text, assigner, sender, isolate, files, readOnly, writeScope);
	}

	resumeTasks(interrupted?: readonly ReloadTask[]): number {
		return resumeTasksForHost(
			this.host,
			{
				mutateAssignedTasks: (mutate, options) => this.mutateAssignedTasks(mutate, options),
				ensureActiveUsageBuckets: (m, g, c) => this.ensureActiveUsageBuckets(m, g, c),
				registerTask: (id, p, opts) => this.registerTask(id, p, opts),
				queueTask: (id, p, r, opts) => this.queueTask(id, p, r, opts),
				releaseQueueSlot: (id, p) => this.releaseQueueSlot(id, p),
				unresumedTaskIds: this.unresumedTaskIds,
			},
			interrupted,
		);
	}

	releaseOwnWorktreeClaims(): void {
		releaseOwnWorktreeClaimsForHost(this.host, {
			mutateAssignedTasks: (mutate, options) => this.mutateAssignedTasks(mutate, options),
		});
	}

	/**
	 * Register one dispatch synchronously: validate + (persist to tasks.json) + record in pending.
	 *
	 * **Synchronous** is a hard requirement: on a validation refusal the exception must be thrown to the caller in place. Written as async it would turn the throw into
	 * a rejection, and once the caller fire-and-forgets it nobody ever sees it — that is exactly where "fake success" comes from.
	 * `resume: true` is for the recovery path: that ticket's `tasks.json` snapshot is already on disk (it is what woke us
	 * up), so the snapshot is not rewritten and the ticket is not blocked as "already exists" or "there is still a paused task" — the caller
	 * has already filtered duplicates and session ownership upstream. A re-registration only placeholds; on failure it is thrown to the recovery path as usual and counted per item.
	 */
	private registerTask(taskId: string, pending: QueuedTask, options?: { resume?: boolean }): void {
		registerTaskForHost(
			this.host,
			(mutate, opts) => this.mutateAssignedTasks(mutate, opts),
			taskId,
			pending,
			options,
		);
	}

	private rollbackRegistration(
		taskId: string,
		pending: QueuedTask,
		taskFilePath: string | undefined,
		options?: { resume?: boolean },
	): void {
		rollbackRegistrationForHost(
			this.host,
			(mutate, opts) => this.mutateAssignedTasks(mutate, opts),
			taskId,
			pending,
			taskFilePath,
			options,
		);
	}

	private releaseQueueSlot(taskId: string, pending: QueuedTask): void {
		releaseQueueSlotForHost(this.host, taskId, pending);
	}

	acceptTask(taskId: string, pending: QueuedTask, reportPath: string): Promise<void> {
		this.registerTask(taskId, pending);
		try {
			return this.queueTask(taskId, pending, reportPath);
		} catch (error) {
			// A synchronous throw from `queueTask` can only mean the ledger really cannot be written to disk: this registration never started, so the whole item is withdrawn and rethrown.
			// What is withdrawn is **this** registration (tasks.json snapshot + pending + body), so a retry for the same taskId
			// later does not hit "task already exists"; nothing was ever written to `assigned-tasks.json`.
			try {
				this.rollbackRegistration(taskId, pending, undefined);
			} catch {
				// A failed rollback itself (usually the same fault prevents writing tasks.json) does not mask the original error,
				// and the caller still gets the real cause "ledger write failed".
			}
			throw error;
		}
	}

	async executeTask(taskId: string, target: string, text: string, reportPath: string, assigner?: string, sender?: string): Promise<void> {
		this.host.assertOpen(target);
		if (this.host.pending.has(taskId)) throw new Error(`Task ${taskId} already exists`);
		await this.acceptTask(taskId, this.newPendingTask(target, text, assigner, sender), reportPath);
	}

	private executionHooks(): ExecutionHooks {
		return {
			lastTimeoutByMember: this.lastTimeoutByMember,
			unresumedTaskIds: this.unresumedTaskIds,
			reloadAssignedTasks: (force) => this.reloadAssignedTasks(force),
			mutateAssignedTasks: (mutate, opts) => this.mutateAssignedTasks(mutate, opts),
			releaseQueueSlot: (id, p) => this.releaseQueueSlot(id, p),
			ensureActiveUsageBuckets: (m, g, c, opts) => this.ensureActiveUsageBuckets(m, g, c, opts),
			startRefusal: (id, p, states, opts) => this.startRefusal(id, p, states, opts),
			ledgerOwnership: (id, p, states, startedAt) => this.ledgerOwnership(id, p, states, startedAt),
			ownershipOfRow: (row, p, states, startedAt) => this.ownershipOfRow(row, p, states, startedAt),
			summarizeTaskProfileMetrics: (id, t, dur) => this.summarizeTaskProfileMetrics(id, t, dur),
			notifyWaitersTaskEnded: (items, opts) => this.notifyWaitersTaskEnded(items, opts),
			reconcileDependentTasks: (id) => {
				this.reconcileDependentTasks(id);
			},
			executeTaskBody: (id, p, r) => this.executeTaskBody(id, p, r),
		};
	}

	queueTask(
		taskId: string,
		pending: QueuedTask,
		reportPath: string,
		options?: { requireExistingRow?: boolean },
	): Promise<void> {
		return queueTaskForHost(this.host, this.executionHooks(), taskId, pending, reportPath, options);
	}

	// White-box test compatibility wrappers (delegate to src/workflow/tasks/execution.ts).
	private executeTaskBody(taskId: string, pending: QueuedTask, reportPath: string): Promise<void> {
		return executeTaskBodyForHost(this.host, this.executionHooks(), taskId, pending, reportPath);
	}

	/** @internal White-box test compatibility wrapper (delegates to `src/workflow/tasks/execution.ts`). */
	composeTaskPrompt(
		taskId: string,
		pending: QueuedTask,
		member: Member,
		prior: TaskStart | undefined,
	): { prompt: string; nextSnapshot: SnapshotMemory; consumedTimeout?: TimeoutRecord } {
		return composeTaskPromptForHost(this.host, this.executionHooks(), taskId, pending, member, prior);
	}

	/** @internal White-box test compatibility wrapper (delegates to `src/workflow/tasks/execution.ts`). */
	settleDeliveredReport(input: {
		taskId: string;
		pending: QueuedTask;
		reportPath: string;
		startedAt: number;
		cleanupWarning: string | undefined;
	}): void {
		settleDeliveredReportForHost(this.host, this.executionHooks(), input);
	}

	/** @internal White-box test compatibility wrapper (delegates to `src/workflow/tasks/execution.ts`). */
	settleTaskOutcome(input: {
		taskId: string;
		pending: QueuedTask;
		reportPath: string;
		startedAt: number;
		memberRole: Role;
		memberDepartment: string;
		memberModel: string | undefined;
		beforeUsage: { usage: MemberUsage; cost: MemberCost };
		isolation: ReturnType<RuntimeHost["isolateFor"]>;
		beforeMainTree: WorkingTreeSnapshot | undefined;
		outcome: TaskOutcome;
		cleanupWarning: string | undefined;
		retries: number;
	}): void {
		settleTaskOutcomeForHost(this.host, this.executionHooks(), input);
	}

	/** @internal White-box test compatibility wrapper (delegates to `src/workflow/tasks/execution.ts`). */
	requeueSurvivingConcurrentTasks(target: string): void {
		requeueSurvivingConcurrentTasksForHost(this.host, this.executionHooks(), target);
	}

	private dependencyHooks() {
		return {
			reloadAssignedTasks: () => this.reloadAssignedTasks(),
			mutateAssignedTasks: <T = void>(
				mutator: (tasks: Map<string, AssignedTaskRecord>, markDirty: () => void) => T & NotPromise<T>,
				options?: TaskStoreMutateOptions<T>,
			) => this.mutateAssignedTasks(mutator, options),
			newPendingTask: (
				target: string,
				text: string,
				assigner?: string,
				sender?: string,
				isolate?: boolean,
				files?: string[],
				readOnly?: boolean,
				writeScope?: WriteScopeEntry[],
			) => this.newPendingTask(target, text, assigner, sender, isolate, files, readOnly, writeScope),
			queueTask: (taskId: string, pending: QueuedTask, reportPath: string) => this.queueTask(taskId, pending, reportPath),
		};
	}

	private buildDependencyHistoryMap(): Map<string, DependencyUpstreamHistoryView & { assigner: string; department: string }> {
		return buildDependencyHistoryMap(this.host);
	}

	/** Stamp `mergedAt` on an open or archived task and immediately re-evaluate downstream `merged` dependents; returns whether durable persistence succeeded. */
	recordTaskWorktreeMerged(taskId: string, at = Date.now(), options: { cleanupIncomplete?: boolean } = {}): boolean {
		return recordTaskWorktreeMergedForHost(this.host, this.dependencyHooks(), taskId, at, options);
	}

	/** Stamp `droppedUnmergedAt` on an unmerged task and immediately block any downstream waiting on `merged`. */
	recordTaskWorktreeDroppedUnmerged(taskId: string, at = Date.now()): void {
		recordTaskWorktreeDroppedUnmergedForHost(this.host, this.dependencyHooks(), taskId, at);
	}

	reconcileDependentTasks(triggerTaskId?: string): {
		activated: Array<{ taskId: string; target: string; codename: string }>;
		blocked: Array<{ taskId: string; assigner: string; reason: string }>;
	} {
		return reconcileDependentTasksForHost(this.host, this.dependencyHooks(), triggerTaskId);
	}
}
