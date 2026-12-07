import { createWaitTool, type WaitRequest, type WaitStartOutcome } from "../wait.ts";
import { createMemberBoardTool } from "./board.ts";
import { createMemberCreateTaskTool } from "./create-task.ts";
import { createMemberDeptTool } from "./dept.ts";
import { createMemberFinishTaskTool } from "./finish-task.ts";
import { createFireTool } from "./fire.ts";
import { createMemberGetTaskTool } from "./get-task.ts";
import { createHireTool } from "./hire.ts";
import { createNoteTool } from "./note.ts";
import { createMemberPlanTool, type MemberActiveTaskRef } from "./plan.ts";
import { createReportTool } from "./report.ts";
import type { CallHostRpc, EmitMemberEvent } from "./request.ts";
import { createMemberReworkTaskTool } from "./rework-task.ts";
import { createTalkTool } from "./talk.ts";
import { createMemberUpdateTaskTool } from "./update-task.ts";
import { createMemberWorktreeTool } from "./worktree.ts";

export function createMemberTools(
	tools: string[],
	generation: number,
	role: string | undefined,
	department: string | undefined,
	emit: EmitMemberEvent,
	startWait: (request: WaitRequest) => WaitStartOutcome | undefined | void,
	readTasks: (taskId?: string) => string = () => "暂时无未结单任务。",
	listOwnOpenTasks?: () => MemberActiveTaskRef[],
	parentDepartment?: string,
	callHost?: CallHostRpc,
) {
	return [
		...(tools.includes("create_task") ? [createMemberCreateTaskTool(generation, emit, callHost)] : []),
		...(tools.includes("update_task") ? [createMemberUpdateTaskTool(generation, emit, callHost)] : []),
		...(tools.includes("rework_task") ? [createMemberReworkTaskTool(generation, emit, callHost)] : []),
		...(tools.includes("get_task") ? [createMemberGetTaskTool(readTasks)] : []),
		...(tools.includes("finish_task") ? [createMemberFinishTaskTool(generation, emit, callHost)] : []),
		...(tools.includes("plan") ? [createMemberPlanTool(generation, listOwnOpenTasks ?? (() => []), emit, role)] : []),
		...(tools.includes("board") ? [createMemberBoardTool(generation, department, emit, callHost)] : []),
		...(tools.includes("worktree") ? [createMemberWorktreeTool(generation, emit, callHost)] : []),
		...(tools.includes("dept") ? [createMemberDeptTool(generation, emit, callHost)] : []),
		...(tools.includes("hire") ? [createHireTool(generation, emit, callHost)] : []),
		...(tools.includes("fire") ? [createFireTool(generation, emit, callHost)] : []),
		...(tools.includes("note") ? [createNoteTool(generation, emit, callHost)] : []),
		...(tools.includes("talk") ? [createTalkTool(generation, role, department, emit, callHost)] : []),
		...(tools.includes("wait") ? [createWaitTool("member", startWait)] : []),
		...(tools.includes("report") ? [createReportTool(generation, role, department, emit, parentDepartment, listOwnOpenTasks)] : []),
	];
}
