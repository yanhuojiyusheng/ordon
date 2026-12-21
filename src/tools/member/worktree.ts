import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { WORKTREE_FILE_CATEGORIES, type WorktreeFileCategory } from "../../rack/rack-protocol.ts";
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

const managerParameters = Type.Object({
	action: Type.Enum(["list", "show", "init", "merge", "sync", "drop", "prune"], {
		description:
			"list=dept worktrees, show=diffs, init=create dept worktree, merge=merge sub-dept branch into dept branch (use finish_wf for wf-*), sync=pull superior baseline, drop=remove scratch/orphan, prune=clean stale",
	}),
	id: Type.Optional(Type.String({ description: "Single target id: wf-*, dept-*, or scratch-* (show/merge/drop)" })),
	ids: Type.Optional(Type.Array(Type.String(), { minItems: 1, description: "Batch target ids (show/drop only)" })),
	detail: showDetailSchema,
	files: showFilesSchema,
	include: showIncludeSchema,
	offset: showOffsetSchema,
	limit: showLimitSchema,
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
	id: Type.Optional(
		Type.String({
			description: "Target worktree id: wf-* or scratch-* (show/drop; create auto-binds single active write task)",
		}),
	),
	ids: Type.Optional(Type.Array(Type.String(), { minItems: 1, description: "Batch target ids (show/drop)" })),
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
			description:
				"Manage this department's main branch (init/sync/sub-dept merge), inspect worktree diffs (list/show), and clean scratch/orphan worktrees (drop/prune). For wf-* pipelines use finish_wf.",
			promptSnippet:
				"Manage department branch (init/sync/sub-dept merge), inspect diffs (list/show), or clean scratch/stale worktrees (use finish_wf for wf-*).",
			promptGuidelines: [
				"Use finish_wf({ wfId, merge: true }) to merge & settle wf-* workflows; use worktree for dept-* branch ops (init/sync/sub-dept merge), diff inspection (show), and scratch/orphan cleanup—never drop valid unmerged changes.",
			],
			parameters: managerParameters,
			async execute(_id, params) {
				const action = params.action;
				const rawParams = params as Record<string, unknown>;
				if (rawParams.finish !== undefined || rawParams.items !== undefined) {
					return refused(
						'worktree no longer accepts "finish" or "items"; use finish_wf({ wfId / items, merge: true }) to merge and settle workflows.',
					);
				}
				if (
					action !== "show" &&
					(params.files !== undefined || params.include !== undefined || params.offset !== undefined || params.limit !== undefined)
				) {
					return refused('worktree files, include, offset, and limit are only supported with action: "show".');
				}
				const legacySingle = typeof rawParams.taskId === "string" ? rawParams.taskId : undefined;
				const legacyBatch = Array.isArray(rawParams.taskIds) ? (rawParams.taskIds as string[]) : undefined;
				const singleParam = params.id !== undefined ? params.id : legacySingle;
				const batchParam = params.ids !== undefined ? params.ids : legacyBatch;
				if (singleParam !== undefined && batchParam !== undefined) {
					return refused("worktree cannot combine id and ids in the same call; pick one.");
				}
				if (action === "merge" && batchParam !== undefined) {
					return refused(
						"worktree merge only accepts a single id (for sub-department branches); use finish_wf({ items, merge: true }) to batch-merge workflows.",
					);
				}
				const taskId = singleParam?.trim();
				const taskIds = batchParam !== undefined ? cleanTaskIds(batchParam) : undefined;
				if (taskIds !== undefined && taskIds.length === 0) {
					return refused(`worktree ${action} ids must contain at least one non-empty id.`);
				}
				if (action === "merge" && !taskId) {
					return refused('worktree merge requires id (for sub-department branches; use finish_wf for wf-* pipelines)');
				}
				if ((action === "show" || action === "drop") && !taskId && !taskIds) {
					return refused(`worktree ${action} requires id or ids (use action: "list" to see the list of this department first)`);
				}
				if (action === "show" && taskIds && (params.files !== undefined || params.offset !== undefined || params.limit !== undefined)) {
					return refused("worktree show files, offset, and limit are only supported with single id (not batch ids); batch show supports detail and include.");
				}
				const showInclude = params.include as WorktreeFileCategory[] | undefined;
				const requestId = nextRequestId("worktree");
				const targetLabel = taskId ?? taskIds?.join(", ") ?? action;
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
			const rawParams = params as Record<string, unknown>;
			const legacySingle = typeof rawParams.taskId === "string" ? rawParams.taskId : undefined;
			const legacyBatch = Array.isArray(rawParams.taskIds) ? (rawParams.taskIds as string[]) : undefined;
			const singleParam = params.id !== undefined ? params.id : legacySingle;
			const batchParam = params.ids !== undefined ? params.ids : legacyBatch;
			if (singleParam !== undefined && batchParam !== undefined) {
				return refused("worktree cannot combine id and ids in the same call; pick one.");
			}
			if (
				action !== "show" &&
				(params.files !== undefined || params.include !== undefined || params.offset !== undefined || params.limit !== undefined)
			) {
				return refused('worktree files, include, offset, and limit are only supported with action: "show".');
			}
			const taskId = singleParam?.trim();
			const taskIds = batchParam !== undefined ? cleanTaskIds(batchParam) : undefined;
			const tag = params.tag?.trim();
			const from = params.from?.trim();
			if (taskIds !== undefined && taskIds.length === 0) {
				return refused(`worktree ${action} ids must contain at least one non-empty id.`);
			}
			if ((action === "show" || action === "drop") && !taskId && !taskIds) {
				return refused(`worktree ${action} requires id or ids (use action: "list" to see your worktrees first)`);
			}
			if (action === "show" && taskIds && (params.files !== undefined || params.offset !== undefined || params.limit !== undefined)) {
				return refused("worktree show files, offset, and limit are only supported with single id (not batch ids); batch show supports detail and include.");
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
