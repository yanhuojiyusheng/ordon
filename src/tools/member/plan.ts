import { defineTool } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	advancePlanSteps,
	formatPlanReceipt,
	PLAN_MAX_STEPS,
	PLAN_MIN_STEPS,
	PLAN_NOTE_MAX_CHARS,
	PLAN_STEP_TITLE_MAX_CHARS,
	planCounts,
	validatePlanAction,
	type PlanStep,
	type TaskPlanSnapshot,
} from "../../workflow/task-plan.ts";
import { nextRequestId, refused, type CallHostRpc, type EmitMemberEvent } from "./request.ts";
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

const stepsArraySchema = Type.Optional(
	Type.Array(stepSchema, {
		maxItems: PLAN_MAX_STEPS,
		description: `Full list of ${PLAN_MIN_STEPS}-${PLAN_MAX_STEPS} steps ([] clears it). Pass steps when creating/restructuring the plan; for routine progress ticks, omit steps and pass advance: true instead`,
	}),
);

const advanceSchema = Type.Optional(
	Type.Union(
		[
			Type.Boolean(),
			Type.Integer({ minimum: 1, maximum: PLAN_MAX_STEPS }),
		],
		{
			description: `Lightweight progress tick: pass true (or an integer 1-${PLAN_MAX_STEPS}) without steps to mark the current in_progress step(s) done and advance to the next pending step in ~10 tokens`,
		},
	),
);

const singleTaskParameters = Type.Object({
	note: noteSchema,
	steps: stepsArraySchema,
	advance: advanceSchema,
});

const multiTaskParameters = Type.Object({
	note: noteSchema,
	taskId: Type.Optional(
		Type.String({
			description: "Optional: explicitly name the target taskId when you hold several active tasks; omit it for a single active ticket",
		}),
	),
	steps: stepsArraySchema,
	advance: advanceSchema,
});

const MULTI_TASK_ROLES = new Set(["manager", "worker", "reviewer", "explorer"]);

type MemberPlanDetails =
	| { status: "updated"; taskId: string; note?: string; steps: PlanStep[] }
	| { status: "archived"; taskId?: string; steps: PlanStep[] }
	| { status: "unknown"; ok: false; requestId: string }
	| { status: "error"; ok: false };

export interface MemberActiveTaskRef {
	taskId: string;
	state?: string;
	reportedDone?: boolean;
	reworkCount?: number;
	deliverableVersion?: number;
	plan?: TaskPlanSnapshot;
}

function extractPlanSteps(raw: unknown): PlanStep[] {
	if (!Array.isArray(raw)) return [];
	const out: PlanStep[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const rec = item as { title?: unknown; status?: unknown };
		if (
			typeof rec.title === "string" &&
			(rec.status === "pending" || rec.status === "in_progress" || rec.status === "done")
		) {
			out.push({ title: rec.title, status: rec.status });
		}
	}
	return out;
}

