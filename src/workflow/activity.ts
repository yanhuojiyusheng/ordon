import type { Role } from "../team/types.js";
import { latestTaskHistoryByTaskId, type TaskMetricRecord } from "./metrics.js";
import type { InFlightTaskRecord, TaskHistoryRecord } from "./task-history.js";
import type { TokenTraceRecord } from "./token-trace.js";

/** Default threshold above which a global all-agent quiet period is trimmed from wall-clock denominators (10 minutes). */
export const DEFAULT_SILENT_GAP_MS = 10 * 60 * 1000;

export type ActivityState = "llm" | "tool" | "wait" | "idle";
export type ActivityCell = ActivityState | "absent" | "gap";

export interface ActivitySegment {
	start: number;
	end: number;
	state: ActivityState;
}

export interface ActivityRosterEntry {
	name: string;
	codename?: string;
	role?: Role;
	department?: string;
	/** Epoch ms when the member joined the roster (from `team.json`'s `hiredAt`). */
	hiredAt?: number;
	/** Epoch ms when the member left the roster (from `team.json`'s `tombstones`). */
	retiredAt?: number;
}

export interface ActivityUsageEntry {
	name: string;
	role: Role;
	total: number;
	output: number;
}

export interface TeamActivityInput {
	traces: readonly TokenTraceRecord[];
	metrics: readonly TaskMetricRecord[];
	tasks?: readonly InFlightTaskRecord[];
	taskHistory?: readonly TaskHistoryRecord[];
	roster?: readonly ActivityRosterEntry[];
	/** Merged per-agent token totals (used so management token share matches the main snapshot even without full traces). */
	agentUsage?: readonly ActivityUsageEntry[];
	silentGapMs?: number;
	now?: number;
}

export interface AgentActivitySummary {
	name: string;
	codename: string;
	role: Role;
	department: string;
	isBoss: boolean;
	presentMs: number;
	llmMs: number;
	toolMs: number;
	runningMs: number;
	waitMs: number;
	idleMs: number;
	runningRate: number | undefined;
	waitingRate: number | undefined;
	idleRate: number | undefined;
	llmRate: number | undefined;
	toolRate: number | undefined;
	segments: ActivitySegment[];
}

export interface ConcurrencyBucket {
	concurrency: number;
	durationMs: number;
	share: number;
}

export interface ActiveWaitSummary {
	agent: string;
	codename: string;
	totalMs: number;
	count: number;
	maxSingleMs: number;
}

export interface ReviewWaitSummary {
	member: string;
	memberCodename: string;
	reviewer: string;
	reviewerCodename: string;
	totalMs: number;
	count: number;
	maxSingleMs: number;
}

export interface ManagementOverhead {
	mgmtTokens: number;
	totalTokens: number;
	tokenShare: number | undefined;
	mgmtOutput: number;
	totalOutput: number;
	outputShare: number | undefined;
}

export interface TeamActivitySnapshot {
	hasTimeline: boolean;
	source: "trace" | "metrics" | "none";
	windowStart: number;
	windowEnd: number;
	activeSpans: Array<[number, number]>;
	trimmedGaps: Array<[number, number]>;
	effectiveWallMs: number;
	trimmedGapMs: number;
	/** Effective system parallelism = total running agent-ms (LLM + tool) / effective wall-clock ms. */
	avgParallelism: number;
	avgLlmParallelism: number;
	peakParallelism: number;
	peakStaffParallelism: number;
	totalRunningAgentMs: number;
	/** Sum of non-boss task durations (excludes the boss root task container that spans the full wall clock). */
	staffTaskWorkMs: number;
	/** Subordinate-only utilization metrics (excludes boss so orchestration `wait` does not inflate team waiting%). */
	staffCount: number;
	staffRunningRate: number | undefined;
	staffWaitingRate: number | undefined;
	staffIdleRate: number | undefined;
	avgStaffPresent: number;
	avgStaffRunning: number;
	avgStaffWaiting: number;
	avgStaffIdle: number;
	/** Fraction of multi-person wall-clock time during which only 1 agent was running (long-tail bottleneck). */
	tailShare: number | undefined;
	tailDurationMs: number;
	histogram: ConcurrencyBucket[];
	/** Non-boss task counts, rework rate, first-pass rate and scheduling/review latencies. */
	staffTasksTotal: number;
	staffTasksDone: number;
	staffTasksFailed: number;
	staffTasksCancelled: number;
	staffTasksLive: number;
	reworkTasks: number;
	reworkRate: number | undefined;
	firstPassRate: number | undefined;
	avgDispatchLatencyMs: number | undefined;
	maxDispatchLatencyMs: number | undefined;
	dispatchSamples: number;
	avgAcceptLatencyMs: number | undefined;
	maxAcceptLatencyMs: number | undefined;
	acceptSamples: number;
	management: ManagementOverhead;
	activeWaits: ActiveWaitSummary[];
	reviewWaits: ReviewWaitSummary[];
	agents: AgentActivitySummary[];
	agentMap: ReadonlyMap<string, AgentActivitySummary>;
}

export interface SampledTimelineLane {
	name: string;
	codename: string;
	role: Role;
	isBoss: boolean;
	cells: ActivityCell[];
	runningRate: number | undefined;
	waitingRate: number | undefined;
	idleRate: number | undefined;
}

export interface SampledTeamTimeline {
	cols: number;
	gapCols: number[];
	/** Average concurrently running agents per column (`-1` marks a trimmed silent-gap separator). */
	concurrencySeries: number[];
	peakConcurrency: number;
	timeTicks: Array<{ col: number; ts: number }>;
	lanes: SampledTimelineLane[];
}

interface MergedTaskInfo {
	taskId: string;
	target: string;
	targetLabel: string;
	assigner: string;
	assignerLabel: string;
	isBoss: boolean;
	createdAt: number;
	startedAt: number;
	finishedAt: number;
	durationMs: number;
	isLive: boolean;
	reportedDone: boolean;
	status: string;
	hasRework: boolean;
	intervals: Array<[number, number]>;
}

interface AgentMeta {
	name: string;
	codename: string;
	role: Role;
	department: string;
	hiredAt?: number;
	retiredAt?: number;
}

function mergeIntervals(raw: ReadonlyArray<readonly [number, number]>): Array<[number, number]> {
	const valid: Array<[number, number]> = [];
	for (const [a, b] of raw) {
		if (Number.isFinite(a) && Number.isFinite(b) && b > a) {
			valid.push([a, b]);
		}
	}
	if (valid.length === 0) return [];
	valid.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
	const merged: Array<[number, number]> = [[valid[0]![0], valid[0]![1]]];
	for (let i = 1; i < valid.length; i++) {
		const [a, b] = valid[i]!;
		const prev = merged[merged.length - 1]!;
		if (a <= prev[1]) {
			if (b > prev[1]) prev[1] = b;
		} else {
			merged.push([a, b]);
		}
	}
	return merged;
}

/**
 * Partition global activity intervals into contiguous active spans by cutting out
 * any all-agent quiet period strictly longer than `silentGapMs`.
 */
