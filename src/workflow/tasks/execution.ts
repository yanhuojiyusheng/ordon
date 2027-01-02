import { existsSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, relative } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { reportFile, sessionFile } from "../../project/paths.js";
import {
	formatTimeoutDiagnostic,
	redactCommandSecrets,
	type TaskOutcome,
	type TimeoutDiagnostic,
} from "../../rack/host.js";
import { resolveMemberModelConfig } from "../../rack/model-spec.js";
import { isSuperiorOf } from "../../team/authz.js";
import type { Member, MemberCost, MemberUsage, Role } from "../../team/types.js";
import { normalizeWriteScopeList } from "../brief.js";
import { classifyProviderApiFault } from "../boss-fault.js";
import { parseReviewVerdict, resolveReviewVerdict } from "../deliverable.js";
import type { TaskLifecycleState } from "../inject.js";
import {
	enrichMemberTaskMetrics,
	extractExplorerFindingsEvidence,
	extractModulesFromPaths,
	profileStorageOf,
	recordExplorerResetCost,
	recordMemberTaskCompletion,
} from "../member-profile.js";
import { appendTaskMetric, usageDelta } from "../metrics.js";
import { clipText, renderReport, summarizeReceipt, type SnapshotMemory } from "../report.js";
import {
	messageFrom,
	type AssignedTaskRecord,
	type QueuedTask,
	type RuntimeHost,
} from "../runtime-types.js";
import { appendTaskHistory, readTaskHistory } from "../task-history.js";
import { clearTaskRun, type TaskStart } from "../task-journal.js";
import { renderPlanMarkdownSection, settlePlanOnDone, stampPlanEpoch } from "../task-plan.js";
import { bumpTaskStateRevision, toRunSnapshot } from "../task-store.js";
import type { UsageSnapshot } from "../task-usage.js";
import { resolveWaitSeconds, type NotificationGuard } from "../wait-barrier.js";
import {
	headCommitOf,
	isSnapshotWorktree,
	pendingGitState,
	repoRoot,
	snapshotWorkingTree,
	type WorkingTreeSnapshot,
} from "../worktree.js";
import {
	cleanupReportTmp,
	OwnershipRefused,
	RowVanished,
	SETTLE_STATES,
	START_STATES,
	type MutateAssignedTasksFn,
	type PendingWithDir,
	type StartGate,
} from "./shared.js";

/** Render the cross-task deliveries recorded for one run, for the turn-end receipt note (pure, so the wording is testable without driving a whole turn). */
export function describeForeignDeliveries(items: readonly { taskId: string; version?: number }[]): string {
	return items
		.map((item) => (typeof item.version === "number" ? `task ${item.taskId} (v${item.version})` : `task ${item.taskId}`))
		.join(", ");
}

/** Sleep for `ms` unless aborted via `signal` (unref'd so retry waits never keep Node alive on shutdown). */
function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
	if (signal.aborted) return Promise.resolve(false);
	if (ms <= 0) return Promise.resolve(true);
	return new Promise<boolean>((resolve) => {
		const onAbort = () => {
			clearTimeout(timer);
			resolve(false);
		};
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve(!signal.aborted);
		}, ms);
		timer.unref?.();
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * Notify the pool a settled task's member belongs to: a temporary pool records its durable auto-dissolve hold
 * (`autoReleasePending`) and immediately runs the dissolve sweep. Without this, an auto-closed read-only
 * explorer/reviewer pool task settles (pending/ledger row removed) while no further sweep is ever triggered, so the
 * pool stays pending true and its members remain on the roster forever. Call only after the task row and pending job
 * are really gone, otherwise the sweep legitimately skips on its own open-task guard.
 */
export function settleMemberPoolAfterTask(host: RuntimeHost, target: string): void {
	if (host.stopped || host.closing) return;
	const poolName = host.reload().members[target]?.pool;
	if (!poolName) return;
	host.drainPoolQueue(poolName);
	void host.onPoolTaskSettled(poolName).catch(() => {});
}

async function settleMemberPoolAfterTaskAsync(host: RuntimeHost, target: string): Promise<void> {
	if (host.stopped || host.closing) return;
	const poolName = host.reload().members[target]?.pool;
	if (!poolName) return;
	host.drainPoolQueue(poolName);
	await host.onPoolTaskSettled(poolName).catch(() => {});
}

const UPSTREAM_API_OR_POLICY_ERROR_RE =
	/\b(?:cyber_policy|content_filter|policy_violation|safety\s+filter|flagged\s+for\s+possible|refused\s+this\s+request|content\s+management\s+policy|server_error|rate_limit(?:_exceeded)?|overloaded_error|service_unavailable|bad_gateway|gateway_timeout|internal_server_error)\b|\bapi\s+error\s*\((?:400|408|429|5\d\d)\)|\bhttp\s+(?:400|408|429|500|502|503|504|529)\b/i;

/**
 * Whether a round failure came from an upstream provider API / safety-filter refusal (e.g. HTTP 400 `cyber_policy`, `server_error`, `429`/`529`)
 * rather than a local timeout, cancellation, or tool failure.
 */
export function isUpstreamApiOrPolicyError(error: string | undefined): boolean {
	if (!error) return false;
	const text = error.trim();
	if (!text) return false;
	if (/^(?:cancelled|aborted|no settle\b)/i.test(text)) return false;
	return UPSTREAM_API_OR_POLICY_ERROR_RE.test(text);
}

export type TimeoutRecord = { taskId: string; generation: number; error: string; detail: string };

export interface ExecutionHooks {
	lastTimeoutByMember: Map<string, TimeoutRecord>;
	unresumedTaskIds: Set<string>;
	reloadAssignedTasks(force?: boolean): void;
	mutateAssignedTasks: MutateAssignedTasksFn;
	releaseQueueSlot(taskId: string, pending: QueuedTask): void;
	ensureActiveUsageBuckets(
		memberName: string,
		generation: number,
		current: UsageSnapshot,
		options?: { now?: number; onlyIfEmpty?: boolean },
	): void;
	startRefusal(
		taskId: string,
		pending: QueuedTask,
		states: readonly TaskLifecycleState[],
		options?: { allowReportedDone?: boolean },
	): StartGate;
	ledgerOwnership(
		taskId: string,
		pending: QueuedTask,
		states?: readonly TaskLifecycleState[],
		startedAt?: number,
	): string | undefined;
	ownershipOfRow(
		row: AssignedTaskRecord | undefined,
		pending: QueuedTask,
		states?: readonly TaskLifecycleState[],
		startedAt?: number,
	): string | undefined;
	summarizeTaskProfileMetrics(taskId: string, target: string, fallbackDurationMs: number): { durationMs?: number; tokens?: number };
	notifyWaitersTaskEnded(
		items: ReadonlyArray<{ taskId: string; target: string; assigner?: string }>,
		options: {
			kind: "done" | "cancelled";
			reason: string;
			skipOwners?: ReadonlySet<string>;
		},
	): void;
	reconcileDependentTasks(triggerTaskId?: string): void;
	executeTaskBody(taskId: string, pending: QueuedTask, reportPath: string): Promise<void>;
}

export function queueTaskForHost(
	host: RuntimeHost,
	hooks: ExecutionHooks,
	taskId: string,
	pending: QueuedTask,
	reportPath: string,
	options?: { requireExistingRow?: boolean },
): Promise<void> {
	const { target } = pending;
	host.pending.set(taskId, pending);
	const previous = host.taskQueues.get(target);
	hooks.reloadAssignedTasks();
	if (options?.requireExistingRow && !host.assignedTasks.has(taskId)) {
		hooks.releaseQueueSlot(taskId, pending);
		throw new RowVanished(taskId);
	}
	if (!host.assignedTasks.has(taskId) || pending.resuming) {
		const assigner = pending.assigner ?? "boss";
		const assignerMember = pending.assigner ? host.team.members[pending.assigner] : undefined;
		const assignerLabel = pending.sender === "user" && !pending.assigner
			? "you"
			: assigner === "boss"
				? "boss"
				: host.codenameOf(assigner);
		try {
			const isolatedRework = pending.reworkPrompt !== undefined && pending.reworkWorktree !== undefined;
			let rowVanished = false;
			hooks.mutateAssignedTasks((tasks, markDirty) => {
				const existing = tasks.get(taskId);
				if (!existing && options?.requireExistingRow) {
					rowVanished = true;
					return;
				}
				if (existing) {
					if (isolatedRework && pending.resuming && existing.state === "active") {
						existing.state = "queued";
					} else if (existing.state === "queued" && !previous && !isolatedRework) {
						existing.state = "active";
					}
					markDirty();
					return;
				}
				tasks.set(taskId, {
					taskId,
					target,
					assigner,
					assignerLabel,
					assignerDepartment: pending.assignerDepartment ?? assignerMember?.department,
					assignerGeneration: pending.assignerGeneration ?? assignerMember?.generation,
					text: pending.text,
					state: previous && host.isSerialTask(target) ? "queued" : "active",
					stateRevision: 1,
					reportPath,
					createdAt: Date.now(),
					generation: pending.generation,
					...(host.options.sessionId ? { run: toRunSnapshot(pending, host.options.sessionId) } : {}),
				});
				markDirty();
			}, { strict: true });
			if (rowVanished) throw new RowVanished(taskId);
		} catch (error) {
			hooks.releaseQueueSlot(taskId, pending);
			throw error;
		}
	}
	const tracked = (previous?.catch(() => {}) ?? Promise.resolve())
		.then(() => hooks.executeTaskBody(taskId, pending, reportPath))
		.finally(() => {
			hooks.releaseQueueSlot(taskId, pending);
			if (host.taskPromises.get(taskId) === tracked) host.taskPromises.delete(taskId);
			if (host.taskQueues.get(target) === tracked) host.taskQueues.delete(target);
			host.draining.delete(tracked);
			try {
				host.cancelMemberLongTaskNudge?.(target);
				host.armTailAlertWake();
			} catch {
				// Tail-alert wake scheduling must never prevent queue cleanup or pool draining.
			}
			if (!host.closing && !host.taskQueues.has(target)) {
				const freedPool = host.team.members[target]?.pool;
				if (freedPool) host.drainPoolQueue(freedPool);
			}
		});
	host.draining.add(tracked);
	host.taskPromises.set(taskId, tracked);
	host.taskQueues.set(target, tracked);
	hooks.unresumedTaskIds.delete(taskId);
	return tracked;
}

