/**
 * `finish_wf` entry point, batch merge / conflict isolation, workflow settlement & cascade
 * cancellation, and post-merge `[CONTENT IDENTITY]` verification reporting.
 */

import { existsSync } from "node:fs";
import { findMember } from "../../team/team.js";
import type { BossFinishWfParams, MemberFinishWfParams } from "../../tools/wf-schema.js";
import { ORDON_UNIT_TRAILER } from "../dept-unit-inspect.js";
import {
	mutateWorkflowLedger,
	ownWorkflow,
	readWorkflowHistoryMap,
	readWorkflowLedgerStrict,
} from "../graph-store.js";
import type { RuntimeHost } from "../runtime-types.js";
import { readPendingWorktreeMergeMarker } from "../task-history.js";
import { readAllTaskVerifications } from "../verification-store.js";
import { computeActorReadScope } from "../wf-read-model.js";
import {
	canonicalDir,
	exportWorktreeToBranch,
	headTreeOf,
	inspectWorkingTreeDirtiness,
	inspectWorktreeDeliveryState,
	isDepartmentWorktree,
	isSnapshotWorktree,
	type WorktreeMergeStrategy,
} from "../worktree.js";
import { buildStaleSettlementAuditNote, resolveActorScope, staleWorkflowActor } from "./context.js";
import { archiveWorkflow, finishArchivedWorkflowCloseout } from "./effects.js";
import {
	buildFinishMergeCommitMessage,
	inspectNonMergeWorktreeBlocker,
	resolveFinishMergePlan,
} from "./finish-merge-plan.js";
import { previewFinishWfForHost } from "./finish-preview.js";
import { closeOrphanedWorkflowStepTasksForHost } from "./orphan-tasks.js";
import {
	collectDescendantOpenWorkflowIds,
	terminalArchiveBlockedBy,
	terminalArchiveReasonOf,
} from "./reconcile.js";
import { applyCancelWorkflowInLock, revertCancelWorkflowInLock } from "./transitions.js";
import type { GraphWorkflowRecord } from "../graph-types.js";
import {
	runKey,
	WF_NOT_FOUND_PREFIX,
	type ContentIdentityCheck,
	type ContentIdentityReport,
	type ContentIdentityVerificationSummary,
	type FinishWfItemResult,
	type FinishWfResult,
	type WorkflowEngineHooks,
} from "./types.js";

