import type { OrdonLanguage } from "../../i18n/index.ts";
import { createWaitTool, type WaitRequest, type WaitStartOutcome } from "../wait.ts";
import type { GetWfDetailLevel, GetWfIncludeItem } from "../wf-schema.ts";
import { createMemberBgTaskTool } from "./bg-task.ts";
import { createMemberBoardTool } from "./board.ts";
import { createMemberCreateWfTool } from "./create-wf.ts";
import { createDeliverTool } from "./deliver.ts";
import { createMemberDeptTool } from "./dept.ts";
import { createMemberFinishWfTool } from "./finish-wf.ts";
import { createFireTool } from "./fire.ts";
import { createMemberGetWfTool } from "./get-wf.ts";
import { createHireTool } from "./hire.ts";
import { createNoteTool } from "./note.ts";
import { createMemberPlanTool, type MemberActiveTaskRef } from "./plan.ts";
import { createMemberPoolTool } from "./pool.ts";
import { createReportTool } from "./report.ts";
import type { CallHostRpc, EmitMemberEvent } from "./request.ts";
import { createTalkTool } from "./talk.ts";
import { createMemberUpdateWfTool } from "./update-wf.ts";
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
		section?: "all" | "changes" | "ready" | "decisions" | "profiles" | "capabilities" | "templates",
		filter?: { member?: string; module?: string },
		format?: "text" | "json" | "definition",
		include?: readonly GetWfIncludeItem[],
		wfIds?: readonly string[],
		detail?: GetWfDetailLevel,
		maxChars?: number,
	) => string | Promise<string> = () => "No unfinished tasks.",
	listOwnOpenTasks?: () => MemberActiveTaskRef[],
	parentDepartment?: string,
	callHost?: CallHostRpc,
	getLanguage?: () => OrdonLanguage,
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
		...(tools.includes("create_wf") ? [createMemberCreateWfTool(generation, emit, callHost)] : []),
		...(tools.includes("update_wf") ? [createMemberUpdateWfTool(generation, emit, callHost)] : []),
		...(tools.includes("get_wf") ? [createMemberGetWfTool(readTasks, role)] : []),
		...(tools.includes("finish_wf") ? [createMemberFinishWfTool(generation, emit, callHost)] : []),
		...(tools.includes("plan")
			? [createMemberPlanTool(generation, listOwnOpenTasks ?? (() => []), emit, role, wasRecentlyReportedDone, getLanguage, callHost)]
			: []),
		...(tools.includes("board") ? [createMemberBoardTool(generation, department, emit, callHost)] : []),
		...(tools.includes("worktree") ? [createMemberWorktreeTool(generation, role, emit, callHost)] : []),
		...(tools.includes("bg_task") ? [createMemberBgTaskTool(generation, role, emit, callHost)] : []),
		...(tools.includes("dept") ? [createMemberDeptTool(generation, emit, callHost)] : []),
		...(tools.includes("pool") ? [createMemberPoolTool(generation, emit, callHost)] : []),
		...(tools.includes("hire") ? [createHireTool(generation, emit, callHost)] : []),
		...(tools.includes("fire") ? [createFireTool(generation, emit, callHost)] : []),
		...(tools.includes("note") ? [createNoteTool(generation, emit, callHost)] : []),
		...(tools.includes("talk") ? [createTalkTool(generation, role, department, emit, callHost, parentDepartment)] : []),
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
