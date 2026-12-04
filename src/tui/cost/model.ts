import { ZERO_USAGE, type Role } from "../../team/types.js";
import { cacheHitRate, normalizeUsage, summarizeTaskMetrics } from "../../workflow/metrics.js";
import {
	summarizeTokenTrace,
	type AgentTraceSummary,
	type TokenTraceRecord,
	type TraceUsageTotals,
} from "../../workflow/token-trace.js";
import type { CostAgentRow, CostArgResult, CostSnapshot, CostSnapshotInput, CostSortKey, CostTab } from "./types.js";

export const COST_TABS: readonly { key: CostTab; num: string; label: string; shortLabel: string }[] = [
	{ key: "overview", num: "1", label: "总览", shortLabel: "总览" },
	{ key: "agents", num: "2", label: "成员", shortLabel: "成员" },
	{ key: "tools", num: "3", label: "工具与沟通", shortLabel: "工具" },
	{ key: "cache", num: "4", label: "缓存与压缩", shortLabel: "缓存" },
	{ key: "turns", num: "5", label: "明细流水", shortLabel: "流水" },
];

export const COST_SORT_ORDER: readonly CostSortKey[] = ["cost", "output", "total", "cache", "turns"];

export function sortKeyLabel(key: CostSortKey): string {
	switch (key) {
		case "cost":
			return "费用";
		case "output":
			return "输出";
		case "total":
			return "总Token";
		case "cache":
			return "缓存命中";
		case "turns":
			return "回合数";
	}
}

export function nextSortKey(current: CostSortKey): CostSortKey {
	const idx = COST_SORT_ORDER.indexOf(current);
	return COST_SORT_ORDER[(idx + 1) % COST_SORT_ORDER.length] ?? "cost";
}

/**
 * 解析 `/steward cost` 的子参数：
 * - `--plain` / `-p` / `plain` / `text` → 纯文本通知输出（兼容无窗口 / E2E 文本核对）
 * - `detail` / `--detail` / `-d` → 在窗口中直达 `agents` 页，在 plain 模式下展开详情
 * - `overview` / `agents` / `tools` / `cache` / `turns`（或 `1`..`5`）→ 定位初始标签页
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
		} else if (tok === "agents" || tok === "agent" || tok === "members" || tok === "member" || tok === "2") {
			tab = "agents";
		} else if (tok === "tools" || tok === "tool" || tok === "edges" || tok === "edge" || tok === "3") {
			tab = "tools";
		} else if (tok === "cache" || tok === "bili" || tok === "compaction" || tok === "4") {
			tab = "cache";
		} else if (tok === "turns" || tok === "turn" || tok === "log" || tok === "logs" || tok === "trace" || tok === "5") {
			tab = "turns";
		}
	}

	return {
		mode,
		detail,
		...(tab ? { tab } : {}),
	};
}

/** 为单条流水生成稳定索引键，避免实时刷入新流水时详情弹窗错行。 */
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

function mergeUsageWithTrace(
	live: import("../../team/types.js").MemberUsage | undefined,
	tr: AgentTraceSummary | undefined,
): TraceUsageTotals {
	if (!tr) {
		const norm = normalizeUsage(live ?? ZERO_USAGE);
		return { ...norm, cacheWrite1h: 0, reasoning: 0 };
	}
	const liveNorm = live ? normalizeUsage(live) : undefined;
	if (!liveNorm || tr.usage.total >= liveNorm.total) {
		return { ...tr.usage };
	}
	// 运行时间若先于追踪启用，保留更大的实时累计用量，同时附上 trace 里已采到的细项。
	return {
		input: Math.max(liveNorm.input, tr.usage.input),
		cacheRead: Math.max(liveNorm.cacheRead, tr.usage.cacheRead),
		cacheWrite: Math.max(liveNorm.cacheWrite, tr.usage.cacheWrite),
		cacheWrite1h: tr.usage.cacheWrite1h,
		output: Math.max(liveNorm.output, tr.usage.output),
		reasoning: tr.usage.reasoning,
		total: Math.max(liveNorm.total, tr.usage.total),
	};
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
	taskStat?: { runs: number; failed: number };
}): CostAgentRow {
	const { tr, taskStat } = params;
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
		...(taskStat ? { runs: taskStat.runs, failed: taskStat.failed } : {}),
	};
}

export function buildCostSnapshot(input: CostSnapshotInput): CostSnapshot {
	const now = input.now ?? Date.now();
	const metricsSummary = summarizeTaskMetrics(input.metrics);
	const traceSummary = summarizeTokenTrace(input.traces);

	// 按 taskId 去重统计各成员最终成功/失败数，与 summarizeTaskMetrics 口径一致。
	const dedupTasks = new Map<string, { member: string; status: string }>();
	for (const m of input.metrics) {
		dedupTasks.set(m.taskId, { member: m.member, status: m.status });
	}
	const taskByMember = new Map<string, { runs: number; failed: number }>();
	for (const task of dedupTasks.values()) {
		const prev = taskByMember.get(task.member) ?? { runs: 0, failed: 0 };
		prev.runs += 1;
		if (task.status === "failed") prev.failed += 1;
		taskByMember.set(task.member, prev);
	}

	const traceByAgent = new Map(traceSummary.byAgent.map((a) => [a.name, a]));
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
			}),
		);
	}

	for (const row of input.members) {
		const { name, codename } = extractWhoParts(row.who, row.name);
		if (!name || name === "boss") continue;
		const tr = traceByAgent.get(name);
		const liveUsage = row.usage ?? { ...ZERO_USAGE, total: row.tokens };
		agentMap.set(
			name,
			buildAgentRow({
				name,
				codename: tr?.codename || codename,
				role: row.role ?? tr?.role ?? "worker",
				department: tr?.department ?? "",
				isBoss: false,
				liveUsage,
				liveCost: row.cost,
				liveModel: row.model,
				tr,
				taskStat: taskByMember.get(name),
			}),
		);
	}

	// 已被开除但追踪里留有消耗的历史成员也一并呈现。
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
			}),
		);
	}

	const agents = sortCostAgents([...agentMap.values()], "cost");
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

	const recentTurns = [...input.traces]
		.sort((a, b) => b.ts - a.ts)
		.slice(0, 200);

	return {
		generatedAt: now,
		hasData: agents.length > 0 || input.metrics.length > 0 || input.traces.length > 0,
		hasTraces: input.traces.length > 0,
		totalTokens: totalUsage.total,
		totalCost,
		totalUsage,
		overallCacheHitRate: cacheHitRate(totalUsage),
		agents,
		metricsSummary,
		traceSummary,
		recentTurns,
		allTraces: input.traces.slice(),
	};
}

export function sortCostAgents(agents: readonly CostAgentRow[], sortKey: CostSortKey): CostAgentRow[] {
	return [...agents].sort((a, b) => {
		switch (sortKey) {
			case "output":
				return b.usage.output - a.usage.output || b.cost - a.cost;
			case "total":
				return b.usage.total - a.usage.total || b.cost - a.cost;
			case "cache":
				return (b.cacheHitRate ?? -1) - (a.cacheHitRate ?? -1) || b.cost - a.cost;
			case "turns":
				return b.turns - a.turns || b.cost - a.cost;
			case "cost":
			default:
				return b.cost - a.cost || b.usage.total - a.usage.total;
		}
	});
}
