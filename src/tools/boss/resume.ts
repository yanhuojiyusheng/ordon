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
			"恢复由 pause 暂停的工作：仅唤醒暂停前在工作的成员（清除旧状态块并重新注入最新 [STEWARD ACTIVE] 状态块），空闲（idle）成员保持 idle。",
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
