import type { Role } from "../../team/types.js";
import type { ActivityRosterEntry, TeamActivitySnapshot } from "../../workflow/activity.js";
import type { GraphWorkflowHistoryRecord, GraphWorkflowRecord } from "../../workflow/graph-model.js";
import type { CostReportRow, MetricsSummary, TaskMetricRecord } from "../../workflow/metrics.js";
import type { MemberProfileRecord } from "../../workflow/member-profile.js";
import type { TeamOpsCounters } from "../../workflow/ops-counters.js";
import type { SchedulingCostAnalysis } from "../../workflow/scheduling-cost.js";
import type { InFlightTaskRecord, TaskHistoryRecord } from "../../workflow/task-history.js";
import type { TokenTraceRecord, TokenTraceSummary, TraceUsageTotals } from "../../workflow/token-trace.js";
import type { WorktreeVerificationLedger } from "../../workflow/verification.js";

export type CostTab = "overview" | "team" | "agents" | "goals" | "diag" | "turns";

export type CostSortKey = "total" | "output" | "active" | "cost" | "cache" | "turns";

export interface CostArgResult {
	mode: "window" | "plain";
	detail: boolean;
	tab?: CostTab;
}

export interface CostAgentRow {
	name: string;
	codename: string;
	role: Role;
	department: string;
	isBoss: boolean;
	usage: TraceUsageTotals;
	cost: number;
	turns: number;
	otherRecords: number;
	durationMs: number;
	avgDurationMs: number | undefined;
	cacheHitRate: number | undefined;
	retries: number;
	errors: number;
	biliTurns: number;
	topModel?: string;
	runs?: number;
	failed?: number;
	cancelled?: number;
	/** Objective member execution counters (no scoring/ranking). */
	tasksReceived?: number;
	tasksCompleted?: number;
	reworkRounds?: number;
	contextResets?: number;
	toolCalls?: number;
	/** Reconstructed per-agent activity breakdown (running = llm + tool). */
	runningRate?: number;
	waitingRate?: number;
	idleRate?: number;
	activeMs?: number;
	llmMs?: number;
	toolMs?: number;
	waitMs?: number;
	idleMs?: number;
	presentMs?: number;
}

export interface CostGoalRow {
	taskId: string;
	rootTaskId: string;
	parentTaskId?: string;
	title: string;
	target: string;
	targetLabel: string;
	department: string;
	depth: number;
	branchPrefix: string;
	branchPrefixAscii: string;
	status: string;
	isLive: boolean;
	ownDurationMs: number;
	ownTokens: number;
	ownCost: number;
	treeTasks: number;
	treeDone: number;
	treeLive: number;
	treeDurationMs: number;
	/** Effective wall-clock span of this subtree (silent gaps >10m trimmed). */
	treeWallMs?: number;
	/** Cumulative subordinate work time (excludes a root boss container task's spanning duration). */
	treeStaffWorkMs?: number;
	treeTokens: number;
	treeCost: number;
	summary?: string;
	text?: string;
	deliverablePath?: string;
	deliverableVersion?: number;
	reportPath?: string;
}

export interface CostSnapshotInput {
	boss?: { usage: import("../../team/types.js").MemberUsage; cost: number };
	members: readonly CostReportRow[];
	metrics: readonly TaskMetricRecord[];
	traces: readonly TokenTraceRecord[];
	tasks?: readonly InFlightTaskRecord[];
	taskHistory?: readonly TaskHistoryRecord[];
	workflows?: readonly GraphWorkflowRecord[];
	workflowHistory?: readonly GraphWorkflowHistoryRecord[];
	roster?: readonly ActivityRosterEntry[];
	verifications?: readonly WorktreeVerificationLedger[];
	profiles?: Readonly<Record<string, MemberProfileRecord>>;
	opsCounters?: TeamOpsCounters;
	silentGapMs?: number;
	now?: number;
}

export interface CostDistillationSummary {
	count: number;
	usage: TraceUsageTotals;
	cost: number;
}

export interface CostSnapshot {
	generatedAt: number;
	hasData: boolean;
	hasTraces: boolean;
	totalTokens: number;
	totalCost: number;
	totalUsage: TraceUsageTotals;
	overallCacheHitRate: number | undefined;
	/** Standalone context distillation spend (excluded from individual member/task bills, included in team totals). */
	distillation: CostDistillationSummary;
	agents: CostAgentRow[];
	metricsSummary: MetricsSummary;
	traceSummary: TokenTraceSummary;
	activity: TeamActivitySnapshot;
	scheduling: SchedulingCostAnalysis;
	recentTurns: TokenTraceRecord[];
	allTraces: TokenTraceRecord[];
	goalRows: CostGoalRow[];
	goalRootCount: number;
}

export interface CostViewState {
	tab: CostTab;
	sortKey: CostSortKey;
	cursor: number;
	scroll: number;
	detailKind?: "agent" | "turn" | "goal";
	detailId?: string;
	detailScroll: number;
	/** Max list scroll offset reported by the last rendered frame; the input side clamps against it and rendering clamps again and refreshes it. */
	scrollLimit?: number;
	/** Max detail scroll offset reported by the last rendered frame (same contract, for input-side clamping). */
	detailScrollLimit?: number;
	showHelp: boolean;
}
