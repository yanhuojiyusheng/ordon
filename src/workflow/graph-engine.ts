/**
 * Universal Live-DAG Workflow Execution Engine.
 *
 * Orchestrates domain-agnostic `work`, `gate` (0-token frozen-worktree shell checks), and `eval`
 * (read-only pass/fail evaluation) nodes across Individual members, homogeneous Pools, and
 * Departments (recursive sub-layers), with:
 * - Automatic upstream output piping (`pipe: "summary" | "full" | "none"`)
 * - Conditional routing (`when: "always" | "pass" | "fail"`)
 * - Bounded `onFail.rework` loops with rework affinity to the original member & worktree
 * - Silent intermediate handoffs & default per-wave join/barrier wake-up
 * - Consolidated `[WORKFLOW READY]` / `[WORKFLOW BLOCKED]` decision cards
 * - Live graph expansion (`add`) with optional auto-closing of consumed read-only sources
 * - Durable persistence (`workflows.json`) + automatic archival (`logs/workflow-history.jsonl`)
 * - Zero auto-merge into main branches (explicit owner `finish_task({ merge: true })` required)
 */

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { appendCrashLog } from "../project/crash-log.js";
import type { ContextMode } from "../rack/rack-protocol.js";
import { authorize, checkBossDirectCommandGate, locate } from "../team/authz.js";
import { departmentBy } from "../team/department.js";
import { resolvePoolInScope } from "../team/pool.js";
import { findMember } from "../team/team.js";
import type { Member, Team } from "../team/types.js";
import type { WorkflowToolParams } from "../tools/workflow-schema.js";
import type { AcceptanceCheckResult } from "./acceptance.js";
import { resolveTaskDeliveryWorktree } from "./acceptance-pipeline.js";
import {
	type AcceptanceRunner,
	computeIntegrationDrift,
	runIntegrationCandidateChecks,
} from "./acceptance-runner.js";
import type { WriteScopeEntry } from "./brief.js";
import { type DeliverableVerdict, resolveReviewVerdict } from "./deliverable.js";
import {
	compileAndValidateWorkflowNodes,
	findLoopResetNodes,
	isSettledWorkflowNodeState,
	type WorkflowEdge,
	type WorkflowHistoryRecord,
	type WorkflowNodeRecord,
	type WorkflowRecord,
} from "./graph-types.js";
import { appendWorkflowHistory, mutateWorkflowLedger, readWorkflowLedger } from "./graph-store.js";
import { clipText, redactCommandSecrets } from "./report.js";
import type { ReceiptDelivery, ReceiptMeta } from "./runtime-delivery.js";
import type {
	AssignedTaskRecord,
	FinishTaskResult,
	ReworkTaskResult,
	RuntimeHost,
	TalkResult,
} from "./runtime-types.js";
import { readTaskHistory, type TaskHistoryRecord } from "./task-history.js";
import { formatDeliverWorktreeDiffDetailed, isDepartmentWorktree } from "./worktree.js";

const MAX_UPSTREAM_SUMMARY_CHARS = 400;
const MAX_UPSTREAM_FULL_CHARS = 4_000;
const MAX_WORKFLOW_NAME_CHARS = 48;

export interface WorkflowActionResult {
	ok: boolean;
	workflowId?: string;
	action: WorkflowToolParams["action"];
	message: string;
}

export interface WorkflowEngineHooks {
	readonly acceptanceRunner: AcceptanceRunner;
	dispatchWorkflowTask(options: {
		actor: string;
		target: string;
		goal: string;
		title?: string;
		context?: string;
		files?: string[];
		writeScope?: WriteScopeEntry[];
		readOnly?: boolean;
		isolate?: boolean;
		contextMode?: ContextMode;
		independent?: boolean;
		parentTaskId?: string;
		workflowId: string;
		workflowNodeId: string;
		workflowNodeKind: "work" | "eval";
		excludeTargets?: string[];
		skipLegacyAcceptance: true;
	}): Promise<TalkResult>;
	reworkTask(
		from: string,
		taskId: string,
		text: string,
		options?: { automated?: boolean },
	): Promise<ReworkTaskResult>;
	finishTask(
		actor: string,
		taskId: string,
		outcome: "done" | "cancelled",
		options?: { summary?: string; merge?: boolean },
	): Promise<FinishTaskResult>;
	announceToBoss(text: string, urgent: boolean, meta?: ReceiptMeta): boolean;
	deliverReceipt(route: string, text: string, meta?: ReceiptMeta): ReceiptDelivery;
	onChange(): void;
}

export interface WorkflowDeliveryInput {
	taskId: string;
	workflowId: string;
	workflowNodeId: string;
	sender: Member;
	senderLabel: string;
	deliverableVersion: number;
	summary: string;
	body: string;
	deliverablePath?: string;
	explicitVerdict?: DeliverableVerdict;
}

export interface WorkflowDeliveryOutcome {
	suppressDefaultReceipt: boolean;
}

interface PendingDispatch {
	workflowId: string;
	nodeId: string;
}

function makeWorkflowId(): string {
	return `wf-${randomBytes(4).toString("hex")}`;
}

function resolveActorScope(
	team: Team,
	actor: string,
): { ok: true; owner: string; ownerDepartment: string } | { ok: false; message: string } {
	if (actor === "boss") {
		return { ok: true, owner: "boss", ownerDepartment: "" };
	}
	const loc = locate(team, actor);
	if (!loc) {
		return { ok: false, message: `Refused: actor "${actor}" is not on the team roster.` };
	}
	const verdict = authorize(team, {
		from: actor,
		action: "workflow",
		department: loc.department ?? "",
	});
	if (!verdict.ok) {
		return { ok: false, message: verdict.reason ?? "workflow action refused" };
	}
	return { ok: true, owner: loc.name, ownerDepartment: loc.department ?? "" };
}

function resolveTargetInScope(
	team: Team,
	actor: string,
	ownerDepartment: string,
	rawTarget: string,
):
	| { ok: true; canonical: string; isPool: boolean; readOnlyRole: boolean }
	| { ok: false; message: string } {
	const trimmed = rawTarget.trim();
	if (!trimmed) {
		return { ok: false, message: "Workflow node target must be non-empty." };
	}
	const pool = resolvePoolInScope(team, trimmed, ownerDepartment);
	if (pool) {
		return { ok: true, canonical: pool.name, isPool: true, readOnlyRole: pool.role === "reviewer" };
	}
	const member = findMember(team, trimmed);
	if (!member) {
		return {
			ok: false,
			message: `Workflow target "${trimmed}" not found (must be an in-scope member, sub-department manager, or pool).`,
		};
	}
	const auth = authorize(team, { from: actor, action: "create_task", target: member.name });
	if (!auth.ok) {
		return { ok: false, message: auth.reason ?? `Cannot target "${trimmed}" from ${actor}.` };
	}
	if (actor === "boss") {
		const gateReason = checkBossDirectCommandGate(team, member.name, "create_task");
		if (gateReason) {
			return { ok: false, message: gateReason };
		}
	}
	return {
		ok: true,
		canonical: member.name,
		isPool: false,
		readOnlyRole: member.role === "reviewer" || member.role === "explorer",
	};
}

function lookupExternalTask(
	host: RuntimeHost,
	taskId: string,
	historyCache?: Map<string, TaskHistoryRecord>,
): { live?: AssignedTaskRecord; history?: TaskHistoryRecord } {
	const live = host.assignedTasks.get(taskId);
	if (live) return { live };
	if (historyCache) {
		const cached = historyCache.get(taskId);
		return cached ? { history: cached } : {};
	}
	const history = readTaskHistory(host.paths);
	for (let i = history.length - 1; i >= 0; i -= 1) {
		const item = history[i];
		if (item && item.taskId === taskId) return { history: item };
	}
	return {};
}

function buildHistoryMap(host: RuntimeHost): Map<string, TaskHistoryRecord> {
	const map = new Map<string, TaskHistoryRecord>();
	for (const rec of readTaskHistory(host.paths)) {
		map.set(rec.taskId, rec);
	}
	return map;
}

type EdgeStatus = "satisfied" | "waiting" | "impossible" | "blocked";

function evaluateEdge(
	host: RuntimeHost,
	wf: WorkflowRecord,
	edge: WorkflowEdge,
	historyMap: Map<string, TaskHistoryRecord>,
): EdgeStatus {
	const up = wf.nodes[edge.from];
	if (up) {
		if (up.state === "cancelled" || up.state === "blocked") return "blocked";
		if (up.state === "skipped") return "impossible";

		if (up.kind === "gate" || up.kind === "eval") {
			if (up.state === "passed") {
				if (edge.when === "fail") return "impossible";
				return "satisfied";
			}
			if (up.state === "failed") {
				if (edge.when === "pass") return "impossible";
				return "satisfied";
			}
			return "waiting";
		}

		// up.kind === "work"
		let conditionMet = false;
		switch (edge.condition) {
			case "delivered":
				conditionMet =
					up.state === "pending_review" ||
					up.state === "ready" ||
					up.state === "passed" ||
					up.state === "merged";
				break;
			case "passed":
				conditionMet = up.state === "ready" || up.state === "passed" || up.state === "merged";
				break;
			case "accepted":
				conditionMet = up.state === "passed" || up.state === "merged";
				break;
			case "merged":
				conditionMet = up.state === "merged" || (up.readOnly === true && up.state === "passed");
				break;
		}
		if (!conditionMet) return "waiting";
		if (edge.when === "pass" && up.verdict === "fail") return "impossible";
		if (edge.when === "fail" && up.verdict !== "fail") return "impossible";
		return "satisfied";
	}

	// External task reference
	const ext = lookupExternalTask(host, edge.from, historyMap);
	if (ext.live) {
		const rec = ext.live;
		if (edge.condition === "delivered" || edge.condition === "passed") {
			if (rec.state === "pending_review" && rec.reportedDone === true) {
				if (edge.when === "pass" && rec.deliverableVerdict === "fail") return "impossible";
				if (edge.when === "fail" && rec.deliverableVerdict !== "fail") return "impossible";
				return "satisfied";
			}
		}
		return "waiting";
	}
	if (ext.history) {
		const h = ext.history;
		if (h.outcome === "cancelled") return "blocked";
		if (edge.condition === "merged") {
			if (h.droppedUnmergedAt !== undefined) return "blocked";
			if (h.mergedAt === undefined && h.worktreeBranch) return "blocked";
		}
		return "satisfied";
	}
	return "blocked";
}

