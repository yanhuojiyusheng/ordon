import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { nextRequestId, refused, type EmitMemberEvent, type MemberRequestDetails } from "./request.ts";

const parameters = Type.Object({
	target: Type.String({ description: "成员名（name）" }),
	task: Type.String({ description: "要它做什么，写清楚交付物与目标" }),
	files: Type.Optional(Type.Array(Type.String(), { description: "相关入口文件或目录；系统会自动附带局部符号轮廓与行号" })),
	context: Type.Optional(Type.String({ description: "已核实的背景、结论或接口约定，避免下属重复调研" })),
	boundaries: Type.Optional(Type.String({ description: "操作边界与禁区（允许改哪里、禁止碰什么）" })),
	verify: Type.Optional(Type.String({ description: "验收标准与验证命令" })),
	isolate: Type.Optional(Type.Boolean({ description: "设为 true 时为写任务强制分配独立 git worktree（适用于交错派活，不必等主目录写者收工）" })),
});

export function createTalkTool(generation: number, emit: EmitMemberEvent) {
	return defineTool<typeof parameters, MemberRequestDetails>({
		name: "talk",
		label: "Talk",
		description: "派活给本部门成员，或与其他在岗部长协作。使用成员名，建议附带 files/context/boundaries/verify。",
		promptSnippet: "向本部门成员派活（带入口、已知结论、边界和验收），或与其他在岗部长协作。",
		promptGuidelines: [
			"派活尽量填全 files、context、boundaries 和 verify，让成员直接切入工作且无需中途反问。",
			"请求编号表示已提交，前台另行发回受理结果，完工后再发回任务回执。",
		],
		parameters,
		async execute(_id, params) {
			const requestId = nextRequestId("talk");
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
				return refused("前台没接住这条派活（连接已断），等它回来再试。");
			}
			return {
				// 前台还要查授权、查目标和排队，处理后会把结论发回部长会话。
				content: [{ type: "text" as const, text: `已提交给前台（请求 ${requestId}）：派给 ${params.target}。处理结果会发回你的会话。` }],
				details: { status: "submitted", requestId, target: params.target },
			};
		},
	});
}
