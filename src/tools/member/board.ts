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
	const deptLabel = department ? `the "${department}" department` : "this department";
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
				return refused(`You may only edit the ${deptLabel} board and cannot rewrite the "${targetDept}" board; pass department only to read a direct sub-department board.`);
			}
			const requestId = nextRequestId("board");
			const actionLabel = params.content !== undefined ? "write" : "read";
			const scopeLabel = targetDept || department || "this department";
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
					disconnectedText: "The front-end did not pick up this board request (connection closed); try again when it is back.",
					submittedText: `Submitted to the front-end (request ${requestId}): ${actionLabel} the "${scopeLabel}" board. The result will be sent back to your session.`,
					submittedDetails: { target: scopeLabel },
				},
			);
		},
	});
}
