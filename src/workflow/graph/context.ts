/**
 * Host-side workflow context helpers, definition cloning/merging, scope & target resolution,
 * execution-policy guards, pipeline worktree targeting, card/graph rendering, and notification
 * routing shared across `src/workflow/graph/*`.
 */

import { existsSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { memberWorktreesDir } from "../../project/paths.js";
import {
	authorizeShellCommand,
	deriveExecutionPolicy,
	WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON,
} from "../../rack/worktree-guard.js";
import {
	authorize,
	checkBossDirectCommandGate,
	checkBossDirectPoolGate,
	locate,
	verifyActorGeneration,
} from "../../team/authz.js";
import {
	actingSuperiorOfDepartment,
	ancestorManagersOf,
	departmentOf,
	isSameOrDirectChildDepartment,
	resolveDepartmentManagerTarget,
} from "../../team/department.js";
import { poolBy, resolvePoolInScope, stripPoolPrefix } from "../../team/pool.js";
import { findMember } from "../../team/team.js";
import type { Role, Team } from "../../team/types.js";
import { applyPresetToNode, type NormalizedWfPreset } from "../../tools/wf-schema.js";
import type { AcceptanceCheckResult } from "../acceptance.js";
import { computeIntegrationDrift } from "../acceptance-runner.js";
import { formatDeliverableItemsIndex } from "../deliverable.js";
import {
	computeWorkflowContentDigest,
	evaluateNodeContentFreshness,
	formatContentRev,
	isWorkflowQuiescent,
	isWriteNode,
	latestWorkflowContentRevision,
	lookupWorkflowContentRev,
	nodeRequiresExplicitVerdict,
	validateNodeId,
	workflowHasMutableContent,
	workflowUsesDrainSnapshots,
	type GraphEdge,
	type GraphNodeInput,
	type GraphNodeRecord,
	type GraphWorkflowHistoryRecord,
	type GraphWorkflowLedger,
	type GraphWorkflowRecord,
	type GraphWorkspaceRef,
} from "../graph-model.js";
import { renderWorkflowGraph } from "../graph-render.js";
import {
	mutateWorkflowLedger,
	ownNode,
	ownWorkflow,
	readWorkflowHistoryMap,
	readWorkflowLedgerDegraded,
	readWorkflowLedgerStrict,
} from "../graph-store.js";
import { isReadOnlyCommand } from "../readonly.js";
import { clipText, readRegularFileSync, redactCommandSecrets } from "../report.js";
import type { AssignedTaskRecord, RuntimeHost } from "../runtime-types.js";
import { readTaskHistoryMap, type TaskHistoryRecord } from "../task-history.js";
import type { NotificationGuard } from "../wait-barrier.js";
import { computeActorReadScope, resolveWorkflowEffectiveActor } from "../wf-read-model.js";
import {
	describeWorkflowSettlementMechanics,
	serializeArchivedWorkflowDefinition,
	serializeLiveWorkflowDefinition,
} from "../wf-snapshot.js";
import {
	checkpointWorktreeCommit,
	createCommitSnapshotWorktree,
	currentBranch,
	formatDeliverWorktreeDiffDetailed,
	git,
	headCommitOf,
	headTreeOf,
	inspectWorkingTreeDirtiness,
	isDepartmentWorktree,
	isScratchWorktree,
	isSnapshotWorktree,
	worktreePath,
	type WorktreeRecord,
} from "../worktree.js";
import {
	hasPendingExternalPure,
	ownEdgeStateOf,
	type TransitionCtx,
} from "./transitions.js";
import {
	MAX_UPSTREAM_FULL_CHARS,
	MAX_UPSTREAM_SUMMARY_CHARS,
	type WorkflowEngineHooks,
} from "./types.js";

const PRIOR_ROUND_MAX_CHARS = 600;
const PRIOR_ROUND_MAX_RISKS = 3;

export function formatRelativeProjectPath(projectRoot: string, filePath: string | undefined): string | undefined {
	if (!filePath?.trim()) return undefined;
	const rel = relative(projectRoot, filePath);
	return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : filePath;
}

/**
 * Render a bounded, M13-redacted `[PRIOR ROUND #N]` summary from `wf.roundsHistory.at(-1)` for entry
 * agent nodes starting round N+1 (skipped for `independent: true` clean-room nodes and intra-round loop
 * re-entries, which already receive `[LOOP FEEDBACK]`).
 */
export function buildPriorRoundBlock(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
	node: GraphNodeRecord,
): string | undefined {
	if (wf.round <= 1 || !wf.roundsHistory?.length) return undefined;
	if (node.independent === true) return undefined;
	if (node.activations > 1) return undefined;
	if (!wf.entryNodes.includes(node.id)) return undefined;

	const prev = wf.roundsHistory[wf.roundsHistory.length - 1];
	if (!prev || prev.nodeSummary.length === 0) return undefined;

	const lines: string[] = [`[PRIOR ROUND #${prev.round} · ${prev.status}]`];
	const riskEntries: Array<{ nodeId: string; priority: number; risk: string }> = [];

	for (const ns of prev.nodeSummary) {
		const who = ns.assignedMember
			? `${host.codenameOf(ns.assignedMember)}`
			: ns.kind === "run"
				? "run"
				: ns.kind;
		const statusTag = ns.verdict ?? ns.state;
		const rawSummary = ns.deliverableBrief?.summary ?? ns.outputSummary ?? "";
		const cleanSummary = rawSummary ? clipText(redactCommandSecrets(rawSummary.replace(/\s+/g, " ").trim()), 110, "…") : "";
		const relPath = formatRelativeProjectPath(host.paths.projectRoot, ns.outputPath);
		const pathTag = relPath ? ` (${redactCommandSecrets(relPath)})` : "";
		const detail = cleanSummary ? `: ${cleanSummary}` : "";
		lines.push(`- ${ns.id} (${who} · ${statusTag})${detail}${pathTag}`);
		const priority = ns.verdict === "fail" || ns.state === "blocked" || ns.state === "failed" ? 0 : 1;
		for (const risk of ns.deliverableBrief?.risks ?? []) {
			const cleanRisk = redactCommandSecrets(risk.replace(/\s+/g, " ").trim());
			if (cleanRisk) riskEntries.push({ nodeId: ns.id, priority, risk: cleanRisk });
		}
	}

	if (riskEntries.length > 0) {
		riskEntries.sort((a, b) => a.priority - b.priority);
		const chosen = riskEntries.slice(0, PRIOR_ROUND_MAX_RISKS);
		lines.push("  risks:");
		for (const item of chosen) {
			lines.push(`  • [${item.nodeId}] ${clipText(item.risk, 100, "…")}`);
		}
		if (riskEntries.length > chosen.length) {
			lines.push(`  • … +${riskEntries.length - chosen.length} more risk(s)`);
		}
	}

	const rendered = lines.join("\n");
	return rendered.length <= PRIOR_ROUND_MAX_CHARS
		? rendered
		: clipText(rendered, PRIOR_ROUND_MAX_CHARS, "…");
}

export function cloneLiveWorkflowDefinitionNodes(existing: GraphWorkflowRecord): {
	nodes: Record<string, GraphNodeInput>;
	edges?: string[];
	output?: string[];
	name?: string;
} {
	const { definition } = serializeLiveWorkflowDefinition(existing);
	const nodes: Record<string, GraphNodeInput> = Object.create(null);
	for (const [nid, defNode] of Object.entries(definition.nodes)) {
		const origNode = ownNode(existing, nid);
		const isPureJoin = defNode.run === undefined && defNode.target === undefined && defNode.join !== undefined;
		nodes[nid] = {
			...(defNode.target !== undefined ? { target: defNode.target } : {}),
			...(defNode.goal !== undefined ? { goal: defNode.goal } : {}),
			...(defNode.run !== undefined ? { run: [...defNode.run] } : {}),
			...(origNode?.integration !== undefined ? { integration: origNode.integration } : {}),
			...(defNode.join !== undefined ? { join: defNode.join } : {}),
			...(defNode.cancelRest === true ? { cancelRest: true } : {}),
			...(defNode.onFail ? { onFail: defNode.onFail } : {}),
			...(defNode.title !== undefined ? { title: defNode.title } : {}),
			...(defNode.context !== undefined ? { context: defNode.context } : {}),
			...(defNode.files !== undefined ? { files: [...defNode.files] } : {}),
			...(defNode.writeScope !== undefined ? { writeScope: [...defNode.writeScope] } : {}),
			...(defNode.readOnly !== undefined ? { readOnly: defNode.readOnly } : {}),
			...(defNode.isolate !== undefined ? { isolate: defNode.isolate } : {}),
			...(defNode.snapshotId ? { snapshotId: defNode.snapshotId } : {}),
			...(origNode?.contextMode !== undefined ? { contextMode: origNode.contextMode } : {}),
			...(defNode.independent !== undefined ? { independent: defNode.independent } : {}),
			// `pipe` is allowed on agent and pure join nodes: run nodes carry `pipe: "none"` in the record, and re-injecting it
			// here would make untouched run nodes fail compileNode ("only accepts run and integration") on any graph edit or clone.
			...((defNode.run === undefined || isPureJoin) && origNode?.pipe && origNode.pipe !== "summary"
				? { pipe: origNode.pipe }
				: {}),
			...(defNode.refs !== undefined ? { refs: [...defNode.refs] } : {}),
			...(defNode.outputSchema !== undefined ? { outputSchema: structuredClone(defNode.outputSchema) } : {}),
		};
	}
	const output = Array.isArray(definition.output)
		? definition.output
		: definition.output
			? [definition.output]
			: undefined;
	return {
		nodes,
		...(definition.edges?.length ? { edges: definition.edges } : {}),
		...(output?.length ? { output } : {}),
		...(definition.name ? { name: definition.name } : {}),
	};
}

/**
 * True when `candidateId` matches an id that gate expansion could allocate for `baseId`'s companion run node.
 * Mirrors allocateGateNodeId: `<base>_gate`, `<prefix>_gate2..999`, or `<prefix>_gate_<n>`.
 */
function isExpandedGateNodeId(baseId: string, candidateId: string): boolean {
	const match = /^(.*)_gate(?:\d+|_\d+)?$/.exec(candidateId);
	if (!match) return false;
	const prefix = match[1]!;
	if (baseId.length <= 42) return prefix === baseId;
	return prefix.length >= 38 && prefix.length <= 42 && baseId.startsWith(prefix);
}

function assertNoExpandedGateReplacement(
	baseNodes: Record<string, GraphNodeInput>,
	nid: string,
	patch: GraphNodeInput,
): void {
	if (patch.gate === undefined) return;
	for (const [candidateId, def] of Object.entries(baseNodes)) {
		if (candidateId !== nid && def.run !== undefined && isExpandedGateNodeId(nid, candidateId)) {
			throw new Error(
				`Node "${nid}": gate shorthand cannot replace already-expanded gate node "${candidateId}"; update the existing { run } node directly (e.g. nodes: { "${candidateId}": { run: [...] } }) instead of setting gate again.`,
			);
		}
	}
}

/**
 * Field-level partial patch of named nodes over a cloned workflow topology:
 * unmentioned nodes keep their full definitions, and mentioned nodes inherit any omitted fields.
 */
export function mergePartialWorkflowNodes(
	baseNodes: Record<string, GraphNodeInput>,
	patchNodes: Record<string, GraphNodeInput>,
	presets?: Record<string, NormalizedWfPreset>,
	nodeUses?: Record<string, string>,
): Record<string, GraphNodeInput> {
	const merged: Record<string, GraphNodeInput> = Object.create(null);
	for (const [nid, base] of Object.entries(baseNodes)) {
		merged[nid] = {
			...base,
			...(base.files ? { files: [...base.files] } : {}),
			...(base.refs ? { refs: [...base.refs] } : {}),
			...(base.writeScope ? { writeScope: [...base.writeScope] } : {}),
			...(Array.isArray(base.run) ? { run: [...base.run] } : {}),
			...(base.gate !== undefined ? { gate: Array.isArray(base.gate) ? [...base.gate] : base.gate } : {}),
			...(base.outputSchema !== undefined ? { outputSchema: structuredClone(base.outputSchema) } : {}),
		};
	}
	for (const [nid, patch] of Object.entries(patchNodes)) {
		const base = merged[nid];
		const useName = nodeUses && Object.hasOwn(nodeUses, nid) ? nodeUses[nid] : undefined;
		if (useName) {
			const preset = presets && Object.hasOwn(presets, useName) ? presets[useName] : undefined;
			if (!preset) throw new Error(`Node "${nid}": unknown preset "${useName}".`);
			assertNoExpandedGateReplacement(baseNodes, nid, patch);
			merged[nid] = applyPresetToNode(nid, patch, useName, preset, base);
			continue;
		}
		if (!base) {
			merged[nid] = {
				...patch,
				...(patch.gate !== undefined ? { gate: Array.isArray(patch.gate) ? [...patch.gate] : patch.gate } : {}),
				...(patch.outputSchema !== undefined ? { outputSchema: structuredClone(patch.outputSchema) } : {}),
			};
			continue;
		}
		if (patch.run !== undefined) {
			const nextIntegration = patch.integration ?? base.integration;
			const nextSnapshotId =
				patch.snapshotId !== undefined ? patch.snapshotId.trim() || undefined : base.snapshotId;
			const nextJoin = patch.join ?? base.join;
			const nextCancelRest = patch.cancelRest ?? base.cancelRest;
			const nextOnFail = patch.onFail ?? base.onFail;
			merged[nid] = {
				run: Array.isArray(patch.run) ? [...patch.run] : patch.run,
				...(nextIntegration !== undefined ? { integration: nextIntegration } : {}),
				...(nextSnapshotId ? { snapshotId: nextSnapshotId } : {}),
				...(nextJoin !== undefined ? { join: nextJoin } : {}),
				...(nextCancelRest !== undefined ? { cancelRest: nextCancelRest } : {}),
				...(nextOnFail !== undefined ? { onFail: nextOnFail } : {}),
				...(patch.gate !== undefined ? { gate: Array.isArray(patch.gate) ? [...patch.gate] : patch.gate } : {}),
				...(patch.outputSchema !== undefined ? { outputSchema: structuredClone(patch.outputSchema) } : {}),
			};
			continue;
		}
		if ((base.run !== undefined || (base.target === undefined && base.join !== undefined)) && patch.target !== undefined) {
			assertNoExpandedGateReplacement(baseNodes, nid, patch);
			merged[nid] = {
				...patch,
				...(patch.gate !== undefined ? { gate: Array.isArray(patch.gate) ? [...patch.gate] : patch.gate } : {}),
				...(patch.outputSchema !== undefined ? { outputSchema: structuredClone(patch.outputSchema) } : {}),
			};
			continue;
		}
		const next: GraphNodeInput = { ...base };
		if (patch.target !== undefined) next.target = patch.target;
		if (patch.goal !== undefined) next.goal = patch.goal;
		if (patch.title !== undefined) {
			if (patch.title.trim()) next.title = patch.title.trim();
			else delete next.title;
		}
		if (patch.context !== undefined) {
			if (patch.context.trim()) next.context = patch.context.trim();
			else delete next.context;
		}
		if (patch.files !== undefined) next.files = [...patch.files];
		if (patch.writeScope !== undefined) next.writeScope = [...patch.writeScope];
		if (patch.refs !== undefined) next.refs = [...patch.refs];
		if (patch.readOnly !== undefined) next.readOnly = patch.readOnly;
		if (patch.isolate !== undefined) next.isolate = patch.isolate;
		if (patch.snapshotId !== undefined) {
			const cleanSnap = patch.snapshotId.trim();
			if (cleanSnap) next.snapshotId = cleanSnap;
			else delete next.snapshotId;
		}
		if (patch.contextMode !== undefined) next.contextMode = patch.contextMode;
		if (patch.independent !== undefined) {
			next.independent = patch.independent;
			if (patch.independent === true && base.independent !== true) {
				if (patch.pipe === undefined && next.pipe && next.pipe !== "none") delete next.pipe;
				if (patch.contextMode === undefined && next.contextMode === "continue") delete next.contextMode;
			}
		}
		if (patch.pipe !== undefined) next.pipe = patch.pipe;
		if (patch.integration !== undefined) next.integration = patch.integration;
		if (patch.join !== undefined) next.join = patch.join;
		if (patch.cancelRest !== undefined) next.cancelRest = patch.cancelRest;
		if (patch.onFail !== undefined) next.onFail = patch.onFail;
		if (patch.gate !== undefined) {
			assertNoExpandedGateReplacement(baseNodes, nid, patch);
			next.gate = Array.isArray(patch.gate) ? [...patch.gate] : patch.gate;
		}
		if (patch.outputSchema !== undefined) next.outputSchema = structuredClone(patch.outputSchema);
		merged[nid] = next;
	}
	return merged;
}

export function cloneArchivedWorkflowDefinitionNodes(hist: GraphWorkflowHistoryRecord):
	| {
			ok: true;
			nodes: Record<string, GraphNodeInput>;
			edges?: string[];
			output?: string[];
			name?: string;
			entryNodes: string[];
	  }
	| { ok: false; message: string } {
	if (!hist.topology) {
		return {
			ok: false,
			message: `Archived workflow "${hist.id}" predates topology snapshots and cannot be cloned via fromWfId.`,
		};
	}
	const snap = serializeArchivedWorkflowDefinition(hist);
	const nodes: Record<string, GraphNodeInput> = Object.create(null);
	for (const [nid, defNode] of Object.entries(snap.definition.nodes)) {
		const origNode = Object.hasOwn(hist.topology.nodes, nid) ? hist.topology.nodes[nid] : undefined;
		const isPureJoin = defNode.run === undefined && defNode.target === undefined && defNode.join !== undefined;
		nodes[nid] = {
			...(defNode.target !== undefined ? { target: defNode.target } : {}),
			...(defNode.goal !== undefined ? { goal: defNode.goal } : {}),
			...(defNode.run !== undefined ? { run: [...defNode.run] } : {}),
			...(origNode?.integration !== undefined ? { integration: origNode.integration } : {}),
			...(defNode.join !== undefined ? { join: defNode.join } : {}),
			...(defNode.cancelRest === true ? { cancelRest: true } : {}),
			...(defNode.onFail ? { onFail: defNode.onFail } : {}),
			...(defNode.title !== undefined ? { title: defNode.title } : {}),
			...(defNode.files !== undefined ? { files: [...defNode.files] } : {}),
			...(defNode.writeScope !== undefined ? { writeScope: [...defNode.writeScope] } : {}),
			...(defNode.readOnly !== undefined ? { readOnly: defNode.readOnly } : {}),
			...(defNode.isolate !== undefined ? { isolate: defNode.isolate } : {}),
			...(defNode.snapshotId ? { snapshotId: defNode.snapshotId } : {}),
			...(origNode?.contextMode !== undefined ? { contextMode: origNode.contextMode } : {}),
			...(defNode.independent !== undefined ? { independent: defNode.independent } : {}),
			// `pipe` is allowed on agent and pure join nodes (never on run nodes).
			...((defNode.run === undefined || isPureJoin) && origNode?.pipe && origNode.pipe !== "summary"
				? { pipe: origNode.pipe }
				: {}),
			...(defNode.refs !== undefined ? { refs: [...defNode.refs] } : {}),
			...(defNode.outputSchema !== undefined ? { outputSchema: structuredClone(defNode.outputSchema) } : {}),
		};
	}
	const output = Array.isArray(snap.definition.output)
		? snap.definition.output
		: snap.definition.output
			? [snap.definition.output]
			: undefined;
	return {
		ok: true,
		nodes,
		...(snap.definition.edges?.length ? { edges: snap.definition.edges } : {}),
		...(output?.length ? { output } : {}),
		...(snap.definition.name ? { name: snap.definition.name } : {}),
		entryNodes: [...hist.topology.entryNodes],
	};
}

// ---------------------------------------------------------------------------
// Scope, authorization & external upstream lookups
// ---------------------------------------------------------------------------

/** Refusal reason when a session-bound workflow request comes from a stale generation (`undefined` = allowed / no session). */
export function staleWorkflowActor(host: RuntimeHost, actor: string, actorGeneration?: number): string | undefined {
	if (actorGeneration === undefined) return undefined;
	const verdict = verifyActorGeneration(host.reload(), actor, actorGeneration);
	return verdict.ok ? undefined : (verdict.reason ?? "Refused: the member session belongs to a previous generation");
}

export function resolveActorScope(
	team: Team,
	actor: string,
): { ok: true; owner: string; ownerDepartment: string } | { ok: false; message: string } {
	if (actor === "boss") return { ok: true, owner: "boss", ownerDepartment: "" };
	const loc = locate(team, actor);
	if (!loc) return { ok: false, message: `Refused: actor "${actor}" is not on the team roster.` };
	const verdict = authorize(team, { from: actor, action: "workflow", department: loc.department ?? "" });
	if (!verdict.ok) return { ok: false, message: verdict.reason ?? "workflow action refused" };
	return { ok: true, owner: loc.name, ownerDepartment: loc.department ?? "" };
}

export function resolveTargetInScope(
	team: Team,
	actor: string,
	ownerDepartment: string,
	rawTarget: string,
	overrideManager = false,
): { ok: true; canonical: string; readOnlyRole: boolean; role: string } | { ok: false; message: string } {
	const trimmed = rawTarget.trim();
	if (!trimmed) return { ok: false, message: "Workflow node target must be non-empty." };
	const pool = resolvePoolInScope(team, trimmed, ownerDepartment);
	const deptTarget = resolveDepartmentManagerTarget(team, trimmed);
	const member = locate(team, trimmed);
	const prefix = stripPoolPrefix(trimmed);
	// Member ids/codenames and pool names share one target namespace (same fail-closed rule as createTask): a legacy
	// roster holding both must refuse a bare target at workflow creation instead of writing a workflow whose dispatch fails.
	if (pool && member && !prefix.explicitPrefix) {
		return {
			ok: false,
			message: `Refused: workflow target "${trimmed}" matches both member ${member.codename}(${member.name}) and pool "${pool.name}"; use "pool:${pool.name}" to target the pool or rename one of them.`,
		};
	}
	if (pool) {
		if (actor === "boss") {
			const gateReason = checkBossDirectPoolGate(team, pool, "create_wf", overrideManager);
			if (gateReason) return { ok: false, message: gateReason };
		}
		return {
			ok: true,
			// Keep an explicit `pool:` prefix so dispatch resolves the pool rather than re-hitting the ambiguous bare name.
			canonical: prefix.explicitPrefix ? `pool:${pool.name}` : pool.name,
			readOnlyRole: pool.role === "reviewer" || pool.role === "explorer",
			role: pool.role,
		};
	}
	if (deptTarget) {
		if (
			!deptTarget.explicitPrefix &&
			member &&
			(!deptTarget.ok || deptTarget.manager.name !== member.name)
		) {
			return {
				ok: false,
				message: `Refused: workflow target "${trimmed}" matches both member ${member.codename}(${member.name}) and department "${deptTarget.department}"; use "${member.name}" for the member or "dept:${deptTarget.department}" to route to the department's manager.`,
			};
		}
		if (!deptTarget.ok) {
			return { ok: false, message: deptTarget.reason };
		}
		const mgr = deptTarget.manager;
		const auth = authorize(team, { from: actor, action: "create_task", target: mgr.name });
		if (!auth.ok) return { ok: false, message: auth.reason ?? `Cannot target department "${deptTarget.department}" from ${actor}.` };
		if (actor === "boss") {
			const gateReason = checkBossDirectCommandGate(team, mgr.name, "create_wf", overrideManager);
			if (gateReason) return { ok: false, message: gateReason };
		}
		return {
			ok: true,
			canonical: mgr.name,
			readOnlyRole: false,
			role: mgr.role,
		};
	}
	if (!member) {
		const lowered = trimmed.toLowerCase();
		const ambiguous = Object.values(team.members).filter(
			(m) => m.name.trim().toLowerCase() === lowered || m.codename.trim().toLowerCase() === lowered,
		);
		if (ambiguous.length > 1) {
			const choices = ambiguous.map((m) => (m.codename === m.name ? m.name : `${m.codename}(${m.name})`)).join(", ");
			return {
				ok: false,
				message: `Refused: workflow target "${trimmed}" is ambiguous (case-insensitive match: ${choices}); pass the exact member name.`,
			};
		}
		const known = Object.keys(team.members).join(", ") || "(none)";
		return {
			ok: false,
			message: `Workflow target "${trimmed}" not found (team: ${known}).`,
		};
	}
	const auth = authorize(team, { from: actor, action: "create_task", target: member.name });
	if (!auth.ok) return { ok: false, message: auth.reason ?? `Cannot target "${trimmed}" from ${actor}.` };
	if (actor === "boss") {
		const gateReason = checkBossDirectCommandGate(team, member.name, "create_wf", overrideManager);
		if (gateReason) return { ok: false, message: gateReason };
	}
	return {
		ok: true,
		canonical: member.name,
		readOnlyRole: member.role === "reviewer" || member.role === "explorer",
		role: member.role,
	};
}

export function canonicalizeNodes(
	team: Team,
	actor: string,
	ownerDepartment: string,
	nodes: Record<string, GraphNodeInput>,
	overrideManager = false,
): { ok: true; nodes: Record<string, GraphNodeInput>; readOnlyTargets: Set<string> } | { ok: false; message: string } {
	const out: Record<string, GraphNodeInput> = Object.create(null);
	const readOnlyTargets = new Set<string>();
	for (const [rawId, def] of Object.entries(nodes)) {
		let id: string;
		try {
			id = validateNodeId(rawId);
		} catch (error) {
			return { ok: false, message: (error as Error).message };
		}
		const cloned = { ...def };
		if (cloned.target) {
			const resolved = resolveTargetInScope(team, actor, ownerDepartment, cloned.target, overrideManager);
			if (!resolved.ok) return { ok: false, message: `Node "${id}": ${resolved.message}` };
			cloned.target = resolved.canonical;
			if (resolved.readOnlyRole) readOnlyTargets.add(resolved.canonical);
		}
		out[id] = cloned;
	}
	return { ok: true, nodes: out, readOnlyTargets };
}

export function buildWfHistoryMap(host: RuntimeHost): ReadonlyMap<string, GraphWorkflowHistoryRecord> {
	return readWorkflowHistoryMap(host.paths);
}

export function buildTaskHistoryMap(host: RuntimeHost): ReadonlyMap<string, TaskHistoryRecord> {
	try {
		// Full history: external upstream edges, refs and late step-settlement lookups must resolve task ids older than the
		// bounded display window (`readTaskHistory` keeps only the newest 200 rows).
		return readTaskHistoryMap(host.paths, true);
	} catch {
		// Unreadable history degrades like before instead of aborting workflow creation/wake-up; a genuinely missing
		// source stays unresolved rather than being resolved from a truncated window.
		return readTaskHistoryMap(host.paths, false);
	}
}

export function lookupExternalSourceFromLedger(
	host: RuntimeHost,
	liveLedger: GraphWorkflowLedger,
	sourceId: string,
	wfHistoryMap: ReadonlyMap<string, GraphWorkflowHistoryRecord>,
	taskHistoryMap: ReadonlyMap<string, TaskHistoryRecord>,
): {
	liveWf?: GraphWorkflowRecord;
	histWf?: GraphWorkflowHistoryRecord;
	liveTask?: AssignedTaskRecord;
	histTask?: TaskHistoryRecord;
} {
	const liveWf = ownWorkflow(liveLedger, sourceId);
	if (liveWf) return { liveWf };
	const histWf = wfHistoryMap.get(sourceId);
	if (histWf) return { histWf };
	const liveTask = host.assignedTasks.get(sourceId);
	if (liveTask) return { liveTask };
	const histTask = taskHistoryMap.get(sourceId);
	return histTask ? { histTask } : {};
}

export function lookupExternalSource(
	host: RuntimeHost,
	sourceId: string,
	wfHistoryMap: ReadonlyMap<string, GraphWorkflowHistoryRecord>,
	taskHistoryMap: ReadonlyMap<string, TaskHistoryRecord>,
): {
	liveWf?: GraphWorkflowRecord;
	histWf?: GraphWorkflowHistoryRecord;
	liveTask?: AssignedTaskRecord;
	histTask?: TaskHistoryRecord;
} {
	return lookupExternalSourceFromLedger(host, readWorkflowLedgerStrict(host.paths), sourceId, wfHistoryMap, taskHistoryMap);
}

/**
 * Build a pure `TransitionCtx` bound to the already-loaded `liveLedger` inside `mutateWorkflowLedger`
 * and pre-sampled history maps so in-lock transitions perform ZERO disk or git I/O.
 */
export function createTransitionCtx(
	host: RuntimeHost,
	liveLedger: GraphWorkflowLedger,
	wfHistoryMap: ReadonlyMap<string, GraphWorkflowHistoryRecord>,
	taskHistoryMap: ReadonlyMap<string, TaskHistoryRecord>,
	now: number,
): TransitionCtx {
	return {
		now,
		codenameOf: (memberName) => host.codenameOf(memberName),
		lookupExternal: (sourceId) =>
			lookupExternalSourceFromLedger(host, liveLedger, sourceId, wfHistoryMap, taskHistoryMap),
	};
}

export function hasPendingExternal(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
	snapshots?: {
		liveLedger?: GraphWorkflowLedger;
		wfHist?: ReadonlyMap<string, GraphWorkflowHistoryRecord>;
		taskHist?: ReadonlyMap<string, TaskHistoryRecord>;
	},
): boolean {
	let liveLedger = snapshots?.liveLedger;
	let wfHist = snapshots?.wfHist;
	let taskHist = snapshots?.taskHist;
	return hasPendingExternalPure(wf, {
		liveLedger: () => {
			liveLedger ??= readWorkflowLedgerStrict(host.paths);
			return liveLedger;
		},
		hasLiveTask: (sourceId) => host.pending.has(sourceId) || host.assignedTasks.has(sourceId),
		hasHistWf: (sourceId) => {
			wfHist ??= buildWfHistoryMap(host);
			return wfHist.has(sourceId);
		},
		hasHistTask: (sourceId) => {
			taskHist ??= buildTaskHistoryMap(host);
			return taskHist.has(sourceId);
		},
	});
}

/** True when every live workflow node is read-only (run gates or read-only agents); undefined when empty. */
export function liveWorkflowIsReadOnly(wf: Pick<GraphWorkflowRecord, "nodeOrder" | "nodes">): boolean | undefined {
	if (wf.nodeOrder.length === 0) return undefined;
	return !wf.nodeOrder.some((id) => isWriteNode(wf.nodes[id]));
}

/**
 * Read-only verdict for an archived workflow: the archived topology records each node's readOnly/run kind.
 * Legacy archives without topology only reveal run-only pipelines; anything else is unknown and keeps the old `always` default.
 */
export function archivedWorkflowIsReadOnly(hist: GraphWorkflowHistoryRecord): boolean | undefined {
	if (hist.topology) {
		const nodes = Object.values(hist.topology.nodes);
		if (nodes.length > 0) {
			return !nodes.some(
				(node) =>
					!node.readOnly &&
					!(node.run && node.run.length > 0) &&
					!(node.target === undefined && node.join !== undefined),
			);
		}
	}
	if (hist.nodeSummary.length > 0 && hist.nodeSummary.every((node) => node.kind === "run" || node.kind === "join")) {
		return true;
	}
	return undefined;
}

/** Read-only verdict from the real task record/history markers (never from worktree presence). */
export function taskIsReadOnly(
	rec: {
		readOnly?: boolean;
		run?: { readOnly?: boolean };
		independent?: boolean;
		reviewOf?: string;
		targetRole?: Role;
	},
	liveRole?: Role,
): boolean {
	if (rec.readOnly === true || rec.run?.readOnly === true) return true;
	if (rec.independent === true || rec.reviewOf !== undefined) return true;
	const role = rec.targetRole ?? liveRole;
	return role === "reviewer" || role === "explorer";
}

export function externalWfResolver(
	host: RuntimeHost,
	wfHistoryMap: ReadonlyMap<string, GraphWorkflowHistoryRecord>,
	taskHistoryMap: ReadonlyMap<string, TaskHistoryRecord>,
) {
	return (sourceId: string): { readOnly?: boolean } | undefined => {
		const ext = lookupExternalSource(host, sourceId, wfHistoryMap, taskHistoryMap);
		if (ext.liveWf) return { readOnly: liveWorkflowIsReadOnly(ext.liveWf) === true };
		if (ext.histWf) return { readOnly: archivedWorkflowIsReadOnly(ext.histWf) === true };
		if (ext.liveTask) return { readOnly: taskIsReadOnly(ext.liveTask, host.team.members[ext.liveTask.target]?.role) };
		if (ext.histTask) return { readOnly: taskIsReadOnly(ext.histTask) };
		return undefined;
	};
}

// ---------------------------------------------------------------------------
// Content digest & audit notes (outside the lock)
// ---------------------------------------------------------------------------

export function sampleWorkflowLiveDigest(host: RuntimeHost, wf: GraphWorkflowRecord): string | undefined {
	if (wf.worktreeId) {
		const wt = host.worktreeOf(wf.worktreeId);
		if (!wt || isDepartmentWorktree(wt) || !existsSync(wt.path)) return undefined;
		return computeWorkflowContentDigest(wf, { worktreePath: wt.path });
	}
	if (!workflowHasMutableContent(wf)) return undefined;
	return computeWorkflowContentDigest(wf, {
		projectRoot: host.paths.projectRoot,
		membersRoot: host.paths.members,
	});
}

export function buildStaleSettlementAuditNote(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
): string | undefined {
	if (!workflowHasMutableContent(wf)) return undefined;
	const liveDigest = sampleWorkflowLiveDigest(host, wf);
	const currentRev =
		lookupWorkflowContentRev(wf, liveDigest) ??
		wf.contentRevisions?.[wf.contentRevisions.length - 1]?.rev;
	const currentLabel = formatContentRev(currentRev);
	const staleChecks: string[] = [];
	const staleEvals: string[] = [];
	for (const id of wf.nodeOrder) {
		const n = ownNode(wf, id);
		if (!n || n.state === "skipped" || n.state === "waiting" || n.state === "cancelled") continue;
		if (n.kind === "run" && n.gateResults?.length) {
			const freshness = evaluateNodeContentFreshness(wf, n, liveDigest);
			if (freshness === "stale") {
				const revLabel = formatContentRev(n.artifactRev);
				staleChecks.push(revLabel ? `${n.id} @${revLabel}` : n.id);
			}
			continue;
		}
		if (n.kind === "agent" && n.readOnly && (n.verdict !== undefined || nodeRequiresExplicitVerdict(wf, n))) {
			const freshness = evaluateNodeContentFreshness(wf, n, liveDigest);
			if (freshness === "stale") {
				const revLabel = formatContentRev(n.artifactRev);
				staleEvals.push(revLabel ? `${n.id} @${revLabel}` : n.id);
			}
		}
	}
	if (staleChecks.length === 0 && staleEvals.length === 0) return undefined;
	const parts: string[] = [];
	if (staleChecks.length > 0) parts.push(`stale check (${staleChecks.join(", ")})`);
	if (staleEvals.length > 0) parts.push(`stale evaluation (${staleEvals.join(", ")})`);
	const atPart = currentLabel ? ` at ${currentLabel}` : "";
	return `Note: landed${atPart} with ${parts.join(" and ")}`;
}

// ---------------------------------------------------------------------------
// Prompt context building & run-node execution guards (outside the lock)
// ---------------------------------------------------------------------------

export function resolveAbsPath(host: RuntimeHost, rawPath: string | undefined): string | undefined {
	if (!rawPath?.trim()) return undefined;
	return isAbsolute(rawPath) ? rawPath : resolve(host.paths.projectRoot, rawPath);
}

export function sampleNodeWorkspaceRef(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
	senderName?: string,
): GraphWorkspaceRef {
	if (wf.worktreeId) {
		const wt = host.worktreeOf(wf.worktreeId);
		if (wt && !isDepartmentWorktree(wt) && existsSync(wt.path)) {
			const commit = headCommitOf(wt.path);
			const branch = currentBranch(wt.path) ?? wt.branch;
			return {
				kind: "pipeline",
				worktreeId: wt.taskId,
				path: wt.path,
				...(branch ? { branch } : {}),
				...(commit ? { commit } : {}),
			};
		}
	}
	if (wf.parentWorktreeId) {
		const parentWt = host.worktreeOf(wf.parentWorktreeId);
		if (parentWt && !isDepartmentWorktree(parentWt) && existsSync(parentWt.path)) {
			const commit = headCommitOf(parentWt.path);
			const branch = currentBranch(parentWt.path) ?? parentWt.branch;
			return {
				kind: "pipeline",
				worktreeId: parentWt.taskId,
				path: parentWt.path,
				...(branch ? { branch } : {}),
				...(commit ? { commit } : {}),
			};
		}
	}
	const senderMember = senderName ? findMember(host.reload(), senderName) : undefined;
	if (senderMember?.role === "manager" && senderMember.department) {
		const deptWt = host.departmentWorktreeOf(senderMember.department);
		if (deptWt && existsSync(deptWt.path)) {
			const commit = headCommitOf(deptWt.path);
			const branch = currentBranch(deptWt.path) ?? deptWt.branch;
			return {
				kind: "department",
				worktreeId: deptWt.taskId,
				path: deptWt.path,
				...(branch ? { branch } : {}),
				...(commit ? { commit } : {}),
			};
		}
	}
	if (wf.ownerDepartment) {
		const deptWt = host.departmentWorktreeOf(wf.ownerDepartment);
		if (deptWt && existsSync(deptWt.path)) {
			const commit = headCommitOf(deptWt.path);
			const branch = currentBranch(deptWt.path) ?? deptWt.branch;
			return {
				kind: "department",
				worktreeId: deptWt.taskId,
				path: deptWt.path,
				...(branch ? { branch } : {}),
				...(commit ? { commit } : {}),
			};
		}
	}
	const rootBranch = currentBranch(host.cwd);
	const rootCommit = headCommitOf(host.cwd);
	return {
		kind: "root",
		path: host.cwd,
		...(rootBranch ? { branch: rootBranch } : {}),
		...(rootCommit ? { commit: rootCommit } : {}),
	};
}

interface ResolvedLiveWorkspace {
	ws: GraphWorkspaceRef;
	worktree?: WorktreeRecord;
	liveHead?: string;
	drifted: boolean;
}

function resolveLiveWorkspaceFromRef(
	host: RuntimeHost,
	ws: GraphWorkspaceRef | undefined,
): ResolvedLiveWorkspace | undefined {
	if (!ws?.path || !existsSync(ws.path)) return undefined;
	let worktree: WorktreeRecord | undefined;
	if (ws.worktreeId) {
		const found = host.worktreeOf(ws.worktreeId);
		if (!found || found.path !== ws.path || !existsSync(found.path)) return undefined;
		if (isScratchWorktree(found) || isSnapshotWorktree(found)) return undefined;
		worktree = found;
	}
	const liveHead = headCommitOf(ws.path);
	const drifted = Boolean(ws.commit && liveHead && liveHead !== ws.commit);
	return { ws, ...(worktree ? { worktree } : {}), ...(liveHead ? { liveHead } : {}), drifted };
}

function formatWorkspaceRefTag(
	ws: GraphWorkspaceRef,
	live?: ResolvedLiveWorkspace,
): string {
	const shortCommit = ws.commit ? ws.commit.slice(0, 8) : undefined;
	const refParts: string[] = [];
	if (ws.branch && shortCommit) refParts.push(`${ws.branch}@${shortCommit}`);
	else if (ws.branch) refParts.push(ws.branch);
	else if (shortCommit) refParts.push(shortCommit);
	if (ws.contentRev) refParts.push(`c${ws.contentRev}`);
	if (live?.drifted && live.liveHead) {
		refParts.push(`drifted: HEAD=${live.liveHead.slice(0, 8)}`);
	}
	return refParts.length > 0 ? `${ws.path} (${refParts.join(", ")})` : ws.path;
}

/**
 * Resolve an unambiguous live upstream workspace across a workflow's external incoming edges (`wf-A -> wf-B`).
 * Returns `undefined` when there are 0 live upstream workspaces or multiple distinct workspace directories
 * (fail-closed: never guess between conflicting upstream workspaces).
 */
function resolveUniqueExternalUpstreamWorkspace(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
	wfHistoryMap?: ReadonlyMap<string, GraphWorkflowHistoryRecord>,
): ResolvedLiveWorkspace | undefined {
	const externalEdges = wf.edges.filter((e) => !e.back && !ownNode(wf, e.from));
	if (externalEdges.length === 0) return undefined;
	const firedExternal = externalEdges.filter((e) => ownEdgeStateOf(wf, e.id)?.token === "fired");
	const edgesToInspect = firedExternal.length > 0 ? firedExternal : externalEdges;
	const liveLedger = readWorkflowLedgerStrict(host.paths);
	const histMap = wfHistoryMap ?? buildWfHistoryMap(host);
	const resolvedByPath = new Map<string, ResolvedLiveWorkspace>();
	for (const e of edgesToInspect) {
		let candidateWs: GraphWorkspaceRef | undefined;
		const liveSrc = ownWorkflow(liveLedger, e.from);
		if (liveSrc) {
			const refNode = e.ref ? ownNode(liveSrc, e.ref) : undefined;
			candidateWs = refNode?.workspace ?? liveSrc.workspace;
			if (!candidateWs && liveSrc.worktreeId) {
				const wt = host.worktreeOf(liveSrc.worktreeId);
				if (wt && !isDepartmentWorktree(wt) && existsSync(wt.path)) {
					candidateWs = {
						kind: "pipeline",
						worktreeId: wt.taskId,
						path: wt.path,
						branch: currentBranch(wt.path) ?? wt.branch,
						commit: headCommitOf(wt.path),
					};
				}
			}
		} else {
			const histSrc = histMap.get(e.from);
			if (histSrc) {
				const refNode = e.ref ? histSrc.nodeSummary.find((n) => n.id === e.ref) : undefined;
				candidateWs = refNode?.workspace ?? histSrc.workspace;
			}
		}
		if (!candidateWs || candidateWs.kind === "root") continue;
		const resolved = resolveLiveWorkspaceFromRef(host, candidateWs);
		if (!resolved) continue;
		resolvedByPath.set(resolved.ws.path, resolved);
		if (resolvedByPath.size > 1) return undefined;
	}
	return resolvedByPath.size === 1 ? [...resolvedByPath.values()][0] : undefined;
}

export function buildUpstreamPipeBlock(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
	node: GraphNodeRecord,
	wfHistoryMap: ReadonlyMap<string, GraphWorkflowHistoryRecord>,
	taskHistoryMap: ReadonlyMap<string, TaskHistoryRecord>,
): string | undefined {
	const directIncoming = wf.edges.filter(
		(e) =>
			e.to === node.id &&
			ownEdgeStateOf(wf, e.id)?.token === "fired" &&
			(!e.back || e.id === node.enteredVia || Boolean(node.enteredViaEdges?.includes(e.id))),
	);
	// Expand 0-token `kind === "join"` barrier/quorum nodes transparently so downstream consumers receive
	// the actual upstream deliverables that satisfied (or, on a `fail` / back-edge route, failed) the join.
	interface EffectivePipeHop {
		edge: (typeof wf.edges)[number];
		mode: "summary" | "full";
		loopFeedback: boolean;
	}
	const effectiveHops: EffectivePipeHop[] = [];
	const expandHop = (
		edge: (typeof wf.edges)[number],
		inheritedMode: "summary" | "full" | "none",
		loopFeedback: boolean,
		visitedJoins: Set<string>,
	): void => {
		const mode = edge.pipe ?? inheritedMode;
		if (mode === "none") return;
		const up = ownNode(wf, edge.from);
		if (up && up.kind === "join") {
			if (up.pipe === "none" || visitedJoins.has(up.id)) return;
			const nextVisited = new Set(visitedJoins);
			nextVisited.add(up.id);
			const nextMode: "summary" | "full" =
				edge.pipe !== undefined ? mode : up.pipe === "full" ? "full" : mode;
			const wantFailedFeeders = edge.when === "fail" || loopFeedback;
			const joinIncoming = wf.edges.filter((je) => {
				if (je.back || je.to !== up.id) return false;
				const tok = ownEdgeStateOf(wf, je.id)?.token;
				if (wantFailedFeeders) {
					if (tok !== "skipped") return false;
					const src = ownNode(wf, je.from);
					return Boolean(!src || src.state !== "skipped");
				}
				return tok === "fired";
			});
			if (joinIncoming.length > 0) {
				for (const je of joinIncoming) {
					expandHop(je, nextMode, loopFeedback, nextVisited);
				}
				return;
			}
		}
		effectiveHops.push({ edge, mode, loopFeedback });
	};
	for (const edge of directIncoming) {
		expandHop(edge, node.pipe, edge.back, new Set());
	}

	const entries: string[] = [];
	const seen = new Set<string>();
	for (const { edge, mode, loopFeedback } of effectiveHops) {
		const key = `${edge.from}#${edge.ref ?? ""}`;
		if (seen.has(key)) continue;
		seen.add(key);

		const up = ownNode(wf, edge.from);
		let label = edge.from;
		let verdictText = "";
		let summaryText = "";
		let absPath: string | undefined;
		let upstreamWs: GraphWorkspaceRef | undefined;
		let upstreamData: Record<string, unknown> | undefined;
		if (up) {
			const who = up.assignedMember ? host.codenameOf(up.assignedMember) : up.target;
			label = `${up.id} (${up.kind}${who ? ` · ${who}` : ""}${up.taskId ? ` · ${up.taskId}` : ""})`;
			if (up.verdict) verdictText = ` · verdict=${up.verdict}`;
			summaryText = up.outputSummary?.trim() ?? "";
			absPath = resolveAbsPath(host, up.outputPath);
			upstreamWs = up.workspace;
			upstreamData = up.outputData;
		} else {
			const ext = lookupExternalSource(host, edge.from, wfHistoryMap, taskHistoryMap);
			if (ext.liveWf) {
				const refNode = edge.ref ? ownNode(ext.liveWf, edge.ref) : undefined;
				if (refNode) {
					const who = refNode.assignedMember ? host.codenameOf(refNode.assignedMember) : refNode.target;
					label = `${ext.liveWf.id}/${refNode.id}${who ? ` (${who})` : ""}`;
					if (refNode.verdict) verdictText = ` · verdict=${refNode.verdict}`;
					summaryText = refNode.deliverableBrief?.summary ?? refNode.outputSummary ?? "";
					absPath = resolveAbsPath(host, refNode.outputPath);
					upstreamWs = refNode.workspace ?? ext.liveWf.workspace;
					upstreamData = refNode.outputData;
				} else {
					label = `${ext.liveWf.id}${ext.liveWf.name ? ` (${ext.liveWf.name})` : ""}`;
					const lastOut = ext.liveWf.outputNodes
						.map((nid) => ownNode(ext.liveWf!, nid))
						.find((n) => n?.outputSummary || n?.outputPath || n?.outputData);
					summaryText = lastOut?.outputSummary ?? "";
					absPath = resolveAbsPath(host, lastOut?.outputPath);
					upstreamWs = ext.liveWf.workspace ?? lastOut?.workspace;
					upstreamData = lastOut?.outputData;
				}
			} else if (ext.histWf) {
				const refNode = edge.ref ? ext.histWf.nodeSummary.find((n) => n.id === edge.ref) : undefined;
				if (refNode) {
					const who = refNode.assignedMember ? host.codenameOf(refNode.assignedMember) : undefined;
					label = `${ext.histWf.id}/${refNode.id}${who ? ` (${who})` : ""}`;
					if (refNode.verdict) verdictText = ` · verdict=${refNode.verdict}`;
					summaryText = refNode.deliverableBrief?.summary ?? refNode.outputSummary ?? "";
					absPath = resolveAbsPath(host, refNode.outputPath);
					upstreamWs = refNode.workspace ?? ext.histWf.workspace;
					upstreamData = refNode.outputData;
				} else {
					label = `${ext.histWf.id}${ext.histWf.name ? ` (${ext.histWf.name})` : ""}`;
					const lastOut = ext.histWf.nodeSummary
						.slice()
						.reverse()
						.find((n) => n.outputSummary || n.outputPath || n.outputData);
					summaryText = lastOut?.outputSummary ?? "";
					absPath = resolveAbsPath(host, lastOut?.outputPath);
					upstreamWs = ext.histWf.workspace ?? lastOut?.workspace;
					upstreamData = lastOut?.outputData;
				}
			} else if (ext.liveTask) {
				label = `${ext.liveTask.taskId} (${host.codenameOf(ext.liveTask.target)})`;
				if (ext.liveTask.deliverableVerdict) verdictText = ` · verdict=${ext.liveTask.deliverableVerdict}`;
				summaryText = ext.liveTask.lastReportText?.trim() ?? "";
				absPath = resolveAbsPath(host, ext.liveTask.deliverablePath ?? ext.liveTask.reportPath);
			} else if (ext.histTask) {
				label = `${ext.histTask.taskId} (${ext.histTask.targetLabel})`;
				summaryText = ext.histTask.summary?.trim() ?? "";
				absPath = resolveAbsPath(host, ext.histTask.deliverablePath ?? ext.histTask.reportPath);
			}
		}
		const refTag = edge.ref ? ` · ref #${edge.ref}` : "";
		const loopTag = loopFeedback ? " · loop feedback" : "";
		const lines = [`- ${label}${verdictText}${refTag}${loopTag}`];
		if (upstreamWs && upstreamWs.kind !== "root") {
			const live = resolveLiveWorkspaceFromRef(host, upstreamWs);
			lines.push(`  workspace: ${formatWorkspaceRefTag(upstreamWs, live)}`);
		}
		if (mode === "full" && absPath) {
			const text = readRegularFileSync(absPath);
			const raw = text === undefined ? undefined : redactCommandSecrets(text.trim());
			if (raw) lines.push(`  output:\n${clipText(raw, MAX_UPSTREAM_FULL_CHARS, "\n… [truncated]")}`);
			else if (summaryText) lines.push(`  summary: ${clipText(redactCommandSecrets(summaryText), MAX_UPSTREAM_SUMMARY_CHARS, "…")}`);
		} else if (summaryText) {
			lines.push(`  summary: ${clipText(redactCommandSecrets(summaryText), MAX_UPSTREAM_SUMMARY_CHARS, "…")}`);
		}
		if (upstreamData) {
			lines.push(`  data: ${clipText(JSON.stringify(upstreamData), 1_500, "…")}`);
		}
		if (absPath) lines.push(`  deliverable: ${absPath}`);
		entries.push(lines.join("\n"));
	}
	return entries.length ? `[UPSTREAM]\n${entries.join("\n")}` : undefined;
}

export interface PinnedDrainSnapshotInfo {
	record: WorktreeRecord;
	commit: string;
	rev?: number;
}

/**
 * Materialize or reuse a shared immutable detached-HEAD `kind: "snapshot"` worktree for the current
 * pipeline worktree commit (`snap-<wfId>-<sha10>`) when `wf` uses `drain` / `onFail: "drain"`.
 */
export function ensureWorkflowDrainSnapshot(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
): PinnedDrainSnapshotInfo | undefined {
	if (!workflowUsesDrainSnapshots(wf)) return undefined;
	const ownWtId = wf.worktreeId ?? wf.parentWorktreeId;
	if (!ownWtId) return undefined;
	const wt = host.worktreeOf(ownWtId);
	if (!wt || isDepartmentWorktree(wt) || !existsSync(wt.path)) return undefined;

	// Ensure uncommitted project edits are checkpointed onto HEAD so the detached snapshot reflects the exact live content.
	checkpointWorktreeCommit(wt.path, `ordon(${wf.id}/snapshot): pin drain evaluation snapshot`);
	const commit = headCommitOf(wt.path);
	if (!commit) return undefined;

	const liveDigest = computeWorkflowContentDigest(wf, { worktreePath: wt.path });
	const rev = lookupWorkflowContentRev(wf, liveDigest) ?? latestWorkflowContentRevision(wf)?.rev;
	const snapshotId = `snap-${wf.id}-${commit.slice(0, 10)}`;
	const existing = host.worktreeOf(snapshotId);
	if (existing && isSnapshotWorktree(existing) && existsSync(existing.path)) {
		return { record: existing, commit, ...(rev !== undefined ? { rev } : {}) };
	}
	try {
		const created = createCommitSnapshotWorktree({
			root: wt.root || host.cwd,
			stateRoot: wt.stateRoot ?? host.cwd,
			teamName: host.paths.teamName,
			snapshotId,
			sourceDir: wt.path,
			commitSha: commit,
			baseBranch: wt.base,
			baseCommit: wt.baseCommit ?? commit,
			workflowId: wf.id,
			owner: wf.owner,
			...(wf.ownerDepartment ? { department: wf.ownerDepartment } : {}),
			...(wt.parentPath ? { parentPath: wt.parentPath } : {}),
		});
		return { record: created, commit, ...(rev !== undefined ? { rev } : {}) };
	} catch (error) {
		host.onWarning(
			`Workflow ${wf.id}: could not create pinned drain snapshot (${error instanceof Error ? error.message : String(error)}); falling back to pipeline worktree.`,
		);
		return undefined;
	}
}

/** Return project-relative paths modified in `worktreeDir` (including uncommitted edits) compared to `sinceCommit`. */
export function listChangedFilesSinceCommit(worktreeDir: string, sinceCommit: string | undefined): string[] {
	if (!sinceCommit || !existsSync(worktreeDir)) return [];
	const out = new Set<string>();
	const tracked = git(worktreeDir, ["diff", "--name-only", sinceCommit, "--"]);
	if (tracked.ok && tracked.stdout.trim()) {
		for (const line of tracked.stdout.split(/\r?\n/)) {
			const clean = line.trim();
			if (clean && !clean.startsWith(".pi/ordon")) out.add(clean);
		}
	}
	const untracked = git(worktreeDir, ["ls-files", "--others", "--exclude-standard"]);
	if (untracked.ok && untracked.stdout.trim()) {
		for (const line of untracked.stdout.split(/\r?\n/)) {
			const clean = line.trim();
			if (clean && !clean.startsWith(".pi/ordon")) out.add(clean);
		}
	}
	return [...out];
}

export function buildWorkflowWorktreeSubjectBlock(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
	files: string[],
	wfHistoryMap?: ReadonlyMap<string, GraphWorkflowHistoryRecord>,
	pinnedSnapshot?: PinnedDrainSnapshotInfo,
): string | undefined {
	let wt: WorktreeRecord | undefined;
	let wsRef: GraphWorkspaceRef | undefined;
	let resolvedLive: ResolvedLiveWorkspace | undefined;
	const ownWtId = wf.worktreeId ?? wf.parentWorktreeId;
	if (ownWtId) {
		const found = host.worktreeOf(ownWtId);
		if (found && !isDepartmentWorktree(found) && existsSync(found.path)) {
			wt = found;
			wsRef = wf.workspace;
		}
	}
	if (!wt && wf.workspace && wf.workspace.kind !== "root") {
		resolvedLive = resolveLiveWorkspaceFromRef(host, wf.workspace);
		if (resolvedLive?.worktree) {
			wt = resolvedLive.worktree;
			wsRef = resolvedLive.ws;
		}
	}
	if (!wt && liveWorkflowIsReadOnly(wf) === true) {
		const extWs = resolveUniqueExternalUpstreamWorkspace(host, wf, wfHistoryMap);
		if (extWs?.worktree) {
			wt = extWs.worktree;
			wsRef = extWs.ws;
			resolvedLive = extWs;
		}
	}
	if (!wt) return undefined;
	const lines = [`[WORKFLOW WORKTREE] ${wf.id}${wf.contributors.length ? ` · writers: ${wf.contributors.join(", ")}` : ""}`];
	if (pinnedSnapshot && existsSync(pinnedSnapshot.record.path)) {
		const revTag = formatContentRev(pinnedSnapshot.rev);
		const snapTag = revTag ? `pinned snapshot @${revTag}` : "pinned snapshot";
		lines.push(
			`Worktree: ${pinnedSnapshot.record.path} (${snapTag}, commit: ${pinnedSnapshot.commit.slice(0, 8)}, source branch: ${wt.branch}, base: ${wt.base})`,
		);
		lines.push(
			"Target note: inspect files and run read-only checks against the Worktree path above (your default session [CWD] may still be root or dept-*).",
		);
		const diff = formatDeliverWorktreeDiffDetailed(pinnedSnapshot.record);
		if (diff?.text) lines.push(clipText(redactCommandSecrets(diff.text), 2_400, "\n… [diff truncated]"));
	} else {
		const commitNote = wsRef?.commit
			? resolvedLive?.drifted && resolvedLive.liveHead
				? `, recorded commit: ${wsRef.commit.slice(0, 8)}, live HEAD: ${resolvedLive.liveHead.slice(0, 8)} (drifted)`
				: `, commit: ${wsRef.commit.slice(0, 8)}`
			: "";
		lines.push(`Worktree: ${wt.path} (branch: ${wt.branch}, base: ${wt.base}${commitNote})`);
		lines.push(
			"Target note: inspect files and run read-only checks against the Worktree path above (your default session [CWD] may still be root or dept-*).",
		);
		const diff = formatDeliverWorktreeDiffDetailed(wt);
		if (diff?.text) lines.push(clipText(redactCommandSecrets(diff.text), 2_400, "\n… [diff truncated]"));
	}
	// Attach latest write node's deliverable as read-only reference if present.
	const lastWrite = [...wf.nodeOrder]
		.reverse()
		.map((id) => ownNode(wf, id))
		.find((n) => n && isWriteNode(n) && n.outputPath);
	const deliv = resolveAbsPath(host, lastWrite?.outputPath);
	if (deliv) {
		lines.push(`Latest write deliverable: ${deliv}`);
		if (!files.includes(deliv)) files.push(deliv);
	}
	return lines.join("\n");
}

export function buildDownstreamGateBlock(
	wf: GraphWorkflowRecord,
	node: GraphNodeRecord,
): string | undefined {
	if (node.kind !== "agent") return undefined;
	const gates: GraphNodeRecord[] = [];
	const seenGates = new Set<string>();
	const queue: string[] = [node.id];

	while (queue.length > 0) {
		const curId = queue.shift()!;
		const isOrigin = curId === node.id;
		for (const e of wf.edges) {
			if (e.back || e.from !== curId) continue;
			if (!isOrigin && e.when === "fail") continue;
			const target = ownNode(wf, e.to);
			if (!target) continue;
			if (target.kind === "join" && !queue.includes(target.id)) {
				queue.push(target.id);
				continue;
			}
			if (target.kind !== "run" || !target.run?.length) continue;
			if (!seenGates.has(target.id)) {
				seenGates.add(target.id);
				gates.push(target);
				queue.push(target.id);
			}
		}
	}
	if (gates.length === 0) return undefined;

	const lines: string[] = [
		"[DOWNSTREAM GATE]",
		"Forbidden to run yourself (executed automatically after deliver()):",
	];
	for (const gate of gates) {
		const cmds = (gate.run ?? [])
			.map((cmd) => `\`${redactCommandSecrets(cmd).replace(/\s+/g, " ").trim()}\``)
			.join(", ");
		lines.push(`- ${gate.id}: ${cmds}`);
	}
	return lines.join("\n");
}

export function workflowOwnerOwnWorktreesDir(host: RuntimeHost, owner: string): string | undefined {
	if (owner === "boss") return undefined;
	try {
		const member = findMember(host.reload(), owner);
		if (!member) return undefined;
		return memberWorktreesDir(host.paths, member.name, member.generation, member.sessionFile);
	} catch {
		return undefined;
	}
}

export function workflowRunGuardBaseCwd(
	host: RuntimeHost,
	wfId: string,
	ownerDepartment: string,
	existing?: GraphWorkflowRecord,
): string {
	if (existing) {
		const target = resolveWorkflowRunTarget(host, existing);
		if (target.isolated || target.cwd !== host.cwd) return target.cwd;
	}
	if (ownerDepartment) {
		const deptWt = host.departmentWorktreeOf(ownerDepartment);
		if (deptWt && existsSync(deptWt.path)) return deptWt.path;
	}
	return worktreePath(host.cwd, wfId, host.paths.teamName);
}

export function firstBlockedNonBossRunCommand(
	host: RuntimeHost,
	owner: string,
	wfId: string,
	baseCwd: string,
	commands: readonly string[],
): { command: string; reason: string; isCrossWorktree: boolean } | undefined {
	if (owner === "boss") return undefined;
	const ownerMember = host.team.members[owner];
	const ownWorktreesDir = workflowOwnerOwnWorktreesDir(host, owner);
	const policy = deriveExecutionPolicy({
		actor: {
			kind: "member",
			name: owner,
			role: ownerMember?.role ?? "worker",
			...(ownerMember?.generation !== undefined ? { generation: ownerMember.generation } : {}),
		},
		cwd: baseCwd,
		repoRoot: host.cwd,
		teamName: host.paths.teamName,
		hasWorktreeLock: true,
		boundWorktreeId: wfId,
		workflowRunGate: true,
		...(ownWorktreesDir ? { ownWorktreesDir } : {}),
		openTasks: [...host.assignedTasks.values()],
		enableReadonlySandbox: false,
	});
	for (const command of commands) {
		const auth = authorizeShellCommand(policy, command, { applyEnvPrefix: false });
		if (!auth.allow) {
			return {
				command,
				reason: auth.reason,
				isCrossWorktree: auth.reason === WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON,
			};
		}
	}
	return undefined;
}

export interface IntegrationSnapshotTreeSample {
	ok: true;
	treeSha: string;
	headCommit?: string;
}

export interface IntegrationSnapshotTreeSampleError {
	ok: false;
	reason: string;
}

/**
 * Sample an integration snapshot checkout's live Git tree and fail closed if it is missing,
 * dirty, unreadable, or diverged from the captured `snapshotMeta.treeSha`.
 */
export function sampleIntegrationSnapshotTree(
	snapRec: WorktreeRecord,
): IntegrationSnapshotTreeSample | IntegrationSnapshotTreeSampleError {
	if (!existsSync(snapRec.path)) {
		return { ok: false, reason: `snapshot checkout directory is missing on disk (${snapRec.path})` };
	}
	const dirtiness = inspectWorkingTreeDirtiness(snapRec.path);
	if (!dirtiness.ok) {
		return { ok: false, reason: "snapshot working tree status is unreadable" };
	}
	if (dirtiness.count > 0) {
		const sample = dirtiness.files.slice(0, 3).join(", ");
		return {
			ok: false,
			reason: `snapshot checkout has ${dirtiness.count} uncommitted modification(s)${sample ? ` (${sample})` : ""}`,
		};
	}
	const liveTree = headTreeOf(snapRec.path);
	if (!liveTree) {
		return { ok: false, reason: "could not read Git tree SHA from snapshot HEAD" };
	}
	const expectedTree = snapRec.snapshotMeta?.treeSha?.trim();
	if (expectedTree && liveTree !== expectedTree) {
		return {
			ok: false,
			reason: `snapshot HEAD tree (${liveTree.slice(0, 12)}) differs from recorded tree (${expectedTree.slice(0, 12)})`,
		};
	}
	const headCommit = headCommitOf(snapRec.path);
	return { ok: true, treeSha: liveTree, ...(headCommit ? { headCommit } : {}) };
}

/**
 * Validate that `actor` may bind a read-only Agent or `{ run }` node to an existing user-created
 * integration snapshot (`snap-*`), and that the snapshot checkout is intact and unmutated.
 */
export function validateNodeSnapshotBinding(
	host: RuntimeHost,
	team: Team,
	actor: string,
	nodeId: string,
	snapshotId: string,
): { ok: true; record: WorktreeRecord; treeSha: string; headCommit?: string } | { ok: false; message: string } {
	const cleanId = snapshotId.trim();
	if (!cleanId) {
		return { ok: false, message: `node "${nodeId}": snapshotId must be a non-empty string.` };
	}
	const wt = host.worktreeOf(cleanId);
	if (!wt || !existsSync(wt.path)) {
		return {
			ok: false,
			message: `node "${nodeId}": integration snapshot "${cleanId}" does not exist (create one first with worktree({ action: "snapshot", ... })).`,
		};
	}
	if (!isSnapshotWorktree(wt) || !wt.snapshotMeta) {
		return {
			ok: false,
			message: `node "${nodeId}": "${cleanId}" is not a user-created integration snapshot.`,
		};
	}
	if (actor !== "boss") {
		const mgr = findMember(team, actor);
		const mgrDept = (mgr?.department ?? "").trim();
		const wtDept = (wt.department ?? "").trim();
		const inDeptScope = Boolean(
			mgrDept &&
				wtDept &&
				(wtDept === mgrDept ||
					isSameOrDirectChildDepartment(team, wtDept, mgrDept) ||
					actingSuperiorOfDepartment(team, wtDept) === actor),
		);
		const authorized = wt.owner === actor || inDeptScope;
		if (!authorized) {
			return {
				ok: false,
				message: `node "${nodeId}": integration snapshot "${cleanId}" is outside your department's scope.`,
			};
		}
	}
	const sampled = sampleIntegrationSnapshotTree(wt);
	if (!sampled.ok) {
		return {
			ok: false,
			message: `node "${nodeId}": integration snapshot "${cleanId}" failed integrity check (${sampled.reason}); recreate the snapshot before inspecting it.`,
		};
	}
	return {
		ok: true,
		record: wt,
		treeSha: sampled.treeSha,
		...(sampled.headCommit ? { headCommit: sampled.headCommit } : {}),
	};
}

/** Validate every explicit `node.snapshotId` across one or more compiled workflow components. */
export function validateWorkflowSnapshotBindings(
	host: RuntimeHost,
	team: Team,
	actor: string,
	nodeLists: readonly (readonly GraphNodeRecord[])[],
): { ok: true } | { ok: false; message: string } {
	const validated = new Map<string, { ok: true } | { ok: false; message: string }>();
	for (const list of nodeLists) {
		for (const node of list) {
			if (!node.snapshotId) continue;
			if (node.kind === "agent" && !node.readOnly) {
				return {
					ok: false,
					message: `Refused: node "${node.id}": snapshotId requires a read-only agent node (explorer, reviewer, independent: true, or readOnly: true).`,
				};
			}
			const cacheKey = `${actor}\0${node.snapshotId}`;
			const cached = validated.get(cacheKey);
			if (cached) {
				if (!cached.ok) {
					return { ok: false, message: `Refused: ${cached.message.replace(/^node "[^"]+": /, `node "${node.id}": `)}` };
				}
				continue;
			}
			const res = validateNodeSnapshotBinding(host, team, actor, node.id, node.snapshotId);
			if (!res.ok) {
				validated.set(cacheKey, res);
				return { ok: false, message: `Refused: ${res.message}` };
			}
			validated.set(cacheKey, { ok: true });
		}
	}
	return { ok: true };
}

/** Build the structured `[SNAPSHOT SUBJECT]` context header injected into read-only agents bound to an integration snapshot. */
export function buildSnapshotSubjectBlock(
	snapRec: WorktreeRecord,
	headCommit: string | undefined,
	treeSha: string,
): string {
	const meta = snapRec.snapshotMeta;
	const baseRev = snapRec.baseCommit ? `${snapRec.base}@${snapRec.baseCommit.slice(0, 8)}` : snapRec.base || "unknown";
	const headTag = headCommit ? headCommit.slice(0, 8) : "?";
	const inputsText = meta?.inputs?.length
		? meta.inputs.map((item) => `${item.id}@${item.commit.slice(0, 8)}`).join(", ")
		: "(none)";
	const lines = [
		`[SNAPSHOT SUBJECT] ${snapRec.taskId}`,
		`Worktree: ${snapRec.path} (read-only integration snapshot; session [CWD] bound directly)`,
		`HEAD: ${headTag} · Tree: ${treeSha.slice(0, 12)} (${treeSha}) · Mode: ${meta?.mode ?? "squash"} · Base: ${baseRev}`,
		`Inputs (${meta?.inputs?.length ?? 0}): ${inputsText}`,
		"Target note: your session [CWD] is bound directly to this read-only integration snapshot. Inspect files and run read-only checks relative to [CWD] — do not evaluate the main repository branch instead.",
	];
	const diff = formatDeliverWorktreeDiffDetailed(snapRec);
	if (diff?.text) {
		lines.push(clipText(redactCommandSecrets(diff.text), 2_400, "\n… [diff truncated]"));
	}
	return lines.join("\n");
}

/** Build the snapshot verification metadata payload shared by reviewer and `{ run }` tree attestations. */
export function snapshotVerificationMetaOf(
	snapRec: WorktreeRecord,
	fallbackOwner: string,
): {
	snapshot: {
		treeSha: string;
		mode: NonNullable<WorktreeRecord["snapshotMeta"]>["mode"];
		baseBranch: string;
		baseCommit: string;
		targetDir: string;
		owner: string;
		department?: string;
		inputs: Array<{ id: string; commit: string }>;
		subjectId?: string;
	};
} | undefined {
	const meta = snapRec.snapshotMeta;
	if (!meta?.treeSha) return undefined;
	return {
		snapshot: {
			treeSha: meta.treeSha,
			mode: meta.mode,
			baseBranch: snapRec.base,
			baseCommit: snapRec.baseCommit ?? "",
			targetDir: snapRec.parentPath ?? snapRec.root,
			owner: snapRec.owner ?? fallbackOwner,
			...(snapRec.department ? { department: snapRec.department } : {}),
			inputs: meta.inputs.map((item) => ({ id: item.id, commit: item.commit })),
			...(meta.subjectId ? { subjectId: meta.subjectId } : {}),
		},
	};
}

export function validateNonBossRunNodes(
	host: RuntimeHost,
	owner: string,
	ownerDepartment: string,
	wfId: string,
	nodes: Record<string, GraphNodeRecord>,
	existing?: GraphWorkflowRecord,
): { ok: true } | { ok: false; message: string } {
	if (owner === "boss") return { ok: true };
	const defaultBaseCwd = workflowRunGuardBaseCwd(host, wfId, ownerDepartment, existing);
	for (const node of Object.values(nodes)) {
		if (node.kind !== "run" || !node.run?.length) continue;
		const snapWt = node.snapshotId ? host.worktreeOf(node.snapshotId) : undefined;
		const baseCwd = snapWt && isSnapshotWorktree(snapWt) ? snapWt.path : defaultBaseCwd;
		const bad = firstBlockedNonBossRunCommand(host, owner, wfId, baseCwd, node.run);
		if (bad) {
			return {
				ok: false,
				message: bad.isCrossWorktree
					? `Refused: run node "${node.id}" attempts a cross-worktree write (main repository root or another worktree) from a non-boss workflow: ${clipText(redactCommandSecrets(bad.command), 120, "…")}`
					: `Refused: run node "${node.id}" blocked by execution policy: ${bad.reason}`,
			};
		}
	}
	return { ok: true };
}

export function nodeUsesPipelineWorktree(
	host: RuntimeHost,
	node: GraphNodeRecord,
	wf?: Pick<GraphWorkflowRecord, "nodeOrder" | "parentWorktreeId" | "worktreeId">,
): boolean {
	if (node.kind !== "agent" || node.readOnly || node.isolate === false) return false;
	// Any workflow that already owns a pipeline worktree, inherits a parent pipeline worktree, or connects
	// multiple nodes (e.g. `repair(dept) -> checks({ run })`, `repair(dept) -> review(ro)`, `repair(dept) -> polish`)
	// runs EVERY write agent — including a Department Manager — inside the shared `wt/<wfId>` so downstream
	// gates, reviewers, and writers all observe the exact same workspace and revision.
	// Standalone 1-node Manager delegations (`wf.nodeOrder.length === 1` without `worktreeId`/`parentWorktreeId`)
	// keep using the department's standing `dept-*` main branch.
	if (wf && (wf.worktreeId || wf.parentWorktreeId || wf.nodeOrder.length > 1)) {
		return true;
	}
	const targetMember = findMember(host.team, node.target ?? "");
	return targetMember?.role !== "manager";
}

export function nodeIsNonReadOnlyManager(host: RuntimeHost, node: GraphNodeRecord | undefined): boolean {
	if (!node || node.kind !== "agent" || node.readOnly) return false;
	const targetMember = findMember(host.team, node.assignedMember ?? node.target ?? "");
	return targetMember?.role === "manager";
}

export function runNodeIsReadOnly(node: GraphNodeRecord, baseCwd: string): boolean {
	if (node.kind !== "run" || !node.run?.length) return false;
	return node.run.every((command) => isReadOnlyCommand(command, baseCwd));
}

export function workflowHasMutatingRun(host: RuntimeHost, wf: GraphWorkflowRecord): boolean {
	const baseCwd = resolveWorkflowRunTarget(host, wf).cwd;
	return wf.nodeOrder.some((id) => {
		const node = ownNode(wf, id);
		if (!node || node.state === "skipped" || node.kind !== "run" || !node.run?.length || node.snapshotId) return false;
		return !runNodeIsReadOnly(node, baseCwd);
	});
}

/**
 * Whether a workflow runs inside its own pipeline worktree (`wf.worktreeId === wf.id`):
 * - any non-skipped write agent step that dispatches into the shared pipeline worktree, or
 * - a non-boss workflow with a non-skipped run node that is not purely read-only (its writes must stay in the
 *   workflow worktree instead of the department main-branch worktree).
 * Pure read-only pipelines and boss run-only pipelines keep their legacy directory semantics (no worktree).
 */
export function workflowNeedsPipelineWorktree(host: RuntimeHost, wf: GraphWorkflowRecord): boolean {
	const hasWriteAgent = wf.nodeOrder.some((id) => {
		const node = ownNode(wf, id);
		return Boolean(node && node.state !== "skipped" && nodeUsesPipelineWorktree(host, node, wf));
	});
	if (hasWriteAgent) return true;
	if (wf.owner === "boss") return false;
	return workflowHasMutatingRun(host, wf);
}

export type EnsureWorkflowWorktreeResult =
	| { ok: true; wf: GraphWorkflowRecord; nonGit?: boolean; message?: string; warning?: string }
	| { ok: false; message: string };

/** Allocate (idempotently) the shared pipeline worktree and persist `wf.worktreeId`; non-git repos are reported, not thrown. */
export function ensureWorkflowPipelineWorktree(host: RuntimeHost, wf: GraphWorkflowRecord): EnsureWorkflowWorktreeResult {
	const existing = wf.worktreeId ? host.worktreeOf(wf.worktreeId) : undefined;
	if (existing && !isDepartmentWorktree(existing) && existsSync(existing.path)) {
		return { ok: true, wf };
	}
	const autoCheckpointBase = wf.includeDeptChanges ?? host.config.deptAutoCheckpoint;
	const effectiveOwner = resolveWorkflowEffectiveActor(host.team, wf);
	const ensured = host.ensureWorkflowWorktree(wf.id, {
		owner: effectiveOwner,
		ownerDepartment: wf.ownerDepartment,
		assigner: effectiveOwner,
		...(wf.parentWorktreeId ? { parentWorktreeId: wf.parentWorktreeId } : {}),
		autoCheckpointBase,
	});
	if (!ensured.ok) {
		if (ensured.message.includes("not inside a git repository")) {
			return { ok: true, wf, nonGit: true, message: ensured.message };
		}
		return { ok: false, message: ensured.message };
	}
	let next = wf;
	if (wf.worktreeId !== wf.id) {
		mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
			const live = ownWorkflow(ledger, wf.id);
			if (live && live.worktreeId !== wf.id) {
				live.worktreeId = wf.id;
				live.updatedAt = Date.now();
				markDirty();
			}
		});
		next = ownWorkflow(readWorkflowLedgerStrict(host.paths), wf.id) ?? { ...wf, worktreeId: wf.id };
	}
	return { ok: true, wf: next, ...(ensured.warning ? { warning: ensured.warning } : {}) };
}

