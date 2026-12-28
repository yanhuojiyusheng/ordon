/**
 * Shared pure query orchestration for `get_wf` across Host (`src/workflow/graph-query.ts`)
 * and Rack (`src/rack/member-tasks.ts`).
 *
 * Strictly strip-types safe (zero heavy dependencies; relative value imports keep the `.ts` suffix).
 * Host supplies in-memory/runtime adapters and Rack supplies disk adapters; all lookup, visibility,
 * serialization, deliverable extraction, partial-missing vs. strict-integration branching, archived
 * text rendering, definition lookup, and incremental change-diff logic run through this single core.
 */

import {
	GET_WF_MAX_MAX_CHARS,
	GET_WF_MIN_MAX_CHARS,
	type GetWfDetailLevel,
} from "../tools/wf-schema.ts";
import { readContainedDeliverableBody, sanitizeDeliverableDecisionBrief } from "./deliverable.ts";
import {
	evaluateNodeContentFreshness,
	formatContentRev,
	latestWorkflowContentRevision,
	lookupWorkflowContentRev,
	type GraphWorkflowHistoryRecord,
	type GraphWorkflowRecord,
} from "./graph-model.ts";
import { nodeBadge, renderWorkflowSummaryLine, topologicalNodeOrder } from "./graph-render.ts";
import { clipText, redactCommandSecrets } from "./report.ts";
import type { SettlementWorkflowInput } from "./settlement-summary.ts";
import {
	buildWfChangeSnapshot,
	buildWfChangesJsonPayload,
	diffWfChangeSnapshots,
	formatWfChangesText,
	type GetWfChangesJsonSnapshot,
	type WfChangeSnapshot,
} from "./wf-changes.ts";
import { resolveVisibleWorkflow, type ActorReadScope } from "./wf-read-model.ts";
import {
	formatPoolOrgMetadata,
	relOutputPath,
	serializeArchivedWorkflowDefinition,
	serializeArchivedWorkflowForJson,
	serializeIntegrationPreviewForJson,
	serializeLiveWorkflowDefinition,
	serializeLiveWorkflowForJson,
	toCompactJsonWorkflow,
	WF_DEFINITION_REFUSED_PREFIX,
	type GetWfJsonActiveMember,
	type GetWfJsonCapabilities,
	type GetWfJsonDecisionChangesSummary,
	type GetWfJsonDepartment,
	type GetWfJsonIntegrationPreview,
	type GetWfJsonIntegrationSkippedItem,
	type GetWfJsonMember,
	type GetWfJsonMissingWorkflow,
	type GetWfJsonOrchestration,
	type GetWfJsonPool,
	type GetWfJsonSnapshot,
	type GetWfJsonTask,
	type GetWfJsonTemplateEntry,
	type GetWfJsonTemplateRebindIssue,
	type GetWfJsonVerificationRun,
	type GetWfJsonWorkflow,
} from "./wf-snapshot.ts";
import type { IntegrationPreviewResult } from "./worktree-integration-preview.ts";
import { shortContentDigest } from "./worktree-fingerprint.ts";

export interface WfQueryScope {
	actor: string;
	role: string;
	department: string;
}

export interface WfIntegrationAttachment {
	json: GetWfJsonIntegrationPreview;
	text: string;
}

export type WfIntegrationCandidate =
	| { kind: "live"; workflow: GraphWorkflowRecord }
	| { kind: "archived"; workflow: GraphWorkflowHistoryRecord };

export type WfWorktreeProbe =
	| { kind: "integrable"; worktreeId: string }
	| { kind: "no_worktree" }
	| { kind: "worktree_missing" }
	| { kind: "department_worktree" };

/**
 * Partition integration preview candidates into actually-integrable worktrees vs explicitly skipped workflows
 * with objective reasons, shared verbatim by Host and Rack.
 */
export function partitionIntegrationCandidates(
	candidates: readonly WfIntegrationCandidate[],
	probeWorktree: (wf: GraphWorkflowRecord) => WfWorktreeProbe,
): {
	includedWfIds: string[];
	includedWorktreeIds: string[];
	wfIdByWorktreeId: Map<string, string>;
	skipped: GetWfJsonIntegrationSkippedItem[];
} {
	const includedWfIds: string[] = [];
	const includedWorktreeIds: string[] = [];
	const wfIdByWorktreeId = new Map<string, string>();
	const skipped: GetWfJsonIntegrationSkippedItem[] = [];

	for (const cand of candidates) {
		if (cand.kind === "archived") {
			skipped.push({ id: cand.workflow.id, reason: "archived" });
			continue;
		}
		const wf = cand.workflow;
		const probe = probeWorktree(wf);
		if (probe.kind !== "integrable") {
			skipped.push({ id: wf.id, reason: probe.kind });
			continue;
		}
		if (wfIdByWorktreeId.has(probe.worktreeId)) {
			skipped.push({ id: wf.id, reason: "duplicate_worktree" });
			continue;
		}
		wfIdByWorktreeId.set(probe.worktreeId, wf.id);
		includedWfIds.push(wf.id);
		includedWorktreeIds.push(probe.worktreeId);
	}
	return { includedWfIds, includedWorktreeIds, wfIdByWorktreeId, skipped };
}

/** One-line coverage summary appended to text `[INTEGRATION PREVIEW]` when any candidate was skipped. */
export function formatIntegrationCoverageNote(
	includedWfIds: readonly string[],
	skipped: readonly GetWfJsonIntegrationSkippedItem[],
): string | undefined {
	if (skipped.length === 0) return undefined;
	const incPart = includedWfIds.length > 0 ? includedWfIds.join(", ") : "none";
	const skipPart = skipped.map((s) => `${s.id} (${s.reason})`).join(", ");
	return `Coverage: included ${incPart} · skipped ${skipPart}`;
}

/** Build an explicit `verdict: "none"` integration attachment when an explicit query had zero integrable worktrees. */
export function buildNoIntegrableWorktreesAttachment(
	skipped: readonly GetWfJsonIntegrationSkippedItem[],
	options: { mode: "squash" | "no-ff" | "linear"; baseBranch?: string },
): WfIntegrationAttachment {
	const skipList = skipped.map((s) => ({ id: s.id, reason: s.reason }));
	const skipText = skipList.map((s) => `${s.id} (${s.reason})`).join(", ");
	return {
		json: {
			ok: true,
			verdict: "none",
			mode: options.mode,
			baseBranch: options.baseBranch ?? "",
			baseDirty: false,
			included: [],
			skipped: skipList,
			sequence: [],
			cleanOrder: [],
			heldBack: [],
			individual: [],
			combined: [],
		},
		text: `[INTEGRATION PREVIEW] no integrable worktrees\nSkipped: ${skipText}`,
	};
}

export function normalizeGetWfDetail(raw: unknown): GetWfDetailLevel {
	return raw === "compact" || raw === "full" ? raw : "standard";
}

export function normalizeGetWfMaxChars(raw: unknown): number | undefined {
	if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
	const n = Math.floor(raw);
	if (n <= 0) return undefined;
	return Math.max(GET_WF_MIN_MAX_CHARS, Math.min(GET_WF_MAX_MAX_CHARS, n));
}

