import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { dispatchMemberRequest, nextRequestId, refused, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	action: Type.Union(
		[
			Type.Literal("list"),
			Type.Literal("show"),
			Type.Literal("init"),
			Type.Literal("merge"),
			Type.Literal("sync"),
			Type.Literal("drop"),
			Type.Literal("prune"),
		],
		{
			description:
				"list lists the worktrees of this department and its direct sub-departments; show shows a diff; init creates this department's main branch and worktree on demand; merge merges a subordinate member's or a direct sub-department branch into this department's main branch and cleans up; sync merges the superior's latest baseline into this department's main branch (conflicts stay in this department's worktree for you to resolve); drop cleans up an invalid worktree; prune bulk-cleans invalid worktrees of this department",
		},
	),
	taskId: Type.Optional(Type.String({ description: "Target task or sub-department main branch taskId (required for show / merge / drop; leave empty for init / sync to act on this department's main branch)" })),
});

export function createMemberWorktreeTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "worktree",
		label: "Worktree",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"Tool for managing this department's main branch and isolated git worktrees: create the department main branch on demand (init), inspect diffs (show), merge subordinate or sub-department branches into the department main branch (merge), line up the superior baseline and resolve conflicts yourself (sync), and clean up invalid isolation dirs (drop / prune). Never merge this department's main branch into the superior main branch yourself — the final merge happens when the superior accepts.",
		promptSnippet: "Manage this department's main branch and subordinate isolated worktrees (init/list/show/merge/sync/drop/prune).",
		promptGuidelines: [
			"Once acceptance criteria are met, merge into the department main branch with merge, and use sync to line up the superior branch on a baseline conflict; never drop valid unmerged changes.",
		],
		parameters,
		async execute(_id, params) {
			const action = params.action;
			const taskId = params.taskId?.trim();
			if ((action === "show" || action === "merge" || action === "drop") && !taskId) {
				return refused(`worktree ${action} 需要传入 taskId（可先用 action: "list" 查看本部门列表）`);
			}
			const requestId = nextRequestId("worktree");
			const targetLabel = taskId ?? action;
			const initNote = action === "init"
				? "目录切换要等你结束本轮后才生效：请先结束本轮，收到「已切入部门工作树」回执后再改文件；之后每次接活都会自动驻留部门工作树，无需再 init。"
				: "结果会发回你的会话。";
			return dispatchMemberRequest(
				{
					kind: "worktree",
					requestId,
					generation,
					action,
					...(taskId ? { taskId } : {}),
				},
				emit,
				callHost,
				{
					disconnectedText: "前台没接住这条 worktree 请求（连接已断），等它回来再试。",
					submittedText: `已提交给前台（请求 ${requestId}）：worktree ${action}${taskId ? ` (${taskId})` : ""}。${initNote}`,
					submittedDetails: { target: targetLabel },
				},
			);
		},
	});
}