export function resolveWorkflowRunTarget(host: RuntimeHost, wf: GraphWorkflowRecord): {
	cwd: string;
	targetDir: string;
	baseBranch?: string;
	isolated: boolean;
} {
	if (wf.worktreeId) {
		const wt = host.worktreeOf(wf.worktreeId);
		if (wt && !isDepartmentWorktree(wt) && existsSync(wt.path)) {
			let targetDir = host.cwd;
			if (wt.parentPath && existsSync(wt.parentPath)) {
				targetDir = wt.parentPath;
			} else {
				const deptName = host.resolveWorktreeDepartment(wt);
				const deptWt = deptName ? host.departmentWorktreeOf(deptName) : undefined;
				if (deptWt && existsSync(deptWt.path)) targetDir = deptWt.path;
			}
			return {
				cwd: wt.path,
				targetDir,
				...(wt.base ? { baseBranch: wt.base } : {}),
				isolated: true,
			};
		}
	}
	if (wf.parentWorktreeId) {
		const parentWt = host.worktreeOf(wf.parentWorktreeId);
		if (parentWt && !isDepartmentWorktree(parentWt) && existsSync(parentWt.path)) {
			return {
				cwd: parentWt.path,
				targetDir: parentWt.path,
				...(parentWt.base ? { baseBranch: parentWt.base } : {}),
				isolated: true,
			};
		}
	}
	if (wf.workspace && wf.workspace.kind !== "root") {
		const liveWs = resolveLiveWorkspaceFromRef(host, wf.workspace);
		if (liveWs) {
			return {
				cwd: liveWs.ws.path,
				targetDir: liveWs.ws.path,
				...(liveWs.worktree?.base ? { baseBranch: liveWs.worktree.base } : liveWs.ws.branch ? { baseBranch: liveWs.ws.branch } : {}),
				isolated: liveWs.ws.kind === "pipeline",
			};
		}
	}
	// If a standalone Manager workflow on `dept-*` had a downstream `{ run }` gate appended in-flight before
	// the Manager delivered, anchor the gate to that department's live worktree instead of falling back to root.
	for (const id of wf.nodeOrder) {
		const n = ownNode(wf, id);
		if (!nodeIsNonReadOnlyManager(host, n)) continue;
		const mgr = findMember(host.team, n?.assignedMember ?? n?.target ?? "");
		const mgrDeptWt = mgr?.department ? host.departmentWorktreeOf(mgr.department) : undefined;
		if (mgrDeptWt && existsSync(mgrDeptWt.path)) {
			return { cwd: mgrDeptWt.path, targetDir: mgrDeptWt.path, ...(mgrDeptWt.base ? { baseBranch: mgrDeptWt.base } : {}), isolated: false };
		}
	}
	// Pure read-only verification workflow chained from an upstream workflow (`wf-A -> verify`): execute inside
	// the single unambiguous live upstream workspace (e.g. `wt/wf-A` or `dept-*`) rather than root.
	if (liveWorkflowIsReadOnly(wf) === true) {
		const extWs = resolveUniqueExternalUpstreamWorkspace(host, wf);
		if (extWs) {
			return {
				cwd: extWs.ws.path,
				targetDir: extWs.ws.path,
				...(extWs.worktree?.base ? { baseBranch: extWs.worktree.base } : extWs.ws.branch ? { baseBranch: extWs.ws.branch } : {}),
				isolated: false,
			};
		}
	}
	if (wf.ownerDepartment) {
		const deptWt = host.departmentWorktreeOf(wf.ownerDepartment);
		if (deptWt && existsSync(deptWt.path)) {
			return { cwd: deptWt.path, targetDir: deptWt.path, isolated: false };
		}
	}
	return { cwd: host.cwd, targetDir: host.cwd, isolated: false };
}

