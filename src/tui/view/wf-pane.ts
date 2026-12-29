/**
 * Body of the `k` pane `[5] Workflows` tab: workflow list (left rail on wide terminals, one-row selector on
 * narrow ones), header, the graph viewport (auto-follows the selected node, overflow arrows on the edges),
 * the node inspector and the legend. Returns the geometry it drew so the controller can hit-test clicks and
 * navigate with the same density/layout.
 */

import { visibleWidth } from "@earendil-works/pi-tui";
import type { Canvas, CellStyle } from "./canvas.js";
import { formatClock, formatDuration } from "./messages.js";
import type { ViewPalette } from "./palette.js";
import { type OrdonLanguage, fill, pickLang, TXT } from "./text.js";
import type { Rect, ViewWfEdge, ViewWfNode, ViewWorkflow } from "./types.js";
import { drawWorkflowCodePane } from "./wf-code.js";
import { drawWorkflowGraph, wfClock, wfNodeVisual, wfStateWord } from "./wf-draw.js";
import { layoutWorkflowGraph, type WfDensity, type WfGraphLayout, wfStateIcon } from "./wf-layout.js";
import { wfProgress } from "./wf-snapshot.js";

export type WfFocus = "list" | "graph";

export interface OverviewSelectableNode {
	wfId: string;
	wfIndex: number;
	nodeId: string;
	x: number;
	y: number;
	w: number;
	h: number;
}

export interface WfPaneState {
	cursor: number;
	/** Stable workflow ID corresponding to `cursor`, keeping selection anchored across background re-sorts. */
	wfId?: string;
	focus: WfFocus;
	nodeId?: string;
	/** Manual density override (`z`); undefined = automatic by available space. */
	density?: WfDensity;
	/** Global panoramic overview showing only currently running workflows across the full display area (`a` toggle). */
	overview?: boolean;
	/** Render the selected workflow as syntax-highlighted `create_wf` code instead of a graph (`c` toggle). */
	codeMode?: boolean;
	/** Vertical scroll offset (rows) when `codeMode` is active. */
	codeScroll?: number;
}

export interface WfPaneGeometry {
	wfIndex: number;
	density: WfDensity;
	/** List rows that map to a workflow index (for click hit-testing). */
	listRows: Array<{ y: number; x: number; w: number; index: number }>;
	viewport?: Rect;
	offset: { x: number; y: number };
	layout?: WfGraphLayout;
	/** Selectable workflow nodes in virtual global overview coordinates (for arrow navigation and mouse hit-testing). */
	overviewNodes?: OverviewSelectableNode[];
	/** Active selected workflow node in global overview mode (viewport auto-follows it). */
	overviewSelected?: OverviewSelectableNode;
	/** Maximum vertical scroll offset when `codeMode` is active. */
	codeMaxScroll?: number;
}

const WIDE_MIN = 104;
/** Narrower than this (terminal < 60 columns), fall back to a compact text topology unless the user forced a graph density. */
const TEXT_FALLBACK_MAX = 53;

export function wfStatusIcon(status: ViewWorkflow["status"], ascii: boolean): string {
	switch (status) {
		case "running":
			return ascii ? "*" : "●";
		case "awaiting_settlement":
			return ascii ? "~" : "◐";
		case "blocked":
			return ascii ? "x" : "✗";
		case "completed":
			return ascii ? "v" : "✓";
		default:
			return ascii ? "-" : "⊘";
	}
}

export function wfStatusStyle(status: ViewWorkflow["status"], palette: ViewPalette, extra: Omit<CellStyle, "fg"> = {}): CellStyle {
	switch (status) {
		case "running":
			return palette.style("accent", { bold: true, ...extra });
		case "awaiting_settlement":
			return palette.style("warning", { bold: true, ...extra });
		case "blocked":
			return palette.style("error", { bold: true, ...extra });
		case "completed":
			return palette.style("success", extra);
		default:
			return palette.style("dim", extra);
	}
}

/** Default node to focus/inspect: first blocked, then running, then the first real node. */
export function defaultWfNode(wf: Pick<ViewWorkflow, "nodes">): string | undefined {
	const real = wf.nodes.filter((n) => n.kind !== "external");
	return (
		real.find((n) => n.state === "blocked")?.id ??
		real.find((n) => n.state === "running")?.id ??
		real[0]?.id ??
		wf.nodes[0]?.id
	);
}

