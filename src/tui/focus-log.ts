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

/** Printable ASCII (0x20–0x7e) has no controls, tabs, newlines, or grapheme clusters: one cell per character. */
function isPrintableAscii(text: string): boolean {
	for (let i = 0; i < text.length; i += 1) {
		const code = text.charCodeAt(i);
		if (code < 0x20 || code > 0x7e) return false;
	}
	return true;
}

/**
 * Walk the display rows of `text` in order. Shared by `wrapDisplay` (materialize rows) and `wrapDisplayRows`
 * (count rows without retaining them), so both always agree on ANSI, control, newline and grapheme rules.
 */
function forEachDisplayRow(text: string, width: number, visit: (line: string) => void): void {
	const limit = Math.max(1, width);
	if (isPrintableAscii(text)) {
		if (text.length <= limit) {
			visit(text);
			return;
		}
		for (let i = 0; i < text.length; i += limit) visit(text.slice(i, i + limit));
		return;
	}
	for (const para of stripTerminalSequences(text).split(/\r\n|\r|\n/)) {
		const printable = replaceControlCharacters(para.replaceAll("\t", "    "));
		if (visibleWidth(printable) <= limit) {
			visit(printable);
			continue;
		}
		let line = "";
		let used = 0;
		for (const { segment } of graphemes.segment(printable)) {
			const cells = visibleWidth(segment);
			if (used + cells > limit && line) {
				visit(line);
				line = "";
				used = 0;
			}
			line += segment;
			used += cells;
		}
		visit(line);
	}
}

/** Wrap to the terminal display width, keeping original blank lines and indentation. */
export function wrapDisplay(text: string, width: number): string[] {
	const out: string[] = [];
	forEachDisplayRow(text, width, (line) => out.push(line));
	return out;
}

/**
 * Row count of `wrapDisplay(text, width).length` without retaining the wrapped lines.
 *
 * Used for log entries scrolled above the focus window: their exact row count feeds the `↑ N lines` hint,
 * but their content never reaches the screen, so only the count is needed.
 */
export function wrapDisplayRows(text: string, width: number): number {
	let rows = 0;
	forEachDisplayRow(text, width, () => {
		rows += 1;
	});
	return rows;
}

/**
 * Per-panel bounded cache of redacted row counts for log entries scrolled above the focus window.
 *
 * Lives on the panel instance (never a global cache) and retains only row counts keyed by the raw line, so repeated
 * frames reuse the already-redacted row count instead of re-running redaction and grapheme segmentation over the
 * whole history. Redaction must be a pure function of the line; changing the width clears the cache.
 */
export class FocusRowCountCache {
	private readonly rows = new Map<string, number>();
	private readonly maxEntries: number;
	private width = -1;

	constructor(maxEntries = 512) {
		this.maxEntries = maxEntries;
	}

	get size(): number {
		return this.rows.size;
	}

	rowsFor(line: string, width: number, redact: (text: string) => string): number {
		if (this.width !== width) {
			this.rows.clear();
			this.width = width;
		}
		const hit = this.rows.get(line);
		if (hit !== undefined) return hit;
		const rows = wrapDisplayRows(redact(line), width);
		if (this.rows.size >= this.maxEntries) {
			const oldest = this.rows.keys().next().value;
			if (oldest !== undefined) this.rows.delete(oldest);
		}
		this.rows.set(line, rows);
		return rows;
	}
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
 * @param redact optional render-time redaction applied to every entry that affects the window, including scrolled-off
 *               entries whose row count feeds the `↑ N lines` hint. Omitted means `log` and `live` are already safe
 *               to display.
 * @param cache optional per-panel cache for scrolled-off redacted row counts; reuses results across frames.
 */
export function focusWindow(
	log: readonly string[],
	live: string | undefined,
	rows: number,
	width: number,
	activity?: string,
	redact?: (text: string) => string,
	cache?: FocusRowCountCache,
): FocusWindow {
	const height = Math.max(1, rows);
	const applyRedact = redact ?? ((text: string) => text);
	const tail = live ?? "";
	const redactedTail = tail ? applyRedact(tail) : "";
	const revVisible: string[] = [];
	let totalRows = 0;

	// Walk newest to oldest: only entries that contribute rows inside the window are redacted and wrapped in full;
	// earlier entries only add their redacted row count to the hidden hint (cached per panel across frames).
	const collect = (wrapped: readonly string[]): void => {
		totalRows += wrapped.length;
		for (let i = wrapped.length - 1; i >= 0 && revVisible.length < height; i -= 1) {
			revVisible.push(wrapped[i]!);
		}
	};

	if (redactedTail) collect(wrapDisplay(redactedTail, width));
	for (let i = log.length - 1; i >= 0; i -= 1) {
		const entry = log[i]!;
		if (revVisible.length < height) {
			collect(wrapDisplay(applyRedact(entry), width));
		} else if (cache) {
			totalRows += cache.rowsFor(entry, width, applyRedact);
		} else {
			totalRows += wrapDisplayRows(applyRedact(entry), width);
		}
	}

	// Nothing said at all (only tools running): surface the current action, otherwise the window stays empty.
	if (totalRows === 0 && activity?.trim()) {
		const wrapped = wrapDisplay(activity.trim(), width);
		totalRows = wrapped.length;
		revVisible.length = 0;
		for (let i = wrapped.length - 1; i >= 0 && revVisible.length < height; i -= 1) {
			revVisible.push(wrapped[i]!);
		}
	}

	const hidden = Math.max(0, totalRows - height);
	const visible = revVisible.reverse();
	const pad = height - visible.length;
	const lines = [...Array.from({ length: pad }, () => ""), ...visible];
	return { lines, hidden, live: redactedTail.length > 0 };
}