async function prepareTaskWorkspace(
	host: RuntimeHost,
	hooks: ExecutionHooks,
	taskId: string,
	pending: QueuedTask,
	active: () => boolean,
): Promise<{
	member: Member;
	startedAt: number;
	prior: TaskStart | undefined;
	isolation: ReturnType<RuntimeHost["isolateFor"]>;
	readOnlySnapshotBound?: boolean;
	releaseMainWriter: (() => void) | undefined;
} | undefined> {
	const { target } = pending;
	host.reload();
	if (host.isWriteTask(target)) {
		await (host.dispatchBatch ??= nextTurn().then(() => { host.dispatchBatch = undefined; }));
	}
	while (active() && !host.closing && host.worktrees.isSettling?.()) {
		await host.worktrees.waitForSettling();
	}
	if (!active() || host.closing) {
		return undefined;
	}
	const hasExplicitTaskWorktree = Boolean(pending.worktreeId || pending.reworkWorktree || pending.started?.worktree);
	const home = hasExplicitTaskWorktree
		? undefined
		: host.homeWorktreeOf(target) ??
			(pending.readOnly === true
				? (() => {
						const dept = host.team.members[target]?.department?.trim();
						const deptWt = dept ? host.worktrees.departmentWorktreeOf(dept) : undefined;
						return deptWt && existsSync(deptWt.path) ? deptWt : undefined;
					})()
				: undefined);
	const homeWarning = home ? await host.bindMemberWorktree(target, home) : undefined;
	if (homeWarning) host.onWarning(`${target} could not settle into the department worktree: ${homeWarning}`);
	if ((!home || homeWarning) && host.worktrees.hasRegisteredDir(target, home?.path)) {
		await host.releaseWorktree(target, { requireConfirmed: true });
	}
	const effectiveWriteTask = host.isWriteTask(target) && pending.readOnly !== true;
	const departmentIsolate = effectiveWriteTask && host.requiresDepartmentIsolation(target, pending.assigner ?? "boss");
	while (
		active() &&
		!host.closing &&
		(host.worktrees.isSettling?.() ||
			(effectiveWriteTask && !pending.isolate && !pending.worktreeId && !pending.reworkWorktree && !departmentIsolate && host.mainWriter))
	) {
		if (host.worktrees.isSettling?.()) {
			await host.worktrees.waitForSettling();
		} else if (host.mainWriter) {
			await host.mainWriter;
		}
	}
	host.reload();
	const member = host.team.members[target];
	if (!active() || host.closing || !member || (member.generation ?? 1) !== pending.generation) return undefined;

	const prior = pending.started;
	const savedCheckout = prior?.worktree;
	const liveReworkWorktree = pending.reworkWorktree ? host.worktreeOf(taskId) : undefined;
	if (
		pending.reworkWorktree &&
		(!liveReworkWorktree ||
			liveReworkWorktree.path !== pending.reworkWorktree.path ||
			liveReworkWorktree.createdAt !== pending.reworkWorktree.createdAt ||
			!existsSync(liveReworkWorktree.path))
	) {
		throw new Error(`Cannot restore the rework task's worktree: ${pending.reworkWorktree.path}`);
	}
	const worktreeKey = pending.worktreeId ?? taskId;
	const existing = liveReworkWorktree ?? (pending.resuming && (!prior || savedCheckout) ? host.worktreeOf(worktreeKey) : undefined);
	if (!pending.reworkWorktree && savedCheckout && (existing?.path !== savedCheckout.path || existing.createdAt !== savedCheckout.createdAt)) {
		throw new Error(`Cannot restore the original task's worktree: ${savedCheckout.path}`);
	}
	const startedAt = prior?.at ?? Date.now();
	const earlyRefusal = pending.reworkPrompt !== undefined ? hooks.ledgerOwnership(taskId, pending, SETTLE_STATES) : undefined;
	if (earlyRefusal !== undefined) {
		if (!active()) return undefined;
		host.onWarning(`Task ${taskId} did not run in this round: ${earlyRefusal}`);
		return undefined;
	}
	host.tracker.begin(target, taskId, { resuming: Boolean(prior), startedAt });
	host.onChange();

	let isolation: ReturnType<RuntimeHost["isolateFor"]> = { isolation: false, reason: "" };
	let readOnlySnapshotBound = false;
	let releaseMainWriter: (() => void) | undefined;
	let stepStartCommit: string | undefined;
	try {
		if (pending.readOnly === true && pending.worktreeId) {
			const snapWt = host.worktreeOf(pending.worktreeId);
			if (!snapWt || !isSnapshotWorktree(snapWt) || !existsSync(snapWt.path)) {
				throw new Error(
					`Cannot bind integration snapshot ${pending.worktreeId}: snapshot worktree is missing on disk.`,
				);
			}
			const snapWarn = await host.bindMemberWorktree(target, snapWt);
			if (snapWarn) {
				throw new Error(`Cannot bind integration snapshot ${pending.worktreeId}: ${snapWarn}`);
			}
			readOnlySnapshotBound = true;
		} else if (pending.worktreeId) {
			const sharedWt = host.worktreeOf(pending.worktreeId);
			if (!sharedWt || !existsSync(sharedWt.path)) {
				throw new Error(`Cannot bind pipeline worktree ${pending.worktreeId}: worktree is missing on disk.`);
			}
			host.worktrees.writers.set(taskId, target);
			const bound = host.bindSharedWorktree(pending.worktreeId, target, sharedWt);
			isolation = {
				isolation: true,
				record: bound.record,
				lockFile: bound.lockFile,
				reason: `isolated in shared pipeline worktree: ${bound.record.path} (branch ${bound.record.branch})`,
				reasonZh: `已在流水线工作树里隔离：${bound.record.path}（分支 ${bound.record.branch}）`,
			};
			stepStartCommit = headCommitOf(bound.record.path);
		} else if (effectiveWriteTask || existing) {
			// When a workflow step explicitly opted out of worktree isolation (`pending.isolate === false`) without
			// department isolation or rework worktree, serialize through `host.mainWriter` instead of silently spawning
			// an orphan step-level `t-*` worktree that the workflow ledger does not track in `wf.worktreeId`.
			const explicitNoIsolate = pending.isolate === false && !existing && !pending.reworkWorktree && !departmentIsolate;
			const verdict = explicitNoIsolate
				? { isolation: false as const, repo: repoRoot(host.cwd), reason: "explicit isolate: false (serial main-dir write)" }
				: host.isolationVerdict(target, Boolean(pending.isolate || pending.reworkWorktree || departmentIsolate));
			host.worktrees.writers.set(taskId, target);
			if (existing || (!prior && verdict.isolation)) {
				isolation = host.isolateFor(taskId, target, verdict, existing, pending.assigner ?? "boss");
				if (isolation.isolation && isolation.warning) {
					host.onWarning(isolation.warning);
				}
			} else if (verdict.repo) {
				while (active() && host.mainWriter) {
					await host.mainWriter;
				}
				if (!active() || host.closing) {
					host.worktrees.writers.delete(taskId);
					return undefined;
				}
				const mainPending = pendingGitState(verdict.repo);
				if (mainPending) {
					throw new Error(
						`The main directory has an unfinished Git operation in progress (${mainPending.kind}); a write task must not land there. Fix or abort it in the main directory first, or run with isolate: true inside an isolated worktree.\n${mainPending.reason}`,
					);
				}
				host.mainWriterMember = target;
				host.mainWriter = new Promise<void>((resolve) => {
					releaseMainWriter = () => {
						if (host.mainWriterMember === target) host.mainWriterMember = undefined;
						host.mainWriter = undefined;
						resolve();
					};
				});
			}
		}
		if (!prior) {
			const worktree = isolation.isolation ? { path: isolation.record.path, createdAt: isolation.record.createdAt } : undefined;
			const started: TaskStart = { at: startedAt, worktree };
			if (host.options.sessionId || stepStartCommit || pending.worktreeId) {
				let refused: string | undefined;
				hooks.mutateAssignedTasks((tasks, markDirty) => {
					const row = tasks.get(taskId);
					refused = hooks.ownershipOfRow(row, pending);
					if (refused !== undefined || !row) return;
					if (host.options.sessionId) {
						if (row.run) {
							row.run.started = started;
						} else {
							row.run = { ...toRunSnapshot(pending, host.options.sessionId), started };
						}
					}
					if (pending.worktreeId) row.worktreeId = pending.worktreeId;
					if (isolation.isolation) row.worktreeBranch = isolation.record.branch;
					if (stepStartCommit) row.worktreeStartCommit = stepStartCommit;
					if (row.startedAt === undefined) row.startedAt = startedAt;
					row.roundStartedAt = startedAt;
					delete row.pausedDurationMs;
					row.lastProgressAt = Math.max(row.lastProgressAt ?? 0, startedAt);
					markDirty();
				});
				if (refused !== undefined) throw new OwnershipRefused(refused);
			}
			pending.started = started;
		}
		(pending as PendingWithDir).dirReady = false;
		return { member, startedAt, prior, isolation, ...(readOnlySnapshotBound ? { readOnlySnapshotBound: true } : {}), releaseMainWriter };
	} catch (error) {
		if (isolation.isolation || readOnlySnapshotBound) {
			await host.releaseWorktree(target).catch(() => {});
		}
		host.worktrees.writers.delete(taskId);
		if (!isolation.isolation && !host.stopped && host.worktrees.isBound(target)) {
			const realHome = host.homeWorktreeOf(target);
			if (!realHome || host.worktrees.boundDirOf(target) !== realHome.path) {
				await host.reconcileHomeBinding(target).catch(() => {});
			}
		}
		releaseMainWriter?.();
		throw error;
	}
}

export function composeTaskPromptForHost(
	host: RuntimeHost,
	hooks: ExecutionHooks,
	taskId: string,
	pending: QueuedTask,
	member: Member,
	prior: TaskStart | undefined,
): { prompt: string; nextSnapshot: SnapshotMemory; consumedTimeout?: TimeoutRecord } {
	const generation = member.generation ?? 1;
	const prevTimeout = hooks.lastTimeoutByMember.get(pending.target);
	const consumedTimeout = prevTimeout && prevTimeout.generation === generation ? prevTimeout : undefined;
	const timeoutNote = consumedTimeout
		? `[Previous-round timeout] The previous round's task ${consumedTimeout.taskId} was aborted due to "${consumedTimeout.error}".\n${consumedTimeout.detail}`
		: undefined;

	if (pending.reworkPrompt) {
		const resumeNote = pending.reworkWorktree
			? `(Note: the last rework did not finish because the session was interrupted; verify the existing changes in the current worktree before continuing task ${taskId}.)`
			: `(Note: the last rework did not finish because the session was interrupted; verify the existing changes before continuing task ${taskId}.)`;
		const latest = host.assignedTasks.get(taskId)?.lastReworkText?.trim();
		const segments = pending.reworkPrompt.split("\n\n");
		const keep = !latest || segments.at(-1)?.includes(latest) === false ? segments : segments.slice(0, -1);
		const supplemental = keep.join("\n\n").trim();
		const recForPlan = host.assignedTasks.get(taskId);
		const ledgerReworkText = recForPlan?.lastReworkText?.trim() ?? "";
		const planKept =
			Boolean(recForPlan?.plan) &&
			ledgerReworkText.length > 0 &&
			pending.reworkPrompt.includes(ledgerReworkText);
		const planGuidance = planKept
			? " The current checklist was kept; continue with plan({ advance: true }) or update it."
			: " Previous plan was reset; if you need a checklist, create it with plan({ steps: [...] }) before calling plan({ advance: true }).";
		const trigger = `Continue task ${taskId}: the latest contract governs the requirements (see the latest [TASKS] state block below; call get_wf({ wfId: "${taskId}" }) for the full text).${planGuidance}`;
		const readOnlyReworkNote = pending.readOnly
			? "[Read-only analysis task] Repository files may not be modified (writing design drafts or temporary artifacts under .pi/ordon/tmp/ is allowed; if code changes are needed, report to the assigner and ask for a write task)."
			: undefined;
		const contextResetReworkNote =
			pending.contextMode === "fresh"
				? "[Fresh context] Prior conversation history was cleared onto a clean root branch; inspect the existing worktree changes and [TASKS] contract fresh before continuing."
				: pending.contextMode === "distilled"
					? "[Distilled context] Prior conversation history was distilled to verified project knowledge on a clean root branch; inspect the existing worktree changes and [TASKS] contract before continuing."
					: undefined;
		const parts = [
			messageFrom(pending.sender, trigger),
			contextResetReworkNote,
			readOnlyReworkNote,
			supplemental || undefined,
			prior ? resumeNote : undefined,
			timeoutNote,
		].filter(Boolean);
		return {
			prompt: parts.join("\n\n"),
			nextSnapshot: { generation },
			consumedTimeout,
		};
	}
	const readOnlyNote = pending.readOnly
		? "[Read-only analysis task] Repository files may not be modified (writing design drafts or temporary artifacts under .pi/ordon/tmp/ is allowed; if code changes are needed, report to the assigner and ask for a write task)."
		: undefined;
	const contextModeNote =
		!prior && pending.contextMode === "fresh"
			? "[Fresh context] Session started on a clean root branch without prior conversation history."
			: !prior && pending.contextMode === "distilled" && member.role !== "explorer"
				? "[Distilled context] Session started on a clean root branch seeded with distilled read-only project knowledge."
				: undefined;
	const trigger = prior
		? `Resume task ${taskId} (verify the outcome of the interrupted operation first; the full task and background are in the latest [TASKS] state block below)`
		: `New task ${taskId} (details in the latest [TASKS] state block below)`;
	const body = [trigger, contextModeNote, readOnlyNote, timeoutNote].filter(Boolean).join("\n\n");
	return {
		prompt: messageFrom(pending.sender, body),
		nextSnapshot: { generation },
		consumedTimeout,
	};
}

