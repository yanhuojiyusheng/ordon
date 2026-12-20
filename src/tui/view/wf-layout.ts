/**
 * Deterministic layered layout for the `k` pane Workflows graph (pure, no Canvas / palette dependency).
 *
 * A compact Sugiyama pipeline tuned for terminal cells:
 * 1. rank every node by the longest forward path (`back` edges excluded) so the graph reads left → right;
 * 2. split forward edges that span more than one layer with dummy waypoints so lines only ever travel
 *    through inter-layer gutters and never cross a node card;
 * 3. reduce crossings with alternating barycenter sweeps (ties keep declaration order);
 * 4. place nodes vertically at the mean port row of their neighbours with a minimum pitch (push-down only);
 * 5. assign every vertical run a channel column inside its gutter (interval colouring, gutters widen on demand)
 *    and route loop (`back`) edges through dedicated lanes underneath the graph.
 *
 * The same input always yields the same output, so the graph never jitters between frames.
 */

import { visibleWidth } from "@earendil-works/pi-tui";
import type { ViewWfEdge, ViewWfNode, ViewWorkflow } from "./types.js";

export type WfDensity = "card" | "pill";

export interface WfPoint {
	x: number;
	y: number;
}

export interface WfNodeBox {
	id: string;
	x: number;
	y: number;
	w: number;
	h: number;
	layer: number;
	/** Row the forward edges attach to (card: middle row; pill: the only row). */
	portY: number;
}

export interface WfEdgeRoute {
	/** Index into `wf.edges`. */
	edge: number;
	back: boolean;
	/** Orthogonal polyline; consecutive points share x or y. */
	points: WfPoint[];
	/** Arrow head cell and its glyph direction. */
	arrow: WfPoint & { dir: "right" | "up" };
	/** Outcome glyph cell (`pass`/`fail` edges only). */
	label?: WfPoint;
	/** Loop counter anchor (back edges only): centre cell of the lane run. */
	loopLabel?: WfPoint;
}

export interface WfGraphLayout {
	density: WfDensity;
	width: number;
	height: number;
	boxes: Map<string, WfNodeBox>;
	routes: WfEdgeRoute[];
	/** Real node ids per layer, sorted top → bottom (drives keyboard navigation). */
	layers: string[][];
	/** Uniform card width used in card density (0 in pill density). */
	cardW: number;
}

export const WF_CARD_H = 3;
export const WF_CARD_MIN_W = 14;
export const WF_CARD_MAX_W = 20;
const CARD_PITCH = WF_CARD_H + 1;
const PILL_PITCH = 2;
/** Columns kept free in each gutter: 1 after the source exit and 2 before the arrow (`─▶`). */
const GUTTER_PAD_LEFT = 1;
const GUTTER_PAD_RIGHT = 2;
const SWEEPS = 4;

/** Glyph shown for a node's state in titles, pills and the list (Unicode; ASCII handled by the drawer). */
export function wfStateIcon(state: ViewWfNode["state"], ascii = false): string {
	switch (state) {
		case "running":
			return ascii ? "*" : "●";
		case "passed":
		case "done":
			return ascii ? "v" : "✓";
		case "failed":
		case "blocked":
			return ascii ? "x" : "✗";
		case "skipped":
		case "cancelled":
			return ascii ? "-" : "⊘";
		case "external":
			return ascii ? ">" : "⇢";
		default:
			return ascii ? "o" : "○";
	}
}

/** Pill text for a node (`✓plan ×2⇥`). */
export function wfPillText(node: ViewWfNode, ascii = false): string {
	const icon = wfStateIcon(node.state, ascii);
	const name = node.kind === "run" ? `$${node.id}` : node.kind === "external" ? node.label : node.id;
	const times = node.activations > 1 ? ` ${ascii ? "x" : "×"}${node.activations}` : "";
	const exit = node.isOutput ? (ascii ? "#" : "⇥") : "";
	return `[${icon}${name}${times}${exit}]`;
}

