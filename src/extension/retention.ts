/**
 * Make the injected block "one place, one copy, swapped after each run" — modelled on pi-goal-x's `LiveTailRetention`.
 *
 * Why all this trouble:
 *   In `context_with_system` we append a status block to the tail of messages on every request. When the next request arrives,
 *   the previous round's assistant reply sits exactly where that block used to be, so "request N" is no longer a prefix of
 *   "request N+1" and the implicit prompt cache (the OpenAI family has no explicit marker) freezes at the first injection point, with everything after it recomputed.
 *   The "large numbers of duplicated [STEWARD ACTIVE …]" seen in logs are the visible consequence of the same root cause.
 *
 * Strategy (same as goal): **one block, one position, frozen within one run**.
 *   - The block anchors at the tail of messages only on "the first request that needs it", and every later request replays the same text at the same position;
 *   - When a run ends (`agent_settled`) the retained copy is dropped, and the next request anchors again from the new state;
 *   - A one-off reminder the model must "see right now" (`reanchor`) re-anchors immediately;
 *   - If history was rewritten (compaction, restore, editing a middle message, misaligned tool results) or a third-party transparent compression plugin is detected
 *     (e.g. `billion-context` folding old messages in the proxy layer or tool results without shrinking the host's `messages` and without emitting `session_compact`),
 *     the retained copy is dropped and re-anchored.
 *
 * History checking is incremental: each message is snapshotted once on first sight and only compared afterwards. Over-long strings keep only length and
 * hash, so huge tool outputs are not stored twice in memory.
 */

import { createHash } from "node:crypto";

/** The message-type marker of the injected block, so it can be recognized in the transcript. */
export const STEWARD_CONTEXT_TYPE = "steward-context";

/** Only one block message per session; nothing persisted, the hook replays it on each call. */
export interface LiveMessage {
	role: "custom";
	customType: typeof STEWARD_CONTEXT_TYPE;
	content: string;
	display: false;
	timestamp: 0;
}

/** What this request wants to inject. */
export interface FreshBlock {
	/** The complete block text. */
	state: string;
	/**
	 * Strongly consistent scope: a change **re-anchors immediately** (e.g. the member's own task/contract/notes changing, the Boss approval state, or the empty-team first-build switch).
	 */
	scope: string;
	/**
	 * Slow-changing / piggybackable scope: on change, do not delete the old block at once and pierce the cache; stay frozen in place and mark dirty,
	 * waiting for the next free window (explicit compression, native compact, tree switch, cache TTL expiry, a strongly consistent `scope` change or an explicit `reanchor`)
	 * to refresh along the way; if `lazyReanchorTurns` (default 33) requests pass from the first dirty moment without a free ride, re-anchor once on our own initiative.
	 */
	lazyScope?: string;
	/**
	 * The member-side non-task strongly consistent prefix (role/dept/ledger/notes/board/cwd) and the current executable task contract table:
	 * when the `scope` change comes solely from tasks purely draining (e.g. `report(done)` / `finish_task(done)` removing some or all active tasks,
	 * with `taskScopeBase` unchanged, the remaining active task contracts unchanged, and the caller not asking for `reanchor: true`), keep the cache in place and downgrade to `lazyDirty`,
	 * avoiding a pierce of the 50k~96k prefix cache on wrap-up turns or consecutive submissions; new dispatches, contract changes, rework, cancellation or `cwd`/board/notes changes still re-anchor at once.
	 */
	taskScopeBase?: string;
	taskScopeEntries?: Readonly<Record<string, string>>;
	/**
	 * The block carries a one-off reminder (the model must see it "this round"). The block is frozen within a run,
	 * so such a reminder cannot work by rewriting text — it can only re-anchor once.
	 */
	reanchor?: boolean;
	/**
	 * Put the block **at the very front** (right after the system prompt) instead of the tail.
	 *
	 * The tail block's problem: every request leaves "the previous block" in the middle of the conversation, so a user scrolling the transcript
	 * sees a wall of duplicated `[STEWARD ACTIVE …]`. With it at the front the block content is still replayed each run,
	 * but the whole conversation always holds "one" fixed-position system-level status, giving a history-reading experience consistent with goal.
	 * Cost: whenever the block changes, all preceding messages are recomputed — so everything that can change is deduplicated through scope,
	 * and text is never changed within a run.
	 */
	pinned?: boolean;
}

