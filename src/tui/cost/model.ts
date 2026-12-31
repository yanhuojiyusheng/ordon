import { type BilingualText, pickLang, type OrdonLanguage } from "../../i18n/index.js";
import { ZERO_USAGE, type MemberUsage, type Role } from "../../team/types.js";
import {
	buildTeamActivity,
	computeEffectiveSpanMs,
	type ActivityRosterEntry,
	type TeamActivitySnapshot,
} from "../../workflow/activity.js";
import { taskDisplayTitle } from "../../workflow/brief.js";
import {
	cacheHitRate,
	formatDuration,
	latestTaskHistoryByTaskId,
	metricBelongsToActiveGeneration,
	metricRecordKey,
	metricStatusForTaskOutcome,
	normalizeUsage,
	summarizeTaskMetrics,
} from "../../workflow/metrics.js";
import {
	analyzeSchedulingCost,
	type BossSchedulingCategoryKey,
	type SchedulingCostAnalysis,
	type WorkflowCostSummaryRow,
} from "../../workflow/scheduling-cost.js";
import { hasAnyOpsCounters } from "../../workflow/ops-counters.js";
import {
	summarizeTokenTrace,
	type AgentTraceSummary,
	type TokenTraceRecord,
	type TraceUsageTotals,
} from "../../workflow/token-trace.js";
import { sanitizeCellText } from "../view/canvas.js";
import type {
	CostAgentRow,
	CostArgResult,
	CostGoalRow,
	CostSnapshot,
	CostSnapshotInput,
	CostSortKey,
	CostTab,
} from "./types.js";

export const COST_TABS: readonly { key: CostTab; num: string; label: BilingualText; shortLabel: BilingualText }[] = [
	{ key: "overview", num: "1", label: { en: "Overview", zh: "总览" }, shortLabel: { en: "Sum", zh: "总览" } },
	{ key: "team", num: "2", label: { en: "Efficiency", zh: "效能" }, shortLabel: { en: "Eff", zh: "效能" } },
	{ key: "agents", num: "3", label: { en: "Members", zh: "成员" }, shortLabel: { en: "Mbr", zh: "成员" } },
	{ key: "goals", num: "4", label: { en: "Goal tree", zh: "目标树" }, shortLabel: { en: "Goal", zh: "目标" } },
	{ key: "diag", num: "5", label: { en: "Diagnostics", zh: "诊断" }, shortLabel: { en: "Diag", zh: "诊断" } },
	{ key: "turns", num: "6", label: { en: "Turns", zh: "流水" }, shortLabel: { en: "Turn", zh: "流水" } },
];

export const COST_SORT_ORDER: readonly CostSortKey[] = ["total", "output", "active", "cost", "cache", "turns"];

/** Digit hotkey (the `num` of a tab) → tab index, derived from the tab list so adding a tab needs no second edit. */
export function tabIndexForDigit(data: string, tabs: readonly { num: string }[] = COST_TABS): number {
	return tabs.findIndex((tab) => tab.num === data);
}

export function sortKeyLabel(key: CostSortKey, lang: OrdonLanguage = "en"): string {
	switch (key) {
		case "total":
			return pickLang(lang, { en: "Total tok", zh: "总Token" });
		case "output":
			return pickLang(lang, { en: "Output", zh: "输出" });
		case "active":
			return pickLang(lang, { en: "Running%", zh: "运行率" });
		case "cost":
			return pickLang(lang, { en: "Cost", zh: "费用" });
		case "cache":
			return pickLang(lang, { en: "Cache hit", zh: "缓存命中" });
		case "turns":
			return pickLang(lang, { en: "Turns", zh: "回合数" });
	}
}

export function nextSortKey(current: CostSortKey): CostSortKey {
	const idx = COST_SORT_ORDER.indexOf(current);
	return COST_SORT_ORDER[(idx + 1) % COST_SORT_ORDER.length] ?? "total";
}

/**
 * Parse the sub-arguments of `/ordon cost`:
 * - `--plain` / `-p` / `plain` / `text` -> plain-text notify output (works without a window, and for E2E text checks)
 * - `detail` / `--detail` / `-d` -> jump straight to the `agents` tab in the window, expand details in plain mode
 * - `overview` / `team` / `agents` / `goals` / `diag` / `turns` (or `1`..`6`, plus legacy aliases `tools`/`cache`/`bili`) -> initial tab
 */
export function parseCostArgs(restText: string): CostArgResult {
	const tokens = restText
		.trim()
		.split(/\s+/)
		.filter(Boolean);
	let mode: "window" | "plain" = "window";
	let detail = false;
	let tab: CostTab | undefined;

	for (const raw of tokens) {
		const tok = raw.toLowerCase();
		if (tok === "--plain" || tok === "-p" || tok === "plain" || tok === "text") {
			mode = "plain";
			continue;
		}
		if (tok === "detail" || tok === "--detail" || tok === "-d") {
			detail = true;
			continue;
		}
		if (tok === "overview" || tok === "summary" || tok === "1") {
			tab = "overview";
		} else if (
			tok === "team" ||
			tok === "efficiency" ||
			tok === "eff" ||
			tok === "parallel" ||
			tok === "concurrency" ||
			tok === "2"
		) {
			tab = "team";
		} else if (tok === "agents" || tok === "agent" || tok === "members" || tok === "member" || tok === "3") {
			tab = "agents";
		} else if (tok === "goals" || tok === "goal" || tok === "tree" || tok === "tasks" || tok === "4") {
			tab = "goals";
		} else if (
			tok === "diag" ||
			tok === "diagnostics" ||
			tok === "boss" ||
			tok === "schedule" ||
			tok === "sched" ||
			tok === "scheduling" ||
			tok === "tools" ||
			tok === "tool" ||
			tok === "edges" ||
			tok === "edge" ||
			tok === "cache" ||
			tok === "bili" ||
			tok === "compaction" ||
			tok === "5"
		) {
			tab = "diag";
		} else if (tok === "turns" || tok === "turn" || tok === "log" || tok === "logs" || tok === "trace" || tok === "6") {
			tab = "turns";
		}
	}

	return {
		mode,
		detail,
		...(tab ? { tab } : {}),
	};
}

/** Build a stable index key per row so detail popups do not shift when live rows stream in. */
export function turnRecordKey(record: TokenTraceRecord): string {
	return `${record.ts}:${record.agent.name}:${record.kind}:${record.turnIndex ?? -1}:${record.usage.total}`;
}

function emptyTotals(): TraceUsageTotals {
	return { input: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 0, reasoning: 0, total: 0 };
}

function extractWhoParts(who: string, explicitName?: string): { name: string; codename: string } {
	const match = /^(.+)\(([^()]+)\)$/.exec(who.trim());
	if (match) {
		return {
			codename: match[1]!.trim(),
			name: explicitName?.trim() || match[2]!.trim(),
		};
	}
	const name = explicitName?.trim() || who.trim() || "unknown";
	return { name, codename: who.trim() || name };
}

function mergeUsageTotals(
	live: import("../../team/types.js").MemberUsage | undefined,
	traceUsage: TraceUsageTotals | undefined,
): TraceUsageTotals {
	const liveNorm = live ? normalizeUsage(live) : undefined;
	if (!traceUsage) {
		const norm = liveNorm ?? normalizeUsage(ZERO_USAGE);
		return { ...norm, cacheWrite1h: 0, reasoning: 0 };
	}
	if (!liveNorm || traceUsage.total >= liveNorm.total) {
		return { ...traceUsage };
	}
	// If runtime started before tracing was enabled, keep the larger live cumulative usage and still attach the details captured by the trace.
	return {
		input: Math.max(liveNorm.input, traceUsage.input),
		cacheRead: Math.max(liveNorm.cacheRead, traceUsage.cacheRead),
		cacheWrite: Math.max(liveNorm.cacheWrite, traceUsage.cacheWrite),
		cacheWrite1h: traceUsage.cacheWrite1h,
		output: Math.max(liveNorm.output, traceUsage.output),
		reasoning: traceUsage.reasoning,
		total: Math.max(liveNorm.total, traceUsage.total),
	};
}

function mergeUsageWithTrace(
	live: import("../../team/types.js").MemberUsage | undefined,
	tr: AgentTraceSummary | undefined,
): TraceUsageTotals {
	return mergeUsageTotals(live, tr?.usage);
}

function addUsageTotals(target: TraceUsageTotals, source: TraceUsageTotals): void {
	target.input += source.input;
	target.cacheRead += source.cacheRead;
	target.cacheWrite += source.cacheWrite;
	target.cacheWrite1h += source.cacheWrite1h;
	target.output += source.output;
	target.reasoning += source.reasoning;
	target.total += source.total;
}

function traceNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function traceUsageTotals(record: TokenTraceRecord): TraceUsageTotals {
	return {
		input: traceNumber(record.usage.input),
		cacheRead: traceNumber(record.usage.cacheRead),
		cacheWrite: traceNumber(record.usage.cacheWrite),
		cacheWrite1h: traceNumber(record.usage.cacheWrite1h),
		output: traceNumber(record.usage.output),
		reasoning: traceNumber(record.usage.reasoning),
		total: traceNumber(record.usage.total),
	};
}

function splitTraceByHire(
	records: readonly TokenTraceRecord[],
	hiredAt: number,
): { active: TraceUsageTotals; activeCost: number; old: TraceUsageTotals; oldCost: number } {
	const active = emptyTotals();
	const old = emptyTotals();
	let activeCost = 0;
	let oldCost = 0;
	for (const record of records) {
		const usage = traceUsageTotals(record);
		const cost = traceNumber(record.usage.cost);
		if (record.ts > 0 && record.ts < hiredAt) {
			addUsageTotals(old, usage);
			oldCost += cost;
		} else {
			addUsageTotals(active, usage);
			activeCost += cost;
		}
	}
	return { active, activeCost, old, oldCost };
}

/**
 * Per-member trace lookup index replacing the O(metrics × traces) nested scan: exact `taskId` coverage is a Set lookup,
 * untasked timed coverage is a binary search over sorted `ts > 0` timestamps. Built once per member in O(T log T), so
 * every metric query costs O(log T) instead of O(T).
 */
interface MemberTraceIndex {
	taskIds: Set<string>;
	/** Sorted `ts > 0` timestamps of untasked (falsy `taskId`) traces. */
	untaskedTimedTs: number[];
	/** Legacy fallback for metrics without a valid start/finish interval. */
	hasTimedUntaskedTrace: boolean;
}

function buildMemberTraceIndex(records: readonly TokenTraceRecord[]): MemberTraceIndex {
	const taskIds = new Set<string>();
	const untaskedTimedTs: number[] = [];
	for (const record of records) {
		const taskId = record.taskId;
		if (typeof taskId === "string") taskIds.add(taskId);
		// Preserve legacy semantics: any falsy taskId (absent or empty string) counts as untasked.
		if (!taskId && record.ts > 0) untaskedTimedTs.push(record.ts);
	}
	untaskedTimedTs.sort((a, b) => a - b);
	return { taskIds, untaskedTimedTs, hasTimedUntaskedTrace: untaskedTimedTs.length > 0 };
}

/** Whether the sorted timestamp list contains a value inside the inclusive `[from, to]` range. */
function hasTimestampInRange(sortedTs: readonly number[], from: number, to: number): boolean {
	let lo = 0;
	let hi = sortedTs.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (sortedTs[mid]! < from) lo = mid + 1;
		else hi = mid;
	}
	return lo < sortedTs.length && sortedTs[lo]! <= to;
}

/**
 * Whether at least one same-name trace record already accounts for this metric's task/interval.
 * Untimed (ts<=0) traces only ever match by taskId: real traces always carry ts>0, so an untimed record is legacy/corrupt
 * data and must never suppress backfill for the whole member. `taskIdOnly` restricts previous-generation metrics to
 * exact taskId matches instead of the looser time-interval heuristic.
 */
function metricCoveredByTrace(
	index: MemberTraceIndex,
	metric: { taskId: string; startedAt: number; finishedAt: number },
	options?: { taskIdOnly?: boolean },
): boolean {
	if (index.taskIds.has(metric.taskId)) return true;
	if (options?.taskIdOnly) return false;
	const start = metric.startedAt > 0 ? metric.startedAt : 0;
	const finish = metric.finishedAt > 0 ? metric.finishedAt : 0;
	if (start === 0 || finish === 0) return index.hasTimedUntaskedTrace;
	const from = Math.min(start, finish);
	const to = Math.max(start, finish);
	return hasTimestampInRange(index.untaskedTimedTs, from, to);
}

function buildAgentRow(params: {
	name: string;
	codename: string;
	role: Role;
	department: string;
	isBoss: boolean;
	liveUsage?: import("../../team/types.js").MemberUsage;
	liveCost?: number;
	liveModel?: string;
	tr?: AgentTraceSummary;
	taskStat?: { runs: number; failed: number; cancelled: number };
	execFacts?: {
		tasksReceived: number;
		tasksCompleted: number;
		reworkRounds: number;
		contextResets: number;
		toolCalls: number;
	};
}): CostAgentRow {
	const { tr, taskStat, execFacts } = params;
	const usage = mergeUsageWithTrace(params.liveUsage, tr);
	const cost = Math.max(params.liveCost ?? 0, tr?.cost ?? 0);
	const topModel = tr?.topModel ?? params.liveModel;
	return {
		name: params.name,
		codename: params.codename,
		role: params.role,
		department: params.department || tr?.department || "",
		isBoss: params.isBoss,
		usage,
		cost,
		turns: tr?.turns ?? 0,
		otherRecords: tr?.otherRecords ?? 0,
		durationMs: tr?.durationMs ?? 0,
		avgDurationMs: tr?.avgDurationMs,
		cacheHitRate: cacheHitRate(usage),
		retries: tr?.retries ?? 0,
		errors: tr?.errors ?? 0,
		biliTurns: tr?.biliTurns ?? 0,
		...(topModel ? { topModel } : {}),
		...(taskStat
			? {
					runs: taskStat.runs,
					failed: taskStat.failed,
					...(taskStat.cancelled > 0 ? { cancelled: taskStat.cancelled } : {}),
				}
			: {}),
		...(execFacts
			? {
					tasksReceived: execFacts.tasksReceived,
					tasksCompleted: execFacts.tasksCompleted,
					reworkRounds: execFacts.reworkRounds,
					contextResets: execFacts.contextResets,
					toolCalls: execFacts.toolCalls,
				}
			: {}),
	};
}