function progressBar(done: number, total: number, width: number, ascii: boolean): string {
	if (total <= 0) return "";
	const filled = Math.round((done / total) * width);
	return (ascii ? "#" : "▰").repeat(filled) + (ascii ? "-" : "▱").repeat(Math.max(0, width - filled));
}

interface PaneOpts {
	palette: ViewPalette;
	lang: OrdonLanguage;
	now: number;
	motion: boolean;
	state: WfPaneState;
}

/** Resolve the density used for a graph viewport: defaults to `card` consistently unless explicitly toggled via `z`. */
export function resolveWfDensity(override: WfDensity | undefined, _viewW: number, _viewH: number): WfDensity {
	return override ?? "card";
}

/**
 * Resolve the active workflow index, preferring `state.wfId` so background `updatedAt` re-sorting never
 * silently jumps detail/code/graph views to a different workflow. Keeps `state.cursor` and `state.wfId` in sync.
 */
export function resolveWfCursor(workflows: readonly ViewWorkflow[], state: WfPaneState): number {
	if (workflows.length === 0) {
		state.cursor = 0;
		return 0;
	}
	if (state.wfId) {
		const idx = workflows.findIndex((w) => w.id === state.wfId);
		if (idx >= 0) {
			state.cursor = idx;
			return idx;
		}
	}
	const clamped = Math.max(0, Math.min(state.cursor, workflows.length - 1));
	state.cursor = clamped;
	state.wfId = workflows[clamped]?.id;
	return clamped;
}

/** Update both `state.cursor` and `state.wfId` atomically when the user moves to another workflow row. */
export function selectWfCursor(workflows: readonly ViewWorkflow[], state: WfPaneState, index: number): number {
	if (workflows.length === 0) {
		state.cursor = 0;
		state.wfId = undefined;
		return 0;
	}
	const clamped = Math.max(0, Math.min(index, workflows.length - 1));
	state.cursor = clamped;
	state.wfId = workflows[clamped]?.id;
	return clamped;
}

