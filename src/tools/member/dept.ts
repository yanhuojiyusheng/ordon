import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const hireManagerSchema = Type.Object(
	{
		name: Type.String({ description: "Stable ASCII id for the newly hired sub-department manager" }),
		codename: Type.Optional(Type.String({ description: "Person name; cannot be a job title" })),
		persona: Type.Optional(Type.String({ description: "Optional short style or expertise note" })),
		cloneFrom: Type.Optional(Type.String({ description: 'Optional: clone read-only research knowledge from "self" or a member of your department' })),
		cloneFocus: Type.Optional(Type.String({ description: "Optional focus hint (≤300 chars) if cloneFrom triggers compaction" })),
		temporary: Type.Optional(Type.Boolean({ description: "Optional: mark manager as temporary (auto-true inside a temporary sub-department)" })),
	},
	{
		description:
			"Optional (create only; mutually exclusive with manager): hire a new sub-department manager while creating the sub-department and moving existing non-manager direct members in one call.",
	},
);

const parameters = Type.Object({
	action: Type.Union([Type.Literal("create"), Type.Literal("move"), Type.Literal("lead"), Type.Literal("dissolve")], {
		description: "create creates a direct sub-department under your department (appointing an existing direct member via manager OR hiring a new manager via hireManager, optionally moving peer members in); move moves non-manager members between your department and its direct sub-departments; lead replaces or fills the manager of a direct sub-department; dissolve dissolves an empty-shell direct sub-department that has no serving members or sub-departments (it never puts a live department on leave; that is the CLI-only /steward dept suspend, and on a department with no members the CLI dissolves it permanently without recall)",
	}),
	name: Type.Optional(
		Type.String({
			description: "Name of the new direct sub-department (required for create, ≤24 characters). Use a function name (e.g. frontend team, quality team); never use a code directory or technical term",
		}),
	),
	department: Type.Optional(Type.String({ description: "Target department name (required for move / lead / dissolve; limited to your department or its direct sub-departments)" })),
	manager: Type.Optional(Type.String({ description: "Existing member name or codename of the sub-department manager (required for lead; for create, pass either manager or hireManager)" })),
	hireManager: Type.Optional(hireManagerSchema),
	members: Type.Optional(
		Type.Array(Type.String(), {
			description: "Names or codenames of existing non-manager members to move (required for move; optional for create)",
		}),
	),
	temporary: Type.Optional(
		Type.Boolean({
			description:
				"Optional (create only): create a temporary task-force sub-department (required under a temporary department; manager and all moved-in members must already be temporary; auto-dissolves when its manager's task finishes)",
		}),
	),
});

export function createMemberDeptTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "dept",
		label: "Dept",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"Sub-department organization tool for department managers: create a direct sub-department under your department (create, bounded by the max depth limit), move members between your department and its direct sub-departments (move), appoint or replace a direct sub-department manager (lead), dissolve empty-shell direct sub-departments (dissolve). After the change the affected members' roster entries and reporting chains refresh automatically with a silent notice; when creating or filling a sub-department, unfinished tasks you assigned to moved-in members hand over to the sub-department manager automatically.",
		promptSnippet: "Create direct sub-departments, move members, appoint sub-managers or dissolve empty-shell sub-departments (create/move/lead/dissolve).",
		parameters,
		async execute(_id, params) {
			const action = params.action;
			const name = params.name?.trim();
			const department = params.department?.trim();
			const manager = params.manager?.trim();
			const hireManager = params.hireManager;
			const members = params.members?.map((m) => m.trim()).filter(Boolean);
			if (action === "create") {
				if (manager && hireManager) {
					return refused("dept create accepts either manager (existing member) or hireManager (new hire), not both");
				}
				if (!(name || department) || (!manager && !hireManager?.name?.trim())) {
					return refused("dept create requires a sub-department name and either manager or hireManager");
				}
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
					...(hireManager ? { hireManager } : {}),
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
