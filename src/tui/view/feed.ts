import { describeTool } from "../../workflow/status.js";
import { summarizeMessage } from "./messages.js";
import type {
	BossView,
	CardBubble,
	CardTransition,
	TimelineMode,
	ViewFilter,
	ViewMessage,
	ViewMessageKind,
	VizEvent,
} from "./types.js";

const MAX_MESSAGES = 500;
const BOSS_LOG_MAX = 400;
const BOSS_LINE_MAX = 2_000;
const BUBBLE_TTL_MS = 3_000;
const ACTIVITY_BUCKETS = 12;
const ACTIVITY_BUCKET_MS = 5_000;
const TRANSITION_TTL_MS = 500;

interface ActivitySeries {
	bucketId: number;
	counts: number[];
}

export interface ViewPreferences {
	page: number;
	scrollY: number;
	timelineMode: TimelineMode;
	filter: ViewFilter;
	selectedId: string | undefined;
	paused: boolean;
	timelineCursor: number;
}

/**
 * 视图内存数据源：
 * - 即使全屏视图未打开也持续记录 boss 流式输出、消息历史与成员活跃度；
 * - 视图打开时直接读取最新快照并订阅增量更新。
 */
export class ViewFeed {
	private messages: ViewMessage[] = [];
	private nextMsgId = 1;
	private bubbles = new Map<string, CardBubble>();
	private activities = new Map<string, ActivitySeries>();
	private transitions = new Map<string, CardTransition>();
	private listeners = new Set<() => void>();
	private messageListeners = new Set<(msg: ViewMessage) => void>();

	private bossState: BossView["state"] = "idle";
	private bossModel: string | undefined;
	private bossThinking: string | undefined;
	private bossRunStartedAt: number | undefined;
	private bossLastEventAt = Date.now();
	private bossTool: string | undefined;
	private bossRecent: string[] = [];
	private bossLiveTail = "";
	private bossWaitUntil: number | undefined;

	private isOpen = false;
	private unreadCount = 0;
	private unreadMessages: ViewMessage[] = [];

	readonly prefs: ViewPreferences = {
		page: 0,
		scrollY: 0,
		timelineMode: "compact",
		filter: "all",
		selectedId: undefined,
		paused: false,
		timelineCursor: 0,
	};

