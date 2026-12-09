import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { dispatchMemberRequest, nextRequestId, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	names: Type.Array(Type.String(), { description: "要暂离（开除）的本部门普通成员名" }),
});

export function createFireTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "fire",
		label: "Fire",
		exposure: "model-only",
		executionMode: "sequential",
		description: "暂离（开除）本部门的普通成员（用成员名，可一次多个）：立即停活并归档现场，30 分钟内可由 boss 召回；同名重招将开启新代次会话。",
		parameters,
		async execute(_id, params) {
			const requestId = nextRequestId("fire");
			return dispatchMemberRequest(
				{ kind: "delegate", requestId, generation, target: "", task: "", fire: params.names },
				emit,
				callHost,
				{
					disconnectedText: "前台没接住这条开除请求（连接已断），等它回来再试。",
					submittedText: `开除请求已上交给前台：${params.names.join("、")}（请求 ${requestId}）。处理结果会发回你的会话。`,
					submittedDetails: { names: params.names },
				},
			);
		},
	});
}
