/**
 * Deterministic ASCII topology renderer for the unified v3 workflow graph.
 *
 * Lists nodes in forward topological order (declaration order breaks ties) with live state badges,
 * round/rework counters, contributors, output exit markers, and bounded edge counters (`runs/max`).
 * Single-node shortcut workflows render compactly without verbose multi-line boxes.
 */

import {
	effectiveEdgeProgress,
	evaluateNodeContentFreshness,
	formatContentRev,
	latestWorkflowContentRevision,
	lookupWorkflowContentRev,
	type GraphContentRevision,
	type GraphEdge,
	type GraphLoopGroupState,
	type GraphNodeRecord,
	type GraphWorkflowBaseSync,
	type GraphWorkflowRecord,
	isVerdictNode,
} from "./graph-model.ts";
import { shortContentDigest } from "./worktree-fingerprint.ts";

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

function formatNodeRevisionSuffix(
	wf: Pick<GraphWorkflowRecord, "round" | "baseSync" | "worktreeId" | "contentRevisions">,
	node: GraphNodeRecord,
	liveDigest: string | null | undefined,
): string | undefined {
	if (node.state === "waiting" || node.state === "running" || node.state === "skipped" || node.state === "cancelled") {
		return undefined;
	}
	const isWrite = node.kind === "agent" && node.readOnly !== true;
	const revLabel = formatContentRev(node.artifactRev);
	if (isWrite) {
		return revLabel;
	}
	// Run gate or read-only agent node (evaluator / reviewer / explorer)
	if (!node.artifactDigest && !node.artifactRev && !node.artifactStaleOnComplete) {
		return undefined;
	}
	const currentDigest = liveDigest === undefined ? latestWorkflowContentRevision(wf)?.digest : (liveDigest ?? undefined);
	const currentRev = lookupWorkflowContentRev(wf, currentDigest);
	const currentLabel = formatContentRev(currentRev) ?? (currentDigest ? shortContentDigest(currentDigest) : undefined);

	if (node.artifactStaleOnComplete) {
		return currentLabel ? `STALE (mutated during run, current ${currentLabel})` : "STALE (mutated during run)";
	}
	const freshness = evaluateNodeContentFreshness(wf, node, currentDigest);
	if (freshness === "stale") {
		const at = revLabel ? `@${revLabel} · ` : "";
		return `${at}STALE (${currentLabel ? `current ${currentLabel}` : "content changed"})`;
	}
	if (freshness === "unknown") {
		return revLabel ? `@${revLabel} · freshness unknown` : "freshness unknown";
	}
	return revLabel ? `@${revLabel}` : undefined;
}

function describeNode(
	wf: Pick<GraphWorkflowRecord, "round" | "baseSync" | "worktreeId" | "contentRevisions">,
	node: GraphNodeRecord,
	isOutput: boolean,
	extra?: string,
	liveDigest?: string | null,
): string {
	const parts: string[] = [];
	if (node.kind === "agent") {
		parts.push(`${node.target ?? "?"}${node.readOnly ? " (ro)" : ""}`);
		if (node.join !== undefined) {
			parts.push(`join:${node.join}${node.cancelRest ? "+fast" : ""}`);
		}
	} else if (node.kind === "join") {
		const extras: string[] = [];
		if (node.cancelRest) extras.push("cancelRest");
		if (node.onFail) extras.push(`onFail=${node.onFail}`);
		parts.push(`join: ${node.join ?? "all"}${extras.length ? ` (${extras.join(", ")})` : ""}`);
	} else {
		const cmds = node.run ?? [];
		parts.push(`run: ${clip(cmds[0] ?? "", 40)}${cmds.length > 1 ? ` (+${cmds.length - 1})` : ""}`);
		if (node.join !== undefined) {
			parts.push(`join:${node.join}${node.cancelRest ? "+fast" : ""}`);
		}
	}
	if (extra) parts.push(extra);
	if (node.pendingHandoff) parts.push(`handing off → ${node.pendingHandoff.toTarget}`);
	if (node.taskId) parts.push(node.taskId);
	if (node.verdict) parts.push(node.verdict);
	const revSuffix = formatNodeRevisionSuffix(wf, node, liveDigest);
	if (revSuffix) parts.push(revSuffix);
	if (isOutput) parts.push("exit");
	if (node.activations > 1) parts.push(`×${node.activations}`);
	if (node.state === "blocked" && node.blockReason) parts.push(`BLOCKED: ${clip(node.blockReason, 80)}`);
	return parts.join(" · ");
}

