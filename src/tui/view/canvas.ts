import {
	replaceControlCharacters,
	stripTerminalSequences,
	visibleWidth,
} from "@earendil-works/pi-tui";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const RESET = "\x1b[0m";

export interface CellStyle {
	/** Foreground ANSI start escape (e.g. `\x1b[38;2;...m`). */
	fg?: string;
	/** Background ANSI start escape. */
	bg?: string;
	bold?: boolean;
	dim?: boolean;
	italic?: boolean;
	inverse?: boolean;
}

export type BorderStyle = "single" | "rounded" | "heavy" | "double" | "dashed" | "ascii";

interface BoxChars {
	tl: string;
	tr: string;
	bl: string;
	br: string;
	h: string;
	v: string;
}

const BOX_CHARS: Record<BorderStyle, BoxChars> = {
	single: { tl: "┌", tr: "┐", bl: "└", br: "┘", h: "─", v: "│" },
	rounded: { tl: "╭", tr: "╮", bl: "╰", br: "╯", h: "─", v: "│" },
	heavy: { tl: "┏", tr: "┓", bl: "┗", br: "┛", h: "━", v: "┃" },
	double: { tl: "╔", tr: "╗", bl: "╚", br: "╝", h: "═", v: "║" },
	dashed: { tl: "┌", tr: "┐", bl: "└", br: "┘", h: "┄", v: "┆" },
	ascii: { tl: "+", tr: "+", bl: "+", br: "+", h: "-", v: "|" },
};

/** True when every code unit is printable ASCII (`0x20..0x7e`): guaranteed clean, single-grapheme, and 1 column wide. */
function isPrintableAscii(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code < 0x20 || code > 0x7e) return false;
	}
	return true;
}

/** Strip all control characters and terminal escapes so foreign output cannot inject into the terminal. */
export function sanitizeCellText(text: string): string {
	if (isPrintableAscii(text)) return text;
	return replaceControlCharacters(stripTerminalSequences(text));
}

function sameStyle(a: CellStyle | undefined, b: CellStyle | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return (
		a.fg === b.fg &&
		a.bg === b.bg &&
		Boolean(a.bold) === Boolean(b.bold) &&
		Boolean(a.dim) === Boolean(b.dim) &&
		Boolean(a.italic) === Boolean(b.italic) &&
		Boolean(a.inverse) === Boolean(b.inverse)
	);
}

function openStyle(style: CellStyle | undefined): string {
	if (!style) return "";
	let out = "";
	if (style.bold) out += "\x1b[1m";
	if (style.dim) out += "\x1b[2m";
	if (style.italic) out += "\x1b[3m";
	if (style.inverse) out += "\x1b[7m";
	if (style.fg) out += style.fg;
	if (style.bg) out += style.bg;
	return out;
}

function hasAnyStyle(style: CellStyle | undefined): boolean {
	if (!style) return false;
	return Boolean(style.fg || style.bg || style.bold || style.dim || style.italic || style.inverse);
}

/**
 * Fixed-size 2D character canvas.
 *
 * Wide glyphs (Chinese, emoji, stacked clusters such as Devanagari/Thai, and any glyph occupying 2 or more columns) are written whole at their start cell, with every following column of the glyph holding the empty string `""` as a continuation placeholder.
 * Overwriting any cell of a wide glyph automatically clears the whole glyph, guaranteeing every output row has exactly `width` columns.
 */
export class Canvas {
	readonly width: number;
	readonly height: number;
	private readonly chars: string[];
	private readonly styles: Array<CellStyle | undefined>;
	private clipX0: number;
	private clipY0: number;
	private clipX1: number;
	private clipY1: number;

	constructor(width: number, height: number) {
		this.width = Math.max(0, Math.floor(width));
		this.height = Math.max(0, Math.floor(height));
		const total = this.width * this.height;
		this.chars = new Array<string>(total).fill(" ");
		this.styles = new Array<CellStyle | undefined>(total).fill(undefined);
		this.clipX0 = 0;
		this.clipY0 = 0;
		this.clipX1 = this.width;
		this.clipY1 = this.height;
	}

