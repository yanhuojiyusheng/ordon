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
			"Manage homogeneous leaf-member pools (worker or reviewer only; no manager, no sub-departments) inside your own department. Tasks dispatched to a pool via create_task or workflow automatically claim an idle member or wait in the pool's shared FIFO queue until any member frees up; once claimed, rework sticks to that member's worktree and context. Actions: create, add, remove, dissolve, list.",
		promptSnippet:
			"Create/manage homogeneous worker or reviewer pools inside your department (create/add/remove/dissolve/list).",
		parameters: poolParametersSchema,
		async execute(_id, params) {
			const action = params.action;
			const name = params.name?.trim();
			if (action !== "list" && !name) {
				return refused(`pool ${action} requires a non-empty pool name.`);
			}
			if (action === "create" && !params.role) {
				return refused('pool create requires role ("worker" or "reviewer").');
			}
			if (action === "remove" && !params.members?.length) {
				return refused("pool remove requires a non-empty members list.");
			}
			if (action === "add" && !params.members?.length && !params.hire?.length) {
				return refused("pool add requires members and/or hire.");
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
					...(params.hire?.length ? { hire: params.hire } : {}),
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
