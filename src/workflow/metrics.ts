import { appendFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { legacyLogFile, type StewardPaths } from "../project/paths.js";
import { summarizeSessionUsage, type ModelCostRegistry } from "../rack/model-cost.js";
import { ZERO_USAGE, type MemberUsage, type Role } from "../team/types.js";
import { pickLang, type StewardLanguage } from "../i18n/index.js";

/** Observability metrics of one settled task, appended line by line to `.pi/steward/logs/metrics.jsonl`. */
export interface TaskMetricRecord {
	version: 1;
	taskId: string;
	member: string;
	codename: string;
	role: Role;
	department: string;
	status: "done" | "unknown" | "failed";
	startedAt: number;
	finishedAt: number;
	durationMs: number;
	usage: MemberUsage;
	cost: number;
	worktree: boolean;
	retries: number;
	/** Execution round number of this task (`1` for initial run, `2+` for rework rounds). */
	round?: number;
	/** `true` when this metric row comes from a `rework_task` round rather than the initial execution. */
	rework?: boolean;
	model?: string;
	title?: string;
	parentTaskId?: string;
	rootTaskId?: string;
}

export interface CostReportRow {
	who: string;
	name?: string;
	role?: Role;
	tokens: number;
	cost: number;
	usage?: MemberUsage;
	model?: string;
}

export interface RoleMetricSummary {
	role: string;
	tasks: number;
	done: number;
	failed: number;
	durationMs: number;
	usage: MemberUsage;
	cost: number;
}

export interface MetricsSummary {
	totalTasks: number;
	doneTasks: number;
	failedTasks: number;
	unknownTasks: number;
	successRate: number | undefined;
	totalWorkMs: number;
	wallClockMs: number;
	parallelism: number | undefined;
	avgDurationMs: number | undefined;
	totalRetries: number;
	/** Total number of rework rounds recorded across all tasks. */
	reworkRounds: number;
	/** Number of distinct tasks that went through at least one rework round. */
	reworkedTasks: number;
	byRole: RoleMetricSummary[];
}

function num(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

/** Normalize a usage object. */
export function normalizeUsage(raw: Partial<MemberUsage> | undefined): MemberUsage {
	const input = num(raw?.input);
	const output = num(raw?.output);
	const cacheRead = num(raw?.cacheRead);
	const cacheWrite = num(raw?.cacheWrite);
	const total = num(raw?.total) || input + output + cacheRead + cacheWrite;
	return { input, output, cacheRead, cacheWrite, total };
}

/** Compute the delta between two cumulative usage snapshots (clamped to 0 when a reopened session rolls back). */
export function usageDelta(before: MemberUsage, after: MemberUsage): MemberUsage {
	const input = Math.max(0, after.input - before.input);
	const output = Math.max(0, after.output - before.output);
	const cacheRead = Math.max(0, after.cacheRead - before.cacheRead);
	const cacheWrite = Math.max(0, after.cacheWrite - before.cacheWrite);
	const total = Math.max(0, after.total - before.total) || input + output + cacheRead + cacheWrite;
	return { input, output, cacheRead, cacheWrite, total };
}

/** Compute the cache hit rate (0..1); returns undefined with no input tokens. */
export function cacheHitRate(usage: Pick<MemberUsage, "input" | "cacheRead" | "cacheWrite"> | undefined): number | undefined {
	if (!usage) return undefined;
	const denom = num(usage.input) + num(usage.cacheRead) + num(usage.cacheWrite);
	if (denom <= 0) return undefined;
	return num(usage.cacheRead) / denom;
}

/** Format the cache hit rate text. */
export function formatCacheRate(usage: Pick<MemberUsage, "input" | "cacheRead" | "cacheWrite"> | undefined): string {
	const rate = cacheHitRate(usage);
	if (rate === undefined) return "cache -";
	return `cache ${(rate * 100).toFixed(0)}%`;
}

/** Format a duration (milliseconds → human-readable seconds/minutes). */
export function formatDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "0.0s";
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	const mins = Math.floor(ms / 60_000);
	const secs = ((ms % 60_000) / 1000).toFixed(0);
	return `${mins}m${secs}s`;
}

/** Append one task metric to `.pi/steward/logs/metrics.jsonl` (single-line JSONL, best-effort side channel). */
export function appendTaskMetric(paths: StewardPaths, record: TaskMetricRecord): void {
	mkdirSync(dirname(paths.metrics), { recursive: true });
	appendFileSync(paths.metrics, `${JSON.stringify(record)}\n`, "utf8");
}

/**
 * Parse-cache entry for one metrics file: identity+version fingerprint plus the parsed records.
 *
 * The fingerprint is `ino:mtimeMs:ctimeMs:size`: in-place rewrite of the same inode changes mtime/ctime, replacing the file
 * (rename/rewrite) changes the inode, and append or truncate changes size — any change breaks the fingerprint, so an old
 * parse result can never masquerade as new content. The cache is reused only when the fingerprint matches item by item.
 */
interface MetricFileCache {
	key: string;
	/** The file's actual byte count when cached (= the length of the content read), used for resident-byte accounting. */
	bytes: number;
	records: TaskMetricRecord[];
}

/** The cache is keyed by the file's absolute path: different teams/custom paths stay independent and nothing is shared across teams. */
const metricFileCache = new Map<string, MetricFileCache>();
/** Entry-count ceiling: normally only the legacy and current paths exist, so even multiple teams cannot grow it unboundedly. */
const METRIC_FILE_CACHE_MAX_ENTRIES = 32;
/** Resident-byte ceiling (counted by the cached source files' byte sizes). */
const METRIC_FILE_CACHE_MAX_BYTES = 32 * 1024 * 1024;
let metricFileCacheBytes = 0;

/** File fingerprint: `ino:mtimeMs:ctimeMs:size`; a failing stat returns `undefined` (equivalent to the old implementation's "cannot read"). */
function metricFingerprint(filePath: string): { key: string; size: number } | undefined {
	try {
		const stat = statSync(filePath);
		return { key: `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`, size: stat.size };
	} catch {
		return undefined;
	}
}

/** Drop a single file's cache entry (releasing its resident-byte quota). */
function forgetMetricFile(filePath: string): void {
	const entry = metricFileCache.get(filePath);
	if (!entry) return;
	metricFileCache.delete(filePath);
	metricFileCacheBytes -= entry.bytes;
}

/** Write (or rebuild) a cache entry, first evicting the earliest-inserted entries by entry-count and resident-byte ceilings. */
function rememberMetricFile(filePath: string, entry: MetricFileCache): void {
	forgetMetricFile(filePath);
	metricFileCache.set(filePath, entry);
	metricFileCacheBytes += entry.bytes;
	while (metricFileCache.size > METRIC_FILE_CACHE_MAX_ENTRIES || metricFileCacheBytes > METRIC_FILE_CACHE_MAX_BYTES) {
		const oldest = metricFileCache.keys().next();
		if (oldest.done) break;
		forgetMetricFile(oldest.value);
	}
}

/**
 * Copy one record for the caller: on a cache hit the same objects must never be handed out, or the caller (or stats/report
 * rendering) rewriting a field such as `usage` in place would dirty the cache and the next hit would return mutated values.
 * Records are plain JSON trees, so rebuilding each layer of objects is far cheaper than re-reading and re-parsing everything.
 */
function cloneMetricRecord(r: TaskMetricRecord): TaskMetricRecord {
	return { ...r, usage: { ...r.usage } };
}

/** Parse the raw text of one metrics file (bad lines and truncated half-lines are skipped, order preserved). */
function parseMetricText(content: string): TaskMetricRecord[] {
	const out: TaskMetricRecord[] = [];
	for (const line of content.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const parsed = JSON.parse(trimmed) as Partial<TaskMetricRecord>;
			if (parsed.version !== 1 || typeof parsed.taskId !== "string" || typeof parsed.member !== "string") continue;
			const status = parsed.status === "done" || parsed.status === "failed" || parsed.status === "unknown"
				? parsed.status
				: "unknown";
			// role only accepts strings: malformed values such as objects/arrays are normalized to "worker", and a foreign object reference must never enter the record
			// (otherwise the caller mutating `role.label` in place would dirty the cache while a cold read still shows the original).
			const role: Role = typeof parsed.role === "string" ? (parsed.role as Role) : "worker";
			const startedAt = num(parsed.startedAt);
			const finishedAt = Math.max(startedAt, num(parsed.finishedAt));
			out.push({
				version: 1,
				taskId: parsed.taskId,
				member: parsed.member,
				codename: typeof parsed.codename === "string" && parsed.codename ? parsed.codename : parsed.member,
				role,
				department: typeof parsed.department === "string" ? parsed.department : "",
				status,
				startedAt,
				finishedAt,
				durationMs: num(parsed.durationMs) || Math.max(0, finishedAt - startedAt),
				usage: normalizeUsage(parsed.usage),
				cost: num(parsed.cost),
				worktree: parsed.worktree === true,
				retries: num(parsed.retries),
				...(typeof parsed.round === "number" && Number.isFinite(parsed.round) && parsed.round >= 1
					? { round: Math.floor(parsed.round) }
					: {}),
				...(parsed.rework === true ? { rework: true } : {}),
				...(typeof parsed.model === "string" && parsed.model ? { model: parsed.model } : {}),
				...(typeof parsed.title === "string" && parsed.title.trim() ? { title: parsed.title.trim() } : {}),
				...(typeof parsed.parentTaskId === "string" && parsed.parentTaskId.trim() ? { parentTaskId: parsed.parentTaskId.trim() } : {}),
				...(typeof parsed.rootTaskId === "string" && parsed.rootTaskId.trim() ? { rootTaskId: parsed.rootTaskId.trim() } : {}),
			});
		} catch {
			// Ignore half-written lines and bad JSON.
		}
	}
	return out;
}