export function drawWorkflowsPane(canvas: Canvas, workflows: readonly ViewWorkflow[], area: Rect, opts: PaneOpts): WfPaneGeometry {
	const { palette, lang, state } = opts;
	const ascii = palette.ascii;
	const geometry: WfPaneGeometry = { wfIndex: 0, density: "card", listRows: [], offset: { x: 0, y: 0 } };
	if (workflows.length === 0 || area.w < 8 || area.h < 1) {
		canvas.drawText(area.x, area.y, pickLang(lang, TXT.wf.empty), palette.style("dim"), area.w, true, ascii);
		return geometry;
	}
	const index = resolveWfCursor(workflows, state);
	geometry.wfIndex = index;
	const wf = workflows[index]!;

	// ---- List / selector ----
	let right: Rect;
	if (area.w >= WIDE_MIN && area.h >= 6) {
		const listW = Math.max(22, Math.min(28, Math.floor(area.w * 0.21)));
		drawList(canvas, workflows, index, { x: area.x, y: area.y, w: listW, h: area.h }, opts, geometry);
		canvas.drawVLine(area.x + listW, area.y, area.h, ascii ? "|" : "│", palette.style("borderMuted"));
		right = { x: area.x + listW + 2, y: area.y, w: area.w - listW - 2, h: area.h };
	} else {
		drawSelector(canvas, workflows, index, { x: area.x, y: area.y, w: area.w, h: 1 }, opts, geometry);
		right = { x: area.x, y: area.y + 1, w: area.w, h: area.h - 1 };
	}
	if (right.h < 2 || right.w < 8) return geometry;

	// ---- Header ----
	let y = right.y;
	const maxY = right.y + right.h - 1;
	drawHeader(canvas, wf, { x: right.x, y, w: right.w, h: 1 }, opts, 1);
	y += 1;
	if (right.h >= 12 && y <= maxY) {
		drawHeader(canvas, wf, { x: right.x, y, w: right.w, h: 1 }, opts, 2);
		y += 1;
	}
	// ---- Code view (`c` toggle) ----
	const selectedNode = state.nodeId && wf.nodes.some((n) => n.id === state.nodeId) ? state.nodeId : defaultWfNode(wf);
	if (state.codeMode) {
		const showCodeFooter = right.h >= 6;
		const codeH = Math.max(1, maxY - y + 1 - (showCodeFooter ? 1 : 0));
		const codeArea: Rect = { x: right.x, y, w: right.w, h: codeH };
		const codeRes = drawWorkflowCodePane(canvas, wf, codeArea, {
			palette,
			lang,
			now: opts.now,
			selectedNodeId: selectedNode,
			scroll: state.codeScroll ?? 0,
		});
		geometry.viewport = codeArea;
		geometry.codeMaxScroll = codeRes.maxScroll;
		if (showCodeFooter) {
			const fy = maxY;
			const startLine = codeRes.totalLines > 0 ? codeRes.scroll + 1 : 0;
			const endLine = Math.min(codeRes.totalLines, codeRes.scroll + codeH);
			const posText = codeRes.totalLines > 0 ? `${startLine}-${endLine}/${codeRes.totalLines}` : "0/0";
			const hintText = pickLang(lang, TXT.wf.hintCode);
			canvas.drawText(right.x, fy, hintText, palette.style("dim"), Math.max(1, right.w - posText.length - 2), true, ascii);
			if (right.w > posText.length + 4) {
				canvas.drawText(right.x + right.w - posText.length, fy, posText, palette.style("muted"), posText.length, false, ascii);
			}
		}
		return geometry;
	}

	const showLegend = right.h >= 10 && area.w > TEXT_FALLBACK_MAX;
	const showInspector = right.h >= 15 && area.w > TEXT_FALLBACK_MAX;
	// Tall panes split the inspector header into an identity/state row and a metadata row (4 rows instead of 3).
	const inspectorRows = right.h >= 18 ? 4 : 3;
	let bottom = maxY;
	if (showLegend) bottom -= 1;
	if (showInspector) bottom -= inspectorRows + 1;
	if (right.h >= 14 && area.w > TEXT_FALLBACK_MAX) y += 1; // breathing room under the header
	if (!wf.hasTopology && y <= bottom) {
		canvas.drawText(right.x, y, pickLang(lang, TXT.wf.noTopology), palette.style("dim", { italic: true }), right.w, true, ascii);
		y += 1;
	}

	// ---- Graph viewport (or text topology fallback on < 60-col terminals) ----
	const vpH = Math.max(0, bottom - y + 1);
	if (vpH >= 1) {
		if (area.w <= TEXT_FALLBACK_MAX && !state.density) {
			const layout = layoutWorkflowGraph(wf, "pill");
			drawTextTopology(canvas, wf, layout, { x: right.x, y, w: right.w, h: vpH }, selectedNode, opts);
			geometry.density = "pill";
			geometry.layout = layout;
		} else {
			const density = resolveWfDensity(state.density, right.w, vpH);
			const layout = layoutWorkflowGraph(wf, density);
			// Only inset the viewport for `◀` / `▶` indicators when the graph actually overflows horizontally.
			const panX = layout.width > right.w;
			const vp: Rect = {
				x: panX ? right.x + 1 : right.x,
				y,
				w: Math.max(1, panX ? right.w - 2 : right.w),
				h: vpH,
			};
			const focusBox = selectedNode ? layout.boxes.get(selectedNode) : undefined;
			const follow = (size: number, view: number, start: number, len: number): number => {
				if (size <= view) return 0;
				const want = Math.floor(start + len / 2 - view / 2);
				return Math.max(0, Math.min(size - view, want));
			};
			const topPad = layout.height < vp.h ? Math.min(2, Math.floor((vp.h - layout.height) / 2)) : 0;
			const offset = {
				x: focusBox ? follow(layout.width, vp.w, focusBox.x, focusBox.w) : 0,
				y: layout.height < vp.h ? -topPad : focusBox ? follow(layout.height, vp.h, focusBox.y, focusBox.h) : 0,
			};
			drawWorkflowGraph(canvas, wf, layout, vp, offset, {
				palette,
				lang,
				now: opts.now,
				motion: opts.motion,
				...(state.focus === "graph" && selectedNode ? { selectedId: selectedNode } : {}),
			});
			const more = palette.style("accent", { bold: true });
			const graphMidY = vp.y + topPad + Math.floor(Math.min(layout.height, vp.h) / 2);
			if (panX && offset.x > 0) canvas.setCell(right.x, graphMidY, palette.icons.arrow.left, more);
			if (panX && offset.x + vp.w < layout.width) canvas.setCell(right.x + right.w - 1, graphMidY, palette.icons.arrow.right, more);
			if (offset.y > 0) canvas.setCell(right.x + right.w - 1, vp.y, palette.icons.arrow.up, more);
			if (offset.y + vp.h < layout.height) canvas.setCell(right.x + right.w - 1, vp.y + vp.h - 1, palette.icons.arrow.down, more);
			geometry.density = density;
			geometry.viewport = vp;
			geometry.offset = offset;
			geometry.layout = layout;
		}
	}

	// ---- Inspector + legend ----
	let iy = bottom + 1;
	if (showInspector) {
		canvas.drawHLine(right.x, iy, right.w, ascii ? "-" : "─", palette.style("borderMuted"));
		iy += 1;
		const node = wf.nodes.find((n) => n.id === selectedNode);
		const lines = inspectorLines(wf, node, opts, inspectorRows === 4);
		for (let i = 0; i < inspectorRows; i += 1) {
			const line = lines[i];
			if (line) drawSegments(canvas, right.x, iy + i, right.w, line, ascii);
		}
		iy += inspectorRows;
	}
	if (showLegend) {
		canvas.drawText(right.x, iy, pickLang(lang, ascii ? TXT.wf.legendAscii : TXT.wf.legend), palette.style("dim"), right.w, true, ascii);
	}
	return geometry;
}

