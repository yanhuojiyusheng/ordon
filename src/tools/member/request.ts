import { randomUUID } from "node:crypto";
import type { RackEvent } from "../../rack/rack-protocol.ts";

export type EmitMemberEvent = (event: RackEvent) => boolean;

/** 每次管理请求的编号。 */
export function nextRequestId(kind: string): string {
	return `${kind}-${randomUUID()}`;
}

/** 统一形状：被拒时的工具返回值。 */
export function refused(message: string) {
	return {
		content: [{ type: "text" as const, text: message }],
		isError: true,
	};
}
