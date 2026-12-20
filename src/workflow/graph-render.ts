/**
 * Deterministic ASCII topology renderer for the unified v3 workflow graph.
 *
 * Lists nodes in forward topological order (declaration order breaks ties) with live state badges,
 * round/rework counters, contributors, output exit markers, and bounded edge counters (`runs/max`).
 * Single-node shortcut workflows render compactly without verbose multi-line boxes.
 */

import {
	type GraphEdge,
	type GraphNodeRecord,
	type GraphWorkflowRecord,
	isVerdictNode,
} from "./graph-model.ts";

export const GRAPH_BADGE_LEGEND =
	"✓ done/passed · ● running · ○ waiting · ✗ blocked · ⊘ skipped/cancelled";

export function nodeBadge(node: Pick<GraphNodeRecord, "state">): string {
	switch (node.state) {
		case "passed":
		case "failed":
		case "done":
			return "✓";
		case "running":
			return "●";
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

/** Forward topological order (back-edges ignored); ties keep declaration order. */
export function topologicalNodeOrder(wf: Pick<GraphWorkflowRecord, "nodeOrder" | "edges">): string[] {
	const indeg = new Map<string, number>(wf.nodeOrder.map((id) => [id, 0]));
	const out = new Map<string, string[]>();
	for (const e of wf.edges) {
		if (e.back) continue;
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

function describeNode(node: GraphNodeRecord, isOutput: boolean, extra?: string): string {
	const parts: string[] = [];
	if (node.kind === "agent") {
		parts.push(`${node.target ?? "?"}${node.readOnly ? " (ro)" : ""}`);
	} else {
		const cmds = node.run ?? [];
		parts.push(`run: ${clip(cmds[0] ?? "", 40)}${cmds.length > 1 ? ` (+${cmds.length - 1})` : ""}`);
	}
	if (extra) parts.push(extra);
	if (node.taskId) parts.push(node.taskId);
	if (node.verdict) parts.push(node.verdict);
	if (isOutput) parts.push("exit");
	if (node.activations > 1) parts.push(`×${node.activations}`);
	if (node.state === "blocked" && node.blockReason) parts.push(`BLOCKED: ${clip(node.blockReason, 80)}`);
	return parts.join(" · ");
}

function edgeLine(edge: GraphEdge, wf: Pick<GraphWorkflowRecord, "edgeStates">): string {
	const label = edge.when === "always" ? "" : edge.when;
	const ref = edge.ref ? `#${edge.ref}` : "";
	const runs = wf.edgeStates[edge.id]?.runs ?? 0;
	const bound = edge.max !== undefined ? ` ${runs}/${edge.max}` : edge.back && runs > 0 ? ` ×${runs}` : "";
	const arrow = edge.back ? "↺" : "→";
	return `${ref}─${label}${arrow} ${edge.to}${bound}`;
}

export interface RenderGraphOptions {
	/** Extra live info per node (e.g. assigned member codename). */
	describe?: (node: GraphNodeRecord) => string | undefined;
	/** Append the badge legend line. */
	legend?: boolean;
	/** When true, render 1-node pipelines as a single compact line. */
	compactSingle?: boolean;
}

export function renderWorkflowGraph(
	wf: Pick<
		GraphWorkflowRecord,
		| "id"
		| "name"
		| "status"
		| "round"
		| "reworkCount"
		| "contributors"
		| "worktreeId"
		| "entryNodes"
		| "outputNodes"
		| "nodes"
		| "nodeOrder"
		| "edges"
		| "edgeStates"
	>,
	options: RenderGraphOptions = {},
): string {
	const roundTag = wf.round > 1 ? ` · round #${wf.round} (${wf.reworkCount} rework)` : "";
	const wtTag = wf.worktreeId ? ` · wt:${wf.worktreeId}` : "";
	const contribTag = wf.contributors.length > 0 ? ` · writers: ${wf.contributors.join(", ")}` : "";

	if (options.compactSingle && wf.nodeOrder.length === 1 && wf.edges.length === 0) {
		const only = wf.nodes[wf.nodeOrder[0]!]!;
		return `[${wf.id}${wf.name ? ` · ${wf.name}` : ""}] ${wf.status}${roundTag}${wtTag} · ${nodeBadge(only)} ${describeNode(only, false, options.describe?.(only))}`;
	}

	const lines: string[] = [`[${wf.id}${wf.name ? ` · ${wf.name}` : ""}] ${wf.status}${roundTag}${wtTag}${contribTag}`];
	if (wf.entryNodes.length > 0) {
		lines.push(`  entry → ${wf.entryNodes.join(", ")}`);
	}
	const externals = [...new Set(wf.edges.filter((e) => !wf.nodes[e.from]).map((e) => e.from))];
	for (const ext of externals) {
		const outs = wf.edges
			.filter((e) => e.from === ext)
			.map((e) => `${e.when === "always" ? "" : `(${e.when}) `}${e.to}`);
		lines.push(`  ${ext} (upstream) → ${outs.join(", ")}`);
	}
	const outputSet = new Set(wf.outputNodes);
	const order = topologicalNodeOrder(wf);
	const width = Math.min(24, Math.max(...order.map((id) => id.length), 1));
	for (const id of order) {
		const node = wf.nodes[id];
		if (!node) continue;
		const isOut = outputSet.has(id);
		lines.push(`  ${nodeBadge(node)} ${id.padEnd(width)}  ${describeNode(node, isOut, options.describe?.(node))}`);
		const outs = wf.edges.filter((e) => e.from === id);
		const rows = outs.map((e) => edgeLine(e, wf));
		const hasNormalOut = outs.some((e) => e.when === "pass" || e.when === "always");
		if (isOut && isVerdictNode(node) && !hasNormalOut) {
			rows.push("─pass→ return");
		} else if (isOut && !isVerdictNode(node) && !hasNormalOut) {
			rows.push("──→ return");
		}
		rows.forEach((row, i) => {
			lines.push(`      ${i === rows.length - 1 ? "└" : "├"}${row}`);
		});
	}
	if (options.legend) lines.push(`  ${GRAPH_BADGE_LEGEND}`);
	return lines.join("\n");
}
