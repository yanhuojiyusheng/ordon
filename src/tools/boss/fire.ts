import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { assertSafeName, InvalidNameError } from "../../project/paths.js";
import type { StewardRuntime } from "../../workflow/runtime.js";
import { setCardLang } from "../card-lang.js";

const parameters = Type.Object({
	names: Type.Array(Type.String(), {
		minItems: 1,
		description: "Member names to suspend (fire); the whole batch takes effect at once",
	}),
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
			const names = params.names.map((name) => name.trim()).filter(Boolean);
			let result: { ok: boolean; message: string };
			let reason: string | undefined;
			try {
				if (names.length === 0) {
					// Reject an all-blank or empty batch before calling the runtime: keep the established
					// `invalid member name: "   "` card for whitespace-only names and the same clean shape for an empty batch.
					const [first] = params.names;
					if (first !== undefined) assertSafeName(first, "member name");
					result = { ok: false, message: "fire requires at least one non-empty member name" };
					reason = result.message;
				} else {
					result = await runtime.fire(names);
				}
			} catch (error) {
				// `assertSafeName` throws an `InvalidNameError` for whitespace-only or path-traversal names; letting that rejection
				// escape makes the host fall back to an empty `details={}` card. Surface the same clean isError shape an unknown
				// member already uses, with the exact validation reason. Match the error type, never the message text.
				if (!(error instanceof InvalidNameError)) throw error;
				result = { ok: false, message: error.message };
				reason = error.message;
			}
			return {
				content: [{ type: "text", text: result.message }],
				details: { ok: result.ok, ...(reason === undefined ? {} : { reason }) },
				...(result.ok ? {} : { isError: true }),
			};
		},
		renderResult(result, _options, theme, { outputPad }) {
			const text = result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
			return new Text(result.isError ? theme.fg("error", text) : text, outputPad, 0);
		},
	};
}
