import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { StewardRuntime, TalkResult } from "../../workflow/runtime.js";

const parameters = Type.Object({
	target: Type.String({ description: "目标成员名（name 或 codename）" }),
	text: Type.String({ minLength: 1, description: "要对方完成的具体任务目标与交付物（无需重复写 board 背景，系统会自动把最新 board 注入成员的状态块）" }),
	files: Type.Optional(Type.Array(Type.String(), { description: "相关入口文件或目录；系统会自动附带局部符号轮廓与行号" })),
	context: Type.Optional(Type.String({ description: "已核实的局部调研结论、接口约定或踩坑背景（共享大背景请写到 board 工具）" })),
	boundaries: Type.Optional(Type.String({ description: "操作边界与禁区（允许改哪里、不准碰什么）" })),
	verify: Type.Optional(Type.String({ description: "验收标准与验证命令" })),
	isolate: Type.Optional(Type.Boolean({ description: "设为 true 时显式强制分配独立 git worktree（适用于跨轮/跨部门交错派写任务）" })),
});

type CreateTaskDetails = ({ status: "accepted"; codename: string } & TalkResult) | { status: "blocked" | "error"; ok: false };

export function createCreateTaskTool(
	getRuntime: (ctx: ExtensionContext) => StewardRuntime,
): ToolDefinition<typeof parameters, CreateTaskDetails> {
	return {
		name: "create_task",
		label: "Create Task",
		description:
			"正式给团队任意成员创建并下发任务（生成 taskId 并挂入目标的 [TASKS] 状态块）。立刻返回 taskId，不阻塞；共享背景由 board 维护，无需在任务正文里重复粘贴 board。成员完成后会通过 report 提交验收，你验收无误后再调用 finish_task 结单。",
		promptSnippet: "给任意成员正式创建任务（附带入口、局部结论、边界和验收），验收后用 finish_task 结单。",
		promptGuidelines: [
			"正式派活一律用 create_task（日常沟通、追问、提醒或打回修改请用 talk）。",
			"共享项目背景直接用 board 更新，create_task 只写本次任务目标、files、局部 context、boundaries 和 verify。",
			"成员通过 report(kind=\"done\") 提交验收后，先核实结果；不满意用 talk 打回，满意后调 finish_task(taskId) 正式结单。",
		],
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			const blocked = runtime.blockedByDraft();
			if (blocked) {
				return { content: [{ type: "text", text: blocked }], details: { ok: false, status: "blocked" }, isError: true };
			}
			try {
				const result = await runtime.createTask(params.target, params.text, undefined, undefined, {
					files: params.files,
					context: params.context,
					boundaries: params.boundaries,
					verify: params.verify,
					isolate: params.isolate,
				});
				const codename = runtime.codenameOf(result.target);
				const warnBlock = result.warnings?.length
					? `\n[注意 · 文件边界重叠]\n${result.warnings.map((w) => `- ${w}`).join("\n")}`
					: "";
				return {
					content: [
						{
							type: "text",
							text: `已为 ${codename} 创建任务，taskId=${result.taskId}（已同步到其状态块 [TASKS]，报告将落盘至 ${result.reportPath}）。对方提交验收后请核对并调 finish_task 结单。${warnBlock}`,
						},
					],
					details: { ...result, status: "accepted", codename },
				};
			} catch (error) {
				return {
					content: [{ type: "text", text: `create_task 失败：${(error as Error).message}` }],
					details: { ok: false, status: "error" },
					isError: true,
				};
			}
		},
		renderResult(result, { expanded }, theme, { outputPad }) {
			const { details } = result;
			if (!expanded && details?.status === "accepted") {
				return new Text(`${theme.fg("success", "已建任务")} · ${details.codename} · ${details.taskId}`, outputPad, 0);
			}
			const text = result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
			return new Text(result.isError ? theme.fg("error", text) : text, outputPad, 0);
		},
	};
}
