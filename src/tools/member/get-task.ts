import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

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
			const text = readTasks(params.taskId?.trim() || undefined);
			return {
				content: [{ type: "text", text }],
				details: params.taskId ? { taskId: params.taskId.trim() } : {},
			};
		},
	};
}
