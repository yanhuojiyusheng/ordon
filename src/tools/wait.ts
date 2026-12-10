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
						? 'Optional: taskId list of in-flight tasks to watch — only waits for all of them with an explicit mode="all"; with the default mode="any" it only verifies the listed tasks are still in flight'
						: 'Optional (only applies to managers): taskId list of subordinate tasks to watch — only waits for all of them with an explicit mode="all"; with the default mode="any" it only verifies they are still in flight; non-manager roles that pass it are ignored',
			}),
		),
		mode: Type.Optional(
			Type.Enum(["any", "all"], {
				description:
					"Wait strategy: any (default and recommended: wake immediately when any member finishes, reports a milestone or raises an alert); all (only for very short batches that must be fully complete, buffering regular completion receipts until everything ends or the 1-hour fallback expires)",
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
		executionMode: "sequential",
		description: role === "boss"
			? "Call it alone. Suspends the current turn, default mode=\"any\" (wakes immediately on any task return, alert or user message); pass mode=\"all\" explicitly only for very short batches that must be fully complete. A 1-hour fallback wake-up is built in."
			: "Call it alone. Suspends the current turn and keeps the current task, default mode=\"any\" (wakes as soon as any in-flight task returns or a reply arrives); pass mode=\"all\" explicitly only for very short batches that must be fully complete. A 1-hour fallback wake-up is built in.",
		promptSnippet: "Suspend the current turn until in-flight tasks return or a message wakes you (default mode=\"any\", 1-hour fallback built in).",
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
