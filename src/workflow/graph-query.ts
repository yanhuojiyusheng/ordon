/**
 * Read-only query surface for the unified v3 workflow engine (`get_wf` text, JSON, and definition
 * snapshots, plus `AWAITING SETTLEMENT` dossier assembly).
 *
 * Strictly one-way dependency: `graph-query.ts` -> `graph-engine.ts` (never reversed).
 * Workflow compilation, preview dry-runs, and state-machine write paths remain in `graph-engine.ts`.
 */

import { existsSync } from "node:fs";
import { formatRuntimeDriftNotice, inspectRuntimeVersion } from "../project/runtime-version.js";
import { childDepartments, isDescendantDepartment } from "../team/department.js";
import { poolsInScope } from "../team/pool.js";
import type { Member } from "../team/types.js";
import type { BossGetWfParams, GetWfDetailLevel, MemberGetWfParams } from "../tools/wf-schema.js";
import { computeIntegrationDrift, computeWorktreeContentDigest, computeWorktreeContentFingerprint } from "./acceptance-runner.js";
import { createSettlementDriftBatchCache, type SettlementDriftBatchCache } from "./integration-drift.js";
import { probeWorktreeCleanState } from "./worktree-fingerprint.js";
import { deriveTaskTitle } from "./brief.js";
import { formatOrgOverviewTree } from "./capacity.js";
import { formatDeliverableItemsIndex, readContainedDeliverableBody } from "./deliverable.js";
import { formatDepartmentOutputsForReady, serializeDepartmentUnitsForJson } from "./dept-delivery-units.js";
import {
	formatWorktreeSummaryLine,
	renderGraph,
	runKey,
	WF_NOT_FOUND_PREFIX,
	type WorkflowEngineHooks,
} from "./graph-engine.js";
import {
	nodeIsNonReadOnlyManager,
	resolveDepartmentWorktreeIdForWorkflow,
	resolveWorkflowRunTarget,
} from "./graph/context.js";
import {
	computeWorkflowContentDigest,
	isWorkflowVerificationStaleAfterSync,
	workflowHasMutableContent,
	type GraphWorkflowHistoryRecord,
	type GraphWorkflowRecord,
} from "./graph-model.js";
import { renderWorkflowSummaryLine } from "./graph-render.js";
import {
	formatWorkflowLedgerUnreadable,
	lookupWorkflowHistoryById,
	ownNode,
	ownWorkflow,
	readWorkflowHistoryMap,
	readWorkflowLedgerStrict,
} from "./graph-store.js";
import { bossVisibleMembers } from "./inject.js";
import { PROFILE_DIRECT_CHAIN_PREFIX, PROFILE_NOT_FOUND_PREFIX } from "./member-profile.js";
import { clipText, formatNumberedNotes, redactCommandSecrets } from "./report.js";
import type { AssignedTaskRecord, RuntimeHost } from "./runtime-types.js";
import { hasActivePlanRecord, visiblePlanRecordsForHost } from "./tasks/plan-visibility.js";
import {
	collectWorkflowVerificationIds,
	renderAwaitingSettlementWorkflowsBlock,
	type SettlementWorkflowInput,
} from "./settlement-summary.js";
import { readTaskVerification } from "./verification-store.js";
import { readAllDiskVerifications, resolveDeliveryTreeProvenance } from "./tree-provenance.js";
import type { WorktreeVerificationLedger } from "./verification.js";
import { formatVerificationBlock } from "./verification.js";
import {
	classifyWorkflowStepRow,
	computeActorReadScope,
	extractReferencedWfIds,
	resolveVisibleWorkflow,
	synthesizeMemberExecution,
} from "./wf-read-model.js";
import { buildWfChangeSnapshot, summarizeDecisionChanges } from "./wf-changes.js";
import {
	applyJsonMaxCharsBudget,
	applyTextMaxCharsBudget,
	buildNoIntegrableWorktreesAttachment,
	buildSerializedIntegrationAttachment,
	buildWorkflowTemplatesList,
	computeOrchestrationStats,
	executeBatchWfJsonQuery,
	executeBatchWfTextQuery,
	executeSingleWfJsonQuery,
	executeSingleWfNodeJsonQuery,
	executeWfChangesJsonQuery,
	executeWfChangesTextQuery,
	executeWfDefinitionQuery,
	formatCapabilitiesJsonEnvelope,
	formatProfilesJsonEnvelope,
	formatSingleTaskJsonEnvelope,
	formatTemplatesJsonEnvelope,
	formatWorkflowTemplatesText,
	normalizeGetWfDetail,
	normalizeGetWfMaxChars,
	normalizeRequestedWfIds,
	parseWfNodeTarget,
	partitionIntegrationCandidates,
	renderArchivedWorkflowDetailText,
	renderCompactDecisionsView,
	renderCompactOverviewText,
	renderCompactSingleWorkflowText,
	renderDecisionSupplementalSections,
	renderSingleWfNodeText,
	validateWfIdSelection,
	type WfIntegrationCandidate,
} from "./wf-query-core.js";
import {
	buildCapabilitiesSnapshot,
	buildPoolSnapshot,
	collectActiveWorkflowOwners,
	computeOwnedWorkflowLoad,
	findTemporaryDepartmentAncestor,
	formatCapabilitiesText,
	serializeLiveWorkflowForJson,
	relOutputPath as projectRelativePath,
	type DescribeWorkflowSettlementOptions,
	type GetWfJsonActiveMember,
	type GetWfJsonCapabilities,
	type GetWfJsonDecisionChangesSummary,
	type GetWfJsonDepartment,
	type GetWfJsonIntegrationPreview,
	type GetWfJsonMember,
	type GetWfJsonPool,
	type GetWfJsonSnapshot,
	type GetWfJsonTask,
	type GetWfJsonVerificationRun,
	type GetWfJsonWorkflow,
} from "./wf-snapshot.js";
import {
	hasActiveGitMergeConflict,
	isDepartmentWorktree,
	isScratchWorktree,
	isSnapshotWorktree,
	repoRoot,
	summarizeDeliverWorktreeDiff,
	type WorktreeRecord,
} from "./worktree.js";

function buildHostCapabilities(host: RuntimeHost, actor: string, team: ReturnType<RuntimeHost["reload"]>): GetWfJsonCapabilities {
	const isBoss = actor === "boss";
	const member = isBoss ? undefined : team.members[actor];
	const role = isBoss ? "boss" : (member?.role ?? "worker");
	const department = isBoss ? "" : (member?.department ?? "").trim();
	const codemode = host.config.codemode !== false;
	const paused = host.isPaused === true;

	if (isBoss) {
		const emptyTeamBootstrap = Boolean(host.blockedFromEditing());
		const hasConflict = hasActiveGitMergeConflict(host.cwd);
		const activeIsolatedWorktrees = hasConflict
			? []
			: host
					.worktreeList()
					.filter((wt) => !isScratchWorktree(wt) && !isSnapshotWorktree(wt))
					.map((wt) => wt.taskId);
		const liveRegistry = host.options.getLiveToolRegistry?.();
		return buildCapabilitiesSnapshot({
			role: "boss",
			department: "",
			codemode,
			paused,
			emptyTeamBootstrap,
			activeIsolatedWorktrees,
			...(liveRegistry ? { liveRegistry } : {}),
		});
	}

	const ownTasks = [...host.assignedTasks.values()].filter((r) => r.target === actor);
	const readOnlyTask = ownTasks.some((r) => r.state === "active" && r.readOnly === true && r.waitingDependency !== true);
	const deliveredFrozen = ownTasks.find((r) => r.state === "pending_review" || (r.reportedDone === true && r.state !== "active" && r.state !== "queued"));
	const departmentWorktreeRequired =
		role === "manager" &&
		Boolean(repoRoot(host.cwd)) &&
		(!department || !host.departmentWorktreeOf(department));

	return buildCapabilitiesSnapshot({
		role,
		department,
		codemode,
		paused,
		departmentWorktreeRequired,
		readOnlyTask,
		...(deliveredFrozen ? { deliveredFrozenTaskId: deliveredFrozen.taskId } : {}),
	});
}

interface CleanSettlementCacheEntry {
	diff?: SettlementWorkflowInput["diff"];
	drift?: SettlementWorkflowInput["drift"];
}

const MAX_CLEAN_SETTLEMENT_CACHE = 256;
/**
 * Safe immutable cache for clean worktree settlement summaries (`diff` + `drift`), keyed by
 * `(worktreePath, headSha, targetDir, resolvedBranch, currentBaseSha)`. Only populated when a live
 * `probeWorktreeCleanState` confirms zero uncommitted/untracked changes; any edit, commit, or base
 * branch advance changes the key or bypasses the cache immediately.
 */
const cleanSettlementCache = new Map<string, CleanSettlementCacheEntry>();

function readCleanSettlementCache(key: string): CleanSettlementCacheEntry | undefined {
	const hit = cleanSettlementCache.get(key);
	if (!hit) return undefined;
	// Refresh LRU order.
	cleanSettlementCache.delete(key);
	cleanSettlementCache.set(key, hit);
	return hit;
}

function writeCleanSettlementCache(key: string, entry: CleanSettlementCacheEntry): void {
	if (cleanSettlementCache.has(key)) cleanSettlementCache.delete(key);
	cleanSettlementCache.set(key, entry);
	while (cleanSettlementCache.size > MAX_CLEAN_SETTLEMENT_CACHE) {
		const oldest = cleanSettlementCache.keys().next();
		if (oldest.done) break;
		cleanSettlementCache.delete(oldest.value);
	}
}

interface HostSettlementQueryContext {
	getWorktree(taskId: string): WorktreeRecord | undefined;
	getDepartmentWorktree(dept: string): WorktreeRecord | undefined;
	inGitRepo(): boolean;
	getAllVerificationLedgers(): readonly WorktreeVerificationLedger[];
	driftBatch: SettlementDriftBatchCache;
}

function createHostSettlementQueryContext(host: RuntimeHost): HostSettlementQueryContext {
	let wtList: WorktreeRecord[] | undefined;
	let wtByTaskId: Map<string, WorktreeRecord> | undefined;
	let deptWtByName: Map<string, WorktreeRecord> | undefined;
	let cachedInGitRepo: boolean | undefined;
	let cachedVerificationLedgers: WorktreeVerificationLedger[] | undefined;
	const ensureLoaded = (): void => {
		if (wtList) return;
		wtList = host.worktreeList();
		wtByTaskId = new Map();
		deptWtByName = new Map();
		for (const rec of wtList) {
			wtByTaskId.set(rec.taskId, rec);
			if (isDepartmentWorktree(rec) && rec.department) {
				deptWtByName.set(rec.department.trim(), rec);
			}
		}
	};
	return {
		getWorktree(taskId: string) {
			ensureLoaded();
			return wtByTaskId!.get(taskId);
		},
		getDepartmentWorktree(dept: string) {
			const clean = dept.trim();
			if (!clean) return undefined;
			ensureLoaded();
			return deptWtByName!.get(clean) ?? wtByTaskId!.get(`dept-${clean}`);
		},
		inGitRepo() {
			if (cachedInGitRepo === undefined) cachedInGitRepo = Boolean(repoRoot(host.cwd));
			return cachedInGitRepo;
		},
		getAllVerificationLedgers() {
			if (!cachedVerificationLedgers) cachedVerificationLedgers = readAllDiskVerifications(host.paths.root);
			return cachedVerificationLedgers;
		},
		driftBatch: createSettlementDriftBatchCache(),
	};
}

