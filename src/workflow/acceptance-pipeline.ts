import { existsSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { appendCrashLog } from "../project/crash-log.js";
import { authorize, locate } from "../team/authz.js";
import { actingSuperiorOfDepartment, departmentBy } from "../team/department.js";
import type { Member } from "../team/types.js";
import {
	evaluateAutoReworkEscalation,
	evaluateReviewExemption,
	formatAcceptanceCard,
	resolveEffectiveAutoRework,
	resolveEffectiveIntegrationMode,
	resolveEffectiveReviewMode,
	type AcceptanceAutoReworkTrigger,
	type AcceptanceCheckResult,
	type TaskAcceptanceSpec,
	type TaskAcceptanceState,
} from "./acceptance.js";
import {
	AcceptanceRunner,
	captureWorktreeFingerprint,
	computeIntegrationDrift,
	computeWorktreeContentFingerprint,
	isPathWithinRoot,
	runIntegrationCandidateChecks,
} from "./acceptance-runner.js";
import { extractBgCheckSummary } from "./bg-tasks.js";
import { findOutOfScopePaths } from "./brief.js";
import type { NotificationGuard } from "./followup-batch.js";
import { extractModulesFromPaths, profileKey, readMemberProfiles } from "./member-profile.js";
import { clipText, redactCommandSecrets } from "./report.js";
import type { ReceiptDelivery, ReceiptMeta } from "./runtime-delivery.js";
import type { AssignedTaskRecord, ReworkTaskResult, RuntimeHost } from "./runtime-types.js";
import { bumpTaskStateRevision } from "./task-store.js";
import { isTrustworthyVerificationCommand, type VerificationSource } from "./verification.js";
import { readTaskVerification, recordTaskVerification } from "./verification-store.js";
import { isDepartmentWorktree, type WorktreeRecord } from "./worktree.js";

export interface AcceptancePipelineHooks {
	readonly acceptanceRunner: AcceptanceRunner;
	readonly dispatchingAcceptanceReviews: Set<string>;
	/** Tasks with an in-flight same-process finish_task: pipeline async continuations must yield to it instead of racing review/rework/cards. */
	readonly finishingTasks?: ReadonlySet<string>;
	resolveWorktreeDepartment(record: WorktreeRecord): string | undefined;
	hasQueuedTasksForMember(name: string): boolean;
	createReviewTask(
		reviewerName: string,
		owner: string,
		subjectTaskId: string,
		context?: string,
	): Promise<{ taskId: string }>;
	reworkTask(
		from: string,
		taskId: string,
		text: string,
		options?: { automated?: boolean },
	): Promise<ReworkTaskResult>;
	announceToBoss(text: string, urgent: boolean, meta?: ReceiptMeta): boolean;
	deliverReceipt(route: string, text: string, meta?: ReceiptMeta): ReceiptDelivery;
	onChange(): void;
}

export interface StartAcceptancePipelineOptions {
	taskId: string;
	version: number;
	routeTarget: string;
	target: string;
	targetLabel: string;
	department?: string;
	hasWorktree: boolean;
	worktreePath?: string;
	worktreeBranch?: string;
	diffStat?: { files: number; added: number; deleted: number; binary?: number };
	touchedFiles?: string[];
	deliverableRelPath?: string;
	spec?: TaskAcceptanceSpec;
}

export interface TaskDeliveryWorktree {
	/** Directory actually holding the delivered content (isolated task worktree, department manager worktree, or cwd). */
	root: string;
	/** Backing worktree record when one exists (isolated task worktree or the manager's department main-branch worktree). */
	record?: WorktreeRecord;
	/** True only for an isolated per-task worktree (the branch `finish_task(..., merge: true)` merges). */
	isolated: boolean;
	/** Repository/base directory used for base-branch drift checks. */
	targetDir: string;
	baseBranch?: string;
}

/**
 * Resolve the directory where a task's delivered content really lives. Department managers have no isolated task worktree;
 * their delivery is the department main-branch worktree, so acceptance checks, verification fingerprints and delivery stats
 * must use that worktree instead of the root cwd.
 */
export function resolveTaskDeliveryWorktree(
	host: RuntimeHost,
	taskId: string,
	member?: string,
): TaskDeliveryWorktree {
	const wt = host.worktreeOf(taskId);
	if (wt && !isDepartmentWorktree(wt)) {
		const deptName = host.resolveWorktreeDepartment(wt);
		const deptWt = deptName ? host.departmentWorktreeOf(deptName) : undefined;
		const targetDir = deptWt && existsSync(deptWt.path) ? deptWt.path : host.cwd;
		const root = existsSync(wt.path) ? wt.path : targetDir;
		return {
			root,
			record: wt,
			isolated: true,
			targetDir,
			...(wt.base ? { baseBranch: wt.base } : {}),
		};
	}
	const target = member ?? host.assignedTasks.get(taskId)?.target;
	const home = target ? host.homeWorktreeOf(target) : undefined;
	if (home && existsSync(home.path)) {
		return {
			root: home.path,
			record: home,
			isolated: false,
			targetDir: host.cwd,
			...(home.base ? { baseBranch: home.base } : {}),
		};
	}
	return { root: host.cwd, isolated: false, targetDir: host.cwd };
}

function resolveAcceptanceTargetDir(
	host: RuntimeHost,
	taskId: string,
	member?: string,
): { targetDir: string; baseBranch?: string } {
	const delivery = resolveTaskDeliveryWorktree(host, taskId, member);
	return {
		targetDir: delivery.targetDir,
		...(delivery.baseBranch ? { baseBranch: delivery.baseBranch } : {}),
	};
}

function resolveAcceptanceRouteOwner(host: RuntimeHost, rec: AssignedTaskRecord): string {
	if (!rec.assigner || rec.assigner === "boss" || rec.assigner === "user") return "boss";
	if (rec.assignerDepartment) {
		const deptRec = departmentBy(host.team, rec.assignerDepartment);
		if (deptRec) {
			if (deptRec.manager && host.team.members[deptRec.manager] && !host.stoppingMembers.has(deptRec.manager)) {
				return deptRec.manager;
			}
			return actingSuperiorOfDepartment(host.team, rec.assignerDepartment) || "boss";
		}
	}
	const mgr = host.team.members[rec.assigner];
	if (mgr && !host.stoppingMembers.has(mgr.name)) return mgr.name;
	return "boss";
}

export function hasActiveAcceptanceForOwnerForHost(
	host: RuntimeHost,
	hooks: Pick<AcceptancePipelineHooks, "acceptanceRunner">,
	owner: string,
): boolean {
	if (hooks.acceptanceRunner.hasRunningForOwner(owner)) return true;
	for (const rec of host.assignedTasks.values()) {
		const st = rec.acceptanceState;
		if (!st || rec.state !== "pending_review") continue;
		if (rec.deliverableVersion && st.forVersion !== rec.deliverableVersion) continue;
		if (st.stage !== "verifying" && st.stage !== "waiting_reviewer" && st.stage !== "reviewing") continue;
		const owned = owner === "boss" ? rec.assigner === "boss" || rec.assigner === "user" : rec.assigner === owner;
		if (owned) return true;
	}
	return false;
}

function isTaskFinishing(hooks: Pick<AcceptancePipelineHooks, "finishingTasks">, taskId: string): boolean {
	return hooks.finishingTasks?.has(taskId) === true;
}

export function startAcceptancePipelineForHost(
	host: RuntimeHost,
	hooks: AcceptancePipelineHooks,
	options: StartAcceptancePipelineOptions,
): void {
	if (isTaskFinishing(hooks, options.taskId)) return;
	const delivery = resolveTaskDeliveryWorktree(host, options.taskId, options.target);
	const { targetDir, baseBranch } = delivery;
	const fingerprintRoot = options.worktreePath ?? delivery.record?.path;
	const fp = captureWorktreeFingerprint(fingerprintRoot, targetDir, baseBranch);
	const mode = resolveEffectiveReviewMode(options.spec, host.config.acceptance);
	let reviewDecision: TaskAcceptanceState["reviewDecision"];
	let exemptReason: string | undefined;
	if (mode === "none") {
		reviewDecision = "skipped";
	} else if (mode === "optional") {
		reviewDecision = "optional";
	} else if (mode === "required") {
		reviewDecision = "required";
	} else {
		const ex = evaluateReviewExemption(options.touchedFiles, options.diffStat, host.config.acceptance);
		if (ex.exempt) {
			reviewDecision = "exempt";
			exemptReason = ex.reason;
		} else {
			reviewDecision = "required";
		}
	}

	const checks = options.spec?.checks ?? [];
	const integrationMode = resolveEffectiveIntegrationMode(options.spec, { hasIsolatedWorktree: delivery.isolated });
	const initialNeedsVerify = checks.length > 0 || (delivery.isolated && integrationMode !== "never");
	const now = Date.now();
	const initialState: TaskAcceptanceState = {
		forVersion: options.version,
		stage: initialNeedsVerify ? "verifying" : reviewDecision === "required" ? "waiting_reviewer" : "ready",
		...(fp.contentFingerprint ? { contentFingerprint: fp.contentFingerprint } : {}),
		...(fp.baseHeadSha ? { baseHeadSha: fp.baseHeadSha } : {}),
		...(fp.baseBranch ? { baseBranch: fp.baseBranch } : {}),
		checks: [],
		reviewDecision,
		...(exemptReason ? { exemptReason } : {}),
		startedAt: now,
		updatedAt: now,
	};

	const persisted = host.mutateAssignedTasks((tasks, markDirty) => {
		const rec = tasks.get(options.taskId);
		if (!rec || rec.state !== "pending_review" || (rec.deliverableVersion ?? 1) !== options.version) return false;
		const autoReworkCount = rec.autoRework?.count ?? 0;
		rec.acceptanceState = {
			...initialState,
			...(autoReworkCount > 0 ? { autoReworkCount } : {}),
		};
		markDirty();
		return true;
	});
	if (!persisted.applied || !persisted.value) return;
	hooks.onChange();

	if (checks.length > 0) {
		const checkCwd = fingerprintRoot && existsSync(fingerprintRoot) ? fingerprintRoot : targetDir;
		void runAcceptanceChecksAndAdvance(host, hooks, options, checkCwd, targetDir, checks).catch((error) => {
			appendCrashLog({
				source: "acceptance-pipeline",
				cwd: host.cwd,
				summary: `acceptance check pipeline error for ${options.taskId}: ${(error as Error).message}`,
				error,
			});
		});
		return;
	}

	// Yield one microtask so the synchronous `deliver` IPC finishes returning before auto-dispatching a reviewer or emitting `[ACCEPT]`.
	void Promise.resolve()
		.then(() => advanceAcceptanceAfterChecks(host, hooks, options.taskId, options.version, targetDir))
		.catch((error) => {
			appendCrashLog({
				source: "acceptance-pipeline",
				cwd: host.cwd,
				summary: `acceptance post-deliver advance error for ${options.taskId}: ${(error as Error).message}`,
				error,
			});
		});
}

export function observeMemberVerificationForHost(
	host: RuntimeHost,
	member: string,
	active: Member,
	event: { command: string; cwd: string; ok: boolean; durationMs: number; outputTail?: string },
): void {
	if (host.closing || host.stopped) return;
	if (!isTrustworthyVerificationCommand(event.command)) return;
	const trackedTaskId = host.tracker.get(member)?.taskId;
	let rec = trackedTaskId ? host.assignedTasks.get(trackedTaskId) : undefined;
	if (!rec || rec.target !== member) {
		const activeOwn = host.assignedTasksOf(member).filter(
			(r) => !r.waitingDependency && (r.state === "active" || r.state === "queued"),
		);
		if (activeOwn.length === 1) rec = activeOwn[0];
	}
	if (!rec) return;
	const targetTaskId = rec.reviewOf || rec.taskId;
	const source: VerificationSource =
		rec.reviewOf || active.role === "reviewer" ? "reviewer" : "worker";
	const targetRec = rec.reviewOf ? host.assignedTasks.get(targetTaskId) : rec;
	const baseRoot = resolveTaskDeliveryWorktree(host, targetTaskId, targetRec?.target ?? active.name).root;
	const canonicalBase = resolve(baseRoot);
	const canonicalCwd = resolve(event.cwd || baseRoot);
	if (!isPathWithinRoot(canonicalBase, canonicalCwd)) {
		// Command ran outside the target worktree (e.g. another directory); never bind its result to this worktree.
		return;
	}
	const relCwd = canonicalCwd === canonicalBase ? "." : relative(canonicalBase, canonicalCwd).replace(/\\/g, "/");
	const fingerprint = computeWorktreeContentFingerprint(canonicalBase);
	if (!fingerprint) return;
	const exitCode = event.ok ? 0 : 1;
	const summary = extractBgCheckSummary(`${event.command}\n${event.outputTail ?? ""}`, exitCode);
	recordTaskVerification(host.paths, targetTaskId, {
		command: event.command,
		relCwd,
		fingerprint,
		ok: event.ok,
		exitCode,
		durationMs: event.durationMs,
		source,
		actor: member,
		...(summary.length > 0 ? { summary } : {}),
		at: Date.now(),
	});
}

async function runAcceptanceChecksAndAdvance(
	host: RuntimeHost,
	hooks: AcceptancePipelineHooks,
	options: {
		taskId: string;
		version: number;
		routeTarget: string;
	},
	checkCwd: string,
	targetDir: string,
	checks: readonly string[],
	priorResults: readonly AcceptanceCheckResult[] = [],
): Promise<void> {
	if (isTaskFinishing(hooks, options.taskId)) return;
	const liveFingerprint = computeWorktreeContentFingerprint(checkCwd);
	const reusableEntries = readTaskVerification(host.paths, options.taskId).entries;
	const run = await hooks.acceptanceRunner.runChecks({
		paths: host.paths,
		taskId: options.taskId,
		version: options.version,
		owner: options.routeTarget,
		cwd: checkCwd,
		checks,
		...(liveFingerprint ? { liveFingerprint } : {}),
		reusableEntries,
		onCheckCompleted: (res) => {
			// Persist each completed check before recording the verification ledger so a pause/crash cannot force a completed (possibly side-effecting) check to run again.
			host.mutateAssignedTasks((tasks, markDirty) => {
				const rec = tasks.get(options.taskId);
				const st = rec?.acceptanceState;
				if (!rec || rec.state !== "pending_review" || !st || st.forVersion !== options.version || st.stage !== "verifying") return;
				st.checks = [...st.checks, res];
				st.updatedAt = Date.now();
				markDirty();
			});
			if (!liveFingerprint || !isTrustworthyVerificationCommand(res.command)) return;
			recordTaskVerification(host.paths, options.taskId, {
				command: res.command,
				relCwd: ".",
				fingerprint: liveFingerprint,
				ok: res.ok,
				exitCode: res.exitCode ?? null,
				durationMs: res.durationMs,
				source: "host",
				...(res.summary?.length ? { summary: res.summary } : {}),
				...(res.errorSnippet ? { errorSnippet: res.errorSnippet } : {}),
				...(res.logPath ? { logPath: res.logPath } : {}),
				at: Date.now(),
			});
		},
	});
	if (run.aborted || host.closing || host.stopped || isTaskFinishing(hooks, options.taskId)) return;
	const combinedResults = [...priorResults, ...run.results];
	const failedCheck = combinedResults.find((c) => !c.ok);

	if (!run.ok || failedCheck) {
		const failCmd = failedCheck?.command ?? run.firstFailure?.command ?? "acceptance check";
		const blockReason = `check failed: ${failCmd}`;
		const failSig = `check_failed:${failCmd}:${failedCheck?.errorSnippet ?? failedCheck?.exitCode ?? ""}`;
		const preCheckRec = host.assignedTasks.get(options.taskId);
		const autoPolicy = resolveEffectiveAutoRework(preCheckRec?.acceptance, host.config.acceptance);
		const outOfScopeFiles =
			preCheckRec?.brief?.writeScope?.length && preCheckRec.deliverableTouchedFiles?.length
				? findOutOfScopePaths(preCheckRec.deliverableTouchedFiles, preCheckRec.brief.writeScope)
				: undefined;
		const workerReworkResponse = extractReworkResponseFromDeliverable(preCheckRec?.deliverablePath);
		const decision = evaluateAutoReworkEscalation({
			trigger: "check_failed",
			policy: autoPolicy,
			usedRounds: preCheckRec?.autoRework?.count ?? 0,
			currentSignature: failSig,
			lastSignature: preCheckRec?.autoRework?.lastSignature,
			...(outOfScopeFiles?.length ? { outOfScopeFiles } : {}),
			...(workerReworkResponse ? { workerReworkResponse } : {}),
		});

		if (decision.allow) {
			const reserved = host.mutateAssignedTasks((tasks, markDirty) => {
				const rec = tasks.get(options.taskId);
				if (
					!rec ||
					rec.state !== "pending_review" ||
					(rec.deliverableVersion ?? 1) !== options.version ||
					!rec.acceptanceState ||
					rec.acceptanceState.forVersion !== options.version
				) {
					return undefined;
				}
				const nextRound = (rec.autoRework?.count ?? 0) + 1;
				rec.autoRework = {
					count: nextRound,
					lastSignature: failSig,
					...(rec.autoRework?.preferredReviewer ? { preferredReviewer: rec.autoRework.preferredReviewer } : {}),
				};
				rec.acceptanceState = {
					...rec.acceptanceState,
					checks: combinedResults,
					autoReworkCount: nextRound,
					pendingAutoRework: { trigger: "check_failed", round: nextRound },
					updatedAt: Date.now(),
				};
				if (rec.firstCheckPassed === undefined && options.version === 1 && combinedResults.length > 0) {
					rec.firstCheckPassed = false;
				}
				markDirty();
				return { rec: { ...rec }, nextRound };
			});
			if (reserved.applied && reserved.value) {
				const owner = resolveAcceptanceRouteOwner(host, reserved.value.rec);
				const prompt = buildAutoReworkPromptForCheckFailure({
					taskId: options.taskId,
					version: options.version,
					round: reserved.value.nextRound,
					maxRounds: autoPolicy.maxRounds,
					failedCheck: failedCheck ?? run.firstFailure,
					failCmd,
				});
				await dispatchAutomatedAcceptanceRework(host, hooks, {
					owner,
					taskId: options.taskId,
					version: options.version,
					round: reserved.value.nextRound,
					maxRounds: autoPolicy.maxRounds,
					trigger: "check_failed",
					prompt,
					fallbackBlockReason: blockReason,
					targetDir,
				});
			}
			return;
		}

		const escalationReason = autoPolicy.maxRounds > 0 ? decision.reason : undefined;
		const mutated = host.mutateAssignedTasks((tasks, markDirty) => {
			const rec = tasks.get(options.taskId);
			if (
				!rec ||
				rec.state !== "pending_review" ||
				(rec.deliverableVersion ?? 1) !== options.version ||
				!rec.acceptanceState ||
				rec.acceptanceState.forVersion !== options.version
			) {
				return undefined;
			}
			rec.acceptanceState = {
				...rec.acceptanceState,
				stage: "blocked",
				checks: combinedResults,
				blockReason,
				...(escalationReason ? { autoReworkEscalationReason: escalationReason } : {}),
				updatedAt: Date.now(),
			};
			if (rec.firstCheckPassed === undefined && options.version === 1 && combinedResults.length > 0) {
				rec.firstCheckPassed = false;
			}
			bumpTaskStateRevision(rec);
			markDirty();
			return { rec: { ...rec }, state: rec.acceptanceState };
		});
		if (mutated.applied && mutated.value) {
			const owner = resolveAcceptanceRouteOwner(host, mutated.value.rec);
			emitAcceptanceCardToOwner(host, hooks, owner, mutated.value.rec, mutated.value.state, targetDir);
			hooks.onChange();
		}
		return;
	}

	const updated = host.mutateAssignedTasks((tasks, markDirty) => {
		const rec = tasks.get(options.taskId);
		if (
			!rec ||
			rec.state !== "pending_review" ||
			(rec.deliverableVersion ?? 1) !== options.version ||
			!rec.acceptanceState ||
			rec.acceptanceState.forVersion !== options.version
		) {
			return false;
		}
		rec.acceptanceState = {
			...rec.acceptanceState,
			checks: combinedResults,
			updatedAt: Date.now(),
		};
		if (rec.firstCheckPassed === undefined && options.version === 1 && combinedResults.length > 0) {
			rec.firstCheckPassed = true;
		}
		markDirty();
		return true;
	});
	if (!updated.applied || !updated.value) return;
	await advanceAcceptanceAfterChecks(host, hooks, options.taskId, options.version, targetDir);
}

async function advanceAcceptanceAfterChecks(
	host: RuntimeHost,
	hooks: AcceptancePipelineHooks,
	taskId: string,
	version: number,
	targetDir?: string,
): Promise<void> {
	if (host.closing || host.stopped || host.isPaused || isTaskFinishing(hooks, taskId)) return;
	host.reload();
	host.reloadAssignedTasks();
	const rec = host.assignedTasks.get(taskId);
	if (
		!rec ||
		rec.state !== "pending_review" ||
		(rec.deliverableVersion ?? 1) !== version ||
		!rec.acceptanceState ||
		rec.acceptanceState.forVersion !== version
	) {
		return;
	}
	const delivery = resolveTaskDeliveryWorktree(host, taskId, rec.target);
	const resolvedTargetDir = targetDir ?? delivery.targetDir;

	// Layer 2: Pre-merge ephemeral trial-merge integration verification when the base branch moved ahead.
	const integrationMode = resolveEffectiveIntegrationMode(rec.acceptance, { hasIsolatedWorktree: delivery.isolated });
	if (
		integrationMode !== "never" &&
		delivery.isolated &&
		delivery.record?.path &&
		existsSync(delivery.record.path) &&
		!rec.acceptanceState.integrationStatus
	) {
		const preDrift = computeIntegrationDrift({
			worktreePath: delivery.record.path,
			targetDir: resolvedTargetDir,
			state: rec.acceptanceState,
			...(delivery.baseBranch ? { baseBranch: delivery.baseBranch } : {}),
			...(rec.deliverableTouchedFiles ? { taskFiles: rec.deliverableTouchedFiles } : {}),
			...(rec.brief?.writeScope ? { writeScope: rec.brief.writeScope } : {}),
		});
		const hasDrift = preDrift.aheadCommits > 0 || preDrift.diverged;
		const hasOverlap = preDrift.overlappingFiles.length > 0 || preDrift.relatedModuleFiles.length > 0;
		const shouldRunIntegration =
			(integrationMode === "always" && hasDrift) || (integrationMode === "on-overlap" && hasDrift && hasOverlap);

		if (!shouldRunIntegration) {
			host.mutateAssignedTasks((tasks, markDirty) => {
				const live = tasks.get(taskId);
				if (
					!live ||
					live.state !== "pending_review" ||
					(live.deliverableVersion ?? 1) !== version ||
					!live.acceptanceState ||
					live.acceptanceState.forVersion !== version ||
					live.acceptanceState.integrationStatus
				) {
					return;
				}
				live.acceptanceState = {
					...live.acceptanceState,
					integrationStatus: "not_needed",
					updatedAt: Date.now(),
				};
				markDirty();
			});
		} else {
			const owner = resolveAcceptanceRouteOwner(host, rec);
			const candidate = await runIntegrationCandidateChecks({
				paths: host.paths,
				taskId,
				version,
				owner,
				worktreePath: delivery.record.path,
				targetDir: resolvedTargetDir,
				...(delivery.baseBranch ? { baseBranch: delivery.baseBranch } : {}),
				checks: rec.acceptance?.checks ?? [],
				runner: hooks.acceptanceRunner,
			});
			if (candidate.aborted || host.closing || host.stopped || host.isPaused || isTaskFinishing(hooks, taskId)) return;

			if (candidate.status === "conflict" || candidate.status === "failed") {
				const blockReason =
					candidate.status === "conflict"
						? `integration merge conflict${candidate.conflictFiles?.length ? `: ${candidate.conflictFiles.slice(0, 4).join(", ")}` : ""}`
						: `integration check failed: ${candidate.firstFailure?.command ?? candidate.errorMessage ?? "candidate check"}`;
				const mutated = host.mutateAssignedTasks((tasks, markDirty) => {
					const live = tasks.get(taskId);
					if (
						!live ||
						live.state !== "pending_review" ||
						(live.deliverableVersion ?? 1) !== version ||
						!live.acceptanceState ||
						live.acceptanceState.forVersion !== version
					) {
						return undefined;
					}
					live.acceptanceState = {
						...live.acceptanceState,
						stage: "blocked",
						integrationStatus: candidate.status,
						...(candidate.baseSha ? { integrationBaseSha: candidate.baseSha } : {}),
						...(candidate.results.length > 0 ? { integrationChecks: candidate.results } : {}),
						...(candidate.conflictFiles?.length ? { integrationConflictFiles: candidate.conflictFiles } : {}),
						blockReason,
						updatedAt: Date.now(),
					};
					bumpTaskStateRevision(live);
					markDirty();
					return { rec: { ...live }, state: live.acceptanceState };
				});
				if (mutated.applied && mutated.value) {
					const routeOwner = resolveAcceptanceRouteOwner(host, mutated.value.rec);
					emitAcceptanceCardToOwner(host, hooks, routeOwner, mutated.value.rec, mutated.value.state, resolvedTargetDir);
					hooks.onChange();
				}
				return;
			}

			const passedSaved = host.mutateAssignedTasks((tasks, markDirty) => {
				const live = tasks.get(taskId);
				if (
					!live ||
					live.state !== "pending_review" ||
					(live.deliverableVersion ?? 1) !== version ||
					!live.acceptanceState ||
					live.acceptanceState.forVersion !== version
				) {
					return false;
				}
				live.acceptanceState = {
					...live.acceptanceState,
					integrationStatus: "passed",
					...(candidate.baseSha ? { integrationBaseSha: candidate.baseSha } : {}),
					...(candidate.results.length > 0 ? { integrationChecks: candidate.results } : {}),
					updatedAt: Date.now(),
				};
				markDirty();
				return true;
			});
			if (!passedSaved.applied || !passedSaved.value) return;
		}
	}

	if (rec.acceptanceState.reviewDecision !== "required") {
		if (isTaskFinishing(hooks, taskId)) return;
		const mutated = host.mutateAssignedTasks((tasks, markDirty) => {
			const live = tasks.get(taskId);
			if (
				!live ||
				live.state !== "pending_review" ||
				(live.deliverableVersion ?? 1) !== version ||
				!live.acceptanceState ||
				live.acceptanceState.forVersion !== version
			) {
				return undefined;
			}
			live.acceptanceState = {
				...live.acceptanceState,
				stage: "ready",
				updatedAt: Date.now(),
			};
			bumpTaskStateRevision(live);
			markDirty();
			return { rec: { ...live }, state: live.acceptanceState };
		});
		if (mutated.applied && mutated.value && !isTaskFinishing(hooks, taskId)) {
			const owner = resolveAcceptanceRouteOwner(host, mutated.value.rec);
			emitAcceptanceCardToOwner(host, hooks, owner, mutated.value.rec, mutated.value.state, resolvedTargetDir);
			hooks.onChange();
		}
		return;
	}

	await dispatchOrQueueAcceptanceReview(host, hooks, taskId, version, resolvedTargetDir);
}

function findEligibleAcceptanceReviewers(
	host: RuntimeHost,
	hooks: Pick<AcceptancePipelineHooks, "hasQueuedTasksForMember">,
	owner: string,
	subjectTarget: string,
	pinnedReviewer: string | undefined,
	touchedFiles: readonly string[] | undefined,
	preferredReviewer?: string,
): { eligible: Member[]; idle: Member[] } {
	host.reload();
	const eligible: Member[] = [];
	if (pinnedReviewer) {
		const located = locate(host.team, pinnedReviewer);
		if (located) {
			const member = host.team.members[located.name];
			if (
				member &&
				member.name !== subjectTarget &&
				!host.stoppingMembers.has(member.name) &&
				authorize(host.team, { from: owner, action: "create_task", target: member.name }).ok
			) {
				eligible.push(member);
			}
		}
	} else {
		for (const member of Object.values(host.team.members)) {
			if (member.role !== "reviewer") continue;
			if (member.name === subjectTarget) continue;
			if (host.stoppingMembers.has(member.name)) continue;
			if (!authorize(host.team, { from: owner, action: "create_task", target: member.name }).ok) continue;
			eligible.push(member);
		}
	}

	const busyTargets = new Set<string>();
	for (const open of host.assignedTasks.values()) {
		if (open.waitingDependency) continue;
		if (open.state === "active" || open.state === "queued") busyTargets.add(open.target);
	}
	const idle = eligible.filter((member) => {
		if (host.pausedTarget(member.name)) return false;
		if (hooks.hasQueuedTasksForMember(member.name)) return false;
		if (busyTargets.has(member.name)) return false;
		const st = host.tracker.get(member.name)?.state;
		if (st === "running" || st === "waiting") return false;
		return true;
	});

	if (idle.length > 1) {
		const targetModules = new Set(extractModulesFromPaths(touchedFiles));
		let profiles: ReturnType<typeof readMemberProfiles> | undefined;
		if (targetModules.size > 0) {
			try {
				profiles = readMemberProfiles(host.paths.memberProfiles);
			} catch {
				profiles = undefined;
			}
		}
		const scoreOf = (m: Member): number => {
			if (!profiles || targetModules.size === 0) return 0;
			const rec = profiles.profiles[profileKey(m.name, m.generation ?? 1)];
			if (!rec) return 0;
			let score = 0;
			for (const mod of targetModules) {
				score += rec.modules[mod]?.count ?? 0;
			}
			return score;
		};
		idle.sort((a, b) => {
			if (preferredReviewer) {
				const aPref = a.name === preferredReviewer ? 1 : 0;
				const bPref = b.name === preferredReviewer ? 1 : 0;
				if (aPref !== bPref) return bPref - aPref;
			}
			return scoreOf(b) - scoreOf(a) || a.name.localeCompare(b.name);
		});
	}

	return { eligible, idle };
}

async function dispatchOrQueueAcceptanceReview(
	host: RuntimeHost,
	hooks: AcceptancePipelineHooks,
	taskId: string,
	version: number,
	targetDir?: string,
): Promise<void> {
	if (host.closing || host.stopped || host.isPaused || isTaskFinishing(hooks, taskId)) return;
	if (hooks.dispatchingAcceptanceReviews.has(taskId)) return;
	hooks.dispatchingAcceptanceReviews.add(taskId);
	try {
		host.reload();
		host.reloadAssignedTasks();
		if (isTaskFinishing(hooks, taskId)) return;
		const rec = host.assignedTasks.get(taskId);
		if (
			!rec ||
			rec.state !== "pending_review" ||
			(rec.deliverableVersion ?? 1) !== version ||
			!rec.acceptanceState ||
			rec.acceptanceState.forVersion !== version ||
			(rec.acceptanceState.stage !== "verifying" && rec.acceptanceState.stage !== "waiting_reviewer")
		) {
			return;
		}
		const owner = resolveAcceptanceRouteOwner(host, rec);
		const resolvedTargetDir = targetDir ?? resolveAcceptanceTargetDir(host, taskId, rec.target).targetDir;
		const { eligible, idle } = findEligibleAcceptanceReviewers(
			host,
			hooks,
			owner,
			rec.target,
			rec.acceptance?.reviewer,
			rec.deliverableTouchedFiles,
			rec.autoRework?.preferredReviewer,
		);

		if (eligible.length === 0) {
			const effectiveMode = resolveEffectiveReviewMode(rec.acceptance, host.config.acceptance);
			const strictReviewRequired = Boolean(rec.acceptance?.reviewer) || effectiveMode === "required";
			const blockReason = rec.acceptance?.reviewer
				? `pinned reviewer "${rec.acceptance.reviewer}" unavailable in scope`
				: "no reviewer available in scope";
			const mutated = host.mutateAssignedTasks((tasks, markDirty) => {
				const live = tasks.get(taskId);
				if (
					!live ||
					live.state !== "pending_review" ||
					(live.deliverableVersion ?? 1) !== version ||
					!live.acceptanceState ||
					live.acceptanceState.forVersion !== version
				) {
					return undefined;
				}
				if (!strictReviewRequired) {
					// `review: "auto"` degrades smoothly to ready when the team has not hired a reviewer in scope,
					// so small/worker-only teams are never stuck on `[ACCEPT BLOCKED]`.
					const nextState: TaskAcceptanceState = {
						...live.acceptanceState,
						stage: "ready",
						reviewDecision: "exempt",
						exemptReason: "no reviewer hired in scope",
						updatedAt: Date.now(),
					};
					delete nextState.blockReason;
					live.acceptanceState = nextState;
				} else {
					live.acceptanceState = {
						...live.acceptanceState,
						stage: "blocked",
						blockReason,
						updatedAt: Date.now(),
					};
				}
				bumpTaskStateRevision(live);
				markDirty();
				return { rec: { ...live }, state: live.acceptanceState };
			});
			if (mutated.applied && mutated.value && !isTaskFinishing(hooks, taskId)) {
				emitAcceptanceCardToOwner(host, hooks, owner, mutated.value.rec, mutated.value.state, resolvedTargetDir);
				hooks.onChange();
			}
			return;
		}

		if (idle.length === 0) {
			if (rec.acceptanceState.stage !== "waiting_reviewer") {
				host.mutateAssignedTasks((tasks, markDirty) => {
					const live = tasks.get(taskId);
					if (!live?.acceptanceState || live.acceptanceState.forVersion !== version) return;
					live.acceptanceState = {
						...live.acceptanceState,
						stage: "waiting_reviewer",
						updatedAt: Date.now(),
					};
					markDirty();
				});
				hooks.onChange();
			}
			return;
		}

		const chosen = idle[0]!;
		if (isTaskFinishing(hooks, taskId)) return;
		const contextParts: string[] = [];
		if (rec.acceptanceState.checks.length > 0) {
			contextParts.push(
				`Automated acceptance checks already passed on this frozen worktree (skip re-running identical commands unless diagnosing a defect):\n${rec.acceptanceState.checks
					.map((c) => {
						const sum = c.summary?.length ? c.summary.map((s) => `${s.name}: ${s.status}`).join(", ") : "PASS";
						return `- \`${c.command}\` -> ${sum}`;
					})
					.join("\n")}`,
			);
		}
		if (rec.autoRework?.count && rec.autoRework.count > 0) {
			contextParts.push(
				`Re-review after automated rework round ${rec.autoRework.count} (v${version}): verify the worker's reworkResponse against prior findings first; lead summary with "Escalate:" if resolving this requires a superior scope, requirement, architecture, or cross-department decision.`,
			);
		}
		const checksNote = contextParts.length > 0 ? contextParts.join("\n\n") : undefined;
		const created = await hooks.createReviewTask(chosen.name, owner, taskId, checksNote);
		if (isTaskFinishing(hooks, taskId)) return;
		host.mutateAssignedTasks((tasks, markDirty) => {
			const live = tasks.get(taskId);
			if (
				!live ||
				live.state !== "pending_review" ||
				(live.deliverableVersion ?? 1) !== version ||
				!live.acceptanceState ||
				live.acceptanceState.forVersion !== version ||
				// The review task is pre-linked at insertion time; a present reviewTaskId means the subject is already
				// `reviewing` or the review settled early (including auto-rework, which re-enters `verifying`). Never overwrite it.
				live.acceptanceState.reviewTaskId ||
				(live.acceptanceState.stage !== "verifying" && live.acceptanceState.stage !== "waiting_reviewer")
			) {
				return;
			}
			live.acceptanceState = {
				...live.acceptanceState,
				stage: "reviewing",
				reviewTaskId: created.taskId,
				reviewer: chosen.name,
				updatedAt: Date.now(),
			};
			markDirty();
		});
		hooks.onChange();
	} finally {
		hooks.dispatchingAcceptanceReviews.delete(taskId);
	}
}

