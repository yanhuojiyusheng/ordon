import type { StewardLanguage } from "../../i18n/index.ts";
import { createWaitTool, type WaitRequest, type WaitStartOutcome } from "../wait.ts";
import { createMemberBgTaskTool } from "./bg-task.ts";
import { createMemberBoardTool } from "./board.ts";
import { createMemberCreateTaskTool } from "./create-task.ts";
import { createDeliverTool } from "./deliver.ts";
import { createMemberDeptTool } from "./dept.ts";
import { createMemberFinishTaskTool } from "./finish-task.ts";
import { createFireTool } from "./fire.ts";
import { createMemberGetTaskTool } from "./get-task.ts";
import { createHireTool } from "./hire.ts";
import { createNoteTool } from "./note.ts";
import { createMemberPlanTool, type MemberActiveTaskRef } from "./plan.ts";
import { createMemberPoolTool } from "./pool.ts";
import { createReportTool } from "./report.ts";
import type { CallHostRpc, EmitMemberEvent } from "./request.ts";
import { createMemberReworkTaskTool } from "./rework-task.ts";
import { createTalkTool } from "./talk.ts";
import { createMemberUpdateTaskTool } from "./update-task.ts";
import { createMemberWorkflowTool } from "./workflow.ts";
import { createMemberWorktreeTool } from "./worktree.ts";

export function createMemberTools(
	tools: string[],
	generation: number,
	role: string | undefined,
	department: string | undefined,
	emit: EmitMemberEvent,
	startWait: (request: WaitRequest) => WaitStartOutcome | undefined | void,
	readTasks: (
		taskId?: string,
		section?: "all" | "ready" | "decisions" | "profiles",
		filter?: { member?: string; module?: string },
	) => string = () => "No unfinished tasks.",
	listOwnOpenTasks?: () => MemberActiveTaskRef[],
	parentDepartment?: string,
	callHost?: CallHostRpc,
	getLanguage?: () => StewardLanguage,
	/** Called with the committed task id after a deliver really went through: the rack seals the closing turn on it (RPC and event paths alike) and returns whether this turn should terminate immediately. */
	onDelivered?: (taskId: string) => boolean | void,
	getWaitTimeoutMs?: () => number | undefined,
) {
	const recentReportedDone = new Set<string>();
	const recordReportedDone = (taskId: string): void => {
		const clean = taskId.trim();
		if (!clean) return;
		recentReportedDone.delete(clean);
		recentReportedDone.add(clean);
		if (recentReportedDone.size > 32) {
			const oldest = recentReportedDone.values().next().value;
			if (oldest) recentReportedDone.delete(oldest);
		}
	};
	const wasRecentlyReportedDone = (taskId?: string): boolean =>
		taskId ? recentReportedDone.has(taskId.trim()) : recentReportedDone.size > 0;
	return [
		...(tools.includes("create_task") ? [createMemberCreateTaskTool(generation, emit, callHost)] : []),
		...(tools.includes("update_task") ? [createMemberUpdateTaskTool(generation, emit, callHost)] : []),
		...(tools.includes("rework_task") ? [createMemberReworkTaskTool(generation, emit, callHost)] : []),
		...(tools.includes("get_task") ? [createMemberGetTaskTool(readTasks)] : []),
		...(tools.includes("finish_task") ? [createMemberFinishTaskTool(generation, emit, callHost)] : []),
		...(tools.includes("plan")
			? [createMemberPlanTool(generation, listOwnOpenTasks ?? (() => []), emit, role, wasRecentlyReportedDone, getLanguage, callHost)]
			: []),
		...(tools.includes("board") ? [createMemberBoardTool(generation, department, emit, callHost)] : []),
		...(tools.includes("worktree") ? [createMemberWorktreeTool(generation, role, emit, callHost)] : []),
		...(tools.includes("bg_task") ? [createMemberBgTaskTool(generation, emit, callHost)] : []),
		...(tools.includes("dept") ? [createMemberDeptTool(generation, emit, callHost)] : []),
		...(tools.includes("pool") ? [createMemberPoolTool(generation, emit, callHost)] : []),
		...(tools.includes("workflow") ? [createMemberWorkflowTool(generation, emit, callHost)] : []),
		...(tools.includes("hire") ? [createHireTool(generation, emit, callHost)] : []),
		...(tools.includes("fire") ? [createFireTool(generation, emit, callHost)] : []),
		...(tools.includes("note") ? [createNoteTool(generation, emit, callHost)] : []),
		...(tools.includes("talk") ? [createTalkTool(generation, role, department, emit, callHost)] : []),
		...(tools.includes("wait") ? [createWaitTool("member", startWait, getWaitTimeoutMs)] : []),
		...(tools.includes("deliver")
			? [
					createDeliverTool(
						generation,
						role,
						emit,
						listOwnOpenTasks,
						(taskId) => {
							recordReportedDone(taskId);
							return onDelivered?.(taskId);
						},
						callHost,
					),
				]
			: []),
		...(tools.includes("report")
			? [createReportTool(generation, role, department, emit, parentDepartment, listOwnOpenTasks)]
			: []),
	];
}
