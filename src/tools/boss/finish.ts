import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	summary: Type.Optional(Type.String({ description: "一句话说明最终结果（可选，会显示给你看）" })),
});

export function createFinishTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "finish",
		label: "Finish",
		exposure: "model-only",
		description: "收尾：这件事做完了就调它。之后不再催你派活，也不再往上下文里注入团队状态（只留一句「已收尾」）。",
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			// 首批没入册（或连计划都还没交）时不许收尾：审批还在等用户，
			// 这时「收尾」等于把申请留在磁盘上没人管、或把没做过的活记成完成。
			const blocked = runtime.finishBlock();
			if (blocked) return { content: [{ type: "text", text: blocked }], details: { ok: false, blocked: true } };
			runtime.finish();
			const summary = params.summary?.trim();
			return {
				content: [
					{
						type: "text",
						text: summary ? `已收尾：${summary}` : "已收尾。",
					},
				],
				details: { ok: true, summary },
			};
		},
	};
}
