import { visibleWidth } from "@earendil-works/pi-tui";
import type { ActiveArrowState } from "./animator.js";
import type { Canvas, CellStyle } from "./canvas.js";
import type { ViewLayout } from "./layout.js";
import { isMessageRelated } from "./messages.js";
import type { ViewPalette } from "./palette.js";
import {
	type ArrowDirection,
	type CornerSet,
	type GridPoint,
	HEAVY_CORNERS,
	pathSegmentChar,
	type RouteResult,
	routeMessage,
	THIN_CORNERS,
} from "./route.js";
import type { Rect, ViewMessage } from "./types.js";

/** Number of cells in the comet trail while flying (highlighted with thick lines behind the head). */
const COMET_CELLS = 5;

/**
 * Gentle ease in/out: half constant speed, half smoothstep.
 * Motion starts immediately (no "stuck at the start" like a pure ease-in) and decelerates on arrival, so the eye can follow the flying head.
 */
export function easeInOut(t: number): number {
	const x = Math.max(0, Math.min(1, t));
	return 0.5 * x + 0.5 * x * x * (3 - 2 * x);
}

type Orient = "h" | "v" | "corner";

/** How one segment is drawn: horizontal / vertical characters and the corner glyph set. */
interface Stroke {
	h: string;
	v: string;
	corners: CornerSet;
}

/**
 * The "pen" used to draw paths: knows a card's interior and top/bottom borders, and tracks intersections.
 *
 * - nothing is drawn inside a card (the body must never be covered by lines);
 * - endpoints landing on a card's top/bottom border are drawn as `┴` / `┬` joints, or straight as an arrival arrow, so the line looks plugged into the card;
 * - a horizontal and a vertical line meeting in the same cell draw `┼`.
 */
class PathPen {
	private readonly orient = new Map<number, "h" | "v" | "both">();
	private readonly bossRect: Rect;
	private readonly cardRects: Rect[];
	private readonly cardsTop: number;
	private readonly cardsBottom: number;
	private readonly canvas: Canvas;
	private readonly layout: ViewLayout;
	private readonly ascii: boolean;

	constructor(canvas: Canvas, layout: ViewLayout, ascii: boolean) {
		this.canvas = canvas;
		this.layout = layout;
		this.ascii = ascii;
		this.bossRect = layout.bossCard;
		this.cardRects = layout.cards.map((card) => card.rect);
		this.cardsTop = layout.deptArea.y + 1;
		this.cardsBottom = layout.deptArea.y + layout.deptArea.h;
	}

	insideCard(x: number, y: number): boolean {
		const b = this.bossRect;
		if (b.w >= 3 && b.h >= 3 && x > b.x && x < b.x + b.w - 1 && y > b.y && y < b.y + b.h - 1) return true;
		if (y < this.cardsTop || y >= this.cardsBottom) return false;
		for (const r of this.cardRects) {
			if (r.w >= 3 && r.h >= 3 && x > r.x && x < r.x + r.w - 1 && y > r.y && y < r.y + r.h - 1) return true;
		}
		return false;
	}

	/** Whether this cell falls on a card's visible top / bottom border (corners excluded). */
	borderSide(x: number, y: number): "top" | "bottom" | undefined {
		const b = this.bossRect;
		if (b.w >= 3 && b.h >= 2 && x > b.x && x < b.x + b.w - 1) {
			if (y === b.y) return "top";
			if (y === b.y + b.h - 1) return "bottom";
		}
		if (y < this.cardsTop || y >= this.cardsBottom) return undefined;
		for (const r of this.cardRects) {
			if (r.w < 3 || r.h < 2 || x <= r.x || x >= r.x + r.w - 1) continue;
			if (y === r.y) return "top";
			if (y === r.y + r.h - 1) return "bottom";
		}
		return undefined;
	}

