import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { normalizeStoredPlan, type TaskPlanSnapshot } from "../workflow/task-plan.js";

/** Boss 计划快照在 session 里的 customType（随 `/tree` 分支回滚）。 */
const PLAN_ENTRY = "steward-plan";

/** 一份跟随对话分支的 Boss 个人执行计划快照。 */
export interface PlanEntry {
	/** 绑定的 Boss 根任务编号（`create_task({ target: "boss" })` 产生）。 */
	taskId?: string;
	/** 当前 `/steward <任务>` 会话任务简述。 */
	task?: string;
	/** Boss 根任务的最新 `Plan` 快照；`null` 表示该分支已清空计划。 */
	bossPlan?: TaskPlanSnapshot | null;
}

/**
 * 把 Boss 当前任务与 `Plan` 快照写进会话（`custom` entry）。
 *
 * `custom` entry 跟随会话树分支走，`/tree` 切换或回滚分支时 Boss 的 `Plan` 快照一并回退。
 */
export function writePlanEntry(pi: ExtensionAPI, entry: PlanEntry): void {
	try {
		pi.appendEntry(PLAN_ENTRY, {
			version: 2,
			...(entry.taskId ? { taskId: entry.taskId } : {}),
			...(entry.task !== undefined ? { task: entry.task } : {}),
			...(entry.bossPlan !== undefined
				? { bossPlan: entry.bossPlan ? structuredClone(entry.bossPlan) : null }
				: {}),
		});
	} catch {
		// 没有会话（-p / rpc 的一次性会话）时不需要恢复，写不进去就算了。
	}
}

/** 从当前分支倒着找最后一条计划快照，兼容旧版 `version: 1` 会话只读提取 `task`。 */
export function readPlanEntry(ctx: ExtensionContext): PlanEntry | undefined {
	try {
		const branch = ctx.sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i] as { type?: string; customType?: string; data?: unknown };
			if (entry.type !== "custom" || entry.customType !== PLAN_ENTRY) continue;
			const data = entry.data as
				| {
						version?: number;
						taskId?: unknown;
						task?: unknown;
						bossPlan?: unknown;
						draft?: { task?: unknown };
				  }
				| undefined;
			if (data?.version === 2) {
				const bossPlan =
					data.bossPlan === null
						? null
						: data.bossPlan !== undefined
							? (normalizeStoredPlan(data.bossPlan) ?? null)
							: undefined;
				return {
					...(typeof data.taskId === "string" && data.taskId ? { taskId: data.taskId } : {}),
					...(typeof data.task === "string" ? { task: data.task } : { task: undefined }),
					...(bossPlan !== undefined ? { bossPlan } : {}),
				};
			}
			if (data?.version === 1) {
				const legacyTask =
					typeof data.task === "string"
						? data.task
						: typeof data.draft?.task === "string"
							? data.draft.task
							: undefined;
				return { task: legacyTask };
			}
			return undefined;
		}
	} catch {
		// 老会话 / 非交互宿主没有 sessionManager 的完整 API：当成没有快照。
	}
	return undefined;
}
