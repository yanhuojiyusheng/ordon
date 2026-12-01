import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { nextRequestId, refused, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	target: Type.String({ description: "成员名" }),
	text: Type.String({ minLength: 1, description: "笔记内容" }),
});

export function createNoteTool(generation: number, emit: EmitMemberEvent) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "note",
		label: "Note",
		description: "追加交接笔记给本部门成员或其他在岗部长，对方下次接任务时会看到。",
		parameters,
		async execute(_id, params) {
			const requestId = nextRequestId("note");
			if (!emit({ kind: "note", requestId, generation, target: params.target, text: params.text })) {
				return refused("前台没接住这条笔记（连接已断），等它回来再试。");
			}
			return {
				content: [{ type: "text" as const, text: `笔记请求已提交（请求 ${requestId}）。前台会把处理结果发回你的会话。` }],
				details: { status: "submitted", requestId, target: params.target },
			};
		},
	});
}