export function splitActiveSpans(
	rawIntervals: ReadonlyArray<readonly [number, number]>,
	silentGapMs: number = DEFAULT_SILENT_GAP_MS,
): { spans: Array<[number, number]>; gaps: Array<[number, number]> } {
	const merged = mergeIntervals(rawIntervals);
	if (merged.length === 0) return { spans: [], gaps: [] };
	const threshold = Number.isFinite(silentGapMs) && silentGapMs > 0 ? silentGapMs : DEFAULT_SILENT_GAP_MS;
	const spans: Array<[number, number]> = [[merged[0]![0], merged[0]![1]]];
	const gaps: Array<[number, number]> = [];
	for (let i = 1; i < merged.length; i++) {
		const [a, b] = merged[i]!;
		const prev = spans[spans.length - 1]!;
		if (a - prev[1] > threshold) {
			gaps.push([prev[1], a]);
			spans.push([a, b]);
		} else {
			prev[1] = Math.max(prev[1], b);
		}
	}
	return { spans, gaps };
}

/** Compute effective wall-clock duration of a set of active intervals with >silentGapMs quiet periods excluded. */
export function computeEffectiveSpanMs(
	intervals: ReadonlyArray<readonly [number, number]>,
	silentGapMs: number = DEFAULT_SILENT_GAP_MS,
): number {
	const { spans } = splitActiveSpans(intervals, silentGapMs);
	let total = 0;
	for (const [a, b] of spans) total += b - a;
	return total;
}

function overlapMs(a0: number, a1: number, b0: number, b1: number): number {
	const s = Math.max(a0, b0);
	const e = Math.min(a1, b1);
	return e > s ? e - s : 0;
}

function isInsideAny(point: number, intervals: ReadonlyArray<readonly [number, number]>): boolean {
	for (const [a, b] of intervals) {
		if (point >= a && point <= b) return true;
	}
	return false;
}

/** Portion of `interval` not already covered by `existing` intervals (overlapping/repeated rows never double-count work). */
function uncoveredMs(interval: readonly [number, number], existing: ReadonlyArray<readonly [number, number]>): number {
	const [a, b] = interval;
	if (!(b > a)) return 0;
	let covered = 0;
	for (const [ea, eb] of mergeIntervals(existing)) covered += overlapMs(ea, eb, a, b);
	return Math.max(0, b - a - covered);
}

function mergeTasks(
	metrics: readonly TaskMetricRecord[],
	taskHistory: readonly TaskHistoryRecord[] | undefined,
	tasks: readonly InFlightTaskRecord[] | undefined,
	now: number,
): Map<string, MergedTaskInfo> {
	const map = new Map<string, MergedTaskInfo>();

	for (const m of metrics) {
		const isRework = Boolean(m.rework) || (m.round ?? 1) >= 2 || (m.foldedReworkRounds ?? 0) > 0;
		const intervals: Array<[number, number]> =
			m.foldedIntervals && m.foldedIntervals.length > 0
				? m.foldedIntervals.map(([s, e]) => [s, e])
				: m.finishedAt > m.startedAt
					? [[m.startedAt, m.finishedAt]]
					: [];
		const prev = map.get(m.taskId);
		if (prev) {
			prev.startedAt = Math.min(prev.startedAt, m.startedAt);
			prev.finishedAt = Math.max(prev.finishedAt, m.finishedAt);
			prev.durationMs += Math.max(0, m.durationMs);
			prev.status = m.status;
			prev.hasRework = prev.hasRework || isRework;
			prev.intervals.push(...intervals);
		} else {
			map.set(m.taskId, {
				taskId: m.taskId,
				target: m.member,
				targetLabel: m.codename || m.member,
				assigner: "boss",
				assignerLabel: "boss",
				isBoss: m.member === "boss" || m.role === "boss",
				createdAt: m.startedAt,
				startedAt: m.startedAt,
				finishedAt: m.finishedAt,
				durationMs: Math.max(0, m.durationMs),
				isLive: false,
				reportedDone: m.status === "done",
				status: m.status,
				hasRework: isRework,
				intervals,
			});
		}
	}

	for (const h of latestTaskHistoryByTaskId(taskHistory).values()) {
		const prev = map.get(h.taskId);
		const historyRework = (h.reworkCount ?? 0) > 0;
		// A cancelled/stopped task that never started has no execution interval; its creation-to-close span is
		// queue/lifecycle time, not work time. When a history row records a valid start time, count work only from
		// that start so queue wait never inflates work time; legacy done rows without startedAt keep their span.
		const historyStartedAt =
			typeof h.startedAt === "number" && Number.isFinite(h.startedAt) && h.startedAt > 0 ? h.startedAt : undefined;
		const neverStartedCancellation =
			(h.outcome === "cancelled" || h.outcome === "stopped") && historyStartedAt === undefined;
		const intervalStart = historyStartedAt ?? h.createdAt;
		const historyDurationMs = neverStartedCancellation
			? 0
			: historyStartedAt !== undefined
				? Math.max(0, h.finishedAt - historyStartedAt)
				: Math.max(0, h.durationMs);
		const historyIntervals: Array<[number, number]> =
			!neverStartedCancellation && h.finishedAt > intervalStart ? [[intervalStart, h.finishedAt]] : [];
		if (prev) {
			prev.assigner = h.assigner || prev.assigner;
			prev.assignerLabel = h.assignerLabel || prev.assignerLabel;
			prev.target = h.target || prev.target;
			prev.targetLabel = h.targetLabel || prev.targetLabel;
			prev.isBoss = prev.target === "boss";
			prev.createdAt = Math.min(prev.createdAt || h.createdAt, h.createdAt);
			prev.finishedAt = Math.max(prev.finishedAt, h.finishedAt);
			if (!neverStartedCancellation) {
				if (prev.durationMs === 0) prev.durationMs = historyDurationMs;
				if (prev.intervals.length === 0 && historyIntervals.length > 0) {
					prev.intervals.push(...historyIntervals);
				}
			}
			prev.hasRework = prev.hasRework || historyRework;
			prev.status = h.outcome;
			prev.reportedDone = h.outcome === "done";
		} else {
			map.set(h.taskId, {
				taskId: h.taskId,
				target: h.target,
				targetLabel: h.targetLabel || h.target,
				assigner: h.assigner || "boss",
				assignerLabel: h.assignerLabel || h.assigner || "boss",
				isBoss: h.target === "boss",
				createdAt: h.createdAt,
				startedAt: neverStartedCancellation ? h.finishedAt : intervalStart,
				finishedAt: h.finishedAt,
				durationMs: historyDurationMs,
				isLive: false,
				reportedDone: h.outcome === "done",
				status: h.outcome,
				hasRework: historyRework,
				intervals: historyIntervals,
			});
		}
	}

	for (const t of tasks ?? []) {
		const prev = map.get(t.taskId);
		const startedAt = typeof t.startedAt === "number" && Number.isFinite(t.startedAt) && t.startedAt > 0 ? t.startedAt : undefined;
		// Only a row that is truly executing grows with the clock. A delivered task waiting for acceptance
		// (`pending_review`, or `reportedDone` while wrapping up) has already been measured by its execution metric;
		// extending it to `now` would inflate work hours the longer the superior takes to settle it.
		const running = t.state === "active" && t.reportedDone !== true && startedAt !== undefined;
		// `InFlightTaskRecord` does not expose `deliveredAt` today; read it defensively so a metric-less pending_review
		// row is still bounded by its delivery time instead of falling back to `now`.
		const rawDeliveredAt = (t as { deliveredAt?: unknown }).deliveredAt;
		const deliveredAt =
			typeof rawDeliveredAt === "number" && Number.isFinite(rawDeliveredAt) && rawDeliveredAt > 0 ? rawDeliveredAt : undefined;
		const start = startedAt ?? t.createdAt;
		const end = running ? Math.max(now, start) : Math.max(start, deliveredAt ?? start);
		const liveInterval: [number, number] | undefined = end > start ? [start, end] : undefined;
		if (prev) {
			prev.assigner = t.assigner || prev.assigner;
			prev.assignerLabel = t.assignerLabel || prev.assignerLabel;
			prev.target = t.target || prev.target;
			prev.targetLabel = t.targetLabel || prev.targetLabel;
			prev.isBoss = prev.target === "boss";
			prev.isLive = true;
			prev.reportedDone = Boolean(t.reportedDone) || t.state === "pending_review";
			prev.status = t.state;
			prev.createdAt = Math.min(prev.createdAt || t.createdAt, t.createdAt);
			if (running) {
				prev.finishedAt = Math.max(prev.finishedAt, end);
				if (liveInterval) {
					// Rework rounds are non-overlapping: accumulate the newly covered live interval on top of the metric/history
					// duration (same accumulation rule as the metric rows above) instead of collapsing it with `Math.max`.
					prev.durationMs += uncoveredMs(liveInterval, prev.intervals);
					prev.intervals.push(liveInterval);
				}
			}
			// A non-running row keeps the recorded metric/history duration and intervals untouched: that execution is already
			// measured, and reaching for `now` here is what inflated pending_review work hours.
		} else {
			map.set(t.taskId, {
				taskId: t.taskId,
				target: t.target,
				targetLabel: t.targetLabel || t.target,
				assigner: t.assigner || "boss",
				assignerLabel: t.assignerLabel || t.assigner || "boss",
				isBoss: t.target === "boss",
				createdAt: t.createdAt,
				startedAt: start,
				finishedAt: liveInterval ? liveInterval[1] : start,
				durationMs: liveInterval ? liveInterval[1] - liveInterval[0] : 0,
				isLive: true,
				reportedDone: Boolean(t.reportedDone) || t.state === "pending_review",
				status: t.state,
				hasRework: false,
				intervals: liveInterval ? [liveInterval] : [],
			});
		}
	}

	return map;
}

