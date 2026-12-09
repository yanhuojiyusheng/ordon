import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	names: Type.Array(Type.String(), { description: "要暂离（开除）的成员名；整批一次生效" }),
});

export function createFireTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "fire",
		label: "Fire",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"暂离（开除）一名或多名成员（一次传给 names）：立即停活并将现场归档至 .pi/steward/archive/，30 分钟内可用 /steward recall 恢复原身份与会话；逾期自动离职，同名重招将作为新代次成员开启新会话。",
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			const result = await runtime.fire(params.names);
			return {
				content: [{ type: "text", text: result.message }],
				details: { ok: result.ok },
				...(result.ok ? {} : { isError: true }),
			};
		},
		renderResult(result, _options, theme, { outputPad }) {
			const text = result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
			return new Text(result.isError ? theme.fg("error", text) : text, outputPad, 0);
		},
	};
}
