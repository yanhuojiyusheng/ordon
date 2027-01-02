/**
 * Shared read-only settlement & merge planner for `finish_wf({ merge: true })` and
 * `finish_wf({ ..., preview: true })`.
 *
 * Automatically classifies any workflow into:
 * - `"worktree"`   — ordinary isolated pipeline worktree (`wt/<wfId>`)
 * - `"department"` — standing department main branch (`dept-*`), including nested departments
 * - `"none"`       — no Git worktree to merge
 *
 * For standing department workflows, strictly isolates the exact delivery units belonging to `wf`
 * via descendant lineage (`parentWfId` / `taskId` / `historyTaskIds` / `Ordon-Unit:` trailers),
 * verifies fail-closed preconditions (clean department worktree, no unmerged nested child
 * departments, no unaccepted upstream unit dependencies, no ambiguous unattributed commits when
 * other workflows coexist, and no `--no-ff` when other units exist on the branch), discovers any
 * matching verified integration snapshot (`snap-*`), and reports downstream dependent units.
 *
 * Also exports `inspectNonMergeWorktreeBlocker`, the shared fail-closed precondition check for
 * settling an isolated pipeline worktree without `merge: true` (used by both the real settlement
 * and the read-only preview so they never disagree about dirty/unknown/ignored scenes).
 */

import { existsSync } from "node:fs";
import { departmentOf } from "../../team/department.js";
import { findMember } from "../../team/team.js";
import { deriveTaskTitle } from "../brief.js";
import {
	extractUnitTrailers,
	inspectDepartmentDeliveryUnits,
	type DepartmentDeliveryReport,
	type DepartmentDeliveryUnit,
} from "../dept-unit-inspect.js";
import { isWriteNode } from "../graph-model.js";
import { ownNode, readWorkflowHistoryMap, readWorkflowLedgerStrict } from "../graph-store.js";
import type { GraphWorkflowHistoryRecord, GraphWorkflowRecord } from "../graph-types.js";
import { redactCommandSecrets } from "../report.js";
import type { RuntimeHost } from "../runtime-types.js";
import {
	readAllDiskVerifications,
	resolveDeliveryTreeProvenance,
	type DeliveryTreeProvenance,
} from "../tree-provenance.js";
import {
	canonicalDir,
	dirtyProjectFiles,
	ignoredArtifacts,
	inspectSnapshotDrift,
	inspectWorktreeDeliveryState,
	isDepartmentWorktree,
	isSnapshotWorktree,
	pendingGitState,
	resolveMergeTarget,
	shouldKeepWorktree,
	worktreeChangeState,
	type SnapshotMergeVerification,
	type WorktreeMergeStrategy,
	type WorktreeRecord,
} from "../worktree.js";
import { nodeIsNonReadOnlyManager } from "./context.js";

export interface MatchedVerifiedSnapshot {
	snapshotId: string;
	treeSha: string;
	mode: "squash" | "no-ff" | "linear";
	verification: SnapshotMergeVerification;
	provenance?: DeliveryTreeProvenance;
}

export interface DepartmentUpstreamBlocker {
	unitId: string;
	requires: string[];
}

export interface DepartmentDownstreamDependent {
	unitId: string;
	wfId?: string;
	title: string;
	dependsOn: string[];
}

export interface UnmergedChildDepartment {
	deptWorktreeId: string;
	department: string;
	unitIds: string[];
}

export interface OpenDescendantWorkflow {
	wfId: string;
	status: string;
	department?: string;
}

export interface FinishMergePlan {
	kind: "worktree" | "department" | "none";
	wfId: string;
	wfName?: string;
	status: GraphWorkflowRecord["status"];
	strategy: WorktreeMergeStrategy;
	targetDir?: string;
	baseBranch?: string;
	isNested: boolean;
	/** Present when `kind === "worktree"`. */
	worktree?: WorktreeRecord;
	/** Present when `kind === "department"`. */
	deptName?: string;
	deptWorktree?: WorktreeRecord;
	ownedWfIds?: string[];
	ownedUnits?: DepartmentDeliveryUnit[];
	alreadyLandedUnits?: DepartmentDeliveryUnit[];
	otherUnits?: DepartmentDeliveryUnit[];
	ambiguousUnits?: DepartmentDeliveryUnit[];
	upstreamBlockers?: DepartmentUpstreamBlocker[];
	downstreamDependents?: DepartmentDownstreamDependent[];
	openDescendantWfs?: OpenDescendantWorkflow[];
	unmergedChildDepts?: UnmergedChildDepartment[];
	report?: DepartmentDeliveryReport;
	/** True when `kind === "department"` and `ownedUnits` is empty because every owned unit already landed (or the branch has no unlanded commits). */
	alreadyUpToDate?: boolean;
	matchedSnapshot?: MatchedVerifiedSnapshot;
	blockedReasons: string[];
	blockedReasonsZh: string[];
	warnings: string[];
}