function emptyActivitySnapshot(management: ManagementOverhead): TeamActivitySnapshot {
	return {
		hasTimeline: false,
		source: "none",
		windowStart: 0,
		windowEnd: 0,
		activeSpans: [],
		trimmedGaps: [],
		effectiveWallMs: 0,
		trimmedGapMs: 0,
		avgParallelism: 0,
		avgLlmParallelism: 0,
		peakParallelism: 0,
		peakStaffParallelism: 0,
		totalRunningAgentMs: 0,
		staffTaskWorkMs: 0,
		staffCount: 0,
		staffRunningRate: undefined,
		staffWaitingRate: undefined,
		staffIdleRate: undefined,
		avgStaffPresent: 0,
		avgStaffRunning: 0,
		avgStaffWaiting: 0,
		avgStaffIdle: 0,
		tailShare: undefined,
		tailDurationMs: 0,
		histogram: [],
		staffTasksTotal: 0,
		staffTasksDone: 0,
		staffTasksFailed: 0,
		staffTasksCancelled: 0,
		staffTasksLive: 0,
		reworkTasks: 0,
		reworkRate: undefined,
		firstPassRate: undefined,
		avgDispatchLatencyMs: undefined,
		maxDispatchLatencyMs: undefined,
		dispatchSamples: 0,
		avgAcceptLatencyMs: undefined,
		maxAcceptLatencyMs: undefined,
		acceptSamples: 0,
		management,
		activeWaits: [],
		reviewWaits: [],
		agents: [],
		agentMap: new Map(),
	};
}

function computeManagementOverhead(
	traces: readonly TokenTraceRecord[],
	metrics: readonly TaskMetricRecord[],
	agentUsage?: readonly ActivityUsageEntry[],
): ManagementOverhead {
	let mgmtTokens = 0;
	let totalTokens = 0;
	let mgmtOutput = 0;
	let totalOutput = 0;

	if (agentUsage && agentUsage.length > 0) {
		for (const u of agentUsage) {
			totalTokens += Math.max(0, u.total);
			totalOutput += Math.max(0, u.output);
			if (u.role === "boss" || u.role === "manager") {
				mgmtTokens += Math.max(0, u.total);
				mgmtOutput += Math.max(0, u.output);
			}
		}
	} else if (traces.length > 0) {
		for (const r of traces) {
			const tot = Math.max(0, r.usage.total);
			const out = Math.max(0, r.usage.output);
			totalTokens += tot;
			totalOutput += out;
			if (r.agent.role === "boss" || r.agent.role === "manager") {
				mgmtTokens += tot;
				mgmtOutput += out;
			}
		}
	} else {
		for (const m of metrics) {
			const tot = Math.max(0, m.usage.total);
			const out = Math.max(0, m.usage.output);
			totalTokens += tot;
			totalOutput += out;
			if (m.role === "boss" || m.role === "manager") {
				mgmtTokens += tot;
				mgmtOutput += out;
			}
		}
	}

	return {
		mgmtTokens,
		totalTokens,
		tokenShare: totalTokens > 0 ? mgmtTokens / totalTokens : undefined,
		mgmtOutput,
		totalOutput,
		outputShare: totalOutput > 0 ? mgmtOutput / totalOutput : undefined,
	};
}

function pushSegment(segments: ActivitySegment[], start: number, end: number, state: ActivityState): void {
	if (!(end > start)) return;
	const prev = segments[segments.length - 1];
	if (prev && prev.state === state && prev.end >= start) {
		prev.end = Math.max(prev.end, end);
		return;
	}
	segments.push({ start, end, state });
}

/**
 * Reconstruct per-agent activity segments (`llm` / `tool` / `wait` / `idle`),
 * team concurrency, subordinate utilization, long-tail share, management token share,
 * and dispatch/review bottlenecks from existing persisted traces & task records.
 */
