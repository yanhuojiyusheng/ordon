import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { StewardRuntime } from "../../workflow/runtime.js";

/** 角色字符串 → Role；认不出的当 worker（花名册是自由文本，不该因笔误拒绝开机）。 */
function parseRole(value: string | undefined): "boss" | "manager" | "worker" | "reviewer" | "planner" {
	if (value === "manager" || value === "reviewer" || value === "planner" || value === "worker" || value === "boss") {
		return value;
	}
	return "worker";
}

const parameters = Type.Object({
	members: Type.Array(
		Type.Object({
			name: Type.String({ description: "稳定 id（字母数字与 ._-），用作目录与会话文件名" }),
			codename: Type.Optional(Type.String({ description: "叫得出口的人名，如 阿岩/小满/老陈；不能是岗位名" })),
			role: Type.Optional(Type.String({ description: "manager / worker / reviewer / planner，默认 worker" })),
			department: Type.Optional(
				Type.String({
					description:
						"常驻部门名（跨任务保留，如 docs / core）。部门成员由部长管理，部长只能派活给本部门；留空 = 直属 boss。进一个新部门时这一批里必须带 role: \"manager\" 的部长，否则整批被拒",
				}),
			),
			persona: Type.Optional(
				Type.String({
					description: "可选：成员专属的简短性格、风格或专长描述，写入 .pi/steward/agents/<name>.md",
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

export function createHireTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters, HireDetails> {
	return {
		name: "hire",
		label: "Hire",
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
					role: parseRole(m.role),
					department: m.department,
					persona: m.persona,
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
	};
}
