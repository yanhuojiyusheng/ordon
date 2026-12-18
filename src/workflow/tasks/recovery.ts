import { existsSync, readFileSync } from "node:fs";
import { basename, relative } from "node:path";
import { departmentBy, actingSuperiorOfDepartment } from "../../team/department.js";
import { reportFile } from "../../project/paths.js";
import { formatAcceptanceCard, type TaskAcceptanceState } from "../acceptance.js";
import { computeIntegrationDrift } from "../acceptance-runner.js";
import { applyReviewVerdictToSubject } from "../delivery/submission.js";
import { parseReviewVerdict } from "../deliverable.js";
import { profileStorageOf, recordMemberTaskCompletion } from "../member-profile.js";
import { summarizeReceipt } from "../report.js";
import {
	isRuntimeInstanceActive,
	type AssignedTaskRecord,
	type QueuedTask,
	type ReloadTask,
	type RuntimeHost,
} from "../runtime-types.js";
import { appendTaskHistory } from "../task-history.js";
import {
	clearTaskRun,
	isTaskReportSettled,
	lockTaskSession,
	readTasks,
	reportSnapshot,
} from "../task-journal.js";
import { readTaskLedger, type WorktreeClaim } from "../task-store.js";
import type { UsageSnapshot } from "../task-usage.js";
import { summarizeTaskProfileMetrics } from "./query.js";
import { isDepartmentWorktree } from "../worktree.js";
import { RowVanished, type MutateAssignedTasksFn } from "./shared.js";

/** A Linux zombie process (Z/X) has finished running yet `kill(pid, 0)` still returns 0, so it is judged as exited. */
function isLinuxZombieProcess(pid: number): boolean {
	if (process.platform !== "linux") return false;
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const rparen = stat.lastIndexOf(")");
		if (rparen === -1) return false;
		const state = stat.slice(rparen + 2, rparen + 3);
		return state === "Z" || state === "X";
	} catch {
		return false;
	}
}

/**
 * Liveness check of a claim's owner.
 *
 * - Same process with `ownerInstanceId`: leftovers of this instance itself that are not in `keep` (`selfInstanceId` match), or stopped instances → cleaned up as finished;
 *   another instance in the same process that is still alive → treated as alive, never cleaned up by mistake.
 * - Same process without `ownerInstanceId` (old ledger or a hand-made fixture): conservatively kept as alive.
 * - Cross-process: `kill(pid, 0)` still hits (including `EPERM`) and it is not a Linux zombie → treated as alive; `ESRCH` or a zombie state counts as exited.
 * - Old records lacking a valid `ownerPid` are cleaned up as orphans under the old semantics.
 */