type Segment = [text: string, style: CellStyle];

function drawSegments(canvas: Canvas, x: number, y: number, w: number, segs: readonly Segment[], ascii: boolean): void {
	let cx = x;
	const maxX = x + w;
	for (const [text, style] of segs) {
		if (cx >= maxX) break;
		cx += canvas.drawText(cx, y, text, style, maxX - cx, true, ascii);
	}
}

function drawList(canvas: Canvas, workflows: readonly ViewWorkflow[], index: number, rect: Rect, opts: PaneOpts, geo: WfPaneGeometry): void {
	const { palette, lang, state } = opts;
	const ascii = palette.ascii;
	type Row = { kind: "section"; text: string } | { kind: "wf"; index: number; line: 1 | 2 };
	const rows: Row[] = [];
	const liveCount = workflows.filter((w) => w.live).length;
	workflows.forEach((wf, i) => {
		if (i === 0 && wf.live) rows.push({ kind: "section", text: `${pickLang(lang, TXT.wf.sectionLive)} ${liveCount}` });
		if (!wf.live && (i === 0 || workflows[i - 1]!.live)) {
			if (i > 0) rows.push({ kind: "section", text: "" });
			rows.push({ kind: "section", text: `${pickLang(lang, TXT.wf.sectionArchived)} ${workflows.length - liveCount}` });
		}
		rows.push({ kind: "wf", index: i, line: 1 }, { kind: "wf", index: i, line: 2 });
	});
	const first = rows.findIndex((r) => r.kind === "wf" && r.index === index);
	let start = 0;
	if (rows.length > rect.h) {
		start = Math.max(0, Math.min(rows.length - rect.h, first - Math.floor(rect.h / 2) + 1));
	}
	for (let i = 0; i < rect.h && start + i < rows.length; i += 1) {
		const row = rows[start + i]!;
		const y = rect.y + i;
		if (row.kind === "section") {
			if (row.text) canvas.drawText(rect.x, y, row.text, palette.style("muted", { bold: true }), rect.w, true, ascii);
			continue;
		}
		const wf = workflows[row.index]!;
		const selected = row.index === index;
		geo.listRows.push({ y, x: rect.x, w: rect.w, index: row.index });
		if (row.line === 1) {
			const segs: Segment[] = [
				[selected ? (ascii ? ">" : "▸") : " ", palette.style("accent", { bold: true })],
				[`${wfStatusIcon(wf.status, ascii)} `, wfStatusStyle(wf.status, palette)],
				[
					wf.id,
					selected
						? palette.style("text", { bold: true, ...(state.focus === "list" ? { inverse: true } : {}) })
						: palette.style("text"),
				],
				[wf.name ? ` ${wf.name}` : "", palette.style(selected ? "text" : "muted")],
			];
			drawSegments(canvas, rect.x, y, rect.w, segs, ascii);
		} else {
			const { done, total } = wfProgress(wf);
			const tail = wf.live
				? `${pickLang(lang, TXT.wfStatusShort[wf.status])}${wf.round > 1 ? ` · r${wf.round}` : ""}`
				: formatClock(wf.updatedAt);
			const segs: Segment[] = [
				["  ", palette.style("dim")],
				[`${progressBar(done, total, 6, ascii)} `, wfStatusStyle(wf.status, palette, { dim: !wf.live })],
				[`${done}/${total} · ${tail}`, palette.style("dim")],
			];
			drawSegments(canvas, rect.x, y, rect.w, segs, ascii);
		}
	}
}

