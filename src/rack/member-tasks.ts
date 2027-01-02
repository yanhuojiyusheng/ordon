/**
 * Member-side `get_task` / `get_wf` ledger reading (called by the rack subprocess and exported standalone so unit tests can verify it directly).
 *
 * Access boundaries:
 * - the member's own open tasks (`own`)
 * - open tasks the member's manager delegated (`delegated`)
 * - the **direct parent task** of a member's open task (strictly one level up, read-only; settled historical parents included as a fallback;
 *   never grandparent tasks, sibling subtasks or tasks of other departments).
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { formatRuntimeDriftNotice, inspectRuntimeVersion } from "../project/runtime-version.ts";
import { PAUSE_STATE_FILE, verificationFileRel } from "../project/state-paths.ts";
import { isSameOrDescendantDepartmentLike } from "../team/dept-tree.ts";
import { deriveTaskTitle, resolveTaskGoal, REWORK_SECTION_MARKER } from "../workflow/brief.ts";
import { readContainedDeliverableBody } from "../workflow/deliverable.ts";
import { formatDepartmentOutputsForReady, serializeDepartmentUnitsForJson } from "../workflow/dept-unit-inspect.ts";
import type { GraphWorkflowHistoryRecord, GraphWorkflowRecord } from "../workflow/graph-model.ts";
import { renderWorkflowSummaryLine } from "../workflow/graph-render.ts";
import { PROFILE_DIRECT_CHAIN_PREFIX, PROFILE_NOT_FOUND_PREFIX } from "../workflow/member-profile.ts";
import { clipText, formatNumberedNotes, readRegularFileSync, redactCommandSecrets } from "../workflow/report.ts";
import {
	formatDependencySummary,
	normalizeDependencyBlockLenient,
	normalizeTaskDependenciesLenient,
} from "../workflow/task-deps.ts";
import { normalizeStoredPlan, planCounts, renderPlanTreeLines } from "../workflow/task-plan.ts";
import { formatVerificationBlock, normalizeVerificationLedgerLenient } from "../workflow/verification.ts";
import {
	buildCapabilitiesSnapshot,
	buildPoolSnapshot,
	collectActiveWorkflowOwners,
	computeOwnedWorkflowLoad,
	findTemporaryDepartmentAncestor,
	formatCapabilitiesText,
	serializeLiveWorkflowForJson,
	relOutputPath as projectRelativePath,
	type GetWfJsonActiveMember,
	type GetWfJsonDecisionChangesSummary,
	type GetWfJsonDepartment,
	type GetWfJsonMember,
	type GetWfJsonPool,
	type GetWfJsonSnapshot,
	type GetWfJsonTask,
	type GetWfJsonVerificationRun,
	type LiveToolRegistrySnapshot,
} from "../workflow/wf-snapshot.ts";
import type { GetWfDetailLevel, GetWfIncludeItem } from "../tools/wf-schema.ts";
import {
	buildWfChangeSnapshot,
	summarizeDecisionChanges,
	type WfChangeSnapshot,
	WfChangesTracker,
} from "../workflow/wf-changes.ts";
import {
	applyJsonMaxCharsBudget,
	applyTextMaxCharsBudget,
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
	renderArchivedWorkflowDetailText,
	renderCompactDecisionsView,
	renderCompactOverviewText,
	renderDecisionSupplementalSections,
	renderDiskManagerOrgOverviewText,
	renderSingleWfNodeText,
	validateWfIdSelection,
} from "../workflow/wf-query-core.ts";
import {
	classifyWorkflowStepRow,
	computeActorReadScope,
	isMemberPausedFromDisk,
	parsePauseStateJson,
	extractReferencedWfIds,
	isDeptInSubtree,
	resolveVisibleWorkflow,
	synthesizeMemberExecution,
	type ActorReadScope,
} from "../workflow/wf-read-model.ts";
import { projectRootFromOrdonRoot } from "./member-cwd.ts";
import {
	actingVacantDeptsOf,
	buildDiskArchivedLookup,
	buildDiskArchivedWorkflowStatusMap,
	countDiskBlockingPoolWorktrees,
	countDiskRunningBgTasks,
	createDiskMemberDirResolver,
	DISK_LEDGER_STATES,
	findDiskDeptWorktreePath,
	findParentInHistory,
	isDelegatedDiskTask,
	loadDiskTaskRecords,
	readDiskArchivedWorkflow,
	readDiskManagerWaitOwnership,
	readDiskMemberLiveStatus,
	readDiskRecentBgTasks,
	readDiskRunningBgTaskIds,
	readDiskTaskLedger,
	readDiskTeamJson,
	readDiskWorkflowHistoryMap,
	readDiskWorkflows,
	readDiskWorkflowsDetailed,
	resolveDiskDepartmentWorktreeIdForWorkflow,
	sampleDiskLiveDigest,
	type DiskLedgerRead,
	type DiskTaskRecord,
	type DiskTeamJson,
	type DiskWorkflowLedgerReadResult,
} from "./member-tasks-disk.ts";
import {
	attachDiskIntegrationPreview,
	buildDiskSettlementPrediction,
	buildDiskSettlementWorkflowInput,
	collectDiskSubDeptDeliveryReports,
	createDiskSettlementQueryContext,
	formatDiskAge,
	formatDiskDecisionsQueue,
	formatDiskMemberProfiles,
	formatDiskReadyQueue,
	formatDiskWorkflowDetail,
	formatDiskWorkflowReadyOrDecisions,
	inspectDiskSubDeptDeliveryReport,
	mergeDiskWorkflowQueue,
} from "./member-tasks-settlement.ts";

export {
	actingVacantDeptsOf,
	countDiskRunningBgTasks,
	DISK_LEDGER_STATES,
	isDelegatedDiskTask,
	loadDiskTaskRecords,
	readDiskManagerWaitOwnership,
	readDiskRunningBgTaskIds,
	readDiskTaskLedger,
	readDiskWorkflows,
	readDiskWorkflowsDetailed,
	type DiskLedgerRead,
	type DiskTaskRecord,
	type DiskWorkflowLedgerReadResult,
};

export const MEMBER_TASK_NOT_FOUND_PREFIX = "No unclosed tasks you can view: ";
/**
 * Prefix for the receipt when the member-side ledger exists but cannot be read (zero bytes / bad JSON).
 *
 * The tool entry (`src/tools/member/get-task.ts`) marks `isError` based on it: a corrupt read must not be reported as "no tasks",
 * or members would mistake a broken ledger for upstream never having assigned them work.
 */
export const MEMBER_TASK_LEDGER_UNREADABLE_PREFIX = "Task ledger corrupted";
export const MEMBER_WORKFLOW_LEDGER_UNREADABLE_PREFIX = "Workflow ledger corrupted";


function serializeDiskTaskForJson(rec: DiskTaskRecord, projectRoot?: string): GetWfJsonTask {
	const taskId = typeof rec.taskId === "string" ? rec.taskId.trim() : "";
	const deliverablePath = projectRelativePath(rec.deliverablePath, projectRoot);
	const rawTitle =
		typeof rec.title === "string" && rec.title.trim()
			? rec.title.trim()
			: typeof rec.text === "string"
				? deriveTaskTitle(undefined, rec.text)
				: undefined;
	const title = rawTitle ? clipText(redactCommandSecrets(rawTitle), 80, "…") : undefined;
	const blocker =
		typeof rec.lastBlockerText === "string" && rec.lastBlockerText.trim()
			? clipText(redactCommandSecrets(rec.lastBlockerText.trim()), 160, "…")
			: undefined;
	const wfId = typeof rec.workflowId === "string" && rec.workflowId.trim() ? rec.workflowId.trim() : undefined;
	const wfNodeId = typeof rec.workflowNodeId === "string" && rec.workflowNodeId.trim() ? rec.workflowNodeId.trim() : undefined;
	const pool = typeof rec.pool === "string" && rec.pool.trim() ? rec.pool.trim() : undefined;
	return {
		taskId,
		...(wfId ? { workflowId: wfId } : {}),
		...(wfNodeId ? { workflowNodeId: wfNodeId } : {}),
		target: typeof rec.target === "string" ? rec.target : "",
		assigner: typeof rec.assigner === "string" ? rec.assigner : "",
		state: typeof rec.state === "string" ? rec.state : "active",
		...(title ? { title } : {}),
		...(pool ? { pool } : {}),
		...(rec.waitingPool === true ? { waitingPool: true } : {}),
		...(rec.waitingDependency === true ? { waitingDependency: true } : {}),
		...(rec.readOnly === true ? { readOnly: true } : {}),
		...(rec.reportedDone === true ? { reportedDone: true } : {}),
		...(typeof rec.deliverableVersion === "number" ? { deliverableVersion: rec.deliverableVersion } : {}),
		...(deliverablePath ? { deliverablePath } : {}),
		...(typeof rec.reworkCount === "number" && rec.reworkCount > 0 ? { reworkCount: rec.reworkCount } : {}),
		createdAt: typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt) ? rec.createdAt : 0,
		...(blocker ? { lastBlockerText: blocker } : {}),
	};
}

const diskWfChangesTracker = new WfChangesTracker();
let diskWfChangesEpochSeq = 0;
let diskWfChangesGlobalEpoch = 0;
const diskWfChangesMemberEpoch = new Map<string, number>();
const diskWfChangesKeyEpoch = new Map<string, number>();

function diskWfChangesKey(ordonRoot: string, memberName: string): string {
	return `${ordonRoot}\0${memberName}`;
}

function writeDiskWfChangesBaseline(key: string, snapshot: WfChangeSnapshot): void {
	diskWfChangesTracker.set(key, snapshot);
	diskWfChangesKeyEpoch.set(key, ++diskWfChangesEpochSeq);
}