	/** Run drawing inside a clip rectangle (auto-intersected with the current clip and restored afterwards). */
	withClip(rect: { x: number; y: number; w: number; h: number }, fn: () => void): void {
		const prevX0 = this.clipX0;
		const prevY0 = this.clipY0;
		const prevX1 = this.clipX1;
		const prevY1 = this.clipY1;
		const nx0 = Math.max(prevX0, Math.floor(rect.x));
		const ny0 = Math.max(prevY0, Math.floor(rect.y));
		const nx1 = Math.min(prevX1, Math.floor(rect.x + Math.max(0, rect.w)));
		const ny1 = Math.min(prevY1, Math.floor(rect.y + Math.max(0, rect.h)));
		this.clipX0 = nx0;
		this.clipY0 = ny0;
		this.clipX1 = Math.max(nx0, nx1);
		this.clipY1 = Math.max(ny0, ny1);
		try {
			fn();
		} finally {
			this.clipX0 = prevX0;
			this.clipY0 = prevY0;
			this.clipX1 = prevX1;
			this.clipY1 = prevY1;
		}
	}

	private inClip(x: number, y: number): boolean {
		return x >= this.clipX0 && y >= this.clipY0 && x < this.clipX1 && y < this.clipY1;
	}

	/** Clear the canvas. */
	clear(): void {
		this.chars.fill(" ");
		this.styles.fill(undefined);
	}

	private index(x: number, y: number): number {
		return y * this.width + x;
	}

	inBounds(x: number, y: number): boolean {
		return x >= 0 && y >= 0 && x < this.width && y < this.height;
	}

	/** Read a cell's character (continuation cells return `""`, out-of-range returns `undefined`). */
	getChar(x: number, y: number): string | undefined {
		if (!this.inBounds(x, y)) return undefined;
		return this.chars[this.index(x, y)];
	}

	/** Read a cell's style. */
	getStyle(x: number, y: number): CellStyle | undefined {
		if (!this.inBounds(x, y)) return undefined;
		return this.styles[this.index(x, y)];
	}

	/**
	 * Clear wide-glyph residue at `(x, y)`: a wide glyph owns its start cell plus a run of `""` continuation cells
	 * (one per extra column, so 2-column CJK/emoji have one and >=3-column clusters such as Devanagari/Thai stacks
	 * have two or more). Overwriting any cell of that run blanks the whole glyph, and overwriting the start cell blanks
	 * every continuation cell, so no orphan half ever stays behind to break the row width.
	 */
	private clearOverlap(x: number, y: number): void {
		const idx = this.index(x, y);
		if (this.chars[idx] === "") {
			let start = x;
			while (start > 0 && this.chars[this.index(start, y)] === "") start--;
			const startIdx = this.index(start, y);
			this.chars[startIdx] = " ";
			this.styles[startIdx] = undefined;
			for (let col = start + 1; col < this.width && this.chars[this.index(col, y)] === ""; col++) {
				const contIdx = this.index(col, y);
				this.chars[contIdx] = " ";
				this.styles[contIdx] = undefined;
			}
			return;
		}
		for (let col = x + 1; col < this.width && this.chars[this.index(col, y)] === ""; col++) {
			const contIdx = this.index(col, y);
			this.chars[contIdx] = " ";
			this.styles[contIdx] = undefined;
		}
	}

	/**
	 * Write an already-sanitized glyph of precomputed display width `w >= 1` at an in-clip coordinate `(x, y)`.
	 * Shared by `setCell`, `drawText`, `fillRect`, `drawHLine`, and `drawVLine` so each cell is sanitized and measured at most once.
	 */
	private writeCellUnchecked(x: number, y: number, clean: string, w: number, style: CellStyle | undefined): number {
		const idx = y * this.width + x;
		if (w === 1) {
			if (this.chars[idx] === "" || (x + 1 < this.width && this.chars[idx + 1] === "")) {
				this.clearOverlap(x, y);
			}
			this.chars[idx] = clean;
			this.styles[idx] = style;
			return 1;
		}
		if (x + w > this.clipX1) {
			// A wide glyph does not fit at the right edge: blank it so the width is not broken and the clip rect is not exceeded.
			this.clearOverlap(x, y);
			this.chars[idx] = " ";
			this.styles[idx] = style;
			return 0;
		}
		for (let col = x; col < x + w; col++) this.clearOverlap(col, y);
		this.chars[idx] = clean;
		this.styles[idx] = style;
		for (let col = 1; col < w; col++) {
			this.chars[idx + col] = "";
			this.styles[idx + col] = style;
		}
		return w;
	}

