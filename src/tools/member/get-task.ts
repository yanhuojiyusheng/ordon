import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { MEMBER_TASK_LEDGER_UNREADABLE_PREFIX, MEMBER_TASK_NOT_FOUND_PREFIX } from "../../rack/member-tasks.ts";

const parameters = Type.Object({
	taskId: Type.Optional(
		Type.String({
			description: "可选：查看指定 taskId 的完整任务正文（支持自己名下任务、主管派出的下属任务，以及自己未结单任务的直属上级任务；不传则返回当前全部未结单任务列表）",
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
			"查看你名下完整的未结单任务列表（部长同时可见自己派给下属的未结单任务），或按 taskId 拉取完整正文（支持查看自己未结单任务的直属上一级任务，仅限向上 1 层只读参考；codemode 脚本内通过驼峰 tools.getTask(...) 调用）。状态块 [TASKS] 只展示 Current 与 Next，查看其余任务、上级任务或全文时调用本工具。",
		promptSnippet: "查看未结单任务列表，或按 taskId 拉取任务/直属上级任务完整正文。",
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
