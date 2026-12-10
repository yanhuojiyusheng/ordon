/**
 * 全局崩溃日志（默认 `~/.pi/steward/logs/crash.log`）。
 *
 * 运行时依赖只有 `node:*` 与同样 strip-types 安全的 `lock.ts`、`workflow/report.ts`：这两个模块用 `.ts` 后缀导入，
 * 让 `src/rack/rack.ts` 在 Node `--experimental-strip-types` 直跑时也能解析；
 * `tsc` 侧由 `rewriteRelativeImportExtensions` 改写成 `.js`。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { clipText, redactCommandSecrets, trimHighSurrogateTail, trimLowSurrogateHead } from "../workflow/report.ts";
import { pickLang, type StewardLanguage } from "../i18n/index.ts";
import { tryFileLock } from "./lock.ts";

/** 单份崩溃日志上限（默认 2 MiB）；超出后轮转为 `crash.log.1`，最多保留两份。 */
export const DEFAULT_MAX_CRASH_LOG_BYTES = 2 * 1024 * 1024;
/** 单条日志附带 detail（stderr / stack）的最大字符数。 */
export const DEFAULT_MAX_DETAIL_CHARS = 16 * 1024;
/** 传回前台/面板的摘要错误首行最大字符数。 */
const MAX_HEADLINE_CHARS = 180;

export interface CrashLogEntry {
	/** 事件来源标识，如 `rack-exit` / `rack-uncaught` / `rack-respawn-exhausted` / `runtime`。 */
	source: string;
	/** 简短一句话摘要。 */
	summary: string;
	/** 所属项目目录（如有）。 */
	cwd?: string;
	/** rack 实例名（如有）。 */
	rack?: string;
	/** 受影响的成员列表（如有）。 */
	members?: readonly string[];
	/** 子进程退出码（如有）。 */
	exitCode?: number | null;
	/** 子进程终止信号（如有）。 */
	signal?: NodeJS.Signals | null;
	/** 原始 stderr 或附加上下文。 */
	detail?: string;
	/** 捕获到的异常对象（自动提取 stack / message）。 */
	error?: unknown;
	/** 界面语言：决定头尾裁剪省略标记的语种，未传时按 en。 */
	lang?: StewardLanguage;
}

/**
 * 全局崩溃日志路径（默认 `~/.pi/steward/logs/crash.log`）。
 * 支持通过 `PI_STEWARD_CRASH_LOG` 覆盖路径；设为空串或 `"none"` 禁用写入（单测隔离用）。
 */
export function globalCrashLogPath(): string | undefined {
	const override = process.env.PI_STEWARD_CRASH_LOG;
	if (override !== undefined) {
		const trimmed = override.trim();
		if (!trimmed || trimmed.toLowerCase() === "none") return undefined;
		return trimmed;
	}
	return join(homedir(), ".pi/steward", "logs", "crash.log");
}

/** 把任意异常整理成可落盘的堆栈文本。 */
export function formatErrorDetail(error: unknown): string {
	if (error instanceof Error) {
		return error.stack?.trim() || `${error.name}: ${error.message}`;
	}
	if (typeof error === "string") return error.trim();
	try {
		return JSON.stringify(error);
	} catch {
		return String(error);
	}
}

/**
 * 从子进程 `stderr` 中抽取最关键的一行报错，用于拼进任务失败回执与状态摘要。
 *
 * 优先匹配 JS/Node 常见异常头（如 `SyntaxError [ERR_...]: ...`、`TypeError: ...`、`Error: ...`），
 * 找不到再回退到首个非空且非纯栈帧/脱字符号的行。
 *
 * 出口即脱敏：headline 会被拼进崩溃 summary → `failAll(reason)` → 任务失败正文与报告 `error` 段（两个永久落盘面），
 * stderr 里夹带的 `Authorization: Bearer …` / `api_key=…` 必须在源头就盖掉；上下文与真实错误原因逐字保留。
 */
export function extractErrorHeadline(stderr: string): string | undefined {
	const lines = stderr
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	if (lines.length === 0) return undefined;

	const errorPattern = /\b(SyntaxError|TypeError|ReferenceError|RangeError|URIError|EvalError|AggregateError|Error)\b(?:\s*\[[^\]]+\])?:|ERR_[A-Z0-9_]+|FATAL ERROR/i;
	const matched = lines.find((line) => errorPattern.test(line));
	const chosen = matched ?? lines.find((line) => !/^at\s+/.test(line) && !/^[~^]+$/.test(line) && !/^Node\.js\s+v/i.test(line)) ?? lines[0]!;
	return clipText(redactCommandSecrets(chosen), MAX_HEADLINE_CHARS);
}

function clipDetail(text: string, lang?: StewardLanguage): string {
	if (text.length <= DEFAULT_MAX_DETAIL_CHARS) return text;
	const headLen = 4096;
	const tailLen = DEFAULT_MAX_DETAIL_CHARS - headLen - 64;
	// 头尾两段切点都可能劈代理对：首段丢孤立高位，尾段丢孤立低位，预算与省略标记不变。
	const head = trimHighSurrogateTail(text.slice(0, headLen));
	const tail = trimLowSurrogateHead(text.slice(text.length - tailLen));
	// 两段都裁时各少保一位，省略数按实际保留长度回算，避免少报。
	const omitted = text.length - head.length - tail.length;
	const marker = pickLang(lang, {
		en: `... [${omitted} chars omitted] ...`,
		zh: `... [省略 ${omitted} 字符] ...`,
	});
	return `${head}\n${marker}\n${tail}`;
}

