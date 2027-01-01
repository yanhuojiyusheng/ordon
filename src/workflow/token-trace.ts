import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { tryFileLock, type NotPromise } from "../project/lock.js";
import { logLockPath, type OrdonPaths } from "../project/paths.js";
import {
	extractRawUsage,
	type TokenTraceAction,
	type TokenTraceCache,
	type TokenTraceCompression,
	type TokenTraceCompressionKind,
	type TokenTraceKind,
	type TokenTraceToolCall,
	type TokenTraceToolResult,
	type TokenTraceTrigger,
	type TokenTraceTriggerKind,
	type TokenTraceUsage,
	type TurnTracePayload,
} from "../rack/trace-extract.js";
import { isRole, type Role } from "../team/types.js";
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
	extractStatusInjectionStats,
	type TokenTraceAction,
	type TokenTraceCache,
	type TokenTraceCompression,
	type TokenTraceCompressionKind,
	type TokenTraceKind,
	type TokenTraceToolCall,
	type TokenTraceToolResult,
	type TokenTraceTrigger,
	type TokenTraceTriggerKind,
	type TokenTraceUsage,
	type TurnTracePayload,
} from "../rack/trace-extract.js";

/** Per-file token-trace log ceiling (10 MiB by default); beyond it the log is rotated to `token-trace.jsonl.1`. */
export const DEFAULT_TOKEN_TRACE_MAX_BYTES = 10 * 1024 * 1024;
/** Implicit prompt-cache TTL (Anthropic's 5-minute default). */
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

export interface TokenTraceAgent {
	name: string;
	codename: string;
	role: Role;
	department: string;
	generation?: number;
}

/** Single-line trace record persisted to the active team's `.pi/ordon/teams/<name>/logs/token-trace.jsonl`. */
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

export type CacheMissCause = "ttlExpired" | "ordonReanchor" | "postCompression" | "coldStart" | "other";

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
	ordonReanchored?: boolean;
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
 * Parse the token-trace output path.
 *
 * - `PI_ORDON_TOKEN_TRACE` unset: enabled by default, returns `paths.tokenTrace` (the active team's `.pi/ordon/teams/<name>/logs/token-trace.jsonl`)
 * - set to `0` / `false` / `off` / `none` / `no` / empty: tracing off (returns `undefined`)
 * - set to `1` / `true` / `on` / `yes`: use the default path
 * - set to any other non-empty string: treated as a custom output path
 */
export function tokenTraceFile(
	paths: Pick<OrdonPaths, "tokenTrace">,
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	const raw = env.PI_ORDON_TOKEN_TRACE;
	if (raw === undefined) return paths.tokenTrace;
	const trimmed = raw.trim();
	const lower = trimmed.toLowerCase();
	if (DISABLE_VALUES.has(lower)) return undefined;
	if (ENABLE_VALUES.has(lower)) return paths.tokenTrace;
	return trimmed;
}

/** Trace path for reading: even when the current environment pauses writing, historical traces at the default location can still be read back. */
function readableTokenTraceFile(
	paths: Pick<OrdonPaths, "tokenTrace">,
	env: NodeJS.ProcessEnv = process.env,
): string {
	const raw = env.PI_ORDON_TOKEN_TRACE;
	if (raw === undefined) return paths.tokenTrace;
	const trimmed = raw.trim();
	const lower = trimmed.toLowerCase();
	if (DISABLE_VALUES.has(lower) || ENABLE_VALUES.has(lower)) return paths.tokenTrace;
	return trimmed;
}

/** Parse the rotation byte ceiling of a single trace file (10 MiB by default). */
export function tokenTraceMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env.PI_ORDON_TOKEN_TRACE_MAX_BYTES;
	if (!raw) return DEFAULT_TOKEN_TRACE_MAX_BYTES;
	const parsed = Number.parseInt(raw.trim(), 10);
	if (!Number.isFinite(parsed) || parsed < 1024) return DEFAULT_TOKEN_TRACE_MAX_BYTES;
	return parsed;
}

/**
 * Retry budget for the trace log's short lock: ordinary contention must clear within milliseconds (a side-channel log must
 * not lose records under normal concurrency), but a wedged lock holder must not drag the main flow down either: here the
 * host main thread polls synchronously with Atomics.wait, the normal critical section is <1ms, 50ms clears normal
 * contention, and the operation is abandoned once the budget is exceeded (I/O deadlock defense).
 */
