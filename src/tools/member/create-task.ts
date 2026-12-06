import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { nextRequestId, refused, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	target: Type.String({ description: "[必填] 接收人（name 或 codename）：仅限本部门直属成员、直属子部门部长或同父级兄弟部长" }),
	title: Type.Optional(
		Type.String({
			description: "[选填] ≤20 字的简短任务标题（便于任务树、等待树、统计与下级查看上级任务；省略时自动从 goal 提炼）",
		}),
	),
	goal: Type.String({
		minLength: 1,
		description: "[必填] 仅写本次要达成的目标、增量修改点或核查点（禁写背景、边界、测试命令与大段具体代码实现）",
	}),
	parentTaskId: Type.Optional(
		Type.String({
			description: "[选填] 上级任务 taskId（默认自动挂载到你当前激活的接单任务下；同时并行处理多条上级任务时可显式指定）",
		}),
	),
	files: Type.Optional(Type.Array(Type.String(), { description: "[选填] 入口文件、file:line 或 worktree 路径" })),
	context: Type.Optional(
		Type.String({
			description: "[选填] 仅补充接收人尚不知道的前置事实（已在 [BOARD]/[FACTS] 或该成员历史对话中的信息留空）",
		}),
	),
	boundaries: Type.Optional(
		Type.Array(Type.String(), {
			description: "[选填] 禁改范围与必须守住的边界条件（短词条列表）；简单任务留空",
		}),
	),
	verify: Type.Optional(Type.String({ description: "[选填] 验收命令或判据；纯查询/总结留空" })),
	isolate: Type.Optional(
		Type.Boolean({ description: "[选填] 并行写隔离（设为 true 时为写任务强制分配独立 git worktree）" }),
	),
});

export function createMemberCreateTaskTool(generation: number, emit: EmitMemberEvent) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "create_task",
		label: "Create Task",
		description:
			"正式给本部门成员或其他部门现任部长创建任务（生成 taskId 并同步进对方的 [TASKS] 状态块）。禁止给 boss 或外部门普通成员 create_task。goal 只写本次核心目标或核查点，其余字段按需选填、简单任务留空；对方通过 report(kind=\"done\") 交卷且验收通过后调用 finish_task 结单。",
		promptSnippet: "给本部门成员或其他部门部长创建精炼任务（goal 必填，其余按需选填），验收后用 finish_task 结单。",
		promptGuidelines: [
			"正式派活一律用 create_task（只允许派给本部门成员或其他部门现任部长）；日常沟通、催办或打回修改请用 talk。",
			"goal 保持精炼（建议 1～5 句），转派时只提炼本单增量目标，禁止整段复制粘贴上级原文，也不要替执行者写具体代码片段。",
			"files / context / boundaries / verify 按需选填，已知或简单任务留空，严禁与 goal 或 [BOARD] 重复。",
			"请求编号表示已提交，前台会发回 taskId 与受理结论；对方 report(kind=\"done\") 提交后，验收通过调用 finish_task 结单，不满意用 talk 打回。",
		],
		parameters,
		async execute(_id, params) {
			const requestId = nextRequestId("create_task");
			if (!emit({
				kind: "delegate",
				requestId,
				generation,
				target: params.target,
				task: params.goal,
				goal: params.goal,
				...(params.title !== undefined ? { title: params.title } : {}),
				...(params.parentTaskId?.trim() ? { parentTaskId: params.parentTaskId.trim() } : {}),
				...(params.files ? { files: params.files } : {}),
				...(params.context ? { context: params.context } : {}),
				...(params.boundaries ? { boundaries: params.boundaries } : {}),
				...(params.verify ? { verify: params.verify } : {}),
				...(params.isolate ? { isolate: true } : {}),
			})) {
				return refused("前台没接住这条 create_task（连接已断），等它回来再试。");
			}
			return {
				content: [{ type: "text", text: `已提交给前台（请求 ${requestId}）：为 ${params.target} 创建任务。受理结果与 taskId 会发回你的会话。` }],
				details: { status: "submitted", requestId, target: params.target },
			};
		},
	});
}
