import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { withPathLock } from "../project/lock.ts";
import type { TaskOutcome } from "../rack/host.ts";

/** 生成唯一的任务 ID。 */
export function makeTaskId(): string {
	const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
	return `t-${stamp}-${randomBytes(6).toString("hex")}`;
}

export const BOARD_UNCHANGED_MARKER = "（共享黑板无变更，沿用本会话前文）";
export const NOTES_UNCHANGED_MARKER = "（交接笔记无变更，沿用本会话前文）";
export const FACTS_UNCHANGED_MARKER = "（共享事实无变更，沿用本会话前文）";
export const MAX_NOTES_CHARS = 8_000;

/**
 * 前段末尾若只剩高位代理（其低位已被切掉）就丢一位，避免拼出半个 emoji。
 * 供 head+tail 复合裁剪与 `clipText` 共用，保证注入到提示词里的文本始终合法。
 */
export function trimHighSurrogateTail(text: string): string {
	const last = text.length > 0 ? text.charCodeAt(text.length - 1) : 0;
	// 0xd800～0xdbff 是高位代理：它后面那一半已被切掉，这个孤半必须丢弃。
	return last >= 0xd800 && last <= 0xdbff ? text.slice(0, -1) : text;
}

/** 后段首位若是低位代理（其高位已在前段被切掉）就丢一位，避免后段以半个 emoji 开头。 */
export function trimLowSurrogateHead(text: string): string {
	const first = text.length > 0 ? text.charCodeAt(0) : 0;
	// 0xdc00～0xdfff 是低位代理：它前面那一半已被切掉，这个孤半必须丢弃。
	return first >= 0xdc00 && first <= 0xdfff ? text.slice(1) : text;
}

/**
 * 把单行文本裁到 `budget` 个字符以内（默认含末尾省略号）。
 *
 * 切点落在代理对（emoji 等补充平面字符的高低位）中间时退一位再补省略号，
 * 保证输出仍是合法字符串，不会把半个代理项带到提示词里；长度始终不超原预算。
 * 调用方自己会补「…（详见 …）」提示行时，传 `suffix: ""` 只裁不补，仍按 `budget` 计长。
 */
export function clipText(text: string, budget: number, suffix = "…"): string {
	const limit = Math.max(1, budget);
	if (text.length <= limit) return text;
	// 预算按 suffix 的实际长度预留：`suffix: ""` 时不该白丢一格，省略号仍占 1 格。
	const keep = Math.max(0, limit - suffix.length);
	return `${trimHighSurrogateTail(text.slice(0, keep))}${suffix}`;
}

/** 生成内容指纹，用于跨任务去重注入。 */
export function contentFingerprint(text: string | undefined): string {
	const trimmed = text?.trim() ?? "";
	if (!trimmed) return "";
	return createHash("sha256").update(trimmed).digest("hex").slice(0, 16);
}

/** 成员会话内已注入快照的指纹记录（按代次隔离）。 */
export interface SnapshotMemory {
	generation: number;
	board?: string;
	notes?: string;
	facts?: string;
}

/**
 * 按成员历史快照决定本次注入是给完整块还是紧凑无变更占位，避免复用会话越跑越肿。
 * 返回拼装后的任务正文与最新指纹（调用方在任务真正投递完成后提交，避免失败丢上下文）。
 */
export function composeMemberContext(input: {
	board: string;
	notes: string | undefined;
	facts: string;
	task: string;
	generation: number;
	previous?: SnapshotMemory;
}): { text: string; next: SnapshotMemory } {
	const prev = input.previous?.generation === input.generation ? input.previous : undefined;
	const boardFp = contentFingerprint(input.board);
	const notesFp = contentFingerprint(input.notes);
	const factsFp = contentFingerprint(input.facts);

	const boardBody = !boardFp ? "" : prev?.board === boardFp ? BOARD_UNCHANGED_MARKER : input.board;
	const notesBody = !notesFp ? undefined : prev?.notes === notesFp ? NOTES_UNCHANGED_MARKER : input.notes;
	const factsBody = !factsFp ? "" : prev?.facts === factsFp ? FACTS_UNCHANGED_MARKER : input.facts;

	const text = withBoard(boardBody, withNotes(notesBody, withFacts(factsBody, input.task)));
	const next: SnapshotMemory = {
		generation: input.generation,
		...(boardFp ? { board: boardFp } : {}),
		...(notesFp ? { notes: notesFp } : {}),
		...(factsFp ? { facts: factsFp } : {}),
	};
	return { text, next };
}

/** 单条笔记自身超过上限时的中间省略标记（保留头部与落款，不静默丢掉任何一端）。 */
const NOTE_CLIP_MARKER = "\n…（本条笔记过长，中间已省略）…\n";