// ---------------------------------------------------------------------------
// Cards & Rendering
// ---------------------------------------------------------------------------

function describeForRender(host: RuntimeHost): (node: GraphNodeRecord) => string | undefined {
	return (node) => {
		if (node.assignedMember && node.assignedMember !== node.target) {
			return `→ ${host.codenameOf(node.assignedMember)}`;
		}
		return undefined;
	};
}

export function renderGraph(host: RuntimeHost, wf: GraphWorkflowRecord, compactSingle = false): string {
	let liveDigest: string | null | undefined;
	if (wf.worktreeId || wf.contentRevisions?.length) {
		const sampled = sampleWorkflowLiveDigest(host, wf);
		liveDigest = sampled ?? (wf.worktreeId ? null : undefined);
	}
	return renderWorkflowGraph(wf, {
		describe: describeForRender(host),
		compactSingle,
		...(liveDigest !== undefined ? { liveDigest } : {}),
	});
}

export function formatGateSummary(results: readonly AcceptanceCheckResult[]): string {
	const failedIdx = results.findIndex((r) => !r.ok);
	if (failedIdx >= 0) {
		const failed = results[failedIdx]!;
		const stepNum = failed.stepIndex ?? failedIdx + 1;
		const total = failed.totalSteps ?? results.length;
		const stepTag = total > 1 ? `[step ${stepNum}/${total}] ` : "";
		const exitTag = failed.exitCode !== undefined && failed.exitCode !== null ? `exit ${failed.exitCode}, ` : "";
		const passedCount = results.filter((r) => r.ok).length;
		const priorTag = passedCount > 0 ? ` · ${passedCount} prior passed` : "";
		return `✗ ${stepTag}${clipText(redactCommandSecrets(failed.command), 120, "…")} (${exitTag}${(failed.durationMs / 1000).toFixed(1)}s)${priorTag}`;
	}
	return results
		.map((r) => `✓ ${clipText(redactCommandSecrets(r.command), 80, "…")} (${(r.durationMs / 1000).toFixed(1)}s)`)
		.join(" · ");
}

