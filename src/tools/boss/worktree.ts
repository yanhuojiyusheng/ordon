import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	action: Type.Union([
		Type.Literal("list"),
		Type.Literal("show"),
		Type.Literal("merge"),
		Type.Literal("drop"),
		Type.Literal("prune"),
	], {
		description: "list shows the list; show shows the diff; merge merges back into the local base branch (never pushes); drop discards changes and cleans up; prune safely cleans up invalid/empty/merged worktrees and merged orphan branches",
	}),
	taskId: Type.Optional(Type.String({ description: "Target task id (required for show / merge / drop)" })),
	strategy: Type.Optional(
		Type.Enum(["squash", "no-ff"], {
			description: "Optional, merge only: merging into the root main branch defaults to squash (compressed into 1 clean single-parent linear commit); merging into a nested department main branch is fixed to no-ff to preserve the baseline. Pass no-ff explicitly to keep topology on the root branch; passing squash for a nested target is rejected before any Git change",
		}),
	),
	message: Type.Optional(
		Type.String({
			description: "Optional, merge only: custom merge commit message for the root main branch (e.g. \"fix(lock): ...\"; defaults to the task title when omitted)",
		}),
	),
	keepWorktree: Type.Optional(
		Type.Boolean({
			description: "Optional, merge only (department main-branch worktrees): set true for a non-destructive incremental merge of committed department history into the base branch while keeping the department worktree, active resident manager, and open child worktrees intact (Land-and-Split)",
		}),
	),
	commit: Type.Optional(
		Type.String({
			description: "Optional, merge only (department main-branch worktrees, implies keepWorktree: true): promote a specific verified ancestor commit SHA on the department branch into the base branch without merging newer WIP commits or disrupting active residents/child worktrees",
		}),
	),
	force: Type.Optional(
		Type.Boolean({
			description: "Optional, drop only: set true to allow force-discarding a worktree that still holds uncommitted changes or unmerged commits (default false, safely blocking valid work)",
		}),
	),
	includeSquashed: Type.Optional(
		Type.Boolean({
			description: "Optional, prune only: set true to also clean up orphan temporary branches whose non-empty net changes git cherry confirms were already squash-merged into HEAD (default false)",
		}),
	),
	allTeams: Type.Optional(
		Type.Boolean({
			description: "Optional, prune only: set true to scan every steward team branch prefix (still skipping worktrees checked out by any active task and unmerged branches; default false covers only the current and retired teams)",
		}),
	),
	dryRun: Type.Optional(
		Type.Boolean({
			description: "Optional, prune only: set true to only preview the worktrees/branches that would be pruned or kept, without deleting anything",
		}),
	),
});

export function createWorktreeTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "worktree",
		label: "Worktree",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"Controlled management of isolated git worktrees for parallel-write tasks and top-level department main branches: list shows the list, show shows the diff, merge merges back into the local base branch and cleans up (the root main branch defaults to squash into a single clean linear commit, nested department main branches default to no-ff to preserve the baseline, never git push), drop discards changes, prune safely cleans invalid worktrees and merged orphan branches.",
		promptSnippet: "View, merge (root defaults to squash, nested departments to no-ff), drop, or prune isolated git worktrees.",
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			if (params.action === "list") {
				const records = runtime.worktreeList();
				const text =
					records.length === 0
						? "No task has an isolated worktree."
						: records
								.map((r) => {
									const tag =
										r.kind === "department" && r.department
											? ` [department branch:${r.department}]`
											: r.kind === "scratch"
												? ` [experimental scratch${r.ownerTaskId ? ` for ${r.ownerTaskId}` : ""}]`
												: "";
									return `${r.taskId}${tag}  ${r.branch}  base ${r.base || "unknown"}  ${r.path}`;
								})
								.join("\n");
				return { content: [{ type: "text", text }], details: { ok: true, action: "list", records } };
			}

			if (params.action === "prune") {
				const blocked = runtime.blockedFromEditing();
				if (blocked) {
					return {
						content: [{ type: "text", text: blocked }],
						details: { ok: false, blocked: true, action: "prune" },
						isError: true,
					};
				}
				const result = runtime.pruneWorktrees({
					pruneOrphanBranches: true,
					...(params.includeSquashed ? { includeSquashed: true } : {}),
					...(params.allTeams ? { allTeams: true } : {}),
					...(params.dryRun ? { dryRun: true } : {}),
				});
				return {
					content: [{ type: "text", text: result.message }],
					details: {
						ok: result.ok,
						action: "prune",
						prunedIds: result.prunedIds,
						prunedBranches: result.prunedBranches,
						keptOrphanBranches: result.keptOrphanBranches,
						...(result.dryRun ? { dryRun: true } : {}),
					},
					isError: !result.ok,
				};
			}

			const taskId = params.taskId?.trim();
			if (!taskId) {
				return {
					content: [{ type: "text", text: `worktree ${params.action} requires taskId (use action: "list" to see them first)` }],
					details: { ok: false, action: params.action },
					isError: true,
				};
			}

			if (params.action === "show") {
				const result = runtime.inspectWorktree(taskId);
				const text = result.diff ? `${result.message}\n\n${result.diff}` : result.message;
				return {
					content: [{ type: "text", text }],
					details: { ok: result.ok, action: "show", taskId },
					isError: !result.ok,
				};
			}

			const blocked = runtime.blockedFromEditing();
			if (blocked) {
				return {
					content: [{ type: "text", text: blocked }],
					details: { ok: false, blocked: true, action: params.action, taskId },
					isError: true,
				};
			}

			// Go through the safe entry point: pre-check (in-flight / subordinate dependencies / effective content), release the seated manager only for a department main branch, and rebind automatically on failure.
			const result = await runtime.settleWorktree(taskId, params.action, {
				force: params.force === true,
				...(params.action === "merge" && params.strategy ? { strategy: params.strategy } : {}),
				...(params.action === "merge" && params.message?.trim() ? { message: params.message.trim() } : {}),
				...(params.action === "merge" && params.keepWorktree ? { keepWorktree: true } : {}),
				...(params.action === "merge" && params.commit?.trim() ? { commit: params.commit.trim() } : {}),
			});
			return {
				content: [{ type: "text", text: result.message }],
				details: { ok: result.ok, action: params.action, taskId },
				isError: !result.ok,
			};
		},
	};
}
