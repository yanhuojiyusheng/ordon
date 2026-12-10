import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { tryFileLock, withFileLock } from "../../project/lock.js";
import { replaceFileAtomic } from "../../project/atomic-file.js";
import { describeTool } from "../../workflow/status.js";
import { summarizeMessage } from "./messages.js";
import { type StewardLanguage, fill, LIST_SEP, pickLang, TXT } from "./text.js";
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
/** 气泡过期时间：起点 + 4.8 秒（入账 ts 或按 `r` 重放的 now）；`motion: on` 时目标处于起飞/飞行阶段不画（见 render），单条即时消息抵达后约可见 3.1～4.0 秒；后到消息覆盖同一卡片气泡并重设过期；`motion: off` 不飞箭头，总按过期时间画；关闭视图不清空气泡。 */
const BUBBLE_TTL_MS = 4_800;
const BUBBLE_TEXT_MAX_COLS = 420;
const ACTIVITY_BUCKETS = 12;
const ACTIVITY_BUCKET_MS = 5_000;
const TRANSITION_TTL_MS = 500;
/** 历史回放时可安全还原参数摘要的非 shell 工具白名单（严守 M13：bash/codemode 等绝不还原历史参数）。 */
const SAFE_HYDRATE_ARG_TOOLS = new Set([
	"create_task",
	"update_task",
	"rework_task",
	"talk",
	"finish_task",
	"plan",
	"hire",
	"fire",
	"recall",
	"wait",
	"worktree",
	"get_task",
	"department",
	"pause",
	"resume",
	"read",
	"write",
	"edit",
	"ls",
	"find",
]);

const VALID_MESSAGE_KINDS = new Set<ViewMessageKind>([
	"assign",
	"talk",
	"finish",
	"receipt",
	"report",
	"escalate",
	"note",
	"handover",
	"roster",
	"user",
	"system",
]);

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
	timelineCursor: number;
}

/**
 * 视图内存数据源：
 * - 即使全屏视图未打开也持续记录 boss 流式输出、消息历史与成员活跃度；
 * - 视图打开时直接读取最新快照并订阅增量更新。
 */
export class ViewFeed {
	private messages: ViewMessage[] = [];
	/** 界面语言：视图每次渲染前由 `ViewConfig.language` 注入，缺省回退到英文播报。 */
	private lang: StewardLanguage = "en";
	private bubbles = new Map<string, CardBubble>();
	private activities = new Map<string, ActivitySeries>();
	private transitions = new Map<string, CardTransition>();
	private listeners = new Set<() => void>();
	private messageListeners = new Set<(msg: ViewMessage) => void>();

	private bossState: BossView["state"] = "idle";
	private bossModel: string | undefined;
	private bossThinking: string | undefined;
	private bossRunStartedAt: number | undefined;
	private bossPriorRunMs = 0;
	private bossTotalActiveMs = 0;
	private bossLastEventAt = Date.now();
	private bossTool: string | undefined;
	private bossRecent: string[] = [];
	private bossLiveTail = "";
	private bossWaitUntil: number | undefined;

	private isOpen = false;
	private unreadCount = 0;
	private unreadMessages: ViewMessage[] = [];
	/** 持久化消息流水线文件路径（`.pi/steward/logs/timeline.jsonl`）。 */
	private timelineFile: string | undefined;

	/**
	 * 仅测试注入点：timeline 启动压缩在「本轮读盘 + 裁剪完成、即将补读磁盘尾巴」处回调一次。
	 * 生产环境恒为 undefined，不产生任何副作用；用例借此把「压缩读盘之后的并发追加」摆进
	 * read→rename 窗口，验证补尾巴分支确实把追加行写进了产物。
	 */
	compactDrainHook: (() => void) | undefined;

	/**
	 * 仅测试注入点：启动压缩在「补读完磁盘尾巴、即将 rename」处回调一次（生产恒 undefined）。
	 * 追加方也持同一把锁之后，这段窗口里正常追加进不来；用例把窗口撑开，验证追加方确实被锁挡住。
	 */
	compactRenameHook: (() => void) | undefined;

