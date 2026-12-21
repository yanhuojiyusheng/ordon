import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	target: Type.String({ minLength: 1, description: "Direct subordinate, sub-manager, or peer name/codename" }),
	text: Type.String({ minLength: 1, description: "Concise handover tip (markdown)" }),
	wfId: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Live workflow ID for a workflow-scoped tip (survives loops/rework, auto-cleaned on finish_wf; omit for persistent project note)",
		}),
	),
});

export function createNoteTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "note",
		label: "Note",
		exposure: "model-only",
		description:
			"Prepend a silent handover tip (4,000-char cap) to a direct subordinate or peer's [NOTES] block without waking them (workflow-scoped with wfId, persistent otherwise).",
		parameters,
		async execute(_id, params) {
			const target = params.target.trim();
			if (!target) return refused("note target cannot be empty");
			const requestId = nextRequestId("note");
			const legacyTaskId = (params as { taskId?: string }).taskId;
			const wfId = params.wfId?.trim() || legacyTaskId?.trim() || undefined;
			return dispatchMemberRequest(
				{ kind: "note", requestId, generation, target, text: params.text, ...(wfId ? { wfId, taskId: wfId } : {}) },
				emit,
				callHost,
				{
					disconnectedText: "The front-end did not pick up this note (connection closed); try again when it is back.",
					submittedText: `Note request submitted (request ${requestId}). The front-end will send the result back to your session.`,
					submittedDetails: { target, ...(wfId ? { wfId, taskId: wfId } : {}) },
				},
			);
		},
	});
}
