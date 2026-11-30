import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	target: Type.String({ description: "成员名" }),
	text: Type.String({ description: "要对方做的事" }),
	needReply: Type.Optional(Type.Boolean({ description: "是否需要对方回话（v0.2 一律异步回复）" })),
});

export function createTalkTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "talk",
		label: "Talk",
		description:
			"给成员派活或传话。立刻返回 taskId，不阻塞；完工后会写 .pi/steward/reports/<taskId>.md 并以 [reply from <codename>] 回到对话里。",
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			const blocked = runtime.blockedByDraft();
			if (blocked) return { content: [{ type: "text", text: blocked }], details: { ok: false, blocked: true } };
			try {
				const result = await runtime.talk(params.target, params.text, params.needReply ?? false);
				return {
					content: [
						{
							type: "text",
							text: `已派给 ${runtime.codenameOf(result.target)}，taskId=${result.taskId}。完工后报告写到 ${result.reportPath}，结果会以 [reply from ${runtime.codenameOf(result.target)}] 回来。`,
						},
					],
					details: result,
				};
			} catch (error) {
				return {
					content: [{ type: "text", text: `talk 失败：${(error as Error).message}` }],
					details: { ok: false },
					isError: true,
				};
			}
		},
	};
}
