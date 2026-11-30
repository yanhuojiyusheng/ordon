import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { nextRequestId, refused, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	names: Type.Array(Type.String(), { description: "要开除的成员名" }),
});

export function createFireTool(generation: number, emit: EmitMemberEvent) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "fire",
		label: "Fire",
		description: "开除本部门的成员（用成员名，可一次多个）。",
		parameters,
		async execute(_id, params) {
			const requestId = nextRequestId("fire");
			if (!emit({ kind: "delegate", requestId, generation, target: "", task: "", fire: params.names })) {
				return refused("前台没接住这条开除请求（连接已断），等它回来再试。");
			}
			return {
				content: [{ type: "text" as const, text: `开除请求已上交给前台：${params.names.join("、")}（请求 ${requestId}）。处理结果会发回你的会话。` }],
				details: { status: "submitted", requestId, names: params.names },
			};
		},
	});
}
