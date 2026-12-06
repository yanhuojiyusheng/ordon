import type { Role } from "../../team/types.js";
import type { CostReportRow, MetricsSummary, TaskMetricRecord } from "../../workflow/metrics.js";
import type { InFlightTaskRecord, TaskHistoryRecord } from "../../workflow/task-history.js";
import type { TokenTraceRecord, TokenTraceSummary, TraceUsageTotals } from "../../workflow/token-trace.js";

export type CostTab = "overview" | "agents" | "tools" | "cache" | "turns" | "goals";

export type CostSortKey = "cost" | "output" | "total" | "cache" | "turns";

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
	treeTokens: number;
	treeCost: number;
	summary?: string;
	text?: string;
}

export interface CostSnapshotInput {
	boss?: { usage: import("../../team/types.js").MemberUsage; cost: number };
	members: readonly CostReportRow[];
	metrics: readonly TaskMetricRecord[];
	traces: readonly TokenTraceRecord[];
	tasks?: readonly InFlightTaskRecord[];
	taskHistory?: readonly TaskHistoryRecord[];
	now?: number;
}

export interface CostSnapshot {
	generatedAt: number;
	hasData: boolean;
	hasTraces: boolean;
	totalTokens: number;
	totalCost: number;
	totalUsage: TraceUsageTotals;
	overallCacheHitRate: number | undefined;
	agents: CostAgentRow[];
	metricsSummary: MetricsSummary;
	traceSummary: TokenTraceSummary;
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
	/** 最近一帧渲染给出的最大列表滚动偏移；输入侧据此钳制，渲染仍会钳并刷新此值。 */
	scrollLimit?: number;
	/** 最近一帧渲染给出的最大详情滚动偏移（同上，供输入侧钳制）。 */
	detailScrollLimit?: number;
	showHelp: boolean;
}
