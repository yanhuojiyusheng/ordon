/**
 * Turn-level token trace extractor (pure TS, zero relative runtime `.js` imports).
 *
 * Deliberately limited to types and pure syntax, plus one `.ts`-suffixed import of `workflow/report.ts` (also strip-types safe), so `src/rack/rack.ts`
 * can share one implementation of extraction, trigger attribution and Bili-compression detection between Node `--experimental-strip-types` direct runs and the tsc-compiled foreground host page.
 *
 * Strictly follows the M13 redaction policy: only numbers, character lengths, tool names, collaboration targets and attribution labels are extracted;
 * raw message bodies, thinking text, shell commands and tool arguments are never persisted.
 */

import { hasBoardWriteArgs, type BoardMutationInput } from "../workflow/board-edit.ts";
import { clipText } from "../workflow/report.ts";
import { reconcileUsageCost, type ModelCostRegistry } from "./model-cost.ts";

export type TokenTraceKind = "turn" | "tool_usage" | "compaction" | "branch_summary" | "side_usage";

export type TokenTraceTriggerKind =
	| "user"
	| "task_assign"
	| "talk"
	| "report"
	| "receipt"
	| "handover"
	| "wait_timeout"
	| "tool_result"
	| "compaction"
	| "side"
	| "unknown";

export type TokenTraceCompressionKind =
	| "none"
	| "bili_tool_only"
	| "bili_tool_mixed"
	| "bili_auto_fold"
	| "bili_acp_marker"
	| "pi_compact";

export interface TokenTraceToolCall {
	name: string;
	argsChars: number;
	target?: string;
	reportKind?: string;
	taskId?: string;
	/** Whitelisted short enum sub-action (e.g. `show`/`merge` for `worktree`, `ready`/`profiles` for `get_task`, `review`/`batch` for `create_task`). M13-safe: never raw args. */
	subAction?: string;
	/** Whitelisted short enum output format / view mode (e.g. `text`/`json`/`definition` for `get_wf`, `summary`/`stat`/`full`/`diff`/`integration` for `worktree show`). M13-safe: never raw args. */
	format?: string;
}

export interface TokenTraceUsage {
	input: number;
	cacheRead: number;
	cacheWrite: number;
	cacheWrite1h?: number;
	output: number;
	reasoning?: number;
	total: number;
	cost: number;
	costBreakdown?: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
	};
}

export interface TokenTraceToolResult {
	/** Producing tool name of one prior-turn `toolResult` message. */
	name: string;
	/** Character length of that message's text content (M13-safe: numeric length only). */
	chars: number;
}

export interface TokenTraceTrigger {
	kind: TokenTraceTriggerKind;
	/** Display compatibility string: for multi-tool error turns, the failing tool names comma-joined in chronological order. */
	from?: string;
	/**
	 * Per-result `{ name, chars }` breakdown (chronological, duplicates preserved) emitted only when the wake followed
	 * multiple `toolResult` messages, so aggregation averages each tool's own result lengths; single-result triggers keep
	 * just `from` + `prevToolResultChars`, and legacy records may lack this field entirely.
	 */
	prevToolResults?: TokenTraceToolResult[];
	isError?: boolean;
	prevToolResultChars?: number;
	/** Total character count of fresh inbound message(s) delivered in this wake (M13-safe: numeric length only). */
	inboundChars?: number;
	/** Character count of Ordon dynamic status blocks (`[Capacity]`, `[READY]`, `[Hint]`, `[Tail-alert]`, `[NOW]`, `[ORDON ACTIVE]`, etc.) in this wake. */
	statusInjectChars?: number;
	/** Subset of `statusInjectChars` whose normalized block content was already injected earlier in the same session. */
	repeatedStatusChars?: number;
}

export interface TokenTraceAction {
	stopReason?: string;
	textChars: number;
	thinkingChars: number;
	toolCalls: TokenTraceToolCall[];
}

export interface TokenTraceCache {
	prevPromptTokens?: number;
	promptDelta?: number;
	idleMs?: number;
	ordonReanchored?: boolean;
}

export interface TokenTraceCompression {
	kind: TokenTraceCompressionKind;
	tools?: string[];
	blocksCreated?: number;
	outcome?: string;
	postFoldTurn?: boolean;
}

export interface TurnTracePayload {
	kind: TokenTraceKind;
	ts: number;
	sessionId?: string;
	turnIndex?: number;
	model?: {
		provider?: string;
		id?: string;
		requestedId?: string;
		thinkingLevel?: string;
	};
	trigger: TokenTraceTrigger;
	action: TokenTraceAction;
	usage: TokenTraceUsage;
	cache?: TokenTraceCache;
	compression: TokenTraceCompression;
	durationMs: number;
	ttftMs?: number;
	isRetry?: boolean;
}

/** Context management/retrieval tools registered or intercepted by `billion-context`. */
export const BILI_TOOL_NAMES = new Set([
	"compress",
	"absorb",
	"decompress",
	"search_context",
	"acp_status",
	"acp_cache",
	"acp_read_original_image",
	"acp_rule",
	"acp_retire",
	"acp_rewrite",
]);

/** Bili write tools that really trigger context folding/prefix rewriting. */
export const BILI_FOLD_TOOLS = new Set(["compress", "absorb", "acp_retire", "acp_rewrite"]);

/** The visible success marker of a compaction, consistent with `retention.ts` / `billion-context`. */
export const ACP_MARKER_RE = /^(?:📦|🫧|🗄\uFE0F?|✂\uFE0F?)[ \t]?\[ACP\](?!.*FAILED)/mu;

