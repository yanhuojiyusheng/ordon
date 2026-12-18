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
			'Orchestrate multi-step work inside your department as a durable control-flow graph that starts at and returns to you (owner). nodes: id -> { target, goal } (direct report, department pool, or sub-department manager) | { run: [cmds] } (0-token shell pass/fail) | { owner: true } (checkpoint). edges: arrows like "fix -> check (fail, max=2)"; nodes without edges connect to owner, loops need max=N or a checkpoint. Never merges into the department branch: settle with finish_task. Actions: create, resume, add, status, retry, cancel.',
		promptSnippet:
			"Run a nodes+edges workflow graph inside your department (create/resume/add/status/retry/cancel).",
		parameters: workflowParametersSchema,
		async execute(_id, params) {
			const action = params.action;
			const wfId = params.workflowId?.trim();
			if ((action === "resume" || action === "add" || action === "retry" || action === "cancel") && !wfId) {
				return refused(`workflow ${action} requires workflowId.`);
			}
			const nodeCount = params.nodes ? Object.keys(params.nodes).length : 0;
			if (action === "create" && nodeCount === 0) {
				return refused("workflow create requires a non-empty nodes map.");
			}
			if (action === "add" && nodeCount === 0 && !params.edges?.length) {
				return refused("workflow add requires nodes and/or edges.");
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
					...(nodeCount ? { nodes: params.nodes } : {}),
					...(params.edges?.length ? { edges: params.edges } : {}),
					...(params.nodeId?.trim() ? { nodeId: params.nodeId.trim() } : {}),
					...(params.branch?.trim() ? { branch: params.branch.trim() } : {}),
					...(params.note?.trim() ? { note: params.note.trim() } : {}),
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
