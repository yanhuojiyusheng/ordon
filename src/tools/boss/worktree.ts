import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { WORKTREE_FILE_CATEGORIES, type WorktreeFileCategory } from "../../rack/rack-protocol.js";
import type { StewardRuntime } from "../../workflow/runtime.js";
import { pendingGitState } from "../../workflow/worktree.js";

const mergeItemSchema = Type.Object({
	taskId: Type.String({ minLength: 1, description: "Target task id to merge" }),
	message: Type.Optional(
		Type.String({
			description: 'Optional custom merge commit message for this item on the root main branch (e.g. "fix(lock): ..."; defaults to the task title)',
		}),
	),
	strategy: Type.Optional(
		Type.Enum(["squash", "no-ff"], {
			description: "Optional merge strategy override for this item (root defaults to squash; nested department targets are fixed to no-ff)",
		}),
	),
	keepWorktree: Type.Optional(
		Type.Boolean({
			description: "Optional (department main-branch worktrees only): incremental merge keeping the department worktree open (mutually exclusive with finish: true)",
		}),
	),
	commit: Type.Optional(
		Type.String({
			description: "Optional (department main-branch worktrees only, implies keepWorktree: true): promote a specific ancestor commit SHA (mutually exclusive with finish: true)",
		}),
	),
});

