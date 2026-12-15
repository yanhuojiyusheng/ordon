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
		description: `[required] One short verb-object phrase (≤ ${PLAN_STEP_TITLE_MAX_CHARS} chars; no numbering, code, or long commands)`,
	}),
	status: Type.Union(
		[
			Type.Literal("pending"),
			Type.Literal("in_progress"),
			Type.Literal("done"),
			Type.Literal("completed"),
		],
		{
			description: "[required] Step status: pending / in_progress (at most 1) / done (advance through in_progress rather than batch-completing at the end)",
		},
	),
});

const parameters = Type.Object({
	note: Type.Optional(
		Type.String({
			maxLength: PLAN_NOTE_MAX_CHARS,
			description: `[optional] A one-line reason only when restructuring the plan or discovering a key new fact (≤ ${PLAN_NOTE_MAX_CHARS} chars, no newlines); leave empty for routine step ticking`,
		}),
	),
	taskId: Type.Optional(
		Type.String({
			description: "[optional] Explicit target taskId when several active root tasks are in flight; omit for a single root task",
		}),
	),
	steps: Type.Optional(
		Type.Array(stepSchema, {
			maxItems: PLAN_MAX_STEPS,
			description: `Full list of ${PLAN_MIN_STEPS}–${PLAN_MAX_STEPS} steps ([] clears it). Pass steps when creating/restructuring the plan; for routine progress ticks, omit steps and pass advance: true instead`,
		}),
	),
	advance: Type.Optional(
		Type.Union(
			[
				Type.Boolean(),
				Type.Integer({ minimum: 1, maximum: PLAN_MAX_STEPS }),
			],
			{
				description: `[optional] Lightweight progress tick: pass true (or an integer 1–${PLAN_MAX_STEPS}) without steps to mark the current in_progress step(s) done and advance to the next pending step`,
			},
		),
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
			"Track a 2–8 step checklist for your root task (pass taskId when multiple root tasks are active). For ≥3-step work, create it upfront with steps, then call plan({ advance: true }) (or 1–8) at each phase transition in parallel with your next tool instead of batch-ticking at the end; pass full steps only to create, restructure, or clear ([]). Skip for 1–2 step trivial work.",
		promptSnippet: "Track a 2–8 step checklist for ≥3-step root tasks: create with steps, then advance at each phase transition with plan({ advance: true }) in parallel with your next tool.",
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			setCardLang(runtime.config?.language);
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
					return new Text(theme.fg("muted", pickLang(cardLang(), { en: `Plan cleared (${details.taskId})`, zh: `已清空执行计划 (${details.taskId})` })), outputPad, 0);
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
