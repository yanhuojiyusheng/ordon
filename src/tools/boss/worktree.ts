import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { WorktreeFileCategory } from "../../rack/rack-protocol.js";
import { activeManagerOfDepartment } from "../../team/department.js";
import { ownWorkflow, readWorkflowLedgerStrict, workflowWorktreeOwnershipBlockReason } from "../../workflow/graph-store.js";
import type { OrdonRuntime } from "../../workflow/runtime.js";
import { inspectWorktreeDeliveryState, isDepartmentWorktree, isSnapshotWorktree } from "../../workflow/worktree.js";
import { dedupeWorktreeIds, worktreeShowFields } from "../org-tool-schemas.js";
import { stringEnum } from "../string-enum.js";

export const bossWorktreeParametersSchema = Type.Object({
	action: stringEnum(["list", "show", "snapshot", "merge", "sync", "drop", "prune"], {
		description:
			"list=active worktrees, show=diffs or integration conflict preview, snapshot=materialize clean combined integration checkout (snap-*) for bg_task verification, merge=merge standing dept-* branch or verified dept snap-* snapshot into base (use finish_wf for wf-*), sync=pull latest base branch commits into idle wf-*/dept-* worktree, drop=discard snapshot/orphan/non-workflow worktree, prune=clean stale/merged/idle snapshots",
	}),
	id: Type.Optional(Type.String({ description: "Single target id: wf-*, dept-*, snap-*, or scratch-* (show/snapshot/merge/sync/drop)" })),
	ids: Type.Optional(Type.Array(Type.String(), { minItems: 1, description: "Batch target ids (show/snapshot/sync/drop only)" })),
	snapshotId: Type.Optional(
		Type.String({
			description:
				"merge: verified department integration snapshot id (snap-*) to land atomically with baseline/tree CAS verification and auto-cleanup",
		}),
	),
	...worktreeShowFields,
	integration: Type.Optional(
		Type.Boolean({
			description:
				"show: zero-side-effect git merge-tree conflict preview against base (whole-branch in ids order, or linear unit replay when paired with strategy='linear'/units on a dept-* id)",
		}),
	),
	strategy: Type.Optional(
		stringEnum(["squash", "no-ff", "linear"], {
			description:
				"merge, snapshot, or show(integration): squash=single commit (root default), no-ff=preserve branch history, linear=replay ready dept units linearly (pair with units to pick a subset)",
		}),
	),
	units: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), {
			minItems: 1,
			description:
				"merge, snapshot, or show(integration) on dept-* (strategy=linear): specific ready unit ids (wf-* or commit SHA) to preview, materialize, or land linearly in exact order",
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
	onConflict: Type.Optional(
		stringEnum(["abort", "keep"], {
			description:
				"sync (single id only): abort=roll back cleanly on conflict (default for wf-* and always used for batch ids), keep=leave conflict markers in worktree for a rework round to resolve (Host completes merge commit on deliver)",
		}),
	),
	abort: Type.Optional(
		Type.Boolean({
			description: "sync (single id only): cleanly abort an in-progress sync merge (MERGE_HEAD) and restore the pre-sync state",
		}),
	),
	overrideManager: Type.Optional(
		Type.Boolean({
			description: "sync: bypass the sitting-manager skip-level guard for a department's worktree (only if manager is unreachable)",
		}),
	),
	force: Type.Optional(Type.Boolean({ description: "drop: force-discard unmerged changes (default false)" })),
	includeSquashed: Type.Optional(
		Type.Boolean({
			description: "prune: include orphan branches verified squash-merged by exact diff match",
		}),
	),
	allTeams: Type.Optional(
		Type.Boolean({
			description: "prune: scan all team branch prefixes (default: current + retired)",
		}),
	),
	dryRun: Type.Optional(Type.Boolean({ description: "prune: preview without deleting" })),
});
const parameters = bossWorktreeParametersSchema;