/** 把一条笔记裁到 `budget` 字符内：留头部（署名/标题）与尾部（落款/最新结论），中间省略。 */
function clipNoteEntry(entry: string, budget: number): string {
	if (entry.length <= budget) return entry;
	// 预算连标记都放不下时只能从头硬切，但绝不返回超预算内容。
	if (budget <= NOTE_CLIP_MARKER.length + 2) return trimHighSurrogateTail(entry.slice(0, Math.max(0, budget)));
	const rest = budget - NOTE_CLIP_MARKER.length;
	const head = Math.ceil(rest / 2);
	// 两段各自的切点都可能落在代理对中间：前段丢孤立高位、后段丢孤立低位，预算与标记不改。
	return `${trimHighSurrogateTail(entry.slice(0, head))}${NOTE_CLIP_MARKER}${trimLowSurrogateHead(entry.slice(-(rest - head)))}`;
}

/** 交接笔记的路径锁名：`writeNotes` 与 `appendBoundedNote` 共用同一把锁，避免读改写互相覆盖。 */
export function notesLockName(filePath: string): string {
	return `notes-${basename(filePath)}.sqlite`;
}

/** 原子写一份笔记（tmp + rename）：写到一半失败也不会截断已有内容。 */
export function writeNoteFile(filePath: string, content: string): void {
	mkdirSync(dirname(filePath), { recursive: true });
	const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	writeFileSync(tmp, content, "utf8");
	renameSync(tmp, filePath);
}

/**
 * 追加交接笔记并按总字符上限保留最新条目，防止长驻成员的 `notes/<name>.md` 无限膨胀。
 *
 * `locksDir` 传了就会在路径锁内完成「读改写」；生产调用方（`writeNotes`）必须传同一个
 * `paths.locks`，两条写入路径共用 `notesLockName(filePath)` 那把锁。
 */
export function appendBoundedNote(filePath: string, entry: string, maxChars = MAX_NOTES_CHARS, locksDir?: string): void {
	const write = (): void => {
		const sep = "\n\n---\n\n";
		const notice = "（早期交接笔记已按上限裁剪）";
		const existing = existsSync(filePath) ? readFileSync(filePath, "utf8").trim() : "";
		const existingParts = existing
			? existing.split(/\n\n---\n\n/).map((part) => part.trim()).filter((part) => part && part !== notice)
			: [];
		// 单条自身就放不下时先裁它自己（保留头尾），别把署名/开头整段静默丢掉（R-09）。
		const trimmedEntry = entry.trim();
		const newest = maxChars > 0 && trimmedEntry.length > maxChars - 1
			? clipNoteEntry(trimmedEntry, maxChars - 1)
			: trimmedEntry;
		const parts = [...existingParts, newest].filter(Boolean);
		const last = parts.length - 1;

		// 从尾部线性回卷，只累加长度不拼接：返回能装下 parts[start..] 的最早下标，
		// parts.length 表示连最新一条也放不下（预算 headLen 为提示头占用）。
		const fitFromTail = (headLen: number): number => {
			let start = parts.length;
			let suffix = 0;
			for (let i = last; i >= 0; i -= 1) {
				suffix += parts[i]!.length + (i < last ? sep.length : 0);
				if (headLen + suffix + 1 > maxChars) break;
				start = i;
			}
			return start;
		};

		let start = parts.length;
		let withNotice = false;
		if (maxChars > 1 && parts.length > 0) {
			start = fitFromTail(0);
			if (start > 0) {
				// 真的装不下：提示头先吃预算，再取尾部连续条目；连提示头都放不下就退化为不写提示头。
				start = fitFromTail(notice.length + sep.length);
				withNotice = start < parts.length;
				if (start === parts.length) start = fitFromTail(0);
			}
		}
		const body = start < parts.length ? parts.slice(start).join(sep) : "";
		const finalText = body ? `${withNotice ? notice + sep : ""}${body}\n` : "";
		writeNoteFile(filePath, finalText);
	};
	if (locksDir) withPathLock({ locks: locksDir }, notesLockName(filePath), write);
	else write();
}

/**
 * 把交接笔记拼在任务前面（报告 M11）。
 *
 * 笔记是主管写给这个成员的「这块地之前踩过什么坑」，比黑板更持久；
 * 以前只落盘，成员永远看不到，等于白记。
 */
export function withNotes(notes: string | undefined, task: string): string {
	const trimmed = notes?.trim();
	if (!trimmed) return task;
	return `<steward-notes>\n${trimmed}\n</steward-notes>\n\n${task}`;
}

/** 黑板全队可见，每次派活时读取最新内容。 */
export function withBoard(board: string, task: string): string {
	const trimmed = board.trim();
	if (!trimmed) return task;
	return `<steward-board>\n${trimmed}\n</steward-board>\n\n${task}`;
}

/** 近期已完成任务的共享事实，派活时自动附带，减少重复发现与人工转述。 */
export function withFacts(facts: string, task: string): string {
	const trimmed = facts.trim();
	if (!trimmed) return task;
	return `<steward-facts>\n${trimmed}\n</steward-facts>\n\n${task}`;
}

