/**
 * Shared structured JSON snapshot schema & M13-redacted builders for `get_wf({ format: "json" })`.
 *
 * Strictly strip-types safe (zero heavy dependencies; relative value imports keep the `.ts` suffix)
 * so both host-side Boss/Manager queries (`src/workflow/graph-engine.ts`) and disk-side Member/Manager
 * queries (`src/rack/member-tasks.ts`) emit the exact same stable, hierarchical-visibility-scoped schema
 * for codemode (`tools.getWf({ format: "json" })`) filtering and aggregation.
 */

import { isAbsolute, relative } from "node:path";
import type { WriteScopeEntry } from "./brief.ts";
import {
	readContainedDeliverableBody,
	sanitizeDeliverableDecisionBrief,
	type DeliverableDecisionBrief,
	type DeliverableVerificationItem,
} from "./deliverable.ts";
import {
	isWorkflowVerificationStaleAfterSync,
	nodeRequiresExplicitVerdict,
	type GraphEdge,
	type GraphNodeRecord,
	type GraphWorkflowBaseSync,
	type GraphWorkflowHistoryRecord,
	type GraphWorkflowRecord,
} from "./graph-model.ts";
import { clipText, redactCommandSecrets } from "./report.ts";
import type { SettlementWorkflowInput } from "./settlement-summary.ts";
import { isTrustworthyVerificationCommand } from "./verification.ts";

/**
 * Unified epistemic provenance for runtime facts surfaced to models:
 * - `observed`: directly measured/executed by host or Git (exit codes, diffs, merge-tree, authored graph edges)
 * - `reported`: self-reported by an agent (deliverable verification claims, evaluation verdicts)
 * - `derived`: heuristically inferred from other facts (patch-conflict dependency probes, file overlaps)
 * - `unknown`: cannot be determined (missing/unreadable worktree or failed probe)
 */
export type FactProvenance = "observed" | "reported" | "derived" | "unknown";

/** Validity/freshness of observed verification checks relative to the live worktree content fingerprint. */
export type FactFreshness = "fresh" | "stale" | "mixed" | "none";

export interface GetWfJsonNode {
	id: string;
	kind: "agent" | "run";
	state: string;
	target?: string;
	assignedMember?: string;
	readOnly: boolean;
	verdict?: "pass" | "fail";
	taskId?: string;
	blockReason?: string;
	outputSummary?: string;
	outputPath?: string;
	risksCount?: number;
	/** Bounded structured deliverable brief (populated in ready/decisions/single JSON views or when include=["deliverables"]). */
	deliverable?: DeliverableDecisionBrief;
	/** Full persisted deliverable Markdown body (populated only when include=["deliverables"]). */
	deliverableBody?: string;
	activations: number;
	updatedAt: number;
}

export interface GetWfJsonOutput {
	summary?: string;
	verdict?: "pass" | "fail";
	rootCause?: string;
	changes?: string;
	verification?: DeliverableVerificationItem[];
	verificationSummary?: string;
	risks?: string[];
	noKnownRisks?: boolean;
	remainingIssues?: string[];
	path?: string;
	/** Full persisted deliverable Markdown body (populated only when include=["deliverables"]). */
	body?: string;
}

export interface GetWfJsonSettlement {
	diff?: { files: number; added: number; deleted: number; binary?: number; touchedFiles?: string[]; provenance: "observed" };
	/** Set to `"unknown"` when the workflow has a worktree whose diff could not be observed. */
	diffStatus?: "unknown";
	drift?: { aheadCommits: number; diverged: boolean; overlappingFiles: string[]; summary?: string; provenance: "observed" };
	runtimeChecks?: { passed: number; failed: number; stale: number; provenance: "observed"; freshness: FactFreshness };
	selfReportedChecks?: string;
	evaluation?: { status: "pass" | "fail" | "pending" | "blocked"; provenance: "reported" };
}

