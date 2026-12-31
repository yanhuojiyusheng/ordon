/**
 * In-flight workflow graph topology patching (`planInFlightGraphTransition` and `applyInFlightGraphPatchForHost`).
 */

import { verifyActorGeneration } from "../../team/authz.js";
import { findMember } from "../../team/team.js";
import { applyWorkflowTopSharedContext } from "../../tools/wf-schema.js";
import { clipText, redactCommandSecrets } from "../report.js";
import {
	compileWorkflowComponents,
	edgeMatchesOutcome,
	effectiveEdgeProgress,
	evaluateNodeContentFreshness,
	formatContentRev,
	isVerdictNode,
	isWriteNode,
	latestWorkflowContentRevision,
	MAX_TOPOLOGY_HISTORY,
	MAX_TOTAL_LOOP_RUNS,
	nodeRequiresExplicitVerdict,
	parseGraphEdge,
	validateNodeId,
	type CompiledComponent,
	type GraphEdge,
	type GraphEdgeInput,
	type GraphEdgeState,
	type GraphLoopGroupState,
	type GraphNodeInput,
	type GraphNodeRecord,
	type GraphPendingLoopEntry,
	type GraphPendingLoopReentry,
	type GraphTopologyRevision,
	type GraphWorkflowRecord,
} from "../graph-model.js";
import { mutateWorkflowLedger, ownNode, ownWorkflow, readWorkflowLedgerStrict } from "../graph-store.js";
import type { RuntimeHost } from "../runtime-types.js";
import { computeActorReadScope, resolveWorkflowEffectiveActor } from "../wf-read-model.js";
import { resolveWorkflowRefsBlock } from "../wf-refs.js";
import {
	buildPreviewPredictabilitySummary,
	buildTaskHistoryMap,
	buildWfHistoryMap,
	canonicalizeNodes,
	clearAutoReleasePendingForWorkflow,
	cloneLiveWorkflowDefinitionNodes,
	createTransitionCtx,
	evictStaleWorkflowNotifications,
	externalWfResolver,
	mergePartialWorkflowNodes,
	renderGraph,
	resolveActorScope,
	staleWorkflowActor,
	validateNonBossRunNodes,
	validateWorkflowSnapshotBindings,
} from "./context.js";
import { executeEffects } from "./effects.js";
import { advanceInLock, newEffects, ownEdgeStateOf } from "./transitions.js";
import { MAX_WORKFLOW_NAME_CHARS, WF_NOT_FOUND_PREFIX, type UpdateWfResult, type WorkflowEngineHooks } from "./types.js";
import type { SingleUpdateWfParams } from "./update-wf-helpers.js";

function edgeSemanticKey(edge: Pick<GraphEdge, "from" | "to" | "when" | "ref">): string {
	return `${edge.from}\0${edge.to}\0${edge.when}\0${edge.ref ?? ""}`;
}

function formatGraphEdgeLabel(
	edge: Pick<GraphEdge, "from" | "to" | "when" | "max" | "pipe" | "ref" | "failFast" | "drain" | "loopGroup">,
	fromNode?: Pick<GraphNodeRecord, "kind" | "readOnly">,
): string {
	const src = edge.ref ? `${edge.from}/${edge.ref}` : edge.from;
	const mods: string[] = [];
	if (edge.when !== "always" || isVerdictNode(fromNode)) mods.push(edge.when);
	if (edge.max !== undefined) mods.push(`max=${edge.max}`);
	if (edge.failFast) mods.push("failFast");
	if (edge.drain) mods.push("drain");
	if (edge.loopGroup) mods.push(`group=${edge.loopGroup}`);
	if (edge.pipe) mods.push(`pipe=${edge.pipe}`);
	return mods.length > 0 ? `${src} -> ${edge.to} (${mods.join(", ")})` : `${src} -> ${edge.to}`;
}

export interface TopologyImpactReport {
	reopenedFromSettlement: boolean;
	reopenedFromBlocked?: boolean;
	reusedCompleted: string[];
	startingNow: string[];
	addedWriters: string[];
	willStaleOnWrite: string[];
	alreadyStale: string[];
	alreadyStaleLatestRev?: string;
	outputsChanged?: { from: string[]; to: string[] };
	detachedCompleted: string[];
	removedEdgesFromCompleted: string[];
}

export interface InFlightGraphTransitionPlan {
	mergedNodes: Record<string, GraphNodeRecord>;
	nextEdgeStates: Record<string, GraphEdgeState>;
	nextLoopGroupStates?: Record<string, GraphLoopGroupState>;
	nextRetiredLoopRuns?: number;
	nextPendingLoopReentries?: Record<string, GraphPendingLoopReentry>;
	addedEdges: string[];
	removedEdges: string[];
	hasStructuralDiff: boolean;
	impact: TopologyImpactReport;
}

function isCompletedOutcomeState(state: GraphNodeRecord["state"]): boolean {
	return state === "done" || state === "passed" || state === "failed";
}

function formatCompletedNodeTag(node: GraphNodeRecord): string {
	const rev = formatContentRev(node.artifactRev);
	return `${node.id} (${node.state}${rev ? ` @${rev}` : ""})`;
}

function collectBackwardAncestors(
	targets: readonly string[],
	edges: readonly Pick<GraphEdge, "from" | "to" | "back">[],
): Set<string> {
	const revAdj = new Map<string, string[]>();
	for (const e of edges) {
		if (e.back || e.from === e.to) continue;
		const list = revAdj.get(e.to);
		if (list) list.push(e.from);
		else revAdj.set(e.to, [e.from]);
	}
	const seen = new Set<string>(targets);
	const stack = [...targets];
	while (stack.length > 0) {
		const cur = stack.pop()!;
		for (const prev of revAdj.get(cur) ?? []) {
			if (seen.has(prev)) continue;
			seen.add(prev);
			stack.push(prev);
		}
	}
	return seen;
}

function evaluateWaitingNodeReadiness(
	node: GraphNodeRecord,
	incomingForward: readonly GraphEdge[],
	nextEdgeStates: Readonly<Record<string, GraphEdgeState>>,
): "ready" | "pending" | "dead" {
	if (incomingForward.length === 0) return "ready";
	let fired = 0;
	let skipped = 0;
	let pending = 0;
	for (const e of incomingForward) {
		const tok = Object.hasOwn(nextEdgeStates, e.id) ? nextEdgeStates[e.id]!.token : "none";
		if (tok === "fired") fired += 1;
		else if (tok === "skipped") skipped += 1;
		else pending += 1;
	}
	if (node.join === "settle") {
		if (pending > 0) return "pending";
		return fired >= 1 ? "ready" : "dead";
	}
	if (node.join === "any") {
		if (fired >= 1) return "ready";
		return pending > 0 ? "pending" : "dead";
	}
	if (typeof node.join === "number") {
		if (fired >= node.join) return "ready";
		return fired + pending >= node.join ? "pending" : "dead";
	}
	if (node.join === "all") {
		if (skipped > 0) return "dead";
		return pending === 0 ? "ready" : "pending";
	}
	// Default join semantics: waits until all incoming forward edges resolve, then activates if >= 1 fired.
	if (pending > 0) return "pending";
	return fired >= 1 ? "ready" : "dead";
}