function addWorkflowNodeSeeds(wf: GraphWorkflowRecord, seeds: Set<string>): void {
	seeds.add(wf.id);
	for (const node of Object.values(wf.nodes)) {
		if (node.taskId) seeds.add(node.taskId);
		for (const hid of node.historyTaskIds ?? []) seeds.add(hid);
	}
	for (const round of wf.roundsHistory ?? []) {
		for (const ns of round.nodeSummary) {
			if (ns.taskId) seeds.add(ns.taskId);
			for (const hid of ns.historyTaskIds ?? []) seeds.add(hid);
		}
	}
}

function addHistoryNodeSeeds(hist: GraphWorkflowHistoryRecord, seeds: Set<string>): void {
	seeds.add(hist.id);
	for (const ns of hist.nodeSummary ?? []) {
		if (ns.taskId) seeds.add(ns.taskId);
		for (const hid of ns.historyTaskIds ?? []) seeds.add(hid);
	}
	for (const round of hist.roundsHistory ?? []) {
		for (const ns of round.nodeSummary) {
			if (ns.taskId) seeds.add(ns.taskId);
			for (const hid of ns.historyTaskIds ?? []) seeds.add(hid);
		}
	}
}

/** Resolve the standing department name and worktree record targeted by a workflow, if any. */
export function resolveDepartmentTargetForWorkflow(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
): { deptName: string; deptWorktree: WorktreeRecord } | undefined {
	if (wf.workspace?.kind === "department" && wf.workspace.worktreeId) {
		const wt = host.worktreeOf(wf.workspace.worktreeId);
		if (wt && isDepartmentWorktree(wt) && wt.department) {
			return { deptName: wt.department, deptWorktree: wt };
		}
	}
	const managerNode = wf.nodeOrder.map((id) => ownNode(wf, id)).find((n) => nodeIsNonReadOnlyManager(host, n));
	if (!managerNode) return undefined;
	const mgrMember = findMember(host.team, managerNode.assignedMember ?? managerNode.target ?? "");
	const deptName = mgrMember ? departmentOf(mgrMember) : undefined;
	if (!deptName) return undefined;
	const deptWt = host.departmentWorktreeOf(deptName);
	if (!deptWt || !isDepartmentWorktree(deptWt)) return undefined;
	return { deptName, deptWorktree: deptWt };
}

interface DescendantLineage {
	ownedWfIds: Set<string>;
	openDescendantWfs: OpenDescendantWorkflow[];
	childDeptWorktreeIds: Set<string>;
}

/**
 * Deterministically collect every descendant workflow ID spawned under `wf` across live workflows,
 * archived workflow history, and `tasks.json`.
 */
function collectWorkflowDescendantLineage(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
	liveWorkflows: Readonly<Record<string, GraphWorkflowRecord>>,
	wfHistory: ReadonlyMap<string, GraphWorkflowHistoryRecord>,
): DescendantLineage {
	const seeds = new Set<string>();
	const ownedWfIds = new Set<string>([wf.id]);
	const openDescendantWfs: OpenDescendantWorkflow[] = [];
	const openSeen = new Set<string>();
	const childDeptWorktreeIds = new Set<string>();

	addWorkflowNodeSeeds(wf, seeds);
	const rootDept = resolveDepartmentTargetForWorkflow(host, wf)?.deptWorktree.taskId;

	let progressed = true;
	while (progressed) {
		progressed = false;
		for (const cand of Object.values(liveWorkflows)) {
			if (ownedWfIds.has(cand.id)) continue;
			if (!cand.parentWfId || !seeds.has(cand.parentWfId)) continue;
			ownedWfIds.add(cand.id);
			addWorkflowNodeSeeds(cand, seeds);
			if (cand.status !== "completed" && cand.status !== "cancelled" && !openSeen.has(cand.id)) {
				openSeen.add(cand.id);
				const candDept = resolveDepartmentTargetForWorkflow(host, cand);
				openDescendantWfs.push({
					wfId: cand.id,
					status: cand.status,
					...(candDept ? { department: candDept.deptName } : {}),
				});
			}
			const candDeptWtId =
				cand.workspace?.kind === "department"
					? cand.workspace.worktreeId
					: resolveDepartmentTargetForWorkflow(host, cand)?.deptWorktree.taskId;
			if (candDeptWtId && candDeptWtId !== rootDept) {
				childDeptWorktreeIds.add(candDeptWtId);
			}
			progressed = true;
		}
		for (const hist of wfHistory.values()) {
			if (ownedWfIds.has(hist.id)) continue;
			if (!hist.parentWfId || !seeds.has(hist.parentWfId)) continue;
			ownedWfIds.add(hist.id);
			addHistoryNodeSeeds(hist, seeds);
			if (hist.workspace?.kind === "department" && hist.workspace.worktreeId && hist.workspace.worktreeId !== rootDept) {
				childDeptWorktreeIds.add(hist.workspace.worktreeId);
			}
			progressed = true;
		}
		for (const rec of host.assignedTasks.values()) {
			if (rec.parentTaskId && seeds.has(rec.parentTaskId)) {
				if (!seeds.has(rec.taskId)) {
					seeds.add(rec.taskId);
					progressed = true;
				}
				if (rec.workflowId && !ownedWfIds.has(rec.workflowId)) {
					ownedWfIds.add(rec.workflowId);
					seeds.add(rec.workflowId);
					progressed = true;
				}
			}
		}
	}

	return { ownedWfIds, openDescendantWfs, childDeptWorktreeIds };
}

