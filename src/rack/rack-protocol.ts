/**
 * 前台与 rack 共用的 JSONL 协议和角色工具列表。
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { MemberCost, MemberUsage, Role, ThinkingLevel } from "../team/types.js";
import type { PlanStep } from "../workflow/task-plan.js";
import type { TurnTracePayload } from "./trace-extract.js";
import type { StewardLanguage } from "../i18n/index.js";
import { type ModelLike, type ResolvedModelResult, resolveConfiguredModel } from "./model-spec.ts";

/**
 * 由 spawn 帧推导成员侧的 `.pi/steward` 路径（`get_task` 读账本的根）。
 *
 * 优先用前台显式下发的 `stewardRoot`；缺失时只按 `sessionFile` 的**布局形状**反推，
 * 不去读文件内容、也不猜测其它层级：
 * - `sessions/<name>.jsonl`、`sessions/<name>.<代次>.jsonl`（扁平布局）→ 上两层；
 * - `sessions/<name>/<代次>.jsonl`（分目录布局）→ 上三层。
 */
/**
 * 成员侧界面语种：子进程拿不到宿主 runtime 配置，只能读盘（与 `loadConfig` 同序：
 * 团队 `config.json` → 项目 `.pi/steward/config.json` → 用户级全局 `~/.pi/steward/config.json`，
 * 前者覆盖后者；`PI_STEWARD_GLOBAL_CONFIG` 与环境覆盖一致，设为空串或 `none` 即禁用全局层）。
 * 只影响人类可见文案（如模型降级告警），读不到就当英文，不当成异常。
 */
export function memberLanguageOf(stewardRoot: string): StewardLanguage {
	const candidates = [
		join(stewardRoot, "config.json"),
		join(stewardRoot, "..", "..", "config.json"),
		globalConfigCandidate(),
	];
	for (const candidate of candidates) {
		if (!candidate) continue;
		try {
			const raw = JSON.parse(readFileSync(candidate, "utf8")) as { language?: unknown };
			if (raw.language === "zh" || raw.language === "en") return raw.language;
		} catch {
			// 文件不存在或不是合法 JSON：继续看下一层，最后按 en。
		}
	}
	return "en";
}

/**
 * 全局配置路径（同 `globalConfigPath`，但不值导入 `paths.ts`：rack 子进程的 strip-types 链不拉 SQLite 锁等重依赖）。
 */
function globalConfigCandidate(): string | undefined {
	const override = process.env.PI_STEWARD_GLOBAL_CONFIG;
	if (override !== undefined) {
		const trimmed = override.trim();
		if (!trimmed || trimmed.toLowerCase() === "none") return undefined;
		return trimmed;
	}
	return join(homedir(), ".pi", "steward", "config.json");
}

/**
 * 成员侧模型解析（rack 子进程的真实调用点）：语种由成员自己 `.pi/steward` 下读到的配置决定，
 * 让 zh 用户的降级告警仍是中文；读不到按 en（见 `memberLanguageOf`）。
 */
