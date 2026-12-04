/**
 * 编制草案（plan draft）：boss 动手前必须先交出来、由用户确认的那一页。
 *
 * 仿 pi-goal-x 的 `/goal` → `propose_goal_draft` → 确认框：
 *   1. `/steward <任务>` 把任务发给 boss，同时进入「草案期」；
 *   2. 草案期里 **hire / talk 被硬拦**（`blockedByDraft`），boss 只能查资料、想方案；
 *   3. boss 调 `propose_plan` 交草案 → 弹确认框（Confirm / 继续聊 / 取消）；
 *   4. 确认后写入 `.pi/steward/plan.md`，并记一条 custom session entry（压缩/切树后能恢复）。
 *
 * 为什么不复用 pi-goal-x 的 propose_goal_draft：草案要的是「人的编制表 + 任务计划」，
 * 不是 goal 的验收契约。计划是给 boss 自己看的（成员不该被它绑死分工），
 * 所以 plan.md 只注入给 boss，不进成员的 prompt。
 */

import type { Role } from "../team/types.js";

/** 草案里的一位成员。 */
export interface DraftMember {
	/** 稳定 ASCII id，做目录与文件名。 */
	name: string;
	/** 叫出口的人名（阿岩、小满）。 */
	codename: string;
	role: Role;
	department: string;
	/** 这个人负责哪一块（写清楚边界，别写「协助」）。 */
	responsibility: string;
}

export type PlanStepStatus = "pending" | "done" | "skipped";

/** 草案的一步计划。`owner` 可用成员 name 或 codename；步骤可暂时不指派。 */
export interface DraftStep {
	/** 稳定步骤编号（默认 `step-1`, `step-2`, ...），供 `get_task` / `finish_task` 引用。 */
	id?: string;
	title: string;
	owner?: string;
	/** 验收标准：怎么算这步做完了。 */
	done?: string;
	/** 步骤进度状态（由 boss 调 `finish_task({ taskId: "step-N" })` 推进）。 */
	status?: PlanStepStatus;
}

export function stepIdOf(step: DraftStep, index: number): string {
	return step.id?.trim() || `step-${index + 1}`;
}

export function findPlanStep(
	draft: PlanDraft | undefined,
	rawId: string,
): { step: DraftStep; index: number; id: string } | undefined {
	if (!draft || draft.steps.length === 0) return undefined;
	const clean = rawId.trim().toLowerCase();
	if (!clean) return undefined;
	for (let i = 0; i < draft.steps.length; i += 1) {
		const step = draft.steps[i]!;
		const id = stepIdOf(step, i);
		if (id.toLowerCase() === clean) return { step, index: i, id };
	}
	const numMatch = /^(?:step[-_ ]?)?([1-9][0-9]*)$/.exec(clean);
	if (numMatch) {
		const idx = Number(numMatch[1]) - 1;
		if (idx >= 0 && idx < draft.steps.length) {
			const step = draft.steps[idx]!;
			return { step, index: idx, id: stepIdOf(step, idx) };
		}
	}
	return undefined;
}

export interface PlanDraft {
	/** 用户原话（不改写，只用于展示与对账）。 */
	task: string;
	/** 一段话说明这个任务怎么拆。 */
	approach?: string;
	members: DraftMember[];
	steps: DraftStep[];
	/** 整体验收标准。 */
	acceptance?: string;
	/** 边界：不准碰什么。 */
	boundaries?: string;
	/** 卡住怎么办，默认「停下问用户」。 */
	blocked?: string;
}

/**
 * 草案当前处于什么阶段。
 *
 * - `idle`     还没接活
 * - `drafting` 草案已交，等用户确认（hire/talk 被硬拦）
 * - `confirmed` 用户确认，计划已落盘
 * - `cancelled` 用户明确取消（报告 M4）：**不再是 drafting**，但也不是 confirmed ——
 *   以前取消直接回到 `idle`，而 `idle` 也能 hire/talk，等于「取消 = 解禁」。
 *   取消是终态：要重新开工得先交一份新草案。
 */
export type DraftPhase = "idle" | "drafting" | "confirmed" | "cancelled";

