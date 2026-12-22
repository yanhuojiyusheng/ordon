import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { WorktreeFileCategory } from "../../rack/rack-protocol.js";
import { workflowWorktreeOwnershipBlockReason } from "../../workflow/graph-store.js";
import type { StewardRuntime } from "../../workflow/runtime.js";
import { dedupeWorktreeIds, worktreeShowFields } from "../org-tool-schemas.js";

const parameters = Type.Object({
	action: Type.Enum(["list", "show", "merge", "drop", "prune"], {
		description:
			"list=active worktrees, show=diffs or integration conflict preview, merge=merge standing dept-* branch into base (use finish_wf for wf-*), drop=discard orphan/non-workflow worktree, prune=clean stale/merged",
	}),
	id: Type.Optional(Type.String({ description: "Single target id: wf-*, dept-*, or scratch-* (show/merge/drop)" })),
	ids: Type.Optional(Type.Array(Type.String(), { minItems: 1, description: "Batch target ids (show/drop only)" })),
	...worktreeShowFields,
	integration: Type.Optional(
		Type.Boolean({
			description:
				"show: zero-side-effect git merge-tree conflict preview against base (whole-branch in ids order, or linear unit replay when paired with strategy='linear'/units on a dept-* id)",
		}),
	),
	strategy: Type.Optional(
		Type.Enum(["squash", "no-ff", "linear"], {
			description:
				"merge or show(integration): squash=single commit (root default), no-ff=preserve branch history, linear=replay ready dept units linearly (pair with units to pick a subset)",
		}),
	),
	units: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), {
			minItems: 1,
			description:
				"merge or show(integration) on dept-* (strategy=linear): specific ready unit ids (wf-* or commit SHA) to preview or land linearly in exact order",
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

export function createWorktreeTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "worktree",
		label: "Worktree",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"Inspect worktrees/diffs or preview batch merge conflicts (list/show, show + integration=true), prune stale/merged branches, merge standing dept-* branches, or drop non-workflow/orphan worktrees (local-only, never git push). For wf-* pipelines use finish_wf.",
		promptSnippet:
			"Inspect diffs / integration conflict preview (list/show), prune stale branches, merge standing dept-* branches, or drop non-workflow worktrees (use finish_wf for wf-*).",
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			const rawParams = params as Record<string, unknown>;
			if (rawParams.finish !== undefined || rawParams.items !== undefined) {
				return {
					content: [
						{
							type: "text",
							text: 'Refused: worktree no longer accepts "finish" or "items"; use finish_wf({ wfId / items, merge: true }) to merge and settle workflows.',
						},
					],
					details: { ok: false, action: params.action },
					isError: true,
				};
			}
			if (
				params.action !== "show" &&
				(params.files !== undefined ||
					params.include !== undefined ||
					params.offset !== undefined ||
					params.limit !== undefined ||
					params.integration !== undefined)
			) {
				return {
					content: [{ type: "text", text: 'Refused: files, include, offset, limit, and integration are only supported with action: "show".' }],
					details: { ok: false, action: params.action },
					isError: true,
				};
			}

			const allowsStrategyOrUnits = params.action === "merge" || (params.action === "show" && params.integration === true);
			if (!allowsStrategyOrUnits && params.units !== undefined) {
				return {
					content: [
						{
							type: "text",
							text: 'Refused: units is only supported with action: "merge" or action: "show" with integration: true.',
						},
					],
					details: { ok: false, action: params.action },
					isError: true,
				};
			}
			if (!allowsStrategyOrUnits && params.strategy !== undefined) {
				return {
					content: [
						{
							type: "text",
							text: 'Refused: strategy is only supported with action: "merge" or action: "show" with integration: true.',
						},
					],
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

			const legacySingle = typeof rawParams.taskId === "string" ? rawParams.taskId : undefined;
			const legacyBatch = Array.isArray(rawParams.taskIds) ? (rawParams.taskIds as string[]) : undefined;
			const singleParam = params.id !== undefined ? params.id : legacySingle;
			const batchParam = params.ids !== undefined ? params.ids : legacyBatch;

			if (singleParam !== undefined && batchParam !== undefined) {
				return {
					content: [{ type: "text", text: "Refused: worktree cannot combine id and ids in the same call; pick one." }],
					details: { ok: false, action: params.action },
					isError: true,
				};
			}

			if (params.action === "show") {
				if (params.integration === true) {
					if (
						params.detail !== undefined ||
						params.files !== undefined ||
						params.include !== undefined ||
						params.offset !== undefined ||
						params.limit !== undefined
					) {
						return {
							content: [
								{
									type: "text",
									text: "Refused: worktree show integration preview cannot be combined with detail, files, include, offset, or limit.",
								},
							],
							details: { ok: false, action: "show", integration: true },
							isError: true,
						};
					}
					const ids =
						batchParam !== undefined
							? dedupeWorktreeIds(batchParam)
							: singleParam?.trim()
								? [singleParam.trim()]
								: [];
					if (ids.length === 0) {
						return {
							content: [{ type: "text", text: 'worktree show with integration: true requires id or ids (use action: "list" to see them first).' }],
							details: { ok: false, action: "show", integration: true },
							isError: true,
						};
					}
					if (params.units !== undefined && params.strategy && params.strategy !== "linear") {
						return {
							content: [
								{
									type: "text",
									text: 'Refused: worktree show integration preview with units requires strategy: "linear" (or omit strategy).',
								},
							],
							details: { ok: false, action: "show", integration: true },
							isError: true,
						};
					}
					const preview = runtime.previewWorktreeIntegration(ids, {
						...(params.strategy ? { strategy: params.strategy } : {}),
						...(params.units !== undefined ? { units: params.units } : {}),
					});
					return {
						content: [{ type: "text", text: preview.text }],
						details: {
							ok: preview.ok,
							verdict: preview.verdict,
							mode: preview.mode,
							action: "show",
							integration: true,
							ids,
							taskIds: ids,
							baseBranch: preview.baseBranch,
							...(preview.baseHead ? { baseHead: preview.baseHead } : {}),
							sequence: preview.sequence,
							cleanOrder: preview.cleanOrder,
							heldBack: preview.heldBack,
							individual: preview.individual,
							combined: preview.combined,
						},
						isError: !preview.ok,
					};
				}
				const include = params.include as WorktreeFileCategory[] | undefined;
				if (batchParam !== undefined) {
					if (params.files !== undefined || params.offset !== undefined || params.limit !== undefined) {
						return {
							content: [{ type: "text", text: "Refused: files, offset, and limit are only supported with single id (not batch ids); batch show supports detail and include." }],
							details: { ok: false, action: "show" },
							isError: true,
						};
					}
					const ids = dedupeWorktreeIds(batchParam);
					if (ids.length === 0) {
						return {
							content: [{ type: "text", text: "worktree show ids must contain at least one non-empty id." }],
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
						details: { ok: failed === 0, action: "show", detail, ids, taskIds: ids, succeeded, failed, results },
						isError: failed > 0,
					};
				}

				const taskId = singleParam?.trim();
				if (!taskId) {
					return {
						content: [{ type: "text", text: 'worktree show requires id or ids (use action: "list" to see them first)' }],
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
					details: { ok: result.ok, action: "show", id: taskId, taskId, detail },
					isError: !result.ok,
				};
			}

			const blocked = runtime.blockedFromEditing();
			if (blocked) {
				return {
					content: [{ type: "text", text: blocked }],
					details: { ok: false, blocked: true, action: params.action, ...(singleParam ? { id: singleParam.trim(), taskId: singleParam.trim() } : {}) },
					isError: true,
				};
			}

			if (params.action === "merge") {
				if (batchParam !== undefined) {
					return {
						content: [
							{
								type: "text",
								text: "Refused: worktree merge only accepts a single id (for standing dept-* branches); use finish_wf({ items, merge: true }) to batch-merge workflows.",
							},
						],
						details: { ok: false, action: "merge" },
						isError: true,
					};
				}
				const taskId = singleParam?.trim();
				if (!taskId) {
					return {
						content: [{ type: "text", text: 'worktree merge requires id (use action: "list" to see standing dept-* branches; use finish_wf for wf-* pipelines)' }],
						details: { ok: false, action: "merge" },
						isError: true,
					};
				}
				const wfOwned = workflowWorktreeOwnershipBlockReason(runtime.paths, taskId);
				if (wfOwned) {
					return {
						content: [{ type: "text", text: wfOwned }],
						details: { ok: false, action: "merge", id: taskId, taskId },
						isError: true,
					};
				}
				const commit = params.commit?.trim() || undefined;
				const wantsLinear = params.strategy === "linear" || params.units !== undefined;
				if (wantsLinear) {
					if (params.strategy === "squash" || params.strategy === "no-ff") {
						return {
							content: [
								{
									type: "text",
									text: 'Refused: worktree merge units requires strategy: "linear" (or omit strategy); cannot combine units with squash or no-ff.',
								},
							],
							details: { ok: false, action: "merge", id: taskId, taskId },
							isError: true,
						};
					}
					if (commit) {
						return {
							content: [
								{
									type: "text",
									text: 'Refused: worktree merge cannot combine strategy="linear"/units with commit; use units to pick specific outputs or commit for prefix promotion.',
								},
							],
							details: { ok: false, action: "merge", id: taskId, taskId },
							isError: true,
						};
					}
					const result = await runtime.linearMergeDepartmentWorktree(taskId, {
						...(params.units !== undefined ? { units: params.units } : {}),
						...(params.keepWorktree === true ? { keepWorktree: true } : {}),
					});
					return {
						content: [{ type: "text", text: result.message }],
						details: {
							ok: result.ok,
							action: "merge",
							strategy: "linear",
							id: taskId,
							taskId,
							landedUnits: result.landedUnits,
							heldBackUnits: result.heldBackUnits,
							keepWorktree: result.keepWorktree,
						},
						isError: !result.ok,
					};
				}
				const mergeStrategy =
					params.strategy === "squash" || params.strategy === "no-ff" ? params.strategy : undefined;
				const result = await runtime.settleWorktree(taskId, "merge", {
					force: false,
					...(mergeStrategy ? { strategy: mergeStrategy } : {}),
					...(params.message?.trim() ? { message: params.message.trim() } : {}),
					...(params.keepWorktree === true ? { keepWorktree: true } : {}),
					...(commit ? { commit } : {}),
				});
				return {
					content: [{ type: "text", text: result.message }],
					details: { ok: result.ok, action: "merge", id: taskId, taskId },
					isError: !result.ok,
				};
			}

			// action === "drop"
			if (batchParam !== undefined) {
				const ids = dedupeWorktreeIds(batchParam);
				if (ids.length === 0) {
					return {
						content: [{ type: "text", text: "worktree drop ids must contain at least one non-empty id." }],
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
					details: { ok: failed === 0, action: "drop", ids, taskIds: ids, succeeded, failed, results },
					isError: failed > 0,
				};
			}

			const taskId = singleParam?.trim();
			if (!taskId) {
				return {
					content: [{ type: "text", text: 'worktree drop requires id or ids (use action: "list" to see them first)' }],
					details: { ok: false, action: "drop" },
					isError: true,
				};
			}
			const wfOwned = workflowWorktreeOwnershipBlockReason(runtime.paths, taskId);
			if (wfOwned) {
				return {
					content: [{ type: "text", text: wfOwned }],
					details: { ok: false, action: "drop", id: taskId, taskId },
					isError: true,
				};
			}
			const result = await runtime.settleWorktree(taskId, "drop", { force: params.force === true });
			return {
				content: [{ type: "text", text: result.message }],
				details: { ok: result.ok, action: "drop", id: taskId, taskId },
				isError: !result.ok,
			};
		},
	};
}
