/**
 * Full-area panoramic global running-workflows graph (`a` toggle inside `[5] Workflows`, `Esc` returns to normal view).
 *
 * Rooted at **Boss** on the left: fans out to every currently running workflow issued by Boss, recursively expands
 * any manager's own running sub-workflows directly out of that manager's node (and attaches any standalone
 * manager-owned running workflows under a compact manager hub so nothing running is ever omitted), with no
 * return-to-Boss loop-back edge. Supports 2D `←→↑↓` panning, `z` density switching, and live node animations.
 */

import { visibleWidth } from "@earendil-works/pi-tui";
import type { Canvas, CellStyle } from "./canvas.js";
import { formatDuration } from "./messages.js";
import type { ViewPalette } from "./palette.js";
import { type StewardLanguage, fill, pickLang, TXT } from "./text.js";
import type { Rect, ViewWorkflow } from "./types.js";
import { drawWorkflowGraph } from "./wf-draw.js";
import { layoutWorkflowGraph, type WfDensity, type WfGraphLayout } from "./wf-layout.js";
import { wfProgress } from "./wf-snapshot.js";
import { type WfPaneGeometry, type WfPaneState, wfStatusIcon, wfStatusStyle } from "./wf-pane.js";

type Segment = [text: string, style: CellStyle];

export interface OverviewPaneOpts {
	palette: ViewPalette;
	lang: StewardLanguage;
	now: number;
	motion: boolean;
	state: WfPaneState;
}

interface BossTreeNode {
	kind: "boss";
	title: string;
	subtitle: string;
	children: OverviewTreeNode[];
	x: number;
	y: number;
	w: number;
	h: number;
	selfW: number;
	selfH: number;
	selfY: number;
	entryX: number;
	entryY: number;
	exitY: number;
}

interface ManagerHubTreeNode {
	kind: "manager_hub";
	owner: string;
	ownerLabel: string;
	department: string;
	runningCount: number;
	children: OverviewTreeNode[];
	x: number;
	y: number;
	w: number;
	h: number;
	selfW: number;
	selfH: number;
	selfY: number;
	entryX: number;
	entryY: number;
	exitY: number;
}

interface WorkflowTreeNode {
	kind: "workflow";
	wf: ViewWorkflow;
	layout: WfGraphLayout;
	headerSegs: Segment[];
	graphOffsetY: number;
	rightChildren: Array<{ sourceNodeId?: string; child: OverviewTreeNode }>;
	belowChildren: Array<{ sourceNodeId: string; child: OverviewTreeNode }>;
	x: number;
	y: number;
	w: number;
	h: number;
	selfW: number;
	selfH: number;
	selfY: number;
	entryX: number;
	entryY: number;
}

type OverviewTreeNode = BossTreeNode | ManagerHubTreeNode | WorkflowTreeNode;

const CONNECT_GAP_X = 6; // horizontal space between parent right edge and child left edge (`──┬──▶`)
const CHILD_GAP_Y = 2; // vertical breathing room between stacked sibling subtrees
const BELOW_GAP_Y = 2; // vertical drop from a mid-graph manager node to its expanded sub-workflows
const TEXT_FALLBACK_MAX = 53;

// 4-bit orthogonal mask for pixel-perfect tree trunk & branch junctions.
const N = 1;
const S = 2;
const E = 4;
const W = 8;

function connectorGlyph(mask: number, ascii: boolean): string {
	if (ascii) {
		const v = (mask & (N | S)) !== 0;
		const h = (mask & (E | W)) !== 0;
		if (v && h) return "+";
		if (v) return "|";
		return "-";
	}
	switch (mask) {
		case E | W:
		case E:
		case W:
			return "─";
		case N | S:
		case N:
		case S:
			return "│";
		case S | E:
			return "┌";
		case S | W:
			return "┐";
		case N | E:
			return "└";
		case N | W:
			return "┘";
		case N | S | E:
			return "├";
		case N | S | W:
			return "┤";
		case S | E | W:
			return "┬";
		case N | E | W:
			return "┴";
		case N | S | E | W:
			return "┼";
		default:
			return "─";
	}
}

