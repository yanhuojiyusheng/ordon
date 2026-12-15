import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	taskId: Type.Optional(
		Type.String({ description: "Task number when finishing a single task (only tasks you assigned via create_task or took over)" }),
	),
	taskIds: Type.Optional(
		Type.Array(Type.String(), {
			description: "List of task numbers to finish as a batch (clears several pending-review tasks you assigned or took over in one call; internally child tasks run before their parents)",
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
});

export function createMemberFinishTaskTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "finish_task",
		label: "Finish Task",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"Accept and formally finish one or more tasks you assigned or took over (pass taskId for one, or taskIds to finish several at once; pass merge: true with outcome=\"done\" to atomically merge each subordinate task's isolated worktree into your department main branch, clean it up, and close in one call). Finishing writes the report to disk, deletes the task from the recipient's [TASKS] status block and re-anchors the latest status block.",
		promptSnippet: "Accept and finish, or cancel, one or several tasks you assigned or took over (pass merge=true to merge isolated worktrees and close in one call).",
		parameters,
		async execute(_id, params) {
			const ids: string[] = [];
			const seen = new Set<string>();
			for (const raw of [...(params.taskId ? [params.taskId] : []), ...(params.taskIds ?? [])]) {
				const clean = String(raw ?? "").trim();
				if (!clean || seen.has(clean)) continue;
				seen.add(clean);
				ids.push(clean);
			}
			if (ids.length === 0) return refused("finish_task requires taskId or a non-empty taskIds list");
			const requestId = nextRequestId("finish_task");
			const outcome = params.outcome === "cancelled" ? "cancelled" : "done";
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