/** Unified `finish_wf`: settle/merge returned write workflows, cancel running/blocked workflows, or close Boss root. */
export async function finishWfForHost(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	actor: string,
	params: BossFinishWfParams | MemberFinishWfParams,
	options?: { actorGeneration?: number; cascade?: boolean },
): Promise<FinishWfResult> {
	const team = host.reload();
	const scope = resolveActorScope(team, actor);
	const outcome: "done" | "cancelled" = params.outcome === "cancelled" ? "cancelled" : "done";
	if (!scope.ok) {
		return { ok: false, outcome, results: [], succeeded: 0, failed: 1, message: scope.message };
	}
	const staleActor = staleWorkflowActor(host, actor, options?.actorGeneration);
	if (staleActor) {
		return { ok: false, outcome, results: [], succeeded: 0, failed: 1, message: staleActor };
	}
	host.reloadAssignedTasks();

	if ((params as Record<string, unknown>).wfIds !== undefined) {
		return {
			ok: false,
			outcome,
			results: [],
			succeeded: 0,
			failed: 1,
			message: 'Refused: "wfIds" is removed; use items: [{ wfId: "..." }, ...] (with optional top-level merge/outcome).',
		};
	}

	if (params.items !== undefined && params.wfId !== undefined) {
		return {
			ok: false,
			outcome,
			results: [],
			succeeded: 0,
			failed: 1,
			message: "finish_wf cannot combine wfId and items; pick one.",
		};
	}

	type Entry = {
		wfId: string;
		outcome?: "done" | "cancelled";
		summary?: string;
		merge?: boolean;
		exportBranch?: string;
		dropIgnored?: boolean;
		strategy?: WorktreeMergeStrategy;
		message?: string;
	};
	const bossParams = params as BossFinishWfParams;
	const entries: Entry[] = [];
	const seen = new Set<string>();
	const seenExportBranches = new Set<string>();

	if (params.items !== undefined) {
		if (bossParams.exportBranch?.trim() && params.items.length > 1) {
			return {
				ok: false,
				outcome,
				results: [],
				succeeded: 0,
				failed: 1,
				message: "Refused: top-level exportBranch cannot be shared across multiple finish_wf items; specify a distinct exportBranch on each item.",
			};
		}
		for (const item of params.items) {
			const clean = String(item.wfId ?? "").trim();
			if (!clean) {
				return { ok: false, outcome, results: [], succeeded: 0, failed: 1, message: "Every finish_wf item requires a non-empty wfId." };
			}
			if (seen.has(clean)) {
				return { ok: false, outcome, results: [], succeeded: 0, failed: 1, message: `Refused: duplicate wfId "${clean}" in finish_wf items.` };
			}
			seen.add(clean);
			const bossItem = item as NonNullable<BossFinishWfParams["items"]>[number];
			const exportBranch = bossItem.exportBranch?.trim() || bossParams.exportBranch?.trim() || undefined;
			const dropIgnored = item.dropIgnored !== undefined ? item.dropIgnored : params.dropIgnored;
			const effectiveOutcome = item.outcome ?? outcome;
			const effectiveMerge = item.merge !== undefined ? item.merge : params.merge;
			if (exportBranch) {
				if (actor !== "boss") {
					return { ok: false, outcome, results: [], succeeded: 0, failed: 1, message: "Refused: exportBranch is only available to Boss." };
				}
				if (effectiveOutcome === "cancelled") {
					return { ok: false, outcome, results: [], succeeded: 0, failed: 1, message: `Refused: exportBranch ("${exportBranch}") cannot be combined with outcome: "cancelled" on ${clean}.` };
				}
				if (effectiveMerge === true) {
					return { ok: false, outcome, results: [], succeeded: 0, failed: 1, message: `Refused: finish_wf cannot combine merge: true and exportBranch ("${exportBranch}") on ${clean}; pick one.` };
				}
				if (seenExportBranches.has(exportBranch)) {
					return { ok: false, outcome, results: [], succeeded: 0, failed: 1, message: `Refused: duplicate exportBranch "${exportBranch}" in finish_wf items.` };
				}
				seenExportBranches.add(exportBranch);
			}
			entries.push({
				wfId: clean,
				...(item.outcome !== undefined ? { outcome: item.outcome } : {}),
				summary: item.summary?.trim() || params.summary?.trim() || undefined,
				merge: effectiveMerge,
				...(exportBranch ? { exportBranch } : {}),
				...(dropIgnored !== undefined ? { dropIgnored } : {}),
				strategy: bossItem.strategy ?? bossParams.strategy,
				message: bossItem.message?.trim() || bossParams.message?.trim() || undefined,
			});
		}
	} else {
		const clean = String(params.wfId ?? "").trim();
		const exportBranch = bossParams.exportBranch?.trim() || undefined;
		if (exportBranch) {
			if (actor !== "boss") {
				return { ok: false, outcome, results: [], succeeded: 0, failed: 1, message: "Refused: exportBranch is only available to Boss." };
			}
			if (outcome === "cancelled") {
				return { ok: false, outcome, results: [], succeeded: 0, failed: 1, message: `Refused: exportBranch ("${exportBranch}") cannot be combined with outcome: "cancelled".` };
			}
			if (params.merge === true) {
				return { ok: false, outcome, results: [], succeeded: 0, failed: 1, message: `Refused: finish_wf cannot combine merge: true and exportBranch ("${exportBranch}"); pick one.` };
			}
		}
		if (clean) {
			entries.push({
				wfId: clean,
				summary: params.summary?.trim() || undefined,
				merge: params.merge,
				...(exportBranch ? { exportBranch } : {}),
				...(params.dropIgnored !== undefined ? { dropIgnored: params.dropIgnored } : {}),
				strategy: bossParams.strategy,
				message: bossParams.message?.trim() || undefined,
			});
		}
	}

	if (entries.length === 0) {
		return { ok: false, outcome, results: [], succeeded: 0, failed: 1, message: "finish_wf requires wfId or items." };
	}

	if (outcome === "done") {
		await host.prewarmDepartmentWorktreesAsync?.(undefined, {
			skipDependencyProbe: false,
			primeDirtyMemo: params.preview === true,
		});
	}

	if (params.preview === true) {
		return previewFinishWfForHost(
			host,
			actor,
			outcome,
			entries.map((entry) => ({
				wfId: entry.wfId,
				outcome: entry.outcome ?? outcome,
				...(entry.merge !== undefined ? { merge: entry.merge } : {}),
				...(entry.exportBranch ? { exportBranch: entry.exportBranch } : {}),
				...(entry.dropIgnored !== undefined ? { dropIgnored: entry.dropIgnored } : {}),
				...(entry.strategy ? { strategy: entry.strategy } : {}),
				...(entry.message ? { message: entry.message } : {}),
				...(entry.summary ? { summary: entry.summary } : {}),
			})),
		);
	}

	// Always settle subordinate workflows before Boss root so batch calls like `finish_wf({ items: [{ wfId: root }, { wfId: sub1 }, { wfId: sub2 }] })` work cleanly.
	entries.sort((a, b) => {
		const aRoot = host.assignedTasks.get(a.wfId)?.target === "boss" ? 1 : 0;
		const bRoot = host.assignedTasks.get(b.wfId)?.target === "boss" ? 1 : 0;
		return aRoot - bRoot;
	});

	const isBatch = entries.length > 1;
	const results: FinishWfItemResult[] = [];
	const landedByTarget = new Map<string, string[]>();

	for (const entry of entries) {
		host.reloadAssignedTasks();
		const entryOutcome: "done" | "cancelled" = entry.outcome ?? outcome;
		// A same-name rehire during a previous entry's await (or the caller's own await) invalidates the whole session: refuse the
		// remaining entries instead of letting the previous generation mutate the rehired member's workflows and tasks.
		const staleEntry = staleWorkflowActor(host, actor, options?.actorGeneration);
		if (staleEntry) {
			results.push({ wfId: entry.wfId, ok: false, outcome: entryOutcome, message: staleEntry });
			continue;
		}
		// A previous entry's await can change the actor's same-generation authority (role/department/manager seat)
		// without changing its generation: re-read the roster and re-authorize each item against the live team.
		const liveTeam = host.reload();
		const liveScope = resolveActorScope(liveTeam, actor);
		if (!liveScope.ok) {
			results.push({ wfId: entry.wfId, ok: false, outcome: entryOutcome, message: liveScope.message });
			continue;
		}
		const wf = ownWorkflow(readWorkflowLedgerStrict(host.paths), entry.wfId);

		if (wf) {
			const actorReadScope = computeActorReadScope(liveTeam, actor, actor === "boss" ? "boss" : findMember(liveTeam, actor)?.role);
			if (!options?.cascade && !actorReadScope.canOwnWorkflow(wf)) {
				results.push({
					wfId: entry.wfId,
					ok: false,
					outcome: entryOutcome,
					message: `Refused: workflow "${entry.wfId}" belongs to ${wf.owner}.`,
				});
				continue;
			}

			// A terminal row still in the ledger means an earlier archive attempt stopped half-way (failed append or crash):
			// finish the archive idempotently instead of re-running merge/drop and appending a second history line. A cancelled
			// row whose tasks/worktree still need the cancel pass must not be archived here (R5 fail-closed): demote it so the
			// retry runs cancel/drop instead of silently stranding the live task and worktree.
			if (wf.status === "completed" || wf.status === "cancelled") {
				const blockedBy = terminalArchiveBlockedBy(host, wf);
				if (blockedBy) {
					mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
						const live = ownWorkflow(ledger, entry.wfId);
						if (!live || (live.status !== "completed" && live.status !== "cancelled")) return;
						live.status = "awaiting_settlement";
						live.updatedAt = Date.now();
						markDirty();
					});
					results.push({
						wfId: entry.wfId,
						ok: false,
						outcome: entryOutcome,
						message: `Cancel incomplete for ${entry.wfId}: ${blockedBy}; the workflow is reset to awaiting_settlement with its tasks/worktree intact. Retry finish_wf({ wfId: "${entry.wfId}", outcome: "cancelled" }) after the blocking condition clears.`,
					});
					continue;
				}
				// Recover persisted `mergedAt` from `pending-worktree-merges.json` if an earlier merge landed
				// before crashing prior to ledger archival.
				let recoveredMergedAt: number | undefined;
				if (wf.status === "completed") {
					const pendingMarker =
						readPendingWorktreeMergeMarker(host.paths, wf.id) ??
						(wf.worktreeId ? readPendingWorktreeMergeMarker(host.paths, wf.worktreeId) : undefined);
					recoveredMergedAt = pendingMarker?.mergedAt;
				}
				const archivedNow = archiveWorkflow(host, wf, wf.status, {
					reason: terminalArchiveReasonOf(wf),
					finishedAt: wf.updatedAt,
					...(recoveredMergedAt !== undefined ? { mergedAt: recoveredMergedAt } : {}),
				});
				if (!archivedNow.ok) {
					results.push({
						wfId: entry.wfId,
						ok: false,
						outcome: entryOutcome,
						message: `Workflow "${entry.wfId}" is ${wf.status} but archiving failed: ${archivedNow.message}. It stays in the ledger for a later retry.`,
					});
					continue;
				}
				const releaseNotes = await finishArchivedWorkflowCloseout(host, hooks, wf, actor);
				const tempSuffix = releaseNotes.length > 0 ? `\n${releaseNotes.join("\n")}` : "";
				results.push({
					wfId: entry.wfId,
					ok: true,
					outcome: entryOutcome,
					message: `Workflow "${entry.wfId}" was already ${wf.status} and is now archived (no finish_wf needed).${tempSuffix}`,
				});
				continue;
			}

			if (entryOutcome === "cancelled") {
				const reason = entry.summary ?? "Cancelled by owner";
				// Cascade-cancel any open descendant `wf-*` workflows (including those running `{ run }` gates or
				// waiting in `awaiting_settlement` without an active `tasks.json` row) before cancelling this parent.
				const parentSeeds = new Set<string>([entry.wfId]);
				for (const n of Object.values(wf.nodes)) {
					if (n.taskId) parentSeeds.add(n.taskId);
					for (const hid of n.historyTaskIds ?? []) parentSeeds.add(hid);
				}
				const childWfIds = collectDescendantOpenWorkflowIds(host, parentSeeds, false);
				const childCancelFailures: string[] = [];
				for (const childId of childWfIds) {
					if (!ownWorkflow(readWorkflowLedgerStrict(host.paths), childId)) continue;
					const childRes = await finishWfForHost(
						host,
						hooks,
						actor,
						{ wfId: childId, outcome: "cancelled", summary: `Parent workflow ${entry.wfId} cancelled: ${reason}` },
						{ ...(options?.actorGeneration !== undefined ? { actorGeneration: options.actorGeneration } : {}), cascade: true },
					);
					if (!childRes.ok) {
						childCancelFailures.push(`${childId}: ${childRes.message}`);
					}
				}
				if (childCancelFailures.length > 0) {
					results.push({
						wfId: entry.wfId,
						ok: false,
						outcome: "cancelled",
						message: `Cancel refused for ${entry.wfId}: could not cancel ${childCancelFailures.length} child workflow(s) (${childCancelFailures.join("; ")}); the parent workflow is kept.`,
					});
					continue;
				}
				let preCancelSnapshot: GraphWorkflowRecord | undefined;
				const cancelApplied = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
					const live = ownWorkflow(ledger, entry.wfId);
					if (!live) return undefined;
					preCancelSnapshot = structuredClone(live);
					const applied = applyCancelWorkflowInLock(
						live,
						reason,
						(tid) => host.assignedTasks.has(tid) || host.pending.has(tid),
						Date.now(),
					);
					markDirty();
					return applied;
				});
				const archivedSnapshot = cancelApplied?.snapshot;
				const tasksToCancel = cancelApplied?.tasksToCancel ?? [];
				const runsToAbort = cancelApplied?.runsToAbort ?? [];
				// Every bound step task must really cancel: if any cancellation is refused (for example a task still
				// running in another live front-end session), keep the workflow unarchived and its worktree intact
				// instead of orphaning an active task outside the workflow ledger's ownership guard.
				const cancelFailures: string[] = [];
				const cancelledTaskIds = new Set<string>();
				for (const tid of tasksToCancel) {
					let failure: string | undefined;
					try {
						const cancelling = await hooks.finishTask(actor, tid, "cancelled", {
							summary: reason,
							...(options?.actorGeneration !== undefined ? { actorGeneration: options.actorGeneration } : {}),
						});
						if (cancelling.ok) cancelledTaskIds.add(tid);
						else failure = cancelling.message;
					} catch (error) {
						failure = error instanceof Error ? error.message : String(error);
					}
					if (failure !== undefined) cancelFailures.push(`${tid}: ${failure}`);
				}
				const snapshotToRestore = preCancelSnapshot;
				if (cancelFailures.length > 0 && snapshotToRestore) {
					mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
						const live = ownWorkflow(ledger, entry.wfId);
						if (!live) return;
						revertCancelWorkflowInLock(live, snapshotToRestore, cancelledTaskIds);
						markDirty();
					});
					results.push({
						wfId: entry.wfId,
						ok: false,
						outcome: "cancelled",
						message: `Cancel refused for ${entry.wfId}: could not cancel ${cancelFailures.length} step task(s) (${cancelFailures.join("; ")}); the workflow and its worktree are kept. Retry from the owning session or after the blocking condition clears.`,
					});
					continue;
				}
				for (const nid of runsToAbort) hooks.acceptanceRunner.cancel(runKey(entry.wfId, nid));
				if (wf.worktreeId && host.worktreeOf(wf.worktreeId)) {
					await host.releaseWorktreeHolders(wf.worktreeId).catch(() => undefined);
					const dropped = await host.settleWorktree(wf.worktreeId, "drop", { force: true });
					if (!dropped.ok) {
						// Fail closed: archiving a cancelled workflow releases its worktree ownership guard and strands the
						// uncleaned worktree. Keep the workflow in the ledger as awaiting_settlement with its worktree record
						// so the operator can retry the cancel once the blocking condition clears.
						mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
							const live = ownWorkflow(ledger, entry.wfId);
							if (!live) return;
							live.status = "awaiting_settlement";
							live.updatedAt = Date.now();
							markDirty();
						});
						results.push({
							wfId: entry.wfId,
							ok: false,
							outcome: "cancelled",
							message: `Cancel incomplete for ${entry.wfId}: could not clean up its worktree; the workflow and worktree are kept (stays awaiting_settlement): ${dropped.message}. Retry finish_wf after the blocking condition clears.`,
							...(dropped.messageZh ? { messageZh: dropped.messageZh } : {}),
						});
						continue;
					}
				}
				if (archivedSnapshot) {
					const staleBeforeArchive = staleWorkflowActor(host, actor, options?.actorGeneration);
					if (staleBeforeArchive) {
						results.push({ wfId: entry.wfId, ok: false, outcome: "cancelled", message: staleBeforeArchive });
						continue;
					}
					const archivedNow = archiveWorkflow(host, archivedSnapshot, "cancelled", { reason });
					if (!archivedNow.ok) {
						results.push({
							wfId: entry.wfId,
							ok: false,
							outcome: "cancelled",
							message: `Cancel of ${entry.wfId} finished but archiving failed: ${archivedNow.message}. The workflow stays cancelled in the ledger; retry finish_wf or restart to reconcile the archive.`,
						});
						continue;
					}
				}
				const releaseNotes = await finishArchivedWorkflowCloseout(host, hooks, archivedSnapshot ?? wf, actor);
				const tempSuffix = releaseNotes.length > 0 ? `\n${releaseNotes.join("\n")}` : "";
				results.push({
					wfId: entry.wfId,
					ok: true,
					outcome: "cancelled",
					message: `Cancelled workflow ${entry.wfId}.${tempSuffix}`,
				});
				continue;
			}

			// outcome === "done"
			if (wf.status === "running") {
				results.push({
					wfId: entry.wfId,
					ok: false,
					outcome: entryOutcome,
					message: `Refused: workflow "${entry.wfId}" is still running; wait for it to return or cancel with finish_wf({ wfId: "${entry.wfId}", outcome: "cancelled" }).`,
				});
				continue;
			}

			const wt = wf.worktreeId ? host.worktreeOf(wf.worktreeId) : undefined;
			const hasLiveWt = Boolean(wt && !isDepartmentWorktree(wt) && existsSync(wt.path));
			// Fail closed only when the worktree record is still tracked but its directory vanished: that is the
			// anomaly where the pipeline branch may still hold unmerged commits. A missing record on an
			// awaiting_settlement row is the crash-recovery window after a successful merge/drop already cleaned it
			// up (ledger update interrupted by lock timeout/crash/stale actor), which must stay retryable.
			if (wt && !isDepartmentWorktree(wt) && !existsSync(wt.path)) {
				// The workflow owns a pipeline worktree (`worktreeId` set) but its directory is gone: fail closed
				// instead of treating it as "no worktree" and archiving while unmerged commits stay on the branch.
				results.push({
					wfId: entry.wfId,
					ok: false,
					outcome: entryOutcome,
					message:
						entry.merge === true
							? `Merge failed for ${entry.wfId}: pipeline worktree "${wf.worktreeId}" is missing on disk (${wt.path}) while its record is still tracked; the workflow stays awaiting_settlement and its branch is preserved. Restore the worktree directory or settle with outcome: "cancelled" to discard.`
							: `Refused: workflow "${entry.wfId}" still tracks pipeline worktree "${wf.worktreeId}" (${wt.path}), but its directory is missing, so unmerged changes cannot be verified; the workflow stays awaiting_settlement and its branch is preserved. Restore the worktree directory or settle with outcome: "cancelled" to discard.`,
				});
				continue;
			}
			let merged = false;
			let mergeNote = "";
			let staleAuditNote: string | undefined;

			if (!hasLiveWt && !wf.worktreeId && entry.merge === true) {
				const plan = resolveFinishMergePlan(host, wf, {
					...(entry.strategy ? { strategy: entry.strategy } : {}),
				});
				if (plan.kind !== "department" || !plan.deptWorktree || !plan.deptName) {
					results.push({
						wfId: entry.wfId,
						ok: false,
						outcome: entryOutcome,
						message: `Refused: workflow "${entry.wfId}" has no isolated pipeline worktree or standing department worktree to merge. Settle with finish_wf({ wfId: "${entry.wfId}" }) without merge: true.`,
					});
					continue;
				}
				if (plan.blockedReasons.length > 0) {
					results.push({
						wfId: entry.wfId,
						ok: false,
						outcome: entryOutcome,
						message: `Refused: cannot merge department "${plan.deptName}" delivery for ${entry.wfId}: ${plan.blockedReasons.join(" ")}`,
						...(plan.blockedReasonsZh.length > 0
							? { messageZh: `拒绝：无法合入部门 "${plan.deptName}" 的 ${entry.wfId} 交付：${plan.blockedReasonsZh.join(" ")}` }
							: {}),
					});
					continue;
				}

				staleAuditNote = buildStaleSettlementAuditNote(host, wf);
				const ownedUnits = plan.ownedUnits ?? [];
				const otherUnits = plan.otherUnits ?? [];
				const downstream = plan.downstreamDependents ?? [];

				if (ownedUnits.length === 0 && plan.alreadyUpToDate) {
					merged = (plan.alreadyLandedUnits?.length ?? 0) > 0;
					mergeNote = ` · department ${plan.deptName} (${plan.deptWorktree.taskId}) already up to date on ${plan.baseBranch ?? plan.deptWorktree.base} (worktree kept open)`;
				} else {
					let commitMsg = buildFinishMergeCommitMessage(wf, plan, entry.message);
					if (plan.isNested && !new RegExp(`^${ORDON_UNIT_TRAILER}:\\s*${wf.id}\\b`, "im").test(commitMsg)) {
						commitMsg = `${commitMsg}\n\n${ORDON_UNIT_TRAILER}: ${wf.id}`;
					}
					const matchedSnap = plan.matchedSnapshot;
					let deptMergeOk = false;
					let deptMergeMsg = "";
					let deptMergeMsgZh: string | undefined;

					if (plan.strategy === "no-ff") {
						const mergeRes = await host.settleWorktree(plan.deptWorktree.taskId, "merge", {
							strategy: "no-ff",
							keepWorktree: true,
							message: commitMsg,
							...(actor !== "boss" ? { requester: actor } : {}),
							...(matchedSnap ? { snapshotVerification: matchedSnap.verification } : {}),
							abortOnConflict: isBatch,
						});
						deptMergeOk = mergeRes.ok;
						deptMergeMsg = mergeRes.message;
						deptMergeMsgZh = mergeRes.messageZh;
					} else {
						const unitRes = await host.linearMergeDepartmentWorktree(plan.deptWorktree.taskId, {
							units: ownedUnits.map((u) => u.sha),
							mode: plan.strategy === "linear" ? "linear" : "squash",
							message: commitMsg,
							keepWorktree: true,
							...(actor !== "boss" ? { requester: actor } : {}),
							...(matchedSnap ? { snapshotVerification: matchedSnap.verification } : {}),
						});
						deptMergeOk = unitRes.ok;
						deptMergeMsg = unitRes.message;
						deptMergeMsgZh = unitRes.messageZh;
					}

					if (!deptMergeOk) {
						results.push({
							wfId: entry.wfId,
							ok: false,
							outcome: entryOutcome,
							message: `Merge failed for ${entry.wfId} (${plan.deptWorktree.taskId}): ${deptMergeMsg}`,
							...(deptMergeMsgZh ? { messageZh: deptMergeMsgZh } : {}),
						});
						continue;
					}

					merged = true;
					const noteParts: string[] = [deptMergeMsg];
					if (matchedSnap) {
						try {
							const dropSnap = await host.settleWorktree(matchedSnap.snapshotId, "drop", {
								force: true,
								skipTempSweep: true,
								...(actor !== "boss" ? { requester: actor } : {}),
							});
							noteParts.push(
								dropSnap.ok
									? `Verified snapshot ${matchedSnap.snapshotId} (tree ${matchedSnap.treeSha.slice(0, 12)}) matched and cleaned up.`
									: `Verified snapshot ${matchedSnap.snapshotId} matched (cleanup note: ${dropSnap.message}).`,
							);
						} catch {
							noteParts.push(`Verified snapshot ${matchedSnap.snapshotId} matched.`);
						}
					}
					if (otherUnits.length > 0 && !deptMergeMsg.includes("Held back")) {
						noteParts.push(`Excluded other department unit(s): ${otherUnits.map((u) => u.unitId).join(", ")}.`);
					}
					if (downstream.length > 0) {
						noteParts.push(
							`Unblocked downstream dependent unit(s): ${downstream.map((d) => d.unitId).join(", ")}.`,
						);
					}
					mergeNote = ` · ${noteParts.join(" ")}`;
					if (plan.targetDir) {
						const landedTarget = canonicalDir(plan.targetDir);
						const list = landedByTarget.get(landedTarget) ?? [];
						list.push(entry.wfId);
						landedByTarget.set(landedTarget, list);
					}
				}
			}

			if (entry.exportBranch && (!hasLiveWt || !wt)) {
				results.push({
					wfId: entry.wfId,
					ok: false,
					outcome: entryOutcome,
					message: `Refused: workflow "${entry.wfId}" has no live isolated pipeline worktree (wt/<wfId>) to export onto branch "${entry.exportBranch}".`,
				});
				continue;
			}

			if (hasLiveWt && wt) {
				if (entry.exportBranch) {
					staleAuditNote = buildStaleSettlementAuditNote(host, wf);
					const wtPlan = resolveFinishMergePlan(host, wf, {
						...(entry.strategy ? { strategy: entry.strategy } : {}),
					});
					const commitMsg = buildFinishMergeCommitMessage(wf, wtPlan, entry.message);
					const exportRes = exportWorktreeToBranch(wt, entry.exportBranch, {
						...(entry.strategy ? { strategy: entry.strategy } : {}),
						message: commitMsg,
						...(entry.dropIgnored ? { dropIgnored: true } : {}),
						...(wtPlan.matchedSnapshot ? { snapshotVerification: wtPlan.matchedSnapshot.verification } : {}),
					});
					if (!exportRes.ok) {
						results.push({
							wfId: entry.wfId,
							ok: false,
							outcome: entryOutcome,
							message: `Export failed for ${entry.wfId}: ${exportRes.reason}`,
							messageZh: `导出 ${entry.wfId} 失败：${exportRes.reasonZh}`,
						});
						continue;
					}
					const dropped = await host.settleWorktree(wf.worktreeId!, "drop", { force: true });
					let snapSuffix = "";
					if (wtPlan.matchedSnapshot) {
						try {
							const dropSnap = await host.settleWorktree(wtPlan.matchedSnapshot.snapshotId, "drop", {
								force: true,
								skipTempSweep: true,
							});
							snapSuffix = dropSnap.ok
								? ` Verified snapshot ${wtPlan.matchedSnapshot.snapshotId} matched and cleaned up.`
								: ` Verified snapshot ${wtPlan.matchedSnapshot.snapshotId} matched.`;
						} catch {
							snapSuffix = ` Verified snapshot ${wtPlan.matchedSnapshot.snapshotId} matched.`;
						}
					}
					const cleanupNote = dropped.ok
						? "worktree and temporary branch cleaned up"
						: `worktree cleanup warning: ${dropped.message}`;
					mergeNote = ` · exported to standalone branch "${exportRes.branch}" (${exportRes.commit}, base ${exportRes.baseCommit}, strategy ${exportRes.strategy}; root branch untouched; ${cleanupNote})${snapSuffix}`;
				} else if (entry.merge === true) {
					staleAuditNote = buildStaleSettlementAuditNote(host, wf);
					const wtPlan = resolveFinishMergePlan(host, wf, {
						...(entry.strategy ? { strategy: entry.strategy } : {}),
					});
					// If an earlier squash/no-ff merge already landed all commits on target and kept the worktree
					// solely because of ignored build outputs (`dist/`), retrying with `dropIgnored: true` cleans up
					// the worktree directly instead of triggering a no-op merge refusal.
					const alreadyLandedIgnoredOnly =
						entry.dropIgnored === true &&
						existsSync(wt.path) &&
						(() => {
							const delivery = inspectWorktreeDeliveryState(wt);
							return delivery.state === "landed" && delivery.dirty === false && delivery.blocker === "ignored_artifacts";
						})();
					if (alreadyLandedIgnoredOnly) {
						const dropped = await host.settleWorktree(wf.worktreeId!, "drop", {
							force: true,
							...(actor !== "boss" ? { requester: actor } : {}),
						});
						if (!dropped.ok) {
							results.push({
								wfId: entry.wfId,
								ok: false,
								outcome: entryOutcome,
								message: `Merge already landed for ${entry.wfId}, but cleaning up the kept worktree failed: ${dropped.message}`,
								...(dropped.messageZh ? { messageZh: dropped.messageZh } : {}),
							});
							continue;
						}
						merged = true;
						mergeNote = ` · commits already landed on ${wt.base}; discarded ignored build artifacts and cleaned up worktree ${wt.branch}`;
					} else {
						const commitMsg = buildFinishMergeCommitMessage(wf, wtPlan, entry.message);
						const mergeRes = await host.settleWorktree(wf.worktreeId!, "merge", {
							// A resident department manager merging its own department pipeline is in flight inside its own turn, so it must be exempted as the verified requester (boss carries no member identity and stays unset).
							...(actor !== "boss" ? { requester: actor } : {}),
							...(entry.strategy ? { strategy: entry.strategy } : {}),
							message: commitMsg,
							...(wtPlan.matchedSnapshot ? { snapshotVerification: wtPlan.matchedSnapshot.verification } : {}),
							abortOnConflict: isBatch,
							...(entry.dropIgnored ? { dropIgnored: true } : {}),
						});
						if (!mergeRes.ok) {
							results.push({
								wfId: entry.wfId,
								ok: false,
								outcome: entryOutcome,
								message: `Merge failed for ${entry.wfId}: ${mergeRes.message}`,
								...(mergeRes.messageZh ? { messageZh: mergeRes.messageZh } : {}),
							});
							continue;
						}
						// A kept-scene merge (unmerged branch history, ignored deliverables, or an unconfirmed list) reports ok:true
						// while leaving the worktree/branch in place. Do not archive it as completed/mergedAt: keep the workflow
						// awaiting_settlement so the operator can retry with strategy "no-ff" or drop with force: true.
						const remainingWt = host.worktreeOf(wf.worktreeId!);
						const keptScene =
							mergeRes.cleanupIncomplete !== true && Boolean(remainingWt && existsSync(remainingWt.path));
						if (keptScene) {
							results.push({
								wfId: entry.wfId,
								ok: false,
								outcome: "done",
								message: `Merge kept the worktree for ${entry.wfId} (workflow stays awaiting_settlement): ${mergeRes.message}`,
								...(mergeRes.messageZh ? { messageZh: mergeRes.messageZh } : {}),
							});
							continue;
						}
						merged = true;
						let snapSuffix = "";
						if (wtPlan.matchedSnapshot) {
							try {
								const dropSnap = await host.settleWorktree(wtPlan.matchedSnapshot.snapshotId, "drop", {
									force: true,
									skipTempSweep: true,
									...(actor !== "boss" ? { requester: actor } : {}),
								});
								snapSuffix = dropSnap.ok
									? ` Verified snapshot ${wtPlan.matchedSnapshot.snapshotId} matched and cleaned up.`
									: ` Verified snapshot ${wtPlan.matchedSnapshot.snapshotId} matched.`;
							} catch {
								snapSuffix = ` Verified snapshot ${wtPlan.matchedSnapshot.snapshotId} matched.`;
							}
						}
						mergeNote = ` · ${mergeRes.message}${snapSuffix}`;
						const landedTarget = canonicalDir(wt.parentPath ?? wt.root);
						const list = landedByTarget.get(landedTarget) ?? [];
						list.push(entry.wfId);
						landedByTarget.set(landedTarget, list);
					}
				} else {
					// Shared with the read-only preview so it never reports READY for a scene this settlement must refuse.
					const blocker = inspectNonMergeWorktreeBlocker(entry.wfId, wt, {
						...(entry.dropIgnored ? { dropIgnored: true } : {}),
					});
					if (blocker) {
						results.push({
							wfId: entry.wfId,
							ok: false,
							outcome: entryOutcome,
							message: `Refused: ${blocker.en}`,
							messageZh: `拒绝：${blocker.zh}`,
						});
						continue;
					}
					const dropped = await host.settleWorktree(wf.worktreeId!, "drop", {
						force: true,
						...(actor !== "boss" ? { requester: actor } : {}),
					});
					if (!dropped.ok) {
						results.push({
							wfId: entry.wfId,
							ok: false,
							outcome: entryOutcome,
							message: `Refused: could not clean up worktree for workflow "${entry.wfId}"; the workflow and worktree are kept (stays awaiting_settlement): ${dropped.message}. Retry finish_wf after the blocking condition clears, or pass outcome: "cancelled" to discard.`,
							...(dropped.messageZh ? { messageZh: dropped.messageZh } : {}),
						});
						continue;
					}
				}
			}

			const staleBeforeComplete = staleWorkflowActor(host, actor, options?.actorGeneration);
			if (staleBeforeComplete) {
				results.push({ wfId: entry.wfId, ok: false, outcome: entryOutcome, message: staleBeforeComplete });
				continue;
			}
			const archivedSnapshot = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
				const live = ownWorkflow(ledger, entry.wfId);
				if (!live) return undefined;
				live.status = "completed";
				live.updatedAt = Date.now();
				const snap = structuredClone(live);
				markDirty();
				return snap;
			});
			if (archivedSnapshot) {
				const archivedNow = archiveWorkflow(host, archivedSnapshot, "completed", {
					...(entry.summary ? { reason: entry.summary } : {}),
					...(merged ? { mergedAt: Date.now() } : {}),
				});
				if (!archivedNow.ok) {
					results.push({
						wfId: entry.wfId,
						ok: false,
						outcome: entryOutcome,
						message: `Workflow "${entry.wfId}" completed but archiving failed: ${archivedNow.message}. It stays completed in the ledger; retry finish_wf or restart to reconcile the archive.`,
					});
					continue;
				}
			}
			const releaseNotes = await finishArchivedWorkflowCloseout(host, hooks, archivedSnapshot ?? wf, actor);
			const extraLines = [
				...(merged && staleAuditNote ? [staleAuditNote] : []),
				...releaseNotes,
			];
			const tempSuffix = extraLines.length > 0 ? `\n${extraLines.join("\n")}` : "";
			results.push({
				wfId: entry.wfId,
				ok: true,
				outcome: entryOutcome,
				...(merged ? { merged: true } : {}),
				message: `Settled workflow ${entry.wfId}${wf.round > 1 ? ` (round #${wf.round})` : ""}${mergeNote}.${tempSuffix}`,
			});
			continue;
		}

		// Not in workflows.json -> check Boss root (or direct task row) in tasks.json
		const row = host.assignedTasks.get(entry.wfId);
		if (row?.workflowId) {
			// Break Catch-22 deadlock: if this step task's owning workflow is already archived (or moved past this step),
			// reconcile and close the orphaned step row idempotently instead of redirecting to an already-archived workflow.
			const reconciledStep = closeOrphanedWorkflowStepTasksForHost(host, {
				taskIds: new Set([entry.wfId]),
				allowReportedInFlight: true,
			});
			if (reconciledStep.closed.length > 0) {
				const item = reconciledStep.closed[0]!;
				results.push({
					wfId: entry.wfId,
					ok: true,
					outcome: entryOutcome,
					message: `Reconciled orphaned step task "${item.taskId}" (${item.reason} on ${item.workflowId}); closed as ${item.outcome}.`,
				});
				continue;
			}
			results.push({
				wfId: entry.wfId,
				ok: false,
				outcome: entryOutcome,
				message: `Refused: "${entry.wfId}" is a step task of workflow "${row.workflowId}". Call finish_wf({ wfId: "${row.workflowId}", ... }) to settle the workflow instead.`,
			});
			continue;
		}
		if (row && row.target === "boss") {
			// Before validating open child tasks for Boss root closure, idempotently sweep any orphaned/superseded
			// workflow step tasks whose owning workflow already archived or moved past them.
			closeOrphanedWorkflowStepTasksForHost(host, { allowReportedInFlight: true });
			host.reloadAssignedTasks();
			const openWfs = Object.values(readWorkflowLedgerStrict(host.paths).workflows).filter(
				(w) => w.status === "running" || w.status === "awaiting_settlement" || w.status === "blocked",
			);
			if (openWfs.length > 0 && entryOutcome === "done") {
				const list = openWfs.map((w) => `${w.id}(${w.status})`).join(", ");
				results.push({
					wfId: entry.wfId,
					ok: false,
					outcome: entryOutcome,
					message: `Refused: cannot close boss root workflow "${entry.wfId}" while ${openWfs.length} workflow(s) remain open: ${list}. Settle or cancel them first.`,
				});
				continue;
			}
			if (openWfs.length > 0 && entryOutcome === "cancelled") {
				// Cascade-cancel all open workflows (including those with active `{ run }` gates or in `awaiting_settlement`
				// that have no live `tasks.json` row) before closing the Boss root task.
				const rootCancelReason = entry.summary ?? `Boss root workflow ${entry.wfId} cancelled`;
				const cascadeFailures: string[] = [];
				const childIds = collectDescendantOpenWorkflowIds(host, new Set([entry.wfId]), true);
				for (const childId of childIds) {
					if (!ownWorkflow(readWorkflowLedgerStrict(host.paths), childId)) continue;
					const childRes = await finishWfForHost(
						host,
						hooks,
						actor,
						{ wfId: childId, outcome: "cancelled", summary: rootCancelReason },
						{ ...(options?.actorGeneration !== undefined ? { actorGeneration: options.actorGeneration } : {}), cascade: true },
					);
					if (!childRes.ok) cascadeFailures.push(`${childId}: ${childRes.message}`);
				}
				if (cascadeFailures.length > 0) {
					results.push({
						wfId: entry.wfId,
						ok: false,
						outcome: "cancelled",
						message: `Cancel incomplete for boss root workflow "${entry.wfId}": could not cancel ${cascadeFailures.length} open workflow(s) (${cascadeFailures.join("; ")}).`,
					});
					continue;
				}
			}
			const fin = await hooks.finishTask(actor, entry.wfId, entryOutcome, {
				...(entry.summary ? { summary: entry.summary } : {}),
				...(options?.actorGeneration !== undefined ? { actorGeneration: options.actorGeneration } : {}),
			});
			results.push({
				wfId: entry.wfId,
				ok: fin.ok,
				outcome: entryOutcome,
				message: fin.message,
				...(!fin.ok && fin.messageZh ? { messageZh: fin.messageZh } : {}),
			});
			continue;
		}

		if (row) {
			const fin = await hooks.finishTask(actor, entry.wfId, entryOutcome, {
				...(entry.summary ? { summary: entry.summary } : {}),
				...(entry.merge ? { merge: true } : {}),
				...(entry.strategy ? { strategy: entry.strategy } : {}),
				...(entry.message ? { message: entry.message } : {}),
				...(options?.actorGeneration !== undefined ? { actorGeneration: options.actorGeneration } : {}),
			});
			results.push({
				wfId: entry.wfId,
				ok: fin.ok,
				outcome: entryOutcome,
				message: fin.message,
				...(!fin.ok && fin.messageZh ? { messageZh: fin.messageZh } : {}),
			});
			continue;
		}

		// Already auto-completed read-only workflow in history? Reconcile any lingering step rows idempotently first.
		const archived = readWorkflowHistoryMap(host.paths).get(entry.wfId);
		if (archived) {
			const reconciled = closeOrphanedWorkflowStepTasksForHost(host, {
				workflowIds: new Set([entry.wfId]),
				allowReportedInFlight: true,
			});
			if (reconciled.closed.length > 0) {
				const ids = reconciled.closed.map((c) => c.taskId).join(", ");
				results.push({
					wfId: entry.wfId,
					ok: true,
					outcome: entryOutcome,
					message: `Workflow "${entry.wfId}" was already ${archived.status} and archived; reconciled and closed ${reconciled.closed.length} orphaned step task(s): ${ids}.`,
				});
				continue;
			}
			results.push({
				wfId: entry.wfId,
				ok: false,
				outcome: entryOutcome,
				message: `Workflow "${entry.wfId}" is already ${archived.status} and archived (no finish_wf needed).`,
			});
			continue;
		}

		results.push({
			wfId: entry.wfId,
			ok: false,
			outcome: entryOutcome,
			message: `${WF_NOT_FOUND_PREFIX} "${entry.wfId}".`,
		});
	}

	hooks.onChange();
	const succeeded = results.filter((r) => r.ok).length;
	const failed = results.length - succeeded;
	let message =
		results.length === 1
			? results[0]!.message
			: `finish_wf (${outcome}): ${succeeded}/${results.length} succeeded${failed > 0 ? `, ${failed} failed` : ""}:\n${results.map((r) => `- ${r.wfId}: ${r.ok ? "ok" : "FAILED"} — ${r.message}`).join("\n")}`;

	const contentIdentities: ContentIdentityReport[] = [];
	if (landedByTarget.size > 0) {
		const latestTeam = host.reload();
		const actorDept = actor === "boss" ? "" : (findMember(latestTeam, actor)?.department ?? "").trim();
		for (const [targetDir, landedWfIds] of landedByTarget) {
			const identity = resolveFinishWfContentIdentity(host, actor, actorDept, targetDir, landedWfIds);
			if (identity) contentIdentities.push(identity);
		}
	}
	if (contentIdentities.length > 0) {
		message = `${message}\n\n${contentIdentities.map((item) => item.summary).join("\n\n")}`;
	}

	return {
		ok: failed === 0,
		outcome,
		results,
		succeeded,
		failed,
		message,
		...(contentIdentities.length > 0 ? { contentIdentity: contentIdentities[0] } : {}),
	};
}

