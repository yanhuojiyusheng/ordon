import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { tryFileLock } from "../project/lock.js";
import type { StewardPaths } from "../project/paths.js";
import {
	extractRawUsage,
	type TokenTraceAction,
	type TokenTraceCache,
	type TokenTraceCompression,
	type TokenTraceCompressionKind,
	type TokenTraceKind,
	type TokenTraceToolCall,
	type TokenTraceTrigger,
	type TokenTraceTriggerKind,
	type TokenTraceUsage,
	type TurnTracePayload,
} from "../rack/trace-extract.js";
import type { Role } from "../team/types.js";
import { cacheHitRate } from "./metrics.js";

export {
	ACP_MARKER_RE,
	BILI_FOLD_TOOLS,
	BILI_TOOL_NAMES,
	SessionTraceTracker,
	classifyTriggerFromMessages,
	classifyTurnCompression,
	extractAssistantAction,
	extractRawUsage,
	type TokenTraceAction,
	type TokenTraceCache,
	type TokenTraceCompression,
	type TokenTraceCompressionKind,
	type TokenTraceKind,
	type TokenTraceToolCall,
	type TokenTraceTrigger,
	type TokenTraceTriggerKind,
	type TokenTraceUsage,
	type TurnTracePayload,
} from "../rack/trace-extract.js";

/** 单份 token-trace 日志上限（默认 10 MiB）；超出后轮转为 `token-trace.jsonl.1`。 */
export const DEFAULT_TOKEN_TRACE_MAX_BYTES = 10 * 1024 * 1024;
/** 隐式 Prompt Cache TTL（Anthropic 默认 5 分钟）。 */
export const TRACE_CACHE_TTL_MS = 300_000;

const DISABLE_VALUES = new Set(["", "0", "false", "off", "none", "no"]);
const ENABLE_VALUES = new Set(["1", "true", "on", "yes"]);
const VALID_KINDS = new Set<TokenTraceKind>(["turn", "tool_usage", "compaction", "branch_summary", "side_usage"]);
const VALID_COMPRESSION_KINDS = new Set<TokenTraceCompressionKind>([
	"none",
	"bili_tool_only",
	"bili_tool_mixed",
	"bili_auto_fold",
	"bili_acp_marker",
	"pi_compact",
]);
const VALID_ROLES = new Set<Role>(["boss", "manager", "worker", "reviewer", "planner"]);

export interface TokenTraceAgent {
	name: string;
	codename: string;
	role: Role;
	department: string;
	generation?: number;
}

/** 落盘到 `.pi/steward/logs/token-trace.jsonl` 的单行追踪记录。 */
export interface TokenTraceRecord extends TurnTracePayload {
	version: 1;
	agent: TokenTraceAgent;
	taskId?: string;
}

export interface TraceUsageTotals {
	input: number;
	cacheRead: number;
	cacheWrite: number;
	cacheWrite1h: number;
	output: number;
	reasoning: number;
	total: number;
}

export interface CostSplitBucket {
	count: number;
	cost: number;
	tokens: number;
	output: number;
}

export interface AgentTraceSummary {
	name: string;
	codename: string;
	role: Role;
	department: string;
	turns: number;
	otherRecords: number;
	usage: TraceUsageTotals;
	cost: number;
	durationMs: number;
	avgDurationMs: number | undefined;
	cacheHitRate: number | undefined;
	retries: number;
	errors: number;
	biliTurns: number;
	topModel?: string;
}

export interface RoleTraceSummary {
	role: Role;
	agents: number;
	turns: number;
	usage: TraceUsageTotals;
	cost: number;
	durationMs: number;
	cacheHitRate: number | undefined;
	retries: number;
	errors: number;
}

export interface ModelTraceSummary {
	model: string;
	turns: number;
	usage: TraceUsageTotals;
	cost: number;
	avgDurationMs: number | undefined;
	cacheHitRate: number | undefined;
}

export interface ToolTraceSummary {
	tool: string;
	calls: number;
	turnsWithTool: number;
	totalOutputTokens: number;
	avgOutputTokens: number;
	totalArgsChars: number;
	avgArgsChars: number;
	avgPrevResultChars: number;
	errorTurns: number;
	cost: number;
	tokens: number;
}

export interface EdgeTraceSummary {
	from: string;
	fromLabel: string;
	to: string;
	kind: string;
	count: number;
	totalChars: number;
	avgChars: number;
	cost: number;
	outputTokens: number;
}

export interface TriggerTraceSummary {
	triggerKey: string;
	kind: TokenTraceTriggerKind;
	from?: string;
	turns: number;
	errors: number;
	avgPrevToolResultChars: number;
	usage: TraceUsageTotals;
	cost: number;
}

export interface CacheCauseBucket {
	count: number;
	missedTokens: number;
	cacheWriteTokens: number;
	cost: number;
}

export type CacheMissCause = "ttlExpired" | "stewardReanchor" | "postCompression" | "coldStart" | "other";

export interface CacheMissEvent {
	ts: number;
	agentName: string;
	codename: string;
	role: Role;
	model?: string;
	cause: CacheMissCause;
	missedTokens: number;
	cacheWrite: number;
	input: number;
	cacheRead: number;
	idleMs?: number;
	stewardReanchored?: boolean;
	postFoldTurn?: boolean;
	cost: number;
	triggerKey: string;
}

export interface TokenTraceSummary {
	totals: {
		records: number;
		turns: number;
		toolUsages: number;
		compactions: number;
		sideUsages: number;
		usage: TraceUsageTotals;
		cost: number;
		costBreakdown: { input: number; output: number; cacheRead: number; cacheWrite: number };
		totalDurationMs: number;
		avgDurationMs: number | undefined;
		cacheHitRate: number | undefined;
		retries: number;
		errors: number;
	};
	costSplit: {
		business: CostSplitBucket;
		biliToolOnly: CostSplitBucket;
		biliToolMixed: CostSplitBucket;
		biliAutoAndPostFold: CostSplitBucket & { cacheWrite: number };
		piCompact: CostSplitBucket;
		toolAndSideUsage: CostSplitBucket;
	};
	byAgent: AgentTraceSummary[];
	byRole: RoleTraceSummary[];
	byModel: ModelTraceSummary[];
	byTool: ToolTraceSummary[];
	byEdge: EdgeTraceSummary[];
	byTrigger: TriggerTraceSummary[];
	cacheHealth: {
		causes: Record<CacheMissCause, CacheCauseBucket>;
		topMisses: CacheMissEvent[];
	};
	bili: {
		toolOnlyTurns: number;
		toolMixedTurns: number;
		autoFoldTurns: number;
		acpMarkerTurns: number;
		postFoldTurns: number;
		blocksCreated: number;
		totalToolTaxCost: number;
		totalPostFoldCacheWrite: number;
		totalPostFoldCost: number;
		avgPromptDrop: number | undefined;
	};
}