export function buildTeamActivity(input: TeamActivityInput): TeamActivitySnapshot {
	const now = input.now ?? Date.now();
	const silentGapMs = input.silentGapMs ?? DEFAULT_SILENT_GAP_MS;
	const management = computeManagementOverhead(input.traces, input.metrics, input.agentUsage);

	const turnsByAgent = new Map<string, TokenTraceRecord[]>();
	const turnsByTask = new Map<string, TokenTraceRecord[]>();
	const metaByAgent = new Map<string, AgentMeta>();

	const ensureMeta = (
		name: string,
		patch: Partial<Omit<AgentMeta, "name">>,
	): AgentMeta => {
		const existing = metaByAgent.get(name);
		if (existing) {
			if (patch.codename && (existing.codename === existing.name || existing.codename === "boss")) {
				existing.codename = patch.codename;
			}
			if (patch.role && existing.role === "worker" && patch.role !== "worker") existing.role = patch.role;
			if (patch.department && !existing.department) existing.department = patch.department;
			if (patch.hiredAt !== undefined && Number.isFinite(patch.hiredAt)) {
				existing.hiredAt = existing.hiredAt !== undefined ? Math.min(existing.hiredAt, patch.hiredAt) : patch.hiredAt;
			}
			if (patch.retiredAt !== undefined && Number.isFinite(patch.retiredAt)) {
				existing.retiredAt = existing.retiredAt !== undefined ? Math.max(existing.retiredAt, patch.retiredAt) : patch.retiredAt;
			}
			return existing;
		}
		const created: AgentMeta = {
			name,
			codename: patch.codename || (name === "boss" ? "boss" : name),
			role: patch.role ?? (name === "boss" ? "boss" : "worker"),
			department: patch.department ?? "",
			...(patch.hiredAt !== undefined && Number.isFinite(patch.hiredAt) ? { hiredAt: patch.hiredAt } : {}),
			...(patch.retiredAt !== undefined && Number.isFinite(patch.retiredAt) ? { retiredAt: patch.retiredAt } : {}),
		};
		metaByAgent.set(name, created);
		return created;
	};

	for (const entry of input.roster ?? []) {
		if (!entry.name) continue;
		ensureMeta(entry.name, {
			codename: entry.codename,
			role: entry.role,
			department: entry.department,
			hiredAt: entry.hiredAt,
			retiredAt: entry.retiredAt,
		});
	}

	const turnTraces: TokenTraceRecord[] = [];
	for (const r of input.traces) {
		if (r.kind !== "turn") continue;
		if (!Number.isFinite(r.ts)) continue;
		turnTraces.push(r);
		ensureMeta(r.agent.name, {
			codename: r.agent.codename,
			role: r.agent.role,
			department: r.agent.department,
		});
		let list = turnsByAgent.get(r.agent.name);
		if (!list) {
			list = [];
			turnsByAgent.set(r.agent.name, list);
		}
		list.push(r);
		if (r.taskId) {
			let tList = turnsByTask.get(r.taskId);
			if (!tList) {
				tList = [];
				turnsByTask.set(r.taskId, tList);
			}
			tList.push(r);
		}
	}

	for (const list of turnsByAgent.values()) {
		list.sort((a, b) => a.ts - b.ts || (a.turnIndex ?? 0) - (b.turnIndex ?? 0));
	}
	for (const list of turnsByTask.values()) {
		list.sort((a, b) => a.ts - b.ts || (a.turnIndex ?? 0) - (b.turnIndex ?? 0));
	}

	const taskMap = mergeTasks(input.metrics, input.taskHistory, input.tasks, now);
	const taskIntervalsByAgent = new Map<string, Array<[number, number]>>();
	for (const task of taskMap.values()) {
		if (!task.target) continue;
		ensureMeta(task.target, {
			codename: task.targetLabel,
			role: task.isBoss ? "boss" : "worker",
		});
		let list = taskIntervalsByAgent.get(task.target);
		if (!list) {
			list = [];
			taskIntervalsByAgent.set(task.target, list);
		}
		if (task.intervals.length > 0) {
			list.push(...task.intervals);
		} else if (task.finishedAt > task.startedAt) {
			list.push([task.startedAt, task.finishedAt]);
		}
	}

	// Staff task aggregates (always excludes boss's root container task).
	let staffTasksTotal = 0;
	let staffTasksDone = 0;
	let staffTasksFailed = 0;
	let staffTasksCancelled = 0;
	let staffTasksLive = 0;
	let reworkTasks = 0;
	let firstPassDone = 0;
	let staffTaskWorkMs = 0;

	let dispatchSum = 0;
	let dispatchSamples = 0;
	let maxDispatchLatencyMs: number | undefined;
	let acceptSum = 0;
	let acceptSamples = 0;
	let maxAcceptLatencyMs: number | undefined;

	const reviewWaitPairs = new Map<string, ReviewWaitSummary>();
	const reviewIntervalsByAgent = new Map<string, Array<[number, number]>>();

	for (const task of taskMap.values()) {
		if (task.isBoss) continue;
		staffTasksTotal += 1;
		staffTaskWorkMs += task.durationMs;
		if (task.isLive) {
			staffTasksLive += 1;
		} else if (task.status === "done") {
			staffTasksDone += 1;
			if (!task.hasRework) firstPassDone += 1;
		} else if (task.status === "failed") {
			staffTasksFailed += 1;
		} else if (task.status === "cancelled" || task.status === "stopped") {
			staffTasksCancelled += 1;
		}
		if (task.hasRework) reworkTasks += 1;

		const taskTurns = turnsByTask.get(task.taskId);
		if (taskTurns && taskTurns.length > 0) {
			const firstTurn = taskTurns[0]!;
			const firstStart = firstTurn.ts - Math.max(0, firstTurn.durationMs);
			const disp = firstStart - task.createdAt;
			if (disp >= -60_000 && disp <= silentGapMs) {
				const clamped = Math.max(0, disp);
				dispatchSum += clamped;
				dispatchSamples += 1;
				maxDispatchLatencyMs = maxDispatchLatencyMs === undefined ? clamped : Math.max(maxDispatchLatencyMs, clamped);
			}

			// Find the latest `deliver` tool call for acceptance latency & pending-review wait.
			let lastDeliverIdx = -1;
			for (let i = taskTurns.length - 1; i >= 0; i--) {
				if (taskTurns[i]!.action.toolCalls.some((tc) => tc.name === "deliver")) {
					lastDeliverIdx = i;
					break;
				}
			}
			if (lastDeliverIdx >= 0) {
				const deliverTs = taskTurns[lastDeliverIdx]!.ts;
				const closeAt = task.isLive ? (task.reportedDone ? now : 0) : task.status === "done" ? task.finishedAt : 0;
				if (closeAt > deliverTs) {
					const lat = closeAt - deliverTs;
					if (lat <= silentGapMs) {
						acceptSum += lat;
						acceptSamples += 1;
						maxAcceptLatencyMs = maxAcceptLatencyMs === undefined ? lat : Math.max(maxAcceptLatencyMs, lat);

						const reviewer = task.assigner || "boss";
						const reviewerCodename =
							metaByAgent.get(reviewer)?.codename ?? task.assignerLabel ?? reviewer;
						const memberCodename = metaByAgent.get(task.target)?.codename ?? task.targetLabel ?? task.target;
						const key = `${task.target}=>${reviewer}`;
						const prev = reviewWaitPairs.get(key);
						if (prev) {
							prev.totalMs += lat;
							prev.count += 1;
							prev.maxSingleMs = Math.max(prev.maxSingleMs, lat);
						} else {
							reviewWaitPairs.set(key, {
								member: task.target,
								memberCodename,
								reviewer,
								reviewerCodename,
								totalMs: lat,
								count: 1,
								maxSingleMs: lat,
							});
						}
					}

					// Waiting interval starts after the immediate post-deliver wrap-up turn (if any).
					let waitStart = deliverTs;
					const nextTurn = taskTurns[lastDeliverIdx + 1];
					if (
						nextTurn &&
						nextTurn.trigger.kind === "tool_result" &&
						nextTurn.trigger.from === "deliver" &&
						nextTurn.ts < closeAt
					) {
						waitStart = nextTurn.ts;
					}
					let rList = reviewIntervalsByAgent.get(task.target);
					if (!rList) {
						rList = [];
						reviewIntervalsByAgent.set(task.target, rList);
					}
					if (closeAt > waitStart) rList.push([waitStart, closeAt]);
				}
			}
		}
	}

	const source: "trace" | "metrics" | "none" =
		turnTraces.length > 0 ? "trace" : taskMap.size > 0 ? "metrics" : "none";

	if (source === "none") {
		return emptyActivitySnapshot(management);
	}

	// Build raw running + waiting segments per agent, and collect global active intervals.
	const globalActiveIntervals: Array<[number, number]> = [];
	const rawSegmentsByAgent = new Map<string, ActivitySegment[]>();
	const firstActivityByAgent = new Map<string, number>();
	const lastActivityByAgent = new Map<string, number>();
	const activeWaitByAgent = new Map<string, ActiveWaitSummary>();
	const liveWaitingTailByAgent = new Map<string, number>();

	if (source === "trace") {
		for (const [name, turns] of turnsByAgent.entries()) {
			const segs: ActivitySegment[] = [];
			const openTasks = mergeIntervals(taskIntervalsByAgent.get(name) ?? []);
			const reviewWaits = mergeIntervals(reviewIntervalsByAgent.get(name) ?? []);
			let prevEnd = -Infinity;

			for (let i = 0; i < turns.length; i++) {
				const r = turns[i]!;
				const rawDur = Math.max(0, r.durationMs);
				const end = r.ts;
				// If a turn has 0 duration, give it a tiny 1ms footprint only if needed so it anchors the window.
				let start = rawDur > 0 ? end - rawDur : end;
				if (start < prevEnd) start = prevEnd;

				if (start < end) {
					pushSegment(segs, start, end, "llm");
					globalActiveIntervals.push([start, end]);
				} else {
					globalActiveIntervals.push([end - 1, end]);
				}
				const first = firstActivityByAgent.get(name);
				firstActivityByAgent.set(name, first === undefined ? Math.min(start, end) : Math.min(first, start, end));
				lastActivityByAgent.set(name, Math.max(lastActivityByAgent.get(name) ?? -Infinity, end));
				prevEnd = Math.max(prevEnd, end);

				if (i + 1 < turns.length) {
					const next = turns[i + 1]!;
					const nextStart = next.ts - Math.max(0, next.durationMs);
					if (nextStart > end) {
						const gapMs = nextStart - end;
						const tools = r.action.toolCalls.map((tc) => tc.name);
						const mid = (end + nextStart) / 2;
						if (tools.includes("wait")) {
							pushSegment(segs, end, nextStart, "wait");
							if (gapMs <= silentGapMs) {
								const meta = metaByAgent.get(name);
								const prev = activeWaitByAgent.get(name);
								if (prev) {
									prev.totalMs += gapMs;
									prev.count += 1;
									prev.maxSingleMs = Math.max(prev.maxSingleMs, gapMs);
								} else {
									activeWaitByAgent.set(name, {
										agent: name,
										codename: meta?.codename ?? name,
										totalMs: gapMs,
										count: 1,
										maxSingleMs: gapMs,
									});
								}
							}
						} else if (
							r.action.stopReason === "toolUse" &&
							next.trigger.kind === "tool_result" &&
							gapMs <= silentGapMs
						) {
							pushSegment(segs, end, nextStart, "tool");
							globalActiveIntervals.push([end, nextStart]);
						} else if (isInsideAny(mid, reviewWaits) || isInsideAny(mid, openTasks)) {
							pushSegment(segs, end, nextStart, "wait");
						} else {
							pushSegment(segs, end, nextStart, "idle");
						}
					}
				} else {
					// After the final turn: if the last turn called `wait` and any task is live, extend waiting.
					const tools = r.action.toolCalls.map((tc) => tc.name);
					if (tools.includes("wait") && (input.tasks?.length ?? 0) > 0) {
						liveWaitingTailByAgent.set(name, end);
					}
				}
			}
			rawSegmentsByAgent.set(name, segs);
		}
	} else {
		// Metrics-only fallback (no token-trace.jsonl): treat each non-boss task interval (or boss if solo) as active work.
		const hasStaffTask = [...taskMap.values()].some((t) => !t.isBoss);
		const intervalsByTarget = new Map<string, Array<[number, number]>>();
		for (const task of taskMap.values()) {
			if (hasStaffTask && task.isBoss) continue;
			const ivs =
				task.intervals.length > 0
					? task.intervals
					: task.finishedAt > task.startedAt
						? ([[task.startedAt, task.finishedAt]] as Array<[number, number]>)
						: [];
			if (ivs.length === 0) continue;
			let list = intervalsByTarget.get(task.target);
			if (!list) {
				list = [];
				intervalsByTarget.set(task.target, list);
			}
			list.push(...ivs);
		}
		// Normalize per-agent intervals before emitting segments: task rows arrive in completion/insertion order,
		// so overlapping live and historical tasks must be merged chronologically instead of appended as-is.
		for (const [target, rawIntervals] of intervalsByTarget.entries()) {
			const segs = rawSegmentsByAgent.get(target) ?? [];
			for (const [s, e] of mergeIntervals(rawIntervals)) {
				pushSegment(segs, s, e, "llm");
				globalActiveIntervals.push([s, e]);
				const first = firstActivityByAgent.get(target);
				firstActivityByAgent.set(target, first === undefined ? s : Math.min(first, s));
				lastActivityByAgent.set(target, Math.max(lastActivityByAgent.get(target) ?? -Infinity, e));
			}
			rawSegmentsByAgent.set(target, segs);
		}
	}

	const { spans: activeSpans, gaps: trimmedGaps } = splitActiveSpans(globalActiveIntervals, silentGapMs);
	if (activeSpans.length === 0) {
		const closedStaffTasks = staffTasksDone + staffTasksFailed + staffTasksCancelled;
		return {
			...emptyActivitySnapshot(management),
			source,
			staffTaskWorkMs,
			staffTasksTotal,
			staffTasksDone,
			staffTasksFailed,
			staffTasksCancelled,
			staffTasksLive,
			reworkTasks,
			reworkRate: staffTasksTotal > 0 ? reworkTasks / staffTasksTotal : undefined,
			firstPassRate: closedStaffTasks > 0 ? firstPassDone / closedStaffTasks : undefined,
			avgDispatchLatencyMs: dispatchSamples > 0 ? dispatchSum / dispatchSamples : undefined,
			maxDispatchLatencyMs,
			dispatchSamples,
			avgAcceptLatencyMs: acceptSamples > 0 ? acceptSum / acceptSamples : undefined,
			maxAcceptLatencyMs,
			acceptSamples,
		};
	}

	const windowStart = activeSpans[0]![0];
	const windowEnd = activeSpans[activeSpans.length - 1]![1];
	let effectiveWallMs = 0;
	for (const [a, b] of activeSpans) effectiveWallMs += b - a;
	let trimmedGapMs = 0;
	for (const [a, b] of trimmedGaps) trimmedGapMs += b - a;

	// Complete each agent's on-duty segments across [agentStart, agentEnd] so idle/review-wait tails are explicit.
	const completedSegmentsByAgent = new Map<string, ActivitySegment[]>();
	const includedAgents: AgentMeta[] = [];

	for (const meta of metaByAgent.values()) {
		const rawSegs = rawSegmentsByAgent.get(meta.name) ?? [];
		const firstAct = firstActivityByAgent.get(meta.name);
		const lastAct = lastActivityByAgent.get(meta.name);

		// Drop roster tombstones that were already gone before this window and never ran inside it.
		if (rawSegs.length === 0 && meta.retiredAt !== undefined && meta.retiredAt <= windowStart) {
			continue;
		}
		// Drop roster members hired after the window ended (e.g. test fixtures with `now` or future timestamps).
		if (rawSegs.length === 0 && meta.hiredAt !== undefined && meta.hiredAt >= windowEnd) {
			continue;
		}
		// Only include agents with either activity OR an explicit roster `hiredAt` covering the window.
		if (rawSegs.length === 0 && meta.hiredAt === undefined) {
			continue;
		}

		const agentStart =
			meta.hiredAt !== undefined
				? Math.max(windowStart, firstAct !== undefined ? Math.min(meta.hiredAt, firstAct) : meta.hiredAt)
				: firstAct ?? windowStart;
		const agentEnd =
			meta.retiredAt !== undefined
				? Math.min(windowEnd, Math.max(meta.retiredAt, lastAct ?? meta.retiredAt))
				: windowEnd;
		if (!(agentEnd > agentStart)) continue;

		const filled: ActivitySegment[] = [];
		const reviewWaits = mergeIntervals(reviewIntervalsByAgent.get(meta.name) ?? []);
		const openTasks = mergeIntervals(taskIntervalsByAgent.get(meta.name) ?? []);
		const liveWaitFrom = liveWaitingTailByAgent.get(meta.name);

		let cursor = agentStart;
		for (const seg of rawSegs) {
			const s = Math.max(agentStart, seg.start);
			const e = Math.min(agentEnd, seg.end);
			if (e <= s) continue;
			if (s > cursor) {
				const mid = (cursor + s) / 2;
				const gapState: ActivityState =
					isInsideAny(mid, reviewWaits) || isInsideAny(mid, openTasks) ? "wait" : "idle";
				pushSegment(filled, cursor, s, gapState);
			}
			pushSegment(filled, s, e, seg.state);
			cursor = Math.max(cursor, e);
		}

		if (cursor < agentEnd) {
			if (liveWaitFrom !== undefined && liveWaitFrom <= cursor) {
				pushSegment(filled, cursor, agentEnd, "wait");
			} else {
				// Split trailing period into review-wait intervals (if any) + idle remainder.
				let tailCur = cursor;
				for (const [rs, re] of reviewWaits) {
					const s = Math.max(tailCur, rs);
					const e = Math.min(agentEnd, re);
					if (e <= s) continue;
					if (s > tailCur) pushSegment(filled, tailCur, s, "idle");
					pushSegment(filled, s, e, "wait");
					tailCur = e;
				}
				if (tailCur < agentEnd) {
					pushSegment(filled, tailCur, agentEnd, "idle");
				}
			}
		}

		completedSegmentsByAgent.set(meta.name, filled);
		includedAgents.push(meta);
	}

	// Exact sweep-line integration over each kept active span.
	const perAgentAcc = new Map<
		string,
		{ presentMs: number; llmMs: number; toolMs: number; waitMs: number; idleMs: number }
	>();
	for (const meta of includedAgents) {
		perAgentAcc.set(meta.name, { presentMs: 0, llmMs: 0, toolMs: 0, waitMs: 0, idleMs: 0 });
	}

	let totalRunningAgentMs = 0;
	let totalLlmAgentMs = 0;
	let peakParallelism = 0;
	let peakStaffParallelism = 0;
	let staffPresentAgentMs = 0;
	let staffRunningAgentMs = 0;
	let staffWaitingAgentMs = 0;
	let staffIdleAgentMs = 0;
	let tailDurationMs = 0;
	let multiPresentMs = 0;
	const histogramMs = new Map<number, number>();

	interface DeltaEvent {
		totalPresent: number;
		totalRunning: number;
		totalLlm: number;
		staffPresent: number;
		staffRunning: number;
		staffWaiting: number;
		staffIdle: number;
	}

	for (const [spanStart, spanEnd] of activeSpans) {
		const events = new Map<number, DeltaEvent>();
		const bump = (
			ts: number,
			field: keyof DeltaEvent,
			delta: number,
		): void => {
			let ev = events.get(ts);
			if (!ev) {
				ev = {
					totalPresent: 0,
					totalRunning: 0,
					totalLlm: 0,
					staffPresent: 0,
					staffRunning: 0,
					staffWaiting: 0,
					staffIdle: 0,
				};
				events.set(ts, ev);
			}
			ev[field] += delta;
		};

		bump(spanStart, "totalPresent", 0);
		bump(spanEnd, "totalPresent", 0);

		for (const meta of includedAgents) {
			const isBoss = meta.name === "boss" || meta.role === "boss";
			const segs = completedSegmentsByAgent.get(meta.name) ?? [];
			const acc = perAgentAcc.get(meta.name)!;

			for (const seg of segs) {
				const s = Math.max(spanStart, seg.start);
				const e = Math.min(spanEnd, seg.end);
				if (e <= s) continue;
				const dur = e - s;
				acc.presentMs += dur;
				if (seg.state === "llm") acc.llmMs += dur;
				else if (seg.state === "tool") acc.toolMs += dur;
				else if (seg.state === "wait") acc.waitMs += dur;
				else acc.idleMs += dur;

				bump(s, "totalPresent", 1);
				bump(e, "totalPresent", -1);
				const running = seg.state === "llm" || seg.state === "tool";
				if (running) {
					bump(s, "totalRunning", 1);
					bump(e, "totalRunning", -1);
				}
				if (seg.state === "llm") {
					bump(s, "totalLlm", 1);
					bump(e, "totalLlm", -1);
				}
				if (!isBoss) {
					bump(s, "staffPresent", 1);
					bump(e, "staffPresent", -1);
					if (running) {
						bump(s, "staffRunning", 1);
						bump(e, "staffRunning", -1);
					} else if (seg.state === "wait") {
						bump(s, "staffWaiting", 1);
						bump(e, "staffWaiting", -1);
					} else {
						bump(s, "staffIdle", 1);
						bump(e, "staffIdle", -1);
					}
				}
			}
		}

		const times = [...events.keys()].sort((a, b) => a - b);
		let totalPresent = 0;
		let totalRunning = 0;
		let totalLlm = 0;
		let staffPresent = 0;
		let staffRunning = 0;
		let staffWaiting = 0;
		let staffIdle = 0;

		for (let i = 0; i < times.length - 1; i++) {
			const t0 = times[i]!;
			const t1 = times[i + 1]!;
			const ev = events.get(t0)!;
			totalPresent += ev.totalPresent;
			totalRunning += ev.totalRunning;
			totalLlm += ev.totalLlm;
			staffPresent += ev.staffPresent;
			staffRunning += ev.staffRunning;
			staffWaiting += ev.staffWaiting;
			staffIdle += ev.staffIdle;

			const dt = t1 - t0;
			if (dt <= 0) continue;

			const tr = Math.max(0, totalRunning);
			const tl = Math.max(0, totalLlm);
			const tp = Math.max(0, totalPresent);
			const sp = Math.max(0, staffPresent);
			const sr = Math.max(0, staffRunning);
			const sw = Math.max(0, staffWaiting);
			const si = Math.max(0, staffIdle);

			totalRunningAgentMs += tr * dt;
			totalLlmAgentMs += tl * dt;
			if (tr > peakParallelism) peakParallelism = tr;
			if (sr > peakStaffParallelism) peakStaffParallelism = sr;

			staffPresentAgentMs += sp * dt;
			staffRunningAgentMs += sr * dt;
			staffWaitingAgentMs += sw * dt;
			staffIdleAgentMs += si * dt;

			histogramMs.set(tr, (histogramMs.get(tr) ?? 0) + dt);
			if (tp >= 2) {
				multiPresentMs += dt;
				if (tr === 1) tailDurationMs += dt;
			}
		}
	}

	const agents: AgentActivitySummary[] = [];
	for (const meta of includedAgents) {
		const acc = perAgentAcc.get(meta.name)!;
		const runningMs = acc.llmMs + acc.toolMs;
		const p = acc.presentMs;
		agents.push({
			name: meta.name,
			codename: meta.codename,
			role: meta.role,
			department: meta.department,
			isBoss: meta.name === "boss" || meta.role === "boss",
			presentMs: p,
			llmMs: acc.llmMs,
			toolMs: acc.toolMs,
			runningMs,
			waitMs: acc.waitMs,
			idleMs: acc.idleMs,
			runningRate: p > 0 ? runningMs / p : undefined,
			waitingRate: p > 0 ? acc.waitMs / p : undefined,
			idleRate: p > 0 ? acc.idleMs / p : undefined,
			llmRate: p > 0 ? acc.llmMs / p : undefined,
			toolRate: p > 0 ? acc.toolMs / p : undefined,
			segments: completedSegmentsByAgent.get(meta.name) ?? [],
		});
	}

	// Boss sits on row 1 (orchestration anchor), followed by staff ordered by active runtime descending.
	agents.sort((a, b) => {
		if (a.isBoss !== b.isBoss) return a.isBoss ? -1 : 1;
		return b.runningMs - a.runningMs || b.presentMs - a.presentMs || a.name.localeCompare(b.name);
	});
	const agentMap = new Map(agents.map((a) => [a.name, a]));

	const histogram: ConcurrencyBucket[] = [...histogramMs.entries()]
		.filter(([, ms]) => ms > 0)
		.sort((a, b) => b[0] - a[0])
		.map(([concurrency, durationMs]) => ({
			concurrency,
			durationMs,
			share: effectiveWallMs > 0 ? durationMs / effectiveWallMs : 0,
		}));

	const staffCount = agents.filter((a) => !a.isBoss && a.presentMs > 0).length;
	const closedStaffTasks = staffTasksDone + staffTasksFailed + staffTasksCancelled;

	const activeWaits = [...activeWaitByAgent.values()].sort(
		(a, b) => b.totalMs - a.totalMs || b.count - a.count || a.agent.localeCompare(b.agent),
	);
	const reviewWaits = [...reviewWaitPairs.values()].sort(
		(a, b) => b.totalMs - a.totalMs || b.maxSingleMs - a.maxSingleMs || a.member.localeCompare(b.member),
	);

	return {
		hasTimeline: effectiveWallMs > 0,
		source,
		windowStart,
		windowEnd,
		activeSpans,
		trimmedGaps,
		effectiveWallMs,
		trimmedGapMs,
		avgParallelism: effectiveWallMs > 0 ? totalRunningAgentMs / effectiveWallMs : 0,
		avgLlmParallelism: effectiveWallMs > 0 ? totalLlmAgentMs / effectiveWallMs : 0,
		peakParallelism,
		peakStaffParallelism,
		totalRunningAgentMs,
		staffTaskWorkMs,
		staffCount,
		staffRunningRate: staffPresentAgentMs > 0 ? staffRunningAgentMs / staffPresentAgentMs : undefined,
		staffWaitingRate: staffPresentAgentMs > 0 ? staffWaitingAgentMs / staffPresentAgentMs : undefined,
		staffIdleRate: staffPresentAgentMs > 0 ? staffIdleAgentMs / staffPresentAgentMs : undefined,
		avgStaffPresent: effectiveWallMs > 0 ? staffPresentAgentMs / effectiveWallMs : 0,
		avgStaffRunning: effectiveWallMs > 0 ? staffRunningAgentMs / effectiveWallMs : 0,
		avgStaffWaiting: effectiveWallMs > 0 ? staffWaitingAgentMs / effectiveWallMs : 0,
		avgStaffIdle: effectiveWallMs > 0 ? staffIdleAgentMs / effectiveWallMs : 0,
		tailShare: multiPresentMs > 0 ? tailDurationMs / multiPresentMs : undefined,
		tailDurationMs,
		histogram,
		staffTasksTotal,
		staffTasksDone,
		staffTasksFailed,
		staffTasksCancelled,
		staffTasksLive,
		reworkTasks,
		reworkRate: staffTasksTotal > 0 ? reworkTasks / staffTasksTotal : undefined,
		firstPassRate: closedStaffTasks > 0 ? firstPassDone / closedStaffTasks : undefined,
		avgDispatchLatencyMs: dispatchSamples > 0 ? dispatchSum / dispatchSamples : undefined,
		maxDispatchLatencyMs,
		dispatchSamples,
		avgAcceptLatencyMs: acceptSamples > 0 ? acceptSum / acceptSamples : undefined,
		maxAcceptLatencyMs,
		acceptSamples,
		management,
		activeWaits,
		reviewWaits,
		agents,
		agentMap,
	};
}

