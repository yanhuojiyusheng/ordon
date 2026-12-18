import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { normalizeStoredPlan, type TaskPlanSnapshot } from "../workflow/task-plan.js";

/** customType of the Boss plan snapshot inside the session (follows `/tree` branch rollback). */
const PLAN_ENTRY = "steward-plan";

/** A Boss personal execution-plan snapshot that follows the conversation branch. */
export interface PlanEntry {
	/** Owning team name (`"default"` when absent, used to avoid cross-team bleed when switching). */
	teamName?: string;
	/** Bound Boss root task id (produced by `create_task({ target: "boss" })`). */
	taskId?: string;
	/** Short summary of the current `/steward <task>` session task. */
	task?: string;
	/** This branch explicitly cleared its task/plan snapshot (written by `writePlanEntry({ task: undefined })`). */
	cleared?: boolean;
	/** Latest `Plan` snapshot of the Boss root task; `null` means that branch has cleared its plan. */
	bossPlan?: TaskPlanSnapshot | null;
}

/**
 * Write the Boss's current task and `Plan` snapshot into the session (a `custom` entry).
 *
 * A `custom` entry follows the session-tree branch, so switching or rolling back a branch via `/tree` rolls the Boss's `Plan` snapshot back too.
 */
export function writePlanEntry(pi: ExtensionAPI, entry: PlanEntry): void {
	try {
		pi.appendEntry(PLAN_ENTRY, {
			version: 2,
			...(entry.teamName ? { teamName: entry.teamName } : {}),
			...(entry.taskId ? { taskId: entry.taskId } : {}),
			// `task: null` is an explicit clear marker (mirrors `bossPlan: null`), so restore can tell a cleared branch from an old entry.
			...(entry.task !== undefined ? { task: entry.task } : { task: null }),
			...(entry.bossPlan !== undefined
				? { bossPlan: entry.bossPlan ? structuredClone(entry.bossPlan) : null }
				: {}),
		});
	} catch {
		// No session (a one-shot -p / rpc session) means there is nothing to restore, and if the write fails it is simply skipped.
	}
}

/** Walk the current branch backwards for the last plan snapshot of the matching team, compatible with old sessions that lack `teamName` (owned by `"default"`) and with `version: 1`. */
export function readPlanEntry(ctx: ExtensionContext, expectedTeamName?: string): PlanEntry | undefined {
	try {
		const branch = ctx.sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i] as { type?: string; customType?: string; data?: unknown };
			if (entry.type !== "custom" || entry.customType !== PLAN_ENTRY) continue;
			const data = entry.data as
				| {
						version?: number;
						teamName?: unknown;
						taskId?: unknown;
						task?: unknown;
						bossPlan?: unknown;
						draft?: { task?: unknown };
				  }
				| undefined;
			const entryTeam = typeof data?.teamName === "string" && data.teamName.trim() ? data.teamName.trim() : "default";
			if (expectedTeamName && entryTeam !== expectedTeamName) continue;
			if (data?.version === 2) {
				const bossPlan =
					data.bossPlan === null
						? null
						: data.bossPlan !== undefined
							? (normalizeStoredPlan(data.bossPlan) ?? null)
							: undefined;
				const task = typeof data.task === "string" ? data.task : undefined;
				// `task: null` is the explicit clear marker; a legacy v2 entry without a string task also carries no title to restore.
				const cleared = task === undefined;
				return {
					teamName: entryTeam,
					...(typeof data.taskId === "string" && data.taskId ? { taskId: data.taskId } : {}),
					...(task !== undefined ? { task } : { task: undefined }),
					...(cleared ? { cleared: true } : {}),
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
				return { teamName: entryTeam, task: legacyTask, ...(legacyTask === undefined ? { cleared: true } : {}) };
			}
			// An unknown version may come from a newer host: skip it instead of letting it hide an older valid snapshot on the same branch.
			continue;
		}
	} catch {
		// Old sessions / non-interactive hosts lack the full sessionManager API: treat it as having no snapshot.
	}
	return undefined;
}
