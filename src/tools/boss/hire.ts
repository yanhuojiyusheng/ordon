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
						"常驻部门名（跨任务保留，如 docs / core）。部门成员由部长管理，部长可派活给本部门成员或其他在岗部长；留空 = 直属 boss。进一个还不存在的新部门时，要么单人先落位等后续补任部长，要么同批带一名 role: \"manager\" 的部长，否则整批被拒",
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
		description:
			"批量招募团队成员。优先复用已有空闲且匹配的成员；遇到角色缺口（缺 worker/reviewer/planner）、多模块可并行开发但空闲人手不足，或跨领域需隔离上下文时，应主动调 hire 补员。空团队首批需审批；已有团队招完少于 10 人直接免审入册；满 10 人后单批达到现有规模 30%（向上取整，如 10 人时一次招 3 人及以上）才需审批，低于该批量直接入册；超过硬上限会被拒绝。",
		promptSnippet: "批量招募团队成员（10 人以下免审直接入册；满 10 人单批达 30% 向上取整才需审批）。",
		promptGuidelines: [
			"先看现有成员：有空闲且角色/领域匹配的成员时优先复用，避免重复招人。",
			"当缺少对应角色（worker/reviewer/planner）、有 ≥2 条互不重叠的子任务可并行加速但空闲 worker 不足、或跨领域需隔离上下文时，主动调用 hire 补员。",
			"直属人数 < 3 人无需建部；直属超过 5 人时，优先用 dept 工具把现有直属成员划分进常驻部门并任命部长，避免扁平管理跨度过大。",
			"已有团队招完少于 10 人免审批直接入册；满 10 人后仅单批 ≥ ceil(当前人数×30%) 才需用户审批（如 10 人时一次招 3 人及以上）。",
		],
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
