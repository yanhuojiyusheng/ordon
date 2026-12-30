import { validateTalkText } from "../../rack/rack-protocol.js";
import { authorize, isSuperiorOf, locate } from "../../team/authz.js";
import { redactCommandSecrets } from "../report.js";
import type { AssignedTaskRecord, RuntimeHost, SendTalkResult } from "../runtime-types.js";
import type { MutateAssignedTasksFn } from "./shared.js";

/** Whether the body explicitly mentions a given id/branch name (so t1 does not wrongly match t10). */
export function mentionsIdentifier(text: string, id: string): boolean {
	if (!id) return false;
	const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`).test(text);
}

export function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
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

export interface TalkHooks {
	reloadAssignedTasks(force?: boolean): void;
	mutateAssignedTasks: MutateAssignedTasksFn;
	assignedTasksOf(memberName: string): AssignedTaskRecord[];
}

export async function sendTalkForHost(
	host: RuntimeHost,
	hooks: TalkHooks,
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
	// M13 redaction red line: talk text reaches the recipient session, boss-buffer.json, handover.json and
	// deferred-followups, so redact at the source (length validation above still judges the caller's original text).
	const cleanText = redactCommandSecrets(checkedText.text);
	const explicitTaskId = taskIdRaw?.trim() || undefined;
	const verdict = authorize(host.team, { from, action: "talk", target: targetRaw });
	if (!verdict.ok) return { ok: false, status: "blocked", message: verdict.reason ?? "talk refused" };
	// The team-wide pause gate comes before the boss branch: a member talking to boss must not wake the boss while the team is paused
	// (the documented contract: on a paused team, talk is blocked with `blocked`).
	if (host.isPaused) {
		return { ok: false, status: "blocked", message: "The team is paused; call resume (or /ordon resume) before messaging members." };
	}
	// A sender still held by its own pause record (retry-only, talk-only, or the pause snapshot) must not wake anyone either — boss included.
	if (from !== "boss" && host.pausedTarget(from, [])) {
		return {
			ok: false,
			status: "blocked",
			message: `${host.codenameOf(from)}(${from}) is paused; call resume (or /ordon resume) before messaging.`,
		};
	}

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
	// Same delivery gate as every other insert path (deliverMemberDirect/deliverSuperiorFollowUp/member-rpc): a per-target pause
	// (retry-only, talk-only, or the pause snapshot) must never be woken by pool.insert, even while the team-wide switch is off.
	// The journal fallback is skipped (`tasks = []`): a task that another foreground is running right now is live work, not a pause
	// (cross-foreground pauses are already visible through the shared pause snapshot).
	if (host.pausedTarget(target.name, [])) {
		return {
			ok: false,
			status: "blocked",
			message: `${target.codename}(${target.name}) is paused; call resume (or /ordon resume) before messaging this member.`,
		};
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
	// The delivery style is decided on a fresh roster: the team snapshot from before the lock may already show another manager as incumbent.
	const superior = isSuperiorOf(host.reload(), from, target);
	const targetTasks = hooks.assignedTasksOf(target.name);
	const activeWriteStep =
		superior && target.role !== "manager"
			? targetTasks.find(
					(r) =>
						r.state === "active" &&
						!r.reportedDone &&
						Boolean(r.workflowId && r.workflowNodeId) &&
						r.readOnly !== true &&
						(!explicitTaskId || r.taskId === explicitTaskId || r.workflowId === explicitTaskId),
				)
			: undefined;
	const activeStepReminder = activeWriteStep
		? `\n\n[ordon] Workflow step ${activeWriteStep.workflowId}/${activeWriteStep.workflowNodeId} (task ${activeWriteStep.taskId}) is still active — call deliver({ taskId: "${activeWriteStep.taskId}", ... }) when ready to hand off, or wait() if still blocked; ending this turn with plain text without deliver will fail the step.`
		: "";
	const talkMessage = `[talk from ${fromLabel}]${talkTaskHeader}\n${cleanText}${activeStepReminder}`;
	const pendingReviewIds: string[] = [];
	const recordPendingReviewId = (record: AssignedTaskRecord) => {
		const id = record.workflowId ?? record.taskId;
		if (!pendingReviewIds.includes(id)) pendingReviewIds.push(id);
	};
	if (superior) {
		if (explicitTaskId) {
			const linked = host.assignedTasks.get(explicitTaskId);
			if (linked && linked.target === target.name && linked.state === "pending_review") {
				recordPendingReviewId(linked);
			}
		} else {
			const hasActiveOrQueued = targetTasks.some((r) => r.state === "active" || r.state === "queued");
			if (!hasActiveOrQueued) {
				for (const r of targetTasks) {
					if (r.state === "pending_review") recordPendingReviewId(r);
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
		if (superior) {
			for (const pendingJob of host.pending.values()) {
				if (pendingJob.target === target.name && !pendingJob.cancellation.signal.aborted && !pendingJob.settledByFinish) {
					pendingJob.hadSuperiorTalk = true;
				}
			}
		}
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
			? `\n[NOTE] ${target.codename} has task(s) (${pendingReviewIds.join(", ")}) awaiting settlement; talk only asks factual questions and will not re-attach a worktree or start a new round — to request changes, start a rework round via create_wf({ wfId: "${pendingReviewIds[0]}", ... }).`
			: "";
	return {
		ok: true,
		target: target.name,
		codename: target.codename,
		message: `Message sent to ${target.codename}(${target.name}).${pendingReviewNotice}`,
	};
}
