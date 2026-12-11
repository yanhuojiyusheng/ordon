/**
 * Layout helpers for the steward panel: pack several styled text segments into one row by display columns.
 *
 * Earlier versions drew a full-screen box (top `┏ … ┓`, two vertical sides, bottom `┗ … ┛`) around the chat area,
 * the editor and the member panel. It covered pi's own footer (the mode / model / token row) — users lost exactly the
 * global information they need ("which mode am I in, how much have I spent"), while the box itself carried no information.
 * Now only one status row stays above the editor (with the boss plan or focus log hanging off it),
 * with no right-hand vertical line and no screen-edge hugging, so pi's footer stays visible.
 */

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { sanitizeCellText } from "./view/canvas.js";

/** One themed text segment: `[color, text, bold?]`. */
export type Seg = readonly [color: string, text: string, bold?: boolean];

/** Colorize one segment (if the theme lacks that color, return the text unchanged instead of throwing). */
export type Painter = (color: string, text: string, bold?: boolean) => string;

/** Vertical line and corners on the panel's left edge: the status row sits at the bottom, the plan box or focus log hangs above it. */
export const GUTTER = { top: "╭─ ", side: "│ ", joint: "├─ ", plain: "── " } as const;

/** Total display width of several segments (CJK characters count as 2 columns). */
export function segWidth(segs: readonly Seg[]): number {
	return segs.reduce((sum, [, text]) => sum + visibleWidth(sanitizeCellText(text)), 0);
}

/**
 * Lay segments out left to right; the one that does not fit is clipped by display columns with an ellipsis and every
 * segment after it is dropped. Truncate first, color later: ANSI sequences carry no width and never get cut in half.
 */
export function segLine(segs: readonly Seg[], width: number, paint: Painter): string {
	let room = width;
	let out = "";
	for (const [color, raw, bold] of segs) {
		if (room <= 0) continue;
		// Foreign output (task names, codenames, plan notes) may carry terminal escapes: strip them before measuring
		// width, otherwise an injected `\x1b[2J` reaches the terminal and widths are computed on the wrong text.
		const text = sanitizeCellText(raw);
		if (!text) continue;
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