	/** Draw the segment of cell i on the path. */
	stroke(pts: readonly GridPoint[], i: number, stroke: Stroke, style: CellStyle): void {
		const pt = pts[i]!;
		const { x, y } = pt;
		if (!this.canvas.inBounds(x, y) || this.insideCard(x, y)) return;
		const side = this.borderSide(x, y);
		if (side) {
			this.canvas.setCell(x, y, this.ascii ? "+" : side === "top" ? "┴" : "┬", style);
			return;
		}
		const ch = pathSegmentChar(pts[i - 1], pt, pts[i + 1], stroke.h, stroke.v, this.ascii, stroke.corners);
		const orient: Orient = ch === stroke.h ? "h" : ch === stroke.v ? "v" : "corner";
		const key = y * this.layout.width + x;
		const prev = this.orient.get(key);
		if (prev && orient !== "corner" && prev !== orient) {
			this.orient.set(key, "both");
			this.canvas.setCell(x, y, this.ascii ? "+" : stroke.corners.cross, style);
			return;
		}
		if (orient !== "corner") this.orient.set(key, orient);
		this.canvas.setCell(x, y, ch, style);
	}

	/** Draw a marker in a cell (flying head, arrival arrow). Nothing inside a card. */
	mark(pt: GridPoint, glyph: string, style: CellStyle): void {
		if (!this.canvas.inBounds(pt.x, pt.y) || this.insideCard(pt.x, pt.y)) return;
		this.canvas.setCell(pt.x, pt.y, glyph, style);
	}

	/** Write a short text without covering a card interior (`×3` badge, off-screen direction marker). */
	text(x: number, y: number, text: string, style: CellStyle, maxW: number): void {
		if (this.insideCard(x, y)) return;
		this.canvas.drawText(x, y, text, style, maxW, true, this.ascii);
	}
}

/** Direction from a to b (two adjacent cells). */
function directionOf(a: GridPoint | undefined, b: GridPoint | undefined): ArrowDirection | undefined {
	if (!a || !b) return undefined;
	if (b.x > a.x) return "right";
	if (b.x < a.x) return "left";
	if (b.y > a.y) return "down";
	if (b.y < a.y) return "up";
	return undefined;
}

function strokes(palette: ViewPalette, lineChar: string, vertChar: string): { thin: Stroke; heavy: Stroke; dotted: Stroke } {
	const ascii = palette.ascii;
	return {
		thin: { h: lineChar, v: vertChar, corners: THIN_CORNERS },
		heavy: ascii ? { h: "=", v: "|", corners: THIN_CORNERS } : { h: "━", v: "┃", corners: HEAVY_CORNERS },
		dotted: ascii ? { h: ".", v: ":", corners: THIN_CORNERS } : { h: "┈", v: "┊", corners: THIN_CORNERS },
	};
}

function drawOffscreenTag(pen: PathPen, layout: ViewLayout, palette: ViewPalette, route: RouteResult, style: CellStyle): void {
	const edge = route.offscreenEdge;
	if (!edge) return;
	const a = palette.icons.arrow;
	const inner = { left: layout.deptArea.x, right: layout.deptArea.x + layout.deptArea.w };
	if (edge.side === "left" || edge.side === "right") {
		// The arrow is already on the edge corridor; just write "who on which page" beside it.
		const tag = ` ${edge.label} `;
		const tagW = Math.min(visibleWidth(tag), 20);
		const tx = edge.side === "right" ? Math.max(inner.left, edge.x - tagW) : Math.min(inner.right - tagW, edge.x + 1);
		pen.text(tx, edge.y, tag, { ...style, bold: true }, tagW);
		return;
	}
	const tag = edge.side === "up" ? `${a.up} ${edge.label}` : `${a.down} ${edge.label}`;
	const tagW = Math.min(visibleWidth(tag), 18);
	const tx = Math.max(inner.left, Math.min(inner.right - tagW, edge.x - Math.floor(tagW / 2)));
	pen.text(tx, edge.y, tag, style, tagW);
}

