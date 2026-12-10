import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	content: Type.Optional(
		Type.String({
			description: "Markdown to write into your department board (an empty string clears the board); omit it to only read the board content",
		}),
	),
	department: Type.Optional(
		Type.String({
			description: "Optional: read-only view of a direct sub-department board (leave empty for your own board); when department is passed you must not also pass content",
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
	const deptLabelEn = department ? `the "${department}" department` : "this department";
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "board",
		label: "Board",
		exposure: "model-only",
		description:
			`${deptLabelEn} board tool: maintain this department's breakdown goals, interface contracts and boundaries (no running history log). Writes sync immediately to the department members (full text, effective at once) and to direct sub-departments (heading outline only, keeps prompt cache). Omit content to read the current board; pass department for a read-only view of a direct sub-department board.`,
		promptSnippet: "Read or write your department board, or read a direct sub-department board (read-only).",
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