const TRACE_LOCK_RETRY_BUDGET_MS = 50;
const TRACE_LOCK_RETRY_INTERVAL_MS = 5;

/** Cumulative count of lock-budget abandonments (dropped side-channel records are no longer silent: available for alerts and test assertions). */
const traceLockTimeouts = { append: 0, read: 0 };

/** Snapshot of the cumulative lock-budget-exhaustion counters (append = dropped writes, read = degraded to a single-generation snapshot). */
export function tokenTraceLockStats(): { appendTimeouts: number; readTimeouts: number } {
	return { appendTimeouts: traceLockTimeouts.append, readTimeouts: traceLockTimeouts.read };
}

/** Synchronous sleep unit on `Atomics.wait` (no CPU use). */
const traceLockSleepCell = new Int32Array(new SharedArrayBuffer(4));

/** Monotonic clock for the lock budget: a clock rolled back or jumped cannot exhaust the budget early or extend it indefinitely. */
const traceClockNow = (): number => performance.now();

/** Map a ordon team trace file to the permanent lock tree; custom paths outside the state tree keep their sibling `.lock` keyed by absolute path. */
function traceLockFile(file: string): string {
	return logLockPath(file);
}

/**
 * Acquire the trace file's short lock within budget to run; `undefined` means still held past the budget.
 *
 * The `{ value: run() }` wrapper keeps "lock busy" distinguishable from a sync `run` that legitimately returns `undefined`/`void`:
 * a `tryFileLock` result of `undefined` can only be contention, never a successful falsy return.
 */
export function tryTraceLock<T>(
	file: string,
	opts: TraceLockOptions,
	run: () => T & NotPromise<T>,
	onTimeout?: () => void,
): T | undefined {
	const budgetMs = Math.max(0, opts.lockBudgetMs ?? TRACE_LOCK_RETRY_BUDGET_MS);
	const intervalMs = Math.max(1, opts.lockIntervalMs ?? TRACE_LOCK_RETRY_INTERVAL_MS);
	const startedAt = traceClockNow();
	for (;;) {
		// The wrapper result is always an object, so its truthiness (unlike `run`'s own return) strictly means "lock acquired".
		const locked = tryFileLock(traceLockFile(file), () => ({ value: run() }));
		if (locked) return locked.value;
		const remaining = budgetMs - (traceClockNow() - startedAt);
		if (remaining <= 0) {
			onTimeout?.();
			return undefined;
		}
		// Clamp the last sleep to the remaining budget: never sleep a full interval past the deadline.
		Atomics.wait(traceLockSleepCell, 0, 0, Math.min(intervalMs, remaining));
	}
}

/** Lock-budget options for trace log reads/writes (tests may inject a smaller budget to verify the deadlock defense). */
interface TraceLockOptions {
	lockBudgetMs?: number;
	lockIntervalMs?: number;
}

const ensuredTraceDirs = new Set<string>();