function isBossRootWorkflow(wf: ViewWorkflow): boolean {
	if (wf.owner !== "boss") return false;
	const real = wf.nodes.filter((n) => n.kind !== "external");
	return real.length > 0 && real.every((n) => n.kind === "agent" && (n.executor === "boss" || n.target === "boss"));
}

/** Count all currently running delegated workflows shown in the global overview (excluding Boss's own root task). */
export function countGlobalRunningWorkflows(workflows: readonly ViewWorkflow[]): number {
	return workflows.filter((w) => w.live && w.status === "running" && !isBossRootWorkflow(w)).length;
}

function drawSegments(canvas: Canvas, x: number, y: number, w: number, segs: readonly Segment[], ascii: boolean): void {
	let cx = x;
	const maxX = x + w;
	for (const [text, style] of segs) {
		if (cx >= maxX) break;
		cx += canvas.drawText(cx, y, text, style, maxX - cx, true, ascii);
	}
}

function entryBoxOf(wf: ViewWorkflow, layout: WfGraphLayout) {
	const entryNode = wf.nodes.find((n) => n.isEntry && layout.boxes.has(n.id));
	if (entryNode) return layout.boxes.get(entryNode.id);
	const firstId = layout.layers[0]?.[0];
	if (firstId && layout.boxes.has(firstId)) return layout.boxes.get(firstId);
	return layout.boxes.values().next().value;
}

function buildWorkflowHeader(wf: ViewWorkflow, opts: OverviewPaneOpts): { segs: Segment[]; width: number } {
	const { palette, lang, now } = opts;
	const ascii = palette.ascii;
	const { done, total } = wfProgress(wf);
	const clock = formatDuration(now - wf.createdAt);
	const segs: Segment[] = [
		[`${wfStatusIcon(wf.status, ascii)} `, wfStatusStyle(wf.status, palette)],
		[wf.id, palette.style("text", { bold: true })],
		...(wf.name ? [[` · ${wf.name}`, palette.style("text")] as Segment] : []),
		["  ", palette.style("dim")],
		[wf.ownerLabel, palette.style(wf.owner === "boss" ? "warning" : "muted", { bold: true })],
		...(wf.ownerDepartment ? [[` (${wf.ownerDepartment})`, palette.style("dim")] as Segment] : []),
		["  ", palette.style("dim")],
		[`${done}/${total}`, palette.style("muted")],
		...(wf.round > 1
			? [
					["  ", palette.style("dim")] as Segment,
					[fill(lang, TXT.wf.round, { round: wf.round, rework: wf.reworkCount }), palette.style("warning")] as Segment,
				]
			: []),
		["  ", palette.style("dim")],
		[`${ascii ? "t " : "⏱ "}${clock}`, palette.style("muted")],
	];
	const width = segs.reduce((sum, [t]) => sum + visibleWidth(t), 0);
	return { segs, width };
}