/** Structured, M13-redacted failure report for a failing `{ run }` check (used in loop feedback & blocked cards). */
export function formatGateFailureDetail(
	failure: AcceptanceCheckResult,
	prefix = "Run command failed",
): string {
	const total = failure.totalSteps ?? 1;
	const stepPart =
		failure.stepIndex !== undefined && total > 1
			? `step ${failure.stepIndex}/${total}, `
			: "";
	const exitPart = `exit ${failure.exitCode ?? "?"}`;
	const durPart = `${(failure.durationMs / 1000).toFixed(1)}s`;
	const lines = [
		`${prefix} (${stepPart}${exitPart}, ${durPart}): ${redactCommandSecrets(failure.command)}`,
	];
	if (failure.logPath) lines.push(`Log: ${failure.logPath}`);
	if (failure.errorSnippet) lines.push(`Error: ${redactCommandSecrets(failure.errorSnippet)}`);
	if (failure.stderrTail && failure.stderrTail !== failure.errorSnippet) {
		lines.push(`Tail:\n${redactCommandSecrets(failure.stderrTail)}`);
	}
	return lines.join("\n");
}

export function formatWorktreeSummaryLine(host: RuntimeHost, wf: GraphWorkflowRecord): string | undefined {
	if (!wf.worktreeId) {
		if (wf.workspace && wf.workspace.kind === "department") {
			const live = resolveLiveWorkspaceFromRef(host, wf.workspace);
			return `Workspace: ${formatWorkspaceRefTag(wf.workspace, live)}`;
		}
		return undefined;
	}
	const wt = host.worktreeOf(wf.worktreeId);
	if (!wt || isDepartmentWorktree(wt) || !existsSync(wt.path)) return undefined;
	const diff = formatDeliverWorktreeDiffDetailed(wt);
	const parts: string[] = [`Worktree: ${wt.path} (${wt.branch})`];
	if (diff?.stat) {
		parts.push(`Diff: ${diff.stat.files} file(s) +${diff.stat.added}/-${diff.stat.deleted}`);
	}
	const targetInfo = resolveWorkflowRunTarget(host, wf);
	const drift = computeIntegrationDrift({
		worktreePath: wt.path,
		targetDir: targetInfo.targetDir,
		...(targetInfo.baseBranch ? { baseBranch: targetInfo.baseBranch } : {}),
		...(diff?.touchedFiles ? { taskFiles: diff.touchedFiles } : {}),
	});
	if (drift.overlappingFiles.length > 0) {
		parts.push(`Drift: OVERLAP (${drift.overlappingFiles.slice(0, 4).join(", ")})`);
	} else if (drift.aheadCommits > 0 || drift.diverged) {
		parts.push(`Drift: ${drift.summary}`);
	} else {
		parts.push("Drift: none");
	}
	return parts.join(" · ");
}