/** Append one turn-level trace record (side-channel tolerance: write or rotation failures never throw into the main flow). */
export function appendTokenTrace(
	paths: Pick<OrdonPaths, "tokenTrace">,
	record: TokenTraceRecord,
	opts: { env?: NodeJS.ProcessEnv; maxBytes?: number } & TraceLockOptions = {},
): boolean {
	const file = tokenTraceFile(paths, opts.env);
	if (!file) return false;
	const maxBytes = opts.maxBytes !== undefined && opts.maxBytes >= 1024 ? opts.maxBytes : tokenTraceMaxBytes(opts.env);
	try {
		// Keep serialization inside the try too: serialization failures such as cyclic structures are likewise only side-channel failures and must not reach the main flow.
		const line = `${JSON.stringify(record)}\n`;
		const dir = dirname(file);
		if (!ensuredTraceDirs.has(dir)) {
			mkdirSync(dir, { recursive: true });
			ensuredTraceDirs.add(dir);
		}
		// Size check, rotation and append must happen under the same short lock: otherwise two processes each rotate based on an
		// old stat, and the later one overwrites the `.1` rotated by the earlier one with the just-written new file, silently
		// dropping a whole stretch of history.
		const written = tryTraceLock(
			file,
			opts,
			() => {
				try {
					if (existsSync(file) && statSync(file).size >= maxBytes) {
						renameSync(file, `${file}.1`);
					}
				} catch {
					// A rotation failure must not block this append.
				}
				try {
					appendFileSync(file, line, "utf8");
				} catch (err) {
					if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
						ensuredTraceDirs.delete(dir);
						mkdirSync(dir, { recursive: true });
						ensuredTraceDirs.add(dir);
						appendFileSync(file, line, "utf8");
					} else {
						throw err;
					}
				}
				return true;
			},
			() => {
				traceLockTimeouts.append += 1;
			},
		);
		return written === true;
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
	const agentName = typeof rawAgent.name === "string" ? rawAgent.name.trim() : "";
	if (!agentName) return undefined;
	const role = isRole(rawAgent.role) ? rawAgent.role : "worker";
	const rawCodename = typeof rawAgent.codename === "string" ? rawAgent.codename.trim() : "";
	const agent: TokenTraceAgent = {
		name: agentName,
		codename: rawCodename || agentName,
		role,
		department: typeof rawAgent.department === "string" ? rawAgent.department.trim() : "",
		...(typeof rawAgent.generation === "number" && Number.isFinite(rawAgent.generation)
			? { generation: rawAgent.generation }
			: {}),
	};

	const rawTrigger = (obj.trigger as Record<string, unknown> | undefined) ?? {};
	const prevToolResults: TokenTraceToolResult[] = [];
	if (Array.isArray(rawTrigger.prevToolResults)) {
		for (const rawResult of rawTrigger.prevToolResults) {
			if (!rawResult || typeof rawResult !== "object" || Array.isArray(rawResult)) continue;
			const rr = rawResult as Record<string, unknown>;
			const name = typeof rr.name === "string" ? rr.name.trim() : "";
			if (!name) continue;
			prevToolResults.push({ name, chars: Math.max(0, num(rr.chars)) });
		}
	}
	const trigger: TokenTraceTrigger = {
		kind: typeof rawTrigger.kind === "string" ? (rawTrigger.kind as TokenTraceTriggerKind) : "unknown",
		...(typeof rawTrigger.from === "string" && rawTrigger.from ? { from: rawTrigger.from } : {}),
		...(prevToolResults.length > 0 ? { prevToolResults } : {}),
		...(rawTrigger.isError === true ? { isError: true } : {}),
		...(typeof rawTrigger.prevToolResultChars === "number" && Number.isFinite(rawTrigger.prevToolResultChars)
			? { prevToolResultChars: Math.max(0, rawTrigger.prevToolResultChars) }
			: {}),
		...(typeof rawTrigger.inboundChars === "number" && Number.isFinite(rawTrigger.inboundChars) && rawTrigger.inboundChars > 0
			? { inboundChars: Math.floor(rawTrigger.inboundChars) }
			: {}),
		...(typeof rawTrigger.statusInjectChars === "number" && Number.isFinite(rawTrigger.statusInjectChars) && rawTrigger.statusInjectChars > 0
			? { statusInjectChars: Math.floor(rawTrigger.statusInjectChars) }
			: {}),
		...(typeof rawTrigger.repeatedStatusChars === "number" && Number.isFinite(rawTrigger.repeatedStatusChars) && rawTrigger.repeatedStatusChars > 0
			? { repeatedStatusChars: Math.floor(rawTrigger.repeatedStatusChars) }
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
			...(typeof tc.taskId === "string" && tc.taskId.trim() ? { taskId: tc.taskId.trim() } : {}),
			...(typeof tc.subAction === "string" && tc.subAction && tc.subAction.length <= 32 ? { subAction: tc.subAction } : {}),
			...(typeof tc.format === "string" && tc.format && tc.format.length <= 32 ? { format: tc.format } : {}),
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
					...(rawCache.ordonReanchored === true ? { ordonReanchored: true } : {}),
				}
			: undefined;

	const taskId = typeof obj.taskId === "string" ? obj.taskId.trim() : "";
	return {
		version: 1,
		kind,
		ts,
		agent,
		...(taskId ? { taskId } : {}),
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

/** Parse the raw text of one trace file (bad lines and truncated half-lines are skipped, order preserved). */
function parseTraceText(raw: string): TokenTraceRecord[] {
	const out: TokenTraceRecord[] = [];
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const parsed = normalizeRecord(JSON.parse(trimmed));
			if (parsed) out.push(parsed);
		} catch {
			// Skip corrupt or truncated half-line JSON.
		}
	}
	return out;
}

/**
 * Parse-cache entry for one trace file: identity+version fingerprint plus the parsed records.
 *
 * The fingerprint is `ino + mtimeMs + ctimeMs + size`: in-place rewrite of the same inode changes mtime/ctime, rotation
 * (rename) changes the inode, and append changes size — any change breaks the fingerprint, so an old parse result can never
 * masquerade as new content. The cache is reused only when the fingerprint matches item by item.
 */
interface TraceFileCache {
	key: string;
	/** The file's actual byte count when cached (= the length of the content read), used for resident-byte accounting. */
	bytes: number;
	records: TokenTraceRecord[];
}

/** The cache is keyed by the file's absolute path: different teams/custom trace paths stay independent, and switching paths cannot get crossed. */
const traceFileCache = new Map<string, TraceFileCache>();
/** Entry-count ceiling: normally only the main file and `.1` exist, so multiple teams/custom paths cannot grow it unboundedly. */
const TRACE_FILE_CACHE_MAX_ENTRIES = 32;
/** Resident-byte ceiling (counted by the cached source files' byte sizes): even the 4.4MB~22MB two-generation fixtures fit comfortably. */
const TRACE_FILE_CACHE_MAX_BYTES = 96 * 1024 * 1024;
let traceFileCacheBytes = 0;

/** Cumulative parse-cache counters: a regression test (and live diagnosis) can tell a real cache hit from a coincidental re-read. */
const traceCacheCounters = { hits: 0, misses: 0, lockSkips: 0 };

/** Snapshot of the cumulative parse-cache counters (`lockSkips` = a fully fresh two-file snapshot was served without acquiring the trace lock). */
export function tokenTraceCacheStats(): { hits: number; misses: number; lockSkips: number } {
	return { ...traceCacheCounters };
}

/** File fingerprint: `ino:mtimeMs:ctimeMs:size`; a failing stat returns `undefined` (equivalent to the old implementation's "cannot read"). */
function traceFingerprint(filePath: string): { key: string; size: number } | undefined {
	try {
		const stat = statSync(filePath);
		return { key: `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`, size: stat.size };
	} catch {
		return undefined;
	}
}

/** Drop a single file's cache entry (releasing its resident-byte quota). */
function forgetTraceFile(filePath: string): void {
	const entry = traceFileCache.get(filePath);
	if (!entry) return;
	traceFileCache.delete(filePath);
	traceFileCacheBytes -= entry.bytes;
}

/** Write (or rebuild) a cache entry, first evicting the earliest-inserted entries by entry-count and resident-byte ceilings. */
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
 * Deep-copy one record for the caller: on a cache hit the same objects must never be handed out, or the caller (or report
 * rendering) rewriting fields such as `agent.name`/`usage` in place would dirty the cache and the next hit would return
 * mutated values. Records are plain JSON trees, so rebuilding each layer of objects/arrays is far cheaper than re-reading
 * and re-parsing everything.
 */
function cloneTraceRecord(r: TokenTraceRecord): TokenTraceRecord {
	return {
		...r,
		agent: { ...r.agent },
		...(r.model ? { model: { ...r.model } } : {}),
		trigger: {
			...r.trigger,
			...(r.trigger.prevToolResults ? { prevToolResults: r.trigger.prevToolResults.map((res) => ({ ...res })) } : {}),
		},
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
 * Read one trace file: reuse the previous parse result only when the fingerprint matches the cache entry item by item,
 * otherwise re-read and re-parse the whole file.
 *
 * Three hard constraints (all so the cache is observationally equivalent to no cache):
 * - reuse only when `ino + mtime + ctime + size` is exactly equal; an append changes size, an in-place rewrite of the same
 *   inode changes mtime/ctime, and a rotation rename changes the inode, so all mismatch and trigger a re-parse; therefore
 *   new records are guaranteed visible on the next refresh;
 * - no "incremental tail read/last-line anchor": the whole file is re-read once the fingerprint differs, so newly added
 *   fragments can never be spliced onto old records;
 * - the fingerprint is taken once before and once after caching, and both must be exactly equal with `size` matching the
 *   bytes actually read; otherwise the entry is dropped rather than cached (so data from a window in which the file was
 *   rotated/rewritten cannot be attached to a new signature). Read-failure and bad-line tolerance semantics are unchanged.
 *
 * On a cache hit the objects inside the entry are handed back directly; deep-copy isolation happens at the single exit of
 * `readTokenTrace`.
 */
function readTraceFile(filePath: string, out: TokenTraceRecord[]): void {
	// The cache key is the absolute path: a custom `PI_ORDON_TOKEN_TRACE` may be relative, and the same file under a different cwd cannot get crossed.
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
		traceCacheCounters.hits += 1;
		// Push one by one (not `out.push(...cached.records)`): with hundreds of thousands of records the spread hits V8's argument limit and throws RangeError.
		// This still hands out the same objects inside the cache entry; deep-copy isolation happens at the single exit of `readTokenTrace`.
		for (const r of cached.records) out.push(r);
		return;
	}
	traceCacheCounters.misses += 1;
	forgetTraceFile(cacheKey);
	if (before.size === 0) {
		// Cache an empty file too: the 250ms/1s refresh path must not keep hitting the disk for a rotation window with no records.
		rememberTraceFile(cacheKey, { key: before.key, bytes: 0, records: [] });
		return;
	}
	let buffer: Buffer;
	try {
		buffer = readFileSync(filePath);
	} catch {
		return;
	}
	const records = parseTraceText(buffer.toString("utf8"));
	// The fingerprint after reading must exactly equal the one before, and its size must match the bytes actually read, for this parse result to be worth caching.
	const after = traceFingerprint(filePath);
	if (after && after.key === before.key && after.size === buffer.length) {
		rememberTraceFile(cacheKey, { key: after.key, bytes: buffer.length, records });
	}
	// Push one by one to avoid the argument limit; deep-copy isolation happens at the single `readTokenTrace` exit.
	for (const r of records) out.push(r);
}

/**
 * Degraded read while the lock is busy: read only the most recent generation (the main file first; fall back to `.1` when
 * the main file is missing inside a rename window).
 *
 * What is returned is always a snapshot of one generation — `.1` and the main file are never spliced into a mixed stream
 * with missing records. The cost is possibly missing pre-rotation records, which is the explicit, consistent degraded
 * semantics for a busy lock (an unavailable lock does not mean you may read without one).
 */
function readTraceGeneration(filePath: string, rotatedPath: string, includeRotated: boolean): TokenTraceRecord[] {
	const out: TokenTraceRecord[] = [];
	if (existsSync(filePath)) readTraceFile(filePath, out);
	else if (includeRotated) readTraceFile(rotatedPath, out);
	return out;
}

/**
 * Serve a fully cached snapshot without acquiring the trace lock when both involved files still match their cached fingerprints.
 *
 * The lock exists to keep `.1` and the main file from two different rotation generations; if neither file changed since the
 * cached read, the cached pair is exactly that same-generation snapshot, so skipping the lock is observationally equivalent.
 * Only cache entries are read here (never a stale file): any missing/stale required file returns `undefined` and the normal
 * locked path runs. A writer that rotates after the check can only make the returned (pre-rotation) pair stale, never mixed.
 */
function traceFreshCache(filePath: string): TokenTraceRecord[] | undefined {
	const fp = traceFingerprint(filePath);
	if (!fp) return undefined;
	const cached = traceFileCache.get(resolve(filePath));
	if (!cached || cached.key !== fp.key) return undefined;
	traceCacheCounters.hits += 1;
	return cached.records;
}

/** Both files that the snapshot would merge must be fingerprint-fresh; otherwise `undefined` hands control to the locked path. */
function readFreshSnapshot(filePath: string, rotatedPath: string, includeRotated: boolean): TokenTraceRecord[] | undefined {
	const out: TokenTraceRecord[] = [];
	const rotatedExists = includeRotated && existsSync(rotatedPath);
	const mainExists = existsSync(filePath);
	if (!mainExists && !rotatedExists) return [];
	if (rotatedExists) {
		const records = traceFreshCache(rotatedPath);
		if (!records) return undefined;
		for (const r of records) out.push(r);
	}
	if (mainExists) {
		const records = traceFreshCache(filePath);
		if (!records) return undefined;
		for (const r of records) out.push(r);
	}
	return out;
}

/**
 * Read persisted turn-level trace records (by default merging the `.1` rotation backup and returning them in time order).
 *
 * Performance: `/ordon cost` calls this on every frame refresh, and the original implementation re-read and re-parsed
 * the whole history (possibly 4~22MB) each time. Now each file caches its parse result keyed by identity+version
 * fingerprint via `readTraceFile`, doing a single stat while the fingerprint is unchanged; any change (append, in-place
 * rewrite of the same inode, rotation changing the inode) triggers a full re-read and re-parse, never incremental splicing.
 * External semantics are unchanged: return value, order, `limit` cutting, and the lock/degraded paths keep their old
 * semantics; a fully fingerprint-fresh pair is served straight from the cache without taking the trace lock.
 */
function readTokenTraceInternal(
	paths: Pick<OrdonPaths, "tokenTrace">,
	opts: { env?: NodeJS.ProcessEnv; includeRotated?: boolean; limit?: number } & TraceLockOptions = {},
): readonly TokenTraceRecord[] {
	const file = readableTokenTraceFile(paths, opts.env);
	const includeRotated = opts.includeRotated !== false;
	const rotated = `${file}.1`;
	// With neither file present there is no need to take the lock, and a read-only scenario avoids creating directories just to acquire it.
	if (!existsSync(file) && !(includeRotated && existsSync(rotated))) return [];
	const collect = (): TokenTraceRecord[] => {
		const out: TokenTraceRecord[] = [];
		if (includeRotated) readTraceFile(rotated, out);
		readTraceFile(file, out);
		return out;
	};
	// Fast path first: a fully cached same-generation pair needs neither the lock nor a re-read (the dominant `/ordon cost` refresh case).
	let out: TokenTraceRecord[] | undefined = readFreshSnapshot(file, rotated, includeRotated);
	if (out) {
		traceCacheCounters.lockSkips += 1;
	} else {
		// Read under the same lock as rotation/append: `.1` and the main file must come from the same instant snapshot, or
		// pre- and post-rotation streams would be spliced into a mixed result with missing records. Lock unavailability falls
		// into two kinds with different degraded semantics:
		// - the lock file cannot be created/written (read-only history, insufficient permissions): such a directory has no
		//   concurrent writer, so reading the whole range without a lock is safe;
		// - the lock is busy past budget (a process is rotating/appending): read only the most recent generation, never splice
		//   two generations without a lock.
		try {
			out = tryTraceLock(file, opts, collect, () => {
				traceLockTimeouts.read += 1;
			});
		} catch {
			out = collect();
		}
		out ??= readTraceGeneration(file, rotated, includeRotated);
	}
	return opts.limit !== undefined && opts.limit > 0 && out.length > opts.limit ? out.slice(-opts.limit) : out;
}

/**
 * Read-only cached view of turn-level traces for internal read-only consumers (`/ordon cost`).
 * Avoids cloning thousands of cached records on every refresh; callers must never mutate returned records.
 */
export function readTokenTraceReadonly(
	paths: Pick<OrdonPaths, "tokenTrace">,
	opts: { env?: NodeJS.ProcessEnv; includeRotated?: boolean; limit?: number } & TraceLockOptions = {},
): readonly TokenTraceRecord[] {
	return readTokenTraceInternal(paths, opts);
}

export function readTokenTrace(
	paths: Pick<OrdonPaths, "tokenTrace">,
	opts: { env?: NodeJS.ProcessEnv; includeRotated?: boolean; limit?: number } & TraceLockOptions = {},
): TokenTraceRecord[] {
	const selected = readTokenTraceInternal(paths, opts);
	// The only isolation exit: fix the selected generation and `limit` first, then deep-copy every delivered record (loop one
	// by one, never spread). Objects inside cache entries never reach the caller, and any rewrite (including repeat reads
	// across generations with a limit) never writes back into the cache.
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

/** Aggregate turn-level token consumption, tool dissipation, communication edges, cache-miss health and Bili compression tax across dimensions. */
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
		ordonReanchor: emptyCauseBucket(),
		postCompression: emptyCauseBucket(),
		coldStart: emptyCauseBucket(),
		other: emptyCauseBucket(),
	};
	const misses: CacheMissEvent[] = [];

	for (const r of records) {
		const agentName = typeof r.agent?.name === "string" ? r.agent.name.trim() : "";
		const rawCodename = typeof r.agent?.codename === "string" ? r.agent.codename.trim() : "";
		const agentCodename = rawCodename || agentName;
		const agentDepartment = typeof r.agent?.department === "string" ? r.agent.department.trim() : "";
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

		// 1) Mutually exclusive cost split (sums exactly to totalCost)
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

		// 2) Bili-specific stats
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

		// 3) Aggregate by member and role
		let agentAcc = agentMap.get(agentName);
		if (!agentAcc) {
			agentAcc = {
				name: agentName,
				codename: agentCodename,
				role: r.agent.role,
				department: agentDepartment,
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
			agentMap.set(agentName, agentAcc);
		}
		agentAcc.codename = agentCodename || agentAcc.codename;
		agentAcc.role = r.agent.role;
		agentAcc.department = agentDepartment;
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
		roleAcc.agentNames.add(agentName);
		if (isTurn) roleAcc.turns += 1;
		addUsageTotals(roleAcc.usage, r.usage);
		roleAcc.cost += num(r.usage.cost);
		if (isTurn) roleAcc.durationMs += num(r.durationMs);
		if (r.isRetry) roleAcc.retries += 1;
		if (isTurn && isErr) roleAcc.errors += 1;

		// 4) Aggregate by model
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

		// 5) Aggregate by wake source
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

		// 6) Aggregate by tool and communication edge
		if (r.trigger.kind === "tool_result" && r.trigger.from && r.trigger.prevToolResultChars !== undefined) {
			// Attribute prior-turn tool-result volume by real result: each `prevToolResults` entry adds its own
			// chars and one result to its producing tool (different lengths, repeated tools, success/failure mixed).
			// Single-tool triggers keep the legacy `from` + total attribution; legacy multi-tool triggers only know
			// the comma-joined total, so keep that in byTrigger without fabricating per-tool averages.
			const results = r.trigger.prevToolResults;
			if (results && results.length > 0) {
				for (const res of results) {
					const producerTool = res.name.trim();
					if (!producerTool) continue;
					const producerAcc = ensureToolAcc(producerTool);
					producerAcc.prevResultSum += res.chars;
					producerAcc.prevResultCount += 1;
				}
			} else if (!r.trigger.from.includes(",")) {
				const producerAcc = ensureToolAcc(r.trigger.from);
				producerAcc.prevResultSum += r.trigger.prevToolResultChars;
				producerAcc.prevResultCount += 1;
			}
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

				// Collaboration edges (talk / create_wf / create_task / note / report)
				let edgeTarget: string | undefined;
				let edgeKind = tc.name;
				if ((tc.name === "talk" || tc.name === "create_wf" || tc.name === "create_task" || tc.name === "note") && tc.target) {
					edgeTarget = tc.target;
				} else if (tc.name === "deliver") {
					edgeTarget = r.agent.department && r.agent.role !== "manager" ? "dept-up" : "boss";
					edgeKind = "deliver";
				} else if (tc.name === "report") {
					edgeTarget = r.agent.department && r.agent.role !== "manager" ? "dept-up" : "boss";
					edgeKind = tc.reportKind ? `report:${tc.reportKind}` : "report";
				}
				if (edgeTarget) {
					const eKey = `${agentName}->${edgeTarget}::${edgeKind}`;
					let edgeAcc = edgeMap.get(eKey);
					if (!edgeAcc) {
						edgeAcc = {
							from: agentName,
							fromLabel: agentCodename,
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

		// 7) Classify cache-miss root causes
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
			} else if (r.cache?.ordonReanchored) {
				cause = "ordonReanchor";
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
				agentName,
				codename: agentCodename,
				role: r.agent.role,
				...(modelLabel ? { model: modelLabel } : {}),
				cause,
				missedTokens,
				cacheWrite: r.usage.cacheWrite,
				input: r.usage.input,
				cacheRead: r.usage.cacheRead,
				...(r.cache?.idleMs !== undefined ? { idleMs: r.cache.idleMs } : {}),
				...(r.cache?.ordonReanchored ? { ordonReanchored: true } : {}),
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

	// Only real called tools belong in byTool: rotation/record-loss leftovers (calls===0) would otherwise render as
	// "<tool> 0 calls" rows and distort the tool ranking without contributing any real call statistics.
	const byTool: ToolTraceSummary[] = [...toolMap.values()]
		.filter((t) => t.calls > 0)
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
