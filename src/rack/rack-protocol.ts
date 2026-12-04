/**
 * 前台与 rack 共用的 JSONL 协议和角色工具列表。
 */

import { basename, dirname, join } from "node:path";
import type { MemberCost, MemberUsage, Role, ThinkingLevel } from "../team/types.js";
import type { PlanStep } from "../workflow/task-plan.js";
import type { TurnTracePayload } from "./trace-extract.js";

/**
 * 由 spawn 帧推导成员侧的 `.pi/steward` 路径（`get_task` 读账本的根）。
 *
 * 优先用前台显式下发的 `stewardRoot`；缺失时只按 `sessionFile` 的**布局形状**反推，
 * 不去读文件内容、也不猜测其它层级：
 * - `sessions/<name>.jsonl`、`sessions/<name>.<代次>.jsonl`（扁平布局）→ 上两层；
 * - `sessions/<name>/<代次>.jsonl`（分目录布局）→ 上三层。
 */
export function resolveStewardRoot(input: { stewardRoot?: unknown; sessionFile?: unknown; cwd: string }): string {
	if (typeof input.stewardRoot === "string" && input.stewardRoot.trim()) return input.stewardRoot.trim();
	if (typeof input.sessionFile === "string" && input.sessionFile.trim()) {
		const parent = dirname(input.sessionFile);
		const grandParent = dirname(parent);
		if (basename(grandParent) === "sessions") return dirname(grandParent);
		if (basename(parent) === "sessions") return grandParent;
		return dirname(grandParent);
	}
	return join(input.cwd, ".pi", "steward");
}

/**
 * 成员侧同步判定是否允许调用 `wait`。
 *
 * 规则：
 * - `manager`：名下有发出的 `active`/`queued` 下属任务，或本轮刚发过 `create_task`/`talk`/`report(blocker)`；
 *   显式传入的 `requestedTasks` 在这里校验是否仍在途，`mode="all"` 时 rack 还会原样透传给
 *   `wait_barrier` 作为汇聚目标（见 `waitBarrierTasks`）；其他角色两处都不使用；
 * - 其他角色（worker/reviewer/planner）：仅本轮刚发过 `talk` 或 `report(blocker)` 等待回复时允许；
 *   `requestedTasks` 一律忽略——他们没有下属任务，按在途任务过滤只会误拒；
 * - 刚调过 `report(done)` 或没有任何待等事项时一律拒绝，避免空挂定时器与占住 worktree 锁。
 */
export function checkMemberWait(input: {
	role: string | undefined;
	awaitingReply: boolean;
	requestedTasks?: readonly string[];
	delegatedTasks: ReadonlyArray<{ taskId?: string; state?: string }>;
}): { allowed: true } | { allowed: false; reason: string } {
	const isManager = input.role === "manager";
	const outgoingActive = isManager
		? input.delegatedTasks.filter((t) => Boolean(t.taskId) && (t.state === "active" || t.state === "queued"))
		: [];
	const outgoingReview = isManager
		? input.delegatedTasks.filter((t) => Boolean(t.taskId) && t.state === "pending_review")
		: [];
	// `tasks` 是「校验我派出的下属任务是否仍在途」，只有 manager 有这个视角；
	// 非 manager 带 tasks 时忽略该参数，落到下面的 awaitingReply 判定。
	const wanted = isManager
		? input.requestedTasks?.map((id) => id.trim()).filter(Boolean)
		: undefined;
	if (wanted?.length) {
		const activeIds = new Set(outgoingActive.map((t) => t.taskId));
		if (!wanted.some((id) => activeIds.has(id))) {
			return {
				allowed: false,
				reason: "指定的下属任务均已结束或不在途，无需 wait。请直接验收结单、继续派活或汇报上级。",
			};
		}
		return { allowed: true };
	}
	if ((isManager && outgoingActive.length > 0) || input.awaitingReply) {
		return { allowed: true };
	}
	if (isManager && outgoingReview.length > 0) {
		return {
			allowed: false,
			reason: `当前没有发出的在途下属任务或待回复消息，无需 wait（仍有 ${outgoingReview.length} 条待验收工单：${outgoingReview.map((t) => t.taskId).join("、")}）。请直接验收结单、继续派活，或通过 report(done) 交卷后结束本轮。`,
		};
	}
	if (isManager) {
		return {
			allowed: false,
			reason: "当前没有发出的在途下属任务或待回复消息，无需 wait。请直接推进当前任务，或通过 report(done) 交卷后结束本轮。",
		};
	}
	return {
		allowed: false,
		reason: "当前没有待回复的协作消息，无需 wait。若已通过 report(done) 提交验收，请直接结束本轮（不要调用 wait，否则会占着任务与 worktree 锁）。",
	};
}

