import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	action: Type.Union([Type.Literal("list"), Type.Literal("show"), Type.Literal("merge"), Type.Literal("drop")], {
		description: "list 查看列表；show 查看 diff；merge 合并回本地基线分支（不主动 push）；drop 丢弃改动并清理",
	}),
	taskId: Type.Optional(Type.String({ description: "目标任务编号 taskId（show / merge / drop 必填）" })),
});

export function createWorktreeTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "worktree",
		label: "Worktree",
		description:
			"受控管理并行写任务的隔离 git worktree：list 查看列表，show 看 diff，merge 合并回本地基线分支并清理（绝不主动 git push），drop 丢弃改动。",
		promptSnippet: "查看、验收合并或丢弃并行任务的临时 git worktree（仅本地合并，不主动 push）。",
		promptGuidelines: [
			"隔离 worktree 完工后，先用 worktree({ action: \"show\", taskId }) 审查 diff，再 merge 或 drop。",
			"merge 只合入本地基线分支，不要主动执行 git push。",
		],
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			if (params.action === "list") {
				const records = runtime.worktreeList();
				const text =
					records.length === 0
						? "没有隔离中的 worktree 任务。"
						: records.map((r) => `${r.taskId}  ${r.branch}  基线 ${r.base || "未知"}  ${r.path}`).join("\n");
				return { content: [{ type: "text", text }], details: { ok: true, action: "list", records } };
			}

			const taskId = params.taskId?.trim();
			if (!taskId) {
				return {
					content: [{ type: "text", text: `worktree ${params.action} 需要传入 taskId（可先用 action: "list" 查看）` }],
					details: { ok: false, action: params.action },
					isError: true,
				};
			}

			if (params.action === "show") {
				const result = runtime.inspectWorktree(taskId);
				const text = result.diff ? `${result.message}\n\n${result.diff}` : result.message;
				return {
					content: [{ type: "text", text }],
					details: { ok: result.ok, action: "show", taskId },
					isError: !result.ok,
				};
			}

			const blocked = runtime.blockedFromEditing();
			if (blocked) {
				return {
					content: [{ type: "text", text: blocked }],
					details: { ok: false, blocked: true, action: params.action, taskId },
					isError: true,
				};
			}

			const result = params.action === "merge" ? runtime.mergeWorktree(taskId) : runtime.discardWorktree(taskId);
			return {
				content: [{ type: "text", text: result.message }],
				details: { ok: result.ok, action: params.action, taskId },
				isError: !result.ok,
			};
		},
	};
}
