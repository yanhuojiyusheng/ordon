import { appendFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { legacyLogFile, type StewardPaths } from "../project/paths.js";
import { ZERO_USAGE, type MemberUsage, type Role } from "../team/types.js";

/** 单条已结算任务的观测指标，按行追加写入 `.pi/steward/logs/metrics.jsonl`。 */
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
	byRole: RoleMetricSummary[];
}

function num(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

/** 规范化用量对象。 */
export function normalizeUsage(raw: Partial<MemberUsage> | undefined): MemberUsage {
	const input = num(raw?.input);
	const output = num(raw?.output);
	const cacheRead = num(raw?.cacheRead);
	const cacheWrite = num(raw?.cacheWrite);
	const total = num(raw?.total) || input + output + cacheRead + cacheWrite;
	return { input, output, cacheRead, cacheWrite, total };
}

/** 计算前后两次累计用量快照的增量（会话重开导致回退时钳制到 0）。 */
export function usageDelta(before: MemberUsage, after: MemberUsage): MemberUsage {
	const input = Math.max(0, after.input - before.input);
	const output = Math.max(0, after.output - before.output);
	const cacheRead = Math.max(0, after.cacheRead - before.cacheRead);
	const cacheWrite = Math.max(0, after.cacheWrite - before.cacheWrite);
	const total = Math.max(0, after.total - before.total) || input + output + cacheRead + cacheWrite;
	return { input, output, cacheRead, cacheWrite, total };
}

/** 计算缓存命中率（0..1）；无输入 token 时返回 undefined。 */
export function cacheHitRate(usage: Pick<MemberUsage, "input" | "cacheRead" | "cacheWrite"> | undefined): number | undefined {
	if (!usage) return undefined;
	const denom = num(usage.input) + num(usage.cacheRead) + num(usage.cacheWrite);
	if (denom <= 0) return undefined;
	return num(usage.cacheRead) / denom;
}

/** 格式化缓存命中率文案。 */
export function formatCacheRate(usage: Pick<MemberUsage, "input" | "cacheRead" | "cacheWrite"> | undefined): string {
	const rate = cacheHitRate(usage);
	if (rate === undefined) return "cache -";
	return `cache ${(rate * 100).toFixed(0)}%`;
}

/** 格式化耗时（毫秒 → 人类可读秒/分）。 */
export function formatDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "0.0s";
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	const mins = Math.floor(ms / 60_000);
	const secs = ((ms % 60_000) / 1000).toFixed(0);
	return `${mins}m${secs}s`;
}

/** 追加单条任务指标到 `.pi/steward/logs/metrics.jsonl`（单行 JSONL，旁路容错）。 */
export function appendTaskMetric(paths: StewardPaths, record: TaskMetricRecord): void {
	mkdirSync(dirname(paths.metrics), { recursive: true });
	appendFileSync(paths.metrics, `${JSON.stringify(record)}\n`, "utf8");
}

/**
 * 单份指标文件的解析结果缓存条目：身份+版本指纹 + 已解析记录。
 *
 * 指纹取 `ino:mtimeMs:ctimeMs:size`：同 inode 原地改写会同时改 mtime/ctime，
 * 换文件（rename/重写）改 inode，追加与截断改 size，任何一项变化都让指纹失配，
 * 因而绝不会拿旧解析结果冒充新内容——缓存只在「指纹逐项完全一致」时复用。
 */
interface MetricFileCache {
	key: string;
	/** 缓存时该文件的实际字节数（= 读到内容的长度），用于驻留字节上限统计。 */
	bytes: number;
	records: TaskMetricRecord[];
}

/** 缓存按文件绝对路径索引：不同团队/自定义路径各自独立，不做跨团队共享。 */
const metricFileCache = new Map<string, MetricFileCache>();
/** 条目数上限：正常只有 legacy 与当前两个路径，多团队也不会无界增长。 */
const METRIC_FILE_CACHE_MAX_ENTRIES = 32;
/** 驻留字节上限（按被缓存的源文件字节数计）。 */
const METRIC_FILE_CACHE_MAX_BYTES = 32 * 1024 * 1024;
let metricFileCacheBytes = 0;