/**
 * rack 下发 `wait_barrier` 时按角色裁剪汇聚目标 `tasks`。
 *
 * 只有 manager 有「按 taskId 汇聚下属回执」的视角，原样透传；其他角色传入的 `tasks` 一律丢弃，
 * 让 `mode="all"` 与「不传 tasks」等价（只按 owner 名下在途任务兜底），
 * 避免非 manager 借用他人 taskId 被别人任务结单唤醒。
 */
export function waitBarrierTasks(
	role: string | undefined,
	tasks: readonly string[] | undefined,
): string[] | undefined {
	return role === "manager" && tasks && tasks.length > 0
		? [...tasks]
		: undefined;
}

/**
 * `armed.skipped`（空汇聚 / 无在途任务）时是否回插 followUp 提示发起方。
 *
 * 只有 manager 需要这条提示：它发出 `wait_barrier` 后等的是下属回执，空汇聚时须显式收口；
 * worker/reviewer/planner 没有汇总之说，真回执到达时由 rack 投递触发的 `cancelWait` 自然唤醒，
 * 插一条「任务均已结束」会瞬间打断它们的 wait 并给出误导文案。
 * boss 的 skipped 由前台 `src/extension/steward.ts` 直接返回给 wait 工具，不经此处。
 */
export function waitSkippedNotice(role: string | undefined): boolean {
	return role === "manager";
}

/**
 * 屏障汇聚目标是否归发起方所有（显式 `tasks` 与无 `tasks` 兜底两个分支同口径）。
 *
 * manager 只认自己派出的在途单；boss 例外——派活人未记或就是 boss 的算自己的，
 * 避免前台在历史账本上因 `assigner` 缺省而等不到。非本人派出的单一律剔除：
 * 否则 `remaining` 里混进他人的在途单，己方单结清后仍要空等满 1 小时兜底。
 */
export function waitBarrierOwnedBy(owner: string, task: { assigner?: string } | undefined): boolean {
	if (!task) return false;
	return owner === "boss" ? !task.assigner || task.assigner === "boss" : task.assigner === owner;
}

/** 成员动态 `[STEWARD ACTIVE]` 状态块载荷（与 `LiveContext` 的 `FreshBlock` 对齐）。 */
export interface MemberContextBlock {
	state: string;
	scope: string;
	lazyScope?: string;
	reanchor?: boolean;
}

/** 前台发给 rack 的命令。 */
export type RackCommand =
	| { id: string; type: "hello" }
	| {
			id: string;
			type: "spawn" | "cwd" | "rebind";
			name: string;
			cwd: string;
			stewardRoot?: string;
			worktreeLock?: string;
			sessionFile?: string;
			role?: Role;
			tools?: string[];
			systemPrompt?: string;
			codename?: string;
			up?: string;
			department?: string;
			generation?: number;
			model?: string;
			thinkingLevel?: ThinkingLevel;
			codemode?: boolean;
			readonlySandbox?: boolean;
			initialContext?: MemberContextBlock | null;
	  }
	/** 更新成员的动态 `[STEWARD ACTIVE]` 状态块（不落盘，由 rack 侧 LiveContext 注入）。 */
	| { id: string; type: "context"; name: string; context: MemberContextBlock | null }
	| { id: string; type: "prompt"; name: string; text: string; promptId?: string; streaming?: "steer" | "followUp" }
	/** 交接消息写入成员会话后才回复。 */
	| { id: string; type: "handover"; name: string; text: string; deliveryId: string }
	/** 追加一条通知（报告 M5）：只写会话历史，不触发模型调用。 */
	| { id: string; type: "say"; name: string; text: string }
	| { id: string; type: "abort"; name: string }
	| { id: string; type: "release-dir"; name: string }
	| { id: string; type: "compact"; name: string; instructions?: string }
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
	| { kind: "text_delta"; text: string; generation?: number }
	/** 模型请求的起止：请求开着时，静默是等网络/等首包，不判卡死。 */
	| { kind: "request_start"; generation?: number }
	| { kind: "request_end"; generation?: number }
	| { kind: "tool_start"; tool: string; args?: unknown; generation?: number }
	| { kind: "tool_end"; tool: string; isError: boolean; generation?: number }
	| { kind: "agent_start"; generation?: number }
	| { kind: "agent_end"; generation?: number }
	| { kind: "waiting"; generation?: number }
	/** 成员（主管）开启 mode="all" 汇聚等待屏障，前台据此缓冲常规完工回执。 */
	| { kind: "wait_barrier"; generation: number; mode: "all"; tasks?: string[] }
	/** 汇聚等待到期，前台据此刷出已缓冲回执或唤醒成员。 */
	| { kind: "wait_timeout"; generation: number }
	| { kind: "settled"; id?: string; text?: string; error?: string; generation?: number }
	| { kind: "usage"; usage: MemberUsage; cost?: MemberCost; generation?: number }
	| { kind: "turn_trace"; trace: TurnTracePayload; generation?: number }
	| { kind: "log"; text: string; generation?: number; level?: "warning" | "info" }
	/** 前台用消息外层的成员名、代次和当前花名册决定汇报去向。 */
	| {
			kind: "report";
			generation: number;
			text: string;
			escalate: boolean;
			reportKind?: "progress" | "blocker" | "done";
			taskId?: string;
			severity?: "normal" | "critical";
			reason?: string;
	  }
	/** 纯对话消息（不建工单、不进串行队列，全员按授权范围可用；可选带 taskId 精准绑定返工）。 */
	| { kind: "talk"; requestId: string; generation: number; target: string; text: string; taskId?: string }
	/** 上级验收并结单（删除目标 `[TASKS]` 中的该任务并写报告）。 */
	| { kind: "finish_task"; requestId: string; generation: number; taskId: string; outcome?: "done" | "cancelled"; summary?: string }
	/** manager 的派活（create_task）或招裁请求（target 为空表示 hire/fire 请求）。 */
	| {
			kind: "delegate";
			/** 每次管理请求的编号。 */
			requestId: string;
			generation: number;
			target: string;
			task: string;
			goal?: string;
			files?: string[];
			context?: string;
			boundaries?: string[] | string;
			verify?: string;
			isolate?: boolean;
			hire?: Array<{ name: string; codename?: string; role?: string; persona?: string; model?: string; thinkingLevel?: ThinkingLevel }>;
			fire?: string[];
	  }
	/** manager 给成员留的交接笔记。 */
	| { kind: "note"; requestId: string; generation: number; target: string; text: string }
	/** manager 查看或清理本部门隔离 worktree（严禁 merge）。 */
	| { kind: "worktree"; requestId: string; generation: number; action: "list" | "show" | "drop" | "prune"; taskId?: string }
	/** 成员同步当前任务的个人执行计划快照（不重锚状态块）。 */
	| { kind: "plan"; generation: number; taskId?: string; note?: string; steps: PlanStep[]; updatedAt: number }
	/** manager 修改自己派出的未结单任务契约。 */
	| {
			kind: "update_task";
			requestId: string;
			generation: number;
			taskId: string;
			goal?: string;
			files?: string[];
			context?: string;
			boundaries?: string[] | string;
			verify?: string;
	  };