/** Whitelist of tools from which only safe collaboration metadata may be extracted (M13 redaction). */
const SAFE_META_TOOLS = new Set([
	"talk",
	"create_wf",
	"update_wf",
	"finish_wf",
	"create_task",
	"rework_task",
	"note",
	"deliver",
	"report",
	"finish_task",
	"get_wf",
	"get_task",
	"worktree",
	"board",
	"pool",
]);

/** Whitelisted static enum values per tool for `TokenTraceToolCall.subAction` (M13 redaction: arbitrary arg strings are never persisted). */
const SAFE_SUB_ACTION_ENUMS: Readonly<Record<string, ReadonlySet<string>>> = {
	worktree: new Set(["show", "merge", "drop", "list", "sync", "init", "create"]),
	bg_task: new Set(["start", "status", "list", "cancel", "logs"]),
	dept: new Set(["create", "move", "lead", "dissolve"]),
	board: new Set(["read", "write"]),
	pool: new Set(["list", "create", "add", "remove", "dissolve"]),
	get_wf: new Set(["all", "plan", "assigned", "ready", "decisions", "profiles"]),
	get_task: new Set(["all", "plan", "assigned", "ready", "profiles"]),
};

const SAFE_GET_WF_FORMATS = new Set(["text", "json", "definition"]);
const SAFE_WORKTREE_SHOW_DETAILS = new Set(["summary", "stat", "full", "diff"]);

function extractSafeFormat(toolName: string, rawArgs: unknown, subAction?: string): string | undefined {
	const argsObj = asRecord(rawArgs);
	if (!argsObj) return undefined;
	if (toolName === "get_wf" || toolName === "get_task") {
		if (typeof argsObj.format === "string") {
			const norm = argsObj.format.trim().toLowerCase();
			if (SAFE_GET_WF_FORMATS.has(norm)) return norm;
		}
		return undefined;
	}
	if (toolName === "worktree" && subAction === "show") {
		if (argsObj.integration === true) {
			return argsObj.strategy === "linear" ? "integration:linear" : "integration";
		}
		if (typeof argsObj.detail === "string") {
			const norm = argsObj.detail.trim().toLowerCase();
			if (SAFE_WORKTREE_SHOW_DETAILS.has(norm)) return norm;
		}
		return undefined;
	}
	return undefined;
}

function extractSafeSubAction(toolName: string, rawArgs: unknown): string | undefined {
	const argsObj = asRecord(rawArgs);
	if (!argsObj) return undefined;
	if (toolName === "board") {
		return hasBoardWriteArgs(argsObj as BoardMutationInput) ? "write" : "read";
	}
	const allowed = SAFE_SUB_ACTION_ENUMS[toolName];
	if (allowed) {
		const raw =
			toolName === "get_wf" || toolName === "get_task"
				? (typeof argsObj.wfId === "string" && argsObj.wfId.trim()) ||
					  (typeof argsObj.taskId === "string" && argsObj.taskId.trim())
					? "task"
					: typeof argsObj.section === "string"
						? argsObj.section.trim().toLowerCase()
						: (typeof argsObj.member === "string" && argsObj.member.trim()) ||
							  (typeof argsObj.module === "string" && argsObj.module.trim())
							? "profiles"
							: ""
				: typeof argsObj.action === "string"
					? argsObj.action.trim().toLowerCase()
					: "";
		if (raw === "task" && (toolName === "get_wf" || toolName === "get_task")) return "task";
		return allowed.has(raw) ? raw : undefined;
	}
	if (toolName === "create_wf") {
		if (argsObj.preview === true) return "preview";
		if (typeof argsObj.wfId === "string" && argsObj.wfId.trim()) return "rework";
		if (Array.isArray(argsObj.items)) return "batch";
		if (argsObj.nodes && typeof argsObj.nodes === "object") return "graph";
		if (typeof argsObj.target === "string" && argsObj.target.trim().toLowerCase() === "boss") return "boss";
		return "staff";
	}
	if (toolName === "finish_wf") {
		if (argsObj.merge === true) return "merge";
		if (Array.isArray(argsObj.items)) {
			const anyMerge = argsObj.items.some((item) => asRecord(item)?.merge === true);
			return anyMerge ? "batch_merge" : "batch";
		}
		if (Array.isArray(argsObj.wfIds)) return "batch";
		return undefined;
	}
	if (toolName === "create_task") {
		if (Array.isArray(argsObj.tasks)) {
			const hasReview = argsObj.tasks.some((item) => {
				const rec = asRecord(item);
				return Boolean(rec && typeof rec.reviewOf === "string" && rec.reviewOf.trim());
			});
			return hasReview ? "batch_review" : "batch";
		}
		if (typeof argsObj.target === "string" && argsObj.target.trim().toLowerCase() === "boss") return "boss";
		if (typeof argsObj.reviewOf === "string" && argsObj.reviewOf.trim()) return "review";
		return "staff";
	}
	if (toolName === "finish_task") {
		if (argsObj.merge === true) return "merge";
		if (Array.isArray(argsObj.items)) {
			const anyMerge = argsObj.items.some((item) => asRecord(item)?.merge === true);
			return anyMerge ? "batch_merge" : "batch";
		}
		if (Array.isArray(argsObj.taskIds)) return "batch";
		return undefined;
	}
	return undefined;
}

const PROMPT_DROP_MIN_PEAK = 8_000;
const PROMPT_DROP_MIN_DELTA = 4_000;
const PROMPT_DROP_RATIO = 0.8;

