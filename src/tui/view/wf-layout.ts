/**
 * Deterministic layered layout for the `k` pane Workflows graph (pure, no Canvas / palette dependency).
 *
 * A compact Sugiyama pipeline tuned for terminal cells:
 * 1. rank every node by the longest forward path (`back` edges excluded) so the graph reads left → right;
 * 2. split forward edges that span more than one layer with dummy waypoints so lines only ever travel
 *    through inter-layer gutters and never cross a node card;
 * 3. reduce crossings with alternating barycenter sweeps (ties keep declaration order);
 * 4. place nodes vertically at the mean port row of their neighbours with a minimum pitch (push-down only);
 * 5. size each layer tightly to its own cards, colour per-gutter vertical channels, and route loop (`back`)
 *    edges underneath the spanned layers (attaching cleanly to the bottom border when an endpoint is the
 *    bottom-most node in its layer, falling back to side gutters otherwise).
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
	/** Direction the edge leaves the source node border (`down` for bottom-attached back edges). */
	startDir: "right" | "down";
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
	/** Widest card width used in card density (0 in pill density). */
	cardW: number;
}

export const WF_CARD_H = 3;
export const WF_CARD_MIN_W = 13;
export const WF_CARD_MAX_W = 20;
const CARD_PITCH = WF_CARD_H + 1;
const PILL_PITCH = 2;
/** Columns kept free in a gutter with vertical channels: 1 after the source exit. */
const GUTTER_PAD_LEFT = 1;
/** Width of the `─▶┃` exit tail drawn right of a single terminal output card in the last layer. */
export const WF_EXIT_TAIL_W = 3;
/** Width of the converging exit collector (`─╮` / `─┼─▶┃` / `─╯`) when the last layer has 2+ terminal output cards. */
export const WF_EXIT_BUS_W = 5;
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

/** Pill text for a node (`⟨✓plan ×2⇥⟩`, `⟨◌$test #1⟩`, or `⟨○⊞final⟩`; ASCII keeps `[…]`). */
export function wfPillText(node: ViewWfNode, ascii = false): string {
	const isQueuedGate = node.state === "running" && node.gateQueuePos !== undefined;
	const isQueuedPool = node.state === "running" && node.poolQueued === true;
	const icon = isQueuedGate || isQueuedPool ? (ascii ? "~" : "◌") : wfStateIcon(node.state, ascii);
	const name =
		node.kind === "run"
			? `$${node.id}`
			: node.kind === "join"
				? `${ascii ? "&" : "⋈"}${node.id}`
				: node.kind === "external"
					? node.label
					: node.pool
						? `${ascii ? "[P]" : "⊞"}${node.id}`
						: node.id;
	const queueTag = isQueuedGate ? ` #${node.gateQueuePos}` : "";
	const times = node.activations > 1 ? ` ${ascii ? "x" : "×"}${node.activations}` : "";
	const exit = node.isOutput ? (ascii ? "#" : "⇥") : "";
	const [open, close] = ascii ? ["[", "]"] : ["⟨", "⟩"];
	return `${open}${icon}${name}${queueTag}${times}${exit}${close}`;
}

