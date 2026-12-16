import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { MemberFinishTaskItem } from "../../rack/rack-protocol.ts";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const dismissedFindingSchema = Type.Object({
	ref: Type.String({ minLength: 1, description: 'Short finding identifier or label (e.g. "#3", "P2-legacy")' }),
	reason: Type.String({ minLength: 1, description: "Concise rationale for not turning this finding into a fix task" }),
});

const finishItemSchema = Type.Object({
	taskId: Type.String({ minLength: 1, description: "Task id to finish" }),
	summary: Type.Optional(
		Type.String({
			description: "Optional per-item summary override (mainly for cancellation reason)",
		}),
	),
	merge: Type.Optional(
		Type.Boolean({
			description: "Optional per-item merge override (inherits top-level merge when omitted; only with outcome=\"done\")",
		}),
	),
	dismissedFindings: Type.Optional(
		Type.Array(dismissedFindingSchema, {
			description: "Optional per-item dismissed review/analysis findings ({ ref, reason }) recorded for [FOLLOW-UP TRACKING]",
		}),
	),
});

const parameters = Type.Object({
	taskId: Type.Optional(
		Type.String({ description: "Task number when finishing a single task (only tasks you assigned via create_task or took over)" }),
	),
	taskIds: Type.Optional(
		Type.Array(Type.String(), {
			description: "List of task numbers to finish as a batch (clears several pending-review tasks you assigned or took over in one call; internally child tasks run before their parents)",
		}),
	),
	items: Type.Optional(
		Type.Array(finishItemSchema, {
			minItems: 1,
			description: "Batch finish items with per-item summary / merge overrides (mutually exclusive with taskId and taskIds; child tasks run before parents automatically)",
		}),
	),
	outcome: Type.Optional(
		Type.Enum(["done", "cancelled"], {
			description: "Finish state: done (default, accepted) or cancelled (voided; automatically cascades to open descendant tasks unless cascade=false; in a batch it applies to every task in this call)",
		}),
	),
	cascade: Type.Optional(
		Type.Boolean({
			description: "Optional: only for outcome=\"cancelled\" — cascade-cancel open descendant tasks bottom-up (default true); pass false to cancel only this task",
		}),
	),
	summary: Type.Optional(
		Type.String({
			description: "Optional: explain the cancellation reason only when outcome=\"cancelled\"; a regular done acceptance archives subordinate reports automatically, so leave it empty",
		}),
	),
	merge: Type.Optional(
		Type.Boolean({
			description: "Optional (only with outcome=\"done\"): atomically merge each subordinate task's isolated worktree into your department main branch (--no-ff) and clean it up before closing the task (if merge fails, the task stays open; no-op when a task has no isolated worktree)",
		}),
	),
	dismissedFindings: Type.Optional(
		Type.Array(dismissedFindingSchema, {
			description: "Optional: review/analysis findings intentionally not fixed ({ ref, reason }); persisted into [FOLLOW-UP TRACKING] and also works on an already-closed review/explorer taskId",
		}),
	),
});

export function createMemberFinishTaskTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "finish_task",
		label: "Finish Task",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"Accept and formally finish one or more tasks you assigned or took over (pass taskId for one, taskIds for a flat batch, or items for per-item summary/merge overrides; pass merge: true with outcome=\"done\" to atomically merge each subordinate task's isolated worktree into your department main branch, clean it up, and close in one call). Finishing writes the report to disk, deletes the task from the recipient's [TASKS] status block and re-anchors the latest status block.",
		promptSnippet: "Accept and finish, or cancel, one or several tasks (taskIds or items; pass merge=true to merge isolated worktrees and close in one call).",
		parameters,
		async execute(_id, params) {
			if (params.items !== undefined && (params.taskId !== undefined || params.taskIds !== undefined)) {
				return refused("finish_task cannot combine items with taskId or taskIds; pick one.");
			}
			const requestId = nextRequestId("finish_task");
			const outcome = params.outcome === "cancelled" ? "cancelled" : "done";
			if (params.items !== undefined) {
				if (params.items.length === 0) return refused("finish_task items must be a non-empty array.");
				const seen = new Set<string>();
				const items: MemberFinishTaskItem[] = [];
				for (const item of params.items) {
					const clean = String(item.taskId ?? "").trim();
					if (!clean) return refused("Every finish_task item requires a non-empty taskId.");
					if (seen.has(clean)) return refused(`Refused: duplicate taskId "${clean}" in finish_task items.`);
					seen.add(clean);
					items.push({
						taskId: clean,
						...(item.summary?.trim() ? { summary: item.summary.trim() } : {}),
						...(item.merge !== undefined ? { merge: item.merge } : {}),
						...(item.dismissedFindings?.length ? { dismissedFindings: item.dismissedFindings } : {}),
					});
				}
				if (items.length > 1 && params.dismissedFindings?.length) {
					return refused(
						"Refused: top-level dismissedFindings cannot be attributed to a multi-item batch; attach findings per item via items[].dismissedFindings.",
					);
				}
				const label = items.map((i) => i.taskId).join(", ");
				return dispatchMemberRequest(
					{
						kind: "finish_task",
						requestId,
						generation,
						items,
						outcome,
						...(params.summary?.trim() ? { summary: params.summary.trim() } : {}),
						...(params.cascade !== undefined ? { cascade: params.cascade } : {}),
						...(params.merge ? { merge: true } : {}),
						...(params.dismissedFindings?.length ? { dismissedFindings: params.dismissedFindings } : {}),
					},
					emit,
					callHost,
					{
						disconnectedText: "The front-end did not pick up this finish_task (connection closed); try again when it is back.",
						submittedText: `Submitted to the front-end (request ${requestId}): close task(s) ${label} (${outcome}). The result will be sent back to your session.`,
						submittedDetails: { target: label },
					},
				);
			}
			const ids: string[] = [];
			const seen = new Set<string>();
			for (const raw of [...(params.taskId ? [params.taskId] : []), ...(params.taskIds ?? [])]) {
				const clean = String(raw ?? "").trim();
				if (!clean || seen.has(clean)) continue;
				seen.add(clean);
				ids.push(clean);
			}
			if (ids.length === 0) return refused("finish_task requires taskId, taskIds, or a non-empty items list");
			if (ids.length > 1 && params.dismissedFindings?.length) {
				return refused(
					"Refused: top-level dismissedFindings cannot be attributed to a taskId/taskIds batch; attach findings per item via items[].dismissedFindings, or finish each task separately.",
				);
			}
			const label = ids.join(", ");
			return dispatchMemberRequest(
				{
					kind: "finish_task",
					requestId,
					generation,
					...(ids.length === 1 ? { taskId: ids[0]! } : { taskIds: ids }),
					outcome,
					...(params.summary?.trim() ? { summary: params.summary.trim() } : {}),
					...(params.cascade !== undefined ? { cascade: params.cascade } : {}),
					...(params.merge ? { merge: true } : {}),
					...(params.dismissedFindings?.length ? { dismissedFindings: params.dismissedFindings } : {}),
				},
				emit,
				callHost,
				{
					disconnectedText: "The front-end did not pick up this finish_task (connection closed); try again when it is back.",
					submittedText: `Submitted to the front-end (request ${requestId}): close task(s) ${label} (${outcome}). The result will be sent back to your session.`,
					submittedDetails: { target: label },
				},
			);
		},
	});
}
