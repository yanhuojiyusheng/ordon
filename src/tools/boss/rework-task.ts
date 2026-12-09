import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { REWORK_MAX_CHARS, validateReworkText } from "../../rack/rack-protocol.js";
import type { TaskLifecycleState } from "../../workflow/inject.js";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	taskId: Type.String({ minLength: 1, description: "[必填] 要打回返工的任务编号（t-xxx）" }),
	text: Type.String({
		minLength: 1,
		description: `[必填] 本轮增量修改要求或验收未通过的具体缺口（限 ${REWORK_MAX_CHARS} 字内，写清问题点、file:line 与回归判据；禁贴完整原始日志）`,
	}),
});

type ReworkTaskDetails =
	| { status: "reworked"; taskId: string; target: string; codename: string; state?: TaskLifecycleState }
	| { status: "blocked" | "error"; ok: false };

export function createReworkTaskTool(
	getRuntime: (ctx: ExtensionContext) => StewardRuntime,
): ToolDefinition<typeof parameters, ReworkTaskDetails> {
	return {
		name: "rework_task",
		label: "Rework Task",
		exposure: "model-only",
		executionMode: "sequential",
		description:
			`显式打回指定任务返工：将待验收工单重新激活、持久化最新返工要求至对方 [TASKS]、重挂原隔离 worktree 并入队执行（限 ${REWORK_MAX_CHARS} 字内）。成员空闲时立即重激活为 active；同一成员已有回合在跑时先落 queued 排队，轮到并切回原 worktree 后才执行。仅用于验收打回返工；若只是询问事实或提醒一句（不想重跑工单），请用 talk；若需求契约本身变更，请用 update_task。`,
		promptSnippet: `打回指定 taskId 返工并重挂原 worktree（限 ${REWORK_MAX_CHARS} 字，持久化进对方 [TASKS]）。`,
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
						...(result.state ? { state: result.state } : {}),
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
				const label = details.state === "queued" ? "已排队返工" : "已打回返工";
				return new Text(`${theme.fg("warning", label)} · ${details.codename} · ${details.taskId}`, outputPad, 0);
			}
			const text = result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
			return new Text(result.isError ? theme.fg("error", text) : text, outputPad, 0);
		},
	};
}