function extractReworkResponseFromDeliverable(deliverablePath: string | undefined): string | undefined {
	if (!deliverablePath || !existsSync(deliverablePath)) return undefined;
	try {
		const raw = readFileSync(deliverablePath, "utf8").slice(0, 16_384);
		const match = /^##\s+Rework Response\s*\n([\s\S]*?)(?:\n##\s+|$)/im.exec(raw);
		const body = match?.[1]?.trim();
		return body || undefined;
	} catch {
		return undefined;
	}
}

function buildAutoReworkPromptForCheckFailure(options: {
	taskId: string;
	version: number;
	round: number;
	maxRounds: number;
	failedCheck?: AcceptanceCheckResult;
	failCmd: string;
}): string {
	const lines = [
		`[Auto-rework ${options.round}/${options.maxRounds} · acceptance check failed]`,
		`Task ${options.taskId} (v${options.version}) failed automated verification:`,
		`- Command: ${redactCommandSecrets(options.failCmd)}`,
		`- Exit code: ${options.failedCheck?.exitCode ?? "?"}`,
	];
	if (options.failedCheck?.errorSnippet) {
		lines.push(`- Error: ${redactCommandSecrets(options.failedCheck.errorSnippet)}`);
	}
	if (options.failedCheck?.logPath) {
		lines.push(`- Log: ${options.failedCheck.logPath}`);
	}
	lines.push(
		'Fix the failure in your worktree, re-verify locally, and submit the next deliverable with `deliver` (include `reworkResponse`). If resolving this requires a scope, requirement, or architecture change, state that clearly in `reworkResponse` or `report(kind: "blocker")`.',
	);
	return lines.join("\n");
}

