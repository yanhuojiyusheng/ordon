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
import type { LinkOverlayMode, Rect, ViewLink, ViewMessage } from "./types.js";

/** 飞行中彗星尾迹的格数（头部之后用粗线高亮）。 */
const COMET_CELLS = 5;

/**
 * 温和的缓入缓出：一半匀速、一半 smoothstep。
 * 起步立刻有位移（不会像纯缓入那样在起点「卡」一下），抵达时减速，眼睛更容易跟住飞信头。
 */
export function easeInOut(t: number): number {
	const x = Math.max(0, Math.min(1, t));
	return 0.5 * x + 0.5 * x * x * (3 - 2 * x);
}

type Orient = "h" | "v" | "corner";

/** 一条线段的画法：横 / 竖字符与拐角字符集。 */
interface Stroke {
	h: string;
	v: string;
	corners: CornerSet;
}

/**
 * 画路径用的「笔」：认识卡片的内部与上下边框，维护交叉点。
 *
 * - 卡片内部一律不画（正文不被线盖住）；
 * - 端点落在卡片上/下边框时画成 `┴` / `┬` 接口，或直接画抵达箭头，线看起来是「插」进卡片的；
 * - 横竖两条线在同一格相遇时画 `┼`。
 */
class PathPen {
	private readonly orient = new Map<number, "h" | "v" | "both">();
	private readonly rects: Rect[];
	private readonly canvas: Canvas;
	private readonly layout: ViewLayout;
	private readonly ascii: boolean;

	constructor(canvas: Canvas, layout: ViewLayout, ascii: boolean) {
		this.canvas = canvas;
		this.layout = layout;
		this.ascii = ascii;
		this.rects = [layout.bossCard, ...layout.cards.map((card) => card.rect)];
	}

	insideCard(x: number, y: number): boolean {
		for (const r of this.rects) {
			if (r.w >= 3 && r.h >= 3 && x > r.x && x < r.x + r.w - 1 && y > r.y && y < r.y + r.h - 1) return true;
		}
		return false;
	}

	/** 该格是否落在某张卡片的上 / 下边框（不含四角）。 */
	borderSide(x: number, y: number): "top" | "bottom" | undefined {
		for (const r of this.rects) {
			if (r.w < 3 || r.h < 2 || x <= r.x || x >= r.x + r.w - 1) continue;
			if (y === r.y) return "top";
			if (y === r.y + r.h - 1) return "bottom";
		}
		return undefined;
	}

	/** 画路径上第 i 格的线段。 */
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

	/** 在某格画一个标记（飞信头、抵达箭头）。卡片内部不画。 */
	mark(pt: GridPoint, glyph: string, style: CellStyle): void {
		if (!this.canvas.inBounds(pt.x, pt.y) || this.insideCard(pt.x, pt.y)) return;
		this.canvas.setCell(pt.x, pt.y, glyph, style);
	}

	/** 在不压卡片内部的前提下写一小段文字（`×3` 角标、屏外方向标）。 */
	text(x: number, y: number, text: string, style: CellStyle, maxW: number): void {
		if (this.insideCard(x, y)) return;
		this.canvas.drawText(x, y, text, style, maxW, true, this.ascii);
	}
}

/** 从 a 走到 b 的方向（相邻两格）。 */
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
		// 箭头本身就在边缘走廊上，这里只在它旁边写「去哪一页的谁」。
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
 * 画正在飞的消息：
 *
 * - 起飞：整条路线先以淡点线预告（一眼看到要去哪），飞信头停在发送方边框上；
 * - 飞行：飞信头是朝向行进方向的 `▶◀▲▼`，身后 5 格粗线彗星尾，已走过的路段细线淡出，前方仍是淡点线；
 * - 抵达：整条线点亮，目标边框上画入口箭头；
 * - 余晖：整条线退回淡点线，随后消失。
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
	// 先画所有线，再统一画飞信头 / 箭头 / 角标：多条消息共用一格时，线不会把别人的头盖掉。
	const marks: Array<() => void> = [];
	// 旧的先画，新的后画（新消息压在上面）。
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

/** 合并后的条数角标 `×N`，贴在飞信头或抵达箭头右侧（放不下就放左侧）。 */
function countBadge(pen: PathPen, layout: ViewLayout, at: GridPoint, count: number, style: CellStyle): void {
	if (count <= 1) return;
	const badge = `×${count}`;
	const bx = at.x + 2 + badge.length < layout.width - 1 ? at.x + 2 : Math.max(1, at.x - badge.length - 1);
	pen.text(bx, at.y, badge, style, badge.length);
}

/** 空格切出的关系连线涉及哪些节点（用于把无关卡片调暗）。 */
export function linkParticipants(links: readonly ViewLink[]): Set<string> {
	const ids = new Set<string>();
	for (const link of links) {
		ids.add(link.from);
		ids.add(link.to);
	}
	return ids;
}

/**
 * 空格切出的关系连线：等待关系（淡紫点线，等待方 → 被等的人）或派活关系（部门色实线，派活人 → 执行人）。
 * 起点画成源卡片边框上的 `┴/┬` 接口，终点画成插进目标边框的箭头；选中某人时只高亮与他相关的线。
 */
export function drawRelationLinks(
	canvas: Canvas,
	layout: ViewLayout,
	palette: ViewPalette,
	mode: LinkOverlayMode,
	links: readonly ViewLink[],
	selectedId: string | undefined,
	allDeptNames: readonly string[],
): void {
	if (mode === "none" || layout.mode === "list" || links.length === 0) return;
	const pen = new PathPen(canvas, layout, palette.ascii);
	const ascii = palette.ascii;
	const stroke: Stroke =
		mode === "wait"
			? { h: ascii ? "." : "┄", v: ascii ? ":" : "┆", corners: THIN_CORNERS }
			: { h: ascii ? "-" : "─", v: ascii ? "|" : "│", corners: THIN_CORNERS };
	const isRelated = (link: ViewLink) => !selectedId || link.from === selectedId || link.to === selectedId;
	// 无关的先画，相关的后画以覆盖高亮。
	const ordered = [...links].sort((a, b) => Number(isRelated(a)) - Number(isRelated(b)));
	const marks: Array<() => void> = [];
	for (const link of ordered) {
		const route = routeMessage(layout, link.from, link.to);
		if (!route || route.points.length === 0) continue;
		const related = isRelated(link);
		const emphasis = { bold: Boolean(selectedId && related), dim: !related };
		const style: CellStyle =
			mode === "wait"
				? palette.style("mdLink", emphasis)
				: link.department
					? palette.deptStyle(link.department, allDeptNames, emphasis)
					: palette.style("accent", emphasis);
		const pts = route.points;
		const last = pts.length - 1;
		for (let i = 0; i < last; i++) pen.stroke(pts, i, stroke, style);
		marks.push(() => {
			pen.mark(pts[last]!, palette.icons.arrow[route.entryDir], { ...style, bold: related });
			drawOffscreenTag(pen, layout, palette, route, style);
		});
	}
	for (const mark of marks) mark();
}
