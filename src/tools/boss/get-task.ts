import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { PROFILE_DIRECT_CHAIN_PREFIX, PROFILE_NOT_FOUND_PREFIX } from "../../workflow/member-profile.js";
import type { StewardRuntime } from "../../workflow/runtime.js";
import { TASK_LEDGER_UNREADABLE_PREFIX, TASK_NOT_FOUND_PREFIX } from "../../workflow/runtime-tasks.js";

const parameters = Type.Object({
	taskId: Type.Optional(
		Type.String({
			description: "Optional: view the full details of a single task (complete contract, related plan step tree, and latest report)",
		}),
	),
	section: Type.Optional(
		Type.Enum(["all", "plan", "assigned", "ready", "decisions", "profiles"], {
			description:
				'Optional: without taskId, limits the returned scope: assigned (default, own root task + live busy/idle and plan progress for everyone + members\' unclosed tasks), ready (actionable [READY] triage queue: BLOCKED + ACCEPT tasks with diff stats & verification + live [Capacity]), decisions (batchable [DECISIONS] queue grouped into MERGE READY with ready-to-run finish_task({ items }) batch hint, REWORK, NEEDS DECISION, and compact IN PROGRESS counts), plan (the whole team\'s in-flight plan step trees), profiles (read-only objective member profiles: familiar modules, quality/efficiency stats including first-pass rate, avg reworks, first-check pass rate, median duration & tokens, reviewer flagged/adopted counts, and recent work), all (plan trees + all tasks)',
		}),
	),
	member: Type.Optional(
		Type.String({
			description: 'Optional: with section="profiles" (or alone without taskId), inspect one visible member\'s detailed objective profile (name or codename)',
		}),
	),
	module: Type.Optional(
		Type.String({
			description: 'Optional: with section="profiles" (or alone without taskId), filter visible members and sitting department managers familiar with this module (e.g. "workflow", "team", "tui")',
		}),
	),
});

export function createGetTaskTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "get_task",
		label: "Get Task",
		description:
			'View everyone\'s live busy/idle state, each member\'s k/N plan progress, and the unclosed task list, or pass taskId to view a single task\'s full details and step tree (no need to wake subordinates via talk just to ask for progress; inside codemode scripts call the camelCase tools.getTask(...)). Returns assigned by default; pass section="ready" for the uncapped actionable [READY] triage queue (BLOCKED + ACCEPT + [Capacity]), section="profiles" (with optional member / module filters) to inspect objective member capability & completion records (read-only), or section="plan" for the whole team\'s plan tree.',
		promptSnippet: 'View live busy/idle state, plan progress, and unclosed tasks (assigned by default), section="ready" for BLOCKED/ACCEPT, section="profiles" (optional member/module) for member familiarity & completion stats, or section="plan" / taskId for details.',
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			const taskId = params.taskId?.trim();
			const text = runtime.getTaskText({
				taskId: params.taskId,
				section: params.section,
				member: params.member,
				module: params.module,
			});
			// An explicit taskId miss or profile lookup miss/direct-chain refusal must be flagged isError,
			// otherwise the model treats a miss as success (aligned with the failure states of finish_task/worktree/dept).
			const missing =
				(Boolean(taskId) && text.startsWith(TASK_NOT_FOUND_PREFIX)) ||
				text.startsWith(PROFILE_NOT_FOUND_PREFIX) ||
				text.startsWith(PROFILE_DIRECT_CHAIN_PREFIX);
			// A corrupt ledger must also be a failure state: an unreadable ledger must never masquerade as a "no tasks" or "task not found" success.
			const unreadable = text.startsWith(TASK_LEDGER_UNREADABLE_PREFIX);
			const effectiveSection =
				!taskId && (params.section === "profiles" || params.member?.trim() || params.module?.trim())
					? "profiles"
					: (params.section ?? "assigned");
			return {
				content: [{ type: "text", text }],
				details: {
					ok: !missing && !unreadable,
					...(params.taskId ? { taskId: params.taskId } : {}),
					...(params.member ? { member: params.member } : {}),
					...(params.module ? { module: params.module } : {}),
					section: effectiveSection,
				},
				...(missing || unreadable ? { isError: true } : {}),
			};
		},
	};
}
