/**
 * `create_wf` entry point, rework round N+1 launching, component creation,
 * preview rendering, and isolation/scope validation for the unified v3 workflow engine.
 */

import { existsSync } from "node:fs";
import { departmentBy } from "../../team/department.js";
import { poolBy, resolvePoolInScope, stripPoolPrefix } from "../../team/pool.js";
import { findMember } from "../../team/team.js";
import type { Team } from "../../team/types.js";
import {
	applyWorkflowTopSharedContext,
	expandAgentGates,
	expandNodesWithPresets,
	normalizeCreateWfRequest,
	type BossCreateWfParams,
	type MemberCreateWfParams,
} from "../../tools/wf-schema.js";
import {
	findWriteScopeOverlaps,
	normalizeWriteScopeList,
	type ActiveWriteScope,
} from "../brief.js";
import {
	compileWorkflowComponents,
	isWriteNode,
	nodeRequiresExplicitVerdict,
	recordNodeAttemptStart,
	validateNodeId,
	type CompiledComponent,
	type GraphNodeInput,
	type GraphNodeRecord,
	type GraphWorkflowRecord,
} from "../graph-model.js";
import {
	mutateWorkflowLedger,
	ownNode,
	ownWorkflow,
	readWorkflowLedgerStrict,
} from "../graph-store.js";
import { clipText, makeTaskId, redactCommandSecrets } from "../report.js";
import type { AssignedTaskRecord, RuntimeHost } from "../runtime-types.js";
import { collectWriteScopeOverlapWarningsForHost, resolveTaskLineageForHost } from "../tasks/dispatch.js";
import { computeActorReadScope } from "../wf-read-model.js";
import { resolveWorkflowRefsBlock } from "../wf-refs.js";
import { describeWorkflowSettlementMechanics } from "../wf-snapshot.js";
import {
	departmentWorktreeId,
	isDepartmentWorktree,
	isScratchWorktree,
	isSnapshotWorktree,
	repoRoot,
} from "../worktree.js";
import {
	buildPreviewPredictabilitySummary,
	buildTaskHistoryMap,
	buildWfHistoryMap,
	canonicalizeNodes,
	clearAutoReleasePendingForWorkflow,
	cloneArchivedWorkflowDefinitionNodes,
	cloneLiveWorkflowDefinitionNodes,
	createTransitionCtx,
	evictStaleWorkflowNotifications,
	externalWfResolver,
	mergePartialWorkflowNodes,
	nodeIsNonReadOnlyManager,
	nodeUsesPipelineWorktree,
	renderGraph,
	resolveActorScope,
	resolveWorkflowRunTarget,
	runNodeIsReadOnly,
	staleWorkflowActor,
	validateNonBossRunNodes,
	validateWorkflowSnapshotBindings,
	workflowHasMutatingRun,
	workflowNeedsPipelineWorktree,
} from "./context.js";
import { executeEffects, flushDeferredPostBinds, type DeferredPostBindEntry } from "./effects.js";
import {
	advanceInLock,
	applyReworkRoundInLock,
	makeFreshWorkflowRecord,
	newEffects,
} from "./transitions.js";
import {
	makeWorkflowId,
	MAX_WORKFLOW_NAME_CHARS,
	type CreateWfResult,
	type WorkflowEngineHooks,
} from "./types.js";

/** Pure, read-only `writeScope` overlap check for `create_wf({ preview: true })` (live tasks + cross-component batch collisions). */
function collectPreviewWriteScopeOverlaps(
	host: RuntimeHost,
	team: Team,
	actor: string,
	ownerDepartment: string,
	components: readonly CompiledComponent[],
	reworkExisting?: GraphWorkflowRecord,
): { warnings: string[]; parallelNotes: string[] } {
	const warnings: string[] = [];
	const parallelNotes: string[] = [];
	const seenWarnings = new Set<string>();
	const seenParallel = new Set<string>();
	const pushWarning = (line: string): void => {
		if (!seenWarnings.has(line)) {
			seenWarnings.add(line);
			warnings.push(line);
		}
	};
	const pushParallel = (line: string): void => {
		if (!seenParallel.has(line)) {
			seenParallel.add(line);
			parallelNotes.push(line);
		}
	};

	const filteredLiveTasks = new Map<string, AssignedTaskRecord>();
	for (const [tid, rec] of host.assignedTasks.entries()) {
		if (reworkExisting && rec.workflowId === reworkExisting.id) continue;
		filteredLiveTasks.set(tid, rec);
	}
	const livePoolActiveScopes: ActiveWriteScope[] = [];
	for (const rec of filteredLiveTasks.values()) {
		if (rec.target === "boss" || rec.readOnly === true || !host.isWriteTask(rec.target)) continue;
		const member = team.members[rec.target];
		const department = member?.department || rec.assignerDepartment || undefined;
		if (rec.state === "active" || rec.state === "queued") {
			const declared = normalizeWriteScopeList(
				rec.brief?.writeScope ?? rec.run?.writeScope ?? host.pending.get(rec.taskId)?.writeScope,
			);
			if (declared.length === 0) continue;
			livePoolActiveScopes.push({
				taskId: rec.taskId,
				target: rec.target,
				codename: host.codenameOf(rec.target),
				...(department ? { department } : {}),
				state: rec.state,
				writeScope: declared,
			});
		} else if (rec.state === "pending_review") {
			const wt = host.worktreeOf(rec.taskId);
			if (!wt || isDepartmentWorktree(wt)) continue;
			const declared = normalizeWriteScopeList(rec.brief?.writeScope);
			const touched = rec.deliverableTouchedFiles ?? [];
			if (declared.length === 0 && touched.length === 0) continue;
			livePoolActiveScopes.push({
				taskId: rec.taskId,
				target: rec.target,
				codename: host.codenameOf(rec.target),
				...(department ? { department } : {}),
				state: "pending_review",
				unmergedWorktree: true,
				writeScope: declared,
				...(touched.length > 0 ? { touchedFiles: touched } : {}),
			});
		}
	}

	const formatOverlapHits = (overlap: ReturnType<typeof findWriteScopeOverlaps>[number]): string =>
		overlap.hits
			.slice(0, 6)
			.map((h) => {
				const pathPart = h.incomingPattern === h.otherPath ? h.otherPath : `${h.incomingPattern} <-> ${h.otherPath}`;
				if (h.sharedSymbols?.length) return `${pathPart} [symbol: ${h.sharedSymbols.join(", ")}]`;
				if (h.otherSymbols?.length || h.incomingSymbols?.length) {
					const side = h.otherSymbols?.length
						? `other [${h.otherSymbols.join(", ")}]`
						: `incoming [${h.incomingSymbols!.join(", ")}]`;
					return `${pathPart} (${side} vs whole file)`;
				}
				return pathPart;
			})
			.join(", ");

	const priorBatchScopes: ActiveWriteScope[] = [];
	for (let i = 0; i < components.length; i += 1) {
		const comp = components[i]!;
		const compScopes: ActiveWriteScope[] = [];
		for (const id of comp.nodeOrder) {
			const node = comp.nodes[id];
			if (!node || node.kind !== "agent" || node.readOnly === true) continue;
			const declared = normalizeWriteScopeList(node.writeScope);
			if (declared.length === 0) continue;
			const rawTarget = node.target ?? "";
			const pool = resolvePoolInScope(team, rawTarget, ownerDepartment);
			const isWorkerPool = Boolean(pool && pool.role === "worker");
			const targetForOverlap = isWorkerPool ? `pool:${pool!.name}` : rawTarget;
			const ownerLabel = isWorkerPool ? `pool:${pool!.name}` : `${host.codenameOf(rawTarget)}(${rawTarget})`;

			if (isWorkerPool) {
				for (const overlap of findWriteScopeOverlaps(declared, livePoolActiveScopes, targetForOverlap)) {
					const line = `${overlap.taskId} (${overlap.codename}(${overlap.target}) · ${overlap.state}) -> ${formatOverlapHits(overlap)}`;
					if (overlap.severity === "disjoint_symbols") pushParallel(line);
					else pushWarning(line);
				}
			} else {
				const liveRes = collectWriteScopeOverlapWarningsForHost(host, actor, rawTarget, node.writeScope, {
					readOnly: node.readOnly,
					tasks: filteredLiveTasks,
				});
				for (const w of liveRes.warnings) pushWarning(w);
				for (const p of liveRes.parallelNotes) pushParallel(p);
			}

			// Cross-component batch check (nodes in the same component share one pipeline worktree and are NOT flagged).
			if (priorBatchScopes.length > 0) {
				for (const overlap of findWriteScopeOverlaps(declared, priorBatchScopes, targetForOverlap)) {
					const line = `Component ${i + 1}/${id} (${ownerLabel}) vs ${overlap.taskId} (${overlap.codename}) -> ${formatOverlapHits(overlap)}`;
					if (overlap.severity === "disjoint_symbols") pushParallel(line);
					else pushWarning(line);
				}
			}

			compScopes.push({
				taskId: `Component ${i + 1}/${id}`,
				target: targetForOverlap,
				codename: ownerLabel,
				...(ownerDepartment ? { department: ownerDepartment } : {}),
				state: "queued",
				unmergedWorktree: true,
				writeScope: declared,
			});
		}
		priorBatchScopes.push(...compScopes);
	}

	return { warnings, parallelNotes };
}

