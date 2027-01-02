import { existsSync } from "node:fs";
import { findWriteScopeViolationPath } from "../../rack/guard/path-policy.js";
import { formatWriteScopeBlockReason } from "../../rack/guard/reasons.js";
import type { MemberRpcPayload, MemberRpcReply } from "../../rack/rack-protocol.js";
import { authorize, locate } from "../../team/authz.js";
import { withBoardLock } from "../../team/team.js";
import { actingSuperiorOfDepartment, departmentOf, isSameOrDirectChildDepartment } from "../../team/department.js";
import type { Member, Role } from "../../team/types.js";
import { applyBoardMutation, formatBoardWriteNote, hasBoardWriteArgs, MANAGER_OWN_BOARD_PREVIEW_CHARS } from "../board-edit.js";
import { appendCompactCapacityLine } from "../capacity.js";
import { extractUnitTrailers, ORDON_UNIT_TRAILER } from "../dept-unit-inspect.js";
import { ownWorkflow, readWorkflowLedgerStrict, workflowWorktreeOwnershipBlockReason } from "../graph-store.js";
import { computeActorReadScope } from "../wf-read-model.js";
import { stripMessageZh, type MessageZh } from "../message-zh.js";
import { appendMissingUpdateWfNotes } from "../wf-warning-notes.js";
import type { DeliverOutcome } from "../runtime-delivery.js";
import {
	messageFrom,
	type AssignedTaskRecord,
	type BoardEvent,
	type CreateWfEvent,
	type DelegateEvent,
	type DeliverEvent,
	type DeptEvent,
	type FinishWfEvent,
	type MemberIdentity,
	type PlanEvent,
	type RuntimeHost,
	type TalkEvent,
	type UpdateWfEvent,
	type WorktreeEvent,
} from "../runtime-types.js";
import {
	inspectWorktreeDeliveryState,
	isDepartmentWorktree,
	isScratchWorktree,
	isSnapshotWorktree,
	type WorktreeRecord,
} from "../worktree.js";

/**
 * Model-facing receipt text: return values from runtime org changes / worktree closures may carry `messageZh` (the human-side Chinese original).
 * It must be stripped before entering a tool `execute()`, otherwise the model context gets the receipt twice (English + Chinese).
 */
function modelText(result: { message: string } & MessageZh): string {
	return stripMessageZh(result).message;
}

export interface MemberRpcHooks {
	deliverDeliverable(sender: Member, event: DeliverEvent): DeliverOutcome;
	replyToManager(actor: MemberIdentity, text: string): Promise<void>;
}

/** Writes a manager-side receipt into the department handover book; returns whether a writable department was actually found. */
function persistManagerReceipt(host: RuntimeHost, member: Member, payload: string, silent: boolean): boolean {
	const department = departmentOf(member);
	if (!department) return false;
	return host.queueHandover(
		department,
		{ kind: "receipt", from: "ordon", to: member.name, text: payload },
		{ silent },
	);
}

export async function replyToManagerForHost(host: RuntimeHost, actor: MemberIdentity, text: string): Promise<void> {
	const member = host.reload().members[actor.name];
	if (!member || host.stopped || host.stoppingMembers.has(actor.name) || member.generation !== actor.generation) return;
	const payload = messageFrom("ordon", text);
	if (host.pausedTarget(member.name)) {
		const saved = persistManagerReceipt(host, member, payload, true);
		if (!saved) {
			// Silent handover returned false: keep the receipt in the member's own buffer so the next drain delivers it after resume,
			// mirroring the handoverWaitBarrier fallback instead of dropping it (or leaking it to boss).
			host.followUpBatcher.enqueue(
				member.name,
				{
					kind: "receipt",
					from: "ordon",
					text: payload,
					...(member.department?.trim() ? { department: member.department.trim() } : {}),
				},
				{ allowSteer: false },
			);
			host.onWarning(`receipt delivery failed (${member.codename}): the member is paused and no department handover book can hold it, so the receipt was re-queued in the member buffer`);
		}
		return;
	}
	try {
		await host.pool.insert(member.name, payload);
	} catch (error) {
		const saved = persistManagerReceipt(host, member, payload, false);
		host.onWarning(
			`receipt delivery failed (${member.codename}): ${(error as Error).message}${saved ? "; saved to the department handover book and replayed after restart" : "; no department handover book to fall back on, so the receipt was not persisted"}`,
		);
	}
}

async function executeMemberTalk(
	host: RuntimeHost,
	actor: MemberIdentity,
	event: TalkEvent,
): Promise<MemberRpcReply & { stale?: boolean }> {
	const sender = host.reload().members[actor.name];
	if (!sender || sender.name === "boss" || (sender.generation ?? 1) !== actor.generation) {
		return { ok: false, text: "Member session has expired or its generation is stale", stale: true };
	}
	const result = await host.sendTalk(actor.name, event.target, event.text, event.taskId);
	return {
		ok: result.ok,
		text: result.message,
		...(result.ok ? { details: { target: result.target, codename: result.codename } } : {}),
	};
}

export async function handleMemberTalkForHost(
	host: RuntimeHost,
	hooks: Pick<MemberRpcHooks, "replyToManager">,
	actor: MemberIdentity,
	event: TalkEvent,
): Promise<void> {
	const out = await executeMemberTalk(host, actor, event);
	if (!out.stale && !out.ok) {
		await hooks.replyToManager(actor, out.text);
	}
}

async function executeMemberCreateWf(
	host: RuntimeHost,
	actor: MemberIdentity,
	event: CreateWfEvent,
): Promise<MemberRpcReply & { stale?: boolean }> {
	const sender = host.reload().members[actor.name];
	if (!sender || sender.name === "boss" || (sender.generation ?? 1) !== actor.generation) {
		return { ok: false, text: "Member session has expired or its generation is stale", stale: true };
	}
	const { kind: _k, requestId: _r, generation: _g, ...params } = event;
	const res = await host.createWf(actor.name, params, { actorGeneration: actor.generation });
	const text =
		res.ok && !res.preview
			? appendCompactCapacityLine(res.message, host.formatCapacityLine?.(actor.name) ?? "")
			: res.message;
	return {
		ok: res.ok,
		text,
		details: {
			...(res.preview ? { preview: true } : {}),
			...(res.wfId ? { wfId: res.wfId } : {}),
			...(res.wfIds ? { wfIds: res.wfIds } : {}),
			...(res.round !== undefined ? { round: res.round } : {}),
		},
	};
}

async function executeMemberUpdateWf(
	host: RuntimeHost,
	actor: MemberIdentity,
	event: UpdateWfEvent,
): Promise<MemberRpcReply & { stale?: boolean }> {
	const sender = host.reload().members[actor.name];
	if (!sender || sender.name === "boss" || (sender.generation ?? 1) !== actor.generation) {
		return { ok: false, text: "Member session has expired or its generation is stale", stale: true };
	}
	const { kind: _k, requestId: _r, generation: _g, ...params } = event;
	const res = await host.updateWf(actor.name, params, { actorGeneration: actor.generation });
	return {
		ok: res.ok,
		text: appendMissingUpdateWfNotes(res.message, res.warnings, res.parallelNotes),
		details: {
			...(res.wfId ? { wfId: res.wfId } : {}),
			...(res.nodeId ? { nodeId: res.nodeId } : {}),
			...(res.taskId ? { taskId: res.taskId } : {}),
			...(res.target ? { target: res.target } : {}),
			...(res.codename ? { codename: res.codename } : {}),
			...(res.succeeded !== undefined ? { succeeded: res.succeeded } : {}),
			...(res.failed !== undefined ? { failed: res.failed } : {}),
			...(res.results ? { results: res.results } : {}),
		},
	};
}

async function executeMemberFinishWf(
	host: RuntimeHost,
	actor: MemberIdentity,
	event: FinishWfEvent,
): Promise<MemberRpcReply & { stale?: boolean }> {
	const sender = host.reload().members[actor.name];
	if (!sender || sender.name === "boss" || (sender.generation ?? 1) !== actor.generation) {
		return { ok: false, text: "Member session has expired or its generation is stale", stale: true };
	}
	const { kind: _k, requestId: _r, generation: _g, ...params } = event;
	const res = await host.finishWf(actor.name, params, { actorGeneration: actor.generation });
	return {
		ok: res.ok,
		text: modelText(res),
		details: {
			outcome: res.outcome,
			succeeded: res.succeeded,
			failed: res.failed,
			wfIds: res.results.map((r) => r.wfId),
		},
	};
}

function executeMemberPlan(host: RuntimeHost, actor: MemberIdentity, event: PlanEvent): MemberRpcReply & { stale?: boolean } {
	const sender = host.reload().members[actor.name];
	if (!sender || sender.name === "boss" || (sender.generation ?? 1) !== actor.generation) {
		return { ok: false, text: "Member session has expired or its generation is stale", stale: true };
	}
	host.reloadAssignedTasks();
	const ownTasks = host.assignedTasksOf(actor.name);
	const ownOpen = ownTasks.filter((rec) => rec.state === "active" || rec.state === "queued");
	const archivedReply = (taskId: string, plan: { note?: string; steps: unknown[] } | undefined): MemberRpcReply & { stale?: boolean } => ({
		ok: true,
		text: "Plan already archived on deliver",
		details: {
			planStatus: "archived",
			taskId,
			...(plan ? { note: plan.note, steps: plan.steps } : { steps: [] }),
		},
	});
	const explicitId = event.taskId?.trim() || undefined;
	if (explicitId) {
		const openHit = ownOpen.find((rec) => rec.taskId === explicitId);
		if (!openHit) {
			// Any action on a delivered (pending_review) task is refused with the gentle archived receipt: its plan was
			// archived into the deliverable and stays frozen until a rework reactivates the task.
			const pendingHit = ownTasks.find((rec) => rec.taskId === explicitId && rec.state === "pending_review");
			if (pendingHit) return archivedReply(explicitId, pendingHit.plan);
		}
	} else if (ownOpen.length === 0) {
		const pendingHit = ownTasks.find((rec) => rec.state === "pending_review");
		if (pendingHit) return archivedReply(pendingHit.taskId, pendingHit.plan);
	}
	const payload: Record<string, unknown> = {
		...(explicitId ? { taskId: explicitId } : {}),
		...(event.note !== undefined ? { note: event.note } : {}),
		...(event.advance !== undefined && event.advance !== false
			? { advance: event.advance }
			: { steps: event.steps }),
	};
	const result = host.updatePlan(actor.name, payload, actor.generation);
	if (!result.ok) {
		return { ok: false, text: result.message };
	}
	if (result.archived) {
		return archivedReply(result.taskId, result.plan);
	}
	return {
		ok: true,
		text: result.message,
		details: {
			planStatus: "updated",
			taskId: result.taskId,
			...(result.plan?.note ? { note: result.plan.note } : {}),
			steps: result.plan?.steps ?? [],
		},
	};
}