/**
 * Discover a non-drifted integration snapshot (`snap-*`) that matches the exact target units/source
 * and has at least one passing verification attestation on its Git tree.
 */
function findMatchingVerifiedSnapshot(
	host: RuntimeHost,
	params:
		| {
				kind: "department";
				deptWt: WorktreeRecord;
				baseHead: string;
				deptHead: string;
				ownedUnits: readonly DepartmentDeliveryUnit[];
				otherUnitsCount: number;
		  }
		| {
				kind: "worktree";
				wt: WorktreeRecord;
		  },
): MatchedVerifiedSnapshot | undefined {
	const snapshots = host.worktreeList().filter((rec) => isSnapshotWorktree(rec) && Boolean(rec.snapshotMeta));
	if (snapshots.length === 0) return undefined;
	const ledgers = readAllDiskVerifications(host.paths.root);
	if (ledgers.length === 0) return undefined;

	let best: MatchedVerifiedSnapshot | undefined;
	let bestLatestAt = -1;

	for (const snap of snapshots) {
		const meta = snap.snapshotMeta;
		if (!meta?.treeSha || !snap.baseCommit) continue;
		const drift = inspectSnapshotDrift(snap, (id) => host.worktreeOf(id));
		if (!drift.exact) continue;

		let verification: SnapshotMergeVerification | undefined;
		if (params.kind === "department") {
			if (snap.baseCommit !== params.baseHead) continue;
			if (meta.mode === "linear") {
				if (meta.subjectId !== params.deptWt.taskId) continue;
				if (meta.inputs.length !== params.ownedUnits.length) continue;
				const exactMatch = params.ownedUnits.every(
					(u, idx) => meta.inputs[idx]?.id === u.unitId && meta.inputs[idx]?.commit === u.sha,
				);
				if (!exactMatch) continue;
				verification = {
					snapshotId: snap.taskId,
					expectedBaseCommit: snap.baseCommit,
					expectedFinalTreeSha: meta.treeSha,
					...(meta.subjectCommit ? { expectedSourceCommit: meta.subjectCommit } : {}),
					expectedUnitShas: meta.inputs.map((i) => ({ unitId: i.id, sha: i.commit })),
				};
			} else {
				if (params.otherUnitsCount > 0) continue;
				if (meta.inputs.length !== 1 || meta.inputs[0]?.id !== params.deptWt.taskId) continue;
				if (meta.inputs[0]?.treeOid) continue;
				if (meta.inputs[0]?.commit !== params.deptHead) continue;
				verification = {
					snapshotId: snap.taskId,
					expectedBaseCommit: snap.baseCommit,
					expectedFinalTreeSha: meta.treeSha,
					expectedSourceCommit: meta.inputs[0]!.commit,
				};
			}
		} else {
			if (meta.mode === "linear") continue;
			if (meta.inputs.length !== 1 || meta.inputs[0]?.id !== params.wt.taskId) continue;
			if (meta.inputs[0]?.treeOid) continue;
			verification = {
				snapshotId: snap.taskId,
				expectedBaseCommit: snap.baseCommit,
				expectedFinalTreeSha: meta.treeSha,
				expectedSourceCommit: meta.inputs[0]!.commit,
			};
		}

		const provenance = resolveDeliveryTreeProvenance({
			ordonRoot: host.paths.root,
			resultTree: meta.treeSha,
			subjectIds: [snap.taskId],
			ledgers,
		});
		if (provenance.freshness !== "current") continue;
		const passing = provenance.verifications.filter((v) => v.status === "pass");
		if (passing.length === 0) continue;
		const latestAt = passing.reduce((acc, v) => Math.max(acc, v.at), 0);
		if (latestAt > bestLatestAt) {
			bestLatestAt = latestAt;
			best = {
				snapshotId: snap.taskId,
				treeSha: meta.treeSha,
				mode: meta.mode,
				verification,
				provenance,
			};
		}
	}

	return best;
}

/**
 * Pure read-only planner shared by `finish_wf({ merge: true })` and `finish_wf({ ..., preview: true })`.
 */
