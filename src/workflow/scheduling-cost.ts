/**
 * Boss scheduling cost breakdown and efficiency KPI analytics.
 *
 * Pure read-only aggregation over `token-trace.jsonl`, `metrics.jsonl`, `task-history.jsonl`,
 * and per-task worktree verification ledgers. Mutually exclusive per-turn classification ensures
 * Boss operation categories sum cleanly to 100% of Boss turn tokens and cost without double counting.
 */

import type { TeamActivitySnapshot } from "./activity.js";
import type { GraphWorkflowHistoryRecord, GraphWorkflowRecord } from "./graph-model.js";
import { cacheHitRate, latestTaskHistoryByTaskId, type TaskMetricRecord } from "./metrics.js";
import { hasAnyOpsCounters, type TeamOpsCounters } from "./ops-counters.js";
import { redactCommandSecrets } from "./report.js";
import type { InFlightTaskRecord, TaskHistoryRecord } from "./task-history.js";
import type { TokenTraceRecord, TokenTraceToolCall } from "./token-trace.js";
import type { WorktreeVerificationLedger } from "./verification.js";
import { summarizeVerificationStats } from "./verification-store.js";

export type BossSchedulingCategoryKey =
	| "planning"
	| "dispatch"
	| "read_reports"
	| "status_injection"
	| "diff_review"
	| "wait_wake"
	| "accept_merge"
	| "user_comm";

export const BOSS_SCHEDULING_CATEGORY_ORDER: readonly BossSchedulingCategoryKey[] = [
	"planning",
	"dispatch",
	"read_reports",
	"status_injection",
	"diff_review",
	"wait_wake",
	"accept_merge",
	"user_comm",
];

export interface BossSchedulingCategoryStat {
	key: BossSchedulingCategoryKey;
	turns: number;
	tokens: number;
	inputTokens: number;
	uncachedInputTokens: number;
	outputTokens: number;
	cost: number;
	tokenShare: number;
	costShare: number;
}

export interface SchedulingEfficiencyKpis {
	/** Total Boss turn count included in scheduling breakdown. */
	bossTurns: number;
	/** Total Boss prompt + output tokens across turns. */
	bossTotalTokens: number;
	/** Total Boss USD spend across turns. */
	bossTotalCost: number;
	/** Average total prompt input tokens (`input + cacheRead + cacheWrite`) per Boss wake/turn. */
	avgInputPerWake: number | undefined;
	/** Average uncached + cache-write input tokens (`input + cacheWrite`) per Boss wake/turn. */
	avgUncachedInputPerWake: number | undefined;
	/** Distinct completed staff tasks (falls back to completed boss tasks only if no staff tasks exist). */
	completedTasks: number;
	/** Boss scheduling USD cost divided by completed tasks. */
	costPerCompletedTask: number | undefined;
	/** Boss scheduling total tokens divided by completed tasks. */
	tokensPerCompletedTask: number | undefined;
	/** Estimated or exact tokens spent on dynamic status injections (`[Capacity]`, `[READY]`, `[Hint]`, `[Tail-alert]`, etc.). */
	statusInjectTokens: number;
	/** Estimated or exact tokens spent specifically on repeated status injections. */
	repeatedStatusTokens: number;
	/** Ratio of repeated status message tokens to Boss new input tokens (or total Boss tokens on legacy traces). */
	repeatedStatusTokenShare: number | undefined;
	/** Ratio of pure status-injection wake turns' tokens to total Boss tokens. */
	statusTurnTokenShare: number | undefined;
	/** `"exact"` when traces include `statusInjectChars`/`repeatedStatusChars`; `"estimated"` on legacy traces. */
	statusMeasurementMode: "exact" | "estimated";
	/** Count of Boss wakes that produced no state-changing action (immediate re-wait, empty non-user wake, or error). */
	noopWakes: number;
	/** `noopWakes / bossTurns`. */
	noopWakeRate: number | undefined;
	/** Total tokens consumed by no-op Boss wakes. */
	noopWakeTokens: number;
	/** Total USD cost consumed by no-op Boss wakes. */
	noopWakeCost: number;
	/** Combined review spend (`reviewer` role + Boss `diff_review` turns). */
	reviewCost: number;
	/** Combined review tokens (`reviewer` role + Boss `diff_review` turns). */
	reviewTokens: number;
	/** Combined non-review engineering execution spend (`worker` + `explorer` + `manager`). */
	devCost: number;
	/** Combined non-review engineering execution tokens (`worker` + `explorer` + `manager`). */
	devTokens: number;
	/** Total team spend across all trace records. */
	totalTeamCost: number;
	/** Total team tokens across all trace records. */
	totalTeamTokens: number;
	/** `reviewCost / totalTeamCost` (falls back to token share when USD cost is zero). */
	reviewCostShare: number | undefined;
	/** `reviewCost / devCost` (falls back to `reviewTokens / devTokens` when USD cost is zero). */
	reviewToDevRatio: number | undefined;
	/** Boss prompt cache hit rate (`cacheRead / (input + cacheRead + cacheWrite)`). */
	bossCacheHitRate: number | undefined;
	/** Overall team prompt cache hit rate across all trace records. */
	overallCacheHitRate: number | undefined;
	/** Boss uncached + cache-write input tokens (`input + cacheWrite`). */
	bossUncachedInputTokens: number;
	/** Boss actual USD spend on uncached + cache-write input tokens. */
	bossUncachedInputCost: number;
	/** Overall team uncached + cache-write input tokens. */
	overallUncachedInputTokens: number;
	/** Overall team actual USD spend on uncached + cache-write input tokens. */
	overallUncachedInputCost: number;
	/** True when every non-zero-cost record carried an explicit `usage.costBreakdown`. */
	uncachedCostExact: boolean;
	/** Count of redundant repeat verification runs on identical worktree content fingerprints. */
	duplicateVerifyRuns: number;
	/** Cumulative duration (ms) spent on those redundant repeat verification runs. */
	duplicateVerifyDurationMs: number;
	/** Total recorded verification executions (initial + repeats). */
	totalVerifyRuns: number;
	/** Total recorded verification execution duration (ms). */
	totalVerifyDurationMs: number;
}

export interface WorkflowCostSummaryRow {
	wfId: string;
	/** M13-redacted display label. */
	label: string;
	status: string;
	round: number;
	nodeCount: number;
	autoTransitions: number;
	tokens: number;
	cost: number;
	wallMs: number;
	workMs: number;
	/** Time spent waiting in member/pool queues before step execution started (ms). */
	queueMs: number;
	/** Time spent waiting on upstream dependencies before step execution started (ms). */
	upstreamWaitMs: number;
	/**
	 * Pre-start wait time on tasks that declared `dependsOn` but lacked a persisted `dependenciesSatisfiedAt`
	 * transition timestamp (e.g. legacy history records), so upstream wait vs queue wait cannot be cleanly separated.
	 */
	unclassifiedWaitMs: number;
	/** LLM inference duration reconstructed from turn traces (ms). */
	llmMs: number;
	/** Tool execution duration reconstructed between consecutive tool-calling turns (ms). */
	toolMs: number;
	/** Time spent waiting in `awaiting_settlement` for superior merge/settlement (ms). */
	settlementWaitMs: number;
	/** Time spent waiting in `blocked` for superior/human decision (ms). */
	blockedWaitMs: number;
}