export function handleMemberPlanForHost(
	host: RuntimeHost,
	hooks: Pick<MemberRpcHooks, "replyToManager">,
	actor: MemberIdentity,
	event: PlanEvent,
): void {
	const out = executeMemberPlan(host, actor, event);
	if (!out.ok && !out.stale) {
		void hooks.replyToManager(actor, `plan sync did not take effect: ${out.text}`);
	}
}

function executeMemberBoard(
	host: RuntimeHost,
	actor: MemberIdentity,
	event: BoardEvent,
): MemberRpcReply & { stale?: boolean } {
	const team = host.reload();
	const sender = team.members[actor.name];
	if (!sender || sender.name === "boss" || (sender.generation ?? 1) !== actor.generation) {
		return { ok: false, text: "Member session has expired or its generation is stale", stale: true };
	}
	const rawDepartment = event.department;
	const trimmedDept = rawDepartment?.trim();
	if (rawDepartment !== undefined && rawDepartment !== "" && !trimmedDept) {
		return {
			ok: false,
			text: `Refused: department ${JSON.stringify(rawDepartment)} is blank after trimming; pass a department name, or omit department to read/write your own department board`,
		};
	}
	const rawWfId = event.wfId;
	const targetWfId = rawWfId?.trim();
	if (rawWfId !== undefined && rawWfId !== "" && !targetWfId) {
		return {
			ok: false,
			text: `Refused: wfId ${JSON.stringify(rawWfId)} is blank after trimming; pass a live workflow id, or omit wfId to read/write your own department board`,
		};
	}
	if (trimmedDept && targetWfId) {
		return {
			ok: false,
			text: "Refused: department and wfId are mutually exclusive; pass department to read a direct sub-department board, or wfId to read/write a workflow-scoped board.",
		};
	}
	const targetDept = trimmedDept || departmentOf(sender);
	const isWrite = hasBoardWriteArgs(event);
	if (trimmedDept && isWrite) {
		return {
			ok: false,
			text: `Refused: department cannot be combined with any board write argument; omit department to edit your own department board, or pass department only to read a direct sub-department board.`,
		};
	}
	const verdict = authorize(team, {
		from: actor.name,
		action: "board",
		department: targetDept,
		boardMode: isWrite ? "write" : "read",
	});
	if (!verdict.ok) {
		return { ok: false, text: verdict.reason ?? "board refused" };
	}
	if (targetWfId) {
		if (isWrite) {
			const res = host.mutateWorkflowBoard(targetWfId, event, actor.name);
			if (!res.ok) return { ok: false, text: res.message };
			return {
				ok: true,
				text: `Updated workflow board (${res.wfId}) ${formatBoardWriteNote(res.length)}; active members in this workflow were notified.`,
				details: { wfId: res.wfId, mode: res.mode, length: res.length },
			};
		}
		const res = host.readWorkflowBoard(targetWfId, actor.name);
		if (!res.ok) return { ok: false, text: res.message };
		return {
			ok: true,
			text: res.content.trim()
				? `Workflow board (${res.wfId}):\n${res.content}`
				: `(workflow ${res.wfId} board is empty)`,
			details: { wfId: res.wfId, length: res.content.length },
		};
	}
	if (isWrite) {
		// Read, mutate and write under one cross-process board lock so interleaved prepends/edits never overwrite each other.
		const outcome = withBoardLock(host.paths, () => {
			const applied = applyBoardMutation(host.readDepartmentBoard(targetDept), event);
			if (!applied.ok) return { ok: false as const, applied };
			return { ok: true as const, applied, path: host.writeDepartmentBoard(targetDept, applied.next) };
		});
		if (!outcome.ok) {
			return { ok: false, text: outcome.applied.message };
		}
		const { applied, path } = outcome;
		return {
			ok: true,
			text: `Updated the "${targetDept}" department board (${path}) ${formatBoardWriteNote(applied.next.length, MANAGER_OWN_BOARD_PREVIEW_CHARS)}; members of this department and direct sub-department managers were notified.`,
			details: { department: targetDept, path, mode: applied.mode, length: applied.next.length },
		};
	}
	const text = host.readDepartmentBoard(targetDept);
	return {
		ok: true,
		text: text.trim() ? `"${targetDept}" department board:\n${text}` : `(the "${targetDept}" department board is empty)`,
		details: { department: targetDept, length: text.length },
	};
}

export async function handleMemberBoardForHost(
	host: RuntimeHost,
	hooks: Pick<MemberRpcHooks, "replyToManager">,
	actor: MemberIdentity,
	event: BoardEvent,
): Promise<void> {
	const out = executeMemberBoard(host, actor, event);
	if (!out.stale) await hooks.replyToManager(actor, out.text);
}