function buildHostSettlementPrediction(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
	qctx: HostSettlementQueryContext,
	departmentWorktreeId?: string,
): DescribeWorkflowSettlementOptions {
	return {
		inGitRepo: qctx.inGitRepo(),
		isNonReadOnlyManager: (node) => nodeIsNonReadOnlyManager(host, node),
		runBaseCwd: resolveWorkflowRunTarget(host, wf).cwd,
		...(departmentWorktreeId ? { departmentWorktreeId } : {}),
	};
}

function buildSettlementWorkflowInput(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
	ctx?: HostSettlementQueryContext,
): SettlementWorkflowInput {
	const qctx = ctx ?? createHostSettlementQueryContext(host);
	const wt = wf.worktreeId ? qctx.getWorktree(wf.worktreeId) : qctx.getWorktree(wf.id);
	const hasLiveWt = Boolean(wt && !isDepartmentWorktree(wt) && existsSync(wt.path));

	const verificationEntries = collectWorkflowVerificationIds(wf).flatMap(
		(vid) => readTaskVerification(host.paths, vid).entries,
	);

	let diff: SettlementWorkflowInput["diff"];
	let drift: SettlementWorkflowInput["drift"];
	let liveFingerprint: string | undefined;
	let liveContentDigest: string | undefined;
	let contentDigestUnreadable = false;

	if (hasLiveWt && wt) {
		const deptName = host.resolveWorktreeDepartment(wt);
		const deptWt = deptName ? qctx.getDepartmentWorktree(deptName) : undefined;
		const targetDir = deptWt && existsSync(deptWt.path) ? deptWt.path : host.cwd;
		const baseBranch = wt.base?.trim() || undefined;
		const baseInfo = qctx.driftBatch.resolveBase(targetDir, baseBranch);
		const probe = probeWorktreeCleanState(wt.path);
		const cacheKey =
			probe?.clean && baseInfo.currentBaseSha
				? `${wt.path}\0${probe.headSha}\0${targetDir}\0${baseInfo.resolvedBranch ?? ""}\0${baseInfo.currentBaseSha}`
				: undefined;
		const cached = cacheKey ? readCleanSettlementCache(cacheKey) : undefined;

		if (cached) {
			diff = cached.diff;
			drift = cached.drift;
		} else {
			const wtMergeBase =
				probe?.headSha && baseInfo.currentBaseSha
					? qctx.driftBatch.mergeBase(targetDir, probe.headSha, baseInfo.currentBaseSha)
					: undefined;
			const diffDetail = summarizeDeliverWorktreeDiff(wt, {
				...(wtMergeBase ? { baseRef: wtMergeBase } : {}),
				...(probe?.clean ? { cleanWorkingTree: true } : {}),
			});
			if (diffDetail?.stat) {
				diff = {
					files: diffDetail.stat.files,
					added: diffDetail.stat.added,
					deleted: diffDetail.stat.deleted,
					...(diffDetail.stat.binary ? { binary: diffDetail.stat.binary } : {}),
					...(diffDetail.touchedFiles?.length ? { touchedFiles: diffDetail.touchedFiles } : {}),
				};
			}
			const driftReport = computeIntegrationDrift({
				worktreePath: wt.path,
				targetDir,
				...(baseBranch ? { baseBranch } : {}),
				...(diffDetail?.touchedFiles ? { taskFiles: diffDetail.touchedFiles } : {}),
				precomputed: {
					...(baseInfo.resolvedBranch ? { resolvedBranch: baseInfo.resolvedBranch } : {}),
					...(baseInfo.currentBaseSha ? { currentBaseSha: baseInfo.currentBaseSha } : {}),
					...(probe?.headSha ? { wtHead: probe.headSha } : {}),
					...(wtMergeBase ? { wtMergeBase } : {}),
					getBaseChangedFiles: (eff, curr) => qctx.driftBatch.getBaseChangedFiles(targetDir, eff, curr),
				},
			});
			drift = {
				aheadCommits: driftReport.aheadCommits,
				diverged: driftReport.diverged,
				overlappingFiles: driftReport.overlappingFiles,
				summary: driftReport.summary,
			};
			if (cacheKey) {
				writeCleanSettlementCache(cacheKey, { diff, drift });
			}
		}

		if (verificationEntries.length > 0) {
			liveFingerprint = computeWorktreeContentFingerprint(
				wt.path,
				probe ? { headSha: probe.headSha, clean: probe.clean } : undefined,
			);
		}
		liveContentDigest = computeWorktreeContentDigest(
			wt.path,
			probe ? { headSha: probe.headSha, clean: probe.clean } : undefined,
		);
		if (!liveContentDigest && wf.worktreeId) {
			contentDigestUnreadable = true;
		}
	} else if (wf.worktreeId) {
		contentDigestUnreadable = true;
	} else if (workflowHasMutableContent(wf)) {
		liveContentDigest = computeWorkflowContentDigest(wf, {
			projectRoot: host.paths.projectRoot,
			membersRoot: host.paths.members,
		});
	}

	const departmentWorktreeId = resolveDepartmentWorktreeIdForWorkflow(host, wf);
	const settlementPrediction = buildHostSettlementPrediction(host, wf, qctx, departmentWorktreeId);
	const provenance = liveContentDigest?.startsWith("git:")
		? resolveDeliveryTreeProvenance({
				ordonRoot: host.paths.root,
				resultTree: liveContentDigest,
				...(wt?.base ? { baseRevision: wt.baseCommit ? `${wt.base}@${wt.baseCommit.slice(0, 8)}` : wt.base } : {}),
				sourceRevision: wf.worktreeId ?? wf.id,
				subjectIds: [
					wf.id,
					...(wf.worktreeId ? [wf.worktreeId] : []),
					...(departmentWorktreeId ? [departmentWorktreeId] : []),
					...collectWorkflowVerificationIds(wf),
				],
				ledgers: qctx.getAllVerificationLedgers(),
			})
		: undefined;
	return {
		wf,
		formatMember: (name: string) => (name === "boss" ? "boss" : `${host.codenameOf(name)}(${name})`),
		projectRoot: host.paths.projectRoot,
		...(diff ? { diff } : {}),
		...(drift ? { drift } : {}),
		...(verificationEntries.length > 0 ? { verificationEntries } : {}),
		...(liveFingerprint ? { liveFingerprint } : {}),
		...(liveContentDigest ? { liveContentDigest } : {}),
		...(contentDigestUnreadable ? { contentDigestUnreadable: true } : {}),
		...(departmentWorktreeId ? { departmentWorktreeId } : {}),
		...(provenance ? { provenance } : {}),
		settlementPrediction,
	};
}

function serializeTaskRecordForJson(
	rec: {
		taskId: string;
		workflowId?: string;
		workflowNodeId?: string;
		target: string;
		assigner: string;
		state: string;
		title?: string;
		text?: string;
		pool?: string;
		waitingPool?: boolean;
		waitingDependency?: boolean;
		readOnly?: boolean;
		reportedDone?: boolean;
		deliverableVersion?: number;
		deliverablePath?: string;
		reworkCount?: number;
		createdAt: number;
		lastBlockerText?: string;
	},
	projectRoot: string,
): GetWfJsonTask {
	const rawTitle = rec.title?.trim() || (rec.text ? deriveTaskTitle(undefined, rec.text) : undefined);
	const title = rawTitle ? clipText(redactCommandSecrets(rawTitle), 80, "…") : undefined;
	const blocker = rec.lastBlockerText?.trim() ? clipText(redactCommandSecrets(rec.lastBlockerText.trim()), 160, "…") : undefined;
	const delivPath = projectRelativePath(rec.deliverablePath, projectRoot);
	return {
		taskId: rec.taskId,
		...(rec.workflowId ? { workflowId: rec.workflowId } : {}),
		...(rec.workflowNodeId ? { workflowNodeId: rec.workflowNodeId } : {}),
		target: rec.target,
		assigner: rec.assigner,
		state: rec.state,
		...(title ? { title } : {}),
		...(rec.pool ? { pool: rec.pool } : {}),
		...(rec.waitingPool ? { waitingPool: true } : {}),
		...(rec.waitingDependency ? { waitingDependency: true } : {}),
		...(rec.readOnly ? { readOnly: true } : {}),
		...(rec.reportedDone ? { reportedDone: true } : {}),
		...(rec.deliverableVersion !== undefined ? { deliverableVersion: rec.deliverableVersion } : {}),
		...(delivPath ? { deliverablePath: delivPath } : {}),
		...(rec.reworkCount !== undefined && rec.reworkCount > 0 ? { reworkCount: rec.reworkCount } : {}),
		createdAt: rec.createdAt,
		...(blocker ? { lastBlockerText: blocker } : {}),
	};
}

function buildArchivedWorkflowStatusMap(
	host: RuntimeHost,
	removedIds: readonly string[],
): Map<string, "completed" | "cancelled"> | undefined {
	if (removedIds.length === 0) return undefined;
	const historyMap = readWorkflowHistoryMap(host.paths);
	const out = new Map<string, "completed" | "cancelled">();
	for (const id of removedIds) {
		const rec = historyMap.get(id);
		if (rec) out.set(rec.id, rec.status);
	}
	return out;
}

function buildHostArchivedLookup(
	host: RuntimeHost,
): (id: string) => GraphWorkflowHistoryRecord | undefined {
	return (id: string) => lookupWorkflowHistoryById(host.paths, id);
}

