import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	action: Type.Enum(["create", "move", "lead", "dissolve"], {
		description:
			"create=new direct sub-dept from seated members, move=reassign non-managers, lead=change sub-manager, dissolve=empty-shell sub-dept only (live leave is CLI-only /steward dept suspend)",
	}),
	name: Type.Optional(Type.String({ description: "create: functional sub-department name (<=24 chars)" })),
	department: Type.Optional(Type.String({ description: "move/lead/dissolve: your department or direct sub-department" })),
	manager: Type.Optional(Type.String({ description: "lead/create: seated member name or codename" })),
	members: Type.Optional(Type.Array(Type.String(), { description: "move/create: existing non-manager member names or codenames" })),
	temporary: Type.Optional(Type.Boolean({ description: "create: temporary task-force sub-department" })),
});

export function createMemberDeptTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "dept",
		label: "Dept",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"Organize seated members into direct sub-departments (create/move/lead/dissolve; to hire a new sub-manager/staff, use hire({ departments })). Refreshes reporting chains automatically.",
		promptSnippet:
			"Organize seated members into direct sub-departments (create/move/lead/dissolve; use hire({ departments }) to hire).",
		parameters,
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
			if (action === "create" && (!(name || department) || !manager)) {
				return refused(
					"dept create requires a sub-department name and a seated manager (to hire a new sub-manager, use hire({ departments: [{ name, manager: {...}, existingMembers: [...] }] }))",
				);
			}
			if (action === "move" && (!(department || name) || !members?.length)) {
				return refused("dept move requires the target department and the members list");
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
