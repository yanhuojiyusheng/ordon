import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { WorktreeFileCategory } from "../../rack/rack-protocol.ts";
import { dedupeWorktreeIds, worktreeShowFields } from "../org-tool-schemas.ts";
import { stringEnum } from "../string-enum.ts";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const managerParameters = Type.Object({
	action: stringEnum(["list", "show", "snapshot", "init", "commit", "merge", "sync", "drop", "prune"], {
		description:
			"list=dept worktrees, show=diffs or integration conflict preview, snapshot=materialize clean combined checkout (snap-*) for bg_task verification, init=create dept worktree, commit=create a host-proxied git commit on your own dept-* or bound wf-* worktree (sandboxes mount shared .git read-only), merge=merge sub-dept branch or verified sub-dept snap-* snapshot into dept branch (use finish_wf for wf-*), sync=pull latest baseline into own dept-* (omit id) or idle dept wf-* worktree(s), drop=remove snapshot/scratch/orphan, prune=clean stale/idle snapshots",
	}),
	id: Type.Optional(Type.String({ description: "Single target id: wf-*, dept-*, snap-*, or scratch-* (show/snapshot/commit/merge/sync/drop; sync/commit omit id for own bound worktree or dept-*)" })),
	ids: Type.Optional(Type.Array(Type.String(), { minItems: 1, description: "Batch target ids (show/snapshot/sync/drop only)" })),
	message: Type.Optional(
		Type.String({
			minLength: 1,
			description: 'commit: git commit message (required for action: "commit"; redacted automatically)',
		}),
	),
	snapshotId: Type.Optional(
		Type.String({
			description:
				"merge: verified sub-department integration snapshot id (snap-*) to land atomically with baseline/tree CAS verification and auto-cleanup",
		}),
	),
	...worktreeShowFields,
	integration: Type.Optional(
		Type.Boolean({
			description:
				"show: zero-side-effect git merge-tree conflict preview against dept branch (whole-branch in ids order, or linear unit replay when paired with strategy='linear'/units on a sub-dept id)",
		}),
	),
	strategy: Type.Optional(
		stringEnum(["no-ff", "linear"], {
			description: "merge, snapshot, or show(integration) (sub-dept): no-ff (default) or linear (replay sub-dept delivery units linearly)",
		}),
	),
	units: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), {
			minItems: 1,
			description:
				"merge, snapshot, or show(integration) on sub-dept (strategy=linear): specific ready unit ids (wf-* or commit SHA) to preview, materialize, or land linearly in order",
		}),
	),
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
	onConflict: Type.Optional(
		stringEnum(["abort", "keep"], {
			description:
				"sync (single target only): abort=roll back cleanly on conflict (default for wf-* and always used for batch ids), keep=leave conflict markers in worktree for resolution (default for dept-*)",
		}),
	),
	abort: Type.Optional(
		Type.Boolean({
			description: "sync (single target only): cleanly abort an in-progress sync merge (MERGE_HEAD) and restore the pre-sync state",
		}),
	),
});

