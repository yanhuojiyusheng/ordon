import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	names: Type.Array(Type.String(), { minItems: 1, description: "Names of ordinary members of your department to suspend (fire)" }),
});

export function createFireTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "fire",
		label: "Fire",
		exposure: "model-only",
		executionMode: "sequential",
		description: "Suspend (fire) ordinary members of your department (by member name, several at once): stops them immediately and archives their workspace; boss can recall them within 30 minutes; re-hiring the same name opens a new generation session.",
		parameters,
		async execute(_id, params) {
			const names = params.names.map((name) => name.trim()).filter(Boolean);
			if (names.length === 0) return refused("fire requires at least one non-empty member name");
			const requestId = nextRequestId("fire");
			return dispatchMemberRequest(
				{ kind: "delegate", requestId, generation, target: "", task: "", fire: names },
				emit,
				callHost,
				{
					disconnectedText: "The front-end did not pick up this fire request (connection closed); try again when it is back.",
					submittedText: `Fire request handed to the front-end: ${names.join(", ")} (request ${requestId}). The result will be sent back to your session.`,
					submittedDetails: { names },
				},
			);
		},
	});
}
