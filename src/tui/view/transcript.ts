/**
 * Session transcript reader and structured formatter for the `/ordon view` role detail pane.
 *
 * Reads the active branch of Boss's in-memory session entries or a member's `members/<dir>/session.jsonl`
 * (tail-bounded and cached by file signature so 20fps TUI renders never spin on disk I/O), preserving
 * complete user/task inputs, full assistant replies, full tool call arguments, and tool return results.
 *
 * M13 safety: all displayed text and tool arguments pass through `redactCommandSecrets` and terminal
 * escape stripping before reaching the canvas; nothing is persisted back to disk.
 */

import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { replaceControlCharacters, stripTerminalSequences } from "@earendil-works/pi-tui";
import { memberPathInside, ordonRoot } from "../../project/paths.js";
import { scrubInjectedText } from "../../workflow/clone-seed.js";
import { listDeliverableVersions } from "../../workflow/deliverable.js";
import { redactCommandSecrets } from "../../workflow/report.js";
import type {
	GateCheckLogEntry,
	GateOutputView,
	TaskDeliverableView,
	TranscriptEntry,
	ViewWfNode,
	ViewWorkflow,
} from "./types.js";

/** Tail bytes read from an on-disk `session.jsonl` for detail inspection (keeps huge histories snappy). */
export const TRANSCRIPT_TAIL_MAX_BYTES = 512 * 1024;
/** Maximum structured transcript blocks retained for the detail pane. */
export const TRANSCRIPT_MAX_ENTRIES = 240;
/** Per-field character ceiling for a single formatted argument or tool result (avoids multi-MB memory spikes). */
const MAX_BLOCK_CHARS = 24_000;
/** Compact single-line JSON threshold for nested arrays/objects in tool arguments. */
const INLINE_JSON_MAX_CHARS = 120;

interface FileSig {
	ino: number;
	size: number;
	mtimeMs: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function sanitizeLine(raw: string): string {
	const cleaned = replaceControlCharacters(stripTerminalSequences(raw).replace(/\t/g, "  "));
	return redactCommandSecrets(cleaned);
}

const TRUNCATION_MARKER = "… [truncated for display]";

function sanitizeMultiline(raw: string, maxChars = MAX_BLOCK_CHARS): string[] {
	if (!raw) return [];
	let text = raw.replace(/\r\n?/g, "\n");
	let truncated = false;
	if (text.length > maxChars) {
		text = text.slice(0, maxChars);
		truncated = true;
	}
	const out = text.split("\n").map(sanitizeLine);
	// Drop leading/trailing purely empty lines while keeping interior paragraph breaks.
	while (out.length > 0 && out[0]!.trim() === "") out.shift();
	while (out.length > 0 && out[out.length - 1]!.trim() === "") out.pop();
	if (truncated) out.push(TRUNCATION_MARKER);
	return out;
}

function parseTimestamp(entry: Record<string, unknown>, msg?: Record<string, unknown>): number | undefined {
	const candidates = [msg?.timestamp, entry.timestamp];
	for (const c of candidates) {
		if (typeof c === "number" && Number.isFinite(c) && c > 0) return c;
		if (typeof c === "string" && c.trim()) {
			const parsed = Date.parse(c);
			if (Number.isFinite(parsed) && parsed > 0) return parsed;
		}
	}
	return undefined;
}

function extractTextContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const item of content) {
		const rec = asRecord(item);
		if (!rec) continue;
		if (rec.type === "text" && typeof rec.text === "string") {
			parts.push(rec.text);
		} else if (rec.type === "image") {
			const mime = typeof rec.mimeType === "string" ? rec.mimeType : "image";
			parts.push(`[image: ${mime}]`);
		}
	}
	return parts.join("\n");
}

function redactJsonValue(value: unknown, depth = 0): unknown {
	if (typeof value === "string") return sanitizeLine(value);
	if (value === null || typeof value === "number" || typeof value === "boolean") return value;
	if (depth >= 6) return "[…]";
	if (Array.isArray(value)) {
		return value.map((item) => redactJsonValue(item, depth + 1));
	}
	const rec = asRecord(value);
	if (rec) {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(rec)) {
			out[k] = redactJsonValue(v, depth + 1);
		}
		return out;
	}
	return String(value);
}

/**
 * Format tool call arguments into readable, complete, M13-redacted logical lines.
 * Preserves multi-line payloads (commands, code edits, task goals, deliverable fields) without 60-char clipping.
 */
export function formatToolCallArgs(args: unknown): string[] {
	if (args === undefined || args === null) return [];
	if (typeof args === "string") {
		const trimmed = args.trim();
		if (!trimmed) return [];
		if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
			try {
				return formatToolCallArgs(JSON.parse(trimmed));
			} catch {
				// Non-JSON string payload: render directly.
			}
		}
		return sanitizeMultiline(trimmed);
	}
	const rec = asRecord(args);
	if (!rec) {
		const safe = redactJsonValue(args);
		return sanitizeMultiline(JSON.stringify(safe, null, 2) ?? String(args));
	}
	const entries = Object.entries(rec).filter(([, v]) => v !== undefined);
	if (entries.length === 0) return [];
	const lines: string[] = [];
	for (const [key, value] of entries) {
		const safeKey = sanitizeLine(key);
		if (typeof value === "string") {
			const normalized = value.replace(/\r\n?/g, "\n");
			if (!normalized.includes("\n")) {
				lines.push(`${safeKey}: ${sanitizeLine(normalized)}`);
			} else {
				lines.push(`${safeKey}:`);
				for (const sub of sanitizeMultiline(normalized)) {
					lines.push(`  ${sub}`);
				}
			}
			continue;
		}
		if (typeof value === "number" || typeof value === "boolean" || value === null) {
			lines.push(`${safeKey}: ${String(value)}`);
			continue;
		}
		const safe = redactJsonValue(value);
		const compact = JSON.stringify(safe);
		if (compact && compact.length <= INLINE_JSON_MAX_CHARS) {
			lines.push(`${safeKey}: ${compact}`);
		} else {
			const pretty = JSON.stringify(safe, null, 2) ?? String(safe);
			const prettyLines = sanitizeMultiline(pretty);
			if (prettyLines.length <= 1) {
				lines.push(`${safeKey}: ${prettyLines[0] ?? ""}`);
			} else {
				lines.push(`${safeKey}:`);
				for (const sub of prettyLines) lines.push(`  ${sub}`);
			}
		}
	}
	return lines;
}

