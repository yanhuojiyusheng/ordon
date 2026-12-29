/**
 * Canvas drawing for the `k` pane Workflows graph: rasterizes `wf-layout.ts` routes through a
 * 4-direction line mask (so forks and joins become `├ ┤ ┬ ┴ ┼` automatically), then draws node cards
 * or pills, arrow heads, outcome labels, loop counters and the optional flow dot on top.
 *
 * Everything goes through `Canvas` clipping; nothing here writes raw ANSI.
 */

import { visibleWidth } from "@earendil-works/pi-tui";
import type { Canvas, CellStyle } from "./canvas.js";
import type { ViewPalette } from "./palette.js";
import { type OrdonLanguage, fill, pickLang, TXT } from "./text.js";
import type { Rect, ViewWfEdge, ViewWfNode, ViewWorkflow } from "./types.js";
import { type WfEdgeRoute, type WfGraphLayout, wfPillText, wfStateIcon } from "./wf-layout.js";

const N = 1;
const E = 2;
const S = 4;
const W = 8;

type LinePattern = "solid" | "dashed" | "dotted";

const UNICODE_MASK: Record<number, string> = {
	[N]: "│",
	[S]: "│",
	[N | S]: "│",
	[E]: "─",
	[W]: "─",
	[E | W]: "─",
	[E | S]: "╭",
	[W | S]: "╮",
	[N | E]: "╰",
	[N | W]: "╯",
	[N | E | S]: "├",
	[N | W | S]: "┤",
	[E | W | S]: "┬",
	[N | E | W]: "┴",
	[N | E | S | W]: "┼",
};

function maskGlyph(mask: number, pattern: LinePattern, ascii: boolean): string {
	const horizontal = (mask & (N | S)) === 0;
	const vertical = (mask & (E | W)) === 0;
	if (ascii) {
		if (horizontal) return pattern === "solid" ? "-" : ".";
		if (vertical) return pattern === "solid" ? "|" : ":";
		return "+";
	}
	if (horizontal && pattern !== "solid") return pattern === "dashed" ? "╌" : "┈";
	if (vertical && pattern !== "solid") return pattern === "dashed" ? "╎" : "┊";
	return UNICODE_MASK[mask] ?? "┼";
}

/** Visual priority so a fired path is never hidden under an idle one at a shared cell. */
function edgeRank(edge: ViewWfEdge): number {
	if (edge.token === "fired" || edge.pendingReentry) return 3;
	if (edge.token === "none") return 2;
	return 1;
}

/**
 * Edge colour by priority: `active` (fired into a currently running node) wears the running-card accent so the live
 * flow direction reads at a glance; already-traversed paths step back to `muted`; idle paths stay `borderMuted`.
 * `pass` / `fail` / loop edges keep their semantic tint.
 */
export function wfEdgeStyle(edge: ViewWfEdge, palette: ViewPalette, active = false): CellStyle {
	if (edge.pendingReentry) return palette.style("warning", { bold: true });
	if (edge.token === "skipped") return palette.style("dim");
	const fired = edge.token === "fired";
	if (edge.when === "pass") return palette.style("success", fired ? { bold: true } : { dim: true });
	if (edge.when === "fail") return palette.style("error", fired ? { bold: true } : { dim: true });
	if (edge.back) return palette.style("warning", fired ? { bold: true } : { dim: true });
	if (active) return palette.style("accent", { bold: true });
	return fired ? palette.style("muted") : palette.style("borderMuted");
}

function edgePattern(edge: ViewWfEdge): LinePattern {
	if (edge.token === "skipped") return "dotted";
	return edge.when === "fail" || edge.back ? "dashed" : "solid";
}

export interface WfNodeVisual {
	color: string;
	bold: boolean;
	dim: boolean;
	border: "rounded" | "single" | "heavy" | "double" | "dashed";
	/** Successfully settled card: the frame steps back (dim) while the title keeps its full colour. */
	settled?: boolean;
}