/**
 * 任务报告的 Markdown。导出是为了可测（报告 H4：三态必须在文件里体现）。
 */
export function renderReport(input: {
	taskId: string;
	member: string;
	task: string;
	reply: string;
	error?: string;
	startedAt: number;
	finishedAt: number;
	sessionFile: string;
	/** boss 自己动手的次数（报告里记一笔）。 */
	selfEdits: number;
	/** 三态结局（报告 H4）：done 有正文 / unknown 跑完没说话 / failed 报错或超时。 */
	outcome: TaskOutcome;
	/**
	 * 正式交付正文（`report(done)` 提交的）；纯失败不传。
	 *
	 * 回合末尾的失败只是同一轮的运行状态，不能把成员已交的交付物一起吞掉；
	 * 但也不能把「纯失败回合的零碎输出」当正文，所以只有正式交付过的才走保留分支。
	 */
	delivery?: string;
	cleanupWarning?: string;
	/** 结单归档时的个人执行计划 Markdown。 */
	planMarkdown?: string;
}): string {
	const seconds = ((input.finishedAt - input.startedAt) / 1000).toFixed(1);
	// `## Result` 只放正文：正式交付过正文的失败保留交付物，诊断挪进既有 `## Warnings` 段；
	// 纯失败（没交过正文）保持旧的 `error:` 单段形态，不新增段名。
	const failedBody = input.outcome.error ?? input.error ?? "unknown failure";
	const kept = input.delivery?.trim();
	const result = input.outcome.status === "failed"
		? (kept ?? `error: ${failedBody}`)
		: input.reply.trim() || "(这一轮没有任何正文输出：status=unknown)";
	const warnings = [
		input.outcome.status === "failed" && kept ? `error: ${failedBody}` : "",
		input.cleanupWarning ?? "",
	].filter((part) => part.trim().length > 0).join("\n\n");
	return [
		`# ${input.taskId}`,
		"",
		`- member: ${input.member}`,
		`- started: ${new Date(input.startedAt).toISOString()}`,
		`- finished: ${new Date(input.finishedAt).toISOString()} (${seconds}s)`,
		`- session: ${input.sessionFile}`,
		`- status: ${input.outcome.status}`,
		`- boss 亲自动手: ${input.selfEdits} 次`,
		"",
		"## Task",
		"",
		input.task,
		"",
		...(input.planMarkdown?.trim() ? ["## Plan", "", input.planMarkdown.trim(), ""] : []),
		"## Result",
		"",
		result,
		"",
		...(warnings ? ["## Warnings", "", warnings, ""] : []),
	].join("\n");
}

const KEY_HEADING_RE = /^#{1,3}\s+\S/;
const KEY_ZH_RE = /^(?:结论|总结|摘要|改动|改动文件|修改|变更|验证|测试|结果|未决|未决假设|假设|风险|阻塞|注意事项|下一步)\s*[:：]/;
const KEY_EN_RE = /^(?:summary|conclusion|results?|changes|changed\s+files|modified|files|verification|verified|tests?|risks?|assumptions?|blockers?|next\s+steps?)\s*:/i;

function isKeySummaryLine(rawLine: string): boolean {
	const trimmed = rawLine.trim();
	if (!trimmed) return false;
	if (KEY_HEADING_RE.test(trimmed)) return true;
	// 剥离列表项前缀（- / * / 1.）与包裹标签的 Markdown 粗斜体（**结论**： / **Summary:**）。
	const stripped = trimmed
		.replace(/^(?:[-*+]\s+|\d+\.\s+)/, "")
		.replace(/^(?:\*\*|__|[*_])([^*_]+?)(?:\*\*|__|[*_])/, "$1")
		.trim();
	return KEY_ZH_RE.test(stripped) || KEY_EN_RE.test(stripped);
}

/**
 * 抽取紧凑的回执摘要：短答复或失败报错直接返回；长答复优先抽取结构化要点（兼容中英文与 Markdown 粗体），
 * 超出上限时截断并指向 `reports/<taskId>.md`，避免长输出撑爆上级上下文。
 */
export function summarizeReceipt(
	reply: string,
	error: string | undefined,
	taskId: string,
	reportFileName: string,
	limit = 600,
): string {
	if (error) {
		const raw = `[task ${taskId} failed] ${error.trim()}`;
		return raw.length <= limit ? raw : `${clipText(raw, limit)}（详见 ${reportFileName}）`;
	}
	const trimmed = reply.trim();
	if (!trimmed) return `(无正文输出，详见 ${reportFileName})`;
	if (trimmed.length <= limit) return trimmed;

	const lines = trimmed.split(/\r?\n/);
	const picked = lines.filter((line) => isKeySummaryLine(line));
	const source = picked.length >= 2 ? picked.join("\n") : trimmed;
	if (source.length <= limit) {
		return `${source}\n…（完整正文见 ${reportFileName}）`;
	}
	return `${clipText(source, limit, "").trimEnd()}\n…（已摘要，完整正文见 ${reportFileName}）`;
}