function drawSelector(canvas: Canvas, workflows: readonly ViewWorkflow[], index: number, rect: Rect, opts: PaneOpts, geo: WfPaneGeometry): void {
	const { palette } = opts;
	const ascii = palette.ascii;
	const wf = workflows[index]!;
	const segs: Segment[] = [
		[`${palette.icons.arrow.left} ${index + 1}/${workflows.length} `, palette.style("accent", { bold: true })],
		[`${wfStatusIcon(wf.status, ascii)} `, wfStatusStyle(wf.status, palette)],
		[wf.id, palette.style("text", { bold: true, ...(opts.state.focus === "list" ? { inverse: true } : {}) })],
		[wf.name ? ` ${wf.name}` : "", palette.style("muted")],
		[` ${palette.icons.arrow.right}`, palette.style("accent", { bold: true })],
	];
	drawSegments(canvas, rect.x, rect.y, rect.w, segs, ascii);
	geo.listRows.push({ y: rect.y, x: rect.x, w: rect.w, index });
}

function drawHeader(canvas: Canvas, wf: ViewWorkflow, rect: Rect, opts: PaneOpts, line: 1 | 2): void {
	const { palette, lang, now, state } = opts;
	const ascii = palette.ascii;
	const sep: Segment = ["  ", palette.style("dim")];
	const segs: Segment[] = [];
	if (line === 1) {
		segs.push([wf.id, palette.style("text", { bold: true })]);
		if (wf.name) segs.push([` · ${wf.name}`, palette.style("text")]);
		segs.push(sep, [`${wfStatusIcon(wf.status, ascii)} ${pickLang(lang, TXT.wfStatus[wf.status])}`, wfStatusStyle(wf.status, palette)]);
		if (wf.round > 1) segs.push(sep, [fill(lang, TXT.wf.round, { round: wf.round, rework: wf.reworkCount }), palette.style("warning")]);
		if (wf.worktreeId) segs.push(sep, [`${ascii ? "wt:" : "⎇ "}${wf.worktreeId}`, palette.style("mdLink")]);
		const clock = wf.live ? formatDuration(now - wf.createdAt) : `${formatDuration(wf.updatedAt - wf.createdAt)} · ${formatClock(wf.updatedAt)}`;
		segs.push(sep, [`${ascii ? "t " : "⏱ "}${clock}`, palette.style("muted")]);
		const hint = pickLang(lang, state.codeMode ? TXT.wf.hintCode : state.focus === "graph" ? TXT.wf.hintGraph : TXT.wf.hintList);
		const used = segs.reduce((s, [t]) => s + visibleWidth(t), 0);
		drawSegments(canvas, rect.x, rect.y, rect.w, segs, ascii);
		if (used + visibleWidth(hint) + 3 <= rect.w) {
			canvas.drawText(rect.x + rect.w - visibleWidth(hint), rect.y, hint, palette.style("dim"), visibleWidth(hint), false, ascii);
		}
		return;
	}
	const { done, total } = wfProgress(wf);
	segs.push([wf.ownerLabel, palette.style(wf.owner === "boss" ? "warning" : "text", { bold: true })]);
	if (wf.ownerDepartment) segs.push([` (${wf.ownerDepartment})`, palette.style("muted")]);
	segs.push(sep, [fill(lang, TXT.wf.nodes, { done, total }), palette.style("text")]);
	segs.push([` ${progressBar(done, total, Math.min(12, Math.max(4, total)), ascii)}`, wfStatusStyle(wf.status, palette)]);
	if (wf.contributors.length) segs.push(sep, [fill(lang, TXT.wf.writers, { list: wf.contributors.join(", ") }), palette.style("muted")]);
	if (wf.reason) segs.push(sep, [`${pickLang(lang, TXT.wf.labelReason)}: ${wf.reason}`, palette.style("dim")]);
	drawSegments(canvas, rect.x, rect.y, rect.w, segs, ascii);
}