export function buildCostSnapshot(input: CostSnapshotInput): CostSnapshot {
	const now = input.now ?? Date.now();
	const metricsSummary = summarizeTaskMetrics(input.metrics, input.taskHistory);
	const latestHistory = latestTaskHistoryByTaskId(input.taskHistory);
	const traceSummary = summarizeTokenTrace(input.traces);

	// Count each member's final success/failure per taskId, matching summarizeTaskMetrics' semantics (talk/distill rows excluded from task counts).
	const dedupTasks = new Map<string, { member: string; status: string }>();
	for (const m of input.metrics) {
		if (m.kind === "talk" || m.kind === "distill") continue;
		dedupTasks.set(m.taskId, { member: m.member, status: m.status });
	}
	for (const h of latestHistory.values()) {
		const existing = dedupTasks.get(h.taskId);
		if (existing) existing.status = metricStatusForTaskOutcome(h.outcome);
	}
	const taskByMember = new Map<string, { runs: number; failed: number; cancelled: number }>();
	for (const task of dedupTasks.values()) {
		const prev = taskByMember.get(task.member) ?? { runs: 0, failed: 0, cancelled: 0 };
		prev.runs += 1;
		if (task.status === "failed") prev.failed += 1;
		else if (task.status === "cancelled") prev.cancelled += 1;
		taskByMember.set(task.member, prev);
	}

	// Objective per-member execution facts aggregated across tasks, taskHistory, metrics, traces, and profiles.
	const memberTaskMap = new Map<string, Map<string, { status: string; reworks: number; authoritative: boolean }>>();
	const recordMemberTask = (member: string, taskId: string, status: string, reworks: number, authoritative = false): void => {
		if (!member || !taskId) return;
		let map = memberTaskMap.get(member);
		if (!map) {
			map = new Map();
			memberTaskMap.set(member, map);
		}
		const prev = map.get(taskId);
		const bestReworks = Math.max(prev?.reworks ?? 0, Math.max(0, reworks));
		const nextStatus = authoritative
			? status
			: prev?.authoritative
				? prev.status
				: !prev || status === "done"
					? status
					: prev.status;
		map.set(taskId, {
			status: nextStatus,
			reworks: bestReworks,
			authoritative: (prev?.authoritative ?? false) || authoritative,
		});
	};
	for (const m of input.metrics) {
		if (m.kind === "talk" || m.kind === "distill") continue;
		recordMemberTask(m.member, m.taskId, m.status, 0);
	}
	for (const h of latestHistory.values()) {
		const reworks = Math.max(h.reworkCount ?? 0, h.deliverableVersion && h.deliverableVersion > 1 ? h.deliverableVersion - 1 : 0);
		recordMemberTask(h.target, h.taskId, metricStatusForTaskOutcome(h.outcome), reworks, true);
	}
	for (const t of input.tasks ?? []) {
		const reworks = t.deliverableVersion && t.deliverableVersion > 1 ? t.deliverableVersion - 1 : 0;
		recordMemberTask(t.target, t.taskId, t.state, reworks);
	}

	const toolCallsByAgent = new Map<string, number>();
	const resetsByAgent = new Map<string, number>();
	for (const rec of input.traces) {
		const name = rec.agent.name;
		if (!name) continue;
		const calls = rec.action.toolCalls.length;
		if (calls > 0) toolCallsByAgent.set(name, (toolCallsByAgent.get(name) ?? 0) + calls);
		if (rec.kind === "compaction" || rec.compression.kind === "pi_compact") {
			resetsByAgent.set(name, (resetsByAgent.get(name) ?? 0) + 1);
		}
	}

	const profileByMember = new Map<string, { completed: number; reworks: number; resets: number }>();
	for (const [key, prof] of Object.entries(input.profiles ?? {})) {
		if (!prof) continue;
		const memberName = (prof.name || key.split("#")[0] || "").trim();
		if (!memberName) continue;
		const prev = profileByMember.get(memberName) ?? { completed: 0, reworks: 0, resets: 0 };
		prev.completed += Math.max(0, prof.doneCount ?? 0);
		prev.reworks += Math.max(0, prof.reworkCount ?? 0);
		prev.resets += Math.max(0, prof.explorerStats?.resetCount ?? 0);
		profileByMember.set(memberName, prev);
	}

	const execFactsOf = (memberName: string) => {
		const taskMap = memberTaskMap.get(memberName);
		const prof = profileByMember.get(memberName);
		let tasksReceived = taskMap?.size ?? 0;
		let tasksCompleted = 0;
		let reworkRounds = 0;
		if (taskMap) {
			for (const t of taskMap.values()) {
				if (t.status === "done") tasksCompleted += 1;
				reworkRounds += t.reworks;
			}
		}
		if (prof) {
			tasksCompleted = Math.max(tasksCompleted, prof.completed);
			tasksReceived = Math.max(tasksReceived, tasksCompleted);
			reworkRounds = Math.max(reworkRounds, prof.reworks);
		}
		const contextResets = Math.max(resetsByAgent.get(memberName) ?? 0, prof?.resets ?? 0);
		const toolCalls = toolCallsByAgent.get(memberName) ?? 0;
		if (tasksReceived === 0 && tasksCompleted === 0 && reworkRounds === 0 && contextResets === 0 && toolCalls === 0) {
			return undefined;
		}
		return { tasksReceived, tasksCompleted, reworkRounds, contextResets, toolCalls };
	};

	const traceByAgent = new Map(traceSummary.byAgent.map((a) => [a.name, a]));
	const traceRecordsByAgent = new Map<string, TokenTraceRecord[]>();
	for (const rec of input.traces) {
		const name = rec.agent.name;
		if (!name) continue;
		const records = traceRecordsByAgent.get(name);
		if (records) records.push(rec);
		else traceRecordsByAgent.set(name, [rec]);
	}
	const traceIndexByAgent = new Map<string, MemberTraceIndex>();
	const traceIndexOf = (name: string): MemberTraceIndex => {
		let index = traceIndexByAgent.get(name);
		if (!index) {
			index = buildMemberTraceIndex(traceRecordsByAgent.get(name) ?? []);
			traceIndexByAgent.set(name, index);
		}
		return index;
	};
	const agentMap = new Map<string, CostAgentRow>();

	const bossTrace = traceByAgent.get("boss");
	if (input.boss || bossTrace) {
		agentMap.set(
			"boss",
			buildAgentRow({
				name: "boss",
				codename: "前台",
				role: "boss",
				department: "",
				isBoss: true,
				liveUsage: input.boss?.usage,
				liveCost: input.boss?.cost,
				tr: bossTrace,
				execFacts: execFactsOf("boss"),
			}),
		);
	}

	const rosterMerged = new Map<string, ActivityRosterEntry>();
	for (const entry of input.roster ?? []) {
		if (!entry.name) continue;
		rosterMerged.set(entry.name, { ...entry });
	}

	for (const row of input.members) {
		const { name, codename } = extractWhoParts(row.who, row.name);
		if (!name || name === "boss") continue;
		const tr = traceByAgent.get(name);
		const liveUsage = row.usage ?? { ...ZERO_USAGE, total: row.tokens };
		const resolvedCodename = tr?.codename || codename;
		const resolvedRole = row.role ?? tr?.role ?? "worker";
		const resolvedDept = row.department || tr?.department || "";
		const agentRow = buildAgentRow({
			name,
			codename: resolvedCodename,
			role: resolvedRole,
			department: resolvedDept,
			isBoss: false,
			liveUsage,
			liveCost: row.cost,
			liveModel: row.model,
			tr,
			taskStat: taskByMember.get(name),
			execFacts: execFactsOf(name),
		});
		const traceRecords = traceRecordsByAgent.get(name);
		if (traceRecords && traceRecords.length > 0 && row.hiredAt !== undefined && Number.isFinite(row.hiredAt)) {
			// Generation boundary: merge live usage with the current generation, and add previous generations' trace spend.
			const split = splitTraceByHire(traceRecords, row.hiredAt);
			const active = mergeUsageTotals(liveUsage, split.active);
			addUsageTotals(active, split.old);
			agentRow.usage = active;
			agentRow.cost = Math.max(row.cost ?? 0, split.activeCost) + split.oldCost;
			agentRow.cacheHitRate = cacheHitRate(active);
		}
		agentMap.set(name, agentRow);
		if (!rosterMerged.has(name) && row.hiredAt !== undefined) {
			rosterMerged.set(name, {
				name,
				codename: resolvedCodename,
				role: resolvedRole,
				department: resolvedDept,
				hiredAt: row.hiredAt,
			});
		}
	}

	// Historical members that were fired but still left consumption in the trace are shown too.
	for (const tr of traceSummary.byAgent) {
		if (agentMap.has(tr.name)) continue;
		agentMap.set(
			tr.name,
			buildAgentRow({
				name: tr.name,
				codename: tr.codename || tr.name,
				role: tr.role,
				department: tr.department,
				isBoss: tr.name === "boss",
				tr,
				taskStat: taskByMember.get(tr.name),
				execFacts: execFactsOf(tr.name),
			}),
		);
	}

	// Metrics backfill covers departed members once trace tracking is off or rotated, and keeps a same-name rehire's
	// previous-generation spend in the total. Rows already represented by a trace or the active generation are skipped.
	const activeHiredAt = new Map<string, number | undefined>();
	if (input.boss || bossTrace) activeHiredAt.set("boss", undefined);
	for (const row of input.members) {
		const { name } = extractWhoParts(row.who, row.name);
		if (name) activeHiredAt.set(name, row.hiredAt);
	}
	const extraUsageByMember = new Map<
		string,
		{ usage: MemberUsage; cost: number; codename?: string; role?: Role; department?: string; latestAt: number }
	>();
	const seenMetricKeys = new Set<string>();
	const distillationUsage = emptyTotals();
	let distillationCost = 0;
	let distillationCount = 0;
	for (const m of input.metrics) {
		const key = metricRecordKey(m);
		if (seenMetricKeys.has(key)) continue;
		seenMetricKeys.add(key);
		if (m.kind === "distill") {
			const usage = normalizeUsage(m.usage);
			distillationCount += 1;
			distillationUsage.input += usage.input;
			distillationUsage.output += usage.output;
			distillationUsage.cacheRead += usage.cacheRead;
			distillationUsage.cacheWrite += usage.cacheWrite;
			distillationUsage.total += usage.total;
			distillationCost += m.cost;
			continue;
		}
		const activeMember = activeHiredAt.has(m.member);
		if (activeMember && metricBelongsToActiveGeneration(m, activeHiredAt.get(m.member))) continue;
		// A metric reaching here for an active member is from a previous hire generation: dedup only by taskId.
		if (metricCoveredByTrace(traceIndexOf(m.member), m, { taskIdOnly: activeMember })) continue;
		let bucket = extraUsageByMember.get(m.member);
		if (!bucket) {
			bucket = { usage: { ...ZERO_USAGE }, cost: 0, latestAt: -Infinity };
			extraUsageByMember.set(m.member, bucket);
		}
		const usage = normalizeUsage(m.usage);
		bucket.usage.input += usage.input;
		bucket.usage.output += usage.output;
		bucket.usage.cacheRead += usage.cacheRead;
		bucket.usage.cacheWrite += usage.cacheWrite;
		bucket.usage.total += usage.total;
		bucket.cost += m.cost;
		if (m.finishedAt >= bucket.latestAt) {
			bucket.latestAt = m.finishedAt;
			bucket.codename = m.codename;
			bucket.role = m.role;
			bucket.department = m.department;
		}
	}
	for (const [name, extra] of extraUsageByMember) {
		const existing = agentMap.get(name);
		if (existing) {
			existing.usage.input += extra.usage.input;
			existing.usage.output += extra.usage.output;
			existing.usage.cacheRead += extra.usage.cacheRead;
			existing.usage.cacheWrite += extra.usage.cacheWrite;
			existing.usage.total += extra.usage.total;
			existing.cost += extra.cost;
			existing.cacheHitRate = cacheHitRate(existing.usage);
			continue;
		}
		agentMap.set(
			name,
			buildAgentRow({
				name,
				codename: extra.codename || name,
				role: extra.role ?? "worker",
				department: extra.department ?? "",
				isBoss: name === "boss",
				liveUsage: extra.usage,
				liveCost: extra.cost,
				taskStat: taskByMember.get(name),
				execFacts: execFactsOf(name),
			}),
		);
	}

	const unsortedAgents = [...agentMap.values()];
	const activity = buildTeamActivity({
		traces: input.traces,
		metrics: input.metrics,
		tasks: input.tasks,
		taskHistory: input.taskHistory,
		roster: [...rosterMerged.values()],
		agentUsage: unsortedAgents.map((a) => ({
			name: a.name,
			role: a.role,
			total: a.usage.total,
			output: a.usage.output,
		})),
		silentGapMs: input.silentGapMs,
		now,
	});

	for (const row of unsortedAgents) {
		const act = activity.agentMap.get(row.name);
		if (!act) continue;
		row.runningRate = act.runningRate;
		row.waitingRate = act.waitingRate;
		row.idleRate = act.idleRate;
		row.activeMs = act.runningMs;
		row.llmMs = act.llmMs;
		row.toolMs = act.toolMs;
		row.waitMs = act.waitMs;
		row.idleMs = act.idleMs;
		row.presentMs = act.presentMs;
	}

	// Token-first ranking: order by total tokens descending so expensive boss models never dominate work ranking.
	const agents = sortCostAgents(unsortedAgents, "total");
	const totalUsage = emptyTotals();
	let totalCost = 0;
	for (const row of agents) {
		totalUsage.input += row.usage.input;
		totalUsage.cacheRead += row.usage.cacheRead;
		totalUsage.cacheWrite += row.usage.cacheWrite;
		totalUsage.cacheWrite1h += row.usage.cacheWrite1h;
		totalUsage.output += row.usage.output;
		totalUsage.reasoning += row.usage.reasoning;
		totalUsage.total += row.usage.total;
		totalCost += row.cost;
	}
	if (distillationCount > 0) {
		totalUsage.input += distillationUsage.input;
		totalUsage.cacheRead += distillationUsage.cacheRead;
		totalUsage.cacheWrite += distillationUsage.cacheWrite;
		totalUsage.output += distillationUsage.output;
		totalUsage.total += distillationUsage.total;
		totalCost += distillationCost;
	}

	const recentTurns = [...input.traces].sort((a, b) => b.ts - a.ts).slice(0, 200);
	const { rows: goalRows, rootCount: goalRootCount } = buildCostGoalRows(input);
	const scheduling = analyzeSchedulingCost({
		traces: input.traces,
		metrics: input.metrics,
		tasks: input.tasks,
		taskHistory: input.taskHistory,
		workflows: input.workflows,
		workflowHistory: input.workflowHistory,
		activity,
		verifications: input.verifications,
		...(input.opsCounters ? { opsCounters: input.opsCounters } : {}),
		now,
	});

	return {
		generatedAt: now,
		hasData:
			agents.length > 0 ||
			input.metrics.length > 0 ||
			input.traces.length > 0 ||
			goalRows.length > 0 ||
			hasAnyOpsCounters(input.opsCounters),
		hasTraces: input.traces.length > 0,
		totalTokens: totalUsage.total,
		totalCost,
		totalUsage,
		overallCacheHitRate: cacheHitRate(totalUsage),
		distillation: { count: distillationCount, usage: distillationUsage, cost: distillationCost },
		agents,
		metricsSummary,
		traceSummary,
		activity,
		scheduling,
		recentTurns,
		allTraces: input.traces.slice(),
		goalRows,
		goalRootCount,
	};
}

