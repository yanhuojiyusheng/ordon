import { existsSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, relative } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { NotPromise } from "../project/lock.js";
import { reportFile, sessionFile } from "../project/paths.js";
import { resolveMemberModelConfig } from "../rack/model-spec.js";
import { EXPLORER_SEED_MAX_CHARS } from "../rack/rack-protocol.js";
import { formatTimeoutDiagnostic, redactCommandSecrets, type TaskOutcome, type TimeoutDiagnostic } from "../rack/host.js";
import { isSuperiorOf } from "../team/authz.js";
import { ZERO_USAGE, type Member, type MemberCost, type MemberUsage, type Role } from "../team/types.js";
import {
	normalizeWriteScopeList,
	type TaskPatchInput,
	type WriteScopeEntry,
} from "./brief.js";
import { parseReviewVerdict } from "./deliverable.js";
import { buildSharedFact, recordFact } from "./facts.js";
import type { TaskLifecycleState } from "./inject.js";
import {
	enrichMemberTaskMetrics,
	profileStorageOf,
	recordMemberTaskCompletion,
} from "./member-profile.js";
import { appendTaskMetric, usageDelta } from "./metrics.js";
import { appendTaskHistory } from "./task-history.js";
import type { DependencyUpstreamHistoryView, TaskDependency } from "./task-deps.js";
import { clipText, renderReport, summarizeReceipt, type SnapshotMemory } from "./report.js";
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
	rollbackRegistrationForHost,
	type DispatchInsertOptions,
} from "./tasks/dispatch.js";
import {
	getMemberProfilesTextForHost,
	getTaskTextForHost,
	resetMemberProfilesForHost,
	summarizeTaskProfileMetrics,
	TASK_LEDGER_UNREADABLE_PREFIX,
	TASK_NOT_FOUND_PREFIX,
} from "./tasks/query.js";
import { releaseOwnWorktreeClaimsForHost, resumeTasksForHost } from "./tasks/recovery.js";
import { isPlanStaleFromReworkRegistration, reworkTaskForHost, sendTalkForHost } from "./tasks/rework.js";
import {
	finishTaskForHost,
	finishTasksForHost,
	type BossRootMetricSpec,
	type FinishTaskOptions,
	type FinishTasksBatchOptions,
} from "./tasks/settlement.js";
import {
	cleanupReportTmp,
	OwnershipRefused,
	RowVanished,
	SETTLE_STATES,
	START_STATES,
	type PendingWithDir,
	type StartGate,
} from "./tasks/shared.js";
import { updatePlanForHost, updateTaskForHost } from "./tasks/update.js";
import {
	messageFrom,
	type AssignedTaskRecord,
	type BatchFinishTaskResult,
	type FinishTaskResult,
	type QueuedTask,
	type ReloadTask,
	type ReworkTaskResult,
	type RuntimeHost,
	type SendTalkResult,
	type TalkResult,
	type UpdatePlanResult,
	type UpdateTaskResult,
} from "./runtime-types.js";
import {
	autoCompleteFinalPlanStep,
	renderPlanMarkdownSection,
	stampPlanEpoch,
} from "./task-plan.js";
import type { BufferedReceipt, NotificationGuard } from "./wait-barrier.js";
import {
	clearTaskRun,
	type TaskStart,
} from "./task-journal.js";
import {
	bumpTaskStateRevision,
	readTaskLedger,
	toRunSnapshot,
	type TaskStoreMutateOptions,
	type TaskStoreMutation,
} from "./task-store.js";
import type { TaskMetricMeta, UsageSnapshot } from "./task-usage.js";
import {
	diffWorkingTreeSnapshot,
	listChangedFiles,
	reviewBaseOf,
	pendingGitState,
	snapshotWorkingTree,
	type WorkingTreeSnapshot,
} from "./worktree.js";

export { SETTLE_STATES, START_STATES, type StartGate };
/**
 * Sole prefix of a `getTaskText` receipt when an explicit taskId does not match.
 *
 * The tool entry (`src/tools/boss/get-task.ts`) marks the receipt as failed (`isError`) based on it:
 * with plain text "task not found" and no error flag, the model treats a miss as a successful return.
 */
export { TASK_LEDGER_UNREADABLE_PREFIX, TASK_NOT_FOUND_PREFIX };
/** Moves the write identity inside the same `plan` transaction that writes the checklist (an unpersisted transaction leaves both untouched). */
export { stampPlanEpoch };

/** Render the cross-task deliveries recorded for one run, for the turn-end receipt note (pure, so the wording is testable without driving a whole turn). */
export function describeForeignDeliveries(items: readonly { taskId: string; version?: number }[]): string {
	return items
		.map((item) => (typeof item.version === "number" ? `task ${item.taskId} (v${item.version})` : `task ${item.taskId}`))
		.join(", ");
}

/**
 * Task lifecycle and execution-engine controller:
 * - persists the unified open-tasks ledger (`tasks.json` v2, read-modify-write per lock across foregrounds)
 * - ticket creation (including non-write parallelism that avoids deadlock), rework worktree rebinding, cancel/abort, finish
 * - the three-stage execution pipeline (workspace preparation → trigger assembly → settlement persistence and fallback receipt)
 */
const UPSTREAM_API_OR_POLICY_ERROR_RE =
	/\b(?:cyber_policy|content_filter|policy_violation|safety\s+filter|flagged\s+for\s+possible|refused\s+this\s+request|content\s+management\s+policy|server_error|rate_limit(?:_exceeded)?|overloaded_error|service_unavailable|bad_gateway|gateway_timeout|internal_server_error)\b|\bapi\s+error\s*\((?:400|408|429|5\d\d)\)|\bhttp\s+(?:400|408|429|500|502|503|504|529)\b/i;

/**
 * Whether a round failure came from an upstream provider API / safety-filter refusal (e.g. HTTP 400 `cyber_policy`, `server_error`, `429`/`529`)
 * rather than a local timeout, cancellation, or tool failure.
 */
export function isUpstreamApiOrPolicyError(error: string | undefined): boolean {
	if (!error) return false;
	const text = error.trim();
	if (!text) return false;
	if (/^(?:cancelled|aborted|no settle\b)/i.test(text)) return false;
	return UPSTREAM_API_OR_POLICY_ERROR_RE.test(text);
}

