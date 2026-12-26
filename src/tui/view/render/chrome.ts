import { visibleWidth } from "@earendil-works/pi-tui";
import { planCounts } from "../../../workflow/task-plan.js";
import type { Canvas, CellStyle } from "../canvas.js";
import type { ViewLayout } from "../layout.js";
import {
	filterLabel,
	filterMessages,
	formatClock,
	formatCost,
	formatDuration,
	formatTokens,
	messageKindLabel,
} from "../messages.js";
import type { ViewPalette } from "../palette.js";
import { roleTasksOf } from "../task-tree.js";
import { fill, pickLang, type StewardLanguage, TXT } from "../text.js";
import type { DetailMode, Rect, ViewSnapshot, WfDetailMode } from "../types.js";
import { workflowSelectedNode } from "../wf-pane.js";
import { passesFilter, phaseLabel } from "./shared.js";
import type { RenderState } from "./types.js";

export function drawTopBar(
	canvas: Canvas,
	snapshot: ViewSnapshot,
	layout: ViewLayout,
	palette: ViewPalette,
	state: RenderState,
): void {
	const { w } = layout.topBar;
	const borderStyle = palette.style("borderMuted");
	const lang = state.lang ?? "en";
	const hChar = palette.ascii ? "-" : "─";
	canvas.setCell(0, 0, palette.ascii ? "+" : "╭", borderStyle);
	canvas.drawHLine(1, 0, Math.max(0, w - 2), hChar, borderStyle);
	canvas.setCell(w - 1, 0, palette.ascii ? "+" : "╮", borderStyle);

	const rightText = ` ${formatCost(snapshot.totalCost)} · ${formatTokens(snapshot.totalTokens)} ${hChar} ${formatClock(state.now)} `;
	const rightW = Math.min(visibleWidth(rightText), Math.floor(w / 2));
	const rightX = Math.max(2, w - 1 - rightW);
	canvas.drawText(rightX, 0, rightText, palette.style("muted"), rightW, false, palette.ascii);

	let x = 2;
	const maxLeftX = Math.max(x, rightX - 1);
	x += canvas.drawText(x, 0, ` pi-steward · ${snapshot.project} `, palette.style("accent", { bold: true }), maxLeftX - x, true, palette.ascii);

	const alertIcon = palette.ascii ? "!" : "⚠";
	const alertBadge = snapshot.alertCount > 0 ? ` ${alertIcon}${snapshot.alertCount} ` : undefined;
	const alertBadgeW = alertBadge ? visibleWidth(alertBadge) : 0;

	const taskBadge = snapshot.tasks.length > 0
		? fill(lang, state.tasksOpen ? TXT.topBar.tasksOpen : TXT.topBar.tasksIdle, { n: snapshot.tasks.length })
		: undefined;
	// Reserve the real width of whichever badges fit before laying out the title: reserving unconditionally would
	// push the title budget <= 0 when a badge cannot fit, while omitting alertBadgeW lets an alert push taskBadge off.
	const taskBadgeW = taskBadge ? visibleWidth(taskBadge) : 0;
	const avail = maxLeftX - x;
	const reserveAlertW = alertBadge && avail >= alertBadgeW ? alertBadgeW : 0;
	const reserveTaskW = taskBadge && avail - reserveAlertW >= taskBadgeW ? taskBadgeW : 0;
	const titleBudget = avail - reserveAlertW - reserveTaskW;

	if (snapshot.taskTitle && titleBudget > 6) {
		const bossCounts = snapshot.boss.plan?.steps.length ? planCounts(snapshot.boss.plan) : undefined;
		const tag = bossCounts
			? fill(lang, TXT.unit.steps, bossCounts)
			: snapshot.draftPhase
				? phaseLabel(snapshot.draftPhase, lang)
				: undefined;
		const taskStr = `${hChar} ${snapshot.taskTitle}${tag ? ` (${tag})` : ""} `;
		x += canvas.drawText(x, 0, taskStr, palette.style("text"), titleBudget, true, palette.ascii);
	}

	if (alertBadge && x + alertBadgeW <= maxLeftX) {
		const blink = Math.floor(state.now / 500) % 2 === 0;
		const alertStyle = palette.style("warning", { bold: true, inverse: blink });
		x += canvas.drawText(x, 0, alertBadge, alertStyle, maxLeftX - x, false, palette.ascii);
	}

	if (taskBadge && x + taskBadgeW <= maxLeftX) {
		const taskStyle = state.tasksOpen
			? palette.style("accent", { bold: true, inverse: true })
			: palette.style("success", { bold: true });
		x += canvas.drawText(x, 0, taskBadge, taskStyle, maxLeftX - x, false, palette.ascii);
	}
}

