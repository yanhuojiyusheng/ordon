import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	action: Type.Union([
		Type.Literal("list"),
		Type.Literal("show"),
		Type.Literal("merge"),
		Type.Literal("drop"),
		Type.Literal("prune"),
	], {
		description: "list 查看列表；show 查看 diff；merge 合并回本地基线分支（不主动 push）；drop 丢弃改动并清理；prune 安全清理失效/空/已合并 worktree 及已合入孤儿分支",
	}),
	taskId: Type.Optional(Type.String({ description: "目标任务编号 taskId（show / merge / drop 必填）" })),
	force: Type.Optional(
		Type.Boolean({
			description: "仅 drop 可选：设为 true 才允许强制丢弃仍含未提交改动或未合入提交的 worktree（默认 false，安全拦截有效成果）",
		}),
	),
});

export function createWorktreeTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "worktree",
		label: "Worktree",
		exposure: "model-only",
		description:
			"受控管理并行写任务的隔离 git worktree：list 查看列表，show 看 diff，merge 合并回本地基线分支并清理（绝不主动 git push），drop 丢弃改动，prune 安全清理失效 worktree 与已合入孤儿分支。",
		promptSnippet: "查看、验收合并、丢弃或安全清理并行任务的临时 git worktree（仅本地合并，不主动 push）。",
		promptGuidelines: [
			"隔离 worktree 完工后，先用 worktree({ action: \"show\", taskId }) 审查 diff，再 merge 或 drop。",
			"drop 默认只允许清理已无效（无未提交改动且无未合入提交）的 worktree；确认要废弃仍有未合入改动的现场时，必须显式传 force: true。",
			"finish_task 结单或取消后，如果关联的 worktree 已经无效或不再需要，请及时调 worktree({ action: \"drop\", taskId }) 或 worktree({ action: \"prune\" }) 清理。",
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

			if (params.action === "prune") {
				const blocked = runtime.blockedFromEditing();
				if (blocked) {
					return {
						content: [{ type: "text", text: blocked }],
						details: { ok: false, blocked: true, action: "prune" },
						isError: true,
					};
				}
				const result = runtime.pruneWorktrees({ pruneOrphanBranches: true });
				return {
					content: [{ type: "text", text: result.message }],
					details: { ok: result.ok, action: "prune", prunedIds: result.prunedIds, prunedBranches: result.prunedBranches },
					isError: !result.ok,
				};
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

			const result =
				params.action === "merge"
					? runtime.mergeWorktree(taskId)
					: runtime.discardWorktree(taskId, { force: params.force === true });
			return {
				content: [{ type: "text", text: result.message }],
				details: { ok: result.ok, action: params.action, taskId },
				isError: !result.ok,
			};
		},
	};
}