function buildAutoReworkPromptForReviewRejection(options: {
	taskId: string;
	version: number;
	round: number;
	maxRounds: number;
	reviewerLabel: string;
	verdictStatus: "changes_required" | "gaps_found";
	reviewSummary?: string;
	reviewBody?: string;
	reportPath?: string;
}): string {
	const lines = [
		`[Auto-rework ${options.round}/${options.maxRounds} · review ${options.verdictStatus} by ${options.reviewerLabel}]`,
		`Task ${options.taskId} (v${options.version}) requires fixes before merge:`,
	];
	const detailSource = options.reviewBody?.trim() || options.reviewSummary?.trim();
	if (detailSource) {
		lines.push(clipText(redactCommandSecrets(detailSource), 1_600, "…"));
	}
	if (options.reportPath) {
		lines.push(`Full review report: ${options.reportPath}`);
	}
	lines.push(
		'Address the blocking review findings in your worktree, verify locally, and submit the next deliverable with `deliver` (include `reworkResponse` explaining how each point was resolved). If you disagree or resolving this requires a scope, requirement, or architecture decision, state that clearly in `reworkResponse` so it escalates to your superior.',
	);
	return lines.join("\n");
}

async function dispatchAutomatedAcceptanceRework(
	host: RuntimeHost,
	hooks: Pick<AcceptancePipelineHooks, "reworkTask" | "announceToBoss" | "deliverReceipt" | "onChange" | "finishingTasks">,
	options: {
		owner: string;
		taskId: string;
		version: number;
		round: number;
		maxRounds: number;
		trigger: AcceptanceAutoReworkTrigger;
		prompt: string;
		fallbackBlockReason: string;
		targetDir: string;
	},
): Promise<void> {
	if (isTaskFinishing(hooks, options.taskId)) return;
	let res: ReworkTaskResult;
	if (host.closing || host.stopped) {
		res = { ok: false, status: "blocked", message: host.closing ? "host is shutting down" : "host is stopped" };
	} else {
		try {
			res = await hooks.reworkTask(options.owner, options.taskId, options.prompt, { automated: true });
		} catch (err) {
			res = { ok: false, status: "error", message: (err as Error).message };
		}
	}

	if (isTaskFinishing(hooks, options.taskId)) return;
	if (res.ok) {
		host.emitViz({
			kind: "message",
			from: options.owner,
			fromLabel: options.owner === "boss" ? "boss" : host.codenameOf(options.owner),
			to: host.assignedTasks.get(options.taskId)?.target ?? options.taskId,
			toLabel: (() => {
				const target = host.assignedTasks.get(options.taskId)?.target;
				return target ? host.codenameOf(target) : options.taskId;
			})(),
			messageKind: "talk",
			taskId: options.taskId,
			summary: `auto-rework ${options.round}/${options.maxRounds} (${options.trigger})`,
		});
		hooks.onChange();
		return;
	}

	// Fallback: if automated rework could not be dispatched (e.g. paused/stopped/roster changed),
	// immediately transition to `blocked` and wake the superior so the task can never silently hang.
	const dispatchFailReason = `auto-rework dispatch failed: ${clipText(redactCommandSecrets(res.message || "unknown error"), 160, "…")}`;
	const mutated = host.mutateAssignedTasks((tasks, markDirty) => {
		const live = tasks.get(options.taskId);
		if (
			!live ||
			live.state !== "pending_review" ||
			(live.deliverableVersion ?? 1) !== options.version ||
			!live.acceptanceState ||
			live.acceptanceState.forVersion !== options.version
		) {
			return undefined;
		}
		const blockedState = {
			...live.acceptanceState,
			stage: "blocked" as const,
			blockReason: options.fallbackBlockReason,
			autoReworkEscalationReason: dispatchFailReason,
			updatedAt: Date.now(),
		};
		delete blockedState.pendingAutoRework;
		live.acceptanceState = blockedState;
		bumpTaskStateRevision(live);
		markDirty();
		return { rec: { ...live }, state: live.acceptanceState };
	});
	if (mutated.applied && mutated.value && !isTaskFinishing(hooks, options.taskId)) {
		const owner = resolveAcceptanceRouteOwner(host, mutated.value.rec);
		emitAcceptanceCardToOwner(host, hooks, owner, mutated.value.rec, mutated.value.state, options.targetDir);
		hooks.onChange();
	}
}

