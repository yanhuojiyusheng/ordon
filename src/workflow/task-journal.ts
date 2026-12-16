import { createHash } from "node:crypto";
import { lstatSync, type Stats } from "node:fs";
import { join } from "node:path";
import { acquireProjectLock, withStateLock } from "../project/lock.js";
import { assertSafeName, memberPathInside, reportFile, reportFileIfInside, type StewardPaths } from "../project/paths.js";
import {
	readTaskLedger,
	readTaskLedgerState,
	writeTaskLedger,
	type LegacyAssignedRead,
	type UnifiedTaskRecord,
} from "./task-store.js";
import type { ContextMode } from "../rack/rack-protocol.js";
import type { WriteScopeEntry } from "./brief.js";
import type { WorktreeRecord } from "./worktree.js";

/* Task body and the reporting relationship captured at dispatch time. */
export interface PendingTask {
	target: string;
	text: string;
	assigner?: string;
	assignerGeneration?: number;
	assignerDepartment?: string;
	isolate?: boolean;
	readOnly?: boolean;
	contextMode?: ContextMode;
	files?: string[];
	writeScope?: WriteScopeEntry[];
}

export interface TaskStart {
	at: number;
	worktree?: Pick<WorktreeRecord, "path" | "createdAt">;
}

/* Stores unfinished tasks in dispatch order. Model waiting and its timing live only in memory. */
export interface StoredTask extends PendingTask {
	sessionId: string;
	taskId: string;
	sender: string;
	generation: number;
	acceptedAt: number;
	started?: TaskStart;
 /* Conversation body injected when reworking an isolated task (replaces the "new task" trigger sentence). */
	reworkPrompt?: string;
 /* Existing worktree record reused when reworking an isolated task. */
	reworkWorktree?: WorktreeRecord;
 /* stat signature of the pre-existing report file before the rework starts; tells the first-round report apart from the rework settlement report. */
	priorReportKey?: string;
}

/**
 * lstat of the report path: only a readable regular file counts as a report.
 *
 * Returns `undefined` when `reportPath` is occupied by a directory or is a symlink pointing elsewhere - a report is a
 * regular file produced by `writeFile + renameSync`; a directory's ino/mtime/size can also masquerade as "the report was updated",
 * so trusting it would settle a still-running turn as delivered. `lstat` does not follow links, so links do not count either.
 */
function reportFileStat(path: string): Stats | undefined {
	try {
		const stat = lstatSync(path);
		return stat.isFile() ? stat : undefined;
	} catch {
		return undefined;
	}
}

/* One report snapshot: the same lstat both proves "a readable regular file exists" and yields the key plus the mtime. */
export interface ReportSnapshot {
	key: string;
	mtimeMs: number;
}

/**
 * Single lstat snapshot of the report path; a directory, a symlink or a failed stat all yield `undefined`.
 *
 * Settlement detection must use only this one snapshot: verifying existence and then statting again for the key opens a window -
 * if the file vanishes between the two stats, the second yields `"missing"`, which compares against the old `priorReportKey` as "settled".
 */
export function reportSnapshot(path: string): ReportSnapshot | undefined {
	const stat = reportFileStat(path);
	if (!stat) return undefined;
	return { key: `${stat.ino}:${stat.mtimeMs}:${stat.size}`, mtimeMs: stat.mtimeMs };
}

/* Cheap stat signature of the report file (`writeFile + renameSync` swaps the inode every time); directory/link/stat failure yield `"missing"`. */
export function reportStatKey(path: string): string {
	return reportSnapshot(path)?.key ?? "missing";
}

/**
 * Decides whether an in-flight task has already written this round's settlement report. Rework tasks may keep the first-round report until the file changes.
 *
 * Older ledgers (merge/window branches that only wrote `reworkPrompt`) carry no `priorReportKey` baseline: there the report write
 * time is compared against this round's start time - a report older than the start must be the stale report of the previous round (so rework is still
 * needed); anything newer means this round already reported and must not be restored as in flight by `resumeTasks`.
 */