/**
 * Purely objective orchestration flow & friction metrics derived from durable logs and timelines.
 * Never scores or ranks organization forms (named members vs pools vs departments vs multi-step graphs).
 */
export interface OrchestrationDiagnostics {
	/** Total Boss wake turns (`bossTurns`) and non-user event/receipt/wait wake count. */
	bossWakes: number;
	bossEventWakes: number;
	/** Boss active read/inspection query calls (`get_wf`, `worktree show/list`, `pool list`, `board read`) and turns issuing them. */
	bossActiveQueries: number;
	bossQueryTurns: number;
	/** Identical read queries repeated by Boss with no intervening state change or inbound event. */
	repeatedQueries: number;
	/** Status-injection wakes (`classifyBossTurnCategory(rec) === "status_injection"`: `tail_alert` receipts or passive re-anchored non-user wakes; excludes ordinary turns carrying a frozen cached status block). */
	repeatedStatusWakes: number;
	/** Zero-wakeup automatic internal workflow edge transitions vs explicit superior manual rework rounds. */
	autoTransitions: number;
	manualReworks: number;
	/** Staff task queueing delay before execution starts (`startedAt - createdAt`, or `now - createdAt` while still queued). */
	queuedTasks: number;
	totalQueueMs: number;
	avgQueueMs: number | undefined;
	maxQueueMs: number;
	/** Wall-clock overlap where non-dependency-blocked assignable tasks waited while at least one non-boss staff member was idle. */
	idleWithAssignableMs: number;
	idleWithAssignableShare: number | undefined;
	/** Delivered/awaiting-settlement nodes waiting on superior mechanical settlement/review. */
	stalledForSuperiorNodes: number;
	totalSuperiorWaitMs: number;
	avgSuperiorWaitMs: number | undefined;
	/** Per-workflow token & runtime rollups (ordered by tokens descending). */
	workflows: WorkflowCostSummaryRow[];
	/** Durable team-level operational event counters (notifications, syncs, conflicts, snapshots, verification expirations). */
	opsCounters?: TeamOpsCounters;
}

export interface SchedulingCostAnalysis {
	hasBossTurns: boolean;
	categories: BossSchedulingCategoryStat[];
	kpis: SchedulingEfficiencyKpis;
	orchestration?: OrchestrationDiagnostics;
}

export interface SchedulingCostInput {
	traces: readonly TokenTraceRecord[];
	metrics: readonly TaskMetricRecord[];
	tasks?: readonly InFlightTaskRecord[];
	taskHistory?: readonly TaskHistoryRecord[];
	workflows?: readonly GraphWorkflowRecord[];
	workflowHistory?: readonly GraphWorkflowHistoryRecord[];
	activity?: TeamActivitySnapshot;
	verifications?: readonly WorktreeVerificationLedger[];
	opsCounters?: TeamOpsCounters;
	now?: number;
}

const ACCEPT_MERGE_WORKTREE_ACTIONS = new Set(["merge", "drop", "sync"]);
const REVIEW_WORKTREE_ACTIONS = new Set(["show", "list"]);
const PLANNING_TOOLS = new Set(["plan", "update_wf", "update_task", "hire", "fire", "dept", "pool", "workflow", "board", "note", "bg_task"]);
const EXPLORE_TOOLS = new Set(["read", "grep", "find", "ls", "bash", "powershell"]);
const DISPATCH_TOOLS = new Set(["talk", "pause", "resume"]);
const CONTEXT_ONLY_TOOLS = new Set(["wait", "compress", "absorb", "decompress", "search_context", "acp_status", "acp_cache", "acp_rule", "acp_retire", "acp_rewrite"]);

function isBossRecord(rec: TokenTraceRecord): boolean {
	return rec.agent.name === "boss" || rec.agent.role === "boss";
}

function uncachedInputCostOf(rec: TokenTraceRecord): { cost: number; exact: boolean } {
	const u = rec.usage;
	if (u.costBreakdown) {
		return {
			cost: Math.max(0, u.costBreakdown.input) + Math.max(0, u.costBreakdown.cacheWrite),
			exact: true,
		};
	}
	if (u.cost <= 0) return { cost: 0, exact: true };
	const uncachedTokens = Math.max(0, u.input) + Math.max(0, u.cacheWrite);
	if (u.total <= 0 || uncachedTokens <= 0) return { cost: 0, exact: false };
	return {
		cost: u.cost * Math.min(1, uncachedTokens / u.total),
		exact: false,
	};
}

/**
 * Classify a single Boss `kind === "turn"` trace into one primary scheduling category.
 * Categories are mutually exclusive so sums across categories equal total Boss turn usage/cost.
 */
export function classifyBossTurnCategory(rec: TokenTraceRecord): BossSchedulingCategoryKey {
	const calls = rec.action.toolCalls;
	const trigger = rec.trigger;

	// 1. Acceptance & merge
	const hasAcceptMerge = calls.some(
		(tc) =>
			tc.name === "finish_wf" ||
			tc.name === "finish_task" ||
			(tc.name === "worktree" && tc.subAction !== undefined && ACCEPT_MERGE_WORKTREE_ACTIONS.has(tc.subAction)),
	);
	if (hasAcceptMerge) return "accept_merge";

	// 2. Diff & independent review
	const hasDiffReview =
		calls.some(
			(tc) =>
				tc.name === "review_task" ||
				tc.name === "rework_task" ||
				(tc.name === "create_wf" && tc.subAction === "rework") ||
				(tc.name === "create_task" && (tc.subAction === "review" || tc.subAction === "batch_review")) ||
				(tc.name === "worktree" && (!tc.subAction || REVIEW_WORKTREE_ACTIONS.has(tc.subAction))),
		) ||
		(trigger.kind === "tool_result" && trigger.from === "worktree");
	if (hasDiffReview) return "diff_review";

	// 3. Task dispatch & staff messaging
	const hasDispatch = calls.some(
		(tc) =>
			(tc.name === "create_wf" && tc.subAction !== "boss" && tc.subAction !== "preview") ||
			(tc.name === "create_task" && tc.subAction !== "boss") ||
			DISPATCH_TOOLS.has(tc.name),
	);
	if (hasDispatch) return "dispatch";

	// 4. Planning, team structure & pre-dispatch repo exploration
	const isReportLikeWake =
		trigger.kind === "report" ||
		(trigger.kind === "receipt" && trigger.from !== "tail_alert") ||
		trigger.kind === "handover";
	const hasPlanning = calls.some(
		(tc) =>
			PLANNING_TOOLS.has(tc.name) ||
			(tc.name === "create_wf" && (tc.subAction === "boss" || tc.subAction === "preview")) ||
			(tc.name === "create_task" && tc.subAction === "boss") ||
			(!isReportLikeWake && EXPLORE_TOOLS.has(tc.name) && trigger.from !== "get_task" && trigger.from !== "get_wf"),
	);
	if (hasPlanning) return "planning";

	// 5. Dynamic/repeated status injection wakes
	// A frozen live status block is counted in repeatedStatusChars on every turn, so a raw
	// repeated/inbound ratio is not a status-injection signal for ordinary wakes; using it would
	// swallow user_comm, read_reports and wait_wake turns. Only an explicit alert receipt (or a
	// passive re-anchored turn) counts as a status-injection wake.
	const isStatusAlertWake = trigger.kind === "receipt" && trigger.from === "tail_alert";
	const onlyPassiveTools =
		calls.length === 0 || calls.every((tc) => CONTEXT_ONLY_TOOLS.has(tc.name) || tc.name === "get_wf" || tc.name === "get_task");
	if (
		isStatusAlertWake ||
		(rec.cache?.ordonReanchored === true && onlyPassiveTools && trigger.kind !== "user")
	) {
		return "status_injection";
	}

	// 6. Reading delivery reports, receipts & task status
	const hasReportRead =
		isReportLikeWake ||
		calls.some((tc) => tc.name === "get_wf" || tc.name === "get_task") ||
		(trigger.kind === "tool_result" && (trigger.from === "get_wf" || trigger.from === "get_task"));
	if (hasReportRead) return "read_reports";

	// 7. Wait & wake-up cycles
	if (calls.some((tc) => tc.name === "wait") || trigger.kind === "wait_timeout") {
		return "wait_wake";
	}

	// 8. User communication (and remaining direct text replies)
	return "user_comm";
}

