import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { nextRequestId, refused, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	target: Type.String({ description: "成员名（name 或 codename）：仅限本部门成员或其他部门的现任部长" }),
	task: Type.String({ description: "要对方完成的具体任务目标与交付物（无需重复粘贴 board，系统自动把最新 board 注入对方状态块）" }),
	files: Type.Optional(Type.Array(Type.String(), { description: "相关入口文件或目录；系统会自动附带局部符号轮廓与行号" })),
	context: Type.Optional(Type.String({ description: "已核实的局部背景、结论或接口约定，避免对方重复调研" })),
	boundaries: Type.Optional(Type.String({ description: "操作边界与禁区（允许改哪里、禁止碰什么）" })),
	verify: Type.Optional(Type.String({ description: "验收标准与验证命令" })),
	isolate: Type.Optional(Type.Boolean({ description: "设为 true 时为写任务强制分配独立 git worktree（适用于交错派活）" })),
});

export function createMemberCreateTaskTool(generation: number, emit: EmitMemberEvent) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "create_task",
		label: "Create Task",
		description:
			"正式给本部门成员或其他部门现任部长创建任务（生成 taskId 并同步进对方的 [TASKS] 状态块）。禁止给 boss 或外部门普通成员 create_task。日常交流、提醒或打回修改请用 talk；对方通过 report(kind=\"done\") 交卷且你验收通过后，调用 finish_task 结单。",
		promptSnippet: "给本部门成员或其他部门部长正式创建任务（附带入口、结论、边界和验收），验收后用 finish_task 结单。",
		promptGuidelines: [
			"正式派活一律用 create_task（只允许派给本部门成员或其他部门现任部长）；日常沟通、催办或打回修改请用 talk。",
			"无需在任务正文里重复贴共享 board，系统会自动将最新 board 注入对方状态块。",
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
				task: params.task,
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
