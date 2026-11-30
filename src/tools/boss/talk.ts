import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { StewardRuntime, TalkResult } from "../../workflow/runtime.js";

const parameters = Type.Object({
	target: Type.String({ description: "成员名" }),
	text: Type.String({ description: "要对方做的事" }),
});

type TalkDetails = ({ status: "accepted"; codename: string } & TalkResult) | { status: "blocked" | "error"; ok: false };

export function createTalkTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters, TalkDetails> {
	return {
		name: "talk",
		label: "Talk",
		description:
			"给成员派活或传话。立刻返回 taskId，不阻塞；完工后会写 .pi/steward/reports/<taskId>.md 并以 [reply from <codename>] 回到对话里。",
		promptSnippet: "向成员派活，异步接收结果。",
		promptGuidelines: ["派活时写清目标、交付物和验收方式。拿到 taskId 后等实际回执再验收。"],
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			const blocked = runtime.blockedByDraft();
			if (blocked) {
				return { content: [{ type: "text", text: blocked }], details: { ok: false, status: "blocked" }, isError: true };
			}
			try {
				const result = await runtime.talk(params.target, params.text);
				const codename = runtime.codenameOf(result.target);
				return {
					content: [
						{
							type: "text",
							text: `已派给 ${codename}，taskId=${result.taskId}。完工后报告写到 ${result.reportPath}，结果会以 [reply from ${codename}] 回来。`,
						},
					],
					details: { ...result, status: "accepted", codename },
				};
			} catch (error) {
				return {
					content: [{ type: "text", text: `talk 失败：${(error as Error).message}` }],
					details: { ok: false, status: "error" },
					isError: true,
				};
			}
		},
		renderResult(result, { expanded }, theme, { outputPad }) {
			const { details } = result;
			if (!expanded && details?.status === "accepted") {
				return new Text(`${theme.fg("success", "已派活")} · ${details.codename} · ${details.taskId}`, outputPad, 0);
			}
			const text = result.content.map((item) => item.type === "text" ? item.text : "").join("\n");
			return new Text(result.isError ? theme.fg("error", text) : text, outputPad, 0);
		},
	};
}
