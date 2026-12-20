import { defineTool } from "@earendil-works/pi-coding-agent";
import { memberUpdateWfParametersSchema, parseWriteScopeShorthand } from "../wf-schema.ts";
import {
	dispatchMemberRequest,
	nextRequestId,
	refused,
	type CallHostRpc,
	type EmitMemberEvent,
	type MemberRequestDetails,
} from "./request.ts";

export function createMemberUpdateWfTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof memberUpdateWfParametersSchema, MemberRequestDetails>({
		name: "update_wf",
		label: "Update Workflow",
		exposure: "model-only",
		executionMode: "sequential",
		description: "Amend the contract of a running workflow node you own in-flight; use create_wf({ wfId, ... }) for returned workflows.",
		promptSnippet: "Amend a running workflow node contract you own.",
		parameters: memberUpdateWfParametersSchema,
		async execute(_id, params) {
			const wfId = params.wfId?.trim();
			if (!wfId) return refused("update_wf requires a non-empty wfId.");
			if (params.writeScope !== undefined) {
				try {
					parseWriteScopeShorthand(params.writeScope);
				} catch (error) {
					return refused((error as Error).message);
				}
			}
			const requestId = nextRequestId("update_wf");
			return dispatchMemberRequest(
				{
					kind: "update_wf",
					requestId,
					generation,
					...params,
					wfId,
				},
				emit,
				callHost,
				{
					disconnectedText:
						"The front-end did not pick up this update_wf request (connection closed); try again when it is back.",
					submittedText: `Submitted to the front-end (request ${requestId}): update_wf ${wfId}. The result will be sent back to your session.`,
					submittedDetails: { target: wfId },
				},
			);
		},
	});
}
