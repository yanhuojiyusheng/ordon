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
			'Create and launch one or more one-shot workflows within your department (or start rework round N+1 on an existing wfId). Shapes: single shortcut ({ target, goal, writeScope?, readOnly?, files?, options? }), parallel batch ({ items: [...] }), or multi-step graph ({ nodes, edges?, output? }). Never include "owner" in nodes/edges/output. Disjoint connected components run independently and return immediately. Write pipelines lazily allocate a shared worktree (wt/<wfId>) and pause in awaiting_settlement until finish_wf({ wfId, merge: true }), finish_wf({ wfId, outcome: "cancelled" }), or rework via create_wf({ wfId, ... }). Pure read-only pipelines auto-complete with zero finish_wf calls.',
		promptSnippet:
			"Create a single shortcut, parallel batch (items), multi-step graph (nodes + edges), or rework round N+1 on an existing wfId.",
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
