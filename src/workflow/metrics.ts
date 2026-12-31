import { appendFileSync, closeSync, constants, fstatSync, mkdirSync, openSync, readSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { replaceFileAtomic } from "../project/atomic-file.js";
import { ProjectBusyError, withPathLock } from "../project/lock.js";
import { legacyLogFile, type OrdonPaths } from "../project/paths.js";
import { summarizeSessionUsage, type ModelCostRegistry } from "../rack/model-cost.js";
import { isRole, ZERO_USAGE, type MemberUsage, type Role } from "../team/types.js";
import { pickLang, type OrdonLanguage } from "../i18n/index.js";
import { redactCommandSecrets } from "./report.js";
import { readRegularFileDetailedSync, readRegularFileSync } from "./safe-read-file.js";
import type { TaskHistoryOutcome, TaskHistoryRecord } from "./task-history.js";

/** Observability metrics of one settled task, appended line by line to the active team's `.pi/ordon/teams/<name>/logs/metrics.jsonl`. */
export interface TaskMetricRecord {
	version: 1;
	taskId: string;
	member: string;
	codename: string;
	role: Role;
	department: string;
	status: "done" | "unknown" | "failed" | "cancelled";
	startedAt: number;
	finishedAt: number;
	durationMs: number;
	usage: MemberUsage;
	cost: number;
	worktree: boolean;
	retries: number;
	/** Optional record category: omitted/`"task"` for dispatched tasks, `"talk"` for idle conversation turns, `"distill"` for standalone context distillation. */
	kind?: "task" | "talk" | "distill";
	/** Execution round number of this task (`1` for initial run, `2+` for rework rounds). */
	round?: number;
	/** `true` when this metric row comes from a `rework_task` round rather than the initial execution. */
	rework?: boolean;
	model?: string;
	title?: string;
	parentTaskId?: string;
	rootTaskId?: string;
	/** Threshold compaction only: rework rounds already folded into this synthesized stand-in row (the row stands in for them). */
	foldedReworkRounds?: number;
	/** Threshold compaction only: exact merged active intervals of the rounds this synthesized row stands in for. */
	foldedIntervals?: Array<[number, number]>;
}

export interface CostReportRow {
	who: string;
	name?: string;
	role?: Role;
	department?: string;
	/** Epoch ms when this member joined the roster (from `team.json`'s `hiredAt`). */
	hiredAt?: number;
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
	cancelled: number;
	durationMs: number;
	usage: MemberUsage;
	cost: number;
}

export interface MetricsSummary {
	totalTasks: number;
	doneTasks: number;
	failedTasks: number;
	cancelledTasks: number;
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

/** Whether a metric round belongs to the active generation of a member hired at `hiredAt` (epoch ms); legacy rows without timestamps or members without a hire timestamp are treated as current. */
export function metricBelongsToActiveGeneration(
	record: Pick<TaskMetricRecord, "startedAt" | "finishedAt">,
	hiredAt: number | undefined,
): boolean {
	if (hiredAt === undefined || !Number.isFinite(hiredAt)) return true;
	if (record.startedAt > 0) return record.startedAt >= hiredAt;
	if (record.finishedAt > 0) return record.finishedAt >= hiredAt;
	return true;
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

/**
 * Format a duration (milliseconds → human-readable seconds/minutes): under a minute keeps one decimal (`12.3s`),
 * longer values print `${mins}m${secs}s`.
 *
 * Rounding to whole seconds happens *before* the minute/second split, so a value just below the next minute carries
 * (`119_600ms` → `2m0s`) instead of printing an invalid `1m60s`; the sub-minute branch hands over at the same rounding
 * boundary (`59_950ms` → `1m0s`, not `60.0s`).
 */
export function formatDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "0.0s";
	if (ms < 59_950) return `${(ms / 1000).toFixed(1)}s`;
	const totalSeconds = Math.round(ms / 1000);
	const mins = Math.floor(totalSeconds / 60);
	const secs = totalSeconds % 60;
	return `${mins}m${secs}s`;
}

/** Fold an older prefix into the rollup once the detail file passes this line count. */
const METRICS_COMPACT_THRESHOLD_LINES = 2_000;
/** Number of newest metric rows kept as per-round detail (cost detail, task lookups, trace backfill anchors). */
const MAX_METRIC_RECORDS = 1_500;
/** The append and the fold share one short lock guarding the metrics files only (it never competes with `state.sqlite`). */
const METRICS_LOCK_FILE = "metrics.sqlite";
/** Synchronous retry budget while the metrics lock is busy: 5ms interval, at most 500ms in total. */
const METRICS_LOCK_RETRY_BUDGET_MS = 500;
const METRICS_LOCK_RETRY_INTERVAL_MS = 5;
/** Lower bound for the retry interval: `Atomics.wait(..., 0)` spins and burns CPU on the lock. */
const METRICS_LOCK_MIN_RETRY_INTERVAL_MS = 1;
/** Keep cost refreshes responsive during compaction. */
const METRICS_READ_LOCK_TIMEOUT_MS = 100;

/** Aggregated stand-in for every folded row of one task (the rollup keeps no per-round detail). */
interface RollupTask {
	taskId: string;
	member: string;
	codename: string;
	role: Role;
	department: string;
	status: "done" | "unknown" | "failed" | "cancelled";
	startedAt: number;
	finishedAt: number;
	/** Sum of the folded rows' `durationMs`, matching `summarizeTaskMetrics`'s per-task accumulation. */
	durationMs: number;
	usage: MemberUsage;
	cost: number;
	retries: number;
	/** How many detail rows this entry stands for. */
	rows: number;
	/** How many of those rows were rework rounds. */
	reworkRounds: number;
	/** Exact merged active intervals of the folded rows, so parallelism never counts intra-task gaps as active time. */
	intervals: Array<[number, number]>;
	/** Optional record category preserved across rollup compaction (`"talk"`/`"distill"` rows contribute cost/usage without counting as tasks). */
	kind?: "task" | "talk" | "distill";
	/** Latest non-empty row model seen for this task (optional: older rollup files predate attribution fields). */
	model?: string;
	/** Latest non-empty row title seen for this task (optional: older rollup files predate attribution fields). */
	title?: string;
	/** First non-empty row parent task id seen for this task (optional: older rollup files predate attribution fields). */
	parentTaskId?: string;
	/** First non-empty row root task id seen for this task (optional: older rollup files predate attribution fields). */
	rootTaskId?: string;
}

/** Cumulative rollup of the detail rows already folded out of `metrics.jsonl`. */
export interface MetricsRollup {
	version: 1;
	tasks: RollupTask[];
}

/* Synchronous sleep on the main thread (Node allows `Atomics.wait` on a SharedArrayBuffer). */
const metricsRetrySleepCell = new Int32Array(new SharedArrayBuffer(4));

/** Path of the rollup sidecar: it lives next to the detail file, so moving or clearing the logs path moves both together. */
export function metricsRollupFile(paths: Pick<OrdonPaths, "logs">): string {
	return join(paths.logs, "metrics-rollup.json");
}

/** Merge one interval into an already merged list (the result stays sorted and non-overlapping). */
function mergeInterval(intervals: Array<[number, number]>, next: [number, number]): Array<[number, number]> {
	const out: Array<[number, number]> = [];
	let [start, end] = next;
	let placed = false;
	for (const [s, e] of intervals) {
		if (e < start) {
			out.push([s, e]);
			continue;
		}
		if (s > end) {
			if (!placed) {
				out.push([start, end]);
				placed = true;
			}
			out.push([s, e]);
			continue;
		}
		start = Math.min(start, s);
		end = Math.max(end, e);
	}
	if (!placed) out.push([start, end]);
	return out;
}

/** Normalize an interval list read back from disk (drop non-finite pairs and re-merge, so order does not matter). */
function sanitizeIntervals(raw: unknown): Array<[number, number]> {
	if (!Array.isArray(raw)) return [];
	let out: Array<[number, number]> = [];
	for (const pair of raw) {
		if (!Array.isArray(pair) || pair.length !== 2) continue;
		const start = num(pair[0]);
		const end = num(pair[1]);
		if (end < start) continue;
		out = mergeInterval(out, [start, end]);
	}
	return out;
}

/** Bounded fingerprint cache entry for the rollup sidecar (same fingerprint/reliability contract as the detail-file cache). */
interface MetricsRollupCache {
	key: string;
	/** The file's actual byte count when cached (= the length of the content read), used for resident-byte accounting. */
	bytes: number;
	rollup: MetricsRollup;
}

/** Keyed by the rollup file's absolute path: teams/custom paths stay independent. */
const metricsRollupCache = new Map<string, MetricsRollupCache>();
/** Entry-count ceiling: normally one rollup per team, so multiple teams still stay bounded. */
const METRICS_ROLLUP_CACHE_MAX_ENTRIES = 32;
/** Resident-byte ceiling (counted by the cached source files' byte sizes). */
const METRICS_ROLLUP_CACHE_MAX_BYTES = 32 * 1024 * 1024;
let metricsRollupCacheBytes = 0;

/** Drop a single rollup cache entry (releasing its resident-byte quota). */
function forgetMetricsRollup(cacheKey: string): void {
	const entry = metricsRollupCache.get(cacheKey);
	if (!entry) return;
	metricsRollupCache.delete(cacheKey);
	metricsRollupCacheBytes -= entry.bytes;
}

/** Write (or rebuild) a rollup cache entry, first evicting the earliest-inserted entries by entry-count and resident-byte ceilings. */
function rememberMetricsRollup(cacheKey: string, entry: MetricsRollupCache): void {
	forgetMetricsRollup(cacheKey);
	metricsRollupCache.set(cacheKey, entry);
	metricsRollupCacheBytes += entry.bytes;
	while (
		metricsRollupCache.size > METRICS_ROLLUP_CACHE_MAX_ENTRIES ||
		metricsRollupCacheBytes > METRICS_ROLLUP_CACHE_MAX_BYTES
	) {
		const oldest = metricsRollupCache.keys().next();
		if (oldest.done) break;
		forgetMetricsRollup(oldest.value);
	}
}

/** Copy one rollup task so callers editing `usage`/`intervals` in place cannot dirty the cached parse. */
function cloneRollupTask(task: RollupTask): RollupTask {
	return {
		...task,
		usage: { ...task.usage },
		intervals: task.intervals.map(([start, end]) => [start, end] as [number, number]),
	};
}

/** Hand every caller its own copy of the rollup tree (the cached entry is never exposed by reference). */
function cloneMetricsRollup(rollup: MetricsRollup): MetricsRollup {
	return { version: 1, tasks: rollup.tasks.map(cloneRollupTask) };
}

/** Parse rollup text tolerantly (malformed JSON/version/shape degrades to `undefined`, never throws). */
function parseMetricsRollupText(raw: string): MetricsRollup | undefined {
	try {
		const parsed = JSON.parse(raw) as Partial<MetricsRollup>;
		if (parsed.version !== 1 || !Array.isArray(parsed.tasks)) return undefined;
		const tasks: RollupTask[] = [];
		for (const item of parsed.tasks) {
			if (!item || typeof item !== "object") continue;
			const row = item as Partial<RollupTask>;
			if (typeof row.taskId !== "string" || typeof row.member !== "string") continue;
			// Identity fields normalize at the read boundary: padded names must merge with their canonical form, and blank identity rows are invalid.
			const taskId = row.taskId.trim();
			const member = row.member.trim();
			if (!taskId || !member) continue;
			const codename = typeof row.codename === "string" ? row.codename.trim() : "";
			const startedAt = num(row.startedAt);
			const finishedAt = Math.max(startedAt, num(row.finishedAt));
			const title = typeof row.title === "string" ? redactMetricTitle(row.title) : "";
			tasks.push({
				taskId,
				member,
				codename: codename || member,
				role: isRole(row.role) ? row.role : "worker",
				department: typeof row.department === "string" ? row.department.trim() : "",
				status: row.status === "done" || row.status === "failed" || row.status === "cancelled" ? row.status : "unknown",
				startedAt,
				finishedAt,
				durationMs: num(row.durationMs),
				usage: normalizeUsage(row.usage),
				cost: num(row.cost),
				retries: num(row.retries),
				rows: num(row.rows),
				reworkRounds: num(row.reworkRounds),
				intervals: sanitizeIntervals(row.intervals),
				...(row.kind === "talk" || row.kind === "distill" ? { kind: row.kind } : {}),
				...(typeof row.model === "string" && row.model ? { model: row.model } : {}),
				...(title ? { title } : {}),
				...(typeof row.parentTaskId === "string" && row.parentTaskId.trim() ? { parentTaskId: row.parentTaskId.trim() } : {}),
				...(typeof row.rootTaskId === "string" && row.rootTaskId.trim() ? { rootTaskId: row.rootTaskId.trim() } : {}),
			});
		}
		return { version: 1, tasks };
	} catch {
		return undefined;
	}
}

/**
 * Read the rollup tolerantly: a missing, truncated or malformed sidecar degrades to "no folded rows" instead of throwing.
 *
 * A bounded fingerprint cache (`ino:mtimeMs:ctimeMs:size`) skips the full JSON.parse + per-row title redaction on
 * unchanged files, with the same reliability rules as the detail-file cache:
 * - reuse only when the pre-read fingerprint exactly equals the cached one, and cache only when the pre-read and
 *   post-read fingerprints are identical with `size` matching the bytes actually read (external rewrites, truncation,
 *   inode swaps and concurrent writes all miss and re-parse; a failed or malformed read returns `undefined` and caches
 *   nothing, and drops any stale entry first);
 * - every caller receives a deep copy of the cached tree, so in-place edits to `usage`/`intervals` never pollute the
 *   cache;
 * - parsed titles are redacted before caching, so both cache hits and legacy unredacted rollups keep M13 redaction.
 */
export function readMetricsRollup(paths: Pick<OrdonPaths, "logs">): MetricsRollup | undefined {
	const filePath = metricsRollupFile(paths);
	const cacheKey = resolve(filePath);
	const before = metricFingerprint(filePath);
	const cached = before ? metricsRollupCache.get(cacheKey) : undefined;
	if (before && cached && cached.key === before.key) return cloneMetricsRollup(cached.rollup);
	// Miss: drop any stale entry first, then load the file non-blocking (FIFO/special/missing/error degrade to `undefined`).
	forgetMetricsRollup(cacheKey);
	const read = readRegularFileDetailedSync(filePath);
	if (!read.ok) return undefined;
	const rollup = parseMetricsRollupText(read.text);
	if (!rollup) return undefined;
	const after = metricFingerprint(filePath);
	if (before && after && after.key === before.key && after.size === read.bytes.length) {
		rememberMetricsRollup(cacheKey, { key: after.key, bytes: read.bytes.length, rollup });
	}
	return cloneMetricsRollup(rollup);
}

/** Materialize folded tasks as one synthetic detail row each, so `summarizeTaskMetrics` and cost reporting consume them unchanged. */
export function rollupRows(paths: Pick<OrdonPaths, "logs">): TaskMetricRecord[] {
	const rollup = readMetricsRollup(paths);
	if (!rollup) return [];
	return rollup.tasks.map(
		(task): TaskMetricRecord => ({
			version: 1,
			taskId: task.taskId,
			member: task.member,
			codename: task.codename || task.member,
			role: task.role,
			department: task.department,
			status: task.status,
			startedAt: task.startedAt,
			finishedAt: task.finishedAt,
			durationMs: task.durationMs || Math.max(0, task.finishedAt - task.startedAt),
			usage: task.usage,
			cost: task.cost,
			worktree: false,
			retries: task.retries,
			...(task.kind === "talk" || task.kind === "distill" ? { kind: task.kind } : {}),
			...(task.model ? { model: task.model } : {}),
			...(task.title ? { title: task.title } : {}),
			...(task.parentTaskId ? { parentTaskId: task.parentTaskId } : {}),
			...(task.rootTaskId ? { rootTaskId: task.rootTaskId } : {}),
			...(task.reworkRounds > 0 ? { foldedReworkRounds: task.reworkRounds } : {}),
			...(task.intervals.length > 0 ? { foldedIntervals: task.intervals.map(([s, e]) => [s, e] as [number, number]) } : {}),
		}),
	);
}

/** Whether a non-empty file ends with `\n`: only ENOENT or a 0-byte file say yes; anything unreadable says no (one extra blank line beats gluing a record). */
function metricFileEndsWithNewline(filePath: string): boolean {
	let size = 0;
	try {
		size = statSync(filePath).size;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
	if (size <= 0) return true;
	let fd: number | undefined;
	try {
		//  O_NONBLOCK + fstat: a FIFO at the metrics path must never block the tail probe.
		fd = openSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
		if (!fstatSync(fd).isFile()) return false;
		const buf = Buffer.allocUnsafe(1);
		const read = readSync(fd, buf, 0, 1, size - 1);
		return read === 1 && buf[0] === 0x0a;
	} catch {
		return false;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Ignore close-handle errors.
			}
		}
	}
}

/** Count newline bytes only (stopping past the threshold): the compaction decision must not decode and split the whole file. */
function countMetricNewlines(filePath: string): number {
	//  O_NONBLOCK + fstat: a FIFO/special file at the metrics path reads as "no newlines" (compaction skipped) instead of hanging.
	const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
	try {
		if (!fstatSync(fd).isFile()) return 0;
		const chunk = Buffer.allocUnsafe(64 * 1024);
		let count = 0;
		for (;;) {
			const read = readSync(fd, chunk, 0, chunk.length, null);
			if (read <= 0) return count;
			for (let i = 0; i < read; i += 1) if (chunk[i] === 0x0a) count += 1;
			if (count > METRICS_COMPACT_THRESHOLD_LINES) return count;
		}
	} finally {
		closeSync(fd);
	}
}

/**
 * M13: task titles are model-supplied free text, so mask secrets before a row is persisted and when pre-existing rows are read.
 * `redactCommandSecrets` is idempotent and the trim matches the readers' title normalization, so legacy and new rows compare equal.
 */
function redactMetricTitle(title: string): string {
	return redactCommandSecrets(title).trim();
}

/**
 * Append one task metric to the active team's `.pi/ordon/teams/<name>/logs/metrics.jsonl` (single-line JSONL, best-effort side channel) and fold the old
 * prefix into the rollup once the detail file passes its line threshold.
 *
 * The append and the fold share the metrics lock, so a compaction's read-trim-rename can never swallow a concurrent append
 * (a rename outside the lock is exactly how appends used to land on the replaced inode and vanish).
 *
 * Write order is "trim the detail file, then publish the rollup": in that order a reader can never count a folded row twice
 * (the rollup only gains rows that just left the detail file), and a crash between the two renames can only drop the freshly
 * folded rows. Readers therefore take the *same* metrics lock (`readTaskMetrics`), so the window between the two renames is
 * invisible to them; cumulative accounting stays monotone only as long as no crash lands inside that window.
 */
export function appendTaskMetric(paths: OrdonPaths, record: TaskMetricRecord): void {
	mkdirSync(dirname(paths.metrics), { recursive: true });
	const safeRecord = record.title === undefined ? record : { ...record, title: redactMetricTitle(record.title) };
	const line = `${JSON.stringify(safeRecord)}\n`;
	const intervalMs = Math.max(METRICS_LOCK_MIN_RETRY_INTERVAL_MS, METRICS_LOCK_RETRY_INTERVAL_MS);
	const deadline = Date.now() + METRICS_LOCK_RETRY_BUDGET_MS;
	let busy: ProjectBusyError | undefined;
	for (;;) {
		try {
			// The caller may already hold the state lock (closeout writes metrics inside it): the metrics lock is always acquired after it and
			// never takes the state lock back, so the lock order stays one-directional and cannot cycle.
			withPathLock(
				paths,
				METRICS_LOCK_FILE,
				() => {
					appendFileSync(paths.metrics, metricFileEndsWithNewline(paths.metrics) ? line : `\n${line}`, "utf8");
					compactTaskMetrics(paths);
				},
				{ timeoutMs: 0 },
			);
			return;
		} catch (error) {
			if (!(error instanceof ProjectBusyError)) throw error;
			busy = error;
		}
		if (Date.now() >= deadline) break;
		Atomics.wait(metricsRetrySleepCell, 0, 0, intervalMs);
	}
	console.warn(
		`[ordon] task metric of ${record.taskId} could not be written to ${paths.metrics} (gave up after retrying ${METRICS_LOCK_RETRY_BUDGET_MS}ms for the metrics lock): ${busy?.message ?? "lock is held by another process"}`,
	);
}

/** Threshold compaction (the caller already holds the metrics lock); a failure only skips this round and never breaks the append. */
function compactTaskMetrics(paths: OrdonPaths): void {
	try {
		if (countMetricNewlines(paths.metrics) <= METRICS_COMPACT_THRESHOLD_LINES) return;
		const records = parseMetricText(readRegularFileSync(paths.metrics) ?? "");
		if (records.length <= MAX_METRIC_RECORDS) return;
		const cut = records.length - MAX_METRIC_RECORDS;
		const folded = records.slice(0, cut);
		const kept = records.slice(cut);
		const byTask = new Map<string, RollupTask>();
		for (const task of readMetricsRollup(paths)?.tasks ?? []) {
			byTask.set(task.taskId, {
				...task,
				usage: { ...task.usage },
				intervals: task.intervals.map(([s, e]) => [s, e] as [number, number]),
			});
		}
		for (const r of folded) {
			const usage = normalizeUsage(r.usage);
			const start = num(r.startedAt);
			const end = Math.max(start, num(r.finishedAt) || start + num(r.durationMs));
			const prev = byTask.get(r.taskId);
			// Same rework-round semantics as `summarizeTaskMetrics`: an explicit marker/round, or any row after the task's first one.
			const rework = r.rework === true || (r.round !== undefined && r.round >= 2) || prev !== undefined;
			if (!prev) {
				byTask.set(r.taskId, {
					taskId: r.taskId,
					member: r.member,
					codename: r.codename,
					role: r.role,
					department: r.department,
					status: r.status,
					startedAt: start,
					finishedAt: end,
					durationMs: num(r.durationMs),
					usage,
					cost: num(r.cost),
					retries: num(r.retries),
					rows: 1,
					reworkRounds: rework ? 1 : 0,
					intervals: [[start, end]],
					...(r.kind === "talk" || r.kind === "distill" ? { kind: r.kind } : {}),
					...(r.model ? { model: r.model } : {}),
					...(r.title ? { title: r.title } : {}),
					...(r.parentTaskId ? { parentTaskId: r.parentTaskId } : {}),
					...(r.rootTaskId ? { rootTaskId: r.rootTaskId } : {}),
				});
				continue;
			}
			prev.member = r.member;
			prev.codename = r.codename;
			prev.role = r.role;
			prev.department = r.department;
			prev.status = r.status;
			if (r.model) prev.model = r.model;
			if (r.title) prev.title = r.title;
			if (!prev.parentTaskId && r.parentTaskId) prev.parentTaskId = r.parentTaskId;
			if (!prev.rootTaskId && r.rootTaskId) prev.rootTaskId = r.rootTaskId;
			prev.startedAt = Math.min(prev.startedAt, start);
			prev.finishedAt = Math.max(prev.finishedAt, end);
			prev.durationMs += num(r.durationMs);
			prev.retries += num(r.retries);
			prev.cost += num(r.cost);
			prev.usage.input += usage.input;
			prev.usage.output += usage.output;
			prev.usage.cacheRead += usage.cacheRead;
			prev.usage.cacheWrite += usage.cacheWrite;
			prev.usage.total += usage.total;
			prev.rows += 1;
			if (rework) prev.reworkRounds += 1;
			prev.intervals = mergeInterval(prev.intervals, [start, end]);
		}
		const detail = `${kept.map((r) => JSON.stringify(r)).join("\n")}\n`;
		replaceFileAtomic(`${paths.metrics}.${process.pid}.tmp`, paths.metrics, (tmp) => {
			writeFileSync(tmp, detail, "utf8");
		});
		const rollup: MetricsRollup = { version: 1, tasks: [...byTask.values()] };
		const rollupPath = metricsRollupFile(paths);
		replaceFileAtomic(`${rollupPath}.${process.pid}.tmp`, rollupPath, (tmp) => {
			writeFileSync(tmp, `${JSON.stringify(rollup)}\n`, "utf8");
		});
	} catch {
		// A failed compaction only skips this round: the row is already appended and the next append retries the fold.
	}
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
	return {
		...r,
		usage: { ...r.usage },
		...(r.foldedIntervals ? { foldedIntervals: r.foldedIntervals.map(([start, end]) => [start, end] as [number, number]) } : {}),
	};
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
			// Same identity normalization as readMetricsRollup: padded fields trim, blank taskId/member rows are invalid, and an empty
			// codename falls back to the trimmed member.
			const taskId = parsed.taskId.trim();
			const member = parsed.member.trim();
			if (!taskId || !member) continue;
			const status =
				parsed.status === "done" || parsed.status === "failed" || parsed.status === "cancelled" || parsed.status === "unknown"
					? parsed.status
					: "unknown";
			// role only accepts a known role: malformed values such as objects/arrays, or a typo/foreign string, are normalized to "worker"
			// (otherwise the string would become a role key and `summarizeTaskMetrics` would build a phantom byRole bucket for it).
			const role: Role = isRole(parsed.role) ? parsed.role : "worker";
			const startedAt = num(parsed.startedAt);
			const finishedAt = Math.max(startedAt, num(parsed.finishedAt));
			const codename = typeof parsed.codename === "string" ? parsed.codename.trim() : "";
			const title = typeof parsed.title === "string" ? redactMetricTitle(parsed.title) : "";
			out.push({
				version: 1,
				taskId,
				member,
				codename: codename || member,
				role,
				department: typeof parsed.department === "string" ? parsed.department.trim() : "",
				status,
				startedAt,
				finishedAt,
				durationMs: num(parsed.durationMs) || Math.max(0, finishedAt - startedAt),
				usage: normalizeUsage(parsed.usage),
				cost: num(parsed.cost),
				worktree: parsed.worktree === true,
				retries: num(parsed.retries),
				...(parsed.kind === "talk" || parsed.kind === "distill" ? { kind: parsed.kind } : {}),
				...(typeof parsed.round === "number" && Number.isFinite(parsed.round) && parsed.round >= 1
					? { round: Math.floor(parsed.round) }
					: {}),
				...(parsed.rework === true ? { rework: true } : {}),
				...(typeof parsed.model === "string" && parsed.model ? { model: parsed.model } : {}),
				...(title ? { title } : {}),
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
	// Miss: drop the old entry first, then load the whole raw bytes (error semantics as before: ENOENT/FIFO empty, other read errors throw).
	forgetMetricFile(cacheKey);
	const read = readRegularFileDetailedSync(filePath);
	if (!read.ok) {
		if (read.reason === "missing" || read.reason === "fifo") return [];
		if (read.reason === "not-regular") throw new Error(`cannot read metrics: ${read.detail} (${filePath})`);
		throw read.error;
	}
	const buffer = read.bytes;
	const records = parseMetricText(read.text);
	// The fingerprint after reading must exactly equal the one before, and its size must match the bytes actually read, for this parse result to be worth caching.
	const after = metricFingerprint(filePath);
	if (before && after && after.key === before.key && after.size === buffer.length) {
		rememberMetricFile(cacheKey, { key: after.key, bytes: buffer.length, records });
	}
	return records;
}

/** Full fingerprint of one metric round: identical field by field when both the legacy and current files hold the same round (used for dedup); rework rounds differ in start/finish, so they are never merged by mistake. */
export function metricRecordKey(r: TaskMetricRecord): string {
	return [
		r.taskId, r.member, r.codename, r.role, r.department, r.status,
		r.startedAt, r.finishedAt, r.durationMs,
		r.usage.input, r.usage.output, r.usage.cacheRead, r.usage.cacheWrite, r.usage.total,
		r.cost, r.retries ? 1 : 0, r.worktree ? 1 : 0,
		r.round ?? 1, r.rework ? 1 : 0,
		r.model ?? "", r.title ?? "", r.parentTaskId ?? "", r.rootTaskId ?? "",
	].join("\0");
}

type MetricPaths = Pick<OrdonPaths, "root" | "logs" | "metrics" | "locks">;

// Keep the last complete view only for the lifetime of its runtime's paths. Never expose its records to callers.
const lastMetricSnapshot = new WeakMap<MetricPaths, TaskMetricRecord[]>();

/** Compaction publishes detail and rollup separately. On contention reuse a complete view or let the caller retry a cold read. */
export function readTaskMetrics(paths: MetricPaths): TaskMetricRecord[] {
	let records: TaskMetricRecord[];
	try {
		records = withPathLock(paths, METRICS_LOCK_FILE, () => readTaskMetricsUnlocked(paths), { timeoutMs: METRICS_READ_LOCK_TIMEOUT_MS });
		lastMetricSnapshot.set(paths, records);
	} catch (error) {
		const previous = lastMetricSnapshot.get(paths);
		if (!(error instanceof ProjectBusyError) || !previous) throw error;
		records = previous;
	}
	return records.map(cloneMetricRecord);
}

/** Merge the rollup, the legacy file and the current detail file (see `readTaskMetrics`, which guards it with the metrics lock). */
function readTaskMetricsUnlocked(paths: Pick<OrdonPaths, "root" | "logs" | "metrics">): TaskMetricRecord[] {
	const legacy = legacyLogFile(paths, "metrics.jsonl");
	const legacyRecords = legacy !== paths.metrics ? readMetricFile(legacy) : [];
	// Folded rows are the oldest rows by construction: they lead the merge, so the newest detail row still wins the task status.
	const foldedRecords = rollupRows(paths);
	const currentRecords = readMetricFile(paths.metrics);
	// Keep references private until readTaskMetrics copies the completed snapshot.
	// Merge semantics and order are unchanged (folded/legacy first, concatenated only when non-empty); push one by one avoids the argument limit.
	const merged = [...(foldedRecords.length > 0 ? [foldedRecords] : []), ...(legacyRecords.length > 0 ? [legacyRecords] : []), currentRecords];
	const out: TaskMetricRecord[] = [];
	const seen = new Set<string>();
	for (const records of merged) {
		for (const r of records) {
			const key = metricRecordKey(r);
			if (seen.has(key)) continue;
			seen.add(key);
			out.push(r);
		}
	}
	return out;
}

/** Compute the total duration of the union of overlapping intervals (active wall-clock time), so idle gaps between tasks do not drag the parallelism down. */
export function mergedActiveWallClockMs(
	records: ReadonlyArray<{ startedAt: number; finishedAt: number; durationMs?: number; foldedIntervals?: ReadonlyArray<[number, number]> }>,
): number {
	// Folded stand-in rows carry the exact merged intervals of the rounds they replaced: expanding them keeps the union exact and
	// never turns an idle gap between that task's rework rounds into active wall-clock time.
	const intervals = records
		.flatMap((r) => {
			if (r.foldedIntervals && r.foldedIntervals.length > 0) {
				return r.foldedIntervals.map(([start, end]) => [num(start), num(end)] as const);
			}
			const start = num(r.startedAt);
			const end = Math.max(start, num(r.finishedAt) || start + num(r.durationMs));
			return [[start, end] as const];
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

/** Map a durable task-history terminal outcome to the metric status vocabulary (stopped tasks are not completed). */
export function metricStatusForTaskOutcome(outcome: TaskHistoryOutcome): TaskMetricRecord["status"] {
	return outcome === "done" ? "done" : "cancelled";
}

/** Pick the authoritative terminal task-history row per taskId by latest `finishedAt`; ties keep the first row (newest-first views, i.e. latest appended row wins there). */
export function latestTaskHistoryByTaskId(
	taskHistory: readonly TaskHistoryRecord[] | undefined,
): Map<string, TaskHistoryRecord> {
	const latest = new Map<string, TaskHistoryRecord>();
	for (const h of taskHistory ?? []) {
		if (!h.taskId) continue;
		const prev = latest.get(h.taskId);
		if (!prev || num(h.finishedAt) > num(prev.finishedAt)) latest.set(h.taskId, h);
	}
	return latest;
}

function taskHistoryStatusMap(taskHistory: readonly TaskHistoryRecord[] | undefined): Map<string, TaskMetricRecord["status"]> {
	const statuses = new Map<string, TaskMetricRecord["status"]>();
	for (const h of latestTaskHistoryByTaskId(taskHistory).values()) {
		statuses.set(h.taskId, metricStatusForTaskOutcome(h.outcome));
	}
	return statuses;
}

/** Summarize task-level metrics (aggregating multiple rework rounds of the same task by `taskId`, and computing success rate, average duration, active parallelism and role distribution). */
export function summarizeTaskMetrics(
	records: readonly TaskMetricRecord[],
	taskHistory?: readonly TaskHistoryRecord[],
): MetricsSummary {
	interface AggregatedTask {
		taskId: string;
		kind?: "task" | "talk" | "distill";
		role: Role;
		status: "done" | "unknown" | "failed" | "cancelled";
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
		if (r.kind === "distill") continue;
		const prev = aggregated.get(r.taskId);
		const isTalkRow = r.kind === "talk";
		const isReworkRow = !isTalkRow && (r.rework === true || (r.round !== undefined && r.round >= 2) || prev !== undefined);
		if (isReworkRow) {
			reworkRounds += 1;
			reworkedTaskIds.add(r.taskId);
		}
		// A folded stand-in row reports the rework rounds it replaced, so compaction never makes rework stats shrink.
		const foldedRework = num(r.foldedReworkRounds);
		if (foldedRework > 0) {
			reworkRounds += foldedRework;
			reworkedTaskIds.add(r.taskId);
		}
		if (!prev) {
			aggregated.set(r.taskId, {
				taskId: r.taskId,
				...(isTalkRow ? { kind: "talk" as const } : {}),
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
	const historyStatus = taskHistoryStatusMap(taskHistory);
	let totalTasks = 0;
	let doneTasks = 0;
	let failedTasks = 0;
	let cancelledTasks = 0;
	let unknownTasks = 0;
	let totalWorkMs = 0;
	let totalRetries = 0;
	const byRoleMap = new Map<string, RoleMetricSummary>();

	for (const r of tasks) {
		const isTalk = r.kind === "talk";
		const status = historyStatus.get(r.taskId) ?? r.status;
		if (!isTalk) {
			totalTasks += 1;
			if (status === "done") doneTasks += 1;
			else if (status === "failed") failedTasks += 1;
			else if (status === "cancelled") cancelledTasks += 1;
			else unknownTasks += 1;
		}
		totalWorkMs += r.durationMs;
		totalRetries += r.retries;

		let bucket = byRoleMap.get(r.role);
		if (!bucket) {
			bucket = {
				role: r.role,
				tasks: 0,
				done: 0,
				failed: 0,
				cancelled: 0,
				durationMs: 0,
				usage: { ...ZERO_USAGE },
				cost: 0,
			};
			byRoleMap.set(r.role, bucket);
		}
		if (!isTalk) {
			bucket.tasks += 1;
			if (status === "done") bucket.done += 1;
			else if (status === "failed") bucket.failed += 1;
			else if (status === "cancelled") bucket.cancelled += 1;
		}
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
		cancelledTasks,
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

/** Render the readable report for `/ordon cost` and `/ordon cost detail` (the first column keeps `name tokens tok` for E2E compatibility). */
export function renderCostReport(input: {
	boss?: { usage: MemberUsage; cost: number };
	members: readonly CostReportRow[];
	metrics: readonly TaskMetricRecord[];
	taskHistory?: readonly TaskHistoryRecord[];
	detail?: boolean;
	/** UI language: human-facing report copy, defaulting to en when not passed (English unless the language is known). */
	lang?: OrdonLanguage;
}): string[] {
	const lines: string[] = [];
	const totalUsage: MemberUsage = { ...ZERO_USAGE };
	let totalCost = 0;
	const t = (en: string, zh: string): string => pickLang(input.lang, { en, zh });
	// Pad the first column by display columns, not by UTF-16 code units: `padEnd` counts every CJK character as 1, while
	// it occupies 2 display columns, so a Chinese label or codename would push the `tok`/`$` columns 2–3 columns right.
	const padCols = (text: string, cols: number): string => text + " ".repeat(Math.max(0, cols - visibleWidth(text)));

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
			`${padCols(t("boss(front desk)", "boss(前台)"), 18)} ${input.boss.usage.total} tok  $${input.boss.cost.toFixed(4)}  ${formatCacheRate(input.boss.usage)}`,
		);
	}

	for (const row of input.members) {
		addToTotal(row.usage, row.tokens, row.cost);
		const cache = formatCacheRate(row.usage);
		const model = row.model ? `  [${row.model}]` : "";
		lines.push(`${padCols(row.who, 18)} ${row.tokens} tok  $${row.cost.toFixed(4)}  ${cache}${model}`);
	}

	// Members who already left the team are not in the current roster lines, but byRole still lists their cost by historical task;
	// fold those members' task usage into the total so the same report's "total" never misses departed members.
	// Same-name rehires keep the old generation's metrics too: only rows from the active generation are already covered by the roster line.
	const activeMembers = new Map<string, number | undefined>();
	for (const row of input.members) {
		if (row.name) activeMembers.set(row.name, row.hiredAt);
	}
	if (input.boss) activeMembers.set("boss", undefined);
	let foldedDeparted = 0;
	const distillUsage: MemberUsage = { ...ZERO_USAGE };
	let distillCost = 0;
	let distillCount = 0;
	{
		const seen = new Set<string>();
		for (const record of input.metrics) {
			const key = metricRecordKey(record);
			if (seen.has(key)) continue;
			seen.add(key);
			if (record.kind === "distill") {
				distillCount += 1;
				distillUsage.input += record.usage.input;
				distillUsage.output += record.usage.output;
				distillUsage.cacheRead += record.usage.cacheRead;
				distillUsage.cacheWrite += record.usage.cacheWrite;
				distillUsage.total += record.usage.total;
				distillCost += record.cost;
				continue;
			}
			if (lines.length === 0) continue;
			if (activeMembers.has(record.member) && metricBelongsToActiveGeneration(record, activeMembers.get(record.member))) continue;
			foldedDeparted += 1;
			addToTotal(record.usage, record.usage.total, record.cost);
		}
	}
	if (distillCount > 0) {
		addToTotal(distillUsage, distillUsage.total, distillCost);
		lines.push(
			`${padCols(t("distillation", "上下文蒸馏"), 18)} ${distillUsage.total} tok  $${distillCost.toFixed(4)}  ${formatCacheRate(distillUsage)}  (${distillCount}x)`,
		);
	}

	// Even without boss/member lines, output the stats whenever historical task metrics are available instead of returning empty.
	const summary = summarizeTaskMetrics(input.metrics, input.taskHistory);
	const historyStatus = taskHistoryStatusMap(input.taskHistory);
	if (lines.length === 0 && summary.totalTasks === 0) return [];

	// Print the Total row whenever it aggregates more than the single visible row: multiple rows, boss, or folded departed members
	// (a lone member row with no boss and no departed usage stays as-is without a redundant total).
	if (lines.length > 1 || input.boss || foldedDeparted > 0 || distillCount > 0) {
		lines.push(
			`${padCols(t("Total", "合计"), 18)} ${totalUsage.total} tok  $${totalCost.toFixed(4)}  ${formatCacheRate(totalUsage)}`,
		);
	}

	if (summary.totalTasks > 0) {
		const rate = summary.successRate !== undefined ? `${(summary.successRate * 100).toFixed(0)}%` : "-";
		const avg = summary.avgDurationMs !== undefined ? formatDuration(summary.avgDurationMs) : "-";
		const para = summary.parallelism !== undefined ? `${summary.parallelism.toFixed(2)}x` : "-";
		const retries = summary.totalRetries > 0 ? t(`, retries ${summary.totalRetries}`, `，重试 ${summary.totalRetries} 次`) : "";
		const cancelledEn = summary.cancelledTasks > 0 ? ` / cancelled ${summary.cancelledTasks}` : "";
		const cancelledZh = summary.cancelledTasks > 0 ? ` / 取消 ${summary.cancelledTasks}` : "";
		const hint = input.detail ? "" : t(" (/ordon cost detail shows role breakdown and task details)", "（/ordon cost detail 看角色分布与任务明细）");
		lines.push(
			t(
				`Tasks: ${summary.totalTasks} total (done ${summary.doneTasks} / failed ${summary.failedTasks}${cancelledEn}, success rate ${rate}), avg ${avg}, parallelism ${para}${retries}${hint}`,
				`任务统计：共 ${summary.totalTasks} 项（成功 ${summary.doneTasks} / 失败 ${summary.failedTasks}${cancelledZh}，成功率 ${rate}），均耗 ${avg}，活跃并行度 ${para}${retries}${hint}`,
			),
		);
	}

	if (!input.detail) return lines;

	if (summary.byRole.length > 0) {
		lines.push("", t("By role:", "按角色汇总："));
		for (const item of summary.byRole) {
			const avg = item.tasks > 0 ? formatDuration(item.durationMs / item.tasks) : "-";
			const roleCancelledEn = item.cancelled > 0 ? `/cancelled ${item.cancelled}` : "";
			const roleCancelledZh = item.cancelled > 0 ? `/取消 ${item.cancelled}` : "";
			lines.push(
				t(
					`  ${item.role.padEnd(10)} ${item.tasks} tasks (done ${item.done}/failed ${item.failed}${roleCancelledEn})  avg ${avg}  ${item.usage.total} tok  $${item.cost.toFixed(4)}  ${formatCacheRate(item.usage)}`,
					`  ${item.role.padEnd(10)} ${item.tasks} 项（成功 ${item.done}/失败 ${item.failed}${roleCancelledZh}）  均耗 ${avg}  ${item.usage.total} tok  $${item.cost.toFixed(4)}  ${formatCacheRate(item.usage)}`,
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
			const status = historyStatus.get(m.taskId) ?? m.status;
			lines.push(
				`  ${m.taskId}  ${m.codename}(${m.role})  ${status}  ${formatDuration(m.durationMs)}  ${m.usage.total} tok  $${m.cost.toFixed(4)}  ${formatCacheRate(m.usage)}${tag}`,
			);
		}
	}

	return lines;
}