/**
 * Determine whether a Boss turn was a no-op / ineffective wake (no state-changing work performed).
 */
export function isNoopBossWake(rec: TokenTraceRecord): boolean {
	if (rec.kind !== "turn") return false;
	const stop = rec.action.stopReason;
	if (stop === "error" || stop === "aborted") return true;

	const calls = rec.action.toolCalls;
	const trigger = rec.trigger;
	const onlyWait = calls.length > 0 && calls.every((tc) => tc.name === "wait");

	// Empty synthetic user wake that immediately goes back to wait
	if (trigger.kind === "user") {
		if (onlyWait && rec.action.textChars < 40 && (trigger.inboundChars ?? 0) === 0) return true;
		return false;
	}

	// Non-user wake that produced no tool calls and minimal/no text
	if (calls.length === 0 && rec.action.textChars < 80) {
		return true;
	}

	// Woken by timeout / tail-alert / generic receipt / unknown and immediately called wait without any action
	if (
		onlyWait &&
		(trigger.kind === "wait_timeout" ||
			trigger.kind === "unknown" ||
			(trigger.kind === "receipt" && (trigger.from === "tail_alert" || trigger.from === "system")))
	) {
		return true;
	}

	return false;
}

function countCompletedTasks(
	metrics: readonly TaskMetricRecord[],
	taskHistory: readonly TaskHistoryRecord[] | undefined,
): number {
	const staffById = new Map<string, string>();
	const bossById = new Map<string, string>();

	for (const m of metrics) {
		if (!m.taskId) continue;
		if (m.member === "boss") bossById.set(m.taskId, m.status);
		else staffById.set(m.taskId, m.status);
	}
	// Closed tasks: the durable history outcome is authoritative — a late/partial metrics
	// append (or a cleared row leaving status `unknown`) must not shadow a `done` close.
	for (const h of latestTaskHistoryByTaskId(taskHistory).values()) {
		if (h.target === "boss") bossById.set(h.taskId, h.outcome);
		else staffById.set(h.taskId, h.outcome);
	}

	let staffDone = 0;
	for (const status of staffById.values()) {
		if (status === "done") staffDone += 1;
	}
	if (staffDone > 0) return staffDone;

	let bossDone = 0;
	for (const status of bossById.values()) {
		if (status === "done") bossDone += 1;
	}
	return bossDone;
}

export function summarizeDuplicateVerifications(
	verifications: readonly WorktreeVerificationLedger[] | undefined,
	taskHistory: readonly TaskHistoryRecord[] | undefined,
): {
	duplicateVerifyRuns: number;
	duplicateVerifyDurationMs: number;
	totalVerifyRuns: number;
	totalVerifyDurationMs: number;
} {
	let duplicateVerifyRuns = 0;
	let duplicateVerifyDurationMs = 0;
	let totalVerifyRuns = 0;
	let totalVerifyDurationMs = 0;

	// Group across ledgers by identical `(fingerprint, relCwd, normalizedCommand)` to also catch cross-task repeats (e.g. worker + reviewer).
	const byContentAndCmd = new Map<string, Array<{ at: number; durationMs: number }>>();
	const liveTaskIds = new Set<string>();
	const nonNegative = (value: number | undefined): number =>
		typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

	for (const ledger of verifications ?? []) {
		liveTaskIds.add(ledger.taskId);
		const stats = summarizeVerificationStats(ledger);
		totalVerifyRuns += stats.totalVerifyRuns;
		totalVerifyDurationMs += stats.totalVerifyDurationMs;
		duplicateVerifyRuns += stats.duplicateVerifyRuns;
		duplicateVerifyDurationMs += stats.duplicateVerifyDurationMs;

		for (const entry of ledger.entries) {
			if (!entry.fingerprint) continue;
			const key = `${entry.fingerprint}\0${entry.relCwd}\0${entry.normalizedCommand}`;
			let list = byContentAndCmd.get(key);
			if (!list) {
				list = [];
				byContentAndCmd.set(key, list);
			}
			list.push({ at: entry.firstAt && entry.firstAt > 0 ? entry.firstAt : entry.at, durationMs: Math.max(0, entry.durationMs) });
		}
	}

	// Closed tasks no longer have a ledger: their aggregate numbers were folded into task history before cleanup.
	// Resolve each taskId to its authoritative terminal row (latest finishedAt) so duplicate history rows are not double-counted.
	for (const record of latestTaskHistoryByTaskId(taskHistory).values()) {
		if (!record.taskId || liveTaskIds.has(record.taskId)) continue;
		const runs = Math.floor(nonNegative(record.totalVerifyRuns));
		if (runs <= 0) continue;
		totalVerifyRuns += runs;
		totalVerifyDurationMs += nonNegative(record.totalVerifyDurationMs);
		duplicateVerifyRuns += Math.min(runs, Math.floor(nonNegative(record.duplicateVerifyRuns)));
		duplicateVerifyDurationMs += nonNegative(record.duplicateVerifyDurationMs);
	}

	for (const list of byContentAndCmd.values()) {
		if (list.length <= 1) continue;
		list.sort((a, b) => a.at - b.at);
		for (let i = 1; i < list.length; i += 1) {
			duplicateVerifyRuns += 1;
			duplicateVerifyDurationMs += list[i]!.durationMs;
		}
	}

	return {
		duplicateVerifyRuns,
		duplicateVerifyDurationMs,
		totalVerifyRuns,
		totalVerifyDurationMs,
	};
}