/** Build the Boss-rooted hierarchical tree of all currently running workflows. */
function buildRunningOverviewTree(
	running: readonly ViewWorkflow[],
	density: WfDensity,
	opts: OverviewPaneOpts,
): BossTreeNode {
	const { lang, now } = opts;
	const bossRoots = running.filter(isBossRootWorkflow);
	const workFlows = running.filter((w) => !isBossRootWorkflow(w));
	const placed = new Set<string>();

	const claimUnplaced = (pred: (wf: ViewWorkflow) => boolean): ViewWorkflow[] => {
		const matched: ViewWorkflow[] = [];
		for (const wf of workFlows) {
			if (placed.has(wf.id)) continue;
			if (pred(wf)) {
				placed.add(wf.id);
				matched.push(wf);
			}
		}
		return matched;
	};

	const buildWfNode = (wf: ViewWorkflow): WorkflowTreeNode => {
		const layout = layoutWorkflowGraph(wf, density);
		const header = buildWorkflowHeader(wf, opts);
		const graphOffsetY = wf.hasTopology ? 1 : 2;
		const forwardOut = new Set(wf.edges.filter((e) => !e.back && e.from !== e.to).map((e) => e.from));

		// Attach child workflows in deterministic priority order:
		// 1) Explicit `parentWfId === node.taskId` on a specific node
		// 2) Manager/delegate workflows whose `owner === node.executor` (excluding self-owner & boss)
		// 3) Explicit `parentWfId === wf.id` attached to matching-owner node or workflow exit
		const rightChildren: Array<{ sourceNodeId?: string; child: OverviewTreeNode }> = [];
		const belowChildren: Array<{ sourceNodeId: string; child: OverviewTreeNode }> = [];

		const lastLayer = Math.max(0, layout.layers.length - 1);
		const attachToNode = (nodeId: string, childWfs: readonly ViewWorkflow[]): void => {
			if (childWfs.length === 0) return;
			const box = layout.boxes.get(nodeId);
			const isRightEdge = !box || (!forwardOut.has(nodeId) && box.layer === lastLayer);
			for (const cwf of childWfs) {
				const childTree = buildWfNode(cwf);
				if (isRightEdge) {
					rightChildren.push({ sourceNodeId: nodeId, child: childTree });
				} else {
					belowChildren.push({ sourceNodeId: nodeId, child: childTree });
				}
			}
		};

		for (const node of wf.nodes) {
			if (node.kind !== "agent") continue;
			const byTask = node.taskId ? claimUnplaced((c) => c.parentWfId === node.taskId) : [];
			const byExec =
				node.executor && node.executor !== "boss" && node.executor !== wf.owner
					? claimUnplaced((c) => c.owner === node.executor && (!c.parentWfId || c.parentWfId === wf.id || c.parentWfId === node.taskId))
					: [];
			attachToNode(node.id, [...byTask, ...byExec]);
		}

		const byParentWf = claimUnplaced((c) => c.parentWfId === wf.id);
		for (const cwf of byParentWf) {
			const matchingNode = wf.nodes.find((n) => n.kind === "agent" && n.executor === cwf.owner);
			if (matchingNode) {
				attachToNode(matchingNode.id, [cwf]);
			} else {
				rightChildren.push({ child: buildWfNode(cwf) });
			}
		}

		// Keep header compact when rightChildren fan out from a narrow single-node dispatch; leaf workflows show their full header.
		const maxHeaderW = rightChildren.length > 0 ? Math.max(layout.width, 36) : Math.max(layout.width, Math.min(120, header.width));
		const selfW = Math.max(layout.width, Math.min(maxHeaderW, header.width));
		const selfH = graphOffsetY + layout.height;
		const eBox = entryBoxOf(wf, layout);

		return {
			kind: "workflow",
			wf,
			layout,
			headerSegs: header.segs,
			graphOffsetY,
			rightChildren,
			belowChildren,
			x: 0,
			y: 0,
			w: selfW,
			h: selfH,
			selfW,
			selfH,
			selfY: 0,
			entryX: eBox?.x ?? 0,
			entryY: graphOffsetY + (eBox?.portY ?? Math.floor(layout.height / 2)),
		};
	};

	const rootChildren: OverviewTreeNode[] = [];

	// 1) All running workflows directly owned by Boss (each recursively expands any manager nodes inside it).
	const bossOwned = claimUnplaced((w) => w.owner === "boss");
	for (const wf of bossOwned) {
		rootChildren.push(buildWfNode(wf));
	}

	// 2) Any remaining running workflows owned by department managers whose Boss dispatch isn't itself a running wf-*:
	//    group them under a clean Manager Hub card attached directly to Boss, expanding top-level owners first.
	const remainingOwners = (): string[] => {
		const owners: string[] = [];
		for (const wf of workFlows) {
			if (!placed.has(wf.id) && !owners.includes(wf.owner)) owners.push(wf.owner);
		}
		return owners;
	};
	for (;;) {
		const owners = remainingOwners();
		if (owners.length === 0) break;
		// Prefer an owner who is not targeted by another unplaced workflow so multi-level dept trees stay nested.
		const targeted = new Set<string>();
		for (const wf of workFlows) {
			if (placed.has(wf.id)) continue;
			for (const n of wf.nodes) {
				if (n.kind === "agent" && n.executor && n.executor !== wf.owner) targeted.add(n.executor);
			}
		}
		const pickOwner = owners.find((o) => !targeted.has(o)) ?? owners[0]!;
		const ownerWfs = claimUnplaced((w) => w.owner === pickOwner);
		if (ownerWfs.length === 0) break;
		const first = ownerWfs[0]!;
		const children = ownerWfs.map((wf) => buildWfNode(wf));
		const deptPart = first.ownerDepartment ? ` (${first.ownerDepartment})` : "";
		const titleW = visibleWidth(first.ownerLabel) + 6;
		const subText = `${first.ownerDepartment || pickOwner} · ${fill(lang, TXT.wf.overviewRunningCount, { n: ownerWfs.length })}`;
		const selfW = Math.max(18, Math.min(28, Math.max(titleW, visibleWidth(subText) + 4, visibleWidth(`${first.ownerLabel}${deptPart}`) + 4)));
		rootChildren.push({
			kind: "manager_hub",
			owner: pickOwner,
			ownerLabel: first.ownerLabel,
			department: first.ownerDepartment,
			runningCount: ownerWfs.length,
			children,
			x: 0,
			y: 0,
			w: selfW,
			h: 3,
			selfW,
			selfH: 3,
			selfY: 0,
			entryX: 0,
			entryY: 1,
			exitY: 1,
		});
	}

	const primaryRoot = bossRoots[0];
	const bossTitle = primaryRoot?.name || pickLang(lang, TXT.wf.overviewBossDefault);
	const issuedText = fill(lang, TXT.wf.overviewIssuedCount, { n: rootChildren.length });
	const bossSubtitle = primaryRoot
		? `${issuedText} · ${formatDuration(now - primaryRoot.createdAt)}`
		: issuedText;
	const bossSelfW = Math.max(20, Math.min(28, Math.max(visibleWidth(bossTitle) + 4, visibleWidth(bossSubtitle) + 4)));

	return {
		kind: "boss",
		title: bossTitle,
		subtitle: bossSubtitle,
		children: rootChildren,
		x: 0,
		y: 0,
		w: bossSelfW,
		h: 4,
		selfW: bossSelfW,
		selfH: 4,
		selfY: 0,
		entryX: 0,
		entryY: 2,
		exitY: 2,
	};
}