export function onLinkedReviewSettledForAcceptanceForHost(
	host: RuntimeHost,
	hooks: Pick<
		AcceptancePipelineHooks,
		"resolveWorktreeDepartment" | "reworkTask" | "announceToBoss" | "deliverReceipt" | "onChange" | "finishingTasks"
	>,
	options: {
		subjectTaskId: string;
		reviewTaskId: string;
		reviewer: string;
		reviewerLabel: string;
		verdictStatus: "accepted" | "changes_required" | "reviewed" | "gaps_found" | "failed" | "no_verdict";
		reviewSummary?: string;
		reviewBody?: string;
		reportPath?: string;
		skipAutoRework?: boolean;
	},
): { cardText?: string; state?: TaskAcceptanceState; autoReworked?: boolean } | undefined {
	if (isTaskFinishing(hooks, options.subjectTaskId)) return undefined;
	const approved = options.verdictStatus === "accepted" || options.verdictStatus === "reviewed";
	const nonVerdictBlock = options.verdictStatus === "failed" || options.verdictStatus === "no_verdict";
	const canAttemptAutoRework =
		!options.skipAutoRework &&
		!approved &&
		!nonVerdictBlock &&
		(options.verdictStatus === "changes_required" || options.verdictStatus === "gaps_found");

	const preSubject = host.assignedTasks.get(options.subjectTaskId);
	const autoPolicy = resolveEffectiveAutoRework(preSubject?.acceptance, host.config.acceptance);
	const reviewSig = canAttemptAutoRework
		? `${options.verdictStatus}:${options.reviewer}:${(options.reviewSummary ?? options.reviewBody ?? "").replace(/\s+/g, " ").trim().slice(0, 120).toLowerCase()}`
		: undefined;
	const outOfScopeFiles =
		canAttemptAutoRework && preSubject?.brief?.writeScope?.length && preSubject.deliverableTouchedFiles?.length
			? findOutOfScopePaths(preSubject.deliverableTouchedFiles, preSubject.brief.writeScope)
			: undefined;
	const workerReworkResponse = canAttemptAutoRework
		? extractReworkResponseFromDeliverable(preSubject?.deliverablePath)
		: undefined;
	const autoDecision = canAttemptAutoRework
		? evaluateAutoReworkEscalation({
				trigger: options.verdictStatus as "changes_required" | "gaps_found",
				policy: autoPolicy,
				usedRounds: preSubject?.autoRework?.count ?? 0,
				currentSignature: reviewSig,
				lastSignature: preSubject?.autoRework?.lastSignature,
				...(outOfScopeFiles?.length ? { outOfScopeFiles } : {}),
				reviewText: options.reviewBody || options.reviewSummary,
				workerReworkResponse,
			})
		: undefined;

	const reasonSummary = options.reviewSummary ? `: ${options.reviewSummary}` : "";
	const fallbackBlockReason = nonVerdictBlock
		? (options.reviewSummary ?? (options.verdictStatus === "failed" ? "reviewer failed" : "reviewer produced no verdict"))
		: `${options.verdictStatus} by ${options.reviewerLabel}${reasonSummary}`;

	const mutated = host.mutateAssignedTasks((tasks, markDirty) => {
		const subject = tasks.get(options.subjectTaskId);
		if (!subject || subject.state !== "pending_review" || !subject.acceptanceState) return undefined;
		if (subject.acceptanceState.stage !== "reviewing") return undefined;
		if (subject.acceptanceState.reviewTaskId && subject.acceptanceState.reviewTaskId !== options.reviewTaskId) return undefined;
		if (subject.deliverableVersion && subject.acceptanceState.forVersion !== subject.deliverableVersion) return undefined;
		if (approved) {
			subject.acceptanceState = {
				...subject.acceptanceState,
				stage: "ready",
				reviewTaskId: options.reviewTaskId,
				reviewer: options.reviewer,
				updatedAt: Date.now(),
			};
			bumpTaskStateRevision(subject);
			markDirty();
			return { rec: { ...subject }, state: subject.acceptanceState, autoReworked: false as const };
		}

		if (autoDecision?.allow && canAttemptAutoRework) {
			const nextRound = (subject.autoRework?.count ?? 0) + 1;
			subject.autoRework = {
				count: nextRound,
				...(reviewSig ? { lastSignature: reviewSig } : {}),
				preferredReviewer: options.reviewer,
			};
			subject.acceptanceState = {
				...subject.acceptanceState,
				stage: "verifying",
				reviewTaskId: options.reviewTaskId,
				reviewer: options.reviewer,
				autoReworkCount: nextRound,
				pendingAutoRework: {
					trigger: options.verdictStatus as "changes_required" | "gaps_found",
					round: nextRound,
				},
				updatedAt: Date.now(),
			};
			markDirty();
			return { rec: { ...subject }, state: subject.acceptanceState, autoReworked: true as const, nextRound };
		}

		const escalationReason =
			canAttemptAutoRework && autoPolicy.maxRounds > 0 ? autoDecision?.reason : undefined;
		subject.acceptanceState = {
			...subject.acceptanceState,
			stage: "blocked",
			reviewTaskId: options.reviewTaskId,
			reviewer: options.reviewer,
			blockReason: fallbackBlockReason,
			...(escalationReason ? { autoReworkEscalationReason: escalationReason } : {}),
			updatedAt: Date.now(),
		};
		bumpTaskStateRevision(subject);
		markDirty();
		return { rec: { ...subject }, state: subject.acceptanceState, autoReworked: false as const };
	});
	if (!mutated.applied || !mutated.value) return undefined;
	hooks.onChange();

	const rec = mutated.value.rec;
	const delivery = resolveTaskDeliveryWorktree(host, rec.taskId, rec.target);

	if (mutated.value.autoReworked) {
		const owner = resolveAcceptanceRouteOwner(host, rec);
		const version = mutated.value.state.forVersion;
		const round = mutated.value.nextRound;
		const prompt = buildAutoReworkPromptForReviewRejection({
			taskId: rec.taskId,
			version,
			round,
			maxRounds: autoPolicy.maxRounds,
			reviewerLabel: options.reviewerLabel,
			verdictStatus: options.verdictStatus as "changes_required" | "gaps_found",
			...(options.reviewSummary ? { reviewSummary: options.reviewSummary } : {}),
			...(options.reviewBody ? { reviewBody: options.reviewBody } : {}),
			...(options.reportPath ? { reportPath: options.reportPath } : {}),
		});
		void Promise.resolve()
			.then(() =>
				dispatchAutomatedAcceptanceRework(host, hooks, {
					owner,
					taskId: rec.taskId,
					version,
					round,
					maxRounds: autoPolicy.maxRounds,
					trigger: options.verdictStatus as "changes_required" | "gaps_found",
					prompt,
					fallbackBlockReason,
					targetDir: delivery.targetDir,
				}),
			)
			.catch((error) => {
				appendCrashLog({
					source: "acceptance-auto-rework",
					cwd: host.cwd,
					summary: `automated rework error for ${rec.taskId}: ${(error as Error).message}`,
					error,
				});
			});
		return { autoReworked: true, state: mutated.value.state };
	}

	const hasWorktree = delivery.isolated;
	const driftReport = computeIntegrationDrift({
		worktreePath: delivery.record?.path,
		targetDir: delivery.targetDir,
		state: mutated.value.state,
		...(delivery.baseBranch ? { baseBranch: delivery.baseBranch } : {}),
		...(rec.deliverableTouchedFiles ? { taskFiles: rec.deliverableTouchedFiles } : {}),
		...(rec.brief?.writeScope ? { writeScope: rec.brief.writeScope } : {}),
	});
	const cardText = formatAcceptanceCard({
		taskId: rec.taskId,
		...(rec.title ? { title: rec.title } : {}),
		target: rec.target,
		targetLabel: host.codenameOf(rec.target),
		version: mutated.value.state.forVersion,
		hasWorktree,
		...(rec.deliverableDiffStat ? { diffStat: rec.deliverableDiffStat } : {}),
		...(rec.deliverableDecision ? { decision: rec.deliverableDecision } : {}),
		state: mutated.value.state,
		driftText: driftReport.summary,
		driftReport,
		...(rec.deliverablePath ? { deliverableRelPath: relative(host.cwd, rec.deliverablePath) } : {}),
		reviewerLabel: options.reviewerLabel,
		...(options.reviewSummary ? { reviewSummary: options.reviewSummary } : {}),
		...(rec.reworkCount ? { reworkCount: rec.reworkCount } : {}),
	});
	return { cardText, state: mutated.value.state };
}