export function settleDeliveredReportForHost(
	host: RuntimeHost,
	hooks: ExecutionHooks,
	input: {
		taskId: string;
		pending: QueuedTask;
		reportPath: string;
		startedAt: number;
		cleanupWarning: string | undefined;
	},
): void {
	const { taskId, pending, reportPath, startedAt, cleanupWarning } = input;
	const target = pending.target;
	const assigned = host.assignedTasks.get(taskId);
	if (!assigned || assigned.reportedDone !== true) return;
	if (host.closing) return;
	const ownStarted = pending.started?.at;
	const memberSessionFile = host.team.members[target]?.sessionFile;
	const fallbackReportPath = reportFile(host.paths, taskId, target, pending.generation, memberSessionFile);
	let activeTmp = `${fallbackReportPath}.${process.pid}.tmp`;
	const metricGen = pending.generation ?? host.team.members[target]?.generation ?? 1;
	const hasTrackedBucket = host.usageTracker.hasUnsettledBucket(target, metricGen, taskId);
	const peekedMetric = hasTrackedBucket
		? host.usageTracker.peekTask(target, metricGen, taskId, host.usageOf(target))
		: undefined;
	const shouldWriteNonZeroMetric = Boolean(peekedMetric && (peekedMetric.usage.total > 0 || peekedMetric.cost > 0));
	let refused: string | undefined;
	let published = false;
	let wroteMetricDone = false;
	const explorerAutoClose = host.team.members[target]?.role === "explorer";
	let autoClosedSnapshot: AssignedTaskRecord | undefined;
	let autoClosedHistory: Parameters<typeof appendTaskHistory>[1] | undefined;
	const mutation = hooks.mutateAssignedTasks(
		(tasks, markDirty) => {
			const rec = tasks.get(taskId);
			if (pending.reworkPrompt !== undefined) {
				refused = hooks.ownershipOfRow(rec, pending, SETTLE_STATES, ownStarted);
				if (refused !== undefined) return undefined;
			}
			if (!rec || rec.reportedDone !== true) return undefined;
			const deliveryText = rec.lastReportText?.trim() || "";
			const body = renderReport({
				taskId,
				member: target,
				task: pending.text,
				reply: deliveryText,
				delivery: deliveryText || undefined,
				startedAt,
				finishedAt: Date.now(),
				sessionFile:
					host.pool.sessionOf(target) ??
					sessionFile(host.paths, target, pending.generation, memberSessionFile),
				selfEdits: host.planState.selfEditCount,
				outcome: { status: "done", text: "" },
				cleanupWarning,
			});
			const hasCurrentDeliverable = Boolean(
				rec.deliverablePath &&
					rec.reportPath === rec.deliverablePath &&
					existsSync(rec.deliverablePath),
			);
			const targetReportPath = hasCurrentDeliverable
				? rec.deliverablePath!
				: rec.reportPath && rec.reportPath !== rec.deliverablePath
					? rec.reportPath
					: reportPath !== rec.deliverablePath
						? reportPath
						: fallbackReportPath;
			activeTmp = `${targetReportPath}.${process.pid}.tmp`;
			if (hasCurrentDeliverable) {
				published = true;
			} else {
				try {
					if (existsSync(targetReportPath) && statSync(targetReportPath).isDirectory()) return undefined;
					mkdirSync(dirname(targetReportPath), { recursive: true });
					writeFileSync(activeTmp, body, "utf8");
					renameSync(activeTmp, targetReportPath);
					published = true;
				} catch {
					try {
						unlinkSync(activeTmp);
					} catch {}
					return undefined;
				}
			}
			if (explorerAutoClose || Boolean(rec.reviewOf) || Boolean(rec.workflowId)) {
				if (shouldWriteNonZeroMetric && rec.metricStatus !== "done") {
					rec.metricStatus = "done";
					wroteMetricDone = true;
				}
				const closed = { ...rec };
				tasks.delete(taskId);
				markDirty();
				autoClosedSnapshot = closed;
				return { recSnap: closed };
			}
			if (rec.state !== "pending_review") {
				rec.state = "pending_review";
				if (rec.deliveredAt === undefined) rec.deliveredAt = Date.now();
				markDirty();
			}
			if (shouldWriteNonZeroMetric && rec.metricStatus !== "done") {
				rec.metricStatus = "done";
				wroteMetricDone = true;
				markDirty();
			}
			if (
				host.options.sessionId &&
				rec.run?.sessionId === host.options.sessionId &&
				(ownStarted === undefined ? rec.run.started === undefined : rec.run.started?.at === ownStarted)
			) {
				const live = host.pending.get(taskId);
				if (live === pending || live === undefined || (ownStarted !== undefined && live.started?.at === ownStarted)) {
					clearTaskRun(rec);
					markDirty();
				}
			}
			return { recSnap: { ...rec } };
		},
		{
			onUnpersisted: () => {},
			afterWrite: (res) => {
				if (!res) return;
				if (host.closing) return;
				if (wroteMetricDone) {
					try {
						const finishedAt = Date.now();
						const settled = host.usageTracker.consumeIfNonZero(target, metricGen, taskId, host.usageOf(target), finishedAt);
						if (settled) {
							const metricStart = Math.min(settled.meta.startedAt, finishedAt);
							const round = Math.max(1, (res.recSnap.reworkCount ?? 0) + 1, pending.reworkPrompt !== undefined ? 2 : 1);
							appendTaskMetric(host.paths, {
								version: 1,
								taskId,
								member: target,
								codename: host.codenameOf(target),
								role: settled.meta.role,
								department: settled.meta.department,
								status: "done",
								startedAt: metricStart,
								finishedAt,
								durationMs: settled.durationMs ?? Math.max(0, finishedAt - metricStart),
								usage: settled.usage,
								cost: settled.cost,
								worktree: settled.meta.worktree,
								retries: 0,
								round,
								...(round >= 2 ? { rework: true } : {}),
								...(settled.meta.model ? { model: settled.meta.model } : {}),
								...(res.recSnap.title ? { title: res.recSnap.title } : {}),
								...(res.recSnap.parentTaskId ? { parentTaskId: res.recSnap.parentTaskId } : {}),
								...(res.recSnap.rootTaskId ? { rootTaskId: res.recSnap.rootTaskId } : {}),
							});
							if (!autoClosedSnapshot) {
								try {
									const settledDur = settled.durationMs ?? Math.max(0, finishedAt - metricStart);
									enrichMemberTaskMetrics(profileStorageOf(host.paths), {
										target,
										generation: metricGen,
										taskId,
										...(settledDur > 0 ? { durationMs: settledDur } : {}),
										...(settled.usage.total > 0 ? { tokens: settled.usage.total } : {}),
									});
								} catch {
									// Best-effort profile metric enrichment.
								}
							}
						}
					} catch {
						// A failed metrics write does not block delivery settlement.
					}
				}
				const closed = autoClosedSnapshot;
				if (closed) {
					const finishedAt = Date.now();
					const closedHasDeliverable = Boolean(
						closed.deliverablePath &&
							closed.reportPath === closed.deliverablePath &&
							existsSync(closed.deliverablePath),
					);
					const closedReportPath = closedHasDeliverable
						? closed.deliverablePath!
						: closed.reportPath && closed.reportPath !== closed.deliverablePath
							? closed.reportPath
							: reportPath !== closed.deliverablePath
								? reportPath
								: fallbackReportPath;
					const closedGen = closed.generation ?? host.team.members[target]?.generation ?? 1;
					const closedReworkCount = closed.reworkCount ?? 0;
					const closedTouched = closed.deliverableTouchedFiles?.length ? closed.deliverableTouchedFiles : undefined;
					autoClosedHistory = {
						version: 1,
						taskId,
						assigner: closed.assigner,
						assignerLabel: closed.assignerLabel,
						target,
						targetLabel: host.codenameOf(target),
						...(host.team.members[target]?.role ? { targetRole: host.team.members[target]!.role } : {}),
						targetGeneration: closedGen,
						department: host.team.members[target]?.department ?? closed.assignerDepartment ?? "",
						...(closed.assignerDepartment ? { assignerDepartment: closed.assignerDepartment } : {}),
						...(closed.title ? { title: closed.title } : {}),
						...(closed.parentTaskId ? { parentTaskId: closed.parentTaskId } : {}),
						...(closed.rootTaskId ? { rootTaskId: closed.rootTaskId } : {}),
						...(closed.reviewOf ? { reviewOf: closed.reviewOf } : {}),
						...(closed.followUpOf ? { followUpOf: closed.followUpOf } : {}),
						...(closed.findingRef ? { findingRef: closed.findingRef } : {}),
						...(closed.independent ? { independent: true } : {}),
						...(closed.readOnly === true || closed.run?.readOnly === true ? { readOnly: true } : {}),
						...(closed.dependsOn?.length ? { dependsOn: closed.dependsOn } : {}),
						text: closed.text,
						outcome: "done",
						createdAt: closed.createdAt,
						...(closed.dependenciesSatisfiedAt !== undefined
							? { dependenciesSatisfiedAt: closed.dependenciesSatisfiedAt }
							: {}),
						...(closed.startedAt !== undefined ? { startedAt: closed.startedAt } : {}),
						...(closed.deliveredAt !== undefined ? { deliveredAt: closed.deliveredAt } : {}),
						...(closed.reviewStartedAt !== undefined ? { reviewStartedAt: closed.reviewStartedAt } : {}),
						...(closed.reviewFinishedAt !== undefined ? { reviewFinishedAt: closed.reviewFinishedAt } : {}),
						acceptedAt: finishedAt,
						finishedAt,
						durationMs: Math.max(0, finishedAt - closed.createdAt),
						closedBy: target,
						closedByLabel: host.codenameOf(target),
						reportPath: closedReportPath,
						...(closed.deliverableVersion !== undefined ? { deliverableVersion: closed.deliverableVersion } : {}),
						...(closed.deliverablePath ? { deliverablePath: closed.deliverablePath } : {}),
						...(closed.deliverableVerdict ? { deliverableVerdict: closed.deliverableVerdict } : {}),
						reworkCount: closedReworkCount,
						...(closedTouched ? { touchedFiles: closedTouched } : {}),
						...(closed.plan ? { plan: closed.plan } : {}),
						summary: summarizeReceipt(closed.lastReportText ?? "", undefined, taskId, basename(closedReportPath)),
					};
					try {
						const closedRole = host.team.members[target]?.role;
						const closedFallbackDur = Math.max(0, finishedAt - (closed.startedAt ?? closed.createdAt));
						const closedMetrics = hooks.summarizeTaskProfileMetrics(taskId, target, closedFallbackDur);
						const closedIsReview = Boolean(closed.reviewOf) || closedRole === "reviewer";
						recordMemberTaskCompletion(profileStorageOf(host.paths), {
							taskId,
							target,
							generation: closedGen,
							...(closedRole ? { role: closedRole } : {}),
							title: closed.title,
							text: closed.text,
							finishedAt,
							reworkCount: closedReworkCount,
							touchedFiles: closedTouched,
							fallbackPaths: closed.brief?.files,
							...(closed.lastReportText ? { fallbackText: closed.lastReportText } : {}),
							...(closedMetrics.durationMs !== undefined ? { durationMs: closedMetrics.durationMs } : {}),
							...(closedMetrics.tokens !== undefined ? { tokens: closedMetrics.tokens } : {}),
							...(closed.firstCheckPassed !== undefined ? { firstCheckPassed: closed.firstCheckPassed } : {}),
							...(closedIsReview
								? {
										isReview: true,
										reviewVerdict: resolveReviewVerdict(closed.lastReportText ?? "", closed.deliverableVerdict),
									}
								: {}),
						});
					} catch {
						// Best-effort profile update.
					}
				}
			},
		},
	);
	if (mutation.applied && autoClosedHistory && !host.closing) {
		try {
			appendTaskHistory(host.paths, autoClosedHistory);
		} catch {
			// Best-effort history append.
		}
	}
	if (!mutation.applied) {
		try {
			unlinkSync(activeTmp);
		} catch {
			// A failed cleanup of unpublished staged files does not affect recovery semantics.
		}
		host.onWarning(
			`Task ${taskId} delivery not settled (ledger not persisted, reason=${mutation.reason})${published ? "; report published, to be re-settled on the next recovery" : "; report not published"}`,
		);
	} else if (refused !== undefined) {
		host.onWarning(`Task ${taskId} delivery not settled: ${refused}`);
	} else if (mutation.value && !published) {
		host.onWarning(`Task ${taskId} ledger advanced to pending review, but publishing the report file failed: ${reportPath}`);
	}
	if (host.pending.get(taskId) === pending) host.pending.delete(taskId);
	if (mutation.applied && autoClosedSnapshot) {
		void host.syncMemberContext(target, false).catch(() => {});
		void host
			.releaseTemporaryAfterTask(target, { actor: pending.assigner ?? "boss", triggeredByTaskId: taskId })
			.catch(() => {});
		// The task row (and pending job) are gone now: let its pool record/re-check a deferred auto-dissolve.
		settleMemberPoolAfterTask(host, target);
	}
	host.onChange();
}