interface ColumnWindow {
	kind: "slice" | "gap";
	start: number;
	end: number;
	/** Active sub-ranges covered by a slice column (multiple spans when narrow screens group spans). */
	ranges: Array<[number, number]>;
}

/**
 * Map the effective active spans linearly onto `cols` terminal columns, preserving
 * the active-time axis from the first span start to the last span end.
 */
function buildNarrowColumnWindows(spans: ReadonlyArray<readonly [number, number]>, cols: number): ColumnWindow[] {
	const offsets: number[] = [0];
	for (const [a, b] of spans) offsets.push(offsets[offsets.length - 1]! + Math.max(0, b - a));
	const totalMs = offsets[offsets.length - 1]!;
	if (!(totalMs > 0)) return [];

	const windows: ColumnWindow[] = [];
	let spanIdx = 0;
	for (let c = 0; c < cols; c++) {
		const sliceStart = (c * totalMs) / cols;
		const sliceEnd = ((c + 1) * totalMs) / cols;
		while (spanIdx < spans.length - 1 && offsets[spanIdx + 1]! <= sliceStart) spanIdx += 1;

		const ranges: Array<[number, number]> = [];
		for (let i = spanIdx; i < spans.length; i++) {
			const spanEffStart = offsets[i]!;
			const spanEffEnd = offsets[i + 1]!;
			if (spanEffStart >= sliceEnd) break;
			if (spanEffEnd <= sliceStart) continue;
			const [a] = spans[i]!;
			const from = a + Math.max(sliceStart, spanEffStart) - spanEffStart;
			const to = a + Math.min(sliceEnd, spanEffEnd) - spanEffStart;
			if (to > from) ranges.push([from, to]);
		}
		if (ranges.length === 0) continue;
		windows.push({ kind: "slice", start: ranges[0]![0], end: ranges[ranges.length - 1]![1], ranges });
	}
	return windows;
}