function hasPostDeliveryDownstream(wf: WorkflowRecord, workNodeId: string): boolean {
	for (const node of Object.values(wf.nodes)) {
		if (node.id === workNodeId) continue;
		if (node.state === "cancelled" || node.state === "skipped") continue;
		if (node.subject === workNodeId) return true;
		if (node.after.some((e) => e.from === workNodeId && e.condition === "delivered")) return true;
	}
	return false;
}

function hasFailBranchDownstream(wf: WorkflowRecord, nodeId: string): boolean {
	for (const node of Object.values(wf.nodes)) {
		if (node.id === nodeId) continue;
		if (node.state === "cancelled" || node.state === "skipped") continue;
		if (node.after.some((e) => e.from === nodeId && (e.when === "fail" || e.when === "always"))) {
			return true;
		}
	}
	return false;
}

function isSubjectValidationComplete(wf: WorkflowRecord, workNodeId: string): boolean {
	const validators = Object.values(wf.nodes).filter(
		(n) => n.subject === workNodeId && (n.kind === "gate" || n.kind === "eval"),
	);
	if (validators.length === 0) return true;
	return validators.every((v) => v.state === "passed" || v.state === "skipped");
}

function isWaveInFlight(wf: WorkflowRecord, waveId: number): boolean {
	for (const node of Object.values(wf.nodes)) {
		if (node.waveId !== waveId) continue;
		if (node.state === "waiting" || node.state === "running") return true;
		if (node.kind === "work" && node.state === "pending_review") {
			if (!isSubjectValidationComplete(wf, node.id)) return true;
			// Still in flight if a downstream node in the same wave depends on this work node's delivery.
			const sameWaveDeliveryConsumer = Object.values(wf.nodes).some(
				(other) =>
					other.waveId === waveId &&
					other.id !== node.id &&
					(other.state === "waiting" || other.state === "running") &&
					other.after.some((e) => e.from === node.id && e.condition === "delivered"),
			);
			if (sameWaveDeliveryConsumer) return true;
		}
	}
	return false;
}

function resolveUpstreamAbsolutePath(host: RuntimeHost, rawPath: string | undefined): string | undefined {
	if (!rawPath?.trim()) return undefined;
	return isAbsolute(rawPath) ? rawPath : resolve(host.paths.projectRoot, rawPath);
}

function buildUpstreamPipeBlock(
	host: RuntimeHost,
	wf: WorkflowRecord,
	node: WorkflowNodeRecord,
	historyMap: Map<string, TaskHistoryRecord>,
): string | undefined {
	if (node.pipe === "none" || node.after.length === 0) return undefined;
	const entries: string[] = [];
	const seenFrom = new Set<string>();

	for (const edge of node.after) {
		const key = `${edge.from}#${edge.ref ?? ""}`;
		if (seenFrom.has(key)) continue;
		seenFrom.add(key);

		const upNode = wf.nodes[edge.from];
		let label = edge.from;
		let verdictText = "";
		let summaryText = "";
		let absPath: string | undefined;

		if (upNode) {
			const who = upNode.assignedMember ? host.codenameOf(upNode.assignedMember) : upNode.target;
			label = `${upNode.id} (${upNode.kind}${who ? ` · ${who}` : ""}${upNode.taskId ? ` · ${upNode.taskId}` : ""})`;
			if (upNode.verdict) verdictText = ` · verdict=${upNode.verdict}`;
			summaryText = upNode.outputSummary?.trim() ?? "";
			absPath = resolveUpstreamAbsolutePath(host, upNode.outputPath);
			if (!absPath && upNode.taskId) {
				const live = host.assignedTasks.get(upNode.taskId);
				absPath = resolveUpstreamAbsolutePath(host, live?.deliverablePath ?? live?.reportPath);
			}
		} else {
			const ext = lookupExternalTask(host, edge.from, historyMap);
			if (ext.live) {
				label = `${ext.live.taskId} (${host.codenameOf(ext.live.target)})`;
				if (ext.live.deliverableVerdict) verdictText = ` · verdict=${ext.live.deliverableVerdict}`;
				summaryText = ext.live.lastReportText?.trim() ?? "";
				absPath = resolveUpstreamAbsolutePath(host, ext.live.deliverablePath ?? ext.live.reportPath);
			} else if (ext.history) {
				label = `${ext.history.taskId} (${ext.history.targetLabel})`;
				summaryText = ext.history.summary?.trim() ?? "";
				absPath = resolveUpstreamAbsolutePath(host, ext.history.deliverablePath ?? ext.history.reportPath);
			}
		}

		const refTag = edge.ref ? ` · ref #${edge.ref}` : "";
		const lines = [`- ${label}${verdictText}${refTag}`];

		if (node.pipe === "full" && absPath && existsSync(absPath)) {
			try {
				const raw = redactCommandSecrets(readFileSync(absPath, "utf8").trim());
				if (raw) {
					lines.push(`  output:\n${clipText(raw, MAX_UPSTREAM_FULL_CHARS, "\n… [truncated]")}`);
				}
			} catch {
				if (summaryText) lines.push(`  summary: ${clipText(redactCommandSecrets(summaryText), MAX_UPSTREAM_SUMMARY_CHARS, "…")}`);
			}
		} else if (summaryText) {
			lines.push(`  summary: ${clipText(redactCommandSecrets(summaryText), MAX_UPSTREAM_SUMMARY_CHARS, "…")}`);
		}
		if (absPath) {
			lines.push(`  deliverable: ${absPath}`);
		}
		entries.push(lines.join("\n"));
	}

	if (entries.length === 0) return undefined;
	return `[UPSTREAM]\n${entries.join("\n")}`;
}

function buildEvalContextAndFiles(
	host: RuntimeHost,
	wf: WorkflowRecord,
	node: WorkflowNodeRecord,
	historyMap: Map<string, TaskHistoryRecord>,
): { context?: string; files: string[]; excludeTargets: string[]; defaultGoal: string } {
	const files = [...(node.files ?? [])];
	const excludeTargets: string[] = [];
	const parts: string[] = [];

	const pipeBlock = buildUpstreamPipeBlock(host, wf, node, historyMap);
	if (pipeBlock) parts.push(pipeBlock);
	if (node.context) parts.push(node.context);

	let subjectLabel = node.subject ?? "";
	if (node.subject) {
		const subNode = wf.nodes[node.subject];
		const subTaskId = subNode?.taskId ?? (subNode ? undefined : node.subject);
		if (subNode?.assignedMember) excludeTargets.push(subNode.assignedMember);
		if (subTaskId) {
			subjectLabel = subNode ? `${subNode.id} (${subTaskId})` : subTaskId;
			const live = host.assignedTasks.get(subTaskId);
			if (live?.target && !live.waitingPool && !excludeTargets.includes(live.target)) {
				excludeTargets.push(live.target);
			}
			const delivery = resolveTaskDeliveryWorktree(host, subTaskId, live?.target ?? subNode?.assignedMember);
			const subDeliverable = resolveUpstreamAbsolutePath(
				host,
				subNode?.outputPath ?? live?.deliverablePath ?? live?.reportPath,
			);
			const subLines = [`[SUBJECT] ${subjectLabel}`];
			if (subNode?.goal || live?.brief?.goal) {
				subLines.push(`Goal: ${clipText(redactCommandSecrets(subNode?.goal ?? live?.brief?.goal ?? ""), 300, "…")}`);
			}
			if (delivery.isolated && delivery.record?.path) {
				subLines.push(`Worktree: ${delivery.record.path} (branch: ${delivery.record.branch})`);
				const diff = formatDeliverWorktreeDiffDetailed(delivery.record);
				if (diff?.text) subLines.push(clipText(redactCommandSecrets(diff.text), 2_400, "\n… [diff truncated]"));
			}
			if (subDeliverable) {
				subLines.push(`Deliverable: ${subDeliverable}`);
				if (!files.includes(subDeliverable)) files.push(subDeliverable);
			}
			parts.push(subLines.join("\n"));
		}
	}

	const defaultGoal = subjectLabel
		? `Evaluate ${subjectLabel} against its task contract and deliverable. Verify correctness and edge cases, then call deliver with verdict: "pass" or "fail" and concise evidence.`
		: `Complete this read-only evaluation and call deliver with verdict: "pass" or "fail" and concise evidence.`;

	return {
		...(parts.length > 0 ? { context: parts.join("\n\n") } : {}),
		files,
		excludeTargets,
		defaultGoal,
	};
}

function formatGateCheckSummary(results: readonly AcceptanceCheckResult[]): string {
	return results
		.map((r) => {
			const icon = r.ok ? "✓" : "✗";
			const sec = (r.durationMs / 1000).toFixed(1);
			const cmd = clipText(redactCommandSecrets(r.command), 56, "…");
			return `${icon} ${cmd} (${sec}s)`;
		})
		.join(" · ");
}