export function resolveFinishMergePlan(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
	options?: { strategy?: WorktreeMergeStrategy },
): FinishMergePlan {
	const blockedReasons: string[] = [];
	const blockedReasonsZh: string[] = [];
	const warnings: string[] = [];

	// 1) Ordinary isolated pipeline worktree (`wt/<wfId>`).
	const wt = wf.worktreeId ? host.worktreeOf(wf.worktreeId) : undefined;
	if (wt && !isDepartmentWorktree(wt)) {
		const targetDir = wt.parentPath ?? wt.root;
		const isNested = canonicalDir(targetDir) !== canonicalDir(wt.root);
		const strategy: WorktreeMergeStrategy = options?.strategy ?? (isNested ? "no-ff" : "squash");
		if (!existsSync(wt.path)) {
			blockedReasons.push(
				`Pipeline worktree "${wt.taskId}" is missing on disk (${wt.path}) while its record is still tracked.`,
			);
			blockedReasonsZh.push(`流水线工作树 "${wt.taskId}" 磁盘目录缺失（${wt.path}），但记录仍存在。`);
		}
		const matchedSnapshot = existsSync(wt.path)
			? findMatchingVerifiedSnapshot(host, { kind: "worktree", wt })
			: undefined;
		return {
			kind: "worktree",
			wfId: wf.id,
			...(wf.name ? { wfName: wf.name } : {}),
			status: wf.status,
			strategy,
			targetDir,
			baseBranch: wt.base,
			isNested,
			worktree: wt,
			...(matchedSnapshot ? { matchedSnapshot } : {}),
			blockedReasons,
			blockedReasonsZh,
			warnings,
		};
	}

	// 2) Standing department main branch (`dept-*`, including nested departments).
	// Real finish_wf only attempts a department merge when no pipeline `worktreeId` is recorded; when the id is set
	// but its record vanished (the crash-recovery window), settlement archives without merging. Keep the shared planner
	// on kind "none" in that case instead of falling back to a manager node's dirty standing department.
	const deptTarget =
		wf.worktreeId && !wt ? undefined : resolveDepartmentTargetForWorkflow(host, wf);
	if (!deptTarget) {
		return {
			kind: "none",
			wfId: wf.id,
			...(wf.name ? { wfName: wf.name } : {}),
			status: wf.status,
			strategy: options?.strategy ?? "squash",
			isNested: false,
			blockedReasons,
			blockedReasonsZh,
			warnings,
		};
	}

	const { deptName, deptWorktree } = deptTarget;
	const resolvedTarget = resolveMergeTarget(deptWorktree, {
		...(options?.strategy ? { strategy: options.strategy } : {}),
	});
	if (!resolvedTarget.ok) {
		blockedReasons.push(resolvedTarget.reason);
		blockedReasonsZh.push(resolvedTarget.reasonZh);
		return {
			kind: "department",
			wfId: wf.id,
			...(wf.name ? { wfName: wf.name } : {}),
			status: wf.status,
			strategy: options?.strategy ?? "squash",
			isNested: false,
			deptName,
			deptWorktree,
			blockedReasons,
			blockedReasonsZh,
			warnings,
		};
	}

	const { targetDir, isNested } = resolvedTarget.plan;
	const liveWorkflows = readWorkflowLedgerStrict(host.paths).workflows;
	const wfHistory = readWorkflowHistoryMap(host.paths);
	const lineage = collectWorkflowDescendantLineage(host, wf, liveWorkflows, wfHistory);

	// Check 1: Department worktree must exist and have ZERO uncommitted changes or pending Git state (fail-closed).
	if (!existsSync(deptWorktree.path)) {
		blockedReasons.push(
			`Department worktree "${deptWorktree.taskId}" is missing on disk (${deptWorktree.path}).`,
		);
		blockedReasonsZh.push(`部门工作树 "${deptWorktree.taskId}" 磁盘目录缺失（${deptWorktree.path}）。`);
	} else {
		const deptPending = pendingGitState(deptWorktree.path);
		if (deptPending) {
			blockedReasons.push(
				`Department worktree ${deptWorktree.taskId} has an unfinished Git ${deptPending.kind}; resolve it before merging.`,
			);
			blockedReasonsZh.push(
				`部门工作树 ${deptWorktree.taskId} 存在未完成的 Git ${deptPending.kind}，请先处理后再合入。`,
			);
		} else {
			const deptDirty = dirtyProjectFiles(deptWorktree.path);
			if (!deptDirty.ok) {
				blockedReasons.push(
					`Cannot read working tree status of department worktree ${deptWorktree.taskId}; merge refused to protect uncommitted work.`,
				);
				blockedReasonsZh.push(
					`无法读取部门工作树 ${deptWorktree.taskId} 的工作区状态，为保护未提交改动已拒绝合入。`,
				);
			} else if (deptDirty.files.length > 0) {
				const count = deptDirty.files.length + deptDirty.more;
				const sample = deptDirty.files.slice(0, 5).join(", ");
				const moreSuffix = deptDirty.more > 0 ? ` (+${deptDirty.more} more)` : "";
				blockedReasons.push(
					`Department worktree ${deptWorktree.taskId} has uncommitted changes (${count} file(s): ${sample}${moreSuffix}). Commit or discard them in the department branch before merging.`,
				);
				blockedReasonsZh.push(
					`部门工作树 ${deptWorktree.taskId} 存在未提交改动（共 ${count} 个文件：${sample}${moreSuffix}）。请先在部门分支提交或清理后再合入。`,
				);
			}
		}
	}

	// Check 2: Open descendant workflows (e.g. still running or awaiting settlement inside this department or a child department).
	if (lineage.openDescendantWfs.length > 0) {
		const list = lineage.openDescendantWfs
			.map((c) => `${c.wfId}(${c.status}${c.department ? `, dept ${c.department}` : ""})`)
			.join(", ");
		blockedReasons.push(
			`Workflow ${wf.id} still has ${lineage.openDescendantWfs.length} open child workflow(s): ${list}. Settle or cancel them before merging ${wf.id}.`,
		);
		blockedReasonsZh.push(
			`工作流 ${wf.id} 仍有 ${lineage.openDescendantWfs.length} 个未结清的子工作流：${list}。请先收口或取消后再合入 ${wf.id}。`,
		);
	}

	// Check 3: Nested child departments must have merged their owned units into this department branch first.
	const unmergedChildDepts: UnmergedChildDepartment[] = [];
	const childDeptOwnedIds = new Set<string>();
	for (const childDeptId of lineage.childDeptWorktreeIds) {
		const childWt = host.worktreeOf(childDeptId);
		if (!childWt || !isDepartmentWorktree(childWt) || !childWt.department || !existsSync(childWt.path)) continue;
		const childTarget = resolveMergeTarget(childWt);
		if (!childTarget.ok) continue;
		const childReport = inspectDepartmentDeliveryUnits({
			targetDir: childTarget.plan.targetDir,
			deptRecord: childWt,
			departmentName: childWt.department,
			wfHistory,
		});
		if (!childReport.ok) continue;
		const unmerged = childReport.readyUnits.filter((u) => {
			const ids = [u.unitId, ...(u.wfId ? [u.wfId] : []), ...extractUnitTrailers(u.body)];
			return ids.some((id) => lineage.ownedWfIds.has(id));
		});
		if (unmerged.length > 0) {
			unmergedChildDepts.push({
				deptWorktreeId: childWt.taskId,
				department: childWt.department,
				unitIds: unmerged.map((u) => u.unitId),
			});
		} else {
			childDeptOwnedIds.add(childWt.taskId);
		}
	}
	if (unmergedChildDepts.length > 0) {
		const desc = unmergedChildDepts
			.map((c) => `${c.deptWorktreeId} (${c.unitIds.join(", ")})`)
			.join("; ");
		blockedReasons.push(
			`Nested sub-department(s) still have unmerged delivery units not yet landed into ${deptWorktree.taskId}: ${desc}. Merge them first.`,
		);
		blockedReasonsZh.push(
			`嵌套子部门仍有未合入 ${deptWorktree.taskId} 的交付单元：${desc}。请先完成子部门合入。`,
		);
	}

	// Inspect standing department delivery units relative to `targetDir`.
	const report = inspectDepartmentDeliveryUnits({
		targetDir,
		deptRecord: deptWorktree,
		departmentName: deptName,
		wfHistory,
	});
	if (!report.ok) {
		const err = report.error ?? "failed to inspect department delivery units";
		blockedReasons.push(`Failed to inspect department ${deptName} (${deptWorktree.taskId}): ${err}`);
		blockedReasonsZh.push(`检查部门 ${deptName}（${deptWorktree.taskId}）交付单元失败：${err}`);
		return {
			kind: "department",
			wfId: wf.id,
			...(wf.name ? { wfName: wf.name } : {}),
			status: wf.status,
			strategy: options?.strategy ?? (isNested ? "no-ff" : "squash"),
			targetDir,
			baseBranch: deptWorktree.base,
			isNested,
			deptName,
			deptWorktree,
			ownedWfIds: [...lineage.ownedWfIds],
			openDescendantWfs: lineage.openDescendantWfs,
			unmergedChildDepts,
			report,
			blockedReasons,
			blockedReasonsZh,
			warnings,
		};
	}

	// Identify other open workflows targeting this exact same department worktree (for ambiguity safety).
	const otherOpenWfsOnDept: string[] = [];
	for (const other of Object.values(liveWorkflows)) {
		if (other.id === wf.id || lineage.ownedWfIds.has(other.id)) continue;
		if (other.status === "completed" || other.status === "cancelled") continue;
		const otherTarget = resolveDepartmentTargetForWorkflow(host, other);
		if (otherTarget?.deptWorktree.taskId === deptWorktree.taskId) {
			otherOpenWfsOnDept.push(other.id);
		}
	}

	const unitWfIdsOf = (u: DepartmentDeliveryUnit): string[] => {
		const ids = [u.unitId, ...(u.wfId ? [u.wfId] : []), ...extractUnitTrailers(u.body)];
		return [...new Set(ids.filter((id) => id.startsWith("wf-")))];
	};

	const mixedUnits: Array<{ unit: DepartmentDeliveryUnit; foreignWfIds: string[] }> = [];
	const matchesOwned = (u: DepartmentDeliveryUnit): boolean => {
		const wfIds = unitWfIdsOf(u);
		if (wfIds.length > 0) {
			const hasOwned = wfIds.some((id) => lineage.ownedWfIds.has(id));
			const foreign = wfIds.filter((id) => !lineage.ownedWfIds.has(id));
			if (hasOwned && foreign.length > 0) {
				mixedUnits.push({ unit: u, foreignWfIds: foreign });
				return false;
			}
			return hasOwned;
		}
		const ids = [u.unitId, ...(u.wfId ? [u.wfId] : []), ...extractUnitTrailers(u.body)];
		// When a nested child department landed via legacy `--no-ff` (`Ordon-Unit: dept-child`), attribute it
		// only if no other open workflow shares this department branch.
		if (otherOpenWfsOnDept.length === 0 && ids.some((id) => childDeptOwnedIds.has(id))) return true;
		return false;
	};

	const ownedUnits: DepartmentDeliveryUnit[] = [];
	const otherUnits: DepartmentDeliveryUnit[] = [];
	const unattributedUnits: DepartmentDeliveryUnit[] = [];

	for (const unit of report.readyUnits) {
		if (matchesOwned(unit)) {
			ownedUnits.push(unit);
			continue;
		}
		const trailers = extractUnitTrailers(unit.body);
		if (unit.wfId || trailers.length > 0) {
			otherUnits.push(unit);
		} else {
			unattributedUnits.push(unit);
		}
	}

	if (mixedUnits.length > 0) {
		const desc = mixedUnits
			.map(({ unit, foreignWfIds }) => `${unit.shortSha} (mixes ${wf.id} with foreign ${foreignWfIds.join(", ")})`)
			.join("; ");
		const descZh = mixedUnits
			.map(({ unit, foreignWfIds }) => `${unit.shortSha}（混合了 ${wf.id} 与未归属的 ${foreignWfIds.join("、")}）`)
			.join("；");
		blockedReasons.push(
			`Department branch ${deptWorktree.taskId} contains mixed-trailer commit(s) combining owned and unowned workflows (${desc}); refusing to merge unaccepted sibling work into ${wf.id}.`,
		);
		blockedReasonsZh.push(
			`部门分支 ${deptWorktree.taskId} 存在混合多个 Ordon-Unit 的提交（${descZh}），拒绝在 ${wf.id} 中夹带未验收的兄弟工作流。`,
		);
	}

	const ambiguousUnits: DepartmentDeliveryUnit[] = [];
	if (unattributedUnits.length > 0) {
		if (otherOpenWfsOnDept.length === 0 && otherUnits.length === 0) {
			// Unambiguous single-workflow department branch: attribute direct commits cleanly to `wf`.
			ownedUnits.push(...unattributedUnits);
		} else {
			ambiguousUnits.push(...unattributedUnits);
			const shas = ambiguousUnits.map((u) => `${u.shortSha} ("${u.title}")`).join(", ");
			blockedReasons.push(
				`Department branch ${deptWorktree.taskId} has ${ambiguousUnits.length} unattributed commit(s) (${shas}) while other workflow(s) coexist on the same department; cannot prove ownership for ${wf.id}.`,
			);
			blockedReasonsZh.push(
				`部门分支 ${deptWorktree.taskId} 存在 ${ambiguousUnits.length} 个未归属提交（${shas}），且同部门还有其他工作流，无法确认是否属于 ${wf.id}。`,
			);
		}
	}

	const alreadyLandedUnits = report.landedUnits.filter((u) => matchesOwned(u));
	const ownedIdSet = new Set(ownedUnits.map((u) => u.unitId));

	// Check 4: Unknown base check on any owned unit (fail-closed).
	const unknownOwned = ownedUnits.find((u) => u.baseCheckStatus === "unknown");
	if (unknownOwned) {
		const reason = unknownOwned.baseCheckError ?? "base verification is unknown";
		blockedReasons.push(
			`Owned delivery unit ${unknownOwned.unitId} (${unknownOwned.shortSha}) has unknown base status: ${reason}.`,
		);
		blockedReasonsZh.push(
			`归属交付单元 ${unknownOwned.unitId}（${unknownOwned.shortSha}）的基线校验状态未知：${reason}。`,
		);
	}

	// Check 5: Upstream dependencies — owned units must NOT depend on unaccepted other units!
	const upstreamBlockers: DepartmentUpstreamBlocker[] = [];
	for (const unit of ownedUnits) {
		const missingDeps = unit.requires.filter((dep) => !ownedIdSet.has(dep));
		if (missingDeps.length > 0) {
			upstreamBlockers.push({ unitId: unit.unitId, requires: missingDeps });
		}
	}
	if (upstreamBlockers.length > 0) {
		const desc = upstreamBlockers.map((b) => `${b.unitId} requires ${b.requires.join(", ")}`).join("; ");
		blockedReasons.push(
			`Workflow ${wf.id} depends on unaccepted delivery unit(s) on ${deptWorktree.taskId}: ${desc}. Accept those prerequisite workflow(s) first, or merge them together via batch finish_wf({ items: [...], merge: true }) with prerequisite items ordered before dependent items (batch entries are processed sequentially, one by one against live state).`,
		);
		blockedReasonsZh.push(
			`工作流 ${wf.id} 依赖 ${deptWorktree.taskId} 上尚未验收的交付单元：${desc}。请先验收前置工作流，或通过批量 finish_wf({ items: [...], merge: true }) 一起合并：先处理前置工作流，再处理依赖它的工作流（批量按条目逐项顺序处理，每项基于当时最新状态判断）。`,
		);
	}

	// Record downstream dependents (informational — does not block merging `wf`).
	const downstreamDependents: DepartmentDownstreamDependent[] = [];
	for (const other of otherUnits) {
		const deps = other.requires.filter((dep) => ownedIdSet.has(dep));
		if (deps.length > 0) {
			downstreamDependents.push({
				unitId: other.unitId,
				...(other.wfId ? { wfId: other.wfId } : {}),
				title: other.title,
				dependsOn: deps,
			});
		}
	}

	// Determine effective strategy and forbid `no-ff` when other unaccepted units coexist on the branch.
	const strategy: WorktreeMergeStrategy =
		options?.strategy ?? (isNested ? (otherUnits.length === 0 ? "no-ff" : "linear") : "squash");
	if (strategy === "no-ff" && (otherUnits.length > 0 || ambiguousUnits.length > 0)) {
		const excluded = [...otherUnits, ...ambiguousUnits].map((u) => u.unitId).join(", ");
		blockedReasons.push(
			`Refused: strategy="no-ff" on department branch ${deptWorktree.taskId} would pull ${otherUnits.length + ambiguousUnits.length} unaccepted unit(s) (${excluded}) alongside ${wf.id}. Use strategy="squash" (default) or strategy="linear" to merge only ${wf.id}.`,
		);
		blockedReasonsZh.push(
			`拒绝：在部门分支 ${deptWorktree.taskId} 上使用 strategy="no-ff" 会一并带入 ${otherUnits.length + ambiguousUnits.length} 个未验收单元（${excluded}）。请改用 strategy="squash"（默认）或 strategy="linear" 仅合入 ${wf.id}。`,
		);
	}

	// Check 6: Zero owned ready units.
	let alreadyUpToDate = false;
	if (ownedUnits.length === 0) {
		if (alreadyLandedUnits.length > 0 || report.readyUnits.length === 0) {
			alreadyUpToDate = true;
		} else if (otherUnits.length > 0 && ambiguousUnits.length === 0) {
			const otherList = otherUnits.map((u) => u.unitId).join(", ");
			blockedReasons.push(
				`No unlanded delivery units on ${deptWorktree.taskId} are attributed to ${wf.id} (other unaccepted unit(s) on branch: ${otherList}). Inspect with worktree({ action: "show", id: "${deptWorktree.taskId}" }), or settle without merge: true if ${wf.id} has no code changes to land.`,
			);
			blockedReasonsZh.push(
				`${deptWorktree.taskId} 上没有归属于 ${wf.id} 的待合入单元（分支上其他未验收单元：${otherList}）。请用 worktree({ action: "show", id: "${deptWorktree.taskId}" }) 核对，或若无需合入代码请去掉 merge: true 直接结算。`,
			);
		}
	}

	// Auto-discover any matching verified integration snapshot (`snap-*`).
	const matchedSnapshot =
		ownedUnits.length > 0 && report.baseHead && report.deptHead
			? findMatchingVerifiedSnapshot(host, {
					kind: "department",
					deptWt: deptWorktree,
					baseHead: report.baseHead,
					deptHead: report.deptHead,
					ownedUnits,
					otherUnitsCount: otherUnits.length + ambiguousUnits.length,
				})
			: undefined;

	return {
		kind: "department",
		wfId: wf.id,
		...(wf.name ? { wfName: wf.name } : {}),
		status: wf.status,
		strategy,
		targetDir,
		baseBranch: report.baseBranch ?? deptWorktree.base,
		isNested,
		deptName,
		deptWorktree,
		ownedWfIds: [...lineage.ownedWfIds],
		ownedUnits,
		alreadyLandedUnits,
		otherUnits,
		ambiguousUnits,
		upstreamBlockers,
		downstreamDependents,
		openDescendantWfs: lineage.openDescendantWfs,
		unmergedChildDepts,
		report,
		...(alreadyUpToDate ? { alreadyUpToDate: true } : {}),
		...(matchedSnapshot ? { matchedSnapshot } : {}),
		blockedReasons,
		blockedReasonsZh,
		warnings,
	};
}

