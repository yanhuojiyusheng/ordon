import { defineTool } from "@earendil-works/pi-coding-agent";
import {
	bgTaskToolDocs,
	leafBgTaskParametersSchema,
	memberBgTaskParametersSchema,
} from "../org-tool-schemas.ts";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

export function createMemberBgTaskTool(
	generation: number,
	role: string | undefined,
	emit: EmitMemberEvent,
	callHost?: CallHostRpc,
) {
	const isManager = role === "manager";
	const docs = bgTaskToolDocs(isManager ? "member" : "leaf");
	const parameters = isManager ? memberBgTaskParametersSchema : leafBgTaskParametersSchema;
	return defineTool<typeof memberBgTaskParametersSchema, MemberRequestDetails>({
		name: "bg_task",
		label: "Background Task",
		exposure: "model-only",
		description: docs.description,
		promptSnippet: docs.promptSnippet,
		parameters: parameters as typeof memberBgTaskParametersSchema,
		async execute(_id, params) {
			const action = params.action ?? (params.command?.trim() ? "start" : isManager ? "list" : "status");
			if (action === "start" && !params.command?.trim()) {
				return refused("bg_task start requires a non-empty command.");
			}
			if (isManager && (action === "status" || action === "cancel") && !params.id?.trim()) {
				return refused(`bg_task ${action} requires id.`);
			}
			const requestId = nextRequestId("bg_task");
			const legacyTaskId = (params as { taskId?: string }).taskId;
			const wfId = isManager ? params.wfId?.trim() || legacyTaskId?.trim() || undefined : undefined;
			const snapshotId = isManager ? params.snapshotId?.trim() || undefined : undefined;
			return dispatchMemberRequest(
				{
					kind: "bg_task",
					requestId,
					generation,
					action,
					...(params.command !== undefined ? { command: params.command.trim() } : {}),
					...(params.id?.trim() ? { id: params.id.trim() } : {}),
					...(params.label?.trim() ? { label: params.label.trim() } : {}),
					...(wfId ? { wfId, taskId: wfId } : {}),
					...(snapshotId ? { snapshotId } : {}),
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