/** 文件指纹：`ino:mtimeMs:ctimeMs:size`；stat 失败返回 `undefined`（等价旧实现的「读不到」）。 */
function metricFingerprint(filePath: string): { key: string; size: number } | undefined {
	try {
		const stat = statSync(filePath);
		return { key: `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`, size: stat.size };
	} catch {
		return undefined;
	}
}

/** 丢弃单份文件的缓存条目（释放其驻留字节配额）。 */
function forgetMetricFile(filePath: string): void {
	const entry = metricFileCache.get(filePath);
	if (!entry) return;
	metricFileCache.delete(filePath);
	metricFileCacheBytes -= entry.bytes;
}

/** 写入（或重建）缓存条目：先按条目数与驻留字节上限淘汰最早插入的条目。 */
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
 * 拷贝一条记录给调用方：命中缓存时绝不能把缓存里的同一批对象交出去，否则调用方
 * （或统计/报表渲染）就地改写 `usage` 之类字段会把缓存写脏，下一次命中就返回被改过的值。
 * 记录是纯 JSON 树，逐层新建对象即可，代价远低于整份重读重解。
 */
function cloneMetricRecord(r: TaskMetricRecord): TaskMetricRecord {
	return { ...r, usage: { ...r.usage } };
}

/** 解析一份指标文件的原始文本（坏行/截断半行跳过，保留顺序）。 */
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
			// role 只接受字符串：写成对象/数组等畸形值时归一为 "worker"，绝不让外部对象引用进记录
			// （否则调用方就地改 `role.label` 会把缓存写脏，而冷读仍是原值）。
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
				...(typeof parsed.model === "string" && parsed.model ? { model: parsed.model } : {}),
				...(typeof parsed.title === "string" && parsed.title.trim() ? { title: parsed.title.trim() } : {}),
				...(typeof parsed.parentTaskId === "string" && parsed.parentTaskId.trim() ? { parentTaskId: parsed.parentTaskId.trim() } : {}),
				...(typeof parsed.rootTaskId === "string" && parsed.rootTaskId.trim() ? { rootTaskId: parsed.rootTaskId.trim() } : {}),
			});
		} catch {
			// 忽略半截行或坏 JSON。
		}
	}
	return out;
}

/**
 * 读取单份指标文件：指纹与缓存条目逐项一致才复用上次解析结果，否则整份重读重解析。
 *
 * 三条硬约束（都是为了让缓存「在观测上等同于没缓存」）：
 * - 只有 `ino:mtimeMs:ctimeMs:size` 完全一致才复用；追加改 size、同 inode 改写改 mtime/ctime、
 *   换文件改 inode，都会失配而重新解析，因此新增与替换记录下一次刷新必然可见；
 * - 不做任何「增量续读/末行锚点」：只要指纹变了就整份重读，绝不可能把新增片段拼到旧记录上；
 * - 挂缓存前后各取一次指纹，要求两次指纹完全一致且 `size` 等于实际读到的字节数，否则丢弃条目
 *   不挂缓存。读失败与坏行容错语义不变：ENOENT 返回空，其它读错误抛出。
 *
 * 命中缓存时直接交回缓存条目内的对象，深拷贝隔离统一在 `readTaskMetrics` 的唯一出口做。
 */