function num(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function emptyUsageTotals(): TraceUsageTotals {
	return { input: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 0, reasoning: 0, total: 0 };
}

function addUsageTotals(target: TraceUsageTotals, usage: TokenTraceUsage): void {
	target.input += num(usage.input);
	target.cacheRead += num(usage.cacheRead);
	target.cacheWrite += num(usage.cacheWrite);
	target.cacheWrite1h += num(usage.cacheWrite1h);
	target.output += num(usage.output);
	target.reasoning += num(usage.reasoning);
	target.total += num(usage.total);
}

function emptySplitBucket(): CostSplitBucket {
	return { count: 0, cost: 0, tokens: 0, output: 0 };
}

function emptyCauseBucket(): CacheCauseBucket {
	return { count: 0, missedTokens: 0, cacheWriteTokens: 0, cost: 0 };
}

/**
 * 解析 Token 追踪落盘路径。
 *
 * - 未设置 `PI_STEWARD_TOKEN_TRACE`：默认开启，返回 `paths.tokenTrace`（`.pi/steward/logs/token-trace.jsonl`）
 * - 设为 `0` / `false` / `off` / `none` / `no` / 空串：关闭追踪（返回 `undefined`）
 * - 设为 `1` / `true` / `on` / `yes`：使用默认路径
 * - 设为其他非空字符串：视为自定义落盘路径
 */
export function tokenTraceFile(
	paths: Pick<StewardPaths, "tokenTrace">,
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	const raw = env.PI_STEWARD_TOKEN_TRACE;
	if (raw === undefined) return paths.tokenTrace;
	const trimmed = raw.trim();
	const lower = trimmed.toLowerCase();
	if (DISABLE_VALUES.has(lower)) return undefined;
	if (ENABLE_VALUES.has(lower)) return paths.tokenTrace;
	return trimmed;
}

/** 用于读取的追踪路径：即使当前环境暂停写入，也能读回默认位置的历史追踪。 */
function readableTokenTraceFile(
	paths: Pick<StewardPaths, "tokenTrace">,
	env: NodeJS.ProcessEnv = process.env,
): string {
	const raw = env.PI_STEWARD_TOKEN_TRACE;
	if (raw === undefined) return paths.tokenTrace;
	const trimmed = raw.trim();
	const lower = trimmed.toLowerCase();
	if (DISABLE_VALUES.has(lower) || ENABLE_VALUES.has(lower)) return paths.tokenTrace;
	return trimmed;
}

/** 解析单份 trace 文件轮转字节上限（默认 10 MiB）。 */
export function tokenTraceMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env.PI_STEWARD_TOKEN_TRACE_MAX_BYTES;
	if (!raw) return DEFAULT_TOKEN_TRACE_MAX_BYTES;
	const parsed = Number.parseInt(raw.trim(), 10);
	if (!Number.isFinite(parsed) || parsed < 1024) return DEFAULT_TOKEN_TRACE_MAX_BYTES;
	return parsed;
}

/**
 * 追踪日志短锁的重试预算：普通竞争必须在毫秒级消解（旁路日志不能因并发常态丢记录），
 * 但持锁方卡死时也不能把主流程一起拖住：这里在宿主主线程用 Atomics.wait 同步轮询，
 * 常态临界区 <1ms，50ms 足够消解正常竞争，超预算即放弃本次操作（I/O 死锁防线）。
 */
const TRACE_LOCK_RETRY_BUDGET_MS = 50;
const TRACE_LOCK_RETRY_INTERVAL_MS = 5;

/** 锁预算耗尽被放弃的累计次数（旁路日志丢弃不再静默：供告警与测试断言）。 */
const traceLockTimeouts = { append: 0, read: 0 };

/** 读取锁预算耗尽的累计计数快照（append 对应写入丢弃，read 对应退化到单代快照）。 */
export function tokenTraceLockStats(): { appendTimeouts: number; readTimeouts: number } {
	return { appendTimeouts: traceLockTimeouts.append, readTimeouts: traceLockTimeouts.read };
}

/** `Atomics.wait` 上的同步睡眠单元（不占 CPU）。 */
const traceLockSleepCell = new Int32Array(new SharedArrayBuffer(4));

/** 抢锁预算用的单调时钟：系统时间被回拨/跳变也不会让预算提前耗尽或无限延长。 */
const traceClockNow = (): number => performance.now();

/** 追踪文件旁的短锁路径：锁键取被保护文件自身的绝对路径，跨项目共享同一自定义文件也互斥。 */
function traceLockFile(file: string): string {
	return `${resolve(file)}.lock`;
}

/** 在预算内抢追踪文件短锁执行；`undefined` 表示超预算仍被占用。 */
function tryTraceLock<T>(
	file: string,
	opts: TraceLockOptions,
	run: () => T,
	onTimeout?: () => void,
): { value: T } | undefined {
	const budgetMs = Math.max(0, opts.lockBudgetMs ?? TRACE_LOCK_RETRY_BUDGET_MS);
	const intervalMs = Math.max(1, opts.lockIntervalMs ?? TRACE_LOCK_RETRY_INTERVAL_MS);
	const startedAt = traceClockNow();
	for (;;) {
		const locked = tryFileLock(traceLockFile(file), () => ({ value: run() }));
		if (locked) return locked;
		const remaining = budgetMs - (traceClockNow() - startedAt);
		if (remaining <= 0) {
			onTimeout?.();
			return undefined;
		}
		// 最后一次睡眠钳到剩余预算：不在 deadline 之后再睡满一个间隔。
		Atomics.wait(traceLockSleepCell, 0, 0, Math.min(intervalMs, remaining));
	}
}

