export type PlanStepStatus = "pending" | "in_progress" | "done";
/** 入参兼容 OpenAI/Codex 的 `"completed"` 状态别名，内部统一归一化为 `"done"`。 */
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
	steps: Array<{
		title: string;
		status: PlanStepInputStatus;
	}>;
}

export const PLAN_MIN_STEPS = 2;
export const PLAN_MAX_STEPS = 8;
export const PLAN_NOTE_MAX_CHARS = 100;
export const PLAN_STEP_TITLE_MAX_CHARS = 80;
export const PLAN_UPDATED_MESSAGE = "Plan updated";
export const PLAN_CLEARED_MESSAGE = "Plan cleared";

const INVISIBLE_CHARS = /[\u200b\u200c\u200d\u2060]/gu;
const LINE_BREAK_RE = /[\r\n]/;
const STEP_PREFIX_RE =
	/^\s*(?:(?:[-*•]\s*(?:\[[ xX>~✓✔-]\]\s*)?|\[\s*[xX>~✓✔-]?\s*\]\s*)(?:\d{1,2}(?:[.)]\s+|、\s*))?|\d{1,2}(?:[.)]\s+|、\s*))/u;

function hasVisible(text: string): boolean {
	return text.replace(INVISIBLE_CHARS, "").trim().length > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeStepTitle(rawTitle: string): string {
	return rawTitle.replace(STEP_PREFIX_RE, "").replace(/\s+/g, " ").trim();
}

/**
 * 校验并归一化 `plan` 工具入参（吸收 Codex `update_plan` 极简防滥用设计）：
 * - `steps` 传 `[]` 表示清空计划；非空时要求 `2～8` 步（琐碎/单步任务严禁建表）；
 * - 兼容跨模型肌肉记忆：`completed → done`、`explanation → note`、`plan → steps`、`step → title`；
 * - 自动剥离步骤标题前缀序号/复选框（如 `1. `、`- [ ] `），拦截重复步骤标题；
 * - `note <= 100` 字且禁换行；每步 `title` 非空、`<= 80` 字且禁换行；
 * - 同时 `in_progress` 步骤数 `<= 1`；
 * - 若有步骤且 `in_progress` 数为 0，同时存在 `pending` 步骤，自动将首个 `pending` 推进为 `in_progress`。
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

/** 从快照计算进度统计与当前聚焦步骤标题。 */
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

/** `plan` 工具返回给模型的零 Token 常量回执（对齐 Codex `update_plan`，绝不把步骤表或长 ID 回吐进上下文）。 */
export function formatPlanReceipt(
	plan: Pick<TaskPlanSnapshot, "steps"> | undefined,
	_taskId?: string,
): string {
	const counts = planCounts(plan);
	return counts.total === 0 ? PLAN_CLEARED_MESSAGE : PLAN_UPDATED_MESSAGE;
}

/** 渲染紧凑树形结构（用于工具卡片、聚焦视图、详情页与重锚注入）。 */
export function renderPlanTreeLines(
	plan: Pick<TaskPlanSnapshot, "note" | "steps">,
	options: { ascii?: boolean; indent?: string } = {},
): string[] {
	const counts = planCounts(plan);
	if (counts.total === 0) return [];
	const pad = options.indent ?? "";
	const notePart = plan.note?.trim() ? ` · ${plan.note.trim()}` : "";
	const lines = [`${pad}${counts.done}/${counts.total} steps${notePart}`];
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

/** 渲染结单归档进 `reports/<taskId>.md` 的 Markdown 段落。 */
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

/** 解析磁盘中可能存在的 `plan` 字段，结构损坏时安全忽略（兼容历史单步落盘数据）。 */
export function normalizeStoredPlan(raw: unknown): TaskPlanSnapshot | undefined {
	if (!isRecord(raw) || !Array.isArray(raw.steps) || raw.steps.length === 0) return undefined;
	const checked = validatePlanInput({ note: raw.note, steps: raw.steps }, { allowSingleStep: true });
	if (!checked.ok || checked.steps.length === 0) return undefined;
	return {
		...(checked.note ? { note: checked.note } : {}),
		steps: checked.steps,
		updatedAt: typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now(),
		revision: typeof raw.revision === "number" && Number.isFinite(raw.revision) ? raw.revision : 1,
	};
}
