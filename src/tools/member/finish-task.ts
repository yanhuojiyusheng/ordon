import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	taskId: Type.Optional(
		Type.String({ description: "单条结单时的任务编号（仅限你自己 create_task 派出或接管的任务）" }),
	),
	taskIds: Type.Optional(
		Type.Array(Type.String(), {
			description: "批量结单的任务编号列表（一次结清多条你派出或接管的待验收任务，内部自动按子单优先于父单顺序执行）",
		}),
	),
	outcome: Type.Optional(
		Type.Enum(["done", "cancelled"], {
			description: "结单状态：done（默认，验收通过）或 cancelled（取消作废；批量时作用于本次全部任务）",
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
		executionMode: "sequential",
		description:
			"验收并正式结单一条或多条你派出/接管的任务（单条传 taskId，多条传 taskIds 一次批量结清）。结单后会落盘报告、从对方状态块 [TASKS] 删除该任务并重锚最新状态块。",
		promptSnippet: "验收结单或取消单条（taskId）或多条（taskIds）你本人派出/接管的任务。",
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