export function resolveConfiguredModelForMember<T extends ModelLike>(
	spec: string | undefined,
	explicitThinking: ThinkingLevel | undefined,
	models: readonly T[],
	hasAuth: (provider: string) => boolean,
	stewardRoot: string,
): ResolvedModelResult<T> {
	return resolveConfiguredModel(spec, explicitThinking, models, hasAuth, memberLanguageOf(stewardRoot));
}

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
				reason: "The assigned subtasks have all ended or are no longer in flight; no need to wait. Just finish and close them, assign new work, or report upward.",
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
			reason: `Nothing is in flight and no message awaits a reply, so no need to wait (${outgoingReview.length} task(s) still pending acceptance: ${outgoingReview.map((t) => t.taskId).join(", ")}). Just finish and close them, assign new work, or report(done) and end this turn.`,
		};
	}
	if (isManager) {
		return {
			allowed: false,
			reason: "Nothing is in flight and no message awaits a reply; no need to wait. Carry on with the current task, or report(done) and end this turn.",
		};
	}
	return {
		allowed: false,
		reason: "No collaboration message awaits a reply; no need to wait. If you already submitted report(done) for review, end this turn now (calling wait would keep the task and worktree locks held).",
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

/** 成员会话上下文压缩下发规格（控制是否加载 billion-context 扩展与 Pi 原生压缩上限）。 */
export interface MemberCompactionSpec {
	bili?: boolean;
	triggerRatio?: number;
	maxTokens?: number;
}

/** 跨角色切换时的历史蒸馏指令（在原会话上另起无父根分支并完整保留历史计费条目）。 */
export interface RoleDistillSpec {
	fromRole: string;
	toRole: string;
	inlineTokenLimit?: number;
}

/** 成员动态 `[STEWARD ACTIVE]` 状态块载荷（与 `LiveContext` 的 `FreshBlock` 对齐）。 */

export interface MemberContextBlock {
	state: string;
	scope: string;
	lazyScope?: string;
	taskScopeBase?: string;
	taskScopeEntries?: Record<string, string>;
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
			parentDepartment?: string;
			generation?: number;
			model?: string;
			thinkingLevel?: ThinkingLevel;
			codemode?: boolean;
			readonlySandbox?: boolean;
			memberCompaction?: MemberCompactionSpec;
			initialContext?: MemberContextBlock | null;
			roleDistill?: RoleDistillSpec;
			/** 当前在跑任务是否为只读分析单（用于 rack 重拉时恢复任务级只读守卫）。 */
			readOnlyTask?: boolean;
	  }
	/** 更新成员的动态 `[STEWARD ACTIVE]` 状态块（不落盘，由 rack 侧 LiveContext 注入）。 */
	| { id: string; type: "context"; name: string; context: MemberContextBlock | null }
	/** 动态切换成员当前任务的只读分析单守卫（无需重建会话，保住前缀缓存）。 */
	| { id: string; type: "task-mode"; name: string; readOnly: boolean }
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
	| { id: string; type: "shutdown" }
	/** 前台对成员同步 RPC 请求的单向响应帧（无外层 command id）。 */
	| { type: "member_rpc_reply"; rpcId: string; ok: boolean; text: string; details?: Record<string, unknown> };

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
	/** 纯对话消息（不建工单、不重激活任务状态、不挂 worktree，全员按授权范围可用）。 */
	| { kind: "talk"; requestId: string; generation: number; target: string; text: string; taskId?: string }
	/** 上级显式打回返工（重激活待验收工单并重挂原 worktree）。 */
	| { kind: "rework_task"; requestId: string; generation: number; taskId: string; text: string }
	/** 上级验收并结单（删除目标 `[TASKS]` 中的该任务并写报告）。 */
	| { kind: "finish_task"; requestId: string; generation: number; taskId?: string; taskIds?: string[]; outcome?: "done" | "cancelled"; summary?: string }
	/** manager 的派活（create_task）或招裁请求（target 为空表示 hire/fire 请求）。 */
	| {
			kind: "delegate";
			/** 每次管理请求的编号。 */
			requestId: string;
			generation: number;
			target: string;
			task: string;
			title?: string;
			parentTaskId?: string;
			goal?: string;
			files?: string[];
			context?: string;
			boundaries?: string[] | string;
			verify?: string;
			isolate?: boolean;
			readOnly?: boolean;
			hire?: Array<{
				name: string;
				codename?: string;
				role?: string;
				department?: string;
				parentDepartment?: string;
				persona?: string;
				model?: string;
				thinkingLevel?: ThinkingLevel;
				cloneFrom?: string;
				cloneFocus?: string;
			}>;
			fire?: string[];
	  }
	/** manager 给成员留的交接笔记。 */
	| { kind: "note"; requestId: string; generation: number; target: string; text: string }
	/** manager 管理本部门主分支与直属隔离 worktree（含按需建部门分支、合入本部门主分支、拉齐上级基线及查看/清理）。 */
	| { kind: "worktree"; requestId: string; generation: number; action: "list" | "show" | "init" | "merge" | "sync" | "drop" | "prune"; taskId?: string }
	/** manager 读写本部门看板，或只读查看直属子部门看板。 */
	| { kind: "board"; requestId: string; generation: number; content?: string; department?: string }
	/** manager 在自身权限范围内调整本部门与直属子部门（建子部门、调动成员、任免子部门部长、解散空壳子部门）。 */
	| {
			kind: "dept";
			requestId: string;
			generation: number;
			action: "create" | "move" | "lead" | "dissolve";
			name?: string;
			department?: string;
			manager?: string;
			members?: string[];
	  }
	/** 成员同步当前任务的个人执行计划快照（不重锚状态块）。 */
	| { kind: "plan"; generation: number; taskId?: string; note?: string; steps: PlanStep[]; updatedAt: number }
	/** manager 修改自己派出的未结单任务契约。 */
	| {
			kind: "update_task";
			requestId: string;
			generation: number;
			taskId: string;
			title?: string;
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
	"rework_task",
	"finish_task",
	"delegate",
	"note",
	"board",
	"worktree",
	"dept",
	"plan",
	"update_task",
]);