/**
 * Walk the active branch through `id`/`parentId` pointers (skipping abandoned mid-tree `/tree` forks)
 * while chaining sequential root-reset task segments (`parentId: null`, such as `ordon-context-reset`
 * or `ordon-explorer-seed`) in chronological order so earlier tasks' replies remain scrollable in `/ordon view`.
 */
function resolveTranscriptBranch(entries: readonly unknown[]): Record<string, unknown>[] {
	const records: Record<string, unknown>[] = [];
	for (const item of entries) {
		const rec = asRecord(item);
		if (!rec || rec.type === "session") continue;
		records.push(rec);
	}
	if (records.length === 0) return [];

	const byId = new Map<string, Record<string, unknown>>();
	let leaf: Record<string, unknown> | undefined;
	for (const rec of records) {
		if (typeof rec.id === "string" && rec.id) {
			byId.set(rec.id, rec);
			leaf = rec;
		}
	}
	if (!leaf || byId.size === 0) return records;

	const walkBranchFrom = (start: Record<string, unknown>): Record<string, unknown>[] => {
		const reversed: Record<string, unknown>[] = [];
		const visited = new Set<string>();
		let current: Record<string, unknown> | undefined = start;
		while (current) {
			const id = typeof current.id === "string" ? current.id : "";
			if (id) {
				if (visited.has(id)) break;
				visited.add(id);
			}
			reversed.push(current);
			const parentId: string = typeof current.parentId === "string" ? current.parentId : "";
			current = parentId ? byId.get(parentId) : undefined;
		}
		return reversed.reverse();
	};

	const segments: Record<string, unknown>[][] = [];
	const usedIds = new Set<string>();
	const markUsed = (branch: readonly Record<string, unknown>[]): void => {
		for (const rec of branch) {
			if (typeof rec.id === "string" && rec.id) usedIds.add(rec.id);
		}
	};

	let current = walkBranchFrom(leaf);
	segments.push(current);
	markUsed(current);

	while (current.length > 0) {
		const rootEntry = current[0]!;
		// Only chain across explicit root resets (`parentId` absent or null). A non-null `parentId` means
		// we hit the start of the current byte window, not a context reset.
		if (typeof rootEntry.parentId === "string" && rootEntry.parentId.length > 0) break;
		const rootIdx = records.indexOf(rootEntry);
		if (rootIdx <= 0) break;

		let priorBranch: Record<string, unknown>[] | undefined;
		for (let i = rootIdx - 1; i >= 0; i--) {
			const candidate = records[i]!;
			if (candidate.type !== "message") continue;
			if (typeof candidate.id === "string" && candidate.id && usedIds.has(candidate.id)) continue;
			const walked =
				typeof candidate.id === "string" && candidate.id
					? walkBranchFrom(candidate)
					: records.slice(0, i + 1);
			if (walked.some((rec) => rec.type === "message")) {
				priorBranch = walked;
				break;
			}
		}
		if (!priorBranch) break;
		markUsed(priorBranch);

		const firstMsgIdx = current.findIndex((rec) => rec.type === "message");
		const leading = firstMsgIdx >= 0 ? current.slice(0, firstMsgIdx) : current;
		const hasVisibleResetNotice = leading.some(
			(rec) => (rec.type === "custom_message" && rec.display !== false) || rec.type === "compaction",
		);
		if (!hasVisibleResetNotice) {
			segments.push([
				{
					type: "custom_message",
					customType: "context-reset",
					display: true,
					...(rootEntry.timestamp !== undefined ? { timestamp: rootEntry.timestamp } : {}),
					content: "(context reset for next task)",
				},
			]);
		}
		segments.push(priorBranch);
		current = priorBranch;
	}

	return segments.reverse().flat();
}

export interface TranscriptWindowResult {
	entries: TranscriptEntry[];
	/** True when older session history exists before `entries[0]` (earlier file bytes or entry cap). */
	hasMore: boolean;
}

