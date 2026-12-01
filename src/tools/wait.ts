import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveWaitMode, type WaitMode, type WaitRequest } from "../workflow/wait-barrier.ts";

export type { WaitMode, WaitRequest };

export interface WaitStartOutcome {
	/** 为 true 时表示等待的目标任务均已结束或无在途任务，直接返回而不结束本轮。 */
	skipped?: boolean;
	/** 正在汇聚等待的任务编号。 */
	tracking?: string[];
}

const parameters = Type.Object({
	seconds: Type.Number({ exclusiveMinimum: 0, maximum: 2_147_483 }),
	tasks: Type.Optional(
		Type.Array(Type.String(), {
			description: "可选：仅在显式传 mode=\"all\" 时限定要一起汇聚的任务 taskId 列表",
		}),
	),
	mode: Type.Optional(
		Type.Enum(["any", "all"], {
			description:
				"等待策略：any（默认，强烈推荐：任意成员完工、上报阶段进展或告警时立刻唤醒，流水线推进不被慢任务拖死）；all（仅用于极短且必须全齐才能继续的批次，缓冲常规完工回执直到全部结束或到期）",
		}),
	),
});

export function createWaitTool(
	role: "boss" | "member",
	startWait: (request: WaitRequest, ctx?: ExtensionContext) => WaitStartOutcome | undefined | void,
): ToolDefinition<typeof parameters> {
	return {
		name: "wait",
		label: "Wait",
		exposure: "model-only",
		description: role === "boss"
			? "单独调用。立即结束本轮，默认 mode=\"any\"：只要任意成员完工、上报阶段进展或收到用户消息就立刻唤醒处理（先到先验收、合入并推进下游）。仅对必须全齐才能继续的短批次才显式传 mode=\"all\"。到期会附带在途成员实时进度。"
			: "单独调用。结束本轮并保留当前任务，默认 mode=\"any\"：任意下属完工或上报阶段进展立刻唤醒你验收并向 boss 同步。仅对极短且必须全齐的批次才显式传 mode=\"all\"。退出 Pi 会取消等待。",
		promptSnippet: "暂停当前轮，默认任意成员完工或上报阶段进展即立刻唤醒（流水线推进）。",
		promptGuidelines: [
			"单独调用 wait。若还有其他工具要调用，先做完再调用 wait。",
			"并行派出多个任务后，默认直接调用 wait({ seconds: 120 })（即 mode: \"any\"）：谁先完工或有阶段进展就先处理、验收、合入并同步用户，避免快任务被慢任务拖死。",
			"仅当一批很短的任务必须全部到齐才能继续下一步时，才显式传 mode: \"all\"；长耗时任务不要用 mode: \"all\"。",
		],
		parameters,
		async execute(_id, params, signal, _onUpdate, ctx) {
			signal?.throwIfAborted();
			const tasks = params.tasks?.map((id) => id.trim()).filter(Boolean);
			const mode = resolveWaitMode({ tasks, mode: params.mode });
			const request: WaitRequest = {
				seconds: params.seconds,
				...(tasks?.length ? { tasks } : {}),
				mode,
			};
			const outcome = startWait(request, ctx);
			if (outcome?.skipped) {
				return {
					content: [{ type: "text", text: "指定的任务均已结束或当前没有在途任务，无需等待。" }],
					details: { mode, skipped: true },
				};
			}
			if (outcome?.tracking?.length) {
				return {
					content: [
						{
							type: "text",
							text: `已开启汇聚等待（${outcome.tracking.length} 项任务：${outcome.tracking.join("、")}），最久 ${params.seconds} 秒；常规完工将合并交付，失败或阻塞会立即唤醒。`,
						},
					],
					details: { mode: "all", tracking: outcome.tracking },
					terminate: true,
				};
			}
			return {
				content: [
					{
						type: "text",
						text: mode === "all"
							? `已开启汇聚等待，最久 ${params.seconds} 秒；目标任务全部完工、到期或出现紧急告警时继续。`
							: `等待消息，最久 ${params.seconds} 秒。`,
					},
				],
				details: { mode, ...(tasks?.length ? { tasks } : {}) },
				terminate: true,
			};
		},
	};
}
