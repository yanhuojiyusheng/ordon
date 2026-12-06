import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveWaitMode, resolveWaitSeconds, type WaitMode, type WaitRequest } from "../workflow/wait-barrier.ts";

export type { WaitMode, WaitRequest };

export interface WaitStartOutcome {
	/** 为 true 时表示没有在途任务或待等事项，直接返回而不结束本轮。 */
	skipped?: boolean;
	/** skipped 时返回给模型的具体拒绝/跳过原因。 */
	reason?: string;
	/** 正在汇聚等待的任务编号。 */
	tracking?: string[];
}

function makeWaitParameters(role: "boss" | "member") {
	return Type.Object({
		tasks: Type.Optional(
			Type.Array(Type.String(), {
				description:
					role === "boss"
						? '可选：限定关注的在途任务 taskId 列表——仅在显式传 mode="all" 时等待这些任务全齐再唤醒；默认 mode="any" 时仅校验所列任务仍在途'
						: '可选（仅 manager 生效）：限定关注的下属任务 taskId 列表——仅在显式传 mode="all" 时等这些任务全齐再唤醒；默认 mode="any" 时仅校验它们仍在途；非 manager 角色传入会被忽略',
			}),
		),
		mode: Type.Optional(
			Type.Enum(["any", "all"], {
				description:
					"等待策略：any（默认，推荐：任意成员完工、上报阶段进展或告警立刻唤醒）；all（仅用于极短且必须全齐的批次，缓冲常规完工回执直到全部结束或 1 小时兜底到期）",
			}),
		),
	});
}

type WaitParameters = ReturnType<typeof makeWaitParameters>;

export function createWaitTool(
	role: "boss" | "member",
	startWait: (request: WaitRequest, ctx?: ExtensionContext) => WaitStartOutcome | undefined | void,
): ToolDefinition<WaitParameters> {
	const parameters = makeWaitParameters(role);
	return {
		name: "wait",
		label: "Wait",
		exposure: "model-only",
		description: role === "boss"
			? "单独调用。立即结束本轮并挂起等待，默认 mode=\"any\"：任意成员完工、上报阶段进展、告警或收到用户消息立即唤醒处理；仅对必须全齐才能继续的短批次才显式传 mode=\"all\"。无需传时间参数，内置 1 小时兜底唤醒并附带在途成员实时进度。"
			: "单独调用。结束本轮并保留当前任务，默认 mode=\"any\"：任意下属完工、上报阶段进展或收到回复立刻唤醒；仅对极短且必须全齐的批次才显式传 mode=\"all\"。无需传时间参数，内置 1 小时兜底唤醒。退出 Pi 会取消等待。",
		promptSnippet: "暂停当前轮，默认任意任务返回或收到消息即立刻唤醒（内置 1 小时兜底唤醒）。",
		promptGuidelines: [
			"单独调用 wait。若还有其他工具要调用，先做完再调用 wait。",
			"只有确实有发出的在途任务、运行中的成员或待回复的协作消息时才调用 wait；无在途事项、或刚用 report(done) 交卷后不要调用 wait，直接结束本轮即可。",
			"并行派出多个任务后，默认直接调用 wait()（即 mode: \"any\"）：谁先完工或有阶段进展就先处理、验收、合入并同步用户，避免快任务被慢任务拖死。",
			"仅当一批很短的任务必须全部到齐才能继续下一步时，才显式传 mode: \"all\"；长耗时任务不要用 mode: \"all\"。",
		],
		parameters,
		async execute(_id, params, signal, _onUpdate, ctx) {
			signal?.throwIfAborted();
			const tasks = params.tasks?.map((id) => id.trim()).filter(Boolean);
			const mode = resolveWaitMode({ tasks, mode: params.mode });
			const seconds = resolveWaitSeconds();
			const request: WaitRequest = {
				seconds,
				...(tasks?.length ? { tasks } : {}),
				mode,
			};
			const outcome = startWait(request, ctx);
			if (outcome?.skipped) {
				return {
					content: [{ type: "text", text: outcome.reason || "指定的任务均已结束或当前没有在途任务，无需等待。" }],
					details: { mode, skipped: true },
				};
			}
			if (outcome?.tracking?.length) {
				return {
					content: [
						{
							type: "text",
							text: `已开启汇聚等待（${outcome.tracking.length} 项任务：${outcome.tracking.join("、")}）；常规完工将合并交付，失败或阻塞会立即唤醒（内置 1 小时兜底唤醒）。`,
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
							? "已开启汇聚等待；目标任务全部完工、出现紧急告警或 1 小时兜底到期时继续。"
							: "等待消息中；任一任务返回、上报进展或收到消息会立即唤醒（内置 1 小时兜底唤醒）。",
					},
				],
				details: { mode, ...(tasks?.length ? { tasks } : {}) },
				terminate: true,
			};
		},
	};
}
