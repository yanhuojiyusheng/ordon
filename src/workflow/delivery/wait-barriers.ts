import { upOf } from "../../prompts/roles.js";
import { waitBarrierOwnedBy } from "../../rack/rack-protocol.js";
import type { MemberStatus } from "../../team/types.js";
import type { NotificationGuard, QueuedFollowUp } from "../followup-batch.js";
import { readWorkflowLedgerDegraded } from "../graph-store.js";
import { push as pushHandover } from "../handover.js";
import { formatDuration } from "../metrics.js";
import { clipText } from "../report.js";
import type { ReceiptDelivery, ReceiptMeta } from "../runtime-delivery.js";
import { messageFrom, type RuntimeHost } from "../runtime-types.js";
import { formatDependencySummary } from "../task-deps.js";
import { planCounts } from "../task-plan.js";
import { formatBarrierBatch, resolveWaitMode, type BufferedReceipt, type WaitRequest } from "../wait-barrier.js";
import { computeActorReadScope, managerOwnsDelegatedTask } from "../wf-read-model.js";

export interface WaitBarrierHooks {
	cancelIdleCoalesce(owner?: string): void;
	filterLiveBarrierReceipts(
		owner: string,
		collected: readonly BufferedReceipt[],
	): { live: BufferedReceipt[]; dropped: BufferedReceipt[] };
	barrierReceiptsDone(collected: readonly BufferedReceipt[]): { taskId: string; version: number }[];
	markReceiptsDoneFor(items: readonly QueuedFollowUp[]): void;
	routeReceipt(route: string, text: string, meta?: ReceiptMeta): ReceiptDelivery;
}

const EMPTY_ACTING_VACANT_DEPTS: ReadonlySet<string> = new Set<string>();

/** Vacant (sub-)departments `owner` currently backstops; empty for non-managers without a vacancy chain. */
function actingVacantDeptsOfOwner(host: RuntimeHost, owner: string): ReadonlySet<string> {
	return computeActorReadScope(host.team, owner, host.team.members?.[owner]?.role).actingVacantDepts;
}

/** Whether `task` belongs to `owner`'s wait scope: directly dispatched tasks plus tasks inherited from an acting-vacant department. */
function waitBarrierTaskOwnedBy(
	owner: string,
	task: { target?: string; assigner?: string; assignerDepartment?: string } | undefined,
	actingVacantDepts: ReadonlySet<string>,
): boolean {
	if (waitBarrierOwnedBy(owner, task)) return true;
	return managerOwnsDelegatedTask(task, owner, actingVacantDepts);
}

/**
 * True when `taskId` is waiting on dependencies owned by `owner` and can still auto-activate without human/superior
 * intervention (every unmet edge is `delivered` on a live in-flight upstream or transitively auto-runnable upstream).
 */
function isAutoRunnableDependentTask(
	host: RuntimeHost,
	owner: string,
	taskId: string,
	visited = new Set<string>(),
	actingVacantDepts: ReadonlySet<string> = EMPTY_ACTING_VACANT_DEPTS,
): boolean {
	if (visited.has(taskId)) return false;
	const rec = host.assignedTasks.get(taskId);
	if (!rec || !rec.waitingDependency || rec.dependencyBlock) return false;
	const owned =
		owner === "boss"
			? rec.assigner === "boss" || rec.assigner === "user" || managerOwnsDelegatedTask(rec, owner, actingVacantDepts)
			: managerOwnsDelegatedTask(rec, owner, actingVacantDepts);
	if (!owned || !rec.dependsOn?.length) return false;
	// Keep `visited` scoped to the current ancestry path: a shared upstream in a diamond DAG must stay reachable from
	// every sibling branch, while a node already on the path still signals a real cycle.
	const path = new Set(visited);
	path.add(taskId);
	let hasActiveUpstream = false;
	for (const dep of rec.dependsOn) {
		const up = host.assignedTasks.get(dep.taskId);
		if (!up) continue;
		if (up.state === "pending_review" && up.reportedDone === true && dep.condition === "delivered") {
			continue;
		}
		// `accepted` / `merged` gates require superior action, so waiting solely on them cannot self-progress.
		if (dep.condition !== "delivered") return false;
		if (host.pending.has(dep.taskId) || isAutoRunnableDependentTask(host, owner, dep.taskId, path, actingVacantDepts)) {
			hasActiveUpstream = true;
			continue;
		}
		return false;
	}
	return hasActiveUpstream;
}

/**
 * Check whether the boss has anything in flight worth waiting for (in-flight tasks, running `bg_task`s, running/waiting members, pending hire approvals, or a talk sent in this turn).
 * Forbids wait when nothing matching is pending, avoiding an empty timer and useless wake-up loops.
 */
