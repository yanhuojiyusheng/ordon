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
	strategy: Type.Optional(
		Type.Enum(["squash", "no-ff"], {
			description: "仅 merge 可选：合入根主分支默认 squash（压缩为 1 条干净单亲线性提交）；合入嵌套部门主分支固定 no-ff 保基线。需在根分支保留拓扑时显式传 no-ff；对嵌套目标传 squash 会在任何 Git 变更前被拒绝",
		}),
	),
	message: Type.Optional(
		Type.String({
			description: "仅 merge 可选：自定义根主分支合入提交信息（如 \"fix(lock): ...\"；省略时自动取任务 title）",
		}),
	),
	force: Type.Optional(
		Type.Boolean({
			description: "仅 drop 可选：设为 true 才允许强制丢弃仍含未提交改动或未合入提交的 worktree（默认 false，安全拦截有效成果）",
		}),
	),
	includeSquashed: Type.Optional(
		Type.Boolean({
			description: "仅 prune 可选：设为 true 时连同清理经 git cherry 确认非空净改动已 squash 合入 HEAD 的孤儿临时分支（默认 false）",
		}),
	),
	allTeams: Type.Optional(
		Type.Boolean({
			description: "仅 prune 可选：设为 true 时扫描全部 steward 团队分支前缀（仍跳过任意活动 worktree 检出或未合入分支；默认 false 仅当前团队与已注销团队）",
		}),
	),
	dryRun: Type.Optional(
		Type.Boolean({
			description: "仅 prune 可选：设为 true 时仅预览将清理与保留的 worktree/分支，不执行删除",
		}),
	),
});

export function createWorktreeTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "worktree",
		label: "Worktree",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"受控管理并行写任务与一级部门主分支的隔离 git worktree：list 查看列表，show 看 diff，merge 合并回本地基线分支并清理（根主分支默认 squash 为单条干净线性提交，嵌套部门主分支默认 no-ff 保基线，不主动 git push），drop 丢弃改动，prune 安全清理失效 worktree 与已合入孤儿分支。",
		promptSnippet: "查看、合并（根默认 squash、嵌套部门默认 no-ff）、丢弃或清理隔离 git worktree。",
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			if (params.action === "list") {
				const records = runtime.worktreeList();
				const text =
					records.length === 0
						? "没有隔离中的 worktree 任务。"
						: records
								.map((r) => {
									const tag = r.kind === "department" && r.department ? ` [部门主分支:${r.department}]` : "";
									return `${r.taskId}${tag}  ${r.branch}  基线 ${r.base || "未知"}  ${r.path}`;
								})
								.join("\n");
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
				const result = runtime.pruneWorktrees({
					pruneOrphanBranches: true,
					...(params.includeSquashed ? { includeSquashed: true } : {}),
					...(params.allTeams ? { allTeams: true } : {}),
					...(params.dryRun ? { dryRun: true } : {}),
				});
				return {
					content: [{ type: "text", text: result.message }],
					details: {
						ok: result.ok,
						action: "prune",
						prunedIds: result.prunedIds,
						prunedBranches: result.prunedBranches,
						keptOrphanBranches: result.keptOrphanBranches,
						...(result.dryRun ? { dryRun: true } : {}),
					},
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

			// 统一走安全入口：先预检（在途/下级依赖/有效内容），只对部门主分支释放驻留部长，失败自动重绑。
			const result = await runtime.settleWorktree(taskId, params.action, {
				force: params.force === true,
				...(params.action === "merge" && params.strategy ? { strategy: params.strategy } : {}),
				...(params.action === "merge" && params.message?.trim() ? { message: params.message.trim() } : {}),
			});
			return {
				content: [{ type: "text", text: result.message }],
				details: { ok: result.ok, action: params.action, taskId },
				isError: !result.ok,
			};
		},
	};
}