interface SnapshotCandidate {
	snapshotId: string;
	treeSha: string;
	targetDir: string;
	owner: string;
	department?: string;
	inputs: string[];
	createdAt: number;
	verificationStatus: ContentIdentityVerificationSummary["status"];
	checks: ContentIdentityCheck[];
	workingDirChecks: ContentIdentityCheck[];
	passed: number;
	failed: number;
	verifiedCommand?: string;
	verifiedAt?: number;
}

const MAX_CONTENT_IDENTITY_CHECKS_SHOWN = 8;

function formatContentIdentityCheckLines(
	checks: readonly ContentIdentityCheck[],
	suffix = "",
): string[] {
	let selected: ContentIdentityCheck[];
	if (checks.length <= MAX_CONTENT_IDENTITY_CHECKS_SHOWN) {
		selected = [...checks];
	} else {
		// Never hide a failing check when truncating a long check list.
		const failing = checks.filter((c) => !c.ok);
		const passing = checks.filter((c) => c.ok);
		const keptFail = failing.slice(-MAX_CONTENT_IDENTITY_CHECKS_SHOWN);
		const remainingSlots = Math.max(0, MAX_CONTENT_IDENTITY_CHECKS_SHOWN - keptFail.length);
		const keptPass = remainingSlots > 0 ? passing.slice(-remainingSlots) : [];
		selected = [...keptFail, ...keptPass].sort((a, b) => a.at - b.at);
	}
	const out = selected.map((c) => `  ${c.ok ? "PASS" : "FAIL"}  ${c.command}${suffix}`);
	const omitted = checks.length - selected.length;
	if (omitted > 0) {
		out.push(`  … +${omitted} more check${omitted === 1 ? "" : "s"}`);
	}
	return out;
}

