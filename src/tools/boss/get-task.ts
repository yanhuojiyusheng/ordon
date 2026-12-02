import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	taskId: Type.Optional(
		Type.String({
			description: "可选：查看单条任务的完整详情（可传计划步骤编号如 step-2，或成员工单编号 t-xxx）",
		}),
	),
	section: Type.Optional(
		Type.Enum(["all", "plan", "assigned"], {
			description: "可选：不传 taskId 时限定返回范围：all（默认，计划+成员工单）、plan（仅完整计划）、assigned（仅成员未结单工单）",
		}),
	),
});

export function createGetTaskTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "get_task",
		label: "Get Task",
		exposure: "model-only",
		description:
			"查看完整任务列表、全员实时忙闲状态，或单条任务的完整详情（包含完整计划步骤、验收标准、边界约束，以及全队在途/排队/待验收工单）。状态块 [TEAM] 只放稳定编制、[TASKS] 只展示当前与下一项，需要看实时状态或全量详情时调用本工具。",
		promptSnippet: "查看全员实时忙闲状态、完整计划步骤与全队未结单任务，或按 taskId 拉取单条完整详情。",
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			const text = runtime.getTaskText({
				taskId: params.taskId,
				section: params.section,
			});
			return {
				content: [{ type: "text", text }],
				details: {
					...(params.taskId ? { taskId: params.taskId } : {}),
					section: params.section ?? "all",
				},
			};
		},
	};
}
