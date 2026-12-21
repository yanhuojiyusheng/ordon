import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { WORKTREE_FILE_CATEGORIES, type WorktreeFileCategory } from "../../rack/rack-protocol.js";
import { workflowWorktreeOwnershipBlockReason } from "../../workflow/graph-store.js";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	action: Type.Enum(["list", "show", "merge", "drop", "prune"], {
		description:
			"list=active worktrees, show=diffs, merge=merge standing dept-* branch into base (use finish_wf for wf-*), drop=discard orphan/non-workflow worktree, prune=clean stale/merged",
	}),
	taskId: Type.Optional(Type.String({ description: "Single target id (show/merge/drop)" })),
	taskIds: Type.Optional(Type.Array(Type.String(), { minItems: 1, description: "Batch target ids (show/drop only)" })),
	detail: Type.Optional(
		Type.Enum(["summary", "full"], {
			description: "show: summary=file counts (batch default), full=paginated diff (single default)",
		}),
	),
	files: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), {
			minItems: 1,
			description: "show (single): repo-relative file/dir filters",
		}),
	),
	include: Type.Optional(
		Type.Array(Type.Enum([...WORKTREE_FILE_CATEGORIES]), {
			minItems: 1,
			description: "show: category filter (default: all, priority-ordered)",
		}),
	),
	offset: Type.Optional(
		Type.Integer({
			minimum: 0,
			description: "show (single, full): 0-indexed diff line offset (default 0)",
		}),
	),
	limit: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: 500,
			description: "show (single, full): diff lines per page (default 200)",
		}),
	),
	strategy: Type.Optional(
		Type.Enum(["squash", "no-ff"], {
			description: "merge: root defaults to squash, nested dept is no-ff",
		}),
	),
	message: Type.Optional(
		Type.String({
			description: "merge: custom root commit message (defaults to branch/task title)",
		}),
	),
	keepWorktree: Type.Optional(
		Type.Boolean({
			description: "merge (dept): incremental merge keeping department worktree open",
		}),
	),
	commit: Type.Optional(
		Type.String({
			description: "merge (dept, implies keepWorktree): promote specific ancestor SHA",
		}),
	),
	force: Type.Optional(Type.Boolean({ description: "drop: force-discard unmerged changes (default false)" })),
	includeSquashed: Type.Optional(
		Type.Boolean({
			description: "prune: include orphan branches verified squash-merged via git cherry",
		}),
	),
	allTeams: Type.Optional(
		Type.Boolean({
			description: "prune: scan all team branch prefixes (default: current + retired)",
		}),
	),
	dryRun: Type.Optional(Type.Boolean({ description: "prune: preview without deleting" })),
});