/** Verify that a persisted `reportPath` still resolves strictly inside the team's `members/`, `deliverables/`, or legacy `reports/` roots. */
function isContainedReportPath(paths: StewardPaths, candidate: string): boolean {
	if (memberPathInside(paths, candidate)) return true;
	if (memberPathInside({ root: paths.root, members: join(paths.root, "deliverables") }, candidate)) return true;
	if (memberPathInside({ root: paths.root, members: join(paths.root, "reports") }, candidate)) return true;
	return false;
}

function resolveReadableReportPath(
	paths: StewardPaths,
	persistedPath: string | undefined,
	taskId: string,
	target?: string,
	generation?: number,
): string | undefined {
	if (persistedPath) {
		return isContainedReportPath(paths, persistedPath) ? persistedPath : undefined;
	}
	return reportFileIfInside(paths, taskId, target, generation);
}

export function isTaskReportSettled(
	paths: StewardPaths,
	task: Pick<
		StoredTask,
		"taskId" | "reworkPrompt" | "reworkWorktree" | "priorReportKey" | "acceptedAt" | "started"
	> & Partial<Pick<StoredTask, "target" | "generation">> & { reportPath?: string },
): boolean {
	const file = resolveReadableReportPath(
		paths,
		task.reportPath,
		assertSafeName(task.taskId, "task id"),
		task.target,
		task.generation,
	);
	// Read-side degradation: an escaped member directory (or persisted reportPath symlinked outside team roots) means the report
	// path cannot even be trusted, so settlement cannot be proven - answer false instead of reading outside or aborting.
	// The write side stays strict (see the `reportPath: reportFile(...)` in `startTask`).
	if (!file) return false;
 // Only one lstat snapshot: it proves "a readable regular file exists" and yields key/mtime at once, so the file cannot vanish between two stats and
 // turn "missing" into "settled" against a stale priorReportKey.
	const snap = reportSnapshot(file);
	if (!snap) return false;
	if (task.reworkPrompt || task.reworkWorktree) {
		if (task.priorReportKey) return snap.key !== task.priorReportKey;
		return snap.mtimeMs > (task.started?.at ?? task.acceptedAt);
	}
	return true;
}

/**
 * Delivered, awaiting review: the member registered delivery via `report(done)` (the ledger row flips to `pending_review`).
 *
 * `run` / `worktreeClaim` on such a row can only be **unreclaimed leftover credentials**: registering delivery and reaping are two steps, and skipping either
 * (reporting right after a rework round started but before it ran, reaping refused by attribution, ...) leaves them on the row. They must never be used as "in flight" again - otherwise
 * merge/drop/prune stay permanently refused with "task X is still running", and a restart makes `resumeTasks` treat the interrupted round as unsettled and rerun it.
 *
 * Why look at "a report file exists on disk" instead of its recency: `isTaskReportSettled` answers "did the settlement report land **this round**";
 * a rework round whose report was never refreshed is exactly always-false, while the reviewer can already use `lastReportText` to decide rework vs closeout.
 * But "there is no report file at all" is a different story - settlement was interrupted (the write failed or an abort left it unwritten), so it must stay in flight and let
 * `resumeTasks` redo one report-writing round; it cannot be treated as delivered.
 */
export function isDeliveredAwaitingReview(
	paths: StewardPaths,
	rec: Pick<UnifiedTaskRecord, "state" | "reportedDone" | "taskId"> &
		Partial<Pick<UnifiedTaskRecord, "reportPath" | "target" | "generation">>,
): boolean {
	if (rec.state !== "pending_review" || rec.reportedDone !== true) return false;
	const file = resolveReadableReportPath(paths, rec.reportPath, rec.taskId, rec.target, rec.generation);
	// An escaped member directory or out-of-bounds persisted reportPath cannot prove the report landed; never throw or follow it.
	return file !== undefined && reportSnapshot(file) !== undefined;
}

