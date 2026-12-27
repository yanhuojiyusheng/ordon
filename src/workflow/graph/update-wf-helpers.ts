/**
 * Shared pure helpers for `update_wf`: loop-budget extension planning, Boss hierarchy gating,
 * node contract patching, and multi-target parsing.
 */

import { checkBossDirectCommandGate, checkBossDirectPoolGate } from "../../team/authz.js";
import { poolBy, resolvePoolInScope } from "../../team/pool.js";
import type { Team } from "../../team/types.js";
import type { BossUpdateWfParams, MemberUpdateWfParams } from "../../tools/wf-schema.js";
import type { WriteScopeEntry } from "../brief.js";
import {
	effectiveEdgeMax,
	effectiveEdgeProgress,
	MAX_LOOP_BOUND,
	MAX_TOTAL_LOOP_RUNS,
	parseGraphEdge,
	type GraphEdge,
	type GraphEdgeOutcome,
	type GraphNodeRecord,
	type GraphWorkflowRecord,
} from "../graph-model.js";
import type { RuntimeHost } from "../runtime-types.js";
import { parseWfNodeTarget } from "../wf-query-core.js";
import { formatGateSummary } from "./context.js";
import { edgeState, loopGroupState, totalRoundLoopRuns } from "./transitions.js";

const LEGACY_LOOP_BLOCK_RE = /^loop limit reached on ([^\s]+) -> ([^\s]+)\b/i;

export function loopBlockedEdgesOfNode(wf: GraphWorkflowRecord, node: GraphNodeRecord): GraphEdge[] {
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

export function parseExtendEdgeKey(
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

export function formatEdgeProgress(wf: GraphWorkflowRecord, e: GraphEdge): string {
	const prog = effectiveEdgeProgress(wf, e);
	const groupTag = e.loopGroup ? ` [group=${e.loopGroup}]` : "";
	return `"${e.from} -> ${e.to}" (${prog.runs}/${prog.max ?? "?"})${groupTag}`;
}

/** Find max-bounded edge(s) lying on a common directed cycle with an unbounded edge (for self-healing hints). */
export function findCycleBoundedEdges(wf: GraphWorkflowRecord, seed: GraphEdge): GraphEdge[] {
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

export interface ExtendEdgeEntry {
	edge: GraphEdge;
	delta: number;
	loopGroup?: string;
}

function budgetUnitOf(edge: Pick<GraphEdge, "id" | "loopGroup">): string {
	return edge.loopGroup ? `group:${edge.loopGroup}` : `edge:${edge.id}`;
}

export function resolveExtendCyclesPlan(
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
		const requiredUnits = new Set<string>();
		for (const edges of loopBlockedByNode.values()) {
			for (const e of edges) requiredUnits.add(budgetUnitOf(e));
		}
		const roundSpent = totalRoundLoopRuns(wf);
		const projectedRoundSpent = roundSpent + requiredUnits.size;
		if (projectedRoundSpent > MAX_TOTAL_LOOP_RUNS) {
			return {
				ok: false,
				status: "blocked",
				message: `Refused: resuming ${requiredUnits.size} blocked loop retry unit(s) would reach ${projectedRoundSpent}/${MAX_TOTAL_LOOP_RUNS} loop runs in round #${wf.round} (${roundSpent} already spent); extendCycles cannot exceed the hard per-round ceiling. Start round #${wf.round + 1} via create_wf({ wfId: "${wf.id}", ... }) or cancel with finish_wf({ wfId: "${wf.id}", outcome: "cancelled" }).`,
			};
		}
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

/**
 * Apply a resolved `extendCycles` plan to the live workflow record, charging shared `loopGroup`
 * budgets (`loopGroupStates[group].extraMax`) for grouped edges and `edgeStates[edge.id].extraMax`
 * otherwise, and return per-entry summary lines.
 */
export function applyExtendCyclesPlan(wf: GraphWorkflowRecord, plan: readonly ExtendEdgeEntry[]): string[] {
	const summaries: string[] = [];
	for (const { edge, delta, loopGroup } of plan) {
		if (loopGroup) {
			const gst = loopGroupState(wf, loopGroup);
			gst.extraMax = (gst.extraMax ?? 0) + delta;
			const prog = effectiveEdgeProgress(wf, edge);
			summaries.push(`${edge.from} -> ${edge.to} [group=${loopGroup}]: ${prog.runs}/${prog.max} (+${delta})`);
		} else {
			const st = edgeState(wf, edge);
			st.extraMax = (st.extraMax ?? 0) + delta;
			summaries.push(`${edge.from} -> ${edge.to}: ${st.runs}/${effectiveEdgeMax(edge, st)} (+${delta})`);
		}
	}
	return summaries;
}

export function extractBlockedFailReason(node: GraphNodeRecord): string | undefined {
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

export function checkBossNodeUpdateGate(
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

export function applyNodeContractPatch(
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

export interface ParsedUpdateWfTarget {
	raw: string;
	wfId: string;
	nodeId?: string;
}

export function parseUpdateWfTargets(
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

export type SingleUpdateWfParams = Omit<BossUpdateWfParams | MemberUpdateWfParams, "wfId"> & {
	wfId: string;
	overrideManager?: boolean;
};