function attachHostIntegrationPreview(
	host: RuntimeHost,
	actor: string,
	ownerDept: string,
	candidates: readonly WfIntegrationCandidate[],
	serialized?: GetWfJsonWorkflow[],
	options?: { emitWhenAllSkipped?: boolean; omitIndividual?: boolean; ctx?: HostSettlementQueryContext },
): { json: GetWfJsonIntegrationPreview; text: string } | undefined {
	const qctx = options?.ctx ?? createHostSettlementQueryContext(host);
	const { includedWfIds, includedWorktreeIds, wfIdByWorktreeId, skipped } = partitionIntegrationCandidates(
		candidates,
		(wf) => {
			const wtId = wf.worktreeId ?? wf.id;
			const wt = qctx.getWorktree(wtId);
			if (!wt) return wf.worktreeId ? { kind: "worktree_missing" } : { kind: "no_worktree" };
			if (isDepartmentWorktree(wt)) return { kind: "department_worktree" };
			if (!existsSync(wt.path)) return { kind: "worktree_missing" };
			return { kind: "integrable", worktreeId: wt.taskId };
		},
	);
	const isBoss = actor === "boss";
	const deptWt = !isBoss && ownerDept ? qctx.getDepartmentWorktree(ownerDept) : undefined;
	const hasDeptWt = Boolean(deptWt && existsSync(deptWt.path));
	if (includedWorktreeIds.length === 0) {
		if (options?.emitWhenAllSkipped && skipped.length > 0) {
			return buildNoIntegrableWorktreesAttachment(skipped, {
				mode: hasDeptWt ? "no-ff" : "squash",
				...(hasDeptWt && deptWt?.branch ? { baseBranch: deptWt.branch } : {}),
			});
		}
		return undefined;
	}
	// Resolve each candidate's real merge target/strategy (parentPath → nested no-ff, else root squash) inside the
	// coordinator, exactly as finish_wf({ merge: true }) settles it; mixed targets fail closed in the shared resolver.
	const preview = host.previewWorktreeIntegration(includedWorktreeIds);
	return buildSerializedIntegrationAttachment({
		preview,
		includedWfIds,
		wfIdByWorktreeId,
		skipped,
		...(serialized ? { serialized } : {}),
		...(options?.omitIndividual !== undefined ? { omitIndividual: options.omitIndividual } : {}),
	});
}

function listScopedDepartmentDeliveryReports(
	host: RuntimeHost,
	team: ReturnType<RuntimeHost["reload"]>,
	actor: string,
	options?: { skipDependencyProbe?: boolean },
): ReturnType<RuntimeHost["listDepartmentDeliveryReports"]> {
	const extra = options?.skipDependencyProbe ? { skipDependencyProbe: true } : {};
	if (actor === "boss") return host.listDepartmentDeliveryReports(extra);
	const actorMember = team.members[actor];
	if (actorMember?.role === "manager" && actorMember.department) {
		return host.listDepartmentDeliveryReports({ ownerDepartment: actorMember.department, ...extra });
	}
	return [];
}

function buildHostOverviewJsonSnapshot(
	host: RuntimeHost,
	hooks: Pick<WorkflowEngineHooks, "getTaskText"> & Partial<Pick<WorkflowEngineHooks, "acceptanceRunner">>,
	actor: string,
	section: string,
	options: {
		team: ReturnType<RuntimeHost["reload"]>;
		ledger: ReturnType<typeof readWorkflowLedgerStrict>;
		actorScope: ReturnType<typeof computeActorReadScope>;
		now: number;
		includeSettlementDetails: boolean;
		includeDiff?: boolean;
		includeIntegration?: boolean;
		includeOutput?: boolean;
		includeDeliverableBodies?: boolean;
		detail?: GetWfDetailLevel;
		includeCapacity?: boolean;
		deptReports?: ReturnType<RuntimeHost["listDepartmentDeliveryReports"]>;
	},
): GetWfJsonSnapshot {
	const {
		team,
		ledger,
		actorScope,
		now,
		includeSettlementDetails,
		includeDiff,
		includeIntegration,
		includeOutput,
		includeDeliverableBodies,
	} = options;
	const detail: GetWfDetailLevel = options.detail ?? "standard";
	const isBoss = actor === "boss";
	const actorMember = isBoss ? undefined : team.members[actor];
	const ownerDept = actorScope.ownerDept;
	const scope = {
		actor,
		role: isBoss ? "boss" : (actorMember?.role ?? "member"),
		department: ownerDept,
	};

	// Build authoritative Allocation map (identical to `[ORG]` and `[TEAM STATUS]`).
	const allocatedTaskByMember = new Map<string, string>();
	for (const rec of host.assignedTasks.values()) {
		if (
			rec.target !== "boss" &&
			rec.waitingDependency !== true &&
			rec.waitingPool !== true &&
			rec.reportedDone !== true &&
			(rec.state === "active" || rec.state === "queued")
		) {
			if (!allocatedTaskByMember.has(rec.target) || rec.state === "active") {
				allocatedTaskByMember.set(rec.target, rec.taskId);
			}
		}
	}
	for (const [taskId, pendingJob] of host.pending) {
		const existing = host.assignedTasks.get(taskId);
		if (existing && (existing.reportedDone === true || existing.state === "pending_review")) continue;
		if (pendingJob.target && pendingJob.target !== "boss" && !allocatedTaskByMember.has(pendingJob.target)) {
			allocatedTaskByMember.set(pendingJob.target, taskId);
		}
	}

	const isUnavailable = (name: string): boolean => host.stoppingMembers.has(name) || host.pausedTarget(name);

	// 2) Visible workflows
	const allLiveWorkflows = Object.values(ledger.workflows);
	const visibleWfs = allLiveWorkflows.filter((wf) => actorScope.canViewWorkflow(wf));
	const directlyOwnedLiveWfs = allLiveWorkflows.filter((wf) => actorScope.isDirectlyOwnedWorkflow(wf));
	const wfLoad = computeOwnedWorkflowLoad(directlyOwnedLiveWfs);
	const activeWfOwners = collectActiveWorkflowOwners(allLiveWorkflows);
	const filteredWfs =
		section === "ready" || section === "decisions"
			? visibleWfs.filter((wf) => actorScope.canOwnWorkflow(wf) && (wf.status === "awaiting_settlement" || wf.status === "blocked"))
			: visibleWfs;
	const settlementCtx = createHostSettlementQueryContext(host);
	const workflows = filteredWfs.map((wf) => {
		const deptWtId =
			wf.status === "awaiting_settlement" || includeDiff
				? resolveDepartmentWorktreeIdForWorkflow(host, wf)
				: undefined;
		const settlementInput =
			(includeSettlementDetails && wf.status === "awaiting_settlement") || includeDiff
				? buildSettlementWorkflowInput(host, wf, settlementCtx)
				: undefined;
		return serializeLiveWorkflowForJson(wf, {
			now,
			projectRoot: host.paths.projectRoot,
			membersRoot: host.paths.members,
			...(includeOutput ? { includeOutput: true } : {}),
			...(includeDeliverableBodies ? { includeDeliverableBodies: true } : {}),
			...(settlementInput
				? { settlementInput }
				: wf.status === "awaiting_settlement"
					? { settlementPrediction: buildHostSettlementPrediction(host, wf, settlementCtx, deptWtId) }
					: {}),
			...(deptWtId ? { departmentWorktreeId: deptWtId } : {}),
			detail,
		});
	});
	const integrationPreview = includeIntegration
		? attachHostIntegrationPreview(
				host,
				actor,
				ownerDept,
				filteredWfs.map((wf) => ({ kind: "live", workflow: wf })),
				workflows,
				{ ctx: settlementCtx, omitIndividual: detail !== "full" },
			)
		: undefined;

	// 3) Visible pools in scope (direct-tier for Boss; own department for Manager)
	const canManageScope = isBoss || actorMember?.role === "manager";
	const scopedPools = canManageScope ? poolsInScope(team, ownerDept) : [];
	const allWorktrees = scopedPools.some((p) => p.temporary === true) ? host.worktreeList() : [];
	const pools: GetWfJsonPool[] = scopedPools.map((p) => {
		const liveMembers = p.members.filter((m) => Boolean(team.members[m]) && !isUnavailable(m));
		const active = liveMembers.filter((m) => allocatedTaskByMember.has(m)).length;
		const queued = [...host.assignedTasks.values()].filter(
			(t) => t.waitingPool === true && t.pool === p.name,
		).length;
		const memberSet = new Set(p.members);
		const openMemberTasks = [...host.assignedTasks.values()].filter(
			(t) => t.waitingPool !== true && memberSet.has(t.target),
		).length;
		const unmergedWorktrees = p.temporary
			? allWorktrees.filter(
					(wt) =>
						Boolean(wt.owner) &&
						memberSet.has(wt.owner!) &&
						!isScratchWorktree(wt) &&
						!isSnapshotWorktree(wt) &&
						!isDepartmentWorktree(wt),
				).length
			: 0;
		const runningBgTasks = p.temporary
			? p.members.reduce((sum, m) => sum + host.runningBgTasksOf(m).length, 0)
			: 0;
		const tempDept = p.temporary ? findTemporaryDepartmentAncestor(team.departments, p.department) : undefined;
		return buildPoolSnapshot({
			name: p.name,
			role: p.role,
			department: p.department,
			temporary: p.temporary === true,
			autoReleasePending: p.autoReleasePending === true,
			allMembers: p.members,
			liveMembers,
			active,
			queued,
			liveWorkflows: allLiveWorkflows,
			openMemberTasks,
			unmergedWorktrees,
			runningBgTasks,
			...(tempDept ? { temporaryDepartment: tempDept } : {}),
			teamPaused: host.isPaused === true,
		});
	});

	// 4) Direct child departments (hierarchically folded)
	const deptReports =
		options.deptReports ??
		listScopedDepartmentDeliveryReports(host, team, actor, {
			skipDependencyProbe: !includeSettlementDetails && section !== "ready" && section !== "decisions",
		});
	const reportByDept = new Map(deptReports.map((r) => [r.department, r] as const));
	const directDepts = isBoss
		? team.departments.filter((d) => !(d.parent ?? "").trim())
		: actorMember?.role === "manager" && ownerDept
			? childDepartments(team, ownerDept)
			: [];
	const departments: GetWfJsonDepartment[] = directDepts.map((d) => {
		const subtreeStaff = Object.values(team.members).filter((m) => {
			if (m.role === "manager" || isUnavailable(m.name)) return false;
			const md = (m.department ?? "").trim();
			return md === d.name || isDescendantDepartment(team, md, d.name);
		});
		const activeStaff = subtreeStaff.filter((m) => allocatedTaskByMember.has(m.name)).length;
		const subtreePoolNames = new Set(
			(team.pools ?? [])
				.filter((p) => p.department === d.name || isDescendantDepartment(team, p.department, d.name))
				.map((p) => p.name),
		);
		const queuedPoolTasks = [...host.assignedTasks.values()].filter(
			(t) => t.waitingPool === true && Boolean(t.pool) && subtreePoolNames.has(t.pool!),
		).length;
		const mgrName = d.manager?.trim() || undefined;
		const mgrMember = mgrName ? team.members[mgrName] : undefined;
		const mgrPaused = Boolean(mgrName && isUnavailable(mgrName));
		const mgrActive =
			mgrName && mgrMember && !mgrPaused
				? allocatedTaskByMember.has(mgrName) || activeWfOwners.owners.has(mgrName) || activeWfOwners.departments.has(d.name)
				: undefined;
		const rep = reportByDept.get(d.name);
		const serializedUnits = rep && detail !== "compact" ? serializeDepartmentUnitsForJson(rep) : [];
		return {
			name: d.name,
			parent: d.parent ?? "",
			...(mgrName ? { manager: mgrName } : {}),
			...(mgrMember?.codename ? { managerCodename: mgrMember.codename } : {}),
			...(mgrPaused ? { managerPaused: true } : {}),
			...(mgrActive !== undefined ? { managerActive: mgrActive } : {}),
			temporary: d.temporary === true,
			totalStaff: subtreeStaff.length,
			activeStaff,
			availableStaff: Math.max(0, subtreeStaff.length - activeStaff),
			queuedPoolTasks,
			readyOutputs: rep?.readyUnits.length ?? 0,
			readyUnitIds: rep ? rep.readyUnits.map((u) => u.unitId) : [],
			...(rep?.dirtyWorkingTree ? { dirtyWorkingTree: true } : {}),
			...(rep?.unknownUnits?.length ? { unknownUnitIds: [...rep.unknownUnits] } : {}),
			...(serializedUnits.length > 0 ? { units: serializedUnits } : {}),
			...(rep?.dependencies.length
				? {
						dependencies: rep.dependencies.map((dep) => ({
							from: dep.from,
							to: dep.to,
							provenance: dep.provenance,
							reason: dep.reason,
						})),
					}
				: {}),
		};
	});
	const filteredDepartments =
		section === "ready"
			? departments.filter((d) => d.readyOutputs > 0 || d.dirtyWorkingTree === true)
			: departments;

	// 5) Direct-tier visible members (respecting hierarchical folding + Allocation × Execution separation)
	const visibleMemberObjs: Member[] = isBoss
		? bossVisibleMembers(team).direct
		: actorMember?.role === "manager" && ownerDept
			? Object.values(team.members).filter((m) => {
					if (m.name === actor) return false;
					const md = (m.department ?? "").trim();
					if (md === ownerDept) return true;
					const directChild = directDepts.find((d) => d.name === md);
					if (!directChild) return false;
					return m.role === "manager" || !directChild.manager;
				})
			: actorMember
				? [actorMember]
				: [];

	// Manager capacity counts own-department workers directly; staff of direct child departments (shown in the roster
	// when their manager seat is vacant) are already counted once through `departments[].totalStaff`.
	const ownDeptOnly = !isBoss && actorMember?.role === "manager" && Boolean(ownerDept);
	const directStaff = visibleMemberObjs.filter(
		(m) =>
			m.role !== "manager" &&
			!isUnavailable(m.name) &&
			(!ownDeptOnly || (m.department ?? "").trim() === ownerDept),
	);
	const directBusy = directStaff.filter((m) => allocatedTaskByMember.has(m.name)).length;
	const deptTotal = departments.reduce((sum, d) => sum + d.totalStaff, 0);
	const deptBusy = departments.reduce((sum, d) => sum + d.activeStaff, 0);
	const poolQueued =
		pools.reduce((sum, p) => sum + p.queued, 0) +
		departments.reduce((sum, d) => sum + d.queuedPoolTasks, 0);
	const managersTotal = departments.filter((d) => d.managerActive !== undefined).length;
	const managersActive = departments.filter((d) => d.managerActive === true).length;
	const capacity = {
		workersBusy: directBusy + deptBusy,
		workersTotal: directStaff.length + deptTotal,
		bgRunning: host.runningBgTaskIdsOf(actor).length,
		poolQueued,
		ownedWorkflows: wfLoad.ownedWorkflows,
		awaitingDecision: wfLoad.awaitingDecision,
		reworkingWorkflows: wfLoad.reworkingWorkflows,
		ownedWorktrees: wfLoad.ownedWorktrees,
		managersActive,
		managersTotal,
	};

	const omitRoster = detail === "compact" || ((section === "ready" || section === "decisions") && detail !== "full");
	const members: GetWfJsonMember[] = omitRoster
		? []
		: [...visibleMemberObjs]
				.sort((a, b) => a.name.localeCompare(b.name))
				.map((m) => {
					const st = host.tracker.get(m.name);
					const status = synthesizeMemberExecution({
						allocatedTaskId: allocatedTaskByMember.get(m.name),
						trackerState: st?.state,
						trackerTaskId: st?.taskId,
						activityPhase: st?.activityPhase,
						lastEventAt: st?.lastEventAt,
						now,
						paused: host.pausedTarget(m.name),
					});
					return {
						name: m.name,
						codename: host.codenameOf(m.name),
						role: m.role,
						department: m.department ?? "",
						...(m.pool ? { pool: m.pool } : {}),
						temporary: m.temporary === true,
						...status,
					};
				});

	// 6) Open visible tasks (excluding terminal/superseded/auto-closing delivered workflow steps)
	const visibleMemberSet = new Set(visibleMemberObjs.map((m) => m.name));
	const visiblePoolSet = new Set(pools.map((p) => p.name));
	const tasks: GetWfJsonTask[] = [];
	for (const rec of host.assignedTasks.values()) {
		if (rec.workflowId) {
			const wf = ownWorkflow(ledger, rec.workflowId);
			const cls = classifyWorkflowStepRow(rec, wf);
			if (cls.suppressedFromQueues || cls.autoClosing) continue;
		}
		if (isBoss) {
			if (rec.target === "boss" && section !== "all") continue;
		} else if (actorMember?.role === "manager") {
			const inScope =
				rec.target === actor ||
				rec.assigner === actor ||
				visibleMemberSet.has(rec.target) ||
				(rec.waitingPool === true && Boolean(rec.pool) && visiblePoolSet.has(rec.pool!));
			if (!inScope) continue;
		} else {
			if (rec.target !== actor || rec.waitingDependency === true) continue;
		}
		if ((section === "ready" || section === "decisions") && rec.state !== "pending_review" && !rec.lastBlockerText) {
			continue;
		}
		tasks.push(serializeTaskRecordForJson(rec, host.paths.projectRoot));
	}

	const verifications = section === "decisions" ? collectHostDecisionVerifications(host, actor, now) : [];
	const activeMembers =
		section === "decisions"
			? collectHostDecisionActiveMembers(host, visibleMemberObjs, allocatedTaskByMember, now)
			: [];
	let orchestration: GetWfJsonSnapshot["orchestration"];
	if (section === "decisions" && (isBoss || actorMember?.role === "manager")) {
		let windowSince: number | undefined;
		for (const rec of host.assignedTasks.values()) {
			const isActiveOwn = isBoss
				? rec.target === "boss" && rec.state === "active"
				: rec.target === actor && (rec.state === "active" || rec.state === "queued");
			if (!isActiveOwn || !Number.isFinite(rec.createdAt) || rec.createdAt <= 0) continue;
			if (windowSince === undefined || rec.createdAt < windowSince) windowSince = rec.createdAt;
		}
		const ownedArchivedWfs = [...readWorkflowHistoryMap(host.paths).values()].filter((h) =>
			actorScope.isDirectlyOwnedWorkflow(h),
		);
		const actionableTaskCount = tasks.filter(
			(t) => t.target !== "boss" && (t.state === "pending_review" || Boolean(t.lastBlockerText)),
		).length;
		orchestration = computeOrchestrationStats({
			directMembers: visibleMemberObjs.length,
			ownedLiveWorkflows: directlyOwnedLiveWfs,
			ownedArchivedWorkflows: ownedArchivedWfs,
			actionableTaskCount,
			...(windowSince !== undefined ? { windowSince } : {}),
		});
	}

	const gateSnap = hooks.acceptanceRunner?.gateQueueSnapshot();
	const runtimeVersion = inspectRuntimeVersion();
	return {
		schemaVersion: 1,
		scope,
		section,
		generatedAt: now,
		...(runtimeVersion.drifted ? { runtime: runtimeVersion } : {}),
		workflows,
		...(omitRoster ? { capacity } : { pools, members, ...(options.includeCapacity ? { capacity } : {}) }),
		departments: filteredDepartments,
		tasks,
		...(verifications.length > 0 ? { verifications } : {}),
		...(activeMembers.length > 0 ? { activeMembers } : {}),
		...(orchestration ? { orchestration } : {}),
		...(integrationPreview ? { integration: integrationPreview.json } : {}),
		...(gateSnap
			? {
					gateQueue: {
						running: gateSnap.runningCount,
						maxConcurrency: gateSnap.maxConcurrency,
						queued: gateSnap.queuedCount,
						throttled: gateSnap.throttled,
					},
				}
			: {}),
	};
}

