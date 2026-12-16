import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, relative } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { NotPromise } from "../project/lock.js";
import { assertSafeName, MemberPathEscapeError, reportFile, sessionFile, taskBodyFile } from "../project/paths.js";
import { resolveMemberModelConfig } from "../rack/model-spec.js";
import { EXPLORER_SEED_MAX_CHARS, validateReworkText, validateTalkText } from "../rack/rack-protocol.js";
import { formatTimeoutDiagnostic, redactCommandSecrets, type TaskOutcome, type TimeoutDiagnostic } from "../rack/host.js";
import { authorize, checkBossDirectCommandGate, isSuperiorOf, locate, verifyActorGeneration } from "../team/authz.js";
import { writeTextAtomic } from "../team/team.js";
import { actingSuperiorOfDepartment, actingSuperiorOfMember, departmentBy, isDescendantDepartment } from "../team/department.js";
import { ZERO_USAGE, type Member, type MemberCost, type MemberUsage, type Role, type Team } from "../team/types.js";
import {
	compactAcceptanceEvidence,
	normalizeTaskAcceptanceStrict,
	type TaskAcceptanceSpec,
} from "./acceptance.js";
import { computeWorktreeContentFingerprint } from "./acceptance-runner.js";
import { formatVerificationBlock } from "./verification.js";
import { clearTaskVerification, readTaskVerification } from "./verification-store.js";
import {
	extractTaskGoal,
	findWriteScopeOverlaps,
	hasWriteScopeEntries,
	mergeDismissedFindings,
	mergeTaskBrief,
	normalizeDismissedFindingsStrict,
	normalizeFindingRef,
	normalizeTaskTitle,
	normalizeWriteScopeList,
	normalizeWriteScopeStrict,
	REWORK_SECTION_MARKER,
	toStoredBrief,
	writeScopeEntryPath,
	type ActiveWriteScope,
	type DismissedFinding,
	type TaskBrief,
	type TaskPatchInput,
	type WriteScopeEntry,
} from "./brief.js";
import { parseReviewVerdict } from "./deliverable.js";
import { buildSharedFact, recordFact } from "./facts.js";
import { removeHandoverByTaskId } from "./handover.js";
import { bossVisibleMembers, MEMBER_TASK_MAX_CHARS, type TaskLifecycleState } from "./inject.js";
import {
	aggregateDepartmentModules,
	enrichMemberTaskMetrics,
	formatMemberProfilesView,
	MemberProfilesStoreError,
	PROFILE_DIRECT_CHAIN_PREFIX,
	PROFILE_NOT_FOUND_PREFIX,
	profileStorageOf,
	readMemberProfiles,
	recordMemberTaskCompletion,
	recordReviewerFindingAdopted,
	resetMemberProfiles,
	type ProfileSubject,
} from "./member-profile.js";
import { appendTaskMetric, formatDuration, readTaskMetrics, usageDelta } from "./metrics.js";
import {
	appendTaskHistory,
	patchTaskHistoryWorktreeStatus,
	readTaskHistoryAll,
	recordHistoryDismissedFindings,
	type TaskHistoryRecord,
} from "./task-history.js";
import {
	detectDependencyCycle,
	evaluateTaskDependencies,
	formatDependencySummary,
	hasMergedDependencyOn,
	normalizeTaskDependenciesStrict,
	type DependencyEvaluationContext,
	type DependencyUpstreamHistoryView,
	type TaskDependency,
	type TaskDispatchSpec,
} from "./task-deps.js";
import { clipText, formatNumberedNotes, makeTaskId, renderReport, summarizeReceipt, type SnapshotMemory } from "./report.js";
import {
	hasVisibleText,
	isRuntimeInstanceActive,
	messageFrom,
	type AssignedTaskRecord,
	type BatchFinishTaskItem,
	type BatchFinishTaskResult,
	type FinishTaskItemOverride,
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
import { safeStatusNote } from "./status.js";
import { isUserDirectDispatch } from "./user-origin.js";
import { readReportDigest } from "./suspend.js";
import {
	advancePlanSteps,
	autoCompleteFinalPlanStep,
	formatPlanReceipt,
	planCounts,
	renderPlanMarkdownSection,
	renderPlanTreeLines,
	stampPlanEpoch,
	validatePlanAction,
	type TaskPlanSnapshot,
} from "./task-plan.js";
import type { BufferedReceipt, NotificationGuard } from "./wait-barrier.js";
import {
	clearTaskRun,
	isTaskReportSettled,
	lockTaskSession,
	readTasks,
	reportSnapshot,
	reportStatKey,
	type StoredTask,
	type TaskStart,
} from "./task-journal.js";
import {
	bumpTaskStateRevision,
	readTaskLedger,
	toRunSnapshot,
	type TaskLedgerUnpersistedReason,
	type TaskStoreMutateOptions,
	type TaskStoreMutation,
	type WorktreeClaim,
} from "./task-store.js";
import type { TaskMetricMeta, UsageSnapshot } from "./task-usage.js";
import {
	diffWorkingTreeSnapshot,
	inspectWorktreeValidity,
	isDepartmentWorktree,
	isScratchWorktree,
	listChangedFiles,
	reviewBaseOf,
	pendingGitState,
	snapshotWorkingTree,
	type WorkingTreeSnapshot,
	type WorktreeMergeStrategy,
	type WorktreeRecord,
} from "./worktree.js";

/** Whether the body explicitly mentions a given id/branch name (so t1 does not wrongly match t10). */
function mentionsIdentifier(text: string, id: string): boolean {
	if (!id) return false;
	const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`).test(text);
}

/**
 * Whether this round's pending is **really ready**: this round's session context is injected and the isolated directory already switched.
 *
 * `started` only means "the preparation phase started running"; it is set before the directory switch, and inserting the body into the member session
 * during that window lands in **the round that has not switched yet** (a turn running halfway in the main directory). So the body may only be delivered after `dirReady`.
 * The field lives in memory only and is never persisted to the ledger (`runtime-types.ts` is outside this round's scope, hence a local widening type).
 */
type PendingWithDir = QueuedTask & { dirReady?: boolean };

/** Plan activated by one rework: either merge the body into an already existing unstarted pending, or create a new resumable rework pending. */
type ReworkPlan = {
	pending: QueuedTask;
	/** The body to hand to the member (`merge` uses the merged body of the old pending; a merged live turn uses the accumulated body). */
	prompt: string;
	/** The worktree isolated rework must switch back to. */
	wt?: WorktreeRecord;
	/** The body has been merged into some pending (the newly created one, or a live pending re-read inside the lock): nothing is enqueued anew, only the body is written back. */
	merge: boolean;
	/** This round only appends the body and sets defer: the ledger is untouched, and the round that starts reads the body from `pending.reworkPrompt`. */
	appendOnly: boolean;
	/** This ticket's report path (used to report back when `queueTask` fails). */
	reportPath: string;
};

/**
 * Verdict of a rework action: **inside the lock** the current row decides which one it is; outside the lock only memory/delivery is executed.
 *
 * | Situation | Verdict | Action inside the lock |
 * | --- | --- | --- |
 * | R1 Brand-new rework | `pending_review` (or a re-dispatchable orphan) and no pending for it in this process | write state/reportedDone/generation/run all |
 * | R2 Pending-to-start append | `pending_review`, an unstarted pending exists, the row has a run | only `run.reworkPrompt = merged body` |
 * | R2b Pending-to-start without run | same as above but the row has no run | only `state=active`/`reportedDone=false`, no run is created |
 * | R3 Original round still running (directory ready) | `pending_review`, pending started and `dirReady` | only state/reportedDone, generation/run untouched |
 * | R4 Isolated directory switch | `active` and the member is not in that worktree | write `lastReworkText` whether or not this round has started; only an unstarted pending aligns generation/run, a live turn's run is never touched |
 * | Window (any kind) | pending is `started` but not yet `dirReady` (see `PendingWithDir`) | body accumulated into `pending.reworkPrompt`, and into `run.reworkPrompt` (crash boundary); verdict `defer`, no delivery |
 * | R5 Append in place | `active` and already at the place that runs it (or not isolated) | nothing is written inside the lock, mutate is not even entered; after successful delivery a separate single transaction backfills `lastReworkText` with the pre-delivery snapshot as CAS base (lock busy / earlier registration conflict / turn switch never overwrites, never rolls back the delivery, only recorded as a receipt note) |
 * | R6 Row gone / ownership mismatch | the row cannot be read inside the lock, or target/assigner mismatch | not counted as success; if everything lands here `ok:false` |
 */
type ReworkKind = "R1" | "R2" | "R2b" | "R3" | "R4" | "R5" | "R6";
/**
 * How the body reaches the member outside the lock — decided inside the lock by "row state + directory the pending is bound to + the member's current directory + ready flag", never inferred from kind:
 * the test only looks at "does this pending have a driver, is the directory ready", independent of which directory the member is in right now (the directory is switched by `reworkWorktree` when the round starts):
 * `started` but not `dirReady` → `defer` (that round is still switching directories/injecting context, so the body is merged into `reworkPrompt` and read when it starts);
 * `started` and `dirReady` → `join` (the original round is already running in the right directory, the body can only be steered into that turn);
 * `taskPromises.has(id)` → `defer` (an independent turn is already queued and reads `pending.reworkPrompt` when it starts);
 * `concurrentTasks.has(id)` with a pending → `join` (the body originally went into someone else's turn by insert, nobody reads `pending.reworkPrompt` again,
 * so neither `defer` nor `schedule` is allowed, otherwise the body is lost or executed twice);
 * everything else (no pending, or a pending without any driver) → `schedule` (a newly created pending must really be enqueued through `startRework`).
 */
type ReworkDelivery = "schedule" | "join" | "defer";

/** The few facts needed to decide the delivery mode: all "state visible in memory right now", read the same way inside the lock and outside it. */
/** Summary of "not delivered" items within one `sendTalk` delivery: reason wording + the taskIds involved. */
type DeliveryMisses = { reasons: string[]; ids: Set<string>; ledger: Map<string, AssignedTaskRecord> };

const REWORK_OBSERVE_TIMEOUT_MS = 1_000;

/**
 * update_task only makes a **boundary observation** of the rework of a ticket awaiting review: after the rework body/state are persisted, reworkTask may still be stuck in the [TASKS]
 * push or the live-turn insert (no acknowledgement receipt, possibly never returning). Here we only wait briefly for a normal verdict:
 * - a timeout/refusal only ends the wait: nothing is cancelled, nothing is triggered twice, and no unhandled rejection is left behind;
 * - the caller reports "contract saved, rework result unconfirmed", and never judges the already persisted contract as an overall failure.
 */
type ReworkObservation =
	| { status: "settled"; result: ReworkTaskResult }
	| { status: "unconfirmed" };

function observeRework(promise: Promise<ReworkTaskResult>, timeoutMs = REWORK_OBSERVE_TIMEOUT_MS): Promise<ReworkObservation> {
	return new Promise((resolve) => {
		let finished = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = (observation: ReworkObservation) => {
			if (finished) return;
			finished = true;
			if (timer) clearTimeout(timer);
			resolve(observation);
		};
		timer = setTimeout(() => finish({ status: "unconfirmed" }), timeoutMs);
		timer.unref?.();
		promise.then(
			(result) => finish({ status: "settled", result }),
			() => finish({ status: "unconfirmed" }),
		);
	});
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) {
		void promise.catch(() => {});
		return Promise.reject(new DOMException("The operation was aborted", "AbortError"));
	}
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => {
			void promise.catch(() => {});
			reject(new DOMException("The operation was aborted", "AbortError"));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

type DeliveryInput = {
	pending?: PendingWithDir;
	/** This pending is attached to an independent turn (`taskPromises` has a chain): it reads `reworkPrompt` when it starts. */
	hasTaskPromise: boolean;
	/** This pending's body originally went into someone else's turn by insert (`concurrentTasks` has it): nobody reads `reworkPrompt` again. */
	hasConcurrent: boolean;
	/** The worktree isolated rework must switch back to. */
	wtPath?: string;
	/** The directory the member is in right now (must be re-read inside the lock). */
	memberDir?: string;
	/** Whether this round's (`pending`) directory/context is ready. */
	dirReady: boolean;
};

/**
 * Where the body should be delivered — the **single decision entry**, called both inside and outside the lock, so the two cannot drift apart over time.
 *
 * - `pending` already `started`: that round is running. Directory ready → `join` it directly; not ready yet (window, see `PendingWithDir`)
 *   → `defer`: the body is merged into `pending.reworkPrompt` and read into the prompt when it starts; delivering now would land in a session that has not switched yet;
 * - an independent turn is already queued (`taskPromises`) → `defer`, wait for it to start;
 * - the body was originally driven by insert (`concurrentTasks`) → only one more `join` is possible, neither `defer` (nobody reads the body) nor `schedule` (double execution);
 * - no pending but the member is not in that worktree → `schedule`: a new turn must be started to switch directories;
 * - other cases with a pending → `schedule` (really enqueue); no pending at all → `join` (pure conversation, just send the body).
 */
function decideDelivery(input: DeliveryInput): ReworkDelivery {
	if (input.pending?.started !== undefined) return input.dirReady ? "join" : "defer";
	if (input.hasTaskPromise) return "defer";
	if (input.pending && input.hasConcurrent) return "join";
	if (!input.pending && input.wtPath && input.memberDir !== input.wtPath) return "schedule";
	return input.pending ? "schedule" : "join";
}

/** Window: this round is already `started` but the directory/context is not ready (the body can only be merged into `reworkPrompt`). */
function inStartupWindow(pending: PendingWithDir | undefined): boolean {
	return pending?.started !== undefined && pending.dirReady !== true;
}

/**
 * Append rework body to `reworkPrompt`: idempotent when the same requirement is submitted again with a new id/retry inside the start window.
 * `reworkMessage` is "[rework from x] (task id)\nbody"; a repeated submission is completely identical,
 * so if this segment is already present it is not appended again, otherwise that round would read the same requirement twice when it starts.
 */
function appendReworkPrompt(existing: string | undefined, message: string): string {
	if (!existing) return message;
	return existing.includes(message) ? existing : `${existing}\n\n${message}`;
}

/** Raised when start/wrap-up finds inside the lock that this row no longer belongs to this dispatch: thrown to the caller for uniform silent wrap-up (no report, no delivery, no status push). */
class OwnershipRefused extends Error {
	readonly reason: string;

	constructor(reason: string) {
		super(reason);
		this.reason = reason;
		this.name = "OwnershipRefused";
	}
}

/**
 * Raised when the locked write finds the row gone although the caller demanded one (`requireExistingRow`): another front-end
 * settled this ticket between the caller's filter and this write, so the snapshot must never be rebuilt into a ghost row.
 */
class RowVanished extends Error {
	readonly taskId: string;

	constructor(taskId: string) {
		super(`the task is no longer on the ledger (possibly settled by another front-end); ${taskId} was not enqueued`);
		this.taskId = taskId;
		this.name = "RowVanished";
	}
}

/** Row states allowed in a dispatch start window: `queued` while a write task waits, `active` otherwise. */
export const START_STATES = ["active", "queued"] as const satisfies readonly TaskLifecycleState[];
/**
 * Verdict of the pre-start ledger credential: `delivered` means the row already carries `report(done)` (the member's own live turn reported
 * before this round dequeued). The dispatch must not re-run it — the delivered body settles through the delivery path — while a `stale` row
 * means another front-end settled or reassigned the ticket and this round must not start at all.
 */
export type StartGate = { kind: "stale"; reason: string } | { kind: "delivered" } | undefined;
/**
 * Sole prefix of a `getTaskText` receipt when an explicit taskId does not match.
 *
 * The tool entry (`src/tools/boss/get-task.ts`) marks the receipt as failed (`isError`) based on it:
 * with plain text "task not found" and no error flag, the model treats a miss as a successful return.
 */
export const TASK_NOT_FOUND_PREFIX = "Task not found: ";
/**
 * Prefix of the `getTaskText` receipt when the ledger file exists but cannot be read.
 *
 * The tool entry (`src/tools/boss/get-task.ts`) marks `isError` based on it: an unreadable ledger must never masquerade as
 * "no tasks" or "task not found", otherwise the model believes the ledger is empty.
 */
export const TASK_LEDGER_UNREADABLE_PREFIX = "Task ledger corrupted";
/** Row states allowed in a wrap-up window: a member calling `report(done)` flips the row to `pending_review`, which is also a legal end state for this turn. */
export const SETTLE_STATES = ["active", "queued", "pending_review"] as const satisfies readonly TaskLifecycleState[];

type ReworkOutcome = {
	id: string;
	kind: ReworkKind;
	plan: ReworkPlan;
	delivery: ReworkDelivery;
	why?: string;
	/** Extra detail for the refusal wording (e.g. the generation refusal returned by `verifyActorGeneration`). */
	detail?: string;
};

/** Translate an unpersisted English reason into human wording: the caller must see an actionable conclusion, not a bare code. */
function describeUnpersistedReason(reason: TaskLedgerUnpersistedReason): string {
	switch (reason) {
		case "busy":
			return "another Steward process holds the project lock";
		case "read":
			return "task ledger is corrupt and cannot be read";
		case "write":
			return "task ledger write failed";
		case "callback":
			return "the rework write hit another Steward process's lock";
	}
}

/**
 * Outcome of the R5 post-delivery ledger backfill.
 *
 * `registered`/`unchanged` are registered; `conflict` means another accepted delivery for the same ticket registered first (this one does not overwrite);
 * `stale` means the ticket switched turn/state or its ownership changed; `unpersisted` means the transaction was not persisted (lock busy / read failure / write failure).
 * In every case the member already received the body — the caller must know "delivered, but which kind of backfill was not registered".
 */
type AcceptedReworkPersist =
	| { status: "registered" }
	| { status: "unchanged" }
	| { status: "conflict"; registered: string }
	| { status: "stale" }
	/** The caller's session generation or its incumbent-manager right no longer holds (same-name rehire / hand-over during the delivery wait). */
	| { status: "rejected"; reason: string }
	| { status: "unpersisted"; reason: TaskLedgerUnpersistedReason };

/**
 * Identity of the checklist a rework is replacing, captured **before** the body is handed over. Only a plan that is still this exact round may
 * be dropped afterwards: a plan the member writes while the body is in flight belongs to the live round and must survive. `revision` restarts
 * at 1 whenever the row has no plan (a previous rework dropped it) and a member may rewrite byte-identical steps, so revision + content can
 * describe two different rounds; the monotonic `planEpoch` below is what makes the captured round provably non-reusable.
 */
type PlanRoundSnapshot = { epoch: number | undefined; revision: number; fingerprint: string };

/**
 * Monotonic per-work-order plan-write counter: moved forward by **every** real `plan` write and never reset, not even when the checklist is
 * dropped. Comparing it proves "no plan write happened since the capture", which `revision` (restarts at 1) and content (repeats verbatim) cannot.
 *
 * It travels as one extra ledger row field because `UnifiedTaskRecord` is declared in `task-store.ts`, a file the delivery chain owns for this
 * task: the store keeps unknown row fields verbatim on read and serialises the whole record on write, so the counter survives plan clears.
 */
type PlanEpochCarrier = { planEpoch?: number };

function planEpochOf(rec: AssignedTaskRecord | undefined): number | undefined {
	return rec ? (rec as AssignedTaskRecord & PlanEpochCarrier).planEpoch : undefined;
}

/** Moves the write identity inside the same `plan` transaction that writes the checklist (an unpersisted transaction leaves both untouched). */
export { stampPlanEpoch };

function planFingerprintOf(plan: TaskPlanSnapshot): string {
	return `${plan.note ?? ""}\u0000${plan.steps.map((step) => `${step.status}:${step.title}`).join("\u0000")}`;
}

function planRoundSnapshotOf(rec: AssignedTaskRecord | undefined): PlanRoundSnapshot | undefined {
	if (!rec?.plan) return undefined;
	return { epoch: planEpochOf(rec), revision: rec.plan.revision, fingerprint: planFingerprintOf(rec.plan) };
}

/**
 * Whether the ledger still holds exactly the round captured before the handover (never a newer one, even with identical content and a restarted
 * `revision`): the write identity must be unchanged and the row must still carry the captured round's revision and content.
 */
function isSnapshotPlanRound(plan: TaskPlanSnapshot, epoch: number | undefined, snapshot: PlanRoundSnapshot): boolean {
	return epoch === snapshot.epoch && plan.revision === snapshot.revision && planFingerprintOf(plan) === snapshot.fingerprint;
}

/**
 * Plan epoch left by the last rework requirement registration, used to tell a checklist that predates the registered
 * requirement (a stale check that must be dropped on an identical retry) from one written during the current round
 * (which must survive same-round duplicate delivery). `-1` marks that the plan present at registration was accepted as the new round's plan.
 */
type ReworkPlanEpochCarrier = { reworkPlanEpoch?: number };

function reworkPlanEpochOf(rec: AssignedTaskRecord | undefined): number | undefined {
	return rec ? (rec as AssignedTaskRecord & ReworkPlanEpochCarrier).reworkPlanEpoch : undefined;
}

function markReworkPlanRegistration(rec: AssignedTaskRecord, keptExistingPlan = false): void {
	const carrier = rec as AssignedTaskRecord & ReworkPlanEpochCarrier;
	carrier.reworkPlanEpoch = keptExistingPlan ? -1 : (planEpochOf(rec) ?? 0);
}

function isPlanStaleFromReworkRegistration(rec: AssignedTaskRecord): boolean {
	if (!rec.plan) return false;
	const registeredEpoch = reworkPlanEpochOf(rec);
	if (registeredEpoch === undefined || registeredEpoch === -1) return false;
	return registeredEpoch === (planEpochOf(rec) ?? 0);
}

/** A pre-registered identical requirement keeps a newer checklist written after that registration (same-round duplicate). */
function sameTextDuplicateKeepsPlan(rec: AssignedTaskRecord, text: string): boolean {
	return Boolean(rec.plan) && rec.lastReworkText === text && !isPlanStaleFromReworkRegistration(rec);
}

/**
 * Writes a rework requirement onto the row and records the epoch of the plan that it is meant to replace.
 * On an active same-round duplicate (`preserveSameRoundPlan`) a plan that has already advanced past the previous registration is kept as the live round's own.
 */
function registerReworkText(rec: AssignedTaskRecord, text: string, preserveSameRoundPlan = false): void {
	const keepExistingPlan = preserveSameRoundPlan && rec.lastReworkText === text && !isPlanStaleFromReworkRegistration(rec);
	rec.lastReworkText = text;
	markReworkPlanRegistration(rec, keepExistingPlan);
}

/** What happened to the previous round's checklist; the receipt must never claim a clear that did not persist. */
type PreviousPlanClear =
	| { status: "cleared" }
	/** The row carried no checklist when the body was handed over, so there was nothing to drop. */
	| { status: "absent" }
	/** A plan write happened during the handover (the write identity moved on): that checklist is the live round's own and is kept untouched. */
	| { status: "kept-newer-round" }
	/** This process could not persist the drop: the old plan is still on the ledger and the counters stay consistent with it. */
	| { status: "unpersisted"; reason: TaskLedgerUnpersistedReason };

function describePreviousPlanClear(clear: PreviousPlanClear): string {
	switch (clear.status) {
		case "cleared":
		case "absent":
			return "";
		case "kept-newer-round":
			return " The previous checklist was kept: a newer plan was written during the handover, so it survives as this round's own.";
		case "unpersisted":
			return ` The previous checklist could not be cleared: the ledger write was not persisted (${describeUnpersistedReason(clear.reason)}), so the old plan and its counters are still there.`;
	}
}

/** Stable identity of this round's in-flight turn: reuse the run snapshot already in the ledger (without a run only an old-body CAS prevents stale overwrites). */
type ReworkRoundIdentity = string;

/**
 * The ticket's mutable ownership fingerprint (pre-delivery snapshot → compared at backfill time): a changed assigner, department, target or run sender all count as changed ownership.
 * Only fields that actually change in the ledger are collected, no new fields are introduced; JSON arrays are only compared for equality and never persisted.
 */
function reworkOwnerOf(rec: AssignedTaskRecord): string {
	return JSON.stringify([
		rec.target,
		rec.assigner,
		rec.assignerDepartment ?? "",
		rec.assignerGeneration ?? 0,
		rec.run?.sender ?? "",
	]);
}

function reworkRoundIdentityOf(rec: AssignedTaskRecord): ReworkRoundIdentity {
	const run = rec.run;
	if (!run) return "no-run";
	return `${run.sessionId ?? ""}|${run.generation}|${run.acceptedAt}`;
}

/**
 * Row fingerprint from the finish stage 1 snapshot → in-lock recheck in stage 2 (only fields another foreground action can change):
 * when another foreground's `rework_task` just reactivated this row (state/run/rework body changed) or the member submitted another report in that window,
 * this foreground's deletion basis is stale; when the fingerprints differ, finish is abandoned, and an old snapshot never deletes a row someone just reactivated.
 */
function finishRowFingerprint(rec: AssignedTaskRecord): string {
	return JSON.stringify([
		rec.state ?? "",
		rec.reportedDone === true,
		rec.run ? `${rec.run.sessionId ?? ""}|${rec.run.generation}|${rec.run.acceptedAt}|${rec.run.started?.at ?? ""}` : "no-run",
		rec.lastReportText ?? "",
		rec.lastReworkText ?? "",
	]);
}

/** R5 backfill outcome → receipt note: delivery succeeded, but the caller must see which kind of ledger backfill was not registered. */
function describeAcceptedReworkPersist(result: AcceptedReworkPersist, deferred = false): string {
	const deliveredLabel = deferred ? "body merged into the pending run" : "body delivered";
	switch (result.status) {
		case "registered":
		case "unchanged":
			return "";
		case "conflict": {
			const registered = result.registered;
			const preview = registered.length > 60 ? `${registered.slice(0, 60)}…` : registered;
			return ` (${deliveredLabel}; but this ledger write-back was not registered: another accepted rework for the same task registered the latest requirement first, so the current record follows the first-registered text "${preview || "(empty)"}" — cross-check get_task/[TASKS] before resending.)`;
		}
		case "stale":
			return ` (${deliveredLabel}; but this task changed run, state or owner, so this ledger write-back was not registered; cross-check get_task/[TASKS] before handling.)`;
		case "rejected":
			return ` (${deliveredLabel}; but this ledger write-back was refused: ${result.reason}; cross-check get_task/[TASKS] before handling.)`;
		case "unpersisted":
			return ` (${deliveredLabel}; but the ledger write-back was not registered (${describeUnpersistedReason(result.reason)}); the latest rework requirement was not persisted — cross-check get_task/[TASKS] and do not blindly resend the same request.)`;
	}
}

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
		if (signal?.aborted) return { ok: false, status: "blocked", message: "talk was cancelled." };
		this.host.reload();
		const checkedText = validateTalkText(text);
		if (!checkedText.ok) return { ok: false, status: "blocked", message: checkedText.message };
		const cleanText = checkedText.text;
		const explicitTaskId = taskIdRaw?.trim() || undefined;
		const verdict = authorize(this.host.team, { from, action: "talk", target: targetRaw });
		if (!verdict.ok) return { ok: false, status: "blocked", message: verdict.reason ?? "talk refused" };

		const fromLabel = from === "boss" ? "boss" : this.host.codenameOf(from);
		if (targetRaw.trim() === "boss") {
			this.host.emitViz({
				kind: "message",
				from,
				fromLabel,
				to: "boss",
				toLabel: "boss",
				messageKind: "talk",
				...(explicitTaskId ? { taskId: explicitTaskId } : {}),
				summary: cleanText,
			});
			const taskTag = explicitTaskId && !mentionsIdentifier(cleanText, explicitTaskId) ? ` (task ${explicitTaskId})` : "";
			this.host.noteAwaitingReply(from, "boss");
			this.host.announceToBoss(`[talk from ${fromLabel}]${taskTag}\n${cleanText}`, false, {
				...(explicitTaskId ? { taskId: explicitTaskId } : {}),
				eventType: "talk",
				guard: {
					category: "talk",
					...(explicitTaskId ? { taskId: explicitTaskId } : {}),
					emittedAt: Date.now(),
				},
			});
			return { ok: true, target: "boss", codename: "boss", message: "Message sent to boss." };
		}

		const target = locate(this.host.team, targetRaw);
		if (!target) return { ok: false, status: "error", message: `Member not found: "${targetRaw}"` };
		this.host.assertOpen(target.name);
		if (this.host.isPaused) {
			return { ok: false, status: "blocked", message: "The team is paused; call resume (or /steward resume) before messaging members." };
		}

		this.reloadAssignedTasks();
		if (explicitTaskId) {
			const recordById = this.host.assignedTasks.get(explicitTaskId);
			const taskRelatedToTalk =
				!recordById ||
				recordById.target === target.name ||
				recordById.target === from ||
				recordById.assigner === target.name;
			if (!taskRelatedToTalk) {
				return {
					ok: false,
					status: "blocked",
					message: `Task ${explicitTaskId} is owned by ${this.host.codenameOf(recordById.target)}(${recordById.target}), which is unrelated to this conversation, so the message was not sent; omit taskId for general communication.`,
				};
			}
		}

		const talkTaskHeader = explicitTaskId && !mentionsIdentifier(cleanText, explicitTaskId) ? ` (task ${explicitTaskId})` : "";
		const talkMessage = `[talk from ${fromLabel}]${talkTaskHeader}\n${cleanText}`;
		// The delivery style is decided on a fresh roster: the team snapshot from before the lock may already show another manager as incumbent.
		const superior = isSuperiorOf(this.host.reload(), from, target);
		const pendingReviewIds: string[] = [];
		if (superior) {
			if (explicitTaskId) {
				const linked = this.host.assignedTasks.get(explicitTaskId);
				if (linked && linked.target === target.name && linked.state === "pending_review") {
					pendingReviewIds.push(linked.taskId);
				}
			} else {
				const targetTasks = this.assignedTasksOf(target.name);
				const hasActiveOrQueued = targetTasks.some((r) => r.state === "active" || r.state === "queued");
				if (!hasActiveOrQueued) {
					for (const r of targetTasks) {
						if (r.state === "pending_review") pendingReviewIds.push(r.taskId);
					}
				}
			}
		}
		const talkStreaming: "steer" | "followUp" = superior ? "steer" : "followUp";

		if (!superior && target.role === "manager") {
			this.host.deliverSuperiorFollowUp(target.name, {
				text: talkMessage,
				kind: "receipt",
				from: fromLabel,
				...(explicitTaskId ? { taskId: explicitTaskId } : {}),
				department: target.department,
				guard: {
					category: "talk",
					...(explicitTaskId ? { taskId: explicitTaskId } : {}),
					emittedAt: Date.now(),
				},
			});
		} else {
			this.host.markTalkDeliveryInFlight(target.name, true);
			try {
				await raceAbort(this.host.pool.insert(target.name, talkMessage, undefined, talkStreaming), signal);
			} catch (error) {
				if (signal?.aborted) {
					return { ok: false, status: "blocked", message: "talk was cancelled." };
				}
				return {
					ok: false,
					status: "error",
					message: `Message delivery failed (member session unavailable): ${(error as Error).message}`,
				};
			} finally {
				this.host.markTalkDeliveryInFlight(target.name, false);
			}
		}

		this.host.noteAwaitingReply(from, target.name);
		if (superior && !this.host.closing) {
			const clearTargets = explicitTaskId
				? [explicitTaskId]
				: this.assignedTasksOf(target.name)
						.filter((r) => (r.state === "active" || r.state === "queued") && r.lastBlockerText)
						.map((r) => r.taskId);
			if (clearTargets.length > 0) {
				this.mutateAssignedTasks(
					(tasks, markDirty) => {
						for (const id of clearTargets) {
							const rec = tasks.get(id);
							if (!rec || rec.target !== target.name || !rec.lastBlockerText) continue;
							delete rec.lastBlockerText;
							delete rec.lastBlockerAt;
							markDirty();
						}
					},
					{ retry: { attempts: 0, intervalMs: 0 }, onUnpersisted: () => {} },
				);
			}
		}
		this.host.onChange();
		this.host.emitViz({
			kind: "message",
			from,
			fromLabel,
			to: target.name,
			toLabel: target.codename,
			messageKind: "talk",
			...(explicitTaskId ? { taskId: explicitTaskId } : {}),
			summary: cleanText,
		});
		const pendingReviewNotice =
			pendingReviewIds.length > 0
				? `\n[NOTE] ${target.codename} has task(s) (${pendingReviewIds.join(", ")}) in pending review (pending_review, already detached from the isolated worktree); talk only asks factual questions and will not re-attach the worktree or reactivate the task — to change code or add tests, call rework_task({ taskId: "${pendingReviewIds[0]}", text }).`
				: "";
		return {
			ok: true,
			target: target.name,
			codename: target.codename,
			message: `Message sent to ${target.codename}(${target.name}).${pendingReviewNotice}`,
		};
	}

	/**
	 * When the merge/window branch only appends the body and creates no run snapshot, backfill inside the transaction a "report baseline from before this rework started".
	 *
	 * `isTaskReportSettled` requires `priorReportKey` on rows carrying a `reworkPrompt` in order to judge settlement; without a baseline, as soon as the report file
	 * exists it would forever be judged "unsettled" → `readTasks` keeps it and `resumeTasks` re-runs it on every restart (a false recovery).
	 * It is filled only when the field is empty; an existing baseline (including the original credential from before a partial append) is left untouched; when this rework has not written a report yet it is set to `"missing"`,
	 * and once the new report is really written its stat is necessarily different, so it settles exactly once.
	 *
	 * Only the ledger copy inside the transaction is touched; the baseline of the live in-memory `pending` is inherited by the caller only after the ledger is confirmed persisted (see reworkTask),
	 * so a failed write or retry cannot pollute this round's credential early.
	 */
	private backfillPriorReportKey(rec: AssignedTaskRecord): void {
		const key = reportStatKey(
			rec.reportPath ??
				reportFile(
					this.host.paths,
					rec.taskId,
					rec.target,
					rec.generation,
					this.host.team.members[rec.target]?.sessionFile,
				),
		);
		if (rec.run && !rec.run.priorReportKey) rec.run.priorReportKey = key;
	}

	/**
	 * Drops the previous round's checklist once this rework actually landed (delivered or registered to run), in one dedicated transaction.
	 *
	 * The activation transaction commits before delivery, so clearing there would lose the plan whenever the handover is refused. Equally, the
	 * body may take a while to reach the member: the drop is therefore **conditional** on the plan still being the exact round captured before
	 * the handover, so a checklist the member wrote in the meantime is never deleted. The persistence outcome is returned instead of assumed.
	 */
	private clearPreviousRoundPlan(taskId: string, target: string, previous: PlanRoundSnapshot | undefined): PreviousPlanClear {
		const mutation = this.mutateAssignedTasks(
			(tasks, markDirty): PreviousPlanClear => {
				const rec = tasks.get(taskId);
				if (!rec || rec.target !== target || !rec.plan) return { status: "absent" };
				// Same-round duplicate (or a plan written after activation): it is the live round's own checklist, never drop it.
				if (!isPlanStaleFromReworkRegistration(rec)) return { status: "kept-newer-round" };
				if (!previous || !isSnapshotPlanRound(rec.plan, planEpochOf(rec), previous)) return { status: "kept-newer-round" };
				delete rec.plan;
				markDirty();
				return { status: "cleared" };
			},
			{ retry: { attempts: 0, intervalMs: 0 } },
		);
		return mutation.applied ? mutation.value : { status: "unpersisted", reason: mutation.reason };
	}

	/**
	 * After a successful R5 in-place delivery, persist the latest rework body (an independent single transaction, not part of the delivery gate).
	 *
	 * Delivery has already succeeded, so any kind of backfill failure must neither roll back nor resend; the return value must bring "which kind was not registered" back into the receipt.
	 * The CAS checks the ticket row, the same-round run identity and the old body at once: on concurrent rework / turn switch / finish it abandons the write and reports the conflict with the registered text,
	 * never overwriting someone's freshly registered requirement with a stale body. No global sequence number is introduced and the lock is never held across an await: without a reliable total order,
	 * the one that registered first wins.
	 */
	private persistAcceptedReworkText(
		taskId: string,
		target: string,
		previous: string | undefined,
		text: string,
		round: ReworkRoundIdentity,
		owner: string | undefined,
		from: string,
		actorGeneration?: number,
		previousPlan?: PlanRoundSnapshot,
	): { persist: AcceptedReworkPersist; planClear: PreviousPlanClear } {
		let planClear: PreviousPlanClear = { status: "absent" };
		const mutation = this.mutateAssignedTasks<AcceptedReworkPersist>(
			(tasks, markDirty) => {
				const rec = tasks.get(taskId);
				if (!rec || rec.target !== target || rec.state !== "active") return { status: "stale" };
				// Ownership must be compared against the "pre-delivery" snapshot: during the delivery wait a manager migration can change the assigner/department/run sender,
				// and still claiming registered would book the new ownership's registration onto the old dispatcher.
				if (owner !== undefined && reworkOwnerOf(rec) !== owner) return { status: "stale" };
				if (reworkRoundIdentityOf(rec) !== round) return { status: "stale" };
				// Same-name rehire / manager hand-over during the delivery wait: the requirement must not land on behalf of an identity that no longer owns it.
				const liveTeam = this.host.reload();
				const liveActor = verifyActorGeneration(liveTeam, from, actorGeneration);
				if (!liveActor.ok) return { status: "rejected", reason: liveActor.reason ?? "rework_task refused" };
				if (rec.target !== target || !this.canReworkRow(liveTeam, from, rec, true)) {
					return { status: "rejected", reason: `the ownership of task ${taskId} changed` };
				}
				// Identical text must not short-circuit outside the transaction either: during the wait someone may have written different text, so the transaction must re-check with the CAS on the old value.
				// The CAS must be decided *before* the checklist is touched: a dirty task map is committed as-is, so returning `unchanged`/`conflict`
				// after a deletion would still persist the deletion in this failing write.
				if (rec.lastReworkText === text) {
					// Same text registered before this delivery: a stale checklist that predates the registration is cleared, while a plan
					// written after that registration belongs to the current round and survives this same-round duplicate delivery.
					if (previous === text && rec.plan && previousPlan && isPlanStaleFromReworkRegistration(rec) && isSnapshotPlanRound(rec.plan, planEpochOf(rec), previousPlan)) {
						delete rec.plan;
						markDirty();
						planClear = { status: "cleared" };
					} else if (previous === text && rec.plan) {
						planClear = { status: "kept-newer-round" };
					}
					return { status: "unchanged" };
				}
				if (rec.lastReworkText !== previous) return { status: "conflict", registered: rec.lastReworkText ?? "" };
				// Only the winning (registered) write drops the previous round's checklist, and only when it is still the exact round captured
				// before the delivery: a plan the member wrote while the body was in flight belongs to the live round and survives.
				if (rec.plan) {
					if (previousPlan && isSnapshotPlanRound(rec.plan, planEpochOf(rec), previousPlan)) {
						delete rec.plan;
						markReworkPlanRegistration(rec, false);
						markDirty();
						planClear = { status: "cleared" };
					} else {
						markReworkPlanRegistration(rec, true);
						planClear = { status: "kept-newer-round" };
					}
				} else {
					markReworkPlanRegistration(rec, false);
				}
				rec.lastReworkText = text;
				delete rec.lastBlockerText;
				delete rec.lastBlockerAt;
				markDirty();
				return { status: "registered" };
			},
			{ retry: { attempts: 0, intervalMs: 0 } },
		);
		if (mutation.applied) return { persist: mutation.value, planClear };
		// The whole transaction (text and checklist together) was not persisted: neither claim is made. A callback that already decided
		// "cleared" before the disk write failed is downgraded, so the receipt states the drop did not persist instead of claiming it.
		return {
			persist: { status: "unpersisted", reason: mutation.reason },
			planClear: planClear.status === "absent" ? planClear : { status: "unpersisted", reason: mutation.reason },
		};
	}

	/**
	 * Explicit ticket rework primitive:
	 * performs the transactional ledger activation (R1–R6), the isolated worktree rebinding and the delivery scheduling for the given `taskId`;
	 * fully decoupled from `sendTalk`, so pure conversation cannot accidentally trigger a re-run or guess intent from the body.
	 */
	async reworkTask(
		from: string,
		taskIdRaw: string,
		text: string,
		signal?: AbortSignal,
		actorGeneration?: number,
	): Promise<ReworkTaskResult> {
		if (signal?.aborted) return { ok: false, status: "blocked", message: "rework_task was cancelled." };
		this.host.reload();
		const taskId = taskIdRaw.trim();
		if (!taskId) return { ok: false, status: "blocked", message: "rework_task requires a non-empty taskId." };
		const checkedText = validateReworkText(text);
		if (!checkedText.ok) return { ok: false, status: "blocked", message: checkedText.message };
		const cleanText = checkedText.text;

		if (this.host.isPaused) {
			return { ok: false, status: "blocked", message: "The team is paused; call resume (or /steward resume) before sending work back for rework." };
		}

		// A caller whose session belongs to a previous generation (same-name rehire) must never rework: this is the lock-free first line of defence,
		// the authoritative one runs against the roster read inside the ledger lock (see `writeMutation` / `persistAcceptedReworkText`).
		const actorVerdict = verifyActorGeneration(this.host.team, from, actorGeneration);
		if (!actorVerdict.ok) return { ok: false, status: "blocked", message: actorVerdict.reason ?? "rework_task refused" };

		this.reloadAssignedTasks();
		const initialRec = this.host.assignedTasks.get(taskId);
		if (!initialRec) {
			return {
				ok: false,
				status: "blocked",
				message: `Task ${taskId} does not exist or is already settled; rework was not sent.`,
			};
		}
		if (initialRec.target === "boss") {
			return {
				ok: false,
				status: "blocked",
				message: `Task ${taskId} is the boss root task; it cannot be sent back for rework — use update_task to adjust the goal.`,
			};
		}

		const verdict = authorize(this.host.team, {
			from,
			action: "rework_task",
			assigner: initialRec.assigner,
			assignerDepartment: initialRec.assignerDepartment,
		});
		if (!verdict.ok) return { ok: false, status: "blocked", message: verdict.reason ?? "rework_task refused" };

		const target = this.host.team.members[initialRec.target];
		if (!target) {
			return { ok: false, status: "error", message: `Task ${taskId} is owned by "${initialRec.target}", who is no longer on the roster; rework is not possible.` };
		}
		this.host.assertOpen(target.name);

		if (initialRec.state !== "pending_review" && initialRec.state !== "active") {
			return {
				ok: false,
				status: "blocked",
				message: `Task ${taskId} is in state ${initialRec.state} and has not started; use update_task to change the requirements.`,
			};
		}

		const wtRecord = this.host.worktreeOf(taskId);
		const wt = wtRecord && existsSync(wtRecord.path) ? wtRecord : undefined;

		// Legacy orphan: the ledger `state` sits at active, but the turn behind it has actually already failed and wrapped up.
		// It is an orphan only when all three hold: the report is `failed`, this process has no in-flight registration for it, and tasks.json has no open entry for it.
		let isFailedOrphan = false;
		if (initialRec.state === "active" && !this.host.pending.has(taskId)) {
			try {
				const journalIds = new Set(readTasks(this.host.paths).map((task) => task.taskId));
				if (!journalIds.has(taskId)) {
					const digest = existsSync(initialRec.reportPath) ? readReportDigest(initialRec.reportPath) : {};
					if (digest.status === "failed") isFailedOrphan = true;
				}
			} catch {
				// When the ledger/report cannot be read it is never judged an orphan: better to retry later than to re-queue work that may still be running.
			}
		}

		const fromLabel = from === "boss" ? "boss" : this.host.codenameOf(from);
		const taskHeader = mentionsIdentifier(cleanText, taskId) ? "" : ` (task ${taskId})`;
		const prevDeliverableNote = initialRec.deliverablePath
			? `\nPrevious deliverable: v${initialRec.deliverableVersion ?? 1} (${relative(this.host.paths.projectRoot, initialRec.deliverablePath)})`
			: "";
		const storedReworkText = `${cleanText}${prevDeliverableNote}`;
		const reworkMessage = `[rework from ${fromLabel}]${taskHeader}\n${storedReworkText}`;
		const reworkInsertMessage = initialRec.plan && !sameTextDuplicateKeepsPlan(initialRec, storedReworkText)
			? `${reworkMessage}\n(Previous plan was reset; if you need a checklist for rework, create it with plan({ steps: [...] }) before calling plan({ advance: true }).)`
			: reworkMessage;
		const sessionId = this.host.options.sessionId;
		const memberDirNow = this.host.pool.memberDir(target.name);

		const makePlan = (rec: AssignedTaskRecord): ReworkPlan => {
			const existingPending = this.host.pending.get(rec.taskId);
			const sameDir = wt ? existingPending?.reworkWorktree?.path === wt.path : !existingPending?.reworkWorktree;
			const mergeable = existingPending !== undefined && existingPending.started === undefined && sameDir;
			if (existingPending && mergeable) {
				return {
					pending: existingPending,
					prompt: appendReworkPrompt(existingPending.reworkPrompt, reworkMessage),
					...(wt ? { wt } : {}),
					merge: true,
					appendOnly: false,
					reportPath: rec.reportPath,
				};
			}
			const reworkPending = this.newPendingTask(
				target.name,
				rec.text,
				rec.assigner === "boss" ? undefined : rec.assigner,
				fromLabel,
				Boolean(wt),
				undefined,
				rec.readOnly === true,
				rec.brief?.writeScope,
			);
			// Keep the dispatching department recorded on the original ticket, so that after a former manager is demoted or transferred across departments newPendingTask does not drop assignerDepartment based on the current roster.
			if (rec.assignerDepartment) reworkPending.assignerDepartment = rec.assignerDepartment;
			reworkPending.reworkPrompt = reworkMessage;
			if (wt) reworkPending.reworkWorktree = wt;
			reworkPending.priorReportKey = reportStatKey(rec.reportPath);
			return {
				pending: reworkPending,
				prompt: reworkMessage,
				...(wt ? { wt } : {}),
				merge: false,
				appendOnly: false,
				reportPath: rec.reportPath,
			};
		};

		const plan = makePlan(initialRec);
		const livePendingBeforeLock = this.host.pending.get(taskId) as PendingWithDir | undefined;
		const needsLedgerWrite = (() => {
			if (initialRec.state === "pending_review") return true;
			if (initialRec.state !== "active") return false;
			if (isFailedOrphan && !livePendingBeforeLock) return true;
			if (inStartupWindow(livePendingBeforeLock)) return true;
			if (Boolean(plan.wt) && livePendingBeforeLock !== undefined && livePendingBeforeLock.started === undefined && memberDirNow === plan.wt?.path) {
				return true;
			}
			return Boolean(plan.wt) && memberDirNow !== plan.wt?.path;
		})();

		if (signal?.aborted) {
			return { ok: false, status: "blocked", message: "rework_task was cancelled." };
		}
		const sessionLockedHere = Boolean(sessionId && needsLedgerWrite && !this.host.releaseTaskSession);
		if (sessionId && needsLedgerWrite) {
			this.host.releaseTaskSession ??= lockTaskSession(this.host.paths, sessionId);
		}

		// One decision plus persistence inside the lock: the `active`/`reportedDone`/`generation`/`run` (including `priorReportKey`) needed to activate the rework
		// must be written in the same ledger transaction as "what this rework is going to run"; messages are only sent and the in-memory queue only attached after the write succeeds.
		// Registering reuse of an existing isolated directory must happen inside the directory share lock (see `withReusedWorktree`): otherwise prune's exclusive lock
		// cleanup can land between "ledger snapshot" and "this registration persisted" and delete the freshly reused directory based on an old snapshot.
		let persistedReworkText = false;
		let adoptedReviewVerdict:
			| { reviewer: string; generation: number; reviewTaskId: string }
			| undefined;
		const captureAdoptedVerdict = (rec: AssignedTaskRecord): void => {
			const rv = rec.reviewVerdict;
			if (!rv) return;
			if (rv.status !== "changes_required" && rv.status !== "gaps_found") return;
			if (rv.forVersion && rec.deliverableVersion && rv.forVersion !== rec.deliverableVersion) return;
			adoptedReviewVerdict = {
				reviewer: rv.reviewer,
				generation: rv.reviewerGeneration ?? this.host.team.members[rv.reviewer]?.generation ?? 1,
				reviewTaskId: rv.reviewTaskId,
			};
		};
		const writeMutation = () =>
			this.mutateAssignedTasks((tasks, markDirty): ReworkOutcome => {
					persistedReworkText = false;
					adoptedReviewVerdict = undefined;
					const rec = tasks.get(taskId);
					if (!rec) {
						return { id: taskId, kind: "R6", plan, delivery: "defer", why: "missing" };
					}
					// The lock-internal authoritative recheck: the roster is re-read here (a hand-over or a same-name rehire may have happened between the
					// entry check above and this write), so neither a stale generation nor a demoted manager can activate a rework.
					const liveTeam = this.host.reload();
					const liveActor = verifyActorGeneration(liveTeam, from, actorGeneration);
					if (!liveActor.ok) {
						return { id: taskId, kind: "R6", plan, delivery: "defer", why: "stale-actor", detail: liveActor.reason };
					}
					if (rec.target !== target.name) {
						return { id: taskId, kind: "R6", plan, delivery: "defer", why: "target-gone" };
					}
					if (!this.canReworkRow(liveTeam, from, rec, true)) {
						return { id: taskId, kind: "R6", plan, delivery: "defer", why: "mismatch" };
					}
					// Execution credential: a rework registration without a sessionId cannot write `run` (`toStoredTask` only reads rows with sessionId),
					// so the ledger's directory claim is used instead, letting prune / merge / drop see that this work still holds the original isolated directory.
					// Cleanup conditions are exactly the same as `run`: cleared by `clearTaskRun` on submit/failure/stop/finish/recovery cleanup;
					// registrations with a sessionId still use `run` as the credential and write no claim.
					if (sessionId) delete rec.worktreeClaim;
					// The claim carries an owner pid and this process's instance id: cross-process and same-process session-switch recovery both rely on them to judge liveness.
					else if (plan.wt && !rec.run) {
						rec.worktreeClaim = {
							path: plan.wt.path,
							createdAt: plan.wt.createdAt,
							ownerPid: process.pid,
							ownerInstanceId: this.host.instanceId,
						};
					}
					const pending = this.host.pending.get(taskId) as PendingWithDir | undefined;
					const started = pending?.started !== undefined;
					const dirReady = pending?.dirReady === true;
					// While the same member still has a running turn, isolated rework can only join the queue tail: this cell must land as `queued`,
					// otherwise the ledger would declare A active while the member still sits in B's worktree (and the rework/update entry points would repeat the lie).
					// Only isolated rework counts (`plan.wt`/`reworkWorktree`): non-isolated goes through insert piggybacking, with no queue round whose state could be restored.
					const isolatedQueue = plan.wt !== undefined || pending?.reworkWorktree !== undefined;
					const queuedBehind = isolatedQueue && !started && this.host.taskQueues.has(target.name);
					const activeOrphan = rec.state === "active" && isFailedOrphan && !pending;
					const memberDirInLock = this.host.pool.memberDir(target.name);
					const delivery = decideDelivery({
						...(pending ? { pending } : {}),
						hasTaskPromise: this.host.taskPromises.has(taskId),
						hasConcurrent: this.host.concurrentTasks.has(taskId),
						...(plan.wt ? { wtPath: plan.wt.path } : {}),
						...(memberDirInLock ? { memberDir: memberDirInLock } : {}),
						dirReady,
					});
					if (inStartupWindow(pending) && rec.state === "active") {
						plan.pending = pending as PendingWithDir;
						plan.merge = true;
						plan.appendOnly = true;
						plan.prompt = appendReworkPrompt(pending?.reworkPrompt, reworkMessage);
						if (rec.run) rec.run.reworkPrompt = plan.prompt;
						registerReworkText(rec, storedReworkText, true);
						delete rec.lastBlockerText;
						delete rec.lastBlockerAt;
						bumpTaskStateRevision(rec);
						persistedReworkText = true;
						this.backfillPriorReportKey(rec);
						markDirty();
						return { id: taskId, kind: "R5", plan, delivery: "defer" };
					}
					if (rec.state === "pending_review") {
						const nextReworkCount = (rec.reworkCount ?? 0) + 1;
						const reworkNow = Date.now();
						delete rec.deliverableReceiptPending;
						delete rec.deliverableDiffStat;
						delete rec.deliverableTouchedFiles;
						delete rec.deliverableVerifySummary;
						captureAdoptedVerdict(rec);
						delete rec.reviewVerdict;
						delete rec.acceptanceState;
						delete rec.deliveredAt;
						delete rec.reviewStartedAt;
						delete rec.reviewFinishedAt;
						delete rec.lastBlockerText;
						delete rec.lastBlockerAt;
						rec.roundStartedAt = reworkNow;
						rec.lastProgressAt = reworkNow;
						if (pending && started && dirReady) {
							rec.state = "active";
							rec.reportedDone = false;
							// A rework reopens accounting: the previous round's "done" marker must not suppress this round's metric,
							// or an aborted/cancelled rework round would lose its whole increment (the metric gate reads this marker).
							rec.metricStatus = undefined;
							registerReworkText(rec, storedReworkText, false);
							rec.reworkCount = nextReworkCount;
							bumpTaskStateRevision(rec);
							markDirty();
							return { id: taskId, kind: "R3", plan, delivery };
						}
						if (pending && started) {
							plan.pending = pending;
							plan.merge = true;
							plan.appendOnly = true;
							plan.prompt = appendReworkPrompt(pending.reworkPrompt, reworkMessage);
							rec.state = "active";
							rec.reportedDone = false;
							rec.metricStatus = undefined;
							registerReworkText(rec, storedReworkText, false);
							rec.reworkCount = nextReworkCount;
							bumpTaskStateRevision(rec);
							if (rec.run) rec.run.reworkPrompt = plan.prompt;
							this.backfillPriorReportKey(rec);
							markDirty();
							return { id: taskId, kind: "R4", plan, delivery: "defer" };
						}
						if (pending && rec.run) {
							plan.pending = pending;
							plan.merge = true;
							rec.state = queuedBehind ? "queued" : "active";
							rec.reportedDone = false;
							rec.metricStatus = undefined;
							registerReworkText(rec, storedReworkText, false);
							rec.reworkCount = nextReworkCount;
							bumpTaskStateRevision(rec);
							rec.run.reworkPrompt = plan.prompt;
							if (!rec.run.reworkWorktree && pending.reworkWorktree) rec.run.reworkWorktree = pending.reworkWorktree;
							this.backfillPriorReportKey(rec);
							markDirty();
							return { id: taskId, kind: "R2", plan, delivery };
						}
						if (pending) {
							plan.pending = pending;
							plan.merge = true;
							rec.state = queuedBehind ? "queued" : "active";
							rec.reportedDone = false;
							rec.metricStatus = undefined;
							registerReworkText(rec, storedReworkText, false);
							rec.reworkCount = nextReworkCount;
							bumpTaskStateRevision(rec);
							markDirty();
							return { id: taskId, kind: "R2b", plan, delivery };
						}
						rec.state = queuedBehind ? "queued" : "active";
						rec.reportedDone = false;
						rec.metricStatus = undefined;
						registerReworkText(rec, storedReworkText, false);
						rec.reworkCount = nextReworkCount;
						bumpTaskStateRevision(rec);
						rec.generation = plan.pending.generation;
						if (sessionId) rec.run = toRunSnapshot(plan.pending, sessionId);
						markDirty();
						return { id: taskId, kind: "R1", plan, delivery: "schedule" };
					}
					if (activeOrphan) {
						const reworkNow = Date.now();
						delete rec.deliverableReceiptPending;
						delete rec.deliverableDiffStat;
						delete rec.deliverableTouchedFiles;
						delete rec.deliverableVerifySummary;
						captureAdoptedVerdict(rec);
						delete rec.reviewVerdict;
						delete rec.acceptanceState;
						delete rec.deliveredAt;
						delete rec.reviewStartedAt;
						delete rec.reviewFinishedAt;
						delete rec.lastBlockerText;
						delete rec.lastBlockerAt;
						rec.roundStartedAt = reworkNow;
						rec.lastProgressAt = reworkNow;
						rec.state = queuedBehind ? "queued" : "active";
						rec.reportedDone = false;
						rec.metricStatus = undefined;
						registerReworkText(rec, storedReworkText, false);
						rec.reworkCount = (rec.reworkCount ?? 0) + 1;
						bumpTaskStateRevision(rec);
						rec.generation = plan.pending.generation;
						if (sessionId) rec.run = toRunSnapshot(plan.pending, sessionId);
						markDirty();
						return { id: taskId, kind: "R1", plan, delivery: "schedule" };
					}
					if (rec.state === "active" && plan.wt && memberDirInLock !== plan.wt.path) {
						// The rework instruction only gets its turn after the previous work wraps up; the ledger must not write it as active ahead of that.
						if (queuedBehind) {
							rec.state = "queued";
							markDirty();
						}
						const live = this.host.pending.get(taskId) as PendingWithDir | undefined;
						if (live) {
							plan.pending = live;
							if (live.started === undefined) plan.merge = true;
						}
						// Whether or not that round has already started, the latest rework requirement must be written in the same ledger transaction as this activation;
						// once it has started, only the body is appended and generation/run are untouched (a live turn's credential belongs to itself).
						registerReworkText(rec, storedReworkText, true);
						delete rec.lastBlockerText;
						delete rec.lastBlockerAt;
						markDirty();
						if (!live?.started && sessionId) {
							rec.generation = plan.pending.generation;
							rec.run = toRunSnapshot({ ...plan.pending, reworkPrompt: plan.prompt }, sessionId);
							this.backfillPriorReportKey(rec);
						}
						return { id: taskId, kind: "R4", plan, delivery };
					}
					if (rec.state === "active" && plan.wt && memberDirInLock === plan.wt.path) {
						const live = this.host.pending.get(taskId) as PendingWithDir | undefined;
						if (live && live.started === undefined) {
							plan.pending = live;
							plan.merge = true;
							if (rec.run) {
								rec.run.reworkPrompt = plan.prompt;
								this.backfillPriorReportKey(rec);
							}
							registerReworkText(rec, storedReworkText, true);
							delete rec.lastBlockerText;
							delete rec.lastBlockerAt;
							persistedReworkText = true;
							markDirty();
						}
						return { id: taskId, kind: "R5", plan, delivery };
					}
					return { id: taskId, kind: "R5", plan, delivery };
				});

		let mutation: TaskStoreMutation<ReworkOutcome> | undefined;
		if (needsLedgerWrite) {
			if (plan.wt) {
				const guarded = this.host.withReusedWorktree(taskId, plan.wt, writeMutation);
				if (!guarded.ok) {
					if (sessionLockedHere) {
						this.host.releaseTaskSession?.();
						this.host.releaseTaskSession = undefined;
					}
					return { ok: false, status: "blocked", message: guarded.reason };
				}
				mutation = guarded.value;
			} else {
				mutation = writeMutation();
			}
		}

		if (mutation && !mutation.applied) {
			return {
				ok: false,
				message: `Rework for task ${taskId} did not take effect: ${describeUnpersistedReason(mutation.reason)}; the ledger was not persisted and the message was not sent. Retry later.`,
			};
		}
		this.host.cancelAcceptanceForTask(taskId);
		if (adoptedReviewVerdict && !this.host.closing) {
			try {
				recordReviewerFindingAdopted(profileStorageOf(this.host.paths), adoptedReviewVerdict);
			} catch {
				// Best-effort profile update must not block rework.
			}
		}

		let authoritative: Map<string, AssignedTaskRecord>;
		try {
			authoritative = readTaskLedger(this.host.paths);
			this.reloadAssignedTasks();
		} catch (error) {
			return {
				ok: false,
				message: `Rework body for task ${taskId} was not sent: ledger read failed (${(error as Error).message}).`,
			};
		}
		// The R5 post-delivery backfill uses the "pre-delivery" version as its CAS base: during delivery another accepted rework may have registered first,
		// and comparing against the post-delivery snapshot would treat that registration as "the old value" and overwrite it (concurrent loss of the newest requirement).
		const persistBase = authoritative.get(taskId);
		const persistRound = persistBase ? reworkRoundIdentityOf(persistBase) : "no-run";

		const outcome: ReworkOutcome = mutation
			? mutation.value
			: {
					id: taskId,
					kind: "R5",
					plan,
					delivery: decideDelivery({
						...(livePendingBeforeLock ? { pending: livePendingBeforeLock } : {}),
						hasTaskPromise: this.host.taskPromises.has(taskId),
						hasConcurrent: this.host.concurrentTasks.has(taskId),
						...(plan.wt ? { wtPath: plan.wt.path } : {}),
						...(memberDirNow ? { memberDir: memberDirNow } : {}),
						dirReady: livePendingBeforeLock?.dirReady === true,
					}),
				};

		// The "append only" rerun path (`needsLedgerWrite === false`, the round is already running) performs no ledger transaction, so it cannot be rechecked
		// atomically. The best available guard runs here, right before delivery, against a roster read outside the lock: a same-name rehire or a manager
		// hand-over during the up-to-N ms between entry and delivery still refuses the body (the window is small, but it is not zero — this is best effort, not atomic).
		if (!needsLedgerWrite) {
			const liveTeam = this.host.reload();
			const liveActor = verifyActorGeneration(liveTeam, from, actorGeneration);
			if (!liveActor.ok) {
				return { ok: false, status: "blocked", message: `${liveActor.reason ?? "rework_task refused"}; the rework body was not sent.` };
			}
			const liveRow = this.host.assignedTasks.get(taskId);
			if (!liveRow || liveRow.target !== target.name || !this.canReworkRow(liveTeam, from, liveRow, true)) {
				return {
					ok: false,
					status: "blocked",
					message: `Rework for task ${taskId} was not sent: its ownership changed (or the task is gone) between the entry check and delivery.`,
				};
			}
		}

		if (outcome.kind === "R6") {
			const why =
				outcome.why === "mismatch"
					? "ownership changed / reassigned"
					: outcome.why === "target-gone"
						? `the task no longer belongs to ${target.name}`
						: outcome.why === "stale-actor"
							? (outcome.detail ?? "the caller's session belongs to a previous generation")
							: "already settled by another front-end";
			return {
				ok: false,
				message: `Could not activate rework for task ${taskId} on the ledger (${why}); the message was not sent.`,
			};
		}

		const misses: DeliveryMisses = { reasons: [], ids: new Set<string>(), ledger: authoritative };
		// The checklist this handover replaces, captured while the row is still pre-delivery: only that exact round may be dropped later, so a plan
		// the member writes while the body is in flight (its write identity moves on) stays as the live round's own checklist.
		const previousPlanRound = planRoundSnapshotOf(authoritative.get(taskId));
		// The baseline on the pending is inherited only after the ledger confirms persistence: on a failed write or retry the callback has already run once,
		// but the in-memory live-turn credential must not carry a baseline that was never persisted (otherwise a retry or a later snapshot takes it as evidence that this round already settled).
		if (mutation?.applied && outcome.plan.pending && !outcome.plan.pending.priorReportKey) {
			const persistedKey = authoritative.get(taskId)?.run?.priorReportKey;
			if (persistedKey) outcome.plan.pending.priorReportKey = persistedKey;
		}
		if (outcome.plan.merge) outcome.plan.pending.reworkPrompt = outcome.plan.prompt;
		if (outcome.delivery === "schedule") {
			if (!this.isIsolatedRework(outcome)) {
				this.host.pending.set(outcome.id, outcome.plan.pending);
			} else if (this.mayDeliver(outcome, { sent: false, owner: true }, misses)) {
				const failed = this.startRework(outcome.id, outcome.plan, outcome.plan.reportPath);
				if (failed) this.dropDelivery(outcome, failed, misses);
			}
		}

		if (outcome.kind !== "R5" && !outcome.plan.appendOnly) {
			await this.host.syncMemberContext(target.name, true);
		}

		const superior = isSuperiorOf(this.host.team, from, target);
		const talkStreaming: "steer" | "followUp" = superior ? "steer" : "followUp";
		let delivered = false;

		if (outcome.delivery === "schedule" && !this.isIsolatedRework(outcome)) {
			const ledgerReady = this.refreshReworkLedger(misses);
			if (!ledgerReady) {
				this.dropDelivery(outcome, `Rework for task ${outcome.id} was not sent: ledger read failed (cannot confirm the task is still valid).`, misses);
			} else if (this.host.taskQueues.has(target.name) && !this.host.isSerialTask(target.name)) {
				if (this.mayDeliver(outcome, { sent: false, owner: true }, misses)) {
					this.host.pending.set(outcome.id, outcome.plan.pending);
					let inserted = false;
					try {
						await this.host.pool.insert(target.name, reworkInsertMessage, undefined, talkStreaming);
						inserted = true;
					} catch {
						inserted = false;
					}
					delivered = inserted;
					const refreshed = this.refreshReworkLedger(misses);
					if (!refreshed) {
						this.dropDelivery(
							outcome,
							`Rework for task ${outcome.id} was not registered: ledger read failed (${inserted ? "body was delivered" : "body was not sent"}).`,
							misses,
						);
					} else if (this.mayDeliver(outcome, { sent: inserted, owner: true }, misses)) {
						if (inserted && this.host.taskQueues.has(target.name)) {
							this.host.concurrentTasks.add(outcome.id);
							const model = resolveMemberModelConfig(target, this.host.config, this.host.defaultModel, this.host.team).model;
							const usageNow = this.host.usageOf(target.name);
							this.host.usageTracker.activateConcurrent(
								outcome.id,
								{
									member: target.name,
									generation: outcome.plan.pending.generation,
									role: target.role,
									department: target.department ?? "",
									...(model ? { model } : {}),
									worktree: false,
									startedAt: Date.now(),
								},
								usageNow,
							);
							if (!this.host.isSerialTask(target.name)) {
								this.ensureActiveUsageBuckets(target.name, outcome.plan.pending.generation, usageNow);
							}
						} else {
							const failed = this.startRework(outcome.id, outcome.plan, outcome.plan.reportPath);
							if (failed) return { ok: false, status: "error", message: failed };
						}
					}
				}
			} else if (this.mayDeliver(outcome, { sent: false, owner: true }, misses)) {
				const failed = this.startRework(outcome.id, outcome.plan, outcome.plan.reportPath);
				if (failed) this.dropDelivery(outcome, failed, misses);
			}
		}

		if (outcome.delivery === "join" && !delivered) {
			const joinFresh = this.refreshReworkLedger(misses);
			if (!joinFresh) {
				this.dropDelivery(outcome, `Rework for task ${outcome.id} was not sent: ledger read failed (cannot confirm the task is still valid).`, misses);
			} else if (this.mayDeliver(outcome, { sent: false }, misses)) {
				let sent = false;
				try {
					const insertCall = this.host.pool.insert(target.name, reworkInsertMessage, undefined, talkStreaming);
					await (!mutation ? raceAbort(insertCall, signal) : insertCall);
					sent = true;
				} catch {
					if (!mutation && signal?.aborted) {
						return { ok: false, status: "blocked", message: "rework_task was cancelled." };
					}
					sent = false;
				}
				const refreshed = sent ? this.refreshReworkLedger(misses) : false;
				if (!sent) {
					this.dropDelivery(outcome, `Rework body for task ${outcome.id} could not be delivered (member session unavailable); the rework body was not sent.`, misses);
				} else if (!refreshed) {
					this.dropDelivery(outcome, `Rework for task ${outcome.id} was not registered: ledger read failed (body was delivered).`, misses);
				} else {
					this.mayDeliver(outcome, { sent: true }, misses);
					if ((outcome.kind === "R3" || outcome.kind === "R4") && !misses.ids.has(outcome.id)) {
						const model = resolveMemberModelConfig(target, this.host.config, this.host.defaultModel, this.host.team).model;
						const usageNow = this.host.usageOf(target.name);
						this.host.usageTracker.reopenTask(
							outcome.id,
							{
								member: target.name,
								generation: outcome.plan.pending.generation,
								role: target.role,
								department: target.department ?? "",
								...(model ? { model } : {}),
								worktree: Boolean(outcome.plan.wt),
								startedAt: outcome.plan.pending.metricBaseline?.startedAt ?? Date.now(),
							},
							usageNow,
						);
						if (!this.host.isSerialTask(target.name)) {
							this.ensureActiveUsageBuckets(target.name, outcome.plan.pending.generation, usageNow);
						}
					}
				}
			}
		}

		this.host.noteAwaitingReply(from, target.name);
		this.host.onChange();

		if (misses.reasons.length > 0 && misses.ids.has(outcome.id)) {
			return { ok: false, status: "error", message: [...new Set(misses.reasons)].join("; ") };
		}

		// R5 append-in-place does not enter the base transaction at all (a busy lock must never block this round's steer, see the ReworkKind table): after a successful
		// delivery a separate single transaction writes only `lastReworkText`; if this base transaction already persisted `lastReworkText`
		// (`persistedReworkText`), the retry-free backfill is skipped to avoid a false "not persisted yet" report when the lock is busy.
		let persistNote = "";
		let planNote = "";
		let persistRan = false;
		if (outcome.kind === "R5" && !outcome.plan.appendOnly && !(persistedReworkText && mutation?.applied)) {
			const backfill = this.persistAcceptedReworkText(
				taskId,
				target.name,
				persistBase?.lastReworkText,
				storedReworkText,
				persistRound,
				persistBase ? reworkOwnerOf(persistBase) : undefined,
				from,
				actorGeneration,
				previousPlanRound,
			);
			persistRan = true;
			persistNote = describeAcceptedReworkPersist(backfill.persist, outcome.delivery === "defer");
			planNote = describePreviousPlanClear(backfill.planClear);
		}

		// Every rework round starts a fresh checklist, but the previous one may only be dropped once this rework actually landed: the
		// activation transaction commits before delivery, so clearing inside it would lose the plan whenever the handover is refused
		// (a failed in-place insert, a dropped join). Success-only here means "delivered or registered to run"; the persisted counters
		// are then recomputed from the settled ledger right below (`refreshMemberPlanStatus`). The in-place append path below already
		// attempts exactly one best-effort accepted-text transaction (its single write also carries the clearing), so this dedicated
		// transaction only covers the branches that never took one — an unapplied best-effort write keeps the plan until the next round.
		if (!misses.ids.has(outcome.id) && !persistRan) {
			planNote = describePreviousPlanClear(this.clearPreviousRoundPlan(taskId, target.name, previousPlanRound));
		}
		// The two clearing points above (success-only dedicated transaction, accepted-text backfill) both ran before this refresh, so
		// the persisted {planDone,planTotal} fallback can no longer be read back from the dropped plan.
		this.host.refreshMemberPlanStatus(target.name);
		// Rework supersedes any buffered prior-round deliver/progress/blocker/stall notifications for this task.
		this.host.evictStaleNotificationsForTask(taskId);
		this.reconcileDependentTasks(taskId);
		const activeDependents = [...this.host.assignedTasks.values()].filter(
			(r) =>
				r.taskId !== taskId &&
				!r.waitingDependency &&
				r.dependsOn?.some((dep) => dep.taskId === taskId),
		);
		let dependentWarn = "";
		if (activeDependents.length > 0) {
			const sample = activeDependents
				.slice(0, 4)
				.map((r) => `${r.taskId}(${r.target}, ${r.state})`)
				.join(", ");
			const extra = activeDependents.length > 4 ? ` +${activeDependents.length - 4}` : "";
			dependentWarn = `\n[dependencies] Upstream ${taskId} was reworked while downstream task(s) are already in flight: ${sample}${extra} — decide whether to rework_task or cancel them.`;
			this.host.onWarning(`Upstream ${taskId} reworked while downstream task(s) are already in flight: ${sample}${extra}`);
		}
		this.host.armTailAlertWake();
		this.host.emitViz({
			kind: "message",
			from,
			fromLabel,
			to: target.name,
			toLabel: target.codename,
			messageKind: "talk",
			taskId,
			summary: cleanText,
		});
		// The receipt must reflect the true ledger state: when isolated rework joins someone else's queue tail it is `queued`, and the dispatcher must not be told "already active".
		const finalState = authoritative.get(taskId)?.state;
		const stateNote = finalState === "queued" ? " (queued; it switches back to the worktree automatically once the member's current task finishes)" : "";
		return {
			ok: true,
			taskId,
			target: target.name,
			codename: target.codename,
			...(finalState ? { state: finalState } : {}),
			message: `Sent task ${taskId} back to ${target.codename}(${target.name}) for rework${stateNote}. ${persistNote}${planNote}${dependentWarn}`,
		};
	}

	/**
	 * Whether this talk may change `rec`'s rework state (send back / reactivate): the dispatcher themselves, or a **boss that explicitly named the taskId**.
	 *
	 * Why boss needs an explicit taskId: `authorize` gives boss full authority, but a talk that names no ticket is just conversation;
	 * flipping a manager-dispatched `pending_review` ticket to active on the way would change someone else's schedule without negotiation.
	 * Why `rec.assigner === from` alone is not enough: `updateTask` calls `sendTalk` with a taskId, and the old rule treated a boss-named
	 * revision of a manager's ticket as pure conversation — the ledger stayed `pending_review` (the member saw no executable ticket) while `updateTask` replied
	 * "reactivated as active"; and a body containing a taskId could not match a rework candidate either, falling into the "all pending_review" fallback branch and activating **another** ticket.
	 */
	/**
	 * Ownership check for a rework row. `team` must be the roster read **inside the caller's lock** (`host.reload()`), never the snapshot taken before it:
	 * a manager hand-over (or a same-name rehire that makes someone else the incumbent) inside the lock must not let the old identity rework the row.
	 */
	private canReworkRow(team: Team, from: string, rec: AssignedTaskRecord, explicit: boolean): boolean {
		if (rec.assigner === from || (from === "boss" && explicit)) return true;
		return Boolean(
			rec.assignerDepartment && actingSuperiorOfDepartment(team, rec.assignerDepartment) === from,
		);
	}

	/**
	 * Attach a rework whose run snapshot is already persisted to the in-memory queue and start it.
	 *
	 * The ledger write already happened in one step during activation, so only memory is left here: hence `requireExistingRow` is mandatory —
	 * there is an `await syncMemberContext` between activation and enqueue, and another foreground may well have just finished this ticket; when the row is missing we can only give up,
	 * never rebuilding an already settled ticket from a pre-reload snapshot. The return value is the failure wording for `sendTalk`.
	 */
	private startRework(taskId: string, plan: ReworkPlan | undefined, reportPath: string): string | undefined {
		// Give up only when there is "no pending plan": if the pending of `plan.merge` has **no driver**, the dispatch side goes `schedule`,
		// and then it must really be enqueued — returning early would silently lose that body. `queueTask` is idempotent for an undriven pending
		// (`pending.set` the same instance + attach the chain once); already driven ones take `join`/`defer` on the dispatch side and never reach here.
		if (!plan) return undefined;
		// The window (append the body only, that round is already running) must not enqueue: queuing again would run the same body twice.
		if (plan.appendOnly) return undefined;
		// The recheck happens only at the caller's single place (`reworkDeliveryGate` re-reads the ledger every time): `queueTask`'s `requireExistingRow`
		// still covers the "missing row" path, and never re-enqueues an already settled ticket from an old snapshot.
		// `queueTask` is not async: the `requireExistingRow` validation is a **synchronous throw**, which `.catch()` cannot catch,
		// so without a try/catch the whole sendTalk blows up as a rejected promise (the member side gets an unhandled rejection instead of ok:false wording).
		try {
			void this.queueTask(taskId, plan.pending, reportPath, { requireExistingRow: true }).catch(() => {});
		} catch (error) {
			return `Failed to enqueue rework for task ${taskId}: ${error instanceof Error ? error.message : String(error)}; the message was not sent.`;
		}
		return undefined;
	}

	/**
	 * The last recheck before delivery/enqueue (outside the lock): the ledger row still exists, ownership is unchanged, and this registration was neither cancelled nor replaced.
	 *
	 * `finishTask`'s cancellation is a synchronous action (delete the ledger row + `pending.cancellation.abort()`), while `sendTalk` after activation
	 * still has to cross `await syncMemberContext` / `await pool.insert`. Without a recheck between the two, the body would still reach the member
	 * after a successful cancellation (the member would go and change already settled work), and pending/concurrent would be attached again — reviving a settled ticket.
	 *
	 * Returning `undefined` = deliverable; a string = the reason not to deliver (a conclusion shown straight to the dispatcher).
	 *
	 * `state.sent` decides which state the wording describes — the three states must be distinguished, otherwise the dispatcher is told a lie:
	 * - not sent (`sent: false`): not a single body was handed over → "rework body not sent", the caller returns `ok:false`;
	 * - sent but not registered (`sent: true`, i.e. after `insert`/enqueue succeeded, we find it cancelled/finished/reassigned) →
	 *   "body delivered, but the rework was not registered", caller `ok:false` (no recall of the delivered message, no lying about success);
	 * - registered: pass (`undefined`), the caller returns success.
	 */
	private mayDeliver(
		item: { id: string; plan: ReworkPlan },
		state: { sent: boolean; owner?: boolean },
		misses: DeliveryMisses,
	): boolean {
		const reason = this.reworkDeliveryGate(item.id, item.plan, state, misses.ledger);
		if (!reason) return true;
		this.dropDelivery(item, reason, misses);
		return false;
	}

	/**
	 * After delivering, read the authoritative ledger once more (the whole batch shares one snapshot): the pre-delivery snapshot is already stale, and
	 * finishes/reassignments inside the delivery window can only be seen by this read. A failed read returns false — the caller must treat it as "not sent" and never pass on an old snapshot.
	 */
	private refreshReworkLedger(misses: DeliveryMisses): boolean {
		try {
			misses.ledger = readTaskLedger(this.host.paths);
			this.reloadAssignedTasks();
			return true;
		} catch {
			return false;
		}
	}

	/** Record the reason for one "not delivered" item and drop this item's in-memory placeholder: `landed` counts only items not in `misses.ids`. */
	private dropDelivery(item: { id: string; plan: ReworkPlan }, reason: string, misses: DeliveryMisses): void {
		misses.reasons.push(reason);
		misses.ids.add(item.id);
		this.releaseAbandonedPending(item.id, item.plan);
	}

	private reworkDeliveryGate(
		taskId: string,
		plan: ReworkPlan,
		state: { sent: boolean; owner?: boolean },
		ledger: Map<string, AssignedTaskRecord>,
	): string | undefined {
		const pending = plan.pending as PendingWithDir;
		const suffix = state.sent ? "body was delivered but rework was not registered; follow the latest instructions." : "rework body was not sent.";
		if (pending.cancellation.signal.aborted) return `Task ${taskId} was cancelled; ${suffix}`;
		// Registration identity: the registration target of this talk must still be the one in memory. `owner` is only required on the path where "this item enqueues/attaches concurrently",
		// `join`/`steer` use the live pending of that turn anyway, and `plan.pending` is the object created this round, so a different identity is normal.
		const registered = this.host.pending.get(taskId) as PendingWithDir | undefined;
		if (state.owner && registered !== undefined && registered !== pending) {
			return `Rework registration for task ${taskId} was taken over by another talk; ${suffix}`;
		}
		// The authoritative row only trusts this on-disk snapshot: when `reloadAssignedTasks()` fails to read disk it keeps the old in-memory snapshot, so "row still there, ownership unchanged"
		// may be false and the body would go to a ticket already finished/reassigned on disk. The snapshot is read once per batch by the caller, and read failures fail closed uniformly.
		const rec = ledger.get(taskId);
		if (!rec) return `Task ${taskId} is already settled (no longer on the ledger); ${suffix}`;
		// Ownership is part of the ledger too: a row that was reassigned or had its dispatcher changed must never receive the old instruction on the original member.
		if (rec.target !== pending.target || rec.assigner !== (pending.assigner ?? "boss")) {
			return `Ownership of task ${taskId} changed (reassigned); ${suffix}`;
		}
		return undefined;
	}

	/**
	 * Isolation is only recognized on a "live pending".
	 *
	 * `plan.pending` may be a candidate object newly created by `planFor`: it only looks at "is there an unstarted pending for the same directory", ignoring
	 * `taskPromise`/`concurrent`, and when the member is already inside `wt.path` `liveWorktree()` returns undefined, so the
	 * new object carries no `reworkWorktree` — inferring isolation from it would misjudge an "isolated live pending" as a main-directory ticket,
	 * drive it with insert: the body enters the main-directory turn's session, not one word is written to `run.reworkPrompt`, and it is lost on restart.
	 */
	private isIsolatedRework(item: ReworkOutcome): boolean {
		const live = this.host.pending.get(item.id) as QueuedTask | undefined;
		return item.plan.pending.reworkWorktree !== undefined || live?.reworkWorktree !== undefined;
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

	/**
	 * The registration that was cancelled/failed: drop the in-memory placeholder created this round and never revive an already settled ticket.
	 *
	 * The body merged into someone else's live pending (`merge`) is untouched: that pending has its own driver, and its fate is decided by it (the cancelling side has most likely deleted it already).
	 */
	private releaseAbandonedPending(taskId: string, plan: ReworkPlan): void {
		if (plan.merge) return;
		if (this.host.pending.get(taskId) === plan.pending) {
			this.host.pending.delete(taskId);
			this.host.concurrentTasks.delete(taskId);
			plan.pending.cancellation.abort();
		}
		// Release the sessionId-less claim only when this instance has no in-flight/queued pending left for this taskId,
		// so a failed R5 join or a losing concurrent side does not wrongly clear the worktreeClaim of another live turn in the same instance.
		if (plan.wt && !this.host.options.sessionId && !this.host.pending.has(taskId)) {
			try {
				this.mutateAssignedTasks((tasks, markDirty) => {
					const rec = tasks.get(taskId);
					if (!rec || rec.run || rec.worktreeClaim?.ownerInstanceId !== this.host.instanceId) return;
					clearTaskRun(rec);
					markDirty();
				});
			} catch {
				// A failed release of a failed item does not affect the main path; recovery or shutdown later clears it by ownerInstanceId.
			}
		}
	}

	private liveAvailabilityOf(memberName: string): string {
		const live = this.host.tracker.get(memberName);
		if (!live) return "idle";
		if (live.state === "running") return "busy";
		if (live.state === "waiting") return "waiting";
		if (live.state === "stuck") return "stuck";
		if (live.state === "dead") return "dead";
		return "idle";
	}

	/**
	 * Render objective per-member profiles (familiar modules, completions, first-pass acceptance, rework counts, recent work).
	 * - `includeAll: false` (default, Boss `get_task`): enforces direct-chain boundaries (direct reports + level-1 managers +
	 *   vacant-dept staff) and attaches aggregated `dept modules` onto sitting managers without exposing subordinate names.
	 * - `includeAll: true` (human CLI `/steward profile`): shows every on-duty member across all departments.
	 */
	private summarizeTaskProfileMetrics(
		taskId: string,
		target: string,
		fallbackDurationMs?: number,
	): { durationMs?: number; tokens?: number } {
		let durationMs = 0;
		let tokens = 0;
		try {
			for (const row of readTaskMetrics(this.host.paths)) {
				if (row.taskId !== taskId || row.member !== target) continue;
				if (row.durationMs > 0) durationMs += row.durationMs;
				if (row.usage.total > 0) tokens += row.usage.total;
			}
		} catch {
			// Best-effort metrics lookup.
		}
		const resolvedDuration =
			durationMs > 0
				? durationMs
				: typeof fallbackDurationMs === "number" && Number.isFinite(fallbackDurationMs) && fallbackDurationMs > 0
					? fallbackDurationMs
					: undefined;
		return {
			...(resolvedDuration !== undefined ? { durationMs: resolvedDuration } : {}),
			...(tokens > 0 ? { tokens } : {}),
		};
	}

	getMemberProfilesText(
		options: { member?: string; module?: string; lang?: "en" | "zh"; includeAll?: boolean } = {},
	): string {
		this.host.reload();
		const team = this.host.team;
		const storage = profileStorageOf(this.host.paths);
		const store = readMemberProfiles(storage.profilesPath, storage.historyPaths, { metricsPaths: storage.metricsPaths });
		const includeAll = options.includeAll === true;
		const lang = options.lang ?? "en";

		const visibleNames = new Set<string>();
		if (includeAll) {
			for (const m of Object.values(team.members)) {
				if (m.role !== "boss") visibleNames.add(m.name);
			}
		} else {
			for (const m of Object.values(team.members)) {
				if (m.role === "boss") continue;
				if (!checkBossDirectCommandGate(team, m.name, "create_task")) {
					visibleNames.add(m.name);
				}
			}
		}

		const toSubject = (member: Member): ProfileSubject => {
			let deptModules: ProfileSubject["deptModules"];
			if (member.role === "manager" && member.department) {
				const dept = member.department;
				const subtreeMembers = Object.values(team.members)
					.filter(
						(m) =>
							m.role !== "boss" &&
							(m.department === dept || (Boolean(m.department) && isDescendantDepartment(team, m.department, dept))),
					)
					.map((m) => ({ name: m.name, generation: m.generation ?? 1 }));
				const agg = aggregateDepartmentModules(store, subtreeMembers);
				if (Object.keys(agg).length > 0) deptModules = agg;
			}
			return {
				name: member.name,
				codename: member.codename,
				role: member.role,
				...(member.department ? { department: member.department } : {}),
				generation: member.generation ?? 1,
				...(member.temporary ? { temporary: true } : {}),
				liveStatus: this.liveAvailabilityOf(member.name),
				...(deptModules ? { deptModules } : {}),
			};
		};

		const memberQuery = options.member?.trim();
		if (memberQuery) {
			const target = locate(team, memberQuery);
			if (!target || target.role === "boss") {
				return `${PROFILE_NOT_FOUND_PREFIX}${memberQuery}`;
			}
			if (!includeAll && !visibleNames.has(target.name)) {
				const dept = target.department ? departmentBy(team, target.department) : undefined;
				const mgr = dept?.manager ? team.members[dept.manager] : undefined;
				const mgrLabel = mgr ? `${mgr.codename}(${mgr.name})` : "their department manager";
				return `${PROFILE_DIRECT_CHAIN_PREFIX}${target.codename}(${target.name}) sits inside department "${target.department}" under sitting manager ${mgrLabel}. Inspect the manager's profile (their dept modules summarizes department familiarity) or delegate through them.`;
			}
			return formatMemberProfilesView([toSubject(target)], store, {
				moduleFilter: options.module,
				detailed: true,
				lang,
			});
		}

		const subjects = Object.values(team.members)
			.filter((m) => m.role !== "boss" && visibleNames.has(m.name))
			.sort((a, b) => {
				// Managers first, then by department and name for deterministic scanning.
				const roleRank = (r: Role) => (r === "manager" ? 0 : r === "worker" ? 1 : r === "reviewer" ? 2 : 3);
				return (
					roleRank(a.role) - roleRank(b.role) ||
					(a.department ?? "").localeCompare(b.department ?? "") ||
					a.name.localeCompare(b.name)
				);
			})
			.map(toSubject);

		return formatMemberProfilesView(subjects, store, {
			moduleFilter: options.module,
			detailed: false,
			lang,
		});
	}

	/** Reset/clear stored objective profiles (human CLI only; never touches `task-history.jsonl` or cost metrics). */
	resetMemberProfiles(target: "all" | string): { ok: boolean; target: string; clearedCount: number; message: string } {
		this.host.reload();
		const clean = target.trim();
		if (!clean) {
			return { ok: false, target: "", clearedCount: 0, message: "Specify a member name/codename or \"all\"." };
		}
		const storage = profileStorageOf(this.host.paths);
		const isAll = clean.toLowerCase() === "all";
		const matched = isAll ? undefined : locate(this.host.team, clean);
		const resolvedName = isAll ? "all" : matched && matched.role !== "boss" ? matched.name : clean;
		try {
			const { clearedCount } = resetMemberProfiles(storage, resolvedName);
			if (isAll) {
				return {
					ok: true,
					target: "all",
					clearedCount,
					message: `Cleared ${clearedCount} member profile(s) (task-history.jsonl and cost metrics preserved).`,
				};
			}
			return {
				ok: true,
				target: resolvedName,
				clearedCount,
				message:
					clearedCount > 0
						? `Cleared profile for ${matched ? `${matched.codename}(${resolvedName})` : resolvedName} (task-history.jsonl preserved).`
						: `Profile for ${matched ? `${matched.codename}(${resolvedName})` : resolvedName} is now empty (0 prior entries cleared).`,
			};
		} catch (error) {
			if (!(error instanceof MemberProfilesStoreError)) throw error;
			return {
				ok: false,
				target: resolvedName,
				clearedCount: 0,
				message: `Cannot reset member profiles (${error.reason === "unsupported-version" ? "unsupported store version" : "corrupt store"}): ${error.message}. The existing member-profiles.json was left untouched; repair or remove it manually, then retry.`,
			};
		}
	}

	getTaskText(
		options: { taskId?: string; section?: "all" | "plan" | "assigned" | "ready" | "profiles"; member?: string; module?: string } = {},
	): string {
		this.host.reload();
		const cleanId = options.taskId?.trim();
		if (!cleanId && (options.section === "profiles" || options.member?.trim() || options.module?.trim())) {
			return this.getMemberProfilesText({
				member: options.member,
				module: options.module,
				lang: "en",
				includeAll: false,
			});
		}
		// Unreadable ≠ empty ledger: answer with a recognizable read error first, instead of "task not found" over an empty/stale in-memory snapshot.
		const ledgerFault = this.host.taskStore.readFault;
		if (ledgerFault) {
			// The underlying ledger's error wording may still be Chinese: restate the reason after the English prefix uniformly, and the entry marks isError based on it.
			return ledgerFault.message.startsWith(TASK_LEDGER_UNREADABLE_PREFIX)
				? ledgerFault.message
				: `${TASK_LEDGER_UNREADABLE_PREFIX}: ${ledgerFault.message}`;
		}
		const now = Date.now();
		const formatInlinePlan = (plan: TaskPlanSnapshot | undefined): string => {
			if (!plan || plan.steps.length === 0) return "";
			const counts = planCounts(plan);
			const cur = counts.current ? ` · ${counts.current}` : "";
			return ` [plan ${counts.done}/${counts.total}${cur}]`;
		};
		if (cleanId) {
			if (cleanId.toLowerCase() === "goal") {
				const bossActive = this.assignedTasksOf("boss").find((r) => r.state === "active") ?? this.assignedTasksOf("boss")[0];
				const goal = bossActive ? extractTaskGoal(bossActive.text) : this.host.planState.task;
				return goal?.trim() ? `[GOAL]\n${goal.trim()}` : "No task goal has been set.";
			}
			const rec = this.host.assignedTasks.get(cleanId);
			if (rec) {
				const wt = rec.worktreeBranch ? `\nworktree: ${rec.worktreeBranch}` : "";
				const deliverableLine = rec.deliverablePath
					? `\nDeliverable: v${rec.deliverableVersion ?? 1} (${relative(this.host.paths.projectRoot, rec.deliverablePath)})`
					: "";
				const titleLine = rec.title ? `\nTitle: ${rec.title}` : "";
				const parentLine = rec.parentTaskId ? `\nParent task: ${rec.parentTaskId}` : "";
				const reviewOfLine = rec.reviewOf
					? `\nReview of: ${rec.reviewOf}${rec.reviewOfVersion ? ` (v${rec.reviewOfVersion})` : ""}`
					: "";
				const followUpOfLine = rec.followUpOf
					? `\nFollow-up of: ${rec.followUpOf}${rec.findingRef ? ` (${rec.findingRef})` : ""}`
					: "";
				const depsLine = rec.dependsOn?.length
					? `\nDepends on: ${formatDependencySummary(rec.dependsOn)}${rec.waitingDependency ? (rec.dependencyBlock ? ` (BLOCKED: ${rec.dependencyBlock.reason})` : " (waiting)") : " (satisfied)"}`
					: "";
				const statusLabel = rec.waitingDependency
					? rec.dependencyBlock
						? "blocked (dependency)"
						: "waiting_dependency"
					: rec.state;
				const activeReviewers = [...this.host.assignedTasks.values()].filter(
					(r) => r.reviewOf === rec.taskId && (r.state === "active" || r.state === "queued") && r.reportedDone !== true,
				);
				const reviewStatusLine = activeReviewers.length > 0
					? `\nReview status: reviewing (${activeReviewers.map((r) => `${r.target} · ${r.taskId}`).join(", ")})`
					: rec.reviewVerdict && (!rec.reviewVerdict.forVersion || !rec.deliverableVersion || rec.reviewVerdict.forVersion === rec.deliverableVersion)
						? `\nReview verdict: ${rec.reviewVerdict.status} by ${rec.reviewVerdict.reviewerLabel}(${rec.reviewVerdict.reviewer})${rec.reviewVerdict.forVersion ? ` on v${rec.reviewVerdict.forVersion}` : ""}${rec.reviewVerdict.summary ? ` — ${rec.reviewVerdict.summary}` : ""}${rec.reviewVerdict.reportPath ? ` (${rec.reviewVerdict.reportPath})` : ""}`
						: "";
				const acceptanceLine = rec.acceptanceState && (!rec.deliverableVersion || rec.acceptanceState.forVersion === rec.deliverableVersion)
					? (() => {
							const ev = compactAcceptanceEvidence(rec.acceptanceState);
							const detailParts = [
								rec.acceptanceState.stage,
								...(ev ? [ev] : []),
								...(rec.acceptanceState.reviewer ? [`reviewer=${rec.acceptanceState.reviewer}`] : []),
								...(rec.acceptanceState.blockReason ? [`blocked: ${rec.acceptanceState.blockReason}`] : []),
							];
							return `\nAcceptance: ${detailParts.join(" · ")}`;
						})()
					: rec.acceptance
						? `\nAcceptance policy: ${[
								rec.acceptance.checks?.length ? `${rec.acceptance.checks.length} check(s)` : undefined,
								rec.acceptance.review ? `review=${rec.acceptance.review}` : undefined,
								rec.acceptance.reviewer ? `reviewer=${rec.acceptance.reviewer}` : undefined,
							]
								.filter(Boolean)
								.join(", ")}`
						: "";
				const timelineParts: string[] = [];
				const effectiveStartedAt = rec.startedAt ?? rec.run?.started?.at;
				if (effectiveStartedAt) timelineParts.push(`started ${formatDuration(Math.max(0, now - effectiveStartedAt))} ago`);
				if ((rec.reworkCount ?? 0) >= 1 && rec.roundStartedAt) {
					timelineParts.push(`rework #${rec.reworkCount} round ${formatDuration(Math.max(0, now - rec.roundStartedAt))}`);
				}
				if ((rec.state === "active" || rec.state === "queued") && rec.lastProgressAt) {
					timelineParts.push(`last progress ${formatDuration(Math.max(0, now - rec.lastProgressAt))} ago`);
				}
				if (rec.deliveredAt) timelineParts.push(`delivered ${formatDuration(Math.max(0, now - rec.deliveredAt))} ago`);
				if (rec.reviewStartedAt) {
					if (rec.reviewFinishedAt && rec.reviewFinishedAt >= rec.reviewStartedAt) {
						timelineParts.push(`reviewed in ${formatDuration(Math.max(0, rec.reviewFinishedAt - rec.reviewStartedAt))}`);
					} else {
						timelineParts.push(`review ${formatDuration(Math.max(0, now - rec.reviewStartedAt))}`);
					}
				}
				const timelineLine = timelineParts.length > 0 ? `\nTimeline: ${timelineParts.join(" · ")}` : "";
				const planBlock = rec.plan && rec.plan.steps.length > 0
					? (() => {
							const counts = planCounts(rec.plan);
							const age = formatDuration(Math.max(0, now - rec.plan.updatedAt));
							return `\n\n[PLAN ${counts.done}/${counts.total} · updated ${age} ago]\n${renderPlanTreeLines(rec.plan).join("\n")}`;
						})()
					: "";
				const reworkBlock = rec.lastReworkText ? `\n\n[${REWORK_SECTION_MARKER}]\n${rec.lastReworkText}` : "";
				const taskNotesBlock = rec.notes && rec.notes.length > 0
					? `\n\n[TASK NOTES]\n${formatNumberedNotes(rec.notes)}`
					: "";
				const verLedger = readTaskVerification(this.host.paths, rec.taskId);
				const verWt = this.host.worktreeOf(rec.taskId);
				const verBlockText =
					verLedger.entries.length > 0 || (rec.acceptance?.checks?.length ?? 0) > 0
						? formatVerificationBlock({
								entries: verLedger.entries,
								liveFingerprint:
									verWt && existsSync(verWt.path)
										? computeWorktreeContentFingerprint(verWt.path)
										: rec.acceptanceState?.contentFingerprint,
								requiredChecks: rec.acceptance?.checks,
								now,
							})
						: "";
				const verificationBlock = verBlockText ? `\n\n${verBlockText}` : "";
				const trackingBlock = this.formatFollowUpTrackingBlock(rec.taskId, rec.dismissedFindings);
				const last = rec.lastReportText ? `\n\n[LAST REPORT]\n${rec.lastReportText}` : "";
				const ownerLabel = rec.target === "boss" ? "boss" : this.host.codenameOf(rec.target);
				return `[TASK ${rec.taskId}]${titleLine}\nStatus: ${statusLabel}\nOwner: ${ownerLabel}\nAssigner: ${rec.assignerLabel}${parentLine}${reviewOfLine}${followUpOfLine}${depsLine}${reviewStatusLine}${acceptanceLine}${timelineLine}${wt}${deliverableLine}\nReport: ${rec.reportPath}\n\n${rec.text}${reworkBlock}${taskNotesBlock}${planBlock}${verificationBlock}${trackingBlock}${last}`;
			}
			const pending = this.host.pending.get(cleanId);
			if (pending) {
				return `[TASK ${cleanId}]\nStatus: active\nOwner: ${this.host.codenameOf(pending.target)}\nAssigner: ${pending.sender}\n\n${pending.text}`;
			}
			let histMatch: TaskHistoryRecord | undefined;
			try {
				const allHistory = readTaskHistoryAll(this.host.paths);
				histMatch = allHistory.find((h) => h.taskId === cleanId);
			} catch {
				histMatch = undefined;
			}
			if (histMatch) {
				const hTitle = histMatch.title ? `\nTitle: ${histMatch.title}` : "";
				const hParent = histMatch.parentTaskId ? `\nParent task: ${histMatch.parentTaskId}` : "";
				const hReviewOf = histMatch.reviewOf ? `\nReview of: ${histMatch.reviewOf}` : "";
				const hFollowUp = histMatch.followUpOf
					? `\nFollow-up of: ${histMatch.followUpOf}${histMatch.findingRef ? ` (${histMatch.findingRef})` : ""}`
					: "";
				const hReport = histMatch.deliverablePath ?? histMatch.reportPath;
				const hReportLine = hReport ? `\nReport: ${relative(this.host.paths.projectRoot, hReport) || hReport}` : "";
				const hSummary = histMatch.summary ? `\n\n[SUMMARY]\n${histMatch.summary}` : "";
				const hTracking = this.formatFollowUpTrackingBlock(histMatch.taskId, histMatch.dismissedFindings);
				return `[TASK ${histMatch.taskId}]${hTitle}\nStatus: closed (${histMatch.outcome}${histMatch.mergedAt ? ", merged" : ""})\nOwner: ${histMatch.targetLabel}\nAssigner: ${histMatch.assignerLabel}${hParent}${hReviewOf}${hFollowUp}${hReportLine}${hSummary}${hTracking}`;
			}
			return `${TASK_NOT_FOUND_PREFIX}${cleanId}`;
		}

		if (options.section === "ready") {
			const ready = this.host.formatReadyQueue("boss");
			if (ready === undefined) {
				return `${TASK_LEDGER_UNREADABLE_PREFIX}: unable to read tasks.json`;
			}
			return ready;
		}

		const allRecords = [...this.host.assignedTasks.values()];
		const bossRecords = allRecords.filter((rec) => rec.target === "boss");
		const visibleBossMemberNames = new Set(bossVisibleMembers(this.host.team).allVisible.map((m) => m.name));
		const bossActingMembers = Object.values(this.host.team.members).filter(
			(m) => m.role !== "boss" && !visibleBossMemberNames.has(m.name) && actingSuperiorOfMember(this.host.team, m) === "boss",
		);
		for (const m of bossActingMembers) visibleBossMemberNames.add(m.name);
		const isBossActingOnTask = (rec: AssignedTaskRecord): boolean => {
			const assignerDept = rec.assignerDepartment?.trim();
			if (assignerDept && actingSuperiorOfDepartment(this.host.team, assignerDept) === "boss") return true;
			const targetDept = this.host.team.members[rec.target]?.department?.trim();
			if (targetDept && actingSuperiorOfDepartment(this.host.team, targetDept) === "boss") return true;
			return false;
		};
		// The boss overview shows only the tickets and states of members visible at two levels (plus tickets dispatched by boss himself or delegated to boss because a level is vacant); third-level execution details stay transparent;
		// an explicit query by taskId (the branch above) is unrestricted, so boss can review and merge any worktree.
		const memberRecords = allRecords.filter(
			(rec) => rec.target !== "boss" && (visibleBossMemberNames.has(rec.target) || rec.assigner === "boss" || isBossActingOnTask(rec)),
		);
		const visiblePlanRecords = allRecords.filter(
			(rec) => rec.target === "boss" || visibleBossMemberNames.has(rec.target) || rec.assigner === "boss" || isBossActingOnTask(rec),
		);
		const rawGoal = this.host.planState.task?.trim();
		const section = options.section ?? "assigned";
		const parts: string[] = [];

		if (section === "assigned" && options.section === undefined && bossRecords.length === 0 && rawGoal) {
			parts.push(`[GOAL]\n${rawGoal}`);
		}

		if (section === "all" || section === "plan") {
			const withPlan = visiblePlanRecords.filter((rec) => rec.plan && rec.plan.steps.length > 0);
			if (withPlan.length === 0) {
				if (rawGoal && bossRecords.length === 0) {
					parts.push(`[GOAL]\n${rawGoal}\n\n[ACTIVE PLANS]\nNo active plans registered.`);
				} else {
					parts.push("[ACTIVE PLANS]\nNo active plans registered.");
				}
			} else {
				const planBlocks = [`[ACTIVE PLANS ${withPlan.length}]`];
				for (const rec of withPlan) {
					const ownerLabel = rec.target === "boss" ? "boss" : `${this.host.codenameOf(rec.target)}(${rec.target})`;
					const age = formatDuration(Math.max(0, now - rec.plan!.updatedAt));
					const goal = extractTaskGoal(rec.text).replace(/\s+/g, " ").trim();
					const shortGoal = clipText(goal, 80);
					planBlocks.push(`- ${ownerLabel} · ${rec.taskId} (updated ${age} ago) · ${shortGoal}`);
					for (const line of renderPlanTreeLines(rec.plan!, { indent: "  " })) {
						planBlocks.push(line);
					}
				}
				parts.push(planBlocks.join("\n"));
			}
		}

		if (section === "all" || section === "assigned") {
			if (bossRecords.length > 0) {
				const bossLines = [`[BOSS TASKS ${bossRecords.length}]`];
				for (const rec of bossRecords) {
					const summary = rec.title ? rec.title : clipText(extractTaskGoal(rec.text).replace(/\s+/g, " ").trim(), 140);
					bossLines.push(`- ${rec.taskId} [${rec.state}]${formatInlinePlan(rec.plan)} · ${summary}`);
				}
				parts.push(bossLines.join("\n"));
			}
			const members = [...bossVisibleMembers(this.host.team).allVisible, ...bossActingMembers];
			if (members.length > 0) {
				const byStatus = new Map(this.host.tracker.all().map((s) => [s.name, s]));
				const pendingByMember = new Map<string, string[]>();
				const planByMember = new Map<string, TaskPlanSnapshot>();
				for (const rec of memberRecords) {
					if (rec.state === "pending_review") {
						const list = pendingByMember.get(rec.target) ?? [];
						list.push(rec.taskId);
						pendingByMember.set(rec.target, list);
					} else if (rec.state === "active" && rec.plan && !planByMember.has(rec.target)) {
						planByMember.set(rec.target, rec.plan);
					}
				}
				const statusLines = ["[TEAM STATUS]"];
				for (const member of [...members].sort((a, b) => a.name.localeCompare(b.name))) {
					const st = byStatus.get(member.name);
					const state = st?.state ?? "idle";
					const dept = member.department?.trim() || "direct";
					const job = st?.taskId ? ` · ${st.taskId}` : "";
					const activePlan = planByMember.get(member.name);
					const planPart = activePlan
						? (() => {
								const c = planCounts(activePlan);
								return ` · plan ${c.done}/${c.total}${c.current ? `(${c.current})` : ""}`;
							})()
						: st?.planTotal
							? ` · plan ${st.planDone ?? 0}/${st.planTotal}`
							: "";
					const reviews = pendingByMember.get(member.name) ?? [];
					const reviewPart = reviews.length > 0 ? ` · pending_review: ${reviews.join(", ")}` : "";
					const note = st ? safeStatusNote(st.note) : undefined;
					const notePart = note && !(state === "idle" && note === "last task failed") ? ` · ${note}` : "";
					statusLines.push(`- ${this.host.codenameOf(member.name)}(${member.role}) · ${dept} · ${state}${job}${planPart}${reviewPart}${notePart}`);
				}
				parts.push(statusLines.join("\n"));
			}
			if (memberRecords.length === 0) {
				parts.push("[ASSIGNED TASKS]\nNo unclosed member tasks.");
			} else {
				const lines = [`[ASSIGNED TASKS ${memberRecords.length}]`];
				const waitingLines: string[] = [];
				for (const rec of memberRecords) {
					const wt = rec.worktreeBranch ? ` worktree=${rec.worktreeBranch}` : "";
					const parentTag = rec.parentTaskId ? ` parent=${rec.parentTaskId}` : "";
					const summary = rec.title ? rec.title : clipText(extractTaskGoal(rec.text).replace(/\s+/g, " ").trim(), 140);
					const stateTag = rec.waitingDependency
						? rec.dependencyBlock
							? "blocked:dep"
							: "waiting:dep"
						: rec.state;
					lines.push(`- ${rec.taskId} [${stateTag}] ${this.host.codenameOf(rec.target)} ← ${rec.assignerLabel}${parentTag}${wt}${formatInlinePlan(rec.plan)} · ${summary}`);
					if (rec.waitingDependency && !rec.dependencyBlock && rec.dependsOn?.length) {
						waitingLines.push(`  ${rec.taskId} → ${formatDependencySummary(rec.dependsOn)}`);
					}
				}
				parts.push(lines.join("\n"));
				if (waitingLines.length > 0) {
					parts.push(`[WAITING DEPENDENCY]\n${waitingLines.join("\n")}`);
				}
			}
			if (section === "assigned" && options.section === undefined && allRecords.some((r) => r.plan?.steps.length)) {
				parts.push('Team-wide plan tree: get_task({ section: "plan" })');
			}
		}
		return parts.join("\n\n");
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

	private formatFollowUpTrackingBlock(
		sourceTaskId: string,
		dismissedFindings?: readonly DismissedFinding[],
	): string {
		const lines: string[] = [];
		const openIds = new Set<string>();
		for (const rec of this.host.assignedTasks.values()) {
			if (rec.followUpOf !== sourceTaskId) continue;
			openIds.add(rec.taskId);
			const refLabel = rec.findingRef ? `${rec.findingRef} ` : "";
			const owner = rec.target === "boss" ? "boss" : this.host.codenameOf(rec.target);
			let badge = rec.waitingDependency ? (rec.dependencyBlock ? "blocked (dependency)" : "waiting_dependency") : rec.state;
			if (rec.state === "pending_review") {
				if (rec.reviewVerdict?.status === "accepted") badge = "pending_review · Review passed";
				else if (rec.reviewVerdict?.status === "changes_required") badge = "pending_review · Changes Required";
				else if (rec.reviewVerdict?.status === "gaps_found") badge = "pending_review · Gaps Found";
				else if (rec.acceptanceState?.stage === "ready") badge = "pending_review · verified ✓";
				else if (rec.acceptanceState?.stage === "blocked") badge = "pending_review · BLOCKED";
			}
			const titlePart = rec.title ? ` (${rec.title})` : "";
			lines.push(`- ${refLabel}-> ${rec.taskId} (${owner})${titlePart} · ${badge}`);
		}
		try {
			for (const h of readTaskHistoryAll(this.host.paths)) {
				if (h.followUpOf !== sourceTaskId || openIds.has(h.taskId)) continue;
				const refLabel = h.findingRef ? `${h.findingRef} ` : "";
				const titlePart = h.title ? ` (${h.title})` : "";
				const statusParts: string[] = [h.outcome];
				if (h.outcome === "done") statusParts.push("verified ✓");
				if (h.mergedAt) statusParts.push("merged");
				lines.push(`- ${refLabel}-> ${h.taskId} (${h.targetLabel})${titlePart} · ${statusParts.join(" · ")}`);
			}
		} catch {
			// Best-effort history scan.
		}
		for (const d of dismissedFindings ?? []) {
			lines.push(`- ${d.ref} -> dismissed — ${d.reason}`);
		}
		return lines.length > 0 ? `\n\n[FOLLOW-UP TRACKING]\n${lines.join("\n")}` : "";
	}

	async finishTask(
		actor: string,
		taskId: string,
		options: {
			outcome?: "done" | "cancelled";
			summary?: string;
			wrapUpWaitMs?: number;
			actorGeneration?: number;
			cascade?: boolean;
			cascadeFromParent?: string;
			merge?: boolean;
			strategy?: WorktreeMergeStrategy;
			message?: string;
			dismissedFindings?: DismissedFinding[];
		} = {},
	): Promise<FinishTaskResult> {
		this.host.reload();
		const cleanId = taskId.trim();
		if (this.finishingTasks.has(cleanId)) {
			return { ok: false, message: `Task ${cleanId} is being settled; wait and do not call again.` };
		}
		this.finishingTasks.add(cleanId);
		try {
			const result = await this.finishTaskLocked(actor, cleanId, options);
			if (result.ok) {
				this.unresumedTaskIds.delete(cleanId);
				// A settled ticket is a real lifecycle transition: when the boss is not waiting, finish produces no boss-bound footer at all,
				// so without this a spent retry budget would leave the remaining stragglers silent for the rest of the session.
				this.host.armTailAlertWake();
			}
			return result;
		} finally {
			this.finishingTasks.delete(cleanId);
		}
	}

	/**
	 * Finish several tasks in bulk: topologically sort by "child before parent / member ticket before the boss root ticket" and call `finishTask` one by one,
	 * so the model can close several child tickets plus their parent/root in a single call; one failure does not block the others, and each outcome is reported.
	 */
	async finishTasks(
		actor: string,
		taskIds: readonly string[],
		options: {
			outcome?: "done" | "cancelled";
			summary?: string;
			actorGeneration?: number;
			cascade?: boolean;
			merge?: boolean;
			strategy?: WorktreeMergeStrategy;
			message?: string;
			itemOverrides?: ReadonlyMap<string, FinishTaskItemOverride>;
		} = {},
	): Promise<BatchFinishTaskResult> {
		const outcome: "done" | "cancelled" = options.outcome === "cancelled" ? "cancelled" : "done";
		const unique: string[] = [];
		const seen = new Set<string>();
		for (const raw of taskIds) {
			const clean = String(raw ?? "").trim();
			if (!clean || seen.has(clean)) continue;
			seen.add(clean);
			unique.push(clean);
		}
		if (unique.length === 0) {
			return {
				ok: false,
				outcome,
				results: [],
				succeeded: 0,
				failed: 0,
				message: "finish_task requires at least one valid taskId.",
			};
		}

		this.host.reload();
		const ordered = this.orderBatchFinishIds(unique);
		const results: BatchFinishTaskItem[] = [];
		const alreadyCascadedBy = new Map<string, string>();
		const conflictedMergeDirs = new Map<string, string>();
		let succeeded = 0;
		let failed = 0;
		for (const id of ordered) {
			const cascadedParent = alreadyCascadedBy.get(id);
			if (cascadedParent && !this.host.assignedTasks.has(id) && !this.host.pending.has(id)) {
				succeeded += 1;
				results.push({
					taskId: id,
					ok: true,
					message: `Already cascade-cancelled with parent task ${cascadedParent}.`,
				});
				continue;
			}
			const override = options.itemOverrides?.get(id);
			const itemMerge = override?.merge !== undefined ? override.merge : options.merge;
			const itemStrategy = override?.strategy !== undefined ? override.strategy : options.strategy;
			const itemMessage = override?.message !== undefined ? override.message : options.message;
			const itemSummary = override?.summary !== undefined ? override.summary : options.summary;
			const itemDismissed = override?.dismissedFindings;
			const itemOptions = {
				outcome,
				...(itemSummary !== undefined ? { summary: itemSummary } : {}),
				...(options.actorGeneration !== undefined ? { actorGeneration: options.actorGeneration } : {}),
				...(options.cascade !== undefined ? { cascade: options.cascade } : {}),
				...(itemMerge ? { merge: true } : {}),
				...(itemStrategy !== undefined ? { strategy: itemStrategy } : {}),
				...(itemMessage !== undefined ? { message: itemMessage } : {}),
				...(itemDismissed?.length ? { dismissedFindings: itemDismissed } : {}),
			};
			const wtBefore = itemMerge === true ? this.host.worktreeOf(id) : undefined;
			const targetDir = wtBefore ? (wtBefore.parentPath?.trim() || this.host.cwd) : undefined;
			const conflictBlocker = targetDir ? conflictedMergeDirs.get(targetDir) : undefined;
			if (conflictBlocker) {
				failed += 1;
				const label = targetDir === this.host.cwd ? "the root repository" : targetDir;
				results.push({
					taskId: id,
					ok: false,
					message: `Skipped merge + close: ${conflictBlocker} left a merge conflict in ${label}; resolve or abort that conflict first, then settle ${id}.`,
				});
				continue;
			}
			const res = await this.finishTask(actor, id, itemOptions);
			if (res.ok) {
				succeeded += 1;
				for (const cid of res.cascadedTaskIds ?? []) alreadyCascadedBy.set(cid, res.taskId);
				results.push({
					taskId: res.taskId,
					ok: true,
					target: res.target,
					codename: res.codename,
					...(res.reportPath ? { reportPath: res.reportPath } : {}),
					message: res.message,
				});
			} else {
				if (targetDir && pendingGitState(targetDir)) {
					conflictedMergeDirs.set(targetDir, id);
				}
				failed += 1;
				results.push({
					taskId: id,
					ok: false,
					message: res.message,
					...(res.messageZh ? { messageZh: res.messageZh } : {}),
				});
			}
		}

		const actionLabel = outcome === "cancelled" ? "cancelled" : "settled";
		const header =
			failed === 0
				? `${succeeded} task(s) ${actionLabel} in batch:`
				: succeeded > 0
					? `Batch partially ${actionLabel} (succeeded ${succeeded} / failed ${failed}):`
					: `Batch ${actionLabel} failed (${failed} task(s) total):`;
		const lines = results.map((item) => {
			const mark = failed === 0 ? "-" : item.ok ? "✓" : "✗";
			const who = item.codename ? ` (${item.codename})` : "";
			return `${mark} ${item.taskId}${who}: ${item.message}`;
		});
		// Chinese counterpart of the whole receipt, built only when a failed item actually carries a refusal copy (the human card picks it on a zh UI).
		const linesZh = results.map((item) => {
			const mark = failed === 0 ? "-" : item.ok ? "✓" : "✗";
			const who = item.codename ? ` (${item.codename})` : "";
			return `${mark} ${item.taskId}${who}: ${item.messageZh ?? item.message}`;
		});
		const headerZh =
			failed === 0
				? `本批 ${outcome === "cancelled" ? "已取消" : "已结单"} ${succeeded} 项：`
				: succeeded > 0
					? `本批部分${outcome === "cancelled" ? "取消" : "结单"}（成功 ${succeeded} / 失败 ${failed}）：`
					: `本批${outcome === "cancelled" ? "取消" : "结单"}失败（共 ${failed} 项）：`;
		return {
			ok: failed === 0,
			outcome,
			results,
			succeeded,
			failed,
			message: `${header}\n${lines.join("\n")}`,
			...(results.some((item) => item.messageZh !== undefined) ? { messageZh: `${headerZh}\n${linesZh.join("\n")}` } : {}),
		};
	}

	/** Bulk-finish topological order: child tasks before parent/root tasks, non-boss member tasks before the boss root task; the same layer keeps call order. */
	private orderBatchFinishIds(ids: readonly string[]): string[] {
		if (ids.length <= 1) return [...ids];
		const idSet = new Set(ids);
		const indexOf = new Map(ids.map((id, idx) => [id, idx]));
		const dependents = new Map<string, Set<string>>();
		const inDegree = new Map<string, number>();
		for (const id of ids) {
			dependents.set(id, new Set());
			inDegree.set(id, 0);
		}
		const addEdge = (before: string, after: string): void => {
			if (before === after || !idSet.has(before) || !idSet.has(after)) return;
			const next = dependents.get(before)!;
			if (next.has(after)) return;
			next.add(after);
			inDegree.set(after, (inDegree.get(after) ?? 0) + 1);
		};
		const bossRoots = ids.filter((id) => this.host.assignedTasks.get(id)?.target === "boss");
		for (const id of ids) {
			const rec = this.host.assignedTasks.get(id);
			if (!rec) continue;
			if (rec.parentTaskId) addEdge(id, rec.parentTaskId);
			if (rec.rootTaskId) addEdge(id, rec.rootTaskId);
			if (rec.target !== "boss") {
				for (const rootId of bossRoots) addEdge(id, rootId);
			}
		}
		const ready = ids.filter((id) => (inDegree.get(id) ?? 0) === 0);
		const ordered: string[] = [];
		const emitted = new Set<string>();
		while (ready.length > 0) {
			ready.sort((a, b) => (indexOf.get(a) ?? 0) - (indexOf.get(b) ?? 0));
			const current = ready.shift()!;
			ordered.push(current);
			emitted.add(current);
			for (const next of dependents.get(current) ?? []) {
				const rem = (inDegree.get(next) ?? 1) - 1;
				inDegree.set(next, rem);
				if (rem === 0) ready.push(next);
			}
		}
		for (const id of ids) {
			if (!emitted.has(id)) ordered.push(id);
		}
		return ordered;
	}

	private async finishTaskLocked(
		actor: string,
		cleanId: string,
		options: {
			outcome?: "done" | "cancelled";
			summary?: string;
			wrapUpWaitMs?: number;
			actorGeneration?: number;
			cascade?: boolean;
			cascadeFromParent?: string;
			merge?: boolean;
			strategy?: WorktreeMergeStrategy;
			message?: string;
			dismissedFindings?: DismissedFinding[];
		} = {},
	): Promise<FinishTaskResult> {
		let normalizedDismissed: DismissedFinding[] | undefined;
		try {
			normalizedDismissed = normalizeDismissedFindingsStrict(options.dismissedFindings, redactCommandSecrets);
		} catch (error) {
			return { ok: false, message: (error as Error).message };
		}
		let record = this.host.assignedTasks.get(cleanId);
		let pendingJob = this.host.pending.get(cleanId);
		if (!record && !pendingJob) {
			if (normalizedDismissed?.length) {
				let histRow: TaskHistoryRecord | undefined;
				try {
					histRow = readTaskHistoryAll(this.host.paths).find((h) => h.taskId === cleanId);
				} catch {
					histRow = undefined;
				}
				if (histRow) {
					const histVerdict = authorize(this.host.team, {
						from: actor,
						action: "finish_task",
						assigner: histRow.assigner,
						assignerDepartment: histRow.department,
					});
					if (!histVerdict.ok) return { ok: false, message: histVerdict.reason ?? "finish_task refused" };
					const actorGenVerdict = verifyActorGeneration(this.host.team, actor, options.actorGeneration);
					if (!actorGenVerdict.ok) return { ok: false, message: actorGenVerdict.reason ?? "finish_task refused" };
					if (this.host.closing) {
						return { ok: false, message: `Steward is shutting down; dismissed findings for ${cleanId} were not persisted.` };
					}
					const patched = recordHistoryDismissedFindings(this.host.paths, cleanId, normalizedDismissed);
					if (!patched) {
						return { ok: false, message: `Could not persist dismissed findings onto closed task ${cleanId}.` };
					}
					return {
						ok: true,
						taskId: cleanId,
						target: histRow.target,
						codename: histRow.targetLabel,
						outcome: histRow.outcome === "cancelled" ? "cancelled" : "done",
						message: `Recorded ${normalizedDismissed.length} dismissed finding(s) on closed task ${cleanId} (${normalizedDismissed.map((d) => d.ref).join(", ")}).`,
					};
				}
			}
			return { ok: false, message: `No in-flight or pending-review task ${cleanId} (it may be settled already or the id is wrong)` };
		}
		const target = record?.target ?? pendingJob!.target;
		const assigner = record?.assigner ?? pendingJob?.assigner ?? "boss";
		const assignerDepartment = record?.assignerDepartment ?? pendingJob?.assignerDepartment;
		if (!options.cascadeFromParent) {
			const verdict = authorize(this.host.team, { from: actor, action: "finish_task", assigner, assignerDepartment });
			if (!verdict.ok) return { ok: false, message: verdict.reason ?? "finish_task refused" };
		}
		// Stage 0 generation check (lock-free snapshot, first line of defence): the authoritative recheck runs inside the stage-2 lock, right before the row
		// is deleted, so a same-name rehire during the up-to-5s abort wait cannot let the old session settle the new member's ticket.
		const actorVerdict = verifyActorGeneration(this.host.team, actor, options.actorGeneration);
		if (!actorVerdict.ok) return { ok: false, message: actorVerdict.reason ?? "finish_task refused" };

		// Gate closed (process exiting): TaskStore's closing branch only changes memory and persists nothing, so going through two-phase finish as usual
		// would reply "finished/persisted" while the tasks remain on disk and revive after a reopen, tearing reports/history apart from the ledger.
		// No finish during exit: disk stays untouched, and an honest non-success receipt saying "not persisted" is returned; after a restart the task is still there and can be finished again.
		if (this.host.closing) {
			return {
				ok: false,
				message: `Settlement skipped: steward is shutting down, so the task ledger was not written (disk untouched; report/history not persisted either); the task still exists after restart — settle it again then.`,
			};
		}

		const outcome = options.outcome === "cancelled" ? "cancelled" : "done";
		if (options.merge && outcome === "cancelled") {
			return {
				ok: false,
				message: 'Refused: merge: true cannot be combined with outcome: "cancelled"; drop the worktree separately or omit merge to cancel.',
			};
		}
		if ((options.strategy || options.message?.trim()) && !options.merge) {
			return {
				ok: false,
				message: "Refused: strategy and message on finish_task require merge: true.",
			};
		}
		this.host.cancelAcceptanceForTask(cleanId);
		if (actor !== "boss" && (options.strategy || options.message?.trim())) {
			return {
				ok: false,
				message: "Refused: strategy and message on finish_task are reserved for boss root-branch merges; managers merge into their department main branch with no-ff.",
			};
		}
		const shouldCascadeCancel = outcome === "cancelled" && options.cascade !== false && !options.cascadeFromParent;
		const collectOpenDescendants = (
			allOpen: ReadonlyMap<string, AssignedTaskRecord>,
			liveTarget: string,
		): { ok: true; descendants: AssignedTaskRecord[] } | { ok: false; error: string } => {
			const openBossRoots = [...allOpen.values()].filter((r) => r.target === "boss");
			const soleBossRoot = liveTarget === "boss" && openBossRoots.length === 1;
			// If an intermediate ticket was already cancelled or finished early (moved out of tasks.json into task-history.jsonl),
			// checking only allOpen would break the parent chain in the middle and let still-in-flight grandchild tickets escape; lazily load the historical parent chain on demand to cover multi-level task trees.
			let historyParentById: Map<string, string> | undefined;
			// A failed history read must not silently degrade to "only the live ledger": in-flight grandchild tickets whose parent chain lives in history would be misjudged as non-descendants,
			// and finish_task would then fail open (measured: with the history file occupied by a directory, an active grandchild still returned ok:true).
			let historyReadError: unknown;
			const lookupParentId = (id: string): string | undefined => {
				const openParent = allOpen.get(id)?.parentTaskId?.trim();
				if (openParent) return openParent;
				if (allOpen.has(id)) return undefined;
				if (!historyParentById) {
					historyParentById = new Map();
					try {
						for (const h of readTaskHistoryAll(this.host.paths)) {
							const p = h.parentTaskId?.trim();
							if (p) historyParentById.set(h.taskId, p);
						}
					} catch (error) {
						historyReadError = error;
						return undefined;
					}
				}
				return historyParentById.get(id);
			};
			const isDescendant = (rec: AssignedTaskRecord): boolean => {
				if (rec.taskId === cleanId || rec.target === "boss") return false;
				// Sibling-manager AB-BA mutual dispatch (e.g. A dispatches to B, B dispatches a re-test back to A):
				// a reverse child ticket landing on the caller itself must not deadlock the caller's finish; avoid an unsolvable deadlock.
				if (actor !== "boss" && rec.target === actor) return false;
				// The rootTaskId short-circuit is not limited to the boss root ticket: a root ticket under a member's name can also hold old ledger descendants carrying only rootTaskId.
				if (rec.rootTaskId === cleanId) return true;
				let cursor = rec.parentTaskId?.trim();
				const seen = new Set<string>([rec.taskId]);
				while (cursor && !seen.has(cursor)) {
					if (cursor === cleanId) return true;
					seen.add(cursor);
					cursor = lookupParentId(cursor);
				}
				// Compatible with historical ledger records lacking rootTaskId/parentTaskId: intercept old non-user-dispatched tickets only when there is a single boss root task.
				// Note that user-dispatched tickets such as sayFocused persist assigner as "boss" and assignerLabel as one of the user-label literals (see src/i18n zh/en labels), and must not be intercepted by mistake; the shared helper covers every such literal ("you" / "user" and both zh renderings) so none is left out.
				const isUserDirect = isUserDirectDispatch(rec);
				if (soleBossRoot && !rec.rootTaskId && !rec.parentTaskId && !isUserDirect) {
					return true;
				}
				return false;
			};
			const descendants = [...allOpen.values()].filter(isDescendant);
			if (historyReadError) {
				const detail = historyReadError instanceof Error ? historyReadError.message : String(historyReadError);
				return {
					ok: false,
					error: `Cannot read task history (${this.host.paths.taskHistory}: ${detail}); settlement is blocked to avoid losing in-flight child tasks — fix the file and retry.`,
				};
			}
			return { ok: true, descendants };
		};
		const checkOpenDescendants = (allOpen: ReadonlyMap<string, AssignedTaskRecord>, liveTarget: string): string | undefined => {
			if (outcome !== "done") return undefined;
			if (liveTarget === "boss" && Object.keys(this.host.team.members).length === 0 && this.host.pendingApproval()) {
				return "The initial hiring request is still awaiting user approval; the root task cannot be settled yet.";
			}
			const collected = collectOpenDescendants(allOpen, liveTarget);
			if (!collected.ok) return collected.error;
			const openDescendants = collected.descendants;
			if (openDescendants.length === 0) return undefined;
			const describe = (r: AssignedTaskRecord): string => {
				const m = this.host.team.members[r.target];
				const dept = m?.department?.trim() || r.assignerDepartment?.trim() || "direct";
				const owner = r.target === "boss" ? "boss" : this.host.codenameOf(r.target);
				const assignerLabel = r.assignerLabel === "用户" ? "user" : r.assignerLabel === "你" ? "you" : r.assignerLabel;
				return `${r.taskId}[${r.state} · ${dept} · ${owner} ← ${assignerLabel}]`;
			};
			if (liveTarget === "boss") {
				return `This root task still has ${openDescendants.length} unsettled member task(s) (${openDescendants.map(describe).join(", ")}); accept or cancel the child tasks first (use get_task with a taskId for details, or contact the owning department head to close them out).`;
			}
			return `Task ${cleanId} still has ${openDescendants.length} unsettled child task(s) (${openDescendants.map(describe).join(", ")}); accept or cancel them before marking this one done (pass outcome: "cancelled" to void it).`;
		};
		const preCheckBlock = checkOpenDescendants(this.host.assignedTasks, target);
		if (preCheckBlock) return { ok: false, message: preCheckBlock };
		// For cascading cancellation, snapshot open descendants BEFORE deleting the parent so fail-closed history errors block early
		// and sole-boss-root / multi-level descendants are preserved even if the parent's own history write fails.
		let preCancelDescendantIds: string[] = [];
		if (shouldCascadeCancel) {
			const preCollected = collectOpenDescendants(this.host.assignedTasks, target);
			if (!preCollected.ok) return { ok: false, message: preCollected.error };
			preCancelDescendantIds = preCollected.descendants.map((d) => d.taskId);
		}

		const checkUnsettledWorktree = (liveTarget: string): string | undefined => {
			if (outcome !== "done" || liveTarget === "boss") return undefined;
			const liveWt = this.host.worktreeOf(cleanId);
			if (!liveWt || isDepartmentWorktree(liveWt)) return undefined;
			// A manager cannot merge a root-based worktree (no `parentTaskId`); only Boss can merge into root main.
			// Block whenever the caller CAN settle the worktree itself (Boss for any worktree, or a manager for a department-branch child worktree).
			if (actor !== "boss" && !liveWt.parentTaskId) return undefined;
			const validity = inspectWorktreeValidity(liveWt);
			if (!validity.valid) return undefined;
			return `Cannot mark task ${cleanId} done: its isolated worktree (${liveWt.branch} at ${liveWt.path}) still has unsettled changes (${validity.reason}). Merge and close in one call with finish_task({ taskId: "${cleanId}", merge: true }) — or handle it separately with worktree({ action: "merge" | "drop", taskId: "${cleanId}" }).`;
		};

		const codename = target === "boss" ? "boss" : this.host.codenameOf(target);
		const actorLabel = actor === "boss" ? "boss" : this.host.codenameOf(actor);
		const targetGen = target === "boss" ? 1 : (record?.generation ?? pendingJob?.generation ?? this.host.team.members[target]?.generation ?? 1);
		const targetSessionFile = target === "boss" ? undefined : this.host.team.members[target]?.sessionFile;
		const fallbackCloseReportPath = reportFile(this.host.paths, cleanId, target, targetGen, targetSessionFile);
		const reportPath = record?.reportPath ?? fallbackCloseReportPath;

		// Cross-foreground cancellation protection: if the ticket is running in another foreground session that is still online, this foreground cannot abort its turn, so refuse directly instead of faking a successful cancellation.
		if (outcome === "cancelled" && !pendingJob) {
			let foreignRunning = false;
			try {
				const stored = readTasks(this.host.paths).find((t) => t.taskId === cleanId);
				if (stored) {
					if (stored.sessionId !== this.host.options.sessionId) {
						try {
							const release = lockTaskSession(this.host.paths, stored.sessionId);
							release();
						} catch {
							foreignRunning = true;
						}
					}
				}
			} catch {
				// A failed tasks.json read falls back to the strict ledger write lock below.
			}
			if (foreignRunning) {
				return {
					ok: false,
					message: `Cannot cancel task ${cleanId}: it is running in another live front-end session and cannot be aborted across processes; cancel it from that session or use /steward stop.`,
				};
			}
		}

		// If the member already called `report(kind="done")` and is only finishing its closing stop turn (no next queued
		// write task forcing an abort, not waiting), wait briefly for `taskPromise` to settle naturally BEFORE snapshotting
		// and consuming metrics: this lets the rack emit final turn usage (avoiding truncated metrics.jsonl) and release the
		// worktree lock cleanly.
		const initialConcurrent = this.host.concurrentTasks.has(cleanId);
		const initialRunningThisTask = Boolean(
			pendingJob &&
				!initialConcurrent &&
				(this.host.tracker.get(target)?.taskId === cleanId || this.host.worktrees.writers.get(cleanId) === target),
		);
		const initialMemberState = this.host.tracker.get(target)?.state;
		const initialHasNextQueued = Boolean(
			pendingJob && [...this.host.pending.values()].some((p) => p !== pendingJob && p.target === target),
		);
		const initialNeedsAbort = Boolean(
			pendingJob &&
				(outcome === "cancelled" ||
					(initialRunningThisTask &&
						(initialMemberState === "waiting" ||
							(this.host.isSerialTask(target) && record?.reportedDone === true && initialHasNextQueued)))),
		);
		if (outcome === "done" && initialRunningThisTask && !initialNeedsAbort && record?.reportedDone === true) {
			const inFlightWrapUp = this.host.taskPromises.get(cleanId);
			const waitMs = typeof options.wrapUpWaitMs === "number" && options.wrapUpWaitMs >= 0 ? options.wrapUpWaitMs : 15_000;
			if (inFlightWrapUp && waitMs > 0) {
				const priorReportText = record.lastReportText ?? "";
				const priorReworkText = record.lastReworkText ?? "";
				let timer: ReturnType<typeof setTimeout> | undefined;
				try {
					await Promise.race([
						inFlightWrapUp.catch(() => {}),
						new Promise<void>((resolve) => {
							timer = setTimeout(resolve, waitMs);
							timer.unref?.();
						}),
					]);
				} finally {
					if (timer) clearTimeout(timer);
				}
				this.host.reload();
				const refreshed = this.host.assignedTasks.get(cleanId);
				if (!refreshed) {
					return {
						ok: false,
						message: `Settlement skipped: task ${cleanId} was already settled or removed while awaiting wrap-up.`,
					};
				}
				if (
					refreshed.state !== "pending_review" ||
					refreshed.reportedDone !== true ||
					(refreshed.lastReworkText ?? "") !== priorReworkText ||
					(refreshed.lastReportText ?? "") !== priorReportText
				) {
					return {
						ok: false,
						message: `Settlement re-check conflict: task ${cleanId} was reworked or updated while awaiting wrap-up; refresh and re-confirm.`,
					};
				}
				record = refreshed;
				pendingJob = this.host.pending.get(cleanId);
			}
		}

		if (record?.waitingDependency && outcome === "done") {
			return {
				ok: false,
				message: `Cannot mark task ${cleanId} done: it is still waiting on dependencies and has not executed yet. Cancel it with outcome: "cancelled" if no longer needed.`,
			};
		}

		let mergeReceiptNote = "";
		let mergedWorktreeBranch: string | undefined;
		let mergeApplied = false;
		if (options.merge && outcome === "done" && target !== "boss") {
			// Pre-merge gates: everything cheap and non-worktree-dependent must refuse BEFORE the worktree merge lands,
			// because a merge cannot be rolled back afterwards (a post-merge refusal would leave the worktree merged yet the task open).
			if (this.host.closing) {
				return {
					ok: false,
					message: `Settlement skipped: steward is shutting down, so the task ledger was not written (disk untouched; report/history not persisted either); the task still exists after restart — settle it again then.`,
				};
			}
			const preMergeUnreportedConcurrent = Boolean(
				record?.reportedDone !== true &&
					pendingJob &&
					!pendingJob.cancellation.signal.aborted &&
					!pendingJob.settledByFinish &&
					this.host.concurrentTasks.has(cleanId),
			);
			if (preMergeUnreportedConcurrent) {
				return {
					ok: false,
					message: `Cannot mark task ${cleanId} done: ${codename} is still running it in the shared turn and has not reported done yet. Wait for the report (then settle it), or stop it with outcome: "cancelled".`,
				};
			}
			// Ledger preflight: the authoritative stage-1 probe still runs inside the abort path, but a stale actor generation,
			// a vanished row or an unwritable ledger must block before merging rather than after.
			let preflightRefusal: { message: string; messageZh?: string } | undefined;
			try {
				const probe = this.mutateAssignedTasks(
					(tasks) => {
						const probeGeneration = verifyActorGeneration(this.host.reload(), actor, options.actorGeneration);
						if (!probeGeneration.ok) {
							preflightRefusal = {
								message: `Settlement refused: ${probeGeneration.reason ?? "finish_task refused"}`,
								...(probeGeneration.reasonZh ? { messageZh: `结单被拒：${probeGeneration.reasonZh}` } : {}),
							};
							throw new Error(preflightRefusal.message);
						}
						return tasks.has(cleanId);
					},
					{ strict: true },
				);
				if (preflightRefusal) return { ok: false, ...preflightRefusal };
				if (!probe.applied || probe.value !== true) {
					this.host.reload();
					return {
						ok: false,
						message: `Settlement failed: task ${cleanId} was already settled or cancelled by another front-end (the row is gone from the ledger); no report, history or metrics were written — refresh and verify.`,
					};
				}
			} catch (error) {
				if (preflightRefusal) return { ok: false, ...preflightRefusal };
				return {
					ok: false,
					message: `Settlement failed: could not write the task ledger (${(error as Error).message}); retry later.`,
				};
			}
		}
		// Any failure after a successful merge (closing, stage-1 ledger probe, stage-2 recheck/conflict, ledger write error) must
		// tell the caller the merge already landed and was NOT rolled back, plus how to retry. Git state is never reverted.
		const withMergeAppliedNote = (message: string): string =>
			mergeApplied
				? `${message}\n[merge already applied] The worktree merge succeeded before this settlement failed and was NOT rolled back; the changes are already in the target branch. Fix the cause above, then retry finish_task({ taskId: "${cleanId}", outcome: "done" }) to close the task (the worktree is already settled, so no second merge is needed).`
				: message;
		const withMergeAppliedNoteZh = (messageZh: string | undefined): string | undefined =>
			mergeApplied && messageZh
				? `${messageZh}\n[合入已生效] 工作树合并已成功且未回滚，改动已在目标分支上；排除上述原因后用 finish_task({ taskId: "${cleanId}", outcome: "done" }) 重试结单即可（工作树已结算，无需再次合并）。`
				: messageZh;
		if (options.merge && outcome === "done" && target !== "boss") {
			const liveWt = this.host.worktreeOf(cleanId);
			if (liveWt) {
				if (isScratchWorktree(liveWt)) {
					return {
						ok: false,
						message: `Cannot finish task ${cleanId}: ${liveWt.taskId} is an experimental scratch worktree and cannot be merged directly.`,
					};
				}
				if (isDepartmentWorktree(liveWt)) {
					return {
						ok: false,
						message: `Cannot finish task ${cleanId}: ${liveWt.taskId} is a department main-branch worktree; merge it via worktree({ action: "merge", taskId: "${liveWt.taskId}" }).`,
					};
				}
				if (actor === "boss") {
					const editBlocked = this.host.blockedFromEditing();
					if (editBlocked) return { ok: false, message: editBlocked };
					const merged = await this.host.settleWorktree(cleanId, "merge", {
						...(options.strategy ? { strategy: options.strategy } : {}),
						...(options.message?.trim() ? { message: options.message.trim() } : {}),
						...(options.wrapUpWaitMs !== undefined ? { wrapUpWaitMs: options.wrapUpWaitMs } : {}),
						deferMergedRecord: true,
					});
					if (!merged.ok) {
						return {
							ok: false,
							message: `Cannot finish task ${cleanId}: merge failed (task kept open) — ${merged.message}`,
							...(merged.messageZh ? { messageZh: `无法结单 ${cleanId}：合并失败（任务仍保留） — ${merged.messageZh}` } : {}),
						};
					}
					mergedWorktreeBranch = liveWt.branch;
					mergeReceiptNote = merged.message;
					mergeApplied = true;
				} else {
					const liveTeam = this.host.reload();
					const sender = liveTeam.members[actor];
					const dept = sender?.department?.trim() ?? "";
					if (!sender || sender.role !== "manager" || !dept) {
						return {
							ok: false,
							message: `Refused: ${actor} is not a serving department manager and cannot merge worktrees.`,
						};
					}
					const wtDept = this.host.resolveWorktreeDepartment(liveWt);
					const targetVerdict = authorize(liveTeam, {
						from: actor,
						action: "worktree",
						department: wtDept,
					});
					const transferredAssignedTask = record?.assigner === actor;
					if (!targetVerdict.ok && !transferredAssignedTask) {
						return { ok: false, message: targetVerdict.reason ?? "worktree merge refused" };
					}
					const deptWt = this.host.departmentWorktreeOf(dept);
					if (!deptWt) {
						return {
							ok: false,
							message: `Refused: department "${dept}" has no main branch yet, so ${cleanId} cannot be merged inside the department (if its base is the root main branch, hand the merge to a superior).`,
						};
					}
					if (liveWt.base !== deptWt.branch) {
						return {
							ok: false,
							message: `Refused: the base of ${cleanId} is ${liveWt.base || "unknown"}, not the "${dept}" department main branch ${deptWt.branch}; merging a parent main branch would overstep your authority, so hand it to the owner of that base.`,
						};
					}
					const merged = await this.host.settleWorktree(cleanId, "merge", {
						targetDir: deptWt.path,
						requester: actor,
						...(options.wrapUpWaitMs !== undefined ? { wrapUpWaitMs: options.wrapUpWaitMs } : {}),
						deferMergedRecord: true,
					});
					if (!merged.ok) {
						return {
							ok: false,
							message: `Cannot finish task ${cleanId}: merge failed (task kept open) — ${merged.message}`,
							...(merged.messageZh ? { messageZh: `无法结单 ${cleanId}：合并失败（任务仍保留） — ${merged.messageZh}` } : {}),
						};
					}
					mergedWorktreeBranch = liveWt.branch;
					mergeReceiptNote = merged.message;
					mergeApplied = true;
				}
			}
		}

		// Hard gate for `outcome === "done"`: never close a task whose isolated worktree still holds unmerged changes
		// (e.g. when a same-turn `worktree(merge)` failed due to a conflict or lock contention).
		// This is the necessary worktree-coupled exception that stays after the merge: a successful merge is precisely what
		// settles the worktree, so its validity can only be judged post-merge; every pre-merge worktree refusal (scratch,
		// department main branch, manager authority, base branch) already returned before the merge call above.
		const preWorktreeBlock = checkUnsettledWorktree(target);
		if (preWorktreeBlock) return { ok: false, message: withMergeAppliedNote(preWorktreeBlock) };

		// Stage 1 snapshot: the in-lock recheck in phase 2 must confirm "this row is still the row that existed when finish started".
		// During the 5s abort window another foreground may have `rework_task`-reactivated it (state/run/rework body changed) or received a new report;
		// only checking whether the row exists would delete a freshly reactivated row as if it were the old one (two foregrounds: A finishes while B's rework is lost).
		const finishSnapshot = record ? finishRowFingerprint(record) : undefined;

		const isConcurrent = this.host.concurrentTasks.has(cleanId);
		const runningThisTask = Boolean(
			pendingJob &&
				!isConcurrent &&
				(this.host.tracker.get(target)?.taskId === cleanId || this.host.worktrees.writers.get(cleanId) === target),
		);
		const memberState = this.host.tracker.get(target)?.state;
		const hasNextQueued = Boolean(pendingJob && [...this.host.pending.values()].some((p) => p !== pendingJob && p.target === target));
		// `outcome === "done"` on a turn that is still executing this ticket and has not reported yet: the close is legitimate (an "early close" backfills the
		// done metric), but the turn must be stopped in the same settlement — otherwise stage 2 deletes the row and `pending` while the member keeps running
		// into a vanished ticket. Only a **lone** turn is aborted: a turn shared with concurrent siblings keeps running for them and its later usage keeps
		// going to them (the existing "settle the main task early" behavior), which is why an unreported concurrent ticket is refused above instead.
		const liveRunState = memberState === "running" || memberState === "stuck";
		// The "shared turn" test is **per member**: a concurrent ticket held by another member's turn must never suppress this member's abort —
		// otherwise the settlement of a lone unreported turn passes the guard untouched (row deleted, turn still running).
		const sharedTurnByTarget = [...this.host.pending.entries()].some(
			([id, p]) => id !== cleanId && p.target === target && this.host.concurrentTasks.has(id),
		);
		const loneRunningTurn = runningThisTask && liveRunState && !sharedTurnByTarget;
		const unreportedLiveRun = Boolean(
			record?.reportedDone !== true &&
				pendingJob &&
				!pendingJob.cancellation.signal.aborted &&
				!pendingJob.settledByFinish &&
				loneRunningTurn,
		);
		// A concurrent ticket riding in a shared turn has delivered nothing yet: closing it would delete its credential while the turn keeps running
		// for its siblings (that turn cannot be aborted without killing them), so it is refused instead — cancel it once the member reports.
		const unreportedConcurrent = Boolean(
			record?.reportedDone !== true &&
				pendingJob &&
				!pendingJob.cancellation.signal.aborted &&
				!pendingJob.settledByFinish &&
				isConcurrent,
		);
		if (outcome === "done" && unreportedConcurrent) {
			return {
				ok: false,
				message: withMergeAppliedNote(`Cannot mark task ${cleanId} done: ${codename} is still running it in the shared turn and has not reported done yet. Wait for the report (then settle it), or stop it with outcome: "cancelled".`),
			};
		}
		const needsAbort = Boolean(
			pendingJob &&
				(outcome === "cancelled" ||
					(outcome === "done" && unreportedLiveRun) ||
					(runningThisTask && (memberState === "waiting" || (this.host.isSerialTask(target) && record?.reportedDone === true && hasNextQueued)))),
		);
		let abortedFinishedTurn = false;
		// Two-phase termination · stage 1: if a running turn must be aborted (up to 5 seconds of await), it must finish **before** the tasks.json live row is deleted,
		// so a crash during the await cannot make the ticket vanish from the live ledger and lose the report/history/metrics.
		// Before aborting, quickly check inside the state lock that the ledger is writable and the row still exists, so a busy/corrupted ledger or an already finished ticket does not kill a running turn by mistake.
		if (needsAbort && pendingJob) {
			let stillPresent = false;
			// A generation refusal is not a busy/corrupted ledger: "retry later" would tell a stale session to retry a check it can never pass,
			// so the refusal text is echoed back verbatim instead (both languages: the boss card shows the zh copy on a zh UI).
			let generationRefusal: { message: string; messageZh?: string } | undefined;
			try {
				const probe = this.mutateAssignedTasks(
					(tasks) => {
						// Stage 1 sits inside the ledger lock, so the generation is re-read here as well (the probe is the first write after the abort wait).
						const probeGeneration = verifyActorGeneration(this.host.reload(), actor, options.actorGeneration);
						if (!probeGeneration.ok) {
							generationRefusal = {
								message: `Settlement refused: ${probeGeneration.reason ?? "finish_task refused"}`,
								...(probeGeneration.reasonZh ? { messageZh: `结单被拒：${probeGeneration.reasonZh}` } : {}),
							};
							throw new Error(generationRefusal.message);
						}
						return tasks.has(cleanId);
					},
					{ strict: true },
				);
				stillPresent = probe.applied && probe.value === true;
			} catch (error) {
				if (generationRefusal) {
					return {
						ok: false,
						message: withMergeAppliedNote(generationRefusal.message),
						...(generationRefusal.messageZh ? { messageZh: withMergeAppliedNoteZh(generationRefusal.messageZh)! } : {}),
					};
				}
				return {
					ok: false,
					message: withMergeAppliedNote(`Settlement failed: could not write the task ledger (${(error as Error).message}); retry later.`),
				};
			}
			if (!stillPresent) {
				this.host.reload();
				return {
					ok: false,
					message: withMergeAppliedNote(`Settlement failed: task ${cleanId} was already settled or cancelled by another front-end (the row is gone from the ledger); no report, history or metrics were written — refresh and verify.`),
				};
			}
			// The abort is waited on (up to 5 seconds) even for an early `done` close: the aborted turn settles its own usage bucket after the abort lands,
			// and settling the ticket before that write would book its metrics as an empty ("done", 0, 0) bucket while `settledByFinish` then blocks the
			// turn's later backfill, permanently truncating the member's usage.
			const taskPromise = this.host.taskPromises.get(cleanId);
			pendingJob.settledByFinish = true;
			pendingJob.cancellation.abort();
			if (runningThisTask) {
				abortedFinishedTurn = true;
				await this.host.pool.abort(target).catch(() => {});
			}
			if (taskPromise) {
				await Promise.race([
					taskPromise.catch(() => {}),
					new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
				]);
			}
			if (outcome === "cancelled" && this.host.tracker.get(target)?.taskId === cleanId) {
				this.host.tracker.finish(target, "cancelled");
			}
		}

		const metricGen = pendingJob?.generation ?? record?.generation ?? this.host.team.members[target]?.generation ?? 1;
		const finishedAt = Date.now();
		const wt = this.host.worktreeOf(cleanId);

		// Two-phase termination · stage 2: inside a single `state.sqlite` exclusive lock, recheck permissions and open child tickets, then atomically delete the live row + persist the final report (renameSync) + record metrics,
		// eliminating the TOCTOU window between phase 1 (up to 5s of await) and phase 2, as well as crash-vanish/overwrite races.
		let removedRecord: AssignedTaskRecord | undefined;
		let rejectedReason: string | undefined;
		let finalReply = "";
		// Set when the close report cannot be persisted: the ticket still settles, but the receipt must never print a path to a file that was never written.
		let closeReportWarning: string | undefined;
		const rollbackPhase1Abort = (): void => {
			if (!pendingJob) return;
			pendingJob.settledByFinish = false;
			if (abortedFinishedTurn && this.host.pending.get(cleanId) === pendingJob) {
				this.host.pending.delete(cleanId);
				this.host.concurrentTasks.delete(cleanId);
			}
		};
		// During phase 1's await window (up to 5s) the exit window may be entered: changing the ledger then only hits TaskStore's
		// closing in-memory branch while the outside is told success. Roll back phase 1's abort marker first, then honestly answer "not persisted during exit".
		if (this.host.closing) {
			rollbackPhase1Abort();
			return {
				ok: false,
				message: withMergeAppliedNote(`Settlement skipped: steward is shutting down, so the task ledger was not written (disk untouched; report/history not persisted either); the task still exists after restart — settle it again then.`),
			};
		}
		try {
			const mutation = this.mutateAssignedTasks((tasks, markDirty) => {
				const live = tasks.get(cleanId);
				if (!live) return undefined;
				// Stage 1→2 row identity recheck: if another foreground sent it back for rework/reactivated it, switched turns or rewrote the delivery body or rework body during the wait,
				// this foreground's deletion basis has expired (cf. persistAcceptedReworkText's "compare against the snapshot inside the lock" style).
				if (finishSnapshot !== undefined && finishRowFingerprint(live) !== finishSnapshot) {
					rejectedReason = `Settlement re-check conflict: task ${cleanId} was sent back for rework / reactivated by another front-end, or received a new report, during the settlement window (state, run turn or body changed); no report, history or metrics were written — refresh and re-confirm.`;
					return undefined;
				}
				// Second in-lock recheck of permissions and open child tickets between stage 1 and 2 (to prevent TOCTOU from a child dispatched or a manager changed within the 5s await window).
				const liveTeam = this.host.reload();
				// Stage 1→2 generation recheck: the caller's session may have been replaced by a same-name rehire during the abort wait.
				const liveGeneration = verifyActorGeneration(liveTeam, actor, options.actorGeneration);
				if (!liveGeneration.ok) {
					rejectedReason = liveGeneration.reason ?? "finish_task refused";
					return undefined;
				}
				if (!options.cascadeFromParent) {
					const liveVerdict = authorize(liveTeam, {
						from: actor,
						action: "finish_task",
						assigner: live.assigner,
						assignerDepartment: live.assignerDepartment,
					});
					if (!liveVerdict.ok) {
						rejectedReason = liveVerdict.reason ?? "finish_task refused";
						return undefined;
					}
				}
				const liveDescendantBlock = checkOpenDescendants(tasks, live.target);
				if (liveDescendantBlock) {
					rejectedReason = liveDescendantBlock;
					return undefined;
				}
				const liveWorktreeBlock = checkUnsettledWorktree(live.target);
				if (liveWorktreeBlock) {
					rejectedReason = liveWorktreeBlock;
					return undefined;
				}
				const closedPlan = outcome === "done" ? autoCompleteFinalPlanStep(live.plan, finishedAt) : live.plan;
				const snap: AssignedTaskRecord = {
					...live,
					...(closedPlan ? { plan: closedPlan } : {}),
				};
				tasks.delete(cleanId);
				markDirty();
				return snap;
			}, {
				strict: true,
				afterWrite: (snap) => {
					if (!snap || this.host.closing) return;
					const replyStr = [snap.lastReportText, options.summary ? `[accept & settle · ${actorLabel}] ${options.summary}` : ""]
						.filter(Boolean)
						.join("\n\n");
					finalReply = replyStr;
					const hasCurrentDeliverable = Boolean(
						outcome === "done" &&
							snap.reportedDone === true &&
							snap.deliverablePath &&
							snap.reportPath === snap.deliverablePath &&
							existsSync(snap.deliverablePath),
					);
					const closeWritePath = hasCurrentDeliverable ? snap.deliverablePath! : fallbackCloseReportPath;
					if ((replyStr || !existsSync(closeWritePath)) && !hasCurrentDeliverable) {
						try {
							mkdirSync(dirname(closeWritePath), { recursive: true });
							const body = renderReport({
								taskId: cleanId,
								member: target,
								task: snap.text ?? pendingJob?.text ?? "",
								reply: replyStr || (outcome === "cancelled" ? "The task was cancelled by the assigner." : "The task was accepted and settled by the assigner."),
								delivery: snap.reportedDone === true ? snap.lastReportText?.trim() || undefined : undefined,
								error: outcome === "cancelled" ? "cancelled by assigner" : undefined,
								startedAt: snap.createdAt ?? pendingJob?.acceptedAt ?? finishedAt,
								finishedAt,
								sessionFile: target === "boss" ? "boss" : (this.host.pool.sessionOf(target) ?? sessionFile(this.host.paths, target, targetGen, targetSessionFile)),
								selfEdits: this.host.planState.selfEditCount,
								planMarkdown: renderPlanMarkdownSection(snap.plan),
								outcome: {
									status: outcome === "cancelled" ? "failed" : "done",
									text: replyStr,
									...(outcome === "cancelled" ? { error: "cancelled" } : {}),
								},
							});
							const tmp = `${closeWritePath}.${process.pid}.tmp`;
							writeFileSync(tmp, body, "utf8");
							renameSync(tmp, closeWritePath);
						} catch (error) {
							// A failed report persist does not block finish, but it must be observable: the ticket is settled while the report is missing,
							// so the receipt drops the report path and the failure reaches the UI through onWarning (the half-written tmp is still cleaned up).
							closeReportWarning = `Close report for ${cleanId} could not be written to ${closeWritePath} (${
								error instanceof Error ? error.message : String(error)
							}); the ticket is settled, but no report file exists.`;
							cleanupReportTmp(closeWritePath);
						}
					}
					const hasUnsettledBucket =
						target !== "boss" ? this.host.usageTracker.hasUnsettledBucket(target, metricGen, cleanId) : false;
					const shouldSettleStaffMetric =
						target !== "boss" &&
						(outcome === "done"
							? snap.metricStatus !== "done" || hasUnsettledBucket
							: hasUnsettledBucket || (pendingJob?.metricBaseline !== undefined && snap.metricStatus === undefined));
					if (shouldSettleStaffMetric) {
						try {
							const baseline = pendingJob?.metricBaseline;
							const member = this.host.team.members[target];
							const settled = this.host.usageTracker.consumeTask(target, metricGen, cleanId, this.host.usageOf(target), finishedAt);
							let usage = { ...ZERO_USAGE };
							let cost = 0;
							if (snap.metricStatus === undefined || hasUnsettledBucket) {
								if (settled) {
									usage = settled.usage;
									cost = settled.cost;
								} else if (baseline !== undefined && snap.metricStatus === undefined) {
									const afterUsage = this.host.usageOf(target);
									usage = usageDelta(baseline.beforeUsage.usage, afterUsage.usage);
									cost = Math.max(0, afterUsage.cost - baseline.beforeUsage.cost);
								}
							}
							const skipMetricRow =
								outcome === "done"
									? snap.metricStatus === "done" && settled && settled.usage.total === 0 && settled.cost === 0
									: usage.total <= 0 && cost <= 0;
							if (!skipMetricRow) {
								const rawStartedAt =
									settled?.meta.startedAt ??
									baseline?.startedAt ??
									pendingJob?.started?.at ??
									snap.run?.started?.at ??
									snap.createdAt ??
									pendingJob?.acceptedAt ??
									finishedAt;
								const startedAt = Math.min(rawStartedAt, finishedAt);
								const role: Role = settled?.meta.role ?? baseline?.memberRole ?? member?.role ?? "worker";
								const department = settled?.meta.department ?? baseline?.memberDepartment ?? member?.department ?? snap.assignerDepartment ?? "";
								const model =
									settled?.meta.model ??
									baseline?.memberModel ??
									(member ? resolveMemberModelConfig(member, this.host.config, this.host.defaultModel, this.host.team).model : undefined);
								const round = Math.max(1, (snap.reworkCount ?? 0) + 1, pendingJob?.reworkPrompt !== undefined ? 2 : 1);
								appendTaskMetric(this.host.paths, {
									version: 1,
									taskId: cleanId,
									member: target,
									codename,
									role,
									department,
									status: outcome === "cancelled" ? "cancelled" : "done",
									startedAt,
									finishedAt,
									durationMs: settled?.durationMs ?? Math.max(0, finishedAt - startedAt),
									usage,
									cost,
									worktree: settled?.meta.worktree ?? baseline?.worktree ?? Boolean(snap.worktreeBranch || wt),
									retries: 0,
									round,
									...(round >= 2 ? { rework: true } : {}),
									...(model ? { model } : {}),
									...(snap.title ? { title: snap.title } : {}),
									...(snap.parentTaskId ? { parentTaskId: snap.parentTaskId } : {}),
									...(snap.rootTaskId ? { rootTaskId: snap.rootTaskId } : {}),
								});
							}
						} catch {
							// A failed metrics persist does not block finish.
						}
					} else if (target === "boss") {
						const bossMetricSpec = {
							taskId: cleanId,
							status: outcome === "cancelled" ? ("cancelled" as const) : ("done" as const),
							startedAt: snap.createdAt ?? finishedAt,
							...(snap.title ? { title: snap.title } : {}),
							...(snap.rootTaskId ? { rootTaskId: snap.rootTaskId } : {}),
						};
						this.flushPendingBossMetrics(finishedAt);
						if (this.host.bossState === "running") {
							this.pendingBossRootMetric = bossMetricSpec;
						} else {
							this.writeBossRootMetric(bossMetricSpec, finishedAt);
						}
					}
				},
			});
			removedRecord = mutation.applied ? mutation.value : undefined;
		} catch (error) {
			rollbackPhase1Abort();
			return {
				ok: false,
				message: withMergeAppliedNote(`Settlement failed: could not write the task ledger (${(error as Error).message}); retry later.`),
			};
		}
		if (rejectedReason !== undefined) {
			rollbackPhase1Abort();
			return { ok: false, message: withMergeAppliedNote(rejectedReason) };
		}
		if (!removedRecord) {
			// The row was not deleted inside the lock: this ticket was already finished/cancelled by another foreground (or is no longer in the on-disk ledger). No side effect
			// is performed at all, and the local view is synced back to the on-disk truth, so the caller knows this finish did not take effect.
			rollbackPhase1Abort();
			this.host.reload();
			return {
				ok: false,
				message: withMergeAppliedNote(`Settlement failed: task ${cleanId} was already settled or cancelled by another front-end (the row is gone from the ledger); no report, history or metrics were written — refresh and verify.`),
			};
		}

		const finalRec = removedRecord;
		// Eagerly evict any stale buffered/replayed/barrier notifications referencing this just-settled task before waking waiters.
		this.host.evictStaleNotificationsForTask(cleanId);
		if (finalRec.assignerDepartment) {
			try {
				removeHandoverByTaskId(this.host.paths, finalRec.assignerDepartment, cleanId);
			} catch {
				// Failure to clean stale handover entries does not block an already effective finish.
			}
		}
		if (!finalReply) {
			finalReply = [finalRec.lastReportText, options.summary ? `[accept & settle · ${actorLabel}] ${options.summary}` : ""]
				.filter(Boolean)
				.join("\n\n");
		}
		this.host.concurrentTasks.delete(cleanId);
		if (pendingJob) {
			pendingJob.settledByFinish = true;
			if (this.host.pending.get(cleanId) === pendingJob) this.host.pending.delete(cleanId);
		}
		if (outcome === "cancelled" && target !== "boss") {
			this.host.usageTracker.cancelTask(target, metricGen, cleanId, this.host.usageOf(target));
		}
		// An explicit finish (acceptance done / cancellation cancelled) must settle the barriers watching this ticket and wake dispatchers waiting in mode="any":
		// the barrier registers ticket ids, and after a finish the receipt is no longer delivered by the member's turn, so it can only be wrapped up here.
		// It sits outside the two branches above because on pause or across sessions the ticket is no longer in pending (pendingJob === undefined).
		const kind = outcome === "cancelled" ? "cancelled" : "done";
		this.notifyWaitersTaskEnded([{ taskId: cleanId, target, assigner }], {
			kind,
			reason: outcome === "cancelled" ? `cancelled by ${actorLabel}` : `settled by ${actorLabel}`,
			skipOwners: new Set([actor]),
		});

		if (!this.host.closing) {
			try {
				const createdAt = finalRec.createdAt ?? pendingJob?.acceptedAt ?? finishedAt;
				const assignerLabel =
					assigner === "boss"
						? "boss"
						: assigner === "user"
							? "user"
							: this.host.team.members[assigner]
								? this.host.codenameOf(assigner)
								: finalRec.assignerLabel || assigner;
				const worktreeBranch = finalRec.worktreeBranch ?? mergedWorktreeBranch ?? wt?.branch;
				const summaryText = options.summary?.trim() || finalRec.lastReportText?.trim() || undefined;
				const settledReportPath =
					outcome === "done" &&
					finalRec.reportedDone === true &&
					finalRec.deliverablePath &&
					finalRec.reportPath === finalRec.deliverablePath &&
					existsSync(finalRec.deliverablePath)
						? finalRec.deliverablePath
						: fallbackCloseReportPath;
				const targetGeneration = finalRec.generation ?? this.host.team.members[target]?.generation ?? 1;
				const reworkCount = finalRec.reworkCount ?? 0;
				const completedTouchedFiles = finalRec.deliverableTouchedFiles?.length ? finalRec.deliverableTouchedFiles : undefined;
				const profileFallbackPaths = [
					...(finalRec.brief?.writeScope ?? [])
						.map(writeScopeEntryPath)
						.filter((p): p is string => Boolean(p)),
					...(finalRec.brief?.files ?? []),
				];
				appendTaskHistory(this.host.paths, {
					version: 1,
					taskId: cleanId,
					assigner,
					assignerLabel,
					target,
					targetLabel: codename,
					...(target !== "boss" ? { targetGeneration } : {}),
					department: this.host.team.members[target]?.department ?? finalRec.assignerDepartment ?? "",
					...(finalRec.title ? { title: finalRec.title } : {}),
					...(finalRec.parentTaskId ? { parentTaskId: finalRec.parentTaskId } : {}),
					...(finalRec.rootTaskId ? { rootTaskId: finalRec.rootTaskId } : {}),
					...(finalRec.reviewOf ? { reviewOf: finalRec.reviewOf } : {}),
					...(finalRec.followUpOf ? { followUpOf: finalRec.followUpOf } : {}),
					...(finalRec.findingRef ? { findingRef: finalRec.findingRef } : {}),
					...(() => {
						const mergedDismissed = mergeDismissedFindings(finalRec.dismissedFindings, normalizedDismissed);
						return mergedDismissed?.length ? { dismissedFindings: mergedDismissed } : {};
					})(),
					...(finalRec.dependsOn?.length ? { dependsOn: finalRec.dependsOn } : {}),
					...(finalRec.mergedAt !== undefined
						? { mergedAt: finalRec.mergedAt }
						: mergeReceiptNote
							? { mergedAt: finishedAt }
							: {}),
					...(finalRec.droppedUnmergedAt !== undefined ? { droppedUnmergedAt: finalRec.droppedUnmergedAt } : {}),
					text: finalRec.text ?? pendingJob?.text ?? "",
					outcome,
					createdAt,
					...(finalRec.startedAt !== undefined ? { startedAt: finalRec.startedAt } : {}),
					...(finalRec.deliveredAt !== undefined ? { deliveredAt: finalRec.deliveredAt } : {}),
					...(finalRec.reviewStartedAt !== undefined ? { reviewStartedAt: finalRec.reviewStartedAt } : {}),
					...(finalRec.reviewFinishedAt !== undefined ? { reviewFinishedAt: finalRec.reviewFinishedAt } : {}),
					...(outcome === "done" ? { acceptedAt: finishedAt } : {}),
					finishedAt,
					durationMs: Math.max(0, finishedAt - createdAt),
					closedBy: actor,
					closedByLabel: actorLabel,
					...(worktreeBranch ? { worktreeBranch } : {}),
					...(settledReportPath ? { reportPath: settledReportPath } : {}),
					...(finalRec.deliverableVersion !== undefined ? { deliverableVersion: finalRec.deliverableVersion } : {}),
					...(finalRec.deliverablePath ? { deliverablePath: finalRec.deliverablePath } : {}),
					reworkCount,
					...(completedTouchedFiles ? { touchedFiles: completedTouchedFiles } : {}),
					...(finalRec.plan ? { plan: finalRec.plan } : {}),
					...(summaryText ? { summary: summaryText } : {}),
				}, {
					// Warnings must be forwarded to the UI through the host: console.warn inside the process only reaches the rack's stderr tail and is invisible to the user.
					onUnpersisted: (message) => this.host.onWarning(message),
				});
				if (outcome === "done" && target !== "boss") {
					try {
						const targetRole = this.host.team.members[target]?.role;
						const phaseFallbackDur =
							finalRec.deliveredAt !== undefined && finalRec.startedAt !== undefined && finalRec.deliveredAt > finalRec.startedAt
								? finalRec.deliveredAt - finalRec.startedAt
								: Math.max(0, finishedAt - (finalRec.startedAt ?? createdAt));
						const profMetrics = this.summarizeTaskProfileMetrics(cleanId, target, phaseFallbackDur);
						const isReview = Boolean(finalRec.reviewOf) || targetRole === "reviewer";
						recordMemberTaskCompletion(profileStorageOf(this.host.paths), {
							taskId: cleanId,
							target,
							generation: targetGeneration,
							...(targetRole ? { role: targetRole } : {}),
							title: finalRec.title,
							text: finalRec.text ?? pendingJob?.text ?? "",
							finishedAt,
							reworkCount,
							touchedFiles: completedTouchedFiles,
							fallbackPaths: profileFallbackPaths.length > 0 ? profileFallbackPaths : undefined,
							...(profMetrics.durationMs !== undefined ? { durationMs: profMetrics.durationMs } : {}),
							...(profMetrics.tokens !== undefined ? { tokens: profMetrics.tokens } : {}),
							...(finalRec.firstCheckPassed !== undefined ? { firstCheckPassed: finalRec.firstCheckPassed } : {}),
							...(isReview ? { isReview: true, reviewVerdict: parseReviewVerdict(summaryText ?? finalReply) } : {}),
						});
					} catch {
						// Best-effort profile update must not block closeout.
					}
				} else if (outcome === "cancelled" && target !== "boss" && finalRec.state === "pending_review") {
					const rv = finalRec.reviewVerdict;
					if (
						rv &&
						(rv.status === "changes_required" || rv.status === "gaps_found") &&
						(!rv.forVersion || !finalRec.deliverableVersion || rv.forVersion === finalRec.deliverableVersion)
					) {
						try {
							recordReviewerFindingAdopted(profileStorageOf(this.host.paths), {
								reviewer: rv.reviewer,
								generation: rv.reviewerGeneration ?? this.host.team.members[rv.reviewer]?.generation ?? 1,
								reviewTaskId: rv.reviewTaskId,
							});
						} catch {
							// Best-effort profile update.
						}
					}
				}
			} catch {
				// A failed task-history persist does not block finish.
			}
		}

		if (!this.host.closing && outcome === "done" && finalReply.trim()) {
			try {
				const factReportTarget =
					finalRec.reportedDone === true &&
					finalRec.deliverablePath &&
					finalRec.reportPath === finalRec.deliverablePath &&
					existsSync(finalRec.deliverablePath)
						? finalRec.deliverablePath
						: fallbackCloseReportPath;
				const relFactReport =
					relative(this.host.paths.projectRoot, factReportTarget) || basename(factReportTarget);
				recordFact(
					this.host.paths,
					buildSharedFact({
						taskId: cleanId,
						member: target,
						codename,
						taskText: finalRec.text ?? pendingJob?.text ?? "",
						reply: finalReply,
						reportFileName: relFactReport,
						worktreeBranch: finalRec.worktreeBranch,
					}),
				);
			} catch {
				// A failed shared-fact write does not block finish.
			}
		}

		// Cascade-cancel open descendants after the parent is removed and recorded in task-history.jsonl so:
		// 1. the cancelled parent cannot spawn new children while descendants are being torn down;
		// 2. both pre-existing descendants and any child dispatched during the parent's abort window are swept bottom-up;
		// 3. paused descendants are removed from tasks.json so a later `resumeWork()` cannot revive orphaned subtasks.
		const cascadedTaskIds: string[] = [];
		const cascadeFailures: string[] = [];
		if (shouldCascadeCancel) {
			this.host.reload();
			const postCollected = collectOpenDescendants(this.host.assignedTasks, target);
			const unionIds = new Set<string>(preCancelDescendantIds);
			if (postCollected.ok) {
				for (const d of postCollected.descendants) unionIds.add(d.taskId);
			} else {
				cascadeFailures.push(postCollected.error);
			}
			unionIds.delete(cleanId);
			if (unionIds.size > 0) {
				const orderedDesc = this.orderBatchFinishIds([...unionIds]);
				const childSummary = options.summary
					? `Parent task ${cleanId} cancelled: ${options.summary}`
					: `Parent task ${cleanId} cancelled by ${actorLabel}`;
				for (const descId of orderedDesc) {
					if (!this.host.assignedTasks.has(descId) && !this.host.pending.has(descId)) continue;
					const childRes = await this.finishTask(actor, descId, {
						outcome: "cancelled",
						summary: childSummary,
						wrapUpWaitMs: options.wrapUpWaitMs,
						actorGeneration: options.actorGeneration,
						cascade: false,
						cascadeFromParent: cleanId,
					});
					if (childRes.ok) {
						cascadedTaskIds.push(descId);
					} else {
						cascadeFailures.push(`${descId}: ${childRes.message}`);
					}
				}
			}
		}
		const cascadeNoteParts: string[] = [];
		if (cascadedTaskIds.length > 0) {
			cascadeNoteParts.push(`Cascade-cancelled ${cascadedTaskIds.length} descendant task(s): ${cascadedTaskIds.join(", ")}.`);
		}
		if (cascadeFailures.length > 0) {
			const preview = cascadeFailures.slice(0, 3).join("; ");
			cascadeNoteParts.push(
				`WARNING: ${cascadeFailures.length} descendant task(s) could not be cascade-cancelled (${preview}${cascadeFailures.length > 3 ? "…" : ""}).`,
			);
			this.host.onWarning(`Cascade cancellation for ${cleanId} left ${cascadeFailures.length} descendant(s) open: ${preview}`);
		}
		const cascadeNote = cascadeNoteParts.length > 0 ? `\n${cascadeNoteParts.join(" ")}` : "";

		const summaryNote = options.summary ? `: ${options.summary}` : "";
		const actionLabel = outcome === "cancelled" ? "cancelled" : "settled";
		if (target === "boss") {
			const remainingBoss = this.assignedTasksOf("boss");
			const nextBoss = remainingBoss.find((r) => r.state === "active") ?? remainingBoss[0];
			this.host.planState.task = nextBoss ? extractTaskGoal(nextBoss.text) : undefined;
			if (remainingBoss.length === 0) {
				this.host.planState.finished = true;
			}
			// When all root and child tickets are settled and wrapped up, automatically run one strictly conservative cleanup (only invalid worktrees and branches whose true ancestor is already merged),
			// and report the cleanup result plus the remaining unmerged worktrees/temp branches straight to boss, so wrap-up is not forgotten after finishing.
			let cleanupNote = "";
			if (remainingBoss.length === 0 && this.host.assignedTasks.size === 0) {
				try {
					const pruned = this.host.pruneWorktrees({ pruneOrphanBranches: true });
					const notes: string[] = [];
					// `Auto-cleaned` is a claim about the whole wrap-up: when any item failed (`ok === false`) the receipt must not read as "the cleanup was done".
					if (pruned.ok && (pruned.prunedIds.length > 0 || pruned.prunedBranches.length > 0)) {
						const cleaned: string[] = [];
						if (pruned.prunedIds.length > 0) cleaned.push(`${pruned.prunedIds.length} invalid worktree(s)`);
						if (pruned.prunedBranches.length > 0) cleaned.push(`${pruned.prunedBranches.length} merged temporary branch(es)`);
						notes.push(`Auto-cleaned ${cleaned.join(", ")}`);
					}
					const orphanBranches = pruned.keptOrphanBranches ?? [];
					// `ok === false` means at least one cleanup item was skipped or failed (a lock, a git query/probe failure, a still-occupied worktree): the receipt must
					// never claim "Auto-cleaned ..." as if the wrap-up was complete, and silence is worse than a warning — the leftovers stay on disk.
					const failedItems = pruned.failed ?? [];
					if (!pruned.ok && failedItems.length > 0) {
						const preview = failedItems.slice(0, 3).join("; ");
						notes.push(
							`Wrap-up cleanup could not be completed for ${failedItems.length} item(s) (nothing was force-deleted): ${preview}${failedItems.length > 3 ? "…" : ""}. Handle them with worktree list/merge/drop/prune`,
						);
						this.host.onWarning(
							`Automatic wrap-up cleanup could not be completed (${failedItems.length} item(s) left in place): ${preview}`,
						);
					}
					if (pruned.kept.length > 0 || orphanBranches.length > 0) {
						const remain: string[] = [];
						if (pruned.kept.length > 0) {
							const ids = pruned.kept.slice(0, 5).map((item) => item.taskId).join(", ");
							remain.push(`${pruned.kept.length} worktree(s) (${ids}${pruned.kept.length > 5 ? "…" : ""})`);
						}
						if (orphanBranches.length > 0) {
							const squashedCount = orphanBranches.filter((item) => item.squashed).length;
							const sqHint = squashedCount > 0 ? `, of which ${squashedCount} with net changes were squash-merged; pass includeSquashed: true to clean` : "";
							remain.push(`${orphanBranches.length} orphan temporary branch(es)${sqHint}`);
						}
						notes.push(`Still not cleaned: ${remain.join("; ")} (handle them with worktree list/merge/drop/prune)`);
					}
					if (notes.length > 0) cleanupNote = `\n${notes.join("; ")}.`;
				} catch (error) {
					// A failed automatic wrap-up cleanup does not affect the root ticket's finish, but it must not disappear either: the leftovers are still on disk.
					cleanupNote = `\nWrap-up cleanup failed: ${error instanceof Error ? error.message : String(error)} (nothing was force-deleted; run worktree list/prune by hand).`;
					this.host.onWarning(`Automatic wrap-up cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
			this.host.emitViz({
				kind: "message",
				from: "boss",
				fromLabel: "boss",
				to: "system",
				toLabel: "steward",
				messageKind: "finish",
				ok: outcome === "done",
				taskId: cleanId,
				summary: `Root task ${actionLabel}${summaryNote}`,
			});
			this.host.onChange();
			if (closeReportWarning) this.host.onWarning(closeReportWarning);
			return {
				ok: true,
				taskId: cleanId,
				target: "boss",
				codename: "boss",
				outcome,
				...(closeReportWarning ? {} : { reportPath }),
				...(cascadedTaskIds.length > 0 ? { cascadedTaskIds } : {}),
				message: `Root task ${cleanId} ${actionLabel}${closeReportWarning ? "" : ` (report: ${reportPath})`}.${cascadeNote}${cleanupNote}`,
			};
		}

		// Unconditionally reclaim any disposable experimental scratch worktrees and verification cache for this task.
		this.host.worktrees.cleanupScratchWorktrees((entry) => entry.ownerTaskId === cleanId);
		clearTaskVerification(this.host.paths, cleanId);

		const remainingForTarget = this.assignedTasksOf(target);
		this.host.refreshMemberPlanStatus(target);

		this.host.emitViz({
			kind: "message",
			from: actor,
			fromLabel: actorLabel,
			to: target,
			toLabel: codename,
			messageKind: "finish",
			ok: outcome === "done",
			taskId: cleanId,
			summary: `${actionLabel} (moved out of the task directory)${summaryNote}`,
		});

		const tempRelease =
			outcome === "done"
				? await this.host.releaseTemporaryAfterTask(target, { actor, triggeredByTaskId: cleanId })
				: { released: false };

		if (!tempRelease.released) {
			// Only a cancelled-and-voided ticket needs an immediate forced re-anchor to interrupt the old target; a regular acceptance finish (done) is pure convergence,
			// so it uses the non-forced sync and does not break the 50k~96k prefix cache in the final round right after a member submits.
			await this.host.syncMemberContext(target, outcome === "cancelled");
			this.host.broadcastMemberContexts(false);

			const memberTracker = this.host.tracker.get(target);
			const memberStatus = memberTracker?.state ?? "idle";
			const runningFinishedTask = memberTracker?.taskId === cleanId;
			const hasActiveRemaining = remainingForTarget.some((r) => r.state === "active");
			const hasQueuedOnlyOnFinishedTurn = runningFinishedTask && !hasActiveRemaining && remainingForTarget.length > 0;
			const notice = `[steward] Task ${cleanId} was ${actionLabel} by ${actorLabel}${summaryNote}. ${remainingForTarget.length === 0 ? "No tasks remain; you may stay idle." : `${remainingForTarget.length} task(s) of yours are still in flight (see the latest [TASKS] status block).`}`;
			if (this.host.team.members[target] && !this.host.stoppingMembers.has(target)) {
				// A regular acceptance finish (done) always uses a silent `pool.say` that records history without waking: the member has already submitted, no empty round needs to be pulled up to answer "got it",
				// and the next concurrently running task is not interrupted; only a cancelled-and-voided ticket whose member is still running/waiting on other active tasks gets `pool.insert` to stop and redirect.
				const shouldWake =
					outcome === "cancelled" &&
					!abortedFinishedTurn &&
					!hasQueuedOnlyOnFinishedTurn &&
					(memberStatus === "running" || (memberStatus === "waiting" && !runningFinishedTask && hasActiveRemaining));
				if (shouldWake) {
					void this.host.pool.insert(target, notice).catch(() => {});
				} else {
					void this.host.pool.say(target, notice).catch(() => {});
				}
			}
		}

		let worktreeHint = "";
		const remainingWt = wt ? this.host.worktreeOf(cleanId) : undefined;
		if (remainingWt) {
			const validity = inspectWorktreeValidity(remainingWt);
			if (outcome === "cancelled") {
				worktreeHint = validity.valid
					? actor === "boss"
						? `\n[worktree] The task was cancelled but its isolated directory ${remainingWt.path} (branch ${remainingWt.branch || "none"}) still holds work (${validity.reason}); if you are sure nothing needs keeping, call worktree({ action: "drop", taskId: "${cleanId}", force: true }) to force a cleanup.`
						: `\n[worktree] The task was cancelled but its isolated directory ${remainingWt.path} (branch ${remainingWt.branch || "none"}) still holds work (${validity.reason}); if you are sure nothing needs keeping, report to boss for a forced drop.`
					: `\n[worktree] The isolated directory ${remainingWt.path} (branch ${remainingWt.branch || "none"}) is invalid (${validity.reason}); call worktree({ action: "drop", taskId: "${cleanId}" }) or worktree({ action: "prune" }) to clean it up.`;
			} else if (!validity.valid) {
				worktreeHint = `\n[worktree] The isolated directory ${remainingWt.path} (branch ${remainingWt.branch || "none"}) is invalid (${validity.reason}); call worktree({ action: "drop", taskId: "${cleanId}" }) or worktree({ action: "prune" }) to clean it up.`;
			} else if (actor === "boss") {
				worktreeHint = `\n[worktree] The isolated directory ${remainingWt.path} (branch ${remainingWt.branch || "none"}) has unmerged content (${validity.reason}); handle it with worktree({ action: "show" | "merge" | "drop", taskId: "${cleanId}" }) (pass force: true for a forced drop).`;
			} else {
				worktreeHint = `\n[worktree] The isolated directory ${remainingWt.path} (branch ${remainingWt.branch || "none"}) has unmerged content (${validity.reason}); report to boss for acceptance/merge, or let boss force a drop.`;
			}
		}

		const depReconcile = this.reconcileDependentTasks(cleanId);
		const depParts: string[] = [];
		if (depReconcile.activated.length > 0) {
			depParts.push(
				`auto-activated ${depReconcile.activated.map((a) => `${a.taskId}(${a.target})`).join(", ")}`,
			);
		}
		if (depReconcile.blocked.length > 0) {
			depParts.push(
				`blocked ${depReconcile.blocked.map((b) => `${b.taskId}`).join(", ")}`,
			);
		}
		const depNote = depParts.length > 0 ? `\n[dependencies] ${depParts.join("; ")}.` : "";
		if (!this.host.closing) {
			this.host.drainWaitingAcceptanceReviewers();
		}

		this.host.onChange();
		if (closeReportWarning) this.host.onWarning(closeReportWarning);
		const mergeNote = mergeReceiptNote ? `\n[merge] ${mergeReceiptNote}` : "";
		const tempNote = tempRelease.note ? `\n${tempRelease.note}` : "";
		return {
			ok: true,
			taskId: cleanId,
			target,
			codename,
			outcome,
			...(closeReportWarning ? {} : { reportPath }),
			...(cascadedTaskIds.length > 0 ? { cascadedTaskIds } : {}),
			message: `Task ${cleanId} of ${codename} ${actionLabel}${
				closeReportWarning ? "" : ` (removed from their [TASKS] status block; report: ${reportPath})`
			}.${mergeNote}${cascadeNote}${depNote}${worktreeHint}${tempNote}`,
		};
	}

	async updateTask(
		actor: string,
		taskIdRaw: string,
		patch: TaskPatchInput,
		actorGeneration?: number,
	): Promise<UpdateTaskResult> {
		if (this.host.closing) {
			// The closing period is "wrap up only, no new ledger entries": it must never go through TaskStore.mutate(closing)'s callback+afterWrite,
			// otherwise a long-to-short conversion deletes the body the old ledger still references, and a long-to-long conversion writes a mismatched body the ledger never committed while reporting success.
			return { ok: false, status: "blocked", message: "Team is shutting down; update_task was refused (no new ledger writes during shutdown)." };
		}
		this.host.reload();
		const cleanId = taskIdRaw.trim();
		if (!cleanId) return { ok: false, status: "blocked", message: "update_task requires a non-empty taskId" };
		const hasAnyField =
			patch.title !== undefined ||
			patch.goal !== undefined ||
			patch.files !== undefined ||
			patch.writeScope !== undefined ||
			patch.context !== undefined ||
			patch.boundaries !== undefined ||
			patch.verify !== undefined;
		if (!hasAnyField) {
			return { ok: false, status: "blocked", message: "update_task needs at least one field to change (title / goal / files / writeScope / context / boundaries / verify)" };
		}
		if (patch.goal !== undefined && !hasVisibleText(patch.goal)) {
			return { ok: false, status: "blocked", message: "update_task goal cannot be empty" };
		}

		this.reloadAssignedTasks();
		const record = this.host.assignedTasks.get(cleanId);
		if (!record) {
			return { ok: false, status: "blocked", message: `No unsettled task ${cleanId} (it may be settled already or the id is wrong)` };
		}
		const verdict = authorize(this.host.team, {
			from: actor,
			action: "update_task",
			assigner: record.assigner,
			assignerDepartment: record.assignerDepartment,
		});
		if (!verdict.ok) {
			return { ok: false, status: "blocked", message: verdict.reason ?? "update_task refused" };
		}
		// Lock-free first line of defence against a same-name rehire; the authoritative check runs against the roster read inside the ledger lock below.
		const actorVerdict = verifyActorGeneration(this.host.team, actor, actorGeneration);
		if (!actorVerdict.ok) {
			return { ok: false, status: "blocked", message: actorVerdict.reason ?? "update_task refused" };
		}
		if (record.target !== "boss" && this.host.isPaused) {
			return { ok: false, status: "blocked", message: "The team is paused; call resume before editing member tasks." };
		}

		// Recompute inside the lock from the latest `rec.text/rec.brief`: the outside snapshot may already have been rewritten by another process,
		// and composing the body from an old snapshot and then blind-writing would wipe the context/files the other side just wrote (cross-process last writer wins).
		let prevState: TaskLifecycleState = record.state;
		let nextText = record.text;
		let nextFiles: string[] = [];
		let nextWriteScope: WriteScopeEntry[] = [];
		let warnings: string[] = [];
		let parallelNotes: string[] = [];
		let bodyRollback: { path: string; previous: string | undefined } | undefined;
		let oldBodyPath: string | undefined;
		// The verdict above is computed from a lock-free snapshot: a concurrent hand-over (manager demoted, task moved to the new manager) can
		// rewrite both the roster and the row before this lock is taken, and then the old identity would still edit a task it no longer owns.
		let refusedMessage: string | undefined;
		const restoreBody = (): void => {
			if (!bodyRollback) return;
			try {
				if (bodyRollback.previous === undefined) rmSync(bodyRollback.path, { force: true });
				else writeTextAtomic(bodyRollback.path, bodyRollback.previous);
			} catch (error) {
				this.host.onWarning(`Updating the task body failed, and rolling back the old body also failed: ${(error as Error).message}`);
			}
		};
		try {
			this.mutateAssignedTasks((tasks, markDirty) => {
				const rec = tasks.get(cleanId);
				if (!rec) throw new Error(`Task ${cleanId} no longer exists`);
				// Re-authorize against the live roster and the live row inside the same lock (first line of defence is the lock-free check above,
				// this is the authoritative one): the assigner/role the snapshot authorized may already belong to a different manager.
				const liveTeam = this.host.reload();
				const liveGeneration = verifyActorGeneration(liveTeam, actor, actorGeneration);
				if (!liveGeneration.ok) {
					refusedMessage = liveGeneration.reason ?? "update_task refused";
					throw new Error(refusedMessage);
				}
				const liveVerdict = authorize(liveTeam, {
					from: actor,
					action: "update_task",
					assigner: rec.assigner,
					assignerDepartment: rec.assignerDepartment,
				});
				if (!liveVerdict.ok) {
					refusedMessage = liveVerdict.reason ?? "update_task refused";
					throw new Error(refusedMessage);
				}
				prevState = rec.state;
				if (patch.writeScope !== undefined) {
					try {
						normalizeWriteScopeStrict(patch.writeScope);
					} catch (err) {
						refusedMessage = (err as Error).message;
						throw new Error(refusedMessage);
					}
				}
				if (rec.readOnly && hasWriteScopeEntries(patch.writeScope)) {
					refusedMessage = "update_task cannot set writeScope on a readOnly: true task (a read-only task cannot edit repository files).";
					throw new Error(refusedMessage);
				}
				const merged = mergeTaskBrief(rec.text, patch, rec.brief);
				nextText = merged.text;
				nextFiles = merged.files;
				nextWriteScope = merged.writeScope;
				const overlapCheck =
					rec.target !== "boss" && patch.writeScope !== undefined
						? this.collectWriteScopeOverlapWarnings(actor, rec.target, nextWriteScope, {
								excludeTaskId: cleanId,
								readOnly: rec.readOnly,
								dependsOn: rec.dependsOn,
								tasks,
							})
						: { warnings: [], parallelNotes: [] };
				warnings = overlapCheck.warnings;
				parallelNotes = overlapCheck.parallelNotes;
				if (patch.title !== undefined) {
					const nextTitle = normalizeTaskTitle(patch.title);
					if (nextTitle) rec.title = nextTitle;
					else delete rec.title;
				}
				rec.text = nextText;
				rec.brief = merged.brief;
				// When `patch.files` is not passed, the files in the body may also come from the contract the other side just wrote,
				// so only the body is synced here and `run.files` is never touched (or deleted) on the way.
				if (rec.run && patch.files !== undefined) {
					if (nextFiles.length > 0) rec.run.files = nextFiles;
					else delete rec.run.files;
				}
				if (rec.run && patch.writeScope !== undefined) {
					if (nextWriteScope.length > 0) rec.run.writeScope = nextWriteScope;
					else delete rec.run.writeScope;
				}
				if (rec.waitingDependency) {
					const nextSpec: TaskDispatchSpec = { ...(rec.dispatchSpec ?? {}) };
					if (patch.files !== undefined) {
						if (nextFiles.length > 0) nextSpec.files = nextFiles;
						else delete nextSpec.files;
					}
					if (patch.writeScope !== undefined) {
						if (nextWriteScope.length > 0) nextSpec.writeScope = nextWriteScope;
						else delete nextSpec.writeScope;
					}
					rec.dispatchSpec = nextSpec;
				}
				const taskFilePath = taskBodyFile(this.host.paths, cleanId);
				if (nextText.length > MEMBER_TASK_MAX_CHARS) {
					// The ledger is authoritative: keep the old body in memory first, then atomically replace the body and record the rollback; if the ledger write fails,
					// restore inside the same lock, so a reader never sees "new body + old ledger".
					const previous = existsSync(taskFilePath) ? readFileSync(taskFilePath, "utf8") : undefined;
					writeTextAtomic(taskFilePath, nextText);
					bodyRollback = { path: taskFilePath, previous };
					// The ledger stores absolute paths: even in an isolated checkout a member can only open this team's state directory with absolute paths.
					rec.taskFile = taskFilePath;
				} else if (rec.taskFile) {
					delete rec.taskFile;
					// Delete the old body only after the ledger is really persisted; if the ledger write fails, the old ledger must still point at the old body.
					oldBodyPath = taskFilePath;
				}
				bumpTaskStateRevision(rec);
				markDirty();
			}, {
				strict: true,
				onFailure: restoreBody,
				afterWrite: () => {
					if (!oldBodyPath) return;
					try {
						unlinkSync(oldBodyPath);
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
							this.host.onWarning(`Task body was shortened, but cleaning up the old body failed: ${(error as Error).message}`);
						}
					}
				},
			});
		} catch (error) {
			if (refusedMessage) return { ok: false, status: "blocked", message: refusedMessage };
			return { ok: false, status: "error", message: `Failed to update the task: ${(error as Error).message}` };
		}

		const pendingJob = this.host.pending.get(cleanId);
		if (pendingJob) {
			pendingJob.text = nextText;
			if (patch.files !== undefined) {
				if (nextFiles.length > 0) pendingJob.files = nextFiles;
				else delete pendingJob.files;
			}
			if (patch.writeScope !== undefined) {
				if (nextWriteScope.length > 0) pendingJob.writeScope = nextWriteScope;
				else delete pendingJob.writeScope;
			}
		}

		const actorLabel = actor === "boss" ? "boss" : this.host.codenameOf(actor);
		if (record.target === "boss") {
			this.host.planState.task = extractTaskGoal(nextText);
			this.host.emitViz({
				kind: "message",
				from: actor,
				fromLabel: actorLabel,
				to: "boss",
				toLabel: "boss",
				messageKind: "assign",
				taskId: cleanId,
				summary: `Update root task: ${extractTaskGoal(nextText)}`,
			});
			this.host.onChange();
			return {
				ok: true,
				taskId: cleanId,
				target: "boss",
				codename: "boss",
				message: `Root task ${cleanId} updated (contract saved to the task ledger; [TASKS] refreshes next turn).`,
			};
		}

		const codename = this.host.codenameOf(record.target);
		const liveUpdated = this.host.assignedTasks.get(cleanId);
		if (liveUpdated?.waitingDependency) {
			const warnNote = warnings.length ? `\n[Potential write overlap]\n${warnings.map((w) => `- ${w}`).join("\n")}` : "";
			this.host.onChange();
			return {
				ok: true,
				taskId: cleanId,
				target: record.target,
				codename,
				state: liveUpdated.state,
				...(warnings.length ? { warnings } : {}),
				message: `Task ${cleanId} of ${codename} (waiting on dependencies) updated; the revised contract will take effect automatically once its dependencies are satisfied.${warnNote}`,
			};
		}
		// A contract revision of a ticket awaiting review must really send the ticket back for rework (so the member sees an executable Current);
		// `sendTalk` also refuses (paused / ledger not persisted / session unavailable), and at that point the superior must not be told "reactivated" falsely.
		// The contract is already in the ledger; the hot [TASKS] push and the live-turn wake-up are best effort only:
		// setContext returns directly when there is no rack and swallows push errors, and insert may wait a whole idle turn (900s by default).
		// Only start them in the background here: the update receipt does not wait for them, and "no acknowledgement" is never described as "synced".
		let reactivateError: string | undefined;
		let reworkConfirmed = false;
		let reworkUnconfirmed = false;
		let reloadError: string | undefined;
		let settledState: TaskLifecycleState | undefined;
		if (prevState === "pending_review") {
			if (patch.writeScope !== undefined && pendingJob) {
				await this.host.pool.setMemberWriteScope?.(record.target, nextWriteScope.length > 0 ? nextWriteScope : undefined).catch(() => {});
			}
			// The rework body/state may already be persisted while reworkTask is still stuck on an unacknowledged sync/wake-up; the boundary only observes briefly,
			// a timeout or exception must not be taken as "the whole update failed", and must not trigger another rework either.
			const observation = await observeRework(
				this.reworkTask(
					actor,
					cleanId,
					`The contract of task ${cleanId} was updated; adjust per the latest [TASKS] status block, then resubmit for acceptance.`,
				),
			);
			if (observation.status === "settled") {
				try {
					this.reloadAssignedTasks(true);
					const readFault = this.host.taskStore.readFault;
					if (readFault) {
						reloadError = readFault.message;
					} else {
						settledState = this.host.assignedTasks.get(cleanId)?.state;
					}
				} catch (error) {
					// A failed ledger read does not affect the saved contract: report it as unconfirmed, but explicitly mark "re-read failed" —
					// leaving only an absent `state` would make the caller misread it as "state is normal".
					reloadError = error instanceof Error ? error.message : String(error);
				}
				if (observation.result.ok && (settledState === "active" || settledState === "queued")) {
					reworkConfirmed = true;
				} else if (!observation.result.ok && settledState === "pending_review") {
					// The ledger still sits at pending_review: that is an explicit refusal, not a delivery anomaly.
					reactivateError = observation.result.message ?? "rework not activated";
					void this.host.syncMemberContext(record.target, true).catch(() => {});
				} else {
					// reworkTask reported an error yet the ledger became active/queued, or succeeded yet no state is visible: do not force a success/failure verdict.
					reworkUnconfirmed = true;
				}
			} else {
				reworkUnconfirmed = true;
			}
		} else {
			if (patch.writeScope !== undefined && prevState === "active") {
				await this.host.pool.setMemberWriteScope?.(record.target, nextWriteScope.length > 0 ? nextWriteScope : undefined).catch(() => {});
			}
			void this.host.syncMemberContext(record.target, true).catch(() => {});
			if (prevState === "active") {
				const targetMember = this.host.team.members[record.target];
				const streaming = targetMember && isSuperiorOf(this.host.team, actor, targetMember) ? "steer" : "followUp";
				// Whether the status block was pushed to the live session cannot be confirmed (and there is no acknowledgement receipt), so the wake-up must target the ledger, not an unconfirmed [TASKS].
				void this.host.pool
					.insert(
						record.target,
						`[from ${actorLabel}]\nThe contract of task ${cleanId} was updated on the ledger; call get_task({ taskId: "${cleanId}" }) to read the latest body, then proceed under the new contract.`,
						undefined,
						streaming,
					)
					.catch(() => {});
			}
		}
		const syncNote = prevState === "active"
			? `[TASKS] live sync and mid-turn wake-ups are best effort; if delivery is not confirmed, the member's next turn / reconnect or get_task({ taskId: "${cleanId}" }) will read the latest contract`
			: `[TASKS] live sync is best effort; if delivery is not confirmed, the member's next turn / reconnect or get_task({ taskId: "${cleanId}" }) will read the latest contract`;
		const confirmedState = settledState === "queued" ? "queued" : "active";
		this.host.emitViz({
			kind: "message",
			from: actor,
			fromLabel: actorLabel,
			to: record.target,
			toLabel: codename,
			messageKind: "assign",
			taskId: cleanId,
			summary: `Update task: ${extractTaskGoal(nextText)}`,
		});
		this.host.onChange();
		return {
			ok: true,
			taskId: cleanId,
			target: record.target,
			codename,
			state: prevState === "pending_review" ? settledState : prevState,
			...(reloadError ? { stateReloadFailed: true as const } : {}),
			...(reworkConfirmed ? { reactivated: true } : {}),
			...(warnings.length > 0 ? { warnings } : {}),
			...(parallelNotes.length > 0 ? { parallelNotes } : {}),
			message:
				prevState !== "pending_review"
					? `Task ${cleanId} of ${codename} updated (state: ${prevState}); the contract was saved to the task ledger, ${syncNote}, no need to call update_task again.`
					: reworkConfirmed
						? `Task ${cleanId} of ${codename} updated (state: ${confirmedState === "queued" ? "requeued as queued; it switches back to the worktree automatically once the member's current task finishes" : "reactivated as active"}); the contract was saved to the task ledger and the rework was confirmed.`
						: reworkUnconfirmed
							? reloadError
								? `Task ${cleanId} of ${codename} updated; the contract was saved but the ledger re-read failed (${reloadError}), so the current state is unknown — call get_task({ taskId: "${cleanId}" }) to verify, and do not trigger rework_task again.`
								: `Task ${cleanId} of ${codename} updated; the contract was saved but the rework result is unconfirmed — call get_task({ taskId: "${cleanId}" }) to verify, and do not trigger rework_task again.`
							: `Task ${cleanId} of ${codename} updated; the contract was saved to the task ledger but the rework was not activated (${reactivateError}); to continue, check the cause and call rework_task or reassign — no need to call update_task again.`,
		};
	}

	updatePlan(actor: string, rawInput: unknown): UpdatePlanResult {
		const checked = validatePlanAction(rawInput);
		if (!checked.ok) return { ok: false, message: checked.message };

		this.reloadAssignedTasks();
		const ownOpen = this.assignedTasksOf(actor).filter(
			(rec) => rec.state === "active" || rec.state === "queued",
		);
		let targetTaskId = checked.taskId;
		if (targetTaskId) {
			const exact = this.host.assignedTasks.get(targetTaskId);
			if (!exact) {
				return { ok: false, message: `No unsettled task ${targetTaskId}` };
			}
			if (exact.target !== actor) {
				return { ok: false, message: `Task ${targetTaskId} is not yours, so you cannot write a plan for it` };
			}
		} else {
			const activeOwn = ownOpen.filter((rec) => rec.state === "active");
			const candidates = activeOwn.length > 0 ? activeOwn : ownOpen;
			if (candidates.length === 0) {
				return {
					ok: false,
					message:
						actor === "boss"
							? 'No active root task: call create_task({ target: "boss", goal: "..." }) to create one before making a plan.'
							: "You have no active task, so there is no need to call plan.",
				};
			}
			if (candidates.length > 1) {
				if (actor === "boss") {
					// Omitting taskId always follows the UI's `[TASKS] Current` (active first, the first one in that order);
					// taking the last one would make a plan boss intended to continue for A land silently on B created later, while the block still shows A's step tree.
					targetTaskId = candidates[0]!.taskId;
				} else {
					return {
						ok: false,
						message: `You have ${candidates.length} parallel tasks (${candidates.map((r) => r.taskId).join(", ")}); pass taskId explicitly to plan.`,
					};
				}
			} else {
				targetTaskId = candidates[0]!.taskId;
			}
		}

		const resolvedId = targetTaskId;
		const mutation = this.mutateAssignedTasks(
			(tasks, markDirty): { ok: boolean; reason?: string; plan?: TaskPlanSnapshot; receipt?: string } => {
				const rec = tasks.get(resolvedId);
				if (!rec || rec.target !== actor) {
					return { ok: false, reason: `Task ${resolvedId} is no longer in your unsettled task list` };
				}
				if (checked.mode === "advance") {
					const advanced = advancePlanSteps(rec.plan, checked.count, checked.note, Date.now());
					if (!advanced.ok) return { ok: false, reason: advanced.message };
					if (advanced.changed) {
						rec.plan = advanced.plan;
						rec.lastProgressAt = advanced.plan.updatedAt;
						stampPlanEpoch(rec);
						markDirty();
					}
					return { ok: true, plan: advanced.plan, receipt: advanced.receipt };
				}
				if (checked.steps.length === 0) {
					if (rec.plan) {
						delete rec.plan;
						markDirty();
					}
					return { ok: true, plan: undefined, receipt: formatPlanReceipt(undefined, resolvedId) };
				}
				const unchanged =
					rec.plan !== undefined &&
					(rec.plan.note ?? undefined) === checked.note &&
					rec.plan.steps.length === checked.steps.length &&
					rec.plan.steps.every(
						(step, idx) => step.title === checked.steps[idx]?.title && step.status === checked.steps[idx]?.status,
					);
				if (unchanged) {
					return { ok: true, plan: rec.plan, receipt: formatPlanReceipt(rec.plan, resolvedId) };
				}
				const nextPlan: TaskPlanSnapshot = {
					...(checked.note ? { note: checked.note } : {}),
					steps: checked.steps,
					updatedAt: Date.now(),
					revision: (rec.plan?.revision ?? 0) + 1,
				};
				rec.plan = nextPlan;
				rec.lastProgressAt = nextPlan.updatedAt;
				stampPlanEpoch(rec);
				markDirty();
				return { ok: true, plan: nextPlan, receipt: formatPlanReceipt(nextPlan, resolvedId) };
			},
		);

		if (!mutation.applied) {
			return { ok: false, message: `plan could not be written to the task ledger (reason=${mutation.reason}); retry later.` };
		}
		if (!mutation.value.ok) {
			return { ok: false, message: mutation.value.reason ?? "plan update failed" };
		}
		// Detached plain snapshot: safe for `structuredClone` (Pi `emitContext` / `writePlanEntry`) and immune to later ledger mutations.
		const savedPlan = mutation.value.plan ? structuredClone(mutation.value.plan) : undefined;

		if (actor !== "boss") {
			this.host.refreshMemberPlanStatus(actor, savedPlan ? renderPlanTreeLines(savedPlan) : undefined);
			// Strictly zero re-anchors: only update the host cache block for later compaction/restart; reanchor=false never triggers a LiveContext re-anchor.
			void this.host.syncMemberContext(actor, false).catch(() => {});
		} else {
			this.host.onChange();
		}

		return {
			ok: true,
			taskId: resolvedId,
			plan: savedPlan,
			message: mutation.value.receipt ?? formatPlanReceipt(savedPlan, resolvedId),
		};
	}

	private resolveTaskLineage(
		taskId: string,
		assignerId: string,
		isUserDirect: boolean,
		explicitParentId: string | undefined,
		tasks: ReadonlyMap<string, AssignedTaskRecord>,
	): { parentTaskId?: string; rootTaskId: string } {
		let cachedHistory: Map<string, { taskId: string; target: string; parentTaskId?: string; rootTaskId?: string }> | undefined;
		const lookup = (id: string): { taskId: string; target: string; parentTaskId?: string; rootTaskId?: string } | undefined => {
			const live = tasks.get(id);
			if (live) return live;
			if (!cachedHistory) {
				// Attaching/deriving an old parent ticket must read the full history: the default 200-entry window would misjudge a legitimate old parent chain as "parent task not found".
				cachedHistory = new Map(readTaskHistoryAll(this.host.paths).map((h) => [h.taskId, h]));
			}
			return cachedHistory.get(id);
		};

		let parentId: string | undefined;
		const rawExplicit = explicitParentId?.trim();
		if (rawExplicit) {
			if (rawExplicit === taskId) throw new Error("a task cannot be its own parent");
			const found = lookup(rawExplicit);
			if (!found) throw new Error(`Parent task not found: ${rawExplicit}`);
			if (assignerId !== "boss" && found.target !== assignerId) {
				throw new Error(`The given parent task ${rawExplicit} is not one of your tasks, so a child task cannot be attached to it`);
			}
			parentId = found.taskId;
		} else if (!isUserDirect) {
			const candidates = [...tasks.values()].filter(
				(rec) => rec.target === assignerId && (rec.state === "active" || rec.state === "queued"),
			);
			// Active takes precedence over queued; a silent attach is only allowed when there is a single candidate. Multiple candidates make the real intent undecidable,
			// so the caller must specify parentTaskId explicitly, preventing "silently pick the newest" from attaching a child to the wrong parent.
			const activeCandidates = candidates.filter((rec) => rec.state === "active");
			const queuedCandidates = candidates.filter((rec) => rec.state === "queued");
			const pool = activeCandidates.length > 0 ? activeCandidates : queuedCandidates;
			if (pool.length > 1) {
				const stateLabel = activeCandidates.length > 0 ? "active" : "queued";
				throw new Error(
					`Found multiple ${stateLabel} parent tasks (${pool.map((rec) => rec.taskId).join(", ")}); parentTaskId must be specified explicitly to attach a child task.`,
				);
			}
			parentId = pool[0]?.taskId;
		}

		if (!parentId) return { rootTaskId: taskId };

		let rootId = parentId;
		const visited = new Set<string>([taskId]);
		let cursor: string | undefined = parentId;
		while (cursor && !visited.has(cursor)) {
			visited.add(cursor);
			const node = lookup(cursor);
			if (!node) {
				rootId = cursor;
				break;
			}
			if (node.rootTaskId) {
				rootId = node.rootTaskId;
				break;
			}
			rootId = node.taskId;
			cursor = node.parentTaskId;
		}
		return { parentTaskId: parentId, rootTaskId: rootId };
	}

	/**
	 * Resolve where a dispatched task's report file goes. An unsafe member directory (escaping `members/` through an outside
	 * symlink) degrades the same way a read does: dispatch must not fail, and the report falls back to the team-level
	 * deliverables path instead of ever writing outside the team's storage.
	 */
	private dispatchReportPath(target: string, taskId: string, member: Member | undefined): string {
		try {
			return reportFile(this.host.paths, taskId, target, member?.generation ?? 1, member?.sessionFile);
		} catch (error) {
			if (!(error instanceof MemberPathEscapeError)) throw error;
			this.host.onWarning(
				`member "${target}" directory resolves outside the members root; task ${taskId} falls back to the team-level deliverables path`,
			);
			return reportFile(this.host.paths, taskId);
		}
	}

	async insert(
		targetRaw: string,
		text: string,
		opts: {
			taskId?: string;
			assigner?: string;
			sender?: string;
			title?: string;
			parentTaskId?: string;
			reviewOf?: string;
			reviewOfVersion?: number;
			followUpOf?: string;
			findingRef?: string;
			dependsOn?: TaskDependency[];
			acceptance?: TaskAcceptanceSpec;
			isolate?: boolean;
			readOnly?: boolean;
			files?: string[];
			writeScope?: WriteScopeEntry[];
			brief?: TaskBrief;
			/** Caller session generation (member RPC): re-checked against the roster read inside the ledger write. */
			actorGeneration?: number;
		} = {},
	): Promise<TalkResult> {
		this.host.reload();
		if (!text.trim()) throw new Error("task body cannot be empty");
		if (opts.readOnly && opts.isolate) {
			throw new Error("create_task cannot set both readOnly: true and isolate: true (a read-only analysis task gets no isolated worktree; pick one).");
		}
		const incomingWriteScope = normalizeWriteScopeStrict(opts.writeScope ?? opts.brief?.writeScope);
		if (opts.readOnly && incomingWriteScope.length > 0) {
			throw new Error("create_task cannot set both readOnly: true and writeScope (a read-only task cannot edit repository files; omit writeScope or drop readOnly).");
		}
		const normalizedDeps = normalizeTaskDependenciesStrict(opts.dependsOn ?? opts.brief?.dependsOn);
		const normalizedAcceptance = normalizeTaskAcceptanceStrict(opts.acceptance ?? opts.brief?.acceptance);
		if (opts.reviewOf && normalizedAcceptance) {
			throw new Error("create_task cannot combine reviewOf with acceptance (review tasks auto-close on deliver).");
		}
		// Persisted from the same source as the displayed body: a local update only changes this one field and no longer reverse-parses the body.
		const storedBrief = toStoredBrief(opts.brief);
		const normTitle = normalizeTaskTitle(opts.title ?? opts.brief?.title);
		const explicitParentId = (opts.parentTaskId ?? opts.brief?.parentTaskId)?.trim() || undefined;
		const trimmedTarget = targetRaw.trim();
		const isSelfBoss = ["boss", "self", "me"].includes(trimmedTarget.toLowerCase());
		if (isSelfBoss) {
			if (normalizedDeps?.length) {
				throw new Error("create_task cannot set dependsOn when creating a boss root task.");
			}
			if (normalizedAcceptance) {
				throw new Error("create_task cannot set acceptance when creating a boss root task.");
			}
			if (opts.assigner && opts.assigner !== "boss") {
				throw new Error("Refused: tasks cannot be created for boss; use report to brief a superior");
			}
			const taskId = assertSafeName(opts.taskId ?? makeTaskId(), "task id");
			const reportPath = reportFile(this.host.paths, taskId);
			if (this.host.assignedTasks.has(taskId) || existsSync(reportPath)) {
				throw new Error(`Task ${taskId} already exists`);
			}
			let taskFile: string | undefined;
			if (text.length > MEMBER_TASK_MAX_CHARS) {
				try {
					const bodyPath = taskBodyFile(this.host.paths, taskId);
					mkdirSync(dirname(bodyPath), { recursive: true });
					writeFileSync(bodyPath, text, "utf8");
					taskFile = bodyPath;
				} catch {
					// A failed persist does not block ticket creation.
				}
			}
			this.mutateAssignedTasks((tasks, markDirty) => {
				if (tasks.has(taskId)) throw new Error(`Task ${taskId} already exists`);
				tasks.set(taskId, {
					taskId,
					target: "boss",
					assigner: "user",
					assignerLabel: "user",
					...(normTitle ? { title: normTitle } : {}),
					rootTaskId: taskId,
					text,
					...(storedBrief ? { brief: storedBrief } : {}),
					...(opts.readOnly ? { readOnly: true } : {}),
					...(taskFile ? { taskFile } : {}),
					state: "active",
					stateRevision: 1,
					reportPath,
					createdAt: Date.now(),
				});
				markDirty();
			}, { strict: true });
			const pureGoal = extractTaskGoal(text);
			this.host.planState.task = pureGoal;
			this.host.planState.finished = false;
			this.host.emitViz({
				kind: "message",
				from: "user",
				fromLabel: "you",
				to: "boss",
				toLabel: "boss",
				messageKind: "assign",
				taskId,
				summary: normTitle ?? pureGoal,
			});
			this.host.onChange();
			return {
				taskId,
				target: "boss",
				...(normTitle ? { title: normTitle } : {}),
				rootTaskId: taskId,
				reply: "",
				reportPath,
			};
		}

		const target = trimmedTarget;
		assertSafeName(target, "member name");
		if (!this.host.team.members[target]) {
			const known = Object.keys(this.host.team.members).join(", ") || "(none)";
			throw new Error(`unknown member "${target}"; team: ${known}`);
		}
		if (normalizedAcceptance?.reviewer) {
			const locatedReviewer = locate(this.host.team, normalizedAcceptance.reviewer);
			if (!locatedReviewer) {
				const known = Object.keys(this.host.team.members).join(", ") || "(none)";
				throw new Error(`unknown acceptance.reviewer "${normalizedAcceptance.reviewer}"; team: ${known}`);
			}
			if (locatedReviewer.name === target) {
				throw new Error(`Refused: acceptance.reviewer "${locatedReviewer.name}" cannot be the same member as task target "${target}" (no self-review).`);
			}
			const reviewerScope = authorize(this.host.team, {
				from: opts.assigner ?? "boss",
				action: "create_task",
				target: locatedReviewer.name,
			});
			if (!reviewerScope.ok) {
				throw new Error(reviewerScope.reason ?? `Refused: acceptance.reviewer "${locatedReviewer.name}" is outside your dispatch scope.`);
			}
			normalizedAcceptance.reviewer = locatedReviewer.name;
		}
		this.host.assertOpen(target);
		if (this.host.isPaused) {
			throw new Error("The team is paused; call resume (or /steward resume) before dispatching tasks.");
		}
		const taskId = assertSafeName(opts.taskId ?? makeTaskId(), "task id");
		const targetMember = this.host.team.members[target];
		const reportPath = this.dispatchReportPath(target, taskId, targetMember);
		if (this.host.pending.has(taskId) || existsSync(reportPath) || (opts.taskId && this.host.worktreeOf(taskId))) {
			throw new Error(`Task ${taskId} already exists`);
		}
		if (targetMember?.role === "reviewer") {
			this.assertNoUnfrozenWorktreeReview(text, opts.parentTaskId);
		}
		this.reloadAssignedTasks();
		const overlapActor = opts.assigner ?? "boss";
		const { warnings, parallelNotes } = this.collectWriteScopeOverlapWarnings(overlapActor, target, incomingWriteScope, {
			readOnly: opts.readOnly,
			dependsOn: normalizedDeps,
		});
		const historyLookup = normalizedDeps?.length ? this.buildDependencyHistoryMap() : undefined;
		const isUserDirect = opts.sender === "user" && !opts.assigner;
		const fromId = isUserDirect ? "user" : (opts.assigner ?? "boss");
		const fromLabel = isUserDirect ? "you" : fromId === "boss" ? "boss" : this.host.codenameOf(fromId);
		const assignerMember = opts.assigner ? this.host.team.members[opts.assigner] : undefined;

		// First-round pre-check: only reads the on-disk ledger, constructs no pendingTask and writes nothing.
		if (this.host.hasPausedTask(target)) throw new Error(`${target} still has a paused task; go back to the original Pi session and say "continue".`);
		const concurrentNonWrite = !this.host.isSerialTask(target) && this.host.taskQueues.has(target);
		const initialState: TaskLifecycleState = this.host.isSerialTask(target) && this.host.taskQueues.has(target) ? "queued" : "active";
		const pendingTask = this.newPendingTask(
			target,
			text,
			opts.assigner,
			opts.sender,
			opts.isolate,
			opts.files,
			opts.readOnly,
			incomingWriteScope.length > 0 ? incomingWriteScope : undefined,
		);

		let running: Promise<void> | undefined;
		let taskFile: string | undefined;
		let taskFilePath: string | undefined;
		let assignedWritten = false;
		let waitingDependency = false;
		let unmetDependencies: TaskDependency[] | undefined;
		let resolvedLineage: { parentTaskId?: string; rootTaskId: string } = { rootTaskId: taskId };
		const { sessionId } = this.host.options;
		if (sessionId) this.host.releaseTaskSession ??= lockTaskSession(this.host.paths, sessionId);
		try {
			this.mutateAssignedTasks((tasks, markDirty) => {
				const activeRuns: StoredTask[] = [];
				for (const rec of tasks.values()) {
					if (!rec.run?.sessionId) continue;
					const st: StoredTask = {
						taskId: rec.taskId,
						target: rec.target,
						text: rec.text,
						assigner: rec.assigner === "boss" ? undefined : rec.assigner,
						assignerDepartment: rec.assignerDepartment,
						assignerGeneration: rec.assignerGeneration,
						isolate: rec.run.isolate,
						...(rec.run.readOnly || rec.readOnly ? { readOnly: true } : {}),
						files: rec.run.files,
						...(rec.run.writeScope?.length ? { writeScope: rec.run.writeScope } : {}),
						sessionId: rec.run.sessionId,
						sender: rec.run.sender,
						generation: rec.run.generation ?? rec.generation ?? 1,
						acceptedAt: rec.run.acceptedAt,
						started: rec.run.started,
						reworkPrompt: rec.run.reworkPrompt,
						reworkWorktree: rec.run.reworkWorktree,
						priorReportKey: rec.run.priorReportKey,
					};
					if (!isTaskReportSettled(this.host.paths, st)) activeRuns.push(st);
				}
				// Same-name rehire guard: the roster is re-read inside the ledger write, so a dispatch composed by the previous generation cannot land.
				const liveActor = verifyActorGeneration(this.host.reload(), opts.assigner ?? "boss", opts.actorGeneration);
				if (!liveActor.ok) throw new Error(liveActor.reason ?? "create_task refused");
				if (activeRuns.some((task) => task.taskId === taskId)) throw new Error(`Task ${taskId} already exists`);
				if (this.host.hasPausedTask(pendingTask.target, activeRuns)) {
					throw new Error(`${pendingTask.target} still has a paused task; go back to the original Pi session and say "continue".`);
				}
				if (opts.reviewOf) {
					const liveSubject = tasks.get(opts.reviewOf);
					if (!liveSubject) {
						throw new Error(`Refused: reviewOf task "${opts.reviewOf}" is no longer open.`);
					}
					if (liveSubject.state !== "pending_review") {
						throw new Error(`Refused: reviewOf task "${opts.reviewOf}" is now ${liveSubject.state} (no longer pending_review).`);
					}
					liveSubject.reviewStartedAt = Date.now();
					delete liveSubject.reviewFinishedAt;
				}
				if (normalizedDeps && normalizedDeps.length > 0) {
					const histMap =
						historyLookup ??
						new Map<string, DependencyUpstreamHistoryView & { assigner: string; department: string }>();
					for (const dep of normalizedDeps) {
						if (dep.taskId === taskId) {
							throw new Error(`Refused: task ${taskId} cannot depend on itself.`);
						}
						const openUp = tasks.get(dep.taskId);
						const histUp = openUp ? undefined : histMap.get(dep.taskId);
						if (!openUp && !histUp) {
							throw new Error(`Refused: dependsOn references unknown task "${dep.taskId}".`);
						}
						if (opts.assigner && opts.assigner !== "boss") {
							const upAssigner = openUp ? openUp.assigner : histUp!.assigner;
							const upDept = openUp ? (openUp.assignerDepartment ?? "") : (histUp!.department ?? "");
							const mgrDept = (assignerMember?.department ?? "").trim();
							const inScope =
								upAssigner === opts.assigner ||
								(Boolean(mgrDept) && upDept.trim() === mgrDept) ||
								(Boolean(upDept.trim()) && actingSuperiorOfDepartment(this.host.team, upDept.trim()) === opts.assigner);
							if (!inScope) {
								throw new Error(`Refused: dependsOn task "${dep.taskId}" is outside your management scope.`);
							}
						}
					}
					const cycle = detectDependencyCycle(taskId, normalizedDeps, tasks);
					if (cycle) {
						throw new Error(`Refused: circular dependency detected (${cycle.join(" -> ")}).`);
					}
					const depEval = evaluateTaskDependencies(normalizedDeps, {
						openTasks: tasks,
						historyById: histMap,
						hasLiveWorktree: (id) => Boolean(this.host.worktreeOf(id)),
					});
					if (depEval.status === "blocked") {
						throw new Error(
							`Refused: dependency on ${depEval.block.upstreamTaskId} (${depEval.block.condition}) is already blocked (${depEval.block.reason}).`,
						);
					}
					if (depEval.status === "waiting") {
						waitingDependency = true;
						unmetDependencies = depEval.unmet;
					}
				}
				resolvedLineage = this.resolveTaskLineage(
					taskId,
					opts.assigner ?? "boss",
					isUserDirect,
					explicitParentId,
					tasks,
				);
				if (text.length > MEMBER_TASK_MAX_CHARS) {
					try {
						taskFilePath = taskBodyFile(this.host.paths, taskId);
						mkdirSync(dirname(taskFilePath), { recursive: true });
						writeFileSync(taskFilePath, text, "utf8");
						taskFile = taskFilePath;
					} catch {
						// A failed persist does not block dispatch.
					}
				}
				const dispatchSpec: TaskDispatchSpec | undefined = waitingDependency
					? {
							...(opts.isolate ? { isolate: true } : {}),
							...(opts.readOnly ? { readOnly: true } : {}),
							...(opts.files?.length ? { files: [...opts.files] } : {}),
							...(incomingWriteScope.length > 0 ? { writeScope: [...incomingWriteScope] } : {}),
							...(opts.sender ? { sender: opts.sender } : {}),
						}
					: undefined;
				tasks.set(taskId, {
					taskId,
					target,
					assigner: opts.assigner ?? "boss",
					assignerLabel: fromLabel,
					assignerDepartment: assignerMember?.department,
					assignerGeneration: assignerMember?.generation,
					...(normTitle ? { title: normTitle } : {}),
					...(resolvedLineage.parentTaskId ? { parentTaskId: resolvedLineage.parentTaskId } : {}),
					rootTaskId: resolvedLineage.rootTaskId,
					...(opts.reviewOf ? { reviewOf: opts.reviewOf } : {}),
					...(opts.reviewOfVersion !== undefined ? { reviewOfVersion: opts.reviewOfVersion } : {}),
					...(opts.followUpOf ? { followUpOf: opts.followUpOf } : {}),
					...(normalizeFindingRef(opts.findingRef) ? { findingRef: normalizeFindingRef(opts.findingRef) } : {}),
					...(normalizedDeps ? { dependsOn: normalizedDeps } : {}),
					...(waitingDependency ? { waitingDependency: true } : {}),
					...(dispatchSpec && Object.keys(dispatchSpec).length > 0 ? { dispatchSpec } : {}),
					...(normalizedAcceptance ? { acceptance: normalizedAcceptance } : {}),
					text,
					...(storedBrief ? { brief: storedBrief } : {}),
					...(opts.readOnly ? { readOnly: true } : {}),
					...(taskFile ? { taskFile } : {}),
					state: waitingDependency ? "queued" : initialState,
					stateRevision: 1,
					reportPath,
					createdAt: Date.now(),
					generation: pendingTask.generation,
					...(!waitingDependency && sessionId ? { run: toRunSnapshot(pendingTask, sessionId) } : {}),
				});
				markDirty();
			}, { strict: true });
			assignedWritten = true;
			if (!waitingDependency) {
				this.host.pending.set(taskId, pendingTask);
				if (!concurrentNonWrite) {
					running = this.queueTask(taskId, pendingTask, reportPath);
					void running.catch(() => {});
				}
			}
		} catch (error) {
			this.rollbackInsert(taskId, pendingTask, taskFilePath, assignedWritten);
			throw error;
		}

		// Event publishing is the **last** side effect in the whole dispatch flow and must sit outside every try/catch:
		// the normal branch publishes only after `queueTask` really registered, the busy non-write branch only after a real delivery or a successful fallback queueing.
		// This way an exception from a UI observer only loses one viz event and does not roll back an already booked, already queued ticket as "failed";
		// conversely, a rejected or already rolled back dispatch never leaks an assign event.
		const announce = () =>
			this.host.emitViz({
				kind: "message",
				from: fromId,
				fromLabel,
				to: target,
				toLabel: this.host.codenameOf(target),
				messageKind: isUserDirect ? "user" : "assign",
				taskId,
				summary: text,
			});

		// The member is busy (non-write task): fall back to independent queueing. `queueTask`'s side effects all happen after enqueue, so when it throws synchronously
		// the queue tail has not been touched, and a failure only rolls back this registration — never `taskQueues.delete(target)` taking the existing tail with it.
		const queueFallback = () => {
			let queued: Promise<void>;
			try {
				queued = this.queueTask(taskId, pendingTask, reportPath);
			} catch (error) {
				this.rollbackInsert(taskId, pendingTask, taskFilePath, true);
				throw error;
			}
			void queued.catch(() => {});
			announce();
		};

		const talkResult: TalkResult = {
			taskId,
			target,
			...(normTitle ? { title: normTitle } : {}),
			...(resolvedLineage.parentTaskId ? { parentTaskId: resolvedLineage.parentTaskId } : {}),
			rootTaskId: resolvedLineage.rootTaskId,
			...(opts.reviewOf ? { reviewOf: opts.reviewOf } : {}),
			...(opts.reviewOfVersion !== undefined ? { reviewOfVersion: opts.reviewOfVersion } : {}),
			...(opts.followUpOf ? { followUpOf: opts.followUpOf } : {}),
			...(normalizeFindingRef(opts.findingRef) ? { findingRef: normalizeFindingRef(opts.findingRef) } : {}),
			...(normalizedDeps ? { dependsOn: normalizedDeps } : {}),
			...(waitingDependency ? { waitingDependency: true } : {}),
			...(unmetDependencies?.length ? { unmetDependencies } : {}),
			reply: "",
			reportPath,
			...(warnings.length ? { warnings } : {}),
			...(parallelNotes.length ? { parallelNotes } : {}),
		};

		if (waitingDependency) {
			this.host.emitViz({
				kind: "message",
				from: fromId,
				fromLabel,
				to: target,
				toLabel: this.host.codenameOf(target),
				messageKind: "assign",
				taskId,
				summary: `Queued waiting on dependencies (${formatDependencySummary(unmetDependencies ?? normalizedDeps ?? [])}): ${normTitle ?? extractTaskGoal(text)}`,
			});
			this.host.onChange();
			return talkResult;
		}

		if (!concurrentNonWrite) {
			// The registration already completed synchronously above (failures throw there); the turn itself runs in the background and the whole ticket is not awaited.
			announce();
			void this.host.syncMemberContext(target, true).catch(() => {});
			return talkResult;
		}

		// Before the trigger message reaches the member's current turn, it must never be added to concurrentTasks,
		// so that a previous task finishing during `syncMemberContext` cannot settle this task early with the previous task's reply.
		try {
			await this.host.syncMemberContext(target, true);
		} catch (error) {
			// Context push failure = this dispatch was not delivered; the ledger/pending/tasks.json/body must all be rolled back together.
			this.rollbackInsert(taskId, pendingTask, taskFilePath, assignedWritten);
			throw error;
		}
		if (!this.host.pending.has(taskId) || pendingTask.cancellation.signal.aborted) {
			return talkResult;
		}
		if (this.host.assignedTasks.get(taskId)?.reportedDone) {
			this.host.pending.delete(taskId);
			if (this.host.options.sessionId) {
				this.mutateAssignedTasks((tasks, markDirty) => {
					const row = tasks.get(taskId);
					if (row?.run) {
						clearTaskRun(row);
						markDirty();
					}
				});
			}
			return talkResult;
		}
		if (!this.host.taskQueues.has(target)) {
			queueFallback();
		} else {
			const triggerText = messageFrom(opts.sender ?? fromLabel, `New task ${taskId} (details in the latest [TASKS] state block below)`);
			const targetMember = this.host.team.members[target];
			const triggerStreaming: "steer" | "followUp" = targetMember && isSuperiorOf(this.host.team, fromId, targetMember)
				? "steer"
				: "followUp";
			let inserted = false;
			try {
				await this.host.pool.insert(target, triggerText, undefined, triggerStreaming);
				inserted = true;
			} catch {
				inserted = false;
			}
			if (!this.host.pending.has(taskId) || pendingTask.cancellation.signal.aborted) {
				return talkResult;
			}
			if (this.host.assignedTasks.get(taskId)?.reportedDone) {
				this.host.pending.delete(taskId);
				if (this.host.options.sessionId) {
					this.mutateAssignedTasks((tasks, markDirty) => {
						const row = tasks.get(taskId);
						if (row?.run) {
							clearTaskRun(row);
							markDirty();
						}
					});
				}
				return talkResult;
			}
			if (inserted && this.host.taskQueues.has(target)) {
				this.host.concurrentTasks.add(taskId);
				const targetMember = this.host.team.members[target];
				const model = targetMember ? resolveMemberModelConfig(targetMember, this.host.config, this.host.defaultModel, this.host.team).model : undefined;
				this.host.usageTracker.activateConcurrent(
					taskId,
					{
						member: target,
						generation: pendingTask.generation,
						role: targetMember?.role ?? "worker",
						department: targetMember?.department ?? "",
						...(model ? { model } : {}),
						worktree: false,
						startedAt: Date.now(),
					},
					this.host.usageOf(target),
				);
				announce();
			} else {
				queueFallback();
			}
		}
		this.host.onChange();
		return talkResult;
	}

	/** Refuse dispatching an independent reviewer to a live unfrozen isolated task worktree before the author calls `deliver`. */
	private assertNoUnfrozenWorktreeReview(taskText: string, parentTaskId?: string): void {
		if (!taskText) return;
		this.reloadAssignedTasks();
		const cleanParent = parentTaskId?.trim();
		for (const wt of this.host.worktreeList()) {
			if (isDepartmentWorktree(wt) || isScratchWorktree(wt)) continue;
			if (cleanParent && wt.taskId === cleanParent) continue;
			const rec = this.host.assignedTasks.get(wt.taskId);
			if (!rec || rec.state === "pending_review" || rec.reportedDone === true) continue;
			const referencesLiveWorktree =
				(wt.path && taskText.includes(wt.path)) ||
				(wt.branch && taskText.includes(wt.branch)) ||
				taskText.includes(`worktrees/${wt.taskId}`);
			if (referencesLiveWorktree) {
				throw new Error(
					`Refused: task ${wt.taskId} (${rec.target}) is still ${rec.state} and has not called deliver yet — wait for deliver to freeze its worktree before dispatching an independent reviewer.`,
				);
			}
		}
	}

	private isOverlapMemberVisible(actor: string, target: string): boolean {
		if (target === actor) return true;
		if (actor === "boss") {
			return !checkBossDirectCommandGate(this.host.team, target, "create_task");
		}
		return authorize(this.host.team, { from: actor, action: "talk", target }).ok;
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
		if (options.readOnly === true || target === "boss" || !this.host.isWriteTask(target)) {
			return { warnings: [], parallelNotes: [] };
		}
		const incoming = normalizeWriteScopeList(incomingWriteScope);
		if (incoming.length === 0) return { warnings: [], parallelNotes: [] };
		const tasks = options.tasks ?? this.host.assignedTasks;
		const activeScopes: ActiveWriteScope[] = [];
		const seenTaskIds = new Set<string>();
		for (const rec of tasks.values()) {
			seenTaskIds.add(rec.taskId);
			if (rec.taskId === options.excludeTaskId) continue;
			// A task explicitly serialized behind `rec` via `merged` cannot run concurrently with `rec`.
			if (hasMergedDependencyOn(options.dependsOn, rec.taskId)) continue;
			if (options.excludeTaskId && rec.waitingDependency && hasMergedDependencyOn(rec.dependsOn, options.excludeTaskId)) continue;
			if (rec.target === "boss" || rec.readOnly === true || !this.host.isWriteTask(rec.target)) continue;
			const member = this.host.team.members[rec.target];
			const department = member?.department || rec.assignerDepartment || undefined;
			if (rec.state === "active" || rec.state === "queued") {
				const declared = normalizeWriteScopeList(
					rec.brief?.writeScope ?? rec.run?.writeScope ?? this.host.pending.get(rec.taskId)?.writeScope,
				);
				if (declared.length === 0) continue;
				activeScopes.push({
					taskId: rec.taskId,
					target: rec.target,
					codename: this.host.codenameOf(rec.target),
					...(department ? { department } : {}),
					state: rec.state,
					writeScope: declared,
				});
			} else if (rec.state === "pending_review") {
				const wt = this.host.worktreeOf(rec.taskId);
				if (!wt || isDepartmentWorktree(wt)) continue;
				const declared = normalizeWriteScopeList(rec.brief?.writeScope);
				const touched = rec.deliverableTouchedFiles ?? [];
				if (declared.length === 0 && touched.length === 0) continue;
				activeScopes.push({
					taskId: rec.taskId,
					target: rec.target,
					codename: this.host.codenameOf(rec.target),
					...(department ? { department } : {}),
					state: "pending_review",
					unmergedWorktree: true,
					writeScope: declared,
					...(touched.length > 0 ? { touchedFiles: touched } : {}),
				});
			}
		}
		for (const [taskId, task] of this.host.pending.entries()) {
			if (seenTaskIds.has(taskId) || taskId === options.excludeTaskId) continue;
			if (task.target === "boss" || task.readOnly === true || !this.host.isWriteTask(task.target)) continue;
			const declared = normalizeWriteScopeList(task.writeScope);
			if (declared.length === 0) continue;
			const department = this.host.team.members[task.target]?.department || task.assignerDepartment || undefined;
			activeScopes.push({
				taskId,
				target: task.target,
				codename: this.host.codenameOf(task.target),
				...(department ? { department } : {}),
				state: "active",
				writeScope: declared,
			});
		}
		const warnings: string[] = [];
		const parallelNotes: string[] = [];
		for (const overlap of findWriteScopeOverlaps(incoming, activeScopes, target, { excludeTaskId: options.excludeTaskId })) {
			const ownerLabel = this.isOverlapMemberVisible(actor, overlap.target)
				? `${overlap.codename}(${overlap.target})`
				: overlap.department
					? `dept "${overlap.department}"`
					: "another branch";
			const stateLabel = overlap.unmergedWorktree ? "pending_review, unmerged worktree" : overlap.state;
			const extraHits = overlap.hits.length > 6 ? ` (+${overlap.hits.length - 6} more)` : "";
			if (overlap.severity === "disjoint_symbols") {
				const hitSummary = overlap.hits
					.slice(0, 6)
					.map((h) => {
						const pathPart = h.incomingPattern === h.otherPath ? h.otherPath : `${h.incomingPattern} <-> ${h.otherPath}`;
						const otherSyms = h.otherSymbols?.length ? `other [${h.otherSymbols.join(", ")}]` : "";
						const inSyms = h.incomingSymbols?.length ? `incoming [${h.incomingSymbols.join(", ")}]` : "";
						const symDetail = [otherSyms, inSyms].filter(Boolean).join(" vs ");
						return symDetail ? `${pathPart} (${symDetail})` : pathPart;
					})
					.join(", ");
				parallelNotes.push(`${overlap.taskId} (${ownerLabel} · ${stateLabel}) -> ${hitSummary}${extraHits}`);
				continue;
			}
			const orderedHits = [...overlap.hits].sort((a, b) =>
				a.relation === b.relation ? 0 : a.relation === "conflict" ? -1 : 1,
			);
			const hitSummary = orderedHits
				.slice(0, 6)
				.map((h) => {
					const pathPart = h.incomingPattern === h.otherPath ? h.otherPath : `${h.incomingPattern} <-> ${h.otherPath}`;
					if (h.relation === "disjoint_symbols") {
						return `${pathPart} (disjoint symbols: [${h.otherSymbols?.join(", ") ?? ""}] vs [${h.incomingSymbols?.join(", ") ?? ""}])`;
					}
					if (h.sharedSymbols?.length) {
						return `${pathPart} [symbol: ${h.sharedSymbols.join(", ")}]`;
					}
					if (h.otherSymbols?.length || h.incomingSymbols?.length) {
						const side = h.otherSymbols?.length
							? `other [${h.otherSymbols.join(", ")}]`
							: `incoming [${h.incomingSymbols!.join(", ")}]`;
						return `${pathPart} (${side} vs whole file)`;
					}
					return pathPart;
				})
				.join(", ");
			warnings.push(`${overlap.taskId} (${ownerLabel} · ${stateLabel}) -> ${hitSummary}${extraHits}`);
		}
		return { warnings, parallelNotes };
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
		const member = assigner ? this.host.team.members[assigner] : undefined;
		const cleanFiles = files?.map((f) => f.trim()).filter(Boolean);
		const cleanWriteScope = normalizeWriteScopeList(writeScope);
		return {
			target,
			text,
			assigner,
			assignerGeneration: member?.generation,
			assignerDepartment: member?.department,
			...(isolate ? { isolate: true } : {}),
			...(readOnly ? { readOnly: true } : {}),
			...(cleanFiles?.length ? { files: cleanFiles } : {}),
			...(cleanWriteScope.length > 0 ? { writeScope: cleanWriteScope } : {}),
			sender: sender ?? (member?.codename || assigner || "boss"),
			generation: this.host.team.members[target]?.generation ?? 1,
			acceptedAt: Date.now(),
			cancellation: new AbortController(),
		};
	}

	resumeTasks(interrupted?: readonly ReloadTask[]): number {
		// When the ledger is corrupted the entire crash recovery must degrade to "skip + warn": since 724249e a bad read throws
		// TaskLedgerCorruptError, and if it escapes into the reload/resume main chain it also breaks the boss buffer replay that follows.
		// The fail-closed rule is unchanged: the ledger stays untouched, and the unreadable state keeps being reported by get_task/the status block.
		try {
			return this.resumeTasksInner(interrupted);
		} catch (error) {
			this.host.onWarning(`Task ledger unreadable; interrupted-task recovery is paused for this round with the scene preserved: ${(error as Error).message}`);
			return 0;
		}
	}

	private resumeTasksInner(interrupted?: readonly ReloadTask[]): number {
		// Crash recovery: rows that only wrote `worktreeClaim` but no `run` have no session snapshot to re-deliver,
		// yet the claim would occupy the worktree forever until prune/merge/drop. So the recovery entry releases orphaned claims safely first,
		// and tasks still in memory inside the handoff must be kept, clearing only claim-only rows that really have no owner.
		this.releaseOrphanedWorktreeClaims(interrupted);
		// The report was published before the ledger but the process was killed before clearing the run: a report newer than this round's start counts as settled,
		// so the leftover run is cleared and pending_review advanced, otherwise the worktree credential stays held after completion.
		this.reconcilePublishedRuns(interrupted);
		const { sessionId } = this.host.options;
		if (interrupted ? !interrupted.length : !sessionId || !readTasks(this.host.paths).some((t) => t.sessionId === sessionId)) {
			return 0;
		}
		this.host.assertOpen("boss");
		if (sessionId) this.host.releaseTaskSession ??= lockTaskSession(this.host.paths, sessionId);
		this.host.reload();
		const ids = interrupted && new Set(interrupted.map(({ taskId }) => taskId));
		const pending = (sessionId ? readTasks(this.host.paths).filter((task) => task.sessionId === sessionId) : interrupted ?? [])
			.filter((task) => !this.host.pending.has(task.taskId) && (!ids || ids.has(task.taskId)) && !isTaskReportSettled(this.host.paths, task));
		const invalid = new Set(pending.filter((task) => !this.host.isCurrentTask(task)).map((task) => task.taskId));
		if (sessionId && invalid.size) {
			this.mutateAssignedTasks((tasks, markDirty) => {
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
			if (!this.host.isSerialTask(task.target)) {
				const key = `${task.target}\0${task.generation}`;
				if (!backfillTargets.has(key)) backfillTargets.set(key, { target: task.target, generation: task.generation });
			}
			const alreadyReportedAtResume = this.host.assignedTasks.get(taskId)?.reportedDone === true;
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
				this.host.assignedTasks.get(taskId)?.reportPath ??
				reportFile(
					this.host.paths,
					taskId,
					task.target,
					task.generation,
					this.host.team.members[task.target]?.sessionFile,
				);
			if (this.resumeOne(taskId, resumingPending, resumeReportPath)) resumed += 1;
		}
		for (const { target, generation } of backfillTargets.values()) {
			this.ensureActiveUsageBuckets(target, generation, this.host.usageOf(target));
		}
		return resumed;
	}

	/**
	 * On instance shutdown (not pause) release `worktreeClaim` entries claimed by this instance that have no `run`,
	 * so a leftover fake-alive claim from a same-process `/new` or team switch does not lock the isolated worktree long-term.
	 */
	releaseOwnWorktreeClaims(): void {
		if (!existsSync(this.host.paths.tasks)) return;
		const selfId = this.host.instanceId;
		const isOwn = (rec: { run?: unknown; worktreeClaim?: WorktreeClaim }): boolean =>
			rec.worktreeClaim?.ownerInstanceId === selfId && !rec.run;
		let hasOwn = false;
		try {
			hasOwn = [...readTaskLedger(this.host.paths).values()].some(isOwn);
		} catch {
			return;
		}
		if (!hasOwn) return;
		try {
			this.mutateAssignedTasks((tasks, markDirty) => {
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

	/**
	 * Release orphaned `worktreeClaim` entries that have no `run` and whose claimant is already gone; tasks still in handoff/pending,
	 * and tasks whose claimant (`ownerPid`/`ownerInstanceId`) is still alive, must be kept.
	 */
	private releaseOrphanedWorktreeClaims(interrupted?: readonly ReloadTask[]): void {
		const keep = new Set<string>((interrupted ?? []).map((task) => task.taskId));
		for (const taskId of this.host.pending.keys()) keep.add(taskId);
		const selfId = this.host.instanceId;
		const orphaned = (rec: { taskId: string; run?: unknown; worktreeClaim?: WorktreeClaim }): boolean =>
			Boolean(rec.worktreeClaim) && !rec.run && !keep.has(rec.taskId) && !claimOwnerAlive(rec.worktreeClaim, selfId);
		// Scan without a lock first: with no candidates nothing is written, so the recovery entry does not raise a spurious write-failure warning.
		// On an unreadable ledger only this step is skipped (the ledger is read further below and the top-level resumeTasks reports the warning uniformly).
		let hasCandidate = false;
		try {
			hasCandidate = [...readTaskLedger(this.host.paths).values()].some(orphaned);
		} catch (error) {
			this.host.onWarning(`Task ledger unreadable; skipping orphaned worktree claim cleanup: ${(error as Error).message}`);
			return;
		}
		if (!hasCandidate) return;
		try {
			this.mutateAssignedTasks((tasks, markDirty) => {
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
			this.host.onWarning(`Cleanup of orphaned worktree claims failed; the scene is preserved for the next recovery: ${(error as Error).message}`);
		}
	}

	/** Crash window where the report was published but the ledger still holds an old run: advance pending_review and clear the run when "this session already reported + the report is newer than this round's start". */
	private reconcilePublishedRuns(interrupted?: readonly ReloadTask[]): void {
		const keep = new Set<string>((interrupted ?? []).map((task) => task.taskId));
		for (const taskId of this.host.pending.keys()) keep.add(taskId);
		const isReconcilable = (rec: AssignedTaskRecord): boolean => {
			const run = rec.run;
			if (!run || keep.has(rec.taskId)) return false;
			// Only `settleDeliveredReport` (after `report(done)`) has the crash window of "publish the report first, then write the ledger to clear the run";
			// a normal wrap-up writes the ledger first and publishes the report in afterWrite, so an unfinished in-flight turn must never be advanced to pending_review early.
			if (rec.reportedDone !== true) return false;
			// Under concurrent foregrounds only this session's own run is settled, so an active foreground's task that is still wrapping up is not taken over.
			if (this.host.options.sessionId && run.sessionId && run.sessionId !== this.host.options.sessionId) return false;
			const startedAt = run.started?.at;
			if (startedAt === undefined) return false;
			const snap = reportSnapshot(
				rec.reportPath ??
					reportFile(
						this.host.paths,
						rec.taskId,
						rec.target,
						rec.generation,
						this.host.team.members[rec.target]?.sessionFile,
					),
			);
			return snap !== undefined && snap.mtimeMs > startedAt;
		};
		// Scan the candidate reports first in the same way: with no matching row, no lock is taken and no ledger is written.
		let hasPublished = false;
		try {
			hasPublished = [...readTaskLedger(this.host.paths).values()].some(isReconcilable);
		} catch (error) {
			this.host.onWarning(`Task ledger unreadable; skipping published-report reconciliation: ${(error as Error).message}`);
			return;
		}
		if (!hasPublished) return;
		try {
			this.mutateAssignedTasks((tasks, markDirty) => {
				let changed = false;
				for (const rec of tasks.values()) {
					if (!isReconcilable(rec)) continue;
					const run = rec.run!;
					if (run.reworkPrompt || run.reworkWorktree || run.priorReportKey) {
						const recReportPath =
							rec.reportPath ??
							reportFile(
								this.host.paths,
								rec.taskId,
								rec.target,
								rec.generation,
								this.host.team.members[rec.target]?.sessionFile,
							);
						if (!isTaskReportSettled(this.host.paths, {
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
					rec.state = "pending_review";
					clearTaskRun(rec);
					markDirty();
					changed = true;
				}
				return changed;
			});
		} catch (error) {
			this.host.onWarning(`Reconciling published reports failed; the scene is preserved for the next recovery: ${(error as Error).message}`);
		}
	}

	/** Restore an interrupted ticket: returns whether a turn was really enqueued (a disk-write failure or a withdrawal both count as unrestored). */
	private resumeOne(taskId: string, pending: QueuedTask, reportPath: string): number {
		try {
			// The snapshot is already on disk (it is what woke us up), so here only re-validate and placehold.
			this.registerTask(taskId, pending, { resume: true });
		} catch (error) {
			this.unresumedTaskIds.add(taskId);
			this.host.onWarning(`Restore task ${taskId} failed; the task snapshot is preserved for a retry: ${(error as Error).message}`);
			return 0;
		}
		try {
			// A session-scoped replay must not rebuild a row that another front-end settled after the filter collected it: the ticket is skipped
			// (the snapshot stays untouched, so a later genuine recovery can still pick it up), and rework/talk re-enqueues keep their existing contract.
			void this.queueTask(taskId, pending, reportPath, this.host.options.sessionId ? { requireExistingRow: true } : undefined).catch(() => {});
		} catch (error) {
			// No ledger write means no start: drop this registration's in-memory placeholder and leave the snapshot as it is for the next recovery.
			this.releaseQueueSlot(taskId, pending);
			this.unresumedTaskIds.add(taskId);
			this.host.onWarning(error instanceof RowVanished
				? `Restore task ${taskId} skipped: ${error.message}; its snapshot is left as is`
				: `Restore task ${taskId} failed; the task snapshot is preserved for a retry: ${(error as Error).message}`);
			return 0;
		}
		this.unresumedTaskIds.delete(taskId);
		return 1;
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
	private registerTask(
		taskId: string,
		pending: QueuedTask,
		options?: { resume?: boolean },
	): void {
		const { sessionId } = this.host.options;
		// The recovery path (`resume`) skips the rewrite and the validation: the snapshot is already on disk, and what the duplicate/paused checks would block is this ticket itself.
		if (!options?.resume) {
			const verify = (tasks: readonly StoredTask[]) => {
				if (tasks.some((task) => task.taskId === taskId)) throw new Error(`Task ${taskId} already exists`);
				if (this.host.hasPausedTask(pending.target, tasks)) throw new Error(`${pending.target} still has a paused task; go back to the original Pi session and say "continue".`);
			};
			if (sessionId) {
				this.host.releaseTaskSession ??= lockTaskSession(this.host.paths, sessionId);
				this.mutateAssignedTasks((ledger, markDirty) => {
					const activeRuns: StoredTask[] = [];
					for (const rec of ledger.values()) {
						if (!rec.run?.sessionId) continue;
						const st: StoredTask = {
							taskId: rec.taskId,
							target: rec.target,
							text: rec.text,
							assigner: rec.assigner === "boss" ? undefined : rec.assigner,
							assignerDepartment: rec.assignerDepartment,
							assignerGeneration: rec.assignerGeneration,
							isolate: rec.run.isolate,
							files: rec.run.files,
							sessionId: rec.run.sessionId,
							sender: rec.run.sender,
							generation: rec.run.generation ?? rec.generation ?? 1,
							acceptedAt: rec.run.acceptedAt,
							started: rec.run.started,
							reworkPrompt: rec.run.reworkPrompt,
							reworkWorktree: rec.run.reworkWorktree,
							priorReportKey: rec.run.priorReportKey,
						};
						const stReportPath =
							rec.reportPath ??
							reportFile(
								this.host.paths,
								rec.taskId,
								rec.target,
								rec.generation,
								this.host.team.members[rec.target]?.sessionFile,
							);
						if (!isTaskReportSettled(this.host.paths, { ...st, reportPath: stReportPath })) activeRuns.push(st);
					}
					verify(activeRuns);
					const assigner = pending.assigner ?? "boss";
					const assignerMember = pending.assigner ? this.host.team.members[pending.assigner] : undefined;
					const assignerLabel = pending.sender === "user" && !pending.assigner
						? "you"
						: assigner === "boss"
							? "boss"
							: this.host.codenameOf(assigner);
					const existing = ledger.get(taskId);
					if (existing) {
						existing.generation = pending.generation;
						existing.run = toRunSnapshot(pending, sessionId);
					} else {
						ledger.set(taskId, {
							taskId,
							target: pending.target,
							assigner,
							assignerLabel,
							...(assignerMember?.department !== undefined ? { assignerDepartment: assignerMember.department } : {}),
							...(assignerMember?.generation !== undefined ? { assignerGeneration: assignerMember.generation } : {}),
							text: pending.text,
							state: "active",
							reportPath: reportFile(
								this.host.paths,
								taskId,
								pending.target,
								pending.generation,
								this.host.team.members[pending.target]?.sessionFile,
							),
							createdAt: Date.now(),
							generation: pending.generation,
							run: toRunSnapshot(pending, sessionId),
						});
					}
					markDirty();
				}, { strict: true });
			} else {
				verify(readTasks(this.host.paths));
			}
		}
		this.host.pending.set(taskId, pending);
	}

	private rollbackRegistration(taskId: string, pending: QueuedTask, taskFilePath: string | undefined, options?: { resume?: boolean }): void {
		this.releaseQueueSlot(taskId, pending);
		if (this.host.options.sessionId && !options?.resume) {
			try {
				this.mutateAssignedTasks((tasks, markDirty) => {
					const rec = tasks.get(taskId);
					if (!rec) return;
					if (rec.reportedDone || rec.state === "pending_review") {
						if (rec.run) {
							clearTaskRun(rec);
							markDirty();
						}
					} else {
						tasks.delete(taskId);
						markDirty();
					}
				}, { strict: true });
			} catch {
				// The registration already failed, so a cleanup failure must not mask the original error.
			}
		}
		if (taskFilePath) {
			try {
				rmSync(taskFilePath, { force: true });
			} catch {
				// Same as above: a body-cleanup failure does not mask the original error.
			}
		}
	}

	/**
	 * Drop this item's in-memory placeholder (pending / concurrentTasks), only its own copy, never the member's queue.
	 *
	 * `cancellation` is a **field owned by the pending-to-enqueue object** (one per `newPendingTask`), and abort only affects the instance passed in;
	 * a pending rebuilt later for the same taskId is another instance with another signal and is not hit by mistake. The pending/concurrent delete
	 * still checks identity against `=== pending`: a registration for the same id rebuilt elsewhere must not be swept away by this wrap-up.
	 */
	private releaseQueueSlot(taskId: string, pending: QueuedTask): void {
		if (this.host.pending.get(taskId) === pending) {
			this.host.pending.delete(taskId);
			this.host.concurrentTasks.delete(taskId);
		}
		pending.cancellation.abort();
	}

	/**
	 * Rollback when a whole dispatch fails: pending / the tasks.json snapshot / the oversized-body file / the ledger row.
	 *
	 * The ledger row is deleted only when it is **still exactly this registration** (`active`/`queued` and not `reportedDone`): a record the member already
	 * legitimately submitted, or that another path advanced to `pending_review`, must not be erased because of one failed wrap-up.
	 * The queue and `concurrentTasks` are not touched at all — every failure point sits before `queueTask` really enqueues, and dropping the queue tail here would
	 * take the member's existing tail with it.
	 */
	private rollbackInsert(
		taskId: string,
		pending: QueuedTask,
		taskFilePath: string | undefined,
		assignedWritten: boolean,
	): void {
		this.releaseQueueSlot(taskId, pending);
		if (taskFilePath) {
			try {
				rmSync(taskFilePath, { force: true });
			} catch {
				// A body-cleanup failure does not mask the original error.
			}
		}
		if (!assignedWritten) return;
		const removeRow = (tasks: Map<string, AssignedTaskRecord>, markDirty: () => void) => {
			const rec = tasks.get(taskId);
			if (!rec || rec.reportedDone || rec.state === "pending_review") return;
			tasks.delete(taskId);
			markDirty();
		};
		try {
			// The rollback must be strict too: if that ledger row really was written to disk it must really be deleted, otherwise after a restart there is a
			// zombie row "rejected, yet still in the ledger".
			this.mutateAssignedTasks(removeRow, { strict: true });
		} catch {
			// Even the rollback write failed: fall back to non-strict, at least align this process's memory, and do not mask the original error.
			this.mutateAssignedTasks(removeRow);
		}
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

	private buildDependencyHistoryMap(): Map<string, DependencyUpstreamHistoryView & { assigner: string; department: string }> {
		const map = new Map<string, DependencyUpstreamHistoryView & { assigner: string; department: string }>();
		try {
			for (const h of readTaskHistoryAll(this.host.paths)) {
				map.set(h.taskId, {
					taskId: h.taskId,
					outcome: h.outcome,
					assigner: h.assigner,
					department: h.department,
					...(h.worktreeBranch ? { worktreeBranch: h.worktreeBranch } : {}),
					...(h.mergedAt !== undefined ? { mergedAt: h.mergedAt } : {}),
					...(h.droppedUnmergedAt !== undefined ? { droppedUnmergedAt: h.droppedUnmergedAt } : {}),
				});
			}
		} catch {
			// Best-effort history read.
		}
		return map;
	}

	/** Stamp `mergedAt` on an open or archived task and immediately re-evaluate downstream `merged` dependents. */
	recordTaskWorktreeMerged(taskId: string, at = Date.now()): void {
		const cleanId = taskId.trim();
		if (!cleanId) return;
		let stampedOpen = false;
		try {
			this.mutateAssignedTasks((tasks, markDirty) => {
				const rec = tasks.get(cleanId);
				if (!rec) return;
				rec.mergedAt = Math.floor(at);
				delete rec.droppedUnmergedAt;
				bumpTaskStateRevision(rec);
				stampedOpen = true;
				markDirty();
			});
		} catch {
			// Best-effort stamp.
		}
		if (!stampedOpen) {
			try {
				patchTaskHistoryWorktreeStatus(this.host.paths, cleanId, { mergedAt: at });
			} catch {
				// Best-effort history patch.
			}
		}
		this.reconcileDependentTasks(cleanId);
	}

	/** Stamp `droppedUnmergedAt` on an unmerged task and immediately block any downstream waiting on `merged`. */
	recordTaskWorktreeDroppedUnmerged(taskId: string, at = Date.now()): void {
		const cleanId = taskId.trim();
		if (!cleanId) return;
		let stampedOpen = false;
		try {
			this.mutateAssignedTasks((tasks, markDirty) => {
				const rec = tasks.get(cleanId);
				if (!rec) return;
				if (rec.mergedAt === undefined) {
					rec.droppedUnmergedAt = Math.floor(at);
					bumpTaskStateRevision(rec);
					markDirty();
				}
				stampedOpen = true;
			});
		} catch {
			// Best-effort stamp.
		}
		if (!stampedOpen) {
			try {
				patchTaskHistoryWorktreeStatus(this.host.paths, cleanId, { droppedUnmergedAt: at });
			} catch {
				// Best-effort history patch.
			}
		}
		this.reconcileDependentTasks(cleanId);
	}

	/**
	 * Re-evaluate every open task currently waiting on `dependsOn`.
	 * - Satisfied tasks atomically drop `waitingDependency` and launch via `queueTask` (cutting fresh worktrees off the current HEAD).
	 * - Blocked tasks persist `dependencyBlock` and notify their assigner once so `[READY]` `BLOCKED` surfaces them immediately.
	 * - Previously blocked tasks whose upstream recovered (e.g. via `rework_task`) return cleanly to waiting.
	 */
	reconcileDependentTasks(_triggerTaskId?: string): {
		activated: Array<{ taskId: string; target: string; codename: string }>;
		blocked: Array<{ taskId: string; assigner: string; reason: string }>;
	} {
		const activated: Array<{ taskId: string; target: string; codename: string }> = [];
		const blocked: Array<{ taskId: string; assigner: string; reason: string }> = [];
		if (this.host.closing || this.host.stopped || this.host.isPaused) {
			return { activated, blocked };
		}
		this.host.reload();
		this.reloadAssignedTasks();
		if (this.host.taskStore.readFault !== undefined) {
			return { activated, blocked };
		}
		const hasWaiting = [...this.host.assignedTasks.values()].some((r) => r.waitingDependency === true);
		if (!hasWaiting) return { activated, blocked };

		const historyById = this.buildDependencyHistoryMap();
		const ctxBase = (): DependencyEvaluationContext => ({
			openTasks: this.host.assignedTasks,
			historyById,
			hasLiveWorktree: (id) => Boolean(this.host.worktreeOf(id)),
			now: Date.now(),
		});

		const pendingNotices: Array<{ taskId: string; assigner: string; assignerDepartment?: string; assignerGeneration?: number; target: string; reason: string }> = [];
		const { sessionId } = this.host.options;

		for (let pass = 0; pass < 32; pass += 1) {
			let progressed = false;
			const waitingRows = [...this.host.assignedTasks.values()]
				.filter((r) => r.waitingDependency === true)
				.sort((a, b) => a.createdAt - b.createdAt);
			if (waitingRows.length === 0) break;

			for (const row of waitingRows) {
				const evalRes = evaluateTaskDependencies(row.dependsOn, ctxBase());
				if (evalRes.status === "satisfied") {
					const targetMember = this.host.team.members[row.target];
					if (!targetMember || this.host.stoppingMembers.has(row.target)) {
						const reason = `target member ${row.target} is no longer active`;
						const prevReason = row.dependencyBlock?.reason;
						if (prevReason !== reason) {
							try {
								this.mutateAssignedTasks((tasks, markDirty) => {
									const live = tasks.get(row.taskId);
									if (!live || !live.waitingDependency) return;
									live.dependencyBlock = {
										upstreamTaskId: row.dependsOn?.[0]?.taskId ?? row.taskId,
										condition: row.dependsOn?.[0]?.condition ?? "accepted",
										reason,
										at: Date.now(),
									};
									bumpTaskStateRevision(live);
									markDirty();
								});
							} catch {
								// Best-effort block mark.
							}
							blocked.push({ taskId: row.taskId, assigner: row.assigner, reason });
							pendingNotices.push({
								taskId: row.taskId,
								assigner: row.assigner,
								assignerDepartment: row.assignerDepartment,
								assignerGeneration: row.assignerGeneration,
								target: row.target,
								reason,
							});
							progressed = true;
						}
						continue;
					}
					const spec = row.dispatchSpec;
					const assignerForPending = row.assigner === "boss" || row.assigner === "user" ? undefined : row.assigner;
					const pendingTask = this.newPendingTask(
						row.target,
						row.text,
						assignerForPending,
						spec?.sender ?? row.assignerLabel,
						spec?.isolate,
						spec?.files ?? row.brief?.files,
						spec?.readOnly ?? row.readOnly,
						spec?.writeScope ?? row.brief?.writeScope,
					);
					const nextState: TaskLifecycleState =
						this.host.isSerialTask(row.target) && this.host.taskQueues.has(row.target) ? "queued" : "active";
					let claimed = false;
					try {
						this.mutateAssignedTasks((tasks, markDirty) => {
							const live = tasks.get(row.taskId);
							if (!live || !live.waitingDependency) return;
							delete live.waitingDependency;
							delete live.dependencyBlock;
							delete live.dispatchSpec;
							live.state = nextState;
							live.generation = pendingTask.generation;
							if (sessionId) live.run = toRunSnapshot(pendingTask, sessionId);
							bumpTaskStateRevision(live);
							claimed = true;
							markDirty();
						}, { strict: true });
					} catch {
						claimed = false;
					}
					if (!claimed) continue;
					try {
						this.host.pending.set(row.taskId, pendingTask);
						const running = this.queueTask(row.taskId, pendingTask, row.reportPath);
						void running.catch(() => {});
						this.host.clearAutoReleasePending(row.target);
						const codename = this.host.codenameOf(row.target);
						activated.push({ taskId: row.taskId, target: row.target, codename });
						this.host.emitViz({
							kind: "message",
							from: row.assigner,
							fromLabel: row.assignerLabel,
							to: row.target,
							toLabel: codename,
							messageKind: "assign",
							taskId: row.taskId,
							summary: `Auto-activated after dependencies satisfied: ${row.title ?? extractTaskGoal(row.text)}`,
						});
						void this.host.syncMemberContext(row.target, true).catch(() => {});
						progressed = true;
					} catch (error) {
						this.host.onWarning(`Failed to auto-activate dependent task ${row.taskId}: ${(error as Error).message}`);
					}
					continue;
				}
				if (evalRes.status === "blocked") {
					const prevReason = row.dependencyBlock?.reason;
					if (prevReason !== evalRes.block.reason) {
						try {
							this.mutateAssignedTasks((tasks, markDirty) => {
								const live = tasks.get(row.taskId);
								if (!live || !live.waitingDependency) return;
								live.dependencyBlock = evalRes.block;
								bumpTaskStateRevision(live);
								markDirty();
							});
						} catch {
							// Best-effort block persist.
						}
						blocked.push({ taskId: row.taskId, assigner: row.assigner, reason: evalRes.block.reason });
						pendingNotices.push({
							taskId: row.taskId,
							assigner: row.assigner,
							assignerDepartment: row.assignerDepartment,
							assignerGeneration: row.assignerGeneration,
							target: row.target,
							reason: evalRes.block.reason,
						});
						progressed = true;
					}
					continue;
				}
				// `waiting`: clear stale `dependencyBlock` if the upstream recovered (e.g. failed upstream reworked back to active)
				if (row.dependencyBlock) {
					try {
						this.mutateAssignedTasks((tasks, markDirty) => {
							const live = tasks.get(row.taskId);
							if (!live || !live.waitingDependency || !live.dependencyBlock) return;
							delete live.dependencyBlock;
							bumpTaskStateRevision(live);
							markDirty();
						});
						progressed = true;
					} catch {
						// Best-effort clear.
					}
				}
			}

			if (!progressed) break;
		}

		for (const notice of pendingNotices) {
			const text = `[steward] Dependent task ${notice.taskId} (${this.host.codenameOf(notice.target)}) is blocked: ${notice.reason}. Rework the upstream task or cancel ${notice.taskId} with finish_task({ taskId: "${notice.taskId}", outcome: "cancelled" }).`;
			if (notice.assigner === "boss" || notice.assigner === "user") {
				this.host.announceToBoss(text, false, {
					taskId: notice.taskId,
					eventType: "blocker",
					guard: { category: "system", taskId: notice.taskId, emittedAt: Date.now() },
				});
			} else {
				this.host.deliverReceipt(notice.assigner, text, {
					taskId: notice.taskId,
					from: "steward",
					department: notice.assignerDepartment,
					generation: notice.assignerGeneration,
					urgent: false,
					eventType: "blocker",
					guard: { category: "system", taskId: notice.taskId, emittedAt: Date.now() },
				});
			}
		}

		if (activated.length > 0 || blocked.length > 0) {
			this.host.armTailAlertWake();
			this.host.onChange();
		}
		return { activated, blocked };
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

/** Clean up the half-written tmp of a persisted report (called when rename fails or another in-process publish fails); a deletion failure does not affect finish/delivery semantics. */
function cleanupReportTmp(reportPath: string): void {
	try {
		unlinkSync(`${reportPath}.${process.pid}.tmp`);
	} catch {
		// The tmp does not exist or was already cleaned up: nothing to do.
	}
}