/**
 * Compute Boss scheduling cost breakdown (8 mutually exclusive categories) and all 7 scheduling efficiency KPIs.
 */
export function analyzeSchedulingCost(input: SchedulingCostInput): SchedulingCostAnalysis {
	const buckets = new Map<BossSchedulingCategoryKey, BossSchedulingCategoryStat>();
	for (const key of BOSS_SCHEDULING_CATEGORY_ORDER) {
		buckets.set(key, {
			key,
			turns: 0,
			tokens: 0,
			inputTokens: 0,
			uncachedInputTokens: 0,
			outputTokens: 0,
			cost: 0,
			tokenShare: 0,
			costShare: 0,
		});
	}

	let bossTurns = 0;
	let bossTotalTokens = 0;
	let bossTotalCost = 0;
	let bossTurnPromptTokens = 0;
	let bossTurnUncachedInputTokens = 0;
	let bossInput = 0;
	let bossCacheRead = 0;
	let bossCacheWrite = 0;
	let bossUncachedInputCost = 0;

	let overallInput = 0;
	let overallCacheRead = 0;
	let overallCacheWrite = 0;
	let overallUncachedInputCost = 0;
	let uncachedCostExact = true;

	let totalStatusInjectChars = 0;
	let totalRepeatedStatusChars = 0;
	let hasExactStatusFields = false;

	let noopWakes = 0;
	let noopWakeTokens = 0;
	let noopWakeCost = 0;

	let reviewCost = 0;
	let reviewTokens = 0;
	let devCost = 0;
	let devTokens = 0;
	let totalTeamCost = 0;
	let totalTeamTokens = 0;

	for (const rec of input.traces) {
		const u = rec.usage;
		const recInput = Math.max(0, u.input);
		const recCacheRead = Math.max(0, u.cacheRead);
		const recCacheWrite = Math.max(0, u.cacheWrite);
		const recOutput = Math.max(0, u.output);
		const recTotal = Math.max(0, u.total);
		const recCost = Math.max(0, u.cost);

		overallInput += recInput;
		overallCacheRead += recCacheRead;
		overallCacheWrite += recCacheWrite;
		totalTeamCost += recCost;
		totalTeamTokens += recTotal;

		const uncached = uncachedInputCostOf(rec);
		overallUncachedInputCost += uncached.cost;
		if (!uncached.exact) uncachedCostExact = false;

		if (isBossRecord(rec)) {
			bossInput += recInput;
			bossCacheRead += recCacheRead;
			bossCacheWrite += recCacheWrite;
			bossUncachedInputCost += uncached.cost;

			if (rec.kind === "turn") {
				bossTurns += 1;
				bossTotalTokens += recTotal;
				bossTotalCost += recCost;
				bossTurnPromptTokens += recInput + recCacheRead + recCacheWrite;
				bossTurnUncachedInputTokens += recInput + recCacheWrite;

				const cat = classifyBossTurnCategory(rec);
				const b = buckets.get(cat)!;
				b.turns += 1;
				b.tokens += recTotal;
				b.inputTokens += recInput + recCacheRead + recCacheWrite;
				b.uncachedInputTokens += recInput + recCacheWrite;
				b.outputTokens += recOutput;
				b.cost += recCost;

				if (cat === "diff_review") {
					reviewCost += recCost;
					reviewTokens += recTotal;
				}

				if (rec.trigger.statusInjectChars !== undefined || rec.trigger.repeatedStatusChars !== undefined) {
					hasExactStatusFields = true;
					totalStatusInjectChars += Math.max(0, rec.trigger.statusInjectChars ?? 0);
					totalRepeatedStatusChars += Math.max(0, rec.trigger.repeatedStatusChars ?? 0);
				}

				if (isNoopBossWake(rec)) {
					noopWakes += 1;
					noopWakeTokens += recTotal;
					noopWakeCost += recCost;
				}
			}
		} else if (rec.agent.role === "reviewer") {
			reviewCost += recCost;
			reviewTokens += recTotal;
		} else {
			devCost += recCost;
			devTokens += recTotal;
		}
	}

	const categories: BossSchedulingCategoryStat[] = [];
	for (const key of BOSS_SCHEDULING_CATEGORY_ORDER) {
		const b = buckets.get(key)!;
		b.tokenShare = bossTotalTokens > 0 ? b.tokens / bossTotalTokens : 0;
		b.costShare = bossTotalCost > 0 ? b.cost / bossTotalCost : 0;
		categories.push(b);
	}

	const bossUncachedInputTokens = bossInput + bossCacheWrite;
	const overallUncachedInputTokens = overallInput + overallCacheWrite;
	const completedTasks = countCompletedTasks(input.metrics, input.taskHistory);

	const statusBucket = buckets.get("status_injection")!;
	const statusTurnTokenShare = bossTotalTokens > 0 ? statusBucket.tokens / bossTotalTokens : undefined;

	const statusMeasurementMode: "exact" | "estimated" = hasExactStatusFields ? "exact" : "estimated";
	const statusInjectTokens = hasExactStatusFields
		? Math.round(totalStatusInjectChars / 4)
		: statusBucket.uncachedInputTokens || statusBucket.tokens;
	const repeatedStatusTokens = hasExactStatusFields
		? Math.round(totalRepeatedStatusChars / 4)
		: statusBucket.tokens;
	const repeatedDenom = hasExactStatusFields
		? bossUncachedInputTokens > 0
			? bossUncachedInputTokens
			: bossTotalTokens
		: bossTotalTokens;
	const repeatedStatusTokenShare =
		bossTurns > 0 && repeatedDenom > 0 ? Math.min(1, repeatedStatusTokens / repeatedDenom) : undefined;

	const reviewCostShare =
		totalTeamCost > 0
			? reviewCost / totalTeamCost
			: totalTeamTokens > 0
				? reviewTokens / totalTeamTokens
				: undefined;
	const reviewToDevRatio =
		devCost > 0 ? reviewCost / devCost : devTokens > 0 ? reviewTokens / devTokens : undefined;

	const verifyStats = summarizeDuplicateVerifications(input.verifications, input.taskHistory);
	const orchestration = computeOrchestrationDiagnostics(input, bossTurns);

	return {
		hasBossTurns: bossTurns > 0,
		categories,
		kpis: {
			bossTurns,
			bossTotalTokens,
			bossTotalCost,
			avgInputPerWake: bossTurns > 0 ? bossTurnPromptTokens / bossTurns : undefined,
			avgUncachedInputPerWake: bossTurns > 0 ? bossTurnUncachedInputTokens / bossTurns : undefined,
			completedTasks,
			costPerCompletedTask: completedTasks > 0 && bossTurns > 0 ? bossTotalCost / completedTasks : undefined,
			tokensPerCompletedTask: completedTasks > 0 && bossTurns > 0 ? bossTotalTokens / completedTasks : undefined,
			statusInjectTokens,
			repeatedStatusTokens,
			repeatedStatusTokenShare,
			statusTurnTokenShare,
			statusMeasurementMode,
			noopWakes,
			noopWakeRate: bossTurns > 0 ? noopWakes / bossTurns : undefined,
			noopWakeTokens,
			noopWakeCost,
			reviewCost,
			reviewTokens,
			devCost,
			devTokens,
			totalTeamCost,
			totalTeamTokens,
			reviewCostShare,
			reviewToDevRatio,
			bossCacheHitRate: cacheHitRate({ input: bossInput, cacheRead: bossCacheRead, cacheWrite: bossCacheWrite }),
			overallCacheHitRate: cacheHitRate({ input: overallInput, cacheRead: overallCacheRead, cacheWrite: overallCacheWrite }),
			bossUncachedInputTokens,
			bossUncachedInputCost,
			overallUncachedInputTokens,
			overallUncachedInputCost,
			uncachedCostExact,
			...verifyStats,
		},
		orchestration,
	};
}