/** The two vertical lines of the outer frame (top bar, timeline header and bottom bar each draw their own corners). */
export function drawFrame(canvas: Canvas, layout: ViewLayout, palette: ViewPalette): void {
	const style = palette.style("borderMuted");
	const v = palette.ascii ? "|" : "│";
	const len = Math.max(0, layout.height - 2);
	canvas.drawVLine(0, 1, len, v, style);
	canvas.drawVLine(layout.width - 1, 1, len, v, style);
}

export function drawBusLine(canvas: Canvas, layout: ViewLayout, palette: ViewPalette): void {
	if (layout.busY === undefined) return;
	const y = layout.busY;
	const busChar = palette.ascii ? "=" : "═";
	const busStyle = palette.style("borderMuted");
	canvas.drawHLine(1, y, Math.max(0, layout.width - 2), busChar, busStyle);
	// Both ends of the bus connect to the outer frame.
	canvas.setCell(0, y, palette.ascii ? "+" : "╞", busStyle);
	canvas.setCell(layout.width - 1, y, palette.ascii ? "+" : "╡", busStyle);
}

/**
 * Label slot at the right end of the bus:
 * - while messages are in flight it shows the newest one as "sender → receiver · type", colored like the arrow;
 * - otherwise it shows "message bus".
 */
export function drawBusLabel(
	canvas: Canvas,
	layout: ViewLayout,
	palette: ViewPalette,
	state: RenderState | undefined,
	selectedRelatedIds?: ReadonlySet<string>,
): void {
	if (layout.busY === undefined || layout.width < 30) return;
	const y = layout.busY;
	const ascii = palette.ascii;
	const arrowR = palette.icons.arrow.right;
	const lang: StewardLanguage = state?.lang ?? "en";
	let segs: Array<[string, CellStyle]> = [[pickLang(lang, TXT.message.busLabel), palette.style("dim")]];
	if (state) {
		const flying = state.arrows
			.filter((a) => a.phase !== "afterglow" && passesFilter(a.msg, state.filter, state.selectedId, selectedRelatedIds))
			.sort((a, b) => b.msg.ts - a.msg.ts)[0];
		if (flying) {
			const vis = palette.messageVisual(flying.msg.kind, flying.msg.ok);
			const kind = messageKindLabel(flying.msg.kind, flying.msg.ok, lang);
			const more = state.arrows.length > 1 ? ` +${state.arrows.length - 1}` : "";
			segs = [
				[` ${arrowR} ${flying.msg.fromLabel} ${ascii ? "->" : "→"} ${flying.msg.toLabel} `, { ...vis.style, bold: true }],
				[`· ${kind}${flying.count > 1 ? ` ×${flying.count}` : ""}${more} `, palette.style("muted")],
			];
		}
	}
	const maxW = Math.max(10, Math.floor(layout.width * 0.6));
	const total = Math.min(maxW, segs.reduce((sum, [text]) => sum + visibleWidth(text), 0));
	let x = Math.max(2, layout.width - total - 4);
	const end = x + total;
	for (const [text, style] of segs) {
		if (x >= end) break;
		x += canvas.drawText(x, y, text, style, end - x, true, ascii);
	}
}

export function drawRecallBar(
	canvas: Canvas,
	snapshot: ViewSnapshot,
	rect: Rect,
	palette: ViewPalette,
	now: number,
	lang: StewardLanguage = "en",
): void {
	const dash = palette.ascii ? "-" : "┄";
	const items = snapshot.recalls.map((r) => {
		const remain = Math.max(0, r.deadline - now);
		return fill(lang, TXT.recall.item, { name: r.codename, dur: formatDuration(remain) });
	});
	const line = fill(lang, TXT.recall.bar, { dash, items: items.join(" · ") });
	canvas.drawText(rect.x + 1, rect.y, line, palette.style("muted", { dim: true }), Math.max(1, rect.w - 2), true, palette.ascii);
}

