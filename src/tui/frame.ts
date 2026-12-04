/**
 * steward 面板的排版工具：按显示列把若干段带颜色的文字排成一行。
 *
 * 早先这里是整屏幕粗框（上沿 `┏ … ┓`、左右两条竖线、下沿 `┗ … ┛`），把聊天区、编辑器、
 * 成员面板全包进去。问题是它把 pi 自己的页脚（模式、模型、token 那一行）盖住了 ——
 * 用户失去的是「我现在在哪个模式、花了多少钱」这类全局信息，而边框本身不携带任何信息。
 * 现在只在编辑器上方保留一行状态条（以及挂在它上面的 boss 计划或聚焦日志），
 * 不带右侧竖线、不贴屏幕边缘，pi 的页脚照旧露出来。
 */

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

/** 一段带主题色的文字：`[颜色, 文字, 是否加粗]`。 */
export type Seg = readonly [color: string, text: string, bold?: boolean];

/** 给一段文字上色（主题拿不到某个颜色时应原样返回文字，不能抛）。 */
export type Painter = (color: string, text: string, bold?: boolean) => string;

/** 面板左侧的竖线与拐角：状态条在最下方，计划框或聚焦日志挂在它上面。 */
export const GUTTER = { top: "╭─ ", side: "│ ", joint: "├─ ", plain: "── " } as const;

/** 若干段文字的总显示宽度（汉字按 2 列）。 */
export function segWidth(segs: readonly Seg[]): number {
	return segs.reduce((sum, [, text]) => sum + visibleWidth(text), 0);
}

/**
 * 从左往右排版，放不下的那段按显示列截断并带省略号，其后的段落丢弃。
 * 先裁再上色：ANSI 序列不计宽度，也不会被截成半截。
 */
export function segLine(segs: readonly Seg[], width: number, paint: Painter): string {
	let room = width;
	let out = "";
	for (const [color, text, bold] of segs) {
		if (room <= 0 || !text) continue;
		const w = visibleWidth(text);
		if (w <= room) {
			out += paint(color, text, bold);
			room -= w;
			continue;
		}
		out += paint(color, truncateToWidth(text, room, "…"), bold);
		break;
	}
	return out;
}
