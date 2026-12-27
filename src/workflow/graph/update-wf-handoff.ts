/**
 * Mid-workflow node executor rebinding and handoff (`effective: "next_attempt" | "handoff" | "now"`).
 */

import { verifyActorGeneration } from "../../team/authz.js";
import { resolvePoolInScope } from "../../team/pool.js";
import { findMember } from "../../team/team.js";
import type { Team } from "../../team/types.js";
import type { RebindEffectiveMode } from "../../tools/wf-schema.js";
import type { WriteScopeEntry } from "../brief.js";
import {
	clearWorkflowPoolRouteForNode,
	effectiveEdgeMax,
	effectiveEdgeProgress,
	finalizeNodeAttempt,
	formatContentRev,
	markNodeAttemptHandingOff,
	nodeBindingVersion,
	recordWorkflowContentRevision,
	workflowHasMutableContent,
	type GraphEdge,
	type GraphNodeHandoffState,
	type GraphNodeRecord,
	type GraphWorkflowRecord,
} from "../graph-model.js";
import { mutateWorkflowLedger, ownNode, ownWorkflow, readWorkflowLedgerStrict } from "../graph-store.js";
import { clipText, redactCommandSecrets } from "../report.js";
import type { RuntimeHost } from "../runtime-types.js";
import { checkpointSharedWorktreeForStep } from "../worktree/coordinator-shared.js";
import {
	buildTaskHistoryMap,
	buildWfHistoryMap,
	clearAutoReleasePendingForWorkflow,
	createTransitionCtx,
	evictStaleWorkflowNotifications,
	renderGraph,
	resolveTargetInScope,
	resolveWorkflowEffectiveActor,
	sampleWorkflowLiveDigest,
} from "./context.js";
import { executeEffects } from "./effects.js";
import { advanceInLock, edgeState, loopGroupState, newEffects, routeCompletion } from "./transitions.js";
import type { UpdateWfResult, WorkflowEngineHooks } from "./types.js";
import {
	applyNodeContractPatch,
	checkBossNodeUpdateGate,
	extractBlockedFailReason,
	loopBlockedEdgesOfNode,
	resolveExtendCyclesPlan,
	type ExtendEdgeEntry,
	type SingleUpdateWfParams,
} from "./update-wf-helpers.js";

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

export async function rebindWorkflowNodeForHost(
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

