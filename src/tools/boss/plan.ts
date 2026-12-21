import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { PlanEntry } from "../../extension/plan-entry.js";
import type { StewardRuntime } from "../../workflow/runtime.js";
import { pickLang } from "../../i18n/index.js";
import { cardLang, setCardLang } from "../card-lang.js";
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
		description: "Short verb-object phrase (no numbering or code)",
	}),
	status: Type.Enum(["pending", "in_progress", "done"], {
		description: "At most 1 in_progress",
	}),
});

const parameters = Type.Object({
	note: Type.Optional(
		Type.String({
			maxLength: PLAN_NOTE_MAX_CHARS,
			description: "One-line reason when restructuring or noting a key fact (no newlines)",
		}),
	),
	wfId: Type.Optional(Type.String({ description: "Target root wfId when several roots are active" })),
	steps: Type.Optional(
		Type.Array(stepSchema, {
			maxItems: PLAN_MAX_STEPS,
			description: `Full ${PLAN_MIN_STEPS}-${PLAN_MAX_STEPS} step list ([] clears); omit when using advance`,
		}),
	),
	advance: Type.Optional(
		Type.Union([Type.Boolean(), Type.Integer({ minimum: 1, maximum: PLAN_MAX_STEPS })], {
			description: "Mark current in_progress step(s) done and advance (omit steps)",
		}),
	),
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
			"Track a 2–8 step checklist for ≥3-step root work: create with steps, then advance at each phase transition in parallel with your next tool instead of batch-ticking at the end.",
		promptSnippet: "Track 2–8 step checklist: advance at each phase transition in parallel with your next tool.",
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			setCardLang(runtime.config?.language);
			const legacyTaskId = (params as { taskId?: string }).taskId;
			const targetId = params.wfId?.trim() || legacyTaskId?.trim() || undefined;
			const result = runtime.updatePlan("boss", {
				...(params.note !== undefined ? { note: params.note } : {}),
				...(targetId ? { taskId: targetId } : {}),
				...(params.steps !== undefined ? { steps: params.steps } : {}),
				...(params.advance !== undefined ? { advance: params.advance } : {}),
			});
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
		renderResult(result, _opts, theme, { outputPad, isError }) {
			const { details } = result;
			if (details?.status === "updated") {
				const plan = details.plan;
				if (!plan || plan.steps.length === 0) {
					return new Text(theme.fg("muted", pickLang(cardLang(), { en: `Plan cleared (${details.taskId})`, zh: `已清空执行计划 (${details.taskId})` })), outputPad, 0);
				}
				const counts = planCounts(plan);
				const notePart = plan.note ? ` · ${theme.fg("muted", plan.note)}` : "";
				const progress = pickLang(cardLang(), {
					en: `${counts.done}/${counts.total} steps`,
					zh: `${counts.done}/${counts.total} 步`,
				});
				const lines = [`${theme.fg("accent", progress)}${notePart}`];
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
			return new Text(isError ? theme.fg("error", text) : text, outputPad, 0);
		},
	};
}