function optNonNeg(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function safeJsonLength(value: unknown): number {
	if (value === undefined || value === null) return 0;
	if (typeof value === "string") return value.length;
	try {
		return JSON.stringify(value).length;
	} catch {
		return 0;
	}
}

function textLengthOfContent(content: unknown): number {
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return 0;
	let total = 0;
	for (const part of content) {
		const block = asRecord(part);
		if (!block) continue;
		if (typeof block.text === "string") total += block.text.length;
	}
	return total;
}

function textStringOfContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const item of content) {
		const block = asRecord(item);
		if (block && block.type === "text" && typeof block.text === "string") {
			parts.push(block.text);
		}
	}
	return parts.join("\n");
}

function shortMetaString(value: unknown, maxLen = 64): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (!trimmed) return undefined;
	return clipText(trimmed, maxLen);
}

/** Extract exact usage and per-item cost from pi-ai `Usage` or a compatible structure; when a live registry is passed, reconcile against the real executing model's prices. */
export function extractRawUsage(
	raw: unknown,
	pricing?: {
		provider?: string;
		requestedModel?: string;
		responseModel?: string;
		registry?: ModelCostRegistry;
	},
): TokenTraceUsage {
	return reconcileUsageCost(raw, pricing);
}

/** Extract the redacted action structure of one assistant response (text/thinking character counts + tool call metadata). */
export function extractAssistantAction(message: unknown): TokenTraceAction {
	const rec = asRecord(message);
	if (!rec) return { textChars: 0, thinkingChars: 0, toolCalls: [] };
	const stopReason = typeof rec.stopReason === "string" ? rec.stopReason : undefined;
	const content = rec.content;
	let textChars = 0;
	let thinkingChars = 0;
	const toolCalls: TokenTraceToolCall[] = [];

	if (typeof content === "string") {
		textChars = content.length;
	} else if (Array.isArray(content)) {
		for (const item of content) {
			const block = asRecord(item);
			if (!block) continue;
			if (block.type === "text" && typeof block.text === "string") {
				textChars += block.text.length;
			} else if (block.type === "thinking" && typeof block.thinking === "string") {
				thinkingChars += block.thinking.length;
			} else if (block.type === "toolCall") {
				const name = typeof block.name === "string" ? block.name.trim() : "";
				if (!name) continue;
				const rawArgs = block.arguments ?? block.args ?? block.input;
				const argsChars = safeJsonLength(rawArgs);
				const entry: TokenTraceToolCall = { name, argsChars };
				const subAction = extractSafeSubAction(name, rawArgs);
				if (subAction) entry.subAction = subAction;
				const format = extractSafeFormat(name, rawArgs, subAction);
				if (format) entry.format = format;
				if (SAFE_META_TOOLS.has(name)) {
					const argsObj = asRecord(rawArgs);
					if (argsObj) {
						if (name === "talk" || name === "create_wf" || name === "create_task" || name === "note") {
							const target = shortMetaString(argsObj.target);
							if (target) entry.target = target;
						} else if (name === "get_wf" || name === "get_task") {
							const member = shortMetaString(argsObj.member);
							if (member) entry.target = member;
						} else if (name === "board" || name === "pool") {
							const dept = shortMetaString(argsObj.department);
							if (dept) entry.target = dept;
						}
						const taskId = shortMetaString(argsObj.wfId ?? argsObj.taskId);
						if (
							taskId &&
							(name === "deliver" ||
								name === "report" ||
								name === "finish_wf" ||
								name === "update_wf" ||
								name === "create_wf" ||
								name === "finish_task" ||
								name === "rework_task" ||
								name === "talk" ||
								name === "get_wf" ||
								name === "get_task")
						) {
							entry.taskId = taskId;
						} else if (name === "worktree") {
							const wtId = shortMetaString(argsObj.id ?? argsObj.taskId ?? argsObj.wfId);
							if (wtId) {
								entry.taskId = wtId;
							} else if (Array.isArray(argsObj.ids)) {
								const ids = (argsObj.ids as unknown[])
									.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
									.map((v) => v.trim());
								if (ids.length > 0) entry.taskId = shortMetaString(ids.join(","));
							}
						} else if ((name === "finish_wf" || name === "finish_task") && Array.isArray(argsObj.items)) {
							// Batch finish calls carry their ids per item: `finish_wf({ items: [{ wfId }] })` and the legacy
							// `finish_task({ items: [{ taskId }] })` payload; collect them in order like the `wfIds`/`taskIds` forms.
							const itemIdKey = name === "finish_wf" ? "wfId" : "taskId";
							const ids = (argsObj.items as unknown[])
								.map((item) => {
									const rec = asRecord(item);
									const value = rec?.[itemIdKey];
									return typeof value === "string" ? value.trim() : "";
								})
								.filter(Boolean);
							if (ids.length > 0) entry.taskId = shortMetaString(ids.join(","));
						} else if ((name === "finish_wf" && Array.isArray(argsObj.wfIds)) || (name === "finish_task" && Array.isArray(argsObj.taskIds))) {
							const rawIds = name === "finish_wf" ? argsObj.wfIds : argsObj.taskIds;
							const ids = (rawIds as unknown[]).filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim());
							if (ids.length > 0) entry.taskId = shortMetaString(ids.join(","));
						}
						if (name === "report") {
							const reportKind = shortMetaString(argsObj.kind, 24);
							if (reportKind) entry.reportKind = reportKind;
						}
					}
				}
				toolCalls.push(entry);
			}
		}
	}

	return {
		...(stopReason ? { stopReason } : {}),
		textChars,
		thinkingChars,
		toolCalls,
	};
}

