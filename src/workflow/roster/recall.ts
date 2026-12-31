import { existsSync } from "node:fs";
import { basename, relative } from "node:path";
import { withStateLock } from "../../project/lock.js";
import { assertSafeName, reportFile, reportFileIfInside } from "../../project/paths.js";
import { authorize, locate } from "../../team/authz.js";
import { childDepartments, departmentBy, departmentOf, membersOf } from "../../team/department.js";
import { alignPools } from "../../team/pool.js";
import {
	addRecall,
	dissolveDepartment,
	expireRecalls,
	fireMembers,
	loadTeam,
	normalizeMemberSessionFile,
	RECALL_WINDOW_MS,
	readDepartmentBoardResult,
	recallsOf,
	removeDepartmentBoard,
	restoreMember,
	reviveDepartment,
	saveTeamNow,
	writeDepartmentBoard,
} from "../../team/team.js";
import type { Member, Team } from "../../team/types.js";
import { readHandover, vacate as vacateDepartment } from "../handover.js";
import { appendTaskMetric } from "../metrics.js";
import type { QueuedTask, RuntimeHost } from "../runtime-types.js";
import {
	type ArchiveFile,
	type ArchiveTask,
	readReportDigest,
	removeDepartmentBoardSnapshot,
	saveDepartmentBoardSnapshot,
	takeDepartmentBoardSnapshot,
	writeArchive,
	writeDepartmentArchive,
} from "../suspend.js";
import { appendTaskHistory } from "../task-history.js";
import { readTasks } from "../task-journal.js";
import { autoDissolveEmptyPools, queuedPoolTasksInDepartments, type QueuedPoolTasksInDepartment } from "../tasks/pool-scheduler.js";
import { readTaskLedger, type UnifiedTaskRecord } from "../task-store.js";
import { inspectWorktreeValidity, type WorktreeRecord } from "../worktree.js";
import { scheduleTemporaryDepartmentReleaseSweep } from "./temporary-release.js";

/** Member identities actually resolved by this stop: `name` + the generation at the moment before the stop. */
export interface StoppedTargetIdentity {
	name: string;
	generation: number;
}

/**
 * "Assignment ledger identity snapshot" taken before the stop.
 *
 * Old ledgers may hold only `assigned` records and no journal (the batch that could still finish after a restart); `readTasks` does not see them,
 * so the identity is captured separately before stopping; deletion compares field by field and never removes records rewritten inside the stop window.
 */
export interface StoppedAssigned {
	id: string;
	target: string;
	text: string;
	createdAt: number;
	assigner: string;
}

export interface RecallHooks {
	teamBindingMap(team: Team): Map<string, string>;
	changedBindingNames(
		departments: readonly string[],
		beforeBindings: ReadonlyMap<string, string>,
		exclude?: readonly string[],
	): string[];
	refreshSubordinateBindings(names: readonly string[]): Promise<void>;
	refreshDissolvedChildDepartments(
		childDeptNames: readonly string[],
		beforeBindings: ReadonlyMap<string, string>,
	): Promise<void>;
	deliverHandover(department: string): Promise<number>;
	handoverSummary(department: string, delivered: number): string;
}

/**
 * Only **computes** the archive content, never persists: writing files must wait for roster re-validation (see `flushArchives`).
 * Writing early leaves an orphan archive nobody can recall if the re-validation fails.
 */
export function collectArchiveForHost(
	host: RuntimeHost,
	member: Member,
	reason: "fire" | "suspend",
	firedAt: number,
	deadline: number,
	customSummary?: string,
): ArchiveFile {
	const tasks: ArchiveTask[] = [];
	const reports: string[] = [];
	const status = host.tracker.get(member.name);
	const assigned = new Map<string, { target: string; text: string }>();
	for (const task of readTasks(host.paths, { onWarning: (message) => host.onWarning(message) })) {
		if (host.isCurrentTask(task)) assigned.set(task.taskId, task);
	}
	for (const [id, task] of host.pending) assigned.set(id, task);
	for (const [id, rec] of host.assignedTasks) {
		if (rec.target === member.name && !assigned.has(id)) {
			assigned.set(id, { target: rec.target, text: rec.text });
		}
	}
	for (const [taskId, pending] of assigned) {
		if (pending.target !== member.name) continue;
		const ledgerRec = host.assignedTasks.get(taskId);
		// Read-side degradation: an archive is a handover record, not a write, so an escaped member directory falls back to
		// the team-level file (and the member still leaves the roster) instead of aborting the firing.
		const reportPath =
			ledgerRec?.reportPath ??
			ledgerRec?.deliverablePath ??
			reportFileIfInside(host.paths, taskId, member.name, member.generation ?? 1, member.sessionFile) ??
			reportFile(host.paths, taskId);
		const hasReport = existsSync(reportPath);
		const digest = hasReport ? readReportDigest(reportPath) : {};
		const running = status?.taskId === taskId && (status.state === "running" || status.state === "stuck" || status.state === "waiting");
		const relReport = hasReport
			? (relative(host.paths.root, reportPath).replace(/\\/g, "/") || basename(reportPath))
			: undefined;
		tasks.push({
			taskId,
			target: pending.target,
			text: pending.text,
			status: running ? "running" : digest.status === "done" || ledgerRec?.reportedDone === true ? "done" : digest.status === "failed" ? "failed" : "queued",
			...(relReport ? { report: relReport } : {}),
			...(digest.result ? { note: digest.result.slice(0, 300) } : {}),
		});
		if (hasReport) reports.push(basename(reportPath));
	}
	const file: ArchiveFile = {
		version: 1,
		name: member.name,
		codename: member.codename,
		role: member.role,
		department: member.department ?? "",
		reason,
		firedAt,
		deadline,
		sessionFile: member.sessionFile,
		tasks,
		reports,
		summary:
			customSummary ??
			(reason === "suspend"
				? `Department dissolved; ${member.codename} left along with the department.`
				: `${member.codename} was fired (temporary leave); can be recalled within ${Math.round((deadline - firedAt) / 60000)} min.`),
	};
	return file;
}

/** Strictly persist after re-validation passes: return entries with real paths (fire's receipt must report the path). */
export function flushArchivesForHost(host: RuntimeHost, files: ArchiveFile[]): Array<{ file: ArchiveFile; path: string }> {
	return files.map((file) => ({ file, path: writeArchive(host.paths, file) }));
}

/**
 * The single commit primitive for "apply this change to the latest roster" (used by fire / whole-department pause).
 *
 * `withStateLock` is wrapped **exactly once** here: re-read the latest roster on disk inside the lock, verify the generation, apply
 * this change on the latest state, and write with `saveTeamNow()` directly. Inside the lock nothing is inferred from timestamps ("which deletion belongs to this call"), so concurrent
 * recalls/re-hires by others are not replayed by mistake; a generation mismatch throws for the whole call, persisting not a single byte.
 *
 * It does not rely on `withStateLock` being reentrant (that silently breaks with an out-of-process lock); outside the lock only memory and the stat cache are updated.
 * Errors thrown by `apply` are rethrown as-is (`stopMemberWork(...).catch` hands the message to the user).
 */
export function commitRosterChangeForHost(
	host: RuntimeHost,
	apply: (disk: Team) => void,
	afterSave?: (disk: Team) => void,
): Error | undefined {
	const paths = host.paths;
	let cleanupError: Error | undefined;
	const next = withStateLock(paths, () => {
		// Must read from disk inside the lock, not the stat cache: `host.team` outside may already be a stale snapshot.
		const disk = loadTeam(paths);
		const nonEmptyPoolsBefore = new Set(
			(disk.pools ?? []).filter((p) => p.members.some((m) => Boolean(disk.members[m]))).map((p) => p.name),
		);
		apply(disk);
		alignPools(disk);
		if (nonEmptyPoolsBefore.size > 0) {
			autoDissolveEmptyPools(disk, paths, nonEmptyPoolsBefore);
		}
		saveTeamNow(paths, disk);
		// Actions after "roster committed successfully" (irreversible ledger cleanup) hang here: still inside this lock,
		// but strictly after `saveTeamNow`. Doing it outside the lock would reopen a window between verification and cleanup.
		//
		// Cleanup failure **must not** be thrown out of the lock: the roster is already persisted, throwing would skip the in-memory sync below,
		// leaving a permanent fork of "members paused on disk but still on duty in memory" (recall, archive and assignment all follow memory).
		// So only record the error; the caller attaches it to the receipt as a warning and the memory sync still runs.
		try {
			afterSave?.(disk);
		} catch (error) {
			cleanupError = error instanceof Error ? error : new Error(String(error));
		}
		return disk;
	});
	// Keep the same in-memory reference: every reader (session prompts, rack, UI) takes `host.team` directly.
	Object.assign(host.team, next);
	host.markRosterSaved();
	// A roster change (fire / suspend / release / move) can remove a pool member or change pool eligibility, so any
	// waiting pool row pinned to the departed claimer must be re-drained at once: otherwise it stays stuck in the queue
	// even though an idle peer is available, until an unrelated pool event happens to drain that pool again.
	try {
		host.drainPoolQueue();
	} catch (error) {
		host.onWarning(`Pool queue drain after roster change failed: ${(error as Error).message}`);
	}
	return cleanupError;
}