/** 计划文件的落盘形状（`.pi/steward/plan.md` 是人读的，这份是机读的）。 */
export interface StoredPlan {
	version: 1;
	task: string;
	confirmedAt: string;
	draft: PlanDraft;
}

const ROLE_SET = new Set<Role>(["boss", "manager", "worker", "reviewer", "planner"]);

/**
 * 步骤可以指派给 boss 自己。
 *
 * boss 的活（验收、核对 diff、收尾）本来就不该招人来做，草案里写 `owner: "boss"` 是常态；
 * 以前把它当「外人」直接拒单，实测 boss 交一次计划就被打回，只能改口成「继续聊」。
 */
const SELF_OWNERS = new Set(["boss", "me", "self", "我"]);

/** 把模型给的东西收成合法草案：缺字段补默认值，别让一次小失误整单失败。 */
/** 草案里的部门名：空格/兜底名都归成「直属 boss」（空串）。 */
function normDept(raw: unknown): string {
	const text = String(raw ?? "").trim();
	return text === "general" || text === "全局" || text === "默认" ? "" : text;
}

export function normalizeDraft(raw: unknown, task: string): PlanDraft {
	const input = (raw ?? {}) as Partial<PlanDraft>;
	const members = Array.isArray(input.members) ? input.members : [];
	const steps = Array.isArray(input.steps) ? input.steps : [];
	return {
		task: (typeof input.task === "string" && input.task.trim()) || task || "(未提供任务)",
		approach: typeof input.approach === "string" ? input.approach.trim() : undefined,
		members: members.map((m, i) => {
			const member = (m ?? {}) as Partial<DraftMember>;
			const name = String(member.name ?? `m${i + 1}`).trim() || `m${i + 1}`;
			return {
				name,
				codename: String(member.codename ?? name).trim() || name,
				role: ROLE_SET.has(member.role as Role) ? (member.role as Role) : "worker",
				// 空部门 = 直属 boss（旧数据里的 "general" 也归到这里）。
				department: normDept(member.department),
				responsibility: String(member.responsibility ?? "").trim(),
			};
		}),
		steps: steps.map((s, i) => {
			const step = (s ?? {}) as Partial<DraftStep>;
			const status: PlanStepStatus = step.status === "done" || step.status === "skipped" ? step.status : "pending";
			return {
				id: typeof step.id === "string" && step.id.trim() ? step.id.trim() : `step-${i + 1}`,
				title: String(step.title ?? `步骤 ${i + 1}`).trim() || `步骤 ${i + 1}`,
				owner: step.owner ? String(step.owner).trim() || undefined : undefined,
				done: step.done ? String(step.done).trim() || undefined : undefined,
				status,
			};
		}),
		acceptance: typeof input.acceptance === "string" ? input.acceptance.trim() : undefined,
		boundaries: typeof input.boundaries === "string" ? input.boundaries.trim() : undefined,
		blocked: typeof input.blocked === "string" ? input.blocked.trim() : undefined,
	};
}

/** 草案能不能提交：至少要有目标和一条计划，或者一位成员。空草案不算。 */
/**
 * 超长计划的兜底入口（报告 M10）。
 *
 * 审批框是 overlay，终端矮的时候只能看到一部分：以前框里只给「确认 / 继续聊 / 取消」，
 * 用户想看完再决定就只能盲点。现在框里会多一行指向 `plan.md` 与 `/steward plan`，
 * 而 `/steward plan` 走 notify（一个能滚动的面板），完整正文读得到。
 * 这条常量被单测与 check-docs 一起钉住，防止文案又退回「只能看一部分」。
 */
export const LONG_PLAN_HINT = "计划看不下时：/steward plan 看全文（也会暂存到 .pi/steward/plan.draft.md）";

/**
 * 计划是否「长到审批框装不下」：宽约 60 列的框里，超过 18 行就基本看不全
 * （标题 4 行 + 三个按钮 3 行 + 上下边距）。
 */
export const PLAN_OVERFLOW_ROWS = 18;

/** 草案正文行数（不含弹框按钮）。 */
export function planRowCount(lines: readonly string[]): number {
	return lines.length;
}