function formatWorkflowReadyCard(host: RuntimeHost, wf: WorkflowRecord, waveId: number): string {
	const waveNodes = wf.nodeOrder
		.map((id) => wf.nodes[id])
		.filter((n): n is WorkflowNodeRecord => Boolean(n && n.waveId === waveId));
	const primaryNodes = waveNodes.filter((n) => !n.inlineGenerated);
	const displayNodes = primaryNodes.length > 0 ? primaryNodes : waveNodes;

	const readyWriteTaskIds: string[] = [];
	const readOnlyPassedNodes: WorkflowNodeRecord[] = [];
	const lines: string[] = [
		`[WORKFLOW READY] ${wf.id}${wf.name ? ` · ${wf.name}` : ""} (wave ${waveId} · ${displayNodes.length}/${displayNodes.length} converged)`,
	];

	for (const node of displayNodes) {
		if (node.state === "skipped") {
			lines.push(`- ${node.id} · skipped (condition not matched)`);
			continue;
		}
		if (node.state === "cancelled") {
			lines.push(`- ${node.id} · cancelled`);
			continue;
		}
		const liveTask = node.taskId ? host.assignedTasks.get(node.taskId) : undefined;
		const who = node.assignedMember
			? host.codenameOf(node.assignedMember)
			: liveTask?.target && !liveTask.waitingPool
				? host.codenameOf(liveTask.target)
				: node.target ?? node.kind;
		const ver = liveTask?.deliverableVersion ? ` · v${liveTask.deliverableVersion}` : "";
		const rw = node.reworkRoundsUsed > 0 ? ` · rework ${node.reworkRoundsUsed}` : "";
		const verdictTag = node.verdict ? ` · ${node.verdict}` : "";
		lines.push(
			`- ${node.id} (${node.taskId ? `${node.taskId} · ` : ""}${who}${ver}${rw}${verdictTag}) [${node.state}]`,
		);

		if (node.kind === "work" && node.state === "ready" && node.taskId) {
			if (!node.readOnly) readyWriteTaskIds.push(node.taskId);
		} else if ((node.kind === "eval" || (node.kind === "work" && node.readOnly)) && (node.state === "passed" || node.state === "failed")) {
			readOnlyPassedNodes.push(node);
		}

		if (node.outputSummary) {
			lines.push(`  Summary: ${clipText(redactCommandSecrets(node.outputSummary), 180, "…")}`);
		}
		if (node.outputPath) {
			const rel = isAbsolute(node.outputPath) ? relative(host.paths.projectRoot, node.outputPath) : node.outputPath;
			lines.push(`  Deliverable: ${rel}`);
		}

		// Attach diff / drift / validators for work nodes.
		if (node.kind === "work" && node.taskId) {
			const wt = host.worktreeOf(node.taskId);
			if (wt && !isDepartmentWorktree(wt)) {
				const diff = formatDeliverWorktreeDiffDetailed(wt);
				if (diff?.stat) {
					lines.push(`  Diff: ${diff.stat.files} file(s) +${diff.stat.added}/-${diff.stat.deleted}`);
				}
				const delivery = resolveTaskDeliveryWorktree(host, node.taskId, node.assignedMember);
				const drift = computeIntegrationDrift({
					worktreePath: wt.path,
					targetDir: delivery.targetDir,
					...(delivery.baseBranch ? { baseBranch: delivery.baseBranch } : {}),
					...(diff?.touchedFiles ? { taskFiles: diff.touchedFiles } : {}),
				});
				if (drift.overlappingFiles.length > 0) {
					lines.push(`  Drift: OVERLAP (${drift.overlappingFiles.slice(0, 4).join(", ")})`);
				} else if (drift.diverged) {
					lines.push(`  Drift: base ahead (${drift.aheadCommits} commit(s), non-overlapping)`);
				} else {
					lines.push("  Drift: none");
				}
			}

			const validators = wf.nodeOrder
				.map((id) => wf.nodes[id])
				.filter((n): n is WorkflowNodeRecord => Boolean(n && n.subject === node.id));
			for (const v of validators) {
				if (v.kind === "gate" && v.gateResults?.length) {
					lines.push(`  Gate (${v.id}): ${formatGateCheckSummary(v.gateResults)}`);
				} else if (v.kind === "eval") {
					const evalWho = v.assignedMember ? host.codenameOf(v.assignedMember) : (v.target ?? "eval");
					const evalSummary = v.outputSummary ? `: ${clipText(redactCommandSecrets(v.outputSummary), 120, "…")}` : "";
					lines.push(`  Eval (${v.id}): ${v.state === "passed" ? "✓" : "✗"} ${evalWho} (${v.verdict ?? v.state}${evalSummary})`);
				}
			}
		} else if (node.kind === "gate" && node.gateResults?.length) {
			lines.push(`  Gate: ${formatGateCheckSummary(node.gateResults)}`);
		}
	}

	if (readyWriteTaskIds.length === 1) {
		const tid = readyWriteTaskIds[0]!;
		const hasWt = Boolean(host.worktreeOf(tid) && !isDepartmentWorktree(host.worktreeOf(tid)!));
		lines.push(
			hasWt
				? `[next] finish_task({ taskId: "${tid}", merge: true }) | rework_task`
				: `[next] finish_task({ taskId: "${tid}" }) | rework_task`,
		);
	} else if (readyWriteTaskIds.length > 1) {
		lines.push(
			`[next] finish_task({ taskIds: ${JSON.stringify(readyWriteTaskIds)}, merge: true })`,
		);
	} else if (readOnlyPassedNodes.length > 0) {
		lines.push(
			`[next] workflow({ action: "add", workflowId: "${wf.id}", nodes: [...] }) to expand next wave, or finish remaining tasks`,
		);
	}

	return lines.join("\n");
}

function formatWorkflowBlockedCard(
	host: RuntimeHost,
	wf: WorkflowRecord,
	blockedNode: WorkflowNodeRecord,
	reason: string,
): string {
	const lines: string[] = [
		`[WORKFLOW BLOCKED] ${wf.id}${wf.name ? ` · ${wf.name}` : ""} · node "${blockedNode.id}" (${blockedNode.kind})`,
	];
	if (blockedNode.subject) {
		const sub = wf.nodes[blockedNode.subject];
		const subTask = sub?.taskId ?? blockedNode.subject;
		const subWho = sub?.assignedMember ? host.codenameOf(sub.assignedMember) : sub?.target;
		lines.push(`Subject: ${blockedNode.subject} (${subTask}${subWho ? ` · ${subWho}` : ""})`);
	} else if (blockedNode.taskId) {
		const who = blockedNode.assignedMember ? host.codenameOf(blockedNode.assignedMember) : blockedNode.target;
		lines.push(`Task: ${blockedNode.taskId}${who ? ` · ${who}` : ""}`);
	}
	if (blockedNode.onFail) {
		const reworkNode = wf.nodes[blockedNode.onFail.rework];
		const used = reworkNode?.reworkRoundsUsed ?? 0;
		lines.push(`Auto-rework: ${used}/${blockedNode.onFail.maxRounds} rounds exhausted`);
	}
	lines.push(`Reason: ${clipText(redactCommandSecrets(reason), 500, "…")}`);
	if (blockedNode.gateResults?.length) {
		lines.push(`Gate: ${formatGateCheckSummary(blockedNode.gateResults)}`);
		const failed = blockedNode.gateResults.find((r) => !r.ok);
		if (failed?.errorSnippet) {
			lines.push(`Error: ${clipText(redactCommandSecrets(failed.errorSnippet), 320, "…")}`);
		}
	}
	lines.push(
		`[next] workflow({ action: "retry", workflowId: "${wf.id}", nodeIds: ["${blockedNode.id}"], resetRounds: true }) | rework_task | workflow({ action: "cancel", workflowId: "${wf.id}" })`,
	);
	return lines.join("\n");
}

function notifyWorkflowOwner(
	host: RuntimeHost,
	hooks: Pick<WorkflowEngineHooks, "announceToBoss" | "deliverReceipt">,
	wf: WorkflowRecord,
	text: string,
	options: { urgent: boolean; eventType: "delivery" | "blocker"; taskId?: string },
): void {
	if (wf.owner === "boss") {
		hooks.announceToBoss(text, options.urgent, {
			...(options.taskId ? { taskId: options.taskId } : {}),
			settlesTask: true,
			deferrable: !options.urgent,
			eventType: options.eventType,
		});
		return;
	}
	// Resolve current sitting manager of ownerDepartment if owner changed.
	let route = wf.owner;
	if (wf.ownerDepartment) {
		const deptRec = departmentBy(host.team, wf.ownerDepartment);
		if (deptRec?.manager && host.team.members[deptRec.manager] && !host.stoppingMembers.has(deptRec.manager)) {
			route = deptRec.manager;
		}
	}
	hooks.deliverReceipt(route, text, {
		...(options.taskId ? { taskId: options.taskId } : {}),
		department: wf.ownerDepartment || undefined,
		urgent: options.urgent,
		settlesTask: true,
		deferrable: !options.urgent,
		eventType: options.eventType,
	});
}

function archiveWorkflow(
	host: RuntimeHost,
	wf: WorkflowRecord,
	status: "completed" | "cancelled",
	reason?: string,
): void {
	const now = Date.now();
	const history: WorkflowHistoryRecord = {
		version: 1,
		id: wf.id,
		...(wf.name ? { name: wf.name } : {}),
		owner: wf.owner,
		ownerDepartment: wf.ownerDepartment,
		...(wf.parentTaskId ? { parentTaskId: wf.parentTaskId } : {}),
		status,
		nodeCount: wf.nodeOrder.length,
		waveCount: wf.waveSeq,
		createdAt: wf.createdAt,
		finishedAt: now,
		...(reason ? { reason } : {}),
		nodeSummary: wf.nodeOrder
			.map((id) => wf.nodes[id])
			.filter((n): n is WorkflowNodeRecord => Boolean(n))
			.map((n) => ({
				id: n.id,
				kind: n.kind,
				state: n.state,
				...(n.taskId ? { taskId: n.taskId } : {}),
				...(n.verdict ? { verdict: n.verdict } : {}),
				reworkRoundsUsed: n.reworkRoundsUsed,
			})),
	};
	appendWorkflowHistory(host.paths, history);
	mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		if (ledger.workflows[wf.id]) {
			delete ledger.workflows[wf.id];
			markDirty();
		}
	});
}

