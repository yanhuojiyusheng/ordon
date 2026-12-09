import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	taskId: Type.String({ minLength: 1, description: "[必填] 你派出的未结单 taskId" }),
	title: Type.Optional(
		Type.String({
			description: "[选填] 更新后的 ≤20 字简短任务标题（传空串清空，不传保留原值）",
		}),
	),
	goal: Type.Optional(
		Type.String({
			minLength: 1,
			description: "[选填] 更新后的核心目标或修改点（不传则保留原 goal）",
		}),
	),
	files: Type.Optional(
		Type.Array(Type.String(), {
			description: "[选填] 更新后的入口文件、file:line 或 worktree 路径（传 [] 清空，不传保留）",
		}),
	),
	context: Type.Optional(
		Type.String({
			description: "[选填] 更新后的前置事实（传空串清空，不传保留）",
		}),
	),
	boundaries: Type.Optional(
		Type.Array(Type.String(), {
			description: "[选填] 更新后的边界条件词条（传 [] 清空，不传保留）",
		}),
	),
	verify: Type.Optional(
		Type.String({
			description: "[选填] 更新后的验收命令或判据（传空串清空，不传保留）",
		}),
	),
});

export function createMemberUpdateTaskTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "update_task",
		label: "Update Task",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"局部修改由你本人派出的未结单任务契约；契约先写入任务账本，对方 [TASKS] 状态块同步仅为尽力而为，未确认送达时对方下一轮/重连或 get_task 仍可读到（若原处于 pending_review 会自动重激活并重挂原 worktree；返工只短时观察，未确认时回执以账本为准）。只传需要改的字段。",
		promptSnippet: "局部修订你派出的未结单任务契约字段。",
		parameters,
		async execute(_id, params) {
			const cleanId = params.taskId.trim();
			if (!cleanId) return refused("update_task 的 taskId 不能为空");
			const hasAny =
				params.title !== undefined ||
				params.goal !== undefined ||
				params.files !== undefined ||
				params.context !== undefined ||
				params.boundaries !== undefined ||
				params.verify !== undefined;
			if (!hasAny) {
				return refused("update_task 至少需要提供一项要修改的字段");
			}
			const requestId = nextRequestId("update_task");
			return dispatchMemberRequest(
				{
					kind: "update_task",
					requestId,
					generation,
					taskId: cleanId,
					...(params.title !== undefined ? { title: params.title } : {}),
					...(params.goal !== undefined ? { goal: params.goal } : {}),
					...(params.files !== undefined ? { files: params.files } : {}),
					...(params.context !== undefined ? { context: params.context } : {}),
					...(params.boundaries !== undefined ? { boundaries: params.boundaries } : {}),
					...(params.verify !== undefined ? { verify: params.verify } : {}),
				},
				emit,
				callHost,
				{
					disconnectedText: "前台没接住这条 update_task（连接已断），等它回来再试。",
					submittedText: `已提交任务修改（请求 ${requestId}，taskId=${cleanId}），处理结果会发回你的会话。`,
					submittedDetails: { target: cleanId },
				},
			);
		},
	});
}
