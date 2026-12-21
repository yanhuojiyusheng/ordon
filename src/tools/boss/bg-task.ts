import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	action: Type.Optional(
		Type.Enum(["start", "list", "status", "cancel"], {
			description: "start=launch detached command (default with command), list=running/recent, status=tail log, cancel=kill",
		}),
	),
	command: Type.Optional(Type.String({ minLength: 1, description: "start: shell command (no git push or pure sleep)" })),
	id: Type.Optional(Type.String({ minLength: 1, description: "status/cancel: bg_task id" })),
	label: Type.Optional(Type.String({ description: "start: short display label" })),
	wfId: Type.Optional(Type.String({ description: "start: run in an existing workflow/dept worktree (wfId or dept-*) instead of root" })),
	timeoutSeconds: Type.Optional(Type.Integer({ minimum: 10, maximum: 1800, description: "start: timeout in seconds (default 600)" })),
	tailLines: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: "status: redacted tail lines (default 40)" })),
});

export function createBgTaskTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "bg_task",
		label: "Background Task",
		exposure: "model-only",
		description:
			"Run long build/test commands asynchronously without blocking orchestration (max 2 concurrent; never git push). Notifies automatically on completion with check summary and commit drift.",
		promptSnippet: "Run long build/test commands in background (start/list/status/cancel).",
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			const legacyTaskId = (params as { taskId?: string }).taskId;
			const wfId = params.wfId ?? legacyTaskId;
			const result = runtime.runBgTask("boss", {
				...(params.action ? { action: params.action } : {}),
				...(params.command !== undefined ? { command: params.command } : {}),
				...(params.id !== undefined ? { id: params.id } : {}),
				...(params.label !== undefined ? { label: params.label } : {}),
				...(wfId !== undefined ? { wfId } : {}),
				...(params.timeoutSeconds !== undefined ? { timeoutSeconds: params.timeoutSeconds } : {}),
				...(params.tailLines !== undefined ? { tailLines: params.tailLines } : {}),
			});
			return {
				content: [{ type: "text", text: result.text }],
				details: {
					ok: result.ok,
					...(result.task ? { id: result.task.id, status: result.task.status } : {}),
					...(result.runningIds ? { runningIds: result.runningIds } : {}),
				},
				...(result.ok ? {} : { isError: true }),
			};
		},
	};
}