/** 在 IPC 边界校验入站 JSON 对象是否为已知的 RackEvent。 */
export function isRackEvent(value: unknown): value is RackEvent {
	if (typeof value !== "object" || value === null) return false;
	const kind = (value as { kind?: unknown }).kind;
	return typeof kind === "string" && RACK_EVENT_KINDS.has(kind);
}

/** 成员侧支持同步请求-响应 RPC 的管理工具载荷联合。 */
export type MemberRpcPayload = Extract<
	RackEvent,
	{ kind: "board" | "note" | "delegate" | "update_task" | "rework_task" | "finish_task" | "talk" | "worktree" | "dept" }
>;

/** 前台同步执行成员 RPC 后的返回载荷。
 *
 * `ok:false` 时 `details.status` 区分失败语义：`pending` 为审批中（宿主已受理）；`unknown` 为等待超时、
 * 宿主可能仍在执行或已落盘（结果未知，不能当成明确拒绝直接重试）；缺省为明确拒绝或发送前失败。
 */
export interface MemberRpcReply {
	ok: boolean;
	text: string;
	details?: Record<string, unknown> & { status?: "pending" | "unknown" };
}

/** 成员 RPC 等待超时的统一回执：只删本地等待项，宿主仍可能继续执行或已落盘，语义必须是「结果未知」。
 * 正文带上原请求编号（模型可见的 `content` 也要能关联请求），与 `details` 一致；时限口径保持 30s。
 */
export function memberRpcTimeoutReply(timeoutMs: number, requestId?: string): MemberRpcReply {
	const seconds = Math.round(timeoutMs / 1000);
	const request = requestId ? `, request ${requestId}` : "";
	return {
		ok: false,
		text: `Timed out waiting for the foreground response (>${seconds}s${request}); the host may still be running or may already have persisted (result unknown). Check the state first instead of retrying directly.`,
		details: { status: "unknown", timeoutMs },
	};
}

/** rack 推送的帧。 */
export type RackFrame =
	| RackReply
	| { type: "event"; name: string; event: RackEvent }
	| { type: "member_rpc"; rpcId: string; name: string; request: MemberRpcPayload }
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
	manager: ["read", "write", "edit", "grep", "find", "ls", "bash", "codemode", "board", "hire", "fire", "dept", "create_task", "update_task", "rework_task", "get_task", "finish_task", "plan", "worktree", "talk", "note", "report", "wait"],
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

/** 识别 Pi 延迟加载的外部 MCP 工具名（`mcp__<server>__<tool>`）。 */
export function isMcpToolName(name: string): boolean {
	return /^mcp__/i.test(name);
}

const READ_ONLY_MEMBER_ROLES = new Set(["reviewer", "planner"]);

/**
 * 只读角色（reviewer / planner）的 `tool_call` 工具边界守卫：
 * - 防止经 `codemode`（deferred 工具透传）绕过 `ROLE_TOOLS` 调用外部 `mcp__*` 或写文件/执行工具；
 * - `manager` 与 `worker` 遵循 Pi 信任风格放行（`manager` 的根主目录防踩踏由 `worktree-guard.ts` 按目录守卫）。
 */
