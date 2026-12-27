/**
 * `update_wf` entry point, in-flight graph topology patching (`planInFlightGraphTransition`,
 * `applyInFlightGraphPatchForHost`), and `extendCycles` unlocking for the unified v3 workflow engine.
 */

import { checkBossDirectCommandGate, checkBossDirectPoolGate, verifyActorGeneration } from "../../team/authz.js";
import { poolBy, resolvePoolInScope } from "../../team/pool.js";
import { findMember } from "../../team/team.js";
import type { Team } from "../../team/types.js";
import {
	parseWriteScopeShorthand,
	type BossUpdateWfParams,
	type MemberUpdateWfParams,
	type RebindEffectiveMode,
} from "../../tools/wf-schema.js";
import type { TaskPatchInput, WriteScopeEntry } from "../brief.js";
import {
	clearWorkflowPoolRouteForNode,
	compileWorkflowComponents,
	edgeMatchesOutcome,
	effectiveEdgeMax,
	effectiveEdgeProgress,
	finalizeNodeAttempt,
	formatContentRev,
	isVerdictNode,
	isWriteNode,
	markNodeAttemptHandingOff,
	MAX_LOOP_BOUND,
	MAX_TOPOLOGY_HISTORY,
	MAX_TOTAL_LOOP_RUNS,
	nodeBindingVersion,
	nodeRequiresExplicitVerdict,
	parseGraphEdge,
	recordWorkflowContentRevision,
	validateNodeId,
	workflowHasMutableContent,
	type CompiledComponent,
	type GraphEdge,
	type GraphEdgeInput,
	type GraphEdgeOutcome,
	type GraphEdgeState,
	type GraphLoopGroupState,
	type GraphNodeHandoffState,
	type GraphNodeInput,
	type GraphNodeRecord,
	type GraphPendingLoopEntry,
	type GraphPendingLoopReentry,
	type GraphTopologyRevision,
	type GraphWorkflowRecord,
} from "../graph-model.js";
import {
	mutateWorkflowLedger,
	ownNode,
	ownWorkflow,
	readWorkflowLedgerStrict,
} from "../graph-store.js";
import { clipText, redactCommandSecrets } from "../report.js";
import type { RuntimeHost } from "../runtime-types.js";
import { parseWfNodeTarget } from "../wf-query-core.js";
import { computeActorReadScope } from "../wf-read-model.js";
import { resolveWorkflowRefsBlock } from "../wf-refs.js";
import { checkpointSharedWorktreeForStep } from "../worktree/coordinator-shared.js";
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
	formatGateSummary,
	mergePartialWorkflowNodes,
	renderGraph,
	resolveActorScope,
	resolveTargetInScope,
	resolveWorkflowEffectiveActor,
	sampleWorkflowLiveDigest,
	staleWorkflowActor,
	validateNonBossRunNodes,
} from "./context.js";
import { executeEffects } from "./effects.js";
import {
	advanceInLock,
	edgeState,
	loopGroupState,
	newEffects,
	ownEdgeStateOf,
	routeCompletion,
} from "./transitions.js";
import {
	WF_NOT_FOUND_PREFIX,
	type UpdateWfItemResult,
	type UpdateWfResult,
	type WorkflowEngineHooks,
} from "./types.js";

const LEGACY_LOOP_BLOCK_RE = /^loop limit reached on ([^\s]+) -> ([^\s]+)\b/i;

function loopBlockedEdgesOfNode(wf: GraphWorkflowRecord, node: GraphNodeRecord): GraphEdge[] {
	if (node.state !== "blocked") return [];
	if (node.blockedLoopEdges?.length) {
		const idSet = new Set(node.blockedLoopEdges);
		return wf.edges.filter((e) => idSet.has(e.id) && e.from === node.id && e.max !== undefined);
	}
	if (node.blockReason) {
		const m = LEGACY_LOOP_BLOCK_RE.exec(node.blockReason);
		if (m) {
			const [, from, to] = m;
			if (from === node.id && to) {
				return wf.edges.filter((e) => e.from === from && e.to === to && e.max !== undefined);
			}
		}
	}
	return [];
}

function parseExtendEdgeKey(
	rawKey: string,
):
	| { kind: "group"; loopGroup: string }
	| { kind: "edges"; pairs: Array<{ from: string; to: string; when?: GraphEdgeOutcome }> }
	| undefined {
	const trimmed = rawKey.trim();
	if (/^group:/i.test(trimmed)) {
		const gid = trimmed.slice(6).trim();
		return gid ? { kind: "group", loopGroup: gid } : undefined;
	}
	try {
		const hops = parseGraphEdge(trimmed);
		if (hops.length === 0) return undefined;
		const pairs: Array<{ from: string; to: string; when?: GraphEdgeOutcome }> = [];
		for (const h of hops) {
			if (h.max !== undefined || h.pipe !== undefined || h.failFast !== undefined || h.loopGroup !== undefined) {
				return undefined;
			}
			let when: GraphEdgeOutcome | undefined;
			if (h.when !== undefined) {
				const w = h.when.toLowerCase();
				if (w !== "always" && w !== "pass" && w !== "fail") return undefined;
				when = w;
			}
			pairs.push({ from: h.from, to: h.to, ...(when ? { when } : {}) });
		}
		return { kind: "edges", pairs };
	} catch {
		return undefined;
	}
}

function formatEdgeProgress(wf: GraphWorkflowRecord, e: GraphEdge): string {
	const prog = effectiveEdgeProgress(wf, e);
	const groupTag = e.loopGroup ? ` [group=${e.loopGroup}]` : "";
	return `"${e.from} -> ${e.to}" (${prog.runs}/${prog.max ?? "?"})${groupTag}`;
}

/** Find max-bounded edge(s) lying on a common directed cycle with an unbounded edge (for self-healing hints). */
function findCycleBoundedEdges(wf: GraphWorkflowRecord, seed: GraphEdge): GraphEdge[] {
	const adj = new Map<string, string[]>();
	for (const e of wf.edges) {
		const list = adj.get(e.from);
		if (list) list.push(e.to);
		else adj.set(e.from, [e.to]);
	}
	const canReach = (start: string, goal: string): boolean => {
		if (start === goal) return true;
		const seen = new Set<string>([start]);
		const queue = [start];
		while (queue.length > 0) {
			const cur = queue.shift()!;
			for (const next of adj.get(cur) ?? []) {
				if (next === goal) return true;
				if (!seen.has(next)) {
					seen.add(next);
					queue.push(next);
				}
			}
		}
		return false;
	};
	return wf.edges.filter(
		(e) => e.max !== undefined && canReach(seed.to, e.from) && canReach(e.to, seed.from),
	);
}

interface ExtendEdgeEntry {
	edge: GraphEdge;
	delta: number;
	loopGroup?: string;
}

function budgetUnitOf(edge: Pick<GraphEdge, "id" | "loopGroup">): string {
	return edge.loopGroup ? `group:${edge.loopGroup}` : `edge:${edge.id}`;
}

function resolveExtendCyclesPlan(
	wf: GraphWorkflowRecord,
	extendCycles: number | Record<string, number>,
	loopBlockedByNode: ReadonlyMap<string, GraphEdge[]>,
): { ok: true; plan: ExtendEdgeEntry[] } | { ok: false; status: "blocked" | "error"; message: string } {
	const boundedEdges = wf.edges.filter((e) => e.max !== undefined);
	if (boundedEdges.length === 0) {
		return {
			ok: false,
			status: "blocked",
			message: `Refused: workflow "${wf.id}" has no max-bounded loop edges to extend.`,
		};
	}

	const validateDelta = (val: unknown, label: string): number | string => {
		if (typeof val !== "number" || !Number.isInteger(val) || val < 1 || val > MAX_LOOP_BOUND) {
			return `extendCycles ${label} must be an integer between 1 and ${MAX_LOOP_BOUND}.`;
		}
		return val;
	};

	const planByUnit = new Map<string, ExtendEdgeEntry>();

	if (typeof extendCycles === "number") {
		const delta = validateDelta(extendCycles, "value");
		if (typeof delta === "string") return { ok: false, status: "error", message: `Refused: ${delta}` };
		let targets: GraphEdge[] = [];
		if (wf.status === "blocked") {
			const seen = new Set<string>();
			for (const edges of loopBlockedByNode.values()) {
				for (const e of edges) {
					if (!seen.has(e.id)) {
						seen.add(e.id);
						targets.push(e);
					}
				}
			}
		} else {
			const exhausted = boundedEdges.filter((e) => {
				const prog = effectiveEdgeProgress(wf, e);
				return prog.max !== undefined && prog.runs >= prog.max;
			});
			const distinctUnits = new Set(boundedEdges.map(budgetUnitOf));
			if (exhausted.length > 0) {
				targets = exhausted;
			} else if (distinctUnits.size === 1) {
				targets = [boundedEdges[0]!];
			} else {
				return {
					ok: false,
					status: "error",
					message: `Workflow "${wf.id}" has multiple bounded loop edges (${boundedEdges.map((e) => formatEdgeProgress(wf, e)).join(", ")}); specify extendCycles as a map { "from -> to": N }.`,
				};
			}
		}
		for (const edge of targets) {
			const unit = budgetUnitOf(edge);
			if (!planByUnit.has(unit)) {
				planByUnit.set(unit, { edge, delta, ...(edge.loopGroup ? { loopGroup: edge.loopGroup } : {}) });
			}
		}
	} else if (extendCycles && typeof extendCycles === "object" && !Array.isArray(extendCycles)) {
		const entries = Object.entries(extendCycles);
		if (entries.length === 0) {
			return {
				ok: false,
				status: "error",
				message: 'Refused: extendCycles map must specify at least one edge (e.g. { "from -> to": 2 }).',
			};
		}
		for (const [rawKey, rawVal] of entries) {
			const delta = validateDelta(rawVal, `for "${rawKey}"`);
			if (typeof delta === "string") return { ok: false, status: "error", message: `Refused: ${delta}` };
			const parsed = parseExtendEdgeKey(rawKey);
			if (!parsed) {
				return {
					ok: false,
					status: "error",
					message: `Refused: invalid extendCycles edge key "${rawKey}" (expected "from -> to", "{a, b} -> to", or "group:<id>"). Bounded loop edges: ${boundedEdges.map((e) => formatEdgeProgress(wf, e)).join(", ")}.`,
				};
			}
			const matchedBounded: GraphEdge[] = [];
			if (parsed.kind === "group") {
				const groupHits = boundedEdges.filter((e) => e.loopGroup === parsed.loopGroup);
				if (groupHits.length === 0) {
					return {
						ok: false,
						status: "error",
						message: `Refused: loop group "${parsed.loopGroup}" not found in workflow "${wf.id}". Bounded loop edges: ${boundedEdges.map((e) => formatEdgeProgress(wf, e)).join(", ")}.`,
					};
				}
				matchedBounded.push(...groupHits);
			} else {
				for (const pair of parsed.pairs) {
					const matchedAny = wf.edges.filter(
						(e) => e.from === pair.from && e.to === pair.to && (pair.when === undefined || e.when === pair.when),
					);
					if (matchedAny.length === 0) {
						return {
							ok: false,
							status: "error",
							message: `Refused: edge "${pair.from} -> ${pair.to}" not found in workflow "${wf.id}". Bounded loop edges: ${boundedEdges.map((e) => formatEdgeProgress(wf, e)).join(", ")}.`,
						};
					}
					const pairBounded = matchedAny.filter((e) => e.max !== undefined);
					if (pairBounded.length === 0) {
						const cycleBounds = findCycleBoundedEdges(wf, matchedAny[0]!);
						const hint =
							cycleBounds.length > 0
								? `the cycle bound is on ${cycleBounds.map((e) => formatEdgeProgress(wf, e)).join(", ")}.`
								: `bounded loop edges in "${wf.id}": ${boundedEdges.map((e) => formatEdgeProgress(wf, e)).join(", ")}.`;
						return {
							ok: false,
							status: "error",
							message: `Refused: edge "${pair.from} -> ${pair.to}" carries no max bound; ${hint}`,
						};
					}
					matchedBounded.push(...pairBounded);
				}
			}
			const unitsInThisEntry = new Set<string>();
			for (const edge of matchedBounded) {
				const unit = budgetUnitOf(edge);
				if (unitsInThisEntry.has(unit)) continue;
				unitsInThisEntry.add(unit);
				const prev = planByUnit.get(unit);
				if (prev && edge.loopGroup && prev.delta !== delta) {
					return {
						ok: false,
						status: "error",
						message: `Refused: conflicting extendCycles deltas (${prev.delta} vs ${delta}) for shared loop group "${edge.loopGroup}".`,
					};
				}
				if (prev && edge.loopGroup) continue;
				const combined = (prev?.delta ?? 0) + delta;
				if (combined > MAX_LOOP_BOUND) {
					return {
						ok: false,
						status: "error",
						message: `Refused: extendCycles for "${edge.from} -> ${edge.to}" exceeds the single-call maximum of +${MAX_LOOP_BOUND}.`,
					};
				}
				planByUnit.set(unit, {
					edge,
					delta: combined,
					...(edge.loopGroup ? { loopGroup: edge.loopGroup } : {}),
				});
			}
		}
	} else {
		return {
			ok: false,
			status: "error",
			message: `Refused: extendCycles must be an integer 1..${MAX_LOOP_BOUND} or a map { "from -> to": 1..${MAX_LOOP_BOUND} }.`,
		};
	}

	const plan = [...planByUnit.values()];
	const retiredRuns = wf.retiredLoopRuns ?? 0;
	for (const { edge, delta } of plan) {
		const prog = effectiveEdgeProgress(wf, edge);
		const currentEff = prog.max!;
		const nextEff = currentEff + delta;
		if (nextEff > MAX_TOTAL_LOOP_RUNS || retiredRuns + nextEff > MAX_TOTAL_LOOP_RUNS) {
			const effectiveTotal = Math.max(nextEff, retiredRuns + nextEff);
			return {
				ok: false,
				status: "blocked",
				message: `Refused: extending "${edge.from} -> ${edge.to}" by +${delta} would reach ${effectiveTotal} total loop runs (hard per-round ceiling is ${MAX_TOTAL_LOOP_RUNS}). Stop to redesign or start round #${wf.round + 1} via create_wf({ wfId: "${wf.id}", ... }).`,
			};
		}
	}

	if (wf.status === "blocked") {
		const uncovered: string[] = [];
		for (const [nodeId, edges] of loopBlockedByNode.entries()) {
			for (const e of edges) {
				const prog = effectiveEdgeProgress(wf, e);
				const currentEff = prog.max!;
				const granted = planByUnit.get(budgetUnitOf(e))?.delta ?? 0;
				if (prog.runs >= currentEff + granted) {
					uncovered.push(`node "${nodeId}" (${formatEdgeProgress(wf, e)})`);
				}
			}
		}
		if (uncovered.length > 0) {
			return {
				ok: false,
				status: "blocked",
				message: `Refused: extendCycles leaves loop-blocked edge(s) still exhausted: ${uncovered.join(", ")}. Extend every exhausted edge together so the workflow can resume cleanly.`,
			};
		}
	}

	return { ok: true, plan };
}

