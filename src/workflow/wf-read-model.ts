/**
 * Pure, zero-FS, strip-types-safe read-model predicates shared by Host (`graph-engine.ts`,
 * `graph-query.ts`, `runtime-delivery.ts`) and Rack (`src/rack/member-tasks.ts`).
 *
 * Centralizes:
 * - Actor workflow ownership & visibility scope (`computeActorReadScope`), honoring sitting
 *   department inheritance (`ownerDepartment === ownerDept`) and Option A vacant-sub-department
 *   acting backstop (`actingVacantDepts.has(ownerDepartment)`).
 * - Manager task-delegation ownership (`managerOwnsDelegatedTask`), matching the same direct-assigner
 *   and acting-vacant department rules across Host wait barriers and Rack disk readers.
 * - Live workflow step-row classification (`classifyWorkflowStepRow`) so terminal/superseded
 *   and auto-closing delivered steps never diverge across Host queues, JSON snapshots, and Rack.
 */

import {
	actingSuperiorOfDepartmentLike,
	actingVacantDeptsOfActor,
	activeManagerOfDepartmentLike,
	childDepartmentsLike,
	normalizeDepts,
	type CanonicalDept,
	type TeamLike,
} from "../team/dept-tree.ts";

const POOL_TARGET_PREFIX_RE = /^pool:\s*/i;

export interface WorkflowOwnerLike {
	owner: string;
	ownerDepartment?: string;
}

export interface WorkflowVisibilityLike extends WorkflowOwnerLike {
	id?: string;
	parentWfId?: string;
	nodes: Record<string, { target?: string; assignedMember?: string } | undefined>;
}

export interface ArchivedWorkflowVisibilityLike extends WorkflowOwnerLike {
	id?: string;
	contributors?: readonly string[];
	nodeSummary?: ReadonlyArray<{ assignedMember?: string }>;
	topology?: { nodes?: Record<string, { target?: string }> };
}

const REFERENCED_WF_ID_RE = /\bwf-[a-z0-9][a-z0-9-]{2,}\b/gi;

/** Extract lowercased `wf-*` identifiers referenced in task prompts/titles/links for clean-room audit scoping. */
export function extractReferencedWfIds(texts: Iterable<string | undefined | null>): Set<string> {
	const ids = new Set<string>();
	for (const text of texts) {
		if (typeof text !== "string" || !text) continue;
		REFERENCED_WF_ID_RE.lastIndex = 0;
		for (const match of text.matchAll(REFERENCED_WF_ID_RE)) {
			ids.add(match[0].toLowerCase());
		}
	}
	return ids;
}

/**
 * Whether `dept` belongs to `ancestorDept`'s subtree:
 * - `ancestorDept === ""` (Boss root) covers root and every department;
 * - otherwise `dept === ancestorDept` or walking `parentDepartment` from `dept` reaches `ancestorDept`.
 */