const WF_NODE_TARGET_RE = /^(wf-[A-Za-z0-9._-]+)(?:\/|#)([A-Za-z0-9._-]{1,48})$/;

/**
 * Parse a `get_wf` `wfId` target: recognizes `"wf-xxxx/<nodeId>"` and `"wf-xxxx#<nodeId>"`
 * for targeted single-node inspection without adding any new tool parameter.
 */
export function parseWfNodeTarget(raw: string | undefined): { wfId: string; nodeId?: string } | undefined {
	const trimmed = raw?.trim();
	if (!trimmed) return undefined;
	const match = WF_NODE_TARGET_RE.exec(trimmed);
	if (match) {
		return { wfId: match[1]!, nodeId: match[2]! };
	}
	return { wfId: trimmed };
}

/**
 * Render a compact 1-line-per-node triage table for `get_wf({ wfId, detail: "compact" })`,
 * omitting edge trees, file paths, boards, notes, and verification dumps.
 */
export function renderCompactSingleWorkflowText(
	wf: GraphWorkflowRecord,
	options: {
		formatMember?: (name: string) => string;
		liveDigest?: string | null;
	} = {},
): string {
	const fmtMember = options.formatMember ?? ((name: string) => name);
	const roundTag = wf.round > 1 ? ` · r${wf.round}` : "";
	const currentDigest = options.liveDigest === undefined ? latestWorkflowContentRevision(wf)?.digest : (options.liveDigest ?? undefined);
	const currentRev = lookupWorkflowContentRev(wf, currentDigest);
	const contentTag =
		options.liveDigest === null
			? wf.worktreeId
				? " · Content: unknown"
				: ""
			: currentRev !== undefined
				? ` · Content: c${currentRev}`
				: currentDigest
					? ` · Content: ${shortContentDigest(currentDigest)}`
					: "";
	const lines: string[] = [
		`[${wf.id}${wf.name ? ` · ${redactCommandSecrets(wf.name)}` : ""}] ${wf.status}${roundTag}${contentTag}`,
	];
	const order = topologicalNodeOrder(wf);
	const width = Math.min(20, Math.max(...order.map((id) => id.length), 1));
	for (const id of order) {
		const n = Object.hasOwn(wf.nodes, id) ? wf.nodes[id] : undefined;
		if (!n) continue;
		const who =
			n.kind === "run"
				? "run"
				: n.assignedMember
					? fmtMember(n.assignedMember)
					: (n.target ?? "?");
		const parts: string[] = [n.state, who];
		if (n.verdict) parts.push(n.verdict);
		const revLabel = formatContentRev(n.artifactRev);
		if (n.kind === "agent" && !n.readOnly) {
			if (revLabel) parts.push(revLabel);
		} else if (n.artifactDigest || n.artifactRev || n.artifactStaleOnComplete) {
			const freshness =
				options.liveDigest === null ? "unknown" : evaluateNodeContentFreshness(wf, n, currentDigest);
			if (freshness === "stale") {
				const curLabel = formatContentRev(currentRev) ?? (currentDigest ? shortContentDigest(currentDigest) : "changed");
				parts.push(`${revLabel ? `@${revLabel} ` : ""}STALE(${curLabel})`);
			} else if (freshness === "unknown") {
				parts.push(`${revLabel ? `@${revLabel} ` : ""}unknown`);
			} else if (revLabel) {
				parts.push(`@${revLabel}`);
			}
		}
		if (n.risksCount && n.risksCount > 0) parts.push(`${n.risksCount} risk${n.risksCount === 1 ? "" : "s"}`);
		if (n.state === "blocked" && n.blockReason) parts.push(`BLOCKED: ${clipText(redactCommandSecrets(n.blockReason), 72, "…")}`);
		lines.push(`  ${nodeBadge(n)} ${id.padEnd(width)}  ${parts.join(" · ")}`);
	}
	return lines.join("\n");
}

/**
 * Render a targeted ~100-token single-node card for `get_wf({ wfId: "<wfId>/<nodeId>" })`.
 * Works symmetrically for both live and archived workflows across Host and Rack.
 */
export function renderSingleWfNodeText(input: {
	wfId: string;
	nodeId: string;
	actorScope: ActorReadScope;
	projectRoot?: string;
	membersRoot: string;
	includeDeliverables: boolean;
	detail: GetWfDetailLevel;
	notFoundPrefix: string;
	formatMember?: (name: string) => string;
	findLive: (id: string) => GraphWorkflowRecord | undefined;
	findArchived: (id: string) => GraphWorkflowHistoryRecord | undefined;
	sampleLiveDigest?: (wf: GraphWorkflowRecord) => string | null | undefined;
}): string {
	const resolved = resolveVisibleWorkflow({
		id: input.wfId,
		actorScope: input.actorScope,
		findLive: input.findLive,
		findArchived: input.findArchived,
	});
	if (resolved.kind === "out_of_scope") {
		return `${input.notFoundPrefix} "${input.wfId}/${input.nodeId}" (outside your visibility scope).`;
	}
	if (resolved.kind === "not_found") {
		return `${input.notFoundPrefix} "${input.wfId}".`;
	}
	const fmtMember = input.formatMember ?? ((name: string) => name);

	if (resolved.kind === "live") {
		const wf = resolved.workflow;
		const node = Object.hasOwn(wf.nodes, input.nodeId) ? wf.nodes[input.nodeId] : undefined;
		if (!node) {
			return `${input.notFoundPrefix} node "${input.nodeId}" in workflow "${wf.id}" (available: ${wf.nodeOrder.join(", ")}).`;
		}
		const liveDigest = input.sampleLiveDigest ? input.sampleLiveDigest(wf) : undefined;
		const currentDigest = liveDigest === undefined ? latestWorkflowContentRevision(wf)?.digest : (liveDigest ?? undefined);
		const currentRev = lookupWorkflowContentRev(wf, currentDigest);
		const currentLabel = formatContentRev(currentRev) ?? (currentDigest ? shortContentDigest(currentDigest) : undefined);
		const who =
			node.kind === "run"
				? `run: ${clipText(redactCommandSecrets((node.run ?? []).join(" ; ")), 64, "…")}`
				: `${node.assignedMember ? fmtMember(node.assignedMember) : (node.target ?? "?")}${node.readOnly ? " (ro)" : ""}`;
		const headParts: string[] = [node.state, who];
		if (node.taskId) headParts.push(node.taskId);
		if (node.verdict) headParts.push(node.verdict);
		const revLabel = formatContentRev(node.artifactRev);
		if (node.kind === "agent" && !node.readOnly) {
			if (revLabel) headParts.push(revLabel);
		} else if (node.artifactDigest || node.artifactRev || node.artifactStaleOnComplete) {
			const freshness = liveDigest === null ? "unknown" : evaluateNodeContentFreshness(wf, node, currentDigest);
			const revPart = revLabel ? `@${revLabel}` : "";
			const curPart = currentLabel ? `current ${currentLabel} · ` : "";
			headParts.push(`${revPart}${revPart ? " " : ""}(${curPart}${freshness})`);
		}
		const lines: string[] = [`[${wf.id}/${node.id}] ${headParts.join(" · ")}`];
		if (node.blockReason) {
			lines.push(`Blocker: ${redactCommandSecrets(node.blockReason)}`);
		}
		const brief = node.deliverableBrief ? sanitizeDeliverableDecisionBrief(node.deliverableBrief) : undefined;
		const summary = brief?.summary ?? (node.outputSummary ? redactCommandSecrets(node.outputSummary) : undefined);
		if (summary) lines.push(`Summary: ${summary}`);
		if (brief?.rootCause) lines.push(`Root cause: ${brief.rootCause}`);
		const risks = [...(brief?.risks ?? []), ...(brief?.remainingIssues ?? [])];
		if (risks.length > 0) {
			lines.push(`Risks (${risks.length}):`);
			for (const risk of risks) lines.push(`  - ${risk}`);
		}
		if (brief?.items?.length) {
			lines.push(`Items (${brief.items.length}):`);
			for (const item of brief.items) {
				lines.push(`  - #${item.id}${item.title ? ` (${item.title})` : ""}: ${item.summary}`);
			}
		}
		if (node.gateResults?.length) {
			for (const g of node.gateResults) {
				lines.push(`Run: ${g.ok ? "✓" : "✗"} ${redactCommandSecrets(g.command)} (${(g.durationMs / 1000).toFixed(1)}s)`);
				if (!g.ok && g.errorSnippet) lines.push(`  ${clipText(redactCommandSecrets(g.errorSnippet), 260, "…")}`);
			}
		}
		const relPath = relOutputPath(node.outputPath, input.projectRoot);
		if (relPath) lines.push(`Deliverable: ${relPath}`);
		if ((input.includeDeliverables || input.detail === "full") && node.outputPath) {
			const body = readContainedDeliverableBody(input.membersRoot, node.outputPath);
			if (body) lines.push("", "[DELIVERABLE BODY]", body);
		}
		return lines.join("\n");
	}

	// Archived workflow single-node lookup
	const hist = resolved.workflow;
	const node = hist.nodeSummary.find((n) => n.id === input.nodeId);
	if (!node) {
		return `${input.notFoundPrefix} node "${input.nodeId}" in archived workflow "${hist.id}".`;
	}
	const who = node.assignedMember ? fmtMember(node.assignedMember) : node.kind;
	const headParts: string[] = [node.state, who];
	if (node.taskId) headParts.push(node.taskId);
	if (node.verdict) headParts.push(node.verdict);
	const lines: string[] = [`[${hist.id}/${node.id}] ${headParts.join(" · ")} (archived)`];
	const brief = node.deliverableBrief ? sanitizeDeliverableDecisionBrief(node.deliverableBrief) : undefined;
	const summary = brief?.summary ?? (node.outputSummary ? redactCommandSecrets(node.outputSummary) : undefined);
	if (summary) lines.push(`Summary: ${summary}`);
	if (brief?.rootCause) lines.push(`Root cause: ${brief.rootCause}`);
	const risks = [...(brief?.risks ?? []), ...(brief?.remainingIssues ?? [])];
	if (risks.length > 0) {
		lines.push(`Risks (${risks.length}):`);
		for (const risk of risks) lines.push(`  - ${risk}`);
	}
	if (brief?.items?.length) {
		lines.push(`Items (${brief.items.length}):`);
		for (const item of brief.items) {
			lines.push(`  - #${item.id}${item.title ? ` (${item.title})` : ""}: ${item.summary}`);
		}
	}
	const relPath = relOutputPath(node.outputPath, input.projectRoot);
	if (relPath) lines.push(`Deliverable: ${relPath}`);
	if ((input.includeDeliverables || input.detail === "full") && node.outputPath) {
		const body = readContainedDeliverableBody(input.membersRoot, node.outputPath);
		if (body) lines.push("", "[DELIVERABLE BODY]", body);
	}
	return lines.join("\n");
}

/** Shared single-node JSON lookup (`get_wf({ wfId: "<wfId>/<nodeId>", format: "json" })`). */
export function executeSingleWfNodeJsonQuery(input: {
	wfId: string;
	nodeId: string;
	scope: WfQueryScope;
	actorScope: ActorReadScope;
	now: number;
	projectRoot?: string;
	membersRoot: string;
	includeDeliverables: boolean;
	detail: GetWfDetailLevel;
	maxChars?: number;
	notFoundPrefix: string;
	findLive: (id: string) => GraphWorkflowRecord | undefined;
	findArchived: (id: string) => GraphWorkflowHistoryRecord | undefined;
	buildSettlementInput?: (wf: GraphWorkflowRecord) => SettlementWorkflowInput;
}): string {
	const resolved = resolveVisibleWorkflow({
		id: input.wfId,
		actorScope: input.actorScope,
		findLive: input.findLive,
		findArchived: input.findArchived,
	});
	if (resolved.kind === "out_of_scope") {
		return `${input.notFoundPrefix} "${input.wfId}/${input.nodeId}" (outside your visibility scope).`;
	}
	if (resolved.kind === "not_found") {
		return `${input.notFoundPrefix} "${input.wfId}".`;
	}

	if (resolved.kind === "live") {
		const wf = resolved.workflow;
		const serialized = serializeLiveWorkflowForJson(wf, {
			now: input.now,
			...(input.projectRoot ? { projectRoot: input.projectRoot } : {}),
			membersRoot: input.membersRoot,
			includeOutput: true,
			...(input.includeDeliverables ? { includeDeliverableBodies: true } : {}),
			...(input.buildSettlementInput ? { settlementInput: input.buildSettlementInput(wf) } : {}),
			detail: "full",
		});
		const matched = (serialized.nodes ?? []).find((n) => n.id === input.nodeId);
		if (!matched) {
			return `${input.notFoundPrefix} node "${input.nodeId}" in workflow "${wf.id}" (available: ${wf.nodeOrder.join(", ")}).`;
		}
		const snapshot: GetWfJsonSnapshot = {
			schemaVersion: 1,
			scope: input.scope,
			section: "node",
			generatedAt: input.now,
			node: {
				...matched,
				wfId: wf.id,
				workflowStatus: wf.status,
				...(serialized.name ? { workflowName: serialized.name } : {}),
				...(serialized.currentRevision ? { currentRevision: serialized.currentRevision } : {}),
				...(serialized.contentFreshness ? { contentFreshness: serialized.contentFreshness } : {}),
			},
		};
		return applyJsonMaxCharsBudget(snapshot, input.maxChars);
	}

	const hist = resolved.workflow;
	const serialized = serializeArchivedWorkflowForJson(hist, {
		now: input.now,
		...(input.projectRoot ? { projectRoot: input.projectRoot } : {}),
		membersRoot: input.membersRoot,
		includeOutput: true,
		...(input.includeDeliverables ? { includeDeliverableBodies: true } : {}),
		detail: "full",
	});
	const matched = (serialized.nodes ?? []).find((n) => n.id === input.nodeId);
	if (!matched) {
		return `${input.notFoundPrefix} node "${input.nodeId}" in archived workflow "${hist.id}".`;
	}
	const snapshot: GetWfJsonSnapshot = {
		schemaVersion: 1,
		scope: input.scope,
		section: "node",
		generatedAt: input.now,
		node: {
			...matched,
			wfId: hist.id,
			workflowStatus: hist.status,
			...(serialized.name ? { workflowName: serialized.name } : {}),
			archived: true,
		},
	};
	return applyJsonMaxCharsBudget(snapshot, input.maxChars);
}

/**
 * Render a 1-line-per-workflow compact triage overview for `detail: "compact"` (Text mode),
 * directly answering: what needs action, what dept outputs are undelivered, and what is in flight.
 */
export function renderCompactOverviewText(input: {
	workflows: readonly GetWfJsonWorkflow[];
	departments?: readonly GetWfJsonDepartment[];
	capacity?: GetWfJsonSnapshot["capacity"];
	/** Surface a compact 1-line-per-dept `[DEPTS]` capacity summary (used in general `detail: "compact"` overviews). */
	showDepartmentsCapacity?: boolean;
}): string {
	const actionable = input.workflows.filter((w) => w.status === "awaiting_settlement" || w.status === "blocked");
	const inFlight = input.workflows.filter((w) => w.status === "running");
	const readyDepts = (input.departments ?? []).filter((d) => d.readyOutputs > 0 || d.dirtyWorkingTree);

	const sections: string[] = [];
	if (actionable.length > 0) {
		const lines = [`[ACTIONABLE (${actionable.length})]`];
		for (const raw of actionable) {
			const w = toCompactJsonWorkflow(raw);
			const rev = w.currentRevision?.rev ? `@${w.currentRevision.rev}` : "";
			if (w.status === "blocked") {
				const bPart = w.blocker ? clipText(w.blocker, 72, "…") : "blocked";
				const riskPart = w.risksCount ? ` · ${w.risksCount} risk${w.risksCount === 1 ? "" : "s"}` : "";
				lines.push(`  ${w.id}  blocked${rev}  ${bPart}${riskPart}`);
			} else {
				const parts: string[] = [];
				if (w.verdict) parts.push(`eval:${w.verdict}${rev}`);
				if (w.freshness && w.freshness !== "none") parts.push(`checks:${w.freshness}${rev}`);
				if (w.drift) parts.push(`drift:${w.drift}`);
				if (w.diffSummary) parts.push(`diff:${w.diffSummary}`);
				if (w.risksCount) parts.push(`${w.risksCount} risk${w.risksCount === 1 ? "" : "s"}`);
				lines.push(`  ${w.id}  awaiting_settlement${parts.length ? `  ${parts.join("  ")}` : ""}`);
			}
		}
		sections.push(lines.join("\n"));
	}

	if (readyDepts.length > 0) {
		const lines = [`[UNDELIVERED DEPT OUTPUTS (${readyDepts.length})]`];
		for (const d of readyDepts) {
			const unitSample =
				d.readyUnitIds.length > 0
					? ` (${d.readyUnitIds.slice(0, 3).join(", ")}${d.readyUnitIds.length > 3 ? `, +${d.readyUnitIds.length - 3}` : ""})`
					: "";
			const dirtyPart = d.dirtyWorkingTree ? " · dirty working tree" : "";
			lines.push(`  dept-${d.name}  ${d.readyOutputs} ready ${d.readyOutputs === 1 ? "unit" : "units"}${unitSample}${dirtyPart}`);
		}
		sections.push(lines.join("\n"));
	}

	if (input.showDepartmentsCapacity && (input.departments ?? []).length > 0) {
		const deptLines = [`[DEPTS (${input.departments!.length})]`];
		for (const d of input.departments!) {
			const mgrLabel = d.manager
				? `mgr ${d.managerCodename?.trim() || d.manager}(${d.managerPaused ? "paused" : d.managerActive ? "active" : "idle"})`
				: "vacant";
			const staffPart =
				d.totalStaff === 0
					? "0 staff"
					: d.activeStaff > 0 && d.availableStaff > 0
						? `${d.activeStaff} active · ${d.availableStaff} idle`
						: d.activeStaff > 0
							? `${d.activeStaff} active`
							: `${d.availableStaff} idle`;
			const extras: string[] = [mgrLabel, `${d.totalStaff} staff (${staffPart})`];
			if (d.queuedPoolTasks > 0) extras.push(`${d.queuedPoolTasks} queued`);
			if (d.readyOutputs > 0) extras.push(`${d.readyOutputs} ready`);
			deptLines.push(`  ${d.name}${d.temporary ? "[temp]" : ""}  ${extras.join(" · ")}`);
		}
		sections.push(deptLines.join("\n"));
	}

	if (inFlight.length > 0 || input.capacity) {
		const c = input.capacity;
		const loadParts: string[] = [];
		if (c) {
			if (c.ownedWorkflows > 0) {
				const sub: string[] = [];
				if (c.awaitingDecision > 0) sub.push(`${c.awaitingDecision} dec`);
				if (c.reworkingWorkflows > 0) sub.push(`${c.reworkingWorkflows} rw`);
				loadParts.push(`WF ${c.ownedWorkflows}${sub.length ? ` (${sub.join(", ")})` : ""}`);
			}
			if (c.ownedWorktrees > 0) loadParts.push(`WT ${c.ownedWorktrees}`);
			if (c.managersTotal > 0) loadParts.push(`M ${c.managersActive}/${c.managersTotal}`);
		}
		const cap = c
			? `  [W ${c.workersBusy}/${c.workersTotal} · Q ${c.poolQueued} · BG ${c.bgRunning}]${loadParts.length ? ` [${loadParts.join(" · ")}]` : ""}`
			: "";
		if (inFlight.length > 0) {
			const lines = [`[IN FLIGHT (${inFlight.length})]${cap}`];
			for (const raw of inFlight) {
				const w = toCompactJsonWorkflow(raw);
				const activeNodes = (raw.nodes ?? [])
					.filter((n) => n.state === "running")
					.map((n) => `● ${n.id}(${n.kind === "run" ? "run" : (n.assignedMember ?? n.target ?? "?")})`);
				const runPart = activeNodes.length > 0 ? ` · ${activeNodes.slice(0, 2).join(", ")}` : "";
				lines.push(`  ${w.id}  running  ${w.progress ?? ""}${runPart}`);
			}
			sections.push(lines.join("\n"));
		} else if (cap) {
			sections.push(`[IN FLIGHT (0)]${cap}`);
		}
	}

	if (sections.length === 0) {
		return "No actionable or in-flight workflows.";
	}
	return sections.join("\n\n");
}

function formatDecisionAgeMs(ms: number | undefined): string {
	if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
	const sec = Math.floor(ms / 1_000);
	if (sec < 60) return `${sec}s`;
	const min = Math.floor(sec / 60);
	if (min < 60) {
		const rem = sec % 60;
		return rem > 0 ? `${min}m${rem}s` : `${min}m`;
	}
	const hr = Math.floor(min / 60);
	const remMin = min % 60;
	return remMin > 0 ? `${hr}h${remMin}m` : `${hr}h`;
}

function formatDecisionDepartmentLine(d: GetWfJsonDepartment, nameWidth: number): string {
	const nameCol = `${d.name}${d.temporary ? "[temp]" : ""}`.padEnd(nameWidth);
	const parts: string[] = [`${d.readyOutputs} ready`];
	const unknownCount = d.unknownUnitIds?.length ?? 0;
	if (unknownCount > 0) parts.push(`${unknownCount} unknown`);
	const staleCount = (d.units ?? []).filter((u) => u.confidence === "stale").length;
	if (staleCount > 0) parts.push(`${staleCount} stale`);
	if (d.dirtyWorkingTree) parts.push("dirty");
	if (d.readyUnitIds.length > 0) {
		const sample = d.readyUnitIds.slice(0, 3).join(", ") + (d.readyUnitIds.length > 3 ? `, +${d.readyUnitIds.length - 3}` : "");
		parts.push(`(${sample})`);
	}
	return `  ${nameCol}  ${parts.join(" · ")}`;
}

function formatDecisionVerificationLines(verifications: readonly GetWfJsonVerificationRun[]): string[] {
	if (verifications.length === 0) return [];
	const idWidth = Math.max(5, ...verifications.map((v) => v.id.length));
	return verifications.map((v) => {
		const idCol = v.id.padEnd(idWidth);
		const stCol = v.status.padEnd(9);
		const detailParts: string[] = [];
		if (v.status === "running") {
			const age = formatDecisionAgeMs(v.elapsedMs);
			if (age) detailParts.push(age);
			detailParts.push(v.target);
		} else {
			detailParts.push(v.target);
			if (v.tree) detailParts.push(`tree: ${v.tree.slice(0, 8)}`);
			else if (v.commit) detailParts.push(`@${v.commit.slice(0, 8)}`);
		}
		if (v.tainted) detailParts.push("tainted");
		if (v.label) detailParts.push(clipText(v.label, 32, "…"));
		return `  ${idCol}  ${stCol}  ${detailParts.join(" · ")}`;
	});
}

function formatDecisionActiveLines(activeMembers: readonly GetWfJsonActiveMember[]): string[] {
	if (activeMembers.length === 0) return [];
	const nameWidth = Math.max(6, ...activeMembers.map((m) => (m.codename || m.name).length));
	return activeMembers.map((m) => {
		const label = (m.codename || m.name).padEnd(nameWidth);
		const work = m.workflowId ?? m.taskId ?? "active";
		const age = formatDecisionAgeMs(m.elapsedMs);
		return `  ${label}  ${work}${age ? `  ${age}` : ""}`;
	});
}

function countLiveWorkflowLoopRuns(wf: GraphWorkflowRecord): number {
	let sum = wf.retiredLoopRuns ?? 0;
	const seenGroups = new Set<string>();
	for (const e of wf.edges) {
		if (e.loopGroup) {
			if (!seenGroups.has(e.loopGroup)) {
				seenGroups.add(e.loopGroup);
				const gst = wf.loopGroupStates && Object.hasOwn(wf.loopGroupStates, e.loopGroup)
					? wf.loopGroupStates[e.loopGroup]
					: undefined;
				sum += gst?.runs ?? 0;
			}
			continue;
		}
		if (!e.back && e.max === undefined) continue;
		const st = Object.hasOwn(wf.edgeStates, e.id) ? wf.edgeStates[e.id] : undefined;
		sum += st?.runs ?? 0;
	}
	for (const round of wf.roundsHistory ?? []) {
		if (typeof round.loopRuns === "number" && Number.isFinite(round.loopRuns) && round.loopRuns > 0) {
			sum += Math.floor(round.loopRuns);
		}
	}
	return sum;
}

function countArchivedWorkflowLoopRuns(hist: GraphWorkflowHistoryRecord): number {
	let sum = 0;
	if (typeof hist.loopRuns === "number" && Number.isFinite(hist.loopRuns) && hist.loopRuns > 0) {
		sum += Math.floor(hist.loopRuns);
	} else if (hist.topology?.edges) {
		const seenGroups = new Set<string>();
		for (const e of hist.topology.edges) {
			if (e.loopGroup) {
				if (seenGroups.has(e.loopGroup)) continue;
				seenGroups.add(e.loopGroup);
			} else if (!e.back && e.max === undefined) {
				continue;
			}
			if (typeof e.runs === "number" && Number.isFinite(e.runs) && e.runs > 0) {
				sum += Math.floor(e.runs);
			}
		}
	}
	for (const round of hist.roundsHistory ?? []) {
		if (typeof round.loopRuns === "number" && Number.isFinite(round.loopRuns) && round.loopRuns > 0) {
			sum += Math.floor(round.loopRuns);
		}
	}
	return sum;
}

/**
 * Compute objective orchestration & workflow-topology load statistics for Boss or a sitting Manager
 * from directly-owned live and archived workflows (zero persistence files, zero locks, strip-types safe).
 */
export function computeOrchestrationStats(input: {
	directMembers: number;
	ownedLiveWorkflows: readonly GraphWorkflowRecord[];
	ownedArchivedWorkflows: readonly GraphWorkflowHistoryRecord[];
	actionableTaskCount: number;
	windowSince?: number;
}): GetWfJsonOrchestration {
	const windowSince =
		typeof input.windowSince === "number" && Number.isFinite(input.windowSince) && input.windowSince > 0
			? Math.floor(input.windowSince)
			: undefined;
	const liveIds = new Set<string>();
	let activeWorkflows = 0;
	let awaitingSettlement = 0;
	let blockedWorkflows = 0;
	let singleNode = 0;
	let multiNode = 0;
	let automaticGates = 0;
	let automaticRetries = 0;
	let manualReworkRounds = 0;
	// Sweep-line events: priority 0 = end of non-zero interval (-1), 1 = start (+1), 2 = end of zero-duration interval (-1).
	const events: Array<{ at: number; prio: 0 | 1 | 2; delta: 1 | -1 }> = [];

	for (const wf of input.ownedLiveWorkflows) {
		liveIds.add(wf.id);
		if (wf.status === "running") activeWorkflows += 1;
		else if (wf.status === "awaiting_settlement") awaitingSettlement += 1;
		else if (wf.status === "blocked") blockedWorkflows += 1;
		if (wf.nodeOrder.length <= 1) singleNode += 1;
		else multiNode += 1;
		for (const node of Object.values(wf.nodes)) {
			if (node.kind === "run") automaticGates += 1;
		}
		automaticRetries += countLiveWorkflowLoopRuns(wf);
		manualReworkRounds += Math.max(0, wf.reworkCount ?? Math.max(0, wf.round - 1));
		const start = Math.max(wf.createdAt, windowSince ?? 0);
		events.push({ at: start, prio: 1, delta: 1 });
	}

	const seenArchivedIds = new Set<string>();
	for (const hist of input.ownedArchivedWorkflows) {
		if (liveIds.has(hist.id) || seenArchivedIds.has(hist.id)) continue;
		if (windowSince !== undefined && hist.createdAt < windowSince && hist.finishedAt < windowSince) {
			continue;
		}
		seenArchivedIds.add(hist.id);
		if (hist.nodeCount <= 1) singleNode += 1;
		else multiNode += 1;
		for (const ns of hist.nodeSummary) {
			if (ns.kind === "run") automaticGates += 1;
		}
		automaticRetries += countArchivedWorkflowLoopRuns(hist);
		manualReworkRounds += Math.max(0, hist.reworkCount ?? Math.max(0, hist.round - 1));
		const start = Math.max(hist.createdAt, windowSince ?? 0);
		const end = Math.max(hist.finishedAt, start);
		events.push({ at: start, prio: 1, delta: 1 });
		events.push({ at: end, prio: end === start ? 2 : 0, delta: -1 });
	}

	events.sort((a, b) => a.at - b.at || a.prio - b.prio);
	let openNow = 0;
	let peakOpenWorkflows = input.ownedLiveWorkflows.length;
	for (const ev of events) {
		openNow += ev.delta;
		if (openNow > peakOpenWorkflows) peakOpenWorkflows = openNow;
	}

	return {
		window: windowSince !== undefined ? "current_task" : "team_history",
		...(windowSince !== undefined ? { windowSince } : {}),
		directMembers: Math.max(0, Math.floor(input.directMembers)),
		activeWorkflows,
		awaitingSettlement,
		pendingDecisions: awaitingSettlement + blockedWorkflows + Math.max(0, Math.floor(input.actionableTaskCount)),
		topology: {
			singleNode,
			multiNode,
			automaticGates,
			automaticRetries,
		},
		manualReworkRounds,
		peakOpenWorkflows,
	};
}

/**
 * Render the objective `ORCHESTRATION` block for `get_wf({ section: "decisions" })`.
 * Omitted when the caller has zero workflows in the window so empty/task-only queues stay clean.
 */
export function renderOrchestrationSection(stats: GetWfJsonOrchestration | undefined): string | undefined {
	if (!stats) return undefined;
	const totalWfs = stats.topology.singleNode + stats.topology.multiNode;
	if (totalWfs === 0) return undefined;
	const header = stats.window === "current_task" ? "ORCHESTRATION (current task)" : "ORCHESTRATION";
	const row = (label: string, value: number, indent = "  "): string => {
		const targetCol = 24;
		const pad = Math.max(2, targetCol - indent.length - label.length);
		return `${indent}${label}${" ".repeat(pad)}${String(value).padStart(4)}`;
	};
	return [
		header,
		row("Direct members", stats.directMembers),
		row("Active workflows", stats.activeWorkflows),
		row("Awaiting settlement", stats.awaitingSettlement),
		row("Pending decisions", stats.pendingDecisions),
		"  Workflow topology",
		row("Single-node", stats.topology.singleNode, "    "),
		row("Multi-node", stats.topology.multiNode, "    "),
		row("Automatic gates", stats.topology.automaticGates, "    "),
		row("Automatic retries", stats.topology.automaticRetries, "    "),
		row("Manual rework rounds", stats.manualReworkRounds),
		row("Peak open workflows", stats.peakOpenWorkflows),
	].join("\n");
}

/**
 * Pure objective decision dashboard for `get_wf({ section: "decisions", detail: "compact" })`,
 * shared symmetrically by Host and Rack: TEAM / REQUIRES ATTENTION / DELIVERY / VERIFICATION / ACTIVE /
 * ORCHESTRATION / CHANGES SINCE LAST VIEW. Zero prescriptive coaching.
 */
export function renderCompactDecisionsView(input: {
	workflows: readonly GetWfJsonWorkflow[];
	tasks?: readonly GetWfJsonTask[];
	departments?: readonly GetWfJsonDepartment[];
	capacity?: GetWfJsonSnapshot["capacity"];
	verifications?: readonly GetWfJsonVerificationRun[];
	activeMembers?: readonly GetWfJsonActiveMember[];
	orchestration?: GetWfJsonOrchestration;
	changesSummary?: GetWfJsonDecisionChangesSummary;
}): string {
	const sections: string[] = [];

	// 1) TEAM
	if (input.capacity) {
		const c = input.capacity;
		const idle = Math.max(0, c.workersTotal - c.workersBusy);
		const parts = [`${c.workersTotal} members · ${c.workersBusy} working · ${idle} idle`];
		if (c.managersTotal > 0) parts.push(`managers ${c.managersActive}/${c.managersTotal}`);
		if (c.poolQueued > 0) parts.push(`${c.poolQueued} queued`);
		sections.push(`TEAM\n  ${parts.join(" · ")}`);
	}

	// 2) REQUIRES ATTENTION
	const actionableWfs = input.workflows.filter((w) => w.status === "awaiting_settlement" || w.status === "blocked");
	const actionableTasks = (input.tasks ?? []).filter(
		(t) => t.target !== "boss" && (t.state === "pending_review" || Boolean(t.lastBlockerText)),
	);
	if (actionableWfs.length > 0 || actionableTasks.length > 0) {
		const lines = ["REQUIRES ATTENTION"];
		for (const raw of actionableWfs) {
			const w = toCompactJsonWorkflow(raw);
			const rev = w.currentRevision?.rev ? `@${w.currentRevision.rev}` : "";
			if (w.status === "blocked") {
				const reason = w.blocker ? clipText(w.blocker, 68, "…") : "blocked";
				lines.push(`  ${w.id}  blocked${rev}  ${reason}`);
			} else {
				const parts: string[] = [];
				if (w.diffSummary) parts.push(w.diffSummary);
				if (w.verdict) parts.push(`eval:${w.verdict}${rev}`);
				if (w.freshness === "fresh") parts.push("verified");
				else if (w.freshness === "stale" || w.freshness === "mixed") parts.push(`verification ${w.freshness}`);
				else if (w.freshness === "unknown") parts.push("verification unknown");
				if (w.drift) parts.push(`drift:${w.drift}`);
				if (w.risksCount) parts.push(`${w.risksCount} risk${w.risksCount === 1 ? "" : "s"}`);
				lines.push(`  ${w.id}  awaiting_settlement${parts.length ? `  ${parts.join(" · ")}` : ""}`);
			}
		}
		for (const t of actionableTasks) {
			const status = t.lastBlockerText ? `blocked: ${clipText(t.lastBlockerText, 56, "…")}` : t.state;
			lines.push(`  ${t.taskId}  ${t.target}  ${status}`);
		}
		sections.push(lines.join("\n"));
	}

	// 3) DELIVERY (all direct departments, including 0 ready)
	const depts = input.departments ?? [];
	if (depts.length > 0) {
		const nameWidth = Math.max(8, ...depts.map((d) => `${d.name}${d.temporary ? "[temp]" : ""}`.length));
		sections.push(["DELIVERY", ...depts.map((d) => formatDecisionDepartmentLine(d, nameWidth))].join("\n"));
	}

	// 4) VERIFICATION (running + recent bg_tasks)
	const verLines = formatDecisionVerificationLines(input.verifications ?? []);
	if (verLines.length > 0) {
		sections.push(["VERIFICATION", ...verLines].join("\n"));
	}

	// 5) ACTIVE (currently executing members with workflow/task and elapsed time)
	const activeLines = formatDecisionActiveLines(input.activeMembers ?? []);
	if (activeLines.length > 0) {
		sections.push(["ACTIVE", ...activeLines].join("\n"));
	}

	// 6) ORCHESTRATION (objective coordination & topology load rollup)
	const orchBlock = renderOrchestrationSection(input.orchestration);
	if (orchBlock) {
		sections.push(orchBlock);
	}

	// 7) CHANGES SINCE LAST VIEW
	if (input.changesSummary && input.changesSummary.lines.length > 0) {
		sections.push(["CHANGES SINCE LAST VIEW", ...input.changesSummary.lines.map((l) => `  ${l}`)].join("\n"));
	}

	if (sections.length === 0) {
		return "No items requiring attention or active work.";
	}
	return sections.join("\n\n");
}

/**
 * Supplemental objective decision blocks appended to standard `get_wf({ section: "decisions" })`
 * (Host and Rack) when non-empty: all-department DELIVERY status, VERIFICATION runs, ACTIVE members,
 * ORCHESTRATION rollup, and CHANGES SINCE LAST VIEW.
 */
export function renderDecisionSupplementalSections(input: {
	departments?: readonly GetWfJsonDepartment[];
	verifications?: readonly GetWfJsonVerificationRun[];
	activeMembers?: readonly GetWfJsonActiveMember[];
	orchestration?: GetWfJsonOrchestration;
	changesSummary?: GetWfJsonDecisionChangesSummary;
	/** Omit DELIVERY when `departments` is empty. */
	includeDelivery?: boolean;
}): string[] {
	const blocks: string[] = [];
	const depts = input.departments ?? [];
	if (input.includeDelivery && depts.length > 0) {
		const nameWidth = Math.max(8, ...depts.map((d) => `${d.name}${d.temporary ? "[temp]" : ""}`.length));
		blocks.push(["DELIVERY", ...depts.map((d) => formatDecisionDepartmentLine(d, nameWidth))].join("\n"));
	}
	const verLines = formatDecisionVerificationLines(input.verifications ?? []);
	if (verLines.length > 0) {
		blocks.push(["VERIFICATION", ...verLines].join("\n"));
	}
	const activeLines = formatDecisionActiveLines(input.activeMembers ?? []);
	if (activeLines.length > 0) {
		blocks.push(["ACTIVE", ...activeLines].join("\n"));
	}
	const orchBlock = renderOrchestrationSection(input.orchestration);
	if (orchBlock) {
		blocks.push(orchBlock);
	}
	if (input.changesSummary && input.changesSummary.lines.length > 0) {
		blocks.push(["CHANGES SINCE LAST VIEW", ...input.changesSummary.lines.map((l) => `  ${l}`)].join("\n"));
	}
	return blocks;
}

/**
 * Render a compact `[ORG]` tree for a Manager's disk-side `get_wf()` text overview, matching the Host
 * `formatOrgOverviewTree` coordination-load header, manager active/idle state, and explicit idle capacity.
 */
export function renderDiskManagerOrgOverviewText(input: {
	department: string;
	managerCodename: string;
	departments: readonly GetWfJsonDepartment[];
	pools: readonly GetWfJsonPool[];
	members: readonly GetWfJsonMember[];
	capacity?: GetWfJsonSnapshot["capacity"];
	readyWorkflows: number;
	blockedWorkflows: number;
}): string {
	const rows: Array<{ label: string; detail: string }> = [];
	for (const d of input.departments) {
		const label = `${d.name}${d.temporary ? "[temp]" : ""}`;
		const parts: string[] = [];
		if (d.manager) {
			const mgrLabel = d.managerCodename?.trim() || d.manager;
			parts.push(`mgr ${mgrLabel}(${d.managerPaused ? "paused" : d.managerActive ? "active" : "idle"})`);
		} else {
			parts.push("vacant");
		}
		parts.push(`${d.totalStaff} staff`);
		if (d.totalStaff > 0) {
			if (d.activeStaff > 0 && d.availableStaff > 0) parts.push(`${d.activeStaff} active`, `${d.availableStaff} idle`);
			else if (d.activeStaff > 0) parts.push(`${d.activeStaff} active`);
			else parts.push("idle");
		}
		if (d.queuedPoolTasks > 0) parts.push(`${d.queuedPoolTasks} queued`);
		if (d.readyOutputs > 0) parts.push(`${d.readyOutputs} ready ${d.readyOutputs === 1 ? "output" : "outputs"}`);
		rows.push({ label, detail: parts.join(" · ") });
	}
	for (const p of input.pools) {
		const label = `pool:${p.name}${p.temporary ? "[temp]" : ""}`;
		const roleWord = p.total === 1 ? p.role : `${p.role}s`;
		const parts: string[] = [`${p.total} ${roleWord}`];
		if (p.total > 0) {
			if (p.active > 0 && p.available > 0) parts.push(`${p.active} active`, `${p.available} idle`);
			else if (p.active > 0) parts.push(`${p.active} active`);
			else parts.push("idle");
		}
		if (p.queued > 0) parts.push(`${p.queued} queued`);
		parts.push(...formatPoolOrgMetadata(p));
		rows.push({ label, detail: parts.join(" · ") });
	}
	const directUnpooled = input.members.filter(
		(m) => m.role !== "manager" && !m.pool && m.department === input.department && !m.paused,
	);
	if (directUnpooled.length > 0) {
		const busy = directUnpooled.filter((m) => m.allocation === "assigned");
		const idle = directUnpooled.filter((m) => m.allocation === "available");
		const roleCounts = new Map<string, number>();
		for (const m of directUnpooled) roleCounts.set(m.role, (roleCounts.get(m.role) ?? 0) + 1);
		const roleText = (["worker", "reviewer", "explorer"] as const)
			.filter((r) => (roleCounts.get(r) ?? 0) > 0)
			.map((r) => {
				const n = roleCounts.get(r)!;
				return `${n} ${n === 1 ? r : `${r}s`}`;
			})
			.join(", ");
		const parts: string[] = [roleText || `${directUnpooled.length} staff`];
		if (busy.length > 0) parts.push(`${busy.length} active`);
		if (idle.length > 0) {
			const sample = idle.length <= 4 ? ` (${idle.map((m) => m.name).join(", ")})` : "";
			parts.push(`${idle.length} idle${sample}`);
		}
		rows.push({ label: "Direct", detail: parts.join(" · ") });
	}

	const c = input.capacity;
	const attentionParts: string[] = [];
	if (c && c.ownedWorkflows > 0) attentionParts.push(`${c.ownedWorkflows} ${c.ownedWorkflows === 1 ? "wf" : "wfs"}`);
	if (input.readyWorkflows > 0) attentionParts.push(`${input.readyWorkflows} ready`);
	if (input.blockedWorkflows > 0) attentionParts.push(`${input.blockedWorkflows} blocked`);
	if (c && c.reworkingWorkflows > 0) attentionParts.push(`${c.reworkingWorkflows} rework`);
	if (c && c.ownedWorktrees > 0) attentionParts.push(`${c.ownedWorktrees} ${c.ownedWorktrees === 1 ? "wt" : "wts"}`);
	if (c && c.managersTotal > 0) {
		attentionParts.push(`${c.managersActive}/${c.managersTotal} ${c.managersTotal === 1 ? "mgr" : "mgrs"} active`);
	}
	if (rows.length === 0 && attentionParts.length === 0) return "";
	const attentionTag = attentionParts.length > 0 ? ` (${attentionParts.join(" · ")})` : "";
	const rootLabel = `Dept ${input.department} (mgr ${input.managerCodename})${attentionTag}`;
	if (rows.length === 0) return `[ORG]\n${rootLabel}`;
	const labelWidth = Math.max(...rows.map((r) => r.label.length));
	const treeLines = rows.map((row, idx) => {
		const branch = idx === rows.length - 1 ? " └─ " : " ├─ ";
		return `${branch}${row.label.padEnd(labelWidth)} · ${row.detail}`;
	});
	return `[ORG]\n${rootLabel}\n${treeLines.join("\n")}`;
}

function textBlockPriority(block: string): number {
	const firstLine = block.split("\n", 1)[0]?.trim() ?? "";
	if (
		/^(?:BLOCKED|AWAITING SETTLEMENT|\[ACTIONABLE|\[READY\]|\[DECISIONS\]|\[CHANGES|\[WF |\[wf-)/i.test(firstLine)
	) {
		return 0;
	}
	if (/^(?:\[DEPARTMENT OUTPUTS|\[UNDELIVERED DEPT)/i.test(firstLine)) return 1;
	if (/^(?:IN PROGRESS|\[IN FLIGHT)/i.test(firstLine)) return 2;
	if (/^(?:\[ORG\]|\[TEAM|\[Capacity\])/i.test(firstLine)) return 3;
	return 4;
}

/**
 * Enforce `maxChars` on Text output by section priority + clean line boundaries, appending an
 * actionable hint telling the caller how to drill down.
 */
export function applyTextMaxCharsBudget(text: string, maxChars: number | undefined): string {
	if (!maxChars || text.length <= maxChars) return text;
	const blocks = text.split(/\n{2,}/);
	const indexed = blocks.map((block, index) => ({ block, index, priority: textBlockPriority(block) }));
	indexed.sort((a, b) => (a.priority !== b.priority ? a.priority - b.priority : a.index - b.index));

	const footerReserve = 110;
	const budget = Math.max(120, maxChars - footerReserve);
	const chosen: Array<{ index: number; text: string }> = [];
	let used = 0;

	for (const item of indexed) {
		const sep = chosen.length > 0 ? 2 : 0;
		if (used + sep + item.block.length <= budget) {
			chosen.push({ index: item.index, text: item.block });
			used += sep + item.block.length;
			continue;
		}
		const remaining = budget - used - sep;
		if (remaining >= 60) {
			const lines = item.block.split("\n");
			const partial: string[] = [];
			let partialLen = 0;
			for (const line of lines) {
				const addLen = (partial.length > 0 ? 1 : 0) + line.length;
				if (partialLen + addLen > remaining) {
					if (partial.length === 0) {
						partial.push(line.slice(0, Math.max(0, remaining - 1)) + "…");
					}
					break;
				}
				partial.push(line);
				partialLen += addLen;
			}
			if (partial.length > 0) {
				chosen.push({ index: item.index, text: partial.join("\n") });
				used += sep + partialLen;
			}
		}
		break;
	}

	chosen.sort((a, b) => a.index - b.index);
	const body = chosen.map((c) => c.text).join("\n\n");
	const omittedChars = Math.max(1, text.length - body.length);
	const hint = `… [+${omittedChars.toLocaleString("en-US")} chars omitted by maxChars=${maxChars}; use wfId="wf-xxx/<node>" or detail="compact"]`;
	if (body.length + 1 + hint.length <= maxChars) {
		return `${body}\n${hint}`;
	}
	const trimmedBody = body.slice(0, Math.max(0, maxChars - hint.length - 2)).replace(/\n[^\n]*$/, "");
	return trimmedBody ? `${trimmedBody}\n${hint}` : hint.slice(0, maxChars);
}

/** Shared emit/omitted bookkeeping for JSON `maxChars` structural degradation (never slices JSON). */
function createJsonBudgetEmitter<T extends { truncated?: boolean; omitted?: string[] }>(payload: T): {
	work: T;
	omitted: string[];
	markOmitted: (tag: string) => void;
	emit: () => string;
	clearTags: (predicate: (tag: string) => boolean) => void;
} {
	const work = structuredClone(payload);
	const omitted: string[] = [];
	const markOmitted = (tag: string): void => {
		if (!omitted.includes(tag)) omitted.push(tag);
	};
	const emit = (): string => {
		work.truncated = true;
		work.omitted = [...omitted];
		return JSON.stringify(work);
	};
	const clearTags = (predicate: (tag: string) => boolean): void => {
		for (let i = omitted.length - 1; i >= 0; i--) {
			if (predicate(omitted[i]!)) omitted.splice(i, 1);
		}
	};
	return { work, omitted, markOmitted, emit, clearTags };
}

/**
 * Enforce `maxChars` on JSON output via **structural progressive degradation** (NEVER slices a JSON
 * string), guaranteeing 100% valid `JSON.parse`-able output with `truncated: true` and `omitted: [...]`.
 */
export function applyJsonMaxCharsBudget(snapshot: GetWfJsonSnapshot, maxChars: number | undefined): string {
	const raw = JSON.stringify(snapshot);
	if (!maxChars || raw.length <= maxChars) return raw;

	const { work, omitted, markOmitted, emit } = createJsonBudgetEmitter(snapshot);

	// Stage 1: Strip full deliverable bodies (paths remain on `outputPath` / `output.path`).
	let strippedBodies = false;
	const stripBodiesFromWf = (wf: GetWfJsonWorkflow | undefined): void => {
		if (!wf?.nodes) return;
		for (const n of wf.nodes) {
			if (n.deliverableBody !== undefined) {
				delete n.deliverableBody;
				strippedBodies = true;
			}
		}
	};
	stripBodiesFromWf(work.workflow);
	for (const wf of work.workflows ?? []) stripBodiesFromWf(wf);
	if (work.node?.deliverableBody !== undefined) {
		delete work.node.deliverableBody;
		strippedBodies = true;
	}
	if (strippedBodies) {
		markOmitted("deliverableBodies");
		const s1 = emit();
		if (s1.length <= maxChars) return s1;
	}

	// Stage 2: Strip verbose roster lists (`members`, `pools`) and routine tasks (keep blocked/pending_review).
	if (work.members?.length) {
		delete work.members;
		markOmitted("members");
	}
	if (work.pools?.length) {
		delete work.pools;
		markOmitted("pools");
	}
	if (work.tasks?.length) {
		const urgentTasks = work.tasks.filter((t) => t.state === "pending_review" || Boolean(t.lastBlockerText));
		if (urgentTasks.length < work.tasks.length) {
			work.tasks = urgentTasks;
			markOmitted("routineTasks");
		}
	}
	if (omitted.length > 0) {
		const s2 = emit();
		if (s2.length <= maxChars) return s2;
	}

	// Stage 3: Strip per-workflow notes, node deliverables, and verbose settlement file lists.
	const stripDetailsFromWf = (wf: GetWfJsonWorkflow | undefined): boolean => {
		if (!wf) return false;
		let changed = false;
		if (wf.notes) {
			delete wf.notes;
			changed = true;
		}
		if (wf.settlement?.diff?.touchedFiles) {
			delete wf.settlement.diff.touchedFiles;
			changed = true;
		}
		for (const n of wf.nodes ?? []) {
			if (n.deliverable) {
				delete n.deliverable;
				changed = true;
			}
		}
		return changed;
	};
	let strippedDetails = stripDetailsFromWf(work.workflow);
	for (const wf of work.workflows ?? []) {
		if (stripDetailsFromWf(wf)) strippedDetails = true;
	}
	if (work.integration?.individual) {
		delete work.integration.individual;
		strippedDetails = true;
	}
	if (strippedDetails) {
		markOmitted("details");
		const s3 = emit();
		if (s3.length <= maxChars) return s3;
	}

	// Stage 4: Downgrade `workflows` / `workflow` to compact triage records (drops verbose `nodes` arrays).
	if (work.workflows?.length) {
		work.workflows = work.workflows.map((wf) => toCompactJsonWorkflow(wf));
		markOmitted("workflowNodes");
	}
	if (work.workflow) {
		work.workflow = toCompactJsonWorkflow(work.workflow, { keepSlimNodes: true });
		markOmitted("workflowDetails");
	}
	const s4 = emit();
	if (s4.length <= maxChars) return s4;

	// Stage 5: Still over budget (e.g. very tight `maxChars` with many entries) — drop non-essential arrays & trim tail.
	if (work.tasks?.length) {
		delete work.tasks;
		markOmitted("tasks");
	}
	if (work.departments?.length) {
		const kept = work.departments.filter((d) => d.readyOutputs > 0 || d.dirtyWorkingTree);
		if (kept.length !== work.departments.length) {
			if (kept.length === 0) delete work.departments;
			else work.departments = kept;
			markOmitted("departments");
		}
	}
	if (work.workflow?.nodes) {
		delete work.workflow.nodes;
		markOmitted("workflowNodes");
	}
	if (work.integration) {
		delete work.integration;
		markOmitted("integration");
	}
	if (work.orchestration) {
		delete work.orchestration;
		markOmitted("orchestration");
	}
	let s5 = emit();
	if (s5.length <= maxChars) return s5;

	if (work.workflows && work.workflows.length > 0) {
		markOmitted("workflowsTail");
		while (work.workflows.length > 0 && emit().length > maxChars) {
			work.workflows.pop();
		}
		s5 = emit();
	}
	if (s5.length <= maxChars) return s5;
	if (work.templates && work.templates.length > 0) {
		markOmitted("templatesTail");
		while (work.templates.length > 0 && emit().length > maxChars) {
			work.templates.pop();
		}
		s5 = emit();
	}
	if (s5.length <= maxChars) return s5;
	// Ultimate safe fallback: minimal valid envelope guaranteed under budget.
	const minimal: GetWfJsonSnapshot = {
		schemaVersion: 1,
		scope: work.scope,
		section: work.section,
		generatedAt: work.generatedAt,
		truncated: true,
		omitted: [...omitted],
	};
	return JSON.stringify(minimal);
}

/**
 * Enforce `maxChars` on `section: "changes"` JSON output via structural progressive degradation (same contract
 * as `applyJsonMaxCharsBudget`): never slices JSON, keeps every required envelope field (`scope`, `generatedAt`),
 * and marks any dropped content with `truncated: true` + non-empty `omitted: [...]`.
 */
export function applyWfChangesJsonMaxCharsBudget(
	payload: GetWfChangesJsonSnapshot,
	maxChars: number | undefined,
): string {
	const raw = JSON.stringify(payload);
	if (!maxChars || raw.length <= maxChars) return raw;

	const { work, omitted, markOmitted, emit, clearTags } = createJsonBudgetEmitter(payload);
	const clearSnapshotTags = (): void => clearTags((tag) => tag === "snapshot" || tag.startsWith("snapshot."));

	// Baseline-reset payloads embed a full overview snapshot: budget the nested snapshot against the exact
	// envelope overhead of the candidate we would emit (its `snapshot.<tag>` omission tags depend on how far the
	// nested snapshot degrades), iterating to a fixed point instead of reserving a maximal-tag overestimate.
	if (work.baselineReset && payload.snapshot) {
		const fullSnapshot = payload.snapshot;
		let nestedBudget = maxChars;
		for (let attempt = 0; attempt < 8 && nestedBudget > 0; attempt += 1) {
			const nested = JSON.parse(applyJsonMaxCharsBudget(fullSnapshot, nestedBudget)) as GetWfJsonSnapshot;
			const nestedRaw = JSON.stringify(nested);
			work.snapshot = nested;
			clearSnapshotTags();
			if (nested.truncated) {
				for (const tag of nested.omitted ?? []) markOmitted(`snapshot.${tag}`);
				if (omitted.length === 0) markOmitted("snapshot");
			}
			const candidate = emit();
			if (candidate.length <= maxChars && omitted.length > 0) return candidate;
			const overhead = candidate.length - nestedRaw.length;
			const nextBudget = maxChars - overhead;
			if (nextBudget >= nestedBudget) break;
			nestedBudget = nextBudget;
		}
		// Even the minimal nested snapshot cannot fit alongside the changes envelope: drop it explicitly.
		delete work.snapshot;
		clearSnapshotTags();
		markOmitted("snapshot");
		const withoutSnapshot = emit();
		if (withoutSnapshot.length <= maxChars) return withoutSnapshot;
	}

	// Incremental payloads: first drop the duplicated per-entry `current` state (entries keep id/kind/changes;
	// marked `changeStates`), then trim each changed/removed bucket by binary search over its prefix length.
	if (work.changed) {
		let strippedCurrent = false;
		for (const list of [
			work.changed.workflows,
			work.changed.members,
			work.changed.tasks,
			work.changed.departments,
			work.changed.pools,
		]) {
			for (const entry of list) {
				if (entry.current !== undefined) {
					delete entry.current;
					strippedCurrent = true;
				}
			}
		}
		if (strippedCurrent) {
			markOmitted("changeStates");
			const s = emit();
			if (s.length <= maxChars) return s;
		}
	}
	const buckets: Array<{ key: string; items: unknown[] }> = [];
	if (work.changed) {
		buckets.push(
			{ key: "changed.pools", items: work.changed.pools },
			{ key: "changed.departments", items: work.changed.departments },
			{ key: "changed.tasks", items: work.changed.tasks },
			{ key: "changed.members", items: work.changed.members },
			{ key: "changed.workflows", items: work.changed.workflows },
		);
	}
	if (work.removed) {
		buckets.push(
			{ key: "removed.pools", items: work.removed.pools },
			{ key: "removed.departments", items: work.removed.departments },
			{ key: "removed.tasks", items: work.removed.tasks },
			{ key: "removed.members", items: work.removed.members },
			{ key: "removed.workflows", items: work.removed.workflows },
		);
	}
	for (const bucket of buckets) {
		if (bucket.items.length === 0 || emit().length <= maxChars) continue;
		const originalLen = bucket.items.length;
		const fitsKeep = (keep: number): boolean => {
			const savedOmitted = [...omitted];
			const removed = bucket.items.splice(keep);
			markOmitted(keep === 0 ? bucket.key : `${bucket.key}Tail`);
			const fits = emit().length <= maxChars;
			bucket.items.push(...removed);
			omitted.splice(0, omitted.length, ...savedOmitted);
			return fits;
		};
		let keep = 0;
		if (fitsKeep(0)) {
			let lo = 0;
			let hi = originalLen - 1;
			while (lo < hi) {
				const mid = Math.ceil((lo + hi) / 2);
				if (fitsKeep(mid)) lo = mid;
				else hi = mid - 1;
			}
			keep = lo;
		}
		bucket.items.splice(keep);
		markOmitted(keep === 0 ? bucket.key : `${bucket.key}Tail`);
	}
	if (omitted.length > 0) {
		const trimmed = emit();
		if (trimmed.length <= maxChars) return trimmed;
	}

	// Final fallback: keep the required envelope fields intact and drop only the change bodies.
	const minimal: GetWfChangesJsonSnapshot = {
		schemaVersion: 1,
		scope: work.scope,
		section: "changes",
		generatedAt: work.generatedAt,
		baselineReset: work.baselineReset,
		hasChanges: work.hasChanges,
		truncated: true,
		omitted: omitted.length > 0 ? [...omitted] : ["changed", "removed"],
	};
	let minimalRaw = JSON.stringify(minimal);
	if (minimalRaw.length <= maxChars) return minimalRaw;
	minimal.omitted = ["changed", "removed"];
	minimalRaw = JSON.stringify(minimal);
	if (minimalRaw.length <= maxChars) return minimalRaw;
	minimal.omitted = ["all"];
	return JSON.stringify(minimal);
}

/** Deduplicate and trim requested `wfIds` while preserving caller order. */
export function normalizeRequestedWfIds(raw: readonly string[] | undefined): string[] | undefined {
	if (raw === undefined) return undefined;
	const seen = new Set<string>();
	const out: string[] = [];
	for (const id of raw) {
		const clean = String(id ?? "").trim();
		if (!clean || seen.has(clean)) continue;
		seen.add(clean);
		out.push(clean);
	}
	return out;
}

/** Validate `wfId` / `wfIds` mutual exclusion and non-emptiness; returns a refusal message or `undefined` when valid. */
export function validateWfIdSelection(
	wfId: string | undefined,
	wfIds: readonly string[] | undefined,
): string | undefined {
	if (wfId && wfIds !== undefined) {
		return `${WF_DEFINITION_REFUSED_PREFIX}get_wf cannot combine wfId and wfIds; pick one.`;
	}
	if (wfIds !== undefined && wfIds.length === 0) {
		return `${WF_DEFINITION_REFUSED_PREFIX}get_wf wfIds must contain at least one non-empty workflow id.`;
	}
	return undefined;
}

/** One-line summary for an archived workflow in text batch output. */
export function renderArchivedWorkflowSummaryLine(hist: GraphWorkflowHistoryRecord): string {
	const namePart = hist.name ? ` "${hist.name}"` : "";
	const doneCount = hist.nodeSummary.filter((n) => n.state === "done").length;
	return `[WF ${hist.id}${namePart}] ${hist.status} (archived) · round #${hist.round} · ${doneCount}/${hist.nodeSummary.length} done`;
}

/** Full text detail for an archived workflow (with opt-in `[DELIVERABLES]` extraction). */
export function renderArchivedWorkflowDetailText(
	hist: GraphWorkflowHistoryRecord,
	membersRoot: string,
	includeDeliverables: boolean,
): string {
	const lines = [
		`[WF ${hist.id}${hist.name ? ` · ${hist.name}` : ""}] ${hist.status} (archived)`,
		`Owner: ${hist.owner} · Round: #${hist.round} (${hist.reworkCount} rework)${hist.contributors.length ? ` · Writers: ${hist.contributors.join(", ")}` : ""}`,
	];
	if (hist.reason) lines.push(`Reason: ${hist.reason}`);
	for (const n of hist.nodeSummary) {
		lines.push(
			`  - ${n.id} (${n.state}${n.verdict ? ` · ${n.verdict}` : ""}${n.assignedMember ? ` · ${n.assignedMember}` : ""})${n.outputSummary ? `: ${n.outputSummary}` : ""}`,
		);
	}
	if (includeDeliverables) {
		const delivBlocks: string[] = [];
		for (const n of hist.nodeSummary) {
			if (!n.outputPath) continue;
			const body = readContainedDeliverableBody(membersRoot, n.outputPath);
			if (body) delivBlocks.push(`--- [${hist.id}/${n.id}] ---\n${body}`);
		}
		if (delivBlocks.length > 0) lines.push("", "[DELIVERABLES]", ...delivBlocks);
	}
	return lines.join("\n");
}

/**
 * Shared ordered `wfIds` JSON batch lookup for both Host and Rack.
 * - Resolves live + archived workflows via `resolveVisibleWorkflow`.
 * - Plain reads (no `integration`) return partial results with `missing: [{ id, code }]`.
 * - `include: ["integration"]` stays strict fail-closed on any missing or out-of-scope ID.
 */
export function executeBatchWfJsonQuery(input: {
	wfIds: readonly string[];
	scope: WfQueryScope;
	actorScope: ActorReadScope;
	now: number;
	projectRoot?: string;
	membersRoot: string;
	includeDeliverables: boolean;
	includeDiff: boolean;
	includeIntegration: boolean;
	detail?: GetWfDetailLevel;
	maxChars?: number;
	notFoundPrefix: string;
	findLive: (id: string) => GraphWorkflowRecord | undefined;
	findArchived: (id: string) => GraphWorkflowHistoryRecord | undefined;
	buildSettlementInput: (wf: GraphWorkflowRecord) => SettlementWorkflowInput;
	attachIntegrationPreview?: (
		candidates: readonly WfIntegrationCandidate[],
		serialized: GetWfJsonWorkflow[],
		options?: { emitWhenAllSkipped?: boolean; omitIndividual?: boolean },
	) => WfIntegrationAttachment | undefined;
}): string {
	const detail: GetWfDetailLevel = input.detail ?? "standard";
	const candidates: WfIntegrationCandidate[] = [];
	const workflows: GetWfJsonWorkflow[] = [];
	const missing: GetWfJsonMissingWorkflow[] = [];

	for (const id of input.wfIds) {
		const resolved = resolveVisibleWorkflow({
			id,
			actorScope: input.actorScope,
			findLive: input.findLive,
			findArchived: input.findArchived,
		});
		if (resolved.kind === "live") {
			const wf = resolved.workflow;
			candidates.push({ kind: "live", workflow: wf });
			workflows.push(
				serializeLiveWorkflowForJson(wf, {
					now: input.now,
					...(input.projectRoot ? { projectRoot: input.projectRoot } : {}),
					membersRoot: input.membersRoot,
					includeOutput: detail !== "compact" || input.includeDeliverables,
					...(input.includeDeliverables ? { includeDeliverableBodies: true } : {}),
					...(detail !== "compact"
						? { includeNotesFor: { actor: input.scope.actor, isOwner: input.actorScope.canOwnWorkflow(wf) } }
						: {}),
					...(wf.status === "awaiting_settlement" || input.includeDiff
						? { settlementInput: input.buildSettlementInput(wf) }
						: {}),
					detail,
				}),
			);
		} else if (resolved.kind === "archived") {
			candidates.push({ kind: "archived", workflow: resolved.workflow });
			workflows.push(
				serializeArchivedWorkflowForJson(resolved.workflow, {
					now: input.now,
					...(input.projectRoot ? { projectRoot: input.projectRoot } : {}),
					membersRoot: input.membersRoot,
					includeOutput: detail !== "compact" || input.includeDeliverables,
					...(input.includeDeliverables ? { includeDeliverableBodies: true } : {}),
					detail,
				}),
			);
		} else if (resolved.kind === "out_of_scope") {
			if (input.includeIntegration) {
				return `${input.notFoundPrefix} "${id}" (outside your visibility scope).`;
			}
			missing.push({ id, code: "OUT_OF_SCOPE" });
		} else {
			if (input.includeIntegration) {
				return `${input.notFoundPrefix} "${id}".`;
			}
			missing.push({ id, code: "NOT_FOUND" });
		}
	}

	const integrationPreview =
		input.includeIntegration && input.attachIntegrationPreview
			? input.attachIntegrationPreview(candidates, workflows, {
					emitWhenAllSkipped: true,
					omitIndividual: detail !== "full",
				})
			: undefined;
	const snapshot: GetWfJsonSnapshot = {
		schemaVersion: 1,
		scope: input.scope,
		section: "batch",
		generatedAt: input.now,
		workflows,
		...(missing.length > 0 ? { missing } : {}),
		...(integrationPreview ? { integration: integrationPreview.json } : {}),
	};
	return applyJsonMaxCharsBudget(snapshot, input.maxChars);
}

/**
 * Shared single-ID `wfId` JSON lookup for both Host and Rack.
 * Returns `{ handled: true, text }` when the ID matched a workflow (or was out-of-scope), or
 * `{ handled: false }` so the caller can run its live-task fallback.
 */
export function executeSingleWfJsonQuery(input: {
	wfId: string;
	scope: WfQueryScope;
	actorScope: ActorReadScope;
	now: number;
	projectRoot?: string;
	membersRoot: string;
	includeDeliverables: boolean;
	includeDiff: boolean;
	includeIntegration: boolean;
	detail?: GetWfDetailLevel;
	maxChars?: number;
	notFoundPrefix: string;
	findLive: (id: string) => GraphWorkflowRecord | undefined;
	findArchived: (id: string) => GraphWorkflowHistoryRecord | undefined;
	buildSettlementInput: (wf: GraphWorkflowRecord) => SettlementWorkflowInput;
	attachIntegrationPreview?: (
		candidates: readonly WfIntegrationCandidate[],
		serialized: GetWfJsonWorkflow[],
		options?: { emitWhenAllSkipped?: boolean; omitIndividual?: boolean },
	) => WfIntegrationAttachment | undefined;
}): { handled: true; text: string } | { handled: false } {
	const detail: GetWfDetailLevel = input.detail ?? "standard";
	const resolved = resolveVisibleWorkflow({
		id: input.wfId,
		actorScope: input.actorScope,
		findLive: input.findLive,
		findArchived: input.findArchived,
	});
	if (resolved.kind === "live") {
		const wf = resolved.workflow;
		const serializedBase = serializeLiveWorkflowForJson(wf, {
			now: input.now,
			...(input.projectRoot ? { projectRoot: input.projectRoot } : {}),
			membersRoot: input.membersRoot,
			includeOutput: detail !== "compact" || input.includeDeliverables,
			...(input.includeDeliverables ? { includeDeliverableBodies: true } : {}),
			...(detail !== "compact"
				? { includeNotesFor: { actor: input.scope.actor, isOwner: input.actorScope.canOwnWorkflow(wf) } }
				: {}),
			...(wf.status === "awaiting_settlement" || input.includeDiff
				? { settlementInput: input.buildSettlementInput(wf) }
				: {}),
			detail: detail === "compact" ? "standard" : detail,
		});
		const serializedWf =
			detail === "compact" ? toCompactJsonWorkflow(serializedBase, { keepSlimNodes: true }) : serializedBase;
		const integrationPreview =
			input.includeIntegration && input.attachIntegrationPreview
				? input.attachIntegrationPreview([{ kind: "live", workflow: wf }], [serializedWf], {
						emitWhenAllSkipped: true,
						omitIndividual: detail !== "full",
					})
				: undefined;
		const snapshot: GetWfJsonSnapshot = {
			schemaVersion: 1,
			scope: input.scope,
			section: "single",
			generatedAt: input.now,
			workflow: serializedWf,
			...(integrationPreview ? { integration: integrationPreview.json } : {}),
		};
		return { handled: true, text: applyJsonMaxCharsBudget(snapshot, input.maxChars) };
	}
	if (resolved.kind === "archived") {
		const serializedBase = serializeArchivedWorkflowForJson(resolved.workflow, {
			now: input.now,
			...(input.projectRoot ? { projectRoot: input.projectRoot } : {}),
			membersRoot: input.membersRoot,
			includeOutput: detail !== "compact" || input.includeDeliverables,
			...(input.includeDeliverables ? { includeDeliverableBodies: true } : {}),
			detail: detail === "compact" ? "standard" : detail,
		});
		const serializedWf =
			detail === "compact" ? toCompactJsonWorkflow(serializedBase, { keepSlimNodes: true }) : serializedBase;
		const integrationPreview =
			input.includeIntegration && input.attachIntegrationPreview
				? input.attachIntegrationPreview([{ kind: "archived", workflow: resolved.workflow }], [serializedWf], {
						emitWhenAllSkipped: true,
						omitIndividual: detail !== "full",
					})
				: undefined;
		const snapshot: GetWfJsonSnapshot = {
			schemaVersion: 1,
			scope: input.scope,
			section: "single",
			generatedAt: input.now,
			workflow: serializedWf,
			...(integrationPreview ? { integration: integrationPreview.json } : {}),
		};
		return { handled: true, text: applyJsonMaxCharsBudget(snapshot, input.maxChars) };
	}
	if (resolved.kind === "out_of_scope") {
		return { handled: true, text: `${input.notFoundPrefix} "${input.wfId}" (outside your visibility scope).` };
	}
	return { handled: false };
}

/**
 * Shared ordered `wfIds` text batch lookup for both Host and Rack.
 * Mirrors `executeBatchWfJsonQuery` semantics identically (archived + deliverables + partial `[MISSING]` vs strict `integration`).
 */
export function executeBatchWfTextQuery(input: {
	wfIds: readonly string[];
	actorScope: ActorReadScope;
	membersRoot: string;
	includeDeliverables: boolean;
	includeIntegration: boolean;
	maxChars?: number;
	notFoundPrefix: string;
	findLive: (id: string) => GraphWorkflowRecord | undefined;
	findArchived: (id: string) => GraphWorkflowHistoryRecord | undefined;
	attachIntegrationPreview?: (
		candidates: readonly WfIntegrationCandidate[],
		options?: { emitWhenAllSkipped?: boolean },
	) => WfIntegrationAttachment | undefined;
}): string {
	const candidates: WfIntegrationCandidate[] = [];
	const sections: string[] = [];
	const delivBlocks: string[] = [];
	const missing: GetWfJsonMissingWorkflow[] = [];

	for (const id of input.wfIds) {
		const resolved = resolveVisibleWorkflow({
			id,
			actorScope: input.actorScope,
			findLive: input.findLive,
			findArchived: input.findArchived,
		});
		if (resolved.kind === "live") {
			const wf = resolved.workflow;
			candidates.push({ kind: "live", workflow: wf });
			sections.push(renderWorkflowSummaryLine(wf));
			if (input.includeDeliverables) {
				for (const nodeId of wf.nodeOrder) {
					const n = Object.hasOwn(wf.nodes, nodeId) ? wf.nodes[nodeId] : undefined;
					if (!n?.outputPath) continue;
					const body = readContainedDeliverableBody(input.membersRoot, n.outputPath);
					if (body) delivBlocks.push(`--- [${wf.id}/${nodeId}] ---\n${body}`);
				}
			}
		} else if (resolved.kind === "archived") {
			const hist = resolved.workflow;
			candidates.push({ kind: "archived", workflow: hist });
			sections.push(renderArchivedWorkflowSummaryLine(hist));
			if (input.includeDeliverables) {
				for (const n of hist.nodeSummary) {
					if (!n.outputPath) continue;
					const body = readContainedDeliverableBody(input.membersRoot, n.outputPath);
					if (body) delivBlocks.push(`--- [${hist.id}/${n.id}] ---\n${body}`);
				}
			}
		} else if (resolved.kind === "out_of_scope") {
			if (input.includeIntegration) {
				return `${input.notFoundPrefix} "${id}" (outside your visibility scope).`;
			}
			missing.push({ id, code: "OUT_OF_SCOPE" });
		} else {
			if (input.includeIntegration) {
				return `${input.notFoundPrefix} "${id}".`;
			}
			missing.push({ id, code: "NOT_FOUND" });
		}
	}

	if (input.includeIntegration && input.attachIntegrationPreview) {
		const preview = input.attachIntegrationPreview(candidates, { emitWhenAllSkipped: true });
		if (preview) sections.push("", preview.text);
	}
	if (delivBlocks.length > 0) sections.push("", "[DELIVERABLES]", ...delivBlocks);
	if (missing.length > 0) {
		sections.push("", "[MISSING]", ...missing.map((m) => `- ${m.id}  [${m.code}]`));
	}
	return applyTextMaxCharsBudget(sections.join("\n").trim(), input.maxChars);
}

/** Shared owner-only `format: "definition"` lookup for both Host and Rack. */
export function executeWfDefinitionQuery(input: {
	wfId: string | undefined;
	actorScope: ActorReadScope;
	notFoundPrefix: string;
	findLive: (id: string) => GraphWorkflowRecord | undefined;
	findArchived: (id: string) => GraphWorkflowHistoryRecord | undefined;
}): string {
	const wfId = input.wfId?.trim() || undefined;
	if (!wfId) {
		return `${WF_DEFINITION_REFUSED_PREFIX}get_wf with format="definition" requires wfId.`;
	}
	const parsed = parseWfNodeTarget(wfId);
	if (parsed?.nodeId) {
		return `${WF_DEFINITION_REFUSED_PREFIX}get_wf with format="definition" expects a whole workflow id (not "${wfId}"); pass wfId="${parsed.wfId}".`;
	}
	const live = input.findLive(wfId);
	if (live) {
		if (!input.actorScope.canOwnWorkflow(live)) {
			return `${WF_DEFINITION_REFUSED_PREFIX}only the workflow owner may read the full definition of "${wfId}".`;
		}
		return JSON.stringify(serializeLiveWorkflowDefinition(live));
	}
	const archived = input.findArchived(wfId);
	if (archived) {
		if (!input.actorScope.canOwnWorkflow(archived)) {
			return `${WF_DEFINITION_REFUSED_PREFIX}only the workflow owner may read the full definition of "${wfId}".`;
		}
		return JSON.stringify(serializeArchivedWorkflowDefinition(archived));
	}
	return `${input.notFoundPrefix} "${wfId}".`;
}

/** Shared `section: "changes"` JSON baseline-init / incremental-delta query for both Host and Rack. */
export function executeWfChangesJsonQuery(input: {
	scope: WfQueryScope;
	now: number;
	maxChars?: number;
	getPrev: () => WfChangeSnapshot | undefined;
	setCurr: (curr: WfChangeSnapshot) => void;
	buildLightOverview: () => GetWfJsonSnapshot;
	buildFullOverview: () => GetWfJsonSnapshot;
	lookupArchivedStatuses: (removedWfIds: readonly string[]) => Map<string, "completed" | "cancelled"> | undefined;
}): string {
	// Always capture the baseline from the untruncated light overview so `detail` / `maxChars` never drops future deltas!
	const lightSnap = input.buildLightOverview();
	const currChange = buildWfChangeSnapshot(lightSnap);
	const prev = input.getPrev();
	input.setCurr(currChange);
	if (!prev) {
		const fullSnap = input.buildFullOverview();
		const payload = buildWfChangesJsonPayload({
			scope: input.scope,
			now: input.now,
			baselineReset: true,
			fullSnapshot: fullSnap,
		});
		return applyWfChangesJsonMaxCharsBudget(payload, input.maxChars);
	}
	const removedWfIds = Object.keys(prev.workflows).filter((id) => !Object.hasOwn(currChange.workflows, id));
	const diff = diffWfChangeSnapshots(prev, currChange, input.lookupArchivedStatuses(removedWfIds));
	return applyWfChangesJsonMaxCharsBudget(
		buildWfChangesJsonPayload({ scope: input.scope, now: input.now, baselineReset: false, diff }),
		input.maxChars,
	);
}

/** Shared `section: "changes"` text delta evaluation for both Host and Rack. */
export function executeWfChangesTextQuery(input: {
	lightSnap: GetWfJsonSnapshot;
	getPrev: () => WfChangeSnapshot | undefined;
	setCurr: (curr: WfChangeSnapshot) => void;
	lookupArchivedStatuses: (removedWfIds: readonly string[]) => Map<string, "completed" | "cancelled"> | undefined;
}): { hit: true; text: string } | { hit: false; baselineResetBanner: string } {
	const currChange = buildWfChangeSnapshot(input.lightSnap);
	const prev = input.getPrev();
	input.setCurr(currChange);
	if (prev) {
		const removedWfIds = Object.keys(prev.workflows).filter((id) => !Object.hasOwn(currChange.workflows, id));
		const diff = diffWfChangeSnapshots(prev, currChange, input.lookupArchivedStatuses(removedWfIds));
		return { hit: true, text: formatWfChangesText(diff) };
	}
	return { hit: false, baselineResetBanner: "[CHANGES] Baseline initialized — showing current snapshot.\n\n" };
}

/** Shared JSON envelope for `get_wf({ section: "profiles", format: "json" })` across Host and Rack. */
export function formatProfilesJsonEnvelope(input: {
	scope: WfQueryScope;
	now: number;
	profileText: string;
	errorPrefixes: readonly string[];
	maxChars?: number;
}): string {
	for (const prefix of input.errorPrefixes) {
		if (input.profileText.startsWith(prefix)) return input.profileText;
	}
	const redacted = redactCommandSecrets(input.profileText);
	const clipped = input.maxChars ? applyTextMaxCharsBudget(redacted, Math.max(200, input.maxChars - 180)) : redacted;
	return JSON.stringify({
		schemaVersion: 1,
		scope: input.scope,
		section: "profiles",
		generatedAt: input.now,
		profilesText: clipped,
		...(clipped.length < redacted.length ? { truncated: true, omitted: ["profilesText"] } : {}),
	});
}

/** Shared JSON envelope for `get_wf({ section: "capabilities", format: "json" })` across Host and Rack. */
export function formatCapabilitiesJsonEnvelope(input: {
	scope: WfQueryScope;
	now: number;
	capabilities: GetWfJsonCapabilities;
	maxChars?: number;
}): string {
	const snapshot: GetWfJsonSnapshot = {
		schemaVersion: 1,
		scope: input.scope,
		section: "capabilities",
		generatedAt: input.now,
		capabilities: input.capabilities,
	};
	return applyJsonMaxCharsBudget(snapshot, input.maxChars);
}

// ---------------------------------------------------------------------------
// Reusable workflow templates / topologies discovery (`section: "templates"`)
// ---------------------------------------------------------------------------

export interface TemplateRosterView {
	members?: Record<string, { name?: string; role?: string; department?: string }>;
	departments?:
		| readonly { name?: string; manager?: string; parent?: string }[]
		| Record<string, { name?: string; manager?: string; parent?: string }>;
	pools?:
		| readonly { name?: string; role?: string; department?: string; members?: readonly string[] }[]
		| Record<string, { name?: string; role?: string; department?: string; members?: readonly string[] }>;
}

export interface BuildWorkflowTemplatesInput {
	liveWorkflows: readonly GraphWorkflowRecord[];
	archivedWorkflows: readonly GraphWorkflowHistoryRecord[];
	team: TemplateRosterView;
	actor: string;
	actorRole: string;
	actorDepartment: string;
	detail?: GetWfDetailLevel;
	/** Optional host-side target validator reusing the live `resolveTargetInScope` dispatch gate directly. */
	validateTarget?: (rawTarget: string) => { ok: true } | { ok: false; reason: GetWfJsonTemplateRebindIssue["reason"] };
}

interface RawTemplateNode {
	id: string;
	kind: "agent" | "run" | "join";
	target?: string;
	readOnly?: boolean;
	independent?: boolean;
	snapshotId?: string;
	integration?: string;
	join?: string | number;
	cancelRest?: boolean;
	onFail?: string;
	hasGoal: boolean;
}

interface RawTemplateEdge {
	from: string;
	to: string;
	when: string;
	back: boolean;
	max?: number;
	failFast?: boolean;
	drain?: boolean;
	loopGroup?: string;
}

interface RawTemplateCandidate {
	wfId: string;
	name?: string;
	source: "live" | "archived";
	status: string;
	lastUsedAt: number;
	nodes: RawTemplateNode[];
	edges: RawTemplateEdge[];
	entryNodes: string[];
	signature: string;
	complete: boolean;
	missingGoals: string[];
}

function toNamedMap<T extends { name?: string }>(
	input: readonly T[] | Record<string, T> | undefined,
): Record<string, T> {
	const out: Record<string, T> = Object.create(null);
	if (!input) return out;
	if (Array.isArray(input)) {
		for (const item of input) {
			const name = item?.name?.trim();
			if (name) out[name] = item;
		}
		return out;
	}
	for (const [key, item] of Object.entries(input)) {
		if (!Object.hasOwn(input, key) || !item) continue;
		const name = item.name?.trim() || key.trim();
		if (name) out[name] = item;
	}
	return out;
}

function isDepartmentInActorScope(
	departments: Record<string, { name?: string; manager?: string; parent?: string }>,
	targetDept: string,
	actorDept: string,
): boolean {
	const cleanTarget = targetDept.trim();
	const cleanActor = actorDept.trim();
	if (!cleanActor) return true;
	if (!cleanTarget) return false;
	let cur: string | undefined = cleanTarget;
	const seen = new Set<string>();
	while (cur && !seen.has(cur)) {
		if (cur === cleanActor) return true;
		seen.add(cur);
		cur = Object.hasOwn(departments, cur) ? departments[cur]?.parent?.trim() : undefined;
	}
	return false;
}

function activeManagerOfRosterDept(
	members: Record<string, { name?: string; role?: string; department?: string }>,
	departments: Record<string, { name?: string; manager?: string; parent?: string }>,
	deptName: string,
): string | undefined {
	const d = Object.hasOwn(departments, deptName) ? departments[deptName] : undefined;
	const mgr = d?.manager?.trim();
	if (!mgr || !Object.hasOwn(members, mgr)) return undefined;
	return mgr;
}

function actingSuperiorOfRosterDept(
	members: Record<string, { name?: string; role?: string; department?: string }>,
	departments: Record<string, { name?: string; manager?: string; parent?: string }>,
	deptName: string,
): string {
	let cur = Object.hasOwn(departments, deptName) ? departments[deptName]?.parent?.trim() : undefined;
	const seen = new Set<string>([deptName]);
	while (cur && !seen.has(cur)) {
		seen.add(cur);
		const mgr = activeManagerOfRosterDept(members, departments, cur);
		if (mgr) return mgr;
		cur = Object.hasOwn(departments, cur) ? departments[cur]?.parent?.trim() : undefined;
	}
	return "boss";
}

function bossDirectGateBlocked(
	members: Record<string, { name?: string; role?: string; department?: string }>,
	departments: Record<string, { name?: string; manager?: string; parent?: string }>,
	memberName: string,
): boolean {
	const mem = members[memberName];
	const deptName = (mem?.department ?? "").trim();
	if (!deptName || !Object.hasOwn(departments, deptName)) return false;
	const sitting = activeManagerOfRosterDept(members, departments, deptName);
	if (sitting && sitting !== memberName) return true;
	// If the target IS the sitting manager of a nested sub-department whose ancestor has an active manager,
	// Boss is also direct-chain gated from skipping the parent manager.
	if (sitting === memberName) {
		const parent = departments[deptName]?.parent?.trim();
		if (parent && actingSuperiorOfRosterDept(members, departments, deptName) !== "boss") return true;
	} else {
		// Target is a regular member of a vacant department: gated if a parent department has a sitting manager.
		if (actingSuperiorOfRosterDept(members, departments, deptName) !== "boss") return true;
	}
	return false;
}

function canManagerDispatchToMember(
	members: Record<string, { name?: string; role?: string; department?: string }>,
	departments: Record<string, { name?: string; manager?: string; parent?: string }>,
	callerName: string,
	callerDept: string,
	targetName: string,
): { ok: true } | { ok: false; reason: "direct_chain_gated" | "out_of_scope" } {
	if (targetName === callerName) return { ok: false, reason: "out_of_scope" };
	const callerIsSitting = Boolean(callerDept && activeManagerOfRosterDept(members, departments, callerDept) === callerName);
	if (!callerIsSitting) return { ok: false, reason: "out_of_scope" };

	const target = members[targetName];
	if (!target || target.role === "boss") return { ok: false, reason: "out_of_scope" };
	const targetDept = (target.department ?? "").trim();
	const targetSitting = targetDept ? activeManagerOfRosterDept(members, departments, targetDept) : undefined;
	const targetIsMgr = Boolean(targetDept && targetSitting === targetName);

	// Direct report in own department, or sitting manager of a direct child sub-department.
	if (targetDept === callerDept && !targetIsMgr) return { ok: true };
	if (targetIsMgr && Object.hasOwn(departments, targetDept) && departments[targetDept]?.parent?.trim() === callerDept) {
		return { ok: true };
	}
	// Fractal peer: sibling manager or direct staff sharing the same parent group.
	const callerParent = Object.hasOwn(departments, callerDept) ? departments[callerDept]?.parent?.trim() || undefined : undefined;
	const targetParent = targetIsMgr
		? (Object.hasOwn(departments, targetDept) ? departments[targetDept]?.parent?.trim() || undefined : undefined)
		: (targetDept || undefined);
	if (callerParent === targetParent) return { ok: true };
	// Acting superior for a vacant descendant department.
	if (targetDept && !targetSitting && actingSuperiorOfRosterDept(members, departments, targetDept) === callerName) {
		return { ok: true };
	}
	// Distinguish skip-level into own descendant department with sitting manager vs cross-branch out_of_scope.
	if (targetDept && isDepartmentInActorScope(departments, targetDept, callerDept)) {
		return { ok: false, reason: "direct_chain_gated" };
	}
	return { ok: false, reason: "out_of_scope" };
}

function evaluateTemplateTargets(
	nodes: readonly RawTemplateNode[],
	team: TemplateRosterView,
	actor: string,
	actorDepartment: string,
	validateTarget?: BuildWorkflowTemplatesInput["validateTarget"],
): GetWfJsonTemplateRebindIssue[] {
	const isBoss = actor === "boss";
	const members = team.members ?? {};
	const departments = toNamedMap(team.departments);
	const pools = toNamedMap(team.pools);
	const cleanActorDept = actorDepartment.trim();
	const issues: GetWfJsonTemplateRebindIssue[] = [];

	for (const node of nodes) {
		if (node.kind !== "agent") continue;
		const rawTarget = node.target?.trim();
		if (!rawTarget) continue;

		if (validateTarget) {
			const res = validateTarget(rawTarget);
			if (!res.ok) issues.push({ nodeId: node.id, target: rawTarget, reason: res.reason });
			continue;
		}

		// Strip-types-safe mirror of `resolveTargetInScope` + `authorize(create_task)` + `checkBossDirectCommandGate`.
		const explicitPool = /^pool:/i.test(rawTarget);
		const poolKey = explicitPool ? rawTarget.slice(5).trim() : rawTarget;
		const explicitDept = /^dept:/i.test(rawTarget);
		const deptKey = explicitDept ? rawTarget.slice(5).trim() : rawTarget;

		if (explicitPool || Object.hasOwn(pools, poolKey)) {
			const pool = poolKey && Object.hasOwn(pools, poolKey) ? pools[poolKey] : undefined;
			if (!pool || !Array.isArray(pool.members) || pool.members.length === 0) {
				issues.push({ nodeId: node.id, target: rawTarget, reason: "pool_missing" });
				continue;
			}
			const poolDept = (pool.department ?? "").trim();
			if (poolDept !== cleanActorDept) {
				const reason: GetWfJsonTemplateRebindIssue["reason"] =
					isBoss && poolDept && activeManagerOfRosterDept(members, departments, poolDept)
						? "direct_chain_gated"
						: "out_of_scope";
				issues.push({ nodeId: node.id, target: rawTarget, reason });
			}
			continue;
		}

		if (explicitDept || Object.hasOwn(departments, deptKey)) {
			const dept = deptKey && Object.hasOwn(departments, deptKey) ? departments[deptKey] : undefined;
			if (!dept) {
				issues.push({ nodeId: node.id, target: rawTarget, reason: "dept_vacant" });
				continue;
			}
			const mgr = activeManagerOfRosterDept(members, departments, deptKey);
			if (!mgr) {
				issues.push({ nodeId: node.id, target: rawTarget, reason: "dept_vacant" });
				continue;
			}
			if (isBoss) {
				if (bossDirectGateBlocked(members, departments, mgr)) {
					issues.push({ nodeId: node.id, target: rawTarget, reason: "direct_chain_gated" });
				}
			} else {
				const check = canManagerDispatchToMember(members, departments, actor, cleanActorDept, mgr);
				if (!check.ok) issues.push({ nodeId: node.id, target: rawTarget, reason: check.reason });
			}
			continue;
		}

		if (Object.hasOwn(members, rawTarget)) {
			if (isBoss) {
				if (bossDirectGateBlocked(members, departments, rawTarget)) {
					issues.push({ nodeId: node.id, target: rawTarget, reason: "direct_chain_gated" });
				}
			} else {
				const check = canManagerDispatchToMember(members, departments, actor, cleanActorDept, rawTarget);
				if (!check.ok) issues.push({ nodeId: node.id, target: rawTarget, reason: check.reason });
			}
			continue;
		}

		issues.push({ nodeId: node.id, target: rawTarget, reason: "member_missing" });
	}
	return issues;
}

function buildTemplateFlowSummary(
	nodes: readonly RawTemplateNode[],
	edges: readonly RawTemplateEdge[],
): string {
	if (nodes.length === 0) return "(empty)";
	const nodeById = new Map(nodes.map((n) => [n.id, n] as const));
	const forwardEdges = edges.filter((e) => !e.back && nodeById.has(e.from) && nodeById.has(e.to));
	const backEdges = edges.filter((e) => e.back || e.max !== undefined);

	const level = new Map<string, number>();
	for (const n of nodes) level.set(n.id, 0);
	for (let pass = 0; pass < nodes.length; pass += 1) {
		let changed = false;
		for (const e of forwardEdges) {
			const nextLv = (level.get(e.from) ?? 0) + 1;
			if (nextLv > (level.get(e.to) ?? 0)) {
				level.set(e.to, nextLv);
				changed = true;
			}
		}
		if (!changed) break;
	}

	const groups = new Map<number, RawTemplateNode[]>();
	for (const n of nodes) {
		const lv = level.get(n.id) ?? 0;
		const bucket = groups.get(lv) ?? [];
		bucket.push(n);
		groups.set(lv, bucket);
	}
	const sortedLevels = [...groups.keys()].sort((a, b) => a - b);

	const formatNode = (n: RawTemplateNode): string => {
		if (n.kind === "run") {
			const mods = [
				"run",
				...(n.integration && n.integration !== "on-overlap" ? [n.integration] : []),
				...(n.snapshotId ? ["snap"] : []),
			];
			return `${n.id}(${mods.join(",")})`;
		}
		if (n.kind === "join") {
			const mods = [
				`join:${n.join ?? "all"}`,
				...(n.cancelRest ? ["cancelRest"] : []),
				...(n.onFail ? [`onFail=${n.onFail}`] : []),
			];
			return `${n.id}(${mods.join(",")})`;
		}
		const suffix = n.target ? `(${n.target})` : n.readOnly ? "(ro)" : "";
		return `${n.id}${suffix}`;
	};

	const stageParts = sortedLevels.map((lv) => {
		const bucket = groups.get(lv)!;
		if (bucket.length === 1) return formatNode(bucket[0]!);
		const shown = bucket.slice(0, 4).map(formatNode);
		if (bucket.length > 4) shown.push(`+${bucket.length - 4}`);
		return `{${shown.join(", ")}}`;
	});
	let flow = stageParts.join(" → ");

	if (backEdges.length > 0) {
		const loopParts = backEdges.slice(0, 3).map((e) => {
			const mods: string[] = [];
			if (e.max !== undefined) mods.push(`max=${e.max}`);
			if (e.failFast) mods.push("failFast");
			if (e.drain) mods.push("drain");
			return `${e.from}→${e.to}${mods.length > 0 ? ` ${mods.join(",")}` : ""}`;
		});
		if (backEdges.length > 3) loopParts.push(`+${backEdges.length - 3}`);
		flow += ` [loop: ${loopParts.join("; ")}]`;
	}
	return clipText(redactCommandSecrets(flow), 180, "…");
}

function buildTemplateSignature(nodes: readonly RawTemplateNode[], edges: readonly RawTemplateEdge[]): string {
	const nodeSig = nodes
		.map((n) => {
			const joinSuffix =
				n.join !== undefined
					? `:j=${n.join}${n.cancelRest ? ":cr" : ""}${n.onFail ? `:of=${n.onFail}` : ""}`
					: "";
			if (n.kind === "run") {
				return `${n.id}:run${n.integration ? `:int=${n.integration}` : ""}${n.snapshotId ? ":snap" : ""}${joinSuffix}`;
			}
			if (n.kind === "join") {
				return `${n.id}:join:${n.join ?? "all"}${n.cancelRest ? ":cr" : ""}${n.onFail ? `:of=${n.onFail}` : ""}`;
			}
			const mode = n.independent ? "ind" : n.readOnly ? "ro" : "w";
			return `${n.id}:agent:${mode}${n.snapshotId ? ":snap" : ""}${joinSuffix}`;
		})
		.join("|");
	// Normalize loopGroup labels deterministically so identically-grouped loops dedupe cleanly while
	// preserving grouped-vs-ungrouped semantics alongside `max`, `failFast`, and `drain`.
	const groupMap = new Map<string, number>();
	const sortedEdges = [...edges].sort((a, b) =>
		`${a.from}\0${a.to}\0${a.when}\0${a.back ? "1" : "0"}`.localeCompare(
			`${b.from}\0${b.to}\0${b.when}\0${b.back ? "1" : "0"}`,
		),
	);
	const edgeSig = sortedEdges
		.map((e) => {
			let gTag = "";
			if (e.loopGroup) {
				let gid = groupMap.get(e.loopGroup);
				if (gid === undefined) {
					gid = groupMap.size + 1;
					groupMap.set(e.loopGroup, gid);
				}
				gTag = `:g=${gid}`;
			}
			return `${e.from}->${e.to}:${e.when}:${e.back ? "b" : "f"}${e.max !== undefined ? `:m=${e.max}` : ""}${e.failFast ? ":ff" : ""}${e.drain ? ":dr" : ""}${gTag}`;
		})
		.join("|");
	return `${nodeSig}::${edgeSig}`;
}

function candidateFromLiveWorkflow(wf: GraphWorkflowRecord): RawTemplateCandidate | undefined {
	const order = topologicalNodeOrder(wf);
	const nodes: RawTemplateNode[] = [];
	const missingGoals: string[] = [];
	for (const id of order) {
		const n = Object.hasOwn(wf.nodes, id) ? wf.nodes[id] : undefined;
		if (!n) continue;
		const hasGoal = Boolean(n.goal && n.goal.trim());
		if (n.kind === "agent" && !n.independent && !hasGoal) missingGoals.push(id);
		nodes.push({
			id,
			kind: n.kind,
			...(n.target ? { target: n.target } : {}),
			...(n.readOnly ? { readOnly: true } : {}),
			...(n.independent ? { independent: true } : {}),
			...(n.snapshotId ? { snapshotId: n.snapshotId } : {}),
			...(n.integration ? { integration: n.integration } : {}),
			...(n.join !== undefined ? { join: n.join } : {}),
			...(n.cancelRest === true ? { cancelRest: true } : {}),
			...(n.onFail ? { onFail: n.onFail } : {}),
			hasGoal,
		});
	}
	if (nodes.length === 0) return undefined;
	const edges: RawTemplateEdge[] = wf.edges.map((e) => ({
		from: e.from,
		to: e.to,
		when: e.when,
		back: e.back === true,
		...(e.max !== undefined ? { max: e.max } : {}),
		...(e.failFast === true ? { failFast: true } : {}),
		...(e.drain === true ? { drain: true } : {}),
		...(e.loopGroup ? { loopGroup: e.loopGroup } : {}),
	}));
	return {
		wfId: wf.id,
		...(wf.name ? { name: redactCommandSecrets(wf.name) } : {}),
		source: "live",
		status: wf.status,
		lastUsedAt: wf.updatedAt,
		nodes,
		edges,
		entryNodes: [...wf.entryNodes],
		signature: buildTemplateSignature(nodes, edges),
		complete: missingGoals.length === 0,
		missingGoals,
	};
}

function candidateFromArchivedWorkflow(hist: GraphWorkflowHistoryRecord): RawTemplateCandidate | undefined {
	if (!hist.topology) return undefined;
	const rawIds = Object.keys(hist.topology.nodes);
	if (rawIds.length === 0) return undefined;
	const rawEdges: RawTemplateEdge[] = hist.topology.edges.map((e) => ({
		from: e.from,
		to: e.to,
		when: e.when,
		back: e.back === true,
		...(e.max !== undefined ? { max: e.max } : {}),
		...(e.failFast === true ? { failFast: true } : {}),
		...(e.drain === true ? { drain: true } : {}),
		...(e.loopGroup ? { loopGroup: e.loopGroup } : {}),
	}));
	const order = topologicalNodeOrder({
		nodeOrder: rawIds,
		edges: rawEdges.map((e, i) => ({
			id: `e${i}`,
			from: e.from,
			to: e.to,
			when: e.when as "always" | "pass" | "fail",
			back: e.back,
		})),
	});
	const nodes: RawTemplateNode[] = [];
	const missingGoals: string[] = [];
	for (const id of order) {
		const n = Object.hasOwn(hist.topology.nodes, id) ? hist.topology.nodes[id] : undefined;
		if (!n) continue;
		const kind: "agent" | "run" | "join" =
			!n.target && !n.run?.length && n.join !== undefined ? "join" : n.run?.length ? "run" : "agent";
		const hasGoal = Boolean(n.goal && n.goal.trim());
		if (kind === "agent" && !n.independent && !hasGoal) missingGoals.push(id);
		nodes.push({
			id,
			kind,
			...(n.target ? { target: n.target } : {}),
			...(n.readOnly ? { readOnly: true } : {}),
			...(n.independent ? { independent: true } : {}),
			...(n.snapshotId ? { snapshotId: n.snapshotId } : {}),
			...(n.integration ? { integration: n.integration } : {}),
			...(n.join !== undefined ? { join: n.join } : {}),
			...(n.cancelRest === true ? { cancelRest: true } : {}),
			...(n.onFail ? { onFail: n.onFail } : {}),
			hasGoal,
		});
	}
	if (nodes.length === 0) return undefined;
	return {
		wfId: hist.id,
		...(hist.name ? { name: redactCommandSecrets(hist.name) } : {}),
		source: "archived",
		status: hist.status,
		lastUsedAt: hist.finishedAt,
		nodes,
		edges: rawEdges,
		entryNodes: [...hist.topology.entryNodes],
		signature: buildTemplateSignature(nodes, rawEdges),
		complete: missingGoals.length === 0,
		missingGoals,
	};
}

/**
 * Extract deduplicated, clone-ready recent workflow topologies visible to the caller, prioritizing
 * multi-node pipelines first and checking live target validity against the current team roster.
 */
export function buildWorkflowTemplatesList(input: BuildWorkflowTemplatesInput): GetWfJsonTemplateEntry[] {
	const byWfId = new Map<string, RawTemplateCandidate>();
	for (const wf of input.liveWorkflows) {
		const cand = candidateFromLiveWorkflow(wf);
		if (cand) byWfId.set(cand.wfId, cand);
	}
	for (const hist of input.archivedWorkflows) {
		if (byWfId.has(hist.id)) continue;
		const cand = candidateFromArchivedWorkflow(hist);
		if (cand) byWfId.set(cand.wfId, cand);
	}

	const groups = new Map<string, { rep: RawTemplateCandidate; uses: number; latestAt: number }>();
	const preferRep = (incoming: RawTemplateCandidate, current: RawTemplateCandidate): boolean => {
		if (incoming.complete !== current.complete) return incoming.complete;
		const incomingCancelled = incoming.status === "cancelled";
		const currentCancelled = current.status === "cancelled";
		if (incomingCancelled !== currentCancelled) return !incomingCancelled;
		return incoming.lastUsedAt > current.lastUsedAt;
	};

	for (const cand of byWfId.values()) {
		const existing = groups.get(cand.signature);
		if (!existing) {
			groups.set(cand.signature, { rep: cand, uses: 1, latestAt: cand.lastUsedAt });
		} else {
			existing.uses += 1;
			if (cand.lastUsedAt > existing.latestAt) existing.latestAt = cand.lastUsedAt;
			if (preferRep(cand, existing.rep)) existing.rep = cand;
		}
	}

	const multi: Array<{ rep: RawTemplateCandidate; uses: number; latestAt: number }> = [];
	const single: Array<{ rep: RawTemplateCandidate; uses: number; latestAt: number }> = [];
	for (const g of groups.values()) {
		if (g.rep.nodes.length > 1) multi.push(g);
		else single.push(g);
	}

	const sortGroups = (
		list: Array<{ rep: RawTemplateCandidate; uses: number; latestAt: number }>,
	): void => {
		list.sort((a, b) => {
			if (a.rep.complete !== b.rep.complete) return a.rep.complete ? -1 : 1;
			if (b.latestAt !== a.latestAt) return b.latestAt - a.latestAt;
			return b.uses - a.uses;
		});
	};
	sortGroups(multi);
	sortGroups(single);

	const detail = input.detail ?? "standard";
	const maxTotal = detail === "compact" ? 5 : detail === "full" ? 20 : 10;
	const maxSingle = detail === "compact" ? 2 : detail === "full" ? 20 : 3;
	const selected = [
		...multi.slice(0, maxTotal),
		...single.slice(0, Math.min(maxSingle, Math.max(0, maxTotal - multi.length))),
	];

	return selected.map(({ rep, uses, latestAt }) => {
		const nodeById = new Map(rep.nodes.map((n) => [n.id, n] as const));
		const agentNodes = rep.nodes.filter((n) => n.kind === "agent").map((n) => n.id);
		const entryAgents = rep.entryNodes.filter((id) => nodeById.get(id)?.kind === "agent");
		const soleEntryAgent = entryAgents.length === 1 ? entryAgents[0] : undefined;
		const loopCount = rep.edges.filter((e) => e.back || e.max !== undefined).length;
		const joinCount = rep.nodes.filter((n) => n.kind === "join" || n.join !== undefined).length;
		const rebindNeeded = evaluateTemplateTargets(
			rep.nodes,
			input.team,
			input.actor,
			input.actorDepartment,
			input.validateTarget,
		);

		return {
			wfId: rep.wfId,
			...(rep.name ? { name: rep.name } : {}),
			source: rep.source,
			status: rep.status,
			lastUsedAt: latestAt,
			uses,
			nodeCount: rep.nodes.length,
			edgeCount: rep.edges.length,
			loopCount,
			joinCount,
			flow: buildTemplateFlowSummary(rep.nodes, rep.edges),
			nodes: rep.nodes.map((n) => n.id),
			complete: rep.complete,
			...(rep.missingGoals.length > 0 ? { missingGoals: [...rep.missingGoals] } : {}),
			overrideMode: soleEntryAgent ? "top_level_or_nodes" : "nodes",
			...(soleEntryAgent ? { soleEntryAgent } : {}),
			agentNodes,
			...(rebindNeeded.length > 0 ? { rebindNeeded } : {}),
		};
	});
}

/** Render objective text view for `get_wf({ section: "templates" })` symmetrically across Host and Rack. */
export function formatWorkflowTemplatesText(
	templates: readonly GetWfJsonTemplateEntry[],
	detail: GetWfDetailLevel = "standard",
): string {
	if (templates.length === 0) {
		return '[WORKFLOW TEMPLATES] No reusable workflow topologies found in scope yet. Launch a workflow with create_wf({ nodes, edges }) and it will appear here for cloning via create_wf({ fromWfId }).';
	}
	const lines: string[] = [
		`[WORKFLOW TEMPLATES] ${templates.length} reusable ${templates.length === 1 ? "topology" : "topologies"} (clone via create_wf({ fromWfId }) · full spec via get_wf({ wfId, format: "definition" }))`,
	];
	for (const tpl of templates) {
		const stats: string[] = [
			`${tpl.nodeCount} ${tpl.nodeCount === 1 ? "node" : "nodes"}`,
			`${tpl.edgeCount} ${tpl.edgeCount === 1 ? "edge" : "edges"}`,
		];
		if (tpl.loopCount > 0) stats.push(`${tpl.loopCount} ${tpl.loopCount === 1 ? "loop" : "loops"}`);
		if (tpl.joinCount > 0) stats.push(`${tpl.joinCount} ${tpl.joinCount === 1 ? "join" : "joins"}`);
		if (tpl.uses > 1) stats.push(`used ${tpl.uses}×`);
		stats.push(tpl.status);
		const namePart = tpl.name ? `  "${clipText(tpl.name, 48, "…")}"` : "";
		lines.push("", `  ${tpl.wfId}  ${stats.join(" · ")}${namePart}`, `    ${tpl.flow}`);

		const metaParts: string[] = [];
		if (tpl.rebindNeeded && tpl.rebindNeeded.length > 0) {
			const rebinds = tpl.rebindNeeded
				.slice(0, 4)
				.map((r) => `${r.nodeId} (${r.target}: ${r.reason})`)
				.join(", ");
			const more = tpl.rebindNeeded.length > 4 ? ` +${tpl.rebindNeeded.length - 4}` : "";
			metaParts.push(`rebind: ${rebinds}${more}`);
		} else if (detail !== "compact") {
			metaParts.push("targets: ok");
		}
		if (!tpl.complete && tpl.missingGoals?.length) {
			metaParts.push(`skeleton (supply goal on: ${tpl.missingGoals.join(", ")})`);
		}
		if (detail !== "compact") {
			if (tpl.overrideMode === "top_level_or_nodes" && tpl.soleEntryAgent) {
				metaParts.push(
					`override: top-level goal/context/files/snapshotId (entry: ${tpl.soleEntryAgent}) or nodes: { ${tpl.agentNodes.slice(0, 5).join(", ")}${tpl.agentNodes.length > 5 ? ", …" : ""} }`,
				);
			} else if (tpl.agentNodes.length > 0) {
				metaParts.push(
					`override: nodes: { ${tpl.agentNodes.slice(0, 6).join(", ")}${tpl.agentNodes.length > 6 ? ", …" : ""} }`,
				);
			}
		}
		if (metaParts.length > 0) {
			lines.push(`    ${metaParts.join(" · ")}`);
		}
	}
	return lines.join("\n");
}

/** Shared JSON envelope for `get_wf({ section: "templates", format: "json" })` across Host and Rack. */
export function formatTemplatesJsonEnvelope(input: {
	scope: WfQueryScope;
	now: number;
	templates: GetWfJsonTemplateEntry[];
	maxChars?: number;
}): string {
	const snapshot: GetWfJsonSnapshot = {
		schemaVersion: 1,
		scope: input.scope,
		section: "templates",
		generatedAt: input.now,
		templates: input.templates,
	};
	return applyJsonMaxCharsBudget(snapshot, input.maxChars);
}

/** Shared JSON envelope for single-task fallback (`get_wf({ wfId: "<taskId>", format: "json" })`) across Host and Rack. */
export function formatSingleTaskJsonEnvelope(input: {
	scope: WfQueryScope;
	now: number;
	task: GetWfJsonTask;
	maxChars?: number;
}): string {
	const snapshot: GetWfJsonSnapshot = {
		schemaVersion: 1,
		scope: input.scope,
		section: "single",
		generatedAt: input.now,
		task: input.task,
	};
	return applyJsonMaxCharsBudget(snapshot, input.maxChars);
}

/**
 * Shared post-processing of a `WorktreeIntegrationPreview` into `{ json, text }` plus per-workflow `integration`
 * annotation, eliminating Host vs. Rack formatting drift.
 */
export function buildSerializedIntegrationAttachment(input: {
	preview: IntegrationPreviewResult;
	includedWfIds: readonly string[];
	wfIdByWorktreeId: ReadonlyMap<string, string>;
	skipped: readonly GetWfJsonIntegrationSkippedItem[];
	serialized?: GetWfJsonWorkflow[];
	omitIndividual?: boolean;
}): WfIntegrationAttachment {
	const omitIndividual = Boolean(input.omitIndividual && input.serialized && input.serialized.length > 0);
	const json = serializeIntegrationPreviewForJson(input.preview, {
		included: input.includedWfIds,
		skipped: input.skipped,
		omitIndividual,
	});
	if (input.serialized && input.serialized.length > 0) {
		const byWfId = new Map(input.serialized.map((w) => [w.id, w] as const));
		for (const item of input.preview.individual) {
			const wfId = input.wfIdByWorktreeId.get(item.id) ?? item.id;
			const target = byWfId.get(wfId);
			if (target) {
				target.integration = {
					status: item.status,
					overlappingFiles: [...item.overlappingFiles],
					conflictingFiles: [...item.conflictingFiles],
					...(item.dirty !== undefined ? { dirty: item.dirty } : {}),
					...(item.error ? { error: redactCommandSecrets(item.error) } : {}),
				};
			}
		}
	}
	const coverageNote = formatIntegrationCoverageNote(input.includedWfIds, input.skipped);
	return { json, text: coverageNote ? `${input.preview.text}\n${coverageNote}` : input.preview.text };
}
