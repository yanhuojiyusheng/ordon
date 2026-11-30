import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	names: Type.Array(Type.String(), { description: "要开除的成员名；整批一次生效" }),
});

export function createFireTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "fire",
		label: "Fire",
		description: "开除一名或多名成员（一次传给 names）。会话文件保留，同名再招可以续上。",
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			const result = await runtime.fire(params.names);
			return { content: [{ type: "text", text: result.message }], details: { ok: result.ok } };
		},
	};
}
