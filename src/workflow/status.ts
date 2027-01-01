import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { replaceControlCharacters, sliceByColumn, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { getStatus, setStatus, loadTeam } from "../team/team.js";
import type { RackEvent } from "../rack/rack-protocol.js";
import { assertSafeName, memberSessionFile, MemberPathEscapeError, statusFile, type OrdonPaths } from "../project/paths.js";
import { appendCrashLog } from "../project/crash-log.js";
import { clipText, redactCommandSecrets } from "./report.js";
import type { OrdonLanguage } from "../i18n/index.js";
import type { MemberState, MemberStatus, OrdonConfig, Team } from "../team/types.js";

/**
 * Dual-clock status tracking.
 *
 * Two independent clocks, both required:
 * - **token clock**: how long since any token / event was seen;
 * - **tool clock**: how many tools are currently executing.
 *
 * A member counts as stuck only when "the tool clock is 0" and "the token clock has timed out". A running tool never counts, no matter how long -
 * it may just be a slow `pnpm test`. This rule is the heart of the whole judgement; never merge the two clocks.
 */
/* Maximum UTF-16 units kept for the streaming preview. */
export const GHOST_TEXT_MAX = 200;
const previewGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/* Focus logs keep raw lines, but even very long lines have a memory ceiling. */
const FOCUS_LOG_MAX = 400;
const FOCUS_LINE_MAX = 2_000;

/**
 * Compresses a tool call into one human-readable line: `edit README.md` / `bash git status --short`.
 *
 * If the panel showed only the tool name, a user switching over would see `running · bash` and learn nothing -
 * what they really want to know is what it is actually running.
 */
export function describeTool(tool: string, args: unknown, lang: OrdonLanguage = "zh"): string {
	const listSep = lang === "zh" ? "、" : ", ";
	const a = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
	const pick = (...keys: string[]): string | undefined => {
		for (const key of keys) {
			const value = a[key];
			if (typeof value === "string" && value.trim()) return value.trim();
		}
		return undefined;
	};
	const pickArray = (...keys: string[]): unknown[] => {
		for (const key of keys) {
			if (Array.isArray(a[key])) return a[key] as unknown[];
		}
		return [];
	};
	const pickNum = (key: string): number | undefined =>
		typeof a[key] === "number" && Number.isFinite(a[key]) ? a[key] : undefined;

	let detail: string | undefined;
	switch (tool) {
		case "bash":
			detail = pick("command", "cmd");
			break;
		case "read":
		case "write":
		case "edit":
			detail = pick("path", "file_path", "filePath");
			break;
		case "grep":
			detail = pick("pattern", "query");
			break;
		case "find":
			detail = pick("pattern", "glob", "path");
			break;
		case "ls":
			detail = pick("path");
			break;
		case "codemode": {
			const code = pick("code");
			if (code) {
				const firstLine = code
					.split(/\r?\n/)
					.map((line) => line.trim())
					.find((line) => line && !line.startsWith("// @options:"));
				detail = firstLine ?? code;
			}
			break;
		}
		case "create_wf": {
			const wfId = pick("wfId");
			const target = pick("target");
			const name = pick("name");
			const body = pick("goal");
			const nodes = a.nodes && typeof a.nodes === "object" ? Object.keys(a.nodes as Record<string, unknown>).length : 0;
			detail = [
				wfId ? `rework ${wfId}` : undefined,
				target ? `→ ${target}` : undefined,
				name,
				nodes > 0 ? `${nodes} nodes` : undefined,
				body,
			]
				.filter(Boolean)
				.join(": ")
				.trim() || undefined;
			break;
		}
		case "update_wf": {
			const wfId = pick("wfId");
			const nodeId = pick("nodeId");
			const body = pick("goal", "context");
			detail = [nodeId ? `${wfId}/${nodeId}` : wfId, body].filter(Boolean).join(": ") || undefined;
			break;
		}
		case "finish_wf": {
			const wfId = pick("wfId");
			const outcome = pick("outcome") ?? "done";
			const merge = a.merge === true ? " [merge]" : "";
			detail = `${wfId ?? "batch"} (${outcome})${merge}`.trim();
			break;
		}
		case "get_wf": {
			const wfId = pick("wfId");
			const section = pick("section");
			detail = wfId ?? section ?? undefined;
			break;
		}
		case "create_task": {
			const target = pick("target");
			const body = pick("goal", "task", "text");
			const isolate = a.isolate === true ? " [isolated]" : "";
			detail = [target ? `→ ${target}` : undefined, body].filter(Boolean).join(": ") + isolate;
			detail = detail.trim() || undefined;
			break;
		}
		case "update_task": {
			const taskId = pick("taskId");
			const body = pick("goal", "context", "verify");
			detail = [taskId, body].filter(Boolean).join(": ") || undefined;
			break;
		}
		case "rework_task": {
			const taskId = pick("taskId");
			const body = pick("text");
			detail = [taskId, body].filter(Boolean).join(": ") || undefined;
			break;
		}
		case "plan": {
			const steps = pickArray("steps", "plan");
			const note = pick("note", "explanation");
			const advance = a.advance;
			const advanceCount =
				advance === true
					? 1
					: typeof advance === "number" && Number.isInteger(advance) && advance >= 1 && advance <= 8
						? advance
						: undefined;
			if (steps.length === 0 && advanceCount !== undefined) {
				detail = [advance === true ? "advance" : `advance ${advanceCount}`, note].filter(Boolean).join(" · ");
			} else if (steps.length === 0) {
				detail = "cleared";
			} else {
				let done = 0;
				let current: string | undefined;
				const stepTitle = (s: Record<string, unknown>): string | undefined =>
					typeof s.title === "string" ? s.title.trim() : typeof s.step === "string" ? s.step.trim() : undefined;
				for (const raw of steps) {
					if (!raw || typeof raw !== "object") continue;
					const s = raw as Record<string, unknown>;
					if (s.status === "done" || s.status === "completed") done += 1;
					else if (s.status === "in_progress" && !current) current = stepTitle(s);
				}
				if (!current) {
					const firstPending = steps.find(
						(raw) => raw && typeof raw === "object" && (raw as Record<string, unknown>).status === "pending",
					) as Record<string, unknown> | undefined;
					if (firstPending) current = stepTitle(firstPending);
				}
				detail = [`${done}/${steps.length}`, current ?? note].filter(Boolean).join(" · ") || undefined;
			}
			break;
		}
		case "talk": {
			const target = pick("target");
			const refId = pick("wfId", "taskId");
			const body = pick("text", "task");
			const head = [target ? `→ ${target}` : undefined, refId ? `(${refId})` : undefined].filter(Boolean).join(" ");
			detail = [head || undefined, body].filter(Boolean).join(": ") || undefined;
			break;
		}
		case "finish_task": {
			const single = pick("taskId");
			const batch = pickArray("taskIds").filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim());
			const ids = [...new Set([...(single ? [single] : []), ...batch])];
			const taskLabel = ids.length > 0 ? ids.join(listSep) : undefined;
			const outcome = a.outcome === "cancelled" ? "cancelled" : a.outcome === "done" ? "done" : undefined;
			const summary = pick("summary");
			detail = [taskLabel, outcome, summary].filter(Boolean).join(" ") || undefined;
			break;
		}
		case "hire": {
			const members = pickArray("members")
				.map((item) => {
					if (!item || typeof item !== "object") return undefined;
					const m = item as Record<string, unknown>;
					const name = typeof m.name === "string" ? m.name.trim() : "";
					const codename = typeof m.codename === "string" ? m.codename.trim() : "";
					if (codename && name && codename !== name) return `${codename}(${name})`;
					return codename || name || undefined;
				})
				.filter((v): v is string => Boolean(v));
			if (members.length > 0) detail = members.join(listSep);
			break;
		}
		case "fire": {
			const names = pickArray("names")
				.filter((v): v is string => typeof v === "string" && Boolean(v.trim()))
				.map((v) => v.trim());
			if (names.length > 0) detail = names.join(listSep);
			break;
		}
		case "wait": {
			const mode = pick("mode");
			const targets = [
				...new Set([
					...pickArray("targets"),
					...pickArray("tasks"),
					...pickArray("bgTasks"),
				]
					.filter((v): v is string => typeof v === "string" && Boolean(v.trim()))
					.map((v) => v.trim())),
			];
			const seconds = pickNum("seconds");
			const parts = [
				mode,
				targets.length > 0 ? `[${targets.join(",")}]` : undefined,
				seconds !== undefined ? `${seconds}s` : undefined,
			].filter(Boolean);
			if (parts.length > 0) detail = parts.join(" ");
			break;
		}
		case "worktree": {
			const action = pick("action");
			const targetId = pick("id", "taskId");
			const tag = pick("tag");
			detail = [action, targetId, tag ? `#${tag}` : undefined].filter(Boolean).join(" ") || undefined;
			break;
		}
		case "board": {
			const action = pick("action");
			const content = pick("content", "text");
			detail = [action, content].filter(Boolean).join(" ") || undefined;
			break;
		}
		case "note":
		case "notes": {
			const target = pick("target", "name");
			const taskId = pick("taskId");
			const content = pick("content", "text");
			const head = [target ? `→ ${target}` : undefined, taskId ? `(${taskId})` : undefined].filter(Boolean).join(" ");
			detail = [head || undefined, content].filter(Boolean).join(": ") || undefined;
			break;
		}
		case "get_task": {
			detail = pick("taskId", "section");
			break;
		}
		case "dept":
		case "department": {
			const action = pick("action");
			const name = pick("name", "department");
			const manager = pick("manager");
			detail = [action, name, manager ? `(${manager})` : undefined].filter(Boolean).join(" ") || undefined;
			break;
		}
		case "pool": {
			const action = pick("action");
			const name = pick("name");
			const role = pick("role");
			detail = [action, name, role ? `(${role})` : undefined].filter(Boolean).join(" ") || undefined;
			break;
		}
		case "workflow": {
			const action = pick("action");
			const wfId = pick("workflowId", "name");
			const rawNodes = a.nodes;
			const nodeCount = Array.isArray(rawNodes)
				? rawNodes.length
				: rawNodes && typeof rawNodes === "object"
					? Object.keys(rawNodes).length
					: 0;
			const checkpoint = action === "resume" ? pick("nodeId") : undefined;
			const branch = action === "resume" ? pick("branch") : undefined;
			detail =
				[
					action,
					wfId,
					checkpoint,
					branch ? `(${branch})` : undefined,
					nodeCount > 0 ? `${nodeCount} nodes` : undefined,
				]
					.filter(Boolean)
					.join(" ") || undefined;
			break;
		}
		case "deliver": {
			const taskId = pick("taskId");
			const summary = pick("summary");
			detail = [taskId, summary].filter(Boolean).join(": ") || undefined;
			break;
		}
		case "report": {
			const kind = pick("kind");
			const taskId = pick("taskId");
			const body = pick("text", "summary");
			detail = [kind, taskId, body].filter(Boolean).join(" ") || undefined;
			break;
		}
		case "pause":
			detail = pick("reason");
			break;
		default: {
			detail = pick("target", "taskId", "action", "task", "text", "name", "prompt", "query", "url", "path");
			if (!detail) {
				const pairs: string[] = [];
				for (const [k, v] of Object.entries(a)) {
					if (pairs.length >= 2) break;
					if (typeof v === "string" && v.trim()) {
						pairs.push(`${k}=${v.trim()}`);
					} else if (typeof v === "number" || typeof v === "boolean") {
						pairs.push(`${k}=${v}`);
					} else if (Array.isArray(v) && v.length > 0) {
						const scalars = v.filter((item) => typeof item === "string" || typeof item === "number");
						if (scalars.length > 0) pairs.push(`${k}=[${scalars.slice(0, 3).join(",")}]`);
					}
				}
				if (pairs.length > 0) detail = pairs.join(" ");
			}
		}
	}
	if (!detail) return tool;
 // A panel line cannot hold much: clipText is used so surrogate pairs are not cut (a bare slice leaves half an emoji).
	return `${tool} ${clipText(collapseWhitespace(detail), TOOL_DETAIL_MAX, "")}`;
}