interface GoalDraftNode {
	taskId: string;
	parentTaskId?: string;
	rootTaskId?: string;
	title: string;
	target: string;
	targetLabel: string;
	department: string;
	status: string;
	isLive: boolean;
	createdAt: number;
	activityAt: number;
	ownDurationMs: number;
	ownTokens: number;
	ownCost: number;
	intervals: Array<[number, number]>;
	summary?: string;
	text?: string;
	deliverablePath?: string;
	deliverableVersion?: number;
	reportPath?: string;
}

function makeCostTreePrefixes(ancestorsHasNext: readonly boolean[], isLast: boolean): { unicode: string; ascii: string } {
	if (ancestorsHasNext.length === 0) return { unicode: "", ascii: "" };
	let unicode = "";
	let ascii = "";
	for (let i = 0; i < ancestorsHasNext.length - 1; i += 1) {
		const hasNext = ancestorsHasNext[i];
		unicode += hasNext ? "│  " : "   ";
		ascii += hasNext ? "|  " : "   ";
	}
	unicode += isLast ? "└─ " : "├─ ";
	ascii += isLast ? "`- " : "|- ";
	return { unicode, ascii };
}

/** Merge metrics / taskHistory / inFlightTasks into a cost task tree attributed by top-level goal. */
export function buildCostGoalRows(input: Pick<CostSnapshotInput, "metrics" | "tasks" | "taskHistory" | "now">): {
	rows: CostGoalRow[];
	rootCount: number;
} {
	const now = input.now ?? Date.now();
	const nodes = new Map<string, GoalDraftNode>();

	// 1) metrics accumulate each task's own duration, tokens and cost.
	for (const m of input.metrics) {
		const ivs: Array<[number, number]> =
			m.foldedIntervals && m.foldedIntervals.length > 0
				? m.foldedIntervals.map(([s, e]) => [s, e])
				: m.finishedAt > m.startedAt
					? [[m.startedAt, m.finishedAt]]
					: [];
		const prev = nodes.get(m.taskId);
		if (prev) {
			prev.ownDurationMs += m.durationMs;
			prev.ownTokens += m.usage.total;
			prev.ownCost += m.cost;
			prev.status = m.status;
			prev.activityAt = Math.max(prev.activityAt, m.finishedAt);
			prev.intervals.push(...ivs);
			if (!prev.parentTaskId && m.parentTaskId) prev.parentTaskId = m.parentTaskId;
			if (!prev.rootTaskId && m.rootTaskId) prev.rootTaskId = m.rootTaskId;
			if (m.title && prev.title === prev.taskId) prev.title = m.title;
		} else {
			nodes.set(m.taskId, {
				taskId: m.taskId,
				...(m.parentTaskId ? { parentTaskId: m.parentTaskId } : {}),
				...(m.rootTaskId ? { rootTaskId: m.rootTaskId } : {}),
				title: m.title || m.taskId,
				target: m.member,
				targetLabel: m.codename || m.member,
				department: m.department,
				status: m.status,
				isLive: false,
				createdAt: m.startedAt,
				activityAt: m.finishedAt,
				ownDurationMs: m.durationMs,
				ownTokens: m.usage.total,
				ownCost: m.cost,
				intervals: ivs,
			});
		}
	}

	// 2) taskHistory fills in titles, parent/child lineage, body and completion summary.
	for (const h of latestTaskHistoryByTaskId(input.taskHistory).values()) {
		const prev = nodes.get(h.taskId);
		const title = taskDisplayTitle(h.title, h.text) || h.taskId;
		if (prev) {
			prev.title = title;
			if (h.parentTaskId) prev.parentTaskId = h.parentTaskId;
			if (h.rootTaskId) prev.rootTaskId = h.rootTaskId;
			prev.target = h.target;
			prev.targetLabel = h.targetLabel;
			prev.department = h.department;
			prev.status = h.outcome;
			prev.createdAt = Math.min(prev.createdAt || h.createdAt, h.createdAt);
			prev.activityAt = Math.max(prev.activityAt, h.finishedAt);
			if (prev.ownDurationMs === 0) prev.ownDurationMs = h.durationMs;
			if (prev.intervals.length === 0 && h.finishedAt > h.createdAt) {
				prev.intervals.push([h.createdAt, h.finishedAt]);
			}
			prev.summary = h.summary;
			prev.text = h.text;
			if (h.deliverablePath) prev.deliverablePath = h.deliverablePath;
			if (h.deliverableVersion !== undefined) prev.deliverableVersion = h.deliverableVersion;
			if (h.reportPath) prev.reportPath = h.reportPath;
		} else {
			nodes.set(h.taskId, {
				taskId: h.taskId,
				...(h.parentTaskId ? { parentTaskId: h.parentTaskId } : {}),
				...(h.rootTaskId ? { rootTaskId: h.rootTaskId } : {}),
				title,
				target: h.target,
				targetLabel: h.targetLabel,
				department: h.department,
				status: h.outcome,
				isLive: false,
				createdAt: h.createdAt,
				activityAt: h.finishedAt,
				ownDurationMs: h.durationMs,
				ownTokens: 0,
				ownCost: 0,
				intervals: h.finishedAt > h.createdAt ? [[h.createdAt, h.finishedAt]] : [],
				summary: h.summary,
				text: h.text,
				...(h.deliverablePath ? { deliverablePath: h.deliverablePath } : {}),
				...(h.deliverableVersion !== undefined ? { deliverableVersion: h.deliverableVersion } : {}),
				...(h.reportPath ? { reportPath: h.reportPath } : {}),
			});
		}
	}

	// 3) in-flight tasks override live state (including the boss root task and any unclosed parent/child task).
	for (const t of input.tasks ?? []) {
		const prev = nodes.get(t.taskId);
		const title = taskDisplayTitle(t.title, t.text) || t.taskId;
		const startedAt =
			typeof t.startedAt === "number" && Number.isFinite(t.startedAt) && t.startedAt > 0 ? t.startedAt : undefined;
		// Match `buildTeamActivity` (src/workflow/activity.ts): only a task that is truly executing grows with the clock.
		// Queued/pending_review rows (or a row that already reported done) must not turn acceptance wait into work time.
		const running = t.state === "active" && t.reportedDone !== true && startedAt !== undefined;
		// `InFlightTaskRecord` does not expose `deliveredAt`; read it defensively so a metric-less pending_review
		// row is still capped at its delivery time instead of falling back to `now`.
		const rawDeliveredAt = (t as { deliveredAt?: unknown }).deliveredAt;
		const deliveredAt =
			typeof rawDeliveredAt === "number" && Number.isFinite(rawDeliveredAt) && rawDeliveredAt > 0 ? rawDeliveredAt : undefined;
		const start = startedAt ?? t.createdAt;
		const end = running ? Math.max(now, start) : Math.max(start, deliveredAt ?? start);
		if (prev) {
			prev.title = title;
			if (t.parentTaskId) prev.parentTaskId = t.parentTaskId;
			if (t.rootTaskId) prev.rootTaskId = t.rootTaskId;
			prev.target = t.target;
			prev.targetLabel = t.targetLabel;
			prev.department = t.department;
			prev.status = t.state;
			prev.isLive = true;
			prev.activityAt = Math.max(prev.activityAt, start);
			if (end > start) prev.intervals.push([start, end]);
			prev.text = t.text;
			if (t.deliverablePath) prev.deliverablePath = t.deliverablePath;
			if (t.deliverableVersion !== undefined) prev.deliverableVersion = t.deliverableVersion;
			if (t.reportPath) prev.reportPath = t.reportPath;
		} else {
			nodes.set(t.taskId, {
				taskId: t.taskId,
				...(t.parentTaskId ? { parentTaskId: t.parentTaskId } : {}),
				...(t.rootTaskId ? { rootTaskId: t.rootTaskId } : {}),
				title,
				target: t.target,
				targetLabel: t.targetLabel,
				department: t.department,
				status: t.state,
				isLive: true,
				createdAt: t.createdAt,
				activityAt: start,
				ownDurationMs: 0,
				ownTokens: 0,
				ownCost: 0,
				intervals: end > start ? [[start, end]] : [],
				text: t.text,
				...(t.deliverablePath ? { deliverablePath: t.deliverablePath } : {}),
				...(t.deliverableVersion !== undefined ? { deliverableVersion: t.deliverableVersion } : {}),
				...(t.reportPath ? { reportPath: t.reportPath } : {}),
			});
		}
	}

	if (nodes.size === 0) return { rows: [], rootCount: 0 };

	const childrenMap = new Map<string, GoalDraftNode[]>();
	const roots: GoalDraftNode[] = [];
	for (const node of nodes.values()) {
		const pid =
			node.parentTaskId && node.parentTaskId !== node.taskId && nodes.has(node.parentTaskId)
				? node.parentTaskId
				: node.rootTaskId && node.rootTaskId !== node.taskId && nodes.has(node.rootTaskId)
					? node.rootTaskId
					: undefined;
		if (pid) {
			const list = childrenMap.get(pid) ?? [];
			list.push(node);
			childrenMap.set(pid, list);
		} else {
			roots.push(node);
		}
	}

	interface Rollup {
		tasks: number;
		done: number;
		live: number;
		durationMs: number;
		staffWorkMs: number;
		intervals: Array<[number, number]>;
		tokens: number;
		cost: number;
		maxActivity: number;
	}
	const rollups = new Map<string, Rollup>();
	const computeRollup = (id: string, stack = new Set<string>()): Rollup => {
		const cached = rollups.get(id);
		if (cached) return cached;
		const node = nodes.get(id);
		if (!node || stack.has(id)) {
			return {
				tasks: 0,
				done: 0,
				live: 0,
				durationMs: 0,
				staffWorkMs: 0,
				intervals: [],
				tokens: 0,
				cost: 0,
				maxActivity: 0,
			};
		}
		stack.add(id);
		const kids = childrenMap.get(id) ?? [];
		const isBossContainer = node.target === "boss" && kids.length > 0;
		const res: Rollup = {
			tasks: 1,
			done: node.status === "done" ? 1 : 0,
			live: node.isLive ? 1 : 0,
			durationMs: node.ownDurationMs,
			staffWorkMs: isBossContainer ? 0 : node.ownDurationMs,
			intervals: [...node.intervals],
			tokens: node.ownTokens,
			cost: node.ownCost,
			maxActivity: node.activityAt,
		};
		for (const child of kids) {
			const sub = computeRollup(child.taskId, stack);
			res.tasks += sub.tasks;
			res.done += sub.done;
			res.live += sub.live;
			res.durationMs += sub.durationMs;
			res.staffWorkMs += sub.staffWorkMs;
			res.intervals.push(...sub.intervals);
			res.tokens += sub.tokens;
			res.cost += sub.cost;
			res.maxActivity = Math.max(res.maxActivity, sub.maxActivity);
		}
		stack.delete(id);
		rollups.set(id, res);
		return res;
	};

	for (const node of nodes.values()) computeRollup(node.taskId);
	roots.sort((a, b) => {
		const ra = rollups.get(a.taskId)!;
		const rb = rollups.get(b.taskId)!;
		return rb.maxActivity - ra.maxActivity || rb.tokens - ra.tokens || rb.cost - ra.cost || a.taskId.localeCompare(b.taskId);
	});
	for (const kids of childrenMap.values()) {
		kids.sort((a, b) => a.createdAt - b.createdAt || a.taskId.localeCompare(b.taskId));
	}

	const rows: CostGoalRow[] = [];
	const visited = new Set<string>();
	const visit = (node: GoalDraftNode, rootId: string, depth: number, ancestorsHasNext: boolean[], isLast: boolean): void => {
		if (visited.has(node.taskId)) return;
		visited.add(node.taskId);
		const r = rollups.get(node.taskId)!;
		const prefix = makeCostTreePrefixes(ancestorsHasNext, isLast);
		const treeWallMs = computeEffectiveSpanMs(r.intervals);
		rows.push({
			taskId: node.taskId,
			rootTaskId: rootId,
			...(node.parentTaskId ? { parentTaskId: node.parentTaskId } : {}),
			title: node.title,
			target: node.target,
			targetLabel: node.targetLabel,
			department: node.department,
			depth,
			branchPrefix: prefix.unicode,
			branchPrefixAscii: prefix.ascii,
			status: node.status,
			isLive: node.isLive,
			ownDurationMs: node.ownDurationMs,
			ownTokens: node.ownTokens,
			ownCost: node.ownCost,
			treeTasks: r.tasks,
			treeDone: r.done,
			treeLive: r.live,
			treeDurationMs: r.durationMs,
			treeWallMs,
			treeStaffWorkMs: r.staffWorkMs,
			treeTokens: r.tokens,
			treeCost: r.cost,
			...(node.summary ? { summary: node.summary } : {}),
			...(node.text ? { text: node.text } : {}),
			...(node.deliverablePath ? { deliverablePath: node.deliverablePath } : {}),
			...(node.deliverableVersion !== undefined ? { deliverableVersion: node.deliverableVersion } : {}),
			...(node.reportPath ? { reportPath: node.reportPath } : {}),
		});
		const kids = childrenMap.get(node.taskId) ?? [];
		kids.forEach((child, idx) => {
			const childLast = idx === kids.length - 1;
			visit(child, rootId, depth + 1, [...ancestorsHasNext, !childLast], childLast);
		});
	};

	// Cycle fallback: a parentTaskId cycle leaves its whole ring unreachable from any root, so surface each remaining
	// component as its own depth-0 row instead of silently dropping its cost.
	const reachable = new Set<string>();
	const markReachable = (node: GoalDraftNode): void => {
		if (reachable.has(node.taskId)) return;
		reachable.add(node.taskId);
		for (const child of childrenMap.get(node.taskId) ?? []) markReachable(child);
	};
	for (const root of roots) markReachable(root);
	const orphanRoots: GoalDraftNode[] = [];
	for (const node of nodes.values()) {
		if (reachable.has(node.taskId)) continue;
		orphanRoots.push(node);
		markReachable(node);
	}
	const allRoots = [...roots, ...orphanRoots];
	allRoots.forEach((root, idx) => {
		visit(root, root.taskId, 0, [], idx === allRoots.length - 1);
	});
	return { rows, rootCount: allRoots.length };
}

