import { randomUUID } from "node:crypto";
import type { RackEvent } from "../../rack/rack-protocol.ts";

export type EmitMemberEvent = (event: RackEvent) => boolean;

/** 每次管理请求的编号。 */
export function nextRequestId(kind: string): string {
	return `${kind}-${randomUUID()}`;
}

export type MemberRequestDetails =
	| ({ status: "submitted"; requestId: string } & ({ target: string } | { count: number } | { names: string[] }))
	| { status: "error"; ok: false };

/** 统一形状：请求未能送达前台。 */
export function refused(message: string) {
	return {
		content: [{ type: "text" as const, text: message }],
		details: { status: "error" as const, ok: false as const },
		isError: true,
	};
}
