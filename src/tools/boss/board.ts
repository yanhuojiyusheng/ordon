import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { authorize } from "../../team/authz.js";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	content: Type.Optional(Type.String({ description: "Markdown to write into the root board; omit to return the current board" })),
	department: Type.Optional(
		Type.String({
			description:
				"Optional: read-only view of a direct top-level department board (or of a vacant sub-department under acting management); department cannot be combined with content",
		}),
	),
});

export function createBoardTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "board",
		label: "Board",
		exposure: "model-only",
		description:
			"Layered shared board tool: with department left empty, read/write the root board .pi/steward/board.md (direct reports see the full text, top-level departments see the heading outline; organize with Markdown headings). Passing department switches to a read-only view of a direct top-level department board. Omit content to return the current board; pass content to write the root board (an empty string clears it).",
		promptSnippet:
			"Read/write the root board (layered sync to direct reports and top-level departments), or pass department for a read-only direct-department board.",
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			const targetDept = params.department?.trim();
			if (targetDept && params.content !== undefined) {
				// The two parameters are mutually exclusive: department is for read-only viewing only. Without this guard the call
				// falls into the authorization layer's write-department branch and reports "the board should be maintained by that department's manager" — a param misuse misread as insufficient permission.
				return {
					content: [
						{
							type: "text",
							text: "Refused: department is only for read-only viewing of a department board and cannot be combined with content; to write the root board, drop department",
						},
					],
					details: { ok: false, department: targetDept },
					isError: true,
				};
			}
			if (targetDept) {
				const verdict = authorize(runtime.reload(), {
					from: "boss",
					action: "board",
					department: targetDept,
					boardMode: "read",
				});
				if (!verdict.ok) {
					return {
						content: [{ type: "text", text: verdict.reason ?? "board refused" }],
						details: { ok: false, department: targetDept },
						isError: true,
					};
				}
				const text = runtime.readDepartmentBoard(targetDept);
				return {
					content: [{ type: "text", text: text.trim() ? text : `(the "${targetDept}" department board is empty)` }],
					details: { ok: true, department: targetDept, length: text.length },
				};
			}
			if (params.content === undefined) {
				const text = runtime.readBoard();
				return {
					content: [{ type: "text", text: text.trim() ? text : "(the root board is empty)" }],
					details: { length: text.length },
				};
			}
			const blocked = runtime.blockedFromEditing();
			if (blocked) return { content: [{ type: "text", text: blocked }], details: { ok: false }, isError: true };
			const path = runtime.writeBoard(params.content);
			return { content: [{ type: "text", text: `Wrote ${path}` }], details: { path } };
		},
	};
}
