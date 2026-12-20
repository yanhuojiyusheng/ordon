import { defineTool } from "@earendil-works/pi-coding-agent";
import { memberCreateWfParametersSchema, normalizeCreateWfRequest } from "../wf-schema.ts";
import {
	dispatchMemberRequest,
	nextRequestId,
	refused,
	type CallHostRpc,
	type EmitMemberEvent,
	type MemberRequestDetails,
} from "./request.ts";

export function createMemberCreateWfTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof memberCreateWfParametersSchema, MemberRequestDetails>({
		name: "create_wf",
		label: "Create Workflow",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			'Launch department workflow(s) or rework an existing wfId (round N+1). Exclusive forms: (1) single: { target, goal, ... }; (2) parallel batch: { items: [...] }; (3) graph: { nodes, edges?, output? } (no "owner" nodes).',
		promptSnippet: "Launch or rework department workflows: single, parallel items, or nodes+edges graph.",
		parameters: memberCreateWfParametersSchema,
		async execute(_id, params) {
			try {
				normalizeCreateWfRequest(params, { allowBossRoot: false });
			} catch (error) {
				return refused((error as Error).message);
			}
			const requestId = nextRequestId("create_wf");
			const targetLabel =
				params.wfId?.trim() ||
				params.name?.trim() ||
				params.target?.trim() ||
				(params.items?.length ? `${params.items.length} items` : undefined) ||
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
