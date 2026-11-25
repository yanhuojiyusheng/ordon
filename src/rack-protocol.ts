/**
 * rack 的线路协议（前台侧）。
 *
 * 与 `src/rack.ts` 中的实现一一对应。rack.ts 被 node 直接执行（不经过 tsc，
 * 也不做 `.js` → `.ts` 重写），所以它刻意不 import 任何本地模块，这里就是那份
 * 协议的唯一可读文档。
 */

/** 前台发给 rack 的命令。 */
export type RackCommand =
	| { id: string; type: "hello" }
	| { id: string; type: "spawn"; name: string; cwd: string; sessionFile?: string; tools?: string[] }
	| { id: string; type: "prompt"; name: string; text: string; streaming?: "steer" | "followUp" }
	| { id: string; type: "abort"; name: string }
	| { id: string; type: "status"; name: string }
	| { id: string; type: "dispose"; name: string }
	| { id: string; type: "shutdown" };

/** rack 回给前台的应答。 */
export interface RackReply {
	id?: string;
	type: "reply";
	ok: boolean;
	data?: Record<string, unknown>;
	error?: string;
}

/** rack 主动推的事件，已裁成前台需要的形状。 */
export type RackEvent =
	| { kind: "text_delta"; text: string }
	| { kind: "tool_start"; tool: string; args?: unknown }
	| { kind: "tool_end"; tool: string; isError: boolean }
	| { kind: "agent_end" }
	| { kind: "settled" };

/** rack 推送的帧。 */
export type RackFrame =
	| RackReply
	| { type: "event"; name: string; event: RackEvent }
	| { type: "fatal"; error: string };

/** 员工允许使用的工具；hire/fire/talk 不在其中，所以员工无法自己扩张团队。 */
export const WORKER_TOOLS = ["read", "write", "edit", "grep", "find", "bash", "ls"] as const;

/** 全屏面板里一个成员的一行摘要。 */
export interface MemberLine {
	name: string;
	role: string;
	department: string;
	state: string;
	currentTool?: string;
	lastText?: string;
}
