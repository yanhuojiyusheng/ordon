import { existsSync } from "node:fs";
import { relative } from "node:path";
import { reportFile } from "../../project/paths.js";
import { resolveMemberModelConfig } from "../../rack/model-spec.js";
import {
	parseContextModeStrict,
	validateReworkText,
	validateTalkText,
	type ContextMode,
} from "../../rack/rack-protocol.js";
import { authorize, isSuperiorOf, locate, verifyActorGeneration } from "../../team/authz.js";
import { actingSuperiorOfDepartment } from "../../team/department.js";
import type { Team } from "../../team/types.js";
import type { WriteScopeEntry } from "../brief.js";
import {
	profileStorageOf,
	recordManagerDepartmentOutcome,
	recordReviewerFindingAdopted,
} from "../member-profile.js";
import type {
	AssignedTaskRecord,
	QueuedTask,
	ReworkTaskResult,
	RuntimeHost,
	SendTalkResult,
} from "../runtime-types.js";
import { readReportDigest } from "../suspend.js";
import { clearTaskRun, lockTaskSession, readTasks, reportStatKey } from "../task-journal.js";
import { clearPendingWorktreeMergeMarker } from "../task-history.js";
import type { TaskPlanSnapshot } from "../task-plan.js";
import {
	bumpTaskStateRevision,
	readTaskLedger,
	toRunSnapshot,
	type TaskLedgerUnpersistedReason,
	type TaskStoreMutation,
} from "../task-store.js";
import type { UsageSnapshot } from "../task-usage.js";
import type { WorktreeRecord } from "../worktree.js";
import {
	activeLinkedReviewsForSubject,
	activeReviewRefusalMessage,
	type MutateAssignedTasksFn,
	type PendingWithDir,
} from "./shared.js";

