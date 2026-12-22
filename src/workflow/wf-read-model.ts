/**
 * Pure, zero-FS, strip-types-safe read-model predicates shared by Host (`graph-engine.ts`,
 * `graph-query.ts`, `runtime-delivery.ts`) and Rack (`src/rack/member-tasks.ts`).
 *
 * Centralizes:
 * - Actor workflow ownership & visibility scope (`computeActorReadScope`), honoring sitting
 *   department inheritance (`ownerDepartment === ownerDept`) and Option A vacant-sub-department
 *   acting backstop (`actingVacantDepts.has(ownerDepartment)`).
 * - Live workflow step-row classification (`classifyWorkflowStepRow`) so terminal/superseded
 *   and auto-closing delivered steps never diverge across Host queues, JSON snapshots, and Rack.
 */

import {
	actingVacantDeptsOfActor,
	childDepartmentsLike,
	type CanonicalDept,
	type TeamLike,
} from "../team/dept-tree.ts";

const POOL_TARGET_PREFIX_RE = /^pool:\s*/i;

export interface WorkflowOwnerLike {
	owner: string;
	ownerDepartment?: string;
}

export interface WorkflowVisibilityLike extends WorkflowOwnerLike {
	nodes: Record<string, { target?: string; assignedMember?: string } | undefined>;
}

export interface ActorReadScope {
	actor: string;
	role: string;
	isBoss: boolean;
	isManager: boolean;
	ownerDept: string;
	actingVacantDepts: Set<string>;
	directChildDepts: CanonicalDept[];
	memberPools: Set<string>;
	canOwnWorkflow(wf: WorkflowOwnerLike): boolean;
	canViewWorkflow(wf: WorkflowVisibilityLike): boolean;
}

/** Collect all pool names containing `actor` (via `pool.members` or `member.pool`). */
export function poolsOfMemberLike(team: TeamLike, actor: string): Set<string> {
	const names = new Set<string>();
	if (!actor) return names;
	const memberPool = (team.members?.[actor]?.pool ?? "").trim();
	const pools = Array.isArray(team.pools) ? team.pools : [];
	for (const p of pools) {
		const name = typeof p?.name === "string" ? p.name.trim() : "";
		if (!name) continue;
		const members = Array.isArray(p.members) ? p.members : [];
		if (members.includes(actor) || memberPool === name) names.add(name);
	}
	return names;
}

/** Whether a workflow node references `actor` directly or via one of `actor`'s pools (`pool:` prefix allowed). */
export function nodeNamesActor(
	node: { assignedMember?: string; target?: string } | undefined,
	actor: string,
	memberPools: ReadonlySet<string>,
): boolean {
	if (!node) return false;
	if (node.assignedMember === actor) return true;
	const target = typeof node.target === "string" ? node.target.trim() : "";
	if (!target) return false;
	if (target === actor) return true;
	const poolName = POOL_TARGET_PREFIX_RE.test(target) ? target.replace(POOL_TARGET_PREFIX_RE, "").trim() : target;
	return Boolean(poolName) && memberPools.has(poolName);
}

/**
 * Compute an actor's canonical workflow ownership & visibility scope from any `TeamLike` roster.
 *
 * Option A vacancy semantics:
 * - `boss` owns all workflows.
 * - A sitting `manager` owns workflows where `wf.owner === actor`, where `wf.ownerDepartment` matches
 *   their own department (post-replacement inheritance), or where `wf.ownerDepartment` is a vacant
 *   descendant department they currently backstop (`actingVacantDepts`).
 * - Any participant (direct target, `assignedMember`, or member of a targeted pool) may view a workflow.
 */