export interface GetWfJsonWorkflow {
	id: string;
	name?: string;
	status: "running" | "awaiting_settlement" | "blocked" | "completed" | "cancelled";
	archived?: boolean;
	owner: string;
	ownerDepartment: string;
	parentWfId?: string;
	round: number;
	reworkCount: number;
	hasWorktree: boolean;
	baseSync?: GraphWorkflowBaseSync & { checksStale: boolean };
	contributors: string[];
	createdAt: number;
	roundStartedAt?: number;
	updatedAt: number;
	idleMs: number;
	entryNodes: string[];
	outputNodes: string[];
	nodes: GetWfJsonNode[];
	reason?: string;
	notes?: Record<string, string[]>;
	/** Aggregated structured deliverable output (populated in ready/decisions/single JSON views or when include=["deliverables"]). */
	output?: GetWfJsonOutput;
	settlement?: GetWfJsonSettlement;
}

export interface GetWfJsonPool {
	name: string;
	role: "worker" | "reviewer" | "explorer";
	department: string;
	temporary: boolean;
	total: number;
	active: number;
	available: number;
	queued: number;
	members: string[];
}

export interface GetWfJsonDepartment {
	name: string;
	parent: string;
	manager?: string;
	managerCodename?: string;
	managerPaused?: boolean;
	temporary: boolean;
	totalStaff: number;
	activeStaff: number;
	availableStaff: number;
	queuedPoolTasks: number;
	readyOutputs: number;
	readyUnitIds: string[];
	unknownUnitIds?: string[];
	dependencies?: Array<{ from: string; to: string; provenance: "observed" | "derived"; reason: "workflow" | "patch" }>;
}

export interface GetWfJsonMember {
	name: string;
	codename: string;
	role: string;
	department: string;
	pool?: string;
	temporary: boolean;
	allocation: "assigned" | "available";
	execution: string;
	taskId?: string;
	activity?: string;
	silentMs?: number;
	paused?: boolean;
}

export interface GetWfJsonTask {
	taskId: string;
	workflowId?: string;
	workflowNodeId?: string;
	target: string;
	assigner: string;
	state: string;
	title?: string;
	pool?: string;
	waitingPool?: boolean;
	waitingDependency?: boolean;
	readOnly?: boolean;
	reportedDone?: boolean;
	deliverableVersion?: number;
	deliverablePath?: string;
	reworkCount?: number;
	createdAt: number;
	lastBlockerText?: string;
}

export interface GetWfJsonPlanStep {
	title: string;
	status: "pending" | "in_progress" | "done";
}

export interface GetWfJsonSnapshot {
	schemaVersion: 1;
	scope: { actor: string; role: string; department: string };
	section: string;
	generatedAt: number;
	/** Single-lookup workflow (only populated when `wfId` matches a workflow). */
	workflow?: GetWfJsonWorkflow;
	/** Single-lookup task (only populated when `wfId` matches a direct/step task). */
	task?: GetWfJsonTask;
	/** Visible live workflows (filtered by `section` when `ready` / `decisions`). */
	workflows?: GetWfJsonWorkflow[];
	/** Visible pools in scope (direct-tier for Boss; own department for Manager). */
	pools?: GetWfJsonPool[];
	/** Direct child departments in scope (hierarchically folded). */
	departments?: GetWfJsonDepartment[];
	/** Direct-tier visible members with Allocation × Execution separated. */
	members?: GetWfJsonMember[];
	/** Visible open tasks in scope (excluding terminal/superseded/auto-closing ghost rows). */
	tasks?: GetWfJsonTask[];
	/** Boss/member plan view (populated when `section === "plan"`). */
	plan?: {
		root?: { taskId: string; title?: string; steps: GetWfJsonPlanStep[] };
		members: Array<{ member: string; taskId: string; title?: string; steps: GetWfJsonPlanStep[] }>;
	};
	/** Host gate-queue load snapshot (when available). */
	gateQueue?: { running: number; maxConcurrency: number; queued: number; throttled: boolean };
}

function redactShort(text: string | undefined, maxChars = 240): string | undefined {
	if (!text?.trim()) return undefined;
	return clipText(redactCommandSecrets(text.trim()), maxChars, "…");
}

