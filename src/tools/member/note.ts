import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { dispatchMemberRequest, nextRequestId, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	target: Type.String({ minLength: 1, description: "[必填] 成员名或代号（本部门直属下属、直接子部门部长或同父级直属成员与兄弟部长）" }),
	text: Type.String({ minLength: 1, description: "[必填] 交接笔记正文（markdown，带署名追加）" }),
});

export function createNoteTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "note",
		label: "Note",
		exposure: "model-only",
		description: "向本部门直属下属（含直接子部门部长）或同级成员（同父级直属成员与兄弟部长）追加交接笔记（带署名追加），对方下次接任务时自动可见。",
		parameters,
		async execute(_id, params) {
			const requestId = nextRequestId("note");
			return dispatchMemberRequest(
				{ kind: "note", requestId, generation, target: params.target, text: params.text },
				emit,
				callHost,
				{
					disconnectedText: "前台没接住这条笔记（连接已断），等它回来再试。",
					submittedText: `笔记请求已提交（请求 ${requestId}）。前台会把处理结果发回你的会话。`,
					submittedDetails: { target: params.target },
				},
			);
		},
	});
}