/**
 * Synchronously advance waiting nodes inside `wf` (in-memory during a `mutateWorkflowLedger` callback):
 * - Marks nodes whose edges became `"impossible"` as `"skipped"` (and cascades).
 * - Marks nodes whose edges became `"blocked"` as `"blocked"` (and records alert).
 * - Promotes `work` nodes whose validators all passed from `"pending_review"` to `"ready"`.
 * - Collects newly runnable nodes (all `after` edges `"satisfied"`) to be dispatched outside the lock.
 */
function advanceWorkflowInLock(
	host: RuntimeHost,
	wf: WorkflowRecord,
	historyMap: Map<string, TaskHistoryRecord>,
	now: number,
): {
	dirty: boolean;
	toDispatch: PendingDispatch[];
	newlyBlocked: Array<{ nodeId: string; reason: string }>;
	convergedWaves: number[];
} {
	let dirty = false;
	const toDispatch: PendingDispatch[] = [];
	const newlyBlocked: Array<{ nodeId: string; reason: string }> = [];

	// Iterate to a fixed point so cascading skips/readiness settle in one pass.
	let changed = true;
	while (changed) {
		changed = false;

		// 1. Promote work nodes whose post-delivery validators all completed.
		for (const id of wf.nodeOrder) {
			const node = wf.nodes[id];
			if (!node || node.kind !== "work" || node.state !== "pending_review") continue;
			if (isSubjectValidationComplete(wf, node.id)) {
				const anyValidator = Object.values(wf.nodes).some(
					(v) => v.subject === node.id && (v.kind === "gate" || v.kind === "eval"),
				);
				if (anyValidator) {
					node.state = node.readOnly ? "passed" : "ready";
					node.updatedAt = now;
					dirty = true;
					changed = true;
				}
			}
		}

		// 2. Evaluate waiting nodes.
		for (const id of wf.nodeOrder) {
			const node = wf.nodes[id];
			if (!node || node.state !== "waiting") continue;

			if (node.after.length === 0) {
				node.state = "running";
				node.updatedAt = now;
				toDispatch.push({ workflowId: wf.id, nodeId: node.id });
				dirty = true;
				changed = true;
				continue;
			}

			let allSatisfied = true;
			let anyImpossible = false;
			let blockedEdge: WorkflowEdge | undefined;

			for (const edge of node.after) {
				const st = evaluateEdge(host, wf, edge, historyMap);
				if (st === "impossible") {
					anyImpossible = true;
					allSatisfied = false;
					break;
				}
				if (st === "blocked") {
					blockedEdge = edge;
					allSatisfied = false;
					break;
				}
				if (st === "waiting") {
					allSatisfied = false;
				}
			}

			if (anyImpossible) {
				node.state = "skipped";
				node.updatedAt = now;
				dirty = true;
				changed = true;
				continue;
			}
			if (blockedEdge) {
				const reason = `upstream "${blockedEdge.from}" is blocked or cancelled`;
				node.state = "blocked";
				node.blockReason = reason;
				node.updatedAt = now;
				newlyBlocked.push({ nodeId: node.id, reason });
				dirty = true;
				changed = true;
				continue;
			}
			if (allSatisfied) {
				node.state = "running";
				node.updatedAt = now;
				toDispatch.push({ workflowId: wf.id, nodeId: node.id });
				dirty = true;
				changed = true;
			}
		}
	}

	// 3. Check wave convergence (only emit once per waveId).
	const convergedWaves: number[] = [];
	const notified = new Set(wf.notifiedWaves ?? []);
	const waveIds = [...new Set(Object.values(wf.nodes).map((n) => n.waveId))].sort((a, b) => a - b);
	for (const waveId of waveIds) {
		if (notified.has(waveId)) continue;
		if (isWaveInFlight(wf, waveId)) continue;
		const waveNodes = Object.values(wf.nodes).filter((n) => n.waveId === waveId);
		const hasActionable = waveNodes.some(
			(n) =>
				!n.inlineGenerated &&
				(n.state === "ready" || n.state === "passed" || n.state === "failed"),
		);
		const anyBlocked = waveNodes.some((n) => n.state === "blocked");
		if (hasActionable && !anyBlocked) {
			convergedWaves.push(waveId);
			notified.add(waveId);
			dirty = true;
		}
	}
	if (convergedWaves.length > 0) {
		wf.notifiedWaves = [...notified].sort((a, b) => a - b);
	}
	if (dirty) wf.updatedAt = now;

	return { dirty, toDispatch, newlyBlocked, convergedWaves };
}

/** Launch all newly activated nodes outside the state lock (work/eval tasks + async shell gates). */
async function launchDispatchedNodes(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	items: readonly PendingDispatch[],
): Promise<void> {
	if (items.length === 0) return;
	const historyMap = buildHistoryMap(host);

	for (const item of items) {
		const ledger = readWorkflowLedger(host.paths);
		const wf = ledger.workflows[item.workflowId];
		const node = wf?.nodes[item.nodeId];
		if (!wf || !node || wf.status !== "active" || node.state !== "running") continue;

		if (node.kind === "gate") {
			launchGateExecution(host, hooks, wf, node);
			continue;
		}

		// work or eval node
		try {
			let goal = node.goal ?? "";
			let context = node.context;
			let files = node.files ? [...node.files] : undefined;
			let excludeTargets: string[] | undefined;

			if (node.kind === "eval") {
				const evalPrep = buildEvalContextAndFiles(host, wf, node, historyMap);
				goal = node.goal?.trim() || evalPrep.defaultGoal;
				context = evalPrep.context;
				files = evalPrep.files.length > 0 ? evalPrep.files : undefined;
				excludeTargets = evalPrep.excludeTargets.length > 0 ? evalPrep.excludeTargets : undefined;
			} else {
				const pipeBlock = buildUpstreamPipeBlock(host, wf, node, historyMap);
				if (pipeBlock) {
					context = context ? `${pipeBlock}\n\n${context}` : pipeBlock;
				}
			}

			const res = await hooks.dispatchWorkflowTask({
				actor: wf.owner,
				target: node.target!,
				goal,
				...(node.title ? { title: node.title } : {}),
				...(context ? { context } : {}),
				...(files?.length ? { files } : {}),
				...(node.writeScope?.length ? { writeScope: node.writeScope } : {}),
				...(node.readOnly || node.kind === "eval" ? { readOnly: true } : {}),
				...(node.isolate !== undefined ? { isolate: node.isolate } : {}),
				...(node.contextMode ? { contextMode: node.contextMode } : {}),
				...(node.independent ? { independent: true } : {}),
				...(wf.parentTaskId ? { parentTaskId: wf.parentTaskId } : {}),
				workflowId: wf.id,
				workflowNodeId: node.id,
				workflowNodeKind: node.kind,
				...(excludeTargets?.length ? { excludeTargets } : {}),
				skipLegacyAcceptance: true,
			});

			mutateWorkflowLedger(host.paths, (nextLedger, markDirty) => {
				const curWf = nextLedger.workflows[wf.id];
				const curNode = curWf?.nodes[node.id];
				if (!curWf || !curNode) return;
				curNode.taskId = res.taskId;
				if (!res.waitingPool && res.target && !res.target.startsWith("pool:")) {
					curNode.assignedMember = res.target;
				}
				curNode.updatedAt = Date.now();
				curWf.updatedAt = Date.now();
				markDirty();
			});
		} catch (error) {
			const msg = `failed to dispatch workflow node "${node.id}": ${(error as Error).message}`;
			const blockedSnap = mutateWorkflowLedger(host.paths, (nextLedger, markDirty) => {
				const curWf = nextLedger.workflows[wf.id];
				const curNode = curWf?.nodes[node.id];
				if (!curWf || !curNode) return undefined;
				curNode.state = "blocked";
				curNode.blockReason = msg;
				curNode.updatedAt = Date.now();
				curWf.updatedAt = Date.now();
				markDirty();
				return { wf: structuredClone(curWf), node: structuredClone(curNode) };
			});
			if (blockedSnap) {
				notifyWorkflowOwner(
					host,
					hooks,
					blockedSnap.wf,
					formatWorkflowBlockedCard(host, blockedSnap.wf, blockedSnap.node, msg),
					{ urgent: true, eventType: "blocker" },
				);
			}
		}
	}
	hooks.onChange();
}