/**
 * Late phase (after re-validation and the in-lock commit), removes the pending entries of this batch of tasks.
 *
 * Deletes precisely by **taskId**, not `cancelTasks(targets)`: the latter matches by `task.target` (member name)
 * (`runtime-tasks.ts:153-166`) and would also remove pending entries registered by a new generation of the same name inside the stop window.
 * The signal was already aborted in the early phase (`quiesceTasks`); this only clears in-memory registrations.
 */
function dropPendingStopped(host: RuntimeHost, stopped: ReadonlySet<string>): void {
	for (const taskId of stopped) {
		host.dropTaskTracking(taskId);
	}
}

/**
 * Before clearing the ledger on stop/fire/suspend, persist unsettled round usage into `metrics.jsonl`:
 * - `reportedDone === true`: consume only the `reported` bucket and record it as `done` (preserving its submitted status);
 * - otherwise (in-flight `active` or crash-rehydrated `suspended` work): consume the bucket and record non-zero usage as
 *   `cancelled` so long-running rounds interrupted by `/ordon stop`, `fire`, or department dissolve do not vanish from metrics.
 */
function settleMetricOnStop(host: RuntimeHost, rec: UnifiedTaskRecord): void {
	if (rec.target === "boss" || host.closing) return;
	const member = host.team.members[rec.target];
	const gen = rec.generation ?? member?.generation ?? 1;
	const finishedAt = Date.now();
	const isReported = rec.reportedDone === true;
	let settled: ReturnType<RuntimeHost["usageTracker"]["consumeTask"]>;
	try {
		settled = isReported
			? host.usageTracker.consumeReportedTask(rec.target, gen, rec.taskId, host.usageOf(rec.target), finishedAt)
			: host.usageTracker.consumeTask(rec.target, gen, rec.taskId, host.usageOf(rec.target), finishedAt);
	} catch {
		// An internal meter exception must not block the stop/fire; the bucket stays in memory for later cleanup.
		return;
	}
	if (!settled || (settled.usage.total <= 0 && settled.cost <= 0)) return;
	const startedAt = Math.min(settled.meta.startedAt, finishedAt);
	const round = Math.max(1, (rec.reworkCount ?? 0) + 1);
	try {
		appendTaskMetric(host.paths, {
			version: 1,
			taskId: rec.taskId,
			member: rec.target,
			codename: host.codenameOf(rec.target),
			role: settled.meta.role,
			department: settled.meta.department,
			status: isReported ? "done" : "cancelled",
			startedAt,
			finishedAt,
			durationMs: settled.durationMs ?? Math.max(0, finishedAt - startedAt),
			usage: settled.usage,
			cost: settled.cost,
			worktree: settled.meta.worktree,
			retries: 0,
			round,
			...(round >= 2 ? { rework: true } : {}),
			...(settled.meta.model ? { model: settled.meta.model } : {}),
			...(rec.title ? { title: rec.title } : {}),
			...(rec.parentTaskId ? { parentTaskId: rec.parentTaskId } : {}),
			...(rec.rootTaskId ? { rootTaskId: rec.rootTaskId } : {}),
		});
	} catch {
		// A failing metrics write does not block the stop/fire: ledger cleanup and the roster commit must still proceed.
	}
}

/**
 * The three ledger steps: cut in-memory pending first, then delete tasks.json, and finally delete from the assignment ledger precisely by taskId.
 *
 * **Only call this inside `commitRosterChange`'s lock, after `saveTeamNow` succeeded** (in the `finish` callback): that is the only moment
 * "the roster is final"; no earlier re-read can stop concurrent rewrites between the two steps, and ledger cleanup is irreversible.
 *
 * Deletion matches precisely by `stopped`: it is exactly "the taskId set filtered by generation before the stop" (the same generation gate as
 * `readTasks`' `ownsTarget` + `pending`), so it deletes neither by target name nor by any generation field in the record
 * (`AssignedTaskRecord` has no generation writer; writing one would never take effect).
 */
export function clearStoppedLedgerForHost(
	host: RuntimeHost,
	stopped: ReadonlySet<string>,
	assigned: readonly StoppedAssigned[],
): UnifiedTaskRecord[] {
	if (stopped.size === 0 && assigned.length === 0) return [];
	// In-memory registration is only removed here (the early phase just aborts signals; task identity must live until the re-validation result); still precise by id.
	dropPendingStopped(host, stopped);
	// Single source of truth (tasks.json v2): clear the old ledger records plus journal/pending side records by full identity inside the same state lock.
	const mutation = host.mutateAssignedTasks((tasks, markDirty): UnifiedTaskRecord[] => {
		const batch: UnifiedTaskRecord[] = [];
		for (const snap of assigned) {
			const live = tasks.get(snap.id);
			if (!live) continue;
			if (live.target !== snap.target || live.text !== snap.text || live.createdAt !== snap.createdAt || live.assigner !== snap.assigner) continue;
			batch.push({ ...live });
			tasks.delete(snap.id);
			markDirty();
		}
		for (const id of stopped) {
			const live = tasks.get(id);
			if (live) batch.push({ ...live });
			if (tasks.delete(id)) markDirty();
		}
		return batch;
	}, { strict: true });
	const removed = mutation.applied ? mutation.value : [];

	const seenCancelledIds = new Set<string>();
	for (const rec of removed) {
		if (seenCancelledIds.has(rec.taskId)) continue;
		seenCancelledIds.add(rec.taskId);
		const gen = rec.generation ?? host.team.members[rec.target]?.generation ?? 1;
		// Settle unsettled buckets before deleting them: the ledger row disappears right after, so only now can this round's usage reach metrics.
		settleMetricOnStop(host, rec);
		host.usageTracker.cancelTask(rec.target, gen, rec.taskId, host.usageOf(rec.target));
		// A stopped/fired member's workflow step task row is gone: tell the workflow engine so the node is cancelled and a
		// quiescent workflow settles/archives as cancelled (dropping its worktree) instead of staying "running" forever.
		if (!host.closing) host.onWorkflowTaskSettled(rec.taskId, "cancelled");
	}
	return removed;
}

/** After stop/pause/dissolve, append task history outside the main state lock, so `task-history.sqlite` never spins and blocks `state.sqlite`. */
export function flushStoppedTaskHistoryForHost(
	host: RuntimeHost,
	removed: readonly UnifiedTaskRecord[],
	reason = "stopped",
): void {
	if (host.closing || removed.length === 0) return;
	const now = Date.now();
	const seen = new Set<string>();
	for (const rec of removed) {
		if (seen.has(rec.taskId)) continue;
		seen.add(rec.taskId);
		try {
			const assignerLabel =
				rec.assigner === "boss"
					? "boss"
					: rec.assigner === "user"
						? "user"
						: host.team.members[rec.assigner]
							? host.codenameOf(rec.assigner)
							: rec.assignerLabel || rec.assigner;
			appendTaskHistory(host.paths, {
				version: 1,
				taskId: rec.taskId,
				assigner: rec.assigner,
				assignerLabel,
				target: rec.target,
				targetLabel: host.codenameOf(rec.target),
				department: host.team.members[rec.target]?.department ?? rec.assignerDepartment ?? "",
				...(rec.assignerDepartment ? { assignerDepartment: rec.assignerDepartment } : {}),
				...(rec.title ? { title: rec.title } : {}),
				...(rec.parentTaskId ? { parentTaskId: rec.parentTaskId } : {}),
				...(rec.rootTaskId ? { rootTaskId: rec.rootTaskId } : {}),
				...(rec.readOnly === true || rec.run?.readOnly === true ? { readOnly: true } : {}),
				...(rec.dependsOn?.length ? { dependsOn: rec.dependsOn } : {}),
				text: rec.text,
				outcome: "stopped",
				createdAt: rec.createdAt,
				...(rec.dependenciesSatisfiedAt !== undefined
					? { dependenciesSatisfiedAt: rec.dependenciesSatisfiedAt }
					: {}),
				...(rec.startedAt !== undefined ? { startedAt: rec.startedAt } : rec.run?.started?.at !== undefined ? { startedAt: rec.run.started.at } : {}),
				finishedAt: now,
				durationMs: Math.max(0, now - rec.createdAt),
				closedBy: "ordon",
				closedByLabel: "ordon",
				...(rec.worktreeBranch ? { worktreeBranch: rec.worktreeBranch } : {}),
				...(rec.reportPath ? { reportPath: rec.reportPath } : {}),
				summary: reason,
			}, {
				// History from a shutdown/dissolve must also be visible to the user, not only land in process stderr.
				onUnpersisted: (message) => host.onWarning(message),
			});
		} catch {
			// A failing task-history write does not block the stop and cleanup.
		}
	}
}

