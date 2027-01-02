/**
 * Team-wide pause/resume lifecycle, cross-foreground `pause.json` persistence, and session lock coordination.
 *
 * `pause.json` is the single shared truth across foregrounds: memory only caches a snapshot of it, and every
 * persistence write runs under the synchronous `withStateLock` with compare-and-write replay protection against
 * `pause.json.resumed` tombstones.
 */

import { randomUUID } from "node:crypto";
import { existsSync, rmSync, statSync } from "node:fs";
import { withStateLock } from "../project/lock.js";
import { pauseStateFile, type OrdonPaths } from "../project/paths.js";
import type { RackPool } from "../rack/host.js";
import { writeJsonAtomic } from "../team/team.js";
import { formatMemberRef, type MemberUsage, type Team } from "../team/types.js";
import { sanitizeCellText } from "../tui/view/canvas.js";
import type { VizEvent } from "../tui/view/types.js";
import type { AcceptanceRunner } from "./acceptance-runner.js";
import type { BgTaskManager } from "./bg-tasks.js";
import { type BossFault, sanitizeBossFault } from "./boss-fault.js";
import type { FollowUpBatcher, QueuedFollowUp, SteerBatcher } from "./followup-batch.js";
import { redactCommandSecrets } from "./report.js";
import {
	messageFrom,
	type AssignedTaskRecord,
	type PauseResult,
	type PauseWorkOptions,
	type QueuedTask,
	type ReloadTask,
	type ReloadWaitState,
	type ResumeResult,
	type OrdonRuntimeOptions,
} from "./runtime-types.js";
import { readRegularFileSync } from "./safe-read-file.js";
import { NOTE_STOPPED, type StatusTracker } from "./status.js";
import { isTaskReportSettled, lockTaskSession, readTasks, type StoredTask } from "./task-journal.js";
import type { TaskStore } from "./task-store.js";
import type { TaskUsageTracker } from "./task-usage.js";
import type { WaitBarrierManager } from "./wait-barrier.js";
import type { WorktreeCoordinator } from "./worktree-coordinator.js";

/** Readable one-liner for a failed pause-file write (the lock's `ProjectBusyError` and filesystem errors already carry their own message). */
function pausePersistMessage(error: unknown): string {
	const text = error instanceof Error ? error.message.trim() : String(error).trim();
	return text.length > 0 ? text : "unknown error";
}