export function checkBossWaitForHost(
	host: RuntimeHost,
	request: Pick<WaitRequest, "tasks" | "bgTasks" | "workflowId" | "events" | "mode">,
	awaitingReply = false,
): { allowed: true } | { allowed: false; reason: string } {
	if (host.isPaused) {
		return {
			allowed: false,
			reason: "The team is paused; no need to wait. Call resume (or /ordon resume) to continue work.",
		};
	}
	host.reloadAssignedTasks();
	const requestedTasks = request.tasks?.map((id) => id.trim()).filter(Boolean);
	const requestedBgTasks = request.bgTasks?.map((id) => id.trim()).filter(Boolean);
	const requestedWorkflowId = request.workflowId?.trim() || undefined;
	const requestedEvents = request.events?.filter(Boolean);
	const ownRunningBgIds = new Set(host.runningBgTaskIdsOf("boss"));
	const bossActingVacantDepts = actingVacantDeptsOfOwner(host, "boss");
	if (requestedWorkflowId) {
		if (host.hasActiveWorkflowForOwner?.("boss", requestedWorkflowId) !== true) {
			return {
				allowed: false,
				reason: `Workflow "${requestedWorkflowId}" has no nodes currently in flight; inspect via get_wf({ wfId: "${requestedWorkflowId}" }), settle via finish_wf, start a rework round via create_wf({ wfId: "${requestedWorkflowId}", ... }), or end this turn.`,
			};
		}
		return { allowed: true };
	}

	const hasOwnActiveTask = Boolean(
		requestedTasks?.some(
			(id) =>
				waitBarrierTaskOwnedBy("boss", host.pending.get(id), bossActingVacantDepts) ||
				isAutoRunnableDependentTask(host, "boss", id, new Set(), bossActingVacantDepts) ||
				host.hasActiveWorkflowForOwner?.("boss", id) === true,
		),
	);
	const hasOwnRunningBg = Boolean(requestedBgTasks?.some((id) => ownRunningBgIds.has(id)));
	if (requestedTasks?.length || requestedBgTasks?.length) {
		// Same rule as armWaitBarrier: only in-flight targets owned by the caller count, otherwise someone else's in-flight tasks would be released first
		// and then pruned by arm into skipped, while the receipt claims "all finished" — contrary to fact and inviting duplicate assignment.
		if (!hasOwnActiveTask && !hasOwnRunningBg) {
			const waitingOnManualDep = requestedTasks?.find((id) => host.assignedTasks.get(id)?.waitingDependency === true);
			if (waitingOnManualDep) {
				const rec = host.assignedTasks.get(waitingOnManualDep)!;
				const depText = rec.dependencyBlock
					? `blocked (${rec.dependencyBlock.reason})`
					: `waiting on ${formatDependencySummary(rec.dependsOn ?? [])}`;
				return {
					allowed: false,
					reason: `Task ${waitingOnManualDep} is ${depText} and cannot activate until its upstream task(s) are accepted/merged. Handle the upstream task first instead of waiting.`,
				};
			}
			const stillInFlight = Boolean(requestedTasks?.some((id) => host.pending.has(id)));
			if (stillInFlight) {
				return {
					allowed: false,
					reason:
						"The given task is still in flight but was not dispatched by you, so it is outside your wait scope; no need to wait. Wait for tasks you dispatched, or end this turn.",
				};
			}
			if (requestedBgTasks?.length && !requestedTasks?.length) {
				return {
					allowed: false,
					reason:
						'The given background task(s) are no longer running; no need to wait. Check bg_task({ action: "status" }), keep going, or end this turn.',
				};
			}
			if (requestedTasks?.length && !requestedBgTasks?.length && requestedTasks.every((id) => id.startsWith("wf-"))) {
				const single = requestedTasks.length === 1 ? requestedTasks[0]! : undefined;
				return {
					allowed: false,
					reason: single
						? `Workflow "${single}" has no nodes currently in flight; inspect via get_wf({ wfId: "${single}" }), settle via finish_wf, start a rework round via create_wf({ wfId: "${single}", ... }), or end this turn.`
						: "The given workflows have no nodes currently in flight; inspect via get_wf, settle via finish_wf, start a rework round via create_wf, or end this turn.",
				};
			}
			return {
				allowed: false,
				reason: "The given tasks have all ended or are not in flight; no need to wait. Accept/settle them, keep going, or end this turn.",
			};
		}
	}

	const hasRunningBg = ownRunningBgIds.size > 0;
	const hasActiveMember = host.tracker.all().some((s) => s.state === "running" || s.state === "waiting");
	const hasPendingApproval = Boolean(host.pendingApproval());
	const hasActiveWorkflow = host.hasActiveWorkflowForOwner?.("boss") === true;
	const liveWorkflows = (() => {
		if (!host.paths?.workflows) return [];
		const read = readWorkflowLedgerDegraded(host.paths);
		return read.ok ? Object.values(read.ledger.workflows) : [];
	})();
	const hasActiveDepartmentWorkflow = liveWorkflows.some(
		(wf) =>
			wf.status === "running" &&
			wf.owner !== "boss" &&
			Object.values(wf.nodes).some((n) => n.state === "running"),
	);
	const hasWaitingPoolTask = [...host.assignedTasks.values()].some(
		(rec) => rec.waitingPool === true && (rec.assigner === "boss" || rec.assigner === "user"),
	);
	const hasMemberActivity =
		host.pending.size > 0 ||
		awaitingReply ||
		hasActiveMember ||
		hasActiveWorkflow ||
		hasActiveDepartmentWorkflow ||
		hasWaitingPoolTask;

	if (requestedEvents?.length) {
		const hasLiveSource = requestedEvents.some((ev) => {
			switch (ev) {
				case "delivery":
				case "progress":
				case "blocker":
				case "stalled":
					return requestedTasks?.length ? hasOwnActiveTask : hasMemberActivity;
				case "bg_complete":
				case "bg_failed":
					return requestedBgTasks?.length ? hasOwnRunningBg : hasRunningBg;
				case "talk":
					return awaitingReply || hasMemberActivity;
				case "approval":
					return hasPendingApproval;
			}
		});
		if (!hasLiveSource) {
			return {
				allowed: false,
				reason: `None of the requested wait events (${requestedEvents.join(", ")}) have an active source in flight; no need to wait. Check current state, start work, or end this turn.`,
			};
		}
		return { allowed: true };
	}

	if (requestedTasks?.length || requestedBgTasks?.length) return { allowed: true };

	const hasAnyInFlight =
		host.pending.size > 0 ||
		awaitingReply ||
		hasRunningBg ||
		hasActiveMember ||
		hasPendingApproval ||
		hasActiveWorkflow ||
		hasActiveDepartmentWorkflow ||
		hasWaitingPoolTask;

	if (!awaitingReply && !hasPendingApproval && liveWorkflows.length > 0) {
		const bossScope = computeActorReadScope(host.team, "boss", "boss");
		const ownedWfs = liveWorkflows.filter((wf) => bossScope.isDirectlyOwnedWorkflow(wf));
		const awaitingSettlementIds = ownedWfs.filter((wf) => wf.status === "awaiting_settlement").map((wf) => wf.id);
		const blockedIds = ownedWfs.filter((wf) => wf.status === "blocked").map((wf) => wf.id);
		if (awaitingSettlementIds.length > 0 || blockedIds.length > 0) {
			const parts: string[] = [];
			if (awaitingSettlementIds.length > 0) {
				parts.push(`awaiting_settlement: ${awaitingSettlementIds.join(", ")}`);
			}
			if (blockedIds.length > 0) {
				parts.push(`blocked: ${blockedIds.join(", ")}`);
			}
			const bypassHint = hasAnyInFlight
				? ' Settle/unblock them first via finish_wf / update_wf / create_wf, or pass explicit targets (e.g. wait({ targets: ["<in-flight-id>"], mode: "all" })) to keep waiting on specific in-flight work.'
				: " Settle/unblock them via finish_wf / update_wf / create_wf, or end this turn.";
			return {
				allowed: false,
				reason: `Refused bare wait(): you own unhandled workflow(s) needing attention (${parts.join("; ")}).${bypassHint}`,
			};
		}
	}

	if (hasAnyInFlight) {
		return { allowed: true };
	}

	host.reloadAssignedTasks();
	const pendingReview = [...host.assignedTasks.values()]
		.filter((rec) => rec.state === "pending_review")
		.map((rec) => rec.taskId);
	if (pendingReview.length > 0) {
		return {
			allowed: false,
			reason: `No member task is in flight or running, so there is nothing to wait for (${pendingReview.length} task(s) await acceptance: ${pendingReview.join(", ")}). Accept/settle them, keep going, or end this turn.`,
		};
	}
	return {
		allowed: false,
		reason: "No dispatched in-flight task, running background task, or pending approval exists, so there is nothing to wait for. To wait for user input, just reply and end this turn.",
	};
}

