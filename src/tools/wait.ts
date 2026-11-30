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
			description: "可选：需要等待的任务编号 taskId 列表；传了该项且未指定 mode 时默认按 mode=\"all\" 汇聚等待",
		}),
	),
	mode: Type.Optional(
		Type.Enum(["any", "all"], {
			description:
				"等待策略：any（默认，任意消息立即唤醒）；all（缓冲常规完工回执，待目标任务全部完工或到期后合并成一条批量回执唤醒；失败、卡死与阻塞仍立刻唤醒）",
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
			? "单独调用。立即结束本轮，收到新消息或到达等待时限时继续。并行派出多条任务时建议传 mode=\"all\"（可附 tasks），等全部完工后合并回执唤醒，失败或阻塞仍会立刻唤醒。退出 Pi 会取消等待。"
			: "单独调用。结束本轮并保留当前任务，收到新消息或到期时继续。主管并行派活后可传 mode=\"all\"（可附 tasks）汇聚常规回执，失败或阻塞仍立刻唤醒。退出 Pi 会取消等待。",
		promptSnippet: "暂停当前轮，支持按 mode=\"all\" 汇聚多个并行任务回执后再继续。",
		promptGuidelines: [
			"单独调用 wait。若还有其他工具要调用，先做完再调用 wait。",
			"并行派出多个任务后，优先调用 wait({ seconds: 120, tasks: [...], mode: \"all\" })（或仅传 mode: \"all\" 等待当前全部在途任务），避免每完工一个任务就醒来一次。",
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
