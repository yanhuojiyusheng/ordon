import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	reason: Type.Optional(Type.String({ description: "暂停原因（可选）" })),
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
			"暂停全部正在工作的成员，保存当前任务、账本与 worktree 状态；空闲（idle）成员保持 idle。后续调用 resume 恢复原工作成员。",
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