const INBOUND_EVENT_TRIGGERS = new Set(["user", "receipt", "report", "talk", "handover"]);
const MUTATING_BOSS_TOOLS = new Set([
	"update_wf",
	"finish_wf",
	"create_task",
	"update_task",
	"rework_task",
	"finish_task",
	"hire",
	"fire",
	"dept",
	"note",
	"talk",
	"pause",
	"resume",
	"bg_task",
]);

function isBossActiveQueryCall(tc: TokenTraceToolCall): boolean {
	if (tc.name === "get_wf" || tc.name === "get_task") return true;
	if (tc.name === "worktree" && (!tc.subAction || REVIEW_WORKTREE_ACTIONS.has(tc.subAction))) return true;
	if (tc.name === "pool" && tc.subAction === "list") return true;
	if (tc.name === "board" && tc.subAction === "read") return true;
	return false;
}

function isBossStateMutatingCall(tc: TokenTraceToolCall): boolean {
	if (tc.name === "create_wf") return tc.subAction !== "preview";
	if (MUTATING_BOSS_TOOLS.has(tc.name)) return true;
	if (tc.name === "worktree" && tc.subAction !== undefined && !REVIEW_WORKTREE_ACTIONS.has(tc.subAction)) return true;
	if (tc.name === "pool" && tc.subAction !== undefined && tc.subAction !== "list") return true;
	if (tc.name === "board" && tc.subAction !== undefined && tc.subAction !== "read") return true;
	return false;
}

function mergeIntervals(spans: ReadonlyArray<readonly [number, number]>): Array<[number, number]> {
	const valid = spans.filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e > s);
	if (valid.length === 0) return [];
	valid.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	const merged: Array<[number, number]> = [[valid[0]![0], valid[0]![1]]];
	for (let i = 1; i < valid.length; i += 1) {
		const [s, e] = valid[i]!;
		const last = merged[merged.length - 1]!;
		if (s <= last[1]) {
			if (e > last[1]) last[1] = e;
		} else {
			merged.push([s, e]);
		}
	}
	return merged;
}

function intersectIntervals(
	a: ReadonlyArray<readonly [number, number]>,
	b: ReadonlyArray<readonly [number, number]>,
): Array<[number, number]> {
	const out: Array<[number, number]> = [];
	let i = 0;
	let j = 0;
	while (i < a.length && j < b.length) {
		const [as, ae] = a[i]!;
		const [bs, be] = b[j]!;
		const s = Math.max(as, bs);
		const e = Math.min(ae, be);
		if (e > s) out.push([s, e]);
		if (ae < be) i += 1;
		else j += 1;
	}
	return out;
}

function sumIntervalMs(spans: ReadonlyArray<readonly [number, number]>): number {
	let total = 0;
	for (const [s, e] of spans) total += Math.max(0, e - s);
	return total;
}

function reliableQuerySignature(tc: TokenTraceToolCall): string | undefined {
	if (tc.name === "get_wf" || tc.name === "get_task") {
		const sub = tc.subAction ?? "overview";
		const fmt = tc.format ?? "text";
		if (sub === "task") {
			if (!tc.taskId) return undefined;
			return `${tc.name}:${sub}:${tc.taskId}:${fmt}`;
		}
		if (sub === "profiles") {
			if (!tc.target && tc.argsChars > 26) return undefined;
			return `${tc.name}:${sub}:${tc.target ?? ""}:${fmt}:${tc.argsChars}`;
		}
		return `${tc.name}:${sub}:${fmt}:${tc.argsChars}`;
	}
	if (tc.name === "worktree") {
		const sub = tc.subAction ?? "list";
		if (sub === "show") {
			if (!tc.taskId) return undefined;
			return `${tc.name}:${sub}:${tc.taskId}:${tc.format ?? "default"}:${tc.argsChars}`;
		}
		return `${tc.name}:${sub}:${tc.argsChars}`;
	}
	if (tc.name === "board") {
		if (!tc.target && tc.argsChars > 24) return undefined;
		return `${tc.name}:${tc.subAction ?? "read"}:${tc.target ?? ""}:${tc.argsChars}`;
	}
	if (tc.name === "pool") {
		return `${tc.name}:${tc.subAction ?? "list"}:${tc.target ?? ""}:${tc.argsChars}`;
	}
	return undefined;
}

