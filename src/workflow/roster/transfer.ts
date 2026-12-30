/**
 * Explicit, previewable, fail-closed management transfer (`dept({ action: "transfer", ... })`).
 *
 * Smoothly hands a set of in-flight members, live workflows (`running` / `awaiting_settlement` / `blocked`),
 * open step tasks, and attached pipeline worktrees (`wt/<wfId>`) from Boss (or a parent Manager) down
 * to a target department's sitting Manager — without rewriting Git commits, interrupting active turns,
 * or breaking the two-layer department merge boundary.
 *
 * Lock discipline: every Git ancestry probe and lazy `dept-*` worktree creation runs strictly OUTSIDE
 * `withStateLock`; the cross-ledger commit (`team.json` -> `worktree-index/*.json` -> `workflows.json`
 * -> `tasks.json`) runs inside one synchronous `withStateLock` with byte-level rollback on failure.
 */

import { existsSync } from "node:fs";
import { withStateLock } from "../../project/lock.js";
import { roleLabel } from "../../rack/rack-protocol.js";
import { authorize, locate } from "../../team/authz.js";
import {
	activeManagerOfDepartment,
	departmentBy,
	departmentOf,
	isDescendantDepartment,
	isSameOrDirectChildDepartment,
	moveInto,
} from "../../team/department.js";
import { poolBy } from "../../team/pool.js";
import { evaluateDispatchTargetPolicy } from "../../team/target-policy.js";
import { loadTeam, saveTeamNow } from "../../team/team.js";
import type { Member, Team } from "../../team/types.js";
import type { GraphNodeRecord, GraphWorkflowRecord } from "../graph-model.js";
import { mutateWorkflowLedger, ownWorkflow, readWorkflowLedgerStrict } from "../graph-store.js";
import { push as pushHandover, vacate as vacateDepartment } from "../handover.js";
import type { QueuedFollowUp } from "../followup-batch.js";
import type { RuntimeHost } from "../runtime-types.js";
import { isUserDirectDispatch } from "../user-origin.js";
import { computeActorReadScope } from "../wf-read-model.js";
import {
	isCommitAncestorOf,
	isDepartmentWorktree,
	isSnapshotWorktree,
	readWorktreeIndexRaw,
	restoreWorktreeIndexRaw,
	retargetWorktreeRecord,
	type WorktreeRecord,
} from "../worktree.js";
import { scheduleTemporaryDepartmentReleaseSweep } from "./temporary-release.js";

export interface DepartmentTransferRequest {
	department: string;
	members?: readonly string[];
	workflows?: readonly string[];
	preview?: boolean;
	actor?: string;
}

export interface DepartmentTransferPreview {
	targetDepartment: string;
	targetManager: string;
	targetManagerCodename: string;
	fromOwner: string;
	membersToMove: string[];
	membersAlreadyInDept: string[];
	/** Role changes incurred by moving sitting managers into another department (demoted to worker). */
	roleChanges: Array<{
		member: string;
		codename: string;
		fromRole: "manager";
		toRole: "worker";
	}>;
	/** Source departments that will become vacant because their sitting manager is being transferred out. */
	vacatedDepartments: Array<{
		department: string;
		manager: string;
		managerCodename: string;
		temporary: boolean;
	}>;
	workflows: Array<{
		id: string;
		status: GraphWorkflowRecord["status"];
		worktreeId?: string;
	}>;
	runningWorkflows: number;
	awaitingSettlement: number;
	blockedWorkflows: number;
	pendingDeliveries: number;
	attachedWorktrees: Array<{
		wfId: string;
		worktreeId: string;
		branch: string;
		baseCommit?: string;
		needsDeptInit: boolean;
		alreadyRetargeted: boolean;
	}>;
	/** Non-blocking advisory list of `awaiting_settlement` workflow nodes whose current target lies outside the target department (would need rebinding if the receiving manager later triggers round N+1 rework). */
	reworkRebindNotes: Array<{
		wfId: string;
		nodeId: string;
		target: string;
		reason: string;
	}>;
	targetDeptWorktreeId?: string;
	targetDeptWorktreeBranch?: string;
	unselectedMemberWorkflows: string[];
	conflicts: string[];
}

export interface DepartmentTransferResult {
	ok: boolean;
	preview?: boolean;
	department?: string;
	targetManager?: string;
	movedMembers?: string[];
	transferredWorkflows?: string[];
	retargetedWorktrees?: string[];
	conflicts?: string[];
	message: string;
}

export interface DepartmentTransferHooks {
	teamBindingMap(team: Team): Map<string, string>;
	teamRoleMap(team: Team): Map<string, string>;
	changedBindingNames(
		affectedDepartments: readonly string[],
		before: ReadonlyMap<string, string>,
		exclude?: readonly (string | undefined)[],
	): string[];
	syncRestructuredMembers(
		names: readonly string[],
		reasonFor: (member: Member) => string,
		beforeRoles?: ReadonlyMap<string, string>,
	): Promise<{ warnings: string[]; rebindFailed: Set<string> }>;
	refreshSubordinateBindings(names: readonly string[]): Promise<void>;
	deliverHandover(department: string): Promise<number>;
	drainManagerFollowUpsToHandover(managerName: string, deptName: string): void;
}

function isSameOrDescendantDept(team: Team, candidate: string, ancestor: string): boolean {
	return candidate === ancestor || isDescendantDepartment(team, candidate, ancestor);
}

function addNodeParticipantTarget(
	node: { target?: string; assignedMember?: string },
	members: Set<string>,
	pools: Set<string>,
): void {
	if (node.assignedMember) members.add(node.assignedMember);
	if (node.target) {
		if (node.target.startsWith("pool:")) {
			const poolName = node.target.slice("pool:".length).trim();
			if (poolName) pools.add(poolName);
		} else {
			members.add(node.target);
		}
	}
}

