import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	target: Type.String({ description: "[必填] 接收人（name 或 codename）；boss 可以 talk 团队中的所有人" }),
	text: Type.String({ minLength: 1, description: "[必填] 对话内容或增量修改点（禁重复前文）" }),
	taskId: Type.Optional(Type.String({ description: "[选填] 打回返工或针对特定工单沟通时指定目标 taskId；日常沟通留空" })),
});

type TalkDetails =
	| { status: "sent"; target: string; codename: string }
	| { status: "blocked" | "error"; ok: false };

export function createTalkTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters, TalkDetails> {
	return {
		name: "talk",
		label: "Talk",
		description:
			"与团队任意成员进行日常对话、同步信息、追问进展或打回修改意见（不创建新任务，不占工单队列，若对方处于空闲或 wait 会立刻唤醒）。正式下发需要追踪与验收的工作请使用 create_task。",
		promptSnippet: "向任意成员发送非阻塞对话/提醒/打回意见（不建工单，立刻唤醒）。",
		promptGuidelines: [
			"talk 只用于对话、追问、提醒或打回修改；正式派活建工单请用 create_task。",
			"打回返工时建议显式传 taskId（单次 talk 勿同时返工多个隔离任务）；只写本轮增量修改点，不重复前文。",
			"boss 可以 talk 团队里的所有人。",
		],
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			try {
				const result = await runtime.sendTalk("boss", params.target, params.text, params.taskId);
				if (!result.ok) {
					return {
						content: [{ type: "text", text: result.message }],
						details: { ok: false, status: "error" },
						isError: true,
					};
				}
				return {
					content: [{ type: "text", text: result.message }],
					details: { status: "sent", target: result.target, codename: result.codename },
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
			if (!expanded && details?.status === "sent") {
				return new Text(`${theme.fg("accent", "已对话")} · ${details.codename}`, outputPad, 0);
			}
			const text = result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
			return new Text(result.isError ? theme.fg("error", text) : text, outputPad, 0);
		},
	};
}
