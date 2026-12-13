/**
 * Session transcript reader and structured formatter for the `/steward view` role detail pane.
 *
 * Reads the active branch of Boss's in-memory session entries or a member's `members/<dir>/session.jsonl`
 * (tail-bounded and cached by file signature so 20fps TUI renders never spin on disk I/O), preserving
 * complete user/task inputs, full assistant replies, full tool call arguments, and tool return results.
 *
 * M13 safety: all displayed text and tool arguments pass through `redactCommandSecrets` and terminal
 * escape stripping before reaching the canvas; nothing is persisted back to disk.
 */

import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { replaceControlCharacters, stripTerminalSequences } from "@earendil-works/pi-tui";
import { scrubInjectedText } from "../../workflow/clone-seed.js";
import { redactCommandSecrets } from "../../workflow/report.js";
import type { TranscriptEntry } from "./types.js";

/** Tail bytes read from an on-disk `session.jsonl` for detail inspection (keeps huge histories snappy). */
export const TRANSCRIPT_TAIL_MAX_BYTES = 512 * 1024;
/** Maximum structured transcript blocks retained for the detail pane. */
export const TRANSCRIPT_MAX_ENTRIES = 160;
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
	if (truncated) out.push("… [truncated for display]");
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
 * Walk the active branch through `id`/`parentId` pointers (skipping abandoned `/tree` branches or
 * pre-reset branches) without discarding messages before a compaction marker.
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

	const reversed: Record<string, unknown>[] = [];
	const visited = new Set<string>();
	let current: Record<string, unknown> | undefined = leaf;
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
}

/** Convert Pi session entries (Boss in-memory entries or parsed `session.jsonl` lines) into displayable transcript blocks. */
export function buildTranscriptFromEntries(
	entries: readonly unknown[] | undefined,
	maxEntries = TRANSCRIPT_MAX_ENTRIES,
): TranscriptEntry[] {
	if (!entries || entries.length === 0) return [];
	const branch = resolveTranscriptBranch(entries);
	const out: TranscriptEntry[] = [];
	const callNameById = new Map<string, string>();

	for (const entry of branch) {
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
			continue;
		}
		if (entryType === "custom_message") {
			if (entry.display === false) continue;
			const customType = typeof entry.customType === "string" ? entry.customType : "notice";
			const raw = extractTextContent(entry.content);
			const cleaned = scrubInjectedText(raw);
			const lines = sanitizeMultiline(cleaned);
			if (lines.length === 0) continue;
			out.push({
				kind: "system",
				label: customType,
				ts: parseTimestamp(entry),
				lines,
			});
			continue;
		}
		if (entryType !== "message") continue;
		const msg = asRecord(entry.message);
		if (!msg) continue;
		const role = typeof msg.role === "string" ? msg.role : "";
		const ts = parseTimestamp(entry, msg);

		if (role === "user") {
			const raw = extractTextContent(msg.content);
			const cleaned = scrubInjectedText(raw);
			const lines = sanitizeMultiline(cleaned);
			if (lines.length === 0) continue;
			out.push({ kind: "input", ...(ts ? { ts } : {}), lines });
			continue;
		}

		if (role === "assistant") {
			const content = msg.content;
			if (typeof content === "string") {
				const lines = sanitizeMultiline(content);
				if (lines.length > 0) out.push({ kind: "reply", ...(ts ? { ts } : {}), lines });
				continue;
			}
			if (!Array.isArray(content)) continue;
			for (const part of content) {
				const block = asRecord(part);
				if (!block) continue;
				const bType = typeof block.type === "string" ? block.type : "";
				if (bType === "text" && typeof block.text === "string") {
					const lines = sanitizeMultiline(block.text);
					if (lines.length > 0) out.push({ kind: "reply", ...(ts ? { ts } : {}), lines });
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
			continue;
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

	return out.length > maxEntries ? out.slice(-maxEntries) : out;
}

function readTailUtf8(path: string, maxBytes: number): string {
	let fd: number | undefined;
	try {
		const size = statSync(path).size;
		if (size <= 0) return "";
		const start = Math.max(0, size - maxBytes);
		const len = size - start;
		const buf = Buffer.allocUnsafe(len);
		fd = openSync(path, "r");
		const bytesRead = readSync(fd, buf, 0, len, start);
		const text = buf.subarray(0, bytesRead).toString("utf8");
		if (start > 0) {
			const nl = text.indexOf("\n");
			return nl >= 0 ? text.slice(nl + 1) : "";
		}
		return text;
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

/** Parse the tail of an on-disk `session.jsonl` into structured transcript entries. */
export function readSessionTranscriptFile(
	sessionPath: string,
	maxBytes = TRANSCRIPT_TAIL_MAX_BYTES,
	maxEntries = TRANSCRIPT_MAX_ENTRIES,
): TranscriptEntry[] {
	if (!sessionPath || !existsSync(sessionPath)) return [];
	let raw: string;
	try {
		raw = readTailUtf8(sessionPath, maxBytes);
	} catch {
		return [];
	}
	if (!raw) return [];
	const parsed: unknown[] = [];
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			parsed.push(JSON.parse(trimmed));
		} catch {
			// Skip incomplete trailing line being written concurrently.
		}
	}
	return buildTranscriptFromEntries(parsed, maxEntries);
}

/**
 * Lightweight cache for `/steward view` detail-pane transcripts:
 * - On-disk member sessions are keyed by `(path, ino, size, mtimeMs)` so unchanged files do zero disk reads at 20fps.
 * - Boss in-memory entries are keyed by `(length, lastEntryRef)` so idle frames avoid re-parsing.
 */
export class DetailTranscriptCache {
	private fileCache = new Map<string, { sig: FileSig; entries: TranscriptEntry[] }>();
	private bossCache: { len: number; lastRef: unknown; entries: TranscriptEntry[] } | undefined;

	readMember(sessionPath: string | undefined): TranscriptEntry[] {
		if (!sessionPath) return [];
		let st: ReturnType<typeof statSync>;
		try {
			st = statSync(sessionPath);
		} catch {
			this.fileCache.delete(sessionPath);
			return [];
		}
		if (!st.isFile()) return [];
		const sig: FileSig = { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs };
		const cached = this.fileCache.get(sessionPath);
		if (cached && cached.sig.ino === sig.ino && cached.sig.size === sig.size && cached.sig.mtimeMs === sig.mtimeMs) {
			return cached.entries;
		}
		const entries = readSessionTranscriptFile(sessionPath);
		if (this.fileCache.size >= 32) this.fileCache.clear();
		this.fileCache.set(sessionPath, { sig, entries });
		return entries;
	}

	readBoss(rawEntries: readonly unknown[] | undefined): TranscriptEntry[] {
		if (!rawEntries || rawEntries.length === 0) return [];
		const lastRef = rawEntries[rawEntries.length - 1];
		if (this.bossCache && this.bossCache.len === rawEntries.length && this.bossCache.lastRef === lastRef) {
			return this.bossCache.entries;
		}
		const entries = buildTranscriptFromEntries(rawEntries);
		this.bossCache = { len: rawEntries.length, lastRef, entries };
		return entries;
	}

	clear(): void {
		this.fileCache.clear();
		this.bossCache = undefined;
	}
}