export function computeActorReadScope(team: TeamLike, actor: string, explicitRole?: string): ActorReadScope {
	const isBoss = actor === "boss";
	const selfMeta = isBoss ? undefined : team.members?.[actor];
	const role = isBoss ? "boss" : (explicitRole ?? selfMeta?.role ?? "member");
	const isManager = role === "manager";
	const ownerDept = isBoss ? "" : (selfMeta?.department ?? "").trim();
	const actingVacantDepts = isManager ? actingVacantDeptsOfActor(team, actor, role) : new Set<string>();
	const directChildDepts = isBoss
		? childDepartmentsLike(team, "")
		: isManager && ownerDept
			? childDepartmentsLike(team, ownerDept)
			: [];
	const memberPools = isBoss ? new Set<string>() : poolsOfMemberLike(team, actor);

	const canOwnWorkflow = (wf: WorkflowOwnerLike): boolean => {
		if (isBoss) return true;
		if (!isManager) return false;
		if (wf.owner === actor) return true;
		const dept = (wf.ownerDepartment ?? "").trim();
		return Boolean(dept && (dept === ownerDept || actingVacantDepts.has(dept)));
	};

	const canViewWorkflow = (wf: WorkflowVisibilityLike): boolean => {
		if (canOwnWorkflow(wf)) return true;
		return Object.values(wf.nodes).some((node) => nodeNamesActor(node, actor, memberPools));
	};

	return {
		actor,
		role,
		isBoss,
		isManager,
		ownerDept,
		actingVacantDepts,
		directChildDepts,
		memberPools,
		canOwnWorkflow,
		canViewWorkflow,
	};
}

export interface WorkflowStepRowLike {
	taskId?: string;
	workflowId?: string;
	workflowNodeId?: string;
	state?: string;
	reportedDone?: boolean;
	metricStatus?: string;
	lastReportText?: string;
	reviewOf?: string;
}

export interface WorkflowStepLiveRef {
	status: string;
	nodes: Record<
		string,
		| {
				state?: string;
				taskId?: string;
				historyTaskIds?: readonly string[];
		  }
		| undefined
	>;
}

export interface WorkflowStepRowClassification {
	workflowTerminal: boolean;
	stepSuperseded: boolean;
	suppressedFromQueues: boolean;
	isFailedPending: boolean;
	autoClosing: boolean;
	workflowManagedInFlight: boolean;
}

/**
 * Classify a live `tasks.json` row belonging to a workflow (`rec.workflowId`) so Host delivery
 * queues, Host JSON snapshots, and Rack disk views agree on suppression, auto-close, and
 * in-flight workflow ownership.
 */
export function classifyWorkflowStepRow(
	rec: WorkflowStepRowLike,
	liveWf: WorkflowStepLiveRef | undefined,
	options?: { isWorkflowQuiescent?: boolean },
): WorkflowStepRowClassification {
	const wfId = typeof rec.workflowId === "string" ? rec.workflowId.trim() : "";
	const taskId = typeof rec.taskId === "string" ? rec.taskId.trim() : "";
	const wfNodeId = typeof rec.workflowNodeId === "string" ? rec.workflowNodeId.trim() : "";
	const state = rec.state ?? "active";
	const isFailedPending =
		state === "pending_review" &&
		(rec.metricStatus === "failed" ||
			(rec.reportedDone !== true &&
				typeof rec.lastReportText === "string" &&
				/^Failed:/i.test(rec.lastReportText.trim())));

	if (!wfId) {
		return {
			workflowTerminal: false,
			stepSuperseded: false,
			suppressedFromQueues: false,
			isFailedPending,
			autoClosing: false,
			workflowManagedInFlight: false,
		};
	}

	const node = liveWf && wfNodeId ? liveWf.nodes[wfNodeId] : undefined;
	const workflowTerminal =
		(liveWf !== undefined && (liveWf.status === "completed" || liveWf.status === "cancelled")) ||
		(!liveWf && rec.reportedDone === true);
	const stepSuperseded = Boolean(
		liveWf &&
			wfNodeId &&
			(!node ||
				(node.taskId !== undefined && node.taskId !== taskId) ||
				(taskId && node.historyTaskIds?.includes(taskId))),
	);
	const suppressedFromQueues =
		(workflowTerminal || stepSuperseded) && (state === "pending_review" || rec.reportedDone === true);
	const autoClosing = !suppressedFromQueues && state === "pending_review" && rec.reportedDone === true;
	const workflowManagedInFlight =
		!suppressedFromQueues &&
		state === "pending_review" &&
		Boolean(liveWf && liveWf.status === "running" && node && node.state !== "blocked" && !options?.isWorkflowQuiescent);

	return {
		workflowTerminal,
		stepSuperseded,
		suppressedFromQueues,
		isFailedPending,
		autoClosing,
		workflowManagedInFlight,
	};
}