export function drawTimeline(
	canvas: Canvas,
	snapshot: ViewSnapshot,
	rect: Rect,
	palette: ViewPalette,
	state: RenderState,
	selectedRelatedIds?: ReadonlySet<string>,
): void {
	const hChar = palette.ascii ? "-" : "─";
	const borderStyle = palette.style("borderMuted");
	canvas.setCell(0, rect.y, palette.ascii ? "+" : "├", borderStyle);
	canvas.drawHLine(1, rect.y, Math.max(0, rect.w - 2), hChar, borderStyle);
	canvas.setCell(rect.w - 1, rect.y, palette.ascii ? "+" : "┤", borderStyle);

	const lang = state.lang ?? "en";
	const unreadPart = snapshot.unreadWhileClosed > 0 ? fill(lang, TXT.timeline.unread, { n: snapshot.unreadWhileClosed }) : "";
	const header = fill(lang, TXT.timeline.header, { filter: filterLabel(state.filter, lang), unread: unreadPart });
	canvas.drawText(2, rect.y, header, palette.style("muted", { bold: true }), Math.max(1, rect.w - 4), true, palette.ascii);

	const filtered = filterMessages(snapshot.messages, state.filter, state.selectedId, selectedRelatedIds);
	const rows = Math.max(0, rect.h - 1);
	if (rows === 0) return;

	if (filtered.length === 0) {
		canvas.drawText(2, rect.y + 1, pickLang(lang, TXT.timeline.empty), palette.style("dim"), Math.max(1, rect.w - 4), true, palette.ascii);
		return;
	}

	// Newest message first.
	const reversed = filtered.slice().reverse();
	const cursor = Math.max(0, Math.min(state.timelineCursor, reversed.length - 1));
	const startIdx =
		state.timelineMode === "expanded" ? Math.max(0, Math.min(cursor - Math.floor(rows / 2), reversed.length - rows)) : 0;

	for (let i = 0; i < rows; i++) {
		const idx = startIdx + i;
		const msg = reversed[idx];
		if (!msg) break;
		const y = rect.y + 1 + i;
		const isCursor = state.timelineMode === "expanded" && idx === cursor;
		const vis = palette.messageVisual(msg.kind, msg.ok);

		let x = 1;
		const maxX = rect.w - 1;
		const prefix = isCursor ? (palette.ascii ? ">" : "▸") : " ";
		x += canvas.drawText(x, y, `${prefix}${formatClock(msg.ts, true)} `, isCursor ? palette.style("accent", { bold: true }) : palette.style("dim"), maxX - x, false, palette.ascii);

		const arrowStr = palette.ascii ? "->" : "→";
		const routeStr = `${msg.fromLabel} ${arrowStr} ${msg.toLabel} `;
		const routeCap = rect.w >= 110 ? 34 : 24;
		x += canvas.drawText(x, y, routeStr, isCursor ? palette.style("text", { bold: true }) : palette.style("text"), Math.min(routeCap, maxX - x), true, palette.ascii);

		const tag = `[${messageKindLabel(msg.kind, msg.ok, lang)}] `;
		x += canvas.drawText(x, y, tag, vis.style, maxX - x, false, palette.ascii);

		const body = msg.detail ?? msg.summary;
		const bodyStyle: CellStyle = msg.kind === "system" ? palette.systemStyle() : isCursor ? palette.style("text", { bold: true }) : palette.style("muted");
		canvas.drawText(x, y, body, bodyStyle, maxX - x, true, palette.ascii);
	}
}