export function armWaitBarrierForHost(
	host: RuntimeHost,
	hooks: WaitBarrierHooks,
	owner: string,
	request: Pick<WaitRequest, "tasks" | "bgTasks" | "events" | "mode">,
): { armed: boolean; skipped?: boolean; tracking: string[] } {
	const mode = resolveWaitMode(request);
	const requestedTasks = request.tasks?.map((id) => id.trim()).filter(Boolean);
	const requestedBgTasks = request.bgTasks?.map((id) => id.trim()).filter(Boolean);
	const requestedEvents = request.events?.filter(Boolean);
	const hasEventFilter = Boolean(requestedEvents && requestedEvents.length > 0);
	const hasExplicitTargets = Boolean(requestedTasks?.length || requestedBgTasks?.length);
	// Explicit targets and the no-targets fallback use the same ownership rule: only aggregate in-flight workflows, standalone member tasks, and running bg_tasks owned by the caller.
	const actingVacantDepts = actingVacantDeptsOfOwner(host, owner);
	const ownedByOwner = (id: string) =>
		waitBarrierTaskOwnedBy(owner, host.pending.get(id), actingVacantDepts) ||
		isAutoRunnableDependentTask(host, owner, id, new Set(), actingVacantDepts) ||
		host.hasActiveWorkflowForOwner?.(owner, id) === true;
	const ownBgIds = new Set(host.runningBgTaskIdsOf(owner));
	if (mode !== "all") {
		if (!hasEventFilter && !hasExplicitTargets) return { armed: false, tracking: [] };
		const explicitTaskIds = (requestedTasks ?? []).filter(ownedByOwner);
		const explicitBgIds = (requestedBgTasks ?? []).filter((id) => ownBgIds.has(id));
		const combinedAnyIds = hasExplicitTargets ? [...new Set([...explicitTaskIds, ...explicitBgIds])] : [];
		if (hasExplicitTargets && combinedAnyIds.length === 0) {
			return { armed: false, skipped: true, tracking: [] };
		}
		const entry = host.waitBarriers.arm(owner, combinedAnyIds, {
			mode: "any",
			...(hasEventFilter ? { events: requestedEvents } : {}),
		});
		return { armed: Boolean(entry), tracking: combinedAnyIds };
	}
	const activeTaskIds = hasExplicitTargets
		? (requestedTasks ?? []).filter(ownedByOwner)
		: [
				...(host.activeWorkflowIdsForOwner?.(owner) ?? []),
				...[...host.pending.keys()].filter(
					(id) =>
						(waitBarrierTaskOwnedBy(owner, host.pending.get(id), actingVacantDepts) ||
							isAutoRunnableDependentTask(host, owner, id, new Set(), actingVacantDepts)) &&
						!host.assignedTasks.get(id)?.workflowId,
				),
			];
	const activeBgIds = hasExplicitTargets
		? (requestedBgTasks ?? []).filter((id) => ownBgIds.has(id))
		: [...ownBgIds];
	const combinedIds = [...new Set([...activeTaskIds, ...activeBgIds])];
	if (combinedIds.length === 0) return { armed: false, skipped: true, tracking: [] };
	const entry = host.waitBarriers.arm(owner, combinedIds, {
		mode: "all",
		...(hasEventFilter ? { events: requestedEvents } : {}),
	});
	// A re-arm over targets whose receipts are all already collected owes nothing more: release it here through the shared path instead of parking the
	// batch until the one-hour timeout (the replay path cannot retire a target that is no longer listed).
	if (entry && entry.remaining.size === 0 && entry.collected.length > 0) {
		const released = host.waitBarriers.release(owner, "completed");
		if (released?.text) {
			deliverBarrierReleaseForHost(
				host,
				hooks,
				{ owner, text: released.text, collected: released.collected },
				released.collected[0]?.taskId ?? "",
			);
		}
		return { armed: false, tracking: [] };
	}
	return { armed: Boolean(entry), tracking: entry?.targets ?? [] };
}