function toStoredTask(rec: UnifiedTaskRecord): StoredTask | undefined {
	const run = rec.run;
	if (!run?.sessionId) return undefined;
	return {
		taskId: rec.taskId,
		target: rec.target,
		text: rec.text,
		...(rec.assigner && rec.assigner !== "boss" ? { assigner: rec.assigner } : {}),
		...(rec.assignerGeneration !== undefined ? { assignerGeneration: rec.assignerGeneration } : {}),
		...(rec.assignerDepartment !== undefined ? { assignerDepartment: rec.assignerDepartment } : {}),
		...(run.isolate ? { isolate: true } : {}),
		...(run.readOnly || rec.readOnly ? { readOnly: true } : {}),
		...(run.contextMode ? { contextMode: run.contextMode } : rec.contextMode ? { contextMode: rec.contextMode } : {}),
		...(run.files?.length ? { files: run.files } : {}),
		...(run.writeScope?.length ? { writeScope: run.writeScope } : rec.brief?.writeScope?.length ? { writeScope: rec.brief.writeScope } : {}),
		sessionId: run.sessionId,
		sender: run.sender,
		generation: run.generation ?? rec.generation ?? 1,
		acceptedAt: run.acceptedAt,
		...(run.started ? { started: run.started } : {}),
		...(run.reworkPrompt ? { reworkPrompt: run.reworkPrompt } : {}),
		...(run.reworkWorktree ? { reworkWorktree: run.reworkWorktree } : {}),
		...(run.priorReportKey ? { priorReportKey: run.priorReportKey } : {}),
	};
}

export function readTasks(paths: StewardPaths, options: { onWarning?: (message: string) => void } = {}): StoredTask[] {
	const ledger = readTaskLedger(paths);
	const out: StoredTask[] = [];
	for (const rec of ledger.values()) {
		const stored = toStoredTask(rec);
		if (!stored) continue;
		// Validate both persisted and lazily-derived report paths against team storage roots so a later symlink swap on
		// `members/<dir>` cannot trick readTasks into lstat'ing an outside file or aborting startup.
		const reportPath = resolveReadableReportPath(paths, rec.reportPath, rec.taskId, rec.target, rec.generation);
		if (!reportPath) {
			options.onWarning?.(
				`task ${rec.taskId} has no usable report path: the member directory resolves outside the members root; dropping it from the in-flight list instead of aborting the ledger read`,
			);
			continue;
		}
		if (!isDeliveredAwaitingReview(paths, { ...rec, reportPath }) && !isTaskReportSettled(paths, { ...stored, reportPath })) out.push(stored);
	}
	return out;
}

/**
 * Clears one in-flight execution credential (the `run` snapshot plus the `worktreeClaim` left by a sessionId-less rework registration).
 *
 * Both are two landing spots of the same credential and must be cleared together: otherwise the old active row keeps blocking
 * prune / merge / drop forever through the leftover credential (zombie protection). Report, failure, stop, recovery cleanup and closeout all come here.
 */
export function clearTaskRun(rec: Pick<UnifiedTaskRecord, "run" | "worktreeClaim">): boolean {
	let changed = false;
	if (rec.run !== undefined) {
		delete rec.run;
		changed = true;
	}
	if (rec.worktreeClaim !== undefined) {
		delete rec.worktreeClaim;
		changed = true;
	}
	return changed;
}