export function drainWaitingAcceptanceReviewersForHost(
	host: RuntimeHost,
	hooks: AcceptancePipelineHooks,
): void {
	if (host.closing || host.stopped || host.isPaused) return;
	const waiting: Array<{ taskId: string; version: number; startedAt: number }> = [];
	for (const rec of host.assignedTasks.values()) {
		const st = rec.acceptanceState;
		if (!st || rec.state !== "pending_review" || st.stage !== "waiting_reviewer") continue;
		if (rec.deliverableVersion && st.forVersion !== rec.deliverableVersion) continue;
		waiting.push({ taskId: rec.taskId, version: st.forVersion, startedAt: st.startedAt });
	}
	waiting.sort((a, b) => a.startedAt - b.startedAt);
	for (const item of waiting) {
		void dispatchOrQueueAcceptanceReview(host, hooks, item.taskId, item.version).catch(() => {});
	}
}

function completedAcceptanceCheckPrefix(specChecks: readonly string[], completed: readonly AcceptanceCheckResult[]): number {
	let prefix = 0;
	while (
		prefix < completed.length &&
		prefix < specChecks.length &&
		completed[prefix]!.command === redactCommandSecrets(specChecks[prefix]!)
	) {
		prefix += 1;
	}
	return prefix;
}

/**
 * Crash window of automated rework after review rejection: `onLinkedReviewSettledForAcceptance` persists the reserved
 * round (`stage: "verifying"`, `autoReworkCount`, retained `reviewTaskId`) and only then dispatches `rework_task`
 * asynchronously. Because `rework_task` deletes `acceptanceState`/`reviewVerdict`, a still-present `verifying` state
 * bound to the rejected review verdict provably has no persisted rework yet. Reuse that existing persisted state instead
 * of advancing `verifying` into a fresh review of the same rejected version.
 */