function launchGateExecution(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	wf: WorkflowRecord,
	node: WorkflowNodeRecord,
): void {
	const subjectNode = node.subject ? wf.nodes[node.subject] : undefined;
	const subjectTaskId = subjectNode?.taskId ?? (subjectNode ? undefined : node.subject);
	const liveSubject = subjectTaskId ? host.assignedTasks.get(subjectTaskId) : undefined;
	const evaluatedVersion = liveSubject?.deliverableVersion ?? 1;

	let cwd = host.cwd;
	let targetDir = host.cwd;
	let baseBranch: string | undefined;
	let isolated = false;
	if (subjectTaskId) {
		const delivery = resolveTaskDeliveryWorktree(host, subjectTaskId, liveSubject?.target ?? subjectNode?.assignedMember);
		cwd = delivery.root;
		targetDir = delivery.targetDir;
		baseBranch = delivery.baseBranch;
		isolated = delivery.isolated;
	} else if (wf.ownerDepartment) {
		const deptWt = host.departmentWorktreeOf(wf.ownerDepartment);
		if (deptWt && existsSync(deptWt.path)) {
			cwd = deptWt.path;
			targetDir = deptWt.path;
		}
	}

	const gateRunKey = `wf:${wf.id}:${node.id}`;
	const commands = node.commands ?? [];

	mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		const curNode = ledger.workflows[wf.id]?.nodes[node.id];
		if (!curNode) return;
		curNode.evaluatedVersion = evaluatedVersion;
		curNode.updatedAt = Date.now();
		markDirty();
	});

	void (async () => {
		const run = await hooks.acceptanceRunner.runChecks({
			paths: host.paths,
			taskId: gateRunKey,
			version: evaluatedVersion,
			owner: wf.owner,
			cwd,
			checks: commands,
			logTag: "gate",
		});
		if (run.aborted) return;

		let ok = run.ok;
		let results = run.results;
		let failReason = run.firstFailure
			? `Gate command failed: ${redactCommandSecrets(run.firstFailure.command)}${run.firstFailure.errorSnippet ? `\n${redactCommandSecrets(run.firstFailure.errorSnippet)}` : ""}`
			: "";

		// Optional integration trial-merge verification on isolated worktree when base branch advanced.
		if (ok && isolated && subjectTaskId && node.integration && node.integration !== "never") {
			const drift = computeIntegrationDrift({
				worktreePath: cwd,
				targetDir,
				...(baseBranch ? { baseBranch } : {}),
			});
			const needsIntegration =
				node.integration === "always"
					? drift.diverged
					: drift.overlappingFiles.length > 0 || drift.relatedModuleFiles.length > 0;
			if (needsIntegration) {
				const integ = await runIntegrationCandidateChecks({
					paths: host.paths,
					taskId: gateRunKey,
					version: evaluatedVersion,
					owner: wf.owner,
					worktreePath: cwd,
					targetDir,
					...(baseBranch ? { baseBranch } : {}),
					checks: commands,
					runner: hooks.acceptanceRunner,
				});
				if (integ.aborted) return;
				if (integ.status !== "passed") {
					ok = false;
					if (integ.results.length > 0) results = integ.results;
					failReason =
						integ.status === "conflict"
							? `Integration trial-merge conflict on ${integ.conflictFiles?.join(", ") || "base branch"}`
							: integ.firstFailure
								? `Integration check failed: ${redactCommandSecrets(integ.firstFailure.command)}${integ.firstFailure.errorSnippet ? `\n${redactCommandSecrets(integ.firstFailure.errorSnippet)}` : ""}`
								: integ.errorMessage || "Integration candidate check failed";
				}
			}
		}

		await handleValidationOutcome(host, hooks, {
			workflowId: wf.id,
			nodeId: node.id,
			evaluatedVersion,
			passed: ok,
			summary: formatGateCheckSummary(results),
			failReason: failReason || "Gate check failed.",
			gateResults: results,
		});
	})().catch((error) => {
		appendCrashLog({
			source: "workflow-gate",
			cwd: host.cwd,
			summary: `workflow gate error for ${wf.id}/${node.id}: ${(error as Error).message}`,
			error,
		});
	});
}

async function handleValidationOutcome(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	input: {
		workflowId: string;
		nodeId: string;
		evaluatedVersion: number;
		passed: boolean;
		summary: string;
		outputPath?: string;
		failReason: string;
		gateResults?: AcceptanceCheckResult[];
	},
): Promise<void> {
	const historyMap = buildHistoryMap(host);
	const now = Date.now();

	const decision = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		const wf = ledger.workflows[input.workflowId];
		const node = wf?.nodes[input.nodeId];
		if (!wf || !node || wf.status !== "active") return { kind: "ignore" as const };
		if (node.state !== "running") return { kind: "ignore" as const };

		node.verdict = input.passed ? "pass" : "fail";
		node.evaluatedVersion = input.evaluatedVersion;
		node.outputSummary = input.summary;
		if (input.outputPath) node.outputPath = input.outputPath;
		if (input.gateResults) node.gateResults = input.gateResults;
		node.updatedAt = now;

		if (input.passed) {
			node.state = "passed";
			delete node.blockReason;
			const adv = advanceWorkflowInLock(host, wf, historyMap, now);
			markDirty();
			return {
				kind: "advanced" as const,
				wf: structuredClone(wf),
				toDispatch: adv.toDispatch,
				newlyBlocked: adv.newlyBlocked,
				convergedWaves: adv.convergedWaves,
			};
		}

		// Failed! Check bounded `onFail.rework` loop first.
		if (node.onFail) {
			const reworkNode = wf.nodes[node.onFail.rework];
			if (reworkNode && reworkNode.kind === "work" && reworkNode.taskId) {
				if (reworkNode.reworkRoundsUsed < node.onFail.maxRounds) {
					reworkNode.reworkRoundsUsed += 1;
					reworkNode.state = "running";
					reworkNode.updatedAt = now;
					// Reset every descendant node in the loop (including this failed validator) to waiting.
					const resetIds = findLoopResetNodes(wf, reworkNode.id);
					for (const rid of resetIds) {
						const rNode = wf.nodes[rid];
						if (!rNode || rNode.state === "cancelled") continue;
						rNode.state = "waiting";
						delete rNode.verdict;
						delete rNode.blockReason;
						delete rNode.gateResults;
						rNode.updatedAt = now;
					}
					if (wf.notifiedWaves?.length) {
						wf.notifiedWaves = wf.notifiedWaves.filter((w) => w !== reworkNode.waveId && w !== node.waveId);
					}
					wf.updatedAt = now;
					markDirty();
					return {
						kind: "rework" as const,
						owner: wf.owner,
						workflowId: wf.id,
						reworkNodeId: reworkNode.id,
						reworkTaskId: reworkNode.taskId,
						round: reworkNode.reworkRoundsUsed,
						maxRounds: node.onFail.maxRounds,
						sourceNodeId: node.id,
						sourceKind: node.kind,
						reason: input.failReason,
						resetIds,
					};
				}
			}
		}

		// No auto-rework available: if an explicit downstream fail-branch exists, mark `"failed"` and route silently!
		if (hasFailBranchDownstream(wf, node.id)) {
			node.state = "failed";
			const adv = advanceWorkflowInLock(host, wf, historyMap, now);
			markDirty();
			return {
				kind: "advanced" as const,
				wf: structuredClone(wf),
				toDispatch: adv.toDispatch,
				newlyBlocked: adv.newlyBlocked,
				convergedWaves: adv.convergedWaves,
			};
		}

		// Otherwise mark blocked and wake owner immediately!
		node.state = "blocked";
		node.blockReason = input.failReason;
		const adv = advanceWorkflowInLock(host, wf, historyMap, now);
		markDirty();
		return {
			kind: "blocked" as const,
			wf: structuredClone(wf),
			node: structuredClone(node),
			reason: input.failReason,
			toDispatch: adv.toDispatch,
		};
	});

	if (decision.kind === "ignore") return;

	if (decision.kind === "rework") {
		// Abort any sibling gates on the reset nodes before sending rework.
		for (const rid of decision.resetIds) {
			hooks.acceptanceRunner.cancel(`wf:${decision.workflowId}:${rid}`);
		}
		const reworkText =
			`[workflow auto-rework ${decision.round}/${decision.maxRounds} · triggered by ${decision.sourceKind} "${decision.sourceNodeId}"]\n` +
			`${redactCommandSecrets(decision.reason)}\n\n` +
			`Fix the reported issue in your current worktree and call deliver again when verified.`;
		const rwRes = await hooks.reworkTask(decision.owner, decision.reworkTaskId, reworkText, {
			automated: true,
		});
		if (!rwRes.ok) {
			const failMsg = `Automatic rework of "${decision.reworkNodeId}" (${decision.reworkTaskId}) failed: ${rwRes.message}`;
			const snap = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
				const curWf = ledger.workflows[decision.workflowId];
				const curNode = curWf?.nodes[decision.sourceNodeId];
				if (!curWf || !curNode) return undefined;
				curNode.state = "blocked";
				curNode.blockReason = failMsg;
				curNode.updatedAt = Date.now();
				curWf.updatedAt = Date.now();
				markDirty();
				return { wf: structuredClone(curWf), node: structuredClone(curNode) };
			});
			if (snap) {
				notifyWorkflowOwner(
					host,
					hooks,
					snap.wf,
					formatWorkflowBlockedCard(host, snap.wf, snap.node, failMsg),
					{ urgent: true, eventType: "blocker" },
				);
			}
		}
		hooks.onChange();
		return;
	}

	if (decision.kind === "blocked") {
		notifyWorkflowOwner(
			host,
			hooks,
			decision.wf,
			formatWorkflowBlockedCard(host, decision.wf, decision.node, decision.reason),
			{ urgent: true, eventType: "blocker" },
		);
		hooks.onChange();
		return;
	}

	// kind === "advanced"
	if (decision.toDispatch.length > 0) {
		await launchDispatchedNodes(host, hooks, decision.toDispatch);
	}
	for (const blk of decision.newlyBlocked) {
		const bNode = decision.wf.nodes[blk.nodeId];
		if (bNode) {
			notifyWorkflowOwner(
				host,
				hooks,
				decision.wf,
				formatWorkflowBlockedCard(host, decision.wf, bNode, blk.reason),
				{ urgent: true, eventType: "blocker" },
			);
		}
	}
	for (const waveId of decision.convergedWaves) {
		const card = formatWorkflowReadyCard(host, decision.wf, waveId);
		notifyWorkflowOwner(host, hooks, decision.wf, card, { urgent: false, eventType: "delivery" });
	}
	hooks.onChange();
}

/**
 * Called by `submission.ts` whenever a task bound to a workflow node calls `deliver`.
 * Returns `{ suppressDefaultReceipt: true }` whenever the workflow engine owns the notification
 * lifecycle (silent handoff, auto-rework, wave barrier, or consolidated `[WORKFLOW READY]`/`[WORKFLOW BLOCKED]` card).
 */