export function settleTaskOutcomeForHost(
	host: RuntimeHost,
	hooks: ExecutionHooks,
	input: {
		taskId: string;
		pending: QueuedTask;
		reportPath: string;
		startedAt: number;
		memberRole: Role;
		memberDepartment: string;
		memberModel: string | undefined;
		beforeUsage: { usage: MemberUsage; cost: MemberCost };
		isolation: ReturnType<RuntimeHost["isolateFor"]>;
		beforeMainTree: WorkingTreeSnapshot | undefined;
		outcome: TaskOutcome;
		cleanupWarning: string | undefined;
		retries: number;
		deferReceipt?: boolean;
	},
): { deferredReceipt?: () => void } {
	const { taskId, pending, reportPath, startedAt, isolation, outcome } = input;
	const cleanupWarning = input.cleanupWarning ? redactCommandSecrets(input.cleanupWarning) : undefined;
	const { target, text, assigner } = pending;
	const route = assigner ?? "boss";
	const record = isolation.isolation ? isolation.record : undefined;
	const reply = outcome.text;
	const error = outcome.status === "failed" ? redactCommandSecrets(outcome.error ?? "failed") : undefined;

	let resolvedTimeoutContext: TimeoutDiagnostic | undefined = outcome.timeoutContext;
	if (!resolvedTimeoutContext && outcome.status === "failed" && error && /^no settle\b/.test(error)) {
		const liveStatus = host.tracker.get(target);
		const secMatch = /(\d+)s\b/.exec(error);
		const elapsedSeconds = secMatch ? Number(secMatch[1]) : Math.round(host.config.taskTimeoutMs / 1000);
		const kind: TimeoutDiagnostic["kind"] = error.includes("(max duration ")
			? "max"
			: error.includes("(idle ")
				? "idle"
				: "overall";
		if (liveStatus?.currentTool || liveStatus?.currentToolName) {
			resolvedTimeoutContext = {
				kind,
				elapsedSeconds,
				...(liveStatus.currentToolName ? { toolName: liveStatus.currentToolName } : {}),
				...(liveStatus.currentTool ? { toolSummary: redactCommandSecrets(liveStatus.currentTool), toolActive: true } : {}),
			};
		}
	}
	const effectiveOutcome: TaskOutcome = resolvedTimeoutContext && !outcome.timeoutContext
		? { ...outcome, timeoutContext: resolvedTimeoutContext }
		: outcome;
	const timeoutDetail = effectiveOutcome.status === "failed" && effectiveOutcome.timeoutContext
		? formatTimeoutDiagnostic(effectiveOutcome.timeoutContext)
		: undefined;

	if (timeoutDetail && error) {
		const gen = pending.generation ?? host.team.members[target]?.generation ?? 1;
		hooks.lastTimeoutByMember.set(target, { taskId, generation: gen, error, detail: timeoutDetail });
	} else if (!error) {
		hooks.lastTimeoutByMember.delete(target);
	}

	host.tracker.finish(target, error ? `last task failed: ${error}` : undefined);
	if (host.pending.get(taskId) === pending) host.pending.delete(taskId);
	const finishedAt = Date.now();
	const memberSessionFile = host.team.members[target]?.sessionFile;
	const fallbackRoundReportPath = reportFile(
		host.paths,
		taskId,
		target,
		pending.generation,
		memberSessionFile,
	);
	const foreignDeliveries = (pending.foreignDeliveries ?? []).filter((item) => item.taskId !== taskId);
	const preserveManagerActiveOnApiError = Boolean(
		error && input.memberRole === "manager" && isUpstreamApiOrPolicyError(error),
	);
	const applyOutcome = (tasks: Map<string, AssignedTaskRecord>, markDirty: () => void) => {
		const rec = tasks.get(taskId);
		const refused = hooks.ownershipOfRow(rec, pending, SETTLE_STATES, startedAt);
		if (refused !== undefined) {
			return {
				record: undefined,
				reported: false,
				text: reply,
				metricStatus: outcome.status,
				autoClosed: false,
				planAutoClosedSteps: 0,
				keptActiveOnApiError: false,
				workflowStepUndelivered: false,
				refused,
			};
		}
		const reported = rec?.reportedDone === true;
		const finalText = reported && rec?.lastReportText?.trim() ? rec.lastReportText : foreignDeliveries.length > 0 ? "" : reply;
		const metricStatus = reported ? "done" as const : outcome.status;
		let keptActiveOnApiError = false;
		const isWorkflowStep = Boolean(rec?.workflowId);
		// Mirrors the engine's implicit read-only delivery predicate below: only a readOnly/explorer turn with a reply and no foreign delivery counts as delivered.
		const implicitReadOnlyDelivery =
			!error &&
			(rec?.readOnly === true || input.memberRole === "explorer") &&
			reply.trim().length > 0 &&
			foreignDeliveries.length === 0;
		const workflowStepUndelivered = Boolean(isWorkflowStep && !reported && !implicitReadOnlyDelivery);
		if (rec && (isWorkflowStep || ((input.memberRole === "explorer" || Boolean(rec.reviewOf)) && (!error || reported)))) {
			if (!reported) {
				if (error) {
					rec.lastReportText = timeoutDetail
						? `Failed: ${redactCommandSecrets(error)}; ${timeoutDetail}`
						: `Failed: ${redactCommandSecrets(error)}`;
				} else if (finalText.trim()) {
					rec.lastReportText = redactCommandSecrets(finalText);
				}
				rec.reportPath = fallbackRoundReportPath;
				if (rec.reviewOf) {
					const subjectRec = tasks.get(rec.reviewOf);
					if (subjectRec) {
						// An explicit `reviewOfVersion` (including 0 = the pre-deliverable submission) pins the reviewed version:
						// a verdict for an older version must not be stamped onto a newer deliverable. Only legacy rows without the
						// field keep the permissive fallback onto the subject's current version.
						const reviewedVer = rec.reviewOfVersion;
						const currentSubjectVer = subjectRec.deliverableVersion ?? 0;
						if (reviewedVer === undefined || currentSubjectVer <= reviewedVer) {
							const cleanSummary = clipText(
								redactCommandSecrets(finalText).replace(/\r?\n+/g, " ").replace(/\s+/g, " ").trim(),
								90,
								"…",
							);
							subjectRec.reviewVerdict = {
								status: resolveReviewVerdict(finalText, rec.deliverableVerdict),
								reviewer: target,
								reviewerLabel: host.codenameOf(target),
								reviewerGeneration: host.team.members[target]?.generation ?? 1,
								reviewTaskId: taskId,
								...(currentSubjectVer >= 1
									? { forVersion: currentSubjectVer }
									: (reviewedVer ?? 0) >= 1
										? { forVersion: reviewedVer ?? 0 }
										: {}),
								...(cleanSummary ? { summary: cleanSummary } : {}),
								reportPath: relative(host.paths.projectRoot, fallbackRoundReportPath),
								at: Date.now(),
							};
							subjectRec.reviewFinishedAt = subjectRec.reviewVerdict.at;
							bumpTaskStateRevision(subjectRec);
						}
					}
				}
			}
			const autoOutcomeDone = (!error && !workflowStepUndelivered) || reported;
			const settledAutoPlan = autoOutcomeDone
				? settlePlanOnDone(rec.plan, finishedAt)
				: { plan: rec.plan, autoClosedSteps: 0 };
			if (settledAutoPlan.plan && settledAutoPlan.plan !== rec.plan) {
				rec.plan = settledAutoPlan.plan;
				stampPlanEpoch(rec);
			}
			if (!host.closing) rec.metricStatus = metricStatus;
			clearTaskRun(rec);
			const closedSnapshot = { ...rec };
			tasks.delete(taskId);
			markDirty();
			return {
				record: closedSnapshot,
				reported,
				text: finalText,
				metricStatus,
				autoClosed: true,
				planAutoClosedSteps: settledAutoPlan.autoClosedSteps,
				keptActiveOnApiError: false,
				workflowStepUndelivered,
				refused: undefined,
			};
		}
		if (rec && !error) {
			if (!reported) {
				if (finalText.trim()) rec.lastReportText = redactCommandSecrets(finalText);
				rec.reportPath = fallbackRoundReportPath;
			}
			if (!host.closing) rec.metricStatus = metricStatus;
			clearTaskRun(rec);
			rec.state = "pending_review";
			if (rec.deliveredAt === undefined) rec.deliveredAt = finishedAt;
			bumpTaskStateRevision(rec);
			markDirty();
		} else if (rec && error) {
			if (preserveManagerActiveOnApiError && !reported) {
				rec.state = "active";
				rec.reportPath = fallbackRoundReportPath;
				rec.metricStatus = undefined;
				clearTaskRun(rec);
				bumpTaskStateRevision(rec);
				keptActiveOnApiError = true;
				markDirty();
			} else {
				if (!host.pending.has(taskId)) {
					rec.state = "pending_review";
					if (rec.deliveredAt === undefined) rec.deliveredAt = finishedAt;
				}
				if (!reported) {
					rec.lastReportText = timeoutDetail
						? `Failed: ${redactCommandSecrets(error)}; ${timeoutDetail}`
						: `Failed: ${redactCommandSecrets(error)}`;
					rec.reportPath = fallbackRoundReportPath;
				}
				if (!host.closing) rec.metricStatus = metricStatus;
				clearTaskRun(rec);
				bumpTaskStateRevision(rec);
				markDirty();
			}
		}
		return { record: rec ? { ...rec } : undefined, reported, text: finalText, metricStatus, autoClosed: false, planAutoClosedSteps: 0, keptActiveOnApiError, workflowStepUndelivered, refused: undefined };
	};
	let reportError: string | undefined;
	let autoClosedHistory: Parameters<typeof appendTaskHistory>[1] | undefined;
	const mutation = hooks.mutateAssignedTasks(applyOutcome, {
		onUnpersisted: () => {},
		afterWrite: (res) => {
			if (host.closing || res.refused !== undefined || !res.record) return;
			const archivedAsDelivered = res.autoClosed && res.reported;
			const hasCurrentDeliverable = Boolean(
				res.reported &&
					res.record.deliverablePath &&
					res.record.reportPath === res.record.deliverablePath &&
					existsSync(res.record.deliverablePath),
			);
			const nonDeliverableRoundPath =
				res.record.reportPath && res.record.reportPath !== res.record.deliverablePath
					? res.record.reportPath
					: reportPath !== res.record.deliverablePath
						? reportPath
						: fallbackRoundReportPath;
			const writeReportPath = hasCurrentDeliverable
				? res.record.deliverablePath!
				: res.reported
					? nonDeliverableRoundPath
					: fallbackRoundReportPath;
			const body = renderReport({
				taskId,
				member: target,
				task: text,
				reply: res.text,
				delivery: res.reported ? res.record.lastReportText?.trim() || undefined : undefined,
				error: archivedAsDelivered ? undefined : error,
				startedAt,
				finishedAt,
				sessionFile:
					host.pool.sessionOf(target) ??
					sessionFile(host.paths, target, pending.generation, memberSessionFile),
				selfEdits: host.planState.selfEditCount,
				planMarkdown: res.autoClosed ? renderPlanMarkdownSection(res.record.plan) : undefined,
				outcome: archivedAsDelivered
					? { status: "done", text: res.text }
					: res.reported && res.text !== reply ? { ...effectiveOutcome, text: res.text } : effectiveOutcome,
				cleanupWarning,
			});
			if (!hasCurrentDeliverable) {
				try {
					mkdirSync(dirname(writeReportPath), { recursive: true });
					const tmp = `${writeReportPath}.${process.pid}.tmp`;
					writeFileSync(tmp, body, "utf8");
					renameSync(tmp, writeReportPath);
				} catch (err) {
					reportError = (err as Error).message;
					cleanupReportTmp(writeReportPath);
				}
			}
			try {
				const afterUsage = host.usageOf(target);
				const tracked = host.usageTracker.consumeTask(target, input.pending.generation, taskId, afterUsage, finishedAt);
				const metricStart = tracked ? Math.min(tracked.meta.startedAt, finishedAt) : startedAt;
				const round = Math.max(1, (res.record.reworkCount ?? 0) + 1, input.pending.reworkPrompt !== undefined ? 2 : 1);
				appendTaskMetric(host.paths, {
					version: 1,
					taskId,
					member: target,
					codename: host.codenameOf(target),
					role: input.memberRole,
					department: host.team.members[target]?.department ?? input.memberDepartment,
					status: res.metricStatus,
					startedAt: metricStart,
					finishedAt,
					durationMs: tracked?.durationMs ?? Math.max(0, finishedAt - metricStart),
					usage: tracked ? tracked.usage : usageDelta(input.beforeUsage.usage, afterUsage.usage),
					cost: tracked ? tracked.cost : Math.max(0, afterUsage.cost - input.beforeUsage.cost),
					worktree: Boolean(record),
					retries: input.retries,
					round,
					...(round >= 2 ? { rework: true } : {}),
					...(input.memberModel ? { model: input.memberModel } : {}),
					...(res.record.title ? { title: res.record.title } : {}),
					...(res.record.parentTaskId ? { parentTaskId: res.record.parentTaskId } : {}),
					...(res.record.rootTaskId ? { rootTaskId: res.record.rootTaskId } : {}),
				});
			} catch {
				// A failed metrics write does not block receipt delivery.
			}
			if (res.autoClosed) {
				const autoClosedGen = res.record.generation ?? host.team.members[target]?.generation ?? 1;
				const autoClosedReworks = res.record.reworkCount ?? 0;
				const autoClosedTouched = res.record.deliverableTouchedFiles?.length ? res.record.deliverableTouchedFiles : undefined;
				autoClosedHistory = {
					version: 1,
					taskId,
					assigner: res.record.assigner,
					assignerLabel: res.record.assignerLabel,
					target,
					targetLabel: host.codenameOf(target),
					...(host.team.members[target]?.role ? { targetRole: host.team.members[target]!.role } : {}),
					targetGeneration: autoClosedGen,
					department: host.team.members[target]?.department ?? res.record.assignerDepartment ?? "",
					...(res.record.assignerDepartment ? { assignerDepartment: res.record.assignerDepartment } : {}),
					...(res.record.title ? { title: res.record.title } : {}),
					...(res.record.parentTaskId ? { parentTaskId: res.record.parentTaskId } : {}),
					...(res.record.rootTaskId ? { rootTaskId: res.record.rootTaskId } : {}),
					...(res.record.reviewOf ? { reviewOf: res.record.reviewOf } : {}),
					...(res.record.followUpOf ? { followUpOf: res.record.followUpOf } : {}),
					...(res.record.findingRef ? { findingRef: res.record.findingRef } : {}),
					...(res.record.independent ? { independent: true } : {}),
					...(res.record.readOnly === true || res.record.run?.readOnly === true ? { readOnly: true } : {}),
					...(res.record.dependsOn?.length ? { dependsOn: res.record.dependsOn } : {}),
					text: res.record.text,
					outcome: error && !res.reported ? "cancelled" : res.workflowStepUndelivered ? "cancelled" : "done",
					createdAt: res.record.createdAt,
					...(res.record.dependenciesSatisfiedAt !== undefined
						? { dependenciesSatisfiedAt: res.record.dependenciesSatisfiedAt }
						: {}),
					...(res.record.startedAt !== undefined ? { startedAt: res.record.startedAt } : {}),
					...(res.record.deliveredAt !== undefined ? { deliveredAt: res.record.deliveredAt } : {}),
					finishedAt,
					durationMs: Math.max(0, finishedAt - res.record.createdAt),
					closedBy: target,
					closedByLabel: host.codenameOf(target),
					reportPath:
						hasCurrentDeliverable
							? res.record.deliverablePath!
							: fallbackRoundReportPath,
					...(res.record.deliverableVersion !== undefined ? { deliverableVersion: res.record.deliverableVersion } : {}),
					...(res.record.deliverablePath ? { deliverablePath: res.record.deliverablePath } : {}),
					...(res.record.deliverableVerdict ? { deliverableVerdict: res.record.deliverableVerdict } : {}),
					reworkCount: autoClosedReworks,
					...(autoClosedTouched ? { touchedFiles: autoClosedTouched } : {}),
					...(res.record.plan ? { plan: res.record.plan } : {}),
					...(res.planAutoClosedSteps > 0 ? { planAutoClosedSteps: res.planAutoClosedSteps } : {}),
					summary: summarizeReceipt(
						res.text,
						undefined,
						taskId,
						basename(
							hasCurrentDeliverable
								? res.record.deliverablePath!
								: fallbackRoundReportPath,
						),
					),
				};
				try {
					const autoRole = host.team.members[target]?.role ?? input.memberRole;
					const autoFallbackDur = Math.max(0, finishedAt - (res.record.startedAt ?? res.record.createdAt));
					const autoMetrics = hooks.summarizeTaskProfileMetrics(taskId, target, autoFallbackDur);
					const autoIsReview = Boolean(res.record.reviewOf) || autoRole === "reviewer";
					let explorerFindings: ReturnType<typeof extractExplorerFindingsEvidence> | undefined;
					if (autoRole === "explorer") {
						const siblingFlaggedModules = new Set<string>();
						const scopeRoot = res.record.rootTaskId ?? res.record.parentTaskId;
						try {
							for (const live of host.assignedTasks.values()) {
								if (live.taskId === taskId || live.target === target) continue;
								if (scopeRoot && (live.rootTaskId ?? live.parentTaskId) !== scopeRoot) continue;
								const v = live.reviewVerdict?.status;
								if (v === "changes_required" || v === "gaps_found") {
									for (const mod of extractModulesFromPaths(live.deliverableTouchedFiles ?? live.brief?.files)) {
										siblingFlaggedModules.add(mod);
									}
								}
							}
							for (const hist of readTaskHistory(host.paths, 120)) {
								if (hist.taskId === taskId || hist.target === target) continue;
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
							...(autoClosedTouched ?? []),
							...(res.record.brief?.files ?? []),
						]);
						const expBody = res.record.lastReportText || res.text;
						explorerFindings = extractExplorerFindingsEvidence({
							independent: res.record.independent !== false,
							body: expBody,
							verification: res.record.deliverableVerifySummary,
							modules: expMods,
							siblingFlaggedModules,
						});
					}
					recordMemberTaskCompletion(profileStorageOf(host.paths), {
						taskId,
						target,
						generation: autoClosedGen,
						...(autoRole ? { role: autoRole } : {}),
						title: res.record.title,
						text: res.record.text,
						finishedAt,
						reworkCount: autoClosedReworks,
						touchedFiles: autoClosedTouched,
						fallbackPaths: res.record.brief?.files,
						...(res.text || res.record.lastReportText ? { fallbackText: res.text || res.record.lastReportText } : {}),
						...(autoMetrics.durationMs !== undefined ? { durationMs: autoMetrics.durationMs } : {}),
						...(autoMetrics.tokens !== undefined ? { tokens: autoMetrics.tokens } : {}),
						...(res.record.firstCheckPassed !== undefined ? { firstCheckPassed: res.record.firstCheckPassed } : {}),
						...(autoIsReview
							? {
									isReview: true,
									reviewVerdict: resolveReviewVerdict(
										res.text || res.record.lastReportText || "",
										res.record.deliverableVerdict,
									),
								}
							: {}),
						...(explorerFindings ? { explorerFindings } : {}),
					});
				} catch {
					// Best-effort profile update.
				}
			}
		},
	});
	if (mutation.applied && autoClosedHistory && !host.closing) {
		try {
			appendTaskHistory(host.paths, autoClosedHistory);
		} catch {
			// Best-effort history append.
		}
	}
	if (!mutation.applied) {
		host.onWarning(
			`Task ${taskId} ledger not persisted (reason=${mutation.reason}); this delivery is not settled and the official report was not written; the member session output stays in its original session file (${host.pool.sessionOf(target) ?? sessionFile(host.paths, target, pending.generation, memberSessionFile)}).`,
		);
		hooks.notifyWaitersTaskEnded([{ taskId, target, assigner: route }], {
			kind: "cancelled",
			reason: `ledger not persisted (reason=${mutation.reason}); delivery unsettled`,
		});
		host.onChange();
		return {};
	}
	const {
		record: assigned,
		reported: alreadyReportedDone,
		autoClosed,
		keptActiveOnApiError,
		refused,
	} = mutation.value;
	void host.syncMemberContext(target, true).catch(() => {});
	if (refused !== undefined) {
		if (host.pending.get(taskId) === pending) host.pending.delete(taskId);
		host.onWarning(`Task ${taskId} output for this round was not settled: ${refused}`);
		hooks.notifyWaitersTaskEnded([{ taskId, target, assigner: route }], {
			kind: "cancelled",
			reason: refused,
		});
		host.onChange();
		return {};
	}
	if (!assigned) {
		hooks.notifyWaitersTaskEnded([{ taskId, target, assigner: route }], {
			kind: "cancelled",
			reason: "the task was settled or removed",
		});
		host.onChange();
		return {};
	}
	host.onChange();
	if (!alreadyReportedDone) {
		host.evictStaleNotificationsForTask(taskId);
	}

	const hasSettledDeliverable = Boolean(
		alreadyReportedDone &&
			assigned?.deliverablePath &&
			assigned.reportPath === assigned.deliverablePath &&
			existsSync(assigned.deliverablePath),
	);
	const effectiveReportPath = hasSettledDeliverable
		? assigned!.deliverablePath!
		: alreadyReportedDone
			? assigned?.reportPath && assigned.reportPath !== assigned.deliverablePath
				? assigned.reportPath
				: reportPath !== assigned?.deliverablePath
					? reportPath
					: fallbackRoundReportPath
			: fallbackRoundReportPath;
	const summary = summarizeReceipt(
		foreignDeliveries.length > 0 && !alreadyReportedDone ? "" : reply,
		error,
		taskId,
		basename(effectiveReportPath),
		undefined,
		timeoutDetail,
	);
	const who = host.codenameOf(target);
	const reportNote = reportError ? `, report not persisted: ${reportError}` : route === "boss" ? `, report ${basename(effectiveReportPath)}` : "";
	const routeNote = route === "boss" ? "" : `, receipt goes to you ${host.codenameOf(route)}: summarize and report to boss`;
	const autoClosedTag = autoClosed
		? assigned?.reviewOf
			? ` · review of ${assigned.reviewOf} complete · auto-closed`
			: assigned?.workflowNodeKind === "eval"
				? " · evaluation complete · auto-closed"
				: " · investigation complete · auto-closed"
		: "";
	const header = `[reply from ${who}] (task ${taskId}${routeNote}${reportNote}${autoClosedTag})`;
	const isolationNote = record
		? record.parentPath
			? `\n\n[worktree] Changes are in ${record.path} (branch ${record.branch}, department base ${record.base}); after acceptance, merge them into the department main branch with worktree({ action: "merge", taskId: "${taskId}" })`
			: `\n\n[worktree] Changes are in ${record.path} (branch ${record.branch}, base ${record.base}); after boss accepts them, merge with the worktree tool (taskId: "${taskId}") or /ordon worktree merge ${taskId}`
		: isolation.reason
			? `\n\n[worktree] ${isolation.reason}`
			: "";
	const endedWithoutDeliver = Boolean(
		!error && !alreadyReportedDone && assigned && !autoClosed && !reply.trim() && foreignDeliveries.length === 0,
	);
	const finishReminder = endedWithoutDeliver
		? `\n\n[ENDED WITHOUT DELIVER] ${who}'s turn ended for task ${taskId} with no formal deliverable and no reply text (report: ${basename(effectiveReportPath)}). Inspect via get_wf({ wfId: "${assigned.workflowId ?? taskId}" }), start a rework round via create_wf({ wfId: "${assigned.workflowId ?? taskId}", ... }), or cancel via finish_wf({ wfId: "${assigned.workflowId ?? taskId}", outcome: "cancelled" }).`
		: !error && !alreadyReportedDone && assigned && !autoClosed
			? `\n\n[ordon] Task ${taskId} is not settled yet; call finish_wf({ wfId: "${assigned.workflowId ?? taskId}" }) or start a rework round via create_wf({ wfId: "${assigned.workflowId ?? taskId}", ... }).`
			: "";
	const foreignNote = foreignDeliveries.length > 0 && !alreadyReportedDone
		? `\n\n[ordon] This turn registered ${describeForeignDeliveries(foreignDeliveries)}, which is not a delivery for task ${taskId}: task ${taskId} is still unsettled, and its body is not borrowed from that other delivery.`
		: "";
	const apiActiveNote = keptActiveOnApiError
		? `\n\n[ordon] Task ${taskId} stayed active (not dropped to pending_review) because this was an upstream API/safety-filter interruption on a manager coordination task. Incoming subordinate receipts or a talk (rephrasing or steering clear of flagged content) will resume ${who} directly; use finish_wf({ wfId: "${assigned.workflowId ?? taskId}", outcome: "cancelled" }) only to cancel it.`
		: "";
	let workflowHandledTurnEnd = false;
	if (!host.closing && !alreadyReportedDone && assigned.workflowId && assigned.workflowNodeId) {
		const isImplicitReadOnlyDelivery =
			!error &&
			(assigned.readOnly === true || input.memberRole === "explorer") &&
			reply.trim().length > 0 &&
			foreignDeliveries.length === 0;
		const memberObj = host.team.members[target];
		if (isImplicitReadOnlyDelivery && memberObj) {
			const wfRes = host.onWorkflowTaskDelivered({
				taskId,
				workflowId: assigned.workflowId,
				workflowNodeId: assigned.workflowNodeId,
				sender: memberObj,
				senderLabel: who,
				deliverableVersion: 0,
				summary: reply,
				body: reply,
				deliverablePath: effectiveReportPath,
			});
			workflowHandledTurnEnd = wfRes.suppressDefaultReceipt;
		} else {
			const failReason = error
				? timeoutDetail
					? `${error}; ${timeoutDetail}`
					: error
				: "Step turn ended without calling deliver.";
			workflowHandledTurnEnd = host.onWorkflowTaskFailed({
				taskId,
				workflowId: assigned.workflowId,
				workflowNodeId: assigned.workflowNodeId,
				reason: failReason,
				...(reply.trim() ? { fallbackText: reply } : {}),
				reportPath: effectiveReportPath,
				senderName: target,
			});
		}
	}
	let deferredReceipt: (() => void) | undefined;
	if (!host.closing && !alreadyReportedDone && !workflowHandledTurnEnd) {
		const warning = cleanupWarning ? `\n\n[worktree] ${cleanupWarning}` : "";
		host.emitViz({
			kind: "message",
			from: target,
			fromLabel: host.codenameOf(target),
			to: route,
			toLabel: route === "boss" ? "boss" : host.codenameOf(route),
			messageKind: "receipt",
			ok: !error,
			taskId,
			summary: error ? `Failed: ${error}` : summary,
		});
		const settleGuard: NotificationGuard = autoClosed
			? { category: "system", taskId, emittedAt: Date.now() }
			: assigned.state === "pending_review"
				? {
						category: "deliver",
						taskId,
						...(assigned.stateRevision !== undefined ? { taskRevision: assigned.stateRevision } : {}),
						...(assigned.deliverableVersion !== undefined ? { deliverableVersion: assigned.deliverableVersion } : {}),
						reworkCount: assigned.reworkCount ?? 0,
						emittedAt: Date.now(),
					}
				: {
						category: "blocker",
						taskId,
						...(assigned.stateRevision !== undefined ? { taskRevision: assigned.stateRevision } : {}),
						...(assigned.deliverableVersion !== undefined ? { deliverableVersion: assigned.deliverableVersion } : {}),
						reworkCount: assigned.reworkCount ?? 0,
						emittedAt: Date.now(),
					};
		const isUrgentSettle = Boolean(error || cleanupWarning || endedWithoutDeliver);
		const emitReceipt = () => {
			host.deliverReceipt(route, `${header}\n${summary}${isolationNote}${warning}${foreignNote}${apiActiveNote}${finishReminder}`, {
				from: host.codenameOf(target),
				taskId,
				department: pending.assignerDepartment,
				generation: pending.assignerGeneration,
				urgent: isUrgentSettle,
				deferrable: !isUrgentSettle,
				eventType: isUrgentSettle ? "blocker" : "delivery",
				guard: settleGuard,
			});
		};
		if (input.deferReceipt) deferredReceipt = emitReceipt;
		else emitReceipt();
	}
	if (!host.closing && (error || autoClosed || assigned?.state === "pending_review")) {
		hooks.reconcileDependentTasks(taskId);
	}
	if (!host.closing && autoClosed) {
		host.worktrees.cleanupScratchWorktrees((entry) => entry.ownerTaskId === taskId);
		// Wake external edges for every auto-closed task, including a failed/undelivered step whose history row
		// (already persisted above) has outcome "cancelled". Passing the "done" hint is deliberate: the external edge
		// outcome is judged from the persisted history by `evaluateExternalEdge` (a cancelled row skips the edge), while
		// the `cancelled` hint would rewrite the owning workflow's node (already marked `blocked` with the real failure
		// reason by `onWorkflowTaskFailed`) into `cancelled`, losing that reason and force-archiving the workflow as
		// cancelled while parallel branches are still in flight. With "done", that node is left untouched (only
		// `running` nodes are touched) and the downstream workflow still converges.
		host.onWorkflowTaskSettled(taskId, "done");
	}
	return deferredReceipt ? { deferredReceipt } : {};
}