/** 追踪日志读写的锁预算选项（测试可注入更小预算验证死锁防线）。 */
interface TraceLockOptions {
	lockBudgetMs?: number;
	lockIntervalMs?: number;
}

/** 追加一条回合级追踪记录（旁路容错：写入或轮转失败绝不抛出影响主流程）。 */
export function appendTokenTrace(
	paths: Pick<StewardPaths, "tokenTrace">,
	record: TokenTraceRecord,
	opts: { env?: NodeJS.ProcessEnv; maxBytes?: number } & TraceLockOptions = {},
): boolean {
	const file = tokenTraceFile(paths, opts.env);
	if (!file) return false;
	const maxBytes = opts.maxBytes !== undefined && opts.maxBytes >= 1024 ? opts.maxBytes : tokenTraceMaxBytes(opts.env);
	try {
		// 序列化也放在 try 内：环形结构等序列化异常同样只是旁路失败，不能抛给主流程。
		const line = `${JSON.stringify(record)}\n`;
		mkdirSync(dirname(file), { recursive: true });
		// 体积检查、轮转与追加必须在同一把短锁内：否则两个进程会各自拿旧 stat 去轮转，
		// 后到者用刚写入的新文件覆盖先到者轮转出的 `.1`，成片历史记录被静默丢弃。
		const written = tryTraceLock(
			file,
			opts,
			() => {
				try {
					if (existsSync(file) && statSync(file).size >= maxBytes) {
						renameSync(file, `${file}.1`);
					}
				} catch {
					// 轮转失败不阻断本次追加。
				}
				appendFileSync(file, line, "utf8");
				return true;
			},
			() => {
				traceLockTimeouts.append += 1;
			},
		);
		return written?.value === true;
	} catch {
		return false;
	}
}

function normalizeRecord(raw: unknown): TokenTraceRecord | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const obj = raw as Record<string, unknown>;
	if (obj.version !== 1) return undefined;
	const kind = obj.kind as TokenTraceKind;
	if (!VALID_KINDS.has(kind)) return undefined;
	const ts = typeof obj.ts === "number" && Number.isFinite(obj.ts) ? obj.ts : 0;

	const rawAgent = obj.agent as Record<string, unknown> | undefined;
	if (!rawAgent || typeof rawAgent !== "object") return undefined;
	const agentName = typeof rawAgent.name === "string" && rawAgent.name ? rawAgent.name : "";
	if (!agentName) return undefined;
	const role = VALID_ROLES.has(rawAgent.role as Role) ? (rawAgent.role as Role) : "worker";
	const agent: TokenTraceAgent = {
		name: agentName,
		codename: typeof rawAgent.codename === "string" && rawAgent.codename ? rawAgent.codename : agentName,
		role,
		department: typeof rawAgent.department === "string" ? rawAgent.department : "",
		...(typeof rawAgent.generation === "number" && Number.isFinite(rawAgent.generation)
			? { generation: rawAgent.generation }
			: {}),
	};

	const rawTrigger = (obj.trigger as Record<string, unknown> | undefined) ?? {};
	const trigger: TokenTraceTrigger = {
		kind: typeof rawTrigger.kind === "string" ? (rawTrigger.kind as TokenTraceTriggerKind) : "unknown",
		...(typeof rawTrigger.from === "string" && rawTrigger.from ? { from: rawTrigger.from } : {}),
		...(rawTrigger.isError === true ? { isError: true } : {}),
		...(typeof rawTrigger.prevToolResultChars === "number" && Number.isFinite(rawTrigger.prevToolResultChars)
			? { prevToolResultChars: Math.max(0, rawTrigger.prevToolResultChars) }
			: {}),
	};

	const rawAction = (obj.action as Record<string, unknown> | undefined) ?? {};
	const rawCalls = Array.isArray(rawAction.toolCalls) ? rawAction.toolCalls : [];
	const toolCalls: TokenTraceToolCall[] = [];
	for (const c of rawCalls) {
		if (!c || typeof c !== "object") continue;
		const tc = c as Record<string, unknown>;
		if (typeof tc.name !== "string" || !tc.name) continue;
		toolCalls.push({
			name: tc.name,
			argsChars: num(tc.argsChars),
			...(typeof tc.target === "string" && tc.target ? { target: tc.target } : {}),
			...(typeof tc.reportKind === "string" && tc.reportKind ? { reportKind: tc.reportKind } : {}),
			...(typeof tc.taskId === "string" && tc.taskId ? { taskId: tc.taskId } : {}),
		});
	}
	const action: TokenTraceAction = {
		...(typeof rawAction.stopReason === "string" && rawAction.stopReason ? { stopReason: rawAction.stopReason } : {}),
		textChars: num(rawAction.textChars),
		thinkingChars: num(rawAction.thinkingChars),
		toolCalls,
	};

	const rawComp = (obj.compression as Record<string, unknown> | undefined) ?? {};
	const compKind = VALID_COMPRESSION_KINDS.has(rawComp.kind as TokenTraceCompressionKind)
		? (rawComp.kind as TokenTraceCompressionKind)
		: "none";
	const compression: TokenTraceCompression = {
		kind: compKind,
		...(Array.isArray(rawComp.tools)
			? { tools: rawComp.tools.filter((t): t is string => typeof t === "string" && Boolean(t)) }
			: {}),
		...(typeof rawComp.blocksCreated === "number" && Number.isFinite(rawComp.blocksCreated)
			? { blocksCreated: rawComp.blocksCreated }
			: {}),
		...(typeof rawComp.outcome === "string" && rawComp.outcome ? { outcome: rawComp.outcome } : {}),
		...(rawComp.postFoldTurn === true ? { postFoldTurn: true } : {}),
	};

	const rawModel = obj.model as Record<string, unknown> | undefined;
	const model =
		rawModel && typeof rawModel === "object"
			? {
					...(typeof rawModel.provider === "string" && rawModel.provider ? { provider: rawModel.provider } : {}),
					...(typeof rawModel.id === "string" && rawModel.id ? { id: rawModel.id } : {}),
					...(typeof rawModel.requestedId === "string" && rawModel.requestedId ? { requestedId: rawModel.requestedId } : {}),
					...(typeof rawModel.thinkingLevel === "string" && rawModel.thinkingLevel
						? { thinkingLevel: rawModel.thinkingLevel }
						: {}),
				}
			: undefined;

	const rawCache = obj.cache as Record<string, unknown> | undefined;
	const cache: TokenTraceCache | undefined =
		rawCache && typeof rawCache === "object"
			? {
					...(typeof rawCache.prevPromptTokens === "number" && Number.isFinite(rawCache.prevPromptTokens)
						? { prevPromptTokens: Math.max(0, rawCache.prevPromptTokens) }
						: {}),
					...(typeof rawCache.promptDelta === "number" && Number.isFinite(rawCache.promptDelta)
						? { promptDelta: rawCache.promptDelta }
						: {}),
					...(typeof rawCache.idleMs === "number" && Number.isFinite(rawCache.idleMs)
						? { idleMs: Math.max(0, rawCache.idleMs) }
						: {}),
					...(rawCache.stewardReanchored === true ? { stewardReanchored: true } : {}),
				}
			: undefined;

	return {
		version: 1,
		kind,
		ts,
		agent,
		...(typeof obj.taskId === "string" && obj.taskId ? { taskId: obj.taskId } : {}),
		...(typeof obj.sessionId === "string" && obj.sessionId ? { sessionId: obj.sessionId } : {}),
		...(typeof obj.turnIndex === "number" && Number.isFinite(obj.turnIndex) ? { turnIndex: obj.turnIndex } : {}),
		...(model && (model.provider || model.id || model.thinkingLevel) ? { model } : {}),
		trigger,
		action,
		usage: extractRawUsage(obj.usage),
		...(cache ? { cache } : {}),
		compression,
		durationMs: num(obj.durationMs),
		...(typeof obj.ttftMs === "number" && Number.isFinite(obj.ttftMs) ? { ttftMs: Math.max(0, obj.ttftMs) } : {}),
		...(obj.isRetry === true ? { isRetry: true } : {}),
	};
}