function readMetricFile(filePath: string): TaskMetricRecord[] {
	// 缓存键取绝对路径：同一文件换 cwd 写法也不会串味。
	const cacheKey = resolve(filePath);
	const before = metricFingerprint(filePath);
	const cached = before ? metricFileCache.get(cacheKey) : undefined;
	if (before && cached && cached.key === before.key) return cached.records;
	// 未命中：先清掉旧条目，再整份读入原始字节（错误语义与旧实现一致：ENOENT 返回空，其它读错误抛出）。
	forgetMetricFile(cacheKey);
	let buffer: Buffer;
	try {
		buffer = readFileSync(filePath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const records = parseMetricText(buffer.toString("utf8"));
	// 读取后必须与读取前指纹完全一致、且体积等于实际读到的字节数，这份解析结果才配挂缓存。
	const after = metricFingerprint(filePath);
	if (before && after && after.key === before.key && after.size === buffer.length) {
		rememberMetricFile(cacheKey, { key: after.key, bytes: buffer.length, records });
	}
	return records;
}

/** 同一轮指标的完整指纹：旧/现文件各存一份时字段逐项相同，用于去重；返工轮次 start/finish 不同，不会被误合并。 */
function metricRecordKey(r: TaskMetricRecord): string {
	return [
		r.taskId, r.member, r.codename, r.role, r.department, r.status,
		r.startedAt, r.finishedAt, r.durationMs,
		r.usage.input, r.usage.output, r.usage.cacheRead, r.usage.cacheWrite, r.usage.total,
		r.cost, r.retries ? 1 : 0, r.worktree ? 1 : 0,
		r.model ?? "", r.title ?? "", r.parentTaskId ?? "", r.rootTaskId ?? "",
	].join("\0");
}

/** 读取已记录的任务指标（自动合并旧位置 `.pi/steward/metrics.jsonl`）；文件不存在返回空，单行 JSON 损坏跳过，非 ENOENT 读错误抛出。 */
export function readTaskMetrics(paths: Pick<StewardPaths, "root" | "metrics">): TaskMetricRecord[] {
	const legacy = legacyLogFile(paths, "metrics.jsonl");
	const legacyRecords = legacy !== paths.metrics ? readMetricFile(legacy) : [];
	const currentRecords = readMetricFile(paths.metrics);
	// 唯一隔离出口：逐条深拷贝交付，缓存条目内的对象永远不会被调用方拿到。
	// 合并口径与顺序不变（legacy 在前，仅当 legacy 有记录时拼接），逐条 push 避开实参上限。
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

/** 计算重叠时间区间的并集总时长（活跃墙钟时间），避免跨任务空闲间隔拉低并行度。 */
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

/** 汇总任务级指标（按 `taskId` 聚合同一任务的多次返工轮次，计算成功率、均耗、活跃并行度与角色分布）。 */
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
	for (const r of records) {
		// 直接调用方（测试/未来调用点）也可能把同一轮重复传入；汇总层再做一次精确去重。
		const key = metricRecordKey(r);
		if (seen.has(key)) continue;
		seen.add(key);
		const prev = aggregated.get(r.taskId);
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

	// 并行度按原始各轮活跃区间并集计算，不把同一任务两轮返工之间的等待空档误并进活跃时间。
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
		byRole: [...byRoleMap.values()].sort((a, b) => b.cost - a.cost || b.tasks - a.tasks),
	};
}

function addRawUsage(target: { usage: MemberUsage; cost: number }, raw: unknown): void {
	if (!raw || typeof raw !== "object") return;
	const u = raw as Record<string, unknown>;
	const input = num(u.input);
	const output = num(u.output);
	const cacheRead = num(u.cacheRead);
	const cacheWrite = num(u.cacheWrite);
	const total = num(u.totalTokens) || num(u.total) || input + output + cacheRead + cacheWrite;
	target.usage.input += input;
	target.usage.output += output;
	target.usage.cacheRead += cacheRead;
	target.usage.cacheWrite += cacheWrite;
	target.usage.total += total;
	const costField = u.cost;
	if (typeof costField === "number") {
		target.cost += num(costField);
	} else if (costField && typeof costField === "object") {
		target.cost += num((costField as Record<string, unknown>).total);
	}
}

/**
 * 从前台 Pi 会话的 `sessionManager.getEntries()` 汇总 boss 自身用量与费用。
 * 口径与 pi-coding-agent 的 `AgentSession.getSessionStats()` 保持一致。
 */
export function extractSessionUsage(entries: readonly unknown[] | undefined): { usage: MemberUsage; cost: number } | undefined {
	if (!Array.isArray(entries) || entries.length === 0) return undefined;
	const acc = { usage: { ...ZERO_USAGE }, cost: 0 };
	for (const raw of entries) {
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as Record<string, unknown>;
		if (entry.type === "usage" || entry.type === "branch_summary" || entry.type === "compaction") {
			addRawUsage(acc, entry.usage);
			continue;
		}
		if (entry.type === "message" && entry.message && typeof entry.message === "object") {
			const msg = entry.message as Record<string, unknown>;
			if (msg.role === "assistant" || msg.role === "toolResult") {
				addRawUsage(acc, msg.usage);
			}
		}
	}
	return acc.usage.total > 0 || acc.cost > 0 ? acc : undefined;
}

/** 渲染 `/steward cost` 与 `/steward cost detail` 的可读报表（首列保持 `名称 tokens tok` 以兼容 E2E）。 */
export function renderCostReport(input: {
	boss?: { usage: MemberUsage; cost: number };
	members: readonly CostReportRow[];
	metrics: readonly TaskMetricRecord[];
	detail?: boolean;
}): string[] {
	const lines: string[] = [];
	const totalUsage: MemberUsage = { ...ZERO_USAGE };
	let totalCost = 0;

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
			`${"boss(前台)".padEnd(18)} ${input.boss.usage.total} tok  $${input.boss.cost.toFixed(4)}  ${formatCacheRate(input.boss.usage)}`,
		);
	}

	for (const row of input.members) {
		addToTotal(row.usage, row.tokens, row.cost);
		const cache = formatCacheRate(row.usage);
		const model = row.model ? `  [${row.model}]` : "";
		lines.push(`${row.who.padEnd(18)} ${row.tokens} tok  $${row.cost.toFixed(4)}  ${cache}${model}`);
	}

	// 已离队成员不在当前花名册行里，但 byRole 仍会按历史任务列出他们的成本；
	// 把这类成员的任务用量补进合计，避免同一报表里「合计」漏掉已离队成员。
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

	// 即使没有 boss / 成员行，只要历史任务指标可用，也要输出统计而不是直接返回空。
	const summary = summarizeTaskMetrics(input.metrics);
	if (lines.length === 0 && summary.totalTasks === 0) return [];

	if (lines.length > 1 || input.boss) {
		lines.push(
			`${"合计".padEnd(18)} ${totalUsage.total} tok  $${totalCost.toFixed(4)}  ${formatCacheRate(totalUsage)}`,
		);
	}

	if (summary.totalTasks > 0) {
		const rate = summary.successRate !== undefined ? `${(summary.successRate * 100).toFixed(0)}%` : "-";
		const avg = summary.avgDurationMs !== undefined ? formatDuration(summary.avgDurationMs) : "-";
		const para = summary.parallelism !== undefined ? `${summary.parallelism.toFixed(2)}x` : "-";
		const retries = summary.totalRetries > 0 ? `，重试 ${summary.totalRetries} 次` : "";
		const hint = input.detail ? "" : "（/steward cost detail 看角色分布与任务明细）";
		lines.push(
			`任务统计：共 ${summary.totalTasks} 项（成功 ${summary.doneTasks} / 失败 ${summary.failedTasks}，成功率 ${rate}），均耗 ${avg}，活跃并行度 ${para}${retries}${hint}`,
		);
	}

	if (!input.detail) return lines;

	if (summary.byRole.length > 0) {
		lines.push("", "按角色汇总：");
		for (const item of summary.byRole) {
			const avg = item.tasks > 0 ? formatDuration(item.durationMs / item.tasks) : "-";
			lines.push(
				`  ${item.role.padEnd(10)} ${item.tasks} 项（成功 ${item.done}/失败 ${item.failed}）  均耗 ${avg}  ${item.usage.total} tok  $${item.cost.toFixed(4)}  ${formatCacheRate(item.usage)}`,
			);
		}
	}

	if (input.metrics.length > 0) {
		const recent = input.metrics.slice(-10).reverse();
		lines.push("", `最近任务（显示 ${recent.length}/${input.metrics.length} 条）：`);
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
