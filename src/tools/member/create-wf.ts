import { defineTool } from "@earendil-works/pi-coding-agent";
import {
	createWfToolDocs,
	memberCreateWfParametersSchema,
	normalizeCreateWfRequest,
	prepareCreateWfArguments,
	type MemberCreateWfParams,
} from "../wf-schema.ts";
import {
	dispatchMemberRequest,
	nextRequestId,
	refused,
	type CallHostRpc,
	type EmitMemberEvent,
	type MemberRequestDetails,
} from "./request.ts";

export function createMemberCreateWfTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	const docs = createWfToolDocs("member");
	return defineTool<typeof memberCreateWfParametersSchema, MemberRequestDetails>({
		name: "create_wf",
		label: "Create Workflow",
		exposure: "model-only",
		executionMode: "sequential",
		description: docs.description,
		promptSnippet: docs.promptSnippet,
		parameters: memberCreateWfParametersSchema,
		prepareArguments: (args) => prepareCreateWfArguments<MemberCreateWfParams>(args),
		async execute(_id, params) {
			try {
				normalizeCreateWfRequest(params, { allowBossRoot: false });
			} catch (error) {
				return refused((error as Error).message);
			}
			const requestId = nextRequestId("create_wf");
			const targetLabel =
				params.wfId?.trim() ||
				params.title?.trim() ||
				(params as MemberCreateWfParams).name?.trim() ||
				params.target?.trim() ||
				(params.nodes ? `${Object.keys(params.nodes).length} nodes` : "workflow");
			return dispatchMemberRequest(
				{
					kind: "create_wf",
					requestId,
					generation,
					...params,
				},
				emit,
				callHost,
				{
					disconnectedText:
						"The front-end did not pick up this create_wf request (connection closed); try again when it is back.",
					submittedText: `Submitted to the front-end (request ${requestId}): create_wf (${targetLabel}). The result will be sent back to your session.`,
					submittedDetails: { target: targetLabel },
				},
			);
		},
	});
}
