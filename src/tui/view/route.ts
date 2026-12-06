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
	/** 从起点到终点的连续正交格点（含首尾）。 */
	points: GridPoint[];
	/** 抵达目标入口处的箭头朝向。 */
	entryDir: ArrowDirection;
	/** 当目标位于屏外时，在边缘显示的方向标。 */
	offscreenEdge?: OffscreenEdge;
}

function centerX(rect: Rect): number {
	return rect.x + Math.floor(rect.w / 2);
}

function centerY(rect: Rect): number {
	return rect.y + Math.floor(rect.h / 2);
}

/**
 * 成员卡片的连线端口列：取右侧（离右边框 3 格）而不是正中，
 * 这样竖线穿过部门标题行时落在 `┄┄┄` 填充上，不会盖住左侧的部门名与人数。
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

/** 追加一段正交折线（自动去重连续同点）。 */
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
 * 选一条离某列最近的垂直走廊 X（不会穿过卡片）。
 * 优先用栏间走廊而不是贴着外框的边缘走廊：首栏只能往右，其余栏走左侧。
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

/** 选一条目标卡片上方最近的水平走廊 Y。 */
function entryCorridorY(layout: ViewLayout, anchor: NodeAnchor): number {
	const col = anchor.colIndex !== undefined ? layout.columns[anchor.colIndex] : undefined;
	const above = anchor.rect.y - 1;
	if (col && col.rowGapYs.includes(above)) return above;
	if (layout.busY !== undefined && above <= layout.deptArea.y + 1) return layout.busY;
	return Math.max(layout.busY ?? 0, above);
}

/** 选一条起点卡片离开后走的水平走廊 Y。 */
function exitCorridorY(layout: ViewLayout, anchor: NodeAnchor): number {
	const col = anchor.colIndex !== undefined ? layout.columns[anchor.colIndex] : undefined;
	const above = anchor.rect.y - 1;
	if (col && col.rowGapYs.includes(above)) return above;
	if (layout.busY !== undefined && above <= layout.deptArea.y + 1) return layout.busY;
	return Math.max(layout.busY ?? 0, above);
}

/** 拐角字符集：细线（默认）与粗线（飞行中的彗星尾迹）。 */
export interface CornerSet {
	tl: string;
	tr: string;
	bl: string;
	br: string;
	cross: string;
}

export const THIN_CORNERS: CornerSet = { tl: "┌", tr: "┐", bl: "└", br: "┘", cross: "┼" };
export const HEAVY_CORNERS: CornerSet = { tl: "┏", tr: "┓", bl: "┗", br: "┛", cross: "╋" };

/** 计算正交路径上某一点应该画的线段或拐角字符。 */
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

/** 计算从 `fromId` 到 `toId` 的正交路由路径，尽量沿走廊走线，不穿卡片。 */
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

	// 1. 顶层快捷通道：user <-> boss 或 system <-> boss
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

	// 2. 同栏上下级直连（两个卡片都可见，且在同一部门栏内）：从源卡边框出发，走栏内空隙，落在目标卡边框上。
	if (
		from.visible &&
		to.visible &&
		from.colIndex !== undefined &&
		from.colIndex === to.colIndex &&
		from.id !== "boss" &&
		to.id !== "boss"
	) {
		const startX = portX(from.rect);
		const endX = portX(to.rect);
		if (to.rect.y === from.rect.y) {
			// 同一行左右相邻（双列网格）：从上边框出、经上方空隙、再从上边框进；若该行顶部已滚出视口，则沿标题行/总线折返。
			const portY = Math.max(layout.deptArea.y, topBorderY(from.rect));
			const gapY = Math.max(busY, portY - 1);
			pushSegment(points, startX, portY);
			pushSegment(points, startX, gapY);
			pushSegment(points, endX, gapY);
			pushSegment(points, endX, portY);
			return { points, entryDir: "down" };
		}
		const goingDown = to.rect.y > from.rect.y;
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
		// 跨越多行时沿本栏侧边垂直走廊走，避免穿过中间卡片。
		const sideX = nearestCorridorX(layout, from.colIndex, false);
		pushSegment(points, startX, exitGap);
		pushSegment(points, sideX, exitGap);
		pushSegment(points, sideX, entryGap);
		pushSegment(points, endX, entryGap);
		pushSegment(points, endX, endY);
		return { points, entryDir: goingDown ? "down" : "up" };
	}

	// 3. 通用总线路由（经由 busY）
	const start = computeBusDeparture(layout, from, busY);
	const offscreenEdge = to.offscreen ? computeOffscreenEdge(layout, to) : undefined;

	for (const pt of start) pushSegment(points, pt.x, pt.y);

	if (offscreenEdge) {
		// 飞向屏外目标：沿总线走到边缘，再转到边缘方向标。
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
		// boss 卡下边框正好压在总线上方：从下边框中点出发。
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
	// 首行（或已滚动到视口最顶部/顶部被裁剪的卡片）直接向上到总线，不横穿标题行也不借列间走廊。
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
		// 屏外（其他页）目标：箭头停在部门标题行的边缘走廊上，方向标写在标题行里，不压卡片标题。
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

/** 供 list 模式检测某坐标是否接近卡片中心。 */
export function anchorCenter(rect: Rect): GridPoint {
	return { x: centerX(rect), y: centerY(rect) };
}
