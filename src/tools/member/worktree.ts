import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	action: Type.Union(
		[
			Type.Literal("list"),
			Type.Literal("show"),
			Type.Literal("init"),
			Type.Literal("merge"),
			Type.Literal("sync"),
			Type.Literal("drop"),
			Type.Literal("prune"),
		],
		{
			description:
				"list lists the worktrees of this department and its direct sub-departments; show shows a diff; init creates this department's main branch and worktree on demand; merge merges a subordinate member's or a direct sub-department branch into this department's main branch and cleans up; sync merges the superior's latest baseline into this department's main branch (conflicts stay in this department's worktree for you to resolve); drop cleans up an invalid worktree; prune bulk-cleans invalid worktrees of this department",
		},
	),
	taskId: Type.Optional(Type.String({ description: "Target task or sub-department main branch taskId (required for show / merge / drop; leave empty for init / sync to act on this department's main branch)" })),
});

export function createMemberWorktreeTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "worktree",
		label: "Worktree",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"Tool for managing this department's main branch and isolated git worktrees: create the department main branch on demand (init), inspect diffs (show), merge subordinate or sub-department branches into the department main branch (merge), line up the superior baseline and resolve conflicts yourself (sync), and clean up invalid isolation dirs (drop / prune). Never merge this department's main branch into the superior main branch yourself — the final merge happens when the superior accepts.",
		promptSnippet: "Manage this department's main branch and subordinate isolated worktrees (init/list/show/merge/sync/drop/prune).",
		promptGuidelines: [
			"Once acceptance criteria are met, merge into the department main branch with merge, and use sync to line up the superior branch on a baseline conflict; never drop valid unmerged changes.",
		],
		parameters,
		async execute(_id, params) {
			const action = params.action;
			const taskId = params.taskId?.trim();
			if ((action === "show" || action === "merge" || action === "drop") && !taskId) {
				return refused(`worktree ${action} requires taskId (use action: "list" to see the list of this department first)`);
			}
			const requestId = nextRequestId("worktree");
			const targetLabel = taskId ?? action;
			const initNote = action === "init"
				? "The directory switch takes effect only after you end this turn: end the turn first and edit files only after you receive the \"switched into the department worktree\" receipt; after that every task you take keeps you in the department worktree, so no init is needed again."
				: "The result will be sent back to your session.";
			return dispatchMemberRequest(
				{
					kind: "worktree",
					requestId,
					generation,
					action,
					...(taskId ? { taskId } : {}),
				},
				emit,
				callHost,
				{
					disconnectedText: "The front-end did not pick up this worktree request (connection closed); try again when it is back.",
					submittedText: `Submitted to the front-end (request ${requestId}): worktree ${action}${taskId ? ` (${taskId})` : ""}. ${initNote}`,
					submittedDetails: { target: targetLabel },
				},
			);
		},
	});
}