async function handleWorkerWorktreeRequest(
	host: RuntimeHost,
	actor: MemberIdentity,
	sender: Member,
	event: WorktreeEvent,
): Promise<MemberRpcReply> {
	if (sender.role === "reviewer" || sender.role === "explorer") {
		return { ok: false, text: `Refused: ${sender.role} is a read-only role and cannot use the worktree tool.` };
	}
	if (event.action === "list") {
		const own = host.worktreeList().filter((record) => record.owner === actor.name);
		if (own.length === 0) {
			return { ok: true, text: "You currently have no isolated or experimental scratch worktrees.", details: { count: 0 } };
		}
		const lines = own.map((r) => {
			const delivery = inspectWorktreeDeliveryState(r);
			const tag = `[${delivery.badge}]`;
			const kindTag = isScratchWorktree(r)
				? ` [experimental scratch${r.ownerTaskId ? ` for ${r.ownerTaskId}` : ""}]`
				: " [task]";
			return `${r.taskId}${kindTag}  ${r.branch || "(no branch)"}  base ${r.base || "unknown"}  ${tag}  ${r.path}`;
		});
		return {
			ok: true,
			text: `Your worktrees (${own.length} total):\n${lines.join("\n")}`,
			details: { count: own.length },
		};
	}
	if (event.action === "show") {
		if (event.integration !== undefined) {
			return { ok: false, text: "Refused: integration preview is only available to Boss and department managers." };
		}
		if (event.taskId !== undefined && event.taskIds !== undefined) {
			return { ok: false, text: "Refused: worktree show cannot combine taskId and taskIds in the same call." };
		}
		if (event.taskIds !== undefined) {
			if (event.files !== undefined || event.offset !== undefined || event.limit !== undefined) {
				return { ok: false, text: "Refused: files, offset, and limit are only supported with single taskId (not batch taskIds); batch show supports detail and include." };
			}
			const ids = [...new Set(event.taskIds.map((id) => String(id ?? "").trim()).filter(Boolean))];
			if (ids.length === 0) return { ok: false, text: "worktree show taskIds must contain at least one non-empty taskId." };
			const detail = event.detail ?? "summary";
			const results: Array<{ taskId: string; ok: boolean; text: string }> = [];
			for (const id of ids) {
				const record = host.worktreeOf(id);
				if (!record) {
					results.push({ taskId: id, ok: false, text: `Worktree not found: ${id}` });
					continue;
				}
				if (record.owner !== actor.name) {
					results.push({ taskId: id, ok: false, text: `Refused: worktree ${id} does not belong to you.` });
					continue;
				}
				const inspected = host.inspectWorktree(id, {
					detail,
					...(event.include !== undefined ? { include: event.include } : {}),
				});
				const body = detail === "full" && inspected.diff ? `${inspected.message}\n\n${inspected.diff}` : inspected.message;
				results.push({ taskId: id, ok: inspected.ok, text: body });
			}
			const succeeded = results.filter((r) => r.ok).length;
			const failed = results.length - succeeded;
			const sections = results.map(
				(r, idx) => `=== [${idx + 1}/${results.length}] ${r.taskId} (${r.ok ? "OK" : "FAILED"}) ===\n${r.text}`,
			);
			return {
				ok: failed === 0,
				text: `Batch worktree show: ${succeeded}/${results.length} ok${failed > 0 ? `, ${failed} failed` : ""} (detail=${detail})\n\n${sections.join("\n\n")}`,
				details: { action: "show", detail, taskIds: ids, succeeded, failed, results },
			};
		}
		const taskId = event.taskId?.trim();
		if (!taskId) return { ok: false, text: "worktree show requires a taskId or taskIds" };
		const record = host.worktreeOf(taskId);
		if (!record) return { ok: false, text: `Worktree not found: ${taskId}` };
		if (record.owner !== actor.name) {
			return { ok: false, text: `Refused: worktree ${taskId} does not belong to you.` };
		}
		const detail = event.detail ?? "full";
		const inspected = host.inspectWorktree(taskId, {
			detail,
			...(event.files !== undefined ? { files: event.files } : {}),
			...(event.include !== undefined ? { include: event.include } : {}),
			...(event.offset !== undefined ? { offset: event.offset } : {}),
			...(event.limit !== undefined ? { limit: event.limit } : {}),
		});
		const text = detail === "full" && inspected.diff ? `${inspected.message}\n\n${inspected.diff}` : inspected.message;
		return { ok: inspected.ok, text };
	}
	if (event.action === "create") {
		host.reloadAssignedTasks();
		const ownOpen = [...host.assignedTasks.values()].filter((t) => t.target === actor.name);
		const requestedTaskId = event.taskId?.trim();
		let bound: AssignedTaskRecord | undefined;
		if (requestedTaskId) {
			bound = ownOpen.find((t) => t.taskId === requestedTaskId);
			if (!bound) {
				return { ok: false, text: `Refused: you do not have an open task "${requestedTaskId}".` };
			}
		} else {
			const writable = ownOpen.filter((t) => t.state === "active" && !t.reportedDone && !t.readOnly);
			if (writable.length === 1) {
				bound = writable[0];
			} else if (writable.length === 0) {
				const frozen = ownOpen.find((t) => t.state === "pending_review" || t.reportedDone);
				if (frozen) {
					return {
						ok: false,
						text: `Refused: task ${frozen.taskId} has already been delivered and is awaiting review; you cannot create new experimental worktrees until rework is requested or a new write task is assigned.`,
					};
				}
				const readOnly = ownOpen.find((t) => t.readOnly);
				if (readOnly) {
					return {
						ok: false,
						text: `Refused: task ${readOnly.taskId} is a read-only task and cannot create writable experimental worktrees.`,
					};
				}
				return { ok: false, text: "Refused: creating an experimental scratch worktree requires an active write task." };
			} else {
				const ids = writable.map((t) => t.taskId).join(", ");
				return {
					ok: false,
					text: `Multiple active write tasks are open (${ids}); pass taskId explicitly to worktree({ action: "create", taskId: "..." }).`,
				};
			}
		}
		if (!bound) {
			return { ok: false, text: "Refused: creating an experimental scratch worktree requires an active write task." };
		}
		if (bound.readOnly) {
			return {
				ok: false,
				text: `Refused: task ${bound.taskId} is a read-only task and cannot create writable experimental worktrees.`,
			};
		}
		if (bound.state !== "active" || bound.reportedDone) {
			return {
				ok: false,
				text: `Refused: task ${bound.taskId} is ${bound.reportedDone ? "already delivered and awaiting review" : bound.state}; experimental worktrees can only be created while the task is active.`,
			};
		}
		const taskWt = host.worktreeOf(bound.taskId);
		const baseDir = taskWt && existsSync(taskWt.path) ? taskWt.path : undefined;
		const created = host.worktrees.createScratchWorktree({
			owner: actor.name,
			ownerGeneration: sender.generation ?? 1,
			ownerSessionFile: sender.sessionFile || undefined,
			department: sender.department,
			assigner: bound.assigner,
			ownerTaskId: bound.taskId,
			tag: event.tag,
			from: event.from,
			...(baseDir ? { baseDir } : {}),
		});
		if (!created.ok) return { ok: false, text: created.message };
		return {
			ok: true,
			text: created.message,
			details: {
				taskId: created.record.taskId,
				ownerTaskId: bound.taskId,
				branch: created.record.branch,
				path: created.record.path,
			},
		};
	}
	if (event.action === "commit") {
		if (event.taskIds !== undefined) {
			return { ok: false, text: "Refused: worktree commit only accepts a single id (not batch ids)." };
		}
		const commitMsg = event.message?.trim() ?? "";
		if (!commitMsg) {
			return { ok: false, text: 'worktree commit requires a non-empty message (e.g. worktree({ action: "commit", message: "fix(...): ..." })).' };
		}
		host.reloadAssignedTasks();
		const ownOpen = [...host.assignedTasks.values()].filter((t) => t.target === actor.name);
		const activeWritable = ownOpen.filter((t) => t.state === "active" && !t.reportedDone && !t.readOnly);
		const boundDir = host.worktrees.boundDirOf(actor.name);
		const requestedId = event.taskId?.trim();
		let targetRecord: WorktreeRecord | undefined;
		let matchedTask: AssignedTaskRecord | undefined;

		if (requestedId) {
			const directRec = host.worktreeOf(requestedId);
			if (directRec) {
				targetRecord = directRec;
			} else {
				const byTask = ownOpen.find((t) => t.taskId === requestedId);
				if (byTask) {
					matchedTask = byTask;
					const wtId = byTask.worktreeId ?? byTask.workflowId ?? byTask.taskId;
					targetRecord = host.worktreeOf(wtId);
				}
			}
			if (!targetRecord) {
				return { ok: false, text: `Worktree not found: ${requestedId}` };
			}
			if (isSnapshotWorktree(targetRecord) || isDepartmentWorktree(targetRecord)) {
				return { ok: false, text: `Refused: worktree ${targetRecord.taskId} cannot be committed by a worker.` };
			}
			if (isScratchWorktree(targetRecord)) {
				if (targetRecord.owner !== actor.name) {
					return { ok: false, text: `Refused: scratch worktree ${targetRecord.taskId} does not belong to you.` };
				}
				const ownerTask = targetRecord.ownerTaskId ? ownOpen.find((t) => t.taskId === targetRecord!.ownerTaskId) : undefined;
				if (ownerTask && (ownerTask.reportedDone || ownerTask.state === "pending_review")) {
					return { ok: false, text: `Refused: task ${ownerTask.taskId} is already delivered and frozen awaiting review.` };
				}
				matchedTask = ownerTask ?? (activeWritable.length === 1 ? activeWritable[0] : undefined);
			} else {
				matchedTask =
					matchedTask ??
					ownOpen.find(
						(t) =>
							t.worktreeId === targetRecord!.taskId ||
							t.workflowId === targetRecord!.taskId ||
							t.taskId === targetRecord!.taskId,
					);
				const isBoundToTarget = Boolean(boundDir && boundDir === targetRecord.path);
				if (!matchedTask && !(isBoundToTarget && activeWritable.length === 1)) {
					return { ok: false, text: `Refused: worktree ${targetRecord.taskId} is not bound to an active writable task of yours.` };
				}
				matchedTask = matchedTask ?? activeWritable[0];
			}
		} else {
			if (boundDir) {
				const boundRec = host
					.worktreeList()
					.find((w) => !isSnapshotWorktree(w) && !isDepartmentWorktree(w) && w.path === boundDir && existsSync(w.path));
				if (boundRec) {
					targetRecord = boundRec;
					matchedTask =
						ownOpen.find(
							(t) =>
								t.worktreeId === boundRec.taskId ||
								t.workflowId === boundRec.taskId ||
								t.taskId === boundRec.taskId,
						) ?? (activeWritable.length === 1 ? activeWritable[0] : undefined);
				}
			}
			if (!targetRecord) {
				if (activeWritable.length === 1) {
					matchedTask = activeWritable[0]!;
					const wtId = matchedTask.worktreeId ?? matchedTask.workflowId ?? matchedTask.taskId;
					targetRecord = host.worktreeOf(wtId);
					if (!targetRecord) {
						return {
							ok: false,
							text: `Refused: task ${matchedTask.taskId} has no isolated worktree to commit (if working in the main directory, let deliver/finish_wf handle it).`,
						};
					}
				} else if (activeWritable.length === 0) {
					const frozen = ownOpen.find((t) => t.state === "pending_review" || t.reportedDone);
					if (frozen) {
						return {
							ok: false,
							text: `Refused: task ${frozen.taskId} has already been delivered and is frozen awaiting review.`,
						};
					}
					const ro = ownOpen.find((t) => t.readOnly);
					if (ro) {
						return { ok: false, text: `Refused: task ${ro.taskId} is read-only and cannot commit.` };
					}
					return { ok: false, text: "Refused: worktree commit requires an active writable task." };
				} else {
					const ids = activeWritable.map((t) => t.worktreeId ?? t.workflowId ?? t.taskId).join(", ");
					return { ok: false, text: `Multiple active write tasks are open (${ids}); pass id explicitly to worktree({ action: "commit", id: "...", message: "..." }).` };
				}
			}
		}

		if (!isScratchWorktree(targetRecord)) {
			if (!matchedTask) {
				return { ok: false, text: `Refused: worktree ${targetRecord.taskId} is not associated with an active writable task of yours.` };
			}
			if (matchedTask.readOnly) {
				return { ok: false, text: `Refused: task ${matchedTask.taskId} is read-only and cannot commit.` };
			}
			if (matchedTask.state !== "active" || matchedTask.reportedDone) {
				return {
					ok: false,
					text: `Refused: task ${matchedTask.taskId} is ${matchedTask.reportedDone ? "already delivered and frozen awaiting review" : matchedTask.state}; commits are only allowed while the task is active.`,
				};
			}
		}

		const writeScope = !isScratchWorktree(targetRecord) ? matchedTask?.brief?.writeScope : undefined;
		const validateFiles =
			writeScope && writeScope.length > 0
				? (files: readonly string[], wtPath: string): string | undefined => {
						for (const file of files) {
							const violated = findWriteScopeViolationPath(file, wtPath, writeScope, host.cwd);
							if (violated) return formatWriteScopeBlockReason(violated, writeScope);
						}
						return undefined;
					}
				: undefined;
		const rebindTaskIds = [matchedTask?.taskId, matchedTask?.workflowId].filter((id): id is string => Boolean(id));
		const committed = host.commitWorktree(targetRecord.taskId, commitMsg, {
			...(event.files !== undefined ? { files: event.files } : {}),
			...(validateFiles ? { validateFiles } : {}),
			...(rebindTaskIds.length > 0 ? { rebindTaskIds } : {}),
		});
		return {
			ok: committed.ok,
			text: modelText(committed),
			details: {
				action: "commit",
				taskId: targetRecord.taskId,
				...(committed.branch ? { branch: committed.branch } : {}),
				...(committed.commit ? { commit: committed.commit } : {}),
				...(committed.fullCommit ? { fullCommit: committed.fullCommit } : {}),
				...(committed.filesCommitted ? { filesCommitted: committed.filesCommitted } : {}),
				...(committed.remainingDirty ? { remainingDirty: committed.remainingDirty } : {}),
				...(committed.mergeCompleted ? { mergeCompleted: true } : {}),
			},
		};
	}
	if (event.action === "drop") {
		if (event.taskId !== undefined && event.taskIds !== undefined) {
			return { ok: false, text: "Refused: worktree drop cannot combine taskId and taskIds in the same call." };
		}
		if (event.taskIds !== undefined) {
			const ids = [...new Set(event.taskIds.map((id) => String(id ?? "").trim()).filter(Boolean))];
			if (ids.length === 0) return { ok: false, text: "worktree drop taskIds must contain at least one non-empty taskId." };
			const results: Array<{ taskId: string; ok: boolean; message: string }> = [];
			for (const id of ids) {
				const dropped = host.worktrees.dropScratchWorktree(id, { owner: actor.name });
				results.push({ taskId: id, ok: dropped.ok, message: dropped.message });
			}
			const succeeded = results.filter((r) => r.ok).length;
			const failed = results.length - succeeded;
			const lines = [
				`Batch worktree drop: ${succeeded}/${results.length} succeeded${failed > 0 ? `, ${failed} failed` : ""}`,
				...results.map((r, idx) => `- [${idx + 1}] ${r.ok ? "OK" : "FAILED"} ${r.taskId} · ${r.message}`),
			];
			return {
				ok: failed === 0,
				text: lines.join("\n"),
				details: { action: "drop", taskIds: ids, succeeded, failed, results },
			};
		}
		const taskId = event.taskId?.trim();
		if (!taskId) return { ok: false, text: "worktree drop requires a taskId or taskIds" };
		const dropped = host.worktrees.dropScratchWorktree(taskId, { owner: actor.name });
		return { ok: dropped.ok, text: dropped.message };
	}
	return {
		ok: false,
		text: `Refused: workers may only use worktree actions list, show, create, commit, or drop (got "${event.action}").`,
	};
}

function deferredHomeCurrent(host: RuntimeHost, actor: MemberIdentity, record: WorktreeRecord, dept: string): boolean {
	try {
		host.reload();
	} catch {
		return false;
	}
	const latest = host.team.members[actor.name];
	const home = host.homeWorktreeOf(actor.name);
	return Boolean(
		latest &&
			latest.name !== "boss" &&
			(latest.generation ?? 1) === actor.generation &&
			latest.department?.trim() === dept &&
			home &&
			home.taskId === record.taskId &&
			home.path === record.path,
	);
}