/** Measure subtree bounding boxes bottom-up and compute relative child placements. */
function measureTree(node: OverviewTreeNode): void {
	if (node.kind === "boss" || node.kind === "manager_hub") {
		if (node.children.length === 0) {
			node.w = node.selfW;
			node.h = node.selfH;
			node.selfY = 0;
			node.entryY = Math.floor(node.selfH / 2);
			node.exitY = node.entryY;
			return;
		}
		for (const c of node.children) measureTree(c);
		let childrenH = 0;
		let childrenMaxW = 0;
		for (let i = 0; i < node.children.length; i += 1) {
			const c = node.children[i]!;
			if (i > 0) childrenH += CHILD_GAP_Y;
			childrenH += c.h;
			childrenMaxW = Math.max(childrenMaxW, c.w);
		}
		const totalH = Math.max(node.selfH, childrenH);
		node.selfY = Math.floor((totalH - node.selfH) / 2);
		node.entryY = node.selfY + Math.floor(node.selfH / 2);
		node.exitY = node.entryY;
		node.w = node.selfW + CONNECT_GAP_X + childrenMaxW;
		node.h = totalH;
		return;
	}

	// Workflow node: may have right-side expanded children AND/OR below-expanded mid-graph manager children.
	for (const rc of node.rightChildren) measureTree(rc.child);
	for (const bc of node.belowChildren) measureTree(bc.child);

	let rightH = 0;
	let rightMaxW = 0;
	for (let i = 0; i < node.rightChildren.length; i += 1) {
		const c = node.rightChildren[i]!.child;
		if (i > 0) rightH += CHILD_GAP_Y;
		rightH += c.h;
		rightMaxW = Math.max(rightMaxW, c.w);
	}

	const topBandH = Math.max(node.selfH, rightH);
	node.selfY = node.rightChildren.length > 0 ? Math.floor((topBandH - node.selfH) / 2) : 0;
	const eBox = entryBoxOf(node.wf, node.layout);
	node.entryX = eBox?.x ?? 0;
	node.entryY = node.selfY + node.graphOffsetY + (eBox?.portY ?? Math.floor(node.layout.height / 2));

	let totalW = node.rightChildren.length > 0 ? node.selfW + CONNECT_GAP_X + rightMaxW : node.selfW;
	let totalH = topBandH;

	if (node.belowChildren.length > 0) {
		let belowH = 0;
		for (let i = 0; i < node.belowChildren.length; i += 1) {
			const bc = node.belowChildren[i]!;
			if (i > 0) belowH += CHILD_GAP_Y;
			belowH += bc.child.h;
			const srcBox = node.layout.boxes.get(bc.sourceNodeId);
			const indent = (srcBox ? srcBox.x + Math.floor(srcBox.w / 2) : 2) + 4;
			totalW = Math.max(totalW, indent + bc.child.w);
		}
		totalH = Math.max(totalH, node.selfY + node.selfH + BELOW_GAP_Y + belowH);
	}

	node.w = totalW;
	node.h = totalH;
}

