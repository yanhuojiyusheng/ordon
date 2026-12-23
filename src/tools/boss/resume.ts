import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({});

export function createResumeTool(
	getRuntime: (ctx: ExtensionContext) => StewardRuntime,
): ToolDefinition<typeof parameters> {
	return {
		name: "resume",
		label: "Resume",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"[model-only] Resume work paused by pause: wake only the members that were working before the pause (clear the old state block and re-inject the latest [STEWARD ACTIVE] state block); idle members stay idle.",
		parameters,
		async execute(_id, _params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			const result = await runtime.resumeWork();
			return {
				content: [{ type: "text", text: result.message }],
				details: result,
				...(result.ok ? {} : { isError: true }),
			};
		},
	};
}
