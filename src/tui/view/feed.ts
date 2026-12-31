import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, constants, fstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ProjectBusyError, tryFileLock, withFileLock } from "../../project/lock.js";
import { replaceFileAtomic } from "../../project/atomic-file.js";
import { logLockPath } from "../../project/paths.js";
import { redactCommandSecrets } from "../../workflow/report.js";
import { readRegularFileSync } from "../../workflow/safe-read-file.js";
import { describeTool } from "../../workflow/status.js";
import { summarizeMessage } from "./messages.js";
import { type OrdonLanguage, fill, LIST_SEP, pickLang, TXT } from "./text.js";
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
/**
 * Bound for a timeline append waiting on the shared `<timeline>.lock`. Startup compaction can hold it while it reads and
 * rewrites a large log, so an append must never wait unbounded on the TUI's main thread (#15); past this bound it goes to
 * the per-message pending spool instead (#32), which is durable and can never land in the inode compaction is renaming away.
 */
const TIMELINE_APPEND_LOCK_MS = 200;
/**
 * Age past which a private `.tmp` write inside the spool is an orphan, not a write still in flight: `writeFileSync` + `renameSync`
 * of one line take milliseconds, so a minute-old temp file can only be left over from a writer that crashed in between (#49).
 */
const STALE_PENDING_TMP_MS = 60_000;
const BOSS_LOG_MAX = 400;
const BOSS_LINE_MAX = 2_000;
/**
 * Raw live-tail retention window for M13: the visible tail is only the last `BOSS_LINE_MAX` chars, but redaction must
 * still see the whole credential header whose name sits just before that window, so the raw (unredacted) tail keeps
 * extra leading context and only the redacted result is clipped for display.
 */
const BOSS_RAW_TAIL_MAX = BOSS_LINE_MAX * 4;

/** M13: redact before clipping so a credential header sliced by a clip boundary can never expose its value. */
function boundLine(line: string): string {
	return redactCommandSecrets(line).slice(-BOSS_LINE_MAX).replace(/^[\uDC00-\uDFFF]/, "");
}

/** Clip the raw live tail to its retention window without splitting a trailing surrogate pair. */
function clipRawTail(tail: string): string {
	return tail.slice(-BOSS_RAW_TAIL_MAX).replace(/^[\uDC00-\uDFFF]/, "");
}
/** Bubble lifetime: start + 4.8s (the credited ts, or now when replayed with `r`); with `motion: on` nothing is drawn while the target is taking off or in flight (see render), so a single instant message stays visible about 3.1–4.0s after arrival; a later message overrides the same card's bubble and resets the deadline; with `motion: off` no arrows fly and the bubble is always drawn until the deadline; closing the view does not clear bubbles. */
const BUBBLE_TTL_MS = 4_800;
const BUBBLE_TEXT_MAX_COLS = 420;
const ACTIVITY_BUCKETS = 12;
const ACTIVITY_BUCKET_MS = 5_000;
const TRANSITION_TTL_MS = 500;
/** Allowlist of non-shell tools whose argument summary may safely be restored during history replay (strict M13: bash/codemode and the like never restore historical arguments). */
const SAFE_HYDRATE_ARG_TOOLS = new Set([
	"create_wf",
	"update_wf",
	"finish_wf",
	"get_wf",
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
	"dept",
	"department",
	"pool",
	"board",
	"note",
	"deliver",
	"report",
	"pause",
	"resume",
	"read",
	"write",
	"edit",
	"ls",
	"find",
]);

const TEMP_POOL_DISSOLVED_NOTE_RE = /^temporary pool "([^"]+)" auto-dissolved$/;
const TEMP_DEPT_DISSOLVED_NOTE_RE = /^temporary department "([^"]+)" auto-dissolved$/;

