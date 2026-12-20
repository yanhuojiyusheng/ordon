import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { WORKTREE_FILE_CATEGORIES, type WorktreeFileCategory, type WorktreeMergeItem } from "../../rack/rack-protocol.ts";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const showDetailSchema = Type.Optional(
	Type.Enum(["summary", "full"], {
		description: "show: summary=file counts (batch default), full=paginated diff (single default)",
	}),
);
const showFilesSchema = Type.Optional(
	Type.Array(Type.String({ minLength: 1 }), {
		minItems: 1,
		description: "show (single): repo-relative file/dir filters",
	}),
);
const showIncludeSchema = Type.Optional(
	Type.Array(Type.Enum([...WORKTREE_FILE_CATEGORIES]), {
		minItems: 1,
		description: "show: category filter (default: all, priority-ordered)",
	}),
);
const showOffsetSchema = Type.Optional(
	Type.Integer({
		minimum: 0,
		description: "show (single, full): 0-indexed diff line offset (default 0)",
	}),
);
const showLimitSchema = Type.Optional(
	Type.Integer({
		minimum: 1,
		maximum: 500,
		description: "show (single, full): diff lines per page (default 200)",
	}),
);

const managerMergeItemSchema = Type.Object({
	taskId: Type.String({ minLength: 1 }),
	keepWorktree: Type.Optional(Type.Boolean()),
	commit: Type.Optional(Type.String()),
});

const managerParameters = Type.Object({
	action: Type.Enum(["list", "show", "init", "merge", "sync", "drop", "prune"], {
		description: "list=dept worktrees, show=diffs, init=create dept worktree, merge=into dept branch, sync=pull superior baseline, drop=remove invalid/scratch, prune=clean stale",
	}),
	taskId: Type.Optional(Type.String({ description: "Single target id (show/merge/drop)" })),
	taskIds: Type.Optional(Type.Array(Type.String(), { minItems: 1, description: "Batch target ids (show/merge/drop)" })),
	detail: showDetailSchema,
	files: showFilesSchema,
	include: showIncludeSchema,
	offset: showOffsetSchema,
	limit: showLimitSchema,
	items: Type.Optional(
		Type.Array(managerMergeItemSchema, {
			minItems: 1,
			description: "merge: batch entries with per-item keepWorktree/commit",
		}),
	),
	finish: Type.Optional(Type.Boolean({ description: "merge: also close each merged subordinate task (outcome=done)" })),
	keepWorktree: Type.Optional(
		Type.Boolean({
			description: "merge (sub-dept): incremental merge keeping sub-department worktree open",
		}),
	),
	commit: Type.Optional(
		Type.String({
			description: "merge (sub-dept, implies keepWorktree): promote specific ancestor SHA",
		}),
	),
});

const workerParameters = Type.Object({
	action: Type.Enum(["list", "show", "create", "drop"], {
		description: "list=your worktrees, show=diffs, create=scratch worktree in own folder (max 2/task), drop=delete own scratch worktree",
	}),
	taskId: Type.Optional(
		Type.String({
			description: "Target worktree id (show/drop; create auto-binds single active write task)",
		}),
	),
	taskIds: Type.Optional(Type.Array(Type.String(), { minItems: 1, description: "Batch target ids (show/drop)" })),
	detail: showDetailSchema,
	files: showFilesSchema,
	include: showIncludeSchema,
	offset: showOffsetSchema,
	limit: showLimitSchema,
	tag: Type.Optional(Type.String({ description: "create: short lowercase label (default exp1/exp2)" })),
	from: Type.Optional(Type.String({ description: "create: starting git ref or SHA (default current HEAD)" })),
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
			description: "Manage this department's main branch and subordinate isolated git worktrees (never merge into the superior branch yourself).",
			promptSnippet: "Manage department and subordinate worktrees (init/list/show/merge/sync/drop/prune).",
			promptGuidelines: [
				"Merge accepted work into the department branch with merge (or batch items + finish: true), and use sync to pull the superior baseline; never drop valid unmerged changes.",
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
		description: "Inspect your own worktrees or manage personal scratch worktrees in your member folder (never run raw `git worktree` in bash).",
		promptSnippet: "Inspect your worktrees or create/drop personal scratch worktrees (list/show/create/drop).",
		promptGuidelines: [
			"Use create only when you need a separate experimental checkout; drop it when done and keep final deliverables in your main task worktree.",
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
