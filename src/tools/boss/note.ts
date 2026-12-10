import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	target: Type.String({ minLength: 1, description: "[required] Member name or codename" }),
	text: Type.String({ minLength: 1, description: "[required] Handover note body (markdown)" }),
	mode: Type.Optional(
		Type.Enum(["append", "replace"], {
			description: "[optional] Write mode: append (default, signed append that never overwrites existing notes) or replace (overwrites the whole handover note)",
		}),
	),
});

export function createNoteTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "note",
		label: "Note",
		exposure: "model-only",
		description:
			"Write background or handover points into the member's handover note .pi/steward/notes/<name>.md (mode=\"append\" by default, signed append; mode=\"replace\" overwrites the whole file); the recipient sees it automatically the next time they take a task.",
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			const blocked = runtime.blockedFromEditing();
			if (blocked) return { content: [{ type: "text", text: blocked }], details: { ok: false }, isError: true };
			try {
				const mode = params.mode === "replace" ? "replace" : "append";
				const path =
					mode === "replace"
						? runtime.writeNotes(params.target, params.text)
						: runtime.appendNotes(params.target, params.text, "boss");
				return {
					content: [{ type: "text", text: `${mode === "replace" ? "overwrote" : "appended"} ${path}` }],
					details: { path, mode },
				};
			} catch (error) {
				return {
					content: [{ type: "text", text: `note failed: ${(error as Error).message}` }],
					details: { ok: false },
					isError: true,
				};
			}
		},
	};
}