export function requeueSurvivingConcurrentTasksForHost(host: RuntimeHost, hooks: ExecutionHooks, target: string): void {
	if (host.stopped || host.closing || host.isPaused || host.stoppingMembers.has(target)) return;
	for (const otherId of [...host.concurrentTasks]) {
		const otherPending = host.pending.get(otherId);
		if (!otherPending || otherPending.target !== target) continue;
		host.concurrentTasks.delete(otherId);
		if (otherPending.cancellation.signal.aborted || otherPending.settledByFinish) {
			if (host.pending.get(otherId) === otherPending) host.pending.delete(otherId);
			continue;
		}
		const otherAssigned = host.assignedTasks.get(otherId);
		if (otherAssigned?.reportedDone) {
			if (host.pending.get(otherId) === otherPending) host.pending.delete(otherId);
			continue;
		}
		const otherReportPath =
			otherAssigned?.reportPath ??
			reportFile(
				host.paths,
				otherId,
				otherPending.target,
				otherPending.generation,
				host.team.members[otherPending.target]?.sessionFile,
			);
		try {
			void queueTaskForHost(host, hooks, otherId, otherPending, otherReportPath, { requireExistingRow: true }).catch(() => {});
		} catch (error) {
			host.onWarning(`Re-queue concurrent task ${otherId} failed: ${(error as Error).message}`);
		}
	}
}

