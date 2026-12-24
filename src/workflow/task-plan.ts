import { pickLang } from "../i18n/index.ts";

export type PlanStepStatus = "pending" | "in_progress" | "done";
/* Accepts the OpenAI/Codex `"completed"` status alias on input and normalizes it to `"done"` internally. */
export type PlanStepInputStatus = PlanStepStatus | "completed";

export interface PlanStep {
	title: string;
	status: PlanStepStatus;
}

export interface TaskPlanSnapshot {
	note?: string;
	steps: PlanStep[];
	updatedAt: number;
	revision: number;
}

export interface PlanInput {
	note?: string;
	taskId?: string;
	steps?: Array<{
		title: string;
		status: PlanStepInputStatus;
	}>;
	advance?: boolean | number;
}

export type ValidatedPlanAction =
	| { ok: true; mode: "replace"; note?: string; taskId?: string; steps: PlanStep[] }
	| { ok: true; mode: "advance"; count: number; note?: string; taskId?: string }
	| { ok: false; message: string };

export const PLAN_MIN_STEPS = 2;
export const PLAN_MAX_STEPS = 8;
export const PLAN_NOTE_MAX_CHARS = 100;
export const PLAN_STEP_TITLE_MAX_CHARS = 80;
export const PLAN_UPDATED_MESSAGE = "Plan updated";
export const PLAN_CLEARED_MESSAGE = "Plan cleared";
/** Number of consecutive LLM turns without a `plan` update before appending a single-line reminder to an eligible top-level tool_result. */
export const PLAN_REMINDER_TURN_INTERVAL = 8;
/** Top-level tool results that must never carry a stale-plan reminder suffix (lifecycle / control / compaction tools). */
export const PLAN_REMINDER_SKIP_TOOLS: ReadonlySet<string> = new Set([
	"plan",
	"deliver",
	"report",
	"wait",
	"finish_wf",
	"compress",
]);

const INVISIBLE_CHARS = /[\u200b\u200c\u200d\u2060]/gu;
const LINE_BREAK_RE = /[\r\n]/;
const STEP_CHECKBOX_PREFIX = String.raw`\[\s*[xX>~✓✔-]?\s*\]\s*`;
const STEP_NUMBER_PREFIX = String.raw`\d{1,2}(?:[.)]\s+|、\s*)`;
/* A bullet must be followed by whitespace or a checkbox: without that guard a negative number like `-5°C` is misread as a list marker. */
const STEP_BULLET_PREFIX = String.raw`[-*•](?:\s+(?:${STEP_CHECKBOX_PREFIX})?|${STEP_CHECKBOX_PREFIX})`;
const STEP_PREFIX_RE = new RegExp(
	`^\\s*(?:${STEP_BULLET_PREFIX}(?:${STEP_NUMBER_PREFIX})?|${STEP_CHECKBOX_PREFIX}(?:${STEP_NUMBER_PREFIX})?|${STEP_NUMBER_PREFIX})`,
	"u",
);

