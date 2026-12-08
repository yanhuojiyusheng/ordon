import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { dispatchMemberRequest, nextRequestId, type CallHostRpc, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	target: Type.String({ description: "[必填] 接收人（name 或 codename）：仅限本部门直属下属（含直接子部门部长）或同级成员（同父级直属成员与兄弟部长）" }),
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
			description: "[选填] 上级任务 taskId。省略时仅在你名下恰好 1 条活跃父任务（无活跃时仅 1 条排队）时自动挂载；多个候选会拒绝，必须显式指定。",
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
		Type.Boolean({ description: "[选填] 并行写隔离（设为 true 时为写任务强制分配独立 git worktree；与 readOnly: true 互斥）" }),
	),
	readOnly: Type.Optional(
		Type.Boolean({
			description: "[选填] 只读分析单（设为 true 时跳过子部门/并行 worktree 隔离与主写锁，运行期仅放行读仓库与写入 .pi/steward/tmp/；与 isolate: true 互斥）",
		}),
	),
});

export function createMemberCreateTaskTool(generation: number, emit: EmitMemberEvent, callHost?: CallHostRpc) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "create_task",
		label: "Create Task",
		exposure: "model-only",
		description:
			"给本部门直属下属（含直接子部门部长）或同级成员（同父级直属成员与兄弟部长）创建任务（生成 taskId 写入对方 [TASKS]）。禁派给 boss 或跨级/跨分支外部门普通成员。",
		promptSnippet: "向本部门直属下属或同级成员（同父级直属成员与兄弟部长）下派任务契约。",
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
					...(params.readOnly ? { readOnly: true } : {}),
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