/** Translate canonical system temporary-release roster notes into the active UI language while leaving custom notes intact. */
function localizeRosterNote(note: string, lang: OrdonLanguage): string {
	if (note === "temporary auto-release") return pickLang(lang, TXT.feed.noteTemporaryAutoRelease);
	if (note === "temporary pool auto-dissolved") return pickLang(lang, TXT.feed.noteTemporaryPoolAutoDissolved);
	if (note === "temporary pool release") return pickLang(lang, TXT.feed.noteTemporaryPoolRelease);
	const poolMatch = TEMP_POOL_DISSOLVED_NOTE_RE.exec(note);
	if (poolMatch) return fill(lang, TXT.feed.noteTemporaryPoolAutoDissolvedNamed, { name: poolMatch[1]! });
	const deptMatch = TEMP_DEPT_DISSOLVED_NOTE_RE.exec(note);
	if (deptMatch) return fill(lang, TXT.feed.noteTemporaryDeptAutoDissolvedNamed, { name: deptMatch[1]! });
	return note;
}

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

/** Directory holding one complete sidecar file per timeline append that could not take the shared lock in time. */
function pendingTimelineDir(file: string): string {
	return `${file}.pending`;
}

/**
 * Publish one append line into the sidecar spool without touching the shared timeline.
 *
 * The write goes to a private `.tmp` name first and is renamed to its final `.jsonl` name only once complete, so a reader
 * draining the spool can never observe a half-written line; the final name is unique per append, so draining never has to
 * truncate a file another process may still be appending to.
 */
function writePendingTimelineLine(file: string, line: string): void {
	const dir = pendingTimelineDir(file);
	mkdirSync(dir, { recursive: true });
	// Also sweep here: spools drained by a locked writer are tidy, but a project whose lock stays unusable never drains, and
	// then only the next spool write can clean up after an earlier crash.
	sweepPendingTimelineTmp(file);
	const base = `${Date.now()}-${process.pid}-${randomUUID()}`;
	const tmp = join(dir, `${base}.tmp`);
	try {
		writeFileSync(tmp, line, "utf8");
		renameSync(tmp, join(dir, `${base}.jsonl`));
	} catch (error) {
		// A failure between the private write and its rename (crash-free but throwing sync call: full disk, permission, target
		// vanished) must not leave this call's temp file behind — the spool is drained by name, so it would never be collected.
		// Only this call's own tmp is removed; a concurrent writer's temp belongs to that writer.
		try {
			unlinkSync(tmp);
		} catch {
			// Already gone (the rename half-succeeded) or unremovable: nothing left to do here.
		}
		throw error;
	}
}

/**
 * Remove spool `.tmp` files older than {@link STALE_PENDING_TMP_MS}; anything younger may belong to a writer that is
 * between its private write and its rename right now (other processes spool without holding the timeline lock) and is kept.
 * Never throws: an unreadable or vanished entry simply means the sweep had nothing to do there.
 */
function sweepPendingTimelineTmp(file: string, now = Date.now()): void {
	const dir = pendingTimelineDir(file);
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return;
	}
	for (const name of names) {
		if (!name.endsWith(".tmp")) continue;
		const path = join(dir, name);
		try {
			if (now - statSync(path).mtimeMs >= STALE_PENDING_TMP_MS) unlinkSync(path);
		} catch {
			// Another process swept it first, or it is unreadable/unremovable: keep going.
		}
	}
}

/** Complete sidecar files in creation-name order; missing directory or unreadable entries simply yield none. */
function pendingTimelineFiles(file: string): string[] {
	try {
		return readdirSync(pendingTimelineDir(file))
			.filter((name) => name.endsWith(".jsonl"))
			.sort()
			.map((name) => join(pendingTimelineDir(file), name));
	} catch {
		return [];
	}
}

/**
 * Fold the sidecar spool back into the timeline. Callers must hold `<timeline>.lock`: this is the only writer allowed to
 * append to the timeline besides pushMessage's own locked append, so a compaction rename can never race these lines.
 * Each file is removed only after its line was appended; a crash in between can at worst duplicate a line, which recovery
 * dedupes by message identity, never lose one.
 */
function drainPendingTimeline(file: string): void {
	// Sweep first: an orphaned `.tmp` from a crashed writer is garbage, while a fresh one may be a live writer's private write.
	sweepPendingTimelineTmp(file);
	for (const pending of pendingTimelineFiles(file)) {
		try {
			// Non-blocking read: a FIFO/special sidecar is left for the next drain instead of hanging.
			const raw = readRegularFileSync(pending);
			if (raw === undefined) continue;
			if (raw.trim().length > 0) {
				appendFileSync(file, `${fileEndsWithNewline(file) ? "" : "\n"}${raw.trim()}\n`, "utf8");
			}
			unlinkSync(pending);
		} catch {
			// Keep this sidecar for the next drain instead of dropping the line.
		}
	}
}