async function bindDeferredHome(host: RuntimeHost, actor: MemberIdentity, record: WorktreeRecord, dept: string): Promise<void> {
	if (!deferredHomeCurrent(host, actor, record, dept)) return;
	const guarded = { ...record, stillCurrent: (): boolean => deferredHomeCurrent(host, actor, record, dept) };
	const warn = await host.bindMemberWorktree(actor.name, guarded);
	if (warn) host.onWarning(`${actor.name} could not switch into the department worktree (${record.path}): ${warn}`);
}

export async function executeMemberWorktree(
	host: RuntimeHost,
	actor: MemberIdentity,
	event: WorktreeEvent,
	options?: { fromRpc?: boolean },
): Promise<MemberRpcReply & { stale?: boolean }> {
	const team = host.reload();
	const sender = team.members[actor.name];
	if (!sender || sender.name === "boss" || (sender.generation ?? 1) !== actor.generation) {
		return { ok: false, text: "Member session has expired or its generation is stale", stale: true };
	}
	if (sender.role !== "manager") {
		return handleWorkerWorktreeRequest(host, actor, sender, event);
	}
	const baseVerdict = authorize(team, {
		from: actor.name,
		action: "worktree",
		department: sender.department || undefined,
	});
	if (!baseVerdict.ok) {
		return { ok: false, text: baseVerdict.reason ?? "worktree refused" };
	}
	if (event.action === "create") {
		return {
			ok: false,
			text: 'Refused: managers use worktree({ action: "init" }) for the department main branch and create_wf for isolated worker checkouts.',
		};
	}
	const dept = sender.department;
	if (event.action === "init") {
		// If this manager is currently executing inside an inherited parent pipeline worktree (`wt/<parentWfId>`),
		// stay inside that pipeline worktree instead of pulling the session out onto the standing `dept-*` branch.
		const boundDir = host.worktrees.boundDirOf(actor.name);
		if (boundDir) {
			const activePipelineWt = host
				.worktreeList()
				.find(
					(w) =>
						!isDepartmentWorktree(w) &&
						!isScratchWorktree(w) &&
						!isSnapshotWorktree(w) &&
						w.path === boundDir &&
						existsSync(w.path),
				);
			if (activePipelineWt) {
				return {
					ok: true,
					text: `You are currently executing inside shared pipeline worktree ${activePipelineWt.taskId} (${activePipelineWt.path}, branch ${activePipelineWt.branch}); no department worktree init is needed — work here or create child workflows (they automatically branch from and merge back into ${activePipelineWt.taskId}).`,
					details: {
						taskId: activePipelineWt.taskId,
						branch: activePipelineWt.branch,
						path: activePipelineWt.path,
					},
				};
			}
		}
		const existingDeptWt = host.departmentWorktreeOf(dept);
		if (existingDeptWt && !existsSync(existingDeptWt.path)) {
			const staleWarn = await host.releaseWorktreeHolders(existingDeptWt.taskId);
			if (staleWarn) {
				return {
					ok: false,
					text: `The department main-branch directory of "${dept}" is gone and its old hold could not be released (if this session is still running, end the turn and retry worktree init): ${staleWarn}`,
				};
			}
		}
		const ensured = host.ensureDepartmentWorktree(dept, { owner: actor.name });
		if (!ensured.ok) return { ok: false, text: ensured.message };
		if (options?.fromRpc) {
			const alreadyBound = host.pool.memberDir(actor.name) === ensured.record.path;
			if (!alreadyBound) {
				setImmediate(() => {
					if (host.stopped || host.closing) return;
					void bindDeferredHome(host, actor, ensured.record, dept).catch((error: Error) => {
						host.onWarning(
							`${actor.name} could not switch into the department worktree (${ensured.record.path}): ${error.message}. Run worktree({ action: "init" }) again to retry the switch and release any stale hold.`,
						);
					});
				});
			}
			const note = alreadyBound
				? "\nThis session already resides in its department worktree; you can operate on the department main branch directly."
				: "\nThe department main branch is ready (you can dispatch isolated write tasks to this department's workers right away; your own session's write directory switches into the department worktree automatically after this turn).";
			return {
				ok: true,
				text: `${ensured.message}${note}`,
				details: {
					taskId: ensured.record.taskId,
					branch: ensured.record.branch,
					path: ensured.record.path,
				},
			};
		}
		const bindWarn = await host.bindMemberWorktree(actor.name, ensured.record);
		const note = bindWarn ? `\n[NOTE] ${bindWarn}` : "\nYour session directory was switched into the department worktree; you can operate on the department main branch directly.";
		return {
			ok: true,
			text: `${ensured.message}${note}`,
			details: { taskId: ensured.record.taskId, branch: ensured.record.branch, path: ensured.record.path },
		};
	}
	if (event.action === "commit") {
		if (event.taskIds !== undefined) {
			return { ok: false, text: "Refused: worktree commit only accepts a single id (not batch ids)." };
		}
		const commitMsg = event.message?.trim() ?? "";
		if (!commitMsg) {
			return { ok: false, text: 'worktree commit requires a non-empty message (e.g. worktree({ action: "commit", message: "fix(...): ..." })).' };
		}
		host.reloadAssignedTasks();
		const ownOpen = [...host.assignedTasks.values()].filter((t) => t.target === actor.name);
		const boundDir = host.worktrees.boundDirOf(actor.name);
		const deptWt = host.departmentWorktreeOf(dept);
		const requestedId = event.taskId?.trim();
		let targetRecord: WorktreeRecord | undefined;
		let matchedTask: AssignedTaskRecord | undefined;

		if (requestedId) {
			const rec = host.worktreeOf(requestedId);
			if (!rec) return { ok: false, text: `Worktree not found: ${requestedId}` };
			if (isSnapshotWorktree(rec) || isScratchWorktree(rec)) {
				return { ok: false, text: `Refused: cannot commit inside ${isSnapshotWorktree(rec) ? "snapshot" : "scratch"} worktree ${rec.taskId}.` };
			}
			if (isDepartmentWorktree(rec)) {
				if (rec.department !== dept) {
					return { ok: false, text: `Refused: worktree commit on a department branch is restricted to your own department "${dept}".` };
				}
				targetRecord = rec;
			} else {
				matchedTask = ownOpen.find(
					(t) => t.worktreeId === rec.taskId || t.workflowId === rec.taskId || t.taskId === rec.taskId,
				);
				const isBound = Boolean(boundDir && boundDir === rec.path);
				if (!isBound && !matchedTask) {
					return { ok: false, text: `Refused: worktree ${rec.taskId} is not bound to your active session or department.` };
				}
				targetRecord = rec;
			}
		} else {
			if (boundDir) {
				const boundRec = host
					.worktreeList()
					.find((w) => !isSnapshotWorktree(w) && !isScratchWorktree(w) && w.path === boundDir && existsSync(w.path));
				if (boundRec) {
					targetRecord = boundRec;
					if (!isDepartmentWorktree(boundRec)) {
						matchedTask = ownOpen.find(
							(t) =>
								t.worktreeId === boundRec.taskId ||
								t.workflowId === boundRec.taskId ||
								t.taskId === boundRec.taskId,
						);
					}
				}
			}
			if (!targetRecord && deptWt && existsSync(deptWt.path)) {
				targetRecord = deptWt;
			}
			if (!targetRecord) {
				return {
					ok: false,
					text: `Department "${dept}" has no worktree yet; call worktree({ action: "init" }) first before committing.`,
				};
			}
		}

		if (!isDepartmentWorktree(targetRecord)) {
			if (matchedTask?.readOnly) {
				return { ok: false, text: `Refused: task ${matchedTask.taskId} is read-only and cannot commit.` };
			}
			if (matchedTask && (matchedTask.state !== "active" || matchedTask.reportedDone)) {
				return {
					ok: false,
					text: `Refused: task ${matchedTask.taskId} is ${matchedTask.reportedDone ? "already delivered and frozen awaiting review" : matchedTask.state}; commits are only allowed while the task is active.`,
				};
			}
			const otherHolders = host.worktrees.holdersOfDir(targetRecord.path).filter((m) => m !== actor.name);
			if (otherHolders.length > 0) {
				return {
					ok: false,
					text: `Refused: worktree ${targetRecord.taskId} currently has active resident holder(s) (${otherHolders.join(", ")}); wait for them to deliver before committing.`,
				};
			}
		}

		const writeScope = !isDepartmentWorktree(targetRecord) ? matchedTask?.brief?.writeScope : undefined;
		const validateFiles =
			writeScope && writeScope.length > 0
				? (files: readonly string[], wtPath: string): string | undefined => {
						for (const file of files) {
							const violated = findWriteScopeViolationPath(file, wtPath, writeScope, host.cwd);
							if (violated) return formatWriteScopeBlockReason(violated, writeScope);
						}
						return undefined;
					}
				: undefined;
		const rebindTaskIds = [matchedTask?.taskId, matchedTask?.workflowId].filter((id): id is string => Boolean(id));
		let effectiveCommitMsg = commitMsg;
		if (isDepartmentWorktree(targetRecord) && extractUnitTrailers(commitMsg).length === 0) {
			const activeUnitIds = new Set(
				ownOpen
					.filter((t) => t.state === "active" && !t.reportedDone && !t.readOnly)
					.map((t) => t.workflowId ?? t.taskId)
					.filter((id): id is string => Boolean(id)),
			);
			if (activeUnitIds.size === 1) {
				const [soleUnitId] = activeUnitIds;
				if (soleUnitId) {
					effectiveCommitMsg = `${commitMsg}\n\n${ORDON_UNIT_TRAILER}: ${soleUnitId}`;
				}
			}
		}
		const committed = host.commitWorktree(targetRecord.taskId, effectiveCommitMsg, {
			...(event.files !== undefined ? { files: event.files } : {}),
			...(validateFiles ? { validateFiles } : {}),
			...(rebindTaskIds.length > 0 ? { rebindTaskIds } : {}),
		});
		return {
			ok: committed.ok,
			text: modelText(committed),
			details: {
				action: "commit",
				taskId: targetRecord.taskId,
				...(committed.branch ? { branch: committed.branch } : {}),
				...(committed.commit ? { commit: committed.commit } : {}),
				...(committed.fullCommit ? { fullCommit: committed.fullCommit } : {}),
				...(committed.filesCommitted ? { filesCommitted: committed.filesCommitted } : {}),
				...(committed.remainingDirty ? { remainingDirty: committed.remainingDirty } : {}),
				...(committed.mergeCompleted ? { mergeCompleted: true } : {}),
			},
		};
	}
	if (event.action === "sync") {
		const actorScope = computeActorReadScope(team, actor.name, "manager");
		let wfLedger: ReturnType<typeof readWorkflowLedgerStrict>;
		try {
			wfLedger = readWorkflowLedgerStrict(host.paths);
		} catch (error) {
			return {
				ok: false,
				text: `Refused: cannot verify worktree sync ownership because workflows.json is unreadable (${error instanceof Error ? error.message : String(error)}).`,
			};
		}
		const resolveSyncTarget = (
			rawId: string,
		): { ok: true; record: WorktreeRecord } | { ok: false; text: string } => {
			const rec = host.worktreeOf(rawId);
			if (!rec) return { ok: false, text: `worktree not found: ${rawId}` };
			if (isDepartmentWorktree(rec)) {
				if (rec.department === dept) return { ok: true, record: rec };
				return {
					ok: false,
					text: `Refused: worktree sync can only sync your own department "${dept}" main branch or workflows you own.`,
				};
			}
			if (isScratchWorktree(rec)) {
				return {
					ok: false,
					text: `Refused: worktree sync only supports workflow (wf-*) and department (dept-*) worktrees, not scratch worktree ${rawId}.`,
				};
			}
			const wf = ownWorkflow(wfLedger, rawId);
			if (wf) {
				if (actorScope.canOwnWorkflow(wf)) return { ok: true, record: rec };
				return {
					ok: false,
					text: `Refused: workflow "${rawId}" belongs to ${wf.owner}${wf.ownerDepartment ? ` (${wf.ownerDepartment})` : ""}; you may only sync workflows owned by your department "${dept}".`,
				};
			}
			const wtDept = host.resolveWorktreeDepartment(rec);
			const taskRec = host.assignedTasks.get(rec.taskId);
			if (
				(wtDept && (wtDept === dept || actingSuperiorOfDepartment(team, wtDept) === actor.name)) ||
				taskRec?.assigner === actor.name
			) {
				return { ok: true, record: rec };
			}
			return {
				ok: false,
				text: `Refused: worktree "${rawId}" is outside your department "${dept}" authority.`,
			};
		};

		if (event.taskIds?.length) {
			if (event.abort === true) {
				return { ok: false, text: "Refused: worktree sync abort: true only accepts a single id (not batch ids)." };
			}
			if (event.onConflict === "keep") {
				return {
					ok: false,
					text: 'Refused: batch worktree sync (ids) always rolls back conflicts cleanly; pass a single id to use onConflict: "keep".',
				};
			}
			const results: Array<{
				taskId: string;
				ok: boolean;
				alreadyUpToDate?: boolean;
				conflictAborted?: boolean;
				conflicting?: string[];
				message: string;
			}> = [];
			for (const id of event.taskIds) {
				const cleanId = id.trim();
				if (!cleanId) continue;
				const checked = resolveSyncTarget(cleanId);
				if (!checked.ok) {
					results.push({ taskId: cleanId, ok: false, message: checked.text });
					continue;
				}
				const synced = host.syncWorktree(checked.record.taskId, { onConflict: "abort" });
				results.push({
					taskId: checked.record.taskId,
					ok: synced.ok,
					...(synced.alreadyUpToDate !== undefined ? { alreadyUpToDate: synced.alreadyUpToDate } : {}),
					...(synced.conflictAborted ? { conflictAborted: true } : {}),
					...(synced.conflicting?.length ? { conflicting: synced.conflicting } : {}),
					message: synced.message,
				});
			}
			const succeeded = results.filter((r) => r.ok).length;
			const failed = results.length - succeeded;
			const lines = [
				`Batch worktree sync: ${succeeded}/${results.length} ok${failed > 0 ? `, ${failed} failed` : ""}`,
				...results.map((r, idx) => {
					const tag = r.ok ? (r.alreadyUpToDate ? "UP-TO-DATE" : "SYNCED") : r.conflictAborted ? "CONFLICT" : "FAILED";
					return `- [${idx + 1}] ${tag} ${r.taskId} · ${r.message}`;
				}),
			];
			return {
				ok: failed === 0,
				text: lines.join("\n"),
				details: { ids: event.taskIds, succeeded, failed, results },
			};
		}

		const targetId = event.taskId?.trim();
		let targetWt: WorktreeRecord | undefined;
		if (targetId) {
			const checked = resolveSyncTarget(targetId);
			if (!checked.ok) return { ok: false, text: checked.text };
			targetWt = checked.record;
		} else {
			targetWt = host.departmentWorktreeOf(dept);
			if (!targetWt) {
				return {
					ok: false,
					text: `Department "${dept}" has no main branch yet, so there is nothing to sync (call worktree({ action: "init" }) first if you need to write code).`,
				};
			}
		}
		const synced = host.syncWorktree(targetWt.taskId, {
			...(event.onConflict ? { onConflict: event.onConflict } : {}),
			...(event.abort === true ? { abort: true } : {}),
		});
		return {
			ok: synced.ok,
			text: synced.message,
			details: {
				taskId: targetWt.taskId,
				...(synced.alreadyUpToDate !== undefined ? { alreadyUpToDate: synced.alreadyUpToDate } : {}),
				...(synced.aborted ? { aborted: true } : {}),
				...(synced.conflictAborted ? { conflictAborted: true } : {}),
				...(synced.conflictKept ? { conflictKept: true } : {}),
				...(synced.conflicting?.length ? { conflicting: synced.conflicting } : {}),
				...(synced.fromBranch ? { fromBranch: synced.fromBranch } : {}),
				...(synced.commit ? { commit: synced.commit } : {}),
			},
		};
	}
	if (event.action === "list") {
		const own = host.worktreeList().filter((record) => {
			if (isSnapshotWorktree(record) && record.owner === actor.name) return true;
			const wtDept = host.resolveWorktreeDepartment(record);
			if (wtDept && (isSameOrDirectChildDepartment(team, wtDept, dept) || actingSuperiorOfDepartment(team, wtDept) === actor.name)) {
				return true;
			}
			if (!isDepartmentWorktree(record)) {
				const taskRec = host.assignedTasks.get(record.taskId);
				if (taskRec && taskRec.assigner === actor.name) return true;
			}
			return false;
		});
		if (own.length === 0) {
			return { ok: true, text: `Your department "${dept}" and its direct child departments currently have no isolated worktrees.`, details: { count: 0 } };
		}
		const lines = own.map((r) => {
			const delivery = inspectWorktreeDeliveryState(r);
			const tag = `[${delivery.badge}]`;
			const wtDept = host.resolveWorktreeDepartment(r);
			const kindTag = isDepartmentWorktree(r)
				? " [department main branch]"
				: isSnapshotWorktree(r)
					? " [integration snapshot]"
					: isScratchWorktree(r)
						? ` [experimental scratch${r.ownerTaskId ? ` for ${r.ownerTaskId}` : ""}]`
						: "";
			const deptTag = wtDept && wtDept !== dept ? ` [${wtDept}]` : "";
			return `${r.taskId}${kindTag}${deptTag}  ${r.branch || "(detached)"}  base ${r.base || "unknown"}  ${tag}  ${r.path}`;
		});
		return {
			ok: true,
			text: `Isolated worktrees of department "${dept}" (${own.length} total):\n${lines.join("\n")}`,
			details: { count: own.length },
		};
	}
	if (event.action === "prune") {
		const result = host.pruneWorktrees({
			filter: (record) => {
				if (isSnapshotWorktree(record) && record.owner === actor.name) return true;
				const wtDept = host.resolveWorktreeDepartment(record);
				return Boolean(
					wtDept && (isSameOrDirectChildDepartment(team, wtDept, dept) || actingSuperiorOfDepartment(team, wtDept) === actor.name),
				);
			},
			pruneOrphanBranches: false,
		});
		return { ok: result.ok, text: modelText(result) };
	}
	const rawEvent = event as Record<string, unknown>;
	if (rawEvent.finish !== undefined || rawEvent.items !== undefined) {
		return {
			ok: false,
			text: 'Refused: worktree no longer accepts "finish" or "items"; use finish_wf({ wfId / items, merge: true }) to merge and settle workflows.',
		};
	}
	if (event.taskId !== undefined && event.taskIds !== undefined) {
		return { ok: false, text: "Refused: worktree cannot combine taskId and taskIds in the same call; pick one." };
	}

	const inspectSingleManagerWorktree = (
		taskId: string,
		detail: "summary" | "full",
		showOpts?: Pick<WorktreeEvent, "files" | "include" | "offset" | "limit">,
	): { ok: boolean; text: string } => {
		const record = host.worktreeList().find((r) => r.taskId === taskId);
		if (!record) return { ok: false, text: `Task ${taskId} has no isolated checkout` };
		const wtDept = host.resolveWorktreeDepartment(record);
		const targetVerdict = authorize(team, {
			from: actor.name,
			action: "worktree",
			department: wtDept,
		});
		const transferredAssignedTask = Boolean(
			!isDepartmentWorktree(record) && host.assignedTasks.get(record.taskId)?.assigner === actor.name,
		);
		const ownSnapshot = isSnapshotWorktree(record) && record.owner === actor.name;
		if (!targetVerdict.ok && !transferredAssignedTask && !ownSnapshot) {
			return { ok: false, text: targetVerdict.reason ?? "worktree refused" };
		}
		const inspected = host.inspectWorktree(taskId, {
			detail,
			...(showOpts?.files !== undefined ? { files: showOpts.files } : {}),
			...(showOpts?.include !== undefined ? { include: showOpts.include } : {}),
			...(showOpts?.offset !== undefined ? { offset: showOpts.offset } : {}),
			...(showOpts?.limit !== undefined ? { limit: showOpts.limit } : {}),
		});
		const text = detail === "full" && inspected.diff ? `${inspected.message}\n\n${inspected.diff}` : inspected.message;
		return { ok: inspected.ok, text };
	};

	if (event.action !== "show" && event.integration !== undefined) {
		return { ok: false, text: 'Refused: integration preview is only supported with action: "show".' };
	}

	if (event.action === "snapshot") {
		const ids =
			event.taskIds !== undefined
				? [...new Set(event.taskIds.map((id) => String(id ?? "").trim()).filter(Boolean))]
				: event.taskId?.trim()
					? [event.taskId.trim()]
					: [];
		if (ids.length === 0) {
			return { ok: false, text: 'worktree snapshot requires taskId or taskIds (use action: "list" to see them first).' };
		}
		const allWorktrees = host.worktreeList();
		const errors = new Map<string, string>();
		for (const id of ids) {
			const record = allWorktrees.find((r) => r.taskId === id);
			if (!record) {
				errors.set(id, `Task ${id} has no isolated checkout`);
				continue;
			}
			const wtDept = host.resolveWorktreeDepartment(record);
			const targetVerdict = authorize(team, {
				from: actor.name,
				action: "worktree",
				department: wtDept,
			});
			const transferredAssignedTask = Boolean(
				!isDepartmentWorktree(record) && host.assignedTasks.get(record.taskId)?.assigner === actor.name,
			);
			if (!targetVerdict.ok && !transferredAssignedTask) {
				errors.set(id, targetVerdict.reason ?? "worktree refused");
			}
		}
		if (event.units !== undefined && event.strategy !== undefined && event.strategy !== "linear") {
			return {
				ok: false,
				text: 'Refused: worktree snapshot with units requires strategy: "linear" (or omit strategy).',
			};
		}
		// No forced targetDir/strategy: the coordinator resolves each input record's real merge target
		// (parentPath → nested parent department/pipeline worktree with --no-ff, otherwise root with squash),
		// exactly as the real merge does; mixed targets fail closed and nested explicit squash is refused.
		const authorizedSnapIds = ids.filter((id) => !errors.has(id));
		if (authorizedSnapIds.length > 0) {
			await host.prewarmDepartmentWorktreesAsync?.(authorizedSnapIds, { primeDirtyMemo: false });
		}
		const snap = host.createIntegrationSnapshot(ids, {
			owner: actor.name,
			department: dept,
			...(event.strategy ? { strategy: event.strategy } : {}),
			...(event.units !== undefined ? { units: event.units } : {}),
			...(errors.size > 0 ? { errors } : {}),
		});
		return {
			ok: snap.ok,
			text: snap.message,
			details: {
				action: "snapshot",
				verdict: snap.preview.verdict,
				mode: snap.preview.mode,
				taskIds: ids,
				baseBranch: snap.preview.baseBranch,
				...(snap.preview.baseHead ? { baseHead: snap.preview.baseHead } : {}),
				...(snap.record
					? {
							snapshotId: snap.record.taskId,
							path: snap.record.path,
							treeSha: snap.record.snapshotMeta?.treeSha,
							resultTree: snap.record.snapshotMeta?.treeSha,
							commits:
								snap.preview.mode === "linear"
									? (snap.record.snapshotMeta?.inputs.length ?? 0)
									: 1,
							inputs: snap.record.snapshotMeta?.inputs,
						}
					: {}),
				...(snap.evictedSnapshotId ? { evictedSnapshotId: snap.evictedSnapshotId } : {}),
				conflicts: snap.preview.heldBack,
				cleanOrder: snap.preview.cleanOrder,
				heldBack: snap.preview.heldBack,
			},
		};
	}

	if (event.action === "show") {
		if (event.integration === true) {
			if (
				event.detail !== undefined ||
				event.files !== undefined ||
				event.include !== undefined ||
				event.offset !== undefined ||
				event.limit !== undefined
			) {
				return {
					ok: false,
					text: "Refused: worktree show integration preview cannot be combined with detail, files, include, offset, or limit.",
				};
			}
			if (event.taskId !== undefined && event.taskIds !== undefined) {
				return { ok: false, text: "Refused: worktree show cannot combine taskId and taskIds in the same call." };
			}
			const ids =
				event.taskIds !== undefined
					? [...new Set(event.taskIds.map((id) => String(id ?? "").trim()).filter(Boolean))]
					: event.taskId?.trim()
						? [event.taskId.trim()]
						: [];
			if (ids.length === 0) {
				return { ok: false, text: "worktree show with integration: true requires taskId or taskIds." };
			}
			const allWorktrees = host.worktreeList();
			const errors = new Map<string, string>();
			for (const id of ids) {
				const record = allWorktrees.find((r) => r.taskId === id);
				if (!record) {
					errors.set(id, `Task ${id} has no isolated checkout`);
					continue;
				}
				const wtDept = host.resolveWorktreeDepartment(record);
				const targetVerdict = authorize(team, {
					from: actor.name,
					action: "worktree",
					department: wtDept,
				});
				const transferredAssignedTask = Boolean(
					!isDepartmentWorktree(record) && host.assignedTasks.get(record.taskId)?.assigner === actor.name,
				);
				if (!targetVerdict.ok && !transferredAssignedTask) {
					errors.set(id, targetVerdict.reason ?? "worktree refused");
				}
			}
			if (event.units !== undefined && event.strategy !== undefined && event.strategy !== "linear") {
				return {
					ok: false,
					text: 'Refused: worktree show integration preview with units requires strategy: "linear" (or omit strategy).',
				};
			}
			// Same source of truth as snapshot/real merge: no forced sender-department targetDir or derived strategy;
			// the coordinator resolves each record's parentPath/root target and nested no-ff rule.
			const authorizedPreviewIds = ids.filter((id) => !errors.has(id));
			if (authorizedPreviewIds.length > 0) {
				await host.prewarmDepartmentWorktreesAsync?.(authorizedPreviewIds, { primeDirtyMemo: false });
			}
			const preview = host.previewWorktreeIntegration(ids, {
				...(event.strategy ? { strategy: event.strategy } : {}),
				...(event.units !== undefined ? { units: event.units } : {}),
				...(errors.size > 0 ? { errors } : {}),
			});
			return {
				ok: preview.ok,
				text: preview.text,
				details: {
					action: "show",
					integration: true,
					verdict: preview.verdict,
					mode: preview.mode,
					taskIds: ids,
					baseBranch: preview.baseBranch,
					...(preview.baseHead ? { baseHead: preview.baseHead } : {}),
					sequence: preview.sequence,
					cleanOrder: preview.cleanOrder,
					heldBack: preview.heldBack,
				},
			};
		}
		if (event.taskIds !== undefined) {
			if (event.files !== undefined || event.offset !== undefined || event.limit !== undefined) {
				return { ok: false, text: "Refused: files, offset, and limit are only supported with single taskId (not batch taskIds); batch show supports detail and include." };
			}
			const ids = [...new Set(event.taskIds.map((id) => String(id ?? "").trim()).filter(Boolean))];
			if (ids.length === 0) {
				return { ok: false, text: "worktree show taskIds must contain at least one non-empty taskId." };
			}
			const canPrewarmDeptId = (id: string): boolean => {
				const rec = host.worktreeList().find((r) => r.taskId === id);
				if (!rec || !isDepartmentWorktree(rec)) return false;
				const wtDept = host.resolveWorktreeDepartment(rec);
				return authorize(team, { from: actor.name, action: "worktree", department: wtDept }).ok;
			};
			const prewarmIds = ids.filter(canPrewarmDeptId);
			if (prewarmIds.length > 0) {
				await host.prewarmDepartmentWorktreesAsync?.(prewarmIds, { primeDirtyMemo: true });
			}
			const detail = event.detail ?? "summary";
			const results = ids.map((id) => ({
				taskId: id,
				...inspectSingleManagerWorktree(id, detail, {
					...(event.include !== undefined ? { include: event.include } : {}),
				}),
			}));
			const succeeded = results.filter((r) => r.ok).length;
			const failed = results.length - succeeded;
			const sections = results.map(
				(r, idx) => `=== [${idx + 1}/${results.length}] ${r.taskId} (${r.ok ? "OK" : "FAILED"}) ===\n${r.text}`,
			);
			return {
				ok: failed === 0,
				text: `Batch worktree show: ${succeeded}/${results.length} ok${failed > 0 ? `, ${failed} failed` : ""} (detail=${detail})\n\n${sections.join("\n\n")}`,
				details: { action: "show", detail, taskIds: ids, succeeded, failed, results },
			};
		}
		const taskId = event.taskId?.trim();
		if (!taskId) return { ok: false, text: "worktree show requires a taskId or taskIds" };
		const singleRec = host.worktreeList().find((r) => r.taskId === taskId);
		if (
			singleRec &&
			isDepartmentWorktree(singleRec) &&
			authorize(team, {
				from: actor.name,
				action: "worktree",
				department: host.resolveWorktreeDepartment(singleRec),
			}).ok
		) {
			await host.prewarmDepartmentWorktreesAsync?.([taskId], { primeDirtyMemo: true });
		}
		return inspectSingleManagerWorktree(taskId, event.detail ?? "full", {
			...(event.files !== undefined ? { files: event.files } : {}),
			...(event.include !== undefined ? { include: event.include } : {}),
			...(event.offset !== undefined ? { offset: event.offset } : {}),
			...(event.limit !== undefined ? { limit: event.limit } : {}),
		});
	}

	if (event.action === "merge") {
		if (event.taskIds !== undefined) {
			return {
				ok: false,
				text: "Refused: worktree merge only accepts a single taskId or snapshotId (for sub-department branches); use finish_wf({ items, merge: true }) to batch-merge workflows.",
			};
		}
		const snapshotParam = event.snapshotId?.trim() || undefined;
		const taskId = snapshotParam ?? event.taskId?.trim();
		if (!taskId) {
			return {
				ok: false,
				text: "worktree merge requires taskId or snapshotId (for sub-department branches; use finish_wf for wf-* pipelines)",
			};
		}
		const wfOwned = workflowWorktreeOwnershipBlockReason(host.paths, taskId);
		if (wfOwned) return { ok: false, text: wfOwned };
		const record = host.worktreeList().find((r) => r.taskId === taskId);
		if (!record) return { ok: false, text: `Task ${taskId} has no isolated checkout` };
		const wtDept = host.resolveWorktreeDepartment(record);
		const targetVerdict = authorize(team, {
			from: actor.name,
			action: "worktree",
			department: wtDept,
		});
		const transferredAssignedTask = Boolean(
			!isDepartmentWorktree(record) && host.assignedTasks.get(record.taskId)?.assigner === actor.name,
		);
		const ownSnapshot = isSnapshotWorktree(record) && record.owner === actor.name;
		if (!targetVerdict.ok && !transferredAssignedTask && !ownSnapshot) {
			return { ok: false, text: targetVerdict.reason ?? "worktree refused" };
		}
		if (isScratchWorktree(record)) {
			return {
				ok: false,
				text: `Refused: ${record.taskId} is an experimental scratch worktree and cannot be merged directly; ask the worker to move desired changes into their task worktree, or drop the scratch worktree.`,
			};
		}
		const deptWt = host.departmentWorktreeOf(dept);
		if (isSnapshotWorktree(record)) {
			if (event.strategy !== undefined || event.units !== undefined || event.commit !== undefined) {
				return {
					ok: false,
					text: "Refused: merging via a verified snapshot already locks strategy and units; omit strategy, units, and commit (optional keepWorktree is supported).",
				};
			}
			const meta = record.snapshotMeta;
			const sourceDeptId =
				meta?.mode === "linear"
					? meta.subjectId
					: meta && meta.inputs.length === 1
						? meta.inputs[0]?.id
						: undefined;
			const sourceRec = sourceDeptId ? host.worktreeOf(sourceDeptId) : undefined;
			if (!sourceRec || !isDepartmentWorktree(sourceRec)) {
				return {
					ok: false,
					text: `Refused: ${record.taskId} is a workflow integration snapshot rather than a sub-department branch snapshot; merge the source workflows via finish_wf and drop the snapshot.`,
				};
			}
			const sourceDept = host.resolveWorktreeDepartment(sourceRec);
			const sourceVerdict = authorize(team, {
				from: actor.name,
				action: "worktree",
				department: sourceDept,
			});
			if (!sourceVerdict.ok) {
				return { ok: false, text: sourceVerdict.reason ?? "worktree refused" };
			}
			if (sourceRec.department === dept) {
				return {
					ok: false,
					text: `Refused: you cannot merge your own department main branch ${sourceRec.branch} into a parent main branch yourself; keep the work and call deliver for the superior to accept and merge.`,
				};
			}
			if (!deptWt) {
				return {
					ok: false,
					text: `Refused: department "${dept}" has no main branch yet, so ${record.taskId} cannot be merged inside the department (if its base is the root main branch, hand the merge to a superior).`,
				};
			}
			if (sourceRec.base !== deptWt.branch) {
				return {
					ok: false,
					text: `Refused: the base of ${sourceRec.taskId} is ${sourceRec.base || "unknown"}, not the "${dept}" department main branch ${deptWt.branch}; merging a parent main branch would overstep your authority, so it was refused — hand it to the owner of that base.`,
				};
			}
			const merged = await host.mergeDepartmentSnapshot(record.taskId, {
				targetDir: deptWt.path,
				requester: actor.name,
				...(event.keepWorktree === true ? { keepWorktree: true } : {}),
			});
			return {
				ok: merged.ok,
				text: merged.message,
				details: {
					action: "merge",
					snapshotId: merged.snapshotId,
					...(merged.sourceId ? { sourceId: merged.sourceId, taskId: merged.sourceId } : { taskId }),
					...(merged.strategy ? { strategy: merged.strategy } : {}),
					...(merged.baseHead ? { baseHead: merged.baseHead } : {}),
					...(merged.resultTree ? { resultTree: merged.resultTree } : {}),
					...(merged.commits !== undefined ? { commits: merged.commits } : {}),
					landedUnits: merged.landedUnits,
					heldBackUnits: merged.heldBackUnits,
					keepWorktree: merged.keepWorktree,
					...(merged.snapshotCleaned !== undefined ? { snapshotCleaned: merged.snapshotCleaned } : {}),
					...(merged.provenance ? { provenance: merged.provenance } : {}),
				},
			};
		}
		if (isDepartmentWorktree(record) && record.department === dept) {
			return {
				ok: false,
				text: `Refused: you cannot merge your own department main branch ${record.branch} into a parent main branch yourself; keep the work and call deliver for the superior to accept and merge.`,
			};
		}
		if (!deptWt) {
			return {
				ok: false,
				text: `Refused: department "${dept}" has no main branch yet, so ${taskId} cannot be merged inside the department (if its base is the root main branch, hand the merge to a superior).`,
			};
		}
		if (record.base !== deptWt.branch) {
			return {
				ok: false,
				text: `Refused: the base of ${taskId} is ${record.base || "unknown"}, not the "${dept}" department main branch ${deptWt.branch}; merging a parent main branch would overstep your authority, so it was refused — hand it to the owner of that base.`,
			};
		}
		const keepWorktree = event.keepWorktree === true;
		const commit = event.commit?.trim() || undefined;
		const wantsLinear = event.strategy === "linear" || event.units !== undefined;
		if (wantsLinear) {
			if (event.strategy !== undefined && event.strategy !== "linear") {
				return {
					ok: false,
					text: 'Refused: worktree merge units requires strategy: "linear" (or omit strategy); cannot combine units with squash or no-ff.',
				};
			}
			if (commit) {
				return { ok: false, text: 'Refused: worktree merge cannot combine strategy="linear"/units with commit.' };
			}
			const merged = await host.linearMergeDepartmentWorktree(taskId, {
				targetDir: deptWt.path,
				requester: actor.name,
				...(event.units !== undefined ? { units: event.units } : {}),
				...(keepWorktree ? { keepWorktree: true } : {}),
			});
			return {
				ok: merged.ok,
				text: merged.message,
				details: {
					action: "merge",
					strategy: "linear",
					taskId,
					landedUnits: merged.landedUnits,
					heldBackUnits: merged.heldBackUnits,
					keepWorktree: merged.keepWorktree,
				},
			};
		}
		const merged = await host.settleWorktree(taskId, "merge", {
			targetDir: deptWt.path,
			requester: actor.name,
			...(keepWorktree ? { keepWorktree: true } : {}),
			...(commit ? { commit } : {}),
		});
		return { ok: merged.ok, text: modelText(merged) };
	}

	const dropSingleManagerWorktree = async (taskId: string): Promise<{ ok: boolean; text: string }> => {
		const wfOwned = workflowWorktreeOwnershipBlockReason(host.paths, taskId);
		if (wfOwned) return { ok: false, text: wfOwned };
		const record = host.worktreeList().find((r) => r.taskId === taskId);
		if (!record) return { ok: false, text: `Task ${taskId} has no isolated checkout` };
		const wtDept = host.resolveWorktreeDepartment(record);
		const targetVerdict = authorize(team, {
			from: actor.name,
			action: "worktree",
			department: wtDept,
		});
		const ownSnapshot = isSnapshotWorktree(record) && record.owner === actor.name;
		if (!targetVerdict.ok && !ownSnapshot) {
			return { ok: false, text: targetVerdict.reason ?? "worktree refused" };
		}
		if (isDepartmentWorktree(record) && record.department === dept) {
			return {
				ok: false,
				text: `Refused: you cannot drop your own department main-branch worktree ${record.taskId} while your session is running; to clean up, finish this department's tasks and hand acceptance/merge or drop to a superior.`,
			};
		}
		const dropped = await host.settleWorktree(taskId, "drop", isScratchWorktree(record) ? { force: true } : undefined);
		return { ok: dropped.ok, text: modelText(dropped) };
	};
	if (event.taskIds !== undefined) {
		const ids = [...new Set(event.taskIds.map((id) => String(id ?? "").trim()).filter(Boolean))];
		if (ids.length === 0) return { ok: false, text: "worktree drop taskIds must contain at least one non-empty taskId." };
		const results: Array<{ taskId: string; ok: boolean; message: string }> = [];
		for (const id of ids) {
			const res = await dropSingleManagerWorktree(id);
			results.push({ taskId: id, ok: res.ok, message: res.text });
		}
		const succeeded = results.filter((r) => r.ok).length;
		const failed = results.length - succeeded;
		const lines = [
			`Batch worktree drop: ${succeeded}/${results.length} succeeded${failed > 0 ? `, ${failed} failed` : ""}`,
			...results.map((r, idx) => `- [${idx + 1}] ${r.ok ? "OK" : "FAILED"} ${r.taskId} · ${r.message}`),
		];
		return {
			ok: failed === 0,
			text: lines.join("\n"),
			details: { action: "drop", taskIds: ids, succeeded, failed, results },
		};
	}
	const taskId = event.taskId?.trim();
	if (!taskId) return { ok: false, text: "worktree drop requires a taskId or taskIds" };
	return dropSingleManagerWorktree(taskId);
}

