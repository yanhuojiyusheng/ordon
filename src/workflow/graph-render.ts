/**
 * Deterministic ASCII topology renderer for the unified workflow graph.
 *
 * Lists nodes in forward topological order (declaration order breaks ties) with a live state badge,
 * followed by their outgoing edges (branch label, loop marker `↺` with `runs/max`, and the implicit
 * safe-default `pass -> owner` return), so a model can self-verify the compiled graph at a glance.
 */

import {
	type GraphEdge,
	type GraphNodeRecord,
	type GraphWorkflowRecord,
	isVerdictNode,
	OWNER_NODE,
} from "./graph-model.ts";

export const GRAPH_BADGE_LEGEND = "✓ done (verdict shown) · ● running · ◐ delivered (awaiting settlement) · ○ waiting · ⏸ paused · ✗ blocked · ⊘ skipped/cancelled";

export function nodeBadge(node: Pick<GraphNodeRecord, "state">): string {
	switch (node.state) {
		case "passed":
		case "failed":
		case "merged":
		case "done":
			return "✓";
		case "running":
			return "●";
		case "pending_review":
			return "◐";
		case "paused":
			return "⏸";
		case "blocked":
			return "✗";
		case "skipped":
		case "cancelled":
			return "⊘";
		default:
			return "○";
	}
}

function clip(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, Math.max(0, max - 1))}…` : flat;
}

/** Forward topological order (back-edges and owner boundary ignored); ties keep declaration order. */
export function topologicalNodeOrder(wf: Pick<GraphWorkflowRecord, "nodeOrder" | "edges">): string[] {
	const indeg = new Map<string, number>(wf.nodeOrder.map((id) => [id, 0]));
	const out = new Map<string, string[]>();
	for (const e of wf.edges) {
		if (e.back || e.from === OWNER_NODE || e.to === OWNER_NODE) continue;
		if (!indeg.has(e.from) || !indeg.has(e.to)) continue;
		out.set(e.from, [...(out.get(e.from) ?? []), e.to]);
		indeg.set(e.to, (indeg.get(e.to) ?? 0) + 1);
	}
	const rank = new Map(wf.nodeOrder.map((id, i) => [id, i]));
	const ready = wf.nodeOrder.filter((id) => (indeg.get(id) ?? 0) === 0);
	const order: string[] = [];
	while (ready.length) {
		ready.sort((a, b) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0));
		const cur = ready.shift()!;
		order.push(cur);
		for (const n of out.get(cur) ?? []) {
			const d = (indeg.get(n) ?? 0) - 1;
			indeg.set(n, d);
			if (d === 0) ready.push(n);
		}
	}
	for (const id of wf.nodeOrder) if (!order.includes(id)) order.push(id);
	return order;
}

function describeNode(node: GraphNodeRecord, extra?: string): string {
	const parts: string[] = [];
	if (node.kind === "agent") {
		parts.push(`${node.target ?? "?"}${node.readOnly ? " (ro)" : ""}`);
	} else if (node.kind === "run") {
		const cmds = node.run ?? [];
		parts.push(`run: ${clip(cmds[0] ?? "", 40)}${cmds.length > 1 ? ` (+${cmds.length - 1})` : ""}`);
	} else {
		parts.push(`checkpoint${node.goal ? ` "${clip(node.goal, 40)}"` : ""}`);
	}
	if (extra) parts.push(extra);
	if (node.taskId) parts.push(node.taskId);
	if (node.verdict) parts.push(node.verdict);
	if (node.branch) parts.push(`branch=${node.branch}`);
	if (node.activations > 1) parts.push(`×${node.activations}`);
	if (node.holdReason) parts.push(`held: ${clip(node.holdReason, 60)}`);
	if (node.state === "blocked" && node.blockReason) parts.push(`BLOCKED: ${clip(node.blockReason, 80)}`);
	return parts.join(" · ");
}

function edgeLine(edge: GraphEdge, wf: Pick<GraphWorkflowRecord, "edgeStates">): string {
	const label = edge.when === "always" ? "" : edge.when;
	const ref = edge.ref ? `#${edge.ref}` : "";
	if (edge.back) {
		const runs = wf.edgeStates[edge.id]?.runs ?? 0;
		const bound = edge.max !== undefined ? ` ${runs}/${edge.max}` : runs > 0 ? ` ×${runs}` : "";
		return `${ref}─${label}↺ ${edge.to}${bound}`;
	}
	return `${ref}─${label}→ ${edge.to}`;
}

export interface RenderGraphOptions {
	/** Extra live info per node (e.g. assigned member codename, deliverable version). */
	describe?: (node: GraphNodeRecord) => string | undefined;
	/** Append the badge legend line. */
	legend?: boolean;
}

export function renderWorkflowGraph(
	wf: Pick<GraphWorkflowRecord, "id" | "name" | "status" | "nodes" | "nodeOrder" | "edges" | "edgeStates">,
	options: RenderGraphOptions = {},
): string {
	const lines: string[] = [`[${wf.id}${wf.name ? ` · ${wf.name}` : ""}] ${wf.status}`];
	const starts = wf.edges.filter((e) => e.from === OWNER_NODE).map((e) => e.to);
	const externals = [...new Set(wf.edges.filter((e) => e.from !== OWNER_NODE && !wf.nodes[e.from]).map((e) => e.from))];
	if (starts.length) lines.push(`  owner → ${starts.join(", ")}`);
	for (const ext of externals) {
		const outs = wf.edges.filter((e) => e.from === ext).map((e) => `${e.when === "always" ? "" : `(${e.when}) `}${e.to}`);
		lines.push(`  ${ext} (external) → ${outs.join(", ")}`);
	}
	const order = topologicalNodeOrder(wf);
	const width = Math.min(24, Math.max(...order.map((id) => id.length), 1));
	for (const id of order) {
		const node = wf.nodes[id];
		if (!node) continue;
		lines.push(`  ${nodeBadge(node)} ${id.padEnd(width)}  ${describeNode(node, options.describe?.(node))}`);
		const outs = wf.edges.filter((e) => e.from === id);
		const rows = outs.map((e) => edgeLine(e, wf));
		if (isVerdictNode(node) && !outs.some((e) => e.when === "pass" || e.when === "always")) {
			rows.push("─pass→ owner (default)");
		}
		rows.forEach((row, i) => {
			lines.push(`      ${i === rows.length - 1 ? "└" : "├"}${row}`);
		});
	}
	if (options.legend) lines.push(`  ${GRAPH_BADGE_LEGEND}`);
	return lines.join("\n");
}