/** `finish`'s third argument is the member identity actually resolved by this stop (`name` + that generation): who is stopped is judged by this snapshot.
 * The fourth argument marks the irreversible commit boundary (roster commit + ledger cleanup): failures before it restore the tasks and send no waiter
 * notification; failures after it still notify/settle waiters (the stop is final) and surface the original error unchanged. */
export async function stopMemberWorkForHost<T>(
	host: RuntimeHost,
	names: string[],
	finish: (
		stopped: ReadonlySet<string>,
		assigned: readonly StoppedAssigned[],
		targets: readonly StoppedTargetIdentity[],
		markCommitted: () => void,
	) => T,
): Promise<T> {
	const snapshots = names.map((name) => {
		host.assertOpen(name);
		const member = host.team.members[name];
		if (!member) throw new Error(`unknown member: ${name}`);
		return member;
	});
	for (const name of names) {
		host.stoppingMembers.add(name);
		host.cancelBgTasksOf(name, "member suspended");
	}
	// taskIds to handle in this stop: shared by the early phase (abort) and the late phase (in-lock ledger deletion), so they must survive across awaits.
	const stopped = new Set<string>();
	try {
		const targets = new Set(names);
		const targetGeneration = new Map(snapshots.map((snapshot) => [snapshot.name, snapshot.generation]));
		// "Tasks of this generation" = work whose metering generation matches the snapshot. After a same-name member is re-hired as a new generation, the new generation's work
		// sits under the same target but has a different generation, and must never be counted into this stop's deletion scope.
		const ownsTarget = (task: { target: string; generation?: number }) => targets.has(task.target)
			&& (task.generation === undefined || task.generation === (targetGeneration.get(task.target) ?? 1));
		const paused = readTasks(host.paths).filter((task) => ownsTarget(task) && !host.pending.has(task.taskId));
		// Old ledgers may hold only assigned records and no journal (the batch that could still finish after a restart); `readTasks` does not see them,
		// so capture an identity snapshot separately through the same generation gate (`AssignedTaskRecord` has no generation field; use the "missing generation" rule).
		const assignedSnapshot: StoppedAssigned[] = [...host.assignedTasks]
			.filter(([, rec]) => ownsTarget(rec) && (rec.state === "active" || rec.state === "queued"))
			.map(([id, rec]) => ({ id, target: rec.target, text: rec.text, createdAt: rec.createdAt, assigner: rec.assigner }));
		// The pause-session lock covers "stop → re-validation → ledger deletion → roster persist" as a whole; every exit must release it (releasing early loses the lock).
		const release = host.lockPausedSessions(paused);
		// The taskIds to handle must be snapshotted before stopping: `pool.abort` winds down running turns,
		// clearing pending, so counting afterwards misses "the ones still running" and /ordon stop would not clean up fully.
		for (const { taskId } of paused) stopped.add(taskId);
		for (const [id, task] of host.pending) if (ownsTarget(task)) stopped.add(id);
		// Snapshot references to "the entries to stop" before stopping: once the abort succeeds, turn wind-down removes them from pending
		// (`queueTask`'s finally), so on re-validation failure this snapshot must put them back into the map — taskIds alone cannot be restored.
		const quiesced = new Map<string, QueuedTask>();
		for (const [id, task] of host.pending) if (stopped.has(id)) quiesced.set(id, task);
		// Waiter notifications are deferred until the stop is confirmed: a failed re-validation restores these tasks, and a settled
		// wait barrier or an already-delivered "stopped/cancelled" notice cannot be rolled back. Snapshot the affected tasks first.
		const interrupted = [...quiesced]
			.filter(([, task]) => !task.cancellation.signal.aborted)
			.map(([taskId, task]) => ({
				taskId,
				target: task.target,
				...(task.assigner !== undefined ? { assigner: task.assigner } : {}),
			}));
		// Commit boundary: the finish callback marks it once the roster commit (and ledger cleanup) is final. Only then may waiters be
		// notified; a pre-commit failure restores the tasks and must not wake anyone, while a post-commit wrap-up failure must still notify.
		let committed = false;
		let notified = false;
		const markCommitted = () => {
			committed = true;
		};
		const notifyStopped = () => {
			// Single attempt only: if the notification itself throws (e.g. mid-way through settling several owners), the catch path
			// must not run it a second time and duplicate deliveries to owners that were already notified.
			if (notified) return;
			notified = true;
			host.notifyStoppedTasks(interrupted);
			// `notifyWaitersTaskEnded` already runs `checkWaitStalls(wokenOwners)` for non-empty items (so those owners are settled
			// and marked as woken, never re-woken as orphans); only when nothing was interrupted (e.g. firing an idle member) does
			// that sweep never run, so trigger it here for other waiters. While paused/stopped `checkWaitStalls` is a no-op anyway.
			if (interrupted.length === 0) host.checkWaitStalls();
		};
		// `release()`'s try/finally wraps "stop + re-validation + in-lock commit + ledger cleanup" as a whole: the abort itself counts as the stop,
		// and releasing early would let others' pause/recall slip through the lock in the meantime.
		try {
			// Early phase (stop): **only cut the result channel** (`cancellation.abort()`), precisely by taskId,
			// and **do not remove pending** — task identity must live until the re-validation verdict (same-generation tasks must keep being handleable on failure).
			// It must run before `pool.abort`: a cancelled turn still delivers a reply after `release()`,
			// and with the signal not yet cut, a late reply could settle (write a report + send a receipt to boss).
			// `executeTaskBody`'s `active()` (`!stopped && !cancellation.signal.aborted &&
			// pending.get(taskId) === pending`) then turns false, and a late result is dropped at `if (!active()) return;`.
			// The ledger (tasks.json / assigned) is not touched by a single byte — that is the late phase's job.
			host.quiesceTasks(stopped);
			const results = await Promise.allSettled(names.map(async (name) => {
				await host.pool.abort(name);
				if (host.stopped) return;
				await host.releaseWorktree(name);
				const state = host.tracker.get(name)?.state;
				if (state === "running" || state === "stuck" || state === "waiting") host.tracker.finish(name, "stopped", true);
				await host.syncMemberContext(name, true).catch(() => {});
			}));
			if (host.stopped) throw new Error("ordon is closed");
			const failures = results.flatMap((result, index) => result.status === "rejected"
				? [`${names[index]}：${(result.reason as Error).message}`] : []);
			if (failures.length) throw new Error(`Could not confirm all stopped: ${failures.join(", ")}`);
			const team = host.reload();
			for (const snapshot of snapshots) {
				const member = team.members[snapshot.name];
				if (!member || member.generation !== snapshot.generation || member.department !== snapshot.department || member.role !== snapshot.role) {
					throw new Error(`Roster changed for ${snapshot.name}; please re-confirm the member list`);
				}
			}
			// Ledger cleanup is **irreversible** (a deleted tasks.json / assigned ledger cannot be restored), so it cannot happen here:
			// this re-validation is only one disk read; the roster's real final verification runs inside `commitRosterChange`'s lock in the finish callback.
			// If someone changes the roster in the window between the two steps, the ledger would already be wiped — all three ledger steps
			// are left to finish, after the in-lock commit (`clearStoppedLedger`). Here only the "taskIds that really belonged to this generation before the stop" are handed over.
			// The handed-over `targets` trust only the pre-stop roster snapshot: the request says a codename, and even if that codename was reassigned to someone else meanwhile,
			// this remains "the one actually stopped and which generation it was then"; the caller need not guess afterwards via `locate`.
			const result = finish(
				stopped,
				assignedSnapshot,
				snapshots.map((snapshot) => ({ name: snapshot.name, generation: snapshot.generation ?? 1 })),
				markCommitted,
			);
			// The stop is final (roster re-validated and committed, ledger cleared): only now settle wait barriers and wake assigners.
			notifyStopped();
			return result;
		} catch (error) {
			if (committed) {
				// Post-commit wrap-up failure (e.g. archive write): the stop is already final, so waiters must still be notified/settled
				// (never leave a wait barrier hanging), and the original error is surfaced unchanged (never swallowed, never rolled back).
				try {
					notifyStopped();
				} catch (notifyError) {
					host.onWarning(`Waiter notification after a committed stop failed: ${(notifyError as Error).message}`);
				}
				throw error;
			}
			// Stop/re-validation failure: the member is still on duty and not a byte of disk ledger changed, so same-generation tasks must be able to continue in this process;
			// a new generation never takes over. The generation is **read from disk right now**: in the stop window a member may have been re-hired as a new generation / paused / moved department,
			// and restoring from the pre-stop snapshot would resurrect work others have already invalidated. If the disk read fails, fall back to the in-memory team.
			let latest: Team;
			try {
				latest = host.reload();
			} catch {
				latest = host.team;
			}
			const latestGeneration = new Map<string, number>();
			for (const name of targets) {
				const member = latest.members[name];
				if (member) latestGeneration.set(name, member.generation ?? 1);
			}
			// `quiesced` may contain work "not of the snapshot generation but equal to the latest generation" (registered after being re-hired as a new generation inside the stop window);
			// the generation assertion looks only at the latest roster: such new-generation work must not stay aborted (that would make them never settleable).
			for (const [id, task] of host.pending) if (stopped.has(id)) quiesced.set(id, task);
			await host.recoverQuiesced(quiesced, latestGeneration);
			throw error;
		} finally {
			release();
		}
	} finally {
		for (const name of names) host.stoppingMembers.delete(name);
	}
}

