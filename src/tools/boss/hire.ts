import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { THINKING_LEVELS } from "../../team/types.js";
import type { StewardRuntime } from "../../workflow/runtime.js";

const DIRECT_SPAN_WARN_THRESHOLD = 5;

const parameters = Type.Object({
	members: Type.Array(
		Type.Object({
			name: Type.String({ description: "稳定 id（字母数字与 ._-），用作目录与会话文件名" }),
			codename: Type.Optional(Type.String({ description: "叫得出口的自然人名，如 阿岩/小满/老陈；禁用岗位名" })),
			role: Type.Optional(
				Type.Enum(["manager", "worker", "reviewer", "planner"], {
					description:
						"默认 worker。写代码与改测试用 worker；纯只读审查、复现与独立复核必须用 reviewer（避免触发写门禁与空隔离目录）；部门统筹用 manager；复杂方案设计用 planner",
				}),
			),
			department: Type.Optional(
				Type.String({
					description:
						'常驻职能部门名（跨任务保留，如 研发部 / 质量部 / 前端部；严禁用代码目录或技术名词如 core / 运行时）。留空 = 直属 boss。进尚不存在的新部门时，要么单人先落位，要么同批带一名 role: "manager" 的部长，否则整批被拒',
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
			cloneFrom: Type.Optional(
				Type.String({
					description:
						'可选：克隆已有会话的只读调研与近期结论（填 "boss" / "self" 或已有成员 name/codename）；新成员可转换角色，彻底剔除用户消息、思考、注入块与管理/非只读工具历史，超 50k token 自动用新成员模型做一次 Pi 压缩',
				}),
			),
			cloneFocus: Type.Optional(
				Type.String({
					description: "可选：配合 cloneFrom 使用，超 50k token 触发 Pi 压缩时的聚焦方向提示（≤300 字）",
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
			"批量招募团队成员。按任务难度与缺口配置人力，优先复用已有空闲匹配成员。空团队首批需审批；已有团队招完少于 10 人直接免审入册；满 10 人后单批达现有规模 30%（向上取整）才需审批；超过硬上限会被拒绝。",
		promptSnippet: "按任务难度批量招募团队成员（空团队首批及满 10 人后 ≥30% 扩编需审批，其余免审）。",
		promptGuidelines: [
			"先看已有花名册：有空闲且角色匹配的成员优先复用；确有缺口再按任务难度招募。",
			"按难度定编制：简单单点任务仅用 1～2 名直属；中等并行任务（2～4 条独立写线/需交叉复审）配 2～4 名直属并分清 worker（写）与 reviewer（纯只读审查/复现）；高难全仓多轮任务或直属达 5 人时，按职能建部（如 研发部 / 质量部，严禁用代码模块名）并配 manager 统筹。",
			"直属达 5 人后停止继续堆直属：要么同批带 manager 直接招入职能部门，要么入册后立即调 dept({ action: \"create\" }) 划部收口。",
			"免重读克隆（cloneFrom）：当你自己（boss）或某成员刚完成深度代码调研且新成员需要承接同一片上下文时，可传 cloneFrom 继承清洗后的只读调研与近期结论（可跨角色）；严禁将刚改完代码的 worker 克隆为审查其自身改动的 reviewer。",
		],
		parameters,
		async execute(_id, params, signal, _onUpdate, ctx) {
			signal?.throwIfAborted();
			const runtime = getRuntime(ctx);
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
					cloneFrom: m.cloneFrom,
					cloneFocus: m.cloneFocus,
				})),
			);

			let text = result.message;
			const canCreateDept = (runtime.config?.maxDepartmentDepth ?? 1) >= 1;
			const hiredDirect = params.members.some((m) => !m.department?.trim());
			if (result.ok && result.status === "admitted" && canCreateDept && hiredDirect) {
				const directMembers = runtime.directMembers?.() ?? [];
				if (directMembers.length >= DIRECT_SPAN_WARN_THRESHOLD) {
					const list = directMembers.map((name) => `${runtime.codenameOf(name)}(${name})`).join("、");
					const reminder = `[组织跨度提醒] 当前无部门直属成员已达 ${directMembers.length} 人（${list}）。请立即调 dept({ action: "create", name, manager, members }) 按职能（如研发部/质量部，禁用代码模块名）建部并任命部长，将同职能直属成员一并划入，后续需求统一派给直属部长。`;
					text = text.includes("\n[组织建议] ")
						? text.replace(/\n\[组织建议\] [^\n]*/, `\n${reminder}`)
						: `${text}\n${reminder}`;
				}
			}

			return {
				content: [{ type: "text", text }],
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
			const text = result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
			return new Text(result.isError ? theme.fg("error", text) : text, outputPad, 0);
		},
	};
}