function collectWorkflowPendingParticipants(wf: GraphWorkflowRecord): {
	members: Set<string>;
	pools: Set<string>;
} {
	const members = new Set<string>();
	const pools = new Set<string>();
	for (const node of Object.values(wf.nodes)) {
		if (node.kind !== "agent") continue;
		// Already-completed historical nodes do not execute again unless re-entered via an active/waiting loop;
		// check any node that is running/waiting OR is the target of a back-edge from a running/waiting node!
		if (node.state === "running" || node.state === "waiting") {
			addNodeParticipantTarget(node, members, pools);
		}
	}
	// Back-edges from still-running/waiting nodes can re-enter an already-completed target node in this round:
	// verify that rework target's executor stays within the target department's authority too.
	for (const edge of wf.edges) {
		if (!edge.back) continue;
		const src = Object.hasOwn(wf.nodes, edge.from) ? wf.nodes[edge.from] : undefined;
		const dst = Object.hasOwn(wf.nodes, edge.to) ? wf.nodes[edge.to] : undefined;
		if (!src || !dst || dst.kind !== "agent") continue;
		if (src.state !== "running" && src.state !== "waiting") continue;
		addNodeParticipantTarget(dst, members, pools);
	}
	return { members, pools };
}

function collectWaitingOrReenterableAgentNodes(
	wf: GraphWorkflowRecord,
): Array<{ nodeId: string; node: GraphNodeRecord }> {
	const ids = new Set<string>();
	for (const [nodeId, node] of Object.entries(wf.nodes)) {
		if (!Object.hasOwn(wf.nodes, nodeId) || !node) continue;
		if (node.kind !== "agent") continue;
		if (node.state === "waiting") ids.add(nodeId);
	}
	// Back-edges from still-running/waiting nodes can re-enter an already-completed target node in this round:
	// that node will be freshly dispatched by the workflow owner after the move, so check it too.
	for (const edge of wf.edges) {
		if (!edge.back) continue;
		const src = Object.hasOwn(wf.nodes, edge.from) ? wf.nodes[edge.from] : undefined;
		const dst = Object.hasOwn(wf.nodes, edge.to) ? wf.nodes[edge.to] : undefined;
		if (!src || !dst || dst.kind !== "agent") continue;
		if (src.state !== "running" && src.state !== "waiting") continue;
		ids.add(edge.to);
	}
	const out: Array<{ nodeId: string; node: GraphNodeRecord }> = [];
	for (const nodeId of ids) {
		const node = Object.hasOwn(wf.nodes, nodeId) ? wf.nodes[nodeId] : undefined;
		if (node && node.kind === "agent") out.push({ nodeId, node });
	}
	return out;
}

function workflowReferencesMember(wf: GraphWorkflowRecord, memberName: string): boolean {
	for (const node of Object.values(wf.nodes)) {
		if (node.kind !== "agent") continue;
		if (node.assignedMember === memberName || node.target === memberName) return true;
	}
	return false;
}

/**
 * Pure read-only preflight shared verbatim by `preview: true` and live `dept({ action: "transfer" })`.
 * Performs all authorization, participant scope, worktree lock, and Git baseline ancestry checks outside any lock.
 */