export function releaseWaitBarrierForHost(
	host: RuntimeHost,
	hooks: WaitBarrierHooks,
	owner: string,
	reason: "timeout" | "interrupted" = "interrupted",
	deliver = true,
): { hadBarrier: boolean; delivered: boolean; parked: boolean; remaining: string[] } {
	const released = host.waitBarriers.release(owner, reason);
	if (!released) return { hadBarrier: false, delivered: false, parked: false, remaining: [] };
	host.reloadAssignedTasks();
	const ledgerReadable = host.taskStore.readFault === undefined;
	const ownRunningBg = new Set(host.runningBgTaskIdsOf(owner));
	const liveRemaining = ledgerReadable
		? released.remaining.filter((id) => {
				if (ownRunningBg.has(id)) return true;
				if (host.hasActiveWorkflowForOwner?.(owner, id) === true) return true;
				const rec = host.assignedTasks.get(id);
				if (rec) {
					return (rec.state === "active" || rec.state === "queued") && rec.reportedDone !== true;
				}
				return host.pending.has(id);
			})
		: released.remaining;
	const filtered = hooks.filterLiveBarrierReceipts(owner, released.collected);
	if (deliver && filtered.live.length > 0) {
		let payload =
			filtered.dropped.length === 0 && liveRemaining.length === released.remaining.length && released.text
				? released.text
				: formatBarrierBatch(filtered.live, { reason, total: released.total, remaining: liveRemaining });
		if (reason === "timeout" && liveRemaining.length > 0) {
			const progress = formatActiveProgressForHost(host, owner, new Set(liveRemaining));
			if (progress) payload = `${payload}\n\n[IN-FLIGHT PROGRESS]\n${progress}`;
		}
		// Route the released aggregate exactly like a barrier release does: the collected receipts keep their versioned markers until each real sink
		// settles them, so a manager parking the batch in memory still owes the notice after a crash.
		const routed = deliverBarrierReleaseForHost(
			host,
			hooks,
			{ owner, text: payload, collected: filtered.live },
			filtered.live[0]?.taskId ?? "",
		);
		// `delivered` must mirror the real route: a refused or unroutable release still owes its markers, so reporting `true` here let the caller
		// stop treating the batch as outstanding while the notice had never left. `parked` is the other half of that truth: the copy is owned by an
		// in-memory sink (a batcher that flushes on the next idle, or a merge refill), so a caller must not follow a park with its own fallback wake —
		// that wake and the later parked flush would wake the same reader twice for one closeout.
		return {
			hadBarrier: true,
			delivered: routed === "delivered",
			parked: routed === "parked",
			remaining: liveRemaining,
		};
	}
	return { hadBarrier: true, delivered: false, parked: false, remaining: liveRemaining };
}