/**
 * Read one metrics file: reuse the previous parse result only when the fingerprint matches the cache entry item by item,
 * otherwise re-read and re-parse the whole file.
 *
 * Three hard constraints (all so the cache is observationally equivalent to no cache):
 * - reuse only when `ino:mtimeMs:ctimeMs:size` is exactly equal; an append changes size, an in-place rewrite of the same
 *   inode changes mtime/ctime, and a replaced file changes the inode, so all mismatch and trigger a re-parse; therefore
 *   appended and replaced records are guaranteed visible on the next refresh;
 * - no "incremental tail read/last-line anchor": the whole file is re-read once the fingerprint differs, so newly added
 *   fragments can never be spliced onto old records;
 * - the fingerprint is taken once before and once after caching, and both must be exactly equal with `size` matching the
 *   bytes actually read; otherwise the entry is dropped rather than cached. Read-failure and bad-line tolerance semantics
 *   are unchanged: ENOENT returns empty, other read errors throw.
 *
 * On a cache hit the objects inside the entry are handed back directly; deep-copy isolation happens at the single exit of
 * `readTaskMetrics`.
 */
function readMetricFile(filePath: string): TaskMetricRecord[] {
	// The cache key is the absolute path: the same file written under a different cwd cannot get crossed.
	const cacheKey = resolve(filePath);
	const before = metricFingerprint(filePath);
	const cached = before ? metricFileCache.get(cacheKey) : undefined;
	if (before && cached && cached.key === before.key) return cached.records;
	// Miss: drop the old entry first, then load the whole raw bytes (error semantics as before: ENOENT empty, other read errors throw).
	forgetMetricFile(cacheKey);
	let buffer: Buffer;
	try {
		buffer = readFileSync(filePath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const records = parseMetricText(buffer.toString("utf8"));
	// The fingerprint after reading must exactly equal the one before, and its size must match the bytes actually read, for this parse result to be worth caching.
	const after = metricFingerprint(filePath);
	if (before && after && after.key === before.key && after.size === buffer.length) {
		rememberMetricFile(cacheKey, { key: after.key, bytes: buffer.length, records });
	}
	return records;
}

/** Full fingerprint of one metric round: identical field by field when both the legacy and current files hold the same round (used for dedup); rework rounds differ in start/finish, so they are never merged by mistake. */
function metricRecordKey(r: TaskMetricRecord): string {
	return [
		r.taskId, r.member, r.codename, r.role, r.department, r.status,
		r.startedAt, r.finishedAt, r.durationMs,
		r.usage.input, r.usage.output, r.usage.cacheRead, r.usage.cacheWrite, r.usage.total,
		r.cost, r.retries ? 1 : 0, r.worktree ? 1 : 0,
		r.round ?? 1, r.rework ? 1 : 0,
		r.model ?? "", r.title ?? "", r.parentTaskId ?? "", r.rootTaskId ?? "",
	].join("\0");
}

/** Read recorded task metrics (merging the legacy location `.pi/steward/metrics.jsonl` automatically); a missing file returns empty, a corrupt JSON line is skipped, and non-ENOENT read errors throw. */
export function readTaskMetrics(paths: Pick<StewardPaths, "root" | "metrics">): TaskMetricRecord[] {
	const legacy = legacyLogFile(paths, "metrics.jsonl");
	const legacyRecords = legacy !== paths.metrics ? readMetricFile(legacy) : [];
	const currentRecords = readMetricFile(paths.metrics);
	// The only isolation exit: everything is delivered as a fresh copy, so objects inside cache entries never reach the caller.
	// Merge semantics and order are unchanged (legacy first, concatenated only when legacy has records); push one by one avoids the argument limit.
	const merged = legacyRecords.length > 0 ? [legacyRecords, currentRecords] : [currentRecords];
	const out: TaskMetricRecord[] = [];
	const seen = new Set<string>();
	for (const records of merged) {
		for (const r of records) {
			const key = metricRecordKey(r);
			if (seen.has(key)) continue;
			seen.add(key);
			out.push(cloneMetricRecord(r));
		}
	}
	return out;
}

/** Compute the total duration of the union of overlapping intervals (active wall-clock time), so idle gaps between tasks do not drag the parallelism down. */
export function mergedActiveWallClockMs(records: ReadonlyArray<{ startedAt: number; finishedAt: number; durationMs?: number }>): number {
	const intervals = records
		.map((r) => {
			const start = num(r.startedAt);
			const end = Math.max(start, num(r.finishedAt) || start + num(r.durationMs));
			return [start, end] as const;
		})
		.filter(([start, end]) => end > start)
		.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	if (intervals.length === 0) return 0;
	let total = 0;
	let [curStart, curEnd] = intervals[0]!;
	for (let i = 1; i < intervals.length; i += 1) {
		const [start, end] = intervals[i]!;
		if (start <= curEnd) {
			curEnd = Math.max(curEnd, end);
		} else {
			total += curEnd - curStart;
			curStart = start;
			curEnd = end;
		}
	}
	total += curEnd - curStart;
	return total;
}

/** Summarize task-level metrics (aggregating multiple rework rounds of the same task by `taskId`, and computing success rate, average duration, active parallelism and role distribution). */
export function summarizeTaskMetrics(records: readonly TaskMetricRecord[]): MetricsSummary {
	interface AggregatedTask {
		role: Role;
		status: "done" | "unknown" | "failed";
		durationMs: number;
		retries: number;
		usage: MemberUsage;
		cost: number;
	}
	const aggregated = new Map<string, AggregatedTask>();
	const seen = new Set<string>();
	let reworkRounds = 0;
	const reworkedTaskIds = new Set<string>();
	for (const r of records) {
		// Direct callers (tests/future call sites) may also pass the same round twice; the summary layer dedups precisely once more.
		const key = metricRecordKey(r);
		if (seen.has(key)) continue;
		seen.add(key);
		const prev = aggregated.get(r.taskId);
		const isReworkRow = r.rework === true || (r.round !== undefined && r.round >= 2) || prev !== undefined;
		if (isReworkRow) {
			reworkRounds += 1;
			reworkedTaskIds.add(r.taskId);
		}
		if (!prev) {
			aggregated.set(r.taskId, {
				role: r.role,
				status: r.status,
				durationMs: num(r.durationMs),
				retries: num(r.retries),
				usage: {
					input: num(r.usage.input),
					output: num(r.usage.output),
					cacheRead: num(r.usage.cacheRead),
					cacheWrite: num(r.usage.cacheWrite),
					total: num(r.usage.total),
				},
				cost: num(r.cost),
			});
			continue;
		}
		prev.role = r.role;
		prev.status = r.status;
		prev.durationMs += num(r.durationMs);
		prev.retries += num(r.retries);
		prev.usage.input += num(r.usage.input);
		prev.usage.output += num(r.usage.output);
		prev.usage.cacheRead += num(r.usage.cacheRead);
		prev.usage.cacheWrite += num(r.usage.cacheWrite);
		prev.usage.total += num(r.usage.total);
		prev.cost += num(r.cost);
	}

	const tasks = [...aggregated.values()];
	const totalTasks = tasks.length;
	let doneTasks = 0;
	let failedTasks = 0;
	let unknownTasks = 0;
	let totalWorkMs = 0;
	let totalRetries = 0;
	const byRoleMap = new Map<string, RoleMetricSummary>();

	for (const r of tasks) {
		if (r.status === "done") doneTasks += 1;
		else if (r.status === "failed") failedTasks += 1;
		else unknownTasks += 1;
		totalWorkMs += r.durationMs;
		totalRetries += r.retries;

		let bucket = byRoleMap.get(r.role);
		if (!bucket) {
			bucket = {
				role: r.role,
				tasks: 0,
				done: 0,
				failed: 0,
				durationMs: 0,
				usage: { ...ZERO_USAGE },
				cost: 0,
			};
			byRoleMap.set(r.role, bucket);
		}
		bucket.tasks += 1;
		if (r.status === "done") bucket.done += 1;
		else if (r.status === "failed") bucket.failed += 1;
		bucket.durationMs += r.durationMs;
		bucket.usage.input += r.usage.input;
		bucket.usage.output += r.usage.output;
		bucket.usage.cacheRead += r.usage.cacheRead;
		bucket.usage.cacheWrite += r.usage.cacheWrite;
		bucket.usage.total += r.usage.total;
		bucket.cost += r.cost;
	}

	// Parallelism is computed from the union of the raw per-round active intervals, so waiting gaps between two rework rounds of the same task are not folded into active time by mistake.
	const wallClockMs = mergedActiveWallClockMs(records);
	return {
		totalTasks,
		doneTasks,
		failedTasks,
		unknownTasks,
		successRate: totalTasks > 0 ? doneTasks / totalTasks : undefined,
		totalWorkMs,
		wallClockMs,
		parallelism: wallClockMs > 0 ? totalWorkMs / wallClockMs : undefined,
		avgDurationMs: totalTasks > 0 ? totalWorkMs / totalTasks : undefined,
		totalRetries,
		reworkRounds,
		reworkedTasks: reworkedTaskIds.size,
		byRole: [...byRoleMap.values()].sort((a, b) => b.cost - a.cost || b.tasks - a.tasks),
	};
}

/**
 * Summarize boss's own usage and cost from the foreground Pi session's `sessionManager.getEntries()`.
 * The accounting matches pi-coding-agent's `AgentSession.getSessionStats()`; when a live `modelRegistry` is passed in,
 * non-provider-authoritative billing entries are reconciled against the latest price table of the actually executed model
 * (`responseModel ?? model`).
 */
export function extractSessionUsage(
	entries: readonly unknown[] | undefined,
	modelRegistry?: ModelCostRegistry,
): { usage: MemberUsage; cost: number } | undefined {
	return summarizeSessionUsage(entries, modelRegistry);
}

/** Render the readable report for `/steward cost` and `/steward cost detail` (the first column keeps `name tokens tok` for E2E compatibility). */
export function renderCostReport(input: {
	boss?: { usage: MemberUsage; cost: number };
	members: readonly CostReportRow[];
	metrics: readonly TaskMetricRecord[];
	detail?: boolean;
	/** UI language: human-facing report copy, defaulting to en when not passed (English unless the language is known). */
	lang?: StewardLanguage;
}): string[] {
	const lines: string[] = [];
	const totalUsage: MemberUsage = { ...ZERO_USAGE };
	let totalCost = 0;
	const t = (en: string, zh: string): string => pickLang(input.lang, { en, zh });

	const addToTotal = (usage: MemberUsage | undefined, tokens: number, cost: number) => {
		if (usage) {
			totalUsage.input += usage.input;
			totalUsage.output += usage.output;
			totalUsage.cacheRead += usage.cacheRead;
			totalUsage.cacheWrite += usage.cacheWrite;
			totalUsage.total += usage.total || tokens;
		} else {
			totalUsage.total += tokens;
		}
		totalCost += cost;
	};

	if (input.boss) {
		addToTotal(input.boss.usage, input.boss.usage.total, input.boss.cost);
		lines.push(
			`${t("boss(front desk)", "boss(前台)").padEnd(18)} ${input.boss.usage.total} tok  $${input.boss.cost.toFixed(4)}  ${formatCacheRate(input.boss.usage)}`,
		);
	}

	for (const row of input.members) {
		addToTotal(row.usage, row.tokens, row.cost);
		const cache = formatCacheRate(row.usage);
		const model = row.model ? `  [${row.model}]` : "";
		lines.push(`${row.who.padEnd(18)} ${row.tokens} tok  $${row.cost.toFixed(4)}  ${cache}${model}`);
	}

	// Members who already left the team are not in the current roster lines, but byRole still lists their cost by historical task;
	// fold those members' task usage into the total so the same report's "total" never misses departed members.
	const knownMembers = new Set(input.members.map((row) => row.name).filter((name): name is string => Boolean(name)));
	if (input.boss) knownMembers.add("boss");
	if (lines.length > 0) {
		const seen = new Set<string>();
		for (const record of input.metrics) {
			if (knownMembers.has(record.member)) continue;
			const key = metricRecordKey(record);
			if (seen.has(key)) continue;
			seen.add(key);
			addToTotal(record.usage, record.usage.total, record.cost);
		}
	}

	// Even without boss/member lines, output the stats whenever historical task metrics are available instead of returning empty.
	const summary = summarizeTaskMetrics(input.metrics);
	if (lines.length === 0 && summary.totalTasks === 0) return [];

	if (lines.length > 1 || input.boss) {
		lines.push(
			`${t("Total", "合计").padEnd(18)} ${totalUsage.total} tok  $${totalCost.toFixed(4)}  ${formatCacheRate(totalUsage)}`,
		);
	}

	if (summary.totalTasks > 0) {
		const rate = summary.successRate !== undefined ? `${(summary.successRate * 100).toFixed(0)}%` : "-";
		const avg = summary.avgDurationMs !== undefined ? formatDuration(summary.avgDurationMs) : "-";
		const para = summary.parallelism !== undefined ? `${summary.parallelism.toFixed(2)}x` : "-";
		const retries = summary.totalRetries > 0 ? t(`, retries ${summary.totalRetries}`, `，重试 ${summary.totalRetries} 次`) : "";
		const hint = input.detail ? "" : t(" (/steward cost detail shows role breakdown and task details)", "（/steward cost detail 看角色分布与任务明细）");
		lines.push(
			t(
				`Tasks: ${summary.totalTasks} total (done ${summary.doneTasks} / failed ${summary.failedTasks}, success rate ${rate}), avg ${avg}, parallelism ${para}${retries}${hint}`,
				`任务统计：共 ${summary.totalTasks} 项（成功 ${summary.doneTasks} / 失败 ${summary.failedTasks}，成功率 ${rate}），均耗 ${avg}，活跃并行度 ${para}${retries}${hint}`,
			),
		);
	}

	if (!input.detail) return lines;

	if (summary.byRole.length > 0) {
		lines.push("", t("By role:", "按角色汇总："));
		for (const item of summary.byRole) {
			const avg = item.tasks > 0 ? formatDuration(item.durationMs / item.tasks) : "-";
			lines.push(
				t(
					`  ${item.role.padEnd(10)} ${item.tasks} tasks (done ${item.done}/failed ${item.failed})  avg ${avg}  ${item.usage.total} tok  $${item.cost.toFixed(4)}  ${formatCacheRate(item.usage)}`,
					`  ${item.role.padEnd(10)} ${item.tasks} 项（成功 ${item.done}/失败 ${item.failed}）  均耗 ${avg}  ${item.usage.total} tok  $${item.cost.toFixed(4)}  ${formatCacheRate(item.usage)}`,
				),
			);
		}
	}

	if (input.metrics.length > 0) {
		const recent = input.metrics.slice(-10).reverse();
		lines.push("", t(`Recent tasks (showing ${recent.length}/${input.metrics.length}):`, `最近任务（显示 ${recent.length}/${input.metrics.length} 条）：`));
		for (const m of recent) {
			const flags = [
				m.worktree ? "worktree" : "",
				m.retries > 0 ? `retry:${m.retries}` : "",
				m.model ? m.model : "",
			].filter(Boolean);
			const tag = flags.length ? `  [${flags.join(" · ")}]` : "";
			lines.push(
				`  ${m.taskId}  ${m.codename}(${m.role})  ${m.status}  ${formatDuration(m.durationMs)}  ${m.usage.total} tok  $${m.cost.toFixed(4)}  ${formatCacheRate(m.usage)}${tag}`,
			);
		}
	}

	return lines;
}
