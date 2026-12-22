/**
 * Shared structured JSON snapshot schema & M13-redacted builders for `get_wf({ format: "json" })`.
 *
 * Strictly strip-types safe (zero heavy dependencies; relative value imports keep the `.ts` suffix)
 * so both host-side Boss/Manager queries (`src/workflow/graph-engine.ts`) and disk-side Member/Manager
 * queries (`src/rack/member-tasks.ts`) emit the exact same stable, hierarchical-visibility-scoped schema
 * for codemode (`tools.getWf({ format: "json" })`) filtering and aggregation.
 */

import { isAbsolute, relative } from "node:path";
import type { GraphNodeRecord, GraphWorkflowHistoryRecord, GraphWorkflowRecord } from "./graph-model.ts";
import { clipText, redactCommandSecrets } from "./report.ts";
import type { SettlementWorkflowInput } from "./settlement-summary.ts";
import { isTrustworthyVerificationCommand } from "./verification.ts";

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
	activations: number;
	updatedAt: number;
}

export interface GetWfJsonSettlement {
	diff?: { files: number; added: number; deleted: number; binary?: number; touchedFiles?: string[] };
	drift?: { aheadCommits: number; diverged: boolean; overlappingFiles: string[]; summary?: string };
	runtimeChecks?: { passed: number; failed: number; stale: number };
	selfReportedChecks?: string;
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

function relOutputPath(path: string | undefined, projectRoot: string | undefined): string | undefined {
	if (!path?.trim()) return undefined;
	const clean = path.trim();
	return projectRoot && isAbsolute(clean) ? relative(projectRoot, clean) : clean;
}

function summarizeRuntimeChecks(input: SettlementWorkflowInput): GetWfJsonSettlement["runtimeChecks"] {
	let passed = 0;
	let failed = 0;
	let stale = 0;
	const coveredRunCmds = new Set<string>();
	for (const id of input.wf.nodeOrder) {
		const n = Object.hasOwn(input.wf.nodes, id) ? input.wf.nodes[id] : undefined;
		if (!n || n.kind !== "run" || !n.gateResults?.length) continue;
		for (const r of n.gateResults) {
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
	return { passed, failed, stale };
}

export function serializeLiveWorkflowForJson(
	wf: GraphWorkflowRecord,
	options: {
		now: number;
		projectRoot?: string;
		includeNotesFor?: { actor: string; isOwner: boolean };
		settlementInput?: SettlementWorkflowInput;
	},
): GetWfJsonWorkflow {
	const nodes: GetWfJsonNode[] = [];
	for (const id of wf.nodeOrder) {
		const n: GraphNodeRecord | undefined = Object.hasOwn(wf.nodes, id) ? wf.nodes[id] : undefined;
		if (!n) continue;
		const outSummary = redactShort(n.outputSummary, 240);
		const blockReason = redactShort(n.blockReason, 240);
		const outPath = relOutputPath(n.outputPath, options.projectRoot);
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
						},
					}
				: {}),
			...(s.drift
				? {
						drift: {
							aheadCommits: s.drift.aheadCommits,
							diverged: s.drift.diverged,
							overlappingFiles: [...s.drift.overlappingFiles],
							...(s.drift.summary ? { summary: redactCommandSecrets(s.drift.summary) } : {}),
						},
					}
				: {}),
			...(runtimeChecks ? { runtimeChecks } : {}),
			...(selfReportedChecks ? { selfReportedChecks } : {}),
		};
	}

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
		contributors: [...wf.contributors],
		createdAt: wf.createdAt,
		roundStartedAt: wf.roundStartedAt,
		updatedAt: wf.updatedAt,
		idleMs: Math.max(0, options.now - wf.updatedAt),
		entryNodes: [...wf.entryNodes],
		outputNodes: [...wf.outputNodes],
		nodes,
		...(notes ? { notes } : {}),
		...(settlement ? { settlement } : {}),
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
			return {
				id: n.id,
				kind: n.kind,
				state: n.state,
				...(n.assignedMember ? { assignedMember: n.assignedMember } : {}),
				readOnly: n.kind === "run" ? true : Boolean(hist.topology?.nodes[n.id]?.readOnly),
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