export interface NonMergeWorktreeBlocker {
	kind: "dirty" | "unknown" | "ignored-deliverables";
	/** Refusal sentence shared by the real settlement and its read-only preview (the real path prefixes "Refused: "). */
	en: string;
	zh: string;
}

/**
 * Shared fail-closed precondition check for settling an isolated pipeline worktree WITHOUT `merge: true`
 * (which drops the worktree and branch). Both `finish_wf` and its read-only preview call this so a preview
 * never reports READY for a scene the real settlement must refuse: dirty changes, an unknown Git probe, or
 * ignored deliverables that never entered a commit.
 */
export function inspectNonMergeWorktreeBlocker(
	wfId: string,
	wt: WorktreeRecord,
	options?: { dropIgnored?: boolean },
): NonMergeWorktreeBlocker | undefined {
	const changeState = worktreeChangeState(wt);
	if (changeState === "dirty") {
		// If a previous squash merge already landed all commits on target and kept the worktree ONLY for
		// ignored build outputs (`state === "landed"` + `blocker === "ignored_artifacts"`), `dropIgnored: true`
		// safely resolves the kept scene without losing any uncommitted/unmerged changes.
		if (options?.dropIgnored === true) {
			const delivery = inspectWorktreeDeliveryState(wt);
			if (delivery.state === "landed" && delivery.dirty === false) return undefined;
		}
		return {
			kind: "dirty",
			en: `workflow "${wfId}" still has unmerged changes in worktree ${wt.branch}. Pass merge: true to merge and settle, or outcome: "cancelled" to discard.`,
			zh: `工作流 "${wfId}" 在分支 ${wt.branch} 上仍有未合入的改动。请传 merge: true 合入并结算，或传 outcome: "cancelled" 丢弃。`,
		};
	}
	if (changeState === "unknown") {
		return {
			kind: "unknown",
			en: `cannot verify whether workflow "${wfId}" has unmerged changes in worktree ${wt.branch} (git status/HEAD probe failed); the worktree and branch are kept. Pass merge: true to merge and settle, or outcome: "cancelled" to discard.`,
			zh: `无法确认工作流 "${wfId}" 在工作树 ${wt.branch} 是否仍有未合入的改动（git status/HEAD 探测失败）；工作树与分支已保留。请传 merge: true 合入并结算，或传 outcome: "cancelled" 丢弃。`,
		};
	}
	if (options?.dropIgnored === true) return undefined;
	// Ignored deliverables are invisible to `git status --porcelain` and never enter a commit: dropping
	// the worktree here would silently delete them. Keep the scene and direct the operator to merge/cancel.
	return inspectMergeWorktreeIgnoreBlocker(wfId, wt);
}