function appendTranscriptEntry(
	entry: Record<string, unknown>,
	out: TranscriptEntry[],
	callNameById: Map<string, string>,
): void {
	const entryType = typeof entry.type === "string" ? entry.type : "";
	if (entryType === "compaction") {
		const summary = typeof entry.summary === "string" ? entry.summary : "";
		const lines = sanitizeMultiline(summary, 2_000);
		out.push({
			kind: "system",
			label: "compaction",
			ts: parseTimestamp(entry),
			lines: lines.length > 0 ? lines : ["(context compacted)"],
		});
		return;
	}
	if (entryType === "custom_message") {
		if (entry.display === false) return;
		const customType = typeof entry.customType === "string" ? entry.customType : "notice";
		const raw = extractTextContent(entry.content);
		const cleaned = scrubInjectedText(raw);
		const lines = sanitizeMultiline(cleaned);
		if (lines.length === 0) return;
		out.push({
			kind: "system",
			label: customType,
			ts: parseTimestamp(entry),
			lines,
		});
		return;
	}
	if (entryType !== "message") return;
	const msg = asRecord(entry.message);
	if (!msg) return;
	const role = typeof msg.role === "string" ? msg.role : "";
	const ts = parseTimestamp(entry, msg);

	if (role === "user") {
		const raw = extractTextContent(msg.content);
		const cleaned = scrubInjectedText(raw);
		const lines = sanitizeMultiline(cleaned);
		if (lines.length === 0) return;
		out.push({ kind: "input", ...(ts ? { ts } : {}), lines });
		return;
	}

	if (role === "assistant") {
		const content = msg.content;
		if (typeof content === "string") {
			const lines = sanitizeMultiline(content);
			if (lines.length > 0) out.push({ kind: "reply", ...(ts ? { ts } : {}), lines });
			return;
		}
		if (!Array.isArray(content)) return;
		for (const part of content) {
			const block = asRecord(part);
			if (!block) continue;
			const bType = typeof block.type === "string" ? block.type : "";
			if (bType === "text" && typeof block.text === "string") {
				const lines = sanitizeMultiline(block.text);
				if (lines.length > 0) out.push({ kind: "reply", ...(ts ? { ts } : {}), lines });
			} else if (
				(bType === "thinking" || bType === "reasoning") &&
				(typeof block.thinking === "string" || typeof block.text === "string")
			) {
				const rawThinking = typeof block.thinking === "string" ? block.thinking : (block.text as string);
				const lines = sanitizeMultiline(rawThinking);
				if (lines.length > 0) out.push({ kind: "thinking", ...(ts ? { ts } : {}), lines });
			} else if ((bType === "toolCall" || bType === "tool_use") && typeof block.name === "string" && block.name.trim()) {
				const name = block.name.trim();
				const callId = typeof block.id === "string" ? block.id : typeof block.toolCallId === "string" ? block.toolCallId : "";
				if (callId) callNameById.set(callId, name);
				const rawArgs = block.arguments ?? block.args ?? block.input;
				const argLines = formatToolCallArgs(rawArgs);
				out.push({
					kind: "tool_call",
					label: name,
					...(ts ? { ts } : {}),
					lines: argLines,
				});
			}
		}
		return;
	}

	if (role === "toolResult" || role === "tool") {
		const callId = typeof msg.toolCallId === "string" ? msg.toolCallId : typeof msg.toolUseId === "string" ? msg.toolUseId : "";
		const toolName =
			(typeof msg.toolName === "string" && msg.toolName.trim()) ||
			(typeof msg.name === "string" && msg.name.trim()) ||
			(callId ? callNameById.get(callId) : undefined) ||
			"tool";
		const isError = msg.isError === true;
		const rawText = extractTextContent(msg.content);
		let lines = sanitizeMultiline(rawText);
		if (lines.length === 0 && msg.details !== undefined) {
			const detailLines = formatToolCallArgs(msg.details);
			if (detailLines.length > 0) lines = detailLines;
		}
		if (lines.length === 0) {
			lines = [isError ? "(error without output)" : "(ok)"];
		}
		out.push({
			kind: "tool_result",
			label: toolName,
			isError,
			...(ts ? { ts } : {}),
			lines,
		});
	}
}

/** Convert Pi session entries into displayable transcript blocks plus whether older blocks were clipped by `maxEntries`. */
export function buildTranscriptWindowFromEntries(
	entries: readonly unknown[] | undefined,
	maxEntries = TRANSCRIPT_MAX_ENTRIES,
): TranscriptWindowResult {
	if (!entries || entries.length === 0) return { entries: [], hasMore: false };
	const branch = resolveTranscriptBranch(entries);
	const out: TranscriptEntry[] = [];
	const callNameById = new Map<string, string>();
	for (const entry of branch) {
		appendTranscriptEntry(entry, out, callNameById);
	}
	if (Number.isFinite(maxEntries) && out.length > maxEntries) {
		return { entries: out.slice(-maxEntries), hasMore: true };
	}
	return { entries: out, hasMore: false };
}

/** Convert Pi session entries (Boss in-memory entries or parsed `session.jsonl` lines) into displayable transcript blocks. */
export function buildTranscriptFromEntries(
	entries: readonly unknown[] | undefined,
	maxEntries = TRANSCRIPT_MAX_ENTRIES,
): TranscriptEntry[] {
	return buildTranscriptWindowFromEntries(entries, maxEntries).entries;
}

/** Hard upper bound when expanding the tail window to recover an oversized trailing JSONL line (e.g. a large toolResult). */
const TRANSCRIPT_TAIL_HARD_CAP_BYTES = 8 * 1024 * 1024;

function readTailUtf8WindowWithMeta(
	path: string,
	maxBytes: number,
): {
	committedText: string;
	trailingText: string;
	truncated: boolean;
	windowStart: number;
	committedOffset: number;
} {
	let fd: number | undefined;
	try {
		const size = statSync(path).size;
		if (size <= 0) {
			return { committedText: "", trailingText: "", truncated: false, windowStart: 0, committedOffset: 0 };
		}
		fd = openSync(path, "r");
		const hardCap = Math.min(size, Math.max(maxBytes, TRANSCRIPT_TAIL_HARD_CAP_BYTES));
		let windowBytes = Math.min(size, Math.max(1, maxBytes));
		for (;;) {
			const start = Math.max(0, size - windowBytes);
			const len = size - start;
			const buf = Buffer.allocUnsafe(len);
			const bytesRead = readSync(fd, buf, 0, len, start);
			const slice = buf.subarray(0, bytesRead);
			let dataStartInBuf = 0;
			if (start > 0) {
				const firstNl = slice.indexOf(0x0a);
				if (firstNl < 0) {
					if (windowBytes >= hardCap) {
						return {
							committedText: "",
							trailingText: "",
							truncated: true,
							windowStart: start,
							committedOffset: start,
						};
					}
					windowBytes = Math.min(hardCap, windowBytes * 2);
					continue;
				}
				dataStartInBuf = firstNl + 1;
				if (slice.subarray(dataStartInBuf).toString("utf8").trim().length === 0) {
					if (windowBytes >= hardCap) {
						return {
							committedText: "",
							trailingText: "",
							truncated: true,
							windowStart: start + dataStartInBuf,
							committedOffset: start + dataStartInBuf,
						};
					}
					windowBytes = Math.min(hardCap, windowBytes * 2);
					continue;
				}
			}
			const dataSlice = slice.subarray(dataStartInBuf);
			const lastNl = dataSlice.lastIndexOf(0x0a);
			const committedLen = lastNl >= 0 ? lastNl + 1 : 0;
			return {
				committedText: committedLen > 0 ? dataSlice.subarray(0, committedLen).toString("utf8") : "",
				trailingText: committedLen < dataSlice.length ? dataSlice.subarray(committedLen).toString("utf8") : "",
				truncated: start > 0,
				windowStart: start + dataStartInBuf,
				committedOffset: start + dataStartInBuf + committedLen,
			};
		}
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// ignore
			}
		}
	}
}

