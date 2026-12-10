import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { withPathLock } from "../project/lock.ts";
import { replaceFileAtomic } from "../project/atomic-file.ts";
import type { TaskOutcome, TimeoutDiagnostic } from "../rack/host.ts";

/** 生成唯一的任务 ID。 */
export function makeTaskId(): string {
	const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
	return `t-${stamp}-${randomBytes(6).toString("hex")}`;
}

export const BOARD_UNCHANGED_MARKER = "(shared board unchanged; reuse the earlier text in this session)";
export const NOTES_UNCHANGED_MARKER = "(handover notes unchanged; reuse the earlier text in this session)";
export const FACTS_UNCHANGED_MARKER = "(shared facts unchanged; reuse the earlier text in this session)";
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

const TIMEOUT_DETAIL_MAX = 240;
const WORKTREE_PNPM_ENV_PREFIX_RE = /^(?:export pnpm_config_verify_deps_before_run=false|\$env:pnpm_config_verify_deps_before_run = 'false')\r?\n/;
const SECRET_ASSIGN_RE =
	/(\b[A-Za-z0-9_.-]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|AUTH(?:ORIZATION)?|CREDENTIAL|COOKIE|SESSION_?ID)[A-Za-z0-9_.-]*\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s;|&]+)/gi;
const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
/**
 * 取值的敏感长选项：拆成「等号形」与「空格形」两条。
 *
 * 合成一条（`(?:=|\s+)` 后接任意非空 token）会被「无值敏感选项」吃掉下一个 flag：
 * `deploy --no-auth --api-key <密钥>` 里 `--no-auth` 把 `--api-key` 当成自己的值吞掉，
 * 替换后密钥反而原样留下。空格形因此额外要求「下一个 token 不是 flag」；等号形不受此限
 * （`--password=-x` 仍是值）。前导 `-` 是必要条件，散文里的「token 说明」不误伤；
 * `--region cn-north-1` 这类非敏感选项名不命中关键词，原样保留。
 */
const FLAG_NAME = "(?:TOKEN|SECRET|PASSWORD|PASSWD|API[-_]?KEY|PRIVATE[-_]?KEY|ACCESS[-_]?KEY|AUTH(?:ORIZATION)?|CREDENTIAL|COOKIE|SESSION[-_]?ID)";
const FLAG_SECRET_EQ_RE = new RegExp(`(\\s|^)(--?[A-Za-z0-9_.-]*${FLAG_NAME}[A-Za-z0-9_.-]*)[ \\t]*=[ \\t]*(?:"[^"]*"|'[^']*'|[^\\s;|&]+)`, "gi");
const FLAG_SECRET_SPACE_RE = new RegExp(`(\\s|^)(--?[A-Za-z0-9_.-]*${FLAG_NAME}[A-Za-z0-9_.-]*)[ \\t]+(?:"[^"]*"|'[^']*'|(?!-)[^\\s;|&]+)`, "gi");
const KNOWN_TOKEN_RE = /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[po]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{16,})\b/g;
const URL_CRED_RE = /(\bhttps?:\/\/)([^/\s@:]+):([^/\s@]+)@/gi;

/** 遮蔽命令行或参数摘要里常见的密钥、令牌与 URL 凭据（保留普通路径与测试环境变量）。 */
export function redactCommandSecrets(text: string): string {
	return text
		.replace(SECRET_ASSIGN_RE, "$1[REDACTED]")
		.replace(FLAG_SECRET_EQ_RE, "$1$2=[REDACTED]")
		.replace(FLAG_SECRET_SPACE_RE, "$1$2=[REDACTED]")
		.replace(BEARER_RE, "$1 [REDACTED]")
		.replace(KNOWN_TOKEN_RE, "[REDACTED]")
		.replace(URL_CRED_RE, "$1[REDACTED]@");
}

function clipTimeoutDetail(text: string, maxChars = TIMEOUT_DETAIL_MAX): string {
	const collapsed = text.replace(/\s+/g, " ").trim();
	if (collapsed.length <= maxChars) return collapsed;
	const keep = Math.max(2, maxChars - 1);
	const headLen = Math.ceil(keep / 2);
	const tailLen = keep - headLen;
	return `${trimHighSurrogateTail(collapsed.slice(0, headLen))}…${trimLowSurrogateHead(collapsed.slice(-tailLen))}`;
}

/** 提取用于超时诊断的工具名与脱敏命令摘要（优先保留头尾，避免 `cd <worktree> && ...` 吃掉真实命令）。 */
export function describeToolForTimeout(tool: string, args: unknown): { toolName: string; toolSummary: string } {
	const toolName = tool.replace(/[^A-Za-z0-9_.-].*$/s, "").slice(0, 32) || "?";
	const rec = args && typeof args === "object" ? (args as Record<string, unknown>) : undefined;
	const pick = (...keys: string[]): string | undefined => {
		if (!rec) return undefined;
		for (const key of keys) {
			const val = rec[key];
			if (typeof val === "string" && val.trim()) return val;
		}
		return undefined;
	};
	let rawDetail: string | undefined;
	if (toolName === "bash" || toolName === "powershell") {
		const cmd = pick("command", "cmd");
		rawDetail = cmd ? cmd.replace(WORKTREE_PNPM_ENV_PREFIX_RE, "") : undefined;
	} else if (toolName === "read" || toolName === "write" || toolName === "edit" || toolName === "ls") {
		rawDetail = pick("path", "file");
	} else if (toolName === "grep" || toolName === "find") {
		const parts = [pick("pattern", "query"), pick("path")].filter(Boolean);
		rawDetail = parts.length > 0 ? parts.join(" @ ") : undefined;
	} else if (toolName === "codemode") {
		rawDetail = pick("code");
	} else {
		rawDetail = pick("command", "path", "taskId", "target", "action", "query", "url");
	}
	if (!rawDetail) return { toolName, toolSummary: toolName };
	const safe = clipTimeoutDetail(redactCommandSecrets(rawDetail));
	return { toolName, toolSummary: safe ? `${toolName}: ${safe}` : toolName };
}

