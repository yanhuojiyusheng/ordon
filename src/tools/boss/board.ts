import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { authorize } from "../../team/authz.js";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	content: Type.Optional(Type.String({ description: "要写入根看板的 markdown；不传则返回当前看板" })),
	department: Type.Optional(
		Type.String({
			description: "可选：仅用于只读查看直属一级部门（或空缺代管子部门）看板；传 department 时不得同时传 content",
		}),
	),
});

export function createBoardTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "board",
		label: "Board",
		exposure: "model-only",
		description:
			"分层共享看板工具：留空 department 时读写根看板 .pi/steward/board.md（直属成员看全文，一级部门看标题大纲；建议用 Markdown 标题组织）。传 department 时只读查看直属一级部门看板。不传 content 返回当前看板；传 content 写入根看板（传空串会清空）。",
		promptSnippet: "读写根看板（分层同步直属与一级部门），或传 department 只读查看直属部门看板。",
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			const targetDept = params.department?.trim();
			if (targetDept) {
				const mode = params.content !== undefined ? "write" : "read";
				const verdict = authorize(runtime.reload(), {
					from: "boss",
					action: "board",
					department: targetDept,
					boardMode: mode,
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