export async function handleMemberWorktreeForHost(
	host: RuntimeHost,
	hooks: Pick<MemberRpcHooks, "replyToManager">,
	actor: MemberIdentity,
	event: WorktreeEvent,
): Promise<void> {
	const out = await executeMemberWorktree(host, actor, event);
	if (!out.stale) await hooks.replyToManager(actor, out.text);
}

async function executeMemberDept(
	host: RuntimeHost,
	actor: MemberIdentity,
	event: DeptEvent,
): Promise<MemberRpcReply & { stale?: boolean }> {
	const team = host.reload();
	const sender = team.members[actor.name];
	if (!sender || sender.name === "boss" || (sender.generation ?? 1) !== actor.generation) {
		return { ok: false, text: "Member session has expired or its generation is stale", stale: true };
	}
	const verdict = authorize(team, { from: actor.name, action: "dept" });
	if (!verdict.ok) {
		return { ok: false, text: verdict.reason ?? "dept refused" };
	}
	if ((event as Record<string, unknown>).hireManager !== undefined) {
		return {
			ok: false,
			text: 'Refused: dept only operates on seated members and no longer accepts "hireManager"; use hire({ departments: [{ name, manager: {...}, existingMembers: [...] }] }) to create a sub-department with a new manager.',
		};
	}
	if (event.action === "create") {
		const deptName = (event.name ?? event.department ?? "").trim();
		const manager = (event.manager ?? "").trim();
		if (!deptName || !manager) {
			return {
				ok: false,
				text: "dept create requires a child department name (name) and a seated manager (to hire a new sub-manager, use hire({ departments: [{ name, manager: {...}, existingMembers: [...] }] }))",
			};
		}
		const result = await host.createDepartment(deptName, manager, {
			parent: sender.department,
			members: event.members,
			actor: actor.name,
			...(event.temporary !== undefined ? { temporary: event.temporary } : {}),
		});
		const text = result.ok
			? appendCompactCapacityLine(result.message, host.formatCapacityLine?.(actor.name) ?? "")
			: result.message;
		return { ok: result.ok, text, ...(result.department ? { details: { department: result.department } } : {}) };
	}
	if (event.action === "move") {
		const targetDept = (event.department ?? event.name ?? "").trim();
		const members = Array.isArray(event.members) ? event.members : [];
		if (!targetDept || members.length === 0) {
			return { ok: false, text: "dept move requires a target department (department) and a member list (members)" };
		}
		const result = await host.moveMembers(targetDept, members, { actor: actor.name });
		const raw = modelText(result);
		const text = result.ok ? appendCompactCapacityLine(raw, host.formatCapacityLine?.(actor.name) ?? "") : raw;
		return { ok: result.ok, text, ...(result.moved ? { details: { moved: result.moved } } : {}) };
	}
	if (event.action === "transfer") {
		const targetDept = (event.department ?? event.name ?? "").trim();
		const members = Array.isArray(event.members) ? event.members.map((m) => String(m ?? "").trim()).filter(Boolean) : [];
		const workflows = Array.isArray(event.workflows) ? event.workflows.map((w) => String(w ?? "").trim()).filter(Boolean) : [];
		if (!targetDept || (members.length === 0 && workflows.length === 0)) {
			return {
				ok: false,
				text: "dept transfer requires a direct child sub-department (department) and at least one member or workflow",
			};
		}
		const result = await host.transferToDepartment({
			department: targetDept,
			...(members.length > 0 ? { members } : {}),
			...(workflows.length > 0 ? { workflows } : {}),
			...(event.preview === true ? { preview: true } : {}),
			actor: actor.name,
		});
		const text =
			result.ok && !result.preview
				? appendCompactCapacityLine(result.message, host.formatCapacityLine?.(actor.name) ?? "")
				: result.message;
		return {
			ok: result.ok || result.preview === true,
			text,
			details: {
				department: result.department ?? targetDept,
				...(result.preview ? { preview: true } : {}),
				...(result.targetManager ? { targetManager: result.targetManager } : {}),
				...(result.movedMembers ? { movedMembers: result.movedMembers } : {}),
				...(result.transferredWorkflows ? { transferredWorkflows: result.transferredWorkflows } : {}),
				...(result.retargetedWorktrees ? { retargetedWorktrees: result.retargetedWorktrees } : {}),
				...(result.conflicts?.length ? { conflicts: result.conflicts } : {}),
			},
		};
	}
	if (event.action === "dissolve") {
		const targetDept = (event.department ?? event.name ?? "").trim();
		if (!targetDept) {
			return { ok: false, text: "dept dissolve requires the name (department) of a direct empty child department" };
		}
		const result = await host.dissolveEmptyDepartment(targetDept, { actor: actor.name });
		const text = result.ok
			? appendCompactCapacityLine(result.message, host.formatCapacityLine?.(actor.name) ?? "")
			: result.message;
		return { ok: result.ok, text, ...(result.department ? { details: { department: result.department } } : {}) };
	}
	const targetDept = (event.department ?? event.name ?? "").trim();
	const manager = (event.manager ?? "").trim();
	if (!targetDept || !manager) {
		return { ok: false, text: "dept lead requires a direct child department (department) and a new manager" };
	}
	const result = await host.appointManager(targetDept, manager, { actor: actor.name });
	const text = result.ok
		? appendCompactCapacityLine(result.message, host.formatCapacityLine?.(actor.name) ?? "")
		: result.message;
	return { ok: result.ok, text, details: { department: targetDept } };
}