export function onWorkflowTaskDeliveredForHost(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	input: WorkflowDeliveryInput,
): WorkflowDeliveryOutcome {
	const historyMap = buildHistoryMap(host);
	const now = Date.now();
	const summaryLine = clipText(redactCommandSecrets(input.summary || input.body), MAX_UPSTREAM_SUMMARY_CHARS, "…");

	const ledgerBefore = readWorkflowLedger(host.paths);
	const wfBefore = ledgerBefore.workflows[input.workflowId];
	const nodeBefore = wfBefore?.nodes[input.workflowNodeId];
	if (!wfBefore || !nodeBefore || wfBefore.status !== "active") {
		return { suppressDefaultReceipt: false };
	}

	// Eval node delivery -> resolve pass/fail verdict and route through validation outcome handler.
	if (nodeBefore.kind === "eval") {
		const resolvedStatus = resolveReviewVerdict(input.body || input.summary, input.explicitVerdict);
		const passed =
			input.explicitVerdict !== undefined
				? input.explicitVerdict === "pass"
				: resolvedStatus !== "changes_required" && resolvedStatus !== "gaps_found";
		mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
			const n = ledger.workflows[input.workflowId]?.nodes[input.workflowNodeId];
			if (!n) return;
			n.assignedMember = input.sender.name;
			markDirty();
		});
		const subNode = nodeBefore.subject ? wfBefore.nodes[nodeBefore.subject] : undefined;
		const subTaskId = subNode?.taskId ?? (subNode ? undefined : nodeBefore.subject);
		const subVersion = subTaskId ? (host.assignedTasks.get(subTaskId)?.deliverableVersion ?? 1) : 1;
		void handleValidationOutcome(host, hooks, {
			workflowId: input.workflowId,
			nodeId: input.workflowNodeId,
			evaluatedVersion: subVersion,
			passed,
			summary: summaryLine,
			...(input.deliverablePath ? { outputPath: input.deliverablePath } : {}),
			failReason: `Evaluation by ${input.senderLabel} returned fail: ${clipText(redactCommandSecrets(input.summary || input.body), 420, "…")}`,
		}).catch((error) => {
			appendCrashLog({
				source: "workflow-eval",
				cwd: host.cwd,
				summary: `workflow eval settlement error for ${input.workflowId}/${input.workflowNodeId}: ${(error as Error).message}`,
				error,
			});
		});
		return { suppressDefaultReceipt: true };
	}

	// Work node delivery
	const result = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		const wf = ledger.workflows[input.workflowId];
		const node = wf?.nodes[input.workflowNodeId];
		if (!wf || !node || wf.status !== "active") return undefined;

		node.assignedMember = input.sender.name;
		node.outputSummary = summaryLine;
		if (input.deliverablePath) node.outputPath = input.deliverablePath;
		if (input.explicitVerdict) node.verdict = input.explicitVerdict;
		node.updatedAt = now;

		if (hasPostDeliveryDownstream(wf, node.id)) {
			node.state = "pending_review";
		} else {
			node.state = node.readOnly ? "passed" : "ready";
		}

		const adv = advanceWorkflowInLock(host, wf, historyMap, now);
		markDirty();
		return {
			wf: structuredClone(wf),
			toDispatch: adv.toDispatch,
			newlyBlocked: adv.newlyBlocked,
			convergedWaves: adv.convergedWaves,
		};
	});

	if (!result) return { suppressDefaultReceipt: false };

	// Dispatch downstream nodes asynchronously (outside lock) and emit wave/blocked cards if converged.
	void (async () => {
		if (result.toDispatch.length > 0) {
			await launchDispatchedNodes(host, hooks, result.toDispatch);
		}
		for (const blk of result.newlyBlocked) {
			const bNode = result.wf.nodes[blk.nodeId];
			if (bNode) {
				notifyWorkflowOwner(
					host,
					hooks,
					result.wf,
					formatWorkflowBlockedCard(host, result.wf, bNode, blk.reason),
					{ urgent: true, eventType: "blocker" },
				);
			}
		}
		for (const waveId of result.convergedWaves) {
			const card = formatWorkflowReadyCard(host, result.wf, waveId);
			notifyWorkflowOwner(host, hooks, result.wf, card, { urgent: false, eventType: "delivery" });
		}
		hooks.onChange();
	})().catch((error) => {
		appendCrashLog({
			source: "workflow-advance",
			cwd: host.cwd,
			summary: `workflow advance error for ${input.workflowId}: ${(error as Error).message}`,
			error,
		});
	});

	return { suppressDefaultReceipt: true };
}

/**
 * Called by `settlement.ts` when any task finishes (`outcome: "done" | "cancelled"`).
 * Updates matching workflow nodes (and external dependencies), advances downstream nodes,
 * and auto-archives completed workflows once all non-skipped/non-cancelled nodes settle.
 */
export function onWorkflowTaskSettledForHost(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	taskId: string,
	outcome: "done" | "cancelled",
	options?: { merged?: boolean },
): void {
	const ledgerNow = readWorkflowLedger(host.paths);
	const affectedWorkflowIds = new Set<string>();
	for (const wf of Object.values(ledgerNow.workflows)) {
		if (wf.status !== "active") continue;
		if (wf.parentTaskId === taskId) {
			affectedWorkflowIds.add(wf.id);
			continue;
		}
		for (const node of Object.values(wf.nodes)) {
			if (
				node.taskId === taskId ||
				node.subject === taskId ||
				node.after.some((e) => e.from === taskId)
			) {
				affectedWorkflowIds.add(wf.id);
				break;
			}
		}
	}
	if (affectedWorkflowIds.size === 0) return;

	const historyMap = buildHistoryMap(host);
	const now = Date.now();
	const toDispatchAll: PendingDispatch[] = [];
	const alerts: Array<{ wf: WorkflowRecord; text: string; urgent: boolean; eventType: "delivery" | "blocker" }> = [];
	const toArchive: WorkflowRecord[] = [];

	mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		for (const wfId of affectedWorkflowIds) {
			const wf = ledger.workflows[wfId];
			if (!wf || wf.status !== "active") continue;
			let touched = false;

			for (const node of Object.values(wf.nodes)) {
				if (node.taskId !== taskId) continue;
				if (outcome === "cancelled") {
					if (node.state !== "cancelled") {
						node.state = "cancelled";
						node.updatedAt = now;
						touched = true;
					}
				} else {
					// outcome === "done"
					if (node.kind === "work") {
						const nextState = node.readOnly && !options?.merged ? "passed" : "merged";
						if (node.state !== nextState) {
							node.state = nextState;
							node.updatedAt = now;
							touched = true;
						}
					}
				}
			}

			const adv = advanceWorkflowInLock(host, wf, historyMap, now);
			if (touched || adv.dirty) {
				markDirty();
			}
			toDispatchAll.push(...adv.toDispatch);
			for (const blk of adv.newlyBlocked) {
				const bNode = wf.nodes[blk.nodeId];
				if (bNode) {
					alerts.push({
						wf: structuredClone(wf),
						text: formatWorkflowBlockedCard(host, wf, bNode, blk.reason),
						urgent: true,
						eventType: "blocker",
					});
				}
			}
			for (const waveId of adv.convergedWaves) {
				alerts.push({
					wf: structuredClone(wf),
					text: formatWorkflowReadyCard(host, wf, waveId),
					urgent: false,
					eventType: "delivery",
				});
			}

			// Auto-archive once all nodes have settled AND either:
			// (a) at least one work node merged/closed via finish_task, or
			// (b) the workflow's parentTaskId was just closed.
			const allNodes = Object.values(wf.nodes);
			const allSettled = allNodes.length > 0 && allNodes.every((n) => isSettledWorkflowNodeState(n.state));
			const hasExplicitSettlement =
				wf.parentTaskId === taskId ||
				allNodes.some((n) => n.kind === "work" && n.state === "merged");
			const hasOpenWorkflowTask = allNodes.some((n) => n.taskId && host.assignedTasks.has(n.taskId));
			if (allSettled && hasExplicitSettlement && !hasOpenWorkflowTask) {
				wf.status = "completed";
				wf.updatedAt = now;
				markDirty();
				toArchive.push(structuredClone(wf));
			}
		}
	});

	for (const wf of toArchive) {
		archiveWorkflow(host, wf, "completed");
	}

	if (toDispatchAll.length > 0 || alerts.length > 0) {
		void (async () => {
			if (toDispatchAll.length > 0) {
				await launchDispatchedNodes(host, hooks, toDispatchAll);
			}
			for (const a of alerts) {
				notifyWorkflowOwner(host, hooks, a.wf, a.text, { urgent: a.urgent, eventType: a.eventType });
			}
			hooks.onChange();
		})().catch((error) => {
			appendCrashLog({
				source: "workflow-settle",
				cwd: host.cwd,
				summary: `workflow post-settle error for ${taskId}: ${(error as Error).message}`,
				error,
			});
		});
	}
}

/** Whether `owner` (`"boss"` or sitting manager) has any active workflow node still in flight (including waitingPool/running gates). */
export function hasActiveWorkflowForOwnerForHost(
	host: RuntimeHost,
	owner: string,
	workflowId?: string,
): boolean {
	const ledger = readWorkflowLedger(host.paths);
	for (const wf of Object.values(ledger.workflows)) {
		if (wf.status !== "active") continue;
		if (workflowId && wf.id !== workflowId) continue;
		if (wf.owner !== owner) continue;
		for (const node of Object.values(wf.nodes)) {
			if (node.state === "running") return true;
			if (node.state === "waiting") {
				// Only counts as self-progressing if at least one upstream is still running/waiting.
				const hasInFlightUpstream = node.after.some((e) => {
					const up = wf.nodes[e.from];
					return up ? up.state === "running" || up.state === "waiting" : host.pending.has(e.from);
				});
				if (hasInFlightUpstream) return true;
			}
		}
	}
	return false;
}