function formatTopologyImpactLines(impact: TopologyImpactReport): string[] {
	const lines: string[] = [];
	if (impact.reusedCompleted.length > 0) {
		lines.push(`  Preserved (not re-run): ${impact.reusedCompleted.join(", ")}`);
	}
	if (impact.startingNow.length > 0) {
		lines.push(`  Starting now: ${impact.startingNow.join(", ")}`);
	}
	const invalidations: string[] = [];
	if (impact.reopenedFromSettlement) {
		invalidations.push("Prior settlement readiness cleared (reopened awaiting_settlement -> running)");
	}
	if (impact.outputsChanged) {
		invalidations.push(`Outputs superseded: ${impact.outputsChanged.from.join(", ")} -> ${impact.outputsChanged.to.join(", ")}`);
	}
	if (impact.detachedCompleted.length > 0) {
		invalidations.push(`Detached from workflow outputs: ${impact.detachedCompleted.join(", ")}`);
	}
	if (impact.removedEdgesFromCompleted.length > 0) {
		invalidations.push(`Removed edge(s) from completed nodes: ${impact.removedEdgesFromCompleted.join("; ")}`);
	}
	if (impact.willStaleOnWrite.length > 0 && impact.addedWriters.length > 0) {
		invalidations.push(
			`Prior verifications will become stale once write node(s) (${impact.addedWriters.join(", ")}) run: ${impact.willStaleOnWrite.join(", ")}`,
		);
	}
	if (impact.alreadyStale.length > 0) {
		const revTag = impact.alreadyStaleLatestRev ? ` (${impact.alreadyStaleLatestRev})` : "";
		invalidations.push(`Already stale vs latest content${revTag}: ${impact.alreadyStale.join(", ")}`);
	}
	if (invalidations.length > 0) {
		lines.push("  Invalidated / superseded:");
		for (const item of invalidations) lines.push(`    - ${item}`);
	}
	return lines;
}

function isEditableRunNodeState(node: Pick<GraphNodeRecord, "kind" | "state"> | undefined): boolean {
	return Boolean(node && node.kind === "run" && (node.state === "blocked" || node.state === "failed"));
}