function appendPreviewOverlapBlocks(baseMessage: string, overlap: { warnings: string[]; parallelNotes: string[] }): string {
	const parts = [baseMessage];
	if (overlap.warnings.length > 0) {
		parts.push(`[Potential write overlap]\n${overlap.warnings.map((w) => `- ${w}`).join("\n")}`);
	}
	if (overlap.parallelNotes.length > 0) {
		parts.push(`[Same-file parallel (disjoint symbols)]\n${overlap.parallelNotes.map((n) => `- ${n}`).join("\n")}`);
	}
	return parts.join("\n\n");
}

/** Pure, side-effect-free compilation preview renderer shared by Boss and Manager `create_wf({ preview: true })`. */
function formatWorkflowPreview(
	host: RuntimeHost,
	team: Team,
	owner: string,
	ownerDepartment: string,
	components: readonly CompiledComponent[],
	rawNodes: Record<string, GraphNodeInput>,
	options: {
		topName?: string;
		reworkExisting?: GraphWorkflowRecord;
		parentWorktreeId?: string;
		paused?: boolean;
	} = {},
): string {
	const totalNodes = components.reduce((sum, c) => sum + c.nodeOrder.length, 0);
	const lines: string[] = ["[WORKFLOW PREVIEW]"];
	if (options.reworkExisting) {
		lines.push(
			`Mode: rework round #${options.reworkExisting.round + 1} on ${options.reworkExisting.id} · Nodes: ${totalNodes} · Validation: OK · Side effects: none`,
		);
	} else {
		lines.push(`Components: ${components.length} (${totalNodes} ${totalNodes === 1 ? "node" : "nodes"}) · Validation: OK · Side effects: none`);
	}
	if (options.paused) {
		lines.push("(note: team is currently paused; resume before launching)");
	}

	const now = Date.now();
	for (let i = 0; i < components.length; i += 1) {
		const comp = components[i]!;
		const entryId = comp.entryNodes[0] ?? comp.nodeOrder[0]!;
		const entryTitle = comp.nodes[entryId]?.title;
		const compLabel =
			components.length === 1
				? (options.topName ?? entryTitle)
				: options.topName
					? `${options.topName} · ${entryTitle ?? entryId}`
					: (entryTitle ?? entryId);

		// Build an ephemeral GraphWorkflowRecord strictly in memory so worktree & verdict rules run the EXACT live predicates.
		const tempWf = makeFreshWorkflowRecord(options.reworkExisting?.id ?? `wf-preview-${i + 1}`, comp, {
			...(compLabel ? { name: compLabel } : {}),
			owner,
			ownerDepartment,
			...(options.parentWorktreeId ? { parentWorktreeId: options.parentWorktreeId } : {}),
			now,
		});
		if (options.reworkExisting?.worktreeId) tempWf.worktreeId = options.reworkExisting.worktreeId;

		const pipelineWriters = comp.nodeOrder.filter((id) => {
			const node = comp.nodes[id];
			return Boolean(node && nodeUsesPipelineWorktree(host, node, tempWf));
		});
		const inGitRepo = Boolean(repoRoot(host.cwd));
		const hasWritableAgent = comp.nodeOrder.some((id) => isWriteNode(comp.nodes[id]));
		const hasWritableRun = workflowHasMutatingRun(host, tempWf);
		const reusesWt = Boolean(options.reworkExisting?.worktreeId);
		const needsWt = reusesWt || (inGitRepo && workflowNeedsPipelineWorktree(host, tempWf));
		const wtDesc = reusesWt
			? `reuse wt/${options.reworkExisting!.worktreeId}`
			: needsWt
				? pipelineWriters.length > 0
					? `lazy wt/<wfId> (shared writers: ${pipelineWriters.join(", ")})`
					: "lazy wt/<wfId> (for { run } gate)"
				: "none";
		const accessDesc = hasWritableAgent || hasWritableRun ? "writable" : "read-only";
		const hasNonReadOnlyManager = comp.nodeOrder.some((id) => nodeIsNonReadOnlyManager(host, comp.nodes[id]));
		const standingMgrDepts: string[] = [];
		const compositeMgrDepts: string[] = [];
		for (const id of comp.nodeOrder) {
			const node = comp.nodes[id];
			if (!node || !nodeIsNonReadOnlyManager(host, node)) continue;
			const mgrDept = (findMember(team, node.target ?? "")?.department ?? "").trim();
			if (!mgrDept) continue;
			if (inGitRepo && nodeUsesPipelineWorktree(host, node, tempWf)) {
				if (!compositeMgrDepts.includes(mgrDept)) compositeMgrDepts.push(mgrDept);
			} else if (!standingMgrDepts.includes(mgrDept)) {
				standingMgrDepts.push(mgrDept);
			}
		}
		const standingPrimaryDept = standingMgrDepts[0];
		const standingDeptWtExisting = standingPrimaryDept ? host.departmentWorktreeOf(standingPrimaryDept) : undefined;
		const standingDeptWtId = standingPrimaryDept
			? (standingDeptWtExisting?.taskId ?? departmentWorktreeId(standingPrimaryDept))
			: undefined;
		const boundSnapIds = [
			...new Set(
				comp.nodeOrder
					.map((id) => comp.nodes[id]?.snapshotId)
					.filter((id): id is string => Boolean(id)),
			),
		];
		const sharedWorkspaceDesc = reusesWt
			? `pipeline wt/${options.reworkExisting!.worktreeId} (reused across stages)`
			: needsWt
				? compositeMgrDepts.length > 0
					? `pipeline wt/<wfId> (shared across stages; dept ${compositeMgrDepts.join(", ")} orchestrates inside wt/<wfId>)`
					: "pipeline wt/<wfId> (shared across stages)"
				: standingPrimaryDept
					? inGitRepo
						? `standing dept:${standingPrimaryDept} (${standingDeptWtId}${standingDeptWtExisting ? "" : ", lazy"} — separate from wt/<wfId>)`
						: `main directory (non-git; dept:${standingMgrDepts.join(", ")})`
					: boundSnapIds.length > 0
						? `read-only integration snapshot (${boundSnapIds.join(", ")}; held until completion, never auto-deleted)`
						: hasWritableAgent || hasWritableRun
							? "root main directory (direct edits; no isolated worktree)"
							: "none (read-only)";

		// Share the exact same settlement prediction core used by live `get_wf({ format: "json" })` and `settleQuiescenceInLock`.
		const settlementPred = describeWorkflowSettlementMechanics(tempWf, {
			inGitRepo,
			isNonReadOnlyManager: (n) => nodeIsNonReadOnlyManager(host, n),
			runBaseCwd: resolveWorkflowRunTarget(host, tempWf).cwd,
			...(standingDeptWtId ? { departmentWorktreeId: standingDeptWtId } : {}),
			preview: true,
		});
		const settlementDesc =
			settlementPred.settlementMode === "manual"
				? "manual (requires finish_wf)"
				: settlementPred.settlementMode === "conditional"
					? needsWt && hasNonReadOnlyManager
						? "conditional (manual if a worktree or non-read-only manager step runs, otherwise automatic)"
						: needsWt
							? "conditional (manual if a worktree is created, otherwise automatic)"
							: "conditional (manual if a non-read-only manager step runs, otherwise automatic)"
					: "automatic (auto-completes without finish_wf)";

		const ownerLabel =
			owner === "boss"
				? "boss"
				: `${host.codenameOf(owner)}(${owner})${ownerDepartment ? ` [dept ${ownerDepartment}]` : ""}`;
		const ownerMergeDest = options.parentWorktreeId
			? ` into wt/${options.parentWorktreeId}`
			: owner !== "boss" && ownerDepartment
				? ` into ${host.departmentWorktreeOf(ownerDepartment)?.taskId ?? departmentWorktreeId(ownerDepartment)}`
				: "";
		const settlementOwnerDesc =
			settlementPred.settlementMode === "automatic"
				? "automatic (no finish_wf needed)"
				: standingPrimaryDept && !needsWt
					? inGitRepo
						? `${ownerLabel} · merge: worktree({ action: "merge", id: "${standingDeptWtId}" }) then finish_wf`
						: `${ownerLabel} · settle via finish_wf`
					: needsWt || reusesWt
						? settlementPred.settlementMode === "manual" || reusesWt
							? `${ownerLabel} · merge: finish_wf({ merge: true })${ownerMergeDest}`
							: `${ownerLabel} · merge: finish_wf({ merge: true })${ownerMergeDest} if worktree is created, otherwise automatic`
						: `${ownerLabel} · settle via finish_wf${settlementPred.settlementMode === "manual" ? "" : " if manager step runs, otherwise automatic"}`;

		const pred = buildPreviewPredictabilitySummary({
			nodeOrder: comp.nodeOrder,
			nodes: comp.nodes,
			edges: comp.edges,
			entryNodes: comp.entryNodes,
			outputNodes: comp.outputNodes,
			...(tempWf.worktreeId ? { worktreeId: tempWf.worktreeId } : {}),
		});

		lines.push(
			"",
			`Component ${i + 1}${compLabel ? ` (${redactCommandSecrets(compLabel)})` : ""}`,
			`  Entry nodes: ${pred.entryNodes}`,
			`  Concurrent nodes: ${pred.concurrentNodes}`,
			`  Worktree: ${wtDesc}`,
			`  Shared workspace: ${sharedWorkspaceDesc}`,
			`  Access: ${accessDesc}`,
			`  Settlement: ${settlementDesc}`,
			`  Settlement owner: ${settlementOwnerDesc}`,
		);

		lines.push("  Topological levels (ignoring loop back-edges):");
		for (let level = 0; level < pred.levels.length; level += 1) {
			lines.push(`    ${level + 1}: ${pred.levels[level]!.join(", ")}`);
		}

		const idWidth = Math.max(4, ...comp.nodeOrder.map((id) => id.length));
		const runBaseCwd = resolveWorkflowRunTarget(host, tempWf).cwd;
		lines.push("  Nodes:");
		for (const id of comp.nodeOrder) {
			const node = comp.nodes[id]!;
			const padId = id.padEnd(idWidth);
			if (node.kind === "join") {
				const policy =
					node.join === "any"
						? "any"
						: node.join === "settle"
							? "settle"
							: typeof node.join === "number"
								? `quorum=${node.join}`
								: "all";
				const fast = node.cancelRest ? ", cancelRest" : "";
				const failMode = node.onFail ? `, onFail=${node.onFail}` : "";
				lines.push(`    ${padId}  -> join (${policy}${fast}${failMode}, 0-token barrier)`);
				continue;
			}
			if (node.kind === "run") {
				const cmds = node.run ?? [];
				const integ = node.integration ? `, integration=${node.integration}` : "";
				const snapTag = node.snapshotId ? `, snapshot=${node.snapshotId}` : "";
				const joinTag = node.join !== undefined ? `, join=${node.join}${node.cancelRest ? "+cancelRest" : ""}` : "";
				const runAccess = node.snapshotId || runNodeIsReadOnly(node, runBaseCwd) ? "read-only" : "writable";
				lines.push(`    ${padId}  -> run (${cmds.length} ${cmds.length === 1 ? "cmd" : "cmds"}${integ}${snapTag}${joinTag}, 0-token host gate, ${runAccess})`);
				continue;
			}
			const target = node.target ?? "?";
			const targetPool = resolvePoolInScope(team, target, ownerDepartment);
			const rawTarget = rawNodes[id]?.target?.trim();
			const routedDept = rawTarget && departmentBy(team, rawTarget) && departmentBy(team, rawTarget)?.manager === target ? rawTarget : undefined;
			const targetLabel = targetPool
				? `pool:${targetPool.name} (${targetPool.role}×${targetPool.members.length}${targetPool.temporary ? ", temp" : ""})`
				: routedDept
					? `dept:${routedDept} -> ${host.codenameOf(target)}(${target})`
					: `${host.codenameOf(target)}(${target})`;
			const tags: string[] = [];
			if (node.readOnly) tags.push("read-only");
			else tags.push("writer");
			if (!node.readOnly && node.isolate === false) tags.push("isolate=false");
			if (node.independent) tags.push("independent");
			if (node.snapshotId) tags.push(`snapshot=${node.snapshotId}`);
			if (nodeRequiresExplicitVerdict(tempWf, node)) tags.push("verdict required");
			if (node.join !== undefined) tags.push(`join=${node.join}${node.cancelRest ? "+cancelRest" : ""}`);
			if (node.writeScope && node.writeScope.length > 0) tags.push(`writeScope:${node.writeScope.length}`);
			lines.push(`    ${padId}  -> ${targetLabel} (${tags.join(", ")})`);
		}

		if (comp.edges.length > 0) {
			lines.push("  Edges:");
			for (const e of comp.edges) {
				const fromTag = e.ref ? `${e.from}#${e.ref}` : e.from;
				const guardTag = e.whenInferred ? `${e.when} [default]` : e.when;
				const maxTag = e.max !== undefined ? `, max=${e.max}` : "";
				const fastTag = e.failFast ? ", failFast" : e.drain ? ", drain" : "";
				const groupTag = e.loopGroup ? `, group=${e.loopGroup}` : "";
				const pipeTag = `, pipe=${e.pipe ?? "summary"}`;
				const flags: string[] = [];
				if (e.back) flags.push("[loop]");
				if (!comp.nodes[e.from]) flags.push("[external]");
				const flagTail = flags.length > 0 ? ` ${flags.join(" ")}` : "";
				lines.push(`    ${fromTag} -> ${e.to} (${guardTag}${maxTag}${fastTag}${groupTag}${pipeTag})${flagTail}`);
			}
		}

		lines.push(`  External deps: ${comp.externalRefs.length > 0 ? comp.externalRefs.join(", ") : "(none)"}`);
		lines.push(`  Back edges: ${pred.backEdges}`);
		lines.push(`  Loop budgets: ${pred.loopBudgets}`);
		lines.push(`  Failure destinations: ${pred.failureDestinations}`);
		const loops = comp.edges.filter((e) => e.max !== undefined || e.back);
		lines.push(
			`  Loops: ${
				loops.length > 0
					? loops.map((e) => `${e.from} -> ${e.to} (${e.when}${e.max !== undefined ? `, max=${e.max}` : ""})`).join("; ")
					: "(none)"
			}`,
		);
		lines.push(`  Outputs: ${comp.outputNodes.join(", ")} [${comp.outputInferred ? "inferred" : "explicit"}]`);
	}

	return lines.join("\n");
}

