import { existsSync } from "node:fs";
import type { MemberRpcPayload, MemberRpcReply } from "../../rack/rack-protocol.js";
import { authorize, locate } from "../../team/authz.js";
import { actingSuperiorOfDepartment, departmentOf, isSameOrDirectChildDepartment } from "../../team/department.js";
import type { Member, Role } from "../../team/types.js";
import { applyBoardMutation, formatBoardWriteNote, hasBoardWriteArgs } from "../board-edit.js";
import { stripMessageZh, type MessageZh } from "../message-zh.js";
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
	inspectWorktreeValidity,
	isDepartmentWorktree,
	isScratchWorktree,
	pendingGitState,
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
		{ kind: "receipt", from: "steward", to: member.name, text: payload },
		{ silent },
	);
}

export async function replyToManagerForHost(host: RuntimeHost, actor: MemberIdentity, text: string): Promise<void> {
	const member = host.reload().members[actor.name];
	if (!member || host.stopped || host.stoppingMembers.has(actor.name) || member.generation !== actor.generation) return;
	const payload = messageFrom("steward", text);
	if (host.pausedTarget(member.name)) {
		const saved = persistManagerReceipt(host, member, payload, true);
		if (!saved) {
			// Silent handover returned false: keep the receipt in the member's own buffer so the next drain delivers it after resume,
			// mirroring the handoverWaitBarrier fallback instead of dropping it (or leaking it to boss).
			host.followUpBatcher.enqueue(
				member.name,
				{
					kind: "receipt",
					from: "steward",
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
	const res = await host.createWf(actor.name, params);
	return {
		ok: res.ok,
		text: res.message,
		details: {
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
	const res = await host.updateWf(actor.name, params);
	const warnBlock = res.ok && res.warnings?.length
		? `\n[Potential write overlap]\n${res.warnings.map((w) => `- ${w}`).join("\n")}`
		: "";
	const parallelBlock = res.ok && res.parallelNotes?.length
		? `\n[Same-file parallel (disjoint symbols)]\n${res.parallelNotes.map((n) => `- ${n}`).join("\n")}`
		: "";
	return {
		ok: res.ok,
		text: `${res.message}${warnBlock}${parallelBlock}`,
		details: {
			...(res.wfId ? { wfId: res.wfId } : {}),
			...(res.nodeId ? { nodeId: res.nodeId } : {}),
			...(res.taskId ? { taskId: res.taskId } : {}),
			...(res.target ? { target: res.target } : {}),
			...(res.codename ? { codename: res.codename } : {}),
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
	const res = await host.finishWf(actor.name, params);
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
	const isAdvanceOrClose =
		(event.advance !== undefined && event.advance !== false) ||
		(Array.isArray(event.steps) &&
			(event.steps.length === 0 || event.steps.every((s) => s.status === "done")));
	const explicitId = event.taskId?.trim() || undefined;
	if (explicitId) {
		const openHit = ownOpen.find((rec) => rec.taskId === explicitId);
		if (!openHit) {
			const pendingHit = ownTasks.find((rec) => rec.taskId === explicitId && rec.state === "pending_review");
			if (isAdvanceOrClose && pendingHit) {
				return {
					ok: true,
					text: "Plan already archived on deliver",
					details: {
						planStatus: "archived",
						taskId: explicitId,
						...(pendingHit.plan ? { note: pendingHit.plan.note, steps: pendingHit.plan.steps } : { steps: [] }),
					},
				};
			}
		}
	} else if (ownOpen.length === 0) {
		const pendingHit = ownTasks.find((rec) => rec.state === "pending_review");
		if (isAdvanceOrClose && pendingHit) {
			return {
				ok: true,
				text: "Plan already archived on deliver",
				details: {
					planStatus: "archived",
					taskId: pendingHit.taskId,
					...(pendingHit.plan ? { note: pendingHit.plan.note, steps: pendingHit.plan.steps } : { steps: [] }),
				},
			};
		}
	}
	const payload: Record<string, unknown> = {
		...(explicitId ? { taskId: explicitId } : {}),
		...(event.note !== undefined ? { note: event.note } : {}),
		...(event.advance !== undefined && event.advance !== false
			? { advance: event.advance }
			: { steps: event.steps }),
	};
	const result = host.updatePlan(actor.name, payload);
	if (!result.ok) {
		return { ok: false, text: result.message };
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
	if (isWrite) {
		const applied = applyBoardMutation(host.readDepartmentBoard(targetDept), event);
		if (!applied.ok) {
			return { ok: false, text: applied.message };
		}
		const path = host.writeDepartmentBoard(targetDept, applied.next);
		return {
			ok: true,
			text: `Updated the "${targetDept}" department board (${path}) ${formatBoardWriteNote(applied.next.length)}; members of this department and direct sub-department managers were notified.`,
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
			const validity = inspectWorktreeValidity(r);
			const tag = validity.valid ? `[valid: ${validity.reason}]` : `[invalid: ${validity.reason}]`;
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
		text: `Refused: workers may only use worktree actions list, show, create, or drop (got "${event.action}").`,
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
			text: 'Refused: managers use worktree({ action: "init" }) for the department main branch and create_task for isolated worker checkouts.',
		};
	}
	const dept = sender.department;
	if (event.action === "init") {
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
	if (event.action === "sync") {
		const targetId = event.taskId?.trim();
		const deptWt = targetId ? host.worktreeOf(targetId) : host.departmentWorktreeOf(dept);
		if (!deptWt) {
			return {
				ok: false,
				text: targetId
					? `worktree not found: ${targetId}`
					: `Department "${dept}" has no main branch yet, so there is nothing to sync (call worktree({ action: "init" }) first if you need to write code).`,
			};
		}
		if (!isDepartmentWorktree(deptWt) || deptWt.department !== dept) {
			return { ok: false, text: `Refused: worktree sync can only sync the main branch of your own department "${dept}".` };
		}
		const synced = host.syncWorktree(deptWt.taskId);
		return { ok: synced.ok, text: synced.message };
	}
	if (event.action === "list") {
		const own = host.worktreeList().filter((record) => {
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
			const validity = inspectWorktreeValidity(r);
			const tag = validity.valid ? `[valid: ${validity.reason}]` : `[invalid: ${validity.reason}]`;
			const wtDept = host.resolveWorktreeDepartment(r);
			const kindTag = isDepartmentWorktree(r)
				? " [department main branch]"
				: isScratchWorktree(r)
					? ` [experimental scratch${r.ownerTaskId ? ` for ${r.ownerTaskId}` : ""}]`
					: "";
			const deptTag = wtDept && wtDept !== dept ? ` [${wtDept}]` : "";
			return `${r.taskId}${kindTag}${deptTag}  ${r.branch || "(no branch)"}  base ${r.base || "unknown"}  ${tag}  ${r.path}`;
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
				const wtDept = host.resolveWorktreeDepartment(record);
				return Boolean(
					wtDept && (isSameOrDirectChildDepartment(team, wtDept, dept) || actingSuperiorOfDepartment(team, wtDept) === actor.name),
				);
			},
			pruneOrphanBranches: false,
		});
		return { ok: result.ok, text: modelText(result) };
	}
	if (event.finish === true && event.action !== "merge") {
		return { ok: false, text: 'Refused: finish=true is only supported with action: "merge".' };
	}
	if (event.items !== undefined && event.action !== "merge") {
		return { ok: false, text: 'Refused: items is only supported with action: "merge".' };
	}
	const selectorCount =
		(event.taskId !== undefined ? 1 : 0) +
		(event.taskIds !== undefined ? 1 : 0) +
		(event.items !== undefined ? 1 : 0);
	if (selectorCount > 1) {
		return { ok: false, text: "Refused: worktree cannot combine taskId, taskIds, and items in the same call; pick one." };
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
		if (!targetVerdict.ok && !transferredAssignedTask) {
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

	if (event.action === "show") {
		if (event.taskIds !== undefined) {
			if (event.files !== undefined || event.offset !== undefined || event.limit !== undefined) {
				return { ok: false, text: "Refused: files, offset, and limit are only supported with single taskId (not batch taskIds); batch show supports detail and include." };
			}
			const ids = [...new Set(event.taskIds.map((id) => String(id ?? "").trim()).filter(Boolean))];
			if (ids.length === 0) {
				return { ok: false, text: "worktree show taskIds must contain at least one non-empty taskId." };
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
		return inspectSingleManagerWorktree(taskId, event.detail ?? "full", {
			...(event.files !== undefined ? { files: event.files } : {}),
			...(event.include !== undefined ? { include: event.include } : {}),
			...(event.offset !== undefined ? { offset: event.offset } : {}),
			...(event.limit !== undefined ? { limit: event.limit } : {}),
		});
	}

	const mergeSingleManagerWorktree = async (
		entry: { taskId: string; keepWorktree?: boolean; commit?: string },
		finish: boolean,
	): Promise<{ ok: boolean; text: string; finished: boolean; leftConflict: boolean }> => {
		const taskId = entry.taskId.trim();
		if (!taskId) return { ok: false, text: "worktree merge item requires a non-empty taskId", finished: false, leftConflict: false };
		const keepWorktree = entry.keepWorktree === true;
		const commit = entry.commit?.trim() || undefined;
		if (finish && (keepWorktree || commit)) {
			return {
				ok: false,
				text: "Refused: worktree merge cannot combine finish=true with keepWorktree or commit (incremental merge keeps the sub-department worktree open).",
				finished: false,
				leftConflict: false,
			};
		}
		const record = host.worktreeList().find((r) => r.taskId === taskId);
		if (!record) return { ok: false, text: `Task ${taskId} has no isolated checkout`, finished: false, leftConflict: false };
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
			return { ok: false, text: targetVerdict.reason ?? "worktree refused", finished: false, leftConflict: false };
		}
		if (isScratchWorktree(record)) {
			return {
				ok: false,
				text: `Refused: ${record.taskId} is an experimental scratch worktree and cannot be merged directly; ask the worker to move desired changes into their task worktree, or drop the scratch worktree.`,
				finished: false,
				leftConflict: false,
			};
		}
		if (isDepartmentWorktree(record) && record.department === dept) {
			return {
				ok: false,
				text: `Refused: you cannot merge your own department main branch ${record.branch} into a parent main branch yourself; keep the work and call deliver for the superior to accept and merge.`,
				finished: false,
				leftConflict: false,
			};
		}
		const deptWt = host.departmentWorktreeOf(dept);
		if (!deptWt) {
			return {
				ok: false,
				text: `Refused: department "${dept}" has no main branch yet, so ${taskId} cannot be merged inside the department (if its base is the root main branch, hand the merge to a superior).`,
				finished: false,
				leftConflict: false,
			};
		}
		if (record.base !== deptWt.branch) {
			return {
				ok: false,
				text: `Refused: the base of ${taskId} is ${record.base || "unknown"}, not the "${dept}" department main branch ${deptWt.branch}; merging a parent main branch would overstep your authority, so it was refused — hand it to the owner of that base.`,
				finished: false,
				leftConflict: false,
			};
		}
		if (finish) {
			const finished = await host.finishTask(actor.name, taskId, {
				outcome: "done",
				merge: true,
				actorGeneration: actor.generation,
			});
			const leftConflict = !finished.ok && Boolean(pendingGitState(deptWt.path));
			return { ok: finished.ok, text: modelText(finished), finished: finished.ok, leftConflict };
		}
		const merged = await host.settleWorktree(taskId, "merge", {
			targetDir: deptWt.path,
			requester: actor.name,
			...(keepWorktree ? { keepWorktree: true } : {}),
			...(commit ? { commit } : {}),
		});
		const leftConflict = !merged.ok && Boolean(pendingGitState(deptWt.path));
		return { ok: merged.ok, text: modelText(merged), finished: false, leftConflict };
	};

	if (event.action === "merge") {
		const finish = event.finish === true;
		if (event.items !== undefined || event.taskIds !== undefined) {
			let entries: Array<{ taskId: string; keepWorktree?: boolean; commit?: string }>;
			if (event.items !== undefined) {
				if (event.items.length === 0) {
					return { ok: false, text: "worktree merge items must be a non-empty array." };
				}
				const seen = new Set<string>();
				entries = [];
				for (const item of event.items) {
					const cleanId = String(item.taskId ?? "").trim();
					if (!cleanId) return { ok: false, text: "Every worktree merge item requires a non-empty taskId." };
					if (seen.has(cleanId)) return { ok: false, text: `Refused: duplicate taskId "${cleanId}" in worktree merge items.` };
					seen.add(cleanId);
					entries.push({
						taskId: cleanId,
						...(item.keepWorktree ?? event.keepWorktree ? { keepWorktree: true } : {}),
						...(item.commit ?? event.commit ? { commit: item.commit ?? event.commit } : {}),
					});
				}
			} else {
				const ids = [...new Set((event.taskIds ?? []).map((id) => String(id ?? "").trim()).filter(Boolean))];
				if (ids.length === 0) {
					return { ok: false, text: "worktree merge taskIds must contain at least one non-empty taskId." };
				}
				entries = ids.map((id) => ({
					taskId: id,
					...(event.keepWorktree ? { keepWorktree: true } : {}),
					...(event.commit ? { commit: event.commit } : {}),
				}));
			}
			let conflictBlocker: string | undefined;
			const results: Array<{ taskId: string; ok: boolean; skipped?: boolean; finished?: boolean; message: string }> = [];
			for (const entry of entries) {
				if (conflictBlocker) {
					results.push({
						taskId: entry.taskId,
						ok: false,
						skipped: true,
						message: `skipped: stopped after ${conflictBlocker} left a merge conflict in department "${dept}"'s worktree; resolve or abort it first, then merge remaining item(s).`,
					});
					continue;
				}
				const res = await mergeSingleManagerWorktree(entry, finish);
				if (!res.ok && res.leftConflict) conflictBlocker = entry.taskId;
				results.push({
					taskId: entry.taskId,
					ok: res.ok,
					...(res.finished ? { finished: true } : {}),
					message: res.text,
				});
			}
			const succeeded = results.filter((r) => r.ok).length;
			const skipped = results.filter((r) => r.skipped).length;
			const failed = results.length - succeeded - skipped;
			const lines = [
				`Batch worktree merge${finish ? " + finish" : ""}: ${succeeded}/${results.length} succeeded${failed > 0 ? `, ${failed} failed` : ""}${skipped > 0 ? `, ${skipped} skipped` : ""}`,
				...results.map((r, idx) => {
					const tag = r.ok ? "OK" : r.skipped ? "SKIPPED" : "FAILED";
					return `- [${idx + 1}] ${tag} ${r.taskId} · ${r.message}`;
				}),
			];
			return {
				ok: failed === 0 && skipped === 0,
				text: lines.join("\n"),
				details: { action: "merge", finish, total: results.length, succeeded, failed, skipped, results },
			};
		}
		const taskId = event.taskId?.trim();
		if (!taskId) return { ok: false, text: "worktree merge requires taskId, taskIds, or items" };
		const res = await mergeSingleManagerWorktree(
			{
				taskId,
				...(event.keepWorktree ? { keepWorktree: true } : {}),
				...(event.commit ? { commit: event.commit } : {}),
			},
			finish,
		);
		return { ok: res.ok, text: res.text };
	}

	const dropSingleManagerWorktree = async (taskId: string): Promise<{ ok: boolean; text: string }> => {
		const record = host.worktreeList().find((r) => r.taskId === taskId);
		if (!record) return { ok: false, text: `Task ${taskId} has no isolated checkout` };
		const wtDept = host.resolveWorktreeDepartment(record);
		const targetVerdict = authorize(team, {
			from: actor.name,
			action: "worktree",
			department: wtDept,
		});
		if (!targetVerdict.ok) {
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
	options?: { fromRpc?: boolean },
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
	if (event.action === "create") {
		const deptName = (event.name ?? event.department ?? "").trim();
		const manager = (event.manager ?? "").trim();
		if (manager && event.hireManager) {
			return { ok: false, text: "dept create accepts either manager (existing member) or hireManager (new hire), not both" };
		}
		if (!deptName || (!manager && !event.hireManager?.name?.trim())) {
			return { ok: false, text: "dept create requires a child department name (name) and either manager or hireManager" };
		}
		if (event.hireManager) {
			const result = await host.createDepartmentWithHiredManager(deptName, event.hireManager, {
				parent: sender.department,
				members: event.members,
				actor: actor.name,
				actorGeneration: actor.generation,
				...(event.temporary !== undefined ? { temporary: event.temporary } : {}),
				...(options?.fromRpc ? { nonBlockingApproval: true } : {}),
			});
			if (result.status === "pending") {
				return {
					ok: false,
					text: result.message,
					details: {
						status: "pending",
						...(result.department ? { department: result.department } : {}),
						...(result.requestId ? { approvalId: result.requestId } : {}),
					},
				};
			}
			return {
				ok: result.ok,
				text: result.message,
				...(result.department ? { details: { department: result.department, ...(result.moved ? { moved: result.moved } : {}) } } : {}),
			};
		}
		const result = await host.createDepartment(deptName, manager, {
			parent: sender.department,
			members: event.members,
			actor: actor.name,
			...(event.temporary !== undefined ? { temporary: event.temporary } : {}),
		});
		return { ok: result.ok, text: result.message, ...(result.department ? { details: { department: result.department } } : {}) };
	}
	if (event.action === "move") {
		const targetDept = (event.department ?? event.name ?? "").trim();
		const members = Array.isArray(event.members) ? event.members : [];
		if (!targetDept || members.length === 0) {
			return { ok: false, text: "dept move requires a target department (department) and a member list (members)" };
		}
		const result = await host.moveMembers(targetDept, members, { actor: actor.name });
		return { ok: result.ok, text: modelText(result), ...(result.moved ? { details: { moved: result.moved } } : {}) };
	}
	if (event.action === "dissolve") {
		const targetDept = (event.department ?? event.name ?? "").trim();
		if (!targetDept) {
			return { ok: false, text: "dept dissolve requires the name (department) of a direct empty child department" };
		}
		const result = await host.dissolveEmptyDepartment(targetDept, { actor: actor.name });
		return { ok: result.ok, text: result.message, ...(result.department ? { details: { department: result.department } } : {}) };
	}
	const targetDept = (event.department ?? event.name ?? "").trim();
	const manager = (event.manager ?? "").trim();
	if (!targetDept || !manager) {
		return { ok: false, text: "dept lead requires a direct child department (department) and a new manager" };
	}
	const result = await host.appointManager(targetDept, manager, { actor: actor.name });
	return { ok: result.ok, text: result.message, details: { department: targetDept } };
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
			event.existingMoves?.length
				? await host.hireWithExistingMoves(
						hireInputs,
						event.existingMoves,
						{ ...actor, department },
						options?.fromRpc ? { nonBlockingApproval: true } : undefined,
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
		return {
			ok: result.ok,
			text: result.message,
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
	request: Exclude<MemberRpcPayload, { kind: "note" }>,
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
				const { stale: _s, ...reply } = await executeMemberDept(host, actor, request, { fromRpc: true });
				return reply;
			}
			case "pool": {
				const res = await host.handlePoolAction(
					actor.name,
					{
						action: request.action,
						...(request.name ? { name: request.name } : {}),
						...(request.role ? { role: request.role } : {}),
						...(request.members ? { members: request.members } : {}),
						...(request.hire ? { hire: request.hire } : {}),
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
						...(request.taskId !== undefined ? { taskId: request.taskId } : {}),
						...(request.timeoutSeconds !== undefined ? { timeoutSeconds: request.timeoutSeconds } : {}),
						...(request.tailLines !== undefined ? { tailLines: request.tailLines } : {}),
					},
					actor.generation,
				);
				const resolvedAction = request.action ?? (request.command ? "start" : "list");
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
