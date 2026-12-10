import { visibleWidth } from "@earendil-works/pi-tui";
import { type BilingualText, pickLang, type StewardLanguage } from "../i18n/index.js";
import { clipDisplay } from "../workflow/status.js";
import { sanitizeCellText } from "./view/canvas.js";

/** 错误摘要最大显示列数：够看清原因，又不会把整行挤爆。 */
const MAX_ERROR_COLS = 200;

/** 拿不到任何文本（非字符串、空消息）时的固定兜底文案。 */
const UNKNOWN_ERROR: BilingualText = { en: "unknown error", zh: "未知错误" };

/**
 * 把异常消息拆成「首个有效行」：先按换行取首行，再跳过 `at ` 开的堆栈帧。
 *
 * 顺序很关键：`sanitizeCellText` 会把换行抹成空格（`replaceControlCharacters`），
 * 若先消毒再按换行切，多行堆栈就粘成一行混进摘要，所以这里必须先切行。
 */
function firstLine(text: string): string {
	for (const raw of text.replace(/\r\n?/g, "\n").split("\n")) {
		const line = raw.trim();
		if (line && !/^at\s/.test(line)) return line;
	}
	return "";
}

/**
 * 把视图读取异常压成一行可读摘要：只留首行原因，剥掉堆栈。
 *
 * TUI 渲染在 pi-tui 的定时回调里执行，任何异常冒出去都会触发宿主 uncaughtException 退出，
 * 因此错误行必须自包含且可展示；同时保留原始 message（含路径）供排障，不做脱敏。
 *
 * `lang` 默认 `en`（与 `DEFAULT_CONFIG.language` 同口径）：未配置语言的线上路径也必须出英文；
 * 现有调用方（`view/view.ts` 的错误屏、`cost/controller.ts`、`ui.ts` 的失败条）均已显式传 `config.language`。
 */
export function summarizeTuiError(error: unknown, maxCols = MAX_ERROR_COLS, lang: StewardLanguage = "en"): string {
	// 非字符串一律走固定文案：`JSON.stringify(undefined)` 得到 undefined，
	// 对象也可能序列化出多行或直接抛错，都不适合塞进渲染路径。
	let head = "";
	if (error instanceof Error) {
		head = firstLine(`${error.name}: ${error.message}`);
	} else if (typeof error === "string") {
		head = firstLine(error);
	}
	// 消毒可能把制表符等控制字符换成空格，裁宽前再压一遍空白。
	head = sanitizeCellText(head).replace(/\s+/g, " ").trim();
	if (!head) return pickLang(lang, UNKNOWN_ERROR);
	// `clipDisplay` 是纯文本宽感知裁剪（自带省略号），不会像 `truncateToWidth` 那样补 ANSI reset。
	return clipDisplay(head, maxCols);
}

/**
 * 生成整屏可读错误画面：标题居中，下一行给出原因摘要（按终端宽度截断）。
 *
 * 与 `view.ts` 的 `emptyScreen` 同构：行数固定等于终端高度，避免宿主 overlay 抖动。
 */
export function errorScreenLines(width: number, height: number, title: string, detail?: string): string[] {
	const w = Math.max(1, Math.floor(width));
	const h = Math.max(1, Math.floor(height));
	const out = new Array<string>(h).fill(" ".repeat(w));
	const place = (row: number, text: string): void => {
		if (row < 0 || row >= h) return;
		const clean = sanitizeCellText(text).replace(/\r?\n/g, " ");
		const clipped = clipDisplay(clean, w);
		const pad = Math.max(0, Math.floor((w - visibleWidth(clipped)) / 2));
		out[row] = " ".repeat(pad) + clipped;
	};
	const mid = Math.floor(h / 2);
	place(mid - (detail ? 1 : 0), title);
	if (detail) place(mid, detail);
	return out;
}