/** Render the plain-text "cost attributed by top-level goal" tree (used by `/ordon cost goals --plain` and `--plain -d`). */
export function renderGoalTreePlain(rows: readonly CostGoalRow[], lang: OrdonLanguage = "en"): string[] {
	if (rows.length === 0) return [];
	const lines = [pickLang(lang, { en: "Cost by goal (task tree):", zh: "按大目标汇总（任务树）：" })];
	for (const row of rows) {
		const done = pickLang(lang, { en: "done", zh: "完成" });
		const failed = pickLang(lang, { en: "failed", zh: "失败" });
		const live = pickLang(lang, { en: "live", zh: "在途" });
		const statusMark = row.isLive
			? pickLang(lang, { en: `[live:${row.status}]`, zh: `[在途:${row.status}]` })
			: row.status === "done"
				? `[${done}]`
				: row.status === "failed"
					? `[${failed}]`
					: `[${row.status}]`;
		const wallMs = row.treeWallMs ?? 0;
		const staffWorkMs = row.treeStaffWorkMs ?? 0;
		const timePart =
			row.depth === 0 && row.treeTasks > 1 && wallMs > 0
				? pickLang(lang, {
						en: `wall ${formatDuration(wallMs)} / work ${formatDuration(staffWorkMs || row.treeDurationMs)}`,
						zh: `墙钟 ${formatDuration(wallMs)} / 工时 ${formatDuration(staffWorkMs || row.treeDurationMs)}`,
					})
				: formatDuration(row.depth === 0 && row.treeTasks > 1 ? row.treeDurationMs : row.ownDurationMs);
		const metricsText =
			row.depth === 0 && row.treeTasks > 1
				? pickLang(lang, {
						en: `${row.treeTasks} tasks (${row.treeDone} done${row.treeLive > 0 ? ` / ${row.treeLive} ${live}` : ""})  ${timePart}  ${row.treeTokens} tok  $${row.treeCost.toFixed(4)}`,
						zh: `共 ${row.treeTasks} 项（完工 ${row.treeDone}${row.treeLive > 0 ? `/在途 ${row.treeLive}` : ""}）  ${timePart}  ${row.treeTokens} tok  $${row.treeCost.toFixed(4)}`,
					})
				: `${timePart}  ${row.ownTokens} tok  $${row.ownCost.toFixed(4)}`;
		// Task titles, targets and statuses are model-authored and this plain tree is spliced straight into `/ordon cost --detail`
		// notify text, so each dynamic value is sanitized before it is joined into the line.
		lines.push(
			`  ${row.branchPrefix}${sanitizeCellText(statusMark)} ${sanitizeCellText(row.title)} (${sanitizeCellText(row.targetLabel)})  ${metricsText}`,
		);
	}
	return lines;
}