export class TaskController {
	private readonly host: RuntimeHost;
	/**
	 * The sanitized scene of a member's most recent timeout abort (memory only, isolated by generation).
	 * It is attached automatically once on the next new dispatch or rework to the same member, so the member does not see only `Command aborted` and re-run the deadlocking command verbatim.
	 */
	private lastTimeoutByMember = new Map<string, { taskId: string; generation: number; error: string; detail: string }>();
	/** Same-process finish re-entry set: blocks a concurrent second finish_task for the same task during two-phase finish (stop the turn first, then delete the live ledger row). */
	private readonly finishingTasks = new Set<string>();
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
	): boolean {
		try {
			const bossAfter = this.host.options.getBossUsage?.();
			if (!bossAfter) return false;
			const before = this.bossMetricWatermark ?? { usage: { ...ZERO_USAGE }, cost: 0 };
			const deltaUsage = usageDelta(before.usage, bossAfter.usage);
			const deltaCost = Math.max(0, bossAfter.cost - before.cost);
			this.bossMetricWatermark = { usage: { ...bossAfter.usage }, cost: bossAfter.cost };
			if (deltaUsage.total <= 0 && deltaCost <= 0) return false;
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
			return true;
		} catch {
			// A failed Boss metrics persist does not block finish or settle.
			return false;
		}
	}

	flushPendingBossMetrics(finishedAt = Date.now()): boolean {
		const pending = this.pendingBossRootMetric;
		if (!pending) return false;
		this.pendingBossRootMetric = undefined;
		return this.writeBossRootMetric(pending, finishedAt);
	}

	private recordBossRootMetric(spec: BossRootMetricSpec, finishedAt: number): void {
		this.flushPendingBossMetrics(finishedAt);
		if (this.host.bossState === "running") {
			this.pendingBossRootMetric = spec;
		} else {
			this.writeBossRootMetric(spec, finishedAt);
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
	 */
	recoverQuiesced(quiesced: ReadonlyMap<string, QueuedTask>, generations: ReadonlyMap<string, number>): number {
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
				void this.queueTask(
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
				).catch(() => {});
				resumed += 1;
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
	async sendTalk(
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

	async reworkTask(
		from: string,
		taskIdRaw: string,
		text: string,
		signal?: AbortSignal,
		actorGeneration?: number,
	): Promise<ReworkTaskResult> {
		return reworkTaskForHost(
			this.host,
			{
				reloadAssignedTasks: (force) => this.reloadAssignedTasks(force),
				mutateAssignedTasks: (mutate, options) => this.mutateAssignedTasks(mutate, options),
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
		options: { taskId?: string; section?: "all" | "plan" | "assigned" | "ready" | "profiles"; member?: string; module?: string } = {},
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
			reconcileDependentTasks: (triggerTaskId?: string) => this.reconcileDependentTasks(triggerTaskId),
		};
	}

	async finishTask(actor: string, taskId: string, options: FinishTaskOptions = {}): Promise<FinishTaskResult> {
		return finishTaskForHost(this.host, this.settlementHooks(), actor, taskId, options);
	}

	async finishTasks(
		actor: string,
		taskIds: readonly string[],
		options: FinishTasksBatchOptions = {},
	): Promise<BatchFinishTaskResult> {
		return finishTasksForHost(this.host, this.settlementHooks(), actor, taskIds, options);
	}

	async updateTask(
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

	async insert(targetRaw: string, text: string, opts: DispatchInsertOptions = {}): Promise<TalkResult> {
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

	queueTask(
		taskId: string,
		pending: QueuedTask,
		reportPath: string,
		options?: { requireExistingRow?: boolean },
	): Promise<void> {
		const { target } = pending;
		// Existing contract: only one in-flight pending may exist per taskId, and this is it. Who is entitled to enqueue, and whether to merge the body,
		// is decided by the rework entry (`sendTalk`'s in-lock verdict + `reworkDeliveryGate`); the body is **not** merged by string here —
		// that would copy in the body of another object/outdated generation and cross-wire two tasks.
		this.host.pending.set(taskId, pending);
		const previous = this.host.taskQueues.get(target);
		this.reloadAssignedTasks();
		if (options?.requireExistingRow && !this.host.assignedTasks.has(taskId)) {
			// Only for the rework and recovery enqueue paths: a missing row means this ticket was already finished/cancelled by another foreground, and `rec`'s old snapshot must never rebuild it.
			this.releaseQueueSlot(taskId, pending);
			throw new RowVanished(taskId);
		}
		if (!this.host.assignedTasks.has(taskId) || pending.resuming) {
			const assigner = pending.assigner ?? "boss";
			const assignerMember = pending.assigner ? this.host.team.members[pending.assigner] : undefined;
			const assignerLabel = pending.sender === "user" && !pending.assigner
				? "you"
				: assigner === "boss"
					? "boss"
					: this.host.codenameOf(assigner);
			// strict: this row is the only on-disk credential for restart recovery, and it must really land in the unified `tasks.json` ledger.
			try {
				const isolatedRework = pending.reworkPrompt !== undefined && pending.reworkWorktree !== undefined;
				let rowVanished = false;
				this.mutateAssignedTasks((tasks, markDirty) => {
					const existing = tasks.get(taskId);
					if (!existing && options?.requireExistingRow) {
						// Re-check inside the write lock: the row may have left the ledger after the caller's filter (a close deletes the row
						// and only then publishes its report, so the settled-report filter still saw this ticket as unsettled).
						// Rebuilding it from the snapshot here would resurrect a settled ticket and let it run one more round.
						rowVanished = true;
						return;
					}
					if (existing) {
						// Isolated rework must also wait for the real directory switch on recovery; until then it stays queued, so a restart does not flash active first.
						if (isolatedRework && pending.resuming && existing.state === "active") {
							existing.state = "queued";
						} else if (existing.state === "queued" && !previous && !isolatedRework) {
							existing.state = "active";
						}
						markDirty();
						return;
					}
					tasks.set(taskId, {
						taskId,
						target,
						assigner,
						assignerLabel,
						assignerDepartment: pending.assignerDepartment ?? assignerMember?.department,
						assignerGeneration: pending.assignerGeneration ?? assignerMember?.generation,
						text: pending.text,
						state: previous && this.host.isSerialTask(target) ? "queued" : "active",
						stateRevision: 1,
						reportPath,
						createdAt: Date.now(),
						generation: pending.generation,
						...(this.host.options.sessionId ? { run: toRunSnapshot(pending, this.host.options.sessionId) } : {}),
					});
					markDirty();
				}, { strict: true });
				if (rowVanished) throw new RowVanished(taskId);
			} catch (error) {
				// No ledger write means no "started", so this item's in-memory placeholder must be dropped, otherwise it becomes an
				// aborted, undriven zombie that also blocks a retry for the same taskId. The `tasks.json` snapshot is **not** touched:
				// that is this ticket's only record, and the recovery path is exactly what relies on it.
				this.releaseQueueSlot(taskId, pending);
				throw error;
			}
		}
		const tracked = (previous?.catch(() => {}) ?? Promise.resolve())
			.then(() => this.executeTaskBody(taskId, pending, reportPath))
			.finally(() => {
				// A finished member run is a real state change too (the member goes idle): re-arm so an exhausted sleep budget does not
				// outlive the round it was spent on.
				this.host.armTailAlertWake();
				this.releaseQueueSlot(taskId, pending);
				if (this.host.taskPromises.get(taskId) === tracked) this.host.taskPromises.delete(taskId);
				if (this.host.taskQueues.get(target) === tracked) this.host.taskQueues.delete(target);
				this.host.draining.delete(tracked);
				if (!this.host.closing && this.host.team.members[target]?.role === "reviewer" && !this.host.taskQueues.has(target)) {
					this.host.drainWaitingAcceptanceReviewers();
				}
			});
		this.host.draining.add(tracked);
		this.host.taskPromises.set(taskId, tracked);
		this.host.taskQueues.set(target, tracked);
		// A later successful enqueue (recovery retry, talkOnly wake, rework) makes this ticket a real participant again.
		this.unresumedTaskIds.delete(taskId);
		return tracked;
	}

	private async prepareTaskWorkspace(
		taskId: string,
		pending: QueuedTask,
		active: () => boolean,
	): Promise<{
		member: Member;
		startedAt: number;
		prior: TaskStart | undefined;
		isolation: ReturnType<RuntimeHost["isolateFor"]>;
		releaseMainWriter: (() => void) | undefined;
	} | undefined> {
		const { target } = pending;
		this.host.reload();
		if (this.host.isWriteTask(target)) {
			await (this.host.dispatchBatch ??= nextTurn().then(() => { this.host.dispatchBatch = undefined; }));
		}
		while (active() && !this.host.closing && this.host.worktrees.isSettling?.()) {
			await this.host.worktrees.waitForSettling();
		}
		if (!active() || this.host.closing) {
			return undefined;
		}
		// A manager's resident directory is the department's main-branch worktree: when it exists and this is not a rework/recovery of an originally isolated task, move in before the run starts;
		// other members (or a manager without a department main branch, or a promoted manager currently reworking the original task's isolated directory) still confirm as before the run starts that the previous checkout was released.
		// Decide whether a resident directory exists synchronously first: when there is none, no extra await is introduced and the pre-run timing stays exactly as before.
		const hasExplicitTaskWorktree = Boolean(pending.reworkWorktree || pending.started?.worktree);
		const home = hasExplicitTaskWorktree
			? undefined
			: this.host.homeWorktreeOf(target) ??
				(pending.readOnly === true
					? (() => {
							const dept = this.host.team.members[target]?.department?.trim();
							const deptWt = dept ? this.host.worktrees.departmentWorktreeOf(dept) : undefined;
							return deptWt && existsSync(deptWt.path) ? deptWt : undefined;
						})()
					: undefined);
		const homeWarning = home ? await this.host.bindMemberWorktree(target, home) : undefined;
		if (homeWarning) this.host.onWarning(`${target} could not settle into the department worktree: ${homeWarning}`);
		// The fallback must cover a binding that was rolled back after a timed-out cwd switch: `isBound` is false then, but the pool still registers the
		// directory (and the child may hold its lock), so `hasRegisteredDir` decides instead of the in-memory binding alone.
		if ((!home || homeWarning) && this.host.worktrees.hasRegisteredDir(target, home?.path)) {
			await this.host.releaseWorktree(target, { requireConfirmed: true });
		}
		// Read-only analysis ticket (`readOnly: true`): skip sub-department/parallel worktree isolation and the main write lock, allowing several workers of the same department to research read-only in parallel,
		// with the rack-side read-only guard hard-blocking repository file rewrites (only `.pi/steward/tmp/` design drafts are let through).
		const effectiveWriteTask = this.host.isWriteTask(target) && pending.readOnly !== true;
		// A department worker's write task is always cut from the department main branch into an isolated worktree, merged into the department main branch after the manager accepts it:
		// otherwise "there is only one writer" would write the root main directory directly, bypassing the department main branch and the manager's acceptance. It does not land in the main directory, so it need not wait for the main-directory writer.
		const departmentIsolate = effectiveWriteTask && this.host.requiresDepartmentIsolation(target, pending.assigner ?? "boss");
		while (
			active() &&
			!this.host.closing &&
			(this.host.worktrees.isSettling?.() ||
				(effectiveWriteTask && !pending.isolate && !pending.reworkWorktree && !departmentIsolate && this.host.mainWriter))
		) {
			if (this.host.worktrees.isSettling?.()) {
				await this.host.worktrees.waitForSettling();
			} else if (this.host.mainWriter) {
				await this.host.mainWriter;
			}
		}
		this.host.reload();
		const member = this.host.team.members[target];
		if (!active() || this.host.closing || !member || (member.generation ?? 1) !== pending.generation) return undefined;

		const prior = pending.started;
		const savedCheckout = prior?.worktree;
		const liveReworkWorktree = pending.reworkWorktree ? this.host.worktreeOf(taskId) : undefined;
		if (
			pending.reworkWorktree &&
			(!liveReworkWorktree ||
				liveReworkWorktree.path !== pending.reworkWorktree.path ||
				liveReworkWorktree.createdAt !== pending.reworkWorktree.createdAt ||
				!existsSync(liveReworkWorktree.path))
		) {
			throw new Error(`Cannot restore the rework task's worktree: ${pending.reworkWorktree.path}`);
		}
		const existing = liveReworkWorktree ?? (pending.resuming && (!prior || savedCheckout) ? this.host.worktreeOf(taskId) : undefined);
		if (!pending.reworkWorktree && savedCheckout && (existing?.path !== savedCheckout.path || existing.createdAt !== savedCheckout.createdAt)) {
			throw new Error(`Cannot restore the original task's worktree: ${savedCheckout.path}`);
		}
		const startedAt = prior?.at ?? Date.now();
		// Authoritative read #1 (only as an early-exit credential for "is it worth starting", **not as a write credential**): registration to now crossed `dispatchBatch`/
		// `releaseWorktree`/`mainWriter` three awaits, and this row may already have been finished or reassigned by another instance. A read failure or an ownership mismatch never starts,
		// and it must happen **before** `tracker.begin`/`writers.set`/`isolateFor` — those really occupy a writer slot and create a worktree.
		// Only ownership is judged here (row exists, target, assigner, generation), not state: a row after recovery/pause may legitimately be `pending_review`.
		const earlyRefusal = pending.reworkPrompt !== undefined ? this.ledgerOwnership(taskId, pending, SETTLE_STATES) : undefined;
		if (earlyRefusal !== undefined) {
			if (!active()) return undefined;
			this.host.onWarning(`Task ${taskId} did not run in this round: ${earlyRefusal}`);
			return undefined;
		}
		this.host.tracker.begin(target, taskId, { resuming: Boolean(prior), startedAt });
		this.host.onChange();

		let isolation: ReturnType<RuntimeHost["isolateFor"]> = { isolation: false, reason: "" };
		let releaseMainWriter: (() => void) | undefined;
		try {
			if (effectiveWriteTask || existing) {
				const verdict = this.host.isolationVerdict(target, Boolean(pending.isolate || pending.reworkWorktree || departmentIsolate));
				this.host.worktrees.writers.set(taskId, target);
				if (existing || (!prior && verdict.isolation)) {
					isolation = this.host.isolateFor(taskId, target, verdict, existing, pending.assigner ?? "boss");
					if (isolation.isolation && isolation.warning) {
						this.host.onWarning(isolation.warning);
					}
				} else if (verdict.repo) {
					// As long as it is a git repository and the write task lands in the main directory (including detached HEAD / git rebase conflict state):
					// 0) even if isolation was expected before starting (e.g. detached HEAD falling back to the main directory), the existing main-directory writer must exit first;
					while (active() && this.host.mainWriter) {
						await this.host.mainWriter;
					}
					if (!active() || this.host.closing) {
						this.host.worktrees.writers.delete(taskId);
						return undefined;
					}
					// 1) any unfinished merge/rebase/am/cherry-pick/revert conflict scene must be blocked first;
					// 2) register the mainWriter mutex slot, so detached HEAD or a main-directory single writer cannot collide with later merges/writers.
					// (A non-git directory has no worktree isolation mechanism, so it keeps falling back to the main directory with direct parallelism, avoiding multi-writer deadlock.)
					const mainPending = pendingGitState(verdict.repo);
					if (mainPending) {
						throw new Error(
							`The main directory has an unfinished Git operation in progress (${mainPending.kind}); a write task must not land there. Fix or abort it in the main directory first, or run with isolate: true inside an isolated worktree.\n${mainPending.reason}`,
						);
					}
					this.host.mainWriterMember = target;
					this.host.mainWriter = new Promise<void>((resolve) => {
						releaseMainWriter = () => {
							if (this.host.mainWriterMember === target) this.host.mainWriterMember = undefined;
							this.host.mainWriter = undefined;
							resolve();
						};
					});
				}
			}
			if (!prior) {
				const worktree = isolation.isolation ? { path: isolation.record.path, createdAt: isolation.record.createdAt } : undefined;
				const started: TaskStart = { at: startedAt, worktree };
				if (this.host.options.sessionId) {
					// The write decision only looks at this row **inside the lock**: `isolateFor` may have just created/carried a worktree, and another instance may have reassigned in the meantime.
					// On an ownership mismatch, do not write `run` (especially never record `run.started` on someone else's row), and roll back the isolated checkout just created?
					// Not needed: the existing `releaseWorktree` + `writers.delete` in `catch` clean up uniformly when it `throw`s below.
					let refused: string | undefined;
					this.mutateAssignedTasks((tasks, markDirty) => {
						const row = tasks.get(taskId);
						refused = this.ownershipOfRow(row, pending);
						if (refused !== undefined || !row) return;
						if (row.run) {
							row.run.started = started;
						} else {
							row.run = { ...toRunSnapshot(pending, this.host.options.sessionId), started };
						}
						if (row.startedAt === undefined) row.startedAt = startedAt;
						row.roundStartedAt = startedAt;
						row.lastProgressAt = Math.max(row.lastProgressAt ?? 0, startedAt);
						markDirty();
					});
					if (refused !== undefined) throw new OwnershipRefused(refused);
				}
				pending.started = started;
			}
			// A new round starts: the ready flag is cleared first, and `executeTaskBody` sets it only after the directory is switched (or, for non-isolated, after the context is injected).
			(pending as PendingWithDir).dirReady = false;
			return { member, startedAt, prior, isolation, releaseMainWriter };
		} catch (error) {
			if (isolation.isolation) {
				await this.host.releaseWorktree(target).catch(() => {});
			}
			this.host.worktrees.writers.delete(taskId);
			if (!isolation.isolation && !this.host.stopped && this.host.worktrees.isBound(target)) {
				const realHome = this.host.homeWorktreeOf(target);
				if (!realHome || this.host.worktrees.boundDirOf(target) !== realHome.path) {
					await this.host.reconcileHomeBinding(target).catch(() => {});
				}
			}
			releaseMainWriter?.();
			throw error;
		}
	}

	private composeTaskPrompt(
		taskId: string,
		pending: QueuedTask,
		member: Member,
		prior: TaskStart | undefined,
	): { prompt: string; nextSnapshot: SnapshotMemory; consumedTimeout?: { taskId: string; generation: number; error: string; detail: string } } {
		const generation = member.generation ?? 1;
		const prevTimeout = this.lastTimeoutByMember.get(pending.target);
		const consumedTimeout = prevTimeout && prevTimeout.generation === generation ? prevTimeout : undefined;
		const timeoutNote = consumedTimeout
			? `[Previous-round timeout] The previous round's task ${consumedTimeout.taskId} was aborted due to "${consumedTimeout.error}".\n${consumedTimeout.detail}`
			: undefined;

		if (pending.reworkPrompt) {
			const resumeNote = pending.reworkWorktree
				? `(Note: the last rework did not finish because the session was interrupted; verify the existing changes in the current worktree before continuing task ${taskId}.)`
				: `(Note: the last rework did not finish because the session was interrupted; verify the existing changes before continuing task ${taskId}.)`;
			// The start prompt points at the latest contract and does not re-paste the old body staged at queue time: the latest rework body has already been written into
			// `lastReworkText` by `reworkTask` (readable as `[TASKS]`'s "latest rework requirement" / `get_task`), and the ledger is authoritative at the moment the run starts;
			// for earlier merged segments the ledger keeps only the last one, which still comes along with the prompt, so the window-period body is not silently swallowed.
			const latest = this.host.assignedTasks.get(taskId)?.lastReworkText?.trim();
			const segments = pending.reworkPrompt.split("\n\n");
			// Skip that last segment only when it is confirmed to be the latest rework body in the ledger; on a mismatch (the contract was edited again) rather carry the whole segment than silently drop the body.
			const keep = !latest || segments.at(-1)?.includes(latest) === false ? segments : segments.slice(0, -1);
			const supplemental = keep.join("\n\n").trim();
			const recForPlan = this.host.assignedTasks.get(taskId);
			const ledgerReworkText = recForPlan?.lastReworkText?.trim() ?? "";
			const planKept =
				Boolean(recForPlan?.plan) &&
				ledgerReworkText.length > 0 &&
				pending.reworkPrompt.includes(ledgerReworkText) &&
				!isPlanStaleFromReworkRegistration(recForPlan as AssignedTaskRecord);
			const planGuidance = planKept
				? " The current checklist was kept; continue with plan({ advance: true }) or update it."
				: " Previous plan was reset; if you need a checklist for rework, create it with plan({ steps: [...] }) before calling plan({ advance: true }).";
			const trigger = `Rework task ${taskId}: the latest contract governs the rework requirements (see the latest [TASKS] state block below; call get_task({ taskId: "${taskId}" }) for the full text).${planGuidance}`;
			const readOnlyReworkNote = pending.readOnly
				? "[Read-only analysis task] Repository files may not be modified (writing design drafts or temporary artifacts under .pi/steward/tmp/ is allowed; if code changes are needed, report to the assigner and ask for a write task)."
				: undefined;
			const parts = [messageFrom(pending.sender, trigger), readOnlyReworkNote, supplemental || undefined, prior ? resumeNote : undefined, timeoutNote].filter(Boolean);
			return {
				prompt: parts.join("\n\n"),
				nextSnapshot: { generation },
				consumedTimeout,
			};
		}
		const readOnlyNote = pending.readOnly
			? "[Read-only analysis task] Repository files may not be modified (writing design drafts or temporary artifacts under .pi/steward/tmp/ is allowed; if code changes are needed, report to the assigner and ask for a write task)."
			: undefined;
		const trigger = prior
			? `Resume task ${taskId} (verify the outcome of the interrupted operation first; the full task and background are in the latest [TASKS] state block below)`
			: `New task ${taskId} (details in the latest [TASKS] state block below)`;
		const body = [trigger, readOnlyNote, timeoutNote].filter(Boolean).join("\n\n");
		return {
			prompt: messageFrom(pending.sender, body),
			nextSnapshot: { generation },
			consumedTimeout,
		};
	}

	/**
	 * Minimal wrap-up when a round was aborted after submission: only "persist the report + drop pending's own entry".
	 * Do not call `tracker.finish` (the member must keep a "paused" note while paused), do not send a receipt (`report(done)` already sent it),
	 * do not `recordFact`, do not add a schedule — the later `requeueSurvivingConcurrentTasks` stays the single exit point.
	 */
	private settleDeliveredReport(input: {
		taskId: string;
		pending: QueuedTask;
		reportPath: string;
		startedAt: number;
		cleanupWarning: string | undefined;
	}): void {
		const { taskId, pending, reportPath, startedAt, cleanupWarning } = input;
		const target = pending.target;
		// Zero-cost early exit: if memory already says "not submitted" there is no need to take the lock (this is not a publish credential, merely one lock saved).
		const assigned = this.host.assignedTasks.get(taskId);
		if (!assigned || assigned.reportedDone !== true) return;
		if (this.host.closing) return;
		const ownStarted = pending.started?.at;
		const memberSessionFile = this.host.team.members[target]?.sessionFile;
		const fallbackReportPath = reportFile(this.host.paths, taskId, target, pending.generation, memberSessionFile);
		let activeTmp = `${fallbackReportPath}.${process.pid}.tmp`;
		const metricGen = pending.generation ?? this.host.team.members[target]?.generation ?? 1;
		const hasTrackedBucket = this.host.usageTracker.hasUnsettledBucket(target, metricGen, taskId);
		const peekedMetric = hasTrackedBucket
			? this.host.usageTracker.peekTask(target, metricGen, taskId, this.host.usageOf(target))
			: undefined;
		const shouldWriteNonZeroMetric = Boolean(peekedMetric && (peekedMetric.usage.total > 0 || peekedMetric.cost > 0));
		let refused: string | undefined;
		let published = false;
		let wroteMetricDone = false;
		// An explorer ticket closes itself on delivery (its upstream receipt already said "auto-closed"): once the report is published
		// the row leaves the ledger and is archived to task-history, instead of lingering in `pending_review` after a pause/cancel abort.
		const explorerAutoClose = this.host.team.members[target]?.role === "explorer";
		let autoClosedSnapshot: AssignedTaskRecord | undefined;
		// Inside a single `state.sqlite` exclusive lock, first verify ownership and atomically publish the report (`renameSync`), then advance
		// `tasks.json` to `pending_review` and clear `run`; metrics still stay in `afterWrite`.
		// This way, being killed between the two steps only leaves "report present, run not cleared", which self-heals on the next start from the report's mtime.
		const mutation = this.mutateAssignedTasks(
			(tasks, markDirty) => {
				const rec = tasks.get(taskId);
				// The criterion only trusts this row **inside the lock**; only the rework mode is blocked (`createTask`'s first run / `resume` / `recoverQuiesced` keep the old semantics).
				if (pending.reworkPrompt !== undefined) {
					refused = this.ownershipOfRow(rec, pending, SETTLE_STATES, ownStarted);
					if (refused !== undefined) return undefined;
				}
				// The same criterion as above: a rework send-back (`reworkTask` resets `reportedDone`) or a never-submitted task publishes nothing.
				if (!rec || rec.reportedDone !== true) return undefined;
				// The body must be taken from this row's `lastReportText` **inside the lock**: the copy outside the callback may have been rewritten by another instance.
				const deliveryText = rec.lastReportText?.trim() || "";
				const body = renderReport({
					taskId,
					member: target,
					task: pending.text,
					reply: deliveryText,
					// `renderReport` only uses `delivery` when `status === "failed"`; here the status is `done`,
					// so the body must go into `reply` explicitly — putting it in `delivery` would make the report print "this round produced no body output".
					delivery: deliveryText || undefined,
					startedAt,
					finishedAt: Date.now(),
					sessionFile:
						this.host.pool.sessionOf(target) ??
						sessionFile(this.host.paths, target, pending.generation, memberSessionFile),
					selfEdits: this.host.planState.selfEditCount,
					// Never reuse this round's failure text: an abort's `outcome` is `cancelled`, which is a run state, not delivery content.
					outcome: { status: "done", text: "" },
					cleanupWarning,
				});
				// Atomically publish the report inside the lock first, then advance `pending_review` and clear `run`:
				// if an immutable versioned deliverable was already persisted for THIS round (`reportPath === deliverablePath`), keep it untouched.
				const hasCurrentDeliverable = Boolean(
					rec.deliverablePath &&
						rec.reportPath === rec.deliverablePath &&
						existsSync(rec.deliverablePath),
				);
				const targetReportPath = hasCurrentDeliverable
					? rec.deliverablePath!
					: rec.reportPath && rec.reportPath !== rec.deliverablePath
						? rec.reportPath
						: reportPath !== rec.deliverablePath
							? reportPath
							: fallbackReportPath;
				activeTmp = `${targetReportPath}.${process.pid}.tmp`;
				if (hasCurrentDeliverable) {
					published = true;
				} else {
					try {
						if (existsSync(targetReportPath) && statSync(targetReportPath).isDirectory()) return undefined;
						mkdirSync(dirname(targetReportPath), { recursive: true });
						writeFileSync(activeTmp, body, "utf8");
						renameSync(activeTmp, targetReportPath);
						published = true;
					} catch {
						try {
							unlinkSync(activeTmp);
						} catch {}
						return undefined;
					}
				}
				if (explorerAutoClose || Boolean(rec.reviewOf)) {
					if (shouldWriteNonZeroMetric && rec.metricStatus !== "done") {
						rec.metricStatus = "done";
						wroteMetricDone = true;
					}
					const closed = { ...rec };
					tasks.delete(taskId);
					markDirty();
					autoClosedSnapshot = closed;
					return { recSnap: closed };
				}
				// Only after staging succeeds is the terminal state pushed: `pending_review` (= awaiting the dispatcher's decision), with this round's own run snapshot dropped by **this round's** `run.started.at`.
				if (rec.state !== "pending_review") {
					rec.state = "pending_review";
					if (rec.deliveredAt === undefined) rec.deliveredAt = Date.now();
					markDirty();
				}
				if (shouldWriteNonZeroMetric && rec.metricStatus !== "done") {
					rec.metricStatus = "done";
					wroteMetricDone = true;
					markDirty();
				}
				if (
					this.host.options.sessionId &&
					rec.run?.sessionId === this.host.options.sessionId &&
					// A rework round still queued (`ownStarted` not yet written) must be cleared too: the submission is already registered and this round will not run again,
					// and a leftover run would only pin this already-acceptable ticket as "in flight"; but `ownStarted === undefined` must not be used
					// to hit by mistake a new run that has already started or switched rounds.
					(ownStarted === undefined ? rec.run.started === undefined : rec.run.started?.at === ownStarted)
				) {
					const live = this.host.pending.get(taskId);
					// One more `live === pending`: when `ownStarted` is not yet written, a **new round's** registration may already be attached to the same-name ticket,
					// so "both sides have nothing started" must not mistake it for our own.
					if (live === pending || live === undefined || (ownStarted !== undefined && live.started?.at === ownStarted)) {
						clearTaskRun(rec);
						markDirty();
					}
				}
				return { recSnap: { ...rec } };
			},
			// The warning is emitted once from here: `TaskStore`'s generic "not persisted" warning would produce two lines for the same fault.
			{
				onUnpersisted: () => {},
				afterWrite: (res) => {
					if (!res) return;
					// The same guard as the member round wrap-up (:3841): the process is already closing and the chain stops entirely,
					// so recording metrics here would only stack a duplicate done on top of the self-healing re-settlement after restart.
					if (this.host.closing) return;
					if (wroteMetricDone) {
						try {
							const finishedAt = Date.now();
							const settled = this.host.usageTracker.consumeIfNonZero(target, metricGen, taskId, this.host.usageOf(target), finishedAt);
							if (settled) {
								const metricStart = Math.min(settled.meta.startedAt, finishedAt);
								const round = Math.max(1, (res.recSnap.reworkCount ?? 0) + 1, pending.reworkPrompt !== undefined ? 2 : 1);
								appendTaskMetric(this.host.paths, {
									version: 1,
									taskId,
									member: target,
									codename: this.host.codenameOf(target),
									role: settled.meta.role,
									department: settled.meta.department,
									status: "done",
									startedAt: metricStart,
									finishedAt,
									durationMs: settled.durationMs ?? Math.max(0, finishedAt - metricStart),
									usage: settled.usage,
									cost: settled.cost,
									worktree: settled.meta.worktree,
									retries: 0,
									round,
									...(round >= 2 ? { rework: true } : {}),
									...(settled.meta.model ? { model: settled.meta.model } : {}),
									...(res.recSnap.title ? { title: res.recSnap.title } : {}),
									...(res.recSnap.parentTaskId ? { parentTaskId: res.recSnap.parentTaskId } : {}),
									...(res.recSnap.rootTaskId ? { rootTaskId: res.recSnap.rootTaskId } : {}),
								});
								if (!autoClosedSnapshot) {
									try {
										const settledDur = settled.durationMs ?? Math.max(0, finishedAt - metricStart);
										enrichMemberTaskMetrics(profileStorageOf(this.host.paths), {
											target,
											generation: metricGen,
											taskId,
											...(settledDur > 0 ? { durationMs: settledDur } : {}),
											...(settled.usage.total > 0 ? { tokens: settled.usage.total } : {}),
										});
									} catch {
										// Best-effort profile metric enrichment.
									}
								}
							}
						} catch {
							// A failed metrics write does not block delivery settlement.
						}
					}
					const closed = autoClosedSnapshot;
					if (closed) {
						const finishedAt = Date.now();
						const closedHasDeliverable = Boolean(
							closed.deliverablePath &&
								closed.reportPath === closed.deliverablePath &&
								existsSync(closed.deliverablePath),
						);
						const closedReportPath = closedHasDeliverable
							? closed.deliverablePath!
							: closed.reportPath && closed.reportPath !== closed.deliverablePath
								? closed.reportPath
								: reportPath !== closed.deliverablePath
									? reportPath
									: fallbackReportPath;
						const closedGen = closed.generation ?? this.host.team.members[target]?.generation ?? 1;
						const closedReworkCount = closed.reworkCount ?? 0;
						const closedTouched = closed.deliverableTouchedFiles?.length ? closed.deliverableTouchedFiles : undefined;
						try {
							appendTaskHistory(this.host.paths, {
								version: 1,
								taskId,
								assigner: closed.assigner,
								assignerLabel: closed.assignerLabel,
								target,
								targetLabel: this.host.codenameOf(target),
								targetGeneration: closedGen,
								department: this.host.team.members[target]?.department ?? closed.assignerDepartment ?? "",
								...(closed.title ? { title: closed.title } : {}),
								...(closed.parentTaskId ? { parentTaskId: closed.parentTaskId } : {}),
								...(closed.rootTaskId ? { rootTaskId: closed.rootTaskId } : {}),
								...(closed.reviewOf ? { reviewOf: closed.reviewOf } : {}),
								...(closed.followUpOf ? { followUpOf: closed.followUpOf } : {}),
								...(closed.findingRef ? { findingRef: closed.findingRef } : {}),
								text: closed.text,
								outcome: "done",
								createdAt: closed.createdAt,
								...(closed.startedAt !== undefined ? { startedAt: closed.startedAt } : {}),
								...(closed.deliveredAt !== undefined ? { deliveredAt: closed.deliveredAt } : {}),
								...(closed.reviewStartedAt !== undefined ? { reviewStartedAt: closed.reviewStartedAt } : {}),
								...(closed.reviewFinishedAt !== undefined ? { reviewFinishedAt: closed.reviewFinishedAt } : {}),
								acceptedAt: finishedAt,
								finishedAt,
								durationMs: Math.max(0, finishedAt - closed.createdAt),
								closedBy: target,
								closedByLabel: this.host.codenameOf(target),
								reportPath: closedReportPath,
								...(closed.deliverableVersion !== undefined ? { deliverableVersion: closed.deliverableVersion } : {}),
								...(closed.deliverablePath ? { deliverablePath: closed.deliverablePath } : {}),
								reworkCount: closedReworkCount,
								...(closedTouched ? { touchedFiles: closedTouched } : {}),
								...(closed.plan ? { plan: closed.plan } : {}),
								summary: summarizeReceipt(closed.lastReportText ?? "", undefined, taskId, basename(closedReportPath)),
							});
						} catch {
							// Best-effort history append.
						}
						try {
							const closedRole = this.host.team.members[target]?.role;
							const closedFallbackDur = Math.max(0, finishedAt - (closed.startedAt ?? closed.createdAt));
							const closedMetrics = this.summarizeTaskProfileMetrics(taskId, target, closedFallbackDur);
							const closedIsReview = Boolean(closed.reviewOf) || closedRole === "reviewer";
							recordMemberTaskCompletion(profileStorageOf(this.host.paths), {
								taskId,
								target,
								generation: closedGen,
								...(closedRole ? { role: closedRole } : {}),
								title: closed.title,
								text: closed.text,
								finishedAt,
								reworkCount: closedReworkCount,
								touchedFiles: closedTouched,
								fallbackPaths: closed.brief?.files,
								...(closedMetrics.durationMs !== undefined ? { durationMs: closedMetrics.durationMs } : {}),
								...(closedMetrics.tokens !== undefined ? { tokens: closedMetrics.tokens } : {}),
								...(closed.firstCheckPassed !== undefined ? { firstCheckPassed: closed.firstCheckPassed } : {}),
								...(closedIsReview ? { isReview: true, reviewVerdict: parseReviewVerdict(closed.lastReportText ?? "") } : {}),
							});
						} catch {
							// Best-effort profile update.
						}
					}
				},
			},
		);
		if (!mutation.applied) {
			try {
				unlinkSync(activeTmp);
			} catch {
				// A failed cleanup of unpublished staged files does not affect recovery semantics.
			}
			this.host.onWarning(
				`Task ${taskId} delivery not settled (ledger not persisted, reason=${mutation.reason})${published ? "; report published, to be re-settled on the next recovery" : "; report not published"}`,
			);
		} else if (refused !== undefined) {
			this.host.onWarning(`Task ${taskId} delivery not settled: ${refused}`);
		} else if (mutation.value && !published) {
			this.host.onWarning(`Task ${taskId} ledger advanced to pending review, but publishing the report file failed: ${reportPath}`);
		}
		if (this.host.pending.get(taskId) === pending) this.host.pending.delete(taskId);
		if (mutation.applied && autoClosedSnapshot) {
			// The closed ticket disappears from the explorer's [TASKS] without a forced re-anchor (pure convergence, like a done finish).
			void this.host.syncMemberContext(target, false).catch(() => {});
			void this.host
				.releaseTemporaryAfterTask(target, { actor: pending.assigner ?? "boss", triggeredByTaskId: taskId })
				.catch(() => {});
		}
		// The paused record is **not** dropped here: it is the only credential for "this ticket is waiting during the pause", and dropping it would make the summary falsely report
		// "restored 0" and let the member out of the pause gate. Wrap-up is left uniformly to the next `resume`'s existing on-disk filter
		// (report already on disk ⇒ `isTaskReportSettled` is true ⇒ it will not be scheduled again).
		this.host.onChange();
	}

	private settleTaskOutcome(input: {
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
		const { taskId, pending, reportPath, startedAt, isolation, outcome } = input;
		const cleanupWarning = input.cleanupWarning ? redactCommandSecrets(input.cleanupWarning) : undefined;
		const { target, text, assigner } = pending;
		const route = assigner ?? "boss";
		const record = isolation.isolation ? isolation.record : undefined;
		const reply = outcome.text;
		// M13 redaction closing: failure errors enter the tracker state, reports, receipts and timeline.jsonl, so credentials are masked uniformly at the entry.
		const error = outcome.status === "failed" ? redactCommandSecrets(outcome.error ?? "failed") : undefined;

		// Compatible with test doubles or timeout failures without timeoutContext: try one fallback capture before tracker.finish clears currentTool.
		let resolvedTimeoutContext: TimeoutDiagnostic | undefined = outcome.timeoutContext;
		if (!resolvedTimeoutContext && outcome.status === "failed" && error && /^no settle\b/.test(error)) {
			const liveStatus = this.host.tracker.get(target);
			const secMatch = /(\d+)s\b/.exec(error);
			const elapsedSeconds = secMatch ? Number(secMatch[1]) : Math.round(this.host.config.taskTimeoutMs / 1000);
			const kind: TimeoutDiagnostic["kind"] = error.includes("(max duration ")
				? "max"
				: error.includes("(idle ")
					? "idle"
					: "overall";
			if (liveStatus?.currentTool || liveStatus?.currentToolName) {
				resolvedTimeoutContext = {
					kind,
					elapsedSeconds,
					...(liveStatus.currentToolName ? { toolName: liveStatus.currentToolName } : {}),
					...(liveStatus.currentTool ? { toolSummary: redactCommandSecrets(liveStatus.currentTool), toolActive: true } : {}),
				};
			}
		}
		const effectiveOutcome: TaskOutcome = resolvedTimeoutContext && !outcome.timeoutContext
			? { ...outcome, timeoutContext: resolvedTimeoutContext }
			: outcome;
		const timeoutDetail = effectiveOutcome.status === "failed" && effectiveOutcome.timeoutContext
			? formatTimeoutDiagnostic(effectiveOutcome.timeoutContext)
			: undefined;

		if (timeoutDetail && error) {
			const gen = pending.generation ?? this.host.team.members[target]?.generation ?? 1;
			this.lastTimeoutByMember.set(target, { taskId, generation: gen, error, detail: timeoutDetail });
		} else if (!error) {
			this.lastTimeoutByMember.delete(target);
		}

		this.host.tracker.finish(target, error ? `last task failed: ${error}` : undefined);
		// Only drop **this registration's own** entry: `queueTask`'s finally uses the same criterion. After a failed registration, or after the same id was
		// re-registered, an unconditional delete here would drop someone else's entry / the one still awaiting recovery in the snapshot —
		// which is the other half of "task recovery snapshot lost".
		if (this.host.pending.get(taskId) === pending) this.host.pending.delete(taskId);
		const finishedAt = Date.now();
		const memberSessionFile = this.host.team.members[target]?.sessionFile;
		const fallbackRoundReportPath = reportFile(
			this.host.paths,
			taskId,
			target,
			pending.generation,
			memberSessionFile,
		);
		// A member may deliver a **different** task inside this run's turn (the receipt-binding report: an active task's deliverable was presented as the pending job's result).
		// Such a body belongs to that delivery, so it must never be written down or receipted as this task's output.
		const foreignDeliveries = (pending.foreignDeliveries ?? []).filter((item) => item.taskId !== taskId);
		const preserveManagerActiveOnApiError = Boolean(
			error && input.memberRole === "manager" && isUpstreamApiOrPolicyError(error),
		);
		// Pure function: it only computes "what this ticket should become" and touches no external state; the result is usable only after the callback really applied it to the trusted on-disk state.
		// metricStatus is written in that same tasks.json write, no longer re-locking after the fact to write it back (eliminating the crash double-count window).
		const applyOutcome = (tasks: Map<string, AssignedTaskRecord>, markDirty: () => void) => {
			const rec = tasks.get(taskId);
			// The wrap-up verdict is likewise made inside the lock: when the round finishes, this row may already have been finished/reassigned by another foreground (the member's generation may have changed too).
			// Zero writes — no `pending_review` push, no `lastReportText` write, no clearing someone else's `run`; only this entry's own pending is dropped,
			// and the caller emits one warning. Both terminal outcomes, "success" and "failure", go through this single guard.
			const refused = this.ownershipOfRow(rec, pending, SETTLE_STATES, startedAt);
			if (refused !== undefined) {
				return {
					record: undefined,
					reported: false,
					text: reply,
					metricStatus: outcome.status,
					autoClosed: false,
					keptActiveOnApiError: false,
					refused,
				};
			}
			const reported = rec?.reportedDone === true;
			// When the member already submitted a real deliverable with report(done), the polite closing reply at the end of the original round must not overwrite the delivery body.
			const finalText = reported && rec?.lastReportText?.trim() ? rec.lastReportText : foreignDeliveries.length > 0 ? "" : reply;
			const metricStatus = reported ? "done" as const : outcome.status;
			let keptActiveOnApiError = false;
			// Explorer and linked `reviewOf` tickets close themselves on delivery: a clean round, or a round whose `report(done)` / `deliver` was already registered
			// (the upstream receipt already said "auto-closed", so a late closing-turn failure must not strand it in `pending_review`).
			if (rec && (input.memberRole === "explorer" || Boolean(rec.reviewOf)) && (!error || reported)) {
				if (!reported) {
					if (finalText.trim()) rec.lastReportText = redactCommandSecrets(finalText);
					rec.reportPath = fallbackRoundReportPath;
					if (rec.reviewOf) {
						const subjectRec = tasks.get(rec.reviewOf);
						if (subjectRec) {
							const reviewedVer = rec.reviewOfVersion ?? 0;
							const currentSubjectVer = subjectRec.deliverableVersion ?? 0;
							if (reviewedVer === 0 || currentSubjectVer <= reviewedVer) {
								const cleanSummary = clipText(
									redactCommandSecrets(finalText).replace(/\r?\n+/g, " ").replace(/\s+/g, " ").trim(),
									90,
									"…",
								);
								subjectRec.reviewVerdict = {
									status: parseReviewVerdict(finalText),
									reviewer: target,
									reviewerLabel: this.host.codenameOf(target),
									reviewerGeneration: this.host.team.members[target]?.generation ?? 1,
									reviewTaskId: taskId,
									...(currentSubjectVer >= 1
										? { forVersion: currentSubjectVer }
										: reviewedVer >= 1
											? { forVersion: reviewedVer }
											: {}),
									...(cleanSummary ? { summary: cleanSummary } : {}),
									reportPath: relative(this.host.paths.projectRoot, fallbackRoundReportPath),
									at: Date.now(),
								};
								bumpTaskStateRevision(subjectRec);
							}
						}
					}
				}
				const closedAutoPlan = autoCompleteFinalPlanStep(rec.plan);
				if (closedAutoPlan && closedAutoPlan !== rec.plan) {
					rec.plan = closedAutoPlan;
					stampPlanEpoch(rec);
				}
				if (!this.host.closing) rec.metricStatus = metricStatus;
				clearTaskRun(rec);
				const closedSnapshot = { ...rec };
				tasks.delete(taskId);
				markDirty();
				return { record: closedSnapshot, reported, text: finalText, metricStatus, autoClosed: true, keptActiveOnApiError: false, refused: undefined };
			}
			if (rec && !error) {
				if (!reported) {
					if (finalText.trim()) rec.lastReportText = redactCommandSecrets(finalText);
					rec.reportPath = fallbackRoundReportPath;
				}
				if (!this.host.closing) rec.metricStatus = metricStatus;
				clearTaskRun(rec);
				rec.state = "pending_review";
				bumpTaskStateRevision(rec);
				markDirty();
			} else if (rec && error) {
				if (preserveManagerActiveOnApiError && !reported) {
					// Upstream API / safety-filter refusals (e.g. HTTP 400 cyber_policy, server_error, 429/529) interrupt a manager's turn
					// without finishing or invalidating the department's coordination ticket: keep `state = "active"` so subordinate receipts
					// or a `talk` nudge resume coordination immediately instead of stranding the manager at `pending_review` (`active=0`).
					// Keep `metricStatus` unset after recording this failed round's metric so subsequent resumed turns remain accountable.
					rec.state = "active";
					rec.reportPath = fallbackRoundReportPath;
					rec.metricStatus = undefined;
					clearTaskRun(rec);
					bumpTaskStateRevision(rec);
					keptActiveOnApiError = true;
					markDirty();
				} else {
					// The failure outcome also enters `pending_review` (= awaiting the dispatcher's decision), so a `rework_task` send-back for the same taskId can really rework it,
					// and `finish_task(cancelled)` can still cancel it; staying at active would pin the failed ticket as "in flight".
					// The criterion must look at "still no placeholder after dropping our own": taking the snapshot before delete and then vetoing
					// would exclude exactly the ticket whose placeholder is this failed one, and it could never advance to pending_review.
					if (!this.host.pending.has(taskId)) rec.state = "pending_review";
					// The failure body is also written into the ledger (tasks.json) permanently: the upstream reason may carry an unredacted headline, so redact it again idempotently.
					if (!reported) {
						rec.lastReportText = timeoutDetail
							? `Failed: ${redactCommandSecrets(error)}; ${timeoutDetail}`
							: `Failed: ${redactCommandSecrets(error)}`;
						rec.reportPath = fallbackRoundReportPath;
					}
					if (!this.host.closing) rec.metricStatus = metricStatus;
					clearTaskRun(rec);
					bumpTaskStateRevision(rec);
					markDirty();
				}
			}
			return { record: rec ? { ...rec } : undefined, reported, text: finalText, metricStatus, autoClosed: false, keptActiveOnApiError, refused: undefined };
		};
		let reportError: string | undefined;
		// `TaskStore.mutate` already retried synchronously once internally (~500ms by default); this is a synchronous wrap-up function and adds no more waiting.
		// The report `renameSync` and `appendTaskMetric` are all gathered into `afterWrite` (still inside the same `state.sqlite` exclusive lock):
		// 1) if the tasks.json write fails, afterWrite does not run and the official report keeps its original bytes;
		// 2) if the write succeeds, the report is renamed immediately inside the lock, preventing another foreground from slipping into the lock gap, reworking/finishing first, and being blind-overwritten with the final report by the stale process.
		const mutation = this.mutateAssignedTasks(applyOutcome, {
			onUnpersisted: () => {},
			afterWrite: (res) => {
				if (this.host.closing || res.refused !== undefined || !res.record) return;
				// An auto-closed explorer ticket whose `report(done)` was registered is archived as delivered even when the closing turn failed afterwards.
				const archivedAsDelivered = res.autoClosed && res.reported;
				const hasCurrentDeliverable = Boolean(
					res.reported &&
						res.record.deliverablePath &&
						res.record.reportPath === res.record.deliverablePath &&
						existsSync(res.record.deliverablePath),
				);
				const nonDeliverableRoundPath =
					res.record.reportPath && res.record.reportPath !== res.record.deliverablePath
						? res.record.reportPath
						: reportPath !== res.record.deliverablePath
							? reportPath
							: fallbackRoundReportPath;
				const writeReportPath = hasCurrentDeliverable
					? res.record.deliverablePath!
					: res.reported
						? nonDeliverableRoundPath
						: fallbackRoundReportPath;
				const body = renderReport({
					taskId,
					member: target,
					task: text,
					reply: res.text,
					// Only the confirmed official delivery body counts: `res.text` has been replaced by the last-segment body within this round, which is exactly the failure's fragmentary output.
					delivery: res.reported ? res.record.lastReportText?.trim() || undefined : undefined,
					error: archivedAsDelivered ? undefined : error,
					startedAt,
					finishedAt,
					sessionFile:
						this.host.pool.sessionOf(target) ??
						sessionFile(this.host.paths, target, pending.generation, memberSessionFile),
					selfEdits: this.host.planState.selfEditCount,
					planMarkdown: res.autoClosed ? renderPlanMarkdownSection(res.record.plan) : undefined,
					outcome: archivedAsDelivered
						? { status: "done", text: res.text }
						: res.reported && res.text !== reply ? { ...effectiveOutcome, text: res.text } : effectiveOutcome,
					cleanupWarning,
				});
				if (!hasCurrentDeliverable) {
					try {
						mkdirSync(dirname(writeReportPath), { recursive: true });
						const tmp = `${writeReportPath}.${process.pid}.tmp`;
						writeFileSync(tmp, body, "utf8");
						renameSync(tmp, writeReportPath);
					} catch (err) {
						reportError = (err as Error).message;
						// A failed publish (report path taken by a directory / rename failure) likewise must not leave *.tmp debris behind.
						cleanupReportTmp(writeReportPath);
					}
				}
				try {
					const afterUsage = this.host.usageOf(target);
					const tracked = this.host.usageTracker.consumeTask(target, input.pending.generation, taskId, afterUsage, finishedAt);
					const metricStart = tracked ? Math.min(tracked.meta.startedAt, finishedAt) : startedAt;
					const round = Math.max(1, (res.record.reworkCount ?? 0) + 1, input.pending.reworkPrompt !== undefined ? 2 : 1);
					appendTaskMetric(this.host.paths, {
						version: 1,
						taskId,
						member: target,
						codename: this.host.codenameOf(target),
						role: input.memberRole,
						department: this.host.team.members[target]?.department ?? input.memberDepartment,
						status: res.metricStatus,
						startedAt: metricStart,
						finishedAt,
						durationMs: tracked?.durationMs ?? Math.max(0, finishedAt - metricStart),
						usage: tracked ? tracked.usage : usageDelta(input.beforeUsage.usage, afterUsage.usage),
						cost: tracked ? tracked.cost : Math.max(0, afterUsage.cost - input.beforeUsage.cost),
						worktree: Boolean(record),
						retries: input.retries,
						round,
						...(round >= 2 ? { rework: true } : {}),
						...(input.memberModel ? { model: input.memberModel } : {}),
						...(res.record.title ? { title: res.record.title } : {}),
						...(res.record.parentTaskId ? { parentTaskId: res.record.parentTaskId } : {}),
						...(res.record.rootTaskId ? { rootTaskId: res.record.rootTaskId } : {}),
					});
				} catch {
					// A failed metrics write does not block receipt delivery.
				}
				if (res.autoClosed) {
					const autoClosedGen = res.record.generation ?? this.host.team.members[target]?.generation ?? 1;
					const autoClosedReworks = res.record.reworkCount ?? 0;
					const autoClosedTouched = res.record.deliverableTouchedFiles?.length ? res.record.deliverableTouchedFiles : undefined;
					try {
						appendTaskHistory(this.host.paths, {
							version: 1,
							taskId,
							assigner: res.record.assigner,
							assignerLabel: res.record.assignerLabel,
							target,
							targetLabel: this.host.codenameOf(target),
							targetGeneration: autoClosedGen,
							department: this.host.team.members[target]?.department ?? res.record.assignerDepartment ?? "",
							...(res.record.title ? { title: res.record.title } : {}),
							...(res.record.parentTaskId ? { parentTaskId: res.record.parentTaskId } : {}),
							...(res.record.rootTaskId ? { rootTaskId: res.record.rootTaskId } : {}),
							...(res.record.reviewOf ? { reviewOf: res.record.reviewOf } : {}),
							...(res.record.followUpOf ? { followUpOf: res.record.followUpOf } : {}),
							...(res.record.findingRef ? { findingRef: res.record.findingRef } : {}),
							text: res.record.text,
							outcome: "done",
							createdAt: res.record.createdAt,
							finishedAt,
							durationMs: Math.max(0, finishedAt - res.record.createdAt),
							closedBy: target,
							closedByLabel: this.host.codenameOf(target),
							reportPath:
								hasCurrentDeliverable
									? res.record.deliverablePath!
									: fallbackRoundReportPath,
							...(res.record.deliverableVersion !== undefined ? { deliverableVersion: res.record.deliverableVersion } : {}),
							...(res.record.deliverablePath ? { deliverablePath: res.record.deliverablePath } : {}),
							reworkCount: autoClosedReworks,
							...(autoClosedTouched ? { touchedFiles: autoClosedTouched } : {}),
							...(res.record.plan ? { plan: res.record.plan } : {}),
							summary: summarizeReceipt(
								res.text,
								undefined,
								taskId,
								basename(
									hasCurrentDeliverable
										? res.record.deliverablePath!
										: fallbackRoundReportPath,
								),
							),
						});
					} catch {
						// Best-effort history append.
					}
					try {
						const autoRole = this.host.team.members[target]?.role ?? input.memberRole;
						const autoFallbackDur = Math.max(0, finishedAt - (res.record.startedAt ?? res.record.createdAt));
						const autoMetrics = this.summarizeTaskProfileMetrics(taskId, target, autoFallbackDur);
						const autoIsReview = Boolean(res.record.reviewOf) || autoRole === "reviewer";
						recordMemberTaskCompletion(profileStorageOf(this.host.paths), {
							taskId,
							target,
							generation: autoClosedGen,
							...(autoRole ? { role: autoRole } : {}),
							title: res.record.title,
							text: res.record.text,
							finishedAt,
							reworkCount: autoClosedReworks,
							touchedFiles: autoClosedTouched,
							fallbackPaths: res.record.brief?.files,
							...(autoMetrics.durationMs !== undefined ? { durationMs: autoMetrics.durationMs } : {}),
							...(autoMetrics.tokens !== undefined ? { tokens: autoMetrics.tokens } : {}),
							...(res.record.firstCheckPassed !== undefined ? { firstCheckPassed: res.record.firstCheckPassed } : {}),
							...(autoIsReview ? { isReview: true, reviewVerdict: parseReviewVerdict(res.text || res.record.lastReportText || "") } : {}),
						});
					} catch {
						// Best-effort profile update.
					}
				}
			},
		});
		if (!mutation.applied) {
			// This ledger step was not persisted (`reason` = busy/read/write/callback): this delivery is **not settled**.
			// The official report keeps its original bytes, no `[reply from …]` is sent, no viz event is started, no metric/fact is recorded, the state is not advanced and the run is not dropped —
			// only one explicit warning is left, awaiting the dispatcher's retry. Never fall back to the row in this process's memory: that would conjure up a fake
			// "report received / awaiting review" while nothing at all changed on disk (data from a stale process never counts).
			this.host.onWarning(
				`Task ${taskId} ledger not persisted (reason=${mutation.reason}); this delivery is not settled and the official report was not written; the member session output stays in its original session file (${this.host.pool.sessionOf(target) ?? sessionFile(this.host.paths, target, pending.generation, memberSessionFile)}).`,
			);
			this.notifyWaitersTaskEnded([{ taskId, target, assigner: route }], {
				kind: "cancelled",
				reason: `ledger not persisted (reason=${mutation.reason}); delivery unsettled`,
			});
			this.host.onChange();
			return;
		}
		const { record: assigned, reported: alreadyReportedDone, autoClosed, keptActiveOnApiError, refused } = mutation.value;
		void this.host.syncMemberContext(target, true).catch(() => {});
		if (refused !== undefined) {
			// In-lock verdict: this row no longer belongs to this round (finished/reassigned by another foreground, or the member's generation changed). The wrap-up writes nothing,
			// only drops this entry's own pending and emits one warning — no report written, no receipt sent, no state pushed; the waiter is still released so it does not idle for an hour in vain.
			if (this.host.pending.get(taskId) === pending) this.host.pending.delete(taskId);
			this.host.onWarning(`Task ${taskId} output for this round was not settled: ${refused}`);
			this.notifyWaitersTaskEnded([{ taskId, target, assigner: route }], {
				kind: "cancelled",
				reason: refused,
			});
			this.host.onChange();
			return;
		}
		if (!assigned) {
			// The ticket was already finished/cancelled early by this or another foreground's finish_task, or removed by stop/fire:
			// the report of an already finished/cancelled ticket must not be overwritten as done, and no completion receipt may be sent; only the possibly pending waiter is released.
			this.notifyWaitersTaskEnded([{ taskId, target, assigner: route }], {
				kind: "cancelled",
				reason: "the task was settled or removed",
			});
			this.host.onChange();
			return;
		}
		this.host.onChange();
		// Evict obsolete in-flight progress/blocker/stall notifications for this task before delivering its round-end receipt.
		if (!alreadyReportedDone) {
			this.host.evictStaleNotificationsForTask(taskId);
		}

		const hasSettledDeliverable = Boolean(
			alreadyReportedDone &&
				assigned?.deliverablePath &&
				assigned.reportPath === assigned.deliverablePath &&
				existsSync(assigned.deliverablePath),
		);
		const effectiveReportPath = hasSettledDeliverable
			? assigned!.deliverablePath!
			: alreadyReportedDone
				? assigned?.reportPath && assigned.reportPath !== assigned.deliverablePath
					? assigned.reportPath
					: reportPath !== assigned?.deliverablePath
						? reportPath
						: fallbackRoundReportPath
				: fallbackRoundReportPath;
		const summary = summarizeReceipt(
			foreignDeliveries.length > 0 && !alreadyReportedDone ? "" : reply,
			error,
			taskId,
			basename(effectiveReportPath),
			undefined,
			timeoutDetail,
		);
		const who = this.host.codenameOf(target);
		if (!this.host.closing && !error && reply.trim()) {
			try {
				const touchedFiles = record
					? listChangedFiles(record.path, reviewBaseOf(record))
					: input.beforeMainTree
						? diffWorkingTreeSnapshot(this.host.cwd, input.beforeMainTree)
						: undefined;
				const relFactReport =
					relative(this.host.paths.projectRoot, effectiveReportPath) || basename(effectiveReportPath);
				recordFact(
					this.host.paths,
					buildSharedFact({
						taskId,
						member: target,
						codename: who,
						taskText: text,
						reply,
						reportFileName: relFactReport,
						worktreeBranch: record?.branch,
						touchedFiles,
					}),
				);
				this.host.broadcastMemberContexts(false);
			} catch {
				// A failed shared-fact write does not block receipt delivery.
			}
		}
		const reportNote = reportError ? `, report not persisted: ${reportError}` : route === "boss" ? `, report ${basename(effectiveReportPath)}` : "";
		const routeNote = route === "boss" ? "" : `, receipt goes to you ${this.host.codenameOf(route)}: summarize and report to boss`;
		const autoClosedTag = autoClosed
			? assigned?.reviewOf
				? ` · review of ${assigned.reviewOf} complete · auto-closed`
				: " · investigation complete · auto-closed"
			: "";
		const header = `[reply from ${who}] (task ${taskId}${routeNote}${reportNote}${autoClosedTag})`;
		const isolationNote = record
			? record.parentPath
				? `\n\n[worktree] Changes are in ${record.path} (branch ${record.branch}, department base ${record.base}); after acceptance, merge them into the department main branch with worktree({ action: "merge", taskId: "${taskId}" })`
				: `\n\n[worktree] Changes are in ${record.path} (branch ${record.branch}, base ${record.base}); after boss accepts them, merge with the worktree tool (taskId: "${taskId}") or /steward worktree merge ${taskId}`
			: isolation.reason
				? `\n\n[worktree] ${isolation.reason}`
				: "";
		const finishReminder = !error && !alreadyReportedDone && assigned && !autoClosed
			? `\n\n[steward] Task ${taskId} is not settled yet; if everything looks right, call finish_task({ taskId: "${taskId}" }), or rework_task({ taskId: "${taskId}", text }) to send it back for changes.`
			: "";
		const foreignNote = foreignDeliveries.length > 0 && !alreadyReportedDone
			? `\n\n[steward] This turn registered ${describeForeignDeliveries(foreignDeliveries)}, which is not a delivery for task ${taskId}: task ${taskId} is still unsettled, and its body is not borrowed from that other delivery.`
			: "";
		const apiActiveNote = keptActiveOnApiError
			? `\n\n[steward] Task ${taskId} stayed active (not dropped to pending_review) because this was an upstream API/safety-filter interruption on a manager coordination task. Incoming subordinate receipts or a talk (rephrasing or steering clear of flagged content) will resume ${who} directly without rework_task; use finish_task({ taskId: "${taskId}", outcome: "cancelled" }) only to cancel it.`
			: "";
		if (!this.host.closing && !alreadyReportedDone) {
			const warning = cleanupWarning ? `\n\n[worktree] ${cleanupWarning}` : "";
			this.host.emitViz({
				kind: "message",
				from: target,
				fromLabel: this.host.codenameOf(target),
				to: route,
				toLabel: route === "boss" ? "boss" : this.host.codenameOf(route),
				messageKind: "receipt",
				ok: !error,
				taskId,
				summary: error ? `Failed: ${error}` : summary,
			});
			const settleGuard: NotificationGuard = autoClosed
				? { category: "system", taskId, emittedAt: Date.now() }
				: assigned.state === "pending_review"
					? {
							category: "deliver",
							taskId,
							...(assigned.stateRevision !== undefined ? { taskRevision: assigned.stateRevision } : {}),
							...(assigned.deliverableVersion !== undefined ? { deliverableVersion: assigned.deliverableVersion } : {}),
							reworkCount: assigned.reworkCount ?? 0,
							emittedAt: Date.now(),
						}
					: {
							category: "blocker",
							taskId,
							...(assigned.stateRevision !== undefined ? { taskRevision: assigned.stateRevision } : {}),
							...(assigned.deliverableVersion !== undefined ? { deliverableVersion: assigned.deliverableVersion } : {}),
							reworkCount: assigned.reworkCount ?? 0,
							emittedAt: Date.now(),
						};
			const isUrgentSettle = Boolean(error || cleanupWarning);
			this.host.deliverReceipt(route, `${header}\n${summary}${isolationNote}${warning}${foreignNote}${apiActiveNote}${finishReminder}`, {
				from: this.host.codenameOf(target),
				taskId,
				department: pending.assignerDepartment,
				generation: pending.assignerGeneration,
				urgent: isUrgentSettle,
				deferrable: !isUrgentSettle,
				eventType: isUrgentSettle ? "blocker" : "delivery",
				guard: settleGuard,
			});
		}
		if (!this.host.closing && (error || autoClosed || assigned?.state === "pending_review")) {
			this.reconcileDependentTasks(taskId);
		}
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

	/** Stamp `mergedAt` on an open or archived task and immediately re-evaluate downstream `merged` dependents. */
	recordTaskWorktreeMerged(taskId: string, at = Date.now()): void {
		recordTaskWorktreeMergedForHost(this.host, this.dependencyHooks(), taskId, at);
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

	/** When a shared turn is aborted because the main task was cancelled, re-enqueue the non-write concurrent tasks riding that turn, which were not cancelled, as independent turns. */
	private requeueSurvivingConcurrentTasks(target: string): void {
		if (this.host.stopped || this.host.closing || this.host.isPaused || this.host.stoppingMembers.has(target)) return;
		for (const otherId of [...this.host.concurrentTasks]) {
			const otherPending = this.host.pending.get(otherId);
			if (!otherPending || otherPending.target !== target) continue;
			this.host.concurrentTasks.delete(otherId);
			if (otherPending.cancellation.signal.aborted || otherPending.settledByFinish) {
				if (this.host.pending.get(otherId) === otherPending) this.host.pending.delete(otherId);
				continue;
			}
			const otherAssigned = this.host.assignedTasks.get(otherId);
			if (otherAssigned?.reportedDone) {
				if (this.host.pending.get(otherId) === otherPending) this.host.pending.delete(otherId);
				continue;
			}
			const otherReportPath =
				otherAssigned?.reportPath ??
				reportFile(
					this.host.paths,
					otherId,
					otherPending.target,
					otherPending.generation,
					this.host.team.members[otherPending.target]?.sessionFile,
				);
			try {
				// Same rule as `recoverQuiesced`: this survivor was only read from memory, and the ticket may have been settled by another front-end while
				// the aborted shared turn was winding down, so a re-enqueue must never rebuild its row (this call is synchronous, so a `RowVanished`
				// throw cannot be absorbed by `.catch()`).
				void this.queueTask(otherId, otherPending, otherReportPath, { requireExistingRow: true }).catch(() => {});
			} catch (error) {
				this.host.onWarning(`Re-queue concurrent task ${otherId} failed: ${(error as Error).message}`);
			}
		}
	}

	/**
	 * Symmetric cleanup of the usage bucket `activatePrimary` bound, for a round that abandons before real delivery (ownership refusal
	 * or crash retry): leaving it behind keeps a ghost `active` bucket that absorbs later tasks' usage, blocks the watermark alignment
	 * and rides into the pause snapshot, while a stale `metricBaseline` would book the wrong window into a later round.
	 */
	private dropActivatedUsage(taskId: string, pending: QueuedTask): void {
		this.host.usageTracker.cancelTask(pending.target, pending.generation, taskId, this.host.usageOf(pending.target));
		pending.metricBaseline = undefined;
	}

	/** Before the run starts, the ledger ownership is found changed: warn, drop this entry's placeholder and notify the waiters; never write a result. */
	private abandonScheduledRun(taskId: string, pending: QueuedTask, reason: string): void {
		const target = pending.target;
		this.host.onWarning(`Task ${taskId} did not run in this round: ${reason}`);
		// `activatePrimary` already ran for this round, so the bucket has to be dropped in the same place the round is abandoned.
		this.dropActivatedUsage(taskId, pending);
		this.releaseQueueSlot(taskId, pending);
		this.notifyWaitersTaskEnded([{ taskId, target, assigner: pending.assigner }], {
			kind: "cancelled",
			reason,
		});
		this.host.onChange();
	}

	private async executeTaskBody(taskId: string, pending: QueuedTask, reportPath: string): Promise<void> {
		const { target, cancellation } = pending;
		const active = () => !this.host.stopped && !cancellation.signal.aborted && this.host.pending.get(taskId) === pending;
		if (!active() || this.host.closing) {
			if (cancellation.signal.aborted) this.requeueSurvivingConcurrentTasks(target);
			return;
		}
		const assignedBeforeStart = this.host.assignedTasks.get(taskId);
		// Submitted and registered (`pending_review` + `reportedDone`) while this round has not started: running it again would be a re-run, and this round's
		// wrap-up would never happen either — the start's `ownershipOfRow(..., START_STATES)` only accepts active/queued and necessarily refuses.
		// The rework mode takes this short-circuit too (it used to cover only first-run/recovery): only "persist the report + clear run + drop this entry's own pending" is done.
		const deliveredBeforeStart =
			assignedBeforeStart?.reportedDone === true &&
			(pending.reworkPrompt === undefined || assignedBeforeStart.state === "pending_review");
		if ((!pending.resuming || pending.resumedBeforeDelivery) && deliveredBeforeStart) {
			// This queued ticket (including a concurrent one queued at the tail after pause/resume) was submitted early by the member with report(done) before dequeue:
			// write the report, settle the non-zero usage bucket and release the queue slot, instead of overwriting it back to active for a re-run or writing a fake 0-token metric.
			this.settleDeliveredReport({ taskId, pending, reportPath, startedAt: pending.acceptedAt, cleanupWarning: undefined });
			this.releaseQueueSlot(taskId, pending);
			this.host.onChange();
			return;
		}

		let startedAt = Date.now();
		let releaseMainWriter: (() => void) | undefined;
		let isolation: ReturnType<RuntimeHost["isolateFor"]> = { isolation: false, reason: "" };
		let outcome: TaskOutcome = { status: "failed", text: "", error: "not started" };
		let cleanupWarning: string | undefined;
		let retries = 0;
		let beforeUsage = this.host.usageOf(target);
		let memberRole: Role = "worker";
		let memberDepartment = "";
		let memberModel: string | undefined;
		let beforeMainTree: WorkingTreeSnapshot | undefined;
		let appliedWriteScope = false;
		try {
			const prepared = await this.prepareTaskWorkspace(taskId, pending, active).catch((error: unknown) => {
				if (!(error instanceof OwnershipRefused)) throw error;
				return error;
			});
			if (prepared instanceof OwnershipRefused) {
				// Ownership was changed by another instance before the run started: wrap up silently (a normal cancellation is caught earlier by `active()`, and that case does not warn).
				if (!active()) return;
				this.host.onWarning(`Task ${taskId} did not run in this round: ${prepared.reason}`);
				this.releaseQueueSlot(taskId, pending);
				this.notifyWaitersTaskEnded([{ taskId, target, assigner: pending.assigner }], {
					kind: "cancelled",
					reason: prepared.reason,
				});
				this.host.onChange();
				return;
			}
			if (!prepared) {
				if (cancellation.signal.aborted) this.requeueSurvivingConcurrentTasks(target);
				return;
			}
			const { member, prior } = prepared;
			startedAt = prepared.startedAt;
			isolation = prepared.isolation;
			releaseMainWriter = prepared.releaseMainWriter;
			memberRole = member.role;
			memberDepartment = member.department;
			memberModel = resolveMemberModelConfig(member, this.host.config, this.host.defaultModel, this.host.team).model;
			// Explorer self-heal: a fresh (never-started, non-rework) investigation must begin on a clean root branch. The post-task
			// reset may have been skipped (member offline / rack restarted, team paused, round aborted, member busy); retrying here is
			// cheap because the rack skips when nothing was explored since the last seed. A resumed run (`prior`) or a rework keeps its context.
			// Done before `beforeUsage`/`activatePrimary`, so distillation spend is never booked onto the new task.
			if (memberRole === "explorer" && !prior && pending.reworkPrompt === undefined) {
				await this.host.pool
					.resetExplorerContext?.(target, { maxChars: EXPLORER_SEED_MAX_CHARS, ensure: true, waitIdleMs: 30_000, signal: cancellation.signal })
					.catch(() => undefined);
				if (!active()) {
					if (cancellation.signal.aborted) this.requeueSurvivingConcurrentTasks(target);
					return;
				}
			}
			beforeUsage = this.host.usageOf(target);
			pending.metricBaseline = {
				startedAt,
				beforeUsage,
				memberRole,
				memberDepartment,
				memberModel,
				worktree: isolation.isolation,
			};
			const activatedAt = Date.now();
			this.host.usageTracker.activatePrimary(
				taskId,
				{
					member: target,
					generation: pending.generation,
					role: memberRole,
					department: memberDepartment,
					...(memberModel ? { model: memberModel } : {}),
					worktree: isolation.isolation,
					startedAt,
				},
				beforeUsage,
				activatedAt,
			);
			if (!this.host.isSerialTask(target)) {
				this.ensureActiveUsageBuckets(target, pending.generation, beforeUsage, { now: activatedAt });
			}

			// The prompt must be composed only **after the directory is ready**: a body merged into `pending.reworkPrompt` during the window (`prepareTaskWorkspace` has set `started`, directory not yet switched)
			// has to be read into the prompt by this composition — exactly once, in the right directory.
			// `composeTaskPrompt` only reads pending/member and is directory-independent, so moving it here is safe.
			// Authoritative check of the execution window (first place, before the `syncMemberContext`/`setMemberDir` below): from registration to this moment several awaits are crossed
			// (`prepareTaskWorkspace`), and during them another foreground may well have finished or reassigned this ticket. This is only a **read-only** pre-check;
			// the real write of active moves to after the directory switch completes, so isolated rework does not turn active early while the worktree has not switched yet.
			// Only the "rework" mode is blocked: `createTask`'s first run, `resume`/`recoverQuiesced` recovery and normal tasks keep the old compatibility
			// (the rework marker is `reworkPrompt`: rework always carries a body, while first-run and recovery pendings do not).
			const earlyGate = this.startRefusal(taskId, pending, SETTLE_STATES);
			if (earlyGate?.kind === "stale") {
				if (!active()) return;
				this.abandonScheduledRun(taskId, pending, earlyGate.reason);
				return;
			}
			if (isolation.isolation) await this.host.pool.setMemberDir(target, isolation.record.path, isolation.lockFile);
			else if (this.host.isWriteTask(target) && pending.readOnly !== true) beforeMainTree = snapshotWorkingTree(this.host.cwd);
			if (pending.readOnly) {
				await this.host.pool.setMemberTaskReadOnly?.(target, true);
			}
			const activeWriteScope = normalizeWriteScopeList(
				this.host.assignedTasks.get(taskId)?.brief?.writeScope ?? pending.writeScope,
			);
			if (activeWriteScope.length > 0 && !pending.readOnly) {
				appliedWriteScope = true;
				await this.host.pool.setMemberWriteScope?.(target, activeWriteScope);
			}
			if (!active()) {
				if (cancellation.signal.aborted) this.requeueSurvivingConcurrentTasks(target);
				return;
			}
			// After the directory has switched, flip the ledger from queued to active and fill in the isolated task's `worktreeBranch`;
			// place it before `syncMemberContext` and `dirReady = true`, so a single push already carries the latest active/worktree,
			// and the span from `dirReady = true` / `beforeRun` to `pool.runTask` stays fully synchronous with no extra await window.
			const currentAssigned = this.host.assignedTasks.get(taskId);
			const needsWorktreeBranch =
				isolation.isolation && currentAssigned?.worktreeBranch !== isolation.record.branch;
			const needsActivation =
				pending.reworkPrompt !== undefined || currentAssigned?.state === "queued" || needsWorktreeBranch;
			if (needsActivation) {
				let activateRefusal: string | undefined;
				this.mutateAssignedTasks((tasks, markDirty) => {
					const assigned = tasks.get(taskId);
					activateRefusal = this.ownershipOfRow(assigned, pending, START_STATES);
					if (activateRefusal !== undefined || !assigned) return;
					assigned.state = "active";
					if (isolation.isolation) assigned.worktreeBranch = isolation.record.branch;
					markDirty();
				});
				if (activateRefusal !== undefined) {
					if (!active()) return;
					this.abandonScheduledRun(taskId, pending, activateRefusal);
					return;
				}
			}
			await this.host.syncMemberContext(target, true);
			// Directory and context are both ready: from this moment `sendTalk`'s `started` can be judged `join` (the body can steer into this round).
			(pending as PendingWithDir).dirReady = true;
			// Authoritative check of the execution window (second place, after `setMemberDir`/`syncMemberContext` and before composing the prompt):
			// these two awaits are the real window — stuck here, another foreground may well have finished or reassigned the row. `sendTalk`'s gate
			// cannot cover it (this round was registered long ago by `queueTask`), so only the on-disk row counts: on an ownership/dispatcher/state mismatch it does not run,
			// and an old body is never handed to a member who has been reassigned away. Read failures likewise fail closed (rather not run).
			const { prompt, nextSnapshot, consumedTimeout } = this.composeTaskPrompt(taskId, pending, member, prior);
			if (!active()) {
				if (cancellation.signal.aborted) this.requeueSurvivingConcurrentTasks(target);
				return;
			}
			const taskAssigner = pending.assigner ?? (pending.sender === "user" ? "user" : "boss");
			const taskStreaming: "steer" | "followUp" = isSuperiorOf(this.host.team, taskAssigner, member)
				? "steer"
				: "followUp";
			// Third place (and the last) authoritative read: one per **real delivery** (here + the retry after the first-round exception).
			// It is separated from the earlier "pre-read before side effects" by `setMemberDir`/`syncMemberContext`, exactly the execution window Shen Lan reproduced;
			// only the rework mode is blocked (only a `reworkPrompt` counts as rework), while `createTask`'s first run / `resume` / `recoverQuiesced` keep the old compatibility.
			const beforeRun = this.startRefusal(taskId, pending, START_STATES);
			if (beforeRun?.kind === "stale") {
				if (!active()) return;
				this.abandonScheduledRun(taskId, pending, beforeRun.reason);
				return;
			}
			if (consumedTimeout && this.lastTimeoutByMember.get(target) === consumedTimeout) {
				this.lastTimeoutByMember.delete(target);
			}
			let crashedOnFirstTry = false;
			try {
				outcome = await this.host.pool.runTask(
					target,
					prompt,
					this.host.config.taskTimeoutMs,
					cancellation.signal,
					this.host.config.maxTaskDurationMs,
					taskStreaming,
				);
				if (outcome.status === "failed" && outcome.crash === true) {
					crashedOnFirstTry = true;
				}
			} catch {
				crashedOnFirstTry = true;
			}
			if (crashedOnFirstTry) {
				if (!active()) {
					if (cancellation.signal.aborted) this.requeueSurvivingConcurrentTasks(target);
					return;
				}
				retries += 1;
				this.host.tracker.markDead(target);
				// A retry is the second real delivery: during the first round's crash another foreground may well have finished/reassigned this ticket, so read once more.
				const beforeRetry = this.startRefusal(taskId, pending, START_STATES, { allowReportedDone: false });
				if (beforeRetry !== undefined) {
					const retryRefusal =
						beforeRetry.kind === "delivered"
							? "the task was reported done while the first round was crashing; the report is on the ledger"
							: beforeRetry.reason;
					this.host.onWarning(`Task ${taskId} was not re-run in this round: ${retryRefusal}`);
					// The crashed first round already activated its bucket; the abandoned retry must not leave it behind.
					this.dropActivatedUsage(taskId, pending);
					this.releaseQueueSlot(taskId, pending);
					this.notifyWaitersTaskEnded([{ taskId, target, assigner: pending.assigner }], {
						kind: "cancelled",
						reason: retryRefusal,
					});
					this.host.onChange();
					return;
				}
				outcome = await this.host.pool.runTask(
					target,
					prompt,
					this.host.config.taskTimeoutMs,
					cancellation.signal,
					this.host.config.maxTaskDurationMs,
					taskStreaming,
				);
			}
			if (outcome.status !== "failed") {
				this.host.memberSnapshots.set(target, nextSnapshot);
			}
		} catch (error) {
			outcome = { status: "failed", text: "", error: (error as Error).message };
		} finally {
			if (isolation.isolation && !this.host.stopped) {
				try {
					cleanupWarning = await this.host.releaseWorktree(target);
				} catch (error) {
					cleanupWarning = `The member directory could not be restored: ${(error as Error).message}. The isolated directory stays protected; accept it after the member leaves.`;
				}
			}
			if (pending.readOnly) {
				await this.host.pool.setMemberTaskReadOnly?.(target, false).catch(() => {});
			}
			if (appliedWriteScope || pending.writeScope?.length || this.host.assignedTasks.get(taskId)?.brief?.writeScope?.length) {
				await this.host.pool.setMemberWriteScope?.(target, undefined).catch(() => {});
			}
			this.host.worktrees.writers.delete(taskId);
			if (!isolation.isolation && !this.host.stopped && this.host.worktrees.isBound(target)) {
				// If the manager is demoted/transferred during the run, reconcile and release the old department worktree binding immediately after the task ends.
				const home = this.host.homeWorktreeOf(target);
				if (!home || this.host.worktrees.boundDirOf(target) !== home.path) {
					await this.host.reconcileHomeBinding(target).catch(() => {});
				}
			}
			releaseMainWriter?.();
			if (
				(cancellation.signal.aborted || pending.settledByFinish) &&
				!this.host.stopped &&
				!this.host.isPaused &&
				this.host.tracker.get(target)?.taskId === taskId
			) {
				this.host.tracker.finish(target, cancellation.signal.aborted && !pending.settledByFinish ? "cancelled" : undefined);
			}
		}
		if (active() && !pending.settledByFinish) {
			const wasLinkedReviewTask = Boolean(this.host.assignedTasks.get(taskId)?.reviewOf);
			this.settleTaskOutcome({
				taskId,
				pending,
				reportPath,
				startedAt,
				memberRole,
				memberDepartment,
				memberModel,
				beforeUsage,
				isolation,
				beforeMainTree,
				outcome,
				cleanupWarning,
				retries,
			});
			// Explorer runs per-task clean context: while the prompt cache is still hot right after finishing a task,
			// distill reusable project understanding (<= 5000 chars) and reset to a fresh root branch before the next queued task starts.
			// Only once the ticket really left the ledger (auto-closed): a failed round awaiting rework keeps its context, and a
			// paused team must not spend tokens on a turn that `pause` cannot interrupt.
			const wasAutoClosedMemberTask =
				(memberRole === "explorer" || wasLinkedReviewTask) &&
				!this.host.assignedTasks.has(taskId);
			if (
				wasAutoClosedMemberTask &&
				!this.host.stopped &&
				!this.host.closing &&
				!this.host.isPaused &&
				!cancellation.signal.aborted
			) {
				const tempRelease = await this.host
					.releaseTemporaryAfterTask(target, { actor: pending.assigner ?? "boss", triggeredByTaskId: taskId })
					.catch(() => ({ released: false as const }));
				if (!tempRelease.released && memberRole === "explorer") {
					await this.host.pool.resetExplorerContext?.(target, { maxChars: EXPLORER_SEED_MAX_CHARS }).catch(() => undefined);
				}
			}
		} else if (
			!pending.settledByFinish &&
			cancellation.signal.aborted &&
			// Only skip the backfill when "the same taskId has really been re-pended": that means a new round is already running,
			// and this round's report persistence is the new round's business. An empty pending (dropped by pause/stop-work) does not count as being superseded, and the backfill still happens.
			!(this.host.pending.get(taskId) !== undefined && this.host.pending.get(taskId) !== pending)
		) {
			// Submitted and the round was aborted (pause/cancel): `settleTaskOutcome` is skipped wholesale on `active()`, so the report is never persisted,
			// and on recovery `isTaskReportSettled` only looks at the file and treats it as an "unsettled interruption" to re-run entirely. Here only the persistence is backfilled, with no re-run.
			this.settleDeliveredReport({ taskId, pending, reportPath, startedAt, cleanupWarning });
		}
		if (this.host.stopped || this.host.closing) return;
		// A normal end and a cancellation share the same tail: a parallel ticket riding along (`insert` delivered only one "new task …" trigger message)
		// has no output of its own in that round — the main round's `outcome.text` is the main ticket's segment, and settling it directly would make
		// the two tickets' bodies byte-identical, so nobody could tell whose delivery it is. This is left uniformly to `requeueSurvivingConcurrentTasks`
		// to be scheduled as an independent round and settled normally by each round; its existing skip conditions `stoppingMembers`/`isPaused`/`settledByFinish`/
		// `reportedDone` are all the criteria needed here, so no second copy should be written in the tail.
		this.requeueSurvivingConcurrentTasks(target);
	}
}
