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
 *   - 历史被改写（压缩、恢复、编辑中间消息、工具结果错位）则丢弃保留副本重新锚定。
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
	/** 这块讲的是哪件事。scope 变了就重锚（换了任务、换了成败状态都算）。 */
	scope: string;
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

interface Retained {
	anchorIndex: number;
	/** 块前面那条消息在锚定时的样子，用来判断历史有没有被改写。 */
	anchorSnapshot: Snapshot;
	state: string;
	scope: string;
}

interface SessionRetention {
	retained: Retained | undefined;
	/** 上次请求里每条基础消息的样子；任何更早的改写都会让整段作废。 */
	baseSnapshots: Snapshot[];
}

/** 超过这个长度的字符串只留长度 + 哈希。 */
const RAW_STRING_MAX = 4096;
/** 递归深度上限，防御异常结构。 */
const MAX_DEPTH = 64;
/** 最多跟踪多少个 session（父 + 隔离运行）。超了淘汰最旧的，代价只是一次重锚。 */
export const MAX_TRACKED_SESSIONS = 8;

class LongString {
	constructor(
		readonly length: number,
		readonly hash: string,
	) {}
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

function makeLiveMessage(content: string): LiveMessage {
	return { role: "custom", customType: STEWARD_CONTEXT_TYPE, content, display: false, timestamp: 0 };
}

/**
 * 保留副本的管家。
 *
 * 用法：`apply(sessionKey, base, fresh)`；`fresh` 为 null 表示「这一轮什么都不该注入」，
 * 顺手清掉保留副本。`agent_settled` 时调 `clear(sessionKey)` 让下一轮重新锚定。
 */
export class LiveContext {
	private readonly sessions = new Map<string, SessionRetention>();
	/** 本次 apply 传进来的 fresh（pinned 时决定插在头部还是尾部）。 */
	private pinned = false;

	/** 重放（或首次锚定）注入块，返回要交给模型的消息数组。 */
	apply<T>(sessionKey: string, base: readonly T[], fresh: FreshBlock | null): Array<T | LiveMessage> {
		this.pinned = fresh?.pinned === true;
		if (fresh === null) {
			this.sessions.delete(sessionKey);
			return [...base];
		}
		let session = this.sessions.get(sessionKey);
		if (!session) {
			session = { retained: undefined, baseSnapshots: [] };
			if (this.sessions.size >= MAX_TRACKED_SESSIONS) {
				const oldest = this.sessions.keys().next();
				if (!oldest.done) this.sessions.delete(oldest.value);
			}
			this.sessions.set(sessionKey, session);
		}
		const reset = (): void => {
			session!.retained = undefined;
			session!.baseSnapshots = [];
		};

		// 换了任务 / 换了成败状态：旧块里的说法可能与新块冲突，直接作废。
		if (session.retained !== undefined && session.retained.scope !== fresh.scope) reset();
		// 历史为空时锚定的块会在真实历史到来后卡在最前面，先重置一次让它落到尾部。
		// 钉在头部的块本来就在最前面，不适用。
		if (!this.pinned && session.retained !== undefined && session.retained.anchorIndex === 0 && base.length > 0) reset();
		// 系统消息出现/消失会让「头部之后那一格」变位置：重新算格子，不一致就重锚。
		if (this.pinned && session.retained !== undefined && session.retained.anchorIndex !== pinnedSlot(base)) reset();

		// 任何比锚点更早的改写（压缩、中间消息被编辑、过滤变化）都会破坏前缀。
		if (session.baseSnapshots.length > base.length) reset();
		else {
			for (let i = 0; i < session.baseSnapshots.length; i++) {
				if (!unchanged(session.baseSnapshots[i] ?? null, base[i])) {
					reset();
					break;
				}
			}
		}
		const snapshots = session.baseSnapshots;
		for (let i = snapshots.length; i < base.length; i++) snapshots.push(snapshotMessage(base[i]));

		// 锚点失效：越界、前面的消息变了、或者插进去会拆散工具调用与结果。
		const retained = session.retained;
		if (retained !== undefined) {
			if (retained.anchorIndex > base.length) reset();
			else if (retained.anchorIndex > 0 && !unchanged(retained.anchorSnapshot, base[retained.anchorIndex - 1])) reset();
			// 插在 0 位置前面没有调用可拆，只有中间插入才可能拆散。
			else if (retained.anchorIndex > 0 && splitsToolBatch(base[retained.anchorIndex])) reset();
		}
		// 一次性提醒必须让模型「这一轮」看到，冻结的块做不到，只好重锚。
		if (fresh.reanchor === true) reset();

		if (session.retained === undefined) {
			const slot = this.pinned ? pinnedSlot(base) : base.length;
			session.retained = {
				anchorIndex: slot,
				anchorSnapshot: slot === 0 ? null : (snapshots[slot - 1] ?? null),
				state: fresh.state,
				scope: fresh.scope,
			};
		}
		const kept = session.retained;
		const messages: Array<T | LiveMessage> = [...base];
		if (kept !== undefined) messages.splice(kept.anchorIndex, 0, makeLiveMessage(kept.state));
		return messages;
	}

	/** 当前保留的块（调试/测试用）。 */
	stateOf(sessionKey: string): string | undefined {
		return this.sessions.get(sessionKey)?.retained?.state;
	}

	/** 丢掉保留副本：下一个请求会按最新状态重新锚定。 */
	clear(sessionKey?: string): void {
		if (sessionKey === undefined) this.sessions.clear();
		else this.sessions.delete(sessionKey);
	}
}