/** Whether the body explicitly mentions a given id/branch name (so t1 does not wrongly match t10). */
function mentionsIdentifier(text: string, id: string): boolean {
	if (!id) return false;
	const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`).test(text);
}

/** Plan activated by one rework: either merge the body into an already existing unstarted pending, or create a new resumable rework pending. */
export type ReworkPlan = {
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

type ReworkDelivery = "schedule" | "join" | "defer";

/** Summary of "not delivered" items within one rework delivery: reason wording + the taskIds involved. */
type DeliveryMisses = { reasons: string[]; ids: Set<string>; ledger: Map<string, AssignedTaskRecord> };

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
 */
function appendReworkPrompt(existing: string | undefined, message: string): string {
	if (!existing) return message;
	return existing.includes(message) ? existing : `${existing}\n\n${message}`;
}

/**
 * Apply a rework round's `contextMode` to the in-memory pending round and the ledger row (including its `run` snapshot).
 * An omitted mode clears any mode left from an earlier round, so a new round never resurrects an old reset.
 * Returns whether anything actually changed, so callers can persist only when needed.
 */
function applyReworkContextMode(
	pending: { contextMode?: ContextMode } | undefined,
	rec: AssignedTaskRecord | undefined,
	mode: ContextMode | undefined,
): boolean {
	let changed = false;
	if (pending) {
		if (mode) {
			if (pending.contextMode !== mode) {
				pending.contextMode = mode;
				changed = true;
			}
		} else if (pending.contextMode !== undefined) {
			delete pending.contextMode;
			changed = true;
		}
	}
	if (rec) {
		if (mode) {
			if (rec.contextMode !== mode) {
				rec.contextMode = mode;
				changed = true;
			}
			if (rec.run && rec.run.contextMode !== mode) {
				rec.run.contextMode = mode;
				changed = true;
			}
		} else {
			if (rec.contextMode !== undefined) {
				delete rec.contextMode;
				changed = true;
			}
			if (rec.run?.contextMode !== undefined) {
				delete rec.run.contextMode;
				changed = true;
			}
		}
	}
	return changed;
}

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

type AcceptedReworkPersist =
	| { status: "registered" }
	| { status: "unchanged" }
	| { status: "conflict"; registered: string }
	| { status: "stale" }
	| { status: "rejected"; reason: string }
	| { status: "unpersisted"; reason: TaskLedgerUnpersistedReason };

type PlanRoundSnapshot = { epoch: number | undefined; revision: number; fingerprint: string };
type PlanEpochCarrier = { planEpoch?: number };

function planEpochOf(rec: AssignedTaskRecord | undefined): number | undefined {
	return rec ? (rec as AssignedTaskRecord & PlanEpochCarrier).planEpoch : undefined;
}

function planFingerprintOf(plan: TaskPlanSnapshot): string {
	return `${plan.note ?? ""}\u0000${plan.steps.map((step) => `${step.status}:${step.title}`).join("\u0000")}`;
}

function planRoundSnapshotOf(rec: AssignedTaskRecord | undefined): PlanRoundSnapshot | undefined {
	if (!rec?.plan) return undefined;
	return { epoch: planEpochOf(rec), revision: rec.plan.revision, fingerprint: planFingerprintOf(rec.plan) };
}

function isSnapshotPlanRound(plan: TaskPlanSnapshot, epoch: number | undefined, snapshot: PlanRoundSnapshot): boolean {
	return epoch === snapshot.epoch && plan.revision === snapshot.revision && planFingerprintOf(plan) === snapshot.fingerprint;
}

type ReworkPlanEpochCarrier = { reworkPlanEpoch?: number };

function reworkPlanEpochOf(rec: AssignedTaskRecord | undefined): number | undefined {
	return rec ? (rec as AssignedTaskRecord & ReworkPlanEpochCarrier).reworkPlanEpoch : undefined;
}

function markReworkPlanRegistration(rec: AssignedTaskRecord, keptExistingPlan = false): void {
	const carrier = rec as AssignedTaskRecord & ReworkPlanEpochCarrier;
	carrier.reworkPlanEpoch = keptExistingPlan ? -1 : (planEpochOf(rec) ?? 0);
}

export function isPlanStaleFromReworkRegistration(rec: AssignedTaskRecord): boolean {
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

type PreviousPlanClear =
	| { status: "cleared" }
	| { status: "absent" }
	| { status: "kept-newer-round" }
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

type ReworkRoundIdentity = string;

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

export interface ReworkHooks {
	reloadAssignedTasks(force?: boolean): void;
	mutateAssignedTasks: MutateAssignedTasksFn;
	assignedTasksOf(name: string): AssignedTaskRecord[];
	newPendingTask(
		target: string,
		text: string,
		assigner?: string,
		sender?: string,
		isolate?: boolean,
		files?: string[],
		readOnly?: boolean,
		writeScope?: WriteScopeEntry[],
	): QueuedTask;
	queueTask(
		taskId: string,
		pending: QueuedTask,
		reportPath: string,
		options?: { requireExistingRow?: boolean },
	): Promise<void>;
	ensureActiveUsageBuckets(memberName: string, generation: number, current: UsageSnapshot): void;
	reconcileDependentTasks(triggerTaskId?: string): void;
}

export async function sendTalkForHost(
	host: RuntimeHost,
	hooks: Pick<ReworkHooks, "reloadAssignedTasks" | "mutateAssignedTasks" | "assignedTasksOf">,
	from: string,
	targetRaw: string,
	text: string,
	taskIdRaw?: string,
	signal?: AbortSignal,
): Promise<SendTalkResult> {
	if (signal?.aborted) return { ok: false, status: "blocked", message: "talk was cancelled." };
	host.reload();
	const checkedText = validateTalkText(text);
	if (!checkedText.ok) return { ok: false, status: "blocked", message: checkedText.message };
	const cleanText = checkedText.text;
	const explicitTaskId = taskIdRaw?.trim() || undefined;
	const verdict = authorize(host.team, { from, action: "talk", target: targetRaw });
	if (!verdict.ok) return { ok: false, status: "blocked", message: verdict.reason ?? "talk refused" };

	const fromLabel = from === "boss" ? "boss" : host.codenameOf(from);
	if (targetRaw.trim() === "boss") {
		host.emitViz({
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
		host.noteAwaitingReply(from, "boss");
		host.announceToBoss(`[talk from ${fromLabel}]${taskTag}\n${cleanText}`, false, {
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

	const target = locate(host.team, targetRaw);
	if (!target) return { ok: false, status: "error", message: `Member not found: "${targetRaw}"` };
	host.assertOpen(target.name);
	if (host.isPaused) {
		return { ok: false, status: "blocked", message: "The team is paused; call resume (or /steward resume) before messaging members." };
	}

	hooks.reloadAssignedTasks();
	if (explicitTaskId) {
		const recordById = host.assignedTasks.get(explicitTaskId);
		const taskRelatedToTalk =
			!recordById ||
			recordById.target === target.name ||
			recordById.target === from ||
			recordById.assigner === target.name;
		if (!taskRelatedToTalk) {
			return {
				ok: false,
				status: "blocked",
				message: `Task ${explicitTaskId} is owned by ${host.codenameOf(recordById.target)}(${recordById.target}), which is unrelated to this conversation, so the message was not sent; omit taskId for general communication.`,
			};
		}
	}

	const talkTaskHeader = explicitTaskId && !mentionsIdentifier(cleanText, explicitTaskId) ? ` (task ${explicitTaskId})` : "";
	const talkMessage = `[talk from ${fromLabel}]${talkTaskHeader}\n${cleanText}`;
	// The delivery style is decided on a fresh roster: the team snapshot from before the lock may already show another manager as incumbent.
	const superior = isSuperiorOf(host.reload(), from, target);
	const pendingReviewIds: string[] = [];
	if (superior) {
		if (explicitTaskId) {
			const linked = host.assignedTasks.get(explicitTaskId);
			if (linked && linked.target === target.name && linked.state === "pending_review") {
				pendingReviewIds.push(linked.taskId);
			}
		} else {
			const targetTasks = hooks.assignedTasksOf(target.name);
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
		host.deliverSuperiorFollowUp(target.name, {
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
		host.markTalkDeliveryInFlight(target.name, true);
		try {
			await raceAbort(host.pool.insert(target.name, talkMessage, undefined, talkStreaming), signal);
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
			host.markTalkDeliveryInFlight(target.name, false);
		}
	}

	host.noteAwaitingReply(from, target.name);
	if (superior && !host.closing) {
		const clearTargets = explicitTaskId
			? [explicitTaskId]
			: hooks.assignedTasksOf(target.name)
					.filter((r) => (r.state === "active" || r.state === "queued") && r.lastBlockerText)
					.map((r) => r.taskId);
		if (clearTargets.length > 0) {
			hooks.mutateAssignedTasks(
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
	host.onChange();
	host.emitViz({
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

function backfillPriorReportKey(host: RuntimeHost, rec: AssignedTaskRecord): void {
	const key = reportStatKey(
		rec.reportPath ??
			reportFile(
				host.paths,
				rec.taskId,
				rec.target,
				rec.generation,
				host.team.members[rec.target]?.sessionFile,
			),
	);
	if (rec.run && !rec.run.priorReportKey) rec.run.priorReportKey = key;
}

function clearPreviousRoundPlan(
	hooks: Pick<ReworkHooks, "mutateAssignedTasks">,
	taskId: string,
	target: string,
	previous: PlanRoundSnapshot | undefined,
): PreviousPlanClear {
	const mutation = hooks.mutateAssignedTasks(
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

function canReworkRow(team: Team, from: string, rec: AssignedTaskRecord, explicit: boolean): boolean {
	if (rec.assigner === from || (from === "boss" && explicit)) return true;
	return Boolean(
		rec.assignerDepartment && actingSuperiorOfDepartment(team, rec.assignerDepartment) === from,
	);
}

function persistAcceptedReworkText(
	host: RuntimeHost,
	hooks: Pick<ReworkHooks, "mutateAssignedTasks">,
	taskId: string,
	target: string,
	previous: string | undefined,
	text: string,
	round: ReworkRoundIdentity,
	owner: string | undefined,
	from: string,
	actorGeneration?: number,
	previousPlan?: PlanRoundSnapshot,
	contextMode?: ContextMode,
): { persist: AcceptedReworkPersist; planClear: PreviousPlanClear } {
	let planClear: PreviousPlanClear = { status: "absent" };
	const mutation = hooks.mutateAssignedTasks<AcceptedReworkPersist>(
		(tasks, markDirty) => {
			const rec = tasks.get(taskId);
			if (!rec || rec.target !== target || rec.state !== "active") return { status: "stale" };
			if (owner !== undefined && reworkOwnerOf(rec) !== owner) return { status: "stale" };
			if (reworkRoundIdentityOf(rec) !== round) return { status: "stale" };
			const liveTeam = host.reload();
			const liveActor = verifyActorGeneration(liveTeam, from, actorGeneration);
			if (!liveActor.ok) return { status: "rejected", reason: liveActor.reason ?? "rework_task refused" };
			if (rec.target !== target || !canReworkRow(liveTeam, from, rec, true)) {
				return { status: "rejected", reason: `the ownership of task ${taskId} changed` };
			}
			if (rec.lastReworkText === text) {
				if (previous === text && rec.plan && previousPlan && isPlanStaleFromReworkRegistration(rec) && isSnapshotPlanRound(rec.plan, planEpochOf(rec), previousPlan)) {
					delete rec.plan;
					markDirty();
					planClear = { status: "cleared" };
				} else if (previous === text && rec.plan) {
					planClear = { status: "kept-newer-round" };
				}
				if (applyReworkContextMode(undefined, rec, contextMode)) markDirty();
				return { status: "unchanged" };
			}
			if (rec.lastReworkText !== previous) return { status: "conflict", registered: rec.lastReworkText ?? "" };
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
			applyReworkContextMode(undefined, rec, contextMode);
			delete rec.lastBlockerText;
			delete rec.lastBlockerAt;
			markDirty();
			return { status: "registered" };
		},
		{ retry: { attempts: 0, intervalMs: 0 } },
	);
	if (mutation.applied) return { persist: mutation.value, planClear };
	return {
		persist: { status: "unpersisted", reason: mutation.reason },
		planClear: planClear.status === "absent" ? planClear : { status: "unpersisted", reason: mutation.reason },
	};
}

export function startReworkForHost(
	hooks: Pick<ReworkHooks, "queueTask">,
	taskId: string,
	plan: ReworkPlan | undefined,
	reportPath: string,
): string | undefined {
	if (!plan) return undefined;
	if (plan.appendOnly) return undefined;
	try {
		void hooks.queueTask(taskId, plan.pending, reportPath, { requireExistingRow: true }).catch(() => {});
	} catch (error) {
		return `Failed to enqueue rework for task ${taskId}: ${error instanceof Error ? error.message : String(error)}; the message was not sent.`;
	}
	return undefined;
}

export function releaseAbandonedPendingForHost(
	host: RuntimeHost,
	hooks: Pick<ReworkHooks, "mutateAssignedTasks">,
	taskId: string,
	plan: ReworkPlan,
): void {
	if (plan.merge) return;
	if (host.pending.get(taskId) === plan.pending) {
		host.pending.delete(taskId);
		host.concurrentTasks.delete(taskId);
		plan.pending.cancellation.abort();
	}
	if (plan.wt && !host.options.sessionId && !host.pending.has(taskId)) {
		try {
			hooks.mutateAssignedTasks((tasks, markDirty) => {
				const rec = tasks.get(taskId);
				if (!rec || rec.run || rec.worktreeClaim?.ownerInstanceId !== host.instanceId) return;
				clearTaskRun(rec);
				markDirty();
			});
		} catch {
			// A failed release of a failed item does not affect the main path; recovery or shutdown later clears it by ownerInstanceId.
		}
	}
}

function reworkDeliveryGate(
	host: RuntimeHost,
	taskId: string,
	plan: ReworkPlan,
	state: { sent: boolean; owner?: boolean },
	ledger: Map<string, AssignedTaskRecord>,
): string | undefined {
	const pending = plan.pending as PendingWithDir;
	const suffix = state.sent ? "body was delivered but rework was not registered; follow the latest instructions." : "rework body was not sent.";
	if (pending.cancellation.signal.aborted) return `Task ${taskId} was cancelled; ${suffix}`;
	const registered = host.pending.get(taskId) as PendingWithDir | undefined;
	if (state.owner && registered !== undefined && registered !== pending) {
		return `Rework registration for task ${taskId} was taken over by another talk; ${suffix}`;
	}
	const rec = ledger.get(taskId);
	if (!rec) return `Task ${taskId} is already settled (no longer on the ledger); ${suffix}`;
	if (rec.target !== pending.target || rec.assigner !== (pending.assigner ?? "boss")) {
		return `Ownership of task ${taskId} changed (reassigned); ${suffix}`;
	}
	return undefined;
}

function dropDelivery(
	host: RuntimeHost,
	hooks: Pick<ReworkHooks, "mutateAssignedTasks">,
	item: { id: string; plan: ReworkPlan },
	reason: string,
	misses: DeliveryMisses,
): void {
	misses.reasons.push(reason);
	misses.ids.add(item.id);
	releaseAbandonedPendingForHost(host, hooks, item.id, item.plan);
}

function mayDeliver(
	host: RuntimeHost,
	hooks: Pick<ReworkHooks, "mutateAssignedTasks">,
	item: { id: string; plan: ReworkPlan },
	state: { sent: boolean; owner?: boolean },
	misses: DeliveryMisses,
): boolean {
	const reason = reworkDeliveryGate(host, item.id, item.plan, state, misses.ledger);
	if (!reason) return true;
	dropDelivery(host, hooks, item, reason, misses);
	return false;
}

function refreshReworkLedger(
	host: RuntimeHost,
	hooks: Pick<ReworkHooks, "reloadAssignedTasks">,
	misses: DeliveryMisses,
): boolean {
	try {
		misses.ledger = readTaskLedger(host.paths);
		hooks.reloadAssignedTasks();
		return true;
	} catch {
		return false;
	}
}

function isIsolatedRework(host: RuntimeHost, item: ReworkOutcome): boolean {
	const live = host.pending.get(item.id) as QueuedTask | undefined;
	return item.plan.pending.reworkWorktree !== undefined || live?.reworkWorktree !== undefined;
}

/**
 * Explicit ticket rework primitive:
 * performs the transactional ledger activation (R1–R6), the isolated worktree rebinding and the delivery scheduling for the given `taskId`;
 * fully decoupled from `sendTalk`, so pure conversation cannot accidentally trigger a re-run or guess intent from the body.
 */
export async function reworkTaskForHost(
	host: RuntimeHost,
	hooks: ReworkHooks,
	from: string,
	taskIdRaw: string,
	text: string,
	signal?: AbortSignal,
	actorGeneration?: number,
	options?: { automated?: boolean; contextMode?: ContextMode },
): Promise<ReworkTaskResult> {
	if (signal?.aborted) return { ok: false, status: "blocked", message: "rework_task was cancelled." };
	host.reload();
	const taskId = taskIdRaw.trim();
	if (!taskId) return { ok: false, status: "blocked", message: "rework_task requires a non-empty taskId." };
	const checkedText = validateReworkText(text);
	if (!checkedText.ok) return { ok: false, status: "blocked", message: checkedText.message };
	const cleanText = checkedText.text;
	const checkedContextMode = parseContextModeStrict(options?.contextMode);
	if (!checkedContextMode.ok) return { ok: false, status: "blocked", message: checkedContextMode.message };
	const requestedContextMode = checkedContextMode.mode;
	const wantsContextReset = requestedContextMode === "fresh" || requestedContextMode === "distilled";

	if (host.isPaused) {
		return { ok: false, status: "blocked", message: "The team is paused; call resume (or /steward resume) before sending work back for rework." };
	}

	const actorVerdict = verifyActorGeneration(host.team, from, actorGeneration);
	if (!actorVerdict.ok) return { ok: false, status: "blocked", message: actorVerdict.reason ?? "rework_task refused" };

	hooks.reloadAssignedTasks();
	const initialRec = host.assignedTasks.get(taskId);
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

	const verdict = authorize(host.team, {
		from,
		action: "rework_task",
		assigner: initialRec.assigner,
		assignerDepartment: initialRec.assignerDepartment,
	});
	if (!verdict.ok) return { ok: false, status: "blocked", message: verdict.reason ?? "rework_task refused" };

	const target = host.team.members[initialRec.target];
	if (!target) {
		return { ok: false, status: "error", message: `Task ${taskId} is owned by "${initialRec.target}", who is no longer on the roster; rework is not possible.` };
	}
	host.assertOpen(target.name);

	if (initialRec.state !== "pending_review" && initialRec.state !== "active") {
		return {
			ok: false,
			status: "blocked",
			message: `Task ${taskId} is in state ${initialRec.state} and has not started; use update_task to change the requirements.`,
		};
	}
	const reviewLabelOf = (t: string): string => (t === "boss" ? "boss" : host.codenameOf(t));
	if (initialRec.state === "pending_review") {
		const activeReviews = activeLinkedReviewsForSubject(host.assignedTasks, taskId);
		if (activeReviews.length > 0) {
			return {
				ok: false,
				status: "blocked",
				message: activeReviewRefusalMessage("rework", taskId, activeReviews, reviewLabelOf),
			};
		}
	}

	const wtRecord = host.worktreeOf(taskId);
	const wt = wtRecord && existsSync(wtRecord.path) ? wtRecord : undefined;

	let isFailedOrphan = false;
	if (initialRec.state === "active" && !host.pending.has(taskId)) {
		try {
			const journalIds = new Set(readTasks(host.paths).map((task) => task.taskId));
			if (!journalIds.has(taskId)) {
				const digest = existsSync(initialRec.reportPath) ? readReportDigest(initialRec.reportPath) : {};
				if (digest.status === "failed") isFailedOrphan = true;
			}
		} catch {
			// When the ledger/report cannot be read it is never judged an orphan: better to retry later than to re-queue work that may still be running.
		}
	}

	const fromLabel = from === "boss" ? "boss" : host.codenameOf(from);
	const taskHeader = mentionsIdentifier(cleanText, taskId) ? "" : ` (task ${taskId})`;
	const prevDeliverableNote = initialRec.deliverablePath
		? `\nPrevious deliverable: v${initialRec.deliverableVersion ?? 1} (${relative(host.paths.projectRoot, initialRec.deliverablePath)})`
		: "";
	const storedReworkText = `${cleanText}${prevDeliverableNote}`;
	const reworkMessage = `[rework from ${fromLabel}]${taskHeader}\n${storedReworkText}`;
	const reworkInsertMessage = initialRec.plan && !sameTextDuplicateKeepsPlan(initialRec, storedReworkText)
		? `${reworkMessage}\n(Previous plan was reset; if you need a checklist for rework, create it with plan({ steps: [...] }) before calling plan({ advance: true }).)`
		: reworkMessage;
	const sessionId = host.options.sessionId;
	const memberDirNow = host.pool.memberDir(target.name);

	const makePlan = (rec: AssignedTaskRecord): ReworkPlan => {
		const existingPending = host.pending.get(rec.taskId);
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
		const reworkPending = hooks.newPendingTask(
			target.name,
			rec.text,
			rec.assigner === "boss" ? undefined : rec.assigner,
			fromLabel,
			Boolean(wt),
			undefined,
			rec.readOnly === true,
			rec.brief?.writeScope,
		);
		if (rec.assignerDepartment) reworkPending.assignerDepartment = rec.assignerDepartment;
		reworkPending.reworkPrompt = reworkMessage;
		if (requestedContextMode) reworkPending.contextMode = requestedContextMode;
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
	const livePendingBeforeLock = host.pending.get(taskId) as PendingWithDir | undefined;
	if (wantsContextReset && initialRec.state === "active" && !isFailedOrphan) {
		if (!livePendingBeforeLock || livePendingBeforeLock.started !== undefined) {
			return {
				ok: false,
				status: "blocked",
				message: `Cannot apply contextMode="${requestedContextMode}" while task ${taskId} is actively running; wait for the current turn to deliver or pause before resetting context.`,
			};
		}
	}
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
	const sessionLockedHere = Boolean(sessionId && needsLedgerWrite && !host.releaseTaskSession);
	if (sessionId && needsLedgerWrite) {
		host.releaseTaskSession ??= lockTaskSession(host.paths, sessionId);
	}

	let persistedReworkText = false;
	let clearedLandedMergeMarker = false;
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
			generation: rv.reviewerGeneration ?? host.team.members[rv.reviewer]?.generation ?? 1,
			reviewTaskId: rv.reviewTaskId,
		};
	};
	const writeMutation = () =>
		hooks.mutateAssignedTasks((tasks, markDirty): ReworkOutcome => {
			persistedReworkText = false;
			adoptedReviewVerdict = undefined;
			const rec = tasks.get(taskId);
			if (!rec) {
				return { id: taskId, kind: "R6", plan, delivery: "defer", why: "missing" };
			}
			const liveTeam = host.reload();
			const liveActor = verifyActorGeneration(liveTeam, from, actorGeneration);
			if (!liveActor.ok) {
				return { id: taskId, kind: "R6", plan, delivery: "defer", why: "stale-actor", detail: liveActor.reason };
			}
			if (rec.target !== target.name) {
				return { id: taskId, kind: "R6", plan, delivery: "defer", why: "target-gone" };
			}
			if (!canReworkRow(liveTeam, from, rec, true)) {
				return { id: taskId, kind: "R6", plan, delivery: "defer", why: "mismatch" };
			}
			if (rec.state === "pending_review") {
				const activeReviews = activeLinkedReviewsForSubject(tasks, taskId);
				if (activeReviews.length > 0) {
					return {
						id: taskId,
						kind: "R6",
						plan,
						delivery: "defer",
						why: "review-active",
						detail: activeReviewRefusalMessage("rework", taskId, activeReviews, reviewLabelOf),
					};
				}
			}
			const pending = host.pending.get(taskId) as PendingWithDir | undefined;
			const started = pending?.started !== undefined;
			const dirReady = pending?.dirReady === true;
			const isolatedQueue = plan.wt !== undefined || pending?.reworkWorktree !== undefined;
			const queuedBehind = isolatedQueue && !started && host.taskQueues.has(target.name);
			const activeOrphan = rec.state === "active" && isFailedOrphan && !pending;
			const memberDirInLock = host.pool.memberDir(target.name);
			const delivery = decideDelivery({
				...(pending ? { pending } : {}),
				hasTaskPromise: host.taskPromises.has(taskId),
				hasConcurrent: host.concurrentTasks.has(taskId),
				...(plan.wt ? { wtPath: plan.wt.path } : {}),
				...(memberDirInLock ? { memberDir: memberDirInLock } : {}),
				dirReady,
			});
			// Every R6 refusal after the claim update is a streaming-context-reset refusal: decide them before writing
			// `worktreeClaim`, otherwise trackLedgerMap still persists the premature claim change on a refused rework.
			if (
				wantsContextReset &&
				((inStartupWindow(pending) && rec.state === "active") ||
					(rec.state === "pending_review" && Boolean(pending) && started))
			) {
				return { id: taskId, kind: "R6", plan, delivery: "defer", why: "streaming-context-reset" };
			}
			if (sessionId) delete rec.worktreeClaim;
			else if (plan.wt && !rec.run) {
				rec.worktreeClaim = {
					path: plan.wt.path,
					createdAt: plan.wt.createdAt,
					ownerPid: process.pid,
					ownerInstanceId: host.instanceId,
				};
			}
			if (inStartupWindow(pending) && rec.state === "active") {
				plan.pending = pending as PendingWithDir;
				plan.merge = true;
				plan.appendOnly = true;
				plan.prompt = appendReworkPrompt(pending?.reworkPrompt, reworkMessage);
				applyReworkContextMode(pending, rec, requestedContextMode);
				if (rec.run) rec.run.reworkPrompt = plan.prompt;
				registerReworkText(rec, storedReworkText, true);
				delete rec.lastBlockerText;
				delete rec.lastBlockerAt;
				bumpTaskStateRevision(rec);
				persistedReworkText = true;
				backfillPriorReportKey(host, rec);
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
				delete rec.deliverableDecision;
				captureAdoptedVerdict(rec);
				delete rec.reviewVerdict;
				delete rec.acceptanceState;
				if (!options?.automated) delete rec.autoRework;
				delete rec.deliveredAt;
				delete rec.mergedAt;
				delete rec.droppedUnmergedAt;
				delete rec.mergeCleanupIncomplete;
				clearedLandedMergeMarker = true;
				delete rec.reviewStartedAt;
				delete rec.reviewFinishedAt;
				delete rec.lastBlockerText;
				delete rec.lastBlockerAt;
				rec.roundStartedAt = reworkNow;
				rec.lastProgressAt = reworkNow;
				if (pending && started && dirReady) {
					rec.state = "active";
					rec.reportedDone = false;
					rec.metricStatus = undefined;
					applyReworkContextMode(undefined, rec, requestedContextMode);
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
					applyReworkContextMode(undefined, rec, requestedContextMode);
					if (rec.run) rec.run.reworkPrompt = plan.prompt;
					backfillPriorReportKey(host, rec);
					markDirty();
					return { id: taskId, kind: "R4", plan, delivery: "defer" };
				}
				if (pending && rec.run) {
					plan.pending = pending;
					plan.merge = true;
					applyReworkContextMode(pending, rec, requestedContextMode);
					rec.state = queuedBehind ? "queued" : "active";
					rec.reportedDone = false;
					rec.metricStatus = undefined;
					registerReworkText(rec, storedReworkText, false);
					rec.reworkCount = nextReworkCount;
					bumpTaskStateRevision(rec);
					rec.run.reworkPrompt = plan.prompt;
					if (!rec.run.reworkWorktree && pending.reworkWorktree) rec.run.reworkWorktree = pending.reworkWorktree;
					backfillPriorReportKey(host, rec);
					markDirty();
					return { id: taskId, kind: "R2", plan, delivery };
				}
				if (pending) {
					plan.pending = pending;
					plan.merge = true;
					applyReworkContextMode(pending, rec, requestedContextMode);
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
				applyReworkContextMode(undefined, rec, requestedContextMode);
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
				delete rec.deliverableDecision;
				captureAdoptedVerdict(rec);
				delete rec.reviewVerdict;
				delete rec.acceptanceState;
				if (!options?.automated) delete rec.autoRework;
				delete rec.deliveredAt;
				delete rec.mergedAt;
				delete rec.droppedUnmergedAt;
				delete rec.mergeCleanupIncomplete;
				clearedLandedMergeMarker = true;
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
				applyReworkContextMode(undefined, rec, requestedContextMode);
				if (sessionId) rec.run = toRunSnapshot(plan.pending, sessionId);
				markDirty();
				return { id: taskId, kind: "R1", plan, delivery: "schedule" };
			}
			if (rec.state === "active" && plan.wt && memberDirInLock !== plan.wt.path) {
				if (queuedBehind) {
					rec.state = "queued";
					markDirty();
				}
				const live = host.pending.get(taskId) as PendingWithDir | undefined;
				if (live) {
					plan.pending = live;
					if (live.started === undefined) plan.merge = true;
				}
				if (!live?.started) applyReworkContextMode(plan.pending, undefined, requestedContextMode);
				registerReworkText(rec, storedReworkText, true);
				delete rec.lastBlockerText;
				delete rec.lastBlockerAt;
				markDirty();
				if (!live?.started && sessionId) {
					rec.generation = plan.pending.generation;
					rec.run = toRunSnapshot({ ...plan.pending, reworkPrompt: plan.prompt }, sessionId);
					backfillPriorReportKey(host, rec);
				}
				if (!live?.started) applyReworkContextMode(undefined, rec, requestedContextMode);
				return { id: taskId, kind: "R4", plan, delivery };
			}
			if (rec.state === "active" && plan.wt && memberDirInLock === plan.wt.path) {
				const live = host.pending.get(taskId) as PendingWithDir | undefined;
				if (live && live.started === undefined) {
					plan.pending = live;
					plan.merge = true;
					applyReworkContextMode(live, rec, requestedContextMode);
					if (rec.run) {
						rec.run.reworkPrompt = plan.prompt;
						backfillPriorReportKey(host, rec);
					}
					registerReworkText(rec, storedReworkText, true);
					delete rec.lastBlockerText;
					delete rec.lastBlockerAt;
					persistedReworkText = true;
					markDirty();
				}
				return { id: taskId, kind: "R5", plan, delivery };
			}
			{
				const live = host.pending.get(taskId) as PendingWithDir | undefined;
				if (!live || live.started === undefined) {
					plan.pending = live ?? plan.pending;
					if (applyReworkContextMode(plan.pending, rec, requestedContextMode)) markDirty();
				}
			}
			return { id: taskId, kind: "R5", plan, delivery };
		});

	let mutation: TaskStoreMutation<ReworkOutcome> | undefined;
	if (needsLedgerWrite) {
		if (plan.wt) {
			const guarded = host.withReusedWorktree(taskId, plan.wt, writeMutation);
			if (!guarded.ok) {
				if (sessionLockedHere) {
					host.releaseTaskSession?.();
					host.releaseTaskSession = undefined;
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
	if (mutation?.applied && clearedLandedMergeMarker) {
		try {
			clearPendingWorktreeMergeMarker(host.paths, taskId);
		} catch {
			// A stale marker after a reopened round is harmless; the ledger deletion of mergedAt is authoritative.
		}
	}
	host.cancelAcceptanceForTask(taskId);
	if (adoptedReviewVerdict && !host.closing) {
		try {
			recordReviewerFindingAdopted(profileStorageOf(host.paths), adoptedReviewVerdict);
		} catch {
			// Best-effort profile update must not block rework.
		}
	}
	if (from !== "boss" && !host.closing) {
		const reworkMgr = host.team.members[from];
		if (reworkMgr && reworkMgr.role === "manager" && reworkMgr.name !== target.name) {
			try {
				recordManagerDepartmentOutcome(profileStorageOf(host.paths), {
					manager: reworkMgr.name,
					generation: reworkMgr.generation ?? 1,
					kind: "rework",
					taskId,
				});
			} catch {
				// Best-effort profile update must not block rework.
			}
		}
	}

	let authoritative: Map<string, AssignedTaskRecord>;
	try {
		authoritative = readTaskLedger(host.paths);
		hooks.reloadAssignedTasks();
	} catch (error) {
		return {
			ok: false,
			message: `Rework body for task ${taskId} was not sent: ledger read failed (${(error as Error).message}).`,
		};
	}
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
					hasTaskPromise: host.taskPromises.has(taskId),
					hasConcurrent: host.concurrentTasks.has(taskId),
					...(plan.wt ? { wtPath: plan.wt.path } : {}),
					...(memberDirNow ? { memberDir: memberDirNow } : {}),
					dirReady: livePendingBeforeLock?.dirReady === true,
				}),
			};

	if (!needsLedgerWrite) {
		const liveTeam = host.reload();
		const liveActor = verifyActorGeneration(liveTeam, from, actorGeneration);
		if (!liveActor.ok) {
			return { ok: false, status: "blocked", message: `${liveActor.reason ?? "rework_task refused"}; the rework body was not sent.` };
		}
		const liveRow = host.assignedTasks.get(taskId);
		if (!liveRow || liveRow.target !== target.name || !canReworkRow(liveTeam, from, liveRow, true)) {
			return {
				ok: false,
				status: "blocked",
				message: `Rework for task ${taskId} was not sent: its ownership changed (or the task is gone) between the entry check and delivery.`,
			};
		}
	}

	if (outcome.kind === "R6") {
		if (outcome.why === "streaming-context-reset") {
			return {
				ok: false,
				status: "blocked",
				message: `Cannot apply contextMode="${requestedContextMode}" while task ${taskId} is actively running; wait for the current turn to deliver or pause before resetting context.`,
			};
		}
		if (outcome.why === "review-active") {
			return {
				ok: false,
				status: "blocked",
				message:
					outcome.detail ??
					activeReviewRefusalMessage(
						"rework",
						taskId,
						activeLinkedReviewsForSubject(host.assignedTasks, taskId),
						reviewLabelOf,
					),
			};
		}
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
	const previousPlanRound = planRoundSnapshotOf(authoritative.get(taskId));
	if (mutation?.applied && outcome.plan.pending && !outcome.plan.pending.priorReportKey) {
		const persistedKey = authoritative.get(taskId)?.run?.priorReportKey;
		if (persistedKey) outcome.plan.pending.priorReportKey = persistedKey;
	}
	if (outcome.plan.merge) outcome.plan.pending.reworkPrompt = outcome.plan.prompt;
	if (outcome.plan.pending) {
		applyReworkContextMode(outcome.plan.pending, undefined, requestedContextMode);
	}
	if (outcome.delivery === "schedule") {
		if (!isIsolatedRework(host, outcome)) {
			host.pending.set(outcome.id, outcome.plan.pending);
		} else if (mayDeliver(host, hooks, outcome, { sent: false, owner: true }, misses)) {
			const failed = startReworkForHost(hooks, outcome.id, outcome.plan, outcome.plan.reportPath);
			if (failed) dropDelivery(host, hooks, outcome, failed, misses);
		}
	}

	if (outcome.kind !== "R5" && !outcome.plan.appendOnly) {
		await host.syncMemberContext(target.name, true);
	}

	const superior = isSuperiorOf(host.team, from, target);
	const talkStreaming: "steer" | "followUp" = superior ? "steer" : "followUp";
	let delivered = false;

	if (outcome.delivery === "schedule" && !isIsolatedRework(host, outcome)) {
		const ledgerReady = refreshReworkLedger(host, hooks, misses);
		if (!ledgerReady) {
			dropDelivery(host, hooks, outcome, `Rework for task ${outcome.id} was not sent: ledger read failed (cannot confirm the task is still valid).`, misses);
		} else if (!wantsContextReset && host.taskQueues.has(target.name) && !host.isSerialTask(target.name)) {
			if (mayDeliver(host, hooks, outcome, { sent: false, owner: true }, misses)) {
				host.pending.set(outcome.id, outcome.plan.pending);
				let inserted = false;
				try {
					await host.pool.insert(target.name, reworkInsertMessage, undefined, talkStreaming);
					inserted = true;
				} catch {
					inserted = false;
				}
				delivered = inserted;
				const refreshed = refreshReworkLedger(host, hooks, misses);
				if (!refreshed) {
					dropDelivery(
						host,
						hooks,
						outcome,
						`Rework for task ${outcome.id} was not registered: ledger read failed (${inserted ? "body was delivered" : "body was not sent"}).`,
						misses,
					);
				} else if (mayDeliver(host, hooks, outcome, { sent: inserted, owner: true }, misses)) {
					if (inserted && host.taskQueues.has(target.name)) {
						host.concurrentTasks.add(outcome.id);
						const model = resolveMemberModelConfig(target, host.config, host.defaultModel, host.team).model;
						const usageNow = host.usageOf(target.name);
						host.usageTracker.activateConcurrent(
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
						if (!host.isSerialTask(target.name)) {
							hooks.ensureActiveUsageBuckets(target.name, outcome.plan.pending.generation, usageNow);
						}
					} else {
						const failed = startReworkForHost(hooks, outcome.id, outcome.plan, outcome.plan.reportPath);
						if (failed) return { ok: false, status: "error", message: failed };
					}
				}
			}
		} else if (mayDeliver(host, hooks, outcome, { sent: false, owner: true }, misses)) {
			const failed = startReworkForHost(hooks, outcome.id, outcome.plan, outcome.plan.reportPath);
			if (failed) dropDelivery(host, hooks, outcome, failed, misses);
		}
	}

	if (outcome.delivery === "join" && !delivered) {
		const joinFresh = refreshReworkLedger(host, hooks, misses);
		if (!joinFresh) {
			dropDelivery(host, hooks, outcome, `Rework for task ${outcome.id} was not sent: ledger read failed (cannot confirm the task is still valid).`, misses);
		} else if (mayDeliver(host, hooks, outcome, { sent: false }, misses)) {
			let sent = false;
			try {
				const insertCall = host.pool.insert(target.name, reworkInsertMessage, undefined, talkStreaming);
				await (!mutation ? raceAbort(insertCall, signal) : insertCall);
				sent = true;
			} catch {
				if (!mutation && signal?.aborted) {
					return { ok: false, status: "blocked", message: "rework_task was cancelled." };
				}
				sent = false;
			}
			const refreshed = sent ? refreshReworkLedger(host, hooks, misses) : false;
			if (!sent) {
				dropDelivery(host, hooks, outcome, `Rework body for task ${outcome.id} could not be delivered (member session unavailable); the rework body was not sent.`, misses);
			} else if (!refreshed) {
				dropDelivery(host, hooks, outcome, `Rework for task ${outcome.id} was not registered: ledger read failed (body was delivered).`, misses);
			} else {
				mayDeliver(host, hooks, outcome, { sent: true }, misses);
				if ((outcome.kind === "R3" || outcome.kind === "R4") && !misses.ids.has(outcome.id)) {
					const model = resolveMemberModelConfig(target, host.config, host.defaultModel, host.team).model;
					const usageNow = host.usageOf(target.name);
					host.usageTracker.reopenTask(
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
					if (!host.isSerialTask(target.name)) {
						hooks.ensureActiveUsageBuckets(target.name, outcome.plan.pending.generation, usageNow);
					}
				}
			}
		}
	}

	host.noteAwaitingReply(from, target.name);
	host.onChange();

	if (misses.reasons.length > 0 && misses.ids.has(outcome.id)) {
		return { ok: false, status: "error", message: [...new Set(misses.reasons)].join("; ") };
	}

	let persistNote = "";
	let planNote = "";
	let persistRan = false;
	if (outcome.kind === "R5" && !outcome.plan.appendOnly && !(persistedReworkText && mutation?.applied)) {
		const backfill = persistAcceptedReworkText(
			host,
			hooks,
			taskId,
			target.name,
			persistBase?.lastReworkText,
			storedReworkText,
			persistRound,
			persistBase ? reworkOwnerOf(persistBase) : undefined,
			from,
			actorGeneration,
			previousPlanRound,
			requestedContextMode,
		);
		persistRan = true;
		persistNote = describeAcceptedReworkPersist(backfill.persist, outcome.delivery === "defer");
		planNote = describePreviousPlanClear(backfill.planClear);
	}

	if (!misses.ids.has(outcome.id) && !persistRan) {
		planNote = describePreviousPlanClear(clearPreviousRoundPlan(hooks, taskId, target.name, previousPlanRound));
	}
	host.refreshMemberPlanStatus(target.name);
	host.evictStaleNotificationsForTask(taskId);
	hooks.reconcileDependentTasks(taskId);
	const activeDependents = [...host.assignedTasks.values()].filter(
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
		host.onWarning(`Upstream ${taskId} reworked while downstream task(s) are already in flight: ${sample}${extra}`);
	}
	host.armTailAlertWake();
	host.emitViz({
		kind: "message",
		from,
		fromLabel,
		to: target.name,
		toLabel: target.codename,
		messageKind: "talk",
		taskId,
		summary: cleanText,
	});
	const finalRow = authoritative.get(taskId);
	const finalState = finalRow?.state;
	const stateNote = finalState === "queued" ? " (queued; it switches back to the worktree automatically once the member's current task finishes)" : "";
	const contextModeNote = requestedContextMode ? ` [contextMode: ${requestedContextMode}]` : "";
	const finalReworkCount = finalRow?.reworkCount ?? 0;
	const contextHint =
		!wantsContextReset && !options?.automated && finalReworkCount >= 2
			? `\n[Context Hint] Task ${taskId} has now been reworked ${finalReworkCount} times. If the current approach is stuck, consider rework_task({ taskId: "${taskId}", contextMode: "fresh", text: "..." }).`
			: "";
	return {
		ok: true,
		taskId,
		target: target.name,
		codename: target.codename,
		...(finalState ? { state: finalState } : {}),
		message: `Sent task ${taskId} back to ${target.codename}(${target.name}) for rework${contextModeNote}${stateNote}. ${persistNote}${planNote}${dependentWarn}${contextHint}`,
	};
}