export function formatActiveProgressForHost(
	host: RuntimeHost,
	owner = "boss",
	onlyTaskIds?: ReadonlySet<string>,
): string {
	host.reloadAssignedTasks();
	const ledgerReadable = host.taskStore.readFault === undefined;
	const now = Date.now();
	const lines: string[] = [];
	const coveredWfIds = new Set<string>();
	const actingVacantDepts = actingVacantDeptsOfOwner(host, owner);
	for (const [taskId, task] of host.pending) {
		const rec = host.assignedTasks.get(taskId);
		if (onlyTaskIds && !onlyTaskIds.has(taskId) && !(rec?.workflowId && onlyTaskIds.has(rec.workflowId))) continue;
		if (!waitBarrierTaskOwnedBy(owner, task, actingVacantDepts)) continue;
		if (ledgerReadable && (!rec || rec.state === "pending_review" || rec.reportedDone === true)) continue;
		if (rec?.workflowId) coveredWfIds.add(rec.workflowId);
		const status = host.tracker.get(task.target);
		const who = `${host.codenameOf(task.target)}(${task.target})`;
		const baseState = status?.state ?? "queued";
		const phaseTag = status?.retry
			? `retrying ${status.retry.attempt}/${status.retry.maxAttempts}`
			: status?.compactingSince
				? "compacting"
				: status?.activityPhase;
		const state = phaseTag && (baseState === "running" || baseState === "stuck") ? `${baseState}(${phaseTag})` : baseState;
		const elapsed = formatDuration(Math.max(0, now - (task.started?.at ?? task.acceptedAt)));
		const activityAge = status ? ` · last activity ${formatDuration(Math.max(0, now - status.lastEventAt))} ago` : "";
		const planPart = (() => {
			if (!rec?.plan || rec.plan.steps.length === 0) return "";
			const counts = planCounts(rec.plan);
			const age = formatDuration(Math.max(0, now - rec.plan.updatedAt));
			return ` · plan ${counts.done}/${counts.total}${counts.current ? ` ("${counts.current}")` : ""} (updated ${age} ago)`;
		})();
		const retryPart = status?.retry
			? (() => {
					const rem = Math.max(0, status.retry.nextRetryAt - now);
					const reason = status.retry.reason ? ` (${status.retry.reason})` : "";
					return rem > 0 ? ` · next retry ${formatDuration(rem)}${reason}` : reason ? ` · retry${reason}` : "";
				})()
			: "";
		const tool = status?.currentTool
			? ` · tool ${status.currentTool}`
			: status?.currentToolName
				? ` · tool ${status.currentToolName}`
				: status?.lastOperation
					? ` · op: ${status.lastOperation}`
					: "";
		const preview = clipText((status?.preview?.text ?? status?.lastText ?? "").replace(/\s+/g, " ").trim(), 60, "");
		const tail = preview ? ` · latest: ${preview}` : "";
		lines.push(`- ${who} · ${taskId} · ${state} · elapsed ${elapsed}${activityAge}${planPart}${retryPart}${tool}${tail}`);
	}
	const activeWfIds = host.activeWorkflowIdsForOwner?.(owner) ?? [];
	if (activeWfIds.length > 0) {
		const ledger = readWorkflowLedgerDegraded(host.paths).ledger;
		for (const wfId of activeWfIds) {
			if (coveredWfIds.has(wfId)) continue;
			if (onlyTaskIds && !onlyTaskIds.has(wfId)) continue;
			const wf = ledger.workflows[wfId];
			if (!wf || wf.status !== "running") continue;
			const runningNodes = Object.values(wf.nodes)
				.filter((n) => n.state === "running")
				.map((n) => `${n.id}(${n.kind})`);
			const label = wf.name ? ` (${clipText(wf.name, 40, "…")})` : "";
			const detail = runningNodes.length > 0 ? runningNodes.join(", ") : "waiting";
			lines.push(`- workflow ${wf.id}${label} · running (${detail})`);
		}
	}
	for (const bg of host.runningBgTasksOf(owner)) {
		if (onlyTaskIds && !onlyTaskIds.has(bg.id)) continue;
		const elapsed = formatDuration(Math.max(0, now - bg.startedAt));
		const label = bg.label ? ` (${bg.label})` : "";
		const cmd = clipText(bg.command.replace(/\s+/g, " ").trim(), 60, "…");
		const tainted = bg.tainted ? " · tainted by merge" : "";
		const state = bg.status === "queued" ? `queued${bg.queuePosition !== undefined ? ` #${bg.queuePosition}` : ""}` : "running";
		lines.push(`- bg_task ${bg.id}${label} · ${state} · elapsed ${elapsed}${tainted} · cmd: ${cmd}`);
	}
	return lines.join("\n");
}

/** Persist one buffered/barrier receipt into the durable handover book; returns whether the write really landed. */
function persistHandoverItem(
	host: RuntimeHost,
	owner: string,
	department: string | undefined,
	item: {
		kind?: "receipt" | "report";
		from?: string;
		taskId?: string;
		text: string;
		receiptVersion?: number;
		receiptsDone?: readonly { taskId: string; version: number }[];
		guard?: NotificationGuard;
	},
	options?: { silent?: boolean },
): boolean {
	const cleanDepartment = department?.trim() || undefined;
	const entry = {
		kind: item.kind ?? "receipt",
		from: item.from ?? "?",
		to: owner,
		taskId: item.taskId,
		text: item.text,
		...(item.receiptVersion !== undefined ? { receiptVersion: item.receiptVersion } : {}),
		...(item.receiptsDone?.length ? { receiptsDone: [...item.receiptsDone] } : {}),
		...(item.guard ? { guard: item.guard } : {}),
	};
	// During shutdown `queueHandover` is a no-op by design; the buffer is already drained, so write straight to the book without waking anyone.
	if (host.closing || host.stopped) {
		if (!cleanDepartment) return false;
		try {
			pushHandover(host.paths, cleanDepartment, entry);
			return true;
		} catch (error) {
			host.onWarning(`failed to save unsent receipt for ${owner}: ${String(error)}`);
			return false;
		}
	}
	return host.queueHandover(cleanDepartment, entry, options);
}

