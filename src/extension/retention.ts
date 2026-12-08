/**
 * 让注入块「一处、一份、跑完一轮就换」——照 pi-goal-x 的 `LiveTailRetention` 做。
 *
 * 为什么要这么麻烦：
 *   我们在 `context_with_system` 里每次请求都往消息尾部追加一块状态。下一个请求到来时，
 *   上一轮的 assistant 回复正好坐在那块状态原来的位置，于是「请求 N」不再是「请求 N+1」的
 *   前缀，隐式 prompt cache（OpenAI 系没有显式 marker）就冻在第一次注入点，后面全部重算。
 *   日志里看到的那种「大量重复的 [STEWARD ACTIVE …]」也是同一个根因的可见后果。
 *
 * 策略（与 goal 一致）：**一块、一个位置、一个 run 内冻结**。
 *   - 块只在「第一次需要它的那个请求」锚在消息尾部，之后每个请求都在同一个位置重放同一份文本；
 *   - 一个 run 结束时（`agent_settled`）丢掉保留副本，下次请求按新状态重新锚定；
 *   - 需要模型「现在就看到」的一次性提醒（`reanchor`）立刻重锚；
 *   - 历史被改写（压缩、恢复、编辑中间消息、工具结果错位）或检测到第三方透明压缩插件
 *     （如 `billion-context` 在代理层/工具结果中折叠旧消息但未缩减宿主 `messages`、未发 `session_compact`）
 *     则丢弃保留副本重新锚定。
 *
 * 历史校验是增量的：每条消息只在第一次见到时复制一份快照，之后只比较。超长字符串只留长度与
 * 哈希，避免把巨大的工具输出在内存里存两遍。
 */

import { createHash } from "node:crypto";

/** 注入块的消息类型标记，便于在 transcript 里认出来。 */
export const STEWARD_CONTEXT_TYPE = "steward-context";

/** 每个 session 只留一份块消息；不落盘，hook 每次重放。 */
export interface LiveMessage {
	role: "custom";
	customType: typeof STEWARD_CONTEXT_TYPE;
	content: string;
	display: false;
	timestamp: 0;
}

/** 本次请求想注入的内容。 */
export interface FreshBlock {
	/** 完整的那一块文本。 */
	state: string;
	/**
	 * 强一致 scope：变化时**立即重锚**（例如成员自身任务/契约/笔记变动、Boss 审批态或空团队首建切换）。
	 */
	scope: string;
	/**
	 * 慢变/可搭便车 scope：变化时不立刻删旧块打穿缓存，而是保持原地冻结并标记 dirty，
	 * 等待下一次免费窗口（显式压缩、原生 compact、切树、缓存 TTL 过期、强一致 `scope` 变更或显式 `reanchor`）
	 * 顺带刷新；若从首次变脏起连续 `lazyReanchorTurns`（默认 33）次请求仍未搭上便车，则主动重锚 1 次。
	 */
	lazyScope?: string;
	/**
	 * 成员侧非任务强一致前缀（role/dept/ledger/notes/board/cwd）与当前可执行任务契约表：
	 * 当 `scope` 变化仅来自任务纯粹收敛（如 `report(done)` / `finish_task(done)` 移除部分或全部活跃单，
	 * 且 `taskScopeBase` 不变、剩余活跃任务契约未变、调用方未要求 `reanchor: true`）时，原地保缓存降级为 `lazyDirty`，
	 * 避免收尾轮次或连续交卷时击穿 50k~96k 前缀缓存；新派活、改契约、返工、取消或 `cwd`/看板/笔记变化仍立刻重锚。
	 */
	taskScopeBase?: string;
	taskScopeEntries?: Readonly<Record<string, string>>;
	/**
	 * 块里带了一次性提醒（必须让模型「这一轮」就看到）。块在一个 run 内是冻结的，
	 * 所以这种提醒不能靠改文本，只能重锚一次。
	 */
	reanchor?: boolean;
	/**
	 * 把块放到**最前面**（紧跟在系统提示之后），而不是尾部。
	 *
	 * 尾部块的问题是：每个请求都让「上一次的块」落在对话中段，用户翻 transcript
	 * 会看到一墙重复的 `[STEWARD ACTIVE …]`。放到最前面之后块的内容仍然每个 run 重放，
	 * 但整个对话里始终只有「一条」位置固定的系统级状态，历史阅读体验与 goal 一致。
	 * 代价：块每轮变化时前面的消息全部重算 —— 所以所有会变的东西都靠 scope 判重，
	 * 一个 run 内绝不改文本。
	 */
	pinned?: boolean;
}

