/**
 * rack 的线路协议（前台侧）。
 *
 * 与 `src/rack/rack.ts` 中的实现一一对应。rack.ts 被 node 直接执行（不经过 tsc，
 * 也不做 `.js` → `.ts` 重写），所以它刻意不 import 任何本地模块，这里就是那份
 * 协议的唯一可读文档。角色的工具集刻意在两边各写一份：rack 侧不需要 import，
 * 前台侧只能从这里读——改的时候两边一起改。
 */

import type { MemberCost, MemberUsage, Role } from "../team/types.js";

/** 前台发给 rack 的命令。 */
export type RackCommand =
	| { id: string; type: "hello" }
	| {
			id: string;
			type: "spawn";
			name: string;
			cwd: string;
			sessionFile?: string;
			role?: Role;
			tools?: string[];
			systemPrompt?: string;
			codename?: string;
			/** 直属上级：report 默认投给谁。 */
			up?: string;
			/** 所属部门（空串 = 直属 boss）：report 带上它，部长离任后前台按它落交接档。 */
			department?: string;
	  }
	/**
	 * 换掉某个成员会话的工作目录（并行写任务的临时 worktree）。
	 *
	 * 不能靠再发一次 `spawn`：`spawn` 对已 spawn 的成员是幂等的（`spawned` 集合短路），
	 * 所以以前把成员指到 worktree 的调用其实从没生效过 —— 会话仍在主目录里写文件。
	 * rack 收到这条就重建会话（同一 session 文件、同一角色，只是 cwd 换了）。
	 */
	| { id: string; type: "cwd"; name: string; cwd: string; sessionFile?: string; role?: Role; systemPrompt?: string; codename?: string; up?: string; department?: string; generation?: number }
	| { id: string; type: "prompt"; name: string; text: string; streaming?: "steer" | "followUp" }
	/** 追加一条通知（报告 M5）：只写会话历史，不触发模型调用。 */
	| { id: string; type: "say"; name: string; text: string }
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
	| { kind: "settled" }
	| { kind: "usage"; usage: MemberUsage; cost?: MemberCost }
	/** 员工调 report 工具：上报一段文字（escalate 表示越级直达 boss）。 */
	/** `department` 是发件人所属部门：部长离任后前台按它把汇报落进该部门的交接档，不丢。 */
	| { kind: "report"; from: string; to: string; text: string; escalate: boolean; department?: string }
	/** manager 的派活：把一条任务转给前台执行（target 为空表示 hire/fire 请求）。 */
	| {
			kind: "delegate";
			/** 前台按它把结论回给发起人（报告 M5/M11：一次请求一个 id）。 */
			requestId: string;
			from: string;
			target: string;
			task: string;
			hire?: Array<{ name: string; codename?: string; role?: string; persona?: string }>;
			fire?: string[];
	  }
	/** manager 给成员留的交接笔记。 */
	| { kind: "note"; requestId: string; from: string; target: string; text: string }
	/** manager 索取某个请求的结论（M11：结论不能靠猜）。 */
	| { kind: "take"; requestId: string; from: string };

/** rack 推送的帧。 */
export type RackFrame =
	| RackReply
	| { type: "event"; name: string; event: RackEvent }
	| { type: "fatal"; error: string };

/**
 * 角色 → 工具集。
 *
 * 角色不是靠 prompt 立规矩，而是从 SDK 层就不给工具：
 * - `manager` 额外拿到 hire/fire/talk/note/report，所以它真能拆活派人（但只能派给本部门）；
 * - `reviewer` 只读 + 跑测试，`write`/`edit` 根本不在允许列表里；
 * - `planner` 纯只读，只擅长出计划。
 *
 * 这些工具由 rack 在子进程里自己注册（见 src/rack/rack.ts），前台不参与。
 */
export const ROLE_TOOLS: Record<Exclude<Role, "boss">, readonly string[]> = {
	manager: ["read", "grep", "find", "ls", "bash", "hire", "fire", "talk", "note", "report"],
	worker: ["read", "write", "edit", "grep", "find", "bash", "ls", "report"],
	reviewer: ["read", "grep", "find", "ls", "bash", "report"],
	planner: ["read", "grep", "find", "ls", "report"],
};

/** 兼容旧名字：worker 的工具集就是默认工具集。 */
export const WORKER_TOOLS = ROLE_TOOLS.worker;

/** 取某个角色的工具集；未知角色一律按 worker 处理（角色是花名册里的自由字段）。 */
export function toolsForRole(role: string | undefined): string[] {
	if (role === "manager" || role === "reviewer" || role === "planner" || role === "worker") {
		return [...ROLE_TOOLS[role]];
	}
	return [...ROLE_TOOLS.worker];
}

/** 角色的人话说明，报错与面板用。 */
export function roleLabel(role: string): string {
	switch (role) {
		case "manager":
			return "主管";
		case "reviewer":
			return "审查";
		case "planner":
			return "规划";
		case "boss":
			return "boss";
		default:
			return "成员";
	}
}

/** 全屏面板里一个成员的一行摘要。 */
export interface MemberLine {
	name: string;
	codename: string;
	role: string;
	department: string;
	state: string;
	currentTool?: string;
	lastText?: string;
}