function inspectorLines(wf: ViewWorkflow, node: ViewWfNode | undefined, opts: PaneOpts, splitMeta = false): Segment[][] {
	const { palette, lang } = opts;
	const ascii = palette.ascii;
	if (!node) return [];
	const vis = wfNodeVisual(node);
	const dot = [" · ", palette.style("dim")] as Segment;
	const isQueuedGate = node.state === "running" && node.gateQueuePos !== undefined;
	const isQueuedPool = node.state === "running" && node.poolQueued === true;
	const isHandingOff = node.state === "running" && Boolean(node.handingOffTo);
	const isMemberWaiting = node.state === "running" && node.memberWaiting === true;
	const runSince = node.state === "running" && !isQueuedGate && !isQueuedPool ? (node.startedAt ?? (node.kind === "run" ? node.updatedAt : undefined)) : undefined;
	const waitSince = isMemberWaiting ? (node.memberWaitSince ?? runSince) : undefined;
	const stateIcon = isQueuedGate || isQueuedPool ? (ascii ? "~" : "◌") : isMemberWaiting ? wfStateIcon("waiting", ascii) : wfStateIcon(node.state, ascii);
	const stateLabel = isQueuedGate
		? fill(lang, TXT.wf.gateQueuedInspector, {
				pos: node.gateQueuePos!,
				dur: wfClock(opts.now - (node.gateQueuedAt ?? node.updatedAt ?? opts.now)),
			})
		: isQueuedPool
			? fill(lang, TXT.wf.poolQueuedInspector, {
					dur: wfClock(opts.now - (node.poolQueuedAt ?? node.updatedAt ?? opts.now)),
				})
			: isHandingOff
				? fill(lang, TXT.wf.handingOffInspector, { to: node.handingOffTo! })
				: isMemberWaiting
					? waitSince !== undefined
						? `${wfStateWord(node, lang)} ${wfClock(opts.now - waitSince)}`
						: wfStateWord(node, lang)
					: runSince !== undefined
						? `${wfStateWord(node, lang)} ${wfClock(opts.now - runSince)}`
						: wfStateWord(node, lang);
	const head: Segment[] = [
		[`${ascii ? ">" : "▸"} `, palette.style("accent", { bold: true })],
		[`${stateIcon} ${node.id}`, palette.style(vis.color, { bold: true })],
		dot,
		[stateLabel, palette.style(vis.color)],
		...(node.isOutput
			? [
					dot,
					[` ${ascii ? "#" : "⇥"} ${pickLang(lang, TXT.wf.exitBadge)} `, palette.style("success", { bold: true, inverse: true })] as Segment,
				]
			: []),
	];
	if (node.pendingReentryFrom?.length) {
		head.push(dot, [
			`${ascii ? "~" : "⏳"} ${fill(lang, TXT.wf.pendingReentryInspector, { from: node.pendingReentryFrom.join(", ") })}`,
			palette.style("warning", { bold: true }),
		]);
	}
	// Surface bounded edges (`max` defined) right after the node state so long `writeScope` lists never clip
	// forward-edge loop limits (e.g. `verify -> fix (fail, max=2)` paired with an unbounded `fix -> verify` back edge).
	const boundedEdges = wf.edges.filter((e) => e.max !== undefined && (e.from === node.id || e.to === node.id));
	if (boundedEdges.length > 0) {
		const loopIcon = ascii ? "@" : "↺";
		const outArrow = ascii ? "->" : "→";
		const whenMark = (w: ViewWfEdge["when"]): string =>
			w === "pass" ? (ascii ? "v" : "✓") : w === "fail" ? (ascii ? "x" : "✗") : "";
		const items = boundedEdges.map((e) => {
			const bound = `${e.runs}/${e.max}`;
			if (e.to === node.id && e.from !== node.id) {
				return `${e.from}${whenMark(e.when)} ${bound}`;
			}
			const dir = e.back ? "" : outArrow;
			return `${dir}${e.to}${whenMark(e.when)} ${bound}`;
		});
		const anyUsed = boundedEdges.some((e) => e.runs > 0);
		head.push(dot, [`${loopIcon} ${items.join(", ")}`, palette.style(anyUsed ? "warning" : "muted")]);
	}
	// Metadata (kind · scope · executor · task · lineage): its own indented row when split, else appended to the head.
	const meta: Segment[] = [];
	const metaPush = (seg: Segment): void => {
		if (meta.length > 0) meta.push(dot);
		meta.push(seg);
	};
	metaPush([
		node.kind === "external"
			? pickLang(lang, TXT.wfState.external)
			: node.pool
				? `${palette.icons.pool} pool`
				: node.kind,
		palette.style(node.pool ? "mdLink" : "muted"),
	]);
	if (node.kind === "agent") {
		const scope = node.readOnly
			? pickLang(lang, TXT.wf.readOnly)
			: `${ascii ? "w" : "✎"} ${node.writeScope?.join(", ") || pickLang(lang, TXT.wf.write)}`;
		metaPush([scope, palette.style(node.readOnly ? "dim" : "warning")]);
		const whoText = node.pool
			? node.executor
				? `${palette.icons.pool} ${node.pool} ${ascii ? "->" : "→"} ${node.label}${node.role ? ` (${node.role})` : ""}`
				: `${palette.icons.pool} ${node.pool}${node.role ? ` (${node.role})` : ""}`
			: `${node.label}${node.role ? ` (${node.role})` : ""}`;
		metaPush([whoText, palette.style("text", { bold: true })]);
	}
	if (node.taskId) metaPush([node.taskId, palette.style("dim")]);
	if (node.bindingVersion && node.bindingVersion > 1) metaPush([`v${node.bindingVersion}`, palette.style("warning")]);
	if (node.activations > 1) metaPush([`${ascii ? "x" : "×"}${node.activations}`, palette.style("warning")]);
	if (node.enteredVia) metaPush([fill(lang, TXT.wf.via, { from: node.enteredVia }), palette.style("warning")]);
	const metaLine: Segment[] = splitMeta ? [["  ", palette.style("dim")], ...meta] : [];
	if (!splitMeta) head.push(dot, ...meta);

	const second: Segment[] = [];
	if (node.kind === "run" && node.run?.length) {
		second.push([`  ${pickLang(lang, TXT.wf.labelRun)}  `, palette.style("muted", { bold: true })], [node.run.join(" ; "), palette.style("text")]);
	} else if (node.kind === "join") {
		const policy = node.join === "any" ? "any" : typeof node.join === "number" ? `quorum ${node.join}` : "all";
		const desc = `${policy}${node.cancelRest ? " · cancelRest" : ""}${node.onFail ? ` · onFail=${node.onFail}` : ""}${node.title ? ` · ${node.title}` : ""}`;
		second.push(["  join  ", palette.style("muted", { bold: true })], [desc, palette.style("text")]);
	} else if (node.goal || node.title) {
		second.push([`  ${pickLang(lang, TXT.wf.labelGoal)}  `, palette.style("muted", { bold: true })], [node.goal ?? node.title ?? "", palette.style("text")]);
	} else if (node.kind === "external") {
		second.push(["  ", palette.style("dim")], [node.label, palette.style("muted")]);
	}

	const third: Segment[] = [];
	const attemptTrail =
		node.attempts && (node.attempts.length > 1 || node.attempts.some((a) => a.status === "handing_off" || a.status === "handed_off"))
			? node.attempts
					.map((a) => `#${a.attempt} ${a.executorLabel}(${a.status}${a.verdict ? `:${a.verdict}` : ""})`)
					.join(ascii ? " -> " : " → ")
			: undefined;
	if (node.blockReason) {
		third.push([`  ${pickLang(lang, TXT.wf.labelBlocked)}  `, palette.style("error", { bold: true })], [node.blockReason, palette.style("error")]);
	} else if (attemptTrail) {
		third.push([`  ${pickLang(lang, TXT.wf.labelAttempts)}  `, palette.style("warning", { bold: true })], [attemptTrail, palette.style("muted")]);
	} else if (node.outputSummary) {
		third.push([`  ${pickLang(lang, TXT.wf.labelOut)}  `, palette.style("muted", { bold: true })], [node.outputSummary, palette.style("muted")]);
	} else if (!wf.live && wf.reason) {
		third.push([`  ${pickLang(lang, TXT.wf.labelReason)}  `, palette.style("muted", { bold: true })], [wf.reason, palette.style("dim")]);
	}
	return splitMeta ? [head, metaLine, second, third] : [head, second, third];
}

