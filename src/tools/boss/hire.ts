import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { THINKING_LEVELS } from "../../team/types.js";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	members: Type.Array(
		Type.Object({
			name: Type.String({ description: "稳定 id（字母数字与 ._-），用作目录与会话文件名" }),
			codename: Type.Optional(Type.String({ description: "叫得出口的人名，如 阿岩/小满/老陈；不能是岗位名" })),
			role: Type.Optional(Type.Enum(["manager", "worker", "reviewer", "planner"], { description: "默认 worker" })),
			department: Type.Optional(
				Type.String({
					description:
						"常驻部门名（跨任务保留，如 docs / core）。部门成员由部长管理，部长可派活给本部门成员或其他在岗部长；留空 = 直属 boss。进一个新部门时这一批里必须带 role: \"manager\" 的部长，否则整批被拒",
				}),
			),
			persona: Type.Optional(
				Type.String({
					description: "可选：成员专属的简短性格、风格或专长描述，写入 .pi/steward/agents/<name>.md",
				}),
			),
			model: Type.Optional(
				Type.String({
					description: "可选：该成员专属模型（如 openai/gpt-5-mini 或 id:low），覆盖 config.json 的 roleModels 与 Pi 默认",
				}),
			),
			thinkingLevel: Type.Optional(
				Type.Enum([...THINKING_LEVELS], {
					description: "可选：该成员专属思考强度（off/minimal/low/medium/high/xhigh/max），覆盖 config.json 的 roleThinking",
				}),
			),
		}),
		{ description: "本批要招的人；整批只弹一次审批" },
	),
});

type HireDetails = {
	ok: boolean;
	status: Awaited<ReturnType<StewardRuntime["hire"]>>["status"] | "blocked";
	requestId?: string;
	members: Array<{ name: string; codename: string }>;
};

const APPROVAL_SUMMARIES = {
	pending: "待审批",
	rejected: "未获批准",
} as const;

export function createHireTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters, HireDetails> {
	return {
		name: "hire",
		label: "Hire",
		exposure: "model-only",
		description: "批量招募团队成员。首批必须审批，已有团队扩至少于 10 人时直接入册，达到 10 人后按阈值审批；超过硬上限会被拒绝。",
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			// 草案期硬拦：先交编制计划、拿到用户确认，才能招人（仿 /goal 拦 create_goal）。
			// 首批未入册时 hire 必须放行 —— 它正是「去申请组队」的那个动作。
			const blocked = runtime.hireBlock();
			if (blocked) {
				return { content: [{ type: "text", text: blocked }], details: { ok: false, status: "blocked", members: [] }, isError: true };
			}
			const result = await runtime.hire(
				params.members.map((m) => ({
					name: m.name,
					codename: m.codename,
					role: m.role ?? "worker",
					department: m.department,
					persona: m.persona,
					model: m.model,
					thinkingLevel: m.thinkingLevel,
				})),
			);
			return {
				content: [{ type: "text", text: result.message }],
				details: {
					ok: result.ok,
					status: result.status,
					requestId: result.requestId,
					members: result.members.map(({ name, codename }) => ({ name, codename })),
				},
				isError: result.status === "error",
			};
		},
		renderResult(result, { expanded }, theme, { outputPad }) {
			const { details } = result;
			if (!expanded && details?.status === "admitted") {
				const names = details.members.map(({ name, codename }) => codename || name).join("、");
				return new Text(`${theme.fg("success", "已入册")} · ${names}`, outputPad, 0);
			}
			if (!expanded && (details?.status === "pending" || details?.status === "rejected")) {
				const label = theme.fg("warning", APPROVAL_SUMMARIES[details.status]);
				return new Text(details.requestId ? `${label} · ${details.requestId}` : label, outputPad, 0);
			}
			const text = result.content.map((item) => item.type === "text" ? item.text : "").join("\n");
			return new Text(result.isError ? theme.fg("error", text) : text, outputPad, 0);
		},
	};
}