/**
 * Draw messages in flight:
 *
 * - takeoff: the whole route is previewed as a faint dotted line (one glance shows where it goes), the flying head rests on the sender border;
 * - flight: the head is `▶◀▲▼` pointing along the direction of travel, 5 thick comet-trail cells behind it, the traversed part fades to thin lines, the part ahead stays a faint dotted line;
 * - arrival: the whole line lights up and an entry arrow is drawn on the target border;
 * - afterglow: the whole line drops back to a faint dotted line and then disappears.
 */
export function drawMessageArrows(
	canvas: Canvas,
	layout: ViewLayout,
	palette: ViewPalette,
	arrows: readonly ActiveArrowState[],
	selectedId: string | undefined,
	passes: (msg: ViewMessage) => boolean,
): void {
	if (arrows.length === 0 || layout.mode === "list") return;
	const pen = new PathPen(canvas, layout, palette.ascii);
	// Draw all lines first, then the heads / arrows / badges together: when several messages share a cell, a line never covers someone else's head.
	const marks: Array<() => void> = [];
	// Old first, new last (new messages stack on top).
	const ordered = [...arrows].sort((a, b) => a.msg.ts - b.msg.ts);
	for (const arrow of ordered) {
		if (!passes(arrow.msg)) continue;
		const route = routeMessage(layout, arrow.msg.from, arrow.msg.to);
		if (!route || route.points.length === 0) continue;
		const vis = palette.messageVisual(arrow.msg.kind, arrow.msg.ok);
		const related = isMessageRelated(arrow.msg, selectedId);
		const bright: CellStyle = related ? { ...vis.style, bold: true, dim: false } : vis.dimStyle;
		const faint: CellStyle = { ...vis.dimStyle, bold: false, dim: true };
		const ink = strokes(palette, vis.lineChar, vis.vertChar);
		const pts = route.points;
		const last = pts.length - 1;
		const arrowOf = (dir: ArrowDirection | undefined) => palette.icons.arrow[dir ?? route.entryDir];

		if (arrow.phase === "launch" || arrow.phase === "fly") {
			const headIdx = arrow.phase === "launch" ? 0 : Math.min(last, Math.round(easeInOut(arrow.flyProgress) * last));
			for (let i = 0; i <= last; i++) {
				if (i === headIdx) continue;
				if (i > headIdx) pen.stroke(pts, i, ink.dotted, faint);
				else if (i >= headIdx - COMET_CELLS) pen.stroke(pts, i, ink.heavy, bright);
				else pen.stroke(pts, i, ink.thin, faint);
			}
			const dir = headIdx === 0 ? directionOf(pts[0], pts[1]) : directionOf(pts[headIdx - 1], pts[headIdx]);
			marks.push(() => {
				pen.mark(pts[headIdx]!, arrowOf(dir), { ...bright, bold: true });
				countBadge(pen, layout, pts[headIdx]!, arrow.count, bright);
			});
		} else if (arrow.phase === "arrive" || arrow.phase === "static") {
			for (let i = 0; i < last; i++) pen.stroke(pts, i, ink.thin, bright);
			marks.push(() => {
				pen.mark(pts[last]!, arrowOf(route.entryDir), { ...bright, bold: true });
				countBadge(pen, layout, pts[last]!, arrow.count, bright);
			});
		} else {
			for (let i = 0; i < last; i++) pen.stroke(pts, i, ink.dotted, faint);
			marks.push(() => pen.mark(pts[last]!, arrowOf(route.entryDir), faint));
		}
		const tagStyle = arrow.phase === "afterglow" ? faint : bright;
		marks.push(() => drawOffscreenTag(pen, layout, palette, route, tagStyle));
	}
	for (const mark of marks) mark();
}

/** Merged count badge `×N`, pinned to the right of the flying head or arrival arrow (to the left when it does not fit). */
function countBadge(pen: PathPen, layout: ViewLayout, at: GridPoint, count: number, style: CellStyle): void {
	if (count <= 1) return;
	const badge = `×${count}`;
	const bx = at.x + 2 + badge.length < layout.width - 1 ? at.x + 2 : Math.max(1, at.x - badge.length - 1);
	pen.text(bx, at.y, badge, style, badge.length);
}