export function checkReadOnlyRoleToolCall(
	role: string | undefined,
	record: { toolName?: string },
): { block: true; reason: string } | undefined {
	if (!role || !READ_ONLY_MEMBER_ROLES.has(role)) return undefined;
	const name = record.toolName ?? "";
	if (!name) return undefined;
	if (isMcpToolName(name)) {
		return {
			block: true,
			reason: `Role ${role} is a read-only/management role: calling external MCP tool ${name} directly or via codemode is forbidden; delegate work on external systems to a worker.`,
		};
	}
	if (name === "write" || name === "edit") {
		return {
			block: true,
			reason: `Role ${role} may not call ${name} to modify files directly; delegate code changes to a worker.`,
		};
	}
	if (role === "planner" && (name === "bash" || name === "powershell")) {
		return {
			block: true,
			reason: `Role planner is a purely read-only planning role: calling ${name} directly or via codemode is forbidden.`,
		};
	}
	return undefined;
}

export interface InflightPrompt {
	text: string;
	from: number;
}

export interface SlicedPromptAnswer {
	id: string;
	text: string;
	error?: string;
}

function isUserTurn(message: Record<string, unknown>): boolean {
	return message.role === "user";
}

function userTurnText(message: Record<string, unknown>): string {
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content as Array<Record<string, unknown>>) {
		if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
	}
	return parts.join("\n");
}

/**
 * 按投递区间切出本轮所有跟踪式派活的答复与终态错误。
 *
 * - 只认真正的 `role === "user"` 消息作为任务边界（`steward-receipt` 等 `role === "custom"` 不切段）；
 * - 若起始偏移之后混入了未跟踪的 `user` 通知（例如无 `promptId` 的 `insert`），且后续存在与当前任务原文一致的
 *   `user` 消息，则跳到对应那条 `user` 轮，避免张冠李戴；
 * - 若该任务区间内最后一条 `assistant` 消息以 `stopReason === "error"` 结束（例如上游流中断
 *   `upstream_stream_interrupted`），透传 `errorMessage`（或兜底文案）为 `error`，避免被伪装成
 *   `status: "unknown"` / `(无正文输出)`；
 * - 非空正文找不到原文一致的 `user` 轮（会话被压缩重建、模板展开改写正文、投递被清队等）时，
 *   不借用邻近未跟踪区间的答复，回空正文并保持游标，后续正文匹配的任务仍能准确对齐。
 */
export function sliceInflightAnswers(
	messages: ReadonlyArray<Record<string, unknown>>,
	jobs: ReadonlyArray<readonly [string, InflightPrompt]>,
): SlicedPromptAnswer[] {
	if (jobs.length === 0) return [];
	let cursor = Math.max(0, jobs[0]![1].from);
	const out: SlicedPromptAnswer[] = [];
	for (const [id, job] of jobs) {
		while (cursor < messages.length && !isUserTurn(messages[cursor]!)) cursor += 1;
		if (job.text) {
			let matched = cursor < messages.length && userTurnText(messages[cursor]!) === job.text;
			if (!matched) {
				for (let probe = cursor + 1; probe < messages.length; probe += 1) {
					if (isUserTurn(messages[probe]!) && userTurnText(messages[probe]!) === job.text) {
						cursor = probe;
						matched = true;
						break;
					}
				}
			}
			if (!matched) {
				// 已追踪的任务在会话里找不到它自己那条 user 轮（压缩重建历史、模板展开改写正文、
				// 投递被清队等）：绝不能把旁边未跟踪通知的答复当成它的结果（张冠李戴），
				// 如实回空；cursor 原地不动，后续真正匹配的任务仍能准确对齐。
				out.push({ id, text: "" });
				continue;
			}
		}
		const start = cursor + 1;
		let end = start;
		while (end < messages.length && !isUserTurn(messages[end]!)) end += 1;
		const collected: string[] = [];
		let lastAssistant: Record<string, unknown> | undefined;
		for (let index = start; index < end; index += 1) {
			const message = messages[index]!;
			if (message.role !== "assistant") continue;
			lastAssistant = message;
			for (const block of (message.content as Array<Record<string, unknown>>) ?? []) {
				if (block.type === "text" && typeof block.text === "string") collected.push(block.text);
			}
		}
		const text = collected.join("\n").trim();
		let error: string | undefined;
		if (lastAssistant?.stopReason === "error") {
			const rawError = typeof lastAssistant.errorMessage === "string" ? lastAssistant.errorMessage.trim() : "";
			error = rawError || "assistant response error";
		}
		out.push({ id, text, ...(error ? { error } : {}) });
		cursor = end;
	}
	return out;
}