export function planDepartmentTransferForHost(
	host: RuntimeHost,
	request: DepartmentTransferRequest,
): DepartmentTransferPreview {
	const actor = request.actor ?? "boss";
	const team = host.reload();
	host.reloadAssignedTasks();
	const rawDept = request.department.trim();
	const conflicts: string[] = [];

	const actorMember = actor === "boss" ? undefined : team.members[actor];
	const actorDept = actorMember ? departmentOf(actorMember) : "";
	if (actor !== "boss") {
		const verdict = authorize(team, { from: actor, action: "dept" });
		if (!verdict.ok) {
			conflicts.push(verdict.reason ?? "No permission to transfer department ownership.");
		}
		if (!actorDept) {
			conflicts.push("Cannot determine your department; cannot transfer ownership.");
		}
	}

	const targetDept = rawDept ? departmentBy(team, rawDept) : undefined;
	const targetDeptName = targetDept?.name ?? rawDept;
	if (!rawDept || !targetDept) {
		conflicts.push(`Target department "${rawDept || "(empty)"}" does not exist.`);
	} else if (actor !== "boss") {
		if (targetDept.name === actorDept) {
			conflicts.push(`Cannot transfer from "${actorDept}" to itself; specify a direct child sub-department.`);
		} else if (!isSameOrDirectChildDepartment(team, targetDept.name, actorDept)) {
			conflicts.push(
				`Manager of "${actorDept}" can only transfer to a direct child sub-department ("${targetDept.name}" is outside scope).`,
			);
		}
	}

	const targetManagerName = targetDept ? (activeManagerOfDepartment(team, targetDept.name) ?? "") : "";
	const targetManagerMember = targetManagerName ? team.members[targetManagerName] : undefined;
	if (targetDept && (!targetManagerName || !targetManagerMember)) {
		conflicts.push(
			`Target department "${targetDept.name}" has no sitting manager (vacant or paused); appoint/resume a manager first.`,
		);
	}

	const memberTokens = [...new Set((request.members ?? []).map((m) => m.trim()).filter(Boolean))];
	const wfTokens = [...new Set((request.workflows ?? []).map((id) => id.trim()).filter(Boolean))];
	if (memberTokens.length === 0 && wfTokens.length === 0) {
		conflicts.push("Specify at least one member in members or one workflow in workflows to transfer.");
	}

	// 1) Validate members to move into `targetDept`.
	const membersToMove: string[] = [];
	const membersAlreadyInDept: string[] = [];
	const resolvedMoveSet = new Set<string>();
	for (const token of memberTokens) {
		const member = locate(team, token);
		if (!member) {
			conflicts.push(`Member "${token}" not found.`);
			continue;
		}
		if (member.name === "boss" || member.role === "boss") {
			conflicts.push("Boss cannot be transferred into a department.");
			continue;
		}
		if (resolvedMoveSet.has(member.name)) continue;
		if (actor !== "boss") {
			if (member.name === actor) {
				conflicts.push("You cannot transfer yourself into a sub-department.");
				continue;
			}
			if (member.role === "manager") {
				conflicts.push(`"${member.codename}" (${member.name}) is a department manager; use dept({ action: "lead" }) instead.`);
				continue;
			}
			const curDept = departmentOf(member);
			if (!curDept || !isSameOrDirectChildDepartment(team, curDept, actorDept)) {
				conflicts.push(`Member "${member.codename}" (${member.name}) is outside "${actorDept}" scope.`);
				continue;
			}
		}
		if (targetDept?.temporary === true && member.temporary !== true) {
			conflicts.push(
				`Temporary department "${targetDept.name}" cannot receive non-temporary member "${member.codename}" (${member.name}).`,
			);
			continue;
		}
		if (member.pool) {
			const p = poolBy(team, member.pool);
			if (p && p.department !== (targetDept?.name ?? "")) {
				conflicts.push(
					`Member "${member.codename}" (${member.name}) belongs to pool "${p.name}" (${p.department || "boss-direct"}); remove them from the pool before moving into "${targetDeptName}".`,
				);
				continue;
			}
		}
		resolvedMoveSet.add(member.name);
		if (targetDept && departmentOf(member) === targetDept.name) {
			membersAlreadyInDept.push(member.name);
		} else {
			membersToMove.push(member.name);
		}
	}

	// Helper: will `memberName` be inside `targetDept` (or its descendant sub-departments) after `membersToMove` lands?
	const willBeInsideTargetDept = (memberName: string): boolean => {
		if (!targetDept) return false;
		if (resolvedMoveSet.has(memberName)) return true;
		const m = team.members[memberName];
		if (!m) return false;
		const d = departmentOf(m);
		return Boolean(d && isSameOrDescendantDept(team, d, targetDept.name));
	};

	// 2) Read live workflow ledger (strict fail-closed).
	let liveWorkflows: Record<string, GraphWorkflowRecord> = {};
	try {
		liveWorkflows = readWorkflowLedgerStrict(host.paths).workflows;
	} catch (error) {
		conflicts.push(`Workflow ledger unreadable: ${(error as Error).message}`);
	}
	const actorScope = computeActorReadScope(team, actor, actor === "boss" ? "boss" : actorMember?.role);

	// 3) Inspect existing target department worktree + active snapshot/bg_task locks.
	const targetDeptWt = targetDept ? host.worktrees.departmentWorktreeOf(targetDept.name) : undefined;
	const allWorktrees = host.worktreeList();
	const activeSnapshotsByInput = new Map<string, string[]>();
	for (const wt of allWorktrees) {
		if (!isSnapshotWorktree(wt) || !wt.snapshotMeta?.inputs?.length) continue;
		for (const inp of wt.snapshotMeta.inputs) {
			const list = activeSnapshotsByInput.get(inp.id) ?? [];
			list.push(wt.taskId);
			activeSnapshotsByInput.set(inp.id, list);
		}
	}
	const runningBgTaskIds = new Set(host.runningBgTaskIdsOf(actor));
	const activeBgByTarget = new Map<string, string[]>();
	for (const bg of host.recentBgTasksOf(actor, 32)) {
		if (bg.status !== "running" || !runningBgTaskIds.has(bg.id)) continue;
		const target = bg.taskId?.trim();
		if (!target) continue;
		const list = activeBgByTarget.get(target) ?? [];
		list.push(bg.id);
		activeBgByTarget.set(target, list);
	}

	// Build the post-transfer projected team once so `awaiting_settlement` rework target checks reflect
	// exact post-move member roles/departments, vacated source managers, and pool memberships.
	const projectedTeam = targetDept
		? (() => {
				const projectedMembers: Record<
					string,
					{ name?: string; codename?: string; role?: string; department?: string; pool?: string }
				> = {};
				for (const [mName, m] of Object.entries(team.members)) {
					if (!Object.hasOwn(team.members, mName) || !m) continue;
					const moved = resolvedMoveSet.has(mName);
					const nextDept = moved ? targetDept.name : m.department;
					const deptChanged = moved && departmentOf(m) !== targetDept.name;
					projectedMembers[mName] = {
						name: m.name,
						codename: m.codename,
						role: deptChanged && m.role === "manager" ? "worker" : m.role,
						department: nextDept,
						...(!deptChanged && m.pool ? { pool: m.pool } : {}),
					};
				}
				const projectedDepartments = team.departments.map((d) => {
					const mgr = d.manager?.trim() ?? "";
					const vacated = Boolean(mgr && resolvedMoveSet.has(mgr) && d.name !== targetDept.name);
					return {
						name: d.name,
						parent: d.parent,
						manager: vacated ? "" : d.manager,
						temporary: d.temporary,
					};
				});
				const projectedPools = (team.pools ?? []).map((p) => {
					const pDept = (p.department ?? "").trim();
					const remainingMembers = p.members.filter(
						(mName) => !(resolvedMoveSet.has(mName) && pDept !== targetDept.name),
					);
					return {
						name: p.name,
						role: p.role,
						department: p.department,
						temporary: p.temporary,
						members: remainingMembers,
					};
				});
				return {
					members: projectedMembers,
					departments: projectedDepartments,
					pools: projectedPools,
				};
			})()
		: undefined;

	const workflows: DepartmentTransferPreview["workflows"] = [];
	const attachedWorktrees: DepartmentTransferPreview["attachedWorktrees"] = [];
	const reworkRebindNotes: DepartmentTransferPreview["reworkRebindNotes"] = [];
	const selectedWfIds = new Set<string>();
	let runningWorkflows = 0;
	let awaitingSettlement = 0;
	let blockedWorkflows = 0;

	for (const wfId of wfTokens) {
		const wf = ownWorkflow({ workflows: liveWorkflows }, wfId);
		if (!wf) {
			conflicts.push(`Live workflow "${wfId}" not found (already archived or unknown; archived history stays immutable).`);
			continue;
		}
		if (!actorScope.isDirectlyOwnedWorkflow(wf)) {
			conflicts.push(
				`Workflow "${wfId}" is owned by ${wf.owner}${wf.ownerDepartment ? ` (${wf.ownerDepartment})` : ""}, not directly owned by ${actor}.`,
			);
			continue;
		}
		if (wf.status !== "running" && wf.status !== "awaiting_settlement" && wf.status !== "blocked") {
			conflicts.push(`Workflow "${wfId}" is in terminal status "${wf.status}" and cannot be transferred.`);
			continue;
		}
		if (targetDept && wf.ownerDepartment === targetDept.name && wf.owner === targetManagerName) {
			conflicts.push(`Workflow "${wfId}" is already owned by ${targetManagerName} in "${targetDept.name}".`);
			continue;
		}

		// Verify all active/waiting/re-enterable participants stay inside targetDept authority after the move.
		if (targetDept) {
			const participants = collectWorkflowPendingParticipants(wf);
			for (const memberName of participants.members) {
				if (memberName === targetManagerName) continue;
				if (!willBeInsideTargetDept(memberName)) {
					const m = team.members[memberName];
					const curDept = m ? departmentOf(m) || "boss-direct" : "unknown";
					conflicts.push(
						`Workflow "${wfId}" has active/waiting participant "${memberName}" (${curDept}) outside "${targetDept.name}" — include "${memberName}" in members or rebind via update_wf first.`,
					);
				}
			}
			for (const poolName of participants.pools) {
				const p = poolBy(team, poolName);
				const pDept = (p?.department ?? "").trim();
				if (!p || !pDept || !isSameOrDescendantDept(team, pDept, targetDept.name)) {
					conflicts.push(
						`Workflow "${wfId}" references pool "${poolName}" (${pDept || "boss-direct"}) outside "${targetDept.name}".`,
					);
				}
			}

			// A running workflow's still-waiting or back-edge-re-enterable nodes will later be dispatched with the
			// workflow owner (now the receiving manager) as assigner. Refuse the transfer if that manager cannot
			// dispatch to such a target after the move — most notably its own node, which would self-dispatch and
			// bypass the direct-command self-target refusal — until the node is rebound.
			if (wf.status === "running" && targetManagerName && projectedTeam) {
				for (const { nodeId, node } of collectWaitingOrReenterableAgentNodes(wf)) {
					const rawTarget = node.target?.trim();
					if (!rawTarget) continue;
					const verdict = evaluateDispatchTargetPolicy(projectedTeam, {
						actor: targetManagerName,
						ownerDepartment: targetDept.name,
						rawTarget,
						overrideManager: false,
					});
					if (verdict.ok) continue;
					conflicts.push(
						`Workflow "${wfId}" node "${nodeId}" targets "${rawTarget}" which receiving manager ${targetManagerName} cannot dispatch after transfer (${verdict.message}) — rebind via update_wf or move the target before transferring.`,
					);
				}
			}

			// For already-returned `awaiting_settlement` or `blocked` workflows, transferring is valid without moving
			// historical workers; evaluate round N+1 rework dispatchability strictly via the shared target policy
			// against the post-transfer projected team so preview and live `create_wf({ wfId })` agree 100%.
			if (
				(wf.status === "awaiting_settlement" || wf.status === "blocked") &&
				targetManagerName &&
				projectedTeam
			) {
				for (const nodeId of wf.nodeOrder) {
					const node = wf.nodes[nodeId];
					if (!node || node.kind !== "agent") continue;
					const rawTarget = node.target?.trim();
					if (!rawTarget) continue;
					const verdict = evaluateDispatchTargetPolicy(projectedTeam, {
						actor: targetManagerName,
						ownerDepartment: targetDept.name,
						rawTarget,
						overrideManager: false,
					});
					if (!verdict.ok) {
						reworkRebindNotes.push({
							wfId: wf.id,
							nodeId,
							target: rawTarget,
							reason: verdict.message,
						});
					}
				}
			}
		}

		// Inspect attached pipeline worktree if present.
		const wt = wf.worktreeId ? host.worktreeOf(wf.worktreeId) : undefined;
		if (wt && !isDepartmentWorktree(wt)) {
			const snapHolders = activeSnapshotsByInput.get(wt.taskId) ?? [];
			if (snapHolders.length > 0) {
				conflicts.push(
					`Worktree "${wt.taskId}" for ${wfId} is referenced by active integration snapshot(s) (${snapHolders.join(", ")}); drop them first via worktree({ action: "drop" }).`,
				);
			}
			const bgHolders = activeBgByTarget.get(wt.taskId) ?? activeBgByTarget.get(wfId) ?? [];
			if (bgHolders.length > 0) {
				conflicts.push(
					`Worktree "${wt.taskId}" for ${wfId} has running bg_task(s) (${bgHolders.join(", ")}); wait for or cancel them first.`,
				);
			}
			const alreadyRetargeted = Boolean(
				targetDeptWt &&
					wt.parentTaskId === targetDeptWt.taskId &&
					wt.base === targetDeptWt.branch &&
					wt.department === targetDept?.name,
			);
			if (targetDept && targetDeptWt && !alreadyRetargeted) {
				if (!existsSync(targetDeptWt.path)) {
					conflicts.push(
						`Target department worktree "${targetDeptWt.taskId}" directory is missing at ${targetDeptWt.path}.`,
					);
				} else if (wt.baseCommit) {
					const anc = isCommitAncestorOf(wt.root, wt.baseCommit, targetDeptWt.branch);
					if (anc === "no") {
						conflicts.push(
							`Department branch "${targetDeptWt.branch}" (${targetDeptWt.taskId}) does not contain ${wfId}'s baseCommit ${wt.baseCommit.slice(0, 8)}; run worktree({ action: "sync", id: "${targetDeptWt.taskId}" }) first.`,
						);
					} else if (anc === "unknown") {
						conflicts.push(
							`Could not verify Git ancestry between ${wfId}'s baseCommit ${wt.baseCommit.slice(0, 8)} and "${targetDeptWt.branch}".`,
						);
					}
				}
			}
			attachedWorktrees.push({
				wfId: wf.id,
				worktreeId: wt.taskId,
				branch: wt.branch,
				...(wt.baseCommit ? { baseCommit: wt.baseCommit } : {}),
				needsDeptInit: Boolean(targetDept && !targetDeptWt),
				alreadyRetargeted,
			});
		}

		selectedWfIds.add(wf.id);
		workflows.push({
			id: wf.id,
			status: wf.status,
			...(wt && !isDepartmentWorktree(wt) ? { worktreeId: wt.taskId } : {}),
		});
		if (wf.status === "running") runningWorkflows += 1;
		else if (wf.status === "awaiting_settlement") awaitingSettlement += 1;
		else if (wf.status === "blocked") blockedWorkflows += 1;
	}

	// 4) Count pending deliveries among transferred workflows & moved members' standalone tasks,
	//    and detect any unselected live workflows owned by `actor` that still reference a moved member.
	let pendingDeliveries = awaitingSettlement;
	for (const rec of host.assignedTasks.values()) {
		if (rec.workflowId) continue;
		if (rec.state !== "pending_review") continue;
		if (rec.assigner !== actor || isUserDirectDispatch(rec)) continue;
		if (resolvedMoveSet.has(rec.target) && rec.target !== targetManagerName) {
			pendingDeliveries += 1;
		}
	}

	const roleChanges: DepartmentTransferPreview["roleChanges"] = [];
	const vacatedDepartments: DepartmentTransferPreview["vacatedDepartments"] = [];
	for (const memberName of membersToMove) {
		const m = team.members[memberName];
		if (!m) continue;
		if (m.role === "manager") {
			roleChanges.push({
				member: m.name,
				codename: m.codename,
				fromRole: "manager",
				toRole: "worker",
			});
		}
		const curDept = departmentOf(m);
		if (curDept && curDept !== targetDeptName) {
			const prevDeptRec = departmentBy(team, curDept);
			if (prevDeptRec && prevDeptRec.manager === m.name) {
				vacatedDepartments.push({
					department: curDept,
					manager: m.name,
					managerCodename: m.codename,
					temporary: prevDeptRec.temporary === true,
				});
			}
		}
	}

	const unselectedMemberWorkflows: string[] = [];
	if (membersToMove.length > 0) {
		for (const wf of Object.values(liveWorkflows)) {
			if (selectedWfIds.has(wf.id)) continue;
			if (!actorScope.isDirectlyOwnedWorkflow(wf)) continue;
			if (membersToMove.some((m) => workflowReferencesMember(wf, m))) {
				unselectedMemberWorkflows.push(`${wf.id} (${wf.status})`);
			}
		}
	}

	return {
		targetDepartment: targetDeptName,
		targetManager: targetManagerName,
		targetManagerCodename: targetManagerMember ? targetManagerMember.codename : targetManagerName,
		fromOwner: actor,
		membersToMove,
		membersAlreadyInDept,
		roleChanges,
		vacatedDepartments,
		workflows,
		runningWorkflows,
		awaitingSettlement,
		blockedWorkflows,
		pendingDeliveries,
		attachedWorktrees,
		reworkRebindNotes,
		...(targetDeptWt ? { targetDeptWorktreeId: targetDeptWt.taskId, targetDeptWorktreeBranch: targetDeptWt.branch } : {}),
		unselectedMemberWorkflows,
		conflicts,
	};
}

