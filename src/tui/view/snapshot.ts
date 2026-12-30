import { basename } from "node:path";
import { departmentTreeOrder } from "../../team/department.js";
import type { Member, MemberPool, MemberStatus, Team } from "../../team/types.js";
import type { GateQueueEntryInfo } from "../../workflow/gate-queue.js";
import { planCounts, type TaskPlanSnapshot } from "../../workflow/task-plan.js";
import { redactCommandSecrets } from "../../workflow/report.js";
import type { ViewFeed } from "./feed.js";
import { type OrdonLanguage, fill, pickLang, TXT } from "./text.js";
import type {
	DepartmentView,
	MemberView,
	RecallView,
	ViewLink,
	ViewSnapshot,
	ViewTaskHistoryItem,
	ViewTaskItem,
} from "./types.js";
import { buildViewWorkflows, type RawWorkflows } from "./wf-snapshot.js";

/** Narrow interface for reading the visualization snapshot from the runtime (so unit tests can build a stub directly). */
export interface SnapshotSource {
	cwd: string;
	/** Actual runtime team root (rt.paths.root): artifact lookups use this instead of the active-team pointer so multi-session team switches never drift. */
	teamRoot?: string;
	team: Team;
	draftPhase?: string;
	currentTask?: string;
	bossActivePlan?(): { taskId: string; plan: TaskPlanSnapshot } | undefined;
	pendingApproval(): { members: readonly unknown[] } | undefined;
	statuses(): Map<string, MemberStatus>;
	handoverCounts(): Map<string, number>;
	recalls(): RecallView[];
	worktreeBranches(): Map<string, string>;
	pendingTasks(): Map<string, { target: string; text: string; assigner?: string }>;
	inFlightTasks?(worktreeBranches: ReadonlyMap<string, string>): ViewTaskItem[];
	taskHistory?(): ViewTaskHistoryItem[];
	/** Live workflow ledger + archived workflow records (the adapter caches by file mtime). */
	workflows?(): RawWorkflows;
	/** Live host GateQueue running/queued state per `wf:<wfId>:<nodeId>` key. */
	gateStates?(): ReadonlyMap<string, GateQueueEntryInfo>;
	waitingTargets?(): Map<string, string[]>;
	resolveMemberModel?(member: Member): { model?: string; thinkingLevel?: string };
	memberSessionPath?(name: string): string | undefined;
	reload(): void;
}

export interface SnapshotContext {
	inMode: boolean;
	bossCost: number;
	bossTokens: number;
	bossUsage?: import("../../team/types.js").MemberUsage;
	now?: number;
	/** UI language: decides assignee/direct-department waiting display text (defaults to en; zh reuses the legacy Chinese wording verbatim). */
	lang?: OrdonLanguage;
}