/**
 * 落盘前统一过 M13 脱敏（复用 `workflow/report.ts` 的规则集，不另造平行实现）。
 *
 * 崩溃日志是全项目唯一的「跨会话永久落盘」错诊通道：`detail` 是子进程 stderr 原文，
 * `summary`/`error` 常带 spawn/请求失败的原因串，三者都可能夹着 `Authorization: Bearer …`、
 * `api_key=…`、`--password …`。只遮蔽凭据值本身：错误原因与栈帧原样保留，便于定位。
 */
function redact(text: string): string {
	return redactCommandSecrets(text);
}

function formatBlock(entry: CrashLogEntry): string {
	const header = `===== ${new Date().toISOString()} [${entry.source}] pid=${process.pid} =====`;
	const meta: string[] = [];
	if (entry.cwd) meta.push(`cwd: ${entry.cwd}`);
	if (entry.rack) meta.push(`rack: ${entry.rack}`);
	if (entry.members && entry.members.length > 0) meta.push(`members: ${entry.members.join(", ")}`);
	if (entry.exitCode !== undefined || entry.signal !== undefined) {
		meta.push(`exit: code=${entry.exitCode ?? "null"} signal=${entry.signal ?? "null"}`);
	}
	meta.push(`summary: ${redact(entry.summary)}`);

	const detailParts: string[] = [];
	const detailText = entry.detail?.trim() ? redact(entry.detail.trim()) : "";
	if (detailText) detailParts.push(detailText);
	if (entry.error !== undefined) {
		const errText = redact(formatErrorDetail(entry.error));
		if (errText && !detailText.includes(errText)) detailParts.push(errText);
	}

	const lines = [header, ...meta];
	if (detailParts.length > 0) {
		lines.push("--- detail ---", clipDetail(detailParts.join("\n\n"), entry.lang));
	}
	lines.push("");
	return `${lines.join("\n")}\n`;
}

/**
 * 追加写入一条崩溃日志。
 *
 * 轮转的 stat/rename 与追加写入整段抢同一把短锁（`<file>.lock`，见 `tryFileLock`）：
 * 否则两个进程交错时，后到的 rename 会覆盖先到者刚写好的 `.1`，把更早的历史备份
 * 整段丢掉。锁忙（`tryFileLock` 返回 `undefined`）时退化为不轮转、直接追加当前这
 * 一条：宁可让主文件多涨一轮，也不能丢本条。写入失败静默吞掉（绝不抛出，避免引发
 * 二次崩溃）；成功时返回写入的日志路径。
 */
export function appendCrashLog(
	entry: CrashLogEntry,
	opts: { path?: string; maxBytes?: number } = {},
): string | undefined {
	const file = opts.path ?? globalCrashLogPath();
	if (!file) return undefined;
	const maxBytes = opts.maxBytes ?? DEFAULT_MAX_CRASH_LOG_BYTES;
	try {
		mkdirSync(dirname(file), { recursive: true });
		const block = formatBlock(entry);
		// 轮转只在持锁时做：锁不可用（被占 / 路径损坏）时无法与其它进程互斥，
		// 退化路径一律只追加不轮转，宁可主文件多涨一轮，也不覆盖 `.1` 历史或丢本条日志。
		const appendOnly = (): void => {
			appendFileSync(file, block, "utf8");
		};
		const rotateThenAppend = (): void => {
			if (existsSync(file)) {
				try {
					if (statSync(file).size >= maxBytes) {
						renameSync(file, `${file}.1`);
					}
				} catch {
					// 轮转失败不阻断追加写入。
				}
			}
			appendOnly();
		};
		// `entered` 记「进过锁回调」，`wrote` 记「真的写完了一条」：两者分开，
		// 回调内追加失败时不得把未落盘当成功（基线同输入返回 undefined）。
		let entered = false;
		let wrote = false;
		try {
			const locked = tryFileLock(`${file}.lock`, () => {
				entered = true;
				rotateThenAppend();
				wrote = true;
				return true;
			});
			// 锁忙时回调未执行，降级为只追加（不轮转），成功后按实际结果返回。
			if (locked === undefined && !entered) {
				appendOnly();
				wrote = true;
			}
		} catch {
			// 锁路径本身不可用（目录、残留非 sqlite 内容、文件系统不支持锁）且回调未执行：
			// 降级为无锁追加，绝不因为拿不到锁而丢掉这条日志。
			if (!entered) {
				appendOnly();
				wrote = true;
			}
			// 进过回调却抛错：走下面统一返回 undefined，与基线一致，不补偿、不重写。
		}
		return wrote ? file : undefined;
	} catch {
		return undefined;
	}
}

/** 读取全局崩溃日志末尾 N 行，供 `/steward logs` 展示。 */
export function readCrashLogTail(
	maxLines = 60,
	pathOverride?: string,
): { path: string | undefined; text: string } {
	const file = pathOverride ?? globalCrashLogPath();
	if (!file) return { path: undefined, text: "" };
	if (!existsSync(file)) return { path: file, text: "" };
	try {
		const raw = readFileSync(file, "utf8").trimEnd();
		if (!raw) return { path: file, text: "" };
		const lines = raw.split(/\r?\n/);
		const tail = lines.slice(-Math.max(1, maxLines)).join("\n");
		return { path: file, text: tail };
	} catch {
		return { path: file, text: "" };
	}
}

/** 清空崩溃日志（含轮转备份 `.1`）。 */
export function clearCrashLog(pathOverride?: string): string | undefined {
	const file = pathOverride ?? globalCrashLogPath();
	if (!file) return undefined;
	let removed = false;
	for (const candidate of [file, `${file}.1`]) {
		try {
			if (existsSync(candidate)) {
				rmSync(candidate, { force: true });
				removed = true;
			}
		} catch {
			// 忽略单文件删除失败。
		}
	}
	return removed ? file : undefined;
}