interface TreeConnector {
	kind: "right" | "below";
	fromX: number;
	fromY: number;
	trunkX: number;
	targets: Array<{ x: number; y: number }>;
	styleKey: "warning" | "accent" | "borderMuted";
}

/** Assign absolute virtual coordinates top-down and collect orthogonal connectors. */
function placeTree(node: OverviewTreeNode, x: number, y: number, connectors: TreeConnector[]): void {
	node.x = x;
	node.y = y;

	if (node.kind === "boss" || node.kind === "manager_hub") {
		if (node.children.length === 0) return;
		let childrenH = 0;
		for (let i = 0; i < node.children.length; i += 1) {
			if (i > 0) childrenH += CHILD_GAP_Y;
			childrenH += node.children[i]!.h;
		}
		const startY = y + Math.floor((node.h - childrenH) / 2);
		const childX = x + node.selfW + CONNECT_GAP_X;
		let cy = startY;
		const targets: Array<{ x: number; y: number }> = [];
		for (const child of node.children) {
			placeTree(child, childX, cy, connectors);
			targets.push({ x: child.x + child.entryX, y: child.y + child.entryY });
			cy += child.h + CHILD_GAP_Y;
		}
		connectors.push({
			kind: "right",
			fromX: x + node.selfW,
			fromY: y + node.exitY,
			trunkX: x + node.selfW + 2,
			targets,
			styleKey: node.kind === "boss" ? "warning" : "accent",
		});
		return;
	}

	if (node.rightChildren.length > 0) {
		let rightH = 0;
		for (let i = 0; i < node.rightChildren.length; i += 1) {
			if (i > 0) rightH += CHILD_GAP_Y;
			rightH += node.rightChildren[i]!.child.h;
		}
		const topBandH = Math.max(node.selfH, rightH);
		const startY = y + Math.floor((topBandH - rightH) / 2);
		const childX = x + node.selfW + CONNECT_GAP_X;
		let cy = startY;
		const groupedBySource = new Map<string, { fromX: number; fromY: number; targets: Array<{ x: number; y: number }> }>();
		for (const rc of node.rightChildren) {
			placeTree(rc.child, childX, cy, connectors);
			const srcBox = rc.sourceNodeId ? node.layout.boxes.get(rc.sourceNodeId) : undefined;
			const fromX = x + (srcBox ? srcBox.x + srcBox.w : node.layout.width);
			const fromY = y + node.selfY + node.graphOffsetY + (srcBox ? srcBox.portY : Math.floor(node.layout.height / 2));
			const groupKey = `${fromX}:${fromY}`;
			const entry = groupedBySource.get(groupKey) ?? { fromX, fromY, targets: [] };
			entry.targets.push({ x: rc.child.x + rc.child.entryX, y: rc.child.y + rc.child.entryY });
			groupedBySource.set(groupKey, entry);
			cy += rc.child.h + CHILD_GAP_Y;
		}
		let trunkOffset = 0;
		for (const group of groupedBySource.values()) {
			connectors.push({
				kind: "right",
				fromX: group.fromX,
				fromY: group.fromY,
				trunkX: x + node.selfW + Math.min(CONNECT_GAP_X - 3, 2 + trunkOffset),
				targets: group.targets,
				styleKey: "accent",
			});
			trunkOffset += 1;
		}
	}

	if (node.belowChildren.length > 0) {
		let cy = y + node.selfY + node.selfH + BELOW_GAP_Y;
		const groupedBySource = new Map<string, { fromX: number; fromY: number; targets: Array<{ x: number; y: number }> }>();
		for (const bc of node.belowChildren) {
			const srcBox = node.layout.boxes.get(bc.sourceNodeId);
			const dropX = x + (srcBox ? srcBox.x + Math.floor(srcBox.w / 2) : 2);
			const dropY = y + node.selfY + node.graphOffsetY + (srcBox ? srcBox.y + srcBox.h : node.layout.height);
			const childX = dropX + 4;
			placeTree(bc.child, childX, cy, connectors);
			const groupKey = `${dropX}:${dropY}`;
			const entry = groupedBySource.get(groupKey) ?? { fromX: dropX, fromY: dropY, targets: [] };
			entry.targets.push({ x: bc.child.x + bc.child.entryX, y: bc.child.y + bc.child.entryY });
			groupedBySource.set(groupKey, entry);
			cy += bc.child.h + CHILD_GAP_Y;
		}
		for (const group of groupedBySource.values()) {
			connectors.push({
				kind: "below",
				fromX: group.fromX,
				fromY: group.fromY,
				trunkX: group.fromX,
				targets: group.targets,
				styleKey: "accent",
			});
		}
	}
}

