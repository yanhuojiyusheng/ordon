import type { NodeAnchor, ViewLayout } from "./layout.js";
import type { Rect } from "./types.js";

export interface GridPoint {
	x: number;
	y: number;
}

export type ArrowDirection = "up" | "down" | "left" | "right";

export interface OffscreenEdge {
	side: "left" | "right" | "up" | "down";
	x: number;
	y: number;
	label: string;
}

export interface RouteResult {
	/** Contiguous orthogonal grid points from start to end (endpoints included). */
	points: GridPoint[];
	/** Arrow head orientation at the target entry point. */
	entryDir: ArrowDirection;
	/** Direction marker drawn at the edge when the target is off-screen. */
	offscreenEdge?: OffscreenEdge;
}

function centerX(rect: Rect): number {
	return rect.x + Math.floor(rect.w / 2);
}

function centerY(rect: Rect): number {
	return rect.y + Math.floor(rect.h / 2);
}

/**
 * Column of the member card's connection port: the right side (3 cells in from the right border) instead of the middle,
 * so a vertical line crossing the department header row lands on the `┄┄┄` fill and does not cover the department name or headcount on the left.
 */
export function portX(rect: Rect): number {
	if (rect.w < 12) return centerX(rect);
	return rect.x + rect.w - 4;
}

function anchorPortX(anchor: NodeAnchor): number {
	return isTopZone(anchor) ? centerX(anchor.rect) : portX(anchor.rect);
}

function topBorderY(rect: Rect): number {
	return rect.y;
}

function bottomBorderY(rect: Rect): number {
	return rect.y + rect.h - 1;
}

/** Append one orthogonal polyline segment (consecutive duplicate points are de-duplicated). */
function pushSegment(points: GridPoint[], toX: number, toY: number): void {
	if (points.length === 0) {
		points.push({ x: toX, y: toY });
		return;
	}
	const last = points[points.length - 1]!;
	let cx = last.x;
	let cy = last.y;
	while (cx !== toX) {
		cx += cx < toX ? 1 : -1;
		points.push({ x: cx, y: cy });
	}
	while (cy !== toY) {
		cy += cy < toY ? 1 : -1;
		points.push({ x: cx, y: cy });
	}
}

/**
 * Pick the vertical corridor X closest to a column (it never crosses a card).
 * Prefer corridors between columns over edge corridors hugging the outer frame: the first column can only go right, the others go left.
 */
function nearestCorridorX(layout: ViewLayout, colIndex: number | undefined, _preferRight: boolean): number {
	const gaps = layout.colGapXs;
	if (gaps.length === 0) return 0;
	if (colIndex === undefined) return gaps[0]!;
	const leftIdx = Math.max(0, Math.min(colIndex, gaps.length - 1));
	const rightIdx = Math.max(0, Math.min(colIndex + 1, gaps.length - 1));
	const interior = (idx: number) => idx > 0 && idx < gaps.length - 1;
	if (interior(leftIdx)) return gaps[leftIdx]!;
	if (interior(rightIdx)) return gaps[rightIdx]!;
	return gaps[leftIdx]!;
}

/** Pick the horizontal corridor Y closest to the area above the target card. */
function entryCorridorY(layout: ViewLayout, anchor: NodeAnchor): number {
	const col = anchor.colIndex !== undefined ? layout.columns[anchor.colIndex] : undefined;
	const above = anchor.rect.y - 1;
	if (col && col.rowGapYs.includes(above)) return above;
	if (layout.busY !== undefined && above <= layout.deptArea.y + 1) return layout.busY;
	return Math.max(layout.busY ?? 0, above);
}

/** Pick the horizontal corridor Y the start card takes after leaving. */
function exitCorridorY(layout: ViewLayout, anchor: NodeAnchor): number {
	const col = anchor.colIndex !== undefined ? layout.columns[anchor.colIndex] : undefined;
	const above = anchor.rect.y - 1;
	if (col && col.rowGapYs.includes(above)) return above;
	if (layout.busY !== undefined && above <= layout.deptArea.y + 1) return layout.busY;
	return Math.max(layout.busY ?? 0, above);
}