function extractBlockedFailReason(node: GraphNodeRecord): string | undefined {
	if (node.gateResults?.length) {
		const summary = formatGateSummary(node.gateResults);
		const failed = node.gateResults.find((r) => !r.ok);
		if (failed?.errorSnippet) return `${summary}\n${failed.errorSnippet}`;
		if (summary) return summary;
	}
	if (node.outputSummary?.trim()) return node.outputSummary.trim();
	if (node.blockReason) {
		const idx = node.blockReason.indexOf("): ");
		if (idx >= 0) {
			const tail = node.blockReason.slice(idx + 3).trim();
			if (tail) return tail;
		}
	}
	return undefined;
}

function checkBossNodeUpdateGate(
	host: RuntimeHost,
	team: Team,
	wf: GraphWorkflowRecord,
	node: GraphNodeRecord,
	override: boolean,
): string | undefined {
	const liveTarget =
		(node.taskId ? host.assignedTasks.get(node.taskId)?.target : undefined) ??
		node.assignedMember ??
		node.target;
	const blocked = liveTarget ? checkBossDirectCommandGate(team, liveTarget, "update_wf", override) : undefined;
	if (blocked) return blocked;
	const targetPool =
		(node.target?.trim() ? resolvePoolInScope(team, node.target, wf.ownerDepartment) : undefined) ??
		(liveTarget?.trim().toLowerCase().startsWith("pool:") ? poolBy(team, liveTarget) : undefined);
	if (targetPool) {
		return checkBossDirectPoolGate(team, targetPool, "update_wf", override);
	}
	return undefined;
}

function applyNodeContractPatch(
	cur: GraphNodeRecord,
	params: BossUpdateWfParams | MemberUpdateWfParams,
	parsedWriteScope: WriteScopeEntry[] | undefined,
	now: number,
): void {
	if (params.title !== undefined) {
		if (params.title.trim()) cur.title = params.title.trim();
		else delete cur.title;
	}
	if (params.goal !== undefined) cur.goal = params.goal.trim();
	if (params.files !== undefined) cur.files = params.files;
	if (parsedWriteScope !== undefined) cur.writeScope = parsedWriteScope;
	if (params.context !== undefined) {
		if (params.context.trim()) cur.context = params.context.trim();
		else delete cur.context;
	}
	if (params.refs !== undefined) {
		const cleanedRefs = params.refs.map((r) => r.trim()).filter(Boolean);
		if (cleanedRefs.length > 0) cur.refs = cleanedRefs;
		else delete cur.refs;
	}
	cur.updatedAt = now;
}

interface ParsedUpdateWfTarget {
	raw: string;
	wfId: string;
	nodeId?: string;
}

function parseUpdateWfTargets(
	rawWfId: string | readonly string[],
	rawExplicitNodeId: string | undefined,
): { ok: true; targets: ParsedUpdateWfTarget[] } | { ok: false; message: string } {
	const explicitNodeId = rawExplicitNodeId?.trim() || undefined;
	const rawList: string[] = Array.isArray(rawWfId) ? [...rawWfId] : [rawWfId];
	if (Array.isArray(rawWfId) && rawList.length === 0) {
		return { ok: false, message: "update_wf wfId array must contain at least one non-empty wfId." };
	}

	const targets: ParsedUpdateWfTarget[] = [];
	const seenKeys = new Set<string>();
	const modesByWf = new Map<string, Set<"auto" | "explicit">>();

	for (const entry of rawList) {
		const trimmed = typeof entry === "string" ? entry.trim() : "";
		if (!trimmed) {
			return {
				ok: false,
				message: Array.isArray(rawWfId)
					? "Every wfId entry in update_wf must be a non-empty string."
					: "update_wf requires a non-empty wfId.",
			};
		}
		const parsed = parseWfNodeTarget(trimmed);
		const wfId = parsed?.wfId ?? trimmed;
		const inlineNodeId = parsed?.nodeId;
		if (inlineNodeId && explicitNodeId && inlineNodeId !== explicitNodeId) {
			return {
				ok: false,
				message: `Refused: target "${trimmed}" specifies node "${inlineNodeId}" which conflicts with nodeId="${explicitNodeId}".`,
			};
		}
		const effectiveNodeId = inlineNodeId ?? explicitNodeId;
		const dedupeKey = `${wfId}\0${effectiveNodeId ?? ""}`;
		if (seenKeys.has(dedupeKey)) {
			return { ok: false, message: `Refused: duplicate target "${trimmed}" in update_wf.` };
		}
		seenKeys.add(dedupeKey);

		const mode: "auto" | "explicit" = effectiveNodeId ? "explicit" : "auto";
		let modes = modesByWf.get(wfId);
		if (!modes) {
			modes = new Set();
			modesByWf.set(wfId, modes);
		}
		modes.add(mode);
		if (modes.size > 1) {
			return {
				ok: false,
				message: `Refused: ambiguous targets for workflow "${wfId}" (cannot mix implicit wfId with explicit node target).`,
			};
		}

		targets.push({
			raw: trimmed,
			wfId,
			...(effectiveNodeId ? { nodeId: effectiveNodeId } : {}),
		});
	}
	return { ok: true, targets };
}

type SingleUpdateWfParams = Omit<BossUpdateWfParams | MemberUpdateWfParams, "wfId"> & {
	wfId: string;
	overrideManager?: boolean;
};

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

export interface InFlightGraphTransitionPlan {
	mergedNodes: Record<string, GraphNodeRecord>;
	nextEdgeStates: Record<string, GraphEdgeState>;
	nextLoopGroupStates?: Record<string, GraphLoopGroupState>;
	nextRetiredLoopRuns?: number;
	nextPendingLoopReentries?: Record<string, GraphPendingLoopReentry>;
	addedEdges: string[];
	removedEdges: string[];
	hasStructuralDiff: boolean;
}