export async function stopWorkForHost(host: RuntimeHost, target: string): Promise<{
	ok: boolean;
	message: string;
	/** The original Chinese receipt text before migration (CLI human-visible side only). */
	messageZh?: string;
	/** On success carries the identities actually stopped (the pre-stop roster snapshot, not an after-the-fact `locate`); nothing on failure. */
	targets?: readonly StoppedTargetIdentity[];
}> {
	host.reload();
	const all = target === "all";
	const selected = all ? undefined : host.memberTarget(target, "stop");
	if (selected && "message" in selected) {
		return { ok: false, message: selected.message, ...(selected.messageZh ? { messageZh: selected.messageZh } : {}) };
	}
	const names = selected ? [selected.member.name] : Object.keys(host.team.members).filter((name) => name !== "boss");
	if (!names.length) return { ok: true, message: "no member tasks to stop", messageZh: "没有成员任务可停止" };
	const who = selected ? selected.member.codename : "all members";
	const whoZh = selected ? selected.member.codename : "全体成员";
	return stopMemberWorkForHost(host, names, (stopped, assigned, targets, markCommitted) => {
		// Existing semantics of `/ordon stop`: a real shutdown with the member still on the roster, so nothing more must be committed after the ledger cleanup.
		const removed = clearStoppedLedgerForHost(host, stopped, assigned);
		markCommitted();
		flushStoppedTaskHistoryForHost(host, removed, "task stopped manually");
		return {
			ok: true,
			message: `Stopped work of ${who} (cancelled ${stopped.size} task(s))`,
			messageZh: `已停止${whoZh}的工作（取消 ${stopped.size} 条任务）`,
			targets,
		};
	})
		.then(async (res) => {
			if (res.ok && !host.stopped) {
				// Push the post-cleanup re-anchored `[TASKS]` state block now that `clearStoppedLedgerForHost` has removed cancelled tasks.
				await Promise.allSettled(names.map((name) => host.syncMemberContext(name, true).catch(() => {})));
			}
			return res;
		})
		.catch((error: Error) => ({ ok: false, message: error.message }));
}

export async function compactWorkForHost(
	host: RuntimeHost,
	target: string,
	instructions?: string,
): Promise<{ ok: boolean; message: string; messageZh?: string }> {
	host.reload();
	const all = target === "all";
	const selected = all ? undefined : host.memberTarget(target, "compact");
	if (selected && "message" in selected) {
		return { ok: false, message: selected.message, ...(selected.messageZh ? { messageZh: selected.messageZh } : {}) };
	}
	const names = selected ? [selected.member.name] : Object.keys(host.team.members).filter((name) => name !== "boss");
	if (!names.length) {
		return { ok: true, message: "team is empty; no member sessions to compress", messageZh: "团队为空，没有可压缩的成员会话" };
	}

	const results: string[] = [];
	const resultsZh: string[] = [];
	let failures = 0;
	for (const name of names) {
		const who = `${host.codenameOf(name)}(${name})`;
		const state = host.tracker.get(name)?.state;
		if (state === "running" || state === "waiting" || state === "stuck") {
			failures += 1;
			results.push(`${who}: currently ${state}; wait for completion or run /ordon stop ${name} first`);
			resultsZh.push(`${who}：正在 ${state}，请等完工或先 /ordon stop ${name}`);
			continue;
		}
		try {
			const out = await host.pool.compact(name, instructions);
			host.memberSnapshots.delete(name);
			const before = typeof out.tokensBefore === "number" ? ` (before ${out.tokensBefore} tok)` : "";
			const beforeZh = typeof out.tokensBefore === "number" ? `（压缩前 ${out.tokensBefore} tok）` : "";
			results.push(`${who}: compressed${before}`);
			resultsZh.push(`${who}：已压缩${beforeZh}`);
		} catch (error) {
			failures += 1;
			results.push(`${who}: compression failed (${(error as Error).message})`);
			resultsZh.push(`${who}：压缩失败（${(error as Error).message}）`);
		}
	}
	return { ok: failures === 0, message: results.join("\n"), messageZh: resultsZh.join("\n") };
}