export function drawBottomBar(
	canvas: Canvas,
	snapshot: ViewSnapshot,
	layout: ViewLayout,
	palette: ViewPalette,
	state: RenderState,
): void {
	const { y, w } = layout.bottomBar;
	const borderStyle = palette.style("borderMuted");
	const hChar = palette.ascii ? "-" : "─";
	canvas.setCell(0, y, palette.ascii ? "+" : "╰", borderStyle);
	canvas.drawHLine(1, y, Math.max(0, w - 2), hChar, borderStyle);
	canvas.setCell(w - 1, y, palette.ascii ? "+" : "╯", borderStyle);

	// [key, description, priority]: 0 is mandatory (the close/back key of the current page); larger numbers yield their slot first.
	// The yield order is fixed: `Esc` (always kept) → `h help` → `k tasks` → remaining extra hints.
	// Every group is "key + space + full description" and is placed or yielded as a whole, never cut in half at any width.
	// The `q` of the detail pages (member detail / task detail) only goes back one level like `Esc`, so it joins the mandatory set,
	// leaving the saved width to the hints below that may actually need to yield.
	type Hint = [key: string, label: string, priority: number];
	const lang = state.lang ?? "en";
	const K = (key: keyof typeof TXT.keys) => pickLang(lang, TXT.keys[key]);
	let hints: Hint[];
	if (state.tasksOpen) {
		if (state.tasksDetailOpen) {
			if (state.tasksTab === "workflows") {
				const sel = workflowSelectedNode(snapshot.workflows ?? [], state.wf);
				const mode: WfDetailMode = state.wfDetailMode ?? "output";
				if (sel?.node.kind === "run" || sel?.node.kind === "join") {
					hints = [
						["Esc/q", K("back"), 0],
						["↑↓", K("scrollLog"), 4],
					];
				} else if (mode === "task") {
					// Opened from graph focus (`t`): Esc leaves the detail and lands on the graph, so only the output → task path returns to output.
					hints = [
						["Esc/q", K(state.wfDetailEnteredViaTask ? "back" : "wfBackOutput"), 0],
						["↑↓", K("scroll"), 4],
						["t", K("wfNodeOutput"), 5],
					];
				} else {
					hints = [
						["Esc/q", K("back"), 0],
						["↑↓", K("scrollLog"), 4],
						...(sel?.node.kind === "agent"
							? ([
									["t", K("wfNodeTask"), 5],
									["e", state.wfDetailExpanded ? K("foldTools") : K("expandTools"), 6],
								] as Hint[])
							: []),
					];
				}
			} else {
				hints = [["Esc/q", K("backToList"), 0], ["↑↓", K("scroll"), 4]];
			}
		} else if (state.tasksTab === "workflows") {
			const sel = workflowSelectedNode(snapshot.workflows ?? [], state.wf);
			hints = state.wf?.codeMode
				? [
						["Esc/c", K("wfGraphView"), 0],
						["↑↓", K("scroll"), 3],
						...(!state.wf?.overview ? ([["a", K("wfOverview"), 4]] as Hint[]) : []),
						["q", K("close"), 2],
					]
				: state.wf?.overview
					? [
							["Esc", K("wfNormalView"), 0],
							["←→↑↓", K("wfMoveNode"), 3],
							["Enter", K("wfNodeOutput"), 3],
							...(sel?.node.kind === "agent" ? ([["t", K("wfNodeTask"), 5]] as Hint[]) : []),
							["c", K("wfCodeView"), 3],
							["z", K("wfDensity"), 4],
							["q", K("close"), 2],
						]
					: state.wf?.focus === "graph"
						? [
								["Esc", K("wfBackList"), 0],
								["←→↑↓", K("wfMoveNode"), 4],
								["Enter", K("wfNodeOutput"), 4],
								...(sel?.node.kind === "agent" ? ([["t", K("wfNodeTask"), 5]] as Hint[]) : []),
								["c", K("wfCodeView"), 3],
								["a", K("wfOverview"), 3],
								["z", K("wfDensity"), 4],
								["q", K("close"), 2],
							]
						: [
								["Esc/k", K("backToMain"), 0],
								["Tab/←→", K("switchTab"), 4],
								["↑↓", K("select"), 4],
								["Enter", K("wfEnterGraph"), 4],
								["c", K("wfCodeView"), 3],
								["a", K("wfOverview"), 3],
								["z", K("wfDensity"), 4],
								["q", K("close"), 2],
							];
		} else {
			hints = [["Esc/k", K("backToMain"), 0], ["Tab/←→", K("switchTab"), 4], ["↑↓", K("select"), 4], ["Enter", K("details"), 4], ["q", K("close"), 2]];
		}
	} else if (state.detailId) {
		const isPool = state.detailId.startsWith("pool:");
		const mode: DetailMode = isPool
			? state.detailMode === "task_detail"
				? "task_detail"
				: "tasks"
			: (state.detailMode ?? "log");
		if (mode === "task_detail") {
			hints = [
				["Esc/q", K("backToTasks"), 0],
				["↑↓", K("scroll"), 4],
			];
		} else if (mode === "tasks") {
			hints = [
				["Esc/q", isPool ? K("back") : K("backToLog"), 0],
				["↑↓", K("select"), 4],
				["Enter", K("details"), 4],
			];
		} else {
			const roleCount = roleTasksOf(snapshot, state.detailId).length;
			hints = [
				["Esc/q", K("back"), 0],
				["↑↓", K("scrollLog"), 4],
				["t", fill(lang, TXT.keys.roleTasks, { n: roleCount }), 5],
				["e", state.detailExpanded ? K("foldTools") : K("expandTools"), 6],
			];
		}
	} else {
		// Array order is render order (in wide mode it matches the legacy hint order); priority only decides who yields first.
		hints = [
			["Esc", K("close"), 0],
			["Tab", K("pickMember"), 3],
			["Enter", K("details"), 4],
			["k", fill(lang, TXT.keys.tasks, { n: snapshot.tasks.length }), 2],
			["t", K("timeline"), 5],
			["f", K("filter"), 6],
			["r", K("replay"), 7],
			...(layout.totalPages > 1 ? ([["←→", K("paging"), 8]] as Hint[]) : []),
			...(layout.maxScrollY > 0 ? ([["↑↓", K("scroll"), 8]] as Hint[]) : []),
		];
	}
	// Advertise `h` only when the help overlay really fits at the current width: hide the whole item when it does not.
	// Since the hidden `h` item is not in `hints` at all, the fitting loop simply picks the placeable hints by priority.
	const helpVisible = helpOverlayGeometry(layout, palette.ascii, lang) !== undefined;
	if (helpVisible) hints.push(["h", K("help"), 1]);

	const sep = " · ";
	const cellW = ([key, label]: Hint) => visibleWidth(key) + 1 + visibleWidth(label);
	/**
	 * Total group width = the groups + separators between groups. The bottom bar takes 1 frame column on each side, the group area keeps 1 blank cell on the left
	 * and 2 unframed columns on the right, so the usable width is w - 5 (at the 20-column floor it leaves exactly the current-page exit key).
	 */
	const barW = (list: Hint[]) =>
		list.reduce((sum, hint) => sum + cellW(hint), 0) + Math.max(0, list.length - 1) * visibleWidth(sep);
	const capacity = w - 5;
	// Place in ascending priority order and stop at the first one that does not fit: yielding strictly decreases by priority,
	// so the bottom bar never becomes discontinuous (no low-priority group squeezing in while a high-priority one is missing).
	const kept = new Set<number>([0]);
	const candidates = hints
		.slice(1)
		.map((hint, i) => ({ hint, i: i + 1 }))
		.sort((a, b) => a.hint[2] - b.hint[2] || a.i - b.i);
	for (const { i } of candidates) {
		if (barW(hints.filter((_, idx) => kept.has(idx) || idx === i)) > capacity) break;
		kept.add(i);
	}
	const keyStyle = palette.style("accent", { bold: true });
	const labelStyle = palette.style("muted");
	const sepStyle = palette.style("dim");
	let x = 2;
	const end = w - 2;
	// Render the kept items in their original order: in wide mode both hint order and key bindings stay unchanged.
	let first = true;
	for (const [i, [key, label]] of hints.entries()) {
		if (!kept.has(i)) continue;
		if (!first) x += canvas.drawText(x, y, sep, sepStyle, end - x, false, palette.ascii);
		first = false;
		// Normal kept items all pass the width budget and never need an ellipsis; only at extremely narrow widths, when even the mandatory items do not fit,
		// does it fall back to ellipsis truncation to avoid overflowing the frame.
		x += canvas.drawText(x, y, key, keyStyle, end - x, false, palette.ascii);
		x += canvas.drawText(x, y, ` ${label}`, labelStyle, end - x, true, palette.ascii);
	}
}