/**
 * 把草案暂存到磁盘（`plan.draft.md`）。
 *
 * 为什么要落盘而不是只在内存：审批框里看不全时，用户要用 `/steward plan`
 * 去别处看；其它前台（另一个终端）也要能看见同一份草案。
 */
export function stashDraftMarkdown(draft: PlanDraft, at = new Date().toISOString()): string {
	const lines = [`# 编制草案（未确认）`, "", `- 暂存时间：${at}`, ...renderPlanMarkdown(draft, at).split("\n").slice(2)];
	return lines.join("\n");
}

export function validateDraft(draft: PlanDraft): { ok: true } | { ok: false; message: string } {
	if (!draft.task.trim()) return { ok: false, message: "草案缺少任务（task）。" };
	if (draft.steps.length === 0 && draft.members.length === 0) {
		return { ok: false, message: "草案至少要写清要做什么（steps）或需要谁（members）。" };
	}
	const names = new Set<string>();
	const codenames = new Set<string>();
	for (const member of draft.members) {
		if (!/^[A-Za-z0-9._-]+$/.test(member.name)) {
			return { ok: false, message: `成员 name 只能用字母数字和 . _ -：${member.name}` };
		}
		if (names.has(member.name)) return { ok: false, message: `草案里有重名成员：${member.name}` };
		names.add(member.name);
		if (member.codename) codenames.add(member.codename);
		if (!member.responsibility) {
			return { ok: false, message: `成员 ${member.codename}(${member.name}) 没写负责什么（responsibility）。` };
		}
	}
	for (const step of draft.steps) {
		if (step.owner && !SELF_OWNERS.has(step.owner.toLowerCase()) && !names.has(step.owner) && !codenames.has(step.owner)) {
			return { ok: false, message: `步骤「${step.title}」指派给了不在草案成员里的人：${step.owner}` };
		}
	}
	return { ok: true };
}

/**
 * 先校验、再暂存（报告 M4 的前半句）。
 *
 * 以前是「先存进 runtime.draft、再校验」：一次结构不合法（步骤指派给不在名单里的人）
 * 的草案会留在内存里，用户在弹框里点「确认」时才被打回，此时 phase 还停在 drafting。
 * 现在返回 `{ ok: false }` 时调用方**不要**把草案交给运行时，草案不会污染后续状态。
 */
export function checkDraft(raw: unknown, task: string): { ok: true; draft: PlanDraft } | { ok: false; message: string; draft: PlanDraft } {
	const draft = normalizeDraft(raw, task);
	const verdict = validateDraft(draft);
	if (!verdict.ok) return { ok: false, message: verdict.message, draft };
	return { ok: true, draft };
}

/** 计划文件里的人读版（`.pi/steward/plan.md`）。 */
export function renderPlanMarkdown(draft: PlanDraft, confirmedAt: string): string {
	const lines: string[] = [];
	lines.push(`# 编制计划`);
	lines.push("");
	lines.push(`- 任务：${draft.task}`);
	lines.push(`- 确认时间：${confirmedAt}`);
	lines.push("");
	if (draft.approach) {
		lines.push(`## 怎么做`);
		lines.push("");
		lines.push(draft.approach);
		lines.push("");
	}
	lines.push(`## 成员`);
	lines.push("");
	if (draft.members.length === 0) {
		lines.push("- （这份计划不含新增成员）");
	} else {
		for (const m of draft.members) {
			lines.push(`- **${m.codename}**（\`${m.name}\`）· ${m.role}/${m.department || "boss 直属"}`);
			lines.push(`  - 负责：${m.responsibility}`);
		}
	}
	lines.push("");
	lines.push(`## 计划`);
	lines.push("");
	if (draft.steps.length === 0) {
		lines.push("- （无分步计划）");
	} else {
		draft.steps.forEach((step, i) => {
			const id = stepIdOf(step, i);
			const mark = step.status === "done" ? "[x]" : step.status === "skipped" ? "[~]" : "[ ]";
			const owner = step.owner ? ` — @${step.owner}` : "";
			lines.push(`${i + 1}. ${mark} ${id} · ${step.title}${owner}`);
			if (step.done) lines.push(`   - 验收：${step.done}`);
		});
	}
	lines.push("");
	if (draft.acceptance) {
		lines.push(`## 验收标准`);
		lines.push("");
		lines.push(draft.acceptance);
		lines.push("");
	}
	if (draft.boundaries) {
		lines.push(`## 边界`);
		lines.push("");
		lines.push(draft.boundaries);
		lines.push("");
	}
	lines.push(`## 卡住怎么办`);
	lines.push("");
	lines.push(draft.blocked || "停下问用户，不要自己扩大范围。");
	lines.push("");
	return lines.join("\n");
}