export async function handleMemberDeptForHost(
	host: RuntimeHost,
	hooks: Pick<MemberRpcHooks, "replyToManager">,
	actor: MemberIdentity,
	event: DeptEvent,
): Promise<void> {
	const out = await executeMemberDept(host, actor, event);
	if (!out.stale) await hooks.replyToManager(actor, out.text);
}

export async function executeDelegateForHost(
	host: RuntimeHost,
	actor: MemberIdentity,
	event: DelegateEvent,
	options?: { fromRpc?: boolean },
): Promise<MemberRpcReply & { stale?: boolean }> {
	const team = host.reload();
	const manager = team.members[actor.name];
	if (!manager || manager.name === "boss" || (manager.generation ?? 1) !== actor.generation) {
		return { ok: false, text: "Member session has expired or its generation is stale", stale: true };
	}
	if (event.hire !== undefined && event.hire.length === 0) {
		return { ok: false, text: "Refused: hire cannot be an empty array; name at least one member." };
	}
	if (event.fire !== undefined && event.fire.length === 0) {
		return { ok: false, text: "Refused: fire cannot be an empty array; name at least one member to fire." };
	}
	if (event.hire?.length) {
		const department = manager.department;
		const hireInputs = event.hire.map((member) => {
			const targetDept = member.department?.trim() || department;
			const explicitParent = member.parentDepartment?.trim();
			const parentDepartment = explicitParent || (targetDept !== department ? department : undefined);
			return {
				name: member.name,
				...(member.codename !== undefined ? { codename: member.codename } : {}),
				...(member.persona !== undefined ? { persona: member.persona } : {}),
				...(member.cloneFrom !== undefined ? { cloneFrom: member.cloneFrom } : {}),
				...(member.cloneFocus !== undefined ? { cloneFocus: member.cloneFocus } : {}),
				...(member.temporary !== undefined ? { temporary: member.temporary } : {}),
				...(member.departmentTemporary !== undefined ? { departmentTemporary: member.departmentTemporary } : {}),
				role: (member.role as Role | undefined) ?? "worker",
				department: targetDept,
				...(parentDepartment ? { parentDepartment } : {}),
			};
		});
		const result =
			event.existingMoves?.length || event.poolAttachments?.length
				? await host.hireWithExistingMoves(
						hireInputs,
						event.existingMoves ?? [],
						{ ...actor, department },
						options?.fromRpc ? { nonBlockingApproval: true } : undefined,
						event.poolAttachments,
					)
				: await host.hire(
						hireInputs,
						{ ...actor, department },
						options?.fromRpc ? { nonBlockingApproval: true } : undefined,
					);
		if (result.status === "pending") {
			return {
				ok: false,
				text: result.message,
				details: { status: "pending", ...(result.requestId ? { approvalId: result.requestId } : {}) },
			};
		}
		const text =
			result.ok && result.status === "admitted"
				? appendCompactCapacityLine(result.message, host.formatCapacityLine?.(actor.name) ?? "")
				: result.message;
		return {
			ok: result.ok,
			text,
			...(result.ok ? { details: { members: result.members.map((m) => m.name), count: result.members.length } } : {}),
		};
	}
	if (event.fire?.length) {
		const targets = event.fire.map((name) => locate(team, name));
		for (const name of event.fire) {
			const verdict = authorize(team, { from: actor.name, action: "fire", target: name });
			if (!verdict.ok) {
				return { ok: false, text: verdict.reason ?? "fire refused" };
			}
		}
		const result = await host.fire(targets.map((target) => target!.name), actor.name);
		return { ok: result.ok, text: result.message };
	}
	return { ok: false, text: "Refused: use create_wf to dispatch workflows; delegate only accepts hire or fire." };
}

