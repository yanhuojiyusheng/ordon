import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { PlanEntry } from "../../extension/plan-entry.js";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	taskId: Type.String({ description: "要验收结单的真实任务编号（tasks.json 中的 t-xxx：成员子工单，或 boss 自己的根任务）" }),
	outcome: Type.Optional(
		Type.Enum(["done", "cancelled"], {
			description: "结单状态：done（默认，验收通过/根任务完成）或 cancelled（取消作废该工单）",
		}),
	),
	summary: Type.Optional(Type.String({ description: "[选填] 一句话结单备注；常规验收直接留空（勿重复粘贴成员报告）" })),
});

type FinishTaskDetails =
	| { status: "finished"; taskId: string; target: string; codename: string; outcome: "done" | "cancelled"; reportPath?: string }
	| { status: "error"; ok: false };

export function createFinishTaskTool(
	getRuntime: (ctx: ExtensionContext) => StewardRuntime,
	writePlanEntry?: (entry: PlanEntry) => void,
): ToolDefinition<typeof parameters, FinishTaskDetails> {
	return {
		name: "finish_task",
		label: "Finish Task",
		exposure: "model-only",
		description:
			"验收并正式结单一条真实任务（支持成员子工单 t-xxx 与 boss 自己的根任务 t-xxx；结单时自动归档关联 plan 至报告并从 [TASKS] 移除）。",
		promptSnippet: "验收结单成员工单（t-xxx），或在子工单结清后结单 boss 自身根任务。",
		promptGuidelines: [
			"成员通过 report(kind=\"done\") 提交验收且确认无误后，调用 finish_task({ taskId }) 正式结单。",
			"所有成员子工单均已结单且最终交付验证完成后，调用 finish_task({ taskId }) 结掉 boss 自己的根任务。",
			"如果成员验收不通过需要继续修改，不要调用 finish_task，直接用 talk（显式传 taskId）告诉成员增量修改点；若需求本身变了请调 update_task。",
			"finish_task 后若返回提示关联的 worktree 已无效或不再需要，请及时调 worktree({ action: \"drop\", taskId }) 或 worktree({ action: \"prune\" }) 清理。",
		],
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			try {
				const outcome = params.outcome === "cancelled" ? "cancelled" : "done";
				const result = await runtime.finishTask("boss", params.taskId, {
					outcome,
					summary: params.summary,
				});
				if (!result.ok) {
					return {
						content: [{ type: "text", text: result.message }],
						details: { ok: false, status: "error" },
						isError: true,
					};
				}
				if (result.target === "boss") {
					writePlanEntry?.({
						taskId: result.taskId,
						task: runtime.currentTask,
						bossPlan: null,
					});
				}
				return {
					content: [{ type: "text", text: result.message }],
					details: {
						status: "finished",
						taskId: result.taskId,
						target: result.target,
						codename: result.codename,
						outcome,
						...(result.reportPath ? { reportPath: result.reportPath } : {}),
					},
				};
			} catch (error) {
				return {
					content: [{ type: "text", text: `finish_task 失败：${(error as Error).message}` }],
					details: { ok: false, status: "error" },
					isError: true,
				};
			}
		},
		renderResult(result, { expanded }, theme, { outputPad }) {
			const { details } = result;
			if (!expanded && details?.status === "finished") {
				const label = details.outcome === "cancelled" ? "已取消任务" : "已验收结单";
				return new Text(`${theme.fg("success", label)} · ${details.codename} · ${details.taskId}`, outputPad, 0);
			}
			const text = result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
			return new Text(result.isError ? theme.fg("error", text) : text, outputPad, 0);
		},
	};
}