function resolveFinishWfContentIdentity(
	host: RuntimeHost,
	actor: string,
	actorDept: string,
	targetDir: string,
	landedWfIds: readonly string[],
): ContentIdentityReport | undefined {
	const canonicalTarget = canonicalDir(targetDir);
	const byId = new Map<string, SnapshotCandidate>();

	// 1) Persisted snapshot verification ledgers (survive snapshot drop/eviction).
	for (const ledger of readAllTaskVerifications(host.paths)) {
		const meta = ledger.snapshot;
		if (!meta || !meta.treeSha) continue;
		if (canonicalDir(meta.targetDir) !== canonicalTarget) continue;
		if (actor !== "boss" && meta.owner !== actor && (!actorDept || meta.department !== actorDept)) continue;

		// Only entries confirmed on a clean working tree (`verificationScope === "git_tree"`) may be attributed
		// to the snapshot's Git tree SHA. Dirty or status-unknown runs stay isolated as working-dir-only facts.
		const gitTreeByKey = new Map<string, ContentIdentityCheck>();
		const workingDirByKey = new Map<string, ContentIdentityCheck>();
		for (const entry of ledger.entries) {
			const key = `${entry.relCwd}\0${entry.normalizedCommand}`;
			const bucket = entry.verificationScope === "git_tree" ? gitTreeByKey : workingDirByKey;
			const prev = bucket.get(key);
			if (!prev || entry.at >= prev.at) {
				bucket.set(key, {
					command: entry.command,
					ok: entry.ok,
					exitCode: entry.exitCode,
					at: entry.at,
				});
			}
		}

		const checks = [...gitTreeByKey.values()].sort((a, b) => a.at - b.at);
		const workingDirChecks = [...workingDirByKey.values()].sort((a, b) => a.at - b.at);
		let passed = 0;
		let failed = 0;
		let latestCheck: ContentIdentityCheck | undefined;
		for (const check of checks) {
			if (check.ok) passed += 1;
			else failed += 1;
			if (!latestCheck || check.at >= latestCheck.at) latestCheck = check;
		}
		const latestWorkingDir = workingDirChecks[workingDirChecks.length - 1];
		const verificationStatus: SnapshotCandidate["verificationStatus"] =
			passed > 0 && failed === 0
				? "passed"
				: passed > 0 && failed > 0
					? "partial"
					: failed > 0
						? "failed"
						: "unverified";
		byId.set(ledger.taskId, {
			snapshotId: ledger.taskId,
			treeSha: meta.treeSha,
			targetDir: canonicalTarget,
			owner: meta.owner,
			...(meta.department ? { department: meta.department } : {}),
			inputs: meta.inputs.map((i) => i.id),
			createdAt: latestCheck?.at ?? latestWorkingDir?.at ?? 0,
			verificationStatus,
			checks,
			workingDirChecks,
			passed,
			failed,
			...(verificationStatus === "passed" && latestCheck ? { verifiedCommand: latestCheck.command } : {}),
			...(latestCheck ? { verifiedAt: latestCheck.at } : {}),
		});
	}

	// 2) Live snapshot worktrees (captures unverified snapshots too, and preserves createdAt).
	for (const rec of host.worktrees.worktreeList()) {
		if (!isSnapshotWorktree(rec) || !rec.snapshotMeta?.treeSha) continue;
		const recTarget = canonicalDir(rec.parentPath ?? rec.root);
		if (recTarget !== canonicalTarget) continue;
		if (actor !== "boss" && rec.owner !== actor && (!actorDept || rec.department !== actorDept)) continue;

		const existing = byId.get(rec.taskId);
		if (existing) {
			if (!existing.createdAt) existing.createdAt = rec.createdAt;
		} else {
			byId.set(rec.taskId, {
				snapshotId: rec.taskId,
				treeSha: rec.snapshotMeta.treeSha,
				targetDir: canonicalTarget,
				owner: rec.owner ?? actor,
				...(rec.department ? { department: rec.department } : {}),
				inputs: rec.snapshotMeta.inputs.map((i) => i.id),
				createdAt: rec.createdAt,
				verificationStatus: "unverified",
				checks: [],
				workingDirChecks: [],
				passed: 0,
				failed: 0,
			});
		}
	}

	if (byId.size === 0) return undefined;

	const landedTree = headTreeOf(canonicalTarget);
	const dirtiness = inspectWorkingTreeDirtiness(canonicalTarget);
	const landedSet = new Set(landedWfIds);

	const scored: Array<{
		candidate: SnapshotCandidate;
		exactTree: boolean;
		exactInputs: boolean;
		overlap: number;
		tier: number;
		statusRank: number;
		recency: number;
	}> = [];

	for (const candidate of byId.values()) {
		const exactTree = Boolean(landedTree && candidate.treeSha === landedTree);
		let overlap = 0;
		for (const id of candidate.inputs) {
			if (landedSet.has(id)) overlap += 1;
		}
		if (!exactTree && overlap === 0) continue;

		const exactInputs = candidate.inputs.length === landedSet.size && overlap === landedSet.size;
		const isAllPassed = candidate.verificationStatus === "passed";
		const statusRank =
			candidate.verificationStatus === "passed"
				? 3
				: candidate.verificationStatus === "partial"
					? 2
					: candidate.verificationStatus === "failed"
						? 1
						: 0;
		const tier = isAllPassed
			? exactTree
				? 5
				: exactInputs
					? 4
					: 3
			: exactTree
				? 2
				: exactInputs
					? 1
					: 0;
		scored.push({
			candidate,
			exactTree,
			exactInputs,
			overlap,
			tier,
			statusRank,
			recency: candidate.verifiedAt ?? candidate.createdAt,
		});
	}

	if (scored.length === 0) return undefined;

	scored.sort((a, b) => {
		if (b.tier !== a.tier) return b.tier - a.tier;
		if (b.overlap !== a.overlap) return b.overlap - a.overlap;
		if (b.statusRank !== a.statusRank) return b.statusRank - a.statusRank;
		return b.recency - a.recency;
	});

	const best = scored[0]!;
	const c = best.candidate;
	const contentMatch: ContentIdentityReport["contentMatch"] = !landedTree
		? "unknown"
		: best.exactTree
			? "yes"
			: "no";

	let matchLine = `Content match:     ${contentMatch}`;
	if (contentMatch === "no" && c.inputs.length > 0 && !best.exactInputs) {
		matchLine += ` (snapshot inputs: ${c.inputs.join(", ")}; landed in this call: ${landedWfIds.join(", ")})`;
	}

	const lines = [
		"[CONTENT IDENTITY]",
		`Snapshot:          ${c.snapshotId}`,
		`Snapshot tree:     ${c.treeSha}`,
		`Landed tree:       ${landedTree ?? "unknown"}`,
		matchLine,
	];
	if (c.checks.length > 0) {
		lines.push(`Verification:      ${c.passed} passed · ${c.failed} failed`);
		lines.push(...formatContentIdentityCheckLines(c.checks));
	} else {
		lines.push("Verification:      none recorded on clean Git tree");
	}
	if (c.workingDirChecks.length > 0) {
		lines.push(
			`Working-dir only:  ${c.workingDirChecks.length} check${c.workingDirChecks.length === 1 ? "" : "s"} ran on dirty/unconfirmed working tree (not attributed to Git tree)`,
		);
		lines.push(...formatContentIdentityCheckLines(c.workingDirChecks, "  [working-dir only]"));
	}
	if (!dirtiness.ok) {
		lines.push("Note:              target working tree status unknown (untracked/uncommitted files could not be inspected)");
	} else if (dirtiness.count > 0) {
		lines.push(
			`Note:              target working tree has ${dirtiness.count} untracked/uncommitted file(s) not covered by Git tree SHA`,
		);
	}

	const verification: ContentIdentityVerificationSummary = {
		status: c.verificationStatus,
		passed: c.passed,
		failed: c.failed,
		checks: c.checks,
		...(c.workingDirChecks.length > 0 ? { workingDirChecks: c.workingDirChecks } : {}),
	};

	return {
		snapshotId: c.snapshotId,
		verificationStatus: c.verificationStatus,
		verification,
		...(c.verifiedCommand ? { verifiedCommand: c.verifiedCommand } : {}),
		...(c.verifiedAt ? { verifiedAt: c.verifiedAt } : {}),
		verifiedTree: c.treeSha,
		...(landedTree ? { landedTree } : {}),
		contentMatch,
		...(contentMatch !== "unknown" ? { contentMatches: contentMatch === "yes" } : {}),
		...(dirtiness.ok && dirtiness.count > 0 ? { targetDirtyFiles: dirtiness.count } : {}),
		...(!dirtiness.ok ? { targetDirtyUnknown: true } : {}),
		snapshotInputs: c.inputs,
		landedWfIds: [...landedWfIds],
		summary: lines.join("\n"),
	};
}