/** Tight natural card width for one node (per-layer clamping keeps columns aligned without bloating the whole graph). */
function naturalCardWidth(node: ViewWfNode): number {
	const markerW = node.kind === "agent" ? (node.readOnly ? 2 : 1) : 0;
	const poolPrefixW = node.pool ? 2 : 0; // `⊞ ` badge before the pool / assignee label
	const title = visibleWidth(node.id) + 6; // `╭ ● id ╮` / `╔ ● id ╗`
	const middle = visibleWidth(node.label) + poolPrefixW + 4 + (markerW > 0 ? markerW + 1 : 0); // `║ ⊞ label ro ║`
	const queuedMin =
		node.state === "running" && node.gateQueuePos !== undefined
			? node.activations > 1
				? 21
				: 18
			: node.state === "running" && node.poolQueued
				? node.activations > 1
					? 18
					: 16
				: 0;
	return Math.max(WF_CARD_MIN_W, Math.min(WF_CARD_MAX_W, Math.max(title, middle, queuedMin)));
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

interface CachedWfLayout {
	nodesRef: readonly ViewWfNode[];
	edgesRef: readonly ViewWfEdge[];
	nodesLen: number;
	edgesLen: number;
	layout: WfGraphLayout;
}

const layoutCache = new WeakMap<Pick<ViewWorkflow, "nodes" | "edges">, Partial<Record<WfDensity, CachedWfLayout>>>();

export function layoutWorkflowGraph(wf: Pick<ViewWorkflow, "nodes" | "edges">, density: WfDensity): WfGraphLayout {
	let byDensity = layoutCache.get(wf);
	const cached = byDensity?.[density];
	if (
		cached &&
		cached.nodesRef === wf.nodes &&
		cached.edgesRef === wf.edges &&
		cached.nodesLen === wf.nodes.length &&
		cached.edgesLen === wf.edges.length
	) {
		return cached.layout;
	}
	const layout = computeWorkflowGraphLayout(wf, density);
	if (!byDensity) {
		byDensity = {};
		layoutCache.set(wf, byDensity);
	}
	byDensity[density] = {
		nodesRef: wf.nodes,
		edgesRef: wf.edges,
		nodesLen: wf.nodes.length,
		edgesLen: wf.edges.length,
		layout,
	};
	return layout;
}

function computeWorkflowGraphLayout(wf: Pick<ViewWorkflow, "nodes" | "edges">, density: WfDensity): WfGraphLayout {
	const ids = wf.nodes.map((n) => n.id);
	const byId = new Map(wf.nodes.map((n) => [n.id, n]));
	const decl = new Map(ids.map((id, i) => [id, i]));
	const forward: Array<{ e: ViewWfEdge; i: number }> = [];
	const back: Array<{ e: ViewWfEdge; i: number }> = [];
	wf.edges.forEach((e, i) => {
		if (!byId.has(e.from) || !byId.has(e.to)) return;
		// A self-loop (`b -> b`) can never be a forward edge, even if the record omits `back`.
		(e.back || e.from === e.to ? back : forward).push({ e, i });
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
			w: density === "card" ? naturalCardWidth(n) : visibleWidth(wfPillText(n)),
			h: nodeH,
			y: 0,
			order: 0,
			decl: decl.get(id) ?? 0,
		});
	}

	// 2. Dummy waypoints for long forward edges.
	const segments: Segment[] = [];
	const hasForwardOut = new Set<string>();
	for (const { e, i } of forward) {
		const a = lnodes.get(e.from)!;
		const b = lnodes.get(e.to)!;
		if (b.layer <= a.layer) continue;
		hasForwardOut.add(e.from);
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
	for (const layer of layers) {
		layer.forEach((n, i) => {
			n.y = i * pitch;
		});
	}
	for (let l = 1; l <= maxLayer; l += 1) place(layers[l]!, preds, false);
	for (let l = maxLayer - 1; l >= 0; l -= 1) place(layers[l]!, succs, true);
	for (let l = 1; l <= maxLayer; l += 1) place(layers[l]!, preds, false);
	const minY = lnodes.size > 0 ? Math.min(...[...lnodes.values()].map((n) => n.y)) : 0;
	for (const n of lnodes.values()) n.y -= minY;

	// Uniform card width within each layer keeps stacked cards neatly aligned while narrow layers stay tight.
	const colW = layers.map((layer) => {
		const realW = layer.filter((n) => n.real).map((n) => n.w);
		return Math.max(density === "card" ? WF_CARD_MIN_W : 1, ...realW);
	});
	if (density === "card") {
		for (const n of lnodes.values()) {
			if (n.real) n.w = colW[n.layer]!;
		}
	}

	// 5a. Channel demand per gutter + loop lane allocation.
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
	const gutterHasLabel = new Array<boolean>(maxLayer + 2).fill(false);
	const gutterPadLeft = new Array<number>(maxLayer + 2).fill(GUTTER_PAD_LEFT);
	const gutterPadRight = new Array<number>(maxLayer + 2).fill(0);
	const gutterStraightMinW = new Array<number>(maxLayer + 2).fill(3);
	for (const s of segments) fanOut.set(s.from, (fanOut.get(s.from) ?? 0) + 1);
	for (const s of segments) {
		const a = lnodes.get(s.from)!;
		const b = lnodes.get(s.to)!;
		const edge = wf.edges[s.edge]!;
		if (s.last && edge.when !== "always") gutterHasLabel[b.layer] = true;
		if (a.real && b.real && edge.max !== undefined) {
			// Single-hop forward edge carrying a loop bound (`runs/max`): reserve horizontal room in this gutter so
			// `wf-draw` can always render `runs/max` on an exclusive horizontal stem rather than silently dropping it.
			const boundW = `${edge.runs}/${edge.max}`.length;
			const g = b.layer;
			if (port(a) === port(b)) {
				gutterPadLeft[g] = Math.max(gutterPadLeft[g]!, boundW + 4);
				gutterStraightMinW[g] = Math.max(gutterStraightMinW[g]!, boundW + 4 + (edge.when !== "always" ? 3 : 2));
			} else if ((fanOut.get(s.from) ?? 0) > 1) {
				gutterPadRight[g] = Math.max(gutterPadRight[g]!, boundW + 4 + (edge.when !== "always" ? 2 : 1));
			} else {
				gutterPadLeft[g] = Math.max(gutterPadLeft[g]!, boundW + 4);
			}
		}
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

	// Loop edges: prefer attaching directly to the bottom border when an endpoint is the bottom-most node in its layer.
	const backRow = (n: LNode): number => (density === "card" ? n.y + n.h - 1 : n.y);
	const isBottomMost = (n: LNode): boolean => n.order === layers[n.layer]!.length - 1;
	const layerBottom = layers.map((layer) => Math.max(0, ...layer.map((n) => n.y + n.h)));
	const graphBottom = Math.max(0, ...layerBottom);
	const bottomPorts = new Map<string, Array<{ edge: number; kind: "out" | "in" }>>();
	const backSpan = (x: { e: ViewWfEdge }) => Math.abs(lnodes.get(x.e.from)!.layer - lnodes.get(x.e.to)!.layer);
	// Shortest spans first (inner lanes, first claim on the two bottom-border ports per card). Within equal spans, loops
	// dropping straight out of a bottom-most card go first so their short drops (and `╎✗` labels) never cross another
	// loop's lane.
	const dropsFromBottom = (x: { e: ViewWfEdge }) => x.e.from !== x.e.to && isBottomMost(lnodes.get(x.e.from)!);
	const backSorted = [...back].sort(
		(p, q) => backSpan(p) - backSpan(q) || Number(!dropsFromBottom(p)) - Number(!dropsFromBottom(q)) || p.i - q.i,
	);
	interface BackPlan {
		aBottom: boolean;
		bBottom: boolean;
		out?: Run;
		in?: Run;
		lane: number;
	}
	const backPlans = new Map<number, BackPlan>();
	const laneSpans = new Map<number, Array<[number, number]>>();
	for (const { e, i } of backSorted) {
		const a = lnodes.get(e.from)!;
		const b = lnodes.get(e.to)!;
		const selfLoop = a.id === b.id;
		const aPorts = bottomPorts.get(a.id) ?? [];
		const bPorts = bottomPorts.get(b.id) ?? [];
		// Self-loops always route through the side gutters so the lane has room for its `↺` counter.
		const aBottom = !selfLoop && isBottomMost(a) && aPorts.length < 2;
		const bBottom = !selfLoop && isBottomMost(b) && bPorts.length < 2;
		if (aBottom) bottomPorts.set(a.id, [...aPorts, { edge: i, kind: "out" }]);
		if (bBottom) bottomPorts.set(b.id, [...bPorts, { edge: i, kind: "in" }]);

		const lMin = Math.min(a.layer, b.layer);
		const lMax = Math.max(a.layer, b.layer);
		let spanBottom = 0;
		for (let l = lMin; l <= lMax; l += 1) spanBottom = Math.max(spanBottom, layerBottom[l] ?? 0);
		// Leave at least one row below bottom-attached endpoints for `▲` and `╎✗`.
		let lane = Math.max(spanBottom, aBottom ? a.y + a.h + 1 : backRow(a) + 1, bBottom ? b.y + b.h + 1 : backRow(b) + 1);
		// Stack outward: a later (wider or non-bottom) loop never slips into a row between an earlier loop's lane and its
		// card, where it would cut through that loop's drop and outcome label.
		for (const [row, spans] of laneSpans) {
			if (spans.some(([lo, hi]) => !(lMax < lo || lMin > hi))) lane = Math.max(lane, row + 1);
		}
		laneSpans.set(lane, [...(laneSpans.get(lane) ?? []), [lMin, lMax]]);

		let outRun: Run | undefined;
		let inRun: Run | undefined;
		if (!aBottom) {
			outRun = { gutter: a.layer + 1, group: `bo:${i}`, lo: backRow(a), hi: lane, channel: 0 };
			runs.push(outRun);
		}
		if (!bBottom) {
			// Share one left-side return trunk per target node so multiple overflowing back-edges merge cleanly
			// into a single vertical bus instead of stacking parallel vertical columns beside the target card.
			const inGroup = `bi:${b.id}`;
			const inGutter = b.layer;
			inRun = runs.find((r) => r.gutter === inGutter && r.group === inGroup);
			if (inRun) {
				inRun.lo = Math.min(inRun.lo, backRow(b));
				inRun.hi = Math.max(inRun.hi, lane);
			} else {
				inRun = { gutter: inGutter, group: inGroup, lo: backRow(b), hi: lane, channel: 0 };
				runs.push(inRun);
			}
		}
		backPlans.set(i, { aBottom, bBottom, ...(outRun ? { out: outRun } : {}), ...(inRun ? { in: inRun } : {}), lane });
	}

	// Order bottom ports to eliminate crossings between concentric loop arcs:
	// - outgoing drops: shallower (shorter-span) lanes on the left, deeper lanes on the right;
	// - incoming climbs: deeper (longer-span) lanes on the left, shallower lanes on the right.
	for (const [nodeId, list] of bottomPorts) {
		if (list.length <= 1) continue;
		const sorted = [...list].sort((p, q) => {
			if (p.kind !== q.kind) return p.kind === "out" ? -1 : 1;
			const lp = backPlans.get(p.edge)?.lane ?? 0;
			const lq = backPlans.get(q.edge)?.lane ?? 0;
			return p.kind === "in" ? lq - lp || p.edge - q.edge : lp - lq || p.edge - q.edge;
		});
		bottomPorts.set(nodeId, sorted);
	}

	// 5b. Interval colouring per gutter (forward runs first so trunks hug the source side; leave a 1-column gap
	// before back-edge drops in mixed intermediate gutters so fail labels never touch forward trunks).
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
		const fwdRuns = mine.filter((r) => !r.group.startsWith("b"));
		const backRuns = mine.filter((r) => r.group.startsWith("b"));
		const assignBlock = (groupRuns: Run[], baseChannel: number): number => {
			const busy: Array<Array<[number, number]>> = [];
			for (const r of groupRuns) {
				let c = 0;
				while (busy[c]?.some(([lo, hi]) => !(r.hi < lo || r.lo > hi))) c += 1;
				(busy[c] ??= []).push([r.lo, r.hi]);
				r.channel = baseChannel + c;
			}
			return busy.length;
		};
		const fwdCount = assignBlock(fwdRuns, 0);
		const mixedGap = g > 0 && g < gutterCount - 1 && fwdCount > 0 && backRuns.length > 0 ? 1 : 0;
		const backCount = assignBlock(backRuns, fwdCount + mixedGap);
		channelsPerGutter[g] = fwdCount + (backCount > 0 ? mixedGap + backCount : 0);
	}

	// 5c. Horizontal positions.
	const hasLeftEntry = (layers[0] ?? []).some((n) => n.real && byId.get(n.id)?.isEntry);
	const lastLayerExits =
		density === "card"
			? (layers[maxLayer] ?? []).filter((n) => n.real && byId.get(n.id)?.isOutput && !hasForwardOut.has(n.id))
			: [];
	const rightExitW = lastLayerExits.length >= 2 ? WF_EXIT_BUS_W : lastLayerExits.length === 1 ? WF_EXIT_TAIL_W : 0;
	// Reserve exit tail/collector width plus 1 column of clearance on the right edge before any back-edge drop channel
	// so upper output nodes' back-edges never slice across the exit tail or collector tip.
	const rightGutterPadLeft = rightExitW > 0 ? rightExitW + 1 : gutterPadLeft[gutterCount - 1]!;
	const gutterW = channelsPerGutter.map((c, g) => {
		if (g === 0) return Math.max(hasLeftEntry ? 1 : 0, c > 0 ? c + 2 : 0);
		if (g === gutterCount - 1) return Math.max(rightExitW, c > 0 ? rightGutterPadLeft + c + 1 : 0);
		if (c === 0) return gutterStraightMinW[g]!; // straight `──▶`, `─✓▶`, or `─ 0/3 ─✗▶`
		const rightPad = Math.max(gutterHasLabel[g] ? 3 : 2, gutterPadRight[g]!);
		return gutterPadLeft[g]! + c + rightPad; // `─╮` + channel(s) + (`─✓▶` or `─▶`)
	});
	const layerX: number[] = [];
	let cursor = gutterW[0]!;
	for (let l = 0; l <= maxLayer; l += 1) {
		layerX[l] = cursor;
		cursor += colW[l]! + gutterW[l + 1]!;
	}
	const width = cursor;
	const gutterX0 = (g: number): number => (g === 0 ? 0 : layerX[g - 1]! + colW[g - 1]!);
	const channelX = (r: Run): number => {
		if (r.gutter === 0) return gutterW[0]! - 3 - r.channel;
		if (r.gutter === gutterCount - 1) return gutterX0(r.gutter) + rightGutterPadLeft + r.channel;
		return gutterX0(r.gutter) + gutterPadLeft[r.gutter]! + r.channel;
	};

	const boxes = new Map<string, WfNodeBox>();
	for (const n of lnodes.values()) {
		if (!n.real) continue;
		boxes.set(n.id, { id: n.id, x: layerX[n.layer]!, y: n.y, w: n.w, h: n.h, layer: n.layer, portY: n.y + portOffset });
	}
	const rightOf = (n: LNode): number => (n.real ? layerX[n.layer]! + n.w : layerX[n.layer]! + colW[n.layer]!);
	const leftOf = (n: LNode): number => layerX[n.layer]!;
	const bottomPortX = (n: LNode, edgeIdx: number): number => {
		const list = bottomPorts.get(n.id) ?? [];
		const pos = list.findIndex((p) => p.edge === edgeIdx);
		const x0 = layerX[n.layer]!;
		if (density === "card" && n.w >= 8) {
			// Card bottom borders carry the left-aligned state text (`╰ waiting ┄┄╯`, clipped at `w-3`), so attach loop
			// ports on the clear right end of the border: one port at `w-2`, two ports at `w-4` / `w-2`.
			if (list.length <= 1) return x0 + n.w - 2;
			return pos === 0 ? x0 + n.w - 4 : x0 + n.w - 2;
		}
		if (list.length <= 1 || n.w < 6) return x0 + Math.floor(n.w / 2);
		// Two bottom ports on the same node: place the first on the left third and the second on the right third.
		return pos === 0 ? x0 + Math.max(1, Math.floor(n.w / 3)) : x0 + Math.min(n.w - 2, Math.floor((n.w * 2) / 3));
	};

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
			push({ x: s.last ? leftOf(b) - 1 : leftOf(b), y: ty });
			if (!s.last) push({ x: rightOf(b), y: ty });
		}
		const end = pts[pts.length - 1]!;
		const route: WfEdgeRoute = {
			edge: i,
			back: false,
			startDir: "right",
			points: pts,
			arrow: { x: end.x, y: end.y, dir: "right" },
		};
		if (e.when !== "always") route.label = { x: end.x - 1, y: end.y };
		routes.push(route);
	}
	for (const { e, i } of back) {
		const plan = backPlans.get(i);
		if (!plan) continue;
		const a = lnodes.get(e.from)!;
		const b = lnodes.get(e.to)!;
		const sx = plan.aBottom ? bottomPortX(a, i) : rightOf(a);
		const sy = plan.aBottom ? a.y + a.h : backRow(a);
		const ox = plan.aBottom ? sx : channelX(plan.out!);
		const ix = plan.bBottom ? bottomPortX(b, i) : channelX(plan.in!);
		const ty = plan.bBottom ? b.y + b.h : backRow(b);
		const ax = plan.bBottom ? ix : leftOf(b) - 1;
		const points: WfPoint[] = [{ x: sx, y: sy }];
		if (!plan.aBottom) points.push({ x: ox, y: sy });
		points.push({ x: ox, y: plan.lane }, { x: ix, y: plan.lane }, { x: ix, y: ty });
		if (!plan.bBottom) points.push({ x: ax, y: ty });

		const label =
			e.when !== "always"
				? plan.aBottom
					? { x: sx + 1, y: sy }
					: ox > sx
						? { x: ox, y: sy } // Own channel column so back edges sharing a source port never share a label cell.
						: undefined
				: undefined;
		routes.push({
			edge: i,
			back: true,
			startDir: plan.aBottom ? "down" : "right",
			points,
			arrow: { x: ax, y: ty, dir: plan.bBottom ? "up" : "right" },
			...(label ? { label } : {}),
			loopLabel: { x: Math.floor((ox + ix) / 2), y: plan.lane },
		});
	}

	const maxLaneY = Math.max(-1, ...[...backPlans.values()].map((p) => p.lane));
	const height = Math.max(graphBottom, maxLaneY + 1);
	const navLayers = layers.map((layer) =>
		layer
			.filter((n) => n.real)
			.sort((a, b) => a.y - b.y)
			.map((n) => n.id),
	);
	const cardW = density === "card" ? Math.max(0, ...colW) : 0;
	return { density, width, height, boxes, routes, layers: navLayers, cardW };
}

/** Spatial keyboard navigation over the laid-out graph. Returns the next selected node id. */
export function wfNavigate(
	layout: WfGraphLayout,
	current: string | undefined,
	dir: "left" | "right" | "up" | "down",
): string | undefined {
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
