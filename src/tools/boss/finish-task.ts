import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { PlanEntry } from "../../extension/plan-entry.js";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	taskId: Type.Optional(
		Type.String({ description: "Real task id for a single close (the t-xxx in tasks.json: a member sub-task, or boss's own root task)" }),
	),
	taskIds: Type.Optional(
		Type.Array(Type.String(), {
			description: "Task ids to close in a batch (close several sub-tasks pending acceptance at once, or together with the root task; internally sub-tasks always close before parent/root tasks)",
		}),
	),
	outcome: Type.Optional(
		Type.Enum(["done", "cancelled"], {
			description: "Close status: done (default, acceptance passed/root task complete) or cancelled (cancel and void the task; in a batch it applies to every task in this call)",
		}),
	),
	summary: Type.Optional(
		Type.String({
			description: "[optional] Only explain the cancellation reason when outcome=\"cancelled\"; for regular done acceptance the member report is archived automatically, so leave it empty",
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
			"Accept and formally close one or several real tasks (taskId for one, taskIds to close several at once; internally sub-tasks always close before parent/boss root tasks; closing archives the related plan into the report and removes it from [TASKS]).",
		promptSnippet: "Accept and close one or several direct sub-tasks; pass taskIds to batch-close in one call (root task included).",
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
