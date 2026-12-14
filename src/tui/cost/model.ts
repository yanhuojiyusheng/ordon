import { type BilingualText, pickLang, type StewardLanguage } from "../../i18n/index.js";
import { ZERO_USAGE, type Role } from "../../team/types.js";
import { taskDisplayTitle } from "../../workflow/brief.js";
import { cacheHitRate, formatDuration, normalizeUsage, summarizeTaskMetrics } from "../../workflow/metrics.js";
import {
	summarizeTokenTrace,
	type AgentTraceSummary,
	type TokenTraceRecord,
	type TraceUsageTotals,
} from "../../workflow/token-trace.js";
import type { CostAgentRow, CostArgResult, CostGoalRow, CostSnapshot, CostSnapshotInput, CostSortKey, CostTab } from "./types.js";
import { sanitizeCellText } from "../view/canvas.js";

export const COST_TABS: readonly { key: CostTab; num: string; label: BilingualText; shortLabel: BilingualText }[] = [
	{ key: "overview", num: "1", label: { en: "Overview", zh: "总览" }, shortLabel: { en: "Sum", zh: "总览" } },
	{ key: "agents", num: "2", label: { en: "Members", zh: "成员" }, shortLabel: { en: "Mbr", zh: "成员" } },
	{ key: "tools", num: "3", label: { en: "Tools & comms", zh: "工具与沟通" }, shortLabel: { en: "Tool", zh: "工具" } },
	{ key: "cache", num: "4", label: { en: "Cache & fold", zh: "缓存与压缩" }, shortLabel: { en: "Cache", zh: "缓存" } },
	{ key: "turns", num: "5", label: { en: "Turns", zh: "明细流水" }, shortLabel: { en: "Turn", zh: "流水" } },
	{ key: "goals", num: "6", label: { en: "Goal tree", zh: "目标树" }, shortLabel: { en: "Goal", zh: "目标" } },
];

export const COST_SORT_ORDER: readonly CostSortKey[] = ["cost", "output", "total", "cache", "turns"];

/** Digit hotkey (the `num` of a tab) → tab index, derived from the tab list so adding a tab needs no second edit. */
export function tabIndexForDigit(data: string, tabs: readonly { num: string }[] = COST_TABS): number {
	return tabs.findIndex((tab) => tab.num === data);
}

export function sortKeyLabel(key: CostSortKey, lang: StewardLanguage = "en"): string {
	switch (key) {
		case "cost":
			return pickLang(lang, { en: "Cost", zh: "费用" });
		case "output":
			return pickLang(lang, { en: "Output", zh: "输出" });
		case "total":
			return pickLang(lang, { en: "Total tok", zh: "总Token" });
		case "cache":
			return pickLang(lang, { en: "Cache hit", zh: "缓存命中" });
		case "turns":
			return pickLang(lang, { en: "Turns", zh: "回合数" });
	}
}

export function nextSortKey(current: CostSortKey): CostSortKey {
	const idx = COST_SORT_ORDER.indexOf(current);
	return COST_SORT_ORDER[(idx + 1) % COST_SORT_ORDER.length] ?? "cost";
}

