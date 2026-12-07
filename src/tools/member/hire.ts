import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { THINKING_LEVELS } from "../../rack/model-spec.ts";
import { nextRequestId, refused, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	members: Type.Array(
		Type.Object({
			name: Type.String({ description: "稳定 id" }),
			codename: Type.Optional(Type.String({ description: "人名，不能是岗位名" })),
			role: Type.Optional(
				Type.Enum(["worker", "reviewer", "planner"], {
					description:
						"默认 worker。写代码与改测试用 worker；纯只读审查、复现与独立复核必须用 reviewer（避免触发写门禁与空隔离目录）；复杂方案设计用 planner",
				}),
			),
			persona: Type.Optional(Type.String({ description: "可选：成员专属性格、风格或专长描述" })),
			model: Type.Optional(Type.String({ description: "可选：该成员专属模型（如 provider/modelId），覆盖角色默认" })),
			thinkingLevel: Type.Optional(Type.Enum([...THINKING_LEVELS], { description: "可选：该成员专属思考强度" })),
		}),
	),
});

export function createHireTool(generation: number, emit: EmitMemberEvent) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "hire",
		label: "Hire",
		exposure: "model-only",
		description:
			"给本部门批量招人（仅限本部门 worker/reviewer/planner）。优先复用本部门已有空闲成员；遇角色缺口、独立子任务可并行加速但空闲 worker 不足、或跨子模块需隔离上下文时，应主动补员。全队招完少于 10 人免审直接入册；满 10 人后单批达到全队 30%（向上取整，如 10 人时一次招 3 人及以上）才需审批。",
		promptSnippet: "为本部门批量招人（10 人以下免审直接入册；满 10 人单批达 30% 向上取整才需审批）。",
		promptGuidelines: [
			"优先复用本部门现有空闲且角色匹配的成员，不重复招冗余人手。",
			"分清角色对口：写代码/改测试配 worker，纯只读排查、复现与独立复核必须配 reviewer，复杂方案设计配 planner；遇明确角色缺口或 ≥2 条独立写线可并行时主动补员。",
		],
		parameters,
		async execute(_id, params) {
			const requestId = nextRequestId("hire");
			if (!emit({ kind: "delegate", requestId, generation, target: "", task: "", hire: params.members })) {
				return refused("前台没接住这条招聘请求（连接已断），等它回来再试。");
			}
			return {
				content: [
					{ type: "text" as const, text: `招聘请求已上交给前台（${params.members.length} 人，请求 ${requestId}）；审批与落盘由前台完成，处理结果会发回你的会话。` },
				],
				details: { status: "submitted", requestId, count: params.members.length },
			};
		},
	});
}
