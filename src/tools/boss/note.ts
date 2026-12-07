import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	target: Type.String({ minLength: 1, description: "[必填] 成员名或代号" }),
	text: Type.String({ minLength: 1, description: "[必填] 交接笔记正文（markdown）" }),
	mode: Type.Optional(
		Type.Enum(["append", "replace"], {
			description: "[选填] 写入模式：append（默认，带署名追加，不覆盖既有笔记）或 replace（整份覆写交接笔记）",
		}),
	),
});

export function createNoteTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "note",
		label: "Note",
		exposure: "model-only",
		description:
			"向成员的交接笔记 .pi/steward/notes/<name>.md 写入背景或交接要点（默认 mode=\"append\" 带署名追加，传 mode=\"replace\" 可整份覆写），对方下次接任务时自动可见。",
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
					content: [{ type: "text", text: `${mode === "replace" ? "已覆写" : "已追加"} ${path}` }],
					details: { path, mode },
				};
			} catch (error) {
				return {
					content: [{ type: "text", text: `note 失败：${(error as Error).message}` }],
					details: { ok: false },
					isError: true,
				};
			}
		},
	};
}
