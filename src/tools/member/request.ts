import { randomUUID } from "node:crypto";
import type { MemberRpcPayload, MemberRpcReply, RackEvent } from "../../rack/rack-protocol.ts";

export type EmitMemberEvent = (event: RackEvent) => boolean;
export type CallHostRpc = (request: MemberRpcPayload) => Promise<MemberRpcReply>;

/** 每次管理请求的编号。 */
export function nextRequestId(kind: string): string {
	return `${kind}-${randomUUID()}`;
}

export type MemberRequestDetails =
	| ({ status: "completed" | "pending" | "submitted"; requestId: string; ok?: boolean } & Record<string, unknown>)
	| ({ status: "unknown"; ok: false; requestId: string } & Record<string, unknown>)
	| { status: "error"; ok: false; requestId?: string };

/** 统一形状：请求未能送达或前台返回明确失败。 */
export function refused(message: string, requestId?: string) {
	return {
		content: [{ type: "text" as const, text: message }],
		details: { status: "error" as const, ok: false as const, ...(requestId ? { requestId } : {}) },
		isError: true,
	};
}

/**
 * 成员管理/协作工具统一派发入口：
 * - 真实 rack 运行（注入了 `callHost`）：等待前台同步 RPC 执行完毕，在当轮 `tool_result` 直接返回真实结果；
 * - 未传 `callHost` 的旧版单测桩：回退至单向 `emit(event)` 兼容路径。
 */
export async function dispatchMemberRequest(
	request: MemberRpcPayload,
	emit: EmitMemberEvent,
	callHost: CallHostRpc | undefined,
	fallback: {
		disconnectedText: string;
		submittedText: string;
		submittedDetails: Record<string, unknown>;
	},
) {
	if (callHost) {
		const reply = await callHost(request);
		if (!reply.ok) {
			// 等待超时只丢了 rack 本地等待项，宿主可能仍在执行或已落盘：必须把「结果未知」单独回给上层，
			// 保留请求编号并提示先核对状态，避免它被当成明确拒绝后按新请求重试而重复执行。
			if (reply.details?.status === "unknown") {
				return {
					content: [{ type: "text" as const, text: reply.text }],
					details: {
						...reply.details,
						status: "unknown" as const,
						ok: false as const,
						requestId: request.requestId,
					} as MemberRequestDetails,
					isError: true,
				};
			}
			if (reply.details?.status === "pending") {
				return {
					content: [{ type: "text" as const, text: reply.text }],
					details: {
						status: "pending" as const,
						ok: true,
						requestId: request.requestId,
						...fallback.submittedDetails,
						...reply.details,
					} as MemberRequestDetails,
				};
			}
			return refused(reply.text, request.requestId);
		}
		return {
			content: [{ type: "text" as const, text: reply.text }],
			details: {
				status: "completed" as const,
				ok: true,
				requestId: request.requestId,
				...fallback.submittedDetails,
				...(reply.details ?? {}),
			} as MemberRequestDetails,
		};
	}
	if (!emit(request)) {
		return refused(fallback.disconnectedText);
	}
	return {
		content: [{ type: "text" as const, text: fallback.submittedText }],
		details: {
			status: "submitted" as const,
			requestId: request.requestId,
			...fallback.submittedDetails,
		} as MemberRequestDetails,
	};
}