export async function handleDelegateForHost(
	host: RuntimeHost,
	hooks: Pick<MemberRpcHooks, "replyToManager">,
	actor: MemberIdentity,
	event: DelegateEvent,
): Promise<void> {
	try {
		const out = await executeDelegateForHost(host, actor, event);
		if (!out.stale) await hooks.replyToManager(actor, out.text);
	} catch (error) {
		await hooks.replyToManager(actor, `Request failed: ${(error as Error).message}`);
	}
}

export async function handleMemberRpcForHost(
	host: RuntimeHost,
	hooks: MemberRpcHooks,
	actor: MemberIdentity,
	request: Exclude<MemberRpcPayload, { kind: "note" | "bash_admit" }>,
): Promise<MemberRpcReply> {
	try {
		switch (request.kind) {
			case "deliver": {
				const member = host.reload().members[actor.name];
				if (!member) return { ok: false, text: `Deliverable refused: no member named ${actor.name} in this team.` };
				if (member.generation !== actor.generation) {
					return { ok: false, text: `Deliverable refused: generation ${actor.generation} is stale (the current generation is ${member.generation}); nothing was recorded.` };
				}
				const outcome = hooks.deliverDeliverable(member, request);
				if (!outcome.ok) return { ok: false, text: outcome.text, details: { ...(outcome.version !== undefined ? { version: outcome.version } : {}) } };
				return {
					ok: true,
					text: `Delivered v${outcome.version} (${outcome.bodyChars} chars, ${outcome.inline ? "inline" : "versioned file"}) for task ${request.taskId}${outcome.replayed ? " (the identical deliverable was already committed, so this was recognized as a retry and nothing was rewritten)" : ""}`,
					details: {
						version: outcome.version,
						bodyChars: outcome.bodyChars,
						inline: outcome.inline,
						...(outcome.closureMode ? { closureMode: outcome.closureMode } : {}),
						...(outcome.renumbered ? { renumbered: true, expectedVersion: outcome.expectedVersion } : {}),
						...(outcome.replayed ? { replayed: true } : {}),
					},
				};
			}
			case "talk": {
				const { stale: _s, ...reply } = await executeMemberTalk(host, actor, request);
				return reply;
			}
			case "create_wf": {
				const { stale: _s, ...reply } = await executeMemberCreateWf(host, actor, request);
				return reply;
			}
			case "update_wf": {
				const { stale: _s, ...reply } = await executeMemberUpdateWf(host, actor, request);
				return reply;
			}
			case "finish_wf": {
				const { stale: _s, ...reply } = await executeMemberFinishWf(host, actor, request);
				return reply;
			}
			case "board": {
				const { stale: _s, ...reply } = executeMemberBoard(host, actor, request);
				return reply;
			}
			case "worktree": {
				const { stale: _s, ...reply } = await executeMemberWorktree(host, actor, request, { fromRpc: true });
				return reply;
			}
			case "dept": {
				const { stale: _s, ...reply } = await executeMemberDept(host, actor, request);
				return reply;
			}
			case "pool": {
				const rawPoolReq = request as Record<string, unknown>;
				if (rawPoolReq.hire !== undefined) {
					return {
						ok: false,
						text: 'Refused: pool only manages seated members and no longer accepts "hire"; use hire({ pools: [{ name, role, temporary?, members: [...], existingMembers?: [...] }] }) to hire and bind a pool atomically.',
					};
				}
				const res = await host.handlePoolAction(
					actor.name,
					{
						action: request.action,
						...(request.name ? { name: request.name } : {}),
						...(request.role ? { role: request.role } : {}),
						...(request.members ? { members: request.members } : {}),
						...(request.temporary !== undefined ? { temporary: request.temporary } : {}),
						...(request.releaseMembers !== undefined ? { releaseMembers: request.releaseMembers } : {}),
					},
					{ actorGeneration: actor.generation },
				);
				return {
					ok: res.ok,
					text: res.message,
					details: {
						...(res.name ? { name: res.name } : {}),
						...(res.members ? { members: res.members } : {}),
					},
				};
			}
			case "delegate": {
				const { stale: _s, ...reply } = await executeDelegateForHost(host, actor, request, { fromRpc: true });
				return reply;
			}
			case "plan": {
				const { stale: _s, ...reply } = executeMemberPlan(host, actor, request);
				return reply;
			}
			case "bg_task": {
				const res = host.runBgTask(
					actor.name,
					{
						...(request.action ? { action: request.action } : {}),
						...(request.command !== undefined ? { command: request.command } : {}),
						...(request.id !== undefined ? { id: request.id } : {}),
						...(request.label !== undefined ? { label: request.label } : {}),
						...(request.wfId !== undefined ? { wfId: request.wfId } : {}),
						...(request.taskId !== undefined ? { taskId: request.taskId } : {}),
						...(request.snapshotId !== undefined ? { snapshotId: request.snapshotId } : {}),
						...(request.timeoutSeconds !== undefined ? { timeoutSeconds: request.timeoutSeconds } : {}),
						...(request.tailLines !== undefined ? { tailLines: request.tailLines } : {}),
					},
					actor.generation,
				);
				const resolvedAction =
					request.action ??
					(request.command?.trim()
						? "start"
						: host.reload().members[actor.name]?.role === "manager"
							? "list"
							: "status");
				return {
					ok: res.ok,
					text: res.text,
					details: {
						bgTaskAction: resolvedAction,
						...(res.task ? { checkId: res.task.id, bgTaskStatus: res.task.status } : {}),
						...(res.runningIds ? { runningIds: res.runningIds } : {}),
					},
				};
			}
		}
	} catch (error) {
		return { ok: false, text: `Request failed: ${(error as Error).message}` };
	}
}
