import { defineTool } from "@earendil-works/pi-coding-agent";
import { workflowParametersSchema } from "../workflow-schema.ts";
import {
	dispatchMemberRequest,
	nextRequestId,
	refused,
	type CallHostRpc,
	type EmitMemberEvent,
	type MemberRequestDetails,
} from "./request.ts";

export function createMemberWorkflowTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof workflowParametersSchema, MemberRequestDetails>({
		name: "workflow",
		label: "Workflow",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"Orchestrate multi-step work, shell gates, and read-only evaluations inside your department as a live durable DAG across direct reports, pools, and sub-department managers. Supports upstream piping, conditional branches, bounded auto-rework loops, silent intermediate handoffs, and consolidated per-wave wake-up cards. Never auto-merges into the department main branch. Actions: create, add, status, retry, cancel.",
		promptSnippet:
			"Run or expand a live DAG workflow inside your department (create/add/status/retry/cancel).",
		parameters: workflowParametersSchema,
		async execute(_id, params) {
			const action = params.action;
			const wfId = params.workflowId?.trim();
			if ((action === "add" || action === "retry" || action === "cancel") && !wfId) {
				return refused(`workflow ${action} requires workflowId.`);
			}
			if ((action === "create" || action === "add") && !params.nodes?.length) {
				return refused(`workflow ${action} requires a non-empty nodes array.`);
			}
			const requestId = nextRequestId("workflow");
			const targetLabel = wfId || params.name?.trim() || action;
			return dispatchMemberRequest(
				{
					kind: "workflow",
					requestId,
					generation,
					action,
					...(wfId ? { workflowId: wfId } : {}),
					...(params.name?.trim() ? { name: params.name.trim() } : {}),
					...(params.parentTaskId?.trim() ? { parentTaskId: params.parentTaskId.trim() } : {}),
					...(params.nodes?.length ? { nodes: params.nodes } : {}),
					...(params.nodeIds?.length ? { nodeIds: params.nodeIds } : {}),
					...(params.closeSources !== undefined ? { closeSources: params.closeSources } : {}),
					...(params.resetRounds !== undefined ? { resetRounds: params.resetRounds } : {}),
					...(params.reason?.trim() ? { reason: params.reason.trim() } : {}),
				},
				emit,
				callHost,
				{
					disconnectedText:
						"The front-end did not pick up this workflow request (connection closed); try again when it is back.",
					submittedText: `Submitted to the front-end (request ${requestId}): workflow ${action} (${targetLabel}). The result will be sent back to your session.`,
					submittedDetails: { target: targetLabel },
				},
			);
		},
	});
}
