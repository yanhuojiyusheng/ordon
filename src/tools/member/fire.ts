import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { dispatchMemberRequest, nextRequestId, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	names: Type.Array(Type.String(), { description: "Names of ordinary members of your department to suspend (fire)" }),
});

export function createFireTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "fire",
		label: "Fire",
		exposure: "model-only",
		executionMode: "sequential",
		description: "Suspend (fire) ordinary members of your department (by member name, several at once): stops them immediately and archives their workspace; boss can recall them within 30 minutes; re-hiring the same name opens a new generation session.",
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