/** 确认框里显示的内容（纯文本，交给 ui.custom 画）。 */
export function renderPlanConfirmation(draft: PlanDraft): string[] {
	const lines: string[] = [];
	lines.push(`任务：${draft.task}`);
	if (draft.approach) lines.push("", draft.approach);
	lines.push("", `成员（${draft.members.length}）：`);
	if (draft.members.length === 0) lines.push("  · 无（沿用现有团队）");
	for (const m of draft.members) {
		lines.push(`  · ${m.codename}(${m.name}) · ${m.role}/${m.department || "boss 直属"}`);
		if (m.responsibility) lines.push(`    负责：${m.responsibility}`);
	}
	lines.push("", `计划（${draft.steps.length} 步）：`);
	if (draft.steps.length === 0) lines.push("  · 无分步计划");
	draft.steps.forEach((step, i) => {
		lines.push(`  ${i + 1}. ${step.title}${step.owner ? `  @${step.owner}` : ""}`);
		if (step.done) lines.push(`     验收：${step.done}`);
	});
	if (draft.acceptance) lines.push("", `验收：${draft.acceptance}`);
	if (draft.boundaries) lines.push(`边界：${draft.boundaries}`);
	return lines;
}

function compactInline(text: string, limit: number): { text: string; truncated: boolean } {
	const flat = text.replace(/\s+/g, " ").trim();
	if (flat.length <= limit) return { text: flat, truncated: false };
	return { text: `${flat.slice(0, Math.max(1, limit - 1))}…`, truncated: true };
}

/**
 * 计划注入给 boss 的精简游标段（对标 pi-goal-x compact-v2）：
 * - 统一使用纯 `[TASKS ...]` 段落，无 XML 标签；
 * - 只展示 Current（带有限长 Done when）+ Next + 剩余计数 + 压缩 Boundaries；
 * - 完整计划与步骤详情通过 `get_task()` 按需拉取，步骤进度通过 `finish_task({ taskId: "step-N" })` 推进。
 */
export function planContext(draft: PlanDraft | undefined, resolveOwner?: (owner: string) => string): string {
	if (!draft) return "";
	const steps = draft.steps;
	const boundaries = draft.boundaries?.trim() ?? "";
	if (steps.length === 0 && !boundaries) return "";

	const doneCount = steps.filter((s) => s.status === "done").length;
	const skippedCount = steps.filter((s) => s.status === "skipped").length;
	const pending = steps
		.map((step, index) => ({ step, index, id: stepIdOf(step, index) }))
		.filter(({ step }) => step.status !== "done" && step.status !== "skipped");

	const headerParts = steps.length > 0
		? [`${doneCount}/${steps.length} done`, ...(skippedCount > 0 ? [`${skippedCount} skipped`] : [])]
		: [];
	const lines = [headerParts.length > 0 ? `[TASKS ${headerParts.join(" · ")}]` : "[TASKS]"];

	const formatOwner = (owner?: string): string => {
		if (!owner) return "";
		const clean = owner.trim();
		if (!clean) return "";
		if (SELF_OWNERS.has(clean.toLowerCase())) return " @boss";
		const label = resolveOwner ? resolveOwner(clean) : clean;
		return ` @${label}`;
	};

	const [current, next, ...rest] = pending;
	if (current) {
		const title = compactInline(current.step.title, 120);
		lines.push(`Current: ${current.id} · ${title.text}${formatOwner(current.step.owner)}`);
		if (current.step.done) {
			const done = compactInline(current.step.done, 240);
			const more = done.truncated ? ` [more: get_task({ taskId: "${current.id}" })]` : "";
			lines.push(`  Done when: ${done.text}${more}`);
		}
	} else if (steps.length > 0) {
		lines.push(`All ${steps.length} planned tasks finished.`);
	}
	if (next) {
		const title = compactInline(next.step.title, 120);
		lines.push(`Next: ${next.id} · ${title.text}${formatOwner(next.step.owner)}`);
	}
	if (rest.length > 0) {
		lines.push(`${rest.length} other tasks omitted. Full plan: get_task({ section: "plan" }) | Assigned: get_task()`);
	} else if (steps.length > 0) {
		lines.push('Full plan: get_task({ section: "plan" }) | Assigned: get_task()');
	}
	if (boundaries) {
		const bounded = compactInline(boundaries, 240);
		const more = bounded.truncated ? ' [more: get_task({ section: "plan" })]' : "";
		lines.push(`Boundaries: ${bounded.text}${more}`);
	}
	return lines.join("\n");
}