function collectHostDecisionVerifications(
	host: RuntimeHost,
	actor: string,
	now: number,
): GetWfJsonVerificationRun[] {
	return host.recentBgTasksOf(actor, 5).map((t) => {
		const tree = t.taskId?.startsWith("snap-") ? host.worktreeOf(t.taskId)?.snapshotMeta?.treeSha : undefined;
		const elapsedMs = Math.max(0, (t.status === "running" ? now : (t.finishedAt ?? now)) - t.startedAt);
		const label = t.label?.trim() ? redactCommandSecrets(t.label.trim()) : undefined;
		const command = t.command?.trim() ? redactCommandSecrets(t.command.trim()) : undefined;
		const commit = (t.endCommit ?? t.startCommit)?.trim() || undefined;
		return {
			id: t.id,
			status: t.status,
			...(label ? { label } : {}),
			...(command ? { command } : {}),
			target: t.dirLabel || "root",
			elapsedMs,
			...(tree ? { tree } : {}),
			...(commit ? { commit } : {}),
			...(t.taintedByMerge ? { tainted: true } : {}),
		};
	});
}

function collectHostDecisionActiveMembers(
	host: RuntimeHost,
	visibleMemberObjs: readonly Member[],
	allocatedTaskByMember: ReadonlyMap<string, string>,
	now: number,
): GetWfJsonActiveMember[] {
	const out: GetWfJsonActiveMember[] = [];
	for (const m of visibleMemberObjs) {
		if (host.stoppingMembers.has(m.name) || host.pausedTarget(m.name)) continue;
		const taskId = allocatedTaskByMember.get(m.name);
		if (!taskId) continue;
		const rec = host.assignedTasks.get(taskId);
		const workflowId = rec?.workflowId?.trim() || undefined;
		const startedAt = rec?.roundStartedAt ?? rec?.startedAt ?? rec?.createdAt;
		const elapsedMs =
			typeof startedAt === "number" && Number.isFinite(startedAt) && startedAt > 0
				? Math.max(0, now - startedAt)
				: undefined;
		out.push({
			name: m.name,
			codename: host.codenameOf(m.name),
			role: m.role,
			...(m.department ? { department: m.department } : {}),
			...(workflowId ? { workflowId } : {}),
			taskId,
			...(elapsedMs !== undefined ? { elapsedMs } : {}),
		});
	}
	out.sort((a, b) => (b.elapsedMs ?? -1) - (a.elapsedMs ?? -1) || a.name.localeCompare(b.name));
	return out;
}