/** Default fallback request rounds before a dirty slow-changing `lazyScope` re-anchors on its own without a free window. */
export const DEFAULT_LAZY_REANCHOR_TURNS = 33;
/** Shorter fallback for Signal 3 (`bili_auto_fold` observing a prompt-token drop late): neither re-pierces the freshly built fold cache nor stays blind for 32 rounds. */
export const SIGNAL3_REANCHOR_TURNS = 8;
/**
 * Cache TTL piggyback threshold (temporarily set to `Infinity` to disable guessing expiry by time):
 * measured Gemini keeps alive 10–15 minutes and DeepSeek 28+ minutes, so guessing expiry by a fixed short TTL would pierce a live cache early;
 * there is already the `DEFAULT_LAZY_REANCHOR_TURNS = 33` round fallback plus explicit-compression piggybacking, so by default no re-anchor is triggered by time.
 * It only takes effect when the caller explicitly passes a finite positive `cacheTtlMs`.
 */
export const DEFAULT_CACHE_TTL_MS = Number.POSITIVE_INFINITY;

export interface LiveContextOptions {
	/** How many consecutive requests without a free window, counted from the first dirty moment, trigger a self-initiated re-anchor (default 12; <= 1 means re-anchor at once). */
	lazyReanchorTurns?: number;
	/** Optional: how many idle milliseconds count as cache TTL expiry for piggybacking (default `Infinity`, i.e. disabled; <= 0 or `Infinity` also disables it). */
	cacheTtlMs?: number;
	/** How many sessions are tracked at once (LRU eviction; default `MAX_TRACKED_SESSIONS = 8`, and the rack's multi-member pool may raise it to prevent evicting each other). */
	maxTrackedSessions?: number;
	/** Time source (defaults to `Date.now`; injectable for unit tests with a virtual clock). */
	now?: () => number;
}

interface Retained {
	anchorIndex: number;
	/** How the message right before the block looked when anchored, used to tell whether history was rewritten. */
	anchorSnapshot: Snapshot;
	state: string;
	scope: string;
	lazyScope: string;
	taskScopeBase?: string;
	taskScopeEntries?: Readonly<Record<string, string>>;
	/** Whether there is a not-yet-refreshed slow change (`lazyScope` drift, a pure task drain, or a silent `PROMPT_DROP` downgrade marker). */
	lazyDirty: boolean;
	/** The dirty marker caused by a silent `PROMPT_DROP` (not cleared automatically when `lazyScope` returns to its old value). */
	dropDirty: boolean;
	/** Request rounds elapsed since the first dirty moment. */
	dirtyTurns: number;
	/** Timestamp of the last `apply()` call, used to decide whether idleness has exceeded the cache TTL. */
	lastApplyAt: number;
	/** The largest single-round input prompt token count observed since the current anchor (for catching marker-less, tool-less transparent proxy compression). */
	maxPromptTokens: number;
}

interface SessionRetention {
	retained: Retained | undefined;
	/** Only prefix message snapshots for `0 .. anchorIndex - 1` are kept; additions/changes after the anchor do not break the anchor prefix and take no part in full comparison. */
	baseSnapshots: Snapshot[];
	/** Cursor over the `base` length already scanned for compression signals (for `detectExternalCompression`'s incremental scan). */
	scannedBaseLen: number;
	/** Whether this apply triggered a re-anchor because of a preceding change, a reanchor, transparent compression or a fallback refresh. */
	lastReanchored?: boolean;
	/** An external instruction (e.g. a user typing a `/steward` subcommand) asks the next request to re-anchor immediately. */
	pendingReanchor?: boolean;
	/** Set when a member session is detached across a worktree release (`release-dir`): frees retained snapshots while preserving `stewardReanchored: true` telemetry when the same non-empty session re-anchors on the next task. */
	detachedReanchor?: boolean;
}

