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

import type { Role } from "./types.js";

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

/** 草案的一步计划。`owner` 用成员 name；a 步骤可以暂时不指派。 */
export interface DraftStep {
	title: string;
	owner?: string;
	/** 验收标准：怎么算这步做完了。 */
	done?: string;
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

/** 草案当前处于什么阶段。 */
export type DraftPhase = "idle" | "drafting" | "confirmed";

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
				department: String(member.department ?? "general").trim() || "general",
				responsibility: String(member.responsibility ?? "").trim(),
			};
		}),
		steps: steps.map((s, i) => {
			const step = (s ?? {}) as Partial<DraftStep>;
			return {
				title: String(step.title ?? `步骤 ${i + 1}`).trim() || `步骤 ${i + 1}`,
				owner: step.owner ? String(step.owner).trim() || undefined : undefined,
				done: step.done ? String(step.done).trim() || undefined : undefined,
			};
		}),
		acceptance: typeof input.acceptance === "string" ? input.acceptance.trim() : undefined,
		boundaries: typeof input.boundaries === "string" ? input.boundaries.trim() : undefined,
		blocked: typeof input.blocked === "string" ? input.blocked.trim() : undefined,
	};
}

/** 草案能不能提交：至少要有目标和一条计划，或者一位成员。空草案不算。 */
export function validateDraft(draft: PlanDraft): { ok: true } | { ok: false; message: string } {
	if (!draft.task.trim()) return { ok: false, message: "草案缺少任务（task）。" };
	if (draft.steps.length === 0 && draft.members.length === 0) {
		return { ok: false, message: "草案至少要写清要做什么（steps）或需要谁（members）。" };
	}
	const names = new Set<string>();
	for (const member of draft.members) {
		if (!/^[A-Za-z0-9._-]+$/.test(member.name)) {
			return { ok: false, message: `成员 name 只能用字母数字和 . _ -：${member.name}` };
		}
		if (names.has(member.name)) return { ok: false, message: `草案里有重名成员：${member.name}` };
		names.add(member.name);
		if (!member.responsibility) {
			return { ok: false, message: `成员 ${member.codename}(${member.name}) 没写负责什么（responsibility）。` };
		}
	}
	for (const step of draft.steps) {
		if (step.owner && !SELF_OWNERS.has(step.owner.toLowerCase()) && !names.has(step.owner)) {
			return { ok: false, message: `步骤「${step.title}」指派给了不在草案成员里的人：${step.owner}` };
		}
	}
	return { ok: true };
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
			lines.push(`- **${m.codename}**（\`${m.name}\`）· ${m.role}/${m.department}`);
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
			const owner = step.owner ? ` — @${step.owner}` : "";
			lines.push(`${i + 1}. ${step.title}${owner}`);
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
		lines.push(`  · ${m.codename}(${m.name}) · ${m.role}/${m.department}`);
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

/** 草案注入给 boss 的那一段（只有 boss 看得到）。 */
export function planContext(draft: PlanDraft | undefined): string {
	if (!draft) return "";
	const lines = ["[PLAN]", `<task>${escapeXml(draft.task)}</task>`];
	if (draft.approach) lines.push(`<approach>${escapeXml(draft.approach)}</approach>`);
	if (draft.steps.length > 0) {
		lines.push("<steps>");
		draft.steps.forEach((step, i) => {
			lines.push(`${i + 1}. ${escapeXml(step.title)}${step.owner ? ` @${step.owner}` : ""}${step.done ? ` · 验收：${escapeXml(step.done)}` : ""}`);
		});
		lines.push("</steps>");
	}
	if (draft.acceptance) lines.push(`<acceptance>${escapeXml(draft.acceptance)}</acceptance>`);
	if (draft.boundaries) lines.push(`<boundaries>${escapeXml(draft.boundaries)}</boundaries>`);
	lines.push("</PLAN>");
	return lines.join("\n");
}

function escapeXml(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** 横幅上显示的任务名：太长就截断，别把上沿撑爆。 */
export function planTitle(draft: PlanDraft | undefined, fallback: string | undefined): string | undefined {
	const title = draft?.task ?? fallback;
	if (!title) return undefined;
	const flat = title.replace(/\s+/g, " ").trim();
	return flat.length > 40 ? `${flat.slice(0, 39)}…` : flat;
}