/** Monotonic epoch for `(ordonRoot, memberName)` bumped on every baseline set or reset (prevents stale async worker write-back). */
export function getDiskMemberWfChangesEpoch(ordonRoot: string, memberName: string): number {
	const key = diskWfChangesKey(ordonRoot, memberName);
	return Math.max(
		diskWfChangesGlobalEpoch,
		diskWfChangesMemberEpoch.get(memberName) ?? 0,
		diskWfChangesKeyEpoch.get(key) ?? 0,
	);
}

/** Read the cached `get_wf({ section: "changes" })` baseline for a member in the current thread. */
export function getDiskMemberWfChangesBaseline(ordonRoot: string, memberName: string): WfChangeSnapshot | undefined {
	return diskWfChangesTracker.get(diskWfChangesKey(ordonRoot, memberName));
}

/** Synchronize a `get_wf({ section: "changes" })` baseline computed off-thread back into the main thread tracker. */
export function setDiskMemberWfChangesBaseline(
	ordonRoot: string,
	memberName: string,
	snapshot: WfChangeSnapshot | undefined,
): void {
	const key = diskWfChangesKey(ordonRoot, memberName);
	if (snapshot) writeDiskWfChangesBaseline(key, snapshot);
	else {
		diskWfChangesTracker.reset(key);
		diskWfChangesKeyEpoch.set(key, ++diskWfChangesEpochSeq);
	}
}

/** Reset cached `get_wf({ section: "changes" })` baseline(s) in the Rack process (compaction, session switch, or tests). */
export function resetDiskMemberWfChangesBaseline(ordonRoot?: string, memberName?: string): void {
	if (ordonRoot !== undefined && memberName !== undefined) {
		const key = diskWfChangesKey(ordonRoot, memberName);
		diskWfChangesTracker.reset(key);
		diskWfChangesKeyEpoch.set(key, ++diskWfChangesEpochSeq);
		return;
	}
	if (memberName !== undefined) {
		const suffix = `\0${memberName}`;
		for (const key of diskWfChangesTracker.keys()) {
			if (key.endsWith(suffix)) diskWfChangesTracker.reset(key);
		}
		diskWfChangesMemberEpoch.set(memberName, ++diskWfChangesEpochSeq);
		return;
	}
	diskWfChangesTracker.reset();
	diskWfChangesGlobalEpoch = ++diskWfChangesEpochSeq;
}