export async function fireForHost(
	host: RuntimeHost,
	hooks: Pick<RecallHooks, "teamBindingMap" | "changedBindingNames" | "refreshSubordinateBindings">,
	names: string[],
	actor = "boss",
): Promise<{
	ok: boolean;
	message: string;
	/** On success carries **the ones actually removed from the roster** (`name` + the generation at the moment before the stop); nothing on failure. */
	targets?: readonly StoppedTargetIdentity[];
}> {
	host.reload();
	if (names.length === 0) return { ok: false, message: "fire needs at least one name" };
	const unique = [...new Set([...new Set(names)].map((raw) => locate(host.team, raw)?.name ?? raw))];
	for (const name of unique) {
		assertSafeName(name, "member name");
		if (!host.team.members[name]) return { ok: false, message: `unknown member: ${name}` };
	}
	if (actor !== "boss") {
		host.reloadAssignedTasks(true);
		const conflicts: string[] = [];
		for (const name of unique) {
			const gen = host.team.members[name]?.generation ?? 1;
			const seen = new Set<string>();
			for (const task of host.assignedTasksOf(name)) {
				if (task.generation !== undefined && task.generation !== gen) continue;
				const assigner = task.assigner ?? "boss";
				if (assigner === actor) continue;
				seen.add(task.taskId);
				const assignerLabel =
					assigner === "boss"
						? "boss"
						: assigner === "user"
							? "user"
							: host.team.members[assigner]
								? host.codenameOf(assigner)
								: task.assignerLabel || assigner;
				conflicts.push(`- ${host.codenameOf(name)}(${name}): ${task.taskId} (state ${task.state}, assigner ${assignerLabel})`);
			}
			for (const task of readTasks(host.paths)) {
				if (task.target !== name || seen.has(task.taskId)) continue;
				if (task.generation !== undefined && task.generation !== gen) continue;
				const assigner = task.assigner ?? "boss";
				if (assigner === actor) continue;
				const assignerLabel =
					assigner === "boss"
						? "boss"
						: assigner === "user"
							? "user"
							: host.team.members[assigner]
								? host.codenameOf(assigner)
								: assigner;
				conflicts.push(`- ${host.codenameOf(name)}(${name}): ${task.taskId} (state active, assigner ${assignerLabel})`);
			}
		}
		if (conflicts.length > 0) {
			return {
				ok: false,
				message: `Temporary leave rejected: the following members still hold open tasks not dispatched by you and cannot be fired directly:\n${conflicts.join("\n")}\nWait for those tasks to settle, or contact the respective assigner / boss.`,
			};
		}
	}
	const firedAt = Date.now();
	const deadline = firedAt + RECALL_WINDOW_MS;
	// Stopping is async (abort / wind-down can take a long time) and the roster may change meanwhile. Record the generation of this moment first,
	// then re-validate against the latest roster inside the lock when persisting: a generation mismatch fails the whole call, and people are never removed based on stale memory.
	const generations = unique.map((name) => ({ name, generation: host.team.members[name]?.generation ?? 1 }));
	const archives = unique.map((name) => {
		const member = host.team.members[name];
		if (!member) throw new Error(`unknown member: ${name}`);
		// Compute only, never write: persisting is deferred to the finish callback (roster re-validated by then).
		return collectArchiveForHost(host, member, "fire", firedAt, deadline);
	});
	let rebindNames: string[] = [];
	let beforeBindings = new Map<string, string>();
	// Temporary departments that lose their manager by this firing: their staff carry the departure marker, but no
	// event fires until some task/bg_task/worktree settles, so schedule the release sweep for the live session.
	const temporaryVacated: string[] = [];
	const emptyTempPoolsToSweep = new Set<string>();
	const out = await stopMemberWorkForHost(host, unique, (stopped, assigned, targets, markCommitted) => {
		let fired: Member[] = [];
		let vacated: Array<{ name: string; manager: string }> = [];
		let removedStopped: UnifiedTaskRecord[] = [];
		const cleanup = commitRosterChangeForHost(host, (disk) => {
			beforeBindings = hooks.teamBindingMap(disk);
			for (const target of generations) {
				const live = disk.members[target.name];
				if (!live || (live.generation ?? 1) !== target.generation) {
					throw new Error(`Roster changed: ${target.name} is now a different generation; temporary leave was not executed`);
				}
			}
			// Irreversible ledger cleanup does not happen here: see afterSave below (in-lock, after `saveTeamNow`).
			vacated = disk.departments
				.filter((dept) => unique.includes(dept.manager))
				.map(({ name, manager }) => ({ name, manager }));
			const temporaryDepartments = new Set(
				disk.departments.filter((dept) => dept.temporary === true).map((dept) => dept.name),
			);
			temporaryVacated.splice(
				0,
				temporaryVacated.length,
				...vacated.map((dept) => dept.name).filter((name) => temporaryDepartments.has(name)),
			);
			fired = fireMembers(disk, host.paths, unique);
			for (const member of fired) {
				if (member.pool) {
					const firedPool = disk.pools?.find((p) => p.name === member.pool);
					if (
						firedPool?.temporary === true &&
						!firedPool.members.some((m) => Boolean(disk.members[m]))
					) {
						emptyTempPoolsToSweep.add(firedPool.name);
					}
				}
				const department = departmentOf(member);
				addRecall(disk, member, "fire", {
					now: firedAt,
					windowMs: RECALL_WINDOW_MS,
					...(department && temporaryDepartments.has(department) ? { departmentTemporary: true } : {}),
				});
			}
		}, () => {
			// In-lock, after `saveTeamNow`: the ledger is only touched once the roster is final. Ledger deletion is irreversible and one step early may delete others' work.
			removedStopped = clearStoppedLedgerForHost(host, stopped, assigned);
		});
		markCommitted();
		flushStoppedTaskHistoryForHost(host, removedStopped, "member on temporary leave; task stopped");
		const postCommitWarnings: string[] = [];
		let archived: Array<{ file: ArchiveFile; path: string }> = [];
		try {
			archived = flushArchivesForHost(host, archives);
		} catch (error) {
			// Post-commit archive write failure is a wrap-up warning: the roster is already final, so the remaining teardown
			// (handover barrier, tracker drop, context broadcast) and the waiter notification must still run.
			postCommitWarnings.push(`failed to write member archive: ${(error as Error).message}`);
		}
		for (const dept of vacated) {
			try {
				vacateDepartment(host.paths, dept.name, dept.manager);
			} catch (error) {
				postCommitWarnings.push(`failed to register vacancy of "${dept.name}" in the handover book: ${(error as Error).message}`);
			}
		}
		rebindNames = hooks.changedBindingNames(
			vacated.map(({ name }) => name),
			beforeBindings,
		);
		for (const member of fired) {
			host.handoverWaitBarrier(member.name, member.department);
			host.memberSnapshots.delete(member.name);
			host.wfChangesTracker?.reset(member.name);
			host.pool.forget(member.name);
			host.tracker.drop(member.name);
		}
		const firedNames = new Set(fired.map((m) => m.name));
		// Reclaim any experimental scratch worktrees left behind by members leaving the active roster.
		host.worktrees.cleanupScratchWorktrees((entry) => Boolean(entry.owner && firedNames.has(entry.owner)));
		const actorLabel = actor === "boss" ? "boss" : host.codenameOf(actor);
		host.emitViz({
			kind: "roster_event",
			action: "fired",
			names: [...firedNames],
			actor,
			actorLabel,
			details: fired.map((m) => ({ name: m.name, codename: m.codename, role: m.role, department: m.department })),
		});
		// Ledger cleanup happens only in `clearStoppedLedger` (in-lock, after the roster commit, precisely by snapshot identity):
		// rescanning by target name here would unconditionally wipe records rewritten inside the stop window (and wipe others' new work).
		if (actor !== "boss") host.markBossExternalStateChange();
		host.broadcastMemberContexts(false);
		host.onChange();
		const list = fired.map((member) => `${member.codename}(${member.name})`).join(", ");
		// Hand the identities back so the caller can remove pause snapshots: the caller must not guess via `locate` — these are the ones
		// actually hit on the post-`reload()`, pre-stop roster, and two lookups diverge inside the codename-reassignment window.
		return {
			ok: true,
			targets,
			message: [
				`Put ${list} on temporary leave (stopped running work${stopped.size ? `, cancelled ${stopped.size} task(s)` : ""})`,
				...(archived.length > 0 ? [`Archived: ${archived.map((entry) => entry.path).join(", ")}`] : []),
				`Can be recalled within ${Math.round(RECALL_WINDOW_MS / 60000)} min: ${fired.map((member) => `/ordon recall ${member.name}`).join(", ")}; otherwise they leave automatically.`,
				// Roster persisted but ledger cleanup or handover registration failed: boss must see "members paused but the wrap-up has warnings"; never report failure falsely or skip the memory cleanup.
				...(cleanup ? [`⚠ Ledger cleanup incomplete (roster already applied; late/stale tasks may still sit in the ledger): ${cleanup.message}`] : []),
				...postCommitWarnings.map((w) => `⚠ ${w}`),
			].join("\n"),
		};
	}).catch((error: Error) => ({ ok: false, message: error.message }));
	if (out.ok) {
		scheduleTemporaryDepartmentReleaseSweep(host, actor, temporaryVacated);
		for (const poolName of emptyTempPoolsToSweep) {
			await host.onPoolTaskSettled(poolName).catch(() => {});
		}
		await hooks.refreshSubordinateBindings(rebindNames);
	}
	return out;
}

export function recallsForHost(
	host: RuntimeHost,
): Array<{ name: string; codename: string; department: string; deadline: number; reason: "fire" | "suspend" }> {
	host.reload();
	return recallsOf(host.team).map((entry) => ({
		name: entry.name,
		codename: entry.member.codename,
		department: departmentOf(entry.member),
		deadline: entry.deadline,
		reason: entry.reason,
	}));
}

/**
 * Dissolving a department does not auto-merge or delete its main-branch worktree (which may hold unmerged results).
 * If that department still has a main branch, return a hint: where the scene is kept, the downstream worktrees based on it, and that boss should wrap it up.
 */
function dissolvedWorktreeNotice(host: RuntimeHost, department: string): string | undefined {
	let record: WorktreeRecord | undefined;
	let dependents: WorktreeRecord[] = [];
	try {
		record = host.departmentWorktreeOf(department);
		if (!record) return undefined;
		const target = record;
		dependents = host.worktreeList().filter(
			(entry) => entry.taskId !== target.taskId && (entry.parentTaskId === target.taskId || entry.parentPath === target.path),
		);
	} catch {
		return undefined;
	}
	const dependentNote = dependents.length > 0
		? `; ${dependents.length} child worktree(s) still use it as baseline (${dependents.map((entry) => entry.taskId).join(", ")}); merge or drop them first`
		: "";
	return `Department main-branch worktree ${record.taskId} of "${department}" (branch ${record.branch}, dir ${record.path}) is kept as is; dissolving does not auto-merge or delete it${dependentNote}; boss should verify with worktree show, then merge or drop.`;
}

/**
 * Queued (unclaimed) pool tickets owned by pools of `department`. Dissolving or suspending a department removes its
 * pools too, so these block the operation with the same refusal semantics as `pool({ action: "dissolve" })`.
 */
function queuedPoolTasksBlockingDepartment(
	host: RuntimeHost,
	team: Team,
	department: string,
): QueuedPoolTasksInDepartment[] {
	return queuedPoolTasksInDepartments(readTaskLedger(host.paths), team, [department]);
}

function queuedPoolTasksRefusalMessage(
	action: "Dissolve" | "Suspend",
	department: string,
	blocked: ReadonlyArray<QueuedPoolTasksInDepartment>,
): string {
	const total = blocked.reduce((sum, item) => sum + item.count, 0);
	const detail = blocked.map((item) => `${item.pool}: ${item.count}`).join(", ");
	const tail = action === "Dissolve" ? "dissolving" : "putting the department on temporary leave";
	return `${action} rejected: department "${department}" still has ${total} queued unclaimed pool task(s) (${detail}); cancel or settle them before ${tail}.`;
}

/**
 * Undelivered-handover guard shared by the paths that dissolve an empty department (`dept dissolve` and the empty-department
 * branch of `/ordon dept suspend`): an empty department creates no recall snapshot, so its handover inbox would be orphaned
 * and later dropped by `clearOrphanedDepartmentHandovers`. Refuse until a manager handles the backlog.
 */
function handoverBacklogRefusal(
	host: RuntimeHost,
	department: string,
	action: "Dissolve" | "Suspend",
): { ok: false; message: string } | undefined {
	let count = 0;
	try {
		count = readHandover(host.paths, department).length;
	} catch (error) {
		return {
			ok: false,
			message: `${action} rejected: cannot read the handover book of "${department}" (${(error as Error).message})`,
		};
	}
	if (count === 0) return undefined;
	return {
		ok: false,
		message: `${action} rejected: department "${department}" still has ${count} undelivered handover message(s) in handover.json; appoint a manager via dept({ action: "lead", department: "${department}", manager }) to handle them first.`,
	};
}