/** Lightweight metadata signature of a file (inode + mtime + size); `writeJsonAtomic` swaps in a new inode each time, so cross-process changes are seen instantly. */
export function fileStatKey(path: string): string {
	try {
		const stat = statSync(path);
		return `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
	} catch {
		return "missing";
	}
}

export type PausePersistResult = { ok: true; abandoned?: boolean } | { ok: false; error: string };

export interface PauseControllerHost {
	readonly paths: OrdonPaths;
	readonly options: Pick<OrdonRuntimeOptions, "sessionId" | "onChange" | "onWarning">;
	readonly team: Team;
	readonly pool: RackPool;
	readonly tracker: StatusTracker;
	readonly worktrees: WorktreeCoordinator;
	readonly waitBarriers: WaitBarrierManager;
	readonly followUpBatcher: FollowUpBatcher;
	readonly steerBatcher: SteerBatcher;
	readonly usageTracker: TaskUsageTracker;
	readonly bgTasks: BgTaskManager;
	readonly acceptanceRunner: AcceptanceRunner;
	readonly pending: Map<string, QueuedTask>;
	readonly assignedTasks: Map<string, AssignedTaskRecord>;
	readonly taskStore: TaskStore;
	readonly stopped: boolean;
	readonly closing: boolean;

	reload(): Team;
	codenameOf(name: string): string;
	usageOf(name: string): { usage: MemberUsage; cost: number };
	isCurrentTask(task: Pick<StoredTask, "target" | "generation">): boolean;
	assignedTasksOf(name: string): AssignedTaskRecord[];
	snapshotReloadTasks(): ReloadTask[];
	pausePendingTasks(taskIds: ReadonlySet<string>): Promise<void>[];
	resumeTasksCore(interrupted?: readonly ReloadTask[], waitState?: ReloadWaitState): number;
	ensureActiveUsageBuckets(member: string, generation: number, snapshot: { usage: MemberUsage; cost: number }): void;
	drainBossBarrierBuffer(): QueuedFollowUp[];
	restoreBossBuffer(items: readonly QueuedFollowUp[]): void;
	persistBossBarrierItems(items: QueuedFollowUp[]): void;
	handoverWaitBarrier(owner: string, department: string | undefined, options?: { silent?: boolean }): void;
	releaseWorktree(member: string): Promise<string | undefined>;
	syncMemberContext(name: string, reanchor?: boolean): Promise<void>;
	reconcileHomeBinding(name: string): Promise<string | undefined>;
	replayHandovers(): void;
	recoverPendingReceipts(): void;
	retryDeferredTemporaryReleases(): Promise<string[]>;
	emitViz(event: VizEvent): void;
}

export class PauseController {
	private readonly host: PauseControllerHost;

	/** Whether the team has paused work (pause saves the current state; resume only wakes the members that were working and re-anchors their status blocks, idle members stay idle). */
	paused = false;
	pausedAt: number | undefined;
	pausedReason: string | undefined;
	/** Whether boss itself was paused along with the team (so `/ordon resume` wakes boss too). */
	bossPaused = false;
	/** Latest foreground boss abnormal interruption (persisted in `pause.json` when auto-paused, cleared on resume or next boss turn). */
	bossFault: BossFault | undefined;
	pausedTasks: ReloadTask[] = [];
	pausedTalkMembers: string[] = [];
	/** Owner tag of each talk-only pause entry as loaded from or written to `pause.json`; a name absent here is the legacy untagged form. */
	private readonly pausedTalkOwners = new Map<string, string>();
	/**
	 * talk members whose wake-up failed and are waiting for the next `resume` to retry (name -> member generation at the moment of failure).
	 * A failure must not collapse into "stopped" semantics: the state stays interrupted with the paused wording, and only "this person has not been woken yet" is recorded.
	 * The generation must be the one at the moment of failure; it guards against leftovers of the old name after "same name allowed a new generation".
	 */
	readonly retryMembers = new Map<string, number>();
	/** Stat key of the shared `pause.json` last read, so `reload()` can notice another foreground's pause/resume without re-parsing on every call. */
	private pauseStatKey: string | undefined;
	/** Last failed attempt to write the shared pause file: the pause is then only in memory, so the next entry check retries the write via compare-and-write against the failure baseline instead of blindly resurrecting a pause another foreground already resumed. */
	private pausePersistFailure: string | undefined;
	/** Baseline snapshot of `(pause.json, pause.json.resumed)` captured when `persistPauseState()` failed; a retry only writes when both still match verbatim under the state lock. */
	private pausePersistBaseline: { pauseContent: string | undefined; tombstoneContent: string | undefined } | undefined;
	/** FIFO serial queue for pause/resume: only one may run at a time, later callers queue behind the previous one until it settles. */
	private lifecycle: Promise<void> = Promise.resolve();

	constructor(host: PauseControllerHost) {
		this.host = host;
	}

	get isPaused(): boolean {
		return this.paused;
	}

	get pauseReason(): string | undefined {
		return this.pausedReason;
	}

	get isBossPaused(): boolean {
		return this.bossPaused;
	}

	get currentBossFault(): BossFault | undefined {
		return this.bossFault;
	}

	/** Snapshot talk-only wake retry records (`name -> generation`) for the `/reload` handoff. */
	snapshotReloadRetryMembers(): Array<[string, number]> {
		return [...this.retryMembers.entries()];
	}

	/** Restore talk-only wake retry records after `/reload`, keeping only entries whose roster member still has the same generation. */
	restoreReloadRetryMembers(entries: readonly [string, number][] | undefined): void {
		if (!entries || entries.length === 0) return;
		for (const [name, generation] of entries) {
			const member = this.host.team.members[name];
			if (!member || (member.generation ?? 1) !== generation) continue;
			this.retryMembers.set(name, generation);
		}
	}

	/** Reset all in-memory pause state during shutdown (`stopScheduling`). */
	resetOnStop(): void {
		this.paused = false;
		this.pausedAt = undefined;
		this.pausedReason = undefined;
		this.bossPaused = false;
		this.bossFault = undefined;
		this.pausedTasks = [];
		this.pausedTalkMembers = [];
		this.pausedTalkOwners.clear();
		this.retryMembers.clear();
	}

	/** Clear pause snapshots after `/ordon stop all` while preserving the team-wide paused flag and persisting the update. */
	clearSnapshotsForStopAll(): PausePersistResult {
		this.pausedTasks = [];
		this.pausedTalkMembers = [];
		this.pausedTalkOwners.clear();
		this.retryMembers.clear();
		return this.persistPauseState();
	}

	/** Record or replace the current foreground boss abnormal interruption for UI display. */
	setBossFault(fault: BossFault | undefined): void {
		this.bossFault = fault ? sanitizeBossFault(fault) : undefined;
		this.host.options.onChange?.();
	}

	/** Clear the foreground boss interruption notice (e.g. when a new boss turn starts or resume finishes). */
	clearBossFault(): void {
		if (this.bossFault === undefined) return;
		this.bossFault = undefined;
		this.host.options.onChange?.();
	}

	/** Whether any member work, retry queue, foreign foreground task, or background command is currently active and needs pausing. */
	hasActiveWorkToPause(): boolean {
		if (this.host.closing || this.host.stopped) return false;
		this.host.reload();
		this.pruneRetryMembers();
		if (this.host.pending.size > 0 || this.retryMembers.size > 0 || this.host.bgTasks.runningCountAll() > 0) return true;
		if (this.carriedRetryTasks().length > 0) return true;
		const working = new Set<string>();
		for (const name of Object.keys(this.host.team.members)) {
			const state = this.host.tracker.get(name)?.state;
			if (state === "running" || state === "waiting" || state === "stuck") {
				working.add(name);
				if (!this.host.tracker.isForeignRun(name)) return true;
			}
		}
		return this.foreignRunningMembers(working).length > 0;
	}

	/**
	 * Let one pause/resume own the lifecycle queue: first take over the previous one's lock, wait for it to settle, run itself, and only then let later callers through.
	 *
	 * A queue instead of a "reject while busy" guard: `pause -> resume -> pause -> resume` flips the boolean `paused` back and forth
	 * (ABA), so returning early would drop a request; with queueing neither direction gets swallowed.
	 */
	private async withLifecycle<T>(run: () => Promise<T>): Promise<T> {
		const previous = this.lifecycle;
		let release: () => void = () => {};
		this.lifecycle = new Promise<void>((resolve) => {
			release = resolve;
		});
		await previous;
		try {
			return await run();
		} finally {
			release();
		}
	}

	/** Pause every working member (and optionally boss) while keeping tasks, ledger and worktree state; idle members stay idle. */
	async pauseWork(reason?: string, options?: PauseWorkOptions): Promise<PauseResult> {
		return this.withLifecycle(() => this.pauseWorkInner(reason, options));
	}

	private async pauseWorkInner(reason?: string, options?: PauseWorkOptions): Promise<PauseResult> {
		if (this.host.closing || this.host.stopped) {
			return {
				ok: false,
				pausedTasks: 0,
				pausedMembers: [],
				message: "ordon is shut down or shutting down; cannot pause.",
				messageZh: "ordon 已关闭或正在清理，无法暂停。",
			};
		}
		const pauseBoss = options?.pauseBoss === true;
		const incomingFault = options?.bossFault ? sanitizeBossFault(options.bossFault) : undefined;
		// The "already paused" answer must be checked against the file, not against memory: another foreground may have resumed meanwhile
		// (its resume removes `pause.json`), and answering "already paused" without writing anything would silently lose this pause request.
		this.reloadPauseState();
		// A pause recorded elsewhere does not excuse skipping our own in-flight work: the full flow below re-pauses it and merges both snapshots.
		const bgRunning = this.host.bgTasks.runningCountAll();
		const localWork =
			this.host.pending.size > 0 ||
			this.retryMembers.size > 0 ||
			bgRunning > 0 ||
			Object.keys(this.host.team.members).some((name) => {
				const status = this.host.tracker.get(name);
				const state = status?.state;
				return (state === "running" || state === "waiting" || state === "stuck") && !this.host.tracker.isForeignRun(name);
			});
		if (this.paused && !localWork) {
			let updatedMeta = false;
			if (pauseBoss && !this.bossPaused) {
				this.bossPaused = true;
				updatedMeta = true;
			}
			if (incomingFault) {
				this.bossFault = incomingFault;
				const trimmed = reason?.trim();
				if (trimmed) this.pausedReason = redactCommandSecrets(trimmed);
				updatedMeta = true;
			}
			if (updatedMeta && !this.host.stopped && !this.host.closing) {
				this.persistPauseState();
				this.host.options.onChange?.();
			}
			const members = this.pausedMemberNames();
			return {
				ok: true,
				pausedTasks: this.pausedTasks.length,
				pausedMembers: members,
				...(this.bossPaused ? { bossPaused: true } : {}),
				message: `The team is already paused (${members.length} working member(s) saved, ${this.pausedTasks.length} in-flight task(s); idle members stay idle). Call resume (or /ordon resume) to continue.`,
				messageZh: `团队已处于暂停状态（已保存 ${members.length} 名工作成员、${this.pausedTasks.length} 条在途任务；空闲成员保持 idle）。需要恢复时请调用 resume 或 /ordon resume。`,
			};
		}

		this.host.reload();
		const taskSnapshot = this.host.snapshotReloadTasks();
		const taskTargets = new Set<string>();
		const primaryTaskByMember = new Map<string, string>();
		const workingMembers = new Set<string>();
		// Generation snapshot: collected in the same loop as `workingMembers`, so "who should be paused" and "which generation gets paused" are the same set.
		// During the awaits below a member can be fired and re-hired under the same name, so afterwards we must not re-scan the roster to fill gaps (the set would drift).
		const workingGenerations = new Map<string, number>();

		for (const task of taskSnapshot) {
			if (!this.host.team.members[task.target]) continue;
			taskTargets.add(task.target);
			workingMembers.add(task.target);
			if (!workingGenerations.has(task.target)) workingGenerations.set(task.target, task.generation);
			if (!primaryTaskByMember.has(task.target)) primaryTaskByMember.set(task.target, task.taskId);
		}
		for (const name of Object.keys(this.host.team.members)) {
			const member = this.host.team.members[name];
			if (!member) continue;
			const state = this.host.tracker.get(name)?.state;
			if ((state === "running" || state === "waiting" || state === "stuck") && !this.host.tracker.isForeignRun(name)) {
				workingMembers.add(name);
				if (!workingGenerations.has(name)) workingGenerations.set(name, member.generation ?? 1);
			}
		}

		// The retry snapshot left over from a previous round must not be overwritten wholesale this round: `taskSnapshot` only holds what is currently in flight (`pending`),
		// while the tasks awaiting retry are precisely no longer in `pending` (their registration failed or pause emptied them). Compute it once: the merge below and the early return both use it.
		const carried = this.carriedRetryTasks();
		// Work that lives in *another* foreground: its ledger rows are `active`/`queued` while nothing in this process's `pending`/tracker owns them.
		// Since `pause` is a team-wide switch, this instance must still record the pause instead of answering "all members are idle"; the turns
		// themselves cannot be aborted from here, so they are named in the message and left to their owning foreground.
		const foreignRunning = this.foreignRunningMembers(workingMembers);
		// The early-return test must include "only leftover retry items remain": that means somebody still waits to be picked up by the next resume,
		// so we must not answer "nothing to pause" and discard the snapshot.
		// With only retry members (`retryMembers`) we also cannot return early: `hasPausedTasks()` is already true, and answering "nothing to pause" would
		// create a contradictory "isPaused=false yet something still waits to resume" state. Filter candidates by generation/roster first; old-generation leftovers do not count as "work to recover".
		this.pruneRetryMembers();
		if (
			!pauseBoss &&
			bgRunning === 0 &&
			taskSnapshot.length === 0 &&
			workingMembers.size === 0 &&
			carried.length === 0 &&
			this.retryMembers.size === 0 &&
			foreignRunning.length === 0
		) {
			return {
				ok: true,
				pausedTasks: 0,
				pausedMembers: [],
				message: "No member work is running or waiting; all members are idle, so there is nothing to pause.",
				messageZh: "当前没有运行中或等待中的成员工作，所有成员均为空闲（idle），无需暂停。",
			};
		}

		const talkOnlyMembers = [...workingMembers].filter((name) => !taskTargets.has(name));
		// The pause reason is user/model-supplied text that reaches pause.json and the injected state block, so M13 redaction applies before it is kept anywhere.
		const trimmedReason = reason?.trim();
		const cleanReason = trimmedReason ? redactCommandSecrets(trimmedReason) : undefined;
		if (!this.paused || this.pausedAt === undefined) {
			this.pausedAt = Date.now();
		}
		this.paused = true;
		this.pausedReason = cleanReason;
		if (pauseBoss) this.bossPaused = true;
		if (incomingFault) this.bossFault = incomingFault;
		this.host.acceptanceRunner.cancelAll();
		this.host.bgTasks.cancelAll("team paused");
		// The union only affects "which tasks to start on resume"; it does not feed `workingMembers`/`taskTargets` — leftover-snapshot members are not necessarily running,
		// so we must not call `pool.abort` for them. Deduplicate by taskId once; for the same id the current round's snapshot wins (it carries this round's latest started/assigner).
		// Skipping the merge simply loses tasks: `resumeWorkInner` next time only hands this list to `resumeTasks(ids)` when `savedTasks` is non-empty.
		const merged = new Map<string, ReloadTask>();
		for (const task of taskSnapshot) merged.set(task.taskId, task);
		for (const task of carried) if (!merged.has(task.taskId)) merged.set(task.taskId, task);
		// The summary reports "how many entries this pause saved", fixed before the await: if a member is fired meanwhile, `prunePausedMembers`
		// removes its entry from `pausedTasks`, and reading `pausedTasks.length` afterwards would under-report (the C10 re-hire scene).
		const savedCount = merged.size;
		this.pausedTasks = [...merged.values()];
		this.pausedTalkMembers = talkOnlyMembers;
		this.pausedTalkOwners.clear();
		if (this.host.options.sessionId) for (const name of talkOnlyMembers) this.pausedTalkOwners.set(name, this.host.options.sessionId);

		// Release active waitBarriers so barriers neither linger during the pause nor swallow buffered receipts:
		// - Boss-side barrier receipts are persisted synchronously to `boss-buffer.json` (kept in the in-memory replay queue and only cleared from disk after successful delivery), so a crash during the pause cannot lose them;
		// - member-side barriers and follow-ups enter the handover ledger silently in silent mode, and must never wake Boss or a pausing manager on pause or team switch.
		const releasedItems = this.host.drainBossBarrierBuffer();
		if (releasedItems.length > 0) {
			this.host.restoreBossBuffer(releasedItems);
			try {
				// On pause or team switch everything is persisted per owner: a new session of the same team does not deliver it, only the original session replays it.
				this.host.persistBossBarrierItems(releasedItems);
			} catch {
				// When persistence fails the entry still sits in the in-memory replayedBoss queue.
			}
		}
		for (const owner of Object.keys(this.host.team.members)) {
			if (owner === "boss") continue;
			if (this.host.waitBarriers.has(owner) || this.host.followUpBatcher.has(owner) || this.host.steerBatcher.has(owner)) {
				this.host.handoverWaitBarrier(owner, this.host.team.members[owner]?.department, { silent: true });
			}
		}
		// Before pausing, flush each working member's usage so far into the active apportionment bucket, persisted with pause.json so it survives /reload or a restart.
		for (const name of workingMembers) {
			const gen = workingGenerations.get(name) ?? this.host.team.members[name]?.generation ?? 1;
			this.host.usageTracker.syncMember(name, gen, this.host.usageOf(name));
		}
		this.persistPauseState();

		// Reported as part of the pause result: those turns keep running in their own foreground until it sees the shared pause.
		const foreignNote =
			foreignRunning.length > 0
				? ` ${foreignRunning.length} task(s) (${foreignRunning.join(", ")}) are running in another foreground; they cannot be aborted from here and keep running until that foreground notices the pause.`
				: "";
		const foreignNoteZh =
			foreignRunning.length > 0
				? ` ${foreignRunning.length} 项任务（${foreignRunning.join("、")}）正在另一个前台运行；本处无法中止，它们会继续运行直到该前台注意到暂停。`
				: "";

		const runningPromises = this.host.pausePendingTasks(new Set(taskSnapshot.map((t) => t.taskId)));
		const waitRunning = runningPromises.length > 0
			? new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, 10_000);
				timer.unref?.();
				void Promise.allSettled(runningPromises).finally(() => {
					clearTimeout(timer);
					resolve();
				});
			})
			: Promise.resolve();

		await Promise.allSettled([
			waitRunning,
			...talkOnlyMembers.map((name) => this.host.pool.abort(name)),
		]);
		await Promise.allSettled([...taskTargets].map((name) => this.host.pool.abort(name)));
		// The abort may produce a final trailing usage or trigger settleDeliveredReport for a submitted ticket; after this sync, refresh the pause.json snapshot.
		for (const name of workingMembers) {
			const gen = workingGenerations.get(name) ?? this.host.team.members[name]?.generation ?? 1;
			this.host.usageTracker.syncMember(name, gen, this.host.usageOf(name));
		}
		let persistFailure: string | undefined;
		if (this.paused && !this.host.stopped && !this.host.closing) {
			const persisted = this.persistPauseState();
			if (!persisted.ok) persistFailure = persisted.error;
		}
		await Promise.allSettled(
			[...workingMembers]
				.filter((name) => this.host.worktrees.isBound(name))
				.map((name) => this.host.releaseWorktree(name)),
		);

		// The roster must be re-read after the awaits above: the `this.host.reload()` at the top was placed before every await,
		// so a new generation persisted by fire + same-name re-hire during that window is invisible to it, and writing the pause state from the stale team would land on the new generation.
		this.host.reload();
		const pausedNow: string[] = [];
		for (const name of workingMembers) {
			const member = this.host.team.members[name];
			if (!member) continue;
			if (this.host.stopped || this.host.closing) continue;
			// A different generation is a different person: it does not inherit the previous generation's interrupted state (fire has already cleared the new generation's state normally).
			if ((member.generation ?? 1) !== workingGenerations.get(name)) continue;
			this.host.tracker.markPaused(name, primaryTaskByMember.get(name));
			pausedNow.push(name);
		}

		// The summary only reports names whose pause state was really written, otherwise it would say "2 paused" while the tracker holds one interrupted.
		const pausedList = pausedNow;
		// Same notify path as the other summaries: codenames may come from a hand-edited team.json, so both halves are sanitized.
		const whoNames = pausedList.map((name) =>
			formatMemberRef(sanitizeCellText(this.host.codenameOf(name)), sanitizeCellText(name)),
		);
		const whoText = whoNames.length > 0 ? ` (${whoNames.join(", ")})` : "";
		const whoTextZh = whoNames.length > 0 ? `（${whoNames.join("、")}）` : "";
		const reasonSuffix = cleanReason ? ` (reason: ${cleanReason})` : "";
		const reasonSuffixZh = cleanReason ? `（原因：${cleanReason}）` : "";
		// The count reports the merged full set (this round's in-flight plus last round's retry leftovers): all of them will be picked up on resume,
		// and reporting only `taskSnapshot.length` would hide "1 item still waiting for retry" from the summary.
		// With only retry members and nobody working, the summary must not say "everyone idle": work still waits for the next "continue" retry.
		const waiting = this.retryMembers.size;
		const summary = pausedList.length > 0
			? `Paused ${pausedList.length} working member(s)${whoText}; kept ${savedCount} in-flight task(s) and the current state${reasonSuffix}${waiting > 0 ? `, plus ${waiting} member(s) awaiting retry` : ""}; idle members stay idle. Call resume (or /ordon resume) to continue.`
			: pauseBoss && savedCount === 0 && waiting === 0
				? `Paused boss${bgRunning > 0 ? ` and cancelled ${bgRunning} background task(s)` : ""}${reasonSuffix}. Call resume (or /ordon resume) to continue.`
				: `Paused (nothing is running in this session${waiting > 0 ? `; ${waiting} member(s) will retry on the next "continue"` : ""}); kept ${savedCount} in-flight task(s)${reasonSuffix}. Call resume (or /ordon resume) to continue.`;
		// The Chinese counterpart is built alongside the English `message` (which stays the only model-facing text): the zh CLI echo shows it verbatim.
		const summaryZh = pausedList.length > 0
			? `已暂停 ${pausedList.length} 名工作成员${whoTextZh}，保留 ${savedCount} 条在途任务与当前状态${reasonSuffixZh}${waiting > 0 ? `，另有 ${waiting} 名成员待重试` : ""}；空闲成员保持 idle。恢复时请调用 resume 或 /ordon resume。`
			: pauseBoss && savedCount === 0 && waiting === 0
				? `已暂停 boss${bgRunning > 0 ? `并取消 ${bgRunning} 个后台任务` : ""}${reasonSuffixZh}。恢复时请调用 resume 或 /ordon resume。`
				: `已暂停（本会话当前没有正在运行的工作${waiting > 0 ? `，另有 ${waiting} 名成员将在下次「继续」时重试` : ""}），保留 ${savedCount} 条在途任务${reasonSuffixZh}。恢复时请调用 resume 或 /ordon resume。`;
		// A pause that never reached the disk is still in effect for this session, but it dies with it: say so instead of reporting a clean pause.
		const persistNote = persistFailure
			? ` Warning: the pause state could not be written to disk (${persistFailure}); it only applies to this session and can be lost on restart.`
			: "";
		const persistNoteZh = persistFailure
			? ` 警告：暂停状态写入磁盘失败（${persistFailure}）；它只在本次会话内生效，重启后可能丢失。`
			: "";
		const finalSummary = `${summary}${foreignNote}${persistNote}`;
		const finalSummaryZh = `${summaryZh}${foreignNoteZh}${persistNoteZh}`;
		this.host.emitViz({
			kind: "message",
			from: "system",
			to: "boss",
			messageKind: "system",
			summary: finalSummary,
		});
		this.host.options.onChange?.();
		return {
			ok: true,
			pausedTasks: savedCount,
			pausedMembers: pausedList,
			...(this.bossPaused ? { bossPaused: true } : {}),
			message: finalSummary,
			messageZh: finalSummaryZh,
		};
	}

	/**
	 * Members whose ledger row is `active`/`queued` while nothing in this process owns them: their turn runs in another foreground.
	 *
	 * The local `pending` snapshot and the tracker both reflect only this process (a stale local `idle` is exactly the false "all members are idle"
	 * pause used to answer), so the ledger is the one cross-process evidence of running work. An unreadable ledger or a generation mismatch proves
	 * nothing and counts as idle.
	 */
	private foreignRunningMembers(locallyWorking: ReadonlySet<string>): string[] {
		const names: string[] = [];
		for (const name of Object.keys(this.host.team.members)) {
			if (locallyWorking.has(name) || !this.host.tracker.isForeignRun(name)) continue;
			const state = this.host.tracker.get(name)?.state;
			if (state === "running" || state === "waiting" || state === "stuck") names.push(name);
		}
		if (this.host.taskStore.readFault !== undefined) return names;
		const locallyPaused = new Set(this.pausedTasks.map((task) => task.taskId));
		for (const rec of this.host.assignedTasks.values()) {
			if (rec.state !== "active" && rec.state !== "queued") continue;
			// A task this foreground already paused/aborted, or a run whose session id is ours, is local even when the tracker row has
			// already gone idle: it must not be reported back as another foreground's in-flight work.
			if (locallyPaused.has(rec.taskId) || (this.host.options.sessionId !== undefined && rec.run?.sessionId === this.host.options.sessionId)) continue;
			const member = this.host.team.members[rec.target];
			if (!member || locallyWorking.has(rec.target) || names.includes(rec.target)) continue;
			if (rec.generation !== undefined && rec.generation !== (member.generation ?? 1)) continue;
			names.push(rec.target);
		}
		return names;
	}

	/** Resume paused work: only wake the members that were working before the pause (clear their old status block and inject the latest `[ORDON ACTIVE]` block); idle members stay idle. */
	async resumeWork(): Promise<ResumeResult> {
		return this.withLifecycle(() => this.resumeWorkInner());
	}

	private async resumeWorkInner(): Promise<ResumeResult> {
		if (this.host.closing || this.host.stopped) {
			return {
				ok: false,
				resumedTasks: 0,
				resumedMembers: [],
				message: "ordon is shut down or shutting down; cannot resume.",
				messageZh: "ordon 已关闭或正在清理，无法恢复。",
			};
		}

		this.host.reload();
		const wasBossPaused = this.bossPaused;
		const hadBossFault = this.bossFault !== undefined;
		const savedTasks = [...this.pausedTasks];
		const savedTalkMembers = [...this.pausedTalkMembers];
		// Owner tags are part of the cross-foreground identity; keep them for entries that must be folded back into a re-pause.
		const savedTalkOwners = new Map(this.pausedTalkOwners);
		const retryNames = [...this.retryMembers.keys()];
		const diskTasks = this.resumableDiskTasks();

		if (
			!this.paused &&
			!wasBossPaused &&
			!hadBossFault &&
			savedTasks.length === 0 &&
			savedTalkMembers.length === 0 &&
			retryNames.length === 0 &&
			diskTasks.length === 0
		) {
			const resetIdle = this.clearIdleInterruptedMembers();
			if (resetIdle > 0) this.host.options.onChange?.();
			await this.host.retryDeferredTemporaryReleases();
			return {
				ok: true,
				resumedTasks: 0,
				resumedMembers: [],
				message:
					resetIdle > 0
						? `Nothing paused needs resuming; reset ${resetIdle} leftover interrupted member(s) with no in-flight task back to idle.`
						: "Nothing paused needs resuming.",
				messageZh:
					resetIdle > 0
						? `当前没有已暂停的工作需要恢复；已将 ${resetIdle} 名无在途工单的遗留中断成员复位为 idle。`
						: "当前没有已暂停的工作需要恢复。",
			};
		}

		// A resume clears the team-wide switch for every foreground: the whole file goes, not only our own entries. It must succeed **before**
		// anything is resumed: returning ok while the file is still on disk would leave the next foreground paused over work this session already
		// woke up. Nothing is cleared in memory until the deletion is confirmed.
		const cleared = this.persistPauseState(true);
		if (!cleared.ok) {
			return {
				ok: false,
				resumedTasks: 0,
				resumedMembers: [],
				message: `Could not resume: the shared pause file could not be removed (${cleared.error}); the team stays paused and nothing was resumed.`,
				messageZh: `无法恢复：共享暂停文件删除失败（${cleared.error}）；团队保持暂停，未恢复任何工作。`,
			};
		}
		const pauseStartedAt = this.pausedAt;
		this.paused = false;
		this.pausedAt = undefined;
		this.pausedReason = undefined;
		this.bossPaused = false;
		this.bossFault = undefined;
		this.pausedTasks = [];
		this.pausedTalkMembers = [];
		this.pausedTalkOwners.clear();

		const resumedNow = Date.now();
		if (pauseStartedAt !== undefined && resumedNow > pauseStartedAt) {
			try {
				this.host.taskStore.mutate((tasks, markDirty) => {
					let changed = false;
					for (const rec of tasks.values()) {
						if (rec.state !== "active" && rec.state !== "queued") continue;
						const anchor = rec.roundStartedAt ?? rec.startedAt ?? rec.run?.started?.at ?? rec.createdAt;
						const overlapMs = Math.max(0, resumedNow - Math.max(anchor, pauseStartedAt));
						if (overlapMs > 0) {
							rec.pausedDurationMs = (rec.pausedDurationMs ?? 0) + overlapMs;
							changed = true;
						}
					}
					if (changed) markDirty();
				});
			} catch {
				// Best-effort pause duration credit; never block resume.
			}
		}

		const sessionId = this.host.options.sessionId;
		// Session ownership: `pause.json` is shared by every foreground, so its snapshot may list tasks whose ledger row belongs to another
		// foreground session. Those must be neither resumed nor counted as retry failures here: only their owning foreground can wake them.
		const ownerSessionById = new Map<string, string>();
		if (sessionId) {
			for (const [taskId, rec] of this.host.assignedTasks) {
				const owner = rec.run?.sessionId;
				if (owner) ownerSessionById.set(taskId, owner);
			}
		}
		const ownedByThisSession = (task: ReloadTask): boolean => !sessionId || ownerSessionById.get(task.taskId) === sessionId;
		const foreignToThisSession = (task: ReloadTask): boolean => {
			if (!sessionId) return false;
			const owner = ownerSessionById.get(task.taskId);
			return owner !== undefined && owner !== sessionId;
		};
		const ownSavedTasks = savedTasks.filter(ownedByThisSession);
		const beforePending = new Set(this.host.pending.keys());
		// The recovery layer already filters its pending set by `sessionId`, so passing the shared snapshot only wakes this session's own tasks
		// (and keeps the foreign ids visible to the orphaned-claim cleanup). This session's crashed on-disk tasks must ride along: a shared
		// snapshot written by another foreground may list none of ours, and filtering by its ids alone would skip them for this round.
		let recoveryTasks: ReloadTask[] | undefined;
		if (savedTasks.length > 0) {
			const byId = new Map<string, ReloadTask>();
			for (const task of [...savedTasks, ...diskTasks]) if (!byId.has(task.taskId)) byId.set(task.taskId, task);
			recoveryTasks = [...byId.values()];
		}
		const resumedTasks = this.host.resumeTasksCore(recoveryTasks);
		const resumedMemberSet = new Set<string>();
		for (const [taskId, task] of this.host.pending) {
			if (!beforePending.has(taskId)) resumedMemberSet.add(task.target);
		}
		// `resumeTasks` only returns a count: tasks that never got a turn must be counted here, and failures written back into the pause snapshot for the next `resume`.
		// The test must match the ledger precisely by taskId: using "this member still has an active task" would implicate another running task of the same member,
		// and would also treat a `queued` failure as already resumed and drop it.
		// The in-memory fallback is only needed without a sessionId: with a sessionId, `resumeOne`'s failure branch has already left the snapshot in tasks.json,
		// and writing another copy back would make the next `resumeWork` resume the same task twice.
		// `attempted` is the set of tasks this round actually attempted to resume: this session's snapshot entries plus its crashed on-disk
		// tasks (the on-disk fallback when the snapshot holds none of ours). Another foreground session's tasks are left untouched for that session.
		const attemptedById = new Map<string, ReloadTask>();
		for (const task of [...ownSavedTasks, ...diskTasks]) if (!attemptedById.has(task.taskId)) attemptedById.set(task.taskId, task);
		const attempted = [...attemptedById.values()];
		const retryTasks = attempted.filter((task) => !this.host.pending.has(task.taskId) && this.host.isCurrentTask(task) && this.ledgerLive(task));
		// Tasks still live in the ledger but owned by another foreground session: report them by true ownership instead of as our retry failures.
		const foreignTasks = savedTasks.filter(
			(task) => foreignToThisSession(task) && !this.host.pending.has(task.taskId) && this.host.isCurrentTask(task) && this.ledgerLive(task),
		);
		// With a sessionId, `resumeOne`'s failure branch has already left the snapshot in tasks.json; writing it back into memory would make the next `resumeWork`
		// resume the same task twice.
		if (!sessionId && retryTasks.length > 0) this.pausedTasks = retryTasks;

		const wakePrompt = messageFrom("ordon", "Work resumed; continue what was in progress before the pause (see the latest [ORDON ACTIVE] block below for current state).");
		// The generation is fixed the moment the list is obtained: earlier members in the loop need to await their wake-up, and later members may have been fired and re-hired
		// meanwhile, so reading the generation "live" at that point would target the new generation instead.
		const savedGenerations = new Map<string, number>();
		for (const name of new Set([...savedTalkMembers, ...retryNames])) {
			const member = this.host.team.members[name];
			if (member) savedGenerations.set(name, member.generation ?? 1);
		}
		const wakeNames = [...savedGenerations.keys()];
		let rePaused = false;
		let rePausedCount = 0;
		for (let index = 0; index < wakeNames.length; index += 1) {
			const name = wakeNames[index]!;
			if (!this.host.team.members[name] || resumedMemberSet.has(name)) {
				this.retryMembers.delete(name);
				continue;
			}
			if ((this.host.team.members[name].generation ?? 1) !== savedGenerations.get(name)) {
				// Already re-hired: this wake-up request does not belong to the new generation; it neither succeeds nor stays for retry.
				this.retryMembers.delete(name);
				continue;
			}
			// Leftovers of the old generation's name are pruned in place (same rule as `pruneRetryMembers`).
			if (this.retryMembers.has(name) && this.retryMembers.get(name) !== (this.host.team.members[name].generation ?? 1)) {
				this.retryMembers.delete(name);
				continue;
			}
			if (!this.retryMembers.has(name) && this.host.tracker.get(name)?.state === "idle") {
				// Cached local idle is not proof the talk ended: another foreground may have started a run (and even paused it)
				// while this process never observed it. Only a persisted idle/missing status for this generation may skip the wake.
				const member = this.host.team.members[name];
				const persisted = member
					? this.host.tracker.persistedStatus(name, member.generation ?? savedGenerations.get(name) ?? 1, member.sessionFile)
					: undefined;
				if (!persisted || persisted.state === "idle") {
					this.retryMembers.delete(name);
					continue;
				}
			}
			// `begin` is placed after the state-sync await and before the real wake-up: state collection needs the entry to exist, and the only await before it
			// is the re-hire window (`fire` + same-name re-hire, C10-b path A) — past that gate, the running state written belongs to the current generation.
			try {
				await this.host.syncMemberContext(name, true);
				// The wake-up request is only valid for the generation captured when the list was obtained: if a re-hire (fire + same-name re-hire) happened during the previous await, the whole request is void.
				// The contract of the re-hire branch is only "leave no trace": `fire`'s `drop()` has already removed the entry, so nothing writes a final state here, nothing fills in idle on its behalf
				// (visibility belongs to the join flow's `markAlive`/`hydrateMember`), and above all `begin` must not write a fake running state.
				const gen = savedGenerations.get(name) ?? 1;
				// The roster may have changed during the previous await, so it must be re-read before comparing generations; only the same generation is the target of this wake-up.
				// "Off the roster" must be checked separately: when the member is missing, `undefined ?? 1` compares equal to the old generation 1 and would write an interrupted
				// entry for someone who is not on the roster. The re-read itself can throw (disk read failure); catch it and keep deciding with the current snapshot.
				try {
					this.host.reload();
				} catch {
					// A failed re-read does not change the decision: without a fresh snapshot we keep the current one.
				}
				const fresh = this.host.team.members[name];
				if (!fresh || (fresh.generation ?? 1) !== gen) {
					this.retryMembers.delete(name);
					continue;
				}
				await this.host.reconcileHomeBinding(name);
				// Another foreground may pause the team while either await above is in flight. Re-read the shared pause snapshot
				// for the same generation before waking: a wake racing that pause would start work under a paused team and leave
				// the new snapshot's entries out of sync. Keep this member and every not-yet-woken name in the new snapshot instead.
				this.host.reload();
				const current = this.host.team.members[name];
				if (!current || (current.generation ?? 1) !== gen) {
					this.retryMembers.delete(name);
					continue;
				}
				if (this.paused) {
					const unwoken: { name: string; by?: string }[] = [];
					for (let rest = index; rest < wakeNames.length; rest += 1) {
						const pendingName = wakeNames[rest]!;
						const pendingMember = this.host.team.members[pendingName];
						if (!pendingMember || (pendingMember.generation ?? 1) !== savedGenerations.get(pendingName)) continue;
						const owner = savedTalkOwners.get(pendingName) ?? (savedTalkMembers.includes(pendingName) ? undefined : sessionId);
						unwoken.push(owner !== undefined ? { name: pendingName, by: owner } : { name: pendingName });
					}
					this.mergeUnwokenTalkMembers(unwoken);
					for (const entry of unwoken) {
						if (!this.pausedTalkMembers.includes(entry.name)) this.pausedTalkMembers.push(entry.name);
						if (entry.by !== undefined) this.pausedTalkOwners.set(entry.name, entry.by);
						else this.pausedTalkOwners.delete(entry.name);
						this.retryMembers.delete(entry.name);
					}
					rePaused = true;
					rePausedCount = unwoken.length;
					break;
				}
				this.host.ensureActiveUsageBuckets(name, gen, this.host.usageOf(name));
				this.host.tracker.begin(name, undefined, { resuming: true });
				await this.host.pool.insert(name, wakePrompt);
				// The wake-up itself may also land in a re-hire window: a successful return from the old `insert` does not mean the current generation was woken.
				// Without a fresh snapshot we keep the current one; the check must still run (same reason as the catch block above).
				try {
					this.host.reload();
				} catch {
					// Keep using the current snapshot.
				}
				const after = this.host.team.members[name];
				if (!after || (after.generation ?? 1) !== gen) {
					// This wake-up went to an old generation that no longer exists: it counts neither as "resumed" nor as a record for retry.
					this.retryMembers.delete(name);
					continue;
				}
				resumedMemberSet.add(name);
				this.retryMembers.delete(name);
			} catch (error) {
				// A failure only leaves a retry record: `finish(name, ...)` would write "stopped/last task failed" semantics, so the retry chance must not be swallowed here.
				// The generation is the one at the moment of failure (`savedGenerations` is already fixed); never use a live read of the new generation in place of the original one.
				const gen = savedGenerations.get(name) ?? 1;
				// The re-read only compares generations: one more throw here would escape the whole `for` loop, leaving `retryMembers`/`markPaused`/
				// the warning section all unexecuted — exactly reproducing the "new generation stained interrupted and pinned forever" bug this change fixes.
				try {
					this.host.reload();
				} catch {
					// Caught: the check must always run.
				}
				const current = this.host.team.members[name];
				// Re-hired or off the roster: this retry record belongs to an old generation that no longer exists; writing it would stain the current generation
				// under the same name (`markPaused` writes entries by name) as "paused", and the next resume would wipe it as stale again.
				// Likewise nothing fills in idle and no warning is raised: a re-hire is not the boss's problem, and a "resume failed" notice would be pure noise.
				if (!current || (current.generation ?? 1) !== gen) {
					this.retryMembers.delete(name);
					continue;
				}
				this.retryMembers.set(name, gen);
				this.host.tracker.markPaused(name);
				this.host.options.onWarning?.(`Restoring member ${name} failed; kept for retry: ${(error as Error).message}`);
			}
		}

		// Another foreground may pause the team while the last wake-up's `pool.insert` is in flight (the in-loop check runs only
		// before that await), or while every remaining iteration takes an early continue. Re-read the shared pause state once
		// more before wrap-up: never run wrap-up under a paused team, and fold every unwoken member into the new snapshot.
		if (!rePaused) {
			try {
				this.host.reload();
			} catch {
				// A failed re-read keeps the current snapshot.
			}
			if (this.paused) {
				const unwoken: { name: string; by?: string }[] = [];
				for (const pendingName of wakeNames) {
					if (resumedMemberSet.has(pendingName)) continue;
					const pendingMember = this.host.team.members[pendingName];
					if (!pendingMember || (pendingMember.generation ?? 1) !== savedGenerations.get(pendingName)) continue;
					const owner = savedTalkOwners.get(pendingName) ?? (savedTalkMembers.includes(pendingName) ? undefined : sessionId);
					unwoken.push(owner !== undefined ? { name: pendingName, by: owner } : { name: pendingName });
				}
				this.mergeUnwokenTalkMembers(unwoken);
				for (const entry of unwoken) {
					if (!this.pausedTalkMembers.includes(entry.name)) this.pausedTalkMembers.push(entry.name);
					if (entry.by !== undefined) this.pausedTalkOwners.set(entry.name, entry.by);
					else this.pausedTalkOwners.delete(entry.name);
					this.retryMembers.delete(entry.name);
				}
				rePaused = true;
				rePausedCount = unwoken.length;
			}
		}

		// A concurrent re-pause keeps wrap-up skipped: clearing interrupted states, replaying handovers/receipts or retrying temporary releases would wake, notify or advance work under a paused team; the next resume performs them once the pause is lifted.
		if (rePaused) {
			const resumedMembers = [...resumedMemberSet];
			const whoNames = resumedMembers.map((name) =>
				formatMemberRef(sanitizeCellText(this.host.codenameOf(name)), sanitizeCellText(name)),
			);
			const who = whoNames.join(", ");
			const message = resumedMembers.length > 0
				? `Work resumed partially: woke ${resumedMembers.length} member(s) (${who}), then another foreground paused the team again; kept ${rePausedCount} unwoken member(s) in the new pause snapshot.`
				: `Could not finish resuming: another foreground paused the team again; kept ${rePausedCount} unwoken member(s) in the new pause snapshot.`;
			const messageZh = resumedMembers.length > 0
				? `已部分恢复工作：唤醒了 ${resumedMembers.length} 名成员（${whoNames.join("、")}），但另一个前台随后再次暂停了团队；已将 ${rePausedCount} 名尚未唤醒的成员保留在新的暂停快照中。`
				: `无法完成恢复：另一个前台再次暂停了团队；已将 ${rePausedCount} 名尚未唤醒的成员保留在新的暂停快照中。`;
			this.host.emitViz({
				kind: "message",
				from: "system",
				to: "boss",
				messageKind: "system",
				summary: message,
			});
			this.host.options.onChange?.();
			return {
				ok: true,
				resumedTasks,
				resumedMembers,
				...(wasBossPaused || hadBossFault ? { bossResumed: true } : {}),
				message,
				messageZh,
			};
		}

		// Resume wrap-up: any idle member currently `interrupted` (whether from a pause snapshot or from an unreconciled crash restart) with no in-flight tickets,
		// no pending entry and not on the wake-up retry list is reset to `idle` with the interrupted wording cleared, so it cannot conflict with "idle members stay idle".
		// `pending_review` means "submitted, awaiting review" and does not count as in flight — the member holds no work, so the interrupted state must not linger.
		this.clearIdleInterruptedMembers(resumedMemberSet);

		// `resumeTasks` replays the handover ledger only when it really resumed tasks; a zero-task resume (tasks closed while paused, only talk)
		// does not, so a paused manager returning to idle leaves the backlogged handovers undelivered. Replay here once on a successful wrap-up.
		// The test must be `resumedTasks === 0`: a non-empty `resumedMemberSet` does not prove the ledger was delivered (a woken member is not a manager).
		if (resumedTasks === 0) {
			this.host.replayHandovers();
			this.host.recoverPendingReceipts();
		}

		// Retry deferred temporary releases only after paused tasks/members above have been restored, so the retry cannot release a member that still owns resumed work.
		await this.host.retryDeferredTemporaryReleases();

		const resumedMembers = [...resumedMemberSet];
		const whoNames = resumedMembers.map((name) => `${sanitizeCellText(this.host.codenameOf(name))}(${sanitizeCellText(name)})`);
		const who = whoNames.join(", ");
		const whoZh = whoNames.join("、");
		const pendingRetry = [...this.retryMembers.keys()];
		// The retry task count uses the set actually attempted this round (not `pausedTasks.length`, which is always 0 with a sessionId).
		const retryTaskCount = retryTasks.length;
		// When A resumed and B still awaits retry both must be reported: reporting only the member count would hide "some tasks never started" from the summary.
		const retryNote = [
			pendingRetry.length > 0 ? `${pendingRetry.length} member(s) failed to wake` : "",
			retryTaskCount > 0 ? `${retryTaskCount} in-flight task(s) awaiting retry` : "",
		].filter((part) => part.length > 0).join(", ");
		const retryNoteZh = [
			pendingRetry.length > 0 ? `${pendingRetry.length} 名成员唤醒失败` : "",
			retryTaskCount > 0 ? `${retryTaskCount} 条在途任务待重试` : "",
		].filter((part) => part.length > 0).join("、");
		const retrySuffix = retryNote.length > 0 ? `; plus ${retryNote}` : "";
		const retrySuffixZh = retryNoteZh.length > 0 ? `；另有 ${retryNoteZh}` : "";
		const foreignTaskCount = foreignTasks.length;
		const foreignNote =
			foreignTaskCount > 0
				? `${foreignTaskCount} in-flight task(s) belong to another foreground session and remain resumable there`
				: "";
		const foreignNoteZh =
			foreignTaskCount > 0 ? `${foreignTaskCount} 条在途任务属于另一个前台会话，仍可在该前台恢复` : "";
		const foreignSuffix = foreignNote.length > 0 ? `; ${foreignNote}` : "";
		const foreignSuffixZh = foreignNoteZh.length > 0 ? `；${foreignNoteZh}` : "";
		const message = resumedMembers.length > 0
			? `Work resumed: re-injected the latest state block to wake ${resumedMembers.length} previously working member(s) (${who})${resumedTasks > 0 ? `, resumed ${resumedTasks} in-flight task(s)` : ""}${retrySuffix}${foreignSuffix}; idle members stay idle.`
			: pendingRetry.length > 0 || retryTaskCount > 0
				? `Left the paused state, but ${pendingRetry.length} member(s) still failed to wake and ${retryTaskCount} in-flight task(s) are still awaiting retry; run resume again once fixed${foreignSuffix}.`
				: foreignTaskCount > 0
					? `Left the paused state; ${foreignNote}; nothing left to wake in this session; idle members stay idle.`
					: wasBossPaused || hadBossFault
						? "Work resumed (boss resumed); idle members stay idle."
						: "Left the paused state (the paused members or tasks have ended/been removed); nothing left to wake; idle members stay idle.";
		// The Chinese counterpart is built alongside the English `message` (which stays the only model-facing text): the zh CLI echo shows it verbatim.
		const messageZh = resumedMembers.length > 0
			? `已恢复工作：重新注入最新状态块唤醒 ${resumedMembers.length} 名原工作成员（${whoZh}）${resumedTasks > 0 ? `，续跑 ${resumedTasks} 条在途任务` : ""}${retrySuffixZh}${foreignSuffixZh}；空闲成员保持 idle。`
			: pendingRetry.length > 0 || retryTaskCount > 0
				? `已退出暂停，但仍有 ${pendingRetry.length} 名成员唤醒失败、${retryTaskCount} 条在途任务待重试；修好后请再次执行 resume${foreignSuffixZh}。`
				: foreignTaskCount > 0
					? `已退出暂停状态；${foreignNoteZh}；本会话没有可唤醒的工作；空闲成员保持 idle。`
					: wasBossPaused || hadBossFault
						? "已恢复工作（boss 已恢复）；空闲成员保持 idle。"
						: "已退出暂停状态（暂停前的成员或任务已结束/移除），当前无待唤醒成员；空闲成员保持 idle。";

		this.host.emitViz({
			kind: "message",
			from: "system",
			to: "boss",
			messageKind: "system",
			summary: message,
		});
		this.host.options.onChange?.();
		return {
			ok: true,
			resumedTasks,
			resumedMembers,
			...(wasBossPaused || hadBossFault ? { bossResumed: true } : {}),
			message,
			messageZh,
		};
	}

	pausedMemberNames(): string[] {
		const names = new Set<string>();
		for (const task of this.pausedTasks) {
			if (this.host.team.members[task.target]) names.add(task.target);
		}
		for (const name of this.pausedTalkMembers) {
			if (this.host.team.members[name]) names.add(name);
		}
		for (const name of this.retryMembers.keys()) {
			if (this.host.team.members[name]) names.add(name);
		}
		return [...names];
	}

	prunePausedMembers(names: ReadonlySet<string>): void {
		this.prunePausedIdentities([...names].map((name) => ({ name })));
	}

	/**
	 * Drop paused entries by "`name` + generation": only the one in `identities`, and only the copy whose generation matches.
	 *
	 * Why generations matter: after a same-name re-hire it is another person, and the new generation's retry record does not belong to the old generation being dropped
	 * (`pausedTasks` carries its own `generation`, and the value of `retryMembers` is the generation). `pausedTalkMembers` is a single global pause list, one pause has
	 * only one copy, so dropping by name is enough. When `generation` is omitted the name-level rule applies.
	 */
	prunePausedIdentities(identities: readonly { name: string; generation?: number }[]): void {
		if (identities.length === 0) return;
		const exact = new Map(identities.map((identity) => [identity.name, identity.generation]));
		const hit = (name: string, generation: number | undefined): boolean => {
			if (!exact.has(name)) return false;
			const wanted = exact.get(name);
			return wanted === undefined || wanted === (generation ?? 1);
		};
		this.pausedTasks = this.pausedTasks.filter((task) => !hit(task.target, task.generation));
		this.pausedTalkMembers = this.pausedTalkMembers.filter((name) => !exact.has(name));
		for (const name of [...this.pausedTalkOwners.keys()]) if (!this.pausedTalkMembers.includes(name)) this.pausedTalkOwners.delete(name);
		for (const name of exact.keys()) {
			if (hit(name, this.retryMembers.get(name))) this.retryMembers.delete(name);
		}
		if (this.paused || existsSync(pauseStateFile(this.host.paths))) {
			this.persistPauseState();
		}
	}

	/**
	 * Drop retry records of members who left the roster or were re-hired: they belong to "the old generation's person" and must not count as "work to recover".
	 * `pauseWorkInner`'s early-return test and `resumeWorkInner`'s wake-up loop share this single rule.
	 */
	pruneRetryMembers(): void {
		for (const [name, generation] of this.retryMembers) {
			const member = this.host.team.members[name];
			if (!member || (member.generation ?? 1) !== generation) this.retryMembers.delete(name);
		}
	}

	/**
	 * Member identities in this pause/retry snapshot, **with the generation at the moment of the pause**: leftovers of an old generation do not count as "this person was paused".
	 */
	pausedSnapshotIdentities(): Map<string, number> {
		const found = new Map<string, number>();
		const add = (name: string, generation: number | undefined) => {
			const member = this.host.team.members[name];
			if (!member) return;
			const current = member.generation ?? 1;
			// The snapshot carries "the generation at the pause moment": anyone whose generation does not match the queue/ledger record is not part of this snapshot.
			if ((generation ?? 1) !== current) return;
			found.set(name, current);
		};
		for (const task of this.pausedTasks) add(task.target, task.generation);
		for (const name of this.pausedTalkMembers) add(name, this.host.team.members[name]?.generation);
		for (const [name, generation] of this.retryMembers) add(name, generation);
		return found;
	}

	/**
	 * Members whose work was just stopped by stop: reset the interrupted written by `markPaused` to idle + "stopped" only when they are
	 * **really in this pause snapshot** and have no recoverable in-flight work left.
	 */
	settlePausedAfterStop(candidates: ReadonlyMap<string, number>): Set<string> {
		const settled = new Set<string>();
		if (candidates.size === 0) return settled;
		let generations = new Map<string, number>();
		try {
			generations = new Map(readTasks(this.host.paths).map((task) => [task.taskId, task.generation]));
		} catch (error) {
			this.host.options.onWarning?.(`Task ledger unreadable; settling stop without the ledger generation gate: ${(error as Error).message}`);
		}
		for (const [name, snapshotGeneration] of candidates) {
			if (this.host.stopped || this.host.closing) continue;
			const member = this.host.team.members[name];
			if (!member) continue;
			const generation = member.generation ?? 1;
			if (generation !== snapshotGeneration) continue;
			if (this.host.tracker.get(name)?.state !== "interrupted") continue;
			if ([...this.host.pending.values()].some((task) => task.target === name && (task.generation ?? 1) === generation)) continue;
			if (this.host.assignedTasksOf(name).some((rec) => {
				if (rec.state !== "active" && rec.state !== "queued") return false;
				const recorded = rec.generation ?? generations.get(rec.taskId);
				return recorded === undefined ? true : recorded === generation;
			})) continue;
			this.host.tracker.finish(name, NOTE_STOPPED, true);
			settled.add(name);
		}
		return settled;
	}

	/**
	 * Leftover pause snapshots that are still valid and worth picking up by the next `resume`: the member still exists, the generation is still current, the ledger is not settled.
	 */
	private carriedRetryTasks(): ReloadTask[] {
		const valid = (task: ReloadTask) =>
			Boolean(this.host.team.members[task.target]) && this.host.isCurrentTask(task) && this.ledgerLive(task);
		const merged = new Map<string, ReloadTask>();
		for (const task of this.pausedTasks) if (valid(task)) merged.set(task.taskId, task);
		if (this.host.options.sessionId) {
			for (const task of this.resumableDiskTasks()) if (valid(task) && !merged.has(task.taskId)) merged.set(task.taskId, task);
		}
		return [...merged.values()];
	}

	/** Whether this task is still in flight in the ledger (`active` or `queued`). */
	private ledgerLive(task: ReloadTask): boolean {
		if (!this.host.team.members[task.target]) return false;
		return this.host.assignedTasksOf(task.target).some(
			(rec) => rec.taskId === task.taskId && (rec.state === "active" || rec.state === "queued"),
		);
	}

	/**
	 * Re-read the shared pause snapshot when another foreground changed it.
	 *
	 * `pause.json` is the team's only pause truth: this process's memory is a snapshot of it, so a resume done elsewhere must drop it here too
	 * (otherwise this session refuses dispatch/talk forever with nothing on disk backing it), and a pause done elsewhere must become visible here
	 * at the next entry check rather than only after a restart.
	 */
	reloadPauseState(): void {
		const file = pauseStateFile(this.host.paths);
		const key = fileStatKey(file);
		// The last write failed, so the file is stale or missing while this session really holds a pause: retry via compare-and-write
		// against the failure baseline so we persist when nobody else touched the shared pause state, and abandon the stale retry
		// (adopting disk truth) if another foreground paused or resumed in the meantime.
		const needsRetry = Boolean(this.pausePersistFailure) && (this.paused || this.pausedTasks.length > 0 || this.pausedTalkMembers.length > 0);
		if (key === this.pauseStatKey && !needsRetry) return;
		if (needsRetry) {
			const retried = this.persistPauseState(false, this.pausePersistBaseline);
			if (retried.ok && retried.abandoned) {
				this.pauseStatKey = fileStatKey(file);
				this.loadPauseState();
			}
			return;
		}
		this.pauseStatKey = key;
		this.loadPauseState();
	}

	private readOptionalPauseFile(path: string): string | undefined {
		return readRegularFileSync(path);
	}

	/** Atomically persist the team's current pause state (keeping the pause and the talk-only member list across /reload and restarts), holding the state lock throughout so concurrent writes cannot overwrite it. */
	persistPauseState(
		clearWholeFile = false,
		expectedBaseline?: { pauseContent: string | undefined; tombstoneContent: string | undefined },
	): PausePersistResult {
		const file = pauseStateFile(this.host.paths);
		const tombstone = `${file}.resumed`;
		try {
			let abandoned = false;
			withStateLock(this.host.paths, () => {
				// Resume is a team-wide switch (there is one boolean, not a per-owner set): clearing it removes the file for every foreground
				// and stamps a unique resume-generation tombstone so another foreground's failed pause write cannot replay and resurrect the pause.
				if (clearWholeFile) {
					rmSync(file, { force: true });
					try {
						writeJsonAtomic(tombstone, { version: 1, generation: randomUUID(), resumedAt: Date.now() });
					} catch {
						// Best-effort tombstone: pause.json is already deleted.
					}
					return;
				}
				// Compare-and-write for failed-write replays: if another foreground modified `pause.json` or stamped a newer resume tombstone
				// since our failure baseline, drop this stale replay and let the caller adopt the newer shared disk truth.
				if (expectedBaseline !== undefined) {
					const currentPause = this.readOptionalPauseFile(file);
					const currentTombstone = this.readOptionalPauseFile(tombstone);
					if (currentPause !== expectedBaseline.pauseContent || currentTombstone !== expectedBaseline.tombstoneContent) {
						abandoned = true;
						return;
					}
				}
				// Pause merges with what the other foregrounds already wrote under the same lock instead of replacing it: two instances pausing
				// different members at the same time must both end up in the file, otherwise the later write silently drops the earlier members
				// and a new runtime can only resume the survivor.
				const merged = this.mergeForeignPauseEntries();
				// Anything that is not a resume must only drop the entries of the members it pruned: with the team-wide flag off and our own
				// snapshot empty, the file can still carry another foreground's entries or a legacy `talkMembers` list, and deleting the whole
				// file would erase them. Only a truly empty union removes the file.
				if (!this.paused && merged.tasks.length === 0 && merged.talkMembers.length === 0) {
					rmSync(file, { force: true });
					return;
				}
				const usageSnapshot = this.host.usageTracker.exportSnapshot();
				writeJsonAtomic(file, {
					version: 1,
					paused: this.paused,
					...(this.pausedAt !== undefined ? { pausedAt: this.pausedAt } : {}),
					...(this.pausedReason ? { reason: redactCommandSecrets(this.pausedReason) } : {}),
					...(this.bossPaused ? { bossPaused: true } : {}),
					...(this.bossFault ? { bossFault: sanitizeBossFault(this.bossFault) } : {}),
					tasks: merged.tasks,
					// Preserve the owner tag each entry already carries: a legacy untagged talk member must stay untagged, and an entry written by another foreground keeps its own `by` instead of being re-labelled as ours.
					talkMembers: merged.talkMembers,
					...(usageSnapshot.members.length > 0 ? { usageSnapshot } : {}),
					updatedAt: Date.now(),
				});
				// Later decisions (resume, `hasPausedTasks`) must see the same union that was just written, otherwise our own snapshot and the
				// shared file disagree about who is paused.
				if (merged.added) {
					this.pausedTasks = merged.tasks;
					this.pausedTalkMembers = merged.talkMembers.map((entry) => entry.name);
					this.pausedTalkOwners.clear();
					for (const entry of merged.talkMembers) if (entry.by !== undefined) this.pausedTalkOwners.set(entry.name, entry.by);
				}
			});
			// The key may only move on a real write: advancing it after a failed attempt would make `reloadPauseState` treat the stale (or
			// missing) file as "already read" and leave the in-memory pause with nothing on disk behind it.
			this.pauseStatKey = fileStatKey(file);
			this.pausePersistFailure = undefined;
			this.pausePersistBaseline = undefined;
			return abandoned ? { ok: true, abandoned: true } : { ok: true };
		} catch (error) {
			// The in-memory pause/resume flow still works without the file, but the caller must tell the user: this state dies with the session.
			this.pausePersistFailure = pausePersistMessage(error);
			// Every failed write needs a baseline for the next retry's compare-and-write, including a failed clear: without it a retry would
			// blindly rewrite the paused snapshot after another foreground already resumed (foreign tombstone) and resurrect the pause.
			if (expectedBaseline === undefined) {
				this.pausePersistBaseline = {
					pauseContent: this.readOptionalPauseFile(file),
					tombstoneContent: this.readOptionalPauseFile(tombstone),
				};
			}
			return { ok: false, error: this.pausePersistFailure };
		}
	}

	/** Tag one pause entry with the foreground that owns it; entries from the shared file keep the `by` they were written with. */
	private pauseEntryBy<T extends { by?: string }>(entry: T): T {
		const sessionId = this.host.options.sessionId;
		if (entry.by !== undefined || !sessionId) return entry;
		return { ...entry, by: sessionId };
	}

	/**
	 * Merge the entries this foreground paused with the ones already in `pause.json` (read inside the state lock by the caller).
	 *
	 * Ownership is "same task / same member name + generation": our snapshot wins for entries we own, the other foregrounds' entries are kept as-is.
	 * A corrupted or unreadable file is treated as empty - failing to persist the union must not turn a pause into an error.
	 */
	private mergeForeignPauseEntries(): { tasks: ReloadTask[]; talkMembers: { name: string; by?: string }[]; added: boolean } {
		const ours = this.pausedTasks.map((task) => this.pauseEntryBy(task as ReloadTask & { by?: string })) as ReloadTask[];
		const talk: { name: string; by?: string }[] = this.pausedTalkMembers.map((name) => {
			const by = this.pausedTalkOwners.get(name);
			return by !== undefined ? { name, by } : { name };
		});
		let foreign: { tasks: ReloadTask[]; talkMembers: { name: string; by?: string }[] } = { tasks: [], talkMembers: [] };
		try {
			const text = readRegularFileSync(pauseStateFile(this.host.paths));
			const raw = text === undefined ? undefined : (JSON.parse(text) as { version?: unknown; tasks?: unknown; talkMembers?: unknown });
			if (raw?.version === 1) {
				const other = (task: ReloadTask & { by?: string }): boolean =>
					typeof task?.taskId === "string" && typeof task?.target === "string" && Boolean(this.host.team.members[task.target]) && task.by !== this.host.options.sessionId;
				const talkName = (n: unknown): { name: string; by?: string } | undefined =>
					typeof n === "string"
						? { name: n }
						: n && typeof n === "object" && typeof (n as { name?: unknown }).name === "string"
							? { name: (n as { name: string }).name, by: (n as { by?: string }).by }
							: undefined;
				foreign = {
					tasks: Array.isArray(raw.tasks) ? (raw.tasks as ReloadTask[]).filter(other) : [],
					// Same owner rule as the tasks: entries this foreground wrote are not re-merged (a fired member must stay dropped),
					// entries from another foreground (or the legacy untagged form) are preserved.
					talkMembers: Array.isArray(raw.talkMembers)
						? (raw.talkMembers as unknown[])
								.map(talkName)
								.filter((e): e is { name: string; by?: string } => Boolean(e && this.host.team.members[e.name] && e.by !== this.host.options.sessionId))
						: [],
				};
			}
		} catch {
			// Unreadable shared file: keep our own snapshot only.
		}
		const taskById = new Map<string, ReloadTask>();
		for (const task of ours) taskById.set(task.taskId, task);
		const talkByName = new Map<string, { name: string; by?: string }>();
		for (const entry of talk) talkByName.set(entry.name, entry);
		let added = false;
		for (const task of foreign.tasks) {
			if (taskById.has(task.taskId)) continue;
			taskById.set(task.taskId, task);
			added = true;
		}
		for (const entry of foreign.talkMembers) {
			if (!talkByName.has(entry.name)) {
				talkByName.set(entry.name, entry);
				added = true;
			}
		}
		return { tasks: [...taskById.values()], talkMembers: [...talkByName.values()], added };
	}

	/**
	 * Fold unwoken talk members into the pause snapshot another foreground wrote while this resume was in flight.
	 *
	 * Runs under the state lock and edits only `talkMembers`, preserving every other field (including another foreground's
	 * retry bookkeeping) verbatim; a vanished/invalid file is left untouched rather than resurrected.
	 */
	private mergeUnwokenTalkMembers(unwoken: readonly { name: string; by?: string }[]): void {
		if (unwoken.length === 0) return;
		const file = pauseStateFile(this.host.paths);
		try {
			let wrote = false;
			withStateLock(this.host.paths, () => {
				const text = readRegularFileSync(file);
				if (text === undefined) return;
				let raw: Record<string, unknown>;
				try {
					const parsed = JSON.parse(text) as unknown;
					if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
					raw = parsed as Record<string, unknown>;
				} catch {
					return;
				}
				if (raw.version !== 1) return;
				const current = Array.isArray(raw.talkMembers) ? raw.talkMembers : [];
				const existing = new Set<string>();
				for (const entry of current) {
					if (typeof entry === "string") existing.add(entry);
					else if (entry && typeof entry === "object" && typeof (entry as { name?: unknown }).name === "string") {
						existing.add((entry as { name: string }).name);
					}
				}
				const merged = [...current];
				let changed = false;
				for (const entry of unwoken) {
					if (!this.host.team.members[entry.name] || existing.has(entry.name)) continue;
					existing.add(entry.name);
					merged.push(entry.by !== undefined ? { name: entry.name, by: entry.by } : entry.name);
					changed = true;
				}
				if (!changed) return;
				writeJsonAtomic(file, { ...raw, talkMembers: merged, updatedAt: Date.now() });
				wrote = true;
			});
			// Only advance the stat key on a real write: when the file vanished or was invalid, disk truth changed under us, and
			// pinning the key to "missing" would make `reloadPauseState` early-return forever with a stale local pause.
			if (wrote) this.pauseStatKey = fileStatKey(file);
		} catch (error) {
			this.host.options.onWarning?.(`Could not merge the re-paused members into pause.json: ${pausePersistMessage(error)}`);
		}
	}

	/** Restore this team's unresolved pause state at startup or reload. */
	loadPauseState(): void {
		const file = pauseStateFile(this.host.paths);
		// A missing file is the truth "nothing is paused": keeping the old snapshot would leave this session paused forever after another
		// foreground resumed (its resume removes the file), and a fresh pause would be overwritten by that stale snapshot.
		if (!existsSync(file)) {
			this.paused = false;
			this.pausedAt = undefined;
			this.pausedReason = undefined;
			this.bossPaused = false;
			this.bossFault = undefined;
			this.pausedTasks = [];
			this.pausedTalkMembers = [];
			this.pausedTalkOwners.clear();
			return;
		}
		const pauseText = readRegularFileSync(file);
		if (pauseText === undefined) {
			// A FIFO placeholder (or vanished file) reads as "nothing paused" without blocking.
			this.paused = false;
			this.pausedAt = undefined;
			this.pausedReason = undefined;
			this.bossPaused = false;
			this.bossFault = undefined;
			this.pausedTasks = [];
			this.pausedTalkMembers = [];
			this.pausedTalkOwners.clear();
			return;
		}
		try {
			const raw = JSON.parse(pauseText) as {
				version?: number;
				paused?: unknown;
				pausedAt?: unknown;
				updatedAt?: unknown;
				reason?: unknown;
				bossPaused?: unknown;
				bossFault?: unknown;
				tasks?: unknown;
				talkMembers?: unknown;
				usageSnapshot?: unknown;
			};
			if (raw?.version !== 1) return;
			const tasks = Array.isArray(raw.tasks)
				? (raw.tasks as ReloadTask[]).filter(
						(t) =>
							t &&
							typeof t.taskId === "string" &&
							typeof t.target === "string" &&
							Boolean(this.host.team.members[t.target]),
					)
				: [];
			// Talk-only pause entries carry the foreground that wrote them (`{ name, by }`); plain strings are the legacy single-instance form.
			const talkEntries = Array.isArray(raw.talkMembers)
				? (raw.talkMembers as unknown[])
						.map((n): { name: string; by?: string } | undefined =>
							typeof n === "string"
								? { name: n }
								: n && typeof n === "object" && typeof (n as { name?: unknown }).name === "string"
									? { name: (n as { name: string }).name, ...(typeof (n as { by?: unknown }).by === "string" ? { by: (n as { by: string }).by } : {}) }
									: undefined,
						)
						.filter((e): e is { name: string; by?: string } => Boolean(e && this.host.team.members[e.name]))
				: [];
			const talkMembers = talkEntries.map((entry) => entry.name);
			if (raw.usageSnapshot !== undefined) {
				this.host.usageTracker.importSnapshot(raw.usageSnapshot, (taskId) => {
					if (this.host.taskStore.readFault !== undefined) return true;
					const rec = this.host.assignedTasks.get(taskId);
					return Boolean(rec && rec.metricStatus !== "done");
				});
			}
			// The team-wide switch is `paused` alone: a file that only carries member entries (a member's own talk-only/retry pause) must not turn
			// the whole team paused, while a pause written by any foreground still must. Entries from other foregrounds load exactly like our own, so a
			// fresh instance can resume everything the file lists. An explicit `paused: false` with empty live entries also clears stale in-memory state.
			this.paused = raw.paused === true;
			const rawPausedAt =
				typeof raw.pausedAt === "number" && Number.isFinite(raw.pausedAt) && raw.pausedAt > 0
					? Math.floor(raw.pausedAt)
					: typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) && raw.updatedAt > 0
						? Math.floor(raw.updatedAt)
						: undefined;
			this.pausedAt = this.paused ? rawPausedAt : undefined;
			// Redact on read as well: a pause.json written by an older build (or another foreground) may still carry a raw secret, and its reason is injected into context verbatim.
			const rawReason = typeof raw.reason === "string" ? raw.reason.trim() : "";
			this.pausedReason = rawReason ? redactCommandSecrets(rawReason) : undefined;
			this.bossPaused = raw.bossPaused === true;
			this.bossFault = sanitizeBossFault(raw.bossFault);
			this.pausedTasks = tasks;
			this.pausedTalkMembers = talkMembers;
			this.pausedTalkOwners.clear();
			for (const entry of talkEntries) if (entry.by !== undefined) this.pausedTalkOwners.set(entry.name, entry.by);
		} catch {
			// A corrupted pause-state file does not affect normal startup.
		}
	}

	/**
	 * The journal read behind `hasPausedTask`'s default argument: a corrupt/unreadable `tasks.json` degrades to "no formal tasks"
	 * with an explicit warning (the same rule as `resumableDiskTasks`) instead of throwing out of the delivery gate.
	 */
	private safeJournalTasks(): readonly StoredTask[] {
		try {
			return readTasks(this.host.paths);
		} catch (error) {
			this.host.options.onWarning?.(`Task ledger unreadable; treating it as no formal tasks: ${(error as Error).message}`);
			return [];
		}
	}

	/**
	 * Whether this member is currently "confirmed paused" (the delivery gate: a paused target must not be woken by `pool.insert`).
	 */
	hasPausedTask(target: string, tasks: readonly StoredTask[] = this.safeJournalTasks()): boolean {
		// 1. talk-only paused members: no ticket, never findable in the journal, only the in-memory list can tell.
		if (this.pausedTalkMembers.includes(target)) return true;
		// 2. retry-only members: only the same generation counts (a re-hire voids the old record, which must not block the new generation).
		if (this.retryMembers.get(target) === (this.host.team.members[target]?.generation ?? 1)) return true;
		// 3. formal tasks in the pause snapshot: exclude those already running in pending (in flight in this process, no delivery block) and those already closed/submitted.
		const live = (task: { target: string; taskId: string; generation: number }) =>
			task.target === target && !this.host.pending.has(task.taskId) && this.host.isCurrentTask(task);
		if (this.pausedTasks.some((task) => live(task) && !isTaskReportSettled(this.host.paths, task))) return true;
		// 4. On-disk fallback (cross-process/cross-session cases): `tasks` defaults to the full journal without a session filter;
		//    paused tasks persisted by another session have taskIds outside this process's `pending`, so they are naturally preserved and protected.
		return tasks.some(live);
	}

	/**
	 * Whether this member is currently "held by this pause" (the single test for delivery and handover replay; no copies may be written elsewhere).
	 */
	pausedTarget(name: string, tasks?: readonly StoredTask[]): boolean {
		if (this.hasPausedTask(name, tasks)) return true;
		const member = this.host.team.members[name];
		if (!member) return false;
		const generation = member.generation ?? 1;
		const hasInMemoryPause =
			this.pausedTalkMembers.includes(name) ||
			this.retryMembers.get(name) === generation ||
			this.pausedTasks.some((task) => task.target === name && (task.generation ?? 1) === generation);
		if (!hasInMemoryPause) return false;
		return this.host.tracker.get(name)?.state === "interrupted";
	}

	lockPausedSessions(tasks: readonly StoredTask[]): () => void {
		const releases: Array<() => void> = [];
		try {
			for (const sessionId of new Set(tasks.map((task) => task.sessionId))) {
				if (sessionId !== this.host.options.sessionId) releases.push(lockTaskSession(this.host.paths, sessionId));
			}
		} catch (error) {
			for (const release of releases) release();
			throw error;
		}
		return () => {
			for (const release of releases) release();
		};
	}

	hasPausedTasks(): boolean {
		if (this.retryMembers.size > 0) return true;
		if (this.pausedTasks.length > 0 || this.pausedTalkMembers.length > 0) return true;
		return this.resumableDiskTasks().length > 0;
	}

	/**
	 * On-disk tasks this session has not finished yet: `hasPausedTasks()` and `resumeWorkInner` share this single test.
	 */
	resumableDiskTasks(): ReloadTask[] {
		const { sessionId } = this.host.options;
		if (!sessionId) return [];
		// A corrupted ledger degrades to "no tasks awaiting resume": status hints and `/ordon resume` must not be thrown off by one
		// bad JSON, the ledger itself stays untouched, and the unreadable state keeps being reported explicitly by get_task/the status block.
		try {
			return readTasks(this.host.paths).filter(
				(task) => task.sessionId === sessionId && !this.host.pending.has(task.taskId) && this.host.isCurrentTask(task),
			);
		} catch (error) {
			this.host.options.onWarning?.(`Task ledger unreadable; treating it as no tasks awaiting recovery: ${(error as Error).message}`);
			return [];
		}
	}

	/** Reset `interrupted` idle members that have no in-flight/queued ticket and no retry registration back to `idle` (no session wake-up, no ledger change). */
	clearIdleInterruptedMembers(skip?: ReadonlySet<string>): number {
		let cleared = 0;
		for (const name of Object.keys(this.host.team.members)) {
			if (skip?.has(name)) continue;
			if (this.retryMembers.has(name)) continue;
			if (this.host.tracker.get(name)?.state !== "interrupted") continue;
			if ([...this.host.pending.values()].some((task) => task.target === name)) continue;
			if (this.host.assignedTasksOf(name).some((rec) => !rec.waitingDependency && (rec.state === "active" || rec.state === "queued"))) continue;
			this.host.tracker.finish(name, undefined, true);
			cleared += 1;
		}
		return cleared;
	}
}