/** Compact text-topology fallback matching `graph-render.ts` for ultra-narrow terminals (< 60 columns). */
function drawTextTopology(
	canvas: Canvas,
	wf: ViewWorkflow,
	layout: WfGraphLayout,
	rect: Rect,
	selectedNode: string | undefined,
	opts: PaneOpts,
): void {
	const { palette, state, lang, now } = opts;
	const ascii = palette.ascii;
	const byId = new Map(wf.nodes.map((n) => [n.id, n]));
	const order = layout.layers.flat();
	const lines: Array<{ nodeId: string; segs: Segment[] }> = [];
	for (const id of order) {
		const n = byId.get(id);
		if (!n) continue;
		const vis = wfNodeVisual(n);
		const sel = state.focus === "graph" && id === selectedNode;
		const isQueuedGate = n.state === "running" && n.gateQueuePos !== undefined;
		const isQueuedPool = n.state === "running" && n.poolQueued === true;
		const runSince = n.state === "running" && !isQueuedGate && !isQueuedPool ? (n.startedAt ?? (n.kind === "run" ? n.updatedAt : undefined)) : undefined;
		const icon = isQueuedGate || isQueuedPool ? (ascii ? "~" : "◌") : wfStateIcon(n.state, ascii);
		const timerBadge = isQueuedGate
			? ` ${fill(lang, TXT.wf.gateQueuedCard, { pos: n.gateQueuePos!, dur: wfClock(now - (n.gateQueuedAt ?? n.updatedAt ?? now)) })}`
			: isQueuedPool
				? ` ${fill(lang, TXT.wf.poolQueuedCard, { dur: wfClock(now - (n.poolQueuedAt ?? n.updatedAt ?? now)) })}`
				: runSince !== undefined
					? ` ${wfClock(now - runSince)}`
					: "";
		const labelText = n.pool
			? n.executor
				? `${palette.icons.pool} ${n.pool}${ascii ? "->" : "→"}${n.label}`
				: `${palette.icons.pool} ${n.pool}`
			: n.label;
		lines.push({
			nodeId: id,
			segs: [
				[sel ? (ascii ? "> " : "▸ ") : "  ", palette.style("accent", { bold: true })],
				[`${icon} `, palette.style(vis.color, { bold: vis.bold })],
				[n.id, palette.style(vis.color, { bold: true, ...(sel ? { inverse: true } : {}) })],
				...(timerBadge ? [[timerBadge, palette.style(vis.color)] as Segment] : []),
				[`  ${labelText}${n.activations > 1 ? ` ${ascii ? "x" : "×"}${n.activations}` : ""}`, palette.style("muted")],
			],
		});
		const outs = wf.edges.filter((e) => e.from === id);
		outs.forEach((e, idx) => {
			const branch = idx === outs.length - 1 ? (ascii ? "`-" : "└─") : ascii ? "|-" : "├─";
			const when = e.when === "always" ? "" : e.when;
			const arrow = e.back ? (ascii ? "@" : "↺") : ascii ? "->" : "→";
			const bound = e.max !== undefined ? ` ${e.runs}/${e.max}` : "";
			lines.push({
				nodeId: id,
				segs: [[`    ${branch}${when}${arrow} ${e.to}${bound}`, palette.style(e.when === "fail" ? "error" : e.when === "pass" ? "success" : "dim")]],
			});
		});
	}
	const focusLine = selectedNode ? Math.max(0, lines.findIndex((l) => l.nodeId === selectedNode)) : 0;
	const start = lines.length > rect.h ? Math.max(0, Math.min(lines.length - rect.h, focusLine - Math.floor(rect.h / 2))) : 0;
	for (let i = 0; i < rect.h && start + i < lines.length; i += 1) {
		drawSegments(canvas, rect.x, rect.y + i, rect.w, lines[start + i]!.segs, ascii);
	}
}

/** Currently selected (or default) workflow + node pair for the Workflows tab. */
export function workflowSelectedNode(
	workflows: readonly ViewWorkflow[],
	state: WfPaneState | undefined,
): { wf: ViewWorkflow; node: ViewWfNode } | undefined {
	if (!state || workflows.length === 0) return undefined;
	const wf = workflows[resolveWfCursor(workflows, state)]!;
	const nodeId = state.nodeId && wf.nodes.some((n) => n.id === state.nodeId) ? state.nodeId : defaultWfNode(wf);
	const node = wf.nodes.find((n) => n.id === nodeId);
	return node ? { wf, node } : undefined;
}

/** Step task bound to the selected (or default) node of the selected workflow. */
export function workflowSelectedTaskId(workflows: readonly ViewWorkflow[], state: WfPaneState | undefined): string | undefined {
	return workflowSelectedNode(workflows, state)?.node.taskId;
}
