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
import type { EmitMemberEvent } from "./request.ts";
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
) {
	return [
		...(tools.includes("create_task") ? [createMemberCreateTaskTool(generation, emit)] : []),
		...(tools.includes("update_task") ? [createMemberUpdateTaskTool(generation, emit)] : []),
		...(tools.includes("rework_task") ? [createMemberReworkTaskTool(generation, emit)] : []),
		...(tools.includes("get_task") ? [createMemberGetTaskTool(readTasks)] : []),
		...(tools.includes("finish_task") ? [createMemberFinishTaskTool(generation, emit)] : []),
		...(tools.includes("plan") ? [createMemberPlanTool(generation, listOwnOpenTasks ?? (() => []), emit, role)] : []),
		...(tools.includes("board") ? [createMemberBoardTool(generation, department, emit)] : []),
		...(tools.includes("worktree") ? [createMemberWorktreeTool(generation, emit)] : []),
		...(tools.includes("dept") ? [createMemberDeptTool(generation, emit)] : []),
		...(tools.includes("hire") ? [createHireTool(generation, emit)] : []),
		...(tools.includes("fire") ? [createFireTool(generation, emit)] : []),
		...(tools.includes("note") ? [createNoteTool(generation, emit)] : []),
		...(tools.includes("talk") ? [createTalkTool(generation, role, department, emit)] : []),
		...(tools.includes("wait") ? [createWaitTool("member", startWait)] : []),
		...(tools.includes("report") ? [createReportTool(generation, role, department, emit, parentDepartment, listOwnOpenTasks)] : []),
	];
}