	readonly prefs: ViewPreferences = {
		page: 0,
		scrollY: 0,
		timelineMode: "compact",
		filter: "all",
		selectedId: undefined,
		timelineCursor: 0,
	};

	onUpdate(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** 由视图层按 `ViewConfig.language` 注入界面语言（只影响本实例的播报兜底文案，不写盘、不做全局可变状态）。 */
	setLanguage(lang: StewardLanguage): void {
		this.lang = lang;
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

	/**
	 * 绑定项目级流水线持久化文件（`.pi/steward/logs/timeline.jsonl`，兼容读取旧位置 `.pi/steward/timeline.jsonl`），
	 * 启动或切换项目时自动恢复历史消息，且不触发气泡与未读角标。
	 */
	attachTimeline(filePath: string, legacyFilePath?: string): void {
		if (this.timelineFile === filePath) return;
		const switching = this.timelineFile !== undefined && this.timelineFile !== filePath;
		this.timelineFile = filePath;
		if (switching) {
			this.messages = [];
			this.bubbles.clear();
			this.unreadCount = 0;
			this.unreadMessages = [];
			this.bossRecent = [];
			this.bossLiveTail = "";
		}
		const loadFile = (path: string | undefined): { messages: ViewMessage[]; lineCount: number } => {
			if (!path || !existsSync(path)) return { messages: [], lineCount: 0 };
			const raw = readFileSync(path, "utf8");
			const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
			const loaded: ViewMessage[] = [];
			for (const line of lines) {
				const parsed = parseTimelineMessage(line, this.lang);
				if (parsed) loaded.push(parsed);
			}
			return { messages: loaded, lineCount: lines.length };
		};
		try {
			const legacy = legacyFilePath && legacyFilePath !== filePath ? loadFile(legacyFilePath) : { messages: [], lineCount: 0 };
			const current = loadFile(filePath);
			if (legacy.messages.length === 0 && current.messages.length === 0) return;
			const currentTrimmed = current.messages.length > MAX_MESSAGES ? current.messages.slice(-MAX_MESSAGES) : current.messages;
			// 若磁盘累计超出上限，启动时顺手压回最近 MAX_MESSAGES 条，防止无限膨胀（绝不改写旧路径文件）。
			// 压缩必须在锁内重读再落盘：拿锁前读到的内容可能已落后于其它进程的追加，
			// 直接拿旧快照 rename 会把 read→rename 窗口期写入的行整段丢掉（第 5 轮换防实测丢了 m-601）。
			// 拿不到锁就跳过本次压缩：既不阻塞启动，也不冒丢行的风险。
			if (current.lineCount > MAX_MESSAGES) {
				try {
					tryFileLock(`${filePath}.lock`, () => {
						const fresh = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
						const lines = fresh.split(/\r?\n/).filter((line) => line.trim().length > 0);
						if (lines.length <= MAX_MESSAGES) return true;
						const kept: string[] = [];
						for (const line of lines.slice(-MAX_MESSAGES)) {
							const parsed = parseTimelineMessage(line, this.lang);
							if (parsed) kept.push(JSON.stringify(parsed));
						}
						const tmp = `${filePath}.tmp.${process.pid}`;
						// rename 失败（目标被换成目录、权限不足）或钩子/补读抛错时，只清理本次独占创建的 tmp：日志目录不能越积越脏。
						replaceFileAtomic(tmp, filePath, (tmpPath) => {
							writeFileSync(tmpPath, `${kept.join("\n")}\n`, "utf8");
							// 测试注入点：生产环境恒空。放这里等于把「本轮读盘之后才到达的追加」摆到补读之前，
							// 删掉下面的补尾巴分支用例就会红。
							this.compactDrainHook?.();
							// rename 前再读一眼：本轮读盘之后才追加的行（写 timeline 的外进程并不持锁）也要并进产物，
							// 否则这些行写进的是马上被 rename 覆盖掉的旧 inode，等于凭空消失。
							const late = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
							if (late.startsWith(fresh)) {
								const appended = late.slice(fresh.length);
								if (appended.trim().length > 0) appendFileSync(tmpPath, appended, "utf8");
							}
							// 测试注入点：生产恒空。这里已经是 rename 前最后一刻——没有锁的追加方会落进旧 inode，
							// 持锁的追加方则会被挡在锁外，等 rename 之后才写。
							this.compactRenameHook?.();
						});
						return true;
					});
				} catch {
					// 压缩失败不影响本次恢复。
				}
			}
			const combined: ViewMessage[] = [];
			const seenLoaded = new Set<string>();
			for (const item of [...legacy.messages, ...currentTrimmed]) {
				const key = recordIdentity(item);
				if (seenLoaded.has(key)) continue;
				seenLoaded.add(key);
				combined.push(item);
			}
			const trimmed = combined.length > MAX_MESSAGES ? combined.slice(-MAX_MESSAGES) : combined;
			const existing = this.messages;
			const seen = new Set(trimmed.map((m) => recordIdentity(m)));
			const merged = [...trimmed, ...existing.filter((m) => !seen.has(recordIdentity(m)))].slice(-MAX_MESSAGES);
			this.messages = merged;
			this.notify();
		} catch {
			// 历史文件读取失败不阻塞启动。
		}
	}

	/** 清空内存中的流水线与实时状态（用于 `/steward clear`）。 */
	clearHistory(): void {
		this.messages = [];
		this.bubbles.clear();
		this.activities.clear();
		this.transitions.clear();
		this.unreadCount = 0;
		this.unreadMessages = [];
		this.bossRecent = [];
		this.bossLiveTail = "";
		this.bossRunStartedAt = undefined;
		this.bossPriorRunMs = 0;
		this.bossTotalActiveMs = 0;
		this.timelineFile = undefined;
		this.notify();
	}

	/** 从前台 Pi 会话历史恢复 boss 最近的文字输出与工具名（仅在内存尚空时执行，不含工具参数）。 */
	hydrateBossFromEntries(entries: readonly unknown[] | undefined): void {
		if (this.bossRecent.length > 0 || this.bossLiveTail || !Array.isArray(entries) || entries.length === 0) return;
		const lines: string[] = [];
		const bound = (line: string) => line.slice(-BOSS_LINE_MAX).replace(/^[\uDC00-\uDFFF]/, "");
		for (const raw of entries) {
			if (!raw || typeof raw !== "object") continue;
			const entry = raw as Record<string, unknown>;
			if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") continue;
			const msg = entry.message as Record<string, unknown>;
			if (msg.role !== "assistant") continue;
			const content = msg.content;
			if (typeof content === "string") {
				for (const line of content.split(/\r?\n/)) {
					if (line.trim()) lines.push(bound(line));
				}
				continue;
			}
			if (!Array.isArray(content)) continue;
			for (const part of content) {
				if (!part || typeof part !== "object") continue;
				const block = part as Record<string, unknown>;
				if (block.type === "text" && typeof block.text === "string") {
					for (const line of block.text.split(/\r?\n/)) {
						if (line.trim()) lines.push(bound(line));
					}
				} else if (block.type === "toolCall" && typeof block.name === "string" && block.name.trim()) {
					const toolName = block.name.trim();
					// M13：shell/脚本类工具只保留工具名，不还原可能含敏感信息的历史参数；协作与路径类工具展示可读摘要。
					const rawArgs = block.arguments ?? block.args ?? block.input;
					const desc = SAFE_HYDRATE_ARG_TOOLS.has(toolName) ? describeTool(toolName, rawArgs) : toolName;
					lines.push(`▸ ${desc}`);
				}
			}
		}
		if (lines.length > 0) {
			this.bossRecent = lines.slice(-BOSS_LOG_MAX);
			this.notify();
		}
	}

	// ---- boss 状态与实时输出 ----

	/** 从磁盘或 reload handoff 恢复 boss 的累计活跃时长、最近时间戳与未结束回合续计时长。 */
	hydrateBossTiming(input: { totalActiveMs?: number; lastEventAt?: number; priorRunMs?: number }): void {
		if (typeof input.totalActiveMs === "number" && Number.isFinite(input.totalActiveMs) && input.totalActiveMs > this.bossTotalActiveMs) {
			this.bossTotalActiveMs = input.totalActiveMs;
		}
		if (typeof input.lastEventAt === "number" && Number.isFinite(input.lastEventAt) && input.lastEventAt > 0 && this.bossState === "idle") {
			this.bossLastEventAt = input.lastEventAt;
		}
		if (typeof input.priorRunMs === "number" && Number.isFinite(input.priorRunMs) && input.priorRunMs > this.bossPriorRunMs) {
			this.bossPriorRunMs = input.priorRunMs;
		}
		this.notify();
	}

	/** reload 或关闭前结算 boss 当前运行段，返回待持久化/交接的计时快照。 */
	flushBossTiming(now = Date.now()): { totalActiveMs: number; lastEventAt: number; priorRunMs: number } {
		if (this.bossRunStartedAt !== undefined) {
			const seg = Math.max(0, now - this.bossRunStartedAt);
			if (seg > 0) {
				this.bossTotalActiveMs += seg;
				this.bossPriorRunMs += seg;
			}
			this.bossRunStartedAt = undefined;
			this.bossLastEventAt = now;
		}
		return {
			totalActiveMs: this.bossTotalActiveMs,
			lastEventAt: this.bossLastEventAt,
			priorRunMs: this.bossPriorRunMs,
		};
	}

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

	onBossSettled(now = Date.now()): { totalActiveMs: number; lastEventAt: number } {
		if (this.bossLiveTail) {
			this.bossRecent = [...this.bossRecent, this.bossLiveTail].slice(-BOSS_LOG_MAX);
			this.bossLiveTail = "";
		}
		this.bossTool = undefined;
		this.bossLastEventAt = now;
		if (this.bossWaitUntil && this.bossWaitUntil > now) {
			this.bossState = "waiting";
		} else {
			if (this.bossRunStartedAt !== undefined) {
				const seg = Math.max(0, now - this.bossRunStartedAt);
				if (seg > 0) this.bossTotalActiveMs += seg;
			}
			this.bossState = "idle";
			this.bossRunStartedAt = undefined;
			this.bossPriorRunMs = 0;
			this.bossWaitUntil = undefined;
		}
		this.notify();
		return { totalActiveMs: this.bossTotalActiveMs, lastEventAt: this.bossLastEventAt };
	}

	bossSnapshot(opts: {
		inMode: boolean;
		pendingHint?: string;
		waitingOn?: string[];
		cost: number;
		tokens: number;
		usage?: import("../../team/types.js").MemberUsage;
	}): BossView {
		return {
			state: this.bossState,
			inMode: opts.inMode,
			...(this.bossModel ? { model: this.bossModel } : {}),
			...(this.bossThinking ? { thinkingLevel: this.bossThinking } : {}),
			...(this.bossRunStartedAt !== undefined ? { runStartedAt: this.bossRunStartedAt } : {}),
			...(this.bossPriorRunMs > 0 ? { priorRunMs: this.bossPriorRunMs } : {}),
			...(this.bossTotalActiveMs > 0 ? { totalActiveMs: this.bossTotalActiveMs } : {}),
			lastEventAt: this.bossLastEventAt,
			...(this.bossTool ? { currentTool: this.bossTool } : {}),
			recent: this.bossRecent.slice(),
			...(this.bossLiveTail ? { liveTail: this.bossLiveTail } : {}),
			...(opts.pendingHint ? { pendingHint: opts.pendingHint } : {}),
			...(this.bossWaitUntil !== undefined ? { waitUntil: this.bossWaitUntil } : {}),
			...(opts.waitingOn?.length ? { waitingOn: opts.waitingOn } : {}),
			...(opts.usage ? { usage: opts.usage } : {}),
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
		const summary = summarizeMessage(input.summary);
		const detail = summarizeMessage(input.summary, BUBBLE_TEXT_MAX_COLS);
		const msg: ViewMessage = {
			id: randomUUID(),
			ts,
			from: input.from,
			fromLabel: input.fromLabel ?? defaultNodeLabel(input.from, this.lang),
			to: input.to,
			toLabel: input.toLabel ?? defaultNodeLabel(input.to, this.lang),
			kind: input.kind,
			...(input.ok !== undefined ? { ok: input.ok } : {}),
			...(input.taskId ? { taskId: input.taskId } : {}),
			summary,
			...(detail && detail !== summary ? { detail } : {}),
			...(input.department ? { department: input.department } : {}),
		};
		this.messages.push(msg);
		if (this.messages.length > MAX_MESSAGES) {
			this.messages.splice(0, this.messages.length - MAX_MESSAGES);
		}
		if (this.timelineFile) {
			const file = this.timelineFile;
			try {
				mkdirSync(dirname(file), { recursive: true });
				const line = `${JSON.stringify(msg)}\n`;
				// 追加与启动压缩共用同一把 `<timeline>.lock`：压缩持锁期间这里会等它让出，
				// 行就不会落进马上被 rename 覆盖掉的旧 inode（第 6 轮换防实测 8 路并发丢了 7/16 行）。
				// 等不到锁（理论上不该发生：压缩只持几个同步 syscall）就直接写，宁可冒极小的窗口风险，
				// 也不静默丢掉这一行。
				try {
					withFileLock(`${file}.lock`, () => {
						appendFileSync(file, fileEndsWithNewline(file) ? line : `\n${line}`, "utf8");
					});
				} catch {
					appendFileSync(file, fileEndsWithNewline(file) ? line : `\n${line}`, "utf8");
				}
			} catch {
				// 流水线落盘失败不影响主流程与内存展示。
			}
		}
		const bubbleText = detail || summary;
		this.bubbles.set(msg.to, {
			msg,
			...(bubbleText ? { text: bubbleText } : {}),
			expiresAt: ts + BUBBLE_TTL_MS,
		});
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
			const from = event.actor ?? "boss";
			const fromLabel = event.actorLabel ?? labelOf?.(from) ?? defaultNodeLabel(from, this.lang);
			const details: Array<{ name: string; codename: string; role?: string; department?: string }> = event.details?.length
				? event.details
				: event.names.map((name) => ({ name, codename: labelOf?.(name) ?? name }));
			const single = details.length === 1 ? details[0] : undefined;
			const to = event.action !== "fired" && single ? single.name : "system";
			const toLabel = single
				? single.codename
				: details.length > 0
					? fill(this.lang, TXT.unit.people, { n: details.length })
					: pickLang(this.lang, TXT.node.team);
			const whoList = details
				.map((item) => {
					const base = item.codename || item.name;
					return item.role ? `${base}·${item.role}` : base;
				})
				.join(pickLang(this.lang, LIST_SEP));
			const verb = pickLang(
				this.lang,
				event.action === "hired" ? TXT.feed.hired : event.action === "recalled" ? TXT.feed.recalled : TXT.feed.fired,
			);
			const noteSuffix = event.note ? fill(this.lang, TXT.feed.note, { note: event.note }) : "";
			const department = details.length === 1 ? details[0]?.department || undefined : undefined;
			this.pushMessage({
				from,
				fromLabel,
				to,
				toLabel,
				kind: "roster",
				ok: event.action !== "fired",
				summary: fill(this.lang, TXT.feed.summary, { verb, who: whoList || toLabel, note: noteSuffix }),
				...(department ? { department } : {}),
				ts: now,
			});
			return;
		}
		this.pushMessage({
			from: event.from,
			fromLabel: event.fromLabel ?? labelOf?.(event.from) ?? defaultNodeLabel(event.from, this.lang),
			to: event.to,
			toLabel: event.toLabel ?? labelOf?.(event.to) ?? defaultNodeLabel(event.to, this.lang),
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

	/** 重放一条历史消息时同步点亮目标卡片气泡，并从按下这一刻重新计算过期时间（起点 + 4.8 秒），与它是否仍在旧有效期内无关。 */
	triggerBubble(msg: ViewMessage, now = Date.now()): void {
		const text = msg.detail ?? msg.summary;
		this.bubbles.set(msg.to, {
			msg,
			...(text ? { text } : {}),
			expiresAt: now + BUBBLE_TTL_MS,
		});
		this.notify();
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

/**
 * timeline 记录的内容身份：同一记录在 legacy / current 两份文件里的拷贝必须归并为一条（迁移副本去重），
 * 但旧记录里 id 撞车、字段各有差异的两条消息绝不能被当成同一条吞掉。
 * 身份取「全部可观察字段」，只有逐字段一致才算同一记录（`detail`/`ok`/`department` 差异都算不同）。
 * 不含 `fromLabel`/`toLabel`：它们是展示层派生值，同一记录在迁移前后可能被补算成不同文案。
 * 新记录 ID 由 `randomUUID()` 直接生成，全局唯一，不再依赖进程内序号或旧记录的序号推导；
 * 旧版纯数字 `m-N` 只按只读兼容解析，既不参与新编号，也不会被新编号撞上。
 *
 * 编码用 `JSON.stringify` 而不是拼接分隔符：字段里出现任意字符（包括 `\u0000`、引号、反斜杠）
 * 都会被 JSON 转义成有边界的形式，所以 `from="a\0b"/to="c"` 与 `from="a"/to="b\0c"`
 * 这类「分隔符藏在字段内」的两条不同记录不会被编成同一个键。
 */
function recordIdentity(msg: ViewMessage): string {
	return JSON.stringify([
		msg.id,
		msg.ts,
		msg.from,
		msg.to,
		msg.kind,
		msg.ok ?? null,
		msg.taskId ?? null,
		msg.summary,
		msg.detail ?? null,
		msg.department ?? null,
	]);
}

function parseTimelineMessage(line: string, lang: StewardLanguage = "en"): ViewMessage | undefined {
	try {
		const raw = JSON.parse(line) as Record<string, unknown>;
		if (!raw || typeof raw !== "object") return undefined;
		if (typeof raw.id !== "string" || typeof raw.ts !== "number" || !Number.isFinite(raw.ts)) return undefined;
		if (typeof raw.from !== "string" || typeof raw.to !== "string" || typeof raw.summary !== "string") return undefined;
		const kind = raw.kind as ViewMessageKind;
		if (!VALID_MESSAGE_KINDS.has(kind)) return undefined;
		const summary = summarizeMessage(raw.summary);
		const detail =
			typeof raw.detail === "string" && raw.detail
				? summarizeMessage(raw.detail, BUBBLE_TEXT_MAX_COLS)
				: summarizeMessage(raw.summary, BUBBLE_TEXT_MAX_COLS);
		return {
			id: raw.id,
			ts: raw.ts,
			from: raw.from,
			fromLabel: typeof raw.fromLabel === "string" ? raw.fromLabel : defaultNodeLabel(raw.from, lang),
			to: raw.to,
			toLabel: typeof raw.toLabel === "string" ? raw.toLabel : defaultNodeLabel(raw.to, lang),
			kind,
			...(typeof raw.ok === "boolean" ? { ok: raw.ok } : {}),
			...(typeof raw.taskId === "string" && raw.taskId ? { taskId: raw.taskId } : {}),
			summary,
			...(detail && detail !== summary ? { detail } : {}),
			...(typeof raw.department === "string" && raw.department ? { department: raw.department } : {}),
		};
	} catch {
		return undefined;
	}
}

export function defaultNodeLabel(id: string, lang: StewardLanguage = "en"): string {
	if (id === "user") return pickLang(lang, TXT.node.you);
	if (id === "boss") return pickLang(lang, TXT.node.boss);
	if (id === "system" || id === "steward") return "⚙ steward";
	if (id.startsWith("dept:")) return fill(lang, TXT.node.inbox, { dept: id.slice(5) });
	return id;
}

/** 检查非空 JSONL 文件末尾是否为 `\n`：仅 ENOENT/0 字节返回 true；任何异常或短读保守返回 false，宁可多一空行也不粘坏记录。 */
function fileEndsWithNewline(filePath: string): boolean {
	let size = 0;
	try {
		size = statSync(filePath).size;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
	if (size <= 0) return true;
	let fd: number | undefined;
	try {
		fd = openSync(filePath, "r");
		const buf = Buffer.allocUnsafe(1);
		const read = readSync(fd, buf, 0, 1, size - 1);
		return read === 1 && buf[0] === 0x0a;
	} catch {
		return false;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// 忽略关闭句柄异常。
			}
		}
	}
}