/** Corner glyph sets: thin lines (default) and thick lines (the comet trail while flying). */
export interface CornerSet {
	tl: string;
	tr: string;
	bl: string;
	br: string;
	cross: string;
}

export const THIN_CORNERS: CornerSet = { tl: "┌", tr: "┐", bl: "└", br: "┘", cross: "┼" };
export const HEAVY_CORNERS: CornerSet = { tl: "┏", tr: "┓", bl: "┗", br: "┛", cross: "╋" };

/** Compute the segment or corner glyph that should be drawn at a given point on the orthogonal path. */
export function pathSegmentChar(
	prev: GridPoint | undefined,
	curr: GridPoint,
	next: GridPoint | undefined,
	hChar: string,
	vChar: string,
	ascii: boolean,
	corners: CornerSet = THIN_CORNERS,
): string {
	const fromLeft = prev ? prev.x < curr.x : false;
	const fromRight = prev ? prev.x > curr.x : false;
	const fromUp = prev ? prev.y < curr.y : false;
	const fromDown = prev ? prev.y > curr.y : false;

	const toLeft = next ? next.x < curr.x : false;
	const toRight = next ? next.x > curr.x : false;
	const toUp = next ? next.y < curr.y : false;
	const toDown = next ? next.y > curr.y : false;

	const horiz = fromLeft || fromRight || toLeft || toRight;
	const vert = fromUp || fromDown || toUp || toDown;

	if (horiz && !vert) return hChar;
	if (vert && !horiz) return vChar;
	if (!horiz && !vert) return hChar;
	if (ascii) return "+";

	const left = fromLeft || toLeft;
	const right = fromRight || toRight;
	const up = fromUp || toUp;
	const down = fromDown || toDown;

	if (right && down) return corners.tl;
	if (left && down) return corners.tr;
	if (right && up) return corners.bl;
	if (left && up) return corners.br;
	return corners.cross;
}

