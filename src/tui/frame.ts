/**
 * steward 模式的状态条绘制工具。
 *
 * 早先这里是整屏幕粗框（上沿 `┏ … ┓`、左右两条竖线、下沿 `┗ … ┛`），把聊天区、编辑器、
 * 成员面板全包进去。问题是它把 pi 自己的页脚（模式、模型、token 那一行）盖住了 ——
 * 用户失去的是「我现在在哪个模式、花了多少钱」这类全局信息，而边框本身不携带任何信息。
 * 现在只保留编辑器上方的一条状态行：不带竖线、不贴屏幕边缘，pi 的页脚照旧露出来。
 */

import { clipDisplay, displayWidth } from "../workflow/status.js";

/** 一条横线：`─ label ───── right ─`（顶部状态条用）。 */
export function rule(width: number, left: string, right: string): string {
	if (width <= 0) return "";
	const [l, r] = fitEnds(left, right, width);
	const fill = Math.max(0, width - displayWidth(l) - displayWidth(r));
	return `${l}${"─".repeat(fill)}${r}`;
}

/**
 * 让左右两段在 `width` 个格子里都放得下：先各留一半，剩下的给本来就短的那边。
 *
 * 汉字按 2 格算——`" esc 退出 "` 是 8 个字符但 10 格宽，按 `length` 算会把右边挤出屏幕
 * （实测底框最后一个字符被截掉，只显示到 `esc`）。
 */
function fitEnds(left: string, right: string, width: number): [string, string] {
	if (displayWidth(left) + displayWidth(right) <= width) return [left, right];
	const half = Math.floor((width - 2) / 2);
	const l = clipDisplay(left, Math.max(0, width - Math.min(displayWidth(right), half) - 2));
	const r = clipDisplay(right, Math.max(0, width - displayWidth(l) - 2));
	return [l, r];
}
