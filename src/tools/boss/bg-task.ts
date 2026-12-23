import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { StewardRuntime } from "../../workflow/runtime.js";
import { bgTaskToolDocs, bossBgTaskParametersSchema } from "../org-tool-schemas.js";

export function createBgTaskTool(
	getRuntime: (ctx: ExtensionContext) => StewardRuntime,
): ToolDefinition<typeof bossBgTaskParametersSchema> {
	const docs = bgTaskToolDocs("boss");
	return {
		name: "bg_task",
		label: "Background Task",
		exposure: "model-only",
		description: docs.description,
		promptSnippet: docs.promptSnippet,
		parameters: bossBgTaskParametersSchema,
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
				...(params.snapshotId !== undefined ? { snapshotId: params.snapshotId } : {}),
				...(params.timeoutSeconds !== undefined ? { timeoutSeconds: params.timeoutSeconds } : {}),
				...(params.tailLines !== undefined ? { tailLines: params.tailLines } : {}),
			});
			const errorCode = !result.ok
				? runtime.isPaused
					? ("PAUSED" as const)
					: runtime.blockedFromEditing()
						? ("EMPTY_TEAM_BOOTSTRAP" as const)
						: undefined
				: undefined;
			return {
				content: [{ type: "text", text: result.text }],
				details: {
					ok: result.ok,
					...(errorCode ? { code: errorCode } : {}),
					...(result.task ? { id: result.task.id, status: result.task.status } : {}),
					...(result.runningIds ? { runningIds: result.runningIds } : {}),
				},
				...(result.ok ? {} : { isError: true }),
			};
		},
	};
}