const workerParameters = Type.Object({
	action: stringEnum(["list", "show", "create", "commit", "drop"], {
		description:
			"list=your worktrees, show=diffs, create=scratch worktree in own folder (max 2/task), commit=create a host-proxied git commit on your own active task or scratch worktree (sandboxes mount shared .git read-only; omit files to commit all project changes or pass files for atomic per-unit commits), drop=delete own scratch worktree",
	}),
	id: Type.Optional(
		Type.String({
			description: "Target worktree id: wf-* or scratch-* (show/commit/drop; create and commit auto-bind single active write task)",
		}),
	),
	ids: Type.Optional(Type.Array(Type.String(), { minItems: 1, description: "Batch target ids (show/drop)" })),
	message: Type.Optional(
		Type.String({
			minLength: 1,
			description: 'commit: git commit message (required for action: "commit"; redacted automatically)',
		}),
	),
	...worktreeShowFields,
	tag: Type.Optional(Type.String({ description: "create: short lowercase label (default exp1/exp2)" })),
	from: Type.Optional(Type.String({ description: "create: starting git ref or SHA (default current HEAD)" })),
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
				"[model-only] Manage this department's branch and subordinate worktrees: initialize/commit/sync dept-*, merge sub-department branches or verified snapshots, inspect diffs, create verification snapshots (snap-*), and drop/prune snapshots or stale worktrees (use finish_wf to settle wf-* pipelines).",
			promptSnippet:
				"Manage department branch (init/commit/sync/sub-dept merge), inspect diffs / build verification snapshot (list/show/snapshot), or clean snapshots/stale worktrees (use finish_wf for wf-*).",
			parameters: managerParameters,
			async execute(_id, params) {
				const action = params.action;
				const rawParams = params as Record<string, unknown>;
				if (rawParams.finish !== undefined || rawParams.items !== undefined) {
					return refused(
						'worktree no longer accepts "finish" or "items"; use finish_wf({ wfId / items, merge: true }) to merge and settle workflows.',
					);
				}
				if (action !== "commit" && params.message !== undefined) {
					return refused('worktree message is only supported with action: "commit".');
				}
				if (
					action !== "show" &&
					action !== "commit" &&
					params.files !== undefined
				) {
					return refused('worktree files is only supported with action: "show" or action: "commit".');
				}
				if (
					action !== "show" &&
					(params.include !== undefined ||
						params.offset !== undefined ||
						params.limit !== undefined ||
						params.integration !== undefined)
				) {
					return refused('worktree include, offset, limit, and integration are only supported with action: "show".');
				}
				const allowsStrategyOrUnits =
					action === "merge" || action === "snapshot" || (action === "show" && params.integration === true);
				if (!allowsStrategyOrUnits && (params.units !== undefined || params.strategy !== undefined)) {
					return refused(
						'worktree strategy and units are only supported with action: "merge", action: "snapshot", or action: "show" with integration: true.',
					);
				}
				if (allowsStrategyOrUnits && params.units !== undefined && params.strategy === "no-ff") {
					return refused('worktree units requires strategy: "linear" (or omit strategy); cannot combine units with no-ff.');
				}
				if (action === "merge" && (params.strategy === "linear" || params.units !== undefined) && params.commit?.trim()) {
					return refused('worktree merge cannot combine strategy="linear"/units with commit.');
				}
				if (action !== "sync" && (params.onConflict !== undefined || params.abort !== undefined)) {
					return refused('worktree onConflict and abort are only supported with action: "sync".');
				}
				if (action === "sync" && params.abort === true && params.onConflict !== undefined) {
					return refused("worktree sync cannot combine abort: true with onConflict.");
				}
				if (action !== "merge" && params.snapshotId !== undefined) {
					return refused('worktree snapshotId is only supported with action: "merge".');
				}
				const legacySingle = typeof rawParams.taskId === "string" ? rawParams.taskId : undefined;
				const legacyBatch = Array.isArray(rawParams.taskIds) ? (rawParams.taskIds as string[]) : undefined;
				const singleParam = params.id !== undefined ? params.id : legacySingle;
				const batchParam = params.ids !== undefined ? params.ids : legacyBatch;
				const snapshotParam = params.snapshotId?.trim() || undefined;
				if (singleParam !== undefined && batchParam !== undefined) {
					return refused("worktree cannot combine id and ids in the same call; pick one.");
				}
				if (snapshotParam !== undefined && (singleParam !== undefined || batchParam !== undefined)) {
					return refused("worktree cannot combine snapshotId with id or ids; pass snapshotId alone.");
				}
				if (action === "commit") {
					if (batchParam !== undefined) {
						return refused('worktree commit only accepts a single id (not batch ids).');
					}
					if (!params.message?.trim()) {
						return refused('worktree commit requires a non-empty message (e.g. worktree({ action: "commit", message: "fix(...): ..." })).');
					}
				}
				if (action === "merge" && batchParam !== undefined) {
					return refused(
						"worktree merge only accepts a single id or snapshotId (for sub-department branches); use finish_wf({ items, merge: true }) to batch-merge workflows.",
					);
				}
				if (action === "sync" && batchParam !== undefined && params.abort === true) {
					return refused("worktree sync abort: true only accepts a single id (not batch ids).");
				}
				if (action === "sync" && batchParam !== undefined && params.onConflict === "keep") {
					return refused('batch worktree sync (ids) always rolls back conflicts cleanly; pass a single id to use onConflict: "keep".');
				}
				const taskId = snapshotParam ?? singleParam?.trim();
				const taskIds = batchParam !== undefined ? dedupeWorktreeIds(batchParam) : undefined;
				if (taskIds !== undefined && taskIds.length === 0) {
					return refused(`worktree ${action} ids must contain at least one non-empty id.`);
				}
				if (action === "merge" && !taskId) {
					return refused('worktree merge requires id or snapshotId (for sub-department branches; use finish_wf for wf-* pipelines)');
				}
				if (
					action === "merge" &&
					(snapshotParam || taskId?.startsWith("snap-")) &&
					(params.strategy !== undefined || params.units !== undefined || params.commit !== undefined)
				) {
					return refused(
						"merging via a verified snapshot already locks strategy and units; omit strategy, units, and commit (optional keepWorktree is supported).",
					);
				}
				if ((action === "show" || action === "snapshot" || action === "drop") && !taskId && !taskIds) {
					return refused(`worktree ${action} requires id or ids (use action: "list" to see the list of this department first)`);
				}
				if (
					action === "show" &&
					params.integration === true &&
					(params.detail !== undefined ||
						params.files !== undefined ||
						params.include !== undefined ||
						params.offset !== undefined ||
						params.limit !== undefined)
				) {
					return refused(
						"worktree show integration preview cannot be combined with detail, files, include, offset, or limit.",
					);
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
						...(snapshotParam ? { snapshotId: snapshotParam } : {}),
						...(action === "show" && params.integration === true ? { integration: true } : {}),
						...(action === "show" && params.detail ? { detail: params.detail } : {}),
						...((action === "show" || action === "commit") && params.files !== undefined ? { files: params.files } : {}),
						...(action === "commit" && params.message?.trim() ? { message: params.message.trim() } : {}),
						...(action === "show" && showInclude !== undefined ? { include: showInclude } : {}),
						...(action === "show" && params.offset !== undefined ? { offset: params.offset } : {}),
						...(action === "show" && params.limit !== undefined ? { limit: params.limit } : {}),
						...(action === "merge" && params.keepWorktree ? { keepWorktree: true } : {}),
						...(action === "merge" && params.commit?.trim() ? { commit: params.commit.trim() } : {}),
						...(allowsStrategyOrUnits && params.strategy ? { strategy: params.strategy } : {}),
						...(allowsStrategyOrUnits && params.units !== undefined ? { units: params.units } : {}),
						...(action === "sync" && params.onConflict ? { onConflict: params.onConflict } : {}),
						...(action === "sync" && params.abort === true ? { abort: true } : {}),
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
			"[model-only] Inspect your own worktrees, create host-proxied commits on your isolated branch (`commit`, since sandboxes mount shared `.git` read-only), or manage personal scratch worktrees in your member folder (drop scratch checkouts when done; keep final deliverables in your main task worktree; never run raw `git worktree` in bash).",
		promptSnippet: "Inspect worktrees, commit on your isolated branch, or create/drop personal scratch worktrees (list/show/commit/create/drop).",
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
			if (action !== "commit" && params.message !== undefined) {
				return refused('worktree message is only supported with action: "commit".');
			}
			if (action !== "show" && action !== "commit" && params.files !== undefined) {
				return refused('worktree files is only supported with action: "show" or action: "commit".');
			}
			if (
				action !== "show" &&
				(params.include !== undefined || params.offset !== undefined || params.limit !== undefined)
			) {
				return refused('worktree include, offset, and limit are only supported with action: "show".');
			}
			if (action === "commit") {
				if (batchParam !== undefined) {
					return refused('worktree commit only accepts a single id (not batch ids).');
				}
				if (!params.message?.trim()) {
					return refused('worktree commit requires a non-empty message (e.g. worktree({ action: "commit", message: "fix(...): ..." })).');
				}
			}
			const taskId = singleParam?.trim();
			const taskIds = batchParam !== undefined ? dedupeWorktreeIds(batchParam) : undefined;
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
					...((action === "show" || action === "commit") && params.files !== undefined ? { files: params.files } : {}),
					...(action === "commit" && params.message?.trim() ? { message: params.message.trim() } : {}),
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
