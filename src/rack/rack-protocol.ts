/**
 * JSONL protocol and role tool lists shared by the foreground and rack.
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
 * Derive the member-side `.pi/steward` path from the spawn frame (the root `get_task` reads the ledger from).
 *
 * Prefer the `stewardRoot` the foreground explicitly sends; when missing, infer from the **layout shape** of `sessionFile` only,
 * without reading file contents and without guessing other levels:
 * - `sessions/<name>.jsonl`, `sessions/<name>.<generation>.jsonl` (flat layout) → two levels up;
 * - `sessions/<name>/<generation>.jsonl` (per-directory layout) → three levels up.
 */
/**
 * Member-side UI language: the subprocess cannot reach the host runtime config, so it reads from disk (same order as `loadConfig`:
 * team `config.json` → project `.pi/steward/config.json` → user-global `~/.pi/steward/config.json`,
 * the former overriding the latter; `PI_STEWARD_GLOBAL_CONFIG` matches the environment override, and an empty string or `none` disables the global layer).
 * It only affects human-visible text (e.g. model fallback warnings); an unreadable config counts as English and is not treated as an error.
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
			// File missing or not valid JSON: continue to the next layer and finally default to en.
		}
	}
	return "en";
}

/**
 * Global config path (same as `globalConfigPath`, but without value-importing `paths.ts`: the rack subprocess's strip-types chain must not pull in SQLite locks or other heavy dependencies).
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
 * Member-side model resolution (the real call site in the rack subprocess): the language is decided by the config the member reads from its own `.pi/steward`,
 * so a zh user's fallback warning stays Chinese; unreadable configs default to en (see `memberLanguageOf`).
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
 * Member-side synchronous check of whether a `wait` call is allowed.
 *
 * Rules:
 * - `manager`: has issued `active`/`queued` subordinate tasks, or issued `create_task`/`talk`/`report(blocker)` this turn;
 *   the explicitly passed `requestedTasks` are checked here for being still in flight, and with `mode="all"` rack also forwards them as-is to
 *   `wait_barrier` as convergence targets (see `waitBarrierTasks`); other roles use neither;
 * - other roles (worker/reviewer/planner): allowed only when they just issued `talk` or `report(blocker)` and await a reply;
 *   `requestedTasks` is always ignored — they have no subordinate tasks, so filtering by in-flight tasks would only cause false rejections;
 * - rejected whenever `report(done)` was just called or nothing is being awaited, avoiding dangling timers and holding the worktree lock for nothing.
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
	// `tasks` means "check whether the subordinate tasks I issued are still in flight", a view only managers have;
	// non-managers carrying tasks have the parameter ignored and fall through to the awaitingReply judgment below.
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
 * When rack sends `wait_barrier`, convergence targets `tasks` are trimmed by role.
 *
 * Only a manager has the "converge subordinate receipts by taskId" view, so it is forwarded as-is; `tasks` passed by other roles is always dropped,
 * making `mode="all"` equivalent to "no tasks" (falling back only to in-flight tasks owned by the caller),
 * and preventing non-managers from borrowing someone else's taskId and being woken by another's settlement.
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
 * Whether a followUp hint is injected back to the initiator when `armed.skipped` fires (empty convergence / no in-flight tasks).
 *
 * Only managers need this hint: after sending `wait_barrier` they await subordinate receipts and must explicitly close out on an empty convergence;
 * worker/reviewer/planner have no convergence notion — a real receipt arriving naturally wakes them via the rack-delivery `cancelWait`,
 * so injecting "all tasks finished" would instantly interrupt their wait with misleading text.
 * Boss's skipped path is returned straight to the wait tool by the foreground `src/extension/steward.ts` and never passes through here.
 */
export function waitSkippedNotice(role: string | undefined): boolean {
	return role === "manager";
}

/**
 * Whether the barrier's convergence targets belong to the initiator (explicit `tasks` and the no-tasks fallback follow the same policy).
 *
 * A manager only honors in-flight tasks it issued; boss is the exception — tasks whose assigner is unrecorded or is boss count as its own,
 * so the foreground never waits forever on a historical ledger with a missing `assigner`. Tasks issued by anyone else are always dropped:
 * otherwise other people's in-flight tasks leak into `remaining` and the caller still idles until the 1-hour fallback after its own tasks are settled.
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
 * On `ok:false`, `details.status` distinguishes the failure semantics: `pending` means still awaiting approval (the host accepted it); `unknown` means a wait timeout,
 * where the host may still be running or may already have persisted (result unknown, so it must not be treated as an explicit rejection to retry); absent means an explicit rejection or a pre-send failure.
 */
