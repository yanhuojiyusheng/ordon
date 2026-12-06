import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { nextRequestId, refused, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	action: Type.Union([Type.Literal("list"), Type.Literal("show"), Type.Literal("drop"), Type.Literal("prune")], {
		description: "list 查看本部门隔离列表；show 查看 diff；drop 清理本部门已无效（无未提交改动/未合入提交）的 worktree（有效成果会自动拦截，确认废弃须报请 boss 强制丢弃）；prune 批量清理本部门无效 worktree",
	}),
	taskId: Type.Optional(Type.String({ description: "目标任务编号 taskId（show / drop 必填）" })),
});

export function createMemberWorktreeTool(generation: number, emit: EmitMemberEvent) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "worktree",
		label: "Worktree",
		exposure: "model-only",
		description:
			"查看与清理本部门并行写任务的临时 git worktree（仅限本部门 list / show / drop / prune；无 merge 权限，合并主分支由 boss 负责）。",
		promptSnippet: "查看或清理本部门临时 git worktree（list/show/drop/prune，限本部门）。",
		promptGuidelines: [
			"仅可操作本部门任务的 worktree；合并回主分支仍由 boss 负责，本工具不提供 merge。",
			"调用 finish_task 结单后，如果提示该任务关联的 worktree 已经无效（如无改动、已合并或任务已取消不再需要），请及时调用 worktree({ action: \"drop\", taskId }) 或 worktree({ action: \"prune\" }) 清理。",
		],
		parameters,
		async execute(_id, params) {
			const action = params.action;
			const taskId = params.taskId?.trim();
			if ((action === "show" || action === "drop") && !taskId) {
				return refused(`worktree ${action} 需要传入 taskId（可先用 action: "list" 查看本部门列表）`);
			}
			const requestId = nextRequestId("worktree");
			if (!emit({
				kind: "worktree",
				requestId,
				generation,
				action,
				...(taskId ? { taskId } : {}),
			})) {
				return refused("前台没接住这条 worktree 请求（连接已断），等它回来再试。");
			}
			const targetLabel = taskId ?? action;
			return {
				content: [{ type: "text", text: `已提交给前台（请求 ${requestId}）：worktree ${action}${taskId ? ` (${taskId})` : ""}。结果会发回你的会话。` }],
				details: { status: "submitted", requestId, target: targetLabel },
			};
		},
	});
}