/** Task dispatch body prefix: compatible with both the old Chinese and the new English side. */
const TASK_ASSIGN_PREFIXES = ["新增任务 ", "继续原任务 ", "New task ", "Resume task "];

function startsWithTaskAssignPrefix(text: string): boolean {
	return TASK_ASSIGN_PREFIXES.some((prefix) => text.startsWith(prefix));
}

/** Runtime-generated system wake heads (`wait-barrier.ts`, `runtime.ts`, `settlement.ts`, `bg-tasks.ts`, `graph-engine.ts`, roster/task notices). */
const SYSTEM_WAKE_PREFIXES = [
	"[ordon ",
	"[ordon] ",
	"[BG TASK COMPLETE]",
	"[BG TASK FAILED]",
	"[BG TASK TIMED OUT]",
	"[INTERRUPTED]",
	"[temp released]",
	"[vacant-department handover reminder",
	"[cc · critical escalation from",
	"[WF DONE]",
	"[WF COMPLETED]",
	"[WF CANCELLED]",
	"[WF CANCEL INCOMPLETE]",
	"[WF BLOCKED]",
	"[STALLED]",
	"[ACCEPT]",
	"[ACCEPT BLOCKED]",
];

function classifyInboundText(text: string): TokenTraceTrigger {
	const trimmed = text.trimStart();
	if (!trimmed) return { kind: "unknown" };

	const talkMatch = /^\[talk from ([^\]\n]+)\]/.exec(trimmed);
	if (talkMatch?.[1]) {
		return { kind: "talk", from: talkMatch[1].trim() };
	}

	const reportMatch = /^\[(?:deliver(?:\s+v\d+)?|report\/done|progress|reply) from ([^\]\n]+)\]/.exec(trimmed);
	if (reportMatch?.[1]) {
		return { kind: "report", from: reportMatch[1].trim() };
	}

	// Explicit sender envelopes win over raw system-head heuristics, so a real user message (`[from user]`)
	// keeps its user source even when the body quotes a `[ordon …]` / `[WF …]` wake head.
	const fromMatch = /^\[from ([^\]\n]+)\]\s*\n?([\s\S]*)$/.exec(trimmed);
	if (fromMatch?.[1]) {
		const sender = fromMatch[1].trim();
		const body = (fromMatch[2] ?? "").trimStart();
		if (startsWithTaskAssignPrefix(body)) {
			return { kind: "task_assign", from: sender };
		}
		if (body.startsWith("[talk from ")) {
			const nested = /^\[talk from ([^\]\n]+)\]/.exec(body);
			return { kind: "talk", from: nested?.[1]?.trim() || sender };
		}
		if (/^\[(?:deliver(?:\s+v\d+)?|report\/done|progress|reply) from /.test(body)) {
			const nested = /^\[(?:deliver(?:\s+v\d+)?|report\/done|progress|reply) from ([^\]\n]+)\]/.exec(body);
			return { kind: "report", from: nested?.[1]?.trim() || sender };
		}
		if (sender === "ordon" || sender === "system") {
			return { kind: "receipt", from: sender };
		}
		return { kind: "user", from: sender };
	}

	if (
		trimmed.startsWith("[ordon 等待到期") ||
		trimmed.startsWith("[ordon] 等待到期") ||
		trimmed.startsWith("[ordon wait timeout") ||
		trimmed.startsWith("[ordon] Wait timeout")
	) {
		return { kind: "wait_timeout", from: "system" };
	}
	if (
		trimmed.startsWith("[Capacity]") ||
		trimmed.startsWith("[Tail-alert]") ||
		((trimmed.startsWith("[READY]") || trimmed.startsWith("[READY Δ]")) && trimmed.includes("\n[Tail-alert]"))
	) {
		return { kind: "receipt", from: "tail_alert" };
	}
	// Prefer the machine prefix `[ordon-handover <id>]`, then fall back to the legacy Chinese and English receipt heads.
	if (trimmed.startsWith("[ordon-handover ") || trimmed.startsWith("[补任交接") || trimmed.startsWith("[Handover")) {
		return { kind: "handover", from: "system" };
	}
	if (SYSTEM_WAKE_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) {
		return { kind: "receipt", from: "system" };
	}

	if (trimmed.startsWith("[TASK ") || startsWithTaskAssignPrefix(trimmed)) {
		return { kind: "task_assign" };
	}

	return { kind: "user", from: "user" };
}

const STATUS_BLOCK_HEADER_RE = /^\[(?:Capacity|READY(?:\s*Δ)?|WAITING DEPENDENCY|Hint|Org Hint|Tail-alert|NOW|ORDON ACTIVE)\b/;
const OTHER_BRACKET_HEADER_RE = /^\[[^\]]+\]/;

function fnv1aHex(text: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i += 1) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(16);
}

/** Record one normalized status block in the in-memory session hash set; returns true when it was already seen (M13-safe: never persisted). */
function seenStatusBlock(block: string, seenHashes?: Set<string>): boolean {
	if (!seenHashes) return false;
	const h = fnv1aHex(block);
	if (seenHashes.has(h)) return true;
	if (seenHashes.size >= 64) {
		const oldest = seenHashes.values().next();
		if (!oldest.done) seenHashes.delete(oldest.value);
	}
	seenHashes.add(h);
	return false;
}

/**
 * Measure character counts of dynamic Ordon status blocks in one text payload and detect repeats
 * against an in-memory session hash set (M13-safe: neither text nor hashes are ever persisted).
 */
