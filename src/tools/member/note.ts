import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	target: Type.String({ minLength: 1, description: "Required: member name or codename (a direct subordinate in this department, a manager of a direct sub-department, or a same-parent direct report / sibling manager)" }),
	text: Type.String({ minLength: 1, description: "Required: concise tip or handover note body (markdown; prepended at the top as numbered item 1. with your signature, 4,000-char cap with oldest trimmed from the tail)" }),
	taskId: Type.Optional(
		Type.String({
			minLength: 1,
			description:
				"Optional: open task ID belonging to target. When set, attaches a task-scoped note shown first in [NOTES] (preserved across rework_task and auto-cleaned when finish_task closes the task). Omit for a persistent project-scoped note that stays across tasks.",
		}),
	),
});

export function createNoteTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "note",
		label: "Note",
		exposure: "model-only",
		description:
			"Prepend a silent handover tip (numbered 1. 2. 3., newest first, 4,000-char cap) to a direct subordinate in this department (including managers of direct sub-departments) or a peer member (same-parent direct reports and sibling managers) without waking or interrupting them. Pass taskId to attach a task-scoped tip shown first in [NOTES] and auto-cleaned when finish_task closes the task; omit taskId for a persistent project-scoped note.",
		parameters,
		async execute(_id, params) {
			const target = params.target.trim();
			if (!target) return refused("note target cannot be empty");
			const requestId = nextRequestId("note");
			const taskId = params.taskId?.trim() || undefined;
			return dispatchMemberRequest(
				{ kind: "note", requestId, generation, target, text: params.text, ...(taskId ? { taskId } : {}) },
				emit,
				callHost,
				{
					disconnectedText: "The front-end did not pick up this note (connection closed); try again when it is back.",
					submittedText: `Note request submitted (request ${requestId}). The front-end will send the result back to your session.`,
					submittedDetails: { target, ...(taskId ? { taskId } : {}) },
				},
			);
		},
	});
}
