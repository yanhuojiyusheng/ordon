import { rmSync, unlinkSync } from "node:fs";
import { taskBodyFile } from "../../project/paths.js";
import { authorize, isSuperiorOf, verifyActorGeneration } from "../../team/authz.js";
import { writeTextAtomic } from "../../team/team.js";
import {
	hasWriteScopeEntries,
	mergeTaskBrief,
	normalizeTaskTitle,
	normalizeWriteScopeStrict,
	renderTaskDisplayText,
	resolveTaskGoal,
	type TaskPatchInput,
	type WriteScopeEntry,
} from "../brief.js";
import { readRegularFileSync, redactCommandSecrets } from "../report.js";
import { MEMBER_TASK_MAX_CHARS, type TaskLifecycleState } from "../inject.js";
import {
	hasVisibleText,
	type AssignedTaskRecord,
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
import { bumpTaskStateRevision, redactTaskBriefText, redactTaskText } from "../task-store.js";
import { isPoolTarget, type MutateAssignedTasksFn } from "./shared.js";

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
		return { ok: false, status: "blocked", message: "Team is shutting down; update_wf was refused (no new ledger writes during shutdown)." };
	}
	host.reload();
	const cleanId = taskIdRaw.trim();
	if (!cleanId) return { ok: false, status: "blocked", message: "update_wf requires a non-empty wfId" };
	const hasAnyField =
		patch.title !== undefined ||
		patch.goal !== undefined ||
		patch.files !== undefined ||
		patch.writeScope !== undefined ||
		patch.context !== undefined ||
		patch.boundaries !== undefined ||
		patch.verify !== undefined;
	if (!hasAnyField) {
		return { ok: false, status: "blocked", message: "update_wf needs at least one field to change (title / goal / files / writeScope / context / boundaries / verify)" };
	}
	const safePatch = redactTaskBriefText(patch);
	if (safePatch.goal !== undefined && !hasVisibleText(safePatch.goal)) {
		return { ok: false, status: "blocked", message: "update_wf goal cannot be empty" };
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
		return { ok: false, status: "blocked", message: verdict.reason ?? "update_wf refused" };
	}
	// Lock-free first line of defence against a same-name rehire; the authoritative check runs against the roster read inside the ledger lock below.
	const actorVerdict = verifyActorGeneration(host.team, actor, actorGeneration);
	if (!actorVerdict.ok) {
		return { ok: false, status: "blocked", message: actorVerdict.reason ?? "update_wf refused" };
	}
	if (record.target !== "boss" && host.isPaused) {
		return { ok: false, status: "blocked", message: "The team is paused; call resume before editing member tasks." };
	}

	// Recompute inside the lock from the latest `rec.text/rec.brief`: the outside snapshot may already have been rewritten by another process,
	// and composing the body from an old snapshot and then blind-writing would wipe the context/files the other side just wrote (cross-process last writer wins).
	let prevState: TaskLifecycleState = record.state;
	let nextText = record.text;
	let nextGoal = resolveTaskGoal(record);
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
				refusedMessage = liveGeneration.reason ?? "update_wf refused";
				throw new Error(refusedMessage);
			}
			const liveVerdict = authorize(liveTeam, {
				from: actor,
				action: "update_task",
				assigner: rec.assigner,
				assignerDepartment: rec.assignerDepartment,
			});
			if (!liveVerdict.ok) {
				refusedMessage = liveVerdict.reason ?? "update_wf refused";
				throw new Error(refusedMessage);
			}
			if (safePatch.writeScope !== undefined) {
				try {
					normalizeWriteScopeStrict(safePatch.writeScope);
				} catch (err) {
					refusedMessage = (err as Error).message;
					throw new Error(refusedMessage);
				}
			}
			if (rec.readOnly && hasWriteScopeEntries(safePatch.writeScope)) {
				refusedMessage = "update_wf cannot set writeScope on a readOnly: true task (a read-only task cannot edit repository files).";
				throw new Error(refusedMessage);
			}
			if (rec.state === "pending_review") {
				refusedMessage = `Refused: task ${cleanId} is already awaiting settlement (pending_review); start a rework round via create_wf({ wfId: "${rec.workflowId ?? cleanId}", ... }) instead of update_wf.`;
				throw new Error(refusedMessage);
			}
			prevState = rec.state;
			const merged = mergeTaskBrief(rec.text, safePatch, rec.contract ?? rec.brief, rec.goal ?? rec.brief?.goal);
			const safeGoal = redactCommandSecrets(merged.goal);
			const safeContract = merged.contract ? redactTaskBriefText(merged.contract) : undefined;
			nextGoal = safeGoal;
			nextText = safeGoal ? renderTaskDisplayText(safeGoal, safeContract) : redactTaskText(merged.text);
			nextFiles = merged.files;
			nextWriteScope = merged.writeScope;
			const overlapCheck =
				rec.target !== "boss" && safePatch.writeScope !== undefined
					? hooks.collectWriteScopeOverlapWarnings(actor, rec.target, nextWriteScope, {
							excludeTaskId: cleanId,
							readOnly: rec.readOnly,
							dependsOn: rec.dependsOn,
							tasks,
						})
					: { warnings: [], parallelNotes: [] };
			warnings = overlapCheck.warnings;
			parallelNotes = overlapCheck.parallelNotes;
			if (safePatch.title !== undefined) {
				const nextTitle = normalizeTaskTitle(safePatch.title);
				if (nextTitle) rec.title = nextTitle;
				else delete rec.title;
			}
			rec.text = nextText;
			if (safeGoal) rec.goal = safeGoal;
			else delete rec.goal;
			if (safeContract) rec.contract = safeContract;
			else delete rec.contract;
			rec.brief = merged.brief ? redactTaskBriefText(merged.brief) : merged.brief;
			// When `patch.files` is not passed, the files in the body may also come from the contract the other side just wrote,
			// so only the body is synced here and `run.files` is never touched (or deleted) on the way.
			if (rec.run && safePatch.files !== undefined) {
				if (nextFiles.length > 0) rec.run.files = nextFiles;
				else delete rec.run.files;
			}
			if (rec.run && safePatch.writeScope !== undefined) {
				if (nextWriteScope.length > 0) rec.run.writeScope = nextWriteScope;
				else delete rec.run.writeScope;
			}
			if (rec.waitingDependency || rec.waitingPool) {
				const nextSpec: TaskDispatchSpec = { ...(rec.dispatchSpec ?? {}) };
				if (safePatch.files !== undefined) {
					if (nextFiles.length > 0) nextSpec.files = nextFiles;
					else delete nextSpec.files;
				}
				if (safePatch.writeScope !== undefined) {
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
				const previous = readRegularFileSync(taskFilePath);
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
				if (host.assignedTasks.get(cleanId)?.taskFile === oldBodyPath) return;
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
		if (safePatch.files !== undefined) {
			if (nextFiles.length > 0) pendingJob.files = nextFiles;
			else delete pendingJob.files;
		}
		if (safePatch.writeScope !== undefined) {
			if (nextWriteScope.length > 0) pendingJob.writeScope = nextWriteScope;
			else delete pendingJob.writeScope;
		}
	}

	const actorLabel = actor === "boss" ? "boss" : host.codenameOf(actor);
	if (record.target === "boss") {
		host.planState.task = nextGoal;
		host.emitViz({
			kind: "message",
			from: actor,
			fromLabel: actorLabel,
			to: "boss",
			toLabel: "boss",
			messageKind: "assign",
			taskId: cleanId,
			summary: `Update root task: ${nextGoal}`,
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
			...(parallelNotes.length ? { parallelNotes } : {}),
			message: `Task ${cleanId} of ${codename} (waiting on dependencies) updated; the revised contract will take effect automatically once its dependencies are satisfied.${warnNote}`,
		};
	}
	// A task sitting in a pool's shared waiting queue has no owning member yet: its target is the `pool:<name>` pseudo-target
	// (not a roster entry), so a live [TASKS] sync, mid-turn wake-up or viz arrow toward it would address a member that does not
	// exist. Mirror the waitingDependency branch: the revised contract is already persisted (dispatchSpec refreshed above) and the
	// pool member that claims the task reads it at claim time.
	if (liveUpdated && (liveUpdated.waitingPool === true || isPoolTarget(liveUpdated.target))) {
		const poolName =
			liveUpdated.pool?.trim() ||
			(isPoolTarget(liveUpdated.target) ? liveUpdated.target.trim().slice("pool:".length).trim() : liveUpdated.target);
		const warnNote = warnings.length ? `\n[Potential write overlap]\n${warnings.map((w) => `- ${w}`).join("\n")}` : "";
		host.onChange();
		return {
			ok: true,
			taskId: cleanId,
			target: liveUpdated.target,
			codename: `pool:${poolName}`,
			state: liveUpdated.state,
			...(warnings.length ? { warnings } : {}),
			...(parallelNotes.length ? { parallelNotes } : {}),
			message: `Task ${cleanId} queued in pool "${poolName}" (waiting for an idle member) updated; the revised contract will take effect automatically once a pool member claims it.${warnNote}`,
		};
	}
	if (safePatch.writeScope !== undefined && prevState === "active") {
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
				`[from ${actorLabel}]\nThe contract of task ${cleanId} was updated on the ledger; call get_wf({ wfId: "${cleanId}" }) to read the latest body, then proceed under the new contract.`,
				undefined,
				streaming,
			)
			.catch(() => {});
	}
	const syncNote = prevState === "active"
		? `[TASKS] live sync and mid-turn wake-ups are best effort; if delivery is not confirmed, the member's next turn / reconnect or get_wf({ wfId: "${cleanId}" }) will read the latest contract`
		: `[TASKS] live sync is best effort; if delivery is not confirmed, the member's next turn / reconnect or get_wf({ wfId: "${cleanId}" }) will read the latest contract`;
	host.emitViz({
		kind: "message",
		from: actor,
		fromLabel: actorLabel,
		to: record.target,
		toLabel: codename,
		messageKind: "assign",
		taskId: cleanId,
		summary: `Update task: ${nextGoal}`,
	});
	host.onChange();
	return {
		ok: true,
		taskId: cleanId,
		target: record.target,
		codename,
		state: prevState,
		...(warnings.length > 0 ? { warnings } : {}),
		...(parallelNotes.length > 0 ? { parallelNotes } : {}),
		message: `Task ${cleanId} of ${codename} updated (state: ${prevState}); the contract was saved to the task ledger, ${syncNote}.`,
	};
}