function edgeLine(
	edge: GraphEdge,
	wf: Pick<GraphWorkflowRecord, "edgeStates"> & { loopGroupStates?: Record<string, GraphLoopGroupState> },
): string {
	const label = edge.when === "always" ? "" : edge.when;
	const ref = edge.ref ? `#${edge.ref}` : "";
	const prog = effectiveEdgeProgress(wf, edge);
	const bound =
		prog.max !== undefined
			? ` ${prog.runs}/${prog.max}`
			: edge.back && prog.runs > 0
				? ` ×${prog.runs}`
				: "";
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
	/**
	 * Live content digest sampled by the caller:
	 * - `string`: current live digest (`git:<treeSha>`, `dirty:<sha256>`, or `artifact:<sha256>`)
	 * - `null`: caller probed a tracked worktree and it was missing/unreadable (fail-closed `unknown`)
	 * - `undefined`: caller did not probe live content (uses recorded `wf.contentRevisions` if any)
	 */
	liveDigest?: string | null;
}

/**
 * Compact 1-line Tier-2 workflow summary for `get_wf({})` overview lists.
 * Keeps full multi-line ASCII topology strictly in Tier-3 `get_wf({ wfId })` lookups.
 */
export function renderWorkflowSummaryLine(
	wf: Pick<
		GraphWorkflowRecord,
		"id" | "name" | "status" | "round" | "reworkCount" | "contributors" | "worktreeId" | "nodes" | "nodeOrder"
	>,
	options: Pick<RenderGraphOptions, "describe"> = {},
): string {
	const namePart = wf.name ? ` · ${clip(wf.name, 48)}` : "";
	const roundPart = wf.round > 1 ? ` (r${wf.round})` : "";
	let doneCount = 0;
	let totalCount = 0;
	const runningLabels: string[] = [];
	const blockedLabels: string[] = [];
	for (const id of wf.nodeOrder) {
		const node = wf.nodes[id];
		if (!node) continue;
		if (node.state === "skipped" || node.state === "cancelled") continue;
		totalCount += 1;
		if (node.state === "done" || node.state === "passed" || node.state === "failed") {
			doneCount += 1;
			continue;
		}
		if (node.state === "running") {
			const who =
				node.kind === "run"
					? "run"
					: node.kind === "join"
						? "join"
						: options.describe?.(node) || node.assignedMember || node.target || "?";
			const reason = node.blockReason ? ` ⚠ ${clip(node.blockReason, 48)}` : "";
			runningLabels.push(`● ${id}(${who})${reason}`);
		} else if (node.state === "blocked") {
			const who =
				node.kind === "run"
					? "run"
					: node.kind === "join"
						? "join"
						: options.describe?.(node) || node.assignedMember || node.target || "?";
			const reason = node.blockReason ? `: ${clip(node.blockReason, 48)}` : "";
			blockedLabels.push(`✗ ${id}(${who})${reason}`);
		}
	}
	const parts: string[] = [`${wf.id}${namePart}${roundPart}`, wf.status];
	if (totalCount > 0) parts.push(`${doneCount}/${totalCount} done`);
	if (blockedLabels.length > 0) {
		const shown = blockedLabels.slice(0, 2).join(", ");
		const extra = blockedLabels.length > 2 ? ` +${blockedLabels.length - 2}` : "";
		parts.push(`${shown}${extra}`);
	} else if (runningLabels.length > 0) {
		const shown = runningLabels.slice(0, 2).join(", ");
		const extra = runningLabels.length > 2 ? ` +${runningLabels.length - 2}` : "";
		parts.push(`${shown}${extra}`);
	} else if (wf.contributors.length > 0) {
		parts.push(`writers: ${wf.contributors.join(", ")}`);
	}
	if (wf.worktreeId) parts.push(`wt:${wf.worktreeId}`);
	return `  ${parts.join(" · ")}`;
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
	> & {
		topologyVersion?: number;
		contentSeq?: number;
		contentRevisions?: GraphContentRevision[];
		baseSync?: GraphWorkflowBaseSync;
		loopGroupStates?: Record<string, GraphLoopGroupState>;
	},
	options: RenderGraphOptions = {},
): string {
	const roundTag = wf.round > 1 ? ` · round #${wf.round} (${wf.reworkCount} rework)` : "";
	const topoTag = (wf.topologyVersion ?? 1) > 1 ? ` · v${wf.topologyVersion}` : "";
	const wtTag = wf.worktreeId ? ` · wt:${wf.worktreeId}` : "";
	const contribTag = wf.contributors.length > 0 ? ` · writers: ${wf.contributors.join(", ")}` : "";
	const contentTag = (() => {
		if (options.liveDigest === null) {
			return wf.worktreeId ? " · Content: unknown" : "";
		}
		const latest = latestWorkflowContentRevision(wf);
		if (typeof options.liveDigest === "string" && options.liveDigest) {
			const rev = lookupWorkflowContentRev(wf, options.liveDigest);
			const short = shortContentDigest(options.liveDigest);
			if (rev !== undefined) return ` · Content: c${rev} (${short})`;
			if (latest) return ` · Content: ${short} (modified after c${latest.rev})`;
			return "";
		}
		if (latest) {
			return ` · Content: c${latest.rev} (${shortContentDigest(latest.digest)})`;
		}
		return "";
	})();

	if (options.compactSingle && wf.nodeOrder.length === 1 && wf.edges.length === 0) {
		const only = wf.nodes[wf.nodeOrder[0]!]!;
		return `[${wf.id}${wf.name ? ` · ${wf.name}` : ""}] ${wf.status}${roundTag}${topoTag}${wtTag}${contentTag} · ${nodeBadge(only)} ${describeNode(wf, only, false, options.describe?.(only), options.liveDigest)}`;
	}

	const lines: string[] = [`[${wf.id}${wf.name ? ` · ${wf.name}` : ""}] ${wf.status}${roundTag}${topoTag}${wtTag}${contribTag}${contentTag}`];
	if (wf.entryNodes.length > 0) {
		lines.push(`  entry → ${wf.entryNodes.join(", ")}`);
	}
	// Group external upstream edges by `wfId#ref` so distinct source slices (e.g. `wf-up#scan` vs `wf-up#tests`)
	// stay distinguishable in the model-facing topology instead of collapsing into one anonymous upstream line.
	const externalGroups = new Map<string, { from: string; ref?: string; outs: string[] }>();
	for (const e of wf.edges) {
		if (wf.nodes[e.from]) continue;
		const key = `${e.from}\0${e.ref ?? ""}`;
		const group = externalGroups.get(key) ?? { from: e.from, ...(e.ref ? { ref: e.ref } : {}), outs: [] };
		group.outs.push(`${e.when === "always" ? "" : `(${e.when}) `}${e.to}`);
		externalGroups.set(key, group);
	}
	for (const group of externalGroups.values()) {
		const sourceLabel = group.ref ? `${group.from}#${group.ref}` : group.from;
		lines.push(`  ${sourceLabel} (upstream) → ${group.outs.join(", ")}`);
	}
	const outputSet = new Set(wf.outputNodes);
	const order = topologicalNodeOrder(wf);
	const width = Math.min(24, Math.max(...order.map((id) => id.length), 1));
	for (const id of order) {
		const node = wf.nodes[id];
		if (!node) continue;
		const isOut = outputSet.has(id);
		lines.push(`  ${nodeBadge(node)} ${id.padEnd(width)}  ${describeNode(wf, node, isOut, options.describe?.(node), options.liveDigest)}`);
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