/** 解析一份追踪文件的原始文本（坏行/截断半行跳过，保留顺序）。 */
function parseTraceText(raw: string): TokenTraceRecord[] {
	const out: TokenTraceRecord[] = [];
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const parsed = normalizeRecord(JSON.parse(trimmed));
			if (parsed) out.push(parsed);
		} catch {
			// 跳过损坏或截断的半行 JSON。
		}
	}
	return out;
}

/**
 * 单份追踪文件的解析结果缓存条目：身份+版本指纹 + 已解析记录。
 *
 * 指纹取 `ino + mtimeMs + ctimeMs + size`：同 inode 原地改写会同时改 mtime/ctime，
 * 轮转（rename）换 inode，追加改 size，任何一项变化都让指纹失配，因而绝不会拿旧解析结果
 * 冒充新内容——缓存只在「指纹逐项完全一致」时复用。
 */
interface TraceFileCache {
	key: string;
	/** 缓存时该文件的实际字节数（= 读到内容的长度），用于驻留字节上限统计。 */
	bytes: number;
	records: TokenTraceRecord[];
}

/** 缓存按文件绝对路径索引：不同团队/自定义追踪路径各自独立，切路径不会串味。 */
const traceFileCache = new Map<string, TraceFileCache>();
/** 条目数上限：正常只有主文件与 `.1` 两个路径，多团队/自定义路径也不会无界增长。 */
const TRACE_FILE_CACHE_MAX_ENTRIES = 32;
/** 驻留字节上限（按被缓存的源文件字节数计）：4.4MB~22MB 量级的两代夹具也稳稳装得下。 */
const TRACE_FILE_CACHE_MAX_BYTES = 96 * 1024 * 1024;
let traceFileCacheBytes = 0;

/** 文件指纹：`ino:mtimeMs:ctimeMs:size`；stat 失败返回 `undefined`（等价旧实现的「读不到」）。 */
function traceFingerprint(filePath: string): { key: string; size: number } | undefined {
	try {
		const stat = statSync(filePath);
		return { key: `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`, size: stat.size };
	} catch {
		return undefined;
	}
}

/** 丢弃单份文件的缓存条目（释放其驻留字节配额）。 */
function forgetTraceFile(filePath: string): void {
	const entry = traceFileCache.get(filePath);
	if (!entry) return;
	traceFileCache.delete(filePath);
	traceFileCacheBytes -= entry.bytes;
}

/** 写入（或重建）缓存条目：先按条目数与驻留字节上限淘汰最早插入的条目。 */
function rememberTraceFile(filePath: string, entry: TraceFileCache): void {
	forgetTraceFile(filePath);
	traceFileCache.set(filePath, entry);
	traceFileCacheBytes += entry.bytes;
	while (traceFileCache.size > TRACE_FILE_CACHE_MAX_ENTRIES || traceFileCacheBytes > TRACE_FILE_CACHE_MAX_BYTES) {
		const oldest = traceFileCache.keys().next();
		if (oldest.done) break;
		forgetTraceFile(oldest.value);
	}
}

/**
 * 深拷贝一条记录给调用方：命中缓存时绝不能把缓存里的同一批对象交出去，否则调用方
 * （或报表渲染）就地改写 `agent.name`、`usage` 之类字段会把缓存写脏，下一次命中就返回被改过的值。
 * 记录是纯 JSON 树，逐层新建对象/数组即可，代价远低于整份重读重解。
 */
function cloneTraceRecord(r: TokenTraceRecord): TokenTraceRecord {
	return {
		...r,
		agent: { ...r.agent },
		...(r.model ? { model: { ...r.model } } : {}),
		trigger: { ...r.trigger },
		action: {
			...r.action,
			toolCalls: r.action.toolCalls.map((tc) => ({ ...tc })),
		},
		usage: {
			...r.usage,
			...(r.usage.costBreakdown ? { costBreakdown: { ...r.usage.costBreakdown } } : {}),
		},
		...(r.cache ? { cache: { ...r.cache } } : {}),
		compression: {
			...r.compression,
			...(r.compression.tools ? { tools: [...r.compression.tools] } : {}),
		},
	};
}