/** Normalize a displayed path to a project-root-relative form when it is absolute (both Host and Rack `get_wf` path fields). */
export function relOutputPath(path: string | undefined, projectRoot: string | undefined): string | undefined {
	if (!path?.trim()) return undefined;
	const clean = path.trim();
	return projectRoot && isAbsolute(clean) ? relative(projectRoot, clean) : clean;
}

function summarizeRuntimeChecks(input: SettlementWorkflowInput): GetWfJsonSettlement["runtimeChecks"] {
	let passed = 0;
	let failed = 0;
	let stale = 0;
	const coveredRunCmds = new Set<string>();
	const roundChecksStale = isWorkflowVerificationStaleAfterSync(input.wf);
	for (const id of input.wf.nodeOrder) {
		const n = Object.hasOwn(input.wf.nodes, id) ? input.wf.nodes[id] : undefined;
		if (!n || n.kind !== "run" || !n.gateResults?.length) continue;
		for (const r of n.gateResults) {
			if (roundChecksStale) {
				stale += 1;
				continue;
			}
			coveredRunCmds.add(r.command.trim().replace(/\s+/g, " "));
			if (r.ok) passed += 1;
			else failed += 1;
		}
	}
	const liveFp = input.liveFingerprint?.trim() || undefined;
	const latestByKey = new Map<string, NonNullable<SettlementWorkflowInput["verificationEntries"]>[number]>();
	for (const entry of input.verificationEntries ?? []) {
		if (!isTrustworthyVerificationCommand(entry.command)) continue;
		const key = `${entry.relCwd}\0${entry.normalizedCommand}`;
		const prev = latestByKey.get(key);
		if (!prev || entry.at >= prev.at) latestByKey.set(key, entry);
	}
	for (const entry of latestByKey.values()) {
		const isFresh = !liveFp || entry.fingerprint === liveFp;
		if (!isFresh) {
			stale += 1;
			continue;
		}
		if (coveredRunCmds.has(entry.normalizedCommand)) continue;
		if (entry.ok) passed += 1;
		else failed += 1;
	}
	if (passed === 0 && failed === 0 && stale === 0) return undefined;
	const freshness: FactFreshness = stale === 0 ? "fresh" : passed + failed === 0 ? "stale" : "mixed";
	return { passed, failed, stale, provenance: "observed", freshness };
}

function summarizeEvaluation(wf: GraphWorkflowRecord): GetWfJsonSettlement["evaluation"] {
	let hasPass = false;
	let hasFail = false;
	let hasBlocked = false;
	let hasPending = false;
	for (const id of wf.nodeOrder) {
		const node = Object.hasOwn(wf.nodes, id) ? wf.nodes[id] : undefined;
		if (!node || node.kind !== "agent" || node.state === "skipped") continue;
		const isEval = node.verdict !== undefined || nodeRequiresExplicitVerdict(wf, node);
		if (!isEval) continue;
		if (node.verdict === "fail" || node.state === "failed") hasFail = true;
		else if (node.verdict === "pass" || node.state === "passed") hasPass = true;
		else if (node.state === "blocked") hasBlocked = true;
		else if (node.state !== "done") hasPending = true;
	}
	if (hasFail) return { status: "fail", provenance: "reported" };
	if (hasBlocked) return { status: "blocked", provenance: "reported" };
	if (hasPending) return { status: "pending", provenance: "reported" };
	if (hasPass) return { status: "pass", provenance: "reported" };
	return undefined;
}