function readByteRangeUtf8Split(
	path: string,
	fromOffset: number,
	toOffset: number,
): { committedText: string; trailingText: string; committedBytes: number } {
	const len = toOffset - fromOffset;
	if (len <= 0) return { committedText: "", trailingText: "", committedBytes: 0 };
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const buf = Buffer.allocUnsafe(len);
		const bytesRead = readSync(fd, buf, 0, len, fromOffset);
		const slice = buf.subarray(0, bytesRead);
		const lastNl = slice.lastIndexOf(0x0a);
		const committedBytes = lastNl >= 0 ? lastNl + 1 : 0;
		return {
			committedText: committedBytes > 0 ? slice.subarray(0, committedBytes).toString("utf8") : "",
			trailingText: committedBytes < slice.length ? slice.subarray(committedBytes).toString("utf8") : "",
			committedBytes,
		};
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// ignore
			}
		}
	}
}

function parseJsonlRecords(text: string): Record<string, unknown>[] {
	const parsed: Record<string, unknown>[] = [];
	if (!text) return parsed;
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const rec = asRecord(JSON.parse(trimmed));
			if (rec) parsed.push(rec);
		} catch {
			// Skip incomplete trailing line being written concurrently.
		}
	}
	return parsed;
}

function readTailUtf8(path: string, maxBytes: number): string {
	const win = readTailUtf8WindowWithMeta(path, maxBytes);
	return `${win.committedText}${win.trailingText}`;
}

/** Parse a tail window of an on-disk `session.jsonl` and report whether earlier history exists before it. */
export function readSessionTranscriptWindow(
	sessionPath: string,
	maxBytes = TRANSCRIPT_TAIL_MAX_BYTES,
	maxEntries = TRANSCRIPT_MAX_ENTRIES,
): TranscriptWindowResult {
	if (!sessionPath || !existsSync(sessionPath)) return { entries: [], hasMore: false };
	let tail: ReturnType<typeof readTailUtf8WindowWithMeta>;
	try {
		tail = readTailUtf8WindowWithMeta(sessionPath, maxBytes);
	} catch {
		return { entries: [], hasMore: false };
	}
	const combinedText = `${tail.committedText}${tail.trailingText}`;
	if (!combinedText) return { entries: [], hasMore: tail.truncated };
	const parsed = parseJsonlRecords(combinedText);
	const built = buildTranscriptWindowFromEntries(parsed, maxEntries);
	return {
		entries: built.entries,
		hasMore: tail.truncated || built.hasMore,
	};
}

/** Parse the tail of an on-disk `session.jsonl` into structured transcript entries. */
export function readSessionTranscriptFile(
	sessionPath: string,
	maxBytes = TRANSCRIPT_TAIL_MAX_BYTES,
	maxEntries = TRANSCRIPT_MAX_ENTRIES,
): TranscriptEntry[] {
	return readSessionTranscriptWindow(sessionPath, maxBytes, maxEntries).entries;
}

interface CachedMemberTranscript {
	sig: FileSig;
	maxBytes: number;
	maxEntries: number;
	windowStart: number;
	committedOffset: number;
	fileTruncated: boolean;
	entriesTruncated: boolean;
	committedEntries: TranscriptEntry[];
	callNameById: Map<string, string>;
	lastRecordId: string | undefined;
	result: TranscriptWindowResult;
}

/**
 * Lightweight cache for `/ordon view` detail-pane transcripts:
 * - On-disk member sessions are keyed by `(path, ino, size, mtimeMs, maxBytes, maxEntries)` so unchanged files do zero disk reads at 20fps.
 * - Growing `session.jsonl` files append incrementally from the last committed `\n` byte offset instead of re-reading/redacting up to 64 MB per turn, falling back to full window parsing on rotation, truncation, tier switches, or branch resets.
 * - Boss in-memory entries are keyed by `(length, lastEntryRef, maxEntries)` so idle frames avoid re-parsing.
 */
export class DetailTranscriptCache {
	private fileCache = new Map<string, CachedMemberTranscript>();
	private bossCache:
		| { len: number; lastRef: unknown; maxEntries: number; result: TranscriptWindowResult }
		| undefined;