function measureStatusBlocksInText(
	text: string,
	seenHashes?: Set<string>,
): { statusInjectChars: number; repeatedStatusChars: number } {
	if (!text) return { statusInjectChars: 0, repeatedStatusChars: 0 };
	const lines = text.split(/\r?\n/);
	let statusInjectChars = 0;
	let repeatedStatusChars = 0;
	let currentBlock: string[] | undefined;

	const flushBlock = (): void => {
		if (!currentBlock || currentBlock.length === 0) return;
		const joined = currentBlock.join("\n").trim();
		currentBlock = undefined;
		if (!joined) return;
		const len = joined.length;
		statusInjectChars += len;
		if (seenStatusBlock(joined, seenHashes)) repeatedStatusChars += len;
	};

	for (const line of lines) {
		const trimmed = line.trim();
		if (STATUS_BLOCK_HEADER_RE.test(trimmed)) {
			flushBlock();
			currentBlock = [line];
			continue;
		}
		if (currentBlock) {
			if (!trimmed) {
				flushBlock();
			} else if (OTHER_BRACKET_HEADER_RE.test(trimmed)) {
				flushBlock();
			} else {
				currentBlock.push(line);
			}
		}
	}
	flushBlock();
	return { statusInjectChars, repeatedStatusChars };
}

/**
 * Inspect the applied request messages: fresh inbound messages delivered since the previous assistant turn,
 * plus every live-injected `ordon-context` block (counted at its frozen anchor too, because the block is
 * still part of this request), and compute M13-safe numeric sizes for total inbound text, dynamic status
 * injections, and repeated status blocks.
 */
export function extractStatusInjectionStats(
	messages: readonly unknown[],
	_reanchored: boolean,
	seenHashes?: Set<string>,
): { inboundChars: number; statusInjectChars: number; repeatedStatusChars: number } {
	if (!Array.isArray(messages) || messages.length === 0) {
		return { inboundChars: 0, statusInjectChars: 0, repeatedStatusChars: 0 };
	}
	let start = messages.length;
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const rec = asRecord(messages[i]);
		if (!rec) continue;
		if (rec.role === "assistant") break;
		start = i;
	}
	let inboundChars = 0;
	let statusInjectChars = 0;
	let repeatedStatusChars = 0;
	for (let i = 0; i < messages.length; i += 1) {
		const rec = asRecord(messages[i]);
		if (!rec) continue;
		if (rec.customType === "ordon-context") {
			const trimmed = textStringOfContent(rec.content).trim();
			if (!trimmed) continue;
			statusInjectChars += trimmed.length;
			if (seenStatusBlock(trimmed, seenHashes)) repeatedStatusChars += trimmed.length;
			continue;
		}
		if (i < start) continue;
		if (rec.role === "system" || rec.role === "toolResult" || rec.role === "tool") continue;
		if (rec.role === "user" || rec.role === "custom" || typeof rec.customType === "string") {
			const text = textStringOfContent(rec.content);
			if (!text) continue;
			inboundChars += text.length;
			const measured = measureStatusBlocksInText(text, seenHashes);
			statusInjectChars += measured.statusInjectChars;
			repeatedStatusChars += measured.repeatedStatusChars;
		}
	}
	return { inboundChars, statusInjectChars, repeatedStatusChars };
}

/** Infer this turn's wake-up source and the previous turn's tool-return size from the tail of the messages sent to the model. */
export function classifyTriggerFromMessages(messages: readonly unknown[]): TokenTraceTrigger {
	if (!Array.isArray(messages) || messages.length === 0) return { kind: "unknown" };

	let index = messages.length - 1;
	while (index >= 0) {
		const rec = asRecord(messages[index]);
		if (!rec) {
			index -= 1;
			continue;
		}
		if (rec.customType === "ordon-context") {
			index -= 1;
			continue;
		}
		// Skip mid-conversation `role: "system"` delta patches (e.g. dynamic `toolsAdded`/`toolsRemoved` or section updates)
		// so they do not mask the real preceding `toolResult` or `user` trigger as `unknown`.
		if (rec.role === "system" && index > 0) {
			index -= 1;
			continue;
		}
		if (rec.role === "system" && index === 0) break;
		break;
	}
	if (index < 0) return { kind: "unknown" };

	const tail = asRecord(messages[index]);
	if (!tail) return { kind: "unknown" };

	if (tail.role === "toolResult" || tail.role === "tool") {
		let prevToolResultChars = 0;
		const errorTools: string[] = [];
		const results: TokenTraceToolResult[] = [];
		let lastToolName = "";
		for (let i = index; i >= 0; i -= 1) {
			const item = asRecord(messages[i]);
			if (!item) continue;
			if (item.customType === "ordon-context" || item.role === "system") continue;
			if (item.role !== "toolResult" && item.role !== "tool") break;
			const chars = textLengthOfContent(item.content);
			prevToolResultChars += chars;
			const name = (typeof item.toolName === "string" ? item.toolName : typeof item.name === "string" ? item.name : "").trim();
			if (!lastToolName && name) lastToolName = name;
			if (item.isError === true) {
				errorTools.push(name || "tool");
			}
			results.push({ name: name || "tool", chars });
		}
		const anyError = errorTools.length > 0;
		const failedFrom = anyError ? [...new Set(errorTools.reverse())].join(",") : "";
		return {
			kind: "tool_result",
			from: anyError ? failedFrom : (lastToolName || "tool"),
			...(results.length > 1 ? { prevToolResults: results.reverse() } : {}),
			...(anyError ? { isError: true } : {}),
			prevToolResultChars,
		};
	}

	if (tail.customType === "ordon-wait") {
		return { kind: "wait_timeout", from: "system" };
	}
	if (tail.customType === "ordon-handover") {
		return { kind: "handover", from: "system" };
	}
	if (tail.customType === "ordon-receipt") {
		const text = textStringOfContent(tail.content);
		const parsed = classifyInboundText(text);
		return parsed.kind === "talk" || parsed.kind === "report" || parsed.kind === "task_assign"
			? { kind: "receipt", ...(parsed.from ? { from: parsed.from } : {}) }
			: { kind: "receipt", from: parsed.from ?? "system" };
	}

	if (tail.role === "user" || tail.role === "custom") {
		return classifyInboundText(textStringOfContent(tail.content));
	}

	return { kind: "unknown" };
}