/**
 * Dissolves only "empty shell departments" (for the model's `dept({ action: "dissolve" })` to safely retire historical empty departments):
 * must satisfy all of ① 0 members on duty, ② 0 sub-departments, ③ no backlog messages in handover.json,
 * ④ if a main-branch worktree exists, no downstream dependencies and no unmerged changes (an empty department's worktree is cleaned automatically).
 */
export async function dissolveEmptyDepartmentForHost(
	host: RuntimeHost,
	rawDepartment: string,
	options: { actor?: string } = {},
): Promise<{ ok: boolean; message: string; messageZh?: string; department?: string }> {
	host.reload();
	const wanted = rawDepartment.trim();
	if (!wanted) {
		return { ok: false, message: "dept dissolve needs the target department name" };
	}
	const actor = options.actor ?? "boss";
	const snapDept = departmentBy(host.team, wanted);
	if (!snapDept) {
		return { ok: false, message: `No department "${wanted}"` };
	}
	const department = snapDept.name;
	if (actor !== "boss") {
		const verdict = authorize(host.team, { from: actor, action: "dept", department });
		if (!verdict.ok) {
			return { ok: false, message: verdict.reason ?? "no permission to dissolve departments" };
		}
		const actorMember = host.team.members[actor];
		const actorDept = actorMember ? departmentOf(actorMember) : "";
		if (!actorDept || department === actorDept) {
			return { ok: false, message: `Dissolve rejected: cannot dissolve your own department "${department}"` };
		}
	}

	const snapMembers = membersOf(host.team, department);
	if (snapMembers.length > 0) {
		const who = snapMembers.map((m) => `${m.codename}(${m.name})`).join("、");
		return {
			ok: false,
			message: `Dissolve rejected: department "${department}" still has ${snapMembers.length} active member(s) (${who}). dept dissolve only allows dissolving empty shells; move members out first with dept({ action: "move", ... }) (or put them on temporary leave with fire); to put the whole department on leave, use /ordon dept suspend ${department}.`,
		};
	}
	const snapChildren = childDepartments(host.team, department);
	if (snapChildren.length > 0) {
		return {
			ok: false,
			message: `Dissolve rejected: department "${department}" still has ${snapChildren.length} sub-department(s) (${snapChildren.map((c) => c.name).join(", ")}); dissolve or handle them first.`,
		};
	}
	const backlogRefusal = handoverBacklogRefusal(host, department, "Dissolve");
	if (backlogRefusal) return backlogRefusal;
	let snapQueuedPools: QueuedPoolTasksInDepartment[];
	try {
		snapQueuedPools = queuedPoolTasksBlockingDepartment(host, host.team, department);
	} catch (error) {
		return { ok: false, message: `Dissolve rejected: cannot read the task ledger to check queued pool tasks (${(error as Error).message})` };
	}
	if (snapQueuedPools.length > 0) {
		return { ok: false, message: queuedPoolTasksRefusalMessage("Dissolve", department, snapQueuedPools) };
	}

	let cleanedWorktreeId: string | undefined;
	const deptWt = host.departmentWorktreeOf(department);
	if (deptWt) {
		const dependents = host.worktreeList().filter(
			(entry) => entry.taskId !== deptWt.taskId && (entry.parentTaskId === deptWt.taskId || entry.parentPath === deptWt.path),
		);
		if (dependents.length > 0) {
			return {
				ok: false,
				message: `Dissolve rejected: main-branch worktree ${deptWt.taskId} of "${department}" still has ${dependents.length} child worktree(s) (${dependents.map((d) => d.taskId).join(", ")}); merge or drop them first.`,
			};
		}
		const validity = inspectWorktreeValidity(deptWt);
		if (validity.valid) {
			return {
				ok: false,
				message: `Dissolve rejected: main-branch worktree ${deptWt.taskId} (${deptWt.branch}) of "${department}" still has unmerged content (${validity.reason}). Verify with worktree show and run worktree merge or drop before dissolving.`,
			};
		}
		const dropped = await host.settleWorktree(deptWt.taskId, "drop");
		if (!dropped.ok) {
			return {
				ok: false,
				message: `Dissolve rejected: failed to auto-clean the empty-department worktree ${deptWt.taskId}: ${dropped.message}`,
			};
		}
		cleanedWorktreeId = deptWt.taskId;
	}

	try {
		commitRosterChangeForHost(host, (disk) => {
			const target = departmentBy(disk, department);
			if (!target) {
				throw new Error(`No department "${department}"`);
			}
			if (actor !== "boss") {
				const verdict = authorize(disk, { from: actor, action: "dept", department: target.name });
				if (!verdict.ok) throw new Error(verdict.reason ?? "no permission to dissolve departments");
				const actorMember = disk.members[actor];
				const actorDept = actorMember ? departmentOf(actorMember) : "";
				if (!actorDept || target.name === actorDept) {
					throw new Error(`Dissolve rejected: cannot dissolve your own department "${target.name}"`);
				}
			}
			const liveMembers = membersOf(disk, target.name);
			if (liveMembers.length > 0) {
				throw new Error(`Dissolve rejected: department "${target.name}" just received active members (${liveMembers.map((m) => m.codename).join(", ")}); dissolve aborted`);
			}
			const liveChildren = childDepartments(disk, target.name);
			if (liveChildren.length > 0) {
				throw new Error(`Dissolve rejected: department "${target.name}" still has sub-departments (${liveChildren.map((c) => c.name).join(", ")})`);
			}
			const liveBacklog = handoverBacklogRefusal(host, target.name, "Dissolve");
			if (liveBacklog) throw new Error(liveBacklog.message);
			const liveQueuedPools = queuedPoolTasksBlockingDepartment(host, disk, target.name);
			if (liveQueuedPools.length > 0) {
				throw new Error(queuedPoolTasksRefusalMessage("Dissolve", target.name, liveQueuedPools));
			}
			dissolveDepartment(disk, target.name);
		});
	} catch (error) {
		return { ok: false, message: (error as Error).message };
	}

	removeDepartmentBoard(host.paths, department);
	removeDepartmentBoardSnapshot(host.paths, department);
	if (actor !== "boss") host.markBossExternalStateChange();
	host.broadcastMemberContexts(false);
	host.onChange();
	const wtSuffix = cleanedWorktreeId ? ` (and auto-cleaned the empty-department worktree ${cleanedWorktreeId})` : "";
	const zhWtSuffix = cleanedWorktreeId ? `（并已自动清理空部门工作树 ${cleanedWorktreeId}）` : "";
	return {
		ok: true,
		department,
		message: `Dissolved empty department "${department}"${wtSuffix}.`,
		messageZh: `已解散空部门「${department}」${zhWtSuffix}。`,
	};
}

