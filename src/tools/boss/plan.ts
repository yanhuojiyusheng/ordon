import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { PlanEntry } from "../../extension/plan-entry.js";
import type { StewardRuntime } from "../../workflow/runtime.js";
import {
	PLAN_MAX_STEPS,
	PLAN_MIN_STEPS,
	PLAN_NOTE_MAX_CHARS,
	PLAN_STEP_TITLE_MAX_CHARS,
	planCounts,
	type TaskPlanSnapshot,
} from "../../workflow/task-plan.js";

const stepSchema = Type.Object({
	title: Type.String({
		minLength: 1,
		maxLength: PLAN_STEP_TITLE_MAX_CHARS,
		description: `[必填] 单步简短动宾短句（≤ ${PLAN_STEP_TITLE_MAX_CHARS} 字，勿写序号、代码与长命令）`,
	}),
	status: Type.Union(
		[
			Type.Literal("pending"),
			Type.Literal("in_progress"),
			Type.Literal("done"),
			Type.Literal("completed"),
		],
		{
			description: "[必填] 步骤状态：pending / in_progress（最多 1 项）/ done",
		},
	),
});

const parameters = Type.Object({
	note: Type.Optional(
		Type.String({
			maxLength: PLAN_NOTE_MAX_CHARS,
			description: `[选填] 仅在调整计划结构或发现关键新事实时用一句话说明原因（≤ ${PLAN_NOTE_MAX_CHARS} 字，禁换行）；常规勾选步骤时留空`,
		}),
	),
	taskId: Type.Optional(
		Type.String({
			description: "[选填] 同时持有多条活跃根任务时显式指定目标 taskId；单根任务省略即可",
		}),
	),
	steps: Type.Array(stepSchema, {
		maxItems: PLAN_MAX_STEPS,
		description: `[必填] ${PLAN_MIN_STEPS}～${PLAN_MAX_STEPS} 步全量覆盖列表（传 [] 清空）；保留已 done 步骤，琐碎或单步任务严禁调用`,
	}),
});

type PlanDetails =
	| { status: "updated"; taskId: string; plan?: TaskPlanSnapshot }
	| { status: "error"; ok: false };

export function createPlanTool(
	getRuntime: (ctx: ExtensionContext) => StewardRuntime,
	writePlanEntry?: (entry: PlanEntry) => void,
): ToolDefinition<typeof parameters, PlanDetails> {
	return {
		name: "plan",
		label: "Plan",
		exposure: "model-only",
		description:
			"为当前激活的自身根任务制定或全量更新个人执行清单（2～8 步三态全量覆盖，零弹窗、不重锚状态块保缓存）。琐碎或 1～2 步即可直接完成的工作严禁调用此工具；预计 ≥ 3 步时先通过 create_task({ target: \"boss\", goal: \"...\" }) 立项后再调用。",
		promptSnippet: "为自身当前根任务制定或全量更新 2～8 步三态执行清单（琐碎/1～2 步任务严禁调用）。",
		promptGuidelines: [
			"琐碎任务或 1～2 步简单工作严禁调用 plan，禁止用「阅读文件/快速检查」等凑数步骤硬凑清单；预计 ≥ 3 步时先立根任务再建表。",
			"全量覆盖纪律：每次传入完整列表（保留已 done 项，同时最多 1 项 in_progress），先置 in_progress 再执行完结，勿从 pending 跳到 done 或事后补建已完结空表；仅在重构计划或有关键新发现时填 note。",
			"调用 plan 后严禁在回复正文中重复默写或打印整张步骤表（界面已实时渲染）；全部子工单完成后调 finish_task 结掉根任务。",
		],
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			const result = runtime.updatePlan("boss", params);
			if (!result.ok) {
				return {
					content: [{ type: "text", text: result.message }],
					details: { ok: false, status: "error" },
					isError: true,
				};
			}
			writePlanEntry?.({
				taskId: result.taskId,
				task: runtime.currentTask,
				bossPlan: result.plan ?? null,
			});
			return {
				content: [{ type: "text", text: result.message }],
				details: {
					status: "updated",
					taskId: result.taskId,
					...(result.plan ? { plan: result.plan } : {}),
				},
			};
		},
		renderResult(result, _opts, theme, { outputPad }) {
			const { details } = result;
			if (details?.status === "updated") {
				const plan = details.plan;
				if (!plan || plan.steps.length === 0) {
					return new Text(theme.fg("muted", `已清空执行计划 (${details.taskId})`), outputPad, 0);
				}
				const counts = planCounts(plan);
				const notePart = plan.note ? ` · ${theme.fg("muted", plan.note)}` : "";
				const lines = [`${theme.fg("accent", `${counts.done}/${counts.total} steps`)}${notePart}`];
				plan.steps.forEach((step, idx) => {
					const branch = theme.fg("dim", idx === 0 ? "└ " : "  ");
					const row =
						step.status === "done"
							? `${theme.fg("success", "✓")} ${theme.fg("muted", step.title)}`
							: step.status === "in_progress"
								? `${theme.fg("warning", "●")} ${theme.fg("text", step.title)}`
								: `${theme.fg("dim", `○ ${step.title}`)}`;
					lines.push(`${branch}${row}`);
				});
				return new Text(lines.join("\n"), outputPad, 0);
			}
			const text = result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
			return new Text(result.isError ? theme.fg("error", text) : text, outputPad, 0);
		},
	};
}