/**
 * Guard against unsafe `isolate: false` on writable workflow nodes inside a Git repository:
 * - Rework on an existing workflow that already owns a pipeline worktree must stay on that worktree;
 * - Parallel writable batches, pool targets, department-isolated members, or launches while other write tasks /
 *   isolated worktrees are already active cannot safely bypass `wf-*` worktree isolation (doing so previously caused
 *   `execution.ts` to silently allocate orphan step-level `t-*` worktrees while the workflow auto-archived on deliver).
 */
function validateWorkflowIsolateFalse(
	host: RuntimeHost,
	team: Team,
	actor: string,
	components: readonly CompiledComponent[],
	existingReworkWf?: GraphWorkflowRecord,
): { ok: true } | { ok: false; message: string } {
	if (!repoRoot(host.cwd)) return { ok: true };
	const writableComponents: Array<{ comp: CompiledComponent; noIsolateNodes: GraphNodeRecord[] }> = [];
	for (const comp of components) {
		const writableNodes = comp.nodeOrder
			.map((id) => ownNode(comp, id))
			.filter((n): n is GraphNodeRecord => {
				if (!n || n.kind !== "agent" || n.readOnly) return false;
				const targetMember = findMember(team, n.target ?? "");
				return targetMember?.role !== "manager";
			});
		if (writableNodes.length > 0) {
			writableComponents.push({
				comp,
				noIsolateNodes: writableNodes.filter((n) => n.isolate === false),
			});
		}
	}
	const allNoIsolate = writableComponents.flatMap((entry) => entry.noIsolateNodes);
	if (allNoIsolate.length === 0) return { ok: true };

	if (existingReworkWf?.worktreeId) {
		return {
			ok: false,
			message: `Refused: workflow "${existingReworkWf.id}" already owns pipeline worktree "${existingReworkWf.worktreeId}"; omit isolate (or pass isolate: true) so rework stays on its worktree.`,
		};
	}

	if (writableComponents.length > 1) {
		const ids = allNoIsolate.map((n) => n.id).join(", ");
		return {
			ok: false,
			message: `Refused: isolate: false cannot be used when launching multiple parallel writable workflows (${ids}); omit isolate so each workflow gets an isolated wf-* worktree (supports snapshot verification and finish_wf merge).`,
		};
	}

	for (const node of allNoIsolate) {
		const target = node.target ?? "";
		if (poolBy(team, stripPoolPrefix(target).name)) {
			return {
				ok: false,
				message: `Refused: isolate: false is not allowed on pool target "${target}" (node "${node.id}"); omit isolate so pool workflows use isolated wf-* worktrees.`,
			};
		}
		if (host.requiresDepartmentIsolation(target, actor)) {
			return {
				ok: false,
				message: `Refused: isolate: false is not allowed for department member "${target}" (node "${node.id}"); omit isolate so the workflow branches off the department worktree.`,
			};
		}
	}

	const activeWorktrees = host
		.worktreeList()
		.filter((wt) => !isScratchWorktree(wt) && !isSnapshotWorktree(wt) && !isDepartmentWorktree(wt));
	if (activeWorktrees.length > 0) {
		const preview = activeWorktrees.slice(0, 4).map((wt) => wt.taskId).join(", ");
		const more = activeWorktrees.length > 4 ? ` +${activeWorktrees.length - 4} more` : "";
		return {
			ok: false,
			message: `Refused: isolate: false cannot write directly to the main repository while ${activeWorktrees.length} active isolated worktree(s) exist (${preview}${more}); omit isolate so this workflow uses an isolated wf-* worktree.`,
		};
	}

	const activeWriters: string[] = [];
	for (const rec of host.assignedTasks.values()) {
		if (rec.target === "boss" || rec.readOnly === true || rec.waitingDependency === true) continue;
		if (rec.state !== "active" && rec.state !== "queued") continue;
		if (!host.isWriteTask(rec.target)) continue;
		activeWriters.push(rec.workflowId ?? rec.taskId);
	}
	if (activeWriters.length > 0) {
		const unique = [...new Set(activeWriters)];
		const preview = unique.slice(0, 4).join(", ");
		const more = unique.length > 4 ? ` +${unique.length - 4} more` : "";
		return {
			ok: false,
			message: `Refused: isolate: false cannot write directly to the main repository while other write task(s) are already in flight (${preview}${more}); omit isolate so this workflow uses an isolated wf-* worktree.`,
		};
	}

	return { ok: true };
}

