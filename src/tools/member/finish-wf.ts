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
		description:
			'Settle or cancel one or more workflows you own (wfId, wfIds, or per-item items). With outcome="done" (default), pass merge: true to merge each workflow worktree into your department main branch (--no-ff) and clean it up. With outcome="cancelled", aborts running steps/commands and drops the worktree.',
		promptSnippet: "Settle/merge or cancel one or more workflows you own (wfId, wfIds, or items with merge=true).",
		parameters: memberFinishWfParametersSchema,
		async execute(_id, params) {
			if (params.items !== undefined && (params.wfId !== undefined || params.wfIds !== undefined)) {
				return refused("finish_wf cannot combine items with wfId or wfIds; pick one.");
			}
			const hasIds = Boolean(params.wfId?.trim() || params.wfIds?.some((s) => s.trim()) || params.items?.length);
			if (!hasIds) return refused("finish_wf requires wfId, wfIds, or items.");
			const requestId = nextRequestId("finish_wf");
			const targetLabel = params.wfId?.trim() || `${params.items?.length ?? params.wfIds?.length ?? 1} wf(s)`;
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
