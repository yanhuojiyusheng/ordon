import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { PlanEntry } from "../../extension/plan-entry.js";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	taskId: Type.Optional(
		Type.String({ description: "单条结单时的真实任务编号（tasks.json 中的 t-xxx：成员子工单，或 boss 自己的根任务）" }),
	),
	taskIds: Type.Optional(
		Type.Array(Type.String(), {
			description: "批量结单的任务编号列表（一次结清多条待验收子单或连同根任务一并结单，内部自动按子单优先于父单/根单顺序执行）",
		}),
	),
	outcome: Type.Optional(
		Type.Enum(["done", "cancelled"], {
			description: "结单状态：done（默认，验收通过/根任务完成）或 cancelled（取消作废该工单；批量时作用于本次全部任务）",
		}),
	),
	summary: Type.Optional(
		Type.String({
			description: "[选填] 仅在 outcome=\"cancelled\" 时说明取消原因；常规 done 验收自动归档成员报告，请留空",
		}),
	),
});

type FinishTaskDetails =
	| { status: "finished"; taskId: string; target: string; codename: string; outcome: "done" | "cancelled"; reportPath?: string }
	| { status: "batch"; taskIds: string[]; outcome: "done" | "cancelled"; succeeded: number; failed: number }
	| { status: "error"; ok: false };

function collectFinishTaskIds(taskId?: string, taskIds?: readonly string[]): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of [...(taskId ? [taskId] : []), ...(taskIds ?? [])]) {
		const clean = String(raw ?? "").trim();
		if (!clean || seen.has(clean)) continue;
		seen.add(clean);
		out.push(clean);
	}
	return out;
}

export function createFinishTaskTool(
	getRuntime: (ctx: ExtensionContext) => StewardRuntime,
	writePlanEntry?: (entry: PlanEntry) => void,
): ToolDefinition<typeof parameters, FinishTaskDetails> {
	return {
		name: "finish_task",
		label: "Finish Task",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"验收并正式结单一条或多条真实任务（单条传 taskId，多条传 taskIds 一次批量结清，内部自动先结子单再结父单/boss 根任务；结单时自动归档关联 plan 至报告并从 [TASKS] 移除）。",
		promptSnippet: "验收结单单条或多条直属子任务，支持传 taskIds 一次批量结清（可含根任务）。",
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			try {
				const ids = collectFinishTaskIds(params.taskId, params.taskIds);
				if (ids.length === 0) {
					return {
						content: [{ type: "text", text: "finish_task 需要提供 taskId 或非空的 taskIds 列表。" }],
						details: { ok: false, status: "error" },
						isError: true,
					};
				}
				const outcome = params.outcome === "cancelled" ? "cancelled" : "done";
				if (ids.length === 1) {
					const result = await runtime.finishTask("boss", ids[0]!, {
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
				}

				const batch = await runtime.finishTasks("boss", ids, {
					outcome,
					summary: params.summary,
				});
				for (const item of batch.results) {
					if (item.ok && item.target === "boss") {
						writePlanEntry?.({
							taskId: item.taskId,
							task: runtime.currentTask,
							bossPlan: null,
						});
					}
				}
				return {
					content: [{ type: "text", text: batch.message }],
					details: {
						status: "batch",
						taskIds: ids,
						outcome,
						succeeded: batch.succeeded,
						failed: batch.failed,
					},
					...(batch.ok ? {} : { isError: true }),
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
			if (!expanded && details?.status === "batch") {
				const verb = details.outcome === "cancelled" ? "取消" : "验收结单";
				if (details.failed === 0) {
					return new Text(
						`${theme.fg("success", `已批量${verb} ${details.succeeded} 项`)} · ${details.taskIds.join("、")}`,
						outputPad,
						0,
					);
				}
				return new Text(
					theme.fg("error", `批量${verb}：成功 ${details.succeeded} / 失败 ${details.failed}`),
					outputPad,
					0,
				);
			}
			const text = result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
			return new Text(result.isError ? theme.fg("error", text) : text, outputPad, 0);
		},
	};
}
