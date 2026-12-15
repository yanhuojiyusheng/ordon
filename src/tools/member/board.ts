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
	content: Type.Optional(
		Type.String({
			description: `Full Markdown overwrite of your department board (≤ ${BOARD_WRITE_MAX_CHARS} chars; pass "" to clear). Mutually exclusive with prepend and oldText/newText.`,
		}),
	),
	prepend: Type.Optional(
		Type.String({
			description: `Insert a short new entry at the top of your department board so the latest item is always visible first (total ≤ ${BOARD_WRITE_MAX_CHARS} chars). Mutually exclusive with content and oldText/newText.`,
		}),
	),
	oldText: Type.Optional(
		Type.String({
			description: "Exact unique text in your current department board to replace or delete (must be paired with newText).",
		}),
	),
	newText: Type.Optional(
		Type.String({
			description: 'Replacement text for oldText (pass "" to delete oldText; must be paired with oldText).',
		}),
	),
	department: Type.Optional(
		Type.String({
			description: "Optional: read-only view of a direct sub-department board (omit or leave empty for your own board; whitespace-only is refused); cannot be combined with any write argument",
		}),
	),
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
			`${deptLabelEn} board tool (hard cap ${BOARD_WRITE_MAX_CHARS} chars; department members and direct sub-department managers see the first ${BOARD_PREVIEW_CHARS} chars inline in [BOARD]). Keep only concise active goals, interface contracts, and hard boundaries—no commit lists, file dumps, or final delivery summaries (use deliver). With no write args, reads your department board (or pass department for a read-only direct sub-department board; whitespace-only department is refused). Write using one mode: content (full overwrite, "" clears), prepend (inserts newest entry at the top), or oldText + newText (targeted edit/delete).`,
		promptSnippet:
			`Read/write your concise department board (≤${BOARD_WRITE_MAX_CHARS} chars; content overwrite, prepend at top, or oldText/newText edit), or pass department to read a direct sub-department board.`,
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
			if (targetDept && isWrite && targetDept !== (department ?? "").trim()) {
				return refused(
					`You may only edit the ${deptLabel} board and cannot rewrite the "${targetDept}" board; pass department only to read a direct sub-department board.`,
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
