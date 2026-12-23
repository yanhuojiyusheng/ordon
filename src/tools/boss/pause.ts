import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	reason: Type.Optional(Type.String({ description: "Pause reason (optional)" })),
});

export function createPauseTool(
	getRuntime: (ctx: ExtensionContext) => StewardRuntime,
	onPause?: () => void,
): ToolDefinition<typeof parameters> {
	return {
		name: "pause",
		label: "Pause",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"[model-only] Pause all currently working members, preserving current tasks, ledgers, and worktree state; idle members stay idle. A later call to resume restores the previously working members.",
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			onPause?.();
			const runtime = getRuntime(ctx);
			const result = await runtime.pauseWork(params.reason);
			return {
				content: [{ type: "text", text: result.message }],
				details: result,
				...(result.ok ? {} : { isError: true }),
			};
		},
	};
}