/**
 * Resolve the standing `dept-*` worktree ID for a non-pipeline manager workflow (prefers persisted
 * `wf.workspace.worktreeId`, falling back to the live manager node's `host.departmentWorktreeOf(dept)`).
 * Composite pipelines (`nodeOrder > 1`, inherited/owned pipeline worktree) run their managers inside
 * `wt/<wfId>` (`nodeUsesPipelineWorktree`), so those nodes must not surface a `dept-*` merge target.
 */
export function resolveDepartmentWorktreeIdForWorkflow(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
): string | undefined {
	if (wf.worktreeId) return undefined;
	if (wf.workspace?.kind === "department" && wf.workspace.worktreeId?.trim()) {
		return wf.workspace.worktreeId.trim();
	}
	const managerNode = wf.nodeOrder
		.map((id) => ownNode(wf, id))
		.find((n) => n !== undefined && nodeIsNonReadOnlyManager(host, n) && !nodeUsesPipelineWorktree(host, n, wf));
	if (!managerNode) return undefined;
	const mgrMember = findMember(host.team, managerNode.assignedMember ?? managerNode.target ?? "");
	const deptName = mgrMember ? departmentOf(mgrMember) : undefined;
	if (!deptName) return undefined;
	const deptWt = host.departmentWorktreeOf(deptName);
	return deptWt && existsSync(deptWt.path) ? deptWt.taskId : undefined;
}

