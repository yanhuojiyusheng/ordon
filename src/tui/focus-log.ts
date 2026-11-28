import { replaceControlCharacters, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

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

/** 按终端显示宽度折行，保留原始空行与缩进。 */
export function wrapDisplay(text: string, width: number): string[] {
	const limit = Math.max(1, width);
	const out: string[] = [];
	for (const para of stripTerminalSequences(text).split(/\r\n|\r|\n/)) {
		const printable = replaceControlCharacters(para.replaceAll("\t", "    "));
		if (visibleWidth(printable) <= limit) {
			out.push(printable);
			continue;
		}
		let line = "";
		let used = 0;
		for (const { segment } of graphemes.segment(printable)) {
			const cells = visibleWidth(segment);
			if (used + cells > limit && line) {
				out.push(line);
				line = "";
				used = 0;
			}
			line += segment;
			used += cells;
		}
		out.push(line);
	}
	return out;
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
 * @param log  已完成的原始文本行，新的在后面
 * @param live 正在写的原始文本行，落在最后一行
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
	const tail = live ?? "";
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
