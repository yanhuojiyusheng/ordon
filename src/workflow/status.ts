import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { replaceControlCharacters, sliceByColumn, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { getStatus, setStatus, loadTeam } from "../team/team.js";
import type { RackEvent } from "../rack/rack-protocol.js";
import { assertSafeName, memberSessionFile, statusFile, type StewardPaths } from "../project/paths.js";
import { appendCrashLog } from "../project/crash-log.js";
import { clipText } from "./report.js";
import type { MemberState, MemberStatus, StewardConfig } from "../team/types.js";

/**
 * 双时钟状态跟踪。
 *
 * 两个独立的时钟，缺一不可：
 * - **token 时钟**：多久没看到任何 token / 事件；
 * - **工具时钟**：当前有几个工具正在执行。
 *
 * 只有「工具时钟为 0」且「token 时钟超时」才算卡死。工具在跑的时候再久也不算——
 * 那可能只是一条很慢的 `pnpm test`。这一条就是整个判定的核心，别把两个时钟合并。
 */
/** 连续预览最多保留的 UTF-16 单元数。 */
export const GHOST_TEXT_MAX = 200;
const previewGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** 聚焦日志按原始行保留，超长行也有内存上限。 */
const FOCUS_LOG_MAX = 400;
const FOCUS_LINE_MAX = 2_000;

/**
 * 把工具调用压成一行人话：`edit README.md` / `bash git status --short`。
 *
 * 面板只显示工具名的话，用户切过去看到 `running · bash` 等于没信息——
 * 真正想知道的是它到底在跑什么。
 */
export function describeTool(tool: string, args: unknown): string {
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
			if (steps.length === 0) {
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
			const taskId = pick("taskId");
			const body = pick("text", "task");
			const head = [target ? `→ ${target}` : undefined, taskId ? `(${taskId})` : undefined].filter(Boolean).join(" ");
			detail = [head || undefined, body].filter(Boolean).join(": ") || undefined;
			break;
		}
		case "finish_task": {
			const single = pick("taskId");
			const batch = pickArray("taskIds").filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim());
			const ids = [...new Set([...(single ? [single] : []), ...batch])];
			const taskLabel = ids.length > 0 ? ids.join("、") : undefined;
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
			if (members.length > 0) detail = members.join("、");
			break;
		}
		case "fire": {
			const names = pickArray("names")
				.filter((v): v is string => typeof v === "string" && Boolean(v.trim()))
				.map((v) => v.trim());
			if (names.length > 0) detail = names.join("、");
			break;
		}
		case "recall": {
			const target = pick("target", "name");
			detail = target ? (a.department === true ? `--dept ${target}` : target) : undefined;
			break;
		}
		case "wait": {
			const mode = pick("mode");
			const tasks = pickArray("tasks")
				.filter((v): v is string => typeof v === "string" && Boolean(v.trim()))
				.map((v) => v.trim());
			const seconds = pickNum("seconds");
			const parts = [
				mode,
				tasks.length > 0 ? `[${tasks.join(",")}]` : undefined,
				seconds !== undefined ? `${seconds}s` : undefined,
			].filter(Boolean);
			if (parts.length > 0) detail = parts.join(" ");
			break;
		}
		case "worktree": {
			const action = pick("action");
			const taskId = pick("taskId");
			detail = [action, taskId].filter(Boolean).join(" ") || undefined;
			break;
		}
		case "board": {
			const action = pick("action");
			const content = pick("content", "text");
			detail = [action, content].filter(Boolean).join(" ") || undefined;
			break;
		}
		case "notes": {
			const target = pick("target", "name");
			const content = pick("content", "text");
			detail = [target ? `→ ${target}` : undefined, content].filter(Boolean).join(": ") || undefined;
			break;
		}
		case "get_task": {
			detail = pick("taskId", "section");
			break;
		}
		case "department": {
			const action = pick("action");
			const name = pick("name", "department");
			const manager = pick("manager");
			detail = [action, name, manager ? `(${manager})` : undefined].filter(Boolean).join(" ") || undefined;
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
	// 面板一行放不下太多：换 clipText 是为了不切断代理对（裸 slice 会留下半个 emoji）。
	return `${tool} ${clipText(collapseWhitespace(detail), TOOL_DETAIL_MAX, "")}`;
}

/** 工具详情最多多少个字（面板一行放不下太多）。 */
export const TOOL_DETAIL_MAX = 60;

/**
 * 落盘/注入用的工具名（报告 M13）。
 *
 * 为什么要把「显示用的人话」和「落盘的字段」分开：
 * 报告里点出 `bash` 的参数会原样写进 `.pi/steward/status/*.json`，
 * 也会被注入块带给模型 —— 一条 `bash: export TOKEN=...` 就顺手把密钥
 * 写进了明文文件，还多进了一次模型上下文。所以：
 *   - 落盘/注入：只留工具名（`bash`、`edit` …）；
 *   - 内存显示：`describeTool()` 压过的短串（≤ TOOL_DETAIL_MAX），进程退出即消失。
 */
export function toolNameOnly(tool: string | undefined): string | undefined {
	return tool ? tool.replace(/[^A-Za-z0-9_.-].*$/s, "").slice(0, 32) || undefined : undefined;
}

function collapseWhitespace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/**
 * 渲染时裁到可见宽度（M9 共用这一条：面板/编辑器提示行都走它）。
 *
 * 宽度按 pi-tui 的字符宽度表算（emoji、组合符、东亚宽字符都跟终端一致），
 * 不再自己维护一张猜出来的表——猜错的直接后果就是中文行多占两列、
 * 把右侧预览挤出屏幕。
 */
export function clipDisplay(text: string, width: number): string {
	const limit = Math.max(1, Math.floor(width));
	if (displayWidth(text) <= limit) return text;
	return `${sliceByColumn(text, 0, Math.max(1, limit - 1), true)}…`;
}

/** 一段文本的显示宽度（不算换行）。 */
export function displayWidth(text: string): number {
	return visibleWidth(text);
}

/**
 * 状态备注白名单常量（模型侧英文）。
 *
 * 红线：白名单**只加不删**。下面四个 `LEGACY_NOTE_*` 是 Phase5 之前落盘的旧中文备注，
 * 旧 status.json 里仍然会出现；删掉它们会让 `redactStatus` 静默丢 note。
 */
export const NOTE_STOPPED = "stopped";
export const NOTE_PAUSED = "paused（waiting for resume）";
export const NOTE_INTERRUPTED = "interrupted（process restarted, unreconciled）";
export const NOTE_DEAD = "member process interrupted";
/** `runtime-tasks.ts:2149/:4776` 在被取消的工单结算时写入的终局备注。 */
export const NOTE_CANCELLED = "cancelled";
export const LEGACY_NOTE_STOPPED = "已停止";
export const LEGACY_NOTE_PAUSED = "已暂停（等待 resume 恢复）";
export const LEGACY_NOTE_INTERRUPTED = "上一轮中断（进程重启，无法对账）";
export const LEGACY_NOTE_DEAD = "成员进程已中断";

/**
 * 其它批可能写入的等价英文写法（ASCII 括号等）。只为「不静默丢 note」而放行，本文件不产出。
 */
export const NOTE_EN_ALIASES = [
	"paused (waiting for resume)",
	"interrupted (process restarted, unreconciled)",
	"previous run interrupted (process restart, cannot reconcile)",
	"member process lost",
];

/** 「interrupted 残留」类备注（finish 的 sessionStopped 分支看到它们就清掉，不分中英新旧）。 */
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

/** 白名单全集：新英文常量 + 等价英文别名 + Phase5 前的旧中文条目（只加不删）。 */
const SAFE_STATUS_NOTES: readonly string[] = [NOTE_STOPPED, ...INTERRUPTED_RESIDUE_NOTES, LEGACY_NOTE_STOPPED, "last task failed"];

/** 状态摘要只接受本地生成的短消息（新英文常量 + Phase5 前的旧中文条目，后者仅作兼容读取）。 */
export function safeStatusNote(note?: string): string | undefined {
	if (typeof note !== "string") return undefined;
	if (SAFE_STATUS_NOTES.includes(note)) return note;
	return /^(?:last task failed: no settle (?:within [0-9]+s|\((?:idle|max duration) [0-9]+s\))|no tokens or tools for [0-9]+s)$/.test(note)
		? note
		: undefined;
}

/**
 * 落盘前的脱敏（报告 M13）。
 *
 * 留在磁盘上的只有「谁、什么状态、跑的是哪个工具、taskId、时间」：
 *   - `currentTool`（含参数的完整命令）→ 只留 `currentToolName`；
 *   - `lastText` / `recent` / `preview`（模型原文）→ 全部丢掉。
 *
 * 为什么这不是「少存一点」而是必须：status json 是明文，`bash: export TOKEN=…`
 * 会把密钥写进文件；模型原文也可能带用户内容。内存里那份不动，面板照样看得到。
 */
export function redactStatus(status: MemberStatus): MemberStatus {
	const {
		currentTool: _tool,
		lastText: _text,
		recent: _recent,
		preview: _preview,
		planCurrent: _planCurrent,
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

/** 预览只保留单行文本：按 Markdown 语法边界剥离装饰符号，避免误伤技术标识符里的 `_`、`*`、`>`、`|`、`#`。 */
export function flattenPreview(text: string): string {
	// 先保留换行以识别行首 Markdown 语法（标题、引用、围栏、表格），同时清掉 NUL 避免与占位符冲突。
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
	const combined = previous + next;
	// 尾部空格等后续文字到达才显示，也不占用已有内容的缓冲额度。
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

function appendFocusText(status: MemberStatus, delta: string): void {
	const lines = ((status.lastText ?? "") + delta).split(/\r?\n/);
	const tail = lines.pop();
	const boundLine = (line: string) => line.slice(-FOCUS_LINE_MAX).replace(/^[\uDC00-\uDFFF]/, "");
	if (tail) status.lastText = boundLine(tail);
	else delete status.lastText;
	if (lines.length) {
		const complete = lines.slice(-FOCUS_LOG_MAX).map(boundLine);
		status.recent = [...(status.recent ?? []), ...complete].slice(-FOCUS_LOG_MAX);
	}
}

/** 重启时从成员 session JSONL 尾部最多读取的字节数（避免超大历史拖慢启动）。 */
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
 * 从成员的 session 文件（`.pi/steward/sessions/<name>.jsonl`，名字与代次同形时是
 * `sessions/<name>/<代次>.jsonl`）尾部恢复最近输出行与单行预览（仅留内存展示）。
 *
 * 严格遵守 M13：不修改磁盘上的 `status/<name>.json`，工具调用仅还原工具名（`▸ <tool>`），不还原历史参数。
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
	const boundLine = (line: string) => line.slice(-FOCUS_LINE_MAX).replace(/^[\uDC00-\uDFFF]/, "");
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
 * 状态文件的签名：`present` 与 `key` 一起比。
 *
 * `mode` 必须带上：`chmod` 只改权限位，不动 inode/mtime/size。文件被临时改成不可读再改回
 * 可读，只凭 ino/mtime/size 会认为「没变化」，一直复用那次读失败。
 *
 * 真 ENOENT / ENOTDIR（`key === "missing"`）是**唯一**允许做负缓存的签名；其它 stat 错误
 * （EACCES、EMFILE 等）带上各自 code，自然对不上任何已存签名，于是**不参与缓存判定**，
 * 避免一次瞬时 stat 故障把成员永久钉成「看不见」。
 */
type StatusFileSignature = { present: boolean; key: string };

const MAX_REMOTE_STATUS_CACHE = 128;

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
	/**
	 * 远端展示缓存：另一个前台正在带的成员，读 `status/<name>.json` 换来的**只读快照**。
	 *
	 * 与 `states` 严格分开：快照不属于本进程的生命周期，进了 `states` 就会被 `tick()` 当作
	 * 本地在跑的活判卡死、还会把 `stuck` 写回共享状态文件（另一个前台其实早就在续跑）。
	 * 所以这里只服务于 `get()`/面板展示，**不参与 tick、不落盘、不动 revision**；
	 * 失效条件是状态文件本身变了（inode/mtime/size/mode 签名）。
	 *
	 * 为什么需要缓存：原先 `get()` 每次缺条目都 `readFileSync` + `JSON.parse`，而常驻面板
	 * 每帧对每个成员都调一次，等于每帧一次盘读（实测招人后 100 帧 100 次）。改成先 stat
	 * （metadata 缓存下极廉价），仅当文件真变了才重读。
	 */
	private remote = new Map<string, { sig: StatusFileSignature; status: MemberStatus | undefined }>();
	private activeTools = new Map<string, number>();
	private activeSessions = new Set<string>();
	private stuckWarned = new Set<string>();
	/** 正在流式联网的成员：以 SDK 的流生命周期为准，不按静默秒数判卡死。 */
	private streaming = new Set<string>();
	private timer: NodeJS.Timeout | undefined;
	/** 自上次被注入块消费以来发生过的事件数（注入层据此判断要不要重锚）。 */
	private revision = 0;

	private readonly paths: StewardPaths;
	private readonly config: StewardConfig;
	private readonly onChange: () => void;
	private readonly onStuck: (status: MemberStatus) => void;
	private readonly onActiveMs?: (name: string, totalActiveMs: number) => void;

	constructor(
		paths: StewardPaths,
		config: StewardConfig,
		onChange: () => void,
		onStuck: (status: MemberStatus) => void,
		onActiveMs?: (name: string, totalActiveMs: number) => void,
	) {
		this.paths = paths;
		this.config = config;
		this.onChange = onChange;
		this.onStuck = onStuck;
		this.onActiveMs = onActiveMs;
	}

	start(): void {
		if (this.timer) return;
		this.timer = setInterval(() => this.tick(), 5000);
		this.timer.unref?.();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}

	/** 状态版本号：每发生一次事件就 +1。 */
	get revisionCount(): number {
		return this.revision;
	}

	get(name: string): MemberStatus | undefined {
		const current = this.states.get(name);
		if (current) return current;
		const remote = this.remoteStatus(name);
		// 展示快照是共享缓存：调用方拿到的是拷贝，别让它误改缓存里的那份（改了什么也不会生效）。
		return remote ? { ...remote } : undefined;
	}

	/**
	 * 读别人的实时状态，只为展示：按状态文件签名失效，返回**共享的只读对象**（调用方只读不写）。
	 *
	 * 与原先「缺条目就回落 `getStatus()`」可见字段一致（同样过 `redactStatus`），只是不再每次重读。
	 *
	 * 缓存**只在读前/读后签名完全一致、且签名能解释读取结果时才写**：
	 * - 读到了内容且前后签名相同且文件在 → 记在该签名上；
	 * - 没读到内容且前后签名相同且是真 ENOENT → 才是负缓存热命中（会话内新招的人此刻
	 *   还没有状态文件）；
	 * - 前后签名不一致（stat 先看 A、读到旧 inode 的内容、读后 stat 已是新 inode B；或 stat
	 *   先看到 ENOENT、随后别的前台发布了内容）→ **一律不缓存**，仅本次返回读取结果；
	 * - 前后一致但解释不通（文件在却读不出来、stat 报 EACCES）→ 同样不缓存，下一帧重试。
	 *
	 * 为什么连正向也要同签名：若只校 `after.present`，把旧 inode A 的内容记到新 inode B 的键上，
	 * 此后 B 再不变就一直展示 A 的陈旧内容。另：若让「成功读到的 running」落进 `missing` 键，
	 * 等文件真被删掉后签名仍是 `missing`，面板就会永远显示一个已经不存在的 running。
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

	private remoteStatus(name: string): MemberStatus | undefined {
		const safeName = assertSafeName(name, "member name");
		const file = statusFile(this.paths, safeName);
		const before = statusSignature(file);
		const cached = this.remote.get(safeName);
		if (cached && sameSignature(cached.sig, before)) return cached.status;
		const saved = getStatus(this.paths, safeName);
		const status = saved ? redactStatus(saved) : undefined;
		// 读后再取一次签名：stat 与 read 之间文件可能刚好被别的前台原子替换或删掉。
		const after = statusSignature(file);
		// 只有「读前/读后签名一致」且「签名能解释读取结果」时才缓存：
		// - 读到内容 = 文件必须在（present）；
		// - 没读到内容 = 文件必须真的不在（真 ENOENT 的 `missing`）。
		// 文件在却读不出（权限不足/写一半）或 stat 报非 ENOENT → 不缓存，否则一次瞬时故障
		// 会把这个成员永久钉成「看不见」。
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
		// 读取期间文件换了/读不出来：仅返回本次读取结果，不污染缓存。
		this.remote.delete(safeName);
		return status;
	}

	all(): MemberStatus[] {
		return [...this.states.values()];
	}

	/** 从花名册里补齐还没有内存状态的成员（进程刚起时用）。 */
	/**
	 * 启动时接续磁盘上的状态。
	 *
	 * 报告 M3：上一轮进程被杀时 `status/<name>.json` 里可能还写着 `running`，
	 * 而这一轮根本没有任何活在对账，于是双时钟会把它判成 `stuck` 并在 boss 侧
	 * 告警——一个早就没了的人在「卡死」。
	 *
	 * 现在凡是「重启后无法对账」的 `running` / `stuck` / `waiting` 一律标成
	 * `interrupted` 并写清原因：它没在跑，也没卡死，只是上一轮被中断了。
	 */
	hydrate(): void {
		// 进程重启：上一轮的远端快照一律作废，重新按盘上现状读。
		this.remote.clear();
		const team = loadTeam(this.paths);
		const now = Date.now();
		for (const [name, member] of Object.entries(team.members)) {
			if (this.states.has(name)) continue;
			const existing = getStatus(this.paths, name);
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
				// 重启后没有活可对账：这些状态都不是「现在正在发生的事」。
				// dead 也算：上一代进程死时留下的 × 没有可重连的对象，重启后不该继续挂着
				// （否则 canTakeUserInput 会一直拒绝派活，面板也一直红着）。
				if (existing.state === "running" || existing.state === "stuck" || existing.state === "waiting" || existing.state === "dead") {
					const endAt = existing.lastEventAt && existing.lastEventAt >= (existing.runStartedAt ?? 0)
						? existing.lastEventAt
						: now;
					if (existing.runStartedAt !== undefined) {
						const seg = Math.max(0, endAt - existing.runStartedAt);
						if (seg > 0) {
							existing.priorRunMs = (existing.priorRunMs ?? 0) + seg;
							existing.totalActiveMs = (existing.totalActiveMs ?? 0) + seg;
						}
					}
					existing.state = "interrupted";
					existing.note = NOTE_INTERRUPTED;
					existing.lastEventAt = now;
					delete existing.runStartedAt;
					delete existing.currentTool;
					dirty = true;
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
			// 仅在内存态补回该成员上一轮输出与单行预览（不回写 status/<name>.json，守住 M13）。
			// 成员记下的路径可能已经过归属判定让位（分目录布局），这里再按花名册复核一次。
			const recovered = hydrateMemberOutputFromSession(
				memberSessionFile(this.paths, team, member.name, member.generation, member.sessionFile || undefined),
			);
			if (recovered.recent) status.recent = recovered.recent;
			if (recovered.preview) status.preview = recovered.preview;
			this.remote.delete(name);
			this.states.set(name, status);
		}
	}

	/** 进程优雅退出 / reload 前把仍在跑的运行段结算进 priorRunMs 与 totalActiveMs，保证重启后无缝续计。 */
	flushActiveDurations(now = Date.now()): void {
		for (const status of this.states.values()) {
			if (status.runStartedAt === undefined) continue;
			const seg = Math.max(0, now - status.runStartedAt);
			if (seg > 0) {
				status.priorRunMs = (status.priorRunMs ?? 0) + seg;
				status.totalActiveMs = (status.totalActiveMs ?? 0) + seg;
			}
			delete status.runStartedAt;
			status.lastEventAt = now;
			this.persist(redactStatus(status));
			if (status.totalActiveMs && status.totalActiveMs > 0) {
				this.onActiveMs?.(status.name, status.totalActiveMs);
			}
		}
	}

	private settleRunSegment(status: MemberStatus, now: number, keepPrior: boolean): void {
		if (status.runStartedAt !== undefined) {
			const seg = Math.max(0, now - status.runStartedAt);
			if (seg > 0) {
				status.totalActiveMs = (status.totalActiveMs ?? 0) + seg;
				if (keepPrior) status.priorRunMs = (status.priorRunMs ?? 0) + seg;
			}
			delete status.runStartedAt;
		}
		if (!keepPrior) delete status.priorRunMs;
		if (status.totalActiveMs && status.totalActiveMs > 0) {
			this.onActiveMs?.(status.name, status.totalActiveMs);
		}
	}

	/** 召回或补载单个成员的历史输出到内存（仅在尚无 recent/preview 时填充，不回写 status json）。 */
	hydrateMember(member: { name: string; sessionFile?: string; generation?: number }): void {
		const status = this.states.get(member.name);
		if (!status || status.recent?.length || status.preview) return;
		const recovered = hydrateMemberOutputFromSession(
			memberSessionFile(this.paths, loadTeam(this.paths), member.name, member.generation, member.sessionFile),
		);
		if (recovered.recent) status.recent = recovered.recent;
		if (recovered.preview) status.preview = recovered.preview;
	}

	/**
	 * 同步成员的个人执行计划进度到状态跟踪器与聚焦日志（不递增 `revision`，绝不触发状态块重锚）。
	 * 落盘到 `status/<name>.json` 时仅保留 `{ planDone, planTotal }` 计数（遵守 M13 脱敏）。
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
				const formatted = plan.treeLines.map((line) => `  ${line}`);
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
	 * 状态落盘是旁路：面板和内存里的状态已经更新完，写不进去只丢这一次。
	 *
	 * 调用链在 rack 的 `stdout.on("data")` 同步段里（`src/rack/host.ts:186` → `:369`
	 * 循环调 listener，没有 Promise 边界），也可能在 `setInterval` 的 tick 里
	 * （`StatusTracker.start()`，每 5 秒；`paths.status` 变成普通文件或权限不足时
	 * `writeJsonAtomic` 的 `mkdirSync` 会抛，抛出去就是前台 uncaughtException）。
	 * 只包住 IO 这一步，事件解析与状态机的错误照旧暴露。
	 *
	 * 传进来的必须是已经 `redactStatus` 过的对象：这里不再转手一次，免得多层调用
	 * 对同一份状态重复脱敏。
	 */
	private persist(status: MemberStatus): void {
		try {
			setStatus(this.paths, status);
		} catch (error) {
			appendCrashLog({
				source: "status-persist",
				cwd: this.paths.projectRoot,
				members: [status.name],
				summary: `status persist failed (${status.name}): ${(error as Error)?.message ?? String(error)}`,
				error,
			});
			if (process.env.PI_STEWARD_DEBUG) console.error(`[steward] status persist failed (${status.name}):`, (error as Error)?.message);
		}
	}

	/** 一轮开始（恢复中断/暂停任务时续接 priorRunMs 与累计 totalActiveMs）。 */
	begin(name: string, taskId?: string, options?: { resuming?: boolean; startedAt?: number }): MemberStatus {
		const now = Date.now();
		const current = this.states.get(name);
		const carryPrior = Boolean(
			options?.resuming || (taskId && current?.taskId === taskId && current.state === "interrupted"),
		);
		if (current && this.activeSessions.has(name)) {
			if (current.runStartedAt !== undefined) {
				const seg = Math.max(0, now - current.runStartedAt);
				if (seg > 0) current.totalActiveMs = (current.totalActiveMs ?? 0) + seg;
			}
			current.taskId = taskId;
			// 上一轮的失败备注属于上一轮：会话说还活着、新一轮已开工，
			// 面板却会在同一行写出「running · last task failed: …」，
			// 用户看到的是「一边在跑一边挂了」。新一轮开始就清掉它。
			delete current.note;
			if (!carryPrior) delete current.priorRunMs;
			current.runStartedAt = now;
			this.flush(current);
			return current;
		}
		const prevTotal = current?.totalActiveMs ?? 0;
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

	/** 减少成员（fire 时清掉内存痕迹）。 */
	drop(name: string): void {
		this.states.delete(name);
		this.remote.delete(name);
		this.activeTools.delete(name);
		this.activeSessions.delete(name);
		this.streaming.delete(name);
		this.stuckWarned.delete(name);
		this.onChange();
	}

	private recordActivity(status: MemberStatus, now: number): void {
		if (status.state !== "running") {
			status.state = "running";
			delete status.note;
			this.revision += 1;
		}
		status.runStartedAt ??= now;
		status.lastEventAt = now;
		this.stuckWarned.delete(status.name);
	}

	/** 消费一条 rack 事件。 */
	observe(name: string, event: RackEvent): void {
		// 带 id 的结算只回应一条 prompt。会话可能还在处理其它任务或后台回执。
		if (event.kind === "settled" && typeof event.id === "string") return;
		const now = Date.now();
		const status = this.states.get(name) ?? { name, state: "idle" as MemberState, lastEventAt: now };

		switch (event.kind) {
			case "agent_start":
				this.activeSessions.add(name);
				this.recordActivity(status, now);
				break;
			case "text_delta": {
				this.recordActivity(status, now);
				const delta = String(event.text ?? "");
				if (delta) {
					appendPreview(status, delta);
					appendFocusText(status, delta);
				}
				break;
			}
			case "request_start":
				this.streaming.add(name);
				this.recordActivity(status, now);
				break;
			case "request_end": {
				this.streaming.delete(name);
				status.lastEventAt = now;
				break;
			}
			case "tool_start": {
				const running = (this.activeTools.get(name) ?? 0) + 1;
				this.activeTools.set(name, running);
				finishFocusLine(status);
				// 内存里存人话（面板/聚焦窗口要看「在跑什么」）；
				// 落盘与注入只留工具名（见 toolNameOnly 的注释：参数可能是密钥）。
				const tool = String(event.tool ?? "?");
				status.currentTool = describeTool(tool, event.args);
				status.currentToolName = toolNameOnly(tool);
				appendFocusText(status, `$ ${status.currentTool}\n`);
				// 工具执行时保留预览，下一段输出与上一段留一个空格。
				if (status.preview) appendPreview(status, " ");
				this.recordActivity(status, now);
				break;
			}
			case "tool_end": {
				const running = Math.max(0, (this.activeTools.get(name) ?? 1) - 1);
				this.activeTools.set(name, running);
				if (running === 0) {
					delete status.currentTool;
					delete status.currentToolName;
				}
				status.lastEventAt = now;
				// 瞬态工具结束只在面板和磁盘状态反映，不递增 revision，避免打断 boss 的 prompt cache。
				break;
			}
			case "waiting":
				finishFocusLine(status);
				status.state = "waiting";
				status.lastEventAt = now;
				delete status.currentTool;
				delete status.currentToolName;
				this.activeTools.set(name, 0);
				this.streaming.delete(name);
				this.revision += 1;
				break;
			case "agent_end":
			case "settled": {
				finishFocusLine(status);
				if (event.kind === "settled") {
					this.revision += 1;
					status.state = "idle";
					status.lastEventAt = now;
					this.settleRunSegment(status, now, false);
					delete status.currentTool;
					delete status.currentToolName;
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
		// 吐字时**不落盘**：一个 token 一次 writeFileSync 会卡住整个前台。
		// 工具起落等状态事件才写，面板读内存里的最新内容。
		// 落盘走 redactStatus：只留工具名、去掉模型原文（报告 M13）。
		if (event.kind !== "text_delta") this.persist(redactStatus(status));
		this.onChange();
	}

	/** 一条任务完成。后台回执仍在运行时，保留会话的活动状态。 */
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
			status.state = "idle";
			status.lastEventAt = now;
			this.settleRunSegment(status, now, false);
			delete status.currentTool;
			delete status.currentToolName;
			this.activeTools.set(name, 0);
			this.activeSessions.delete(name);
			this.streaming.delete(name);
		}
		this.flush(status);
	}

	/** 标记死亡（rack 崩了、进程没了）。 */
	markDead(name: string): void {
		const now = Date.now();
		const status = this.states.get(name) ?? { name, state: "dead" as MemberState, lastEventAt: now };
		finishFocusLine(status);
		this.settleRunSegment(status, now, true);
		status.state = "dead";
		status.note = NOTE_DEAD;
		status.lastEventAt = now;
		this.activeTools.set(name, 0);
		this.activeSessions.delete(name);
		this.streaming.delete(name);
		this.flush(status);
	}

	/** 标记成员已暂停（保留 taskId 与已跑时长供恢复续计，不触发卡死告警；空闲成员不调用此方法）。 */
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
		if (taskId) status.taskId = taskId;
		this.settleRunSegment(status, now, true);
		delete status.currentTool;
		delete status.currentToolName;
		this.activeTools.set(name, 0);
		this.activeSessions.delete(name);
		this.streaming.delete(name);
		this.stuckWarned.delete(name);
		this.flush(status);
		return status;
	}

	/**
	 * 确保这个人有条目，没有就补一条 `idle`；已经有就原样返回，一个字段都不改。
	 *
	 * 为什么需要它：`fire()` 走 `drop()` 把条目删干净，而 `loadExisting()` 只在
	 * `start()` 跑。于是「开除再招回来」的人、以及
	 * `recall()` 召回的人，`markAlive()` 里 `if (!status) return;` 会静默空转，
	 * 面板上永远没有他（`lines()` 又用 `status?.state ?? "idle"` 兜底，看着像没事）。
	 *
	 * 不能用 `begin()` 代替：它硬编码 `state: "running"` + `runStartedAt`，刚入册的人会
	 * 显示成「正在干活」，120s 后还被 `tick()` 判成卡死、重启后变 interrupted。
	 */
	ensureIdle(name: string): MemberStatus {
		const current = this.states.get(name);
		if (current) return current;
		const status: MemberStatus = { name, state: "idle", lastEventAt: Date.now() };
		this.flush(status);
		return status;
	}

	/** 恢复（重拉成功）。 */
	markAlive(name: string): void {
		const status = this.states.get(name);
		if (!status) return;
		if (status.state === "dead") status.state = "idle";
		delete status.note;
		status.lastEventAt = Date.now();
		this.flush(status);
	}

	/**
	 * 判定卡死。每 5s 一次；同一轮里只告警一次。
	 * 返回本次新判定为 stuck 的成员，便于调用方立刻推给 boss。
	 */
	tick(now = Date.now()): MemberStatus[] {
		const freshlyStuck: MemberStatus[] = [];
		for (const status of this.states.values()) {
			if (status.state !== "running") continue;
			if ((this.activeTools.get(status.name) ?? 0) > 0) continue; // 工具在跑，不判
			if (this.streaming.has(status.name)) continue; // 模型请求还开着：慢流不是卡死
			if (now - status.lastEventAt <= this.config.stallTimeoutMs) continue;
			if (this.stuckWarned.has(status.name)) continue;

			const silentSeconds = Math.round((now - status.lastEventAt) / 1000);
			status.state = "stuck";
			status.note = `no tokens or tools for ${silentSeconds}s`;
			this.stuckWarned.add(status.name);
			// 这一步在 5 秒定时器里跑：写不进去只能丢，抛出就是无人接的未知异常。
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

	/** 当前活跃工具数（测试用）。 */
	activeToolCount(name: string): number {
		return this.activeTools.get(name) ?? 0;
	}

}
