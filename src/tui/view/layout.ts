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
	/** 当节点位于其他部门页或滚动区外时，标记它相对于视口的方向。 */
	offscreen?: "left" | "right" | "up" | "down";
	isManager?: boolean;
	/** 该卡片在栏内的垂直行序号（0 = 主管行或首行）。 */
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
	handoverCount?: number;
	rowIndex: number;
}

export interface ColumnLayout {
	dept: DepartmentView;
	colIndex: number;
	x: number;
	w: number;
	headerY: number;
	/** 卡片行之间的水平走廊 Y 坐标（可用于同栏或跨栏路由）。 */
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
	/** boss 下方消息总线的 Y 行（list 模式下为 undefined）。 */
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
	/** 列与列之间的垂直走廊 X 坐标（每两列间取中点，加最左/最右边缘通道）。 */
	colGapXs: number[];
	cards: CardPlacement[];
	/** 所有已知实体（user/boss/system/成员/部门收件箱）的锚点表。 */
	anchors: Map<string, NodeAnchor>;
	/** Tab 循环遍历顺序：`["boss", ...visibleAndAllMembers]`。 */
	focusOrder: string[];
}

/** 按终端尺寸选择四档布局模式。 */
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
	/** 界面语言：决定 `(你)` / `收件箱` 等锚点文案与它们占用的列宽（默认 en）。 */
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

	// 顶部 boss 区高度：宽屏 8 行（6 行内容）、标准 6 行（4 行内容）、紧凑 4 行、列表 3 行。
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

	// 「(你)」/「(you)」占用的列宽按实际文案量出来（zh `(你)` = 4 列 → 5，与旧值一致）。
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

	// 底部区域：底栏(1) + 时间线 + 暂离条(若有)。
	const hasRecalls = snapshot.recalls.length > 0 && H >= 14;
	const recallH = hasRecalls ? 1 : 0;

	let timelineH = 0;
	const remainingAfterTop = Math.max(1, H - 1 - deptTop - recallH);
	if (options.timelineMode === "expanded") {
		timelineH = Math.max(4, Math.min(Math.floor(remainingAfterTop * 0.45), remainingAfterTop - 3));
	} else if (options.timelineMode === "compact" && remainingAfterTop >= 6) {
		timelineH = mode === "wide" ? 5 : 3; // 1 行标题 + 2~4 行消息
	}
	timelineH = Math.max(0, Math.min(timelineH, Math.max(0, remainingAfterTop - 3)));

	const timelineRect: Rect | undefined = timelineH > 0
		? { x: 0, y: H - 1 - timelineH, w: W, h: timelineH }
		: undefined;
	const recallBar: Rect | undefined = hasRecalls
		? { x: 0, y: H - 1 - timelineH - recallH, w: W, h: 1 }
		: undefined;

	const deptAreaH = Math.max(1, H - 1 - timelineH - recallH - deptTop);
	// 左右各留 2 列：第 0 / W-1 列是外框竖线，第 1 / W-2 列是贴边走廊（连线不压外框）。
	const deptArea: Rect = { x: 2, y: deptTop, w: Math.max(1, W - 4), h: deptAreaH };

	// 建立基础锚点。
	const anchors = new Map<string, NodeAnchor>();
	anchors.set("user", { id: "user", label: pickLang(lang, TXT.node.you), rect: userNode, visible: mode !== "list" });
	anchors.set("boss", { id: "boss", label: "boss", rect: bossCard, visible: true });
	anchors.set("system", { id: "system", label: "⚙ steward", rect: systemNode, visible: mode !== "list" });
	anchors.set("steward", { id: "system", label: "⚙ steward", rect: systemNode, visible: mode !== "list" });

	const focusOrder: string[] = ["boss"];
	for (const dept of snapshot.departments) {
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

	// 计算部门分页与列宽。
	// 栏间留 3 列：中间那列是竖向走廊，连线两侧各空一格，不贴着卡片边框走。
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
		const hasTopSlot = Boolean(dept.manager) || dept.vacancy;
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

		// 下属网格：栏宽 ≥ 48 且非紧凑模式时每行排 2 张卡。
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

	// 把滚动偏移应用到可见卡片和行走廊。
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
		// 只要卡片与视口 [cardsTop, cardsBottom) 有交集即保留，渲染阶段按视口裁剪实现逐行平滑滚动。
		const visible = absY + rect.h > cardsTop && absY < cardsBottom;
		const inboxLabel = fill(lang, TXT.node.inbox, { dept: raw.deptName });
		const label = raw.member ? raw.member.codename : inboxLabel;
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
			rowIndex: raw.rowIndex,
			...(visible ? {} : { offscreen: offscreenSide }),
		});
		// 部门有在任主管时，`dept:<name>` 也锚定到主管卡片，便于交接箭头指向现任主管或空缺箱。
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

	// 登记屏外部门（左侧或右侧页）的所有成员，路由时指向屏幕左右边缘方向标。
	for (let dIdx = 0; dIdx < snapshot.departments.length; dIdx++) {
		if (dIdx >= pageStart && dIdx < pageEnd) continue;
		const dept = snapshot.departments[dIdx]!;
		const side: "left" | "right" = dIdx < pageStart ? "left" : "right";
		const edgeX = side === "left" ? deptArea.x : deptArea.x + deptArea.w - 1;
		const edgeY = deptArea.y + Math.min(2, Math.max(0, deptArea.h - 1));
		const edgeRect: Rect = { x: edgeX, y: edgeY, w: 1, h: 1 };
		if (dept.name) {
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
