import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { WORKTREE_FILE_CATEGORIES, type WorktreeFileCategory, type WorktreeMergeItem } from "../../rack/rack-protocol.ts";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const showFilesSchema = Type.Optional(
	Type.Array(Type.String({ minLength: 1 }), {
		minItems: 1,
		description: "Optional, show only (single taskId): repo-relative file paths (or directory prefixes) to drill down into directly",
	}),
);
const showIncludeSchema = Type.Optional(
	Type.Array(Type.Enum([...WORKTREE_FILE_CATEGORIES]), {
		minItems: 1,
		description: "Optional, show only: filter by file categories (\"source\" | \"tests\" | \"config\" | \"docs\" | \"other\"); default shows all in priority order source -> tests -> config -> docs -> other",
	}),
);
const showOffsetSchema = Type.Optional(
	Type.Integer({
		minimum: 0,
		description: "Optional, show only (single taskId, detail=\"full\"): 0-indexed diff line offset for pagination (default 0)",
	}),
);
const showLimitSchema = Type.Optional(
	Type.Integer({
		minimum: 1,
		maximum: 500,
		description: "Optional, show only (single taskId, detail=\"full\"): max diff lines per page (default 200, max 500)",
	}),
);

const managerMergeItemSchema = Type.Object({
	taskId: Type.String({ minLength: 1, description: "Target subordinate task or sub-department main branch taskId" }),
	keepWorktree: Type.Optional(
		Type.Boolean({
			description: "Optional (sub-department main-branch worktrees): incremental merge keeping the sub-department worktree open (mutually exclusive with finish: true)",
		}),
	),
	commit: Type.Optional(
		Type.String({
			description: "Optional (sub-department main-branch worktrees, implies keepWorktree: true): promote a specific ancestor commit SHA (mutually exclusive with finish: true)",
		}),
	),
});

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
				"list lists the worktrees of this department and its direct sub-departments; show shows diffs (supports batch taskIds + detail=\"summary\"|\"full\"); init creates this department's main branch and worktree on demand; merge merges subordinate or direct sub-department branches into this department's main branch (supports batch items/taskIds + finish=true); sync merges the superior's latest baseline into this department's main branch (conflicts stay in this department's worktree for you to resolve); drop cleans up invalid or scratch worktrees (supports batch taskIds); prune bulk-cleans invalid and closed-task scratch worktrees of this department",
		},
	),
	taskId: Type.Optional(Type.String({ description: "Target task, experimental scratch, or sub-department main branch taskId (for single show / merge / drop; leave empty for init / sync; mutually exclusive with taskIds and items)" })),
	taskIds: Type.Optional(
		Type.Array(Type.String(), {
			minItems: 1,
			description: "Optional batch target taskIds for show / merge / drop (mutually exclusive with taskId and items; show defaults to detail=\"summary\" in batch mode)",
		}),
	),
	detail: Type.Optional(
		Type.Enum(["summary", "full"], {
			description: "Optional, show only: \"summary\" returns category-grouped file counts (SOURCE/TESTS/CONFIG/DOCS/OTHER) without patch lines (default for batch taskIds); \"full\" adds priority-ordered paginated diff lines (default for single taskId)",
		}),
	),
	files: showFilesSchema,
	include: showIncludeSchema,
	offset: showOffsetSchema,
	limit: showLimitSchema,
	items: Type.Optional(
		Type.Array(managerMergeItemSchema, {
			minItems: 1,
			description: "Optional, merge only: batch merge entries (mutually exclusive with taskId and taskIds); merged serially, skipping remaining entries if a real Git conflict occurs in your department worktree",
		}),
	),
	finish: Type.Optional(
		Type.Boolean({
			description: "Optional, merge only: when true, atomically close each merged subordinate task (outcome=\"done\") right after merging cleanly (cannot be combined with keepWorktree or commit)",
		}),
	),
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
				"list lists your own task worktree and personal experimental scratch worktrees; show shows diff/status of your own worktree(s) (supports batch taskIds + detail=\"summary\"|\"full\"); create creates a disposable experimental scratch worktree inside your own member folder (members/<you>/worktrees/scratch-<taskId>-<tag>, max 2 per active write task, never via raw bash `git worktree`); drop deletes ONLY your own experimental scratch worktree(s) (supports batch taskIds; task worktrees created by your superior cannot be dropped by you)",
		},
	),
	taskId: Type.Optional(
		Type.String({
			description:
				"Target worktree id (for single show / drop, mutually exclusive with taskIds; optional for create — auto-binds when you hold a single active write task)",
		}),
	),
	taskIds: Type.Optional(
		Type.Array(Type.String(), {
			minItems: 1,
			description: "Optional batch target worktree ids for show / drop (mutually exclusive with taskId; show defaults to detail=\"summary\" in batch mode)",
		}),
	),
	detail: Type.Optional(
		Type.Enum(["summary", "full"], {
			description: "Optional, show only: \"summary\" returns category-grouped file counts (SOURCE/TESTS/CONFIG/DOCS/OTHER) without patch lines (default for batch taskIds); \"full\" adds priority-ordered paginated diff lines (default for single taskId)",
		}),
	),
	files: showFilesSchema,
	include: showIncludeSchema,
	offset: showOffsetSchema,
	limit: showLimitSchema,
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