export function isDeptInSubtree(team: TeamLike, dept: string, ancestorDept: string): boolean {
	const target = dept.trim();
	const ancestor = ancestorDept.trim();
	if (!ancestor) return true;
	if (!target) return false;
	if (target === ancestor) return true;
	const byName = new Map(normalizeDepts(team).map((d) => [d.name, d.parent]));
	const seen = new Set<string>([target]);
	let cur = byName.get(target) ?? "";
	while (cur) {
		if (cur === ancestor) return true;
		if (seen.has(cur)) break;
		seen.add(cur);
		cur = byName.get(cur) ?? "";
	}
	return false;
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
	/** Whether this actor directly coordinates `wf` (excludes sub-workflows owned by a sitting subordinate manager). */
	isDirectlyOwnedWorkflow(wf: WorkflowOwnerLike): boolean;
	canViewWorkflow(wf: WorkflowVisibilityLike): boolean;
	canViewArchivedWorkflow(wf: ArchivedWorkflowVisibilityLike): boolean;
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

export interface TaskOwnershipLike {
	target?: string;
	assigner?: string;
	assignerDepartment?: string;
}

/**
 * Whether a manager owns a delegated task: it dispatched the task itself, or the task's `assignerDepartment`
 * belongs to a vacant (sub-)department the manager currently backstops. Shared by Rack `isDelegatedDiskTask`
 * and Host wait ownership so both processes apply one rule (canonical trimmed keys).
 */
export function managerOwnsDelegatedTask(
	task: TaskOwnershipLike | undefined,
	manager: string,
	actingVacantDepts: ReadonlySet<string>,
): boolean {
	if (!task) return false;
	const target = typeof task.target === "string" ? task.target.trim() : "";
	if (target === manager) return false;
	const assigner = typeof task.assigner === "string" ? task.assigner.trim() : "";
	if (assigner === manager) return true;
	const dept = typeof task.assignerDepartment === "string" ? task.assignerDepartment.trim() : "";
	return Boolean(dept) && actingVacantDepts.has(dept);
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

/** Vacant departments whose acting superior is `boss` (no on-duty manager along their ancestor chain). */
function bossBackedVacantDepts(team: TeamLike): Set<string> {
	const out = new Set<string>();
	for (const dept of normalizeDepts(team)) {
		if (actingSuperiorOfDepartmentLike(team, dept.name) === "boss") out.add(dept.name);
	}
	return out;
}

/**
 * Resolve the single authoritative current effective owner for a workflow across Host and Rack:
 * - Boss-owned workflows stay `"boss"`;
 * - Department-owned workflows route to the department's sitting manager (post-replacement inheritance),
 *   or to its Option A acting superior while vacant;
 * - Falls back to `wf.owner` when still on the roster, otherwise `"boss"`.
 */
export function resolveWorkflowEffectiveActor(team: TeamLike, wf: WorkflowOwnerLike): string {
	if (wf.owner === "boss") return "boss";
	const ownerDept = (wf.ownerDepartment ?? "").trim();
	if (ownerDept) {
		const sitting = activeManagerOfDepartmentLike(team, ownerDept);
		if (sitting) return sitting;
		const acting = actingSuperiorOfDepartmentLike(team, ownerDept);
		if (acting) return acting;
	}
	const members = team.members ?? {};
	return wf.owner && Object.hasOwn(members, wf.owner) && members[wf.owner] ? wf.owner : "boss";
}

/**
 * Collect lowercased ancestor workflow IDs (`parentWfId` chain) for live workflows in which `actor`
 * directly participates, so a department worker/reviewer executing a child workflow (e.g. `wf-child`
 * with `parentWfId: "wf-parent"`) can inspect the parent workflow contract via `get_wf({ wfId })`.
 */
export function collectParticipantAncestorWfIds(
	workflows: Iterable<WorkflowVisibilityLike>,
	actor: string,
	memberPools: ReadonlySet<string>,
): Set<string> {
	const byId = new Map<string, WorkflowVisibilityLike>();
	const participating: WorkflowVisibilityLike[] = [];
	for (const wf of workflows) {
		const id = typeof wf.id === "string" ? wf.id.trim().toLowerCase() : "";
		if (id) byId.set(id, wf);
		if (Object.values(wf.nodes).some((node) => nodeNamesActor(node, actor, memberPools))) {
			participating.push(wf);
		}
	}
	const ancestors = new Set<string>();
	for (const wf of participating) {
		let curParent = typeof wf.parentWfId === "string" ? wf.parentWfId.trim().toLowerCase() : "";
		const visited = new Set<string>();
		while (curParent && !visited.has(curParent)) {
			visited.add(curParent);
			ancestors.add(curParent);
			const parentWf = byId.get(curParent);
			curParent = typeof parentWf?.parentWfId === "string" ? parentWf.parentWfId.trim().toLowerCase() : "";
		}
	}
	return ancestors;
}

/**
 * Compute an actor's canonical workflow ownership & visibility scope from any `TeamLike` roster.
 *
 * Option A vacancy semantics:
 * - `boss` owns all workflows and backstops vacant departments with no on-duty manager along their chain.
 * - A sitting `manager` owns workflows where `wf.owner === actor`, where `wf.ownerDepartment` matches
 *   their own department (post-replacement inheritance), or where `wf.ownerDepartment` is a vacant
 *   descendant department they currently backstop (`actingVacantDepts`).
 * - Any participant (direct target, `assignedMember`, or member of a targeted pool) may view a workflow
 *   and (unless running an `independent: true` clean-room task) its ancestor `parentWfId` workflow(s).
 */
export function computeActorReadScope(
	team: TeamLike,
	actor: string,
	explicitRole?: string,
	options?: {
		hasActiveIndependentTask?: boolean;
		referencedWfIds?: ReadonlySet<string>;
		liveWorkflows?: Iterable<WorkflowVisibilityLike>;
	},
): ActorReadScope {
	const isBoss = actor === "boss";
	const selfMeta = isBoss ? undefined : team.members?.[actor];
	const role = isBoss ? "boss" : (explicitRole ?? selfMeta?.role ?? "member");
	const isManager = role === "manager";
	const ownerDept = isBoss ? "" : (selfMeta?.department ?? "").trim();
	const actingVacantDepts = isBoss
		? bossBackedVacantDepts(team)
		: isManager
			? actingVacantDeptsOfActor(team, actor, role)
			: new Set<string>();
	const directChildDepts = isBoss
		? childDepartmentsLike(team, "")
		: isManager && ownerDept
			? childDepartmentsLike(team, ownerDept)
			: [];
	const memberPools = isBoss ? new Set<string>() : poolsOfMemberLike(team, actor);
	const ancestorWfIds =
		!isBoss && options?.hasActiveIndependentTask !== true && options?.liveWorkflows
			? collectParticipantAncestorWfIds(options.liveWorkflows, actor, memberPools)
			: undefined;

	const knownDeptNames = new Set(normalizeDepts(team).map((d) => d.name));

	const canOwnWorkflow = (wf: WorkflowOwnerLike): boolean => {
		if (isBoss) return true;
		if (!isManager) return false;
		if (wf.owner === actor) return true;
		const dept = (wf.ownerDepartment ?? "").trim();
		return Boolean(dept && (dept === ownerDept || actingVacantDepts.has(dept)));
	};

	const isDirectlyOwnedWorkflow = (wf: WorkflowOwnerLike): boolean => {
		if (!isBoss) return canOwnWorkflow(wf);
		if (wf.owner === "boss") return true;
		const dept = (wf.ownerDepartment ?? "").trim();
		if (!dept) return true;
		if (activeManagerOfDepartmentLike(team, dept)) return false;
		return !knownDeptNames.has(dept) || actingSuperiorOfDepartmentLike(team, dept) === "boss";
	};

	const canViewWorkflow = (wf: WorkflowVisibilityLike): boolean => {
		if (canOwnWorkflow(wf)) return true;
		if (Object.values(wf.nodes).some((node) => nodeNamesActor(node, actor, memberPools))) return true;
		const wfId = typeof wf.id === "string" ? wf.id.trim().toLowerCase() : "";
		return Boolean(wfId && ancestorWfIds?.has(wfId));
	};

	const canViewArchivedWorkflow = (wf: ArchivedWorkflowVisibilityLike): boolean => {
		if (canOwnWorkflow(wf)) return true;
		// Reviewers and explorers can read archived workflows within their direct superior's subtree
		// (Boss-direct covers root + child departments; department staff cover their own department + sub-departments,
		// never upward or across sibling departments). Active clean-room `independent: true` explorers remain isolated
		// except for archived workflow ids explicitly referenced in their task contract.
		if (role === "reviewer" || role === "explorer") {
			if (role === "explorer" && options?.hasActiveIndependentTask === true) {
				const wfId = typeof wf.id === "string" ? wf.id.trim().toLowerCase() : "";
				if (!wfId || !options.referencedWfIds?.has(wfId)) return false;
			}
			const dept = (wf.ownerDepartment ?? "").trim();
			return isDeptInSubtree(team, dept, ownerDept);
		}
		return false;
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
		isDirectlyOwnedWorkflow,
		canViewWorkflow,
		canViewArchivedWorkflow,
	};
}

/** Unified lookup outcome for both single (`wfId`) and batch (`wfIds`) workflow queries across Host and Rack. */
export type ResolvedVisibleWorkflow<TLive, TArchived> =
	| { kind: "live"; workflow: TLive }
	| { kind: "archived"; workflow: TArchived }
	| { kind: "out_of_scope"; id: string }
	| { kind: "not_found"; id: string };

/**
 * Single source of truth for resolving a workflow ID against live + archived records with actor visibility checks.
 * Used identically by `wfId` and `wfIds` on both Host (`graph-query.ts`) and Rack (`member-tasks.ts`).
 */
export function resolveVisibleWorkflow<
	TLive extends WorkflowVisibilityLike,
	TArchived extends ArchivedWorkflowVisibilityLike,
>(input: {
	id: string;
	actorScope: Pick<ActorReadScope, "canViewWorkflow" | "canViewArchivedWorkflow">;
	findLive: (id: string) => TLive | undefined;
	findArchived: (id: string) => TArchived | undefined;
}): ResolvedVisibleWorkflow<TLive, TArchived> {
	const live = input.findLive(input.id);
	if (live) {
		return input.actorScope.canViewWorkflow(live)
			? { kind: "live", workflow: live }
			: { kind: "out_of_scope", id: input.id };
	}
	const archived = input.findArchived(input.id);
	if (archived) {
		return input.actorScope.canViewArchivedWorkflow(archived)
			? { kind: "archived", workflow: archived }
			: { kind: "out_of_scope", id: input.id };
	}
	return { kind: "not_found", id: input.id };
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
	drainingTasks?: ReadonlyArray<{ taskId: string }>;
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
	const isDrainingLive = Boolean(
		liveWf &&
			liveWf.status === "running" &&
			taskId &&
			liveWf.drainingTasks?.some((d) => d.taskId === taskId),
	);
	if (isDrainingLive) {
		const delivered = state === "pending_review" || rec.reportedDone === true;
		return {
			workflowTerminal: false,
			stepSuperseded: delivered,
			suppressedFromQueues: delivered,
			isFailedPending,
			autoClosing: delivered,
			workflowManagedInFlight: !delivered,
		};
	}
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

export interface ParsedPauseState {
	teamPaused: boolean;
	pausedTalkMembers: Set<string>;
	pausedTasks: Array<{ taskId: string; target: string; generation: number }>;
}

/**
 * Parse a team's shared `pause-state.json` snapshot into member-level pause data usable by both Host
 * and Rack disk queries. Malformed or non-v1 snapshots degrade to unpaused.
 */
export function parsePauseStateJson(
	rawText: string | undefined,
	members: Readonly<Record<string, { generation?: number } | undefined>>,
): ParsedPauseState {
	const empty: ParsedPauseState = { teamPaused: false, pausedTalkMembers: new Set<string>(), pausedTasks: [] };
	if (rawText === undefined) return empty;
	try {
		const raw = JSON.parse(rawText) as {
			version?: unknown;
			paused?: unknown;
			tasks?: unknown;
			talkMembers?: unknown;
		};
		if (!raw || typeof raw !== "object" || raw.version !== 1) return empty;
		const pausedTalkMembers = new Set<string>();
		if (Array.isArray(raw.talkMembers)) {
			for (const entry of raw.talkMembers) {
				const name =
					typeof entry === "string"
						? entry
						: entry && typeof entry === "object" && typeof (entry as { name?: unknown }).name === "string"
							? (entry as { name: string }).name
							: "";
				if (name && members[name]) pausedTalkMembers.add(name);
			}
		}
		const pausedTasks: Array<{ taskId: string; target: string; generation: number }> = [];
		if (Array.isArray(raw.tasks)) {
			for (const item of raw.tasks) {
				if (!item || typeof item !== "object") continue;
				const t = item as { taskId?: unknown; target?: unknown; generation?: unknown };
				if (typeof t.taskId !== "string" || typeof t.target !== "string" || !members[t.target]) continue;
				const generation =
					typeof t.generation === "number" && Number.isFinite(t.generation) && t.generation >= 1
						? Math.floor(t.generation)
						: 1;
				pausedTasks.push({ taskId: t.taskId, target: t.target, generation });
			}
		}
		return {
			teamPaused: raw.paused === true,
			pausedTalkMembers,
			pausedTasks,
		};
	} catch {
		return empty;
	}
}

/**
 * Disk-side mirror of `OrdonRuntime.pausedTarget` using `pause-state.json`, live `status.json`, and
 * the open task id set from `tasks.json`.
 */
export function isMemberPausedFromDisk(
	pause: ParsedPauseState,
	memberName: string,
	memberGeneration: number | undefined,
	trackerState: string | undefined,
	openTaskIds: ReadonlySet<string>,
): boolean {
	if (pause.pausedTalkMembers.has(memberName)) return true;
	const generation =
		typeof memberGeneration === "number" && Number.isFinite(memberGeneration) && memberGeneration >= 1
			? Math.floor(memberGeneration)
			: 1;
	const hasMatchingTask = pause.pausedTasks.some(
		(task) => task.target === memberName && task.generation === generation,
	);
	if (!hasMatchingTask) return false;
	if (trackerState === "interrupted") return true;
	return pause.pausedTasks.some(
		(task) => task.target === memberName && task.generation === generation && openTaskIds.has(task.taskId),
	);
}

export interface MemberExecutionView {
	allocation: "assigned" | "available";
	execution: string;
	taskId?: string;
	activity?: string;
	silentMs?: number;
	paused?: boolean;
}

/**
 * Synthesize the canonical `Allocation × Execution` member status fields shared by Host
 * (`graph-query.ts`) and Rack (`src/rack/member-tasks.ts`).
 */
export function synthesizeMemberExecution(input: {
	allocatedTaskId?: string;
	trackerState?: string;
	trackerTaskId?: string;
	activityPhase?: string;
	lastEventAt?: number;
	now: number;
	paused?: boolean;
}): MemberExecutionView {
	const trackerState = input.trackerState ?? "idle";
	const allocation: "assigned" | "available" =
		input.allocatedTaskId || trackerState === "running" || trackerState === "stuck" ? "assigned" : "available";
	const execution = input.allocatedTaskId && trackerState === "idle" ? "starting" : trackerState;
	const displayTaskId = input.trackerTaskId ?? input.allocatedTaskId;
	const silentMs =
		typeof input.lastEventAt === "number" &&
		input.lastEventAt > 0 &&
		(trackerState === "running" || trackerState === "stuck")
			? Math.max(0, input.now - input.lastEventAt)
			: undefined;
	return {
		allocation,
		execution,
		...(displayTaskId ? { taskId: displayTaskId } : {}),
		...(input.activityPhase ? { activity: input.activityPhase } : {}),
		...(silentMs !== undefined ? { silentMs } : {}),
		...(input.paused ? { paused: true } : {}),
	};
}
