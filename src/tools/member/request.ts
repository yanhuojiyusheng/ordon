import { randomUUID } from "node:crypto";
import type { MemberRpcPayload, MemberRpcReply, RackEvent } from "../../rack/rack-protocol.ts";

export type EmitMemberEvent = (event: RackEvent) => boolean;
export type CallHostRpc = (request: MemberRpcPayload) => Promise<MemberRpcReply>;

/** Id of each management request. */
export function nextRequestId(kind: string): string {
	return `${kind}-${randomUUID()}`;
}

export type MemberRequestDetails =
	| ({ status: "completed" | "pending" | "submitted"; requestId: string; ok?: boolean } & Record<string, unknown>)
	| ({ status: "unknown"; ok: false; requestId: string } & Record<string, unknown>)
	| { status: "error"; ok: false; requestId?: string };

/** Uniform shape: the request could not be delivered, or the front desk returned an explicit failure. */
export function refused(message: string, requestId?: string) {
	return {
		content: [{ type: "text" as const, text: message }],
		details: { status: "error" as const, ok: false as const, ...(requestId ? { requestId } : {}) },
		isError: true,
	};
}

/**
 * Uniform dispatch entry for member management/collaboration tools:
 * - real rack run (with `callHost` injected): await the front desk's synchronous RPC, and return the real result inside the current turn's `tool_result`;
 * - legacy unit-test stub without `callHost`: fall back to the one-way `emit(event)` compatibility path.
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
			// A wait timeout only drops the rack-local wait entry; the host may still be executing or may have persisted: report "result unknown" separately upward,
			// keep the request id and ask to verify state first, so it is not taken as an explicit refusal and retried as a new request (which would duplicate execution).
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