/**
 * Geometry and visibility check of the help overlay: the bottom bar decides from it whether to advertise `h`, and drawing plus input key swallowing share it,
 * guaranteeing that "an advertised key is always visible" and "an overlay that cannot be drawn does not eat key presses".
 */
export function helpOverlayGeometry(
	layout: ViewLayout,
	ascii: boolean,
	lang: StewardLanguage = "en",
): { x: number; y: number; boxW: number; boxH: number; keyW: number } | undefined {
	const rows = helpRows(lang);
	const legend = helpLegend(ascii, lang);
	const keyW = Math.max(...rows.map(([key]) => visibleWidth(key)), ...legend.map(([key]) => visibleWidth(key))) + 2;
	const textW = Math.max(...rows.map(([, text]) => visibleWidth(text)), ...legend.map(([, text]) => visibleWidth(text)));
	const boxW = Math.min(layout.width - 4, keyW + textW + 4);
	const totalRows = rows.length + 1 + legend.length;
	const boxH = Math.min(layout.height - 2, totalRows + 2);
	if (boxW < 24 || boxH < 5) return undefined;
	return {
		x: Math.floor((layout.width - boxW) / 2),
		y: Math.max(1, Math.floor((layout.height - boxH) / 2)),
		boxW,
		boxH,
		keyW,
	};
}