/** Natural card width for a node (clamped later to the shared card width). */
function naturalCardWidth(node: ViewWfNode): number {
	const title = visibleWidth(node.id) + 6; // `╭ ● id ─╮`
	const label = visibleWidth(node.label) + 7; // `│ label  ✎ │`
	return Math.max(title, label);
}

interface LNode {
	id: string;
	real: boolean;
	layer: number;
	w: number;
	h: number;
	y: number;
	order: number;
	decl: number;
}

interface Segment {
	from: string;
	to: string;
	/** Owning forward edge index. */
	edge: number;
	/** True for the final segment (draws the arrow head and label). */
	last: boolean;
}

export function layoutWorkflowGraph(wf: Pick<ViewWorkflow, "nodes" | "edges">, density: WfDensity): WfGraphLayout {
	const ids = wf.nodes.map((n) => n.id);
	const byId = new Map(wf.nodes.map((n) => [n.id, n]));
	const decl = new Map(ids.map((id, i) => [id, i]));
	const forward: Array<{ e: ViewWfEdge; i: number }> = [];
	const back: Array<{ e: ViewWfEdge; i: number }> = [];
	wf.edges.forEach((e, i) => {
		if (!byId.has(e.from) || !byId.has(e.to) || e.from === e.to) return;
		(e.back ? back : forward).push({ e, i });
	});

	// 1. Longest-path ranking (Kahn; any residual cycle among forward edges is broken by declaration order).
	const indeg = new Map(ids.map((id) => [id, 0]));
	const outs = new Map<string, string[]>();
	for (const { e } of forward) {
		indeg.set(e.to, (indeg.get(e.to) ?? 0) + 1);
		outs.set(e.from, [...(outs.get(e.from) ?? []), e.to]);
	}
	const rank = new Map(ids.map((id) => [id, 0]));
	const done = new Set<string>();
	const queue = ids.filter((id) => indeg.get(id) === 0);
	while (done.size < ids.length) {
		if (queue.length === 0) {
			const next = ids.find((id) => !done.has(id));
			if (!next) break;
			queue.push(next);
		}
		queue.sort((a, b) => (decl.get(a) ?? 0) - (decl.get(b) ?? 0));
		const cur = queue.shift()!;
		if (done.has(cur)) continue;
		done.add(cur);
		for (const to of outs.get(cur) ?? []) {
			if (done.has(to)) continue;
			rank.set(to, Math.max(rank.get(to) ?? 0, (rank.get(cur) ?? 0) + 1));
			const d = (indeg.get(to) ?? 0) - 1;
			indeg.set(to, d);
			if (d === 0) queue.push(to);
		}
	}

	// Node sizes.
	const cardW =
		density === "card"
			? Math.max(WF_CARD_MIN_W, Math.min(WF_CARD_MAX_W, Math.max(0, ...wf.nodes.map(naturalCardWidth))))
			: 0;
	const nodeH = density === "card" ? WF_CARD_H : 1;
	const pitch = density === "card" ? CARD_PITCH : PILL_PITCH;
	const portOffset = density === "card" ? 1 : 0;

	const lnodes = new Map<string, LNode>();
	for (const id of ids) {
		const n = byId.get(id)!;
		lnodes.set(id, {
			id,
			real: true,
			layer: rank.get(id) ?? 0,
			w: density === "card" ? cardW : visibleWidth(wfPillText(n)),
			h: nodeH,
			y: 0,
			order: 0,
			decl: decl.get(id) ?? 0,
		});
	}

	// 2. Dummy waypoints for long forward edges.
	const segments: Segment[] = [];
	for (const { e, i } of forward) {
		const a = lnodes.get(e.from)!;
		const b = lnodes.get(e.to)!;
		if (b.layer <= a.layer) continue;
		let prev = e.from;
		for (let l = a.layer + 1; l < b.layer; l += 1) {
			const did = `\u0000d${i}:${l}`;
			lnodes.set(did, { id: did, real: false, layer: l, w: 0, h: nodeH, y: 0, order: 0, decl: a.decl + 0.5 });
			segments.push({ from: prev, to: did, edge: i, last: false });
			prev = did;
		}
		segments.push({ from: prev, to: e.to, edge: i, last: true });
	}

	const maxLayer = Math.max(0, ...[...lnodes.values()].map((n) => n.layer));
	const layers: LNode[][] = Array.from({ length: maxLayer + 1 }, () => []);
	for (const n of lnodes.values()) layers[n.layer]!.push(n);
	for (const layer of layers) {
		layer.sort((a, b) => a.decl - b.decl || (a.id < b.id ? -1 : 1));
		layer.forEach((n, i) => {
			n.order = i;
		});
	}
	const preds = new Map<string, string[]>();
	const succs = new Map<string, string[]>();
	for (const s of segments) {
		preds.set(s.to, [...(preds.get(s.to) ?? []), s.from]);
		succs.set(s.from, [...(succs.get(s.from) ?? []), s.to]);
	}

	// 3. Barycenter sweeps.
	const reorder = (layer: LNode[], neigh: Map<string, string[]>): void => {
		const key = new Map<string, number>();
		for (const n of layer) {
			const ns = neigh.get(n.id) ?? [];
			key.set(n.id, ns.length ? ns.reduce((s, id) => s + lnodes.get(id)!.order, 0) / ns.length : n.order);
		}
		layer.sort((a, b) => key.get(a.id)! - key.get(b.id)! || a.order - b.order);
		layer.forEach((n, i) => {
			n.order = i;
		});
	};
	for (let s = 0; s < SWEEPS; s += 1) {
		for (let l = 1; l <= maxLayer; l += 1) reorder(layers[l]!, preds);
		for (let l = maxLayer - 1; l >= 0; l -= 1) reorder(layers[l]!, succs);
	}

	// 4. Vertical placement: mean neighbour port row, minimum pitch, push-down only.
	const port = (n: LNode): number => n.y + portOffset;
	const place = (layer: LNode[], neigh: Map<string, string[]> | undefined, onlyFree: boolean): void => {
		let floor = 0;
		for (const n of layer) {
			const ns = neigh ? (neigh.get(n.id) ?? []) : [];
			let desired = onlyFree && (preds.get(n.id)?.length ?? 0) > 0 ? n.y : floor;
			if (ns.length && (!onlyFree || (preds.get(n.id)?.length ?? 0) === 0)) {
				desired = Math.round(ns.reduce((s, id) => s + port(lnodes.get(id)!), 0) / ns.length) - portOffset;
			}
			n.y = Math.max(desired, floor);
			floor = n.y + pitch;
		}
	};
	for (const layer of layers) layer.forEach((n, i) => {
		n.y = i * pitch;
	});
	for (let l = 1; l <= maxLayer; l += 1) place(layers[l]!, preds, false);
	for (let l = maxLayer - 1; l >= 0; l -= 1) place(layers[l]!, succs, true);
	for (let l = 1; l <= maxLayer; l += 1) place(layers[l]!, preds, false);
	const minY = Math.min(...[...lnodes.values()].map((n) => n.y));
	for (const n of lnodes.values()) n.y -= minY;

	// 5a. Channel demand per gutter. Gutter g sits left of layer g (g = 0 is the left margin, used by loop entries only).
	interface Run {
		gutter: number;
		group: string;
		lo: number;
		hi: number;
		channel: number;
	}
	const runs: Run[] = [];
	const segRun = new Map<Segment, Run>();
	const fanOut = new Map<string, number>();
	for (const s of segments) fanOut.set(s.from, (fanOut.get(s.from) ?? 0) + 1);
	for (const s of segments) {
		const a = lnodes.get(s.from)!;
		const b = lnodes.get(s.to)!;
		if (port(a) === port(b)) continue;
		const group = (fanOut.get(s.from) ?? 0) > 1 ? `out:${s.from}` : `in:${s.to}`;
		const gutter = b.layer;
		let run = runs.find((r) => r.gutter === gutter && r.group === group);
		if (run) {
			run.lo = Math.min(run.lo, port(a), port(b));
			run.hi = Math.max(run.hi, port(a), port(b));
		} else {
			run = { gutter, group, lo: Math.min(port(a), port(b)), hi: Math.max(port(a), port(b)), channel: 0 };
			runs.push(run);
		}
		segRun.set(s, run);
	}
	// Loop edges: one vertical run right of the source and one left of the target.
	const backRow = (n: LNode): number => (density === "card" ? n.y + n.h - 1 : n.y);
	const graphBottom = Math.max(0, ...[...lnodes.values()].map((n) => n.y + n.h));
	const backSorted = [...back].sort((p, q) => {
		const span = (x: { e: ViewWfEdge }) => lnodes.get(x.e.from)!.layer - lnodes.get(x.e.to)!.layer;
		return span(p) - span(q) || p.i - q.i;
	});
	const backRuns = new Map<number, { out: Run; in: Run; lane: number }>();
	backSorted.forEach(({ e, i }, laneIdx) => {
		const a = lnodes.get(e.from)!;
		const b = lnodes.get(e.to)!;
		const lane = graphBottom + laneIdx;
		const out: Run = { gutter: a.layer + 1, group: `bo:${i}`, lo: backRow(a), hi: lane, channel: 0 };
		const inn: Run = { gutter: b.layer, group: `bi:${i}`, lo: backRow(b), hi: lane, channel: 0 };
		runs.push(out, inn);
		backRuns.set(i, { out, in: inn, lane });
	});

	// 5b. Interval colouring per gutter (forward runs first so trunks hug the source side).
	const gutterCount = maxLayer + 2;
	const channelsPerGutter: number[] = new Array(gutterCount).fill(0);
	for (let g = 0; g < gutterCount; g += 1) {
		const mine = runs
			.filter((r) => r.gutter === g)
			.sort((p, q) => {
				const pb = p.group.startsWith("b") ? 1 : 0;
				const qb = q.group.startsWith("b") ? 1 : 0;
				return pb - qb || p.lo - q.lo || p.hi - q.hi || (p.group < q.group ? -1 : 1);
			});
		const busy: Array<Array<[number, number]>> = [];
		for (const r of mine) {
			let c = 0;
			while (busy[c]?.some(([lo, hi]) => !(r.hi < lo || r.lo > hi))) c += 1;
			(busy[c] ??= []).push([r.lo, r.hi]);
			r.channel = c;
		}
		channelsPerGutter[g] = busy.length;
	}

	// 5c. Horizontal positions.
	const colW = layers.map((layer) => Math.max(1, ...layer.filter((n) => n.real).map((n) => n.w), density === "card" ? cardW : 1));
	const gutterW = channelsPerGutter.map((c, g) => {
		if (g === 0) return c > 0 ? c + GUTTER_PAD_RIGHT : 0;
		if (g === gutterCount - 1) return c > 0 ? c + GUTTER_PAD_LEFT + 1 : 0;
		return Math.max(density === "card" ? 5 : 4, c + GUTTER_PAD_LEFT + GUTTER_PAD_RIGHT);
	});
	const layerX: number[] = [];
	let cursor = gutterW[0]!;
	for (let l = 0; l <= maxLayer; l += 1) {
		layerX[l] = cursor;
		cursor += colW[l]! + gutterW[l + 1]!;
	}
	const width = cursor;
	const gutterX0 = (g: number): number => (g === 0 ? 0 : layerX[g - 1]! + colW[g - 1]!);
	// Forward channels count from the left edge of the gutter; loop-entry channels in the left margin count from the right.
	const channelX = (r: Run): number => {
		if (r.gutter === 0) return gutterW[0]! - GUTTER_PAD_RIGHT - 1 - r.channel;
		return gutterX0(r.gutter) + GUTTER_PAD_LEFT + r.channel;
	};

	const boxes = new Map<string, WfNodeBox>();
	for (const n of lnodes.values()) {
		if (!n.real) continue;
		// Centre narrower pills inside their layer column so trunks stay aligned.
		const x = layerX[n.layer]!;
		boxes.set(n.id, { id: n.id, x, y: n.y, w: n.w, h: n.h, layer: n.layer, portY: n.y + portOffset });
	}
	const rightOf = (n: LNode): number => (n.real ? layerX[n.layer]! + n.w : layerX[n.layer]! + colW[n.layer]!);
	const leftOf = (n: LNode): number => layerX[n.layer]!;

	// 5d. Routes.
	const routes: WfEdgeRoute[] = [];
	const byEdge = new Map<number, Segment[]>();
	for (const s of segments) byEdge.set(s.edge, [...(byEdge.get(s.edge) ?? []), s]);
	for (const { e, i } of forward) {
		const segs = byEdge.get(i);
		if (!segs?.length) continue;
		const pts: WfPoint[] = [];
		const push = (p: WfPoint) => {
			const lastPt = pts[pts.length - 1];
			if (!lastPt || lastPt.x !== p.x || lastPt.y !== p.y) pts.push(p);
		};
		for (const s of segs) {
			const a = lnodes.get(s.from)!;
			const b = lnodes.get(s.to)!;
			const sx = rightOf(a);
			const sy = port(a);
			const ty = port(b);
			push({ x: sx, y: sy });
			const run = segRun.get(s);
			if (run) {
				const cx = channelX(run);
				push({ x: cx, y: sy });
				push({ x: cx, y: ty });
			}
			// Dummy waypoints pass straight through their (empty) layer column.
			push({ x: s.last ? leftOf(b) - 1 : leftOf(b), y: ty });
			if (!s.last) push({ x: rightOf(b), y: ty });
		}
		const end = pts[pts.length - 1]!;
		const route: WfEdgeRoute = { edge: i, back: false, points: pts, arrow: { x: end.x, y: end.y, dir: "right" } };
		if (e.when !== "always") route.label = { x: end.x - 1, y: end.y };
		routes.push(route);
	}
	for (const { e, i } of back) {
		const br = backRuns.get(i);
		if (!br) continue;
		const a = lnodes.get(e.from)!;
		const b = lnodes.get(e.to)!;
		const sx = rightOf(a);
		const sy = backRow(a);
		const ox = channelX(br.out);
		const ix = channelX(br.in);
		const ty = backRow(b);
		const ax = leftOf(b) - 1;
		const points: WfPoint[] = [
			{ x: sx, y: sy },
			{ x: ox, y: sy },
			{ x: ox, y: br.lane },
			{ x: ix, y: br.lane },
			{ x: ix, y: ty },
			{ x: ax, y: ty },
		];
		routes.push({
			edge: i,
			back: true,
			points,
			arrow: { x: ax, y: ty, dir: "right" },
			...(e.when !== "always" && ox > sx ? { label: { x: sx, y: sy } } : {}),
			loopLabel: { x: Math.floor((ox + ix) / 2), y: br.lane },
		});
	}

	const height = graphBottom + back.length;
	const navLayers = layers.map((layer) =>
		layer
			.filter((n) => n.real)
			.sort((a, b) => a.y - b.y)
			.map((n) => n.id),
	);
	return { density, width, height, boxes, routes, layers: navLayers, cardW };
}

/** Spatial keyboard navigation over the laid-out graph. Returns the next selected node id. */
export function wfNavigate(layout: WfGraphLayout, current: string | undefined, dir: "left" | "right" | "up" | "down"): string | undefined {
	const all = layout.layers.flat();
	if (all.length === 0) return undefined;
	const cur = current ? layout.boxes.get(current) : undefined;
	if (!cur) return all[0];
	const layer = layout.layers[cur.layer] ?? [];
	const idx = layer.indexOf(cur.id);
	if (dir === "up") return layer[Math.max(0, idx - 1)] ?? cur.id;
	if (dir === "down") return layer[Math.min(layer.length - 1, idx + 1)] ?? cur.id;
	const step = dir === "left" ? -1 : 1;
	for (let l = cur.layer + step; l >= 0 && l < layout.layers.length; l += step) {
		const cands = layout.layers[l]!;
		if (cands.length === 0) continue;
		let best = cands[0]!;
		let bestD = Number.POSITIVE_INFINITY;
		for (const id of cands) {
			const d = Math.abs(layout.boxes.get(id)!.portY - cur.portY);
			if (d < bestD) {
				best = id;
				bestD = d;
			}
		}
		return best;
	}
	return cur.id;
}