export function updatePlanForHost(
	host: RuntimeHost,
	hooks: Pick<UpdateTaskHooks, "reloadAssignedTasks" | "mutateAssignedTasks" | "assignedTasksOf">,
	actor: string,
	rawInput: unknown,
	actorGeneration?: number,
): UpdatePlanResult {
	const checked = validatePlanAction(rawInput);
	if (!checked.ok) return { ok: false, message: checked.message };

	// Lock-free first line of defence against a same-name rehire; the authoritative check runs against the roster
	// read inside the ledger lock below (same contract as `updateTaskForHost`).
	const actorVerdict = verifyActorGeneration(host.reload(), actor, actorGeneration);
	if (!actorVerdict.ok) return { ok: false, message: actorVerdict.reason ?? "plan update refused" };

	hooks.reloadAssignedTasks();
	const ownAll = hooks.assignedTasksOf(actor);
	const ownOpen = ownAll.filter(
		(rec) => rec.state === "active" || rec.state === "queued",
	);
	// A delivered task's plan is archived into the deliverable: the member's plan must stay frozen until a rework
	// reactivates the task, so any plan write against `pending_review` (partial steps, clear, advance) is refused
	// before touching the ledger — no plan/revision/lastProgressAt change, no task-history entry.
	const archivedOnDeliver = (taskId: string, plan: TaskPlanSnapshot | undefined): UpdatePlanResult => ({
		ok: true,
		archived: true,
		taskId,
		plan: plan ? structuredClone(plan) : undefined,
		message: "Plan already archived on deliver",
	});
	let targetTaskId = checked.taskId;
	if (targetTaskId) {
		const exact = host.assignedTasks.get(targetTaskId);
		if (!exact) {
			return { ok: false, message: `No unsettled task ${targetTaskId}` };
		}
		if (exact.target !== actor) {
			return { ok: false, message: `Task ${targetTaskId} is not yours, so you cannot write a plan for it` };
		}
		if (exact.state === "pending_review") {
			return archivedOnDeliver(targetTaskId, exact.plan);
		}
	} else {
		const activeOwn = ownOpen.filter((rec) => rec.state === "active");
		const candidates = activeOwn.length > 0 ? activeOwn : ownOpen;
		if (candidates.length === 0) {
			const pendingOwn = ownAll.find((rec) => rec.state === "pending_review");
			if (pendingOwn) return archivedOnDeliver(pendingOwn.taskId, pendingOwn.plan);
			return {
				ok: false,
				message:
					actor === "boss"
						? 'No active root workflow: call create_wf({ target: "boss", goal: "..." }) to create one before making a plan.'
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
	// Whether this call really changed the ledger (an idempotent `plan` write returns `changed=false`): only a real
	// write may append a step tree to the member's focus log.
	let planChanged = false;
	const mutation = hooks.mutateAssignedTasks(
		(tasks, markDirty): { ok: boolean; reason?: string; plan?: TaskPlanSnapshot; receipt?: string; archived?: boolean } => {
			// Authoritative session-generation check against the fresh roster read inside the ledger lock: a same-name rehire
			// between the unlocked check above and this lock must not let the previous session write its plan.
			const liveGeneration = verifyActorGeneration(host.reload(), actor, actorGeneration);
			if (!liveGeneration.ok) {
				return { ok: false, reason: liveGeneration.reason ?? "plan update refused" };
			}
			const rec = tasks.get(resolvedId);
			if (!rec || rec.target !== actor) {
				return { ok: false, reason: `Task ${resolvedId} is no longer in your unsettled task list` };
			}
			// In-lock recheck: a concurrent cross-process deliver can freeze the row to `pending_review` between the
			// unlocked precheck above and this lock. Never rewrite an archived plan — answer with the gentle receipt and
			// write nothing (no markDirty).
			if (rec.state === "pending_review") {
				return { ok: true, archived: true, plan: rec.plan };
			}
			if (checked.mode === "advance") {
				const advanced = advancePlanSteps(rec.plan, checked.count, checked.note, Date.now());
				if (!advanced.ok) return { ok: false, reason: advanced.message };
				if (advanced.changed) {
					rec.plan = advanced.plan;
					rec.lastProgressAt = advanced.plan.updatedAt;
					stampPlanEpoch(rec);
					planChanged = true;
					markDirty();
				}
				return { ok: true, plan: advanced.plan, receipt: advanced.receipt };
			}
			if (checked.steps.length === 0) {
				if (rec.plan) {
					delete rec.plan;
					planChanged = true;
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
			planChanged = true;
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
	if (mutation.value.archived) {
		// Same gentle archived result as the unlocked precheck: no plan status refresh, no re-anchor, no ledger write.
		return archivedOnDeliver(resolvedId, mutation.value.plan);
	}
	// Detached plain snapshot: safe for `structuredClone` (Pi `emitContext` / `writePlanEntry`) and immune to later ledger mutations.
	const savedPlan = mutation.value.plan ? structuredClone(mutation.value.plan) : undefined;

	if (actor !== "boss") {
		// `refreshMemberPlanStatus` computes the counters from the first active (else queued) task holding a plan; the
		// focus-log step tree is only appended when this write landed on that very task, and an idempotent (no-op) plan
		// write never appends anything (`savedPlan` alone used to append a tree even when `changed=false`).
		const own = hooks.assignedTasksOf(actor);
		const countersTask =
			own.find((rec) => rec.state === "active" && rec.plan?.steps.length) ??
			own.find((rec) => rec.state === "queued" && rec.plan?.steps.length);
		const treeLines =
			planChanged && savedPlan && countersTask?.plan && countersTask.taskId === resolvedId
				? renderPlanTreeLines(countersTask.plan)
				: undefined;
		host.refreshMemberPlanStatus(actor, treeLines);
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