/** Render the crisp, objective `Management transfer` preview or summary card. */
export function formatDepartmentTransferPreview(
	plan: DepartmentTransferPreview,
	options: { preview: boolean },
): string {
	const row = (label: string, value: number): string => {
		const pad = Math.max(2, 24 - label.length);
		return `  ${label}${" ".repeat(pad)}${value}`;
	};
	const heading = options.preview
		? "Management transfer (preview — no changes applied)"
		: "Management transfer completed";
	const lines: string[] = [
		heading,
		"",
		row("Members", plan.membersToMove.length),
		row("Running workflows", plan.runningWorkflows),
		...(plan.awaitingSettlement > 0 ? [row("Awaiting settlement", plan.awaitingSettlement)] : []),
		...(plan.blockedWorkflows > 0 ? [row("Blocked workflows", plan.blockedWorkflows)] : []),
		row("Pending deliveries", plan.pendingDeliveries),
		row("Attached worktrees", plan.attachedWorktrees.length),
		"",
		"Ownership changes",
		`  ${plan.fromOwner} -> ${plan.targetDepartment} manager${plan.targetManager ? ` (${plan.targetManagerCodename}/${plan.targetManager})` : ""}`,
	];

	if (plan.membersToMove.length > 0) {
		lines.push(`  Members moved: ${plan.membersToMove.join(", ")}`);
	}
	if (plan.workflows.length > 0) {
		lines.push(`  Workflows: ${plan.workflows.map((w) => `${w.id} (${w.status})`).join(", ")}`);
	}

	if (plan.roleChanges.length > 0) {
		lines.push("", "Role changes");
		for (const rc of plan.roleChanges) {
			const label = rc.codename && rc.codename !== rc.member ? `${rc.member} (${rc.codename})` : rc.member;
			lines.push(`  ${label}: ${rc.fromRole} -> ${rc.toRole}`);
		}
	}

	if (plan.vacatedDepartments.length > 0) {
		lines.push("", "Vacated departments");
		for (const vd of plan.vacatedDepartments) {
			const mgrLabel =
				vd.managerCodename && vd.managerCodename !== vd.manager
					? `${vd.manager} (${vd.managerCodename})`
					: vd.manager;
			lines.push(`  ${vd.department}${vd.temporary ? " (temporary)" : ""}: ${mgrLabel} -> vacant`);
		}
	}

	lines.push("", "Workspace baseline");
	if (plan.attachedWorktrees.length === 0) {
		lines.push("  Unchanged (no pipeline worktrees attached)");
	} else {
		const needsInit = plan.attachedWorktrees.some((w) => w.needsDeptInit);
		const targetLabel = plan.targetDeptWorktreeId ?? `dept-${plan.targetDepartment}`;
		lines.push(
			needsInit
				? `  Unchanged (${plan.attachedWorktrees.length} worktree(s) retargeted to merge -> ${targetLabel}; initializes ${targetLabel} on commit)`
				: `  Unchanged (${plan.attachedWorktrees.length} worktree(s) retargeted to merge -> ${targetLabel})`,
		);
	}

	if (plan.reworkRebindNotes.length > 0) {
		lines.push("", "Rework targets requiring rebind");
		for (const note of plan.reworkRebindNotes) {
			lines.push(`  ${note.wfId}/${note.nodeId} -> ${note.target} (${note.reason})`);
		}
	}

	if (plan.unselectedMemberWorkflows.length > 0) {
		lines.push(
			"",
			`Unselected workflows staying with ${plan.fromOwner}`,
			`  ${plan.unselectedMemberWorkflows.join(", ")}`,
		);
	}

	lines.push("", "Conflicts");
	if (plan.conflicts.length === 0) {
		lines.push("  None");
	} else {
		for (const c of plan.conflicts) lines.push(`  - ${c}`);
	}

	return lines.join("\n");
}