function pendingReviewAutoReworkOf(
	rec: AssignedTaskRecord,
	version: number,
): { trigger: "changes_required" | "gaps_found"; round: number; reviewer: string } | undefined {
	const st = rec.acceptanceState;
	if (!st || st.stage !== "verifying" || st.forVersion !== version || !st.reviewTaskId) return undefined;
	const verdict = rec.reviewVerdict;
	if (!verdict || verdict.reviewTaskId !== st.reviewTaskId) return undefined;
	if (verdict.status !== "changes_required" && verdict.status !== "gaps_found") return undefined;
	if (verdict.forVersion !== undefined && verdict.forVersion !== version) return undefined;
	const marker = st.pendingAutoRework;
	if (marker && marker.trigger !== verdict.status) return undefined;
	const round = marker?.round ?? st.autoReworkCount ?? rec.autoRework?.count ?? 0;
	if (round <= 0) return undefined;
	return { trigger: verdict.status, round, reviewer: st.reviewer ?? verdict.reviewer };
}

async function redispatchPendingReviewAutoRework(
	host: RuntimeHost,
	hooks: AcceptancePipelineHooks,
	rec: AssignedTaskRecord,
	version: number,
	pending: { trigger: "changes_required" | "gaps_found"; round: number; reviewer: string },
	targetDir: string,
): Promise<void> {
	const verdict = rec.reviewVerdict;
	const autoPolicy = resolveEffectiveAutoRework(rec.acceptance, host.config.acceptance);
	const maxRounds = Math.max(autoPolicy.maxRounds, pending.round);
	const reviewerLabel = host.codenameOf(pending.reviewer);
	const reasonSummary = verdict?.summary ? `: ${verdict.summary}` : "";
	const prompt = buildAutoReworkPromptForReviewRejection({
		taskId: rec.taskId,
		version,
		round: pending.round,
		maxRounds,
		reviewerLabel,
		verdictStatus: pending.trigger,
		...(verdict?.summary ? { reviewSummary: verdict.summary } : {}),
		...(verdict?.reportPath ? { reportPath: verdict.reportPath } : {}),
	});
	await dispatchAutomatedAcceptanceRework(host, hooks, {
		owner: resolveAcceptanceRouteOwner(host, rec),
		taskId: rec.taskId,
		version,
		round: pending.round,
		maxRounds,
		trigger: pending.trigger,
		prompt,
		fallbackBlockReason: `${pending.trigger} by ${reviewerLabel}${reasonSummary}`,
		targetDir,
	});
}