export function planInFlightGraphTransition(
	liveWf: GraphWorkflowRecord,
	compiled: CompiledComponent,
	touched: {
		addedNodes: readonly string[];
		updatedNodes: readonly string[];
		removedNodes: readonly string[];
	},
): { ok: true; plan: InFlightGraphTransitionPlan } | { ok: false; status: "blocked" | "error"; message: string } {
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
		if (cur.state !== "waiting") {
			return {
				ok: false,
				status: "blocked",
				message: `Refused: cannot modify node "${id}" in graph edit because its live state is "${cur.state}" (completed/blocked nodes are immutable; use single-node update_wf({ wfId: "${liveWf.id}", nodeId: "${id}", ... }) for running nodes).`,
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
	for (const [key, { edge, state }] of oldEdgeByKey) {
		if (!newEdgeByKey.has(key)) {
			removedEdges.push(formatGraphEdgeLabel(edge));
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
			mergedNodes[id] = { ...compiled.nodes[id]! };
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
	if (params.title !== undefined) forbiddenMixed.push("title");
	if (params.goal !== undefined) forbiddenMixed.push("goal");
	if (params.files !== undefined) forbiddenMixed.push("files");
	if (params.writeScope !== undefined) forbiddenMixed.push("writeScope");
	if (params.context !== undefined) forbiddenMixed.push("context");
	if (params.refs !== undefined) forbiddenMixed.push("refs");
	if (params.extendCycles !== undefined) forbiddenMixed.push("extendCycles");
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
			message: "The team is paused; call resume (or /steward resume) before editing a running workflow graph.",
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
	if (wf.status !== "running") {
		return {
			ok: false,
			status: "blocked",
			wfId: cleanId,
			message: `Refused: workflow "${cleanId}" is "${wf.status}" (not running). To reshape a returned/blocked workflow for round #${wf.round + 1}, call create_wf({ wfId: "${cleanId}", ... }).`,
		};
	}

	// Build merged static node inputs: untouched nodes keep their original static definitions;
	// touched nodes (added / updated waiting nodes) are validated & canonicalized in-scope.
	const baseDef = cloneLiveWorkflowDefinitionNodes(wf);
	const mergedNodeInputs: Record<string, GraphNodeInput> = Object.create(null);
	for (const [nid, def] of Object.entries(baseDef.nodes)) {
		mergedNodeInputs[nid] = { ...def };
	}
	const addedNodes: string[] = [];
	const updatedNodes: string[] = [];
	const removedNodes: string[] = [];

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
			if (patch === null) {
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
			if (existing) {
				if (existing.state !== "waiting") {
					return {
						ok: false,
						status: "blocked",
						wfId: cleanId,
						message: `Refused: cannot modify node "${id}" in graph edit because its state is "${existing.state}" (completed/blocked nodes are immutable; use single-node update_wf({ wfId: "${cleanId}", nodeId: "${id}", ... }) for running nodes).`,
					};
				}
				// Only a kind switch replaces the whole node definition: run↔agent cannot be partially merged.
				// A join-only patch (`{ join, cancelRest?, onFail? }`) on an existing waiting agent/run node is a
				// partial update that must keep its target/goal/run (a brand-new join-only node still compiles as a
				// pure 0-token join in the add branch below, matching partial-patch rework via mergePartialWorkflowNodes).
				const switchesKind =
					(patch.run !== undefined && existing.kind !== "run") ||
					(patch.target !== undefined && existing.kind !== "agent");
				if (switchesKind) {
					mergedNodeInputs[id] = { ...(patch as GraphNodeInput) };
				} else {
					const mergedSingle = mergePartialWorkflowNodes(
						{ [id]: baseDef.nodes[id]! },
						{ [id]: patch as GraphNodeInput },
					);
					mergedNodeInputs[id] = mergedSingle[id]!;
				}
				updatedNodes.push(id);
			} else {
				mergedNodeInputs[id] = { ...(patch as GraphNodeInput) };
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
	const touchedInputs: Record<string, GraphNodeInput> = Object.create(null);
	for (const id of touchedIds) touchedInputs[id] = mergedNodeInputs[id]!;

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
		return { ok: false, status: "error", wfId: cleanId, message: `Refused: ${(error as Error).message}` };
	}

	// Enforce run-node execution guards & worktree isolation red lines on newly added/modified nodes.
	const touchedCompiledNodes: Record<string, GraphNodeRecord> = Object.create(null);
	for (const id of touchedIds) touchedCompiledNodes[id] = compiled.nodes[id]!;
	const runGuard = validateNonBossRunNodes(
		host,
		wf.owner,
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

	const touchedInfo = { addedNodes, updatedNodes, removedNodes };
	const prePlan = planInFlightGraphTransition(wf, compiled, touchedInfo);
	if (!prePlan.ok) {
		return { ok: false, status: prePlan.status, wfId: cleanId, message: prePlan.message };
	}
	if (!prePlan.plan.hasStructuralDiff) {
		return {
			ok: true,
			wfId: cleanId,
			message: `No topology changes on ${cleanId} (v${wf.topologyVersion ?? 1}).`,
		};
	}

	const nextVersion = (wf.topologyVersion ?? 1) + 1;
	const diffSummary = summarizeTopologyDiff({
		...touchedInfo,
		addedEdges: prePlan.plan.addedEdges,
		removedEdges: prePlan.plan.removedEdges,
	});

	if (params.preview === true) {
		const previewWf: GraphWorkflowRecord = {
			...wf,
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
		];
		return {
			ok: true,
			wfId: cleanId,
			message: `[PREVIEW] ${cleanId} topology v${nextVersion} (${diffSummary}) · Side effects: none\n${summaryLines.join("\n")}\n${renderGraph(host, previewWf)}`,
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
		if (!liveWf || liveWf.status !== "running") {
			return {
				ok: false as const,
				status: "blocked" as const,
				message: `Workflow "${cleanId}" changed state concurrently; refresh with get_wf.`,
			};
		}
		const livePlan = planInFlightGraphTransition(liveWf, compiled, touchedInfo);
		if (!livePlan.ok) return livePlan;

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
		liveWf.topologyVersion = ver;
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

	const fxOut = await executeEffects(host, hooks, cleanId, fx, {
		inline: true,
		actor,
		...(options?.actorGeneration !== undefined ? { actorGeneration: options.actorGeneration } : {}),
	});
	const afterSnap = ownWorkflow(readWorkflowLedgerStrict(host.paths), cleanId);
	const header = `Patched ${cleanId} topology (v${casResult.version}: ${casResult.summary}):`;
	const body = afterSnap ? renderGraph(host, afterSnap) : "";
	return {
		ok: true,
		wfId: cleanId,
		...(fxOut.warnings.length ? { warnings: fxOut.warnings } : {}),
		...(fxOut.parallelNotes.length ? { parallelNotes: fxOut.parallelNotes } : {}),
		message: [header, body, ...fxOut.notes].filter(Boolean).join("\n"),
	};
}

/** Unified `update_wf`: amend running workflow node(s) (or Boss root) in-flight, edit future graph topology, or extend bounded loop budgets (auto-resuming loop-blocked workflows). */
export async function updateWfForHost(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	actor: string,
	params: BossUpdateWfParams | MemberUpdateWfParams,
	options?: { actorGeneration?: number },
): Promise<UpdateWfResult> {
	const parsedTargets = parseUpdateWfTargets(params.wfId, params.nodeId);
	if (!parsedTargets.ok) {
		return { ok: false, status: "error", message: parsedTargets.message };
	}
	const { targets } = parsedTargets;

	const hasGraphEdit =
		params.nodes !== undefined ||
		params.edges !== undefined ||
		params.addEdges !== undefined ||
		params.removeEdges !== undefined ||
		params.output !== undefined ||
		params.preview === true;

	if (hasGraphEdit) {
		if (targets.length !== 1 || targets[0]!.nodeId !== undefined) {
			return {
				ok: false,
				status: "error",
				message: "Refused: in-flight graph edits (nodes/edges/output/preview) require a single whole wfId (not an array or wfId/nodeId).",
			};
		}
		return applyInFlightGraphPatchForHost(
			host,
			hooks,
			actor,
			{
				...params,
				wfId: targets[0]!.wfId,
			},
			options,
		);
	}

	if (targets.length === 1) {
		const single = targets[0]!;
		return updateSingleWfForHost(
			host,
			hooks,
			actor,
			{
				...params,
				wfId: single.wfId,
				...(single.nodeId ? { nodeId: single.nodeId } : {}),
			},
			options,
		);
	}

	// Fast-fail shared input & actor checks before running the batch loop.
	const initialTeam = host.reload();
	const initialScope = resolveActorScope(initialTeam, actor);
	if (!initialScope.ok) return { ok: false, status: "blocked", message: initialScope.message };
	const initialStale = staleWorkflowActor(host, actor, options?.actorGeneration);
	if (initialStale) return { ok: false, status: "blocked", message: initialStale };

	let parsedWriteScope: WriteScopeEntry[] | undefined;
	try {
		parsedWriteScope = parseWriteScopeShorthand(params.writeScope);
	} catch (error) {
		return { ok: false, status: "error", message: `update_wf failed: ${(error as Error).message}` };
	}
	if (params.goal !== undefined && !params.goal.trim()) {
		return { ok: false, status: "error", message: "update_wf goal must be a non-empty string." };
	}

	let renderedRefsBlock: string | undefined;
	if (params.refs !== undefined) {
		const cleanedRefs = params.refs.map((r) => r.trim()).filter(Boolean);
		if (cleanedRefs.length > 0) {
			const refRole = actor === "boss" ? "boss" : findMember(initialTeam, actor)?.role;
			const refScope = computeActorReadScope(initialTeam, actor, refRole);
			const checked = resolveWorkflowRefsBlock({
				refs: cleanedRefs,
				liveWorkflows: readWorkflowLedgerStrict(host.paths).workflows,
				wfHistoryMap: buildWfHistoryMap(host),
				canViewLiveWorkflow: (targetWf) => refScope.canViewWorkflow(targetWf),
				canViewArchivedWorkflow: (targetHist) => refScope.canViewArchivedWorkflow(targetHist),
				codenameOf: (m) => host.codenameOf(m),
				projectRoot: host.paths.projectRoot,
				membersDir: host.paths.members,
			});
			if (!checked.ok) {
				return { ok: false, status: "error", message: `Refused: ${checked.error}` };
			}
			renderedRefsBlock = checked.block;
		}
	}

	const results: UpdateWfItemResult[] = [];
	const warningsSet = new Set<string>();
	const parallelNotesSet = new Set<string>();

	for (const target of targets) {
		const itemRes = await updateSingleWfForHost(
			host,
			hooks,
			actor,
			{
				...params,
				wfId: target.wfId,
				...(target.nodeId ? { nodeId: target.nodeId } : {}),
			},
			options,
			{
				parsedWriteScope,
				renderedRefsBlock,
				refsAlreadyValidated: true,
			},
		);
		results.push({
			wfId: target.wfId,
			...(itemRes.nodeId ?? target.nodeId ? { nodeId: itemRes.nodeId ?? target.nodeId } : {}),
			...(itemRes.taskId ? { taskId: itemRes.taskId } : {}),
			...(itemRes.target ? { target: itemRes.target } : {}),
			...(itemRes.codename ? { codename: itemRes.codename } : {}),
			ok: itemRes.ok,
			...(itemRes.status ? { status: itemRes.status } : {}),
			...(itemRes.code ? { code: itemRes.code } : {}),
			message: itemRes.message,
		});
		for (const w of itemRes.warnings ?? []) warningsSet.add(w);
		for (const p of itemRes.parallelNotes ?? []) parallelNotesSet.add(p);
	}

	const succeeded = results.filter((r) => r.ok).length;
	const failed = results.length - succeeded;
	const failedItems = results.filter((r) => !r.ok);
	const batchStatus: "blocked" | "error" | undefined =
		failed === 0
			? undefined
			: failedItems.every((r) => r.status === "blocked")
				? "blocked"
				: "error";
	const batchCode: "PAUSED" | undefined = failedItems.some((r) => r.code === "PAUSED") ? "PAUSED" : undefined;
	const lines = results.map((r) => {
		const label = r.nodeId ? `${r.wfId}/${r.nodeId}` : r.wfId;
		return `- ${label}: ${r.ok ? "ok" : "FAILED"} — ${r.message}`;
	});
	const message = `update_wf: ${succeeded}/${results.length} succeeded${failed > 0 ? `, ${failed} failed` : ""}:\n${lines.join("\n")}`;

	return {
		ok: failed === 0,
		...(batchStatus ? { status: batchStatus } : {}),
		...(batchCode ? { code: batchCode } : {}),
		...(warningsSet.size > 0 ? { warnings: [...warningsSet] } : {}),
		...(parallelNotesSet.size > 0 ? { parallelNotes: [...parallelNotesSet] } : {}),
		results,
		succeeded,
		failed,
		message,
	};
}

async function updateSingleWfForHost(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	actor: string,
	params: SingleUpdateWfParams,
	options?: { actorGeneration?: number },
	precomputed?: {
		parsedWriteScope?: WriteScopeEntry[];
		renderedRefsBlock?: string;
		refsAlreadyValidated?: boolean;
	},
): Promise<UpdateWfResult> {
	const team = host.reload();
	const scope = resolveActorScope(team, actor);
	if (!scope.ok) return { ok: false, status: "blocked", message: scope.message };
	const staleActor = staleWorkflowActor(host, actor, options?.actorGeneration);
	if (staleActor) return { ok: false, status: "blocked", message: staleActor };
	host.reloadAssignedTasks();

	const cleanId = params.wfId.trim();
	if (!cleanId) return { ok: false, status: "error", message: "update_wf requires a non-empty wfId." };

	let parsedWriteScope: WriteScopeEntry[] | undefined;
	if (precomputed) {
		parsedWriteScope = precomputed.parsedWriteScope;
	} else {
		try {
			parsedWriteScope = parseWriteScopeShorthand(params.writeScope);
		} catch (error) {
			return { ok: false, status: "error", message: `update_wf failed: ${(error as Error).message}` };
		}
	}
	if (params.goal !== undefined && !params.goal.trim()) {
		return { ok: false, status: "error", message: "update_wf goal must be a non-empty string." };
	}

	const hasContractPatch =
		params.title !== undefined ||
		params.goal !== undefined ||
		params.files !== undefined ||
		parsedWriteScope !== undefined ||
		params.context !== undefined ||
		params.refs !== undefined;
	const hasExtendCycles = params.extendCycles !== undefined;
	const hasTargetRebind = params.target !== undefined;
	if (!hasTargetRebind && (params.effective !== undefined || params.handoffNote !== undefined)) {
		return {
			ok: false,
			status: "error",
			wfId: cleanId,
			message: 'Refused: "effective" and "handoffNote" require "target" to rebind a workflow node.',
		};
	}
	if (hasTargetRebind && !params.target!.trim()) {
		return { ok: false, status: "error", wfId: cleanId, message: "Refused: update_wf target must be a non-empty string." };
	}
	let renderedRefsBlock: string | undefined = precomputed?.renderedRefsBlock;
	if (!precomputed?.refsAlreadyValidated && params.refs !== undefined) {
		const cleanedRefs = params.refs.map((r) => r.trim()).filter(Boolean);
		if (cleanedRefs.length > 0) {
			const refRole = actor === "boss" ? "boss" : findMember(team, actor)?.role;
			const refScope = computeActorReadScope(team, actor, refRole);
			const checked = resolveWorkflowRefsBlock({
				refs: cleanedRefs,
				liveWorkflows: readWorkflowLedgerStrict(host.paths).workflows,
				wfHistoryMap: buildWfHistoryMap(host),
				canViewLiveWorkflow: (targetWf) => refScope.canViewWorkflow(targetWf),
				canViewArchivedWorkflow: (targetHist) => refScope.canViewArchivedWorkflow(targetHist),
				codenameOf: (m) => host.codenameOf(m),
				projectRoot: host.paths.projectRoot,
				membersDir: host.paths.members,
			});
			if (!checked.ok) {
				return { ok: false, status: "error", wfId: cleanId, message: `Refused: ${checked.error}` };
			}
			renderedRefsBlock = checked.block;
		}
	}
	const patch: TaskPatchInput = {
		...(params.title !== undefined ? { title: params.title } : {}),
		...(params.goal !== undefined ? { goal: params.goal } : {}),
		...(params.files !== undefined ? { files: params.files } : {}),
		...(parsedWriteScope !== undefined ? { writeScope: parsedWriteScope } : {}),
		...(params.context !== undefined ? { context: params.context } : {}),
	};

	// 1) Boss root task in tasks.json
	const rootRow = host.assignedTasks.get(cleanId);
	if (rootRow && rootRow.target === "boss") {
		if (actor !== "boss") {
			return { ok: false, status: "blocked", message: "Refused: only boss can update the boss root workflow." };
		}
		if (hasExtendCycles || hasTargetRebind || params.refs !== undefined) {
			return {
				ok: false,
				status: "error",
				message: "Refused: target, extendCycles, and refs only apply to workflow graph nodes, not the boss root objective.",
			};
		}
		const updated = await hooks.updateTask("boss", cleanId, patch, options?.actorGeneration);
		if (!updated.ok) return { ok: false, status: updated.status ?? "error", message: updated.message };
		return {
			ok: true,
			wfId: cleanId,
			taskId: cleanId,
			target: "boss",
			codename: "boss",
			message: updated.message,
		};
	}

	// 2) Live workflow in workflows.json
	const wf = ownWorkflow(readWorkflowLedgerStrict(host.paths), cleanId);
	if (!wf) {
		return { ok: false, status: "error", message: `${WF_NOT_FOUND_PREFIX} "${cleanId}".` };
	}
	const actorReadScope = computeActorReadScope(team, actor, actor === "boss" ? "boss" : findMember(team, actor)?.role);
	if (!actorReadScope.canOwnWorkflow(wf)) {
		return { ok: false, status: "blocked", message: `Refused: workflow "${cleanId}" belongs to ${wf.owner}.` };
	}

	if (wf.status !== "running" && wf.status !== "blocked") {
		return {
			ok: false,
			status: "blocked",
			message: `Refused: workflow "${cleanId}" is "${wf.status}" (not running). To start rework round #${wf.round + 1} on this workflow, call create_wf({ wfId: "${cleanId}", ... }).`,
		};
	}

	const override = actor === "boss" && (params as BossUpdateWfParams).overrideManager === true;
	const explicitNodeId = params.nodeId?.trim() || undefined;

	// Execution-binding rebind (`target` + `effective: "handoff" | "next_attempt" | "now"`):
	// decouples who executes a node from the node's work contract and workflow topology, supporting
	// waiting, running, done, failed, and blocked nodes (including member-failure recovery and atomic
	// combined `target` + `extendCycles` unlocks).
	if (hasTargetRebind) {
		return rebindWorkflowNodeForHost(host, hooks, {
			actor,
			team,
			wf,
			params,
			override,
			explicitNodeId,
			hasContractPatch,
			parsedWriteScope,
			options,
		});
	}

	const loopBlockedByNode = new Map<string, GraphEdge[]>();
	if (wf.status === "blocked") {
		if (!hasExtendCycles) {
			return {
				ok: false,
				status: "blocked",
				message: `Refused: workflow "${cleanId}" is "blocked" (not running). Pass extendCycles to resume a loop-blocked workflow, or call create_wf({ wfId: "${cleanId}", ... }) to start rework round #${wf.round + 1}.`,
			};
		}
		if (host.isPaused) {
			return {
				ok: false,
				status: "blocked",
				code: "PAUSED",
				wfId: cleanId,
				message: "The team is paused; call resume (or /steward resume) before resuming a loop-blocked workflow.",
			};
		}
		const blockedNodes = wf.nodeOrder
			.map((id) => ownNode(wf, id))
			.filter((n): n is GraphNodeRecord => Boolean(n && n.state === "blocked"));
		if (blockedNodes.length === 0) {
			return {
				ok: false,
				status: "blocked",
				message: `Refused: workflow "${cleanId}" is blocked with no resumable loop-blocked node; start rework round #${wf.round + 1} via create_wf({ wfId: "${cleanId}", ... }).`,
			};
		}
		for (const bn of blockedNodes) {
			const edges = loopBlockedEdgesOfNode(wf, bn);
			if (edges.length === 0) {
				return {
					ok: false,
					status: "blocked",
					message: `Refused: workflow "${cleanId}" is blocked on node "${bn.id}" by a non-loop failure (${bn.blockReason ?? "unknown"}); extendCycles can only resume loop-limit blocks. Call create_wf({ wfId: "${cleanId}", ... }) or finish_wf({ wfId: "${cleanId}", outcome: "cancelled" }).`,
				};
			}
			loopBlockedByNode.set(bn.id, edges);
		}
	}

	let extendPlan: ExtendEdgeEntry[] | undefined;
	if (hasExtendCycles) {
		const resolved = resolveExtendCyclesPlan(wf, params.extendCycles!, loopBlockedByNode);
		if (!resolved.ok) return { ok: false, status: resolved.status, wfId: cleanId, message: resolved.message };
		extendPlan = resolved.plan;
	}

	// 2a) Loop-blocked workflow unlock (`blocked -> running`) with optional atomic node contract patch
	if (wf.status === "blocked" && extendPlan) {
		let targetNode: GraphNodeRecord | undefined;
		if (explicitNodeId || hasContractPatch) {
			if (explicitNodeId) {
				targetNode = ownNode(wf, explicitNodeId);
				if (!targetNode) {
					return { ok: false, status: "error", message: `Node "${explicitNodeId}" not found in workflow "${cleanId}".` };
				}
				if (targetNode.kind !== "agent") {
					return {
						ok: false,
						status: "blocked",
						message: `Node "${targetNode.id}" in workflow "${cleanId}" is a "${targetNode.kind}" node (only agent nodes accept contract fields via update_wf).`,
					};
				}
			} else {
				const uniqueTargets = [
					...new Set(
						extendPlan
							.map((entry) => ownNode(wf, entry.edge.to))
							.filter((n): n is GraphNodeRecord => Boolean(n && n.kind === "agent"))
							.map((n) => n.id),
					),
				];
				if (uniqueTargets.length === 1) {
					targetNode = ownNode(wf, uniqueTargets[0]!);
				} else {
					return {
						ok: false,
						status: "error",
						message: `Workflow "${cleanId}" has ${uniqueTargets.length} unlocked agent loop target(s) (${uniqueTargets.join(", ") || "none"}); specify nodeId to apply contract amendments alongside extendCycles.`,
					};
				}
			}
		}

		if (targetNode && params.refs !== undefined && params.refs.some((r) => r.trim()) && targetNode.independent === true) {
			return {
				ok: false,
				status: "blocked",
				wfId: cleanId,
				nodeId: targetNode.id,
				message: `Refused: node "${targetNode.id}" is an independent clean-room node and cannot attach refs.`,
			};
		}

		if (actor === "boss") {
			const gateNodes = new Map<string, GraphNodeRecord>();
			if (targetNode) gateNodes.set(targetNode.id, targetNode);
			for (const entry of extendPlan) {
				const dest = ownNode(wf, entry.edge.to);
				if (dest && dest.kind === "agent") gateNodes.set(dest.id, dest);
			}
			for (const gn of gateNodes.values()) {
				const blocked = checkBossNodeUpdateGate(host, team, wf, gn, override);
				if (blocked) return { ok: false, status: "blocked", message: blocked };
			}
		}

		const now = Date.now();
		const wfHistoryMap = buildWfHistoryMap(host);
		const taskHistoryMap = buildTaskHistoryMap(host);
		const fx = newEffects();
		const unlockResult = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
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
			if (!liveWf || liveWf.status !== "blocked") {
				return {
					ok: false as const,
					status: "blocked" as const,
					message: `Workflow "${cleanId}" changed state concurrently; refresh with get_wf.`,
				};
			}
			const liveBlockedNodes = liveWf.nodeOrder
				.map((id) => ownNode(liveWf, id))
				.filter((n): n is GraphNodeRecord => Boolean(n && n.state === "blocked"));
			if (liveBlockedNodes.length === 0) {
				return {
					ok: false as const,
					status: "blocked" as const,
					message: `Workflow "${cleanId}" has no blocked node left to resume; refresh with get_wf.`,
				};
			}
			const liveLoopBlocked = new Map<string, GraphEdge[]>();
			for (const bn of liveBlockedNodes) {
				const edges = loopBlockedEdgesOfNode(liveWf, bn);
				if (edges.length === 0) {
					return {
						ok: false as const,
						status: "blocked" as const,
						message: `Refused: node "${bn.id}" is blocked by a non-loop failure (${bn.blockReason ?? "unknown"}).`,
					};
				}
				liveLoopBlocked.set(bn.id, edges);
			}
			const rechecked = resolveExtendCyclesPlan(liveWf, params.extendCycles!, liveLoopBlocked);
			if (!rechecked.ok) return rechecked;

			const extendedSummaries: string[] = [];
			for (const { edge, delta, loopGroup } of rechecked.plan) {
				if (loopGroup) {
					const gst = loopGroupState(liveWf, loopGroup);
					gst.extraMax = (gst.extraMax ?? 0) + delta;
					const prog = effectiveEdgeProgress(liveWf, edge);
					extendedSummaries.push(`${edge.from} -> ${edge.to} [group=${loopGroup}]: ${prog.runs}/${prog.max} (+${delta})`);
				} else {
					const st = edgeState(liveWf, edge);
					st.extraMax = (st.extraMax ?? 0) + delta;
					extendedSummaries.push(`${edge.from} -> ${edge.to}: ${st.runs}/${effectiveEdgeMax(edge, st)} (+${delta})`);
				}
			}

			if (targetNode && hasContractPatch) {
				const cur = ownNode(liveWf, targetNode.id);
				if (!cur || cur.kind !== "agent") {
					return {
						ok: false as const,
						status: "blocked" as const,
						message: `Node "${targetNode.id}" disappeared while updating workflow "${cleanId}".`,
					};
				}
				applyNodeContractPatch(cur, params, parsedWriteScope, now);
			}

			const ctx = createTransitionCtx(host, ledger, wfHistoryMap, taskHistoryMap, now);
			for (const bn of liveBlockedNodes) {
				if (bn.state !== "blocked") continue;
				const failReason = extractBlockedFailReason(bn);
				bn.state = bn.verdict === "fail" ? "failed" : bn.verdict === "pass" ? "passed" : "done";
				delete bn.blockReason;
				delete bn.blockedLoopEdges;
				bn.updatedAt = now;
				routeCompletion(ctx, liveWf, bn, fx, failReason);
			}

			const unblockedForwardTargets = new Set<string>();
			for (const { edge } of rechecked.plan) {
				if (!edge.back) unblockedForwardTargets.add(edge.to);
			}

			liveWf.status = "running";
			delete liveWf.enteredSettlementAt;
			liveWf.updatedAt = now;
			advanceInLock(
				ctx,
				liveWf,
				fx,
				false,
				unblockedForwardTargets.size > 0 ? { unfreezeNodeIds: unblockedForwardTargets } : undefined,
			);
			markDirty();
			return { ok: true as const, extendedSummaries };
		});

		if (!unlockResult.ok) {
			return { ok: false, status: unlockResult.status, wfId: cleanId, message: unlockResult.message };
		}

		evictStaleWorkflowNotifications(host, wf);
		const unlockedSnap = ownWorkflow(readWorkflowLedgerStrict(host.paths), cleanId);
		if (unlockedSnap) clearAutoReleasePendingForWorkflow(host, unlockedSnap);

		const fxOut = await executeEffects(host, hooks, cleanId, fx, {
			inline: true,
			actor,
			...(options?.actorGeneration !== undefined ? { actorGeneration: options.actorGeneration } : {}),
		});
		const afterSnap = ownWorkflow(readWorkflowLedgerStrict(host.paths), cleanId);
		const patchTag = targetNode && hasContractPatch ? ` · amended node "${targetNode.id}"` : "";
		const header = `Resumed ${cleanId} (extended ${unlockResult.extendedSummaries.join(", ")}${patchTag}):`;
		const body = afterSnap ? renderGraph(host, afterSnap, afterSnap.isSingleShortcut === true) : "";
		return {
			ok: true,
			wfId: cleanId,
			...(targetNode ? { nodeId: targetNode.id } : {}),
			...(fxOut.warnings.length ? { warnings: fxOut.warnings } : {}),
			...(fxOut.parallelNotes.length ? { parallelNotes: fxOut.parallelNotes } : {}),
			message: [header, body, ...fxOut.notes].filter(Boolean).join("\n"),
		};
	}

	// 2b) Running workflow: pure `extendCycles` (no nodeId and no contract patch)
	if (extendPlan && !explicitNodeId && !hasContractPatch) {
		if (actor === "boss") {
			for (const entry of extendPlan) {
				const dest = ownNode(wf, entry.edge.to);
				if (dest && dest.kind === "agent") {
					const blocked = checkBossNodeUpdateGate(host, team, wf, dest, override);
					if (blocked) return { ok: false, status: "blocked", message: blocked };
				}
			}
		}
		const extResult = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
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
			if (!liveWf || liveWf.status !== "running") {
				return {
					ok: false as const,
					status: "blocked" as const,
					message: `Workflow "${cleanId}" changed state concurrently; refresh with get_wf.`,
				};
			}
			const rechecked = resolveExtendCyclesPlan(liveWf, params.extendCycles!, new Map());
			if (!rechecked.ok) return rechecked;
			const summaries: string[] = [];
			for (const { edge, delta, loopGroup } of rechecked.plan) {
				if (loopGroup) {
					const gst = loopGroupState(liveWf, loopGroup);
					gst.extraMax = (gst.extraMax ?? 0) + delta;
					const prog = effectiveEdgeProgress(liveWf, edge);
					summaries.push(`${edge.from} -> ${edge.to} [group=${loopGroup}]: ${prog.runs}/${prog.max} (+${delta})`);
				} else {
					const st = edgeState(liveWf, edge);
					st.extraMax = (st.extraMax ?? 0) + delta;
					summaries.push(`${edge.from} -> ${edge.to}: ${st.runs}/${effectiveEdgeMax(edge, st)} (+${delta})`);
				}
			}
			liveWf.updatedAt = Date.now();
			markDirty();
			return { ok: true as const, summaries };
		});
		if (!extResult.ok) {
			return { ok: false, status: extResult.status, wfId: cleanId, message: extResult.message };
		}
		return {
			ok: true,
			wfId: cleanId,
			message: `Extended loop budget on ${cleanId}: ${extResult.summaries.join(", ")}.`,
		};
	}

	// 2c) Running workflow: node contract patch (with optional concurrent `extendCycles`)
	const runningAgents = wf.nodeOrder
		.map((id) => ownNode(wf, id))
		.filter((n): n is GraphNodeRecord => Boolean(n && n.kind === "agent" && n.state === "running" && n.taskId));
	const targetNode = explicitNodeId
		? ownNode(wf, explicitNodeId)
		: runningAgents.length === 1
			? runningAgents[0]
			: extendPlan && runningAgents.length === 0
				? (() => {
						const uniqueTargets = [
							...new Set(
								extendPlan
									.map((entry) => ownNode(wf, entry.edge.to))
									.filter((n): n is GraphNodeRecord => Boolean(n && n.kind === "agent"))
									.map((n) => n.id),
							),
						];
						return uniqueTargets.length === 1 ? ownNode(wf, uniqueTargets[0]!) : undefined;
					})()
				: undefined;

	if (!targetNode) {
		if (explicitNodeId) {
			return { ok: false, status: "error", message: `Node "${explicitNodeId}" not found in workflow "${cleanId}".` };
		}
		if (runningAgents.length === 0) {
			return {
				ok: false,
				status: "blocked",
				message: `Workflow "${cleanId}" has no running agent node to amend right now.`,
			};
		}
		return {
			ok: false,
			status: "error",
			message: `Workflow "${cleanId}" has multiple running agent nodes (${runningAgents.map((n) => n.id).join(", ")}); specify nodeId.`,
		};
	}
	if (targetNode.kind !== "agent") {
		return {
			ok: false,
			status: "blocked",
			message: `Node "${targetNode.id}" in workflow "${cleanId}" is "${targetNode.state}" (only running agent nodes can be amended via update_wf).`,
		};
	}
	const isRunningAgent = targetNode.state === "running" && Boolean(targetNode.taskId);
	if (!isRunningAgent && !extendPlan) {
		return {
			ok: false,
			status: "blocked",
			message: `Node "${targetNode.id}" in workflow "${cleanId}" is "${targetNode.state}" (only running agent nodes can be amended via update_wf).`,
		};
	}
	if (params.refs !== undefined && params.refs.some((r) => r.trim()) && targetNode.independent === true) {
		return {
			ok: false,
			status: "blocked",
			wfId: cleanId,
			nodeId: targetNode.id,
			message: `Refused: node "${targetNode.id}" is an independent clean-room node and cannot attach refs.`,
		};
	}
	if (actor === "boss") {
		const blocked = checkBossNodeUpdateGate(host, team, wf, targetNode, override);
		if (blocked) return { ok: false, status: "blocked", message: blocked };
		if (extendPlan) {
			for (const entry of extendPlan) {
				const dest = ownNode(wf, entry.edge.to);
				if (dest && dest.kind === "agent" && dest.id !== targetNode.id) {
					const destBlocked = checkBossNodeUpdateGate(host, team, wf, dest, override);
					if (destBlocked) return { ok: false, status: "blocked", message: destBlocked };
				}
			}
		}
	}

	// Non-running agent node pre-patch alongside `extendCycles` (takes effect on its next loop activation)
	if (!isRunningAgent && extendPlan) {
		const now = Date.now();
		const prePatch = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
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
			if (!liveWf || liveWf.status !== "running") {
				return {
					ok: false as const,
					status: "blocked" as const,
					message: `Workflow "${cleanId}" changed state concurrently; refresh with get_wf.`,
				};
			}
			const cur = ownNode(liveWf, targetNode.id);
			if (!cur || cur.kind !== "agent") {
				return {
					ok: false as const,
					status: "blocked" as const,
					message: `Node "${targetNode.id}" disappeared while updating workflow "${cleanId}".`,
				};
			}
			const rechecked = resolveExtendCyclesPlan(liveWf, params.extendCycles!, new Map());
			if (!rechecked.ok) return rechecked;
			const summaries: string[] = [];
			for (const { edge, delta, loopGroup } of rechecked.plan) {
				if (loopGroup) {
					const gst = loopGroupState(liveWf, loopGroup);
					gst.extraMax = (gst.extraMax ?? 0) + delta;
					const prog = effectiveEdgeProgress(liveWf, edge);
					summaries.push(`${edge.from} -> ${edge.to} [group=${loopGroup}]: ${prog.runs}/${prog.max} (+${delta})`);
				} else {
					const st = edgeState(liveWf, edge);
					st.extraMax = (st.extraMax ?? 0) + delta;
					summaries.push(`${edge.from} -> ${edge.to}: ${st.runs}/${effectiveEdgeMax(edge, st)} (+${delta})`);
				}
			}
			if (hasContractPatch) applyNodeContractPatch(cur, params, parsedWriteScope, now);
			liveWf.updatedAt = now;
			markDirty();
			return { ok: true as const, summaries };
		});
		if (!prePatch.ok) {
			return { ok: false, status: prePatch.status, wfId: cleanId, nodeId: targetNode.id, message: prePatch.message };
		}
		return {
			ok: true,
			wfId: cleanId,
			nodeId: targetNode.id,
			message: `Updated ${cleanId} (node "${targetNode.id}" queued for next activation; extended ${prePatch.summaries.join(", ")}).`,
		};
	}

	const targetTaskId = targetNode.taskId!;
	const taskPatch: TaskPatchInput =
		renderedRefsBlock !== undefined
			? {
					...patch,
					context: [renderedRefsBlock, params.context !== undefined ? params.context : targetNode.context ?? ""]
						.map((s) => s.trim())
						.filter(Boolean)
						.join("\n\n"),
				}
			: patch;
	const res = await hooks.updateTask(actor, targetTaskId, taskPatch, options?.actorGeneration);
	if (!res.ok) return { ok: false, status: res.status ?? "error", message: res.message };

	// Mirror updated fields (and any concurrent `extendCycles`) onto the workflow node record, unless the node settled or was rebuilt during the await;
	// a same-name rehire during the await also refuses the mirror, so a stale session cannot mutate the rehired generation's workflow.
	let mirrorStale: string | undefined;
	let extendedSummaries: string[] = [];
	const mirrored = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		if (options?.actorGeneration !== undefined) {
			const liveGeneration = verifyActorGeneration(host.reload(), actor, options.actorGeneration);
			if (!liveGeneration.ok) {
				mirrorStale = liveGeneration.reason ?? "Refused: the member session belongs to a previous generation";
				return false;
			}
		}
		const liveWf = ownWorkflow(ledger, cleanId);
		if (!liveWf || liveWf.status !== "running") return false;
		const cur = ownNode(liveWf, targetNode.id);
		if (!cur || cur.state !== "running" || cur.taskId !== targetTaskId) return false;
		if (extendPlan) {
			const rechecked = resolveExtendCyclesPlan(liveWf, params.extendCycles!, new Map());
			if (!rechecked.ok) {
				mirrorStale = rechecked.message;
				return false;
			}
			extendedSummaries = [];
			for (const { edge, delta } of rechecked.plan) {
				const st = edgeState(liveWf, edge);
				st.extraMax = (st.extraMax ?? 0) + delta;
				extendedSummaries.push(`${edge.from} -> ${edge.to}: ${st.runs}/${effectiveEdgeMax(edge, st)} (+${delta})`);
			}
		}
		const now = Date.now();
		applyNodeContractPatch(cur, params, parsedWriteScope, now);
		liveWf.updatedAt = now;
		markDirty();
		return true;
	});
	if (!mirrored) {
		return {
			ok: false,
			status: "blocked",
			wfId: cleanId,
			nodeId: targetNode.id,
			taskId: targetTaskId,
			message:
				mirrorStale ??
				`Refused to mirror the update onto workflow "${cleanId}" node "${targetNode.id}": the workflow or node changed state while the task was being updated.`,
		};
	}

	const extSuffix = extendedSummaries.length > 0 ? ` (extended ${extendedSummaries.join(", ")})` : "";
	return {
		ok: true,
		wfId: cleanId,
		nodeId: targetNode.id,
		taskId: targetTaskId,
		target: res.target,
		codename: res.codename,
		...(res.warnings ? { warnings: res.warnings } : {}),
		...(res.parallelNotes ? { parallelNotes: res.parallelNotes } : {}),
		message: `Updated ${cleanId} (node "${targetNode.id}" · ${res.codename})${extSuffix}: ${res.message}`,
	};
}

