import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { nextRequestId, refused, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	target: Type.String({ description: "成员名（name）" }),
	task: Type.String({ description: "要它做什么，写清楚交付物与验收方式" }),
});

export function createTalkTool(generation: number, emit: EmitMemberEvent) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "talk",
		label: "Talk",
		description: "把一条任务派给本部门的某个成员（用成员的名字，不是代号）。",
		parameters,
		async execute(_id, params) {
			const requestId = nextRequestId("talk");
			if (!emit({ kind: "delegate", requestId, generation, target: params.target, task: params.task })) {
				return refused("前台没接住这条派活（连接已断），等它回来再试。");
			}
			return {
				// 前台还要查授权、查目标和排队，处理后会把结论发回部长会话。
				content: [{ type: "text" as const, text: `已提交给前台（请求 ${requestId}）：派给 ${params.target}。处理结果会发回你的会话。` }],
				details: { status: "submitted", requestId, target: params.target },
			};
		},
	});
}
