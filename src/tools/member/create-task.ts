import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { dispatchMemberRequest, nextRequestId, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	target: Type.String({ description: "Required: recipient (name or codename) — only your direct subordinates in this department (including managers of direct sub-departments) or peer members (direct reports of the same parent and sibling managers)" }),
	title: Type.Optional(
		Type.String({
			description: "Optional: short task title of ≤20 characters (for the task tree, wait tree, stats and superior views of subordinate tasks; when omitted it is distilled from goal automatically)",
		}),
	),
	goal: Type.String({
		minLength: 1,
		description: "Required: only the goal, incremental change points or checks for this round (no background, boundaries, test commands or large chunks of concrete code)",
	}),
	parentTaskId: Type.Optional(
		Type.String({
			description: "Optional: parent task taskId. When omitted it is attached automatically only if you have exactly 1 active parent task (or exactly 1 queued when none is active); multiple candidates are refused, so specify it explicitly.",
		}),
	),
	files: Type.Optional(Type.Array(Type.String(), { description: "[Optional: entry files, file:line or worktree paths]" })),
	context: Type.Optional(
		Type.String({
			description: "Optional: only facts the recipient does not know yet (leave empty for anything already in [BOARD]/[FACTS] or in that member's conversation history)",
		}),
	),
	boundaries: Type.Optional(
		Type.Array(Type.String(), {
			description: "Optional: forbidden areas and boundary conditions to hold (short item list); leave empty for simple tasks",
		}),
	),
	verify: Type.Optional(Type.String({ description: "Optional: acceptance command or criterion; leave empty for pure lookups/summaries" })),
	isolate: Type.Optional(
		Type.Boolean({ description: "Optional: isolate parallel writes (true forces a dedicated git worktree for write tasks; mutually exclusive with readOnly: true)" }),
	),
	readOnly: Type.Optional(
		Type.Boolean({
			description: "Optional: read-only analysis task (true skips sub-department/parallel worktree isolation and the main write lock; at runtime only repo reads and writes under .pi/steward/tmp/ are allowed; mutually exclusive with isolate: true)",
		}),
	),
});

export function createMemberCreateTaskTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "create_task",
		label: "Create Task",
		exposure: "model-only",
		description:
			"Create a task for your direct subordinates in this department (including managers of direct sub-departments) or peer members (direct reports of the same parent and sibling managers); a new taskId is written into the recipient's [TASKS]. Never assign to boss, nor across levels or branches to ordinary members of other departments.",
		promptSnippet: "Assign a task contract to a direct subordinate or a peer member (same-parent direct reports and sibling managers) of this department.",
		parameters,
		async execute(_id, params) {
			const requestId = nextRequestId("create_task");
			return dispatchMemberRequest(
				{
					kind: "delegate",
					requestId,
					generation,
					target: params.target,
					task: params.goal,
					goal: params.goal,
					...(params.title !== undefined ? { title: params.title } : {}),
					...(params.parentTaskId?.trim() ? { parentTaskId: params.parentTaskId.trim() } : {}),
					...(params.files ? { files: params.files } : {}),
					...(params.context ? { context: params.context } : {}),
					...(params.boundaries ? { boundaries: params.boundaries } : {}),
					...(params.verify ? { verify: params.verify } : {}),
					...(params.isolate ? { isolate: true } : {}),
					...(params.readOnly ? { readOnly: true } : {}),
				},
				emit,
				callHost,
				{
					disconnectedText: "The front-end did not pick up this create_task (connection closed); try again when it is back.",
					submittedText: `Submitted to the front-end (request ${requestId}): create a task for ${params.target}. The acceptance result and taskId will be sent back to your session.`,
					submittedDetails: { target: params.target },
				},
			);
		},
	});
}