	readMemberWindow(
		sessionPath: string | undefined,
		maxBytes = TRANSCRIPT_TAIL_MAX_BYTES,
		maxEntries = TRANSCRIPT_MAX_ENTRIES,
	): TranscriptWindowResult {
		if (!sessionPath) return { entries: [], hasMore: false };
		let st: ReturnType<typeof statSync>;
		try {
			st = statSync(sessionPath);
		} catch {
			this.fileCache.delete(sessionPath);
			return { entries: [], hasMore: false };
		}
		if (!st.isFile()) return { entries: [], hasMore: false };
		const sig: FileSig = { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs };
		const cached = this.fileCache.get(sessionPath);
		if (
			cached &&
			cached.sig.ino === sig.ino &&
			cached.sig.size === sig.size &&
			cached.sig.mtimeMs === sig.mtimeMs &&
			cached.maxBytes === maxBytes &&
			cached.maxEntries === maxEntries
		) {
			// Refresh LRU recency.
			this.fileCache.delete(sessionPath);
			this.fileCache.set(sessionPath, cached);
			return cached.result;
		}

		// Incremental append fast path: same inode, strict byte growth within window budget, same tier window.
		if (
			cached &&
			cached.sig.ino === sig.ino &&
			cached.maxBytes === maxBytes &&
			cached.maxEntries === maxEntries &&
			sig.size >= cached.committedOffset &&
			sig.size > cached.sig.size &&
			sig.size - cached.windowStart <= Math.max(maxBytes * 1.25, maxBytes + 64 * 1024)
		) {
			const incremental = this.tryIncrementalAppend(sessionPath, cached, sig);
			if (incremental) {
				this.fileCache.delete(sessionPath);
				this.fileCache.set(sessionPath, incremental);
				return incremental.result;
			}
		}

		const full = this.readMemberFull(sessionPath, sig, maxBytes, maxEntries);
		this.fileCache.delete(sessionPath);
		while (this.fileCache.size >= 6) {
			const oldest = this.fileCache.keys().next().value;
			if (oldest === undefined) break;
			this.fileCache.delete(oldest);
		}
		this.fileCache.set(sessionPath, full);
		return full.result;
	}

	private readMemberFull(
		sessionPath: string,
		sig: FileSig,
		maxBytes: number,
		maxEntries: number,
	): CachedMemberTranscript {
		let tail: ReturnType<typeof readTailUtf8WindowWithMeta>;
		try {
			tail = readTailUtf8WindowWithMeta(sessionPath, maxBytes);
		} catch {
			return {
				sig,
				maxBytes,
				maxEntries,
				windowStart: 0,
				committedOffset: 0,
				fileTruncated: false,
				entriesTruncated: false,
				committedEntries: [],
				callNameById: new Map(),
				lastRecordId: undefined,
				result: { entries: [], hasMore: false },
			};
		}
		const committedRecords = parseJsonlRecords(tail.committedText);
		const committedBranch = resolveTranscriptBranch(committedRecords);
		const committedEntries: TranscriptEntry[] = [];
		const callNameById = new Map<string, string>();
		for (const rec of committedBranch) {
			appendTranscriptEntry(rec, committedEntries, callNameById);
		}
		let entriesTruncated = false;
		if (Number.isFinite(maxEntries) && committedEntries.length > maxEntries) {
			committedEntries.splice(0, committedEntries.length - maxEntries);
			entriesTruncated = true;
		}
		let lastRecordId: string | undefined;
		for (let i = committedBranch.length - 1; i >= 0; i--) {
			const id = committedBranch[i]?.id;
			if (typeof id === "string" && id.length > 0) {
				lastRecordId = id;
				break;
			}
		}

		const trailingRecords = parseJsonlRecords(tail.trailingText);
		let displayEntries = committedEntries;
		let displayEntriesTruncated = entriesTruncated;
		if (trailingRecords.length > 0) {
			const combined = [...committedEntries];
			const tempCalls = new Map(callNameById);
			for (const rec of trailingRecords) {
				appendTranscriptEntry(rec, combined, tempCalls);
			}
			if (Number.isFinite(maxEntries) && combined.length > maxEntries) {
				displayEntries = combined.slice(-maxEntries);
				displayEntriesTruncated = true;
			} else {
				displayEntries = combined;
			}
		}

		return {
			sig,
			maxBytes,
			maxEntries,
			windowStart: tail.windowStart,
			committedOffset: tail.committedOffset,
			fileTruncated: tail.truncated,
			entriesTruncated,
			committedEntries,
			callNameById,
			lastRecordId,
			result: {
				entries: displayEntries,
				hasMore: tail.truncated || displayEntriesTruncated,
			},
		};
	}

	private tryIncrementalAppend(
		sessionPath: string,
		cached: CachedMemberTranscript,
		sig: FileSig,
	): CachedMemberTranscript | undefined {
		let delta: ReturnType<typeof readByteRangeUtf8Split>;
		try {
			delta = readByteRangeUtf8Split(sessionPath, cached.committedOffset, sig.size);
		} catch {
			return undefined;
		}
		const newCommitted = parseJsonlRecords(delta.committedText);
		let lastRecordId = cached.lastRecordId;
		for (const rec of newCommitted) {
			const recType = typeof rec.type === "string" ? rec.type : "";
			if (recType === "session") return undefined;
			const hasParentField = Object.hasOwn(rec, "parentId");
			const parentId = typeof rec.parentId === "string" ? rec.parentId : undefined;
			if (hasParentField && parentId === undefined) {
				// Explicit root / context reset (`parentId: null`) needs full branch chaining.
				if (lastRecordId !== undefined) return undefined;
			} else if (parentId !== undefined && lastRecordId !== undefined && parentId !== lastRecordId) {
				// Non-linear branch jump (e.g. `/tree`): re-resolve full branch.
				return undefined;
			}
			if (typeof rec.id === "string" && rec.id.length > 0) {
				lastRecordId = rec.id;
			}
		}

		const nextCommittedEntries = newCommitted.length > 0 ? [...cached.committedEntries] : cached.committedEntries;
		const nextCalls = cached.callNameById;
		for (const rec of newCommitted) {
			appendTranscriptEntry(rec, nextCommittedEntries, nextCalls);
		}
		let entriesTruncated = cached.entriesTruncated;
		if (Number.isFinite(cached.maxEntries) && nextCommittedEntries.length > cached.maxEntries) {
			nextCommittedEntries.splice(0, nextCommittedEntries.length - cached.maxEntries);
			entriesTruncated = true;
		}

		const trailingRecords = parseJsonlRecords(delta.trailingText);
		let displayEntries = nextCommittedEntries;
		let displayEntriesTruncated = entriesTruncated;
		if (trailingRecords.length > 0) {
			const combined = [...nextCommittedEntries];
			const tempCalls = new Map(nextCalls);
			for (const rec of trailingRecords) {
				appendTranscriptEntry(rec, combined, tempCalls);
			}
			if (Number.isFinite(cached.maxEntries) && combined.length > cached.maxEntries) {
				displayEntries = combined.slice(-cached.maxEntries);
				displayEntriesTruncated = true;
			} else {
				displayEntries = combined;
			}
		}

		return {
			sig,
			maxBytes: cached.maxBytes,
			maxEntries: cached.maxEntries,
			windowStart: cached.windowStart,
			committedOffset: cached.committedOffset + delta.committedBytes,
			fileTruncated: cached.fileTruncated,
			entriesTruncated,
			committedEntries: nextCommittedEntries,
			callNameById: nextCalls,
			lastRecordId,
			result: {
				entries: displayEntries,
				hasMore: cached.fileTruncated || displayEntriesTruncated,
			},
		};
	}