export async function suspendDepartmentForHost(
	host: RuntimeHost,
	hooks: Pick<RecallHooks, "teamBindingMap" | "refreshDissolvedChildDepartments">,
	department: string,
	note = "",
): Promise<{
	ok: boolean;
	message: string;
	/** The original Chinese receipt text before migration (CLI human-visible side only; the model side strips it via `stripMessageZh`). */
	messageZh?: string;
	archive?: string;
	/** On success carries **the ones actually removed from the roster** (`name` + the generation at the moment before the stop); nothing on failure. */
	targets?: readonly StoppedTargetIdentity[];
}> {
	host.reload();
	const dept = host.team.departments.find((d) => d.name === department);
	if (!dept) return { ok: false, message: `No department "${department}"` };
	let snapQueuedPools: QueuedPoolTasksInDepartment[];
	try {
		snapQueuedPools = queuedPoolTasksBlockingDepartment(host, host.team, dept.name);
	} catch (error) {
		return { ok: false, message: `Suspend rejected: cannot read the task ledger to check queued pool tasks (${(error as Error).message})` };
	}
	if (snapQueuedPools.length > 0) {
		return { ok: false, message: queuedPoolTasksRefusalMessage("Suspend", dept.name, snapQueuedPools) };
	}
	const names = membersOf(host.team, department).map((member) => member.name);
	if (names.length === 0) {
		// An empty department leaves no recall snapshot behind, so its handover inbox would be orphaned: apply the same
		// undelivered-handover guard as `dept dissolve` instead of silently dropping the messages.
		const snapBacklogRefusal = handoverBacklogRefusal(host, dept.name, "Suspend");
		if (snapBacklogRefusal) return snapBacklogRefusal;
		// This outer "is it empty" judgement comes from the snapshot at `reload()`. Concurrently someone may have just put people into this department,
		// created or dissolved it — a direct `save()` is judged stale by `mergeTeam` and overwritten with the disk version (the department comes back
		// together with its `dissolvedDep` mark) while the receipt still reports success. So re-read and re-confirm emptiness inside the lock.
		let beforeBindings = new Map<string, string>();
		let promotedChildDepartments: string[] = [];
		try {
			commitRosterChangeForHost(host, (disk) => {
				beforeBindings = hooks.teamBindingMap(disk);
				if (!disk.departments.some((entry) => entry.name === department)) {
					throw new Error(`No department "${department}"; the roster was just changed concurrently, so this dissolve did not run`);
				}
				if (membersOf(disk, department).length !== 0) {
					throw new Error(`Roster of "${department}" was just changed concurrently (it already has members); this dissolve did not run, please re-confirm the roster`);
				}
				const liveBacklog = handoverBacklogRefusal(host, department, "Suspend");
				if (liveBacklog) throw new Error(liveBacklog.message);
				promotedChildDepartments = childDepartments(disk, department).map((child) => child.name);
				const liveQueuedPools = queuedPoolTasksBlockingDepartment(host, disk, department);
				if (liveQueuedPools.length > 0) {
					throw new Error(queuedPoolTasksRefusalMessage("Suspend", department, liveQueuedPools));
				}
				dissolveDepartment(disk, department);
			});
		} catch (error) {
			return { ok: false, message: (error as Error).message };
		}
		await hooks.refreshDissolvedChildDepartments(promotedChildDepartments, beforeBindings);
		removeDepartmentBoard(host.paths, department);
		removeDepartmentBoardSnapshot(host.paths, department);
		host.onChange();
		const worktreeNotice = dissolvedWorktreeNotice(host, department);
		return {
			ok: true,
			message: `Dissolved empty department "${department}"${worktreeNotice ? `\n⚠ ${worktreeNotice}` : ""}`,
			messageZh: `已解散空部门「${department}」${worktreeNotice ? `\n⚠ ${worktreeNotice}` : ""}`,
		};
	}
	const firedAt = Date.now();
	const deadline = firedAt + RECALL_WINDOW_MS;
	// Like fire: concurrent changes during the stop are all stopped by "in-lock re-read + generation re-validation".
	const generations = names.map((name) => ({ name, generation: host.team.members[name]?.generation ?? 1 }));
	const archives = names.map((name) => {
		const member = host.team.members[name];
		if (!member) throw new Error(`unknown member: ${name}`);
		// Compute only, never write: as with fire, persisting happens in the finish callback.
		return collectArchiveForHost(host, member, "suspend", firedAt, deadline);
	});
	let beforeBindings = new Map<string, string>();
	let promotedChildDepartments: string[] = [];
	const out = await stopMemberWorkForHost(host, names, (stopped, assigned, targets, markCommitted) => {
		let fired: Member[] = [];
		let manager: string | undefined;
		let removedStopped: UnifiedTaskRecord[] = [];
		const cleanup = commitRosterChangeForHost(host, (disk) => {
			beforeBindings = hooks.teamBindingMap(disk);
			const current = membersOf(disk, department);
			if (current.length !== names.length || current.some((member) => !names.includes(member.name))) {
				throw new Error(`Roster of "${department}" changed; please re-confirm the dissolve list`);
			}
			for (const target of generations) {
				const live = disk.members[target.name];
				if (!live || (live.generation ?? 1) !== target.generation) {
					throw new Error(`Roster changed: ${target.name} is now a different generation; this dissolve did not run`);
				}
			}
			// Like fire: ledger cleanup happens in afterSave (in-lock, after `saveTeamNow`).
			const deptRec = disk.departments.find((entry) => entry.name === department);
			manager = deptRec?.manager;
			const deptTemp = deptRec?.temporary === true;
			const liveQueuedPools = queuedPoolTasksBlockingDepartment(host, disk, department);
			if (liveQueuedPools.length > 0) {
				throw new Error(queuedPoolTasksRefusalMessage("Suspend", department, liveQueuedPools));
			}
			promotedChildDepartments = childDepartments(disk, department).map((child) => child.name);
			fired = fireMembers(disk, host.paths, names);
			for (const member of fired) {
				addRecall(disk, member, "suspend", {
					now: firedAt,
					windowMs: RECALL_WINDOW_MS,
					...(deptTemp ? { departmentTemporary: true } : {}),
				});
			}
			dissolveDepartment(disk, department);
		}, () => {
			removedStopped = clearStoppedLedgerForHost(host, stopped, assigned);
		});
		markCommitted();
		flushStoppedTaskHistoryForHost(host, removedStopped, "department dissolved; task stopped");
		const postCommitWarnings: string[] = [];
		const boardRead = readDepartmentBoardResult(host.paths, department);
		const boardContent = boardRead.warning ? "" : boardRead.text;
		let archive: string | undefined;
		try {
			archive = writeDepartmentArchive(
				host.paths,
				department,
				flushArchivesForHost(host, archives),
				note || "department dissolved; all members on temporary leave",
				{ board: boardRead.warning ?? boardContent },
			);
		} catch (error) {
			// Post-commit archive write failure is a wrap-up warning: the roster is already final, so the remaining teardown
			// (handover barrier, tracker drop, context broadcast) and the waiter notification must still run.
			postCommitWarnings.push(`failed to write department archive: ${(error as Error).message}`);
		}
		try {
			if (boardContent.trim()) {
				saveDepartmentBoardSnapshot(host.paths, department, boardContent, deadline);
			} else {
				removeDepartmentBoardSnapshot(host.paths, department);
			}
		} catch (error) {
			postCommitWarnings.push(`failed to persist department board snapshot: ${(error as Error).message}`);
		}
		if (boardRead.warning) {
			// When the board is unreadable (permission denied / error placeholder), never store the warning text as the recall snapshot, and never delete the original file and lose manual recovery.
			postCommitWarnings.push(boardRead.warning);
		} else {
			removeDepartmentBoard(host.paths, department);
		}
		const worktreeNotice = dissolvedWorktreeNotice(host, department);
		if (worktreeNotice) postCommitWarnings.push(worktreeNotice);
		if (manager) {
			try {
				vacateDepartment(host.paths, department, manager);
			} catch (error) {
				postCommitWarnings.push(`failed to register vacancy of "${department}" in the handover book: ${(error as Error).message}`);
			}
		}
		for (const member of fired) {
			host.handoverWaitBarrier(member.name, member.department);
			host.memberSnapshots.delete(member.name);
			host.wfChangesTracker?.reset(member.name);
			host.pool.forget(member.name);
			host.tracker.drop(member.name);
		}
		const firedNames = new Set(fired.map((m) => m.name));
		// Reclaim any experimental scratch worktrees left behind by members leaving the active roster.
		host.worktrees.cleanupScratchWorktrees((entry) => Boolean(entry.owner && firedNames.has(entry.owner)));
		host.emitViz({
			kind: "roster_event",
			action: "fired",
			names: [...firedNames],
			actor: "boss",
			actorLabel: "boss",
			details: fired.map((m) => ({ name: m.name, codename: m.codename, role: m.role, department: m.department })),
			note: `dissolve "${department}"`,
		});
		// Ledger cleanup happens only in `clearStoppedLedger` (in-lock, after the roster commit, precisely by snapshot identity):
		// rescanning by target name here would unconditionally wipe records rewritten inside the stop window (and wipe others' new work).
		host.broadcastMemberContexts(false);
		host.onChange();
		const list = fired.map((member) => `${member.codename}(${member.name})`).join(", ");
		// Like fire: hand the identities back so the caller can remove pause snapshots. The third point is "the ones actually hit on the pre-stop roster":
		// if the caller looked them up by department name via `locate`, the two lookups would diverge in the codename-reassignment window and remove others' entries.
		return {
			ok: true,
			targets,
			message: [
				`Dissolved "${department}"; ${list} put on temporary leave together (stopped running work${stopped.size ? `, cancelled ${stopped.size} task(s)` : ""})`,
				...(archive ? [`Archived: ${archive}`] : []),
				`Whole department can be recalled within ${Math.round(RECALL_WINDOW_MS / 60000)} min: /ordon recall --dept ${department}; otherwise members leave automatically.`,
				...(cleanup ? [`⚠ Ledger cleanup incomplete (roster already applied; late/stale tasks may still sit in the ledger): ${cleanup.message}`] : []),
				...postCommitWarnings.map((w) => `⚠ ${w}`),
			].join("\n"),
			messageZh: [
				`已解散「${department}」，${list} 一起暂离（停掉在跑的活${stopped.size ? `，取消 ${stopped.size} 条任务` : ""}）`,
				...(archive ? [`归档：${archive}`] : []),
				`${Math.round(RECALL_WINDOW_MS / 60000)} 分钟内可整部门召回：/ordon recall --dept ${department}；逾期自动离职。`,
				...(cleanup ? [`⚠ 账本清理未完成（花名册已生效，晚到/残留的工单可能仍挂在账本里）：${cleanup.message}`] : []),
				...postCommitWarnings.map((w) => `⚠ ${w}`),
			].join("\n"),
			...(archive ? { archive } : {}),
		};
	}).catch((error: Error) => ({ ok: false, message: error.message }));
	if (out.ok) await hooks.refreshDissolvedChildDepartments(promotedChildDepartments, beforeBindings);
	return out;
}

