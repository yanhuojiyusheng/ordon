import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { TALK_MAX_CHARS, validateTalkText } from "../../rack/rack-protocol.js";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	target: Type.String({ minLength: 1, description: "[必填] 接收人（团队成员的 name 或 codename；不可填 \"boss\"）" }),
	text: Type.String({
		minLength: 1,
		maxLength: TALK_MAX_CHARS,
		description: `[必填] 在途纠偏、阻断性单点澄清或返工要点（限 ${TALK_MAX_CHARS} 字内；严禁贴代码片段/原始日志、禁复述前文、禁发「收到/好的」等礼貌回执）`,
	}),
	taskId: Type.Optional(Type.String({ description: "[选填] 打回返工（会重激活原工单并重挂 worktree）或关联特定工单时指定目标 taskId" })),
});

type TalkDetails =
	| { status: "sent"; target: string; codename: string }
	| { status: "blocked" | "error"; ok: false };

export function createTalkTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters, TalkDetails> {
	return {
		name: "talk",
		label: "Talk",
		exposure: "model-only",
		description:
			`仅用于向团队成员发送在途任务紧急纠偏、阻断性单点澄清或打回返工（限 ${TALK_MAX_CHARS} 字内；注意：对 pending_review 工单打回会改写账本回 active、重挂隔离 worktree 并入队，非打回时勿误触）。查实时进展请调 get_task，同步共享背景请写 board / note，新派工单请调 create_task。`,
		promptSnippet: `向成员发送短促纠偏/阻断澄清，或传 taskId 打回返工（限 ${TALK_MAX_CHARS} 字，禁催进度与闲聊）。`,
		promptGuidelines: [
			"严控使用范围：仅限在途纠偏、阻断澄清或打回返工；禁催进度（用 get_task）、禁广播背景（用 board/note）、禁贴代码块与原始日志、禁发「收到/好的」等无增量回执。",
			"打回返工时显式传 taskId（单次 talk 勿同时返工多个隔离任务）；只写本轮增量修改点。",
		],
		parameters,
		async execute(_id, params, signal, _onUpdate, ctx) {
			if (signal?.aborted) {
				return {
					content: [{ type: "text", text: "talk 已取消。" }],
					details: { ok: false, status: "blocked" },
					isError: true,
				};
			}
			const runtime = getRuntime(ctx);
			const blocked = runtime.blockedByDraft();
			if (blocked) {
				return {
					content: [{ type: "text", text: blocked }],
					details: { ok: false, status: "blocked" },
					isError: true,
				};
			}
			const checked = validateTalkText(params.text);
			if (!checked.ok) {
				return {
					content: [{ type: "text", text: checked.message }],
					details: { ok: false, status: "blocked" },
					isError: true,
				};
			}
			try {
				const result = await runtime.sendTalk("boss", params.target, checked.text, params.taskId, signal);
				if (!result.ok) {
					return {
						content: [{ type: "text", text: result.message }],
						details: { ok: false, status: result.status ?? "error" },
						isError: true,
					};
				}
				return {
					content: [{ type: "text", text: result.message }],
					details: { status: "sent", target: result.target, codename: result.codename },
				};
			} catch (error) {
				const aborted = Boolean(signal?.aborted) || (error as Error)?.name === "AbortError";
				return {
					content: [{ type: "text", text: aborted ? "talk 已取消。" : `talk 失败：${(error as Error).message}` }],
					details: { ok: false, status: aborted ? "blocked" : "error" },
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