/** 将超时现场渲染为一行给派活人与下轮成员看的明确诊断。 */
export function formatTimeoutDiagnostic(ctx: TimeoutDiagnostic): string {
	if (ctx.toolSummary) {
		if (ctx.toolActive) {
			const dur = ctx.toolRunningSeconds !== undefined ? `持续约 ${ctx.toolRunningSeconds}s 无响应` : `已超时 ${ctx.elapsedSeconds}s`;
			return `超时现场：卡在 ${ctx.toolSummary}（该工具${dur}；请先排查卡死原因或缩小范围，勿原样重跑同一命令）`;
		}
		return `超时现场：最后执行的工具为 ${ctx.toolSummary}（之后持续 ${ctx.elapsedSeconds}s 无新输出）`;
	}
	if (ctx.toolName) {
		return `超时现场：卡在工具 ${ctx.toolName}（持续 ${ctx.elapsedSeconds}s 无活动）`;
	}
	return `超时现场：当时未在执行工具（连续 ${ctx.elapsedSeconds}s 无模型输出或工具事件）`;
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
	replaceFileAtomic(tmp, filePath, (tmpPath) => {
		writeFileSync(tmpPath, content, "utf8");
	});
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
	// 纯失败（没交过正文）保持旧的 `error:` 单段形态，超时失败附一行脱敏现场。
	// 失败结算的报错原样属于「宿主侧口传」：`failAll(reason)` 里可能夹着未脱敏的 stderr headline，
	// 这里再盖一遍（幂等）：报告是永久落盘面，凭据值必须换掉，真实错误原因与栈帧不动。
	const failedBody = redactCommandSecrets(input.outcome.error ?? input.error ?? "unknown failure");
	const timeoutDetail = input.outcome.status === "failed" && input.outcome.timeoutContext
		? formatTimeoutDiagnostic(input.outcome.timeoutContext)
		: undefined;
	const kept = input.delivery?.trim();
	const result = input.outcome.status === "failed"
		? (kept ?? (timeoutDetail ? `error: ${failedBody}\n\n${timeoutDetail}` : `error: ${failedBody}`))
		: input.reply.trim() || "(no body output this turn: status=unknown)";
	const warnings = [
		input.outcome.status === "failed" && kept ? `error: ${failedBody}` : "",
		input.outcome.status === "failed" && kept && timeoutDetail ? timeoutDetail : "",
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
		`- boss self-edits: ${input.selfEdits}`,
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
const KEY_EN_RE = /^(?:summary|conclusion|results?|verdict|findings?|evidence|changes|changed\s+files|modified|files|verification|verified|tests?|risks?|assumptions?|plan|approach|open\s+questions?|blockers?|next\s+steps?)\s*:/i;

/**
 * 剥掉「键行」外层的 Markdown 装饰：列表前缀、粗斜体包裹与反引号。
 *
 * 交付模板把键写成 `` `Summary:` ``（行内代码包裹），旧实现只剥粗斜体，
 * 反引号留在键首导致 `KEY_*_RE` 端到端抽取整体 MISS（P2-f）。
 */
function stripKeyDecorations(line: string): string {
	return line
		.replace(/^(?:[-*+]\s+|\d+\.\s+)/, "")
		.replace(/^(?:\*\*|__|[*_])([^*_]+?)(?:\*\*|__|[*_])/, "$1")
		.replace(/`/g, "")
		.trim();
}

function isKeySummaryLine(rawLine: string): boolean {
	const trimmed = rawLine.trim();
	if (!trimmed) return false;
	if (KEY_HEADING_RE.test(trimmed)) return true;
	// 先剥列表项前缀（- / * / 1.）、粗斜体（**结论**： / **Summary:**）与反引号，再匹配中英双白名单。
	const stripped = stripKeyDecorations(trimmed);
	return KEY_ZH_RE.test(stripped) || KEY_EN_RE.test(stripped);
}

/** 在总上限内拼出「主文本 + 固定后缀」：后缀先占预算，主文本不再把回执顶出 limit。 */
function withReceiptSuffix(text: string, suffix: string, limit: number): string {
	const budget = limit - suffix.length;
	if (budget < 1) return clipText(`${text}${suffix}`, limit, "");
	return `${clipText(text, budget, "").trimEnd()}${suffix}`;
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
	timeoutDetail?: string,
): string {
	if (error) {
		const base = `[task ${taskId} failed] ${redactCommandSecrets(error.trim())}`;
		const raw = timeoutDetail ? `${base}\n${timeoutDetail}` : base;
		return raw.length <= limit ? raw : withReceiptSuffix(raw, ` (see ${reportFileName})`, limit);
	}
	const trimmed = reply.trim();
	if (!trimmed) return `(no body output; see ${reportFileName})`;
	if (trimmed.length <= limit) return trimmed;

	const lines = trimmed.split(/\r?\n/);
	const picked = lines.filter((line) => isKeySummaryLine(line));
	const source = picked.length >= 2 ? picked.join("\n") : trimmed;
	if (source.length <= limit) {
		return withReceiptSuffix(source, `\n… (full body in ${reportFileName})`, limit);
	}
	return withReceiptSuffix(source, `\n… (summarized; full body in ${reportFileName})`, limit);
}
