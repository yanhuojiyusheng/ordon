/**
 * rack —— 子进程侧的 session 宿主。
 *
 * 一个 rack 进程里跑 N 个 `AgentSession`（in-process，不是 N 个 pi CLI 进程）。
 * 前台用 JSONL 跟它说话：每行一条 JSON 对象，字段 `id` 用于配对响应。
 *
 * 协议（前台 → rack）
 *   { id, type: "hello" }
 *   { id, type: "spawn",  name, cwd, sessionFile, role, tools?, systemPrompt? }
 *   { id, type: "prompt", name, text, streaming?: "steer" | "followUp" }
 *   { id, type: "abort",  name }
 *   { id, type: "say",    name, text }       —— 追加一条用户消息，不触发新一轮
 *   { id, type: "status", name }
 *   { id, type: "dispose", name }
 *
 * 协议（rack → 前台）
 *   { id, type: "reply",   ok, data?, error? }
 *   { type: "event", name, event }          —— session 事件流
 *   { type: "fatal", error }
 */

import {
	createAgentSession,
	createCodemodeExtension,
	DefaultResourceLoader,
	generateSummary,
	getAgentDir,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { dirname, join } from "node:path";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { LiveContext, type FreshBlock } from "../extension/retention.ts";
import { appendCrashLog } from "../project/crash-log.ts";

// 在任何用户全局扩展加载之前接管 `process.stdout.write`：
// 私有 `writeProtocolLine` 独占 JSONL 协议通道，其余第三方扩展的 `console.log` / `stdout.write`
// 统一重定向至 `stderr`，从根源杜绝杂音输出损毁协议帧。
const rawStdoutWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
// 将父进程传入的防递归环境变量转为进程内全局标记后立即从 process.env 删除：
// 既保证 rack 进程内 DefaultResourceLoader 扫描全局扩展时跳过 pi-steward 自身，
// 又避免员工通过 bash 派生的测试/构建子进程继承 PI_STEWARD_IN_RACK=1 而静默跳过扩展入口。
const rackProcessState = globalThis as typeof globalThis & { __piStewardInRack?: boolean };
rackProcessState.__piStewardInRack = true;
delete process.env.PI_STEWARD_IN_RACK;
import { createMemberTools } from "../tools/member/index.ts";
import {
	buildCompactedCloneSeed,
	CLONE_INLINE_TOKEN_LIMIT,
	CLONE_SEED_TYPE,
	CLONE_SUMMARY_INPUT_TOKEN_CAP,
	estimateTextTokens,
	extractCloneKnowledge,
	finalizeCloneSeedSessionFile,
	readPendingCloneCompaction,
	ROLE_RESET_TYPE,
	type CloneSeedMeta,
	type PendingCloneCompaction,
} from "../workflow/clone-seed.ts";
import { rewriteReadOnlyBashToolCall } from "../workflow/readonly.ts";
import { isThinkingLevel } from "./model-spec.ts";
import { summarizeSessionUsage } from "./model-cost.ts";
import {
	attachMemberCwdBlock,
	overrideSystemPreambleSections,
	projectRootFromStewardRoot,
	ROLE_PREAMBLES,
	stabilizeMemberSystemPromptOptions,
	stripSystemCwdSections,
} from "./member-cwd.ts";
import {
	actingVacantDeptsOf,
	MEMBER_TASK_LEDGER_UNREADABLE_PREFIX,
	readDiskTaskLedger,
	readMemberTasksFromDisk,
} from "./member-tasks.ts";
import {
	checkMemberWait,
	checkReadOnlyRoleToolCall,
	createPromptGate,
	createSteerQueue,
	memberRpcTimeoutReply,
	toolsForRole as defaultToolsForRole,
	type InflightPrompt,
	type MemberContextBlock,
	computeCompactionReserveTokens,
	isBiliExtension,
	type MemberCompactionSpec,
	type MemberRpcPayload,
	resolveConfiguredModelForMember,
	type MemberRpcReply,
	normalizeMemberCompaction,
	resolveStewardRoot,
	sliceInflightAnswers,
	type SlicedPromptAnswer,
	waitBarrierTasks,
} from "./rack-protocol.ts";
import { SessionTraceTracker } from "./trace-extract.ts";
import {
	checkWorktreeToolCall,
	guardReadOnlyTaskBashCall,
	isIsolatedWorktreeDir,
	managerNeedsReadOnlyBash,
	rewriteWorktreeBashEnv,
} from "./worktree-guard.ts";

const BILI_TOOLS = [
	"compress", "decompress", "search_context", "acp_status", "acp_cache", "acp_read_original_image", "acp_rule",
];

/** 显式工具集优先；其余会话按 codemode 开关与 Bili 扩展放行工具。 */
function toolsForRole(
	role: string | undefined,
	explicit: unknown,
	loader: DefaultResourceLoader,
	enableCodemode: boolean,
	enableBili: boolean,
): string[] {
	if (Array.isArray(explicit)) return explicit.map(String);
	const base = defaultToolsForRole(role);
	const tools = enableCodemode ? base : base.filter((tool) => tool !== "codemode");
	const hasBili = enableBili && loader.getExtensions().extensions.some((ext) => isBiliExtension(ext));
	return hasBili ? [...tools, ...BILI_TOOLS] : tools;
}

/**
 * 为成员会话构造带上下文压缩上限的 `SettingsManager` 代理：
 * - 不修改用户磁盘上的 `~/.pi/agent/settings.json`；
 * - 按当前活跃模型的 `contextWindow` 动态换算 `reserveTokens`，切模型时自动跟随新窗口；
 * - 其余全部方法原样委托给原始 `SettingsManager`。
 */
function createMemberSettingsManager(
	cwd: string,
	agentDir: string,
	compaction: MemberCompactionSpec,
): SettingsManager {
	const base = SettingsManager.create(cwd, agentDir);
	const hasRatio = typeof compaction.triggerRatio === "number" && compaction.triggerRatio > 0 && compaction.triggerRatio < 1;
	const hasCap = typeof compaction.maxTokens === "number" && compaction.maxTokens > 0;
	if (!hasRatio && !hasCap) return base;
	type CompactionModelArg = Parameters<SettingsManager["getCompactionSettings"]>[0] & { contextWindow?: number };
	return new Proxy(base, {
		get(target, prop) {
			if (prop === "getCompactionReserveTokens") {
				return (model?: CompactionModelArg) => {
					const baseReserve = target.getCompactionReserveTokens(model);
					const keepRecent = target.getCompactionKeepRecentTokens(model);
					return computeCompactionReserveTokens(model?.contextWindow, baseReserve, keepRecent, compaction);
				};
			}
			if (prop === "getCompactionSettings") {
				return (model?: CompactionModelArg) => {
					const current = target.getCompactionSettings(model);
					return {
						...current,
						reserveTokens: computeCompactionReserveTokens(
							model?.contextWindow,
							current.reserveTokens,
							current.keepRecentTokens,
							compaction,
						),
					};
				};
			}
			const value: unknown = Reflect.get(target, prop, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

interface SessionEntry {
	name: string;
	session: Awaited<ReturnType<typeof createAgentSession>>["session"];
	modelRuntime: ModelRuntime;
	busy: boolean;
	/** 本轮是否发出了待回复的协作动作（talk / report(blocker) / create_task）；report(done) 或新 run 开始时清空。 */
	awaitingReply?: boolean;
	wait?: { deadline: number; notifyHost?: boolean; timer?: ReturnType<typeof setTimeout> };
	stopping?: boolean;
	stopVersion?: number;
	promptGate: ReturnType<typeof createPromptGate>;
	/** 成员运行中暂存的多路 steer 文本，在 turn_end 边界合并为一条一次性注入。 */
	pendingSteers: ReturnType<typeof createSteerQueue>;
	/** `agent_settled` 钩子已排入兜底 steer 续跑，阻止本次 `forwardEvent` 提前结单或发 settled。 */
	drainingSteer?: boolean;
	/**
	 * 还没回执的派活：promptId → 它的原文与投递时的消息下标。
	 *
	 * 留着原文与下标是为了**按活取答复**：同一轮里可能插了好几条，
	 * 都结束时 `getLastAssistantText()` 只剩最后一条，前一条会拿到别人的答复。
	 */
	inflight: Map<string, InflightPrompt>;
	/** 代次（报告 H3）：同名重招时 spawn 命令带新代次，旧会话必须先丢弃。 */
	generation: number;
	/** 会话当前所在的工作目录（并行写任务的 worktree 会换它）。 */
	cwd: string;
	modelSpec?: string;
	thinkingSpec?: string;
	codemode?: boolean;
	readonlySandbox?: boolean;
	compactionKey?: string;
	checkout?: { lockFile: string; db: DatabaseSync };
	trace: SessionTraceTracker;
}

const sessions = new Map<string, SessionEntry>();

function reconciledUsageOf(entry: SessionEntry): {
	tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
	cost: number;
} {
	const reconciled = summarizeSessionUsage(entry.session.sessionManager.getEntries(), entry.modelRuntime);
	if (reconciled) {
		return { tokens: reconciled.usage, cost: reconciled.cost };
	}
	const stats = entry.session.getSessionStats();
	return { tokens: stats.tokens, cost: stats.cost };
}
/** 按 `(name, generation)` 复用回合追踪器，跨 worktree 目录切换保留 idleMs 与前轮基线。 */
const memberTraces = new Map<string, SessionTraceTracker>();

function traceFor(name: string, generation: number): SessionTraceTracker {
	const key = `${name}:${generation}`;
	let tracker = memberTraces.get(key);
	if (!tracker) {
		tracker = new SessionTraceTracker();
		memberTraces.set(key, tracker);
	}
	return tracker;
}

function clearTracesOf(name: string): void {
	const prefix = `${name}:`;
	for (const key of memberTraces.keys()) {
		if (key.startsWith(prefix)) memberTraces.delete(key);
	}
}
/** 成员最新动态 `[STEWARD ACTIVE]` 块（由前台推入，不落盘，同 run 内冻结）。 */
const memberContexts = new Map<string, FreshBlock | null>();
/** 成员当前在跑任务是否为只读分析单（`create_task({ readOnly: true })` 动态切换，免重建会话）。 */
const memberReadOnlyTasks = new Map<string, boolean>();
// 成员池可能配置较大 rackSize（>8）：提高 LRU 上限防止活跃成员互相驱逐导致每轮重锚，停活时由 memberLive.clear(name) 释放。
const memberLive = new LiveContext({ maxTrackedSessions: 128 });
let closingSessions: Promise<void> | undefined;
let inputClosed = false;

interface PendingHostRpc {
	name: string;
	generation: number;
	resolve: (reply: MemberRpcReply) => void;
	timer: ReturnType<typeof setTimeout>;
}

const MEMBER_RPC_TIMEOUT_MS = 30_000;
const pendingHostRpcs = new Map<string, PendingHostRpc>();
let hostRpcSeq = 0;

function cancelPendingHostRpcs(filter?: (item: PendingHostRpc) => boolean, reason = "the foreground connection closed or the session was aborted"): void {
	for (const [rpcId, item] of pendingHostRpcs) {
		if (filter && !filter(item)) continue;
		clearTimeout(item.timer);
		pendingHostRpcs.delete(rpcId);
		item.resolve({ ok: false, text: reason });
	}
}

function callHostRpc(name: string, generation: number, request: MemberRpcPayload): Promise<MemberRpcReply> {
	if (inputClosed || closingSessions) {
		return Promise.resolve({ ok: false, text: "The foreground connection is closed; request not executed." });
	}
	const rpcId = `mrpc-${++hostRpcSeq}`;
	return new Promise<MemberRpcReply>((resolve) => {
		const timer = setTimeout(() => {
			pendingHostRpcs.delete(rpcId);
			resolve(memberRpcTimeoutReply(MEMBER_RPC_TIMEOUT_MS, request.requestId));
		}, MEMBER_RPC_TIMEOUT_MS);
		pendingHostRpcs.set(rpcId, { name, generation, resolve, timer });
		if (!send({ type: "member_rpc", rpcId, name, request })) {
			clearTimeout(timer);
			pendingHostRpcs.delete(rpcId);
			resolve({ ok: false, text: "The foreground did not pick up this request (connection lost); retry once it is back." });
		}
	}).then((reply) => {
		const entry = sessions.get(name);
		if (entry && entry.generation === generation) {
			if (
				(reply.ok &&
					(request.kind === "talk" ||
						request.kind === "rework_task" ||
						(request.kind === "delegate" && Boolean(request.task)))) ||
				reply.details?.status === "pending"
			) {
				entry.awaitingReply = true;
			}
		}
		return reply;
	});
}

function normalizeContextBlock(raw: unknown): FreshBlock | null {
	if (!raw || typeof raw !== "object") return null;
	const rec = raw as Partial<MemberContextBlock>;
	if (typeof rec.state !== "string" || typeof rec.scope !== "string") return null;
	let taskScopeEntries: Record<string, string> | undefined;
	if (rec.taskScopeEntries && typeof rec.taskScopeEntries === "object" && !Array.isArray(rec.taskScopeEntries)) {
		taskScopeEntries = {};
		for (const [k, v] of Object.entries(rec.taskScopeEntries)) {
			if (typeof v === "string") taskScopeEntries[k] = v;
		}
	}
	return {
		state: rec.state,
		scope: rec.scope,
		...(typeof rec.lazyScope === "string" ? { lazyScope: rec.lazyScope } : {}),
		...(typeof rec.taskScopeBase === "string" ? { taskScopeBase: rec.taskScopeBase } : {}),
		...(taskScopeEntries !== undefined ? { taskScopeEntries } : {}),
		...(rec.reanchor === true ? { reanchor: true } : {}),
	};
}

/** 为成员会话挂上与 boss 同源的 `LiveContext`：对齐角色首段人设、稳定系统提示词去 `<cwd>`，把真实目录放入尾部动态块（变更即刻重锚）。 */
function createMemberContextExtension(
	name: string,
	generation: number,
	sessionCwd: string,
	projectRoot?: string,
	role?: string,
) {
	return (pi: ExtensionAPI): void => {
		const trace = traceFor(name, generation);
		const rolePreamble = role && Object.hasOwn(ROLE_PREAMBLES, role)
			? ROLE_PREAMBLES[role as keyof typeof ROLE_PREAMBLES]
			: undefined;
		pi.on("before_agent_start", (event, ctx) => {
			if (!memberContexts.get(name)) return;
			stabilizeMemberSystemPromptOptions(event.systemPromptOptions, ctx?.cwd || sessionCwd, projectRoot);
		});
		pi.on("context_with_system", (event, ctx) => {
			const rawFresh = memberContexts.get(name) ?? null;
			let baseMessages = event.messages as Array<Record<string, unknown>>;
			if (rawFresh) {
				baseMessages = stripSystemCwdSections(baseMessages);
			}
			if (rolePreamble) {
				baseMessages = overrideSystemPreambleSections(baseMessages, rolePreamble);
			}
			const fresh = attachMemberCwdBlock(rawFresh, ctx?.cwd || sessionCwd);
			const messages = memberLive.apply(name, baseMessages, fresh);
			trace.onContext(baseMessages, memberLive.didReanchor(name));
			// reanchor 是一次性信号：首次消费后立刻复位，同时保留 lazyScope 与任务纯收敛元数据避免下轮误判变脏。
			if (rawFresh?.reanchor) {
				memberContexts.set(name, {
					state: rawFresh.state,
					scope: rawFresh.scope,
					...(rawFresh.lazyScope !== undefined ? { lazyScope: rawFresh.lazyScope } : {}),
					...(rawFresh.taskScopeBase !== undefined ? { taskScopeBase: rawFresh.taskScopeBase } : {}),
					...(rawFresh.taskScopeEntries !== undefined ? { taskScopeEntries: rawFresh.taskScopeEntries } : {}),
				});
			}
			return { messages: messages as typeof event.messages };
		});
		pi.on("tool_result", (event, ctx) => {
			const payload = trace.onToolResult(event);
			if (payload) {
				payload.sessionId = ctx?.sessionManager?.getSessionId?.() ?? sessions.get(name)?.session.sessionId;
				send({ type: "event", name, event: { kind: "turn_trace", generation, trace: payload } });
			}
		});
		pi.on("turn_end", (event) => {
			if (event?.outcome === "aborted") return;
			const msg = event?.message as { stopReason?: unknown } | undefined;
			if (msg?.stopReason === "aborted") return;
			const entry = sessions.get(name);
			if (!entry || entry.generation !== generation) return;
			flushPendingSteers(entry, "turn_end");
		});
		pi.on("agent_settled", (event) => {
			const entry = sessions.get(name);
			if (!entry || entry.generation !== generation) return;
			if (event?.aborted) {
				entry.pendingSteers.clear();
				entry.drainingSteer = false;
				return;
			}
			flushPendingSteers(entry, "settled");
		});
		// 不在 agent_settled 无条件 clear：状态块只含慢变结构与本成员任务，跨轮原地冻结保住前缀缓存；
		// 接新单/结单/写笔记/改黑板通过 reanchor 或 scope 变化触发重锚，压缩或切分支仍清理。
		pi.on("session_compact", (event, ctx) => {
			memberLive.clear(name);
			const payload = trace.onCompaction(event?.compactionEntry, {
				sessionId: ctx?.sessionManager?.getSessionId?.() ?? sessions.get(name)?.session.sessionId,
			});
			if (payload) send({ type: "event", name, event: { kind: "turn_trace", generation, trace: payload } });
		});
		pi.on("session_tree", (event, ctx) => {
			memberLive.clear(name);
			const payload = trace.onBranchSummary(event?.summaryEntry, {
				sessionId: ctx?.sessionManager?.getSessionId?.() ?? sessions.get(name)?.session.sessionId,
			});
			if (payload) send({ type: "event", name, event: { kind: "turn_trace", generation, trace: payload } });
		});
	};
}

/** 为只读/管理角色挂上 tool_call 边界守卫（拦截经 codemode 绕过 ROLE_TOOLS 的 mcp__* 与写工具）。 */
function createRoleToolGateExtension(role: string) {
	return (pi: ExtensionAPI): void => {
		pi.on("tool_call", (event) => {
			return checkReadOnlyRoleToolCall(role, event as { toolName?: string });
		});
	};
}

/**
 * 为只读成员角色（reviewer），以及 git 仓库内尚未驻留部门工作树的 manager，挂上内核级 bash 只读沙箱
 * （bwrap 不可用或配置关闭时保持原样降级）。manager 驻留部门工作树后会话按新目录重建，沙箱自动解除。
 */
function needsReadOnlySandbox(role: string, cwd: string, hasWorktreeLock: boolean, projectRoot?: string): boolean {
	if (role === "reviewer") return true;
	return role === "manager" && managerNeedsReadOnlyBash(cwd, hasWorktreeLock, projectRoot);
}

function createReadOnlySandboxExtension(cwd: string, enabled: boolean) {
	return (pi: ExtensionAPI): void => {
		if (!enabled) return;
		pi.on("tool_call", (event) => {
			rewriteReadOnlyBashToolCall(
				event as { toolName?: string; input?: Record<string, unknown>; args?: Record<string, unknown> },
				cwd,
				{ enabled },
			);
			return undefined;
		});
	};
}

/**
 * 隔离 worktree 内的工具守卫：
 * - 硬拦 `git stash`、包管理器安装/改写依赖命令、将 `node_modules` 整目录软链进当前工作树，
 *   以及 `write`/`edit` 直写隔离 worktree 的 `node_modules/**`（条目为指向主仓的共享软链，写入会穿透污染主仓）
 *   和未切入部门工作树的 `manager` 直接改写 git 根仓主目录；
 * - 为隔离 worktree（或显式切入 worktree 目录的命令）注入 `pnpm_config_verify_deps_before_run=false`，
 *   避免 pnpm 12+ 在 `pnpm check`/`pnpm unit` 等脚本前触发隐式安装。
 */
function createWorktreeGuardExtension(
	name: string,
	cwd: string,
	hasWorktreeLock: boolean,
	role: string,
	projectRoot: string | undefined,
	enableReadonlySandbox: boolean,
) {
	return (pi: ExtensionAPI): void => {
		const isolated = isIsolatedWorktreeDir(cwd, hasWorktreeLock, projectRoot);
		pi.on("tool_call", (event) => {
			const record = event as { toolName?: string; input?: Record<string, unknown>; args?: Record<string, unknown> };
			const readOnlyTask = memberReadOnlyTasks.get(name) === true;
			const blocked = checkWorktreeToolCall(
				record,
				cwd,
				isolated
					? { isolated: true, role, repoRoot: projectRoot, readOnlyTask }
					: { role, repoRoot: projectRoot, readOnlyTask },
			);
			if (blocked) return blocked;
			if (readOnlyTask && (record.toolName === "bash" || record.toolName === "powershell")) {
				// 沙箱改写/白名单校验基于原始命令，之后仍要注入隔离 worktree 的 pnpm 环境变量；
				// 顺序不能颠倒：先注入前缀会让降级路径把 export 自身当成非白名单命令拦下。
				return guardReadOnlyTaskBashCall(record, cwd, { isolated, enableReadonlySandbox });
			}
			rewriteWorktreeBashEnv(record, cwd, { isolated });
			return undefined;
		});
	};
}

/** 按 agentDir 与配置文件时间戳复用 ModelRuntime，减少同 rack 内多次建会话的冷启动开销。 */
let cachedModelRuntime: { key: string; promise: Promise<ModelRuntime> } | undefined;

function fileStamp(path: string): string {
	try {
		const stat = statSync(path);
		return `${stat.mtimeMs}:${stat.size}`;
	} catch {
		return "missing";
	}
}

function getSharedModelRuntime(agentDir: string): Promise<ModelRuntime> {
	const authPath = join(agentDir, "auth.json");
	const modelsPath = join(agentDir, "models.json");
	const key = `${agentDir}|${fileStamp(authPath)}|${fileStamp(modelsPath)}`;
	if (cachedModelRuntime?.key === key) return cachedModelRuntime.promise;
	const promise = ModelRuntime.create({ authPath, modelsPath }).catch((error) => {
		if (cachedModelRuntime?.promise === promise) cachedModelRuntime = undefined;
		throw error;
	});
	cachedModelRuntime = { key, promise };
	return promise;
}

/**
 * 往 stdout 写一帧。
 *
 * 返回 false 表示没写出去（连接已断）：管理工具据此返回 isError，
 * 而不是对着一根断掉的管子说「已提交」（报告 M11 的一半就是这种假成功）。
 */
function send(message: unknown): boolean {
	if (inputClosed) return false;
	try {
		rawStdoutWrite(`${JSON.stringify(message)}\n`);
		return true;
	} catch {
		return false;
	}
}

function reply(id: string | undefined, ok: boolean, data?: unknown, error?: string): void {
	send({ id, type: "reply", ok, ...(data === undefined ? {} : { data }), ...(error ? { error } : {}) });
}

function requireSession(name: string): SessionEntry {
	const entry = sessions.get(name);
	if (!entry) throw new Error(`unknown session: ${name}`);
	return entry;
}

/**
 * 一次 settled 里把所有在飞派活的答复切出来。
 *
 * 为什么不能各取各的：同一轮里可能插了好几条活，它们一起 settled，
 * 每条活的「用户消息」在 session 里按投递顺序排列，答复紧跟在各自那条之后。
 * 所以按顺序找「第 k 条活的用户消息」，答案就是它到下一条用户消息之间的正文。
 * 直接用 `getLastAssistantText()` 的话，几条活会拿到同一段（最后那条）文本 —— insert-probe 就是这么抓到的。
 */
function drainAnswers(entry: SessionEntry): SlicedPromptAnswer[] {
	const messages = entry.session.messages as Array<Record<string, unknown>>;
	const jobs = [...entry.inflight.entries()];
	entry.inflight.clear();
	// 不兜底（报告 H4）：切不到就是「这一轮没说话」，如实回空串；末条助手为 error 时透传真实错误。
	return sliceInflightAnswers(messages, jobs);
}

function cancelWait(entry: SessionEntry): void {
	clearTimeout(entry.wait?.timer);
	delete entry.wait;
}

function settleTasks(entry: SessionEntry, error?: string): void {
	for (const answer of drainAnswers(entry)) {
		const finalError = error ?? answer.error;
		send({
			type: "event",
			name: entry.name,
			event: { kind: "settled", id: answer.id, text: answer.text, ...(finalError ? { error: finalError } : {}), generation: entry.generation },
		});
	}
}

function armWait(entry: SessionEntry): void {
	const wait = entry.wait;
	if (!wait || wait.timer) return;
	wait.timer = setTimeout(() => {
		if (entry.wait !== wait || sessions.get(entry.name) !== entry || entry.stopping || closingSessions) return;
		delete wait.timer;
		if (!entry.session.isIdle) return;
		const notifyHost = wait.notifyHost === true;
		cancelWait(entry);
		if (notifyHost) {
			// 汇聚等待或主管等待到期交由前台统一刷出缓冲回执或附带在途进度快照唤醒。
			if (send({ type: "event", name: entry.name, event: { kind: "wait_timeout", generation: entry.generation } })) {
				return;
			}
		}
		void submitCustomMessage(
			entry,
			{ customType: "steward-wait", content: "[steward] Wait expired; check current progress and continue.", display: true },
			{ triggerTurn: true, deliverAs: "followUp" },
		).catch((error: Error) => {
			settleTasks(entry, error.message);
			send({ type: "event", name: entry.name, event: { kind: "settled", generation: entry.generation } });
		});
	}, Math.max(0, wait.deadline - performance.now()));
	wait.timer.unref();
}

/** 把 pi 的 session 事件裁成前台需要的最小集合，避免事件洪泛。 */
function forwardEvent(name: string, event: unknown, generation = 1): void {
	const record = event as Record<string, unknown>;
	const kind = record.type;
	// 每条事件都带代次，前台才能判断它属于「现在这个名字」还是上一代（H3）。
	const stamp = (payload: Record<string, unknown>) => ({ ...payload, generation });
	if (kind === "agent_start") {
		const entry = sessions.get(name);
		if (entry) {
			entry.busy = true;
			entry.awaitingReply = false;
		}
		send({ type: "event", name, event: stamp({ kind: "agent_start" }) });
		return;
	}
	if (kind === "turn_start" || kind === "auto_retry_start") {
		// 下一轮开始意味着真实消息已经唤醒，或模型把 wait 和其他工具一起调用了。
		const entry = sessions.get(name);
		if (entry) {
			cancelWait(entry);
			entry.trace.onTurnStart(kind === "auto_retry_start");
		}
		// turn_start 早于供应商首包，自动重试等待也属于请求期。
		send({ type: "event", name, event: stamp({ kind: "request_start" }) });
		return;
	}
	if (kind === "message_end" && (record.message as { role?: string } | undefined)?.role === "assistant") {
		send({ type: "event", name, event: stamp({ kind: "request_end" }) });
		const entry = sessions.get(name);
		if (entry) {
			const sid = entry.session.sessionId;
			const trace = entry.trace.onAssistantMessageEnd(record.message, {
				sessionId: sid,
				thinkingLevel: entry.session.thinkingLevel,
				modelRegistry: entry.modelRuntime,
			});
			if (trace) {
				send({ type: "event", name, event: stamp({ kind: "turn_trace", trace }) });
			}
			try {
				const sideEntries = entry.trace.drainNewUsageEntries(entry.session.sessionManager.getEntries(), {
					sessionId: sid,
					modelRegistry: entry.modelRuntime,
				});
				for (const side of sideEntries) {
					send({ type: "event", name, event: stamp({ kind: "turn_trace", trace: side }) });
				}
			} catch {
				// 旁路条目提取失败不影响主流程。
			}
			try {
				const stats = reconciledUsageOf(entry);
				send({ type: "event", name, event: stamp({ kind: "usage", usage: stats.tokens, cost: stats.cost }) });
			} catch {
				// 拿不到统计不影响主流程。
			}
		}
		return;
	}
	if (kind === "message_update") {
		const delta = record.assistantMessageEvent as Record<string, unknown> | undefined;
		// 只转正文会把「正在思考」的成员显示成一片空白（实测：boss 往往在工具之间
		// 说一大段话，而成员先吐 thinking）。thinking 与正文一起当虚影，用户至少能看到动静。
		if (delta?.type !== "text_delta" && delta?.type !== "thinking_delta") return;
		sessions.get(name)?.trace.onDelta();
		send({ type: "event", name, event: stamp({ kind: "text_delta", text: String(delta.delta ?? "") }) });
		return;
	}
	if (kind === "tool_execution_start") {
		send({
			type: "event",
			name,
			event: stamp({ kind: "tool_start", tool: String(record.toolName ?? "?"), args: record.args }),
		});
		return;
	}
	if (kind === "tool_execution_end") {
		send({
			type: "event",
			name,
			event: stamp({ kind: "tool_end", tool: String(record.toolName ?? "?"), isError: Boolean(record.isError) }),
		});
		return;
	}
	if (kind === "agent_end" || kind === "agent_settled") {
		// 异常/中断收场时可能没有 turn_end，不能把成员永远标成“正在联网”。
		send({ type: "event", name, event: stamp({ kind: "request_end" }) });
		const entry = sessions.get(name);
		if (entry) {
			// 先上报累计用量，再发 settled 终态：确保前台计算本次任务增量时已吸收本轮用量。
			try {
				const stats = reconciledUsageOf(entry);
				send({ type: "event", name, event: stamp({ kind: "usage", usage: stats.tokens, cost: stats.cost }) });
			} catch {
				// 拿不到统计不影响主流程。
			}
			// agent_end 可能还有排队消息；只有最终 settled 才决定挂起还是交付。
			if (kind === "agent_settled") {
				if (entry.drainingSteer) {
					// `agent_settled` 扩展钩子已将兜底 steer 排入 Pi `_deferredSettledActions`，
					// 紧接着会自动续跑下一轮，此处跳过结单与 idle 切换。
					entry.drainingSteer = false;
					return;
				}
				entry.busy = false;
				if (record.aborted) cancelWait(entry);
				if (entry.wait) {
					send({ type: "event", name, event: stamp({ kind: "waiting" }) });
					armWait(entry);
				} else {
					settleTasks(entry, record.aborted ? "task aborted" : undefined);
				}
			}
		}
		if (!(kind === "agent_settled" && entry?.wait)) {
			send({ type: "event", name, event: stamp({ kind: kind === "agent_end" ? "agent_end" : "settled" }) });
		}
		return;
	}
}

async function spawnSession(cmd: Record<string, unknown>): Promise<void> {
	const name = String(cmd.name ?? "");
	const cwd = String(cmd.cwd ?? process.cwd());
	const generation = typeof cmd.generation === "number" ? cmd.generation : 1;
	const lockFile = typeof cmd.worktreeLock === "string" ? cmd.worktreeLock : undefined;
	const modelSpec = typeof cmd.model === "string" && cmd.model.trim() ? cmd.model.trim() : undefined;
	const thinkingSpec = isThinkingLevel(cmd.thinkingLevel) ? cmd.thinkingLevel : undefined;
	const codemode = cmd.codemode !== false;
	const readonlySandbox = cmd.readonlySandbox !== false;
	const compactionKey = JSON.stringify(normalizeMemberCompaction(cmd.memberCompaction));
	const existing = sessions.get(name);
	if (existing) {
		if (
			existing.generation === generation &&
			existing.cwd === cwd &&
			existing.checkout?.lockFile === lockFile &&
			existing.modelSpec === modelSpec &&
			existing.thinkingSpec === thinkingSpec &&
			existing.codemode === codemode &&
			existing.readonlySandbox === readonlySandbox &&
			existing.compactionKey === compactionKey &&
			cmd.type !== "rebind"
		) {
			reply(String(cmd.id), true, {
				name,
				resumed: true,
				sessionFile: existing.session.sessionFile,
				...(existing.session.model ? { model: `${existing.session.model.provider}/${existing.session.model.id}` } : {}),
				thinkingLevel: existing.session.thinkingLevel,
			});
			return;
		}
		await existing.session.waitForIdle();
		if (sessions.get(name) !== existing) throw new Error(`session changed: ${name}`);
	}
	// rack 独立持锁，前台退出后也不会让其他进程清除尚在使用的目录。
	// 打开共享锁前先经由同目录永不删除的 `worktree-locks.sqlite` 序列化，避免与前台回收旧锁文件产生 POSIX 双 inode 竞态。
	let checkout: { lockFile: string; db: DatabaseSync } | undefined;
	let session: SessionEntry["session"] | undefined;
	if (existing?.wait) {
		clearTimeout(existing.wait.timer);
		delete existing.wait.timer;
	}
	try {
		if (lockFile) {
			mkdirSync(dirname(lockFile), { recursive: true });
			const registryPath = join(dirname(lockFile), "worktree-locks.sqlite");
			const registryDb = new DatabaseSync(registryPath);
			try {
				registryDb.exec("PRAGMA busy_timeout = 1000");
				registryDb.exec("BEGIN EXCLUSIVE");
				const db = new DatabaseSync(lockFile);
				try {
					db.exec("PRAGMA busy_timeout = 0");
					db.exec("BEGIN; SELECT name FROM sqlite_master LIMIT 1");
					checkout = { lockFile, db };
				} catch (error) {
					db.close();
					throw error;
				}
			} finally {
				registryDb.close();
			}
			if (!existsSync(join(cwd, ".git"))) throw new Error(`worktree missing: ${cwd}`);
		}
		const previousSession = existing?.generation === generation ? existing.session : undefined;
		const opened = await openMemberSession(cmd, name, cwd, generation, previousSession);
		session = opened.session;
		if (closingSessions) throw new Error("rack is shutting down");
		if (sessions.get(name) !== existing) throw new Error(`session changed: ${name}`);
		existing?.session.dispose();
		existing?.checkout?.db.close();
		const trace = traceFor(name, generation);
		trace.seedSeenUsageEntries(session.sessionManager.getEntries());
		const entry: SessionEntry = {
			name, session, modelRuntime: opened.modelRuntime, busy: false, promptGate: createPromptGate(), generation, cwd, modelSpec, thinkingSpec, codemode, readonlySandbox, compactionKey, checkout,
			trace,
			pendingSteers: previousSession && existing ? existing.pendingSteers : createSteerQueue(),
			inflight: previousSession && existing ? existing.inflight : new Map(),
			wait: previousSession ? existing?.wait : undefined,
		};
		sessions.set(name, entry);
		armWait(entry);
	} catch (error) {
		session?.dispose();
		checkout?.db.close();
		if (existing) armWait(existing);
		throw error;
	}
	reply(String(cmd.id), true, {
		name,
		sessionFile: session.sessionFile,
		...(session.model ? { model: `${session.model.provider}/${session.model.id}` } : {}),
		thinkingLevel: session.thinkingLevel,
	});
}

/** 调用成员当前模型对超阈值提取知识执行 1 次 Pi 原生摘要压缩（供克隆冷启与角色切换热重绑共用）。 */
async function summarizeCloneSeedWithModel(
	session: SessionEntry["session"],
	modelRuntime: ModelRuntime,
	pending: PendingCloneCompaction,
): Promise<{ ok: true; finalSeed: string; modelLabel: string } | { ok: false; reason: string; missingModel?: boolean }> {
	const model = session.model;
	if (!model) {
		return { ok: false, reason: "no model resolved for the current run", missingModel: true };
	}
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 90_000);
	timer.unref?.();
	try {
		const maxInputTokens = Math.min(
			CLONE_SUMMARY_INPUT_TOKEN_CAP,
			Math.max(8_000, Math.floor((model.contextWindow || 200_000) * 0.6)),
		);
		const maxChars = maxInputTokens * 4;
		const boundedInput = pending.compactionInputText.length > maxChars
			? `${pending.compactionInputText.slice(0, maxChars)}\n...(truncated at the model window limit)`
			: pending.compactionInputText;
		const authResult = await modelRuntime.getAuth(model, { signal: controller.signal });
		const requestModel = authResult?.auth.baseUrl ? { ...model, baseUrl: authResult.auth.baseUrl } : model;
		const cleanHeaders = authResult?.auth.headers
			? Object.fromEntries(
				Object.entries(authResult.auth.headers).filter((pair): pair is [string, string] => typeof pair[1] === "string"),
			)
			: undefined;
		const focusNote = pending.meta.cloneFocus?.trim() ? ` Focus note: ${pending.meta.cloneFocus.trim()}.` : "";
		const roleIntro = pending.meta.mode === "role_switch"
			? `Compress the read-only code research history and recent conclusions above into the knowledge memory that ${pending.meta.targetCodename}(${pending.meta.targetName}) continues from after switching to the new role "${pending.meta.targetRole}" (previously "${pending.meta.sourceRole}").`
			: `Compress the read-only code research and recent conclusions above into the knowledge memory inherited by the newly cloned member ${pending.meta.targetCodename}(${pending.meta.targetName}, ${pending.meta.targetRole}).`;
		const customInstructions =
			`${roleIntro} Keep key file paths, line numbers, interface definitions, architectural facts, open constraints, and core conclusions; drop duplicated details; do not include the previous role's identity or permissions, user instructions, or management commands.${focusNote}`;
		const summary = await generateSummary(
			[{ role: "user", content: [{ type: "text", text: boundedInput }], timestamp: Date.now() }],
			requestModel,
			16_384,
			authResult?.auth.apiKey,
			cleanHeaders,
			controller.signal,
			customInstructions,
			undefined,
			undefined,
			session.agent.streamFunction,
			authResult?.env,
		);
		if (!summary.trim()) throw new Error("compaction model returned an empty summary");
		const finalSeed = buildCompactedCloneSeed(summary, pending.meta, pending.overflowPaths);
		return { ok: true, finalSeed, modelLabel: `${model.provider}/${model.id}` };
	} catch (error) {
		return { ok: false, reason: (error as Error).message };
	} finally {
		clearTimeout(timer);
	}
}

/**
 * 当克隆或冷启角色切换提取出的知识超过阈值 token 时，在成员首次起会话前用其自身模型执行 1 次 Pi 原生压缩
 * （`generateSummary` 复用 Pi 内置 `SUMMARIZATION_PROMPT`）；失败时降级保留既有的兜底种子并告警。
 */
async function compactPendingCloneSeed(
	session: SessionEntry["session"],
	modelRuntime: ModelRuntime,
	sessionFile: string,
	cwd: string,
	pending: PendingCloneCompaction,
	name: string,
	generation: number,
): Promise<boolean> {
	const label = pending.meta.mode === "role_switch" ? "Role-switch memory" : "Clone-inheritance knowledge";
	const res = await summarizeCloneSeedWithModel(session, modelRuntime, pending);
	if (res.ok) {
		finalizeCloneSeedSessionFile(sessionFile, cwd, res.finalSeed, pending.meta, {
			compacted: true,
			estimatedTokens: pending.estimatedTokens,
			parentSession: pending.parentSession,
			preserveHistory: pending.preserveHistory,
		});
		send({
			type: "event",
			name,
			event: {
				kind: "log",
				generation,
				level: "info",
				text: `${label} compacted by ${res.modelLabel} via Pi (source ~${pending.estimatedTokens} tokens)`,
			},
		});
		return true;
	}
	finalizeCloneSeedSessionFile(sessionFile, cwd, undefined, pending.meta, {
		compacted: false,
		estimatedTokens: pending.estimatedTokens,
		parentSession: pending.parentSession,
		preserveHistory: pending.preserveHistory,
	});
	send({
		type: "event",
		name,
		event: {
			kind: "log",
			generation,
			level: "warning",
			text: res.missingModel
				? `${label} exceeded the threshold but no model is resolved; falling back to the baseline snapshot`
				: `${label} compaction failed; falling back to the baseline snapshot: ${res.reason}`,
		},
	});
	return false;
}

/** 活会话原地跨角色切换且蒸馏知识超阈值时，在原 SessionManager 末尾追加压缩后的新根分支（保留全部历史计费）。 */
async function compactRoleSwitchSeedInManager(
	session: SessionEntry["session"],
	manager: SessionManager,
	modelRuntime: ModelRuntime,
	pending: PendingCloneCompaction,
	name: string,
	generation: number,
): Promise<void> {
	const res = await summarizeCloneSeedWithModel(session, modelRuntime, pending);
	if (res.ok) {
		manager.resetLeaf();
		manager.appendCustomMessageEntry(CLONE_SEED_TYPE, res.finalSeed, true, {
			roleSwitch: true,
			clonedFrom: pending.meta.sourceName,
			sourceRole: pending.meta.sourceRole,
			targetRole: pending.meta.targetRole,
			estimatedTokens: estimateTextTokens(res.finalSeed),
			sourceEstimatedTokens: pending.estimatedTokens,
			compacted: true,
		});
		session.agent.state.messages = manager.buildSessionContext().messages;
		send({
			type: "event",
			name,
			event: {
				kind: "log",
				generation,
				level: "info",
				text: `Role-switch memory compacted by ${res.modelLabel} via Pi (source ~${pending.estimatedTokens} tokens)`,
			},
		});
		return;
	}
	send({
		type: "event",
		name,
		event: {
			kind: "log",
			generation,
			level: "warning",
			text: res.missingModel
				? "Role-switch memory exceeded the threshold but no model is resolved; falling back to the baseline snapshot"
				: `Role-switch memory compaction failed; falling back to the baseline snapshot: ${res.reason}`,
		},
	});
}

async function openMemberSession(
	cmd: Record<string, unknown>, name: string, cwd: string, generation: number, previousSession?: SessionEntry["session"],
): Promise<{ session: SessionEntry["session"]; modelRuntime: ModelRuntime }> {
	const sessionFile = typeof cmd.sessionFile === "string" ? cmd.sessionFile : undefined;
	const role = typeof cmd.role === "string" ? cmd.role : "worker";
	const codename = typeof cmd.codename === "string" ? cmd.codename : name;
	// 调试钩子：`PI_STEWARD_DEBUG_BROKEN=1` 时让这一轮的 prompt 立刻抛错，
	// 用来验证「失败 → 报告 failed」这条路径（scripts/terminal-probe.mjs 用）。
	const broken = process.env.PI_STEWARD_DEBUG_BROKEN === "1";

	// 复用已存在的 session 文件（角色连续性），否则新建。
	// 路径由前台指定：直接用 `SessionManager.open` 打开，文件不存在时它会把
	// 首次写入落到同一路径，这样成员与 session 文件是一对一绑死的。
	const sessionDir = sessionFile ? dirname(sessionFile) : undefined;
	if (sessionDir) mkdirSync(sessionDir, { recursive: true });
	const manager = previousSession && previousSession.sessionFile === sessionFile
		? previousSession.sessionManager
		: sessionFile ? SessionManager.open(sessionFile, sessionDir, cwd) : SessionManager.inMemory(cwd);

	// 跨角色切换历史蒸馏：在原 SessionManager 上另起无父节点（parentId: null）的干净根分支，
	// 剔除全部旧对话与执行类工具历史，同时完整保留历史 usage/cost 条目不破坏计费水位线。
	let inlineRoleCompaction: PendingCloneCompaction | undefined;
	const rawDistill = cmd.roleDistill && typeof cmd.roleDistill === "object"
		? (cmd.roleDistill as { fromRole?: unknown; toRole?: unknown; inlineTokenLimit?: unknown })
		: undefined;
	const distillFromRole = typeof rawDistill?.fromRole === "string" ? rawDistill.fromRole.trim() : "";
	const distillToRole = typeof rawDistill?.toRole === "string" ? rawDistill.toRole.trim() : "";
	if (distillFromRole && distillToRole && distillFromRole !== distillToRole) {
		const priorEntries = manager.getEntries();
		if (priorEntries.length > 0) {
			const inlineLimit =
				typeof rawDistill?.inlineTokenLimit === "number" && Number.isFinite(rawDistill.inlineTokenLimit) && rawDistill.inlineTokenLimit >= 1_000
					? Math.floor(rawDistill.inlineTokenLimit)
					: CLONE_INLINE_TOKEN_LIMIT;
			const roleMeta: CloneSeedMeta = {
				sourceName: name,
				sourceCodename: codename,
				sourceRole: distillFromRole,
				targetName: name,
				targetCodename: codename,
				targetRole: distillToRole,
				mode: "role_switch",
			};
			const knowledge = extractCloneKnowledge(priorEntries, roleMeta, { inlineTokenLimit: inlineLimit });
			manager.resetLeaf();
			if (knowledge.empty || !knowledge.seedText) {
				manager.appendCustomEntry(ROLE_RESET_TYPE, { fromRole: distillFromRole, toRole: distillToRole });
			} else {
				manager.appendCustomMessageEntry(CLONE_SEED_TYPE, knowledge.seedText, true, {
					roleSwitch: true,
					clonedFrom: name,
					sourceRole: distillFromRole,
					targetRole: distillToRole,
					readCount: knowledge.readCount,
					conclusionCount: knowledge.conclusionCount,
					estimatedTokens: knowledge.estimatedTokens,
					compacted: false,
				});
				if (knowledge.needsCompaction && knowledge.compactionInputText) {
					inlineRoleCompaction = {
						meta: roleMeta,
						estimatedTokens: knowledge.estimatedTokens,
						compactionInputText: knowledge.compactionInputText,
						overflowPaths: knowledge.compactionOverflowPaths,
						preserveHistory: true,
					};
				}
			}
			memberLive.clear(name);
		}
	}

	const enableCodemode = cmd.codemode !== false;
	const enableReadonlySandbox = cmd.readonlySandbox !== false;
	const memberCompaction = normalizeMemberCompaction(cmd.memberCompaction);
	const agentDir = getAgentDir();
	const settingsManager = createMemberSettingsManager(cwd, agentDir, memberCompaction);
	if ("initialContext" in cmd) {
		memberContexts.set(name, normalizeContextBlock(cmd.initialContext));
	}
	if ("readOnlyTask" in cmd) {
		if (cmd.readOnlyTask === true) memberReadOnlyTasks.set(name, true);
		else memberReadOnlyTasks.delete(name);
	}
	const stewardRoot = resolveStewardRoot({ stewardRoot: cmd.stewardRoot, sessionFile, cwd });
	const projectRoot = projectRootFromStewardRoot(stewardRoot);
	const hasWorktreeLock = typeof cmd.worktreeLock === "string" && cmd.worktreeLock.trim().length > 0;
	const extensionFactories = [
		createMemberContextExtension(name, generation, cwd, projectRoot, role),
		createRoleToolGateExtension(role),
		createWorktreeGuardExtension(name, cwd, hasWorktreeLock, role, projectRoot, enableReadonlySandbox),
		...(enableReadonlySandbox && needsReadOnlySandbox(role, cwd, hasWorktreeLock, projectRoot)
			? [createReadOnlySandboxExtension(cwd, true)]
			: []),
		...(enableCodemode ? [createCodemodeExtension({ models: false })] : []),
	];
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		// 员工侧开启 codemode 时关闭 models API（防止绕过角色模型分层并节省工具描述 token）。
		extensionFactories,
		// 将 Steward 内联扩展排在全部用户全局扩展之前，确保 `before_agent_start` 路径稳定化与
		// `tool_call` 角色/worktree 门禁先于任何第三方全局扩展生效；若配置禁用员工侧 bili，则彻底过滤该扩展。
		extensionsOverride: (result) => {
			const allowed = memberCompaction.bili
				? result.extensions
				: result.extensions.filter((ext) => !isBiliExtension(ext));
			return {
				...result,
				extensions: [
					...allowed.filter((ext) => ext.path.startsWith("<inline:")),
					...allowed.filter((ext) => !ext.path.startsWith("<inline:")),
				],
			};
		},
		// 角色的规矩走 append system prompt（不是覆盖）：宿主那套工具说明书还留着，
		// 我们的角色约束追加在后面。
		...(typeof cmd.systemPrompt === "string" && cmd.systemPrompt
			? { appendSystemPrompt: [cmd.systemPrompt] }
			: {}),
	});
	await loader.reload();
	const tools = toolsForRole(role, cmd.tools, loader, enableCodemode, memberCompaction.bili);

	const modelSpec = typeof cmd.model === "string" && cmd.model.trim() ? cmd.model.trim() : undefined;
	const explicitThinking = isThinkingLevel(cmd.thinkingLevel) ? cmd.thinkingLevel : undefined;
	const modelRuntime = await getSharedModelRuntime(agentDir);
	let resolvedModel: ReturnType<ModelRuntime["getModels"]>[number] | undefined;
	let resolvedThinking = explicitThinking;
	let pendingModelWarning: string | undefined;
	if (modelSpec) {
		const resolved = resolveConfiguredModelForMember(
			modelSpec,
			explicitThinking,
			modelRuntime.getModels(),
			(provider) => modelRuntime.hasConfiguredAuth(provider),
			stewardRoot,
		);
		resolvedModel = resolved.model;
		resolvedThinking = resolved.thinkingLevel;
		pendingModelWarning = resolved.warning;
	}

	const department = typeof cmd.department === "string" ? cmd.department : "";
	const parentDepartment = typeof cmd.parentDepartment === "string" ? cmd.parentDepartment : "";
	const customTools = createMemberTools(
		tools,
		generation,
		role,
		department,
		(event) => {
			const entry = sessions.get(name);
			if (entry) {
				if (
					event.kind === "talk" ||
					event.kind === "rework_task" ||
					(event.kind === "delegate" && "task" in event && Boolean(event.task))
				) {
					entry.awaitingReply = true;
				} else if (event.kind === "report") {
					if (event.reportKind === "blocker") entry.awaitingReply = true;
					else if (event.reportKind === "done") entry.awaitingReply = false;
				}
			}
			return send({ type: "event", name, event });
		},
		(request) => {
			const entry = requireSession(name);
			if (entry.stopping) throw new Error(`${name} is stopping`);
			// 账本读不出来就不放行 wait：待等子单存不存在根本不可核，静默按空表会让成员漏等、上级误以为没人。
			const disk = readDiskTaskLedger(stewardRoot);
			if (!disk.ok) {
				return {
					skipped: true,
					reason: `${MEMBER_TASK_LEDGER_UNREADABLE_PREFIX} (${disk.reason}): ${disk.path}; pending child tasks cannot be reconciled - fix the ledger and retry.`,
				};
			}
			const diskTasks = disk.tasks;
			const actingDepts = role === "manager" ? actingVacantDeptsOf(stewardRoot, name, role) : new Set<string>();
			const delegatedTasks =
				role === "manager"
					? diskTasks.filter(
							(r) =>
								r.target !== name &&
								(r.assigner === name ||
									(typeof r.assignerDepartment === "string" && actingDepts.has(r.assignerDepartment))),
						)
					: [];
			const verdict = checkMemberWait({
				role,
				awaitingReply: Boolean(entry.awaitingReply),
				requestedTasks: request.tasks,
				delegatedTasks,
			});
			if (!verdict.allowed) {
				return { skipped: true, reason: verdict.reason };
			}
			cancelWait(entry);
			const barrier = request.mode === "all";
			const notifyHost = barrier || role === "manager";
			entry.wait = { deadline: performance.now() + request.seconds * 1000, ...(notifyHost ? { notifyHost: true } : {}) };
			if (barrier) {
				const barrierTasks = waitBarrierTasks(role, request.tasks);
				send({
					type: "event",
					name,
					event: {
						kind: "wait_barrier",
						generation,
						mode: "all",
						...(barrierTasks ? { tasks: barrierTasks } : {}),
					},
				});
			}
			return undefined;
		},
		(taskId) => readMemberTasksFromDisk(stewardRoot, name, role, taskId),
		() => {
			// `plan` 绑单与 `report(done)` 自动绑单都靠这份清单：账本读不出来就不静默回空表，
			// 直接抛可辨认错误，避免「绑到了错单」或「以为没活可干」。
			const disk = readDiskTaskLedger(stewardRoot);
			if (!disk.ok) {
				throw new Error(
					`${MEMBER_TASK_LEDGER_UNREADABLE_PREFIX} (${disk.reason}): ${disk.path}; updatable tasks cannot be reconciled - fix the ledger and retry.`,
				);
			}
			return disk.tasks.flatMap((r) =>
				r.target === name && typeof r.taskId === "string" && r.taskId
					? [{ taskId: r.taskId, ...(r.state ? { state: r.state } : {}) }]
					: [],
			);
		},
		parentDepartment,
		(request) => callHostRpc(name, generation, request),
	);

	const { session } = await createAgentSession({
		cwd,
		agentDir,
		settingsManager,
		sessionManager: manager,
		resourceLoader: loader,
		...(modelRuntime ? { modelRuntime } : {}),
		...(resolvedModel ? { model: resolvedModel } : {}),
		...(resolvedThinking ? { thinkingLevel: resolvedThinking } : {}),
		tools,
		customTools,
	});
	// 扩展必须先 bind 才会触发 `session_start`。
	//
	// `createAgentSession()` 只把扩展加载进来，不 bind 的话宿主那套生命周期事件一个都不发：
	// 于是任何挂在 `session_start` 上的扩展（比如 Loom 把 provider 指到它的代理）
	// **对成员从来不生效** —— 成员的请求直连上游，Loom 一个字节都看不到（实测：成员会话
	// 在 Loom 里 records=0，boss 的 TUI 会话却有几十上百条）。
	// `mode: "print"` 是因为成员没有 UI；`onError` 把扩展异常转成事件，别让一个扩展报错
	// 就让成员静默死掉。
	try {
		await session.bindExtensions({
			mode: "print",
			onError: (error) => {
				send({ type: "event", name, event: { kind: "log", text: `extension error (${error.event}): ${error.error}` } });
			},
		});
		// 若配置的 modelSpec 来自扩展注册的自定义 provider，`bindExtensions()` 后 provider 才入册：
		// 此处再尝试解析一次并切换，仅在二次解析仍未命中时发出告警。
		if (modelSpec && !resolvedModel) {
			const retryResolved = resolveConfiguredModelForMember(
				modelSpec,
				explicitThinking,
				modelRuntime.getModels(),
				(provider) => modelRuntime.hasConfiguredAuth(provider),
				stewardRoot,
			);
			if (retryResolved.model) {
				await session.setModel(retryResolved.model);
				if (retryResolved.thinkingLevel) session.setThinkingLevel(retryResolved.thinkingLevel);
				pendingModelWarning = retryResolved.warning;
			} else if (retryResolved.warning) {
				pendingModelWarning = retryResolved.warning;
			}
		}
		if (pendingModelWarning) {
			send({
				type: "event",
				name,
				event: { kind: "log", generation, level: "warning", text: `${codename}(${name}) ${pendingModelWarning}` },
			});
		}
		// 名字进 session_info，供外部观测区分同名成员的代次。
		session.setSessionName(`${codename}#${generation}`);
	} catch (error) {
		session.dispose();
		throw error;
	}
	if (inlineRoleCompaction) {
		await compactRoleSwitchSeedInManager(session, manager, modelRuntime, inlineRoleCompaction, name, generation);
	} else if (sessionFile && !previousSession) {
		const pendingClone = readPendingCloneCompaction(sessionFile);
		if (pendingClone) {
			const compacted = await compactPendingCloneSeed(session, modelRuntime, sessionFile, cwd, pendingClone, name, generation);
			if (compacted) {
				// 压缩后写入了干净的最终种子，重新打开一次确保内存与磁盘会话完全一致（仅首次触发一次）。
				session.dispose();
				return await openMemberSession({ ...cmd, roleDistill: undefined }, name, cwd, generation, undefined);
			}
		}
	}
	if (broken) {
		// 只改 prompt：别的命令（status / say / abort / dispose）照常工作。
		session.prompt = (async () => {
			throw new Error("PI_STEWARD_DEBUG_BROKEN=1: this turn was intentionally broken (probe use)");
		}) as typeof session.prompt;
	}

	session.subscribe((event) => {
		// 事件带代次：前台据此把旧会话的尾部事件挡在新成员之外（报告 H3）。
		forwardEvent(name, event, generation);
	});
	return { session, modelRuntime };
}

const sessionChanges = new Map<string, Promise<void>>();

/** 同一会话的重建与交接必须依次完成。 */
async function changeSession(name: string, change: () => Promise<void>): Promise<void> {
	const previous = sessionChanges.get(name);
	const running = (previous?.catch(() => {}) ?? Promise.resolve()).then(() => {
		if (closingSessions) throw new Error("rack is shutting down");
		return change();
	});
	sessionChanges.set(name, running);
	try {
		await running;
	} finally {
		if (sessionChanges.get(name) === running) sessionChanges.delete(name);
	}
}

/**
 * 串行化提交 `prompt`：等前一条预检落地后再调用底层 `session.prompt`，
 * 防止两路并发输入同时穿过 `_preparePrompt` 撞进 `_startRun` 并破坏 `_isAgentRunActive`；
 * 停活时也会等待所有在途预检，避免取消后才进入会话。
 */
function submitPrompt(entry: SessionEntry, text: string, options: NonNullable<Parameters<SessionEntry["session"]["prompt"]>[1]>): Promise<void> {
	if (closingSessions) return Promise.reject(new Error("rack is shutting down"));
	if (entry.stopping) return Promise.reject(new Error(`${entry.name} is stopping`));
	return entry.promptGate.enqueue((release) => {
		if (closingSessions) return Promise.reject(new Error("rack is shutting down"));
		if (entry.stopping) return Promise.reject(new Error(`${entry.name} is stopping`));
		if (sessions.get(entry.name) !== entry) return Promise.reject(new Error(`session changed: ${entry.name}`));
		return entry.session.prompt(text, {
			...options,
			preflightResult: (disposition) => {
				release();
				options.preflightResult?.(disposition);
			},
		});
	});
}

/**
 * 经同一预检门控投递 custom message，避免与正在 `_preparePrompt` 的 `prompt` 并发起跑。
 *
 * 注意：Pi SDK 的 `sendCustomMessage(..., { triggerTurn: true })` 仅在 `isStreaming === true` 时
 * 同步入队即返回；若成员当前处于空闲/waiting 态（`isStreaming === false`），它会 `await _startRun(...)`
 * 一直阻塞到整轮多步 LLM + 工具调用彻底 `agent_settled`。因此通过 `onDispatched` 回调在
 * `sendCustomMessage` 同步接手后立刻确认投递，避免外层 RPC 被 900s 卡死或误触发重复交接。
 */
function submitCustomMessage(
	entry: SessionEntry,
	message: Parameters<SessionEntry["session"]["sendCustomMessage"]>[0],
	options: Parameters<SessionEntry["session"]["sendCustomMessage"]>[1],
	onDispatched?: (disposition: "queued" | "started") => void,
): Promise<void> {
	if (closingSessions) return Promise.reject(new Error("rack is shutting down"));
	if (entry.stopping) return Promise.reject(new Error(`${entry.name} is stopping`));
	return entry.promptGate.enqueue((release) => {
		if (closingSessions) return Promise.reject(new Error("rack is shutting down"));
		if (entry.stopping) return Promise.reject(new Error(`${entry.name} is stopping`));
		if (sessions.get(entry.name) !== entry) return Promise.reject(new Error(`session changed: ${entry.name}`));
		const streamingNow = entry.session.isStreaming;
		if (!streamingNow) cancelWait(entry);
		// `sendCustomMessage` 在同步段内已置 `_isAgentRunActive = true` 或入队，立即释放门控避免阻塞后续 steer/followUp。
		const delivery = entry.session.sendCustomMessage(message, options);
		release();
		onDispatched?.(streamingNow ? "queued" : "started");
		return delivery;
	});
}

/**
 * 冲刷成员暂存的多路 steer：
 * - `turn_end`：成员仍在流式态，`sendCustomMessage(..., { deliverAs: "steer" })` 同步写入 `agent.steeringQueue`，
 *   紧随其后的 Pi `getSteeringMessages()` 立刻消费这一条合并消息；
 * - `settled`：steer 恰好落在 `turn_end` 到 `agent_settled` 的极窄异步窗口里，借助 Pi `_deferredSettledActions`
 *   续跑下一轮，并通过 `drainingSteer` 阻止本轮 `forwardEvent` 提前结单；
 * - `idle`：前序 `prompt` 在预检阶段失败未进入 `agent_start` 时兜底接力，避免已入队的 steer 滞留。
 */
function flushPendingSteers(entry: SessionEntry, phase: "turn_end" | "settled" | "idle"): boolean {
	if (closingSessions || entry.stopping || sessions.get(entry.name) !== entry) return false;
	const merged = entry.pendingSteers.drain();
	if (merged === undefined) return false;
	const message = { customType: "steward-receipt", content: merged, display: true };
	const options = { triggerTurn: true, deliverAs: "steer" as const };
	if (phase === "turn_end") {
		void entry.session.sendCustomMessage(message, options).catch((error) => {
			const reason = (error as Error).message;
			send({
				type: "event",
				name: entry.name,
				event: { kind: "log", generation: entry.generation, level: "warning", text: `steer merged delivery failed: ${reason}` },
			});
		});
		return true;
	}
	if (phase === "settled") {
		entry.drainingSteer = true;
		entry.busy = true;
		cancelWait(entry);
		void entry.session.sendCustomMessage(message, options).catch((error) => {
			const reason = (error as Error).message;
			entry.drainingSteer = false;
			if (entry.session.isIdle) entry.busy = false;
			send({
				type: "event",
				name: entry.name,
				event: { kind: "log", generation: entry.generation, level: "warning", text: `steer fallback resume failed: ${reason}` },
			});
			if (entry.inflight.size > 0) settleTasks(entry, reason);
		});
		return true;
	}
	entry.busy = true;
	void submitCustomMessage(entry, message, options)
		.catch((error) => {
			const reason = (error as Error).message;
			send({
				type: "event",
				name: entry.name,
				event: { kind: "log", generation: entry.generation, level: "warning", text: `steer idle fallback delivery failed: ${reason}` },
			});
			if (entry.inflight.size > 0) settleTasks(entry, reason);
		})
		.finally(() => {
			if (entry.session.isIdle) {
				if (!flushPendingSteers(entry, "idle")) entry.busy = false;
			}
		});
	return true;
}

async function abortMember(entry: SessionEntry): Promise<void> {
	if (entry.stopping) throw new Error(`${entry.name} is stopping`);
	entry.stopping = true;
	entry.stopVersion = (entry.stopVersion ?? 0) + 1;
	const wasWaiting = Boolean(entry.wait);
	cancelWait(entry);
	cancelPendingHostRpcs((item) => item.name === entry.name, "the session was aborted");
	entry.pendingSteers.clear();
	entry.drainingSteer = false;
	const cancelledIds = [...entry.inflight.keys()];
	entry.inflight.clear();
	const { session } = entry;
	try {
		// 调试钩子：`PI_STEWARD_DEBUG_ABORT_BROKEN=1` 时让 abort 立刻抛错，用来验证
		// 「abort 失败也必须复位 busy」这条路径（test/rack/rack-routing.test.ts 用）。
		if (process.env.PI_STEWARD_DEBUG_ABORT_BROKEN === "1") throw new Error(`simulated abort failure: ${entry.name}`);
		session.clearQueue();
		const aborting = session.abort();
		if (entry.promptGate.pending.size === 0) {
			await aborting;
		} else {
			// Pi 的输入钩子和鉴权可能仍在异步准备这条消息。准备结束后再取消一次。
			const abortPreflights = Promise.all([...entry.promptGate.pending]).then(async () => {
				session.clearQueue();
				await session.abort();
			});
			await Promise.all([aborting, abortPreflights]);
		}
	} finally {
		// abort 抛错（管道断开、会话已释放）时也必须复位在途标记：此时本轮已不可能再结束，
		// 留着 busy 会让重连后的每一次投递都被当成「仍在途」而排队，永远等不到结单。
		entry.busy = false;
		entry.stopping = false;
		for (const id of cancelledIds) {
			send({ type: "event", name: entry.name, event: { kind: "settled", generation: entry.generation, id, error: "task stopped" } });
		}
		if (wasWaiting) send({ type: "event", name: entry.name, event: { kind: "settled", generation: entry.generation } });
	}
}

/** 交接以已写进会话文件的消息为凭证。重试时复用该凭证。 */
async function receiveHandover(entry: SessionEntry, stopVersion: number | undefined, deliveryId: string, text: string): Promise<void> {
	const { session, name } = entry;
	const file = session.sessionFile;
	if (!file) throw new Error("handoff requires a persistable member session");
	const marker = `[steward-handover ${deliveryId}]\n`;
	const received = () => existsSync(file) && session.sessionManager.getEntries().some((item) => {
		const content = item.type === "custom_message" && item.customType === "steward-handover" ? item.content
			: item.type === "message" && item.message.role === "user" ? item.message.content : undefined;
		return typeof content === "string" ? content.startsWith(marker)
			: content?.some((part) => part.type === "text" && part.text.startsWith(marker));
	});
	await session.waitForIdle();
	if (closingSessions) throw new Error("rack is shutting down");
	if (sessions.get(name) !== entry) throw new Error(`session changed: ${name}`);
	if (entry.stopVersion !== stopVersion || entry.stopping) throw new Error(`${name}'s task has stopped`);
	if (received()) return;
	let unsubscribe: (() => void) | undefined;
	try {
		await new Promise<void>((resolve, reject) => {
			unsubscribe = session.subscribe((event) => {
				if (event.type === "message_end" && (event.message.role === "user" || event.message.role === "custom")) {
					// Pi 先发事件，在同一调用栈内追加 JSONL，再核对凭证。
					queueMicrotask(() => { if (received()) resolve(); });
				}
			});
			const content = marker + text;
			const delivery = entry.inflight.size || entry.wait
				? submitCustomMessage(entry, { customType: "steward-handover", content, display: true }, { triggerTurn: true, deliverAs: "followUp" })
				: submitPrompt(entry, content, { source: "extension", expandPromptTemplates: false });
			void delivery.then(
				() => received() ? resolve() : reject(new Error("handoff message was not written into the member session")),
				(error: unknown) => received() ? resolve() : reject(error),
			);
		});
	} finally {
		unsubscribe?.();
	}
}

function closeSessions(): Promise<void> {
	closingSessions ??= Promise.resolve().then(async () => {
		cancelPendingHostRpcs(undefined, "rack is shutting down");
		await Promise.allSettled([...sessions.values()].map((entry) => entry.stopping ? entry.session.abort() : abortMember(entry)));
		await Promise.allSettled(sessionChanges.values());
		for (const entry of sessions.values()) {
			entry.session.dispose();
			entry.checkout?.db.close();
		}
		sessions.clear();
		if (cachedModelRuntime) {
			try {
				const mr = await cachedModelRuntime.promise;
				if (typeof mr.settleCredentialWrites === "function") {
					await Promise.race([
						mr.settleCredentialWrites(),
						new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
					]);
				}
			} catch {
				// 凭证刷盘异常不阻断子进程退出。
			}
		}
	});
	return closingSessions;
}

async function handle(cmd: Record<string, unknown>): Promise<void> {
	const id = typeof cmd.id === "string" ? cmd.id : undefined;
	const type = String(cmd.type ?? "");
	try {
		if (type === "member_rpc_reply") {
			const rpcId = typeof cmd.rpcId === "string" ? cmd.rpcId : "";
			const pending = rpcId ? pendingHostRpcs.get(rpcId) : undefined;
			if (pending) {
				clearTimeout(pending.timer);
				pendingHostRpcs.delete(rpcId);
				pending.resolve({
					ok: cmd.ok === true,
					text: typeof cmd.text === "string" ? cmd.text : "",
					...(cmd.details && typeof cmd.details === "object"
						? { details: cmd.details as Record<string, unknown> }
						: {}),
				});
			}
			return;
		}
		if (closingSessions && type !== "shutdown") throw new Error("rack is shutting down");
		switch (type) {
			case "hello":
				reply(id, true, {
					pid: process.pid,
					sessions: [...sessions.keys()],
					envClean: process.env.PI_STEWARD_IN_RACK === undefined,
				});
				return;
			case "spawn":
			case "cwd":
			case "rebind":
				await changeSession(String(cmd.name), () => spawnSession(cmd));
				return;
			case "handover": {
				const name = String(cmd.name);
				const deliveryId = String(cmd.deliveryId ?? "");
				if (!deliveryId) throw new Error("missing handover id");
				const previous = sessions.get(name);
				const stopVersion = previous?.stopVersion;
				if (previous?.stopping) throw new Error(`${name} is stopping`);
				await changeSession(name, () => {
					if (previous?.stopVersion !== stopVersion) throw new Error(`${name}'s task has stopped`);
					const entry = requireSession(name);
					return receiveHandover(entry, entry.stopVersion, deliveryId, String(cmd.text ?? ""));
				});
				reply(id, true);
				return;
			}
			case "context": {
				const name = String(cmd.name);
				const prev = memberContexts.get(name);
				const next = normalizeContextBlock(cmd.context);
				// 尚未消费的一次性 reanchor 信号不得被随后到达的广播（reanchor: false）静默冲掉。
				if (prev?.reanchor && next && !next.reanchor) {
					next.reanchor = true;
				}
				memberContexts.set(name, next);
				reply(id, true);
				return;
			}
			case "task-mode": {
				const name = String(cmd.name);
				if (cmd.readOnly === true) memberReadOnlyTasks.set(name, true);
				else memberReadOnlyTasks.delete(name);
				reply(id, true);
				return;
			}
			case "prompt": {
				const name = String(cmd.name);
				const previous = sessions.get(name);
				const stopVersion = previous?.stopVersion;
				if (previous?.stopping) throw new Error(`${name} is stopping`);
				await sessionChanges.get(name);
				if (closingSessions) throw new Error("rack is shutting down");
				if (previous?.stopVersion !== stopVersion) throw new Error(`${name}'s task has stopped`);
				const entry = requireSession(name);
				if (entry.stopping) throw new Error(`${name} is stopping`);
				const wasBusy = entry.busy;
				entry.busy = true;
				const streaming = cmd.streaming === "steer" || cmd.streaming === "followUp" ? cmd.streaming : undefined;
				const promptId = typeof cmd.promptId === "string" ? cmd.promptId : undefined;
				if (!promptId && streaming === "steer" && (entry.session.isStreaming || wasBusy)) {
					// 成员正在执行当前回合时暂存多路 steer，在 turn_end 边界一次性合并注入，
					// 避免多条 steer 逐条拆成多轮打断，且不引入额外延迟。
					entry.pendingSteers.push(String(cmd.text ?? ""));
					reply(id, true, { disposition: "queued" });
					return;
				}
				let text = String(cmd.text ?? "");
				if (!promptId && streaming === "steer" && entry.pendingSteers.size > 0) {
					const prior = entry.pendingSteers.drain();
					if (prior) text = `${prior}\n\n---\n\n${text}`;
				}
				if (!promptId && (entry.wait || (streaming && entry.inflight.size))) {
					// 回执和追问留在同一任务内，不占新的用户消息区间：
					// - 若对方正在流式输出（`isStreaming === true`），`sendCustomMessage` 同步入队即刻返回；
					// - 若对方处于 `entry.wait` 空闲态（`isStreaming === false`），`sendCustomMessage` 会
					//   `await _startRun()` 阻塞整轮多步 LLM 执行，因此必须在同步接手入队（`onDispatched`）后立刻
					//   回复 RPC ack，绝不把外层 RPC 阻塞 900s 或在后续轮次失败时误将已消费消息重复写入交接簿；
					// - 同时用 try/finally 保证任何同步或异步失败在空闲时复位 `entry.busy = false`，绝不永久卡死。
					let replied = false;
					const delivery = submitCustomMessage(
						entry,
						{ customType: "steward-receipt", content: text, display: true },
						{ triggerTurn: true, deliverAs: streaming ?? "followUp" },
						(disposition) => {
							if (replied) return;
							replied = true;
							reply(id, true, { disposition });
						},
					);
					void delivery
						.then(() => {
							if (!replied) {
								replied = true;
								reply(id, true, { disposition: wasBusy ? "queued" : "started" });
							}
						})
						.catch((error) => {
							const reason = (error as Error).message;
							if (!replied) {
								replied = true;
								reply(id, false, undefined, reason);
							} else {
								send({
									type: "event",
									name: entry.name,
									event: { kind: "log", generation: entry.generation, level: "warning", text: `custom message follow-up turn failed: ${reason}` },
								});
								if (entry.inflight.size > 0) {
									settleTasks(entry, reason);
								}
							}
						})
						.finally(() => {
							if (entry.session.isIdle) {
								if (!flushPendingSteers(entry, "idle")) entry.busy = false;
							}
						});
					return;
				}
				// 这条 prompt 什么时候算「跑完」：settled 时统一通知，并带上它自己那段答复。
				// 不能只按「下一次 settled」等 —— 上一轮结束时也会 settled，
				// 前台会提前醒来读到上一轮的文本（insert-probe 就是这么暴露出来的）。
				if (promptId) {
					entry.inflight.set(promptId, {
						text,
						from: entry.session.messages.length,
					});
					// 立刻回执：跟踪式派活由 settled 收口，不能等 prompt() 返回再回。
					reply(id, true, { queued: true, busy: wasBusy });
				}
				// 不 await：提示词可能在跑很久，前台不阻塞在一条命令上。
				void (async () => {
					let accepted = false;
					try {
						let handled = false;
						await submitPrompt(entry, text, {
							streamingBehavior: streaming,
							preflightResult: (disposition) => {
								handled = disposition === "handled";
								if (!streaming || promptId || handled) return;
								accepted = true;
								reply(id, true, { disposition });
							},
						});
						if (handled && (promptId || Boolean(streaming))) throw new Error("prompt was handled without delivery");
						if (!promptId && !accepted) reply(id, true, { text: entry.session.getLastAssistantText() });
					} catch (error) {
						// 跟踪式派活已经回过 ack 了，这里只能把失败通知出去。
						// 必须带 error：不带就等于「跑完了但没说话」，前台会记成 unknown/成功（H4）。
						if (promptId) {
							if (!entry.inflight.delete(promptId)) return;
							send({
								type: "event",
								name: entry.name,
								event: { kind: "settled", generation: entry.generation, id: promptId, error: (error as Error).message },
							});
						} else if (!accepted) reply(id, false, undefined, (error as Error).message);
					} finally {
						if (entry.session.isIdle) {
							if (!flushPendingSteers(entry, "idle")) entry.busy = false;
						}
					}
				})();
				return;
			}
			case "abort": {
				const entry = sessions.get(String(cmd.name));
				if (entry) await abortMember(entry);
				reply(id, true);
				return;
			}
			case "release-dir": {
				const name = String(cmd.name);
				let busyReason: string | undefined;
				await changeSession(name, async () => {
					const entry = sessions.get(name);
					if (!entry) return;
					if (entry.busy || entry.wait || entry.inflight.size > 0 || entry.pendingSteers.size > 0) {
						busyReason = `member ${name} still has in-flight tasks or a pending wait; refusing to release the directory`;
						return;
					}
					await entry.session.waitForIdle();
					if (sessions.get(name) !== entry) return;
					if (entry.busy || entry.wait || entry.inflight.size > 0 || entry.pendingSteers.size > 0) {
						busyReason = `member ${name} still has in-flight tasks or a pending wait; refusing to release the directory`;
						return;
					}
					cancelWait(entry);
					entry.session.dispose();
					entry.checkout?.db.close();
					sessions.delete(name);
					memberContexts.delete(name);
					memberReadOnlyTasks.delete(name);
					memberLive.clear(name);
				});
				if (busyReason) {
					// 失败原因必须走 reply 的 `error` 字段：宿主按 `frame.error` 还原拒绝原因，
					// 塞进 `data.error` 只会被统一折叠成「rack error」，上层就丢了具体原因。
					reply(id, false, undefined, busyReason);
					return;
				}
				reply(id, true, { detached: true });
				return;
			}
			case "compact": {
				const entry = requireSession(String(cmd.name));
				await entry.session.waitForIdle();
				const instructions = typeof cmd.instructions === "string" && cmd.instructions.trim() ? cmd.instructions.trim() : undefined;
				const result = await entry.session.compact(instructions);
				reply(id, true, { tokensBefore: result.tokensBefore, summary: result.summary });
				return;
			}
			case "say": {
				// 追加一条通知（报告 M5）。
				//
				// 以前用 `session.sendUserMessage()`：它是「用户输入」，会进 agent 循环，
				// 于是主管收到一条回执就等于多跑一轮模型（花钱、还可能顺手再派活），
				// 而且回执混进用户消息区间，按区间切答复时会和张冠李戴。
				// 现在只落一条 custom message：留在会话历史里（下一轮模型看得到），
				// 但绝不触发新一轮，也不占用「用户消息区间」。
				const entry = requireSession(String(cmd.name));
				const text = String(cmd.text ?? "");
				entry.session.sessionManager.appendCustomMessageEntry(
					"steward-receipt",
					[{ type: "text", text }],
					true,
					{ from: "steward" },
				);
				reply(id, true, { messages: entry.session.messages.length, appended: true });
				return;
			}
			case "wait-settled": {
				// 只登记，不投递：前台用它等「当前这一轮跑完」。
				const entry = requireSession(String(cmd.name));
				const promptId = String(cmd.promptId ?? "");
				if (!entry.busy && !entry.wait && entry.pendingSteers.size === 0) {
					// 已经空了：立刻认账。
					if (promptId) send({ type: "event", name: entry.name, event: { kind: "settled", id: promptId } });
					reply(id, true, { settled: true });
					return;
				}
				if (promptId) {
					entry.inflight.set(promptId, { text: "", from: entry.session.messages.length });
				}
				if (entry.wait) send({ type: "event", name: entry.name, event: { kind: "waiting", generation: entry.generation } });
				reply(id, true, { settled: false });
				return;
			}
			case "status": {
				const entry = requireSession(String(cmd.name));
				const stats = reconciledUsageOf(entry);
				reply(id, true, {
					name: entry.name,
					busy: entry.busy,
					waiting: Boolean(entry.wait && !entry.busy),
					sessionFile: entry.session.sessionFile,
					messages: entry.session.messages.length,
					tools: entry.session.getActiveToolNames(),
					...(entry.session.model ? { model: `${entry.session.model.provider}/${entry.session.model.id}` } : {}),
					thinkingLevel: entry.session.thinkingLevel,
					usage: stats.tokens,
					cost: stats.cost,
					// 插入模式下前台靠它拿「这一轮说完的话」。
					text: entry.session.getLastAssistantText(),
				});
				return;
			}
			case "dispose": {
				const name = String(cmd.name);
				await changeSession(name, async () => {
					const entry = sessions.get(name);
					if (!entry) return;
					await abortMember(entry);
					entry.session.dispose();
					entry.checkout?.db.close();
					sessions.delete(name);
					memberContexts.delete(name);
					memberReadOnlyTasks.delete(name);
					memberLive.clear(name);
					clearTracesOf(name);
				});
				reply(id, true);
				return;
			}
			case "shutdown": {
				await closeSessions();
				reply(id, true);
				setTimeout(() => process.exit(0), 0);
				return;
			}
			default:
				reply(id, false, undefined, `unknown command: ${type}`);
		}
	} catch (error) {
		reply(id, false, undefined, (error as Error).message);
	}
}

/** 按行切 stdin；只处理完整行，尾部残片留到下一块。 */
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let index = buffer.indexOf("\n");
	while (index >= 0) {
		const line = buffer.slice(0, index).trim();
		buffer = buffer.slice(index + 1);
		if (line) {
			let cmd: Record<string, unknown>;
			try {
				cmd = JSON.parse(line) as Record<string, unknown>;
			} catch (error) {
				send({ type: "fatal", error: `bad json: ${(error as Error).message}` });
				index = buffer.indexOf("\n");
				continue;
			}
			void handle(cmd);
		}
		index = buffer.indexOf("\n");
	}
});

process.on("uncaughtException", (error) => {
	appendCrashLog({
		source: "rack-uncaught",
		cwd: process.cwd(),
		members: [...sessions.keys()],
		summary: error?.message || String(error),
		error,
	});
	process.stderr.write(`${error?.stack || String(error)}\n`);
	process.exit(1);
});

process.on("unhandledRejection", (reason) => {
	const summary = reason instanceof Error ? reason.message : String(reason);
	appendCrashLog({
		source: "rack-unhandled-rejection",
		cwd: process.cwd(),
		members: [...sessions.keys()],
		summary,
		error: reason,
	});
	process.stderr.write(`UnhandledPromiseRejection: ${reason instanceof Error ? (reason.stack || reason.message) : String(reason)}\n`);
});

process.stdin.on("end", () => {
	inputClosed = true;
	cancelPendingHostRpcs(undefined, "the foreground input pipe is closed");
	void closeSessions().then(() => process.exit(0), () => process.exit(1));
});