/** Render a concise plain-text team-efficiency section appended to `/ordon cost --plain`. */
export function renderActivityPlain(activity: TeamActivitySnapshot, lang: OrdonLanguage = "en"): string[] {
	if (!activity.hasTimeline) return [];
	const t = (en: string, zh: string): string => pickLang(lang, { en, zh });
	const pct = (v: number | undefined): string => (v === undefined ? "-" : `${Math.round(v * 100)}%`);
	const lines: string[] = [t("Team efficiency:", "团队效能：")];

	const wall = formatDuration(activity.effectiveWallMs);
	const gapNote =
		activity.trimmedGaps.length > 0
			? t(
					` (trimmed ${activity.trimmedGaps.length} silent gap, ${formatDuration(activity.trimmedGapMs)})`,
					`（已切 ${activity.trimmedGaps.length} 段静默，共 ${formatDuration(activity.trimmedGapMs)}）`,
				)
			: "";
	lines.push(
		t(
			`  Wall clock: ${wall}${gapNote}  avg parallelism: ${activity.avgParallelism.toFixed(1)}x  peak: ${activity.peakParallelism}`,
			`  有效墙钟：${wall}${gapNote}  平均并行：${activity.avgParallelism.toFixed(1)}×  峰值：${activity.peakParallelism} 人`,
		),
	);

	if (activity.staffCount > 0) {
		lines.push(
			t(
				`  Staff utilization (${activity.staffCount}): running ${pct(activity.staffRunningRate)} / waiting ${pct(activity.staffWaitingRate)} / idle ${pct(activity.staffIdleRate)}`,
				`  下属利用率（${activity.staffCount} 人）：运行 ${pct(activity.staffRunningRate)} / 等待 ${pct(activity.staffWaitingRate)} / 空闲 ${pct(activity.staffIdleRate)}`,
			),
		);
	}

	const signals: string[] = [];
	if (activity.tailShare !== undefined) {
		signals.push(t(`long tail ${pct(activity.tailShare)}`, `长尾 ${pct(activity.tailShare)}`));
	}
	if (activity.management.tokenShare !== undefined) {
		signals.push(
			t(
				`mgmt tokens ${pct(activity.management.tokenShare)} (out ${pct(activity.management.outputShare)})`,
				`管理开销 Token ${pct(activity.management.tokenShare)}（输出 ${pct(activity.management.outputShare)}）`,
			),
		);
	}
	if (activity.avgDispatchLatencyMs !== undefined) {
		signals.push(t(`dispatch ${formatDuration(activity.avgDispatchLatencyMs)}`, `派活均 ${formatDuration(activity.avgDispatchLatencyMs)}`));
	}
	if (activity.avgAcceptLatencyMs !== undefined) {
		signals.push(t(`review ${formatDuration(activity.avgAcceptLatencyMs)}`, `验收均 ${formatDuration(activity.avgAcceptLatencyMs)}`));
	}
	if (activity.reworkRate !== undefined && activity.reworkTasks > 0) {
		signals.push(
			t(
				`rework ${pct(activity.reworkRate)} (${activity.reworkTasks}/${activity.staffTasksTotal})`,
				`返工 ${pct(activity.reworkRate)}（${activity.reworkTasks}/${activity.staffTasksTotal}）`,
			),
		);
	}
	if (signals.length > 0) {
		lines.push(`  ${signals.join(" · ")}`);
	}
	return lines;
}

export function bossSchedulingCategoryLabel(key: BossSchedulingCategoryKey, lang: OrdonLanguage = "en"): string {
	switch (key) {
		case "planning":
			return pickLang(lang, { en: "Task planning", zh: "任务规划" });
		case "dispatch":
			return pickLang(lang, { en: "Task dispatch", zh: "任务派发" });
		case "read_reports":
			return pickLang(lang, { en: "Read reports", zh: "读取交付报告" });
		case "status_injection":
			return pickLang(lang, { en: "Status injection", zh: "重复状态注入" });
		case "diff_review":
			return pickLang(lang, { en: "Diff review", zh: "Diff 审查" });
		case "wait_wake":
			return pickLang(lang, { en: "Wait & wake", zh: "等待唤醒" });
		case "accept_merge":
			return pickLang(lang, { en: "Accept & merge", zh: "验收与合并" });
		case "user_comm":
			return pickLang(lang, { en: "User comms", zh: "用户沟通" });
	}
}

function fmtCompactTok(tokens: number): string {
	const n = Math.max(0, Math.round(tokens));
	if (Number.isNaN(n)) return String(n);
	if (n < 1_000) return String(n);
	if (n < 1_000_000) {
		const tenths = Math.round(n / 100);
		return tenths >= 10_000
			? `${(Math.round(n / 10_000) / 100).toFixed(2)}M`
			: `${(tenths / 10).toFixed(1)}k`;
	}
	return `${(Math.round(n / 10_000) / 100).toFixed(2)}M`;
}

