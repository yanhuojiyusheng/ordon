import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const parameters = Type.Object({
	taskId: Type.Optional(
		Type.String({
			description: "可选：查看指定 taskId 的完整任务正文（不传则返回当前全部未结单任务列表）",
		}),
	),
});

export function createMemberGetTaskTool(
	readTasks: (taskId?: string) => string,
): ToolDefinition<typeof parameters> {
	return {
		name: "get_task",
		label: "Get Task",
		exposure: "model-only",
		description:
			"查看你名下完整的未结单任务列表（部长同时可见自己派给下属的未结单任务），或按 taskId 拉取被省略/截断任务的完整正文。状态块 [TASKS] 只展示 Current 与 Next，查看其余任务或全文时调用本工具。",
		promptSnippet: "查看完整未结单任务列表，或按 taskId 拉取完整任务正文。",
		parameters,
		async execute(_id, params) {
			const text = readTasks(params.taskId?.trim() || undefined);
			return {
				content: [{ type: "text", text }],
				details: params.taskId ? { taskId: params.taskId.trim() } : {},
			};
		},
	};
}