	/** Write a single glyph (1, 2 or more columns; wide glyphs own a continuation cell per extra column). Returns the number of columns consumed. */
	setCell(x: number, y: number, glyph: string, style?: CellStyle): number {
		if (!this.inClip(x, y)) return 0;
		if (glyph.length === 1) {
			const code = glyph.charCodeAt(0);
			if (code >= 0x20 && code <= 0x7e) {
				return this.writeCellUnchecked(x, y, glyph, 1, style);
			}
		}
		const clean = sanitizeCellText(glyph);
		if (!clean) return 0;
		const w = visibleWidth(clean);
		if (w <= 0) return 0;
		return this.writeCellUnchecked(x, y, clean, w, style);
	}

	/**
	 * Write a single-line run of text starting at `(x, y)`, truncated by `maxWidth` display columns.
	 * When `ellipsis` is true and truncation happens, leave `…` (or ASCII `.`) at the end.
	 */
	drawText(
		x: number,
		y: number,
		text: string,
		style?: CellStyle,
		maxWidth = this.width - x,
		ellipsis = false,
		ascii = false,
	): number {
		if (y < this.clipY0 || y >= this.clipY1 || maxWidth <= 0) return 0;
		const limit = Math.min(maxWidth, this.width - x);
		if (limit <= 0) return 0;

		const ell = ascii ? "." : "…";
		if (isPrintableAscii(text)) {
			const totalW = text.length;
			const needEllipsis = ellipsis && totalW > limit && limit >= 2;
			const budget = needEllipsis ? limit - 1 : limit;
			const count = Math.min(totalW, budget);
			for (let i = 0; i < count; i++) {
				const col = x + i;
				if (col >= this.clipX0 && col < this.clipX1) {
					this.writeCellUnchecked(col, y, text[i]!, 1, style);
				}
			}
			const col = x + count;
			let written = count;
			if (needEllipsis && col >= this.clipX0 && col < this.clipX1) {
				this.writeCellUnchecked(col, y, ell, 1, style);
				written += 1;
			}
			return written;
		}

		const clean = sanitizeCellText(text).replace(/\r?\n/g, " ");
		const segments: Array<{ seg: string; w: number }> = [];
		let totalW = 0;
		for (const { segment } of graphemes.segment(clean)) {
			const w = visibleWidth(segment);
			if (w <= 0) continue;
			segments.push({ seg: segment, w });
			totalW += w;
		}

		const needEllipsis = ellipsis && totalW > limit && limit >= 2;
		const budget = needEllipsis ? limit - 1 : limit;

		let col = x;
		let written = 0;
		for (const { seg, w } of segments) {
			if (written + w > budget) break;
			if (col >= this.clipX0 && col + w <= this.clipX1) {
				this.writeCellUnchecked(col, y, seg, w, style);
			}
			col += w;
			written += w;
		}
		if (needEllipsis && col >= this.clipX0 && col < this.clipX1) {
			this.writeCellUnchecked(col, y, ell, 1, style);
			written += 1;
		}
		return written;
	}

	/** Fill a rectangle with the same character. */
	fillRect(x: number, y: number, w: number, h: number, ch = " ", style?: CellStyle): void {
		const x0 = Math.max(this.clipX0, Math.floor(x));
		const y0 = Math.max(this.clipY0, Math.floor(y));
		const x1 = Math.min(this.clipX1, Math.floor(x + w));
		const y1 = Math.min(this.clipY1, Math.floor(y + h));
		if (x0 >= x1 || y0 >= y1) return;
		const clean = sanitizeCellText(ch);
		if (!clean) return;
		const cw = isPrintableAscii(clean) ? clean.length : visibleWidth(clean);
		if (cw <= 0) return;
		for (let row = y0; row < y1; row++) {
			for (let col = x0; col < x1; col++) {
				this.writeCellUnchecked(col, row, clean, cw, style);
			}
		}
	}