/** Strings longer than this keep only length + hash. */
const RAW_STRING_MAX = 4096;
/** Recursion depth cap, guarding against abnormal structures. */
const MAX_DEPTH = 64;
/** How many sessions are tracked at most (parent + isolated runs). The oldest is evicted beyond that, at the cost of just one re-anchor. */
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

/** A null snapshot never counts as "unchanged" (conservative handling when copying fails). */
const unchanged = (snapshot: Snapshot, message: unknown): boolean => snapshot !== null && sameAsSnapshot(snapshot, message);

/**
 * A tool result must sit directly after the call it answers, so the block must not be inserted in front of it.
 * No check needed at the call site: inserting before the call still leaves the call and its result adjacent.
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
 * The system message must stay at index 0.
 *
 * The host validates that "the handler must not remove the leading system message", and inserting the block at 0 is judged as
 * `Handler removed the leading system message` (measured blowing up once in e2e).
 * So a front-pinned block lands in the slot right after system.
 */
function pinnedSlot(base: readonly unknown[]): number {
	const first = base[0] as { role?: unknown } | undefined;
	return first?.role === "system" ? 1 : 0;
}

/**
 * Whitelist of third-party transparent compression tools (folding old history beneath the host's `event.messages` without deleting host messages and without emitting `session_compact`).
 * Read-only/recovery tools such as `decompress`, `search_context`, `acp_status`, `acp_cache` and `acp_restore` are deliberately excluded to avoid a false re-anchor breaking the cache.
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

/** The write-compression success marker a third-party proxy writes into the streaming reply (matching `billion-context`'s `buildVisibilityMarker`). */
const ACP_COMPRESSION_MARKER_RE = /^(?:📦|🫧|🗄\uFE0F?|✂\uFE0F?)[ \t]?\[ACP\](?!.*FAILED)/mu;

/** Fallback threshold for a single-round input prompt-token drop (catching marker-less, tool-less transparent proxy compression while avoiding normal jitter). */
const PROMPT_DROP_MIN_PEAK = 8_000;
const PROMPT_DROP_MIN_DELTA = 4_000;
const PROMPT_DROP_RATIO = 0.8;

function finiteNonNegative(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

const NOOP_COMPRESSION_TEXT_RE = /(?:\[Compression no-op:|folded nothing)/i;

function hasNoOpCompressionText(content: unknown): boolean {
	if (typeof content === "string") return NOOP_COMPRESSION_TEXT_RE.test(content);
	if (!Array.isArray(content)) return false;
	for (const block of content) {
		if (block === null || typeof block !== "object") continue;
		const entry = block as Record<string, unknown>;
		if (entry.type === "text" && typeof entry.text === "string" && NOOP_COMPRESSION_TEXT_RE.test(entry.text)) {
			return true;
		}
	}
	return false;
}

/** Signal 1: detect the result message of a successful third-party compression tool run (e.g. `compress` / `absorb` / `blocksCreated > 0`). */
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
		// Trust an explicit numeric `blocksCreated`: 0 means nothing was folded (no-op) and must not re-anchor and pierce the cache.
		if (typeof det.blocksCreated === "number" && Number.isFinite(det.blocksCreated)) {
			return det.blocksCreated > 0;
		}
	}
	if (hasNoOpCompressionText(rec.content)) {
		return false;
	}

	const rawToolName = typeof rec.toolName === "string" ? rec.toolName : typeof rec.name === "string" ? rec.name : "";
	return rawToolName.length > 0 && EXTERNAL_COMPRESSION_TOOLS.has(rawToolName.toLowerCase());
}

/** Signal 2: detect the success compression marker written into assistant-visible text by a proxy/wire-mode proxy (e.g. `📦 [ACP] ...`). */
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

