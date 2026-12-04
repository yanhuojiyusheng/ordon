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
			description:
				"可选：不传 taskId 时限定返回范围：assigned（已出计划后默认，仅全员实时忙闲+成员未结单工单）、plan（仅完整计划步骤与边界）、all（完整计划+成员工单）",
		}),
	),
});

export function createGetTaskTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "get_task",
		label: "Get Task",
		exposure: "model-only",
		description:
			"查看全员实时忙闲状态、成员未结单工单、完整计划步骤，或按 taskId 查看单条完整详情。已出计划后无参调用默认返回 assigned（[TEAM STATUS] + [ASSIGNED TASKS]），避免重复刷出整份计划；需查完整计划步骤/边界传 section=\"plan\" 或 \"all\"。",
		promptSnippet: "查看全员实时忙闲与未结单工单（默认 assigned），或传 section=\"plan\"/\"all\" 查完整计划、传 taskId 查单条详情。",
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
					section: params.section ?? "assigned",
				},
			};
		},
	};
}