/** 慢变 `lazyScope` 变脏后，未遇免费窗口时主动重锚的默认兜底请求轮数。 */
export const DEFAULT_LAZY_REANCHOR_TURNS = 33;
/** Signal 3（`bili_auto_fold` 滞后观测到 prompt token 骤降）时的较短兜底轮数：既不二次击穿刚建好的折叠缓存，也不失明 32 轮。 */
export const SIGNAL3_REANCHOR_TURNS = 8;
/**
 * 缓存 TTL 搭便车阈值（暂时调为 `Infinity` 禁用按时间猜过期）：
 * 实测 Gemini 可保活 10～15 分钟、DeepSeek 可保活 28 分钟以上，按固定短 TTL 猜过期反而会提前打穿活缓存；
 * 当前已有 `DEFAULT_LAZY_REANCHOR_TURNS = 33` 轮次兜底 + 显式压缩搭便车，默认不按时间触发重锚。
 * 仅在调用方显式传入有限正数 `cacheTtlMs` 时启用。
 */
export const DEFAULT_CACHE_TTL_MS = Number.POSITIVE_INFINITY;

export interface LiveContextOptions {
	/** 自首次变脏起连续多少次请求未搭上免费窗口时主动重锚（默认 12；传 <= 1 等价立即重锚）。 */
	lazyReanchorTurns?: number;
	/** 可选：显式指定空闲超过多少毫秒视为缓存 TTL 过期以搭便车（默认 `Infinity` 即禁用；传 <= 0 或 `Infinity` 均禁用）。 */
	cacheTtlMs?: number;
	/** 最多同时跟踪多少个 session（LRU 淘汰；默认 `MAX_TRACKED_SESSIONS = 8`，rack 多成员池可调大防互相驱逐）。 */
	maxTrackedSessions?: number;
	/** 时间源（默认 `Date.now`，便于单测注入虚拟时钟）。 */
	now?: () => number;
}

interface Retained {
	anchorIndex: number;
	/** 块前面那条消息在锚定时的样子，用来判断历史有没有被改写。 */
	anchorSnapshot: Snapshot;
	state: string;
	scope: string;
	lazyScope: string;
	taskScopeBase?: string;
	taskScopeEntries?: Readonly<Record<string, string>>;
	/** 是否存在尚未刷新的慢变变更（`lazyScope` 漂移、纯收敛任务变化或静默 `PROMPT_DROP` 降级标记）。 */
	lazyDirty: boolean;
	/** 静默 `PROMPT_DROP` 导致的脏标记（不随 `lazyScope` 回到原值而自动清除）。 */
	dropDirty: boolean;
	/** 自首次变脏起已历经的请求轮数。 */
	dirtyTurns: number;
	/** 上次 `apply()` 调用时间戳，用于判定空闲是否已超缓存 TTL。 */
	lastApplyAt: number;
	/** 自当前锚点之后观察到的最大单轮输入 prompt token 数（用于兜底识别无工具/无标记的代理透明压缩）。 */
	maxPromptTokens: number;
}

interface SessionRetention {
	retained: Retained | undefined;
	/** 仅保存 `0 .. anchorIndex - 1` 的前缀消息快照；锚点之后的新增/变更不破坏锚点前缀，不纳入全量比对。 */
	baseSnapshots: Snapshot[];
	/** 已扫描过压缩信号的 `base` 长度游标（用于 `detectExternalCompression` 增量扫描）。 */
	scannedBaseLen: number;
	/** 本次 apply 是否因前置变化/reanchor/透明压缩/兜底刷新触发了重锚。 */
	lastReanchored?: boolean;
	/** 外部指令（如用户手敲 `/steward` 子命令）要求下一次请求立即重锚。 */
	pendingReanchor?: boolean;
}

/** 超过这个长度的字符串只留长度 + 哈希。 */
const RAW_STRING_MAX = 4096;
/** 递归深度上限，防御异常结构。 */
const MAX_DEPTH = 64;
/** 最多跟踪多少个 session（父 + 隔离运行）。超了淘汰最旧的，代价只是一次重锚。 */
export const MAX_TRACKED_SESSIONS = 8;