function dedupeTaskIds(raw: readonly string[]): string[] {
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

export function createWorktreeTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "worktree",
		label: "Worktree",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"Inspect worktrees/diffs (list/show), prune stale/merged branches, merge standing dept-* branches, or drop non-workflow/orphan worktrees (local-only, never git push). For wf-* pipelines use finish_wf.",
		promptSnippet:
			"Inspect diffs (list/show), prune stale branches, merge standing dept-* branches, or drop non-workflow worktrees (use finish_wf for wf-*).",
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			const rawParams = params as Record<string, unknown>;
			if (rawParams.finish !== undefined || rawParams.items !== undefined) {
				return {
					content: [
						{
							type: "text",
							text: 'Refused: worktree no longer accepts "finish" or "items"; use finish_wf({ wfId / wfIds / items, merge: true }) to merge and settle workflows.',
						},
					],
					details: { ok: false, action: params.action },
					isError: true,
				};
			}
			if (
				params.action !== "show" &&
				(params.files !== undefined || params.include !== undefined || params.offset !== undefined || params.limit !== undefined)
			) {
				return {
					content: [{ type: "text", text: 'Refused: files, include, offset, and limit are only supported with action: "show".' }],
					details: { ok: false, action: params.action },
					isError: true,
				};
			}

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

			if (params.taskId !== undefined && params.taskIds !== undefined) {
				return {
					content: [{ type: "text", text: "Refused: worktree cannot combine taskId and taskIds in the same call; pick one." }],
					details: { ok: false, action: params.action },
					isError: true,
				};
			}

			if (params.action === "show") {
				const include = params.include as WorktreeFileCategory[] | undefined;
				if (params.taskIds !== undefined) {
					if (params.files !== undefined || params.offset !== undefined || params.limit !== undefined) {
						return {
							content: [{ type: "text", text: "Refused: files, offset, and limit are only supported with single taskId (not batch taskIds); batch show supports detail and include." }],
							details: { ok: false, action: "show" },
							isError: true,
						};
					}
					const ids = dedupeTaskIds(params.taskIds);
					if (ids.length === 0) {
						return {
							content: [{ type: "text", text: "worktree show taskIds must contain at least one non-empty taskId." }],
							details: { ok: false, action: "show" },
							isError: true,
						};
					}
					const detail = params.detail ?? "summary";
					const results: Array<{ taskId: string; ok: boolean; text: string }> = [];
					for (const id of ids) {
						const res = runtime.inspectWorktree(id, {
							detail,
							...(include !== undefined ? { include } : {}),
						});
						const body = detail === "full" && res.diff ? `${res.message}\n\n${res.diff}` : res.message;
						results.push({ taskId: id, ok: res.ok, text: body });
					}
					const succeeded = results.filter((r) => r.ok).length;
					const failed = results.length - succeeded;
					const sections = results.map(
						(r, idx) => `=== [${idx + 1}/${results.length}] ${r.taskId} (${r.ok ? "OK" : "FAILED"}) ===\n${r.text}`,
					);
					const header = `Batch worktree show: ${succeeded}/${results.length} ok${failed > 0 ? `, ${failed} failed` : ""} (detail=${detail})`;
					return {
						content: [{ type: "text", text: `${header}\n\n${sections.join("\n\n")}` }],
						details: { ok: failed === 0, action: "show", detail, taskIds: ids, succeeded, failed, results },
						isError: failed > 0,
					};
				}

				const taskId = params.taskId?.trim();
				if (!taskId) {
					return {
						content: [{ type: "text", text: 'worktree show requires taskId or taskIds (use action: "list" to see them first)' }],
						details: { ok: false, action: "show" },
						isError: true,
					};
				}
				const detail = params.detail ?? "full";
				const result = runtime.inspectWorktree(taskId, {
					detail,
					...(params.files !== undefined ? { files: params.files } : {}),
					...(include !== undefined ? { include } : {}),
					...(params.offset !== undefined ? { offset: params.offset } : {}),
					...(params.limit !== undefined ? { limit: params.limit } : {}),
				});
				const text = detail === "full" && result.diff ? `${result.message}\n\n${result.diff}` : result.message;
				return {
					content: [{ type: "text", text }],
					details: { ok: result.ok, action: "show", taskId, detail },
					isError: !result.ok,
				};
			}

			const blocked = runtime.blockedFromEditing();
			if (blocked) {
				return {
					content: [{ type: "text", text: blocked }],
					details: { ok: false, blocked: true, action: params.action, ...(params.taskId ? { taskId: params.taskId.trim() } : {}) },
					isError: true,
				};
			}

			if (params.action === "merge") {
				if (params.taskIds !== undefined) {
					return {
						content: [
							{
								type: "text",
								text: "Refused: worktree merge only accepts a single taskId (for standing dept-* branches); use finish_wf({ wfIds / items, merge: true }) to batch-merge workflows.",
							},
						],
						details: { ok: false, action: "merge" },
						isError: true,
					};
				}
				const taskId = params.taskId?.trim();
				if (!taskId) {
					return {
						content: [{ type: "text", text: 'worktree merge requires taskId (use action: "list" to see standing dept-* branches; use finish_wf for wf-* pipelines)' }],
						details: { ok: false, action: "merge" },
						isError: true,
					};
				}
				const wfOwned = workflowWorktreeOwnershipBlockReason(runtime.paths, taskId);
				if (wfOwned) {
					return {
						content: [{ type: "text", text: wfOwned }],
						details: { ok: false, action: "merge", taskId },
						isError: true,
					};
				}
				const commit = params.commit?.trim() || undefined;
				const result = await runtime.settleWorktree(taskId, "merge", {
					force: false,
					...(params.strategy ? { strategy: params.strategy } : {}),
					...(params.message?.trim() ? { message: params.message.trim() } : {}),
					...(params.keepWorktree === true ? { keepWorktree: true } : {}),
					...(commit ? { commit } : {}),
				});
				return {
					content: [{ type: "text", text: result.message }],
					details: { ok: result.ok, action: "merge", taskId },
					isError: !result.ok,
				};
			}

			// action === "drop"
			if (params.taskIds !== undefined) {
				const ids = dedupeTaskIds(params.taskIds);
				if (ids.length === 0) {
					return {
						content: [{ type: "text", text: "worktree drop taskIds must contain at least one non-empty taskId." }],
						details: { ok: false, action: "drop" },
						isError: true,
					};
				}
				const results: Array<{ taskId: string; ok: boolean; message: string }> = [];
				for (const id of ids) {
					const wfOwned = workflowWorktreeOwnershipBlockReason(runtime.paths, id);
					if (wfOwned) {
						results.push({ taskId: id, ok: false, message: wfOwned });
						continue;
					}
					const res = await runtime.settleWorktree(id, "drop", { force: params.force === true });
					results.push({ taskId: id, ok: res.ok, message: res.message });
				}
				const succeeded = results.filter((r) => r.ok).length;
				const failed = results.length - succeeded;
				const lines = [
					`Batch worktree drop: ${succeeded}/${results.length} succeeded${failed > 0 ? `, ${failed} failed` : ""}`,
					...results.map((r, idx) => `- [${idx + 1}] ${r.ok ? "OK" : "FAILED"} ${r.taskId} · ${r.message}`),
				];
				return {
					content: [{ type: "text", text: lines.join("\n") }],
					details: { ok: failed === 0, action: "drop", taskIds: ids, succeeded, failed, results },
					isError: failed > 0,
				};
			}

			const taskId = params.taskId?.trim();
			if (!taskId) {
				return {
					content: [{ type: "text", text: 'worktree drop requires taskId or taskIds (use action: "list" to see them first)' }],
					details: { ok: false, action: "drop" },
					isError: true,
				};
			}
			const wfOwned = workflowWorktreeOwnershipBlockReason(runtime.paths, taskId);
			if (wfOwned) {
				return {
					content: [{ type: "text", text: wfOwned }],
					details: { ok: false, action: "drop", taskId },
					isError: true,
				};
			}
			const result = await runtime.settleWorktree(taskId, "drop", { force: params.force === true });
			return {
				content: [{ type: "text", text: result.message }],
				details: { ok: result.ok, action: "drop", taskId },
				isError: !result.ok,
			};
		},
	};
}