function fmtCompactUsd(cost: number): string {
	if (!Number.isFinite(cost) || cost <= 0) return "$0.00";
	if (cost >= 1) return `$${cost.toFixed(2)}`;
	if (cost >= 0.01) return `$${cost.toFixed(3)}`;
	return `$${cost.toFixed(4)}`;
}

export function formatWorkflowTimeBreakdown(wf: WorkflowCostSummaryRow, lang: OrdonLanguage = "en"): string {
	const t = (en: string, zh: string): string => pickLang(lang, { en, zh });
	const parts: string[] = [];
	if (wf.queueMs > 0) parts.push(t(`queue ${formatDuration(wf.queueMs)}`, `排队 ${formatDuration(wf.queueMs)}`));
	if (wf.upstreamWaitMs > 0) {
		parts.push(t(`upstream ${formatDuration(wf.upstreamWaitMs)}`, `等上游 ${formatDuration(wf.upstreamWaitMs)}`));
	}
	if (wf.unclassifiedWaitMs > 0) {
		parts.push(
			t(
				`wait (unclassified) ${formatDuration(wf.unclassifiedWaitMs)}`,
				`等待（未细分）${formatDuration(wf.unclassifiedWaitMs)}`,
			),
		);
	}
	if (wf.llmMs > 0 || wf.toolMs > 0) {
		const activeMs = wf.llmMs + wf.toolMs;
		const toolSuffix =
			wf.toolMs > 0 ? t(` (tool ${formatDuration(wf.toolMs)})`, `（工具 ${formatDuration(wf.toolMs)}）`) : "";
		parts.push(t(`run ${formatDuration(activeMs)}${toolSuffix}`, `运行 ${formatDuration(activeMs)}${toolSuffix}`));
	} else if (wf.workMs > 0) {
		parts.push(t(`run ${formatDuration(wf.workMs)}`, `运行 ${formatDuration(wf.workMs)}`));
	}
	if (wf.blockedWaitMs > 0) {
		parts.push(t(`decision ${formatDuration(wf.blockedWaitMs)}`, `等决策 ${formatDuration(wf.blockedWaitMs)}`));
	}
	if (wf.settlementWaitMs > 0) {
		parts.push(t(`settle ${formatDuration(wf.settlementWaitMs)}`, `等结算 ${formatDuration(wf.settlementWaitMs)}`));
	}
	return parts.join(" · ");
}

/** Render objective per-member execution facts for `/ordon cost --plain -d`. */
export function renderMemberFactsPlain(agents: readonly CostAgentRow[], lang: OrdonLanguage = "en"): string[] {
	const t = (en: string, zh: string): string => pickLang(lang, { en, zh });
	const rows = agents.filter(
		(a) =>
			!a.isBoss &&
			((a.tasksReceived ?? 0) > 0 ||
				(a.tasksCompleted ?? 0) > 0 ||
				(a.reworkRounds ?? 0) > 0 ||
				(a.contextResets ?? 0) > 0 ||
				(a.toolCalls ?? 0) > 0),
	);
	if (rows.length === 0) return [];
	const lines: string[] = [t("Member execution facts (objective):", "成员执行统计（客观事实）：")];
	for (const a of rows) {
		const parts: string[] = [];
		parts.push(
			t(
				`tasks ${a.tasksReceived ?? 0} recv / ${a.tasksCompleted ?? 0} done`,
				`任务 收到 ${a.tasksReceived ?? 0} / 完成 ${a.tasksCompleted ?? 0}`,
			),
		);
		if ((a.reworkRounds ?? 0) > 0) parts.push(t(`rework ${a.reworkRounds}`, `返工 ${a.reworkRounds} 轮`));
		if ((a.contextResets ?? 0) > 0) parts.push(t(`resets ${a.contextResets}`, `上下文重置 ${a.contextResets} 次`));
		if ((a.toolCalls ?? 0) > 0) parts.push(t(`tools ${a.toolCalls}`, `工具调用 ${a.toolCalls} 次`));
		parts.push(
			t(
				`in ${fmtCompactTok(a.usage.input + a.usage.cacheRead + a.usage.cacheWrite)} / out ${fmtCompactTok(a.usage.output)}`,
				`输入 ${fmtCompactTok(a.usage.input + a.usage.cacheRead + a.usage.cacheWrite)} / 输出 ${fmtCompactTok(a.usage.output)}`,
			),
		);
		lines.push(`  ${sanitizeCellText(a.codename)}: ${parts.join(" · ")}`);
	}
	return lines;
}

