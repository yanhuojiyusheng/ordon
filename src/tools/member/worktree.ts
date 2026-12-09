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
				"list 查看本部门及直属子部门工作树；show 看 diff；init 按需建立本部门主分支与工作树；merge 将本部门下属或直属子部门分支合入本部门主分支并清理；sync 将上级最新基线合入本部门主分支（冲突保留在本部门工作树自解）；drop 清理无效工作树；prune 批量清理本部门无效工作树",
		},
	),
	taskId: Type.Optional(Type.String({ description: "目标任务或子部门主分支编号 taskId（show / merge / drop 必填；init / sync 留空作用于本部门主分支）" })),
});

export function createMemberWorktreeTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "worktree",
		label: "Worktree",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"本部门主分支与隔离 git worktree 管理工具：按需建本部门主分支（init），查看 diff（show），将本部门下属/子部门分支合入本部门主分支（merge），拉齐上级基线自解冲突（sync），以及清理无效隔离目录（drop / prune）。严禁将本部门主分支自行合入上级主分支，最终合入由上级验收执行。",
		promptSnippet: "管理本部门主分支与下属隔离 worktree（init/list/show/merge/sync/drop/prune）。",
		promptGuidelines: [
			"验收达标用 merge 合入本部门主分支，基线冲突用 sync 拉齐上级分支；严禁对未合入有效改动执行 drop。",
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
