/**
 * Shared pure query orchestration for `get_wf` across Host (`src/workflow/graph-query.ts`)
 * and Rack (`src/rack/member-tasks.ts`).
 *
 * Strictly strip-types safe (zero heavy dependencies; relative value imports keep the `.ts` suffix).
 * Host supplies in-memory/runtime adapters and Rack supplies disk adapters; all lookup, visibility,
 * serialization, deliverable extraction, partial-missing vs. strict-integration branching, archived
 * text rendering, definition lookup, and incremental change-diff logic run through this single core.
 */

import { readContainedDeliverableBody } from "./deliverable.ts";
import type { GraphWorkflowHistoryRecord, GraphWorkflowRecord } from "./graph-model.ts";
import { renderWorkflowSummaryLine } from "./graph-render.ts";
import type { SettlementWorkflowInput } from "./settlement-summary.ts";
import {
	buildWfChangeSnapshot,
	buildWfChangesJsonPayload,
	diffWfChangeSnapshots,
	type WfChangeSnapshot,
} from "./wf-changes.ts";
import { resolveVisibleWorkflow, type ActorReadScope } from "./wf-read-model.ts";
import {
	serializeArchivedWorkflowDefinition,
	serializeArchivedWorkflowForJson,
	serializeLiveWorkflowDefinition,
	serializeLiveWorkflowForJson,
	WF_DEFINITION_REFUSED_PREFIX,
	type GetWfJsonIntegrationPreview,
	type GetWfJsonIntegrationSkippedItem,
	type GetWfJsonMissingWorkflow,
	type GetWfJsonSnapshot,
	type GetWfJsonWorkflow,
} from "./wf-snapshot.ts";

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
	notFoundPrefix: string;
	findLive: (id: string) => GraphWorkflowRecord | undefined;
	findArchived: (id: string) => GraphWorkflowHistoryRecord | undefined;
	buildSettlementInput: (wf: GraphWorkflowRecord) => SettlementWorkflowInput;
	attachIntegrationPreview?: (
		candidates: readonly WfIntegrationCandidate[],
		serialized: GetWfJsonWorkflow[],
		options?: { emitWhenAllSkipped?: boolean },
	) => WfIntegrationAttachment | undefined;
}): string {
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
					includeOutput: true,
					...(input.includeDeliverables ? { includeDeliverableBodies: true } : {}),
					includeNotesFor: { actor: input.scope.actor, isOwner: input.actorScope.canOwnWorkflow(wf) },
					...(wf.status === "awaiting_settlement" || input.includeDiff
						? { settlementInput: input.buildSettlementInput(wf) }
						: {}),
				}),
			);
		} else if (resolved.kind === "archived") {
			candidates.push({ kind: "archived", workflow: resolved.workflow });
			workflows.push(
				serializeArchivedWorkflowForJson(resolved.workflow, {
					now: input.now,
					...(input.projectRoot ? { projectRoot: input.projectRoot } : {}),
					membersRoot: input.membersRoot,
					includeOutput: true,
					...(input.includeDeliverables ? { includeDeliverableBodies: true } : {}),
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
			? input.attachIntegrationPreview(candidates, workflows, { emitWhenAllSkipped: true })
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
	return JSON.stringify(snapshot);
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
	notFoundPrefix: string;
	findLive: (id: string) => GraphWorkflowRecord | undefined;
	findArchived: (id: string) => GraphWorkflowHistoryRecord | undefined;
	buildSettlementInput: (wf: GraphWorkflowRecord) => SettlementWorkflowInput;
	attachIntegrationPreview?: (
		candidates: readonly WfIntegrationCandidate[],
		serialized: GetWfJsonWorkflow[],
		options?: { emitWhenAllSkipped?: boolean },
	) => WfIntegrationAttachment | undefined;
}): { handled: true; text: string } | { handled: false } {
	const resolved = resolveVisibleWorkflow({
		id: input.wfId,
		actorScope: input.actorScope,
		findLive: input.findLive,
		findArchived: input.findArchived,
	});
	if (resolved.kind === "live") {
		const wf = resolved.workflow;
		const serializedWf = serializeLiveWorkflowForJson(wf, {
			now: input.now,
			...(input.projectRoot ? { projectRoot: input.projectRoot } : {}),
			membersRoot: input.membersRoot,
			includeOutput: true,
			...(input.includeDeliverables ? { includeDeliverableBodies: true } : {}),
			includeNotesFor: { actor: input.scope.actor, isOwner: input.actorScope.canOwnWorkflow(wf) },
			...(wf.status === "awaiting_settlement" || input.includeDiff
				? { settlementInput: input.buildSettlementInput(wf) }
				: {}),
		});
		const integrationPreview =
			input.includeIntegration && input.attachIntegrationPreview
				? input.attachIntegrationPreview([{ kind: "live", workflow: wf }], [serializedWf], { emitWhenAllSkipped: true })
				: undefined;
		const snapshot: GetWfJsonSnapshot = {
			schemaVersion: 1,
			scope: input.scope,
			section: "single",
			generatedAt: input.now,
			workflow: serializedWf,
			...(integrationPreview ? { integration: integrationPreview.json } : {}),
		};
		return { handled: true, text: JSON.stringify(snapshot) };
	}
	if (resolved.kind === "archived") {
		const serializedWf = serializeArchivedWorkflowForJson(resolved.workflow, {
			now: input.now,
			...(input.projectRoot ? { projectRoot: input.projectRoot } : {}),
			membersRoot: input.membersRoot,
			includeOutput: true,
			...(input.includeDeliverables ? { includeDeliverableBodies: true } : {}),
		});
		const integrationPreview =
			input.includeIntegration && input.attachIntegrationPreview
				? input.attachIntegrationPreview([{ kind: "archived", workflow: resolved.workflow }], [serializedWf], {
						emitWhenAllSkipped: true,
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
		return { handled: true, text: JSON.stringify(snapshot) };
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
	return sections.join("\n").trim();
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
	getPrev: () => WfChangeSnapshot | undefined;
	setCurr: (curr: WfChangeSnapshot) => void;
	buildLightOverview: () => GetWfJsonSnapshot;
	buildFullOverview: () => GetWfJsonSnapshot;
	lookupArchivedStatuses: (removedWfIds: readonly string[]) => Map<string, "completed" | "cancelled"> | undefined;
}): string {
	const lightSnap = input.buildLightOverview();
	const currChange = buildWfChangeSnapshot(lightSnap);
	const prev = input.getPrev();
	input.setCurr(currChange);
	if (!prev) {
		const fullSnap = input.buildFullOverview();
		return JSON.stringify(
			buildWfChangesJsonPayload({
				scope: input.scope,
				now: input.now,
				baselineReset: true,
				fullSnapshot: fullSnap,
			}),
		);
	}
	const removedWfIds = Object.keys(prev.workflows).filter((id) => !Object.hasOwn(currChange.workflows, id));
	const diff = diffWfChangeSnapshots(prev, currChange, input.lookupArchivedStatuses(removedWfIds));
	return JSON.stringify(buildWfChangesJsonPayload({ scope: input.scope, now: input.now, baselineReset: false, diff }));
}