/** Lines still sitting in the spool (for recovery, even when the lock was unavailable at attach time). */
function readPendingTimelineLines(file: string): string[] {
	const lines: string[] = [];
	for (const pending of pendingTimelineFiles(file)) {
		try {
			// Non-blocking read: a FIFO/special sidecar is skipped instead of hanging attach.
			const raw = readRegularFileSync(pending);
			if (raw === undefined) continue;
			for (const line of raw.split(/\r?\n/)) {
				if (line.trim().length > 0) lines.push(line);
			}
		} catch {
			// An unreadable sidecar will be retried by the next drain.
		}
	}
	return lines;
}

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
 * In-memory data source for the view:
 * - it keeps recording boss streaming output, message history and member activity even while the full-screen view is closed;
 * - when the view opens it reads the latest snapshot directly and subscribes to incremental updates.
 */
export class ViewFeed {
	private messages: ViewMessage[] = [];
	/** UI language: injected from `ViewConfig.language` before every render, falling back to English announcements. */
	private lang: OrdonLanguage = "en";
	private bubbles = new Map<string, CardBubble>();
	private activities = new Map<string, ActivitySeries>();
	private transitions = new Map<string, CardTransition>();
	private listeners = new Set<() => void>();
	private streamListeners = new Set<(member: string) => void>();
	private messageListeners = new Set<(msg: ViewMessage) => void>();

	private bossState: BossView["state"] = "idle";
	private bossModel: string | undefined;
	private bossThinking: string | undefined;
	private bossRunStartedAt: number | undefined;
	private bossWaitStartedAt: number | undefined;
	private bossPriorRunMs = 0;
	private bossTotalActiveMs = 0;
	private bossLastEventAt = Date.now();
	private bossTool: string | undefined;
	private bossRecent: string[] = [];
	private bossLiveTail = "";
	private bossLiveThinking = "";
	private bossLiveReply = "";
	private bossWaitUntil: number | undefined;

	private isOpen = false;
	private unreadCount = 0;
	private unreadMessages: ViewMessage[] = [];
	/** Path of the persisted message pipeline file in the active team root (`.pi/ordon/teams/<name>/logs/timeline.jsonl`). */
	private timelineFile: string | undefined;

	/**
	 * Test-only injection point: startup compaction calls it once at "this round's read is done and trimmed, about to re-read the disk tail".
	 * It is always undefined in production and has no side effects; tests use it to place a concurrent append made after the compaction
	 * inside the read→rename window and verify the tail-recovery branch really writes those appended lines into the output.
	 */
	compactDrainHook: (() => void) | undefined;

	/**
	 * Test-only injection point: startup compaction calls it once at "tail re-read done, about to rename" (always undefined in production).
	 * Once appenders hold the same lock they cannot get in during that window; tests widen the window to verify appenders really are blocked by the lock.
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

	/** Subscribe only to lightweight live-streaming updates (`text_delta` / `tool_update`) without dirtying heavy panels like `/ordon cost`. */
	onStream(listener: (member: string) => void): () => void {
		this.streamListeners.add(listener);
		return () => this.streamListeners.delete(listener);
	}

