import { defineTool } from "@earendil-works/pi-coding-agent";
import { deptToolDocs, memberDeptParametersSchema } from "../org-tool-schemas.ts";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

export function createMemberDeptTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	const docs = deptToolDocs("member");
	return defineTool<typeof memberDeptParametersSchema, MemberRequestDetails>({
		name: "dept",
		label: "Dept",
		exposure: "model-only",
		executionMode: "sequential",
		description: docs.description,
		promptSnippet: docs.promptSnippet,
		parameters: memberDeptParametersSchema,
		async execute(_id, params) {
			if ((params as Record<string, unknown>).hireManager !== undefined) {
				return refused(
					'dept only operates on seated members and no longer accepts "hireManager"; use hire({ departments: [{ name, manager: {...}, existingMembers: [...] }] }) to create a sub-department with a new manager.',
				);
			}
			const action = params.action;
			const name = params.name?.trim();
			const department = params.department?.trim();
			const manager = params.manager?.trim();
			const members = params.members?.map((m) => m.trim()).filter(Boolean);
			const workflows = params.workflows?.map((w) => w.trim()).filter(Boolean);
			if (action === "create" && (!(name || department) || !manager)) {
				return refused(
					"dept create requires a sub-department name and a seated manager (to hire a new sub-manager, use hire({ departments: [{ name, manager: {...}, existingMembers: [...] }] }))",
				);
			}
			if (action === "move" && (!(department || name) || !members?.length)) {
				return refused("dept move requires the target department and the members list");
			}
			if (action === "transfer" && (!(department || name) || (!members?.length && !workflows?.length))) {
				return refused("dept transfer requires a direct sub-department and at least one member or workflow");
			}
			if (action === "lead" && (!(department || name) || !manager)) {
				return refused("dept lead requires a direct sub-department and the new manager");
			}
			if (action === "dissolve" && !(department || name)) {
				return refused("dept dissolve requires the name of the empty direct sub-department to dissolve");
			}
			const requestId = nextRequestId("dept");
			const targetLabel = name || department || action;
			return dispatchMemberRequest(
				{
					kind: "dept",
					requestId,
					generation,
					action,
					...(name ? { name } : {}),
					...(department ? { department } : {}),
					...(manager ? { manager } : {}),
					...(members?.length ? { members } : {}),
					...(workflows?.length ? { workflows } : {}),
					...(params.preview === true ? { preview: true } : {}),
					...(params.temporary !== undefined ? { temporary: params.temporary } : {}),
				},
				emit,
				callHost,
				{
					disconnectedText: "The front-end did not pick up this dept request (connection closed); try again when it is back.",
					submittedText: `Submitted to the front-end (request ${requestId}): dept ${action} (${targetLabel}). The result will be sent back to your session.`,
					submittedDetails: { target: targetLabel },
				},
			);
		},
	});
}
