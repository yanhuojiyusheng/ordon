import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { MEMBER_TASK_LEDGER_UNREADABLE_PREFIX, MEMBER_TASK_NOT_FOUND_PREFIX } from "../../rack/member-tasks.ts";

const parameters = Type.Object({
	taskId: Type.Optional(
		Type.String({
			description: "Optional: full task body of a given taskId (covers your own tasks, unfinished tasks your manager assigned to their reports, and the direct superior task of one of your own unfinished tasks; omit it to list all your unfinished tasks)",
		}),
	),
	section: Type.Optional(
		Type.Enum(["all", "ready"], {
			description:
				"Optional: without taskId, limits the returned scope: all (default, your open tasks + delegated tasks), ready (for managers: actionable [READY] triage queue of BLOCKED + ACCEPT delegated tasks)",
		}),
	),
});

export function createMemberGetTaskTool(
	readTasks: (taskId?: string, section?: "all" | "ready") => string,
): ToolDefinition<typeof parameters> {
	return {
		name: "get_task",
		label: "Get Task",
		description:
			"View the complete list of unfinished tasks under your name (a department manager also sees the unfinished tasks they assigned to their reports), pass section=\"ready\" (managers) for the uncapped actionable [READY] triage queue (BLOCKED + ACCEPT), or fetch a full task body by taskId (supports viewing the direct superior task of one of your own unfinished tasks, read-only and up to 1 level; inside codemode scripts call the camelCase tools.getTask(...)). The [TASKS] status block only shows Current and Next — use this tool to see other tasks, superior tasks or the full text.",
		promptSnippet: "List unfinished tasks, pass section=\"ready\" (managers) for the actionable BLOCKED/ACCEPT queue, or fetch a full task body by taskId.",
		parameters,
		async execute(_id, params) {
			const taskId = params.taskId?.trim() || undefined;
			const text = readTasks(taskId, params.section);
			// An explicit taskId miss or a no-permission view replies only with "no unfinished task you may view: …":
			// it must be flagged isError, otherwise the model treats a miss as success (aligned with finish_task/worktree/dept).
			const missing = Boolean(taskId) && text.startsWith(MEMBER_TASK_NOT_FOUND_PREFIX);
			// A corrupt ledger must likewise be a failure state: an unreadable ledger must not masquerade as a "no tasks / task not found" success.
			const unreadable = text.startsWith(MEMBER_TASK_LEDGER_UNREADABLE_PREFIX);
			return {
				content: [{ type: "text", text }],
				details: {
					ok: !missing && !unreadable,
					...(taskId ? { taskId } : {}),
					...(params.section ? { section: params.section } : {}),
				},
				...(missing || unreadable ? { isError: true } : {}),
			};
		},
	};
}
