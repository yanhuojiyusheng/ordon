import { replaceControlCharacters, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * Row assembly for the focus window: folds a member's output into a few fixed-height rows that scroll upward.
 *
 * Why its own file: this is pure string logic that unit tests can assert directly (no TUI needed).
 *
 * Why "scroll" instead of re-laying out every frame: any change in panel height makes pi's alt-screen recompute the
 * whole layout, which shows up as a flicker on screen. So the focus window keeps a **fixed row count**: new content
 * pushes in from the bottom, the top spills over, and the spilled rows collapse into the first line — always exactly
 * that many rows, no more and no less.
 */

/** How many rows the focus window body occupies (header and separator excluded). */
export const FOCUS_WINDOW_ROWS = 8;

/** Wrap to the terminal display width, keeping original blank lines and indentation. */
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
	/** Exactly `rows` lines; padded with empty strings (fixed height ⇒ no flicker). */
	lines: string[];
	/** Rows scrolled off the top; when > 0 the caller shows the hidden-row hint above the first line. */
	hidden: number;
	/** Whether the last row is still being written (rendered at normal brightness). */
	live: boolean;
}

/**
 * Assemble the focus window.
 *
 * @param log  finished raw text lines, newest last
 * @param live raw text line still being written, lands on the last row
 * @param rows fixed window height
 * @param width usable body width
 * @param activity fallback shown when nothing has been said while a tool runs (e.g. `$ bash git status`).
 *                 Without a fallback the window stays empty for the minutes a member silently runs tools,
 *                 which looks broken.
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
	// Nothing said at all (only tools running): surface the current action, otherwise the window stays empty.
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
