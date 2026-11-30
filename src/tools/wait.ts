import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const parameters = Type.Object({ seconds: Type.Number({ exclusiveMinimum: 0, maximum: 2_147_483 }) });

export function createWaitTool(
	role: "boss" | "member",
	startWait: (seconds: number) => void,
): ToolDefinition<typeof parameters> {
	return {
		name: "wait",
		label: "Wait",
		description: role === "boss"
			? "单独调用。立即结束本轮，收到新消息或到达等待时限时继续。退出 Pi 会取消等待。"
			: "单独调用。结束本轮并保留当前任务，收到新消息或到期时继续。退出 Pi 会取消等待。",
		parameters,
		async execute(_id, { seconds }, signal) {
			signal?.throwIfAborted();
			startWait(seconds);
			return {
				content: [{ type: "text", text: `等待消息，最久 ${seconds} 秒。` }],
				details: {},
				terminate: true,
			};
		},
	};
}