export function formatCompletedOrSettlementCard(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
	awaitingSettlement: boolean,
): string {
	const isSimpleSingle = wf.isSingleShortcut === true && wf.nodeOrder.length === 1 && wf.round === 1;
	const heading = awaitingSettlement ? "[WF DONE]" : "[WF COMPLETED]";
	const roundTag = wf.round > 1 ? ` · round #${wf.round}` : "";
	const singleNode = wf.nodeOrder.length === 1 ? ownNode(wf, wf.nodeOrder[0]!) : undefined;
	const verdictTag = !awaitingSettlement && singleNode?.verdict === "fail" ? " · verdict: fail" : "";
	const title = `${heading} ${wf.id}${wf.name ? ` · ${wf.name}` : ""}${roundTag}${verdictTag}`;
	const lines: string[] = [title];
	if (!isSimpleSingle) {
		lines.push(renderGraph(host, wf));
	}
	if (wf.contributors.length > 0) {
		const who = wf.contributors.map((m) => `${host.codenameOf(m)}(${m})`).join(", ");
		lines.push(`Writers: ${who}`);
	}
	const wtLine = formatWorktreeSummaryLine(host, wf);
	if (wtLine) lines.push(wtLine);
	const snapNodes = wf.nodeOrder
		.map((id) => ownNode(wf, id))
		.filter((n): n is GraphNodeRecord => Boolean(n?.snapshotId && n.state !== "skipped" && n.state !== "waiting"));
	if (snapNodes.length > 0) {
		const snapParts: string[] = [];
		const seen = new Set<string>();
		for (const n of snapNodes) {
			const sid = n.snapshotId!;
			const status = n.artifactStaleOnComplete
				? "DRIFTED (attestation skipped)"
				: n.artifactDigest?.startsWith("git:")
					? `tree ${n.artifactDigest.slice(4, 16)}${n.verdict ? ` (${n.verdict} attested)` : " (clean)"}`
					: "bound";
			const entry = `${sid} · ${status}`;
			if (!seen.has(entry)) {
				seen.add(entry);
				snapParts.push(entry);
			}
		}
		if (snapParts.length > 0) lines.push(`Snapshot: ${snapParts.join(" ; ")}`);
	}

	const outputNodes = wf.outputNodes
		.map((id) => ownNode(wf, id))
		.filter((n): n is GraphNodeRecord => Boolean(n && n.state !== "skipped" && n.state !== "waiting"));
	const shownNodes =
		outputNodes.length > 0
			? outputNodes
			: wf.nodeOrder
					.map((id) => ownNode(wf, id))
					.filter((n): n is GraphNodeRecord => Boolean(n && (n.outputSummary || n.outputPath)));

	for (const n of shownNodes.slice(0, 6)) {
		const who = n.assignedMember ? `${host.codenameOf(n.assignedMember)}` : (n.target ?? "");
		const relPath = n.outputPath
			? ` · ${isAbsolute(n.outputPath) ? relative(host.paths.projectRoot, n.outputPath) : n.outputPath}`
			: "";
		const summary =
			n.kind === "run" && n.gateResults?.length
				? formatGateSummary(n.gateResults)
				: clipText(redactCommandSecrets(n.outputSummary ?? ""), 240, "…");
		const prefix = isSimpleSingle ? (who ? `${who}: ` : "") : `- ${n.id}${who ? ` (${who})` : ""}: `;
		lines.push(`${prefix}${summary || "(done)"}${relPath}`);
		const itemsIdx = formatDeliverableItemsIndex(n.deliverableBrief?.items, 8);
		if (itemsIdx) {
			lines.push(`  items: ${clipText(itemsIdx, 200, "…")}`);
		}
	}

	if (awaitingSettlement) {
		const deptWtId = resolveDepartmentWorktreeIdForWorkflow(host, wf);
		const mech = describeWorkflowSettlementMechanics(
			wf,
			deptWtId ? { departmentWorktreeId: deptWtId } : undefined,
		);
		const settleCall =
			mech.mergeMode === "worktree_then_finish_wf" && mech.mergeId
				? `worktree({ action: "merge", id: "${mech.mergeId}" }) + finish_wf({ wfId: "${wf.id}" })`
				: mech.mergeMode === "finish_wf"
					? `finish_wf({ wfId: "${wf.id}", merge: true })`
					: `finish_wf({ wfId: "${wf.id}" })`;
		lines.push(
			`[next] ${settleCall} | create_wf({ wfId: "${wf.id}", ... }) | finish_wf({ wfId: "${wf.id}", outcome: "cancelled" })`,
		);
	} else {
		lines.push("(auto-completed; no finish_wf needed)");
	}
	return lines.join("\n");
}

export function formatCancelledCard(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
	reason: string,
): string {
	const roundTag = wf.round > 1 ? ` · round #${wf.round}` : "";
	const isSimpleSingle = wf.isSingleShortcut === true && wf.nodeOrder.length === 1 && wf.round === 1;
	const lines = [`[WF CANCELLED] ${wf.id}${wf.name ? ` · ${wf.name}` : ""}${roundTag}`];
	if (!isSimpleSingle) lines.push(renderGraph(host, wf));
	if (wf.contributors.length > 0) {
		lines.push(`Writers: ${wf.contributors.map((m) => `${host.codenameOf(m)}(${m})`).join(", ")}`);
	}
	lines.push(`Reason: ${clipText(redactCommandSecrets(reason), 500, "…")}`);
	lines.push("[next] create_wf(...) (archived; omit wfId to start a new workflow)");
	return lines.join("\n");
}

