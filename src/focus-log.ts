/**
 * 聚焦窗口的行装配：把成员的输出折成「固定高度、向上卷」的几行。
 *
 * 为什么单独一个文件：这段是纯字符串逻辑，能被单测直接断言（不需要 TUI）。
 *
 * 为什么是「滚动」而不是每帧重排：面板高度一变，pi 的 alt-screen 就要整屏重算布局，
 * 屏幕上表现为闪一下。所以聚焦窗口**行数固定**，新内容从底部顶上来、顶部挤出去，
 * 被挤掉的行数折成第一行 `↑ N 行`，永远不多不少这么多行。
 */

/** 聚焦窗口正文占几行（不含头部与分隔线）。 */
export const FOCUS_WINDOW_ROWS = 8;

/** 成员输出日志最多留多少条（滚动窗口只看最后几行，留太多既占内存又没意义）。 */
export const FOCUS_LOG_MAX = 400;

/**
 * 按**显示宽度**折行：中文/全角算 2 格，英文算 1 格。
 *
 * 不能用 `text.length` 切——一个中文字从中间截断会变成乱码宽度，
 * 而面板是按列对齐的，错一格整行就歪。
 */
export function wrapDisplay(text: string, width: number): string[] {
	const limit = Math.max(1, width);
	const out: string[] = [];
	for (const para of text.split(/\r\n|\r|\n/)) {
		let line = "";
		let used = 0;
		for (const ch of para) {
			const w = charWidth(ch);
			if (used + w > limit && line) {
				out.push(line);
				line = "";
				used = 0;
			}
			line += ch;
			used += w;
		}
		out.push(line);
	}
	return out;
}

/** 单字符显示宽度：东亚宽字符 2 格，其余 1 格。 */
export function charWidth(ch: string): number {
	const code = ch.codePointAt(0) ?? 0;
	if (code < 0x1100) return 1;
	// 常见全角区段：CJK、假名、韩文、全角标点、emoji 大致分布。
	return /[\u1100-\u115f\u2e80-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ||
		code >= 0x1f300
		? 2
		: 1;
}

export interface FocusWindow {
	/** 恰好 `rows` 行；不足补空串（固定高度 ⇒ 不闪）。 */
	lines: string[];
	/** 被卷上去的行数；> 0 时调用方在第一行前显示 `↑ N 行`。 */
	hidden: number;
	/** 最后一行是否正在写（渲染时用正常亮度）。 */
	live: boolean;
}

/**
 * 装配聚焦窗口。
 *
 * @param log  已经说完的句子（新的在后面），每句会被折成多行
 * @param live 正在写的那一句（可能为空），永远落在最后一行
 * @param activity 兜底：一句都没说、正在跑工具时显示它（`$ bash git status`）。
 *                 没有兜底的话，成员闷头跑工具的那几分钟窗口全空，看着像坏了。
 * @param rows 窗口高度（固定）
 * @param width 正文可用宽度
 */
export function focusWindow(
	log: readonly string[],
	live: string | undefined,
	rows: number,
	width: number,
	activity?: string,
): FocusWindow {
	const body: string[] = [];
	for (const entry of log) {
		for (const line of wrapDisplay(entry, width)) body.push(line);
	}
	const tail = (live ?? "").trim();
	if (tail) for (const line of wrapDisplay(tail, width)) body.push(line);
	// 一个字都没说（只有工具在跑）：把当前动作铺进来，否则窗口全空。
	if (body.length === 0 && activity?.trim()) {
		for (const line of wrapDisplay(activity.trim(), width)) body.push(line);
	}
	const height = Math.max(1, rows);
	const hidden = Math.max(0, body.length - height);
	const visible = body.slice(-height);
	const pad = height - visible.length;
	const lines = [...Array.from({ length: pad }, () => ""), ...visible];
	return { lines, hidden, live: tail.length > 0 };
}
