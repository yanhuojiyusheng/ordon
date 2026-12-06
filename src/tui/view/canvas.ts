import {
	replaceControlCharacters,
	stripTerminalSequences,
	visibleWidth,
} from "@earendil-works/pi-tui";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const RESET = "\x1b[0m";

export interface CellStyle {
	/** 前景色 ANSI 起始转义序列（如 `\x1b[38;2;...m`）。 */
	fg?: string;
	/** 背景色 ANSI 起始转义序列。 */
	bg?: string;
	bold?: boolean;
	dim?: boolean;
	italic?: boolean;
	inverse?: boolean;
}

export type BorderStyle = "single" | "rounded" | "heavy" | "dashed" | "ascii";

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
	dashed: { tl: "┌", tr: "┐", bl: "└", br: "┘", h: "┄", v: "┆" },
	ascii: { tl: "+", tr: "+", bl: "+", br: "+", h: "-", v: "|" },
};

/** 剥离所有控制字符与终端转义序列，防止外来输出注入终端。 */
export function sanitizeCellText(text: string): string {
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
 * 固定尺寸二维字符画布。
 *
 * 宽字符（中文、emoji 等占 2 列的字形）在起点写入完整字形，右侧一格写入空串 `""` 作续格占位。
 * 覆盖任一半宽字符时自动清理另一半，保证每行最终输出列数严格等于 `width`。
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

	/** 在指定裁剪矩形内执行绘制（自动与当前裁剪区求交，并在回调结束后恢复）。 */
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

	/** 清空画布。 */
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

	/** 读取某格字符（续格返回 `""`，越界返回 `undefined`）。 */
	getChar(x: number, y: number): string | undefined {
		if (!this.inBounds(x, y)) return undefined;
		return this.chars[this.index(x, y)];
	}

	/** 读取某格样式。 */
	getStyle(x: number, y: number): CellStyle | undefined {
		if (!this.inBounds(x, y)) return undefined;
		return this.styles[this.index(x, y)];
	}

	/** 清除 `(x, y)` 上的宽字符残留：若改写续格则把左半清成空格；若改写左半则把右半清成空格。 */
	private clearOverlap(x: number, y: number): void {
		const idx = this.index(x, y);
		const existing = this.chars[idx];
		if (existing === "") {
			if (x > 0) {
				this.chars[idx - 1] = " ";
				this.styles[idx - 1] = undefined;
			}
			this.chars[idx] = " ";
			this.styles[idx] = undefined;
			return;
		}
		if (x + 1 < this.width && this.chars[idx + 1] === "") {
			this.chars[idx + 1] = " ";
			this.styles[idx + 1] = undefined;
		}
	}

	/** 写入单个字形（自动处理 1 列与 2 列字形）。返回写入占用的列数。 */
	setCell(x: number, y: number, glyph: string, style?: CellStyle): number {
		if (!this.inClip(x, y)) return 0;
		const clean = sanitizeCellText(glyph);
		if (!clean) return 0;
		const w = visibleWidth(clean);
		if (w <= 0) return 0;
		if (w === 2 && x + 1 >= this.clipX1) {
			// 右边缘放不下宽字符：清成空格以免破宽或越出裁剪区。
			this.clearOverlap(x, y);
			this.chars[this.index(x, y)] = " ";
			this.styles[this.index(x, y)] = style;
			return 0;
		}
		this.clearOverlap(x, y);
		if (w === 2) this.clearOverlap(x + 1, y);
		const idx = this.index(x, y);
		this.chars[idx] = clean;
		this.styles[idx] = style;
		if (w === 2) {
			this.chars[idx + 1] = "";
			this.styles[idx + 1] = style;
		}
		return w;
	}

	/**
	 * 从 `(x, y)` 写入一段单行文本，按 `maxWidth` 显示列截断。
	 * 若 `ellipsis` 为 true 且发生截断，末尾留 `…`（或 ASCII `.`）。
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
		const clean = sanitizeCellText(text).replace(/\r?\n/g, " ");
		const limit = Math.min(maxWidth, this.width - Math.max(0, x));
		if (limit <= 0) return 0;

		const segments: Array<{ seg: string; w: number }> = [];
		let totalW = 0;
		for (const { segment } of graphemes.segment(clean)) {
			const w = visibleWidth(segment);
			if (w <= 0) continue;
			segments.push({ seg: segment, w });
			totalW += w;
		}

		const ell = ascii ? "." : "…";
		const needEllipsis = ellipsis && totalW > limit && limit >= 2;
		const budget = needEllipsis ? limit - 1 : limit;

		let col = x;
		let written = 0;
		for (const { seg, w } of segments) {
			if (written + w > budget) break;
			if (col >= this.clipX0 && col + w <= this.clipX1) {
				this.setCell(col, y, seg, style);
			}
			col += w;
			written += w;
		}
		if (needEllipsis && col >= this.clipX0 && col < this.clipX1) {
			this.setCell(col, y, ell, style);
			written += 1;
		}
		return written;
	}

	/** 用同一字符填充矩形区域。 */
	fillRect(x: number, y: number, w: number, h: number, ch = " ", style?: CellStyle): void {
		const x0 = Math.max(this.clipX0, Math.floor(x));
		const y0 = Math.max(this.clipY0, Math.floor(y));
		const x1 = Math.min(this.clipX1, Math.floor(x + w));
		const y1 = Math.min(this.clipY1, Math.floor(y + h));
		for (let row = y0; row < y1; row++) {
			for (let col = x0; col < x1; col++) {
				this.setCell(col, row, ch, style);
			}
		}
	}

	drawHLine(x: number, y: number, len: number, ch: string, style?: CellStyle): void {
		if (y < this.clipY0 || y >= this.clipY1 || len <= 0) return;
		const x0 = Math.max(this.clipX0, Math.floor(x));
		const x1 = Math.min(this.clipX1, Math.floor(x + len));
		for (let col = x0; col < x1; col++) {
			this.setCell(col, y, ch, style);
		}
	}

	drawVLine(x: number, y: number, len: number, ch: string, style?: CellStyle): void {
		if (x < this.clipX0 || x >= this.clipX1 || len <= 0) return;
		const y0 = Math.max(this.clipY0, Math.floor(y));
		const y1 = Math.min(this.clipY1, Math.floor(y + len));
		for (let row = y0; row < y1; row++) {
			this.setCell(x, row, ch, style);
		}
	}

	/** 画矩形框，可选左上角标题与右上角标签。 */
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

	/** 把画布转为可直接交给 pi-tui 的 ANSI 行数组。 */
	toLines(): string[] {
		const lines: string[] = [];
		for (let row = 0; row < this.height; row++) {
			const rowStart = row * this.width;
			let out = "";
			let activeStyle: CellStyle | undefined;
			for (let col = 0; col < this.width; col++) {
				const idx = rowStart + col;
				const ch = this.chars[idx]!;
				if (ch === "") continue; // 宽字符续格已随前格输出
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