/**
 * 串行化同一会话的预检入口（`prompt` 与 `sendCustomMessage` 共用）。
 *
 * Pi 的 `AgentSession.prompt()` 在 `_preparePrompt()` 期间仍是异步的，`_isAgentRunActive`
 * 直到进入 `_startRun()` 才置 `true`。若两条输入同时穿过 `_preparePrompt()`，两者都会判成空闲并
 * 并发进入 `_startRun()`，第二条在 `agent.prompt()` 抛 `already processing` 时还会经 `finally`
 * 的 `_emitAgentSettled()` 把 `_isAgentRunActive` 覆写成 `false`，引发后续多单连续崩塌。
 *
 * 通过该门控保证：后一条输入必须等前一条预检落地（进入 `started`/`queued`/`handled` 或异常退出）后
 * 才调用底层会话入口，同时保留 `pending` 集合供 `abortMember` 统一等待。
 */
export function createPromptGate(): {
	readonly pending: Set<Promise<void>>;
	enqueue: <T>(run: (release: () => void) => Promise<T>) => Promise<T>;
} {
	const pending = new Set<Promise<void>>();
	let tail: Promise<void> = Promise.resolve();
	return {
		pending,
		enqueue<T>(run: (release: () => void) => Promise<T>): Promise<T> {
			const prev = tail;
			let signalReady!: () => void;
			let released = false;
			const ready = new Promise<void>((resolve) => {
				signalReady = resolve;
			});
			const release = () => {
				if (released) return;
				released = true;
				pending.delete(ready);
				signalReady();
			};
			pending.add(ready);
			tail = ready;
			return (async () => {
				await prev;
				return await run(release);
			})().finally(release);
		},
	};
}

/**
 * 成员侧 `steer` 合并队列：当成员正在执行当前回合时暂存多路并发到达的 `steer` 文本，
 * 在 `turn_end`（或兜底 `agent_settled` / 空闲收尾）按到达顺序以 `\n\n---\n\n` 合并为一条注入。
 */
export function createSteerQueue(): {
	readonly size: number;
	push: (text: string) => number;
	drain: () => string | undefined;
	clear: () => void;
} {
	const items: string[] = [];
	return {
		get size() {
			return items.length;
		},
		push(text: string): number {
			items.push(text);
			return items.length;
		},
		drain(): string | undefined {
			if (items.length === 0) return undefined;
			return items.splice(0).join("\n\n---\n\n");
		},
		clear(): void {
			items.length = 0;
		},
	};
}

/** 角色的人话说明，报错与面板用。`lang` 默认 `zh`，现有调用方输出不变。 */
export function roleLabel(role: string, lang: StewardLanguage = "zh"): string {
	if (lang !== "zh") {
		switch (role) {
			case "manager":
				return "Manager";
			case "reviewer":
				return "Reviewer";
			case "planner":
				return "Planner";
			case "boss":
				return "Boss";
			default:
				return "Worker";
		}
	}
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
		return { ok: false, message: "talk text must not be empty" };
	}
	const clean = text.trim();
	if (clean.length > TALK_MAX_CHARS) {
		return {
			ok: false,
			message: `talk text too long (${clean.length}/${TALK_MAX_CHARS} chars): talk is only for in-flight course-correction or blocking clarification, never paste code snippets or raw logs; use rework_task to send work back, and put long background in board / note or pass just file:line.`,
		};
	}
	return { ok: true, text: clean };
}

/** `rework_task` 单条打回返工要求最大字符数（按 `trim()` 后计）。 */
export const REWORK_MAX_CHARS = 2400;

/** 校验 `rework_task` 正文：允许写清完整复现条件、file:line 与回归要求，仍拒绝空串/纯零宽字符与超长原始日志粘贴。 */
export function validateReworkText(raw: unknown): { ok: true; text: string } | { ok: false; message: string } {
	const text = typeof raw === "string" ? raw : String(raw ?? "");
	if (text.replace(TALK_INVISIBLE, "").trim().length === 0) {
		return { ok: false, message: "rework_task text must not be empty" };
	}
	const clean = text.trim();
	if (clean.length > REWORK_MAX_CHARS) {
		return {
			ok: false,
			message: `rework_task text too long (${clean.length}/${REWORK_MAX_CHARS} chars): focus on this acceptance gap, file:line and regression criteria; do not paste full raw logs or large code blocks; put longer context in note / board.`,
		};
	}
	return { ok: true, text: clean };
}