/**
 * Crash window of automated rework after a failed acceptance check: `runAcceptanceChecksAndAdvance` persists the failed
 * check, the reserved `autoReworkCount`/`autoRework.count`, and an explicit per-version `pendingAutoRework` marker
 * before awaiting the asynchronous `rework_task`. `rework_task` deletes `acceptanceState` once it lands, so a
 * still-present `verifying` state carrying this marker provably reserved the round but never persisted the rework.
 * Reuse that reserved round without incrementing it again. Rework counters are deliberately not used as evidence:
 * `reworkCount` also counts manual reworks, and `autoRework.count` can persist from an earlier version where no round
 * was reserved for the current failed check; those cases must still transition to `blocked`.
 */
function pendingCheckAutoReworkOf(
	rec: AssignedTaskRecord,
	version: number,
	failedCheck: AcceptanceCheckResult,
): { round: number; failedCheck: AcceptanceCheckResult; failCmd: string } | undefined {
	const st = rec.acceptanceState;
	if (!st || st.stage !== "verifying" || st.forVersion !== version) return undefined;
	const marker = st.pendingAutoRework;
	if (!marker || marker.trigger !== "check_failed" || marker.round <= 0) return undefined;
	return { round: marker.round, failedCheck, failCmd: failedCheck.command };
}

async function redispatchPendingCheckAutoRework(
	host: RuntimeHost,
	hooks: AcceptancePipelineHooks,
	rec: AssignedTaskRecord,
	version: number,
	pending: { round: number; failedCheck: AcceptanceCheckResult; failCmd: string },
	targetDir: string,
): Promise<void> {
	const autoPolicy = resolveEffectiveAutoRework(rec.acceptance, host.config.acceptance);
	const maxRounds = Math.max(autoPolicy.maxRounds, pending.round);
	const prompt = buildAutoReworkPromptForCheckFailure({
		taskId: rec.taskId,
		version,
		round: pending.round,
		maxRounds,
		failedCheck: pending.failedCheck,
		failCmd: pending.failCmd,
	});
	await dispatchAutomatedAcceptanceRework(host, hooks, {
		owner: resolveAcceptanceRouteOwner(host, rec),
		taskId: rec.taskId,
		version,
		round: pending.round,
		maxRounds,
		trigger: "check_failed",
		prompt,
		fallbackBlockReason: `check failed: ${pending.failCmd}`,
		targetDir,
	});
}