function buildDiskOverviewJsonSnapshot(input: {
	ordonRoot: string;
	diskTeam: DiskTeamJson;
	actorScope: ActorReadScope;
	memberName: string;
	role: string;
	section: string;
	allTasks: readonly DiskTaskRecord[];
	own: readonly DiskTaskRecord[];
	delegated: readonly DiskTaskRecord[];
	allWorkflows: readonly GraphWorkflowRecord[];
	ownedWorkflows: readonly GraphWorkflowRecord[];
	visibleWorkflows: readonly GraphWorkflowRecord[];
	now: number;
	includeSettlementDetails: boolean;
	includeDiff?: boolean;
	includeIntegration?: boolean;
	includeOutput?: boolean;
	includeDeliverableBodies?: boolean;
	detail?: GetWfDetailLevel;
	includeCapacity?: boolean;
	precomputedDepartments?: GetWfJsonDepartment[];
}): GetWfJsonSnapshot {
	const {
		ordonRoot,
		diskTeam,
		actorScope,
		memberName,
		role,
		section,
		allTasks,
		own,
		delegated,
		allWorkflows,
		ownedWorkflows,
		visibleWorkflows,
		now,
		includeSettlementDetails,
		includeDiff,
		includeIntegration,
		includeOutput,
		includeDeliverableBodies,
	} = input;
	const detail: GetWfDetailLevel = input.detail ?? "standard";
	const projectRoot = projectRootFromOrdonRoot(ordonRoot);
	const membersRoot = join(ordonRoot, "members");
	const rawMembers = diskTeam.members ?? {};
	const selfMeta = rawMembers[memberName];
	const myDept = actorScope.ownerDept;
	const isManager = actorScope.isManager;
	const scope = { actor: memberName, role, department: myDept };

	// Build Allocation map & pause lookup across disk tasks (matching Host `graph-query.ts`).
	const allocatedTaskByMember = new Map<string, string>();
	const openTaskIds = new Set<string>();
	for (const rec of allTasks) {
		const target = typeof rec.target === "string" ? rec.target.trim() : "";
		const tid = typeof rec.taskId === "string" ? rec.taskId.trim() : "";
		const st = rec.state ?? "active";
		if (tid && rec.reportedDone !== true && st !== "pending_review") openTaskIds.add(tid);
		if (
			target &&
			target !== "boss" &&
			tid &&
			rec.waitingDependency !== true &&
			rec.waitingPool !== true &&
			rec.reportedDone !== true &&
			(st === "active" || st === "queued")
		) {
			if (!allocatedTaskByMember.has(target) || st === "active") {
				allocatedTaskByMember.set(target, tid);
			}
		}
	}
	const pauseState = parsePauseStateJson(readRegularFileSync(join(ordonRoot, PAUSE_STATE_FILE)), rawMembers);
	const memberDirOf = createDiskMemberDirResolver(ordonRoot, diskTeam);
	const liveStatusCache = new Map<string, ReturnType<typeof readDiskMemberLiveStatus>>();
	const liveStatusOfMember = (name: string): ReturnType<typeof readDiskMemberLiveStatus> => {
		if (!liveStatusCache.has(name)) {
			liveStatusCache.set(name, readDiskMemberLiveStatus(ordonRoot, memberDirOf(name)));
		}
		return liveStatusCache.get(name);
	};
	const isMemberPaused = (name: string): boolean => {
		const meta = rawMembers[name];
		if (!meta) return false;
		return isMemberPausedFromDisk(pauseState, name, meta.generation, liveStatusOfMember(name)?.state, openTaskIds);
	};

	const wfById = new Map(allWorkflows.map((wf) => [wf.id, wf] as const));
	const filteredWfs =
		section === "ready" || section === "decisions"
			? ownedWorkflows.filter((wf) => wf.status === "awaiting_settlement" || wf.status === "blocked")
			: visibleWorkflows;
	const diskSettlementCtx = createDiskSettlementQueryContext();
	const workflows = filteredWfs.map((wf) => {
		const deptWtId =
			wf.status === "awaiting_settlement" || includeDiff
				? resolveDiskDepartmentWorktreeIdForWorkflow(ordonRoot, diskTeam, wf)
				: undefined;
		const settlementInput =
			(includeSettlementDetails && wf.status === "awaiting_settlement") || includeDiff
				? buildDiskSettlementWorkflowInput(ordonRoot, wf, diskTeam, allTasks, diskSettlementCtx)
				: undefined;
		return serializeLiveWorkflowForJson(wf, {
			now,
			...(projectRoot ? { projectRoot } : {}),
			membersRoot,
			...(includeOutput ? { includeOutput: true } : {}),
			...(includeDeliverableBodies ? { includeDeliverableBodies: true } : {}),
			...(settlementInput
				? { settlementInput }
				: wf.status === "awaiting_settlement"
					? {
							settlementPrediction: buildDiskSettlementPrediction(
								ordonRoot,
								diskTeam,
								wf,
								diskSettlementCtx,
								projectRoot,
								deptWtId,
							),
						}
					: {}),
			...(deptWtId ? { departmentWorktreeId: deptWtId } : {}),
			detail,
		});
	});
	const integrationPreview = includeIntegration
		? attachDiskIntegrationPreview(
				ordonRoot,
				projectRoot,
				myDept,
				filteredWfs.map((wf) => ({ kind: "live", workflow: wf })),
				workflows,
				{ omitIndividual: detail !== "full" },
			)
		: undefined;

	const directChildDepts = isManager && myDept ? actorScope.directChildDepts : [];
	const isSubtreeOf = (deptName: string, root: string): boolean => isSameOrDescendantDepartmentLike(diskTeam, deptName, root);

	const pools: GetWfJsonPool[] =
		isManager && myDept
			? (diskTeam.pools ?? [])
					.filter((p) => (p.department ?? "").trim() === myDept && typeof p.name === "string" && p.name.trim())
					.map((p) => {
						const pName = p.name!.trim();
						const allPoolMembers = (p.members ?? []).filter((m) => Boolean(rawMembers[m]));
						const pMembers = allPoolMembers.filter((m) => !isMemberPaused(m));
						const active = pMembers.filter((m) => allocatedTaskByMember.has(m)).length;
						const queued = allTasks.filter((t) => t.waitingPool === true && t.pool === pName).length;
						const memberSet = new Set(allPoolMembers);
						const openMemberTasks = allTasks.filter(
							(t) => t.waitingPool !== true && typeof t.target === "string" && memberSet.has(t.target),
						).length;
						const unmergedWorktrees = p.temporary ? countDiskBlockingPoolWorktrees(ordonRoot, memberSet) : 0;
						const runningBgTasks = p.temporary ? countDiskRunningBgTasks(ordonRoot, memberSet) : 0;
						const tempDept = p.temporary
							? findTemporaryDepartmentAncestor(diskTeam.departments, myDept)
							: undefined;
						return buildPoolSnapshot({
							name: pName,
							role: p.role ?? "worker",
							department: myDept,
							temporary: p.temporary === true,
							autoReleasePending: p.autoReleasePending === true,
							allMembers: allPoolMembers,
							liveMembers: pMembers,
							active,
							queued,
							liveWorkflows: allWorkflows,
							openMemberTasks,
							unmergedWorktrees,
							runningBgTasks,
							...(tempDept ? { temporaryDepartment: tempDept } : {}),
							teamPaused: pauseState.teamPaused === true,
						});
					})
			: [];

	const wfHistory =
		!input.precomputedDepartments && directChildDepts.length > 0
			? readDiskWorkflowHistoryMap(ordonRoot)
			: new Map<string, GraphWorkflowHistoryRecord>();
	const wfLoad = computeOwnedWorkflowLoad(ownedWorkflows);
	const activeWfOwners = collectActiveWorkflowOwners(allWorkflows);
	const departments: GetWfJsonDepartment[] =
		input.precomputedDepartments ??
		directChildDepts
			.filter((d) => typeof d.name === "string" && d.name.trim())
		.map((d) => {
			const dName = d.name!.trim();
			const staff = Object.entries(rawMembers).filter(([mName, m]) => {
				if (m.role === "manager" || isMemberPaused(mName)) return false;
				return isSubtreeOf((m.department ?? "").trim(), dName);
			});
			const activeStaff = staff.filter(([mName]) => allocatedTaskByMember.has(mName)).length;
			const subPools = new Set(
				(diskTeam.pools ?? [])
					.filter((p) => typeof p.name === "string" && isSubtreeOf((p.department ?? "").trim(), dName))
					.map((p) => p.name!.trim()),
			);
			const queuedPoolTasks = allTasks.filter(
				(t) => t.waitingPool === true && typeof t.pool === "string" && subPools.has(t.pool),
			).length;
			const mgrName = d.manager?.trim() || undefined;
			const mgrMeta = mgrName ? rawMembers[mgrName] : undefined;
			const mgrPaused = Boolean(mgrName && isMemberPaused(mgrName));
			const mgrActive =
				mgrName && mgrMeta && !mgrPaused
					? allocatedTaskByMember.has(mgrName) || activeWfOwners.owners.has(mgrName) || activeWfOwners.departments.has(dName)
					: undefined;
			const rep = inspectDiskSubDeptDeliveryReport(ordonRoot, myDept, dName, wfHistory, {
				skipDependencyProbe:
					detail === "compact" || (!includeSettlementDetails && section !== "ready" && section !== "decisions"),
			});
			const readyUnits = rep?.ok ? rep.readyUnits : [];
			const serializedUnits = rep?.ok && detail !== "compact" ? serializeDepartmentUnitsForJson(rep) : [];
			return {
				name: dName,
				parent: myDept,
				...(mgrName ? { manager: mgrName } : {}),
				...(mgrMeta?.codename ? { managerCodename: mgrMeta.codename } : {}),
				...(mgrPaused ? { managerPaused: true } : {}),
				...(mgrActive !== undefined ? { managerActive: mgrActive } : {}),
				temporary: d.temporary === true,
				totalStaff: staff.length,
				activeStaff,
				availableStaff: Math.max(0, staff.length - activeStaff),
				queuedPoolTasks,
				readyOutputs: readyUnits.length,
				readyUnitIds: readyUnits.map((u) => u.unitId),
				...(rep?.ok && rep.dirtyWorkingTree ? { dirtyWorkingTree: true } : {}),
				...(rep?.ok && rep.unknownUnits?.length ? { unknownUnitIds: [...rep.unknownUnits] } : {}),
				...(serializedUnits.length > 0 ? { units: serializedUnits } : {}),
				...(rep?.ok && rep.dependencies.length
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

	const visibleMemberEntries = isManager && myDept
		? Object.entries(rawMembers).filter(([mName, m]) => {
				if (mName === memberName) return false;
				const md = (m.department ?? "").trim();
				if (md === myDept) return true;
				const child = directChildDepts.find((d) => d.name === md);
				if (!child) return false;
				return m.role === "manager" || !child.manager?.trim();
			})
		: selfMeta
			? [[memberName, selfMeta] as const]
			: [];

	// Manager capacity counts own-department workers directly; staff of direct child departments (shown in the roster
	// when their manager seat is vacant) are already counted once through `departments[].totalStaff`.
	const ownDeptOnly = isManager && Boolean(myDept);
	const directStaff = visibleMemberEntries.filter(
		([mName, m]) =>
			m.role !== "manager" &&
			!isMemberPaused(mName) &&
			(!ownDeptOnly || (m.department ?? "").trim() === myDept),
	);
	const directBusy = directStaff.filter(([mName]) => allocatedTaskByMember.has(mName)).length;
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
		bgRunning: readDiskRunningBgTaskIds(ordonRoot, memberName, selfMeta?.generation).size,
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
		: [...visibleMemberEntries]
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([mName, m]) => {
					const live = liveStatusOfMember(mName);
					const status = synthesizeMemberExecution({
						allocatedTaskId: allocatedTaskByMember.get(mName),
						trackerState: live?.state,
						trackerTaskId: live?.taskId,
						activityPhase: live?.activityPhase,
						lastEventAt: live?.lastEventAt,
						now,
						paused: isMemberPaused(mName),
					});
					return {
						name: mName,
						codename: m.codename?.trim() || mName,
						role: m.role ?? "worker",
						department: m.department ?? "",
						...(m.pool ? { pool: m.pool } : {}),
						temporary: m.temporary === true,
						...status,
					};
				});

	const scopedTasks = isManager ? [...own, ...delegated] : [...own];
	const seenTaskIds = new Set<string>();
	const tasks: GetWfJsonTask[] = [];
	for (const rec of scopedTasks) {
		const tid = typeof rec.taskId === "string" ? rec.taskId.trim() : "";
		if (!tid || seenTaskIds.has(tid)) continue;
		seenTaskIds.add(tid);
		const wfId = typeof rec.workflowId === "string" ? rec.workflowId.trim() : "";
		const st = rec.state ?? "active";
		if (wfId) {
			const cls = classifyWorkflowStepRow(rec, wfById.get(wfId));
			if (cls.suppressedFromQueues || cls.autoClosing) continue;
		}
		if ((section === "ready" || section === "decisions") && st !== "pending_review" && !rec.lastBlockerText) {
			continue;
		}
		tasks.push(serializeDiskTaskForJson(rec, projectRoot));
	}

	const verifications =
		section === "decisions"
			? readDiskRecentBgTasks(ordonRoot, memberName, selfMeta?.generation, 5, now)
			: [];
	const activeMembers: GetWfJsonActiveMember[] = [];
	if (section === "decisions") {
		const taskById = new Map<string, DiskTaskRecord>();
		for (const r of allTasks) {
			if (typeof r.taskId === "string" && r.taskId) taskById.set(r.taskId, r);
		}
		for (const [mName, m] of visibleMemberEntries) {
			if (isMemberPaused(mName)) continue;
			const tid = allocatedTaskByMember.get(mName);
			if (!tid) continue;
			const rec = taskById.get(tid);
			const wfId = typeof rec?.workflowId === "string" && rec.workflowId.trim() ? rec.workflowId.trim() : undefined;
			const startedAt =
				(typeof rec?.roundStartedAt === "number" && Number.isFinite(rec.roundStartedAt) && rec.roundStartedAt > 0
					? rec.roundStartedAt
					: undefined) ??
				(typeof rec?.startedAt === "number" && Number.isFinite(rec.startedAt) && rec.startedAt > 0
					? rec.startedAt
					: undefined) ??
				(typeof rec?.createdAt === "number" && Number.isFinite(rec.createdAt) && rec.createdAt > 0
					? rec.createdAt
					: undefined);
			const elapsedMs = startedAt !== undefined ? Math.max(0, now - startedAt) : undefined;
			activeMembers.push({
				name: mName,
				codename: m.codename?.trim() || mName,
				role: m.role ?? "worker",
				...(m.department ? { department: m.department } : {}),
				...(wfId ? { workflowId: wfId } : {}),
				taskId: tid,
				...(elapsedMs !== undefined ? { elapsedMs } : {}),
			});
		}
		activeMembers.sort((a, b) => (b.elapsedMs ?? -1) - (a.elapsedMs ?? -1) || a.name.localeCompare(b.name));
	}

	let orchestration: GetWfJsonSnapshot["orchestration"];
	if (section === "decisions" && isManager) {
		let windowSince: number | undefined;
		for (const rec of own) {
			if (rec.state !== "active" && rec.state !== "queued") continue;
			if (typeof rec.createdAt !== "number" || !Number.isFinite(rec.createdAt) || rec.createdAt <= 0) continue;
			if (windowSince === undefined || rec.createdAt < windowSince) windowSince = rec.createdAt;
		}
		const directlyOwnedLiveWfs = allWorkflows.filter((wf) => actorScope.isDirectlyOwnedWorkflow(wf));
		const ownedArchivedWfs = [...readDiskWorkflowHistoryMap(ordonRoot).values()].filter((h) =>
			actorScope.isDirectlyOwnedWorkflow(h),
		);
		const actionableTaskCount = tasks.filter(
			(t) => t.target !== "boss" && (t.state === "pending_review" || Boolean(t.lastBlockerText)),
		).length;
		orchestration = computeOrchestrationStats({
			directMembers: visibleMemberEntries.length,
			ownedLiveWorkflows: directlyOwnedLiveWfs,
			ownedArchivedWorkflows: ownedArchivedWfs,
			actionableTaskCount,
			...(windowSince !== undefined ? { windowSince } : {}),
		});
	}

	const runtimeVersion = inspectRuntimeVersion();
	return {
		schemaVersion: 1,
		scope,
		section,
		generatedAt: now,
		...(runtimeVersion.drifted ? { runtime: runtimeVersion } : {}),
		workflows,
		...(omitRoster ? { capacity } : { pools, members, ...(input.includeCapacity ? { capacity } : {}) }),
		departments: filteredDepartments,
		tasks,
		...(verifications.length > 0 ? { verifications } : {}),
		...(activeMembers.length > 0 ? { activeMembers } : {}),
		...(orchestration ? { orchestration } : {}),
		...(integrationPreview ? { integration: integrationPreview.json } : {}),
	};
}

function withDiskVerificationsForTracker(
	ordonRoot: string,
	memberName: string,
	generation: number | undefined,
	now: number,
	snap: GetWfJsonSnapshot,
	precomputed?: readonly GetWfJsonVerificationRun[],
): GetWfJsonSnapshot {
	const verifications = precomputed ?? readDiskRecentBgTasks(ordonRoot, memberName, generation, 5, now);
	return verifications.length > 0 ? { ...snap, verifications: [...verifications] } : snap;
}

function computeDiskDecisionChanges(input: {
	ordonRoot: string;
	diskTeam: DiskTeamJson;
	actorScope: ActorReadScope;
	memberName: string;
	role: string;
	allTasks: readonly DiskTaskRecord[];
	own: readonly DiskTaskRecord[];
	delegated: readonly DiskTaskRecord[];
	allWorkflows: readonly GraphWorkflowRecord[];
	ownedWorkflows: readonly GraphWorkflowRecord[];
	visibleWorkflows: readonly GraphWorkflowRecord[];
	now: number;
	verifications: readonly GetWfJsonVerificationRun[];
}): GetWfJsonDecisionChangesSummary | undefined {
	const key = diskWfChangesKey(input.ordonRoot, input.memberName);
	const selfGen = input.diskTeam.members?.[input.memberName]?.generation;
	const lightSnap = buildDiskOverviewJsonSnapshot({
		ordonRoot: input.ordonRoot,
		diskTeam: input.diskTeam,
		actorScope: input.actorScope,
		memberName: input.memberName,
		role: input.role,
		section: "all",
		allTasks: input.allTasks,
		own: input.own,
		delegated: input.delegated,
		allWorkflows: input.allWorkflows,
		ownedWorkflows: input.ownedWorkflows,
		visibleWorkflows: input.visibleWorkflows,
		now: input.now,
		includeSettlementDetails: false,
	});
	const curr = buildWfChangeSnapshot(
		withDiskVerificationsForTracker(input.ordonRoot, input.memberName, selfGen, input.now, lightSnap, input.verifications),
	);
	const prev = diskWfChangesTracker.get(key);
	writeDiskWfChangesBaseline(key, curr);
	if (!prev) return undefined;
	const removedWfIds = Object.keys(prev.workflows).filter((id) => !Object.hasOwn(curr.workflows, id));
	return summarizeDecisionChanges(prev, curr, buildDiskArchivedWorkflowStatusMap(input.ordonRoot, removedWfIds));
}

function formatDiskWfJsonSnapshot(input: {
	ordonRoot: string;
	diskTeam: DiskTeamJson;
	actorScope: ActorReadScope;
	memberName: string;
	role: string;
	taskId?: string;
	wfIds?: readonly string[];
	section: string;
	allTasks: readonly DiskTaskRecord[];
	own: readonly DiskTaskRecord[];
	delegated: readonly DiskTaskRecord[];
	allWorkflows: readonly GraphWorkflowRecord[];
	ownedWorkflows: readonly GraphWorkflowRecord[];
	visibleWorkflows: readonly GraphWorkflowRecord[];
	includeDeliverables?: boolean;
	includeDiff?: boolean;
	includeIntegration?: boolean;
	detail?: GetWfDetailLevel;
	maxChars?: number;
	liveRegistry?: LiveToolRegistrySnapshot;
	codemodeEnabled?: boolean;
}): string {
	const {
		ordonRoot,
		diskTeam,
		actorScope,
		memberName,
		role,
		taskId,
		wfIds,
		section,
		allTasks,
		own,
		delegated,
		allWorkflows,
		ownedWorkflows,
		visibleWorkflows,
		includeDeliverables,
		includeDiff,
		includeIntegration,
		maxChars,
		liveRegistry,
		codemodeEnabled,
	} = input;
	const detail: GetWfDetailLevel = input.detail ?? "standard";
	const now = Date.now();
	const projectRoot = projectRootFromOrdonRoot(ordonRoot);
	const membersRoot = join(ordonRoot, "members");
	const myDept = actorScope.ownerDept;
	const scope = { actor: memberName, role, department: myDept };

	// Ordered batch lookup (`wfIds` passed)
	if (wfIds && wfIds.length > 0) {
		const liveById = new Map(allWorkflows.map((wf) => [wf.id, wf] as const));
		const diskBatchCtx = createDiskSettlementQueryContext();
		return executeBatchWfJsonQuery({
			wfIds,
			scope,
			actorScope,
			now,
			...(projectRoot ? { projectRoot } : {}),
			membersRoot,
			includeDeliverables: Boolean(includeDeliverables),
			includeDiff: Boolean(includeDiff),
			includeIntegration: Boolean(includeIntegration),
			detail,
			...(maxChars !== undefined ? { maxChars } : {}),
			notFoundPrefix: "Workflow not found:",
			findLive: (targetId) => liveById.get(targetId),
			findArchived: buildDiskArchivedLookup(ordonRoot),
			buildSettlementInput: (wf) => buildDiskSettlementWorkflowInput(ordonRoot, wf, diskTeam, allTasks, diskBatchCtx),
			attachIntegrationPreview: (candidates, serialized, options) =>
				attachDiskIntegrationPreview(ordonRoot, projectRoot, myDept, candidates, serialized, options),
		});
	}

	// Single-ID lookup (including `"wf-xxxx/<nodeId>"` node lookup)
	if (taskId) {
		const liveById = new Map(allWorkflows.map((wf) => [wf.id, wf] as const));
		const parsedTarget = parseWfNodeTarget(taskId);
		if (parsedTarget?.nodeId) {
			return executeSingleWfNodeJsonQuery({
				wfId: parsedTarget.wfId,
				nodeId: parsedTarget.nodeId,
				scope,
				actorScope,
				now,
				...(projectRoot ? { projectRoot } : {}),
				membersRoot,
				includeDeliverables: Boolean(includeDeliverables),
				detail,
				...(maxChars !== undefined ? { maxChars } : {}),
				notFoundPrefix: "Workflow not found:",
				findLive: (targetId) => liveById.get(targetId),
				findArchived: (targetId) => readDiskArchivedWorkflow(ordonRoot, targetId),
				buildSettlementInput: (wf) => buildDiskSettlementWorkflowInput(ordonRoot, wf, diskTeam, allTasks),
			});
		}
		const single = executeSingleWfJsonQuery({
			wfId: taskId,
			scope,
			actorScope,
			now,
			...(projectRoot ? { projectRoot } : {}),
			membersRoot,
			includeDeliverables: Boolean(includeDeliverables),
			includeDiff: Boolean(includeDiff),
			includeIntegration: Boolean(includeIntegration),
			detail,
			...(maxChars !== undefined ? { maxChars } : {}),
			notFoundPrefix: "Workflow not found:",
			findLive: (targetId) => liveById.get(targetId),
			findArchived: (targetId) => readDiskArchivedWorkflow(ordonRoot, targetId),
			buildSettlementInput: (wf) => buildDiskSettlementWorkflowInput(ordonRoot, wf, diskTeam, allTasks),
			attachIntegrationPreview: (candidates, serialized, options) =>
				attachDiskIntegrationPreview(ordonRoot, projectRoot, myDept, candidates, serialized, options),
		});
		if (single.handled) return single.text;
		const found = own.find((r) => r.taskId === taskId) ?? delegated.find((r) => r.taskId === taskId);
		if (found) {
			return formatSingleTaskJsonEnvelope({
				scope,
				now,
				task: serializeDiskTaskForJson(found, projectRoot),
				...(maxChars !== undefined ? { maxChars } : {}),
			});
		}
		return `${MEMBER_TASK_NOT_FOUND_PREFIX}${taskId}`;
	}

	if (section === "capabilities") {
		const rawMembers = diskTeam.members ?? {};
		const dept = (rawMembers[memberName]?.department ?? "").trim();
		const pauseState = parsePauseStateJson(readRegularFileSync(join(ordonRoot, PAUSE_STATE_FILE)), rawMembers);
		const paused = pauseState.teamPaused;
		const readOnlyTask = own.some((r) => r.state === "active" && r.readOnly === true && r.waitingDependency !== true);
		const deliveredFrozen = own.find((r) => r.state === "pending_review" || (r.reportedDone === true && r.state !== "active" && r.state !== "queued"));
		// Department main-branch ids are hashed (`dept-u-<hash>`) for non-ASCII/uppercase names, so resolve the department's live worktree through the shared disk index query instead of assuming `dept-<name>`.
		const deptWtPath = role === "manager" && dept ? findDiskDeptWorktreePath(ordonRoot, dept) : undefined;
		const departmentWorktreeRequired = role === "manager" && Boolean(projectRoot && existsSync(join(projectRoot, ".git"))) && !deptWtPath;
		const capabilities = buildCapabilitiesSnapshot({
			role: role ?? "worker",
			department: dept,
			codemode: codemodeEnabled ?? true,
			paused,
			departmentWorktreeRequired,
			readOnlyTask,
			...(deliveredFrozen ? { deliveredFrozenTaskId: deliveredFrozen.taskId } : {}),
			...(liveRegistry ? { liveRegistry } : {}),
		});
		return formatCapabilitiesJsonEnvelope({
			scope,
			now,
			capabilities,
			...(maxChars !== undefined ? { maxChars } : {}),
		});
	}

	if (section === "templates") {
		const visibleArchived = [...readDiskWorkflowHistoryMap(ordonRoot).values()].filter((h) =>
			actorScope.canViewArchivedWorkflow(h),
		);
		const templates = buildWorkflowTemplatesList({
			liveWorkflows: visibleWorkflows,
			archivedWorkflows: visibleArchived,
			team: diskTeam,
			actor: memberName,
			actorRole: role ?? "worker",
			actorDepartment: myDept,
			detail,
		});
		return formatTemplatesJsonEnvelope({
			scope,
			now,
			templates,
			...(maxChars !== undefined ? { maxChars } : {}),
		});
	}

	const key = diskWfChangesKey(ordonRoot, memberName);
	const selfGen = diskTeam.members?.[memberName]?.generation;
	if (section === "changes") {
		return executeWfChangesJsonQuery({
			scope,
			now,
			...(maxChars !== undefined ? { maxChars } : {}),
			getPrev: () => diskWfChangesTracker.get(key),
			setCurr: (curr) => {
				writeDiskWfChangesBaseline(key, curr);
			},
			buildLightOverview: () =>
				withDiskVerificationsForTracker(
					ordonRoot,
					memberName,
					selfGen,
					now,
					buildDiskOverviewJsonSnapshot({
						ordonRoot,
						diskTeam,
						actorScope,
						memberName,
						role,
						section: "all",
						allTasks,
						own,
						delegated,
						allWorkflows,
						ownedWorkflows,
						visibleWorkflows,
						now,
						includeSettlementDetails: false,
					}),
				),
			buildFullOverview: () =>
				buildDiskOverviewJsonSnapshot({
					ordonRoot,
					diskTeam,
					actorScope,
					memberName,
					role,
					section: "all",
					allTasks,
					own,
					delegated,
					allWorkflows,
					ownedWorkflows,
					visibleWorkflows,
					now,
					includeSettlementDetails: true,
					detail,
				}),
			lookupArchivedStatuses: (removedWfIds) => buildDiskArchivedWorkflowStatusMap(ordonRoot, removedWfIds),
		});
	}

	const snapshot = buildDiskOverviewJsonSnapshot({
		ordonRoot,
		diskTeam,
		actorScope,
		memberName,
		role,
		section,
		allTasks,
		own,
		delegated,
		allWorkflows,
		ownedWorkflows,
		visibleWorkflows,
		now,
		includeSettlementDetails: true,
		includeDiff: Boolean(includeDiff),
		includeIntegration: Boolean(includeIntegration),
		includeOutput: Boolean(includeDeliverables) || section === "ready" || section === "decisions",
		includeDeliverableBodies: Boolean(includeDeliverables),
		detail,
	});
	if (section === "decisions") {
		const changesSummary = computeDiskDecisionChanges({
			ordonRoot,
			diskTeam,
			actorScope,
			memberName,
			role,
			allTasks,
			own,
			delegated,
			allWorkflows,
			ownedWorkflows,
			visibleWorkflows,
			now,
			verifications: snapshot.verifications ?? [],
		});
		if (changesSummary) snapshot.changesSummary = changesSummary;
	} else if (section === "all") {
		const baselineSnap =
			detail === "compact"
				? buildDiskOverviewJsonSnapshot({
						ordonRoot,
						diskTeam,
						actorScope,
						memberName,
						role,
						section: "all",
						allTasks,
						own,
						delegated,
						allWorkflows,
						ownedWorkflows,
						visibleWorkflows,
						now,
						includeSettlementDetails: false,
					})
				: snapshot;
		writeDiskWfChangesBaseline(
			key,
			buildWfChangeSnapshot(withDiskVerificationsForTracker(ordonRoot, memberName, selfGen, now, baselineSnap)),
		);
	}
	return applyJsonMaxCharsBudget(snapshot, maxChars);
}


function formatDiskWfDefinitionSnapshot(input: {
	ordonRoot: string;
	actorScope: ActorReadScope;
	taskId?: string;
	allWorkflows: readonly GraphWorkflowRecord[];
}): string {
	const { ordonRoot, actorScope, taskId, allWorkflows } = input;
	const liveById = new Map(allWorkflows.map((wf) => [wf.id, wf] as const));
	return executeWfDefinitionQuery({
		wfId: taskId,
		actorScope,
		notFoundPrefix: "Workflow not found:",
		findLive: (targetId) => liveById.get(targetId),
		findArchived: (targetId) => readDiskArchivedWorkflow(ordonRoot, targetId),
	});
}

export function readMemberTasksFromDisk(
	ordonRoot: string,
	memberName: string,
	role: string,
	taskId?: string,
	generation?: number,
	section?: "all" | "changes" | "ready" | "decisions" | "profiles" | "capabilities" | "templates",
	filter?: { member?: string; module?: string },
	resolveContextWindow?: (provider: string, modelId: string) => number | undefined,
	format?: "text" | "json" | "definition",
	include?: readonly GetWfIncludeItem[],
	wfIdsRaw?: readonly string[],
	liveRegistry?: LiveToolRegistrySnapshot,
	codemodeEnabled?: boolean,
	detailRaw?: GetWfDetailLevel,
	maxCharsRaw?: number,
): string {
	const wfIds = normalizeRequestedWfIds(wfIdsRaw);
	const invalidSelection = validateWfIdSelection(taskId?.trim() || undefined, wfIds);
	if (invalidSelection) return invalidSelection;
	const detail = normalizeGetWfDetail(detailRaw);
	const maxChars = normalizeGetWfMaxChars(maxCharsRaw);
	if (format === "definition") {
		const wfRead = readDiskWorkflowsDetailed(ordonRoot);
		if (!wfRead.ok) {
			return `${MEMBER_WORKFLOW_LEDGER_UNREADABLE_PREFIX} (${wfRead.reason}): ${wfRead.path}. The original file was left untouched; fix it and retry.`;
		}
		const diskTeam = readDiskTeamJson(ordonRoot);
		const actorScope = computeActorReadScope(diskTeam, memberName, role);
		const allWorkflows = Object.values(wfRead.workflows);
		return formatDiskWfDefinitionSnapshot({
			ordonRoot,
			actorScope,
			taskId,
			allWorkflows,
		});
	}
	if (!taskId?.trim() && !wfIds?.length && (section === "profiles" || filter?.member?.trim() || filter?.module?.trim())) {
		const profileText = formatDiskMemberProfiles(
			ordonRoot,
			memberName,
			role,
			{ ...filter, ...(detail === "full" ? { detailed: true } : {}) },
			resolveContextWindow,
		);
		if (format === "json") {
			const selfDept = (readDiskTeamJson(ordonRoot).members?.[memberName]?.department ?? "").trim();
			return formatProfilesJsonEnvelope({
				scope: { actor: memberName, role, department: selfDept },
				now: Date.now(),
				profileText,
				errorPrefixes: [PROFILE_NOT_FOUND_PREFIX, PROFILE_DIRECT_CHAIN_PREFIX],
				...(maxChars !== undefined ? { maxChars } : {}),
			});
		}
		return applyTextMaxCharsBudget(profileText, maxChars);
	}
	const read = readDiskTaskLedger(ordonRoot);
	if (!read.ok) {
		// Same judgment and same reason text as the foreground `TaskLedgerCorruptError`: bad JSON / unknown version / non-array tasks /
		// missing taskId·target / illegal state must never read as "no tasks", or members would treat a corrupt ledger as upstream not assigning work.
		return `${MEMBER_TASK_LEDGER_UNREADABLE_PREFIX} (${read.reason}): ${read.path}. The original file was left untouched; fix it and retry.`;
	}
	const all = read.tasks;
	// Legacy-package diagnostics (unparseable structure / illegal rows) come with the receipt: **valid tasks are still listed, diagnostics are appended at the end**;
	// they never replace or hide valid tasks — same policy as the foreground's single `onLegacyFault` warning.
	const withDiagnostics = (text: string): string => {
		const combined = read.diagnostics.length > 0 ? `${text}\n\n[LEDGER DIAGNOSTICS]\n${read.diagnostics.join("\n")}` : text;
		return applyTextMaxCharsBudget(combined, maxChars);
	};
	const byId = new Map<string, DiskTaskRecord>();
	for (const r of all) {
		if (typeof r.taskId === "string" && r.taskId) byId.set(r.taskId, r);
	}
	const diskTeam = readDiskTeamJson(ordonRoot);
	const projectRoot = projectRootFromOrdonRoot(ordonRoot);
	// Generation isolation: the predecessor's unclosed rows must not be presented as "your tasks" to a rehired generation (they stay visible
	// in the shared ledger and to the superior, who can still accept the earlier deliverable by task id).
	// Tasks still waiting on upstream dependencies (`waitingDependency === true`) are also hidden from the target until activated.
	const own = all.filter(
		(r) =>
			r.target === memberName &&
			r.waitingDependency !== true &&
			(generation === undefined || r.generation === undefined || r.generation === generation),
	);
	const ownActive = own.filter((r) => r.state === "active" || r.state === "queued");
	const hasActiveIndependentTask = ownActive.some((r) => r.independent === true);
	const referencedWfIds = hasActiveIndependentTask
		? extractReferencedWfIds(
				ownActive.flatMap((r) => [
					typeof r.text === "string" ? r.text : undefined,
					typeof r.title === "string" ? r.title : undefined,
					typeof r.followUpOf === "string" ? r.followUpOf : undefined,
					typeof r.reviewOf === "string" ? r.reviewOf : undefined,
				]),
			)
		: undefined;
	const wfRead = readDiskWorkflowsDetailed(ordonRoot);
	if (!wfRead.ok) {
		return `${MEMBER_WORKFLOW_LEDGER_UNREADABLE_PREFIX} (${wfRead.reason}): ${wfRead.path}. The original file was left untouched; fix it and retry.`;
	}
	const allWorkflows = Object.values(wfRead.workflows);
	const actorScope = computeActorReadScope(diskTeam, memberName, role, {
		hasActiveIndependentTask,
		...(referencedWfIds ? { referencedWfIds } : {}),
		liveWorkflows: allWorkflows,
	});
	const actingVacantDepts = actorScope.actingVacantDepts;
	const delegated =
		role === "manager" ? all.filter((r) => isDelegatedDiskTask(r, memberName, actingVacantDepts)) : [];
	const directParentIds = new Set(
		own
			.map((r) => (typeof r.parentTaskId === "string" ? r.parentTaskId.trim() : ""))
			.filter(Boolean),
	);
	const ownedWorkflows = allWorkflows.filter((wf) => actorScope.canOwnWorkflow(wf));
	const visibleWorkflows = allWorkflows.filter((wf) => actorScope.canViewWorkflow(wf));

	const includeDeliverables = Boolean(include?.includes("deliverables"));
	const includeDiff = Boolean(include?.includes("diff"));
	const includeIntegration = Boolean(include?.includes("integration"));
	if (format === "json") {
		return formatDiskWfJsonSnapshot({
			ordonRoot,
			diskTeam,
			actorScope,
			memberName,
			role,
			taskId,
			...(wfIds ? { wfIds } : {}),
			section: section ?? "all",
			allTasks: all,
			own,
			delegated,
			allWorkflows,
			ownedWorkflows,
			visibleWorkflows,
			includeDeliverables,
			includeDiff,
			includeIntegration,
			detail,
			...(maxChars !== undefined ? { maxChars } : {}),
			...(liveRegistry ? { liveRegistry } : {}),
			...(codemodeEnabled !== undefined ? { codemodeEnabled } : {}),
		});
	}

	if (wfIds) {
		const liveById = new Map(allWorkflows.map((wf) => [wf.id, wf] as const));
		return withDiagnostics(
			executeBatchWfTextQuery({
				wfIds,
				actorScope,
				membersRoot: join(ordonRoot, "members"),
				includeDeliverables,
				includeIntegration,
				notFoundPrefix: "Workflow not found:",
				findLive: (targetId) => liveById.get(targetId),
				findArchived: buildDiskArchivedLookup(ordonRoot),
				attachIntegrationPreview: (candidates, options) =>
					attachDiskIntegrationPreview(ordonRoot, projectRoot, actorScope.ownerDept, candidates, undefined, options),
			}),
		);
	}

	if (taskId) {
		const liveById = new Map(allWorkflows.map((wf) => [wf.id, wf] as const));
		const parsedTarget = parseWfNodeTarget(taskId);
		if (parsedTarget?.nodeId) {
			const rawMembers = diskTeam.members ?? {};
			return withDiagnostics(
				renderSingleWfNodeText({
					wfId: parsedTarget.wfId,
					nodeId: parsedTarget.nodeId,
					actorScope,
					...(projectRoot ? { projectRoot } : {}),
					membersRoot: join(ordonRoot, "members"),
					includeDeliverables,
					detail,
					notFoundPrefix: "Workflow not found:",
					formatMember: (name) => {
						if (name === "boss") return "boss";
						const codename = rawMembers[name]?.codename?.trim();
						return codename ? `${codename}(${name})` : name;
					},
					findLive: (targetId) => liveById.get(targetId),
					findArchived: (targetId) => readDiskArchivedWorkflow(ordonRoot, targetId),
					sampleLiveDigest: (wf) => sampleDiskLiveDigest(ordonRoot, wf),
				}),
			);
		}
		const resolved = resolveVisibleWorkflow({
			id: taskId,
			actorScope,
			findLive: (targetId) => liveById.get(targetId),
			findArchived: (targetId) => readDiskArchivedWorkflow(ordonRoot, targetId),
		});
		if (resolved.kind === "live") {
			const matchedWf = resolved.workflow;
			const isOwner = actorScope.canOwnWorkflow(matchedWf);
			const baseDetail = formatDiskWorkflowDetail(
				matchedWf,
				memberName,
				isOwner,
				ordonRoot,
				includeDeliverables,
				detail,
			);
			if (includeIntegration && detail !== "compact") {
				const preview = attachDiskIntegrationPreview(
					ordonRoot,
					projectRoot,
					actorScope.ownerDept,
					[{ kind: "live", workflow: matchedWf }],
					undefined,
					{ emitWhenAllSkipped: true },
				);
				if (preview) return withDiagnostics(`${baseDetail}\n\n${preview.text}`);
			}
			return withDiagnostics(baseDetail);
		}
		if (resolved.kind === "archived") {
			const baseDetail = renderArchivedWorkflowDetailText(
				resolved.workflow,
				join(ordonRoot, "members"),
				includeDeliverables,
			);
			if (includeIntegration) {
				const preview = attachDiskIntegrationPreview(
					ordonRoot,
					projectRoot,
					actorScope.ownerDept,
					[{ kind: "archived", workflow: resolved.workflow }],
					undefined,
					{ emitWhenAllSkipped: true },
				);
				if (preview) return withDiagnostics(`${baseDetail}\n\n${preview.text}`);
			}
			return withDiagnostics(baseDetail);
		}
		if (resolved.kind === "out_of_scope") {
			return withDiagnostics(`Workflow not found: "${taskId}" (outside your visibility scope).`);
		}
		const found = own.find((r) => r.taskId === taskId) ?? delegated.find((r) => r.taskId === taskId);
		if (found) {
			const wt = found.worktreeBranch ? `\nworktree: ${found.worktreeBranch}` : "";
			const foundDeliverablePath = projectRelativePath(found.deliverablePath, projectRoot);
			const deliverableLine = foundDeliverablePath
				? `\nDeliverable: v${typeof found.deliverableVersion === "number" && found.deliverableVersion >= 1 ? Math.floor(found.deliverableVersion) : 1} (${foundDeliverablePath})`
				: "";
			const targetLine = found.target !== memberName ? `\nOwner: ${found.target}` : "";
			const titleLine = found.title ? `\nTitle: ${found.title}` : "";
			const reviewOfLine =
				typeof found.reviewOf === "string" && found.reviewOf.trim()
					? `\nReview of: ${found.reviewOf.trim()}${typeof found.reviewOfVersion === "number" && found.reviewOfVersion >= 1 ? ` (v${Math.floor(found.reviewOfVersion)})` : ""}`
					: "";
			const foundDeps = normalizeTaskDependenciesLenient(found.dependsOn);
			const foundDepBlock = normalizeDependencyBlockLenient(found.dependencyBlock);
			const depsLine = foundDeps
				? `\nDepends on: ${formatDependencySummary(foundDeps)}${found.waitingDependency ? (foundDepBlock ? ` (BLOCKED: ${foundDepBlock.reason})` : " (waiting)") : " (satisfied)"}`
				: "";
			const activeReviewers = delegated.filter(
				(r) =>
					typeof r.reviewOf === "string" &&
					r.reviewOf.trim() === found.taskId &&
					(r.state === "active" || r.state === "queued" || !r.state) &&
					r.reportedDone !== true,
			);
			const reviewStatusLine =
				activeReviewers.length > 0
					? `\nReview status: reviewing (${activeReviewers.map((r) => `${r.target ?? "?"} · ${r.taskId}`).join(", ")})`
					: found.reviewVerdict &&
						  typeof found.reviewVerdict.status === "string" &&
						  typeof found.reviewVerdict.reviewer === "string" &&
						  found.reviewVerdict.reviewer.trim() &&
						  (found.reviewVerdict.forVersion === undefined ||
								found.deliverableVersion === undefined ||
								found.reviewVerdict.forVersion === found.deliverableVersion)
						? `\nReview verdict: ${found.reviewVerdict.status} by ${found.reviewVerdict.reviewerLabel ?? found.reviewVerdict.reviewer}(${found.reviewVerdict.reviewer})${found.reviewVerdict.forVersion ? ` on v${found.reviewVerdict.forVersion}` : ""}${found.reviewVerdict.summary ? ` — ${found.reviewVerdict.summary}` : ""}${found.reviewVerdict.reportPath ? ` (${found.reviewVerdict.reportPath})` : ""}`
						: "";
			const timelineParts: string[] = [];
			const nowTs = Date.now();
			const fmtTsAge = (ms: number | undefined): string | undefined =>
				typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? formatDiskAge(Math.max(0, nowTs - ms)) : undefined;
			const startAge = fmtTsAge(found.startedAt);
			const roundAge =
				typeof found.reworkCount === "number" && found.reworkCount >= 1 ? fmtTsAge(found.roundStartedAt) : undefined;
			const progAge = fmtTsAge(found.lastProgressAt);
			const delAge = fmtTsAge(found.deliveredAt);
			const revStartAge = fmtTsAge(found.reviewStartedAt);
			if (startAge) timelineParts.push(`started ${startAge} ago`);
			if (roundAge) timelineParts.push(`rework #${found.reworkCount} round ${roundAge}`);
			if (progAge && (found.state === "active" || found.state === "queued")) timelineParts.push(`last progress ${progAge} ago`);
			if (delAge) timelineParts.push(`delivered ${delAge} ago`);
			if (revStartAge && typeof found.reviewFinishedAt === "number" && found.reviewFinishedAt >= (found.reviewStartedAt ?? 0)) {
				timelineParts.push(`reviewed in ${formatDiskAge(Math.max(0, found.reviewFinishedAt - found.reviewStartedAt!))}`);
			} else if (revStartAge) {
				timelineParts.push(`review ${revStartAge}`);
			}
			const timelineLine = timelineParts.length > 0 ? `\nTimeline: ${timelineParts.join(" · ")}` : "";
			let parentLine = "";
			if (found.target === memberName && typeof found.parentTaskId === "string" && found.parentTaskId.trim()) {
				const pid = found.parentTaskId.trim();
				const pLive = byId.get(pid);
				const pHist = pLive ? undefined : findParentInHistory(ordonRoot, pid);
				const pTitle = pLive
					? deriveTaskTitle(pLive.title, String(pLive.text ?? ""))
					: pHist
						? deriveTaskTitle(pHist.title, String(pHist.text ?? ""))
						: "";
				parentLine = `\nParent task: ${pid}${pTitle ? ` · ${pTitle}` : ""}`;
			}
			const reworkPart =
				typeof found.lastReworkText === "string" && found.lastReworkText.trim()
					? `\n\n[${REWORK_SECTION_MARKER}]\n${found.lastReworkText.trim()}`
					: "";
			const cleanTaskNotes = Array.isArray(found.notes)
				? found.notes.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
				: [];
			const taskNotesPart = cleanTaskNotes.length > 0
				? `\n\n[TASK NOTES]\n${formatNumberedNotes(cleanTaskNotes)}`
				: "";
			const parsedPlan = normalizeStoredPlan(found.plan);
			const planPart = parsedPlan
				? (() => {
						const c = planCounts(parsedPlan);
						return `\n\n[PLAN ${c.done}/${c.total}]\n${renderPlanTreeLines(parsedPlan).join("\n")}`;
					})()
				: "";
			const verificationPart = (() => {
				const vRel = verificationFileRel(String(found.taskId ?? ""));
				const vFile = vRel ? join(ordonRoot, vRel) : "";
				let entries: ReturnType<typeof normalizeVerificationLedgerLenient> extends infer L
					? L extends { entries: infer E }
						? E
						: never
					: never = [];
				// Non-blocking read: a FIFO/special placeholder at the verification file counts as absent.
				const vText = vFile ? readRegularFileSync(vFile) : undefined;
				if (vText !== undefined) {
					try {
						const parsed = normalizeVerificationLedgerLenient(
							JSON.parse(vText) as unknown,
							String(found.taskId ?? ""),
						);
						if (parsed) entries = parsed.entries;
					} catch {
						// Best-effort read.
					}
				}
				if (entries.length === 0) return "";
				const rendered = formatVerificationBlock({
					entries,
				});
				return rendered ? `\n\n${rendered}` : "";
			})();
			const followUpOfLine =
				typeof found.followUpOf === "string" && found.followUpOf.trim()
					? `\nFollow-up of: ${found.followUpOf.trim()}${typeof found.findingRef === "string" && found.findingRef.trim() ? ` (${found.findingRef.trim()})` : ""}`
					: "";
			return withDiagnostics(
				`[TASK ${found.taskId}]${titleLine}\nStatus: ${found.waitingDependency ? (foundDepBlock ? "blocked (dependency)" : "waiting_dependency") : (found.state ?? "active")}\nAssigner: ${found.assignerLabel ?? found.assigner ?? "boss"}${targetLine}${parentLine}${reviewOfLine}${followUpOfLine}${depsLine}${reviewStatusLine}${timelineLine}${wt}${deliverableLine}\n\n${found.text ?? ""}${reworkPart}${taskNotesPart}${planPart}${verificationPart}`,
			);
		}

		// Allow read-only lookup of the direct parent task of one's own open task by taskId (strictly 1 level up; no skipping levels or crossing branches).
		if (directParentIds.has(taskId)) {
			const pLive = byId.get(taskId);
			if (pLive) {
				const pTitle = deriveTaskTitle(pLive.title, String(pLive.text ?? ""));
				// A pointer to the direct parent task must be derived from the current team directory, and only offered when its body matches the ledger byte-for-byte.
				// Do not use `pLive.taskFile`: legacy ledgers may record the default team or an absolute path, and a cross-team read would point members at the wrong contract.
				const pText = String(pLive.text ?? "");
				const pBody = join(ordonRoot, "tasks", `${pLive.taskId}.md`);
				let fileLine = "";
				// Non-blocking read: a FIFO/special placeholder at the task body counts as no body file.
				if (readRegularFileSync(pBody) === pText) fileLine = `\nTask file: ${pBody}`;
				return withDiagnostics(
					`[PARENT TASK ${pLive.taskId}] (direct parent task · read-only)\nTitle: ${pTitle}\nStatus: ${pLive.state ?? "active"}\nOwner: ${pLive.target ?? "boss"}\nAssigner: ${pLive.assignerLabel ?? pLive.assigner ?? "boss"}${fileLine}\n\n${pLive.text ?? ""}`,
				);
			}
			const pHist = findParentInHistory(ordonRoot, taskId);
			if (pHist) {
				const pTitle = deriveTaskTitle(pHist.title, String(pHist.text ?? ""));
				const summaryPart = pHist.summary ? `\n\n[Finish summary]\n${pHist.summary}` : "";
				return withDiagnostics(
					`[PARENT TASK ${pHist.taskId}] (direct parent task · finished ${pHist.outcome ?? "done"})\nTitle: ${pTitle}\nOwner: ${pHist.target ?? "boss"}\nAssigner: ${pHist.assignerLabel ?? pHist.assigner ?? "boss"}\n\n${pHist.text ?? ""}${summaryPart}`,
				);
			}
		}

		// Closed `t-*` step task lookup: render a concise read-only summary when the caller participated or holds
		// manager/reviewer/explorer audit visibility in its subtree (instead of a misleading "No unclosed tasks" miss).
		if (taskId.startsWith("t-")) {
			const closed = findParentInHistory(ordonRoot, taskId);
			if (closed) {
				const closedOwner = typeof closed.target === "string" ? closed.target.trim() : "";
				const closedAssigner = typeof closed.assigner === "string" ? closed.assigner.trim() : "";
				const closedDept =
					typeof closed.assignerDepartment === "string" ? closed.assignerDepartment.trim() : "";
				const closedWf =
					typeof closed.workflowId === "string" && closed.workflowId.trim()
						? closed.workflowId.trim()
						: typeof closed.parentTaskId === "string" && closed.parentTaskId.trim().startsWith("wf-")
							? closed.parentTaskId.trim()
							: "";
				const canViewClosed =
					closedOwner === memberName ||
					closedAssigner === memberName ||
					actorScope.isBoss ||
					(actorScope.isManager && isDeptInSubtree(diskTeam, closedDept, actorScope.ownerDept)) ||
					((role === "reviewer" || role === "explorer") &&
						!(
							role === "explorer" &&
							hasActiveIndependentTask &&
							(!closedWf || !referencedWfIds?.has(closedWf.toLowerCase()))
						) &&
						isDeptInSubtree(diskTeam, closedDept, actorScope.ownerDept));
				if (canViewClosed) {
					const cTitle = deriveTaskTitle(closed.title, String(closed.text ?? ""));
					const wfLine = closedWf ? `\nWorkflow: ${closedWf}` : "";
					const summaryPart = closed.summary ? `\n\n[Finish summary]\n${closed.summary}` : "";
					return withDiagnostics(
						`[TASK ${closed.taskId}] (closed · ${closed.outcome ?? "done"})\nTitle: ${cTitle}\nOwner: ${closedOwner || "?"}\nAssigner: ${closed.assignerLabel ?? closedAssigner ?? "boss"}${wfLine}${summaryPart}`,
					);
				}
			}
		}

		return withDiagnostics(`${MEMBER_TASK_NOT_FOUND_PREFIX}${taskId}`);
	}

	const appendDiskDeliverablesIfIncluded = (text: string): string => {
		if (!includeDeliverables) return text;
		const membersRoot = join(ordonRoot, "members");
		const delivBlocks: string[] = [];
		for (const wf of ownedWorkflows) {
			if (wf.status !== "awaiting_settlement" && wf.status !== "blocked") continue;
			for (const id of wf.nodeOrder) {
				const n = wf.nodes[id];
				if (!n?.outputPath) continue;
				const body = readContainedDeliverableBody(membersRoot, n.outputPath);
				if (body) delivBlocks.push(`--- [${wf.id}/${id}] ---\n${body}`);
			}
		}
		return delivBlocks.length > 0 ? `${text}\n\n[DELIVERABLES]\n${delivBlocks.join("\n")}` : text;
	};
	if (section === "ready") {
		if (detail === "compact") {
			const compactSnap = buildDiskOverviewJsonSnapshot({
				ordonRoot,
				diskTeam,
				actorScope,
				memberName,
				role,
				section: "ready",
				allTasks: all,
				own,
				delegated,
				allWorkflows,
				ownedWorkflows,
				visibleWorkflows,
				now: Date.now(),
				includeSettlementDetails: true,
				includeOutput: true,
				detail: "standard",
				includeCapacity: true,
			});
			return withDiagnostics(
				renderCompactOverviewText({
					workflows: compactSnap.workflows ?? [],
					departments: compactSnap.departments,
					capacity: compactSnap.capacity,
				}),
			);
		}
		const wfReady = formatDiskWorkflowReadyOrDecisions(ownedWorkflows, "[READY]", ordonRoot, diskTeam, all);
		const deptOutputsBlock = formatDepartmentOutputsForReady(collectDiskSubDeptDeliveryReports(ordonRoot, actorScope));
		return withDiagnostics(
			appendDiskDeliverablesIfIncluded(mergeDiskWorkflowQueue("[READY]", wfReady, formatDiskReadyQueue(ordonRoot, delegated), deptOutputsBlock)),
		);
	}
	if (section === "decisions") {
		const now = Date.now();
		if (detail === "compact") {
			const compactSnap = buildDiskOverviewJsonSnapshot({
				ordonRoot,
				diskTeam,
				actorScope,
				memberName,
				role,
				section: "decisions",
				allTasks: all,
				own,
				delegated,
				allWorkflows,
				ownedWorkflows,
				visibleWorkflows,
				now,
				includeSettlementDetails: true,
				includeOutput: true,
				detail: "standard",
				includeCapacity: true,
			});
			const changesSummary = computeDiskDecisionChanges({
				ordonRoot,
				diskTeam,
				actorScope,
				memberName,
				role,
				allTasks: all,
				own,
				delegated,
				allWorkflows,
				ownedWorkflows,
				visibleWorkflows,
				now,
				verifications: compactSnap.verifications ?? [],
			});
			return withDiagnostics(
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
			);
		}
		const wfDec = formatDiskWorkflowReadyOrDecisions(ownedWorkflows, "[DECISIONS]", ordonRoot, diskTeam, all);
		const deptOutputsBlock = formatDepartmentOutputsForReady(collectDiskSubDeptDeliveryReports(ordonRoot, actorScope));
		const decisionSnap = buildDiskOverviewJsonSnapshot({
			ordonRoot,
			diskTeam,
			actorScope,
			memberName,
			role,
			section: "decisions",
			allTasks: all,
			own,
			delegated,
			allWorkflows,
			ownedWorkflows,
			visibleWorkflows,
			now,
			includeSettlementDetails: false,
		});
		const changesSummary = computeDiskDecisionChanges({
			ordonRoot,
			diskTeam,
			actorScope,
			memberName,
			role,
			allTasks: all,
			own,
			delegated,
			allWorkflows,
			ownedWorkflows,
			visibleWorkflows,
			now,
			verifications: decisionSnap.verifications ?? [],
		});
		const supplementalBlocks = renderDecisionSupplementalSections({
			departments: decisionSnap.departments,
			verifications: decisionSnap.verifications,
			activeMembers: decisionSnap.activeMembers,
			orchestration: decisionSnap.orchestration,
			changesSummary,
			includeDelivery: (decisionSnap.departments?.length ?? 0) > 0,
		});
		const mergedBase = mergeDiskWorkflowQueue("[DECISIONS]", wfDec, formatDiskDecisionsQueue(ordonRoot, delegated), deptOutputsBlock);
		const withSupplemental =
			supplementalBlocks.length > 0 ? `${mergedBase}\n\n${supplementalBlocks.join("\n\n")}` : mergedBase;
		return withDiagnostics(appendDiskDeliverablesIfIncluded(withSupplemental));
	}

	if (section === "capabilities") {
		const rawMembers = diskTeam.members ?? {};
		const dept = (rawMembers[memberName]?.department ?? "").trim();
		const pauseState = parsePauseStateJson(readRegularFileSync(join(ordonRoot, PAUSE_STATE_FILE)), rawMembers);
		const paused = pauseState.teamPaused;
		const readOnlyTask = own.some((r) => r.state === "active" && r.readOnly === true && r.waitingDependency !== true);
		const deliveredFrozen = own.find((r) => r.state === "pending_review" || (r.reportedDone === true && r.state !== "active" && r.state !== "queued"));
		// See the JSON branch above: department worktree ids can be hashed (`dept-u-<hash>`), so look the department up by name.
		const deptWtPath = role === "manager" && dept ? findDiskDeptWorktreePath(ordonRoot, dept) : undefined;
		const departmentWorktreeRequired = role === "manager" && Boolean(projectRoot && existsSync(join(projectRoot, ".git"))) && !deptWtPath;
		return withDiagnostics(
			formatCapabilitiesText(
				buildCapabilitiesSnapshot({
					role: role ?? "worker",
					department: dept,
					codemode: codemodeEnabled ?? true,
					paused,
					departmentWorktreeRequired,
					readOnlyTask,
					...(deliveredFrozen ? { deliveredFrozenTaskId: deliveredFrozen.taskId } : {}),
					...(liveRegistry ? { liveRegistry } : {}),
				}),
			),
		);
	}

	if (section === "templates") {
		const dept = (diskTeam.members?.[memberName]?.department ?? "").trim();
		const visibleArchived = [...readDiskWorkflowHistoryMap(ordonRoot).values()].filter((h) =>
			actorScope.canViewArchivedWorkflow(h),
		);
		const templates = buildWorkflowTemplatesList({
			liveWorkflows: visibleWorkflows,
			archivedWorkflows: visibleArchived,
			team: diskTeam,
			actor: memberName,
			actorRole: role ?? "worker",
			actorDepartment: dept,
			detail,
		});
		return withDiagnostics(formatWorkflowTemplatesText(templates, detail));
	}

	const changesKey = diskWfChangesKey(ordonRoot, memberName);
	let baselineResetBanner = "";
	const nowOverview = Date.now();
	const selfGenOverview = diskTeam.members?.[memberName]?.generation;
	const lightSnap = buildDiskOverviewJsonSnapshot({
		ordonRoot,
		diskTeam,
		actorScope,
		memberName,
		role,
		section: "all",
		allTasks: all,
		own,
		delegated,
		allWorkflows,
		ownedWorkflows,
		visibleWorkflows,
		now: nowOverview,
		includeSettlementDetails: false,
		includeCapacity: true,
	});
	const lightSnapForTracker = withDiskVerificationsForTracker(
		ordonRoot,
		memberName,
		selfGenOverview,
		nowOverview,
		lightSnap,
	);
	if (section === "changes") {
		const delta = executeWfChangesTextQuery({
			lightSnap: lightSnapForTracker,
			getPrev: () => diskWfChangesTracker.get(changesKey),
			setCurr: (curr) => {
				writeDiskWfChangesBaseline(changesKey, curr);
			},
			lookupArchivedStatuses: (removedWfIds) => buildDiskArchivedWorkflowStatusMap(ordonRoot, removedWfIds),
		});
		if (delta.hit) return withDiagnostics(delta.text);
		baselineResetBanner = delta.baselineResetBanner;
	} else {
		writeDiskWfChangesBaseline(changesKey, buildWfChangeSnapshot(lightSnapForTracker));
	}

	if (detail === "compact") {
		const compactSnap = buildDiskOverviewJsonSnapshot({
			ordonRoot,
			diskTeam,
			actorScope,
			memberName,
			role,
			section: "all",
			allTasks: all,
			own,
			delegated,
			allWorkflows,
			ownedWorkflows,
			visibleWorkflows,
			now: Date.now(),
			includeSettlementDetails: true,
			includeOutput: true,
			detail: "standard",
			includeCapacity: true,
			...(lightSnap.departments ? { precomputedDepartments: lightSnap.departments } : {}),
		});
		const renderedBase = renderCompactOverviewText({
			workflows: compactSnap.workflows ?? [],
			departments: compactSnap.departments,
			capacity: compactSnap.capacity,
			showDepartmentsCapacity: true,
		});
		const runtimeNotice = formatRuntimeDriftNotice(inspectRuntimeVersion());
		const rendered = runtimeNotice ? `${runtimeNotice}\n\n${renderedBase}` : renderedBase;
		return withDiagnostics(baselineResetBanner ? `${baselineResetBanner}${rendered}` : rendered);
	}

	const formatDiskInlinePlan = (raw: unknown): string => {
		const parsed = normalizeStoredPlan(raw);
		if (!parsed) return "";
		const c = planCounts(parsed);
		return ` [plan ${c.done}/${c.total}${c.current ? ` · ${c.current}` : ""}]`;
	};

	const sections: string[] = [];
	const runtimeNotice = formatRuntimeDriftNotice(inspectRuntimeVersion());
	if (runtimeNotice) sections.push(runtimeNotice);
	if (role === "manager" && actorScope.ownerDept) {
		const selfCodename = diskTeam.members?.[memberName]?.codename?.trim() || memberName;
		const wfLoad = computeOwnedWorkflowLoad(ownedWorkflows);
		const mgrOrg = renderDiskManagerOrgOverviewText({
			department: actorScope.ownerDept,
			managerCodename: selfCodename,
			departments: lightSnap.departments ?? [],
			pools: lightSnap.pools ?? [],
			members: lightSnap.members ?? [],
			capacity: lightSnap.capacity,
			readyWorkflows: wfLoad.readyWorkflows,
			blockedWorkflows: wfLoad.blockedWorkflows,
		});
		if (mgrOrg) sections.push(mgrOrg);
	}
	const ownedWfIds = new Set(ownedWorkflows.map((wf) => wf.id));
	if (ownedWorkflows.length > 0) {
		sections.push(
			`[WORKFLOWS (${ownedWorkflows.length})]\n${ownedWorkflows.map((wf) => renderWorkflowSummaryLine(wf)).join("\n")}`,
		);
	}
	if (own.length === 0) {
		sections.push("[MY TASKS]\nNo unclosed tasks.");
	} else {
		const lines = [`[MY TASKS ${own.length}]`];
		for (const r of own) {
			const wt = r.worktreeBranch ? ` worktree=${r.worktreeBranch}` : "";
			const parentTag = r.parentTaskId ? ` parent=${r.parentTaskId}` : "";
			const label = r.title ? r.title : clipText(resolveTaskGoal(r).replace(/\s+/g, " ").trim(), 160);
			lines.push(`- ${r.taskId} [${r.state ?? "active"}] from=${r.assignerLabel ?? r.assigner ?? "boss"}${parentTag}${wt}${formatDiskInlinePlan(r.plan)} · ${label}`);
		}
		sections.push(lines.join("\n"));
	}
	// In default overview (`section !== "all"`), omit delegated step tasks already represented in `[WORKFLOWS]`.
	const visibleDelegated =
		section !== "all" && ownedWfIds.size > 0
			? delegated.filter((r) => typeof r.workflowId !== "string" || !ownedWfIds.has(r.workflowId))
			: delegated;
	if (visibleDelegated.length > 0) {
		const lines = [`[DELEGATED TASKS ${visibleDelegated.length}]`];
		const waitingLines: string[] = [];
		for (const r of visibleDelegated) {
			const wt = r.worktreeBranch ? ` worktree=${r.worktreeBranch}` : "";
			const label = r.title ? r.title : clipText(resolveTaskGoal(r).replace(/\s+/g, " ").trim(), 140);
			const deps = normalizeTaskDependenciesLenient(r.dependsOn);
			const depBlock = normalizeDependencyBlockLenient(r.dependencyBlock);
			const stateLabel = r.waitingDependency ? (depBlock ? "blocked:dep" : "waiting:dep") : (r.state ?? "active");
			lines.push(`- ${r.taskId} [${stateLabel}] to=${r.target}${wt}${formatDiskInlinePlan(r.plan)} · ${label}`);
			if (r.waitingDependency && !depBlock && deps) {
				waitingLines.push(`  ${r.taskId} -> ${formatDependencySummary(deps)}`);
			}
		}
		sections.push(lines.join("\n"));
		if (waitingLines.length > 0) {
			sections.push(`[WAITING DEPENDENCY]\n${waitingLines.join("\n")}`);
		}
	}
	const rendered = sections.join("\n\n");
	return withDiagnostics(baselineResetBanner ? `${baselineResetBanner}${rendered}` : rendered);
}