export function wfNodeVisual(node: ViewWfNode): WfNodeVisual {
	if (node.pool) {
		switch (node.state) {
			case "running":
				if (node.poolQueued || node.handingOffTo) {
					return { color: "warning", bold: true, dim: false, border: "double" };
				}
				if (node.memberWaiting) {
					return { color: "muted", bold: false, dim: false, border: "double" };
				}
				return { color: "accent", bold: true, dim: false, border: "double" };
			case "passed":
			case "done":
				return node.verdict === "fail"
					? { color: "error", bold: false, dim: false, border: "double" }
					: { color: "success", bold: false, dim: false, border: "double", settled: true };
			case "failed":
				return { color: "error", bold: false, dim: false, border: "double" };
			case "blocked":
				return { color: "error", bold: true, dim: false, border: "double" };
			case "skipped":
			case "cancelled":
				return { color: "dim", bold: false, dim: true, border: "double" };
			default:
				return { color: "muted", bold: false, dim: false, border: "double" };
		}
	}
	const base = node.kind === "run" || node.kind === "join" ? "single" : "rounded";
	switch (node.state) {
		case "running":
			if (node.gateQueuePos !== undefined) {
				return { color: "warning", bold: true, dim: false, border: "dashed" };
			}
			if (node.handingOffTo) {
				return { color: "warning", bold: true, dim: false, border: "heavy" };
			}
			if (node.memberWaiting) {
				return { color: "muted", bold: false, dim: false, border: "dashed" };
			}
			return { color: "accent", bold: true, dim: false, border: "heavy" };
		case "passed":
		case "done":
			return node.verdict === "fail"
				? { color: "error", bold: false, dim: false, border: base }
				: { color: "success", bold: false, dim: false, border: base, settled: true };
		case "failed":
			return { color: "error", bold: false, dim: false, border: base };
		case "blocked":
			return { color: "error", bold: true, dim: false, border: "heavy" };
		case "skipped":
		case "cancelled":
			return { color: "dim", bold: false, dim: true, border: "dashed" };
		case "external":
			return { color: "muted", bold: false, dim: false, border: "dashed" };
		default:
			return { color: "muted", bold: false, dim: false, border: "dashed" };
	}
}

export function wfStateWord(node: ViewWfNode, lang: OrdonLanguage): string {
	const T = TXT.wfState;
	switch (node.state) {
		case "running":
			if (node.gateQueuePos !== undefined || node.poolQueued) return pickLang(lang, T.queued);
			if (node.memberWaiting) return pickLang(lang, T.waiting);
			return pickLang(lang, T.running);
		case "passed":
			return pickLang(lang, T.passed);
		case "failed":
			return pickLang(lang, T.failed);
		case "done":
			return pickLang(lang, node.verdict === "fail" ? T.failed : node.verdict === "pass" ? T.passed : T.done);
		case "blocked":
			return pickLang(lang, T.blocked);
		case "skipped":
			return pickLang(lang, T.skipped);
		case "cancelled":
			return pickLang(lang, T.cancelled);
		case "external":
			return pickLang(lang, T.external);
		default:
			return pickLang(lang, T.waiting);
	}
}