/** Signal 3: extract the prompt tokens this request consumed (`input + cacheRead + cacheWrite`) from a valid assistant message. */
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
 * Scan the messages added after the anchor to decide whether third-party transparent compression happened:
 * - `"immediate"`: an explicit `compress`-style tool result or a `📦 [ACP]` marker — the prefix is rebuilt this round anyway, so piggyback a free re-anchor right away;
 * - `"lazy"`: only a late observation of a prompt-token drop in the previous round's `usage` (e.g. `bili_auto_fold` noticing one round late) —
 *   mark `dropDirty` and fall back to piggybacking + the short `SIGNAL3_REANCHOR_TURNS` (default 8) fallback, so the freshly built post-fold cache is not pierced twice.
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
				// Sync the peak down to the new post-fold water mark, so later normal rounds do not keep re-triggering the drop test.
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
 * The keeper of the retained copy (two-layer `scope` / `lazyScope` + piggybacked re-anchor + 33-round fallback).
 *
 * Usage: `apply(sessionKey, base, fresh)`; `fresh` being null means "nothing should be injected this round",
 * which also clears the retained copy. Call `clear(sessionKey)` on `session_compact` / `session_tree`;
 * when an external user CLI command rewrites state, call `requestReanchor(sessionKey)` so the next round refreshes at once.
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

	/** Replay (or first anchor) the injected block and return the message array to hand to the model. */
	apply<T>(sessionKey: string, base: readonly T[], fresh: FreshBlock | null): Array<T | LiveMessage> {
		const pinned = fresh?.pinned === true;
		if (fresh === null) {
			this.sessions.delete(sessionKey);
			return [...base];
		}
		const nowMs = this.now();
		let session = this.sessions.get(sessionKey);
		if (session) {
			// True LRU: on a hit move it to the tail of the Map, so a busy active member is not evicted first when full.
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
		const hadDetached = session.detachedReanchor === true;
		session.detachedReanchor = false;
		const reset = (): void => {
			session!.retained = undefined;
			session!.baseSnapshots = [];
		};
		const prevScannedLen = session.scannedBaseLen;

		// An external user command asks for an immediate refresh (e.g. /steward hire/dept/pause).
		if (session.pendingReanchor) {
			session.pendingReanchor = false;
			reset();
		}
		// A strongly consistent scope change: invalidate and re-anchor at once;
		// exception: a member-side pure task drain (`report(done)` / `finish_task(done)` only removing finished tasks, with the non-task base and remaining active task contracts
		// completely unchanged and the caller not explicitly asking for `reanchor: true`) keeps the cache in place and marks `lazyDirty`, to refresh on the next dispatch/compression/fallback.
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
		// A block anchored on empty history would stay stuck at the front once real history arrives, so reset once to let it land at the tail.
		// A front-pinned block is already at the front, so this does not apply.
		if (!pinned && session.retained !== undefined && session.retained.anchorIndex === 0 && base.length > 0) reset();
		// A system message appearing/disappearing moves "the slot right after the front": recompute the slot and re-anchor on a mismatch.
		if (pinned && session.retained !== undefined && session.retained.anchorIndex !== pinnedSlot(base)) reset();

		// Only verify the history prefix `0 .. anchorIndex - 1`: rewriting messages after the anchor does not break the pre-anchor cache,
		// and forcing an anchor reset along with it would only widen the invalidation range.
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

		// Anchor invalid: out of range, the preceding message changed, or inserting it would split a tool call from its result.
		const retained = session.retained;
		if (retained !== undefined) {
			if (retained.anchorIndex > base.length) reset();
			else if (retained.anchorIndex > 0 && !unchanged(retained.anchorSnapshot, base[retained.anchorIndex - 1])) reset();
			// There is no call before position 0 to split, so only a middle insertion can split.
			else if (retained.anchorIndex > 0 && splitsToolBatch(base[retained.anchorIndex])) reset();
		}
		// A one-off reminder must be seen "this round", which a frozen block cannot do, so it has to re-anchor.
		if (fresh.reanchor === true) reset();

		// Compatibility with third-party transparent compression plugins (e.g. billion-context):
		// - Signal 1/2 (an explicit compress result or an [ACP] marker): the prefix is rebuilt this round anyway, so piggyback a free re-anchor right away;
		// - Signal 3 (a prompt-token drop observed late): downgrade to dropDirty (piggyback + the 8-round short fallback) so the freshly rebuilt fold cache is not pierced twice.
		if (session.retained !== undefined) {
			// If messages after the anchor were trimmed externally and base.length < prevScannedLen, roll the scan cursor back to anchorIndex to avoid missing later new markers.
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

		// Slow-changing lazyScope piggybacked re-anchor and fallback:
		// - stay frozen in place while not dirty;
		// - once dirty, prefer waiting for compression / natural TTL expiry (a free ride) or a strongly consistent scope change to refresh along the way;
		// - an ordinary lazyScope falls back after lazyReanchorTurns (default 33 rounds); the Signal 3 silent-fold fallback tightens to min(lazyReanchorTurns, 8).
		const nextLazyScope = fresh.lazyScope ?? "";
		if (session.retained !== undefined) {
			if (nextLazyScope !== session.retained.lazyScope) {
				if (!session.retained.lazyDirty) {
					session.retained.lazyDirty = true;
					session.retained.dirtyTurns = 0;
				}
			} else if (session.retained.lazyDirty && !session.retained.dropDirty && session.retained.scope === fresh.scope) {
				// The slow-changing state returned to the value the frozen block already holds (e.g. a quick resume after pause), so no re-anchor is needed.
				session.retained.lazyDirty = false;
				session.retained.dirtyTurns = 0;
			}

			if (session.retained.lazyDirty) {
				const idleMs = Math.max(0, nowMs - session.retained.lastApplyAt);
				if (Number.isFinite(this.cacheTtlMs) && this.cacheTtlMs > 0 && idleMs >= this.cacheTtlMs) {
					// The caller explicitly enabled a finite TTL threshold and idleness exceeded it: piggyback a re-anchor along the way.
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
		session.lastReanchored = (hadRetained || (hadDetached && base.length > 0)) && session.retained === undefined;
		if (session.retained === undefined) {
			const slot = pinned ? pinnedSlot(base) : base.length;
			// Snapshot only the prefix before the anchor (`0 .. slot - 1`), never taking pointless full snapshots of later rounds' messages after the anchor.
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

	/** Mark the next `apply()` to re-anchor immediately (for external user CLI state changes; keeps the `didReanchor` telemetry semantics). */
	requestReanchor(sessionKey?: string): void {
		if (sessionKey === undefined) {
			for (const session of this.sessions.values()) session.pendingReanchor = true;
			return;
		}
		const session = this.sessions.get(sessionKey);
		if (session) session.pendingReanchor = true;
	}

	/** The currently retained block (for debugging/tests). */
	stateOf(sessionKey: string): string | undefined {
		return this.sessions.get(sessionKey)?.retained?.state;
	}

	/** Whether the latest `apply()` re-anchored the status block due to a preceding change, a reanchor, transparent compression or a fallback refresh. */
	didReanchor(sessionKey: string): boolean {
		return this.sessions.get(sessionKey)?.lastReanchored === true;
	}

	/**
	 * Release retained snapshots when a member session detaches from an isolated worktree (`release-dir`),
	 * while remembering that this session already had a live anchor so reopening the same non-empty session
	 * on the next task or rework still reports `didReanchor() === true` (`stewardReanchored: true`).
	 */
	markDetached(sessionKey: string): void {
		const session = this.sessions.get(sessionKey);
		if (!session) return;
		const wasAnchored = session.retained !== undefined || session.detachedReanchor === true;
		session.retained = undefined;
		session.baseSnapshots = [];
		session.scannedBaseLen = 0;
		session.lastReanchored = false;
		session.pendingReanchor = false;
		session.detachedReanchor = wasAnchored;
	}

	/** Drop the retained copy: the next request anchors again from the latest state. */
	clear(sessionKey?: string): void {
		if (sessionKey === undefined) this.sessions.clear();
		else this.sessions.delete(sessionKey);
	}
}
