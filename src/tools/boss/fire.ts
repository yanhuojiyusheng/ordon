import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { StewardRuntime } from "../../workflow/runtime.js";
import { setCardLang } from "../card-lang.js";

const parameters = Type.Object({
	names: Type.Array(Type.String(), { description: "Member names to suspend (fire); the whole batch takes effect at once" }),
});

export function createFireTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "fire",
		label: "Fire",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"Suspend (fire) one or more members (pass all in names): stop them immediately and archive their state to .pi/steward/archive/; /steward recall can restore the original identity and session within 30 minutes; after that they leave automatically, and re-hiring under the same name starts a new generation session with a fresh session.",
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			setCardLang(runtime.config?.language);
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