function buildWorkflowJsonOutput(
	wf: GraphWorkflowRecord,
	options: {
		projectRoot?: string;
		membersRoot?: string;
		includeDeliverableBodies?: boolean;
	},
): GetWfJsonOutput | undefined {
	const outputNodes = wf.outputNodes
		.map((id) => (Object.hasOwn(wf.nodes, id) ? wf.nodes[id] : undefined))
		.filter((n): n is GraphNodeRecord => Boolean(n && n.state !== "skipped" && n.state !== "waiting"));
	const candidates =
		outputNodes.length > 0
			? outputNodes
			: wf.nodeOrder
					.map((id) => (Object.hasOwn(wf.nodes, id) ? wf.nodes[id] : undefined))
					.filter((n): n is GraphNodeRecord =>
						Boolean(n && (n.deliverableBrief || n.outputSummary || n.outputPath)),
					);
	const primary =
		[...candidates].reverse().find((n) => n.kind === "agent" && (n.deliverableBrief || n.outputSummary || n.outputPath)) ??
		candidates[candidates.length - 1];

	const primaryBrief = primary?.deliverableBrief ? sanitizeDeliverableDecisionBrief(primary.deliverableBrief) : undefined;
	const risksSet = new Set<string>();
	const remainingSet = new Set<string>();
	let sawNoKnownRisks = false;
	let fallbackBrief: DeliverableDecisionBrief | undefined;
	for (const id of wf.nodeOrder) {
		const n = Object.hasOwn(wf.nodes, id) ? wf.nodes[id] : undefined;
		if (!n || n.kind !== "agent" || n.state === "skipped") continue;
		const brief = n.deliverableBrief ? sanitizeDeliverableDecisionBrief(n.deliverableBrief) : undefined;
		if (!brief) continue;
		fallbackBrief = brief;
		for (const item of brief.risks ?? []) risksSet.add(item);
		for (const item of brief.remainingIssues ?? []) remainingSet.add(item);
		if (brief.noKnownRisks) sawNoKnownRisks = true;
	}
	const chosenBrief = primaryBrief ?? fallbackBrief;
	const summary = chosenBrief?.summary ?? redactShort(primary?.outputSummary, 240);
	const verdict = chosenBrief?.verdict ?? primary?.verdict;
	const path = relOutputPath(primary?.outputPath, options.projectRoot);
	const body =
		options.includeDeliverableBodies && options.membersRoot
			? readContainedDeliverableBody(options.membersRoot, primary?.outputPath)
			: undefined;
	const risks = [...risksSet];
	const remainingIssues = [...remainingSet];
	const noKnownRisks = risks.length === 0 && remainingIssues.length === 0 && sawNoKnownRisks ? true : undefined;

	if (
		!summary &&
		!verdict &&
		!chosenBrief?.rootCause &&
		!chosenBrief?.changes &&
		!chosenBrief?.verification?.length &&
		!chosenBrief?.verificationSummary &&
		risks.length === 0 &&
		remainingIssues.length === 0 &&
		!noKnownRisks &&
		!path &&
		!body
	) {
		return undefined;
	}
	return {
		...(summary ? { summary } : {}),
		...(verdict ? { verdict } : {}),
		...(chosenBrief?.rootCause ? { rootCause: chosenBrief.rootCause } : {}),
		...(chosenBrief?.changes ? { changes: chosenBrief.changes } : {}),
		...(chosenBrief?.verification?.length ? { verification: chosenBrief.verification } : {}),
		...(chosenBrief?.verificationSummary ? { verificationSummary: chosenBrief.verificationSummary } : {}),
		...(risks.length > 0 ? { risks } : {}),
		...(noKnownRisks ? { noKnownRisks: true } : {}),
		...(remainingIssues.length > 0 ? { remainingIssues } : {}),
		...(path ? { path } : {}),
		...(body ? { body } : {}),
	};
}