function drawTreeConnectors(
	canvas: Canvas,
	connectors: readonly TreeConnector[],
	vp: Rect,
	panX: number,
	panY: number,
	palette: ViewPalette,
): void {
	const ascii = palette.ascii;
	const grid = new Map<string, { mask: number; style: CellStyle }>();
	const arrows: Array<{ x: number; y: number; style: CellStyle }> = [];

	const touch = (vx: number, vy: number, bit: number, style: CellStyle): void => {
		const k = `${vx},${vy}`;
		const cur = grid.get(k);
		if (cur) cur.mask |= bit;
		else grid.set(k, { mask: bit, style });
	};

	const drawHSeg = (x0: number, x1: number, vy: number, style: CellStyle): void => {
		const lo = Math.min(x0, x1);
		const hi = Math.max(x0, x1);
		for (let vx = lo; vx <= hi; vx += 1) {
			let bit = 0;
			if (vx > lo) bit |= W;
			if (vx < hi) bit |= E;
			if (bit === 0) bit = E | W;
			touch(vx, vy, bit, style);
		}
	};

	const drawVSeg = (vx: number, y0: number, y1: number, style: CellStyle): void => {
		const lo = Math.min(y0, y1);
		const hi = Math.max(y0, y1);
		for (let vy = lo; vy <= hi; vy += 1) {
			let bit = 0;
			if (vy > lo) bit |= N;
			if (vy < hi) bit |= S;
			if (bit === 0) bit = N | S;
			touch(vx, vy, bit, style);
		}
	};

	for (const c of connectors) {
		if (c.targets.length === 0) continue;
		const style = palette.style(c.styleKey, { dim: true });
		const arrowStyle = palette.style(c.styleKey, { bold: true });
		if (c.kind === "right") {
			// Stub from parent right edge to trunkX.
			drawHSeg(c.fromX, c.trunkX, c.fromY, style);
			touch(c.fromX, c.fromY, W, style);
			const ys = [c.fromY, ...c.targets.map((t) => t.y)];
			const minY = Math.min(...ys);
			const maxY = Math.max(...ys);
			if (maxY > minY) drawVSeg(c.trunkX, minY, maxY, style);
			for (const t of c.targets) {
				const arrowX = t.x - 1;
				if (arrowX > c.trunkX) {
					drawHSeg(c.trunkX, arrowX - 1, t.y, style);
					touch(arrowX - 1, t.y, E, style);
				} else if (arrowX === c.trunkX) {
					touch(c.trunkX, t.y, E, style);
				}
				arrows.push({ x: arrowX, y: t.y, style: arrowStyle });
			}
		} else {
			// Vertical drop from mid-graph manager node bottom edge, turning right into each child.
			const maxY = Math.max(c.fromY, ...c.targets.map((t) => t.y));
			drawVSeg(c.trunkX, c.fromY, maxY, style);
			touch(c.trunkX, c.fromY, N, style);
			for (const t of c.targets) {
				const arrowX = t.x - 1;
				if (arrowX > c.trunkX) {
					drawHSeg(c.trunkX, arrowX - 1, t.y, style);
					touch(arrowX - 1, t.y, E, style);
				}
				arrows.push({ x: arrowX, y: t.y, style: arrowStyle });
			}
		}
	}

	canvas.withClip(vp, () => {
		for (const [k, cell] of grid) {
			const comma = k.indexOf(",");
			const vx = Number(k.slice(0, comma));
			const vy = Number(k.slice(comma + 1));
			const sx = vp.x + vx - panX;
			const sy = vp.y + vy - panY;
			if (sx < vp.x || sx >= vp.x + vp.w || sy < vp.y || sy >= vp.y + vp.h) continue;
			canvas.setCell(sx, sy, connectorGlyph(cell.mask, ascii), cell.style);
		}
		const arrowChar = ascii ? ">" : "▶";
		for (const a of arrows) {
			const sx = vp.x + a.x - panX;
			const sy = vp.y + a.y - panY;
			if (sx < vp.x || sx >= vp.x + vp.w || sy < vp.y || sy >= vp.y + vp.h) continue;
			canvas.setCell(sx, sy, arrowChar, a.style);
		}
	});
}