/** Compute the orthogonal route from `fromId` to `toId`, hugging corridors where possible and never crossing a card. */
export function routeMessage(
	layout: ViewLayout,
	fromId: string,
	toId: string,
): RouteResult | undefined {
	if (layout.mode === "list" || layout.busY === undefined) return undefined;
	const from = layout.anchors.get(fromId);
	const to = layout.anchors.get(toId);
	if (!from || !to || from.id === to.id) return undefined;

	const busY = layout.busY;
	const points: GridPoint[] = [];

	// 1. Top-level shortcut channel: user <-> boss or system <-> boss
	if ((from.id === "user" && to.id === "boss") || (from.id === "boss" && to.id === "user")) {
		const y = Math.min(layout.bossCard.y + Math.floor(layout.bossCard.h / 2), Math.max(layout.bossCard.y + 1, from.rect.y));
		if (from.id === "user") {
			const startX = from.rect.x + from.rect.w;
			const endX = to.rect.x - 1;
			if (endX >= startX) {
				pushSegment(points, startX, from.rect.y);
				pushSegment(points, startX, y);
				pushSegment(points, endX, y);
				return { points, entryDir: "right" };
			}
		} else {
			const startX = from.rect.x - 1;
			const endX = to.rect.x + to.rect.w;
			if (startX >= endX) {
				pushSegment(points, startX, y);
				pushSegment(points, endX, to.rect.y);
				return { points, entryDir: "left" };
			}
		}
	}

	if ((from.id === "system" && to.id === "boss") || (from.id === "boss" && to.id === "system")) {
		const y = Math.min(layout.bossCard.y + Math.floor(layout.bossCard.h / 2), Math.max(layout.bossCard.y + 1, layout.systemNode.y));
		if (from.id === "system") {
			const startX = from.rect.x - 1;
			const endX = to.rect.x + to.rect.w;
			if (startX >= endX) {
				pushSegment(points, startX, from.rect.y);
				pushSegment(points, startX, y);
				pushSegment(points, endX, y);
				return { points, entryDir: "left" };
			}
		} else {
			const startX = from.rect.x + from.rect.w;
			const endX = to.rect.x - 1;
			if (endX >= startX) {
				pushSegment(points, startX, y);
				pushSegment(points, endX, to.rect.y);
				return { points, entryDir: "right" };
			}
		}
	}

	// 2. Direct links between ranks in the same column (both cards visible and inside one department column): leave the source card border, run through the gap in the column, land on the target card border.
	if (
		from.visible &&
		to.visible &&
		from.colIndex !== undefined &&
		from.colIndex === to.colIndex &&
		from.id !== "boss" &&
		to.id !== "boss"
	) {
		const goingDown = to.rect.y > from.rect.y;
		// Pool hub cards receive on their right top port (aligned with the header filler) and fan out from their bottom center,
		// giving a clear horizontal-then-down relay leg even to single-column row-1 members.
		const startX = from.isPoolHub && goingDown ? centerX(from.rect) : portX(from.rect);
		const endX = portX(to.rect);
		if (to.rect.y === from.rect.y) {
			// Adjacent left/right on the same row (two-column grid): exit the top border, cross the gap above, enter through the top border; if that row has scrolled above the viewport, fold back along the header row / bus.
			const portY = Math.max(layout.deptArea.y, topBorderY(from.rect));
			const gapY = Math.max(busY, portY - 1);
			pushSegment(points, startX, portY);
			pushSegment(points, startX, gapY);
			pushSegment(points, endX, gapY);
			pushSegment(points, endX, portY);
			return { points, entryDir: "down" };
		}
		const startY = goingDown ? bottomBorderY(from.rect) : topBorderY(from.rect);
		const exitGap = goingDown ? startY + 1 : startY - 1;
		const endY = goingDown ? topBorderY(to.rect) : bottomBorderY(to.rect);
		const entryGap = goingDown ? endY - 1 : endY + 1;
		pushSegment(points, startX, startY);
		if (Math.abs((from.rowIndex ?? 0) - (to.rowIndex ?? 0)) <= 1) {
			pushSegment(points, startX, exitGap);
			pushSegment(points, endX, exitGap);
			pushSegment(points, endX, endY);
			return { points, entryDir: goingDown ? "down" : "up" };
		}
		// Spanning several rows: run along this column's side vertical corridor to avoid crossing cards in between.
		const sideX = nearestCorridorX(layout, from.colIndex, false);
		pushSegment(points, startX, exitGap);
		pushSegment(points, sideX, exitGap);
		pushSegment(points, sideX, entryGap);
		pushSegment(points, endX, entryGap);
		pushSegment(points, endX, endY);
		return { points, entryDir: goingDown ? "down" : "up" };
	}

	// 3. Generic bus routing (via busY)
	const start = computeBusDeparture(layout, from, busY);
	const offscreenEdge = to.offscreen ? computeOffscreenEdge(layout, to) : undefined;

	for (const pt of start) pushSegment(points, pt.x, pt.y);

	if (offscreenEdge) {
		// Flying to an off-screen target: run along the bus to the edge, then turn to the edge direction marker.
		pushSegment(points, offscreenEdge.x, busY);
		pushSegment(points, offscreenEdge.x, offscreenEdge.y);
		const dir: ArrowDirection =
			offscreenEdge.side === "left"
				? "left"
				: offscreenEdge.side === "right"
					? "right"
					: offscreenEdge.side === "up"
						? "up"
						: "down";
		return { points, entryDir: dir, offscreenEdge };
	}

	const arrival = computeBusArrival(layout, to, busY);
	for (const pt of arrival.waypoints) pushSegment(points, pt.x, pt.y);
	return { points, entryDir: arrival.entryDir };
}

function isTopZone(anchor: NodeAnchor): boolean {
	return anchor.id === "boss" || anchor.id === "user" || anchor.id === "system";
}