/* Maximum characters of tool detail (a panel line cannot hold much). */
export const TOOL_DETAIL_MAX = 60;

/**
 * Tool name used for persisting/injection (report M13).
 *
 * Why the "human-readable display" and the "persisted field" are separated:
 * arguments pointed out in a report would be written verbatim into `.pi/ordon/status/*.json`,
 * and also carried to the model by the injected block - a single `bash: export TOKEN=...` would quietly put the secret
 * into a plaintext file and take one more trip through the model context. Therefore:
 * - persist/inject: keep only the tool name (`bash`, `edit` ...);
 * - in-memory display: the short string compressed by `describeTool()` (<= TOOL_DETAIL_MAX), gone when the process exits.
 */
export function toolNameOnly(tool: string | undefined): string | undefined {
	return tool ? tool.replace(/[^A-Za-z0-9_.-].*$/s, "").slice(0, 32) || undefined : undefined;
}

function collapseWhitespace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/**
 * Truncates to the visible width when rendering (M9 shares this rule: panel and editor hint lines both use it).
 *
 * Width comes from pi-tui's character width table (emoji, combining marks and East Asian wide characters match the terminal),
 * so no hand-made guessed table is maintained - a wrong guess makes a Chinese line take two extra columns and
 * push the right-hand preview off screen.
 */
export function clipDisplay(text: string, width: number): string {
	const limit = Math.floor(width);
	// A zero/negative column budget cannot hold a single column, not even the ellipsis: return "" so the
	// `visibleWidth(clipDisplay(text, n)) <= Math.max(0, n)` invariant also holds at the extreme edge.
	if (!(limit >= 1)) return "";
	if (displayWidth(text) <= limit) return text;
	// One column has no room for "content + …" (the ellipsis alone takes the whole budget): clip to that single
	// column and drop the ellipsis, and a wide character that needs two columns therefore yields "" rather than
	// a 2-column overflow like the old `p…`.
	if (limit === 1) return sliceByColumn(text, 0, 1, true);
	return `${sliceByColumn(text, 0, limit - 1, true)}…`;
}

/* Display width of a piece of text (newlines excluded). */
export function displayWidth(text: string): number {
	return visibleWidth(text);
}

/**
 * Status note allowlist constants (English, model side).
 *
 * Red line: the allowlist **only grows, never shrinks**. The four `LEGACY_NOTE_*` below are old Chinese notes persisted before Phase5
 * and still show up in old status.json files; removing them would make `redactStatus` silently drop the note.
 */
export const NOTE_STOPPED = "stopped";
export const NOTE_PAUSED = "paused（waiting for resume）";
export const NOTE_INTERRUPTED = "interrupted（process restarted, unreconciled）";
export const NOTE_DEAD = "member process interrupted";
/* Final-state note that `runtime-tasks.ts:2149/:4776` writes when settling a cancelled task. */
export const NOTE_CANCELLED = "cancelled";
export const LEGACY_NOTE_STOPPED = "已停止";
export const LEGACY_NOTE_PAUSED = "已暂停（等待 resume 恢复）";
export const LEGACY_NOTE_INTERRUPTED = "上一轮中断（进程重启，无法对账）";
export const LEGACY_NOTE_DEAD = "成员进程已中断";

/**
 * Equivalent English spellings other batches may write (ASCII brackets and the like). They are allowed only so notes are never silently dropped; this file emits none of them.
 */
export const NOTE_EN_ALIASES = [
	"paused (waiting for resume)",
	"interrupted (process restarted, unreconciled)",
	"previous run interrupted (process restart, cannot reconcile)",
	"member process lost",
];

/* "interrupted left-over" style notes (the finish path clears them on sight, regardless of language or age). */
const INTERRUPTED_RESIDUE_NOTES = new Set<string>([
	NOTE_PAUSED,
	NOTE_INTERRUPTED,
	NOTE_DEAD,
	NOTE_CANCELLED,
	LEGACY_NOTE_PAUSED,
	LEGACY_NOTE_INTERRUPTED,
	LEGACY_NOTE_DEAD,
	...NOTE_EN_ALIASES,
]);

/* A stall note describes the silence of the round that just ended: it is transient by nature and must not outlive the run. */
const STALL_NOTE_RE = /^no tokens or tools for [0-9]+s$/;
/* A settle failure names the timeout that was hit (turn/lift bound in either unit); same shape as a stall note, different source. */
const SETTLE_FAILED_NOTE_RE = /^last task failed: no settle (?:within [0-9]+s|\((?:idle|max duration) [0-9]+s\))$/;

/* Full allowlist: new English constants + equivalent English aliases + pre-Phase5 Chinese entries (only grows, never shrinks). */
const SAFE_STATUS_NOTES: readonly string[] = [NOTE_STOPPED, ...INTERRUPTED_RESIDUE_NOTES, LEGACY_NOTE_STOPPED, "last task failed"];

/* A status summary only accepts locally generated short messages (new English constants + pre-Phase5 Chinese entries, the latter for compatible reads only). */
export function safeStatusNote(note?: string): string | undefined {
	if (typeof note !== "string") return undefined;
	if (SAFE_STATUS_NOTES.includes(note)) return note;
	// One source per note family: the stall pattern above is reused by the finish path, never re-spelled here.
	if (STALL_NOTE_RE.test(note)) return note;
	if (SETTLE_FAILED_NOTE_RE.test(note)) return note;
	return undefined;
}

/**
 * Redaction before persisting (report M13).
 *
 * Only "who, what state, which tool, taskId, time" stays on disk:
 * - `currentTool` (full command including arguments) -> keep only `currentToolName`;
 * - `lastText` / `recent` / `preview` (raw model text) -> all dropped.
 *
 * Why this is mandatory rather than "storing a bit less": status json is plaintext, so `bash: export TOKEN=...`
 * would put the secret into the file, and raw model text may contain user content. The in-memory copy is untouched, so the panel still shows it.
 */
export function redactStatus(status: MemberStatus): MemberStatus {
	const {
		currentTool: _tool,
		lastText: _text,
		liveThinking: _liveThinking,
		liveReply: _liveReply,
		recent: _recent,
		preview: _preview,
		planCurrent: _planCurrent,
		lastOperation: _lastOp,
		retry: _retry,
		compactingSince: _compactingSince,
		note,
		...rest
	} = status;
	const safe = safeStatusNote(note);
	return { ...rest, ...(safe ? { note: safe } : {}) };
}