const BILI_EXTENSION_RE = /(?:^|[\\/])billion-context(?:[\\/]|\.[cm]?[jt]s$|$)/i;

/** 识别用户已安装的 `billion-context`（bili）扩展（路径匹配或特征工具集匹配，兼容重命名/软链安装）。 */
export function isBiliExtension(ext: { path?: string; resolvedPath?: string; tools?: ReadonlyMap<string, unknown> }): boolean {
	if (typeof ext.resolvedPath === "string" && BILI_EXTENSION_RE.test(ext.resolvedPath)) return true;
	if (typeof ext.path === "string" && BILI_EXTENSION_RE.test(ext.path)) return true;
	if (ext.tools) {
		if (ext.tools.has("acp_status") || ext.tools.has("acp_cache")) return true;
		if (ext.tools.has("compress") && ext.tools.has("search_context")) return true;
	}
	return false;
}

/**
 * 归一化成员压缩配置（协议层容错解析，默认值与 `DEFAULT_CONFIG.memberCompaction` 一致）。
 */
export function normalizeMemberCompaction(raw: unknown): { bili: boolean; triggerRatio: number; maxTokens?: number } {
	const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined;
	const bili = typeof rec?.bili === "boolean" ? rec.bili : true;
	let triggerRatio = 0.7;
	if (typeof rec?.triggerRatio === "number" && Number.isFinite(rec.triggerRatio)) {
		if (rec.triggerRatio === 0 || (rec.triggerRatio >= 0.1 && rec.triggerRatio <= 0.99)) {
			triggerRatio = rec.triggerRatio;
		}
	}
	let maxTokens: number | undefined;
	if (typeof rec?.maxTokens === "number" && Number.isFinite(rec.maxTokens) && rec.maxTokens >= 10_000) {
		maxTokens = Math.floor(rec.maxTokens);
	}
	return {
		bili,
		triggerRatio,
		...(maxTokens !== undefined ? { maxTokens } : {}),
	};
}

/**
 * 计算 Pi 原生自动压缩生效的 `reserveTokens`。
 *
 * Pi 原生触发条件为 `contextTokens > contextWindow - reserveTokens`。
 * 本函数综合 `triggerRatio`（如 0.7 → 70% 上下文窗口）与可选 `maxTokens`，取更紧的触发上限，
 * 同时尊重用户已在 Pi `settings.json` 配得更紧的 `baseReserveTokens`，并用 `keepRecentTokens + 4000`
 * 托底防止压缩后立刻再次越线死循环。
 */
export function computeCompactionReserveTokens(
	contextWindow: number | undefined,
	baseReserveTokens: number,
	keepRecentTokens: number,
	compaction?: MemberCompactionSpec,
): number {
	const baseReserve = Number.isFinite(baseReserveTokens) && baseReserveTokens >= 0 ? Math.floor(baseReserveTokens) : 16_384;
	if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) {
		return baseReserve;
	}
	const windowTokens = Math.floor(contextWindow);
	const baseTrigger = Math.max(0, windowTokens - baseReserve);
	let limit = baseTrigger;
	const ratio = compaction?.triggerRatio;
	if (typeof ratio === "number" && Number.isFinite(ratio) && ratio > 0 && ratio < 1) {
		limit = Math.min(limit, Math.floor(windowTokens * ratio));
	}
	const maxTokens = compaction?.maxTokens;
	if (typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0) {
		limit = Math.min(limit, Math.floor(maxTokens));
	}
	const keepRecent = Number.isFinite(keepRecentTokens) && keepRecentTokens >= 0 ? Math.floor(keepRecentTokens) : 20_000;
	const minSafeTrigger = Math.min(baseTrigger, keepRecent + 4_000);
	const effectiveTrigger = Math.max(minSafeTrigger, limit);
	return Math.max(baseReserve, windowTokens - effectiveTrigger);
}