function computeBusDeparture(layout: ViewLayout, from: NodeAnchor, busY: number): GridPoint[] {
	if (from.id === "boss") {
		// The boss card's bottom border sits right above the bus: start from the middle of the bottom border.
		const sx = centerX(from.rect);
		return [
			{ x: sx, y: Math.min(busY, bottomBorderY(from.rect)) },
			{ x: sx, y: busY },
		];
	}
	if (isTopZone(from)) {
		const sx = centerX(from.rect);
		const sy = Math.min(busY, from.rect.y + from.rect.h);
		return [
			{ x: sx, y: sy },
			{ x: sx, y: busY },
		];
	}
	if (from.offscreen) {
		const edge = computeOffscreenEdge(layout, from);
		return [
			{ x: edge.x, y: edge.y },
			{ x: edge.x, y: busY },
		];
	}
	const sx = anchorPortX(from);
	const cardsTop = layout.deptArea.y + 1;
	const rowY = exitCorridorY(layout, from);
	// First row (or cards already scrolled to the very top of the viewport / clipped at the top): go straight up to the bus without crossing the header row or borrowing the inter-column corridor.
	if ((from.rowIndex ?? 0) === 0 || from.rect.y <= cardsTop || rowY <= busY) {
		return [
			{ x: sx, y: Math.max(layout.deptArea.y, topBorderY(from.rect)) },
			{ x: sx, y: busY },
		];
	}
	const corrX = nearestCorridorX(layout, from.colIndex, false);
	return [
		{ x: sx, y: topBorderY(from.rect) },
		{ x: sx, y: rowY },
		{ x: corrX, y: rowY },
		{ x: corrX, y: busY },
	];
}

function computeBusArrival(
	layout: ViewLayout,
	to: NodeAnchor,
	busY: number,
): { waypoints: GridPoint[]; entryDir: ArrowDirection } {
	if (to.id === "boss") {
		const tx = centerX(to.rect);
		return {
			waypoints: [
				{ x: tx, y: busY },
				{ x: tx, y: Math.min(busY, bottomBorderY(to.rect)) },
			],
			entryDir: "up",
		};
	}
	if (isTopZone(to)) {
		const tx = centerX(to.rect);
		const ty = Math.min(busY, to.rect.y + to.rect.h);
		return {
			waypoints: [
				{ x: tx, y: busY },
				{ x: tx, y: ty },
			],
			entryDir: "up",
		};
	}
	const tx = anchorPortX(to);
	const cardsTop = layout.deptArea.y + 1;
	const entryY = Math.max(busY, to.rect.y - 1);
	if ((to.rowIndex ?? 0) === 0 || to.rect.y <= cardsTop || entryY <= busY + 1) {
		return {
			waypoints: [
				{ x: tx, y: busY },
				{ x: tx, y: Math.max(layout.deptArea.y, topBorderY(to.rect)) },
			],
			entryDir: "down",
		};
	}
	const corrX = nearestCorridorX(layout, to.colIndex, true);
	const rowY = entryCorridorY(layout, to);
	return {
		waypoints: [
			{ x: corrX, y: busY },
			{ x: corrX, y: rowY },
			{ x: tx, y: rowY },
			{ x: tx, y: topBorderY(to.rect) },
		],
		entryDir: "down",
	};
}

function computeOffscreenEdge(layout: ViewLayout, anchor: NodeAnchor): OffscreenEdge {
	const side = anchor.offscreen ?? "right";
	if (side === "left") {
		// Off-screen (other page) targets: the arrow stops on the edge corridor of the department header row, the direction marker is written inside the header row, and no card title is covered.
		return { side, x: Math.max(0, layout.deptArea.x - 1), y: layout.deptArea.y, label: anchor.label };
	}
	if (side === "right") {
		return { side, x: Math.min(layout.width - 1, layout.deptArea.x + layout.deptArea.w), y: layout.deptArea.y, label: anchor.label };
	}
	if (side === "up") {
		return { side, x: Math.max(1, Math.min(layout.width - 2, centerX(anchor.rect))), y: layout.deptArea.y, label: anchor.label };
	}
	return {
		side: "down",
		x: Math.max(1, Math.min(layout.width - 2, centerX(anchor.rect))),
		y: Math.max(layout.deptArea.y, layout.deptArea.y + layout.deptArea.h - 1),
		label: anchor.label,
	};
}

/** Used by list mode to detect whether a coordinate is near a card center. */
export function anchorCenter(rect: Rect): GridPoint {
	return { x: centerX(rect), y: centerY(rect) };
}