const MARKDOWN_CODE_FENCE_LINE_RE = /^[ \t]*```[^\n]*$/gm;
const MARKDOWN_INLINE_CODE_RE = /`([^`\n]+)`/g;
const MARKDOWN_TABLE_DIVIDER_RE = /^[ \t]*\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*:?-{3,}:?[ \t]*\|?[ \t]*$/gm;
const MARKDOWN_TABLE_OUTER_PIPES_RE = /^[ \t]*\|(.*)\|[ \t]*$/gm;
const MARKDOWN_HEADING_RE = /^[ \t]*#{1,6}[ \t]+/gm;
const MARKDOWN_BLOCKQUOTE_RE = /^[ \t]*(?:>[ \t]+)+/gm;
const MARKDOWN_EMPTY_BLOCKQUOTE_RE = /^[ \t]*>+$/gm;
const MARKDOWN_STAR_BULLET_RE = /^[ \t]*\*[ \t]+/gm;
const MARKDOWN_BOLD_STAR_RE = /(?<![/\\])\*\*([^\s*/](?:[^*\n]*?[^\s*/])?)\*\*(?![/\\])/g;
const MARKDOWN_BOLD_UNDER_RE =
	/(?<![A-Za-z0-9_])__(?![A-Za-z0-9_]+__(?![A-Za-z0-9_]))([^\s_](?:[^_\n]*?[^\s_])?)__(?![A-Za-z0-9_])/g;
const MARKDOWN_ITALIC_STAR_RE = /(?<![A-Za-z0-9_./\\-])\*([^\s*/](?:[^*\n]*?[^\s*/])?)\*(?![A-Za-z0-9_./\\-])/g;
const MARKDOWN_ITALIC_UNDER_RE = /(?<![A-Za-z0-9_])_([^\s_](?:[^_\n]*?[^\s_])?)_(?![A-Za-z0-9_])/g;
const CODE_SPAN_PLACEHOLDER_RE = /\u0000(\d+)\u0000/g;

/* Keeps only single-line text for the preview: strips decoration at Markdown syntax boundaries so `_`, `*`, `>`, `|`, `#` inside technical identifiers are not damaged. */
export function flattenPreview(text: string): string {
 // Keep newlines first so line-start Markdown syntax (headings, quotes, fences, tables) is recognized, and clear NUL so it does not clash with placeholders.
	const normalized = stripTerminalSequences(text).replace(/\r\n?/g, "\n").replace(/\u0000/g, " ");
	const codeSpans: string[] = [];
	const withPlaceholders = normalized
		.replace(MARKDOWN_CODE_FENCE_LINE_RE, "")
		.replace(MARKDOWN_INLINE_CODE_RE, (_match, inner: string) => {
			const idx = codeSpans.push(inner) - 1;
			return `\u0000${idx}\u0000`;
		});
	const stripped = withPlaceholders
		.replace(MARKDOWN_TABLE_DIVIDER_RE, "")
		.replace(MARKDOWN_TABLE_OUTER_PIPES_RE, "$1")
		.replace(MARKDOWN_HEADING_RE, "")
		.replace(MARKDOWN_BLOCKQUOTE_RE, "")
		.replace(MARKDOWN_EMPTY_BLOCKQUOTE_RE, "")
		.replace(MARKDOWN_STAR_BULLET_RE, "")
		.replace(MARKDOWN_BOLD_STAR_RE, "$1")
		.replace(MARKDOWN_BOLD_UNDER_RE, "$1")
		.replace(MARKDOWN_ITALIC_STAR_RE, "$1")
		.replace(MARKDOWN_ITALIC_UNDER_RE, "$1")
		.replace(/`/g, "")
		.replace(CODE_SPAN_PLACEHOLDER_RE, (_match, idx: string) => codeSpans[Number(idx)] ?? "");
	return replaceControlCharacters(stripped).replace(/\s+/g, " ");
}

function appendPreview(status: MemberStatus, delta: string): void {
	const previous = status.preview?.text ?? "";
	const part = flattenPreview(delta);
	const next = !previous || previous.endsWith(" ") ? part.trimStart() : part;
	if (!next) return;
	// M13: redact the assembled preview so a secret split across deltas is still masked.
	const combined = redactCommandSecrets(previous + next);
 // Trailing spaces are shown only once following text arrives and never claim buffer budget from existing content.
	const keep = GHOST_TEXT_MAX + (combined.endsWith(" ") ? 1 : 0);
	let first = Math.max(0, combined.length - keep);
	if (first > 0) {
		const segment = previewGraphemes.segment(combined).containing(first - 1);
		if (segment) first = segment.index + segment.segment.length;
	}
	status.preview = {
		text: combined.slice(first),
		start: (status.preview?.start ?? 0) + first,
		...(status.preview?.settledEnd !== undefined ? { settledEnd: status.preview.settledEnd } : {}),
	};
}

/** Character cap for in-memory multi-line streaming buffers (`liveThinking` / `liveReply`), trimmed cleanly on newline boundaries. */
const LIVE_STREAM_MAX_CHARS = 16_000;

function appendLiveStream(prev: string | undefined, delta: string): string {
	const prior = prev ?? "";
	const lastNl = prior.lastIndexOf("\n");
	// Completed lines before the last newline were already redacted on earlier deltas; re-redact the whole buffer only
	// when a multi-line PEM block could close across lines, otherwise redact only the active line + incoming delta.
	const needsFullRedact =
		lastNl >= 0 && prior.includes("-----BEGIN ") && delta.includes("PRIVATE KEY-----");
	const combined = needsFullRedact
		? redactCommandSecrets(prior + delta)
		: lastNl >= 0
			? prior.slice(0, lastNl + 1) + redactCommandSecrets(prior.slice(lastNl + 1) + delta)
			: redactCommandSecrets(prior + delta);
	if (combined.length <= LIVE_STREAM_MAX_CHARS) return combined;
	const cut = combined.length - LIVE_STREAM_MAX_CHARS;
	// Prefer trimming at a newline boundary so the top displayed line never slides horizontally mid-sentence.
	const nl = combined.indexOf("\n", cut);
	if (nl >= 0 && nl < combined.length - 1) return combined.slice(nl + 1);
	return combined.slice(cut).replace(/^[\uDC00-\uDFFF]/, "");
}

function clearLiveStream(status: MemberStatus): void {
	delete status.liveThinking;
	delete status.liveReply;
}

function appendFocusText(status: MemberStatus, delta: string): void {
	const lines = ((status.lastText ?? "") + delta).split(/\r?\n/);
	const tail = lines.pop();
	const boundLine = (line: string) => redactCommandSecrets(line).slice(-FOCUS_LINE_MAX).replace(/^[\uDC00-\uDFFF]/, "");
	if (tail) status.lastText = boundLine(tail);
	else delete status.lastText;
	if (lines.length) {
		const complete = lines.slice(-FOCUS_LOG_MAX).map(boundLine);
		status.recent = [...(status.recent ?? []), ...complete].slice(-FOCUS_LOG_MAX);
	}
}

/* Maximum bytes read from the tail of a member session JSONL on restart (keeps a huge history from slowing startup). */
const SESSION_HYDRATE_MAX_BYTES = 128 * 1024;

function readFileTailUtf8(path: string, maxBytes: number): string {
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

/**
 * Restores the most recent output lines and the single-line preview from the tail of the member's session file
 * (`.pi/ordon/sessions/<name>.jsonl`, or `sessions/<name>/<generation>.jsonl` when the name and generation share a shape) into memory for display only.
 *
 * Strictly follows M13: never modifies the on-disk `status/<name>.json`, and tool calls restore only the tool name (`▸ <tool>`), never historic arguments.
 */
export function hydrateMemberOutputFromSession(sessionPath: string): {
	recent?: string[];
	preview?: MemberStatus["preview"];
} {
	if (!sessionPath || !existsSync(sessionPath)) return {};
	let raw: string;
	try {
		raw = readFileTailUtf8(sessionPath, SESSION_HYDRATE_MAX_BYTES);
	} catch {
		return {};
	}
	if (!raw) return {};

	const recent: string[] = [];
	const boundLine = (line: string) => redactCommandSecrets(line).slice(-FOCUS_LINE_MAX).replace(/^[\uDC00-\uDFFF]/, "");
	let lastTextBlock = "";

	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let entry: Record<string, unknown>;
		try {
			entry = JSON.parse(trimmed) as Record<string, unknown>;
		} catch {
			continue;
		}
		if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") continue;
		const msg = entry.message as Record<string, unknown>;
		if (msg.role !== "assistant") continue;
		const content = msg.content;
		if (typeof content === "string") {
			if (content.trim()) {
				lastTextBlock = content;
				for (const textLine of content.split(/\r?\n/)) {
					if (textLine.trim()) recent.push(boundLine(textLine));
				}
			}
			continue;
		}
		if (!Array.isArray(content)) continue;
		for (const part of content) {
			if (!part || typeof part !== "object") continue;
			const block = part as Record<string, unknown>;
			if (block.type === "text" && typeof block.text === "string") {
				if (block.text.trim()) {
					lastTextBlock = block.text;
					for (const textLine of block.text.split(/\r?\n/)) {
						if (textLine.trim()) recent.push(boundLine(textLine));
					}
				}
			} else if (block.type === "toolCall" && typeof block.name === "string" && block.name.trim()) {
				recent.push(`▸ ${block.name.trim()}`);
			}
		}
	}

	const boundedRecent = recent.length > FOCUS_LOG_MAX ? recent.slice(-FOCUS_LOG_MAX) : recent;
	let preview: MemberStatus["preview"];
	if (lastTextBlock) {
		const scratch: MemberStatus = { name: "", state: "idle", lastEventAt: 0 };
		appendPreview(scratch, lastTextBlock);
		if (scratch.preview) {
			preview = {
				...scratch.preview,
				settledEnd: scratch.preview.start + scratch.preview.text.trimEnd().length,
			};
		}
	}
	return {
		...(boundedRecent.length > 0 ? { recent: boundedRecent } : {}),
		...(preview ? { preview } : {}),
	};
}

function finishFocusLine(status: MemberStatus): void {
	if (status.lastText) appendFocusText(status, "\n");
}

/**
 * Signature of a status file: `present` and `key` are compared together.
 *
 * `mode` must be part of it: `chmod` changes only permission bits, leaving inode/mtime/size untouched. A file temporarily made unreadable and then
 * restored would look "unchanged" by ino/mtime/size alone, so that failed read would be reused forever.
 *
 * Real ENOENT / ENOTDIR (`key === "missing"`) is the **only** signature eligible for negative caching; other stat errors
 * (EACCES, EMFILE, ...) carry their own codes, naturally match no stored signature, and therefore **take no part in cache decisions**,
 * so one transient stat failure cannot pin a member as "invisible" forever.
 */
type StatusFileSignature = { present: boolean; key: string };

/**
 * Tracker identities alive in this process. A status owner carrying one of these is still held by a running
 * `StatusTracker`; an id that disappeared (its runtime stopped) means the run is abandoned even though the
 * process pid is still alive.
 */
const liveStatusOwners = new Set<string>();

function procStartTicks(pid: number): number | null {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
		return Number.isFinite(ticks) ? ticks : null;
	} catch {
		return null;
	}
}

/** A Linux zombie (Z/X) has finished running although `kill(pid, 0)` still succeeds. */
function isLinuxZombie(pid: number): boolean {
	if (process.platform !== "linux") return false;
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
		return state === "Z" || state === "X";
	} catch {
		return false;
	}
}

/**
 * Whether the owner recorded with a run is still active.
 *
 * Same-process owners use the tracker identity (so a stopped same-process runtime is distinguishable from a live one).
 * Cross-process owners use pid liveness plus the `/proc` start-time fingerprint: an equal pid with different start
 * ticks is a reused pid, i.e. the original owner is gone. A readable status without any owner is a legacy run and is
 * treated as abandoned, preserving the pre-existing crash recovery.
 */
function ownerIsActive(owner: MemberStatus["runOwner"]): boolean {
	if (!owner || !Number.isInteger(owner.pid) || owner.pid <= 0) return false;
	if (owner.pid === process.pid) {
		return !owner.instanceId || liveStatusOwners.has(owner.instanceId);
	}
	try {
		process.kill(owner.pid, 0);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
	if (isLinuxZombie(owner.pid)) return false;
	if (owner.startTicks !== undefined) {
		const now = procStartTicks(owner.pid);
		if (now !== null && now !== owner.startTicks) return false;
	}
	return true;
}

const MAX_REMOTE_STATUS_CACHE = 128;
/** Bound on the "already warned" memory: roster notices are few, but a pathological root churns a message per member. */
const MAX_WARNED = 32;

/**
 * Minimum gap between two disk writes for one member's `tool_update` heartbeats.
 *
 * A long-running tool streams a heartbeat every 5 seconds (about 12 per member-minute). Each heartbeat refreshes the
 * in-memory liveness timestamp, but persisting it every time would mean 12 atomic `status/<name>.json` rewrites per
 * minute per member, every one of them carrying the same "running tool" state. The write is therefore throttled to at
 * most one per window: a remote foreground reading the file still sees a liveness timestamp at most this old, far
 * below the 120s stall threshold, while the write amplification drops ~12x.
 */
const TOOL_UPDATE_PERSIST_INTERVAL_MS = 30_000;

function statusSignature(path: string): StatusFileSignature {
	try {
		const stat = statSync(path);
		return { present: true, key: `present:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}:${stat.mode}` };
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		if (code === "ENOENT" || code === "ENOTDIR") return { present: false, key: "missing" };
		return { present: false, key: `error:${code ?? "unknown"}` };
	}
}

function sameSignature(a: StatusFileSignature, b: StatusFileSignature): boolean {
	return a.present === b.present && a.key === b.key;
}

export class StatusTracker {
	private states = new Map<string, MemberStatus>();
	/** Member generation and recorded sessionFile cache (populated on hydrate/hydrateMember, used to address `members/<dir>/status.json`). */
	private generations = new Map<string, number>();
	private sessionFiles = new Map<string, string>();
	/**
  * Remote display cache: a **read-only snapshot** obtained by reading `status/<name>.json` for a member another foreground is driving.
	 *
  * Strictly separate from `states`: a snapshot does not belong to this process's lifetime, and putting it into `states` would make `tick()`
  * judge the locally running member stuck and write `stuck` back to the shared status file (while the other foreground is actually continuing it).
  * So it serves only `get()`/panel display here, **takes no part in tick, writes nothing to disk and never touches revision**;
  * Invalidation happens when the status file itself changes (inode/mtime/size/mode signature).
	 *
  * Why the cache exists: `get()` used to `readFileSync` + `JSON.parse` on every missing entry, and a resident panel
  * called it once per member per frame, i.e. one disk read per frame (measured: 100 reads over 100 frames after hiring). It now stats first
  * (very cheap with the metadata cache) and re-reads only when the file really changed.
	 */
	private remote = new Map<string, { sig: StatusFileSignature; status: MemberStatus | undefined }>();
	/** Runs loaded from disk whose owner is still active in another tracker/process; display only, never ticked or overwritten. */
	private foreignRuns = new Set<string>();
	/** Last known external owner of a mirrored status, kept even while its file is idle so a later run in the same tracker is still followed. */
	private foreignOwners = new Map<string, NonNullable<MemberStatus["runOwner"]>>();
	private readonly ownerInstanceId = randomUUID();
	private activeTools = new Map<string, number>();
	private activeSessions = new Set<string>();
	private stuckWarned = new Set<string>();
 /* A member streaming over the network live: judged by the SDK stream lifecycle, not by silent seconds. */
	private streaming = new Set<string>();
	/** In-memory wall-clock wait deadline (ms) reported by the rack when a member enters `waiting`. */
	private waitDeadlines = new Map<string, number>();
	private timer: NodeJS.Timeout | undefined;
	/** Per-member timestamp of the last status write, used to throttle `tool_update` heartbeats (see TOOL_UPDATE_PERSIST_INTERVAL_MS). */
	private lastPersistAt = new Map<string, number>();
 /* Number of events since the injected block last consumed one (the injection layer uses it to decide whether to re-anchor). */
	private revision = 0;

	private readonly paths: OrdonPaths;
	private readonly config: OrdonConfig;
	private readonly onChange: () => void;
	private readonly onStuck: (status: MemberStatus) => void;
	private readonly onActiveMs?: (name: string, totalActiveMs: number) => void;
	/** Roster load-time notices (e.g. a member marked unavailable): forwarded to the host's notification channel instead of a console-only warning. */
	private readonly onWarning?: (message: string) => void;
	/** Lightweight streaming hook for `text_delta` / `tool_update` events that do not change member state. */
	private readonly onStreamChange?: (name: string) => void;
	/** Warnings already shown once; a failing sessions root is re-checked on every hydrate, and the user needs the notice once, not on every poll. */
	private readonly warned = new Set<string>();

	constructor(
		paths: OrdonPaths,
		config: OrdonConfig,
		onChange: () => void,
		onStuck: (status: MemberStatus) => void,
		onActiveMs?: (name: string, totalActiveMs: number) => void,
		onWarning?: (message: string) => void,
		onStreamChange?: (name: string) => void,
	) {
		this.paths = paths;
		this.config = config;
		this.onChange = onChange;
		this.onStuck = onStuck;
		this.onActiveMs = onActiveMs;
		this.onWarning = onWarning;
		this.onStreamChange = onStreamChange;
		liveStatusOwners.add(this.ownerInstanceId);
	}

	/** Forward one roster notice to the host channel, once per message (the poll re-checks the same broken root every round). */
	private warnOnce(message: string): void {
		if (this.warned.has(message)) return;
		if (this.warned.size >= MAX_WARNED) this.warned.delete(this.warned.values().next().value as string);
		this.warned.add(message);
		try {
			this.onWarning?.(message);
		} catch {
			// A broken warning callback must not break the status refresh.
		}
	}

	start(): void {
		if (this.timer) return;
		liveStatusOwners.add(this.ownerInstanceId);
		this.timer = setInterval(() => this.tick(), 5000);
		this.timer.unref?.();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		liveStatusOwners.delete(this.ownerInstanceId);
	}

 /* Status version: incremented on every event. */
	get revisionCount(): number {
		return this.revision;
	}

	get(name: string): MemberStatus | undefined {
		const current = this.states.get(name);
		if (current) return current;
		const remote = this.remoteStatus(name);
  // The display snapshot is a shared cache: callers get a copy, so they cannot accidentally mutate the cached one (and nothing they change would take effect anyway).
		return remote ? { ...remote } : undefined;
	}

	/**
	 * Read the persisted status for one member generation directly from disk, bypassing this process's cached local row.
	 *
	 * Another foreground may have written a run/pause status while this process's tracker still caches an older `idle` row;
	 * resume decisions must consult this persisted view before treating cached idle as proof the work ended.
	 */
	persistedStatus(name: string, generation?: number, recordedSessionFile?: string): MemberStatus | undefined {
		const safeName = assertSafeName(name, "member name");
		let gen = generation;
		let session = recordedSessionFile;
		if (gen === undefined || session === undefined) {
			let member: Team["members"][string] | undefined;
			try {
				if (existsSync(this.paths.team)) member = loadTeam(this.paths).members[safeName];
			} catch {
				// Transient roster read failure: fall back to the explicit generation/session arguments (or the caches below).
			}
			if (gen === undefined) gen = member?.generation ?? this.generations.get(safeName) ?? 1;
			if (session === undefined) session = member?.sessionFile ?? this.sessionFiles.get(safeName);
		}
		const saved = getStatus(this.paths, safeName, gen, session);
		return saved ? redactStatus(saved) : undefined;
	}

	/** Whether this row is a mirror of another live foreground's run (runtime pause must not treat it as local work). */
	isForeignRun(name: string): boolean {
		return this.foreignRuns.has(name);
	}

	/**
  * Reads another member's live status purely for display: invalidated by the status file signature, returning a **shared read-only object** (callers read only).
	 *
  * Its visible fields match the old "fall back to `getStatus()` when the entry is missing" behaviour (also through `redactStatus`), except it no longer re-reads every time.
	 *
  * The cache is written **only when the signatures before and after the read are identical and the signature explains the read result**:
  * - content read, identical signatures and the file exists -> stored against that signature;
  * - no content read, identical signatures and a real ENOENT -> a negative-cache hit (a newly hired member inside this session
  * has no status file yet);
  * - signatures differ (stat saw A, the read returned the old inode's content, and the post-stat already shows new inode B; or stat
  * saw ENOENT and another foreground published content right after) -> **never cached**, the read result is returned for this call only;
  * - signatures identical but inexplicable (the file exists but cannot be read, stat reports EACCES) -> also not cached, retried next frame.
	 *
  * Why even positive results need matching signatures: checking only `after.present` would record old inode A's content under new inode B's key,
  * and B would keep showing A's stale content until it changes again. Also, letting a successfully read `running` land under a `missing` key
  * would keep the signature at `missing` after the file is really deleted and the panel would show a nonexistent running forever.
	 */
	private rememberRemoteStatus(name: string, entry: { sig: StatusFileSignature; status: MemberStatus | undefined }): void {
		if (this.remote.has(name)) {
			this.remote.delete(name);
		} else if (this.remote.size >= MAX_REMOTE_STATUS_CACHE) {
			const oldest = this.remote.keys().next().value;
			if (oldest !== undefined) this.remote.delete(oldest);
		}
		this.remote.set(name, entry);
	}

	private generationOf(name: string): number {
		const cached = this.generations.get(name);
		if (cached !== undefined) return cached;
		if (existsSync(this.paths.team)) {
			try {
				const member = loadTeam(this.paths).members[name];
				if (member) {
					const gen = member.generation ?? 1;
					this.generations.set(name, gen);
					if (member.sessionFile) this.sessionFiles.set(name, member.sessionFile);
					return gen;
				}
			} catch {
				// Ignore transient roster read errors; fall back to generation 1.
			}
		}
		return 1;
	}

	/** Wall-clock deadline (ms) reported by the rack when this member entered `waiting`, if known. */
	waitDeadlineOf(name: string): number | undefined {
		return this.waitDeadlines.get(name);
	}

	private remoteStatus(name: string): MemberStatus | undefined {
		const safeName = assertSafeName(name, "member name");
		let generation = this.generations.get(safeName);
		let recordedSession = this.sessionFiles.get(safeName);
		if (generation === undefined) {
			if (existsSync(this.paths.team)) {
				try {
					const member = loadTeam(this.paths).members[safeName];
					if (!member) return undefined;
					generation = member.generation ?? 1;
					this.generations.set(safeName, generation);
					if (member.sessionFile) {
						recordedSession = member.sessionFile;
						this.sessionFiles.set(safeName, recordedSession);
					}
				} catch {
					generation = 1;
				}
			} else {
				generation = 1;
			}
		}
		let file: string;
		try {
			file = statusFile(this.paths, safeName, generation, recordedSession);
		} catch (error) {
			// An escaped member directory is refused at the path layer; this member's remote status degrades to "unavailable"
			// instead of aborting the caller.
			if (error instanceof MemberPathEscapeError) return undefined;
			throw error;
		}
		const before = statusSignature(file);
		const cached = this.remote.get(safeName);
		if (cached && sameSignature(cached.sig, before)) return cached.status;
		const saved = getStatus(this.paths, safeName, generation, recordedSession);
		const status = saved ? redactStatus(saved) : undefined;
  // Take the signature again after the read: the file may be atomically replaced or deleted by another foreground between stat and read.
		const after = statusSignature(file);
  // Cache only when "signatures before and after the read match" and "the signature explains the read result":
  // - content read = the file must exist (present);
  // - no content read = the file must really be absent (a real ENOENT `missing`).
  // The file exists but cannot be read (permissions, half-written) or stat reported something other than ENOENT -> do not cache, otherwise one transient failure
  // would pin this member as "invisible" forever.
		if (sameSignature(before, after)) {
			if (saved && after.present) {
				this.rememberRemoteStatus(safeName, { sig: after, status });
				return status;
			}
			if (!saved && !after.present && after.key === "missing") {
				this.rememberRemoteStatus(safeName, { sig: after, status: undefined });
				return undefined;
			}
		}
  // The file was swapped or unreadable during the read: return only this read's result and leave the cache untouched.
		this.remote.delete(safeName);
		return status;
	}

	all(): MemberStatus[] {
		return [...this.states.values()];
	}

 /* Fills in members that have no in-memory state yet from the roster (used right after process start). */
	/**
  * Continues from the on-disk status at startup.
	 *
  * Report M3: when the previous process was killed, `status/<name>.json` may still say `running`,
  * while this round has no work to reconcile at all, so the dual clock would mark it `stuck` and raise a warning on the boss side -
  * a long-gone member reported as "stuck".
	 *
  * Any `running` / `stuck` / `waiting` that "cannot be reconciled after a restart" is now marked
  * `interrupted` with a clear reason: it is not running, not stuck, it was simply interrupted last round.
	 */
	hydrate(): void {
  // Process restart: all remote snapshots from the previous round are void and everything is re-read from what is on disk now.
		this.remote.clear();
		const warnings: string[] = [];
		const team = loadTeam(this.paths, warnings);
		for (const warning of warnings) this.warnOnce(warning);
		const now = Date.now();
		for (const [name, member] of Object.entries(team.members)) {
			const gen = member.generation ?? 1;
			this.generations.set(name, gen);
			if (member.sessionFile) this.sessionFiles.set(name, member.sessionFile);
			else this.sessionFiles.delete(name);
			if (this.states.has(name)) {
				if (this.foreignRuns.has(name)) this.refreshForeignRun(name, now);
				else this.adoptForeignRun(name);
				continue;
			}
			const existing = getStatus(this.paths, name, gen, member.sessionFile);
			const teamActiveMs = member.totalActiveMs ?? 0;
			let status: MemberStatus;
			if (!existing) {
				status = {
					name,
					state: "idle",
					lastEventAt: now,
					...(teamActiveMs > 0 ? { totalActiveMs: teamActiveMs } : {}),
				};
			} else {
				let dirty = false;
    // No work to reconcile after a restart: none of these states is "happening right now".
    // dead counts too: the × left by the previous process generation has nothing to reconnect to, so it must not linger after the restart
    // (otherwise canTakeUserInput would keep refusing assignments and the panel would stay red).
				if (existing.state === "running" || existing.state === "stuck" || existing.state === "waiting" || existing.state === "dead") {
					const foreignLive =
						existing.state !== "dead" &&
						this.openSegmentStart(existing) !== undefined &&
						ownerIsActive(existing.runOwner);
					if (foreignLive) {
						// Another tracker/process still owns this run: mirror it for display and never rewrite its file.
						this.foreignRuns.add(name);
						if (existing.runOwner) this.foreignOwners.set(name, existing.runOwner);
					} else {
						this.recoverAbandonedRun(existing, now);
						dirty = true;
					}
				}
				if (teamActiveMs > (existing.totalActiveMs ?? 0)) {
					existing.totalActiveMs = teamActiveMs;
					dirty = true;
				}
				const safe = redactStatus(existing);
				if (dirty || safe.note !== existing.note) {
					this.persist(safe);
					if (safe.totalActiveMs && safe.totalActiveMs > teamActiveMs) {
						this.onActiveMs?.(name, safe.totalActiveMs);
					}
				}
				status = safe;
			}
   // Restores only the member's previous output and single-line preview into memory (writes nothing back to status/<name>.json, honouring M13).
   // The path a member recorded may have been yielded by the ownership decision (per-directory layout), so it is re-checked against the roster here.
   // One member's unusable path (an outside `sessions` symlink, a broken root) degrades to "this member's output was not replayed": it must never
   // abort the whole refresh and leave every other member's state unreconciled.
			try {
				const recovered = hydrateMemberOutputFromSession(
					memberSessionFile(this.paths, team, member.name, member.generation, member.sessionFile || undefined),
				);
				if (recovered.recent) status.recent = recovered.recent;
				if (recovered.preview) status.preview = recovered.preview;
			} catch {
				// Keep the status as persisted; the roster already reports the unusable path on load.
			}
			this.remote.delete(name);
			this.states.set(name, status);
		}
	}

	/** Start timestamp of the currently open active span (`running`/`stuck` or `waiting`), if any. */
	private openSegmentStart(status: MemberStatus): number | undefined {
		return status.runStartedAt ?? status.waitStartedAt;
	}

	/* Settles a still-active (running or waiting) segment into priorRunMs and totalActiveMs before a graceful exit / reload, so active totals survive restarts. */
	flushActiveDurations(now = Date.now()): void {
		for (const status of this.states.values()) {
			// A mirrored run belongs to another foreground: its segment must not enter this instance's active time or team.json.
			if (this.foreignRuns.has(status.name)) continue;
			const start = this.openSegmentStart(status);
			if (start === undefined) continue;
			const seg = Math.max(0, now - start);
			if (seg > 0) {
				status.priorRunMs = (status.priorRunMs ?? 0) + seg;
				status.totalActiveMs = (status.totalActiveMs ?? 0) + seg;
			}
			delete status.runStartedAt;
			delete status.waitStartedAt;
			delete status.runOwner;
			status.lastEventAt = now;
			this.persist(redactStatus(status));
			if (status.totalActiveMs && status.totalActiveMs > 0) {
				this.onActiveMs?.(status.name, status.totalActiveMs);
			}
		}
	}

	/** Settle the run segment of an abandoned status and mark it interrupted (crash/restart recovery). */
	private refreshForeignRun(name: string, now: number): void {
		const previous = this.states.get(name);
		// Re-read the owner's file every tick; the signature cache only skips unchanged files, never freezes a mirrored state.
		const saved = this.remoteStatus(name);
		if (!saved) {
			const mirrored = this.foreignRuns.has(name);
			this.releaseForeign(name);
			if (mirrored && !this.activeSessions.has(name)) {
				// The owner's file disappeared while it mirrored a live segment. That segment belongs to the vanished
				// owner, so drop it here: settling it would bill another foreground's time to this instance,
				// and persisting would write a status file this instance does not own.
				const status = this.states.get(name);
				if (status && this.openSegmentStart(status) !== undefined) {
					delete status.runStartedAt;
					delete status.waitStartedAt;
					delete status.runOwner;
					delete status.currentTool;
					delete status.currentToolName;
					status.state = "idle";
					status.lastEventAt = now;
					this.revision += 1;
					this.onChange();
				}
			}
			return;
		}
		const owner = saved.runOwner ?? this.foreignOwners.get(name);
		const ownerLive = ownerIsActive(owner);
		const active = saved.state === "running" || saved.state === "stuck" || saved.state === "waiting" || saved.state === "dead";
		if (active && (saved.state === "dead" || this.openSegmentStart(saved) === undefined || !ownerLive)) {
			const recovered = { ...saved };
			this.recoverAbandonedRun(recovered, now);
			this.releaseForeign(name);
			this.states.set(name, recovered);
			this.persist(redactStatus(recovered));
			if (recovered.totalActiveMs && recovered.totalActiveMs > 0) {
				this.onActiveMs?.(recovered.name, recovered.totalActiveMs);
			}
			this.remote.delete(name);
			this.revision += 1;
			this.onChange();
			return;
		}
		const next: MemberStatus = { ...saved };
		if (!next.recent && previous?.recent) next.recent = previous.recent;
		if (!next.preview && previous?.preview) next.preview = previous.preview;
		this.states.set(name, next);
		if (active && ownerLive) {
			this.foreignRuns.add(name);
			if (owner) this.foreignOwners.set(name, owner);
		} else {
			this.releaseForeign(name);
		}
		if (
			!previous ||
			previous.state !== next.state ||
			previous.lastEventAt !== next.lastEventAt ||
			previous.note !== next.note ||
			previous.taskId !== next.taskId ||
			previous.currentTool !== next.currentTool ||
			previous.currentToolName !== next.currentToolName ||
			previous.totalActiveMs !== next.totalActiveMs ||
			previous.recent !== next.recent ||
			previous.preview !== next.preview
		) {
			this.revision += 1;
			this.onChange();
		}
	}

	/** Forget an external run mirror without touching the owner's file or clobbering active local state. */
	private releaseForeign(name: string): void {
		this.foreignRuns.delete(name);
		this.foreignOwners.delete(name);
	}

	/** Whether this instance owns the status row (active session or a persisted run stamped with this tracker identity). */
	private tracksLocalRun(status: MemberStatus): boolean {
		// persist stamps a redacted copy, so the in-memory row often has runStartedAt/waitStartedAt without runOwner yet: a non-foreign
		// row with an open segment is therefore this tracker's own run, not a stale mirror.
		return this.activeSessions.has(status.name) || (this.openSegmentStart(status) !== undefined &&
			(!status.runOwner || status.runOwner.instanceId === this.ownerInstanceId));
	}

	/**
	 * Take over a live external run found on disk when this instance holds a stale local state (idle/interrupted/recovered).
	 * Without this, a run started in another foreground after our restart would be overwritten by our next persist.
	 * Returns whether the row is now mirrored.
	 */
	private adoptForeignRun(name: string): boolean {
		const local = this.states.get(name);
		if (local && this.tracksLocalRun(local)) return false;
		const saved = this.remoteStatus(name);
		const active = saved?.state === "running" || saved?.state === "stuck" || saved?.state === "waiting";
		if (!saved || !active || this.openSegmentStart(saved) === undefined || !ownerIsActive(saved.runOwner)) return false;
		const next: MemberStatus = { ...saved };
		if (!next.recent && local?.recent) next.recent = local.recent;
		if (!next.preview && local?.preview) next.preview = local.preview;
		this.foreignRuns.add(name);
		if (saved.runOwner) this.foreignOwners.set(name, saved.runOwner);
		this.states.set(name, next);
		if (!local || local.state !== next.state || local.lastEventAt !== next.lastEventAt || local.taskId !== next.taskId) {
			this.revision += 1;
			this.onChange();
		}
		return true;
	}

	private recoverAbandonedRun(status: MemberStatus, now: number): void {
		const start = this.openSegmentStart(status);
		const endAt = status.lastEventAt && status.lastEventAt >= (start ?? 0)
			? status.lastEventAt
			: now;
		if (start !== undefined) {
			const seg = Math.max(0, endAt - start);
			if (seg > 0) {
				status.priorRunMs = (status.priorRunMs ?? 0) + seg;
				status.totalActiveMs = (status.totalActiveMs ?? 0) + seg;
			}
		}
		status.state = "interrupted";
		status.note = NOTE_INTERRUPTED;
		status.lastEventAt = now;
		delete status.runStartedAt;
		delete status.waitStartedAt;
		delete status.runOwner;
		delete status.currentTool;
		delete status.currentToolName;
		delete status.lastOperation;
	}

	private settleRunSegment(status: MemberStatus, now: number, keepPrior: boolean): void {
		const start = this.openSegmentStart(status);
		if (start !== undefined) {
			const seg = Math.max(0, now - start);
			if (seg > 0) {
				status.totalActiveMs = (status.totalActiveMs ?? 0) + seg;
				if (keepPrior) status.priorRunMs = (status.priorRunMs ?? 0) + seg;
			}
			delete status.runStartedAt;
			delete status.waitStartedAt;
			delete status.runOwner;
		}
		if (!keepPrior) delete status.priorRunMs;
		if (status.totalActiveMs && status.totalActiveMs > 0) {
			this.onActiveMs?.(status.name, status.totalActiveMs);
		}
	}

 /* Reloads the historic output of a single member into memory (recall or refill; fills only when recent/preview is still empty and never writes status json). */
	hydrateMember(member: { name: string; sessionFile?: string; generation?: number }): void {
		if (member.generation !== undefined) this.generations.set(member.name, member.generation);
		if (member.sessionFile) this.sessionFiles.set(member.name, member.sessionFile);
		const status = this.states.get(member.name);
		if (!status || status.recent?.length || status.preview) return;
		const recovered = hydrateMemberOutputFromSession(
			memberSessionFile(this.paths, loadTeam(this.paths), member.name, member.generation, member.sessionFile),
		);
		if (recovered.recent) status.recent = recovered.recent;
		if (recovered.preview) status.preview = recovered.preview;
	}

	/**
  * Syncs the member's personal plan progress to the status tracker and focus log (does not bump `revision`, so the status block is never re-anchored).
  * Persisting to `status/<name>.json` keeps only the `{ planDone, planTotal }` counters (M13 redaction respected).
	 */
	setPlan(
		name: string,
		plan: { done: number; total: number; current?: string; treeLines?: string[] } | undefined,
	): void {
		const status = this.states.get(name) ?? { name, state: "idle" as MemberState, lastEventAt: Date.now() };
		if (!plan || plan.total <= 0) {
			delete status.planDone;
			delete status.planTotal;
			delete status.planCurrent;
		} else {
			status.planDone = plan.done;
			status.planTotal = plan.total;
			if (plan.current) status.planCurrent = plan.current;
			else delete status.planCurrent;
			if (plan.treeLines && plan.treeLines.length > 0) {
				if (status.lastText) {
					status.recent = [...(status.recent ?? []), status.lastText].slice(-FOCUS_LOG_MAX);
					delete status.lastText;
				}
				const formatted = plan.treeLines.map((line) => `  ${redactCommandSecrets(line)}`);
				status.recent = [...(status.recent ?? []), ...formatted].slice(-FOCUS_LOG_MAX);
			}
		}
		this.remote.delete(name);
		this.states.set(name, status);
		this.persist(redactStatus(status));
		this.onChange();
	}

	private flush(status: MemberStatus, persist = true): void {
		this.remote.delete(status.name);
		this.states.set(status.name, status);
		if (persist) this.persist(redactStatus(status));
		this.revision += 1;
		this.onChange();
	}

	/**
  * Persisting status is a side channel: the panel and in-memory state are already updated, so a failed write only loses this one write.
	 *
  * The call chain sits in rack's synchronous `stdout.on("data")` section (`src/rack/host.ts:186` -> `:369`
  * loops over the listeners, with no Promise boundary) and may also run in the `setInterval` tick
  * (`StatusTracker.start()`, every 5 seconds; when `paths.status` becomes a plain file or permissions are insufficient
  * `writeJsonAtomic`'s `mkdirSync` throws, and an escaping throw becomes a foreground uncaughtException).
  * Only the IO step is wrapped; event parsing and state machine errors stay exposed as before.
	 *
  * The object passed in must already be `redactStatus`-processed: it is not processed again here, avoiding repeated redaction
  * of the same state across multiple call layers.
	 */
	private stampRunOwner(status: MemberStatus): void {
		if (this.openSegmentStart(status) === undefined) {
			delete status.runOwner;
			return;
		}
		if (!status.runOwner) {
			const ticks = procStartTicks(process.pid);
			status.runOwner = {
				pid: process.pid,
				...(ticks !== null ? { startTicks: ticks } : {}),
				instanceId: this.ownerInstanceId,
			};
		}
	}

	private persist(status: MemberStatus): void {
		// Another live tracker owns this run: this tracker only mirrors it for display and must never rewrite its file.
		if (this.foreignRuns.has(status.name)) return;
		this.releaseForeign(status.name);
		this.stampRunOwner(status);
		try {
			const gen = this.generationOf(status.name);
			setStatus(this.paths, status, gen, this.sessionFiles.get(status.name));
		} catch (error) {
			appendCrashLog({
				source: "status-persist",
				cwd: this.paths.projectRoot,
				members: [status.name],
				summary: `status persist failed (${status.name}): ${(error as Error)?.message ?? String(error)}`,
				error,
			});
			if (process.env.PI_ORDON_DEBUG) console.error(`[ordon] status persist failed (${status.name}):`, (error as Error)?.message);
		}
	}

 /* The start of a round (continues priorRunMs and cumulative totalActiveMs when resuming an interrupted/paused task). */
	begin(name: string, taskId?: string, options?: { resuming?: boolean; startedAt?: number }): MemberStatus {
		const now = Date.now();
		const current = this.states.get(name);
		this.foreignRuns.delete(name);
		if (!options?.resuming) this.waitDeadlines.delete(name);
		const carryPrior = Boolean(
			options?.resuming || (taskId && current?.taskId === taskId && current.state === "interrupted"),
		);
		if (current && this.activeSessions.has(name)) {
			delete current.runOwner;
			const openStart = this.openSegmentStart(current);
			if (openStart !== undefined) {
				const seg = Math.max(0, now - openStart);
				if (seg > 0) current.totalActiveMs = (current.totalActiveMs ?? 0) + seg;
			}
			delete current.waitStartedAt;
			clearLiveStream(current);
			current.state = "running";
			current.taskId = taskId;
   // The previous round's failure note belongs to the previous round: the session is alive and a new round has started,
   // yet the panel would print "running · last task failed: ..." on the same line,
   // which reads as "running and crashed at the same time". It is cleared when the new round starts.
			delete current.note;
			if (!carryPrior) delete current.priorRunMs;
			current.runStartedAt = now;
			current.lastEventAt = now;
			if (current.totalActiveMs && current.totalActiveMs > 0) {
				this.onActiveMs?.(name, current.totalActiveMs);
			}
			this.flush(current);
			return current;
		}
		let prevTotal = current?.totalActiveMs ?? 0;
		if (current) {
			const openStart = this.openSegmentStart(current);
			if (openStart !== undefined) {
				const seg = Math.max(0, now - openStart);
				if (seg > 0) prevTotal += seg;
			}
		}
		let priorRunMs = carryPrior ? (current?.priorRunMs ?? 0) : 0;
		if (options?.resuming && priorRunMs === 0 && options.startedAt && options.startedAt < now) {
			priorRunMs = Math.max(0, now - options.startedAt);
		}
		const status: MemberStatus = {
			name,
			state: "running",
			lastEventAt: now,
			runStartedAt: now,
			...(priorRunMs > 0 ? { priorRunMs } : {}),
			...(prevTotal > 0 ? { totalActiveMs: prevTotal } : {}),
			...(taskId ? { taskId } : {}),
			...(current?.actualModel ? { actualModel: current.actualModel } : {}),
			...(current?.actualThinkingLevel ? { actualThinkingLevel: current.actualThinkingLevel } : {}),
			...(current?.modelFallback ? { modelFallback: true } : {}),
		};
		const preview = current?.preview;
		if (preview) status.preview = preview;
		const recent = current?.recent;
		if (recent?.length) status.recent = recent;
		this.activeTools.set(name, 0);
		this.streaming.delete(name);
		this.stuckWarned.delete(name);
		this.flush(status);
		return status;
	}

	/** Record the actual model and thinking level reported by the member's live session (without altering run/idle state or timestamps). */
	setActualModel(
		name: string,
		info: { model?: string; thinkingLevel?: MemberStatus["actualThinkingLevel"]; fallback?: boolean },
	): void {
		const existing = this.states.get(name) ?? this.remoteStatus(name);
		const status: MemberStatus = existing
			? { ...existing }
			: { name, state: "idle", lastEventAt: Date.now() };
		if (info.model) status.actualModel = info.model;
		else delete status.actualModel;
		if (info.thinkingLevel) status.actualThinkingLevel = info.thinkingLevel;
		else delete status.actualThinkingLevel;
		if (info.fallback) status.modelFallback = true;
		else delete status.modelFallback;
		this.flush(status);
	}

	/** Clear cached live-session model info when a member's configured model binding changes while idle. */
	clearActualModel(name: string): void {
		const existing = this.states.get(name);
		if (!existing) return;
		if (!existing.actualModel && !existing.actualThinkingLevel && !existing.modelFallback) return;
		const next: MemberStatus = { ...existing };
		delete next.actualModel;
		delete next.actualThinkingLevel;
		delete next.modelFallback;
		this.flush(next);
	}

 /* Removes a member (clears the in-memory trace on fire). */
	drop(name: string): void {
		this.states.delete(name);
		this.generations.delete(name);
		this.sessionFiles.delete(name);
		this.remote.delete(name);
		this.foreignRuns.delete(name);
		this.foreignOwners.delete(name);
		this.activeTools.delete(name);
		this.activeSessions.delete(name);
		this.streaming.delete(name);
		this.stuckWarned.delete(name);
		this.waitDeadlines.delete(name);
		this.lastPersistAt.delete(name);
		this.onChange();
	}

	private recordActivity(status: MemberStatus, now: number): void {
		if (status.state !== "running") {
			// Entering `running` from `waiting` / `idle` / `interrupted` / `dead`: settle any previous active span (including `waiting`)
			// into `totalActiveMs` and reset the current run timer to 0 (`runStartedAt = now`). Recovering from `stuck` keeps the open run span.
			if (status.state !== "stuck") {
				this.settleRunSegment(status, now, true);
				status.runStartedAt = now;
			}
			status.state = "running";
			delete status.note;
			this.revision += 1;
		}
		status.runStartedAt ??= now;
		delete status.waitStartedAt;
		this.waitDeadlines.delete(status.name);
		status.lastEventAt = now;
		delete status.runOwner;
		this.releaseForeign(status.name);
		this.stuckWarned.delete(status.name);
	}

 /* Consumes one rack event. */
	observe(name: string, event: RackEvent): void {
  // A settlement carrying an id answers exactly one prompt. The session may still be handling other tasks or background receipts.
		if (event.kind === "settled" && typeof event.id === "string") return;
		const now = Date.now();
		const status = this.states.get(name) ?? { name, state: "idle" as MemberState, lastEventAt: now };
		const prevState = status.state;

		switch (event.kind) {
			case "agent_start":
				this.waitDeadlines.delete(name);
				this.activeSessions.add(name);
				delete status.retry;
				delete status.compactingSince;
				clearLiveStream(status);
				status.activityPhase = "awaiting_model";
				status.lastOperation = "agent turn started";
				this.recordActivity(status, now);
				break;
			case "text_delta": {
				delete status.retry;
				if ((this.activeTools.get(name) ?? 0) === 0 && !status.compactingSince) {
					status.activityPhase = event.thinking ? "reasoning" : "working";
					status.lastOperation = event.thinking ? "reasoning" : "streaming response";
				}
				this.recordActivity(status, now);
				const delta = String(event.text ?? "");
				if (delta) {
					appendPreview(status, delta);
					appendFocusText(status, delta);
					if (event.thinking) {
						status.liveThinking = appendLiveStream(status.liveThinking, delta);
					} else {
						status.liveReply = appendLiveStream(status.liveReply, delta);
					}
				}
				break;
			}
			case "stream_heartbeat": {
				delete status.retry;
				if ((this.activeTools.get(name) ?? 0) === 0 && !status.compactingSince) {
					status.activityPhase = event.phase;
					status.lastOperation = event.phase === "reasoning" ? "reasoning" : "streaming response";
				}
				this.recordActivity(status, now);
				break;
			}
			case "request_start":
				this.streaming.add(name);
				clearLiveStream(status);
				if (status.activityPhase !== "retrying" && !status.compactingSince) {
					status.activityPhase = "awaiting_model";
					status.lastOperation = "model request started";
				}
				this.recordActivity(status, now);
				break;
			case "request_end": {
				this.streaming.delete(name);
				if ((this.activeTools.get(name) ?? 0) === 0 && status.activityPhase !== "retrying" && !status.compactingSince) {
					status.lastOperation = "model response finished";
				}
				status.lastEventAt = now;
				break;
			}
			case "retry_start": {
				const reason = event.reason ? redactCommandSecrets(event.reason).slice(0, 80) : undefined;
				status.activityPhase = "retrying";
				status.retry = {
					attempt: event.attempt,
					maxAttempts: event.maxAttempts,
					nextRetryAt: now + Math.max(0, event.delayMs),
					...(reason ? { reason } : {}),
				};
				status.lastOperation = `API retry ${event.attempt}/${event.maxAttempts}`;
				this.recordActivity(status, now);
				break;
			}
			case "retry_end": {
				delete status.retry;
				status.lastOperation = event.success ? "API retry succeeded" : "API retry ended";
				if (status.activityPhase === "retrying") {
					status.activityPhase = this.streaming.has(name) ? "awaiting_model" : "working";
				}
				status.lastEventAt = now;
				break;
			}
			case "compaction_start": {
				status.activityPhase = "compacting";
				status.compactingSince = now;
				status.lastOperation = event.reason ? `compacting context (${event.reason})` : "compacting context";
				this.recordActivity(status, now);
				break;
			}
			case "compaction_end": {
				delete status.compactingSince;
				status.lastOperation = event.aborted ? "compaction aborted" : "compaction finished";
				if (status.activityPhase === "compacting") {
					status.activityPhase = this.streaming.has(name) ? "awaiting_model" : "working";
				}
				status.lastEventAt = now;
				break;
			}
			case "tool_start": {
				const running = (this.activeTools.get(name) ?? 0) + 1;
				this.activeTools.set(name, running);
				finishFocusLine(status);
    // Memory keeps the human-readable line (the panel and focus window need to know what is running);
    // persisting and injection keep only the tool name (see the toolNameOnly comment: arguments may hold secrets).
				const tool = String(event.tool ?? "?");
				const safeToolName = toolNameOnly(tool);
				status.currentTool = redactCommandSecrets(describeTool(tool, event.args, this.config.language));
				status.currentToolName = safeToolName;
				delete status.retry;
				status.activityPhase = "working";
				status.lastOperation = `tool ${safeToolName ?? tool} started`;
				appendFocusText(status, `$ ${status.currentTool}\n`);
    // Keep the preview while a tool runs; the next output segment is separated from the previous by one space.
				if (status.preview) appendPreview(status, " ");
				this.recordActivity(status, now);
				break;
			}
			case "tool_update": {
				// Tool streaming heartbeat: refresh liveness timestamp without bumping revision (zero prompt-cache impact).
				status.activityPhase = "working";
				status.lastEventAt = now;
				break;
			}
			case "tool_end": {
				const running = Math.max(0, (this.activeTools.get(name) ?? 1) - 1);
				this.activeTools.set(name, running);
				const safeToolName = toolNameOnly(String(event.tool ?? "?"));
				if (running === 0) {
					delete status.currentTool;
					delete status.currentToolName;
					status.lastOperation = `tool ${safeToolName ?? "tool"} finished`;
					if (status.activityPhase !== "retrying" && !status.compactingSince) {
						status.activityPhase = "awaiting_model";
					}
				}
				status.lastEventAt = now;
    // A transient tool finishing is reflected only in the panel and the on-disk status, without bumping revision, to avoid breaking boss's prompt cache.
				break;
			}
			case "waiting":
				finishFocusLine(status);
				clearLiveStream(status);
				// Entering `waiting`: settle the finished `running` segment into `totalActiveMs` and start a fresh count-up wait timer from 0.
				// Waiting pauses the round rather than closing the task, so the resumed round's priorRunMs must survive it.
				this.settleRunSegment(status, now, true);
				status.state = "waiting";
				status.waitStartedAt = now;
				if (typeof event.deadlineAt === "number" && Number.isFinite(event.deadlineAt)) {
					this.waitDeadlines.set(name, event.deadlineAt);
				}
				status.lastEventAt = now;
				delete status.currentTool;
				delete status.currentToolName;
				delete status.activityPhase;
				delete status.retry;
				delete status.compactingSince;
				status.lastOperation = "waiting";
				this.activeTools.set(name, 0);
				this.streaming.delete(name);
				this.revision += 1;
				break;
			case "agent_end":
			case "settled": {
				finishFocusLine(status);
				if (event.kind === "settled") {
					clearLiveStream(status);
					this.waitDeadlines.delete(name);
					this.revision += 1;
					status.state = "idle";
					status.lastEventAt = now;
					this.settleRunSegment(status, now, false);
					delete status.currentTool;
					delete status.currentToolName;
					delete status.activityPhase;
					delete status.lastOperation;
					delete status.retry;
					delete status.compactingSince;
					this.activeTools.set(name, 0);
					this.activeSessions.delete(name);
					this.streaming.delete(name);
				}
				break;
			}
			default:
				status.lastEventAt = now;
		}

		this.remote.delete(name);
		this.states.set(name, status);
  // Token streaming is **not persisted**: one writeFileSync per token would stall the whole foreground.
  // Only state events such as tool start/finish are written; the panel reads the latest in-memory content.
  // `tool_update` liveness heartbeats are written on a throttle (TOOL_UPDATE_PERSIST_INTERVAL_MS): the in-memory timestamp
  // always moves, while a remote reader still gets a reasonably fresh one without one atomic rewrite per heartbeat.
  // Persisting goes through redactStatus: tool name only, raw model text dropped (report M13).
		const stateChanged = status.state !== prevState;
		if (
			event.kind !== "text_delta" &&
			event.kind !== "stream_heartbeat" &&
			this.shouldPersist(name, event.kind, now, stateChanged)
		) {
			this.persist(redactStatus(status));
		}
		if (
			!stateChanged &&
			(event.kind === "text_delta" || event.kind === "stream_heartbeat" || event.kind === "tool_update") &&
			this.onStreamChange
		) {
			this.onStreamChange(name);
		} else {
			this.onChange();
		}
	}

	/**
	 * Write gate for the event tail of `observe`.
	 *
	 * State transitions and terminal/boundary events always persist immediately. High-frequency mid-run events
	 * (`tool_start`, `tool_end`, `request_start`, `agent_start`, `agent_end`, `tool_update`) while the member stays
	 * `running` are throttled so 10+ concurrent tool loops do not stall the foreground with dozens of sync renames/sec.
	 */
	private shouldPersist(name: string, kind: RackEvent["kind"], now: number, stateChanged = false): boolean {
		if (stateChanged) {
			this.lastPersistAt.set(name, now);
			return true;
		}
		const last = this.lastPersistAt.get(name) ?? 0;
		if (kind === "tool_update" && now - last < TOOL_UPDATE_PERSIST_INTERVAL_MS) return false;
		if (
			(kind === "tool_start" ||
				kind === "tool_end" ||
				kind === "request_start" ||
				kind === "agent_start" ||
				kind === "agent_end") &&
			now - last < 2_000
		) {
			return false;
		}
		this.lastPersistAt.set(name, now);
		return true;
	}

	/* One task completed. While a background receipt is still running, the session's active state is kept. */
	finish(name: string, note?: string, sessionStopped = false): void {
		const status = this.states.get(name);
		if (!status) return;
		delete status.taskId;
		if (note) status.note = safeStatusNote(note) ?? "last task failed";
		if (sessionStopped || !this.activeSessions.has(name)) {
			const now = Date.now();
			if (status.state === "interrupted" && !note && INTERRUPTED_RESIDUE_NOTES.has(status.note ?? "")) {
				delete status.note;
			}
			finishFocusLine(status);
			clearLiveStream(status);
			// An idle member must not keep the previous round's stall warning ("idle · no tokens or tools for 42s" reads like a live problem).
			if (!note && STALL_NOTE_RE.test(status.note ?? "")) delete status.note;
			status.state = "idle";
			status.lastEventAt = now;
			this.settleRunSegment(status, now, false);
			delete status.currentTool;
			delete status.currentToolName;
			delete status.activityPhase;
			delete status.lastOperation;
			delete status.retry;
			delete status.compactingSince;
			this.activeTools.set(name, 0);
			this.activeSessions.delete(name);
			this.streaming.delete(name);
			this.waitDeadlines.delete(name);
		}
		this.flush(status);
	}

 /* Marks death (rack crashed, process gone). */
	markDead(name: string): void {
		const now = Date.now();
		const status = this.states.get(name) ?? { name, state: "dead" as MemberState, lastEventAt: now };
		finishFocusLine(status);
		clearLiveStream(status);
		this.settleRunSegment(status, now, true);
		status.state = "dead";
		status.note = NOTE_DEAD;
		status.lastEventAt = now;
		delete status.currentTool;
		delete status.currentToolName;
		delete status.activityPhase;
		delete status.lastOperation;
		delete status.retry;
		delete status.compactingSince;
		this.activeTools.set(name, 0);
		this.activeSessions.delete(name);
		this.streaming.delete(name);
		this.flush(status);
	}

 /* Marks a member as paused (keeps taskId and elapsed run time for resumption, raises no stuck warning; idle members never call this). */
	markPaused(name: string, taskId?: string): MemberStatus {
		const existing = this.states.get(name);
		const now = Date.now();
		const status: MemberStatus = {
			...(existing ?? { name, state: "interrupted" as MemberState, lastEventAt: now }),
			name,
			state: "interrupted",
			note: NOTE_PAUSED,
			lastEventAt: now,
		};
		finishFocusLine(status);
		clearLiveStream(status);
		if (taskId) status.taskId = taskId;
		this.settleRunSegment(status, now, true);
		delete status.currentTool;
		delete status.currentToolName;
		delete status.activityPhase;
		delete status.lastOperation;
		delete status.retry;
		delete status.compactingSince;
		this.activeTools.set(name, 0);
		this.activeSessions.delete(name);
		this.streaming.delete(name);
		this.stuckWarned.delete(name);
		this.waitDeadlines.delete(name);
		this.flush(status);
		return status;
	}

	/**
  * Ensures this member has an entry, filling in `idle` when missing; an existing entry is returned untouched, not a single field changed.
	 *
  * Why it is needed: `fire()` goes through `drop()` and removes the entry entirely, while `loadExisting()` only runs in
  * `start()`. So for a member fired and hired again, or one brought back by
  * `recall()`, the `if (!status) return;` in `markAlive()` silently no-ops,
  * the panel never shows them (`lines()` falls back to `status?.state ?? "idle"`, so it looks fine).
	 *
  * `begin()` cannot replace it: it hardcodes `state: "running"` + `runStartedAt`, so a freshly enrolled member would
  * show as "working", then be judged stuck by `tick()` after 120s and become interrupted after a restart.
	 */
	ensureIdle(name: string): MemberStatus {
		const current = this.states.get(name);
		if (current) return current;
		const status: MemberStatus = { name, state: "idle", lastEventAt: Date.now() };
		this.flush(status);
		return status;
	}

 /* Recovered (respawn succeeded). */
	markAlive(name: string): void {
		const status = this.states.get(name);
		if (!status) return;
		if (status.state === "dead") {
			status.state = "idle";
			delete status.note;
		}
		status.lastEventAt = Date.now();
		this.flush(status);
	}

	/**
  * Stuck detection. Runs every 5s; at most one warning per round.
  * Returns the members newly judged stuck this round, so the caller can push them to boss immediately.
	 */
	tick(now = Date.now()): MemberStatus[] {
		const freshlyStuck: MemberStatus[] = [];
		for (const status of this.states.values()) {
			if (!this.foreignRuns.has(status.name)) this.adoptForeignRun(status.name);
			if (this.foreignRuns.has(status.name)) {
				this.refreshForeignRun(status.name, now);
				continue;
			}
			if (status.state !== "running") continue;
			if ((this.activeTools.get(status.name) ?? 0) > 0) continue; // A tool is still running, do not judge it stuck.
			if (this.streaming.has(status.name)) continue; // A model request is still open: a slow stream is not being stuck.
			if (now - status.lastEventAt <= this.config.stallTimeoutMs) continue;
			if (this.stuckWarned.has(status.name)) continue;

			const silentSeconds = Math.round((now - status.lastEventAt) / 1000);
			status.state = "stuck";
			status.note = `no tokens or tools for ${silentSeconds}s`;
			this.stuckWarned.add(status.name);
   // Runs inside the 5-second timer: a failed write can only be dropped, and a throw would be an unhandled unknown exception.
			this.persist(redactStatus(status));
			this.remote.delete(status.name);
			this.states.set(status.name, status);
			this.revision += 1;
			freshlyStuck.push(status);
			this.onStuck(status);
		}
		if (freshlyStuck.length > 0) this.onChange();
		return freshlyStuck;
	}

 /* Current number of active tools (for tests). */
	activeToolCount(name: string): number {
		return this.activeTools.get(name) ?? 0;
	}

	/** Whether a model request (`request_start` without matching `request_end`) is currently open for `name`. */
	isRequestOpen(name: string): boolean {
		return this.streaming.has(name);
	}

	/** Whether a live rack session turn (`agent_start` without terminal `settled`) is active for `name`. */
	isSessionActive(name: string): boolean {
		return this.activeSessions.has(name);
	}

}
