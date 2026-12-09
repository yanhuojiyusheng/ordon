import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	taskId: Type.String({ minLength: 1, description: "[必填] 要修改的未结单 taskId（boss 自己的根任务，或派给成员的子任务）" }),
	title: Type.Optional(
		Type.String({
			description: "[选填] 更新后的 ≤20 字简短任务标题（传空串清空，不传保留原值）",
		}),
	),
	goal: Type.Optional(
		Type.String({
			minLength: 1,
			description: "[选填] 更新后的核心目标或修改点（不传则保留原 goal）",
		}),
	),
	files: Type.Optional(
		Type.Array(Type.String(), {
			description: "[选填] 更新后的入口文件、file:line 或 worktree 路径（传 [] 清空，不传保留原值）",
		}),
	),
	context: Type.Optional(
		Type.String({
			description: "[选填] 更新后的前置事实（传空串清空，不传保留原值）",
		}),
	),
	boundaries: Type.Optional(
		Type.Array(Type.String(), {
			description: "[选填] 更新后的边界条件词条（传 [] 清空，不传保留原值）",
		}),
	),
	verify: Type.Optional(
		Type.String({
			description: "[选填] 更新后的验收命令或判据（传空串清空，不传保留原值）",
		}),
	),
});

type UpdateTaskDetails =
	| { status: "updated"; taskId: string; target: string; codename: string; warnings?: string[] }
	| { status: "blocked" | "error"; ok: false };

export function createUpdateTaskTool(
	getRuntime: (ctx: ExtensionContext) => StewardRuntime,
): ToolDefinition<typeof parameters, UpdateTaskDetails> {
	return {
		name: "update_task",
		label: "Update Task",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			"根据用户新需求或推进情况局部修改未结单的任务契约（支持修改 boss 自己的根任务，或调整派给下属的 active / queued / pending_review 工单）。契约先写入任务账本；最新 [TASKS] 状态块同步仅为尽力而为，未确认送达时下一轮/重连或 get_task 仍可读到。pending_review 返工只短时观察，未确认时回执以账本为准，勿重复触发返工。只传需要变更的字段，未传字段保持不变。",
		promptSnippet: "局部修订自身根任务或直属未结单任务的契约字段。",
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			const result = await runtime.updateTask("boss", params.taskId, {
				...(params.title !== undefined ? { title: params.title } : {}),
				...(params.goal !== undefined ? { goal: params.goal } : {}),
				...(params.files !== undefined ? { files: params.files } : {}),
				...(params.context !== undefined ? { context: params.context } : {}),
				...(params.boundaries !== undefined ? { boundaries: params.boundaries } : {}),
				...(params.verify !== undefined ? { verify: params.verify } : {}),
			});
			if (!result.ok) {
				return {
					content: [{ type: "text", text: result.message }],
					details: { ok: false, status: result.status ?? "error" },
					isError: true,
				};
			}
			const warnBlock = result.warnings?.length
				? `\n[注意 · 文件边界重叠]\n${result.warnings.map((w) => `- ${w}`).join("\n")}`
				: "";
			return {
				content: [{ type: "text", text: `${result.message}${warnBlock}` }],
				details: {
					status: "updated",
					taskId: result.taskId,
					target: result.target,
					codename: result.codename,
					...(result.state ? { state: result.state } : {}),
					...(result.stateReloadFailed ? { stateReloadFailed: true } : {}),
					...(result.warnings ? { warnings: result.warnings } : {}),
				},
			};
		},
		renderResult(result, { expanded }, theme, { outputPad }) {
			const { details } = result;
			if (!expanded && details?.status === "updated") {
				return new Text(`${theme.fg("accent", "已改任务")} · ${details.codename} · ${details.taskId}`, outputPad, 0);
			}
			const text = result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
			return new Text(result.isError ? theme.fg("error", text) : text, outputPad, 0);
		},
	};
}
