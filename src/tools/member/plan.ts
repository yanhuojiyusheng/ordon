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
import { pickLang, type StewardLanguage } from "../../i18n/index.ts";
import { cardLang, setCardLang } from "../card-lang.ts";

const stepSchema = Type.Object({
	title: Type.String({
		minLength: 1,
		maxLength: PLAN_STEP_TITLE_MAX_CHARS,
		description: `Required: one short verb-object phrase for the step (≤ ${PLAN_STEP_TITLE_MAX_CHARS} characters; no numbers, code or long commands)`,
	}),
	status: Type.Union(
		[
			Type.Literal("pending"),
			Type.Literal("in_progress"),
			Type.Literal("done"),
			Type.Literal("completed"),
		],
		{
			description: "Required: step status: pending / in_progress (at most 1) / done (advance through in_progress rather than batch-completing at the end)",
		},
	),
});

const noteSchema = Type.Optional(
	Type.String({
		maxLength: PLAN_NOTE_MAX_CHARS,
		description: `Optional: a one-line reason only when restructuring the plan or finding a key new fact (≤ ${PLAN_NOTE_MAX_CHARS} characters, no line breaks); leave empty when just ticking steps`,
	}),
);

const stepsArraySchema = Type.Array(stepSchema, {
	maxItems: PLAN_MAX_STEPS,
	description: `Required: full list of ${PLAN_MIN_STEPS}-${PLAN_MAX_STEPS} steps ([] clears it). Keep done steps, mark each finished step done and the next in_progress at every phase switch; skip for 1-2 step work`,
});

const singleTaskParameters = Type.Object({
	note: noteSchema,
	steps: stepsArraySchema,
});

const multiTaskParameters = Type.Object({
	note: noteSchema,
	taskId: Type.Optional(
		Type.String({
			description: "Optional: explicitly name the target taskId when you hold several active tasks; omit it for a single active ticket",
		}),
	),
	steps: stepsArraySchema,
});

const MULTI_TASK_ROLES = new Set(["manager", "worker", "reviewer", "explorer"]);

type MemberPlanDetails =
	| { status: "updated"; taskId: string; note?: string; steps: PlanStep[] }
	| { status: "archived"; taskId?: string; steps: PlanStep[] }
	| { status: "error"; ok: false };

export interface MemberActiveTaskRef {
	taskId: string;
	state?: string;
	reportedDone?: boolean;
	reworkCount?: number;
	deliverableVersion?: number;
}

export function createMemberPlanTool(
	generation: number,
	listOwnOpenTasks: () => MemberActiveTaskRef[],
	emit: EmitMemberEvent,
	role?: string,
	wasRecentlyReportedDone?: (taskId?: string) => boolean,
	getLanguage?: () => StewardLanguage,
) {
	const allowMultiTask = role !== undefined && MULTI_TASK_ROLES.has(role);
	const parameters = allowMultiTask ? multiTaskParameters : singleTaskParameters;
	return defineTool<typeof multiTaskParameters, MemberPlanDetails>({
		name: "plan",
		label: "Plan",
		exposure: "model-only",
		description:
			"Track a 2-8 step checklist for your active task (pass taskId when multiple tasks are active). For ≥3-step work, create it upfront and update promptly at each phase transition—call in parallel with your next tool instead of batch-ticking at the end; mark remaining steps done before deliver (no call needed after submitting); skip for 1-2 step trivial work.",
		promptSnippet: "Track a 2-8 step checklist for ≥3-step tasks; update promptly at each phase transition in parallel with your next tool (finish before deliver).",
		parameters: parameters as typeof multiTaskParameters,
		async execute(_id, params) {
			if (getLanguage) setCardLang(getLanguage());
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
					// Members habitually re-tick every step done or clear the plan after report(done):
					// only when that taskId truly belongs to the member's own pending-review ticket, or this session just submitted it, return a gentle idempotent no-error receipt so isError does not provoke extra recovery turns.
					const isOwnReportedDone =
						allOwn.some((t) => t.taskId === targetTaskId && t.state === "pending_review") ||
						wasRecentlyReportedDone?.(targetTaskId) === true;
					if (isClosingPlan && isOwnReportedDone) {
						return {
							content: [{ type: "text", text: "Plan already archived on deliver" }],
							details: { status: "archived", taskId: targetTaskId, steps: checked.steps },
						};
					}
					return refused(`No unfinished task of yours matches ${targetTaskId}`);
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
							content: [{ type: "text", text: "Plan already archived on deliver" }],
							details: { status: "archived", steps: checked.steps },
						};
					}
					return refused("You have no active task, so there is no need to call plan.");
				}
				if (candidates.length > 1) {
					return refused(
						`You have ${candidates.length} parallel tasks (${candidates.map((t) => t.taskId).join(", ")}); pass taskId explicitly in plan.`,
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
				return refused("The front-end did not pick up this plan update (connection closed); retry later.");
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
			const lang = getLanguage ? getLanguage() : cardLang();
			if (details?.status === "updated") {
				if (details.steps.length === 0) {
					return new Text(theme.fg("muted", pickLang(lang, { en: `Plan cleared (${details.taskId})`, zh: `已清空执行计划 (${details.taskId})` })), outputPad, 0);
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
