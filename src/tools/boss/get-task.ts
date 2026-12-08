import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { StewardRuntime } from "../../workflow/runtime.js";
import { TASK_LEDGER_UNREADABLE_PREFIX, TASK_NOT_FOUND_PREFIX } from "../../workflow/runtime-tasks.js";

const parameters = Type.Object({
	taskId: Type.Optional(
		Type.String({
			description: "可选：查看单条任务的完整详情（含完整契约、关联 plan 步骤树与最新汇报）",
		}),
	),
	section: Type.Optional(
		Type.Enum(["all", "plan", "assigned"], {
			description:
				"可选：不传 taskId 时限定返回范围：assigned（默认，自身根任务 + 全员实时忙闲/plan 进度 + 成员未结单工单）、plan（全队在途执行计划步骤树）、all（计划树 + 全部工单）",
		}),
	),
});

export function createGetTaskTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "get_task",
		label: "Get Task",
		description:
			"查看全员实时忙闲状态、各成员 k/N 执行计划进度、未结单工单列表，或按 taskId 查看单条完整详情与步骤树（无需用 talk 唤醒下属追问进展；codemode 脚本内通过驼峰 tools.getTask(...) 调用）。默认返回 assigned，传 section=\"plan\" 可集中查看全队执行计划树。",
		promptSnippet: "查看全员实时忙闲、plan 进度与未结单工单（默认 assigned），或传 section=\"plan\" / taskId 查详情。",
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			const taskId = params.taskId?.trim();
			const text = runtime.getTaskText({
				taskId: params.taskId,
				section: params.section,
			});
			// 显式 taskId 未命中只回一句「找不到任务：…」：必须标 isError，
			// 否则模型会把查不到当成成功（与 finish_task/worktree/dept 的失败态对齐）。
			const missing = Boolean(taskId) && text.startsWith(TASK_NOT_FOUND_PREFIX);
			// 账本损坏必须标失败态：读坏不能伪装成「没有任务」或「找不到任务」的成功回执。
			const unreadable = text.startsWith(TASK_LEDGER_UNREADABLE_PREFIX);
			return {
				content: [{ type: "text", text }],
				details: {
					ok: !missing && !unreadable,
					...(params.taskId ? { taskId: params.taskId } : {}),
					section: params.section ?? "assigned",
				},
				...(missing || unreadable ? { isError: true } : {}),
			};
		},
	};
}