const parameters = Type.Object({
	action: Type.Union([
		Type.Literal("list"),
		Type.Literal("show"),
		Type.Literal("merge"),
		Type.Literal("drop"),
		Type.Literal("prune"),
	], {
		description: "list shows the list; show shows diffs (supports batch taskIds + detail=\"summary\"|\"full\"); merge merges back into the local base branch (supports batch items/taskIds + finish=true, never pushes); drop discards changes and cleans up (supports batch taskIds); prune safely cleans up invalid/empty/merged worktrees and merged orphan branches",
	}),
	taskId: Type.Optional(Type.String({ description: "Target task id for single show / merge / drop (mutually exclusive with taskIds and items)" })),
	taskIds: Type.Optional(
		Type.Array(Type.String(), {
			minItems: 1,
			description: "Optional batch target task ids for show / merge / drop (mutually exclusive with taskId and items; show defaults to detail=\"summary\" in batch mode)",
		}),
	),
	detail: Type.Optional(
		Type.Enum(["summary", "full"], {
			description: "Optional, show only: \"summary\" returns category-grouped file counts (SOURCE/TESTS/CONFIG/DOCS/OTHER) without patch lines (default for batch taskIds); \"full\" adds priority-ordered paginated diff lines (default for single taskId)",
		}),
	),
	files: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), {
			minItems: 1,
			description: "Optional, show only (single taskId): repo-relative file paths (or directory prefixes) to drill down into directly",
		}),
	),
	include: Type.Optional(
		Type.Array(Type.Enum([...WORKTREE_FILE_CATEGORIES]), {
			minItems: 1,
			description: "Optional, show only: filter by file categories (\"source\" | \"tests\" | \"config\" | \"docs\" | \"other\"); default shows all in priority order source -> tests -> config -> docs -> other",
		}),
	),
	offset: Type.Optional(
		Type.Integer({
			minimum: 0,
			description: "Optional, show only (single taskId, detail=\"full\"): 0-indexed diff line offset for pagination (default 0)",
		}),
	),
	limit: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: 500,
			description: "Optional, show only (single taskId, detail=\"full\"): max diff lines per page (default 200, max 500)",
		}),
	),
	items: Type.Optional(
		Type.Array(mergeItemSchema, {
			minItems: 1,
			description: "Optional, merge only: batch merge entries with per-item commit message / strategy / keepWorktree / commit (mutually exclusive with taskId and taskIds). Merged serially; on a real Git conflict the failed task and conflict scene stay intact and remaining items targeting the conflicted directory are skipped cleanly.",
		}),
	),
	finish: Type.Optional(
		Type.Boolean({
			description: "Optional, merge only: when true, atomically close each merged task (outcome=\"done\") right after its worktree merges cleanly; if a merge fails, that task stays open (cannot be combined with keepWorktree or commit)",
		}),
	),
	strategy: Type.Optional(
		Type.Enum(["squash", "no-ff"], {
			description: "Optional, merge only: merging into the root main branch defaults to squash (compressed into 1 clean single-parent linear commit); merging into a nested department main branch is fixed to no-ff to preserve the baseline. Pass no-ff explicitly to keep topology on the root branch; passing squash for a nested target is rejected before any Git change. In batch mode serves as default for items that omit strategy.",
		}),
	),
	message: Type.Optional(
		Type.String({
			description: "Optional, merge only: custom merge commit message for the root main branch (e.g. \"fix(lock): ...\"; defaults to the task title when omitted; for per-item messages in a batch, use items[].message)",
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

interface BossMergeEntry {
	taskId: string;
	message?: string;
	strategy?: "squash" | "no-ff";
	keepWorktree?: boolean;
	commit?: string;
}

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

function resolveMergeTargetDir(runtime: StewardRuntime, taskId: string): string {
	const rec = typeof runtime.worktreeOf === "function" ? runtime.worktreeOf(taskId) : undefined;
	return rec?.parentPath?.trim() || runtime.cwd || "";
}

async function runSingleBossMerge(
	runtime: StewardRuntime,
	entry: BossMergeEntry,
	finish: boolean,
): Promise<{ ok: boolean; message: string; finished: boolean; targetDir: string; leftConflict: boolean }> {
	const taskId = entry.taskId.trim();
	const targetDir = resolveMergeTargetDir(runtime, taskId);
	if (!taskId) {
		return { ok: false, message: "worktree merge item requires a non-empty taskId", finished: false, targetDir, leftConflict: false };
	}
	const keepWorktree = entry.keepWorktree === true;
	const commit = entry.commit?.trim() || undefined;
	if (finish && (keepWorktree || commit)) {
		return {
			ok: false,
			message: "Refused: worktree merge cannot combine finish=true with keepWorktree or commit (incremental merge keeps the department worktree open).",
			finished: false,
			targetDir,
			leftConflict: false,
		};
	}
	if (finish) {
		const rec = typeof runtime.worktreeOf === "function" ? runtime.worktreeOf(taskId) : undefined;
		if (!rec) {
			return {
				ok: false,
				message: `task ${taskId} has no isolated checkout`,
				finished: false,
				targetDir,
				leftConflict: false,
			};
		}
		const fin = await runtime.finishTask("boss", taskId, {
			outcome: "done",
			merge: true,
			...(entry.strategy ? { strategy: entry.strategy } : {}),
			...(entry.message?.trim() ? { message: entry.message.trim() } : {}),
		});
		const leftConflict = !fin.ok && Boolean(targetDir && pendingGitState(targetDir));
		return { ok: fin.ok, message: fin.message, finished: fin.ok, targetDir, leftConflict };
	}
	const result = await runtime.settleWorktree(taskId, "merge", {
		force: false,
		...(entry.strategy ? { strategy: entry.strategy } : {}),
		...(entry.message?.trim() ? { message: entry.message.trim() } : {}),
		...(keepWorktree ? { keepWorktree: true } : {}),
		...(commit ? { commit } : {}),
	});
	const leftConflict = !result.ok && Boolean(targetDir && pendingGitState(targetDir));
	return { ok: result.ok, message: result.message, finished: false, targetDir, leftConflict };
}

export function createWorktreeTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "worktree",
		label: "Worktree",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"Controlled management of isolated git worktrees for parallel-write tasks and top-level department main branches: list shows the list, show provides layered review views grouped by SOURCE/TESTS/CONFIG/DOCS/OTHER (supports batch taskIds, detail=\"summary\"|\"full\", files, include, offset, limit), merge merges back into the local base branch and cleans up (supports batch items/taskIds with per-item message and finish=true to merge + close atomically; root defaults to squash, nested departments to no-ff, never git push), drop discards changes (supports batch taskIds), prune safely cleans invalid worktrees and merged orphan branches.",
		promptSnippet: "View layered diffs (detail/files/include/offset/limit + batch taskIds), merge (batch items/taskIds + finish=true, root squash / dept no-ff), drop, or prune isolated git worktrees.",
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			if (params.finish === true && params.action !== "merge") {
				return {
					content: [{ type: "text", text: 'Refused: finish=true is only supported with action: "merge".' }],
					details: { ok: false, action: params.action },
					isError: true,
				};
			}
			if (params.items !== undefined && params.action !== "merge") {
				return {
					content: [{ type: "text", text: 'Refused: items is only supported with action: "merge".' }],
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

			const selectorCount =
				(params.taskId !== undefined ? 1 : 0) +
				(params.taskIds !== undefined ? 1 : 0) +
				(params.items !== undefined ? 1 : 0);
			if (selectorCount > 1) {
				return {
					content: [{ type: "text", text: "Refused: worktree cannot combine taskId, taskIds, and items in the same call; pick one." }],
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
				const finish = params.finish === true;
				if (params.items !== undefined || params.taskIds !== undefined) {
					let entries: BossMergeEntry[];
					if (params.items !== undefined) {
						if (params.items.length === 0) {
							return {
								content: [{ type: "text", text: "worktree merge items must be a non-empty array." }],
								details: { ok: false, action: "merge" },
								isError: true,
							};
						}
						const seen = new Set<string>();
						entries = [];
						for (const item of params.items) {
							const cleanId = String(item.taskId ?? "").trim();
							if (!cleanId) {
								return {
									content: [{ type: "text", text: "Every worktree merge item requires a non-empty taskId." }],
									details: { ok: false, action: "merge" },
									isError: true,
								};
							}
							if (seen.has(cleanId)) {
								return {
									content: [{ type: "text", text: `Refused: duplicate taskId "${cleanId}" in worktree merge items.` }],
									details: { ok: false, action: "merge" },
									isError: true,
								};
							}
							seen.add(cleanId);
							entries.push({
								taskId: cleanId,
								...(item.message !== undefined ? { message: item.message } : {}),
								...(item.strategy ?? params.strategy ? { strategy: item.strategy ?? params.strategy } : {}),
								...(item.keepWorktree ?? params.keepWorktree ? { keepWorktree: true } : {}),
								...(item.commit ?? params.commit ? { commit: item.commit ?? params.commit } : {}),
							});
						}
					} else {
						const ids = dedupeTaskIds(params.taskIds ?? []);
						if (ids.length === 0) {
							return {
								content: [{ type: "text", text: "worktree merge taskIds must contain at least one non-empty taskId." }],
								details: { ok: false, action: "merge" },
								isError: true,
							};
						}
						entries = ids.map((id) => ({
							taskId: id,
							...(params.message !== undefined ? { message: params.message } : {}),
							...(params.strategy ? { strategy: params.strategy } : {}),
							...(params.keepWorktree ? { keepWorktree: true } : {}),
							...(params.commit ? { commit: params.commit } : {}),
						}));
					}

					const conflictedDirs = new Map<string, string>();
					const results: Array<{ taskId: string; ok: boolean; skipped?: boolean; finished?: boolean; message: string }> = [];
					for (const entry of entries) {
						const targetDir = resolveMergeTargetDir(runtime, entry.taskId);
						const blockerTaskId = targetDir ? conflictedDirs.get(targetDir) : undefined;
						if (blockerTaskId) {
							const label = targetDir === runtime.cwd ? "the root repository" : targetDir;
							results.push({
								taskId: entry.taskId,
								ok: false,
								skipped: true,
								message: `skipped: stopped after ${blockerTaskId} left a merge conflict in ${label}; resolve or abort that conflict first, then merge remaining item(s).`,
							});
							continue;
						}
						const res = await runSingleBossMerge(runtime, entry, finish);
						if (!res.ok && res.leftConflict && res.targetDir) {
							conflictedDirs.set(res.targetDir, entry.taskId);
						}
						results.push({
							taskId: entry.taskId,
							ok: res.ok,
							...(res.finished ? { finished: true } : {}),
							message: res.message,
						});
					}
					const succeeded = results.filter((r) => r.ok).length;
					const skipped = results.filter((r) => r.skipped).length;
					const failed = results.length - succeeded - skipped;
					const lines = [
						`Batch worktree merge${finish ? " + finish" : ""}: ${succeeded}/${results.length} succeeded${failed > 0 ? `, ${failed} failed` : ""}${skipped > 0 ? `, ${skipped} skipped` : ""}`,
						...results.map((r, idx) => {
							const tag = r.ok ? "OK" : r.skipped ? "SKIPPED" : "FAILED";
							return `- [${idx + 1}] ${tag} ${r.taskId} · ${r.message}`;
						}),
					];
					return {
						content: [{ type: "text", text: lines.join("\n") }],
						details: {
							ok: failed === 0 && skipped === 0,
							action: "merge",
							finish,
							total: results.length,
							succeeded,
							failed,
							skipped,
							results,
						},
						isError: failed > 0 || skipped > 0,
					};
				}

				const taskId = params.taskId?.trim();
				if (!taskId) {
					return {
						content: [{ type: "text", text: 'worktree merge requires taskId, taskIds, or items (use action: "list" to see them first)' }],
						details: { ok: false, action: "merge" },
						isError: true,
					};
				}
				const res = await runSingleBossMerge(
					runtime,
					{
						taskId,
						...(params.strategy ? { strategy: params.strategy } : {}),
						...(params.message !== undefined ? { message: params.message } : {}),
						...(params.keepWorktree ? { keepWorktree: true } : {}),
						...(params.commit ? { commit: params.commit } : {}),
					},
					finish,
				);
				return {
					content: [{ type: "text", text: res.message }],
					details: { ok: res.ok, action: "merge", taskId, ...(finish ? { finish: true, finished: res.finished } : {}) },
					isError: !res.ok,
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
			const result = await runtime.settleWorktree(taskId, "drop", { force: params.force === true });
			return {
				content: [{ type: "text", text: result.message }],
				details: { ok: result.ok, action: "drop", taskId },
				isError: !result.ok,
			};
		},
	};
}