function claimOwnerAlive(claim: WorktreeClaim | undefined, selfInstanceId?: string): boolean {
	const pid = claim?.ownerPid;
	if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
	if (pid === process.pid) {
		if (!claim?.ownerInstanceId) return true;
		if (selfInstanceId && claim.ownerInstanceId === selfInstanceId) return false;
		return isRuntimeInstanceActive(claim.ownerInstanceId);
	}
	try {
		process.kill(pid, 0);
		return !isLinuxZombieProcess(pid);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

export interface RecoveryHooks {
	mutateAssignedTasks: MutateAssignedTasksFn;
	ensureActiveUsageBuckets(memberName: string, generation: number, current: UsageSnapshot): void;
	registerTask(taskId: string, pending: QueuedTask, options?: { resume?: boolean }): void;
	queueTask(
		taskId: string,
		pending: QueuedTask,
		reportPath: string,
		options?: { requireExistingRow?: boolean },
	): Promise<void>;
	releaseQueueSlot(taskId: string, pending: QueuedTask): void;
	unresumedTaskIds: Set<string>;
}

/**
 * Release orphaned `worktreeClaim` entries that have no `run` and whose claimant is already gone; tasks still in handoff/pending,
 * and tasks whose claimant (`ownerPid`/`ownerInstanceId`) is still alive, must be kept.
 */
function releaseOrphanedWorktreeClaims(
	host: RuntimeHost,
	hooks: Pick<RecoveryHooks, "mutateAssignedTasks">,
	interrupted?: readonly ReloadTask[],
): void {
	const keep = new Set<string>((interrupted ?? []).map((task) => task.taskId));
	for (const taskId of host.pending.keys()) keep.add(taskId);
	const selfId = host.instanceId;
	const orphaned = (rec: { taskId: string; run?: unknown; worktreeClaim?: WorktreeClaim }): boolean =>
		Boolean(rec.worktreeClaim) && !rec.run && !keep.has(rec.taskId) && !claimOwnerAlive(rec.worktreeClaim, selfId);
	// Scan without a lock first: with no candidates nothing is written, so the recovery entry does not raise a spurious write-failure warning.
	// On an unreadable ledger only this step is skipped (the ledger is read further below and the top-level resumeTasks reports the warning uniformly).
	let hasCandidate = false;
	try {
		hasCandidate = [...readTaskLedger(host.paths).values()].some(orphaned);
	} catch (error) {
		host.onWarning(`Task ledger unreadable; skipping orphaned worktree claim cleanup: ${(error as Error).message}`);
		return;
	}
	if (!hasCandidate) return;
	try {
		hooks.mutateAssignedTasks((tasks, markDirty) => {
			let changed = false;
			for (const rec of tasks.values()) {
				if (!orphaned(rec)) continue;
				clearTaskRun(rec);
				markDirty();
				changed = true;
			}
			return changed;
		});
	} catch (error) {
		host.onWarning(`Cleanup of orphaned worktree claims failed; the scene is preserved for the next recovery: ${(error as Error).message}`);
	}
}

/** Record the close-out history and member profile of an auto-closed explorer/review task recovered after a crash (once: the row is deleted in the same ledger write). */
function recordAutoClosedRecovery(host: RuntimeHost, closed: AssignedTaskRecord, reportPath: string): void {
	const target = closed.target;
	const member = host.team.members[target];
	const finishedAt = Date.now();
	const closedGen = closed.generation ?? member?.generation ?? 1;
	const closedReworkCount = closed.reworkCount ?? 0;
	const closedHasDeliverable = Boolean(
		closed.deliverablePath &&
		closed.reportPath === closed.deliverablePath &&
		existsSync(closed.deliverablePath),
	);
	const closedReportPath = closedHasDeliverable
		? closed.deliverablePath!
		: closed.reportPath && closed.reportPath !== closed.deliverablePath
			? closed.reportPath
			: existsSync(reportPath)
				? reportPath
				: reportFile(host.paths, closed.taskId, closed.target, closed.generation, host.team.members[closed.target]?.sessionFile);
	const closedTouched = closed.deliverableTouchedFiles?.length ? closed.deliverableTouchedFiles : undefined;
	const closedStartedAt = closed.startedAt ?? closed.run?.started?.at;
	try {
		appendTaskHistory(host.paths, {
			version: 1,
			taskId: closed.taskId,
			assigner: closed.assigner,
			assignerLabel: closed.assignerLabel,
			target,
			targetLabel: host.codenameOf(target),
			...(member?.role ? { targetRole: member.role } : {}),
			targetGeneration: closedGen,
			department: member?.department ?? closed.assignerDepartment ?? "",
			...(closed.assignerDepartment ? { assignerDepartment: closed.assignerDepartment } : {}),
			...(closed.title ? { title: closed.title } : {}),
			...(closed.parentTaskId ? { parentTaskId: closed.parentTaskId } : {}),
			...(closed.rootTaskId ? { rootTaskId: closed.rootTaskId } : {}),
			...(closed.reviewOf ? { reviewOf: closed.reviewOf } : {}),
			...(closed.followUpOf ? { followUpOf: closed.followUpOf } : {}),
			...(closed.findingRef ? { findingRef: closed.findingRef } : {}),
			...(closed.independent ? { independent: true } : {}),
			text: closed.text,
			outcome: "done",
			createdAt: closed.createdAt,
			...(closedStartedAt !== undefined ? { startedAt: closedStartedAt } : {}),
			...(closed.deliveredAt !== undefined ? { deliveredAt: closed.deliveredAt } : {}),
			...(closed.reviewStartedAt !== undefined ? { reviewStartedAt: closed.reviewStartedAt } : {}),
			...(closed.reviewFinishedAt !== undefined ? { reviewFinishedAt: closed.reviewFinishedAt } : {}),
			acceptedAt: finishedAt,
			finishedAt,
			durationMs: Math.max(0, finishedAt - closed.createdAt),
			closedBy: target,
			closedByLabel: host.codenameOf(target),
			reportPath: closedReportPath,
			...(closed.deliverableVersion !== undefined ? { deliverableVersion: closed.deliverableVersion } : {}),
			...(closed.deliverablePath ? { deliverablePath: closed.deliverablePath } : {}),
			reworkCount: closedReworkCount,
			...(closedTouched ? { touchedFiles: closedTouched } : {}),
			...(closed.plan ? { plan: closed.plan } : {}),
			summary: summarizeReceipt(closed.lastReportText ?? "", undefined, closed.taskId, basename(closedReportPath)),
		});
	} catch {
		// Best-effort history append.
	}
	try {
		const closedRole = member?.role;
		const closedFallbackDur = Math.max(0, finishedAt - (closedStartedAt ?? closed.createdAt));
		const closedMetrics = summarizeTaskProfileMetrics(host, closed.taskId, target, closedFallbackDur);
		const closedIsReview = Boolean(closed.reviewOf) || closedRole === "reviewer";
		recordMemberTaskCompletion(profileStorageOf(host.paths), {
			taskId: closed.taskId,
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

/**
 * Recovery parity for a linked review that closed while the subject sat in the acceptance pipeline: settle the subject
 * through the same shared entry point the live submission path uses (stage reviewing -> ready/blocked), then emit the
 * returned acceptance card to the acceptance owner.
 */
function settleRecoveredAcceptanceReview(
	host: RuntimeHost,
	rec: AssignedTaskRecord,
	verdictSource: string,
	reportPath: string,
): void {
	const subjectId = rec.reviewOf;
	if (!subjectId) return;
	const ledger = readTaskLedger(host.paths);
	const subject = ledger.get(subjectId);
	const st = subject?.acceptanceState;
	if (!subject || subject.state !== "pending_review" || !st) return;
	if (subject.deliverableVersion && st.forVersion !== subject.deliverableVersion) return;
	if (st.stage !== "reviewing") return;
	if (st.reviewTaskId && st.reviewTaskId !== rec.taskId) return;
	const verdict = subject.reviewVerdict?.reviewTaskId === rec.taskId ? subject.reviewVerdict : undefined;
	const reviewer = st.reviewer ?? verdict?.reviewer ?? rec.target;
	const settled = host.onLinkedReviewSettledForAcceptance({
		subjectTaskId: subjectId,
		reviewTaskId: rec.taskId,
		reviewer,
		reviewerLabel: host.codenameOf(reviewer),
		verdictStatus: verdict?.status ?? parseReviewVerdict(verdictSource),
		...(verdict?.summary ?? verdictSource ? { reviewSummary: verdict?.summary ?? verdictSource } : {}),
		...(verdictSource ? { reviewBody: verdictSource } : {}),
		reportPath: verdict?.reportPath ?? relative(host.paths.projectRoot, reportPath),
		skipAutoRework: true,
	});
	if (settled?.autoReworked) return;
	if (!settled?.cardText) {
		const liveLedger = readTaskLedger(host.paths);
		const liveSubject = liveLedger.get(subjectId);
		const liveState = liveSubject?.acceptanceState;
		// When the linked-review settlement only mutates acceptanceState (older blocked path), still emit the card so the
		// owner is not left without a decision notice after restart. Live path/he's interrupted-acceptance patch passes
		// cardText through onLinkedReviewSettledForAcceptance, in which case that authoritative text is used above.
		if (!liveSubject || !liveState || liveState.stage !== "blocked") return;
		emitRecoveredAcceptanceCard(
			host,
			subjectId,
			buildRecoveredAcceptanceCard(host, liveSubject, liveState),
			reviewer,
		);
		return;
	}
	emitRecoveredAcceptanceCard(host, subjectId, settled.cardText, reviewer);
}

function buildRecoveredAcceptanceCard(
	host: RuntimeHost,
	rec: AssignedTaskRecord,
	state: TaskAcceptanceState,
): string {
	const wt = host.worktreeOf(rec.taskId);
	const hasWorktree = Boolean(wt && !isDepartmentWorktree(wt));
	let targetDir = host.cwd;
	if (wt && !isDepartmentWorktree(wt)) {
		const deptName = host.resolveWorktreeDepartment(wt);
		const deptWt = deptName ? host.departmentWorktreeOf(deptName) : undefined;
		if (deptWt && existsSync(deptWt.path)) targetDir = deptWt.path;
	}
	const driftReport = computeIntegrationDrift({
		worktreePath: hasWorktree ? wt?.path : undefined,
		targetDir,
		state,
		...(hasWorktree && wt?.base ? { baseBranch: wt.base } : {}),
		...(rec.deliverableTouchedFiles ? { taskFiles: rec.deliverableTouchedFiles } : {}),
		...(rec.brief?.writeScope ? { writeScope: rec.brief.writeScope } : {}),
	});
	return formatAcceptanceCard({
		taskId: rec.taskId,
		...(rec.title ? { title: rec.title } : {}),
		target: rec.target,
		targetLabel: host.codenameOf(rec.target),
		version: state.forVersion,
		hasWorktree,
		...(rec.deliverableDiffStat ? { diffStat: rec.deliverableDiffStat } : {}),
		...(rec.deliverableDecision ? { decision: rec.deliverableDecision } : {}),
		state,
		driftText: driftReport.summary,
		driftReport,
		...(rec.deliverablePath ? { deliverableRelPath: relative(host.cwd, rec.deliverablePath) } : {}),
		...(state.reviewer ? { reviewerLabel: host.codenameOf(state.reviewer) } : {}),
	});
}

function emitRecoveredAcceptanceCard(host: RuntimeHost, subjectId: string, cardText: string, reviewer: string): void {
	const liveLedger = readTaskLedger(host.paths);
	const liveSubject = liveLedger.get(subjectId);
	const liveState = liveSubject?.acceptanceState;
	if (!liveSubject || !liveState) return;
	const isBlocked = liveState.stage === "blocked";
	const guard = {
		category: "deliver" as const,
		taskId: liveSubject.taskId,
		...(liveSubject.stateRevision !== undefined ? { taskRevision: liveSubject.stateRevision } : {}),
		...(liveSubject.deliverableVersion !== undefined ? { deliverableVersion: liveSubject.deliverableVersion } : {}),
		reworkCount: liveSubject.reworkCount ?? 0,
		emittedAt: Date.now(),
	};
	const owner = resolveRecoveredAcceptanceOwner(host, liveSubject);
	if (owner === "boss") {
		host.announceToBoss(cardText, true, {
			taskId: liveSubject.taskId,
			settlesTask: true,
			deferrable: !isBlocked,
			eventType: isBlocked ? "blocker" : "delivery",
			guard,
		});
	} else {
		host.deliverReceipt(owner, cardText, {
			from: host.codenameOf(reviewer),
			taskId: liveSubject.taskId,
			...(liveSubject.assignerDepartment ? { department: liveSubject.assignerDepartment } : {}),
			urgent: true,
			settlesTask: true,
			deferrable: !isBlocked,
			eventType: isBlocked ? "blocker" : "delivery",
			guard,
		});
	}
}

function resolveRecoveredAcceptanceOwner(host: RuntimeHost, rec: AssignedTaskRecord): string {
	if (!rec.assigner || rec.assigner === "boss" || rec.assigner === "user") return "boss";
	if (rec.assignerDepartment) {
		const deptRec = departmentBy(host.team, rec.assignerDepartment);
		if (deptRec) {
			if (deptRec.manager && host.team.members[deptRec.manager] && !host.stoppingMembers.has(deptRec.manager)) {
				return deptRec.manager;
			}
			return actingSuperiorOfDepartment(host.team, rec.assignerDepartment) || "boss";
		}
	}
	const mgr = host.team.members[rec.assigner];
	if (mgr && !host.stoppingMembers.has(mgr.name)) return mgr.name;
	return "boss";
}

/**
 * Any subject still in `acceptanceState.stage === "reviewing"` whose linked review row is already gone but whose
 * verdict was recorded (crash between review-row auto-close/ledger commit and acceptance settlement, including the
 * standalone report path that deletes the row before `onLinkedReviewSettledForAcceptance`). Idempotent: settling
 * moves the stage away from `reviewing`.
 */
function settleStrandedAcceptanceReviews(host: RuntimeHost): void {
	let ledger: Map<string, AssignedTaskRecord>;
	try {
		ledger = readTaskLedger(host.paths);
	} catch {
		return;
	}
	for (const subject of [...ledger.values()]) {
		const st = subject.acceptanceState;
		if (subject.state !== "pending_review" || !st || st.stage !== "reviewing" || !st.reviewTaskId) continue;
		if (subject.deliverableVersion && st.forVersion !== subject.deliverableVersion) continue;
		if (ledger.has(st.reviewTaskId)) continue;
		const verdict = subject.reviewVerdict;
		if (!verdict || verdict.reviewTaskId !== st.reviewTaskId) continue;
		const reviewer = st.reviewer ?? verdict.reviewer;
		const settled = host.onLinkedReviewSettledForAcceptance({
			subjectTaskId: subject.taskId,
			reviewTaskId: st.reviewTaskId,
			reviewer,
			reviewerLabel: host.codenameOf(reviewer),
			verdictStatus: verdict.status,
			...(verdict.summary ? { reviewSummary: verdict.summary } : {}),
			...(verdict.reportPath ? { reportPath: verdict.reportPath } : {}),
		});
		if (settled?.cardText) emitRecoveredAcceptanceCard(host, subject.taskId, settled.cardText, reviewer);
	}
}

/** Crash window where the report was published but the ledger still holds an old run: advance pending_review and clear the run when "this session already reported + the report is newer than this round's start"; explorer/reviewOf tasks auto-close with the same history/profile/review-verdict effects as normal settlement. */
function reconcilePublishedRuns(
	host: RuntimeHost,
	hooks: Pick<RecoveryHooks, "mutateAssignedTasks">,
	interrupted?: readonly ReloadTask[],
): void {
	const keep = new Set<string>((interrupted ?? []).map((task) => task.taskId));
	for (const taskId of host.pending.keys()) keep.add(taskId);
	const reportPathOf = (rec: AssignedTaskRecord): string =>
		rec.reportPath ??
		reportFile(
			host.paths,
			rec.taskId,
			rec.target,
			rec.generation,
			host.team.members[rec.target]?.sessionFile,
		);
	const isReconcilable = (rec: AssignedTaskRecord): boolean => {
		const run = rec.run;
		if (!run || keep.has(rec.taskId)) return false;
		// Only `settleDeliveredReport` (after `report(done)`) has the crash window of "publish the report first, then write the ledger to clear the run";
		// a normal wrap-up writes the ledger first and publishes the report in afterWrite, so an unfinished in-flight turn must never be advanced to pending_review early.
		if (rec.reportedDone !== true) return false;
		// Under concurrent foregrounds only this session's own run is settled, so an active foreground's task that is still wrapping up is not taken over.
		if (host.options.sessionId && run.sessionId && run.sessionId !== host.options.sessionId) return false;
		const startedAt = run.started?.at;
		if (startedAt === undefined) return false;
		const snap = reportSnapshot(reportPathOf(rec));
		return snap !== undefined && snap.mtimeMs > startedAt;
	};
	// Scan the candidate reports first in the same way: with no matching row, no lock is taken and no ledger is written.
	let hasPublished = false;
	try {
		hasPublished = [...readTaskLedger(host.paths).values()].some(isReconcilable);
	} catch (error) {
		host.onWarning(`Task ledger unreadable; skipping published-report reconciliation: ${(error as Error).message}`);
		return;
	}
	if (!hasPublished) return;
	const closedSnapshots: Array<{ rec: AssignedTaskRecord; reportPath: string }> = [];
	try {
		const mutation = hooks.mutateAssignedTasks(
			(tasks, markDirty) => {
				let changed = false;
				for (const rec of [...tasks.values()]) {
					if (!isReconcilable(rec)) continue;
					const run = rec.run!;
					if (run.reworkPrompt || run.reworkWorktree || run.priorReportKey) {
						const recReportPath = reportPathOf(rec);
						if (!isTaskReportSettled(host.paths, {
							taskId: rec.taskId,
							target: rec.target,
							generation: rec.generation,
							reportPath: recReportPath,
							...(run.reworkPrompt ? { reworkPrompt: run.reworkPrompt } : {}),
							...(run.reworkWorktree ? { reworkWorktree: run.reworkWorktree } : {}),
							...(run.priorReportKey ? { priorReportKey: run.priorReportKey } : {}),
							acceptedAt: run.acceptedAt,
							...(run.started ? { started: run.started } : {}),
						})) continue;
					}
					const member = host.team.members[rec.target];
					const autoClose = member?.role === "explorer" || Boolean(rec.reviewOf);
					if (autoClose) {
						if (rec.reviewOf) {
							const subjectRec = tasks.get(rec.reviewOf);
							// Live report registration already wrote the verdict together with reportedDone: never consume the same review twice.
							if (subjectRec && subjectRec.reviewVerdict?.reviewTaskId !== rec.taskId) {
								applyReviewVerdictToSubject({
									tasks,
									reviewRec: rec,
									verdictSource: rec.lastReportText ?? "",
									reviewerLabel: host.codenameOf(rec.target),
									reviewerGeneration: rec.generation ?? member?.generation ?? 1,
									reportPath: relative(host.paths.projectRoot, reportPathOf(rec)),
								});
							}
						}
						const closed = { ...rec };
						tasks.delete(rec.taskId);
						closedSnapshots.push({ rec: closed, reportPath: reportPathOf(closed) });
					} else {
						rec.state = "pending_review";
						clearTaskRun(rec);
					}
					markDirty();
					changed = true;
				}
				return changed;
			},
			{
				afterWrite: (applied) => {
					if (!applied || closedSnapshots.length === 0 || host.closing) return;
					for (const { rec: closed, reportPath } of closedSnapshots) recordAutoClosedRecovery(host, closed, reportPath);
				},
			},
		);
		if (mutation.applied && closedSnapshots.length > 0) {
			host.reconcileDependentTasks();
			for (const { rec: closed, reportPath } of closedSnapshots) {
				void host.syncMemberContext(closed.target, false).catch(() => {});
				const release = host.releaseTemporaryAfterTask(closed.target, {
					actor: closed.assigner ?? "boss",
					triggeredByTaskId: closed.taskId,
				});
				if (host.team.members[closed.target]?.role === "explorer") {
					void release
						.then((res) => {
							if (!res?.released) return host.pool.resetExplorerContext?.(closed.target).catch(() => undefined);
							return undefined;
						})
						.catch(() => undefined);
				} else {
					void release.catch(() => {});
				}
				if (closed.reviewOf) {
					try {
						settleRecoveredAcceptanceReview(host, closed, closed.lastReportText ?? "", reportPath);
					} catch (error) {
						host.onWarning(`Recovered acceptance settlement failed for review ${closed.taskId}: ${(error as Error).message}`);
					}
				}
			}
			host.onChange();
		}
	} catch (error) {
		host.onWarning(`Reconciling published reports failed; the scene is preserved for the next recovery: ${(error as Error).message}`);
	}
}

/** Restore an interrupted ticket: returns whether a turn was really enqueued (a disk-write failure or a withdrawal both count as unrestored). */
function resumeOne(
	host: RuntimeHost,
	hooks: RecoveryHooks,
	taskId: string,
	pending: QueuedTask,
	reportPath: string,
): number {
	try {
		// The snapshot is already on disk (it is what woke us up), so here only re-validate and placehold.
		hooks.registerTask(taskId, pending, { resume: true });
	} catch (error) {
		hooks.unresumedTaskIds.add(taskId);
		host.onWarning(`Restore task ${taskId} failed; the task snapshot is preserved for a retry: ${(error as Error).message}`);
		return 0;
	}
	try {
		// A session-scoped replay must not rebuild a row that another front-end settled after the filter collected it: the ticket is skipped
		// (the snapshot stays untouched, so a later genuine recovery can still pick it up), and rework/talk re-enqueues keep their existing contract.
		void hooks.queueTask(taskId, pending, reportPath, host.options.sessionId ? { requireExistingRow: true } : undefined).catch(() => {});
	} catch (error) {
		// No ledger write means no start: drop this registration's in-memory placeholder and leave the snapshot as it is for the next recovery.
		hooks.releaseQueueSlot(taskId, pending);
		hooks.unresumedTaskIds.add(taskId);
		host.onWarning(error instanceof RowVanished
			? `Restore task ${taskId} skipped: ${error.message}; its snapshot is left as is`
			: `Restore task ${taskId} failed; the task snapshot is preserved for a retry: ${(error as Error).message}`);
		return 0;
	}
	hooks.unresumedTaskIds.delete(taskId);
	return 1;
}

function resumeTasksInner(
	host: RuntimeHost,
	hooks: RecoveryHooks,
	interrupted?: readonly ReloadTask[],
): number {
	// Crash recovery: rows that only wrote `worktreeClaim` but no `run` have no session snapshot to re-deliver,
	// yet the claim would occupy the worktree forever until prune/merge/drop. So the recovery entry releases orphaned claims safely first,
	// and tasks still in memory inside the handoff must be kept, clearing only claim-only rows that really have no owner.
	releaseOrphanedWorktreeClaims(host, hooks, interrupted);
	// The report was published before the ledger but the process was killed before clearing the run: a report newer than this round's start counts as settled,
	// so the leftover run is cleared and pending_review advanced, otherwise the worktree credential stays held after completion.
	reconcilePublishedRuns(host, hooks, interrupted);
	// Crash between review-row close and acceptance settlement (or after a standalone auto-close deleted the row):
	// settle any subject still sitting in acceptance `reviewing` with a recorded verdict whose review row is gone.
	settleStrandedAcceptanceReviews(host);
	const { sessionId } = host.options;
	if (interrupted ? !interrupted.length : !sessionId || !readTasks(host.paths).some((t) => t.sessionId === sessionId)) {
		return 0;
	}
	host.assertOpen("boss");
	if (sessionId) host.releaseTaskSession ??= lockTaskSession(host.paths, sessionId);
	host.reload();
	const ids = interrupted && new Set(interrupted.map(({ taskId }) => taskId));
	const pending = (sessionId ? readTasks(host.paths).filter((task) => task.sessionId === sessionId) : interrupted ?? [])
		.filter((task) => !host.pending.has(task.taskId) && (!ids || ids.has(task.taskId)) && !isTaskReportSettled(host.paths, task));
	const invalid = new Set(pending.filter((task) => !host.isCurrentTask(task)).map((task) => task.taskId));
	if (sessionId && invalid.size) {
		hooks.mutateAssignedTasks((tasks, markDirty) => {
			for (const id of invalid) {
				const row = tasks.get(id);
				if (!row?.run) continue;
				if (row.state !== "pending_review" && !row.reportedDone && !row.lastReportText) {
					tasks.delete(id);
				} else {
					clearTaskRun(row);
				}
				markDirty();
			}
		});
	}
	// When a non-writing role resumes several concurrent active tickets, all their apportionment buckets must exist before any resumed
	// body runs, so a tail ticket submitted during the head round is not recorded as 0 for not being dequeued yet. Registration is
	// synchronous (queueTask only schedules its body as a microtask), so collecting the targets and backfilling once after the loop is
	// still ahead of every body. A failed resumeOne is remembered in `unresumedTaskIds`, so all later backfills skip it too.
	const backfillTargets = new Map<string, { target: string; generation: number }>();
	let resumed = 0;
	for (const { taskId, ...task } of pending) {
		if (invalid.has(taskId)) continue;
		if (!host.isSerialTask(task.target)) {
			const key = `${task.target}\0${task.generation}`;
			if (!backfillTargets.has(key)) backfillTargets.set(key, { target: task.target, generation: task.generation });
		}
		const alreadyReportedAtResume = host.assignedTasks.get(taskId)?.reportedDone === true;
		const resumingPending: QueuedTask = {
			...task,
			cancellation: new AbortController(),
			resuming: true,
			...(!alreadyReportedAtResume ? { resumedBeforeDelivery: true } : {}),
		};
		// Register first, then queue the turn: a failed registration (ledger / tasks.json cannot be written to disk) only loses this one restore,
		// and neither the snapshot nor pending is left with an aborted zombie, so the next `resumeTasks` can pick it up again.
		// A disk failure here must not fake success, nor merge n errors into one count.
		const resumeReportPath =
			host.assignedTasks.get(taskId)?.reportPath ??
			reportFile(
				host.paths,
				taskId,
				task.target,
				task.generation,
				host.team.members[task.target]?.sessionFile,
			);
		if (resumeOne(host, hooks, taskId, resumingPending, resumeReportPath)) resumed += 1;
	}
	for (const { target, generation } of backfillTargets.values()) {
		hooks.ensureActiveUsageBuckets(target, generation, host.usageOf(target));
	}
	return resumed;
}

export function resumeTasksForHost(
	host: RuntimeHost,
	hooks: RecoveryHooks,
	interrupted?: readonly ReloadTask[],
): number {
	// When the ledger is corrupted the entire crash recovery must degrade to "skip + warn": since 724249e a bad read throws
	// TaskLedgerCorruptError, and if it escapes into the reload/resume main chain it also breaks the boss buffer replay that follows.
	// The fail-closed rule is unchanged: the ledger stays untouched, and the unreadable state keeps being reported by get_task/the status block.
	try {
		return resumeTasksInner(host, hooks, interrupted);
	} catch (error) {
		host.onWarning(`Task ledger unreadable; interrupted-task recovery is paused for this round with the scene preserved: ${(error as Error).message}`);
		return 0;
	}
}

/**
 * On instance shutdown (not pause) release `worktreeClaim` entries claimed by this instance that have no `run`,
 * so a leftover fake-alive claim from a same-process `/new` or team switch does not lock the isolated worktree long-term.
 */
export function releaseOwnWorktreeClaimsForHost(
	host: RuntimeHost,
	hooks: Pick<RecoveryHooks, "mutateAssignedTasks">,
): void {
	if (!existsSync(host.paths.tasks)) return;
	const selfId = host.instanceId;
	const isOwn = (rec: { run?: unknown; worktreeClaim?: WorktreeClaim }): boolean =>
		rec.worktreeClaim?.ownerInstanceId === selfId && !rec.run;
	let hasOwn = false;
	try {
		hasOwn = [...readTaskLedger(host.paths).values()].some(isOwn);
	} catch {
		return;
	}
	if (!hasOwn) return;
	try {
		hooks.mutateAssignedTasks((tasks, markDirty) => {
			let changed = false;
			for (const rec of tasks.values()) {
				if (!isOwn(rec)) continue;
				clearTaskRun(rec);
				markDirty();
				changed = true;
			}
			return changed;
		});
	} catch {
		// A busy lock or failed disk write does not block shutdown: this instance has been removed from the active table, and later recovery clears it by ownerInstanceId.
	}
}