export function updateTasks(paths: StewardPaths, update: (tasks: StoredTask[]) => StoredTask[]): void {
	withStateLock(paths, () => {
  // Read-then-write inside one lock: hand the credentials read from the old pack plus the migrated list to the write side;
  // only after a complete merge may the old pack be cleaned up, and deleted rows never get a fresh marker.
		let legacyRead: LegacyAssignedRead | undefined;
		const state = readTaskLedgerState(paths, {
			onLegacyRead: (read) => {
				legacyRead = read;
			},
		});
		const ledger = state.tasks;
		const current: StoredTask[] = [];
		for (const rec of ledger.values()) {
			const stored = toStoredTask(rec);
			if (stored && !isDeliveredAwaitingReview(paths, rec) && !isTaskReportSettled(paths, { ...stored, reportPath: rec.reportPath })) current.push(stored);
		}
		const next = update(current);
		const nextMap = new Map(next.map((task) => [task.taskId, task]));

		for (const [taskId, rec] of [...ledger]) {
			if (!rec.run?.sessionId) continue;
			if (nextMap.has(taskId)) continue;
   // A row that never reached pending_review, was not reported and has no delivery text is kept when this round's report already landed (see below), otherwise the snapshot is dropped outright;
   // otherwise clear only the run snapshot and keep the pending-review task.
			if (rec.state !== "pending_review" && !rec.reportedDone && !rec.lastReportText) {
				// Crash window: this round's report is already on disk, yet the ledger never recorded the submission (a member may write `reports/<id>.md`
				// itself before `report(done)` lands). Deleting the row drops the ticket for good - no task-history, no metric, nothing left for
				// `finish_task` to accept - so keep it visible as pending_review and drop only the credential. `readTasks` filters the same way
				// (`isTaskReportSettled`), so recovery never re-runs the round and never delivers a second receipt.
				const stored = toStoredTask(rec);
				if (stored && isTaskReportSettled(paths, { ...stored, reportPath: rec.reportPath })) {
					rec.state = "pending_review";
					clearTaskRun(rec);
				} else {
					ledger.delete(taskId);
				}
			} else {
				clearTaskRun(rec);
			}
		}

		for (const task of next) {
			const existing = ledger.get(task.taskId);
			const run = {
				sessionId: task.sessionId,
				sender: task.sender,
				generation: task.generation,
				acceptedAt: task.acceptedAt,
				...(task.started ? { started: task.started } : {}),
				...(task.isolate ? { isolate: true } : {}),
				...(task.readOnly ? { readOnly: true } : {}),
				...(task.files?.length ? { files: task.files } : {}),
				...(task.reworkPrompt ? { reworkPrompt: task.reworkPrompt } : {}),
				...(task.reworkWorktree ? { reworkWorktree: task.reworkWorktree } : {}),
				...(task.priorReportKey ? { priorReportKey: task.priorReportKey } : {}),
			};
			if (existing) {
				existing.generation = task.generation;
				existing.run = run;
    // After the member session continues, the `run` snapshot is the credential itself, so the directory claim from the sessionId-less era is dropped.
				delete existing.worktreeClaim;
			} else {
				ledger.set(task.taskId, {
					taskId: task.taskId,
					target: task.target,
					assigner: task.assigner ?? "boss",
					assignerLabel: task.sender || task.assigner || "boss",
					...(task.assignerDepartment !== undefined ? { assignerDepartment: task.assignerDepartment } : {}),
					...(task.assignerGeneration !== undefined ? { assignerGeneration: task.assignerGeneration } : {}),
					text: task.text,
					state: "active",
					// Write path: this stays strict on purpose. Registering a task row for an escaped member directory must refuse
					// (unlike the read side, which degrades: `reportFileIfInside` in `isTaskReportSettled`/`isDeliveredAwaitingReview`
					// and `readTasks`), because a silently degraded row would let later reads believe a report exists elsewhere.
					reportPath: reportFile(paths, task.taskId, task.target, task.generation),
					createdAt: task.acceptedAt,
					generation: task.generation,
					run,
				});
			}
		}

		writeTaskLedger(paths, ledger, {
			...(legacyRead ? { legacyRead } : {}),
			legacyMigrated: state.legacyMigrated,
   // Credential-free orphans (present in the old pack, absent from the main table, unknown to closeout history) must be handed back verbatim on write: dropping them makes the write side read
   // an empty list from the "v2 header re-read" and, combined with this call's `legacyRead` credential, stamp them `legacyMigrated`
   // and delete the old pack (taking the orphans' only repair evidence with it) - that step is irreversible.
			...(state.legacyUnverified.length > 0 ? { legacyUnverified: state.legacyUnverified } : {}),
		});
	});
}

/* A foreground session can only be taken over by one Pi instance. Released once the rack has exited. */
export function lockTaskSession(paths: StewardPaths, sessionId: string): () => void {
	const key = createHash("sha256").update(sessionId).digest("hex");
	return acquireProjectLock(join(paths.locks, `session-${key}.sqlite`), "exclusive");
}