export function planInFlightGraphTransition(
	liveWf: GraphWorkflowRecord,
	compiled: CompiledComponent,
	touched: {
		addedNodes: readonly string[];
		updatedNodes: readonly string[];
		removedNodes: readonly string[];
		resetRunNodes?: readonly string[];
	},
): { ok: true; plan: InFlightGraphTransitionPlan } | { ok: false; status: "blocked" | "error"; message: string } {
	const resetRunSet = new Set(touched.resetRunNodes ?? []);
	// 1) Re-check node mutability against the live workflow state (protects against races with concurrent step completion).
	for (const id of touched.removedNodes) {
		const cur = ownNode(liveWf, id);
		if (!cur) {
			return { ok: false, status: "blocked", message: `Node "${id}" no longer exists on workflow "${liveWf.id}"; refresh with get_wf.` };
		}
		if (cur.state !== "waiting") {
			return {
				ok: false,
				status: "blocked",
				message: `Refused: cannot remove node "${id}" because its live state is "${cur.state}" (only waiting nodes can be removed).`,
			};
		}
	}
	for (const id of touched.updatedNodes) {
		const cur = ownNode(liveWf, id);
		if (!cur) {
			return { ok: false, status: "blocked", message: `Node "${id}" no longer exists on workflow "${liveWf.id}"; refresh with get_wf.` };
		}
		const allowResetRun = resetRunSet.has(id) && isEditableRunNodeState(cur) && compiled.nodes[id]?.kind === "run";
		if (cur.state !== "waiting" && !allowResetRun) {
			return {
				ok: false,
				status: "blocked",
				message: `Refused: cannot modify node "${id}" in graph edit because its live state is "${cur.state}" (only waiting nodes or blocked/failed { run } nodes can be modified in graph edit; use single-node update_wf({ wfId: "${liveWf.id}", nodeId: "${id}", ... }) for running agent nodes).`,
			};
		}
	}
	for (const id of touched.addedNodes) {
		if (ownNode(liveWf, id)) {
			return { ok: false, status: "blocked", message: `Node "${id}" already exists on workflow "${liveWf.id}"; refresh with get_wf.` };
		}
	}

	const oldEdgeByKey = new Map<string, { edge: GraphEdge; state: GraphEdgeState }>();
	for (const edge of liveWf.edges) {
		oldEdgeByKey.set(edgeSemanticKey(edge), {
			edge,
			state: ownEdgeStateOf(liveWf, edge.id) ?? { token: "none", runs: 0 },
		});
	}
	const newEdgeByKey = new Map<string, GraphEdge>();
	for (const edge of compiled.edges) {
		newEdgeByKey.set(edgeSemanticKey(edge), edge);
	}

	// 2) Protect running nodes from retroactive verdict-requirement flips.
	const nextWfView = {
		nodeOrder: compiled.nodeOrder,
		edges: compiled.edges,
		worktreeId: liveWf.worktreeId,
	};
	for (const id of liveWf.nodeOrder) {
		const cur = ownNode(liveWf, id);
		if (!cur || cur.state !== "running") continue;
		if (!nodeRequiresExplicitVerdict(liveWf, cur) && nodeRequiresExplicitVerdict(nextWfView, cur)) {
			return {
				ok: false,
				status: "blocked",
				message: `Refused: changing outgoing edges of running node "${cur.id}" would retroactively require an explicit verdict after it already started.`,
			};
		}
	}

	// 3) Migrate existing edge states by semantic key (tracking old->new edge IDs for node metadata remap)
	// and validate/initialize newly added edges. Previously fired/traversed edges may be removed or rewired
	// by the workflow owner (e.g. modifying a join/summary path after a loop iteration) as long as the graph
	// remains a single connected component and running/completed node immutability holds.
	const nextEdgeStates = Object.create(null) as Record<string, GraphEdgeState>;
	const oldEdgeIdToNewEdgeId = new Map<string, string>();
	const addedEdges: string[] = [];
	let edgeMetaChanged = false;

	for (const newEdge of compiled.edges) {
		const key = edgeSemanticKey(newEdge);
		const prev = oldEdgeByKey.get(key);
		if (prev) {
			oldEdgeIdToNewEdgeId.set(prev.edge.id, newEdge.id);
			if (prev.edge.back !== newEdge.back) {
				const fromNode = ownNode(liveWf, newEdge.from);
				const toNode = ownNode(liveWf, newEdge.to);
				const fromActiveOrDone = Boolean(fromNode && fromNode.state !== "waiting");
				const toActiveOrDone = Boolean(toNode && toNode.state !== "waiting");
				const alreadyTraversed = prev.state.runs > 0 || prev.state.token !== "none";
				if (fromActiveOrDone || toActiveOrDone || alreadyTraversed) {
					return {
						ok: false,
						status: "blocked",
						message: `Refused: topology edit flips edge "${formatGraphEdgeLabel(newEdge)}" between ${prev.edge.back ? "back-edge" : "forward-edge"} and ${newEdge.back ? "back-edge" : "forward-edge"} while its endpoints are active/finished or already traversed.`,
					};
				}
			}
			const prevProg = effectiveEdgeProgress(liveWf, prev.edge);
			const nextExtra = newEdge.loopGroup
				? (liveWf.loopGroupStates && Object.hasOwn(liveWf.loopGroupStates, newEdge.loopGroup)
						? (liveWf.loopGroupStates[newEdge.loopGroup]?.extraMax ?? 0)
						: 0)
				: (prev.state.extraMax ?? 0);
			const effMax = newEdge.max !== undefined ? newEdge.max + nextExtra : undefined;
			const currentRuns = newEdge.loopGroup === prev.edge.loopGroup ? prevProg.runs : prev.state.runs;
			if (effMax !== undefined && currentRuns > effMax) {
				const extraNote = nextExtra > 0 ? ` (base ${newEdge.max} + ${nextExtra} extended)` : "";
				return {
					ok: false,
					status: "blocked",
					message: `Refused: edge "${formatGraphEdgeLabel(newEdge)}" already ran ${currentRuns} time(s), exceeding effective max=${effMax}${extraNote}.`,
				};
			}
			if (
				prev.edge.max !== newEdge.max ||
				prev.edge.pipe !== newEdge.pipe ||
				prev.edge.ref !== newEdge.ref ||
				prev.edge.failFast !== newEdge.failFast ||
				prev.edge.drain !== newEdge.drain ||
				prev.edge.loopGroup !== newEdge.loopGroup ||
				prev.edge.back !== newEdge.back
			) {
				edgeMetaChanged = true;
			}
			nextEdgeStates[newEdge.id] = { ...prev.state };
			continue;
		}

		addedEdges.push(formatGraphEdgeLabel(newEdge));
		const fromNode = ownNode(liveWf, newEdge.from);
		const toNode = ownNode(liveWf, newEdge.to);

		if (newEdge.back) {
			if (fromNode && fromNode.state !== "waiting" && fromNode.state !== "running") {
				return {
					ok: false,
					status: "blocked",
					message: `Refused: cannot add back-edge "${formatGraphEdgeLabel(newEdge)}" from already-finished node "${fromNode.id}" (${fromNode.state}).`,
				};
			}
			nextEdgeStates[newEdge.id] = { token: "none", runs: 0 };
			continue;
		}

		if (toNode && toNode.state !== "waiting") {
			return {
				ok: false,
				status: "blocked",
				message: `Refused: cannot add forward incoming edge "${formatGraphEdgeLabel(newEdge)}" to non-waiting node "${toNode.id}" (${toNode.state}).`,
			};
		}

		if (fromNode) {
			if (fromNode.state === "done" || fromNode.state === "passed" || fromNode.state === "failed") {
				const effectiveVerdict =
					fromNode.verdict ??
					(fromNode.state === "passed" ? "pass" : fromNode.state === "failed" ? "fail" : undefined);
				const matched = edgeMatchesOutcome(newEdge, { kind: fromNode.kind, verdict: effectiveVerdict });
				nextEdgeStates[newEdge.id] = matched ? { token: "fired", runs: 1 } : { token: "skipped", runs: 0 };
			} else if (fromNode.state === "skipped" || fromNode.state === "cancelled") {
				nextEdgeStates[newEdge.id] = { token: "skipped", runs: 0 };
			} else {
				nextEdgeStates[newEdge.id] = { token: "none", runs: 0 };
			}
		} else {
			nextEdgeStates[newEdge.id] = { token: "none", runs: 0 };
		}
	}

	const activeNewGroups = new Set<string>();
	for (const e of compiled.edges) {
		if (e.loopGroup) activeNewGroups.add(e.loopGroup);
	}
	let nextLoopGroupStates: Record<string, GraphLoopGroupState> | undefined;
	let removedLoopRuns = 0;
	if (liveWf.loopGroupStates) {
		const migratedGroups = Object.create(null) as Record<string, GraphLoopGroupState>;
		let hasMigrated = false;
		for (const [gid, gst] of Object.entries(liveWf.loopGroupStates)) {
			if (!Object.hasOwn(liveWf.loopGroupStates, gid) || !gst) continue;
			if (activeNewGroups.has(gid)) {
				migratedGroups[gid] = { ...gst };
				hasMigrated = true;
			} else if (gst.runs > 0) {
				removedLoopRuns += gst.runs;
			}
		}
		if (hasMigrated) nextLoopGroupStates = migratedGroups;
	}

	const removedEdges: string[] = [];
	const removedEdgesFromCompleted: string[] = [];
	for (const [key, { edge, state }] of oldEdgeByKey) {
		if (!newEdgeByKey.has(key)) {
			const label = formatGraphEdgeLabel(edge);
			removedEdges.push(label);
			const srcNode = ownNode(liveWf, edge.from);
			if (srcNode && isCompletedOutcomeState(srcNode.state)) {
				removedEdgesFromCompleted.push(label);
			}
			if (!edge.loopGroup && (edge.back || edge.max !== undefined) && state.runs > 0) {
				removedLoopRuns += state.runs;
			}
		}
	}

	const nextRetiredLoopRuns = (liveWf.retiredLoopRuns ?? 0) + removedLoopRuns;
	let spentRoundLoopRuns = nextRetiredLoopRuns;
	if (nextLoopGroupStates) {
		for (const gid of activeNewGroups) {
			const gst = Object.hasOwn(nextLoopGroupStates, gid) ? nextLoopGroupStates[gid] : undefined;
			spentRoundLoopRuns += gst?.runs ?? 0;
		}
	}
	for (const newEdge of compiled.edges) {
		if (newEdge.loopGroup) continue;
		if (!newEdge.back && newEdge.max === undefined) continue;
		const st = nextEdgeStates[newEdge.id];
		spentRoundLoopRuns += st?.runs ?? 0;
	}
	const checkedNewGroups = new Set<string>();
	for (const newEdge of compiled.edges) {
		if (oldEdgeByKey.has(edgeSemanticKey(newEdge))) continue;
		if (!newEdge.back && newEdge.max === undefined) continue;
		if (newEdge.loopGroup) {
			if (checkedNewGroups.has(newEdge.loopGroup)) continue;
			checkedNewGroups.add(newEdge.loopGroup);
			if (liveWf.loopGroupStates && Object.hasOwn(liveWf.loopGroupStates, newEdge.loopGroup)) continue;
		}
		const addedCap = newEdge.max ?? 1;
		if (spentRoundLoopRuns >= MAX_TOTAL_LOOP_RUNS || (nextRetiredLoopRuns > 0 && spentRoundLoopRuns + addedCap > MAX_TOTAL_LOOP_RUNS)) {
			return {
				ok: false,
				status: "blocked",
				message: `Refused: adding loop edge "${formatGraphEdgeLabel(newEdge)}" after ${spentRoundLoopRuns} loop run(s) already spent in round #${liveWf.round} would exceed the per-round ceiling of ${MAX_TOTAL_LOOP_RUNS}. Start round #${liveWf.round + 1} via create_wf({ wfId: "${liveWf.id}", ... }).`,
			};
		}
	}

	// 4) Build merged node map preserving untouched runtime node records while remapping/clearing edge-ID pointers.
	const touchedSet = new Set([...touched.addedNodes, ...touched.updatedNodes]);
	const mergedNodes = Object.create(null) as Record<string, GraphNodeRecord>;
	for (const id of compiled.nodeOrder) {
		if (touchedSet.has(id)) {
			const existing = ownNode(liveWf, id);
			const nextNode: GraphNodeRecord = { ...compiled.nodes[id]! };
			if (resetRunSet.has(id) && existing) {
				// Keep activation count monotonic when retrying a repaired blocked/failed `{ run }` gate.
				nextNode.activations = existing.activations;
			}
			mergedNodes[id] = nextNode;
		} else {
			const existing = ownNode(liveWf, id);
			if (!existing) {
				mergedNodes[id] = { ...compiled.nodes[id]! };
			} else {
				const clonedNode: GraphNodeRecord = { ...existing };
				if (clonedNode.enteredVia) {
					const remapped = oldEdgeIdToNewEdgeId.get(clonedNode.enteredVia);
					if (remapped) clonedNode.enteredVia = remapped;
					else delete clonedNode.enteredVia;
				}
				if (clonedNode.enteredViaEdges?.length) {
					const remapped = clonedNode.enteredViaEdges
						.map((oldId) => oldEdgeIdToNewEdgeId.get(oldId))
						.filter((newId): newId is string => Boolean(newId));
					if (remapped.length > 0) clonedNode.enteredViaEdges = remapped;
					else delete clonedNode.enteredViaEdges;
				}
				if (clonedNode.blockedLoopEdges?.length) {
					const remapped = clonedNode.blockedLoopEdges
						.map((oldId) => oldEdgeIdToNewEdgeId.get(oldId))
						.filter((newId): newId is string => Boolean(newId));
					if (remapped.length > 0) clonedNode.blockedLoopEdges = remapped;
					else delete clonedNode.blockedLoopEdges;
				}
				mergedNodes[id] = clonedNode;
			}
		}
	}

	// 4b) When a blocked/failed `{ run }` node is repaired and reset to `waiting`, clear its outgoing forward edge
	// tokens and reopen any forward-downstream nodes that had been `skipped` because of its earlier failure.
	if (resetRunSet.size > 0) {
		const resetQueue: string[] = [...resetRunSet];
		const visitedReset = new Set<string>(resetRunSet);
		while (resetQueue.length > 0) {
			const srcId = resetQueue.shift()!;
			for (const e of compiled.edges) {
				if (e.back || e.from !== srcId) continue;
				nextEdgeStates[e.id] = { token: "none", runs: 0 };
				const targetNode = mergedNodes[e.to];
				if (targetNode && targetNode.state === "skipped" && !visitedReset.has(targetNode.id)) {
					targetNode.state = "waiting";
					delete targetNode.blockReason;
					visitedReset.add(targetNode.id);
					resetQueue.push(targetNode.id);
				}
			}
		}
	}

	let nextPendingLoopReentries: Record<string, GraphPendingLoopReentry> | undefined;
	if (liveWf.pendingLoopReentries) {
		const newEdgeById = new Map(compiled.edges.map((e) => [e.id, e]));
		const remapped = Object.create(null) as Record<string, GraphPendingLoopReentry>;
		let hasPending = false;
		for (const [targetId, bucket] of Object.entries(liveWf.pendingLoopReentries)) {
			if (!Object.hasOwn(liveWf.pendingLoopReentries, targetId) || !bucket || !Object.hasOwn(mergedNodes, targetId)) {
				continue;
			}
			const entries: GraphPendingLoopEntry[] = [];
			for (const entry of bucket.entries) {
				const newEdgeId = oldEdgeIdToNewEdgeId.get(entry.edgeId);
				const newEdge = newEdgeId ? newEdgeById.get(newEdgeId) : undefined;
				if (!newEdge || !newEdge.back || newEdge.to !== targetId || !Object.hasOwn(mergedNodes, entry.fromNodeId)) {
					continue;
				}
				entries.push({ ...entry, edgeId: newEdge.id });
			}
			if (entries.length > 0) {
				remapped[targetId] = { targetNodeId: targetId, entries, sinceAt: bucket.sinceAt };
				hasPending = true;
			}
		}
		if (hasPending) nextPendingLoopReentries = remapped;
	}

	// 5) Enforce strict serial writes across active + waiting write nodes on the shared worktree:
	// every waiting write node MUST be forward-downstream of every already-running write node so an in-flight
	// topology rewrite can never launch a second concurrent writer into `wt/<wfId>`.
	const runningWriters = Object.values(mergedNodes).filter(
		(n) => n.kind === "agent" && n.readOnly !== true && n.state === "running",
	);
	const waitingWriters = Object.values(mergedNodes).filter(
		(n) => n.kind === "agent" && n.readOnly !== true && n.state === "waiting",
	);
	if (runningWriters.length > 0 && waitingWriters.length > 0) {
		const fwdAdj = new Map<string, string[]>();
		for (const e of compiled.edges) {
			if (e.back || e.from === e.to) continue;
			const list = fwdAdj.get(e.from);
			if (list) list.push(e.to);
			else fwdAdj.set(e.from, [e.to]);
		}
		for (const rw of runningWriters) {
			const reachable = new Set<string>();
			const stack = [rw.id];
			while (stack.length > 0) {
				const cur = stack.pop()!;
				for (const nxt of fwdAdj.get(cur) ?? []) {
					if (reachable.has(nxt)) continue;
					reachable.add(nxt);
					stack.push(nxt);
				}
			}
			for (const ww of waitingWriters) {
				if (!reachable.has(ww.id)) {
					return {
						ok: false,
						status: "blocked",
						message: `Refused: topology edit would leave waiting write node "${ww.id}" able to run concurrently with running write node "${rw.id}" on the same worktree.`,
					};
				}
			}
		}
	}

	const outputChanged =
		liveWf.outputNodes.length !== compiled.outputNodes.length ||
		liveWf.outputNodes.some((id, idx) => compiled.outputNodes[idx] !== id);
	const hasStructuralDiff =
		touched.addedNodes.length > 0 ||
		touched.updatedNodes.length > 0 ||
		touched.removedNodes.length > 0 ||
		addedEdges.length > 0 ||
		removedEdges.length > 0 ||
		edgeMetaChanged ||
		outputChanged;

	// 6) Compute objective topology impact (preserved completed nodes, immediate activations, invalidations/supersessions)
	// and guard `awaiting_settlement` reopening so an edit that activates zero viable work fails closed cleanly.
	const incomingForwardByNode = new Map<string, GraphEdge[]>();
	for (const e of compiled.edges) {
		if (e.back || e.from === e.to) continue;
		const list = incomingForwardByNode.get(e.to);
		if (list) list.push(e);
		else incomingForwardByNode.set(e.to, [e]);
	}

	const startingNow: string[] = [];
	const viableWaiting = new Set<string>();
	for (const id of compiled.nodeOrder) {
		const n = mergedNodes[id];
		if (!n || n.state !== "waiting") continue;
		const inc = incomingForwardByNode.get(id) ?? [];
		const readiness = evaluateWaitingNodeReadiness(n, inc, nextEdgeStates);
		if (readiness === "ready") {
			startingNow.push(id);
			viableWaiting.add(id);
		} else if (readiness === "pending") {
			const hasExternalPending = inc.some((e) => {
				const st = Object.hasOwn(nextEdgeStates, e.id) ? nextEdgeStates[e.id] : undefined;
				return st?.token === "none" && !Object.hasOwn(mergedNodes, e.from);
			});
			if (hasExternalPending) viableWaiting.add(id);
		}
	}
	if ((liveWf.status === "awaiting_settlement" || liveWf.status === "blocked") && hasStructuralDiff) {
		// Propagate reachability through newly added/reset waiting nodes so multi-hop chains from a ready/external node count as viable.
		let grew = true;
		while (grew) {
			grew = false;
			for (const id of compiled.nodeOrder) {
				if (viableWaiting.has(id)) continue;
				const n = mergedNodes[id];
				if (!n || n.state !== "waiting") continue;
				const inc = incomingForwardByNode.get(id) ?? [];
				if (evaluateWaitingNodeReadiness(n, inc, nextEdgeStates) === "dead") continue;
				if (inc.some((e) => viableWaiting.has(e.from))) {
					viableWaiting.add(id);
					grew = true;
				}
			}
		}
		if (liveWf.status === "blocked") {
			const stillBlocked = compiled.nodeOrder.filter((id) => mergedNodes[id]?.state === "blocked");
			if (stillBlocked.length > 0) {
				return {
					ok: false,
					status: "blocked",
					message: `Refused: workflow "${liveWf.id}" still has blocked node(s) (${stillBlocked.join(", ")}) after this edit; repair the blocked { run } node(s), extend loop budgets via extendCycles, or start round #${liveWf.round + 1} via create_wf({ wfId: "${liveWf.id}", ... }).`,
				};
			}
		}
		if (viableWaiting.size === 0) {
			return {
				ok: false,
				status: "blocked",
				message:
					liveWf.status === "blocked"
						? `Refused: topology edit on blocked workflow "${liveWf.id}" would not activate any work; patch the blocked { run } node's command, use extendCycles, or start round #${liveWf.round + 1} via create_wf({ wfId: "${liveWf.id}", ... }).`
						: `Refused: topology edit on awaiting_settlement workflow "${liveWf.id}" would not activate any new step (no added waiting node is reachable from completed outcomes or live external dependencies). Check edge conditions (e.g. use "node -> next" instead of "(fail)" on a done node), or settle via finish_wf.`,
			};
		}
	}

	const reusedCompletedNodes: GraphNodeRecord[] = [];
	for (const id of liveWf.nodeOrder) {
		if (touchedSet.has(id) || !Object.hasOwn(mergedNodes, id)) continue;
		const n = mergedNodes[id]!;
		if (isCompletedOutcomeState(n.state)) reusedCompletedNodes.push(n);
	}
	const addedWriters = touched.addedNodes.filter((id) => {
		const n = compiled.nodes[id];
		return Boolean(n && isWriteNode(n));
	});
	const latestContent = latestWorkflowContentRevision(liveWf);
	const latestDigest = latestContent?.digest;
	const latestRevLabel = formatContentRev(latestContent?.rev);
	const willStaleOnWrite: string[] = [];
	const alreadyStale: string[] = [];
	for (const n of reusedCompletedNodes) {
		if (n.kind !== "run" && n.readOnly !== true) continue;
		const freshness = latestDigest ? evaluateNodeContentFreshness(liveWf, n, latestDigest) : "unknown";
		if (freshness === "stale") {
			alreadyStale.push(formatCompletedNodeTag(n));
		} else if (addedWriters.length > 0) {
			willStaleOnWrite.push(formatCompletedNodeTag(n));
		}
	}
	const oldOutputAncestors = collectBackwardAncestors(liveWf.outputNodes, liveWf.edges);
	const newOutputAncestors = collectBackwardAncestors(compiled.outputNodes, compiled.edges);
	const detachedCompleted = reusedCompletedNodes
		.filter((n) => oldOutputAncestors.has(n.id) && !newOutputAncestors.has(n.id))
		.map(formatCompletedNodeTag);

	const impact: TopologyImpactReport = {
		reopenedFromSettlement: liveWf.status === "awaiting_settlement",
		...(liveWf.status === "blocked" ? { reopenedFromBlocked: true } : {}),
		reusedCompleted: reusedCompletedNodes.map(formatCompletedNodeTag),
		startingNow,
		addedWriters,
		willStaleOnWrite,
		alreadyStale,
		...(latestRevLabel ? { alreadyStaleLatestRev: latestRevLabel } : {}),
		...(outputChanged ? { outputsChanged: { from: [...liveWf.outputNodes], to: [...compiled.outputNodes] } } : {}),
		detachedCompleted,
		removedEdgesFromCompleted,
	};

	return {
		ok: true,
		plan: {
			mergedNodes,
			nextEdgeStates,
			...(nextLoopGroupStates ? { nextLoopGroupStates } : {}),
			...(nextRetiredLoopRuns > 0 ? { nextRetiredLoopRuns } : {}),
			...(nextPendingLoopReentries ? { nextPendingLoopReentries } : {}),
			addedEdges,
			removedEdges,
			hasStructuralDiff,
			impact,
		},
	};
}