	onUpdate(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	onMessage(listener: (msg: ViewMessage) => void): () => void {
		this.messageListeners.add(listener);
		return () => this.messageListeners.delete(listener);
	}

	private notify(): void {
		for (const listener of this.listeners) {
			try {
				listener();
			} catch {
				// 视图回调异常不得拖垮主流程。
			}
		}
	}

	/** 运行时状态变更时通知视图刷新。 */
	poke(): void {
		this.notify();
	}

	markOpened(): ViewMessage[] {
		this.isOpen = true;
		const replay = this.unreadMessages.slice(-3);
		this.unreadMessages = [];
		return replay;
	}

	markClosed(): void {
		this.isOpen = false;
		this.unreadCount = 0;
		this.unreadMessages = [];
	}

	get unreadWhileClosed(): number {
		return this.unreadCount;
	}

	clearUnreadBadge(): void {
		this.unreadCount = 0;
	}

	// ---- boss 状态与实时输出 ----

	setBossModel(model: string | undefined, thinkingLevel?: string): void {
		this.bossModel = model;
		this.bossThinking = thinkingLevel;
		this.notify();
	}

	onBossTurnStart(now = Date.now()): void {
		this.bossState = "running";
		this.bossRunStartedAt ??= now;
		this.bossLastEventAt = now;
		this.bossWaitUntil = undefined;
		this.notify();
	}

	onBossTextDelta(delta: string, now = Date.now()): void {
		if (!delta) return;
		this.bossState = "running";
		this.bossRunStartedAt ??= now;
		this.bossLastEventAt = now;
		this.bossWaitUntil = undefined;
		const parts = (this.bossLiveTail + delta).split(/\r?\n/);
		const tail = parts.pop() ?? "";
		const bound = (line: string) => line.slice(-BOSS_LINE_MAX).replace(/^[\uDC00-\uDFFF]/, "");
		if (parts.length > 0) {
			const complete = parts.slice(-BOSS_LOG_MAX).map(bound);
			this.bossRecent = [...this.bossRecent, ...complete].slice(-BOSS_LOG_MAX);
		}
		this.bossLiveTail = bound(tail);
		this.notify();
	}

	onBossToolStart(toolName: string, args: unknown, now = Date.now()): void {
		this.bossState = "running";
		this.bossRunStartedAt ??= now;
		this.bossLastEventAt = now;
		this.bossWaitUntil = undefined;
		const summary = describeTool(toolName, args);
		this.bossTool = summary;
		if (this.bossLiveTail) {
			this.bossRecent = [...this.bossRecent, this.bossLiveTail].slice(-BOSS_LOG_MAX);
			this.bossLiveTail = "";
		}
		this.bossRecent = [...this.bossRecent, `▸ ${summary}`].slice(-BOSS_LOG_MAX);
		this.notify();
	}

	onBossToolEnd(now = Date.now()): void {
		this.bossTool = undefined;
		this.bossLastEventAt = now;
		this.notify();
	}

	onBossWait(deadlineEpochMs: number, now = Date.now()): void {
		this.bossState = "waiting";
		this.bossWaitUntil = deadlineEpochMs;
		this.bossTool = undefined;
		this.bossLastEventAt = now;
		this.notify();
	}

	onBossSettled(now = Date.now()): void {
		if (this.bossLiveTail) {
			this.bossRecent = [...this.bossRecent, this.bossLiveTail].slice(-BOSS_LOG_MAX);
			this.bossLiveTail = "";
		}
		this.bossTool = undefined;
		this.bossLastEventAt = now;
		if (this.bossWaitUntil && this.bossWaitUntil > now) {
			this.bossState = "waiting";
		} else {
			this.bossState = "idle";
			this.bossRunStartedAt = undefined;
			this.bossWaitUntil = undefined;
		}
		this.notify();
	}

	bossSnapshot(opts: { inMode: boolean; pendingHint?: string; cost: number; tokens: number }): BossView {
		return {
			state: this.bossState,
			inMode: opts.inMode,
			...(this.bossModel ? { model: this.bossModel } : {}),
			...(this.bossThinking ? { thinkingLevel: this.bossThinking } : {}),
			...(this.bossRunStartedAt !== undefined ? { runStartedAt: this.bossRunStartedAt } : {}),
			lastEventAt: this.bossLastEventAt,
			...(this.bossTool ? { currentTool: this.bossTool } : {}),
			recent: this.bossRecent.slice(),
			...(this.bossLiveTail ? { liveTail: this.bossLiveTail } : {}),
			...(opts.pendingHint ? { pendingHint: opts.pendingHint } : {}),
			...(this.bossWaitUntil !== undefined ? { waitUntil: this.bossWaitUntil } : {}),
			cost: opts.cost,
			tokens: opts.tokens,
		};
	}

	// ---- 消息、气泡与活跃度 ----

	pushMessage(input: {
		from: string;
		fromLabel?: string;
		to: string;
		toLabel?: string;
		kind: ViewMessageKind;
		ok?: boolean;
		taskId?: string;
		summary: string;
		department?: string;
		ts?: number;
	}): ViewMessage {
		const ts = input.ts ?? Date.now();
		const msg: ViewMessage = {
			id: `m-${this.nextMsgId++}`,
			ts,
			from: input.from,
			fromLabel: input.fromLabel ?? defaultNodeLabel(input.from),
			to: input.to,
			toLabel: input.toLabel ?? defaultNodeLabel(input.to),
			kind: input.kind,
			...(input.ok !== undefined ? { ok: input.ok } : {}),
			...(input.taskId ? { taskId: input.taskId } : {}),
			summary: summarizeMessage(input.summary),
			...(input.department ? { department: input.department } : {}),
		};
		this.messages.push(msg);
		if (this.messages.length > MAX_MESSAGES) {
			this.messages.splice(0, this.messages.length - MAX_MESSAGES);
		}
		this.bubbles.set(msg.to, { msg, expiresAt: ts + BUBBLE_TTL_MS });
		if (!this.isOpen) {
			this.unreadCount += 1;
			this.unreadMessages.push(msg);
			if (this.unreadMessages.length > 16) this.unreadMessages.shift();
		}
		for (const listener of this.messageListeners) {
			try {
				listener(msg);
			} catch {
				// 忽略单监听异常。
			}
		}
		this.notify();
		return msg;
	}

	ingestVizEvent(event: VizEvent, labelOf?: (id: string) => string): void {
		const now = event.ts ?? Date.now();
		if (event.kind === "member_activity") {
			this.recordActivity(event.name, now);
			return;
		}
		if (event.kind === "roster_event") {
			const transKind = event.action === "fired" ? "exit" : "enter";
			for (const name of event.names) {
				this.transitions.set(name, { kind: transKind, startedAt: now });
			}
			this.notify();
			return;
		}
		this.pushMessage({
			from: event.from,
			fromLabel: event.fromLabel ?? labelOf?.(event.from) ?? defaultNodeLabel(event.from),
			to: event.to,
			toLabel: event.toLabel ?? labelOf?.(event.to) ?? defaultNodeLabel(event.to),
			kind: event.messageKind,
			ok: event.ok,
			taskId: event.taskId,
			summary: event.summary,
			department: event.department,
			ts: now,
		});
	}

	markDeadTransition(name: string, now = Date.now()): void {
		this.transitions.set(name, { kind: "dead", startedAt: now });
		this.notify();
	}

	recordActivity(name: string, now = Date.now()): void {
		const bucketId = Math.floor(now / ACTIVITY_BUCKET_MS);
		let series = this.activities.get(name);
		if (!series) {
			series = { bucketId, counts: new Array<number>(ACTIVITY_BUCKETS).fill(0) };
			this.activities.set(name, series);
		}
		advanceSeries(series, bucketId);
		series.counts[ACTIVITY_BUCKETS - 1] = (series.counts[ACTIVITY_BUCKETS - 1] ?? 0) + 1;
	}

	activityOf(name: string, now = Date.now()): number[] {
		const series = this.activities.get(name);
		if (!series) return new Array<number>(ACTIVITY_BUCKETS).fill(0);
		advanceSeries(series, Math.floor(now / ACTIVITY_BUCKET_MS));
		return series.counts.slice();
	}

	allMessages(): ViewMessage[] {
		return this.messages.slice();
	}

	activeBubbles(now = Date.now()): Record<string, CardBubble> {
		const out: Record<string, CardBubble> = {};
		for (const [key, bubble] of this.bubbles) {
			if (bubble.expiresAt > now) out[key] = bubble;
			else this.bubbles.delete(key);
		}
		return out;
	}

	activeTransitions(now = Date.now()): Record<string, CardTransition> {
		const out: Record<string, CardTransition> = {};
		for (const [key, tr] of this.transitions) {
			if (now - tr.startedAt < TRANSITION_TTL_MS) out[key] = tr;
			else this.transitions.delete(key);
		}
		return out;
	}

	hasActiveEffects(now = Date.now()): boolean {
		for (const bubble of this.bubbles.values()) {
			if (bubble.expiresAt > now) return true;
		}
		for (const tr of this.transitions.values()) {
			if (now - tr.startedAt < TRANSITION_TTL_MS) return true;
		}
		return this.bossState === "running";
	}
}

function advanceSeries(series: ActivitySeries, targetBucket: number): void {
	const diff = targetBucket - series.bucketId;
	if (diff <= 0) return;
	if (diff >= ACTIVITY_BUCKETS) {
		series.counts.fill(0);
	} else {
		series.counts.splice(0, diff);
		while (series.counts.length < ACTIVITY_BUCKETS) series.counts.push(0);
	}
	series.bucketId = targetBucket;
}

export function defaultNodeLabel(id: string): string {
	if (id === "user") return "你";
	if (id === "boss") return "boss";
	if (id === "system" || id === "steward") return "⚙ steward";
	if (id.startsWith("dept:")) return `${id.slice(5)}收件箱`;
	return id;
}
