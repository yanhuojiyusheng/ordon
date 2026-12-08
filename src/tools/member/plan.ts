import { defineTool } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	formatPlanReceipt,
	PLAN_MAX_STEPS,
	PLAN_MIN_STEPS,
	PLAN_NOTE_MAX_CHARS,
	PLAN_STEP_TITLE_MAX_CHARS,
	planCounts,
	validatePlanInput,
	type PlanStep,
} from "../../workflow/task-plan.ts";
import { refused, type EmitMemberEvent } from "./request.ts";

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

const noteSchema = Type.Optional(
	Type.String({
		maxLength: PLAN_NOTE_MAX_CHARS,
		description: `[选填] 仅在调整计划结构或发现关键新事实时用一句话说明原因（≤ ${PLAN_NOTE_MAX_CHARS} 字，禁换行）；常规勾选步骤时留空`,
	}),
);

const stepsArraySchema = Type.Array(stepSchema, {
	maxItems: PLAN_MAX_STEPS,
	description: `[必填] ${PLAN_MIN_STEPS}～${PLAN_MAX_STEPS} 步全量覆盖列表（传 [] 清空）；保留已 done 步骤，琐碎或单步任务严禁调用`,
});

const singleTaskParameters = Type.Object({
	note: noteSchema,
	steps: stepsArraySchema,
});

const multiTaskParameters = Type.Object({
	note: noteSchema,
	taskId: Type.Optional(
		Type.String({
			description: "[选填] 同时持有多条活跃任务时显式指定目标 taskId；单活跃工单省略即可",
		}),
	),
	steps: stepsArraySchema,
});

const MULTI_TASK_ROLES = new Set(["manager", "worker", "reviewer", "planner"]);

type MemberPlanDetails =
	| { status: "updated"; taskId: string; note?: string; steps: PlanStep[] }
	| { status: "archived"; taskId?: string; steps: PlanStep[] }
	| { status: "error"; ok: false };

export interface MemberActiveTaskRef {
	taskId: string;
	state?: string;
}

export function createMemberPlanTool(
	generation: number,
	listOwnOpenTasks: () => MemberActiveTaskRef[],
	emit: EmitMemberEvent,
	role?: string,
	wasRecentlyReportedDone?: (taskId?: string) => boolean,
) {
	const allowMultiTask = role !== undefined && MULTI_TASK_ROLES.has(role);
	const parameters = allowMultiTask ? multiTaskParameters : singleTaskParameters;
	return defineTool<typeof multiTaskParameters, MemberPlanDetails>({
		name: "plan",
		label: "Plan",
		exposure: "model-only",
		description:
			"为当前激活任务维护 2～8 步三态个人清单（全量覆盖、零弹窗、不重锚状态块）。1～2 步或琐碎任务禁调；请在 report(done) 交卷之前更新完成，交卷后无需再调 plan。",
		promptSnippet: "为当前激活任务维护 2～8 步三态清单（1～2 步禁调，交卷前更新，不重锚状态块）。",
		parameters: parameters as typeof multiTaskParameters,
		async execute(_id, params) {
			const checked = validatePlanInput(params);
			if (!checked.ok) return refused(checked.message);

			const allOwn = listOwnOpenTasks();
			const ownOpen = allOwn.filter(
				(t) => t.state === undefined || t.state === "active" || t.state === "queued",
			);
			const isClosingPlan = checked.steps.length === 0 || checked.steps.every((s) => s.status === "done");
			let targetTaskId = checked.taskId;
			if (targetTaskId) {
				const found = ownOpen.find((t) => t.taskId === targetTaskId);
				if (!found) {
					// 成员在 report(done) 之后习惯性补勾全部 done 或清空计划：
					// 仅当该 taskId 确属本人待验收单或本会话刚交卷过，返回温和幂等无错回执，避免 isError 刺激多余恢复轮次。
					const isOwnReportedDone =
						allOwn.some((t) => t.taskId === targetTaskId && t.state === "pending_review") ||
						wasRecentlyReportedDone?.(targetTaskId) === true;
					if (isClosingPlan && isOwnReportedDone) {
						return {
							content: [{ type: "text", text: "Plan already archived on report(done)" }],
							details: { status: "archived", taskId: targetTaskId, steps: checked.steps },
						};
					}
					return refused(`找不到属于你的未结单任务 ${targetTaskId}`);
				}
			} else {
				const active = ownOpen.filter((t) => (t.state ?? "active") === "active");
				const candidates = active.length > 0 ? active : ownOpen;
				if (candidates.length === 0) {
					const hasOwnReportedDone =
						allOwn.some((t) => t.state === "pending_review") ||
						wasRecentlyReportedDone?.() === true;
					if (isClosingPlan && hasOwnReportedDone) {
						return {
							content: [{ type: "text", text: "Plan already archived on report(done)" }],
							details: { status: "archived", steps: checked.steps },
						};
					}
					return refused("你当前没有激活的任务，无需调用 plan。");
				}
				if (candidates.length > 1) {
					return refused(
						`你当前有 ${candidates.length} 条并行任务（${candidates.map((t) => t.taskId).join("、")}），请在 plan 中显式传 taskId。`,
					);
				}
				targetTaskId = candidates[0]!.taskId;
			}

			const updatedAt = Date.now();
			if (!emit({
				kind: "plan",
				generation,
				taskId: targetTaskId,
				...(checked.note ? { note: checked.note } : {}),
				steps: checked.steps,
				updatedAt,
			})) {
				return refused("前台没接住这条 plan 更新（连接已断），请稍后重试。");
			}

			const receipt = formatPlanReceipt({ steps: checked.steps }, targetTaskId);
			return {
				content: [{ type: "text", text: receipt }],
				details: {
					status: "updated",
					taskId: targetTaskId,
					...(checked.note ? { note: checked.note } : {}),
					steps: checked.steps,
				},
			};
		},
		renderResult(result, _opts, theme, { outputPad }) {
			const { details } = result;
			if (details?.status === "updated") {
				if (details.steps.length === 0) {
					return new Text(theme.fg("muted", `已清空执行计划 (${details.taskId})`), outputPad, 0);
				}
				const counts = planCounts({ steps: details.steps });
				const notePart = details.note ? ` · ${theme.fg("muted", details.note)}` : "";
				const lines = [`${theme.fg("accent", `${counts.done}/${counts.total} steps`)}${notePart}`];
				details.steps.forEach((step, idx) => {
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
	});
}