/** `mm:ss` / `h:mm:ss` clock used on running cards. */
export function wfClock(ms: number): string {
	const total = Math.max(0, Math.floor(ms / 1000));
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	const mm = String(m).padStart(2, "0");
	const ss = String(s).padStart(2, "0");
	return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Glyph colour per legend group position (states │ edges │ kinds), matching how the graph paints them. */
const LEGEND_GLYPH_TOKENS: readonly (readonly string[])[] = [
	["accent", "muted", "success", "error", "dim"],
	["muted", "success", "error", "warning"],
	["text", "mdLink", "warning", "success"],
];

/**
 * Draw the graph legend as colour-keyed groups: each glyph wears the colour the graph uses for it, labels stay dim and
 * groups are separated by a muted rule. When the row is too narrow, whole trailing groups are dropped instead of
 * clipping mid-item (the first group still truncates if nothing else fits). Returns the columns used.
 */
export function drawWfLegend(canvas: Canvas, x: number, y: number, w: number, palette: ViewPalette, lang: OrdonLanguage): number {
	if (w <= 0) return 0;
	const ascii = palette.ascii;
	const text = pickLang(lang, ascii ? TXT.wf.legendAscii : TXT.wf.legend);
	const sepText = ascii ? " | " : " │ ";
	const groups = text.split(sepText).map((group, gi) => {
		const tokens = group.split(" ").filter(Boolean);
		const segs: Array<[string, CellStyle]> = [];
		for (let i = 0; i < tokens.length; i += 2) {
			const glyph = tokens[i]!;
			const label = tokens[i + 1];
			const token = LEGEND_GLYPH_TOKENS[gi]?.[i / 2] ?? "dim";
			if (segs.length > 0) segs.push([" ", palette.style("dim")]);
			segs.push([glyph, palette.style(token, token === "success" && gi === 2 ? { bold: true } : {})]);
			if (label !== undefined) segs.push([` ${label}`, palette.style("dim")]);
		}
		return { segs, width: segs.reduce((s, [t]) => s + visibleWidth(t), 0) };
	});
	const sepW = visibleWidth(sepText);
	let keep = 0;
	let total = 0;
	for (const g of groups) {
		const need = total + (keep > 0 ? sepW : 0) + g.width;
		if (need > w) break;
		total = need;
		keep += 1;
	}
	if (keep === 0) keep = 1;
	let cx = x;
	const maxX = x + w;
	for (let gi = 0; gi < keep; gi += 1) {
		if (gi > 0) cx += canvas.drawText(cx, y, sepText, palette.style("borderMuted"), maxX - cx, false, ascii);
		for (const [t, style] of groups[gi]!.segs) {
			if (cx >= maxX) break;
			cx += canvas.drawText(cx, y, t, style, maxX - cx, true, ascii);
		}
	}
	return cx - x;
}

export interface WfDrawOptions {
	palette: ViewPalette;
	lang: OrdonLanguage;
	now: number;
	/** Flow dot + running-card breathing (config `view.motion`). */
	motion: boolean;
	selectedId?: string;
}

interface LineContribution {
	edge: ViewWfEdge;
	bits: number;
	rank: number;
	style: CellStyle;
	pattern: LinePattern;
}

interface LineCell {
	mask: number;
	rank: number;
	style: CellStyle;
	pattern: LinePattern;
	contribs: LineContribution[];
}

const HORIZONTAL = E | W;
const VERTICAL = N | S;

/**
 * Resolve the glyph mask for one cell. A real junction (`├ ┬ ┼`) always has at least one edge turning, starting or
 * ending in the cell; when every contributing edge passes straight through and both orientations are present, the
 * lines merely cross, so draw a bridge instead — the higher-priority line stays continuous (horizontal wins ties) —
 * and a crossing never reads as a connection.
 */
function resolveCell(cell: LineCell): { mask: number; style: CellStyle; pattern: LinePattern } {
	const base = { mask: cell.mask, style: cell.style, pattern: cell.pattern };
	if (cell.contribs.length < 2) return base;
	let horiz: LineContribution | undefined;
	let vert: LineContribution | undefined;
	for (const c of cell.contribs) {
		if (c.bits === HORIZONTAL) {
			if (!horiz || c.rank > horiz.rank) horiz = c;
		} else if (c.bits === VERTICAL) {
			if (!vert || c.rank > vert.rank) vert = c;
		} else {
			return base;
		}
	}
	if (!horiz || !vert) return base;
	const top = vert.rank > horiz.rank ? vert : horiz;
	return { mask: top.bits, style: top.style, pattern: top.pattern };
}

/** Spacing between flow pulses on long routes (short routes <= stride keep a single pulse). */
const FLOW_PULSE_STRIDE = 24;

/**
 * Decide whether an incoming edge should carry the active flow pulse into `target`.
 * When `target` was re-entered through a loop back-edge (`enteredViaEdgeId` / `enteredVia`), ONLY that
 * triggering back-edge animates — stale forward edges from activation #1 and other previously fired back-edges
 * stay quiet so the visual flow matches the real propagation direction.
 */
function isFlowEdgeActive(edge: ViewWfEdge, route: WfEdgeRoute, target: ViewWfNode | undefined): boolean {
	if (!target || target.state !== "running" || target.gateQueuePos !== undefined || target.poolQueued || target.memberWaiting) return false;
	if (edge.token !== "fired") return false;
	const viaEdgeIds = target.enteredViaEdgeIds;
	const viaEdgeId = target.enteredViaEdgeId;
	const viaNodeId = target.enteredVia;
	if (viaEdgeIds?.length || viaEdgeId || viaNodeId) {
		if (!route.back) return false;
		if (viaEdgeIds?.length && edge.id) return viaEdgeIds.includes(edge.id);
		if (viaEdgeId && edge.id) return edge.id === viaEdgeId;
		return viaNodeId !== undefined && edge.from === viaNodeId;
	}
	return !route.back;
}

/** Ordered cells along a route (start → arrow, arrow excluded). */
export function routeCells(route: WfEdgeRoute): Array<{ x: number; y: number }> {
	const cells: Array<{ x: number; y: number }> = [];
	const pts = route.points;
	for (let i = 0; i < pts.length - 1; i += 1) {
		const p = pts[i]!;
		const q = pts[i + 1]!;
		const dx = Math.sign(q.x - p.x);
		const dy = Math.sign(q.y - p.y);
		let x = p.x;
		let y = p.y;
		if (i === 0) cells.push({ x, y });
		while (x !== q.x || y !== q.y) {
			x += dx;
			y += dy;
			cells.push({ x, y });
		}
	}
	const last = cells[cells.length - 1];
	if (last && last.x === route.arrow.x && last.y === route.arrow.y) cells.pop();
	return cells;
}

/**
 * Draw the whole graph with its origin at `(viewport.x - offsetX, viewport.y - offsetY)`, clipped to `viewport`.
 */
export function drawWorkflowGraph(
	canvas: Canvas,
	wf: Pick<ViewWorkflow, "nodes" | "edges">,
	layout: WfGraphLayout,
	viewport: Rect,
	offset: { x: number; y: number },
	opts: WfDrawOptions,
): void {
	const { palette, lang } = opts;
	const ascii = palette.ascii;
	const ox = viewport.x - offset.x;
	const oy = viewport.y - offset.y;
	const nodeById = new Map(wf.nodes.map((n) => [n.id, n]));
	const hasForwardOut = new Set(wf.edges.filter((e) => !e.back && e.from !== e.to).map((e) => e.from));
	const maxLayer = Math.max(0, layout.layers.length - 1);
	// When the last layer has 2+ terminal output cards, converge them into one shared exit bus (`─╮`/`─┼─▶┃`/`─╯`)
	// to match the runtime AND-convergence semantics instead of drawing separate independent `─▶┃` tails.
	const exitBusEntries: Array<{ node: ViewWfNode; box: NonNullable<ReturnType<typeof layout.boxes.get>> }> = [];
	if (layout.density === "card") {
		for (const node of wf.nodes) {
			if (!node.isOutput || hasForwardOut.has(node.id)) continue;
			const box = layout.boxes.get(node.id);
			if (!box || box.layer !== maxLayer) continue;
			exitBusEntries.push({ node, box });
		}
		exitBusEntries.sort((a, b) => a.box.portY - b.box.portY);
	}
	const useExitBus =
		exitBusEntries.length >= 2 &&
		exitBusEntries[0]!.box.x + exitBusEntries[0]!.box.w + 5 <= layout.width;
	const exitBusIds = new Set(useExitBus ? exitBusEntries.map((e) => e.node.id) : []);
	const exitBusFrames = new Map<string, CellStyle>();
	// Leftmost bottom-border column (graph coords) where a loop edge drops out of each card: state text and the
	// inline exit badge must stay left of it so the `┬` joint lands on a clean border cell.
	const bottomOutX = new Map<string, number>();
	if (layout.density === "card") {
		for (const route of layout.routes) {
			if (route.startDir !== "down") continue;
			const from = wf.edges[route.edge]?.from;
			if (from === undefined) continue;
			const px = route.points[0]!.x;
			bottomOutX.set(from, Math.min(bottomOutX.get(from) ?? px, px));
		}
	}

	canvas.withClip(viewport, () => {
		// 1. Line mask.
		const grid = new Map<number, LineCell>();
		const key = (x: number, y: number) => y * 100_000 + x;
		const touch = (x: number, y: number, bits: number, edge: ViewWfEdge, style: CellStyle, rank: number) => {
			const k = key(x, y);
			const pattern = edgePattern(edge);
			const cur = grid.get(k);
			if (!cur) {
				grid.set(k, { mask: bits, rank, style, pattern, contribs: [{ edge, bits, rank, style, pattern }] });
				return;
			}
			const same = cur.contribs.find((c) => c.edge === edge);
			if (same) same.bits |= bits;
			else cur.contribs.push({ edge, bits, rank, style, pattern });
			cur.mask |= bits;
			if (rank > cur.rank) {
				cur.rank = rank;
				cur.style = style;
				cur.pattern = edgePattern(edge);
			}
		};
		const activeRoutes = new Set(
			layout.routes.filter((r) => isFlowEdgeActive(wf.edges[r.edge]!, r, nodeById.get(wf.edges[r.edge]!.to))),
		);
		// The live path outranks other fired edges so shared fan-out stubs consistently wear the accent.
		const routeRank = (route: WfEdgeRoute): number => edgeRank(wf.edges[route.edge]!) + (activeRoutes.has(route) ? 1 : 0);
		const ordered = [...layout.routes].sort((a, b) => routeRank(a) - routeRank(b));
		const routeStyle = (route: WfEdgeRoute): CellStyle => wfEdgeStyle(wf.edges[route.edge]!, palette, activeRoutes.has(route));
		for (const route of ordered) {
			const edge = wf.edges[route.edge]!;
			const style = routeStyle(route);
			const rank = routeRank(route);
			const cells = routeCells(route);
			for (let i = 0; i < cells.length; i += 1) {
				const c = cells[i]!;
				const prev =
					i === 0
						? route.startDir === "down"
							? { x: c.x, y: c.y - 1 }
							: { x: c.x - 1, y: c.y }
						: cells[i - 1]!;
				const next = i === cells.length - 1 ? route.arrow : cells[i + 1]!;
				let bits = 0;
				for (const nb of [prev, next]) {
					if (nb.x < c.x) bits |= W;
					else if (nb.x > c.x) bits |= E;
					else if (nb.y < c.y) bits |= N;
					else if (nb.y > c.y) bits |= S;
				}
				touch(c.x, c.y, bits, edge, style, rank);
			}
		}
		for (const [k, cell] of grid) {
			const y = Math.floor(k / 100_000);
			const x = k - y * 100_000;
			const resolved = resolveCell(cell);
			canvas.setCell(ox + x, oy + y, maskGlyph(resolved.mask, resolved.pattern, ascii), resolved.style);
		}

		// 2. Nodes.
		for (const node of wf.nodes) {
			const box = layout.boxes.get(node.id);
			if (!box) continue;
			const x = ox + box.x;
			const y = oy + box.y;
			const vis = wfNodeVisual(node);
			const selected = node.id === opts.selectedId;
			const isQueuedGate = node.state === "running" && node.gateQueuePos !== undefined;
			const isQueuedPool = node.state === "running" && node.poolQueued === true;
			const isHandingOff = node.state === "running" && Boolean(node.handingOffTo);
			const isMemberWaiting = node.state === "running" && node.memberWaiting === true;
			const isQueued = isQueuedGate || isQueuedPool;
			// Queued gates / pool tasks / handing-off / waiting-member nodes pulse at a slower 900ms cadence (amber for queued/handoff, gray `muted` for waiting), vs 600ms magenta (`accent`) for actively executing nodes.
			const breathe =
				opts.motion &&
				node.state === "running" &&
				Math.floor(opts.now / (isQueued || isHandingOff || isMemberWaiting ? 900 : 600)) % 2 === 1;
			const color: CellStyle = palette.style(vis.color, {
				bold: vis.bold || selected,
				...(vis.dim || breathe ? { dim: true } : {}),
			});
			// Settled (done / passed) cards dim their frame and state word so running and failed cards lead the eye;
			// the `✓ id` title keeps full colour. Selection restores the full frame.
			const frame: CellStyle = vis.settled && !selected ? palette.style(vis.color, { dim: true }) : color;
			// Subtle entry marker left of layer-0 entry nodes when the cell is unoccupied.
			if (node.isEntry && box.layer === 0 && box.x >= 1 && !grid.has(key(box.x - 1, box.portY))) {
				canvas.setCell(x - 1, oy + box.portY, ascii ? ">" : "▸", palette.style("dim"));
			}
			if (layout.density === "pill") {
				const pillText = wfPillText(node, ascii);
				const pillStyle = selected ? { ...color, inverse: true } : color;
				const used = canvas.drawText(x, y, pillText, pillStyle, box.w, true, ascii);
				if (node.isOutput && used >= 2) {
					const exitChar = ascii ? "#" : "⇥";
					const exitX = x + used - 2;
					if (canvas.getChar(exitX, y) === exitChar) {
						canvas.setCell(exitX, y, exitChar, selected ? { ...palette.style("success", { bold: true }), inverse: true } : palette.style("success", { bold: true }));
					}
				}
				continue;
			}
			canvas.drawBox(x, y, box.w, box.h, frame, { kind: vis.border, fill: true, ascii });
			// Keep rounded corners on dashed single-agent/external cards so `agent` (rounded), `pool` (double), and `run` (square) hold in every state.
			if (!ascii && vis.border === "dashed" && node.kind !== "run" && node.kind !== "join" && !node.pool) {
				canvas.setCell(x, y, "╭", frame);
				canvas.setCell(x + box.w - 1, y, "╮", frame);
				canvas.setCell(x, y + box.h - 1, "╰", frame);
				canvas.setCell(x + box.w - 1, y + box.h - 1, "╯", frame);
			}
			const titleIcon = isQueued
				? ascii
					? "~"
					: "◌"
				: isMemberWaiting
					? wfStateIcon("waiting", ascii)
					: wfStateIcon(node.state, ascii);
			const title = ` ${titleIcon} ${node.id} `;
			canvas.drawText(x + 1, y, title, selected ? { ...color, inverse: true, bold: true } : color, box.w - 2, true, ascii);
			// Middle row: executor / pool / command + write marker.
			const marker = node.kind === "agent" ? (node.readOnly ? "ro" : ascii ? "w" : "✎") : "";
			const innerW = box.w - 4;
			const labelW = Math.max(1, innerW - (marker ? marker.length + 1 : 0));
			const labelStyle = node.state === "skipped" || node.state === "cancelled" ? palette.style("dim") : palette.style("text");
			if (node.pool) {
				const poolPrefix = `${palette.icons.pool} `;
				const poolBadgeStyle =
					node.state === "skipped" || node.state === "cancelled"
						? palette.style("dim")
						: palette.style("mdLink", { bold: node.state === "running" });
				const used = canvas.drawText(x + 2, y + 1, poolPrefix, poolBadgeStyle, labelW, false, ascii);
				if (labelW > used) {
					canvas.drawText(x + 2 + used, y + 1, node.label, labelStyle, labelW - used, true, ascii);
				}
			} else {
				canvas.drawText(x + 2, y + 1, node.label, labelStyle, labelW, true, ascii);
			}
			if (marker) {
				const ms = node.readOnly ? palette.style("dim") : palette.style("warning", { bold: true });
				canvas.drawText(x + box.w - 2 - marker.length, y + 1, marker, ms, marker.length, false, ascii);
			}
			// Bottom border: state word / clock · ×N; terminal output nodes draw a pixel-aligned `─▶┃` tail when room is free.
			const runSince = node.state === "running" && !isQueued ? (node.startedAt ?? (node.kind === "run" ? node.updatedAt : undefined)) : undefined;
			const waitSince = isMemberWaiting ? (node.memberWaitSince ?? runSince) : undefined;
			let status = isQueuedGate
				? fill(lang, TXT.wf.gateQueuedCard, {
						pos: node.gateQueuePos!,
						dur: wfClock(opts.now - (node.gateQueuedAt ?? node.updatedAt ?? opts.now)),
					})
				: isQueuedPool
					? fill(lang, TXT.wf.poolQueuedCard, {
							dur: wfClock(opts.now - (node.poolQueuedAt ?? node.updatedAt ?? opts.now)),
						})
					: isHandingOff
						? fill(lang, TXT.wf.handingOffCard, { to: node.handingOffTo! })
						: isMemberWaiting
							? (() => {
									const waitWord = wfStateWord(node, lang);
									if (waitSince === undefined) return waitWord;
									const full = `${waitWord} ${wfClock(opts.now - waitSince)}`;
									return visibleWidth(full) + 2 <= box.w - 3 ? full : waitWord;
								})()
							: runSince !== undefined
								? wfClock(opts.now - runSince)
								: wfStateWord(node, lang);
			if (node.activations > 1) status += ` ${ascii ? "x" : "×"}${node.activations}`;
			const inExitBus = exitBusIds.has(node.id);
			if (inExitBus) exitBusFrames.set(node.id, frame);
			const tailFree =
				Boolean(node.isOutput) &&
				!inExitBus &&
				!hasForwardOut.has(node.id) &&
				box.x + box.w + 3 <= layout.width &&
				!grid.has(key(box.x + box.w, box.portY)) &&
				!grid.has(key(box.x + box.w + 1, box.portY)) &&
				!grid.has(key(box.x + box.w + 2, box.portY));
			const inlineExit = Boolean(node.isOutput) && !inExitBus && !tailFree;
			// First unavailable bottom-border column on the right (relative): the corner, or a loop port dropping out.
			const outPort = bottomOutX.get(node.id);
			const rightLimit = outPort !== undefined ? Math.max(2, outPort - box.x) : box.w - 1;
			const statusW = outPort !== undefined ? rightLimit - (inlineExit ? 4 : 1) : box.w - (inlineExit ? 4 : 3);
			const statusUsed = canvas.drawText(x + 1, y + box.h - 1, ` ${status} `, frame, Math.max(1, statusW), true, ascii);
			const exitGlyph = ascii ? "#" : "⇥";
			const exitStyle = palette.style("success", { bold: true });
			const spareRight = rightLimit - 1 - statusUsed;
			if (inlineExit) {
				// No room for a tail (mid-graph exit or crowded gutter): a plain green `⇥` on the bottom border.
				if (spareRight >= 3) {
					canvas.drawText(x + rightLimit - 3, y + box.h - 1, ` ${exitGlyph} `, exitStyle, 3, false, ascii);
				} else {
					canvas.setCell(x + rightLimit - 1, y + box.h - 1, exitGlyph, exitStyle);
				}
			}
			if (tailFree) {
				const finished = (node.state === "passed" || node.state === "done") && node.verdict !== "fail";
				const tailStyle = palette.style("success", finished ? {} : { dim: true });
				const rj = canvas.getChar(x + box.w - 1, y + 1);
				const rightJoint = ascii ? "+" : rj === "┃" ? "┣" : rj === "║" ? "╟" : rj === "│" || rj === "┆" ? "├" : undefined;
				if (rightJoint) canvas.setCell(x + box.w - 1, y + 1, rightJoint, frame);
				// Use `─▶┃` (box-drawing line + centered arrow + box-drawing stop bar) instead of `──⇥`: font arrow
				// glyphs like `⇥` sit off the box-drawing centerline on many terminals, whereas `─▶┃` stays pixel-aligned.
				canvas.setCell(x + box.w, y + 1, ascii ? "-" : "─", tailStyle);
				canvas.setCell(x + box.w + 1, y + 1, palette.icons.arrow.right, tailStyle);
				canvas.setCell(x + box.w + 2, y + 1, ascii ? "|" : "┃", finished ? exitStyle : palette.style("success"));
			}
		}

		// 2b. Shared converging exit bus for 2+ terminal output cards in the last layer (`─╮` / `─┼─▶┃` / `─╯`).
		if (useExitBus) {
			const busX0 = exitBusEntries[0]!.box.x + exitBusEntries[0]!.box.w;
			const trunkX = busX0 + 1;
			const minY = exitBusEntries[0]!.box.portY;
			const maxY = exitBusEntries[exitBusEntries.length - 1]!.box.portY;
			const isSettledPass = (n: ViewWfNode) => (n.state === "passed" || n.state === "done") && n.verdict !== "fail";
			const allDone = exitBusEntries.every((e) => isSettledPass(e.node));
			const busStyle = palette.style("success", allDone ? {} : { dim: true });
			const byPortY = new Map(exitBusEntries.map((e) => [e.box.portY, e]));

			// Pick the vertical midpoint for the unified `─▶┃` stem, nudging to the nearest clear row if a back-edge
			// happens to occupy the stem cells.
			const idealMidY = Math.floor((minY + maxY) / 2);
			let midY = idealMidY;
			const stemClear = (cy: number) =>
				!grid.has(key(trunkX + 1, cy)) && !grid.has(key(trunkX + 2, cy)) && !grid.has(key(trunkX + 3, cy));
			if (!stemClear(midY)) {
				for (let d = 1; d <= maxY - minY; d += 1) {
					if (idealMidY - d >= minY && stemClear(idealMidY - d)) {
						midY = idealMidY - d;
						break;
					}
					if (idealMidY + d <= maxY && stemClear(idealMidY + d)) {
						midY = idealMidY + d;
						break;
					}
				}
			}

			// Branch stubs and card right-border joints.
			for (const { node, box } of exitBusEntries) {
				const bx = ox + box.x;
				const by = oy + box.portY;
				const rj = canvas.getChar(bx + box.w - 1, by);
				const rightJoint = ascii ? "+" : rj === "┃" ? "┣" : rj === "║" ? "╟" : rj === "│" || rj === "┆" ? "├" : undefined;
				if (rightJoint) canvas.setCell(bx + box.w - 1, by, rightJoint, exitBusFrames.get(node.id) ?? busStyle);
				const branchStyle = palette.style("success", isSettledPass(node) ? {} : { dim: true });
				canvas.setCell(ox + busX0, by, ascii ? "-" : "─", branchStyle);
			}

			// Vertical collector trunk (`╮` / `│` / `┤` / `├` / `┼` / `╯`); horizontal back-edges bridge over it cleanly.
			for (let cy = minY; cy <= maxY; cy += 1) {
				const entryAtY = byPortY.get(cy);
				const isMid = cy === midY;
				const existing = grid.get(key(trunkX, cy));
				if (existing && !entryAtY && !isMid && (existing.mask & HORIZONTAL) !== 0) continue;
				let mask = 0;
				if (cy > minY) mask |= N;
				if (cy < maxY) mask |= S;
				if (entryAtY) mask |= W;
				if (isMid) mask |= E;
				const cellStyle =
					allDone || (entryAtY && isSettledPass(entryAtY.node) && !isMid)
						? palette.style("success")
						: palette.style("success", { dim: true });
				canvas.setCell(ox + trunkX, oy + cy, maskGlyph(mask, "solid", ascii), cellStyle);
			}

			// Unified pixel-aligned exit stem (`─▶┃` / `->|`).
			canvas.setCell(ox + trunkX + 1, oy + midY, ascii ? "-" : "─", busStyle);
			canvas.setCell(ox + trunkX + 2, oy + midY, palette.icons.arrow.right, busStyle);
			canvas.setCell(
				ox + trunkX + 3,
				oy + midY,
				ascii ? "|" : "┃",
				allDone ? palette.style("success", { bold: true }) : palette.style("success"),
			);
		}

		// 3. Joints on source borders, arrow heads, labels, flow dots.
		for (const route of layout.routes) {
			const edge = wf.edges[route.edge]!;
			const style = routeStyle(route);
			const src = layout.boxes.get(edge.from);
			const start = route.points[0]!;
			if (src && layout.density === "card") {
				if (route.startDir === "down") {
					const jx = ox + start.x;
					const jy = oy + start.y - 1;
					const cur = canvas.getChar(jx, jy);
					const joint = ascii
						? cur === "-"
							? "+"
							: undefined
						: cur === "━"
							? "┳"
							: cur === "═"
								? "╤"
								: cur === "─" || cur === "┄"
									? "┬"
									: undefined;
					if (joint) canvas.setCell(jx, jy, joint, canvas.getStyle(jx, jy));
				} else {
					const jx = ox + start.x - 1;
					const jy = oy + start.y;
					const cur = canvas.getChar(jx, jy);
					const joint = ascii
						? cur === "|" || cur === "+"
							? "+"
							: undefined
						: cur === "┃"
							? "┣"
							: cur === "║"
								? "╟"
								: cur === "╝"
									? "╧"
									: cur === "╯" || cur === "┘" || cur === "┛"
										? "┴"
										: cur === "│" || cur === "┆"
											? "├"
											: undefined;
					if (joint) canvas.setCell(jx, jy, joint, canvas.getStyle(jx, jy));
				}
			}
			const head = route.arrow.dir === "up" ? palette.icons.arrow.up : palette.icons.arrow.right;
			canvas.setCell(ox + route.arrow.x, oy + route.arrow.y, head, style);
			if (route.label && edge.when !== "always") {
				const glyph = edge.when === "pass" ? (ascii ? "v" : "✓") : ascii ? "x" : "✗";
				canvas.setCell(ox + route.label.x, oy + route.label.y, glyph, style);
			}
			let textSpan: { y: number; x0: number; x1: number } | undefined;
			if (route.loopLabel) {
				const bound = edge.max !== undefined ? `${edge.runs}/${edge.max}` : `${ascii ? "x" : "×"}${edge.runs}`;
				const pendingMark = edge.pendingReentry ? (ascii ? " ~" : " ⏳") : "";
				const lanePts = route.points.filter((p) => p.y === route.loopLabel!.y);
				const span = lanePts.length >= 2 ? Math.abs(lanePts[0]!.x - lanePts[lanePts.length - 1]!.x) - 1 : 99;
				const full = ` ${ascii ? "@" : "↺"} ${bound}${pendingMark} `;
				const tight = `${ascii ? "@" : "↺"}${bound}${edge.pendingReentry ? (ascii ? "~" : "⏳") : ""}`;
				const text = visibleWidth(full) <= span ? full : visibleWidth(tight) <= span ? tight : "";
				if (text) {
					const tw = visibleWidth(text);
					const x0 = route.loopLabel.x - Math.floor(tw / 2);
					canvas.drawText(ox + x0, oy + route.loopLabel.y, text, style, tw, false, ascii);
					textSpan = { y: route.loopLabel.y, x0, x1: x0 + tw - 1 };
				}
			} else if (!route.back && edge.max !== undefined) {
				// Forward bounded edges (e.g. `verify -> fix (fail, max=2)` closing an overlapping loop whose back edge
				// carries no `max` of its own): render `runs/max` on the longest clear horizontal span of the route.
				const bound = `${edge.runs}/${edge.max}`;
				let bestStart = 0;
				let bestLen = 0;
				let bestY = 0;
				for (let pi = 0; pi < route.points.length - 1; pi += 1) {
					const a = route.points[pi]!;
					const b = route.points[pi + 1]!;
					if (a.y !== b.y) continue;
					const y = a.y;
					const lo = Math.min(a.x, b.x) + 1;
					const hi = Math.max(a.x, b.x) - 1;
					let runStart = lo;
					let runLen = 0;
					for (let cx = lo; cx <= hi; cx += 1) {
						const ch = canvas.getChar(ox + cx, oy + y);
						const isHoriz = ch === "─" || ch === "╌" || ch === "┈" || ch === "-" || ch === ".";
						const reserved =
							(cx === route.arrow.x && y === route.arrow.y) ||
							(route.label !== undefined && cx === route.label.x && y === route.label.y);
						if (isHoriz && !reserved) {
							if (runLen === 0) runStart = cx;
							runLen += 1;
							if (runLen > bestLen) {
								bestStart = runStart;
								bestLen = runLen;
								bestY = y;
							}
						} else {
							runLen = 0;
						}
					}
				}
				const full = ` ${bound} `;
				const text = full.length <= bestLen ? full : bound.length <= bestLen ? bound : "";
				if (text) {
					const x0 = bestStart + Math.floor((bestLen - text.length) / 2);
					canvas.drawText(ox + x0, oy + bestY, text, style, text.length, false, ascii);
					textSpan = { y: bestY, x0, x1: x0 + text.length - 1 };
				}
			}
			const target = nodeById.get(edge.to);
			if (opts.motion && isFlowEdgeActive(edge, route, target)) {
				const cells = routeCells(route);
				if (cells.length > 1) {
					const dotStyle = palette.style("accent", { bold: true });
					const dotChar = ascii ? "o" : "•";
					const tick = Math.floor(opts.now / 90);
					const step = cells.length > FLOW_PULSE_STRIDE ? FLOW_PULSE_STRIDE : cells.length;
					for (let idx = tick % step; idx < cells.length; idx += step) {
						const c = cells[idx]!;
						// Glide cleanly underneath inline loop/bound badges (`↺ 2/3`, `0/3`) instead of overwriting characters.
						if (textSpan && c.y === textSpan.y && c.x >= textSpan.x0 && c.x <= textSpan.x1) continue;
						canvas.setCell(ox + c.x, oy + c.y, dotChar, dotStyle);
					}
				}
			}
		}
	});
}
