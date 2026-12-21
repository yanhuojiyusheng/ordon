import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	action: Type.Optional(
		Type.Enum(["start", "list", "status", "cancel"], {
			description: "start=launch detached command (default with command), list=running/recent, status=tail log, cancel=kill",
		}),
	),
	command: Type.Optional(Type.String({ minLength: 1, description: "start: shell command (no git push or pure sleep)" })),
	id: Type.Optional(Type.String({ minLength: 1, description: "status/cancel: bg_task id" })),
	label: Type.Optional(Type.String({ description: "start: short display label" })),
	wfId: Type.Optional(Type.String({ description: "start: run in a subordinate workflow/sub-dept worktree (wfId or dept-*) instead of dept worktree" })),
	timeoutSeconds: Type.Optional(Type.Integer({ minimum: 10, maximum: 1800, description: "start: timeout in seconds (default 600)" })),
	tailLines: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: "status: redacted tail lines (default 40)" })),
});

export function createMemberBgTaskTool(
	generation: number,
	emit: EmitMemberEvent,
	callHost?: CallHostRpc,
) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "bg_task",
		label: "Background Task",
		exposure: "model-only",
		description:
			"Run long build/test commands asynchronously in your department worktree (max 2 concurrent; never git push). Notifies automatically on completion with check summary and commit drift.",
		promptSnippet: "Run long build/test commands in background (start/list/status/cancel).",
		parameters,
		async execute(_id, params) {
			const action = params.action ?? (params.command?.trim() ? "start" : "list");
			if (action === "start" && !params.command?.trim()) {
				return refused("bg_task start requires a non-empty command.");
			}
			if ((action === "status" || action === "cancel") && !params.id?.trim()) {
				return refused(`bg_task ${action} requires id.`);
			}
			const requestId = nextRequestId("bg_task");
			const legacyTaskId = (params as { taskId?: string }).taskId;
			const wfId = params.wfId?.trim() || legacyTaskId?.trim() || undefined;
			return dispatchMemberRequest(
				{
					kind: "bg_task",
					requestId,
					generation,
					action,
					...(params.command !== undefined ? { command: params.command.trim() } : {}),
					...(params.id !== undefined ? { id: params.id.trim() } : {}),
					...(params.label?.trim() ? { label: params.label.trim() } : {}),
					...(wfId ? { wfId, taskId: wfId } : {}),
					...(params.timeoutSeconds !== undefined ? { timeoutSeconds: params.timeoutSeconds } : {}),
					...(params.tailLines !== undefined ? { tailLines: params.tailLines } : {}),
				},
				emit,
				callHost,
				{
					disconnectedText: `bg_task ${action} was not sent (host connection unavailable).`,
					submittedText: `Submitted bg_task ${action} request (${requestId})`,
					submittedDetails: { bgTaskAction: action },
				},
			);
		},
	});
}