	readMember(sessionPath: string | undefined): TranscriptEntry[] {
		return this.readMemberWindow(sessionPath).entries;
	}

	readBossWindow(
		rawEntries: readonly unknown[] | undefined,
		maxEntries = TRANSCRIPT_MAX_ENTRIES,
	): TranscriptWindowResult {
		if (!rawEntries || rawEntries.length === 0) return { entries: [], hasMore: false };
		const lastRef = rawEntries[rawEntries.length - 1];
		if (
			this.bossCache &&
			this.bossCache.len === rawEntries.length &&
			this.bossCache.lastRef === lastRef &&
			this.bossCache.maxEntries === maxEntries
		) {
			return this.bossCache.result;
		}
		const result = buildTranscriptWindowFromEntries(rawEntries, maxEntries);
		this.bossCache = { len: rawEntries.length, lastRef, maxEntries, result };
		return result;
	}

	readBoss(rawEntries: readonly unknown[] | undefined): TranscriptEntry[] {
		return this.readBossWindow(rawEntries).entries;
	}

	clear(): void {
		this.fileCache.clear();
		this.bossCache = undefined;
	}
}

/** Maximum bytes read from a single deliverable or report file for TUI display. */
const DELIVERABLE_READ_MAX_BYTES = 64 * 1024;

/**
 * Read at most `maxBytes` of a UTF-8 file without loading the whole file into memory.
 * When the file is longer, the decoded prefix ends on a complete UTF-8 character boundary.
 */
function readUtf8Prefix(path: string, maxBytes: number): { text: string; truncated: boolean } {
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const buf = Buffer.allocUnsafe(maxBytes + 1);
		let total = 0;
		while (total < buf.length) {
			const read = readSync(fd, buf, total, buf.length - total, total);
			if (read <= 0) break;
			total += read;
		}
		if (total <= maxBytes) return { text: buf.subarray(0, total).toString("utf8"), truncated: false };
		let cut = maxBytes;
		let i = cut - 1;
		let continuation = 0;
		while (i >= 0 && (buf[i]! & 0xc0) === 0x80 && continuation < 3) {
			i--;
			continuation++;
		}
		if (i < 0) {
			cut = 0;
		} else {
			const lead = buf[i]!;
			let expected = 1;
			if ((lead & 0xe0) === 0xc0) expected = 2;
			else if ((lead & 0xf0) === 0xe0) expected = 3;
			else if ((lead & 0xf8) === 0xf0) expected = 4;
			if (cut - i < expected) cut = i;
		}
		return { text: buf.subarray(0, cut).toString("utf8"), truncated: true };
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// ignore
			}
		}
	}
}

function parseVersionFromPath(filePath: string): number | undefined {
	const match = /\.v(\d+)\.md$/i.exec(filePath);
	if (!match?.[1]) return undefined;
	const parsed = Number.parseInt(match[1], 10);
	return Number.isFinite(parsed) && parsed >= 1 ? parsed : undefined;
}

function isRegularFile(filePath: string | undefined): filePath is string {
	if (!filePath) return false;
	try {
		return statSync(filePath).isFile();
	} catch {
		return false;
	}
}

/**
 * Pick the authoritative on-disk artifact path for a task:
 * - When only one of `deliverablePath` / `reportPath` exists as a regular file, return it.
 * - When both exist and point to different files (e.g. round 1 wrote `.v1.md`, then round 2 rework failed or fell back to `<taskId>.md`),
 *   prefer `reportPath` whenever its mtime is at least as recent as `deliverablePath` so stale prior-round deliverables never mask a newer fallback report.
 */
/** Whether a persisted artifact path resolves (lexically and through realpath) inside the current team's artifact roots; returns the normalized absolute path on success. */
function containedTeamArtifact(candidate: string | undefined, teamRoot: string): string | undefined {
	if (!candidate) return undefined;
	// Validate and return against the same teamRoot base: a relative recorded path must never be opened relative to process.cwd().
	const resolved = isAbsolute(candidate) ? candidate : resolve(teamRoot, candidate);
	const contained = ["members", "deliverables", "reports"].some((dir) =>
		memberPathInside({ root: teamRoot, members: join(teamRoot, dir) }, resolved),
	);
	return contained ? resolved : undefined;
}

