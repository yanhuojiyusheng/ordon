import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { MEMBER_TASK_LEDGER_UNREADABLE_PREFIX, MEMBER_TASK_NOT_FOUND_PREFIX } from "../../rack/member-tasks.ts";
import { PROFILE_DIRECT_CHAIN_PREFIX, PROFILE_NOT_FOUND_PREFIX } from "../../workflow/member-profile.ts";

const parameters = Type.Object({
	taskId: Type.Optional(
		Type.String({
			description: "Optional: full task body of a given taskId (covers your own tasks, unfinished tasks your manager assigned to their reports, and the direct superior task of one of your own unfinished tasks; omit it to list all your unfinished tasks)",
		}),
	),
	section: Type.Optional(
		Type.Enum(["all", "ready", "decisions", "profiles"], {
			description:
				'Optional: without taskId, limits the returned scope: all (default, your open tasks + delegated tasks), ready (for managers: actionable [READY] triage queue of BLOCKED + ACCEPT delegated tasks), decisions (for managers: batchable [DECISIONS] queue grouped into MERGE READY with batch finish_task hint, REWORK, NEEDS DECISION, and IN PROGRESS counts), profiles (read-only objective member profiles: familiar modules, quality/efficiency stats including first-pass rate, avg reworks, first-check pass rate, median duration & tokens, reviewer flagged/adopted counts, and recent work; managers see direct reports & sub-department managers, others see self)',
		}),
	),
	member: Type.Optional(
		Type.String({
			description: 'Optional: with section="profiles" (or alone without taskId), inspect one visible member\'s detailed objective profile (name or codename)',
		}),
	),
	module: Type.Optional(
		Type.String({
			description: 'Optional: with section="profiles" (or alone without taskId), filter visible reports/sub-departments familiar with this module (e.g. "workflow", "team", "tui")',
		}),
	),
});

export function createMemberGetTaskTool(
	readTasks: (
		taskId?: string,
		section?: "all" | "ready" | "decisions" | "profiles",
		filter?: { member?: string; module?: string },
	) => string,
): ToolDefinition<typeof parameters> {
	return {
		name: "get_task",
		label: "Get Task",
		description:
			'View the complete list of unfinished tasks under your name (a department manager also sees the unfinished tasks they assigned to their reports), pass section="ready" (managers) for the uncapped actionable [READY] triage queue (BLOCKED + ACCEPT), pass section="profiles" (with optional member / module filters) for read-only objective member capability & completion records, or fetch a full task body by taskId (supports viewing the direct superior task of one of your own unfinished tasks, read-only and up to 1 level; inside codemode scripts call the camelCase tools.getTask(...)). The [TASKS] status block only shows Current and Next — use this tool to see other tasks, superior tasks, profiles or the full text.',
		promptSnippet: 'List unfinished tasks, pass section="ready" (managers) for BLOCKED/ACCEPT, section="profiles" (optional member/module) for member familiarity & completion stats, or fetch a full task body by taskId.',
		parameters,
		async execute(_id, params) {
			const taskId = params.taskId?.trim() || undefined;
			const filter =
				params.member?.trim() || params.module?.trim()
					? {
							...(params.member?.trim() ? { member: params.member.trim() } : {}),
							...(params.module?.trim() ? { module: params.module.trim() } : {}),
						}
					: undefined;
			const text = readTasks(taskId, params.section, filter);
			// An explicit taskId miss or profile lookup miss/direct-chain refusal must be flagged isError,
			// otherwise the model treats a miss as success (aligned with finish_task/worktree/dept).
			const missing =
				(Boolean(taskId) && text.startsWith(MEMBER_TASK_NOT_FOUND_PREFIX)) ||
				text.startsWith(PROFILE_NOT_FOUND_PREFIX) ||
				text.startsWith(PROFILE_DIRECT_CHAIN_PREFIX);
			// A corrupt ledger must likewise be a failure state: an unreadable ledger must not masquerade as a "no tasks / task not found" success.
			const unreadable = text.startsWith(MEMBER_TASK_LEDGER_UNREADABLE_PREFIX);
			const effectiveSection =
				!taskId && (params.section === "profiles" || params.member?.trim() || params.module?.trim())
					? "profiles"
					: (params.section ?? "all");
			return {
				content: [{ type: "text", text }],
				details: {
					ok: !missing && !unreadable,
					...(taskId ? { taskId } : {}),
					...(filter?.member ? { member: filter.member } : {}),
					...(filter?.module ? { module: filter.module } : {}),
					section: effectiveSection,
				},
				...(missing || unreadable ? { isError: true } : {}),
			};
		},
	};
}