export function serializeLiveWorkflowForJson(
	wf: GraphWorkflowRecord,
	options: {
		now: number;
		projectRoot?: string;
		membersRoot?: string;
		includeOutput?: boolean;
		includeDeliverableBodies?: boolean;
		includeNotesFor?: { actor: string; isOwner: boolean };
		settlementInput?: SettlementWorkflowInput;
	},
): GetWfJsonWorkflow {
	const includeStructured = options.includeOutput === true || options.includeDeliverableBodies === true;
	const nodes: GetWfJsonNode[] = [];
	for (const id of wf.nodeOrder) {
		const n: GraphNodeRecord | undefined = Object.hasOwn(wf.nodes, id) ? wf.nodes[id] : undefined;
		if (!n) continue;
		const outSummary = redactShort(n.outputSummary, 240);
		const blockReason = redactShort(n.blockReason, 240);
		const outPath = relOutputPath(n.outputPath, options.projectRoot);
		const deliverable =
			includeStructured && n.deliverableBrief ? sanitizeDeliverableDecisionBrief(n.deliverableBrief) : undefined;
		const deliverableBody =
			options.includeDeliverableBodies && options.membersRoot
				? readContainedDeliverableBody(options.membersRoot, n.outputPath)
				: undefined;
		nodes.push({
			id: n.id,
			kind: n.kind,
			state: n.state,
			...(n.target ? { target: n.target } : {}),
			...(n.assignedMember ? { assignedMember: n.assignedMember } : {}),
			readOnly: n.kind === "run" ? true : n.readOnly === true,
			...(n.verdict ? { verdict: n.verdict } : {}),
			...(n.taskId ? { taskId: n.taskId } : {}),
			...(blockReason ? { blockReason } : {}),
			...(outSummary ? { outputSummary: outSummary } : {}),
			...(outPath ? { outputPath: outPath } : {}),
			...(typeof n.risksCount === "number" && n.risksCount > 0 ? { risksCount: n.risksCount } : {}),
			...(deliverable ? { deliverable } : {}),
			...(deliverableBody ? { deliverableBody } : {}),
			activations: n.activations,
			updatedAt: n.updatedAt,
		});
	}

	let notes: Record<string, string[]> | undefined;
	if (options.includeNotesFor && wf.notes) {
		const filtered: Record<string, string[]> = {};
		for (const [memberName, entries] of Object.entries(wf.notes)) {
			if (!Object.hasOwn(wf.notes, memberName) || !entries?.length) continue;
			if (!options.includeNotesFor.isOwner && memberName !== options.includeNotesFor.actor) continue;
			filtered[memberName] = entries.map((e) => redactCommandSecrets(e));
		}
		if (Object.keys(filtered).length > 0) notes = filtered;
	}

	let settlement: GetWfJsonSettlement | undefined;
	if (options.settlementInput) {
		const s = options.settlementInput;
		const runtimeChecks = summarizeRuntimeChecks(s);
		const evaluation = summarizeEvaluation(wf);
		const selfReports = wf.nodeOrder
			.map((id) => (Object.hasOwn(wf.nodes, id) ? wf.nodes[id]?.selfVerifySummary?.trim() : undefined))
			.filter((x): x is string => Boolean(x));
		const selfReportedChecks = selfReports.length > 0 ? redactShort([...new Set(selfReports)].join(" ; "), 160) : undefined;
		settlement = {
			...(s.diff
				? {
						diff: {
							files: s.diff.files,
							added: s.diff.added,
							deleted: s.diff.deleted,
							...(s.diff.binary ? { binary: s.diff.binary } : {}),
							...(s.diff.touchedFiles?.length ? { touchedFiles: [...s.diff.touchedFiles] } : {}),
							provenance: "observed" as const,
						},
					}
				: wf.worktreeId
					? { diffStatus: "unknown" as const }
					: {}),
			...(s.drift
				? {
						drift: {
							aheadCommits: s.drift.aheadCommits,
							diverged: s.drift.diverged,
							overlappingFiles: [...s.drift.overlappingFiles],
							...(s.drift.summary ? { summary: redactCommandSecrets(s.drift.summary) } : {}),
							provenance: "observed" as const,
						},
					}
				: {}),
			...(runtimeChecks ? { runtimeChecks } : {}),
			...(selfReportedChecks ? { selfReportedChecks } : {}),
			...(evaluation ? { evaluation } : {}),
		};
	}

	const output = includeStructured
		? buildWorkflowJsonOutput(wf, {
				projectRoot: options.projectRoot,
				membersRoot: options.membersRoot,
				includeDeliverableBodies: options.includeDeliverableBodies,
			})
		: undefined;

	const name = redactShort(wf.name, 80);
	return {
		id: wf.id,
		...(name ? { name } : {}),
		status: wf.status,
		owner: wf.owner,
		ownerDepartment: wf.ownerDepartment,
		...(wf.parentWfId ? { parentWfId: wf.parentWfId } : {}),
		round: wf.round,
		reworkCount: wf.reworkCount,
		hasWorktree: Boolean(wf.worktreeId),
		...(wf.baseSync
			? {
					baseSync: {
						branch: redactCommandSecrets(wf.baseSync.branch),
						commit: redactCommandSecrets(wf.baseSync.commit),
						at: wf.baseSync.at,
						afterRound: wf.baseSync.afterRound,
						...(wf.baseSync.conflictPending === true ? { conflictPending: true } : {}),
						...(wf.baseSync.conflicting?.length
							? { conflicting: wf.baseSync.conflicting.map((f) => redactCommandSecrets(f)) }
							: {}),
						checksStale: isWorkflowVerificationStaleAfterSync(wf),
					},
				}
			: {}),
		contributors: [...wf.contributors],
		createdAt: wf.createdAt,
		roundStartedAt: wf.roundStartedAt,
		updatedAt: wf.updatedAt,
		idleMs: Math.max(0, options.now - wf.updatedAt),
		entryNodes: [...wf.entryNodes],
		outputNodes: [...wf.outputNodes],
		nodes,
		...(notes ? { notes } : {}),
		...(output ? { output } : {}),
		...(settlement ? { settlement } : {}),
	};
}