function formatPlanSummaryForHandoff(
	plan: { steps?: ReadonlyArray<{ title: string; status: string }> } | undefined,
): string | undefined {
	if (!plan?.steps?.length) return undefined;
	const parts = plan.steps.map((s) => {
		const mark = s.status === "done" ? "✓" : s.status === "in_progress" ? "●" : "○";
		return `${mark} ${clipText(redactCommandSecrets(s.title), 80, "…")}`;
	});
	return parts.join(" | ");
}

function clearNodeTransientOutcome(node: GraphNodeRecord): void {
	delete node.verdict;
	delete node.evaluatedVersion;
	delete node.gateResults;
	delete node.outputSummary;
	delete node.outputPath;
	delete node.selfVerifySummary;
	delete node.risksCount;
	delete node.deliverableBrief;
	delete node.blockReason;
	delete node.blockedLoopEdges;
	delete node.artifactDigest;
	delete node.artifactRev;
	delete node.startArtifactDigest;
	delete node.artifactStaleOnComplete;
}

function describeTargetLabel(host: RuntimeHost, team: Team, canonicalTarget: string, ownerDepartment: string): string {
	const pool = resolvePoolInScope(team, canonicalTarget, ownerDepartment);
	if (pool) return `pool:${pool.name}`;
	const member = findMember(team, canonicalTarget);
	if (member) return `${member.codename}(${member.name})`;
	return host.codenameOf(canonicalTarget);
}