export function handoverWaitBarrierForHost(
	host: RuntimeHost,
	hooks: Pick<WaitBarrierHooks, "cancelIdleCoalesce" | "markReceiptsDoneFor">,
	owner: string,
	department: string | undefined,
	options?: { silent?: boolean },
): void {
	hooks.cancelIdleCoalesce(owner);
	const released = host.waitBarriers.release(owner, "interrupted");
	const storedBarrierReceipts: QueuedFollowUp[] = [];
	if (released?.collected.length) {
		for (const item of released.collected) {
			const stored = persistHandoverItem(host, owner, item.department?.trim() || department?.trim(), item, options);
			if (stored) {
				storedBarrierReceipts.push({
					text: item.text,
					...(item.taskId ? { taskId: item.taskId } : {}),
					...(item.receiptVersion !== undefined ? { receiptVersion: item.receiptVersion } : {}),
				});
			} else {
				// The release already dropped the barrier, so a failed book write would lose the notice outright: re-enter it into the regular buffer so the
				// next drain owns it again (and the orderly-stop parking below can persist it if the book stays unwritable).
				host.followUpBatcher.enqueue(
					owner,
					{
						kind: "receipt",
						from: item.from ?? "?",
						text: item.text,
						...(item.taskId ? { taskId: item.taskId } : {}),
						...(item.receiptVersion !== undefined ? { receiptVersion: item.receiptVersion } : {}),
						...(item.guard ? { guard: item.guard } : {}),
					},
					{ allowSteer: false },
				);
			}
		}
	}
	const steers = host.steerBatcher.take(owner);
	const followUps = host.followUpBatcher.take(owner);
	const parkedStored: QueuedFollowUp[] = [];
	// A failed write keeps the marker AND the item: the receipt is pushed back into its own buffer so the next drain/restart still owns it.
	for (const item of steers) {
		if (persistHandoverItem(host, owner, item.department?.trim() || department?.trim(), item, options)) parkedStored.push(item);
		else host.steerBatcher.enqueue(owner, item);
	}
	for (const item of followUps) {
		if (persistHandoverItem(host, owner, item.department?.trim() || department?.trim(), item, options)) parkedStored.push(item);
		else host.followUpBatcher.enqueue(owner, item, { allowSteer: false });
	}
	// The handover book is durable, so only the receipts whose item really landed there count as routed: a marker left set would make the next replay
	// recover a second copy, while a write failure (or a fallback to boss) must keep it for the next recovery attempt.
	hooks.markReceiptsDoneFor([...parkedStored, ...storedBarrierReceipts]);
}

/**
 * Rebuild a barrier batch text after `filterLiveBarrierReceipts` dropped stale receipts: keep the `formatBarrierBatch` header
 * (wait outcome, counts, still-in-flight list) and any trailing appendix — both belong to no single receipt — and replace only
 * the merged receipt-body segment with the surviving bodies (mirrors `deliverBarrierBatch` in runtime-delivery.ts). Dropping
 * them outright sent the waiter bare bodies with no wait context.
 */
export function replaceBarrierBodies(
	text: string,
	original: readonly BufferedReceipt[],
	surviving: readonly BufferedReceipt[],
): string {
	const bodiesOf = (items: readonly BufferedReceipt[]): string => items.map((item) => item.text).join("\n\n---\n\n");
	const merged = bodiesOf(original);
	if (!merged) return text;
	const at = text.lastIndexOf(merged);
	if (at === -1) return bodiesOf(surviving);
	const header = text.slice(0, at);
	const tail = text.slice(at + merged.length);
	return `${header}${bodiesOf(surviving)}${tail}`;
}

/**
 * Deliver the aggregated text of a released barrier (settle/timeout/stop settle) and settle the versioned markers of every receipt it carried,
 * but only once the text really left this process (boss: handed to the durable boss queue; member: inserted or written to the durable handover book).
 * Delivery verdict for a released barrier entry; `unroutable` keeps the merged receipts' markers set for the next recovery.
 */