function cleanTaskIds(raw: readonly string[]): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const id of raw) {
		const clean = String(id ?? "").trim();
		if (!clean || seen.has(clean)) continue;
		seen.add(clean);
		out.push(clean);
	}
	return out;
}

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
				"Tool for managing this department's main branch and isolated git worktrees: create the department main branch on demand (init), inspect layered diffs grouped by SOURCE/TESTS/CONFIG/DOCS/OTHER (show, supports batch taskIds, detail=\"summary\"|\"full\", files, include, offset, limit), merge subordinate or sub-department branches into the department main branch (merge, supports batch items/taskIds + finish=true), line up the superior baseline and resolve conflicts yourself (sync), and clean up invalid or experimental scratch isolation dirs (drop / prune). Never merge this department's main branch into the superior main branch yourself — the final merge happens when the superior accepts.",
			promptSnippet: "Manage this department's main branch and subordinate isolated worktrees (init/list/show with detail/files/include/offset/limit/merge/sync/drop/prune; supports batch taskIds/items + finish=true).",
			promptGuidelines: [
				"Once acceptance criteria are met, merge into the department main branch with merge (or batch items + finish: true), and use sync to line up the superior branch on a baseline conflict; never drop valid unmerged changes.",
			],
			parameters: managerParameters,
			async execute(_id, params) {
				const action = params.action;
				if (params.finish === true && action !== "merge") {
					return refused('worktree finish=true is only supported with action: "merge".');
				}
				if (params.items !== undefined && action !== "merge") {
					return refused('worktree items is only supported with action: "merge".');
				}
				if (
					action !== "show" &&
					(params.files !== undefined || params.include !== undefined || params.offset !== undefined || params.limit !== undefined)
				) {
					return refused('worktree files, include, offset, and limit are only supported with action: "show".');
				}
				const selectorCount =
					(params.taskId !== undefined ? 1 : 0) +
					(params.taskIds !== undefined ? 1 : 0) +
					(params.items !== undefined ? 1 : 0);
				if (selectorCount > 1) {
					return refused("worktree cannot combine taskId, taskIds, and items in the same call; pick one.");
				}
				const taskId = params.taskId?.trim();
				const taskIds = params.taskIds !== undefined ? cleanTaskIds(params.taskIds) : undefined;
				let items: WorktreeMergeItem[] | undefined;
				if (params.items !== undefined) {
					if (params.items.length === 0) return refused("worktree merge items must be a non-empty array.");
					items = params.items.map((item) => ({
						taskId: item.taskId.trim(),
						...(item.keepWorktree ? { keepWorktree: true } : {}),
						...(item.commit?.trim() ? { commit: item.commit.trim() } : {}),
					}));
					if (items.some((item) => !item.taskId)) {
						return refused("Every worktree merge item requires a non-empty taskId.");
					}
				}
				if (taskIds !== undefined && taskIds.length === 0) {
					return refused(`worktree ${action} taskIds must contain at least one non-empty taskId.`);
				}
				if ((action === "show" || action === "merge" || action === "drop") && !taskId && !taskIds && !items) {
					return refused(`worktree ${action} requires taskId${action === "merge" ? ", taskIds, or items" : " or taskIds"} (use action: "list" to see the list of this department first)`);
				}
				if (action === "show" && taskIds && (params.files !== undefined || params.offset !== undefined || params.limit !== undefined)) {
					return refused("worktree show files, offset, and limit are only supported with single taskId (not batch taskIds); batch show supports detail and include.");
				}
				const showInclude = params.include as WorktreeFileCategory[] | undefined;
				const requestId = nextRequestId("worktree");
				const targetLabel = taskId ?? taskIds?.join(", ") ?? items?.map((i) => i.taskId).join(", ") ?? action;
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
						...(taskIds ? { taskIds } : {}),
						...(action === "show" && params.detail ? { detail: params.detail } : {}),
						...(action === "show" && params.files !== undefined ? { files: params.files } : {}),
						...(action === "show" && showInclude !== undefined ? { include: showInclude } : {}),
						...(action === "show" && params.offset !== undefined ? { offset: params.offset } : {}),
						...(action === "show" && params.limit !== undefined ? { limit: params.limit } : {}),
						...(action === "merge" && items ? { items } : {}),
						...(action === "merge" && params.finish ? { finish: true } : {}),
						...(action === "merge" && params.keepWorktree ? { keepWorktree: true } : {}),
						...(action === "merge" && params.commit?.trim() ? { commit: params.commit.trim() } : {}),
					},
					emit,
					callHost,
					{
						disconnectedText: "The front-end did not pick up this worktree request (connection closed); try again when it is back.",
						submittedText: `Submitted to the front-end (request ${requestId}): worktree ${action}${targetLabel !== action ? ` (${targetLabel})` : ""}. ${initNote}`,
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
			"Self-service git worktree tool for your own workspace: list your task worktree and personal experimental scratch worktrees (list), inspect their layered diff/status grouped by SOURCE/TESTS/CONFIG/DOCS/OTHER (show, supports batch taskIds, detail=\"summary\"|\"full\", files, include, offset, limit), create a disposable experimental scratch worktree strictly inside your own member folder (create, max 2 per active write task), and delete your own experimental scratch worktrees when finished (drop, supports batch taskIds). Never run raw `git worktree` in bash; task worktrees created by your superior cannot be dropped by you, and any leftover experimental scratch worktrees are auto-reclaimed when the task settles or closes.",
		promptSnippet: "Inspect layered worktree diffs (detail/files/include/offset/limit + batch taskIds) or create/drop personal experimental scratch worktrees in your own member folder (list/show/create/drop).",
		promptGuidelines: [
			"Use worktree({ action: \"create\" }) only when you genuinely need a separate experimental checkout (e.g. comparing approaches or clean replay); drop it with worktree({ action: \"drop\", taskId }) when done, and keep final deliverables in your main task worktree.",
		],
		parameters: workerParameters,
		async execute(_id, params) {
			const action = params.action;
			if (params.taskId !== undefined && params.taskIds !== undefined) {
				return refused("worktree cannot combine taskId and taskIds in the same call; pick one.");
			}
			if (
				action !== "show" &&
				(params.files !== undefined || params.include !== undefined || params.offset !== undefined || params.limit !== undefined)
			) {
				return refused('worktree files, include, offset, and limit are only supported with action: "show".');
			}
			const taskId = params.taskId?.trim();
			const taskIds = params.taskIds !== undefined ? cleanTaskIds(params.taskIds) : undefined;
			const tag = params.tag?.trim();
			const from = params.from?.trim();
			if (taskIds !== undefined && taskIds.length === 0) {
				return refused(`worktree ${action} taskIds must contain at least one non-empty taskId.`);
			}
			if ((action === "show" || action === "drop") && !taskId && !taskIds) {
				return refused(`worktree ${action} requires taskId or taskIds (use action: "list" to see your worktrees first)`);
			}
			if (action === "show" && taskIds && (params.files !== undefined || params.offset !== undefined || params.limit !== undefined)) {
				return refused("worktree show files, offset, and limit are only supported with single taskId (not batch taskIds); batch show supports detail and include.");
			}
			const showInclude = params.include as WorktreeFileCategory[] | undefined;
			const requestId = nextRequestId("worktree");
			const targetLabel = taskId ?? taskIds?.join(", ") ?? tag ?? action;
			return dispatchMemberRequest(
				{
					kind: "worktree",
					requestId,
					generation,
					action,
					...(taskId ? { taskId } : {}),
					...(taskIds ? { taskIds } : {}),
					...(action === "show" && params.detail ? { detail: params.detail } : {}),
					...(action === "show" && params.files !== undefined ? { files: params.files } : {}),
					...(action === "show" && showInclude !== undefined ? { include: showInclude } : {}),
					...(action === "show" && params.offset !== undefined ? { offset: params.offset } : {}),
					...(action === "show" && params.limit !== undefined ? { limit: params.limit } : {}),
					...(action === "create" && tag ? { tag } : {}),
					...(action === "create" && from ? { from } : {}),
				},
				emit,
				callHost,
				{
					disconnectedText: "The front-end did not pick up this worktree request (connection closed); try again when it is back.",
					submittedText: `Submitted to the front-end (request ${requestId}): worktree ${action}${targetLabel !== action ? ` (${targetLabel})` : ""}. The result will be sent back to your session.`,
					submittedDetails: { target: targetLabel },
				},
			);
		},
	});
}