/**
 * `recall()`'s in-lock commit: isomorphic to `commitRosterChange` (re-read the latest roster inside the lock, sync memory outside it),
 * but the **persist timing is left to `apply`**.
 *
 * Two kinds of recall outcome must be persisted together with the same disk copy read: really putting members back, and "the recall did not succeed
 * but an overdue record was cleaned". So it cannot reuse `commitRosterChange`'s unconditional `saveTeamNow` after `apply`,
 * nor can overdue cleanup be left outside the lock for a separate `save()` — that is exactly the window swallowed in reverse by `mergeTeam`'s stale merge.
 *
 * An `apply` error abandons the whole call (nothing written inside the lock); memory is not synced outside it; **only** synchronous code may run inside the lock.
 */
function commitRecall(host: RuntimeHost, apply: (disk: Team) => void, warnings?: string[]): void {
	const paths = host.paths;
	const next = withStateLock(paths, () => {
		const disk = loadTeam(paths, warnings);
		apply(disk);
		return disk;
	});
	Object.assign(host.team, next);
	host.markRosterSaved();
}

export async function recallForHost(
	host: RuntimeHost,
	hooks: Pick<
		RecallHooks,
		"teamBindingMap" | "changedBindingNames" | "refreshSubordinateBindings" | "deliverHandover" | "handoverSummary"
	>,
	target: string,
	options: { department?: boolean } = {},
): Promise<{
	ok: boolean;
	message: string;
	/** The original Chinese receipt text before migration (CLI human-visible side only; the model side strips it via `stripMessageZh`). */
	messageZh?: string;
}> {
	host.reload();
	const paths = host.paths;
	const maxTeamSize = host.config.maxTeamSize;
	let failure: string | undefined;
	const restored: Member[] = [];
	const revivedDepartments: string[] = [];
	const recallStartedAt = Date.now();
	let beforeBindings = new Map<string, string>();
	const warnings: string[] = [];
	try {
		commitRecall(host, (disk) => {
			// Overdue cleanup, budget check, putting members back, session-file recompute and persisting are all done inside the same lock against the same latest roster:
			// changing memory and then `save()` would take the stale merge, and the tombstone on disk would delete just-recalled members in reverse.
			const expired = expireRecalls(disk);
			const departmentTarget = target.trim();
			const wanted = options.department
				? recallsOf(disk).filter((entry) => departmentOf(entry.member) === departmentTarget)
				: recallsOf(disk).filter((entry) => entry.name === target || entry.member.codename === target);
			if (wanted.length === 0) {
				const why =
					expired.length > 0
						? ` (the ${Math.round(RECALL_WINDOW_MS / 60000)} min recall window has passed for ${expired.map((e) => e.name).join(", ")}; they left automatically)`
						: "";
				failure = `No member to recall "${target}"${why}`;
				// Overdue archiving is itself a real change: it must be persisted even when this recall failed (existing behavior).
				if (expired.length > 0) saveTeamNow(paths, disk);
				return;
			}
			const active = Object.keys(disk.members).length;
			if (active + wanted.length > maxTeamSize) {
				failure = `Recall would exceed the hard active limit ${maxTeamSize} (currently ${active}, recalling ${wanted.length})`;
				if (expired.length > 0) saveTeamNow(paths, disk);
				return;
			}
			if (options.department) {
				const names = [...new Set(wanted.map((entry) => departmentOf(entry.member)).filter(Boolean))];
				for (const name of names) {
					reviveDepartment(disk, name);
					if (!disk.departments.some((dept) => dept.name === name)) {
						const isTempDept = wanted.some(
							(entry) => departmentOf(entry.member) === name && entry.departmentTemporary === true,
						);
						disk.departments.push({ name, manager: "", members: [], ...(isTempDept ? { temporary: true } : {}) });
						revivedDepartments.push(name);
					}
				}
			}
			beforeBindings = hooks.teamBindingMap(disk);
			const ordered = [...wanted].sort((a, b) => Number(b.member.role === "manager") - Number(a.member.role === "manager"));
			for (const entry of ordered) {
				// Legacy temporary-department recall snapshots may omit the member's `temporary` flag (the recall entry
				// carries `departmentTemporary: true` instead): normalize them so whole-department recall still restores
				// into a recreated temporary department while direct recall of a non-temporary snapshot stays refused.
				const dept = entry.member.department ? departmentBy(disk, entry.member.department) : undefined;
				if (options.department && dept?.temporary && entry.departmentTemporary === true && entry.member.temporary !== true) {
					entry.member = { ...entry.member, temporary: true };
				}
				restored.push(restoreMember(disk, entry));
			}
			// A manual recall revives the member/department explicitly: a stale hold marker from before the leave must not purge it on the next sweep.
			for (const member of restored) {
				delete member.autoReleasePending;
				const dept = member.department ? departmentBy(disk, member.department) : undefined;
				if (dept?.autoReleasePending) delete dept.autoReleasePending;
			}
			// The restore turn and the post-restart load must use the same session file: apply the same normalization
			// (including legacy `sessions/...` adoption, ambiguous/escape refusal and the fail-closed unavailable marker)
			// to the copy about to be written, otherwise a legacy recall snapshot points at a fresh empty canonical file
			// while its old transcript stays orphaned.
			for (const member of restored) {
				normalizeMemberSessionFile(disk, paths, member, { warnings });
			}
			saveTeamNow(paths, disk);
		}, warnings);
	} catch (error) {
		return { ok: false, message: (error as Error).message };
	}
	for (const warning of warnings) host.onWarning(warning);
	if (failure) return { ok: false, message: failure };
	// For whole-department recall of a department just restored, restore the original department board from the pause snapshot (before wire / broadcastMemberContexts, so members see it immediately).
	for (const name of revivedDepartments) {
		const existingBoard = readDepartmentBoardResult(paths, name);
		if (existingBoard.warning || existingBoard.text.trim()) continue;
		const snapshot = takeDepartmentBoardSnapshot(paths, name, recallStartedAt);
		if (snapshot !== undefined) writeDepartmentBoard(paths, name, snapshot);
	}
	for (const member of restored) {
		host.wire(member);
		host.tracker.markAlive(member.name);
		host.tracker.hydrateMember(member);
	}
	if (restored.length > 0) {
		host.emitViz({
			kind: "roster_event",
			action: "recalled",
			names: restored.map((m) => m.name),
			actor: "boss",
			actorLabel: "boss",
			details: restored.map((m) => ({ name: m.name, codename: m.codename, role: m.role, department: m.department })),
		});
		host.broadcastMemberContexts(false);
	}
	host.onChange();
	const who = restored.map((m) => `${m.codename}(${m.name})`).join("、");
	const direct = restored.filter((m) => !m.department).map((m) => m.codename);
	const depts = [...new Set(restored.map((m) => m.department).filter(Boolean))] as string[];
	const hints: string[] = [];
	const hintsZh: string[] = [];
	for (const name of depts) {
		const dept = host.team.departments.find((d) => d.name === name);
		if (dept && !dept.manager) {
			hints.push(`"${name}" has no manager yet: /ordon dept lead ${name} <member>`);
			hintsZh.push(`「${name}」还没有部长：/ordon dept lead ${name} <成员>`);
		}
	}
	const head =
		direct.length > 0
			? `Recalled ${who} (original codename and session; original department not restored, now boss direct)`
			: `Recalled ${who} (original department, codename and session restored)`;
	const headZh =
		direct.length > 0
			? `已召回 ${who}（原代号、原会话；原部门未恢复，现在直属 boss）`
			: `已召回 ${who}（恢复原部门、原代号、原会话）`;
	for (const member of restored) {
		if (member.role !== "manager" || !member.department) continue;
		const dept = host.team.departments.find((d) => d.name === member.department);
		if (!dept || dept.manager !== member.name) continue;
		await host.reconcileHomeBinding(member.name);
		const delivered = await hooks.deliverHandover(dept.name);
		const summary = hooks.handoverSummary(dept.name, delivered);
		if (summary) {
			hints.push(`「${dept.name}」${summary}`);
			hintsZh.push(`「${dept.name}」${summary}`);
		}
	}
	if (restored.length > 0) {
		const recalledDepartments = [...new Set(restored.map((member) => member.department).filter(Boolean))] as string[];
		await hooks.refreshSubordinateBindings(
			hooks.changedBindingNames(
				recalledDepartments,
				beforeBindings,
				restored.map((member) => member.name),
			),
		);
		host.reconcileDependentTasks();
	}
	return { ok: true, message: [head, ...hints].join("\n"), messageZh: [headZh, ...hintsZh].join("\n") };
}