export function createMemberPlanTool(
	generation: number,
	listOwnOpenTasks: () => MemberActiveTaskRef[],
	emit: EmitMemberEvent,
	role?: string,
	wasRecentlyReportedDone?: (taskId?: string) => boolean,
	getLanguage?: () => StewardLanguage,
	callHost?: CallHostRpc,
) {
	const allowMultiTask = role !== undefined && MULTI_TASK_ROLES.has(role);
	const parameters = allowMultiTask ? multiTaskParameters : singleTaskParameters;
	return defineTool<typeof multiTaskParameters, MemberPlanDetails>({
		name: "plan",
		label: "Plan",
		exposure: "model-only",
		description:
			"Track a 2-8 step checklist for your active task (pass taskId when multiple tasks are active). For ≥3-step work, create it upfront with steps, then call plan({ advance: true }) (or 1-8) at each phase transition in parallel with your next tool instead of batch-ticking at the end; pass full steps only to create, restructure, or clear ([]). Skip for 1-2 step trivial work.",
		promptSnippet: "Track a 2-8 step checklist for ≥3-step tasks: create with steps, then advance at each phase transition with plan({ advance: true }) in parallel with your next tool.",
		parameters: parameters as typeof multiTaskParameters,
		async execute(_id, params) {
			if (getLanguage) setCardLang(getLanguage());
			const checked = validatePlanAction(params);
			if (!checked.ok) return refused(checked.message);

			const allOwn = listOwnOpenTasks();
			const ownOpen = allOwn.filter(
				(t) => t.state === undefined || t.state === "active" || t.state === "queued",
			);
			const isClosingOrAdvancing =
				checked.mode === "advance" ||
				checked.steps.length === 0 ||
				checked.steps.every((s) => s.status === "done");
			let targetTaskId = checked.taskId;
			let targetTaskRef: MemberActiveTaskRef | undefined;
			if (targetTaskId) {
				const found = ownOpen.find((t) => t.taskId === targetTaskId);
				if (!found) {
					// Members habitually re-tick or advance right after deliver: when that taskId truly belongs to the
					// member's own pending-review ticket (or was just submitted in this session), return a gentle
					// idempotent no-error receipt so isError does not provoke extra recovery turns.
					const isOwnReportedDone =
						allOwn.some((t) => t.taskId === targetTaskId && t.state === "pending_review") ||
						wasRecentlyReportedDone?.(targetTaskId) === true;
					if (isClosingOrAdvancing && isOwnReportedDone) {
						return {
							content: [{ type: "text", text: "Plan already archived on deliver" }],
							details: {
								status: "archived",
								taskId: targetTaskId,
								steps: checked.mode === "replace" ? checked.steps : [],
							},
						};
					}
					return refused(`No unfinished task of yours matches ${targetTaskId}`);
				}
				targetTaskRef = found;
			} else {
				const active = ownOpen.filter((t) => (t.state ?? "active") === "active");
				const candidates = active.length > 0 ? active : ownOpen;
				if (candidates.length === 0) {
					const hasOwnReportedDone =
						allOwn.some((t) => t.state === "pending_review") ||
						wasRecentlyReportedDone?.() === true;
					if (isClosingOrAdvancing && hasOwnReportedDone) {
						return {
							content: [{ type: "text", text: "Plan already archived on deliver" }],
							details: {
								status: "archived",
								steps: checked.mode === "replace" ? checked.steps : [],
							},
						};
					}
					return refused("You have no active task, so there is no need to call plan.");
				}
				if (candidates.length > 1) {
					return refused(
						`You have ${candidates.length} parallel tasks (${candidates.map((t) => t.taskId).join(", ")}); pass taskId explicitly in plan.`,
					);
				}
				targetTaskRef = candidates[0]!;
				targetTaskId = targetTaskRef.taskId;
			}

			const updatedAt = Date.now();
			// Real rack run: synchronize over member_rpc so `advance` reads & commits atomically against the host ledger
			// (avoiding async emit/disk-read races) and returns the authoritative next-step receipt inline.
			if (callHost) {
				const requestId = nextRequestId("plan");
				const reply = await callHost({
					kind: "plan",
					requestId,
					generation,
					taskId: targetTaskId,
					...(checked.note ? { note: checked.note } : {}),
					...(checked.mode === "advance" ? { advance: checked.count } : { steps: checked.steps }),
					updatedAt,
				});
				if (!reply.ok) {
					// A timed-out/aborted RPC only drops the rack-local wait entry: the host may already have applied the plan
					// update (an `advance` is not idempotent, so blindly retrying would tick one extra step). Keep the
					// `unknown` status and requestId, matching `dispatchMemberRequest` semantics.
					if (reply.details?.status === "unknown") {
						return {
							content: [
								{
									type: "text" as const,
									text: `${reply.text}\n\nFor plan specifically: this update for task ${targetTaskId} may already have been applied. Check the current plan (get_task) before retrying; do not resend an advance blindly.`,
								},
							],
							details: { status: "unknown" as const, ok: false as const, requestId },
							isError: true,
						};
					}
					return refused(reply.text, requestId);
				}
				const replySteps = extractPlanSteps(reply.details?.steps);
				const replyNote = typeof reply.details?.note === "string" ? reply.details.note : checked.note;
				const replyTaskId = typeof reply.details?.taskId === "string" ? reply.details.taskId : targetTaskId;
				if (reply.details?.planStatus === "archived") {
					return {
						content: [{ type: "text", text: reply.text }],
						details: { status: "archived", taskId: replyTaskId, steps: replySteps },
					};
				}
				return {
					content: [{ type: "text", text: reply.text }],
					details: {
						status: "updated",
						taskId: replyTaskId,
						...(replyNote ? { note: replyNote } : {}),
						steps: checked.mode === "replace" && replySteps.length === 0 ? checked.steps : replySteps,
					},
				};
			}

			// Legacy unit stubs without a host RPC channel: fall back to one-way event emission.
			if (checked.mode === "advance") {
				const localAdvanced = targetTaskRef?.plan
					? advancePlanSteps(targetTaskRef.plan, checked.count, checked.note, updatedAt)
					: undefined;
				if (localAdvanced && !localAdvanced.ok) return refused(localAdvanced.message);
				if (
					!emit({
						kind: "plan",
						generation,
						taskId: targetTaskId,
						...(checked.note ? { note: checked.note } : {}),
						advance: checked.count,
						updatedAt,
					})
				) {
					return refused("The front-end did not pick up this plan update (connection closed); retry later.");
				}
				const steps = localAdvanced?.ok ? localAdvanced.plan.steps : [];
				const note = localAdvanced?.ok ? localAdvanced.plan.note : checked.note;
				return {
					content: [{ type: "text", text: localAdvanced?.ok ? localAdvanced.receipt : formatPlanReceipt({ steps }, targetTaskId) }],
					details: {
						status: "updated",
						taskId: targetTaskId,
						...(note ? { note } : {}),
						steps,
					},
				};
			}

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