/** Resume any `gate` nodes that were `"running"` when the process restarted. */
export function resumeRunningWorkflowGatesForHost(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
): void {
	const ledger = readWorkflowLedger(host.paths);
	for (const wf of Object.values(ledger.workflows)) {
		if (wf.status !== "active") continue;
		for (const node of Object.values(wf.nodes)) {
			if (node.kind === "gate" && node.state === "running") {
				launchGateExecution(host, hooks, wf, node);
			}
		}
	}
}

function formatWorkflowStatusText(host: RuntimeHost, wf: WorkflowRecord): string {
	const lines: string[] = [
		`Workflow ${wf.id}${wf.name ? ` · ${wf.name}` : ""} [${wf.status}] (owner: ${wf.owner}${wf.ownerDepartment ? ` / ${wf.ownerDepartment}` : ""}, waves: ${wf.waveSeq}, nodes: ${wf.nodeOrder.length})`,
	];
	for (const id of wf.nodeOrder) {
		const n = wf.nodes[id];
		if (!n) continue;
		const who = n.assignedMember
			? host.codenameOf(n.assignedMember)
			: n.target ?? (n.kind === "gate" ? "shell-gate" : "");
		const taskPart = n.taskId ? ` · ${n.taskId}` : "";
		const verdictPart = n.verdict ? ` · verdict=${n.verdict}` : "";
		const rwPart = n.reworkRoundsUsed > 0 ? ` · rework=${n.reworkRoundsUsed}` : "";
		const afterPart = n.after.length > 0 ? ` <- [${n.after.map((e) => e.from).join(", ")}]` : "";
		const blockPart = n.blockReason ? ` · BLOCKED: ${clipText(n.blockReason, 100, "…")}` : "";
		lines.push(`  - ${n.id} (${n.kind} · w${n.waveId}) [${n.state}] ${who}${taskPart}${verdictPart}${rwPart}${afterPart}${blockPart}`);
	}
	return lines.join("\n");
}