function assistantTextOf(message: unknown): string {
	const rec = asRecord(message);
	if (!rec) return "";
	return textStringOfContent(rec.content);
}

/** Recognize the Bili tool calls, ACP proxy markers and automatic transparent folding involved in this turn's response. */
export function classifyTurnCompression(input: {
	message: unknown;
	action: TokenTraceAction;
	promptTokens: number;
	prevPromptTokens?: number;
	postFoldTurn?: boolean;
	biliDetails?: { blocksCreated?: number; outcome?: string };
}): TokenTraceCompression {
	const biliTools = input.action.toolCalls
		.map((tc) => tc.name)
		.filter((name) => BILI_TOOL_NAMES.has(name.toLowerCase()));
	const postFlag = input.postFoldTurn ? { postFoldTurn: true } : {};
	const detailFields = {
		...(input.biliDetails?.blocksCreated !== undefined ? { blocksCreated: input.biliDetails.blocksCreated } : {}),
		...(input.biliDetails?.outcome ? { outcome: input.biliDetails.outcome } : {}),
	};

	if (biliTools.length > 0) {
		const allBili = biliTools.length === input.action.toolCalls.length;
		const kind: TokenTraceCompressionKind =
			allBili && input.action.textChars < 200 ? "bili_tool_only" : "bili_tool_mixed";
		return {
			kind,
			tools: [...new Set(biliTools)],
			...detailFields,
			...postFlag,
		};
	}

	const text = assistantTextOf(input.message);
	if (text && ACP_MARKER_RE.test(text)) {
		return {
			kind: "bili_acp_marker",
			...detailFields,
			postFoldTurn: true,
		};
	}

	if (
		input.prevPromptTokens !== undefined &&
		input.prevPromptTokens >= PROMPT_DROP_MIN_PEAK &&
		input.promptTokens > 0 &&
		input.promptTokens <= input.prevPromptTokens * PROMPT_DROP_RATIO &&
		input.prevPromptTokens - input.promptTokens >= PROMPT_DROP_MIN_DELTA
	) {
		return {
			kind: "bili_auto_fold",
			...detailFields,
			postFoldTurn: true,
		};
	}

	return {
		kind: "none",
		...(input.postFoldTurn ? detailFields : {}),
		...postFlag,
	};
}

/** Only an entry with summary text or a usage record counts as a real compaction; empty objects and truncated callbacks are dropped. */
function isCompactionPayload(rec: Record<string, unknown> | undefined): rec is Record<string, unknown> {
	if (!rec) return false;
	if (typeof rec.summary === "string" && rec.summary.length > 0) return true;
	const usage = asRecord(rec.usage);
	return usage !== undefined && Object.keys(usage).length > 0;
}

/**
 * Per-session turn-trace state machine (shared by the boss foreground session and rack member sessions).
 */
export class SessionTraceTracker {
	private turnIndex = 0;
	private turnStartAt: number | undefined;
	private firstDeltaAt: number | undefined;
	private isRetry = false;
	private lastTurnEndAt: number | undefined;
	private prevPromptTokens: number | undefined;
	private pendingPostFold = false;
	private lastReanchored = false;
	private lastTrigger: TokenTraceTrigger | undefined;
	private lastBiliOutcome: { blocksCreated?: number; outcome?: string } | undefined;
	private readonly seenEntryIds = new Set<string>();
	private readonly seenStatusBlockHashes = new Set<string>();

	reset(): void {
		this.turnIndex = 0;
		this.turnStartAt = undefined;
		this.firstDeltaAt = undefined;
		this.isRetry = false;
		this.lastTurnEndAt = undefined;
		this.prevPromptTokens = undefined;
		this.pendingPostFold = false;
		this.lastReanchored = false;
		this.lastTrigger = undefined;
		this.lastBiliOutcome = undefined;
		this.seenEntryIds.clear();
		this.seenStatusBlockHashes.clear();
	}

	onContext(messages: readonly unknown[], reanchored: boolean): void {
		this.lastReanchored = reanchored;
		const base = classifyTriggerFromMessages(messages);
		const stats = extractStatusInjectionStats(messages, reanchored, this.seenStatusBlockHashes);
		this.lastTrigger = {
			...base,
			...(stats.inboundChars > 0 ? { inboundChars: stats.inboundChars } : {}),
			...(stats.statusInjectChars > 0 ? { statusInjectChars: stats.statusInjectChars } : {}),
			...(stats.repeatedStatusChars > 0 ? { repeatedStatusChars: stats.repeatedStatusChars } : {}),
		};
	}