/**
 * 读取单份追踪文件：指纹与缓存条目逐项一致才复用上次解析结果，否则整份重读重解析。
 *
 * 三条硬约束（都是为了让缓存「在观测上等同于没缓存」）：
 * - 只有 `ino + mtime + ctime + size` 完全一致才复用；追加改 size、同 inode 改写改 mtime/ctime、
 *   轮转 rename 换 inode，都会失配而重新解析，因此新记录下一次刷新必然可见；
 * - 不做任何「增量续读/末行锚点」：只要指纹变了就整份重读，绝不可能把新增片段拼到旧记录上；
 * - 挂缓存前后各取一次指纹，要求两次指纹完全一致且 `size` 等于实际读到的字节数，否则丢弃条目
 *   不挂缓存（防止读取窗口内被轮转/改写时把旧数据挂到新签名）。读失败与坏行容错语义不变。
 *
 * 命中缓存时直接交回缓存条目内的对象，深拷贝隔离统一在 `readTokenTrace` 的唯一出口做。
 */
function readTraceFile(filePath: string, out: TokenTraceRecord[]): void {
	// 缓存键取绝对路径：自定义 `PI_STEWARD_TOKEN_TRACE` 可能是相对路径，同一文件换个 cwd 写法也不串味。
	const cacheKey = resolve(filePath);
	if (!existsSync(filePath)) {
		forgetTraceFile(cacheKey);
		return;
	}
	const before = traceFingerprint(filePath);
	if (!before) {
		forgetTraceFile(cacheKey);
		return;
	}
	const cached = traceFileCache.get(cacheKey);
	if (cached && cached.key === before.key) {
		// 逐条 push（不用 `out.push(...cached.records)`）：十几万条时展开参数会撞 V8 的实参上限而抛 RangeError。
		// 这里交出的仍是缓存条目内的同一批对象，深拷贝隔离统一在 `readTokenTrace` 唯一出口做。
		for (const r of cached.records) out.push(r);
		return;
	}
	forgetTraceFile(cacheKey);
	if (before.size === 0) return;
	let buffer: Buffer;
	try {
		buffer = readFileSync(filePath);
	} catch {
		return;
	}
	const records = parseTraceText(buffer.toString("utf8"));
	// 读取后必须与读取前指纹完全一致、且体积等于实际读到的字节数，这份解析结果才配挂缓存。
	const after = traceFingerprint(filePath);
	if (after && after.key === before.key && after.size === buffer.length) {
		rememberTraceFile(cacheKey, { key: after.key, bytes: buffer.length, records });
	}
	// 逐条 push 避开实参上限；深拷贝隔离在 `readTokenTrace` 出口统一做。
	for (const r of records) out.push(r);
}

/**
 * 锁忙时的退化读取：只读最近一代文件（优先主文件；主文件正处在 rename 窗口内缺失时退回 `.1`）。
 *
 * 返回的始终是某一代文件的快照，绝不会把 `.1` 与主文件拼成缺记录的混合流水；代价是可能漏掉
 * 轮转前的旧记录，这是锁忙时明确且一致的退化语义（锁不可用 ≠ 可以无锁拼读）。
 */
function readTraceGeneration(filePath: string, rotatedPath: string, includeRotated: boolean): TokenTraceRecord[] {
	const out: TokenTraceRecord[] = [];
	if (existsSync(filePath)) readTraceFile(filePath, out);
	else if (includeRotated) readTraceFile(rotatedPath, out);
	return out;
}

/**
 * 读取已落盘的回合级追踪记录（默认合并 `.1` 轮转备份并按时间顺序返回）。
 *
 * 性能：`/steward cost` 每帧刷新都会调到这里，原实现每次都把整份历史（可能 4~22MB）读进来重新解析。
 * 现在单份文件经 `readTraceFile` 按身份+版本指纹缓存解析结果，指纹未变时只做一次 stat；
 * 指纹有任何变化（追改、同 inode 改写、轮转换 inode）一律整份重读重解析，绝不增量拼接。
 * 对外语义不变：返回值、顺序、`limit` 截取口径与锁/退化路径都与旧实现一致。
 */
export function readTokenTrace(
	paths: Pick<StewardPaths, "tokenTrace">,
	opts: { env?: NodeJS.ProcessEnv; includeRotated?: boolean; limit?: number } & TraceLockOptions = {},
): TokenTraceRecord[] {
	const file = readableTokenTraceFile(paths, opts.env);
	const includeRotated = opts.includeRotated !== false;
	const rotated = `${file}.1`;
	// 两份文件都不存在时无需抢锁，也避免只读场景为抢锁创建目录。
	if (!existsSync(file) && !(includeRotated && existsSync(rotated))) return [];
	const collect = (): TokenTraceRecord[] => {
		const out: TokenTraceRecord[] = [];
		if (includeRotated) readTraceFile(rotated, out);
		readTraceFile(file, out);
		return out;
	};
	// 与轮转/追加同锁读取：`.1` 与主文件必须来自同一时刻的快照，否则会把轮转前后的
	// 两截流水拼成一个缺记录的混合结果。锁不可用分两类，退化语义不同：
	// - 锁文件不可建/不可写（只读历史、权限不足）：这类目录没有并发写方，退化无锁整段读取；
	// - 锁忙超预算（有进程正在轮转/追加）：只读最近一代文件，绝不无锁拼接两代。
	let out: TokenTraceRecord[] | undefined;
	try {
		out = tryTraceLock(file, opts, collect, () => {
			traceLockTimeouts.read += 1;
		})?.value;
	} catch {
		out = collect();
	}
	out ??= readTraceGeneration(file, rotated, includeRotated);
	// 唯一隔离出口：先把选定代与 `limit` 算定，再把交付的每一条深拷贝出去（逐条循环，不展开）。
	// 缓存条目内的对象永远不会被调用方拿到，任意改写（含跨代、带 limit 的重复读取）都不会回写缓存。
	const selected =
		opts.limit !== undefined && opts.limit > 0 && out.length > opts.limit ? out.slice(-opts.limit) : out;
	const delivered: TokenTraceRecord[] = [];
	for (const r of selected) delivered.push(cloneTraceRecord(r));
	return delivered;
}

function modelLabelOf(record: TokenTraceRecord): string | undefined {
	if (!record.model) return undefined;
	const { provider, id } = record.model;
	if (provider && id) return `${provider}/${id}`;
	return id || provider;
}

function triggerKeyOf(trigger: TokenTraceTrigger): string {
	return trigger.from ? `${trigger.kind}:${trigger.from}` : trigger.kind;
}