class LongString {
	readonly length: number;
	readonly hash: string;

	constructor(length: number, hash: string) {
		this.length = length;
		this.hash = hash;
	}
}

type Snapshot = unknown;

const hashText = (text: string): string => createHash("sha256").update(text).digest("base64");

function isPlainObject(value: object): boolean {
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function copyForComparison(value: unknown, depth: number): Snapshot {
	if (typeof value === "string") return value.length > RAW_STRING_MAX ? new LongString(value.length, hashText(value)) : value;
	if (value === null || value === undefined || typeof value === "number" || typeof value === "boolean") return value;
	if (depth >= MAX_DEPTH || typeof value !== "object") throw new Error("not copyable");
	if (Array.isArray(value)) return value.map((item) => copyForComparison(item, depth + 1));
	if (!isPlainObject(value)) throw new Error("not copyable");
	const copy: Record<string, Snapshot> = {};
	for (const key of Object.keys(value)) copy[key] = copyForComparison((value as Record<string, unknown>)[key], depth + 1);
	return copy;
}

function snapshotMessage(message: unknown): Snapshot {
	try {
		return copyForComparison(message, 0);
	} catch {
		return null;
	}
}

function sameAsSnapshot(snapshot: Snapshot, value: unknown, depth = 0): boolean {
	if (typeof snapshot === "string") return snapshot === value;
	if (snapshot instanceof LongString)
		return typeof value === "string" && value.length === snapshot.length && hashText(value) === snapshot.hash;
	if (snapshot === null || typeof snapshot !== "object") return Object.is(snapshot, value);
	if (depth >= MAX_DEPTH || typeof value !== "object" || value === null) return false;
	if (Array.isArray(snapshot)) {
		if (!Array.isArray(value) || value.length !== snapshot.length) return false;
		for (let i = 0; i < snapshot.length; i++) if (!sameAsSnapshot(snapshot[i], value[i], depth + 1)) return false;
		return true;
	}
	if (Array.isArray(value) || !isPlainObject(value)) return false;
	const keys = Object.keys(snapshot);
	if (Object.keys(value).length !== keys.length) return false;
	for (const key of keys) {
		if (!Object.hasOwn(value, key)) return false;
		if (!sameAsSnapshot((snapshot as Record<string, Snapshot>)[key], (value as Record<string, unknown>)[key], depth + 1)) return false;
	}
	return true;
}

/** null 快照永远不算「没变」（复制失败时保守处理）。 */
const unchanged = (snapshot: Snapshot, message: unknown): boolean => snapshot !== null && sameAsSnapshot(snapshot, message);

/**
 * 工具结果必须紧跟在它回答的那次调用后面，所以块不能插在它前面。
 * 调用侧不需要判：插在调用前，调用与结果仍然相邻。
 */
function splitsToolBatch(next: unknown): boolean {
	if (next === null || typeof next !== "object") return false;
	const record = next as Record<string, unknown>;
	const role = record.role;
	if (role === "toolResult" || role === "tool") return true;
	const content = record.content;
	if (Array.isArray(content)) {
		for (const block of content) {
			if (block === null || typeof block !== "object") continue;
			const entry = block as Record<string, unknown>;
			const type = typeof entry.type === "string" ? entry.type : "";
			if (type === "tool_result" || type === "toolResult") return true;
			if ("toolCallId" in entry || "toolUseId" in entry) return true;
		}
	}
	return false;
}

/**
 * 系统消息必须留在 index 0。
 *
 * 宿主的校验是「handler 不能删掉开头的 system message」，把块插到 0 会被判成
 * `Handler removed the leading system message`（e2e 里实测炸过一次）。
 * 所以钉在头部的块要落在 system 之后那一格。
 */
function pinnedSlot(base: readonly unknown[]): number {
	const first = base[0] as { role?: unknown } | undefined;
	return first?.role === "system" ? 1 : 0;
}

/**
 * 第三方透明压缩工具白名单（在宿主 `event.messages` 下方折叠旧历史，不删宿主消息也不发 `session_compact`）。
 * 刻意排除 `decompress`、`search_context`、`acp_status`、`acp_cache`、`acp_restore` 等只读/恢复工具，避免误重锚破坏缓存。
 */
const EXTERNAL_COMPRESSION_TOOLS = new Set([
	"compress",
	"absorb",
	"acp_retire",
	"acp_rewrite",
	"compact",
	"compact_context",
	"compress_context",
	"summarize_context",
]);

/** 第三方代理在流式回复中写入的写操作压缩成功标记（对齐 `billion-context` `buildVisibilityMarker`）。 */
const ACP_COMPRESSION_MARKER_RE = /^(?:📦|🫧|🗄\uFE0F?|✂\uFE0F?)[ \t]?\[ACP\](?!.*FAILED)/mu;

/** 单轮输入 prompt token 骤降兜底阈值（防止无标记/无工具名的透明代理压缩漏判，同时避开正常波动）。 */
const PROMPT_DROP_MIN_PEAK = 8_000;
const PROMPT_DROP_MIN_DELTA = 4_000;
const PROMPT_DROP_RATIO = 0.8;

function finiteNonNegative(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

/** 信号 1：检测第三方压缩工具成功执行的结果消息（例如 `compress` / `absorb` / `blocksCreated > 0`）。 */
function isExternalCompressionToolResult(message: unknown): boolean {
	if (message === null || typeof message !== "object") return false;
	const rec = message as Record<string, unknown>;
	if (rec.role !== "toolResult" && rec.role !== "tool") return false;
	if (rec.isError === true) return false;

	const details = rec.details;
	if (details !== null && typeof details === "object" && !Array.isArray(details)) {
		const det = details as Record<string, unknown>;
		if (det.outcome === "failure" || det.outcome === "refused" || det.outcome === "noop") {
			return false;
		}
		if (typeof det.blocksCreated === "number" && Number.isFinite(det.blocksCreated) && det.blocksCreated > 0) {
			return true;
		}
	}

	const rawToolName = typeof rec.toolName === "string" ? rec.toolName : typeof rec.name === "string" ? rec.name : "";
	return rawToolName.length > 0 && EXTERNAL_COMPRESSION_TOOLS.has(rawToolName.toLowerCase());
}

/** 信号 2：检测代理/wire 模式写入 assistant 可见文本行的成功压缩标记（如 `📦 [ACP] ...`）。 */
function hasExternalCompressionMarker(message: unknown): boolean {
	if (message === null || typeof message !== "object") return false;
	const rec = message as Record<string, unknown>;
	if (rec.role !== "assistant") return false;

	const content = rec.content;
	if (typeof content === "string") {
		return ACP_COMPRESSION_MARKER_RE.test(content);
	}
	if (!Array.isArray(content)) return false;
	for (const block of content) {
		if (block === null || typeof block !== "object") continue;
		const entry = block as Record<string, unknown>;
		if (entry.type === "text" && typeof entry.text === "string" && ACP_COMPRESSION_MARKER_RE.test(entry.text)) {
			return true;
		}
	}
	return false;
}

/** 信号 3：从有效 assistant 消息提取本次请求消耗的 prompt token（`input + cacheRead + cacheWrite`）。 */
function extractAssistantPromptTokens(message: unknown): number | undefined {
	if (message === null || typeof message !== "object") return undefined;
	const rec = message as Record<string, unknown>;
	if (rec.role !== "assistant") return undefined;
	if (rec.stopReason === "error" || rec.stopReason === "aborted" || rec.stopReason === "pending") return undefined;
	const usage = rec.usage;
	if (usage === null || typeof usage !== "object" || Array.isArray(usage)) return undefined;
	const u = usage as Record<string, unknown>;
	const promptTokens = finiteNonNegative(u.input) + finiteNonNegative(u.cacheRead) + finiteNonNegative(u.cacheWrite);
	return promptTokens > 0 ? promptTokens : undefined;
}

/**
 * 扫描锚点之后新增的消息，判定是否发生了第三方透明压缩：
 * - `"immediate"`：显式 `compress` 等压缩工具结果或 `📦 [ACP]` 标记 —— 当轮本就重建前缀，立刻免费搭便车重锚；
 * - `"lazy"`：仅事后观测到上一轮 `usage` 的 prompt token 骤降（如 `bili_auto_fold` 滞后 1 轮感知）——
 *   标为 `dropDirty` 进入搭便车 + `SIGNAL3_REANCHOR_TURNS`（默认 8 轮）短兜底，避免把刚建好的折叠后缓存二次打穿。
 */
function detectExternalCompression(
	base: readonly unknown[],
	scanStart: number,
	retained: Retained,
): "none" | "immediate" | "lazy" {
	let sawDrop = false;
	for (let i = scanStart; i < base.length; i++) {
		const message = base[i];
		if (isExternalCompressionToolResult(message) || hasExternalCompressionMarker(message)) {
			return "immediate";
		}
		const promptTokens = extractAssistantPromptTokens(message);
		if (promptTokens !== undefined) {
			if (
				retained.maxPromptTokens >= PROMPT_DROP_MIN_PEAK &&
				promptTokens <= retained.maxPromptTokens * PROMPT_DROP_RATIO &&
				retained.maxPromptTokens - promptTokens >= PROMPT_DROP_MIN_DELTA
			) {
				// 将峰值同步到折叠后的新水位，避免后续正常回合反复触发骤降判定。
				retained.maxPromptTokens = promptTokens;
				sawDrop = true;
			} else {
				retained.maxPromptTokens = Math.max(retained.maxPromptTokens, promptTokens);
			}
		}
	}
	return sawDrop ? "lazy" : "none";
}

function makeLiveMessage(content: string): LiveMessage {
	return { role: "custom", customType: STEWARD_CONTEXT_TYPE, content, display: false, timestamp: 0 };
}

/**
 * 保留副本的管家（双层 `scope` / `lazyScope` + 搭便车重锚 + 33 轮兜底）。
 *
 * 用法：`apply(sessionKey, base, fresh)`；`fresh` 为 null 表示「这一轮什么都不该注入」，
 * 顺手清掉保留副本。`session_compact` / `session_tree` 时调 `clear(sessionKey)`；
 * 外部用户 CLI 命令改写状态时调 `requestReanchor(sessionKey)` 令下轮立即刷新。
 */
export class LiveContext {
	private readonly sessions = new Map<string, SessionRetention>();
	private readonly lazyReanchorTurns: number;
	private readonly cacheTtlMs: number;
	private readonly maxTrackedSessions: number;
	private readonly now: () => number;

	constructor(options: LiveContextOptions = {}) {
		this.lazyReanchorTurns =
			options.lazyReanchorTurns !== undefined && Number.isFinite(options.lazyReanchorTurns)
				? Math.max(1, Math.floor(options.lazyReanchorTurns))
				: DEFAULT_LAZY_REANCHOR_TURNS;
		this.cacheTtlMs =
			options.cacheTtlMs !== undefined && Number.isFinite(options.cacheTtlMs)
				? Math.max(0, options.cacheTtlMs)
				: DEFAULT_CACHE_TTL_MS;
		this.maxTrackedSessions =
			options.maxTrackedSessions !== undefined && Number.isFinite(options.maxTrackedSessions)
				? Math.max(1, Math.floor(options.maxTrackedSessions))
				: MAX_TRACKED_SESSIONS;
		this.now = options.now ?? Date.now;
	}

	/** 重放（或首次锚定）注入块，返回要交给模型的消息数组。 */
	apply<T>(sessionKey: string, base: readonly T[], fresh: FreshBlock | null): Array<T | LiveMessage> {
		const pinned = fresh?.pinned === true;
		if (fresh === null) {
			this.sessions.delete(sessionKey);
			return [...base];
		}
		const nowMs = this.now();
		let session = this.sessions.get(sessionKey);
		if (session) {
			// 真 LRU：命中后移到 Map 队尾，避免高频活跃成员在满载时被先驱逐。
			this.sessions.delete(sessionKey);
			this.sessions.set(sessionKey, session);
		} else {
			session = { retained: undefined, baseSnapshots: [], scannedBaseLen: 0, lastReanchored: false, pendingReanchor: false };
			if (this.sessions.size >= this.maxTrackedSessions) {
				const oldest = this.sessions.keys().next();
				if (!oldest.done) this.sessions.delete(oldest.value);
			}
			this.sessions.set(sessionKey, session);
		}
		const hadRetained = session.retained !== undefined;
		const reset = (): void => {
			session!.retained = undefined;
			session!.baseSnapshots = [];
		};
		const prevScannedLen = session.scannedBaseLen;

		// 外部用户命令请求立即刷新（例如 /steward hire/dept/pause）。
		if (session.pendingReanchor) {
			session.pendingReanchor = false;
			reset();
		}
		// 强一致 scope 变化：立即作废并重锚；
		// 例外：成员侧纯任务收敛（`report(done)` / `finish_task(done)` 仅移除已完成任务，非任务基线与剩余活跃任务契约完全未变，
		// 且调用方未显式要求 `reanchor: true`）时原地保缓存并标 `lazyDirty`，待下次新派活/压缩/兜底时再刷新。
		if (session.retained !== undefined && session.retained.scope !== fresh.scope) {
			const isPureTaskDrain =
				fresh.reanchor !== true &&
				session.retained.taskScopeBase !== undefined &&
				fresh.taskScopeBase !== undefined &&
				session.retained.taskScopeBase === fresh.taskScopeBase &&
				session.retained.taskScopeEntries !== undefined &&
				fresh.taskScopeEntries !== undefined &&
				Object.entries(fresh.taskScopeEntries).every(
					([id, sig]) => session.retained!.taskScopeEntries![id] === sig,
				);
			if (isPureTaskDrain) {
				if (!session.retained.lazyDirty) {
					session.retained.lazyDirty = true;
					session.retained.dirtyTurns = 0;
				}
			} else {
				reset();
			}
		}
		// 历史为空时锚定的块会在真实历史到来后卡在最前面，先重置一次让它落到尾部。
		// 钉在头部的块本来就在最前面，不适用。
		if (!pinned && session.retained !== undefined && session.retained.anchorIndex === 0 && base.length > 0) reset();
		// 系统消息出现/消失会让「头部之后那一格」变位置：重新算格子，不一致就重锚。
		if (pinned && session.retained !== undefined && session.retained.anchorIndex !== pinnedSlot(base)) reset();

		// 仅校验 `0 .. anchorIndex - 1` 的历史前缀：锚点之后的消息改写不会破坏锚点前缓存，
		// 若强行连带重置锚点反而会放大缓存失效范围。
		if (session.retained !== undefined) {
			const prefixLen = session.retained.anchorIndex;
			if (base.length < prefixLen || session.baseSnapshots.length < prefixLen) {
				reset();
			} else {
				for (let i = 0; i < prefixLen; i++) {
					if (!unchanged(session.baseSnapshots[i] ?? null, base[i])) {
						reset();
						break;
					}
				}
			}
		}

		// 锚点失效：越界、前面的消息变了、或者插进去会拆散工具调用与结果。
		const retained = session.retained;
		if (retained !== undefined) {
			if (retained.anchorIndex > base.length) reset();
			else if (retained.anchorIndex > 0 && !unchanged(retained.anchorSnapshot, base[retained.anchorIndex - 1])) reset();
			// 插在 0 位置前面没有调用可拆，只有中间插入才可能拆散。
			else if (retained.anchorIndex > 0 && splitsToolBatch(base[retained.anchorIndex])) reset();
		}
		// 一次性提醒必须让模型「这一轮」就看到，冻结的块做不到，只好重锚。
		if (fresh.reanchor === true) reset();

		// 兼容第三方透明压缩插件（如 billion-context）：
		// - Signal 1/2（显式 compress 结果或 [ACP] 标记）：当轮本就重建前缀，立刻免费搭便车重锚；
		// - Signal 3（事后观测到 prompt token 骤降）：降级为 dropDirty（走搭便车 + 8 轮短兜底），防刚重建的折叠缓存被二次击穿。
		if (session.retained !== undefined) {
			// 若锚点之后的消息被外部裁剪导致 base.length < prevScannedLen，将扫描游标回退到 anchorIndex，防止漏扫后续新标记。
			const effectivePrevScanned = prevScannedLen > base.length ? session.retained.anchorIndex : prevScannedLen;
			const scanStart = Math.max(effectivePrevScanned, session.retained.anchorIndex);
			const compressionSignal = detectExternalCompression(base, scanStart, session.retained);
			if (compressionSignal === "immediate") {
				reset();
			} else if (compressionSignal === "lazy") {
				if (!session.retained.lazyDirty) {
					session.retained.lazyDirty = true;
					session.retained.dirtyTurns = 0;
				}
				session.retained.dropDirty = true;
			}
		}

		// 慢变 lazyScope 搭便车重锚与兜底：
		// - 未变脏时保持原地冻结；
		// - 变脏后优先等压缩 / TTL 自然过期（免费搭便车）或强一致 scope 变更顺带刷新；
		// - 普通 lazyScope 兜底为 lazyReanchorTurns（默认 33 轮）；Signal 3 静默折叠兜底收紧为 min(lazyReanchorTurns, 8)。
		const nextLazyScope = fresh.lazyScope ?? "";
		if (session.retained !== undefined) {
			if (nextLazyScope !== session.retained.lazyScope) {
				if (!session.retained.lazyDirty) {
					session.retained.lazyDirty = true;
					session.retained.dirtyTurns = 0;
				}
			} else if (session.retained.lazyDirty && !session.retained.dropDirty && session.retained.scope === fresh.scope) {
				// 慢变状态又回到了冻结块一致的值（例如 pause 后迅速 resume），无需重锚。
				session.retained.lazyDirty = false;
				session.retained.dirtyTurns = 0;
			}

			if (session.retained.lazyDirty) {
				const idleMs = Math.max(0, nowMs - session.retained.lastApplyAt);
				if (Number.isFinite(this.cacheTtlMs) && this.cacheTtlMs > 0 && idleMs >= this.cacheTtlMs) {
					// 调用方显式开启了有限 TTL 阈值且空闲超限：顺手搭便车重锚。
					reset();
				} else {
					session.retained.dirtyTurns += 1;
					const turnLimit = session.retained.dropDirty
						? Math.min(this.lazyReanchorTurns, SIGNAL3_REANCHOR_TURNS)
						: this.lazyReanchorTurns;
					if (session.retained.dirtyTurns >= turnLimit) {
						reset();
					}
				}
			}
		}

		session.scannedBaseLen = base.length;
		session.lastReanchored = hadRetained && session.retained === undefined;
		if (session.retained === undefined) {
			const slot = pinned ? pinnedSlot(base) : base.length;
			// 仅对锚点之前的前缀建立快照（`0 .. slot - 1`），不为锚点之后的后续轮消息做无谓全量快照。
			const snapshots: Snapshot[] = [];
			for (let i = 0; i < slot; i++) snapshots.push(snapshotMessage(base[i]));
			session.baseSnapshots = snapshots;
			session.retained = {
				anchorIndex: slot,
				anchorSnapshot: slot === 0 ? null : (snapshots[slot - 1] ?? null),
				state: fresh.state,
				scope: fresh.scope,
				lazyScope: nextLazyScope,
				...(fresh.taskScopeBase !== undefined ? { taskScopeBase: fresh.taskScopeBase } : {}),
				...(fresh.taskScopeEntries !== undefined ? { taskScopeEntries: { ...fresh.taskScopeEntries } } : {}),
				lazyDirty: false,
				dropDirty: false,
				dirtyTurns: 0,
				lastApplyAt: nowMs,
				maxPromptTokens: 0,
			};
		} else {
			session.retained.lastApplyAt = nowMs;
		}
		const kept = session.retained;
		const messages: Array<T | LiveMessage> = [...base];
		if (kept !== undefined) messages.splice(kept.anchorIndex, 0, makeLiveMessage(kept.state));
		return messages;
	}

	/** 标记下一次 `apply()` 立即重锚（用于外部用户 CLI 修改状态，保留 `didReanchor` 遥测语义）。 */
	requestReanchor(sessionKey?: string): void {
		if (sessionKey === undefined) {
			for (const session of this.sessions.values()) session.pendingReanchor = true;
			return;
		}
		const session = this.sessions.get(sessionKey);
		if (session) session.pendingReanchor = true;
	}

	/** 当前保留的块（调试/测试用）。 */
	stateOf(sessionKey: string): string | undefined {
		return this.sessions.get(sessionKey)?.retained?.state;
	}

	/** 最近一次 `apply()` 是否因前置变化/reanchor/透明压缩/兜底刷新而重锚了状态块。 */
	didReanchor(sessionKey: string): boolean {
		return this.sessions.get(sessionKey)?.lastReanchored === true;
	}

	/** 丢掉保留副本：下一个请求会按最新状态重新锚定。 */
	clear(sessionKey?: string): void {
		if (sessionKey === undefined) this.sessions.clear();
		else this.sessions.delete(sessionKey);
	}
}