export function resolveTaskArtifactPath(
	task: {
		deliverablePath?: string;
		reportPath?: string;
	},
	teamRoot?: string,
): string | undefined {
	const deliverablePath = teamRoot ? containedTeamArtifact(task.deliverablePath, teamRoot) : task.deliverablePath;
	const reportPath = teamRoot ? containedTeamArtifact(task.reportPath, teamRoot) : task.reportPath;
	const hasDel = isRegularFile(deliverablePath);
	const hasRep = isRegularFile(reportPath);
	if (hasDel && hasRep) {
		if (reportPath === deliverablePath) return deliverablePath;
		try {
			const delMtime = statSync(deliverablePath!).mtimeMs;
			const repMtime = statSync(reportPath!).mtimeMs;
			return repMtime >= delMtime ? reportPath : deliverablePath;
		} catch {
			return reportPath;
		}
	}
	if (hasDel) return deliverablePath;
	if (hasRep) return reportPath;
	return undefined;
}

/**
 * Read a task's persisted deliverable (`.v<N>.md`) or fallback report (`.md`) from disk,
 * redacting secrets (M13) and stripping terminal escape sequences for safe TUI rendering.
 */
export function readTaskDeliverableFile(
	task: { taskId: string; deliverablePath?: string; deliverableVersion?: number; reportPath?: string },
	projectRoot?: string,
	teamRootOverride?: string,
): TaskDeliverableView | undefined {
	const teamRoot = teamRootOverride ?? (projectRoot ? ordonRoot(projectRoot) : undefined);
	const preferredPath = resolveTaskArtifactPath(task, teamRoot);
	if (!preferredPath) return undefined;

	let raw: string;
	let truncated = false;
	try {
		const st = statSync(preferredPath);
		if (!st.isFile()) return undefined;
		const read = readUtf8Prefix(preferredPath, DELIVERABLE_READ_MAX_BYTES);
		raw = read.text;
		truncated = read.truncated;
	} catch {
		return undefined;
	}

	const lines = sanitizeMultiline(raw, DELIVERABLE_READ_MAX_BYTES);
	if (truncated) lines.push(TRUNCATION_MARKER);
	if (lines.length === 0) return undefined;

	const isDeliverable =
		Boolean(task.deliverablePath && preferredPath === task.deliverablePath) ||
		parseVersionFromPath(preferredPath) !== undefined ||
		/^# Deliverable:\s+/.test(lines[0] ?? "");
	const version = isDeliverable
		? (preferredPath === task.deliverablePath
				? (task.deliverableVersion ?? parseVersionFromPath(preferredPath))
				: (parseVersionFromPath(preferredPath) ?? task.deliverableVersion))
		: undefined;
	let versions: number[] | undefined;
	if (isDeliverable) {
		try {
			const listed = listDeliverableVersions(dirname(preferredPath), task.taskId).map((v) => v.version);
			if (listed.length > 0) versions = listed;
		} catch {
			// Ignore directory scan failures; keep single version metadata.
		}
	}
	const displayPath = projectRoot
		? relative(projectRoot, preferredPath).replace(/\\/g, "/") || preferredPath
		: preferredPath;
	return {
		path: preferredPath,
		displayPath,
		...(version !== undefined ? { version } : {}),
		...(versions ? { versions } : {}),
		isDeliverable,
		lines,
	};
}

/**
 * Signature-keyed cache for task deliverables displayed in `/ordon view` task detail panes,
 * avoiding repeated disk reads across 20fps frames while refreshing immediately on rework/update.
 */
export class DeliverableContentCache {
	private cache = new Map<string, { sig: FileSig; view: TaskDeliverableView }>();

	read(
		task: { taskId: string; deliverablePath?: string; deliverableVersion?: number; reportPath?: string } | undefined,
		projectRoot?: string,
		teamRootOverride?: string,
	): TaskDeliverableView | undefined {
		if (!task) return undefined;
		const teamRoot = teamRootOverride ?? (projectRoot ? ordonRoot(projectRoot) : undefined);
		const candidate = resolveTaskArtifactPath(task, teamRoot);
		if (!candidate) return undefined;
		const cacheKey = `${task.taskId}\0${candidate}`;
		let st: ReturnType<typeof statSync>;
		try {
			st = statSync(candidate);
		} catch {
			this.cache.delete(cacheKey);
			return undefined;
		}
		if (!st.isFile()) {
			this.cache.delete(cacheKey);
			return undefined;
		}
		const sig: FileSig = { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs };
		const cached = this.cache.get(cacheKey);
		if (cached && cached.sig.ino === sig.ino && cached.sig.size === sig.size && cached.sig.mtimeMs === sig.mtimeMs) {
			this.cache.delete(cacheKey);
			this.cache.set(cacheKey, cached);
			return cached.view;
		}
		const view = readTaskDeliverableFile(task, projectRoot, teamRoot);
		if (!view) return undefined;
		this.cache.delete(cacheKey);
		while (this.cache.size >= 16) {
			const oldest = this.cache.keys().next().value;
			if (oldest === undefined) break;
			this.cache.delete(oldest);
		}
		this.cache.set(cacheKey, { sig, view });
		return view;
	}

	clear(): void {
		this.cache.clear();
	}
}

const GATE_LOG_READ_MAX_BYTES = 256 * 1024;
const GATE_LOG_MAX_LINES = 2_000;

function safeGateFileSegment(raw: string): string {
	return raw.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 64) || "task";
}

function containedGateLogPath(
	candidate: string | undefined,
	projectRoot: string | undefined,
	teamRoot: string | undefined,
): string | undefined {
	if (!candidate || !teamRoot) return undefined;
	const resolved = isAbsolute(candidate)
		? candidate
		: projectRoot
			? resolve(projectRoot, candidate)
			: resolve(teamRoot, candidate);
	const acceptanceDir = join(teamRoot, "logs", "acceptance");
	if (!memberPathInside({ root: teamRoot, members: acceptanceDir }, resolved)) return undefined;
	return isRegularFile(resolved) ? resolved : undefined;
}

