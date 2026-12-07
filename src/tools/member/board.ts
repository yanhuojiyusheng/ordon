import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	content: Type.Optional(
		Type.String({
			description: "要写入本部门看板的 markdown（传空串会清空本部门看板）；不传则只读返回看板内容",
		}),
	),
	department: Type.Optional(
		Type.String({
			description: "可选：仅用于只读查看直属子部门看板（留空表示本部门看板）；传 department 时不得同时传 content 改写他人看板",
		}),
	),
});

export function createMemberBoardTool(
	generation: number,
	department: string | undefined,
	emit: EmitMemberEvent,
	callHost?: CallHostRpc,
) {
	const deptLabel = department ? `「${department}」部门` : "本部门";
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "board",
		label: "Board",
		exposure: "model-only",
		description:
			`${deptLabel}看板工具：维护本部门的拆解目标、接口约定与禁区（不堆历史流水账）。写入后自动同步给本部门成员（本级全文，立即生效）与直属子部门（标题大纲，保缓存）。不传 content 返回当前看板；传 department 可只读查看直属子部门看板。`,
		promptSnippet: "读写本部门看板（自动分层同步本部门与直属子部门），或只读查看直属子部门看板。",
		promptGuidelines: [
			"看板写精炼的本部门目标、接口约定与禁区，用 Markdown 标题组织，方便下级子部门抽取标题大纲。",
			"只能写本部门看板；传 department 仅用于只读查看直属子部门看板。",
		],
		parameters,
		async execute(_id, params) {
			const targetDept = params.department?.trim();
			if (targetDept && params.content !== undefined && targetDept !== (department ?? "").trim()) {
				return refused(`只能修改${deptLabel}看板，不能改写「${targetDept}」的看板；传 department 仅用于只读查看直属子部门看板。`);
			}
			const requestId = nextRequestId("board");
			const actionLabel = params.content !== undefined ? "写入" : "读取";
			const scopeLabel = targetDept || department || "本部门";
			return dispatchMemberRequest(
				{
					kind: "board",
					requestId,
					generation,
					...(params.content !== undefined ? { content: params.content } : {}),
					...(targetDept ? { department: targetDept } : {}),
				},
				emit,
				callHost,
				{
					disconnectedText: "前台没接住这条 board 请求（连接已断），等它回来再试。",
					submittedText: `已提交给前台（请求 ${requestId}）：${actionLabel}「${scopeLabel}」看板。结果会发回你的会话。`,
					submittedDetails: { target: scopeLabel },
				},
			);
		},
	});
}