/**
 * Map the effective active spans linearly onto `cols` terminal columns, reserving
 * 1 separator column per trimmed silent gap (when space allows).
 */
function buildColumnWindows(spans: ReadonlyArray<readonly [number, number]>, cols: number): ColumnWindow[] {
	if (spans.length === 0 || cols <= 0) return [];
	const gapCount = Math.max(0, spans.length - 1);
	const includeGaps = cols >= spans.length * 2;
	// When there are more active spans than columns, group spans by effective active time
	// instead of truncating every span after the first `cols` columns.
	if (!includeGaps && cols < spans.length) return buildNarrowColumnWindows(spans, cols);
	const usableCols = includeGaps ? cols - gapCount : cols;
	let totalMs = 0;
	for (const [a, b] of spans) totalMs += Math.max(1, b - a);

	// Allocate at least 1 column per span proportionally to span duration.
	const spanCols: number[] = spans.map(([a, b]) =>
		Math.max(1, Math.round((Math.max(1, b - a) / totalMs) * usableCols)),
	);
	let allocated = spanCols.reduce((s, n) => s + n, 0);
	while (allocated > usableCols) {
		let maxIdx = 0;
		for (let i = 1; i < spanCols.length; i++) {
			if (spanCols[i]! > spanCols[maxIdx]!) maxIdx = i;
		}
		if (spanCols[maxIdx]! <= 1) break;
		spanCols[maxIdx] = spanCols[maxIdx]! - 1;
		allocated -= 1;
	}
	while (allocated < usableCols) {
		let maxIdx = 0;
		for (let i = 1; i < spans.length; i++) {
			if (spans[i]![1] - spans[i]![0] > spans[maxIdx]![1] - spans[maxIdx]![0]) maxIdx = i;
		}
		spanCols[maxIdx] = spanCols[maxIdx]! + 1;
		allocated += 1;
	}

	const windows: ColumnWindow[] = [];
	for (let s = 0; s < spans.length; s++) {
		const [a, b] = spans[s]!;
		const count = spanCols[s]!;
		const step = (b - a) / count;
		for (let c = 0; c < count; c++) {
			const start = a + c * step;
			const end = a + (c + 1) * step;
			windows.push({ kind: "slice", start, end, ranges: [[start, end]] });
		}
		if (includeGaps && s < spans.length - 1) {
			windows.push({ kind: "gap", start: b, end: spans[s + 1]![0], ranges: [] });
		}
	}
	return windows.slice(0, cols);
}

