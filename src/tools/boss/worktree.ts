import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { WORKTREE_FILE_CATEGORIES, type WorktreeFileCategory } from "../../rack/rack-protocol.js";
import type { StewardRuntime } from "../../workflow/runtime.js";
import { pendingGitState } from "../../workflow/worktree.js";

const mergeItemSchema = Type.Object({
	taskId: Type.String({ minLength: 1 }),
	message: Type.Optional(Type.String()),
	strategy: Type.Optional(Type.Enum(["squash", "no-ff"])),
	keepWorktree: Type.Optional(Type.Boolean()),
	commit: Type.Optional(Type.String()),
});

const parameters = Type.Object({
	action: Type.Enum(["list", "show", "merge", "drop", "prune"], {
		description: "list=active worktrees, show=diffs, merge=merge into local base branch, drop=discard, prune=clean stale/merged",
	}),
	taskId: Type.Optional(Type.String({ description: "Single target id (show/merge/drop)" })),
	taskIds: Type.Optional(Type.Array(Type.String(), { minItems: 1, description: "Batch target ids (show/merge/drop)" })),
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
	items: Type.Optional(
		Type.Array(mergeItemSchema, {
			minItems: 1,
			description: "merge: batch entries with per-item message/strategy/keepWorktree/commit",
		}),
	),
	finish: Type.Optional(Type.Boolean({ description: "merge: also close each merged task (outcome=done)" })),
	strategy: Type.Optional(
		Type.Enum(["squash", "no-ff"], {
			description: "merge: root defaults to squash, nested dept is no-ff (batch default)",
		}),
	),
	message: Type.Optional(
		Type.String({
			description: "merge: custom root commit message (defaults to task title)",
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
		description: "Manage isolated git worktrees for parallel tasks and department branches (local-only, never git push).",
		promptSnippet: "Inspect, merge, drop, or prune isolated git worktrees (list/show/merge/drop/prune).",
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
