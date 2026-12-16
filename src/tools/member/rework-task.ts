import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { REWORK_MAX_CHARS, validateReworkText, type ContextMode } from "../../rack/rack-protocol.ts";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	taskId: Type.String({ minLength: 1, description: "Required: task number to send back for rework (only tasks you assigned yourself)" }),
	text: Type.String({
		minLength: 1,
		description: `Required: this round's incremental change requirements or acceptance gaps (within ${REWORK_MAX_CHARS} characters; name the problem, file:line and regression criteria; do not paste full raw logs)`,
	}),
	contextMode: Type.Optional(
		Type.Union([Type.Literal("continue"), Type.Literal("fresh"), Type.Literal("distilled")], {
			description:
				'Optional: context strategy for this rework round while keeping the same taskId and worktree ("continue" default, "fresh" clears prior history onto a clean root branch, "distilled" carries distilled read-only knowledge). Refused while actively streaming.',
		}),
	),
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
			if (!taskId) return refused("rework_task taskId cannot be empty");
			const checked = validateReworkText(params.text);
			if (!checked.ok) return refused(checked.message);
			const requestId = nextRequestId("rework_task");
			return dispatchMemberRequest(
				{
					kind: "rework_task",
					requestId,
					generation,
					taskId,
					text: checked.text,
					...(params.contextMode ? { contextMode: params.contextMode as ContextMode } : {}),
				},
				emit,
				callHost,
				{
					disconnectedText: "The front-end did not pick up this rework_task (connection closed); try again when it is back.",
					submittedText: `Submitted to the front-end (request ${requestId}): send task ${taskId} back for rework. The result will be sent back to your session.`,
					submittedDetails: { target: taskId },
				},
			);
		},
	});
}
