import { existsSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { taskBodyFile } from "../../project/paths.js";
import { authorize, isSuperiorOf, verifyActorGeneration } from "../../team/authz.js";
import { writeTextAtomic } from "../../team/team.js";
import {
	extractTaskGoal,
	hasWriteScopeEntries,
	mergeTaskBrief,
	normalizeTaskTitle,
	normalizeWriteScopeStrict,
	type TaskPatchInput,
	type WriteScopeEntry,
} from "../brief.js";
import { MEMBER_TASK_MAX_CHARS, type TaskLifecycleState } from "../inject.js";
import {
	hasVisibleText,
	type AssignedTaskRecord,
	type ReworkTaskResult,
	type RuntimeHost,
	type UpdatePlanResult,
	type UpdateTaskResult,
} from "../runtime-types.js";
import { normalizeDispatchSpecLenient, type TaskDependency, type TaskDispatchSpec } from "../task-deps.js";
import {
	advancePlanSteps,
	formatPlanReceipt,
	renderPlanTreeLines,
	stampPlanEpoch,
	validatePlanAction,
	type TaskPlanSnapshot,
} from "../task-plan.js";
import { bumpTaskStateRevision } from "../task-store.js";
import type { MutateAssignedTasksFn } from "./shared.js";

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

export interface UpdateTaskHooks {
	reloadAssignedTasks(force?: boolean): void;
	mutateAssignedTasks: MutateAssignedTasksFn;
	assignedTasksOf(name: string): AssignedTaskRecord[];
	collectWriteScopeOverlapWarnings(
		actor: string,
		target: string,
		writeScope: readonly WriteScopeEntry[] | undefined,
		options?: {
			excludeTaskId?: string;
			readOnly?: boolean;
			dependsOn?: readonly TaskDependency[];
			tasks?: ReadonlyMap<string, AssignedTaskRecord>;
		},
	): { warnings: string[]; parallelNotes: string[] };
	reworkTask(from: string, taskId: string, message: string): Promise<ReworkTaskResult>;
}

export async function updateTaskForHost(
	host: RuntimeHost,
	hooks: UpdateTaskHooks,
	actor: string,
	taskIdRaw: string,
	patch: TaskPatchInput,
	actorGeneration?: number,
): Promise<UpdateTaskResult> {
	if (host.closing) {
		// The closing period is "wrap up only, no new ledger entries": it must never go through TaskStore.mutate(closing)'s callback+afterWrite,
		// otherwise a long-to-short conversion deletes the body the old ledger still references, and a long-to-long conversion writes a mismatched body the ledger never committed while reporting success.
		return { ok: false, status: "blocked", message: "Team is shutting down; update_task was refused (no new ledger writes during shutdown)." };
	}
	host.reload();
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

	hooks.reloadAssignedTasks();
	const record = host.assignedTasks.get(cleanId);
	if (!record) {
		return { ok: false, status: "blocked", message: `No unsettled task ${cleanId} (it may be settled already or the id is wrong)` };
	}
	const verdict = authorize(host.team, {
		from: actor,
		action: "update_task",
		assigner: record.assigner,
		assignerDepartment: record.assignerDepartment,
	});
	if (!verdict.ok) {
		return { ok: false, status: "blocked", message: verdict.reason ?? "update_task refused" };
	}
	// Lock-free first line of defence against a same-name rehire; the authoritative check runs against the roster read inside the ledger lock below.
	const actorVerdict = verifyActorGeneration(host.team, actor, actorGeneration);
	if (!actorVerdict.ok) {
		return { ok: false, status: "blocked", message: actorVerdict.reason ?? "update_task refused" };
	}
	if (record.target !== "boss" && host.isPaused) {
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
			host.onWarning(`Updating the task body failed, and rolling back the old body also failed: ${(error as Error).message}`);
		}
	};
	try {
		hooks.mutateAssignedTasks((tasks, markDirty) => {
			const rec = tasks.get(cleanId);
			if (!rec) throw new Error(`Task ${cleanId} no longer exists`);
			// Re-authorize against the live roster and the live row inside the same lock (first line of defence is the lock-free check above,
			// this is the authoritative one): the assigner/role the snapshot authorized may already belong to a different manager.
			const liveTeam = host.reload();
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
					? hooks.collectWriteScopeOverlapWarnings(actor, rec.target, nextWriteScope, {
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
			if (rec.waitingDependency || rec.waitingPool) {
				const nextSpec: TaskDispatchSpec = { ...(rec.dispatchSpec ?? {}) };
				if (patch.files !== undefined) {
					if (nextFiles.length > 0) nextSpec.files = nextFiles;
					else delete nextSpec.files;
				}
				if (patch.writeScope !== undefined) {
					if (nextWriteScope.length > 0) nextSpec.writeScope = nextWriteScope;
					else delete nextSpec.writeScope;
				}
				const normalizedSpec = normalizeDispatchSpecLenient(nextSpec);
				if (normalizedSpec) rec.dispatchSpec = normalizedSpec;
				else delete rec.dispatchSpec;
			}
			const taskFilePath = taskBodyFile(host.paths, cleanId);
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
						host.onWarning(`Task body was shortened, but cleaning up the old body failed: ${(error as Error).message}`);
					}
				}
			},
		});
	} catch (error) {
		if (refusedMessage) return { ok: false, status: "blocked", message: refusedMessage };
		return { ok: false, status: "error", message: `Failed to update the task: ${(error as Error).message}` };
	}

	const pendingJob = host.pending.get(cleanId);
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

	const actorLabel = actor === "boss" ? "boss" : host.codenameOf(actor);
	if (record.target === "boss") {
		host.planState.task = extractTaskGoal(nextText);
		host.emitViz({
			kind: "message",
			from: actor,
			fromLabel: actorLabel,
			to: "boss",
			toLabel: "boss",
			messageKind: "assign",
			taskId: cleanId,
			summary: `Update root task: ${extractTaskGoal(nextText)}`,
		});
		host.onChange();
		return {
			ok: true,
			taskId: cleanId,
			target: "boss",
			codename: "boss",
			message: `Root task ${cleanId} updated (contract saved to the task ledger; [TASKS] refreshes next turn).`,
		};
	}

	const codename = host.codenameOf(record.target);
	const liveUpdated = host.assignedTasks.get(cleanId);
	if (liveUpdated?.waitingDependency) {
		const warnNote = warnings.length ? `\n[Potential write overlap]\n${warnings.map((w) => `- ${w}`).join("\n")}` : "";
		host.onChange();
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
			await host.pool.setMemberWriteScope?.(record.target, nextWriteScope.length > 0 ? nextWriteScope : undefined).catch(() => {});
		}
		// The rework body/state may already be persisted while reworkTask is still stuck on an unacknowledged sync/wake-up; the boundary only observes briefly,
		// a timeout or exception must not be taken as "the whole update failed", and must not trigger another rework either.
		const observation = await observeRework(
			hooks.reworkTask(
				actor,
				cleanId,
				`The contract of task ${cleanId} was updated; adjust per the latest [TASKS] status block, then resubmit for acceptance.`,
			),
		);
		if (observation.status === "settled") {
			try {
				hooks.reloadAssignedTasks(true);
				const readFault = host.taskStore.readFault;
				if (readFault) {
					reloadError = readFault.message;
				} else {
					settledState = host.assignedTasks.get(cleanId)?.state;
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
				void host.syncMemberContext(record.target, true).catch(() => {});
			} else {
				// reworkTask reported an error yet the ledger became active/queued, or succeeded yet no state is visible: do not force a success/failure verdict.
				reworkUnconfirmed = true;
			}
		} else {
			reworkUnconfirmed = true;
		}
	} else {
		if (patch.writeScope !== undefined && prevState === "active") {
			await host.pool.setMemberWriteScope?.(record.target, nextWriteScope.length > 0 ? nextWriteScope : undefined).catch(() => {});
		}
		void host.syncMemberContext(record.target, true).catch(() => {});
		if (prevState === "active") {
			const targetMember = host.team.members[record.target];
			const streaming = targetMember && isSuperiorOf(host.team, actor, targetMember) ? "steer" : "followUp";
			// Whether the status block was pushed to the live session cannot be confirmed (and there is no acknowledgement receipt), so the wake-up must target the ledger, not an unconfirmed [TASKS].
			void host.pool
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
	host.emitViz({
		kind: "message",
		from: actor,
		fromLabel: actorLabel,
		to: record.target,
		toLabel: codename,
		messageKind: "assign",
		taskId: cleanId,
		summary: `Update task: ${extractTaskGoal(nextText)}`,
	});
	host.onChange();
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

export function updatePlanForHost(
	host: RuntimeHost,
	hooks: Pick<UpdateTaskHooks, "reloadAssignedTasks" | "mutateAssignedTasks" | "assignedTasksOf">,
	actor: string,
	rawInput: unknown,
): UpdatePlanResult {
	const checked = validatePlanAction(rawInput);
	if (!checked.ok) return { ok: false, message: checked.message };

	hooks.reloadAssignedTasks();
	const ownOpen = hooks.assignedTasksOf(actor).filter(
		(rec) => rec.state === "active" || rec.state === "queued",
	);
	let targetTaskId = checked.taskId;
	if (targetTaskId) {
		const exact = host.assignedTasks.get(targetTaskId);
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
	const mutation = hooks.mutateAssignedTasks(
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
		host.refreshMemberPlanStatus(actor, savedPlan ? renderPlanTreeLines(savedPlan) : undefined);
		// Strictly zero re-anchors: only update the host cache block for later compaction/restart; reanchor=false never triggers a LiveContext re-anchor.
		void host.syncMemberContext(actor, false).catch(() => {});
	} else {
		host.onChange();
	}

	return {
		ok: true,
		taskId: resolvedId,
		plan: savedPlan,
		message: mutation.value.receipt ?? formatPlanReceipt(savedPlan, resolvedId),
	};
}