function dropActivatedUsage(host: RuntimeHost, taskId: string, pending: QueuedTask): void {
	host.usageTracker.cancelTask(pending.target, pending.generation, taskId, host.usageOf(pending.target));
	pending.metricBaseline = undefined;
}

function abandonScheduledRun(
	host: RuntimeHost,
	hooks: ExecutionHooks,
	taskId: string,
	pending: QueuedTask,
	reason: string,
): void {
	const target = pending.target;
	host.onWarning(`Task ${taskId} did not run in this round: ${reason}`);
	dropActivatedUsage(host, taskId, pending);
	hooks.releaseQueueSlot(taskId, pending);
	hooks.notifyWaitersTaskEnded([{ taskId, target, assigner: pending.assigner }], {
		kind: "cancelled",
		reason,
	});
	host.onChange();
}

export async function executeTaskBodyForHost(
	host: RuntimeHost,
	hooks: ExecutionHooks,
	taskId: string,
	pending: QueuedTask,
	reportPath: string,
): Promise<void> {
	const { target, cancellation } = pending;
	const active = () => !host.stopped && !cancellation.signal.aborted && host.pending.get(taskId) === pending;
	if (!active() || host.closing) {
		if (cancellation.signal.aborted) requeueSurvivingConcurrentTasksForHost(host, hooks, target);
		return;
	}
	const assignedBeforeStart = host.assignedTasks.get(taskId);
	const startedAsLinkedReview = Boolean(assignedBeforeStart?.reviewOf);
	const startedAsWorkflowStep = Boolean(assignedBeforeStart?.workflowId);
	const deliveredBeforeStart =
		assignedBeforeStart?.reportedDone === true &&
		(pending.reworkPrompt === undefined || assignedBeforeStart.state === "pending_review");
	if ((!pending.resuming || pending.resumedBeforeDelivery) && deliveredBeforeStart) {
		settleDeliveredReportForHost(host, hooks, { taskId, pending, reportPath, startedAt: pending.acceptedAt, cleanupWarning: undefined });
		hooks.releaseQueueSlot(taskId, pending);
		host.onChange();
		return;
	}

	// A restored-wait stamp is bound to one task id: only the task the member was actually waiting on may re-enter
	// `resumeWait`. Consume (clear) the stamp through a helper so the property read is never narrowed away by the
	// earlier `delete` across awaits, and so it can never leak into another attempt or a queued sibling.
	const consumeResumeWait = (): QueuedTask["resumeWait"] => {
		const stamp = pending.resumeWait;
		delete pending.resumeWait;
		return stamp?.taskId === taskId ? stamp : undefined;
	};
	let activeResumeWait = consumeResumeWait();
	let startedAt = pending.started?.at ?? Date.now();
	let releaseMainWriter: (() => void) | undefined;
	let isolation: ReturnType<RuntimeHost["isolateFor"]> = { isolation: false, reason: "" };
	let readOnlySnapshotBound = false;
	let outcome: TaskOutcome = { status: "failed", text: "", error: "not started" };
	let cleanupWarning: string | undefined;
	let retries = 0;
	let pausedByProviderFault = false;
	let beforeUsage = host.usageOf(target);
	let memberRole: Role = "worker";
	let memberDepartment = "";
	let memberModel: string | undefined;
	let beforeMainTree: WorkingTreeSnapshot | undefined;
	let appliedWriteScope = false;
	try {
		const prepared = await prepareTaskWorkspace(host, hooks, taskId, pending, active).catch((error: unknown) => {
			if (!(error instanceof OwnershipRefused)) throw error;
			return error;
		});
		if (prepared instanceof OwnershipRefused) {
			if (!active()) return;
			host.onWarning(`Task ${taskId} did not run in this round: ${prepared.reason}`);
			hooks.releaseQueueSlot(taskId, pending);
			hooks.notifyWaitersTaskEnded([{ taskId, target, assigner: pending.assigner }], {
				kind: "cancelled",
				reason: prepared.reason,
			});
			host.onChange();
			return;
		}
		if (!prepared) {
			if (cancellation.signal.aborted) requeueSurvivingConcurrentTasksForHost(host, hooks, target);
			return;
		}
		const { member, prior } = prepared;
		startedAt = prepared.startedAt;
		isolation = prepared.isolation;
		readOnlySnapshotBound = prepared.readOnlySnapshotBound === true;
		releaseMainWriter = prepared.releaseMainWriter;
		memberRole = member.role;
		memberDepartment = member.department;
		memberModel = resolveMemberModelConfig(member, host.config, host.defaultModel, host.team).model;
		const requestedContextMode = pending.contextMode;
		const independentTask = host.assignedTasks.get(taskId)?.independent === true;
		if (!prior) {
			if (memberRole === "explorer") {
				// Clean-room independent acceptance must never inherit the explorer's previous conclusions: a legacy/bypassed
				// contextMode:"continue" or a rework without an explicit reset mode still forces a clean reset.
				const cleanRoomReset =
					independentTask &&
					(requestedContextMode === "continue" || (pending.reworkPrompt !== undefined && requestedContextMode === undefined));
				if (requestedContextMode === "fresh") {
					await host.pool
						.resetMemberContext?.(target, "fresh", {
							reason: pending.reworkPrompt ? `rework:${taskId}` : `task:${taskId}`,
							waitIdleMs: 30_000,
							signal: cancellation.signal,
						})
						.catch(() => undefined);
				} else if (
					(requestedContextMode !== "continue" &&
						(pending.reworkPrompt === undefined || requestedContextMode === "distilled")) ||
					cleanRoomReset
				) {
					await host.pool
						.resetExplorerContext?.(target, { ensure: true, waitIdleMs: 30_000, signal: cancellation.signal })
						.catch(() => undefined);
				}
			} else if (requestedContextMode === "fresh" || requestedContextMode === "distilled") {
				await host.pool
					.resetMemberContext?.(target, requestedContextMode, {
						reason: pending.reworkPrompt ? `rework:${taskId}` : `task:${taskId}`,
						inlineTokenLimit: host.config.cloneInlineTokenLimit,
						waitIdleMs: 30_000,
						signal: cancellation.signal,
					})
					.catch(() => undefined);
			}
			if (!active()) {
				if (cancellation.signal.aborted) requeueSurvivingConcurrentTasksForHost(host, hooks, target);
				return;
			}
		}
		beforeUsage = host.usageOf(target);
		pending.metricBaseline = {
			startedAt,
			beforeUsage,
			memberRole,
			memberDepartment,
			memberModel,
			worktree: isolation.isolation,
		};
		const activatedAt = Date.now();
		host.usageTracker.activatePrimary(
			taskId,
			{
				member: target,
				generation: pending.generation,
				role: memberRole,
				department: memberDepartment,
				...(memberModel ? { model: memberModel } : {}),
				worktree: isolation.isolation,
				startedAt,
			},
			beforeUsage,
			activatedAt,
		);
		if (!host.isSerialTask(target)) {
			hooks.ensureActiveUsageBuckets(target, pending.generation, beforeUsage, { now: activatedAt });
		}

		const earlyGate = hooks.startRefusal(taskId, pending, SETTLE_STATES);
		if (earlyGate?.kind === "stale") {
			if (!active()) return;
			abandonScheduledRun(host, hooks, taskId, pending, earlyGate.reason);
			return;
		}
		if (isolation.isolation) await host.pool.setMemberDir(target, isolation.record.path, isolation.lockFile);
		else if (host.isWriteTask(target) && pending.readOnly !== true) beforeMainTree = snapshotWorkingTree(host.cwd);
		if (pending.readOnly) {
			await host.pool.setMemberTaskReadOnly?.(target, true);
		}
		const activeWriteScope = normalizeWriteScopeList(
			host.assignedTasks.get(taskId)?.brief?.writeScope ?? pending.writeScope,
		);
		if (activeWriteScope.length > 0 && !pending.readOnly) {
			appliedWriteScope = true;
			await host.pool.setMemberWriteScope?.(target, activeWriteScope);
		}
		if (!active()) {
			if (cancellation.signal.aborted) requeueSurvivingConcurrentTasksForHost(host, hooks, target);
			return;
		}
		const currentAssigned = host.assignedTasks.get(taskId);
		const needsWorktreeBranch =
			isolation.isolation && currentAssigned?.worktreeBranch !== isolation.record.branch;
		const needsActivation =
			pending.reworkPrompt !== undefined || currentAssigned?.state === "queued" || needsWorktreeBranch;
		if (needsActivation) {
			let activateRefusal: string | undefined;
			hooks.mutateAssignedTasks((tasks, markDirty) => {
				const assigned = tasks.get(taskId);
				activateRefusal = hooks.ownershipOfRow(assigned, pending, START_STATES);
				if (activateRefusal !== undefined || !assigned) return;
				assigned.state = "active";
				if (isolation.isolation) assigned.worktreeBranch = isolation.record.branch;
				markDirty();
			});
			if (activateRefusal !== undefined) {
				if (!active()) return;
				abandonScheduledRun(host, hooks, taskId, pending, activateRefusal);
				return;
			}
		}
		await host.syncMemberContext(target, true);
		(pending as PendingWithDir).dirReady = true;
		const { prompt, nextSnapshot, consumedTimeout } = composeTaskPromptForHost(host, hooks, taskId, pending, member, prior);
		if (!active()) {
			if (cancellation.signal.aborted) requeueSurvivingConcurrentTasksForHost(host, hooks, target);
			return;
		}
		const taskAssigner = pending.assigner ?? (pending.sender === "user" ? "user" : "boss");
		const taskStreaming: "steer" | "followUp" = isSuperiorOf(host.team, taskAssigner, member)
			? "steer"
			: "followUp";
		const beforeRun = hooks.startRefusal(taskId, pending, START_STATES);
		if (beforeRun?.kind === "stale") {
			if (!active()) return;
			abandonScheduledRun(host, hooks, taskId, pending, beforeRun.reason);
			return;
		}
		if (consumedTimeout && hooks.lastTimeoutByMember.get(target) === consumedTimeout) {
			hooks.lastTimeoutByMember.delete(target);
		}
		try {
			if (!activeResumeWait && memberRole !== "manager" && memberRole !== "boss") {
				host.armMemberLongTaskNudge?.(target);
			}
			host.armTailAlertWake();
		} catch {
			// Reminder scheduling must never block task execution.
		}
		let crashedOnFirstTry = false;
		const runOrHoldWait = () =>
			activeResumeWait && typeof host.pool.resumeWait === "function"
				? host.pool.resumeWait(
						target,
						activeResumeWait.seconds,
						activeResumeWait.notifyHost,
						host.config.taskTimeoutMs,
						cancellation.signal,
						host.config.maxTaskDurationMs,
					)
				: host.pool.runTask(
						target,
						prompt,
						host.config.taskTimeoutMs,
						cancellation.signal,
						host.config.maxTaskDurationMs,
						taskStreaming,
					);
		try {
			outcome = await runOrHoldWait();
			if (outcome.status === "failed" && outcome.crash === true) {
				crashedOnFirstTry = true;
			}
		} catch {
			crashedOnFirstTry = true;
		}
		if (crashedOnFirstTry) {
			if (!active()) {
				if (cancellation.signal.aborted) requeueSurvivingConcurrentTasksForHost(host, hooks, target);
				return;
			}
			// If this member was sitting inside `wait()` when its shared rack died (e.g. a sibling worker OOM'd or
			// tripped a timeout kill), retry by re-entering `resumeWait` with the remaining deadline instead of
			// calling `runTask(target, prompt)`, which would re-inject `[TASK ...]` and wake the waiting member early.
			const statusBeforeCrash = host.tracker.get(target);
			const waitDeadlineAt = host.tracker.waitDeadlineOf(target);
			const statusTaskId = statusBeforeCrash?.taskId;
			// A crash handler may have stamped this task while it was running: take it over (only when owned) and clear it.
			const pendingStamp = consumeResumeWait();
			const seedResumeWait = activeResumeWait ?? pendingStamp;
			// The waiting state is member-level, so bind it to this task: keep re-entering `resumeWait` only when this
			// attempt already held a restored wait, or the member was waiting on this exact task (never a queued sibling).
			const waitingForThisTask =
				Boolean(seedResumeWait) ||
				(statusBeforeCrash?.state === "waiting" &&
					(statusTaskId === undefined || statusTaskId === taskId)) ||
				(statusTaskId === undefined &&
					(host.waitBarriers.has(target) || waitDeadlineAt !== undefined));
			if (waitingForThisTask) {
				const fallbackSec = resolveWaitSeconds(host.config.waitTimeoutMs);
				const remainingSeconds =
					waitDeadlineAt !== undefined
						? Math.max(1, (waitDeadlineAt - Date.now()) / 1000)
						: (seedResumeWait?.seconds ?? fallbackSec);
				activeResumeWait = {
					seconds: remainingSeconds,
					notifyHost: seedResumeWait?.notifyHost ?? (member?.role === "manager" || host.waitBarriers.has(target)),
					taskId,
				};
			}
			retries += 1;
			host.tracker.markDead(target);
			const beforeRetry = hooks.startRefusal(taskId, pending, START_STATES, { allowReportedDone: false });
			if (beforeRetry !== undefined) {
				const retryRefusal =
					beforeRetry.kind === "delivered"
						? "the task was reported done while the first round was crashing; the report is on the ledger"
						: beforeRetry.reason;
				host.onWarning(`Task ${taskId} was not re-run in this round: ${retryRefusal}`);
				dropActivatedUsage(host, taskId, pending);
				hooks.releaseQueueSlot(taskId, pending);
				hooks.notifyWaitersTaskEnded([{ taskId, target, assigner: pending.assigner }], {
					kind: "cancelled",
					reason: retryRefusal,
				});
				host.onChange();
				return;
			}
			outcome = await runOrHoldWait();
		}
		// Upstream provider/API failures (402 insufficient balance, 401/403 auth, 429 rate limit, 5xx/529 overloaded,
		// network cuts) are retried up to 3 times with exponential backoff; if all retries still fail and the member
		// has not already delivered, auto-pause the entire team + Boss instead of marking workflow nodes FAILED so
		// `/ordon resume` can recover every in-flight member together once quota/network is restored.
		const retryDelays = host.providerRetryDelaysMs();
		if (
			retryDelays.length > 0 &&
			!cancellation.signal.aborted &&
			!pending.settledByFinish &&
			!host.stopped &&
			!host.closing &&
			!host.isPaused &&
			!host.assignedTasks.get(taskId)?.reportedDone
		) {
			let fault = classifyProviderApiFault(outcome);
			let apiRetryAttempt = 0;
			while (fault && apiRetryAttempt < retryDelays.length) {
				if (
					!active() ||
					host.isPaused ||
					cancellation.signal.aborted ||
					host.assignedTasks.get(taskId)?.reportedDone
				) {
					break;
				}
				const delayMs = retryDelays[apiRetryAttempt] ?? 0;
				apiRetryAttempt += 1;
				host.tracker.observe(target, {
					kind: "retry_start",
					attempt: apiRetryAttempt,
					maxAttempts: retryDelays.length,
					delayMs,
					reason: fault.en,
				});
				const slept = await sleepAbortable(delayMs, cancellation.signal);
				if (
					!slept ||
					!active() ||
					host.isPaused ||
					cancellation.signal.aborted ||
					host.assignedTasks.get(taskId)?.reportedDone
				) {
					host.tracker.observe(target, { kind: "retry_end", success: false, attempt: apiRetryAttempt });
					break;
				}
				retries += 1;
				try {
					outcome =
						activeResumeWait && typeof host.pool.resumeWait === "function"
							? await runOrHoldWait()
							: await host.pool.runTask(
									target,
									"[ordon] Previous API request failed; continue the active task from where you left off.",
									host.config.taskTimeoutMs,
									cancellation.signal,
									host.config.maxTaskDurationMs,
									taskStreaming,
								);
				} catch (error) {
					outcome = { status: "failed", text: "", error: (error as Error).message };
				}
				const stillFault =
					!cancellation.signal.aborted && !host.assignedTasks.get(taskId)?.reportedDone
						? classifyProviderApiFault(outcome)
						: undefined;
				host.tracker.observe(target, {
					kind: "retry_end",
					success: outcome.status !== "failed",
					attempt: apiRetryAttempt,
				});
				fault = stillFault;
			}
			if (
				fault &&
				apiRetryAttempt >= retryDelays.length &&
				!cancellation.signal.aborted &&
				!pending.settledByFinish &&
				!host.stopped &&
				!host.closing &&
				!host.assignedTasks.get(taskId)?.reportedDone
			) {
				pausedByProviderFault = host.triggerProviderFaultPause(target, taskId, fault, apiRetryAttempt);
			}
		}
		// When a write workflow step ends cleanly with plain text right after a superior `talk` or `report(blocker)`
		// (e.g. replying "Got it" to a manager update without re-calling `deliver`), give the worker one in-turn nudge
		// while the worktree is still bound instead of immediately failing the workflow step.
		const liveBeforeSettle = host.assignedTasks.get(taskId);
		const needsTalkOrBlockerDeliverNudge = Boolean(
			outcome.status === "done" &&
			!cancellation.signal.aborted &&
			!pending.settledByFinish &&
			!host.closing &&
			!host.stopped &&
			!host.isPaused &&
			liveBeforeSettle &&
			!liveBeforeSettle.reportedDone &&
			liveBeforeSettle.workflowId &&
			liveBeforeSettle.workflowNodeId &&
			liveBeforeSettle.readOnly !== true &&
			memberRole !== "explorer" &&
			(pending.hadSuperiorTalk === true ||
				(liveBeforeSettle.lastBlockerAt !== undefined && liveBeforeSettle.lastBlockerAt >= startedAt)),
		);
		if (needsTalkOrBlockerDeliverNudge && liveBeforeSettle) {
			pending.hadSuperiorTalk = false;
			const nudgePrompt = `[ordon] Your turn ended without calling deliver for active workflow step ${liveBeforeSettle.workflowId}/${liveBeforeSettle.workflowNodeId} (task ${taskId}). If your changes are ready, call deliver({ taskId: "${taskId}", ... }) now; if still blocked, call report({ kind: "blocker", ... }) and wait(). Ending again without deliver will fail this step.`;
			try {
				outcome = await host.pool.runTask(
					target,
					nudgePrompt,
					host.config.taskTimeoutMs,
					cancellation.signal,
					host.config.maxTaskDurationMs,
					"steer",
				);
			} catch (error) {
				outcome = { status: "failed", text: "", error: (error as Error).message };
			}
		}
		if (outcome.status !== "failed") {
			host.memberSnapshots.set(target, nextSnapshot);
		}
	} catch (error) {
		outcome = { status: "failed", text: "", error: (error as Error).message };
	} finally {
		if ((isolation.isolation || readOnlySnapshotBound) && !host.stopped) {
			try {
				cleanupWarning = await host.releaseWorktree(target);
			} catch (error) {
				cleanupWarning = `The member directory could not be restored: ${(error as Error).message}. The isolated directory stays protected; accept it after the member leaves.`;
			}
		}
		if (pending.readOnly) {
			await host.pool.setMemberTaskReadOnly?.(target, false).catch(() => {});
		}
		if (appliedWriteScope || pending.writeScope?.length || host.assignedTasks.get(taskId)?.brief?.writeScope?.length) {
			await host.pool.setMemberWriteScope?.(target, undefined).catch(() => {});
		}
		host.worktrees.writers.delete(taskId);
		if (!host.stopped && !host.closing) {
			if (isolation.isolation && !cleanupWarning && !host.worktrees.isBound(target)) {
				const home = host.homeWorktreeOf(target);
				if (home) {
					await host.reconcileHomeBinding(target).catch(() => {});
				}
			} else if (!isolation.isolation && host.worktrees.isBound(target)) {
				const home = host.homeWorktreeOf(target);
				if (!home || host.worktrees.boundDirOf(target) !== home.path) {
					await host.reconcileHomeBinding(target).catch(() => {});
				}
			}
		}
		releaseMainWriter?.();
		if (
			(cancellation.signal.aborted || pending.settledByFinish) &&
			!pausedByProviderFault &&
			!host.stopped &&
			!host.isPaused &&
			host.tracker.get(target)?.taskId === taskId
		) {
			host.tracker.finish(target, cancellation.signal.aborted && !pending.settledByFinish ? "cancelled" : undefined);
		}
	}
	if (pausedByProviderFault) {
		return;
	}
	if (active() && !pending.settledByFinish) {
		const preSettleRow = host.assignedTasks.get(taskId);
		const wasLinkedReviewTask = Boolean(preSettleRow?.reviewOf || startedAsLinkedReview);
		const wasWorkflowStepTask = Boolean(preSettleRow?.workflowId || startedAsWorkflowStep);
		const settleRes = settleTaskOutcomeForHost(host, hooks, {
			taskId,
			pending,
			reportPath,
			startedAt,
			memberRole,
			memberDepartment,
			memberModel,
			beforeUsage,
			isolation,
			beforeMainTree,
			outcome,
			cleanupWarning,
			retries,
			deferReceipt: true,
		});
		const wasAutoClosedMemberTask =
			(memberRole === "explorer" || wasLinkedReviewTask || wasWorkflowStepTask) &&
			!host.assignedTasks.has(taskId);
		if (
			wasAutoClosedMemberTask &&
			!host.stopped &&
			!host.closing &&
			!cancellation.signal.aborted
		) {
			// A paused team still enters the release hook: it persists the durable `autoReleasePending` hold and defers to
			// the resume sweep instead of releasing, while the explorer context reset below stays frozen during the pause.
			const tempRelease = await host
				.releaseTemporaryAfterTask(target, { actor: pending.assigner ?? "boss", triggeredByTaskId: taskId })
				.catch(() => ({ released: false as const }));
			if (!tempRelease.released && memberRole === "explorer" && !host.isPaused) {
				const usageBeforeReset = host.usageOf(target);
				const resetRes = await host.pool.resetExplorerContext?.(target).catch(() => undefined);
				if (resetRes && resetRes.ok && !resetRes.skipped) {
					const usageAfterReset = host.usageOf(target);
					const resetTokens = Math.max(0, usageAfterReset.usage.total - usageBeforeReset.usage.total);
					try {
						recordExplorerResetCost(profileStorageOf(host.paths), {
							member: target,
							generation: pending.generation,
							...(resetTokens > 0 ? { tokens: resetTokens } : {}),
							...(typeof resetRes.chars === "number" && resetRes.chars > 0 ? { chars: resetRes.chars } : {}),
						});
					} catch {
						// Best-effort profile update.
					}
				}
			}
		}
		// State-Before-Notify: settle pool queue draining & temporary pool auto-dissolve BEFORE delivering the
		// turn-end receipt so the attached `[Capacity]` / `[ORG]` / `[READY]` footer reflects temporary releases,
		// dissolved temporary departments/pools, and newly claimed queued pool tasks.
		await settleMemberPoolAfterTaskAsync(host, target);
		settleRes.deferredReceipt?.();
	} else if (
		!pending.settledByFinish &&
		cancellation.signal.aborted &&
		!(host.pending.get(taskId) !== undefined && host.pending.get(taskId) !== pending)
	) {
		settleDeliveredReportForHost(host, hooks, { taskId, pending, reportPath, startedAt, cleanupWarning });
	}
	if (host.stopped || host.closing) return;
	requeueSurvivingConcurrentTasksForHost(host, hooks, target);
	// Flush any remaining still-live follow-ups buffered during this tracked task turn (tracked turns emit `settled`
	// with a string `event.id`, so the untracked `settled` listener in `runtime.ts` skips them). Stale `bg_complete`
	// items for a delivered leaf task were already evicted on `deliver`, and released/busy members are skipped.
	const hasQueuedTaskForTarget = [...host.pending.values()].some(
		(entry) => entry !== pending && entry.target === target && !entry.cancellation.signal.aborted && !entry.settledByFinish,
	);
	if (
		!hasQueuedTaskForTarget &&
		!host.isPaused &&
		!host.stoppingMembers.has(target) &&
		host.followUpBatcher.has(target) &&
		host.tracker.get(target)?.state !== "running" &&
		host.reload().members[target] !== undefined
	) {
		host.flushFollowUps(target);
	}
}
