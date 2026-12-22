import { defineTool } from "@earendil-works/pi-coding-agent";
import { flattenHireParams, hireToolDocs, memberHireParametersSchema } from "../hire-schema.ts";
import {
	dispatchMemberRequest,
	nextRequestId,
	refused,
	type CallHostRpc,
	type EmitMemberEvent,
	type MemberRequestDetails,
} from "./request.ts";

export function createHireTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	const docs = hireToolDocs("member");
	return defineTool<typeof memberHireParametersSchema, MemberRequestDetails>({
		name: "hire",
		label: "Hire",
		exposure: "model-only",
		executionMode: "sequential",
		description: docs.description,
		promptSnippet: docs.promptSnippet,
		parameters: memberHireParametersSchema,
		async execute(_id, params) {
			const flattened = flattenHireParams(params, "member");
			if (!flattened.ok) return refused(flattened.message);
			const requestId = nextRequestId("hire");
			return dispatchMemberRequest(
				{
					kind: "delegate",
					requestId,
					generation,
					target: "",
					task: "",
					hire: flattened.inputs,
					...(flattened.existingMoves.length > 0 ? { existingMoves: flattened.existingMoves } : {}),
					...(flattened.poolAttachments.length > 0 ? { poolAttachments: flattened.poolAttachments } : {}),
				},
				emit,
				callHost,
				{
					disconnectedText: "The front-end did not pick up this hire request (connection closed); try again when it is back.",
					submittedText: `Hire request handed to the front-end (${flattened.inputs.length} member(s), request ${requestId}); the front-end validates maxTeamSize and persists the roster, and the result will be sent back to your session.`,
					submittedDetails: { count: flattened.inputs.length },
				},
			);
		},
	});
}