function summarizeTopologyDiff(parts: {
	addedNodes: readonly string[];
	updatedNodes: readonly string[];
	removedNodes: readonly string[];
	addedEdges: readonly string[];
	removedEdges: readonly string[];
}): string {
	const chunks: string[] = [];
	if (parts.addedNodes.length > 0) chunks.push(`+nodes(${parts.addedNodes.join(", ")})`);
	if (parts.updatedNodes.length > 0) chunks.push(`~nodes(${parts.updatedNodes.join(", ")})`);
	if (parts.removedNodes.length > 0) chunks.push(`-nodes(${parts.removedNodes.join(", ")})`);
	if (parts.addedEdges.length > 0) chunks.push(`+${parts.addedEdges.length} edge${parts.addedEdges.length === 1 ? "" : "s"}`);
	if (parts.removedEdges.length > 0) chunks.push(`-${parts.removedEdges.length} edge${parts.removedEdges.length === 1 ? "" : "s"}`);
	return chunks.join(" · ") || "output/edges updated";
}

export async function applyInFlightGraphPatchForHost(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	actor: string,
	params: SingleUpdateWfParams,
	options?: { actorGeneration?: number },
): Promise<UpdateWfResult> {
	const team = host.reload();
	const scope = resolveActorScope(team, actor);
	if (!scope.ok) return { ok: false, status: "blocked", message: scope.message };
	const staleActor = staleWorkflowActor(host, actor, options?.actorGeneration);
	if (staleActor) return { ok: false, status: "blocked", message: staleActor };
	host.reloadAssignedTasks();

	const cleanId = params.wfId.trim();
	const forbiddenMixed: string[] = [];
	if (params.nodeId !== undefined) forbiddenMixed.push("nodeId");
	if (params.target !== undefined) forbiddenMixed.push("target");
	if (params.effective !== undefined) forbiddenMixed.push("effective");
	if (params.handoffNote !== undefined) forbiddenMixed.push("handoffNote");
	if (params.files !== undefined) forbiddenMixed.push("files");
	if (params.writeScope !== undefined) forbiddenMixed.push("writeScope");
	if (params.refs !== undefined) forbiddenMixed.push("refs");
	if (params.extendCycles !== undefined) forbiddenMixed.push("extendCycles");
	// In graph edit mode, top-level `title` updates the workflow display name (`wf.name`), while top-level
	// `goal` / `context` apply to newly added/patched Agent nodes inside `params.nodes` (mirroring `create_wf`).
	// Refuse `goal` / `context` when `nodes` is omitted so they are never silently dropped.
	if (params.nodes === undefined) {
		if (params.goal !== undefined) forbiddenMixed.push("goal");
		if (params.context !== undefined) forbiddenMixed.push("context");
	}
	if (forbiddenMixed.length > 0) {
		return {
			ok: false,
			status: "error",
			wfId: cleanId,
			message: `Refused: in-flight graph edits (nodes/edges/output/preview) cannot be combined with single-node fields (${forbiddenMixed.join(", ")}).`,
		};
	}
	if (params.edges !== undefined && (params.addEdges !== undefined || params.removeEdges !== undefined)) {
		return {
			ok: false,
			status: "error",
			wfId: cleanId,
			message: 'Refused: update_wf cannot combine full "edges" replacement with incremental "addEdges" or "removeEdges".',
		};
	}
	if (
		params.nodes === undefined &&
		params.edges === undefined &&
		params.addEdges === undefined &&
		params.removeEdges === undefined &&
		params.output === undefined
	) {
		return {
			ok: false,
			status: "error",
			wfId: cleanId,
			message: "Refused: in-flight graph edit requires at least one of nodes, edges, addEdges, removeEdges, or output.",
		};
	}
	if (host.isPaused && params.preview !== true) {
		return {
			ok: false,
			status: "blocked",
			code: "PAUSED",
			wfId: cleanId,
			message: "The team is paused; call resume (or /ordon resume) before editing a running workflow graph.",
		};
	}

	const rootRow = host.assignedTasks.get(cleanId);
	if (rootRow && rootRow.target === "boss") {
		return {
			ok: false,
			status: "error",
			wfId: cleanId,
			message: "Refused: in-flight graph edits only apply to workflow graphs, not the boss root objective.",
		};
	}

	const wf = ownWorkflow(readWorkflowLedgerStrict(host.paths), cleanId);
	if (!wf) {
		return { ok: false, status: "error", message: `${WF_NOT_FOUND_PREFIX} "${cleanId}".` };
	}
	const actorReadScope = computeActorReadScope(team, actor, actor === "boss" ? "boss" : findMember(team, actor)?.role);
	if (!actorReadScope.canOwnWorkflow(wf)) {
		return { ok: false, status: "blocked", message: `Refused: workflow "${cleanId}" belongs to ${wf.owner}.` };
	}
	if (wf.status !== "running" && wf.status !== "awaiting_settlement" && wf.status !== "blocked") {
		return {
			ok: false,
			status: "blocked",
			wfId: cleanId,
			message: `Refused: workflow "${cleanId}" is "${wf.status}" (graph edits apply to running, awaiting_settlement, or blocked workflows). To start round #${wf.round + 1} call create_wf({ wfId: "${cleanId}", ... }).`,
		};
	}

	// Build merged static node inputs: untouched nodes keep their original static definitions;
	// touched nodes (added / updated waiting nodes, or repaired blocked/failed `{ run }` gates) are validated in-scope.
	const baseDef = cloneLiveWorkflowDefinitionNodes(wf);
	const mergedNodeInputs: Record<string, GraphNodeInput> = Object.create(null);
	for (const [nid, def] of Object.entries(baseDef.nodes)) {
		mergedNodeInputs[nid] = { ...def };
	}
	const addedNodes: string[] = [];
	const updatedNodes: string[] = [];
	const removedNodes: string[] = [];
	const resetRunNodes: string[] = [];

	if (params.nodes !== undefined) {
		for (const [rawId, patch] of Object.entries(params.nodes)) {
			if (!Object.hasOwn(params.nodes, rawId)) continue;
			let id: string;
			try {
				id = validateNodeId(rawId);
			} catch (error) {
				return { ok: false, status: "error", wfId: cleanId, message: `Refused: ${(error as Error).message}` };
			}
			const existing = ownNode(wf, id);
			const isDeletePatch =
				patch === null ||
				(Boolean(patch) && typeof patch === "object" && (patch as { delete?: unknown }).delete === true);
			if (isDeletePatch) {
				if (patch !== null) {
					const extraKeys = Object.keys(patch).filter(
						(k) => k !== "delete" && (patch as Record<string, unknown>)[k] !== undefined,
					);
					if (extraKeys.length > 0) {
						return {
							ok: false,
							status: "error",
							wfId: cleanId,
							message: `Refused: node "${id}" cannot combine delete: true with other node fields (${extraKeys.join(", ")}).`,
						};
					}
				}
				if (!existing) {
					return { ok: false, status: "error", wfId: cleanId, message: `Node "${id}" not found in workflow "${cleanId}".` };
				}
				if (existing.state !== "waiting") {
					return {
						ok: false,
						status: "blocked",
						wfId: cleanId,
						message: `Refused: cannot remove node "${id}" because its state is "${existing.state}" (only waiting nodes can be removed).`,
					};
				}
				delete mergedNodeInputs[id];
				removedNodes.push(id);
				continue;
			}
			const { delete: _ignoredDelete, ...rawCleanPatch } = patch as GraphNodeInput & { delete?: boolean };
			const cleanPatch: GraphNodeInput =
				typeof rawCleanPatch.run === "string"
					? { ...rawCleanPatch, run: [rawCleanPatch.run] }
					: rawCleanPatch;
			if (cleanPatch.gate !== undefined) {
				return {
					ok: false,
					status: "error",
					wfId: cleanId,
					message: `Refused: node "${id}": update_wf graph edits do not accept gate shorthand; add an explicit { run } gate node with edges, or use create_wf({ wfId, nodes }) for a partial rework with gate.`,
				};
			}
			if (existing) {
				const canRepairRunNode =
					isEditableRunNodeState(existing) &&
					cleanPatch.target === undefined &&
					(cleanPatch.run !== undefined || cleanPatch.integration !== undefined || cleanPatch.snapshotId !== undefined);
				if (existing.state !== "waiting" && !canRepairRunNode) {
					return {
						ok: false,
						status: "blocked",
						wfId: cleanId,
						message: `Refused: cannot modify node "${id}" in graph edit because its state is "${existing.state}" (only waiting nodes or blocked/failed { run } nodes can be modified in graph edit; use single-node update_wf({ wfId: "${cleanId}", nodeId: "${id}", ... }) for running agent nodes).`,
					};
				}
				// Only a kind switch replaces the whole node definition: run↔agent cannot be partially merged.
				// A join-only patch (`{ join, cancelRest?, onFail? }`) on an existing waiting agent/run node is a
				// partial update that must keep its target/goal/run (a brand-new join-only node still compiles as a
				// pure 0-token join in the add branch below, matching partial-patch rework via mergePartialWorkflowNodes).
				const switchesKind =
					(cleanPatch.run !== undefined && existing.kind !== "run") ||
					(cleanPatch.target !== undefined && existing.kind !== "agent");
				if (switchesKind) {
					mergedNodeInputs[id] = { ...cleanPatch };
				} else {
					const mergedSingle = mergePartialWorkflowNodes(
						{ [id]: baseDef.nodes[id]! },
						{ [id]: cleanPatch },
					);
					mergedNodeInputs[id] = mergedSingle[id]!;
				}
				updatedNodes.push(id);
				if (canRepairRunNode) resetRunNodes.push(id);
			} else {
				mergedNodeInputs[id] = { ...cleanPatch };
				addedNodes.push(id);
			}
		}
	}

	if (Object.keys(mergedNodeInputs).length === 0) {
		return { ok: false, status: "error", wfId: cleanId, message: "Refused: workflow must retain at least one node." };
	}

	// Canonicalize and authorize ONLY newly added / modified waiting nodes so historical nodes whose temporary
	// member already auto-released or paused never block editing future steps.
	const touchedIds = [...addedNodes, ...updatedNodes];
	const rawTouchedInputs: Record<string, GraphNodeInput> = Object.create(null);
	for (const id of touchedIds) rawTouchedInputs[id] = mergedNodeInputs[id]!;
	const sharedGoal = params.goal?.trim() || undefined;
	const sharedContext = params.context?.trim() || undefined;
	if ((sharedGoal || sharedContext) && touchedIds.length === 0) {
		return {
			ok: false,
			status: "error",
			wfId: cleanId,
			message:
				"Refused: top-level goal/context in graph edit requires at least one added or modified node in nodes (cannot pair with delete-only patches).",
		};
	}
	const touchedInputs =
		sharedGoal || sharedContext
			? applyWorkflowTopSharedContext(rawTouchedInputs, { goal: sharedGoal, context: sharedContext })
			: rawTouchedInputs;

	const override = actor === "boss" && params.overrideManager === true;
	const canon = canonicalizeNodes(team, actor, wf.ownerDepartment, touchedInputs, override);
	if (!canon.ok) {
		return { ok: false, status: "blocked", wfId: cleanId, message: `Refused: ${canon.message}` };
	}

	const combinedInputs: Record<string, GraphNodeInput> = Object.create(null);
	const readOnlyTargets = new Set<string>(canon.readOnlyTargets);
	for (const [id, def] of Object.entries(mergedNodeInputs)) {
		if (Object.hasOwn(canon.nodes, id)) {
			combinedInputs[id] = canon.nodes[id]!;
		} else {
			// Untouched nodes already preserve their own `def.readOnly` flag via `cloneLiveWorkflowDefinitionNodes`;
			// never add `orig.target` into `readOnlyTargets` or a single-step `readOnly: true` worker probe would
			// poison newly added write nodes assigned to that same writable worker.
			combinedInputs[id] = def;
		}
	}

	const hasIncrementalEdges = params.addEdges !== undefined || params.removeEdges !== undefined;
	let effectiveEdges: string | GraphEdgeInput[] | undefined =
		params.edges !== undefined ? params.edges : baseDef.edges;
	if (hasIncrementalEdges) {
		const coerceEdgeList = (raw: string | readonly GraphEdgeInput[] | undefined): GraphEdgeInput[] => {
			if (raw === undefined) return [];
			if (typeof raw === "string") return raw.trim() ? [raw] : [];
			return [...raw];
		};
		const removedIdxSet = new Set<number>();
		if (params.removeEdges !== undefined) {
			const rawRemovals = coerceEdgeList(params.removeEdges);
			for (const rawRule of rawRemovals) {
				let specs: ReturnType<typeof parseGraphEdge>;
				try {
					specs = parseGraphEdge(rawRule);
				} catch (error) {
					return { ok: false, status: "error", wfId: cleanId, message: `Refused: ${(error as Error).message}` };
				}
				for (const spec of specs) {
					const matchedIndices: number[] = [];
					wf.edges.forEach((e, idx) => {
						if (
							e.from === spec.from &&
							e.to === spec.to &&
							(spec.when === undefined || e.when === spec.when) &&
							(spec.ref === undefined || e.ref === spec.ref)
						) {
							matchedIndices.push(idx);
						}
					});
					if (matchedIndices.length === 0) {
						const refSuffix = spec.ref ? `#${spec.ref}` : "";
						return {
							ok: false,
							status: "error",
							wfId: cleanId,
							message: `Refused: removeEdges entry "${spec.from}${refSuffix} -> ${spec.to}${spec.when ? ` (${spec.when})` : ""}" not found in workflow "${cleanId}".`,
						};
					}
					for (const idx of matchedIndices) removedIdxSet.add(idx);
				}
			}
		}
		const baseEdgeStrings = baseDef.edges ?? [];
		const keptBase: GraphEdgeInput[] = baseEdgeStrings.filter((_, idx) => !removedIdxSet.has(idx));
		const addedList = coerceEdgeList(params.addEdges);
		effectiveEdges = [...keptBase, ...addedList];
	}
	const effectiveOutput =
		params.output !== undefined
			? Array.isArray(params.output)
				? params.output
				: [params.output]
			: params.edges === undefined && !hasIncrementalEdges && addedNodes.length === 0 && removedNodes.length === 0
				? baseDef.output
				: undefined;

	const now = Date.now();
	const wfHistoryMap = buildWfHistoryMap(host);
	const taskHistoryMap = buildTaskHistoryMap(host);

	let compiled: CompiledComponent;
	try {
		const components = compileWorkflowComponents(
			{
				nodes: combinedInputs,
				...(effectiveEdges ? { edges: effectiveEdges } : {}),
				...(effectiveOutput ? { output: effectiveOutput } : {}),
			},
			{
				now,
				isReadOnlyTarget: (t) => readOnlyTargets.has(t),
				resolveExternalWf: externalWfResolver(host, wfHistoryMap, taskHistoryMap),
			},
		);
		if (components.length !== 1) {
			return {
				ok: false,
				status: "error",
				wfId: cleanId,
				message: `Refused: in-flight graph edits must keep the workflow as a single connected component (got ${components.length} disconnected components: ${components.map((c) => c.nodeOrder.join("+")).join(", ")}).`,
			};
		}
		compiled = components[0]!;
	} catch (error) {
		const rawMsg = (error as Error).message;
		const hint =
			/unknown (?:node|source|target)/i.test(rawMsg) && wf.nodeOrder.length > 0
				? ` (existing nodes on ${cleanId}: ${wf.nodeOrder.join(", ")})`
				: "";
		return { ok: false, status: "error", wfId: cleanId, message: `Refused: ${rawMsg}${hint}` };
	}

	// Enforce run-node execution guards & worktree isolation red lines on newly added/modified nodes.
	const touchedCompiledNodes: Record<string, GraphNodeRecord> = Object.create(null);
	for (const id of touchedIds) touchedCompiledNodes[id] = compiled.nodes[id]!;
	const effectiveRunOwner = wf.owner === "boss" ? "boss" : resolveWorkflowEffectiveActor(team, wf);
	const runGuard = validateNonBossRunNodes(
		host,
		effectiveRunOwner === "boss" ? wf.owner : effectiveRunOwner,
		wf.ownerDepartment,
		wf.id,
		touchedCompiledNodes,
	);
	if (!runGuard.ok) {
		return { ok: false, status: "blocked", wfId: cleanId, message: runGuard.message };
	}
	for (const id of touchedIds) {
		const n = compiled.nodes[id]!;
		if (!wf.worktreeId && isWriteNode(n)) {
			return {
				ok: false,
				status: "blocked",
				wfId: cleanId,
				message: `Refused: workflow "${cleanId}" has no isolated pipeline worktree (read-only/non-isolated); cannot add write node "${id}" in-flight. Launch a separate write workflow via create_wf.`,
			};
		}
		if (wf.worktreeId && isWriteNode(n) && n.isolate === false) {
			return {
				ok: false,
				status: "blocked",
				wfId: cleanId,
				message: `Refused: workflow "${cleanId}" already owns pipeline worktree "${wf.worktreeId}"; omit isolate (or keep isolate: true) on write node "${id}".`,
			};
		}
	}

	// Validate cross-workflow `refs` on newly added / modified nodes.
	{
		const liveLedgerForRefs = readWorkflowLedgerStrict(host.paths);
		const refRole = actor === "boss" ? "boss" : findMember(team, actor)?.role;
		const refScope = computeActorReadScope(team, actor, refRole);
		for (const id of touchedIds) {
			const n = compiled.nodes[id];
			if (!n?.refs?.length) continue;
			const checkedRefs = resolveWorkflowRefsBlock({
				refs: n.refs,
				liveWorkflows: liveLedgerForRefs.workflows,
				wfHistoryMap,
				canViewLiveWorkflow: (targetWf) => refScope.canViewWorkflow(targetWf),
				canViewArchivedWorkflow: (targetHist) => refScope.canViewArchivedWorkflow(targetHist),
				codenameOf: (m) => host.codenameOf(m),
				projectRoot: host.paths.projectRoot,
				membersDir: host.paths.members,
			});
			if (!checkedRefs.ok) {
				return { ok: false, status: "error", wfId: cleanId, message: `Refused: node "${id}": ${checkedRefs.error}` };
			}
		}
	}

	// Validate explicit integration snapshot bindings on newly added / modified nodes.
	if (touchedIds.length > 0) {
		const snapGuard = validateWorkflowSnapshotBindings(host, team, actor, [
			touchedIds.map((id) => compiled.nodes[id]!),
		]);
		if (!snapGuard.ok) {
			return { ok: false, status: "blocked", wfId: cleanId, message: snapGuard.message };
		}
	}

	const hasWorkflowTitleChange = params.title !== undefined;
	const nextWfName =
		params.title !== undefined
			? params.title.trim()
				? clipText(redactCommandSecrets(params.title.trim()), MAX_WORKFLOW_NAME_CHARS, "…")
				: undefined
			: wf.name;
	const titleChanged = hasWorkflowTitleChange && nextWfName !== wf.name;

	const touchedInfo = { addedNodes, updatedNodes, removedNodes, resetRunNodes };
	const prePlan = planInFlightGraphTransition(wf, compiled, touchedInfo);
	if (!prePlan.ok) {
		return { ok: false, status: prePlan.status, wfId: cleanId, message: prePlan.message };
	}
	if (!prePlan.plan.hasStructuralDiff && !titleChanged) {
		return {
			ok: true,
			wfId: cleanId,
			message: `No topology changes on ${cleanId} (v${wf.topologyVersion ?? 1}).`,
		};
	}

	const nextVersion = (wf.topologyVersion ?? 1) + 1;
	const rawDiffSummary = summarizeTopologyDiff({
		...touchedInfo,
		addedEdges: prePlan.plan.addedEdges,
		removedEdges: prePlan.plan.removedEdges,
	});
	const diffSummary = titleChanged
		? rawDiffSummary === "output/edges updated" && !prePlan.plan.hasStructuralDiff
			? "title updated"
			: `${rawDiffSummary} · title updated`
		: rawDiffSummary;

	if (params.preview === true) {
		const previewWf: GraphWorkflowRecord = {
			...wf,
			...(nextWfName ? { name: nextWfName } : { name: undefined }),
			topologyVersion: nextVersion,
			nodes: prePlan.plan.mergedNodes,
			nodeOrder: [...compiled.nodeOrder],
			entryNodes: [...compiled.entryNodes],
			outputNodes: [...compiled.outputNodes],
			edges: compiled.edges.map((e) => ({ ...e })),
			edgeStates: prePlan.plan.nextEdgeStates,
			isSingleShortcut: false,
		};
		const pred = buildPreviewPredictabilitySummary(previewWf);
		const summaryLines = [
			`  Entry nodes: ${pred.entryNodes}`,
			`  Concurrent nodes: ${pred.concurrentNodes}`,
			`  Back edges: ${pred.backEdges}`,
			`  Loop budgets: ${pred.loopBudgets}`,
			`  Failure destinations: ${pred.failureDestinations}`,
			`  Outputs: ${previewWf.outputNodes.join(", ")} [${compiled.outputInferred ? "inferred" : "explicit"}]`,
			...formatTopologyImpactLines(prePlan.plan.impact),
		];
		const previewTag = prePlan.plan.impact.reopenedFromSettlement
			? `[PREVIEW] Reopen ${cleanId} (awaiting_settlement -> running, topology v${nextVersion}: ${diffSummary}) · Side effects: none`
			: prePlan.plan.impact.reopenedFromBlocked
				? `[PREVIEW] Reopen ${cleanId} (blocked -> running, topology v${nextVersion}: ${diffSummary}) · Side effects: none`
				: `[PREVIEW] ${cleanId} topology v${nextVersion} (${diffSummary}) · Side effects: none`;
		return {
			ok: true,
			wfId: cleanId,
			message: `${previewTag}\n${summaryLines.join("\n")}\n${renderGraph(host, previewWf)}`,
		};
	}

	// Single-lock CAS: re-verify live workflow state inside the lock, apply topology revision, and advance cleanly.
	const fx = newEffects();
	const casResult = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		if (options?.actorGeneration !== undefined) {
			const liveGeneration = verifyActorGeneration(host.reload(), actor, options.actorGeneration);
			if (!liveGeneration.ok) {
				return {
					ok: false as const,
					status: "blocked" as const,
					message: liveGeneration.reason ?? "Refused: the member session belongs to a previous generation",
				};
			}
		}
		const liveWf = ownWorkflow(ledger, cleanId);
		if (!liveWf || (liveWf.status !== "running" && liveWf.status !== "awaiting_settlement" && liveWf.status !== "blocked")) {
			return {
				ok: false as const,
				status: "blocked" as const,
				message: `Workflow "${cleanId}" changed state concurrently; refresh with get_wf.`,
			};
		}
		const livePlan = planInFlightGraphTransition(liveWf, compiled, touchedInfo);
		if (!livePlan.ok) return livePlan;

		const reopenedFrom =
			liveWf.status === "awaiting_settlement"
				? ("awaiting_settlement" as const)
				: liveWf.status === "blocked"
					? ("blocked" as const)
					: undefined;
		const reopened = reopenedFrom !== undefined;
		if (reopened) {
			liveWf.status = "running";
			delete liveWf.enteredSettlementAt;
		}
		const ver = (liveWf.topologyVersion ?? 1) + 1;
		liveWf.nodes = livePlan.plan.mergedNodes;
		liveWf.nodeOrder = [...compiled.nodeOrder];
		liveWf.entryNodes = [...compiled.entryNodes];
		liveWf.outputNodes = [...compiled.outputNodes];
		liveWf.edges = compiled.edges.map((e) => ({ ...e }));
		liveWf.edgeStates = livePlan.plan.nextEdgeStates;
		if (livePlan.plan.nextLoopGroupStates) {
			liveWf.loopGroupStates = livePlan.plan.nextLoopGroupStates;
		} else {
			delete liveWf.loopGroupStates;
		}
		if (livePlan.plan.nextRetiredLoopRuns && livePlan.plan.nextRetiredLoopRuns > 0) {
			liveWf.retiredLoopRuns = livePlan.plan.nextRetiredLoopRuns;
		}
		if (livePlan.plan.nextPendingLoopReentries) {
			liveWf.pendingLoopReentries = livePlan.plan.nextPendingLoopReentries;
		} else {
			delete liveWf.pendingLoopReentries;
		}
		liveWf.edgeSeq = Math.max(liveWf.edgeSeq, compiled.edges.length);
		liveWf.isSingleShortcut = false;
		if (hasWorkflowTitleChange) {
			if (nextWfName) liveWf.name = nextWfName;
			else delete liveWf.name;
		}
		liveWf.topologyVersion = ver;
		liveWf.activitySeq += 1;
		const revEntry: GraphTopologyRevision = {
			version: ver,
			at: now,
			actor,
			...(addedNodes.length > 0 ? { addedNodes: [...addedNodes] } : {}),
			...(updatedNodes.length > 0 ? { updatedNodes: [...updatedNodes] } : {}),
			...(removedNodes.length > 0 ? { removedNodes: [...removedNodes] } : {}),
			...(livePlan.plan.addedEdges.length > 0 ? { addedEdges: [...livePlan.plan.addedEdges] } : {}),
			...(livePlan.plan.removedEdges.length > 0 ? { removedEdges: [...livePlan.plan.removedEdges] } : {}),
		};
		const prevHist = liveWf.topologyHistory ? [...liveWf.topologyHistory] : [];
		prevHist.push(revEntry);
		liveWf.topologyHistory = prevHist.length > MAX_TOPOLOGY_HISTORY ? prevHist.slice(-MAX_TOPOLOGY_HISTORY) : prevHist;
		liveWf.updatedAt = now;

		const ctx = createTransitionCtx(host, ledger, wfHistoryMap, taskHistoryMap, now);
		advanceInLock(ctx, liveWf, fx, true);
		markDirty();
		return {
			ok: true as const,
			version: ver,
			reopened,
			reopenedFrom,
			impact: livePlan.plan.impact,
			snapshot: structuredClone(liveWf),
			summary: summarizeTopologyDiff({
				...touchedInfo,
				addedEdges: livePlan.plan.addedEdges,
				removedEdges: livePlan.plan.removedEdges,
			}),
		};
	});

	if (!casResult.ok) {
		return { ok: false, status: casResult.status, wfId: cleanId, message: casResult.message };
	}

	if (casResult.reopened) {
		clearAutoReleasePendingForWorkflow(host, casResult.snapshot);
		evictStaleWorkflowNotifications(host, casResult.snapshot);
	}

	const fxOut = await executeEffects(host, hooks, cleanId, fx, {
		inline: true,
		actor,
		...(options?.actorGeneration !== undefined ? { actorGeneration: options.actorGeneration } : {}),
	});
	const afterSnap = ownWorkflow(readWorkflowLedgerStrict(host.paths), cleanId);
	const header = casResult.reopenedFrom
		? `Reopened ${cleanId} from ${casResult.reopenedFrom} -> running (topology v${casResult.version}: ${casResult.summary}):`
		: `Patched ${cleanId} topology (v${casResult.version}: ${casResult.summary}):`;
	const impactLines = formatTopologyImpactLines(casResult.impact);
	const body = afterSnap ? renderGraph(host, afterSnap) : "";
	return {
		ok: true,
		wfId: cleanId,
		...(fxOut.warnings.length ? { warnings: fxOut.warnings } : {}),
		...(fxOut.parallelNotes.length ? { parallelNotes: fxOut.parallelNotes } : {}),
		message: [header, ...impactLines, body, ...fxOut.notes].filter(Boolean).join("\n"),
	};
}

/** Unified `update_wf`: amend running workflow node(s) (or Boss root) in-flight, edit future graph topology, or extend bounded loop budgets (auto-resuming loop-blocked workflows). */