/**
 * Recover interrupted acceptance runs after a pause, shutdown, or crash: resume verifying tasks from the first
 * uncompleted check (never re-running checks already persisted in `acceptanceState.checks`), re-dispatch a reserved
 * automated rework (review rejection or failed check) that never landed, and drain waiting reviewers.
 */
export function recoverInterruptedAcceptanceForHost(host: RuntimeHost, hooks: AcceptancePipelineHooks): void {
	if (host.closing || host.stopped || host.isPaused) return;
	host.reload();
	host.reloadAssignedTasks();
	for (const rec of [...host.assignedTasks.values()]) {
		const st = rec.acceptanceState;
		if (!st || rec.state !== "pending_review") continue;
		if (isTaskFinishing(hooks, rec.taskId)) continue;
		const version = rec.deliverableVersion ?? 1;
		if (st.forVersion !== version || st.stage !== "verifying") continue;
		if (hooks.acceptanceRunner.isRunning(rec.taskId)) continue;
		const routeTarget = resolveAcceptanceRouteOwner(host, rec);
		const { targetDir } = resolveAcceptanceTargetDir(host, rec.taskId, rec.target);
		const pendingAutoRework = pendingReviewAutoReworkOf(rec, version);
		if (pendingAutoRework) {
			void redispatchPendingReviewAutoRework(host, hooks, rec, version, pendingAutoRework, targetDir).catch((error) => {
				appendCrashLog({
					source: "acceptance-recovery",
					cwd: host.cwd,
					summary: `acceptance recovery auto-rework error for ${rec.taskId}: ${(error as Error).message}`,
					error,
				});
			});
			continue;
		}
		const specChecks = rec.acceptance?.checks ?? [];
		if (specChecks.length === 0) {
			void advanceAcceptanceAfterChecks(host, hooks, rec.taskId, version, targetDir).catch((error) => {
				appendCrashLog({
					source: "acceptance-recovery",
					cwd: host.cwd,
					summary: `acceptance recovery advance error for ${rec.taskId}: ${(error as Error).message}`,
					error,
				});
			});
			continue;
		}
		const prefix = completedAcceptanceCheckPrefix(specChecks, st.checks);
		const priorResults = st.checks.slice(0, prefix);
		const failed = priorResults.find((c) => !c.ok);
		if (failed) {
			const pendingCheckRework = pendingCheckAutoReworkOf(rec, version, failed);
			if (pendingCheckRework) {
				void redispatchPendingCheckAutoRework(host, hooks, rec, version, pendingCheckRework, targetDir).catch((error) => {
					appendCrashLog({
						source: "acceptance-recovery",
						cwd: host.cwd,
						summary: `acceptance recovery auto-rework error for ${rec.taskId}: ${(error as Error).message}`,
						error,
					});
				});
				continue;
			}
			const mutated = host.mutateAssignedTasks((tasks, markDirty) => {
				const live = tasks.get(rec.taskId);
				if (!live || live.state !== "pending_review" || !live.acceptanceState || live.acceptanceState.forVersion !== version) return undefined;
				const blockedState = {
					...live.acceptanceState,
					stage: "blocked" as const,
					checks: priorResults,
					blockReason: `check failed: ${failed.command}`,
					updatedAt: Date.now(),
				};
				delete blockedState.pendingAutoRework;
				live.acceptanceState = blockedState;
				if (live.firstCheckPassed === undefined && version === 1) live.firstCheckPassed = false;
				bumpTaskStateRevision(live);
				markDirty();
				return { rec: { ...live }, state: live.acceptanceState };
			});
			if (mutated.applied && mutated.value) {
				emitAcceptanceCardToOwner(host, hooks, resolveAcceptanceRouteOwner(host, mutated.value.rec), mutated.value.rec, mutated.value.state, targetDir);
				hooks.onChange();
			}
			continue;
		}
		const remaining = specChecks.slice(prefix);
		if (remaining.length === 0) {
			if (rec.firstCheckPassed === undefined && version === 1) {
				host.mutateAssignedTasks((tasks, markDirty) => {
					const live = tasks.get(rec.taskId);
					if (!live || live.state !== "pending_review" || live.firstCheckPassed !== undefined) return;
					live.firstCheckPassed = true;
					markDirty();
				});
			}
			void advanceAcceptanceAfterChecks(host, hooks, rec.taskId, version, targetDir).catch((error) => {
				appendCrashLog({
					source: "acceptance-recovery",
					cwd: host.cwd,
					summary: `acceptance recovery advance error for ${rec.taskId}: ${(error as Error).message}`,
					error,
				});
			});
			continue;
		}
		const delivery = resolveTaskDeliveryWorktree(host, rec.taskId, rec.target);
		const checkCwd = delivery.record?.path && existsSync(delivery.record.path) ? delivery.record.path : targetDir;
		void runAcceptanceChecksAndAdvance(
			host,
			hooks,
			{ taskId: rec.taskId, version, routeTarget },
			checkCwd,
			targetDir,
			remaining,
			priorResults,
		).catch((error) => {
			appendCrashLog({
				source: "acceptance-recovery",
				cwd: host.cwd,
				summary: `acceptance recovery check error for ${rec.taskId}: ${(error as Error).message}`,
				error,
			});
		});
	}
	drainWaitingAcceptanceReviewersForHost(host, hooks);
}

function emitAcceptanceCardToOwner(
	host: RuntimeHost,
	hooks: Pick<AcceptancePipelineHooks, "announceToBoss" | "deliverReceipt" | "finishingTasks">,
	owner: string,
	rec: AssignedTaskRecord,
	state: TaskAcceptanceState,
	targetDir: string,
): void {
	if (isTaskFinishing(hooks, rec.taskId)) return;
	const delivery = resolveTaskDeliveryWorktree(host, rec.taskId, rec.target);
	const hasWorktree = delivery.isolated;
	const driftReport = computeIntegrationDrift({
		worktreePath: delivery.record?.path,
		targetDir,
		state,
		...(delivery.baseBranch ? { baseBranch: delivery.baseBranch } : {}),
		...(rec.deliverableTouchedFiles ? { taskFiles: rec.deliverableTouchedFiles } : {}),
		...(rec.brief?.writeScope ? { writeScope: rec.brief.writeScope } : {}),
	});
	const cardText = formatAcceptanceCard({
		taskId: rec.taskId,
		...(rec.title ? { title: rec.title } : {}),
		target: rec.target,
		targetLabel: host.codenameOf(rec.target),
		version: state.forVersion,
		hasWorktree,
		...(rec.deliverableDiffStat ? { diffStat: rec.deliverableDiffStat } : {}),
		...(rec.deliverableDecision ? { decision: rec.deliverableDecision } : {}),
		state,
		driftText: driftReport.summary,
		driftReport,
		...(rec.deliverablePath ? { deliverableRelPath: relative(host.cwd, rec.deliverablePath) } : {}),
		...(state.reviewer ? { reviewerLabel: host.codenameOf(state.reviewer) } : {}),
		...(rec.reworkCount ? { reworkCount: rec.reworkCount } : {}),
	});
	const isBlocked = state.stage === "blocked";
	const guard: NotificationGuard = {
		category: "deliver",
		taskId: rec.taskId,
		...(rec.stateRevision !== undefined ? { taskRevision: rec.stateRevision } : {}),
		...(rec.deliverableVersion !== undefined ? { deliverableVersion: rec.deliverableVersion } : {}),
		reworkCount: rec.reworkCount ?? 0,
		emittedAt: Date.now(),
	};
	if (owner === "boss") {
		hooks.announceToBoss(cardText, true, {
			taskId: rec.taskId,
			settlesTask: true,
			deferrable: !isBlocked,
			eventType: isBlocked ? "blocker" : "delivery",
			guard,
		});
	} else {
		hooks.deliverReceipt(owner, cardText, {
			from: host.codenameOf(rec.target),
			taskId: rec.taskId,
			...(rec.assignerDepartment ? { department: rec.assignerDepartment } : {}),
			urgent: true,
			settlesTask: true,
			deferrable: !isBlocked,
			eventType: isBlocked ? "blocker" : "delivery",
			guard,
		});
	}
}