function readGateLogTailLines(absPath: string): string[] {
	try {
		const st = statSync(absPath);
		if (!st.isFile() || st.size <= 0) return [];
		const raw = readTailUtf8(absPath, GATE_LOG_READ_MAX_BYTES);
		const lines = sanitizeMultiline(raw, GATE_LOG_READ_MAX_BYTES);
		if (lines.length > GATE_LOG_MAX_LINES) {
			return [
				`… (+${lines.length - GATE_LOG_MAX_LINES} earlier lines omitted)`,
				...lines.slice(-GATE_LOG_MAX_LINES),
			];
		}
		return lines;
	} catch {
		return [];
	}
}

/**
 * Signature-keyed cache for `{ run }` gate log files under `<teamRoot>/logs/acceptance/`.
 * Supports both completed gates (`node.gateResults[].logPath`) and LIVE running gates (streaming
 * logs written by `AcceptanceRunner` at `<wfId>-<nodeId>-v<round>-gate-check<N>.log`, with fallback
 * to legacy `wf-<wfId>-...` files).
 */
export class GateLogCache {
	private fileCache = new Map<string, { sig: FileSig; lines: string[] }>();

	private readCachedLines(absPath: string | undefined): string[] {
		if (!absPath) return [];
		let st: ReturnType<typeof statSync>;
		try {
			st = statSync(absPath);
		} catch {
			this.fileCache.delete(absPath);
			return [];
		}
		if (!st.isFile()) {
			this.fileCache.delete(absPath);
			return [];
		}
		const sig: FileSig = { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs };
		const hit = this.fileCache.get(absPath);
		if (hit && hit.sig.ino === sig.ino && hit.sig.size === sig.size && hit.sig.mtimeMs === sig.mtimeMs) {
			this.fileCache.delete(absPath);
			this.fileCache.set(absPath, hit);
			return hit.lines;
		}
		const lines = readGateLogTailLines(absPath);
		this.fileCache.delete(absPath);
		while (this.fileCache.size >= 16) {
			const oldest = this.fileCache.keys().next().value;
			if (oldest === undefined) break;
			this.fileCache.delete(oldest);
		}
		this.fileCache.set(absPath, { sig, lines });
		return lines;
	}

	read(
		wf: Pick<ViewWorkflow, "id" | "round">,
		node: ViewWfNode,
		projectRoot?: string,
		teamRootOverride?: string,
	): GateOutputView {
		const teamRoot = teamRootOverride ?? (projectRoot ? ordonRoot(projectRoot) : undefined);
		const toDisplayPath = (abs: string | undefined): string | undefined => {
			if (!abs) return undefined;
			return projectRoot ? relative(projectRoot, abs).replace(/\\/g, "/") || abs : abs;
		};
		const entries: GateCheckLogEntry[] = [];

		if (node.gateResults && node.gateResults.length > 0) {
			for (const res of node.gateResults) {
				const abs = containedGateLogPath(res.logPath, projectRoot, teamRoot);
				const lines = this.readCachedLines(abs);
				entries.push({
					command: redactCommandSecrets(res.command),
					status: res.cached ? "cached" : res.ok ? "passed" : "failed",
					...(res.exitCode !== undefined ? { exitCode: res.exitCode } : {}),
					durationMs: res.durationMs,
					...(res.cachedFrom ? { cachedFrom: res.cachedFrom } : {}),
					...(res.summary?.length ? { summary: res.summary } : {}),
					...(res.errorSnippet ? { errorSnippet: redactCommandSecrets(res.errorSnippet) } : {}),
					...(abs ? { displayPath: toDisplayPath(abs) } : res.logPath ? { displayPath: res.logPath } : {}),
					lines,
				});
			}
		} else if (node.run && node.run.length > 0) {
			const rawGateKey = `wf:${wf.id}:${node.id}`;
			const primaryPrefix = safeGateFileSegment(rawGateKey.replace(/^wf:(?=wf-)/, ""));
			const legacyPrefix = safeGateFileSegment(rawGateKey);
			for (let i = 0; i < node.run.length; i += 1) {
				const cmd = redactCommandSecrets(node.run[i]!);
				const primaryCandidate = teamRoot
					? join(teamRoot, "logs", "acceptance", `${primaryPrefix}-v${wf.round}-gate-check${i + 1}.log`)
					: undefined;
				const primaryAbs = containedGateLogPath(primaryCandidate, projectRoot, teamRoot);
				let lines = this.readCachedLines(primaryAbs);
				let abs = primaryAbs;
				if (lines.length === 0 && legacyPrefix !== primaryPrefix && teamRoot) {
					const legacyCandidate = join(teamRoot, "logs", "acceptance", `${legacyPrefix}-v${wf.round}-gate-check${i + 1}.log`);
					const legacyAbs = containedGateLogPath(legacyCandidate, projectRoot, teamRoot);
					const legacyLines = this.readCachedLines(legacyAbs);
					if (legacyLines.length > 0) {
						abs = legacyAbs;
						lines = legacyLines;
					}
				}
				const status: GateCheckLogEntry["status"] =
					node.state === "running"
						? node.gateQueuePos !== undefined
							? "waiting"
							: "running"
						: node.state === "passed"
							? "passed"
							: node.state === "failed" || node.state === "blocked"
								? "failed"
								: "waiting";
				entries.push({
					command: cmd,
					status,
					...(abs ? { displayPath: toDisplayPath(abs) } : {}),
					lines,
				});
			}
		}

		return {
			wfId: wf.id,
			nodeId: node.id,
			entries,
		};
	}

	clear(): void {
		this.fileCache.clear();
	}
}