export const WF_DEFINITION_REFUSED_PREFIX = "Refused: ";

const REDACTED_MARKER_RE = /\[REDACTED(?:_PEM_KEY)?\]/;

const ARCHIVED_MISSING_NODE_FIELDS = [
	"goal",
	"files",
	"writeScope",
	"context",
	"isolate",
	"contextMode",
	"independent",
	"pipe",
	"integration",
] as const;

export interface GetWfDefinitionNode {
	target?: string;
	goal?: string;
	title?: string;
	files?: string[];
	writeScope?: string[];
	readOnly?: boolean;
	context?: string;
	isolate?: boolean;
	contextMode?: string;
	independent?: boolean;
	pipe?: string;
	run?: string[];
	integration?: string;
}

export interface GetWfDefinitionPayload {
	name?: string;
	nodes: Record<string, GetWfDefinitionNode>;
	edges?: string[];
	output?: string | string[];
}

export interface GetWfDefinitionSnapshot {
	schemaVersion: 1;
	wfId: string;
	source: "live" | "archived";
	/** `true` when every `create_wf` definition field is present; `false` for archived topology skeletons or legacy records. */
	complete: boolean;
	/** Fields not retained on archived records (never fabricated). */
	missingFields?: string[];
	/** `true` when any command/text field contains M13 redaction placeholders (`[REDACTED]`); review before re-submitting to `create_wf`. */
	containsRedactedValues?: boolean;
	note?: string;
	definition: GetWfDefinitionPayload;
}

function formatWriteScopeShorthand(entries: readonly WriteScopeEntry[] | undefined): string[] | undefined {
	if (!entries || entries.length === 0) return undefined;
	const out: string[] = [];
	for (const entry of entries) {
		if (typeof entry === "string") {
			if (entry.trim()) out.push(entry.trim());
			continue;
		}
		const syms = entry.symbols?.length ? `#${entry.symbols.join(",")}` : "";
		if (entry.dir) {
			out.push(`${entry.dir.replace(/\/+$/, "")}/`);
		} else if (entry.file) {
			out.push(`file:${entry.file}${syms}`);
		} else if (entry.path) {
			out.push(`${entry.path}${syms}`);
		}
	}
	return out.length > 0 ? out : undefined;
}

