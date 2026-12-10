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
			description: "Finish state: done (default, accepted) or cancelled (voided; in a batch it applies to every task in this call)",
		}),
	),
	summary: Type.Optional(
		Type.String({
			description: "Optional: explain the cancellation reason only when outcome=\"cancelled\"; a regular done acceptance archives subordinate reports automatically, so leave it empty",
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
			"Accept and formally finish one or more tasks you assigned or took over (pass taskId for one, or taskIds to finish several at once). Finishing writes the report to disk, deletes the task from the recipient's [TASKS] status block and re-anchors the latest status block.",
		promptSnippet: "Accept and finish, or cancel, a single task (taskId) or several tasks (taskIds) you assigned or took over.",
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
			if (ids.length === 0) return refused("finish_task 需要提供 taskId 或非空的 taskIds 列表");
			const requestId = nextRequestId("finish_task");
			const outcome = params.outcome === "cancelled" ? "cancelled" : "done";
			const label = ids.join("、");
			return dispatchMemberRequest(
				{
					kind: "finish_task",
					requestId,
					generation,
					...(ids.length === 1 ? { taskId: ids[0]! } : { taskIds: ids }),
					outcome,
					...(params.summary?.trim() ? { summary: params.summary.trim() } : {}),
				},
				emit,
				callHost,
				{
					disconnectedText: "前台没接住这条 finish_task（连接已断），等它回来再试。",
					submittedText: `已提交给前台（请求 ${requestId}）：结单任务 ${label}（${outcome}）。结果会发回你的会话。`,
					submittedDetails: { target: label },
				},
			);
		},
	});
}