/** Render a concise plain-text Boss scheduling cost breakdown & objective orchestration diagnostics appended to `/ordon cost --plain`. */
export function renderBossSchedulingPlain(analysis: SchedulingCostAnalysis, lang: OrdonLanguage = "en"): string[] {
	const { kpis, orchestration: orch } = analysis;
	const hasOrch = Boolean(
		orch &&
			(orch.bossWakes > 0 ||
				orch.bossActiveQueries > 0 ||
				orch.autoTransitions > 0 ||
				orch.queuedTasks > 0 ||
				orch.idleWithAssignableMs > 0 ||
				orch.stalledForSuperiorNodes > 0 ||
				orch.workflows.length > 0 ||
				hasAnyOpsCounters(orch.opsCounters)),
	);
	if (!analysis.hasBossTurns && kpis.totalVerifyRuns === 0 && !hasOrch) return [];
	const t = (en: string, zh: string): string => pickLang(lang, { en, zh });
	const pct = (v: number | undefined): string => (v === undefined ? "-" : `${Math.round(v * 100)}%`);
	const lines: string[] = [];

	if (analysis.hasBossTurns || kpis.totalVerifyRuns > 0) {
		lines.push(t("Boss scheduling cost breakdown:", "Boss 调度成本分析："));
	}

	if (analysis.hasBossTurns) {
		const nonZero = analysis.categories.filter((c) => c.turns > 0).sort((a, b) => b.tokens - a.tokens || b.cost - a.cost);
		for (const cat of nonZero) {
			const label = bossSchedulingCategoryLabel(cat.key, lang);
			lines.push(
				t(
					`  ${label}: ${fmtCompactTok(cat.tokens)} tok (${pct(cat.tokenShare)}) · ${fmtCompactUsd(cat.cost)} · ${cat.turns} turns`,
					`  ${label}：${fmtCompactTok(cat.tokens)} tok（${pct(cat.tokenShare)}）· ${fmtCompactUsd(cat.cost)} · ${cat.turns} 轮`,
				),
			);
		}

		const avgIn = kpis.avgInputPerWake !== undefined ? fmtCompactTok(kpis.avgInputPerWake) : "-";
		const avgUncached = kpis.avgUncachedInputPerWake !== undefined ? fmtCompactTok(kpis.avgUncachedInputPerWake) : "-";
		lines.push(
			t(
				`  Avg input / wake: ${avgIn} tok (uncached ${avgUncached} tok) · wakes: ${kpis.bossTurns}`,
				`  每次唤醒平均输入：${avgIn} tok（未缓存 ${avgUncached} tok）· 共 ${kpis.bossTurns} 次唤醒`,
			),
		);

		if (kpis.completedTasks > 0 && kpis.costPerCompletedTask !== undefined && kpis.tokensPerCompletedTask !== undefined) {
			lines.push(
				t(
					`  Scheduling / completed task (${kpis.completedTasks}): ${fmtCompactUsd(kpis.costPerCompletedTask)} · ${fmtCompactTok(kpis.tokensPerCompletedTask)} tok`,
					`  单任务调度成本（${kpis.completedTasks} 项完工）：${fmtCompactUsd(kpis.costPerCompletedTask)} · ${fmtCompactTok(kpis.tokensPerCompletedTask)} tok`,
				),
			);
		}

		const statusMode = kpis.statusMeasurementMode === "estimated" ? t(" (est.)", "（估算）") : "";
		lines.push(
			t(
				`  Repeated status share: ${pct(kpis.repeatedStatusTokenShare)} (${fmtCompactTok(kpis.repeatedStatusTokens)} tok${statusMode}) · No-op wakes: ${kpis.noopWakes} (${pct(kpis.noopWakeRate)}, ${fmtCompactUsd(kpis.noopWakeCost)})`,
				`  重复状态消息占比：${pct(kpis.repeatedStatusTokenShare)}（${fmtCompactTok(kpis.repeatedStatusTokens)} tok${statusMode}）· 无效唤醒：${kpis.noopWakes} 次（${pct(kpis.noopWakeRate)}，${fmtCompactUsd(kpis.noopWakeCost)}）`,
			),
		);

		if (kpis.reviewTokens > 0 || kpis.devTokens > 0) {
			const ratioText = kpis.reviewToDevRatio !== undefined ? pct(kpis.reviewToDevRatio) : "-";
			lines.push(
				t(
					`  Review / dev cost: ${pct(kpis.reviewCostShare)} of total (${fmtCompactUsd(kpis.reviewCost)} vs dev ${fmtCompactUsd(kpis.devCost)}, ratio ${ratioText})`,
					`  审查成本占比：占总费用 ${pct(kpis.reviewCostShare)}（审查 ${fmtCompactUsd(kpis.reviewCost)} / 开发 ${fmtCompactUsd(kpis.devCost)}，相对开发 ${ratioText}）`,
				),
			);
		}

		const uncachedEst = kpis.uncachedCostExact ? "" : t(" (est.)", "（估算）");
		lines.push(
			t(
				`  Cache hit: boss ${pct(kpis.bossCacheHitRate)} / team ${pct(kpis.overallCacheHitRate)} · Uncached input cost: boss ${fmtCompactUsd(kpis.bossUncachedInputCost)} / team ${fmtCompactUsd(kpis.overallUncachedInputCost)}${uncachedEst}`,
				`  缓存命中率：Boss ${pct(kpis.bossCacheHitRate)} / 全局 ${pct(kpis.overallCacheHitRate)} · 实际未缓存输入成本：Boss ${fmtCompactUsd(kpis.bossUncachedInputCost)} / 全局 ${fmtCompactUsd(kpis.overallUncachedInputCost)}${uncachedEst}`,
			),
		);
	}

	if (kpis.totalVerifyRuns > 0) {
		lines.push(
			t(
				`  Duplicate verifications: ${kpis.duplicateVerifyRuns}/${kpis.totalVerifyRuns} runs · wasted ${formatDuration(kpis.duplicateVerifyDurationMs)} (of ${formatDuration(kpis.totalVerifyDurationMs)})`,
				`  重复验证耗时：${formatDuration(kpis.duplicateVerifyDurationMs)}（重复 ${kpis.duplicateVerifyRuns}/${kpis.totalVerifyRuns} 次，总验证 ${formatDuration(kpis.totalVerifyDurationMs)}）`,
			),
		);
	}

	if (hasOrch && orch) {
		if (lines.length > 0) lines.push("");
		lines.push(t("Orchestration flow & friction (objective):", "编排流转与摩擦指标（客观观测）："));
		if (orch.bossWakes > 0 || orch.bossActiveQueries > 0) {
			lines.push(
				t(
					`  Boss wakes: ${orch.bossWakes} (${orch.bossEventWakes} event) · active queries: ${orch.bossActiveQueries} (${orch.bossQueryTurns} turns) · repeated: ${orch.repeatedQueries} queries, ${orch.repeatedStatusWakes} status wakes`,
					`  Boss 唤醒：${orch.bossWakes} 次（事件 ${orch.bossEventWakes}）· 主动查询：${orch.bossActiveQueries} 次（${orch.bossQueryTurns} 轮）· 重复：查询 ${orch.repeatedQueries} 次，状态唤醒 ${orch.repeatedStatusWakes} 次`,
				),
			);
		}
		if (orch.autoTransitions > 0 || orch.manualReworks > 0 || orch.workflows.length > 0) {
			lines.push(
				t(
					`  Auto node transitions: ${orch.autoTransitions} (0-wakeup) · manual reworks: ${orch.manualReworks}`,
					`  自动节点转换：${orch.autoTransitions} 次（0 唤醒）· 上级返工：${orch.manualReworks} 轮`,
				),
			);
		}
		if (orch.queuedTasks > 0 || orch.idleWithAssignableMs > 0) {
			const avgQ = orch.avgQueueMs !== undefined ? formatDuration(orch.avgQueueMs) : "-";
			const idleOverlap =
				orch.idleWithAssignableMs > 0
					? t(
							` · idle staff while assignable queued: ${formatDuration(orch.idleWithAssignableMs)} (${pct(orch.idleWithAssignableShare)} wall)`,
							` · 可分配任务×空闲产能重叠：${formatDuration(orch.idleWithAssignableMs)}（占墙钟 ${pct(orch.idleWithAssignableShare)}）`,
						)
					: "";
			lines.push(
				t(
					`  Task queueing (${orch.queuedTasks}): total ${formatDuration(orch.totalQueueMs)}, avg ${avgQ}, max ${formatDuration(orch.maxQueueMs)}${idleOverlap}`,
					`  任务排队（${orch.queuedTasks} 项）：总计 ${formatDuration(orch.totalQueueMs)}，均 ${avgQ}，最长 ${formatDuration(orch.maxQueueMs)}${idleOverlap}`,
				),
			);
		}
		if (orch.stalledForSuperiorNodes > 0) {
			const avgSup = orch.avgSuperiorWaitMs !== undefined ? formatDuration(orch.avgSuperiorWaitMs) : "-";
			lines.push(
				t(
					`  Waiting on superior actions: ${orch.stalledForSuperiorNodes} nodes · total ${formatDuration(orch.totalSuperiorWaitMs)}, avg ${avgSup}`,
					`  等待上级操作停滞：${orch.stalledForSuperiorNodes} 个节点 · 总计 ${formatDuration(orch.totalSuperiorWaitMs)}，均 ${avgSup}`,
				),
			);
		}
		const wfRows = orch.workflows.slice(0, 8);
		if (wfRows.length > 0) {
			lines.push(t(`  Per-workflow tokens & runtime (${orch.workflows.length}):`, `  工作流 Token 与耗时拆解（共 ${orch.workflows.length} 条）：`));
			for (const wf of wfRows) {
				const breakdown = formatWorkflowTimeBreakdown(wf, lang);
				const breakdownPart = breakdown ? ` (${breakdown})` : "";
				const autoText = wf.autoTransitions > 0 ? t(` · auto ${wf.autoTransitions}`, ` · 自动跳 ${wf.autoTransitions}`) : "";
				lines.push(
					`    ${sanitizeCellText(wf.label)} [${wf.status}]  ${fmtCompactTok(wf.tokens)} tok · ${fmtCompactUsd(wf.cost)} · wall ${formatDuration(wf.wallMs)}${breakdownPart}${autoText}`,
				);
			}
		}
		const ops = orch.opsCounters;
		if (ops && hasAnyOpsCounters(ops)) {
			lines.push(t("  Team operational counters (objective):", "  团队运行事件计数（客观事实）："));
			if (ops.notificationsEmitted > 0 || ops.notificationsDelivered > 0 || ops.notificationsSuppressed > 0) {
				lines.push(
					t(
						`    Notifications: emitted ${ops.notificationsEmitted} · delivered ${ops.notificationsDelivered} · stale suppressed ${ops.notificationsSuppressed}`,
						`    通知：产生 ${ops.notificationsEmitted} · 实际投递 ${ops.notificationsDelivered} · 过期抑制 ${ops.notificationsSuppressed}`,
					),
				);
			}
			const wtParts: string[] = [];
			if (ops.worktreeSyncs > 0) wtParts.push(t(`worktree syncs ${ops.worktreeSyncs}`, `工作树同步 ${ops.worktreeSyncs}`));
			if (ops.integrationConflicts > 0) wtParts.push(t(`integration conflicts ${ops.integrationConflicts}`, `集成冲突 ${ops.integrationConflicts}`));
			if (ops.snapshotsCreated > 0 || ops.snapshotsCleaned > 0) {
				wtParts.push(
					t(
						`snapshots ${ops.snapshotsCreated} created / ${ops.snapshotsCleaned} cleaned`,
						`快照 创建 ${ops.snapshotsCreated} / 清理 ${ops.snapshotsCleaned}`,
					),
				);
			}
			if (ops.verificationsExpired > 0) wtParts.push(t(`verifications expired ${ops.verificationsExpired}`, `验证过期 ${ops.verificationsExpired}`));
			if (wtParts.length > 0) {
				lines.push(`    ${wtParts.join(" · ")}`);
			}
		}
	}

	return lines;
}

export function sortCostAgents(agents: readonly CostAgentRow[], sortKey: CostSortKey): CostAgentRow[] {
	return [...agents].sort((a, b) => {
		switch (sortKey) {
			case "output":
				return b.usage.output - a.usage.output || b.usage.total - a.usage.total;
			case "active":
				return (b.runningRate ?? -1) - (a.runningRate ?? -1) || b.usage.total - a.usage.total;
			case "cost":
				return b.cost - a.cost || b.usage.total - a.usage.total;
			case "cache":
				return (b.cacheHitRate ?? -1) - (a.cacheHitRate ?? -1) || b.usage.total - a.usage.total;
			case "turns":
				return b.turns - a.turns || b.usage.total - a.usage.total;
			case "total":
			default:
				return b.usage.total - a.usage.total || b.cost - a.cost;
		}
	});
}