export interface MemberRpcReply {
	ok: boolean;
	text: string;
	details?: Record<string, unknown> & { status?: "pending" | "unknown" };
}

/** 成员 RPC 等待超时的统一回执：只删本地等待项，宿主仍可能继续执行或已落盘，语义必须是「结果未知」。
 * The body carries the original request id (so the model-visible `content` can be correlated with the request too), consistent with `details`; the timeout stays 30s.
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
 * Role → tool set.
 *
 * Roles are not disciplined by prompts; the SDK simply withholds tools:
 * - `manager` additionally gets hire/fire/talk/note/report, so it really can split work and assign people (within its own department only);
 * - `reviewer` is read-only plus test runs; `write`/`edit` are simply not in its allow list;
 * - `planner` is purely read-only and good only at producing plans.
 *
 * These tools are registered by rack inside the subprocess (see src/rack/rack.ts); the foreground is not involved.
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
 * `tool_call` boundary guard for read-only roles (reviewer / planner):
 * - prevents bypassing `ROLE_TOOLS` through `codemode` (deferred tool passthrough) to call external `mcp__*` or file-writing/executing tools;
 * - `manager` and `worker` follow Pi's trust model and are allowed (root-main-directory protection for `manager` is a directory guard in `worktree-guard.ts`).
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
 * Slice every tracked assignment in this turn into its replies and terminal error by delivery range.
 *
 * - only genuine `role === "user"` messages count as task boundaries (`steward-receipt` and other `role === "custom"` messages do not split ranges);
 * - if untracked `user` notifications are interleaved after the start offset (e.g. an `insert` without `promptId`) and a later `user` message matches the current task's original text,
 *   jump to that `user` turn to avoid attributing the wrong reply;
 * - if the last `assistant` message inside that task range ended with `stopReason === "error"` (e.g. an upstream stream cut,
 *   `upstream_stream_interrupted`), pass through `errorMessage` (or a fallback text) as `error`, so it is not disguised as
 *   `status: "unknown"` / `(no text output)`;
 * - when a non-empty body has no `user` turn with matching original text (session compacted and rebuilt, template expansion rewrote the body, delivery was dequeued, etc.),
 *   do not borrow replies from the adjacent untracked range; return an empty body, keep the cursor, and later tasks with matching bodies still align accurately.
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
				// A tracked task cannot find its own user turn in the session (compaction rebuilt history, template expansion rewrote the body,
				// delivery was dequeued, etc.): never mistake the reply of a neighbouring untracked notification for its result (wrong attribution),
				// report an empty body truthfully; the cursor stays put so later genuinely matching tasks still align accurately.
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
 * Serialize the pre-check entry of the same session (shared by `prompt` and `sendCustomMessage`).
 *
 * Pi's `AgentSession.prompt()` is still asynchronous during `_preparePrompt()`, and `_isAgentRunActive`
 * only becomes `true` once `_startRun()` is entered. If two inputs pass `_preparePrompt()` concurrently, both judge the session as idle and
 * enter `_startRun()` concurrently; when the second one throws `already processing` in `agent.prompt()`, the `finally`
 * `_emitAgentSettled()` overwrites `_isAgentRunActive` with `false`, collapsing many later turns in a row.
 *
 * This gate guarantees that the later input must wait until the earlier pre-check lands (entering `started`/`queued`/`handled` or exiting with an error)
 * before calling the underlying session entry, while the `pending` set is kept so `abortMember` can await them uniformly.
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
 * Member-side `steer` merge queue: while a member is executing the current turn, multiple concurrent `steer` texts are buffered
 * and merged into one injected message in arrival order with `\n\n---\n\n` at `turn_end` (or the `agent_settled` / idle fallbacks).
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
 * Normalize member compaction config (lenient protocol-level parsing; defaults match `DEFAULT_CONFIG.memberCompaction`).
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
 * Compute the `reserveTokens` that Pi's native auto-compaction uses.
 *
 * Pi's native trigger is `contextTokens > contextWindow - reserveTokens`.
 * This function combines `triggerRatio` (e.g. 0.7 → 70% of the context window) with the optional `maxTokens`, taking the tighter trigger ceiling,
 * while honoring a tighter `baseReserveTokens` the user already configured in Pi `settings.json`, and using `keepRecentTokens + 4000`
 * as a floor so compaction does not immediately re-trigger in a loop.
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
