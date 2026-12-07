import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	taskId: Type.String({ description: "要验收结单的任务编号（仅限你自己 create_task 派出的任务）" }),
	outcome: Type.Optional(
		Type.Enum(["done", "cancelled"], {
			description: "结单状态：done（默认，验收通过）或 cancelled（取消作废）",
		}),
	),
	summary: Type.Optional(
		Type.String({
			description: "[选填] 仅在 outcome=\"cancelled\" 时说明取消原因；常规 done 验收自动归档下属报告，请留空",
		}),
	),
});

export function createMemberFinishTaskTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "finish_task",
		label: "Finish Task",
		exposure: "model-only",
		description:
			"验收并正式结单一条你派出的任务（单条与多条任务统一走它）。结单后会落盘报告、从对方状态块 [TASKS] 删除该任务并重锚最新状态块。",
		promptSnippet: "验收通过或作废你自己派出的 taskId，从对方状态块中移除该任务。",
		promptGuidelines: [
			"下属或同级部长 report(kind=\"done\") 且核对无误后调 finish_task({ taskId }) 结单；验收不通过改调 rework_task({ taskId, text }) 打回。",
			"结单后若提示关联 worktree 已无效，及时调 worktree({ action: \"drop\", taskId }) 或 prune 清理。",
		],
		parameters,
		async execute(_id, params) {
			const taskId = String(params.taskId ?? "").trim();
			if (!taskId) return refused("finish_task 的 taskId 不能为空");
			const requestId = nextRequestId("finish_task");
			const outcome = params.outcome === "cancelled" ? "cancelled" : "done";
			return dispatchMemberRequest(
				{
					kind: "finish_task",
					requestId,
					generation,
					taskId,
					outcome,
					...(params.summary?.trim() ? { summary: params.summary.trim() } : {}),
				},
				emit,
				callHost,
				{
					disconnectedText: "前台没接住这条 finish_task（连接已断），等它回来再试。",
					submittedText: `已提交给前台（请求 ${requestId}）：结单任务 ${taskId}（${outcome}）。结果会发回你的会话。`,
					submittedDetails: { target: taskId },
				},
			);
		},
	});
}
