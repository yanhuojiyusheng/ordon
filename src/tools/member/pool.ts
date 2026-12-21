import { defineTool } from "@earendil-works/pi-coding-agent";
import { poolParametersSchema } from "../pool-schema.ts";
import {
	dispatchMemberRequest,
	nextRequestId,
	refused,
	type CallHostRpc,
	type EmitMemberEvent,
	type MemberRequestDetails,
} from "./request.ts";

export function createMemberPoolTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof poolParametersSchema, MemberRequestDetails>({
		name: "pool",
		label: "Pool",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"Manage homogeneous worker/reviewer/explorer pools of seated members inside your department (create/add/remove/dissolve/list; to hire new members into a pool, use hire({ pools })). Workflows targeting a pool via create_wf auto-claim an idle member or queue FIFO.",
		promptSnippet: "Manage seated department pools (create/add/remove/dissolve/list; use hire({ pools }) to hire).",
		parameters: poolParametersSchema,
		async execute(_id, params) {
			if ((params as Record<string, unknown>).hire !== undefined) {
				return refused(
					'pool only manages seated members and no longer accepts "hire"; use hire({ pools: [{ name, role, temporary?, members: [...], existingMembers?: [...] }] }) to hire and bind a pool atomically.',
				);
			}
			const action = params.action;
			const name = params.name?.trim();
			if (action !== "list" && !name) {
				return refused(`pool ${action} requires a non-empty pool name.`);
			}
			if (action === "create" && !params.role) {
				return refused('pool create requires role ("worker", "reviewer", or "explorer").');
			}
			if (action === "create" && !params.members?.length) {
				return refused(
					'pool create requires seated members[] (to hire and create a pool in one call, use hire({ pools: [{ name, role, temporary?, members: [...] }] })).',
				);
			}
			if (action === "remove" && !params.members?.length) {
				return refused("pool remove requires a non-empty members list.");
			}
			if (action === "add" && !params.members?.length) {
				return refused(
					'pool add requires seated members[] (to hire new members into a pool, use hire({ pools: [{ name, members: [...] }] })).',
				);
			}
			const requestId = nextRequestId("pool");
			const targetLabel = name || action;
			return dispatchMemberRequest(
				{
					kind: "pool",
					requestId,
					generation,
					action,
					...(name ? { name } : {}),
					...(params.role ? { role: params.role } : {}),
					...(params.members?.length ? { members: params.members } : {}),
					...(params.temporary !== undefined ? { temporary: params.temporary } : {}),
					...(params.releaseMembers !== undefined ? { releaseMembers: params.releaseMembers } : {}),
				},
				emit,
				callHost,
				{
					disconnectedText:
						"The front-end did not pick up this pool request (connection closed); try again when it is back.",
					submittedText: `Submitted to the front-end (request ${requestId}): pool ${action} (${targetLabel}). The result will be sent back to your session.`,
					submittedDetails: { target: targetLabel },
				},
			);
		},
	});
}