/** Main entry point for Boss and sitting Manager `workflow` tool calls (`create` / `add` / `status` / `retry` / `cancel`). */
export async function handleWorkflowActionForHost(
	host: RuntimeHost,
	hooks: WorkflowEngineHooks,
	actor: string,
	params: WorkflowToolParams,
): Promise<WorkflowActionResult> {
	const team = host.reload();
	const scope = resolveActorScope(team, actor);
	if (!scope.ok) {
		return { ok: false, action: params.action, message: scope.message };
	}
	host.reloadAssignedTasks();

	if (params.action === "status") {
		const ledger = readWorkflowLedger(host.paths);
		const wfId = params.workflowId?.trim();
		if (wfId) {
			const wf = ledger.workflows[wfId];
			if (!wf) {
				return { ok: false, action: "status", workflowId: wfId, message: `Workflow "${wfId}" not found in active workflows.` };
			}
			if (wf.owner !== scope.owner && actor !== "boss") {
				return { ok: false, action: "status", workflowId: wfId, message: `Refused: workflow "${wfId}" belongs to ${wf.owner}.` };
			}
			return { ok: true, action: "status", workflowId: wf.id, message: formatWorkflowStatusText(host, wf) };
		}
		const visible = Object.values(ledger.workflows).filter((wf) =>
			actor === "boss" ? true : wf.owner === scope.owner,
		);
		if (visible.length === 0) {
			return { ok: true, action: "status", message: "No active workflows." };
		}
		const summary = visible.map((wf) => formatWorkflowStatusText(host, wf)).join("\n\n");
		return { ok: true, action: "status", message: summary };
	}

	if (params.action === "create") {
		if (!params.nodes?.length) {
			return { ok: false, action: "create", message: "workflow create requires a non-empty nodes array." };
		}
		const now = Date.now();
		const historyMap = buildHistoryMap(host);

		// Pre-validate and canonicalize targets for all nodes (and inline evals).
		const canonicalInputs = [];
		const readOnlyTargets = new Set<string>();
		for (const rawNode of params.nodes) {
			const cloned = { ...rawNode };
			if (cloned.target) {
				const resolved = resolveTargetInScope(team, actor, scope.ownerDepartment, cloned.target);
				if (!resolved.ok) return { ok: false, action: "create", message: resolved.message };
				cloned.target = resolved.canonical;
				if (resolved.readOnlyRole) readOnlyTargets.add(resolved.canonical);
			}
			if (cloned.eval?.target) {
				const resolvedEval = resolveTargetInScope(team, actor, scope.ownerDepartment, cloned.eval.target);
				if (!resolvedEval.ok) return { ok: false, action: "create", message: resolvedEval.message };
				cloned.eval = { ...cloned.eval, target: resolvedEval.canonical };
				if (resolvedEval.readOnlyRole) readOnlyTargets.add(resolvedEval.canonical);
			}
			canonicalInputs.push(cloned);
		}

		let compiled: ReturnType<typeof compileAndValidateWorkflowNodes>;
		try {
			compiled = compileAndValidateWorkflowNodes(canonicalInputs, {
				waveId: 1,
				now,
				isReadOnlyTarget: (t) => readOnlyTargets.has(t),
				resolveExternalTask: (taskId) => {
					const ext = lookupExternalTask(host, taskId, historyMap);
					if (ext.live) return { readOnly: ext.live.readOnly === true || ext.live.run?.readOnly === true };
					if (ext.history) return { readOnly: !ext.history.worktreeBranch };
					return undefined;
				},
			});
		} catch (error) {
			return { ok: false, action: "create", message: `Refused: ${(error as Error).message}` };
		}

		const wfId = makeWorkflowId();
		const cleanName = params.name?.trim()
			? clipText(redactCommandSecrets(params.name.trim()), MAX_WORKFLOW_NAME_CHARS, "…")
			: undefined;
		const nodeMap: Record<string, WorkflowNodeRecord> = {};
		for (const n of compiled.nodes) nodeMap[n.id] = n;

		const wf: WorkflowRecord = {
			version: 1,
			id: wfId,
			...(cleanName ? { name: cleanName } : {}),
			owner: scope.owner,
			ownerDepartment: scope.ownerDepartment,
			...(params.parentTaskId?.trim() ? { parentTaskId: params.parentTaskId.trim() } : {}),
			status: "active",
			waveSeq: 1,
			nodes: nodeMap,
			nodeOrder: compiled.order,
			createdAt: now,
			updatedAt: now,
		};

		const adv = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
			ledger.workflows[wfId] = wf;
			const a = advanceWorkflowInLock(host, ledger.workflows[wfId]!, historyMap, now);
			markDirty();
			return a;
		});

		await launchDispatchedNodes(host, hooks, adv.toDispatch);
		const snap = readWorkflowLedger(host.paths).workflows[wfId] ?? wf;
		for (const waveId of adv.convergedWaves) {
			notifyWorkflowOwner(host, hooks, snap, formatWorkflowReadyCard(host, snap, waveId), {
				urgent: false,
				eventType: "delivery",
			});
		}
		hooks.onChange();

		const startedIds = adv.toDispatch.map((d) => d.nodeId);
		return {
			ok: true,
			action: "create",
			workflowId: wfId,
			message:
				`Created workflow ${wfId}${cleanName ? ` (${cleanName})` : ""} with ${compiled.order.length} node(s); ` +
				`activated ${startedIds.length} node(s): ${startedIds.join(", ") || "(none)"}.\n` +
				formatWorkflowStatusText(host, snap),
		};
	}

	if (params.action === "add") {
		const wfId = params.workflowId?.trim();
		if (!wfId) {
			return { ok: false, action: "add", message: "workflow add requires workflowId." };
		}
		if (!params.nodes?.length) {
			return { ok: false, action: "add", message: "workflow add requires a non-empty nodes array." };
		}
		const ledgerBefore = readWorkflowLedger(host.paths);
		const existingWf = ledgerBefore.workflows[wfId];
		if (!existingWf || existingWf.status !== "active") {
			return { ok: false, action: "add", workflowId: wfId, message: `Active workflow "${wfId}" not found.` };
		}
		if (existingWf.owner !== scope.owner) {
			return {
				ok: false,
				action: "add",
				workflowId: wfId,
				message: `Refused: workflow "${wfId}" is owned by ${existingWf.owner}.`,
			};
		}

		const now = Date.now();
		const nextWave = existingWf.waveSeq + 1;
		const historyMap = buildHistoryMap(host);

		const canonicalInputs = [];
		const readOnlyTargets = new Set<string>();
		for (const rawNode of params.nodes) {
			const cloned = { ...rawNode };
			if (cloned.target) {
				const resolved = resolveTargetInScope(team, actor, scope.ownerDepartment, cloned.target);
				if (!resolved.ok) return { ok: false, action: "add", workflowId: wfId, message: resolved.message };
				cloned.target = resolved.canonical;
				if (resolved.readOnlyRole) readOnlyTargets.add(resolved.canonical);
			}
			if (cloned.eval?.target) {
				const resolvedEval = resolveTargetInScope(team, actor, scope.ownerDepartment, cloned.eval.target);
				if (!resolvedEval.ok) return { ok: false, action: "add", workflowId: wfId, message: resolvedEval.message };
				cloned.eval = { ...cloned.eval, target: resolvedEval.canonical };
				if (resolvedEval.readOnlyRole) readOnlyTargets.add(resolvedEval.canonical);
			}
			canonicalInputs.push(cloned);
		}

		let compiled: ReturnType<typeof compileAndValidateWorkflowNodes>;
		try {
			compiled = compileAndValidateWorkflowNodes(canonicalInputs, {
				waveId: nextWave,
				now,
				existingNodes: existingWf.nodes,
				isReadOnlyTarget: (t) => readOnlyTargets.has(t),
				resolveExternalTask: (taskId) => {
					const ext = lookupExternalTask(host, taskId, historyMap);
					if (ext.live) return { readOnly: ext.live.readOnly === true || ext.live.run?.readOnly === true };
					if (ext.history) return { readOnly: !ext.history.worktreeBranch };
					return undefined;
				},
			});
		} catch (error) {
			return { ok: false, action: "add", workflowId: wfId, message: `Refused: ${(error as Error).message}` };
		}

		// Optionally auto-close read-only `pending_review` upstream source tasks consumed by this wave.
		const closedSources: string[] = [];
		if (params.closeSources !== false) {
			const candidateTaskIds = new Set<string>();
			for (const n of compiled.nodes) {
				for (const edge of n.after) {
					const up = existingWf.nodes[edge.from];
					if (up?.taskId && up.readOnly) candidateTaskIds.add(up.taskId);
					else if (!up) candidateTaskIds.add(edge.from);
				}
				if (n.subject) {
					const up = existingWf.nodes[n.subject];
					if (up?.taskId && up.readOnly) candidateTaskIds.add(up.taskId);
					else if (!up) candidateTaskIds.add(n.subject);
				}
			}
			for (const srcTaskId of candidateTaskIds) {
				const rec = host.assignedTasks.get(srcTaskId);
				if (!rec || rec.state !== "pending_review" || !rec.reportedDone) continue;
				const isReadOnly =
					rec.readOnly === true ||
					rec.run?.readOnly === true ||
					!host.worktreeOf(srcTaskId);
				if (!isReadOnly) continue;
				const fin = await hooks.finishTask(actor, srcTaskId, "done", {
					summary: `Consumed by workflow ${wfId} wave ${nextWave}`,
				});
				if (fin.ok) closedSources.push(srcTaskId);
			}
		}

		const refreshedHistory = buildHistoryMap(host);
		const adv = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
			const wf = ledger.workflows[wfId];
			if (!wf || wf.status !== "active") return undefined;
			wf.waveSeq = nextWave;
			for (const n of compiled.nodes) {
				wf.nodes[n.id] = n;
			}
			wf.nodeOrder.push(...compiled.order);
			const a = advanceWorkflowInLock(host, wf, refreshedHistory, now);
			markDirty();
			return a;
		});

		if (!adv) {
			return { ok: false, action: "add", workflowId: wfId, message: `Workflow "${wfId}" is no longer active.` };
		}

		await launchDispatchedNodes(host, hooks, adv.toDispatch);
		const snap = readWorkflowLedger(host.paths).workflows[wfId];
		if (snap) {
			for (const waveId of adv.convergedWaves) {
				notifyWorkflowOwner(host, hooks, snap, formatWorkflowReadyCard(host, snap, waveId), {
					urgent: false,
					eventType: "delivery",
				});
			}
		}
		hooks.onChange();

		const startedIds = adv.toDispatch.map((d) => d.nodeId);
		const closedNote = closedSources.length > 0 ? ` Closed ${closedSources.length} read-only source task(s): ${closedSources.join(", ")}.` : "";
		return {
			ok: true,
			action: "add",
			workflowId: wfId,
			message:
				`Added wave ${nextWave} (${compiled.order.length} node(s)) to workflow ${wfId}; ` +
				`activated ${startedIds.length} node(s): ${startedIds.join(", ") || "(none)"}.${closedNote}\n` +
				(snap ? formatWorkflowStatusText(host, snap) : ""),
		};
	}

	if (params.action === "retry") {
		const wfId = params.workflowId?.trim();
		if (!wfId) {
			return { ok: false, action: "retry", message: "workflow retry requires workflowId." };
		}
		const now = Date.now();
		const historyMap = buildHistoryMap(host);

		const res = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
			const wf = ledger.workflows[wfId];
			if (!wf || wf.status !== "active") {
				return { ok: false as const, message: `Active workflow "${wfId}" not found.` };
			}
			if (wf.owner !== scope.owner) {
				return { ok: false as const, message: `Refused: workflow "${wfId}" is owned by ${wf.owner}.` };
			}
			const requested = params.nodeIds?.map((s) => s.trim()).filter(Boolean);
			const targets = requested?.length
				? requested
				: wf.nodeOrder.filter((id) => {
						const st = wf.nodes[id]?.state;
						return st === "blocked" || st === "failed";
					});
			if (targets.length === 0) {
				return { ok: false as const, message: `No blocked or failed nodes found to retry in workflow "${wfId}".` };
			}
			const retried: string[] = [];
			for (const nid of targets) {
				const n = wf.nodes[nid];
				if (!n) {
					return { ok: false as const, message: `Node "${nid}" not found in workflow "${wfId}".` };
				}
				if (n.state !== "blocked" && n.state !== "failed") {
					return { ok: false as const, message: `Node "${nid}" is in state "${n.state}" and cannot be retried.` };
				}
				n.state = "waiting";
				delete n.blockReason;
				delete n.verdict;
				delete n.gateResults;
				n.updatedAt = now;
				if (params.resetRounds) {
					n.reworkRoundsUsed = 0;
					if (n.onFail?.rework && wf.nodes[n.onFail.rework]) {
						wf.nodes[n.onFail.rework]!.reworkRoundsUsed = 0;
					}
				}
				if (wf.notifiedWaves?.length) {
					wf.notifiedWaves = wf.notifiedWaves.filter((w) => w !== n.waveId);
				}
				retried.push(nid);
				// Also unblock any downstream nodes that were blocked only because of this node.
				for (const descId of findLoopResetNodes(wf, nid)) {
					const desc = wf.nodes[descId];
					if (desc && desc.state === "blocked") {
						desc.state = "waiting";
						delete desc.blockReason;
						desc.updatedAt = now;
					}
				}
			}
			const adv = advanceWorkflowInLock(host, wf, historyMap, now);
			markDirty();
			return { ok: true as const, retried, toDispatch: adv.toDispatch };
		});

		if (!res.ok) {
			return { ok: false, action: "retry", workflowId: wfId, message: res.message };
		}

		await launchDispatchedNodes(host, hooks, res.toDispatch);
		hooks.onChange();
		const snap = readWorkflowLedger(host.paths).workflows[wfId];
		return {
			ok: true,
			action: "retry",
			workflowId: wfId,
			message:
				`Retried ${res.retried.length} node(s) in workflow ${wfId}: ${res.retried.join(", ")}.\n` +
				(snap ? formatWorkflowStatusText(host, snap) : ""),
		};
	}

	// action === "cancel"
	const wfId = params.workflowId?.trim();
	if (!wfId) {
		return { ok: false, action: "cancel", message: "workflow cancel requires workflowId." };
	}
	const now = Date.now();
	const reason = params.reason?.trim() || "Cancelled by owner";

	const cancelPlan = mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		const wf = ledger.workflows[wfId];
		if (!wf || wf.status !== "active") {
			return { ok: false as const, message: `Active workflow "${wfId}" not found.` };
		}
		if (wf.owner !== scope.owner) {
			return { ok: false as const, message: `Refused: workflow "${wfId}" is owned by ${wf.owner}.` };
		}
		const requested = params.nodeIds?.map((s) => s.trim()).filter(Boolean);
		const cancelWhole = !requested?.length;
		const toCancel = new Set<string>();
		if (cancelWhole) {
			for (const id of wf.nodeOrder) toCancel.add(id);
		} else {
			for (const nid of requested!) {
				if (!wf.nodes[nid]) {
					return { ok: false as const, message: `Node "${nid}" not found in workflow "${wfId}".` };
				}
				toCancel.add(nid);
				for (const desc of findLoopResetNodes(wf, nid)) toCancel.add(desc);
			}
		}

		const tasksToCancel: string[] = [];
		const gatesToAbort: string[] = [];
		const cancelledNodeIds: string[] = [];

		for (const nid of toCancel) {
			const n = wf.nodes[nid];
			if (!n || isSettledWorkflowNodeState(n.state)) continue;
			n.state = "cancelled";
			n.blockReason = reason;
			n.updatedAt = now;
			cancelledNodeIds.push(nid);
			if (n.kind === "gate") gatesToAbort.push(`wf:${wf.id}:${nid}`);
			if (n.taskId && host.assignedTasks.has(n.taskId)) tasksToCancel.push(n.taskId);
		}

		const allDone = Object.values(wf.nodes).every((n) => isSettledWorkflowNodeState(n.state));
		let archivedWf: WorkflowRecord | undefined;
		if (cancelWhole || allDone) {
			wf.status = "cancelled";
			wf.updatedAt = now;
			archivedWf = structuredClone(wf);
		}
		wf.updatedAt = now;
		markDirty();
		return {
			ok: true as const,
			cancelledNodeIds,
			tasksToCancel,
			gatesToAbort,
			archivedWf,
		};
	});

	if (!cancelPlan.ok) {
		return { ok: false, action: "cancel", workflowId: wfId, message: cancelPlan.message };
	}

	for (const gateKey of cancelPlan.gatesToAbort) {
		hooks.acceptanceRunner.cancel(gateKey);
	}
	for (const tid of cancelPlan.tasksToCancel) {
		await hooks.finishTask(actor, tid, "cancelled", { summary: reason });
	}
	if (cancelPlan.archivedWf) {
		archiveWorkflow(host, cancelPlan.archivedWf, "cancelled", reason);
	}
	hooks.onChange();

	return {
		ok: true,
		action: "cancel",
		workflowId: wfId,
		message: cancelPlan.archivedWf
			? `Cancelled and archived workflow ${wfId} (${cancelPlan.cancelledNodeIds.length} node(s) cancelled).`
			: `Cancelled ${cancelPlan.cancelledNodeIds.length} node(s) in workflow ${wfId}: ${cancelPlan.cancelledNodeIds.join(", ")}.`,
	};
}
