import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	BOARD_PREVIEW_CHARS,
	BOARD_WRITE_MAX_CHARS,
	hasBoardWriteArgs,
	validateBoardMutationShape,
} from "../../workflow/board-edit.ts";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	content: Type.Optional(Type.String({ description: `Full Markdown overwrite (<= ${BOARD_WRITE_MAX_CHARS} chars; "" clears)` })),
	prepend: Type.Optional(Type.String({ description: `Insert short entry at top (total <= ${BOARD_WRITE_MAX_CHARS} chars)` })),
	oldText: Type.Optional(Type.String({ description: "Exact unique text to replace/delete (pair with newText)" })),
	newText: Type.Optional(Type.String({ description: 'Replacement for oldText ("" deletes)' })),
	department: Type.Optional(Type.String({ description: "Read-only view of a direct sub-department board" })),
});

export function createMemberBoardTool(
	generation: number,
	department: string | undefined,
	emit: EmitMemberEvent,
	callHost?: CallHostRpc,
) {
	const deptLabel = department ? `the "${department}" department` : "this department";
	const deptLabelEn = department ? `the "${department}" department` : "this department";
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "board",
		label: "Board",
		exposure: "model-only",
		description:
			`Read/write ${deptLabelEn} board (cap ${BOARD_WRITE_MAX_CHARS} chars; first ${BOARD_PREVIEW_CHARS} chars shown inline in [BOARD]). Keep only concise active goals, contracts, and boundaries. Omit write args to read.`,
		promptSnippet: `Read/write your department board (<= ${BOARD_WRITE_MAX_CHARS} chars) or read a direct sub-department board.`,
		parameters,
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
			const scopeLabel = targetDept || department || "this department";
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