const RACK_EVENT_KINDS: ReadonlySet<string> = new Set([
	"text_delta",
	"request_start",
	"request_end",
	"tool_start",
	"tool_end",
	"agent_start",
	"agent_end",
	"waiting",
	"wait_barrier",
	"wait_timeout",
	"settled",
	"usage",
	"turn_trace",
	"log",
	"report",
	"talk",
	"finish_task",
	"delegate",
	"note",
	"worktree",
	"plan",
	"update_task",
]);

/** 在 IPC 边界校验入站 JSON 对象是否为已知的 RackEvent。 */
export function isRackEvent(value: unknown): value is RackEvent {
	if (typeof value !== "object" || value === null) return false;
	const kind = (value as { kind?: unknown }).kind;
	return typeof kind === "string" && RACK_EVENT_KINDS.has(kind);
}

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
	manager: ["read", "grep", "find", "ls", "bash", "codemode", "hire", "fire", "create_task", "update_task", "get_task", "finish_task", "plan", "worktree", "talk", "note", "report", "wait"],
	worker: ["read", "write", "edit", "grep", "find", "bash", "ls", "codemode", "get_task", "plan", "talk", "report", "wait"],
	reviewer: ["read", "grep", "find", "ls", "bash", "codemode", "get_task", "plan", "talk", "report", "wait"],
	planner: ["read", "grep", "find", "ls", "codemode", "get_task", "plan", "talk", "report", "wait"],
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

/** `talk` 单条消息正文最大字符数（按 `trim()` 后计）。 */
export const TALK_MAX_CHARS = 400;

const TALK_INVISIBLE = /[\u200b\u200c\u200d\u2060]/gu;

/** 校验 `talk` 正文：拒绝空串/纯零宽字符与超长粘贴（代码片段、大段日志）。 */
export function validateTalkText(raw: unknown): { ok: true; text: string } | { ok: false; message: string } {
	const text = typeof raw === "string" ? raw : String(raw ?? "");
	if (text.replace(TALK_INVISIBLE, "").trim().length === 0) {
		return { ok: false, message: "talk 内容不能为空" };
	}
	const clean = text.trim();
	if (clean.length > TALK_MAX_CHARS) {
		return {
			ok: false,
			message: `talk 内容过长（${clean.length}/${TALK_MAX_CHARS} 字）：talk 仅限在途纠偏、阻断澄清或返工要点，严禁粘贴代码片段或原始日志；长背景请写 board / note 或仅传 file:line。`,
		};
	}
	return { ok: true, text: clean };
}