/** 多维度聚合回合级 Token 消耗、工具耗散、沟通边、缓存失效率与 Bili 压缩税。 */
export function summarizeTokenTrace(records: readonly TokenTraceRecord[]): TokenTraceSummary {
	const totalUsage = emptyUsageTotals();
	const costBreakdown = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	let turns = 0;
	let toolUsages = 0;
	let compactions = 0;
	let sideUsages = 0;
	let totalCost = 0;
	let totalDurationMs = 0;
	let retries = 0;
	let errors = 0;

	const costSplit: TokenTraceSummary["costSplit"] = {
		business: emptySplitBucket(),
		biliToolOnly: emptySplitBucket(),
		biliToolMixed: emptySplitBucket(),
		biliAutoAndPostFold: { ...emptySplitBucket(), cacheWrite: 0 },
		piCompact: emptySplitBucket(),
		toolAndSideUsage: emptySplitBucket(),
	};

	const biliStats = {
		toolOnlyTurns: 0,
		toolMixedTurns: 0,
		autoFoldTurns: 0,
		acpMarkerTurns: 0,
		postFoldTurns: 0,
		blocksCreated: 0,
		totalToolTaxCost: 0,
		totalPostFoldCacheWrite: 0,
		totalPostFoldCost: 0,
		promptDropSum: 0,
		promptDropCount: 0,
	};

	interface AgentAcc extends AgentTraceSummary {
		modelCounts: Map<string, number>;
	}
	const agentMap = new Map<string, AgentAcc>();
	const roleMap = new Map<Role, RoleTraceSummary & { agentNames: Set<string> }>();
	const modelMap = new Map<string, ModelTraceSummary & { durationMs: number }>();
	const toolMap = new Map<
		string,
		ToolTraceSummary & { prevResultSum: number; prevResultCount: number }
	>();
	const ensureToolAcc = (name: string) => {
		let acc = toolMap.get(name);
		if (!acc) {
			acc = {
				tool: name,
				calls: 0,
				turnsWithTool: 0,
				totalOutputTokens: 0,
				avgOutputTokens: 0,
				totalArgsChars: 0,
				avgArgsChars: 0,
				avgPrevResultChars: 0,
				errorTurns: 0,
				cost: 0,
				tokens: 0,
				prevResultSum: 0,
				prevResultCount: 0,
			};
			toolMap.set(name, acc);
		}
		return acc;
	};
	const edgeMap = new Map<string, EdgeTraceSummary>();
	const triggerMap = new Map<string, TriggerTraceSummary & { prevResultSum: number; prevResultCount: number }>();

	const causes: Record<CacheMissCause, CacheCauseBucket> = {
		ttlExpired: emptyCauseBucket(),
		stewardReanchor: emptyCauseBucket(),
		postCompression: emptyCauseBucket(),
		coldStart: emptyCauseBucket(),
		other: emptyCauseBucket(),
	};
	const misses: CacheMissEvent[] = [];

	for (const r of records) {
		const isTurn = r.kind === "turn";
		if (isTurn) turns += 1;
		else if (r.kind === "tool_usage") toolUsages += 1;
		else if (r.kind === "compaction" || r.kind === "branch_summary") compactions += 1;
		else sideUsages += 1;

		addUsageTotals(totalUsage, r.usage);
		totalCost += num(r.usage.cost);
		if (r.usage.costBreakdown) {
			costBreakdown.input += num(r.usage.costBreakdown.input);
			costBreakdown.output += num(r.usage.costBreakdown.output);
			costBreakdown.cacheRead += num(r.usage.costBreakdown.cacheRead);
			costBreakdown.cacheWrite += num(r.usage.costBreakdown.cacheWrite);
		}
		if (isTurn) totalDurationMs += num(r.durationMs);
		if (r.isRetry) retries += 1;
		const isErr = r.action.stopReason === "error" || r.action.stopReason === "aborted";
		if (isTurn && isErr) errors += 1;

		// 1) 互斥成本拆解（严格加和等于 totalCost）
		const addSplit = (bucket: CostSplitBucket) => {
			bucket.count += 1;
			bucket.cost += num(r.usage.cost);
			bucket.tokens += num(r.usage.total);
			bucket.output += num(r.usage.output);
		};
		if (r.kind === "compaction" || r.kind === "branch_summary") {
			addSplit(costSplit.piCompact);
		} else if (r.kind === "tool_usage" || r.kind === "side_usage") {
			addSplit(costSplit.toolAndSideUsage);
		} else if (r.compression.kind === "bili_tool_only") {
			addSplit(costSplit.biliToolOnly);
		} else if (r.compression.kind === "bili_tool_mixed") {
			addSplit(costSplit.biliToolMixed);
		} else if (
			r.compression.kind === "bili_auto_fold" ||
			r.compression.kind === "bili_acp_marker" ||
			r.compression.postFoldTurn === true
		) {
			addSplit(costSplit.biliAutoAndPostFold);
			costSplit.biliAutoAndPostFold.cacheWrite += num(r.usage.cacheWrite);
		} else {
			addSplit(costSplit.business);
		}

		// 2) Bili 专项统计
		if (isTurn) {
			if (r.compression.kind === "bili_tool_only") {
				biliStats.toolOnlyTurns += 1;
				biliStats.totalToolTaxCost += num(r.usage.cost);
			} else if (r.compression.kind === "bili_tool_mixed") {
				biliStats.toolMixedTurns += 1;
				biliStats.totalToolTaxCost += num(r.usage.cost);
			} else if (r.compression.kind === "bili_auto_fold") {
				biliStats.autoFoldTurns += 1;
				if (typeof r.cache?.promptDelta === "number" && r.cache.promptDelta < 0) {
					biliStats.promptDropSum += -r.cache.promptDelta;
					biliStats.promptDropCount += 1;
				}
			} else if (r.compression.kind === "bili_acp_marker") {
				biliStats.acpMarkerTurns += 1;
			}
			if (r.compression.blocksCreated) {
				biliStats.blocksCreated += r.compression.blocksCreated;
			}
			if (
				r.compression.postFoldTurn ||
				r.compression.kind === "bili_auto_fold" ||
				r.compression.kind === "bili_acp_marker"
			) {
				biliStats.postFoldTurns += 1;
				biliStats.totalPostFoldCacheWrite += num(r.usage.cacheWrite);
				biliStats.totalPostFoldCost += num(r.usage.cost);
			}
		}

		// 3) 按成员与角色聚合
		let agentAcc = agentMap.get(r.agent.name);
		if (!agentAcc) {
			agentAcc = {
				name: r.agent.name,
				codename: r.agent.codename,
				role: r.agent.role,
				department: r.agent.department,
				turns: 0,
				otherRecords: 0,
				usage: emptyUsageTotals(),
				cost: 0,
				durationMs: 0,
				avgDurationMs: undefined,
				cacheHitRate: undefined,
				retries: 0,
				errors: 0,
				biliTurns: 0,
				modelCounts: new Map(),
			};
			agentMap.set(r.agent.name, agentAcc);
		}
		agentAcc.codename = r.agent.codename || agentAcc.codename;
		agentAcc.role = r.agent.role;
		agentAcc.department = r.agent.department;
		if (isTurn) agentAcc.turns += 1;
		else agentAcc.otherRecords += 1;
		addUsageTotals(agentAcc.usage, r.usage);
		agentAcc.cost += num(r.usage.cost);
		if (isTurn) agentAcc.durationMs += num(r.durationMs);
		if (r.isRetry) agentAcc.retries += 1;
		if (isTurn && isErr) agentAcc.errors += 1;
		if (isTurn && r.compression.kind !== "none") agentAcc.biliTurns += 1;
		const modelLabel = modelLabelOf(r);
		if (modelLabel && isTurn) {
			agentAcc.modelCounts.set(modelLabel, (agentAcc.modelCounts.get(modelLabel) ?? 0) + 1);
		}

		let roleAcc = roleMap.get(r.agent.role);
		if (!roleAcc) {
			roleAcc = {
				role: r.agent.role,
				agents: 0,
				agentNames: new Set(),
				turns: 0,
				usage: emptyUsageTotals(),
				cost: 0,
				durationMs: 0,
				cacheHitRate: undefined,
				retries: 0,
				errors: 0,
			};
			roleMap.set(r.agent.role, roleAcc);
		}
		roleAcc.agentNames.add(r.agent.name);
		if (isTurn) roleAcc.turns += 1;
		addUsageTotals(roleAcc.usage, r.usage);
		roleAcc.cost += num(r.usage.cost);
		if (isTurn) roleAcc.durationMs += num(r.durationMs);
		if (r.isRetry) roleAcc.retries += 1;
		if (isTurn && isErr) roleAcc.errors += 1;

		// 4) 按模型聚合
		const modelKey = modelLabel ?? "(unknown)";
		let modelAcc = modelMap.get(modelKey);
		if (!modelAcc) {
			modelAcc = {
				model: modelKey,
				turns: 0,
				usage: emptyUsageTotals(),
				cost: 0,
				avgDurationMs: undefined,
				cacheHitRate: undefined,
				durationMs: 0,
			};
			modelMap.set(modelKey, modelAcc);
		}
		if (isTurn) {
			modelAcc.turns += 1;
			modelAcc.durationMs += num(r.durationMs);
		}
		addUsageTotals(modelAcc.usage, r.usage);
		modelAcc.cost += num(r.usage.cost);

		if (!isTurn) continue;

		// 5) 按唤醒源聚合
		const tKey = triggerKeyOf(r.trigger);
		let trigAcc = triggerMap.get(tKey);
		if (!trigAcc) {
			trigAcc = {
				triggerKey: tKey,
				kind: r.trigger.kind,
				...(r.trigger.from ? { from: r.trigger.from } : {}),
				turns: 0,
				errors: 0,
				avgPrevToolResultChars: 0,
				usage: emptyUsageTotals(),
				cost: 0,
				prevResultSum: 0,
				prevResultCount: 0,
			};
			triggerMap.set(tKey, trigAcc);
		}
		trigAcc.turns += 1;
		if (r.trigger.isError || isErr) trigAcc.errors += 1;
		if (r.trigger.prevToolResultChars !== undefined) {
			trigAcc.prevResultSum += r.trigger.prevToolResultChars;
			trigAcc.prevResultCount += 1;
		}
		addUsageTotals(trigAcc.usage, r.usage);
		trigAcc.cost += num(r.usage.cost);

		// 6) 按工具与沟通边聚合
		if (r.trigger.kind === "tool_result" && r.trigger.from && r.trigger.prevToolResultChars !== undefined) {
			const producerAcc = ensureToolAcc(r.trigger.from);
			producerAcc.prevResultSum += r.trigger.prevToolResultChars;
			producerAcc.prevResultCount += 1;
		}
		const calls = r.action.toolCalls;
		if (calls.length > 0) {
			const weight = 1 / calls.length;
			const seenToolsInTurn = new Set<string>();
			for (const tc of calls) {
				const toolAcc = ensureToolAcc(tc.name);
				toolAcc.calls += 1;
				toolAcc.totalArgsChars += tc.argsChars;
				toolAcc.totalOutputTokens += r.usage.output * weight;
				toolAcc.cost += r.usage.cost * weight;
				toolAcc.tokens += r.usage.total * weight;
				if (!seenToolsInTurn.has(tc.name)) {
					seenToolsInTurn.add(tc.name);
					toolAcc.turnsWithTool += 1;
					if (isErr) toolAcc.errorTurns += 1;
				}

				// 协作沟通边（talk / create_task / note / report）
				let edgeTarget: string | undefined;
				let edgeKind = tc.name;
				if ((tc.name === "talk" || tc.name === "create_task" || tc.name === "note") && tc.target) {
					edgeTarget = tc.target;
				} else if (tc.name === "report") {
					edgeTarget = r.agent.department && r.agent.role !== "manager" && r.agent.role !== "planner" ? "dept-up" : "boss";
					edgeKind = tc.reportKind ? `report:${tc.reportKind}` : "report";
				}
				if (edgeTarget) {
					const eKey = `${r.agent.name}->${edgeTarget}::${edgeKind}`;
					let edgeAcc = edgeMap.get(eKey);
					if (!edgeAcc) {
						edgeAcc = {
							from: r.agent.name,
							fromLabel: r.agent.codename,
							to: edgeTarget,
							kind: edgeKind,
							count: 0,
							totalChars: 0,
							avgChars: 0,
							cost: 0,
							outputTokens: 0,
						};
						edgeMap.set(eKey, edgeAcc);
					}
					edgeAcc.count += 1;
					edgeAcc.totalChars += tc.argsChars;
					edgeAcc.cost += r.usage.cost * weight;
					edgeAcc.outputTokens += r.usage.output * weight;
				}
			}
		}

		// 7) Cache Miss 根因归类
		const prevPrompt = r.cache?.prevPromptTokens;
		if (prevPrompt === undefined) {
			if (r.usage.input > 0 || r.usage.cacheWrite > 0) {
				causes.coldStart.count += 1;
				causes.coldStart.missedTokens += r.usage.input;
				causes.coldStart.cacheWriteTokens += r.usage.cacheWrite;
				causes.coldStart.cost += r.usage.cost;
			}
			continue;
		}
		const missedTokens = Math.max(0, prevPrompt - r.usage.cacheRead);
		if (missedTokens > 256 || r.usage.cacheWrite > 512) {
			let cause: CacheMissCause = "other";
			if (
				r.compression.postFoldTurn ||
				r.compression.kind === "bili_auto_fold" ||
				r.compression.kind === "bili_acp_marker"
			) {
				cause = "postCompression";
			} else if (r.cache?.stewardReanchored) {
				cause = "stewardReanchor";
			} else if (r.cache?.idleMs !== undefined && r.cache.idleMs >= TRACE_CACHE_TTL_MS) {
				cause = "ttlExpired";
			}
			const bucket = causes[cause];
			bucket.count += 1;
			bucket.missedTokens += missedTokens;
			bucket.cacheWriteTokens += r.usage.cacheWrite;
			bucket.cost += r.usage.cost;

			misses.push({
				ts: r.ts,
				agentName: r.agent.name,
				codename: r.agent.codename,
				role: r.agent.role,
				...(modelLabel ? { model: modelLabel } : {}),
				cause,
				missedTokens,
				cacheWrite: r.usage.cacheWrite,
				input: r.usage.input,
				cacheRead: r.usage.cacheRead,
				...(r.cache?.idleMs !== undefined ? { idleMs: r.cache.idleMs } : {}),
				...(r.cache?.stewardReanchored ? { stewardReanchored: true } : {}),
				...(r.compression.postFoldTurn ? { postFoldTurn: true } : {}),
				cost: r.usage.cost,
				triggerKey: tKey,
			});
		}
	}

	const byAgent: AgentTraceSummary[] = [...agentMap.values()]
		.map(({ modelCounts, ...rest }) => {
			let topModel: string | undefined;
			let topCount = -1;
			for (const [m, count] of modelCounts) {
				if (count > topCount) {
					topCount = count;
					topModel = m;
				}
			}
			return {
				...rest,
				avgDurationMs: rest.turns > 0 ? rest.durationMs / rest.turns : undefined,
				cacheHitRate: cacheHitRate(rest.usage),
				...(topModel ? { topModel } : {}),
			};
		})
		.sort((a, b) => b.cost - a.cost || b.usage.total - a.usage.total);

	const byRole: RoleTraceSummary[] = [...roleMap.values()]
		.map(({ agentNames, ...rest }) => ({
			...rest,
			agents: agentNames.size,
			cacheHitRate: cacheHitRate(rest.usage),
		}))
		.sort((a, b) => b.cost - a.cost || b.usage.total - a.usage.total);

	const byModel: ModelTraceSummary[] = [...modelMap.values()]
		.map(({ durationMs, ...rest }) => ({
			...rest,
			avgDurationMs: rest.turns > 0 ? durationMs / rest.turns : undefined,
			cacheHitRate: cacheHitRate(rest.usage),
		}))
		.sort((a, b) => b.cost - a.cost || b.usage.total - a.usage.total);

	const byTool: ToolTraceSummary[] = [...toolMap.values()]
		.map(({ prevResultSum, prevResultCount, ...rest }) => ({
			...rest,
			avgOutputTokens: rest.calls > 0 ? rest.totalOutputTokens / rest.calls : 0,
			avgArgsChars: rest.calls > 0 ? rest.totalArgsChars / rest.calls : 0,
			avgPrevResultChars: prevResultCount > 0 ? prevResultSum / prevResultCount : 0,
		}))
		.sort((a, b) => b.cost - a.cost || b.totalOutputTokens - a.totalOutputTokens || b.calls - a.calls);

	const byEdge: EdgeTraceSummary[] = [...edgeMap.values()]
		.map((edge) => ({
			...edge,
			avgChars: edge.count > 0 ? edge.totalChars / edge.count : 0,
		}))
		.sort((a, b) => b.cost - a.cost || b.count - a.count);

	const byTrigger: TriggerTraceSummary[] = [...triggerMap.values()]
		.map(({ prevResultSum, prevResultCount, ...rest }) => ({
			...rest,
			avgPrevToolResultChars: prevResultCount > 0 ? prevResultSum / prevResultCount : 0,
		}))
		.sort((a, b) => b.cost - a.cost || b.turns - a.turns);

	misses.sort((a, b) => b.missedTokens + b.cacheWrite - (a.missedTokens + a.cacheWrite) || b.cost - a.cost);

	return {
		totals: {
			records: records.length,
			turns,
			toolUsages,
			compactions,
			sideUsages,
			usage: totalUsage,
			cost: totalCost,
			costBreakdown,
			totalDurationMs,
			avgDurationMs: turns > 0 ? totalDurationMs / turns : undefined,
			cacheHitRate: cacheHitRate(totalUsage),
			retries,
			errors,
		},
		costSplit,
		byAgent,
		byRole,
		byModel,
		byTool,
		byEdge,
		byTrigger,
		cacheHealth: {
			causes,
			topMisses: misses.slice(0, 20),
		},
		bili: {
			toolOnlyTurns: biliStats.toolOnlyTurns,
			toolMixedTurns: biliStats.toolMixedTurns,
			autoFoldTurns: biliStats.autoFoldTurns,
			acpMarkerTurns: biliStats.acpMarkerTurns,
			postFoldTurns: biliStats.postFoldTurns,
			blocksCreated: biliStats.blocksCreated,
			totalToolTaxCost: biliStats.totalToolTaxCost,
			totalPostFoldCacheWrite: biliStats.totalPostFoldCacheWrite,
			totalPostFoldCost: biliStats.totalPostFoldCost,
			avgPromptDrop: biliStats.promptDropCount > 0 ? biliStats.promptDropSum / biliStats.promptDropCount : undefined,
		},
	};
}