export function createWorktreeTool(getRuntime: (ctx: ExtensionContext) => OrdonRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "worktree",
		label: "Worktree",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"[model-only] Inspect worktree diffs or merge-conflict previews, create disposable integration snapshots (snap-* for bg_task), sync idle worktrees with base, merge standing dept-* branches or verified dept snapshots, and prune/drop non-workflow worktrees (local-only, never git push; use finish_wf to settle wf-* pipelines).",
		promptSnippet:
			"Inspect diffs / integration preview (list/show), materialize combined verification snapshot (snapshot), sync idle wf-*/dept-* against base (sync), prune stale branches, merge standing dept-* branches or verified dept snap-* snapshots, or drop non-workflow worktrees (use finish_wf to settle wf-*).",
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

			const allowsStrategyOrUnits =
				params.action === "merge" || params.action === "snapshot" || (params.action === "show" && params.integration === true);
			if (!allowsStrategyOrUnits && params.units !== undefined) {
				return {
					content: [
						{
							type: "text",
							text: 'Refused: units is only supported with action: "merge", action: "snapshot", or action: "show" with integration: true.',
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
							text: 'Refused: strategy is only supported with action: "merge", action: "snapshot", or action: "show" with integration: true.',
						},
					],
					details: { ok: false, action: params.action },
					isError: true,
				};
			}
			if (
				params.action !== "sync" &&
				(params.onConflict !== undefined || params.abort !== undefined || params.overrideManager !== undefined)
			) {
				return {
					content: [
						{
							type: "text",
							text: 'Refused: onConflict, abort, and overrideManager are only supported with action: "sync".',
						},
					],
					details: { ok: false, action: params.action },
					isError: true,
				};
			}

			if (params.action !== "merge" && params.snapshotId !== undefined) {
				return {
					content: [{ type: "text", text: 'Refused: snapshotId is only supported with action: "merge".' }],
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
											: r.kind === "snapshot"
												? " [integration snapshot]"
												: r.kind === "scratch"
													? ` [experimental scratch${r.ownerTaskId ? ` for ${r.ownerTaskId}` : ""}]`
													: "";
									const delivery = inspectWorktreeDeliveryState(r);
									return `${r.taskId}${tag}  ${r.branch || "(detached)"}  base ${r.base || "unknown"}  [${delivery.badge}]  ${r.path}`;
								})
								.join("\n");
				return { content: [{ type: "text", text }], details: { ok: true, action: "list", records } };
			}

			if (params.action === "prune") {
				const blocked = runtime.blockedFromEditing();
				if (blocked) {
					return {
						content: [{ type: "text", text: blocked }],
						details: { ok: false, blocked: true, code: "EMPTY_TEAM_BOOTSTRAP", action: "prune" },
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
			const snapshotParam = params.snapshotId?.trim() || undefined;

			if (singleParam !== undefined && batchParam !== undefined) {
				return {
					content: [{ type: "text", text: "Refused: worktree cannot combine id and ids in the same call; pick one." }],
					details: { ok: false, action: params.action },
					isError: true,
				};
			}
			if (snapshotParam !== undefined && (singleParam !== undefined || batchParam !== undefined)) {
				return {
					content: [{ type: "text", text: "Refused: worktree cannot combine snapshotId with id or ids; pass snapshotId alone." }],
					details: { ok: false, action: params.action },
					isError: true,
				};
			}

			if (params.action === "snapshot") {
				const ids =
					batchParam !== undefined
						? dedupeWorktreeIds(batchParam)
						: singleParam?.trim()
							? [singleParam.trim()]
							: [];
				if (ids.length === 0) {
					return {
						content: [
							{
								type: "text",
								text: 'worktree snapshot requires id or ids (use action: "list" to see active worktrees first).',
							},
						],
						details: { ok: false, action: "snapshot" },
						isError: true,
					};
				}
				if (params.units !== undefined && params.strategy && params.strategy !== "linear") {
					return {
						content: [
							{
								type: "text",
								text: 'Refused: worktree snapshot with units requires strategy: "linear" (or omit strategy).',
							},
						],
						details: { ok: false, action: "snapshot" },
						isError: true,
					};
				}
				await runtime.prewarmDepartmentWorktreesAsync?.(ids, { primeDirtyMemo: false });
				const snap = runtime.createIntegrationSnapshot(ids, {
					owner: "boss",
					...(params.strategy ? { strategy: params.strategy } : {}),
					...(params.units !== undefined ? { units: params.units } : {}),
				});
				return {
					content: [{ type: "text", text: snap.message }],
					details: {
						ok: snap.ok,
						action: "snapshot",
						status: snap.preview.verdict,
						verdict: snap.preview.verdict,
						mode: snap.preview.mode,
						ids,
						taskIds: ids,
						baseBranch: snap.preview.baseBranch,
						...(snap.preview.baseHead ? { baseHead: snap.preview.baseHead } : {}),
						...(snap.record
							? {
									snapshotId: snap.record.taskId,
									path: snap.record.path,
									treeSha: snap.record.snapshotMeta?.treeSha,
									resultTree: snap.record.snapshotMeta?.treeSha,
									commits:
										snap.preview.mode === "linear"
											? (snap.record.snapshotMeta?.inputs.length ?? 0)
											: 1,
									inputs: snap.record.snapshotMeta?.inputs,
								}
							: {}),
						...(snap.evictedSnapshotId ? { evictedSnapshotId: snap.evictedSnapshotId } : {}),
						...(!snap.ok && snap.preview.verdict === "conflict"
							? { code: "SNAPSHOT_CONFLICT" as const, related: snap.preview.heldBack }
							: {}),
						conflicts: snap.preview.heldBack,
						cleanOrder: snap.preview.cleanOrder,
						heldBack: snap.preview.heldBack,
					},
					isError: !snap.ok,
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
					await runtime.prewarmDepartmentWorktreesAsync?.(ids, { primeDirtyMemo: false });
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
							...(preview.finalTreeSha ? { resultTree: preview.finalTreeSha } : {}),
							...(preview.provenance ? { provenance: preview.provenance } : {}),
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
					await runtime.prewarmDepartmentWorktreesAsync?.(ids, { primeDirtyMemo: true });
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
				await runtime.prewarmDepartmentWorktreesAsync?.([taskId], { primeDirtyMemo: true });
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
					details: {
						ok: result.ok,
						action: "show",
						id: taskId,
						taskId,
						detail,
						...(result.provenance ? { provenance: result.provenance } : {}),
					},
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
								text: "Refused: worktree merge only accepts a single id or snapshotId (for standing dept-* branches); use finish_wf({ items, merge: true }) to batch-merge workflows.",
							},
						],
						details: { ok: false, action: "merge" },
						isError: true,
					};
				}
				const taskId = snapshotParam ?? singleParam?.trim();
				if (!taskId) {
					return {
						content: [
							{
								type: "text",
								text: 'worktree merge requires id or snapshotId (use action: "list" to see standing dept-* branches or snap-* snapshots; use finish_wf for wf-* pipelines)',
							},
						],
						details: { ok: false, action: "merge" },
						isError: true,
					};
				}
				const existingRecord = runtime.worktreeOf?.(taskId);
				const isSnapshotMerge = Boolean(
					snapshotParam || (existingRecord && isSnapshotWorktree(existingRecord)) || taskId.startsWith("snap-"),
				);
				if (isSnapshotMerge) {
					if (params.strategy !== undefined || params.units !== undefined || params.commit !== undefined) {
						return {
							content: [
								{
									type: "text",
									text: "Refused: merging via a verified snapshot already locks strategy and units; omit strategy, units, and commit (optional keepWorktree/message are supported).",
								},
							],
							details: { ok: false, action: "merge", snapshotId: taskId },
							isError: true,
						};
					}
					const result = await runtime.mergeDepartmentSnapshot(taskId, {
						...(params.keepWorktree === true ? { keepWorktree: true } : {}),
						...(params.message?.trim() ? { message: params.message.trim() } : {}),
					});
					return {
						content: [{ type: "text", text: result.message }],
						details: {
							ok: result.ok,
							action: "merge",
							snapshotId: result.snapshotId,
							...(result.sourceId ? { sourceId: result.sourceId, id: result.sourceId, taskId: result.sourceId } : { id: taskId, taskId }),
							...(result.strategy ? { strategy: result.strategy } : {}),
							...(result.baseHead ? { baseHead: result.baseHead } : {}),
							...(result.resultTree ? { resultTree: result.resultTree } : {}),
							...(result.commits !== undefined ? { commits: result.commits } : {}),
							landedUnits: result.landedUnits,
							heldBackUnits: result.heldBackUnits,
							keepWorktree: result.keepWorktree,
							...(result.snapshotCleaned !== undefined ? { snapshotCleaned: result.snapshotCleaned } : {}),
							...(result.provenance ? { provenance: result.provenance } : {}),
						},
						isError: !result.ok,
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

			if (params.action === "sync") {
				if (params.abort === true && params.onConflict !== undefined) {
					return {
						content: [{ type: "text", text: "Refused: worktree sync cannot combine abort: true with onConflict." }],
						details: { ok: false, action: "sync" },
						isError: true,
					};
				}
				const team = runtime.reload();
				let wfLedger: ReturnType<typeof readWorkflowLedgerStrict>;
				try {
					wfLedger = readWorkflowLedgerStrict(runtime.paths);
				} catch (error) {
					return {
						content: [
							{
								type: "text",
								text: `Refused: cannot verify worktree sync ownership because workflows.json is unreadable (${error instanceof Error ? error.message : String(error)}).`,
							},
						],
						details: { ok: false, action: "sync" },
						isError: true,
					};
				}
				const sittingManagerBlock = (targetId: string): string | undefined => {
					if (params.overrideManager === true) return undefined;
					const wt = runtime.worktreeOf(targetId);
					const wf = ownWorkflow(wfLedger, targetId);
					let deptName: string | undefined;
					if (wt && isDepartmentWorktree(wt) && wt.department) {
						deptName = wt.department;
					} else if (wf && wf.owner !== "boss" && wf.ownerDepartment) {
						deptName = wf.ownerDepartment;
					}
					if (!deptName) return undefined;
					const sitting = activeManagerOfDepartment(team, deptName);
					if (!sitting) return undefined;
					return `Refused: "${targetId}" belongs to department "${deptName}" which has sitting manager ${sitting}. Let ${sitting} run worktree({ action: "sync", id: "${targetId}" }), or pass overrideManager: true only if ${sitting} is unreachable.`;
				};

				if (batchParam !== undefined) {
					if (params.abort === true) {
						return {
							content: [{ type: "text", text: "Refused: worktree sync abort: true only accepts a single id (not batch ids)." }],
							details: { ok: false, action: "sync" },
							isError: true,
						};
					}
					if (params.onConflict === "keep") {
						return {
							content: [
								{
									type: "text",
									text: 'Refused: batch worktree sync (ids) always rolls back conflicts cleanly; pass a single id to use onConflict: "keep".',
								},
							],
							details: { ok: false, action: "sync" },
							isError: true,
						};
					}
					const ids = dedupeWorktreeIds(batchParam);
					if (ids.length === 0) {
						return {
							content: [{ type: "text", text: "worktree sync ids must contain at least one non-empty id." }],
							details: { ok: false, action: "sync" },
							isError: true,
						};
					}
					const results: Array<{
						taskId: string;
						ok: boolean;
						alreadyUpToDate?: boolean;
						conflictAborted?: boolean;
						conflicting?: string[];
						message: string;
					}> = [];
					for (const id of ids) {
						const blockedMgr = sittingManagerBlock(id);
						if (blockedMgr) {
							results.push({ taskId: id, ok: false, message: blockedMgr });
							continue;
						}
						const res = runtime.syncWorktree(id, { onConflict: "abort" });
						results.push({
							taskId: id,
							ok: res.ok,
							...(res.alreadyUpToDate !== undefined ? { alreadyUpToDate: res.alreadyUpToDate } : {}),
							...(res.conflictAborted ? { conflictAborted: true } : {}),
							...(res.conflicting?.length ? { conflicting: res.conflicting } : {}),
							message: res.message,
						});
					}
					const succeeded = results.filter((r) => r.ok).length;
					const failed = results.length - succeeded;
					const lines = [
						`Batch worktree sync: ${succeeded}/${results.length} ok${failed > 0 ? `, ${failed} failed` : ""}`,
						...results.map((r, idx) => {
							const tag = r.ok ? (r.alreadyUpToDate ? "UP-TO-DATE" : "SYNCED") : r.conflictAborted ? "CONFLICT" : "FAILED";
							return `- [${idx + 1}] ${tag} ${r.taskId} · ${r.message}`;
						}),
					];
					return {
						content: [{ type: "text", text: lines.join("\n") }],
						details: { ok: failed === 0, action: "sync", ids, taskIds: ids, succeeded, failed, results },
						isError: failed > 0,
					};
				}

				const taskId = singleParam?.trim();
				if (!taskId) {
					return {
						content: [{ type: "text", text: 'worktree sync requires id or ids (use action: "list" to see them first).' }],
						details: { ok: false, action: "sync" },
						isError: true,
					};
				}
				const blockedMgr = sittingManagerBlock(taskId);
				if (blockedMgr) {
					return {
						content: [{ type: "text", text: blockedMgr }],
						details: { ok: false, code: "SKIP_LEVEL_MANAGER_GUARD", related: [taskId], action: "sync", id: taskId, taskId },
						isError: true,
					};
				}
				const result = runtime.syncWorktree(taskId, {
					...(params.onConflict ? { onConflict: params.onConflict } : {}),
					...(params.abort === true ? { abort: true } : {}),
				});
				return {
					content: [{ type: "text", text: result.message }],
					details: {
						ok: result.ok,
						action: "sync",
						id: taskId,
						taskId,
						...(result.alreadyUpToDate !== undefined ? { alreadyUpToDate: result.alreadyUpToDate } : {}),
						...(result.aborted ? { aborted: true } : {}),
						...(result.conflictAborted ? { conflictAborted: true } : {}),
						...(result.conflictKept ? { conflictKept: true } : {}),
						...(result.conflicting?.length ? { conflicting: result.conflicting } : {}),
						...(result.fromBranch ? { fromBranch: result.fromBranch } : {}),
						...(result.commit ? { commit: result.commit } : {}),
					},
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
