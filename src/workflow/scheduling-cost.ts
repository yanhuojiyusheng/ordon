/**
 * Boss scheduling cost breakdown and efficiency KPI analytics.
 *
 * Pure read-only aggregation over `token-trace.jsonl`, `metrics.jsonl`, `task-history.jsonl`,
 * and per-task worktree verification ledgers. Mutually exclusive per-turn classification ensures
 * Boss operation categories sum cleanly to 100% of Boss turn tokens and cost without double counting.
 */

import { cacheHitRate, type TaskMetricRecord } from "./metrics.js";
import type { TaskHistoryRecord } from "./task-history.js";
import type { TokenTraceRecord } from "./token-trace.js";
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

export interface SchedulingCostAnalysis {
	hasBossTurns: boolean;
	categories: BossSchedulingCategoryStat[];
	kpis: SchedulingEfficiencyKpis;
}

export interface SchedulingCostInput {
	traces: readonly TokenTraceRecord[];
	metrics: readonly TaskMetricRecord[];
	taskHistory?: readonly TaskHistoryRecord[];
	verifications?: readonly WorktreeVerificationLedger[];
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
			(tc.name === "create_wf" && tc.subAction !== "boss") ||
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
			(tc.name === "create_wf" && tc.subAction === "boss") ||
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
		(rec.cache?.stewardReanchored === true && onlyPassiveTools && trigger.kind !== "user")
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
	for (const h of taskHistory ?? []) {
		if (!h.taskId) continue;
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
			list.push({ at: entry.at, durationMs: Math.max(0, entry.durationMs) });
		}
	}

	// Closed tasks no longer have a ledger: their aggregate numbers were folded into task history before cleanup.
	for (const record of taskHistory ?? []) {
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
	};
}
