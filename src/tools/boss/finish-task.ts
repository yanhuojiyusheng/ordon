import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	taskId: Type.String({ description: "要验收结单的任务编号（taskId）" }),
	outcome: Type.Optional(
		Type.Enum(["done", "cancelled"], {
			description: "结单状态：done（默认，验收通过）或 cancelled（取消作废该任务）",
		}),
	),
	summary: Type.Optional(Type.String({ description: "可选：验收结论或结单说明（写入报告并同步给成员）" })),
});

type FinishTaskDetails =
	| { status: "finished"; taskId: string; target: string; codename: string; outcome: "done" | "cancelled"; reportPath?: string }
	| { status: "error"; ok: false };

export function createFinishTaskTool(
	getRuntime: (ctx: ExtensionContext) => StewardRuntime,
): ToolDefinition<typeof parameters, FinishTaskDetails> {
	return {
		name: "finish_task",
		label: "Finish Task",
		exposure: "model-only",
		description:
			"验收并正式结单一条任务（单条与多条任务统一走它）。结单后会写任务报告、从成员的 [TASKS] 状态块中删除该任务并重锚最新状态块（若无剩余任务，状态块提示可保持空闲）。boss 可结单任意在途任务。",
		promptSnippet: "验收通过或作废某条 taskId，从成员状态块中删除该任务并落盘报告。",
		promptGuidelines: [
			"成员通过 report(kind=\"done\") 提交验收且你确认没问题后，调用 finish_task({ taskId }) 正式结单。",
			"如果验收不通过需要继续修改，不要调用 finish_task，直接用 talk 告诉成员修改点，让其在原任务下继续改。",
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
