import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { StewardRuntime, TalkResult } from "../../workflow/runtime.js";

const parameters = Type.Object({
	target: Type.String({ description: "[必填] 接收人（成员名 name 或代号 codename）" }),
	goal: Type.String({
		minLength: 1,
		description: "[必填] 仅写本次要达成的目标、增量修改点或核查点（禁写背景、边界、测试命令与大段具体代码实现）",
	}),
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
		Type.Boolean({ description: "[选填] 并行写隔离（设为 true 时显式强制分配独立 git worktree）" }),
	),
});

type CreateTaskDetails = ({ status: "accepted"; codename: string } & TalkResult) | { status: "blocked" | "error"; ok: false };

export function createCreateTaskTool(
	getRuntime: (ctx: ExtensionContext) => StewardRuntime,
): ToolDefinition<typeof parameters, CreateTaskDetails> {
	return {
		name: "create_task",
		label: "Create Task",
		description:
			"正式给团队任意成员创建并下发任务（生成 taskId 并挂入目标的 [TASKS] 状态块）。goal 只写本次核心目标或核查点；files/context/boundaries/verify 均按需选填、简单任务留空，禁止跨字段重复粘贴。成员完成后通过 report 提交验收，确认无误后再调用 finish_task 结单。",
		promptSnippet: "给任意成员正式创建精炼任务（goal 必填，其余字段按需选填），验收后用 finish_task 结单。",
		promptGuidelines: [
			"正式派活一律用 create_task（日常沟通、追问、提醒或打回修改请用 talk）。",
			"goal 保持精炼（建议 1～5 句），只写本次要达成的目标或核查点，不替执行者写具体代码片段，也不混入背景、边界或测试命令。",
			"files / context / boundaries / verify 按需选填，接收人已知或简单任务直接留空，严禁与 goal 或 [BOARD] 重复。",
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
				const result = await runtime.createTask(params.target, params.goal, undefined, undefined, {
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