/**
  * Parse the sub-arguments of `/steward cost`:
  * - `--plain` / `-p` / `plain` / `text` -> plain-text notify output (works without a window, and for E2E text checks)
  * - `detail` / `--detail` / `-d` -> jump straight to the `agents` tab in the window, expand details in plain mode
  * - `overview` / `agents` / `tools` / `cache` / `turns` (or `1`..`5`) -> initial tab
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
		} else if (tok === "goals" || tok === "goal" || tok === "tree" || tok === "tasks" || tok === "6") {
			tab = "goals";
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
	// If runtime started before tracing was enabled, keep the larger live cumulative usage and still attach the details captured by the trace.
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
	taskStat?: { runs: number; failed: number; cancelled: number };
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
		...(taskStat ? { runs: taskStat.runs, failed: taskStat.failed, ...(taskStat.cancelled > 0 ? { cancelled: taskStat.cancelled } : {}) } : {}),
	};
}

export function buildCostSnapshot(input: CostSnapshotInput): CostSnapshot {
	const now = input.now ?? Date.now();
	const metricsSummary = summarizeTaskMetrics(input.metrics);
	const traceSummary = summarizeTokenTrace(input.traces);

	// Count each member's final success/failure per taskId, matching summarizeTaskMetrics' semantics.
	const dedupTasks = new Map<string, { member: string; status: string }>();
	for (const m of input.metrics) {
		dedupTasks.set(m.taskId, { member: m.member, status: m.status });
	}
	const taskByMember = new Map<string, { runs: number; failed: number; cancelled: number }>();
	for (const task of dedupTasks.values()) {
		const prev = taskByMember.get(task.member) ?? { runs: 0, failed: 0, cancelled: 0 };
		prev.runs += 1;
		if (task.status === "failed") prev.failed += 1;
		else if (task.status === "cancelled") prev.cancelled += 1;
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
	const { rows: goalRows, rootCount: goalRootCount } = buildCostGoalRows(input);

	return {
		generatedAt: now,
		hasData: agents.length > 0 || input.metrics.length > 0 || input.traces.length > 0 || goalRows.length > 0,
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
	summary?: string;
	text?: string;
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
export function buildCostGoalRows(input: Pick<CostSnapshotInput, "metrics" | "tasks" | "taskHistory">): {
	rows: CostGoalRow[];
	rootCount: number;
} {
	const nodes = new Map<string, GoalDraftNode>();

	// 1) metrics accumulate each task's own duration, tokens and cost.
	for (const m of input.metrics) {
		const prev = nodes.get(m.taskId);
		if (prev) {
			prev.ownDurationMs += m.durationMs;
			prev.ownTokens += m.usage.total;
			prev.ownCost += m.cost;
			prev.status = m.status;
			prev.activityAt = Math.max(prev.activityAt, m.finishedAt);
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
			});
		}
	}

	// 2) taskHistory fills in titles, parent/child lineage, body and completion summary.
	for (const h of input.taskHistory ?? []) {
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
			prev.summary = h.summary;
			prev.text = h.text;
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
				summary: h.summary,
				text: h.text,
			});
		}
	}

	// 3) in-flight tasks override live state (including the boss root task and any unclosed parent/child task).
	for (const t of input.tasks ?? []) {
		const prev = nodes.get(t.taskId);
		const title = taskDisplayTitle(t.title, t.text) || t.taskId;
		if (prev) {
			prev.title = title;
			if (t.parentTaskId) prev.parentTaskId = t.parentTaskId;
			if (t.rootTaskId) prev.rootTaskId = t.rootTaskId;
			prev.target = t.target;
			prev.targetLabel = t.targetLabel;
			prev.department = t.department;
			prev.status = t.state;
			prev.isLive = true;
			prev.activityAt = Math.max(prev.activityAt, t.startedAt ?? t.createdAt);
			prev.text = t.text;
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
				activityAt: t.startedAt ?? t.createdAt,
				ownDurationMs: 0,
				ownTokens: 0,
				ownCost: 0,
				text: t.text,
			});
		}
	}

	if (nodes.size === 0) return { rows: [], rootCount: 0 };

	const childrenMap = new Map<string, GoalDraftNode[]>();
	const roots: GoalDraftNode[] = [];
	for (const node of nodes.values()) {
		const pid = node.parentTaskId && node.parentTaskId !== node.taskId && nodes.has(node.parentTaskId)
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
			return { tasks: 0, done: 0, live: 0, durationMs: 0, tokens: 0, cost: 0, maxActivity: 0 };
		}
		stack.add(id);
		const res: Rollup = {
			tasks: 1,
			done: node.status === "done" ? 1 : 0,
			live: node.isLive ? 1 : 0,
			durationMs: node.ownDurationMs,
			tokens: node.ownTokens,
			cost: node.ownCost,
			maxActivity: node.activityAt,
		};
		for (const child of childrenMap.get(id) ?? []) {
			const sub = computeRollup(child.taskId, stack);
			res.tasks += sub.tasks;
			res.done += sub.done;
			res.live += sub.live;
			res.durationMs += sub.durationMs;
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
		return rb.maxActivity - ra.maxActivity || rb.cost - ra.cost || a.taskId.localeCompare(b.taskId);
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
			treeTokens: r.tokens,
			treeCost: r.cost,
			...(node.summary ? { summary: node.summary } : {}),
			...(node.text ? { text: node.text } : {}),
		});
		const kids = childrenMap.get(node.taskId) ?? [];
		kids.forEach((child, idx) => {
			const childLast = idx === kids.length - 1;
			visit(child, rootId, depth + 1, [...ancestorsHasNext, !childLast], childLast);
		});
	};

	roots.forEach((root, idx) => {
		visit(root, root.taskId, 0, [], idx === roots.length - 1);
	});
	return { rows, rootCount: roots.length };
}

/** Render the plain-text "cost attributed by top-level goal" tree (used by `/steward cost goals --plain` and `--plain -d`). */
export function renderGoalTreePlain(rows: readonly CostGoalRow[], lang: StewardLanguage = "en"): string[] {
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
			const metricsText =
				row.depth === 0 && row.treeTasks > 1
					? pickLang(lang, {
						en: `${row.treeTasks} tasks (${row.treeDone} done${row.treeLive > 0 ? ` / ${row.treeLive} ${live}` : ""})  ${formatDuration(row.treeDurationMs)}  ${row.treeTokens} tok  $${row.treeCost.toFixed(4)}`,
						zh: `共 ${row.treeTasks} 项（完工 ${row.treeDone}${row.treeLive > 0 ? `/在途 ${row.treeLive}` : ""}）  ${formatDuration(row.treeDurationMs)}  ${row.treeTokens} tok  $${row.treeCost.toFixed(4)}`,
					})
					: `${formatDuration(row.ownDurationMs)}  ${row.ownTokens} tok  $${row.ownCost.toFixed(4)}`;
		// Task titles, targets and statuses are model-authored and this plain tree is spliced straight into `/steward cost --detail`
		// notify text, so each dynamic value is sanitized before it is joined into the line.
		lines.push(`  ${row.branchPrefix}${sanitizeCellText(statusMark)} ${sanitizeCellText(row.title)} (${sanitizeCellText(row.targetLabel)})  ${metricsText}`);
	}
	return lines;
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