function formatEdgeArrowDsl(edge: Pick<GraphEdge, "from" | "to" | "when" | "max" | "pipe" | "ref">): string {
	const fromPart = edge.ref ? `${edge.from}#${edge.ref}` : edge.from;
	const mods: string[] = [edge.when];
	if (edge.max !== undefined) mods.push(`max=${edge.max}`);
	if (edge.pipe && edge.pipe !== "summary") mods.push(`pipe=${edge.pipe}`);
	return `${fromPart} -> ${edge.to} (${mods.join(", ")})`;
}

function payloadHasRedactedMarker(payload: GetWfDefinitionPayload): boolean {
	if (payload.name && REDACTED_MARKER_RE.test(payload.name)) return true;
	for (const node of Object.values(payload.nodes)) {
		if (node.goal && REDACTED_MARKER_RE.test(node.goal)) return true;
		if (node.title && REDACTED_MARKER_RE.test(node.title)) return true;
		if (node.context && REDACTED_MARKER_RE.test(node.context)) return true;
		if (node.run?.some((cmd) => REDACTED_MARKER_RE.test(cmd))) return true;
	}
	return false;
}

/**
 * Serialize a live workflow (`workflows.json`) into a clean `create_wf`-compatible definition.
 * Every free-text/command field is M13-redacted and checked for `[REDACTED]` placeholders.
 */
export function serializeLiveWorkflowDefinition(wf: GraphWorkflowRecord): GetWfDefinitionSnapshot {
	const nodes: Record<string, GetWfDefinitionNode> = {};
	for (const id of wf.nodeOrder) {
		const n: GraphNodeRecord | undefined = Object.hasOwn(wf.nodes, id) ? wf.nodes[id] : undefined;
		if (!n) continue;
		if (n.kind === "run") {
			nodes[id] = {
				run: (n.run ?? []).map((cmd) => redactCommandSecrets(cmd)),
				...(n.integration ? { integration: n.integration } : {}),
			};
			continue;
		}
		const writeScope = formatWriteScopeShorthand(n.writeScope);
		nodes[id] = {
			...(n.target ? { target: n.target } : {}),
			...(n.goal !== undefined ? { goal: redactCommandSecrets(n.goal) } : {}),
			...(n.title ? { title: redactCommandSecrets(n.title) } : {}),
			...(n.files?.length ? { files: [...n.files] } : {}),
			...(writeScope?.length ? { writeScope } : {}),
			...(n.readOnly === true ? { readOnly: true } : {}),
			...(n.context ? { context: redactCommandSecrets(n.context) } : {}),
			...(n.isolate !== undefined ? { isolate: n.isolate } : {}),
			...(n.contextMode ? { contextMode: n.contextMode } : {}),
			...(n.independent === true ? { independent: true } : {}),
			...(n.pipe && n.pipe !== "summary" ? { pipe: n.pipe } : {}),
		};
	}

	const edges = wf.edges.map((e) => formatEdgeArrowDsl(e));
	const output =
		wf.outputNodes.length === 1 ? wf.outputNodes[0] : wf.outputNodes.length > 1 ? [...wf.outputNodes] : undefined;
	const definition: GetWfDefinitionPayload = {
		...(wf.name ? { name: redactCommandSecrets(wf.name) } : {}),
		nodes,
		...(edges.length > 0 ? { edges } : {}),
		...(output !== undefined ? { output } : {}),
	};
	const containsRedactedValues = payloadHasRedactedMarker(definition);
	return {
		schemaVersion: 1,
		wfId: wf.id,
		source: "live",
		complete: true,
		...(containsRedactedValues ? { containsRedactedValues: true } : {}),
		definition,
	};
}

/**
 * Serialize an archived workflow (`workflow-history.jsonl`) honestly as a partial topology skeleton
 * (never fabricating omitted fields or bypassing M13 redaction).
 */
