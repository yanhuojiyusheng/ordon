import { visibleWidth } from "@earendil-works/pi-tui";
import { type StewardLanguage, fill, pickLang, TXT } from "./text.js";
import type {
	DepartmentView,
	MemberView,
	Rect,
	SizeMode,
	TimelineMode,
	ViewSnapshot,
} from "./types.js";

export interface NodeAnchor {
	id: string;
	label: string;
	rect: Rect;
	visible: boolean;
	deptName?: string;
	colIndex?: number;
	/** When a node lives on another department page or outside the scroll area, mark its direction relative to the viewport. */
	offscreen?: "left" | "right" | "up" | "down";
	isManager?: boolean;
	/** True for a homogeneous pool's dispatcher/queue hub card at the top of a pool column. */
	isPoolHub?: boolean;
	/** Vertical row index of this card inside its column (0 = manager row or first row). */
	rowIndex?: number;
}

export interface CardPlacement {
	id: string;
	rect: Rect;
	deptName: string;
	colIndex: number;
	member?: MemberView;
	isManager?: boolean;
	isVacancy?: boolean;
	isPoolHub?: boolean;
	poolDept?: DepartmentView;
	handoverCount?: number;
	rowIndex: number;
}

export interface ColumnLayout {
	dept: DepartmentView;
	colIndex: number;
	x: number;
	w: number;
	headerY: number;
	/** Y coordinate of the horizontal corridor between card rows (usable for same-column or cross-column routing). */
	rowGapYs: number[];
}

export interface ViewLayout {
	width: number;
	height: number;
	mode: SizeMode;
	topBar: Rect;
	userNode: Rect;
	bossCard: Rect;
	systemNode: Rect;
	/** Y row of the message bus below boss (undefined in list mode). */
	busY: number | undefined;
	deptArea: Rect;
	recallBar: Rect | undefined;
	timelineRect: Rect | undefined;
	bottomBar: Rect;
	page: number;
	totalPages: number;
	colsPerPage: number;
	scrollY: number;
	maxScrollY: number;
	columns: ColumnLayout[];
	/** X coordinates of the vertical corridors between columns (midpoint of every pair, plus the leftmost/rightmost edge channels). */
	colGapXs: number[];
	cards: CardPlacement[];
	/** Anchor table of all known entities (user/boss/system/members/department inboxes). */
	anchors: Map<string, NodeAnchor>;
	/** Tab cycle order: `["boss", ...visibleAndAllMembers]`. */
	focusOrder: string[];
}

/** Choose one of the four layout modes from the terminal size. */
export function sizeModeFor(width: number, height: number): SizeMode {
	if (width >= 120 && height >= 36) return "wide";
	if (width >= 80 && height >= 24) return "standard";
	if (width >= 60 && height >= 18) return "compact";
	return "list";
}

export interface LayoutOptions {
	page: number;
	scrollY: number;
	timelineMode: TimelineMode;
	/** UI language: decides anchor labels such as `(you)` / `inbox` and the column width they occupy (defaults to en). */
	lang?: StewardLanguage;
}

