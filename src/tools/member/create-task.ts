import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { dispatchMemberRequest, nextRequestId, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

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

export function createMemberCreateTaskTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "create_task",
		label: "Create Task",
		exposure: "model-only",
		description:
			"给本部门直属成员、直属子部门部长或同父级兄弟部长创建任务（生成 taskId 写入对方 [TASKS]）。禁派给 boss 或越级外部门普通成员。",
		promptSnippet: "给本部门成员、直属子部长或兄弟部长创建任务（goal 必填），验收后用 finish_task 结单。",
		promptGuidelines: [
			"只写本单增量目标，禁整段照搬上级原文或替执行者写具体代码；非必要字段留空。",
			"对方 report(kind=\"done\") 交卷后，通过调 finish_task 结单，不通过调 rework_task({ taskId, text }) 打回。",
		],
		parameters,
		async execute(_id, params) {
			const requestId = nextRequestId("create_task");
			return dispatchMemberRequest(
				{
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
				},
				emit,
				callHost,
				{
					disconnectedText: "前台没接住这条 create_task（连接已断），等它回来再试。",
					submittedText: `已提交给前台（请求 ${requestId}）：为 ${params.target} 创建任务。受理结果与 taskId 会发回你的会话。`,
					submittedDetails: { target: params.target },
				},
			);
		},
	});
}