/** Gather the current team, departments, state, messages and pending approvals into an immutable view snapshot. */
export function buildViewSnapshot(
	source: SnapshotSource,
	feed: ViewFeed,
	ctx: SnapshotContext,
): ViewSnapshot {
	const now = ctx.now ?? Date.now();
	const lang = ctx.lang ?? "en";
	source.reload();
	const team = source.team;
	const statuses = source.statuses();
	const handovers = source.handoverCounts();
	const worktrees = source.worktreeBranches();
	const pendingTasks = source.pendingTasks();
	const rawInFlight = source.inFlightTasks?.(worktrees);
	// Key plans by taskId first: one member can have a queued T2 while running T1, and the target alone must not let the
	// queued task's plan overwrite the running one. `planByTarget` stays as a deterministic fallback only.
	const planById = new Map<string, TaskPlanSnapshot>();
	const planByTarget = new Map<string, TaskPlanSnapshot>();
	if (rawInFlight) {
		for (const item of rawInFlight) {
			if (!item.plan?.steps.length) continue;
			planById.set(item.taskId, item.plan);
			if (!planByTarget.has(item.target)) {
				planByTarget.set(item.target, item.plan);
			}
		}
	}
	const bossPlanRef = source.bossActivePlan?.();
	if (bossPlanRef?.plan?.steps.length && !planByTarget.has("boss")) {
		planByTarget.set("boss", bossPlanRef.plan);
	}

	// Cross-reference each member's in-flight task assigner and body, each manager's pending subordinate receipts, and the assign/waiting links.
	const taskByTarget = new Map<string, { taskId: string; text: string; assigner?: string }>();
	// Resolve by taskId first: with two open tasks for one target (running T1, queued T2), target-only lookup would show T2's
	// text for the T1 run. `taskByTarget` remains a fallback for targets with no status-reported taskId.
	const taskById = new Map<string, { taskId: string; text: string; assigner?: string }>();
	// A target can legitimately hold several open tasks. Active always wins over pending_review, regardless of ledger order;
	// pending_review is only a fallback when no active task exists.
	const activeByTarget = new Map<string, { taskId: string; text: string; assigner?: string }>();
	const reviewByTarget = new Map<string, { taskId: string; text: string; assigner?: string }>();
	for (const item of rawInFlight ?? []) {
		const ref = { taskId: item.taskId, text: item.text, assigner: item.assigner };
		taskById.set(item.taskId, ref);
		if (item.state === "active") {
			activeByTarget.set(item.target, ref);
		} else if (item.state === "pending_review") {
			reviewByTarget.set(item.target, ref);
		}
	}
	for (const [target, ref] of activeByTarget) taskByTarget.set(target, ref);
	for (const [target, ref] of reviewByTarget) {
		if (!taskByTarget.has(target)) taskByTarget.set(target, ref);
	}
	const waitingOn = new Map<string, string[]>();
	const pendingTargetsByOwner = new Map<string, Set<string>>();
	const assignLinks: ViewLink[] = [];
	const seenAssign = new Set<string>();
	for (const [taskId, job] of pendingTasks) {
		taskById.set(taskId, { taskId, text: job.text, assigner: job.assigner });
		if (!taskByTarget.has(job.target)) {
			taskByTarget.set(job.target, { taskId, text: job.text, assigner: job.assigner });
		}
		const owner = job.assigner || "boss";
		const list = waitingOn.get(owner) ?? [];
		list.push(`${taskId}:${team.members[job.target]?.codename ?? job.target}`);
		waitingOn.set(owner, list);
		const targetSet = pendingTargetsByOwner.get(owner) ?? new Set<string>();
		targetSet.add(job.target);
		pendingTargetsByOwner.set(owner, targetSet);

		const pairKey = `${owner}->${job.target}`;
		if (!seenAssign.has(pairKey) && team.members[job.target]) {
			seenAssign.add(pairKey);
			assignLinks.push({
				from: owner,
				to: job.target,
				department: team.members[job.target]?.department || undefined,
				taskId,
			});
		}
	}

	const rawWaitingMap = source.waitingTargets?.() ?? new Map<string, string[]>();
	const isKnownWaitingTarget = (id: string): boolean => id === "boss" || Boolean(team.members[id]);
	const waitingTargetsOf = (owner: string, isWaiting: boolean): string[] => {
		const explicit = rawWaitingMap.get(owner);
		// An explicit entry (including an empty list for bg-only/gate-only waits) is authoritative: never fall back to unrelated work.
		if (explicit !== undefined) return explicit.filter(isKnownWaitingTarget);
		if (!isWaiting) return [];
		const fallback = pendingTargetsByOwner.get(owner);
		if (fallback?.size) return [...fallback].filter(isKnownWaitingTarget);
		if (owner === "boss") {
			const active: string[] = [];
			for (const [name, st] of statuses) {
				if ((st.state === "running" || st.state === "waiting") && team.members[name]) active.push(name);
			}
			return active;
		}
		return [];
	};
	const waitingLinks: ViewLink[] = [];
	const seenWait = new Set<string>();
	const pushWaitLinks = (owner: string, targets: readonly string[]): void => {
		for (const target of targets) {
			const key = `${owner}->${target}`;
			if (seenWait.has(key) || owner === target) continue;
			seenWait.add(key);
			waitingLinks.push({
				from: owner,
				to: target,
				department: team.members[target]?.department || undefined,
			});
		}
	};

	const memberViewOf = (member: Member): MemberView => {
		const st = statuses.get(member.name);
		const activeTask = st?.taskId ? taskById.get(st.taskId) : taskByTarget.get(member.name);
		const taskId = st?.taskId ?? activeTask?.taskId;
		const wt = taskId ? worktrees.get(taskId) : undefined;
		const replies = waitingOn.get(member.name);
		const isWaiting = (st?.state ?? "idle") === "waiting";
		const waitTargets = waitingTargetsOf(member.name, isWaiting);
		if (isWaiting && waitTargets.length > 0) pushWaitLinks(member.name, waitTargets);
		const waitLabels = isWaiting
			? waitTargets.map((id) => team.members[id]?.codename || id)
			: undefined;
		const resolved = source.resolveMemberModel?.(member);
		const effectiveModel = st?.actualModel ?? resolved?.model ?? member.model;
		const effectiveThinking = st?.actualThinkingLevel ?? resolved?.thinkingLevel ?? member.thinkingLevel;
		const totalActiveMs = Math.max(st?.totalActiveMs ?? 0, member.totalActiveMs ?? 0);
		const memberPlan = taskId ? planById.get(taskId) : undefined;
		const counts = memberPlan ? planCounts(memberPlan) : undefined;
		const planTotal = st?.planTotal ?? counts?.total;
		const planDone = st?.planDone ?? counts?.done;
		return {
			name: member.name,
			codename: member.codename || member.name,
			role: member.role,
			department: member.department ?? "",
			state: st?.state ?? "idle",
			...(st?.currentTool ? { currentTool: st.currentTool } : {}),
			...(st?.lastText ? { lastText: st.lastText } : {}),
			...(st?.liveThinking ? { liveThinking: redactCommandSecrets(st.liveThinking) } : {}),
			...(st?.liveReply ? { liveReply: redactCommandSecrets(st.liveReply) } : {}),
			...(st?.recent ? { recent: st.recent.slice() } : {}),
			...(st?.preview?.text ? { preview: st.preview.text } : {}),
			...(taskId ? { taskId } : {}),
			...(activeTask?.text ? { taskText: activeTask.text } : {}),
			...(activeTask?.assigner ? { assigner: activeTask.assigner } : {}),
			...(replies?.length ? { pendingReplies: replies } : {}),
			...(waitLabels?.length ? { waitingOn: waitLabels } : {}),
			...(st?.note ? { note: st.note } : {}),
			...(st?.runStartedAt !== undefined ? { runStartedAt: st.runStartedAt } : {}),
			...(st?.waitStartedAt !== undefined ? { waitStartedAt: st.waitStartedAt } : {}),
			...(st?.priorRunMs && st.priorRunMs > 0 ? { priorRunMs: st.priorRunMs } : {}),
			...(totalActiveMs > 0 ? { totalActiveMs } : {}),
			lastEventAt: st?.lastEventAt ?? now,
			...(effectiveModel ? { model: effectiveModel } : {}),
			...(effectiveThinking ? { thinkingLevel: effectiveThinking } : {}),
			...(st?.modelFallback ? { modelFallback: true } : {}),
			...(member.usage ? { usage: member.usage } : {}),
			cost: member.cost ?? 0,
			...(wt ? { worktreeBranch: wt } : {}),
			...(memberPlan ? { plan: memberPlan } : {}),
			...(planTotal && planTotal > 0 ? { planDone: planDone ?? 0, planTotal } : {}),
			...(member.temporary ? { temporary: true } : {}),
			...(member.pool ? { pool: member.pool } : {}),
			activity: feed.activityOf(member.name, now),
		};
	};

	const allMembers = Object.values(team.members);
	const memberViewsByName = new Map<string, MemberView>();
	for (const member of allMembers) {
		memberViewsByName.set(member.name, memberViewOf(member));
	}

	const pools = team.pools ?? [];
	const poolQueuedByName = new Map<string, number>();
	for (const item of rawInFlight ?? []) {
		if (item.waitingPool && item.poolName) {
			poolQueuedByName.set(item.poolName, (poolQueuedByName.get(item.poolName) ?? 0) + 1);
		}
	}

	// Group pool members in each pool's declared `pool.members` order (plus defensive fallback on `member.pool`),
	// keeping them together in their own pool column instead of interleaving them with standalone department/direct members.
	const inPoolMembers = new Set<string>();
	const membersByPool = new Map<string, MemberView[]>();
	const poolsByDept = new Map<string, MemberPool[]>();
	for (const pool of pools) {
		const list: MemberView[] = [];
		for (const memberName of pool.members) {
			if (inPoolMembers.has(memberName)) continue;
			const mv = memberViewsByName.get(memberName);
			if (!mv) continue;
			inPoolMembers.add(memberName);
			list.push(mv.pool === pool.name ? mv : { ...mv, pool: pool.name });
		}
		for (const member of allMembers) {
			if (member.pool === pool.name && !inPoolMembers.has(member.name)) {
				const mv = memberViewsByName.get(member.name);
				if (!mv) continue;
				inPoolMembers.add(member.name);
				list.push(mv);
			}
		}
		membersByPool.set(pool.name, list);
		const deptKey = pool.department ?? "";
		const deptPools = poolsByDept.get(deptKey) ?? [];
		deptPools.push(pool);
		poolsByDept.set(deptKey, deptPools);
	}

	const byDept = new Map<string, MemberView[]>();
	for (const member of allMembers) {
		if (inPoolMembers.has(member.name)) continue;
		const dept = member.department ?? "";
		const list = byDept.get(dept) ?? [];
		list.push(memberViewsByName.get(member.name)!);
		byDept.set(dept, list);
	}

	const pushPoolsForDept = (deptName: string, parentDepth: number, parentPath?: string): void => {
		const deptPools = poolsByDept.get(deptName);
		if (!deptPools?.length) return;
		for (const pool of deptPools) {
			const poolMembers = membersByPool.get(pool.name) ?? [];
			const queuedCount = poolQueuedByName.get(pool.name) ?? 0;
			const pathLabel = parentPath ? `${parentPath}/${pool.name}` : pool.name;
			departments.push(
				makeDepartmentView(`pool:${pool.name}`, pool.name, undefined, false, 0, poolMembers, {
					kind: "pool",
					poolRole: pool.role,
					...(queuedCount > 0 ? { queuedCount } : {}),
					...(deptName ? { parent: deptName } : {}),
					depth: parentDepth + 1,
					pathLabel,
					...(pool.temporary ? { temporary: true } : {}),
				}),
			);
		}
	};

	const departments: DepartmentView[] = [];
	const directMembers = byDept.get("") ?? [];
	if (directMembers.length > 0) {
		const directLabel = pickLang(lang, TXT.dept.directBoss);
		departments.push(makeDepartmentView("", directLabel, undefined, false, 0, directMembers, { depth: 0, pathLabel: directLabel }));
	}
	pushPoolsForDept("", 0);

	const seen = new Set<string>([""]);
	for (const { dept, depth, path } of departmentTreeOrder(team)) {
		if (!dept.name || seen.has(dept.name)) continue;
		seen.add(dept.name);
		const members = byDept.get(dept.name) ?? [];
		const manager = dept.manager && team.members[dept.manager] ? dept.manager : undefined;
		const ordered = orderDeptMembers(members, manager);
		const pathLabel = path.join("/");
		departments.push(
			makeDepartmentView(
				dept.name,
				dept.name,
				manager,
				!manager,
				handovers.get(dept.name) ?? 0,
				ordered,
				{
					...(dept.parent ? { parent: dept.parent } : {}),
					depth,
					pathLabel,
					...(dept.temporary ? { temporary: true } : {}),
				},
			),
		);
		pushPoolsForDept(dept.name, depth, pathLabel);
	}
	// Tolerance: departments still on the roster (or owning pools) but missing from team.departments are added so nobody is lost.
	for (const [deptName, members] of byDept) {
		if (seen.has(deptName) || members.length === 0) continue;
		seen.add(deptName);
		departments.push(
			makeDepartmentView(deptName, deptName, undefined, true, handovers.get(deptName) ?? 0, members, { depth: 1, pathLabel: deptName }),
		);
		pushPoolsForDept(deptName, 1, deptName);
	}
	for (const [deptName] of poolsByDept) {
		if (seen.has(deptName)) continue;
		seen.add(deptName);
		pushPoolsForDept(deptName, 1, deptName);
	}

	let totalCost = ctx.bossCost;
	let totalTokens = ctx.bossTokens;
	let alertCount = 0;
	for (const member of allMembers) {
		totalCost += member.cost ?? 0;
		totalTokens += member.usage?.total ?? 0;
		const st = statuses.get(member.name)?.state;
		if (st === "stuck" || st === "dead") alertCount += 1;
	}

	const pending = source.pendingApproval();
	let pendingHint: string | undefined;
	if (pending) {
		pendingHint = fill(lang, TXT.snapshot.hiresPending, { n: pending.members.length });
	} else if (source.draftPhase === "drafting") {
		pendingHint = pickLang(lang, TXT.snapshot.planPending);
	}

	const bossPreview = feed.bossSnapshot({
		inMode: ctx.inMode,
		pendingHint,
		cost: ctx.bossCost,
		tokens: ctx.bossTokens,
		...(ctx.bossUsage ? { usage: ctx.bossUsage } : {}),
	});
	const bossIsWaiting = bossPreview.state === "waiting";
	const bossWaitTargets = waitingTargetsOf("boss", bossIsWaiting);
	if (bossIsWaiting && bossWaitTargets.length > 0) pushWaitLinks("boss", bossWaitTargets);
	const bossWaitingOn = bossIsWaiting
		? bossWaitTargets.map((id) => team.members[id]?.codename || id)
		: undefined;

	const tasks: ViewTaskItem[] = rawInFlight
		? rawInFlight
		: [...pendingTasks.entries()].map(([taskId, job]) => {
				const st = statuses.get(job.target);
				const assigner = job.assigner || "boss";
				const assignerLabel =
					assigner === "boss"
						? "boss"
						: assigner === "user"
							? pickLang(lang, TXT.node.user)
							: team.members[assigner]?.codename || assigner;
				const targetMember = team.members[job.target];
				const worktreeBranch = worktrees.get(taskId);
				const isActive = st?.taskId === taskId && (st.state === "running" || st.state === "waiting" || st.state === "stuck");
				const startedAt = isActive ? st?.runStartedAt : undefined;
				return {
					taskId,
					assigner,
					assignerLabel,
					target: job.target,
					targetLabel: targetMember?.codename || job.target,
					department: targetMember?.department ?? "",
					state: isActive ? "active" : "queued",
					text: job.text,
					createdAt: startedAt ?? st?.lastEventAt ?? now,
					...(startedAt !== undefined ? { startedAt } : {}),
					...(worktreeBranch ? { worktreeBranch } : {}),
				};
			});
	const taskHistory: ViewTaskHistoryItem[] = source.taskHistory?.() ?? [];
	const rawWorkflows = source.workflows?.();
	const workflows = rawWorkflows ? buildViewWorkflows(rawWorkflows, team, tasks, source.gateStates?.(), statuses) : [];

	const bossPlan = planByTarget.get("boss");
	const bossWithExtras = {
		...bossPreview,
		...(bossWaitingOn?.length ? { waitingOn: bossWaitingOn } : {}),
		...(bossPlan ? { plan: bossPlan } : {}),
	};

	return {
		project: basename(source.cwd) || source.cwd,
		...(source.currentTask ? { taskTitle: source.currentTask } : {}),
		...(source.draftPhase ? { draftPhase: source.draftPhase } : {}),
		totalCost,
		totalTokens,
		alertCount,
		boss: bossWithExtras,
		departments,
		recalls: source.recalls(),
		messages: feed.allMessages(),
		bubbles: feed.activeBubbles(now),
		transitions: feed.activeTransitions(now),
		waitingLinks,
		assignLinks,
		tasks,
		taskHistory,
		workflows,
		unreadWhileClosed: feed.unreadWhileClosed,
	};
}

