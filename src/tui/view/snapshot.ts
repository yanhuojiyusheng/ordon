import { basename } from "node:path";
import type { Member, MemberStatus, Team } from "../../team/types.js";
import type { ViewFeed } from "./feed.js";
import type {
	DepartmentView,
	MemberView,
	RecallView,
	ViewSnapshot,
} from "./types.js";

/** 从运行时读取可视化快照所需的窄接口（方便单测直接构造桩）。 */
export interface SnapshotSource {
	cwd: string;
	team: Team;
	draftPhase: string;
	currentTask?: string;
	pendingApproval(): { members: readonly unknown[] } | undefined;
	statuses(): Map<string, MemberStatus>;
	handoverCounts(): Map<string, number>;
	recalls(): RecallView[];
	worktreeBranches(): Map<string, string>;
	pendingTasks(): Map<string, { target: string; text: string; assigner?: string }>;
	reload(): void;
}

export interface SnapshotContext {
	inMode: boolean;
	bossCost: number;
	bossTokens: number;
	now?: number;
}

/** 汇总当前团队、部门、状态、消息与待批信息为不可变视图快照。 */
export function buildViewSnapshot(
	source: SnapshotSource,
	feed: ViewFeed,
	ctx: SnapshotContext,
): ViewSnapshot {
	const now = ctx.now ?? Date.now();
	source.reload();
	const team = source.team;
	const statuses = source.statuses();
	const handovers = source.handoverCounts();
	const worktrees = source.worktreeBranches();
	const pendingTasks = source.pendingTasks();

	// 反查每个成员在途任务的派活人与正文、以及每个主管正在等的下属回执。
	const taskByTarget = new Map<string, { taskId: string; text: string; assigner?: string }>();
	const waitingOn = new Map<string, string[]>();
	for (const [taskId, job] of pendingTasks) {
		taskByTarget.set(job.target, { taskId, text: job.text, assigner: job.assigner });
		const owner = job.assigner || "boss";
		const list = waitingOn.get(owner) ?? [];
		list.push(`${taskId}:${team.members[job.target]?.codename ?? job.target}`);
		waitingOn.set(owner, list);
	}

	const memberViewOf = (member: Member): MemberView => {
		const st = statuses.get(member.name);
		const activeTask = taskByTarget.get(member.name);
		const taskId = st?.taskId ?? activeTask?.taskId;
		const wt = taskId ? worktrees.get(taskId) : undefined;
		const replies = waitingOn.get(member.name);
		return {
			name: member.name,
			codename: member.codename || member.name,
			role: member.role,
			department: member.department ?? "",
			state: st?.state ?? "idle",
			...(st?.currentTool ? { currentTool: st.currentTool } : {}),
			...(st?.lastText ? { lastText: st.lastText } : {}),
			...(st?.recent ? { recent: st.recent.slice() } : {}),
			...(st?.preview?.text ? { preview: st.preview.text } : {}),
			...(taskId ? { taskId } : {}),
			...(activeTask?.text ? { taskText: activeTask.text } : {}),
			...(activeTask?.assigner ? { assigner: activeTask.assigner } : {}),
			...(replies?.length ? { pendingReplies: replies } : {}),
			...(st?.note ? { note: st.note } : {}),
			...(st?.runStartedAt !== undefined ? { runStartedAt: st.runStartedAt } : {}),
			lastEventAt: st?.lastEventAt ?? now,
			...(member.model ? { model: member.model } : {}),
			...(member.thinkingLevel ? { thinkingLevel: member.thinkingLevel } : {}),
			...(member.usage ? { usage: member.usage } : {}),
			cost: member.cost ?? 0,
			...(wt ? { worktreeBranch: wt } : {}),
			activity: feed.activityOf(member.name, now),
		};
	};

	const allMembers = Object.values(team.members);
	const byDept = new Map<string, MemberView[]>();
	for (const member of allMembers) {
		const dept = member.department ?? "";
		const list = byDept.get(dept) ?? [];
		list.push(memberViewOf(member));
		byDept.set(dept, list);
	}

	const departments: DepartmentView[] = [];
	const directMembers = byDept.get("") ?? [];
	if (directMembers.length > 0) {
		departments.push(makeDepartmentView("", "直属 boss", undefined, false, 0, directMembers));
	}

	const seen = new Set<string>([""]);
	for (const dept of team.departments) {
		if (!dept.name || seen.has(dept.name)) continue;
		seen.add(dept.name);
		const members = byDept.get(dept.name) ?? [];
		const manager = dept.manager && team.members[dept.manager] ? dept.manager : undefined;
		const ordered = orderDeptMembers(members, manager);
		departments.push(
			makeDepartmentView(
				dept.name,
				dept.name,
				manager,
				!manager,
				handovers.get(dept.name) ?? 0,
				ordered,
			),
		);
	}
	// 容错：若花名册里仍有部门未出现在 team.departments，也补成一栏，不漏人。
	for (const [deptName, members] of byDept) {
		if (seen.has(deptName) || members.length === 0) continue;
		seen.add(deptName);
		departments.push(
			makeDepartmentView(deptName, deptName, undefined, true, handovers.get(deptName) ?? 0, members),
		);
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
		pendingHint = `雇佣待批 ${pending.members.length} 人`;
	} else if (source.draftPhase === "drafting") {
		pendingHint = "待确认计划";
	}

	return {
		project: basename(source.cwd) || source.cwd,
		...(source.currentTask ? { taskTitle: source.currentTask } : {}),
		draftPhase: source.draftPhase,
		totalCost,
		totalTokens,
		alertCount,
		boss: feed.bossSnapshot({
			inMode: ctx.inMode,
			pendingHint,
			cost: ctx.bossCost,
			tokens: ctx.bossTokens,
		}),
		departments,
		recalls: source.recalls(),
		messages: feed.allMessages(),
		bubbles: feed.activeBubbles(now),
		transitions: feed.activeTransitions(now),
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
): DepartmentView {
	let runningCount = 0;
	let alertCount = 0;
	for (const m of members) {
		if (m.state === "running") runningCount += 1;
		if (m.state === "stuck" || m.state === "dead") alertCount += 1;
	}
	return { name, label, manager, vacancy, handoverCount, members, runningCount, alertCount };
}
