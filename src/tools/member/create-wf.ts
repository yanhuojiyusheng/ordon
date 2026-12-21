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
			'Launch department workflow(s) or rework an existing wfId (round N+1). Two exclusive forms: (1) default graph workspace { nodes, edges?, output? } (no "owner"/"boss" nodes) — every disconnected node/subgraph runs as an independent parallel workflow (own wfId & lazy wt/<wfId>), while connected hops (agents, host 0-token { run } gates, fail->fix loops with max=1..5) run with 0 superior wake-ups; (2) 1-node shortcut { target, goal, ... } for trivial 1-hop dispatch (direct report/sub-manager/peer/pool). Building blocks: parallel fan-out `{ nodes: { a: { target: "pool", goal: "..." }, b: { target: "pool", goal: "..." } } }`; write+gate+eval loop `{ nodes: { w: { target: "w1", goal: "...", writeScope: ["path/a"] }, g: { run: ["..."] }, e: { target: "r1", goal: "..." } }, edges: ["w -> g -> e", "g -> w (fail, max=2)", "e -> w (fail, max=1, pipe=full)"] }`; cross-wf/slice chaining `edges: ["<wfId>#ref -> next"]`; clean-room explorer acceptance (strips [BOARD]/[FACTS], resets context, inherits parent goal): `{ target: "<explorer|explorer-pool>", independent: true }`.',
		promptSnippet:
			"Launch/rework department workflows: default { nodes, edges } graph (parallel subgraphs + 0-token run gates & fail loops with 0 wake-ups) or { target, goal } shortcut.",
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
