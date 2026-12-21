import { defineTool } from "@earendil-works/pi-coding-agent";
import { memberFinishWfParametersSchema } from "../wf-schema.ts";
import {
	dispatchMemberRequest,
	nextRequestId,
	refused,
	type CallHostRpc,
	type EmitMemberEvent,
	type MemberRequestDetails,
} from "./request.ts";

export function createMemberFinishWfTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof memberFinishWfParametersSchema, MemberRequestDetails>({
		name: "finish_wf",
		label: "Finish Workflow",
		exposure: "model-only",
		executionMode: "sequential",
		description: "Settle/merge returned workflows into your department branch, or cancel workflows you own.",
		promptSnippet: "Settle/merge or cancel workflows you own.",
		parameters: memberFinishWfParametersSchema,
		async execute(_id, params) {
			if ((params as Record<string, unknown>).wfIds !== undefined) {
				return refused('finish_wf no longer accepts "wfIds"; use items: [{ wfId: "..." }, ...] (with optional top-level merge/outcome).');
			}
			if (params.items !== undefined && params.wfId !== undefined) {
				return refused("finish_wf cannot combine wfId and items; pick one.");
			}
			const hasIds = Boolean(params.wfId?.trim() || params.items?.length);
			if (!hasIds) return refused("finish_wf requires wfId or items.");
			const requestId = nextRequestId("finish_wf");
			const targetLabel = params.wfId?.trim() || `${params.items?.length ?? 1} wf(s)`;
			return dispatchMemberRequest(
				{
					kind: "finish_wf",
					requestId,
					generation,
					...params,
				},
				emit,
				callHost,
				{
					disconnectedText:
						"The front-end did not pick up this finish_wf request (connection closed); try again when it is back.",
					submittedText: `Submitted to the front-end (request ${requestId}): finish_wf (${targetLabel}). The result will be sent back to your session.`,
					submittedDetails: { target: targetLabel },
				},
			);
		},
	});
}
