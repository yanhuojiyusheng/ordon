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
			'Launch department workflow(s) or rework an existing wfId (round N+1). Two exclusive forms: (1) 1-node shortcut { target, goal, ... } (direct report/sub-manager/peer/pool); (2) graph workspace { nodes, edges?, output? } (no "owner"/"boss" nodes). Every disconnected node or subgraph in nodes launches an independent parallel workflow (own wfId & lazy wt/<wfId>, returning as soon as done); chain host 0-token { run } checks, read-only evals, and fail->fix loops (max=1..5) with edges so hops auto-retry with 0 wake-ups. Example write + 0-token host gate loop: { nodes: { work: { target: "w1", goal: "...", writeScope: ["path/a"] }, gate: { run: ["..."] } }, edges: ["work -> gate", "gate -> work (fail, max=2)"] }. Clean-room explorer acceptance (strips [BOARD]/[FACTS], resets context, inherits parent goal): { target: "<explorer|explorer-pool>", independent: true }.',
		promptSnippet:
			"Launch or rework department workflows: 1-node shortcut { target, goal } or { nodes, edges } graph (disconnected subgraphs run in parallel).",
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