export function deliverBarrierReleaseForHost(
	host: RuntimeHost,
	hooks: Pick<WaitBarrierHooks, "filterLiveBarrierReceipts" | "barrierReceiptsDone" | "routeReceipt">,
	entry: { owner: string; text: string | undefined; collected: readonly BufferedReceipt[] },
	taskId: string,
): ReceiptDelivery {
	if (!entry.text) return "unroutable";
	const filtered = hooks.filterLiveBarrierReceipts(entry.owner, entry.collected);
	if (entry.collected.length > 0 && filtered.live.length === 0) return "delivered";
	const activeCollected = filtered.live;
	const effectiveText =
		filtered.dropped.length === 0
			? entry.text
			: replaceBarrierBodies(entry.text, entry.collected, activeCollected);
	const receipts = hooks.barrierReceiptsDone(activeCollected);
	const mergedParts: QueuedFollowUp[] | undefined =
		activeCollected.length > 1
			? activeCollected.map((item) => ({
					text: item.text,
					...(item.taskId ? { taskId: item.taskId } : {}),
					...(item.receiptVersion !== undefined ? { receiptVersion: item.receiptVersion } : {}),
					...(item.guard ? { guard: item.guard } : {}),
				}))
			: undefined;
	const singleGuard = activeCollected.length === 1 ? activeCollected[0]!.guard : undefined;
	// The merged text stands for every surviving receipt in the batch: route it through the normal receipt path carrying their versioned markers, so each
	// real sink (boss queue/file, manager insert, durable handover book) settles them and an in-memory park keeps them for the next recovery.
	return hooks.routeReceipt(entry.owner, effectiveText, {
		from: "ordon",
		taskId: activeCollected[0]?.taskId ?? taskId,
		department: host.team.members[entry.owner]?.department,
		...(receipts.length > 0 ? { receiptsDone: receipts } : {}),
		...(mergedParts ? { mergedItems: mergedParts } : singleGuard ? { guard: singleGuard } : {}),
	});
}

/** Persist every member-side barrier's buffered receipts into the durable handover book before the runtime gate closes (boss has its own replay channel; reload-preserved owners are carried in-memory). */
export function preserveWaitBarriersForHost(
	host: RuntimeHost,
	hooks: Pick<WaitBarrierHooks, "cancelIdleCoalesce" | "markReceiptsDoneFor">,
	skipOwners?: ReadonlySet<string>,
): void {
	for (const owner of host.waitBarriers.owners()) {
		if (owner === "boss" || skipOwners?.has(owner)) continue;
		handoverWaitBarrierForHost(host, hooks, owner, host.team.members[owner]?.department, { silent: true });
	}
}

export interface StalledTargetDiagnostic {
	member: string;
	codename: string;
	taskId?: string;
	silentMs: number;
	lastOperation: string;
	processAlive: boolean;
	toolRunning?: string;
	requestOpen: boolean;
	compacting: boolean;
	retryNote?: string;
	note?: string;
}

/** Format a crisp, actionable `[STALLED]` diagnostic card showing last runtime operation, live runtime flags, and next actions. */
export function formatStalledCard(diag: StalledTargetDiagnostic): string {
	const taskPart = diag.taskId ? ` (task ${diag.taskId})` : "";
	const silentText = formatDuration(Math.max(0, diag.silentMs));
	const runtimeLines: string[] = [
		diag.processAlive ? "  process alive" : "  process not alive",
		diag.toolRunning ? `  tool running (${diag.toolRunning})` : "  no tool running",
		diag.requestOpen ? "  model request open" : "  no model request open",
	];
	if (diag.compacting) runtimeLines.push("  compacting context");
	runtimeLines.push(diag.retryNote ? `  ${diag.retryNote}` : "  no retry scheduled");
	const actions = diag.taskId
		? `get_wf({ wfId: "${diag.taskId}" }) | talk({ target: "${diag.member}", text: "..." }) | finish_wf({ wfId: "${diag.taskId}", outcome: "cancelled" })`
		: `get_wf() | talk({ target: "${diag.member}", text: "..." })`;
	return [
		`[STALLED] Member ${diag.codename} (${diag.member}) may be stuck${taskPart} · ${silentText} without activity`,
		"",
		"Last operation:",
		`  ${diag.lastOperation}`,
		"",
		"Runtime:",
		...runtimeLines,
		"",
		"Available actions:",
		`  ${actions}`,
	].join("\n");
}

function buildStalledDiagnosticForHost(
	host: RuntimeHost,
	memberName: string,
	status: MemberStatus,
	taskId: string | undefined,
	now: number,
): StalledTargetDiagnostic {
	const silentMs = Math.max(0, now - status.lastEventAt);
	const activeTools = host.tracker.activeToolCount(memberName);
	const requestOpen = host.tracker.isRequestOpen(memberName);
	const processAlive = status.state !== "dead";
	const toolRunning = activeTools > 0 ? (status.currentTool ?? status.currentToolName ?? "running tool") : undefined;
	const retryNote = status.retry
		? (() => {
				const rem = Math.max(0, status.retry.nextRetryAt - now);
				const reason = status.retry.reason ? ` (${status.retry.reason})` : "";
				return rem > 0
					? `retry ${status.retry.attempt}/${status.retry.maxAttempts} scheduled in ${formatDuration(rem)}${reason}`
					: `retry ${status.retry.attempt}/${status.retry.maxAttempts} pending${reason}`;
			})()
		: undefined;
	const lastOperation =
		toolRunning
			? `tool running: ${toolRunning}`
			: status.lastOperation
				? status.lastOperation
				: requestOpen
					? "model request started"
					: status.note ?? "no activity recorded";
	return {
		member: memberName,
		codename: host.codenameOf(memberName),
		...(taskId ? { taskId } : {}),
		silentMs,
		lastOperation,
		processAlive,
		...(toolRunning ? { toolRunning } : {}),
		requestOpen,
		compacting: Boolean(status.compactingSince),
		...(retryNote ? { retryNote } : {}),
		...(status.note ? { note: status.note } : {}),
	};
}