async function rebindWorkflowNodeForHost(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	input: {
		actor: string;
		team: Team;
		wf: GraphWorkflowRecord;
		params: SingleUpdateWfParams;
		override: boolean;
		explicitNodeId?: string;
		hasContractPatch: boolean;
		parsedWriteScope?: WriteScopeEntry[];
		options?: { actorGeneration?: number };
	},
): Promise<UpdateWfResult> {
	const { actor, team, wf, params, override, explicitNodeId, hasContractPatch, parsedWriteScope, options } = input;
	const cleanId = wf.id;
	const effective: RebindEffectiveMode = params.effective ?? "handoff";
	const cleanNote = params.handoffNote?.trim()
		? clipText(redactCommandSecrets(params.handoffNote.trim()), 400, "…")
		: undefined;

	// 1) Resolve target node cleanly.
	const runningAgents = wf.nodeOrder
		.map((id) => ownNode(wf, id))
		.filter((n): n is GraphNodeRecord => Boolean(n && n.kind === "agent" && n.state === "running"));
	const nonLoopBlockedAgents = wf.nodeOrder
		.map((id) => ownNode(wf, id))
		.filter((n): n is GraphNodeRecord =>
			Boolean(n && n.kind === "agent" && n.state === "blocked" && loopBlockedEdgesOfNode(wf, n).length === 0),
		);
	let targetNode: GraphNodeRecord | undefined;
	if (explicitNodeId) {
		targetNode = ownNode(wf, explicitNodeId);
		if (!targetNode) {
			return { ok: false, status: "error", wfId: cleanId, message: `Node "${explicitNodeId}" not found in workflow "${cleanId}".` };
		}
	} else if (wf.nodeOrder.length === 1) {
		targetNode = ownNode(wf, wf.nodeOrder[0]!);
	} else if (runningAgents.length === 1) {
		targetNode = runningAgents[0];
	} else if (wf.status === "blocked" && nonLoopBlockedAgents.length === 1) {
		targetNode = nonLoopBlockedAgents[0];
	} else {
		const agentIds = wf.nodeOrder.filter((id) => ownNode(wf, id)?.kind === "agent");
		return {
			ok: false,
			status: "error",
			wfId: cleanId,
			message: `Specify nodeId to rebind target on workflow "${cleanId}" (agent nodes: ${agentIds.join(", ") || "none"}).`,
		};
	}

	if (!targetNode || targetNode.kind !== "agent") {
		return {
			ok: false,
			status: "blocked",
			wfId: cleanId,
			...(targetNode ? { nodeId: targetNode.id } : {}),
			message: `Refused: node "${targetNode?.id ?? explicitNodeId ?? "?"}" is not an agent node and cannot be rebound to an executor target.`,
		};
	}
	if (targetNode.state === "cancelled" || targetNode.state === "skipped") {
		return {
			ok: false,
			status: "blocked",
			wfId: cleanId,
			nodeId: targetNode.id,
			message: `Refused: node "${targetNode.id}" is "${targetNode.state}" and cannot be rebound.`,
		};
	}
	if (params.refs !== undefined && params.refs.some((r) => r.trim()) && targetNode.independent === true) {
		return {
			ok: false,
			status: "blocked",
			wfId: cleanId,
			nodeId: targetNode.id,
			message: `Refused: node "${targetNode.id}" is an independent clean-room node and cannot attach refs.`,
		};
	}

	// 2) Boundary 3 fail-closed authorization & capability validation on the new target.
	const resolvedTarget = resolveTargetInScope(team, actor, wf.ownerDepartment, params.target!, override);
	if (!resolvedTarget.ok) {
		return {
			ok: false,
			status: "blocked",
			wfId: cleanId,
			nodeId: targetNode.id,
			message: resolvedTarget.message,
		};
	}
	if (targetNode.readOnly !== true && resolvedTarget.readOnlyRole) {
		return {
			ok: false,
			status: "blocked",
			wfId: cleanId,
			nodeId: targetNode.id,
			message: `Refused: cannot rebind write node "${targetNode.id}" to read-only target "${resolvedTarget.canonical}" (${resolvedTarget.role}).`,
		};
	}
	if (actor === "boss" && targetNode.state === "running") {
		const outGate = checkBossNodeUpdateGate(host, team, wf, targetNode, override);
		if (outGate) {
			return { ok: false, status: "blocked", wfId: cleanId, nodeId: targetNode.id, message: outGate };
		}
	}

	const newTargetCanonical = resolvedTarget.canonical;
	const newTargetLabel = describeTargetLabel(host, team, newTargetCanonical, wf.ownerDepartment);
	const oldTargetLabel = describeTargetLabel(
		host,
		team,
		targetNode.assignedMember ?? targetNode.target ?? "?",
		wf.ownerDepartment,
	);

	// Optional concurrent `extendCycles` validation.
	const hasExtendCycles = params.extendCycles !== undefined;
	const loopBlockedByNode = new Map<string, GraphEdge[]>();
	if (wf.status === "blocked") {
		for (const id of wf.nodeOrder) {
			const n = ownNode(wf, id);
			if (!n || n.state !== "blocked") continue;
			const edges = loopBlockedEdgesOfNode(wf, n);
			if (edges.length > 0) loopBlockedByNode.set(n.id, edges);
		}
	}
	let extendPlan: ExtendEdgeEntry[] | undefined;
	if (hasExtendCycles) {
		if (wf.status === "blocked" && loopBlockedByNode.size === 0) {
			return {
				ok: false,
				status: "blocked",
				wfId: cleanId,
				nodeId: targetNode.id,
				message: `Refused: workflow "${cleanId}" is blocked by a non-loop failure; omit extendCycles and pass target with effective "handoff" or "now" to recover directly.`,
			};
		}
		const resolvedExt = resolveExtendCyclesPlan(wf, params.extendCycles!, loopBlockedByNode);
		if (!resolvedExt.ok) {
			return { ok: false, status: resolvedExt.status, wfId: cleanId, nodeId: targetNode.id, message: resolvedExt.message };
		}
		extendPlan = resolvedExt.plan;
		if (actor === "boss") {
			for (const entry of extendPlan) {
				const dest = ownNode(wf, entry.edge.to);
				if (dest && dest.kind === "agent" && dest.id !== targetNode.id) {
					const blocked = checkBossNodeUpdateGate(host, team, wf, dest, override);
					if (blocked) return { ok: false, status: "blocked", wfId: cleanId, message: blocked };
				}
			}
		}
	}

	// Case A: Loop-blocked workflow unlock + atomic target rebind.
	if (wf.status === "blocked" && extendPlan) {
		if (host.isPaused) {
			return {
				ok: false,
				status: "blocked",
				code: "PAUSED",
				wfId: cleanId,
				nodeId: targetNode.id,
				message: "The team is paused; call resume (or /steward resume) before resuming a loop-blocked workflow.",
			};
		}
		const now = Date.now();
		const wfHistoryMap = buildWfHistoryMap(host);
		const taskHistoryMap = buildTaskHistoryMap(host);
		const fx = newEffects();
		const unlockResult = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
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
			if (!liveWf || liveWf.status !== "blocked") {
				return {
					ok: false as const,
					status: "blocked" as const,
					message: `Workflow "${cleanId}" changed state concurrently; refresh with get_wf.`,
				};
			}
			const cur = ownNode(liveWf, targetNode.id);
			if (!cur || cur.kind !== "agent") {
				return {
					ok: false as const,
					status: "blocked" as const,
					message: `Node "${targetNode.id}" disappeared while updating workflow "${cleanId}".`,
				};
			}
			const liveBlockedNodes = liveWf.nodeOrder
				.map((id) => ownNode(liveWf, id))
				.filter((n): n is GraphNodeRecord => Boolean(n && n.state === "blocked"));
			const liveLoopBlocked = new Map<string, GraphEdge[]>();
			for (const bn of liveBlockedNodes) {
				const edges = loopBlockedEdgesOfNode(liveWf, bn);
				if (edges.length === 0) {
					return {
						ok: false as const,
						status: "blocked" as const,
						message: `Refused: node "${bn.id}" is blocked by a non-loop failure (${bn.blockReason ?? "unknown"}).`,
					};
				}
				liveLoopBlocked.set(bn.id, edges);
			}
			const rechecked = resolveExtendCyclesPlan(liveWf, params.extendCycles!, liveLoopBlocked);
			if (!rechecked.ok) return rechecked;
			const extendedSummaries: string[] = [];
			for (const { edge, delta, loopGroup } of rechecked.plan) {
				if (loopGroup) {
					const gst = loopGroupState(liveWf, loopGroup);
					gst.extraMax = (gst.extraMax ?? 0) + delta;
					const prog = effectiveEdgeProgress(liveWf, edge);
					extendedSummaries.push(`${edge.from} -> ${edge.to} [group=${loopGroup}]: ${prog.runs}/${prog.max} (+${delta})`);
				} else {
					const st = edgeState(liveWf, edge);
					st.extraMax = (st.extraMax ?? 0) + delta;
					extendedSummaries.push(`${edge.from} -> ${edge.to}: ${st.runs}/${effectiveEdgeMax(edge, st)} (+${delta})`);
				}
			}
			cur.target = newTargetCanonical;
			cur.bindingVersion = nodeBindingVersion(cur) + 1;
			clearWorkflowPoolRouteForNode(liveWf, cur.id);
			if (cleanNote) {
				cur.handoffContext = `[REBIND NOTE · binding v${cur.bindingVersion}]\n${cleanNote}`;
			}
			if (hasContractPatch) applyNodeContractPatch(cur, params, parsedWriteScope, now);
			cur.updatedAt = now;

			const ctx = createTransitionCtx(host, ledger, wfHistoryMap, taskHistoryMap, now);
			for (const bn of liveBlockedNodes) {
				if (bn.state !== "blocked") continue;
				const failReason = extractBlockedFailReason(bn);
				bn.state = bn.verdict === "fail" ? "failed" : bn.verdict === "pass" ? "passed" : "done";
				delete bn.blockReason;
				delete bn.blockedLoopEdges;
				bn.updatedAt = now;
				routeCompletion(ctx, liveWf, bn, fx, failReason);
			}
			const unblockedForwardTargets = new Set<string>();
			for (const { edge } of rechecked.plan) {
				if (!edge.back) unblockedForwardTargets.add(edge.to);
			}
			liveWf.status = "running";
			delete liveWf.enteredSettlementAt;
			liveWf.updatedAt = now;
			advanceInLock(
				ctx,
				liveWf,
				fx,
				false,
				unblockedForwardTargets.size > 0 ? { unfreezeNodeIds: unblockedForwardTargets } : undefined,
			);
			markDirty();
			return { ok: true as const, bindingVersion: cur.bindingVersion, extendedSummaries };
		});
		if (!unlockResult.ok) {
			return { ok: false, status: unlockResult.status, wfId: cleanId, nodeId: targetNode.id, message: unlockResult.message };
		}
		evictStaleWorkflowNotifications(host, wf);
		const unlockedSnap = ownWorkflow(readWorkflowLedgerStrict(host.paths), cleanId);
		if (unlockedSnap) clearAutoReleasePendingForWorkflow(host, unlockedSnap);
		const fxOut = await executeEffects(host, hooks, cleanId, fx, {
			inline: true,
			actor,
			...(options?.actorGeneration !== undefined ? { actorGeneration: options.actorGeneration } : {}),
		});
		const afterSnap = ownWorkflow(readWorkflowLedgerStrict(host.paths), cleanId);
		const header = `Resumed ${cleanId} (rebound "${targetNode.id}" -> ${newTargetLabel} · binding v${unlockResult.bindingVersion}; extended ${unlockResult.extendedSummaries.join(", ")}):`;
		const body = afterSnap ? renderGraph(host, afterSnap, afterSnap.isSingleShortcut === true) : "";
		return {
			ok: true,
			wfId: cleanId,
			nodeId: targetNode.id,
			target: newTargetCanonical,
			codename: newTargetLabel,
			...(fxOut.warnings.length ? { warnings: fxOut.warnings } : {}),
			...(fxOut.parallelNotes.length ? { parallelNotes: fxOut.parallelNotes } : {}),
			message: [header, body, ...fxOut.notes].filter(Boolean).join("\n"),
		};
	}

	// Case B: Non-loop blocked node recovery (`effective: "handoff" | "now"` immediately resumes on the new target).
	const isNonLoopBlockedTarget =
		wf.status === "blocked" && targetNode.state === "blocked" && loopBlockedEdgesOfNode(wf, targetNode).length === 0;
	if (isNonLoopBlockedTarget && effective !== "next_attempt") {
		if (host.isPaused) {
			return {
				ok: false,
				status: "blocked",
				code: "PAUSED",
				wfId: cleanId,
				nodeId: targetNode.id,
				message: "The team is paused; call resume (or /steward resume) before recovering a blocked workflow node.",
			};
		}
		if (wf.worktreeId && !targetNode.readOnly) {
			checkpointSharedWorktreeForStep({
				host,
				worktreeId: wf.worktreeId,
				workflowId: wf.id,
				workflowNodeId: targetNode.id,
				workflowNodeKind: "work",
				taskId: targetNode.taskId,
				senderName: targetNode.assignedMember ?? "previous",
				readOnly: false,
			});
		}
		const postDigest = workflowHasMutableContent(wf) ? sampleWorkflowLiveDigest(host, wf) : undefined;
		const now = Date.now();
		const fx = newEffects();
		const rec = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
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
			const cur = liveWf ? ownNode(liveWf, targetNode.id) : undefined;
			if (!liveWf || liveWf.status !== "blocked" || !cur || cur.state !== "blocked") {
				return {
					ok: false as const,
					status: "blocked" as const,
					message: `Workflow "${cleanId}" changed state concurrently; refresh with get_wf.`,
				};
			}
			let rev: number | undefined;
			if (workflowHasMutableContent(liveWf) && postDigest) {
				rev = recordWorkflowContentRevision(liveWf, postDigest, now);
			}
			const priorReason = cur.blockReason ? clipText(redactCommandSecrets(cur.blockReason), 300, "…") : undefined;
			const priorOutput = cur.outputSummary ? clipText(redactCommandSecrets(cur.outputSummary), 400, "…") : undefined;
			const prevAttempt = Math.max(1, cur.activations);
			if (cur.taskId) {
				cur.historyTaskIds = [...(cur.historyTaskIds ?? []), cur.taskId];
				delete cur.taskId;
			}
			delete cur.assignedMember;
			delete cur.pendingHandoff;
			clearNodeTransientOutcome(cur);
			cur.target = newTargetCanonical;
			cur.bindingVersion = nodeBindingVersion(cur) + 1;
			clearWorkflowPoolRouteForNode(liveWf, cur.id);
			if (hasContractPatch) applyNodeContractPatch(cur, params, parsedWriteScope, now);
			const revLabel = formatContentRev(rev);
			cur.handoffContext = [
				`[HANDOFF FROM ${oldTargetLabel} (attempt #${prevAttempt} · recovery from blocked -> binding v${cur.bindingVersion})]`,
				...(cleanNote ? [`Supervisor handoff note: ${cleanNote}`] : []),
				...(revLabel ? [`Current worktree content revision: ${revLabel}`] : []),
				...(priorReason ? [`Previous attempt failure: ${priorReason}`] : []),
				...(priorOutput ? [`Previous captured output:\n${priorOutput}`] : []),
				"Take over this node from the checkpointed state above and call deliver() when finished.",
			].join("\n");
			cur.state = "running";
			cur.activations += 1;
			cur.updatedAt = now;
			liveWf.status = "running";
			delete liveWf.enteredSettlementAt;
			liveWf.updatedAt = now;
			fx.dispatch.push({ nodeId: cur.id });
			markDirty();
			return { ok: true as const, bindingVersion: cur.bindingVersion };
		});
		if (!rec.ok) {
			return { ok: false, status: rec.status, wfId: cleanId, nodeId: targetNode.id, message: rec.message };
		}
		evictStaleWorkflowNotifications(host, wf);
		const snap = ownWorkflow(readWorkflowLedgerStrict(host.paths), cleanId);
		if (snap) clearAutoReleasePendingForWorkflow(host, snap);
		const fxOut = await executeEffects(host, hooks, cleanId, fx, {
			inline: true,
			actor,
			...(options?.actorGeneration !== undefined ? { actorGeneration: options.actorGeneration } : {}),
			vizSource: {
				from: actor,
				fromLabel: actor === "boss" ? "boss" : host.codenameOf(actor),
				summaryPrefix: `[${cleanId}/${targetNode.id} RECOVERY] `,
			},
		});
		const afterSnap = ownWorkflow(readWorkflowLedgerStrict(host.paths), cleanId);
		const header = `Recovered ${cleanId}/${targetNode.id}: ${oldTargetLabel} -> ${newTargetLabel} (binding v${rec.bindingVersion}):`;
		const body = afterSnap ? renderGraph(host, afterSnap, afterSnap.isSingleShortcut === true) : "";
		return {
			ok: true,
			wfId: cleanId,
			nodeId: targetNode.id,
			target: newTargetCanonical,
			codename: newTargetLabel,
			...(fxOut.warnings.length ? { warnings: fxOut.warnings } : {}),
			...(fxOut.parallelNotes.length ? { parallelNotes: fxOut.parallelNotes } : {}),
			message: [header, body, ...fxOut.notes].filter(Boolean).join("\n"),
		};
	}

	// Case C: `effective: "next_attempt"`, OR node is not currently running (`waiting` / `done` / `passed` / `failed` / loop-blocked without `extendCycles`).
	const isCurrentlyRunning = wf.status === "running" && targetNode.state === "running" && Boolean(targetNode.taskId);
	if (effective === "next_attempt" || !isCurrentlyRunning) {
		const now = Date.now();
		const updated = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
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
			const cur = liveWf ? ownNode(liveWf, targetNode.id) : undefined;
			if (!liveWf || (liveWf.status !== "running" && liveWf.status !== "blocked") || !cur || cur.kind !== "agent") {
				return {
					ok: false as const,
					status: "blocked" as const,
					message: `Workflow "${cleanId}" changed state concurrently; refresh with get_wf.`,
				};
			}
			const extendedSummaries: string[] = [];
			if (extendPlan && liveWf.status === "running") {
				const rechecked = resolveExtendCyclesPlan(liveWf, params.extendCycles!, new Map());
				if (!rechecked.ok) return rechecked;
				for (const { edge, delta } of rechecked.plan) {
					const st = edgeState(liveWf, edge);
					st.extraMax = (st.extraMax ?? 0) + delta;
					extendedSummaries.push(`${edge.from} -> ${edge.to}: ${st.runs}/${effectiveEdgeMax(edge, st)} (+${delta})`);
				}
			}
			// If a previous cooperative handoff was pending and the owner switched to `next_attempt`, cancel the pending handoff cleanly.
			if (effective === "next_attempt" && cur.pendingHandoff) {
				const prevTaskId = cur.pendingHandoff.fromTaskId;
				delete cur.pendingHandoff;
				const activeAttempt = cur.attempts?.find((a) => a.taskId === prevTaskId && a.status === "handing_off");
				if (activeAttempt) activeAttempt.status = "running";
			}
			cur.target = newTargetCanonical;
			cur.bindingVersion = nodeBindingVersion(cur) + 1;
			clearWorkflowPoolRouteForNode(liveWf, cur.id);
			if (cleanNote) {
				cur.handoffContext = `[REBIND NOTE · binding v${cur.bindingVersion}]\n${cleanNote}`;
			}
			if (hasContractPatch) applyNodeContractPatch(cur, params, parsedWriteScope, now);
			cur.updatedAt = now;
			liveWf.updatedAt = now;
			markDirty();
			return {
				ok: true as const,
				bindingVersion: cur.bindingVersion,
				runningNow: cur.state === "running",
				wfBlocked: liveWf.status === "blocked",
				extendedSummaries,
			};
		});
		if (!updated.ok) {
			return { ok: false, status: updated.status, wfId: cleanId, nodeId: targetNode.id, message: updated.message };
		}
		const extNote = updated.extendedSummaries.length > 0 ? `; extended ${updated.extendedSummaries.join(", ")}` : "";
		const timingNote = updated.runningNow
			? "current attempt continues undisturbed; new binding takes effect on next activation"
			: updated.wfBlocked
				? "binding updated; pass extendCycles (or effective: \"now\" for non-loop blocks) to resume"
				: "new binding will take effect on next activation";
		return {
			ok: true,
			wfId: cleanId,
			nodeId: targetNode.id,
			target: newTargetCanonical,
			codename: newTargetLabel,
			message: `Rebound ${cleanId}/${targetNode.id}: ${oldTargetLabel} -> ${newTargetLabel} (binding v${updated.bindingVersion}, effective: next_attempt${extNote}; ${timingNote}).`,
		};
	}

	// Running node with `effective: "handoff"` or `effective: "now"` requires unpaused runtime.
	if (host.isPaused) {
		return {
			ok: false,
			status: "blocked",
			code: "PAUSED",
			wfId: cleanId,
			nodeId: targetNode.id,
			message: "The team is paused; call resume (or /steward resume) before handing off or cutting over a running workflow node.",
		};
	}

	const oldTaskId = targetNode.taskId!;
	const liveRow = host.assignedTasks.get(oldTaskId);
	const isUnclaimedPoolTicket = Boolean(!liveRow || liveRow.waitingPool === true);

	// Case D: Cooperative `effective: "handoff"` on an actively executing member.
	// (If the ticket is still sitting unclaimed in a pool queue, fall through to Case E immediate cutover.)
	if (effective === "handoff" && !isUnclaimedPoolTicket) {
		const oldExecutor = liveRow!.target;
		const oldExecLabel = host.codenameOf(oldExecutor);
		const now = Date.now();
		const armed = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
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
			const cur = liveWf ? ownNode(liveWf, targetNode.id) : undefined;
			if (!liveWf || liveWf.status !== "running" || !cur || cur.state !== "running" || cur.taskId !== oldTaskId) {
				return {
					ok: false as const,
					status: "blocked" as const,
					message: `Node "${targetNode.id}" changed state concurrently; refresh with get_wf.`,
				};
			}
			const extendedSummaries: string[] = [];
			if (extendPlan) {
				const rechecked = resolveExtendCyclesPlan(liveWf, params.extendCycles!, new Map());
				if (!rechecked.ok) return rechecked;
				for (const { edge, delta } of rechecked.plan) {
					const st = edgeState(liveWf, edge);
					st.extraMax = (st.extraMax ?? 0) + delta;
					extendedSummaries.push(`${edge.from} -> ${edge.to}: ${st.runs}/${effectiveEdgeMax(edge, st)} (+${delta})`);
				}
			}
			cur.target = newTargetCanonical;
			cur.bindingVersion = nodeBindingVersion(cur) + 1;
			clearWorkflowPoolRouteForNode(liveWf, cur.id);
			if (hasContractPatch) applyNodeContractPatch(cur, params, parsedWriteScope, now);
			markNodeAttemptHandingOff(cur, oldTaskId, cleanNote);
			cur.pendingHandoff = {
				fromTaskId: oldTaskId,
				fromExecutor: oldExecutor,
				toTarget: newTargetCanonical,
				toBindingVersion: cur.bindingVersion,
				requestedAt: now,
				...(cleanNote ? { note: cleanNote } : {}),
			};
			cur.updatedAt = now;
			liveWf.updatedAt = now;
			markDirty();
			return { ok: true as const, bindingVersion: cur.bindingVersion, extendedSummaries };
		});
		if (!armed.ok) {
			return { ok: false, status: armed.status, wfId: cleanId, nodeId: targetNode.id, message: armed.message };
		}

		const steerText = [
			`[HANDOFF REQUESTED · ${cleanId}/${targetNode.id}]`,
			`This workflow node is being handed off to ${newTargetLabel} (binding v${armed.bindingVersion}).`,
			...(cleanNote ? [`Handoff note: ${cleanNote}`] : []),
			"Stop starting new work. Summarize your progress so far (completed changes, checks/findings, and remaining work) and call deliver() now so the host can checkpoint and transfer execution cleanly.",
		].join("\n");
		const warnings: string[] = [];
		try {
			await host.pool.insert(oldExecutor, steerText, undefined, "steer");
		} catch (error) {
			warnings.push(
				`Could not steer ${oldExecLabel} directly (${error instanceof Error ? error.message : String(error)}); if they do not deliver soon, call update_wf({ wfId: "${cleanId}", nodeId: "${targetNode.id}", target: "${newTargetCanonical}", effective: "now" }).`,
			);
		}
		host.emitViz({
			kind: "message",
			from: actor,
			fromLabel: actor === "boss" ? "boss" : host.codenameOf(actor),
			to: oldExecutor,
			toLabel: oldExecLabel,
			messageKind: "system",
			taskId: oldTaskId,
			summary: `[${cleanId}/${targetNode.id} HANDOFF → ${newTargetLabel}]`,
		});
		const extNote = armed.extendedSummaries.length > 0 ? `; extended ${armed.extendedSummaries.join(", ")}` : "";
		return {
			ok: true,
			wfId: cleanId,
			nodeId: targetNode.id,
			taskId: oldTaskId,
			target: newTargetCanonical,
			codename: newTargetLabel,
			...(warnings.length ? { warnings } : {}),
			message: `Handoff requested on ${cleanId}/${targetNode.id}: ${oldExecLabel} -> ${newTargetLabel} (binding v${armed.bindingVersion}, effective: handoff${extNote}). Steered ${oldExecLabel} to wrap up and call deliver() (cutover runs automatically on deliver/abort, or call effective: "now" to cut over immediately).`,
		};
	}

	// Case E: Immediate host cutover (`effective: "now"`, or `effective: "handoff"` on an unclaimed pool-queued ticket).
	const oldExecutor =
		liveRow && !liveRow.waitingPool && liveRow.target && !liveRow.target.startsWith("pool:")
			? liveRow.target
			: targetNode.assignedMember;
	const oldExecLabel = oldExecutor ? host.codenameOf(oldExecutor) : oldTargetLabel;
	const oldPlanSummary = formatPlanSummaryForHandoff(liveRow?.plan);
	const nowArm = Date.now();
	let prevPendingHandoff: GraphNodeHandoffState | undefined;
	const armCutover = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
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
		const cur = liveWf ? ownNode(liveWf, targetNode.id) : undefined;
		if (!liveWf || liveWf.status !== "running" || !cur || cur.state !== "running" || cur.taskId !== oldTaskId) {
			return {
				ok: false as const,
				status: "blocked" as const,
				message: `Node "${targetNode.id}" changed state concurrently; refresh with get_wf.`,
			};
		}
		prevPendingHandoff = cur.pendingHandoff ? { ...cur.pendingHandoff } : undefined;
		// Arm `pendingHandoff.fromTaskId = oldTaskId` BEFORE cancelling `oldTaskId` so `onWorkflowTaskSettledForHost`
		// treats this cancellation as owned by the cutover controller instead of cancelling the workflow node.
		cur.pendingHandoff = {
			fromTaskId: oldTaskId,
			...(oldExecutor ? { fromExecutor: oldExecutor } : {}),
			toTarget: newTargetCanonical,
			toBindingVersion: nodeBindingVersion(cur) + 1,
			requestedAt: nowArm,
			...(cleanNote ? { note: cleanNote } : {}),
		};
		cur.updatedAt = nowArm;
		markDirty();
		return { ok: true as const };
	});
	if (!armCutover.ok) {
		return { ok: false, status: armCutover.status, wfId: cleanId, nodeId: targetNode.id, message: armCutover.message };
	}

	const taskStillLive = host.assignedTasks.has(oldTaskId) || host.pending.has(oldTaskId);
	if (taskStillLive) {
		const effectiveActor = actor === "boss" ? "boss" : resolveWorkflowEffectiveActor(host.reload(), wf);
		const cancelSummary = `Handed off workflow ${cleanId} node "${targetNode.id}" to ${newTargetLabel} (immediate cutover).`;
		const cancelled = await hooks.finishTask(effectiveActor, oldTaskId, "cancelled", {
			summary: cancelSummary,
			...(options?.actorGeneration !== undefined ? { actorGeneration: options.actorGeneration } : {}),
		});
		if (!cancelled.ok && (host.assignedTasks.has(oldTaskId) || host.pending.has(oldTaskId))) {
			// Fail closed: roll back pendingHandoff guard and leave the running attempt intact.
			mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
				const liveWf = ownWorkflow(ledger, cleanId);
				const cur = liveWf ? ownNode(liveWf, targetNode.id) : undefined;
				if (!liveWf || !cur || cur.taskId !== oldTaskId) return;
				if (prevPendingHandoff) cur.pendingHandoff = prevPendingHandoff;
				else delete cur.pendingHandoff;
				cur.updatedAt = Date.now();
				markDirty();
			});
			return {
				ok: false,
				status: "blocked",
				wfId: cleanId,
				nodeId: targetNode.id,
				taskId: oldTaskId,
				message: `Handoff cutover aborted: could not stop current task ${oldTaskId} (${cancelled.message}).`,
			};
		}
	}

	// Preserve every file modified on disk inside `wt/<wfId>` via a git checkpoint commit BEFORE binding the new executor.
	if (wf.worktreeId && !targetNode.readOnly) {
		checkpointSharedWorktreeForStep({
			host,
			worktreeId: wf.worktreeId,
			workflowId: wf.id,
			workflowNodeId: targetNode.id,
			workflowNodeKind: "work",
			taskId: oldTaskId,
			senderName: oldExecutor ?? "previous",
			readOnly: false,
		});
	}
	const postCutoverDigest = workflowHasMutableContent(wf) ? sampleWorkflowLiveDigest(host, wf) : undefined;
	const nowCut = Date.now();
	const fx = newEffects();
	const committed = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		const liveWf = ownWorkflow(ledger, cleanId);
		const cur = liveWf ? ownNode(liveWf, targetNode.id) : undefined;
		if (!liveWf || liveWf.status !== "running" || !cur || cur.state !== "running" || cur.taskId !== oldTaskId) {
			return {
				ok: false as const,
				status: "blocked" as const,
				message: `Node "${targetNode.id}" changed state during cutover; refresh with get_wf.`,
			};
		}
		const extendedSummaries: string[] = [];
		if (extendPlan) {
			const rechecked = resolveExtendCyclesPlan(liveWf, params.extendCycles!, new Map());
			if (!rechecked.ok) return rechecked;
			for (const { edge, delta } of rechecked.plan) {
				const st = edgeState(liveWf, edge);
				st.extraMax = (st.extraMax ?? 0) + delta;
				extendedSummaries.push(`${edge.from} -> ${edge.to}: ${st.runs}/${effectiveEdgeMax(edge, st)} (+${delta})`);
			}
		}
		let rev: number | undefined;
		if (workflowHasMutableContent(liveWf) && postCutoverDigest) {
			rev = recordWorkflowContentRevision(liveWf, postCutoverDigest, nowCut);
		}
		if (oldExecutor && !cur.readOnly && !liveWf.contributors.includes(oldExecutor)) {
			liveWf.contributors.push(oldExecutor);
		}
		const prevAttempt =
			cur.attempts?.find((a) => a.taskId === oldTaskId)?.attempt ?? Math.max(1, cur.activations);
		finalizeNodeAttempt(cur, oldTaskId, {
			status: "handed_off",
			finishedAt: nowCut,
			executor: oldExecutor,
			...(rev !== undefined ? { artifactRev: rev } : {}),
			...(cleanNote ? { handoffNote: cleanNote } : { handoffNote: isUnclaimedPoolTicket ? "rebound while queued in pool" : "immediate host cutover" }),
		});
		cur.historyTaskIds = [...(cur.historyTaskIds ?? []), oldTaskId];
		delete cur.taskId;
		delete cur.assignedMember;
		delete cur.pendingHandoff;
		clearNodeTransientOutcome(cur);

		cur.target = newTargetCanonical;
		cur.bindingVersion = nodeBindingVersion(cur) + 1;
		clearWorkflowPoolRouteForNode(liveWf, cur.id);
		if (hasContractPatch) applyNodeContractPatch(cur, params, parsedWriteScope, nowCut);

		const revLabel = formatContentRev(rev);
		cur.handoffContext = [
			`[HANDOFF FROM ${oldExecLabel} (attempt #${prevAttempt} · ${isUnclaimedPoolTicket ? "rebound from pool queue" : "immediate cutover"} -> binding v${cur.bindingVersion})]`,
			...(cleanNote ? [`Supervisor handoff note: ${cleanNote}`] : []),
			...(revLabel ? [`Current worktree content revision: ${revLabel} (uncommitted edits checkpointed)`] : []),
			...(oldPlanSummary ? [`Previous executor plan progress: ${oldPlanSummary}`] : []),
			"Continue this node from the checkpointed state above and call deliver() when finished.",
		].join("\n");
		cur.activations += 1;
		cur.updatedAt = nowCut;
		liveWf.updatedAt = nowCut;
		fx.dispatch.push({ nodeId: cur.id });
		markDirty();
		return { ok: true as const, bindingVersion: cur.bindingVersion, extendedSummaries };
	});
	if (!committed.ok) {
		return { ok: false, status: committed.status, wfId: cleanId, nodeId: targetNode.id, message: committed.message };
	}

	const fxOut = await executeEffects(host, hooks, cleanId, fx, {
		inline: true,
		actor,
		...(options?.actorGeneration !== undefined ? { actorGeneration: options.actorGeneration } : {}),
		vizSource: {
			from: oldExecutor ?? actor,
			fromLabel: oldExecutor ? oldExecLabel : actor === "boss" ? "boss" : host.codenameOf(actor),
			summaryPrefix: `[${cleanId}/${targetNode.id} CUTOVER] `,
		},
	});
	const afterSnap = ownWorkflow(readWorkflowLedgerStrict(host.paths), cleanId);
	const extNote = committed.extendedSummaries.length > 0 ? `; extended ${committed.extendedSummaries.join(", ")}` : "";
	const modeLabel = isUnclaimedPoolTicket && effective === "handoff" ? "handoff (immediate from pool queue)" : "now";
	const header = `Cut over ${cleanId}/${targetNode.id}: ${oldExecLabel} -> ${newTargetLabel} (binding v${committed.bindingVersion}, effective: ${modeLabel}${extNote}):`;
	const body = afterSnap ? renderGraph(host, afterSnap, afterSnap.isSingleShortcut === true) : "";
	return {
		ok: true,
		wfId: cleanId,
		nodeId: targetNode.id,
		target: newTargetCanonical,
		codename: newTargetLabel,
		...(fxOut.warnings.length ? { warnings: fxOut.warnings } : {}),
		...(fxOut.parallelNotes.length ? { parallelNotes: fxOut.parallelNotes } : {}),
		message: [header, body, ...fxOut.notes].filter(Boolean).join("\n"),
	};
}