function withHostVerificationsForTracker(
	host: RuntimeHost,
	actor: string,
	now: number,
	snap: GetWfJsonSnapshot,
	precomputed?: readonly GetWfJsonVerificationRun[],
): GetWfJsonSnapshot {
	const verifications = precomputed ?? collectHostDecisionVerifications(host, actor, now);
	return verifications.length > 0 ? { ...snap, verifications: [...verifications] } : snap;
}

function computeHostDecisionChanges(
	host: RuntimeHost,
	hooks: Pick<WorkflowEngineHooks, "getTaskText"> & Partial<Pick<WorkflowEngineHooks, "acceptanceRunner">>,
	actor: string,
	team: ReturnType<RuntimeHost["reload"]>,
	ledger: ReturnType<typeof readWorkflowLedgerStrict>,
	actorScope: ReturnType<typeof computeActorReadScope>,
	now: number,
	verifications: readonly GetWfJsonVerificationRun[],
): GetWfJsonDecisionChangesSummary | undefined {
	if (!host.wfChangesTracker) return undefined;
	const lightSnap = buildHostOverviewJsonSnapshot(host, hooks, actor, "all", {
		team,
		ledger,
		actorScope,
		now,
		includeSettlementDetails: false,
	});
	const curr = buildWfChangeSnapshot(withHostVerificationsForTracker(host, actor, now, lightSnap, verifications));
	const prev = host.wfChangesTracker.get(actor);
	host.wfChangesTracker.set(actor, curr);
	if (!prev) return undefined;
	const removedWfIds = Object.keys(prev.workflows).filter((id) => !Object.hasOwn(curr.workflows, id));
	return summarizeDecisionChanges(prev, curr, buildArchivedWorkflowStatusMap(host, removedWfIds));
}

/** Structured scoped JSON snapshot for `get_wf({ format: "json" })` (Boss and host-side queries). */
function getWfJsonForHost(
	host: RuntimeHost,
	hooks: Pick<WorkflowEngineHooks, "getTaskText"> & Partial<Pick<WorkflowEngineHooks, "acceptanceRunner">>,
	actor: string,
	params: BossGetWfParams | MemberGetWfParams,
): string {
	const team = host.reload();
	host.reloadAssignedTasks();
	if (host.taskStore.readFault !== undefined) {
		return hooks.getTaskText({ section: "assigned" });
	}
	const now = Date.now();
	const actorMember = actor === "boss" ? undefined : team.members[actor];
	const isBoss = actor === "boss";
	const actorOpenTasks = isBoss
		? []
		: [...host.assignedTasks.values()].filter(
				(r) => r.target === actor && (r.state === "active" || r.state === "queued"),
			);
	const hasActiveIndependentTask = actorOpenTasks.some((r) => r.independent === true);
	const referencedWfIds = hasActiveIndependentTask
		? extractReferencedWfIds(actorOpenTasks.flatMap((r) => [r.text, r.title, r.followUpOf, r.reviewOf]))
		: undefined;
	const actorScope = computeActorReadScope(team, actor, isBoss ? "boss" : actorMember?.role, {
		hasActiveIndependentTask,
		...(referencedWfIds ? { referencedWfIds } : {}),
	});
	const ownerDept = actorScope.ownerDept;
	const scope = {
		actor,
		role: isBoss ? "boss" : (actorMember?.role ?? "member"),
		department: ownerDept,
	};
	const wfId = params.wfId?.trim() || undefined;
	const wfIds = normalizeRequestedWfIds(params.wfIds);
	const invalidSelection = validateWfIdSelection(wfId, wfIds);
	if (invalidSelection) return invalidSelection;
	const detail = normalizeGetWfDetail(params.detail);
	const maxChars = normalizeGetWfMaxChars(params.maxChars);
	const includeDeliverables = params.deliverables === true || Boolean(params.include?.includes("deliverables"));
	const includeDiff = Boolean(params.include?.includes("diff"));
	const includeIntegration = Boolean(params.include?.includes("integration"));
	if (
		!wfId &&
		!wfIds &&
		(params.section === "profiles" || params.member?.trim() || params.module?.trim())
	) {
		// Delegate profile errors/filtering verbatim for now (keep error prefixes intact).
		const profileText = hooks.getTaskText({
			section: "profiles",
			member: params.member,
			module: params.module,
			...(detail === "full" ? { detailed: true } : {}),
		});
		return formatProfilesJsonEnvelope({
			scope,
			now,
			profileText,
			errorPrefixes: [PROFILE_NOT_FOUND_PREFIX, PROFILE_DIRECT_CHAIN_PREFIX, "Task ledger"],
			...(maxChars !== undefined ? { maxChars } : {}),
		});
	}
	let ledger: ReturnType<typeof readWorkflowLedgerStrict>;
	try {
		ledger = readWorkflowLedgerStrict(host.paths);
	} catch (error) {
		return formatWorkflowLedgerUnreadable(error, host.paths.workflows);
	}
	const actorScopeWithAncestors = computeActorReadScope(team, actor, isBoss ? "boss" : actorMember?.role, {
		hasActiveIndependentTask,
		...(referencedWfIds ? { referencedWfIds } : {}),
		liveWorkflows: Object.values(ledger.workflows),
	});
	const findArchived = buildHostArchivedLookup(host);

	// 0) Ordered batch lookup (`wfIds` passed)
	if (wfIds) {
		const batchCtx = createHostSettlementQueryContext(host);
		return executeBatchWfJsonQuery({
			wfIds,
			scope,
			actorScope: actorScopeWithAncestors,
			now,
			projectRoot: host.paths.projectRoot,
			membersRoot: host.paths.members,
			includeDeliverables,
			includeDiff,
			includeIntegration,
			detail,
			...(maxChars !== undefined ? { maxChars } : {}),
			notFoundPrefix: WF_NOT_FOUND_PREFIX,
			findLive: (targetId) => ownWorkflow(ledger, targetId),
			findArchived,
			buildSettlementInput: (wf) => buildSettlementWorkflowInput(host, wf, batchCtx),
			attachIntegrationPreview: (candidates, serialized, options) =>
				attachHostIntegrationPreview(host, actor, ownerDept, candidates, serialized, { ...options, ctx: batchCtx }),
		});
	}

	// 1) Single-ID lookup (`wfId` passed, including `"wf-xxxx/<nodeId>"` node lookup)
	if (wfId) {
		const parsedTarget = parseWfNodeTarget(wfId);
		if (parsedTarget?.nodeId) {
			return executeSingleWfNodeJsonQuery({
				wfId: parsedTarget.wfId,
				nodeId: parsedTarget.nodeId,
				scope,
				actorScope: actorScopeWithAncestors,
				now,
				projectRoot: host.paths.projectRoot,
				membersRoot: host.paths.members,
				includeDeliverables,
				detail,
				...(maxChars !== undefined ? { maxChars } : {}),
				notFoundPrefix: WF_NOT_FOUND_PREFIX,
				findLive: (targetId) => ownWorkflow(ledger, targetId),
				findArchived,
				buildSettlementInput: (wf) => buildSettlementWorkflowInput(host, wf),
			});
		}
		const single = executeSingleWfJsonQuery({
			wfId,
			scope,
			actorScope: actorScopeWithAncestors,
			now,
			projectRoot: host.paths.projectRoot,
			membersRoot: host.paths.members,
			includeDeliverables,
			includeDiff,
			includeIntegration,
			detail,
			...(maxChars !== undefined ? { maxChars } : {}),
			notFoundPrefix: WF_NOT_FOUND_PREFIX,
			findLive: (targetId) => ownWorkflow(ledger, targetId),
			findArchived,
			buildSettlementInput: (wf) => buildSettlementWorkflowInput(host, wf),
			attachIntegrationPreview: (candidates, serialized, options) =>
				attachHostIntegrationPreview(host, actor, ownerDept, candidates, serialized, options),
		});
		if (single.handled) return single.text;
		const liveTask = host.assignedTasks.get(wfId);
		if (liveTask && (isBoss || liveTask.target === actor || liveTask.assigner === actor)) {
			return formatSingleTaskJsonEnvelope({
				scope,
				now,
				task: serializeTaskRecordForJson(liveTask, host.paths.projectRoot),
				...(maxChars !== undefined ? { maxChars } : {}),
			});
		}
		return `${WF_NOT_FOUND_PREFIX} "${wfId}".`;
	}

	const section = params.section ?? (isBoss ? "assigned" : "all");
	if (section === "capabilities") {
		return formatCapabilitiesJsonEnvelope({
			scope,
			now,
			capabilities: buildHostCapabilities(host, actor, team),
			...(maxChars !== undefined ? { maxChars } : {}),
		});
	}
	if (section === "templates") {
		const visibleLive = Object.values(ledger.workflows).filter((w) => actorScope.canViewWorkflow(w));
		const visibleArchived = [...readWorkflowHistoryMap(host.paths).values()].filter((h) =>
			actorScope.canViewArchivedWorkflow(h),
		);
		const templates = buildWorkflowTemplatesList({
			liveWorkflows: visibleLive,
			archivedWorkflows: visibleArchived,
			team,
			actor,
			actorRole: actor === "boss" ? "boss" : (team.members[actor]?.role ?? "worker"),
			actorDepartment: actorScope.ownerDept,
			detail,
		});
		return formatTemplatesJsonEnvelope({
			scope,
			now,
			templates,
			...(maxChars !== undefined ? { maxChars } : {}),
		});
	}

	if (section === "plan") {
		const projectPlan = (r: AssignedTaskRecord) => ({
			taskId: r.taskId,
			...(r.title ? { title: redactCommandSecrets(r.title) } : {}),
			steps: r.plan!.steps.map((s) => ({ title: redactCommandSecrets(s.title), status: s.status })),
		});
		let plan: NonNullable<GetWfJsonSnapshot["plan"]>;
		if (isBoss) {
			const visiblePlanRecords = visiblePlanRecordsForHost(host, { isBoss: true });
			const rootRecords = visiblePlanRecords.filter((r) => r.target === "boss" && hasActivePlanRecord(r));
			const root = rootRecords.find((r) => r.state === "active") ?? rootRecords[0];
			plan = {
				...(root ? { root: projectPlan(root) } : {}),
				...(rootRecords.length > 1 ? { roots: rootRecords.map(projectPlan) } : {}),
				members: visiblePlanRecords
					.filter((r) => r.target !== "boss" && hasActivePlanRecord(r))
					.map((r) => ({ member: r.target, ...projectPlan(r) })),
			};
		} else {
			const visiblePlanRecords = visiblePlanRecordsForHost(host, { isBoss: false, ownerDept });
			const rootRec = visiblePlanRecords.find((r) => r.target === "boss");
			plan = {
				...(rootRec?.plan ? { root: projectPlan(rootRec) } : {}),
				members: visiblePlanRecords
					.filter((r) => r.target !== "boss" && r.plan)
					.map((r) => ({ member: r.target, ...projectPlan(r) })),
			};
		}
		const snapshot: GetWfJsonSnapshot = {
			schemaVersion: 1,
			scope,
			section: "plan",
			generatedAt: now,
			plan,
		};
		return applyJsonMaxCharsBudget(snapshot, maxChars);
	}

	if (section === "changes") {
		return executeWfChangesJsonQuery({
			scope,
			now,
			...(maxChars !== undefined ? { maxChars } : {}),
			getPrev: () => host.wfChangesTracker?.get(actor),
			setCurr: (curr) => {
				host.wfChangesTracker?.set(actor, curr);
			},
			buildLightOverview: () =>
				withHostVerificationsForTracker(
					host,
					actor,
					now,
					buildHostOverviewJsonSnapshot(host, hooks, actor, "all", {
						team,
						ledger,
						actorScope,
						now,
						includeSettlementDetails: false,
					}),
				),
			buildFullOverview: () =>
				buildHostOverviewJsonSnapshot(host, hooks, actor, isBoss ? "assigned" : "all", {
					team,
					ledger,
					actorScope,
					now,
					includeSettlementDetails: true,
					detail,
				}),
			lookupArchivedStatuses: (removedWfIds) => buildArchivedWorkflowStatusMap(host, removedWfIds),
		});
	}

	const snapshot = buildHostOverviewJsonSnapshot(host, hooks, actor, section, {
		team,
		ledger,
		actorScope,
		now,
		includeSettlementDetails: true,
		includeDiff,
		includeIntegration,
		includeOutput: includeDeliverables || section === "ready" || section === "decisions",
		includeDeliverableBodies: includeDeliverables,
		detail,
	});
	if (section === "decisions") {
		const changesSummary = computeHostDecisionChanges(
			host,
			hooks,
			actor,
			team,
			ledger,
			actorScope,
			now,
			snapshot.verifications ?? [],
		);
		if (changesSummary) snapshot.changesSummary = changesSummary;
	} else if ((section === "assigned" || section === "all") && host.wfChangesTracker) {
		// Never let `detail: "compact"` drop nodes/members/pools from the incremental changes baseline.
		const baselineSnap =
			detail === "compact"
				? buildHostOverviewJsonSnapshot(host, hooks, actor, "all", {
						team,
						ledger,
						actorScope,
						now,
						includeSettlementDetails: false,
					})
				: snapshot;
		host.wfChangesTracker.set(
			actor,
			buildWfChangeSnapshot(withHostVerificationsForTracker(host, actor, now, baselineSnap)),
		);
	}
	return applyJsonMaxCharsBudget(snapshot, maxChars);
}

