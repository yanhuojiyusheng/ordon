import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { dispatchMemberRequest, nextRequestId, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	target: Type.String({ minLength: 1, description: "Required: member name or codename (a direct subordinate in this department, a manager of a direct sub-department, or a same-parent direct report / sibling manager)" }),
	text: Type.String({ minLength: 1, description: "Required: handover note body (markdown, appended with your signature)" }),
});

export function createNoteTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "note",
		label: "Note",
		exposure: "model-only",
		description: "Append a handover note (signed) to a direct subordinate in this department (including managers of direct sub-departments) or a peer member (same-parent direct reports and sibling managers); the recipient sees it automatically the next time they pick up a task.",
		parameters,
		async execute(_id, params) {
			const requestId = nextRequestId("note");
			return dispatchMemberRequest(
				{ kind: "note", requestId, generation, target: params.target, text: params.text },
				emit,
				callHost,
				{
					disconnectedText: "The front-end did not pick up this note (connection closed); try again when it is back.",
					submittedText: `Note request submitted (request ${requestId}). The front-end will send the result back to your session.`,
					submittedDetails: { target: params.target },
				},
			);
		},
	});
}