function helpRows(lang: StewardLanguage = "en"): Array<[string, string]> {
	const T = TXT.help;
	return [
		["Esc / q", pickLang(lang, T.close)],
		["← / →", pickLang(lang, T.paging)],
		["↑ / ↓ / PgUp / PgDn", pickLang(lang, T.scroll)],
		["Tab / Shift+Tab", pickLang(lang, T.select)],
		["Enter", pickLang(lang, T.enter)],
		["k", pickLang(lang, T.tasks)],
		["p / w", pickLang(lang, T.plans)],
		["t", pickLang(lang, T.timeline)],
		["f", pickLang(lang, T.filter)],
		["r", pickLang(lang, T.replay)],
		["e", pickLang(lang, T.expandTools)],
		["h", pickLang(lang, T.helpToggle)],
	];
}

function helpLegend(ascii: boolean, lang: StewardLanguage = "en"): Array<[string, string]> {
	const T = TXT.help;
	return ascii
		? [
				["> ===", pickLang(lang, T.legendFlightAscii)],
				["...", pickLang(lang, T.legendRouteAscii)],
			]
		: [
				["▶━━━━", pickLang(lang, T.legendFlight)],
				["┈┈┈▼", pickLang(lang, T.legendRoute)],
			];
}

export function drawHelpOverlay(canvas: Canvas, layout: ViewLayout, palette: ViewPalette, lang: StewardLanguage = "en"): void {
	const geo = helpOverlayGeometry(layout, palette.ascii, lang);
	if (!geo) return;
	const rows = helpRows(lang);
	const legend = helpLegend(palette.ascii, lang);
	const { x, y, boxW, boxH, keyW } = geo;
	canvas.drawBox(x, y, boxW, boxH, palette.style("accent", { bold: true }), {
		kind: "rounded",
		title: pickLang(lang, TXT.help.title),
		rightTitle: pickLang(lang, TXT.help.anyKey),
		rightTitleStyle: palette.style("muted"),
		fill: true,
		ascii: palette.ascii,
	});
	const innerW = boxW - 4;
	// Compress the key column width in narrow windows (e.g. 28 columns, innerW=20) so the description text never crosses the right frame `│`.
	const colKeyW = Math.min(keyW, Math.max(8, innerW - 6));
	const lines: Array<[string, string, CellStyle] | undefined> = [
		...rows.map(([key, text]): [string, string, CellStyle] => [key, text, palette.style("accent", { bold: true })]),
		undefined,
		...legend.map(([key, text]): [string, string, CellStyle] => [key, text, palette.style("success", { bold: true })]),
	];
	// When a short terminal cannot show all shortcuts, the last row must state how many rows are hidden: silent truncation would make people think they had seen it all.
	const innerRows = boxH - 2;
	const overflow = lines.length - innerRows;
	const visible = overflow > 0 ? innerRows - 1 : innerRows;
	for (let i = 0; i < Math.min(lines.length, visible); i++) {
		const line = lines[i];
		if (!line) continue;
		const [key, text, keyStyle] = line;
		const used = canvas.drawText(x + 2, y + 1 + i, key, keyStyle, Math.min(colKeyW, innerW), true, palette.ascii);
		const textStart = x + 2 + Math.max(used, colKeyW);
		const remainW = x + 2 + innerW - textStart;
		if (remainW > 0) {
			canvas.drawText(textStart, y + 1 + i, text, palette.style("text"), remainW, true, palette.ascii);
		}
	}
	if (overflow > 0) {
		const hidden = lines.length - visible;
		canvas.drawText(x + 2, y + boxH - 2, fill(lang, TXT.help.overflow, { n: hidden }), palette.style("muted"), innerW, true, palette.ascii);
	}
}
