/**
 * Read-only query surface for the unified v3 workflow engine (`get_wf` text, JSON, and definition
 * snapshots, plus `AWAITING SETTLEMENT` dossier assembly).
 *
 * Strictly one-way dependency: `graph-query.ts` -> `graph-engine.ts` (never reversed).
 * Workflow compilation, preview dry-runs, and state-machine write paths remain in `graph-engine.ts`.
 */

import { existsSync } from "node:fs";
import { childDepartments, isDescendantDepartment } from "../team/department.js";
import { poolsInScope } from "../team/pool.js";
import type { Member } from "../team/types.js";
import type { BossGetWfParams, MemberGetWfParams } from "../tools/wf-schema.js";
import { computeIntegrationDrift, computeWorktreeContentFingerprint } from "./acceptance-runner.js";
import { deriveTaskTitle } from "./brief.js";
import { formatOrgOverviewTree } from "./capacity.js";
import { readContainedDeliverableBody } from "./deliverable.js";
import { formatDepartmentOutputsForReady } from "./dept-delivery-units.js";
import {
	formatWorktreeSummaryLine,
	renderGraph,
	resolveWorkflowRunTarget,
	runKey,
	WF_NOT_FOUND_PREFIX,
	type WorkflowEngineHooks,
} from "./graph-engine.js";
import {
	isWorkflowVerificationStaleAfterSync,
	type GraphWorkflowHistoryRecord,
	type GraphWorkflowRecord,
} from "./graph-model.js";
import { renderWorkflowSummaryLine } from "./graph-render.js";
import { ownNode, ownWorkflow, readWorkflowHistory, readWorkflowLedger } from "./graph-store.js";
import { bossVisibleMembers } from "./inject.js";
import { clipText, formatNumberedNotes, redactCommandSecrets } from "./report.js";
import type { RuntimeHost } from "./runtime-types.js";
import {
	collectWorkflowVerificationIds,
	renderAwaitingSettlementWorkflowsBlock,
	type SettlementWorkflowInput,
} from "./settlement-summary.js";
import { readTaskVerification } from "./verification-store.js";
import { formatVerificationBlock } from "./verification.js";
import {
	classifyWorkflowStepRow,
	computeActorReadScope,
	resolveVisibleWorkflow,
	synthesizeMemberExecution,
} from "./wf-read-model.js";
import {
	buildWfChangeSnapshot,
	buildWfChangesJsonPayload,
	diffWfChangeSnapshots,
	formatWfChangesText,
} from "./wf-changes.js";
import {
	buildCapabilitiesSnapshot,
	formatCapabilitiesText,
	serializeArchivedWorkflowDefinition,
	serializeArchivedWorkflowForJson,
	serializeIntegrationPreviewForJson,
	serializeLiveWorkflowDefinition,
	serializeLiveWorkflowForJson,
	relOutputPath as projectRelativePath,
	WF_DEFINITION_REFUSED_PREFIX,
	type GetWfJsonCapabilities,
	type GetWfJsonDepartment,
	type GetWfJsonIntegrationPreview,
	type GetWfJsonMember,
	type GetWfJsonMissingWorkflow,
	type GetWfJsonPool,
	type GetWfJsonSnapshot,
	type GetWfJsonTask,
	type GetWfJsonWorkflow,
} from "./wf-snapshot.js";
import {
	formatDeliverWorktreeDiffDetailed,
	hasActiveGitMergeConflict,
	isDepartmentWorktree,
	isScratchWorktree,
	isSnapshotWorktree,
	repoRoot,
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

function buildSettlementWorkflowInput(host: RuntimeHost, wf: GraphWorkflowRecord): SettlementWorkflowInput {
	const wt = wf.worktreeId ? host.worktreeOf(wf.worktreeId) : host.worktreeOf(wf.id);
	const hasLiveWt = Boolean(wt && !isDepartmentWorktree(wt) && existsSync(wt.path));
	const diffDetail = hasLiveWt && wt ? formatDeliverWorktreeDiffDetailed(wt) : undefined;
	const targetInfo = hasLiveWt ? resolveWorkflowRunTarget(host, wf) : undefined;
	const drift =
		hasLiveWt && wt && targetInfo
			? computeIntegrationDrift({
					worktreePath: wt.path,
					targetDir: targetInfo.targetDir,
					...(targetInfo.baseBranch ? { baseBranch: targetInfo.baseBranch } : {}),
					...(diffDetail?.touchedFiles ? { taskFiles: diffDetail.touchedFiles } : {}),
				})
			: undefined;
	const verificationEntries = collectWorkflowVerificationIds(wf).flatMap(
		(vid) => readTaskVerification(host.paths, vid).entries,
	);
	const liveFingerprint =
		hasLiveWt && wt && verificationEntries.length > 0 ? computeWorktreeContentFingerprint(wt.path) : undefined;

	return {
		wf,
		formatMember: (name: string) => (name === "boss" ? "boss" : `${host.codenameOf(name)}(${name})`),
		projectRoot: host.paths.projectRoot,
		...(diffDetail?.stat
			? {
					diff: {
						files: diffDetail.stat.files,
						added: diffDetail.stat.added,
						deleted: diffDetail.stat.deleted,
						...(diffDetail.stat.binary ? { binary: diffDetail.stat.binary } : {}),
						...(diffDetail.touchedFiles?.length ? { touchedFiles: diffDetail.touchedFiles } : {}),
					},
				}
			: {}),
		...(drift
			? {
					drift: {
						aheadCommits: drift.aheadCommits,
						diverged: drift.diverged,
						overlappingFiles: drift.overlappingFiles,
						summary: drift.summary,
					},
				}
			: {}),
		...(verificationEntries.length > 0 ? { verificationEntries } : {}),
		...(liveFingerprint ? { liveFingerprint } : {}),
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
	const wanted = new Set(removedIds);
	const out = new Map<string, "completed" | "cancelled">();
	for (const rec of readWorkflowHistory(host.paths)) {
		if (wanted.has(rec.id)) out.set(rec.id, rec.status);
	}
	return out;
}

function buildHostArchivedLookup(
	host: RuntimeHost,
): (id: string) => GraphWorkflowHistoryRecord | undefined {
	let byId: Map<string, GraphWorkflowHistoryRecord> | undefined;
	return (id: string) => {
		if (!byId) {
			byId = new Map();
			for (const rec of readWorkflowHistory(host.paths)) {
				byId.set(rec.id, rec);
			}
		}
		return byId.get(id);
	};
}

function renderArchivedWorkflowSummaryLine(hist: GraphWorkflowHistoryRecord): string {
	const namePart = hist.name ? ` "${hist.name}"` : "";
	const doneCount = hist.nodeSummary.filter((n) => n.state === "done").length;
	return `[WF ${hist.id}${namePart}] ${hist.status} (archived) · round #${hist.round} · ${doneCount}/${hist.nodeSummary.length} done`;
}

function renderArchivedWorkflowDetailText(
	hist: GraphWorkflowHistoryRecord,
	membersRoot: string,
	includeDeliverables: boolean,
): string {
	const lines = [
		`[WF ${hist.id}${hist.name ? ` · ${hist.name}` : ""}] ${hist.status} (archived)`,
		`Owner: ${hist.owner} · Round: #${hist.round} (${hist.reworkCount} rework)${hist.contributors.length ? ` · Writers: ${hist.contributors.join(", ")}` : ""}`,
	];
	if (hist.reason) lines.push(`Reason: ${hist.reason}`);
	for (const n of hist.nodeSummary) {
		lines.push(
			`  - ${n.id} (${n.state}${n.verdict ? ` · ${n.verdict}` : ""}${n.assignedMember ? ` · ${n.assignedMember}` : ""})${n.outputSummary ? `: ${n.outputSummary}` : ""}`,
		);
	}
	if (includeDeliverables) {
		const delivBlocks: string[] = [];
		for (const n of hist.nodeSummary) {
			if (!n.outputPath) continue;
			const body = readContainedDeliverableBody(membersRoot, n.outputPath);
			if (body) delivBlocks.push(`--- [${hist.id}/${n.id}] ---\n${body}`);
		}
		if (delivBlocks.length > 0) lines.push("", "[DELIVERABLES]", ...delivBlocks);
	}
	return lines.join("\n");
}

function normalizeRequestedWfIds(raw: readonly string[] | undefined): string[] | undefined {
	if (raw === undefined) return undefined;
	const seen = new Set<string>();
	const out: string[] = [];
	for (const id of raw) {
		const clean = String(id ?? "").trim();
		if (!clean || seen.has(clean)) continue;
		seen.add(clean);
		out.push(clean);
	}
	return out;
}

function attachHostIntegrationPreview(
	host: RuntimeHost,
	actor: string,
	ownerDept: string,
	wfs: readonly GraphWorkflowRecord[],
	serialized?: GetWfJsonWorkflow[],
): { json: GetWfJsonIntegrationPreview; text: string } | undefined {
	const wtIds: string[] = [];
	const wfIdByWtId = new Map<string, string>();
	for (const wf of wfs) {
		const wtId = wf.worktreeId ?? wf.id;
		const wt = host.worktreeOf(wtId);
		if (!wt || isDepartmentWorktree(wt) || !existsSync(wt.path)) continue;
		if (!wfIdByWtId.has(wt.taskId)) {
			wtIds.push(wt.taskId);
			wfIdByWtId.set(wt.taskId, wf.id);
		}
	}
	if (wtIds.length === 0) return undefined;
	const isBoss = actor === "boss";
	const deptWt = !isBoss && ownerDept ? host.departmentWorktreeOf(ownerDept) : undefined;
	const hasDeptWt = Boolean(deptWt && existsSync(deptWt.path));
	const targetDir = hasDeptWt && deptWt ? deptWt.path : host.cwd;
	const strategy = hasDeptWt ? "no-ff" : "squash";
	const preview = host.previewWorktreeIntegration(wtIds, { targetDir, strategy });
	const json = serializeIntegrationPreviewForJson(preview);
	if (serialized && serialized.length > 0) {
		const byWfId = new Map(serialized.map((w) => [w.id, w] as const));
		for (const item of json.individual) {
			const wfId = wfIdByWtId.get(item.id) ?? item.id;
			const target = byWfId.get(wfId);
			if (target) {
				target.integration = {
					status: item.status,
					overlappingFiles: item.overlappingFiles,
					conflictingFiles: item.conflictingFiles,
					...(item.dirty !== undefined ? { dirty: item.dirty } : {}),
					...(item.error ? { error: item.error } : {}),
				};
			}
		}
	}
	return { json, text: preview.text };
}

function buildHostOverviewJsonSnapshot(
	host: RuntimeHost,
	hooks: Pick<WorkflowEngineHooks, "getTaskText"> & Partial<Pick<WorkflowEngineHooks, "acceptanceRunner">>,
	actor: string,
	section: string,
	options: {
		team: ReturnType<RuntimeHost["reload"]>;
		ledger: ReturnType<typeof readWorkflowLedger>;
		actorScope: ReturnType<typeof computeActorReadScope>;
		now: number;
		includeSettlementDetails: boolean;
		includeDiff?: boolean;
		includeIntegration?: boolean;
		includeOutput?: boolean;
		includeDeliverableBodies?: boolean;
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
	const visibleWfs = Object.values(ledger.workflows).filter((wf) => actorScope.canViewWorkflow(wf));
	const filteredWfs =
		section === "ready" || section === "decisions"
			? visibleWfs.filter((wf) => actorScope.canOwnWorkflow(wf) && (wf.status === "awaiting_settlement" || wf.status === "blocked"))
			: visibleWfs;
	const workflows = filteredWfs.map((wf) =>
		serializeLiveWorkflowForJson(wf, {
			now,
			projectRoot: host.paths.projectRoot,
			membersRoot: host.paths.members,
			...(includeOutput ? { includeOutput: true } : {}),
			...(includeDeliverableBodies ? { includeDeliverableBodies: true } : {}),
			...((includeSettlementDetails && wf.status === "awaiting_settlement") || includeDiff
				? { settlementInput: buildSettlementWorkflowInput(host, wf) }
				: {}),
		}),
	);
	const integrationPreview = includeIntegration
		? attachHostIntegrationPreview(host, actor, ownerDept, filteredWfs, workflows)
		: undefined;

	// 3) Visible pools in scope (direct-tier for Boss; own department for Manager)
	const canManageScope = isBoss || actorMember?.role === "manager";
	const pools: GetWfJsonPool[] = canManageScope
		? poolsInScope(team, ownerDept).map((p) => {
				const liveMembers = p.members.filter((m) => Boolean(team.members[m]) && !isUnavailable(m));
				const active = liveMembers.filter((m) => allocatedTaskByMember.has(m)).length;
				const queued = [...host.assignedTasks.values()].filter(
					(t) => t.waitingPool === true && t.pool === p.name,
				).length;
				return {
					name: p.name,
					role: p.role,
					department: p.department,
					temporary: p.temporary === true,
					total: liveMembers.length,
					active,
					available: Math.max(0, liveMembers.length - active),
					queued,
					members: [...liveMembers],
				};
			})
		: [];

	// 4) Direct child departments (hierarchically folded)
	const deptReports = isBoss
		? host.listDepartmentDeliveryReports()
		: actorMember?.role === "manager" && ownerDept
			? host.listDepartmentDeliveryReports({ ownerDepartment: ownerDept })
			: [];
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
		const rep = reportByDept.get(d.name);
		return {
			name: d.name,
			parent: d.parent ?? "",
			...(mgrName ? { manager: mgrName } : {}),
			...(mgrMember?.codename ? { managerCodename: mgrMember.codename } : {}),
			...(mgrName && isUnavailable(mgrName) ? { managerPaused: true } : {}),
			temporary: d.temporary === true,
			totalStaff: subtreeStaff.length,
			activeStaff,
			availableStaff: Math.max(0, subtreeStaff.length - activeStaff),
			queuedPoolTasks,
			readyOutputs: rep?.readyUnits.length ?? 0,
			readyUnitIds: rep ? rep.readyUnits.map((u) => u.unitId) : [],
			...(rep?.unknownUnits?.length ? { unknownUnitIds: [...rep.unknownUnits] } : {}),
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
		section === "ready" || section === "decisions" ? departments.filter((d) => d.readyOutputs > 0) : departments;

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

	const members: GetWfJsonMember[] = [...visibleMemberObjs]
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

	const gateSnap = hooks.acceptanceRunner?.gateQueueSnapshot();
	return {
		schemaVersion: 1,
		scope,
		section,
		generatedAt: now,
		workflows,
		pools,
		departments: filteredDepartments,
		members,
		tasks,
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
	const actorScope = computeActorReadScope(team, actor, isBoss ? "boss" : actorMember?.role);
	const ownerDept = actorScope.ownerDept;
	const scope = {
		actor,
		role: isBoss ? "boss" : (actorMember?.role ?? "member"),
		department: ownerDept,
	};
	const wfId = params.wfId?.trim() || undefined;
	const wfIds = normalizeRequestedWfIds(params.wfIds);
	if (wfId && wfIds !== undefined) {
		return `${WF_DEFINITION_REFUSED_PREFIX}get_wf cannot combine wfId and wfIds; pick one.`;
	}
	if (wfIds !== undefined && wfIds.length === 0) {
		return `${WF_DEFINITION_REFUSED_PREFIX}get_wf wfIds must contain at least one non-empty workflow id.`;
	}
	const includeDeliverables = Boolean(params.include?.includes("deliverables"));
	const includeDiff = Boolean(params.include?.includes("diff"));
	const includeIntegration = Boolean(params.include?.includes("integration"));
	const ledger = readWorkflowLedger(host.paths);
	const findArchived = buildHostArchivedLookup(host);

	// 0) Ordered batch lookup (`wfIds` passed)
	if (wfIds) {
		const liveWfs: GraphWorkflowRecord[] = [];
		const workflows: GetWfJsonWorkflow[] = [];
		const missing: GetWfJsonMissingWorkflow[] = [];
		for (const id of wfIds) {
			const resolved = resolveVisibleWorkflow({
				id,
				actorScope,
				findLive: (targetId) => ownWorkflow(ledger, targetId),
				findArchived,
			});
			if (resolved.kind === "live") {
				const wf = resolved.workflow;
				liveWfs.push(wf);
				workflows.push(
					serializeLiveWorkflowForJson(wf, {
						now,
						projectRoot: host.paths.projectRoot,
						membersRoot: host.paths.members,
						includeOutput: true,
						...(includeDeliverables ? { includeDeliverableBodies: true } : {}),
						includeNotesFor: { actor, isOwner: actorScope.canOwnWorkflow(wf) },
						...(wf.status === "awaiting_settlement" || includeDiff
							? { settlementInput: buildSettlementWorkflowInput(host, wf) }
							: {}),
					}),
				);
			} else if (resolved.kind === "archived") {
				workflows.push(
					serializeArchivedWorkflowForJson(resolved.workflow, {
						now,
						projectRoot: host.paths.projectRoot,
						membersRoot: host.paths.members,
						includeOutput: true,
						...(includeDeliverables ? { includeDeliverableBodies: true } : {}),
					}),
				);
			} else if (resolved.kind === "out_of_scope") {
				if (includeIntegration) {
					return `${WF_NOT_FOUND_PREFIX} "${id}" (outside your visibility scope).`;
				}
				missing.push({ id, code: "OUT_OF_SCOPE" });
			} else {
				if (includeIntegration) {
					return `${WF_NOT_FOUND_PREFIX} "${id}".`;
				}
				missing.push({ id, code: "NOT_FOUND" });
			}
		}
		const integrationPreview = includeIntegration
			? attachHostIntegrationPreview(host, actor, ownerDept, liveWfs, workflows)
			: undefined;
		const snapshot: GetWfJsonSnapshot = {
			schemaVersion: 1,
			scope,
			section: "batch",
			generatedAt: now,
			workflows,
			...(missing.length > 0 ? { missing } : {}),
			...(integrationPreview ? { integration: integrationPreview.json } : {}),
		};
		return JSON.stringify(snapshot);
	}

	// 1) Single-ID lookup (`wfId` passed)
	if (wfId) {
		const resolved = resolveVisibleWorkflow({
			id: wfId,
			actorScope,
			findLive: (targetId) => ownWorkflow(ledger, targetId),
			findArchived,
		});
		if (resolved.kind === "live") {
			const wf = resolved.workflow;
			const isOwner = actorScope.canOwnWorkflow(wf);
			const serializedWf = serializeLiveWorkflowForJson(wf, {
				now,
				projectRoot: host.paths.projectRoot,
				membersRoot: host.paths.members,
				includeOutput: true,
				...(includeDeliverables ? { includeDeliverableBodies: true } : {}),
				includeNotesFor: { actor, isOwner },
				...(wf.status === "awaiting_settlement" || includeDiff
					? { settlementInput: buildSettlementWorkflowInput(host, wf) }
					: {}),
			});
			const integrationPreview = includeIntegration
				? attachHostIntegrationPreview(host, actor, ownerDept, [wf], [serializedWf])
				: undefined;
			const snapshot: GetWfJsonSnapshot = {
				schemaVersion: 1,
				scope,
				section: "single",
				generatedAt: now,
				workflow: serializedWf,
				...(integrationPreview ? { integration: integrationPreview.json } : {}),
			};
			return JSON.stringify(snapshot);
		}
		if (resolved.kind === "archived") {
			const snapshot: GetWfJsonSnapshot = {
				schemaVersion: 1,
				scope,
				section: "single",
				generatedAt: now,
				workflow: serializeArchivedWorkflowForJson(resolved.workflow, {
					now,
					projectRoot: host.paths.projectRoot,
					membersRoot: host.paths.members,
					includeOutput: true,
					...(includeDeliverables ? { includeDeliverableBodies: true } : {}),
				}),
			};
			return JSON.stringify(snapshot);
		}
		if (resolved.kind === "out_of_scope") {
			return `${WF_NOT_FOUND_PREFIX} "${wfId}" (outside your visibility scope).`;
		}
		const liveTask = host.assignedTasks.get(wfId);
		if (liveTask && (isBoss || liveTask.target === actor || liveTask.assigner === actor)) {
			const snapshot: GetWfJsonSnapshot = {
				schemaVersion: 1,
				scope,
				section: "single",
				generatedAt: now,
				task: serializeTaskRecordForJson(liveTask, host.paths.projectRoot),
			};
			return JSON.stringify(snapshot);
		}
		return `${WF_NOT_FOUND_PREFIX} "${wfId}".`;
	}

	const section = params.section ?? (isBoss ? "assigned" : "all");
	if (section === "profiles" || params.member?.trim() || params.module?.trim()) {
		// Delegate profile errors/filtering verbatim for now (keep error prefixes intact).
		const profileText = hooks.getTaskText({ section: "profiles", member: params.member, module: params.module });
		if (profileText.startsWith("Member profile") || profileText.startsWith("Task ledger")) return profileText;
		return JSON.stringify({
			schemaVersion: 1,
			scope,
			section: "profiles",
			generatedAt: now,
			profilesText: redactCommandSecrets(profileText),
		});
	}

	if (section === "capabilities") {
		const capabilities = buildHostCapabilities(host, actor, team);
		const snapshot: GetWfJsonSnapshot = {
			schemaVersion: 1,
			scope,
			section: "capabilities",
			generatedAt: now,
			capabilities,
		};
		return JSON.stringify(snapshot);
	}

	if (section === "plan") {
		const rootRec = [...host.assignedTasks.values()].find((r) => r.target === "boss" && r.state === "active");
		const visibleMemberNames = new Set(
			isBoss
				? bossVisibleMembers(team).direct.map((m) => m.name)
				: Object.values(team.members)
						.filter((m) => (m.department ?? "").trim() === ownerDept)
						.map((m) => m.name),
		);
		const memberPlans = [...host.assignedTasks.values()]
			.filter((r) => r.target !== "boss" && r.state === "active" && r.plan && visibleMemberNames.has(r.target))
			.map((r) => ({
				member: r.target,
				taskId: r.taskId,
				...(r.title ? { title: redactCommandSecrets(r.title) } : {}),
				steps: r.plan!.steps.map((s) => ({ title: redactCommandSecrets(s.title), status: s.status })),
			}));
		const snapshot: GetWfJsonSnapshot = {
			schemaVersion: 1,
			scope,
			section: "plan",
			generatedAt: now,
			plan: {
				...(rootRec?.plan
					? {
							root: {
								taskId: rootRec.taskId,
								...(rootRec.title ? { title: redactCommandSecrets(rootRec.title) } : {}),
								steps: rootRec.plan.steps.map((s) => ({ title: redactCommandSecrets(s.title), status: s.status })),
							},
						}
					: {}),
				members: memberPlans,
			},
		};
		return JSON.stringify(snapshot);
	}

	if (section === "changes") {
		const lightSnap = buildHostOverviewJsonSnapshot(host, hooks, actor, "all", {
			team,
			ledger,
			actorScope,
			now,
			includeSettlementDetails: false,
		});
		const currChange = buildWfChangeSnapshot(lightSnap);
		const prev = host.wfChangesTracker?.get(actor);
		host.wfChangesTracker?.set(actor, currChange);
		if (!prev) {
			const fullSnap = buildHostOverviewJsonSnapshot(host, hooks, actor, isBoss ? "assigned" : "all", {
				team,
				ledger,
				actorScope,
				now,
				includeSettlementDetails: true,
			});
			return JSON.stringify(
				buildWfChangesJsonPayload({ scope, now, baselineReset: true, fullSnapshot: fullSnap }),
			);
		}
		const removedWfIds = Object.keys(prev.workflows).filter((id) => !Object.hasOwn(currChange.workflows, id));
		const diff = diffWfChangeSnapshots(prev, currChange, buildArchivedWorkflowStatusMap(host, removedWfIds));
		return JSON.stringify(buildWfChangesJsonPayload({ scope, now, baselineReset: false, diff }));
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
	});
	if (section === "assigned" || section === "all") {
		host.wfChangesTracker?.set(actor, buildWfChangeSnapshot(snapshot));
	}
	return JSON.stringify(snapshot);
}

/** Owner-only static `create_wf` definition lookup (`get_wf({ wfId, format: "definition" })`). */
function getWfDefinitionForHost(
	host: RuntimeHost,
	actor: string,
	params: BossGetWfParams | MemberGetWfParams,
): string {
	const wfId = params.wfId?.trim() || undefined;
	if (!wfId) {
		return `${WF_DEFINITION_REFUSED_PREFIX}get_wf with format="definition" requires wfId.`;
	}
	const team = host.reload();
	const actorMember = actor === "boss" ? undefined : team.members[actor];
	const actorScope = computeActorReadScope(team, actor, actor === "boss" ? "boss" : actorMember?.role);

	const ledger = readWorkflowLedger(host.paths);
	const wf = ownWorkflow(ledger, wfId);
	if (wf) {
		if (!actorScope.canOwnWorkflow(wf)) {
			return `${WF_DEFINITION_REFUSED_PREFIX}only the workflow owner may read the full definition of "${wfId}".`;
		}
		return JSON.stringify(serializeLiveWorkflowDefinition(wf));
	}
	const history = readWorkflowHistory(host.paths);
	let archived: GraphWorkflowHistoryRecord | undefined;
	for (let i = history.length - 1; i >= 0; i--) {
		if (history[i]?.id === wfId) {
			archived = history[i];
			break;
		}
	}
	if (archived) {
		if (!actorScope.canOwnWorkflow(archived)) {
			return `${WF_DEFINITION_REFUSED_PREFIX}only the workflow owner may read the full definition of "${wfId}".`;
		}
		return JSON.stringify(serializeArchivedWorkflowDefinition(archived));
	}
	return `${WF_NOT_FOUND_PREFIX} "${wfId}".`;
}

/** Unified `get_wf`: inspect one workflow/task or view live workflows + triage/plan/profile sections. */
export function getWfTextForHost(
	host: RuntimeHost,
	hooks: Pick<WorkflowEngineHooks, "getTaskText"> & Partial<Pick<WorkflowEngineHooks, "acceptanceRunner">>,
	actor: string,
	params: BossGetWfParams | MemberGetWfParams = {},
): string {
	if (params.format === "definition") {
		return getWfDefinitionForHost(host, actor, params);
	}
	if (params.format === "json") {
		return getWfJsonForHost(host, hooks, actor, params);
	}
	const team = host.reload();
	host.reloadAssignedTasks();
	const actorScope = computeActorReadScope(team, actor, actor === "boss" ? "boss" : team.members[actor]?.role);
	const wfId = params.wfId?.trim() || undefined;
	const wfIds = normalizeRequestedWfIds(params.wfIds);
	if (wfId && wfIds !== undefined) {
		return `${WF_DEFINITION_REFUSED_PREFIX}get_wf cannot combine wfId and wfIds; pick one.`;
	}
	if (wfIds !== undefined && wfIds.length === 0) {
		return `${WF_DEFINITION_REFUSED_PREFIX}get_wf wfIds must contain at least one non-empty workflow id.`;
	}
	const includeIntegration = Boolean(params.include?.includes("integration"));
	const includeDeliverables = Boolean(params.include?.includes("deliverables"));
	const ledger = readWorkflowLedger(host.paths);
	const findArchived = buildHostArchivedLookup(host);

	if (wfIds) {
		const liveWfs: GraphWorkflowRecord[] = [];
		const sections: string[] = [];
		const delivBlocks: string[] = [];
		const missing: GetWfJsonMissingWorkflow[] = [];
		for (const id of wfIds) {
			const resolved = resolveVisibleWorkflow({
				id,
				actorScope,
				findLive: (targetId) => ownWorkflow(ledger, targetId),
				findArchived,
			});
			if (resolved.kind === "live") {
				const wf = resolved.workflow;
				liveWfs.push(wf);
				sections.push(renderWorkflowSummaryLine(wf));
				if (includeDeliverables) {
					for (const nodeId of wf.nodeOrder) {
						const n = ownNode(wf, nodeId);
						if (!n?.outputPath) continue;
						const body = readContainedDeliverableBody(host.paths.members, n.outputPath);
						if (body) delivBlocks.push(`--- [${wf.id}/${nodeId}] ---\n${body}`);
					}
				}
			} else if (resolved.kind === "archived") {
				const hist = resolved.workflow;
				sections.push(renderArchivedWorkflowSummaryLine(hist));
				if (includeDeliverables) {
					for (const n of hist.nodeSummary) {
						if (!n.outputPath) continue;
						const body = readContainedDeliverableBody(host.paths.members, n.outputPath);
						if (body) delivBlocks.push(`--- [${hist.id}/${n.id}] ---\n${body}`);
					}
				}
			} else if (resolved.kind === "out_of_scope") {
				if (includeIntegration) {
					return `${WF_NOT_FOUND_PREFIX} "${id}" (outside your visibility scope).`;
				}
				missing.push({ id, code: "OUT_OF_SCOPE" });
			} else {
				if (includeIntegration) {
					return `${WF_NOT_FOUND_PREFIX} "${id}".`;
				}
				missing.push({ id, code: "NOT_FOUND" });
			}
		}
		if (includeIntegration) {
			const preview = attachHostIntegrationPreview(host, actor, actorScope.ownerDept, liveWfs);
			if (preview) sections.push("", preview.text);
		}
		if (delivBlocks.length > 0) sections.push("", "[DELIVERABLES]", ...delivBlocks);
		if (missing.length > 0) {
			sections.push("", "[MISSING]", ...missing.map((m) => `- ${m.id}  [${m.code}]`));
		}
		return sections.join("\n").trim();
	}

	if (wfId) {
		const resolved = resolveVisibleWorkflow({
			id: wfId,
			actorScope,
			findLive: (targetId) => ownWorkflow(ledger, targetId),
			findArchived,
		});
		if (resolved.kind === "out_of_scope") {
			return `${WF_NOT_FOUND_PREFIX} "${wfId}" (outside your visibility scope).`;
		}
		if (resolved.kind === "live") {
			const wf = resolved.workflow;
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
				const detail = n.blockReason
					? `BLOCKED: ${n.blockReason}`
					: (n.outputSummary ?? "");
				lines.push(`  [${id}] ${detail}${relPath}`);
				const nodeRisks = [
					...(n.deliverableBrief?.risks ?? []),
					...(n.deliverableBrief?.remainingIssues ?? []),
				];
				if (nodeRisks.length > 0) {
					for (const risk of nodeRisks) lines.push(`    - risk: ${risk}`);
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
				lines.push("", "[WORKFLOW BOARD]", wf.board.trim());
			}
			if (wf.notes) {
				const noteBlocks: string[] = [];
				for (const [memberName, entries] of Object.entries(wf.notes)) {
					if (!Object.hasOwn(wf.notes, memberName) || !entries?.length) continue;
					if (!isOwner && memberName !== actor) continue;
					noteBlocks.push(`- ${host.codenameOf(memberName)}(${memberName}):\n${formatNumberedNotes(entries)}`);
				}
				if (noteBlocks.length > 0) {
					lines.push("", "[WORKFLOW NOTES]", ...noteBlocks);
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
				});
				if (verBlock) lines.push("", verBlock);
			}
			if (includeIntegration) {
				const preview = attachHostIntegrationPreview(host, actor, actorScope.ownerDept, [wf]);
				if (preview) lines.push("", preview.text);
			}
			return lines.join("\n");
		}
		if (resolved.kind === "archived") {
			return renderArchivedWorkflowDetailText(resolved.workflow, host.paths.members, includeDeliverables);
		}
		// Fall back to direct task lookup (Boss root wf-* or individual live step task).
		const taskText = hooks.getTaskText({ taskId: wfId });
		if (taskText.startsWith("Task not found:")) {
			return `${WF_NOT_FOUND_PREFIX} "${wfId}".`;
		}
		return taskText;
	}

	// Section-based overview
	const section = params.section;
	if (section === "profiles" || params.member?.trim() || params.module?.trim()) {
		return hooks.getTaskText({ section: "profiles", member: params.member, module: params.module });
	}
	if (section === "capabilities") {
		return formatCapabilitiesText(buildHostCapabilities(host, actor, team));
	}
	if (section === "plan") {
		return hooks.getTaskText({ section: "plan" });
	}

	const visibleWfs = Object.values(ledger.workflows).filter((wf) => actorScope.canOwnWorkflow(wf));

	const awaiting = visibleWfs.filter((w) => w.status === "awaiting_settlement");
	const blocked = visibleWfs.filter((w) => w.status === "blocked");
	const running = visibleWfs.filter((w) => w.status === "running");

	if (section === "decisions" || section === "ready") {
		const baseReady = hooks.getTaskText({ section });
		if (baseReady.startsWith("Task ledger unreadable")) return baseReady;
		const actorMember = actor === "boss" ? undefined : team.members[actor];
		const deptReports =
			actor === "boss"
				? host.listDepartmentDeliveryReports()
				: actorMember?.role === "manager" && actorMember.department
					? host.listDepartmentDeliveryReports({ ownerDepartment: actorMember.department })
					: [];
		const deptOutputsBlock = formatDepartmentOutputsForReady(deptReports);
		if (visibleWfs.length === 0 && !deptOutputsBlock) return baseReady;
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
		if (awaiting.length > 0) {
			wfLines.push(...renderAwaitingSettlementWorkflowsBlock(awaiting.map((wf) => buildSettlementWorkflowInput(host, wf))));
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
			const preview = attachHostIntegrationPreview(host, actor, actorScope.ownerDept, awaiting);
			if (preview) wfLines.push("", preview.text);
		}
		const blocks = [taskQueue, wfLines.join("\n"), deptOutputsBlock].filter(Boolean);
		return blocks.length > 0 ? `${header}\n${blocks.join("\n\n")}${capTail}` : `${header}${capTail}`;
	}

	let baselineResetBanner = "";
	if (section === "changes") {
		if (host.taskStore.readFault !== undefined) {
			return hooks.getTaskText({ section: "assigned" });
		}
		const now = Date.now();
		const lightSnap = buildHostOverviewJsonSnapshot(host, hooks, actor, "all", {
			team,
			ledger,
			actorScope,
			now,
			includeSettlementDetails: false,
		});
		const currChange = buildWfChangeSnapshot(lightSnap);
		const prev = host.wfChangesTracker?.get(actor);
		host.wfChangesTracker?.set(actor, currChange);
		if (prev) {
			const removedWfIds = Object.keys(prev.workflows).filter((id) => !Object.hasOwn(currChange.workflows, id));
			const diff = diffWfChangeSnapshots(prev, currChange, buildArchivedWorkflowStatusMap(host, removedWfIds));
			return formatWfChangesText(diff);
		}
		baselineResetBanner = "[CHANGES] Baseline initialized — showing current snapshot.\n\n";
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
	if (section !== "changes" && host.wfChangesTracker) {
		const lightSnap = buildHostOverviewJsonSnapshot(host, hooks, actor, "all", {
			team,
			ledger,
			actorScope,
			now: Date.now(),
			includeSettlementDetails: false,
		});
		host.wfChangesTracker.set(actor, buildWfChangeSnapshot(lightSnap));
	}
	const actorMember = actor === "boss" ? undefined : team.members[actor];
	const deptReports =
		actor === "boss"
			? host.listDepartmentDeliveryReports()
			: actorMember?.role === "manager" && actorMember.department
				? host.listDepartmentDeliveryReports({ ownerDepartment: actorMember.department })
				: [];
	const readyOutputsByDept = new Map(deptReports.map((r) => [r.department, r.readyUnits.length] as const));
	const orgOverview = formatOrgOverviewTree({
		owner: actor,
		team,
		tasks: [...host.assignedTasks.values()],
		pending: host.pending,
		readyOutputsByDept,
		awaitingWorkflows: awaiting.length,
		blockedWorkflows: blocked.length,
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
	const rendered = [orgOverview, wfSection, gateLine, baseView].filter(Boolean).join("\n\n");
	return baselineResetBanner ? `${baselineResetBanner}${rendered}` : rendered;
}
