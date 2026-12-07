import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { REWORK_MAX_CHARS, validateReworkText } from "../../rack/rack-protocol.ts";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	taskId: Type.String({ minLength: 1, description: "[必填] 要打回返工的任务编号（仅限你自己派出的任务）" }),
	text: Type.String({
		minLength: 1,
		maxLength: REWORK_MAX_CHARS,
		description: `[必填] 本轮增量修改要求或验收缺口（限 ${REWORK_MAX_CHARS} 字内，写清问题点、file:line 与回归判据；禁贴完整原始日志）`,
	}),
});

export function createMemberReworkTaskTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "rework_task",
		label: "Rework Task",
		exposure: "model-only",
		description:
			`显式打回你自己派出的任务返工：将待验收工单重新激活为 active、持久化最新返工要求至对方 [TASKS]、重挂原隔离 worktree 并入队执行（限 ${REWORK_MAX_CHARS} 字内）。若仅需在验收前核实事实而不重跑，请用 talk；若需求契约变化请用 update_task。`,
		promptSnippet: `显式打回你派出的 taskId 返工（重激活账本并重挂原 worktree，限 ${REWORK_MAX_CHARS} 字）。`,
		promptGuidelines: [
			"下属验收未通过需在原工单继续修改时调用 rework_task({ taskId, text })；纯询问事实不重跑请用 talk。",
		],
		parameters,
		async execute(_id, params) {
			const taskId = String(params.taskId ?? "").trim();
			if (!taskId) return refused("rework_task 的 taskId 不能为空");
			const checked = validateReworkText(params.text);
			if (!checked.ok) return refused(checked.message);
			const requestId = nextRequestId("rework_task");
			return dispatchMemberRequest(
				{ kind: "rework_task", requestId, generation, taskId, text: checked.text },
				emit,
				callHost,
				{
					disconnectedText: "前台没接住这条 rework_task（连接已断），等它回来再试。",
					submittedText: `已提交给前台（请求 ${requestId}）：打回任务 ${taskId} 返工。结果会发回你的会话。`,
					submittedDetails: { target: taskId },
				},
			);
		},
	});
}