export function computeLayout(
	snapshot: ViewSnapshot,
	width: number,
	height: number,
	options: LayoutOptions,
): ViewLayout {
	const W = Math.max(20, Math.floor(width));
	const H = Math.max(10, Math.floor(height));
	const mode = sizeModeFor(W, H);
	const lang = options.lang ?? "en";

	const topBar: Rect = { x: 0, y: 0, w: W, h: 1 };
	const bottomBar: Rect = { x: 0, y: H - 1, w: W, h: 1 };

	// Height of the top boss area: wide 8 rows (6 rows of content), standard 6 rows (4 rows), compact 4 rows, list 3 rows.
	const bossH = mode === "wide" ? 8 : mode === "standard" ? 6 : mode === "compact" ? 4 : 3;
	const bossY = 1;
	const sideNodeW = mode === "list" ? 0 : mode === "compact" ? 8 : 13;
	const bossMaxW = mode === "wide" ? 72 : mode === "standard" ? 64 : W - 2;
	const bossW = Math.max(
		Math.min(W - 2, 24),
		Math.min(bossMaxW, W - sideNodeW * 2 - 4),
	);
	const bossX = Math.max(1, Math.floor((W - bossW) / 2));
	const bossCard: Rect = { x: bossX, y: bossY, w: bossW, h: bossH };

	// The column width taken by the focus marker is measured from the actual label (the zh focus marker is 4 cells → 5, matching the legacy value).

	const userLabelW = Math.max(5, visibleWidth(fill(lang, TXT.node.youParen, {})) + 1);
	const userW = Math.min(userLabelW, Math.max(4, bossX - 3));
	const userNode: Rect = {
		x: 2,
		y: bossY + Math.min(1, bossH - 1),
		w: userW,
		h: 1,
	};

	const sysAvail = W - (bossX + bossW) - 3;
	const sysW = Math.min(10, Math.max(5, sysAvail));
	const systemNode: Rect = {
		x: Math.max(bossX + bossW + 1, W - sysW - 2),
		y: bossY + Math.min(1, bossH - 1),
		w: sysW,
		h: 1,
	};

	const busY = mode === "list" ? undefined : bossY + bossH;
	const deptTop = busY !== undefined ? busY + 1 : bossY + bossH;

	// Bottom area: bottom bar (1) + timeline + away bar (if any).
	const hasRecalls = snapshot.recalls.length > 0 && H >= 14;
	const recallH = hasRecalls ? 1 : 0;

	let timelineH = 0;
	const remainingAfterTop = Math.max(1, H - 1 - deptTop - recallH);
	if (options.timelineMode === "expanded") {
		timelineH = Math.max(4, Math.min(Math.floor(remainingAfterTop * 0.45), remainingAfterTop - 3));
	} else if (options.timelineMode === "compact" && remainingAfterTop >= 6) {
		timelineH = mode === "wide" ? 5 : 3; // timelineH = mode === "wide" ? 5 : 3; // 1 header row + 2~4 message rows
	}
	timelineH = Math.max(0, Math.min(timelineH, Math.max(0, remainingAfterTop - 3)));

	const timelineRect: Rect | undefined = timelineH > 0
		? { x: 0, y: H - 1 - timelineH, w: W, h: timelineH }
		: undefined;
	const recallBar: Rect | undefined = hasRecalls
		? { x: 0, y: H - 1 - timelineH - recallH, w: W, h: 1 }
		: undefined;

	const deptAreaH = Math.max(1, H - 1 - timelineH - recallH - deptTop);
	// Leave 2 columns on each side: columns 0 / W-1 are the outer frame verticals, columns 1 / W-2 are the edge corridors (links never cover the frame).
	const deptArea: Rect = { x: 2, y: deptTop, w: Math.max(1, W - 4), h: deptAreaH };

	// Build the base anchors.
	const anchors = new Map<string, NodeAnchor>();
	anchors.set("user", { id: "user", label: pickLang(lang, TXT.node.you), rect: userNode, visible: mode !== "list" });
	anchors.set("boss", { id: "boss", label: "boss", rect: bossCard, visible: true });
	anchors.set("system", { id: "system", label: "⚙ steward", rect: systemNode, visible: mode !== "list" });
	anchors.set("steward", { id: "system", label: "⚙ steward", rect: systemNode, visible: mode !== "list" });

	const focusOrder: string[] = ["boss"];
	for (const dept of snapshot.departments) {
		if (mode !== "list" && dept.kind === "pool" && dept.name) focusOrder.push(dept.name);
		for (const member of dept.members) focusOrder.push(member.name);
	}

	if (mode === "list") {
		return computeListLayout({
			snapshot,
			width: W,
			height: H,
			mode,
			topBar,
			userNode,
			bossCard,
			systemNode,
			busY,
			deptArea,
			recallBar,
			timelineRect,
			bottomBar,
			anchors,
			focusOrder,
			scrollY: options.scrollY,
		});
	}

	// Compute department pages and column widths.
	// Leave 3 columns between columns: the middle cell is the vertical corridor, leaving one cell free on each side of a link so it does not hug the card border.
	const colGap = 3;
	const minColW = mode === "compact" ? 22 : 26;
	const deptCount = snapshot.departments.length;
	const colsPerPage = Math.max(1, Math.floor((deptArea.w + colGap) / (minColW + colGap)));
	const totalPages = Math.max(1, Math.ceil(Math.max(1, deptCount) / colsPerPage));
	const page = Math.max(0, Math.min(options.page, totalPages - 1));
	const pageStart = page * colsPerPage;
	const pageEnd = Math.min(deptCount, pageStart + colsPerPage);
	const visibleDepts = snapshot.departments.slice(pageStart, pageEnd);

	const activeCols = Math.max(1, visibleDepts.length);
	const totalGapW = (activeCols - 1) * colGap;
	const baseColW = Math.floor((deptArea.w - totalGapW) / activeCols);
	const extraCols = deptArea.w - totalGapW - baseColW * activeCols;

	const cardH = mode === "wide" ? 7 : mode === "standard" ? 5 : 2;
	const rowGap = 1;
	const headerH = 1;
	const cardsTop = deptArea.y + headerH;
	const viewportH = Math.max(1, deptArea.h - headerH);

	const columns: ColumnLayout[] = [];
	const colGapXs: number[] = [deptArea.x - 1];
	const rawCards: CardPlacement[] = [];

	let curX = deptArea.x;
	let maxContentH = 0;

	visibleDepts.forEach((dept, idx) => {
		const colW = baseColW + (idx < extraCols ? 1 : 0);
		if (idx > 0) colGapXs.push(curX - 2);
		const rowGapYs: number[] = [];

		let relY = 0;
		let rowIndex = 0;
		const hasTopSlot = Boolean(dept.manager) || dept.vacancy || dept.kind === "pool";
		let restMembers = dept.members;

		if (dept.vacancy && dept.name) {
			const vacH = mode === "compact" ? 2 : 3;
			rawCards.push({
				id: `dept:${dept.name}`,
				rect: { x: curX, y: relY, w: colW, h: vacH },
				deptName: dept.name,
				colIndex: idx,
				isVacancy: true,
				handoverCount: dept.handoverCount,
				rowIndex: rowIndex++,
			});
			relY += vacH;
			if (restMembers.length > 0) {
				rowGapYs.push(relY);
				relY += rowGap;
			}
		} else if (dept.kind === "pool") {
			const hubH = mode === "compact" ? 2 : 3;
			rawCards.push({
				id: dept.name,
				rect: { x: curX, y: relY, w: colW, h: hubH },
				deptName: dept.name,
				colIndex: idx,
				isPoolHub: true,
				poolDept: dept,
				rowIndex: rowIndex++,
			});
			relY += hubH;
			if (restMembers.length > 0) {
				rowGapYs.push(relY);
				relY += rowGap;
			}
		} else if (dept.manager) {
			const mgr = dept.members.find((m) => m.name === dept.manager);
			if (mgr) {
				rawCards.push({
					id: mgr.name,
					rect: { x: curX, y: relY, w: colW, h: cardH },
					deptName: dept.name,
					colIndex: idx,
					member: mgr,
					isManager: true,
					rowIndex: rowIndex++,
				});
				restMembers = dept.members.filter((m) => m.name !== mgr.name);
				relY += cardH;
				if (restMembers.length > 0) {
					rowGapYs.push(relY);
					relY += rowGap;
				}
			}
		}

		// Subordinate grid: 2 cards per row when the column width is ≥ 48 and not in compact mode.
		const subCols = mode !== "compact" && colW >= 48 ? 2 : 1;
		const subGap = 1;
		const subW = subCols === 2 ? Math.floor((colW - subGap) / 2) : colW;

		for (let i = 0; i < restMembers.length; i += subCols) {
			if (i > 0) {
				rowGapYs.push(relY);
				relY += rowGap;
			}
			for (let s = 0; s < subCols && i + s < restMembers.length; s++) {
				const member = restMembers[i + s]!;
				const sx = curX + s * (subW + subGap);
				const sw = s === subCols - 1 && subCols === 2 ? colW - subW - subGap : subW;
				rawCards.push({
					id: member.name,
					rect: { x: sx, y: relY, w: sw, h: cardH },
					deptName: dept.name,
					colIndex: idx,
					member,
					isManager: false,
					rowIndex: hasTopSlot ? rowIndex : rowIndex,
				});
			}
			rowIndex++;
			relY += cardH;
		}

		maxContentH = Math.max(maxContentH, relY);
		columns.push({
			dept,
			colIndex: idx,
			x: curX,
			w: colW,
			headerY: deptArea.y,
			rowGapYs,
		});
		curX += colW + colGap;
	});
	colGapXs.push(deptArea.x + deptArea.w);

	const maxScrollY = Math.max(0, maxContentH - viewportH);
	const scrollY = Math.max(0, Math.min(options.scrollY, maxScrollY));

	// Apply the scroll offset to visible cards and row corridors.
	const cards: CardPlacement[] = [];
	for (const col of columns) {
		col.rowGapYs = col.rowGapYs
			.map((ry) => cardsTop + ry - scrollY)
			.filter((y) => y >= cardsTop && y < deptArea.y + deptArea.h);
	}

	const cardsBottom = deptArea.y + deptArea.h;
	for (const raw of rawCards) {
		const absY = cardsTop + raw.rect.y - scrollY;
		const rect: Rect = { ...raw.rect, y: absY };
		// Keep any card intersecting the viewport [cardsTop, cardsBottom); the render stage clips per row to give smooth row-by-row scrolling.
		const visible = absY + rect.h > cardsTop && absY < cardsBottom;
		const inboxLabel = fill(lang, TXT.node.inbox, { dept: raw.deptName });
		const label = raw.member
			? raw.member.codename
			: raw.isPoolHub && raw.poolDept
				? `⊞ ${raw.poolDept.label}`
				: inboxLabel;
		if (visible) {
			cards.push({ ...raw, rect });
		}
		const offscreenSide = absY + rect.h <= cardsTop ? "up" : "down";
		anchors.set(raw.id, {
			id: raw.id,
			label,
			rect,
			visible,
			deptName: raw.deptName,
			colIndex: raw.colIndex,
			isManager: raw.isManager,
			...(raw.isPoolHub ? { isPoolHub: true } : {}),
			rowIndex: raw.rowIndex,
			...(visible ? {} : { offscreen: offscreenSide }),
		});
		// When a department has an acting manager, `dept:<name>` also anchors to the manager card so handoff arrows point at the current manager or the vacancy box.
		if (raw.isManager && raw.deptName) {
			anchors.set(`dept:${raw.deptName}`, {
				id: `dept:${raw.deptName}`,
				label: fill(lang, TXT.node.inbox, { dept: raw.deptName }),
				rect,
				visible,
				deptName: raw.deptName,
				colIndex: raw.colIndex,
				isManager: true,
				rowIndex: raw.rowIndex,
				...(visible ? {} : { offscreen: offscreenSide }),
			});
		}
	}

	// Register every member of off-screen departments (left or right pages) so routing points at the left/right edge markers.
	for (let dIdx = 0; dIdx < snapshot.departments.length; dIdx++) {
		if (dIdx >= pageStart && dIdx < pageEnd) continue;
		const dept = snapshot.departments[dIdx]!;
		const side: "left" | "right" = dIdx < pageStart ? "left" : "right";
		const edgeX = side === "left" ? deptArea.x : deptArea.x + deptArea.w - 1;
		const edgeY = deptArea.y + Math.min(2, Math.max(0, deptArea.h - 1));
		const edgeRect: Rect = { x: edgeX, y: edgeY, w: 1, h: 1 };
		if (dept.name && dept.kind === "pool") {
			anchors.set(dept.name, {
				id: dept.name,
				label: `⊞ ${dept.label}`,
				rect: edgeRect,
				visible: false,
				deptName: dept.name,
				isPoolHub: true,
				offscreen: side,
			});
		} else if (dept.name) {
			anchors.set(`dept:${dept.name}`, {
				id: `dept:${dept.name}`,
				label: fill(lang, TXT.node.inbox, { dept: dept.label }),
				rect: edgeRect,
				visible: false,
				deptName: dept.name,
				offscreen: side,
			});
		}
		for (const member of dept.members) {
			anchors.set(member.name, {
				id: member.name,
				label: `${dept.label}·${member.codename}`,
				rect: edgeRect,
				visible: false,
				deptName: dept.name,
				offscreen: side,
			});
		}
	}

	return {
		width: W,
		height: H,
		mode,
		topBar,
		userNode,
		bossCard,
		systemNode,
		busY,
		deptArea,
		recallBar,
		timelineRect,
		bottomBar,
		page,
		totalPages,
		colsPerPage,
		scrollY,
		maxScrollY,
		columns,
		colGapXs,
		cards,
		anchors,
		focusOrder,
	};
}

