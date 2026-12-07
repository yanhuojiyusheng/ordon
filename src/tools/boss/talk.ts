import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { TALK_MAX_CHARS, validateTalkText } from "../../rack/rack-protocol.js";
import { checkBossDirectCommandGate } from "../../team/authz.js";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	target: Type.String({ minLength: 1, description: "[必填] 接收人（团队成员的 name 或 codename；不可填 \"boss\"）" }),
	text: Type.String({
		minLength: 1,
		maxLength: TALK_MAX_CHARS,
		description: `[必填] 短促对话、在途纠偏或阻断性单点澄清（限 ${TALK_MAX_CHARS} 字内；严禁贴代码片段/原始日志、禁发「收到/好的」等礼貌回执）`,
	}),
	taskId: Type.Optional(Type.String({ description: "[选填] 仅作上下文标注关联的 taskId（纯沟通，不会重激活工单或重挂 worktree；打回返工请用 rework_task）" })),
	overrideManager: Type.Optional(
		Type.Boolean({
			description: "[选填] 紧急越级开关：默认禁止绕过在任部长直接对话部门成员或子部门；仅在部长失联或紧急止损时显式设为 true",
		}),
	),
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
			`向团队成员发送纯沟通消息（在途纠偏、验收前事实核实或阻断性单点澄清，限 ${TALK_MAX_CHARS} 字内；绝不改动工单状态、不重激活 pending_review 也不重挂 worktree）。打回返工请调 rework_task，查实时进展调 get_task，新派工单调 create_task。`,
		promptSnippet: `向成员发送纯沟通/纠偏/事实询问（限 ${TALK_MAX_CHARS} 字，不动工单状态；打回返工请用 rework_task）。`,
		promptGuidelines: [
			"纯沟通工具：仅用于纠偏、事实核实或阻断澄清；禁催进度（用 get_task）、禁广播背景（用 board/note）、禁贴代码块与原始日志、禁发礼貌回执。",
			"验收不通过需成员重做时请显式调用 rework_task({ taskId, text })，不要靠 talk 打回。",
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
			const team = typeof runtime.reload === "function" ? runtime.reload() : runtime.team;
			if (team) {
				const crossLevelBlocked = checkBossDirectCommandGate(team, params.target, "talk", params.overrideManager);
				if (crossLevelBlocked) {
					return {
						content: [{ type: "text", text: crossLevelBlocked }],
						details: { ok: false, status: "blocked" },
						isError: true,
					};
				}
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
