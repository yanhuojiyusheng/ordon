import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	content: Type.Optional(Type.String({ description: "要写入的 markdown；不传则返回当前黑板" })),
});

export function createBoardTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "board",
		label: "Board",
		description:
			"共享黑板 .pi/steward/board.md：写精炼的当前目标、纪律约束与最新基线（不堆历史流水账）。更新后会自动同步进全体成员最新的 [STEWARD ACTIVE] 状态块 [BOARD]（超长按行截断）。不传 content 时返回当前黑板全文；传 content 就写入（传空串会清空黑板）。",
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			if (params.content === undefined) {
				const text = runtime.readBoard();
				return {
					content: [{ type: "text", text: text.trim() ? text : "(黑板是空的)" }],
					details: { length: text.length },
				};
			}
			const blocked = runtime.blockedFromEditing();
			if (blocked) return { content: [{ type: "text", text: blocked }], details: { ok: false }, isError: true };
			const path = runtime.writeBoard(params.content);
			return { content: [{ type: "text", text: `已写入 ${path}` }], details: { path } };
		},
	};
}