function drawTreeNodes(
	canvas: Canvas,
	node: OverviewTreeNode,
	vp: Rect,
	panX: number,
	panY: number,
	opts: OverviewPaneOpts,
): void {
	const { palette, lang, now, motion } = opts;
	const ascii = palette.ascii;
	// Subtree-level visibility cull.
	if (node.x + node.w <= panX || node.x >= panX + vp.w || node.y + node.h <= panY || node.y >= panY + vp.h) {
		return;
	}

	if (node.kind === "boss") {
		const sx = vp.x + node.x - panX;
		const sy = vp.y + node.y + node.selfY - panY;
		canvas.withClip(vp, () => {
			const border = palette.style("warning", { bold: true });
			canvas.drawBox(sx, sy, node.selfW, node.selfH, border, {
				kind: "rounded",
				title: ` ${palette.icons.boss} BOSS `,
				fill: true,
				ascii,
			});
			canvas.drawText(sx + 2, sy + 1, node.title, palette.style("text", { bold: true }), node.selfW - 4, true, ascii);
			canvas.drawText(sx + 2, sy + 2, node.subtitle, palette.style("muted"), node.selfW - 4, true, ascii);
		});
		for (const child of node.children) drawTreeNodes(canvas, child, vp, panX, panY, opts);
		return;
	}

	if (node.kind === "manager_hub") {
		const sx = vp.x + node.x - panX;
		const sy = vp.y + node.y + node.selfY - panY;
		canvas.withClip(vp, () => {
			const border = palette.style("accent", { bold: true });
			canvas.drawBox(sx, sy, node.selfW, node.selfH, border, {
				kind: "rounded",
				title: ` ${ascii ? "*" : "●"} ${node.ownerLabel} `,
				fill: true,
				ascii,
			});
			const sub = `${node.department || node.owner} · ${fill(lang, TXT.wf.overviewRunningCount, { n: node.runningCount })}`;
			canvas.drawText(sx + 2, sy + 1, sub, palette.style("muted"), node.selfW - 4, true, ascii);
		});
		for (const child of node.children) drawTreeNodes(canvas, child, vp, panX, panY, opts);
		return;
	}

	const sx = vp.x + node.x - panX;
	const sy = vp.y + node.y + node.selfY - panY;
	if (sx < vp.x + vp.w && sx + node.selfW > vp.x && sy < vp.y + vp.h && sy + node.selfH > vp.y) {
		canvas.withClip(vp, () => {
			if (sy >= vp.y && sy < vp.y + vp.h) {
				drawSegments(canvas, sx, sy, node.selfW, node.headerSegs, ascii);
			}
			if (!node.wf.hasTopology && sy + 1 >= vp.y && sy + 1 < vp.y + vp.h) {
				canvas.drawText(sx, sy + 1, pickLang(lang, TXT.wf.noTopology), palette.style("dim", { italic: true }), node.selfW, true, ascii);
			}
		});
		drawWorkflowGraph(
			canvas,
			node.wf,
			node.layout,
			vp,
			{ x: panX - node.x, y: panY - (node.y + node.selfY + node.graphOffsetY) },
			{ palette, lang, now, motion },
		);
	}

	for (const rc of node.rightChildren) drawTreeNodes(canvas, rc.child, vp, panX, panY, opts);
	for (const bc of node.belowChildren) drawTreeNodes(canvas, bc.child, vp, panX, panY, opts);
}