function orderDeptMembers(members: MemberView[], managerName: string | undefined): MemberView[] {
	if (!managerName) return members;
	const mgr = members.find((m) => m.name === managerName);
	if (!mgr) return members;
	return [mgr, ...members.filter((m) => m.name !== managerName)];
}

function makeDepartmentView(
	name: string,
	label: string,
	manager: string | undefined,
	vacancy: boolean,
	handoverCount: number,
	members: MemberView[],
	tree?: {
		kind?: "department" | "pool";
		poolRole?: MemberPool["role"];
		queuedCount?: number;
		parent?: string;
		depth?: number;
		pathLabel?: string;
		temporary?: boolean;
	},
): DepartmentView {
	let runningCount = 0;
	let alertCount = 0;
	for (const m of members) {
		if (m.state === "running") runningCount += 1;
		if (m.state === "stuck" || m.state === "dead") alertCount += 1;
	}
	return {
		name,
		label,
		...(tree?.kind ? { kind: tree.kind } : {}),
		...(tree?.poolRole ? { poolRole: tree.poolRole } : {}),
		...(tree?.queuedCount ? { queuedCount: tree.queuedCount } : {}),
		...(tree?.parent ? { parent: tree.parent } : {}),
		...(tree?.depth !== undefined ? { depth: tree.depth } : {}),
		...(tree?.pathLabel ? { pathLabel: tree.pathLabel } : {}),
		...(tree?.temporary ? { temporary: true } : {}),
		manager,
		vacancy,
		handoverCount,
		members,
		runningCount,
		alertCount,
	};
}