/**
 * Execute (or preview) an explicit management transfer into a target department with a sitting Manager.
 * Runs all Git checks and lazy `dept-*` init outside `withStateLock`, commits across all four ledgers
 * inside one synchronous `withStateLock` with full reverse-order rollback on failure, then refreshes
 * member bindings and delivers the handoff notice + buffered receipts to the target Manager.
 */
export async function transferToDepartmentForHost(
	host: RuntimeHost,
	hooks: DepartmentTransferHooks,
	request: DepartmentTransferRequest,
): Promise<DepartmentTransferResult> {
	const actor = request.actor ?? "boss";
	const plan = planDepartmentTransferForHost(host, request);

	if (request.preview === true) {
		return {
			ok: plan.conflicts.length === 0,
			preview: true,
			department: plan.targetDepartment,
			...(plan.targetManager ? { targetManager: plan.targetManager } : {}),
			movedMembers: [...plan.membersToMove],
			transferredWorkflows: plan.workflows.map((w) => w.id),
			retargetedWorktrees: plan.attachedWorktrees.map((w) => w.worktreeId),
			conflicts: [...plan.conflicts],
			message: formatDepartmentTransferPreview(plan, { preview: true }),
		};
	}

	if (plan.conflicts.length > 0) {
		return {
			ok: false,
			department: plan.targetDepartment,
			...(plan.targetManager ? { targetManager: plan.targetManager } : {}),
			conflicts: [...plan.conflicts],
			message: `Transfer refused (${plan.conflicts.length} conflict${plan.conflicts.length === 1 ? "" : "s"}):\n${plan.conflicts.map((c) => `- ${c}`).join("\n")}`,
		};
	}

	if (plan.membersToMove.length === 0 && plan.workflows.length === 0) {
		return {
			ok: true,
			department: plan.targetDepartment,
			targetManager: plan.targetManager,
			movedMembers: [],
			transferredWorkflows: [],
			retargetedWorktrees: [],
			message: `Nothing to transfer: selected members are already in "${plan.targetDepartment}" and no workflows were specified.`,
		};
	}

	// Step 1 (outside lock): Lazily initialize target department worktree if any transferred workflow carries a pipeline worktree.
	let targetDeptWt: WorktreeRecord | undefined = host.worktrees.departmentWorktreeOf(plan.targetDepartment);
	if (plan.attachedWorktrees.length > 0 && !targetDeptWt) {
		const initRes = host.worktrees.ensureDepartmentWorktree(plan.targetDepartment, host.reload(), {
			owner: plan.targetManager,
			assigner: actor,
		});
		if (!initRes.ok) {
			return {
				ok: false,
				department: plan.targetDepartment,
				targetManager: plan.targetManager,
				message: `Transfer refused: could not initialize department worktree for "${plan.targetDepartment}": ${initRes.message}`,
			};
		}
		targetDeptWt = initRes.record;
		// Verify ancestry against the newly created department branch before entering the state lock.
		for (const att of plan.attachedWorktrees) {
			const wt = host.worktreeOf(att.worktreeId);
			if (wt?.baseCommit) {
				const anc = isCommitAncestorOf(wt.root, wt.baseCommit, targetDeptWt.branch);
				if (anc !== "yes") {
					return {
						ok: false,
						department: plan.targetDepartment,
						targetManager: plan.targetManager,
						message: `Transfer refused: newly initialized department branch "${targetDeptWt.branch}" does not contain ${att.wfId}'s baseCommit ${wt.baseCommit.slice(0, 8)} (${anc}).`,
					};
				}
			}
		}
	}

	// Step 2: Single synchronous `withStateLock` commit across team -> worktrees -> workflows -> tasks with atomic rollback.
	const now = Date.now();
	const beforeBindings = hooks.teamBindingMap(host.reload());
	const beforeRoles = hooks.teamRoleMap(host.reload());
	const vacatedManagers: Array<{ department: string; manager: string }> = [];
	const vacatedTempDepartments = new Set<string>();
	const movedMembers: string[] = [];
	const transferredWfIds: string[] = [];
	const retargetedWorktreeIds: string[] = [];
	const transferredTasks: Array<{ taskId: string; target: string; state: string; previousAssigner: string }> = [];

	let commitError: string | undefined;
	withStateLock(host.paths, () => {
		const diskTeam = loadTeam(host.paths);
		const targetDept = departmentBy(diskTeam, plan.targetDepartment);
		const targetMgr = targetDept ? diskTeam.members[activeManagerOfDepartment(diskTeam, targetDept.name) ?? ""] : undefined;
		if (!targetDept || !targetMgr) {
			commitError = `Target department "${plan.targetDepartment}" or its sitting manager changed concurrently; refresh and retry.`;
			return;
		}
		const wfLedger = readWorkflowLedgerStrict(host.paths);
		const actorScope = computeActorReadScope(
			diskTeam,
			actor,
			actor === "boss" ? "boss" : diskTeam.members[actor]?.role,
		);
		for (const item of plan.workflows) {
			const liveWf = ownWorkflow(wfLedger, item.id);
			if (
				!liveWf ||
				!actorScope.isDirectlyOwnedWorkflow(liveWf) ||
				(liveWf.status !== "running" && liveWf.status !== "awaiting_settlement" && liveWf.status !== "blocked")
			) {
				commitError = `Workflow "${item.id}" changed state concurrently; refresh with get_wf and retry.`;
				return;
			}
		}

		// Capture rollback snapshots before mutating any file.
		const teamSnapshot = structuredClone(diskTeam);
		const wfSnapshot = structuredClone(wfLedger);
		const liveWorktreesToRetarget: Array<{ wt: WorktreeRecord; rawSnap: { path: string; raw: string } | undefined }> = [];
		for (const att of plan.attachedWorktrees) {
			const wt = host.worktreeOf(att.worktreeId);
			if (!wt || isDepartmentWorktree(wt)) {
				commitError = `Worktree "${att.worktreeId}" disappeared concurrently; refresh and retry.`;
				return;
			}
			liveWorktreesToRetarget.push({ wt, rawSnap: readWorktreeIndexRaw(wt) });
		}
		const attemptedWorktreeSnapshots: Array<{ path: string; raw: string }> = [];
		const pendingAssignerRollbacks: Array<{
			taskId: string;
			assigner?: string;
			sender: string;
			assignerDepartment?: string;
			assignerGeneration?: number;
		}> = [];

		let wroteTeam = false;
		let wroteWorkflows = false;
		try {
			// A) Move members into target department in team.json.
			for (const memberName of plan.membersToMove) {
				const m = diskTeam.members[memberName];
				if (!m) continue;
				const curDept = departmentOf(m);
				if (curDept === targetDept.name) continue;
				const prevDeptRec = curDept ? departmentBy(diskTeam, curDept) : undefined;
				const wasHead = Boolean(prevDeptRec && prevDeptRec.manager === m.name);
				moveInto(diskTeam, targetDept, m, m.role === "manager" ? "worker" : undefined);
				if (wasHead && curDept) {
					vacatedManagers.push({ department: curDept, manager: m.name });
					if (prevDeptRec?.temporary === true) vacatedTempDepartments.add(curDept);
				}
				movedMembers.push(m.name);
			}
			if (movedMembers.length > 0) {
				saveTeamNow(host.paths, diskTeam);
				wroteTeam = true;
			}

			// B) Retarget attached pipeline worktrees in worktree-index/*.json (preserving baseCommit & Git history).
			// Record each snapshot BEFORE mutating so any mid-batch failure rolls back every prior retarget in reverse order.
			if (liveWorktreesToRetarget.length > 0 && targetDeptWt) {
				for (const { wt, rawSnap } of liveWorktreesToRetarget) {
					if (rawSnap) attemptedWorktreeSnapshots.push(rawSnap);
					const updated = retargetWorktreeRecord(
						wt,
						{
							department: targetDept.name,
							assigner: targetMgr.name,
							base: targetDeptWt.branch,
							parentPath: targetDeptWt.path,
							parentTaskId: targetDeptWt.taskId,
						},
						{ teamName: host.paths.teamName },
					);
					if (!updated) {
						throw new Error(`failed to retarget worktree index for "${wt.taskId}"`);
					}
					retargetedWorktreeIds.push(wt.taskId);
				}
			}

			// C) Transfer live workflow ownership in workflows.json.
			const wfIdSet = new Set<string>();
			if (plan.workflows.length > 0) {
				mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
					for (const item of plan.workflows) {
						const liveWf = ownWorkflow(ledger, item.id);
						if (!liveWf) {
							throw new Error(`workflow "${item.id}" disappeared during transfer`);
						}
						liveWf.owner = targetMgr.name;
						liveWf.ownerDepartment = targetDept.name;
						liveWf.activitySeq += 1;
						liveWf.updatedAt = now;
						wfIdSet.add(liveWf.id);
						transferredWfIds.push(liveWf.id);
						markDirty();
					}
				});
				wroteWorkflows = true;
			}

			// D) Rebind open workflow step tasks and moved members' standalone tasks in tasks.json + in-memory pending.
			const movedSet = new Set(movedMembers);
			const vacatedSet = new Set(vacatedManagers.map((v) => v.manager));
			const mgrGen = targetMgr.generation ?? 1;
			host.mutateAssignedTasks(
				(tasks, markDirty) => {
					for (const rec of tasks.values()) {
						if (rec.target === targetMgr.name) continue;
						const belongsToTransferredWf = Boolean(rec.workflowId && wfIdSet.has(rec.workflowId));
						const belongsToMovedStandalone =
							!rec.workflowId &&
							movedSet.has(rec.target) &&
							!isUserDirectDispatch(rec) &&
							(rec.assigner === actor || vacatedSet.has(rec.assigner));
						if (!belongsToTransferredWf && !belongsToMovedStandalone) continue;
						const previousAssigner = rec.assigner;
						if (
							rec.assigner === targetMgr.name &&
							rec.assignerDepartment === targetDept.name &&
							rec.assignerLabel === targetMgr.codename &&
							rec.assignerGeneration === mgrGen
						) {
							continue;
						}
						pendingAssignerRollbacks.push({
							taskId: rec.taskId,
							...(rec.assigner !== "boss" ? { assigner: rec.assigner } : {}),
							sender: rec.assignerLabel,
							...(rec.assignerDepartment !== undefined ? { assignerDepartment: rec.assignerDepartment } : {}),
							...(rec.assignerGeneration !== undefined ? { assignerGeneration: rec.assignerGeneration } : {}),
						});
						rec.assigner = targetMgr.name;
						rec.assignerLabel = targetMgr.codename;
						rec.assignerDepartment = targetDept.name;
						rec.assignerGeneration = mgrGen;
						if (rec.run) rec.run.sender = targetMgr.codename;
						host.rebindPendingAssigner(rec.taskId, {
							assigner: targetMgr.name,
							sender: targetMgr.codename,
							assignerDepartment: targetDept.name,
							assignerGeneration: mgrGen,
						});
						transferredTasks.push({
							taskId: rec.taskId,
							target: rec.target,
							state: rec.state,
							previousAssigner,
						});
						markDirty();
					}
				},
				{ strict: true },
			);
		} catch (error) {
			// Reverse-order compensating rollback inside the same state lock so no partial ownership split survives.
			for (const rb of pendingAssignerRollbacks) {
				host.rebindPendingAssigner(rb.taskId, {
					assigner: rb.assigner,
					sender: rb.sender,
					assignerDepartment: rb.assignerDepartment,
					assignerGeneration: rb.assignerGeneration,
				});
			}
			if (wroteWorkflows) {
				try {
					mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
						for (const id of Object.keys(ledger.workflows)) {
							delete ledger.workflows[id];
						}
						for (const [id, rec] of Object.entries(wfSnapshot.workflows)) {
							if (Object.hasOwn(wfSnapshot.workflows, id)) ledger.workflows[id] = rec;
						}
						markDirty();
					});
				} catch {
					// Best-effort rollback; doctor reconciler can also repair.
				}
			}
			for (let i = attemptedWorktreeSnapshots.length - 1; i >= 0; i -= 1) {
				try {
					restoreWorktreeIndexRaw(attemptedWorktreeSnapshots[i]!);
				} catch {
					// Best-effort rollback.
				}
			}
			if (wroteTeam) {
				try {
					saveTeamNow(host.paths, teamSnapshot);
				} catch {
					// Best-effort rollback.
				}
			}
			commitError = `Transfer rolled back due to persistence error: ${(error as Error).message}`;
		}
	});

	if (commitError) {
		host.reload();
		host.reloadAssignedTasks();
		return {
			ok: false,
			department: plan.targetDepartment,
			targetManager: plan.targetManager,
			message: commitError,
		};
	}

	// Step 3 (outside lock): Sync runtime state, drain buffered receipts/barriers, rebind moved members, notify Manager.
	host.reload();
	host.reloadAssignedTasks();
	for (const name of movedMembers) {
		host.usageTracker.reassignDepartment(name, plan.targetDepartment);
	}

	// Drain buffered followUps & waitBarriers for transferred workflow IDs & task IDs into target department handover book.
	const transferredNoticeIds = new Set<string>([
		...transferredWfIds,
		...transferredTasks.map((t) => t.taskId),
	]);
	const previousOwners = new Set<string>([
		actor,
		...transferredTasks.map((t) => t.previousAssigner),
	]);
	let drainedHandover = 0;
	for (const owner of previousOwners) {
		const flushed = host.followUpBatcher.flush(owner);
		if (flushed) {
			const keep: typeof flushed.items = [];
			for (const entry of flushed.items) {
				if (entry.taskId && transferredNoticeIds.has(entry.taskId)) {
					try {
						pushHandover(host.paths, plan.targetDepartment, {
							kind: entry.kind ?? "receipt",
							from: entry.from ?? "?",
							to: owner,
							taskId: entry.taskId,
							text: entry.text,
							...(entry.receiptVersion !== undefined ? { receiptVersion: entry.receiptVersion } : {}),
							...(entry.receiptsDone?.length ? { receiptsDone: [...entry.receiptsDone] } : {}),
							...(entry.guard ? { guard: entry.guard } : {}),
						});
						drainedHandover += 1;
					} catch {
						keep.push(entry);
					}
				} else {
					keep.push(entry);
				}
			}
			for (const entry of keep) {
				host.followUpBatcher.enqueue(owner, entry, { allowSteer: false });
			}
		}
	}
	for (const entry of host.waitBarriers.settle(transferredNoticeIds, "transferred")) {
		const taskId = entry.collected.at(-1)?.taskId ?? "";
		if (entry.owner === actor) {
			const isWaiting =
				entry.owner === "boss"
					? host.bossState === "waiting"
					: host.tracker.get(entry.owner)?.state === "waiting";
			if (!isWaiting) {
				const markers: QueuedFollowUp[] = [];
				for (const receipt of entry.collected) {
					if (receipt.taskId && receipt.receiptVersion !== undefined) {
						markers.push({ text: receipt.text, taskId: receipt.taskId, receiptVersion: receipt.receiptVersion });
					}
				}
				if (markers.length > 0) host.settleReceiptMarkers?.(markers);
				continue;
			}
		}
		host.deliverBarrierRelease(entry, taskId);
	}

	for (const vacated of vacatedManagers) {
		host.handoverWaitBarrier(vacated.manager, vacated.department);
		hooks.drainManagerFollowUpsToHandover(vacated.manager, vacated.department);
		try {
			vacateDepartment(host.paths, vacated.department, vacated.manager);
		} catch {
			// Best-effort vacancy registration.
		}
	}

	const warnings: string[] = [];
	if (movedMembers.length > 0) {
		const synced = await hooks.syncRestructuredMembers(
			movedMembers,
			(member) =>
				`You have been transferred into department "${plan.targetDepartment}" under manager ${plan.targetManagerCodename}(${plan.targetManager}) as ${roleLabel(member.role, "en")}`,
			beforeRoles,
		);
		warnings.push(...synced.warnings);
		await hooks.refreshSubordinateBindings(
			hooks.changedBindingNames(
				vacatedManagers.map((v) => v.department),
				beforeBindings,
				movedMembers,
			),
		);
	}

	await host.syncMemberContext(plan.targetManager, true).catch(() => {});
	const noticeParts: string[] = [
		`[ordon] Management transfer into department "${plan.targetDepartment}" from ${actor}:`,
	];
	if (movedMembers.length > 0) noticeParts.push(`members=${movedMembers.join(",")}`);
	if (transferredWfIds.length > 0) {
		noticeParts.push(
			`workflows=${plan.workflows.map((w) => `${w.id}(${w.status})`).join(",")}`,
		);
	}
	if (retargetedWorktreeIds.length > 0 && targetDeptWt) {
		noticeParts.push(`worktrees=${retargetedWorktreeIds.join(",")} -> merge into ${targetDeptWt.taskId}`);
	}
	noticeParts.push("Use get_wf to inspect and own settlement/rework/closure.");
	if (typeof host.pool.say === "function") {
		await host.pool.say(plan.targetManager, noticeParts.join(" "), { spawn: false }).catch(() => {});
	}
	if (drainedHandover > 0) {
		await hooks.deliverHandover(plan.targetDepartment);
	}

	if (actor !== "boss") host.markBossExternalStateChange();
	host.onChange();
	if (vacatedTempDepartments.size > 0) {
		scheduleTemporaryDepartmentReleaseSweep(host, actor, [...vacatedTempDepartments]);
	}

	const completedPlan: DepartmentTransferPreview = {
		...plan,
		membersToMove: movedMembers,
		...(targetDeptWt
			? { targetDeptWorktreeId: targetDeptWt.taskId, targetDeptWorktreeBranch: targetDeptWt.branch }
			: {}),
		attachedWorktrees: plan.attachedWorktrees.map((w) => ({ ...w, needsDeptInit: false })),
	};
	const warnSuffix = warnings.length > 0 ? `\n${warnings.join("\n")}` : "";
	return {
		ok: true,
		department: plan.targetDepartment,
		targetManager: plan.targetManager,
		movedMembers,
		transferredWorkflows: transferredWfIds,
		retargetedWorktrees: retargetedWorktreeIds,
		message: `${formatDepartmentTransferPreview(completedPlan, { preview: false })}${warnSuffix}`,
	};
}
