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
				// 两个参数互斥：department 只用于只读查看。不先拦下会掉进授权层的写部门分支，
				// 报出「看板应由该部门部长维护」——把参数误用误导读成权限不足。
				return {
					content: [
						{
							type: "text",
							text: "拒绝：department 只用于只读查看部门看板，不能同时传 content；写根看板请去掉 department",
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
					content: [{ type: "text", text: text.trim() ? text : `(「${targetDept}」部门看板为空)` }],
					details: { ok: true, department: targetDept, length: text.length },
				};
			}
			if (params.content === undefined) {
				const text = runtime.readBoard();
				return {
					content: [{ type: "text", text: text.trim() ? text : "(黑板是空的)" }],
					details: { length: text.length },
				};
			}
			const blocked = runtime.blockedFromEditing();
			if (blocked) return { content: [{ type: "text", text: blocked }], details: { ok: false }, isError: true };
			const path = runtime.writeBoard(params.content);
			return { content: [{ type: "text", text: `已写入 ${path}` }], details: { path } };
		},
	};
}