export interface IgnoredDeliverablesListing {
	listedEn: string;
	listedZh: string;
}

/** Shared formatted listing of ignored deliverables under an isolated pipeline worktree, if any. */
export function inspectWorktreeIgnoredDeliverables(wt: WorktreeRecord): IgnoredDeliverablesListing | undefined {
	const ignored = ignoredArtifacts(wt.path);
	if (!shouldKeepWorktree(ignored)) return undefined;
	const shown = ignored.files.slice(0, 5);
	const listedEn = ignored.ok
		? shown.length > 0
			? ` (${shown.join(", ")}${ignored.more > 0 ? ` +${ignored.more} more` : ""})`
			: ""
		: " (ignored deliverables could not be verified)";
	const listedZh = ignored.ok
		? shown.length > 0
			? `（${shown.join("、")}${ignored.more > 0 ? ` 等 ${shown.length + ignored.more} 个` : ""}）`
			: ""
		: "（无法确认被忽略的交付文件）";
	return { listedEn, listedZh };
}

/**
 * Shared detection of ignored deliverables for an isolated pipeline worktree. On `merge: true` a merge
 * can still land yet keep the worktree for these files (finish_wf then refuses to archive as completed);
 * on a plain settle a drop would delete them. Both paths and the read-only preview share this check.
 */
