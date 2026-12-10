import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { StewardRuntime } from "../../workflow/runtime.js";
import { TASK_LEDGER_UNREADABLE_PREFIX, TASK_NOT_FOUND_PREFIX } from "../../workflow/runtime-tasks.js";

const parameters = Type.Object({
	taskId: Type.Optional(
		Type.String({
			description: "Optional: view the full details of a single task (complete contract, related plan step tree, and latest report)",
		}),
	),
	section: Type.Optional(
		Type.Enum(["all", "plan", "assigned"], {
			description:
				"Optional: without taskId, limits the returned scope: assigned (default, own root task + live busy/idle and plan progress for everyone + members' unclosed tasks), plan (the whole team's in-flight plan step trees), all (plan trees + all tasks)",
		}),
	),
});

export function createGetTaskTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "get_task",
		label: "Get Task",
		description:
			"View everyone's live busy/idle state, each member's k/N plan progress, and the unclosed task list, or pass taskId to view a single task's full details and step tree (no need to wake subordinates via talk just to ask for progress; inside codemode scripts call the camelCase tools.getTask(...)). Returns assigned by default; pass section=\"plan\" to focus on the whole team's plan tree.",
		promptSnippet: "View live busy/idle state, plan progress, and unclosed tasks for the whole team (assigned by default), or pass section=\"plan\" / taskId for details.",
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
