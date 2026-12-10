import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { MEMBER_TASK_LEDGER_UNREADABLE_PREFIX, MEMBER_TASK_NOT_FOUND_PREFIX } from "../../rack/member-tasks.ts";

const parameters = Type.Object({
	taskId: Type.Optional(
		Type.String({
			description: "Optional: full task body of a given taskId (covers your own tasks, unfinished tasks your manager assigned to their reports, and the direct superior task of one of your own unfinished tasks; omit it to list all your unfinished tasks)",
		}),
	),
});

export function createMemberGetTaskTool(
	readTasks: (taskId?: string) => string,
): ToolDefinition<typeof parameters> {
	return {
		name: "get_task",
		label: "Get Task",
		description:
			"View the complete list of unfinished tasks under your name (a department manager also sees the unfinished tasks they assigned to their reports), or fetch a full task body by taskId (supports viewing the direct superior task of one of your own unfinished tasks, read-only and up to 1 level; inside codemode scripts call the camelCase tools.getTask(...)). The [TASKS] status block only shows Current and Next — use this tool to see other tasks, superior tasks or the full text.",
		promptSnippet: "List unfinished tasks, or fetch the full body of a task or its direct superior task by taskId.",
		parameters,
		async execute(_id, params) {
			const taskId = params.taskId?.trim() || undefined;
			const text = readTasks(taskId);
			// 显式 taskId 未命中/无权限查看只回一句「找不到你可以查看的未结单任务：…」：
			// 必须标 isError，否则模型会把查不到当成成功（与 finish_task/worktree/dept 的失败态对齐）。
			const missing = Boolean(taskId) && text.startsWith(MEMBER_TASK_NOT_FOUND_PREFIX);
			// 账本损坏同样必须失败态：不能把读坏伪装成「没有任务/找不到任务」的成功回执。
			const unreadable = text.startsWith(MEMBER_TASK_LEDGER_UNREADABLE_PREFIX);
			return {
				content: [{ type: "text", text }],
				details: { ok: !missing && !unreadable, ...(taskId ? { taskId } : {}) },
				...(missing || unreadable ? { isError: true } : {}),
			};
		},
	};
}