	/** UI language injected by the view layer from `ViewConfig.language` (only affects this instance's announcement fallback text; never persisted, no global mutable state). */
	setLanguage(lang: OrdonLanguage): void {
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
				// A view callback throwing must not take the main flow down.
			}
		}
	}

	/** Notify the view to refresh when runtime state changes. */
	poke(): void {
		this.notify();
	}

	/** Notify stream-aware views (`OrdonViewComponent`) that one member emitted live text/heartbeat output. */
	pokeStream(member: string): void {
		for (const listener of this.streamListeners) {
			try {
				listener(member);
			} catch {
				// A view callback throwing must not take the main flow down.
			}
		}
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
	 * Bind the active team's pipeline persistence file (`.pi/ordon/teams/<name>/logs/timeline.jsonl`, also reading the legacy flat location in the same team root `<paths.root>/timeline.jsonl`),
	 * restoring history messages automatically on startup or project switch without triggering bubbles or unread badges.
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
			if (!path) return { messages: [], lineCount: 0 };
			// Non-blocking read: a FIFO/special timeline path reads as no history instead of hanging attach.
			const raw = readRegularFileSync(path);
			if (raw === undefined) return { messages: [], lineCount: 0 };
			const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
			const loaded: ViewMessage[] = [];
			for (const line of lines) {
				const parsed = parseTimelineMessage(line, this.lang);
				if (parsed) loaded.push(parsed);
			}
			return { messages: loaded, lineCount: lines.length };
		};
		try {
			// Sweep the spool's orphaned `.tmp` files even when the timeline lock is unavailable (the drain below then never runs).
			sweepPendingTimelineTmp(filePath);
			// Fold completed sidecar appends back before loading, whenever the lock is free right now (non-blocking: a concurrent
			// compaction keeps them in the spool, where they are still loaded below and drained by the next locked writer).
			try {
				tryFileLock(logLockPath(filePath), () => {
					drainPendingTimeline(filePath);
					return true;
				});
			} catch {
				// A spool/drain failure must not block startup; the closed sidecars stay put and are retried later.
			}
			const legacy = legacyFilePath && legacyFilePath !== filePath ? loadFile(legacyFilePath) : { messages: [], lineCount: 0 };
			const current = loadFile(filePath);
			// Sidecars still in the spool belong to the current timeline: merge them into the in-memory history even when they
			// could not be drained above, so a late append is visible immediately and is not re-ordered behind a restart.
			for (const line of readPendingTimelineLines(filePath)) {
				const parsed = parseTimelineMessage(line, this.lang);
				if (parsed) current.messages.push(parsed);
			}
			const currentTrimmed = current.messages.length > MAX_MESSAGES ? current.messages.slice(-MAX_MESSAGES) : current.messages;
			// If the on-disk total exceeds the cap, compact it back to the latest MAX_MESSAGES entries at startup to avoid unbounded growth (legacy-path files are never rewritten).
			// Compaction must re-read inside the lock before writing: what we read before taking the lock may already lag behind appends from other processes,
			// and renaming that stale snapshot would drop whole blocks of lines written during the read→rename window (the 5th hardening round measured m-601 lost).
			// If the lock is unavailable, skip this compaction: it neither blocks startup nor risks losing lines.
			if (current.lineCount > MAX_MESSAGES) {
				try {
					tryFileLock(logLockPath(filePath), () => {
						// Spooled appends are legal timeline lines: merge them before the fresh read so the trim decision and the
						// retained window below see the complete latest content.
						drainPendingTimeline(filePath);
						const fresh = readRegularFileSync(filePath) ?? "";
						const lines = fresh.split(/\r?\n/).filter((line) => line.trim().length > 0);
						if (lines.length <= MAX_MESSAGES) return true;
						const kept: string[] = [];
						for (const line of lines.slice(-MAX_MESSAGES)) {
							const parsed = parseTimelineMessage(line, this.lang);
							if (parsed) kept.push(JSON.stringify(parsed));
						}
						const tmp = `${filePath}.tmp.${process.pid}`;
						// On rename failure (target replaced by a directory, insufficient permissions) or a hook/tail-recovery throw, only clean up the tmp created exclusively by this round: the log directory must not accumulate garbage.
						replaceFileAtomic(tmp, filePath, (tmpPath) => {
							writeFileSync(tmpPath, `${kept.join("\n")}\n`, "utf8");
							// Test injection point: always empty in production. Putting it here places "an append that arrived after this round's read" before tail recovery;
							// deleting the tail-recovery branch below makes the test go red.
							this.compactDrainHook?.();
							// Look once more before renaming: lines appended after this round's read (the external process writing the timeline holds no lock) must be merged into the output too,
							// otherwise those lines end up in the old inode that rename is about to replace, i.e. they vanish into thin air.
							const late = readRegularFileSync(filePath) ?? "";
							if (late.startsWith(fresh)) {
								const appended = late.slice(fresh.length);
								if (appended.trim().length > 0) appendFileSync(tmpPath, appended, "utf8");
							}
							// Test injection point: always empty in production. This is the last moment before rename — lock-free appenders land in the old inode,
							// while lock-holding appenders are kept outside the lock and only write after the rename.
							this.compactRenameHook?.();
						});
						return true;
					});
				} catch {
					// A failed compaction does not affect this restore.
				}
			}
			// The early return must come after compaction: a file with zero parseable records (all-corrupt lines) still has to be
			// capped by its physical line count, otherwise it grows without bound.
			if (legacy.messages.length === 0 && current.messages.length === 0) return;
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
			// A failed history file read does not block startup.
		}
	}

	/** Clear the in-memory pipeline and live state (used by `/ordon clear`). */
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
		this.bossWaitStartedAt = undefined;
		this.bossPriorRunMs = 0;
		this.bossTotalActiveMs = 0;
		this.bossWaitUntil = undefined;
		this.bossState = "idle";
		this.timelineFile = undefined;
		this.notify();
	}

	/** Restore boss's most recent text output and tool names from the foreground Pi session history (only while memory is still empty; tool arguments excluded). `lang` defaults to this feed's UI language and may be injected explicitly because hydration runs before the first render's `setLanguage`. */
	hydrateBossFromEntries(entries: readonly unknown[] | undefined, lang: OrdonLanguage = this.lang): void {
		if (this.bossRecent.length > 0 || this.bossLiveTail || !Array.isArray(entries) || entries.length === 0) return;
		const lines: string[] = [];
		// M13: every restored line (assistant text and tool summaries alike) is redacted before clipping so secrets never reach the canvas.
		for (const raw of entries) {
			if (!raw || typeof raw !== "object") continue;
			const entry = raw as Record<string, unknown>;
			if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") continue;
			const msg = entry.message as Record<string, unknown>;
			if (msg.role !== "assistant") continue;
			const content = msg.content;
			if (typeof content === "string") {
				for (const line of content.split(/\r?\n/)) {
					if (line.trim()) lines.push(boundLine(line));
				}
				continue;
			}
			if (!Array.isArray(content)) continue;
			for (const part of content) {
				if (!part || typeof part !== "object") continue;
				const block = part as Record<string, unknown>;
				if (block.type === "text" && typeof block.text === "string") {
					for (const line of block.text.split(/\r?\n/)) {
						if (line.trim()) lines.push(boundLine(line));
					}
				} else if (block.type === "toolCall" && typeof block.name === "string" && block.name.trim()) {
					const toolName = block.name.trim();
					// M13: shell/script tools keep only the tool name, never restoring historical arguments that may contain secrets; collaboration and path tools show a readable summary.
					const rawArgs = block.arguments ?? block.args ?? block.input;
					const desc = SAFE_HYDRATE_ARG_TOOLS.has(toolName) ? describeTool(toolName, rawArgs, lang) : toolName;
					lines.push(`▸ ${boundLine(desc)}`);
				}
			}
		}
		if (lines.length > 0) {
			this.bossRecent = lines.slice(-BOSS_LOG_MAX);
			this.notify();
		}
	}

	// ---- boss state and live output ----

	/** Restore boss's accumulated active time, latest timestamp and continuation time of the unfinished turn from disk or the reload handoff. */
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

	/**
	 * Close the current active boss segment (`running` or `waiting`) into `bossTotalActiveMs`.
	 * Active time accumulates both running and waiting spans while excluding `idle`; every entry into `running` or `waiting`
	 * starts its own count-up timer from 0.
	 */
	private settleBossActiveSegment(now: number, keepPrior = false): void {
		const start = this.bossRunStartedAt ?? this.bossWaitStartedAt;
		if (start !== undefined) {
			const seg = Math.max(0, now - start);
			if (seg > 0) {
				this.bossTotalActiveMs += seg;
				if (keepPrior) this.bossPriorRunMs += seg;
			}
			this.bossRunStartedAt = undefined;
			this.bossWaitStartedAt = undefined;
		}
		if (!keepPrior) this.bossPriorRunMs = 0;
	}

	private enterBossRunning(now: number): void {
		if (this.bossState !== "running") {
			this.settleBossActiveSegment(now, false);
			this.bossState = "running";
			this.bossRunStartedAt = now;
		} else {
			this.bossRunStartedAt ??= now;
		}
		this.bossWaitStartedAt = undefined;
		this.bossWaitUntil = undefined;
		this.bossLastEventAt = now;
	}

	/** Settle boss's current active segment (`running` or `waiting`) before reload or close and return the timing snapshot to persist/hand over. */
	flushBossTiming(now = Date.now()): { totalActiveMs: number; lastEventAt: number; priorRunMs: number } {
		const hadActive = this.bossRunStartedAt !== undefined || this.bossWaitStartedAt !== undefined;
		this.settleBossActiveSegment(now, true);
		if (hadActive) this.bossLastEventAt = now;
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
		this.bossLiveThinking = "";
		this.bossLiveReply = "";
		this.enterBossRunning(now);
		this.notify();
	}

	onBossTextDelta(delta: string, now = Date.now(), thinking = false): void {
		if (!delta) return;
		this.enterBossRunning(now);
		const appendStream = (prev: string): string => {
			const combined = prev + delta;
			if (combined.length <= 16_000) return combined;
			const cut = combined.length - 16_000;
			const nl = combined.indexOf("\n", cut);
			if (nl >= 0 && nl < combined.length - 1) return combined.slice(nl + 1);
			return combined.slice(cut).replace(/^[\uDC00-\uDFFF]/, "");
		};
		if (thinking) {
			this.bossLiveThinking = appendStream(this.bossLiveThinking);
		} else {
			this.bossLiveReply = appendStream(this.bossLiveReply);
		}
		const parts = (this.bossLiveTail + delta).split(/\r?\n/);
		const tail = parts.pop() ?? "";
		// M13: the raw tail stays unredacted so a secret split across deltas is still masked once the line is whole, and it is
		// retained past the visible window so redaction always sees the credential header; every exposed form goes through boundLine.
		if (parts.length > 0) {
			const complete = parts.slice(-BOSS_LOG_MAX).map(boundLine);
			this.bossRecent = [...this.bossRecent, ...complete].slice(-BOSS_LOG_MAX);
		}
		this.bossLiveTail = clipRawTail(tail);
		this.notify();
	}

	onBossToolStart(toolName: string, args: unknown, now = Date.now()): void {
		this.enterBossRunning(now);
		const summary = redactCommandSecrets(describeTool(toolName, args, this.lang));
		this.bossTool = summary;
		if (this.bossLiveTail) {
			this.bossRecent = [...this.bossRecent, boundLine(this.bossLiveTail)].slice(-BOSS_LOG_MAX);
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
		// Settle the finished run segment into `bossTotalActiveMs` and open a fresh wait segment starting at 0 (credited into active time too).
		this.settleBossActiveSegment(now, false);
		this.bossState = "waiting";
		this.bossWaitStartedAt = now;
		this.bossWaitUntil = deadlineEpochMs;
		this.bossTool = undefined;
		this.bossLiveThinking = "";
		this.bossLiveReply = "";
		this.bossLastEventAt = now;
		this.notify();
	}

	onBossSettled(now = Date.now(), options?: { forceIdle?: boolean }): { totalActiveMs: number; lastEventAt: number } {
		if (this.bossLiveTail) {
			this.bossRecent = [...this.bossRecent, boundLine(this.bossLiveTail)].slice(-BOSS_LOG_MAX);
			this.bossLiveTail = "";
		}
		this.bossLiveThinking = "";
		this.bossLiveReply = "";
		this.bossTool = undefined;
		this.bossLastEventAt = now;
		if (!options?.forceIdle && this.bossWaitUntil && this.bossWaitUntil > now) {
			if (this.bossState !== "waiting") {
				this.settleBossActiveSegment(now, false);
				this.bossState = "waiting";
				this.bossWaitStartedAt = now;
			} else {
				this.bossWaitStartedAt ??= now;
			}
		} else {
			this.settleBossActiveSegment(now, false);
			this.bossState = "idle";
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
			...(this.bossWaitStartedAt !== undefined ? { waitStartedAt: this.bossWaitStartedAt } : {}),
			...(this.bossPriorRunMs > 0 ? { priorRunMs: this.bossPriorRunMs } : {}),
			...(this.bossTotalActiveMs > 0 ? { totalActiveMs: this.bossTotalActiveMs } : {}),
			lastEventAt: this.bossLastEventAt,
			...(this.bossTool ? { currentTool: this.bossTool } : {}),
			recent: this.bossRecent.slice(),
			...(this.bossLiveTail ? { liveTail: boundLine(this.bossLiveTail) } : {}),
			...(this.bossLiveThinking ? { liveThinking: redactCommandSecrets(this.bossLiveThinking) } : {}),
			...(this.bossLiveReply ? { liveReply: redactCommandSecrets(this.bossLiveReply) } : {}),
			...(opts.pendingHint ? { pendingHint: opts.pendingHint } : {}),
			...(this.bossWaitUntil !== undefined ? { waitUntil: this.bossWaitUntil } : {}),
			...(opts.waitingOn?.length ? { waitingOn: opts.waitingOn } : {}),
			...(opts.usage ? { usage: opts.usage } : {}),
			cost: opts.cost,
			tokens: opts.tokens,
		};
	}

	// ---- Messages, bubbles and activity ----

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
				// Appends and startup compaction share one `<timeline>.lock`: while compaction holds it, this side waits for it to let go,
				// so lines never land in the old inode that rename is about to replace (the 6th hardening round measured 7 of 16 lines lost across 8 concurrent writers).
				// The wait is bounded (#15): a large compaction may hold the lock longer than a frame can afford, and a direct fallback
				// append would race exactly that rename. So on timeout the complete line goes to a private sidecar instead (#32);
				// the next locked append/compaction drains it into the timeline, and recovery reads it even before a drain.
				let entered = false;
				try {
					withFileLock(
						logLockPath(file),
						() => {
							entered = true;
							drainPendingTimeline(file);
							appendFileSync(file, fileEndsWithNewline(file) ? line : `\n${line}`, "utf8");
						},
						{ timeoutMs: TIMELINE_APPEND_LOCK_MS },
					);
				} catch (error) {
					if (entered) {
						// The lock was taken and the callback itself failed (e.g. the disk refused the append): retrying outside the lock
						// would round the same failure; the message still lives in memory, so just give up on this persistence attempt.
					} else if (error instanceof ProjectBusyError) {
						// Timeout: a concurrent compaction may rename the timeline at any moment, so a direct append could land in the
						// old inode and vanish. Spool the complete line instead; the next locked writer or attach drains it (#32).
						try {
							writePendingTimelineLine(file, line);
						} catch {
							// A sidecar write failure must not affect the main flow or in-memory display.
						}
					} else {
						// The lock path itself is unusable (directory / read-only / missing): startup compaction cannot run here, but a
						// compaction in *another* process may still be renaming the timeline, so the direct append is the last resort and
						// not the first choice (#49). Spool the line like the timeout path does; only when the spool itself is unusable do
						// we fall back to the old best-effort append (that write has no safe alternative left).
						try {
							writePendingTimelineLine(file, line);
						} catch {
							try {
								appendFileSync(file, fileEndsWithNewline(file) ? line : `\n${line}`, "utf8");
							} catch {
								// A failed pipeline write does not affect the main flow or in-memory display.
							}
						}
					}
				}
			} catch {
				// A failed pipeline write does not affect the main flow or in-memory display.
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
				// Ignore exceptions from a single listener.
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
			const fromLabel = resolveNodeLabel(from, event.actorLabel, labelOf, this.lang);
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
				event.action === "hired"
					? TXT.feed.hired
					: event.action === "recalled"
						? TXT.feed.recalled
						: from === "system"
							? TXT.feed.autoReleased
							: TXT.feed.fired,
			);
			const localizedNote = event.note ? localizeRosterNote(event.note, this.lang) : "";
			const noteSuffix = localizedNote ? fill(this.lang, TXT.feed.note, { note: localizedNote }) : "";
			const department = details.length === 1 ? details[0]?.department || undefined : undefined;
			this.pushMessage({
				from,
				fromLabel,
				to,
				toLabel,
				kind: "roster",
				// System-initiated temporary auto-release / auto-dissolution is a normal lifecycle completion (`ok: true`);
				// only manual firing by Boss/Manager renders as a warning/negative roster event (`ok: false`).
				ok: event.action !== "fired" || from === "system",
				summary: fill(this.lang, TXT.feed.summary, { verb, who: whoList || toLabel, note: noteSuffix }),
				...(department ? { department } : {}),
				ts: now,
			});
			return;
		}
		this.pushMessage({
			from: event.from,
			fromLabel: resolveNodeLabel(event.from, event.fromLabel, labelOf, this.lang),
			to: event.to,
			toLabel: resolveNodeLabel(event.to, event.toLabel, labelOf, this.lang),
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

	/** Extend an active card bubble's deadline when its message is staged behind an upstream relay hop (e.g. boss → pool → member). */
	extendBubble(target: string, msgId: string, extraMs: number): void {
		if (!Number.isFinite(extraMs) || extraMs <= 0) return;
		const cur = this.bubbles.get(target);
		if (cur && cur.msg.id === msgId) {
			cur.expiresAt += extraMs;
		}
	}

	/** Light up the target card's bubble when replaying a history message and restart the deadline from the moment of the key press (start + 4.8s), regardless of whether it is still within the old lifetime. */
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
		// Null-prototype container: the table is keyed by member name, and a member legally named `constructor`/`toString` would otherwise
		// make an *absent* bubble read as an inherited function from `Object.prototype`.
		const out = Object.create(null) as Record<string, CardBubble>;
		for (const [key, bubble] of this.bubbles) {
			if (bubble.expiresAt > now) out[key] = bubble;
			else this.bubbles.delete(key);
		}
		return out;
	}

	activeTransitions(now = Date.now()): Record<string, CardTransition> {
		// Same name-keyed dictionary rule as `activeBubbles` above.
		const out = Object.create(null) as Record<string, CardTransition>;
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
 * Identity of a recorded timeline entry: copies of the same record in the legacy and current files must merge into one (migration-copy de-duplication),
 * while two messages in the legacy records with colliding ids and differing fields must never be swallowed as one.
 * Identity is "all observable fields": only a field-by-field match counts as the same record (`detail`/`ok`/`department` differences all mean different).
 * `fromLabel`/`toLabel` are excluded: they are display-layer derived values, so the same record may get different text computed before and after migration.
 * New record ids come straight from `randomUUID()`, globally unique, no longer derived from an in-process counter or an old record's sequence;
 * legacy numeric `m-N` ids are parsed read-only for compatibility and neither take part in new numbering nor collide with it.
 *
 * Encoding uses `JSON.stringify` instead of joining with separators: any character in a field (including `\u0000`, quotes, backslashes)
 * is escaped by JSON into a delimited form, so two different records like `from="a\0b"/to="c"` and `from="a"/to="b\0c"`
 * — "separator hidden inside a field" — never key to the same value.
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

function parseTimelineMessage(line: string, lang: OrdonLanguage = "en"): ViewMessage | undefined {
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

export function defaultNodeLabel(id: string, lang: OrdonLanguage = "en"): string {
	if (id === "user") return pickLang(lang, TXT.node.you);
	if (id === "boss") return pickLang(lang, TXT.node.boss);
	if (id === "system" || id === "ordon") return "⚙ ordon";
	if (id.startsWith("dept:")) return fill(lang, TXT.node.inbox, { dept: id.slice(5) });
	if (id.startsWith("pool:")) return `⊞ ${id.slice(5)}`;
	return id;
}

/** Resolve a node display label, keeping built-in virtual nodes (`user`/`boss`/`system`/`dept:`/`pool:`) on `defaultNodeLabel` even when `labelOf` falls back to returning the raw id. */
function resolveNodeLabel(
	id: string,
	explicit: string | undefined,
	labelOf: ((id: string) => string) | undefined,
	lang: OrdonLanguage,
): string {
	if (explicit) return explicit;
	if (
		id === "user" ||
		id === "boss" ||
		id === "system" ||
		id === "ordon" ||
		id.startsWith("dept:") ||
		id.startsWith("pool:")
	) {
		return defaultNodeLabel(id, lang);
	}
	return labelOf?.(id) ?? defaultNodeLabel(id, lang);
}

/** Check whether a non-empty JSONL file ends with `\n`: only ENOENT/0 bytes return true; any exception or short read conservatively returns false — rather one extra blank line than a glued broken record. */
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
		//  O_NONBLOCK + fstat: a FIFO at the timeline path must never block the tail probe.
		fd = openSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
		if (!fstatSync(fd).isFile()) return false;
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
				// Ignore a close-handle exception.
			}
		}
	}
}
