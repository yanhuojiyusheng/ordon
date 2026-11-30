import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { THINKING_LEVELS } from "../../rack/model-spec.ts";
import { nextRequestId, refused, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	members: Type.Array(
		Type.Object({
			name: Type.String({ description: "稳定 id" }),
			codename: Type.Optional(Type.String({ description: "人名，不能是岗位名" })),
			role: Type.Optional(Type.Enum(["worker", "reviewer", "planner"], { description: "默认 worker" })),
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
		description: "给本部门招人（只能招进自己的部门）。批量：一次传 members。",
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