function hasVisible(text: string): boolean {
	return text.replace(INVISIBLE_CHARS, "").trim().length > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeStepTitle(rawTitle: string): string {
	let title = rawTitle;
	// Strip stacked list/number prefixes to a fixed point so validation and stored-plan re-normalization agree (idempotent).
	for (;;) {
		const next = title.replace(STEP_PREFIX_RE, "").replace(/\s+/g, " ").trim();
		if (next === title) return title;
		title = next;
	}
}

function parsePlanMeta(
	raw: Record<string, unknown>,
): { ok: true; note?: string; taskId?: string } | { ok: false; message: string } {
	const rawNote = raw.note !== undefined && raw.note !== null ? raw.note : raw.explanation;
	let note: string | undefined;
	if (rawNote !== undefined && rawNote !== null) {
		if (typeof rawNote !== "string") {
			return { ok: false, message: "plan note must be a string" };
		}
		if (LINE_BREAK_RE.test(rawNote)) {
			return { ok: false, message: "plan note must not contain line breaks (one short line at the top only)" };
		}
		const trimmedNote = rawNote.replace(/\s+/g, " ").trim();
		if (trimmedNote.length > PLAN_NOTE_MAX_CHARS) {
			return {
				ok: false,
				message: `plan note exceeds the ${PLAN_NOTE_MAX_CHARS}-character limit (currently ${trimmedNote.length})`,
			};
		}
		if (trimmedNote && hasVisible(trimmedNote)) {
			note = trimmedNote;
		}
	}

	let taskId: string | undefined;
	if (raw.taskId !== undefined && raw.taskId !== null) {
		if (typeof raw.taskId !== "string") {
			return { ok: false, message: "plan taskId must be a string" };
		}
		const trimmedId = raw.taskId.trim();
		if (trimmedId) taskId = trimmedId;
	}
	return {
		ok: true,
		...(note ? { note } : {}),
		...(taskId ? { taskId } : {}),
	};
}

/**
 * Validates either mode of the `plan` tool:
 * - full replacement/clear: `{ note?, taskId?, steps: [...] }` (2-8 steps, or `[]` to clear);
 * - lightweight incremental advance: `{ advance: true | 1..8, note?, taskId? }` (marks the current `in_progress` step(s)
 *   `done` and promotes the next `pending` step to `in_progress` without re-emitting every step title).
 */
export function validatePlanAction(
	raw: unknown,
	options: { allowSingleStep?: boolean } = {},
): ValidatedPlanAction {
	if (!isRecord(raw)) {
		return { ok: false, message: "plan argument must be an object (pass steps or advance: true)" };
	}
	const hasStepsField = raw.steps !== undefined || raw.plan !== undefined;
	const rawAdvance = raw.advance;
	if (rawAdvance !== undefined && rawAdvance !== null && rawAdvance !== false) {
		if (hasStepsField) {
			return {
				ok: false,
				message: "plan cannot combine advance and steps in the same call; pass steps to create/rewrite or advance to tick the next step",
			};
		}
		const meta = parsePlanMeta(raw);
		if (!meta.ok) return meta;
		let count: number;
		if (rawAdvance === true) {
			count = 1;
		} else if (
			typeof rawAdvance === "number" &&
			Number.isInteger(rawAdvance) &&
			rawAdvance >= 1 &&
			rawAdvance <= PLAN_MAX_STEPS
		) {
			count = rawAdvance;
		} else {
			return {
				ok: false,
				message: `plan advance must be true or an integer between 1 and ${PLAN_MAX_STEPS}`,
			};
		}
		return {
			ok: true,
			mode: "advance",
			count,
			...(meta.note ? { note: meta.note } : {}),
			...(meta.taskId ? { taskId: meta.taskId } : {}),
		};
	}
	if (!hasStepsField && rawAdvance === false) {
		return {
			ok: false,
			message: `plan requires either steps (${PLAN_MIN_STEPS}-${PLAN_MAX_STEPS} items, or [] to clear) or advance: true`,
		};
	}
	const replaced = validatePlanInput(raw, options);
	if (!replaced.ok) return replaced;
	return {
		ok: true,
		mode: "replace",
		...(replaced.note ? { note: replaced.note } : {}),
		...(replaced.taskId ? { taskId: replaced.taskId } : {}),
		steps: replaced.steps,
	};
}

/**
 * Validates and normalizes the `plan` tool full-list input (absorbing Codex `update_plan`'s minimal anti-abuse design):
 * `steps: []` clears the plan; a non-empty list requires `2-8` steps (trivial or single-step tasks must not open a checklist);
 * tolerates cross-model muscle memory: `completed -> done`, `explanation -> note`, `plan -> steps`, `step -> title`;
 * strips step-title prefixes (numbers and checkboxes such as `1. ` or `- [ ] `) and rejects duplicate step titles;
 * `note` is at most 100 chars and must not contain newlines; every `title` is non-empty, at most 80 chars and newline-free;
 * at most one step may be `in_progress`;
 * with steps but no `in_progress` while some step is `pending`, the first `pending` step is promoted to `in_progress`.
 */
export function validatePlanInput(
	raw: unknown,
	options: { allowSingleStep?: boolean } = {},
): { ok: true; note?: string; taskId?: string; steps: PlanStep[] } | { ok: false; message: string } {
	if (!isRecord(raw)) {
		return { ok: false, message: "plan argument must be an object (with a steps array)" };
	}
	const rawSteps = Array.isArray(raw.steps) ? raw.steps : Array.isArray(raw.plan) ? raw.plan : undefined;
	if (!rawSteps) {
		return { ok: false, message: "plan steps must be an array (2-8 steps; pass [] to clear)" };
	}
	if (rawSteps.length === 1 && !options.allowSingleStep) {
		return {
			ok: false,
			message: `plan is forbidden for trivial or single-step work (a real plan needs ${PLAN_MIN_STEPS}-${PLAN_MAX_STEPS} steps; pass [] to clear); just do the work.`,
		};
	}
	if (rawSteps.length > PLAN_MAX_STEPS) {
		return {
			ok: false,
			message: `plan allows at most ${PLAN_MAX_STEPS} steps (received ${rawSteps.length}); merge the fine-grained steps`,
		};
	}

	const meta = parsePlanMeta(raw);
	if (!meta.ok) return meta;
	const { note, taskId } = meta;

	const steps: PlanStep[] = [];
	const seenTitles = new Set<string>();
	let inProgressCount = 0;
	for (let i = 0; i < rawSteps.length; i += 1) {
		const item = rawSteps[i];
		const rawTitle = isRecord(item)
			? typeof item.title === "string"
				? item.title
				: typeof item.step === "string"
					? item.step
					: undefined
			: undefined;
		if (!isRecord(item) || rawTitle === undefined) {
			return { ok: false, message: `plan step ${i + 1} is missing a valid title string` };
		}
		if (LINE_BREAK_RE.test(rawTitle)) {
			return { ok: false, message: `plan step ${i + 1} title must not contain line breaks or code blocks` };
		}
		const title = normalizeStepTitle(rawTitle);
		if (!hasVisible(title)) {
			return { ok: false, message: `plan step ${i + 1} title cannot be empty` };
		}
		if (title.length > PLAN_STEP_TITLE_MAX_CHARS) {
			return {
				ok: false,
				message: `plan step ${i + 1} title exceeds the ${PLAN_STEP_TITLE_MAX_CHARS}-character limit (currently ${title.length}); no code or long commands`,
			};
		}
		if (seenTitles.has(title)) {
			return {
				ok: false,
				message: `plan has a duplicate step title "${title}"; merge the duplicates`,
			};
		}
		seenTitles.add(title);

		const rawStatus = item.status === "completed" ? "done" : item.status;
		if (rawStatus !== "pending" && rawStatus !== "in_progress" && rawStatus !== "done") {
			return {
				ok: false,
				message: `plan step ${i + 1} has an invalid status (only pending / in_progress / done are supported)`,
			};
		}
		if (rawStatus === "in_progress") inProgressCount += 1;
		steps.push({ title, status: rawStatus });
	}

	if (inProgressCount > 1) {
		return {
			ok: false,
			message: `plan cannot have more than 1 step in_progress (currently ${inProgressCount})`,
		};
	}

	if (steps.length > 0 && inProgressCount === 0) {
		const firstPending = steps.find((step) => step.status === "pending");
		if (firstPending) firstPending.status = "in_progress";
	}

	return {
		ok: true,
		...(note ? { note } : {}),
		...(taskId ? { taskId } : {}),
		steps,
	};
}

/* Computes progress stats and the focused step title from the snapshot. */
export function planCounts(
	plan: Pick<TaskPlanSnapshot, "steps"> | undefined,
): { done: number; total: number; current?: string } {
	if (!plan || !Array.isArray(plan.steps) || plan.steps.length === 0) {
		return { done: 0, total: 0 };
	}
	let done = 0;
	let inProgressTitle: string | undefined;
	let firstPendingTitle: string | undefined;
	for (const step of plan.steps) {
		if (step.status === "done") {
			done += 1;
		} else if (step.status === "in_progress" && !inProgressTitle) {
			inProgressTitle = step.title;
		} else if (step.status === "pending" && !firstPendingTitle) {
			firstPendingTitle = step.title;
		}
	}
	const current = inProgressTitle ?? firstPendingTitle;
	return {
		done,
		total: plan.steps.length,
		...(current ? { current } : {}),
	};
}

/* Zero-token constant receipt the `plan` tool returns to the model on full `steps` writes (mirrors Codex `update_plan`). */
export function formatPlanReceipt(
	plan: Pick<TaskPlanSnapshot, "steps"> | undefined,
	_taskId?: string,
): string {
	const counts = planCounts(plan);
	return counts.total === 0 ? PLAN_CLEARED_MESSAGE : PLAN_UPDATED_MESSAGE;
}

/**
 * Compact one-line progress receipt returned on `plan({ advance: ... })`: because the model did not emit step titles
 * on an advance call, echoing the active and upcoming step titles keeps it oriented at ~15 tokens with zero cache break.
 */
export function formatAdvancePlanReceipt(plan: Pick<TaskPlanSnapshot, "steps"> | undefined): string {
	const counts = planCounts(plan);
	if (counts.total === 0) return PLAN_CLEARED_MESSAGE;
	if (counts.done >= counts.total) return `Plan ${counts.done}/${counts.total} · all done`;
	const steps = plan?.steps ?? [];
	const curIdx = steps.findIndex((step) => step.status === "in_progress");
	if (curIdx !== -1) {
		const curTitle = steps[curIdx]!.title;
		const nextStep =
			steps.find((step, idx) => idx > curIdx && step.status === "pending") ??
			steps.find((step, idx) => idx !== curIdx && step.status === "pending");
		return nextStep
			? `Plan ${counts.done}/${counts.total} · now: ● ${curTitle} (next: ${nextStep.title})`
			: `Plan ${counts.done}/${counts.total} · now: ● ${curTitle} (final step)`;
	}
	return counts.current
		? `Plan ${counts.done}/${counts.total} · now: ● ${counts.current}`
		: `Plan ${counts.done}/${counts.total}`;
}

/**
 * Pure step-advancement transition: ticks `count` unfinished steps (`in_progress` first, then `pending`) to `done`
 * and promotes the next remaining `pending` step to `in_progress`. Calling `advance` on an already-completed plan is
 * an idempotent no-error receipt so an extra tick never triggers error-recovery turns.
 */
export function advancePlanSteps(
	plan: TaskPlanSnapshot | undefined,
	count = 1,
	note?: string,
	now = Date.now(),
):
	| { ok: true; changed: boolean; plan: TaskPlanSnapshot; receipt: string }
	| { ok: false; message: string } {
	if (!plan || !Array.isArray(plan.steps) || plan.steps.length === 0) {
		return {
			ok: false,
			message: `No active plan exists for this task (previous plan is cleared on rework); create one with plan({ steps: [...] }) (${PLAN_MIN_STEPS}-${PLAN_MAX_STEPS} steps) before calling advance.`,
		};
	}
	const ticks = Math.max(1, Math.min(PLAN_MAX_STEPS, Math.floor(count)));
	const nextSteps: PlanStep[] = plan.steps.map((step) => ({ title: step.title, status: step.status }));
	let ticked = 0;
	for (let i = 0; i < ticks; i += 1) {
		const inProgIdx = nextSteps.findIndex((step) => step.status === "in_progress");
		const targetIdx = inProgIdx !== -1 ? inProgIdx : nextSteps.findIndex((step) => step.status === "pending");
		if (targetIdx === -1) break;
		nextSteps[targetIdx]!.status = "done";
		ticked += 1;
	}
	if (ticked > 0 && !nextSteps.some((step) => step.status === "in_progress")) {
		const nextPending = nextSteps.find((step) => step.status === "pending");
		if (nextPending) nextPending.status = "in_progress";
	}
	const nextNote = note !== undefined ? note : plan.note;
	const noteChanged = nextNote !== plan.note;
	if (ticked === 0 && !noteChanged) {
		return {
			ok: true,
			changed: false,
			plan,
			receipt: formatAdvancePlanReceipt(plan),
		};
	}
	const nextPlan: TaskPlanSnapshot = {
		...(nextNote ? { note: nextNote } : {}),
		steps: nextSteps,
		updatedAt: now,
		revision: plan.revision + 1,
	};
	return {
		ok: true,
		changed: true,
		plan: nextPlan,
		receipt: formatAdvancePlanReceipt(nextPlan),
	};
}

/** Monotonic per-work-order plan-write counter so rework round capture cannot collide with a new round's plan even when revision restarts at 1. */
export function stampPlanEpoch(rec: object): void {
	const carrier = rec as { planEpoch?: number };
	carrier.planEpoch = (carrier.planEpoch ?? 0) + 1;
}

/**
 * Conservatively auto-completes the final unfinished step when a task is delivered or settled as `done` while sitting
 * on its very last step (`done === total - 1`, typically "deliver / submit"). When >= 2 steps remain unfinished, the
 * real progress is preserved untouched so deliverables and history never contradict each other or mask skipped work.
 */
export function autoCompleteFinalPlanStep(
	plan: TaskPlanSnapshot | undefined,
	now = Date.now(),
): TaskPlanSnapshot | undefined {
	if (!plan || !Array.isArray(plan.steps) || plan.steps.length === 0) return plan;
	const counts = planCounts(plan);
	if (counts.total === 0 || counts.done !== counts.total - 1) return plan;
	return {
		...(plan.note ? { note: plan.note } : {}),
		steps: plan.steps.map((step) => ({ title: step.title, status: "done" as const })),
		updatedAt: now,
		revision: plan.revision + 1,
	};
}

/**
 * Settles a task's plan when the task is formally closed as `outcome: "done"` (after superior acceptance or
 * read-only/review auto-close): marks any remaining `in_progress`/`pending` steps `done` so archived `done`
 * history rows never retain dangling unfinished steps, while returning `autoClosedSteps` as an objective audit
 * count of how many steps were closed automatically at settlement rather than ticked explicitly during execution.
 */
export function settlePlanOnDone(
	plan: TaskPlanSnapshot | undefined,
	now = Date.now(),
): { plan: TaskPlanSnapshot | undefined; autoClosedSteps: number } {
	if (!plan || !Array.isArray(plan.steps) || plan.steps.length === 0) {
		return { plan, autoClosedSteps: 0 };
	}
	const unfinished = plan.steps.reduce((acc, step) => acc + (step.status === "done" ? 0 : 1), 0);
	if (unfinished === 0) {
		return { plan, autoClosedSteps: 0 };
	}
	return {
		plan: {
			...(plan.note ? { note: plan.note } : {}),
			steps: plan.steps.map((step) => ({ title: step.title, status: "done" as const })),
			updatedAt: now,
			revision: plan.revision + 1,
		},
		autoClosedSteps: unfinished,
	};
}

/** Format a single-line stale-plan nudge suitable for appending to the tail of a top-level `tool_result`. */
export function formatStalePlanReminder(
	plan: Pick<TaskPlanSnapshot, "steps"> | undefined,
	taskId?: string,
): string | undefined {
	const counts = planCounts(plan);
	if (counts.total === 0 || counts.done >= counts.total || !counts.current) return undefined;
	const taskArg = taskId ? `, taskId: "${taskId}"` : "";
	return `[plan: ${counts.done}/${counts.total} still on "${counts.current}" — if you've moved on, call plan({ advance: true${taskArg} }) in parallel with your next tool]`;
}

/** Append a reminder line to the last text block of a tool_result content array without mutating the input array. */
export function appendTextToToolResultContent<T extends { type: string; text?: string }>(
	content: ReadonlyArray<T>,
	suffixLine: string,
): T[] {
	let lastTextIdx = -1;
	for (let i = content.length - 1; i >= 0; i -= 1) {
		if (content[i]?.type === "text" && typeof content[i]?.text === "string") {
			lastTextIdx = i;
			break;
		}
	}
	if (lastTextIdx === -1) return [...content];
	const target = content[lastTextIdx]!;
	const existing = target.text ?? "";
	const sep = existing.length === 0 || existing.endsWith("\n") ? "" : "\n";
	const next = [...content];
	next[lastTextIdx] = { ...target, text: `${existing}${sep}${suffixLine}` };
	return next;
}

/**
 * Per-agent lightweight reminder state machine shared by rack members and foreground Boss.
 *
 * Counts completed top-level LLM turns (`turn_end`) without a `plan` call, and also arms once after context compaction
 * (`compress` / `session_compact`). Never touches nested `codemode` sub-calls (`parentToolCallId`), error results,
 * non-text results, or lifecycle tools, and emits at most one single-line reminder per turn (zero prefix cache break).
 */
/** Minimum dispatched subtasks under a planless root task before emitting a one-shot dynamic plan reminder. */
export const MISSING_PLAN_SUBTASK_THRESHOLD = 3;

export class PlanReminderTracker {
	private turnsSincePlanTouch = 0;
	private planTouchedThisTurn = false;
	private remindedThisTurn = false;
	private compactedPending = false;
	private trackedTaskId: string | undefined;
	private readonly remindedMissingPlanRoots = new Set<string>();
	private readonly interval: number;

	constructor(interval = PLAN_REMINDER_TURN_INTERVAL) {
		this.interval = Math.max(1, Math.floor(interval));
	}

	onTurnStart(): void {
		this.planTouchedThisTurn = false;
		this.remindedThisTurn = false;
	}

	onTurnEnd(): void {
		if (this.planTouchedThisTurn) {
			this.turnsSincePlanTouch = 0;
			this.compactedPending = false;
		} else {
			this.turnsSincePlanTouch += 1;
		}
		this.planTouchedThisTurn = false;
		this.remindedThisTurn = false;
	}

	onPlanTouched(): void {
		this.planTouchedThisTurn = true;
		this.turnsSincePlanTouch = 0;
		this.compactedPending = false;
		this.remindedThisTurn = false;
		// Clear the previously tracked task so switching tasks without `deliver` (e.g. Boss `finish_task` + new root task)
		// binds cleanly on the next due check instead of swallowing the first reminder and delaying it to 2x interval.
		this.trackedTaskId = undefined;
	}

	onCompacted(): void {
		this.compactedPending = true;
	}

	reset(): void {
		this.turnsSincePlanTouch = 0;
		this.planTouchedThisTurn = false;
		this.remindedThisTurn = false;
		this.compactedPending = false;
		this.trackedTaskId = undefined;
		this.remindedMissingPlanRoots.clear();
	}

	isDue(): boolean {
		return (
			!this.remindedThisTurn &&
			!this.planTouchedThisTurn &&
			(this.compactedPending || this.turnsSincePlanTouch >= this.interval)
		);
	}

	maybeBuildReminder(
		event: {
			toolName?: string;
			parentToolCallId?: string;
			isError?: boolean;
			content?: ReadonlyArray<{ type: string; text?: string }>;
		},
		readPlan: () => { taskId?: string; multiTask?: boolean; plan?: TaskPlanSnapshot } | undefined,
	): string | undefined {
		const toolName = event.toolName ?? "";
		if (!event.isError && toolName === "plan") {
			this.onPlanTouched();
			return undefined;
		}
		if (!event.isError && toolName === "deliver") {
			this.reset();
			return undefined;
		}
		if (!event.isError && toolName === "compress") {
			this.onCompacted();
			return undefined;
		}
		if (event.parentToolCallId) return undefined;
		if (event.isError) return undefined;
		if (PLAN_REMINDER_SKIP_TOOLS.has(toolName)) return undefined;
		if (!Array.isArray(event.content) || !event.content.some((c) => c.type === "text" && typeof c.text === "string")) {
			return undefined;
		}
		if (!this.isDue()) return undefined;

		const active = readPlan();
		if (!active || !active.plan) {
			// Reset cooldown unconditionally so long planless sessions probe at most once per interval instead of on every tool_result.
			this.trackedTaskId = active?.taskId;
			this.turnsSincePlanTouch = 0;
			this.compactedPending = false;
			return undefined;
		}
		if (active.taskId && this.trackedTaskId && active.taskId !== this.trackedTaskId) {
			this.trackedTaskId = active.taskId;
			this.turnsSincePlanTouch = 0;
			this.compactedPending = false;
			return undefined;
		}
		this.trackedTaskId = active.taskId;
		const line = formatStalePlanReminder(active.plan, active.multiTask ? active.taskId : undefined);
		if (!line) {
			this.turnsSincePlanTouch = 0;
			this.compactedPending = false;
			return undefined;
		}
		this.turnsSincePlanTouch = 0;
		this.compactedPending = false;
		this.remindedThisTurn = true;
		return line;
	}

	/**
	 * One-shot zero-cache-break dynamic reminder when a root task has dispatched >=3 subtasks without any plan yet.
	 * Emits at most once per root taskId and skips if `plan` was already touched or another reminder fired this turn.
	 */
	maybeBuildMissingPlanReminder(
		event: {
			toolName?: string;
			parentToolCallId?: string;
			isError?: boolean;
			content?: ReadonlyArray<{ type: string; text?: string }>;
		},
		readRootState: () => { rootTaskId: string; hasPlan: boolean; subtaskCount: number } | undefined,
	): string | undefined {
		if (event.toolName !== "create_wf" || event.parentToolCallId || event.isError) return undefined;
		if (this.planTouchedThisTurn || this.remindedThisTurn) return undefined;
		if (!Array.isArray(event.content) || !event.content.some((c) => c.type === "text" && typeof c.text === "string")) {
			return undefined;
		}
		const state = readRootState();
		if (!state || state.hasPlan || state.subtaskCount < MISSING_PLAN_SUBTASK_THRESHOLD) return undefined;
		if (this.remindedMissingPlanRoots.has(state.rootTaskId)) return undefined;
		this.remindedMissingPlanRoots.add(state.rootTaskId);
		this.remindedThisTurn = true;
		return `[Plan hint] Root task ${state.rootTaskId} now has ${state.subtaskCount} subtasks without a plan — call plan({ steps: [...] }) in parallel with your next tool to track phases.`;
	}
}

/**
 * Pick the active/open task whose plan still has unfinished steps so a completed sibling plan (`N/N`) never masks
 * another parallel task's stale plan (`0/4`).
 */
export function selectUnfinishedPlanTask<T extends { taskId: string; state?: string; plan?: TaskPlanSnapshot }>(
	openTasks: ReadonlyArray<T>,
): { taskId: string; multiTask: boolean; plan: TaskPlanSnapshot } | undefined {
	const active = openTasks.filter((t) => (t.state ?? "active") === "active");
	const candidates = active.length > 0 ? active : openTasks;
	const target = candidates.find((t) => t.plan && t.plan.steps.some((step) => step.status !== "done"));
	if (!target?.plan) return undefined;
	return { taskId: target.taskId, multiTask: candidates.length > 1, plan: target.plan };
}

/* Renders the compact tree (tool card, focused view, detail page and re-anchor injection). */
export function renderPlanTreeLines(
	plan: Pick<TaskPlanSnapshot, "note" | "steps">,
	options: { ascii?: boolean; indent?: string; lang?: "en" | "zh" } = {},
): string[] {
	const counts = planCounts(plan);
	if (counts.total === 0) return [];
	const pad = options.indent ?? "";
	const notePart = plan.note?.trim() ? ` · ${plan.note.trim()}` : "";
	const stepUnit = pickLang(options.lang, { en: "steps", zh: "步" });
	const lines = [`${pad}${counts.done}/${counts.total} ${stepUnit}${notePart}`];
	plan.steps.forEach((step, idx) => {
		const branch = idx === 0 ? (options.ascii ? "+-" : "└") : " ";
		const icon =
			step.status === "done"
				? (options.ascii ? "v" : "✓")
				: step.status === "in_progress"
					? (options.ascii ? "*" : "●")
					: (options.ascii ? "o" : "○");
		lines.push(`${pad}${branch} ${icon} ${step.title}`);
	});
	return lines;
}

/* Renders the Markdown section archived into `reports/<taskId>.md` on closeout. */
export function renderPlanMarkdownSection(
	plan: Pick<TaskPlanSnapshot, "note" | "steps"> | undefined,
): string | undefined {
	if (!plan || plan.steps.length === 0) return undefined;
	const counts = planCounts(plan);
	const lines: string[] = [];
	if (plan.note?.trim()) {
		lines.push(`> ${plan.note.trim()}`, "");
	}
	lines.push(`Progress: ${counts.done}/${counts.total}`, "");
	for (const step of plan.steps) {
		const box = step.status === "done" ? "[x]" : step.status === "in_progress" ? "[-]" : "[ ]";
		lines.push(`- ${box} ${step.title}`);
	}
	return lines.join("\n");
}

/* Parses the `plan` field that may exist on disk, silently ignoring structurally broken payloads (tolerates historic single-step data). */
export function normalizeStoredPlan(raw: unknown): TaskPlanSnapshot | undefined {
	if (!isRecord(raw) || !Array.isArray(raw.steps) || raw.steps.length === 0) return undefined;
	const steps: PlanStep[] = [];
	let inProgressCount = 0;
	for (const item of raw.steps) {
		if (!isRecord(item)) return undefined;
		const rawTitle =
			typeof item.title === "string" ? item.title : typeof item.step === "string" ? item.step : undefined;
		if (rawTitle === undefined || LINE_BREAK_RE.test(rawTitle)) return undefined;
		const title = normalizeStepTitle(rawTitle);
		if (!hasVisible(title)) return undefined;
		const rawStatus = item.status === "completed" ? "done" : item.status;
		if (rawStatus !== "pending" && rawStatus !== "in_progress" && rawStatus !== "done") return undefined;
		if (rawStatus === "in_progress") inProgressCount += 1;
		steps.push({ title, status: rawStatus });
	}
	// Lenient on previously accepted snapshots: normalize structurally, but never drop the whole plan just because
	// stricter re-validation (duplicate titles, limits, extra in_progress) disagrees with the stored snapshot.
	if (steps.length > 0 && inProgressCount === 0) {
		const firstPending = steps.find((step) => step.status === "pending");
		if (firstPending) firstPending.status = "in_progress";
	}
	let note: string | undefined;
	if (typeof raw.note === "string") {
		const trimmed = raw.note.replace(/\s+/g, " ").trim();
		if (trimmed && hasVisible(trimmed)) note = trimmed;
	}
	return {
		...(note ? { note } : {}),
		steps,
		updatedAt: typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now(),
		revision: typeof raw.revision === "number" && Number.isFinite(raw.revision) ? raw.revision : 1,
	};
}