/**
 * Resample a `TeamActivitySnapshot` onto `cols` terminal columns for both the
 * Overview parallelism sparkline and the Efficiency swimlane chart.
 */
export function sampleTeamTimeline(activity: TeamActivitySnapshot, cols: number): SampledTeamTimeline {
	const width = Math.max(0, Math.floor(cols));
	if (!activity.hasTimeline || width === 0) {
		return { cols: width, gapCols: [], concurrencySeries: [], peakConcurrency: 0, timeTicks: [], lanes: [] };
	}

	const windows = buildColumnWindows(activity.activeSpans, width);
	const gapCols: number[] = [];
	const concurrencySeries: number[] = new Array(windows.length).fill(0);

	const lanes: SampledTimelineLane[] = activity.agents.map((agent) => {
		const cells: ActivityCell[] = new Array(windows.length);
		const segs = agent.segments;
		let segIdx = 0;

		for (let c = 0; c < windows.length; c++) {
			const win = windows[c]!;
			if (win.kind === "gap") {
				cells[c] = "gap";
				continue;
			}
			let sliceLen = 0;
			for (const [rs, re] of win.ranges) sliceLen += Math.max(0, re - rs);
			if (sliceLen <= 0) {
				cells[c] = "absent";
				continue;
			}
			let llm = 0;
			let tool = 0;
			let wait = 0;
			let idle = 0;
			for (const [rs, re] of win.ranges) {
				while (segIdx < segs.length && segs[segIdx]!.end <= rs) {
					segIdx += 1;
				}
				for (let k = segIdx; k < segs.length; k++) {
					const seg = segs[k]!;
					if (seg.start >= re) break;
					const ov = overlapMs(seg.start, seg.end, rs, re);
					if (ov <= 0) continue;
					if (seg.state === "llm") llm += ov;
					else if (seg.state === "tool") tool += ov;
					else if (seg.state === "wait") wait += ov;
					else idle += ov;
				}
			}

			const running = llm + tool;
			concurrencySeries[c] = (concurrencySeries[c] ?? 0) + running / sliceLen;

			const present = running + wait + idle;
			if (present <= 0) {
				cells[c] = "absent";
			} else if (running / present >= 0.35 || (running >= wait && running >= idle && running > 0)) {
				cells[c] = llm >= tool ? "llm" : "tool";
			} else if (wait / present >= 0.3 || (wait >= idle && wait > 0)) {
				cells[c] = "wait";
			} else {
				cells[c] = "idle";
			}
		}

		return {
			name: agent.name,
			codename: agent.codename,
			role: agent.role,
			isBoss: agent.isBoss,
			cells,
			runningRate: agent.runningRate,
			waitingRate: agent.waitingRate,
			idleRate: agent.idleRate,
		};
	});

	let peakConcurrency = 0;
	for (let c = 0; c < windows.length; c++) {
		if (windows[c]!.kind === "gap") {
			gapCols.push(c);
			concurrencySeries[c] = -1;
		} else if (concurrencySeries[c]! > peakConcurrency) {
			peakConcurrency = concurrencySeries[c]!;
		}
	}

	// Build evenly spaced clock tick labels (up to 6 ticks depending on width).
	const timeTicks: Array<{ col: number; ts: number }> = [];
	const maxTicks = width >= 72 ? 6 : width >= 44 ? 4 : width >= 22 ? 2 : 0;
	if (maxTicks >= 2 && windows.length >= 2) {
		for (let i = 0; i < maxTicks; i++) {
			const idx = Math.round((i * (windows.length - 1)) / (maxTicks - 1));
			const w = windows[idx]!;
			const ts = w.kind === "gap" ? w.start : i === maxTicks - 1 ? w.end : w.start;
			timeTicks.push({ col: idx, ts });
		}
	}

	return {
		cols: windows.length,
		gapCols,
		concurrencySeries,
		peakConcurrency: Math.max(peakConcurrency, activity.peakParallelism),
		timeTicks,
		lanes,
	};
}
