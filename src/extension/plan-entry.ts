import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import type { DraftPhase, PlanDraft } from "../workflow/plan.js";

/** 草案在 session 里的 customType。 */
const PLAN_ENTRY = "steward-plan";

/** 一份可恢复的草案状态。 */
export interface PlanEntry {
	draft: PlanDraft | undefined;
	phase: DraftPhase;
	task?: string;
	/** 确认时间跟着会话快照走，恢复后不能改写成「现在」；旧条目没有这个字段。 */
	confirmedAt?: string;
}

/**
 * 把草案写进会话（`custom` entry）。
 *
 * 为什么不用 plan.md：plan.md 只有确认后的存档价值，草案还得能被压缩/切树后恢复；
 * `custom` entry 跟着分支走，回滚分支时草案也一起回滚，语义正好。
 */
export function writePlanEntry(pi: ExtensionAPI, entry: PlanEntry): void {
	try {
		pi.appendEntry(PLAN_ENTRY, {
			version: 1,
			...entry,
			draft: entry.draft ? structuredClone(entry.draft) : undefined,
		});
	} catch {
		// 没有会话（-p / rpc 的一次性会话）时不需要恢复，写不进去就算了。
	}
}

/** 从当前分支倒着找最后一条计划状态，包括尚未交草案的新任务。 */
export function readPlanEntry(ctx: ExtensionContext): PlanEntry | undefined {
	try {
		const branch = ctx.sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i] as { type?: string; customType?: string; data?: unknown };
			if (entry.type !== "custom" || entry.customType !== PLAN_ENTRY) continue;
			const data = entry.data as (Partial<PlanEntry> & { version?: number }) | undefined;
			if (data?.version !== 1) return undefined;
			// version 仍是 1：新增的 confirmedAt 是可选字段，旧会话（无该字段）照旧能读回。
			return {
				draft: data.draft ? structuredClone(data.draft) : undefined,
				phase: data.phase ?? "drafting",
				task: data.task ?? data.draft?.task,
				...(typeof data.confirmedAt === "string" ? { confirmedAt: data.confirmedAt } : {}),
			};
		}
	} catch {
		// 老会话 / 非交互宿主没有 sessionManager 的完整 API：当成没有草案。
	}
	return undefined;
}

/**
 * 当前分支没有草案时的只读兜底：把落盘的已确认计划打印出来。
 *
 * 只读，不恢复 draft/phase——打印一份历史计划不能等于用户重新确认，
 * 也不能把取消掉的草案拽回已确认。
 */
export function persistedPlan(paths: { plan: string }): string {
	try {
		const text = readFileSync(paths.plan, "utf8").trimEnd();
		if (text) return `当前分支还没有草案。已确认的 plan.md（${paths.plan}）：\n\n${text}`;
	} catch {
		// 没有计划文件就走下面的默认提示。
	}
	return "当前会话分支还没有草案。";
}