function computeListLayout(input: {
	snapshot: ViewSnapshot;
	width: number;
	height: number;
	mode: SizeMode;
	topBar: Rect;
	userNode: Rect;
	bossCard: Rect;
	systemNode: Rect;
	busY: number | undefined;
	deptArea: Rect;
	recallBar: Rect | undefined;
	timelineRect: Rect | undefined;
	bottomBar: Rect;
	anchors: Map<string, NodeAnchor>;
	focusOrder: string[];
	scrollY: number;
}): ViewLayout {
	const flat: Array<{ dept: DepartmentView; member: MemberView; isManager: boolean }> = [];
	for (const dept of input.snapshot.departments) {
		for (const member of dept.members) {
			flat.push({ dept, member, isManager: dept.manager === member.name });
		}
	}
	const maxScrollY = Math.max(0, flat.length - input.deptArea.h);
	const scrollY = Math.max(0, Math.min(input.scrollY, maxScrollY));
	const cards: CardPlacement[] = [];

	flat.forEach((entry, idx) => {
		const y = input.deptArea.y + idx - scrollY;
		const rect: Rect = { x: input.deptArea.x, y, w: input.deptArea.w, h: 1 };
		const visible = y >= input.deptArea.y && y < input.deptArea.y + input.deptArea.h;
		if (visible) {
			cards.push({
				id: entry.member.name,
				rect,
				deptName: entry.dept.name,
				colIndex: 0,
				member: entry.member,
				isManager: entry.isManager,
				rowIndex: idx,
			});
		}
		input.anchors.set(entry.member.name, {
			id: entry.member.name,
			label: entry.member.codename,
			rect,
			visible,
			deptName: entry.dept.name,
			colIndex: 0,
			isManager: entry.isManager,
			rowIndex: idx,
			...(visible ? {} : { offscreen: y < input.deptArea.y ? "up" : "down" }),
		});
	});

	return {
		width: input.width,
		height: input.height,
		mode: input.mode,
		topBar: input.topBar,
		userNode: input.userNode,
		bossCard: input.bossCard,
		systemNode: input.systemNode,
		busY: input.busY,
		deptArea: input.deptArea,
		recallBar: input.recallBar,
		timelineRect: input.timelineRect,
		bottomBar: input.bottomBar,
		page: 0,
		totalPages: 1,
		colsPerPage: 1,
		scrollY,
		maxScrollY,
		columns: [],
		colGapXs: [],
		cards,
		anchors: input.anchors,
		focusOrder: input.focusOrder,
	};
}
