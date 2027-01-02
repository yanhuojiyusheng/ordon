import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, relative } from "node:path";
import {
	MemberPathEscapeError,
	memberDeliverableFile,
	memberDeliverablesDir,
	reportFile,
	sessionFile,
} from "../../project/paths.js";
import { upOf } from "../../prompts/roles.js";
import { resolveMemberModelConfig } from "../../rack/model-spec.js";
import { departmentBy, parentOf } from "../../team/department.js";
import type { Member } from "../../team/types.js";
import { formatIntegrationDriftBlock } from "../acceptance.js";
import { computeIntegrationDrift, computeWorktreeContentFingerprint, resolveTaskDeliveryWorktree } from "../acceptance-runner.js";
import { findOutOfScopePaths, formatWriteScopeEntry } from "../brief.js";
import {
	DELIVERABLE_INLINE_MAX_CHARS,
	deliverableDigest,
	deliverableFileHash,
	extractDeliverableDecisionBrief,
	formatDeliverableReceiptBody,
	listDeliverableVersions,
	normalizeDeliverableFields,
	parseReviewVerdict,
	renderDeliverableBody,
	renderDeliverableDocument,
	resolveReviewVerdict,
	validateDeliverable,
	verifyDeliverableFile,
	writeDeliverableAtomic,
	type DeliverableDecisionBrief,
	type DeliverableFields,
	type DeliverableFileCheck,
	type DeliverableVerdict,
	type ReviewVerdictStatus,
} from "../deliverable.js";
import { nodeRequiresExplicitVerdict } from "../graph-model.js";
import { ownNode, ownWorkflow, readWorkflowLedgerDegraded, readWorkflowLedgerStrict } from "../graph-store.js";
import { validateOutputData } from "../output-schema.js";
import { computeActorReadScope } from "../wf-read-model.js";
import type { TaskDependency } from "../task-deps.js";
import type { NotificationGuard, QueuedFollowUp } from "../followup-batch.js";
import {
	extractExplorerFindingsEvidence,
	extractModulesFromPaths,
	profileStorageOf,
	recordManagerDepartmentOutcome,
	recordMemberTaskCompletion,
} from "../member-profile.js";
import { appendTaskMetric, readTaskMetrics } from "../metrics.js";
import { clipText, redactCommandSecrets, renderReport, summarizeReceipt } from "../report.js";
import type { ReceiptDelivery, ReceiptMeta } from "../runtime-delivery.js";
import type { AssignedTaskRecord, DeliverEvent, ReportEvent, RuntimeHost } from "../runtime-types.js";
import { appendTaskHistory, readTaskHistory } from "../task-history.js";
import { updateTasks } from "../task-journal.js";
import { checkpointSharedWorktreeForStep, workflowStepAwaitingDelivery } from "../worktree-coordinator.js";
import { autoCompleteFinalPlanStep, renderPlanMarkdownSection, settlePlanOnDone, stampPlanEpoch, type TaskPlanSnapshot } from "../task-plan.js";
import { bumpTaskStateRevision } from "../task-store.js";
import { readTaskVerification } from "../verification-store.js";
import type { BufferedReceipt, WaitEventType } from "../wait-barrier.js";
import { replaceBarrierBodies } from "./wait-barriers.js";
import {
	findUnresolvedMergeConflicts,
	formatDeliverWorktreeDiffDetailed,
	inspectStepChangedFilesForWriteScope,
	isDepartmentWorktree,
	isScratchWorktree,
	isSnapshotWorktree,
	pendingGitState,
	type DeliverWorktreeDiffResult,
} from "../worktree.js";

/** Collapse a multi-line verification/blocker text into a single M13-redacted line for compact `[READY]` display. */
export function compactOneLineSummary(raw: string | undefined, maxChars: number): string | undefined {
	if (!raw) return undefined;
	const cleaned = redactCommandSecrets(raw)
		.split(/\r?\n/)
		.map((line) => line.replace(/^\s*[-*•]+\s+/, "").trim())
		.filter(Boolean)
		.join("; ")
		.replace(/\s+/g, " ")
		.trim();
	if (!cleaned) return undefined;
	return clipText(cleaned, maxChars, "…");
}

function summarizeSelfReportFromBrief(
	brief: DeliverableDecisionBrief | undefined,
	fallbackVerification?: string,
): { selfVerifySummary?: string; risksCount?: number; deliverableBrief?: DeliverableDecisionBrief } {
	let selfVerifySummary: string | undefined;
	if (brief?.verification?.length) {
		const parts = brief.verification.slice(0, 3).map((item) => {
			const icon = item.result === "passed" ? "✓" : item.result === "failed" ? "✗" : "·";
			const detail = item.detail ? ` (${item.detail})` : "";
			return `${icon} ${item.name}${detail}`;
		});
		const extra = brief.verification.length > 3 ? ` +${brief.verification.length - 3}` : "";
		selfVerifySummary = clipText(redactCommandSecrets(`${parts.join(" · ")}${extra}`), 160, "…");
	} else {
		selfVerifySummary = compactOneLineSummary(brief?.verificationSummary ?? fallbackVerification, 160);
	}
	const risksCount = (brief?.risks?.length ?? 0) + (brief?.remainingIssues?.length ?? 0);
	return {
		...(selfVerifySummary ? { selfVerifySummary } : {}),
		...(risksCount > 0 ? { risksCount } : {}),
		...(brief ? { deliverableBrief: brief } : {}),
	};
}

function summarizeDeliverableSelfReport(
	fields: DeliverableFields | undefined,
): { selfVerifySummary?: string; risksCount?: number; deliverableBrief?: DeliverableDecisionBrief } {
	if (!fields) return {};
	return summarizeSelfReportFromBrief(extractDeliverableDecisionBrief(fields), fields.verification);
}

/**
 * Same self-report for a task row recovered after a crash: there are no in-memory deliverable fields left,
 * so it is rebuilt from the decision brief persisted on the row at deliver time, keeping the workflow node's
 * `selfVerifySummary` / `risksCount` / `deliverableBrief` identical to the live delivery path.
 */
export function summarizeStoredDeliverableSelfReport(
	rec: Pick<AssignedTaskRecord, "deliverableDecision" | "deliverableVerifySummary">,
): { selfVerifySummary?: string; risksCount?: number; deliverableBrief?: DeliverableDecisionBrief } {
	return summarizeSelfReportFromBrief(rec.deliverableDecision, rec.deliverableVerifySummary);
}

/**
 * Apply a review task's verdict to its subject row. Shared by live review submission and crash recovery so both write
 * the same version-guarded verdict shape (a verdict for an older subject deliverable never overwrites a newer one).
 */
export function applyReviewVerdictToSubject(input: {
	tasks: Map<string, AssignedTaskRecord>;
	reviewRec: AssignedTaskRecord;
	verdictSource: string;
	explicitVerdict?: DeliverableVerdict;
	reviewerLabel: string;
	reviewerGeneration: number;
	reportPath?: string;
	at?: number;
}): ReviewVerdictStatus {
	const status = resolveReviewVerdict(input.verdictSource, input.explicitVerdict);
	const subjectRec = input.reviewRec.reviewOf ? input.tasks.get(input.reviewRec.reviewOf) : undefined;
	if (!subjectRec) return status;
	// An explicit `reviewOfVersion` (including 0 = the pre-deliverable submission) pins the reviewed version: once the
	// subject has delivered a newer version the verdict is stale and must never be stamped onto it. Only legacy rows
	// without the field keep the permissive fallback onto the subject's current version.
	const reviewedVer = input.reviewRec.reviewOfVersion;
	const currentSubjectVer = subjectRec.deliverableVersion ?? 0;
	if (reviewedVer !== undefined && currentSubjectVer > reviewedVer) return status;
	const verdictSummary = compactOneLineSummary(input.verdictSource, 90);
	const at = input.at ?? Date.now();
	subjectRec.reviewVerdict = {
		status,
		reviewer: input.reviewRec.target,
		reviewerLabel: input.reviewerLabel,
		reviewerGeneration: input.reviewerGeneration,
		reviewTaskId: input.reviewRec.taskId,
		...(currentSubjectVer >= 1
			? { forVersion: currentSubjectVer }
			: (reviewedVer ?? 0) >= 1
				? { forVersion: reviewedVer ?? 0 }
				: {}),
		...(verdictSummary ? { summary: verdictSummary } : {}),
		...(input.reportPath ? { reportPath: input.reportPath } : {}),
		at,
	};
	subjectRec.reviewFinishedAt = at;
	bumpTaskStateRevision(subjectRec);
	return status;
}

/** In-lock result of the delivery registration: only `registered` means "in-lock, the sender really owned it and it is on disk". */
// The success value only carries routing fields: the in-lock record's routing info (assigner/department) is not copied wholesale.
type DoneRegistration =
	| { registered: false }
	| {
			registered: true;
			/** An identical body was already committed: nothing was written and the committed version is replayed. */
			replayed?: boolean;
			record: {
				assigner: string;
				assignerDepartment?: string;
				deliverableVersion?: number;
				deliverablePath?: string;
				stateRevision?: number;
				reworkCount?: number;
				reviewOf?: string;
				reviewVerdictStatus?: ReviewVerdictStatus;
				workflowId?: string;
				workflowNodeId?: string;
				workflowNodeKind?: "work" | "gate" | "eval";
				worktreeId?: string;
			};
	  };

export type DeliverClosureMode = "explorer" | "workflow_step" | "linked_review" | "pending_review";

/** The observable outcome of `deliver`: `ok` only once the deliverable file **and** the ledger pointer are committed. */
export type DeliverOutcome =
	| {
			ok: true;
			version: number;
			bodyChars: number;
			inline: boolean;
			renumbered: boolean;
			/** How this delivered task closes on the host so the member's `deliver` receipt matches v3 runtime semantics. */
			closureMode?: DeliverClosureMode;
			/** The identical deliverable was already committed: the committed version is replayed and nothing was written. */
			replayed?: boolean;
			expectedVersion?: number;
	  }
	| { ok: false; text: string; version?: number };

export interface SubmissionHooks {
	deliverBarrierRelease(
		entry: { owner: string; text: string | undefined; collected: readonly BufferedReceipt[] },
		taskId: string,
	): ReceiptDelivery;
	announceToBoss(text: string, urgent: boolean, meta?: ReceiptMeta): boolean;
	deliverReceipt(route: string, text: string, meta?: ReceiptMeta): ReceiptDelivery;
	evictStaleNotificationsForTask(taskId: string): number;
	deliverSuperiorFollowUp(owner: string, item: QueuedFollowUp): void;
	filterLiveBarrierReceipts(
		owner: string,
		collected: readonly BufferedReceipt[],
	): { live: BufferedReceipt[]; dropped: BufferedReceipt[] };
	barrierReceiptsDone(collected: readonly BufferedReceipt[]): { taskId: string; version: number }[];
	filterLiveNotifications(
		owner: string,
		items: readonly QueuedFollowUp[],
	): { live: QueuedFollowUp[]; dropped: QueuedFollowUp[] };
	markReceiptsDoneFor(items: readonly QueuedFollowUp[]): void;
	/** Manager idle coalesce window (`idleCoalesceMs`; 0 = disabled), never the boss-facing `config.notifyCoalesceMs`. */
	coalesceConfig(): { delayMs: number; maxWaitMs: number };
	scheduleIdleSteerFlush(owner: string): void;
	decorateOutboundPayload(
		owner: string,
		payload: string,
	): { text: string; commit: () => void; release: () => void; footer: string };
}

/**
 * A member directory that resolves outside `members/` must degrade, never abort a delivery: fall back to the
 * team-level file and record the reason as a warning.
 */
function safeReportPath(
	host: RuntimeHost,
	taskId: string,
	owner: string,
	generation: number,
	recordedSessionFile?: string,
): string {
	try {
		return reportFile(host.paths, taskId, owner, generation, recordedSessionFile);
	} catch (error) {
		if (!(error instanceof MemberPathEscapeError)) throw error;
		host.onWarning(
			`member "${owner}" directory resolves outside the members root; task ${taskId} report fell back to the team-level path`,
		);
		return reportFile(host.paths, taskId);
	}
}

/** The deliverable directory, or `undefined` when the member directory escapes `members/` (caller warns). */
function safeMemberDeliverablesDir(
	host: RuntimeHost,
	owner: string,
	taskId: string,
	generation: number,
	recordedSessionFile?: string,
): string | undefined {
	try {
		return memberDeliverablesDir(host.paths, owner, generation, recordedSessionFile);
	} catch (error) {
		if (!(error instanceof MemberPathEscapeError)) throw error;
		host.onWarning(
			`member "${owner}" directory resolves outside the members root; task ${taskId} deliverable fell back to the team-level report`,
		);
		return undefined;
	}
}

/** Clear the durable "receipt not routed" marker once the superior's receipt really left this process (best effort: a lost clear costs at most one extra notice on replay). */
export function markDeliverableReceiptDoneForHost(host: RuntimeHost, taskId: string, version?: number): void {
	// A receipt that already left this process must never stay pending, even while the host is closing: the next start would otherwise
	// announce the same submission a second time. The mutation is skipped only when the ledger is already unwritable (the catch below).
	try {
		host.mutateAssignedTasks((tasks, markDirty): { cleared: boolean } => {
			const rec = tasks.get(taskId);
			if (!rec || rec.deliverableReceiptPending !== true) return { cleared: false };
			if (version !== undefined && rec.deliverableVersion !== version) return { cleared: false };
			delete rec.deliverableReceiptPending;
			markDirty();
			return { cleared: true };
		});
	} catch {
		// A marker that cannot be cleared only weakens the recovery path; it must never block the delivery itself.
	}
}