export function inspectMergeWorktreeIgnoreBlocker(
	wfId: string,
	wt: WorktreeRecord,
): NonMergeWorktreeBlocker | undefined {
	const listing = inspectWorktreeIgnoredDeliverables(wt);
	if (!listing) return undefined;
	return {
		kind: "ignored-deliverables",
		en: `workflow "${wfId}" has ignored deliverables that never entered a commit${listing.listedEn} in worktree ${wt.branch}; the worktree and branch are kept. Pass dropIgnored: true if these are disposable build outputs (e.g. dist/), pass merge: true to merge and settle, or outcome: "cancelled" to discard.`,
		zh: `工作流 "${wfId}" 在工作树 ${wt.branch} 中有被忽略、从未进入提交的交付文件${listing.listedZh}；工作树与分支已保留。若这些只是临时构建产物（如 dist/），请传 dropIgnored: true 忽略并结单，或传 merge: true 合入并结算，或传 outcome: "cancelled" 丢弃。`,
	};
}

/** Build a clean default commit message for `finish_wf({ merge: true })` (works for both pipeline & department workflows). */
export function buildFinishMergeCommitMessage(
	wf: GraphWorkflowRecord,
	plan: Pick<FinishMergePlan, "kind" | "deptName" | "ownedUnits">,
	customMessage?: string,
): string {
	if (customMessage?.trim()) return redactCommandSecrets(customMessage.trim());
	const firstWrite = wf.nodeOrder.map((id) => ownNode(wf, id)).find((n) => n && isWriteNode(n));
	const firstAny = wf.nodeOrder.map((id) => ownNode(wf, id)).find((n) => Boolean(n));
	const derivedTitle = deriveTaskTitle(wf.name ?? firstWrite?.title ?? firstAny?.title, firstWrite?.goal ?? firstAny?.goal ?? wf.id);
	if (derivedTitle) {
		return redactCommandSecrets(
			/^(?:feat|fix|refactor|docs|test|chore|perf|ci|build)\b/i.test(derivedTitle)
				? `${derivedTitle} (${wf.id})`
				: plan.kind === "department" && plan.deptName
					? `ordon(${plan.deptName}): ${derivedTitle} (${wf.id})`
					: `ordon: ${derivedTitle} (${wf.id})`,
		);
	}
	return redactCommandSecrets(
		plan.kind === "department" && plan.deptName
			? `ordon(${plan.deptName}): merge ${wf.id}`
			: `ordon: merge ${wf.id}`,
	);
}