export function formatBlockedCard(
	host: RuntimeHost,
	wf: GraphWorkflowRecord,
	node: GraphNodeRecord,
	reason: string,
): string {
	const roundTag = wf.round > 1 ? ` · round #${wf.round}` : "";
	const lines = [`[WF BLOCKED] ${wf.id}${wf.name ? ` · ${wf.name}` : ""}${roundTag} · node "${node.id}" (${node.kind})`];
	if (wf.contributors.length > 0) {
		lines.push(`Writers: ${wf.contributors.map((m) => `${host.codenameOf(m)}(${m})`).join(", ")}`);
	}
	const wtLine = formatWorktreeSummaryLine(host, wf);
	if (wtLine) lines.push(wtLine);
	const snapNodes = wf.nodeOrder
		.map((id) => ownNode(wf, id))
		.filter((n): n is GraphNodeRecord => Boolean(n?.snapshotId && n.state !== "skipped" && n.state !== "waiting"));
	if (snapNodes.length > 0) {
		const snapParts: string[] = [];
		const seen = new Set<string>();
		for (const n of snapNodes) {
			const sid = n.snapshotId!;
			const status = n.artifactStaleOnComplete
				? "DRIFTED (attestation skipped)"
				: n.artifactDigest?.startsWith("git:")
					? `tree ${n.artifactDigest.slice(4, 16)}${n.verdict ? ` (${n.verdict} attested)` : " (clean)"}`
					: "bound";
			const entry = `${sid} · ${status}`;
			if (!seen.has(entry)) {
				seen.add(entry);
				snapParts.push(entry);
			}
		}
		if (snapParts.length > 0) lines.push(`Snapshot: ${snapParts.join(" ; ")}`);
	}
	lines.push(`Reason: ${clipText(redactCommandSecrets(reason), 900, "…")}`);
	if (node.gateResults?.length) {
		lines.push(`Run: ${formatGateSummary(node.gateResults)}`);
		const failed = node.gateResults.find((r) => !r.ok);
		if (failed?.logPath && !reason.includes(failed.logPath)) {
			lines.push(`Log: ${failed.logPath}`);
		}
		if (failed?.errorSnippet && !reason.includes(failed.errorSnippet)) {
			lines.push(`Error: ${clipText(redactCommandSecrets(failed.errorSnippet), 320, "…")}`);
		}
		if (failed?.stderrTail && failed.stderrTail !== failed.errorSnippet && !reason.includes(failed.stderrTail)) {
			lines.push(`Tail:\n${clipText(redactCommandSecrets(failed.stderrTail), 600, "…")}`);
		}
	}
	const isLoopBlocked = Boolean(node.blockedLoopEdges?.length) || /^loop limit reached on\b/i.test(reason);
	const nextActions: string[] = [];
	if (isLoopBlocked) {
		nextActions.push(`update_wf({ wfId: "${wf.id}", extendCycles: 2 })`);
		if (node.kind === "agent") {
			nextActions.push(`update_wf({ wfId: "${wf.id}", nodeId: "${node.id}", target: "<executor>", extendCycles: 2 })`);
		}
	} else if (node.kind === "agent") {
		nextActions.push(`update_wf({ wfId: "${wf.id}", nodeId: "${node.id}", target: "<executor>" })`);
	}
	nextActions.push(`create_wf({ wfId: "${wf.id}", ... })`);
	nextActions.push(`finish_wf({ wfId: "${wf.id}", outcome: "cancelled" })`);
	lines.push(`[next] ${nextActions.join(" | ")}`);
	return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Ownership, notification routing, participants & waiter predicates
// ---------------------------------------------------------------------------

/**
 * Resolve the effective ledger actor for workflow dispatch/cancel operations when no explicit caller
 * is provided (async step advancement, stranded dispatch cleanup, notification routing).
 *
 * Preserves `wf.owner` when valid; falls back to the department's sitting manager, then its Option A
 * acting superior, then `"boss"` so a fired or demoted former owner never crashes `create-task` or
 * fails `authorize()`.
 */
export { resolveWorkflowEffectiveActor };

export function resolveWorkflowNotificationRecipient(
	host: RuntimeHost,
	wf: Pick<GraphWorkflowRecord, "owner" | "ownerDepartment">,
): string {
	const route = resolveWorkflowEffectiveActor(host.team, wf);
	if (route === "boss" || !host.team.members[route]) return "boss";
	if (!host.stoppingMembers.has(route)) return route;
	// The effective owner is in the middle of a stop/fire: hand the notice to the nearest on-duty
	// ancestor manager (Option A acting superior) instead of routing into the stopping member's inbox.
	const member = host.team.members[route];
	if (member) {
		for (const ancestor of ancestorManagersOf(host.team, member)) {
			const candidate = ancestor.manager;
			if (candidate && candidate.name !== route && !host.stoppingMembers.has(candidate.name)) {
				return candidate.name;
			}
		}
	}
	return "boss";
}

export function workflowNotificationGuard(wf: GraphWorkflowRecord): NotificationGuard {
	const category =
		wf.status === "awaiting_settlement"
			? "workflow_ready"
			: wf.status === "blocked"
				? "workflow_blocked"
				: "workflow_terminal";
	return {
		category,
		taskId: wf.id,
		workflowId: wf.id,
		workflowRound: wf.round,
		workflowActivitySeq: wf.activitySeq,
		emittedAt: Date.now(),
	};
}

export function notifyWorkflowOwner(
	host: RuntimeHost,
	hooks: Pick<WorkflowEngineHooks, "announceToBoss" | "deliverReceipt">,
	wf: GraphWorkflowRecord,
	text: string,
	options: { urgent: boolean; eventType: "delivery" | "blocker" },
): void {
	const guard = workflowNotificationGuard(wf);
	if (wf.owner === "boss") {
		hooks.announceToBoss(text, options.urgent, {
			taskId: wf.id,
			settlesTask: true,
			deferrable: !options.urgent,
			eventType: options.eventType,
			guard,
		});
		return;
	}
	const route = resolveWorkflowNotificationRecipient(host, wf);
	if (route === "boss") {
		hooks.announceToBoss(text, options.urgent, {
			taskId: wf.id,
			settlesTask: true,
			deferrable: !options.urgent,
			eventType: options.eventType,
			guard,
		});
		return;
	}
	hooks.deliverReceipt(route, text, {
		taskId: wf.id,
		department: wf.ownerDepartment || undefined,
		urgent: options.urgent,
		settlesTask: true,
		deferrable: !options.urgent,
		eventType: options.eventType,
		guard,
	});
}

export function workflowParticipantMembers(host: RuntimeHost, wf: GraphWorkflowRecord): string[] {
	const team = host.reload();
	const names = new Set<string>();
	const add = (candidate: string | undefined): void => {
		if (!candidate || candidate === "boss") return;
		if (team.members[candidate]) names.add(candidate);
	};
	for (const c of wf.contributors) add(c);
	for (const d of wf.drainingTasks ?? []) add(d.member);
	for (const n of Object.values(wf.nodes)) {
		add(n.assignedMember);
		if (n.kind === "agent") add(n.target);
	}
	for (const round of wf.roundsHistory ?? []) {
		for (const ns of round.nodeSummary) {
			add(ns.assignedMember);
			for (const att of ns.attempts ?? []) {
				add(att.executor);
				add(att.boundTarget);
			}
		}
	}
	return [...names];
}

/** Active members currently bound or targeted in `wf.nodes` / `wf.drainingTasks` (excludes replaced prior-round `contributors`). */
export function workflowActiveTargetMembers(host: RuntimeHost, wf: GraphWorkflowRecord): string[] {
	const team = host.reload();
	const names = new Set<string>();
	const add = (candidate: string | undefined): void => {
		if (!candidate || candidate === "boss") return;
		if (team.members[candidate]) names.add(candidate);
	};
	for (const d of wf.drainingTasks ?? []) add(d.member);
	for (const n of Object.values(wf.nodes)) {
		add(n.assignedMember);
		if (n.kind === "agent") add(n.target);
	}
	return [...names];
}

export function workflowParticipantPools(host: RuntimeHost, wf: GraphWorkflowRecord): string[] {
	const team = host.reload();
	const pools = new Set<string>();
	for (const n of Object.values(wf.nodes)) {
		const nodePool = n.kind === "agent" && n.target ? poolBy(team, n.target) : undefined;
		if (nodePool) pools.add(nodePool.name);
		if (n.assignedMember) {
			const memberPool = team.members[n.assignedMember]?.pool;
			if (memberPool && poolBy(team, memberPool)) pools.add(memberPool);
		}
	}
	return [...pools];
}

export function clearAutoReleasePendingForWorkflow(host: RuntimeHost, wf: GraphWorkflowRecord): void {
	for (const memberName of workflowActiveTargetMembers(host, wf)) {
		host.clearAutoReleasePending(memberName);
	}
}

export function evictStaleWorkflowNotifications(host: RuntimeHost, wf: GraphWorkflowRecord): void {
	const ids = new Set<string>([wf.id]);
	for (const n of Object.values(wf.nodes)) {
		if (n.taskId) ids.add(n.taskId);
		for (const hid of n.historyTaskIds ?? []) ids.add(hid);
	}
	for (const d of wf.drainingTasks ?? []) {
		if (d.taskId) ids.add(d.taskId);
	}
	for (const round of wf.roundsHistory ?? []) {
		for (const ns of round.nodeSummary) {
			if (ns.taskId) ids.add(ns.taskId);
			for (const hid of ns.historyTaskIds ?? []) ids.add(hid);
		}
	}
	for (const id of ids) {
		host.evictStaleNotificationsForTask(id);
	}
}

function workflowOwnedByWaiter(host: RuntimeHost, owner: string, wf: GraphWorkflowRecord): boolean {
	if (owner === "boss") {
		if (wf.owner === "boss") return true;
		return Boolean(wf.ownerDepartment && resolveWorkflowNotificationRecipient(host, wf) === "boss");
	}
	const team = host.reload();
	const scope = computeActorReadScope(team, owner, team.members[owner]?.role);
	return scope.canOwnWorkflow(wf);
}

/** Return active (`status === "running"`) workflow ids currently owned by `owner` (including replaced/acting-vacant managers). */
export function activeWorkflowIdsForOwnerForHost(host: RuntimeHost, owner: string): string[] {
	const read = readWorkflowLedgerDegraded(host.paths);
	if (!read.ok) return [];
	const ids: string[] = [];
	for (const wf of Object.values(read.ledger.workflows)) {
		if (wf.status !== "running" || !workflowOwnedByWaiter(host, owner, wf)) continue;
		if (!isWorkflowQuiescent(wf) || hasPendingExternal(host, wf)) ids.push(wf.id);
	}
	return ids;
}

/** Whether `owner` (including replaced/acting-vacant managers) has any workflow currently executing (`status === "running"`). */
export function hasActiveWorkflowForOwnerForHost(host: RuntimeHost, owner: string, wfId?: string): boolean {
	const read = readWorkflowLedgerDegraded(host.paths);
	if (!read.ok) return false;
	for (const wf of Object.values(read.ledger.workflows)) {
		if (wf.status !== "running" || !workflowOwnedByWaiter(host, owner, wf)) continue;
		if (wfId && wf.id !== wfId) continue;
		if (!isWorkflowQuiescent(wf) || hasPendingExternal(host, wf)) return true;
	}
	return false;
}

export interface PreviewTopologyGraph {
	nodeOrder: readonly string[];
	nodes: Readonly<Record<string, GraphNodeRecord>>;
	edges: readonly GraphEdge[];
	entryNodes: readonly string[];
	outputNodes: readonly string[];
	worktreeId?: string;
}

/** Compute forward DAG topological levels (ignoring cycle back-edges). */
export function computePreviewTopologicalLevels(graph: PreviewTopologyGraph): string[][] {
	const forwardIncoming = new Map<string, string[]>();
	const forwardOutgoing = new Map<string, string[]>();
	for (const id of graph.nodeOrder) {
		forwardIncoming.set(id, []);
		forwardOutgoing.set(id, []);
	}
	for (const e of graph.edges) {
		if (e.back) continue;
		if (!graph.nodes[e.from] || !graph.nodes[e.to]) continue;
		forwardIncoming.get(e.to)!.push(e.from);
		forwardOutgoing.get(e.from)!.push(e.to);
	}
	const depth = new Map<string, number>();
	const inDegree = new Map<string, number>();
	for (const id of graph.nodeOrder) {
		inDegree.set(id, forwardIncoming.get(id)!.length);
	}
	const queue: string[] = graph.nodeOrder.filter((id) => (inDegree.get(id) ?? 0) === 0);
	for (const id of queue) depth.set(id, 0);
	let head = 0;
	while (head < queue.length) {
		const cur = queue[head++]!;
		const curDepth = depth.get(cur) ?? 0;
		for (const next of forwardOutgoing.get(cur) ?? []) {
			const candidate = curDepth + 1;
			if ((depth.get(next) ?? 0) < candidate) depth.set(next, candidate);
			const rem = (inDegree.get(next) ?? 1) - 1;
			inDegree.set(next, rem);
			if (rem === 0) queue.push(next);
		}
	}
	// Fallback if any node wasn't visited (defensive against unusual back-edge cycles).
	for (const id of graph.nodeOrder) {
		if (!depth.has(id)) depth.set(id, 0);
	}
	const maxLevel = Math.max(0, ...depth.values());
	const levels: string[][] = Array.from({ length: maxLevel + 1 }, () => []);
	for (const id of graph.nodeOrder) {
		levels[depth.get(id) ?? 0]!.push(id);
	}
	return levels.filter((level) => level.length > 0);
}

export interface ConcurrentPreviewGroup {
	level: number;
	maxLevel?: number;
	nodes: string[];
}

/**
 * Identify genuinely concurrent node groups within each topological level (plus cross-level overlap when an
 * explicit `join` fails or resolves instantaneously in 0 ms into a downstream branch), propagating mandatory
 * ancestor `pass`/`fail` branch conditions across forward DAG levels so indirectly mutually exclusive subtrees
 * (e.g. `gate -> ok (pass) -> a` vs `gate -> bad (fail) -> b`) are not misreported as concurrent.
 *
 * Matches exact runtime semantics (`advanceInLock` / `evaluateExplicitJoinNode`):
 * - Omitted `join` (`node.join === undefined && node.kind !== "join"`) waits for all inputs and activates when
 *   at least one (`requiredCount = 1`) fires.
 * - Explicit `join` (`node.join !== undefined || node.kind === "join"`) uses `"all"` (`N`), `"any"` (`1`), or
 *   integer quorum `K` for `pass` outgoing edges, while `fail`/`always` outgoing edges fire even when the join
 *   threshold was not met (requiring only that the join was not skipped by an untaken ancestor branch).
 */
export function computeConcurrentPreviewGroups(
	graph: PreviewTopologyGraph,
	levels: readonly (readonly string[])[],
): ConcurrentPreviewGroup[] {
	const execPass = new Map<string, Set<string>>();
	const execFail = new Map<string, Set<string>>();
	const reachPass = new Map<string, Set<string>>();
	const reachFail = new Map<string, Set<string>>();
	const nodeLevel = new Map<string, number>();
	const fwdAncestors = new Map<string, Set<string>>();
	const isExplicitJoinNode = (id: string): boolean => {
		const n = graph.nodes[id];
		return Boolean(n && (n.join !== undefined || n.kind === "join"));
	};

	for (let idx = 0; idx < levels.length; idx += 1) {
		const lvl = levels[idx]!;
		for (const id of lvl) {
			nodeLevel.set(id, idx + 1);
			const node = graph.nodes[id];
			const forwardIn = graph.edges.filter((e) => !e.back && e.to === id && Boolean(graph.nodes[e.from]));
			const externalCount = graph.edges.filter((e) => !e.back && e.to === id && !graph.nodes[e.from]).length;
			const ancs = new Set<string>();
			const byFrom = new Map<string, Set<string>>();
			for (const e of forwardIn) {
				ancs.add(e.from);
				for (const a of fwdAncestors.get(e.from) ?? []) ancs.add(a);
				let set = byFrom.get(e.from);
				if (!set) {
					set = new Set<string>();
					byFrom.set(e.from, set);
				}
				set.add(e.when);
			}
			fwdAncestors.set(id, ancs);

			const pSet = new Set<string>();
			const fSet = new Set<string>();
			const rPSet = new Set<string>();
			const rFSet = new Set<string>();
			const totalInputs = byFrom.size + externalCount;
			const explicitJoin = isExplicitJoinNode(id);

			if (totalInputs > 0 && byFrom.size > 0) {
				const requiredCount = !explicitJoin
					? 1
					: node?.join === undefined || node.join === "all"
						? totalInputs
						: node.join === "any" || node.join === "settle"
							? 1
							: Math.min(totalInputs, Math.max(1, Math.floor(node.join)));
				const threshold = totalInputs - requiredCount + 1;
				const passCounts = new Map<string, number>();
				const failCounts = new Map<string, number>();
				const reachPassCounts = new Map<string, number>();
				const reachFailCounts = new Map<string, number>();
				for (const [src, whens] of byFrom.entries()) {
					const srcExplicitJoin = isExplicitJoinNode(src);
					const onlyPass = whens.size === 1 && whens.has("pass");
					const onlyFail = whens.size === 1 && whens.has("fail");
					// For an explicit join `src`, only `pass` edges require `src`'s join threshold (`execPass`/`execFail`);
					// `fail` and `always` edges fire even when the join threshold failed (only requiring `src` to be reached).
					const useExecConds = !srcExplicitJoin || onlyPass;
					const branchPass = new Set<string>(useExecConds ? execPass.get(src) : reachPass.get(src));
					const branchFail = new Set<string>(useExecConds ? execFail.get(src) : reachFail.get(src));
					if (onlyPass) branchPass.add(src);
					else if (onlyFail) branchFail.add(src);
					for (const anc of branchPass) passCounts.set(anc, (passCounts.get(anc) ?? 0) + 1);
					for (const anc of branchFail) failCounts.set(anc, (failCounts.get(anc) ?? 0) + 1);

					if (explicitJoin) {
						for (const anc of reachPass.get(src) ?? []) {
							reachPassCounts.set(anc, (reachPassCounts.get(anc) ?? 0) + 1);
						}
						for (const anc of reachFail.get(src) ?? []) {
							reachFailCounts.set(anc, (reachFailCounts.get(anc) ?? 0) + 1);
						}
					}
				}
				for (const [anc, count] of passCounts.entries()) {
					if (count >= threshold) pSet.add(anc);
				}
				for (const [anc, count] of failCounts.entries()) {
					if (count >= threshold) fSet.add(anc);
				}
				if (explicitJoin && externalCount === 0) {
					for (const [anc, count] of reachPassCounts.entries()) {
						if (count >= totalInputs) rPSet.add(anc);
					}
					for (const [anc, count] of reachFailCounts.entries()) {
						if (count >= totalInputs) rFSet.add(anc);
					}
				}
			}
			execPass.set(id, pSet);
			execFail.set(id, fSet);
			reachPass.set(id, explicitJoin ? rPSet : pSet);
			reachFail.set(id, explicitJoin ? rFSet : fSet);
		}
	}

	const mutuallyExclusive = (u: string, v: string): boolean => {
		const up = execPass.get(u);
		const uf = execFail.get(u);
		const vp = execPass.get(v);
		const vf = execFail.get(v);
		if (up && vf) {
			for (const src of up) if (vf.has(src)) return true;
		}
		if (uf && vp) {
			for (const src of uf) if (vp.has(src)) return true;
		}
		return false;
	};
	const isOrdered = (u: string, v: string): boolean =>
		Boolean(fwdAncestors.get(u)?.has(v) || fwdAncestors.get(v)?.has(u));

	const groups: ConcurrentPreviewGroup[] = [];
	for (let idx = 0; idx < levels.length; idx += 1) {
		const lvl = levels[idx]!;
		if (lvl.length < 2) continue;
		const buckets: string[][] = [];
		for (const id of lvl) {
			let placed = false;
			for (const bucket of buckets) {
				if (bucket.every((other) => !mutuallyExclusive(id, other))) {
					bucket.push(id);
					placed = true;
					break;
				}
			}
			if (!placed) buckets.push([id]);
		}
		for (const bucket of buckets) {
			if (bucket.length >= 2) groups.push({ level: idx + 1, nodes: bucket });
		}
	}

	// Cross-level overlap for instant 0-ms join transitions: when an explicit `join` fails its threshold (or a pure
	// `kind: "join"` resolves immediately), its downstream branch starts in the same wave as sibling branches at the
	// join's level rather than waiting a full extra step.
	const minStartLevel = new Map<string, number>();
	for (const lvl of levels) {
		for (const id of lvl) {
			let earliest = nodeLevel.get(id) ?? 1;
			for (const e of graph.edges) {
				if (e.back || e.to !== id || !graph.nodes[e.from]) continue;
				const srcNode = graph.nodes[e.from];
				const isInstantJoinHop =
					srcNode?.kind === "join" ||
					(isExplicitJoinNode(e.from) && (e.when === "fail" || e.when === "always"));
				if (!isInstantJoinHop) continue;
				const srcStart = minStartLevel.get(e.from) ?? nodeLevel.get(e.from) ?? earliest;
				if (srcStart < earliest) earliest = srcStart;
			}
			minStartLevel.set(id, earliest);
		}
	}

	const crossCandidatesByStart = new Map<number, string[]>();
	for (const id of graph.nodeOrder) {
		if (graph.nodes[id]?.kind === "join") continue;
		const lvl = nodeLevel.get(id) ?? 1;
		const start = minStartLevel.get(id) ?? lvl;
		if (start >= lvl) continue;
		let list = crossCandidatesByStart.get(start);
		if (!list) {
			list = [];
			crossCandidatesByStart.set(start, list);
		}
		list.push(id);
	}

	for (const [startLvl, delayedNodes] of [...crossCandidatesByStart.entries()].sort((a, b) => a[0] - b[0])) {
		const baseNodes = (levels[startLvl - 1] ?? []).filter((id) => graph.nodes[id]?.kind !== "join");
		if (baseNodes.length === 0) continue;
		const buckets: string[][] = [];
		for (const base of baseNodes) {
			const compatibleDelayed = delayedNodes.filter((u) => !isOrdered(base, u) && !mutuallyExclusive(base, u));
			if (compatibleDelayed.length === 0) continue;
			for (const u of compatibleDelayed) {
				let placed = false;
				for (const bucket of buckets) {
					if (bucket.includes(u) && bucket.includes(base)) {
						placed = true;
						break;
					}
					const toAdd = [base, u].filter((x) => !bucket.includes(x));
					if (toAdd.every((x) => bucket.every((other) => !isOrdered(x, other) && !mutuallyExclusive(x, other)))) {
						bucket.push(...toAdd);
						placed = true;
						break;
					}
				}
				if (!placed) buckets.push([base, u]);
			}
		}
		for (const bucket of buckets) {
			const bucketLevels = bucket.map((id) => nodeLevel.get(id) ?? startLvl);
			const minL = Math.min(...bucketLevels);
			const maxL = Math.max(...bucketLevels);
			if (minL === maxL || bucket.length < 2) continue;
			groups.push({ level: minL, maxLevel: maxL, nodes: bucket });
		}
	}

	return groups;
}

export interface PreviewPredictabilitySummary {
	levels: string[][];
	entryNodes: string;
	concurrentNodes: string;
	backEdges: string;
	loopBudgets: string;
	failureDestinations: string;
}

/**
 * Pure predictability summary shared by `create_wf({ preview: true })` and `update_wf({ preview: true })`:
 * makes entry nodes, genuine concurrency, back-edges, shared/independent loop budgets, and verdict failure
 * destinations immediately visible before committing side effects.
 */
export function buildPreviewPredictabilitySummary(graph: PreviewTopologyGraph): PreviewPredictabilitySummary {
	const levels = computePreviewTopologicalLevels(graph);
	const concurrent = computeConcurrentPreviewGroups(graph, levels);
	const entryNodes = graph.entryNodes.length > 0 ? graph.entryNodes.join(", ") : "(none)";
	const concurrentNodes =
		concurrent.length > 0
			? concurrent
					.map((g) =>
						g.maxLevel !== undefined && g.maxLevel > g.level
							? `levels ${g.level}-${g.maxLevel} (${g.nodes.join(", ")})`
							: `level ${g.level} (${g.nodes.join(", ")})`,
					)
					.join("; ")
			: "(none)";

	const backEdgesList = graph.edges.filter((e) => e.back);
	const backEdges =
		backEdgesList.length > 0
			? backEdgesList
					.map((e) => {
						const opts: string[] = [e.when];
						if (e.max !== undefined) opts.push(`max=${e.max}`);
						if (e.failFast) opts.push("failFast");
						else if (e.drain) opts.push("drain");
						if (e.loopGroup) opts.push(`group=${e.loopGroup}`);
						return `${e.from} -> ${e.to} (${opts.join(", ")})`;
					})
					.join("; ")
			: "(none)";

	const budgetUnits = new Map<string, GraphEdge[]>();
	for (const e of graph.edges) {
		if (e.max === undefined) continue;
		const key = e.loopGroup ? `group:${e.loopGroup}` : `edge:${e.id}`;
		let list = budgetUnits.get(key);
		if (!list) {
			list = [];
			budgetUnits.set(key, list);
		}
		list.push(e);
	}
	const budgetEntries: string[] = [];
	for (const [key, list] of budgetUnits.entries()) {
		const first = list[0]!;
		const max = Math.max(...list.map((e) => e.max ?? 0));
		const mode = list.some((e) => e.failFast)
			? ", failFast"
			: list.some((e) => e.drain)
				? ", drain"
				: "";
		if (key.startsWith("group:") && list.length > 1) {
			const groupId = first.loopGroup!;
			const froms = [...new Set(list.map((e) => e.from))];
			const tos = [...new Set(list.map((e) => e.to))];
			const fromText = froms.length > 1 ? `{${froms.join(", ")}}` : froms[0]!;
			const toText = tos.length > 1 ? `{${tos.join(", ")}}` : tos[0]!;
			budgetEntries.push(`${groupId} (shared max=${max}${mode}): ${fromText} -> ${toText}`);
		} else {
			budgetEntries.push(`${first.from} -> ${first.to} (max=${max}${mode})`);
		}
	}
	const loopBudgets = budgetEntries.length > 0 ? budgetEntries.join("; ") : "(none)";

	const failEntries: string[] = [];
	for (const nid of graph.nodeOrder) {
		const node = graph.nodes[nid];
		if (!node) continue;
		const outs = graph.edges.filter((e) => e.from === nid);
		const failOuts = outs.filter((e) => e.when === "fail");
		const tracksVerdict =
			failOuts.length > 0 ||
			node.kind === "run" ||
			node.kind === "join" ||
			nodeRequiresExplicitVerdict(
				{
					nodeOrder: [...graph.nodeOrder],
					edges: [...graph.edges],
					...(graph.worktreeId ? { worktreeId: graph.worktreeId } : {}),
				},
				node,
			);
		if (!tracksVerdict) continue;
		// Mirror exact runtime precedence in `routeCompletion` (`src/workflow/graph/transitions.ts`):
		// 1) Back-edges matching `fail`/`always` win first (taking the loop or blocking on budget exhaustion —
		//    forward `always`/`fail` edges are never fired when a back-edge matches).
		// 2) Otherwise forward `fail`/`always` edges fire.
		// 3) Otherwise if a forward `pass` edge feeds an explicit `join` node, failure is deferred to that join gate.
		// 4) Otherwise the verdict node blocks the workflow directly.
		const formatEdgeDest = (e: GraphEdge, showFailTag: boolean): string => {
			const tags: string[] = [];
			if (e.when === "always") tags.push("always");
			else if (showFailTag) tags.push("fail");
			if (e.back) tags.push("loop");
			if (e.failFast) tags.push("failFast");
			else if (e.drain) tags.push("drain");
			return tags.length > 0 ? `${e.to} [${tags.join(", ")}]` : e.to;
		};
		const backFailOuts = outs.filter((e) => e.back && (e.when === "fail" || e.when === "always"));
		const fwdFailOuts = outs.filter((e) => !e.back && (e.when === "fail" || e.when === "always"));
		if (backFailOuts.length > 0) {
			const backHasBoth =
				backFailOuts.some((e) => e.when === "fail") && backFailOuts.some((e) => e.when === "always");
			const primary = backFailOuts.map((e) => formatEdgeDest(e, backHasBoth)).join(", ");
			if (fwdFailOuts.length > 0) {
				const shadowed = fwdFailOuts.map((e) => `${e.when} -> ${e.to}`).join(", ");
				failEntries.push(
					`${nid} -> ${primary} (loop priority; blocks on budget exhaustion — forward ${shadowed} not run on fail)`,
				);
			} else {
				failEntries.push(`${nid} -> ${primary}`);
			}
		} else if (fwdFailOuts.length > 0) {
			const fwdHasBoth =
				fwdFailOuts.some((e) => e.when === "fail") && fwdFailOuts.some((e) => e.when === "always");
			const dests = fwdFailOuts.map((e) => formatEdgeDest(e, fwdHasBoth));
			failEntries.push(`${nid} -> ${dests.join(", ")}`);
		} else {
			const explicitJoinDests = outs.filter((e) => {
				if (e.back || e.when !== "pass") return false;
				const dest = graph.nodes[e.to];
				return Boolean(dest && dest.join !== undefined);
			});
			if (explicitJoinDests.length > 0) {
				const joinSummary = explicitJoinDests.map((e) => {
					const dest = graph.nodes[e.to]!;
					const policy =
						dest.join === "all"
							? "join: all"
							: dest.join === "any"
								? "join: any"
								: `join: ${dest.join}`;
					return `${e.to} (${policy})`;
				});
				failEntries.push(`${nid} -> deferred to ${joinSummary.join(", ")}`);
			} else {
				failEntries.push(`${nid} -> BLOCK workflow`);
			}
		}
	}
	const failureDestinations = failEntries.length > 0 ? failEntries.join("; ") : "(none — no verdict gates)";

	return {
		levels,
		entryNodes,
		concurrentNodes,
		backEdges,
		loopBudgets,
		failureDestinations,
	};
}