	drawHLine(x: number, y: number, len: number, ch: string, style?: CellStyle): void {
		if (y < this.clipY0 || y >= this.clipY1 || len <= 0) return;
		const x0 = Math.max(this.clipX0, Math.floor(x));
		const x1 = Math.min(this.clipX1, Math.floor(x + len));
		if (x0 >= x1) return;
		const clean = sanitizeCellText(ch);
		if (!clean) return;
		const cw = isPrintableAscii(clean) ? clean.length : visibleWidth(clean);
		if (cw <= 0) return;
		for (let col = x0; col < x1; col++) {
			this.writeCellUnchecked(col, y, clean, cw, style);
		}
	}

	drawVLine(x: number, y: number, len: number, ch: string, style?: CellStyle): void {
		if (x < this.clipX0 || x >= this.clipX1 || len <= 0) return;
		const y0 = Math.max(this.clipY0, Math.floor(y));
		const y1 = Math.min(this.clipY1, Math.floor(y + len));
		if (y0 >= y1) return;
		const clean = sanitizeCellText(ch);
		if (!clean) return;
		const cw = isPrintableAscii(clean) ? clean.length : visibleWidth(clean);
		if (cw <= 0) return;
		for (let row = y0; row < y1; row++) {
			this.writeCellUnchecked(x, row, clean, cw, style);
		}
	}

	/** Draw a rectangle frame, with an optional top-left title and top-right label. */
	drawBox(
		x: number,
		y: number,
		w: number,
		h: number,
		borderStyle: CellStyle | undefined,
		opts: {
			kind?: BorderStyle;
			title?: string;
			titleStyle?: CellStyle;
			rightTitle?: string;
			rightTitleStyle?: CellStyle;
			fill?: boolean;
			fillStyle?: CellStyle;
			ascii?: boolean;
		} = {},
	): void {
		if (w < 2 || h < 2) return;
		const chars = BOX_CHARS[opts.ascii ? "ascii" : (opts.kind ?? "single")];
		if (opts.fill) this.fillRect(x + 1, y + 1, w - 2, h - 2, " ", opts.fillStyle);

		this.setCell(x, y, chars.tl, borderStyle);
		this.drawHLine(x + 1, y, w - 2, chars.h, borderStyle);
		this.setCell(x + w - 1, y, chars.tr, borderStyle);

		for (let row = y + 1; row < y + h - 1; row++) {
			this.setCell(x, row, chars.v, borderStyle);
			this.setCell(x + w - 1, row, chars.v, borderStyle);
		}

		this.setCell(x, y + h - 1, chars.bl, borderStyle);
		this.drawHLine(x + 1, y + h - 1, w - 2, chars.h, borderStyle);
		this.setCell(x + w - 1, y + h - 1, chars.br, borderStyle);

		const innerW = w - 2;
		let rightW = 0;
		if (opts.rightTitle && innerW >= 6) {
			const cleanRight = sanitizeCellText(opts.rightTitle);
			const maxRight = Math.min(visibleWidth(cleanRight), Math.floor(innerW / 2));
			if (maxRight > 0) {
				const rx = x + w - 1 - maxRight - 1;
				rightW = this.drawText(rx, y, cleanRight, opts.rightTitleStyle ?? borderStyle, maxRight, true, opts.ascii) + 1;
			}
		}
		if (opts.title && innerW >= 4) {
			const avail = Math.max(1, innerW - rightW - 2);
			this.drawText(x + 2, y, opts.title, opts.titleStyle ?? borderStyle, avail, true, opts.ascii);
		}
	}

	/** Convert the canvas into ANSI row strings ready for pi-tui. */
	toLines(): string[] {
		const lines: string[] = [];
		for (let row = 0; row < this.height; row++) {
			const rowStart = row * this.width;
			let out = "";
			let activeStyle: CellStyle | undefined;
			for (let col = 0; col < this.width; col++) {
				const idx = rowStart + col;
				const ch = this.chars[idx]!;
				if (ch === "") continue; // if (ch === "") continue; // a wide-glyph continuation cell was already emitted with the cell before it
				const st = this.styles[idx];
				if (!sameStyle(activeStyle, st)) {
					if (hasAnyStyle(activeStyle)) out += RESET;
					out += openStyle(st);
					activeStyle = st;
				}
				out += ch;
			}
			if (hasAnyStyle(activeStyle)) out += RESET;
			lines.push(out);
		}
		return lines;
	}
}