/**
 * Draw the Boss-rooted global running-workflows graph across the full pane area.
 */
export function drawWorkflowsOverview(
	canvas: Canvas,
	workflows: readonly ViewWorkflow[],
	area: Rect,
	opts: OverviewPaneOpts,
): WfPaneGeometry {
	const { palette, lang, state } = opts;
	const ascii = palette.ascii;
	const density: WfDensity = state.density ?? "card";
	const geometry: WfPaneGeometry = {
		wfIndex: 0,
		density,
		listRows: [],
		offset: { x: 0, y: 0 },
		overviewMaxPan: { x: 0, y: 0 },
	};
	if (area.w < 8 || area.h < 1) return geometry;

	const running = workflows.filter((w) => w.live && w.status === "running");
	if (!running.some((w) => !isBossRootWorkflow(w))) {
		canvas.drawText(area.x, area.y, pickLang(lang, TXT.wf.overviewEmpty), palette.style("dim"), area.w, true, ascii);
		return geometry;
	}

	const showLegend = area.h >= 8 && area.w > TEXT_FALLBACK_MAX;
	const vp: Rect = {
		x: area.x,
		y: area.y,
		w: area.w,
		h: Math.max(1, area.h - (showLegend ? 1 : 0)),
	};

	const root = buildRunningOverviewTree(running, density, opts);
	measureTree(root);
	const connectors: TreeConnector[] = [];
	placeTree(root, 0, 0, connectors);

	const maxPanX = Math.max(0, root.w - vp.w);
	const maxPanY = Math.max(0, root.h - vp.h);
	const panX = Math.max(0, Math.min(state.overviewPanX ?? 0, maxPanX));
	const panY = Math.max(0, Math.min(state.overviewPanY ?? 0, maxPanY));
	geometry.viewport = vp;
	geometry.offset = { x: panX, y: panY };
	geometry.overviewMaxPan = { x: maxPanX, y: maxPanY };

	// Vertically center the whole tree inside the viewport when it fits with spare height.
	const topPad = root.h < vp.h ? Math.floor((vp.h - root.h) / 2) : 0;
	const effPanY = topPad > 0 ? -topPad : panY;

	drawTreeNodes(canvas, root, vp, panX, effPanY, opts);
	drawTreeConnectors(canvas, connectors, vp, panX, effPanY, palette);

	const more = palette.style("accent", { bold: true });
	const midY = vp.y + Math.floor(vp.h / 2);
	const midX = vp.x + Math.floor(vp.w / 2);
	if (panX > 0) canvas.setCell(vp.x, midY, palette.icons.arrow.left, more);
	if (panX < maxPanX) canvas.setCell(vp.x + vp.w - 1, midY, palette.icons.arrow.right, more);
	if (panY > 0) canvas.setCell(midX, vp.y, palette.icons.arrow.up, more);
	if (panY < maxPanY) canvas.setCell(midX, vp.y + vp.h - 1, palette.icons.arrow.down, more);

	if (showLegend) {
		const ly = area.y + area.h - 1;
		const legendText = pickLang(lang, ascii ? TXT.wf.legendAscii : TXT.wf.legend);
		const hintText = pickLang(lang, TXT.wf.hintOverview);
		const hintW = visibleWidth(hintText);
		const legendBudget = area.w > hintW + 10 ? area.w - hintW - 3 : area.w;
		canvas.drawText(area.x, ly, legendText, palette.style("dim"), legendBudget, true, ascii);
		if (area.w > hintW + 10) {
			canvas.drawText(area.x + area.w - hintW, ly, hintText, palette.style("muted"), hintW, false, ascii);
		}
	}

	return geometry;
}