export function deliverDeliverableForHost(
	host: RuntimeHost,
	hooks: SubmissionHooks,
	sender: Member,
	event: DeliverEvent,
): DeliverOutcome {
	// Refuse formal delivery while the member still owns an in-flight (`queued` or `running`) `bg_task`:
	// delivering before background checks/builds finish risks mutating the worktree after downstream takeover.
	const activeBgIds = host.runningBgTaskIdsOf(sender.name);
	if (activeBgIds.length > 0) {
		const summaries = host.runningBgTasksOf(sender.name);
		const desc = summaries
			.map((t) => `${t.id} [${t.status ?? "running"}${t.queuePosition !== undefined ? ` #${t.queuePosition}` : ""}]`)
			.join(", ");
		const idsJson = JSON.stringify(activeBgIds);
		return {
			ok: false,
			text: `Deliverable refused: you still have active background task(s) (${desc || activeBgIds.join(", ")}). Wait for completion with wait({ targets: ${idsJson} }) or cancel with bg_task({ action: "cancel" }) before delivering.`,
		};
	}
	const safeFields = normalizeDeliverableFields(event.fields);
	// Enforce node-level `outputSchema` contract before persisting the deliverable so schema mismatches
	// are rejected immediately in the member's own turn (zero wasted superior round-trips).
	if (event.taskId) {
		host.reloadAssignedTasks();
		const targetTask = host.assignedTasks.get(event.taskId);
		if (targetTask?.workflowId && targetTask.workflowNodeId) {
			const wfRead = readWorkflowLedgerDegraded(host.paths);
			const wf = wfRead.ok ? ownWorkflow(wfRead.ledger, targetTask.workflowId) : undefined;
			const nodeSchema = wf ? ownNode(wf, targetTask.workflowNodeId)?.outputSchema : undefined;
			if (nodeSchema) {
				const checked = validateOutputData(nodeSchema, safeFields.data);
				if (!checked.ok) {
					return {
						ok: false,
						text: `Deliverable refused: \`data\` failed [OUTPUT SCHEMA] validation for ${targetTask.workflowId}/${targetTask.workflowNodeId}:\n- ${checked.errors.join("\n- ")}\nFix \`data\` and call deliver again.`,
					};
				}
			}
		}
	}
	const safeBody = renderDeliverableBody(safeFields);
	const sink: { value?: DeliverOutcome } = {};
	deliverReportForHost(
		host,
		hooks,
		sender,
		{
			kind: "report",
			generation: event.generation,
			text: safeBody,
			escalate: false,
			reportKind: "done",
			taskId: event.taskId,
		},
		{
			fields: safeFields,
			body: safeBody,
			...(event.expectedVersion !== undefined ? { expectedVersion: event.expectedVersion } : {}),
		},
		sink,
	);
	return (
		sink.value ?? {
			ok: false,
			text: `Deliverable for task ${event.taskId} was not recorded (the ledger row is unreadable or gone); nothing was persisted — re-check the task and call deliver again.`,
		}
	);
}

export function deliverReportForHost(
	host: RuntimeHost,
	hooks: SubmissionHooks,
	sender: Member,
	event: ReportEvent,
	deliverable?: { fields: DeliverableFields; body: string; expectedVersion?: number },
	outcome?: { value?: DeliverOutcome },
): void {
	const isProgress = event.reportKind === "progress";
	const isDone = event.reportKind === "done";
	const from = sender.codename;
	const dept = sender.department;
	const parentDept = dept ? parentOf(host.team, dept) : undefined;

	const roleCanAlwaysEscalate = sender.role === "reviewer";
	const workerCriticalEscalate =
		event.escalate &&
		(sender.role === "worker" || sender.role === "explorer") &&
		event.severity === "critical" &&
		Boolean(event.reason?.trim());
	const subManagerCriticalEscalate =
		event.escalate &&
		sender.role === "manager" &&
		Boolean(parentDept) &&
		event.severity === "critical" &&
		Boolean(event.reason?.trim());
	const criticalEscalate = workerCriticalEscalate || subManagerCriticalEscalate;
	const escalate = event.escalate && (roleCanAlwaysEscalate || criticalEscalate);

	// `urgent` only decides "steer-interrupt the boss turn when no barrier is present", reusing the existing rule (failure/blocked/completion all steer);
	// stage progress is never urgent — even an escalated progress does not interrupt a wait-all barrier.
	// Whether a completion receipt enters the barrier buffer is decided separately by `settlesTask` / `deferrable`, independently:
	// an escalated done gets `deferrable: isDone && !escalate` = false and lands in the urgent branch, steering immediately even if unclaimed.
	const urgent = !isProgress;

	// Pre-reload snapshot: only if this task was originally assigned to the sender may this routing be reused as a fallback once the row is gone from disk.
	const priorLinkedTask = event.taskId ? host.assignedTasks.get(event.taskId) : undefined;
	host.reloadAssignedTasks();
	const linkedTask = event.taskId ? host.assignedTasks.get(event.taskId) : undefined;
	const taskMatchesSender = Boolean(linkedTask && linkedTask.target === sender.name);
	// Stale fallback: the row is gone from disk && the snapshot really belonged to the sender (same target).
	const staleOwnedTask = isDone && event.taskId && !linkedTask && priorLinkedTask?.target === sender.name ? priorLinkedTask : undefined;
	const routeTask = linkedTask ?? staleOwnedTask;
	// The routing snapshot obtained when the in-lock registration succeeded: routing/settlement after registration only trusts it,
	// never the pre-reload snapshot nor a re-read of shared memory. Non-empty means "registered / settled".
	let registeredRecord: Extract<DoneRegistration, { registered: true }>["record"] | undefined;
	// Why not registered: the ledger was not persisted (busy|read|write|callback) or the callback wrote nothing (no-op).
	let unregisteredReason: string | undefined;
	const isExplorerDone = isDone && sender.role === "explorer";
	const senderGen = sender.generation ?? 1;
	let deliverableWriteError: string | undefined;
	let workflowStepDeliverableWriteFailure = false;
	let writtenDeliverablePath: string | undefined;
	let attemptedDeliverableVersion: number | undefined;
	let replayedDeliverableVersion: number | undefined;
	let replayedDeliverablePath: string | undefined;
	let replayedAssigner: string | undefined;
	let replayedReceiptPending = false;
	let replayedReceiptPendingVersion: number | undefined;
	let replayedWorkflowId: string | undefined;
	let replayedWorkflowNodeId: string | undefined;
	// Fail-closed refusal: set when the deliverable must NOT be recorded at all (stale generation, orphan/stale version, persistence failure).
	let deliverableRefusal: { text: string; version?: number } | undefined;
	let cachedDeliverDiff: DeliverWorktreeDiffResult | undefined;
	let standaloneAutoClosedTask = false;
	let standaloneAutoCloseAssigner = "boss";
	// done + taskId always goes through registration: if that row was closed/reassigned on disk it must still reach the callback to be caught (no-op);
	// "I cannot see this row locally" must not skip registration and send the receipt out as already accepted.
	if (isDone && event.taskId) {
		const doneTaskId = event.taskId;
		const wtLookupId = routeTask?.worktreeId ?? doneTaskId;
		const preDelivery = !isExplorerDone ? resolveTaskDeliveryWorktree(host, wtLookupId, sender.name) : undefined;
		const preIsolatedWt = !isExplorerDone ? host.worktreeOf(wtLookupId) : undefined;
		// Only inspect local worktree diffs when the isolated checkout directory actually exists on disk;
		// a vanished worktree directory is handled fail-closed downstream by `settleQuiescence`, `launchRun`, and `finish_wf`.
		const hasPreIsolatedWt = Boolean(
			preIsolatedWt && !isDepartmentWorktree(preIsolatedWt) && existsSync(preIsolatedWt.path),
		);
		// Inspect child worktrees hanging off an inherited parent pipeline worktree strictly outside `withStateLock`.
		const preDependentWorktrees =
			sender.role === "manager" && !routeTask?.readOnly && hasPreIsolatedWt && preIsolatedWt
				? host.worktrees
						.dependentWorktrees(preIsolatedWt.taskId)
						.filter((w) => !isScratchWorktree(w) && !isSnapshotWorktree(w))
				: [];
		// Best-effort git diff + net stat computed strictly outside `withStateLock`, reused for both the receipt preview and cached ledger stat.
		const preDeliverDiff = hasPreIsolatedWt ? formatDeliverWorktreeDiffDetailed(preIsolatedWt!) : undefined;
		// For shared pipeline worktrees, validate `writeScope` incrementally against `worktreeStartCommit` so sequential
		// writers (`writeA -> writeB`) are only judged on the files changed by THIS step, never prior steps.
		// During an in-progress sync merge (`MERGE_HEAD`), exclude cleanly auto-merged upstream files from blame.
		const prePendingSyncMerge = hasPreIsolatedWt && preIsolatedWt ? pendingGitState(preIsolatedWt.path)?.kind === "merge" : false;
		const preUnresolvedMergeConflicts =
			prePendingSyncMerge && preIsolatedWt && !routeTask?.readOnly
				? findUnresolvedMergeConflicts(preIsolatedWt.path).unresolvedFiles
				: [];
		const stepWriteScopeCheck =
			hasPreIsolatedWt && preIsolatedWt && !routeTask?.readOnly
				? inspectStepChangedFilesForWriteScope(preIsolatedWt.path, routeTask?.worktreeStartCommit, {
						...(preIsolatedWt.base ? { upstreamBaseBranch: preIsolatedWt.base } : {}),
						rootDir: preIsolatedWt.root || host.cwd,
					})
				: undefined;
		// Delivery stats for a department manager come from its actual department worktree (it has no isolated task worktree),
		// while writeScope enforcement and the inline receipt diff stay bound to isolated task worktrees only.
		const preDeliverStatsDiff =
			preDeliverDiff ?? (preDelivery?.record ? formatDeliverWorktreeDiffDetailed(preDelivery.record) : undefined);
		cachedDeliverDiff = preDeliverStatsDiff;
		const preDeliverCachedVerify = (() => {
			try {
				const store = readTaskVerification(host.paths, doneTaskId);
				if (store.entries.length === 0) return undefined;
				// Only verification of the exact delivered worktree content counts: entries recorded before later edits are stale,
				// and failures on an older fingerprint must not poison the verdict once the current content passed.
				const deliveryRoot = preDelivery?.root ?? host.cwd;
				const liveFingerprint = computeWorktreeContentFingerprint(deliveryRoot);
				if (!liveFingerprint) return undefined;
				// Latest run per (relCwd, normalizedCommand) among entries matching the delivered content fingerprint.
				const latestByCommand = new Map<string, { ok: boolean; at: number }>();
				for (const entry of store.entries) {
					if (entry.fingerprint !== liveFingerprint) continue;
					const key = `${entry.relCwd}\u0000${entry.normalizedCommand}`;
					const prior = latestByCommand.get(key);
					if (!prior || entry.at >= prior.at) latestByCommand.set(key, { ok: entry.ok, at: entry.at });
				}
				if (latestByCommand.size === 0) return undefined;
				return [...latestByCommand.values()].every((e) => e.ok);
			} catch {
				return undefined;
			}
		})();
		let closedAutoSnapshot:
			| {
					assigner: string;
					assignerLabel: string;
					assignerDepartment?: string;
					title?: string;
					parentTaskId?: string;
					rootTaskId?: string;
					reviewOf?: string;
					followUpOf?: string;
					findingRef?: string;
					independent?: boolean;
					readOnly?: boolean;
					reviewVerdict?: ReviewVerdictStatus;
					firstCheckPassed?: boolean;
					text: string;
					reportPath?: string;
					deliverableVersion?: number;
					deliverablePath?: string;
					deliverableVerdict?: DeliverableVerdict;
					reworkCount: number;
					briefFiles?: string[];
					touchedFiles?: string[];
					plan?: TaskPlanSnapshot;
					planAutoClosedSteps?: number;
					dependsOn?: TaskDependency[];
					createdAt: number;
					dependenciesSatisfiedAt?: number;
					startedAt?: number;
			  }
			| undefined;
		let autoClosedHistory: Parameters<typeof appendTaskHistory>[1] | undefined;
		const mutation = host.mutateAssignedTasks(
			(tasks, markDirty): DoneRegistration => {
				const rec = tasks.get(doneTaskId);
				// no-op (row gone from disk / target mismatch): nothing was written, so it must never count as "registered".
				if (!rec || rec.target !== sender.name) return { registered: false };
				// A rehired name is a different person: the new generation must not bind or overwrite the predecessor's pending_review row
				// (the earlier deliverable stays where it is, and the superior keeps the ability to accept it by task id).
				if (rec.generation !== undefined && rec.generation !== senderGen) {
					deliverableRefusal = {
						text: `Refused: task ${doneTaskId} belongs to generation ${rec.generation} of ${sender.name}, not your generation ${senderGen}; a rehired generation may not deliver or bind its predecessor's task. Your superior can still accept that earlier deliverable by task id.`,
					};
					return { registered: false };
				}
				deliverableWriteError = undefined;
				workflowStepDeliverableWriteFailure = false;
				writtenDeliverablePath = undefined;
				attemptedDeliverableVersion = undefined;
				const fallbackReportPath = safeReportPath(host, doneTaskId, sender.name, senderGen, sender.sessionFile);
				// Order is authoritative version -> persist the file -> move the ledger pointer. A refusal in the first two steps records nothing at all
				// (no ledger change, no receipt to the superior), and only then is the member told "Delivered vN".
				let committed: { version: number; path: string; digest: string; fileHash: string } | undefined;
				if (deliverable) {
					if (host.closing) {
						deliverableRefusal = {
							text: `Refused: the host is shutting down, so the deliverable for task ${doneTaskId} was not persisted; nothing was recorded.`,
						};
						return { registered: false };
					}
					// The whole version allocation -> persist -> pointer move runs under one guard: a blocked/rootless deliverables directory is a
					// persistence failure exactly like EACCES on the file itself (fallback receipt, no version claimed), not a lost delivery.
					try {
						const delDir = safeMemberDeliverablesDir(host, sender.name, doneTaskId, senderGen, sender.sessionFile);
						if (!delDir) {
							// A member directory that resolves outside the members root is never a write target: fail exactly like a persistence failure
							// (fallback receipt, no version claimed) so the body still reaches the superior.
							throw new Error(`member "${sender.name}" directory resolves outside the members root`);
						}
						const existingVersions = listDeliverableVersions(delDir, doneTaskId);
						// Every entry occupies its version (allocation), but only a real file can be the previous deliverable (baseline): a directory or
						// a dangling symlink squatting on `v2` must not be cited as "supersedes v2" in the document.
						const lastEntryOnDisk = existingVersions.at(-1);
						const lastFileOnDisk = existingVersions.filter((entry) => entry.isFile).at(-1);
						const prevVersion = Math.max(rec.deliverableVersion ?? 0, lastEntryOnDisk?.version ?? 0);
						const delVersion = prevVersion + 1;
						attemptedDeliverableVersion = delVersion;
						// Durable idempotency: the ledger already committed a deliverable with the same content digest and the member's `expectedVersion` sits
						// at or behind that version — the signature of a retry made from a stale `[TASKS]` view after an "outcome unknown" cancellation. Replay the
						// committed version: no file, no ledger write, no second receipt. A rework or a deliberate next submission changes the body or fields
						// (or carries the next `expectedVersion`), so it never matches here.
						const digest = deliverableDigest(deliverable.fields, deliverable.body);
						const committedVersion = rec.deliverableVersion ?? 0;
						const expected = deliverable.expectedVersion;
						// A committed version is only replayable while its file still *is* the committed deliverable: `statSync` follow a link, so a symlink
						// pointing at any regular file (inside or outside the member's directory) and a same-named file whose content was replaced both
						// looked "intact" and answered "Delivered vN" for a deliverable nobody could read back. Verification therefore uses `lstat`
						// (regular file, no link), resolves the directory (an escaping link is rejected) and reads the embedded content digest.
						const pointerCheck: DeliverableFileCheck = rec.deliverablePath
							? verifyDeliverableFile(rec.deliverablePath, { membersRoot: host.paths.members, taskId: doneTaskId, version: committedVersion })
							: { ok: false, reason: "has no recorded path" };
						// A legacy row with no recorded content digest is never replayed from the file's own Digest line: that line is self-asserted and survives a body
						// rewrite, so only a ledger-recorded digest can prove the retry is the committed submission.
						const committedDigest = rec.deliverableDigest;
						// The retry of an already-committed submission is recognized by content within the retry shape: the same digest *and* an
						// `expectedVersion` at or behind the committed version (or no `expectedVersion` at all). A submission naming the next version is a
						// deliberate new round even when its content is byte-identical, so it never takes the replay branch.
						const retryShaped = expected === undefined || expected <= committedVersion;
						// The pointer must also still *carry* the committed content: a file replaced in place (same name, different bytes) has to be
						// refused, because "Delivered vN" would point the superior at content nobody submitted.
						const pointerTampered =
							rec.deliverableDigest !== undefined &&
							pointerCheck.ok &&
							(pointerCheck.fileHash !== rec.deliverableFileHash ||
								(pointerCheck.digest !== undefined && pointerCheck.digest !== rec.deliverableDigest));
						if (committedVersion >= 1 && committedDigest !== undefined && committedDigest === digest && retryShaped) {
							if (pointerTampered) {
								deliverableRefusal = {
									text: `Refused: the ledger records v${committedVersion} as committed for task ${doneTaskId}, but its file ${relative(host.paths.projectRoot, rec.deliverablePath ?? "")} no longer carries the committed content (the file's digest differs from the recorded one), so this retry cannot be verified as an already-committed submission; nothing was recorded — call get_wf to refresh the task, then deliver again so the version is persisted.`,
								};
								return { registered: false };
							}
							if (!pointerCheck.ok) {
								deliverableRefusal = {
									text: `Refused: the ledger records v${committedVersion} as committed for task ${doneTaskId} but its file ${rec.deliverablePath ? relative(host.paths.projectRoot, rec.deliverablePath) : "(no recorded path)"} ${pointerCheck.ok ? "" : pointerCheck.reason}, so this retry cannot be verified as an already-committed submission; nothing was recorded — call get_wf to refresh the task, then deliver again so the version is persisted.`,
								};
								return { registered: false };
							}
							replayedDeliverableVersion = committedVersion;
							replayedDeliverablePath = rec.deliverablePath;
							replayedAssigner = rec.assigner;
							// The superior may never have been notified: the process can exit between the ledger commit and the receipt. The replay is the
							// only remaining delivery chance; the marker is only cleared *after* the recovered receipt really went out.
							replayedReceiptPending = rec.deliverableReceiptPending === true;
							replayedReceiptPendingVersion = committedVersion;
							replayedWorkflowId = rec.workflowId;
							replayedWorkflowNodeId = rec.workflowNodeId;
							attemptedDeliverableVersion = undefined;
							return {
								registered: true,
								replayed: true,
								record: {
									assigner: rec.assigner,
									assignerDepartment: rec.assignerDepartment,
									deliverableVersion: committedVersion,
									...(rec.deliverablePath ? { deliverablePath: rec.deliverablePath } : {}),
									...(rec.stateRevision !== undefined ? { stateRevision: rec.stateRevision } : {}),
									reworkCount: rec.reworkCount ?? 0,
									...(rec.reviewOf ? { reviewOf: rec.reviewOf } : {}),
									...(rec.workflowId ? { workflowId: rec.workflowId } : {}),
									...(rec.workflowNodeId ? { workflowNodeId: rec.workflowNodeId } : {}),
									...(rec.workflowNodeKind ? { workflowNodeKind: rec.workflowNodeKind } : {}),
									...(rec.worktreeId ? { worktreeId: rec.worktreeId } : {}),
								},
							};
						}
						// A retry from a stale view is unverifiable whenever its body cannot be shown to be the committed one: the pointer file is gone
						// or replaced, or the ledger row predates content digests and its file carries none. Such a retry is refused instead of silently
						// allocating a duplicate version; a submission with `expectedVersion` at the *next* version stays a legitimate new round.
						if (committedVersion >= 1 && retryShaped) {
							const why = pointerCheck.ok
								? rec.deliverableDigest === undefined
									? "that ledger row carries no content digest, so this retry cannot be verified as the same submission"
									: "this body differs from the committed version and the submission does not request a newer version, so it looks like a stale retry of another version"
								: `its file ${pointerCheck.reason}, so this retry cannot be verified as an already-committed submission`;
							deliverableRefusal = {
								text: `Refused: task ${doneTaskId} already has v${committedVersion} committed, but ${why}; nothing was recorded — call get_wf to confirm the committed version, then deliver again: resending the identical committed body is an idempotent retry, while a revised deliverable with \`reworkResponse\` (required for a revised v2+ submission) is submitted as the next version v${committedVersion + 1}.`,
							};
							return { registered: false };
						}
						// Fail-closed: if the isolated worktree sits in an in-progress sync merge (`MERGE_HEAD`) and still has
						// unresolved conflict markers in unmerged files, refuse `deliver` before recording anything so the member
						// finishes conflict resolution first (Host completes the merge commit automatically on a clean deliver).
						if (preUnresolvedMergeConflicts.length > 0) {
							const preview =
								preUnresolvedMergeConflicts.length <= 8
									? preUnresolvedMergeConflicts.join(", ")
									: `${preUnresolvedMergeConflicts.slice(0, 8).join(", ")} (+${preUnresolvedMergeConflicts.length - 8} more)`;
							deliverableRefusal = {
								text: `Refused: worktree for task ${doneTaskId} still has unresolved sync merge conflict markers (<<<<<<< / ======= / >>>>>>>) in: ${preview}. Resolve all conflict markers and re-verify before calling deliver.`,
							};
							return { registered: false };
						}
						// Enforce declared `writeScope` against the isolated worktree's real modified/untracked files before allocating/writing the deliverable:
						// catches out-of-scope edits made through bash (`sed -i`, `cp`, redirects, `git add` during sync merges) and fails closed if git inspection errors.
						if (rec.brief?.writeScope?.length && hasPreIsolatedWt && !rec.readOnly) {
							if (!stepWriteScopeCheck || !stepWriteScopeCheck.ok) {
								deliverableRefusal = {
									text: `Refused: task ${doneTaskId} enforces writeScope, but changed files in the isolated worktree could not be verified (${stepWriteScopeCheck?.reason ?? "worktree inspection failed"}). Fix the git state and call deliver again.`,
								};
								return { registered: false };
							}
							const outOfScope = findOutOfScopePaths(stepWriteScopeCheck.files, rec.brief.writeScope);
							if (outOfScope.length > 0) {
								const previewFiles =
									outOfScope.length <= 8
										? outOfScope.join(", ")
										: `${outOfScope.slice(0, 8).join(", ")} (+${outOfScope.length - 8} more)`;
								const formattedScope = rec.brief.writeScope.map(formatWriteScopeEntry).filter(Boolean);
								const previewScope =
									formattedScope.length <= 6
										? formattedScope.join(", ")
										: `${formattedScope.slice(0, 6).join(", ")} (+${formattedScope.length - 6} more)`;
								deliverableRefusal = {
									text: `Refused: task ${doneTaskId} restricts repository edits to writeScope (${previewScope}), but your isolated worktree modified file(s) outside writeScope: ${previewFiles}. Revert those out-of-scope edits before calling deliver, or call report({ kind: "blocker", ... }) to ask your superior to expand writeScope via update_wf.`,
								};
								return { registered: false };
							}
						}
						// A sitting manager must settle or cancel open workflows in its own department before delivering its
						// non-read-only delegated mission (preventing premature upward handoff while subordinate pipelines
						// still have running `{ run }` gates, awaiting_settlement worktrees, or blocked steps).
						if (sender.role === "manager" && !rec.readOnly) {
							const mgrScope = computeActorReadScope(host.team, sender.name, "manager");
							let liveWfLedger: ReturnType<typeof readWorkflowLedgerStrict>;
							try {
								liveWfLedger = readWorkflowLedgerStrict(host.paths);
							} catch (error) {
								deliverableRefusal = {
									text: `Refused: cannot verify subordinate department workflows before delivering task ${doneTaskId} because workflows.json is unreadable (${error instanceof Error ? error.message : String(error)}).`,
								};
								return { registered: false };
							}
							const openSubWorkflows = Object.values(liveWfLedger.workflows).filter(
								(wf) =>
									wf.id !== rec.workflowId &&
									(wf.status === "running" || wf.status === "awaiting_settlement" || wf.status === "blocked") &&
									mgrScope.canOwnWorkflow(wf),
							);
							if (openSubWorkflows.length > 0) {
								const preview = openSubWorkflows
									.slice(0, 5)
									.map((wf) => `${wf.id}(${wf.status})`)
									.join(", ");
								const extra = openSubWorkflows.length > 5 ? ` (+${openSubWorkflows.length - 5} more)` : "";
								deliverableRefusal = {
									text: `Refused: cannot deliver task ${doneTaskId} while ${openSubWorkflows.length} department workflow(s) remain open: ${preview}${extra}. Wait for running workflows and settle (finish_wf) or cancel them first.`,
								};
								return { registered: false };
							}
							if (preDependentWorktrees.length > 0) {
								const preview = preDependentWorktrees
									.slice(0, 5)
									.map((w) => w.taskId)
									.join(", ");
								const extra = preDependentWorktrees.length > 5 ? ` (+${preDependentWorktrees.length - 5} more)` : "";
								deliverableRefusal = {
									text: `Refused: cannot deliver task ${doneTaskId} while ${preDependentWorktrees.length} child worktree(s) still depend on pipeline worktree ${preIsolatedWt?.taskId}: ${preview}${extra}. Merge (finish_wf({ merge: true })) or drop them first.`,
								};
								return { registered: false };
							}
						}
						// The member's `expectedVersion` can be stale (a sibling front end bumped the version, a crash orphaned a file on disk, or `[TASKS]`
						// was built from an older ledger): the rework/renumber rules are decided by the **authoritative** version, not by the member's copy.
						// A rework submission is decided by the **commit history** (or an already-reported `pending_review` row), never by the allocated number:
						// a leftover file from an interrupted attempt can push a first-ever submission to v2, which must not be mistaken for a second round that owes a `reworkResponse`,
						// while a task already reported done into `pending_review` must not be overwritten without an explicit `reworkResponse`.
						let requireVerdict = rec.requireVerdict === true;
						if (!requireVerdict && rec.workflowId && rec.workflowNodeId) {
							const wfRead = readWorkflowLedgerDegraded(host.paths);
							const liveWf = wfRead.ok ? ownWorkflow(wfRead.ledger, rec.workflowId) : undefined;
							const liveNode =
								liveWf && Object.prototype.hasOwnProperty.call(liveWf.nodes, rec.workflowNodeId)
									? liveWf.nodes[rec.workflowNodeId]
									: undefined;
							if (liveWf && liveNode && nodeRequiresExplicitVerdict(liveWf, liveNode)) {
								requireVerdict = true;
							}
						}
						const recheck = validateDeliverable(deliverable.fields, {
							version: delVersion,
							requireReworkResponse:
								committedVersion >= 1 ||
								(rec.reworkCount ?? 0) > 0 ||
								(rec.state === "pending_review" && rec.reportedDone === true),
							requireVerdict,
						});
						if (!recheck.ok) {
							const staleExpected = deliverable.expectedVersion !== undefined && deliverable.expectedVersion !== delVersion;
							const versionNote = staleExpected
								? committedVersion >= 1
									? `; your expectedVersion v${deliverable.expectedVersion} was stale, the authoritative version is v${delVersion}`
									: `; v${delVersion - 1} on disk is already occupied (a leftover file from an earlier attempt or another writer) while the ledger records no committed deliverable, so the next free version is v${delVersion} and this is still a first submission`
								: "";
							deliverableRefusal = {
								text: `Refused: ${recheck.error} Nothing was recorded (the ledger still points at v${committedVersion}${lastEntryOnDisk ? `, the newest entry on disk is v${lastEntryOnDisk.version}` : ""}${versionNote}), so call deliver again with the corrected fields.`,
								version: delVersion,
							};
							return { registered: false };
						}
						const delPath = memberDeliverableFile(host.paths, sender.name, doneTaskId, delVersion, senderGen, sender.sessionFile);
						const hasLedgerPrev =
							rec.deliverableVersion !== undefined && rec.deliverableVersion >= 1 && Boolean(rec.deliverablePath && existsSync(rec.deliverablePath));
						const previousVersion = hasLedgerPrev ? rec.deliverableVersion : lastFileOnDisk?.version;
						const previousPath = hasLedgerPrev ? rec.deliverablePath : lastFileOnDisk?.file;
						const wt = host.worktreeOf(rec.worktreeId ?? doneTaskId);
						// Pure computation before write: if deliverable persistence fails or is refused below, `rec.plan` stays untouched.
						const deliveredPlan = autoCompleteFinalPlanStep(rec.plan);
						const planMd = renderPlanMarkdownSection(deliveredPlan);
						const doc = renderDeliverableDocument(deliverable.fields, {
							taskId: doneTaskId,
							title: rec.title,
							version: delVersion,
							...(previousVersion !== undefined ? { previousVersion } : {}),
							...(previousPath ? { previousPath: relative(host.paths.projectRoot, previousPath) } : {}),
							authorName: sender.name,
							authorCodename: sender.codename,
							authorRole: sender.role,
							...(wt?.branch || rec.worktreeBranch ? { worktreeBranch: wt?.branch ?? rec.worktreeBranch } : {}),
							...(wt?.path ? { worktreePath: wt.path } : {}),
							...(planMd ? { planMarkdown: planMd } : {}),
							digest,
						});
						// Exclusive create: an existing orphan at this version or a concurrent writer's file is never overwritten, and only a file this run
						// really created is recorded as rollback-ownable (`writtenDeliverablePath`).
						writeDeliverableAtomic(delPath, doc, { exclusive: true });
						writtenDeliverablePath = delPath;
						const writtenHash = deliverableFileHash(delPath);
						// The ledger's whole-file hash is the trust anchor for crash recovery; a write that cannot produce it must not claim a committed version.
						if (!writtenHash) throw new Error(`deliverable v${delVersion} was written but could not be hashed for the ledger`);
						committed = { version: delVersion, path: delPath, digest, fileHash: writtenHash };
					} catch (err) {
						// EEXIST only means "another writer owns this version" when an actual regular file sits at the version path; a blocked parent
						// directory (a plain file where the deliverables folder should be) or a directory occupying the version path is a plain persistence
						// failure, not a foreign deliverable.
						let foreignVersionFile = false;
						try {
							const blockedVersionPath = memberDeliverableFile(host.paths, sender.name, doneTaskId, attemptedDeliverableVersion ?? 0, senderGen, sender.sessionFile);
							foreignVersionFile = existsSync(blockedVersionPath) && statSync(blockedVersionPath).isFile();
						} catch {
							// An escaping member directory cannot own a foreign file either: fall through to the plain persistence failure.
						}
						if ((err as NodeJS.ErrnoException)?.code === "EEXIST" && foreignVersionFile) {
							// Not our file: another writer (or a pre-existing orphan) owns this version. Never overwrite, never delete it —
							// fail closed and let the member refresh the authoritative version.
							deliverableWriteError = undefined;
							deliverableRefusal = {
								text: `Refused: v${attemptedDeliverableVersion ?? 0} for task ${doneTaskId} already exists on disk (a pre-existing orphan or another writer won this version) and an existing deliverable is never overwritten; nothing was recorded — call get_wf again to refresh the authoritative version, then deliver.`,
								...(attemptedDeliverableVersion !== undefined ? { version: attemptedDeliverableVersion } : {}),
							};
							return { registered: false };
						}
						// A persistence failure keeps the pre-existing fallback contract: the body still goes out as a plain receipt (nothing is lost), but the
						// ledger keeps its clean pointers and the member is told **no version was recorded** (never a fake "Delivered vN").
						deliverableWriteError = (err as Error).message;
					}
				}
				if (deliverableWriteError && rec.workflowId) {
					// A workflow step whose deliverable could not be persisted must not register/advance: leave the row active
					// (no reportedDone/pending_review lock-out) so the member can fix the cause and retry cleanly.
					workflowStepDeliverableWriteFailure = true;
					return { registered: false };
				}
				rec.lastReportText = redactCommandSecrets(event.text);
				rec.reportedDone = true;
				if (preDeliverStatsDiff?.stat) rec.deliverableDiffStat = preDeliverStatsDiff.stat;
				else delete rec.deliverableDiffStat;
				if (preDeliverStatsDiff?.touchedFiles?.length) rec.deliverableTouchedFiles = preDeliverStatsDiff.touchedFiles.slice(0, 200);
				else delete rec.deliverableTouchedFiles;
				const verifySummary = deliverable ? compactOneLineSummary(deliverable.fields.verification, 60) : undefined;
				if (verifySummary) rec.deliverableVerifySummary = verifySummary;
				else delete rec.deliverableVerifySummary;
				const decisionBrief = deliverable ? extractDeliverableDecisionBrief(deliverable.fields) : undefined;
				if (decisionBrief) rec.deliverableDecision = decisionBrief;
				else delete rec.deliverableDecision;
				if (deliverable?.fields.verdict) rec.deliverableVerdict = deliverable.fields.verdict;
				else delete rec.deliverableVerdict;
				delete rec.lastBlockerText;
				delete rec.lastBlockerAt;
				if (!rec.reviewOf) {
					delete rec.reviewVerdict;
				}
				if (
					rec.firstCheckPassed === undefined &&
					(committed?.version ?? rec.deliverableVersion ?? 1) === 1 &&
					preDeliverCachedVerify !== undefined
				) {
					rec.firstCheckPassed = preDeliverCachedVerify;
				}
				if (deliverable) {
					if (committed) {
						rec.deliverableVersion = committed.version;
						rec.deliverablePath = committed.path;
						rec.reportPath = committed.path;
						rec.deliverableDigest = committed.digest;
						rec.deliverableFileHash = committed.fileHash || undefined;
						// Durable "not routed yet" marker: only cleared once the superior's receipt really went out, so an interrupted process can still
						// recover the notification when the identical submission is replayed.
						rec.deliverableReceiptPending = true;
					} else if (!deliverableWriteError) {
						deliverableRefusal = { text: `Refused: the deliverable for task ${doneTaskId} was not committed; nothing was recorded.` };
						return { registered: false };
					} else if (!rec.reportPath || rec.reportPath === rec.deliverablePath) {
						// Write failure: keep the earlier version pointer intact and never invent a new one.
						rec.reportPath = fallbackReportPath;
					}
				} else if (!rec.reportPath || rec.reportPath === rec.deliverablePath) {
					rec.reportPath = fallbackReportPath;
				}
				// Commit the conservative final-step auto-close (`done === total - 1`) only once delivery registration itself is committing.
				const committedPlan = autoCompleteFinalPlanStep(rec.plan);
				if (committedPlan && committedPlan !== rec.plan) {
					rec.plan = committedPlan;
					stampPlanEpoch(rec);
				}
				let linkedReviewVerdict: ReviewVerdictStatus | undefined;
				if (rec.reviewOf) {
					const verdictReportPath = committed?.path
						? relative(host.paths.projectRoot, committed.path)
						: rec.reportPath
							? relative(host.paths.projectRoot, rec.reportPath)
							: undefined;
					linkedReviewVerdict = applyReviewVerdictToSubject({
						tasks,
						reviewRec: rec,
						verdictSource: deliverable?.fields.summary ?? event.text,
						...(deliverable?.fields.verdict ? { explicitVerdict: deliverable.fields.verdict } : {}),
						reviewerLabel: from,
						reviewerGeneration: senderGen,
						...(verdictReportPath ? { reportPath: verdictReportPath } : {}),
					});
				}
				// Explorer / linked-review / workflow-eval tasks auto-close on delivery. A concurrent ticket riding another task's shared turn
				// (busy non-writing member) has no dedicated turn end to archive it later, so close it here as well.
				const standaloneAutoClose =
					(isExplorerDone || Boolean(rec.reviewOf) || Boolean(rec.workflowId)) &&
					(!host.pending.has(doneTaskId) || host.concurrentTasks.has(doneTaskId));
				if (standaloneAutoClose) {
					const settledAutoPlan = settlePlanOnDone(rec.plan, Date.now());
					if (settledAutoPlan.plan && settledAutoPlan.plan !== rec.plan) {
						rec.plan = settledAutoPlan.plan;
						stampPlanEpoch(rec);
					}
					closedAutoSnapshot = {
						assigner: rec.assigner,
						assignerLabel: rec.assignerLabel,
						assignerDepartment: rec.assignerDepartment,
						title: rec.title,
						parentTaskId: rec.parentTaskId,
						rootTaskId: rec.rootTaskId,
						...(rec.reviewOf ? { reviewOf: rec.reviewOf } : {}),
						...(rec.followUpOf ? { followUpOf: rec.followUpOf } : {}),
						...(rec.findingRef ? { findingRef: rec.findingRef } : {}),
						...(rec.independent ? { independent: true } : {}),
						...(rec.readOnly === true || rec.run?.readOnly === true ? { readOnly: true } : {}),
						...(linkedReviewVerdict
							? { reviewVerdict: linkedReviewVerdict }
							: sender.role === "reviewer" || deliverable?.fields.verdict
								? { reviewVerdict: resolveReviewVerdict(deliverable?.fields.summary ?? event.text, deliverable?.fields.verdict) }
								: {}),
						...(rec.firstCheckPassed !== undefined ? { firstCheckPassed: rec.firstCheckPassed } : {}),
						text: rec.text,
						reportPath: rec.reportPath,
						deliverableVersion: rec.deliverableVersion,
						deliverablePath: rec.deliverablePath,
						...(rec.deliverableVerdict ? { deliverableVerdict: rec.deliverableVerdict } : {}),
						reworkCount: rec.reworkCount ?? 0,
						...(rec.brief?.files?.length ? { briefFiles: rec.brief.files } : {}),
						...(rec.deliverableTouchedFiles?.length ? { touchedFiles: rec.deliverableTouchedFiles } : {}),
						...(rec.plan ? { plan: rec.plan } : {}),
						...(settledAutoPlan.autoClosedSteps > 0 ? { planAutoClosedSteps: settledAutoPlan.autoClosedSteps } : {}),
						...(rec.dependsOn?.length ? { dependsOn: rec.dependsOn } : {}),
						createdAt: rec.createdAt,
						...(rec.dependenciesSatisfiedAt !== undefined
							? { dependenciesSatisfiedAt: rec.dependenciesSatisfiedAt }
							: {}),
						...(rec.startedAt !== undefined ? { startedAt: rec.startedAt } : rec.run?.started?.at !== undefined ? { startedAt: rec.run.started.at } : {}),
					};
					standaloneAutoClosedTask = true;
					standaloneAutoCloseAssigner = rec.assigner;
					tasks.delete(doneTaskId);
				} else {
					rec.state = "pending_review";
					rec.deliveredAt = Date.now();
					bumpTaskStateRevision(rec);
				}
				markDirty();
				// Pass the in-lock snapshot: another front end may have changed assigner/reassigned the task inside the lock, so the pre-reload `routeTask` cannot be reused.
				return {
					registered: true,
					record: {
						assigner: rec.assigner,
						assignerDepartment: rec.assignerDepartment,
						...(committed !== undefined ? { deliverableVersion: committed.version } : {}),
						...(committed !== undefined ? { deliverablePath: committed.path } : {}),
						...(rec.stateRevision !== undefined ? { stateRevision: rec.stateRevision } : {}),
						reworkCount: rec.reworkCount ?? 0,
						...(rec.reviewOf ? { reviewOf: rec.reviewOf } : {}),
						...(rec.followUpOf ? { followUpOf: rec.followUpOf } : {}),
						...(rec.findingRef ? { findingRef: rec.findingRef } : {}),
						...(rec.independent ? { independent: true } : {}),
						...(linkedReviewVerdict ? { reviewVerdictStatus: linkedReviewVerdict } : {}),
						...(rec.workflowId ? { workflowId: rec.workflowId } : {}),
						...(rec.workflowNodeId ? { workflowNodeId: rec.workflowNodeId } : {}),
						...(rec.workflowNodeKind ? { workflowNodeKind: rec.workflowNodeKind } : {}),
						...(rec.worktreeId ? { worktreeId: rec.worktreeId } : {}),
					},
				};
			},
			{
				afterWrite: (res) => {
					if (!res.registered || host.closing) return;
					if (!closedAutoSnapshot) return;
					const now = Date.now();
					const hasAutoDeliverable = Boolean(
						closedAutoSnapshot.deliverablePath &&
						closedAutoSnapshot.reportPath === closedAutoSnapshot.deliverablePath &&
						existsSync(closedAutoSnapshot.deliverablePath),
					);
					const reportPath = hasAutoDeliverable
						? closedAutoSnapshot.deliverablePath!
						: (closedAutoSnapshot.reportPath ??
							safeReportPath(host, doneTaskId, sender.name, senderGen, sender.sessionFile));
					if (!hasAutoDeliverable) {
						const reportBody = renderReport({
							taskId: doneTaskId,
							member: sender.name,
							task: closedAutoSnapshot.text,
							reply: event.text,
							delivery: event.text,
							startedAt: closedAutoSnapshot.createdAt,
							finishedAt: now,
							sessionFile:
								host.pool.sessionOf(sender.name) ??
								sessionFile(host.paths, sender.name, senderGen, sender.sessionFile),
							selfEdits: host.planState.selfEditCount,
							planMarkdown: renderPlanMarkdownSection(closedAutoSnapshot.plan),
							outcome: { status: "done", text: event.text },
						});
						try {
							mkdirSync(dirname(reportPath), { recursive: true });
							const tmp = `${reportPath}.${process.pid}.tmp`;
							writeFileSync(tmp, reportBody, "utf8");
							renameSync(tmp, reportPath);
						} catch {
							// Report file write failure must not block archiving or delivery.
						}
					}
					autoClosedHistory = {
						version: 1,
						taskId: doneTaskId,
						assigner: closedAutoSnapshot.assigner,
						assignerLabel: closedAutoSnapshot.assignerLabel,
						target: sender.name,
						targetLabel: from,
						targetRole: sender.role,
						targetGeneration: senderGen,
						department: sender.department ?? closedAutoSnapshot.assignerDepartment ?? "",
						...(closedAutoSnapshot.assignerDepartment ? { assignerDepartment: closedAutoSnapshot.assignerDepartment } : {}),
						...(closedAutoSnapshot.title ? { title: closedAutoSnapshot.title } : {}),
						...(closedAutoSnapshot.parentTaskId ? { parentTaskId: closedAutoSnapshot.parentTaskId } : {}),
						...(closedAutoSnapshot.rootTaskId ? { rootTaskId: closedAutoSnapshot.rootTaskId } : {}),
						...(closedAutoSnapshot.reviewOf ? { reviewOf: closedAutoSnapshot.reviewOf } : {}),
						...(closedAutoSnapshot.followUpOf ? { followUpOf: closedAutoSnapshot.followUpOf } : {}),
						...(closedAutoSnapshot.findingRef ? { findingRef: closedAutoSnapshot.findingRef } : {}),
						...(closedAutoSnapshot.independent ? { independent: true } : {}),
						...(closedAutoSnapshot.readOnly === true ? { readOnly: true } : {}),
						...(closedAutoSnapshot.dependsOn?.length ? { dependsOn: closedAutoSnapshot.dependsOn } : {}),
						text: closedAutoSnapshot.text,
						outcome: "done",
						createdAt: closedAutoSnapshot.createdAt,
						...(closedAutoSnapshot.dependenciesSatisfiedAt !== undefined
							? { dependenciesSatisfiedAt: closedAutoSnapshot.dependenciesSatisfiedAt }
							: {}),
						...(closedAutoSnapshot.startedAt !== undefined ? { startedAt: closedAutoSnapshot.startedAt } : {}),
						deliveredAt: now,
						acceptedAt: now,
						finishedAt: now,
						durationMs: Math.max(0, now - closedAutoSnapshot.createdAt),
						closedBy: sender.name,
						closedByLabel: from,
						reportPath,
						...(closedAutoSnapshot.deliverableVersion !== undefined
							? { deliverableVersion: closedAutoSnapshot.deliverableVersion }
							: {}),
						...(closedAutoSnapshot.deliverablePath
							? { deliverablePath: closedAutoSnapshot.deliverablePath }
							: {}),
						...(closedAutoSnapshot.deliverableVerdict
							? { deliverableVerdict: closedAutoSnapshot.deliverableVerdict }
							: {}),
						reworkCount: closedAutoSnapshot.reworkCount,
						...(closedAutoSnapshot.touchedFiles?.length ? { touchedFiles: closedAutoSnapshot.touchedFiles } : {}),
						...(closedAutoSnapshot.plan ? { plan: closedAutoSnapshot.plan } : {}),
						...(closedAutoSnapshot.planAutoClosedSteps ? { planAutoClosedSteps: closedAutoSnapshot.planAutoClosedSteps } : {}),
						summary: summarizeReceipt(event.text, undefined, doneTaskId, basename(reportPath)),
					};
					// A concurrent auto-closed ticket (e.g. a review riding a busy member's shared turn) has no dedicated
					// turn-end settlement path: consume its usage bucket here so its share is booked exactly once and no
					// leftover `reported` bucket survives after the shared turn settles.
					if (host.concurrentTasks.has(doneTaskId)) {
						try {
							const settled = host.usageTracker.consumeTask(
								sender.name,
								senderGen,
								doneTaskId,
								host.usageOf(sender.name),
								now,
							);
							if (settled && (settled.usage.total > 0 || settled.cost > 0)) {
								const metricStart = Math.min(settled.meta.startedAt, now);
								const round = Math.max(1, (closedAutoSnapshot.reworkCount ?? 0) + 1);
								appendTaskMetric(host.paths, {
									version: 1,
									taskId: doneTaskId,
									member: sender.name,
									codename: from,
									role: settled.meta.role,
									department: settled.meta.department,
									status: "done",
									startedAt: metricStart,
									finishedAt: now,
									durationMs: settled.durationMs ?? Math.max(0, now - metricStart),
									usage: settled.usage,
									cost: settled.cost,
									worktree: settled.meta.worktree,
									retries: 0,
									round,
									...(round >= 2 ? { rework: true } : {}),
									...(settled.meta.model ? { model: settled.meta.model } : {}),
									...(closedAutoSnapshot.title ? { title: closedAutoSnapshot.title } : {}),
									...(closedAutoSnapshot.parentTaskId ? { parentTaskId: closedAutoSnapshot.parentTaskId } : {}),
									...(closedAutoSnapshot.rootTaskId ? { rootTaskId: closedAutoSnapshot.rootTaskId } : {}),
								});
							}
						} catch {
							// A failed metrics write does not block concurrent auto-close archiving.
						}
					}
					try {
						let metricDuration = 0;
						let metricTokens = 0;
						try {
							for (const row of readTaskMetrics(host.paths)) {
								if (row.taskId !== doneTaskId || row.member !== sender.name) continue;
								if (row.durationMs > 0) metricDuration += row.durationMs;
								if (row.usage.total > 0) metricTokens += row.usage.total;
							}
						} catch {
							// Best-effort metrics lookup.
						}
						const fallbackDur = Math.max(0, now - (closedAutoSnapshot.startedAt ?? closedAutoSnapshot.createdAt));
						const durationMs = metricDuration > 0 ? metricDuration : fallbackDur > 0 ? fallbackDur : undefined;
						let explorerFindings: ReturnType<typeof extractExplorerFindingsEvidence> | undefined;
						if (sender.role === "explorer") {
							const siblingFlaggedModules = new Set<string>();
							const scopeRoot = closedAutoSnapshot.rootTaskId ?? closedAutoSnapshot.parentTaskId;
							try {
								for (const live of host.assignedTasks.values()) {
									if (live.taskId === doneTaskId || live.target === sender.name) continue;
									if (scopeRoot && (live.rootTaskId ?? live.parentTaskId) !== scopeRoot) continue;
									const v = live.reviewVerdict?.status;
									if (v === "changes_required" || v === "gaps_found") {
										for (const mod of extractModulesFromPaths(live.deliverableTouchedFiles ?? live.brief?.files)) {
											siblingFlaggedModules.add(mod);
										}
									}
								}
								for (const hist of readTaskHistory(host.paths, 120)) {
									if (hist.taskId === doneTaskId || hist.target === sender.name) continue;
									if (scopeRoot && (hist.rootTaskId ?? hist.parentTaskId) !== scopeRoot) continue;
									if (hist.targetRole !== "reviewer" && !hist.reviewOf) continue;
									const v = parseReviewVerdict(hist.summary);
									if (v === "changes_required" || v === "gaps_found") {
										for (const mod of extractModulesFromPaths(hist.touchedFiles)) {
											siblingFlaggedModules.add(mod);
										}
									}
								}
							} catch {
								// Best-effort sibling reviewer lookup.
							}
							const expMods = extractModulesFromPaths([
								...(closedAutoSnapshot.touchedFiles ?? []),
								...(closedAutoSnapshot.briefFiles ?? []),
							]);
							explorerFindings = extractExplorerFindingsEvidence({
								independent: closedAutoSnapshot.independent !== false,
								summary: deliverable?.fields.summary,
								risks: deliverable?.fields.risks,
								verification: deliverable?.fields.verification,
								body: deliverable?.body ?? event.text,
								modules: expMods,
								siblingFlaggedModules,
							});
						}
						recordMemberTaskCompletion(profileStorageOf(host.paths), {
							taskId: doneTaskId,
							target: sender.name,
							generation: senderGen,
							role: sender.role,
							title: closedAutoSnapshot.title,
							text: closedAutoSnapshot.text,
							finishedAt: now,
							reworkCount: closedAutoSnapshot.reworkCount,
							touchedFiles: closedAutoSnapshot.touchedFiles,
							fallbackPaths: closedAutoSnapshot.briefFiles,
							...(deliverable?.fields.summary ?? event.text
								? { fallbackText: deliverable?.fields.summary ?? event.text }
								: {}),
							...(durationMs !== undefined ? { durationMs } : {}),
							...(metricTokens > 0 ? { tokens: metricTokens } : {}),
							...(closedAutoSnapshot.firstCheckPassed !== undefined ? { firstCheckPassed: closedAutoSnapshot.firstCheckPassed } : {}),
							...(closedAutoSnapshot.reviewOf || sender.role === "reviewer" ? { isReview: true } : {}),
							...(closedAutoSnapshot.reviewVerdict ? { reviewVerdict: closedAutoSnapshot.reviewVerdict } : {}),
							...(explorerFindings ? { explorerFindings } : {}),
						});
					} catch {
						// Best-effort profile update.
					}
				},
			},
		);
		if (mutation.applied && autoClosedHistory && !host.closing) {
			host.worktrees.cleanupScratchWorktrees((entry) => entry.ownerTaskId === doneTaskId);
			try {
				appendTaskHistory(host.paths, autoClosedHistory);
			} catch {
				// Best-effort history append.
			}
		}
		if (mutation.applied && !host.closing) {
			host.reconcileDependentTasks(doneTaskId);
			if (sender.pool) {
				host.drainPoolQueue(sender.pool);
				// A delivered/auto-closed pool task must also let its pool mark the deferred auto-dissolve hold and sweep
				// (the pool dissolve itself waits until the task row and pending job are really gone).
				void host.onPoolTaskSettled(sender.pool).catch(() => {});
			}
		}
		if (mutation.applied && standaloneAutoClosedTask && !host.closing) {
			void host
				.releaseTemporaryAfterTask(sender.name, { actor: standaloneAutoCloseAssigner, triggeredByTaskId: doneTaskId })
				.catch(() => {});
		}
		if (writtenDeliverablePath && (!mutation.applied || !mutation.value.registered)) {
			try {
				rmSync(writtenDeliverablePath, { force: true });
			} catch {
				// Best-effort rollback of unreferenced deliverable file when ledger commit failed or registration was refused.
			}
		}
		if (deliverableWriteError && !workflowStepDeliverableWriteFailure) {
			host.onWarning(
				`deliverable file for task ${doneTaskId} could not be persisted (${deliverableWriteError}); kept ledger pointers clean and delivered content inline in receipt.`,
			);
		}
		if (replayedDeliverableVersion !== undefined) {
			// The committed deliverable already reached the superior: nothing was rewritten, so no second receipt may be sent.
			if (outcome && !outcome.value) {
				const replayBodyChars = deliverable?.body.length ?? 0;
				const replayClosureMode: DeliverClosureMode = replayedWorkflowId
					? "workflow_step"
					: isExplorerDone
						? "explorer"
						: routeTask?.reviewOf
							? "linked_review"
							: "pending_review";
				outcome.value = {
					ok: true,
					version: replayedDeliverableVersion,
					bodyChars: replayBodyChars,
					inline: replayBodyChars <= DELIVERABLE_INLINE_MAX_CHARS,
					renumbered: deliverable?.expectedVersion !== undefined && deliverable.expectedVersion !== replayedDeliverableVersion,
					closureMode: replayClosureMode,
					replayed: true,
					...(deliverable?.expectedVersion !== undefined ? { expectedVersion: deliverable.expectedVersion } : {}),
				};
			}
			// A crash may have committed the deliverable before the workflow hook ran: replay must still notify the engine so a
			// workflow-bound node does not stay `running` forever. The hook itself only routes while its node is still running,
			// so repeated replays refresh the recorded output without advancing or notifying downstream nodes twice.
			if (replayedWorkflowId && replayedWorkflowNodeId) {
				// A crash may have committed the deliverable (and reset the shared worktree HEAD) before the live checkpoint ran:
				// perform the same shared-worktree checkpoint commit BEFORE notifying the engine, otherwise the DAG advances with a
				// stale `worktreeStartCommit` and the next write step's incremental `writeScope` blames this step's files.
				// Only when the node still awaits this task: a repeated replay must not commit a later step's in-progress files.
				if (workflowStepAwaitingDelivery(host, replayedWorkflowId, replayedWorkflowNodeId, doneTaskId)) {
					checkpointSharedWorktreeForStep({
						host,
						worktreeId: registeredRecord?.worktreeId ?? routeTask?.worktreeId,
						workflowId: replayedWorkflowId,
						workflowNodeId: replayedWorkflowNodeId,
						workflowNodeKind: registeredRecord?.workflowNodeKind,
						taskId: doneTaskId,
						senderName: sender.name,
						readOnly: routeTask?.readOnly,
					});
				}
				const replayedSelfReport = summarizeDeliverableSelfReport(deliverable?.fields);
				const wfOutcome = host.onWorkflowTaskDelivered({
					taskId: doneTaskId,
					workflowId: replayedWorkflowId,
					workflowNodeId: replayedWorkflowNodeId,
					sender,
					senderLabel: from,
					deliverableVersion: replayedDeliverableVersion,
					summary: deliverable?.fields.summary ?? event.text,
					body: deliverable?.body ?? event.text,
					...(replayedDeliverablePath ? { deliverablePath: replayedDeliverablePath } : {}),
					...(deliverable?.fields.verdict ? { explicitVerdict: deliverable.fields.verdict } : {}),
					...(deliverable?.fields.data ? { outputData: deliverable.fields.data } : {}),
					...replayedSelfReport,
				});
				// A workflow step task id can also be an external upstream edge of another running workflow: wake those
				// workflows on replay too (the own workflow's node is already routed above).
				if (!host.closing) host.onWorkflowTaskSettled(doneTaskId, "done");
				if (wfOutcome.suppressDefaultReceipt) {
					if (replayedReceiptPending) markDeliverableReceiptDoneForHost(host, doneTaskId, replayedDeliverableVersion);
					return;
				}
			} else if (!host.closing) {
				// Same crash-recovery guarantee for a direct task: an interrupted run may have committed the
				// deliverable before waking workflows that reference it as an external upstream edge. Resolved
				// edge tokens make repeated replays a no-op.
				host.onWorkflowTaskSettled(doneTaskId, "done");
			}
			if (replayedReceiptPending) {
				// The ledger says the version is committed, but the superior's receipt was never routed (the process exited between the commit and
				// the notification). This replay is the only remaining delivery chance: send the receipt once and only then clear the marker, so a
				// crash during this send still leaves one recovery notice behind.
				const version = replayedDeliverableVersion;
				const displayPath = replayedDeliverablePath ? relative(host.paths.projectRoot, replayedDeliverablePath) : undefined;
				const recoveredBody =
					deliverable && displayPath
						? formatDeliverableReceiptBody({ fields: deliverable.fields, body: deliverable.body, version, displayPath }).text
						: event.text;
				const replayedWt = event.taskId ? host.worktreeOf(event.taskId) : undefined;
				const replayedHasIsolatedWt = Boolean(replayedWt && !isDepartmentWorktree(replayedWt));
				const recoveredHint = event.taskId
					? replayedHasIsolatedWt
						? `\n[next] finish_wf({ wfId: "${replayedWorkflowId ?? event.taskId}", merge: true }) | create_wf({ wfId: "${replayedWorkflowId ?? event.taskId}", ... })`
						: `\n[next] finish_wf({ wfId: "${replayedWorkflowId ?? event.taskId}" }) | create_wf({ wfId: "${replayedWorkflowId ?? event.taskId}", ... })`
					: "";
				const recoveredText = `[deliver v${version} from ${from}]${event.taskId ? ` (task ${event.taskId})` : ""} (submitted for acceptance · receipt recovered after an interrupted session; the deliverable was already committed and nothing was rewritten)\n${recoveredBody}${recoveredHint}`;
				const recoveredRoute = replayedAssigner === "boss" || !dept ? "boss" : replayedAssigner || "boss";
				// A barrier may still hold this very receipt (collected once, its `remaining` entry already deleted): a replay must not hand a second copy to
				// anyone, and the marker stays set until that flush really routes it. Same guard for the boss and manager routes.
				const heldByBarrier = Boolean(
					host.waitBarriers
						.get(recoveredRoute)
						?.collected.some(
							(item) =>
								item.taskId === event.taskId &&
								(replayedReceiptPendingVersion === undefined || item.receiptVersion === replayedReceiptPendingVersion),
						),
				);
				if (heldByBarrier) {
					// It reaches the recipient when that batch flushes; the marker is settled by version at that routing point. A re-arm may still list the target as
					// unsettled, so retire it here and release the batch when it was the last one, otherwise the collected copy would never be delivered.
					const released = event.taskId ? host.waitBarriers.retireTarget(recoveredRoute, event.taskId) : undefined;
					if (released) hooks.deliverBarrierRelease(released, released.collected[0]?.taskId ?? "");
				} else {
					const replayedLive = event.taskId ? host.assignedTasks.get(event.taskId) : undefined;
					const replayedGuard: NotificationGuard | undefined =
						event.taskId && replayedLive?.state === "pending_review"
							? {
									category: "deliver",
									taskId: event.taskId,
									...(replayedLive.stateRevision !== undefined ? { taskRevision: replayedLive.stateRevision } : {}),
									deliverableVersion: version,
									reworkCount: replayedLive.reworkCount ?? 0,
									emittedAt: Date.now(),
								}
							: undefined;
					if (recoveredRoute === "boss") {
						const routed = hooks.announceToBoss(recoveredText, false, {
							...(event.taskId ? { taskId: event.taskId } : {}),
							settlesTask: true,
							deferrable: true,
							eventType: "delivery",
							...(replayedReceiptPendingVersion !== undefined ? { receiptVersion: replayedReceiptPendingVersion } : {}),
							...(replayedGuard ? { guard: replayedGuard } : {}),
						});
						// The boss queue is durable, so queueing already means routed; a barrier-buffered copy is not (it would be lost on a stop), so the marker stays.
						if (routed && event.taskId && replayedReceiptPendingVersion !== undefined) {
							markDeliverableReceiptDoneForHost(host, event.taskId, replayedReceiptPendingVersion);
						}
					} else {
						// A manager receipt can only sit in an in-memory batcher here: the marker stays set until the real routing point (insert success,
						// durable handover, or the batcher flush) settles it by version, so a crash before that still recovers the notice.
						hooks.deliverReceipt(recoveredRoute, recoveredText, {
							...(event.taskId ? { taskId: event.taskId } : {}),
							settlesTask: true,
							deferrable: true,
							eventType: "delivery",
							...(replayedReceiptPendingVersion !== undefined ? { receiptVersion: replayedReceiptPendingVersion } : {}),
							...(replayedGuard ? { guard: replayedGuard } : {}),
						});
					}
				}
			}
			return;
		}
		if (deliverableRefusal) {
			// Fail-closed: nothing was recorded (no ledger change, no file pointer) and the member gets an explicit refusal instead of a fake success.
			if (outcome && !outcome.value) {
				outcome.value = { ok: false, text: deliverableRefusal.text, ...(deliverableRefusal.version !== undefined ? { version: deliverableRefusal.version } : {}) };
			}
			return;
		}
		if (!mutation.applied) {
			// Ledger not persisted: the body is still delivered (delivery must not be swallowed), but "pending review" must not be claimed —
			// do not clear concurrent/pending, do not clean tasks.json, do not release the wait barrier, do not prompt finish_task.
			unregisteredReason = mutation.reason;
			host.onWarning(`delivery registration for task ${doneTaskId} was not persisted (reason=${mutation.reason}); this delivery was neither registered nor settled, though the body was delivered as usual.`);
			if (deliverable && outcome && !outcome.value) {
				outcome.value = {
					ok: false,
					text: `Refused: the deliverable for task ${doneTaskId} could NOT be recorded (the task ledger was not persisted: ${mutation.reason}); the versioned file was withdrawn and your superior has no deliverable yet — retry once the ledger is writable.`,
				};
			}
		} else if (!mutation.value.registered) {
			if (workflowStepDeliverableWriteFailure) {
				unregisteredReason = "deliverable write failed";
				host.onWarning(
					`deliverable file for workflow step task ${doneTaskId} could not be persisted (${deliverableWriteError}); the step was not registered or advanced, so the member can retry.`,
				);
				if (deliverable && outcome && !outcome.value) {
					outcome.value = {
						ok: false,
						text: `Refused: the deliverable file for task ${doneTaskId} could not be persisted (${deliverableWriteError}), so this workflow step was not recorded and the node was not advanced; fix the cause and call deliver again.`,
					};
				}
			} else {
				// The ledger is readable but this row is gone / target reassigned / already closed by another front end: the callback wrote nothing,
				// and `applied: true` does not mean registration succeeded.
				unregisteredReason = "no-op";
				host.onWarning(
					`delivery not registered for task ${doneTaskId}: the ledger row is gone (closed/cancelled by another front end) or its ownership changed (the target was reassigned to another member); this delivery was not settled and the body is delivery content only.`,
				);
				if (deliverable && outcome && !outcome.value) {
					outcome.value = {
						ok: false,
						text: `Refused: task ${doneTaskId} is no longer yours to deliver (the ledger row was closed/cancelled or reassigned by another front end); nothing was recorded.`,
					};
				}
			}
		} else {
			registeredRecord = mutation.value.record;
			// A new delivery supersedes any still-buffered progress/blocker/stall (or older v1 deliver) for this task.
			hooks.evictStaleNotificationsForTask(doneTaskId);
			if (deliverable && outcome && !outcome.value && deliverableWriteError) {
				// Honest fallback: the receipt carries the body, but no version was recorded, so the member must retry instead of believing "Delivered vN".
				outcome.value = {
					ok: false,
					text: `Refused: the deliverable file for task ${doneTaskId} could not be persisted (${deliverableWriteError}), so no version was recorded; the body itself reached your superior as a plain unversioned receipt — fix the cause and call deliver again to get a versioned deliverable.`,
				};
			} else if (deliverable && outcome && !outcome.value && registeredRecord?.deliverableVersion !== undefined) {
				// The member's copy of the version is not the authority: report the stored version and flag a silent renumber explicitly.
				const closureMode: DeliverClosureMode = registeredRecord.workflowId
					? "workflow_step"
					: isExplorerDone
						? "explorer"
						: registeredRecord.reviewOf
							? "linked_review"
							: "pending_review";
				outcome.value = {
					ok: true,
					version: registeredRecord.deliverableVersion,
					bodyChars: deliverable.body.length,
					inline: deliverable.body.length <= DELIVERABLE_INLINE_MAX_CHARS,
					renumbered:
						deliverable.expectedVersion !== undefined && deliverable.expectedVersion !== registeredRecord.deliverableVersion,
					closureMode,
					...(deliverable.expectedVersion !== undefined ? { expectedVersion: deliverable.expectedVersion } : {}),
				};
			}
			host.refreshMemberPlanStatus(sender.name);
			const pendingJob = host.pending.get(doneTaskId);
			const taskRec = host.assignedTasks.get(doneTaskId) ?? linkedTask;
			const senderGen = pendingJob?.generation ?? taskRec?.generation ?? sender.generation ?? 1;
			const fallbackModel = resolveMemberModelConfig(sender, host.config, host.defaultModel, host.team).model;
			host.usageTracker.markReportedDone(
				sender.name,
				senderGen,
				doneTaskId,
				{
					member: sender.name,
					generation: senderGen,
					role: sender.role,
					department: sender.department ?? "",
					...(fallbackModel ? { model: fallbackModel } : {}),
					worktree: Boolean(taskRec?.worktreeBranch || host.worktreeOf(doneTaskId)),
					startedAt:
						pendingJob?.metricBaseline?.startedAt ??
						pendingJob?.started?.at ??
						taskRec?.run?.started?.at ??
						taskRec?.createdAt ??
						pendingJob?.acceptedAt ??
						Date.now(),
				},
				host.usageOf(sender.name),
			);
			if (host.completeConcurrentTask(doneTaskId)) {
				if (host.options.sessionId) {
					try {
						updateTasks(host.paths, (tasks) => tasks.filter((t) => t.taskId !== doneTaskId));
					} catch {
						// A failing ledger cleanup does not block delivering the submission.
					}
				}
			}
			// The concurrent pending job (if any) is deleted above: re-run the pool sweep so a temporary pool whose
			// last task was auto-closed on delivery dissolves instead of staying autoReleasePending forever.
			const deliveredPool = sender.pool ?? host.reload().members[sender.name]?.pool;
			if (deliveredPool) void host.onPoolTaskSettled(deliveredPool).catch(() => {});
			// A submission entering pending_review is the member's own pure task convergence and forces no re-anchor:
			// the member context tail already carries this turn's report(done) tool result; a forced re-anchor would shatter the 50k~96k prefix cache on the closing turn or the immediately following wait/board.
			void host.syncMemberContext(sender.name, false).catch(() => {});
		}
	} else if (isProgress && !isDone && event.taskId && taskMatchesSender && !host.closing) {
		const progressTaskId = event.taskId;
		const progressAt = Date.now();
		host.mutateAssignedTasks(
			(tasks, markDirty) => {
				const rec = tasks.get(progressTaskId);
				if (!rec || rec.target !== sender.name) return;
				rec.lastProgressAt = Math.max(rec.lastProgressAt ?? 0, progressAt);
				markDirty();
			},
			{ retry: { attempts: 0, intervalMs: 0 }, onUnpersisted: () => {} },
		);
	} else if (!isProgress && !isDone && event.taskId && taskMatchesSender && !host.closing) {
		const blockerTaskId = event.taskId;
		const blockerSummary = compactOneLineSummary(event.text, 80);
		if (blockerSummary) {
			const blockedAt = Date.now();
			host.mutateAssignedTasks(
				(tasks, markDirty) => {
					const rec = tasks.get(blockerTaskId);
					if (!rec || rec.target !== sender.name) return;
					rec.lastBlockerText = blockerSummary;
					rec.lastBlockerAt = blockedAt;
					markDirty();
				},
				{ retry: { attempts: 0, intervalMs: 0 }, onUnpersisted: () => {} },
			);
		}
	}
	// done: a successful registration only trusts the in-lock snapshot (it may come from a row rebuilt after reload whose assigner changed).
	// When not registered, only the routing of a snapshot that really belonged to the sender is reused: stale fallback (row deleted) or the current row is still the sender's;
	// a reassigned row never borrows the snapshot. Non-done keeps existing semantics (only when the current row belongs to the sender is the post-reload row used for routing).
	const ownedRouteSnapshot = routeTask && routeTask.target === sender.name ? routeTask : undefined;
	const ledgerTask = isDone && event.taskId ? (registeredRecord ?? ownedRouteSnapshot) : taskMatchesSender ? routeTask : undefined;
	// Settlement state only trusts the authoritative result "in-lock rec.target===sender && persisted":
	// never gated on the pre-reload taskMatchesSender snapshot (the row may have been rebuilt after reload).
	const settled = isDone && registeredRecord !== undefined;
	// The old form of "no task attached" has no exceptions any more: done + taskId must really register, otherwise it is unregistered.
	const unregistered = isDone && Boolean(event.taskId) && registeredRecord === undefined;
	const unregisteredNote = unregistered
		? `\n[ordon] The delivery of this turn was not registered (reason=${unregisteredReason ?? "unknown"}), so this report/done was not settled; the body is only the delivery content.`
		: "";

	const directToBoss = !dept || (sender.role === "manager" && !parentDept);
	const shouldGoBoss = escalate || ledgerTask?.assigner === "boss" || (!ledgerTask && directToBoss);
	// Reports from second-level (and deeper) managers go to the parent department manager by default; if that manager is vacant, routeTarget is emptied to fall into the parent's handover book.
	const parentLead = parentDept ? departmentBy(host.team, parentDept)?.manager : undefined;
	let routeTarget = shouldGoBoss
		? "boss"
		: ledgerTask
			? ledgerTask.assigner
			: sender.role === "manager" && parentDept
				? (parentLead || "")
				: upOf(host.team, sender);
	// Guard against a demoted-but-retained (not fired) former manager wrongly receiving subordinate task reports: if the task carries assignerDepartment and the original assigner no longer heads that department,
	// redirect to that department's current manager (or empty the route to the handover book when vacant).
	if (!shouldGoBoss && ledgerTask?.assignerDepartment && routeTarget && routeTarget !== "boss") {
		const assignerDeptRec = departmentBy(host.team, ledgerTask.assignerDepartment);
		const assignerMember = host.team.members[routeTarget];
		const stillCurrentDeptMgr = Boolean(
			assignerDeptRec &&
			assignerDeptRec.manager === routeTarget &&
			assignerMember?.role === "manager" &&
			assignerMember.department === ledgerTask.assignerDepartment,
		);
		if (assignerDeptRec && !stillCurrentDeptMgr) {
			routeTarget = assignerDeptRec.manager || "";
		}
	}

	const taskTag = event.taskId ? ` (task ${event.taskId})` : "";
	const persistedThisTurn = Boolean(!deliverableWriteError && writtenDeliverablePath);
	const deliverableVersion = persistedThisTurn ? registeredRecord?.deliverableVersion : undefined;
	const deliverablePath = persistedThisTurn ? registeredRecord?.deliverablePath : undefined;
	const explorerReportFile = !deliverable && isExplorerDone && event.taskId ? `${event.taskId}.md` : "";
	const deliverableReceipt =
		deliverable && persistedThisTurn && deliverableVersion && deliverablePath
			? formatDeliverableReceiptBody({
					fields: deliverable.fields,
					body: deliverable.body,
					version: deliverableVersion,
					displayPath: relative(host.paths.projectRoot, deliverablePath),
				})
			: undefined;
	const writeFailNote = deliverableWriteError
		? `\n[ordon] Deliverable file could not be persisted (${deliverableWriteError}); full deliverable text is included inline above.`
		: "";
	const deliveredBody = deliverableReceipt
		? redactCommandSecrets(deliverableReceipt.text)
		: explorerReportFile
			? summarizeReceipt(event.text, undefined, event.taskId!, explorerReportFile)
			: redactCommandSecrets(`${event.text}${writeFailNote}`);
	const donePrefix = deliverable
		? `[deliver v${deliverableVersion ?? attemptedDeliverableVersion ?? 1} from ${from}]`
		: `[report/done from ${from}]`;
	const linkedReviewOf = registeredRecord?.reviewOf ?? routeTask?.reviewOf;
	const isLinkedReviewDone = isDone && settled && Boolean(linkedReviewOf);
	const isWorkflowStepDone = isDone && settled && Boolean(registeredRecord?.workflowId);
	const isAutoCloseDone = isExplorerDone || isLinkedReviewDone || isWorkflowStepDone;
	const linkedVerdict = registeredRecord?.reviewVerdictStatus;
	const linkedVerdictLabel =
		linkedVerdict === "accepted"
			? "Accepted"
			: linkedVerdict === "changes_required"
				? "Changes Required"
				: linkedVerdict === "gaps_found"
					? "Gaps Found"
					: "Reviewed";
	const isolatedWt =
		isDone && settled && !isAutoCloseDone && event.taskId
			? host.worktreeOf(registeredRecord?.worktreeId ?? routeTask?.worktreeId ?? event.taskId)
			: undefined;
	const hasIsolatedTaskWorktree = Boolean(isolatedWt && !isDepartmentWorktree(isolatedWt));
	// Best-effort git diff summary (full patch when <= 4 KB, always `--stat`) run strictly outside `withStateLock`,
	// letting the superior verify small patches directly from the receipt without an extra `worktree show` round.
	const worktreeDiffSection = hasIsolatedTaskWorktree
		? (cachedDeliverDiff?.text ?? formatDeliverWorktreeDiffDetailed(isolatedWt!)?.text)
		: undefined;
	let bareDriftSection = "";
	if (hasIsolatedTaskWorktree && isolatedWt?.path && existsSync(isolatedWt.path) && event.taskId) {
		const delivery = resolveTaskDeliveryWorktree(host, event.taskId, sender.name);
		const liveAssigned = host.assignedTasks.get(event.taskId);
		const drift = computeIntegrationDrift({
			worktreePath: isolatedWt.path,
			targetDir: delivery.targetDir,
			...(delivery.baseBranch ? { baseBranch: delivery.baseBranch } : {}),
			...(cachedDeliverDiff?.touchedFiles
				? { taskFiles: cachedDeliverDiff.touchedFiles }
				: liveAssigned?.deliverableTouchedFiles
					? { taskFiles: liveAssigned.deliverableTouchedFiles }
					: {}),
			...(liveAssigned?.brief?.writeScope ? { writeScope: liveAssigned.brief.writeScope } : {}),
		});
		if (drift.overlappingFiles.length > 0 || drift.relatedModuleFiles.length > 0 || drift.diverged) {
			const block = formatIntegrationDriftBlock(drift);
			if (block) bareDriftSection = `\n\n${block}`;
		}
	}
	const worktreeDiffBlock = `${worktreeDiffSection ? `\n\n${worktreeDiffSection}` : ""}${bareDriftSection}`;
	const doneHint = (() => {
		if (!settled) return "";
		if (isLinkedReviewDone && linkedReviewOf) {
			const subjectWt = host.worktreeOf(linkedReviewOf);
			const subjectHasIsolatedWt = Boolean(subjectWt && !isDepartmentWorktree(subjectWt));
			if (linkedVerdict === "accepted") {
				return subjectHasIsolatedWt
					? `\n[next] finish_wf({ wfId: "${linkedReviewOf}", merge: true })`
					: `\n[next] finish_wf({ wfId: "${linkedReviewOf}" })`;
			}
			if (linkedVerdict === "changes_required" || linkedVerdict === "gaps_found") {
				return `\n[next] create_wf({ wfId: "${linkedReviewOf}", ... })`;
			}
			return subjectHasIsolatedWt
				? `\n[next] finish_wf({ wfId: "${linkedReviewOf}", merge: true }) | create_wf({ wfId: "${linkedReviewOf}", ... })`
				: `\n[next] finish_wf({ wfId: "${linkedReviewOf}" }) | create_wf({ wfId: "${linkedReviewOf}", ... })`;
		}
		if (isExplorerDone) return "";
		return hasIsolatedTaskWorktree
			? `\n[next] finish_wf({ wfId: "${event.taskId}", merge: true }) | create_wf({ wfId: "${event.taskId}", ... })`
			: `\n[next] finish_wf({ wfId: "${event.taskId}" }) | create_wf({ wfId: "${event.taskId}", ... })`;
	})();
	// The durable "receipt not routed" marker is cleared only once the receipt really left this process (a durable buffer counts as routed);
	// an interrupted run keeps it and the next identical replay recovers the notification.
	const markReceiptDone = (): void => {
		if (!settled || !event.taskId || deliverableVersion === undefined) return;
		markDeliverableReceiptDoneForHost(host, event.taskId, deliverableVersion);
	};

	// Checkpoint commit for shared pipeline write steps strictly outside `withStateLock`, BEFORE advancing the workflow DAG
	// so any sequential downstream write step immediately observes this commit as its `worktreeStartCommit`.
	if (settled) {
		checkpointSharedWorktreeForStep({
			host,
			worktreeId: registeredRecord?.worktreeId ?? routeTask?.worktreeId,
			workflowId: registeredRecord?.workflowId,
			workflowNodeId: registeredRecord?.workflowNodeId,
			workflowNodeKind: registeredRecord?.workflowNodeKind,
			taskId: event.taskId,
			senderName: sender.name,
			readOnly: routeTask?.readOnly,
		});
	}

	// Live-DAG workflow hook: when this delivered task belongs to an active workflow node, let the
	// workflow engine advance downstream nodes, run shell gates / evals, trigger bounded loops,
	// or emit the consolidated `[WF READY]` / `[WF COMPLETE]` / `[WF BLOCKED]` card silently.
	if (
		settled &&
		!escalate &&
		event.taskId &&
		registeredRecord?.workflowId &&
		registeredRecord?.workflowNodeId
	) {
		const selfReport = summarizeDeliverableSelfReport(deliverable?.fields);
		const wfOutcome = host.onWorkflowTaskDelivered({
			taskId: event.taskId,
			workflowId: registeredRecord.workflowId,
			workflowNodeId: registeredRecord.workflowNodeId,
			sender,
			senderLabel: from,
			deliverableVersion: deliverableVersion ?? 1,
			summary: deliverable?.fields?.summary ?? event.text,
			body: deliverable?.body ?? event.text,
			...(deliverablePath ? { deliverablePath } : {}),
			...(deliverable?.fields?.verdict ? { explicitVerdict: deliverable.fields.verdict } : {}),
			...(deliverable?.fields?.data ? { outputData: deliverable.fields.data } : {}),
			...selfReport,
		});
		// A workflow step task id can also be an external upstream edge of another running workflow (e.g. a
		// downstream pipeline created while this step was in flight): wake those workflows on deliver too,
		// exactly like a direct task, before the suppressed-receipt early return.
		if (!host.closing) host.onWorkflowTaskSettled(event.taskId, "done");
		if (wfOutcome.suppressDefaultReceipt) {
			markReceiptDone();
			return;
		}
	}
	// Direct (non-workflow) task delivery: a running workflow may reference this task id as an external
	// upstream edge. Notify the engine now (record is already `pending_review` + `reportedDone` with its
	// verdict) so the downstream node advances at deliver time instead of staying stagnant until
	// finish_task; with no workflow referencing the task this is a read-only scan and a no-op, and an
	// already-resolved edge token keeps later finish_task calls idempotent.
	if (settled && !escalate && !host.closing && event.taskId && !registeredRecord?.workflowId) {
		host.onWorkflowTaskSettled(event.taskId, "done");
	}

	const liveTaskForGuard = event.taskId ? host.assignedTasks.get(event.taskId) : undefined;
	const reportGuard: NotificationGuard = isDone
		? settled && !isAutoCloseDone && event.taskId
			? {
					category: "deliver",
					taskId: event.taskId,
					...(registeredRecord?.stateRevision !== undefined
						? { taskRevision: registeredRecord.stateRevision }
						: liveTaskForGuard?.stateRevision !== undefined
							? { taskRevision: liveTaskForGuard.stateRevision }
							: {}),
					...(deliverableVersion !== undefined ? { deliverableVersion } : {}),
					reworkCount: registeredRecord?.reworkCount ?? liveTaskForGuard?.reworkCount ?? 0,
					emittedAt: Date.now(),
				}
			: {
					category: "system",
					...(event.taskId ? { taskId: event.taskId } : {}),
					emittedAt: Date.now(),
				}
		: {
				category: isProgress ? "progress" : "blocker",
				...(event.taskId ? { taskId: event.taskId } : {}),
				...(liveTaskForGuard?.stateRevision !== undefined ? { taskRevision: liveTaskForGuard.stateRevision } : {}),
				...(liveTaskForGuard?.deliverableVersion !== undefined ? { deliverableVersion: liveTaskForGuard.deliverableVersion } : {}),
				...(liveTaskForGuard ? { reworkCount: liveTaskForGuard.reworkCount ?? 0 } : {}),
				emittedAt: Date.now(),
			};

	if (shouldGoBoss) {
		host.emitViz({
			kind: "message",
			from: sender.name,
			fromLabel: from,
			to: "boss",
			toLabel: "boss",
			messageKind: escalate ? "escalate" : "report",
			...(event.taskId ? { taskId: event.taskId } : {}),
			department: dept || undefined,
			summary: deliveredBody,
		});
		const criticalNote = criticalEscalate ? ` · critical escalation reason: ${redactCommandSecrets(event.reason!.trim())}` : "";
		const header = isDone
			? unregistered
				? `${donePrefix}${taskTag} (delivery unregistered · not settled${criticalNote})`
				: isLinkedReviewDone && linkedReviewOf
					? `${donePrefix}${taskTag} (review of ${linkedReviewOf} complete · ${linkedVerdictLabel} · auto-closed${criticalNote})`
					: isExplorerDone
						? `${donePrefix}${taskTag} (investigation complete · auto-closed${explorerReportFile ? ` · report ${explorerReportFile}` : ""}${criticalNote})`
						: `${donePrefix}${taskTag} (submitted for acceptance to boss${criticalNote})`
			: isProgress
				? `[progress from ${from}]${taskTag} (${escalate ? "escalated stage progress" : "stage progress"} · still running${criticalNote})`
				: `[reply from ${from}]${taskTag} (${escalate ? "critical escalation" : "reported to boss"}${criticalNote})`;
		if (!isProgress && !isDone) {
			host.noteAwaitingReply(sender.name, "boss");
		}
		const reportEventType: WaitEventType = isDone ? "delivery" : isProgress ? "progress" : "blocker";
		const bossPayload = `${header}\n${deliveredBody}${worktreeDiffBlock}${doneHint}${unregisteredNote}`;
		const routed = hooks.announceToBoss(bossPayload, urgent, {
			...(event.taskId ? { taskId: event.taskId } : {}),
			// Only a completion receipt that "really belongs to this task" and whose registration persisted settles the barrier; unregistered ones are delivered in the old mode and the latch stays.
			settlesTask: settled,
			// A completion receipt is a settling kind and may wait for collection and merge without breaking the caller's current turn;
			// but an escalated alert (escalate) must arrive immediately and never be demoted to queued by isDone.
			deferrable: isDone && !escalate,
			eventType: reportEventType,
			// The buffered copy carries its own marker version, so only a real routing settles it.
			...(deliverableVersion !== undefined ? { receiptVersion: deliverableVersion } : {}),
			guard: reportGuard,
		});
		// A barrier-buffered receipt only lives in memory: it counts as routed only once `announceToBoss` really handed it over (or flushed the batch).
		if (routed) markReceiptDone();

		if (escalate && dept) {
			const mgrName = upOf(host.team, sender);
			const mgr = mgrName !== "boss" && !host.stoppingMembers.has(mgrName) ? host.team.members[mgrName] : undefined;
			if (mgr && mgr.role === "manager") {
				try {
					recordManagerDepartmentOutcome(profileStorageOf(host.paths), {
						manager: mgr.name,
						generation: mgr.generation ?? 1,
						kind: "escalated_to_boss",
						...(event.taskId ? { taskId: event.taskId } : {}),
					});
				} catch {
					// Best-effort profile update.
				}
			}
			if (criticalEscalate && mgr && !host.pausedTarget(mgr.name)) {
				const ccText = `[cc · critical escalation from ${from}] (escalated to boss · reason: ${redactCommandSecrets(event.reason!.trim())})\n${deliveredBody}`;
				void host.pool.insert(mgr.name, ccText).catch(() => {});
			}
		}
		return;
	}

	const recipient = routeTarget && routeTarget !== "boss" && !host.stoppingMembers.has(routeTarget)
		? host.team.members[routeTarget]
		: undefined;
	const targetDept =
		recipient?.department?.trim() ||
		ledgerTask?.assignerDepartment?.trim() ||
		(sender.role === "manager" ? parentDept?.trim() : undefined) ||
		dept?.trim() ||
		undefined;
	host.emitViz({
		kind: "message",
		from: sender.name,
		fromLabel: from,
		to: recipient?.name ?? (targetDept ? `dept:${targetDept}` : "boss"),
		toLabel: recipient?.codename ?? (targetDept ? `${targetDept} inbox` : "boss"),
		messageKind: "report",
		...(event.taskId ? { taskId: event.taskId } : {}),
		department: targetDept || undefined,
		summary: deliveredBody,
	});
	const recipientLabel = recipient?.codename ?? (targetDept ? `the department head of "${targetDept}"` : "boss");
	const header = isDone
		? unregistered
			? `${donePrefix}${taskTag} (delivery unregistered · not settled)`
			: isLinkedReviewDone && linkedReviewOf
				? `${donePrefix}${taskTag} (review of ${linkedReviewOf} complete · ${linkedVerdictLabel} · auto-closed)`
				: isExplorerDone
					? `${donePrefix}${taskTag} (investigation complete · auto-closed${explorerReportFile ? ` · report ${explorerReportFile}` : ""})`
					: `${donePrefix}${taskTag} (submitted for acceptance to ${recipientLabel})`
		: isProgress
			? `[progress from ${from}]${taskTag} (stage progress for ${recipientLabel} · still running)`
			: `[reply from ${from}]${taskTag} (reported to ${recipientLabel})`;
	const fullText = `${header}\n${deliveredBody}${worktreeDiffBlock}${doneHint}${unregisteredNote}`;
	const item = {
		kind: "report" as const,
		from,
		to: recipient?.name ?? (routeTarget || "vacant"),
		...(event.taskId ? { taskId: event.taskId } : {}),
		text: fullText,
		// Version-scoped settlement: a batched receipt must not clear a marker that a newer submission set in the meantime.
		...(deliverableVersion !== undefined ? { receiptVersion: deliverableVersion } : {}),
		guard: reportGuard,
	};
	if (!isProgress && !isDone) {
		host.noteAwaitingReply(sender.name, recipient?.name ?? "boss");
	}
	if (recipient && !host.pausedTarget(recipient.name)) {
		const recipientBarrier = host.waitBarriers.get(recipient.name);
		const recipientHasEventFilter = Boolean(recipientBarrier?.events && recipientBarrier.events.size > 0);
		const reportEventType: WaitEventType = isDone ? "delivery" : isProgress ? "progress" : "blocker";
		// Only regular progress that is neither urgent nor settling (and not under an active event filter) takes the manager's follow-up batcher (existing semantics).
		// Completion receipts (done) and event-filtered waits must enter intercept first: buffered/aggregated when the barrier is present; without one, intercept returns pass and the old direct path is used.
		const batchableFollowUp = !urgent && !isDone && recipient.role === "manager" && !recipientHasEventFilter;
		if (batchableFollowUp) {
			hooks.deliverSuperiorFollowUp(recipient.name, {
				text: fullText,
				kind: "report",
				from,
				taskId: event.taskId,
				department: targetDept,
				...(deliverableVersion !== undefined ? { receiptVersion: deliverableVersion } : {}),
				guard: reportGuard,
			});
			markReceiptDone();
			return;
		}
		const intercepted = urgent || isDone || recipientHasEventFilter
			? host.waitBarriers.intercept(recipient.name, {
					taskId: event.taskId,
					from,
					department: targetDept,
					text: fullText,
					urgent,
					// Likewise only a completion receipt that "really belongs to this task" and whose registration persisted settles the barrier; unregistered ones go direct and the latch stays.
					settlesTask: settled,
					// A completion receipt of an escalated alert must likewise arrive immediately.
					deferrable: isDone && !escalate,
					eventType: reportEventType,
					...(deliverableVersion !== undefined ? { receiptVersion: deliverableVersion } : {}),
					guard: reportGuard,
				})
			: undefined;
		if (intercepted?.action === "buffered") {
			// A buffered copy only lives in this process's memory (a stop clears the barrier): it is not a routing yet, so the durable marker stays set and
			// a restart still recovers the acceptance notice. The batch's real release (flush/release/handover) settles it by version.
			return;
		}
		let payload = fullText;
		let flushedReceipts: { taskId: string; version: number }[] = [];
		let flushedMergedItems: QueuedFollowUp[] | undefined;
		let flushedGuard: NotificationGuard | undefined = reportGuard;
		if (intercepted && intercepted.action === "flush") {
			const filtered = hooks.filterLiveBarrierReceipts(recipient.name, intercepted.collected);
			if (intercepted.collected.length > 0 && filtered.live.length === 0) {
				markReceiptDone();
				return;
			}
			payload =
				filtered.dropped.length === 0
					? intercepted.text
					: replaceBarrierBodies(intercepted.text, intercepted.collected, filtered.live);
			flushedReceipts = hooks.barrierReceiptsDone(filtered.live);
			if (filtered.live.length > 1) {
				flushedMergedItems = filtered.live.map((entry) => ({
					text: entry.text,
					...(entry.taskId ? { taskId: entry.taskId } : {}),
					...(entry.receiptVersion !== undefined ? { receiptVersion: entry.receiptVersion } : {}),
					...(entry.guard ? { guard: entry.guard } : {}),
				}));
				flushedGuard = undefined;
			} else if (filtered.live.length === 1) {
				flushedGuard = filtered.live[0]!.guard;
			}
		} else {
			const singleCheck = hooks.filterLiveNotifications(recipient.name, [item]);
			if (singleCheck.live.length === 0) {
				markReceiptDone();
				return;
			}
		}
		// Every receipt merged into a flushed batch counts as routed exactly when that batch really leaves (or lands in a durable queue).
		const settleFlushed = (): void => {
			if (flushedReceipts.length > 0) hooks.markReceiptsDoneFor([{ text: payload, receiptsDone: flushedReceipts }]);
		};
		if (urgent && recipient.role === "manager") {
			const isRunning = host.tracker.get(recipient.name)?.state === "running";
			if (!isRunning && hooks.coalesceConfig().delayMs > 0) {
				// Idle manager: park the urgent report in the steer batch and merge a burst within the internal idle window.
				host.steerBatcher.enqueue(recipient.name, {
					text: payload,
					kind: "report",
					from,
					...(event.taskId ? { taskId: event.taskId } : {}),
					department: targetDept,
					...(deliverableVersion !== undefined ? { receiptVersion: deliverableVersion } : {}),
					...(flushedReceipts.length > 0 ? { receiptsDone: flushedReceipts } : {}),
					...(flushedMergedItems ? { mergedItems: flushedMergedItems } : flushedGuard ? { guard: flushedGuard } : {}),
				});
				hooks.scheduleIdleSteerFlush(recipient.name);
				// The marker stays set here on purpose: the item only lives in the in-memory batcher, and clearing it before the batch really reaches the
				// manager would lose the recovery notice if the process exits in between. `insertFollowUps` clears it once the batch went out.
				return;
			}
		}
		// An urgent blocker / critical report to a running manager must steer-interrupt immediately, never be queued into the regular followUp buffer.
		const deliveryMode = urgent ? "steer" : undefined;
		const decorated = recipient.role === "manager" ? hooks.decorateOutboundPayload(recipient.name, payload) : undefined;
		const outboundPayload = decorated ? decorated.text : payload;
		void host.pool.insert(recipient.name, outboundPayload, undefined, deliveryMode).then(
			() => {
				decorated?.commit();
				markReceiptDone();
				settleFlushed();
			},
			() => {
				decorated?.release();
				// Replay the decorated payload: the capacity footer (and its `[Tail-alert]`) must survive the handover.
				const handedOver = host.queueHandover(targetDept, {
					...item,
					text: outboundPayload,
					...(flushedReceipts.length > 0 ? { receiptsDone: flushedReceipts } : {}),
				});
				if (handedOver) {
					markReceiptDone();
					settleFlushed();
				}
			},
		);
		return;
	}
	// No deliverable recipient: only a receipt that really landed in a durable sink counts as routed — the department handover book
	// or a durable boss fallback (boss queue/file or a live insert). When the boss fallback was only parked in memory, or the host is
	// closing/stopped, the marker stays set, so a restart still recovers the notice.
	if (host.queueHandover(targetDept, item)) markReceiptDone();
}
