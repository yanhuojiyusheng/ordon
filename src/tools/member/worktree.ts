import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const managerParameters = Type.Object({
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
				"list lists the worktrees of this department and its direct sub-departments; show shows a diff; init creates this department's main branch and worktree on demand; merge merges a subordinate member's or a direct sub-department branch into this department's main branch and cleans up; sync merges the superior's latest baseline into this department's main branch (conflicts stay in this department's worktree for you to resolve); drop cleans up an invalid or experimental scratch worktree; prune bulk-cleans invalid worktrees and closed-task scratch worktrees of this department",
		},
	),
	taskId: Type.Optional(Type.String({ description: "Target task, experimental scratch, or sub-department main branch taskId (required for show / merge / drop; leave empty for init / sync to act on this department's main branch)" })),
	keepWorktree: Type.Optional(
		Type.Boolean({
			description: "Optional, merge only (sub-department main-branch worktrees): set true for a non-destructive incremental merge of committed sub-department history into your department main branch while keeping the sub-department worktree, its resident manager, and its open child worktrees intact",
		}),
	),
	commit: Type.Optional(
		Type.String({
			description: "Optional, merge only (sub-department main-branch worktrees, implies keepWorktree: true): promote a specific verified ancestor commit SHA from the sub-department branch into your department main branch without disrupting active work",
		}),
	),
});

const workerParameters = Type.Object({
	action: Type.Union(
		[
			Type.Literal("list"),
			Type.Literal("show"),
			Type.Literal("create"),
			Type.Literal("drop"),
		],
		{
			description:
				"list lists your own task worktree and personal experimental scratch worktrees; show shows diff/status of one of your own worktrees; create creates a disposable experimental scratch worktree inside your own member folder (members/<you>/worktrees/scratch-<taskId>-<tag>, max 2 per active write task, never via raw bash `git worktree`); drop deletes ONLY one of your own experimental scratch worktrees (task worktrees created by your superior cannot be dropped by you)",
		},
	),
	taskId: Type.Optional(
		Type.String({
			description:
				"Target worktree id (required for show and drop; optional for create — auto-binds when you hold a single active write task)",
		}),
	),
	tag: Type.Optional(
		Type.String({
			description:
				"Optional short lowercase label for create (e.g. 'alt-fix' or 'repro'; defaults to exp1/exp2)",
		}),
	),
	from: Type.Optional(
		Type.String({
			description:
				"Optional starting git ref or commit SHA for create (defaults to your current task worktree HEAD, or repo HEAD when not isolated)",
		}),
	),
});

export function createMemberWorktreeTool(
	generation: number,
	role: string | undefined,
	emit: EmitMemberEvent,
	callHost?: CallHostRpc,
) {
	if (role === "manager") {
		return defineTool<typeof managerParameters, MemberRequestDetails>({
			name: "worktree",
			label: "Worktree",
			exposure: "model-only",
			executionMode: "sequential",
			description:
				"Tool for managing this department's main branch and isolated git worktrees: create the department main branch on demand (init), inspect diffs (show), merge subordinate or sub-department branches into the department main branch (merge), line up the superior baseline and resolve conflicts yourself (sync), and clean up invalid or experimental scratch isolation dirs (drop / prune). Never merge this department's main branch into the superior main branch yourself — the final merge happens when the superior accepts.",
			promptSnippet: "Manage this department's main branch and subordinate isolated worktrees (init/list/show/merge/sync/drop/prune).",
			promptGuidelines: [
				"Once acceptance criteria are met, merge into the department main branch with merge, and use sync to line up the superior branch on a baseline conflict; never drop valid unmerged changes.",
			],
			parameters: managerParameters,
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
						...(action === "merge" && params.keepWorktree ? { keepWorktree: true } : {}),
						...(action === "merge" && params.commit?.trim() ? { commit: params.commit.trim() } : {}),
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

	return defineTool<typeof workerParameters, MemberRequestDetails>({
		name: "worktree",
		label: "Worktree",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"Self-service git worktree tool for your own workspace: list your task worktree and personal experimental scratch worktrees (list), inspect their diff/status (show), create a disposable experimental scratch worktree strictly inside your own member folder (create, max 2 per active write task), and delete your own experimental scratch worktrees when finished (drop). Never run raw `git worktree` in bash; task worktrees created by your superior cannot be dropped by you, and any leftover experimental scratch worktrees are auto-reclaimed when the task settles or closes.",
		promptSnippet: "Inspect your worktrees or create/drop personal experimental scratch worktrees in your own member folder (list/show/create/drop).",
		promptGuidelines: [
			"Use worktree({ action: \"create\" }) only when you genuinely need a separate experimental checkout (e.g. comparing approaches or clean replay); drop it with worktree({ action: \"drop\", taskId }) when done, and keep final deliverables in your main task worktree.",
		],
		parameters: workerParameters,
		async execute(_id, params) {
			const action = params.action;
			const taskId = params.taskId?.trim();
			const tag = params.tag?.trim();
			const from = params.from?.trim();
			if ((action === "show" || action === "drop") && !taskId) {
				return refused(`worktree ${action} requires taskId (use action: "list" to see your worktrees first)`);
			}
			const requestId = nextRequestId("worktree");
			const targetLabel = taskId ?? tag ?? action;
			return dispatchMemberRequest(
				{
					kind: "worktree",
					requestId,
					generation,
					action,
					...(taskId ? { taskId } : {}),
					...(action === "create" && tag ? { tag } : {}),
					...(action === "create" && from ? { from } : {}),
				},
				emit,
				callHost,
				{
					disconnectedText: "The front-end did not pick up this worktree request (connection closed); try again when it is back.",
					submittedText: `Submitted to the front-end (request ${requestId}): worktree ${action}${taskId ? ` (${taskId})` : ""}. The result will be sent back to your session.`,
					submittedDetails: { target: targetLabel },
				},
			);
		},
	});
}