/** Owner-only static `create_wf` definition lookup (`get_wf({ wfId, format: "definition" })`). */
function getWfDefinitionForHost(
	host: RuntimeHost,
	actor: string,
	params: BossGetWfParams | MemberGetWfParams,
): string {
	const wfId = params.wfId?.trim() || undefined;
	const wfIds = normalizeRequestedWfIds(params.wfIds);
	const invalidSelection = validateWfIdSelection(wfId, wfIds);
	if (invalidSelection) return invalidSelection;
	const team = host.reload();
	const actorMember = actor === "boss" ? undefined : team.members[actor];
	const actorScope = computeActorReadScope(team, actor, actor === "boss" ? "boss" : actorMember?.role);
	let ledger: ReturnType<typeof readWorkflowLedgerStrict>;
	try {
		ledger = readWorkflowLedgerStrict(host.paths);
	} catch (error) {
		return formatWorkflowLedgerUnreadable(error, host.paths.workflows);
	}
	return executeWfDefinitionQuery({
		wfId,
		actorScope,
		notFoundPrefix: WF_NOT_FOUND_PREFIX,
		findLive: (targetId) => ownWorkflow(ledger, targetId),
		findArchived: buildHostArchivedLookup(host),
	});
}

/** Unified `get_wf`: inspect one workflow/task or view live workflows + triage/plan/profile sections. */
export function getWfTextForHost(
	host: RuntimeHost,
	hooks: Pick<WorkflowEngineHooks, "getTaskText"> & Partial<Pick<WorkflowEngineHooks, "acceptanceRunner">>,
	actor: string,
	params: BossGetWfParams | MemberGetWfParams = {},
): string {
	const wfId = params.wfId?.trim() || undefined;
	const wfIds = normalizeRequestedWfIds(params.wfIds);
	const invalidSelection = validateWfIdSelection(wfId, wfIds);
	if (invalidSelection) return invalidSelection;
	if (params.format === "definition") {
		return getWfDefinitionForHost(host, actor, params);
	}
	if (params.format === "json") {
		return getWfJsonForHost(host, hooks, actor, params);
	}
	const team = host.reload();
	host.reloadAssignedTasks();
	const actorOpenTasks =
		actor === "boss"
			? []
			: [...host.assignedTasks.values()].filter(
					(r) => r.target === actor && (r.state === "active" || r.state === "queued"),
				);
	const hasActiveIndependentTask = actorOpenTasks.some((r) => r.independent === true);
	const referencedWfIds = hasActiveIndependentTask
		? extractReferencedWfIds(actorOpenTasks.flatMap((r) => [r.text, r.title, r.followUpOf, r.reviewOf]))
		: undefined;
	const actorScope = computeActorReadScope(team, actor, actor === "boss" ? "boss" : team.members[actor]?.role, {
		hasActiveIndependentTask,
		...(referencedWfIds ? { referencedWfIds } : {}),
	});
	const detail = normalizeGetWfDetail(params.detail);
	const maxChars = normalizeGetWfMaxChars(params.maxChars);
	const includeIntegration = Boolean(params.include?.includes("integration"));
	const includeDeliverables = params.deliverables === true || Boolean(params.include?.includes("deliverables"));
	if (
		!wfId &&
		!wfIds &&
		(params.section === "profiles" || params.member?.trim() || params.module?.trim())
	) {
		return applyTextMaxCharsBudget(
			hooks.getTaskText({
				section: "profiles",
				member: params.member,
				module: params.module,
				...(detail === "full" ? { detailed: true } : {}),
			}),
			maxChars,
		);
	}
	let ledger: ReturnType<typeof readWorkflowLedgerStrict>;
	try {
		ledger = readWorkflowLedgerStrict(host.paths);
	} catch (error) {
		return formatWorkflowLedgerUnreadable(error, host.paths.workflows);
	}
	const actorScopeWithAncestors = computeActorReadScope(team, actor, actor === "boss" ? "boss" : team.members[actor]?.role, {
		hasActiveIndependentTask,
		...(referencedWfIds ? { referencedWfIds } : {}),
		liveWorkflows: Object.values(ledger.workflows),
	});
	const findArchived = buildHostArchivedLookup(host);
	const sampleHostLiveDigest = (wf: GraphWorkflowRecord): string | null | undefined => {
		if (!wf.worktreeId && !wf.contentRevisions?.length) return undefined;
		const wt = wf.worktreeId ? host.worktreeOf(wf.worktreeId) : host.worktreeOf(wf.id);
		const sampled = wf.worktreeId
			? wt && existsSync(wt.path)
				? computeWorktreeContentDigest(wt.path)
				: undefined
			: workflowHasMutableContent(wf)
				? computeWorkflowContentDigest(wf, {
						projectRoot: host.paths.projectRoot,
						membersRoot: host.paths.members,
					})
				: undefined;
		return sampled ?? (wf.worktreeId ? null : undefined);
	};

	if (wfIds) {
		return executeBatchWfTextQuery({
			wfIds,
			actorScope: actorScopeWithAncestors,
			membersRoot: host.paths.members,
			includeDeliverables,
			includeIntegration,
			...(maxChars !== undefined ? { maxChars } : {}),
			notFoundPrefix: WF_NOT_FOUND_PREFIX,
			findLive: (targetId) => ownWorkflow(ledger, targetId),
			findArchived,
			attachIntegrationPreview: (candidates, options) =>
				attachHostIntegrationPreview(host, actor, actorScope.ownerDept, candidates, undefined, options),
		});
	}

	if (wfId) {
		const parsedTarget = parseWfNodeTarget(wfId);
		if (parsedTarget?.nodeId) {
			return applyTextMaxCharsBudget(
				renderSingleWfNodeText({
					wfId: parsedTarget.wfId,
					nodeId: parsedTarget.nodeId,
					actorScope: actorScopeWithAncestors,
					projectRoot: host.paths.projectRoot,
					membersRoot: host.paths.members,
					includeDeliverables,
					detail,
					notFoundPrefix: WF_NOT_FOUND_PREFIX,
					formatMember: (name) => (name === "boss" ? "boss" : `${host.codenameOf(name)}(${name})`),
					findLive: (targetId) => ownWorkflow(ledger, targetId),
					findArchived,
					sampleLiveDigest: sampleHostLiveDigest,
				}),
				maxChars,
			);
		}
		const resolved = resolveVisibleWorkflow({
			id: wfId,
			actorScope: actorScopeWithAncestors,
			findLive: (targetId) => ownWorkflow(ledger, targetId),
			findArchived,
		});
		if (resolved.kind === "out_of_scope") {
			return `${WF_NOT_FOUND_PREFIX} "${wfId}" (outside your visibility scope).`;
		}
		if (resolved.kind === "live") {
			const wf = resolved.workflow;
			if (detail === "compact") {
				return applyTextMaxCharsBudget(
					renderCompactSingleWorkflowText(wf, {
						formatMember: (name) => (name === "boss" ? "boss" : `${host.codenameOf(name)}(${name})`),
						liveDigest: sampleHostLiveDigest(wf),
					}),
					maxChars,
				);
			}
			const isOwner = actorScope.canOwnWorkflow(wf);
			const lines: string[] = [renderGraph(host, wf)];
			lines.push(
				`Owner: ${wf.owner}${wf.ownerDepartment ? ` (${wf.ownerDepartment})` : ""} · Round: #${wf.round} (${wf.reworkCount} rework)${wf.parentWfId ? ` · Parent: ${wf.parentWfId}` : ""}`,
			);
			if (wf.contributors.length > 0) {
				lines.push(`Writers: ${wf.contributors.map((m) => `${host.codenameOf(m)}(${m})`).join(", ")}`);
			}
			const wtLine = formatWorktreeSummaryLine(host, wf);
			if (wtLine) lines.push(wtLine);
			if (wf.baseSync) {
				if (wf.baseSync.conflictPending) {
					const files = wf.baseSync.conflicting?.length ? ` (${wf.baseSync.conflicting.join(", ")})` : "";
					lines.push(
						`Base sync: CONFLICT PENDING from ${wf.baseSync.branch}@${wf.baseSync.commit}${files} · prior round #${wf.baseSync.afterRound} checks stale`,
					);
				} else if (isWorkflowVerificationStaleAfterSync(wf)) {
					lines.push(
						`Base sync: synced from ${wf.baseSync.branch}@${wf.baseSync.commit} after round #${wf.baseSync.afterRound} (prior round checks stale)`,
					);
				} else {
					lines.push(`Base sync: synced from ${wf.baseSync.branch}@${wf.baseSync.commit}`);
				}
			}
			for (const id of wf.nodeOrder) {
				const n = ownNode(wf, id)!;
				if (n.kind === "run" && n.state === "running" && hooks.acceptanceRunner) {
					const qPos = hooks.acceptanceRunner.queuePosition(runKey(wf.id, id));
					if (qPos !== undefined) {
						const snap = hooks.acceptanceRunner.gateQueueSnapshot();
						const loadNote = snap.throttled ? ", waiting for host headroom" : "";
						lines.push(
							`  [${id}] queued in gate queue (#${qPos}/${snap.queuedCount} · ${snap.runningCount}/${snap.maxConcurrency} running${loadNote})`,
						);
						continue;
					}
				}
				if (!n.outputSummary && !n.outputPath && !n.blockReason) continue;
				const relPath = n.outputPath
					? ` (${projectRelativePath(n.outputPath, host.paths.projectRoot)})`
					: "";
				const detailText = n.blockReason
					? `BLOCKED: ${n.blockReason}`
					: (n.outputSummary ?? "");
				lines.push(`  [${id}] ${detailText}${relPath}`);
				const nodeRisks = [
					...(n.deliverableBrief?.risks ?? []),
					...(n.deliverableBrief?.remainingIssues ?? []),
				];
				if (nodeRisks.length > 0) {
					for (const risk of nodeRisks) lines.push(`    - risk: ${risk}`);
				}
				const nodeItemsIdx = formatDeliverableItemsIndex(n.deliverableBrief?.items, 8);
				if (nodeItemsIdx) {
					lines.push(`    - items: ${clipText(nodeItemsIdx, 200, "…")}`);
				}
			}
			if (params.include?.includes("deliverables")) {
				const delivBlocks: string[] = [];
				for (const id of wf.nodeOrder) {
					const n = ownNode(wf, id);
					if (!n?.outputPath) continue;
					const body = readContainedDeliverableBody(host.paths.members, n.outputPath);
					if (body) delivBlocks.push(`--- [${id}] ---\n${body}`);
				}
				if (delivBlocks.length > 0) {
					lines.push("", "[DELIVERABLES]", ...delivBlocks);
				}
			}
			if (wf.roundsHistory?.length) {
				lines.push(`Previous rounds: ${wf.roundsHistory.map((r) => `#${r.round} (${r.status})`).join(" -> ")}`);
			}
			if (wf.board?.trim()) {
				const trimmedBoard = wf.board.trim();
				if (detail === "full" || trimmedBoard.length <= 240) {
					lines.push("", "[WORKFLOW BOARD]", trimmedBoard);
				} else {
					lines.push("", `[WORKFLOW BOARD] (${trimmedBoard.length} chars; pass detail="full" to expand)`);
				}
			}
			if (wf.notes) {
				const noteBlocks: string[] = [];
				let totalNoteChars = 0;
				let totalNotes = 0;
				for (const [memberName, entries] of Object.entries(wf.notes)) {
					if (!Object.hasOwn(wf.notes, memberName) || !entries?.length) continue;
					if (!isOwner && memberName !== actor) continue;
					const formatted = formatNumberedNotes(entries);
					totalNoteChars += formatted.length;
					totalNotes += entries.length;
					noteBlocks.push(`- ${host.codenameOf(memberName)}(${memberName}):\n${formatted}`);
				}
				if (noteBlocks.length > 0) {
					if (detail === "full" || totalNoteChars <= 240) {
						lines.push("", "[WORKFLOW NOTES]", ...noteBlocks);
					} else {
						lines.push(
							"",
							`[WORKFLOW NOTES] (${noteBlocks.length} ${noteBlocks.length === 1 ? "target" : "targets"}, ${totalNotes} ${totalNotes === 1 ? "note" : "notes"}; pass detail="full" to expand)`,
						);
					}
				}
			}
			const verEntries = collectWorkflowVerificationIds(wf).flatMap(
				(vid) => readTaskVerification(host.paths, vid).entries,
			);
			if (verEntries.length > 0) {
				const wt = wf.worktreeId ? host.worktreeOf(wf.worktreeId) : host.worktreeOf(wf.id);
				const liveFp = wt && existsSync(wt.path) ? computeWorktreeContentFingerprint(wt.path) : undefined;
				const verBlock = formatVerificationBlock({
					entries: verEntries,
					...(liveFp ? { liveFingerprint: liveFp } : {}),
					collapseStale: detail !== "full",
				});
				if (verBlock) lines.push("", verBlock);
			}
			if (includeIntegration) {
				const preview = attachHostIntegrationPreview(
					host,
					actor,
					actorScope.ownerDept,
					[{ kind: "live", workflow: wf }],
					undefined,
					{ emitWhenAllSkipped: true },
				);
				if (preview) lines.push("", preview.text);
			}
			return applyTextMaxCharsBudget(lines.join("\n"), maxChars);
		}
		if (resolved.kind === "archived") {
			const baseText = renderArchivedWorkflowDetailText(resolved.workflow, host.paths.members, includeDeliverables);
			if (includeIntegration) {
				const preview = attachHostIntegrationPreview(
					host,
					actor,
					actorScope.ownerDept,
					[{ kind: "archived", workflow: resolved.workflow }],
					undefined,
					{ emitWhenAllSkipped: true },
				);
				if (preview) return applyTextMaxCharsBudget(`${baseText}\n\n${preview.text}`, maxChars);
			}
			return applyTextMaxCharsBudget(baseText, maxChars);
		}
		// Fall back to direct task lookup (Boss root wf-* or individual live step task).
		const taskText = hooks.getTaskText({ taskId: wfId });
		if (taskText.startsWith("Task not found:")) {
			return `${WF_NOT_FOUND_PREFIX} "${wfId}".`;
		}
		return applyTextMaxCharsBudget(taskText, maxChars);
	}

	// Section-based overview
	const section = params.section;
	if (section === "profiles" || params.member?.trim() || params.module?.trim()) {
		return applyTextMaxCharsBudget(
			hooks.getTaskText({
				section: "profiles",
				member: params.member,
				module: params.module,
				...(detail === "full" ? { detailed: true } : {}),
			}),
			maxChars,
		);
	}
	if (section === "capabilities") {
		return applyTextMaxCharsBudget(formatCapabilitiesText(buildHostCapabilities(host, actor, team)), maxChars);
	}
	if (section === "templates") {
		const visibleLive = Object.values(ledger.workflows).filter((w) => actorScope.canViewWorkflow(w));
		const visibleArchived = [...readWorkflowHistoryMap(host.paths).values()].filter((h) =>
			actorScope.canViewArchivedWorkflow(h),
		);
		const templates = buildWorkflowTemplatesList({
			liveWorkflows: visibleLive,
			archivedWorkflows: visibleArchived,
			team,
			actor,
			actorRole: actor === "boss" ? "boss" : (team.members[actor]?.role ?? "worker"),
			actorDepartment: actorScope.ownerDept,
			detail,
		});
		return applyTextMaxCharsBudget(formatWorkflowTemplatesText(templates, detail), maxChars);
	}
	if (section === "plan") {
		return applyTextMaxCharsBudget(hooks.getTaskText({ section: "plan" }), maxChars);
	}

	const visibleWfs = Object.values(ledger.workflows).filter((wf) => actorScope.canOwnWorkflow(wf));

	const awaiting = visibleWfs.filter((w) => w.status === "awaiting_settlement");
	const blocked = visibleWfs.filter((w) => w.status === "blocked");
	const running = visibleWfs.filter((w) => w.status === "running");

	if (section === "decisions" || section === "ready") {
		if (host.taskStore.readFault !== undefined) {
			return hooks.getTaskText({ section });
		}
		if (detail === "compact") {
			const now = Date.now();
			const compactSnap = buildHostOverviewJsonSnapshot(host, hooks, actor, section, {
				team,
				ledger,
				actorScope,
				now,
				includeSettlementDetails: true,
				includeOutput: true,
				detail: "standard",
				includeCapacity: true,
			});
			if (section === "decisions") {
				const changesSummary = computeHostDecisionChanges(
					host,
					hooks,
					actor,
					team,
					ledger,
					actorScope,
					now,
					compactSnap.verifications ?? [],
				);
				return applyTextMaxCharsBudget(
					renderCompactDecisionsView({
						workflows: compactSnap.workflows ?? [],
						tasks: compactSnap.tasks,
						departments: compactSnap.departments,
						capacity: compactSnap.capacity,
						verifications: compactSnap.verifications,
						activeMembers: compactSnap.activeMembers,
						orchestration: compactSnap.orchestration,
						changesSummary,
					}),
					maxChars,
				);
			}
			return applyTextMaxCharsBudget(
				renderCompactOverviewText({
					workflows: compactSnap.workflows ?? [],
					departments: compactSnap.departments,
					capacity: compactSnap.capacity,
				}),
				maxChars,
			);
		}
		const baseReady = hooks.getTaskText({ section });
		if (baseReady.startsWith("Task ledger unreadable")) return baseReady;
		const deptReports = listScopedDepartmentDeliveryReports(host, team, actor);
		const deptOutputsBlock = formatDepartmentOutputsForReady(deptReports);
		let supplementalBlocks: string[] = [];
		if (section === "decisions") {
			const now = Date.now();
			const decisionSnap = buildHostOverviewJsonSnapshot(host, hooks, actor, "decisions", {
				team,
				ledger,
				actorScope,
				now,
				includeSettlementDetails: false,
				deptReports,
			});
			const changesSummary = computeHostDecisionChanges(
				host,
				hooks,
				actor,
				team,
				ledger,
				actorScope,
				now,
				decisionSnap.verifications ?? [],
			);
			supplementalBlocks = renderDecisionSupplementalSections({
				departments: decisionSnap.departments,
				verifications: decisionSnap.verifications,
				activeMembers: decisionSnap.activeMembers,
				orchestration: decisionSnap.orchestration,
				changesSummary,
				includeDelivery: (decisionSnap.departments?.length ?? 0) > 0,
			});
		}
		if (visibleWfs.length === 0 && !deptOutputsBlock && supplementalBlocks.length === 0) {
			return applyTextMaxCharsBudget(baseReady, maxChars);
		}
		const header = section === "decisions" ? "[DECISIONS]" : "[READY]";
		// Keep the task-level queue body from the standalone renderer, dropping its own header and trailing
		// `[Capacity]` footer so the merged output carries one header and one capacity tail.
		const capIdx = baseReady.indexOf("\n[Capacity]");
		const capTail = capIdx >= 0 ? baseReady.slice(capIdx) : "";
		const baseBody = capIdx >= 0 ? baseReady.slice(0, capIdx) : baseReady;
		const bodyLines = baseBody.split("\n");
		if (bodyLines[0] === header) bodyLines.shift();
		const taskQueue = bodyLines.join("\n").trim();
		const wfLines: string[] = [];
		const readyCtx = createHostSettlementQueryContext(host);
		if (awaiting.length > 0) {
			wfLines.push(
				...renderAwaitingSettlementWorkflowsBlock(awaiting.map((wf) => buildSettlementWorkflowInput(host, wf, readyCtx))),
			);
		}
		if (blocked.length > 0) {
			wfLines.push(`BLOCKED (${blocked.length})`);
			for (const wf of blocked) {
				const bNode = Object.values(wf.nodes).find((n) => n.state === "blocked");
				wfLines.push(`  ${wf.id}${wf.name ? `  ${wf.name}` : ""}  ${bNode?.blockReason ? clipText(bNode.blockReason, 80, "…") : "blocked"}`);
			}
		}
		if (running.length > 0) {
			wfLines.push(`IN PROGRESS (${running.length}): ${running.map((w) => w.id).join(", ")}`);
		}
		if (params.include?.includes("deliverables")) {
			const delivBlocks: string[] = [];
			for (const wf of [...awaiting, ...blocked]) {
				for (const id of wf.nodeOrder) {
					const n = ownNode(wf, id);
					if (!n?.outputPath) continue;
					const body = readContainedDeliverableBody(host.paths.members, n.outputPath);
					if (body) delivBlocks.push(`--- [${wf.id}/${id}] ---\n${body}`);
				}
			}
			if (delivBlocks.length > 0) {
				wfLines.push("", "[DELIVERABLES]", ...delivBlocks);
			}
		}
		if (includeIntegration && awaiting.length > 0) {
			const preview = attachHostIntegrationPreview(
				host,
				actor,
				actorScope.ownerDept,
				awaiting.map((wf) => ({ kind: "live", workflow: wf })),
				undefined,
				{ ctx: readyCtx },
			);
			if (preview) wfLines.push("", preview.text);
		}
		const blocks = [taskQueue, wfLines.join("\n"), deptOutputsBlock, ...supplementalBlocks].filter(Boolean);
		const out = blocks.length > 0 ? `${header}\n${blocks.join("\n\n")}${capTail}` : `${header}${capTail}`;
		return applyTextMaxCharsBudget(out, maxChars);
	}

	let baselineResetBanner = "";
	if (section === "changes") {
		if (host.taskStore.readFault !== undefined) {
			return hooks.getTaskText({ section: "assigned" });
		}
		const now = Date.now();
		const lightSnap = withHostVerificationsForTracker(
			host,
			actor,
			now,
			buildHostOverviewJsonSnapshot(host, hooks, actor, "all", {
				team,
				ledger,
				actorScope,
				now,
				includeSettlementDetails: false,
			}),
		);
		const delta = executeWfChangesTextQuery({
			lightSnap,
			getPrev: () => host.wfChangesTracker?.get(actor),
			setCurr: (curr) => {
				host.wfChangesTracker?.set(actor, curr);
			},
			lookupArchivedStatuses: (removedWfIds) => buildArchivedWorkflowStatusMap(host, removedWfIds),
		});
		if (delta.hit) return applyTextMaxCharsBudget(delta.text, maxChars);
		baselineResetBanner = delta.baselineResetBanner;
	}

	if (detail === "compact" && host.taskStore.readFault === undefined) {
		const now = Date.now();
		const deptReports = listScopedDepartmentDeliveryReports(host, team, actor, { skipDependencyProbe: true });
		if (section !== "changes" && host.wfChangesTracker) {
			const lightSnap = withHostVerificationsForTracker(
				host,
				actor,
				now,
				buildHostOverviewJsonSnapshot(host, hooks, actor, "all", {
					team,
					ledger,
					actorScope,
					now,
					includeSettlementDetails: false,
					deptReports,
				}),
			);
			host.wfChangesTracker.set(actor, buildWfChangeSnapshot(lightSnap));
		}
		const compactSnap = buildHostOverviewJsonSnapshot(host, hooks, actor, "all", {
			team,
			ledger,
			actorScope,
			now,
			includeSettlementDetails: true,
			includeOutput: true,
			detail: "standard",
			includeCapacity: true,
			deptReports,
		});
		const renderedBase = renderCompactOverviewText({
			workflows: compactSnap.workflows ?? [],
			departments: compactSnap.departments,
			capacity: compactSnap.capacity,
			showDepartmentsCapacity: true,
		});
		const runtimeNotice = formatRuntimeDriftNotice(inspectRuntimeVersion());
		const rendered = runtimeNotice ? `${runtimeNotice}\n\n${renderedBase}` : renderedBase;
		return applyTextMaxCharsBudget(baselineResetBanner ? `${baselineResetBanner}${rendered}` : rendered, maxChars);
	}

	const overviewSection = section === "changes" ? undefined : section;
	const isCompactOverview = overviewSection !== "all";
	const visibleWfIds = isCompactOverview && visibleWfs.length > 0 ? new Set(visibleWfs.map((w) => w.id)) : undefined;
	const baseView = hooks.getTaskText({
		...(overviewSection ? { section: overviewSection } : {}),
		compactOverview: isCompactOverview,
		...(visibleWfIds ? { excludeWorkflowIds: visibleWfIds } : {}),
	});
	// Fail-closed on corrupt task ledger: never prepend `[ORG]` (which would mask `isError` prefix checks and show misleading idle counts).
	if (host.taskStore.readFault !== undefined || baseView.startsWith("Task ledger ")) {
		return baseView;
	}
	const deptReports = listScopedDepartmentDeliveryReports(host, team, actor, { skipDependencyProbe: true });
	if (section !== "changes" && host.wfChangesTracker) {
		const now = Date.now();
		const lightSnap = withHostVerificationsForTracker(
			host,
			actor,
			now,
			buildHostOverviewJsonSnapshot(host, hooks, actor, "all", {
				team,
				ledger,
				actorScope,
				now,
				includeSettlementDetails: false,
				deptReports,
			}),
		);
		host.wfChangesTracker.set(actor, buildWfChangeSnapshot(lightSnap));
	}
	const actorMember = actor === "boss" ? undefined : team.members[actor];
	const readyOutputsByDept = new Map(deptReports.map((r) => [r.department, r.readyUnits.length] as const));
	const directlyOwnedWfs = visibleWfs.filter((wf) => actorScope.isDirectlyOwnedWorkflow(wf));
	const wfLoad = computeOwnedWorkflowLoad(directlyOwnedWfs);
	const allLiveWorkflows = Object.values(ledger.workflows);
	const activeWfOwners = collectActiveWorkflowOwners(allLiveWorkflows);
	const ownerDept = actorScope.ownerDept;
	const orgPools = actor === "boss" || actorMember?.role === "manager" ? poolsInScope(team, ownerDept) : [];
	const orgWorktrees = orgPools.some((p) => p.temporary === true) ? host.worktreeList() : [];
	const poolSnapshots = new Map<string, GetWfJsonPool>();
	for (const p of orgPools) {
		const liveMembers = p.members.filter(
			(m) => Boolean(team.members[m]) && !host.stoppingMembers.has(m) && !host.pausedTarget(m),
		);
		const memberSet = new Set(p.members);
		const busySet = new Set<string>();
		let queued = 0;
		let openMemberTasks = 0;
		for (const t of host.assignedTasks.values()) {
			if (t.waitingPool === true && t.pool === p.name) {
				queued += 1;
				continue;
			}
			if (memberSet.has(t.target)) {
				openMemberTasks += 1;
				if (t.waitingDependency !== true && (t.state === "active" || t.state === "queued") && t.reportedDone !== true) {
					busySet.add(t.target);
				}
			}
		}
		const active = liveMembers.filter((m) => busySet.has(m)).length;
		const unmergedWorktrees = p.temporary
			? orgWorktrees.filter(
					(wt) =>
						Boolean(wt.owner) &&
						memberSet.has(wt.owner!) &&
						!isScratchWorktree(wt) &&
						!isSnapshotWorktree(wt) &&
						!isDepartmentWorktree(wt),
				).length
			: 0;
		const runningBgTasks = p.temporary
			? p.members.reduce((sum, m) => sum + host.runningBgTasksOf(m).length, 0)
			: 0;
		const tempDept = p.temporary ? findTemporaryDepartmentAncestor(team.departments, p.department) : undefined;
		poolSnapshots.set(
			p.name,
			buildPoolSnapshot({
				name: p.name,
				role: p.role,
				department: p.department,
				temporary: p.temporary === true,
				autoReleasePending: p.autoReleasePending === true,
				allMembers: p.members,
				liveMembers,
				active,
				queued,
				liveWorkflows: allLiveWorkflows,
				openMemberTasks,
				unmergedWorktrees,
				runningBgTasks,
				...(tempDept ? { temporaryDepartment: tempDept } : {}),
				teamPaused: host.isPaused === true,
			}),
		);
	}
	const orgOverview = formatOrgOverviewTree({
		owner: actor,
		team,
		tasks: [...host.assignedTasks.values()],
		pending: host.pending,
		readyOutputsByDept,
		awaitingWorkflows: wfLoad.readyWorkflows,
		blockedWorkflows: wfLoad.blockedWorkflows,
		ownedWorkflows: wfLoad.ownedWorkflows,
		reworkingWorkflows: wfLoad.reworkingWorkflows,
		ownedWorktrees: wfLoad.ownedWorktrees,
		activeWorkflowOwners: activeWfOwners.owners,
		activeWorkflowDepartments: activeWfOwners.departments,
		poolSnapshots,
		teamPaused: host.isPaused === true,
	});
	// Tier-2 overview renders 1-line workflow summaries (full ASCII topology stays in Tier-3 `get_wf({ wfId })`).
	const wfSection =
		visibleWfs.length > 0
			? `[WORKFLOWS (${visibleWfs.length})]\n${visibleWfs
					.map((wf) =>
						renderWorkflowSummaryLine(wf, {
							describe: (node) => (node.assignedMember ? host.codenameOf(node.assignedMember) : undefined),
						}),
					)
					.join("\n")}`
			: "";
	const gateSnap = hooks.acceptanceRunner?.gateQueueSnapshot();
	const gateLine =
		gateSnap && gateSnap.queuedCount > 0
			? `[GATE QUEUE] ${gateSnap.runningCount}/${gateSnap.maxConcurrency} running · ${gateSnap.queuedCount} queued${gateSnap.throttled ? " (host load high)" : ""}`
			: "";
	const runtimeNotice = formatRuntimeDriftNotice(inspectRuntimeVersion()) ?? "";
	const rendered = [runtimeNotice, orgOverview, wfSection, gateLine, baseView].filter(Boolean).join("\n\n");
	return applyTextMaxCharsBudget(baselineResetBanner ? `${baselineResetBanner}${rendered}` : rendered, maxChars);
}