/** 供 `get_task()` 返回的完整计划正文（无截断）；尚未生成草案时仍返回完整的当前目标。 */
export function renderFullPlanDetail(
	draft: PlanDraft | undefined,
	resolveOwner?: (owner: string) => string,
	currentTask?: string,
): string {
	if (!draft) {
		const goal = currentTask?.trim();
		return goal ? `[GOAL]\n${goal}\n\n当前尚未生成或确认计划草案。` : "当前没有已确认的计划。";
	}
	const formatOwner = (owner?: string): string => {
		if (!owner) return "";
		const clean = owner.trim();
		if (!clean) return "";
		if (SELF_OWNERS.has(clean.toLowerCase())) return " @boss";
		return ` @${resolveOwner ? resolveOwner(clean) : clean}`;
	};
	const lines: string[] = [`[GOAL]\n${draft.task || currentTask?.trim() || "(无目标)"}`];
	if (draft.approach) lines.push(`[APPROACH]\n${draft.approach}`);
	if (draft.steps.length > 0) {
		const doneCount = draft.steps.filter((s) => s.status === "done").length;
		const stepLines = [`[PLAN TASKS ${doneCount}/${draft.steps.length} done]`];
		draft.steps.forEach((step, i) => {
			const id = stepIdOf(step, i);
			const mark = step.status === "done" ? "[x]" : step.status === "skipped" ? "[~]" : "[ ]";
			stepLines.push(`${mark} ${id} · ${step.title}${formatOwner(step.owner)}`);
			if (step.done) stepLines.push(`  验收：${step.done}`);
		});
		lines.push(stepLines.join("\n"));
	}
	if (draft.acceptance) lines.push(`[ACCEPTANCE]\n${draft.acceptance}`);
	if (draft.boundaries) lines.push(`[BOUNDARIES]\n${draft.boundaries}`);
	if (draft.blocked) lines.push(`[BLOCKED POLICY]\n${draft.blocked}`);
	return lines.join("\n\n");
}

/** 供 `get_task({ taskId: "step-N" })` 返回的单条计划步骤完整详情。 */
export function renderPlanStepDetail(
	draft: PlanDraft | undefined,
	rawId: string,
	resolveOwner?: (owner: string) => string,
): string | undefined {
	const found = findPlanStep(draft, rawId);
	if (!found) return undefined;
	const { step, id } = found;
	const owner = step.owner
		? (SELF_OWNERS.has(step.owner.toLowerCase()) ? "boss" : (resolveOwner ? resolveOwner(step.owner) : step.owner))
		: "未指派";
	const lines = [
		`[TASK ${id}]`,
		`状态：${step.status ?? "pending"}`,
		`负责人：${owner}`,
		`标题：${step.title}`,
	];
	if (step.done) lines.push(`验收：${step.done}`);
	if (draft?.boundaries) lines.push(`边界：${draft.boundaries}`);
	return lines.join("\n");
}

/** 横幅上显示的任务名：太长就截断，别把上沿撑爆。 */
export function planTitle(draft: PlanDraft | undefined, fallback: string | undefined): string | undefined {
	const title = draft?.task ?? fallback;
	if (!title) return undefined;
	const flat = title.replace(/\s+/g, " ").trim();
	return flat.length > 40 ? `${flat.slice(0, 39)}…` : flat;
}
