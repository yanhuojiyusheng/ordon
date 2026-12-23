import { defineTool } from "@earendil-works/pi-coding-agent";
import { hasBoardWriteArgs, validateBoardMutationShape } from "../../workflow/board-edit.ts";
import { boardToolDocs, memberBoardParametersSchema } from "../org-tool-schemas.ts";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

export function createMemberBoardTool(
	generation: number,
	department: string | undefined,
	emit: EmitMemberEvent,
	callHost?: CallHostRpc,
) {
	const deptLabel = department ? `the "${department}" department` : "this department";
	const docs = boardToolDocs("member", department);
	return defineTool<typeof memberBoardParametersSchema, MemberRequestDetails>({
		name: "board",
		label: "Board",
		exposure: "model-only",
		description: docs.description,
		promptSnippet: docs.promptSnippet,
		parameters: memberBoardParametersSchema,
		async execute(_id, params) {
			const rawDepartment = params.department;
			const targetDept = rawDepartment?.trim();
			if (rawDepartment !== undefined && rawDepartment !== "" && !targetDept) {
				// A whitespace-only department is a typo, not "no department": silently reading (or writing) our own board while
				// the caller asked for a department board hides the mistake. Refuse before any read or write happens.
				return refused(
					`department ${JSON.stringify(rawDepartment)} is blank after trimming; pass a department name, or omit department to read/write your own department board`,
				);
			}
			const rawWfId = params.wfId;
			const targetWfId = rawWfId?.trim();
			if (rawWfId !== undefined && rawWfId !== "" && !targetWfId) {
				return refused(
					`wfId ${JSON.stringify(rawWfId)} is blank after trimming; pass a live workflow id, or omit wfId to read/write your own department board`,
				);
			}
			if (targetDept && targetWfId) {
				return refused(
					"department and wfId are mutually exclusive; pass department to read a direct sub-department board, or wfId to read/write a workflow-scoped board.",
				);
			}
			const isWrite = hasBoardWriteArgs(params);
			if (targetDept && isWrite) {
				return refused(
					`You may only edit the ${deptLabel} board; pass department only to read a direct sub-department board and omit department to edit your own board.`,
				);
			}
			const shape = validateBoardMutationShape(params);
			if (!shape.ok) return refused(shape.message);
			const requestId = nextRequestId("board");
			const actionLabel = isWrite ? "write" : "read";
			const scopeLabel = targetWfId || targetDept || department || "this department";
			return dispatchMemberRequest(
				{
					kind: "board",
					requestId,
					generation,
					...(params.content !== undefined ? { content: params.content } : {}),
					...(params.prepend !== undefined ? { prepend: params.prepend } : {}),
					...(params.oldText !== undefined ? { oldText: params.oldText } : {}),
					...(params.newText !== undefined ? { newText: params.newText } : {}),
					...(targetDept ? { department: targetDept } : {}),
					...(targetWfId ? { wfId: targetWfId } : {}),
				},
				emit,
				callHost,
				{
					disconnectedText: "The front-end did not pick up this board request (connection closed); try again when it is back.",
					submittedText: `Submitted to the front-end (request ${requestId}): ${actionLabel} the "${scopeLabel}" board. The result will be sent back to your session.`,
					submittedDetails: { target: scopeLabel },
				},
			);
		},
	});
}