/**
 * Inspect watched in-flight tasks for `owner` and return structured `[STALLED]` diagnostics for any member
 * whose runtime activity (`lastEventAt`) has been silent for at least `idleTimeoutMs` (excluding active retry countdowns).
 */
export function findIdleStalledTargetsForHost(
	host: RuntimeHost,
	owner: string,
	options: { idleTimeoutMs: number; tasks?: readonly string[]; now?: number },
): StalledTargetDiagnostic[] {
	const now = options.now ?? Date.now();
	const thresholdMs = Math.max(1_000, Math.floor(options.idleTimeoutMs));
	const filterSet = options.tasks && options.tasks.length > 0 ? new Set(options.tasks.map((t) => t.trim()).filter(Boolean)) : undefined;
	host.reloadAssignedTasks();
	const ledgerReadable = host.taskStore.readFault === undefined;
	const seenMembers = new Set<string>();
	const stalled: StalledTargetDiagnostic[] = [];
	const actingVacantDepts = actingVacantDeptsOfOwner(host, owner);

	for (const [taskId, task] of host.pending) {
		const rec = host.assignedTasks.get(taskId);
		if (filterSet && !filterSet.has(taskId) && !(rec?.workflowId && filterSet.has(rec.workflowId))) continue;
		if (!waitBarrierTaskOwnedBy(owner, task, actingVacantDepts)) continue;
		if (ledgerReadable && (!rec || rec.state === "pending_review" || rec.reportedDone === true)) continue;
		if (seenMembers.has(task.target)) continue;
		const status = host.tracker.get(task.target);
		if (!status) continue;
		if (status.state !== "running" && status.state !== "stuck") continue;
		// An actively scheduled API retry countdown is a known backoff window, not an unexplained hang.
		if (status.retry && status.retry.nextRetryAt > now) continue;
		const silentMs = Math.max(0, now - status.lastEventAt);
		if (silentMs < thresholdMs) continue;
		seenMembers.add(task.target);
		stalled.push(buildStalledDiagnosticForHost(host, task.target, status, taskId, now));
	}
	return stalled;
}

export function notifyStuckForHost(
	host: RuntimeHost,
	hooks: Pick<WaitBarrierHooks, "routeReceipt">,
	status: MemberStatus,
): void {
	if (host.closing || host.stopped || host.stoppingMembers.has(status.name)) return;
	const member = host.reload().members[status.name];
	if (!member) return;
	const task = status.taskId ? host.pending.get(status.taskId) : undefined;
	const route = task ? (task.assigner ?? "boss") : upOf(host.team, member);
	const now = Date.now();
	const diag = buildStalledDiagnosticForHost(host, status.name, status, status.taskId, now);
	const text = formatStalledCard(diag);
	const shortStallLine = `Member ${member.codename} may be stuck${status.taskId ? ` (task ${status.taskId})` : ""}: ${status.note ?? `${formatDuration(diag.silentMs)} without activity`}.`;
	if (route === "boss") host.planState.pushStall(shortStallLine);
	host.reloadAssignedTasks();
	const liveRec = status.taskId ? host.assignedTasks.get(status.taskId) : undefined;
	// Only attach a ledger-backed staleness guard when the task is tracked by the ledger or pending queue
	// (synthetic tracker-only stalls with no ledger row must not self-evict on entry).
	const stallGuard: NotificationGuard | undefined =
		status.taskId && (liveRec || task)
			? {
					category: "stall",
					taskId: status.taskId,
					...(liveRec?.stateRevision !== undefined ? { taskRevision: liveRec.stateRevision } : {}),
					...(liveRec?.deliverableVersion !== undefined ? { deliverableVersion: liveRec.deliverableVersion } : {}),
					...(liveRec ? { reworkCount: liveRec.reworkCount ?? 0 } : {}),
					emittedAt: now,
				}
			: undefined;
	// Deliver (or write to the handover book) before emitting: the manager's presence/deliverability is a dependency of this delivery, so the check must happen
	// before announcing "receipt out". An ambiguous delivery failure only warns to prevent duplicate handover.
	const delivered = hooks.routeReceipt(route, messageFrom("ordon", text), {
		from: "ordon",
		taskId: status.taskId,
		department: task?.assignerDepartment,
		generation: task?.assignerGeneration,
		urgent: true,
		settlesTask: false,
		eventType: "stalled",
		...(stallGuard ? { guard: stallGuard } : {}),
	});
	const routeNote =
		delivered === "handover"
			? ` (${route} is temporarily not deliverable; the receipt was saved to the handover book)`
			: delivered === "unroutable"
				? " (the receipt has no route and was not written to the handover book)"
				: "";
	host.emitViz({
		kind: "message",
		from: "system",
		to: route,
		toLabel: route === "boss" ? "boss" : host.codenameOf(route),
		messageKind: "system",
		taskId: status.taskId,
		summary: `${shortStallLine}${routeNote}`,
	});
}