function computeOrchestrationDiagnostics(input: SchedulingCostInput, bossWakes: number): OrchestrationDiagnostics {
	const now = input.now ?? Date.now();

	// 1-3) Boss event wakes, active queries, repeated identical queries & repeated status wakes
	const bossTurnRecords = input.traces
		.filter((rec) => rec.kind === "turn" && isBossRecord(rec))
		.sort((a, b) => a.ts - b.ts);
	let bossEventWakes = 0;
	let bossActiveQueries = 0;
	let bossQueryTurns = 0;
	let repeatedQueries = 0;
	let repeatedStatusWakes = 0;
	const seenQueriesSinceChange = new Set<string>();

	for (const rec of bossTurnRecords) {
		if (rec.trigger.kind !== "user") bossEventWakes += 1;
		if (INBOUND_EVENT_TRIGGERS.has(rec.trigger.kind)) {
			seenQueriesSinceChange.clear();
		}
		if (classifyBossTurnCategory(rec) === "status_injection") {
			repeatedStatusWakes += 1;
		}
		let turnHadQuery = false;
		for (const tc of rec.action.toolCalls) {
			if (isBossActiveQueryCall(tc)) {
				turnHadQuery = true;
				bossActiveQueries += 1;
				const sig = reliableQuerySignature(tc);
				if (sig !== undefined) {
					if (seenQueriesSinceChange.has(sig)) repeatedQueries += 1;
					else seenQueriesSinceChange.add(sig);
				}
			} else if (isBossStateMutatingCall(tc)) {
				seenQueriesSinceChange.clear();
			}
		}
		if (turnHadQuery) bossQueryTurns += 1;
	}

	// Collect workflow step task IDs & known agent roles up front so auto-closing tasks never count as superior-wait stalls.
	const workflowStepTaskIds = new Set<string>();
	const recordStepId = (tid: string | undefined): void => {
		const clean = tid?.trim();
		if (clean) workflowStepTaskIds.add(clean);
	};
	for (const wf of input.workflows ?? []) {
		for (const n of Object.values(wf.nodes)) {
			recordStepId(n.taskId);
			for (const hid of n.historyTaskIds ?? []) recordStepId(hid);
		}
		for (const round of wf.roundsHistory ?? []) {
			for (const ns of round.nodeSummary) {
				recordStepId(ns.taskId);
				for (const hid of ns.historyTaskIds ?? []) recordStepId(hid);
			}
		}
	}
	for (const h of input.workflowHistory ?? []) {
		for (const ns of h.nodeSummary) {
			recordStepId(ns.taskId);
			for (const hid of ns.historyTaskIds ?? []) recordStepId(hid);
		}
		for (const round of h.roundsHistory ?? []) {
			for (const ns of round.nodeSummary) {
				recordStepId(ns.taskId);
				for (const hid of ns.historyTaskIds ?? []) recordStepId(hid);
			}
		}
	}
	const agentRoleByName = new Map<string, string>();
	for (const rec of input.traces) {
		if (rec.agent.name && rec.agent.role) agentRoleByName.set(rec.agent.name, rec.agent.role);
	}

	// 5-7) Staff task queueing, assignable×idle overlap, and superior-wait stall accounting
	interface UnifiedTaskTiming {
		taskId: string;
		target: string;
		createdAt: number;
		dependenciesSatisfiedAt?: number;
		startedAt?: number;
		deliveredAt?: number;
		finishedAt?: number;
		isLive: boolean;
		state: string;
		waitingPool: boolean;
		waitingDependency: boolean;
		hasDependsOn: boolean;
		workflowId?: string;
		reviewOf?: string;
		targetRole?: string;
	}
	const classifyTaskPreStartWait = (
		t: UnifiedTaskTiming,
		waitEnd: number,
	): { upstreamMs: number; queueMs: number; unclassifiedMs: number; queueStart: number } => {
		const total = Math.max(0, waitEnd - t.createdAt);
		if (total === 0) return { upstreamMs: 0, queueMs: 0, unclassifiedMs: 0, queueStart: t.createdAt };
		if (t.waitingDependency) {
			return { upstreamMs: total, queueMs: 0, unclassifiedMs: 0, queueStart: waitEnd };
		}
		if (t.dependenciesSatisfiedAt !== undefined) {
			const sat = Math.max(t.createdAt, Math.min(t.dependenciesSatisfiedAt, waitEnd));
			return {
				upstreamMs: sat - t.createdAt,
				queueMs: waitEnd - sat,
				unclassifiedMs: 0,
				queueStart: sat,
			};
		}
		if (!t.hasDependsOn) {
			return { upstreamMs: 0, queueMs: total, unclassifiedMs: 0, queueStart: t.createdAt };
		}
		if (t.isLive && t.waitingPool) {
			// Pool task whose `dependsOn` gates have not been satisfied yet (`dependenciesSatisfiedAt` not stamped).
			return { upstreamMs: total, queueMs: 0, unclassifiedMs: 0, queueStart: waitEnd };
		}
		// Legacy record (declared `dependsOn`, no longer waiting, no `dependenciesSatisfiedAt`): keep unclassified
		// rather than fabricating an upstream-only or queue-only attribution.
		return { upstreamMs: 0, queueMs: 0, unclassifiedMs: total, queueStart: waitEnd };
	};
	const taskById = new Map<string, UnifiedTaskTiming>();
	// Authoritative terminal row per taskId (latest finishedAt), independent of raw history order; live tasks below still override.
	for (const h of latestTaskHistoryByTaskId(input.taskHistory).values()) {
		if (!h.taskId || h.target === "boss") continue;
		taskById.set(h.taskId, {
			taskId: h.taskId,
			target: h.target,
			createdAt: h.createdAt,
			...(h.dependenciesSatisfiedAt !== undefined ? { dependenciesSatisfiedAt: h.dependenciesSatisfiedAt } : {}),
			...(h.startedAt !== undefined ? { startedAt: h.startedAt } : {}),
			...(h.deliveredAt !== undefined ? { deliveredAt: h.deliveredAt } : {}),
			finishedAt: h.finishedAt,
			isLive: false,
			state: h.outcome,
			waitingPool: false,
			waitingDependency: false,
			hasDependsOn: Boolean(h.dependsOn && h.dependsOn.length > 0),
			...(h.reviewOf ? { reviewOf: h.reviewOf } : {}),
			...(h.targetRole ? { targetRole: h.targetRole } : {}),
		});
	}
	for (const t of input.tasks ?? []) {
		if (!t.taskId || t.target === "boss") continue;
		taskById.set(t.taskId, {
			taskId: t.taskId,
			target: t.target,
			createdAt: t.createdAt,
			...(t.dependenciesSatisfiedAt !== undefined ? { dependenciesSatisfiedAt: t.dependenciesSatisfiedAt } : {}),
			...(t.startedAt !== undefined ? { startedAt: t.startedAt } : {}),
			...(t.deliveredAt !== undefined ? { deliveredAt: t.deliveredAt } : {}),
			isLive: true,
			state: t.state,
			waitingPool: t.waitingPool === true,
			waitingDependency: t.waitingDependency === true,
			hasDependsOn: Boolean(t.dependsOn && t.dependsOn.length > 0),
			...(t.workflowId ? { workflowId: t.workflowId } : {}),
			...(t.reviewOf ? { reviewOf: t.reviewOf } : {}),
		});
	}

	let queuedTasks = 0;
	let totalQueueMs = 0;
	let maxQueueMs = 0;
	const assignableSpans: Array<[number, number]> = [];
	let stalledForSuperiorNodes = 0;
	let totalSuperiorWaitMs = 0;

	for (const t of taskById.values()) {
		if (t.createdAt > 0) {
			let waitEnd: number | undefined;
			if (t.startedAt !== undefined && t.startedAt > t.createdAt) {
				waitEnd = t.startedAt;
			} else if (t.isLive && t.startedAt === undefined && (t.state === "queued" || t.waitingPool || t.waitingDependency)) {
				waitEnd = Math.max(t.createdAt, now);
			}
			if (waitEnd !== undefined && waitEnd > t.createdAt) {
				const split = classifyTaskPreStartWait(t, waitEnd);
				if (split.queueMs > 0) {
					queuedTasks += 1;
					totalQueueMs += split.queueMs;
					if (split.queueMs > maxQueueMs) maxQueueMs = split.queueMs;
					assignableSpans.push([split.queueStart, waitEnd]);
				}
			}
		}

		// Auto-closing tasks (workflow steps, review tasks, explorer tasks) finish when their turn ends,
		// not when a superior intervenes; workflow-level settlement waits are accounted for below.
		const isAutoClosing = Boolean(
			t.workflowId ||
				workflowStepTaskIds.has(t.taskId) ||
				t.reviewOf ||
				t.targetRole === "explorer" ||
				agentRoleByName.get(t.target) === "explorer",
		);
		if (!isAutoClosing && t.deliveredAt !== undefined && t.deliveredAt > 0) {
			const end = t.finishedAt ?? (t.isLive && t.state === "pending_review" ? now : undefined);
			if (end !== undefined && end > t.deliveredAt) {
				stalledForSuperiorNodes += 1;
				totalSuperiorWaitMs += end - t.deliveredAt;
			}
		}
	}

	// Intersect assignable-work spans with non-boss staff idle spans (clipped to activeSpans so silent gaps are excluded).
	let idleWithAssignableMs = 0;
	const activity = input.activity;
	if (assignableSpans.length > 0 && activity && activity.hasTimeline) {
		const mergedAssignable = mergeIntervals(assignableSpans);
		const staffIdleRaw: Array<[number, number]> = [];
		for (const ag of activity.agents) {
			if (ag.isBoss) continue;
			for (const seg of ag.segments) {
				if (seg.state === "idle" && seg.end > seg.start) {
					staffIdleRaw.push([seg.start, seg.end]);
				}
			}
		}
		const mergedIdle = mergeIntervals(staffIdleRaw);
		let overlap = intersectIntervals(mergedAssignable, mergedIdle);
		if (activity.activeSpans.length > 0 && overlap.length > 0) {
			overlap = intersectIntervals(overlap, mergeIntervals(activity.activeSpans));
		}
		idleWithAssignableMs = sumIntervalMs(overlap);
	}
	const idleWithAssignableShare =
		activity && activity.effectiveWallMs > 0
			? Math.min(1, idleWithAssignableMs / activity.effectiveWallMs)
			: undefined;

	// 4 & 8) Workflow automatic transitions, manual reworks, live settlement stalls, and per-workflow token/runtime rollups
	const MAX_TOOL_GAP_MS = 30 * 60_000;
	const traceByTask = new Map<string, { tokens: number; cost: number; durationMs: number; llmMs: number; toolMs: number }>();
	const tracesByTaskAgent = new Map<string, TokenTraceRecord[]>();
	for (const rec of input.traces) {
		const tid = rec.taskId?.trim();
		if (!tid) continue;
		const prev = traceByTask.get(tid) ?? { tokens: 0, cost: 0, durationMs: 0, llmMs: 0, toolMs: 0 };
		const dur = Math.max(0, rec.durationMs ?? 0);
		prev.tokens += Math.max(0, rec.usage.total);
		prev.cost += Math.max(0, rec.usage.cost);
		prev.durationMs += dur;
		if (rec.kind === "turn") prev.llmMs += dur;
		traceByTask.set(tid, prev);
		if (rec.kind === "turn") {
			const key = `${tid}\0${rec.agent.name}`;
			const arr = tracesByTaskAgent.get(key) ?? [];
			arr.push(rec);
			tracesByTaskAgent.set(key, arr);
		}
	}
	for (const [key, list] of tracesByTaskAgent) {
		if (list.length < 2) continue;
		const tid = key.slice(0, key.indexOf("\0"));
		const bucket = traceByTask.get(tid);
		if (!bucket) continue;
		list.sort((a, b) => a.ts - b.ts);
		for (let i = 0; i < list.length - 1; i++) {
			const cur = list[i]!;
			const next = list[i + 1]!;
			const hasRealTool = cur.action.toolCalls.some((tc) => tc.name !== "wait");
			if (!hasRealTool) continue;
			const nextStart = next.ts - Math.max(0, next.durationMs ?? 0);
			const gap = nextStart - cur.ts;
			if (gap > 0 && gap <= MAX_TOOL_GAP_MS) {
				bucket.toolMs += gap;
			}
		}
	}
	const metricByTask = new Map<string, { tokens: number; cost: number; durationMs: number }>();
	for (const m of input.metrics) {
		if (!m.taskId) continue;
		const prev = metricByTask.get(m.taskId) ?? { tokens: 0, cost: 0, durationMs: 0 };
		prev.tokens += Math.max(0, m.usage?.total ?? 0);
		prev.cost += Math.max(0, m.cost ?? 0);
		prev.durationMs += Math.max(0, m.durationMs ?? 0);
		metricByTask.set(m.taskId, prev);
	}

	const liveById = new Map<string, GraphWorkflowRecord>();
	for (const wf of input.workflows ?? []) {
		if (wf.id) liveById.set(wf.id, wf);
	}
	const histById = new Map<string, GraphWorkflowHistoryRecord>();
	for (const h of input.workflowHistory ?? []) {
		if (h.id && !liveById.has(h.id)) histById.set(h.id, h);
	}

	const taskIdsByWf = new Map<string, Set<string>>();
	const addWfTaskId = (wfId: string, tid: string | undefined): void => {
		const clean = tid?.trim();
		if (!clean) return;
		let set = taskIdsByWf.get(wfId);
		if (!set) {
			set = new Set();
			taskIdsByWf.set(wfId, set);
		}
		set.add(clean);
	};
	for (const t of taskById.values()) {
		if (t.workflowId) addWfTaskId(t.workflowId, t.taskId);
	}

	let autoTransitions = 0;
	let manualReworks = 0;
	const workflows: WorkflowCostSummaryRow[] = [];

	const sumWorkflowUsage = (
		wfId: string,
	): {
		tokens: number;
		cost: number;
		workMs: number;
		queueMs: number;
		upstreamWaitMs: number;
		unclassifiedWaitMs: number;
		llmMs: number;
		toolMs: number;
	} => {
		const ids = taskIdsByWf.get(wfId);
		if (!ids || ids.size === 0) {
			return { tokens: 0, cost: 0, workMs: 0, queueMs: 0, upstreamWaitMs: 0, unclassifiedWaitMs: 0, llmMs: 0, toolMs: 0 };
		}
		let tokens = 0;
		let cost = 0;
		let workMs = 0;
		let queueMs = 0;
		let upstreamWaitMs = 0;
		let unclassifiedWaitMs = 0;
		let llmMs = 0;
		let toolMs = 0;
		for (const tid of ids) {
			const tr = traceByTask.get(tid);
			const met = metricByTask.get(tid);
			// Traces and settled metrics describe the same task usage, and traces may be partial after rotation,
			// so take the larger side as the most complete view instead of replacing or adding them.
			tokens += Math.max(met?.tokens ?? 0, tr?.tokens ?? 0);
			cost += Math.max(met?.cost ?? 0, tr?.cost ?? 0);
			if (tr) {
				llmMs += tr.llmMs;
				toolMs += tr.toolMs;
			}
			const activeSpan = tr ? tr.llmMs + tr.toolMs : 0;
			workMs += Math.max(met?.durationMs ?? 0, tr?.durationMs ?? 0, activeSpan);
			const t = taskById.get(tid);
			if (t && t.createdAt > 0) {
				let waitEnd: number | undefined;
				if (t.startedAt !== undefined && t.startedAt > t.createdAt) {
					waitEnd = t.startedAt;
				} else if (t.isLive && t.startedAt === undefined && (t.state === "queued" || t.waitingPool || t.waitingDependency)) {
					waitEnd = Math.max(t.createdAt, now);
				}
				if (waitEnd !== undefined && waitEnd > t.createdAt) {
					const split = classifyTaskPreStartWait(t, waitEnd);
					upstreamWaitMs += split.upstreamMs;
					queueMs += split.queueMs;
					unclassifiedWaitMs += split.unclassifiedMs;
				}
			}
		}
		return { tokens, cost, workMs, queueMs, upstreamWaitMs, unclassifiedWaitMs, llmMs, toolMs };
	};

	for (const wf of liveById.values()) {
		addWfTaskId(wf.id, wf.id);
		const nodeSet = new Set(wf.nodeOrder);
		let edgeRuns = 0;
		for (const e of wf.edges) {
			if (!nodeSet.has(e.from)) continue;
			edgeRuns += Math.max(0, wf.edgeStates[e.id]?.runs ?? 0);
		}
		for (const id of wf.nodeOrder) {
			const n = Object.hasOwn(wf.nodes, id) ? wf.nodes[id] : undefined;
			if (!n) continue;
			addWfTaskId(wf.id, n.taskId);
			for (const hid of n.historyTaskIds ?? []) addWfTaskId(wf.id, hid);
		}
		let priorAuto = 0;
		for (const round of wf.roundsHistory ?? []) {
			let roundActs = 0;
			for (const ns of round.nodeSummary) {
				roundActs += Math.max(0, ns.activations);
				addWfTaskId(wf.id, ns.taskId);
				for (const hid of ns.historyTaskIds ?? []) addWfTaskId(wf.id, hid);
			}
			priorAuto += Math.max(0, roundActs - wf.entryNodes.length);
		}
		const wfAuto = edgeRuns + priorAuto;
		autoTransitions += wfAuto;
		manualReworks += Math.max(0, wf.reworkCount);

		let settlementWaitMs = 0;
		let blockedWaitMs = 0;
		if (wf.status === "awaiting_settlement") {
			const waitStart = wf.enteredSettlementAt ?? wf.updatedAt;
			if (waitStart > 0 && now > waitStart) {
				settlementWaitMs = now - waitStart;
				stalledForSuperiorNodes += 1;
				totalSuperiorWaitMs += settlementWaitMs;
			}
		} else if (wf.status === "blocked") {
			const waitStart = wf.updatedAt;
			if (waitStart > 0 && now > waitStart) {
				blockedWaitMs = now - waitStart;
				stalledForSuperiorNodes += 1;
				totalSuperiorWaitMs += blockedWaitMs;
			}
		}

		const usage = sumWorkflowUsage(wf.id);
		workflows.push({
			wfId: wf.id,
			label: redactCommandSecrets(wf.name?.trim() || wf.id),
			status: wf.status,
			round: wf.round,
			nodeCount: wf.nodeOrder.length,
			autoTransitions: wfAuto,
			tokens: usage.tokens,
			cost: usage.cost,
			wallMs: Math.max(0, now - wf.createdAt),
			workMs: usage.workMs,
			queueMs: usage.queueMs,
			upstreamWaitMs: usage.upstreamWaitMs,
			unclassifiedWaitMs: usage.unclassifiedWaitMs,
			llmMs: usage.llmMs,
			toolMs: usage.toolMs,
			settlementWaitMs,
			blockedWaitMs,
		});
	}

	for (const h of histById.values()) {
		addWfTaskId(h.id, h.id);
		let edgeRuns = 0;
		if (h.topology?.edges) {
			const topoNodes = new Set(Object.keys(h.topology.nodes));
			for (const e of h.topology.edges) {
				if (!topoNodes.has(e.from)) continue;
				edgeRuns += Math.max(0, e.runs ?? 0);
			}
		}
		let finalActs = 0;
		for (const ns of h.nodeSummary) {
			finalActs += Math.max(0, ns.activations);
			addWfTaskId(h.id, ns.taskId);
			for (const hid of ns.historyTaskIds ?? []) addWfTaskId(h.id, hid);
		}
		let priorAuto = 0;
		const entryCount = h.topology?.entryNodes.length ?? 1;
		for (const round of h.roundsHistory ?? []) {
			let roundActs = 0;
			for (const ns of round.nodeSummary) {
				roundActs += Math.max(0, ns.activations);
				addWfTaskId(h.id, ns.taskId);
				for (const hid of ns.historyTaskIds ?? []) addWfTaskId(h.id, hid);
			}
			priorAuto += Math.max(0, roundActs - entryCount);
		}
		const wfAuto = (edgeRuns > 0 ? edgeRuns : Math.max(0, finalActs - entryCount)) + priorAuto;
		autoTransitions += wfAuto;
		manualReworks += Math.max(0, h.reworkCount);

		let settlementWaitMs = 0;
		if (h.enteredSettlementAt !== undefined && h.enteredSettlementAt > 0 && h.finishedAt > h.enteredSettlementAt) {
			settlementWaitMs = h.finishedAt - h.enteredSettlementAt;
			stalledForSuperiorNodes += 1;
			totalSuperiorWaitMs += settlementWaitMs;
		}

		const usage = sumWorkflowUsage(h.id);
		workflows.push({
			wfId: h.id,
			label: redactCommandSecrets(h.name?.trim() || h.id),
			status: h.status,
			round: h.round,
			nodeCount: h.nodeCount,
			autoTransitions: wfAuto,
			tokens: usage.tokens,
			cost: usage.cost,
			wallMs: Math.max(0, h.finishedAt - h.createdAt),
			workMs: usage.workMs,
			queueMs: usage.queueMs,
			upstreamWaitMs: usage.upstreamWaitMs,
			unclassifiedWaitMs: usage.unclassifiedWaitMs,
			llmMs: usage.llmMs,
			toolMs: usage.toolMs,
			settlementWaitMs,
			blockedWaitMs: 0,
		});
	}

	workflows.sort((a, b) => b.tokens - a.tokens || b.workMs - a.workMs || b.wallMs - a.wallMs);

	return {
		bossWakes,
		bossEventWakes,
		bossActiveQueries,
		bossQueryTurns,
		repeatedQueries,
		repeatedStatusWakes,
		autoTransitions,
		manualReworks,
		queuedTasks,
		totalQueueMs,
		avgQueueMs: queuedTasks > 0 ? totalQueueMs / queuedTasks : undefined,
		maxQueueMs,
		idleWithAssignableMs,
		idleWithAssignableShare,
		stalledForSuperiorNodes,
		totalSuperiorWaitMs,
		avgSuperiorWaitMs: stalledForSuperiorNodes > 0 ? totalSuperiorWaitMs / stalledForSuperiorNodes : undefined,
		workflows,
		...(hasAnyOpsCounters(input.opsCounters) ? { opsCounters: input.opsCounters } : {}),
	};
}
