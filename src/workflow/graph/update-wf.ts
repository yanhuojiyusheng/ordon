/**
 * `update_wf` entry point, in-flight graph topology patching (`planInFlightGraphTransition`,
 * `applyInFlightGraphPatchForHost`), node executor rebinding/handoff, and `extendCycles` unlocking
 * for the unified v3 workflow engine.
 */

import { verifyActorGeneration } from "../../team/authz.js";
import { findMember } from "../../team/team.js";
import {
	parseWriteScopeShorthand,
	type BossUpdateWfParams,
	type MemberUpdateWfParams,
} from "../../tools/wf-schema.js";
import type { TaskPatchInput, WriteScopeEntry } from "../brief.js";
import {
	effectiveEdgeMax,
	effectiveEdgeProgress,
	type GraphEdge,
	type GraphNodeRecord,
} from "../graph-model.js";
import { mutateWorkflowLedger, ownNode, ownWorkflow, readWorkflowLedgerStrict } from "../graph-store.js";
import type { RuntimeHost } from "../runtime-types.js";
import { computeActorReadScope } from "../wf-read-model.js";
import { resolveWorkflowRefsBlock } from "../wf-refs.js";
import {
	buildTaskHistoryMap,
	buildWfHistoryMap,
	clearAutoReleasePendingForWorkflow,
	createTransitionCtx,
	evictStaleWorkflowNotifications,
	renderGraph,
	resolveActorScope,
	staleWorkflowActor,
} from "./context.js";
import { executeEffects } from "./effects.js";
import { advanceInLock, edgeState, loopGroupState, newEffects, routeCompletion } from "./transitions.js";
import {
	WF_NOT_FOUND_PREFIX,
	type UpdateWfItemResult,
	type UpdateWfResult,
	type WorkflowEngineHooks,
} from "./types.js";
import {
	applyNodeContractPatch,
	checkBossNodeUpdateGate,
	extractBlockedFailReason,
	loopBlockedEdgesOfNode,
	parseUpdateWfTargets,
	resolveExtendCyclesPlan,
	type ExtendEdgeEntry,
	type SingleUpdateWfParams,
} from "./update-wf-helpers.js";
import { rebindWorkflowNodeForHost } from "./update-wf-handoff.js";
import {
	applyInFlightGraphPatchForHost,
	planInFlightGraphTransition,
	type InFlightGraphTransitionPlan,
} from "./update-wf-topology.js";

export {
	applyInFlightGraphPatchForHost,
	planInFlightGraphTransition,
	type InFlightGraphTransitionPlan,
};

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

