import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { REWORK_MAX_CHARS, validateReworkText } from "../../rack/rack-protocol.ts";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	taskId: Type.String({ minLength: 1, description: "Required: task number to send back for rework (only tasks you assigned yourself)" }),
	text: Type.String({
		minLength: 1,
		description: `Required: this round's incremental change requirements or acceptance gaps (within ${REWORK_MAX_CHARS} characters; name the problem, file:line and regression criteria; do not paste full raw logs)`,
	}),
});

export function createMemberReworkTaskTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "rework_task",
		label: "Rework Task",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			`Explicitly send a task you assigned yourself back for rework: reactivate the pending-review ticket, persist the latest rework requirements into the recipient's [TASKS], reattach the original isolated worktree and queue it for execution (within ${REWORK_MAX_CHARS} characters). An idle recipient is reactivated to active immediately; when that member already has a turn running, the task is queued first and only executes once its turn comes and the original worktree is switched back. Use talk when you only need to verify facts before acceptance without rerunning, and update_task when the task contract changes.`,
		promptSnippet: `Send an assigned taskId back for rework and reattach its original worktree (within ${REWORK_MAX_CHARS} characters, persisted into the recipient's [TASKS]).`,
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