	onTurnStart(isRetry = false, now = Date.now()): void {
		this.turnStartAt = now;
		this.firstDeltaAt = undefined;
		this.isRetry = isRetry;
	}

	onDelta(now = Date.now()): void {
		if (this.turnStartAt !== undefined && this.firstDeltaAt === undefined) {
			this.firstDeltaAt = now;
		}
	}

	onToolResult(event: unknown, now = Date.now()): TurnTracePayload | undefined {
		const rec = asRecord(event);
		if (!rec) return undefined;
		const toolName = typeof rec.toolName === "string" ? rec.toolName.trim() : "";
		const isError = rec.isError === true;
		const details = asRecord(rec.details);
		const outcome = typeof details?.outcome === "string" ? details.outcome : undefined;
		const blocksCreated = optNonNeg(details?.blocksCreated);

		if (toolName && BILI_TOOL_NAMES.has(toolName.toLowerCase()) && !isError) {
			if (outcome !== "failure" && outcome !== "refused" && outcome !== "noop") {
				if (blocksCreated !== undefined || outcome !== undefined) {
					this.lastBiliOutcome = {
						...(blocksCreated !== undefined ? { blocksCreated } : {}),
						...(outcome ? { outcome } : {}),
					};
				}
				const noOpText = /(?:\[Compression no-op:|folded nothing)/i.test(textStringOfContent(rec.content));
				const didFold = blocksCreated !== undefined
					? blocksCreated > 0
					: (!noOpText && BILI_FOLD_TOOLS.has(toolName.toLowerCase()));
				if (didFold) {
					this.pendingPostFold = true;
				}
			}
		}

		if (rec.usage === undefined) return undefined;
		const usage = extractRawUsage(rec.usage);
		if (usage.total <= 0 && usage.cost <= 0) return undefined;

		return {
			kind: "tool_usage",
			ts: now,
			trigger: {
				kind: "tool_result",
				from: toolName || "tool",
				...(isError ? { isError: true } : {}),
			},
			action: {
				textChars: 0,
				thinkingChars: 0,
				toolCalls: toolName ? [{ name: toolName, argsChars: 0 }] : [],
			},
			usage,
			compression: { kind: "none" },
			durationMs: 0,
		};
	}

	onAssistantMessageEnd(
		message: unknown,
		opts: { sessionId?: string; thinkingLevel?: string; now?: number; modelRegistry?: ModelCostRegistry } = {},
	): TurnTracePayload | undefined {
		const rec = asRecord(message);
		if (!rec || rec.role !== "assistant") return undefined;
		const action = extractAssistantAction(rec);
		if (action.stopReason === "pending") return undefined;

		const now = opts.now ?? Date.now();
		const provider = typeof rec.provider === "string" && rec.provider ? rec.provider : undefined;
		const requestedModel = typeof rec.model === "string" && rec.model ? rec.model : undefined;
		const responseModel = typeof rec.responseModel === "string" && rec.responseModel ? rec.responseModel : undefined;
		const usage = extractRawUsage(rec.usage, {
			provider,
			requestedModel,
			responseModel,
			registry: opts.modelRegistry,
		});
		const durationMs = this.turnStartAt !== undefined ? Math.max(0, now - this.turnStartAt) : 0;
		const ttftMs =
			this.turnStartAt !== undefined && this.firstDeltaAt !== undefined
				? Math.max(0, this.firstDeltaAt - this.turnStartAt)
				: undefined;
		const idleMs =
			this.lastTurnEndAt !== undefined && this.turnStartAt !== undefined
				? Math.max(0, this.turnStartAt - this.lastTurnEndAt)
				: undefined;

		const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
		const prevPromptTokens = this.prevPromptTokens;
		const promptDelta =
			prevPromptTokens !== undefined && promptTokens > 0 ? promptTokens - prevPromptTokens : undefined;

		const compression = classifyTurnCompression({
			message: rec,
			action,
			promptTokens,
			prevPromptTokens,
			postFoldTurn: this.pendingPostFold,
			biliDetails: this.lastBiliOutcome,
		});
		this.pendingPostFold = false;
		this.lastBiliOutcome = undefined;

		const modelIdRaw = responseModel ?? requestedModel;
		const model =
			provider || modelIdRaw || opts.thinkingLevel
				? {
						...(provider ? { provider } : {}),
						...(modelIdRaw ? { id: modelIdRaw } : {}),
						...(requestedModel && responseModel && responseModel !== requestedModel ? { requestedId: requestedModel } : {}),
						...(opts.thinkingLevel ? { thinkingLevel: opts.thinkingLevel } : {}),
					}
				: undefined;

		const cache: TokenTraceCache | undefined =
			prevPromptTokens !== undefined || promptDelta !== undefined || idleMs !== undefined || this.lastReanchored
				? {
						...(prevPromptTokens !== undefined ? { prevPromptTokens } : {}),
						...(promptDelta !== undefined ? { promptDelta } : {}),
						...(idleMs !== undefined ? { idleMs } : {}),
						...(this.lastReanchored ? { ordonReanchored: true } : {}),
					}
				: undefined;

		const turnIndex = this.turnIndex;
		this.turnIndex += 1;
		if (promptTokens > 0 && action.stopReason !== "error" && action.stopReason !== "aborted") {
			this.prevPromptTokens = promptTokens;
		}
		this.lastTurnEndAt = now;

		const trigger = this.lastTrigger ?? { kind: "unknown" };
		const isRetry = this.isRetry;
		this.turnStartAt = undefined;
		this.firstDeltaAt = undefined;
		this.isRetry = false;
		this.lastReanchored = false;
		this.lastTrigger = undefined;

		return {
			kind: "turn",
			ts: now,
			...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
			turnIndex,
			...(model ? { model } : {}),
			trigger,
			action,
			usage,
			...(cache ? { cache } : {}),
			compression,
			durationMs,
			...(ttftMs !== undefined ? { ttftMs } : {}),
			...(isRetry ? { isRetry: true } : {}),
		};
	}

	onCompaction(entry: unknown, opts: { sessionId?: string; now?: number } = {}): TurnTracePayload | undefined {
		const rec = asRecord(entry);
		// An empty/partial entry (cancelled or errored callback) never means a real compaction happened, so it must never pollute a later normal turn's postFoldTurn.
		if (!isCompactionPayload(rec)) return undefined;
		// A legitimate compaction means history was rewritten: even if usage<=0 yields no trace, the next turn must still account via postFoldTurn.
		this.pendingPostFold = true;
		const usage = extractRawUsage(rec.usage);
		if (usage.total <= 0 && usage.cost <= 0) return undefined;
		const summaryText = typeof rec.summary === "string" ? rec.summary : "";
		return {
			kind: "compaction",
			ts: opts.now ?? Date.now(),
			...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
			trigger: { kind: "compaction", from: "pi" },
			action: { textChars: summaryText.length, thinkingChars: 0, toolCalls: [] },
			usage,
			compression: { kind: "pi_compact", postFoldTurn: true },
			durationMs: 0,
		};
	}

	onBranchSummary(entry: unknown, opts: { sessionId?: string; now?: number } = {}): TurnTracePayload | undefined {
		const rec = asRecord(entry);
		if (!isCompactionPayload(rec)) return undefined;
		this.pendingPostFold = true;
		const usage = extractRawUsage(rec.usage);
		if (usage.total <= 0 && usage.cost <= 0) return undefined;
		const summaryText = typeof rec.summary === "string" ? rec.summary : "";
		return {
			kind: "branch_summary",
			ts: opts.now ?? Date.now(),
			...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
			trigger: { kind: "compaction", from: "branch_summary" },
			action: { textChars: summaryText.length, thinkingChars: 0, toolCalls: [] },
			usage,
			compression: { kind: "pi_compact", postFoldTurn: true },
			durationMs: 0,
		};
	}

	/** Pre-mark side usage entries (`type: "usage"` and `toolResult` messages carrying `usage`) already persisted in history, so restoring/reloading an old session does not write historical records again as new consumption. */
	seedSeenUsageEntries(entries: readonly unknown[] | undefined): void {
		if (!Array.isArray(entries)) return;
		for (let i = 0; i < entries.length; i += 1) {
			const entry = asRecord(entries[i]);
			if (!entry) continue;
			const isUsageEntry = entry.type === "usage";
			const msg = entry.type === "message" ? asRecord(entry.message) : undefined;
			const isToolResultUsage = Boolean(msg && msg.role === "toolResult" && msg.usage);
			if (!isUsageEntry && !isToolResultUsage) continue;
			const key = typeof entry.id === "string" && entry.id ? entry.id : `idx:${i}:${String(entry.timestamp ?? "")}`;
			this.seenEntryIds.add(key);
		}
	}

	/** Drain unseen side usage entries (`type: "usage"` and `toolResult` messages carrying `usage`), mirroring `summarizeSessionUsage`. */
	drainNewUsageEntries(
		entries: readonly unknown[] | undefined,
		opts: { sessionId?: string; now?: number; modelRegistry?: ModelCostRegistry } = {},
	): TurnTracePayload[] {
		if (!Array.isArray(entries) || entries.length === 0) return [];
		const out: TurnTracePayload[] = [];
		for (let i = 0; i < entries.length; i += 1) {
			const entry = asRecord(entries[i]);
			if (!entry) continue;
			const isUsageEntry = entry.type === "usage";
			const msg = entry.type === "message" ? asRecord(entry.message) : undefined;
			const isToolResultUsage = Boolean(msg && msg.role === "toolResult" && msg.usage);
			if (!isUsageEntry && !isToolResultUsage) continue;
			const key = typeof entry.id === "string" && entry.id ? entry.id : `idx:${i}:${String(entry.timestamp ?? "")}`;
			if (this.seenEntryIds.has(key)) continue;
			this.seenEntryIds.add(key);
			const rawUsage = isUsageEntry ? entry.usage : msg!.usage;
			const provider = isUsageEntry && typeof entry.provider === "string" && entry.provider ? entry.provider : undefined;
			const modelId = isUsageEntry && typeof entry.model === "string" && entry.model ? entry.model : undefined;
			const usage = extractRawUsage(rawUsage, {
				provider,
				requestedModel: modelId,
				registry: opts.modelRegistry,
			});
			if (usage.total <= 0 && usage.cost <= 0) continue;
			const kindName = isUsageEntry
				? (typeof entry.kind === "string" && entry.kind ? entry.kind : "side")
				: (typeof msg!.toolName === "string" && msg!.toolName ? `tool:${msg!.toolName}` : "toolResult");
			out.push({
				kind: "side_usage",
				ts: opts.now ?? Date.now(),
				...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
				...(provider || modelId
					? { model: { ...(provider ? { provider } : {}), ...(modelId ? { id: modelId } : {}) } }
					: {}),
				trigger: { kind: "side", from: kindName },
				action: { textChars: 0, thinkingChars: 0, toolCalls: [] },
				usage,
				compression: { kind: "none" },
				durationMs: 0,
			});
		}
		return out;
	}
}