export function serializeArchivedWorkflowDefinition(hist: GraphWorkflowHistoryRecord): GetWfDefinitionSnapshot {
	if (!hist.topology) {
		const definition: GetWfDefinitionPayload = {
			...(hist.name ? { name: redactCommandSecrets(hist.name) } : {}),
			nodes: {},
		};
		const containsRedactedValues = payloadHasRedactedMarker(definition);
		return {
			schemaVersion: 1,
			wfId: hist.id,
			source: "archived",
			complete: false,
			missingFields: ["nodes", "edges", "output"],
			...(containsRedactedValues ? { containsRedactedValues: true } : {}),
			note: "Archived workflow predates topology snapshots; no static definition was retained.",
			definition,
		};
	}

	const nodes: Record<string, GetWfDefinitionNode> = {};
	for (const [id, n] of Object.entries(hist.topology.nodes)) {
		if (!Object.hasOwn(hist.topology.nodes, id) || !n) continue;
		if (n.run?.length) {
			nodes[id] = {
				run: n.run.map((cmd) => redactCommandSecrets(cmd)),
			};
		} else {
			nodes[id] = {
				...(n.target ? { target: n.target } : {}),
				...(n.title ? { title: redactCommandSecrets(n.title) } : {}),
				...(n.readOnly === true ? { readOnly: true } : {}),
			};
		}
	}
	const edges = hist.topology.edges.map((e) => formatEdgeArrowDsl(e));
	const outputNodes = hist.topology.outputNodes;
	const output = outputNodes.length === 1 ? outputNodes[0] : outputNodes.length > 1 ? [...outputNodes] : undefined;
	const definition: GetWfDefinitionPayload = {
		...(hist.name ? { name: redactCommandSecrets(hist.name) } : {}),
		nodes,
		...(edges.length > 0 ? { edges } : {}),
		...(output !== undefined ? { output } : {}),
	};
	const containsRedactedValues = payloadHasRedactedMarker(definition);
	return {
		schemaVersion: 1,
		wfId: hist.id,
		source: "archived",
		complete: false,
		missingFields: [...ARCHIVED_MISSING_NODE_FIELDS],
		...(containsRedactedValues ? { containsRedactedValues: true } : {}),
		note: "Archived workflows retain topology skeleton only (target/title/readOnly/run, edges, output); supply missing fields before calling create_wf.",
		definition,
	};
}

export function serializeArchivedWorkflowForJson(
	hist: GraphWorkflowHistoryRecord,
	options: { now: number; projectRoot?: string },
): GetWfJsonWorkflow {
	const name = redactShort(hist.name, 80);
	const reason = redactShort(hist.reason, 240);
	return {
		id: hist.id,
		...(name ? { name } : {}),
		status: hist.status,
		archived: true,
		owner: hist.owner,
		ownerDepartment: hist.ownerDepartment,
		...(hist.parentWfId ? { parentWfId: hist.parentWfId } : {}),
		round: hist.round,
		reworkCount: hist.reworkCount,
		hasWorktree: Boolean(hist.worktreeId),
		contributors: [...hist.contributors],
		createdAt: hist.createdAt,
		updatedAt: hist.finishedAt,
		idleMs: Math.max(0, options.now - hist.finishedAt),
		entryNodes: hist.topology?.entryNodes ? [...hist.topology.entryNodes] : [],
		outputNodes: hist.topology?.outputNodes ? [...hist.topology.outputNodes] : [],
		nodes: hist.nodeSummary.map((n) => {
			const outSummary = redactShort(n.outputSummary, 240);
			const outPath = relOutputPath(n.outputPath, options.projectRoot);
			const topoNode = hist.topology?.nodes[n.id];
			return {
				id: n.id,
				kind: n.kind,
				state: n.state,
				...(topoNode?.target ? { target: topoNode.target } : {}),
				...(n.assignedMember ? { assignedMember: n.assignedMember } : {}),
				readOnly: n.kind === "run" ? true : Boolean(topoNode?.readOnly),
				...(n.verdict ? { verdict: n.verdict } : {}),
				...(n.taskId ? { taskId: n.taskId } : {}),
				...(outSummary ? { outputSummary: outSummary } : {}),
				...(outPath ? { outputPath: outPath } : {}),
				activations: n.activations,
				updatedAt: hist.finishedAt,
			};
		}),
		...(reason ? { reason } : {}),
	};
}
