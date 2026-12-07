import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { REWORK_MAX_CHARS, validateReworkText } from "../../rack/rack-protocol.js";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	taskId: Type.String({ minLength: 1, description: "[必填] 要打回返工的任务编号（t-xxx）" }),
	text: Type.String({
		minLength: 1,
		maxLength: REWORK_MAX_CHARS,
		description: `[必填] 本轮增量修改要求或验收未通过的具体缺口（限 ${REWORK_MAX_CHARS} 字内，写清问题点、file:line 与回归判据；禁贴完整原始日志）`,
	}),
});

type ReworkTaskDetails =
	| { status: "reworked"; taskId: string; target: string; codename: string }
	| { status: "blocked" | "error"; ok: false };

export function createReworkTaskTool(
	getRuntime: (ctx: ExtensionContext) => StewardRuntime,
): ToolDefinition<typeof parameters, ReworkTaskDetails> {
	return {
		name: "rework_task",
		label: "Rework Task",
		exposure: "model-only",
		description:
			`显式打回指定任务返工：将待验收工单重新激活为 active、持久化最新返工要求至对方 [TASKS]、重挂原隔离 worktree 并入队执行（限 ${REWORK_MAX_CHARS} 字内）。仅用于验收打回返工；若只是询问事实或提醒一句（不想重跑工单），请用 talk；若需求契约本身变更，请用 update_task。`,
		promptSnippet: `显式打回指定 taskId 返工（重激活账本并重挂原 worktree，限 ${REWORK_MAX_CHARS} 字）。`,
		promptGuidelines: [
			"验收不通过需成员继续修改时调用 rework_task({ taskId, text })；若只是在验收前核实事实不想重跑，请用 talk。",
		],
		parameters,
		async execute(_id, params, signal, _onUpdate, ctx) {
			if (signal?.aborted) {
				return {
					content: [{ type: "text", text: "rework_task 已取消。" }],
					details: { ok: false, status: "blocked" },
					isError: true,
				};
			}
			const runtime = getRuntime(ctx);
			const blocked = runtime.blockedByDraft();
			if (blocked) {
				return {
					content: [{ type: "text", text: blocked }],
					details: { ok: false, status: "blocked" },
					isError: true,
				};
			}
			const checked = validateReworkText(params.text);
			if (!checked.ok) {
				return {
					content: [{ type: "text", text: checked.message }],
					details: { ok: false, status: "blocked" },
					isError: true,
				};
			}
			try {
				const result = await runtime.reworkTask("boss", params.taskId, checked.text, signal);
				if (!result.ok) {
					return {
						content: [{ type: "text", text: result.message }],
						details: { ok: false, status: result.status ?? "error" },
						isError: true,
					};
				}
				return {
					content: [{ type: "text", text: result.message }],
					details: {
						status: "reworked",
						taskId: result.taskId,
						target: result.target,
						codename: result.codename,
					},
				};
			} catch (error) {
				const aborted = Boolean(signal?.aborted) || (error as Error)?.name === "AbortError";
				return {
					content: [{ type: "text", text: aborted ? "rework_task 已取消。" : `rework_task 失败：${(error as Error).message}` }],
					details: { ok: false, status: aborted ? "blocked" : "error" },
					isError: true,
				};
			}
		},
		renderResult(result, { expanded }, theme, { outputPad }) {
			const { details } = result;
			if (!expanded && details?.status === "reworked") {
				return new Text(`${theme.fg("warning", "已打回返工")} · ${details.codename} · ${details.taskId}`, outputPad, 0);
			}
			const text = result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
			return new Text(result.isError ? theme.fg("error", text) : text, outputPad, 0);
		},
	};
}