/** Unified `create_wf` entry point for Boss and sitting Managers. */
export async function createWfForHost(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	actor: string,
	rawParams: BossCreateWfParams | MemberCreateWfParams,
	options?: { actorGeneration?: number },
): Promise<CreateWfResult> {
	const team = host.reload();
	const scope = resolveActorScope(team, actor);
	if (!scope.ok) return { ok: false, message: scope.message };
	const staleActor = staleWorkflowActor(host, actor, options?.actorGeneration);
	if (staleActor) return { ok: false, message: staleActor };
	host.reloadAssignedTasks();

	let req: ReturnType<typeof normalizeCreateWfRequest>;
	try {
		const rawNodes = (rawParams as { nodes?: unknown }).nodes;
		if (rawNodes && typeof rawNodes === "object" && !Array.isArray(rawNodes)) {
			for (const id of Object.keys(rawNodes)) validateNodeId(id);
		}
		req = normalizeCreateWfRequest(rawParams, { allowBossRoot: actor === "boss" });
	} catch (error) {
		return { ok: false, message: `Refused: ${(error as Error).message}` };
	}

	// 1) Boss root objective (`create_wf({ target: "boss", goal })`)
	if (req.mode === "boss_root") {
		if (req.preview === true) {
			const lines = [
				"[WORKFLOW PREVIEW]",
				"Mode: boss root objective · Validation: OK · Side effects: none",
				`Target: boss${req.title ? ` · Title: ${redactCommandSecrets(req.title)}` : ""}`,
				...(req.files?.length ? [`Files: ${req.files.length}`] : []),
			];
			return { ok: true, preview: true, isBossRoot: true, message: lines.join("\n") };
		}
		const wfId = makeWorkflowId();
		try {
			const created = await hooks.createBossRoot({
				wfId,
				goal: req.goal,
				...(req.title ? { title: req.title } : {}),
				...(req.files?.length ? { files: req.files } : {}),
				...(req.context ? { context: req.context } : {}),
			});
			return {
				ok: true,
				wfId: created.taskId,
				wfIds: [created.taskId],
				isBossRoot: true,
				message: `Root workflow ${created.taskId} created${created.title ? ` (${created.title})` : ""}.`,
			};
		} catch (error) {
			return { ok: false, message: `Refused: ${(error as Error).message}` };
		}
	}

	if (host.isPaused && req.preview !== true) {
		return { ok: false, code: "PAUSED", message: "The team is paused; call resume (or /ordon resume) before creating workflows." };
	}

	// 1b) Topology-clone rework (`create_wf({ wfId, context?, ... })` without nodes/target):
	//     clones the existing workflow's clean definition (resetting all edge counts) for round N+1,
	//     and optionally applies top-level overrides onto its sole entry agent node.
	if (req.mode === "rework_clone") {
		const existing = ownWorkflow(readWorkflowLedgerStrict(host.paths), req.wfId);
		if (!existing) {
			const archived = buildWfHistoryMap(host).get(req.wfId);
			if (archived) {
				return {
					ok: false,
					message: `Refused: workflow "${req.wfId}" is already ${archived.status} and archived. Omit wfId to start a new workflow.`,
				};
			}
			return { ok: false, message: `Refused: workflow "${req.wfId}" not found.` };
		}
		const actorReadScope = computeActorReadScope(team, actor, actor === "boss" ? "boss" : findMember(team, actor)?.role);
		if (!actorReadScope.canOwnWorkflow(existing)) {
			return { ok: false, message: `Refused: workflow "${req.wfId}" belongs to ${existing.owner}.` };
		}
		if (existing.status === "running") {
			return {
				ok: false,
				message: `Refused: workflow "${req.wfId}" is still running (round #${existing.round}). Wait for it to return, amend its running node with update_wf({ wfId: "${req.wfId}", ... }), or cancel it with finish_wf({ wfId: "${req.wfId}", outcome: "cancelled" }).`,
			};
		}
		if (existing.status !== "awaiting_settlement" && existing.status !== "blocked") {
			return {
				ok: false,
				message: `Refused: workflow "${req.wfId}" has status "${existing.status}" and cannot start a rework round.`,
			};
		}
		const cloned = cloneLiveWorkflowDefinitionNodes(existing);
		const clonedNodes = cloned.nodes;
		const topOutputSchema = (req as { outputSchema?: unknown }).outputSchema;
		const overrideKeys: string[] = [];
		if (req.title !== undefined) overrideKeys.push("title");
		if (req.goal !== undefined) overrideKeys.push("goal");
		if (req.files !== undefined) overrideKeys.push("files");
		if (req.writeScope !== undefined) overrideKeys.push("writeScope");
		if (req.context !== undefined) overrideKeys.push("context");
		if (req.refs !== undefined) overrideKeys.push("refs");
		if (req.snapshotId !== undefined) overrideKeys.push("snapshotId");
		if (topOutputSchema !== undefined) overrideKeys.push("outputSchema");
		if (overrideKeys.length > 0) {
			const entryAgents = existing.entryNodes.filter((id) => ownNode(existing, id)?.kind === "agent");
			if (entryAgents.length !== 1) {
				return {
					ok: false,
					message: `Refused: workflow "${existing.id}" has ${entryAgents.length} entry agent node(s) (${entryAgents.join(", ") || "none"}); cannot apply top-level ${overrideKeys.join("/")} unambiguously. Pass nodes explicitly to reshape, or omit top-level overrides to re-run the existing topology verbatim.`,
				};
			}
			const entryNode = clonedNodes[entryAgents[0]!]!;
			if (req.goal !== undefined) {
				const cleanGoal = req.goal.trim();
				if (!cleanGoal) return { ok: false, message: "Refused: create_wf goal must be a non-empty string." };
				entryNode.goal = cleanGoal;
			}
			if (req.title !== undefined) {
				const cleanTitle = req.title.trim();
				if (cleanTitle) entryNode.title = cleanTitle;
				else delete entryNode.title;
			}
			if (req.context !== undefined) {
				const cleanContext = req.context.trim();
				if (cleanContext) entryNode.context = cleanContext;
				else delete entryNode.context;
			}
			if (req.files !== undefined) entryNode.files = req.files;
			if (req.writeScope !== undefined) entryNode.writeScope = req.writeScope;
			if (req.refs !== undefined) entryNode.refs = req.refs;
			if (req.snapshotId !== undefined) {
				const cleanSnap = req.snapshotId.trim();
				if (cleanSnap) entryNode.snapshotId = cleanSnap;
				else delete entryNode.snapshotId;
			}
			if (topOutputSchema !== undefined) {
				entryNode.outputSchema = topOutputSchema as Record<string, unknown>;
			}
		}
		const clonedName = req.name ?? cloned.name;
		req = {
			mode: "graph",
			wfId: existing.id,
			...(clonedName ? { name: clonedName } : {}),
			nodes: clonedNodes,
			...(cloned.edges?.length ? { edges: cloned.edges } : {}),
			...(cloned.output?.length ? { output: cloned.output } : {}),
			...(req.overrideManager ? { overrideManager: true } : {}),
			...(req.preview ? { preview: true } : {}),
		};
	}

	// 1c) Cross-workflow template clone (`create_wf({ fromWfId, nodes?, ... })`):
	//     clones a live or archived workflow's topology into a brand-new independent workflow & worktree,
	//     merging any named node patches and inheriting all unmentioned nodes and edges.
	if (req.mode === "template_clone") {
		const liveSrc = ownWorkflow(readWorkflowLedgerStrict(host.paths), req.fromWfId);
		const histSrc = liveSrc ? undefined : buildWfHistoryMap(host).get(req.fromWfId);
		if (!liveSrc && !histSrc) {
			return { ok: false, message: `Refused: template workflow "${req.fromWfId}" not found.` };
		}
		const actorReadScope = computeActorReadScope(team, actor, actor === "boss" ? "boss" : findMember(team, actor)?.role);
		const canViewTemplate = liveSrc
			? actorReadScope.canViewWorkflow(liveSrc)
			: actorReadScope.canViewArchivedWorkflow(histSrc!);
		if (!canViewTemplate) {
			return {
				ok: false,
				message: `Refused: template workflow "${req.fromWfId}" is outside your visible department scope.`,
			};
		}
		let baseNodes: Record<string, GraphNodeInput>;
		let baseEdges: string[] | undefined;
		let baseOutput: string[] | undefined;
		let baseName: string | undefined;
		let baseEntryNodes: string[];
		if (liveSrc) {
			const cloned = cloneLiveWorkflowDefinitionNodes(liveSrc);
			baseNodes = cloned.nodes;
			baseEdges = cloned.edges;
			baseOutput = cloned.output;
			baseName = cloned.name;
			baseEntryNodes = [...liveSrc.entryNodes];
		} else {
			const cloned = cloneArchivedWorkflowDefinitionNodes(histSrc!);
			if (!cloned.ok) return { ok: false, message: `Refused: ${cloned.message}` };
			baseNodes = cloned.nodes;
			baseEdges = cloned.edges;
			baseOutput = cloned.output;
			baseName = cloned.name;
			baseEntryNodes = cloned.entryNodes;
		}

		let finalNodes: Record<string, GraphNodeInput>;
		const finalEdges = req.hasExplicitEdges ? req.edges : baseEdges;
		const finalOutput = req.output ?? baseOutput;
		if (req.nodes) {
			if (!req.hasExplicitEdges && !req.output) {
				const unknown = Object.keys(req.nodes).filter((nid) => !Object.hasOwn(baseNodes, nid));
				if (unknown.length > 0) {
					return {
						ok: false,
						message: `Refused: node(s) ${unknown.map((id) => `"${id}"`).join(", ")} do not exist in template workflow "${req.fromWfId}" (existing nodes: ${Object.keys(baseNodes).join(", ")}); pass edges explicitly if adding new nodes.`,
					};
				}
			}
			try {
				finalNodes = applyWorkflowTopSharedContext(
					mergePartialWorkflowNodes(baseNodes, req.nodes, req.presets, req.nodeUses),
					{ goal: req.goal, context: req.context },
				);
			} catch (error) {
				return { ok: false, message: `Refused: ${(error as Error).message}` };
			}
		} else {
			finalNodes = baseNodes;
			const topOutputSchema = (req as { outputSchema?: unknown }).outputSchema;
			const overrideKeys: string[] = [];
			if (req.title !== undefined) overrideKeys.push("title");
			if (req.goal !== undefined) overrideKeys.push("goal");
			if (req.files !== undefined) overrideKeys.push("files");
			if (req.writeScope !== undefined) overrideKeys.push("writeScope");
			if (req.context !== undefined) overrideKeys.push("context");
			if (req.refs !== undefined) overrideKeys.push("refs");
			if (req.snapshotId !== undefined) overrideKeys.push("snapshotId");
			if (topOutputSchema !== undefined) overrideKeys.push("outputSchema");
			if (overrideKeys.length > 0) {
				const entryAgents = baseEntryNodes.filter((id) => {
					const n = Object.hasOwn(finalNodes, id) ? finalNodes[id] : undefined;
					return Boolean(n && n.run === undefined && !(n.target === undefined && n.join !== undefined));
				});
				if (entryAgents.length !== 1) {
					return {
						ok: false,
						message: `Refused: template workflow "${req.fromWfId}" has ${entryAgents.length} entry agent node(s) (${entryAgents.join(", ") || "none"}); pass nodes: { nodeId: { ... } } to apply ${overrideKeys.join("/")} unambiguously.`,
					};
				}
				const entryNode = finalNodes[entryAgents[0]!]!;
				if (req.goal !== undefined) {
					const cleanGoal = req.goal.trim();
					if (!cleanGoal) return { ok: false, message: "Refused: create_wf goal must be a non-empty string." };
					entryNode.goal = cleanGoal;
				}
				if (req.title !== undefined) {
					const cleanTitle = req.title.trim();
					if (cleanTitle) entryNode.title = cleanTitle;
					else delete entryNode.title;
				}
				if (req.context !== undefined) {
					const cleanContext = req.context.trim();
					if (cleanContext) entryNode.context = cleanContext;
					else delete entryNode.context;
				}
				if (req.files !== undefined) entryNode.files = req.files;
				if (req.writeScope !== undefined) entryNode.writeScope = req.writeScope;
				if (req.refs !== undefined) entryNode.refs = req.refs;
				if (req.snapshotId !== undefined) {
					const cleanSnap = req.snapshotId.trim();
					if (cleanSnap) entryNode.snapshotId = cleanSnap;
					else delete entryNode.snapshotId;
				}
				if (topOutputSchema !== undefined) {
					entryNode.outputSchema = topOutputSchema as Record<string, unknown>;
				}
			}
		}

		const missingGoalNodes = Object.entries(finalNodes)
			.filter(
				([, def]) =>
					def.run === undefined &&
					!(def.target === undefined && def.join !== undefined) &&
					!def.independent &&
					(!def.goal || !def.goal.trim()),
			)
			.map(([nid]) => nid);
		if (missingGoalNodes.length > 0) {
			return {
				ok: false,
				message: `Refused: template workflow "${req.fromWfId}" is missing goal on agent node(s) ${missingGoalNodes.join(", ")} (legacy archive); supply goal inside nodes: { ${missingGoalNodes[0]}: { goal: "..." } }.`,
			};
		}

		const clonedName = req.name ?? baseName;
		req = {
			mode: "graph",
			...(clonedName ? { name: clonedName } : {}),
			...(req.parentWfId ? { parentWfId: req.parentWfId } : {}),
			nodes: finalNodes,
			...(finalEdges?.length ? { edges: finalEdges } : {}),
			...(finalOutput?.length ? { output: finalOutput } : {}),
			...(req.overrideManager ? { overrideManager: true } : {}),
			...(req.includeDeptChanges !== undefined ? { includeDeptChanges: req.includeDeptChanges } : {}),
			...(req.preview ? { preview: true } : {}),
		};
	}

	// 2) Graph mode (covers 1-node shortcut, parallel disconnected nodes/subgraphs, multi-step pipelines, and same-wfId rework round N+1!)
	// A rework round on an existing workflow resolves targets (notably department pools) in that workflow's own
	// department scope: boss reworks have the root scope (""), so an eng pool would otherwise be unresolvable.
	const reworkExisting = req.wfId ? ownWorkflow(readWorkflowLedgerStrict(host.paths), req.wfId) : undefined;

	// Partial-patch rework: when `wfId` is given with `nodes` whose keys all exist in `reworkExisting` and
	// `edges`/`output` are omitted, merge patched fields onto the existing nodes and inherit all unmentioned nodes + edges!
	let mergedReworkPartialPatch = false;
	if (
		reworkExisting &&
		!req.isSingleShortcut &&
		!req.hasExplicitEdges &&
		!req.output &&
		reworkExisting.nodeOrder.length > 0 &&
		Object.keys(req.nodes).every((nid) => Boolean(ownNode(reworkExisting, nid)))
	) {
		const actorReadScope = computeActorReadScope(team, actor, actor === "boss" ? "boss" : findMember(team, actor)?.role);
		if (actorReadScope.canOwnWorkflow(reworkExisting)) {
			const base = cloneLiveWorkflowDefinitionNodes(reworkExisting);
			try {
				const mergedNodes = applyWorkflowTopSharedContext(
					mergePartialWorkflowNodes(base.nodes, req.nodes, req.presets, req.nodeUses),
					{ goal: req.workflowGoal, context: req.workflowContext },
				);
				req = {
					...req,
					...(req.name ? {} : base.name ? { name: base.name } : {}),
					nodes: mergedNodes,
					presets: undefined,
					nodeUses: undefined,
					workflowGoal: undefined,
					workflowContext: undefined,
					...(base.edges?.length ? { edges: base.edges } : {}),
					...(base.output?.length ? { output: base.output } : {}),
				};
				mergedReworkPartialPatch = true;
			} catch (error) {
				return { ok: false, message: `Refused: ${(error as Error).message}` };
			}
		}
	}
	if (!mergedReworkPartialPatch && ((req.presets && req.nodeUses) || req.workflowGoal || req.workflowContext)) {
		try {
			const expanded = req.presets && req.nodeUses ? expandNodesWithPresets(req.nodes, req.presets, req.nodeUses) : req.nodes;
			req = {
				...req,
				nodes: applyWorkflowTopSharedContext(expanded, { goal: req.workflowGoal, context: req.workflowContext }),
				presets: undefined,
				nodeUses: undefined,
				workflowGoal: undefined,
				workflowContext: undefined,
			};
		} catch (error) {
			return { ok: false, message: `Refused: ${(error as Error).message}` };
		}
	}
	if (Object.values(req.nodes).some((n) => n.gate !== undefined)) {
		try {
			const expanded = expandAgentGates(req.nodes, req.edges ?? [], req.output);
			req = {
				...req,
				nodes: expanded.nodes,
				...(expanded.edges.length ? { edges: expanded.edges } : {}),
				...(expanded.output?.length ? { output: expanded.output } : {}),
			};
		} catch (error) {
			return { ok: false, message: `Refused: ${(error as Error).message}` };
		}
	}
	const canon = canonicalizeNodes(
		team,
		actor,
		reworkExisting ? reworkExisting.ownerDepartment : scope.ownerDepartment,
		req.nodes,
		req.overrideManager === true,
	);
	if (!canon.ok) return { ok: false, message: `Refused: ${canon.message}` };

	const now = Date.now();
	const wfHistoryMap = buildWfHistoryMap(host);
	const taskHistoryMap = buildTaskHistoryMap(host);

	let components: CompiledComponent[];
	try {
		components = compileWorkflowComponents(
			{
				nodes: canon.nodes,
				...(req.edges ? { edges: req.edges } : {}),
				...(req.output ? { output: req.output } : {}),
			},
			{
				now,
				isReadOnlyTarget: (t) => canon.readOnlyTargets.has(t),
				resolveExternalWf: externalWfResolver(host, wfHistoryMap, taskHistoryMap),
			},
		);
	} catch (error) {
		return { ok: false, message: `Refused: ${(error as Error).message}` };
	}

	// Upfront fail-closed validation of all cross-workflow `refs` across every compiled node (syntax, existence, round, visibility).
	{
		const liveLedgerForRefs = readWorkflowLedgerStrict(host.paths);
		const refActorRole = actor === "boss" ? "boss" : findMember(team, actor)?.role;
		const refActorScope = computeActorReadScope(team, actor, refActorRole);
		for (const comp of components) {
			for (const nid of comp.nodeOrder) {
				const n = comp.nodes[nid];
				if (!n?.refs?.length) continue;
				const checkedRefs = resolveWorkflowRefsBlock({
					refs: n.refs,
					liveWorkflows: liveLedgerForRefs.workflows,
					wfHistoryMap,
					canViewLiveWorkflow: (targetWf) => refActorScope.canViewWorkflow(targetWf),
					canViewArchivedWorkflow: (targetHist) => refActorScope.canViewArchivedWorkflow(targetHist),
					codenameOf: (m) => host.codenameOf(m),
					projectRoot: host.paths.projectRoot,
					membersDir: host.paths.members,
				});
				if (!checkedRefs.ok) {
					return { ok: false, message: `Refused: node "${nid}": ${checkedRefs.error}` };
				}
			}
		}
	}

	// Upfront fail-closed validation of explicit integration snapshot bindings (`snapshotId`).
	const snapGuard = validateWorkflowSnapshotBindings(
		host,
		team,
		actor,
		components.map((comp) => comp.nodeOrder.map((nid) => comp.nodes[nid]!)),
	);
	if (!snapGuard.ok) return { ok: false, message: snapGuard.message };

	// 2a) Rework round N+1 on an existing wfId!
	if (req.wfId) {
		if (components.length !== 1) {
			return {
				ok: false,
				message: `Refused: rework on existing wfId "${req.wfId}" must be a single connected pipeline bound to its worktree (got ${components.length} disconnected components); omit wfId to launch new parallel workflows.`,
			};
		}
		const component = components[0]!;
		const compIsSingle =
			component.nodeOrder.length === 1 &&
			component.edges.length === 0 &&
			component.nodes[component.nodeOrder[0]!]?.kind === "agent";
		const existing = ownWorkflow(readWorkflowLedgerStrict(host.paths), req.wfId);
		if (!existing) {
			const archived = wfHistoryMap.get(req.wfId);
			if (archived) {
				return {
					ok: false,
					message: `Refused: workflow "${req.wfId}" is already ${archived.status} and archived. Omit wfId to start a new workflow.`,
				};
			}
			return { ok: false, message: `Refused: workflow "${req.wfId}" not found.` };
		}
		const actorReadScope = computeActorReadScope(team, actor, actor === "boss" ? "boss" : findMember(team, actor)?.role);
		if (!actorReadScope.canOwnWorkflow(existing)) {
			return { ok: false, message: `Refused: workflow "${req.wfId}" belongs to ${existing.owner}.` };
		}
		if (existing.status === "running") {
			return {
				ok: false,
				message: `Refused: workflow "${req.wfId}" is still running (round #${existing.round}). Wait for it to return, amend its running node with update_wf({ wfId: "${req.wfId}", ... }), or cancel it with finish_wf({ wfId: "${req.wfId}", outcome: "cancelled" }).`,
			};
		}
		if (existing.status !== "awaiting_settlement" && existing.status !== "blocked") {
			return {
				ok: false,
				message: `Refused: workflow "${req.wfId}" has status "${existing.status}" and cannot start a rework round.`,
			};
		}
		const guard = validateNonBossRunNodes(
			host,
			existing.owner,
			existing.ownerDepartment,
			existing.id,
			component.nodes,
			existing,
		);
		if (!guard.ok) return { ok: false, message: guard.message };
		const isoGuard = validateWorkflowIsolateFalse(host, team, actor, [component], existing);
		if (!isoGuard.ok) return { ok: false, message: isoGuard.message };

		if (req.preview === true) {
			const overlap = collectPreviewWriteScopeOverlaps(
				host,
				team,
				actor,
				existing.ownerDepartment,
				[component],
				existing,
			);
			const baseMsg = formatWorkflowPreview(host, team, existing.owner, existing.ownerDepartment, [component], req.nodes, {
				topName: req.name ?? existing.name,
				reworkExisting: existing,
				...(existing.parentWorktreeId ? { parentWorktreeId: existing.parentWorktreeId } : {}),
				paused: host.isPaused,
			});
			return {
				ok: true,
				preview: true,
				wfId: existing.id,
				round: existing.round + 1,
				...(overlap.warnings.length > 0 ? { warnings: overlap.warnings } : {}),
				...(overlap.parallelNotes.length > 0 ? { parallelNotes: overlap.parallelNotes } : {}),
				message: appendPreviewOverlapBlocks(baseMsg, overlap),
			};
		}

		const fx = newEffects();
		const nextRoundResult = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
			const wf = ownWorkflow(ledger, req.wfId!);
			if (!wf) {
				return { ok: false as const, message: `Workflow "${req.wfId}" changed state concurrently; refresh with get_wf.` };
			}
			const ctx = createTransitionCtx(host, ledger, wfHistoryMap, taskHistoryMap, now);
			const res = applyReworkRoundInLock(
				ctx,
				wf,
				component,
				{ ...(req.name ? { name: req.name } : {}), compIsSingle },
				fx,
			);
			if (res.ok) markDirty();
			return res;
		});
		if (!nextRoundResult.ok) return { ok: false, message: `Refused: ${nextRoundResult.message}` };
		// Evict any still-buffered prior-round `[WF DONE]` / `[WF BLOCKED]` or old step notifications once Round N+1 is live.
		evictStaleWorkflowNotifications(host, existing);
		const nextRoundSnap = ownWorkflow(readWorkflowLedgerStrict(host.paths), req.wfId);
		if (nextRoundSnap) clearAutoReleasePendingForWorkflow(host, nextRoundSnap);

		const fxOut = await executeEffects(host, hooks, req.wfId, fx, {
			inline: true,
			actor,
			...(options?.actorGeneration !== undefined ? { actorGeneration: options.actorGeneration } : {}),
		});
		const tempSweepNotes =
			!host.stopped && !host.closing && !host.isPaused
				? await host.sweepDeferredTemporaryReleases({ actor }).catch(() => [] as string[])
				: [];
		const snap = ownWorkflow(readWorkflowLedgerStrict(host.paths), req.wfId);
		const header = `Started round #${nextRoundResult.round} on ${req.wfId}${snap?.worktreeId ? ` (reusing worktree ${snap.worktreeId})` : ""}:`;
		const body = snap ? renderGraph(host, snap, compIsSingle) : `Workflow ${req.wfId} completed immediately.`;
		return {
			ok: true,
			wfId: req.wfId,
			wfIds: [req.wfId],
			round: nextRoundResult.round,
			...(fxOut.warnings.length ? { warnings: fxOut.warnings } : {}),
			...(fxOut.parallelNotes.length ? { parallelNotes: fxOut.parallelNotes } : {}),
			message: [header, body, ...fxOut.notes, ...tempSweepNotes].filter(Boolean).join("\n"),
		};
	}

	// 3b) New workflow(s): each disconnected component becomes its own independent wf-* pipeline!
	const isoGuard = validateWorkflowIsolateFalse(host, team, actor, components);
	if (!isoGuard.ok) return { ok: false, message: isoGuard.message };
	const explicitParentWfId = req.parentWfId?.trim() || undefined;
	if (explicitParentWfId) {
		try {
			resolveTaskLineageForHost(host, "wf-check", actor, true, explicitParentWfId, host.assignedTasks);
		} catch (error) {
			return { ok: false, message: `Refused: ${(error as Error).message}` };
		}
	}
	// When no explicit parentWfId was passed, infer the unambiguous single active/queued task of `actor`
	// (matching `resolveTaskLineageForHost`) so parent->child workflow lineage survives even when child
	// workflows are in `{ run }` gates or `awaiting_settlement` with no live `tasks.json` rows.
	let effectiveParentWfId = explicitParentWfId;
	if (!effectiveParentWfId) {
		const ownTasks = [...host.assignedTasks.values()].filter(
			(rec) => rec.target === actor && (rec.state === "active" || rec.state === "queued"),
		);
		const activeOwn = ownTasks.filter((rec) => rec.state === "active");
		const ownPool = activeOwn.length > 0 ? activeOwn : ownTasks;
		if (ownPool.length === 1) {
			effectiveParentWfId = ownPool[0]!.taskId;
		}
	}

	// Boundary 2B: When a non-boss actor (e.g. a department Manager handed a node inside a parent `wt/<parentWfId>`)
	// creates child workflows, inherit the parent pipeline worktree so child write pipelines branch from and
	// `--no-ff` merge back into `wt/<parentWfId>` instead of polluting the standing `dept-*` main branch.
	let inheritedParentWorktreeId: string | undefined;
	if (actor !== "boss") {
		let candidateWtId: string | undefined;
		if (effectiveParentWfId) {
			const parentTask = host.assignedTasks.get(effectiveParentWfId);
			candidateWtId =
				parentTask?.worktreeId ??
				ownWorkflow(readWorkflowLedgerStrict(host.paths), effectiveParentWfId)?.worktreeId;
		} else {
			const boundDir = host.worktrees.boundDirOf(actor);
			if (boundDir) {
				const matched = host
					.worktreeList()
					.find(
						(w) =>
							!isDepartmentWorktree(w) &&
							!isScratchWorktree(w) &&
							!isSnapshotWorktree(w) &&
							w.path === boundDir,
					);
				candidateWtId = matched?.taskId;
			}
		}
		if (candidateWtId) {
			const parentWt = host.worktreeOf(candidateWtId);
			if (
				parentWt &&
				!isDepartmentWorktree(parentWt) &&
				!isScratchWorktree(parentWt) &&
				!isSnapshotWorktree(parentWt) &&
				existsSync(parentWt.path)
			) {
				inheritedParentWorktreeId = parentWt.taskId;
			}
		}
	}

	const componentWfIds = components.map(() => makeWorkflowId());
	for (let i = 0; i < components.length; i += 1) {
		const guard = validateNonBossRunNodes(
			host,
			scope.owner,
			scope.ownerDepartment,
			componentWfIds[i]!,
			components[i]!.nodes,
		);
		if (!guard.ok) return { ok: false, message: guard.message };
	}

	if (req.preview === true) {
		const overlap = collectPreviewWriteScopeOverlaps(
			host,
			team,
			actor,
			scope.ownerDepartment,
			components,
		);
		const baseMsg = formatWorkflowPreview(host, team, scope.owner, scope.ownerDepartment, components, req.nodes, {
			topName: req.name,
			...(inheritedParentWorktreeId ? { parentWorktreeId: inheritedParentWorktreeId } : {}),
			paused: host.isPaused,
		});
		return {
			ok: true,
			preview: true,
			...(overlap.warnings.length > 0 ? { warnings: overlap.warnings } : {}),
			...(overlap.parallelNotes.length > 0 ? { parallelNotes: overlap.parallelNotes } : {}),
			message: appendPreviewOverlapBlocks(baseMsg, overlap),
		};
	}

	const createdIds: string[] = [];
	const renderedParts: string[] = [];
	const allWarnings: string[] = [];
	const allParallelNotes: string[] = [];
	let allSingleReceipts = true;

	const preparedComponents: Array<{
		wfId: string;
		wf: GraphWorkflowRecord;
		fx: ReturnType<typeof newEffects>;
		compIsSingle: boolean;
	}> = [];
	for (let i = 0; i < components.length; i += 1) {
		const comp = components[i]!;
		const wfId = componentWfIds[i]!;
		const compIsSingle =
			comp.nodeOrder.length === 1 &&
			comp.edges.length === 0 &&
			comp.nodes[comp.nodeOrder[0]!]?.kind === "agent";
		const entryId = comp.entryNodes[0] ?? comp.nodeOrder[0];
		const entryTitle = entryId ? comp.nodes[entryId]?.title?.trim() || undefined : undefined;
		let rawCompName: string | undefined;
		if (components.length === 1) {
			rawCompName = req.name ?? entryTitle;
		} else {
			const label = entryTitle ?? entryId;
			rawCompName = req.name && label ? `${req.name} · ${label}` : (req.name ?? label);
		}
		const compName = rawCompName
			? clipText(redactCommandSecrets(rawCompName), MAX_WORKFLOW_NAME_CHARS, "…")
			: undefined;
		const wf = makeFreshWorkflowRecord(wfId, comp, {
			...(compName ? { name: compName } : {}),
			owner: scope.owner,
			ownerDepartment: scope.ownerDepartment,
			...(effectiveParentWfId ? { parentWfId: effectiveParentWfId } : {}),
			...(inheritedParentWorktreeId ? { parentWorktreeId: inheritedParentWorktreeId } : {}),
			...(req.includeDeptChanges !== undefined ? { includeDeptChanges: req.includeDeptChanges } : {}),
			isSingleShortcut: compIsSingle,
			now,
		});
		preparedComponents.push({ wfId, wf, fx: newEffects(), compIsSingle });
	}

	// Commit all independent workflow components (plus pre-bound initial dispatch task IDs when unpaused)
	// in a single atomic `workflows.json` transaction instead of K separate writes.
	const prebindActive = !host.isPaused;
	mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		const ctx = createTransitionCtx(host, ledger, wfHistoryMap, taskHistoryMap, now);
		for (const item of preparedComponents) {
			ledger.workflows[item.wfId] = item.wf;
			advanceInLock(ctx, item.wf, item.fx, true);
			if (prebindActive) {
				for (const d of item.fx.dispatch) {
					const cur = ownNode(item.wf, d.nodeId);
					if (cur && cur.state === "running" && cur.kind === "agent" && !cur.taskId) {
						const preId = makeTaskId();
						cur.taskId = preId;
						delete cur.pausedDispatch;
						recordNodeAttemptStart(cur, {
							taskId: preId,
							boundTarget: cur.target ?? "",
							startedAt: now,
						});
						cur.updatedAt = now;
						d.preallocatedTaskId = preId;
					}
				}
			}
		}
		if (preparedComponents.length > 0) markDirty();
	});
	for (const item of preparedComponents) {
		clearAutoReleasePendingForWorkflow(host, item.wf);
	}

	const sharedHistory = { wfHistoryMap, taskHistoryMap };
	const fxOutputs: Array<Awaited<ReturnType<typeof executeEffects>>> = new Array(preparedComponents.length);
	if (preparedComponents.length <= 1) {
		for (let i = 0; i < preparedComponents.length; i += 1) {
			const item = preparedComponents[i]!;
			fxOutputs[i] = await executeEffects(host, hooks, item.wfId, item.fx, {
				inline: true,
				actor,
				sharedHistory,
				...(options?.actorGeneration !== undefined ? { actorGeneration: options.actorGeneration } : {}),
			});
		}
	} else {
		const COMPONENT_DISPATCH_CONCURRENCY = 8;
		const batchPostBinds: DeferredPostBindEntry[] = [];
		let nextCompIdx = 0;
		const workerCount = Math.min(COMPONENT_DISPATCH_CONCURRENCY, preparedComponents.length);
		await Promise.all(
			Array.from({ length: workerCount }, async () => {
				while (nextCompIdx < preparedComponents.length) {
					const idx = nextCompIdx;
					nextCompIdx += 1;
					const item = preparedComponents[idx]!;
					fxOutputs[idx] = await executeEffects(host, hooks, item.wfId, item.fx, {
						inline: true,
						actor,
						sharedHistory,
						deferredPostBinds: batchPostBinds,
						deferOnChange: true,
						...(options?.actorGeneration !== undefined ? { actorGeneration: options.actorGeneration } : {}),
					});
				}
			}),
		);
		if (batchPostBinds.length > 0) {
			await flushDeferredPostBinds(host, batchPostBinds);
		}
		hooks.onChange();
	}

	const finalLedger = readWorkflowLedgerStrict(host.paths);
	for (let i = 0; i < preparedComponents.length; i += 1) {
		const { wfId, wf, compIsSingle } = preparedComponents[i]!;
		const fxOut = fxOutputs[i]!;
		if (fxOut.warnings.length) allWarnings.push(...fxOut.warnings);
		if (fxOut.parallelNotes.length) allParallelNotes.push(...fxOut.parallelNotes);
		const snap = ownWorkflow(finalLedger, wfId);
		createdIds.push(wfId);
		if (compIsSingle) {
			const onlyRecord = snap ?? wf;
			const only = ownNode(onlyRecord, onlyRecord.nodeOrder[0]!)!;
			const who = only.assignedMember ? host.codenameOf(only.assignedMember) : (only.target ?? "?");
			const labelPart = components.length > 1 && onlyRecord.name ? ` (${onlyRecord.name})` : "";
			renderedParts.push(
				[
					`Created ${wfId}${labelPart} -> ${who}${only.readOnly ? " (read-only)" : ""}${snap?.worktreeId ? ` [wt:${snap.worktreeId}]` : ""}.`,
					...fxOut.notes,
				]
					.filter(Boolean)
					.join("\n"),
			);
		} else {
			allSingleReceipts = false;
			renderedParts.push(
				[
					snap ? renderGraph(host, snap) : `[${wfId}] completed immediately`,
					...fxOut.notes,
				]
					.filter(Boolean)
					.join("\n"),
			);
		}
	}

	return {
		ok: true,
		wfId: createdIds[0],
		wfIds: createdIds,
		round: 1,
		...(allWarnings.length ? { warnings: allWarnings } : {}),
		...(allParallelNotes.length ? { parallelNotes: allParallelNotes } : {}),
		message:
			createdIds.length === 1
				? renderedParts[0]!
				: allSingleReceipts
					? `Created ${createdIds.length} independent workflow pipeline(s) (${createdIds.join(", ")}):\n${renderedParts.map((p) => `- ${p}`).join("\n")}`
					: `Created ${createdIds.length} independent workflow pipeline(s) (${createdIds.join(", ")}):\n\n${renderedParts.join("\n\n")}`,
	};
}
